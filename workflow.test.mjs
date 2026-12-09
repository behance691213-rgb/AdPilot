import assert from 'node:assert/strict';
import { once } from 'node:events';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { appServer, configuration } from './server.mjs';
import { createWorkflowStore } from './workflow.mjs';

const wait = ms => new Promise(r => setTimeout(r, ms));
async function runtime(t, call = () => assert.fail('unexpected model call')) {
  const dir = await mkdtemp(join(tmpdir(), 'adpilot-tests-'));
  t.after(() => rm(dir, { force: true, recursive: true }));
  return { dir, engine: createWorkflowStore(dir, call, () => Promise.resolve()) };
}
async function settled(engine, id) {
  for (let i = 0; i < 250; i++) {
    const out = await engine.get(id);
    if (out.run?.status !== 'running') return out;
    await wait(5);
  }
  assert.fail('run did not settle');
}
async function runSample(engine, scenario, mode = 'mock') {
  const result = await engine.start(scenario, mode);
  assert.equal(result.status, 202);
  return settled(engine, result.run.id);
}
test('正常样例：并行节点、证据、预算和人工审批草稿', async t => {
  const { engine } = await runtime(t);
  const { run } = await runSample(engine, 'normal');
  assert.equal(run.status, 'ready');
  assert.equal(run.nodes.audience.status, 'warning');
  assert.deepEqual(run.nodes.supervisor.output.branches, ['analytics', 'audience']);
  assert.deepEqual(run.nodes.analytics.output.rows.map(r => r.cpc), [4.8, 5.28]);
  assert.equal(run.nodes.budget.output.dailyTotal, 1000);
  assert.deepEqual(run.nodes.draft.output, {
    target: '户外装备种草', before: 500, proposed: 400, requiresHumanApproval: true, execution: 'simulation_only'
  });
});

test('预算超限和缺日报停在对应节点，不能生成或恢复草稿', async t => {
  const { engine } = await runtime(t);
  const over = await runSample(engine, 'over');
  assert.equal(over.run.status, 'blocked');
  assert.equal(over.run.nodes.budget.output.dailyTotal, 1300);
  assert.equal(over.run.nodes.budget.output.exceeds, 100);
  assert.equal(over.run.nodes.draft.output, null);
  const missing = await runSample(engine, 'missing');
  assert.equal(missing.run.failure, 'CORE_DATA_MISSING');
  assert.equal(missing.run.nodes.strategy.status, 'pending');
  assert.equal(missing.run.nodes.draft.output, null);
  assert.equal((await engine.resume(missing.run.id)).status, 409);
});

test('两次超时后重启服务恢复，只重跑失败节点', async t => {
  const { engine, dir } = await runtime(t);
  const initial = await runSample(engine, 'retry');
  assert.equal(initial.canResume, true);
  assert.deepEqual(initial.run.nodes.strategy.attempts.map(a => a.code), ['TIMEOUT','TIMEOUT']);
  const previous = JSON.parse(await readFile(join(dir, initial.run.id + '.json'), 'utf8'));
  assert.equal(previous.status, 'stopped');
  const restarted = createWorkflowStore(dir, () => assert.fail('unexpected model call'));
  const started = await restarted.resume(initial.run.id);
  assert.equal(started.status, 202);
  assert.equal((await restarted.resume(initial.run.id)).status, 409);
  const recovered = await settled(restarted, initial.run.id);
  assert.equal(recovered.run.status, 'ready');
  assert.equal(recovered.run.nodes.strategy.attempts.length, 3);
  for (const id of ['supervisor', 'analytics','audience']) assert.deepEqual(recovered.run.nodes[id].attempts, initial.run.nodes[id].attempts);
});

test('真实模式的策略接口结构校验失败后阻止草稿', async t => {
  const { engine } = await runtime(t, async (kind, snapshot) => {
    assert.equal(kind, 'orchestration');
    assert.equal(snapshot.currentBudget, 500);
    return { payload: { ok: true, output: { targetBudget: 400 } } };
  });
  const { run, canResume } = await runSample(engine, 'normal', 'live');
  assert.equal(run.failure, 'MODEL_OUTPUT_INVALID');
  assert.equal(canResume, false);
  assert.equal(run.nodes.draft.output, null);
});

test('HTTP 真实模式通过注入响应走完整策略请求；固定案例限制与无凭据保护', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'adpilot-http-'));
  t.after(() => rm(dir, { force: true, recursive: true }));
  const config = configuration({ DEEPSEEK_API_KEY: 'test-workflow-key' });
  const requests = [];
  const fake = async (url, options) => {
    requests.push([url, JSON.parse(options.body)]);
    const input = JSON.parse(requests.at(-1)[1].messages[1].content);
    const output = { observation: '两日均超阈值', hypothesis: '流量变化', recommendation: '降预算', creative: '现有素材保留', verification: '观察两日',
      proposal:{ platform:input.scope.platform, account:input.scope.account, object:input.scope.object,
        action:'budget',targetValue:400,currency:'CNY',evidence:input.allowedEvidence,reason:'连续两天超标',verification:'观察两日' } };
    return new Response(JSON.stringify({ choices:[{ message:{ content:JSON.stringify(output) } }], usage:{ total_tokens: 48 } }));
  };
  const server = appServer({ html: 'AdPilot', config, request: fake, runDirectory: dir });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => server.close());
  const origin = 'http://127.0.0.1:' + server.address().port;
  const post = (route, body, from = origin) => fetch(origin + '/api/workflow/' + route, {
    method:'POST', headers:{ origin:from, 'content-type':'application/json' }, body:JSON.stringify(body)
  });
  assert.equal((await post('start', { scenario:'normal', mode:'live' }, 'http://example.test')).status, 403);
  assert.equal((await post('start', { scenario:'normal', mode:'live', external:'报表' })).status, 400);
  assert.equal((await post('start', { scenario:'retry', mode:'live' })).status, 400);
  const start = await (await post('start', { scenario:'normal', mode:'live' })).json();
  let current;
  for (let i=0;i<250;i++) {
    current = await (await fetch(origin+'/api/workflow/'+start.run.id)).json();
    if (current.run.status !== 'running') break;
    await wait(5);
  }
  assert.equal(requests.length, 1);
  assert.equal(current.run.status, 'ready');
  assert.equal(current.run.nodes.strategy.output.source, 'DeepSeek');
  assert.equal(current.run.nodes.budget.output.after, 400);
  assert.equal(requests[0][1].response_format.type, 'json_object');
  assert(!JSON.stringify(current).includes('test-workflow-key'));
});
