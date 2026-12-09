import http from 'node:http';
import { readFile } from 'node:fs/promises';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { createWritePlanStore } from './write-plans.mjs';
import { WriteError } from './write-contract.mjs';
import { createReportStore } from './reports.mjs';
import { adsConfiguration, callbackPath, createAdsService } from './ad-platforms.mjs';
import { createWorkflowStore } from './workflow.mjs';
import { createReviewStore } from './business.mjs';
import { createEvaluationStore } from './evaluation.mjs';
import { createCatalogStore, builtInCatalog, sampleScope, sampleDate } from './context.mjs';

const endpoint = 'https://api.deepseek.com/chat/completions';
const models = new Set(['deepseek-flash', 'deepseek-v4-pro']);
const fixtures = Object.freeze({
  cpc: {
    title: '聚光种草样例',
    cpcThreshold: 4,
    currentDailyBudget: 500,
    otherDailyBudget: 600,
    taskDailyBudgetLimit: 1200,
    currency: 'CNY',
    rows: [
      { date: '2026-12-07', spend: 600, clicks: 125, orders: 10 },
      { date: '2026-12-08', spend: 660, clicks: 125, orders: 5 }
    ]
  }
});
const systemPrompt = '只分析提供的广告样例。输出 JSON 对象，例如 {"observation":"可从输入验证的事实","hypothesis":"待验证假设","verification":"下一步验证方式","recommendation":"人工审核建议"}。四个字段都是简短中文字符串，不确定则明确说明。建议不具备执行权限。';
const workflowPrompt = '只使用给定广告样例并输出 JSON。顶层文本字段 observation、hypothesis、recommendation、creative、verification；另须提供 proposal 对象，且恰好包含 platform、account、object、action、targetValue、currency、evidence、reason、verification。前三个复制输入 scope，currency 复制输入币种。action 只能是 budget、pause、resume；budget 的 targetValue 为正数金额（最多两位小数），pause 对应 paused，resume 对应 active。evidence 数组必须包含所有原始日报引用，且只能从 allowedEvidence 选择。事实与假设分开说明，禁止声称已执行。';
const evidencePrompt = '核对 analysis.rows 的原始证据后，逐行引用 citation；建议先试算并等待主管审批，预算不合规则保留结论说明。';
function redact(value,key) {
  if (typeof value === 'string') return value.replaceAll(key,'[redacted]');
  if (Array.isArray(value)) return value.map(item=>redact(item,key));
  if (value && typeof value === 'object') return Object.fromEntries(Object.entries(value).map(([name,item])=>[name.replaceAll(key,'[redacted]'),redact(item,key)]));
  return value;
}
const providerErrors = {
  400: 'INVALID_REQUEST', 401: 'INVALID_CREDENTIALS', 402: 'INSUFFICIENT_BALANCE',
  403: 'ACCESS_DENIED', 408: 'TIMEOUT', 422: 'INVALID_REQUEST',
  429: 'RATE_LIMIT', 500: 'PROVIDER_UNAVAILABLE', 503: 'PROVIDER_UNAVAILABLE', 504: 'TIMEOUT'
};

function send(res, status, payload) {
  res.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' });
  res.end(JSON.stringify(payload));
}

function error(code, status) {
  return { status, payload: { ok: false, error: code } };
}

export function configuration(env = process.env) {
  const model = (env.ADPILOT_MODEL || 'deepseek-flash').trim();
  const timeoutMs = Number(env.ADPILOT_MODEL_TIMEOUT_MS || 15000);
  if (!models.has(model)) throw Error('ADPILOT_MODEL 必须是 deepseek-flash 或 deepseek-v4-pro。');
  if (!Number.isInteger(timeoutMs) || timeoutMs < 100 || timeoutMs > 60000) throw Error('ADPILOT_MODEL_TIMEOUT_MS 必须为 100–60000 的整数。');
  return { model, timeoutMs, key: env.DEEPSEEK_API_KEY?.trim() || '' };
}

