import {writeReadRequest,readWriteSnapshot} from './write-contract.mjs';
import { createCipheriv, createDecipheriv, randomBytes, timingSafeEqual } from 'node:crypto';
import { mkdir, readFile, rename, writeFile } from 'node:fs/promises';
import { join } from 'node:path';

export const platforms = Object.freeze({ocean:'抖音 · 巨量营销升级版',spotlight:'小红书 · 聚光产品种草'});
export const callbackPath = '/api/ads/callback/';
const providers = {
  ocean:{auth:'https://ad.oceanengine.com/openapi/audit/oauth.html',api:'https://api.oceanengine.com'},
  spotlight:{auth:'https://ad-market.xiaohongshu.com/auth',api:'https://adapi.xiaohongshu.com'}
};
const isPlatform = id => typeof id === 'string' && Object.hasOwn(platforms,id);
const idValue = v => typeof v === 'string' && /^[1-9]\d{0,19}$/.test(v) ? v : typeof v === 'number' && Number.isSafeInteger(v) && v > 0 ? String(v) : null;
const jsonId = v => JSON.rawJSON(v);
const hasText = v => typeof v === 'string' && v.length > 0 && v.length <= 4096;
const safeCode = v => /^[-0-9]{1,12}$/.test(String(v)) ? String(v) : undefined;
const b64 = bytes => bytes.toString('base64url');
const safeEqual = (a,b) => typeof a==='string'&&typeof b==='string'&&a.length===b.length&&/^[A-Za-z0-9_-]+$/.test(a)&&/^[A-Za-z0-9_-]+$/.test(b)&&timingSafeEqual(Buffer.from(a),Buffer.from(b));
export class AdsError extends Error {
  constructor(code,status=400,providerCode){super(code);this.code=code;this.status=status;this.providerCode=providerCode}
}
const fail = (code,status,providerCode)=>{throw new AdsError(code,status,providerCode)};
const asError = err => err instanceof AdsError ? {error:err.code,status:err.status,...(err.providerCode?{providerCode:err.providerCode}:{})} : {error:'ADS_STORAGE_ERROR',status:503};

export function adsConfiguration(env=process.env){
  const keyString=env.ADPILOT_ADS_VAULT_KEY?.trim()||'';
  const key=/^[0-9a-fA-F]{64}$/.test(keyString)?Buffer.from(keyString,'hex'):null;
  const config={key,platforms:{}};
  for(const [id,prefix] of [['ocean','OCEANENGINE'],['spotlight','SPOTLIGHT']]){
    const appId=idValue(env[prefix+'_APP_ID']?.trim()),secret=env[prefix+'_APP_SECRET']?.trim();
    const rawScopes=env[prefix+'_SCOPES']?.trim();
    let callback=null, scopes=null;
    try{
      const url=new URL(env[prefix+'_REDIRECT_URI']||'');
      if(!url.username&&!url.password&&!url.search&&!url.hash&&url.pathname===callbackPath+id
        &&(url.protocol==='https:'||url.protocol==='http:'&&['127.0.0.1','localhost'].includes(url.hostname)))callback=url;
    }catch{}
    try{
      const list=JSON.parse(rawScopes||(id==='spotlight'?'["ad_query","report_service"]':'null'));
      if(Array.isArray(list)&&list.length&&list.length<=40
        &&(id==='ocean'?list.every(x=>Number.isSafeInteger(x)&&x>0):list.every(x=>['ad_query','report_service','ad_manage','account_manage'].includes(x))))scopes=[...new Set(list)];
    }catch{}
    const missing=[];
    for(const [name,value] of [[prefix+'_APP_ID',appId],[prefix+'_APP_SECRET',secret],[prefix+'_REDIRECT_URI',callback],[prefix+'_SCOPES',scopes],['ADPILOT_ADS_VAULT_KEY',key]])if(!value)missing.push(name);
    const topic=env.OCEANENGINE_REPORT_TOPIC?.trim();
    config.platforms[id]={appId,secret,callback,scopes,missing,reportTopic:topic&&/^[a-zA-Z0-9_]{1,64}$/.test(topic)?topic:null};
  }
  return config
}

