import {randomUUID} from 'node:crypto';
import {mkdir,readFile,rename,writeFile} from 'node:fs/promises';
import {join} from 'node:path';
import {AdsError} from './ad-platforms.mjs';

const DAY=86400000;
const dateText=ms=>new Date(ms).toISOString().slice(0,10);
const dateValue=text=>typeof text==='string'&&/^\d{4}-\d{2}-\d{2}$/.test(text)?Date.parse(text+'T00:00:00Z'):NaN;
const fail=(code,status=400)=>{throw new AdsError(code,status)};
const usable=day=>day.state==='success';
const scopeKey=scope=>JSON.stringify([scope.id,scope.mode,scope.account,scope.topic,scope.currency,scope.timezone]);
const dateFormat=new Intl.DateTimeFormat('sv-SE',{timeZone:'Asia/Shanghai',year:'numeric',month:'2-digit',day:'2-digit'});
const rangeFor=now=>{
  const today=dateValue(dateFormat.format(now));
  return {start:dateText(today-7*DAY),end:dateText(today-DAY)};
};

function datesFor(start,end,now){
  const from=dateValue(start),to=dateValue(end);
  if(!Number.isFinite(from)||!Number.isFinite(to)||dateText(from)!==start||dateText(to)!==end||
    from>to||to-from>=31*DAY||end>rangeFor(now).end)fail('ADS_REPORT_RANGE');
  return Array.from({length:(to-from)/DAY+1},(_,index)=>dateText(from+index*DAY));
}

export function createReportStore({directory,ads,clock=Date.now}){
  const path=join(directory,'platform-reports.json');
  let busy=false,active=null,storageFailed=null;
  const stamp=()=>new Date(clock()).toISOString();

  async function load(){
    try{
      const data=JSON.parse(await readFile(path,'utf8'));
      if(data.version!==1||!data.reports||!Array.isArray(data.jobs))fail('ADS_STORAGE_ERROR',503);
      return data
    }catch(error){
      if(error.code==='ENOENT')return {version:1,reports:{},jobs:[]};
      fail('ADS_STORAGE_ERROR',503)
    }
  }
  async function save(data){
    await mkdir(directory,{recursive:true,mode:0o700});
    await writeFile(path+'.tmp',JSON.stringify(data),{mode:0o600});
    await rename(path+'.tmp',path)
  }
  function jobView(job,running=active){
    return {...job,state:job.state==='running'&&job.key!==running?'interrupted':job.state};
  }
  async function status({id,mode,start,end}){
    const defaults=rangeFor(clock());
    const dates=datesFor(start??defaults.start,end??defaults.end,clock());
    let scope;
    try{scope=await ads.reportTarget(id,mode)}
    catch(error){
      if(!(error instanceof AdsError)||error.status>=500)throw error;
      return {defaults,scope:null,reason:error.code,history:[],reports:[],busy:false};
    }
    const running=active, data=await load(),key=scopeKey(scope);
    const history=data.jobs.filter(job=>job.scopeKey===key).slice(0,20).map(job=>jobView(job,running));
    const days=data.reports[key]||{};
    const reports=dates.map(date=>{
      const row=days[date];
      const attempt=history.find(job=>job.days.some(day=>day.date===date))?.days.find(day=>day.date===date);
      return {date,row:row||null,attempt:attempt?.state||null,error:attempt?.error||null};
    });
    return {defaults,scope,history,reports,busy,storageFailed:storageFailed===key};
  }
  async function run(data,job){
    try{
      const reports=data.reports[job.scopeKey]??={};
      for(const [index,day] of job.days.entries()){
        try{
          let row;
          if(job.demoIssue&&index===1)fail('ADS_TIMEOUT',502);
          if(job.demoIssue&&index===3)row=null;
          else row=await ads.readReport(job.scope,day.date);
          if(row){
            reports[day.date]={...row,syncedAt:stamp()};
            day.state='success';
          }else day.state='missing';
        }catch(error){
          day.state='failed';
          day.error=ads.asError(error).error;
        }
        await save(data);
      }
      const count=job.days.filter(usable).length;
      job.state=count===job.days.length?'success':count?'partial':'failed';
      job.finishedAt=stamp();
      await save(data);
    }catch{
      // The last committed snapshot remains retryable after a failed disk write.
      storageFailed=job.scopeKey;
    }finally{active=null;busy=false}
  }
  async function start(action,body){
    if(busy)fail('ADS_REPORT_BUSY',409);
    busy=true;
    try{
      const {id,mode,start,end,retry,demoIssue}=body;
      const allowed=action==='report-retry'?['id','mode','retry']:['id','mode','start','end','demoIssue'];
      if(Object.keys(body).some(k=>!allowed.includes(k))||
        (demoIssue!==undefined&&(mode!=='demo'||typeof demoIssue!=='boolean')))fail('ADS_REPORT_REQUEST');
      const scope=await ads.reportTarget(id,mode),key=scopeKey(scope),data=await load();
      const prior=action==='report-retry'?data.jobs.find(job=>job.key===retry&&job.scopeKey===key):null;
      const defaults=rangeFor(clock());
      let dates;
      if(action==='report-retry'){
        if(!prior)fail('ADS_REPORT_NOT_FOUND',404);
        dates=prior.days.filter(day=>!usable(day)).map(day=>day.date);
        if(!dates.length)fail('ADS_REPORT_NOTHING_TO_RETRY',409);
      }else dates=datesFor(start??defaults.start,end??defaults.end,clock());
      for(const job of data.jobs)if(job.state==='running')job.state='interrupted';
      const job={key:randomUUID(),scopeKey:key,scope,state:'running',startedAt:stamp(),finishedAt:null,
        retryOf:prior?.key||null,demoIssue:!!demoIssue,days:dates.map(date=>({date,state:'queued'}))};
      data.jobs.unshift(job);
      active=job.key;
      await save(data);
      if(storageFailed===key)storageFailed=null;
      void run(data,job);
      return jobView(job)
    }catch(error){
      active=null;busy=false;
      if(error instanceof AdsError)throw error;
      fail('ADS_STORAGE_ERROR',503)
    }
  }
  return {status,start};
}
