import assert from 'node:assert/strict';
import {once} from 'node:events';
import {get as httpGet} from 'node:http';
import {mkdtemp,readFile,rm,stat} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import test from 'node:test';
import vm from 'node:vm';
import {adsConfiguration} from './ad-platforms.mjs';
import {appServer,configuration} from './server.mjs';

const oceanAccount='90071992547409931';
const spotlightAccount='90071992547409933';
const success=data=>new Response(JSON.stringify({code:0,data}));
const denied=(message='permission denied',status=403)=>new Response(JSON.stringify({code:943,message}),{status});
const largeId=id=>JSON.rawJSON(id);
const secret='test-only-app-secret';

async function harness(t,{request,configured=true}={}){
  const directory=await mkdtemp(join(tmpdir(),'adpilot-ads-'));
  const liveServers=[];
  t.after(async()=>{
    await Promise.all(liveServers.map(s=>new Promise(resolve=>s.close(resolve))));
    await rm(directory,{recursive:true,force:true});
  });
  let now=Date.UTC(2026,11,9,8);
  const html=await readFile(new URL('./index.html',import.meta.url));
  async function start(){
    // Inject the test callback port after the listener obtains it.
    const settings=adsConfiguration();
    const server=appServer({html,config:configuration({}),runDirectory:directory,request,adsConfig:settings,adsClock:()=>now});
    server.listen(0,'127.0.0.1');
    liveServers.push(server);
    await once(server,'listening');
    const base='http://127.0.0.1:'+server.address().port;
    if(configured)Object.assign(settings,adsConfiguration({
      ADPILOT_ADS_VAULT_KEY:'ff'.repeat(32),
      OCEANENGINE_APP_ID:'10',OCEANENGINE_APP_SECRET:secret,OCEANENGINE_REDIRECT_URI:base+'/api/ads/callback/ocean',OCEANENGINE_SCOPES:'[1,2]',
      SPOTLIGHT_APP_ID:'20',SPOTLIGHT_APP_SECRET:secret,SPOTLIGHT_REDIRECT_URI:base+'/api/ads/callback/spotlight'
    }));
    const get=(path,opts={})=>fetch(base+'/api/ads/'+path,opts);
    const post=(action,body,origin=base)=>get(action,{method:'POST',headers:{origin,'content-type':'application/json'},body:JSON.stringify(body)});
    const status=async(id,mode='live')=>(await (await get('status')).json()).connections.find(row=>row.id===id&&row.mode===mode);
    const action=async(action,id,extra={},mode='live')=>{
      const response=await post(action,{id,mode,...extra});
      assert.equal(response.status,200);
      return (await response.json()).connection
    };
    const begin=async id=>{
      const response=await post('begin',{id});
      assert.equal(response.status,200);
      assert.match(response.headers.get('set-cookie'),/HttpOnly; SameSite=Lax/);
      const cookie=response.headers.get('set-cookie').split(';')[0];
      const url=new URL((await response.json()).url);
      const query=new URLSearchParams({state:url.searchParams.get('state'),auth_code:'test-callback-code'});
      const callback=(cookieOverride=cookie,path='callback/'+id)=>get(path+'?'+query,{headers:{cookie:cookieOverride},redirect:'manual'});
      return {url,query,callback}
    };
    return {base,html,post,get,status,action,begin}
  }
  return {...await start(),directory,start,advance:ms=>{now+=ms}}
}

test('模拟连接独立运行，覆盖报表权限不足、续期和撤销，全程零外部请求',async t=>{
  const env=await harness(t,{configured:false,request:()=>assert.fail('unexpected upstream call')});
  const {status,action,post}=env;
  assert.equal((await status('ocean')).state,'needs_config');
  assert.equal((await post('begin',{id:'ocean'})).status,409);
  assert.equal((await post('demo',{id:'ocean',mode:'demo',scenario:'readonly'},'https://unexpected.example')).status,403);
  const readonly=await action('demo','spotlight',{scenario:'readonly'},'demo');
  const account=readonly.accounts[0].id;
  const selected=await action('select','spotlight',{account},'demo');
  assert.equal(selected.permissions.account.state,'verified');
  assert.equal(selected.permissions.report.state,'denied');
  assert.equal(selected.permissions.budget.state,'not_declared');
  await action('demo','spotlight',{scenario:'expiring'},'demo');
  env.advance(6000);
  assert.equal((await status('spotlight','demo')).state,'expired');
  const rotated=await action('check','spotlight',{},'demo');
  assert.equal(rotated.rotations,2);
  const confirmed=await action('select','spotlight',{account},'demo');
  assert.equal(confirmed.permissions.budget.state,'declared');
  assert.equal(confirmed.writeAllowed,false);
  const revoked=await action('demo','spotlight',{scenario:'revoked'},'demo');
  assert.equal(revoked.state,'reauthorize');
  assert.equal(revoked.permissions.account.state,'unchecked');
  assert.equal((await status('spotlight','demo')).selected,null);
  assert.equal((await status('spotlight')).state,'needs_config');
  const rogueHostStatus=await new Promise((resolve,reject)=>{
    httpGet(env.base+'/api/ads/status',{headers:{host:'unexpected.example'}},response=>{
      response.resume();
      resolve(response.statusCode);
    }).on('error',reject)
  });
  assert.equal(rogueHostStatus,403);
  assert.equal((await post('pause',{id:'spotlight',mode:'demo'})).status,404);
});