function parseProviderJSON(text){
  return JSON.parse(text,(_key,v,context)=>{
    if(typeof v==='number'&&!Number.isSafeInteger(v)&&context?.source&&/^\d{16,20}$/.test(context.source))return context.source;
    return v
  })
}
function providerError(body,status){
  const code=safeCode(body?.code), msg=typeof(body?.message??body?.msg)==='string'?(body.message??body.msg):'';
  if(status===429||/频控|限流|rate limit|too frequent/i.test(msg))return new AdsError('ADS_RATE_LIMIT',429,code);
  if(status===401||/token.*(expired|invalid|revoked)|invalid.*token|令牌.*(过期|失效|无效|撤销)|token.*(过期|失效|无效|撤销)/i.test(msg))return new AdsError('ADS_TOKEN_INVALID',401,code);
  if(status===403||/permission|not authori[sz]ed|权限|未授权/i.test(msg))return new AdsError('ADS_PERMISSION_DENIED',403,code);
  if(status>=500)return new AdsError('ADS_UPSTREAM_UNAVAILABLE',502,code);
  return new AdsError('ADS_PROVIDER_REJECTED',502,code)
}
function tokenResult(result,previous,now,id){
  const access=result.access_token;
  const refresh=result.refresh_token??(id==='ocean'?previous?.refresh:null);
  if(!hasText(access)||!hasText(refresh))fail('ADS_CONTRACT_ERROR',502);
  const expiry=(value)=>Number.isFinite(Number(value))&&Number(value)>0&&Number(value)<=31536000?now+Number(value)*1000:null;
  if(id==='spotlight'&&result.platform_type!=null&&Number(result.platform_type)!==1)fail('ADS_SCOPE_MISMATCH',403);
  const accounts=id==='spotlight'?spotlightAccounts(result):[];
  const accessExpires=expiry(result.access_token_expires_in??result.expires_in);
  const refreshLifetime=result.refresh_token_expires_in??result.refresh_expires_in;
  const refreshExpires=refreshLifetime==null&&refresh===previous?.refresh?previous.refreshExpires:expiry(refreshLifetime);
  if(!accessExpires||!refreshExpires)fail('ADS_CONTRACT_ERROR',502);
  return {access,refresh,accessExpires,refreshExpires,accounts,rotation:(previous?.rotation||0)+1};
}
function scopesFrom(value){
  let values=value;
  if(typeof value==='string'){
    try{values=JSON.parse(value)}catch{values=value.split(/[ ,]+/)}
  }
  if(!Array.isArray(values))return null;
  return [...new Set(values.filter(v=>typeof v==='string'&&/^[\w-]{1,32}$/.test(v)))];
}
function sanitizeAccount(row,id){
  const account=idValue(row?.account_id??row?.advertiser_id);
  if(!account)return null;
  const name=row.account_name??row.advertiser_name;
  const direct=id==='spotlight'||(row.account_type!=null?row.account_type==='ADVERTISER':Number(row.advertiser_role)===1);
  const active=row.is_valid!==false;
  return {id:account,name:typeof name==='string'&&name.trim()?name.trim().slice(0,100):'广告账户 '+account,
    direct:direct&&active,scope:id==='spotlight'?scopesFrom(row.scope):null};
}
function uniqueAccounts(rows,id){
  if(!Array.isArray(rows))fail('ADS_CONTRACT_ERROR',502);
  const distinct=new Map();
  for(const row of rows){
    const account=sanitizeAccount(row,id);
    if(account)distinct.set(account.id,account);
  }
  if(rows.length&&!distinct.size)fail('ADS_CONTRACT_ERROR',502);
  return [...distinct.values()];
}
function spotlightAccounts(result){
  if(Array.isArray(result.approval_advertisers))return uniqueAccounts(result.approval_advertisers,'spotlight');
  if(result.approval_advertisers==null&&idValue(result.advertiser_id))return uniqueAccounts([{advertiser_id:result.advertiser_id}],'spotlight');
  // Missing account grants are never copied forward after rotation.
  return [];
}
function cantonYesterday(){
  const parts=new Intl.DateTimeFormat('en-CA',{timeZone:'Asia/Shanghai',year:'numeric',month:'2-digit',day:'2-digit'}).formatToParts(new Date());
  const part=key=>parts.find(x=>x.type===key).value;
  return new Date(Date.UTC(Number(part('year')),Number(part('month'))-1,Number(part('day'))-1)).toISOString().slice(0,10);
}