export function modelClient(config, request = fetch) {
  return async (kind, fixture) => {
    if (!config.key) return error('KEY_MISSING', 409);
    const workflow = kind === 'orchestration';
    if (!workflow && kind !== 'test' && (kind !== 'diagnose' || !Object.hasOwn(fixtures, fixture))) return error('INVALID_REQUEST', 400);
    const diagnostic = workflow || kind === 'diagnose';
    const started = performance.now();
    const controller = new AbortController();
    const pending = setTimeout(() => controller.abort(), config.timeoutMs);
    try {
      const response = await request(endpoint, {
        method: 'POST', redirect: 'error', signal: controller.signal,
        headers: { authorization: 'Bearer ' + config.key, 'content-type': 'application/json' },
        body: JSON.stringify({
          model: config.model, thinking: { type: 'disabled' }, max_tokens: workflow ? 1300 : diagnostic ? 720 : 48,
          ...(diagnostic ? { response_format: { type: 'json_object' } } : {}),
          messages: diagnostic
            ? [{ role: 'system', content: workflow ? workflowPrompt + (config.promptVersion === 'v1.1' ? evidencePrompt : '') : systemPrompt }, { role: 'user', content: JSON.stringify(workflow ? fixture : fixtures[fixture]) }]
            : [{ role: 'user', content: 'Reply only with the text AdPilot OK.' }]
        })
      });
      if (!response.ok) {
        await response.body?.cancel().catch(() => {});
        return error(providerErrors[response.status] || 'PROVIDER_ERROR', response.status === 429 ? 429 : 502);
      }
      const raw = await response.json();
      const choice = raw.choices?.[0];
      const content = choice?.message?.content;
      if (typeof content !== 'string' || !content.trim() || choice.finish_reason === 'length') return error('MODEL_OUTPUT_INVALID', 502);
      let output;
      if (diagnostic) {
        const parsed = JSON.parse(content);
        const fields = ['observation', 'hypothesis', 'verification', 'recommendation', ...(workflow ? ['creative'] : [])];
        if (!fields.every(name => typeof parsed?.[name] === 'string' && parsed[name].trim() && parsed[name].length <= 1000)) return error('MODEL_OUTPUT_INVALID', 502);
        output = Object.fromEntries(fields.map(name => [name, parsed[name].trim().replaceAll(config.key, '[redacted]')]));
        if (workflow) output.proposal = redact(parsed.proposal ?? null,config.key);
      }
      const usage = Object.fromEntries(['prompt_tokens', 'completion_tokens', 'total_tokens']
        .filter(k => Number.isInteger(raw.usage?.[k]) && raw.usage[k] >= 0).map(k => [k, raw.usage[k]]));
      return { status: 200, payload: { ok: true, model: config.model, mode: 'live', latencyMs: Math.round(performance.now() - started), usage, ...(diagnostic ? { output, ...(workflow ? {} : { fixture }) } : {}) } };
    } catch (err) {
      if (controller.signal.aborted) return error('TIMEOUT', 504);
      return error(err instanceof SyntaxError ? 'MODEL_OUTPUT_INVALID' : 'NETWORK_ERROR', 502);
    } finally { clearTimeout(pending); }
  };
}

