import { mkdir, readFile, rename, writeFile } from 'node:fs/promises';
import { join } from 'node:path';

export const sampleScope = Object.freeze({
  enterprise: '户外装备样例企业', task: '户外装备种草增长', platform: '小红书聚光',
  account: '聚光样例账户', object: '户外装备种草'
});
export const oceanSampleScope = Object.freeze({
  ...sampleScope, platform:'巨量营销升级版', account:'巨量样例账户', object:'户外装备巨量计划'
});
export const executionSampleScope = scenario => /^(ocean|spotlight)-(budget|pause|resume)$/.test(scenario)
  ? scenario.startsWith('ocean-') ? oceanSampleScope : sampleScope : null;
export const sampleDate = '2026-12-09';
const keys = ['enterprise', 'task', 'platform', 'account', 'object'];
const kinds = ['report', 'business', 'rule', 'practice'];
const axes = ['plan_daily', 'task_daily'];
const currencies = /^[A-Z]{3}$/;
const idPattern = /^[A-Za-z0-9_-]{1,48}$/;
const identifier = value => typeof value === 'string' && idPattern.test(value);
const date = value => typeof value === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(value)
  && Number.isFinite(Date.parse(value)) && new Date(value).toISOString().slice(0, 10) === value;
const txt = (v, n = 150) => typeof v === 'string' && v.trim() === v && v.length > 0 && v.length <= n;
const amount = n => typeof n === 'number' && Number.isFinite(n) && n >= 0 && n <= 1e8 && Math.abs(Math.round(n * 100) / 100 - n) < 1e-8;
const integer = n => Number.isSafeInteger(n) && n >= 0;
const cents = n => Math.round(n * 100);
const nextDay = value => new Date(Date.parse(value) + 86400000).toISOString().slice(0, 10);
const byText = (a,b) => a.localeCompare(b);
const entry = (id, kind, title, version, scope, data, extra = {}) => ({
  id, kind, title, version, scope, source: 'AdPilot 内置样例',
  updatedAt: '2026-12-08', validFrom: '2026-12-01', validThrough: null, ...extra, data
});
const enterprise = { enterprise: sampleScope.enterprise };
const platform = { ...enterprise, platform: sampleScope.platform, account: sampleScope.account };
const sampleDocs = [
  entry('report-cpc', 'report', '聚光种草日报', 'v1', sampleScope, {
    rows: [
      { id: 'red-1207', date: '2026-12-07', spend: 600, clicks: 125, orders: 10 },
      { id: 'red-1208', date: '2026-12-08', spend: 660, clicks: 125, orders: 5 }
    ], currency: 'CNY'
  }),
  entry('task-policy', 'business', '种草任务目标与预算基线', 'v1', sampleScope, {
    currency: 'CNY', current: 500, other: 600, threshold: 4, dates: ['2026-12-07', '2026-12-08'],
    audience: null, creative: null, brand: '优先说明样例数据、验证周期和投放风险'
  }),
  entry('platform-cap', 'rule', '聚光任务日预算上限', 'v2', platform, {
    authority: 'platform', axis: 'task_daily', bound: 'max', amount: 1500, currency: 'CNY'
  }),
  entry('enterprise-cap', 'rule', '企业任务日预算上限', 'v2', { ...enterprise, task: sampleScope.task }, {
    authority: 'enterprise', axis: 'task_daily', bound: 'max', amount: 1200, currency: 'CNY'
  }),
  entry('enterprise-cap', 'rule', '上期企业日预算限制', 'v1', { ...enterprise, task: sampleScope.task }, {
    authority: 'enterprise', axis: 'task_daily', bound: 'max', amount: 900, currency: 'CNY'
  }, { validFrom: '2026-11-01', validThrough: '2026-11-30', updatedAt: '2026-11-01' }),
  entry('test-playbook', 'practice', '预算变动观察方法', 'v1', enterprise, { subtype: 'skill', text: '固定定向和素材，观察两个完整日报日的 CPC 与订单量。' }),
  entry('recap-1205', 'practice', '投放复盘', 'v1', { ...enterprise, task: sampleScope.task }, { subtype: 'retrospective', text: '流量结构变化只能作假设，需查看版位与素材拆分后验证。' }),
  entry('other-account', 'rule', '其他账户专用上限', 'v1', { ...enterprise, platform: sampleScope.platform, account: '其他样例账户' }, {
    authority: 'platform', axis: 'task_daily', bound: 'max', amount: 300, currency: 'CNY'
  })
];