function reportValues(row,date,id){
  const spend=String(row?.[id==='ocean'?'stat_cost':'fee']??'');
  const count=value=>/^\d+$/.test(String(value??''))&&Number.isSafeInteger(Number(value))?Number(value):null;
  const impressions=count(row?.[id==='ocean'?'show_cnt':'impression']);
  const clicks=count(row?.[id==='ocean'?'click_cnt':'click']);
  if(!/^\d{1,9}(?:\.\d{1,6})?$/.test(spend)||impressions==null||clicks==null)fail('ADS_REPORT_FORMAT',502);
  return {date,spend,impressions,clicks};
}

export function createPlatformAdapter(id,config,request=fetch){
  if(!isPlatform(id))fail('ADS_PLATFORM_INVALID',404);
  const p=providers[id],isOcean=id==='ocean';
  async function call(path,{method='GET',body,token,query}={}){
    const target=new URL(path,p.api);
    for(const [k,v] of Object.entries(query||{}))target.searchParams.set(k,String(v));
    const signal=AbortSignal.timeout(10000);
    let response;
    try{
      response=await request(target.toString(),{method,redirect:'error',signal,headers:{
        ...(token?{'Access-Token':token}:{}),...(body?{'content-type':'application/json'}:{})
      },...(body?{body:JSON.stringify(body)}:{})});
    }catch(err){fail(signal.aborted?'ADS_TIMEOUT':'ADS_NETWORK_ERROR',502)}
    let raw;
    try{raw=parseProviderJSON(await response.text());}
    catch{if(signal.aborted)fail('ADS_TIMEOUT',502);if(!response.ok)throw providerError(null,response.status);fail('ADS_CONTRACT_ERROR',502)}
    if(!response.ok||!(raw?.code===0||raw?.code==='0')||raw.success===false)throw providerError(raw,response.status);
    if(raw.data===null||typeof raw.data!=='object'||Array.isArray(raw.data))fail('ADS_CONTRACT_ERROR',502);
    return raw.data;
  }
  return {
    authorization(state){
      const url=new URL(p.auth);
      const query=isOcean?{app_id:config.appId,redirect_uri:config.callback.href,scope:JSON.stringify(config.scopes),state}
        :{appId:config.appId,redirectUri:config.callback.href,scope:JSON.stringify(config.scopes),state};
      for(const [k,v] of Object.entries(query))url.searchParams.set(k,v);
      return url.href
    },
    async exchange(code,now=Date.now()){
      const path=isOcean?'/open_api/oauth2/access_token/':'/api/open/oauth2/access_token';
      const data=await call(path,{method:'POST',body:{app_id:jsonId(config.appId),secret:config.secret,auth_code:code}});
      return tokenResult(data,null,now,id)
    },
    async rotate(previous,now=Date.now()){
      const path=isOcean?'/open_api/oauth2/refresh_token/':'/api/open/oauth2/refresh_token';
      const data=await call(path,{method:'POST',body:{app_id:jsonId(config.appId),secret:config.secret,refresh_token:previous.refresh}});
      return tokenResult(data,previous,now,id)
    },
    async accounts(token){
      if(!isOcean)return token.accounts;
      const data=await call('/open_api/oauth2/advertiser/get/',{
        query:{access_token:token.access}
      });
      return uniqueAccounts(data.list,id)
    },
    async probeAccount(token,account){
      if(isOcean)return '授权账户列表已核对';
      await call('/api/open/jg/campaign/list',{method:'POST',token:token.access,
        body:{advertiser_id:jsonId(account.id),page:{page_index:1,page_size:1}}});
      return '已执行一次聚光计划只读查询'
    },
    async inspectWriteTarget(token,spec){
      const {path,...options}=writeReadRequest(spec);
      return readWriteSnapshot(spec,await call(path,{...options,token:token.access}));
    },
    async dailyReport(token,account,date){
      if(isOcean){
        const data=await call('/open_api/v3.0/report/custom/get/',{token:token.access,query:{
          advertiser_id:account.id,data_topic:config.reportTopic||'BASIC_DATA',
          dimensions:'["advertiser_id"]',metrics:'["stat_cost","show_cnt","click_cnt"]',
          start_time:date+' 00:00:00',end_time:date+' 23:59:59',
          order_by:'[{"field":"stat_cost","type":"DESC"}]',page:1,page_size:20
        }});
        if(!Array.isArray(data.rows)||data.rows.length>1||Number(data.page_info?.total_page)>1)fail('ADS_REPORT_FORMAT',502);
        const row=data.rows[0];
        if(!row)return null;
        if(idValue(row.dimensions?.advertiser_id)!==account.id)fail('ADS_REPORT_FORMAT',502);
        return reportValues(row.metrics,date,id)
      }
      const data=await call('/api/open/jg/data/report/offline/account',{method:'POST',token:token.access,body:{
        advertiser_id:jsonId(account.id),start_date:date,end_date:date,time_unit:'DAY',page_num:1,page_size:20,marketing_target:[4]
      }});
      const rows=data.data_list??(data.total_count===0||data.total_count==='0'?[]:null);
      if(!Array.isArray(rows)||rows.length>1||Number(data.total_count)>1)fail('ADS_REPORT_FORMAT',502);
      const row=rows[0];
      if(!row)return null;
      if(typeof row.time!=='string'||row.time.slice(0,10)!==date)fail('ADS_REPORT_FORMAT',502);
      return reportValues(row,date,id)
    },
    async probeReport(token,account){
      if(isOcean){
        await call('/open_api/v3.0/report/custom/config/get/',{token:token.access,query:{
          advertiser_id:account.id,data_topics:JSON.stringify([config.reportTopic||'BASIC_DATA'])
        }});
        return '已查询报表维度与指标配置'
      }
      const day=cantonYesterday();
      await call('/api/open/jg/data/report/offline/account',{method:'POST',token:token.access,body:{
        advertiser_id:jsonId(account.id),start_date:day,end_date:day,time_unit:'DAY',page_num:1,page_size:1,marketing_target:[4]
      }});
      return '已对产品种草离线报表执行单日报表权限检查'
    }
  }
}