test('巨量回调绑定浏览器与平台、拒绝重复，校验直连广告主和指定报表主题',async t=>{
  const calls=[];
  const env=await harness(t,{request:(url,opts)=>{
    const u=new URL(url);
    calls.push(u.pathname);
    assert.equal(u.hostname,'api.oceanengine.com');
    assert.equal(opts.redirect,'error');
    if(u.pathname.endsWith('/access_token/')){
      assert.equal(opts.method,'POST');
      assert.deepEqual(JSON.parse(opts.body),{app_id:10,secret,auth_code:'test-callback-code'});
      return success({access_token:'access-ocean',refresh_token:'refresh-ocean',expires_in:3600,refresh_token_expires_in:86400})
    }
    if(u.pathname.endsWith('/advertiser/get/')){
      assert.equal(opts.method,'GET');
      assert.deepEqual([...u.searchParams.entries()],[['access_token','access-ocean']]);
      return success({list:[{account_id:largeId(oceanAccount),account_name:'样例巨量',account_type:'ADVERTISER',is_valid:true},
        {account_id:largeId('90071992547409932'),account_type:'AGENT',advertiser_role:1},
        {account_id:largeId('90071992547409934'),account_type:'ADVERTISER',is_valid:false}]})
    }
    if(u.pathname.endsWith('/custom/config/get/')){
      assert.equal(opts.method,'GET');
      assert.equal(opts.headers['Access-Token'],'access-ocean');
      assert.equal(u.searchParams.get('advertiser_id'),oceanAccount);
      assert.deepEqual(JSON.parse(u.searchParams.get('data_topics')),['BASIC_DATA']);
      return success({list:[]})
    }
    assert.fail('unexpected provider operation')
  }});
  const auth=await env.begin('ocean');
  assert.equal(auth.url.hostname,'ad.oceanengine.com');
  assert.equal(auth.url.searchParams.get('app_id'),'10');
  assert.deepEqual(JSON.parse(auth.url.searchParams.get('scope')),[1,2]);
  assert.equal((await auth.callback('invalid')).status,403);
  assert.equal((await auth.callback(undefined,'callback/spotlight')).status,403);
  assert.equal(calls.length,0);
  const result=await auth.callback();
  assert.equal(result.status,303);
  assert.equal(result.headers.get('referrer-policy'),'no-referrer');
  assert.equal(result.headers.get('location'),'/?ads=ocean&result=authorized');
  assert.equal((await auth.callback()).status,403);
  assert.deepEqual((await env.status('ocean')).accounts.map(a=>a.direct),[true,false,false]);
  assert.equal((await env.post('select',{id:'ocean',mode:'live',account:'90071992547409932'})).status,403);
  const row=await env.action('select','ocean',{account:oceanAccount});
  assert.equal(row.state,'connected');
  assert.equal(row.selected,oceanAccount);
  assert.equal(row.permissions.report.state,'verified');
  assert.equal(row.permissions.pause.state,'unchecked');
  assert.equal(row.writeAllowed,false);
  const encrypted=await readFile(join(env.directory,'ads-vault.json'),'utf8');
  assert.doesNotMatch(encrypted,/access-ocean|refresh-ocean|test-callback-code|样例巨量/);
  assert.equal((await stat(join(env.directory,'ads-vault.json'))).mode&0o777,0o600);
  const restarted=await env.start();
  assert.equal((await restarted.status('ocean')).selected,oceanAccount);
  await restarted.action('disconnect','ocean');
  assert.equal((await restarted.status('ocean')).state,'unconnected');
  assert.deepEqual(calls,['/open_api/oauth2/access_token/','/open_api/oauth2/advertiser/get/','/open_api/oauth2/advertiser/get/','/open_api/v3.0/report/custom/config/get/']);
});

