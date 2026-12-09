import assert from 'node:assert/strict';
import {once} from 'node:events';
import {mkdtemp,readFile,rm,writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import test from 'node:test';
import vm from 'node:vm';
import {adsConfiguration,createPlatformAdapter} from './ad-platforms.mjs';
import {appServer,configuration} from './server.mjs';

const root=new URL('./index.html',import.meta.url);
const now=()=>Date.parse('2026-12-09T16:00:00Z');
async function harness(t){
  const directory=await mkdtemp(join(tmpdir(),'adpilot-reports-'));
  const servers=[];
  t.after(async()=>{
    await Promise.all(servers.map(s=>new Promise(resolve=>s.close(resolve))));
    await rm(directory,{recursive:true,force:true});
  });
  async function start(){
    const server=appServer({html:await readFile(root),config:configuration({}),adsConfig:adsConfiguration({}),
      adsClock:now,runDirectory:directory,request:()=>assert.fail('simulate only')});
    server.listen(0,'127.0.0.1');
    servers.push(server);
    await once(server,'listening');
    const origin='http://127.0.0.1:'+server.address().port;
    const get=async(path)=>fetch(origin+'/api/ads/'+path);
    const post=(path,body,source=origin)=>fetch(origin+'/api/ads/'+path,{method:'POST',
      headers:{origin:source,'content-type':'application/json'},body:JSON.stringify(body)});
    const status=async(id='ocean',start='',end='')=>(await get('report-status?'+
      new URLSearchParams({id,mode:'demo',...(start?{start,end}:{})}))).json();
    const settled=async(id='ocean',start='',end='')=>{
      for(let attempt=0;attempt<100;attempt++){
        const data=await status(id,start,end);
        if(data.history[0]?.state!=='running'&&!data.busy)return data;
        await new Promise(resolve=>setTimeout(resolve,10));
      }
      assert.fail('job did not settle')
    };
    const demo=async(id,scenario='normal')=>{
      const connect=await post('demo',{id,mode:'demo',scenario});
      const {connection}=await connect.json();
      assert.equal(connect.status,200);
      const account=connection.accounts[0].id;
      assert.equal((await post('select',{id,mode:'demo',account})).status,200);
    };
    return {get,post,status,settled,demo};
  }
  return {...await start(),start,directory};
}

test('同步、部分结果、单日补拉、零值、重新抓取去重及账户隔离',async t=>{
  const app=await harness(t);
  assert.equal((await app.status()).reason,'ADS_CONNECTION_REQUIRED');
  assert.equal((await app.post('report-start',{id:'ocean',mode:'demo'})).status,409);
  await app.demo('ocean');
  const status=await app.status();
  assert.deepEqual(status.defaults,{start:'2026-12-03',end:'2026-12-09'});
  assert.equal((await app.post('report-start',{id:'ocean',mode:'demo',start:'2026-12-01',end:'2026-12-10'})).status,400);
  assert.equal((await app.post('report-start',{id:'ocean',mode:'demo'},'https://bad.example')).status,403);
  const start=await app.post('report-start',{id:'ocean',mode:'demo',demoIssue:true});
  assert.equal(start.status,202);
  const {job}=await start.json();
  assert.equal(job.state,'running');
  const partial=await app.settled();
  assert.equal(partial.history[0].state,'partial');
  assert.equal(partial.reports[1].attempt,'failed');
  assert.equal(partial.reports[1].row,null);
  assert.equal(partial.reports[2].row.impressions,0);
  assert.equal(partial.reports[3].attempt,'missing');
  assert.equal(partial.reports[3].row,null);
  const retry=await app.post('report-retry',{id:'ocean',mode:'demo',retry:job.key});
  assert.equal(retry.status,202);
  const completed=await app.settled();
  assert.deepEqual(completed.history[0].days.map(day=>day.date),['2026-12-04','2026-12-06']);
  assert.equal(completed.history[0].state,'success');
  assert.equal(completed.reports.filter(item=>item.row).length,7);
  const diskBefore=JSON.parse(await readFile(join(app.directory,'platform-reports.json'),'utf8'));
  const repeat=await app.post('report-start',{id:'ocean',mode:'demo'});
  assert.equal(repeat.status,202);
  await app.settled();
  const diskAfter=JSON.parse(await readFile(join(app.directory,'platform-reports.json'),'utf8'));
  assert.deepEqual(diskBefore.reports,diskAfter.reports);
  await app.demo('spotlight','readonly');
  assert.equal((await app.post('report-retry',{id:'spotlight',mode:'demo',retry:job.key})).status,404);
  assert.equal((await app.post('report-start',{id:'spotlight',mode:'demo',start:'2026-12-03',end:'2026-12-03'})).status,202);
  const denied=await app.settled('spotlight');
  assert.equal(denied.history[0].state,'failed');
  assert.equal(denied.reports[0].error,'ADS_PERMISSION_DENIED');
  assert.equal((await app.post('report-start',{id:'ocean',mode:'demo',demoIssue:true})).status,202);
  const retained=await app.settled();
  assert.equal(retained.reports[1].attempt,'failed');
  assert.ok(retained.reports[1].row);
  assert.equal(retained.reports[3].attempt,'missing');
  assert.ok(retained.reports[3].row);
  const path=join(app.directory,'platform-reports.json');
  const interrupted=JSON.parse(await readFile(path,'utf8'));
  interrupted.jobs[0].state='running';
  interrupted.jobs[0].days[3]={date:'2026-12-06',state:'queued'};
  await writeFile(path,JSON.stringify(interrupted));
  const restart=await app.start();
  await restart.demo('ocean');
  const afterRestart=await restart.status();
  assert.equal(afterRestart.reports.filter(item=>item.row).length,7);
  assert.equal(afterRestart.history[0].state,'interrupted');
  assert.equal((await restart.post('report-retry',{id:'ocean',mode:'demo',retry:afterRestart.history[0].key})).status,202);
  assert.deepEqual((await restart.settled()).history[0].days.map(day=>day.date),['2026-12-04','2026-12-06']);
});

test('巨量和聚光真实模式的只读契约，保留长账户 ID、指定日期和真实零值',async ()=>{
  const date='2026-12-09',account={id:'90071992547409931'};
  const response=d=>new Response(JSON.stringify({code:0,data:d}));
  const config=adsConfiguration({}).platforms;
  const ocean=createPlatformAdapter('ocean',config.ocean,async(url,options)=>{
    const parsed=new URL(url),q=parsed.searchParams;
    assert.equal(parsed.origin,'https://api.oceanengine.com');
    assert.equal(parsed.pathname,'/open_api/v3.0/report/custom/get/');
    assert.equal(options.method,'GET');
    assert.equal(options.headers['Access-Token'],'fixture');
    assert.equal(q.get('advertiser_id'),account.id);
    assert.equal(q.get('start_time'),date+' 00:00:00');
    assert.equal(q.get('end_time'),date+' 23:59:59');
    assert.deepEqual(JSON.parse(q.get('dimensions')),['advertiser_id']);
    assert.deepEqual(JSON.parse(q.get('metrics')),['stat_cost','show_cnt','click_cnt']);
    return response({rows:[{dimensions:{advertiser_id:JSON.rawJSON(account.id)},metrics:{stat_cost:'120.00',show_cnt:'10000',click_cnt:'240'}}]})
  });
  assert.deepEqual(await ocean.dailyReport({access:'fixture'},account,date),{date,spend:'120.00',impressions:10000,clicks:240});
  let dataList=[{time:date,fee:'0.00',impression:'0',click:'0'}];
  const spotlight=createPlatformAdapter('spotlight',config.spotlight,async(url,options)=>{
    assert.equal(url,'https://adapi.xiaohongshu.com/api/open/jg/data/report/offline/account');
    assert.equal(options.method,'POST');
    assert.match(options.body,/"advertiser_id":90071992547409931/);
    const {start_date,end_date,time_unit,marketing_target}=JSON.parse(options.body);
    assert.deepEqual([start_date,end_date,time_unit,marketing_target],[date,date,'DAY',[4]]);
    return response({data_list:dataList});
  });
  assert.deepEqual(await spotlight.dailyReport({access:'fixture'},account,date),{date,spend:'0.00',impressions:0,clicks:0});
  dataList=[];
  assert.equal(await spotlight.dailyReport({access:'fixture'},account,date),null);
  dataList=[{time:date,fee:'0.00',impression:'0'}];
  await assert.rejects(spotlight.dailyReport({access:'fixture'},account,date),{code:'ADS_REPORT_FORMAT'});
});

test('数据与盯盘展示精确公式、缺报和零值，冲突确认后只汇总一个来源',async ()=>{
  const html=await readFile(root,'utf8');
  const nodes=new Map(),events={};
  const context=vm.createContext({URLSearchParams,document:{
    getElementById(id){
      if(!nodes.has(id))nodes.set(id,{innerHTML:'',textContent:'',value:''});
      return nodes.get(id)
    },
    addEventListener(name,listener){events[name]=listener}
  },localStorage:{getItem:()=>null,setItem:()=>{}},window:{location:{search:''},scrollTo:()=>{}},
  fetch:async ()=>new Response(JSON.stringify({scope:null,defaults:{start:'2026-12-07',end:'2026-12-09'},reason:'ADS_CONNECTION_REQUIRED',history:[],reports:[]}))});
  const run=code=>vm.runInContext(code,context);
  run(html.split('<script>')[1].split('</script>')[0]);
  await events.click({target:{closest:()=>({dataset:{action:'data'}})}});
  assert.match([...nodes.values()].map(n=>n.innerHTML).join(' '),/平台报表同步/);
  run(`
    reportSync.data={defaults:{start:'2026-12-07',end:'2026-12-09'},history:[],scope:{id:'ocean',mode:'demo',account:'123',topic:'BASIC_DATA',currency:'CNY',timezone:'Asia/Shanghai'},reports:[
      {date:'2026-12-07',row:{spend:'120.00',impressions:10000,clicks:240},attempt:'success'},
      {date:'2026-12-08',row:{spend:'0.00',impressions:0,clicks:0},attempt:'success'},
      {date:'2026-12-09',row:null,attempt:'missing'}
    ]};
    state.reports.push({date:'2026-12-07',platform:'douyin',account:'123',topic:'BASIC_DATA',currency:'CNY',timezone:'Asia/Shanghai',
      object:'账户级',event:'流量',attribution:'BASIC_DATA',spend:240,impressions:10000,clicks:240});
    state.reports.push({date:'2026-12-09',platform:'douyin',account:'123',currency:'CNY',timezone:'Asia/Shanghai',
      object:'某广告计划',event:'流量',attribution:'BASIC_DATA',spend:100,impressions:1000,clicks:200});
  `);
  const pending=run('syncSection()');
  assert.match(pending,/冲突待确认/);
  assert.match(pending,/多日汇总 · 1 \/ 3 天/);
  assert.match(pending,/平台缺报/);
  assert.match(pending,/CPC = ¥0\.00 ÷ 0 = —/);
  run("decideSync(0,'platform')");
  const chosen=run('syncSection()');
  assert.match(chosen,/多日汇总 · 2 \/ 3 天/);
  assert.match(chosen,/CTR = 240 ÷ 10000 × 100% = 2\.40%/);
  assert.match(chosen,/CPC = ¥120\.00 ÷ 240 = ¥0\.50/);
  assert.match(chosen,/CPM = ¥120\.00 ÷ 10000 × 1,000 = ¥12\.00/);
  run("decideSync(0,'manual')");
  assert.match(run('syncSection()'),/CPC = ¥240\.00 ÷ 240 = ¥1\.00/);
  run('reportSync.data.reports[0].row.spend="121.00"');
  assert.match(run('syncSection()'),/冲突待确认/);
  run("decideSync(0,'platform'); reportSync.data.reports[1].row={spend:'100.00',impressions:5000,clicks:20};");
  assert.match(run('syncSection()'),/CTR = 260 ÷ 15000 × 100% = 1\.73%/);
});