function encrypt(key,record){
  const iv=randomBytes(12),cipher=createCipheriv('aes-256-gcm',key,iv);
  const payload=Buffer.concat([cipher.update(JSON.stringify(record),'utf8'),cipher.final()]);
  return JSON.stringify({version:1,iv:b64(iv),tag:b64(cipher.getAuthTag()),payload:b64(payload)});
}
function decrypt(key,text){
  const value=JSON.parse(text);
  if(value.version!==1)fail('ADS_STORAGE_ERROR',503);
  const d=createDecipheriv('aes-256-gcm',key,Buffer.from(value.iv,'base64url'));
  d.setAuthTag(Buffer.from(value.tag,'base64url'));
  return JSON.parse(Buffer.concat([d.update(Buffer.from(value.payload,'base64url')),d.final()]).toString());
}
const cookieName=id=>'adpilot_ads_'+id;
const cookie=(id,value,secure,maxAge=600)=>cookieName(id)+'='+value+'; HttpOnly; SameSite=Lax; Path=/api/ads/callback/; Max-Age='+maxAge+(secure?'; Secure':'');
const getCookie=(cookies,id)=>String(cookies||'').split(';').map(v=>v.trim()).find(v=>v.startsWith(cookieName(id)+'='))?.slice(cookieName(id).length+1);

const unchecked = () => ({account:{state:'unchecked'},report:{state:'unchecked'}});
const scenarios = new Set(['normal','readonly','expiring','revoked']);
const revoked = error => error instanceof AdsError && ['ADS_TOKEN_INVALID','ADS_SCOPE_MISMATCH'].includes(error.code);
const denied = error => error instanceof AdsError && error.code==='ADS_PERMISSION_DENIED';

