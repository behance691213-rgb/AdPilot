import assert from 'node:assert/strict';
import {once} from 'node:events';
import {mkdtemp,readFile,rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import test from 'node:test';
import vm from 'node:vm';
import {adsConfiguration} from './ad-platforms.mjs';
import {appServer,configuration} from './server.mjs';
import {compilePlatformWrite,writeReadRequest,readWriteSnapshot,readWriteReceipt} from './write-contract.mjs';

const baseAccount='990000000000000001',baseObject='990000000000000011';
function rawObject(spec,extras={}){
  return spec.platform==='ocean'?{list:[{advertiser_id:spec.accountId,project_id:spec.objectId,opt_status:'ENABLE',delivery_type:'NORMAL',
    budget_group_id:0,delivery_setting:{budget_mode:'BUDGET_MODE_DAY',budget:500},...extras}]}:
    {base_campaign_dtos:[{campaign_id:spec.objectId,marketing_target:4,campaign_filter_state:1,
      campaign_day_budget:50000,limit_day_budget:1,time_type:0,time_peroid_type:0,smart_switch:0,...extras}]};
}

test('双平台三动作生成固定请求，长 ID 无损，分别使用元和分',()=>{
  const spec={platform:'ocean',accountId:baseAccount,objectId:baseObject};
  const snapshot=readWriteSnapshot(spec,rawObject(spec));
  const oceanPause=compilePlatformWrite({...spec,action:'pause'},snapshot);
  assert.equal(oceanPause.path,'/open_api/v3.0/project/status/update/');
  assert.equal(oceanPause.body,'{"advertiser_id":990000000000000001,"data":[{"project_id":990000000000000011,"opt_status":"DISABLE"}]}');
  assert.match(compilePlatformWrite({...spec,action:'resume'},{...snapshot,state:'paused'}).body,/"opt_status":"ENABLE"/);
  const oceanBudget=compilePlatformWrite({...spec,action:'budget',targetCents:59975},snapshot);
  assert.equal(oceanBudget.path,'/open_api/v3.0/project/budget/update/');
  assert.match(oceanBudget.body,/"budget_mode":"BUDGET_MODE_DAY","budget":599\.75/);
  const oceanRead=writeReadRequest(spec);
  assert.equal(oceanRead.method,'GET');
  assert.equal(oceanRead.query.filtering,'{"ids":[990000000000000011]}');
  const spot={...spec,platform:'spotlight'};
  const spotSnapshot=readWriteSnapshot(spot,rawObject(spot));
  assert.equal(compilePlatformWrite({...spot,action:'pause'},spotSnapshot).path,'/api/open/jg/campaign/status/update');
  assert.match(compilePlatformWrite({...spot,action:'pause'},spotSnapshot).body,/"action_type":2/);
  assert.match(compilePlatformWrite({...spot,action:'resume'},{...spotSnapshot,state:'paused'}).body,/"action_type":1/);
  const spotBudget=compilePlatformWrite({...spot,action:'budget',targetCents:59975},spotSnapshot);
  assert.equal(spotBudget.path,'/api/open/jg/campaign/update');
  assert.match(spotBudget.body,/"campaign_id":990000000000000011,"limit_day_budget":1,"time_type":0,"time_peroid_type":0,"smart_switch":0,"campaign_day_budget":59975/);
  assert.equal(writeReadRequest(spot).path,'/api/open/jg/campaign/list');
  assert.equal(readWriteReceipt({...spot,action:'budget'},{campaign_id:spot.objectId}),'accepted');
  assert.equal(readWriteReceipt({...spec,action:'budget'},{project_ids:[spot.accountId]}),'unknown');
  assert.throws(()=>compilePlatformWrite({...spec,action:'pause'},readWriteSnapshot(spec,rawObject(spec,{delivery_type:'DURATION'}))),{code:'WRITE_OBJECT_TYPE'});
  assert.throws(()=>compilePlatformWrite({...spot,action:'budget',targetCents:60000},readWriteSnapshot(spot,rawObject(spot,{time_type:undefined}))),{code:'WRITE_BUDGET_PROFILE'});
  assert.throws(()=>compilePlatformWrite({...spec,action:'budget',targetCents:60000},readWriteSnapshot(spec,rawObject(spec,{budget_group_id:'42'}))),{code:'WRITE_BUDGET_PROFILE'});
});

async function app(t,request){
  const runDirectory=await mkdtemp(join(tmpdir(),'adpilot-write-'));
  const html=await readFile(new URL('./index.html',import.meta.url));
  let server;
  const config={key:Buffer.alloc(32,1),platforms:{
    ocean:{appId:'10',secret:'synthetic-ocean-key',scopes:[1],missing:[]},
    spotlight:{appId:'20',secret:'synthetic-spotlight-key',scopes:['ad_query','ad_manage'],missing:[]}
  }};
  const stop=async()=>{if(server)await new Promise(resolve=>server.close(resolve))};
  t.after(async()=>{await stop();await rm(runDirectory,{recursive:true,force:true})});
  async function start(){
    server=appServer({html,config:configuration({}),adsConfig:config,runDirectory,
      request:request||(()=>assert.fail('no outbound calls expected'))});
    server.listen(0,'127.0.0.1');await once(server,'listening');
    const origin='http://127.0.0.1:'+server.address().port;
    for(const platform of ['ocean','spotlight'])config.platforms[platform].callback=new URL(origin+'/api/ads/callback/'+platform);
    const get=(path,options)=>fetch(origin+'/api/ads/'+path,options);
    const post=async(path,body)=>{
      const r=await get(path,{method:'POST',headers:{origin,'content-type':'application/json'},body:JSON.stringify(body)});
      return {status:r.status,...await r.json()};
    };
    return {get,post,origin,html,restart:async()=>{await stop();return start()}};
  }
  return start()
}
const budget={targetCents:60000,maxDeltaCents:10000,maxDailyCents:65000};
const action=(post,ticket,kind,extras={})=>post('write-'+kind,{id:ticket.id,version:ticket.version,actor:'reviewer',...extras});

test('逐笔审批固定范围，双平台各走通三动作，重复提交受限',async t=>{
  const {get,post}=await app(t);
  const {fixtures}=await (await get('write-plans')).json();
  for(const platform of Object.keys(fixtures)){
    const scope={mode:'demo',platform,accountId:fixtures[platform].accountId,objectId:fixtures[platform].objectId};
    for(const op of ['pause','resume','budget']){
      const created=await post('write-draft',{...scope,action:op,...(op==='budget'?budget:{})});
      assert.equal(created.status,200);
      const {ticket}=created;
      assert.equal(ticket.preview.method,'POST');
      assert.equal((await action(post,ticket,'execute',{scenario:'normal'})).error,'WRITE_GATE_BLOCKED');
      assert.equal((await action(post,ticket,'approve',{actor:'viewer'})).error,'WRITE_ACTOR_DENIED');
      const approved=(await action(post,ticket,'approve')).ticket;
      assert.equal(approved.approval.accountId,scope.accountId);
      assert.equal(approved.approval.objectId,scope.objectId);
      assert.equal(approved.approval.action,op);
      assert.equal((await action(post,ticket,'execute',{scenario:'normal',version:2})).error,'WRITE_VERSION_CHANGED');
      const attempts=await Promise.all([action(post,ticket,'execute',{scenario:'normal'}),action(post,ticket,'execute',{scenario:'normal'})]);
      assert.deepEqual(attempts.map(x=>x.status).sort(),[200,409]);
      const performed=attempts.find(x=>x.status===200).ticket;
      assert.equal(performed.state,'confirmed');
      assert.equal(performed.submissions,1);
      assert.ok(performed.executionId);
    }
  }
});

test('改对象、超预算、权限失效、前值漂移拦截；重启后只读核验',async t=>{
  const instance=await app(t);
  const {post}=instance;
  const scope={mode:'demo',platform:'ocean',accountId:baseAccount,objectId:baseObject};
  assert.equal((await post('write-draft',{...scope,objectId:baseAccount,action:'pause'})).error,'WRITE_OBJECT_SCOPE');
  const limit=(await post('write-draft',{...scope,action:'budget',...budget,maxDeltaCents:5000})).ticket;
  assert.ok(limit.blockers.includes('WRITE_LIMIT_EXCEEDED'));
  assert.equal((await action(post,limit,'approve')).error,'WRITE_GATE_BLOCKED');
  for(const [scenario,code] of [['permission','WRITE_PERMISSION_DENIED'],['drift','WRITE_BASELINE_CHANGED']]){
    const {ticket}=await post('write-draft',{...scope,action:'pause'});
    await action(post,ticket,'approve');
    const result=(await action(post,ticket,'execute',{scenario})).ticket;
    assert.equal(result.state,'blocked');
    assert.ok(result.blockers.includes(code));
    assert.equal(result.submissions,0);
  }
  const {ticket}=await post('write-draft',{...scope,action:'pause'});
  const {ticket:other}=await post('write-draft',{...scope,action:'pause'});
  await action(post,ticket,'approve');
  await action(post,other,'approve');
  const pending=(await action(post,ticket,'execute',{scenario:'timeout'})).ticket;
  assert.equal(pending.state,'pending');
  assert.equal(pending.receipt,null);
  assert.equal((await action(post,other,'execute',{scenario:'normal'})).error,'WRITE_OBJECT_PENDING');
  const rebooted=await instance.restart();
  const verified=(await action(rebooted.post,ticket,'reconcile')).ticket;
  assert.equal(verified.state,'confirmed');
  assert.equal(verified.executionId,pending.executionId);
  assert.equal(verified.submissions,1);
  assert.equal(verified.readback.state,'paused');
});

test('真实连接仅对已选账户读取指定对象，平台声明权限也无法批准或写入',async t=>{
  const calls=[];
  const acc='90071992547409971',obj='90071992547409972';
  const live={mode:'live',platform:'spotlight',accountId:acc,objectId:obj,action:'budget',...budget};
  const success=data=>new Response(JSON.stringify({code:0,data}));
  const instance=await app(t,(url,opts)=>{
    const endpoint=new URL(url);
    calls.push(endpoint.pathname);
    assert.equal(endpoint.hostname,'adapi.xiaohongshu.com');
    if(endpoint.pathname.endsWith('/access_token'))return success({
      platform_type:1,access_token:'mock-e2e-access-secret',refresh_token:'mock-e2e-refresh-secret',access_token_expires_in:3600,
      refresh_token_expires_in:86400,approval_advertisers:[{advertiser_id:JSON.rawJSON(acc),scope:'["ad_query","ad_manage"]'}]
    });
    assert.equal(opts.headers['Access-Token'],'mock-e2e-access-secret');
    if(endpoint.pathname==='/api/open/jg/campaign/list'){
      if(JSON.parse(opts.body).campaign_ids){
        assert.match(opts.body,new RegExp('"advertiser_id":'+acc+'[,}]'));
        assert.match(opts.body,new RegExp('"campaign_ids":\\['+obj+'\\]'));
        return success(rawObject(live,{campaign_id:JSON.rawJSON(obj)}));
      }
      return success({base_campaign_dtos:[]});
    }
    if(endpoint.pathname==='/api/open/jg/data/report/offline/account')return success({data_list:[]});
    assert.fail('Unexpected platform write')
  });
  const rawBegin=await instance.get('begin',{method:'POST',headers:{origin:instance.origin,'content-type':'application/json'},body:'{"id":"spotlight"}'});
  const cookie=rawBegin.headers.get('set-cookie').split(';')[0];
  const oauth=new URL((await rawBegin.json()).url);
  const query=new URLSearchParams({state:oauth.searchParams.get('state'),auth_code:'test-only-code'});
  assert.equal((await instance.get('callback/spotlight?'+query,{headers:{cookie},redirect:'manual'})).status,303);
  assert.equal((await instance.post('select',{id:'spotlight',mode:'live',account:acc})).status,200);
  const before=calls.length;
  const wrong=(await instance.post('write-draft',{...live,accountId:baseAccount})).ticket;
  assert.equal(wrong.readError,'ADS_ACCOUNT_CHANGED');
  assert.equal(calls.length,before);
  const selected=(await instance.post('write-draft',live)).ticket;
  assert.equal(selected.state,'live_blocked');
  assert.equal(selected.permission,'declared');
  assert.ok(selected.blockers.includes('WRITE_LIVE_DISABLED'));
  assert.equal(selected.baseline.budgetCents,50000);
  assert.ok(selected.preview.body.includes(obj));
  assert.equal(calls.length,before+1);
  assert.equal((await action(instance.post,selected,'approve')).error,'WRITE_LIVE_DISABLED');
  assert.equal((await action(instance.post,selected,'execute',{scenario:'normal'})).error,'WRITE_LIVE_DISABLED');
  assert.equal(calls.length,before+1);
  assert.doesNotMatch(JSON.stringify(selected),/mock-e2e-|test-only-code/);
});

test('准入页展示审核目标、金额差、待核验入口及真实关闭状态',async t=>{
  const instance=await app(t);
  const scope={mode:'demo',platform:'ocean',accountId:baseAccount,objectId:baseObject,action:'budget',...budget};
  const created=(await instance.post('write-draft',scope)).ticket;
  await action(instance.post,created,'approve');
  const pending=(await action(instance.post,created,'execute',{scenario:'mismatch'})).ticket;
  const nodes=new Map(),events={};
  const context=vm.createContext({URLSearchParams,document:{
    getElementById(id){if(!nodes.has(id))nodes.set(id,{innerHTML:'',value:'',textContent:''});return nodes.get(id)},
    addEventListener(name,handler){events[name]=handler}
  },localStorage:{getItem:()=>null},window:{location:{search:''},scrollTo(){}},
  fetch:(path,opts)=>fetch(instance.origin+path,opts)});
  vm.runInContext(instance.html.toString().split('<script>')[1].split('</script>')[0],context);
  await events.click({target:{closest:()=>({dataset:{action:'write-home'}})}});
  assert.match([...nodes.values()].map(x=>x.innerHTML).join(' '),/真实写入联调准入/);
  context.pending=pending;
  const detail=vm.runInContext("writeTicketDetail(pending)",context);
  assert.match(detail,/变动额 = \|¥600\.00 − ¥500\.00\| = ¥100\.00/);
  assert.match(detail,/只读核验/);
  assert.doesNotMatch(detail,/模拟提交<\/button>/);
  assert.match(detail,/待核验/);
  const read=(await action(instance.post,pending,'reconcile')).ticket;
  assert.equal(read.state,'confirmed');
  assert.equal(read.submissions,1);
  assert.equal(read.readback.budgetCents,60000);
  const refused=(await instance.post('write-draft',{...scope,action:'pause',targetCents:undefined,maxDeltaCents:undefined,maxDailyCents:undefined})).ticket;
  await action(instance.post,refused,'approve');
  assert.equal((await action(instance.post,refused,'execute',{scenario:'rejected'})).ticket.state,'rejected');
});
