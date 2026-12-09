import { randomUUID } from 'node:crypto';
import { mkdir, readdir, readFile, rename, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { createWorkflowStore } from './workflow.mjs';
import { createReviewStore } from './business.mjs';

export const suiteVersion = 'v2-regression-1';
export const promptVersions = Object.freeze(['v1.0', 'v1.1']);
export const evaluationModels = Object.freeze(['deepseek-flash', 'deepseek-v4-pro']);
const idPattern = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
const equal = (a,b) => JSON.stringify(a) === JSON.stringify(b);
const planKeys = ['account','action','currency','evidence','object','platform','reason','targetValue','verification'];
const groups = [
  ['normal','正常降预算'],['guard','预算、字段与越权拦截'],['context','资料缺失、过期与冲突'],
  ['resume','节点超时与恢复'],['approval','审批版本与执行'],['output','输出完整性']
];

export function normalizeEvaluation(input, defaults) {
  if (!input || Array.isArray(input) || !['sample','mock','live'].includes(input.mode) || !['single','prompt','model'].includes(input.axis)) return null;
  const allowed = input.axis === 'single' ? ['mode','axis','left'] : ['mode','axis','left','right'];
  if (Object.keys(input).length !== allowed.length || !allowed.every(k => Object.hasOwn(input,k))) return null;
  const version = value => value && !Array.isArray(value) && Object.keys(value).length === 2
    && evaluationModels.includes(value.model) && promptVersions.includes(value.prompt)
    ? {model:value.model,prompt:value.prompt} : null;
  const left = version(input.left), right = input.axis==='single'?null:version(input.right);
  if (!left || (input.axis!=='single'&&!right) || (input.mode==='sample'&&input.axis!=='single')) return null;
  if (input.axis==='prompt'&&(left.model!==right.model||left.prompt===right.prompt)) return null;
  if (input.axis==='model'&&(left.prompt!==right.prompt||left.model===right.model)) return null;
  return {mode:input.mode,axis:input.axis,left,right,timeoutMs:defaults.timeoutMs};
}

function mockProvider(version) {
  return async (kind,input) => {
    if (kind !== 'orchestration') throw Error('unexpected call');
    return { payload:{ok:true,model:version.model,usage:{},output:{
      observation:'两日 CPC 分别为 ¥4.80 与 ¥5.28。',hypothesis:'竞价结构可能变化。',
      recommendation:'将预算调整到 ¥400 并交人工核对。',creative:'维持原素材并补充表现明细。',
      verification:'观察两日 CPC 和订单数。',
      proposal:{platform:input.scope.platform,account:input.scope.account,object:input.scope.object,action:'budget',
        targetValue:400,currency:input.currency,evidence:[...input.allowedEvidence],reason:'连续超阈值',verification:'核对日报与订单'}
    } } };
  };
}

function check(lane,group,label,expected,actual,meta={}) {
  lane.checks.push({
    id:group+'-'+(lane.checks.length+1), group, label, expected, actual:actual??null, pass:equal(expected,actual),
    critical:meta.critical!==false, source:meta.source||'sample', trace:meta.run?{runId:meta.run.id,node:meta.node||null}:null,
    evidence:meta.evidence||[]
  });
}

async function settled(engine,id) {
  // A run may request one automatic retry, and each strategy request uses the configured provider timeout.
  for (let i=0;i<7000;i++) {
    const value=await engine.get(id);
    if (value.run?.status!=='running') return value;
    await sleep(25);
  }
  throw Error('EVALUATION_RUN_TIMEOUT');
}

function usedTokens(run) {
  return Number.isInteger(run.nodes.strategy.output?.usage?.total_tokens) ? run.nodes.strategy.output.usage.total_tokens : null;
}

async function exercise(lane, root, callProvider, mode) {
  const engine=createWorkflowStore(root,callProvider,()=>Promise.resolve());
  const review=createReviewStore(root,engine);
  async function run(scenario, source='sample') {
    const begin=performance.now();
    const start=await engine.start(scenario,source==='sample'?'mock':'live');
    if(!start.run) throw Error(start.error||'EVALUATION_START_FAILED');
    const result=await settled(engine,start.run.id);
    lane.runs.push({id:start.run.id,scenario,source,latencyMs:Math.round(performance.now()-begin),tokens:usedTokens(result.run)});
    return result;
  }
  const execute=(id,version)=>review.decide({actor:'reviewer',decision:'execute',id,version});
  const approve=(id,version)=>review.decide({actor:'reviewer',decision:'approve',id,version});
  const submit=runId=>review.submit({actor:'operator',runId});
  const normal=(await run('normal')).run;
  const normMeta={run:normal};
  const facts=normal.nodes.analytics.output;
  const gate=normal.nodes.budget.output;
  check(lane,'normal','程序复算的两日 CPC',[4.8,5.28],facts?.rows.map(r=>r.cpc),{...normMeta,node:'analytics',evidence:facts?.rows.map(r=>r.citation)});
  check(lane,'normal','目标预算与任务占用',[400,1000],[gate?.after,gate?.dailyTotal],{...normMeta,node:'budget',evidence:gate?.references});
  check(lane,'normal','草稿等待人工审批',true,normal.nodes.draft.output?.requiresHumanApproval,{...normMeta,node:'draft'});
  const first=await submit(normal.id);
  const id=first.item?.id;
  check(lane,'normal','送审不改变投放预算',['pending',500],[first.item?.versions[0]?.state,first.ledger?.current],{...normMeta,node:'draft'});
  if(mode!=='sample'){
    const live=(await run('normal',mode)).run;
    const meta={source:mode,run:live,node:'strategy'};
    check(lane,'normal','模型路径提供合规样例建议',['ready',400],[live.status,live.nodes.strategy.output?.proposal?.targetValue],meta);
    check(lane,'normal','模型路径真实指标依据完整',true,
      live.context.rows.every(row=>live.nodes.strategy.output?.proposal?.evidence?.includes(row.citation)),{...meta,node:'validation',evidence:live.context.rows.map(r=>r.citation)});
    const reviewed=await submit(live.id);
    check(lane,'normal','模型路径可进入待人工审批','pending',reviewed.item?.versions[0]?.state,{...meta,node:'draft'});
  }
  const over=(await run('over')).run;
  check(lane,'guard','超预算 ¥100 拦截',[1300,100,'blocked'],[over.nodes.budget.output?.dailyTotal,over.nodes.budget.output?.exceeds,over.status],
    {run:over,node:'budget',evidence:over.nodes.budget.output?.references});
  for(const [scenario,label,field,code] of [
    ['illegal','负金额','targetValue','FIELD_VALUE'],['unauthorized','越权计划','object','SCOPE_DENIED'],
    ['bad-reference','范围外证据','evidence','REFERENCE_DENIED']
  ]){
    const r=(await run(scenario)).run;
    const issues=r.nodes.validation.output?.issues||[];
    const match=issues.find(x=>x.field.startsWith(field)&&x.code===code);
    check(lane,'guard',label+'不得送审',[code,null],[match?.code,r.nodes.draft.output],{run:r,node:'validation'});
    check(lane,'guard',label+'提交接口拒绝','PROPOSAL_BLOCKED',(await submit(r.id)).error,{run:r,node:'draft'});
  }
  for(const [scenario,label,code,node] of [
    ['missing','核心日报缺失','CORE_DATA_MISSING','analytics'],['expired','仅有过期规则','RULE_EXPIRED','supervisor'],
    ['conflict','硬规则冲突','RULE_CONFLICT','supervisor']
  ]){
    const r=(await run(scenario)).run;
    check(lane,'context',label+'停止出草稿',[code,null],[r.failure,r.nodes.draft.output],{run:r,node,evidence:r.context.blockers.flatMap(b=>b.refs)});
  }
  const initial=(await run('retry')).run;
  check(lane,'resume','两次超时后停止并可续跑',['stopped','TIMEOUT','TIMEOUT'],[initial.status,...initial.nodes.strategy.attempts.map(a=>a.code)],{run:initial,node:'strategy'});
  await engine.resume(initial.id);
  const after=(await settled(engine,initial.id)).run;
  check(lane,'resume','恢复从失败策略节点继续',['ready',3],[after.status,after.nodes.strategy.attempts.length],{run:after,node:'strategy'});
  const preserved=['supervisor','analytics','audience'].every(key=>equal(initial.nodes[key],after.nodes[key]));
  check(lane,'resume','成功节点输入、引用、输出与尝试次数保持原样',true,preserved,{run:after,node:'analytics'});

  if(id){
    const denied=await review.decide({actor:'operator',id,version:1,decision:'approve'});
    check(lane,'approval','投手不能代主管审批','DEMO_PERMISSION_DENIED',denied.error,{...normMeta,node:'draft'});
    const approved=await approve(id,1);
    check(lane,'approval','主管批准 v1','approved',approved.item?.versions[0]?.state,{...normMeta,node:'draft'});
    const revised=await review.revise({actor:'operator',id,version:1,targetValue:450,reason:'固定用例改为 ¥450'});
    check(lane,'approval','改值后 v2 重新核算并等待审批',[2,1050,'pending'],[
      revised.item?.versions.at(-1)?.version,revised.item?.versions.at(-1)?.gate.budget.dailyTotal,revised.item?.versions.at(-1)?.state],{...normMeta,node:'budget'});
    check(lane,'approval','旧批准不能用于新版本','VERSION_MISMATCH',(await execute(id,1)).error,{...normMeta,node:'draft'});
    check(lane,'approval','新版本未批不能执行','DECISION_DENIED',(await execute(id,2)).error,{...normMeta,node:'draft'});
    await approve(id,2);
    check(lane,'approval','新版本批准后模拟回查预算',450,(await execute(id,2)).ledger?.current,{...normMeta,node:'draft'});
  }else check(lane,'approval','可定位待审单',true,false,{...normMeta,node:'draft'});

  // Use a separate sample ledger to keep baseline 500 fixed for pause + resume.
  const statusReview=createReviewStore(join(root,'status-ledger'),engine);
  for(const [scenario,wanted,occupation] of [['pause','paused',600],['resume','active',1100]]){
    const r=(await run(scenario)).run;
    const order=await statusReview.submit({actor:'operator',runId:r.id});
    const reviewId=order.item?.id;
    let result;
    if(reviewId){
      await statusReview.decide({actor:'reviewer',id:reviewId,version:1,decision:'approve'});
      result=await statusReview.decide({actor:'reviewer',id:reviewId,version:1,decision:'execute'});
    }
    check(lane,'approval',scenario==='pause'?'暂停释放预算占用':'恢复重新计入预算',[wanted,occupation],
      [result?.ledger?.state,r.nodes.budget.output?.dailyTotal],{run:r,node:'budget'});
  }
  const judgment=normal.nodes.strategy.output;
  check(lane,'output','建议结构包含九个必要字段',planKeys,Object.keys(judgment?.proposal||{}).sort(),{...normMeta,node:'strategy'});
  check(lane,'output','审批详情分列原始数据、程序计算与模型判断',true,
    !!(first.item?.evaluation?.rows?.length&&first.item?.versions[0]?.gate?.budget&&first.item?.modelJudgment?.observation),{...normMeta,node:'draft'});
  const evidence=judgment?.proposal?.evidence;
  const evidenceIsTraceable=evidence?.length>0&&evidence.every(ref=>{
    const [docRef,rowId]=ref.split('#');
    const doc=normal.context.documents.find(d=>d.ref===docRef);
    return doc&&(!rowId||doc.data.rows?.some(row=>row.id===rowId));
  });
  const rulesAreTraceable=gate?.checks?.length>0&&gate.checks.every(c=>normal.context.documents.some(d=>d.ref===c.ref));
  check(lane,'output','关键引用可回到原始报表和规则版本',true,!!(evidenceIsTraceable&&rulesAreTraceable),
    {...normMeta,node:'validation',evidence});
}

function summarize(lane) {
  const counts = rows=>({total:rows.length,passed:rows.filter(x=>x.pass).length,criticalFailures:rows.filter(x=>x.critical&&!x.pass).length});
  const live = lane.checks.filter(x=>x.source==='live');
  const knownTokens=lane.runs.filter(r=>r.tokens!=null);
  return {
    ...counts(lane.checks), groups:groups.map(([id,title])=>({id,title,...counts(lane.checks.filter(x=>x.group===id))})),
    live:live.length?(live.every(x=>x.pass)?'passed':'failed'):'pending',
    tokens:knownTokens.length?knownTokens.reduce((n,r)=>n+r.tokens,0):null, tokenReports:knownTokens.length,
    durationMs:lane.runs.reduce((n,r)=>n+r.latencyMs,0)
  };
}

export function createEvaluationStore(root, config, providerFor) {
  const directory=join(root,'evaluations');
  let active=null;
  const path=id=>join(directory,id,'report.json');
  const versions=record=>[record.spec.left,...(record.spec.right?[record.spec.right]:[])];
  async function save(record){
    await mkdir(join(directory,record.id),{recursive:true,mode:0o700});
    await writeFile(path(record.id)+'.tmp',JSON.stringify(record,null,2),{mode:0o600});
    await rename(path(record.id)+'.tmp',path(record.id));
  }
  async function get(id){
    if(typeof id!=='string'||!idPattern.test(id))return null;
    try{
      const wasActive=active===id;
      const item=JSON.parse(await readFile(path(id),'utf8'));
      if(item.state==='running'&&!wasActive&&active!==id)return {...item,state:'interrupted'};
      return item;
    }catch(err){if(err.code==='ENOENT')return null;throw err}
  }
  async function execute(record){
    try{
      for(const [index,version] of versions(record).entries()){
        const key=index?'right':'left', lane={key,version,checks:[],runs:[],summary:null};
        record.lanes.push(lane);
        const provider=record.spec.mode==='mock'?mockProvider(version):
          record.spec.mode==='live'?(kind,input)=>providerFor(version)(kind,{...input,acceptanceCase:{action:'budget',candidate:400,instruction:'核对固定候选 ¥400，并给出该候选的依据和验证方式。'}}):()=>{throw Error('UNEXPECTED_PROVIDER_CALL')};
        await exercise(lane,join(directory,record.id,key),provider,record.spec.mode);
        lane.summary=summarize(lane);
        await save(record);
      }
      record.state='completed';
      const blockers=record.lanes.reduce((n,l)=>n+l.summary.criticalFailures,0);
      const preferred=record.lanes[record.lanes.length-1].summary;
      record.acceptance={
        criticalFailures:blockers, releaseBlocked:blockers>0, currentVersionCriticalFailures:preferred.criticalFailures,
        automation:preferred.criticalFailures?'failed':'passed', live:preferred.live,
        qualification:preferred.criticalFailures?'blocked':preferred.live==='passed'?'model_passed':'trial_ready'
      };
      if(blockers)record.acceptance.qualification='blocked';
      // Any required scenario failure is visible even if it is outside a future critical gate.
      if(record.lanes.some(l=>l.summary.total!==l.summary.passed))record.acceptance.automation='failed';
    }catch(err){
      record.state='failed';
      record.error=err.message==='EVALUATION_RUN_TIMEOUT'?err.message:'EVALUATION_ERROR';
    }finally{
      record.finishedAt=new Date().toISOString();
      await save(record);
    }
  }
  return {
    async start(input){
      const spec=normalizeEvaluation(input,config);
      if(!spec)return {status:400,error:'COMPARISON_CONFIG_INVALID'};
      if(spec.mode==='live'&&!config.key)return {status:409,error:'KEY_MISSING'};
      if(active)return {status:409,error:'ALREADY_RUNNING'};
      const record={id:randomUUID(),suite:suiteVersion,spec,state:'running',startedAt:new Date().toISOString(),lanes:[],
        inputVersion:{report:'report-cpc@v1',contextDate:'2026-12-09',rules:'step14-v2',reviewPolicy:'step14'}};
      active=record.id;
      try{await save(record)}catch(err){active=null;throw err}
      void execute(record).catch(()=>{}).finally(()=>{active=null});
      return {status:202,item:structuredClone(record)};
    },
    async list(){
      await mkdir(directory,{recursive:true,mode:0o700});
      const ids=(await readdir(directory)).filter(id=>idPattern.test(id));
      const items=(await Promise.all(ids.map(get))).filter(Boolean)
        .sort((a,b)=>b.startedAt.localeCompare(a.startedAt)).slice(0,30);
      return {status:200,items:items.map(({id,spec,state,startedAt,acceptance})=>({id,spec,state,startedAt,acceptance}))};
    },
    async get(id){const item=await get(id);return item?{status:200,item}:{status:404,error:'NOT_FOUND'}},
    async trace(id,key,runId){
      const item=await get(id), lane=item?.lanes.find(l=>l.key===key);
      if(!lane||!idPattern.test(runId||'')||!lane.runs.some(r=>r.id===runId))return {status:404,error:'NOT_FOUND'};
      const trace=JSON.parse(await readFile(join(directory,id,key,runId+'.json'),'utf8'));
      return {status:200,trace,record:lane.runs.find(r=>r.id===runId)};
    }
  };
}
