import assert from 'node:assert/strict';
import { once } from 'node:events';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { builtInCatalog, normalizeCatalog, buildContext, sampleDate, sampleScope, createCatalogStore } from './context.mjs';
import { createWorkflowStore } from './workflow.mjs';
import { appServer, configuration } from './server.mjs';

const contextFor = scenario => buildContext(normalizeCatalog(builtInCatalog(scenario)), sampleScope, sampleDate);
const delay = ms => new Promise(r => setTimeout(r, ms));
async function directory(t) {
  const dir = await mkdtemp(join(tmpdir(), 'adpilot-step13-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  return dir;
}
async function wait(engine, id) {
  for (let i = 0; i < 160; i++) {
    const current = await engine.get(id);
    if (current.run?.status !== 'running') return current.run;
    await delay(8);
  }
  assert.fail('workflow did not finish');
}
test('来源按五个字段筛选，过期版本只可追溯，双硬规则都进入校验', () => {
  const c = contextFor('normal');
  assert.equal(c.blockers.length, 0);
  assert.equal(c.excludedCount, 1);
  assert.equal(c.documents.find(x => x.ref === 'enterprise-cap@v1').status, 'expired');
  assert.deepEqual(c.rules, ['platform-cap@v2','enterprise-cap@v2']);
  assert.deepEqual(c.rows.map(r => r.citation), ['report-cpc@v1#red-1207','report-cpc@v1#red-1208']);
  assert.equal(c.budget.max, 600);
});
test('规则冲突、过期和日报缺失分别保留原因及证据', () => {
  const conflict = contextFor('conflict').blockers.find(b => b.code === 'RULE_CONFLICT');
  assert.deepEqual(conflict.refs, ['platform-floor@v1','enterprise-cap@v2']);
  assert.deepEqual(contextFor('expired').blockers[0].refs, ['enterprise-cap@v1']);
  assert.equal(contextFor('expired').blockers[0].code, 'RULE_EXPIRED');
  assert.equal(contextFor('missing').blockers[0].code, 'CORE_DATA_MISSING');
  assert.match(contextFor('missing').blockers[0].message, /2026-12-08/);
});
test('拒绝同范围重叠版本与币种混用，日期边界按包含末日计算', () => {
  const docs = builtInCatalog();
  const ambiguous = structuredClone(docs.find(d => d.kind === 'rule' && d.id === 'enterprise-cap' && d.version === 'v2'));
  ambiguous.version = 'v3';
  docs.push(ambiguous);
  assert(buildContext(normalizeCatalog(docs), sampleScope, sampleDate).blockers.some(x => x.code === 'RULE_CONFLICT'));
  const isolated = builtInCatalog();
  isolated.find(d => d.id === 'platform-cap').data.currency = 'USD';
  assert(buildContext(normalizeCatalog(isolated), sampleScope, sampleDate).blockers.some(x => x.code === 'RULE_CURRENCY_MISMATCH'));
  const earlier = buildContext(normalizeCatalog(builtInCatalog()), sampleScope, '2026-11-30');
  assert.equal(earlier.documents.find(x => x.ref === 'enterprise-cap@v1').status, 'active');
});
test('运行引用和逐条预算检查存入同一快照，失败案例没有草稿', async t => {
  const dir = await directory(t),engine = createWorkflowStore(dir, () => assert.fail('should be local'));
  const normal = await engine.start('normal', 'mock');
  const run = await wait(engine, normal.run.id);
  assert.equal(run.status, 'ready');
  assert.equal(run.nodes.budget.output.dailyTotal, 1000);
  assert.deepEqual(run.nodes.budget.output.checks.map(r => r.limit), [1500,1200]);
  assert(run.nodes.strategy.output.references.includes('report-cpc@v1#red-1207'));
  for (const [scenario, reason] of [['conflict','RULE_CONFLICT'],['expired','RULE_EXPIRED'],['missing','CORE_DATA_MISSING']]) {
    const started = await engine.start(scenario,'mock'), blocked = await wait(engine,started.run.id);
    assert.equal(blocked.failure, reason);
    assert.equal(blocked.nodes.draft.output,null);
  }
  const restored = await createWorkflowStore(dir, () => assert.fail()).get(run.id);
  assert.deepEqual(restored.run.context, run.context);
});
test('同源导入本地资料并按自有范围运行，禁止把资料发给模型', async t => {
  const dir = await directory(t), store = createCatalogStore(dir);
  const server = appServer({html:'AdPilot', config:configuration({DEEPSEEK_API_KEY:'test-only'}),
    request:()=>assert.fail('imported data must stay local'),runDirectory:dir});
  server.listen(0,'127.0.0.1');
  await once(server,'listening');
  t.after(()=>server.close());
  const origin = 'http://127.0.0.1:'+server.address().port;
  const post = (path,body,from=origin)=>fetch(origin+path,{method:'POST',headers:{origin:from,'content-type':'application/json'},body:JSON.stringify(body)});
  const docs = builtInCatalog().map(d=>({...d,scope:{...d.scope,enterprise:'本地测试企业'}}));
  const scope = {...sampleScope,enterprise:'本地测试企业'};
  assert.equal((await post('/api/context/import',{documents:docs},'http://other.example')).status,403);
  assert.equal((await post('/api/context/import',{documents:docs})).status,200);
  assert.equal((await store.get()).length,docs.length);
  assert.equal((await post('/api/context/import',{documents:[...docs,docs[0]]})).status,400);
  assert.equal((await store.get()).length,docs.length);
  assert.equal((await post('/api/workflow/start',{scenario:'workspace',mode:'live',scope,asOf:sampleDate})).status,400);
  const r = await (await post('/api/workflow/start',{scenario:'workspace',mode:'mock',scope,asOf:sampleDate})).json();
  const checked = await wait({ get:async id=>(await fetch(origin+'/api/workflow/'+id)).json() },r.run.id);
  assert.equal(checked.status,'ready');
  assert.equal(checked.context.scope.enterprise,'本地测试企业');
});