export function createAdsService({directory,config,request=fetch,clock=Date.now}){
  const path=join(directory,'ads-vault.json');
  const pending=new Map(), demos={};
  let queue=Promise.resolve();
  const serial=job=>{
    const next=queue.then(job);
    queue=next.catch(()=>{});
    return next
  };
  const time=()=>new Date(clock()).toISOString();

  async function load(){
    if(!config.key)return {};
    try{return decrypt(config.key,await readFile(path,'utf8'))}
    catch(error){if(error.code==='ENOENT')return {};fail('ADS_STORAGE_ERROR',503)}
  }
  async function save(records){
    if(!config.key)fail('ADS_CONFIG_REQUIRED',409);
    const temp=path+'.tmp';
    await mkdir(directory,{recursive:true,mode:0o700});
    await writeFile(temp,encrypt(config.key,records),{mode:0o600});
    await rename(temp,path);
  }
  function view(id,mode,record){
    const setting=config.platforms[id];
    const missing=mode==='live'?setting.missing:[];
    if(mode==='live'&&record?.appId!==setting.appId)record=null;
    let state=missing.length?'needs_config':record?.state||'unconnected';
    if(record?.token&&record.token.accessExpires<=clock()&&state!=='reauthorize'&&state!=='needs_config')state='expired';
    const proofCurrent=Boolean(record?.token&&record.token.accessExpires>clock()&&!['reauthorize','needs_config'].includes(state));
    const account=proofCurrent?record.accounts?.find(a=>a.direct&&a.id===record.selected):null;
    const writeScope=account?.scope==null?'unchecked':account.scope.includes('ad_manage')?'declared':'not_declared';
    return {id,title:platforms[id],mode,state,missing,
      accounts:proofCurrent?(record.accounts||[]).map(({id,name,direct})=>({id,name,direct})):[],
      selected:account?.id||null,expiresAt:record?.token?new Date(record.token.accessExpires).toISOString():null,
      refreshExpiresAt:record?.token?new Date(record.token.refreshExpires).toISOString():null,
      rotations:record?.token?.rotation||0,checkedAt:record?.checkedAt||null,error:record?.error||null,
      permissions:{...(proofCurrent?record.proof:unchecked()),pause:{state:writeScope},resume:{state:writeScope},budget:{state:writeScope}},
      writeAllowed:false}
  }
  function list(records){
    return Object.keys(platforms).flatMap(id=>[view(id,'demo',demos[id]),view(id,'live',records[id])])
  }
  function requirePlatform(id){
    if(!isPlatform(id))fail('ADS_PLATFORM_INVALID',404);
    const setting=config.platforms[id];
    if(setting.missing.length)fail('ADS_CONFIG_REQUIRED',409);
    return setting
  }
  function allowedOrigin(origin,host){
    return Object.values(config.platforms).some(p=>p.callback?.origin===origin&&p.callback?.host===host)
  }
  function allowedHost(host){
    return Object.values(config.platforms).some(p=>p.callback?.protocol==='https:'&&p.callback?.host===host)
  }
  function begin(id,origin){
    const setting=requirePlatform(id);
    if(setting.callback.origin!==origin)fail('ADS_CALLBACK_ORIGIN',403);
    const now=clock();
    for(const [key,item] of pending)if(item.expires<=now)pending.delete(key);
    if(pending.size>=128)fail('ADS_TOO_MANY_AUTHORIZATIONS',429);
    const state=b64(randomBytes(32));
    pending.set(state,{id,expires:now+600000});
    return {url:createPlatformAdapter(id,setting,request).authorization(state),
      cookie:cookie(id,state,setting.callback.protocol==='https:')}
  }
  function callback(id,query,headers){
    return serial(async()=>{
      const setting=requirePlatform(id);
      const states=query.getAll('state');
      const state=states[0];
      const saved=pending.get(state);
      if(headers.host!==setting.callback.host||states.length!==1||!saved||saved.id!==id
        ||saved.expires<=clock()||!safeEqual(state,getCookie(headers.cookie,id)))fail('ADS_STATE_INVALID',403);
      pending.delete(state);
      const codes=[...query.getAll('auth_code'),...query.getAll('code')];
      const clear=cookie(id,'',setting.callback.protocol==='https:',0);
      if(codes.length!==1||!hasText(codes[0])||query.has('error'))return {cookie:clear,result:'ADS_AUTHORIZATION_CANCELLED'};
      const adapter=createPlatformAdapter(id,setting,request);
      try{
        const records=await load();
        const token=await adapter.exchange(codes[0],clock());
        const record={appId:setting.appId,token,accounts:[],selected:null,proof:unchecked(),state:'authorized'};
        records[id]=record;
        await save(records);
        await verify(record,adapter,()=>save(records));
        return {cookie:clear,result:record.error?.error||'authorized'}
      }catch(error){return {cookie:clear,result:asError(error).error}}
    })
  }
  function mark(record,error){
    record.proof=unchecked();
    record.error=asError(error);
    record.checkedAt=time();
    record.state=revoked(error)?'reauthorize':'verify_failed';
    if(revoked(error)||denied(error)){
      record.selected=null;
      record.accounts=[];
    }
  }
  async function verify(record,adapter,persist){
    record.error=null;
    record.proof=unchecked();
    try{record.accounts=await adapter.accounts(record.token)}
    catch(error){mark(record,error);return persist()}
    const selected=record.accounts.find(a=>a.direct&&a.id===record.selected);
    if(!selected){
      record.selected=null;
      record.state=record.accounts.some(a=>a.direct)?'needs_selection':'no_accounts';
      record.checkedAt=time();
      return persist()
    }
    const probes=[['account',adapter.probeAccount],['report',adapter.probeReport]];
    for(const [kind,probe] of probes){
      try{record.proof[kind]={state:'verified',detail:await probe(record.token,selected)}}
      catch(error){
        if(revoked(error)){mark(record,error);return persist()}
        const result=asError(error);
        record.proof[kind]={state:denied(error)?'denied':'failed',detail:result.error,providerCode:result.providerCode};
      }
    }
    record.checkedAt=time();
    record.state=record.proof.account.state==='verified'?'connected':'verify_failed';
    return persist()
  }
  async function renew(record,adapter,persist){
    if(record.token.refreshExpires<=clock()){
      mark(record,new AdsError('ADS_TOKEN_INVALID',401));
      await persist();
      return false
    }
    try{record.token=await adapter.rotate(record.token,clock())}
    catch(error){mark(record,denied(error)?new AdsError('ADS_TOKEN_INVALID',401,error.providerCode):error);await persist();return false}
    record.proof=unchecked();
    record.accounts=[];
    record.error=null;
    record.state='authorized';
    await persist();
    return true
  }
  function demoAdapter(id,scene){
    return {
      async accounts(){
        if(scene==='revoked')fail('ADS_TOKEN_INVALID',401);
        return [{id:id==='ocean'?'990000000000000001':'990000000000000002',name:'模拟广告账户',direct:true,
          scope:id==='spotlight'?scene==='readonly'?['ad_query']:['ad_query','report_service','ad_manage']:null}]
      },
      async rotate(token,now){
        if(scene==='revoked')fail('ADS_TOKEN_INVALID',401);
        return {...token,accessExpires:now+3600000,refreshExpires:now+86400000,rotation:token.rotation+1}
      },
      async probeAccount(){return '模拟账户读取成功'},
      async probeReport(){
        if(scene==='readonly')fail('ADS_PERMISSION_DENIED',403);
        return '模拟报表权限检查成功'
      }
    }
  }
  async function handle(action,body){
    const {id,mode,account,scenario}=body||{};
    if(!isPlatform(id)||!['demo','live'].includes(mode))fail('ADS_PLATFORM_INVALID');
    if((action==='select'&&!idValue(account))||(action==='demo'&&(mode!=='demo'||!scenarios.has(scenario))))fail('ADS_INVALID_REQUEST');
    const fields=action==='select'?['id','mode','account']:action==='demo'?['id','mode','scenario']:['id','mode'];
    if(Object.keys(body).length!==fields.length||!fields.every(f=>Object.hasOwn(body,f)))fail('ADS_INVALID_REQUEST');
    return serial(async()=>{
      const real=mode==='live';
      const setting=real?requirePlatform(id):null;
      const records=real?await load():demos;
      const persist=real?()=>save(records):async()=>{};
      if(action==='disconnect'){
        delete records[id];
        if(real)for(const [key,item] of pending)if(item.id===id)pending.delete(key);
        await persist();
        return view(id,mode)
      }
      if(action==='demo'){
        const now=clock();
        records[id]={scenario,token:{accessExpires:now+(scenario==='expiring'?5000:3600000),refreshExpires:now+86400000,rotation:1},
          accounts:[],proof:unchecked(),selected:null,state:'authorized'};
        const record=records[id],adapter=demoAdapter(id,scenario);
        if(scenario==='expiring'){
          record.accounts=await adapter.accounts(record.token);
          record.state='needs_selection';
        }else await verify(record,adapter,persist);
        return view(id,mode,record)
      }
      const record=records[id];
      if(!record?.token||(real&&record.appId!==setting.appId))fail('ADS_CONNECTION_REQUIRED',409);
      const adapter=real?createPlatformAdapter(id,setting,request):demoAdapter(id,record.scenario);
      if(action==='select'){
        if(!record.accounts.some(a=>a.direct&&a.id===idValue(account)))fail('ADS_ACCOUNT_NOT_AUTHORIZED',403);
        record.selected=idValue(account);
      }
      if(record.state==='reauthorize')fail('ADS_REAUTHORIZE',409);
      if(action==='renew'||record.token.accessExpires<=clock()+30000){
        if(!await renew(record,adapter,persist))return view(id,mode,record);
      }
      await verify(record,adapter,persist);
      return view(id,mode,record)
    })
  }
  function reportContext(id,mode,expected){
    if(!isPlatform(id)||!['live','demo'].includes(mode))fail('ADS_PLATFORM_INVALID');
    const real=mode==='live';
    const setting=real?requirePlatform(id):null;
    return serial(async()=>{
      const records=real?await load():demos;
      const record=records[id];
      if(!record?.token||!record.selected||(real&&record.appId!==setting.appId))fail('ADS_CONNECTION_REQUIRED',409);
      if(expected&&record.selected!==expected.account)fail('ADS_ACCOUNT_CHANGED',409);
      if(record.state==='reauthorize')fail('ADS_REAUTHORIZE',409);
      const account=record.accounts.find(a=>a.id===record.selected&&a.direct);
      if(!account)fail('ADS_ACCOUNT_NOT_AUTHORIZED',403);
      const topic=id==='ocean'?(setting?.reportTopic||'BASIC_DATA'):'marketing_target_4';
      const scope={id,mode,account:account.id,topic,currency:'CNY',timezone:'Asia/Shanghai'};
      if(expected&&expected.topic!==topic)fail('ADS_ACCOUNT_CHANGED',409);
      return {scope,record,setting,account};
    })
  }
  const reportTarget=async(id,mode)=>(await reportContext(id,mode)).scope;
  async function readReport(scope,date){
    const {id,mode}=scope;
    const {record,setting,account}=await reportContext(id,mode,scope);
    if(mode==='demo'){
      if(record.scenario==='readonly')fail('ADS_PERMISSION_DENIED',403);
      if(record.token.accessExpires<=clock())fail('ADS_TOKEN_INVALID',401);
      const day=Number(date.slice(-2));
      return day%5===0?{date,spend:'0.00',impressions:0,clicks:0}:
        {date,spend:(120+day+(id==='ocean'?0:25)).toFixed(2),impressions:10000+day*100,clicks:240+day};
    }
    return serial(async()=>{
      const current=await load();
      const entry=current[id];
      if(!entry||entry.selected!==account.id||entry.appId!==setting.appId||entry.state==='reauthorize')fail('ADS_ACCOUNT_CHANGED',409);
      const adapter=createPlatformAdapter(id,setting,request),persist=()=>save(current);
      const previous=entry.selected;
      if(entry.token.accessExpires<=clock()+30000){
        if(!await renew(entry,adapter,persist))fail(entry.error?.error||'ADS_REAUTHORIZE',409);
        try{
          entry.accounts=await adapter.accounts(entry.token);
          if(!entry.accounts.some(a=>a.direct&&a.id===previous)){
            entry.selected=null;entry.state='needs_selection';await persist();fail('ADS_ACCOUNT_NOT_AUTHORIZED',403)
          }
          entry.state='authorized';await persist();
        }catch(error){mark(entry,error);await persist();throw error}
      }
      try{return await adapter.dailyReport(entry.token,account,date)}
      catch(error){if(revoked(error)){mark(entry,error);await persist()}throw error}
    })
  }
  function inspectWriteObject(spec){
    const setting=requirePlatform(spec.platform);
    return serial(async()=>{
      const records=await load(),record=records[spec.platform];
      if(!record?.selected||record.appId!==setting.appId)fail('ADS_CONNECTION_REQUIRED',409);
      if(record.selected!==spec.accountId)fail('ADS_ACCOUNT_CHANGED',409);
      if(record.state==='reauthorize'||record.token.accessExpires<=clock())fail('ADS_REAUTHORIZE',409);
      const account=record.accounts.find(a=>a.direct&&a.id===spec.accountId);
      if(!account)fail('ADS_ACCOUNT_NOT_AUTHORIZED',403);
      const adapter=createPlatformAdapter(spec.platform,setting,request);
      try{
        const snapshot=await adapter.inspectWriteTarget(record.token,spec);
        const permission=account.scope==null?'unknown':account.scope.includes('ad_manage')?'declared':'denied';
        return {snapshot,permission};
      }catch(error){
        if(revoked(error)){mark(record,error);await save(records)}
        throw error;
      }
    })
  }
  return {status:()=>serial(async()=>list(await load())),begin,callback,handle,allowedOrigin,allowedHost,asError,reportTarget,readReport,inspectWriteObject}
}