export function builtInCatalog(scenario = 'normal', baseline = null) {
  let docs = structuredClone(sampleDocs);
  if (executionSampleScope(scenario)===oceanSampleScope) {
    for (const doc of docs) {
      if (doc.scope.platform===sampleScope.platform) doc.scope.platform=oceanSampleScope.platform;
      if (doc.scope.account===sampleScope.account) doc.scope.account=oceanSampleScope.account;
      if (doc.scope.object===sampleScope.object) doc.scope.object=oceanSampleScope.object;
      doc.title=doc.title.replaceAll('聚光','巨量');
    }
    for (const row of docs[0].data.rows) row.id=row.id.replace('red-','ocean-');
  }
  if (baseline) Object.assign(docs[1].data,{current:baseline.current,other:baseline.other,currency:baseline.currency});
  if (scenario === 'missing') docs[0].data.rows.pop();
  if (scenario === 'expired') docs = docs.filter(d => !(d.id === 'enterprise-cap' && d.version === 'v2'));
  if (scenario === 'conflict') docs.push(entry('platform-floor', 'rule', '聚光计划日预算下限', 'v1', platform, {
    authority: 'platform', axis: 'plan_daily', bound: 'min', amount: 650, currency: 'CNY'
  }));
  return docs;
}

export function validScope(scope) {
  return scope && keys.every(k => txt(scope[k])) && Object.keys(scope).every(k => keys.includes(k));
}

export function normalizeCatalog(input) {
  if (!Array.isArray(input) || input.length < 1 || input.length > 80) throw Error('资料包须包含 1–80 个资料条目。');
  const refs = new Set();
  return input.map((d, index) => {
    const fail = () => { throw Error('第 ' + (index + 1) + ' 条资料格式无效，请检查来源、范围、版本、有效期和内容。'); };
    if (!d || !identifier(d.id) || !identifier(d.version) || !txt(d.title) || !txt(d.source, 400)
      || !kinds.includes(d.kind) || !date(d.updatedAt) || !date(d.validFrom)
      || !(d.validThrough == null || date(d.validThrough) && d.validFrom <= d.validThrough)
      || !d.scope || !txt(d.scope.enterprise) || !Object.keys(d.scope).every(k => keys.includes(k) && txt(d.scope[k]))) fail();
    if (d.kind === 'report' && !keys.every(k => txt(d.scope[k]))) fail();
    const ref = d.id + '@' + d.version;
    if (refs.has(ref)) throw Error('资料 ID 与版本重复：' + ref);
    refs.add(ref);
    const v = d.data;
    if (!v || Array.isArray(v) || typeof v !== 'object') fail();
    let data;
    if (d.kind === 'report') {
      if (!currencies.test(v.currency || '') || !Array.isArray(v.rows) || !v.rows.length || v.rows.length > 60) fail();
      const set = new Set();
      data = { currency: v.currency, rows: v.rows.map(r => {
        if (!r || !identifier(r.id) || set.has(r.id) || !date(r.date) || !amount(r.spend) || !integer(r.clicks)
          || !(r.orders == null || integer(r.orders))) fail();
        set.add(r.id);
        return { id: r.id, date: r.date, spend: r.spend, clicks: r.clicks, orders: r.orders ?? null };
      }) };
    } else if (d.kind === 'business') {
      if (!currencies.test(v.currency || '') || !amount(v.current) || !amount(v.other) || !amount(v.threshold) || v.threshold <= 0
        || !Array.isArray(v.dates) || v.dates.length !== 2 || !v.dates.every(date) || nextDay(v.dates[0]) !== v.dates[1]
        || !['audience','creative','brand'].every(k => v[k] == null || txt(v[k], 500))) fail();
      data = { currency: v.currency, current: v.current, other: v.other, threshold: v.threshold, dates: [...v.dates],
        audience: v.audience || null, creative: v.creative || null, brand: v.brand || null };
    } else if (d.kind === 'rule') {
      if (!['platform','enterprise'].includes(v.authority) || !axes.includes(v.axis) || !['min','max'].includes(v.bound)
        || !amount(v.amount) || !currencies.test(v.currency || '') || v.authority === 'platform' && !d.scope.platform) fail();
      data = { authority: v.authority, axis: v.axis, bound: v.bound, amount: v.amount, currency: v.currency };
    } else {
      if (!['skill','retrospective'].includes(v.subtype) || !txt(v.text, 1200)) fail();
      data = { subtype: v.subtype, text: v.text };
    }
    return {
      ref, id: d.id, kind: d.kind, title: d.title, version: d.version, scope: { ...d.scope },
      source: d.source, updatedAt: d.updatedAt, validFrom: d.validFrom, validThrough: d.validThrough ?? null, data
    };
  });
}

