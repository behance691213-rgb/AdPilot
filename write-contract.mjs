const paths = Object.freeze({
  ocean: {
    read:'/open_api/v3.0/project/list/', status:'/open_api/v3.0/project/status/update/',
    budget:'/open_api/v3.0/project/budget/update/', level:'项目'
  },
  spotlight: {
    read:'/api/open/jg/campaign/list', status:'/api/open/jg/campaign/status/update',
    budget:'/api/open/jg/campaign/update', level:'推广计划'
  }
});
export class WriteError extends Error {
  constructor(code,status=409){super(code);this.code=code;this.status=status}
}
const fail=(code,status)=>{throw new WriteError(code,status)};
export const writePlatform=id=>typeof id==='string'&&Object.hasOwn(paths,id);
export const isWireId=value=>typeof value==='string'&&/^[1-9]\d{0,18}$/.test(value)&&BigInt(value)<=9223372036854775807n;
const wireId=value=>{
  if(!isWireId(value))fail('WRITE_INVALID_ID',400);
  return JSON.rawJSON(value)
};
const responseId=value=>typeof value==='number'&&Number.isSafeInteger(value)?String(value):value;
const cents=value=>{
  const text=String(value);
  if(!/^\d{1,8}(\.\d{1,2})?$/.test(text))return null;
  const [whole,part='']=text.split('.');
  return Number(whole)*100+Number(part.padEnd(2,'0'));
};
const spotlightProfile=Object.freeze({limit_day_budget:1,time_type:0,time_peroid_type:0,smart_switch:0});
const integerCents=value=>Number.isSafeInteger(value)&&value>0&&value<=100000000;
const generalState=(enabled,paused)=>enabled?'active':paused?'paused':null;

export function writeReadRequest(spec){
  if(!writePlatform(spec.platform))fail('WRITE_INVALID_PLATFORM',400);
  const {platform,accountId,objectId}=spec;
  const id=wireId(objectId),account=wireId(accountId);
  if(platform==='ocean')return {method:'GET',path:paths.ocean.read,query:{advertiser_id:accountId,
    filtering:JSON.stringify({ids:[id]}),
    fields:'["advertiser_id","project_id","name","opt_status","delivery_type","delivery_setting","budget_group_id"]',page:1,page_size:10}};
  return {method:'POST',path:paths.spotlight.read,body:{advertiser_id:account,campaign_ids:[id],page:{page_index:1,page_size:20}}}
}
export function readWriteSnapshot(spec,data){
  const {platform,accountId,objectId}=spec, ocean=platform==='ocean';
  const items=ocean?data?.list:data?.base_campaign_dtos;
  if(!Array.isArray(items))fail('WRITE_READ_SHAPE',502);
  if(items.length!==1)fail(items.length?'WRITE_OBJECT_SCOPE':'WRITE_OBJECT_MISSING');
  const row=items[0];
  if(responseId(row?.[ocean?'project_id':'campaign_id'])!==objectId||
    ((ocean||row.advertiser_id!=null)&&responseId(row.advertiser_id)!==accountId))fail('WRITE_OBJECT_SCOPE');
  const label=row[ocean?'name':'campaign_name'];
  if(ocean)return {accountId,objectId,label:typeof label==='string'?label.slice(0,100):objectId,currency:'CNY',
    state:generalState(row.opt_status==='ENABLE',row.opt_status==='DISABLE'),
    budgetCents:cents(row.delivery_setting?.budget),daily:row.delivery_setting?.budget_mode==='BUDGET_MODE_DAY',
    statusSupported:typeof row.delivery_type==='string'&&row.delivery_type!=='DURATION',
    budgetProfile:row.budget_group_id===0||row.budget_group_id==='0'?{mode:'BUDGET_MODE_DAY'}:null};
  return {accountId,objectId,label:typeof label==='string'?label.slice(0,100):objectId,currency:'CNY',
    state:generalState(row.campaign_filter_state===1,row.campaign_filter_state===2),
    budgetCents:integerCents(row.campaign_day_budget)?row.campaign_day_budget:null,daily:row.limit_day_budget===1,
    statusSupported:row.marketing_target===4,
    budgetProfile:row.marketing_target===4&&row.time_type===0&&row.time_peroid_type===0&&row.smart_switch===0?
      {limit_day_budget:1,time_type:0,time_peroid_type:0,smart_switch:0}:null}
}

export function compilePlatformWrite(spec,snapshot){
  const {platform,accountId,objectId,action,targetCents}=spec;
  if(!writePlatform(platform)||!['budget','pause','resume'].includes(action))fail('WRITE_INVALID_ACTION',400);
  if(!snapshot||accountId!==snapshot.accountId||objectId!==snapshot.objectId)fail('WRITE_OBJECT_SCOPE');
  if(!snapshot.statusSupported||!snapshot.state)fail('WRITE_OBJECT_TYPE');
  const provider=paths[platform], account=wireId(accountId), id=wireId(objectId), ocean=platform==='ocean';
  const budget=action==='budget';
  let body;
  if(budget){
    const profile=snapshot.budgetProfile;
    const verified=ocean?profile?.mode==='BUDGET_MODE_DAY':Object.entries(spotlightProfile).every(([key,value])=>profile?.[key]===value);
    if(!snapshot.daily||snapshot.currency!=='CNY'||!integerCents(snapshot.budgetCents)||!verified)fail('WRITE_BUDGET_PROFILE');
    if(!integerCents(targetCents)||(!ocean&&(targetCents<10000||targetCents>=99999900)))fail('WRITE_BUDGET_RANGE');
    body=ocean?{advertiser_id:account,data:[{project_id:id,budget_mode:'BUDGET_MODE_DAY',budget:targetCents/100}]}:
      {advertiser_id:account,campaign_id:id,...spotlightProfile,campaign_day_budget:targetCents};
  }else{
    if(snapshot.state!==(action==='pause'?'active':'paused'))fail('WRITE_STATE_MISMATCH');
    body=ocean?{advertiser_id:account,data:[{project_id:id,opt_status:action==='pause'?'DISABLE':'ENABLE'}]}:
      {advertiser_id:account,campaign_ids:[id],action_type:action==='pause'?2:1};
  }
  return {method:'POST',path:provider[budget?'budget':'status'],level:provider.level,body:JSON.stringify(body)};
}
export function readWriteReceipt(spec,data){
  const ids=spec.platform==='ocean'?data?.project_ids:spec.action==='budget'?[data?.campaign_id]:data?.campaign_ids;
  const errors=data?.errors;
  if(Array.isArray(ids)&&ids.length===1&&responseId(ids[0])===spec.objectId&&(errors==null||Array.isArray(errors)&&errors.length===0))return 'accepted';
  if(Array.isArray(errors)&&errors.some(error=>responseId(error.project_id)===spec.objectId)&&(!Array.isArray(ids)||!ids.length))return 'rejected';
  return 'unknown';
}
