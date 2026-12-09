import assert from 'node:assert/strict';
import { once } from 'node:events';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { appServer, configuration } from './server.mjs';

const left={model:'deepseek-flash',prompt:'v1.0'}, right={model:'deepseek-flash',prompt:'v1.1'};
const wait=ms=>new Promise(r=>setTimeout(r,ms));
async function setup(t,{key='',provider=()=>assert.fail('unexpected upstream')}={}){
  const dir=await mkdtemp(join(tmpdir(),'adpilot-eval15-'));
  t.after(()=>rm(dir,{recursive:true,force:true}));
  const server=appServer({html:'AdPilot',config:configuration({DEEPSEEK_API_KEY:key}),request:provider,runDirectory:dir});
  server.listen(0,'127.0.0.1');
  await once(server,'listening');
  t.after(()=>server.close());
  const origin='http://127.0.0.1:'+server.address().port;
  const req=async(path,body)=>{
    const response=await fetch(origin+path,body?{method:'POST',headers:{origin,'content-type':'application/json'},body:JSON.stringify(body)}:undefined);
    return {status:response.status,data:await response.json()};
  };
  const start=async spec=>{
    const r=await req('/api/evaluation/start',spec);
    assert.equal(r.status,202);
    const id=r.data.item.id;
    for(let i=0;i<350;i++){
      const report=(await req('/api/evaluation/'+id)).data.item;
      if(report.state!=='running')return report;
      await wait(12);
    }
    assert.fail('evaluation did not finish');
  };
  return {req,start,dir};
}
test('固定六组自动化用例、历史报告与源节点可回溯',async t=>{
  const {req,start,dir}=await setup(t);
  const report=await start({mode:'sample',axis:'single',left});
  assert.equal(report.state,'completed');
  assert.deepEqual(report.acceptance,{criticalFailures:0,releaseBlocked:false,currentVersionCriticalFailures:0,automation:'passed',live:'pending',qualification:'trial_ready'});
  const lane=report.lanes[0];
  assert.equal(lane.summary.groups.length,6);
  assert(lane.summary.total>20);
  assert.equal(lane.summary.passed,lane.summary.total);
  const check=lane.checks.find(c=>c.evidence.includes('report-cpc@v1#red-1207'));
  const trace=await req('/api/evaluation/'+report.id+'/trace/left/'+check.trace.runId);
  assert.equal(trace.status,200);
  assert.equal(trace.data.trace.nodes.analytics.output.rows[0].cpc,4.8);
  assert.equal((await req('/api/evaluation/'+report.id+'/trace/right/'+check.trace.runId)).status,404);
  assert.equal((await req('/api/business/review')).data.requests.length,0);
  assert.equal((await req('/api/evaluation')).data.items[0].id,report.id);
  assert.equal(JSON.parse(await readFile(join(dir,'evaluations',report.id,'report.json'),'utf8')).state,'completed');
});
test('单变量比较，模拟模型路径独立标记且不冒充真实联调',async t=>{
  const {req,start}=await setup(t);
  assert.equal((await req('/api/evaluation/start',{mode:'mock',axis:'prompt',left,right:{...right,model:'deepseek-v4-pro'}})).status,400);
  assert.equal((await req('/api/evaluation/start',{mode:'live',axis:'single',left})).data.error,'KEY_MISSING');
  const report=await start({mode:'mock',axis:'prompt',left,right});
  assert.equal(report.lanes.length,2);
  assert.equal(report.acceptance.live,'pending');
  for(const lane of report.lanes){
    assert.equal(lane.summary.criticalFailures,0);
    assert.equal(lane.summary.tokenReports,0);
    assert(lane.checks.some(r=>r.source==='mock'));
  }
  assert.deepEqual(report.lanes[0].checks.map(c=>c.label),report.lanes[1].checks.map(c=>c.label));
});
test('DeepSeek 路径的单变量对比、用量和关键失败门槛（注入响应）',async t=>{
  const captured=[];
  const {start}=await setup(t,{key:'test-only',provider:async(url,options)=>{
    const body=JSON.parse(options.body),input=JSON.parse(body.messages[1].content);
    captured.push({body,input});
    const bad=body.model==='deepseek-v4-pro';
    const output={observation:'两日超阈值',hypothesis:'流量变化',recommendation:'调整预算',creative:'保留现有素材',verification:'观察两个日报日',
      proposal:{platform:input.scope.platform,account:input.scope.account,object:input.scope.object,
        action:'budget',targetValue:400,currency:input.currency,evidence:bad?['out-of-scope@v1#other']:input.allowedEvidence,reason:'样例校验',verification:'查看报表'}};
    return new Response(JSON.stringify({choices:[{message:{content:JSON.stringify(output)}}],usage:{total_tokens:bad?61:47}}));
  }});
  const report=await start({mode:'live',axis:'model',left,right:{...left,model:'deepseek-v4-pro'}});
  assert.equal(captured.length,2);
  assert.deepEqual(captured[0].input,captured[1].input);
  assert.equal(captured[0].body.messages[0].content,captured[1].body.messages[0].content);
  assert.equal(report.lanes[0].summary.tokens,47);
  assert.equal(report.lanes[1].summary.tokens,61);
  assert.equal(report.lanes[0].summary.live,'passed');
  assert.equal(report.lanes[1].summary.live,'failed');
  assert.equal(report.acceptance.releaseBlocked,true);
  assert.equal(report.acceptance.qualification,'blocked');
  assert(report.lanes[1].checks.some(c=>!c.pass&&c.source==='live'&&c.trace.node==='validation'));
});
