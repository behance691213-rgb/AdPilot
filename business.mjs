import { randomUUID } from 'node:crypto';
import { sampleScope, oceanSampleScope } from './context.mjs';
import { mkdir, readFile, rename, writeFile } from 'node:fs/promises';
import { join } from 'node:path';

const fields = ['platform','account','object','action','targetValue','currency','evidence','reason','verification'];
export const actionNames = Object.freeze({ budget: '调预算', pause: '暂停', resume: '恢复' });
const cents = n => Math.round(n * 100);
const validMoney = v => typeof v === 'number' && Number.isFinite(v) && v > 0 && v <= 100000 && v === cents(v) / 100;
const validText = v => typeof v === 'string' && v.trim().length > 0 && v.length <= 1000;
const money = (n, code) => (code === 'CNY' ? '¥' : code + ' ') + n.toFixed(2);

export function inspectProposal(proposal, context, current) {
  const issues = [];
  const issue = (field, code, message) => issues.push({ field, code, message });
  if (!proposal || Array.isArray(proposal) || typeof proposal !== 'object') {
    issue('proposal','FIELD_TYPE','建议须为结构化对象。');
    return { ok: false, issues, budget: null };
  }
  for (const key of Object.keys(proposal)) if (!fields.includes(key)) issue(key,'UNKNOWN_FIELD','不支持此字段。');
  for (const key of fields) if (!Object.hasOwn(proposal, key)) issue(key,'FIELD_REQUIRED','缺少必填字段。');
  for (const key of ['reason', 'verification']) if (!validText(proposal[key])) issue(key,'FIELD_TYPE','须填写 1–1000 字的说明。');
  for (const key of ['platform','account','object']) {
    if (!validText(proposal[key])) issue(key,'FIELD_TYPE','须填写对应文本标识。');
    else if (proposal[key] !== context.scope[key]) issue(key,'SCOPE_DENIED','超出本次运行允许的投放范围。');
  }
  const allowed = typeof proposal.action === 'string' && Object.hasOwn(actionNames, proposal.action);
  if (!allowed) issue('action','ACTION_DENIED','只支持调预算、暂停或恢复。');
  if (proposal.action === 'budget' && !validMoney(proposal.targetValue)) {
    issue('targetValue','FIELD_VALUE','调预算须填写大于零且最多两位小数的金额。');
  }
  if ((proposal.action === 'pause' && proposal.targetValue !== 'paused') || (proposal.action === 'resume' && proposal.targetValue !== 'active')) {
    issue('targetValue','FIELD_VALUE','暂停或恢复须使用对应的目标投放状态。');
  }
  if (proposal.currency !== current.currency) issue('currency','CURRENCY_MISMATCH','币种须与任务口径一致。');
  const rowRefs = context.rows.map(row => row.citation);
  const refs = [context.task, ...rowRefs, ...context.rules, ...context.practice];
  if (!Array.isArray(proposal.evidence) || !proposal.evidence.length || proposal.evidence.length > 80 || !proposal.evidence.every(validText)) {
    issue('evidence','FIELD_TYPE','须提供至少一条有效引用。');
  } else {
    proposal.evidence.forEach((ref,i) => {
      if (!refs.includes(ref)) issue('evidence['+i+']','REFERENCE_DENIED','引用不属于本次运行的有效上下文。');
    });
    if (!rowRefs.every(ref => proposal.evidence.includes(ref))) issue('evidence','REFERENCE_MISSING','须引用用于复算的每条原始日报。');
  }
  if (context.blockers.length) issue('context','CONTEXT_BLOCKED','本次上下文存在未解决的硬限制。');
  if (issues.length) return { ok: false, issues, budget: null };
  if (proposal.action === 'pause' && current.state !== 'active') issue('action','STATE_MISMATCH','仅投放中的计划可以暂停。');
  if (proposal.action === 'resume' && current.state !== 'paused') issue('action','STATE_MISMATCH','仅已暂停的计划可以恢复。');
  if (proposal.action === 'budget' && proposal.targetValue === current.current) issue('targetValue','NO_CHANGE','目标预算与当前预算相同。');

  const nextBudget = proposal.action === 'budget' ? proposal.targetValue : current.current;
  const nextState = proposal.action === 'pause' ? 'paused' : proposal.action === 'resume' ? 'active' : current.state;
  const oldUse = current.state === 'active' ? current.current : 0;
  const nextUse = nextState === 'active' ? nextBudget : 0;
  const total = (cents(current.other) + cents(nextUse)) / 100;
  const checks = context.documents.filter(d => context.rules.includes(d.ref)).map(d => {
    const r = d.data;
    // Pausing releases spend; it never sets a new plan budget or increases the task occupation.
    const skipped = proposal.action === 'pause';
    const actual = r.axis === 'task_daily' ? total : nextBudget;
    const margin = r.bound === 'max' ? cents(r.amount) - cents(actual) : cents(actual) - cents(r.amount);
    return { ref: d.ref, authority: r.authority, axis: r.axis, bound: r.bound, limit: r.amount, actual, skipped,
      passed: skipped || margin >= 0, difference: skipped ? 0 : Math.max(0, -margin) / 100 };
  });
  for (const check of checks.filter(x => !x.passed)) {
    issue('targetValue','BUDGET_BLOCKED','未通过 '+check.ref+'，差额 '+money(check.difference,current.currency)+'。');
  }
  const format = n => money(n,current.currency);
  const limit = checks.filter(r => r.axis === 'task_daily' && r.bound === 'max').reduce((min, r) => min == null ? r.limit : Math.min(min,r.limit),null);
  return {
    ok: !issues.length, issues,
    budget: { before: current.current, after: nextBudget, beforeState: current.state, afterState: nextState,
      dailyTotal: total, limit, formula: format(current.other + oldUse)+' − '+format(oldUse)+' + '+format(nextUse)+' = '+format(total),
      exceeds: Math.max(0,...checks.filter(r => r.bound === 'max').map(r => r.difference)),
      passed: !issues.length, checks, references: checks.map(r => r.ref) }
  };
}