export function appServer({ html, config, request = fetch, adsConfig = adsConfiguration(), adsClock = Date.now, runDirectory = fileURLToPath(new URL('./.runs', import.meta.url)) }) {
  const call = modelClient(config, request);
  const workflow = createWorkflowStore(runDirectory, call, undefined, scope=>review.sampleBaseline(scope));
  const catalog = createCatalogStore(runDirectory);
  const review = createReviewStore(runDirectory,workflow);
  const evaluation=createEvaluationStore(runDirectory,config,version=>modelClient({...config,model:version.model,promptVersion:version.prompt},request));
  const ads=createAdsService({directory:runDirectory,config:adsConfig,request,clock:adsClock});
  const writePlans=createWritePlanStore({directory:runDirectory,ads});
  const reports=createReportStore({directory:runDirectory,ads,clock:adsClock});
  let running = false;
  return http.createServer(async (req, res) => {
    const pathname = req.url?.split('?')[0];
    const localHosts=[`127.0.0.1:${req.socket.localPort}`,`localhost:${req.socket.localPort}`];
    const localHost=localHosts.includes(req.headers.host);
    const origin=req.headers.origin;
    const localOrigin=localHost&&origin===`http://${req.headers.host}`;
    const sendAdsError=error=>{
      const result=ads.asError(error);
      return send(res,result.status,result);
    };
    if(pathname?.startsWith('/api/ads/')){
      if(!localHost&&!ads.allowedHost(req.headers.host))return send(res,403,{error:'INVALID_ORIGIN'});
      if(req.method==='GET'&&pathname==='/api/ads/write-plans'){
        try{return send(res,200,await writePlans.list())}
        catch{return send(res,503,{error:'ADS_STORAGE_ERROR'})}
      }
      if(req.method==='GET'&&pathname==='/api/ads/report-status'){
        try{
          const query=new URL(req.url,'http://127.0.0.1').searchParams;
          return send(res,200,await reports.status(Object.fromEntries(query)));
        }catch(error){return sendAdsError(error)}
      }
      if(req.method==='GET'&&pathname==='/api/ads/status'){
        try{return send(res,200,{connections:await ads.status()})}catch(error){return sendAdsError(error)}
      }
      if(req.method==='GET'&&pathname.startsWith(callbackPath)){
        res.setHeader('referrer-policy','no-referrer');
        try{
          const id=pathname.slice(callbackPath.length), query=new URL(req.url,'http://127.0.0.1').searchParams;
          const result=await ads.callback(id,query,req.headers);
          res.writeHead(303,{'cache-control':'no-store','set-cookie':result.cookie,
            location:'/?ads='+encodeURIComponent(id)+'&result='+encodeURIComponent(result.result)});
          return res.end();
        }catch(error){
          const result=ads.asError(error);
          res.writeHead(result.status,{'content-type':'text/plain; charset=utf-8','cache-control':'no-store'});
          return res.end('授权回调未完成。请返回 AdPilot 广告账户连接页重新发起授权。');
        }
      }
    }
    if (req.method === 'GET' && pathname === '/') {
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' });
      return res.end(html);
    }
    if (req.method === 'GET' && pathname === '/api/model/config') {
      return send(res, 200, { ok: true, provider: 'DeepSeek', model: config.model, timeoutMs: config.timeoutMs, keyConfigured: Boolean(config.key) });
    }
    if (req.method === 'GET' && pathname === '/api/context/sample') {
      return send(res, 200, { documents: builtInCatalog(), scope: sampleScope, asOf: sampleDate });
    }
    if (req.method === 'GET' && pathname === '/api/context/status') {
      try {
        const docs = await catalog.get();
        return send(res, 200, { imported: docs?.length ?? 0, scope: sampleScope, asOf: sampleDate });
      } catch {
        return send(res, 503, { error: 'WORKFLOW_STORAGE_UNAVAILABLE' });
      }
    }
    if (req.method === 'GET' && (pathname === '/api/business/review' || pathname?.startsWith('/api/business/review/'))) {
      try {
        const result = pathname === '/api/business/review' ? await review.list() : await review.get(pathname.slice('/api/business/review/'.length));
        return send(res,result.status,result);
      } catch { return send(res,503,{error:'WORKFLOW_STORAGE_UNAVAILABLE'}); }
    }
    if (req.method === 'GET' && (pathname === '/api/evaluation' || pathname?.startsWith('/api/evaluation/'))) {
      try {
        const parts=pathname.split('/').slice(3);
        const result=pathname==='/api/evaluation'?await evaluation.list():parts.length===1?await evaluation.get(parts[0]):
          parts.length===4&&parts[1]==='trace'?await evaluation.trace(parts[0],parts[2],parts[3]):{status:404,error:'NOT_FOUND'};
        return send(res,result.status,result);
      } catch { return send(res,503,{error:'EVALUATION_STORAGE_UNAVAILABLE'}); }
    }
    if (req.method === 'GET' && pathname?.startsWith('/api/workflow/')) {
      try {
        const result = await workflow.get(pathname.slice('/api/workflow/'.length));
        return send(res, result.status, result);
      } catch {
        return send(res, 503, { error: 'WORKFLOW_STORAGE_UNAVAILABLE' });
      }
    }
    const adsAction=/^\/api\/ads\/(begin|select|check|renew|disconnect|demo|report-start|report-retry|write-draft|write-approve|write-execute|write-reconcile)$/.exec(pathname||'')?.[1];
    const runStart = pathname === '/api/workflow/start';
    const runResume = pathname === '/api/workflow/resume';
    const catalogImport = pathname === '/api/context/import';
    const evaluationStart = pathname === '/api/evaluation/start';
    const reviewAction = /^\/api\/business\/(submit|revise|decide)$/.exec(pathname || '')?.[1];
    if (req.method !== 'POST' || (!adsAction && !runStart && !runResume && !catalogImport && !reviewAction && !evaluationStart && !['/api/model/test', '/api/model/diagnose'].includes(pathname))) return send(res, 404, { ok: false, error: 'NOT_FOUND' });
    if (!localOrigin && !(adsAction && ads.allowedOrigin(origin, req.headers.host))) return send(res, 403, { ok: false, error: 'INVALID_ORIGIN' });
    if (!/^application\/json(?:;|$)/i.test(req.headers['content-type'] || '')) return send(res, 415, { ok: false, error: 'INVALID_REQUEST' });
    let size = 0;
    const chunks = [];
    try {
      for await (const chunk of req) {
        size += chunk.length;
        if (size > (catalogImport ? 131072 : 4096)) { send(res, 413, { ok: false, error: 'INVALID_REQUEST' }); return; }
        chunks.push(chunk);
      }
      const body = JSON.parse(Buffer.concat(chunks).toString('utf8'));
      if(adsAction){
        if(!body||Array.isArray(body)||typeof body!=='object')return send(res,400,{error:'ADS_INVALID_REQUEST'});
        try{
          if(adsAction.startsWith('write-')){
            const action=adsAction.slice(6);
            const ticket=action==='draft'?await writePlans.create(body):await writePlans.change(action,body);
            return send(res,200,{ticket});
          }
          if(adsAction==='report-start'||adsAction==='report-retry')return send(res,202,{job:await reports.start(adsAction,body)});
          if(adsAction==='begin'){
            if(Object.keys(body).length!==1||!Object.hasOwn(body,'id'))return send(res,400,{error:'ADS_INVALID_REQUEST'});
            const result=ads.begin(body.id,origin);
            res.setHeader('set-cookie',result.cookie);
            return send(res,200,{url:result.url});
          }
          return send(res,200,{connection:await ads.handle(adsAction,body)});
        }catch(error){
          if(error instanceof WriteError)return send(res,error.status,{error:error.code});
          return sendAdsError(error)
        }
      }
      if(evaluationStart){
        try { const result=await evaluation.start(body);return send(res,result.status,result); }
        catch { return send(res,503,{error:'EVALUATION_STORAGE_UNAVAILABLE'}); }
      }
      if (reviewAction) {
        const schema = { submit:['actor','runId'],revise:['actor','id','version','targetValue','reason'],decide:['actor','id','version','decision'] }[reviewAction];
        const allowed=reviewAction==='decide'?[...schema,'mode','scenario']:schema;
        if (!body || Array.isArray(body) || typeof body !== 'object' || Object.keys(body).some(k=>!allowed.includes(k))
          || !schema.every(k => Object.hasOwn(body,k)) || typeof body.actor !== 'string') return send(res,400,{error:'INVALID_REQUEST'});
        try {
          const result = await review[reviewAction](body);
          return send(res,result.status,result);
        } catch { return send(res,503,{error:'WORKFLOW_STORAGE_UNAVAILABLE'}); }
      }
      if (catalogImport) {
        if (!body || Array.isArray(body) || Object.keys(body).length !== 1 || !Array.isArray(body.documents)) return send(res, 400, { error: 'INVALID_CONTEXT' });
        try {
          return send(res, 200, { imported: await catalog.replace(body.documents) });
        } catch (err) {
          return send(res, err.code ? 503 : 400, err.code ? { error: 'WORKFLOW_STORAGE_UNAVAILABLE' } : { error: 'INVALID_CONTEXT', message: err.message });
        }
      }
      if (runStart || runResume) {
        const workspace = runStart && body?.scenario === 'workspace';
        if (!body || Array.isArray(body) || typeof body !== 'object' || Object.keys(body).length !== (runStart ? workspace ? 4 : 2 : 1)) return send(res, 400, { error: 'INVALID_REQUEST' });
        try {
          const local = workspace ? { catalog: await catalog.get(), scope: body.scope, asOf: body.asOf } : null;
          const result = runStart ? await workflow.start(body.scenario, body.mode, local) : await workflow.resume(body.id);
          return send(res, result.status, result);
        } catch {
          return send(res, 503, { error: 'WORKFLOW_STORAGE_UNAVAILABLE' });
        }
      }
      const test = pathname.endsWith('/test');
      if (test ? !body || Object.keys(body).length : !body || body.fixture !== 'cpc' || Object.keys(body).length !== 1) {
        return send(res, 400, { ok: false, error: 'INVALID_REQUEST' });
      }
      if (running) return send(res, 409, { ok: false, error: 'ALREADY_RUNNING' });
      running = true;
      try {
        const result = await call(test ? 'test' : 'diagnose', body.fixture);
        send(res, result.status, result.payload);
      } finally { running = false; }
    } catch {
      if (!res.headersSent) send(res, 400, { ok: false, error: 'INVALID_REQUEST' });
    }
  });
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const html = await readFile(new URL('./index.html', import.meta.url));
  const port = Number(process.env.ADPILOT_PORT || 8787);
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw Error('ADPILOT_PORT 必须为 1–65535 的整数。');
  const server = appServer({ html, config: configuration() });
  server.listen(port, '127.0.0.1', () => process.stdout.write(`AdPilot: http://127.0.0.1:${port}\n`));
}
