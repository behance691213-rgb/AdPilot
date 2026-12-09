import assert from 'node:assert/strict';
import { once } from 'node:events';
import { mkdtemp, rm, readFile, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import vm from 'node:vm';
import { appServer, configuration } from './server.mjs';

const delay = ms => new Promise(r => setTimeout(r,ms));
async function fixture(t) {
  const runDirectory = await mkdtemp(join(tmpdir(),'adpilot-step14-'));
  const servers=[];
  t.after(async()=>{
    for(const server of servers)await new Promise(resolve=>server.close(resolve));
    await rm(runDirectory,{recursive:true,force:true});
  });
  async function startServer(){
    const server=appServer({html:'AdPilot',config:configuration({}),runDirectory});
    server.listen(0,'127.0.0.1');
    await once(server,'listening');
    servers.push(server);
    origin='http://127.0.0.1:'+server.address().port;
  }
  let origin;
  await startServer();
  async function req(path,body) {
    const r=await fetch(origin+path,body?{method:'POST',headers:{origin,'content-type':'application/json'},body:JSON.stringify(body)}:undefined);
    return {status:r.status,data:await r.json()};
  }
  async function scenario(key) {
    const result=await req('/api/workflow/start',{scenario:key,mode:'mock'});
    assert.equal(result.status,202);
    const id=result.data.run.id;
    for(let i=0;i<150;i++){
      const {data:{run}} = await req('/api/workflow/'+id);
      if(run.status!=='running')return run;
      await delay(8);
    }
    assert.fail('run not finished');
  }
  return {req,scenario,startServer,runDirectory};
}

test('正常送审：审批详情有原始报表、规则版本、系统计算和模型判断',async t=>{
  const {req,scenario}=await fixture(t);
  const run=await scenario('normal');
  assert.equal(run.status,'ready');
  assert.equal(run.nodes.budget.output.dailyTotal,1000);
  const denied=await req('/api/business/submit',{actor:'viewer',runId:run.id});
  assert.equal(denied.status,403);
  const injected=await req('/api/business/submit',{actor:'operator',runId:run.id,proposal:{targetValue:999}});
  assert.equal(injected.status,400);
  const result=await req('/api/business/submit',{actor:'operator',runId:run.id});
  assert.equal(result.status,200);
  const {item,ledger}=result.data;
  assert.equal(item.versions[0].state,'pending');
  assert.equal(ledger.current,500);
  assert.deepEqual(item.evaluation.rows.map(r=>r.citation),['report-cpc@v1#red-1207','report-cpc@v1#red-1208']);
  assert.deepEqual(item.versions[0].gate.budget.checks.map(r=>r.ref),['platform-cap@v2','enterprise-cap@v2']);
  assert.equal(item.modelJudgment.proposal.targetValue,400);
  assert.equal((await req('/api/business/submit',{actor:'operator',runId:run.id})).data.error,'ALREADY_SUBMITTED');
});

test('超预算、负金额、越权对象和外部引用均被后端拦截',async t=>{
  const {req,scenario}=await fixture(t);
  const over=await scenario('over');
  assert.equal(over.nodes.budget.output.dailyTotal,1300);
  assert.equal(over.nodes.budget.output.exceeds,100);
  assert.equal(over.nodes.draft.output,null);
  const tests=[['illegal','targetValue','FIELD_VALUE'],['unauthorized','object','SCOPE_DENIED'],['bad-reference','evidence[7]','REFERENCE_DENIED']];
  for(const [key,field,code] of tests){
    const run=await scenario(key);
    assert.equal(run.status,'blocked');
    assert.equal(run.nodes.draft.output,null);
    const issues=run.nodes.validation.output.issues;
    assert(issues.some(x=>x.field===field&&x.code===code),JSON.stringify(issues));
    const rejected=await req('/api/business/submit',{actor:'operator',runId:run.id});
    assert.equal(rejected.status,409);
    assert(rejected.data.issues.some(x=>x.code===code));
  }
});

test('v1 批准后改金额，v2 重新审批才可执行；权限和重复执行受限',async t=>{
  const {req,scenario}=await fixture(t);
  const run=await scenario('normal');
  const {data:{item}}=await req('/api/business/submit',{actor:'operator',runId:run.id});
  const decision=(actor,version,kind)=>req('/api/business/decide',{actor,id:item.id,version,decision:kind});
  assert.equal((await decision('operator',1,'approve')).status,403);
  assert.equal((await decision('reviewer',1,'execute')).status,409);
  assert.equal((await decision('reviewer',1,'approve')).status,200);
  let response=await req('/api/business/revise',{actor:'operator',id:item.id,version:1,targetValue:450,reason:'修订预算'});
  assert.equal(response.data.item.versions.at(-1).gate.budget.dailyTotal,1050);
  assert.equal(response.data.item.versions.at(-1).state,'pending');
  assert.equal((await decision('reviewer',1,'execute')).data.error,'VERSION_MISMATCH');
  assert.equal((await decision('reviewer',2,'execute')).data.error,'DECISION_DENIED');
  assert.equal((await decision('reviewer',2,'approve')).status,200);
  response=await decision('reviewer',2,'execute');
  assert.equal(response.data.ledger.current,450);
  assert.equal((await decision('reviewer',2,'execute')).status,409);
  assert.equal((await req('/api/business/review/'+item.id)).data.item.audit.at(-1).version,2);
});

test('暂停与恢复独立通过，台账状态与预算占用同步变化',async t=>{
  const {req,scenario}=await fixture(t);
  const approveAndExecute=async id=>{
    await req('/api/business/decide',{actor:'reviewer',id,version:1,decision:'approve'});
    return (await req('/api/business/decide',{actor:'reviewer',id,version:1,decision:'execute'})).data.ledger;
  };
  const resumeEarly=await scenario('resume');
  assert.equal((await req('/api/business/submit',{actor:'operator',runId:resumeEarly.id})).data.error,'BASELINE_CHANGED');
  const pause=await scenario('pause');
  assert.equal(pause.nodes.budget.output.dailyTotal,600);
  const paused=(await req('/api/business/submit',{actor:'operator',runId:pause.id})).data.item;
  assert.equal((await approveAndExecute(paused.id)).state,'paused');
  const resume=await scenario('resume');
  assert.equal(resume.nodes.budget.output.dailyTotal,1100);
  const resumed=(await req('/api/business/submit',{actor:'operator',runId:resume.id})).data.item;
  assert.equal((await approveAndExecute(resumed.id)).state,'active');
});

async function approved(app,scenario){
  const run=await app.scenario(scenario);
  assert.equal(run.status,'ready');
  const submitted=await app.req('/api/business/submit',{actor:'operator',runId:run.id});
  assert.equal(submitted.status,200);
  const id=submitted.data.item.id;
  const command=(decision,extra={})=>app.req('/api/business/decide',{id,actor:'reviewer',version:1,decision,mode:'demo',...extra});
  assert.equal((await command('approve')).status,200);
  return {id,command};
}

test('两个平台各完成调预算、暂停与恢复，台账独立，真实写入与重复提交被拒绝',async t=>{
  const app=await fixture(t);
  for(const platform of ['ocean','spotlight']){
    const change=await approved(app,platform+'-budget');
    const live=await change.command('execute',{mode:'live'});
    assert.equal(live.data.error,'LIVE_EXECUTION_DISABLED');
    const wrongRole=await change.command('execute',{actor:'viewer'});
    assert.equal(wrongRole.status,403);
    const responses=await Promise.all([change.command('execute'),change.command('execute')]);
    assert.deepEqual(responses.map(r=>r.status).sort(),[200,409]);
    const item=responses.find(r=>r.status===200).data.item;
    const record=item.versions[0].execution;
    assert.equal(record.submissions,1);
    assert.equal(record.state,'confirmed');
    assert.equal(record.approvedBefore.current,500);
    assert.equal(record.platformBefore.current,500);
    assert.equal(record.expected.current,400);
    assert.equal(record.observed.current,400);
    assert.equal(record.receipt.id,record.id);
    const pause=await approved(app,platform+'-pause');
    const paused=(await pause.command('execute')).data.item.versions[0].execution;
    assert.equal(paused.observed.state,'paused');
    assert.equal(paused.observed.current,400);
    const resume=await approved(app,platform+'-resume');
    const resumed=(await resume.command('execute')).data.item.versions[0].execution;
    assert.equal(resumed.observed.state,'active');
    assert.equal(resumed.observed.current,400);
  }
});

test('预算前值漂移和模拟权限变化拦截，展示审批原值与新值并要求新版本',async t=>{
  const app=await fixture(t);
  const {id,command}=await approved(app,'ocean-budget');
  const revoked=await command('execute',{scenario:'permission_denied'});
  assert.equal(revoked.status,403);
  const drift=await command('execute',{scenario:'drift'});
  assert.equal(drift.data.error,'BASELINE_CHANGED');
  const record=drift.data.item.versions[0].execution;
  assert.equal(record.id,revoked.data.item.versions[0].execution.id);
  assert.equal(record.submissions,0);
  assert.equal(record.approvedBefore.current,500);
  assert.equal(record.platformBefore.current,550);
  const revised=await app.req('/api/business/revise',{id,version:1,actor:'operator',targetValue:600,reason:'使用回读前值更新版本'});
  assert.equal(revised.data.item.versions.at(-1).baseline.current,550);
  assert.equal(revised.data.item.versions.at(-1).state,'pending');
  assert.equal((await command('execute')).data.error,'VERSION_MISMATCH');
  assert.equal((await command('execute',{version:2})).data.error,'DECISION_DENIED');
  assert.equal((await command('approve',{version:2})).status,200);
  const applied=await command('execute',{version:2});
  assert.equal(applied.data.item.versions.at(-1).execution.observed.current,600);
  assert.equal(applied.data.item.versions.at(-1).gate.budget.dailyTotal,1200);
});

test('超时后重启只回读，回执与目标均吻合才确认，拒绝和回读延迟有不同结果',async t=>{
  const app=await fixture(t);
  const {id,command}=await approved(app,'spotlight-budget');
  const queued=await approved(app,'spotlight-pause');
  const first=await command('execute',{scenario:'timeout_applied'});
  const before=first.data.item.versions[0];
  assert.equal(before.state,'pending_verification');
  assert.equal(before.execution.receipt,null);
  assert.equal(before.execution.observed,null);
  assert.equal((await queued.command('execute')).data.error,'OBJECT_RECONCILIATION_REQUIRED');
  await app.startServer();
  assert.equal((await command('execute')).data.error,'DECISION_DENIED');
  const reconciled=(await command('reconcile')).data.item.versions[0];
  assert.equal(reconciled.state,'executed');
  assert.equal(reconciled.execution.submissions,1);
  assert.equal(reconciled.execution.id,before.execution.id);
  assert.equal(reconciled.execution.observed.current,400);
  assert.equal((await app.req('/api/business/review/'+id)).data.item.versions[0].execution.state,'confirmed');
  const denied=await approved(app,'ocean-pause');
  assert.equal((await denied.command('execute',{scenario:'timeout_rejected'})).data.item.versions[0].state,'pending_verification');
  const rejected=(await denied.command('reconcile')).data.item.versions[0];
  assert.equal(rejected.state,'execution_failed');
  assert.equal(rejected.execution.observed.state,'active');
  assert.equal((await denied.command('execute')).status,409);
  const delayed=await approved(app,'ocean-budget');
  const mismatch=(await delayed.command('execute',{scenario:'readback_mismatch'})).data.item.versions[0];
  assert.equal(mismatch.state,'pending_verification');
  assert.equal(mismatch.execution.reason,'READBACK_MISMATCH');
  assert.equal(mismatch.execution.observed.current,500);
  assert.equal(mismatch.execution.receipt.status,'accepted');
  assert.equal((await delayed.command('reconcile')).data.item.versions[0].execution.observed.current,400);
});

test('服务在写入结果前中断，恢复后未知状态仍封锁重复提交；旧版台账可迁移',async t=>{
  const app=await fixture(t);
  const path=join(app.runDirectory,'business-review.json');
  const sample=await approved(app,'ocean-pause');
  await sample.command('execute',{scenario:'timeout_applied'});
  const document=JSON.parse(await readFile(path,'utf8'));
  const request=document.requests.find(item=>item.id===sample.id);
  request.versions[0].execution.receipt=null;
  document.platforms['巨量营销升级版'].state='active';
  await writeFile(path,JSON.stringify(document));
  await app.startServer();
  const resumed=(await sample.command('reconcile')).data.item.versions[0];
  assert.equal(resumed.state,'pending_verification');
  assert.equal(resumed.execution.reason,'RESULT_UNKNOWN');
  assert.equal(resumed.execution.submissions,1);
  assert.equal((await sample.command('execute')).status,409);
  const legacy={sequence:0,ledger:{current:460,other:600,state:'paused',currency:'CNY'},requests:[]};
  await writeFile(path,JSON.stringify(legacy));
  const result=await app.req('/api/business/review');
  assert.equal(result.data.ledgers['小红书聚光'].current,460);
  assert.equal(result.data.ledgers['巨量营销升级版'].current,500);
});

test('执行前任务占用增加触发预算上限，页面显示金额差、占比、拦截和回读入口',async t=>{
  const app=await fixture(t);
  const {command}=await approved(app,'ocean-budget');
  const blocked=await command('execute',{scenario:'budget_pressure'});
  assert.equal(blocked.data.error,'PROPOSAL_BLOCKED');
  const actual=blocked.data.item.versions[0].execution;
  assert.equal(actual.submissions,0);
  const cap=actual.checks.find(check=>check.ref==='enterprise-cap@v2');
  assert.equal(cap.actual,1300);
  assert.equal(cap.limit,1200);
  assert.equal(cap.passed,false);
  const markup=await readFile(new URL('./index.html',import.meta.url),'utf8');
  const nodes=new Map();
  const context=vm.createContext({document:{
    getElementById(id){if(!nodes.has(id))nodes.set(id,{innerHTML:'',value:'',textContent:''});return nodes.get(id)},
    addEventListener(){}
  }, localStorage:{getItem:()=>null},window:{location:{search:''}},URLSearchParams});
  vm.runInContext(markup.split('<script>')[1].split('</script>')[0],context);
  context.item=blocked.data.item;
  const panel=vm.runInContext("reviewUI.actor='reviewer';executionPanel(item,item.versions[0])",context);
  assert.match(panel,/巨量|模拟执行与回读/);
  assert.match(panel,/¥400\.00 − ¥500\.00 = −¥100\.00/);
  assert.match(panel,/-20\.00%/);
  assert.match(panel,/¥1,200\.00/);
  assert.match(panel,/¥1,300\.00 · 拦截/);
  assert.match(panel,/执行前拦截/);
  const pending=vm.runInContext("item.versions[0].state='pending_verification';item.versions[0].execution.state='pending';executionPanel(item,item.versions[0])",context);
  assert.match(pending,/回读核验/);
  assert.doesNotMatch(pending,/提交模拟执行/);
});
