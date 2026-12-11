// @ts-nocheck
/* 监控管理器覆盖补充：bootstrap/日志裁剪/独立备份会话/在线探测/断开重连。 */
'use strict';
const fs=require('fs'); const os=require('os'); const path=require('path'); const net=require('net'); const { EventEmitter }=require('events');
const H=require('./_harness'); const { ok, eq, waitFor, rmTmp }=H;
const { MonitorManager }=/** @type {any} */ (require('../../js/monitor.js'));
function fakeTimers(){const st=global.setTimeout,ct=global.clearTimeout;const list=[];let id=1;global.setTimeout=(fn,ms)=>{const t={id:id++,fn,ms,cleared:false};list.push(t);return t;};global.clearTimeout=(t)=>{if(t&&typeof t==='object')t.cleared=true;};return {list,last(){return list[list.length-1];},clear(){for(const t of list)t.cleared=true;list.length=0;},restore(){global.setTimeout=st;global.clearTimeout=ct;}};}
function makeMM(){const dir=fs.mkdtempSync(path.join(os.tmpdir(),'nt-mon-cov-'));const shell=/** @type {any} */ (new EventEmitter());shell.writes=[];shell.write=(sid,data)=>{shell.writes.push([sid,data]);};const mm=new MonitorManager(shell,dir,path.join(dir,'trust.json'),{deferHousekeeping:true});clearInterval(mm._logKeepTimer);return {mm,shell,dir};}
function mkJob(over){return Object.assign({key:'k1',deviceId:'d1',name:'D1',host:'10.0.0.1',port:22,state:'monitoring',sid:'sid1',enabled:true,stopping:false,fatal:false,gen:1,protocol:'ssh',readOnly:false,statusText:'监控中：10.0.0.1:22（SSH）',probeOk:null,probeFailSince:null,probeLatency:0,_cycleActive:false,backupRunning:false,_metricBusy:false,_probeBusy:false,metricTimer:null,backupTimer:null,probeTimer:null,httpTimer:null,loopTimer:null,metrics:{enabled:false,intervalSec:60,commands:[]},sysinfo:{enabled:false},backup:{enabled:false,mode:'shared',intervalSec:3600,commands:[]},commands:[],onConnect:[],probe:{enabled:false,type:'tcp',intervalSec:30},initDelayMs:100,cmdDelayMs:0,metricHist:[],httpHist:[],perfHist:[],ifHist:[],metricAlert:{disk:null,mem:null},lineBuf:''},over||{});}
module.exports=async function run(){
  console.log('== 监控管理器覆盖补充（bootstrap/备份/探测） ==');
  const {mm,shell,dir}=makeMM();
  // 1) _bootstrap：普通监控模式 + 空行探测 + 日志/状态 + 命令循环定时器
  { const f=fakeTimers(); const job=mkJob({commands:['show version']});
    try{ mm.jobs.set(job.key,job); mm._bySid.set(job.sid,job.key); mm._runCycle=()=>{}; mm._bootstrap(job);
      ok(job.state==='monitoring' && /监控中/.test(job.statusText),'bootstrap 进入监控态');
      ok(shell.writes.some(w=>w[0]===job.sid&&w[1]==='\r\n'),'bootstrap 发送空行探测');
      ok(!!job.loopTimer,'bootstrap 调度命令循环');
      if(job.loopTimer&&job.loopTimer.fn)job.loopTimer.fn();
    }finally{f.restore();}
  }
  // 2) _bootstrap：仅读取 + 备份分支；连接命令分支
  { const f=fakeTimers(); const job=mkJob({sid:'sid2',readOnly:true,commands:[],onConnect:[],backup:{enabled:true,mode:'own',intervalSec:600,commands:['show run']}});
    try{ mm._bootstrap(job); ok(!!job.backupTimer,'仅读取+备份模式调度备份'); }finally{f.restore();}
    const f2=fakeTimers(); const job2=mkJob({sid:'sid3',onConnect:['terminal length 0'],commands:['show clock']});
    try{ mm._runOnConnect=()=>{}; mm._bootstrap(job2); ok(!!job2.loopTimer&&job2.loopTimer.ms===job2.initDelayMs,'连接时命令先于周期循环'); if(job2.loopTimer&&job2.loopTimer.fn)job2.loopTimer.fn(); }finally{f2.restore();}
  }
  // 3) _pruneLogFiles：保留最新，活跃文件不删
  { const d=fs.mkdtempSync(path.join(os.tmpdir(),'nt-prune-')); try{ for(let i=0;i<5;i++){const p=path.join(d,'f'+i+'.log');fs.writeFileSync(p,'x');const t=new Date(Date.now()+i*1000);fs.utimesSync(p,t,t);} const active=path.join(d,'f0.log'); const job=mkJob({key:'act',logPath:active}); mm.jobs.set('act',job); mm._pruneLogFiles(d,2); const left=fs.readdirSync(d); ok(left.length<=3 && left.includes('f0.log'),'日志裁剪保留最新且不删活跃文件',left.join(',')); }finally{rmTmp(d);} }
  // 4) setIgnoreRules
  { mm.setIgnoreRules(()=>true); ok(typeof mm._ignoreRules==='function','setIgnoreRules 注入函数'); mm.setIgnoreRules(null); eq(mm._ignoreRules,null,'setIgnoreRules 清空'); }
  // 5) _runBackupOwn：连接失败
  { const job=mkJob({key:'bk1',backup:{enabled:true,mode:'own',intervalSec:600,commands:[]}}); let fin=null; mm._finishBackup=(j,g,r)=>{fin=r;}; shell.connect=()=>({ok:false,error:'connect refused'}); await mm._runBackupOwn(job,job.gen); ok(fin&&fin.ok===false&&/connect refused/.test(fin.error),'独立备份连接失败上报'); }
  // 6) _runBackupOwn：连接成功 + 指纹信任 + 命令执行完成
  { const job=mkJob({key:'bk2',backup:{enabled:true,mode:'own',intervalSec:600,commands:[]}}); let fin=null; mm._finishBackup=(j,g,r)=>{fin=r;}; shell.connect=()=>({ok:true,id:'bksid'}); mm._runBackupOwnCmds=async()=>{}; mm._saveTrust=()=>{}; shell.trustFingerprint=()=>{}; const p=mm._runBackupOwn(job,job.gen); shell.emit('status','bksid',{state:'fingerprint',host:job.host,fp:'SHA256:test',port:job.port}); shell.emit('status','bksid',{state:'connected'}); await p; ok(fin===null,'独立备份成功完成不报错'); ok(mm.trusted.get(job.host)==='SHA256:test','独立备份记住主机指纹'); }
  // 7) _runBackupOwn：连接错误状态
  { const job=mkJob({key:'bk3',backup:{enabled:true,mode:'own',intervalSec:600,commands:[]}}); let fin=null; mm._finishBackup=(j,g,r)=>{fin=r;}; shell.connect=()=>({ok:true,id:'bksid3'}); const p=mm._runBackupOwn(job,job.gen); shell.emit('status','bksid3',{state:'error',text:'auth failed'}); await p; ok(fin&&/auth failed/.test(fin.error),'独立备份错误状态上报'); }
  // 8) _probeOnce：TCP 在线/离线 + 重排
  { const srv=net.createServer(); await new Promise(r=>srv.listen(0,'127.0.0.1',()=>r(undefined))); const port=srv.address().port; const job=mkJob({key:'pr1',sid:'sidp',host:'127.0.0.1',port,probe:{enabled:true,type:'tcp',intervalSec:30}}); mm.jobs.set(job.key,job); const f=fakeTimers(); let ev=null; mm.once('probe',e=>{ev=e;}); try{ mm._probeOnce(job); await waitFor(()=>!!ev,5000); ok(ev&&ev.ok===true,'TCP 探测在线'); ok(!!job.probeTimer,'探测完成后重排'); }finally{f.restore();srv.close();} }
  { const job=mkJob({key:'pr2',sid:'sidp2',host:'127.0.0.1',port:1,probe:{enabled:true,type:'tcp',intervalSec:30}}); mm.jobs.set(job.key,job); const f=fakeTimers(); let ev=null; mm.once('probe',e=>{ev=e;}); try{ mm._probeOnce(job); await waitFor(()=>!!ev,5000); ok(ev&&ev.ok===false,'TCP 探测离线'); }finally{f.restore();} }
  // 9) _onEnd：断开后清会话并调度重连
  { const job=mkJob({key:'en1',sid:'side'}); mm.jobs.set(job.key,job); mm._bySid.set('side',job.key); let re=0; mm._scheduleReconnect=()=>{re++;}; mm._logLine=()=>{}; mm._bootstrap=mkJob; const f=fakeTimers(); try{ mm._onEnd('side','测试断开'); eq(job.sid,null,'断开后清空 sid'); ok(/准备重连/.test(job.statusText),'断开状态文案'); eq(re,1,'断开后调度重连'); }finally{f.restore();} }
  // 10) _finishBackup：失败结果与事件
  { const job=mkJob({key:'fb1'}); const ev=[]; mm.on('backup',e=>ev.push(e)); mm._logLine=()=>{}; mm._finishBackup=MonitorManager.prototype._finishBackup; mm._finishBackup(job,job.gen,{ok:false,error:'备份失败测试'}); ok(job._bkResult&&job._bkResult.error==='备份失败测试','备份失败写入 _bkResult'); ok(ev.length===1&&ev[0].ok===false&&ev[0].error==='备份失败测试','备份失败广播事件'); }
  rmTmp(dir);
};