test('聚光查询保留 64 位账户 ID，续期后权限降级，撤销后历史证据失效',async t=>{
  let rotation=0;
  let revoke=false;
  const tokens=(scopes)=>success({access_token:'spot-access-'+rotation,refresh_token:'spot-refresh-'+rotation,
    access_token_expires_in:3600,refresh_token_expires_in:864000,platform_type:1,
    approval_advertisers:[{advertiser_id:largeId(spotlightAccount),advertiser_name:'聚光样例',scope:JSON.stringify(scopes)}]});
  const env=await harness(t,{request:(url,opts)=>{
    const u=new URL(url);
    assert.equal(u.hostname,'adapi.xiaohongshu.com');
    assert.equal(opts.method,'POST');
    const body=JSON.parse(opts.body);
    if(u.pathname.endsWith('/access_token'))return tokens(['ad_query','ad_manage','report_service']);
    if(u.pathname.endsWith('/refresh_token')){
      assert.equal(body.refresh_token,'spot-refresh-'+rotation);
      rotation++;
      return tokens(['ad_query'])
    }
    assert.match(opts.body,new RegExp('"advertiser_id":'+spotlightAccount+'[,}]'));
    assert.equal(opts.headers['Access-Token'],'spot-access-'+rotation);
    if(u.pathname.endsWith('/campaign/list')){
      assert.deepEqual(body.page,{page_index:1,page_size:1});
      return revoke?denied('invalid token',401):success({list:[]})
    }
    if(u.pathname.endsWith('/offline/account')){
      assert.deepEqual(body.marketing_target,[4]);
      assert.equal(body.start_date,body.end_date);
      assert.equal(body.page_size,1);
      return rotation?denied():success({data_list:[]})
    }
    assert.fail('unexpected provider operation')
  }});
  const auth=await env.begin('spotlight');
  assert.equal(auth.url.hostname,'ad-market.xiaohongshu.com');
  assert.deepEqual(JSON.parse(auth.url.searchParams.get('scope')),['ad_query','report_service']);
  assert.equal((await auth.callback()).status,303);
  let row=await env.action('select','spotlight',{account:spotlightAccount});
  assert.equal(row.permissions.pause.state,'declared');
  assert.equal(row.writeAllowed,false);
  assert.equal(row.permissions.report.state,'verified');
  row=await env.action('renew','spotlight');
  assert.equal(row.rotations,2);
  assert.equal(row.permissions.report.state,'denied');
  assert.equal(row.permissions.budget.state,'not_declared');
  const resumed=await env.start();
  assert.equal((await resumed.status('spotlight')).rotations,2);
  revoke=true;
  row=await resumed.action('check','spotlight');
  assert.equal(row.state,'reauthorize');
  assert.equal(row.selected,null);
  assert.equal(row.permissions.report.state,'unchecked');
  assert.equal(row.permissions.pause.state,'unchecked');
  assert.equal((await resumed.status('ocean')).state,'unconnected');
});

test('连接页能从主导航进入并呈现两平台与模拟权限结果',async t=>{
  const env=await harness(t,{configured:false});
  const nodes=new Map(),events={};
  const document={
    getElementById(id){
      if(!nodes.has(id))nodes.set(id,{textContent:'',innerHTML:'',value:''});
      return nodes.get(id)
    },
    addEventListener(name,listener){events[name]=listener}
  };
  const source=env.html.toString().split('<script>')[1].split('</script>')[0];
  const context=vm.createContext({document,localStorage:{getItem:()=>null,setItem:()=>{}},
    window:{location:{search:''},scrollTo:()=>{}},URLSearchParams,fetch:(path,options={})=>fetch(env.base+path,{
      ...options,headers:{...options.headers,origin:env.base}
    })});
  new vm.Script(source).runInContext(context);
  assert.match(nodes.get('app-nav').innerHTML,/广告账户连接/);
  await events.click({target:{closest:()=>({dataset:{action:'connections'}})}});
  assert.match([...nodes.values()].map(x=>x.innerHTML).join(' '),/巨量营销升级版.*聚光产品种草/);
  await vm.runInContext("adsAction('demo','spotlight|demo',{scenario:'readonly'})",context);
  await vm.runInContext("adsAction('select','spotlight|demo',{account:'990000000000000002'})",context);
  const page=[...nodes.values()].map(x=>x.innerHTML).join(' ');
  assert.match(page,/权限不足/);
  assert.match(page,/执行关闭 · 待实测/);
});
