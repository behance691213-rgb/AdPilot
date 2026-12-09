import assert from 'node:assert/strict';
import { once } from 'node:events';
import test from 'node:test';
import { appServer, configuration, modelClient } from './server.mjs';

const fakeKey = 'test-credential-never-sent-to-deepseek';
const config = configuration({ DEEPSEEK_API_KEY: fakeKey, ADPILOT_MODEL_TIMEOUT_MS: '100' });
const fixtureOutput = { observation: 'CPC 两天超线。', hypothesis: '流量变化。', verification: '对照两天日报。', recommendation: '提交人工审核。' };
const reply = value => new Response(JSON.stringify({ choices: [{ message: { content: value }, finish_reason: 'stop' }], usage: { total_tokens: 42 } }));

test('固定官方接口和模型，诊断只传服务端样例输入', async () => {
  let captured;
  const client = modelClient(config, async (url, options) => {
    captured = { url, body: JSON.parse(options.body), headers: options.headers };
    return reply(JSON.stringify(fixtureOutput));
  });
  const response = await client('diagnose', 'cpc');
  assert.equal(response.payload.ok, true);
  assert.deepEqual(response.payload.output, fixtureOutput);
  assert.equal(response.payload.usage.total_tokens, 42);
  assert.equal(captured.url, 'https://api.deepseek.com/chat/completions');
  assert.equal(captured.body.model, 'deepseek-flash');
  assert.deepEqual(captured.body.response_format, { type: 'json_object' });
  assert.equal(JSON.parse(captured.body.messages[1].content).rows.length, 2);
  assert.equal(captured.headers.authorization, 'Bearer ' + fakeKey);
  assert(!JSON.stringify(response).includes(fakeKey));
});

test('成功、缺少 Key、401、429、超时和空/损坏输出', async () => {
  assert.equal((await modelClient(config, async () => reply('AdPilot OK'))('test')).payload.ok, true);
  assert.equal((await modelClient({ ...config, key: '' }, () => assert.fail('must not call'))('test')).payload.error, 'KEY_MISSING');
  for (const [status, code] of [[401, 'INVALID_CREDENTIALS'], [429, 'RATE_LIMIT']]) {
    const body = (await modelClient(config, async () => new Response(fakeKey, { status }))('test')).payload;
    assert.equal(body.error, code);
    assert(!JSON.stringify(body).includes(fakeKey));
  }
  const timeout = modelClient(config, (_, options) => new Promise((_, reject) => {
    options.signal.addEventListener('abort', () => reject(options.signal.reason), { once: true });
  }));
  assert.equal((await timeout('test')).payload.error, 'TIMEOUT');
  for (const content of [' ', '{bad json', JSON.stringify({ observation: '缺字段' })]) {
    assert.equal((await modelClient(config, async () => reply(content))('diagnose', 'cpc')).payload.error, 'MODEL_OUTPUT_INVALID');
  }
});

test('HTTP 配置仅返回凭据状态，调用只接受同源与固定样例', async t => {
  let calls = 0;
  const server = appServer({ html: '<title>AdPilot</title>', config, request: async () => { calls++; return reply('AdPilot OK'); } });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => server.close());
  const origin = 'http://127.0.0.1:' + server.address().port;
  const request = (path, body, from = origin) => fetch(origin + path, {
    method: 'POST', headers: { origin: from, 'content-type': 'application/json' }, body: JSON.stringify(body)
  });
  const settings = await (await fetch(origin + '/api/model/config')).text();
  assert(settings.includes('"keyConfigured":true'));
  assert(!settings.includes(fakeKey));
  assert.equal((await request('/api/model/test', {}, 'http://other.example')).status, 403);
  assert.equal((await request('/api/model/diagnose', { fixture: 'cpc', externalReport: ['private'] })).status, 400);
  assert.equal(calls, 0);
  assert.equal((await request('/api/model/test', {})).status, 200);
  assert.equal(calls, 1);
});
