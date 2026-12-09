import { randomUUID } from 'node:crypto';
import { mkdir, readFile, rename, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';

import { inspectProposal } from './business.mjs';
import { builtInCatalog, sampleScope, executionSampleScope, sampleDate, normalizeCatalog, buildContext } from './context.mjs';

export const executionScenarios = Object.freeze({
  'ocean-budget':'巨量 · 调预算','ocean-pause':'巨量 · 暂停','ocean-resume':'巨量 · 恢复',
  'spotlight-budget':'聚光 · 调预算','spotlight-pause':'聚光 · 暂停','spotlight-resume':'聚光 · 恢复'
});
export const scenarios = Object.freeze({
  ...executionScenarios,
  normal: '资料齐全 · 正常降预算', over: '超预算拦截', missing: '核心日报缺失',
  retry: '连续超时后恢复', conflict: '规则冲突', expired: '仅有过期企业规则', illegal: '非法金额', unauthorized: '越权投放对象', 'bad-reference': '越权证据', pause: '暂停投放', resume: '恢复投放', workspace: '本地资料包'
});
const nodeIds = ['supervisor', 'analytics', 'audience', 'strategy', 'validation', 'budget', 'draft'];
const transient = new Set(['TIMEOUT', 'NETWORK_ERROR', 'RATE_LIMIT', 'PROVIDER_UNAVAILABLE']);
const labels = {
  KEY_MISSING: '请配置模型凭据后重试。', INVALID_CREDENTIALS: '请修正模型凭据后重试。',
  TIMEOUT: '模型响应超时。', NETWORK_ERROR: '模型连接中断。', RATE_LIMIT: '模型限流。',
  PROVIDER_UNAVAILABLE: '模型服务暂不可用。', MODEL_OUTPUT_INVALID: '策略输出格式或关键字段校验失败。',
  CORE_DATA_MISSING: '需要连续两日且点击数大于零的完整日报。', INTERRUPTED: '服务重启时该节点尚未完成。',
  BUDGET_BLOCKED: '候选预算未通过硬限制。', PROPOSAL_BLOCKED: '结构化建议未通过字段、权限或证据校验。',
  TASK_CONTEXT_MISSING: '缺少生效的任务资料。', TASK_CONTEXT_CONFLICT: '存在多份同范围的任务资料。',
  RULE_MISSING: '缺少当前硬规则。', RULE_EXPIRED: '当前硬规则已过期。',
  RULE_CONFLICT: '平台与企业硬限制无法同时满足。', RULE_CURRENCY_MISMATCH: '规则和任务币种口径不一致。'
};
const manualCodes = new Set([...transient, 'KEY_MISSING', 'INVALID_CREDENTIALS', 'INTERRUPTED']);
const clone = value => structuredClone(value);
const cents = value => Math.round(value * 100);
const currency = (value, code = 'CNY') => (code === 'CNY' ? '¥' : code + ' ') + value.toFixed(2);
const string = value => typeof value === 'string' && value.trim().length > 0 && value.length <= 1000;

class NodeFailure extends Error {
  constructor(code) {
    super(labels[code] || '模型调用未完成，请检查模型设置。');
    this.code = code;
  }
}

export function createWorkflowStore(directory, callModel, wait = ms => new Promise(r => setTimeout(r, ms)), sampleBaseline = null) {
  const cache = new Map();
  const activeRuns = new Map();
  let liveRunId = null;
  const file = id => join(directory, id + '.json');

  function validateId(id) {
    return typeof id === 'string' && /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/.test(id);
  }

  // Capture each snapshot before queuing it. Parallel stages share one serial write chain.
  function save(record) {
    const snapshot = JSON.stringify(record.run, null, 2);
    record.writes = record.writes.catch(() => {}).then(async () => {
      await mkdir(dirname(file(record.run.id)), { recursive: true, mode: 0o700 });
      await writeFile(file(record.run.id) + '.tmp', snapshot, { mode: 0o600 });
      await rename(file(record.run.id) + '.tmp', file(record.run.id));
    });
    return record.writes;
  }

  async function load(id) {
    if (!validateId(id)) return null;
    if (cache.has(id)) return cache.get(id);
    let run;
    try { run = JSON.parse(await readFile(file(id), 'utf8')); }
    catch (err) { if (err.code === 'ENOENT') return null; throw err; }
    if (cache.has(id)) return cache.get(id);
    const record = { run, writes: Promise.resolve() };
    cache.set(id, record);
    if (run.status === 'running') {
      run.status = 'stopped';
      run.failure = 'INTERRUPTED';
      for (const node of Object.values(run.nodes)) {
        if (node.status === 'running') {
          node.status = 'failed';
          node.error = 'INTERRUPTED';
          if (node.attempts.at(-1)?.status === 'running') Object.assign(node.attempts.at(-1), {
            status: 'failed', code: 'INTERRUPTED',
            endedAt: new Date().toISOString(),
            elapsedMs: Math.max(0, Date.now() - Date.parse(node.attempts.at(-1).startedAt))
          });
        }
      }
      await save(record);
    }
    return record;
  }

  function launch(record) {
    const { run } = record;
    if (activeRuns.has(run.id)) return;
    if (run.mode === 'live') liveRunId = run.id;
    const job = execute(record).catch(async () => {
      run.status = 'stopped';
      run.failure = 'INTERRUPTED';
      for (const node of Object.values(run.nodes)) {
        if (node.status !== 'running') continue;
        node.status = 'failed';
        node.error = 'INTERRUPTED';
        const attempt = node.attempts.at(-1);
        if (attempt?.status === 'running') Object.assign(attempt, {
          status: 'failed', code: 'INTERRUPTED', endedAt: new Date().toISOString(),
          elapsedMs: Math.max(0, Date.now() - Date.parse(attempt.startedAt))
        });
      }
      await save(record).catch(() => {});
    }).finally(() => {
      activeRuns.delete(run.id);
      if (liveRunId === run.id) liveRunId = null;
    });
    activeRuns.set(run.id, job);
  }

  async function execute(record) {
    const { run } = record;
    run.status = 'running';
    run.failure = null;
    await save(record);
    const context = run.context;
    const task = context.documents.find(d => d.ref === context.task);
    const activeRules = context.documents.filter(d => context.rules.includes(d.ref));
    const fixture = {
      ...task?.data, task: context.scope.task, target: context.scope.object, reportRows: context.rows,
      limit: activeRules.filter(d => d.data.axis === 'task_daily' && d.data.bound === 'max')
        .reduce((min, d) => min == null ? d.data.amount : Math.min(min, d.data.amount), null)
    };
    async function step(id, input, perform) {
      const node = run.nodes[id];
      if (node.status === 'done' || node.status === 'warning' || node.status === 'blocked') return node.output;
      // Preserve non-retryable failed branches during recovery.
      if (node.status === 'failed' && !manualCodes.has(node.error)) return null;
      node.input = clone(input);
      for (let automatic = 0; automatic < 2; automatic++) {
        const started = Date.now(), attempt = { number: node.attempts.length + 1, startedAt: new Date(started).toISOString(), status: 'running' };
        node.status = 'running';
        node.error = null;
        node.attempts.push(attempt);
        await save(record);
        try {
          const { data, warning, blocked } = await perform(attempt.number);
          node.output = data;
          node.status = blocked ? 'blocked' : warning ? 'warning' : 'done';
          node.warning = warning || null;
          Object.assign(attempt, { status: node.status, endedAt: new Date().toISOString(), elapsedMs: Date.now() - started });
          await save(record);
          return data;
        } catch (err) {
          if (!(err instanceof NodeFailure)) throw err;
          node.status = 'failed';
          node.error = err.code;
          Object.assign(attempt, { status: 'failed', endedAt: new Date().toISOString(), elapsedMs: Date.now() - started, code: err.code });
          await save(record);
          if (!transient.has(err.code) || automatic === 1) return null;
          await wait(150);
        }
      }
    }

    const plan = await step('supervisor', {
      scope: context.scope, asOf: context.asOf, references: [context.task, ...context.rules].filter(Boolean)
    }, async () => {
      const issue = context.blockers.find(b => b.code !== 'CORE_DATA_MISSING');
      if (issue) throw new NodeFailure(issue.code);
      return { data: { task: fixture.task, target: fixture.target, dateRange: fixture.dates, branches: ['analytics', 'audience'], join: 'strategy', references: [context.task, ...context.rules] } };
    });
    if (!plan) return stop(record, run.nodes.supervisor.error);
    const [analysis, audience] = await Promise.all([
      step('analytics', { dateRange: plan.dateRange, rows: fixture.reportRows, threshold: fixture.threshold, references: [context.task, ...fixture.reportRows.map(r => r.citation)] }, async () => {
        if (context.blockers.some(b => b.code === 'CORE_DATA_MISSING') || fixture.reportRows.length !== 2) throw new NodeFailure('CORE_DATA_MISSING');
        const metricRows = fixture.reportRows.map(r => ({
          ...r, cpc: r.spend / r.clicks, formula: currency(r.spend, fixture.currency) + ' ÷ ' + r.clicks + ' = ' + currency(r.spend / r.clicks, fixture.currency)
        }));
        return { data: { rows: metricRows, threshold: fixture.threshold, consecutive: metricRows.every(r => r.cpc > fixture.threshold) } };
      }),
      step('audience', { audienceBreakdown: fixture.audience, creativePerformance: fixture.creative, references: [context.task] }, async () => {
        const missing = [!fixture.audience && '受众拆分报表', !fixture.creative && '素材表现明细'].filter(Boolean);
        return { data: { action: '沿用现有定向；变更前由投手核对细分资料', evidence: [context.task], missing },
          warning: missing.length ? missing.join('、') + '不足，保留原定向或素材。' : null };
      })
    ]);
    if (!analysis || !audience) return stop(record, run.nodes.analytics.error || run.nodes.audience.error);
    const sampleAction=executionSampleScope(run.scenario)?run.scenario.split('-')[1]:run.scenario;
    const strategyInput = {
      analysis, audience, currentBudget: fixture.current, currency: fixture.currency, scope: context.scope,
      currentState: run.sampleState ?? (sampleAction === 'resume' ? 'paused' : 'active'),
      allowedEvidence: [context.task, ...analysis.rows.map(r => r.citation), ...context.rules, ...context.practice],
      context: {
        brand: fixture.brand,
        rules: activeRules.map(d => ({ ref: d.ref, ...d.data })),
        practice: context.documents.filter(d => context.practice.includes(d.ref)).map(d => ({ ref: d.ref, text: d.data.text }))
      }
    };
    const strategy = await step('strategy', strategyInput, async number => {
      if (run.mode === 'mock' && run.scenario === 'retry' && number <= 2) throw new NodeFailure('TIMEOUT');
      const targetBudget = run.scenario === 'illegal' ? -100 : run.scenario === 'over' ? 700 : Math.max(0.01, Math.round(cents(fixture.current) * 0.8) / 100);
      const references = [context.task, ...analysis.rows.map(r => r.citation), ...context.rules, ...context.practice];
      if (run.mode === 'live') {
        const response = await callModel('orchestration', strategyInput);
        if (!response.payload.ok) throw new NodeFailure(response.payload.error);
        const o = response.payload.output;
        if (!validStrategy(o)) throw new NodeFailure('MODEL_OUTPUT_INVALID');
        return { data: { ...o, references, model: response.payload.model, usage: response.payload.usage, source: 'DeepSeek' } };
      }
      const action = ['pause','resume'].includes(sampleAction) ? sampleAction : 'budget';
      const proposal = {
        platform: context.scope.platform, account: context.scope.account,
        object: run.scenario === 'unauthorized' ? '其他未授权计划' : context.scope.object,
        action, targetValue: action === 'pause' ? 'paused' : action === 'resume' ? 'active' : targetBudget,
        currency: fixture.currency, evidence: run.scenario === 'bad-reference' ? [...references,'other-account@v1#private-row'] : references,
        reason: action === 'budget' ? '基于所引日报提出预算调整建议。' : '验证'+(action==='pause'?'暂停':'恢复')+'的人工审批流程。',
        verification: '观察操作后的投放状态与后续完整日报。'
      };
      return { data: {
        observation: analysis.rows.map(r => r.date + ' CPC ' + currency(r.cpc, fixture.currency)).join('；') + '。阈值 ' + currency(fixture.threshold, fixture.currency) + '。',
        hypothesis: '流量或竞价结构变化可能抬高点击成本。', recommendation: '评估模拟预算变更，并由人工核对与决定。',
        proposal, targetBudget, creative: fixture.creative ? '以任务素材明细为依据，投手复核后再更改。' : '素材明细不足，保留现有素材并补充素材级报表。',
        verification: '观察两个完整日报日的 CPC 与订单量。', source: '确定性样例策略', references
      } };
    });
    if (!strategy) return stop(record, run.nodes.strategy.error);
    const before = { current: fixture.current, other: fixture.other, currency: fixture.currency, state: strategyInput.currentState };
    const gate = await step('validation', { proposal: strategy.proposal, scope: context.scope, current: before }, async () => {
      const result = inspectProposal(strategy.proposal, context, before);
      return { data: result, blocked: !result.ok && !result.budget };
    });
    if (!gate?.budget) return stop(record, 'PROPOSAL_BLOCKED');
    const budget = await step('budget', {
      current: fixture.current, other: fixture.other, limit: fixture.limit, target: strategy.proposal.targetValue,
      currency: fixture.currency, references: context.rules
    }, async () => ({ data: gate.budget, blocked: !gate.ok }));
    if (!gate.ok) return stop(record, budget.checks.some(check => !check.passed) ? 'BUDGET_BLOCKED' : 'PROPOSAL_BLOCKED');
    await step('draft', { budget, proposal: strategy.proposal, plan }, async () => ({
      data: { target: fixture.target, before: budget.before, proposed: budget.after, requiresHumanApproval: true, execution: 'simulation_only' }
    }));
    run.status = 'ready';
    await save(record);
  }

  function stop(record, reason) {
    record.run.status = ['BUDGET_BLOCKED','PROPOSAL_BLOCKED'].includes(reason) ? 'blocked' : 'stopped';
    record.run.failure = reason;
    return save(record);
  }

  return {
    async start(scenario, mode, local = null) {
      if (!Object.hasOwn(scenarios, scenario) || !['mock', 'live'].includes(mode) || mode === 'live' && scenario !== 'normal') return { status: 400, error: 'INVALID_REQUEST' };
      let context, baseline;
      try {
        if (scenario === 'workspace' && !local?.catalog) return { status: 409, error: 'CATALOG_MISSING' };
        const scope=executionSampleScope(scenario);
        if(scope&&sampleBaseline)baseline=await sampleBaseline(scope);
        context = scenario === 'workspace'
          ? buildContext(local.catalog, local.scope, local.asOf)
          : buildContext(normalizeCatalog(builtInCatalog(scenario,baseline)), scope||sampleScope, sampleDate);
      } catch (err) { return { status: 400, error: 'INVALID_CONTEXT', message: err.message }; }
      if (mode === 'live' && liveRunId) return { status: 409, error: 'ALREADY_RUNNING' };
      if (activeRuns.size >= 8) return { status: 409, error: 'ALREADY_RUNNING' };
      const run = { id: randomUUID(), scenario, mode, status: 'running', createdAt: new Date().toISOString(), failure: null, context, ...(baseline?{sampleState:baseline.state}:{}),
        nodes: Object.fromEntries(nodeIds.map(id => [id, { status: 'pending', attempts: [], input: null, output: null }])) };
      const record = { run, writes: Promise.resolve() };
      cache.set(run.id, record);
      launch(record);
      await record.writes;
      return { status: 202, run: clone(run) };
    },
    async get(id) {
      const record = await load(id);
      if (!record) return { status: 404, error: 'NOT_FOUND' };
      if (record.run.status !== 'running') await activeRuns.get(id);
      const run = clone(record.run);
      return { status: 200, run, canResume: !activeRuns.has(id) && run.status === 'stopped' && manualCodes.has(run.failure) };
    },
    async resume(id) {
      const record = await load(id);
      if (!record) return { status: 404, error: 'NOT_FOUND' };
      const { run } = record;
      if (activeRuns.has(id) || run.status !== 'stopped' || !manualCodes.has(run.failure)
        || run.mode === 'live' && liveRunId || activeRuns.size >= 8) return { status: 409, error: 'RESUME_NOT_AVAILABLE' };
      launch(record);
      await record.writes;
      return { status: 202, run: clone(run) };
    }
  };
}

function validStrategy(o) {
  return o && ['observation', 'hypothesis', 'recommendation', 'creative', 'verification'].every(k => string(o[k]));
}