const demoRoles = Object.freeze({
  operator: { label:'样例投手', submit:true, approve:false },
  reviewer: { label:'样例主管', submit:false, approve:true },
  viewer: { label:'样例只读用户', submit:false, approve:false }
});
const scopes=[sampleScope,oceanSampleScope];
const freshLedger=()=>({current:500,other:600,state:'active',currency:'CNY'});
const fresh=()=>({sequence:0,platforms:Object.fromEntries(scopes.map(s=>[s.platform,freshLedger()])),requests:[]});
const sameScope=(a,b)=>['platform','account','object'].every(key=>a[key]===b[key]);
const executionScenarios=new Set(['normal','drift','budget_pressure','permission_denied','timeout_applied','timeout_rejected','readback_mismatch']);
const invalid = (status,error,issues) => ({ status,error,...(issues ? {issues} : {}) });

export function createReviewStore(directory, workflow) {
  const file = join(directory,'business-review.json');
  let queue = Promise.resolve();
  async function read() {
    try {
      const data=JSON.parse(await readFile(file,'utf8'));
      if(!data.platforms){
        data.platforms=fresh().platforms;
        if(data.ledger)data.platforms[sampleScope.platform]=data.ledger;
        delete data.ledger;
      }
      return data;
    }
    catch (err) { if (err.code === 'ENOENT') return fresh(); throw err; }
  }
  async function persist(data) {
    await mkdir(directory,{recursive:true,mode:0o700});
    await writeFile(file+'.tmp',JSON.stringify(data,null,2),{mode:0o600});
    await rename(file+'.tmp',file);
  }
  function transaction(work) {
    const next = queue.catch(() => {}).then(async () => {
      const data = await read(), result = await work(data);
      if (result.write) await persist(data);
      const {write,...payload} = result;
      return payload;
    });
    queue = next;
    return next;
  }
  function audit(item,kind,actor,version,extra = {}) {
    item.audit.push({ kind, actor:demoRoles[actor].label, version, at:new Date().toISOString(),...extra });
  }
  const platformLedger=(data,scope)=>data.platforms[scope.platform];
  const detail=(data,item)=>({status:200,item:{...item,versions:item.versions.map(version=>{
    const execution=version.execution;
    return execution&&!execution.checkedAt?{...version,execution:{...execution,receipt:null}}:version;
  })},ledger:platformLedger(data,item.scope)});
  const executionError=(data,item,status,error,issues)=>({...detail(data,item),...invalid(status,error,issues),write:true});
  const pendingFor=(data,scope)=>data.requests.some(row=>sameScope(row.scope,scope)&&row.versions.at(-1).state==='pending_verification');
  const stamp=()=>new Date().toISOString();
  function baselineSame(a,b) {
    return ['current','other','state','currency'].every(k=>a[k]===b[k]);
  }

  function reconciliation(data,item,version,actor,observed={...platformLedger(data,item.scope)}){
    const run=version.execution;
    run.observed=observed;
    run.checkedAt=stamp();
    if(run.receipt?.status==='rejected'){
      run.state='failed';
      run.reason='PLATFORM_REJECTED';
      version.state='execution_failed';
      audit(item,'回读确认请求被拒绝',actor,version.version,{executionId:run.id});
    }else if(run.receipt?.status==='accepted'&&['current','state','currency'].every(k=>observed[k]===run.expected[k])){
      run.state='confirmed';
      run.reason=null;
      version.state='executed';
      audit(item,'样例执行与回读确认',actor,version.version,{executionId:run.id});
    }else{
      run.reason=run.receipt?.status==='accepted'?'READBACK_MISMATCH':'RESULT_UNKNOWN';
      audit(item,'回读结果待核验',actor,version.version,{executionId:run.id});
    }
    return {...detail(data,item),write:true};
  }
  async function execute(data,item,version,actor,scenario){
    if(version.state!=='approved')return invalid(409,'DECISION_DENIED');
    if(pendingFor(data,item.scope))return invalid(409,'OBJECT_RECONCILIATION_REQUIRED');
    const ledger=platformLedger(data,item.scope);
    const previous=version.execution;
    const run={id:previous?.id||randomUUID(),mode:'demo',state:'blocked',approvalVersion:version.version,
      approvedBefore:{...version.baseline},platformBefore:null,expected:null,observed:null,receipt:null,
      createdAt:previous?.createdAt||stamp(),checkedAt:null,submittedAt:null,submissions:0,reason:null};
    version.execution=run;
    if(scenario==='drift')ledger.current=(cents(ledger.current)+5000)/100;
    if(scenario==='budget_pressure')ledger.other=(cents(ledger.other)+30000)/100;
    run.platformBefore={...ledger};
    const gate=inspectProposal(version.proposal,item.context,ledger);
    run.checks=gate.budget?.checks||[];
    run.expected={...version.baseline,current:version.gate.budget.after,state:version.gate.budget.afterState};
    let blocked=null;
    if(scenario==='permission_denied')blocked='DEMO_PERMISSION_DENIED';
    else if(gate.budget?.checks.some(check=>!check.passed))blocked='PROPOSAL_BLOCKED';
    else if(!baselineSame(version.baseline,ledger))blocked='BASELINE_CHANGED';
    else if(!gate.ok)blocked='PROPOSAL_BLOCKED';
    if(blocked){
      run.reason=blocked;
      audit(item,'执行前校验拦截',actor,version.version,{executionId:run.id,reason:blocked});
      return executionError(data,item,blocked==='DEMO_PERMISSION_DENIED'?403:409,blocked,gate.issues);
    }
    run.state='pending';
    run.reason='RESULT_UNKNOWN';
    run.submittedAt=stamp();
    run.submissions=1;
    version.state='pending_verification';
    audit(item,'已登记模拟执行请求',actor,version.version,{executionId:run.id});
    // Persist the submission identity before applying anything to the simulated platform.
    await persist(data);
    if(scenario==='timeout_rejected'){
      run.receipt={id:run.id,status:'rejected'};
    }else{
      run.receipt={id:run.id,status:'accepted'};
      Object.assign(ledger,{current:run.expected.current,state:run.expected.state});
    }
    await persist(data);
    if(scenario.startsWith('timeout_')){
      audit(item,'提交超时，等待回读',actor,version.version,{executionId:run.id});
      return {...detail(data,item),write:true};
    }
    return reconciliation(data,item,version,actor,scenario==='readback_mismatch'?run.platformBefore:undefined);
  }

  return {
    sampleBaseline:scope=>transaction(data=>({...platformLedger(data,scope)})),
    list: () => transaction(data => ({status:200,ledger:platformLedger(data,sampleScope),ledgers:data.platforms,
      requests:data.requests.map(({id,runId,scope,versions})=>({
        id,runId,platform:scope.platform,version:versions.length,state:versions.at(-1).state,action:versions.at(-1).proposal.action
      }))})),
    get: id => transaction(data => {
      const item=data.requests.find(row=>row.id===id);
      return item ? detail(data,item) : invalid(404,'NOT_FOUND');
    }),
    submit(body) {
      return transaction(async data => {
        if (!demoRoles[body.actor]?.submit) return invalid(403,'DEMO_PERMISSION_DENIED');
        const found = await workflow.get(body.runId);
        if (found.status !== 200) return invalid(404,'NOT_FOUND');
        const run = found.run, draft = run.nodes.draft.output, proposal = run.nodes.strategy.output?.proposal;
        if (run.scenario === 'workspace' || !scopes.some(scope=>sameScope(scope,run.context.scope))) return invalid(403,'DEMO_SCOPE_DENIED');
        if (run.status !== 'ready' || !draft?.requiresHumanApproval || !proposal) return invalid(409,'PROPOSAL_BLOCKED',run.nodes.validation?.output?.issues || []);
        if (data.requests.some(item=>item.runId===run.id)) return invalid(409,'ALREADY_SUBMITTED');
        const ledger = platformLedger(data,run.context.scope);
        const before = run.nodes.validation.input.current;
        if (!baselineSame(before,ledger)) return invalid(409,'BASELINE_CHANGED');
        const gate = inspectProposal(proposal,run.context,ledger);
        if (!gate.ok) return invalid(409,'PROPOSAL_BLOCKED',gate.issues);
        const item = { id:'BR-'+String(++data.sequence).padStart(3,'0'), runId:run.id, scope:run.context.scope,
          asOf:run.context.asOf, evaluation:run.nodes.analytics.output, context:run.context,
          modelJudgment:run.nodes.strategy.output, versions:[],audit:[] };
        item.versions.push({version:1,proposal,baseline:{...ledger},gate,state:'pending',submitter:body.actor});
        audit(item,'提交审批',body.actor,1);
        data.requests.push(item);
        return {...detail(data,item),write:true};
      });
    },
    revise(body) {
      return transaction(data => {
        if (!demoRoles[body.actor]?.submit) return invalid(403,'DEMO_PERMISSION_DENIED');
        const item=data.requests.find(row=>row.id===body.id);
        if (!item) return invalid(404,'NOT_FOUND');
        const previous=item.versions.at(-1);
        if (body.version!==previous.version || ['executed','pending_verification'].includes(previous.state)) return invalid(409,'VERSION_MISMATCH');
        if (!validText(body.reason)) return invalid(400,'FIELD_VALUE');
        const ledger=platformLedger(data,item.scope);
        const proposal={...previous.proposal,targetValue:body.targetValue,reason:body.reason.trim()};
        const gate=inspectProposal(proposal,item.context,ledger);
        if (!gate.ok) return invalid(409,'PROPOSAL_BLOCKED',gate.issues);
        const version=previous.version+1;
        item.versions.push({version,proposal,baseline:{...ledger},gate,state:'pending',submitter:body.actor});
        audit(item,'更新审批版本并送审',body.actor,version,{ previousVersion:previous.version });
        return {...detail(data,item),write:true};
      });
    },
    decide(body) {
      return transaction(data => {
        if (!demoRoles[body.actor]?.approve) return invalid(403,'DEMO_PERMISSION_DENIED');
        if (body.mode!==undefined&&body.mode!=='demo') return invalid(403,'LIVE_EXECUTION_DISABLED');
        if (body.scenario!==undefined&&(body.decision!=='execute'||!executionScenarios.has(body.scenario))) return invalid(400,'FIELD_VALUE');
        const item=data.requests.find(row=>row.id===body.id);
        if (!item) return invalid(404,'NOT_FOUND');
        const version=item.versions.at(-1);
        if (body.version!==version.version) return invalid(409,'VERSION_MISMATCH');
        if(body.decision==='execute')return execute(data,item,version,body.actor,body.scenario||'normal');
        if(body.decision==='reconcile'){
          if(version.state!=='pending_verification'||!version.execution)return invalid(409,'DECISION_DENIED');
          return reconciliation(data,item,version,body.actor);
        }
        if(body.decision!=='approve'||version.state!=='pending')return invalid(409,'DECISION_DENIED');
        const ledger=platformLedger(data,item.scope);
        if (!baselineSame(version.baseline,ledger)) return invalid(409,'BASELINE_CHANGED');
        const gate=inspectProposal(version.proposal,item.context,ledger);
        if (!gate.ok) return invalid(409,'PROPOSAL_BLOCKED',gate.issues);
        version.state='approved';
        audit(item,'批准',body.actor,version.version);
        return {...detail(data,item),write:true};
      });
    }
  };
}