export function buildContext(catalog, scope, asOf) {
  if (!validScope(scope) || !date(asOf)) throw Error('请填写完整企业、任务、平台、账户、投放对象和规则日期。');
  const docs = catalog.filter(d => keys.every(k => !d.scope[k] || d.scope[k] === scope[k]))
    .map(d => ({ ...structuredClone(d), status: d.updatedAt > asOf || d.validFrom > asOf ? 'future' : d.validThrough && d.validThrough < asOf ? 'expired' : 'active' }));
  const blockers = [], warnings = [];
  const active = kind => docs.filter(d => d.kind === kind && d.status === 'active');
  const blocker = (code, message, refs = []) => blockers.push({ code, message, refs });
  const tasks = active('business').sort((a, b) => Object.keys(b.scope).length - Object.keys(a.scope).length || byText(a.ref,b.ref));
  const top = tasks.filter(d => Object.keys(d.scope).length === Object.keys(tasks[0]?.scope || {}).length);
  const task = top.length === 1 ? top[0] : null;
  if (!tasks.length) blocker('TASK_CONTEXT_MISSING', '缺少生效的企业与任务资料。');
  else if (!task) blocker('TASK_CONTEXT_CONFLICT', '同一适用范围有多份生效任务资料，无法确定目标及预算基线。', top.map(d => d.ref));

  const sourceRules = active('rule');
  const versionsByScope = new Map();
  for (const r of sourceRules) {
    const group = JSON.stringify([r.id, ...keys.map(k => r.scope[k] ?? null)]);
    const refs = versionsByScope.get(group) || [];
    refs.push(r.ref);
    versionsByScope.set(group, refs);
  }
  for (const refs of versionsByScope.values()) {
    if (refs.length > 1) blocker('RULE_CONFLICT', '同一硬规则在相同范围内有多个生效版本，请先明确当前版本。', refs);
  }
  const requirements = sourceRules.filter(d => !task || d.data.currency === task.data.currency);
  const outOfCurrency = sourceRules.filter(d => task && d.data.currency !== task.data.currency);
  if (outOfCurrency.length) blocker('RULE_CURRENCY_MISMATCH', '适用硬限制的币种与任务币种不同，缺少可用的统一口径。', outOfCurrency.map(d => d.ref));
  for (const authority of ['platform','enterprise']) {
    if (!requirements.some(d => d.data.authority === authority)) {
      const expired = docs.filter(d => d.kind === 'rule' && d.status === 'expired' && d.data.authority === authority);
      blocker(expired.length ? 'RULE_EXPIRED' : 'RULE_MISSING', (authority === 'platform' ? '平台' : '企业') + '无可用的当前硬规则，先补齐当前版本。', expired.map(d => d.ref));
    }
  }

  const interval = { min: 0, max: null, lowerRefs: [], upperRefs: [] };
  if (task) {
    for (const r of requirements) {
      const adjusted = cents(r.data.amount) - (r.data.axis === 'task_daily' ? cents(task.data.other) : 0);
      if (r.data.bound === 'min' && adjusted >= interval.min) {
        interval.lowerRefs = [...(adjusted === interval.min ? interval.lowerRefs : []), r.ref];
        interval.min = adjusted;
      } else if (r.data.bound === 'max' && (interval.max == null || adjusted <= interval.max)) {
        interval.upperRefs = [...(adjusted === interval.max ? interval.upperRefs : []), r.ref];
        interval.max = adjusted;
      }
    }
    if (interval.max != null && interval.min > interval.max) blocker('RULE_CONFLICT', '计划日预算的可行下限高于上限，两类硬限制无法同时满足。', [...interval.lowerRefs, ...interval.upperRefs]);
  }

  const sourceReports = active('report');
  const reportRows = [];
  if (task) {
    for (const wanted of task.data.dates) {
      const choices = sourceReports.filter(d => d.data.currency === task.data.currency)
        .flatMap(d => d.data.rows.filter(row => row.date === wanted).map(row => ({ ...row, ref: d.ref, citation: d.ref + '#' + row.id })));
      if (wanted > asOf || choices.length !== 1 || choices[0].clicks === 0) {
        blocker('CORE_DATA_MISSING', '日报 ' + wanted + ' 缺失、重复、不可用或仍未形成。', choices.map(r => r.citation));
      } else reportRows.push(choices[0]);
    }
  }
  if (docs.some(d => d.status === 'expired')) warnings.push('过期资料保留在运行快照，仅供历史核对。');
  if (task && (!task.data.audience || !task.data.creative)) warnings.push('受众或素材细分资料不足，可基于日报继续诊断。');
  const practice = active('practice');
  return {
    asOf, scope: { ...scope }, documents: docs, excludedCount: catalog.length - docs.length, blockers, warnings, task: task?.ref ?? null,
    rows: reportRows, rules: requirements.map(d => d.ref), practice: practice.map(d => d.ref),
    budget: { min: interval.min / 100, max: interval.max == null ? null : interval.max / 100, lowerRefs: interval.lowerRefs, upperRefs: interval.upperRefs }
  };
}

export function createCatalogStore(directory) {
  const file = join(directory, 'context-catalog.json');
  let writing = Promise.resolve();
  return {
    async get() {
      try { return normalizeCatalog(JSON.parse(await readFile(file, 'utf8'))); }
      catch (err) { if (err.code === 'ENOENT') return null; throw err; }
    },
    replace(docs) {
      const normalized = normalizeCatalog(docs);
      const json = JSON.stringify(normalized, null, 2);
      writing = writing.catch(() => {}).then(async () => {
        await mkdir(directory, { recursive: true, mode: 0o700 });
        await writeFile(file + '.tmp', json, { mode: 0o600 });
        await rename(file + '.tmp', file);
      });
      return writing.then(() => normalized.length);
    }
  };
}
