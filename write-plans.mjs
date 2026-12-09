import { randomUUID } from 'node:crypto';
import { mkdir, readFile, rename, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { WriteError, isWireId, writePlatform, compilePlatformWrite, readWriteSnapshot, readWriteReceipt } from './write-contract.mjs';

const demoObjects=Object.freeze({
  ocean:{accountId:'990000000000000001',objectId:'990000000000000011',label:'巨量项目样例'},
  spotlight:{accountId:'990000000000000002',objectId:'990000000000000022',label:'聚光产品种草计划样例'}
});
const actions=new Set(['pause','resume','budget']);
const cases=new Set(['normal','permission','drift','timeout','mismatch','rejected']);
const fail=(code,status)=>{throw new WriteError(code,status)};
const time=()=>new Date().toISOString();
const snapshotMatches=(a,b)=>['accountId','objectId','state','budgetCents','currency','daily','statusSupported'].every(k=>a?.[k]===b?.[k])
  && JSON.stringify(a.budgetProfile)===JSON.stringify(b.budgetProfile);

function normalize(body){
  const {mode,platform,accountId,objectId,action,targetCents,maxDeltaCents,maxDailyCents}=body;
  const schema=['mode','platform','accountId','objectId','action'];
  if(action==='budget')schema.push('targetCents','maxDeltaCents','maxDailyCents');
  if(!['demo','live'].includes(mode)||!writePlatform(platform)||!actions.has(action)||
    Object.keys(body).length!==schema.length||!schema.every(k=>Object.hasOwn(body,k)))fail('WRITE_INVALID_REQUEST',400);
  if(!isWireId(accountId)||!isWireId(objectId))fail('WRITE_INVALID_ID',400);
  if(action==='budget'&&![targetCents,maxDeltaCents,maxDailyCents].every(v=>Number.isSafeInteger(v)&&v>0&&v<=100000000))fail('WRITE_BUDGET_RANGE',400);
  return Object.fromEntries(schema.map(key=>[key,body[key]]));
}
function mockRaw(platform,state='active',budget=50000){
  const {accountId,objectId,label}=demoObjects[platform];
  return platform==='ocean'?{list:[{advertiser_id:accountId,project_id:objectId,name:label,delivery_type:'NORMAL',
    opt_status:state==='active'?'ENABLE':'DISABLE',budget_group_id:0,
    delivery_setting:{budget_mode:'BUDGET_MODE_DAY',budget:budget/100}}]}:
    {base_campaign_dtos:[{advertiser_id:accountId,campaign_id:objectId,campaign_name:label,marketing_target:4,
      campaign_filter_state:state==='active'?1:2,limit_day_budget:1,campaign_day_budget:budget,smart_switch:0,time_type:0,time_peroid_type:0}]};
}
function mockSnapshot(state,spec){
  if(!['accountId','objectId'].every(k=>demoObjects[spec.platform][k]===spec[k]))fail('WRITE_OBJECT_SCOPE');
  return readWriteSnapshot(spec,state.objects[spec.platform]);
}
function mockSend(db,ticket,scenario,wire){
  const {spec,observed}=ticket, {platform,action,objectId}=spec;
  const expected=compilePlatformWrite(spec,observed);
  if(wire.body!==expected.body||wire.path!==expected.path)fail('WRITE_OBJECT_SCOPE');
  const outcome=scenario==='rejected'?{errors:[{project_id:objectId}]}:
    platform==='ocean'?{project_ids:[objectId],errors:[]}:action==='budget'?{campaign_id:objectId}:{campaign_ids:[objectId]};
  if(scenario==='rejected')return 'rejected';
  db.objects[platform]=mockRaw(platform,action==='budget'?observed.state:action==='pause'?'paused':'active',
    action==='budget'?spec.targetCents:observed.budgetCents);
  return readWriteReceipt(spec,outcome);
}
const scopeKey=s=>JSON.stringify([s.mode,s.platform,s.accountId,s.objectId]);
const blank=()=>({version:1,tickets:[],objects:{ocean:mockRaw('ocean'),spotlight:mockRaw('spotlight')}});
const project=ticket=>({...ticket,internalReceipt:undefined});

function gate(spec,snapshot,permission){
  const blockers=[];
  if(permission!=='simulated')blockers.push(permission==='denied'?'WRITE_PERMISSION_DENIED':'WRITE_PERMISSION_UNVERIFIED');
  let request=null;
  if(snapshot){
    try{request=compilePlatformWrite(spec,snapshot)}
    catch(error){if(!(error instanceof WriteError))throw error;blockers.push(error.code)}
    if(spec.action==='budget'&&snapshot.budgetCents!=null){
      const change=Math.abs(spec.targetCents-snapshot.budgetCents);
      if(change===0)blockers.push('WRITE_NO_CHANGE');
      if(change>spec.maxDeltaCents||spec.targetCents>spec.maxDailyCents)blockers.push('WRITE_LIMIT_EXCEEDED');
    }
  }else blockers.push('WRITE_SNAPSHOT_REQUIRED');
  if(spec.mode==='live')blockers.push('WRITE_LIVE_DISABLED');
  return {blockers,request};
}

export function createWritePlanStore({directory,ads}){
  const file=join(directory,'write-plans.json');
  let queue=Promise.resolve();
  async function load(){
    try{return JSON.parse(await readFile(file,'utf8'))}
    catch(error){if(error.code==='ENOENT')return blank();throw error}
  }
  async function save(db){
    await mkdir(directory,{recursive:true,mode:0o700});
    await writeFile(file+'.tmp',JSON.stringify(db),{mode:0o600});
    await rename(file+'.tmp',file);
  }
  function transaction(job){
    const next=queue.then(async()=>job(await load()));
    queue=next.catch(()=>{});
    return next;
  }
  const audit=(ticket,action)=>ticket.audit.push({time:time(),action});
  function verify(db,ticket,lagged=false){
    ticket.readback=lagged?ticket.observed:mockSnapshot(db,ticket.spec);
    ticket.checkedAt=time();
    ticket.receipt=ticket.internalReceipt||'unknown';
    const expected=ticket.spec.action==='budget'?
      ticket.readback.daily&&ticket.readback.currency==='CNY'&&ticket.readback.budgetCents===ticket.spec.targetCents:
      ticket.readback.state===(ticket.spec.action==='pause'?'paused':'active');
    if(ticket.receipt==='rejected')ticket.state='rejected';
    else if(ticket.receipt==='accepted'&&expected)ticket.state='confirmed';
    audit(ticket,'查询模拟回执与对象');
  }
  return {
    list:()=>transaction(db=>({fixtures:demoObjects,tickets:db.tickets.map(project),liveEnabled:false})),
    create(body){
      const spec=normalize(body);
      return transaction(async db=>{
        let snapshot=null,permission,readError=null;
        if(spec.mode==='demo'){snapshot=mockSnapshot(db,spec);permission='simulated'}
        else{
          try{({snapshot,permission}=await ads.inspectWriteObject(spec))}
          catch(error){readError=error?.code||'WRITE_READ_FAILED';permission='unknown'}
        }
        const check=gate(spec,snapshot,permission);
        const ticket={id:randomUUID(),version:1,state:spec.mode==='live'?'live_blocked':'draft',spec,
          baseline:snapshot,permission,readError,blockers:check.blockers,preview:check.request,approval:null,executionId:null,
          submissions:0,observed:null,readback:null,receipt:null,audit:[],createdAt:time()};
        audit(ticket,'生成逐笔准入单');
        db.tickets.unshift(ticket);await save(db);
        return project(ticket)
      });
    },
    change(operation,body){
      const {id,version,actor,scenario}=body;
      const allowed=operation==='execute'?['id','version','actor','scenario']:['id','version','actor'];
      if(Object.keys(body).length!==allowed.length||!allowed.every(k=>Object.hasOwn(body,k))||
        (operation==='execute'&&!cases.has(scenario)))fail('WRITE_INVALID_REQUEST',400);
      if(actor!=='reviewer')fail('WRITE_ACTOR_DENIED',403);
      return transaction(async db=>{
        const ticket=db.tickets.find(row=>row.id===id);
        if(!ticket)fail('WRITE_NOT_FOUND',404);
        if(ticket.version!==version)fail('WRITE_VERSION_CHANGED');
        if(ticket.spec.mode==='live')fail('WRITE_LIVE_DISABLED',403);
        if(operation==='approve'){
          if(ticket.state!=='draft'||ticket.blockers.length)fail('WRITE_GATE_BLOCKED');
          ticket.approval={version,mode:ticket.spec.mode,platform:ticket.spec.platform,accountId:ticket.spec.accountId,
            objectId:ticket.spec.objectId,action:ticket.spec.action,approvedAt:time(),...(ticket.spec.action==='budget'?
              {targetCents:ticket.spec.targetCents,maxDeltaCents:ticket.spec.maxDeltaCents,maxDailyCents:ticket.spec.maxDailyCents}:{})};
          ticket.state='approved';
          audit(ticket,'样例主管批准');
        }else if(operation==='execute'){
          if(ticket.state!=='approved'||ticket.approval?.version!==version||ticket.executionId)fail('WRITE_GATE_BLOCKED');
          if(db.tickets.some(row=>row.state==='pending'&&scopeKey(row.spec)===scopeKey(ticket.spec)))fail('WRITE_OBJECT_PENDING');
          const {spec}=ticket;
          if(scenario==='drift'){
            const before=mockSnapshot(db,spec);
            db.objects[spec.platform]=mockRaw(spec.platform,before.state,before.budgetCents+1000);
          }
          ticket.observed=mockSnapshot(db,spec);
          ticket.permission=scenario==='permission'?'denied':'simulated';
          const check=gate(spec,ticket.observed,ticket.permission);
          ticket.blockers=[...check.blockers,...(!snapshotMatches(ticket.baseline,ticket.observed)?['WRITE_BASELINE_CHANGED']:[])];
          if(ticket.blockers.length){
            ticket.state='blocked';audit(ticket,'执行前校验拦截');
          }else{
            ticket.executionId=randomUUID();
            ticket.state='pending';
            ticket.submissions=1;
            audit(ticket,'登记一次模拟提交');
            await save(db);
            ticket.internalReceipt=mockSend(db,ticket,scenario,check.request);
            await save(db);
            if(scenario!=='timeout')verify(db,ticket,scenario==='mismatch');
          }
        }else if(operation==='reconcile'){
          if(ticket.state!=='pending'||!ticket.executionId)fail('WRITE_GATE_BLOCKED');
          verify(db,ticket);
        }else fail('WRITE_INVALID_REQUEST',400);
        await save(db);
        return project(ticket)
      })
    }
  }
}
