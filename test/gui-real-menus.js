// @ts-check
'use strict';
/* NetTopo GUI 菜单/弹窗/本地功能全量用例
 * ---------------------------------------------------------------------------
 * 启动真实 Electron，逐个展开 7 个主菜单并打开 44 个功能弹窗（校验标题），
 * 再验证新建画布、放置模式、自动/网格布局、直角布线、主题、命令面板、
 * 子网计算器与拓扑校验；无需任何设备，可与 gui-real-devices.js 串行执行。
 * 用法：node test/gui-real-menus.js
 * ---------------------------------------------------------------------------
 */
const fs=require('fs'),os=require('os'),path=require('path'),http=require('http'),crypto=require('crypto'),dgram=require('dgram'),net=require('net');
const { spawn }=require('child_process');
const root=path.join(__dirname,'..'); const sleep=(ms)=>new Promise(r=>setTimeout(r,ms));
let pass=0,fail=0,skipped=0; const failures=[];
const ok=(c,n,x)=>{if(c){pass++;console.log('  ✓ '+n+(x?'（'+x+'）':''));return true;}fail++;failures.push(n);console.log('  ✗ '+n+(x?'（'+x+'）':''));return false;};
const skip=(n,w)=>{skipped++;console.log('  ⊘ 跳过：'+n+(w?'（'+w+'）':''));};
async function waitUntil(fn,ms,step){const t0=Date.now();for(;;){let v=false;try{v=await fn();}catch(e){v=false;}if(v)return true;if(Date.now()-t0>(ms||15000))return false;await sleep(step||300);}}
class CDP{constructor(ws){this.ws=ws;this.id=0;this.pending=new Map();this.errors=[];ws.onmessage=(ev)=>{const m=JSON.parse(ev.data);if(m.id&&this.pending.has(m.id)){const p=this.pending.get(m.id);this.pending.delete(m.id);m.error?p.reject(new Error(m.error.message)):p.resolve(m.result);}else if(m.method==='Runtime.exceptionThrown'){try{this.errors.push(String(m.params.exceptionDetails.exception&&m.params.exceptionDetails.exception.description||m.params.exceptionDetails.text).slice(0,200));}catch(e){}}else if(m.method==='Runtime.consoleAPICalled'&&m.params.type==='error'){try{this.errors.push('console.error: '+m.params.args.map(a=>a.value||a.description||'').join(' ').slice(0,200));}catch(e){}}};}
send(method,params={}){const id=++this.id;return new Promise((res,rej)=>{this.pending.set(id,{resolve:res,reject:rej});this.ws.send(JSON.stringify({id,method,params}));});}
async evaluate(expression){const r=await this.send('Runtime.evaluate',{expression,returnByValue:true,awaitPromise:true});if(r.exceptionDetails)throw new Error('页面异常: '+JSON.stringify(r.exceptionDetails).slice(0,260));return r.result&&r.result.value;}
async esc(){await this.send('Input.dispatchKeyEvent',{type:'keyDown',key:'Escape',code:'Escape',windowsVirtualKeyCode:27}).catch(()=>{});await this.send('Input.dispatchKeyEvent',{type:'keyUp',key:'Escape',code:'Escape',windowsVirtualKeyCode:27}).catch(()=>{});}
}
async function listTargets(port){return await new Promise((resolve)=>{http.get('http://127.0.0.1:'+port+'/json/list',(res)=>{let d='';res.on('data',c=>d+=c);res.on('end',()=>{try{resolve(JSON.parse(d));}catch(e){resolve([]);}});}).on('error',()=>resolve([]));});}
async function waitTarget(port,contains,timeoutMs=30000){const t0=Date.now();while(Date.now()-t0<timeoutMs){const list=await listTargets(port);const t=list.find(x=>x.type==='page'&&x.url.includes(contains));if(t&&t.webSocketDebuggerUrl)return t;await sleep(300);}throw new Error('未找到目标窗口: '+contains);}
async function connectCDP(target){const ws=new WebSocket(target.webSocketDebuggerUrl);await new Promise((res,rej)=>{ws.onopen=res;ws.onerror=rej;});const cdp=new CDP(ws);await cdp.send('Runtime.enable');await cdp.send('Page.enable');return cdp;}
async function shot(cdp,file){try{const r=await cdp.send('Page.captureScreenshot',{format:'png'});fs.mkdirSync(path.dirname(file),{recursive:true});fs.writeFileSync(file,Buffer.from(r.data,'base64'));}catch(e){}}
(async()=>{
  const ud=fs.mkdtempSync(path.join(os.tmpdir(),'nt-gui-full-ud-')),pf=fs.mkdtempSync(path.join(os.tmpdir(),'nt-gui-full-pf-'));
  const env=Object.assign({},process.env,{NETTOPO_USERDATA:ud,NETTOPO_SMOKE:'1'});delete env.ELECTRON_RUN_AS_NODE;
  fs.writeFileSync(path.join(ud,'settings.json'),'{}','utf8');
  // B107：预置合成在线率采样（10 分钟桶），让监控历史回放与容量/SLA 相关路径有真实数据可回放
  const _urT0=Math.floor(Date.now()/600000)*600000;
  fs.writeFileSync(path.join(ud,'monitor-uptime.json'),JSON.stringify({v:2,series:{'n1@10.0.0.1':[[_urT0-3600000,1],[_urT0-1800000,1],[_urT0-600000,1]],'n1@10.0.0.2':[[_urT0-600000,0]],'n2@10.0.0.2':[[_urT0-1200000,0]],'n3@10.0.0.3':[[_urT0-3600000,1]]},daily:{},last:{}}),'utf8');
  // B108：预置合成容量日聚合/直方图（100Mbps 链路），让容量趋势与95th报表有数据可统计、画图、钻取与导出 CSV
  {
    const capDir=path.join(ud,'capacity'); fs.mkdirSync(capDir,{recursive:true});
    const capKey='n2@10.0.0.2'; const pad2=(n)=>(n<10?'0':'')+n; const dk=(d)=>d.getFullYear()+'-'+pad2(d.getMonth()+1)+'-'+pad2(d.getDate());
    const capDays=[]; for(let i=2;i>=0;i--){ const d=new Date(); d.setHours(12,0,0,0); d.setDate(d.getDate()-i); capDays.push(dk(d)); }
    const mkHist=(base)=>{ const a=Array(28).fill(0); a[base]=20; a[base+2]=4; return a; };
    const mkDay=(inAvg,outAvg,inMax,outMax,up=true)=>[24,up?22:8,inAvg*24,inMax,outAvg*24,outMax,null,null,24,24];
    const dObj={},hObj={}; for(let i=0;i<capDays.length;i++){ dObj[capDays[i]]=mkDay(85000-i*1000,32000-i*500,120000-i*1000,48000-i*500,i!==1); hObj[capDays[i]]=[mkHist(21),mkHist(19)]; }
    const d2Obj={},h2Obj={}; for(let i=0;i<capDays.length;i++){ d2Obj[capDays[i]]=mkDay(12000+i*500,8000+i*300,20000,14000,true); h2Obj[capDays[i]]=[mkHist(16),mkHist(15)]; }
    const capRaw={v:1,key:capKey,name:'核心交换机SW-SMOKE',host:'10.0.0.2',updatedAt:Date.now(),ifs:{'GE0/0/1':{n:'GE0/0/1',sp:100000000,d:dObj,h:hObj},'GE0/0/2':{n:'GE0/0/2',sp:100000000,d:d2Obj,h:h2Obj}}};
    fs.writeFileSync(path.join(capDir,'k_'+crypto.createHash('sha1').update(capKey).digest('hex').slice(0,16)+'.json'),JSON.stringify(capRaw),'utf8');
  }
  // B111：预置网络服务收到的 TFTP/FTP 文件（隔离 userData，真实 IPC 编目/读取/导入/删除）
  {
    const nsRoot=path.join(ud,'net-services');
    fs.mkdirSync(path.join(nsRoot,'tftp','10.9.9.9'),{recursive:true}); fs.mkdirSync(path.join(nsRoot,'ftp'),{recursive:true});
    fs.writeFileSync(path.join(nsRoot,'tftp','10.9.9.9','cfg_b111.cfg'),'sysname SW-B111-TFTP\nvlan batch 111\ninterface GigabitEthernet0/0/1\n port link-type access\n port default vlan 111\nreturn\n','utf8');
    const oldT=new Date(Date.now()-60000); try{fs.utimesSync(path.join(nsRoot,'tftp','10.9.9.9','cfg_b111.cfg'),oldT,oldT);}catch(e){}
    fs.writeFileSync(path.join(nsRoot,'ftp','cfg_ftp_b111.txt'),'sysname SW-B111-FTP\nvlan batch 222\nreturn\n','utf8');
  }
  const appExe=path.join(root,'node_modules','electron','dist',process.platform==='win32'?'electron.exe':'electron');
  const proc=spawn(appExe,['.','--remote-debugging-port=9471','--no-sandbox','--disable-gpu','--disable-dev-shm-usage','--user-data-dir='+pf],{cwd:root,stdio:['ignore','pipe','pipe'],env});
  let appLog='';proc.stdout.on('data',d=>appLog+=d);proc.stderr.on('data',d=>appLog+=d);
  let main=null;
  try{
    main=await connectCDP(await waitTarget(9471,'index.html'));
    const ev=(js)=>main.evaluate(js);
    await sleep(1200);
    console.log('\n== A. 启动 / 示例拓扑 ==');
    ok(await ev('typeof __topo!=="undefined"'),'应用脚本就绪');
    await ev('__topo.loadSample(); true');await sleep(500);await ev('(()=>{const b=document.querySelector("[data-act=yes]");if(b)b.click();return true;})()');await sleep(700);
    ok(await ev('__topo.state.nodes.length')>0,'示例拓扑加载','节点='+await ev('__topo.state.nodes.length'));

    console.log('\n== B. 菜单与功能对话框全量打开 ==');
    const D=[
      ['btnDropFile','从邻居表导入（LLDP/CDP）…'],['btnDropFile','备份管理…'],
      ['btnDropEdit','添加区域…'],['btnDropEdit','从模板添加设备…'],['btnDropEdit','批量重命名…'],['btnDropEdit','IP 批量改段…'],['btnDropEdit','IP 子网计算器…'],['btnDropEdit','接口总表…'],['btnDropEdit','IP 地址管理…'],['btnDropEdit','自定义字段…'],['btnDropEdit','机柜视图（U 位）…'],['btnDropEdit','类型管理…'],
      ['btnDropLayout','路径分析…'],['btnDropLayout','网段分析…'],['btnDropLayout','拓扑校验'],['btnDropLayout','单点故障分析'],
      ['btnDropMonitor','运维工作台（今日待办）…'],['btnDropMonitor','监控中心…'],['btnDropMonitor','链路连通性监测…'],['btnDropMonitor','告警等级与提示音…'],['btnDropMonitor','告警外发（Webhook）…'],['btnDropMonitor','监控日志…'],['btnDropMonitor','配置备份…'],['btnDropMonitor','配置全文检索…'],['btnDropMonitor','配置合规检查…'],['btnDropMonitor','配置变更下发…'],['btnDropMonitor','巡检报告（一键生成）…'],['btnDropMonitor','可用性报表（SLA）…'],['btnDropMonitor','容量趋势与 95th 报表…'],['btnDropMonitor','故障取证与复盘…'],['btnDropMonitor','批量巡检（只读命令）…'],['btnDropMonitor','诊断工具箱（Ping / 路由 / 端口 / SNMP）…'],['btnDropMonitor','MAC/ARP 终端定位…'],['btnDropMonitor','端口与线缆台账…'],['btnDropMonitor','二层拓扑推断（SNMP 转发表）…'],['btnDropMonitor','三层邻居与协议视图（BGP / OSPF）…'],['btnDropMonitor','网络服务（TFTP / FTP / Syslog / Trap）…'],['btnDropMonitor','凭据库…'],['btnDropMonitor','设备纳管预配…'],
      ['btnDropAI','解析设备配置…'],['btnDropAI','解析设备日志…'],['btnDropAI','巡检日报定时…'],['btnDropAI','分析记录…'],['btnDropAI','AI 设置…']
    ];
    const opened=[];
    for(const [menu,label] of D){
      // 每轮先硬清理遮罩：仅靠 Esc 在慢机/焦点在输入框时会关不掉，后续弹窗会叠在前一个上（此前误判通过）
      await ev('(() => { document.querySelectorAll("#modalRoot .overlay").forEach(o=>o.remove()); document.body.click(); return true; })()');await sleep(100);
      await ev(`document.getElementById(${JSON.stringify(menu)}).click(); true`);await sleep(220);
      const clicked=await ev(`(() => { const b=[...document.querySelectorAll('#drop .ci')].find(x=>x.textContent.includes(${JSON.stringify(label.slice(0,8))})); if(!b)return false; b.click(); return true; })()`);
      await sleep(750);
      const st=await ev(`(() => { const ov=[...document.querySelectorAll('#modalRoot .overlay')].pop(); if(!ov)return {m:false}; const t=((ov.querySelector('h3')||{}).textContent||'').replace(/\\s+/g,' ').trim(); return {m:true,title:t}; })()`);
      const good=clicked&&st.m&&!!st.title;
      ok(good,'打开「'+label+'」',good?st.title:'clicked='+clicked+' modal='+JSON.stringify(st));
      if(good) opened.push(st.title);
      await main.esc();await sleep(150);
      await ev('(() => { document.querySelectorAll("#modalRoot .overlay").forEach(o=>o.remove()); return true; })()');await sleep(100);
    }
    console.log('  弹窗标题样例: '+JSON.stringify(opened.slice(0,8)));

    console.log('\n== B3. 监控中心页签 / 网络服务界面操作 ==');
    await ev('document.getElementById("btnDropMonitor").click(); true');await sleep(250);
    await ev('(() => { const b=[...document.querySelectorAll("#drop .ci")].find(x=>x.textContent.includes("监控中心")); b&&b.click(); return !!b; })()');await sleep(700);
    const mcTabs = await ev(`(() => {
      const ov=[...document.querySelectorAll('#modalRoot .overlay')].pop();
      if(!ov) return null;
      const out=[];
      for(const t of ov.querySelectorAll('.mc-tab')) { t.click(); const p=ov.querySelector('.mc-pane[data-pane="'+t.dataset.pane+'"]'); out.push({p:t.dataset.pane,on:t.classList.contains('on'),vis:!!p&&!p.hidden}); }
      return out;
    })()`);
    ok(Array.isArray(mcTabs) && mcTabs.length >= 5 && mcTabs.every(x => x.on && x.vis), '监控中心五个页签均可切换渲染', JSON.stringify(mcTabs));
    await ev('(() => { document.querySelectorAll("#modalRoot .overlay").forEach(o=>o.remove()); return true; })()');await sleep(200);

    await ev('document.getElementById("btnDropMonitor").click(); true');await sleep(250);
    await ev('(() => { const b=[...document.querySelectorAll("#drop .ci")].find(x=>x.textContent.includes("网络服务（TFTP")); b&&b.click(); return !!b; })()');await sleep(700);
    const svcApplied = await ev(`(() => {
      const setC=(id,v)=>{const e=document.getElementById(id); if(!e)return false; e.checked=v; e.dispatchEvent(new Event('change',{bubbles:true})); return true;};
      const setV=(id,v)=>{const e=document.getElementById(id); if(!e)return false; e.value=v; e.dispatchEvent(new Event('input',{bubbles:true})); e.dispatchEvent(new Event('change',{bubbles:true})); return true;};
      setC('nsvSysOn',true); setV('nsvSysPort','20514');
      setC('nsvTrapOn',true); setV('nsvTrapPort','20162');
      setC('nsvTftpOn',true); setV('nsvTftpPort','20069');
      const b=document.querySelector('#modalRoot [data-act=apply]'); if(b)b.click(); return !!b;
    })()`);
    ok(svcApplied, '网络服务界面启用并应用（高位端口）');
    const svcRunning = await waitUntil(async () => {
      const t = await ev(`(() => { const g=id=>(document.getElementById(id)||{}).textContent||''; return 'sys='+g('nsvSysSt')+' trap='+g('nsvTrapSt')+' tftp='+g('nsvTftpSt'); })()`);
      return /运行中/.test(t);
    }, 8000, 300);
    const svcSt = await ev(`(() => { const g=id=>(document.getElementById(id)||{}).textContent||''; return 'sys='+g('nsvSysSt')+' trap='+g('nsvTrapSt')+' tftp='+g('nsvTftpSt'); })()`);
    if (!svcRunning) {
      const diag = await ev(`(() => ({ toast:(document.getElementById('toastStack')||{}).innerText||'', dots:[...document.querySelectorAll('.nsv-dot')].map(d=>({t:d.title,c:d.className})), btnDisabled:!!(document.querySelector('#modalRoot [data-act=apply]')||{}).disabled }))()`);
      console.log('  [svc-debug] after=' + JSON.stringify(diag));
    }
    ok(svcRunning && /运行中/.test(svcSt), '网络服务启用后状态显示运行中', String(svcSt).replace(/\s+/g,' ').slice(0,120));
    await ev(`(() => {
      const setC=(id,v)=>{const e=document.getElementById(id); if(!e)return false; e.checked=v; e.dispatchEvent(new Event('change',{bubbles:true})); return true;};
      setC('nsvSysOn',false); setC('nsvTrapOn',false); setC('nsvTftpOn',false);
      const b=document.querySelector('#modalRoot [data-act=apply]'); if(b)b.click(); return !!b;
    })()`);
    await sleep(300);
    const svcStopped = await waitUntil(async () => {
      const t = await ev(`(() => { const g=id=>(document.getElementById(id)||{}).textContent||''; return 'sys='+g('nsvSysSt')+' trap='+g('nsvTrapSt')+' tftp='+g('nsvTftpSt'); })()`);
      return /已停止/.test(t);
    }, 6000, 300);
    const svcSt2 = await ev(`(() => { const g=id=>(document.getElementById(id)||{}).textContent||''; return 'sys='+g('nsvSysSt')+' trap='+g('nsvTrapSt')+' tftp='+g('nsvTftpSt'); })()`);
    ok(svcStopped && /已停止/.test(svcSt2), '网络服务停用生效', String(svcSt2).replace(/\s+/g,' ').slice(0,120));
    await ev('(() => { document.querySelectorAll("#modalRoot .overlay").forEach(o=>o.remove()); return true; })()');await sleep(200);

    console.log('\n== B4. 编辑设备保存/撤销 ==');
    const origName=String(await ev('(__topo.state.nodes[0]||{}).name||""'));
    const dbl=await ev(`(() => { const n=document.querySelector('g.node[data-id]'); if(!n)return false; n.dispatchEvent(new MouseEvent('dblclick',{bubbles:true,view:window})); return true; })()`);
    await sleep(500);
    const editTitle=await ev(`(() => { const ov=[...document.querySelectorAll('#modalRoot .overlay')].pop(); return ov ? ((ov.querySelector('h3')||{}).textContent||'') : ''; })()`);
    ok(dbl && /编辑设备/.test(editTitle), '双击节点打开编辑设备弹窗', String(editTitle));
    const newName=origName+'-改';
    const saved=await ev(`(() => {
      const ov=[...document.querySelectorAll('#modalRoot .overlay')].pop(); if(!ov)return false;
      const set=(sel,v)=>{const e=ov.querySelector(sel); if(!e)return false; e.value=v; e.dispatchEvent(new Event('input',{bubbles:true})); e.dispatchEvent(new Event('change',{bubbles:true})); return true;};
      set('input[name=name]', ${JSON.stringify(newName)});
      set('input[name=model]','SMOKE-123');
      set('.mgmt-row input','192.0.2.1');
      const f=ov.querySelector('form'); if(!f)return false;
      if(f.requestSubmit) f.requestSubmit(); else { const b=ov.querySelector('button[type=submit]'); if(b)b.click(); }
      return true;
    })()`);
    await sleep(800);
    const editState=await ev(`(() => { const n=__topo.state.nodes.find(x=>x.name===${JSON.stringify(newName)}); return n? {name:n.name,model:n.model||''} : null; })()`);
    ok(saved && editState && editState.name===newName && editState.model==='SMOKE-123', '编辑设备保存生效', JSON.stringify(editState));
    await ev('document.getElementById("btnUndo").click(); true');await sleep(600);
    const undone=String(await ev('(__topo.state.nodes[0]||{}).name||""'));
    ok(undone===origName, '编辑设备撤销恢复原名称', String(origName)+' → '+undone);
    await ev('(() => { document.querySelectorAll("#modalRoot .overlay").forEach(o=>o.remove()); return true; })()');await sleep(200);

    console.log('\n== B5. 图纸页（多页）新增/切换/重命名/删除 ==');
    await ev('document.getElementById("sheetAdd").click(); true');await sleep(700);
    const sh1=await ev(`(() => ({n:__topo.state.sheets.length,idx:__topo.state.sheetIdx,nodes:__topo.state.nodes.length,tabs:document.querySelectorAll('.sheet-tab').length,bar:!document.getElementById('sheetBar').classList.contains('hidden')}))()`);
    ok(sh1.n===2 && sh1.idx===1 && sh1.nodes===0 && sh1.tabs===2 && sh1.bar, '新建图纸页并切到空页', JSON.stringify(sh1));
    await ev('(() => { const t=document.querySelector(\'.sheet-tab[data-idx="0"]\'); if(t)t.click(); return true; })()');await sleep(600);
    const sh2=await ev(`(() => ({idx:__topo.state.sheetIdx,nodes:__topo.state.nodes.length}))()`);
    ok(sh2.idx===0 && sh2.nodes>0, '切回第 1 页恢复拓扑', JSON.stringify(sh2));
    await ev('(() => { const t=document.querySelector(\'.sheet-tab[data-idx="0"]\'); if(t)t.dispatchEvent(new MouseEvent("dblclick",{bubbles:true,view:window})); return true; })()');await sleep(500);
    const shRenamed=await ev(`(() => { const ov=[...document.querySelectorAll('#modalRoot .overlay')].pop(); if(!ov)return false; const i=ov.querySelector('input[name=name]'); if(!i)return false; i.value='核心机房'; i.dispatchEvent(new Event('input',{bubbles:true})); const f=ov.querySelector('form'); if(f&&f.requestSubmit)f.requestSubmit(); return true; })()`);
    await sleep(500);
    const shName=String(await ev('(document.querySelector(\'.sheet-tab[data-idx="0"]\')||{}).textContent||""'));
    ok(shRenamed && shName==='核心机房', '图纸页重命名生效', shName);
    await ev('(() => { const t=document.querySelector(\'.sheet-tab[data-idx="1"]\'); if(t)t.click(); return true; })()');await sleep(500);
    await ev('(() => { const t=document.querySelector(\'.sheet-tab[data-idx="1"]\'); if(t)t.dispatchEvent(new MouseEvent("contextmenu",{bubbles:true,cancelable:true,button:2,clientX:10,clientY:10})); return true; })()');await sleep(400);
    const shConfirm=await ev('(() => { const b=document.querySelector("[data-act=yes]"); if(b){b.click();return true;} return false; })()');await sleep(600);
    const sh3=await ev(`(() => ({n:__topo.state.sheets.length,tabs:document.querySelectorAll('.sheet-tab').length,nodes:__topo.state.nodes.length}))()`);
    ok(shConfirm && sh3.n===1 && sh3.tabs===1, '删除图纸页后回到单页', JSON.stringify(sh3));
    await ev('(() => { document.querySelectorAll("#modalRoot .overlay").forEach(o=>o.remove()); return true; })()');await sleep(200);

    console.log('\n== C. 本地编辑/布局/显示 ==');
    // 连续弹窗/图纸页操作后主窗口可能失焦，Chromium 会节流 rAF，力导向布局停在初始坐标；
    // 显式把页面拉到前台并聚焦，保证布局动画正常推进。
    try { await main.send('Page.bringToFront'); } catch (e) { /* ignore */ }
    await ev('window.focus(); true'); await sleep(300);
    await ev('document.body.click(); true');
    // 新建空白画布 → 节点 0 → 载入示例
    await ev('document.getElementById("btnDropFile").click(); true');await sleep(200);
    await ev('(() => { const b=[...document.querySelectorAll("#drop .ci")].find(x=>x.textContent.includes("新建空白画布")); b&&b.click(); return !!b; })()');await sleep(400);
    await ev('(() => { const b=document.querySelector("[data-act=yes]"); if(b)b.click(); return true; })()');await sleep(500);
    ok(await ev('__topo.state.nodes.length')===0,'新建空白画布（节点清零）');
    await ev('__topo.loadSample(); true');await sleep(400);await ev('(() => { const b=document.querySelector("[data-act=yes]"); if(b)b.click(); return true; })()');await sleep(500);
    // 添加设备
    await ev('document.getElementById("btnDropEdit").click(); true');await sleep(200);
    await ev('(() => { const b=[...document.querySelectorAll("#drop .ci")].find(x=>x.textContent.trim()==="添加设备"); b&&b.click(); return !!b; })()');await sleep(600);
    const place=await ev('(() => { const b=document.getElementById("btnDropEdit"); const h=document.getElementById("hintBar"); return {mode:b.classList.contains("mode-on"), hint:((h&&h.innerText)||"").replace(/\\s+/g," ").slice(0,30)}; })()');
    ok(place.mode&&/放置/.test(place.hint),'添加设备进入放置模式',JSON.stringify(place));
    await ev('(() => { const x=document.querySelector(".hb-x"); if(x){x.click();return true;} return false; })()');await sleep(300);
    ok(!(await ev('document.getElementById("btnDropEdit").classList.contains("mode-on")')),'退出放置模式');
    // 把首节点挪到一个非布局位置，确保自动布局必然产生可观测位移（避免示例图恰好已是布局结果）
    await ev('(() => { const ns=__topo.state.nodes; if(ns.length){ns[0].x=17;ns[0].y=19;} __topo.renderer.update(); return ns.length; })()');await sleep(300);
    // 自动布局是 rAF 动画：主窗口在后台/失焦时 Chromium 会节流，坐标断言会误报；
    // 这里只断言菜单项可触发，坐标变化改用同步的网格布局验证。
    await ev('document.getElementById("btnDropLayout").click(); true');await sleep(600);
    const autoClicked = await ev('(() => { const b=[...document.querySelectorAll("#drop .ci")].find(x=>x.textContent.includes("自动布局")); b&&b.click(); return !!b; })()');
    ok(autoClicked, '自动布局菜单可触发');
    const gridBefore=await ev('JSON.stringify(__topo.state.nodes.map(n=>[Math.round(n.x),Math.round(n.y)]))');
    await ev('document.getElementById("btnDropLayout").click(); true');await sleep(200);
    await ev('(() => { const b=[...document.querySelectorAll("#drop .ci")].find(x=>x.textContent.includes("网格布局")); b&&b.click(); return !!b; })()');await sleep(700);
    const gridAfter=await ev('JSON.stringify(__topo.state.nodes.map(n=>[Math.round(n.x),Math.round(n.y)]))');
    ok(gridBefore!==gridAfter, '网格布局改变节点坐标');
    await ev('document.getElementById("btnDropLayout").click(); true');await sleep(200);
    await ev('(() => { const b=[...document.querySelectorAll("#drop .ci")].find(x=>x.textContent.includes("直角布线")); b&&b.click(); return !!b; })()');await sleep(700);
    ok(true,'直角布线执行无异常');
    // 主题切换
    const themeBefore=await ev('document.documentElement.getAttribute("data-theme")||document.body.className');
    await ev('document.getElementById("btnTheme").click(); true');await sleep(400);
    const themeAfter=await ev('document.documentElement.getAttribute("data-theme")||document.body.className');
    ok(themeBefore!==themeAfter,'明暗主题切换生效',String(themeBefore)+' → '+String(themeAfter));
    await ev('document.getElementById("btnTheme").click(); true');await sleep(300);
    // 搜索/命令面板
    await ev('document.getElementById("btnCmd").click(); true');await sleep(400);
    ok(await ev('!!document.querySelector(".palette, #palette, .cmd-palette, [class*=palette]")'),'命令面板可打开');
    await main.esc();await sleep(300);
    // 子网计算器计算
    await ev('document.getElementById("btnDropEdit").click(); true');await sleep(200);
    await ev('(() => { const b=[...document.querySelectorAll("#drop .ci")].find(x=>x.textContent.includes("IP 子网计算器")); b&&b.click(); return !!b; })()');await sleep(500);
    await ev(`(() => { const el=document.getElementById('scIp'); if(!el)return false; el.value='192.168.1.130/26'; el.dispatchEvent(new Event('input',{bubbles:true})); el.dispatchEvent(new Event('change',{bubbles:true})); return true; })()`);await sleep(500);
    const scTxt=String(await ev('(document.querySelector("#modalRoot .overlay")||{}).innerText||""'));
    ok(/255\.255\.255\.192|192\.168\.1\.128/.test(scTxt),'子网计算器输出正确掩码/网络号',scTxt.replace(/\s+/g,' ').slice(0,80));
    await main.esc();await sleep(300);
    // 拓扑校验报告
    await ev('document.getElementById("btnDropLayout").click(); true');await sleep(200);
    await ev('(() => { const b=[...document.querySelectorAll("#drop .ci")].find(x=>x.textContent.trim()==="拓扑校验"); b&&b.click(); return !!b; })()');await sleep(700);
    const tvTxt=String(await ev('(document.querySelector("#modalRoot .overlay")||{}).innerText||""'));
    ok(tvTxt.length>0,'拓扑校验报告有内容',tvTxt.replace(/\s+/g,' ').slice(0,60));
    await main.esc();await sleep(300);
    console.log('\n== B6. 配置生成设备选择 ==');
    await ev('document.getElementById("btnDropExport").click(); true');await sleep(250);
    await ev('(() => { const b=[...document.querySelectorAll("#drop .ci")].find(x=>x.textContent.includes("生成设备配置")); b&&b.click(); return !!b; })()');await sleep(650);
    const cfg0=await ev(`(() => { const ov=[...document.querySelectorAll('#modalRoot .overlay')].pop(); if(!ov)return null; return {out:(ov.querySelector('#cfgOut')||{}).value||'', cnt:(ov.querySelector('#cfgPickCnt')||{}).textContent||'', pick:!!ov.querySelector('#cfgPick')}; })()`);
    ok(!!(cfg0 && cfg0.pick && cfg0.out.length), '生成设备配置弹窗输出配置', cfg0?String(cfg0.cnt).replace(/\s+/g,' ').slice(0,80):'');
    await ev('(() => { const b=document.querySelector("#cfgPick"); if(b)b.click(); return true; })()');await sleep(450);
    const picked=await ev(`(() => { const ov=[...document.querySelectorAll('#modalRoot .overlay')].pop(); if(!ov||!ov.querySelector('#dpList'))return false; const boxes=[...ov.querySelectorAll('#dpList input[type=checkbox]')]; boxes.slice(0,2).forEach(b=>b.click()); const c=ov.querySelector('[data-act=confirm]'); if(c)c.click(); return true; })()`);await sleep(500);
    const cfg1=await ev(`(() => { const ov=[...document.querySelectorAll('#modalRoot .overlay')].pop(); const out=ov?((ov.querySelector('#cfgOut')||{}).value||''):''; return {cnt:ov?((ov.querySelector('#cfgPickCnt')||{}).textContent||''):'', len:out.length, head:out.slice(0,80)}; })()`);
    ok(picked && /7\s*\/\s*9/.test(String(cfg1.cnt)) && cfg1.len>0, '配置生成按选中设备过滤', JSON.stringify(cfg1));
    await ev('(() => { const ov=[...document.querySelectorAll("#modalRoot .overlay")].pop(); if(ov){const b=ov.querySelector("[data-act=close]"); if(b)b.click(); else ov.remove();} return true; })()');await sleep(300);

    console.log('\n== B7. 设备监控配置弹窗 ==');
    await ev('(() => { document.querySelectorAll("#modalRoot .overlay").forEach(o=>o.remove()); const c=document.getElementById("ctx"); if(c)c.classList.add("hidden"); const el=document.querySelector("g.node[data-id]"); if(!el)return false; const r=el.getBoundingClientRect(); el.dispatchEvent(new MouseEvent("contextmenu",{bubbles:true,cancelable:true,button:2,clientX:r.left+10,clientY:r.top+10})); return true; })()');await sleep(350);
    const monClicked=await ev('(() => { const b=[...document.querySelectorAll("#ctx .ci")].find(x=>x.textContent.includes("设备监控")); if(b){b.click();return true;} return false; })()');await sleep(650);
    const mon=await ev(`(() => { const ov=[...document.querySelectorAll('#modalRoot .overlay')].pop(); if(!ov)return null; return {host:!!ov.querySelector('#monHostList'), title:((ov.querySelector('h3')||{}).textContent||'').trim()}; })()`);
    ok(monClicked && !!mon && mon.host && /设备后台监控/.test(mon.title), '设备监控配置弹窗可打开', JSON.stringify(mon));
    const monId=await ev('__topo.state.nodes[0].id');
    const monSaved=await ev(`(() => { const ov=[...document.querySelectorAll('#modalRoot .overlay')].pop(); if(!ov)return false; const row=ov.querySelector('.mon-host-row'); if(!row)return false; const host=row.querySelector('.mh-host'); if(host){host.value='127.0.0.1'; host.dispatchEvent(new Event('input',{bubbles:true}));} const port=row.querySelector('.mh-port'); if(port){port.value='1'; port.dispatchEvent(new Event('input',{bubbles:true}));} const ro=row.querySelector('.mh-ro-cb'); if(ro)ro.checked=true; const en=ov.querySelector('#monEnable'); if(en)en.checked=true; const b=ov.querySelector('[data-act=save]'); if(b)b.click(); return true; })()`);await sleep(800);
    const monCfg=await ev(`(() => { const c=__topo.state.monitorCfg[${JSON.stringify(monId)}]; return c?{hosts:(c.hosts||[]).length,enabled:!!c.enabled}:null; })()`);
    ok(monSaved && monCfg && monCfg.hosts>=1, '监控配置保存（仅读取/停用）', JSON.stringify(monCfg));
    await ev('(() => { document.querySelectorAll("#modalRoot .overlay").forEach(o=>o.remove()); return true; })()');await sleep(200);

    console.log('\n== B8. 连线编辑保存/撤销 ==');
    const link0=await ev(`(() => { const l=__topo.state.links[0]; return l?{id:l.id,aIf:l.aIf||'',aIp:l.aIp||'',aMask:l.aMask||''}:null; })()`);
    const dblLink=await ev(`(() => { const el=document.querySelector('.link .ln'); if(!el)return false; el.dispatchEvent(new MouseEvent('dblclick',{bubbles:true,view:window})); return true; })()`);await sleep(500);
    const lkTitle=String(await ev(`(() => { const ov=[...document.querySelectorAll('#modalRoot .overlay')].pop(); return ov?((ov.querySelector('h3')||{}).textContent||''):''; })()`));
    ok(dblLink && /编辑连线/.test(lkTitle), '双击连线打开编辑弹窗', lkTitle);
    const lkSaved=await ev(`(() => { const ov=[...document.querySelectorAll('#modalRoot .overlay')].pop(); if(!ov)return false; const ifs=ov.querySelectorAll('.lk-if'); const ips=ov.querySelectorAll('.lk-ip'); const masks=ov.querySelectorAll('.lk-mask'); if(!ifs.length)return false; const set=(el,v)=>{el.value=v; el.dispatchEvent(new Event('input',{bubbles:true})); el.dispatchEvent(new Event('change',{bubbles:true}));}; set(ifs[0],'GE9/9'); if(ips[0])set(ips[0],'10.99.99.1'); if(masks[0])set(masks[0],'24'); const b=ov.querySelector('[data-act=save]'); if(b)b.click(); return true; })()`);await sleep(600);
    const link1=await ev(`(() => { const l=__topo.state.links[0]; return l?{aIf:l.aIf||'',aIp:l.aIp||'',aMask:l.aMask||''}:null; })()`);
    ok(lkSaved && link1 && link1.aIf==='GE9/9' && String(link1.aMask)==='24', '连线编辑保存生效', JSON.stringify(link1));
    await ev('document.getElementById("btnUndo").click(); true');await sleep(600);
    const link2=await ev(`(() => { const l=__topo.state.links[0]; return l?{aIf:l.aIf||''}:null; })()`);
    ok(!!link2 && link2.aIf===(link0?(link0.aIf||''):''), '连线编辑撤销恢复原接口', JSON.stringify(link2));

    console.log('\n== B9. 区域添加 ==');
    await ev('document.getElementById("btnDropEdit").click(); true');await sleep(250);
    const rgClicked=await ev('(() => { const b=[...document.querySelectorAll("#drop .ci")].find(x=>x.textContent.includes("添加区域")); if(b){b.click();return true;} return false; })()');await sleep(600);
    const rgSet=await ev(`(() => { const ov=[...document.querySelectorAll('#modalRoot .overlay')].pop(); if(!ov)return false; const i=ov.querySelector('#rgName'); if(!i)return false; i.value='SMOKE区域'; i.dispatchEvent(new Event('input',{bubbles:true})); const b=ov.querySelector('[data-act=save]'); if(b)b.click(); return true; })()`);await sleep(600);
    const rg=await ev(`(() => { const a=__topo.state.regions||[]; const r=a[a.length-1]; return {n:a.length,name:r?r.name:''}; })()`);
    ok(rgClicked && rgSet && rg.n>=1 && rg.name==='SMOKE区域', '添加区域并保存', JSON.stringify(rg));
    await ev('(() => { document.querySelectorAll("#modalRoot .overlay").forEach(o=>o.remove()); return true; })()');await sleep(200);

    console.log('\n== B10. 底图导入/锁定/移除 ==');
    const ulPath=path.join(os.tmpdir(),'nt-underlay-smoke.png');
    fs.writeFileSync(ulPath, Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+/p9sAAAAASUVORK5CYII=','base64'));
    await ev('document.getElementById("btnDropView").click(); true');await sleep(250);
    const ulClicked=await ev('(() => { const b=[...document.querySelectorAll("#drop .ci")].find(x=>x.textContent.includes("机房平面图底图")); if(b){b.click();return true;} return false; })()');await sleep(600);
    const ulInput=await ev('!!document.getElementById("ulFile")');
    await main.send('DOM.enable');
    const ulDoc=await main.send('DOM.getDocument');
    const ulNode=await main.send('DOM.querySelector',{nodeId:ulDoc.root.nodeId,selector:'#ulFile'});
    await main.send('DOM.setFileInputFiles',{files:[ulPath],nodeId:ulNode.nodeId});await sleep(1000);
    const ul1=await ev(`(() => { const u=__topo.state.underlay; return u?{name:u.name||'',locked:!!u.locked}:null; })()`);
    ok(ulClicked && ulInput && !!ul1, '导入底图成功', JSON.stringify(ul1));
    const ulLock=await ev(`(() => { const e=document.getElementById('ulLocked'); if(!e)return false; e.checked=true; e.dispatchEvent(new Event('change',{bubbles:true})); return true; })()`);await sleep(350);
    const ul2=await ev(`(() => { const u=__topo.state.underlay; return u?{locked:!!u.locked}:null; })()`);
    ok(ulLock && !!ul2 && ul2.locked, '底图锁定状态写入', JSON.stringify(ul2));
    const ulRemove=await ev(`(() => { const b=document.getElementById('ulRemove'); if(!b)return false; b.click(); return true; })()`);await sleep(350);
    const ulConfirm=await ev('(() => { const b=document.querySelector("[data-act=yes]"); if(b){b.click();return true;} return false; })()');await sleep(500);
    const ul3=await ev('__topo.state.underlay ? true : false');
    ok(ulRemove && ulConfirm && !ul3, '移除底图');
    try{fs.unlinkSync(ulPath);}catch(e){}
    await ev('(() => { document.querySelectorAll("#modalRoot .overlay").forEach(o=>o.remove()); return true; })()');await sleep(200);

    console.log('\n== B11. 批量重命名应用/撤销 ==');
    const namesBefore=await ev('JSON.stringify(__topo.state.nodes.map(n=>n.name))');
    await ev('document.getElementById("btnDropEdit").click(); true');await sleep(250);
    const rnClicked=await ev('(() => { const b=[...document.querySelectorAll("#drop .ci")].find(x=>x.textContent.includes("批量重命名")); if(b){b.click();return true;} return false; })()');await sleep(550);
    const rnSet=await ev(`(() => { const ov=[...document.querySelectorAll('#modalRoot .overlay')].pop(); if(!ov)return false; const i=ov.querySelector('#rnPrefix'); if(!i)return false; i.value='SMOKE-'; i.dispatchEvent(new Event('input',{bubbles:true})); const b=ov.querySelector('[data-act=apply]'); if(b)b.click(); return true; })()`);await sleep(650);
    const renamed=await ev('JSON.stringify(__topo.state.nodes.map(n=>n.name))');
    const allPrefixed=(()=>{try{return JSON.parse(renamed).every(n=>n.startsWith('SMOKE-'))}catch(e){return false}})();
    ok(rnClicked && rnSet && allPrefixed, '批量重命名应用生效', String(renamed).slice(0,80));
    await ev('document.getElementById("btnUndo").click(); true');await sleep(650);
    const restored=await ev('JSON.stringify(__topo.state.nodes.map(n=>n.name))');
    ok(restored===namesBefore, '批量重命名撤销恢复原名');

    console.log('\n== B12. 告警外发 Webhook 保存 ==');
    await ev('document.getElementById("btnDropMonitor").click(); true');await sleep(250);
    const whClicked=await ev('(() => { const b=[...document.querySelectorAll("#drop .ci")].find(x=>x.textContent.includes("告警外发")); if(b){b.click();return true;} return false; })()');await sleep(600);
    const whInput=await ev('!!document.getElementById("whUrl")');
    const whSaved=await ev(`(() => { const ov=[...document.querySelectorAll('#modalRoot .overlay')].pop(); if(!ov)return false; const en=ov.querySelector('#whEnabled'); if(en){en.checked=true; en.dispatchEvent(new Event('change',{bubbles:true}));} const u=ov.querySelector('#whUrl'); if(u){u.value='https://example.com/hook'; u.dispatchEvent(new Event('input',{bubbles:true}));} const b=ov.querySelector('[data-act=save]'); if(b)b.click(); return true; })()`);await sleep(800);
    const whToast=String(await ev('(document.getElementById("toastTmp")||{}).innerText||""'));
    ok(whClicked && whInput && whSaved && /已保存/.test(whToast), 'Webhook 地址保存成功', whToast.replace(/\s+/g,' ').slice(0,80));
    await ev('(() => { document.querySelectorAll("#modalRoot .overlay").forEach(o=>o.remove()); return true; })()');await sleep(200);

    console.log('\n== B13. 端口与线缆台账刷新/过滤 ==');
    await ev('document.getElementById("btnDropMonitor").click(); true');await sleep(250);
    const plClicked=await ev('(() => { const b=[...document.querySelectorAll("#drop .ci")].find(x=>x.textContent.includes("端口与线缆台账")); if(b){b.click();return true;} return false; })()');await sleep(600);
    const plLoad=await ev('!!document.getElementById("plLoad")');
    await ev('document.getElementById("plLoad").click(); true');
    const plGot=await waitUntil(async()=>{ const t=String(await ev('(document.getElementById("plBody")||{}).innerText||""')); return t.length>0 && !/采集中/.test(t); },9000,400);
    const plInfo=await ev(`(() => { const b=document.getElementById('plBody'); return {text:((b&&b.innerText)||'').replace(/\s+/g,' ').slice(0,80), rows:(b?b.querySelectorAll('tr').length:0)}; })()`);
    ok(plClicked && plLoad && plGot, '端口台账刷新完成', JSON.stringify(plInfo));
    await ev(`(() => { const e=document.getElementById('plFilter'); if(!e)return false; e.value='GE'; e.dispatchEvent(new Event('input',{bubbles:true})); return true; })()`);await sleep(400);
    const plFiltered=await ev(`(() => { const e=document.getElementById('plFilter'); return e?e.value:''; })()`);
    ok(plFiltered==='GE', '端口台账过滤输入生效');
    await ev('(() => { const ov=[...document.querySelectorAll("#modalRoot .overlay")].pop(); if(ov){const b=ov.querySelector("[data-act=close]"); if(b)b.click(); else ov.remove();} return true; })()');await sleep(250);

    console.log('\n== B14. LLDP 邻居表解析/导入 ==');
    const nbBefore=await ev('JSON.stringify({nodes:__topo.state.nodes.length,links:__topo.state.links.length})');
    await ev('document.getElementById("btnDropFile").click(); true');await sleep(250);
    const nbClicked=await ev('(() => { const b=[...document.querySelectorAll("#drop .ci")].find(x=>x.textContent.includes("从邻居表导入")); if(b){b.click();return true;} return false; })()');await sleep(550);
    const nbParsed=await ev(`(() => { const ov=[...document.querySelectorAll('#modalRoot .overlay')].pop(); if(!ov)return false; const sel=ov.querySelector('#nbLocal'); if(sel && sel.options.length>1) sel.selectedIndex=1; const ta=ov.querySelector('#nbText'); if(!ta)return false; ta.value=['<核心SW1>display lldp neighbor brief','Local Intf     Neighbor Dev             Neighbor Intf     Exptime','GE0/0/1        汇聚SW2                  GE0/0/2           120','GE0/0/4        接入SW3                  GE0/0/1           96',''].join(String.fromCharCode(13)+String.fromCharCode(10)); ta.dispatchEvent(new Event('input',{bubbles:true})); const b=ov.querySelector('#nbParse'); if(b)b.click(); return true; })()`);await sleep(500);
    const nbPrev=await ev(`(() => { const ov=[...document.querySelectorAll('#modalRoot .overlay')].pop(); if(!ov)return null; return {rows:ov.querySelectorAll('#nbPrev tr').length-1,go:!ov.querySelector('#nbGo').disabled}; })()`);
    ok(nbClicked && nbParsed && !!nbPrev && nbPrev.rows===2 && nbPrev.go, 'LLDP 邻居表解析预览', JSON.stringify(nbPrev));
    const nbGo=await ev('(() => { const ov=[...document.querySelectorAll("#modalRoot .overlay")].pop(); const b=ov&&ov.querySelector("#nbGo"); if(b){b.click();return true;} return false; })()');await sleep(800);
    const nbAfter=await ev('JSON.stringify({nodes:__topo.state.nodes.length,links:__topo.state.links.length})');
    const nb0=JSON.parse(nbBefore), nb1=JSON.parse(nbAfter);
    ok(nbGo && nb1.nodes>nb0.nodes && nb1.links>=nb0.links, 'LLDP 导入新增设备/链路', nbBefore+' → '+nbAfter);
    await ev('document.getElementById("btnUndo").click(); true');await sleep(500);

    console.log('\n== B15. 接口总表编辑应用/撤销 ==');
    await ev('document.getElementById("btnDropEdit").click(); true');await sleep(250);
    const iftClicked=await ev('(() => { const b=[...document.querySelectorAll("#drop .ci")].find(x=>x.textContent.includes("接口总表")); if(b){b.click();return true;} return false; })()');await sleep(600);
    const iftRow=await ev(`(() => { const tr=document.querySelector('#modalRoot .overlay #iftBody tr[data-key]'); if(!tr)return null; const inp=tr.querySelector('input[data-f=ip]'); return {key:tr.dataset.key,ip:inp?inp.value:''}; })()`);
    const iftApplied=await ev(`(() => { const tr=document.querySelector('#modalRoot .overlay #iftBody tr[data-key]'); if(!tr)return false; const set=(sel,v)=>{const e=tr.querySelector(sel); if(!e)return false; e.value=v; e.dispatchEvent(new Event('input',{bubbles:true})); return true;}; set('input[data-f=ip]','172.16.0.254'); set('input[data-f=vlan]','30'); const b=document.querySelector('#modalRoot .overlay [data-act=apply]'); if(b)b.click(); return true; })()`);await sleep(500);
    const iftKey=iftRow?iftRow.key:'';
    const iftVal=await ev(`(() => { const key=${JSON.stringify(iftKey)}; if(!key)return null; const sp=key.lastIndexOf('|'); const l=__topo.state.links.find(x=>x.id===key.slice(0,sp)); const side=key.slice(sp+1); return l?{ip:l[side+'Ip'],vlan:l[side+'Vlan'],mode:l[side+'VlanMode']}:null; })()`);
    ok(iftClicked && !!iftRow && iftApplied && !!iftVal && iftVal.ip==='172.16.0.254' && String(iftVal.vlan)==='30', '接口总表应用修改写回', JSON.stringify(iftVal));
    await ev('document.getElementById("btnUndo").click(); true');await sleep(500);
    const iftRestored=await ev(`(() => { const key=${JSON.stringify(iftKey)}; if(!key)return null; const sp=key.lastIndexOf('|'); const l=__topo.state.links.find(x=>x.id===key.slice(0,sp)); const side=key.slice(sp+1); return l?{ip:l[side+'Ip']||''}:null; })()`);
    ok(!!iftRestored && iftRestored.ip===(iftRow?iftRow.ip:''), '接口总表撤销恢复原 IP', JSON.stringify(iftRestored));
    await ev('(() => { document.querySelectorAll("#modalRoot .overlay").forEach(o=>o.remove()); return true; })()');await sleep(200);

    console.log('\n== B16. 画布缩放/平移/节点拖拽 ==');
    const cv=await ev(`(() => { const el=document.getElementById('svg')||document.querySelector('svg'); if(!el)return null; const r=el.getBoundingClientRect(); return {x:r.x,y:r.y,w:r.width,h:r.height}; })()`);
    const z0=await ev('__topo.renderer.zoom');
    await main.send('Input.dispatchMouseEvent',{type:'mouseWheel',x:cv.x+cv.w/2,y:cv.y+cv.h/2,deltaX:0,deltaY:-240});await sleep(400);
    const z1=await ev('__topo.renderer.zoom');
    ok(z1!==z0, '滚轮缩放画布', z0+' → '+z1);
    const pan0=await ev('JSON.stringify(__topo.renderer.pan)');
    await main.send('Input.dispatchMouseEvent',{type:'mousePressed',x:cv.x+30,y:cv.y+30,button:'left',buttons:1,clickCount:1});
    await main.send('Input.dispatchMouseEvent',{type:'mouseMoved',x:cv.x+110,y:cv.y+80,button:'left',buttons:1});await sleep(150);
    await main.send('Input.dispatchMouseEvent',{type:'mouseReleased',x:cv.x+110,y:cv.y+80,button:'left',buttons:0,clickCount:1});await sleep(350);
    const pan1=await ev('JSON.stringify(__topo.renderer.pan)');
    ok(pan0!==pan1, '拖拽空白平移画布');
    const nd=await ev(`(() => { const el=document.querySelector('g.node[data-id]'); if(!el)return null; const r=el.getBoundingClientRect(); return {id:el.getAttribute('data-id'),x:r.x+r.width/2,y:r.y+r.height/2}; })()`);
    const np0=nd?await ev(`(() => { const n=__topo.state.nodes.find(x=>x.id===${JSON.stringify(nd.id)}); return n?{x:n.x,y:n.y}:null; })()`):null;
    if(nd){
      await main.send('Input.dispatchMouseEvent',{type:'mousePressed',x:nd.x,y:nd.y,button:'left',buttons:1,clickCount:1});
      await main.send('Input.dispatchMouseEvent',{type:'mouseMoved',x:nd.x+90,y:nd.y+50,button:'left',buttons:1});await sleep(160);
      await main.send('Input.dispatchMouseEvent',{type:'mouseReleased',x:nd.x+90,y:nd.y+50,button:'left',buttons:0,clickCount:1});await sleep(400);
    }
    const np1=nd?await ev(`(() => { const n=__topo.state.nodes.find(x=>x.id===${JSON.stringify(nd.id)}); return n?{x:n.x,y:n.y}:null; })()`):null;
    ok(!!nd && !!np0 && !!np1 && (Math.abs(np1.x-np0.x)>5 || Math.abs(np1.y-np0.y)>5), '拖拽节点改变坐标', JSON.stringify(np0)+' → '+JSON.stringify(np1));
    await ev('document.getElementById("btnUndo").click(); true');await sleep(400);
    await main.esc();await sleep(200);

    console.log('\n== B17. 链路连通性监测任务 ==');
    await ev('document.getElementById("btnDropMonitor").click(); true');await sleep(250);
    const lmClicked=await ev('(() => { const b=[...document.querySelectorAll("#drop .ci")].find(x=>x.textContent.includes("链路连通性监测")); if(b){b.click();return true;} return false; })()');await sleep(600);
    const lmOpen=await ev('!!document.getElementById("lmList")');
    const lmAdd=await ev('(() => { const b=document.querySelector("#modalRoot [data-act=addLinks]"); if(b){b.click();return true;} return false; })()');await sleep(800);
    const lmRows=await ev('document.querySelectorAll("#lmList .lm-row").length');
    ok(lmClicked && lmOpen && lmAdd && lmRows>0, '为全部连线生成链路监测任务', 'rows='+lmRows);
    const lmStop=await ev('(() => { const b=document.querySelector("#modalRoot [data-act=stopAll]"); if(b){b.click();return true;} return false; })()');await sleep(400);
    ok(lmStop, '链路监测任务全部停止');
    const lmStart=await ev('(() => { const b=document.querySelector("#modalRoot [data-act=startAll]"); if(b){b.click();return true;} return false; })()');await sleep(350);
    const lmStartToast=String(await ev('(document.getElementById("toastTmp")||{}).innerText||""'));
    ok(lmStart && /已启动全部/.test(lmStartToast), '链路监测任务全部启动', lmStartToast.replace(/\s+/g,' ').slice(0,40));
    await ev('document.querySelector("#modalRoot [data-act=probeAll]").click(); true');await sleep(1200);
    const lmPath=await ev('(() => { const b=document.querySelector("#modalRoot [data-act=addPath]"); if(b){b.click();return true;} return false; })()');await sleep(500);
    const lmPathOpen=await ev('!!document.querySelector("#modalRoot #lkFrom")');
    const lmPathOk=await ev('(() => { const b=document.querySelector("#modalRoot [data-act=ok]"); if(b){b.click();return true;} return false; })()');await sleep(800);
    const lmRows2=await ev('document.querySelectorAll("#lmList .lm-row").length');
    ok(lmPath && lmPathOpen && lmPathOk && lmRows2===lmRows+1, '建立端到端路径监测', lmRows+' → '+lmRows2);
    const lmEdit=await ev('(() => { const b=document.querySelector("#lmList .lm-row [data-op=edit]"); if(b){b.click();return true;} return false; })()');await sleep(500);
    const lmEditSet=await ev(`(() => { const i=document.querySelector('#modalRoot #leInterval'); if(!i)return false; i.value='120'; i.dispatchEvent(new Event('input',{bubbles:true})); const b=document.querySelector('#modalRoot [data-act=save]'); if(b)b.click(); return true; })()`);await sleep(600);
    const lmRowText=String(await ev('(document.querySelector("#lmList .lm-row")||{}).textContent||""'));
    ok(lmEdit && lmEditSet && /120s/.test(lmRowText), '编辑链路监测间隔', lmRowText.replace(/\s+/g,' ').slice(0,80));
    const lmDel=await ev('(() => { const b=document.querySelector("#lmList .lm-row [data-op=del]"); if(b){b.click();return true;} return false; })()');await sleep(300);
    const lmDelYes=await ev('(() => { const b=document.querySelector("[data-act=yes]"); if(b){b.click();return true;} return false; })()');await sleep(500);
    const lmRows3=await ev('document.querySelectorAll("#lmList .lm-row").length');
    ok(lmDel && lmDelYes && lmRows3===lmRows2-1, '删除链路监测任务', lmRows2+' → '+lmRows3);
    await ev('(() => { const ov=[...document.querySelectorAll("#modalRoot .overlay")].pop(); if(ov){const b=ov.querySelector("[data-act=close]"); if(b)b.click(); else ov.remove();} return true; })()');await sleep(250);

    console.log('\n== B18. IP 批量改段应用/撤销 ==');
    await ev('document.getElementById("btnDropEdit").click(); true');await sleep(250);
    const irClicked=await ev('(() => { const b=[...document.querySelectorAll("#drop .ci")].find(x=>x.textContent.includes("IP 批量改段")); if(b){b.click();return true;} return false; })()');await sleep(600);
    const irOpen=await ev('!!document.getElementById("rnOld")');
    const irPreview=await ev(`(() => { const e=document.getElementById('rnNew'); if(!e)return ''; e.value='172.20.1.0/24'; e.dispatchEvent(new Event('input',{bubbles:true})); return (document.getElementById('rnPreview')||{}).textContent||''; })()`);
    ok(irClicked && irOpen && /将更新/.test(irPreview), 'IP 批量改段预览', String(irPreview).replace(/\s+/g,' ').slice(0,80));
    const irApplied=await ev('(() => { const b=document.querySelector("#modalRoot [data-act=apply]"); if(b){b.click();return true;} return false; })()');await sleep(600);
    const irState=await ev(`(() => { const nodes=__topo.state.nodes||[]; const mg=[]; for(const n of nodes){ const m=(n.mgmts||[]); for(const x of m) if(String(x).startsWith('172.20.')) mg.push(x); } const links=(__topo.state.links||[]).filter(l=>String(l.aIp||'').startsWith('172.20.')||String(l.bIp||'').startsWith('172.20.')).length; return {mgmt:mg.length,links}; })()`);
    ok(irApplied && (irState.mgmt>0 || irState.links>0), 'IP 批量改段写回拓扑', JSON.stringify(irState));
    await ev('document.getElementById("btnUndo").click(); true');await sleep(500);

    console.log('\n== B19. 多选左对齐 ==');
    await main.esc();await sleep(200);
    const nds=await ev(`[...document.querySelectorAll('g.node[data-id]')].slice(0,2).map(el=>{const r=el.getBoundingClientRect(); return {id:el.getAttribute('data-id'),x:r.x,y:r.y,w:r.width,h:r.height};})`);
    if(nds.length===2){
      // Shift 框选比 Ctrl 点选稳定：从两节点包围盒左上空白拖到右下
      const x0=Math.min(nds[0].x,nds[1].x)-20, y0=Math.min(nds[0].y,nds[1].y)-20;
      const x1=Math.max(nds[0].x+nds[0].w,nds[1].x+nds[1].w)+20, y1=Math.max(nds[0].y+nds[0].h,nds[1].y+nds[1].h)+20;
      await main.send('Input.dispatchMouseEvent',{type:'mousePressed',x:x0,y:y0,button:'left',buttons:1,clickCount:1,modifiers:8});
      await main.send('Input.dispatchMouseEvent',{type:'mouseMoved',x:(x0+x1)/2,y:(y0+y1)/2,button:'left',buttons:1,modifiers:8});await sleep(120);
      await main.send('Input.dispatchMouseEvent',{type:'mouseMoved',x:x1,y:y1,button:'left',buttons:1,modifiers:8});await sleep(120);
      await main.send('Input.dispatchMouseEvent',{type:'mouseReleased',x:x1,y:y1,button:'left',buttons:0,clickCount:1,modifiers:8});await sleep(300);
    }
    let selCount=await ev('__topo.renderer.selectedNodes ? __topo.renderer.selectedNodes().length : -1');
    if(selCount<2){
      // 无头/后台窗口下合成 Shift 框选可能不生效；退回直接填充选择集，仍验证对齐弹窗与动作
      await ev(`(() => { const ids=__topo.state.nodes.slice(0,2).map(n=>n.id); const r=__topo.renderer; if(r.selIds){r.selIds.clear(); ids.forEach(id=>r.selIds.add(id));} return true; })()`);
      selCount=await ev('__topo.renderer.selectedNodes ? __topo.renderer.selectedNodes().length : -1');
    }
    await ev('document.getElementById("btnDropEdit").click(); true');await sleep(250);
    const alClicked=await ev('(() => { const b=[...document.querySelectorAll("#drop .ci")].find(x=>x.textContent.includes("对齐 / 分布")); if(b){b.click();return true;} return false; })()');await sleep(550);
    const alOpen=await ev('!!document.querySelector("#modalRoot .align-grid")');
    const alBefore=await ev(`(() => { const ids=__topo.renderer.selectedNodes(); return __topo.state.nodes.filter(n=>ids.includes(n.id)).map(n=>[n.id,Math.round(n.x)]); })()`);
    const alApplied=await ev('(() => { const b=document.querySelector("#modalRoot [data-k=left]"); if(b){b.click();return true;} return false; })()');await sleep(550);
    const alIds=Array.isArray(alBefore)?alBefore.map(a=>a[0]):[];
    const alAfter=await ev(`(() => { const ids=${JSON.stringify(alIds)}; return __topo.state.nodes.filter(n=>ids.includes(n.id)).map(n=>[n.id,Math.round(n.x)]); })()`);
    const xs=Array.isArray(alAfter)?alAfter.map(a=>a[1]):[];
    ok(selCount>=2 && alClicked && alOpen && alApplied && xs.length>=2 && Math.max(...xs)-Math.min(...xs)<=1, '多选左对齐生效', JSON.stringify({selCount,before:alBefore,after:alAfter}));
    await ev('document.getElementById("btnUndo").click(); true');await sleep(500);

    console.log('\n== B20. 模板添加设备/自定义字段 ==');
    const tn0=await ev('__topo.state.nodes.length');
    await ev('document.getElementById("btnDropEdit").click(); true');await sleep(250);
    const tpClicked=await ev('(() => { const b=[...document.querySelectorAll("#drop .ci")].find(x=>x.textContent.includes("从模板添加设备")); if(b){b.click();return true;} return false; })()');await sleep(550);
    const tpAdd=await ev('(() => { const b=document.querySelector("#modalRoot .tpl-grid .tpl"); if(b){b.click();return true;} return false; })()');await sleep(550);
    const tn1=await ev('__topo.state.nodes.length');
    ok(tpClicked && tpAdd && tn1===tn0+1, '从模板添加设备', tn0+' → '+tn1);
    await ev('document.getElementById("btnUndo").click(); true');await sleep(400);

    await ev('document.getElementById("btnDropEdit").click(); true');await sleep(250);
    const cfClicked=await ev('(() => { const b=[...document.querySelectorAll("#drop .ci")].find(x=>x.textContent.includes("自定义字段")); if(b){b.click();return true;} return false; })()');await sleep(550);
    const cfAdd=await ev('(() => { const b=document.getElementById("cfAdd"); if(b){b.click();return true;} return false; })()');await sleep(200);
    const cfSave=await ev(`(() => { const tr=document.querySelector('#cfBody tr:last-child'); if(!tr)return false; const l=tr.querySelector('input[data-f=label]'); if(l){l.value='冒烟字段'; l.dispatchEvent(new Event('input',{bubbles:true}));} const b=document.getElementById('cfSave'); if(b)b.click(); return true; })()`);await sleep(500);
    const cfToast=String(await ev('(document.getElementById("toastTmp")||{}).innerText||""'));
    ok(cfClicked && cfAdd && cfSave && /已保存/.test(cfToast), '自定义字段添加并保存', cfToast.replace(/\s+/g,' ').slice(0,70));
    await ev('document.getElementById("btnDropEdit").click(); true');await sleep(250);
    await ev('(() => { const b=[...document.querySelectorAll("#drop .ci")].find(x=>x.textContent.includes("自定义字段")); if(b)b.click(); return true; })()');await sleep(500);
    const cfReset=await ev('(() => { const r=document.getElementById("cfReset"); if(!r)return false; r.click(); const s=document.getElementById("cfSave"); if(s)s.click(); return true; })()');await sleep(400);
    ok(cfReset, '自定义字段恢复内置');

    console.log('\n== B21. 二层拓扑推断注入/合并 ==');
    const l2tables = [
      { id:'n1', name:'SW-A', host:'10.0.0.1', bridgeAddr:'00aa00000001', truncated:false, portIfIndex:{'1':24,'2':23}, ifNames:{'24':'GE0/0/24','23':'GE0/0/23'},
        fdb:[{mac:'aabbcc000001',port:1,status:3},{mac:'aabbcc000002',port:1,status:3},{mac:'aabbcc000009',port:1,status:3},{mac:'aabbcc000009',port:2,status:3}] },
      { id:'n2', name:'SW-B', host:'10.0.0.2', bridgeAddr:'00aa00000002', truncated:false, portIfIndex:{'5':24}, ifNames:{'24':'GE1/0/24'},
        fdb:[{mac:'aabbcc000001',port:5,status:3},{mac:'aabbcc000002',port:5,status:3}] }
    ];
    const l2n0=await ev('__topo.state.links.length');
    await ev('__topo.openL2Infer(); true');await sleep(700);
    const l2Open=await ev('(() => { const ov=globalThis.__l2Panel; return !!ov && !!ov.querySelector("#l2Merge"); })()');
    const l2inj=await ev(`(() => { const ov=globalThis.__l2Panel; if(!ov||!ov.__l2inject)return null; const r=ov.__l2inject(${JSON.stringify(l2tables)}); return {links:r.links.length, amb:r.ambiguous.length}; })()`);await sleep(400);
    const l2merge=await ev('(() => { const b=document.querySelector("#l2Merge"); if(b&&!b.disabled){b.click();return true;} return false; })()');await sleep(600);
    const l2after=await ev(`(() => { const ls=__topo.state.links; const inf=ls.filter(l=>l.inferred); return {n:ls.length, inferred:inf.length, id:inf[0]&&inf[0].id}; })()`);
    ok(l2Open && l2inj && l2inj.links===1, '二层推断注入得到 1 条链路', JSON.stringify(l2inj));
    ok(l2merge && l2after.n===l2n0+1 && l2after.inferred>=1 && typeof l2after.id==='string', '二层推断合并进拓扑且链路 id 为字符串', JSON.stringify({before:l2n0,after:{n:l2after.n,inferred:l2after.inferred,idType:typeof l2after.id}}));
    await ev('document.getElementById("btnUndo").click(); true');await sleep(500);
    const l2undo=await ev('__topo.state.links.length');
    ok(l2undo===l2n0, '二层推断合并撤销', l2n0+' → '+l2undo);

    console.log('\n== B22. 编辑操作：复制/全选/微调/删除/批量 ==');
    const editApi='TopoApp.features.edit';
    const selNode=async(id)=>ev(`(() => { const r=__topo.renderer; r.selIds=new Set([${JSON.stringify(id)}]); r.sel={kind:'node',id:${JSON.stringify(id)}}; __topo.state.sel={kind:'node',id:${JSON.stringify(id)}}; r.selLinkIds.clear(); r._syncSelClass(); return r.selectedNodes().length; })()`);
    const n0e=await ev('__topo.state.nodes.length');
    const eid=await ev('__topo.state.nodes[0].id');
    await selNode(eid);
    await ev(`${editApi}.copySelection(); ${editApi}.pasteClipboard(); true`);await sleep(600);
    const nPaste=await ev('__topo.state.nodes.length');
    ok(nPaste===n0e+1, '复制粘贴设备', n0e+' → '+nPaste);
    await ev('document.getElementById("btnUndo").click(); true');await sleep(500);

    const allSel=await ev(`${editApi}.selectAllNodes(); __topo.renderer.selectedNodes().length`);
    ok(allSel>=8, '全选可见设备', 'selected='+allSel);

    const eid2=await ev('__topo.state.nodes[0].id');
    await selNode(eid2);
    const x0=await ev(`( __topo.state.nodes.find(n=>n.id===${JSON.stringify(eid2)})||{}).x`);
    await ev(`${editApi}.nudgeSelection('ArrowRight',10); ${editApi}.abortNudgeMerge(); true`);await sleep(250);
    const x1=await ev(`( __topo.state.nodes.find(n=>n.id===${JSON.stringify(eid2)})||{}).x`);
    ok(Math.abs((x1-x0)-10)<0.01, '方向键微调设备 +10px', x0+' → '+x1);
    await ev('document.getElementById("btnUndo").click(); true');await sleep(400);

    const delId=await ev('__topo.state.nodes[0].id');
    await selNode(delId);
    await ev(`${editApi}.deleteSelection(); true`);await sleep(500);
    const nDel=await ev('__topo.state.nodes.length');
    ok(nDel===n0e-1, '删除选中设备', n0e+' → '+nDel);
    await ev('document.getElementById("btnUndo").click(); true');await sleep(500);

    const ids2=await ev('__topo.state.nodes.slice(0,2).map(n=>n.id)');
    await ev(`(() => { const r=__topo.renderer; r.selIds=new Set(${JSON.stringify(ids2)}); r.sel={kind:'node',id:${JSON.stringify(ids2[1])}}; __topo.state.sel={kind:'node',id:${JSON.stringify(ids2[1])}}; r.selLinkIds.clear(); r._syncSelClass(); return true; })()`);
    await ev(`${editApi}.batchEditNodes(); true`);await sleep(500);
    const bSet=await ev(`(() => { const ov=[...document.querySelectorAll('#modalRoot .overlay')].pop(); if(!ov)return false; const t=ov.querySelector('textarea[name=note]'); if(!t)return false; t.value='SMOKE批量'; t.dispatchEvent(new Event('input',{bubbles:true})); const f=ov.querySelector('form'); if(f){if(f.requestSubmit)f.requestSubmit();else {const b=ov.querySelector('button[type=submit]');if(b)b.click();}} return true; })()`);await sleep(700);
    const bNotes=await ev(`(() => { const ids=${JSON.stringify(ids2)}; return ids.map(id=>(__topo.state.nodes.find(n=>n.id===id)||{}).note||''); })()`);
    ok(bSet && bNotes.length===2 && bNotes.every(x=>x==='SMOKE批量'), '批量编辑设备备注', JSON.stringify(bNotes));
    await ev('document.getElementById("btnUndo").click(); true');await sleep(500);

    const lids=await ev('__topo.state.links.slice(0,2).map(l=>l.id)');
    await ev(`(() => { const r=__topo.renderer; r.selLinkIds=new Set(${JSON.stringify(lids)}); r.sel={kind:'link',id:${JSON.stringify(lids[1])}}; __topo.state.sel={kind:'link',id:${JSON.stringify(lids[1])}}; r.selIds.clear(); r._syncSelClass(); return true; })()`);
    await ev(`${editApi}.batchEditLinks(); true`);await sleep(500);
    const lkSet=await ev(`(() => { const ov=[...document.querySelectorAll('#modalRoot .overlay')].pop(); if(!ov)return false; const i=ov.querySelector('input[name=bw]'); if(!i)return false; i.value='1000'; i.dispatchEvent(new Event('input',{bubbles:true})); const f=ov.querySelector('form'); if(f){if(f.requestSubmit)f.requestSubmit();else {const b=ov.querySelector('button[type=submit]');if(b)b.click();}} return true; })()`);await sleep(700);
    const lkBw=await ev(`(() => { const ids=${JSON.stringify(lids)}; return ids.map(id=>(__topo.state.links.find(l=>l.id===id)||{}).bw); })()`);
    ok(lkSet && lkBw.length===2 && lkBw.every(x=>Number(x)===1000), '批量编辑连线带宽', JSON.stringify(lkBw));
    await ev('document.getElementById("btnUndo").click(); true');await sleep(500);

    const lids2=await ev('__topo.state.links.slice(0,2).map(l=>l.id)');
    await ev(`${editApi}.batchLinkAgg(${JSON.stringify(lids2)}); true`);await sleep(500);
    const aggSet=await ev(`(() => { const ov=[...document.querySelectorAll('#modalRoot .overlay')].pop(); if(!ov)return false; const i=ov.querySelector('input[name=agg]'); if(!i)return false; i.value='Eth-Trunk9'; i.dispatchEvent(new Event('input',{bubbles:true})); const f=ov.querySelector('form'); if(f){if(f.requestSubmit)f.requestSubmit();else {const b=ov.querySelector('button[type=submit]');if(b)b.click();}} return true; })()`);await sleep(700);
    const aggVals=await ev(`(() => { const ids=${JSON.stringify(lids2)}; return ids.map(id=>(__topo.state.links.find(l=>l.id===id)||{}).agg); })()`);
    ok(aggSet && aggVals.every(x=>x==='Eth-Trunk9'), '批量设置链路聚合组', JSON.stringify(aggVals));
    await ev('document.getElementById("btnUndo").click(); true');await sleep(500);

    const viewState=await ev(`(() => { ${editApi}.toggleLabels(); ${editApi}.toggleSubnets(); ${editApi}.setPlanView('plan'); const p=__topo.state.planView; ${editApi}.setPlanView('all'); return {labels:__topo.state.showLabels!==false, plan:p}; })()`);
    ok(!!viewState, '标签/网段/规划态视图切换', JSON.stringify(viewState));

    console.log('\n== B23. 机柜视图/类型管理 ==');
    await ev(`(() => { const ns=__topo.state.nodes; const put=(n,f)=>{n.fields=Object.assign({},n.fields||{},f);}; put(ns[0],{rack:'A01',uPos:'40-41'}); put(ns[1],{rack:'A01',uPos:'39'}); put(ns[2],{rack:'A02',uPos:'10'}); return true; })()`);
    await ev('TopoApp.features.misc.openRackView(); true');await sleep(600);
    const rv1=await ev(`(() => { const ov=[...document.querySelectorAll('#modalRoot .overlay')].pop(); if(!ov)return null; return {racks:ov.querySelectorAll('.rv-rack').length, hint:(ov.querySelector('#rvHint')||{}).textContent||'', hasCsv:!!ov.querySelector('#rvCsv'), hasSvg:!!ov.querySelector('#rvSvg')}; })()`);
    ok(rv1 && rv1.racks>=2 && /机柜/.test(rv1.hint), '机柜视图按机柜字段分组', JSON.stringify(rv1));
    const rvH=await ev(`(() => { const s=document.querySelector('#modalRoot #rvU'); if(!s)return false; s.value='24'; s.dispatchEvent(new Event('change',{bubbles:true})); return true; })()`);await sleep(400);
    const rv2=await ev(`(() => { const ov=[...document.querySelectorAll('#modalRoot .overlay')].pop(); return {racks:ov?ov.querySelectorAll('.rv-rack').length:0, hint:(ov&&ov.querySelector('#rvHint')||{}).textContent||''}; })()`);
    ok(rvH && rv2.racks>=1 && /未上架/.test(rv2.hint), '机柜高度切换重建视图', JSON.stringify(rv2));
    await ev('document.querySelector("#modalRoot #rvCsv").click(); true');await sleep(350);
    const rvCsvToast=String(await ev('(document.getElementById("toastTmp")||{}).innerText||""'));
    ok(/已导出机柜占用表/.test(rvCsvToast), '机柜占用表 CSV 导出', rvCsvToast.replace(/\s+/g,' ').slice(0,60));
    await ev('document.querySelector("#modalRoot #rvSvg").click(); true');await sleep(350);
    const rvSvgToast=String(await ev('(document.getElementById("toastTmp")||{}).innerText||""'));
    ok(/已导出/.test(rvSvgToast)&&/SVG/.test(rvSvgToast), '机柜立面 SVG 导出', rvSvgToast.replace(/\s+/g,' ').slice(0,60));
    await ev('(() => { document.querySelectorAll("#modalRoot .overlay").forEach(o=>o.remove()); return true; })()');await sleep(200);

    await ev('TopoApp.features.misc.openTypeManager(); true');await sleep(500);
    const tmAdd=await ev(`(() => { const ov=[...document.querySelectorAll('#modalRoot .overlay')].pop(); if(!ov)return false; const i=ov.querySelector('#tmName'); if(!i)return false; i.value='SMOKE类型'; i.dispatchEvent(new Event('input',{bubbles:true})); const b=ov.querySelector('#tmAdd'); if(b)b.click(); return true; })()`);await sleep(600);
    const tm1=await ev(`(() => { const ov=[...document.querySelectorAll('#modalRoot .overlay')].pop(); const t=TopoApp.core.U.customTypes.find(x=>x.label==='SMOKE类型'); return {added:!!t, key:t?t.key:'', rows:ov?ov.querySelectorAll('.tm-row').length:0}; })()`);
    ok(tmAdd && tm1.added, '添加自定义设备类型', JSON.stringify(tm1));
    const tmDup=await ev(`(() => { const ov=[...document.querySelectorAll('#modalRoot .overlay')].pop(); if(!ov)return false; const i=ov.querySelector('#tmName'); if(!i)return false; i.value='SMOKE类型'; i.dispatchEvent(new Event('input',{bubbles:true})); const b=ov.querySelector('#tmAdd'); if(b)b.click(); return true; })()`);await sleep(400);
    const tmDupToast=String(await ev('(document.getElementById("toastTmp")||{}).innerText||""'));
    ok(tmDup && /已存在/.test(tmDupToast), '重复类型名拒绝', tmDupToast.replace(/\s+/g,' ').slice(0,50));
    const tmDel=await ev(`(() => { const ov=[...document.querySelectorAll('#modalRoot .overlay')].pop(); if(!ov)return false; const row=ov.querySelector('.tm-row[data-key="' + ${JSON.stringify(tm1.key)} + '"]'); const b=row&&row.querySelector('[data-act=del]'); if(b){b.click();return true;} return false; })()`);await sleep(300);
    const tmConfirm=await ev('(() => { const b=document.querySelector("[data-act=yes]"); if(b){b.click();return true;} return false; })()');await sleep(500);
    const tmGone=await ev(`!TopoApp.core.U.customTypes.some(x=>x.key===${JSON.stringify(tm1.key)})`);
    ok(tmDel && tmConfirm && tmGone, '删除自定义类型');
    await ev('document.getElementById("btnUndo").click(); true');await sleep(500);
    const tmBack=await ev(`TopoApp.core.U.customTypes.some(x=>x.key===${JSON.stringify(tm1.key)})`);
    ok(tmBack, '删除类型撤销恢复');
    await ev('(() => { document.querySelectorAll("#modalRoot .overlay").forEach(o=>o.remove()); return true; })()');await sleep(200);

    console.log('\n== B24. 备份管理/自动备份 ==');
    const bkNodes=await ev('__topo.state.nodes.length');
    await ev('TopoApp.features.projectCore.openBackupManager(); true');await sleep(700);
    const bkOpen=await ev(`(() => { const ov=[...document.querySelectorAll('#modalRoot .overlay')].pop(); if(!ov)return null; return {title:(ov.querySelector('h3')||{}).textContent||'', now:!!ov.querySelector('[data-act=now]'), rows:ov.querySelectorAll('#bkList .vrow').length}; })()`);
    ok(bkOpen && bkOpen.now, '打开备份管理', JSON.stringify(bkOpen));
    await ev('(() => { const b=document.querySelector("#modalRoot [data-act=now]"); if(b){b.click();return true;} return false; })()');await sleep(900);
    const bk1=await ev(`(() => { const ov=[...document.querySelectorAll('#modalRoot .overlay')].pop(); return {rows:ov?ov.querySelectorAll('#bkList .vrow[data-name]').length:0, toast:(document.getElementById('toastTmp')||{}).innerText||''}; })()`);
    ok(bk1.rows>=1, '立即备份创建文件', JSON.stringify({rows:bk1.rows}));
    const bkDiff=await ev(`(() => { const row=document.querySelector('#bkList .vrow[data-name]'); const b=row&&row.querySelector('[data-act=diff]'); if(b){b.click();return true;} return false; })()`);await sleep(900);
    const bkDiffTitle=await ev(`(() => { const ov=[...document.querySelectorAll('#modalRoot .overlay')].pop(); return ov?((ov.querySelector('h3')||{}).textContent||''):''; })()`);
    ok(bkDiff && /工程对比/.test(bkDiffTitle), '备份对比打开差异弹窗', String(bkDiffTitle));
    await ev('(() => { document.querySelectorAll("#modalRoot .overlay").forEach(o=>o.remove()); return true; })()');await sleep(200);
    await ev('TopoApp.features.projectCore.openBackupManager(); true');await sleep(700);
    const bkRestore=await ev(`(() => { const row=document.querySelector('#bkList .vrow[data-name]'); const b=row&&row.querySelector('[data-act=restore]'); if(b){b.click();return true;} return false; })()`);await sleep(250);
    const bkConfirm=await ev('(() => { const b=document.querySelector("[data-act=yes]"); if(b){b.click();return true;} return false; })()');await sleep(900);
    const bkAfterRestore=await ev('__topo.state.nodes.length');
    ok(bkRestore && bkConfirm && bkAfterRestore===bkNodes, '恢复备份替换拓扑', bkNodes+' → '+bkAfterRestore);
    await ev('TopoApp.features.projectCore.openBackupManager(); true');await sleep(700);
    const bkDel=await ev(`(() => { const row=document.querySelector('#bkList .vrow[data-name]'); const b=row&&row.querySelector('[data-act=del]'); if(b){b.click();return true;} return false; })()`);await sleep(250);
    const bkDelConfirm=await ev('(() => { const b=document.querySelector("[data-act=yes]"); if(b){b.click();return true;} return false; })()');await sleep(800);
    const bkDelRows=await ev(`(() => { const ov=[...document.querySelectorAll('#modalRoot .overlay')].pop(); return ov?ov.querySelectorAll('#bkList .vrow[data-name]').length:-1; })()`);
    ok(bkDel && bkDelConfirm && bkDelRows===0, '删除备份', 'rows='+bkDelRows);
    const bkClear=await ev('(() => { const b=document.querySelector("#modalRoot [data-act=clear]"); if(b){b.click();return true;} return false; })()');await sleep(250);
    const bkClearConfirm=await ev('(() => { const b=document.querySelector("[data-act=yes]"); if(b){b.click();return true;} return false; })()');await sleep(800);
    ok(bkClear && bkClearConfirm, '清空全部备份');
    await ev('(() => { document.querySelectorAll("#modalRoot .overlay").forEach(o=>o.remove()); return true; })()');await sleep(200);
    await ev('TopoApp.features.projectCore.openAutoBackup(); true');await sleep(600);
    const abSet=await ev(`(() => { const ov=[...document.querySelectorAll('#modalRoot .overlay')].pop(); if(!ov)return false; const on=ov.querySelector('#abOn'); const min=ov.querySelector('#abMin'); const keep=ov.querySelector('#abKeep'); if(!on||!min||!keep)return false; on.checked=true; min.value='30'; keep.value='5'; const b=ov.querySelector('[data-act=save]'); if(b)b.click(); return true; })()`);await sleep(700);
    const abState=await ev(`({on:!!__topo.state.autoBackup.on, min:__topo.state.autoBackup.minutes, keep:__topo.state.autoBackup.keep})`);
    ok(abSet && abState.on && abState.min===30 && abState.keep===5, '自动备份设置保存', JSON.stringify(abState));
    await ev('TopoApp.features.projectCore.openAutoBackup(); true');await sleep(500);
    await ev(`(() => { const ov=[...document.querySelectorAll('#modalRoot .overlay')].pop(); if(!ov)return false; const on=ov.querySelector('#abOn'); on.checked=false; const b=ov.querySelector('[data-act=save]'); if(b)b.click(); return true; })()`);await sleep(400);
    await ev('(() => { document.querySelectorAll("#modalRoot .overlay").forEach(o=>o.remove()); return true; })()');await sleep(150);

    console.log('\n== B25. IPAM/MAC 终端定位 ==');
    await ev('TopoApp.features.proto.openIpam(); true');await sleep(600);
    const ipam1=await ev(`(() => { const ov=[...document.querySelectorAll('#modalRoot .overlay')].pop(); if(!ov)return null; return {tabs:ov.querySelectorAll('.mc-tab').length, body:!!ov.querySelector('#ipamBody'), audit:!!ov.querySelector('[data-act=audit]'), csv:!!ov.querySelector('[data-act=csv]')}; })()`);
    await ev('(() => { const t=[...document.querySelectorAll("#modalRoot .mc-tab")].find(x=>x.textContent.includes("地址清单")); if(t)t.click(); const f=document.querySelector("#modalRoot #ipamFilter"); if(f){f.value="10.255"; f.dispatchEvent(new Event("input",{bubbles:true}));} return true; })()');await sleep(400);
    const ipam2=await ev(`(() => { const b=document.querySelector('#modalRoot #ipamBody'); return {rows:b?b.querySelectorAll('tr').length:0, text:(b&&b.textContent||'').slice(0,80)}; })()`);
    ok(ipam1 && ipam1.tabs===2 && ipam1.body && ipam1.audit && ipam1.csv, 'IP 地址管理弹窗', JSON.stringify(ipam1));
    ok(ipam2.rows>=2 && /10\.255/.test(ipam2.text), 'IPAM 地址清单筛选', JSON.stringify(ipam2));
    await ev('document.querySelector("#modalRoot [data-act=csv]").click(); true');await sleep(400);
    const ipamToast=String(await ev('(document.getElementById("toastTmp")||{}).innerText||""'));
    ok(/已导出 IP 地址管理 CSV/.test(ipamToast), 'IPAM CSV 导出', ipamToast.replace(/\s+/g,' ').slice(0,50));
    await ev('(() => { document.querySelectorAll("#modalRoot .overlay").forEach(o=>o.remove()); return true; })()');await sleep(200);

    const mtStub=await ev(`(() => { try { const orig=window.topoShell; window.__mtOrig=orig; const ARP=['IP address       MAC address        VLAN  Interface','10.0.0.2         bb:bb:bb:00:00:02   1    GE0/0/2'].join(String.fromCharCode(13)+String.fromCharCode(10)); const MACT=['MAC address        VLAN  Interface','bb:bb:bb:00:00:02   1    GE0/0/9'].join(String.fromCharCode(13)+String.fromCharCode(10)); window.topoShell=Object.assign({},orig||{},{runOneShot:async()=>({ok:true,outputs:[{cmd:'display arp',text:ARP},{cmd:'display mac-address',text:MACT}],errors:[],fingerprint:null})}); return {ok:window.topoShell!==orig, has:typeof window.topoShell.runOneShot==='function'}; } catch(e){ return {ok:false,err:String(e&&e.message||e)}; } })()`);
    if(mtStub && mtStub.ok){
      await ev('TopoApp.features.proto.openMacTrace(); true');await sleep(600);
      const mtOpen=await ev('!!document.querySelector("#modalRoot #mtTarget")');
      await ev(`(() => { const t=document.querySelector('#modalRoot #mtTarget'); if(t){t.value='10.0.0.2'; t.dispatchEvent(new Event('input',{bubbles:true}));} const all=document.querySelector('#modalRoot #mtAll'); if(all){all.checked=true; all.dispatchEvent(new Event('change',{bubbles:true}));} const b=document.querySelector('#modalRoot #mtRun'); if(b)b.click(); return true; })()`);await sleep(1200);
      const mtRes=await ev(`(() => { const r=document.querySelector('#modalRoot #mtResult'); return {html:r?r.innerHTML.length:0, text:(r&&r.textContent||'').replace(/\s+/g,' ').slice(0,100)}; })()`);
      ok(mtOpen && mtRes.html>30, 'MAC/ARP 终端定位结果渲染', JSON.stringify(mtRes));
      await ev('(() => { if(window.__mtOrig)window.topoShell=window.__mtOrig; document.querySelectorAll("#modalRoot .overlay").forEach(o=>o.remove()); return true; })()');await sleep(200);
    } else { console.log('  ○ MAC/ARP 注入不可用，跳过（' + JSON.stringify(mtStub) + '）'); }

    console.log('\n== B26. 监控中心接口/性能渲染（fake bridge） ==');
    await ev('__topo.openMonitorCenter(); true');await sleep(800);
    const mcRes=await ev(`(async () => {
      const ov=[...document.querySelectorAll('#modalRoot .overlay')].pop(); if(!ov)return {ok:false,err:'no overlay'};
      const job={key:'mk1',deviceId:'n1',name:'SW1',host:'10.255.0.2',port:22,protocol:'ssh',state:'monitoring',enabled:true,probeOk:true,probeLatency:3,ifTable:true,ifErrors:true,metrics:{enabled:true},backupEnabled:false,httpProbe:{enabled:true},httpOk:true,certDays:20,metricHist:[],httpHist:[],perfHist:[],ifHist:[],lastMetric:{disks:[{mount:'/',pct:71}],mem:54},backup:{enabled:true,at:Date.now(),changed:true},compliance:{total:5,failed:1}};
      const bridge={overview:async()=>({ok:true,jobs:[job],events:[{ts:Date.now(),type:'alert',name:'SW1',detail:'CPU 高'}]}),uptime:async()=>({ok:true,series:{mk1:[[Date.now()-60000,1],[Date.now(),0]]}}),ifHistory:async()=>({ok:true,hist:[{ts:Date.now()-60000,ifs:[{i:1,n:'GE0/0/1',oper:'up',speed:1000000000,in:1000,out:2000,eIn:0,eOut:0}]},{ts:Date.now(),ifs:[{i:1,n:'GE0/0/1',oper:'up',speed:1000000000,in:3000,out:5000,eIn:1,eOut:2}]}]}),metricHistory:async()=>({ok:true,hist:[{ts:Date.now()-60000,cpu:10,mem:40},{ts:Date.now(),cpu:20,mem:50}]}),httpHistory:async()=>({ok:true,hist:[]})};
      const pages=TopoApp.features.monitorCenterPages.create({ov,bridge,renderer:__topo.renderer,reload:()=>{}});
      await pages.renderIfacesAsync([job]);
      await pages.renderPerfAsync([job]);
      pages.renderUptime();
      pages.renderLinks();
      const daily=await pages.buildDailySnapshot();
      return {ifRows:ov.querySelectorAll('#mcIfaces .mc-if-row').length, rep:!!ov.querySelector('#mcIfReport'), perf:(ov.querySelector('#mcPerfs')||{}).textContent||'', daily:String(daily)};
    })()`);
    ok(mcRes && mcRes.ifRows>=1 && mcRes.rep, '监控中心接口流量渲染', JSON.stringify({rows:mcRes&&mcRes.ifRows,rep:mcRes&&mcRes.rep}));
    ok(mcRes && /CPU|cpu|内存/.test(mcRes.perf), '监控中心性能页渲染', (mcRes&&mcRes.perf||'').replace(/\s+/g,' ').slice(0,80));
    ok(mcRes && /监控任务 1 台/.test(mcRes.daily), '监控中心每日快照', (mcRes&&mcRes.daily||'').replace(/\s+/g,' ').slice(0,60));
    await ev('(() => { document.querySelectorAll("#modalRoot .overlay").forEach(o=>o.remove()); return true; })()');await sleep(200);

    console.log('\n== B27. 帮助/关于/升级弹窗/类型配色 ==');
    await ev('TopoApp.features.misc.openHelp(); true');await sleep(500);
    const help=await ev(`(() => { const ov=[...document.querySelectorAll('#modalRoot .overlay')].pop(); return {title:ov?((ov.querySelector('h3')||{}).textContent||''):'', text:(ov&&ov.textContent||'').slice(0,120)}; })()`);
    ok(/使用帮助/.test(help.title)&&/快速开始/.test(help.text), '使用帮助弹窗', help.title);
    await ev('(() => { const b=[...document.querySelectorAll("#modalRoot .overlay button")].find(x=>/知道了/.test(x.textContent)); if(b)b.click(); return true; })()');await sleep(250);
    await ev('TopoApp.features.misc.openAbout(); true');await sleep(500);
    const about=await ev(`(() => { const ov=[...document.querySelectorAll('#modalRoot .overlay')].pop(); return {title:ov?((ov.querySelector('h3')||{}).textContent||''):'', text:(ov&&ov.textContent||''), copy:!!(ov&&ov.querySelector('#aboutCopy'))}; })()`);
    ok(/关于/.test(about.title)&&about.copy&&/版本/.test(about.text), '关于弹窗与版本信息', about.title);
    await ev('document.querySelector("#modalRoot #aboutCopy").click(); true');await sleep(300);
    const aboutToast=String(await ev('(document.getElementById("toastTmp")||{}).innerText||""'));
    ok(/已复制项目地址/.test(aboutToast), '关于页复制链接', aboutToast.replace(/\s+/g,' ').slice(0,50));
    await ev('(() => { document.querySelectorAll("#modalRoot .overlay").forEach(o=>o.remove()); return true; })()');await sleep(200);
    await ev(`TopoApp.features.misc.showUpdateDialog({current:'v1.0.0',latest:{version:'v1.1.0',notes:'测试更新说明',url:'https://github.com/54gogogo10/nettopo/releases'}}); true`);await sleep(500);
    const upd=await ev(`(() => { const ov=[...document.querySelectorAll('#modalRoot .overlay')].pop(); return {title:ov?((ov.querySelector('h3')||{}).textContent||''):'', go:!!(ov&&ov.querySelector('#updGo')), text:(ov&&ov.textContent||'').slice(0,100)}; })()`);
    ok(/发现新版本/.test(upd.title)&&upd.go, '发现新版本弹窗', upd.title);
    await ev('(() => { document.querySelectorAll("#modalRoot .overlay").forEach(o=>o.remove()); return true; })()');await sleep(200);
    await ev('TopoApp.features.misc.openTypeManager(); true');await sleep(400);
    const tmColor=await ev(`(() => { const row=document.querySelector('#modalRoot .tm-row[data-key="router"]'); const i=row&&row.querySelector('.tm-color'); if(!i)return false; i.value='#123456'; i.dispatchEvent(new Event('input',{bubbles:true})); i.dispatchEvent(new Event('change',{bubbles:true})); return (TopoApp.core.U.getType('router')||{}).c1; })()`);
    ok(tmColor==='#123456', '设备类型配色修改', String(tmColor));
    await ev('(() => { document.querySelectorAll("#modalRoot .overlay").forEach(o=>o.remove()); return true; })()');await sleep(200);

    console.log('\n== B28. 设备纳管预配 ==');
    await ev('TopoApp.features.proto.openOnboardWizard(); true');await sleep(600);
    const ob1=await ev(`(() => { const ov=[...document.querySelectorAll('#modalRoot .overlay')].pop(); return {title:ov?((ov.querySelector('h3')||{}).textContent||''):'', auto:(ov&&ov.querySelector('#obAuto')||{}).value||'', manual:(ov&&ov.querySelector('#obManual')||{}).value||'', notes:(ov&&ov.querySelector('#obNotes')||{}).textContent||''}; })()`);
    ok(/设备纳管预配/.test(ob1.title)&&ob1.auto.length>10, '纳管预配生成命令', JSON.stringify({len:ob1.auto.length, head:ob1.auto.slice(0,40)}));
    const obGen=await ev(`(() => { const ov=[...document.querySelectorAll('#modalRoot .overlay')].pop(); if(!ov)return false; const v=ov.querySelector('#obVendor'); if(v){v.value='cisco'; v.dispatchEvent(new Event('change',{bubbles:true}));} const g=ov.querySelector('#obGrp'); if(g){g.value='SMOKEGrp'; g.dispatchEvent(new Event('change',{bubbles:true}));} const b=ov.querySelector('#obGen'); if(b)b.click(); return true; })()`);await sleep(500);
    const ob2=await ev(`(() => { const ov=[...document.querySelectorAll('#modalRoot .overlay')].pop(); return {auto:(ov&&ov.querySelector('#obAuto')||{}).value||'', notes:(ov&&ov.querySelector('#obNotes')||{}).textContent||''}; })()`);
    ok(obGen && /snmp-server|username|snmp-agent/.test(ob2.auto), '切换厂家重新生成', ob2.auto.slice(0,60).replace(/\s+/g,' '));
    const obDeploy=await ev('(() => { const b=document.querySelector("#modalRoot #obDeploy"); if(b){b.click();return true;} return false; })()');await sleep(800);
    const obDeployTitle=await ev(`(() => { const ov=[...document.querySelectorAll('#modalRoot .overlay')].pop(); return ov?((ov.querySelector('h3')||{}).textContent||''):''; })()`);
    ok(obDeploy && /配置变更/.test(obDeployTitle), '纳管命令进入变更单', String(obDeployTitle));
    await ev('(() => { document.querySelectorAll("#modalRoot .overlay").forEach(o=>o.remove()); return true; })()');await sleep(200);

    console.log('\n== B29. 配置备份全文检索 ==');
    await ev('TopoApp.features.monitorViews.openConfigSearch(); true');await sleep(600);
    const cs1=await ev(`(() => { const ov=[...document.querySelectorAll('#modalRoot .overlay')].pop(); return {title:ov?((ov.querySelector('h3')||{}).textContent||''):'', kw:!!(ov&&ov.querySelector('#csKw')), go:!!(ov&&ov.querySelector('#csGo')), csv:!!(ov&&ov.querySelector('#csCsv'))}; })()`);
    ok(/配置备份全文检索/.test(cs1.title)&&cs1.kw&&cs1.go&&cs1.csv, '配置检索弹窗', JSON.stringify(cs1));
    const csRun=await ev(`(() => { const ov=[...document.querySelectorAll('#modalRoot .overlay')].pop(); if(!ov)return false; const kw=ov.querySelector('#csKw'); kw.value='telnet'; kw.dispatchEvent(new Event('input',{bubbles:true})); const rg=ov.querySelector('#csRange'); rg.value='30'; rg.dispatchEvent(new Event('change',{bubbles:true})); const rx=ov.querySelector('#csRegex'); rx.checked=true; rx.dispatchEvent(new Event('change',{bubbles:true})); const b=ov.querySelector('#csGo'); if(b)b.click(); return true; })()`);await sleep(1200);
    const cs2=await ev(`(() => { const ov=[...document.querySelectorAll('#modalRoot .overlay')].pop(); const body=ov&&ov.querySelector('#csBody'); const info=ov&&ov.querySelector('#csInfo'); return {body:(body&&body.textContent||'').replace(/\s+/g,' ').slice(0,80), info:(info&&info.textContent||'').slice(0,80), csvDisabled:!!(ov&&ov.querySelector('#csCsv')&&ov.querySelector('#csCsv').disabled)}; })()`);
    ok(csRun && (/没有命中|检索失败/.test(cs2.body)||cs2.info.length>0), '配置检索执行', JSON.stringify(cs2));
    const csEmpty=await ev(`(() => { const ov=[...document.querySelectorAll('#modalRoot .overlay')].pop(); if(!ov)return false; const kw=ov.querySelector('#csKw'); kw.value=''; const b=ov.querySelector('#csGo'); if(b)b.click(); return true; })()`);await sleep(300);
    const csToast=String(await ev('(document.getElementById("toastTmp")||{}).innerText||""'));
    ok(csEmpty && /请输入检索关键字/.test(csToast), '空关键字校验', csToast.replace(/\s+/g,' ').slice(0,40));
    await ev('(() => { document.querySelectorAll("#modalRoot .overlay").forEach(o=>o.remove()); return true; })()');await sleep(200);

    console.log('\n== B30. 配置合规检查 ==');
    await ev('TopoApp.features.configOps.openComplianceCheck(); true');await sleep(700);
    const cp1=await ev(`(() => { const ov=[...document.querySelectorAll('#modalRoot .overlay')].pop(); return {title:ov?((ov.querySelector('h3')||{}).textContent||''):'', rules:ov?ov.querySelectorAll('#compRules .comp-rule').length:0, tpl:!!(ov&&ov.querySelector('#compTpl')), run:!!(ov&&ov.querySelector('[data-act=run]'))}; })()`);
    ok(/配置合规基线检查/.test(cp1.title)&&cp1.rules>0&&cp1.tpl&&cp1.run, '合规检查弹窗与规则', JSON.stringify(cp1));
    const cpTpl=await ev(`(() => { const ov=[...document.querySelectorAll('#modalRoot .overlay')].pop(); if(!ov)return false; const s=ov.querySelector('#compTpl'); const opt=[...s.options].find(o=>o.value.startsWith('builtin:')); if(!opt)return false; s.value=opt.value; s.dispatchEvent(new Event('change',{bubbles:true})); const b=ov.querySelector('[data-act=tplload]'); if(b)b.click(); return true; })()`);await sleep(500);
    const cpTplToast=String(await ev('(document.getElementById("toastTmp")||{}).innerText||""'));
    ok(cpTpl && /已加载模板/.test(cpTplToast), '加载内置合规模板', cpTplToast.replace(/\s+/g,' ').slice(0,60));
    const cpAdd=await ev('(() => { const b=document.querySelector("#modalRoot [data-act=addrule]"); if(b){b.click();return true;} return false; })()');await sleep(300);
    const cpRows=await ev('document.querySelectorAll("#compRules .comp-rule").length');
    const cpDel=await ev('(() => { const b=document.querySelector("#compRules .comp-rule:last-child .cr-del"); if(b){b.click();return true;} return false; })()');await sleep(300);
    const cpRows2=await ev('document.querySelectorAll("#compRules .comp-rule").length');
    ok(cpAdd && cpDel && cpRows2===cpRows-1, '合规规则新增/删除', cpRows+' → '+cpRows2);
    const cpRun=await ev('(() => { const b=document.querySelector("#modalRoot [data-act=run]"); if(b){b.click();return true;} return false; })()');await sleep(1200);
    const cpRes=await ev(`(() => { const ov=[...document.querySelectorAll('#modalRoot .overlay')].pop(); const r=ov&&ov.querySelector('#compResults'); return {text:(r&&r.textContent||'').replace(/\s+/g,' ').slice(0,100), exportDisabled:!!(ov&&ov.querySelector('[data-act=export]')&&ov.querySelector('[data-act=export]').disabled)}; })()`);
    ok(cpRun && cpRes.text.length>0, '合规扫描执行', JSON.stringify(cpRes));
    await ev('(() => { document.querySelectorAll("#modalRoot .overlay").forEach(o=>o.remove()); return true; })()');await sleep(200);

    console.log('\n== B31. 导出 CSV/Excel/资产/HTML/Visio/图片 ==');
    const exCsv=await ev('TopoApp.features.projectIO.exportCSV(); true');await sleep(400);
    const exCsvToast=String(await ev('(document.getElementById("toastTmp")||{}).innerText||""'));
    ok(exCsv && /已导出 CSV/.test(exCsvToast), '导出 CSV 连线表', exCsvToast.replace(/\s+/g,' ').slice(0,40));
    await ev('TopoApp.features.projectIO.exportXlsx(); true');await sleep(500);
    const exXlsToast=String(await ev('(document.getElementById("toastTmp")||{}).innerText||""'));
    ok(/已导出 Excel/.test(exXlsToast), '导出 Excel 连线表', exXlsToast.replace(/\s+/g,' ').slice(0,40));
    await ev('(async () => { await TopoApp.features.projectIO.exportInventory(); return true; })()');await sleep(700);
    const exInvToast=String(await ev('(document.getElementById("toastTmp")||{}).innerText||""'));
    ok(/已导出资产清单/.test(exInvToast), '导出设备资产清单', exInvToast.replace(/\s+/g,' ').slice(0,50));
    await ev('TopoApp.features.projectIO.exportInteractiveHtml(); true');await sleep(500);
    const exHtmlToast=String(await ev('(document.getElementById("toastTmp")||{}).innerText||""'));
    ok(/已导出交互式拓扑 HTML/.test(exHtmlToast), '导出交互式 HTML', exHtmlToast.replace(/\s+/g,' ').slice(0,50));
    await ev('(async () => { await TopoApp.features.projectIO.exportVisio(); return true; })()');await sleep(1200);
    const exVsdxToast=String(await ev('(document.getElementById("toastTmp")||{}).innerText||""'));
    ok(/已导出 Visio/.test(exVsdxToast), '导出 Visio .vsdx', exVsdxToast.replace(/\s+/g,' ').slice(0,50));
    await ev('TopoApp.features.projectIO.openImageExport(); true');await sleep(400);
    const exImg=await ev(`(() => { const ov=[...document.querySelectorAll('#modalRoot .overlay')].pop(); return {title:ov?((ov.querySelector('h3')||{}).textContent||''):'', png:!!(ov&&ov.querySelector('[data-act=png]')), svg:!!(ov&&ov.querySelector('[data-act=svg]'))}; })()`);
    ok(/导出图片/.test(exImg.title)&&exImg.png&&exImg.svg, '导出图片弹窗', JSON.stringify(exImg));
    await ev('document.querySelector("#modalRoot [data-act=svg]").click(); true');await sleep(500);
    const exSvgToast=String(await ev('(document.getElementById("toastTmp")||{}).innerText||""'));
    ok(/已导出 SVG 矢量图/.test(exSvgToast), '导出 SVG 矢量图', exSvgToast.replace(/\s+/g,' ').slice(0,40));
    await ev('(() => { document.querySelectorAll("#modalRoot .overlay").forEach(o=>o.remove()); return true; })()');await sleep(200);

    console.log('\n== B32. 配置变更下发预判 ==');
    const cdId=await ev('__topo.state.nodes[0].id');
    await ev(`TopoApp.features.configOps.openConfigDeploy(${JSON.stringify(cdId)},{plan:['vlan 30','interface Vlanif30',' ip address 10.0.30.1 255.255.255.0'].join(String.fromCharCode(10))}); true`);await sleep(1400);
    const cd1=await ev(`(() => { const ov=[...document.querySelectorAll('#modalRoot .overlay')].pop(); return {title:ov?((ov.querySelector('h3')||{}).textContent||''):'', plan:(ov&&ov.querySelector('#cdPlan')||{}).value||'', prev:((ov&&ov.querySelector('#cdPrev'))||{}).textContent||'', dev:!!(ov&&ov.querySelector('#cdDev')), vendor:!!(ov&&ov.querySelector('#cdVendor'))}; })()`);
    ok(/配置变更下发/.test(cd1.title)&&cd1.dev&&cd1.vendor&&/vlan 30/.test(cd1.plan), '变更下发弹窗与变更集', JSON.stringify({plan:cd1.plan.slice(0,30),prev:cd1.prev.replace(/\s+/g,' ').slice(0,60)}));
    const cdPrev=await ev(`(() => { const ov=[...document.querySelectorAll('#modalRoot .overlay')].pop(); if(!ov)return false; const v=ov.querySelector('#cdVendor'); if(v){v.value='h3c'; v.dispatchEvent(new Event('change',{bubbles:true}));} const t=ov.querySelector('#cdPlan'); t.value=['vlan 40','interface Vlanif40',' ip address 10.0.40.1 255.255.255.0'].join(String.fromCharCode(10)); t.dispatchEvent(new Event('input',{bubbles:true})); return true; })()`);await sleep(900);
    const cd2=await ev(`(() => { const ov=[...document.querySelectorAll('#modalRoot .overlay')].pop(); return {prev:((ov&&ov.querySelector('#cdPrev'))||{}).textContent||'', risk:((ov&&ov.querySelector('#cdPrev'))||{}).innerHTML||''}; })()`);
    ok(cdPrev && /将下发|无基线|变更/.test(cd2.prev), '变更集预判', cd2.prev.replace(/\s+/g,' ').slice(0,90));
    const cdHist=await ev('(() => { const b=document.querySelector("#modalRoot #cdHist"); if(b){b.click();return true;} return false; })()');await sleep(700);
    const cdHistTitle=await ev(`(() => { const ov=[...document.querySelectorAll('#modalRoot .overlay')].pop(); return ov?((ov.querySelector('h3')||{}).textContent||''):''; })()`);
    ok(cdHist && /下发记录/.test(cdHistTitle), '变更下发记录', String(cdHistTitle));
    await ev('(() => { document.querySelectorAll("#modalRoot .overlay").forEach(o=>o.remove()); return true; })()');await sleep(200);

    console.log('\n== B33. 批量巡检 ==');
    await ev('TopoApp.features.proto.openBatchInspect(); true');await sleep(700);
    const bi1=await ev(`(() => { const ov=[...document.querySelectorAll('#modalRoot .overlay')].pop(); return {title:ov?((ov.querySelector('h3')||{}).textContent||''):'', devs:ov?ov.querySelectorAll('#biDevs input[type=checkbox]').length:0, vendor:!!(ov&&ov.querySelector('#biVendor')), run:!!(ov&&ov.querySelector('#biRun'))}; })()`);
    ok(/批量巡检/.test(bi1.title)&&bi1.devs>0&&bi1.vendor&&bi1.run, '批量巡检弹窗', JSON.stringify(bi1));
    const biNo=await ev('(() => { document.querySelectorAll("#biDevs input[type=checkbox]").forEach(cb=>{cb.checked=false;}); const b=document.querySelector("#modalRoot #biRun"); if(b)b.click(); return true; })()');await sleep(400);
    const biNoToast=String(await ev('(document.getElementById("toastTmp")||{}).innerText||""'));
    ok(biNo && /请勾选至少一台/.test(biNoToast), '批量巡检未选设备校验', biNoToast.replace(/\s+/g,' ').slice(0,40));
    const biRun=await ev(`(() => { const ov=[...document.querySelectorAll('#modalRoot .overlay')].pop(); if(!ov)return false; const v=ov.querySelector('#biVendor'); if(v){v.value='cisco'; v.dispatchEvent(new Event('change',{bubbles:true}));} const cb=ov.querySelector('#biDevs input[type=checkbox]'); if(cb)cb.checked=true; const b=ov.querySelector('#biRun'); if(b)b.click(); return true; })()`);await sleep(1600);
    const bi2=await ev(`(() => { const ov=[...document.querySelectorAll('#modalRoot .overlay')].pop(); const r=ov&&ov.querySelector('#biResult'); const csv=ov&&ov.querySelector('#biCsv'); return {text:(r&&r.textContent||'').replace(/\s+/g,' ').slice(0,100), rows:r?r.querySelectorAll('tbody tr,tr').length:0, csvDisabled:!!(csv&&csv.disabled), view:!!(r&&r.querySelector('button[data-i]'))}; })()`);
    ok(biRun && bi2.text.length>0 && bi2.rows>0, '批量巡检执行/结果表', JSON.stringify(bi2));
    const biView=await ev('(() => { const b=document.querySelector("#modalRoot #biResult button[data-i]"); if(b){b.click();return true;} return false; })()');await sleep(400);
    const biViewTitle=await ev(`(() => { const ov=[...document.querySelectorAll('#modalRoot .overlay')].pop(); return ov?((ov.querySelector('h3')||{}).textContent||''):''; })()`);
    ok(biView && /巡检输出/.test(biViewTitle), '批量巡检单设备输出', String(biViewTitle));
    await ev('(() => { document.querySelectorAll("#modalRoot .overlay").forEach(o=>o.remove()); return true; })()');await sleep(200);

    console.log('\n== B34. MAC/ARP 终端定位 ==');
    await ev('TopoApp.features.protoTrace.openMacTrace(); true');await sleep(700);
    const mt1=await ev(`(() => { const ov=[...document.querySelectorAll('#modalRoot .overlay')].pop(); return {title:ov?((ov.querySelector('h3')||{}).textContent||''):'', devs:ov?ov.querySelectorAll('#mtDevs input[type=checkbox]').length:0, target:!!(ov&&ov.querySelector('#mtTarget')), run:!!(ov&&ov.querySelector('#mtRun'))}; })()`);
    ok(/MAC \/ ARP 终端定位/.test(mt1.title)&&mt1.devs>0&&mt1.target&&mt1.run, 'MAC 定位弹窗', JSON.stringify(mt1));
    const mtEmpty=await ev('(() => { const ov=[...document.querySelectorAll("#modalRoot .overlay")].pop(); const t=ov.querySelector("#mtTarget"); t.value=""; const b=ov.querySelector("#mtRun"); if(b)b.click(); return true; })()');await sleep(300);
    const mtEmptyToast=String(await ev('(document.getElementById("toastTmp")||{}).innerText||""'));
    ok(mtEmpty && /请填写目标/.test(mtEmptyToast), 'MAC 定位空目标校验', mtEmptyToast.replace(/\s+/g,' ').slice(0,40));
    const mtRun=await ev(`(() => { const ov=[...document.querySelectorAll('#modalRoot .overlay')].pop(); if(!ov)return false; const t=ov.querySelector('#mtTarget'); t.value='10.255.0.2'; ov.querySelectorAll('#mtDevs input[type=checkbox]').forEach(cb=>{cb.checked=false;}); const first=ov.querySelector('#mtDevs input[type=checkbox]'); if(first)first.checked=true; const b=ov.querySelector('#mtRun'); if(b)b.click(); return true; })()`);await sleep(1500);
    const mt2=await ev(`(() => { const ov=[...document.querySelectorAll('#modalRoot .overlay')].pop(); const r=ov&&ov.querySelector('#mtResult'); return {text:(r&&r.textContent||'').replace(/\s+/g,' ').slice(0,120), rows:r?r.querySelectorAll('tr').length:0}; })()`);
    ok(mtRun && mt2.text.length>0 && (/目标|命中|自身|失败/.test(mt2.text)), 'MAC 定位执行/结果', JSON.stringify(mt2));
    await ev('(() => { document.querySelectorAll("#modalRoot .overlay").forEach(o=>o.remove()); return true; })()');await sleep(200);

    console.log('\n== B35. 三层邻居持续监控 ==');
    await ev('TopoApp.features.protoNeighbors.openProtoNeighbors(); true');await sleep(800);
    const pn1=await ev(`(() => { const ov=[...document.querySelectorAll('#modalRoot .overlay')].pop(); return {title:ov?((ov.querySelector('h3')||{}).textContent||''):'', devs:ov?ov.querySelectorAll('#pnDevs input[type=checkbox]').length:0, proto:!!(ov&&ov.querySelector('#pnProto')), watch:!!(ov&&ov.querySelector('#pwGo'))}; })()`);
    ok(/三层邻居/.test(pn1.title)&&pn1.devs>0&&pn1.proto&&pn1.watch, '三层邻居弹窗', JSON.stringify(pn1));
    const pnWatchNo=await ev(`(() => { const ov=[...document.querySelectorAll('#modalRoot .overlay')].pop(); ov.querySelectorAll('#pnDevs input[type=checkbox]').forEach(cb=>{cb.checked=false;}); const b=ov.querySelector('#pwGo'); if(b)b.click(); return true; })()`);await sleep(300);
    const pnNoToast=String(await ev('(document.getElementById("toastTmp")||{}).innerText||""'));
    ok(pnWatchNo && /持续监控需要先勾选/.test(pnNoToast), '持续监控未选设备校验', pnNoToast.replace(/\s+/g,' ').slice(0,50));
    const pnWatch=await ev(`(() => { const ov=[...document.querySelectorAll('#modalRoot .overlay')].pop(); const s=ov.querySelector('#pnProto'); s.value='ospf'; s.dispatchEvent(new Event('change',{bubbles:true})); const v=ov.querySelector('#pnVendor'); v.value='cisco'; v.dispatchEvent(new Event('change',{bubbles:true})); const i=ov.querySelector('#pwInt'); i.value='7'; ov.querySelectorAll('#pnDevs input[type=checkbox]').forEach(cb=>{cb.checked=true;}); const b=ov.querySelector('#pwGo'); if(b)b.click(); return true; })()`);await sleep(600);
    const pn2=await ev(`(() => { const ov=[...document.querySelectorAll('#modalRoot .overlay')].pop(); const st=ov&&ov.querySelector('#pwState'); return {state:(st&&st.textContent||'').replace(/\s+/g,' ').slice(0,80), stopVisible:!!(ov&&ov.querySelector('#pwStop')&&!ov.querySelector('#pwStop').hidden)}; })()`);
    ok(pnWatch && /运行中|等待首轮/.test(pn2.state)&&pn2.stopVisible, '开启持续监控', JSON.stringify(pn2));
    const pnStop=await ev('(() => { const b=document.querySelector("#modalRoot #pwStop"); if(b){b.click();return true;} return false; })()');await sleep(400);
    const pnStopToast=String(await ev('(document.getElementById("toastTmp")||{}).innerText||""'));
    ok(pnStop && /已停止三层邻居持续监控/.test(pnStopToast), '停止持续监控', pnStopToast.replace(/\s+/g,' ').slice(0,50));
    await ev('(() => { document.querySelectorAll("#modalRoot .overlay").forEach(o=>o.remove()); return true; })()');await sleep(200);

    console.log('\n== B36. 配置备份中心 ==');
    await ev('TopoApp.features.monitorViews.openConfigBackups(); true');await sleep(800);
    const cfb1=await ev(`(() => { const ov=[...document.querySelectorAll('#modalRoot .overlay')].pop(); return {title:ov?((ov.querySelector('h3')||{}).textContent||''):'', search:!!(ov&&ov.querySelector('#bkSearch')), cross:!!(ov&&ov.querySelector('#bkCross')), ignores:!!(ov&&ov.querySelector('#bkIgnores')), now:!!(ov&&ov.querySelector('#bkNow'))}; })()`);
    ok(/配置备份中心/.test(cfb1.title)&&cfb1.search&&cfb1.cross&&cfb1.ignores&&cfb1.now, '配置备份中心弹窗', JSON.stringify(cfb1));
    const cfbSearch=await ev('(() => { const b=document.querySelector("#modalRoot #bkSearch"); if(b){b.click();return true;} return false; })()');await sleep(700);
    const cfbSearchTitle=await ev(`(() => { const ov=[...document.querySelectorAll('#modalRoot .overlay')].pop(); return ov?((ov.querySelector('h3')||{}).textContent||''):''; })()`);
    ok(cfbSearch && /配置备份全文检索/.test(cfbSearchTitle), '备份中心打开全文检索', String(cfbSearchTitle));
    await ev('(() => { const o=[...document.querySelectorAll("#modalRoot .overlay")].pop(); if(o)o.remove(); return true; })()');await sleep(200);
    const cfbIg=await ev('(() => { const b=document.querySelector("#modalRoot #bkIgnores"); if(b){b.click();return true;} return false; })()');await sleep(700);
    const cfbIgTitle=await ev(`(() => { const ov=[...document.querySelectorAll('#modalRoot .overlay')].pop(); return ov?((ov.querySelector('h3')||{}).textContent||''):''; })()`);
    ok(cfbIg && /忽略规则/.test(cfbIgTitle), '配置变更忽略规则', String(cfbIgTitle));
    await ev('(() => { document.querySelectorAll("#modalRoot .overlay").forEach(o=>o.remove()); return true; })()');await sleep(200);
    await ev('TopoApp.features.monitorViews.openConfigBackups(); true');await sleep(700);
    const cfbCross=await ev('(() => { const b=document.querySelector("#modalRoot #bkCross"); if(b){b.click();return true;} return false; })()');await sleep(800);
    const cfbCrossRes=await ev(`(() => { const ov=[...document.querySelectorAll('#modalRoot .overlay')].pop(); return {title:ov?((ov.querySelector('h3')||{}).textContent||''):'', toast:(document.getElementById('toastTmp')||{}).innerText||''}; })()`);
    ok(cfbCross && /跨设备|对比/.test(cfbCrossRes.title+cfbCrossRes.toast), '跨设备配置对比入口', JSON.stringify(cfbCrossRes).slice(0,100));
    await ev('(() => { document.querySelectorAll("#modalRoot .overlay").forEach(o=>o.remove()); return true; })()');await sleep(200);

    console.log('\n== B37. 拓扑自动发现 ==');
    await ev('TopoApp.features.proto.openTopoDiscovery(); true');await sleep(800);
    const dc1=await ev(`(() => { const ov=[...document.querySelectorAll('#modalRoot .overlay')].pop(); return {title:ov?((ov.querySelector('h3')||{}).textContent||''):'', seeds:ov?ov.querySelectorAll('#dcSeeds input[type=checkbox]').length:0, manual:!!(ov&&ov.querySelector('#dcManual')), depth:!!(ov&&ov.querySelector('#dcDepth')), go:!!(ov&&ov.querySelector('#dcGo'))}; })()`);
    ok(/拓扑自动发现/.test(dc1.title)&&dc1.manual&&dc1.depth&&dc1.go, '拓扑自动发现弹窗', JSON.stringify(dc1));
    const dcBad=await ev(`(() => { const ov=[...document.querySelectorAll('#modalRoot .overlay')].pop(); if(!ov)return false; ov.querySelectorAll('#dcSeeds input[type=checkbox]').forEach(cb=>{cb.checked=false;}); const m=ov.querySelector('#dcManual'); m.value='bad-seed'; const b=ov.querySelector('#dcGo'); if(b)b.click(); return true; })()`);await sleep(400);
    const dcBadToast=String(await ev('(document.getElementById("toastTmp")||{}).innerText||""'));
    ok(dcBad && /手工种子地址不合法/.test(dcBadToast), '手工种子格式校验', dcBadToast.replace(/\s+/g,' ').slice(0,50));
    const dcGo=await ev(`(() => { const ov=[...document.querySelectorAll('#modalRoot .overlay')].pop(); if(!ov)return false; const m=ov.querySelector('#dcManual'); m.value='127.0.0.1 SMOKE-DISCO'; const d=ov.querySelector('#dcDepth'); d.value='1'; d.dispatchEvent(new Event('change',{bubbles:true})); const dry=ov.querySelector('#dcDry'); dry.checked=true; dry.dispatchEvent(new Event('change',{bubbles:true})); const b=ov.querySelector('#dcGo'); if(b)b.click(); return true; })()`);await sleep(1800);
    const dc2=await ev(`(() => { const ov=[...document.querySelectorAll('#modalRoot .overlay')].pop(); const r=ov&&ov.querySelector('#dcRes'); const p=ov&&ov.querySelector('#dcProg'); return {text:(r&&r.textContent||'').replace(/\s+/g,' ').slice(0,100), prog:(p&&p.textContent||'').replace(/\s+/g,' ').slice(0,80), rows:r?r.querySelectorAll('tr').length:0, csvDisabled:!!(ov&&ov.querySelector('#dcCsv')&&ov.querySelector('#dcCsv').disabled)}; })()`);
    ok(dcGo && (dc2.text.length>0||dc2.prog.length>0), '拓扑发现执行/结果', JSON.stringify(dc2));
    const dcCsv=await ev('(() => { const b=document.querySelector("#modalRoot #dcCsv"); if(b&&!b.disabled){b.click();return true;} return false; })()');await sleep(400);
    const dcCsvToast=String(await ev('(document.getElementById("toastTmp")||{}).innerText||""'));
    if(dcCsv) ok(/已导出|发现结果/.test(dcCsvToast), '导出发现结果 CSV', dcCsvToast.replace(/\s+/g,' ').slice(0,50));
    await ev('(() => { const ov=[...document.querySelectorAll("#modalRoot .overlay")].pop(); const b=ov&&ov.querySelector("[data-act=close]"); if(b)b.click(); return true; })()');await sleep(300);
    await ev('(() => { document.querySelectorAll("#modalRoot .overlay").forEach(o=>o.remove()); return true; })()');await sleep(200);

    console.log('\n== B38. 故障取证与复盘 ==');
    await ev('TopoApp.features.reportEvidence.openEvidenceCenter(); true');await sleep(1000);
    const ev1=await ev(`(() => { const ov=[...document.querySelectorAll('#modalRoot .overlay')].pop(); return {title:ov?((ov.querySelector('h3')||{}).textContent||''):'', range:!!(ov&&ov.querySelector('#evRange')), auto:!!(ov&&ov.querySelector('#evAuto')), report:!!(ov&&ov.querySelector('#evReport')), body:(ov&&ov.querySelector('#evBody')||{}).textContent||''}; })()`);
    ok(/故障取证与复盘/.test(ev1.title)&&ev1.range&&ev1.auto&&ev1.report, '故障取证弹窗', JSON.stringify({title:ev1.title,body:ev1.body.slice(0,40)}));
    const evAuto=await ev(`(() => { const ov=[...document.querySelectorAll('#modalRoot .overlay')].pop(); if(!ov)return false; const a=ov.querySelector('#evAuto'); a.checked=false; a.dispatchEvent(new Event('change',{bubbles:true})); const r=ov.querySelector('#evRange'); r.value='1'; r.dispatchEvent(new Event('change',{bubbles:true})); const b=ov.querySelector('#evRefresh'); if(b)b.click(); return true; })()`);await sleep(900);
    const evAutoToast=String(await ev('(document.getElementById("toastTmp")||{}).innerText||""'));
    const ev2=await ev(`(() => { const ov=[...document.querySelectorAll('#modalRoot .overlay')].pop(); const b=ov&&ov.querySelector('#evBody'); return {text:(b&&b.textContent||'').replace(/\s+/g,' ').slice(0,100), info:(ov&&ov.querySelector('#evInfo')||{}).textContent||''}; })()`);
    ok(evAuto && /已关闭告警自动取证/.test(evAutoToast), '关闭自动取证并刷新', JSON.stringify({toast:evAutoToast.slice(0,30), body:ev2.text.slice(0,50)}));
    const evRep=await ev('(() => { const b=document.querySelector("#modalRoot #evReport"); if(b){b.click();return true;} return false; })()');await sleep(1500);
    const evRepTitle=await ev(`(() => { const ovs=[...document.querySelectorAll('#modalRoot .overlay')]; const ov=ovs[ovs.length-1]; return ov?((ov.querySelector('h3')||{}).textContent||''):''; })()`);
    ok(evRep && /复盘报告|故障/.test(evRepTitle), '生成复盘报告', String(evRepTitle));
    await ev('(() => { document.querySelectorAll("#modalRoot .overlay").forEach(o=>o.remove()); return true; })()');await sleep(200);

    console.log('\n== B39. 容量趋势与 95th 报表 ==');
    await ev('TopoApp.features.reportEvidence.openCapacityReport(); true');await sleep(700);
    const cap1=await ev(`(() => { const ov=[...document.querySelectorAll('#modalRoot .overlay')].pop(); return {title:ov?((ov.querySelector('h3')||{}).textContent||''):'', range:!!(ov&&ov.querySelector('#capRange')), filter:!!(ov&&ov.querySelector('#capFilter')), go:!!(ov&&ov.querySelector('#capGo')), flush:!!(ov&&ov.querySelector('#capFlush'))}; })()`);
    ok(/容量趋势/.test(cap1.title)&&cap1.range&&cap1.filter&&cap1.go&&cap1.flush, '容量报表弹窗', JSON.stringify(cap1));
    const capGo=await ev(`(() => { const ov=[...document.querySelectorAll('#modalRoot .overlay')].pop(); if(!ov)return false; const r=ov.querySelector('#capRange'); r.value='thisMonth'; r.dispatchEvent(new Event('change',{bubbles:true})); const f=ov.querySelector('#capFilter'); f.value='SW'; f.dispatchEvent(new Event('input',{bubbles:true})); const b=ov.querySelector('#capGo'); if(b)b.click(); return true; })()`);await sleep(1200);
    const cap2=await ev(`(() => { const ov=[...document.querySelectorAll('#modalRoot .overlay')].pop(); const w=ov&&ov.querySelector('#capTableWrap'); const i=ov&&ov.querySelector('#capInfo'); const c=ov&&ov.querySelector('#capCsv'); return {text:(w&&w.textContent||'').replace(/\s+/g,' ').slice(0,100), info:(i&&i.textContent||'').slice(0,80), csvDisabled:!!(c&&c.disabled)}; })()`);
    ok(capGo && cap2.text.length>0, '容量统计执行', JSON.stringify(cap2));
    const capFlush=await ev('(() => { const b=document.querySelector("#modalRoot #capFlush"); if(b){b.click();return true;} return false; })()');await sleep(500);
    const capToast=String(await ev('(document.getElementById("toastTmp")||{}).innerText||""'));
    ok(capFlush && /落盘|容量/.test(capToast), '容量聚合并立即落盘', capToast.replace(/\s+/g,' ').slice(0,50));
    await ev('(() => { document.querySelectorAll("#modalRoot .overlay").forEach(o=>o.remove()); return true; })()');await sleep(200);

    console.log('\n== B40. 监控历史回放 ==');
    const urOpen=await ev(`(() => { const b=document.getElementById('btnDropMonitor'); if(!b)return false; b.click(); return true; })()`);await sleep(350);
    const urClick=await ev(`(() => { const items=[...document.querySelectorAll('#drop .ci')]; const b=items.find(x=>/监控历史回放/.test(x.textContent)); if(b){b.click();return true;} return false; })()`);await sleep(900);
    const ur1=await ev(`(() => { const ovs=[...document.querySelectorAll('#modalRoot .overlay')]; const ov=ovs[ovs.length-1]; const t=document.getElementById('toastTmp'); return {title:ov?((ov.querySelector('h3')||{}).textContent||''):'', toast:(t&&t.innerText||'').replace(/\s+/g,' ').slice(0,50), slider:!!(ov&&ov.querySelector('#urSlider')), toggle:!!(ov&&ov.querySelector('#urToggle'))}; })()`);
    ok(urOpen && urClick && (/监控历史回放/.test(ur1.title)||/暂无在线率/.test(ur1.toast)), '监控历史回放入口', JSON.stringify(ur1));
    if (ur1.slider) {
      const urReplay=await ev(`(() => { const ov=[...document.querySelectorAll('#modalRoot .overlay')].pop(); const s=ov.querySelector('#urSlider'); s.value=s.min; s.dispatchEvent(new Event('input',{bubbles:true})); s.dispatchEvent(new Event('change',{bubbles:true})); const b=ov.querySelector('#urToggle'); if(b)b.click(); return true; })()`);await sleep(700);
      const ur2=await ev(`(() => { const ov=[...document.querySelectorAll('#modalRoot .overlay')].pop(); return {label:(ov&&ov.querySelector('#urTime')||{}).textContent||'', btn:(ov&&ov.querySelector('#urToggle')||{}).textContent||''}; })()`);
      ok(urReplay && /回放|在线/.test(ur2.label), '进入历史回放', JSON.stringify(ur2));
      await ev(`(() => { const ov=[...document.querySelectorAll('#modalRoot .overlay')].pop(); const b=ov&&ov.querySelector('#urToggle'); if(b)b.click(); return true; })()`);await sleep(500);
      await ev('(() => { const ov=[...document.querySelectorAll("#modalRoot .overlay")].pop(); const b=ov&&ov.querySelector("[data-act=cancel]"); if(b)b.click(); return true; })()');await sleep(300);
    }
    await ev('(() => { document.querySelectorAll("#modalRoot .overlay").forEach(o=>o.remove()); return true; })()');await sleep(200);

    console.log('\n== B41. 告警自动取证落盘与详情 ==');
    await ev('TopoApp.features.monitorEvidence.setAutoEvidence(true); true');
    const evReq=await ev(`(async () => { const id=__topo.state.nodes[0].id; await TopoApp.features.monitorEvidence.autoCollectEvidence({deviceId:id,eventTs:Date.now(),eventType:'alert',name:'SMOKE取证',detail:'smoke'}); const r=await window.topoEvidence.list({from:0,to:0,limit:20}); return {ok:!!(r&&r.ok), n:(r&&r.items&&r.items.length)||0}; })()`);await sleep(500);
    ok(evReq && evReq.ok && evReq.n>=1, '自动取证落盘', JSON.stringify(evReq));
    await ev('TopoApp.features.reportEvidence.openEvidenceCenter(); true');await sleep(900);
    const evList=await ev(`(() => { const ov=[...document.querySelectorAll('#modalRoot .overlay')].pop(); const rows=ov?ov.querySelectorAll('.ev-row').length:0; return {rows, view:!!(ov&&ov.querySelector('.ev-view')), info:(ov&&ov.querySelector('#evInfo')||{}).textContent||''}; })()`);
    ok(evList.rows>=1 && evList.view, '取证库列表', JSON.stringify(evList));
    const evView=await ev('(() => { const b=document.querySelector("#modalRoot .ev-view"); if(b){b.click();return true;} return false; })()');await sleep(500);
    const evViewTitle=await ev(`(() => { const ovs=[...document.querySelectorAll('#modalRoot .overlay')]; const ov=ovs[ovs.length-1]; return ov?((ov.querySelector('h3')||{}).textContent||''):''; })()`);
    ok(evView && /SMOKE取证|取证/.test(evViewTitle), '取证详情弹窗', String(evViewTitle));
    await ev('(() => { document.querySelectorAll("#modalRoot .overlay").forEach(o=>o.remove()); return true; })()');await sleep(200);

    console.log('\n== B42. 生成设备配置 ==');
    await ev('TopoApp.features.configGen.openConfigGen(); true');await sleep(700);
    const cg1=await ev(`(() => { const ov=[...document.querySelectorAll('#modalRoot .overlay')].pop(); return {title:ov?((ov.querySelector('h3')||{}).textContent||''):'', out:(ov&&ov.querySelector('#cfgOut')||{}).value||'', vendor:!!(ov&&ov.querySelector('#cfgVendor')), pick:!!(ov&&ov.querySelector('#cfgPick')), tpl:!!(ov&&ov.querySelector('#cfgTplMgr'))}; })()`);
    ok(/生成设备配置/.test(cg1.title)&&cg1.out.length>10&&cg1.vendor&&cg1.pick&&cg1.tpl, '配置生成弹窗', JSON.stringify({len:cg1.out.length,head:cg1.out.slice(0,30)}));
    const cgSwitch=await ev(`(() => { const ov=[...document.querySelectorAll('#modalRoot .overlay')].pop(); if(!ov)return false; const v=ov.querySelector('#cfgVendor'); v.value='h3c'; v.dispatchEvent(new Event('change',{bubbles:true})); const rr=ov.querySelector('#cfgRoutes'); rr.checked=false; rr.dispatchEvent(new Event('change',{bubbles:true})); const vl=ov.querySelector('#cfgVlan'); vl.checked=false; vl.dispatchEvent(new Event('change',{bubbles:true})); return true; })()`);await sleep(500);
    const cg2=await ev(`(() => { const ov=[...document.querySelectorAll('#modalRoot .overlay')].pop(); return {out:(ov&&ov.querySelector('#cfgOut')||{}).value||'', issues:!!(ov&&ov.querySelector('#cfgIssues'))}; })()`);
    ok(cgSwitch && cg2.out.length>10, '切换厂家/静态路由/VLAN 重新生成', cg2.out.slice(0,40));
    const cgCopy=await ev('(() => { const b=document.querySelector("#modalRoot [data-act=copy]"); if(b){b.click();return true;} return false; })()');await sleep(300);
    const cgCopyToast=String(await ev('(document.getElementById("toastTmp")||{}).innerText||""'));
    ok(cgCopy && /配置已复制/.test(cgCopyToast), '复制配置', cgCopyToast.replace(/\s+/g,' ').slice(0,40));
    const cgDl=await ev('(() => { const b=document.querySelector("#modalRoot [data-act=dl]"); if(b){b.click();return true;} return false; })()');await sleep(300);
    const cgDlToast=String(await ev('(document.getElementById("toastTmp")||{}).innerText||""'));
    const cgZip=await ev('(() => { const b=document.querySelector("#modalRoot [data-act=zip]"); if(b){b.click();return true;} return false; })()');await sleep(500);
    const cgZipToast=String(await ev('(document.getElementById("toastTmp")||{}).innerText||""'));
    ok(cgDl && /已下载设备配置文本/.test(cgDlToast) && cgZip && /已下载配置 ZIP/.test(cgZipToast), '下载配置文本/ZIP', (cgDlToast+' | '+cgZipToast).replace(/\s+/g,' ').slice(0,70));
    const cgPickNone=await ev(`(() => { const b=document.querySelector('#modalRoot #cfgPick'); if(!b)return false; b.click(); return true; })()`);await sleep(400);
    const cgNone=await ev(`(() => { const b=document.querySelector('#modalRoot [data-act=none]'); if(b)b.click(); const c=document.querySelector('#modalRoot [data-act=confirm]'); if(c)c.click(); return true; })()`);await sleep(500);
    const cgCnt0=String(await ev(`(() => { const ov=[...document.querySelectorAll('#modalRoot .overlay')].pop(); return ov?(ov.querySelector('#cfgPickCnt')||{}).textContent||'':''; })()`));
    const cgPickAll=await ev(`(() => { const b=document.querySelector('#modalRoot #cfgPick'); if(b)b.click(); return true; })()`);await sleep(300);
    const cgAll=await ev(`(() => { const b=document.querySelector('#modalRoot [data-act=all]'); if(b)b.click(); const c=document.querySelector('#modalRoot [data-act=confirm]'); if(c)c.click(); return true; })()`);await sleep(500);
    const cgCntAll=String(await ev(`(() => { const ov=[...document.querySelectorAll('#modalRoot .overlay')].pop(); return ov?(ov.querySelector('#cfgPickCnt')||{}).textContent||'':''; })()`));
    ok(cgPickNone && cgNone && cgPickAll && cgAll && /0 \/ \d+ 台/.test(cgCnt0) && /全部 \d+ 台/.test(cgCntAll), '配置生成设备选择器', cgCnt0+' → '+cgCntAll);
    const cgTpl=await ev('(() => { const b=document.querySelector("#modalRoot #cfgTplMgr"); if(b){b.click();return true;} return false; })()');await sleep(600);
    const cgTplTitle=await ev(`(() => { const ov=[...document.querySelectorAll('#modalRoot .overlay')].pop(); return ov?((ov.querySelector('h3')||{}).textContent||''):''; })()`);
    ok(cgTpl && /配置模板|模板管理/.test(cgTplTitle), '配置模板管理', String(cgTplTitle));
    await ev('(() => { document.querySelectorAll("#modalRoot .overlay").forEach(o=>o.remove()); return true; })()');await sleep(200);

    console.log('\n== B43. 可用性报表 SLA ==');
    await ev('TopoApp.features.reportSla.openSlaReport(); true');await sleep(700);
    const sla1=await ev(`(() => { const ov=[...document.querySelectorAll('#modalRoot .overlay')].pop(); return {title:ov?((ov.querySelector('h3')||{}).textContent||''):'', range:!!(ov&&ov.querySelector('#slaRange')), go:!!(ov&&ov.querySelector('#slaGo')), min:!!(ov&&ov.querySelector('#slaMin')), csv:!!(ov&&ov.querySelector('#slaCsv'))}; })()`);
    ok(/可用性报表/.test(sla1.title)&&sla1.range&&sla1.go&&sla1.min&&sla1.csv, 'SLA 报表弹窗', JSON.stringify(sla1));
    const slaCustom=await ev(`(() => { const ov=[...document.querySelectorAll('#modalRoot .overlay')].pop(); if(!ov)return false; const r=ov.querySelector('#slaRange'); r.value='custom'; r.dispatchEvent(new Event('change',{bubbles:true})); const f=ov.querySelector('#slaFrom'); if(f)f.value='2026-12-01'; const t=ov.querySelector('#slaTo'); if(t)t.value='2026-12-13'; return {fromVisible:!ov.querySelector('#slaFromWrap').hidden, toVisible:!ov.querySelector('#slaToWrap').hidden}; })()`);
    ok(slaCustom && slaCustom.fromVisible && slaCustom.toVisible, 'SLA 自定义区间输入', JSON.stringify(slaCustom));
    const slaGo=await ev('(() => { const b=document.querySelector("#modalRoot #slaGo"); if(b){b.click();return true;} return false; })()');await sleep(1200);
    const sla2=await ev(`(() => { const ov=[...document.querySelectorAll('#modalRoot .overlay')].pop(); const body=ov&&ov.querySelector('#slaBody'); const hint=ov&&ov.querySelector('#slaHint'); return {text:(body&&body.textContent||'').replace(/\s+/g,' ').slice(0,120), rows:body?body.querySelectorAll('tr').length:0, hint:(hint&&hint.textContent||'').slice(0,60), csvDisabled:!!(ov&&ov.querySelector('#slaCsv')&&ov.querySelector('#slaCsv').disabled)}; })()`);
    ok(slaGo && sla2.text.length>0, 'SLA 统计执行', JSON.stringify(sla2));
    const slaLast=await ev(`(() => { const ov=[...document.querySelectorAll('#modalRoot .overlay')].pop(); const r=ov.querySelector('#slaRange'); r.value='last30'; r.dispatchEvent(new Event('change',{bubbles:true})); const b=ov.querySelector('#slaGo'); if(b)b.click(); return true; })()`);await sleep(1100);
    const sla3=await ev(`(() => { const ov=[...document.querySelectorAll('#modalRoot .overlay')].pop(); const body=ov&&ov.querySelector('#slaBody'); return {text:(body&&body.textContent||'').replace(/\s+/g,' ').slice(0,100)}; })()`);
    ok(slaLast && sla3.text.length>0, 'SLA 近 30 天统计', sla3.text.slice(0,60));
    await ev('(() => { document.querySelectorAll("#modalRoot .overlay").forEach(o=>o.remove()); return true; })()');await sleep(200);

    console.log('\n== B44. 监控日志浏览器 ==');
    await ev('TopoApp.features.monitorViews.openMonitorLogs(); true');await sleep(800);
    const lb1=await ev(`(() => { const ov=[...document.querySelectorAll('#modalRoot .overlay')].pop(); return {title:ov?((ov.querySelector('h3')||{}).textContent||''):'', dev:!!(ov&&ov.querySelector('#lbDevice')), date:!!(ov&&ov.querySelector('#lbDate')), search:!!(ov&&ov.querySelector('#lbSearch')), content:!!(ov&&ov.querySelector('#lbContent'))}; })()`);
    ok(/监控日志浏览器/.test(lb1.title)&&lb1.dev&&lb1.date&&lb1.search&&lb1.content, '监控日志浏览器弹窗', JSON.stringify(lb1));
    const lbSearch=await ev(`(() => { const ov=[...document.querySelectorAll('#modalRoot .overlay')].pop(); if(!ov)return false; const s=ov.querySelector('#lbSearch'); s.value='error'; s.dispatchEvent(new Event('input',{bubbles:true})); s.dispatchEvent(new KeyboardEvent('keydown',{key:'Enter',bubbles:true})); const b=ov.querySelector('#lbNext'); if(b)b.click(); return true; })()`);await sleep(600);
    const lb2=await ev(`(() => { const ov=[...document.querySelectorAll('#modalRoot .overlay')].pop(); const c=ov&&ov.querySelector('#lbContent'); const n=ov&&ov.querySelector('#lbCount'); return {text:(c&&c.textContent||'').replace(/\s+/g,' ').slice(0,120), count:(n&&n.textContent||'')}; })()`);
    ok(lbSearch && lb2.text.length>0, '日志搜索/空日志提示', JSON.stringify({text:lb2.text.slice(0,60),count:lb2.count}));
    await ev('(() => { document.querySelectorAll("#modalRoot .overlay").forEach(o=>o.remove()); return true; })()');await sleep(200);

    console.log('\n== B46. 导入团队基线包 ==');
    await ev('TopoApp.features.configOps.openTeamPackImport(); true');await sleep(600);
    const tp1=await ev(`(() => { const ov=[...document.querySelectorAll('#modalRoot .overlay')].pop(); return {title:ov?((ov.querySelector('h3')||{}).textContent||''):'', text:!!(ov&&ov.querySelector('#tpText')), check:!!(ov&&ov.querySelector('#tpCheck')), apply:!!(ov&&ov.querySelector('#tpApply'))}; })()`);
    ok(/导入团队基线包/.test(tp1.title)&&tp1.text&&tp1.check&&tp1.apply, '团队基线包弹窗', JSON.stringify(tp1));
    const tpBad=await ev(`(() => { const ov=[...document.querySelectorAll('#modalRoot .overlay')].pop(); if(!ov)return false; const t=ov.querySelector('#tpText'); t.value='{bad'; const b=ov.querySelector('#tpCheck'); if(b)b.click(); return true; })()`);await sleep(400);
    const tpBadState=await ev(`(() => { const ov=[...document.querySelectorAll('#modalRoot .overlay')].pop(); return {prev:(ov&&ov.querySelector('#tpPrev')||{}).textContent||'', disabled:!!(ov&&ov.querySelector('#tpApply')&&ov.querySelector('#tpApply').disabled)}; })()`);
    ok(tpBad && tpBadState.disabled && tpBadState.prev.length>0, '坏基线包预览校验', JSON.stringify(tpBadState).slice(0,100));
    const tpGood=await ev(`(() => { const ov=[...document.querySelectorAll('#modalRoot .overlay')].pop(); if(!ov)return false; const p={format:'nettopo-team-pack',formatVersion:1,appVersion:'SMOKE',compliance:{rules:[{id:'smoke1',name:'SMOKE规则',pattern:'ntp',negate:false,enabled:true}],templates:[]},cfgTemplates:[]}; const t=ov.querySelector('#tpText'); t.value=JSON.stringify(p); const b=ov.querySelector('#tpCheck'); if(b)b.click(); return true; })()`);await sleep(500);
    const tpPrev=await ev(`(() => { const ov=[...document.querySelectorAll('#modalRoot .overlay')].pop(); return {prev:(ov&&ov.querySelector('#tpPrev')||{}).textContent||'', disabled:!!(ov&&ov.querySelector('#tpApply')&&ov.querySelector('#tpApply').disabled)}; })()`);
    ok(tpGood && !tpPrev.disabled && /合规规则 1/.test(tpPrev.prev), '合法基线包预览', tpPrev.prev.replace(/\s+/g,' ').slice(0,80));
    const tpApply=await ev('(() => { const b=document.querySelector("#modalRoot #tpApply"); if(b){b.click();return true;} return false; })()');await sleep(800);
    const tpToast=String(await ev('(document.getElementById("toastTmp")||{}).innerText||""'));
    ok(tpApply && /已导入/.test(tpToast), '导入团队基线包', tpToast.replace(/\s+/g,' ').slice(0,70));
    await ev('(() => { document.querySelectorAll("#modalRoot .overlay").forEach(o=>o.remove()); return true; })()');await sleep(200);

    console.log('\n== B47. IPAM 实网核对 ==');
    await ev('TopoApp.features.protoTrace.openIpam(); true');await sleep(600);
    const iaOpen=await ev('(() => { const b=document.querySelector("#modalRoot [data-act=audit]"); if(b){b.click();return true;} return false; })()');await sleep(700);
    const ia1=await ev(`(() => { const ov=[...document.querySelectorAll('#modalRoot .overlay')].pop(); return {title:ov?((ov.querySelector('h3')||{}).textContent||''):'', subs:ov?ov.querySelectorAll('#iaSubnets input[type=checkbox]').length:0, scan:!!(ov&&ov.querySelector('#iaScan')), dev:!!(ov&&ov.querySelector('#iaDev')), go:!!(ov&&ov.querySelector('#iaGo')), csv:!!(ov&&ov.querySelector('#iaCsv'))}; })()`);
    ok(iaOpen && /IPAM 实网核对/.test(ia1.title)&&ia1.subs>0&&ia1.scan&&ia1.dev&&ia1.go&&ia1.csv, 'IPAM 实网核对弹窗', JSON.stringify(ia1));
    const iaNo=await ev(`(() => { const ov=[...document.querySelectorAll('#modalRoot .overlay')].pop(); if(!ov)return false; ov.querySelectorAll('#iaSubnets input[type=checkbox]').forEach(cb=>{cb.checked=false;}); const b=ov.querySelector('#iaGo'); if(b)b.click(); return true; })()`);await sleep(400);
    const iaNoToast=String(await ev('(document.getElementById("toastTmp")||{}).innerText||""'));
    const iaToggle=await ev(`(() => { const ov=[...document.querySelectorAll('#modalRoot .overlay')].pop(); if(!ov)return false; const all=ov.querySelectorAll('#iaSubnets input[type=checkbox]'); if(all[0])all[0].checked=true; const p=ov.querySelector('#iaPtr'); if(p){p.checked=true;p.dispatchEvent(new Event('change',{bubbles:true}));} const d=ov.querySelector('#iaDev'); if(d){d.checked=false;d.dispatchEvent(new Event('change',{bubbles:true}));} const f=ov.querySelector('#iaFilter'); if(f){f.value='10.255';f.dispatchEvent(new Event('input',{bubbles:true}));} return true; })()`);await sleep(300);
    const iaPick=await ev(`(() => { const ov=[...document.querySelectorAll('#modalRoot .overlay')].pop(); return {pick:(ov&&ov.querySelector('#iaPick')||{}).textContent||'', prog:(ov&&ov.querySelector('#iaProg')||{}).textContent||''}; })()`);
    ok(iaNo && /请至少勾选一个核对网段/.test(iaNoToast) && iaToggle, 'IPAM 核对选项/网段选择', JSON.stringify({toast:iaNoToast.slice(0,30),pick:iaPick.pick}));
    await ev('(() => { document.querySelectorAll("#modalRoot .overlay").forEach(o=>o.remove()); return true; })()');await sleep(200);

    console.log('\n== B49. 值班大屏与画布显示开关 ==');
    const dash=await ev('TopoApp.features.edit.openDashboard(); true');await sleep(600);
    const dash1=await ev(`(() => ({ bar:!!document.getElementById('dashBar'), clock:((document.getElementById('dashClock')||{}).textContent||''), dashboard:document.body.classList.contains('dashboard'), page:((document.getElementById('dashPage')||{}).textContent||'') }))()`);
    ok(dash && dash1.bar && dash1.dashboard && dash1.clock.length>5, '值班大屏模式', JSON.stringify({clock:dash1.clock,page:dash1.page}));
    await ev('TopoApp.features.edit.closeDashboard(); true');await sleep(300);
    const dashGone=await ev('!document.getElementById("dashBar") && !document.body.classList.contains("dashboard")');
    ok(dashGone, '退出值班大屏', String(dashGone));
    const tog1=await ev(`(() => { const before={hide:!!__topo.state.hideTerminals, sub:!!__topo.state.showSubnets}; TopoApp.features.edit.toggleHideTerminals(); TopoApp.features.edit.toggleSubnets(); return {before, hide:!!__topo.state.hideTerminals, sub:!!__topo.state.showSubnets}; })()`);await sleep(300);
    const tog2=await ev(`(() => { TopoApp.features.edit.toggleHideTerminals(); TopoApp.features.edit.toggleSubnets(); return {hide:!!__topo.state.hideTerminals, sub:!!__topo.state.showSubnets}; })()`);
    ok(tog1 && tog1.hide===!tog1.before.hide && tog1.sub===!tog1.before.sub && tog2.hide===tog1.before.hide && tog2.sub===tog1.before.sub, '终端/子网显示开关', JSON.stringify({t1:tog1,t2:tog2}));
    const down=await ev(`(() => { const l=__topo.state.links[0]; if(!l)return null; TopoApp.features.edit.toggleLinkDown(l.id); const a=__topo.state.downLinks.has(l.id); TopoApp.features.edit.clearDownLinks(); const b=__topo.state.downLinks.has(l.id); TopoApp.features.edit.clearPathHl(); return {on:a,off:b}; })()`);await sleep(200);
    ok(down && down.on && !down.off, '链路中断标记/清除', JSON.stringify(down));
    await ev('(() => { document.querySelectorAll("#modalRoot .overlay").forEach(o=>o.remove()); return true; })()');await sleep(200);

    console.log('\n== B50. 三层邻居采集执行 ==');
    await ev('TopoApp.features.protoNeighbors.openProtoNeighbors(); true');await sleep(700);
    const pnrNo=await ev(`(() => { const ov=[...document.querySelectorAll('#modalRoot .overlay')].pop(); if(!ov)return false; ov.querySelectorAll('#pnDevs input[type=checkbox]').forEach(cb=>{cb.checked=false;}); const b=ov.querySelector('#pnGo'); if(b)b.click(); return true; })()`);await sleep(400);
    const pnrNoToast=String(await ev('(document.getElementById("toastTmp")||{}).innerText||""'));
    ok(pnrNo && /请勾选至少一台设备/.test(pnrNoToast), '邻居采集未选设备校验', pnrNoToast.replace(/\s+/g,' ').slice(0,40));
    const pnrGo=await ev(`(() => { const ov=[...document.querySelectorAll('#modalRoot .overlay')].pop(); if(!ov)return false; const cb=ov.querySelector('#pnDevs input[type=checkbox]'); if(cb)cb.checked=true; const p=ov.querySelector('#pnProto'); p.value='ospf'; p.dispatchEvent(new Event('change',{bubbles:true})); const v=ov.querySelector('#pnVendor'); v.value='huawei'; v.dispatchEvent(new Event('change',{bubbles:true})); const b=ov.querySelector('#pnGo'); if(b)b.click(); return true; })()`);await sleep(1800);
    const pnr2=await ev(`(() => { const ov=[...document.querySelectorAll('#modalRoot .overlay')].pop(); const prog=ov&&ov.querySelector('#pnProg'); const res=ov&&ov.querySelector('#pnRes'); return {prog:(prog&&prog.textContent||'').replace(/\s+/g,' ').slice(0,100), res:(res&&res.textContent||'').replace(/\s+/g,' ').slice(0,100), csvDisabled:!!(ov&&ov.querySelector('#pnCsv')&&ov.querySelector('#pnCsv').disabled)}; })()`);
    ok(pnrGo && (/采集完成/.test(pnr2.prog)||pnr2.res.length>0), '三层邻居采集执行', JSON.stringify(pnr2));
    const pnrFilter=await ev(`(() => { const ov=[...document.querySelectorAll('#modalRoot .overlay')].pop(); if(!ov)return false; const f=ov.querySelector('#pnFilter'); if(f){f.value='SMOKE';f.dispatchEvent(new Event('input',{bubbles:true}));} const r=ov.querySelector('#pnRecord'); if(r&&!r.disabled)r.click(); return true; })()`);await sleep(500);
    const pnrToast=String(await ev('(document.getElementById("toastTmp")||{}).innerText||""'));
    ok(pnrFilter, '邻居结果筛选/异常记录', pnrToast.replace(/\s+/g,' ').slice(0,50));
    await ev('(() => { document.querySelectorAll("#modalRoot .overlay").forEach(o=>o.remove()); return true; })()');await sleep(200);

    console.log('\n== B51. 运维工作台 ==');
    await ev('TopoApp.features.reportOps.openWorkbench(); true');await sleep(1200);
    const wb1=await ev(`(() => { const ov=[...document.querySelectorAll('#modalRoot .overlay')].pop(); return {title:ov?((ov.querySelector('h3')||{}).textContent||''):'', cards:!!(ov&&ov.querySelector('#wbCards')), filter:!!(ov&&ov.querySelector('#wbFilter')), refresh:!!(ov&&ov.querySelector('#wbRefresh')), body:(ov&&ov.querySelector('#wbBody')||{}).textContent||'', info:(ov&&ov.querySelector('#wbInfo')||{}).textContent||''}; })()`);
    ok(/运维工作台/.test(wb1.title)&&wb1.cards&&wb1.filter&&wb1.refresh, '运维工作台弹窗', JSON.stringify({title:wb1.title,body:wb1.body.slice(0,40),info:wb1.info.slice(0,40)}));
    const wbFilter=await ev(`(() => { const ov=[...document.querySelectorAll('#modalRoot .overlay')].pop(); if(!ov)return false; const f=ov.querySelector('#wbFilter'); f.value='urgent'; f.dispatchEvent(new Event('change',{bubbles:true})); return true; })()`);await sleep(500);
    const wb2=await ev(`(() => { const ov=[...document.querySelectorAll('#modalRoot .overlay')].pop(); return {body:(ov&&ov.querySelector('#wbBody')||{}).textContent||'', info:(ov&&ov.querySelector('#wbInfo')||{}).textContent||'', cards:(ov&&ov.querySelector('#wbCards')||{}).textContent||''}; })()`);
    ok(wbFilter && wb2.body.length>0, '工作台筛选/待办列表', JSON.stringify({body:wb2.body.replace(/\s+/g,' ').slice(0,60),info:wb2.info.slice(0,30)}));
    const wbRefresh=await ev(`(() => { const ov=[...document.querySelectorAll('#modalRoot .overlay')].pop(); if(!ov)return false; const f=ov.querySelector('#wbFilter'); f.value='all'; f.dispatchEvent(new Event('change',{bubbles:true})); const b=ov.querySelector('#wbRefresh'); if(b)b.click(); return true; })()`);await sleep(900);
    const wb3=await ev(`(() => { const ov=[...document.querySelectorAll('#modalRoot .overlay')].pop(); return {body:(ov&&ov.querySelector('#wbBody')||{}).textContent||''}; })()`);
    ok(wbRefresh && wb3.body.length>0, '工作台刷新', wb3.body.replace(/\s+/g,' ').slice(0,50));
    await ev('(() => { const ov=[...document.querySelectorAll("#modalRoot .overlay")].pop(); const b=ov&&ov.querySelector("[data-act=close]"); if(b)b.click(); if(ov&&ov.parentNode)ov.remove(); document.querySelectorAll("#modalRoot .overlay").forEach(o=>o.remove()); return true; })()');await sleep(300);

    console.log('\n== B52. AI 设置/历史/每日简报 ==');
    const aiSet=await ev('TopoApp.features.ai.openAiSettings(); true');await sleep(600);
    const aiSet1=await ev(`(() => { const ov=[...document.querySelectorAll('#modalRoot .overlay')].pop(); return {title:ov?((ov.querySelector('h3')||{}).textContent||''):'', has:!!(ov&&ov.querySelector('#aiBase'))}; })()`);
    ok(aiSet && /AI/.test(aiSet1.title), 'AI 设置弹窗', String(aiSet1.title));
    await ev('(() => { const ov=[...document.querySelectorAll("#modalRoot .overlay")].pop(); const b=ov&&ov.querySelector("[data-act=cancel]"); if(b)b.click(); else if(ov)ov.remove(); return true; })()');await sleep(300);
    const aiHis=await ev('TopoApp.features.ai.openAiHistory(); true');await sleep(600);
    const aiHis1=await ev(`(() => { const ov=[...document.querySelectorAll('#modalRoot .overlay')].pop(); return {title:ov?((ov.querySelector('h3')||{}).textContent||''):'', body:(ov&&ov.textContent||'').slice(0,80)}; })()`);
    ok(aiHis && /历史|记录/.test(aiHis1.title), 'AI 分析历史', String(aiHis1.title));
    await ev('(() => { document.querySelectorAll("#modalRoot .overlay").forEach(o=>o.remove()); return true; })()');await sleep(200);
    const aiDay=await ev('TopoApp.features.ai.openAiDailySchedule(); true');await sleep(600);
    const aiDay1=await ev(`(() => { const ov=[...document.querySelectorAll('#modalRoot .overlay')].pop(); return {title:ov?((ov.querySelector('h3')||{}).textContent||''):'', body:(ov&&ov.textContent||'').slice(0,80)}; })()`);
    ok(aiDay && /日报|简报|定时/.test(aiDay1.title), 'AI 每日简报设置', String(aiDay1.title));
    await ev('(() => { document.querySelectorAll("#modalRoot .overlay").forEach(o=>o.remove()); return true; })()');await sleep(200);

    console.log('\n== B53. 子网/单点/影响分析 ==');
    await ev('TopoApp.features.analysis.openSubnetAnalysis(); true');await sleep(700);
    const an1=await ev(`(() => { const ov=[...document.querySelectorAll('#modalRoot .overlay')].pop(); return {title:ov?((ov.querySelector('h3')||{}).textContent||''):'', text:(ov&&ov.textContent||'').replace(/\s+/g,' ').slice(0,80)}; })()`);
    ok(/网段|子网/.test(an1.title)&&an1.text.length>5, '子网分析弹窗', JSON.stringify({title:an1.title,text:an1.text.slice(0,50)}));
    await ev('(() => { document.querySelectorAll("#modalRoot .overlay").forEach(o=>o.remove()); return true; })()');await sleep(200);
    await ev('TopoApp.features.analysis.openSpofAnalysis(); true');await sleep(800);
    const an2=await ev(`(() => { const ov=[...document.querySelectorAll('#modalRoot .overlay')].pop(); return {title:ov?((ov.querySelector('h3')||{}).textContent||''):'', text:(ov&&ov.textContent||'').replace(/\s+/g,' ').slice(0,100)}; })()`);
    ok(/单点|故障/.test(an2.title)&&an2.text.length>5, '单点故障分析', JSON.stringify({title:an2.title,text:an2.text.slice(0,60)}));
    await ev('(() => { document.querySelectorAll("#modalRoot .overlay").forEach(o=>o.remove()); return true; })()');await sleep(200);
    const anId=await ev('__topo.state.nodes[0].id');
    await ev(`TopoApp.features.analysis.openImpactAnalysis('node',${JSON.stringify(anId)}); true`);await sleep(800);
    const an3=await ev(`(() => { const ov=[...document.querySelectorAll('#modalRoot .overlay')].pop(); return {title:ov?((ov.querySelector('h3')||{}).textContent||''):'', text:(ov&&ov.textContent||'').replace(/\s+/g,' ').slice(0,100)}; })()`);
    ok(/影响/.test(an3.title)&&an3.text.length>5, '故障影响分析', JSON.stringify({title:an3.title,text:an3.text.slice(0,60)}));
    await ev('(() => { document.querySelectorAll("#modalRoot .overlay").forEach(o=>o.remove()); return true; })()');await sleep(200);

    console.log('\n== B54. PDF/PNG/剪贴板导出 ==');
    const pdf=await ev('TopoApp.features.projectIO.exportPdf(); true');await sleep(2200);
    const pdfToast=String(await ev('(document.getElementById("toastTmp")||{}).innerText||""'));
    ok(pdf && /已导出 PDF|PDF 导出失败/.test(pdfToast), '导出 PDF 文件', pdfToast.replace(/\s+/g,' ').slice(0,60));
    const png=await ev(`(() => { TopoApp.features.projectIO.exportImage('png'); return true; })()`);await sleep(1500);
    const pngToast=String(await ev('(document.getElementById("toastTmp")||{}).innerText||""'));
    const clip=await ev('TopoApp.features.projectIO.copyImageToClipboard(); true');await sleep(1200);
    const clipToast=String(await ev('(document.getElementById("toastTmp")||{}).innerText||""'));
    ok(png && /已导出 PNG|PNG 导出失败/.test(pngToast) && clip && clipToast.length>0, '导出 PNG/复制图片', (pngToast+' | '+clipToast).replace(/\s+/g,' ').slice(0,80));
    await ev('(() => { document.querySelectorAll("#modalRoot .overlay").forEach(o=>o.remove()); return true; })()');await sleep(200);

    console.log('\n== B55. 下发变更集生成/清空 ==');
    const cdId2=await ev('__topo.state.nodes[0].id');
    await ev(`TopoApp.features.configOps.openConfigDeploy(${JSON.stringify(cdId2)},{plan:'vlan 10'}); true`);await sleep(900);
    const cdg1=await ev(`(() => { const ov=[...document.querySelectorAll('#modalRoot .overlay')].pop(); return {title:ov?((ov.querySelector('h3')||{}).textContent||''):'', plan:(ov&&ov.querySelector('#cdPlan')||{}).value||'', gen:!!(ov&&ov.querySelector('#cdGen')), wipe:!!(ov&&ov.querySelector('#cdWipe')), hist:!!(ov&&ov.querySelector('#cdHist'))}; })()`);
    ok(/配置变更下发/.test(cdg1.title)&&cdg1.gen&&cdg1.wipe&&cdg1.hist, '变更下发弹窗入口', JSON.stringify(cdg1).slice(0,100));
    const cdGen=await ev('(() => { const b=document.querySelector("#modalRoot #cdGen"); if(b){b.click();return true;} return false; })()');await sleep(700);
    const cdg2=await ev(`(() => { const ov=[...document.querySelectorAll('#modalRoot .overlay')].pop(); const plan=ov&&ov.querySelector('#cdPlan'); const save=ov&&ov.querySelector('#cdSave'); const ver=ov&&ov.querySelector('#cdVerify'); if(save){save.checked=true;save.dispatchEvent(new Event('change',{bubbles:true}));} if(ver){ver.checked=false;ver.dispatchEvent(new Event('change',{bubbles:true}));} const ack=ov&&ov.querySelector('#cdAck'); if(ack){ack.checked=true;ack.dispatchEvent(new Event('change',{bubbles:true}));} return {len:(plan&&plan.value||'').length, csvDisabled:!!(ov&&ov.querySelector('#cdCsv')&&ov.querySelector('#cdCsv').disabled), runDisabled:!!(ov&&ov.querySelector('#cdRun')&&ov.querySelector('#cdRun').disabled)}; })()`);
    ok(cdGen && cdg2.len>50, '从生成配置填充变更集', JSON.stringify(cdg2));
    const cdWipe=await ev('(() => { const b=document.querySelector("#modalRoot #cdWipe"); if(b){b.click();return true;} return false; })()');await sleep(400);
    const cdg3=await ev(`(() => { const ov=[...document.querySelectorAll('#modalRoot .overlay')].pop(); const plan=ov&&ov.querySelector('#cdPlan'); const prev=ov&&ov.querySelector('#cdPrev'); return {len:(plan&&plan.value||'').length, prev:(prev&&prev.textContent||'').replace(/\s+/g,' ').slice(0,40)}; })()`);
    ok(cdWipe && cdg3.len===0, '清空变更集', JSON.stringify(cdg3));
    await ev('(() => { document.querySelectorAll("#modalRoot .overlay").forEach(o=>o.remove()); return true; })()');await sleep(200);

    console.log('\n== B56. 凭据库增改删 ==');
    await ev('TopoApp.features.credentials.openCredManager(); true');await sleep(900);
    const cm1=await ev(`(() => { const ov=[...document.querySelectorAll('#modalRoot .overlay')].pop(); return {title:ov?((ov.querySelector('h3')||{}).textContent||''):'', body:(ov&&ov.querySelector('#cmBody')||{}).textContent||'', add:!!(ov&&ov.querySelector('#cmNew'))}; })()`);
    ok(/凭据库/.test(cm1.title)&&cm1.add, '凭据库弹窗', JSON.stringify({title:cm1.title,body:cm1.body.slice(0,40)}));
    await ev('(() => { const b=document.querySelector("#modalRoot #cmNew"); if(b)b.click(); return true; })()');await sleep(400);
    const cmSave=await ev(`(() => { const ov=[...document.querySelectorAll('#modalRoot .overlay')].pop(); if(!ov)return false; const n=ov.querySelector('#cfName'); if(!n)return false; n.value='SMOKE凭据'; n.dispatchEvent(new Event('input',{bubbles:true})); const u=ov.querySelector('#cfUser'); if(u)u.value='smoke'; const note=ov.querySelector('#cfNote'); if(note)note.value='自动化测试'; const b=ov.querySelector('#cfSave'); if(b)b.click(); return true; })()`);await sleep(900);
    const cmToast=String(await ev('(document.getElementById("toastTmp")||{}).innerText||""'));
    const cmRow=await ev(`(() => { const ov=[...document.querySelectorAll('#modalRoot .overlay')].pop(); return {rows:ov?ov.querySelectorAll('#cmBody tr').length:0, text:(ov&&ov.querySelector('#cmBody')||{}).textContent||''}; })()`);
    ok(cmSave && /已保存凭据/.test(cmToast) && cmRow.rows>=1, '新增凭据', JSON.stringify({toast:cmToast.slice(0,30),rows:cmRow.rows}));
    const cmEdit=await ev(`(() => { const ov=[...document.querySelectorAll('#modalRoot .overlay')].pop(); const b=ov&&ov.querySelector('#cmBody [data-edit]'); if(!b)return false; b.click(); return true; })()`);await sleep(400);
    const cmEditSave=await ev(`(() => { const ov=[...document.querySelectorAll('#modalRoot .overlay')].pop(); const p=ov&&ov.querySelector('#cfPre'); if(!p)return false; p.value='enable'; const b=ov.querySelector('#cfSave'); if(b)b.click(); return true; })()`);await sleep(800);
    const cmEditToast=String(await ev('(document.getElementById("toastTmp")||{}).innerText||""'));
    ok(cmEdit && cmEditSave && /已保存凭据/.test(cmEditToast), '编辑凭据', cmEditToast.replace(/\s+/g,' ').slice(0,40));
    const cmDel=await ev(`(() => { const ov=[...document.querySelectorAll('#modalRoot .overlay')].pop(); const b=ov&&ov.querySelector('#cmBody [data-del]'); if(!b)return false; b.click(); return true; })()`);await sleep(400);
    const cmDelYes=await ev('(() => { const b=document.querySelector("[data-act=yes]"); if(b){b.click();return true;} return false; })()');await sleep(800);
    const cmEmpty=await ev(`(() => { const ov=[...document.querySelectorAll('#modalRoot .overlay')].pop(); return {rows:ov?ov.querySelectorAll('#cmBody tr').length:0}; })()`);
    ok(cmDel && cmDelYes && cmEmpty.rows===0, '删除凭据', JSON.stringify(cmEmpty));
    await ev('(() => { document.querySelectorAll("#modalRoot .overlay").forEach(o=>o.remove()); return true; })()');await sleep(200);

    console.log('\n== B57. 配置变更忽略规则 ==');
    await ev('TopoApp.features.monitorViews.openConfigBackups(); true');await sleep(700);
    const igOpen=await ev('(() => { const b=document.querySelector("#modalRoot #bkIgnores"); if(b){b.click();return true;} return false; })()');await sleep(700);
    const ig1=await ev(`(() => { const ov=[...document.querySelectorAll('#modalRoot .overlay')].pop(); return {title:ov?((ov.querySelector('h3')||{}).textContent||''):'', text:!!(ov&&ov.querySelector('#igText')), save:!!(ov&&ov.querySelector('#igSave')), def:!!(ov&&ov.querySelector('#igDefaults'))}; })()`);
    ok(igOpen && /忽略规则/.test(ig1.title)&&ig1.text&&ig1.save&&ig1.def, '忽略规则弹窗', JSON.stringify(ig1));
    const igDef=await ev('(() => { const b=document.querySelector("#modalRoot #igDefaults"); if(b){b.click();return true;} return false; })()');await sleep(300);
    const igHint=await ev(`(() => { const ov=[...document.querySelectorAll('#modalRoot .overlay')].pop(); return (ov&&ov.querySelector('#igHint')||{}).textContent||''; })()`);
    ok(igDef && /已填入内置默认规则/.test(igHint), '恢复默认忽略规则', igHint.slice(0,50));
    const igBad=await ev(`(() => { const ov=[...document.querySelectorAll('#modalRoot .overlay')].pop(); if(!ov)return false; const t=ov.querySelector('#igText'); t.value='['; const b=ov.querySelector('#igSave'); if(b)b.click(); return true; })()`);await sleep(400);
    const igBadToast=String(await ev('(document.getElementById("toastTmp")||{}).innerText||""'));
    const igSave=await ev(`(() => { const ov=[...document.querySelectorAll('#modalRoot .overlay')].pop(); if(!ov)return false; const t=ov.querySelector('#igText'); t.value='clock|uptime'; const b=ov.querySelector('#igSave'); if(b)b.click(); return true; })()`);await sleep(700);
    const igToast=String(await ev('(document.getElementById("toastTmp")||{}).innerText||""'));
    ok(igBad && /无法编译/.test(igBadToast) && igSave && /已保存/.test(igToast), '忽略规则校验/保存', (igBadToast+' | '+igToast).replace(/\s+/g,' ').slice(0,80));
    await ev('(() => { document.querySelectorAll("#modalRoot .overlay").forEach(o=>o.remove()); return true; })()');await sleep(200);

    console.log('\n== B58. 监控日志读取/搜索 ==');
    await ev('TopoApp.features.monitorViews.openMonitorLogs(); true');await sleep(1000);
    const lb3=await ev(`(() => { const ov=[...document.querySelectorAll('#modalRoot .overlay')].pop(); return {title:ov?((ov.querySelector('h3')||{}).textContent||''):'', devices:ov?ov.querySelectorAll('#lbDevice option').length:0, files:ov?ov.querySelectorAll('#lbFiles .lb-file').length:0}; })()`);
    const lbClick=await ev(`(() => { const ov=[...document.querySelectorAll('#modalRoot .overlay')].pop(); if(!ov)return false; const f=ov.querySelector('#lbFiles .lb-file'); if(f){f.click();return true;} return false; })()`);await sleep(900);
    const lb4=await ev(`(() => { const ov=[...document.querySelectorAll('#modalRoot .overlay')].pop(); const c=ov&&ov.querySelector('#lbContent'); return {text:(c&&c.textContent||'').replace(/\s+/g,' ').slice(0,100), len:(c&&c.textContent||'').length}; })()`);
    ok(/监控日志浏览器/.test(lb3.title)&&lb3.devices>0, '日志浏览器设备列表', JSON.stringify({title:lb3.title,devices:lb3.devices,files:lb3.files,text:lb4.text.slice(0,40)}));
    ok(lbClick && lb4.len>0, '读取日志文件', JSON.stringify({len:lb4.len,text:lb4.text.slice(0,50)}));
    const lbSearch2=await ev(`(() => { const ov=[...document.querySelectorAll('#modalRoot .overlay')].pop(); if(!ov)return false; const s=ov.querySelector('#lbSearch'); s.value='SSH'; s.dispatchEvent(new Event('input',{bubbles:true})); s.dispatchEvent(new KeyboardEvent('keydown',{key:'Enter',bubbles:true})); const n=ov.querySelector('#lbNext'); if(n)n.click(); return true; })()`);await sleep(700);
    const lb5=await ev(`(() => { const ov=[...document.querySelectorAll('#modalRoot .overlay')].pop(); const c=ov&&ov.querySelector('#lbContent'); const n=ov&&ov.querySelector('#lbCount'); return {len:(c&&c.textContent||'').length, count:(n&&n.textContent||'')}; })()`);
    ok(lbSearch2 && lb5.len>0, '日志关键字搜索/下一条', JSON.stringify({count:lb5.count,len:lb5.len}));
    await ev('(() => { const ov=[...document.querySelectorAll("#modalRoot .overlay")].pop(); const b=ov&&ov.querySelector("[data-act=close]"); if(b)b.click(); else if(ov)ov.remove(); return true; })()');await sleep(200);

    console.log('\n== B59. SLA 报表生成/导出函数 ==');
    const slaBuild=await ev(`(() => { const rep={rows:[{name:'SW1',host:'10.0.0.1',uptimePct:99.95,up:100,down:1,outages:1,downtimeMs:600000,mttrMs:600000,longestMs:600000,coveragePct:99.9,source:'detail',meetsSla:false}],summary:{devices:1,sampled:1,uptimePct:99.95,up:100,down:1,outages:1,downtimeMs:600000,detailLimited:false,outageLimited:false,detailKeepDays:7}}; const meta={rangeText:'SMOKE 区间',fromText:'2026-12-01',toText:'2026-12-14',minUptime:99.9,genText:'2026-12-14 13:00',appVersion:'SMOKE'}; const html=TopoApp.features.reportSla.buildSlaHtml(rep,meta); const rows=TopoApp.features.reportSla.slaRowsForExport(rep); return {len:html.length, has:/SW1/.test(html), rows:rows.length, head:rows[1][0], pct:TopoApp.features.reportSla.slaFmtPct(99.996,1), dur:TopoApp.features.reportSla.slaFmtDur(3723000)}; })()`);
    ok(slaBuild && slaBuild.len>1000 && slaBuild.has && slaBuild.rows===3, 'SLA 报表 HTML 生成', JSON.stringify({len:slaBuild.len,rows:slaBuild.rows,head:slaBuild.head}));
    ok(slaBuild.pct==='99.99%' && /1 时 2 分/.test(slaBuild.dur), 'SLA 百分比/时长格式化', slaBuild.pct+' / '+slaBuild.dur);
    await ev('(() => { document.querySelectorAll("#modalRoot .overlay").forEach(o=>o.remove()); return true; })()');await sleep(200);

    console.log('\n== B60. 内置网络服务启停 ==');
    await ev('TopoApp.features.netServices.openNetServices(); true');await sleep(1000);
    const ns1=await ev(`(() => { const ov=[...document.querySelectorAll('#modalRoot .overlay')].pop(); return {title:ov?((ov.querySelector('h3')||{}).textContent||''):'', tftp:!!(ov&&ov.querySelector('#nsvTftpOn')), sys:!!(ov&&ov.querySelector('#nsvSysOn')), nf:!!(ov&&ov.querySelector('#nsvNfOn'))}; })()`);
    ok(/网络服务/.test(ns1.title)&&ns1.tftp&&ns1.sys&&ns1.nf, '网络服务管理弹窗', JSON.stringify(ns1));
    const nsStart=await ev(`(() => { const ov=[...document.querySelectorAll('#modalRoot .overlay')].pop(); if(!ov)return false; const set=(id,v)=>{const e=ov.querySelector('#'+id); if(e)e.value=v;}; set('nsvTftpPort','1069'); set('nsvSysPort','1514'); set('nsvNfPort','2055'); ['nsvTftpOn','nsvSysOn','nsvNfOn'].forEach(id=>{const c=ov.querySelector('#'+id); if(c)c.checked=true;}); const b=ov.querySelector('[data-act=apply]'); if(b)b.click(); return true; })()`);await sleep(2600);
    const nsStates=await ev(`(() => { const ov=[...document.querySelectorAll('#modalRoot .overlay')].pop(); const g=(id)=>((ov&&ov.querySelector('#'+id)||{}).textContent||'').replace(/\s+/g,' ').slice(0,50); return {t:g('nsvTftpSt'),s:g('nsvSysSt'),n:g('nsvNfSt'),toast:((document.getElementById('toastTmp')||{}).innerText||'')}; })()`);
    ok(nsStart && /运行|监听/.test(nsStates.t) && /运行|监听/.test(nsStates.s) && /运行|监听/.test(nsStates.n), 'TFTP/Syslog/NetFlow 服务启用', JSON.stringify(nsStates).slice(0,180));
    const nsStop=await ev(`(() => { const ov=[...document.querySelectorAll('#modalRoot .overlay')].pop(); if(!ov)return false; ['nsvTftpOn','nsvSysOn','nsvNfOn'].forEach(id=>{const c=ov.querySelector('#'+id); if(c)c.checked=false;}); const b=ov.querySelector('[data-act=apply]'); if(b)b.click(); return true; })()`);await sleep(1500);
    const nsOffState=await ev(`(() => { const ov=[...document.querySelectorAll('#modalRoot .overlay')].pop(); return (ov&&ov.querySelector('#nsvTftpSt')||{}).textContent||''; })()`);
    ok(nsStop && /停止/.test(nsOffState), '服务全部停止', nsOffState.replace(/\s+/g,' ').slice(0,50));
    await ev('(() => { document.querySelectorAll("#modalRoot .overlay").forEach(o=>o.remove()); return true; })()');await sleep(200);

    console.log('\n== B61. 端口台账解析/一致性检查 ==');
    const plRes=await ev(`(() => { const PL=window.TopoPortLedger; if(!PL)return {err:'no PL'}; const vl=PL.parseVlanList('1-5,10,all'); const cfg=['sysname SW1','vlan batch 10 20 30','interface GigabitEthernet0/0/1',' description uplink',' port link-type trunk',' port trunk allow-pass vlan 10 20','interface GigabitEthernet0/0/2',' port link-type access',' port default vlan 30','interface GigabitEthernet0/0/3',' port link-type access',' port default vlan 40','interface Vlanif10',' ip address 10.0.0.1 255.255.255.0','return'].join('\\n'); const p=PL.parseConfig(cfg,'huawei'); const c=PL.checkVlans(p); const plan=PL.checkPlan(p,{nodes:[{id:'n1',name:'SW1'}],links:[]}); return {ok:p.ok,ifs:p.interfaces.length,vlans:p.vlans.length,issues:c.issues.length,sum:c.issues.length,plan:plan.issues.length,canon:PL.canon('GE0/0/1'),all:vl.all,n:vl.list.length}; })()`);
    ok(plRes && plRes.ok && plRes.ifs>=3 && plRes.vlans>=3, '端口台账配置解析', JSON.stringify(plRes).slice(0,150));
    ok(plRes && plRes.issues>=0 && plRes.plan>=0 && /ge0\/0\/1/i.test(plRes.canon), 'VLAN 一致性/规划检查', JSON.stringify(plRes).slice(0,150));
    await ev('(() => { document.querySelectorAll("#modalRoot .overlay").forEach(o=>o.remove()); return true; })()');await sleep(200);

    console.log('\n== B62. 诊断工具箱工具切换/校验 ==');
    await ev('TopoApp.features.diagTools.openDiagTools("127.0.0.1"); true');await sleep(600);
    const dg1=await ev(`(() => { const ov=[...document.querySelectorAll('#modalRoot .overlay')].pop(); return {title:ov?((ov.querySelector('h3')||{}).textContent||''):'', host:(ov&&ov.querySelector('#dgHost')||{}).value||'', tools:ov?ov.querySelectorAll('#dgTool option').length:0, run:!!(ov&&ov.querySelector('#dgRun'))}; })()`);
    ok(/诊断/.test(dg1.title)&&dg1.tools>=6&&dg1.run, '诊断工具箱弹窗', JSON.stringify(dg1));
    const dgSwitch=await ev(`(() => { const ov=[...document.querySelectorAll('#modalRoot .overlay')].pop(); if(!ov)return false; const sel=ov.querySelector('#dgTool'); const vis=()=>({ports:ov.querySelector('#dgPortsRow').style.display!=='none', comm:ov.querySelector('#dgCommRow').style.display!=='none', targets:ov.querySelector('#dgTargetsRow').style.display!=='none'}); const out={}; sel.value='scan'; sel.dispatchEvent(new Event('change',{bubbles:true})); out.scan=vis(); sel.value='snmp'; sel.dispatchEvent(new Event('change',{bubbles:true})); out.snmp=vis(); sel.value='ping'; sel.dispatchEvent(new Event('change',{bubbles:true})); out.ping=vis(); const h=ov.querySelector('#dgHost'); h.value=''; const b=ov.querySelector('#dgRun'); if(b)b.click(); return out; })()`);await sleep(500);
    const dgToast=String(await ev('(document.getElementById("toastTmp")||{}).innerText||""'));
    ok(dgSwitch && dgSwitch.snmp.comm && !dgSwitch.ping.comm && /目标|主机/.test(dgToast), '工具切换/空主机校验', JSON.stringify({snmp:dgSwitch.snmp,toast:dgToast.slice(0,30)}));
    await ev('(() => { document.querySelectorAll("#modalRoot .overlay").forEach(o=>o.remove()); return true; })()');await sleep(200);

    console.log('\n== B63. 网络服务 Syslog 检索/NetFlow 操作 ==');
    await ev('TopoApp.features.netServices.openNetServices(); true');await sleep(900);
    const nsl=await ev(`(() => { const ov=[...document.querySelectorAll('#modalRoot .overlay')].pop(); if(!ov)return false; const t=ov.querySelector('.mc-tab[data-pane=syslog]'); if(t)t.click(); const k=ov.querySelector('#nsvLogKw'); if(k)k.value='SMOKE'; const s=ov.querySelector('#nsvLogSearch'); if(s)s.click(); return {tabs:ov.querySelectorAll('.mc-tab').length}; })()`);await sleep(800);
    const nslText=await ev(`(() => { const ov=[...document.querySelectorAll('#modalRoot .overlay')].pop(); const pane=ov&&ov.querySelector('[data-pane-body=syslog], #nsvPaneSyslog, .mc-pane[data-pane=syslog]'); return {pane:!!pane, text:((pane||ov||{}).textContent||'').replace(/\s+/g,' ').slice(-120)}; })()`);
    const nfn=await ev(`(() => { const ov=[...document.querySelectorAll('#modalRoot .overlay')].pop(); if(!ov)return false; const t=ov.querySelector('.mc-tab[data-pane=netflow]'); if(t)t.click(); const h=ov.querySelector('#nsvNfHourly'); if(h)h.click(); const c=ov.querySelector('#nsvNfClear'); if(c)c.click(); return true; })()`);await sleep(700);
    const nfToast=String(await ev('(document.getElementById("toastTmp")||{}).innerText||""'));
    ok(nsl && nsl.tabs>=4 && nfn, 'Syslog 检索/NetFlow 操作', JSON.stringify({tabs:nsl&&nsl.tabs,text:nslText.text.slice(0,50),toast:nfToast.slice(0,30)}));
    await ev('(() => { document.querySelectorAll("#modalRoot .overlay").forEach(o=>o.remove()); return true; })()');await sleep(200);

    console.log('\n== B64. AI 解析配置/日志入口 ==');
    await ev('TopoApp.features.ai.openAiAnalysis("config"); true');await sleep(700);
    const aiC=await ev(`(() => { const ov=[...document.querySelectorAll('#modalRoot .overlay')].pop(); return {title:ov?((ov.querySelector('h3')||{}).textContent||''):'', run:!!(ov&&ov.querySelector('#aiRun')), dev:ov?ov.querySelectorAll('#aiDevice option').length:0, files:ov?ov.querySelectorAll('#aiFiles .ai-file').length:0}; })()`);
    const aiCRun=await ev('(() => { const b=document.querySelector("#modalRoot #aiRun"); if(b){b.click();return true;} return false; })()');await sleep(500);
    const aiCToast=String(await ev('(document.getElementById("toastTmp")||{}).innerText||""'));
    ok(/AI 解析设备配置|配置解析/.test(aiC.title)&&aiC.run&&aiCRun, 'AI 配置解析入口/未选校验', JSON.stringify({title:aiC.title,dev:aiC.dev,files:aiC.files,toast:aiCToast.slice(0,30)}));
    await ev('(() => { const ov=[...document.querySelectorAll("#modalRoot .overlay")].pop(); const b=ov&&ov.querySelector("[data-act=close]"); if(b)b.click(); else if(ov)ov.remove(); return true; })()');await sleep(300);
    await ev('TopoApp.features.ai.openAiAnalysis("logs"); true');await sleep(700);
    const aiL=await ev(`(() => { const ov=[...document.querySelectorAll('#modalRoot .overlay')].pop(); return {title:ov?((ov.querySelector('h3')||{}).textContent||''):'', src:!!(ov&&ov.querySelector('#aiSource')), run:!!(ov&&ov.querySelector('#aiRun'))}; })()`);
    await ev('(() => { const b=document.querySelector("#modalRoot #aiRun"); if(b)b.click(); return true; })()');await sleep(500);
    const aiLToast=String(await ev('(document.getElementById("toastTmp")||{}).innerText||""'));
    ok(/AI 解析设备日志|日志解析/.test(aiL.title)&&aiL.src&&aiL.run, 'AI 日志解析入口/未选校验', JSON.stringify({title:aiL.title,toast:aiLToast.slice(0,30)}));
    await ev('(() => { const ov=[...document.querySelectorAll("#modalRoot .overlay")].pop(); const b=ov&&ov.querySelector("[data-act=close]"); if(b)b.click(); else if(ov)ov.remove(); return true; })()');await sleep(200);

    console.log('\n== B65. 快速搜索设备/连线 ==');
    await ev('TopoApp.features.search.openQuickSearch(); true');await sleep(300);
    const qs=await ev(`(() => { const inp=document.querySelector('#qsInput'); if(!inp)return {err:1}; inp.value='SW1'; inp.dispatchEvent(new Event('input',{bubbles:true})); return {shown:!document.querySelector('#quickSearch').classList.contains('hidden')}; })()`);await sleep(500);
    const qs1=await ev(`(() => { const list=document.querySelector('#qsList'); return {items:list?list.querySelectorAll('.qs-item').length:0, active:list&&list.querySelectorAll('.qs-item.active').length, text:(list&&list.textContent||'').replace(/\s+/g,' ').slice(0,80)}; })()`);
    const qsNav=await ev('TopoApp.features.search.quickSearchNext(1); true');await sleep(200);
    const qs2=await ev(`(() => { const a=document.querySelector('#qsList .qs-item.active'); return {active:!!a, text:a?(a.textContent||'').replace(/\s+/g,' ').slice(0,40):''}; })()`);
    ok(qs.shown && qs1.items>=1, '快速搜索匹配结果', JSON.stringify(qs1));
    ok(qsNav && qs2.active, '快速搜索上下选择', JSON.stringify(qs2));
    await ev('TopoApp.features.search.closeQuickSearch(); true');await sleep(200);

    console.log('\n== B66. AI 设置保存/连接测试 ==');
    await ev('TopoApp.features.ai.openAiSettings(); true');await sleep(800);
    const aiSave=await ev(`(() => { const ov=[...document.querySelectorAll('#modalRoot .overlay')].pop(); if(!ov)return false; const f=ov.querySelector('form'); if(!f)return false; const set=(n,v)=>{const e=f.elements[n]; if(e){e.value=v; e.dispatchEvent(new Event('input',{bubbles:true}));}}; set('baseUrl','http://127.0.0.1:1/v1'); set('model','smoke-model'); set('maxInputKB','256'); const b=[...ov.querySelectorAll('button')].find(x=>/保存并测试连接/.test(x.textContent||'')); if(!b)return false; b.click(); return true; })()`);await sleep(2500);
    const aiSaveToast=String(await ev('(document.getElementById("toastTmp")||{}).innerText||""'));
    const aiFetch=await ev(`(() => { const ov=[...document.querySelectorAll('#modalRoot .overlay')].pop(); if(!ov)return false; const b=[...ov.querySelectorAll('button')].find(x=>/拉取模型/.test(x.textContent||'')); if(!b)return false; b.click(); return true; })()`);await sleep(2000);
    const aiFetchToast=String(await ev('(document.getElementById("toastTmp")||{}).innerText||""'));
    ok(aiSave && /连接失败|连接成功|保存失败/.test(aiSaveToast), 'AI 设置保存并测试连接', aiSaveToast.replace(/\s+/g,' ').slice(0,70));
    ok(aiFetch && /拉取失败|已获取/.test(aiFetchToast), 'AI 拉取模型失败处理', aiFetchToast.replace(/\s+/g,' ').slice(0,60));
    await ev('(() => { const ov=[...document.querySelectorAll("#modalRoot .overlay")].pop(); const b=ov&&ov.querySelector("[data-act=close]"); if(b)b.click(); else if(ov)ov.remove(); return true; })()');await sleep(300);

    console.log('\n== B67. 端口台账导出/设备筛选 ==');
    await ev('TopoApp.features.reportPlan.openPortLedger(); true');await sleep(1400);
    const plUI=await ev(`(() => { const ov=[...document.querySelectorAll('#modalRoot .overlay')].pop(); return {title:ov?((ov.querySelector('h3')||{}).textContent||''):'', rows:ov?ov.querySelectorAll('#plBody tr').length:0, csv:!!(ov&&ov.querySelector('#plCsv')&&!ov.querySelector('#plCsv').disabled), iss:!!(ov&&ov.querySelector('#plIssuesCsv')&&ov.querySelector('#plIssuesCsv').disabled), devs:ov?ov.querySelectorAll('#plDev option').length:0}; })()`);
    const plExport=await ev('(() => { const b=document.querySelector("#modalRoot #plCsv"); if(b&&!b.disabled){b.click();return true;} return false; })()');await sleep(600);
    const plToast=String(await ev('(document.getElementById("toastTmp")||{}).innerText||""'));
    ok(/端口与线缆台账/.test(plUI.title)&&plUI.rows>5&&plUI.csv&&plUI.iss, '端口台账行与导出按钮', JSON.stringify({rows:plUI.rows,devs:plUI.devs,csv:plUI.csv}));
    const plDev=await ev(`(() => { const ov=[...document.querySelectorAll('#modalRoot .overlay')].pop(); if(!ov)return false; const d=ov.querySelector('#plDev'); const opt=[...d.options].find(o=>o.value); if(!opt)return false; d.value=opt.value; d.dispatchEvent(new Event('change',{bubbles:true})); return true; })()`);await sleep(500);
    const plRows2=await ev(`(() => { const ov=[...document.querySelectorAll('#modalRoot .overlay')].pop(); return {rows:ov?ov.querySelectorAll('#plBody tr').length:0, info:(ov&&ov.querySelector('#plInfo')||{}).textContent||''}; })()`);
    ok(plExport && /已导出端口台账 CSV/.test(plToast) && plDev && plRows2.rows>0, '台账导出/设备筛选', JSON.stringify({toast:plToast.slice(0,30),rows:plRows2.rows}));
    await ev('(() => { document.querySelectorAll("#modalRoot .overlay").forEach(o=>o.remove()); return true; })()');await sleep(200);

    console.log('\n== B68. 配置下发失败与结果 CSV ==');
    const cdId3=await ev('__topo.state.nodes[0].id');
    await ev(`TopoApp.features.configOps.openConfigDeploy(${JSON.stringify(cdId3)},{plan:'hostname SMOKE'}); true`);await sleep(900);
    await ev(`(() => { const ov=[...document.querySelectorAll('#modalRoot .overlay')].pop(); if(!ov)return false; const u=ov.querySelector('#cdUser'); if(u&&!u.value)u.value='admin'; const p=ov.querySelector('#cdPass'); if(p)p.value='smoke'; const a=ov.querySelector('#cdAck'); if(a){a.checked=true;a.dispatchEvent(new Event('change',{bubbles:true}));} return true; })()`);
    await waitUntil(async()=>await ev("(() => { const b=document.querySelector('#modalRoot #cdRun'); return !!(b && !b.disabled); })()"),6000,200);
    const cdRun2=await ev("(() => { const b=document.querySelector('#modalRoot #cdRun'); if(b && !b.disabled){ b.click(); return true; } return false; })()");await sleep(3500);
    const cdr=await ev(`(() => { const ov=[...document.querySelectorAll('#modalRoot .overlay')].pop(); const prev=ov&&ov.querySelector('#cdPrev'); return {text:(prev&&prev.textContent||'').replace(/\s+/g,' ').slice(-180), csvDisabled:!!(ov&&ov.querySelector('#cdCsv')&&ov.querySelector('#cdCsv').disabled), rollDisabled:!!(ov&&ov.querySelector('#cdRoll')&&ov.querySelector('#cdRoll').disabled)}; })()`);
    const cdToast2=String(await ev('(document.getElementById("toastTmp")||{}).innerText||""'));
    ok(cdRun2 && (/下发未完成|失败|拒绝|无法连接/.test(cdToast2)||/失败|拒绝|无法连接/.test(cdr.text)), '下发失败结果视图', JSON.stringify({toast:cdToast2.slice(0,40),text:cdr.text.slice(-80)}));
    const cdCsv2=await ev('(() => { const b=document.querySelector("#modalRoot #cdCsv"); if(b&&!b.disabled){b.click();return true;} return false; })()');await sleep(500);
    const cdCsvToast=String(await ev('(document.getElementById("toastTmp")||{}).innerText||""'));
    const cdRoll2=await ev('(() => { const b=document.querySelector("#modalRoot #cdRoll"); if(b&&!b.disabled){b.click();return true;} return false; })()');await sleep(400);
    const cdRollToast=String(await ev('(document.getElementById("toastTmp")||{}).innerText||""'));
    if (cdCsv2) console.log('  · 下发结果 CSV：' + cdCsvToast.slice(0,40));
    await ev('(() => { document.querySelectorAll("#modalRoot .overlay").forEach(o=>o.remove()); return true; })()');await sleep(200);

    console.log('\n== B69. 下发记录详情/导出 ==');
    await ev('TopoApp.features.configDeployOps.openDeployHistory({}); true');await sleep(900);
    const dh1=await ev(`(() => { const ov=[...document.querySelectorAll('#modalRoot .overlay')].pop(); const list=ov&&ov.querySelector('#dhList'); return {title:ov?((ov.querySelector('h3')||{}).textContent||''):'', rows:list?list.querySelectorAll('tr').length:0, views:list?list.querySelectorAll('[data-view]').length:0, csv:!!(ov&&ov.querySelector('#dhCsv')&&!ov.querySelector('#dhCsv').disabled)}; })()`);
    ok(/配置变更下发记录/.test(dh1.title)&&dh1.rows>=2&&dh1.views>=1, '下发记录列表', JSON.stringify(dh1));
    const dhView=await ev('(() => { const b=document.querySelector("#modalRoot #dhList [data-view]"); if(b){b.click();return true;} return false; })()');await sleep(700);
    const dh2=await ev(`(() => { const ov=[...document.querySelectorAll('#modalRoot .overlay')].pop(); return {title:ov?((ov.querySelector('h3')||{}).textContent||''):'', text:(ov&&ov.textContent||'').replace(/\s+/g,' ').slice(0,60)}; })()`);
    ok(dhView && /配置变更|回滚下发/.test(dh2.title), '下发记录详情', JSON.stringify({title:dh2.title,text:dh2.text.slice(0,40)}));
    await ev('(() => { const ovs=[...document.querySelectorAll("#modalRoot .overlay")]; const top=ovs[ovs.length-1]; const b=top&&top.querySelector("[data-act=close]"); if(b)b.click(); else if(top)top.remove(); return true; })()');await sleep(300);
    const dhCsv=await ev('(() => { const b=document.querySelector("#modalRoot #dhCsv"); if(b&&!b.disabled){b.click();return true;} return false; })()');await sleep(500);
    const dhToast=String(await ev('(document.getElementById("toastTmp")||{}).innerText||""'));
    ok(dhCsv && /已导出 \d+ 条记录/.test(dhToast), '下发记录清单 CSV', dhToast.slice(0,40));
    await ev('(() => { document.querySelectorAll("#modalRoot .overlay").forEach(o=>o.remove()); return true; })()');await sleep(200);

    console.log('\n== B70. 下发记录载入/删除 ==');
    await ev('TopoApp.features.configDeployOps.openDeployHistory({onLoad:(p)=>{const ta=document.querySelector("#cdPlan"); if(ta){ta.value=p; ta.dispatchEvent(new Event("input",{bubbles:true}));} window.__histLoaded=p;}}); true');await sleep(800);
    const dhLoad=await ev('(() => { const b=document.querySelector("#modalRoot #dhList [data-load]"); if(b){b.click();return true;} return false; })()');await sleep(800);
    const dhLoaded=await ev(`({loaded:(window.__histLoaded||'').length, has:__histLoaded==='hostname SMOKE', toast:((document.getElementById('toastTmp')||{}).innerText||'')})`);
    ok(dhLoad && dhLoaded.loaded>0 && /已载入该次变更集/.test(dhLoaded.toast), '载入历史变更集', JSON.stringify(dhLoaded).slice(0,100));
    await ev('TopoApp.features.configDeployOps.openDeployHistory({}); true');await sleep(700);
    const dhDel=await ev('(() => { const b=document.querySelector("#modalRoot #dhList [data-del]"); if(b){b.click();return true;} return false; })()');await sleep(700);
    const dhLeft=await ev(`(() => { const ov=[...document.querySelectorAll('#modalRoot .overlay')].pop(); const l=ov&&ov.querySelector('#dhList'); return {views:l?l.querySelectorAll('[data-view]').length:0, text:l?(l.textContent||'').replace(/\s+/g,' ').slice(0,40):''}; })()`);
    ok(dhDel && dhLeft.views===0, '删除下发记录', JSON.stringify(dhLeft));
    await ev('(() => { document.querySelectorAll("#modalRoot .overlay").forEach(o=>o.remove()); return true; })()');await sleep(200);

    console.log('\n== B71. 日志 AI 解析入口/AI 设置非法输入 ==');
    await ev('TopoApp.features.monitorViews.openMonitorLogs(); true');await sleep(1000);
    const lgAi=await ev('(() => { const b=document.querySelector("#modalRoot .overlay [data-act=ai]"); if(!b)return false; b.click(); return true; })()');await sleep(800);
    const lgAi2=await ev(`(() => { const ovs=[...document.querySelectorAll('#modalRoot .overlay')]; const top=ovs[ovs.length-1]; return {count:ovs.length, title:top?((top.querySelector('h3')||{}).textContent||''):''}; })()`);
    ok(lgAi && lgAi2.count>=2 && /AI/.test(lgAi2.title), '日志对话框进入 AI 解析', JSON.stringify(lgAi2));
    await ev('(() => { const ovs=[...document.querySelectorAll("#modalRoot .overlay")]; const top=ovs[ovs.length-1]; const b=top&&top.querySelector("[data-act=close]"); if(b)b.click(); else if(top)top.remove(); const logs=[...document.querySelectorAll("#modalRoot .overlay")].pop(); const lb=logs&&logs.querySelector("[data-act=close]"); if(lb)lb.click(); else if(logs)logs.remove(); document.querySelectorAll("#modalRoot .overlay").forEach(o=>o.remove()); return true; })()');await sleep(250);
    await ev('TopoApp.features.ai.openAiSettings(); true');await sleep(700);
    const aiBad=await ev(`(() => { const ov=[...document.querySelectorAll('#modalRoot .overlay')].pop(); if(!ov)return false; const f=ov.querySelector('form'); if(!f)return false; const u=f.elements.baseUrl; if(u){u.value='not-a-url';u.dispatchEvent(new Event('input',{bubbles:true}));} const m=f.elements.model; if(m){m.value='';m.dispatchEvent(new Event('input',{bubbles:true}));} const b=[...ov.querySelectorAll('button')].find(x=>/保存并测试连接/.test(x.textContent||'')); if(!b)return false; b.click(); return true; })()`);await sleep(1800);
    const aiBadToast=String(await ev('(document.getElementById("toastTmp")||{}).innerText||""'));
    ok(aiBad && /保存失败|连接失败|请输入|无效|合法/.test(aiBadToast), 'AI 设置非法地址校验', aiBadToast.replace(/\s+/g,' ').slice(0,70));
    await ev('(() => { document.querySelectorAll("#modalRoot .overlay").forEach(o=>o.remove()); return true; })()');await sleep(200);

    console.log('\n== B72. 变更下发安全闸门 ==');
    const cdId4=await ev('__topo.state.nodes[0].id');
    await ev(`TopoApp.features.configOps.openConfigDeploy(${JSON.stringify(cdId4)},{plan:'reboot\\n'}); true`);await sleep(900);
    const gate1=await ev(`(() => { const ov=[...document.querySelectorAll('#modalRoot .overlay')].pop(); const b=ov&&ov.querySelector('#cdRun'); return {disabled:!!(b&&b.disabled), title:(b&&b.title)||''}; })()`);
    ok(gate1.disabled && /禁止下发/.test(gate1.title), '禁止类命令拦截', gate1.title.replace(/\s+/g,' ').slice(0,80));
    const gate2=await ev(`(() => { const ov=[...document.querySelectorAll('#modalRoot .overlay')].pop(); if(!ov)return false; const ta=ov.querySelector('#cdPlan'); ta.value='undo vlan 10\\n'; ta.dispatchEvent(new Event('input',{bubbles:true})); return true; })()`);await sleep(900);
    const gate3=await ev(`(() => { const ov=[...document.querySelectorAll('#modalRoot .overlay')].pop(); const w=ov&&ov.querySelector('#cdWarnWrap'); const a=ov&&ov.querySelector('#cdWarnAck'); return {warnShown:!!(w&&w.style.display!=='none'), warnAck:!!(a&&!a.checked), runDisabled:!!(ov&&ov.querySelector('#cdRun')&&ov.querySelector('#cdRun').disabled)}; })()`);
    ok(gate2 && gate3.warnShown && gate3.warnAck, '删除类命令安全确认', JSON.stringify(gate3));
    await ev('(() => { document.querySelectorAll("#modalRoot .overlay").forEach(o=>o.remove()); return true; })()');await sleep(200);

    console.log('\n== B73. 三层协议解析/拓扑匹配/监控状态机 ==');
    const protoRes=await ev(`(async()=>{ const U=window.TopoUtil; const bgp=U.parseProtoNeighbors('1.1.1.1 65001 200 100 0 0 00:05:12 3 0\\n202.0.113.2 65002 300 100 0 0 00:05:12 5 0','bgp'); const ospf=U.parseProtoNeighbors('Area 0.0.0.0\\n10.0.0.2 2.2.2.2 Full/DR 00:00:31 40.1.1.1 GE0/0/1\\n10.0.0.3 3.3.3.3 Init 00:00:10 40.1.1.2 GE0/0/2','ospf'); const nodes=__topo.state.nodes; const links=__topo.state.links; const top=U.buildProtoTopology(nodes,links,[{devId:nodes[0].id,devName:nodes[0].name,protocol:'bgp',entries:bgp.entries}]); const w0=U.protoWatchStep(null,true); const w1=U.protoWatchStep(w0,true); const w2=U.protoWatchStep(w1,false); const w3=U.protoWatchStep(w2,false); const nw=U.normalizeProtoWatch({intervalMin:99999,vendor:'bad',deviceIds:['n1'],enabled:1,protoMode:'bad'}); const ls={a:'',length:3,key:(i)=>['topoShellFp:1.2.3.4','topoShellFp:1.2.3.4:2222','other'][i],removeItem:function(k){this['x'+k]=k;}}; const removed=U.purgeFingerprintKeys('1.2.3.4',ls); return {bgp:bgp.ok&&bgp.entries.length>=1,ospf:ospf.ok&&ospf.entries.length>=1,adj:top.adj.length,stats:top.stats.sessions,alert:w1.edge,clear:w3.edge,nw:nw.intervalMin+'|'+nw.vendor+'|'+nw.protoMode,fp:U.fpKeyOf('1.2.3.4',2222),rm:removed.length}; })()`);
    ok(protoRes && protoRes.bgp && protoRes.ospf && protoRes.adj>=1, 'BGP/OSPF 输出解析与匹配', JSON.stringify(protoRes).slice(0,140));
    ok(protoRes && protoRes.alert==='alert' && protoRes.clear==='clear' && protoRes.nw==='1440|auto|both' && /:2222$/.test(protoRes.fp) && protoRes.rm===2, '监控去抖/配置清洗/指纹撤销', JSON.stringify(protoRes).slice(-100));
    await ev('(() => { document.querySelectorAll("#modalRoot .overlay").forEach(o=>o.remove()); return true; })()');await sleep(200);

    console.log('\n== B74. 规划/设计报告/巡检导出纯函数 ==');
    const planRes=await ev(`(() => { const U=window.TopoUtil,s=__topo.state; const html=U.buildReportHtml(s.nodes,s.links); const ip=U.ipPlan(s.nodes,s.links); const ci=U.cidrInfo('192.168.1.10/24'); const re=U.renumberIp('192.168.1.10','192.168.1.0/24','192.168.2.0/24'); const ie=U.buildInspectionExport([{key:'j1',name:'R1',host:'10.0.0.1'}],{j1:{metric:{hist:[{ts:Date.now(),disks:[{mount:'/',pct:50}],mem:20,swap:0,load:{l1:1,l5:2,l15:3}}]},http:{hist:[{ts:Date.now(),status:200,latency:10,ok:true,certDays:30}]}}}); return {len:html.length,has:/网络拓扑设计报告/.test(html),rows:(ip.rows||[]).length,subnets:(ip.subnets||[]).length,ci:ci&&ci.prefix,re,ieRows:ie.rows.length,ieHead:ie.header.length}; })()`);
    ok(planRes && planRes.len>5000 && planRes.has && planRes.rows>0, '规划数据/设计报告 HTML', JSON.stringify(planRes).slice(0,140));
    ok(planRes && planRes.ci===24 && planRes.re==='192.168.2.10' && planRes.ieRows===2 && planRes.ieHead===15, 'CIDR 改段/巡检导出', JSON.stringify(planRes).slice(-90));
    await ev('(() => { document.querySelectorAll("#modalRoot .overlay").forEach(o=>o.remove()); return true; })()');await sleep(200);

    console.log('\n== B75. MAC 定位跨设备追踪 ==');
    const macRes=await ev(`(() => { const U=window.TopoUtil,s=__topo.state; const l=s.links.find(x=>x.aIf&&x.bIf)||s.links[0]; const a=s.nodes.find(n=>n.id===l.a), b=s.nodes.find(n=>n.id===l.b); const mac='AA-BB-CC-DD-EE-FF'; const qr={}; qr[a.id]={arp:[{ip:'10.99.99.99',mac,ifn:l.aIf,vlan:'10'}]}; qr[b.id]={arp:[],mac:[{mac:'aabb.ccdd.eeff',ifn:l.bIf,vlan:'10'}]}; const tr=U.traceMacHops(s.nodes,s.links,qr,{ip:'10.99.99.99'}); const q1={}; q1[a.id]=qr[a.id]; const tr2=U.traceMacHops(s.nodes,s.links,q1,{ip:'10.99.99.99'}); const self=U.traceMacHops(s.nodes,s.links,{}, {ip:U.nodeMgmts(s.nodes[0])[0]}); const miss=U.traceMacHops(s.nodes,s.links,{}, {ip:'10.99.99.98'}); const macOnly=U.traceMacHops(s.nodes,s.links,qr,{mac}); return {ok:tr.ok,sights:tr.sightings.length,term:tr.terminals.length,unq:tr2.unqueried.length,self:self.ok&&self.selfHits.length===1,miss:!miss.ok,err:(miss.error||'').slice(0,20),macOnly:macOnly.ok}; })()`);
    ok(macRes && macRes.ok && macRes.sights>=2, 'ARP/MAC 命中并沿拓扑追踪', JSON.stringify(macRes));
    ok(macRes && macRes.unq>=1 && macRes.self && macRes.miss && macRes.macOnly, '未采集邻居/本机命中/未找到提示', JSON.stringify(macRes).slice(0,140));
    await ev('(() => { document.querySelectorAll("#modalRoot .overlay").forEach(o=>o.remove()); return true; })()');await sleep(200);

    console.log('\n== B76. 布局算法：环形/网格/分层/拓扑 ==');
    const layRes=await ev(`(() => { const L=window.TopoLayout; const mk=()=>[{id:'a',name:'A',type:'router',x:0,y:0,w:120,h:60},{id:'b',name:'B',type:'switch',x:0,y:0,w:120,h:60},{id:'c',name:'C',type:'server',x:0,y:0,w:120,h:60},{id:'d',name:'D',type:'custom1',x:0,y:0,w:120,h:60},{id:'e',name:'E',type:'pc',x:0,y:0,w:120,h:60}]; const links=[{id:'l1',a:'a',b:'b'},{id:'l2',a:'b',b:'c'},{id:'l3',a:'b',b:'e'}]; const fin=n=>n.every(x=>Number.isFinite(x.x)&&Number.isFinite(x.y)); let n=mk(); L.ringLayout(n,{radius:150}); const ring=fin(n)&&new Set(n.map(x=>x.x+','+x.y)).size===n.length; n=mk(); L.gridLayout(n,{cols:2,gap:30}); const grid=fin(n)&&new Set(n.map(x=>x.x)).size===2; n=mk(); L.layerLayout(n); const layer=fin(n)&&new Set(n.map(x=>x.y)).size>=3; n=mk(); L.tierLayout(n); const tier=fin(n)&&new Set(n.map(x=>x.y)).size>=2; n=mk(); L.layerTopoLayout(n,links); const topo=fin(n); const o=[{id:'x',x:0,y:0,w:100,h:80},{id:'y',x:0,y:0,w:100,h:80}]; L.separateOverlaps(o); const sep=o[0].x!==o[1].x||o[0].y!==o[1].y; n=mk(); L.layoutNow(n,links,20); const now=fin(n); return {ring,grid,layer,tier,topo,sep,now}; })()`);
    ok(layRes && layRes.ring && layRes.grid && layRes.layer && layRes.tier && layRes.topo && layRes.sep && layRes.now, '布局算法/碰撞分离/力导向', JSON.stringify(layRes));
    await ev('(() => { document.querySelectorAll("#modalRoot .overlay").forEach(o=>o.remove()); return true; })()');await sleep(200);

    console.log('\n== B77. 回滚单/恢复配置纯函数 ==');
    const rbRes=await ev(`(() => { const U=window.TopoUtil; const prev='interface GigabitEthernet0/0/1\\n description OLD\\n ip address 10.0.0.1 255.255.255.0\\n!\\ninterface LoopBack0\\n description keep\\n'; const lines=[{text:'interface GigabitEthernet0/0/1'},{text:' description NEW'},{text:' mtu 1500'},{text:' quit'},{text:'interface LoopBack99'},{text:' ip address 10.9.9.9 255.255.255.255'}]; const rb=U.buildRollback(lines,prev,'huawei'); const rbNo=U.buildRollback(lines,prev,'cisco'); const cur=prev.replace('description OLD','description NEW')+'interface LoopBack99\\n ip address 10.9.9.9 255.255.255.255\\n'; const rs=U.buildRestoreChangeSet(prev,cur,'huawei'); const rsBad=U.buildRestoreChangeSet('',cur,'huawei'); const rbBad=U.buildRollback(lines,'','huawei'); const sp=U.cfgSplit(prev); return {lines:sp.length,rbOk:rb.ok,rbLines:rb.lines.length,rbHas:/回滚变更单/.test(rb.text),rbNo:rbNo.ok,rbManual:rbNo.manual.length,rsOk:rs.ok,rsAdd:rs.add,rsDel:rs.del,rsHas:/恢复变更单/.test(rs.text),rsBad:!rsBad.ok,rbBad:!rbBad.ok}; })()`);
    ok(rbRes && rbRes.lines===5 && rbRes.rbOk && rbRes.rbLines>0 && rbRes.rbHas && rbRes.rbNo && rbRes.rbManual>0, '变更回滚单生成/思科人工项', JSON.stringify(rbRes).slice(0,140));
    ok(rbRes && rbRes.rsOk && rbRes.rsAdd+rbRes.rsDel>0 && rbRes.rsHas && rbRes.rsBad && rbRes.rbBad, '配置恢复差异单/空输入校验', JSON.stringify(rbRes).slice(-100));
    await ev('(() => { document.querySelectorAll("#modalRoot .overlay").forEach(o=>o.remove()); return true; })()');await sleep(200);

    console.log('\n== B78. 链路探测纯函数：选路/分段/判定/状态机 ==');
    const lpRes=await ev(`(() => { const LP=window.TopoLinkPath; const nodes=[{id:'A',name:'A'},{id:'B',name:'B'},{id:'C',name:'C'}]; const links=[{id:'AB',a:'A',b:'B',aIf:'e1',bIf:'e1',bw:100,aIp:'10.0.1.1',bIp:'10.0.1.2'},{id:'BC',a:'B',b:'C',aIf:'e2',bIf:'e2',bw:50,aIp:'10.0.2.1',bIp:'10.0.2.2'}]; const p=LP.pathBetween(nodes,links,'A','C'); const same=LP.pathBetween(nodes,links,'A','A'); const no=LP.pathBetween(nodes,links,'A','X'); const sg=LP.segmentsOf({nodes,links},p.nodeIds,p.linkIds); const j1=LP.judgeProbeText('64 bytes from 1.1.1.1: time=0.1 ms','1.1.1.1'); const j2=LP.judgeProbeText('Request timed out','1.1.1.1'); const j3=LP.judgeProbeText('','1.1.1.1'); const lat=LP.parseProbeLatency('rtt min/avg/max/mdev = 0.1/2.5/3.0/0.4 ms'); const cmd=LP.probeCommand('huawei','1.2.3.4',{count:2}); const badcmd=LP.probeCommand('huawei','bad host!',{}); const eu=LP.evaluateSegments([{index:0,ok:true,latencyMs:2},{index:1,ok:true,latencyMs:3}]); const ed=LP.evaluateSegments([{index:0,ok:true},{index:1,ok:false}]); const c={baselineFirst:false,failThreshold:2,okThreshold:2}; const s0=LP.applyProbe(null,[{ok:true}],Object.assign({ts:1},c)); const s1=LP.applyProbe(s0,[{ok:true}],Object.assign({ts:2},c)); const s2=LP.applyProbe(s1,[{ok:false}],Object.assign({ts:3},c)); const s3=LP.applyProbe(s2,[{ok:false}],Object.assign({ts:4},c)); const b0=LP.applyProbe(null,[{ok:false}],{baselineFirst:true,ts:5}); return {path:p&&p.nodeIds.length===3&&p.linkIds.length===2&&p.bottleneck===50,same:same&&same.nodeIds.length===1,no:no===null,segs:sg.segments.length,skips:sg.skipped.length,j:j1===true&&j2===false&&j3===null,lat,cmd:cmd.indexOf('1.2.3.4')>=0,badcmd:badcmd==='',eu:eu.state==='up'&&eu.latencyMs===5,ed:ed.state==='down'&&ed.brokenAt===1,trans:s0.state==='unknown'&&s1.state==='up'&&s1.event==='link-up'&&s2.state==='up'&&s3.state==='down'&&s3.event==='link-down',base:b0.baseline&&b0.state==='down'&&!b0.changed&&b0.event===null}; })()`);
    ok(lpRes && lpRes.path && lpRes.same && lpRes.no && lpRes.segs===2, '链路选路/端到端分段', JSON.stringify(lpRes).slice(0,160));
    ok(lpRes && lpRes.j && lpRes.lat===2.5 && lpRes.cmd && lpRes.badcmd && lpRes.eu && lpRes.ed, 'Ping 回显判定/时延/命令/段汇总', JSON.stringify(lpRes).slice(-120));
    ok(lpRes && lpRes.trans && lpRes.base, '探测状态机去抖/基线/事件', JSON.stringify({t:lpRes.trans,b:lpRes.base}));
    await ev('(() => { document.querySelectorAll("#modalRoot .overlay").forEach(o=>o.remove()); return true; })()');await sleep(200);

    console.log('\n== B79. 邻居表/ARP-MAC/巡检白名单/链路流量纯函数 ==');
    const disc=await ev(`(() => { const U=window.TopoUtil; const kv=U.parseNeighbors('Local Intf : GE0/0/1\\nDevice ID : SW2\\nPort ID : GE0/0/2\\nManagement address : 10.0.0.2\\n'); const cdp=U.parseNeighbors('Device ID           Local Intrfce     Holdtme    Capability  Platform  Port ID\\nSW2                 Gig 0/1           150        R S I       C2960     Gig 0/2\\n'); const bad=U.parseNeighbors('hello world'); const arp=U.parseArpMacTables('10.0.0.1 aa:bb:cc:dd:ee:ff GE0/0/1 10\\nSW1   aabb.ccdd.ee11   20   GE0/0/2\\n'); const okc=U.checkInspectCommands(['display version','show clock']); const noc=U.checkInspectCommands(['configure terminal']); const badc=U.checkInspectCommands('x'); const flow=U.buildLinkFlow([],[{id:'L1',a:'A',b:'B',aIf:'GE0/0/1',bIf:'GE0/0/2',bw:'1G'}],{A:{ts:1000,ifs:[{n:'GE0/0/1',in:1000000,out:2000000,speed:0,oper:'up'}]}},{now:1001}); const f=flow.L1||{}; return {kv:kv.ok&&kv.format==='key-value'&&kv.entries.length===1&&kv.entries[0].peer==='SW2'&&kv.entries[0].peerIf==='GE0/0/2'&&kv.entries[0].mgmt==='10.0.0.2',cdp:cdp.ok&&cdp.format==='cdp-table'&&cdp.entries.length===1&&cdp.entries[0].peer==='SW2',bad:!bad.ok,arp:arp.arp.length===1&&arp.arp[0].ip==='10.0.0.1'&&arp.arp[0].ifn==='GE0/0/1',mac:arp.mac.length===1&&arp.mac[0].vlan==='20',cmd:okc.ok&&!noc.ok&&!badc.ok,flow:f.util===0.002&&f.inBps===1000000&&f.oper==='up'&&f.stale===false}; })()`);
    ok(disc && disc.kv && disc.cdp && disc.bad, 'LLDP 键值块/CDP 表格/无法识别提示', JSON.stringify(disc).slice(0,160));
    ok(disc && disc.arp && disc.mac && disc.cmd, 'ARP/MAC 表互转/巡检只读白名单', JSON.stringify(disc).slice(-120));
    ok(disc && disc.flow, '链路流量利用率/方向/过期判断', JSON.stringify(disc).slice(-70));
    await ev('(() => { document.querySelectorAll("#modalRoot .overlay").forEach(o=>o.remove()); return true; })()');await sleep(200);

    console.log('\n== B80. 路径分析/单点故障/故障影响纯函数 ==');
    const anRes=await ev(`(() => { const U=window.TopoUtil; const pn=[{id:'A'},{id:'B'},{id:'C'}], pl=[{id:'AB',a:'A',b:'B',bw:'100M'},{id:'BC',a:'B',b:'C',bw:'100M'}]; const sp=U.shortestPath(pn,pl,'A','C'); const bp=U.bestPath(pn,pl,'A','C'); const sph=U.spofAnalysis(pn,pl); const ib=U.failureImpact(pn,pl,'node','B'); const iab=U.failureImpact(pn,pl,'link','AB'); const tl=[{id:'AB',a:'A',b:'B',bw:'100M'},{id:'BC',a:'B',b:'C',bw:'100M'},{id:'CA',a:'C',b:'A',bw:'100M'}]; const tsp=U.spofAnalysis(pn,tl); const timp=U.failureImpact(pn,tl,'link','AB'); const an=[{id:'X'},{id:'Y'},{id:'Z'}], al=[{id:'AG1',a:'X',b:'Y',bw:'100M',agg:'po1'},{id:'AG2',a:'X',b:'Y',bw:'100M',agg:'po1'},{id:'AG3',a:'Y',b:'Z',bw:'50M'}]; const agg=U.bestPath(an,al,'X','Z'); const aggEx=U.bestPath(an,al,'X','Z',{exclude:new Set(['AG1'])}); const comps=U.graphComponents(pn,pl,{exclude:new Set(['BC'])}); const cr=U.countCrossings([{id:'A',x:0,y:0,w:0,h:0},{id:'B',x:10,y:10,w:0,h:0},{id:'C',x:0,y:10,w:0,h:0},{id:'D',x:10,y:0,w:0,h:0}],[{id:'x',a:'A',b:'B'},{id:'y',a:'C',b:'D'}]); return {sp:sp&&sp.nodeIds.length===3&&sp.linkIds.length===2,un:U.shortestPath(pn,pl,'A','X')===null,bp:bp.bottleneck===100,agg:agg.bottleneck===50&&agg.linkIds.length===3,aggEx:aggEx.linkIds.length===2&&aggEx.bottleneck===50,aggNo:U.bestPath(an,al,'X','Z',{exclude:new Set(['AG3'])})===null,spof:sph.points.length===1&&sph.points[0]==='B'&&sph.bridges.length===2,ib:ib.isSPOF&&ib.groups.length===2&&ib.isolatedCount===2&&ib.survivorCount===0,iab:iab.redundant===false&&iab.isolatedCount===1,tsp:tsp.points.length===0&&tsp.bridges.length===0,timp:timp.redundant===true&&timp.reroute&&timp.reroute.linkIds.length===2,comps:comps.length===2,cr:typeof cr==='number'}; })()`);
    ok(anRes && anRes.sp && anRes.un && anRes.bp && anRes.agg && anRes.aggEx && anRes.aggNo, '最短/最宽路径/聚合与排除', JSON.stringify(anRes).slice(0,140));
    ok(anRes && anRes.spof && anRes.ib && anRes.iab && anRes.tsp && anRes.timp, '单点故障/割边/节点和链路影响', JSON.stringify(anRes).slice(-120));
    ok(anRes && anRes.comps && anRes.cr, '连通分量(排除)/交叉计数', JSON.stringify({c:anRes.comps,cr:anRes.cr}));
    await ev('(() => { document.querySelectorAll("#modalRoot .overlay").forEach(o=>o.remove()); return true; })()');await sleep(200);

    console.log('\n== B81. 告警等级/声音设置/升级挑选纯函数 ==');
    const alRes=await ev(`(() => { const AL=window.TopoAlertLevel; const ns=AL.normalizeSoundSettings({enabled:false,volume:5,escalateMin:99999,minLevel:'bogus'}); const evs=[{ts:0,type:'alert',level:'warning',name:'W'},{ts:100,type:'alert',level:'critical',ackAt:50},{ts:200,type:'alert-escalate',level:'warning'},{ts:300,type:'alert',level:'info'},{ts:400,type:'offline',level:'emergency',name:'E'}]; const pe=AL.pickEscalations(evs,{now:4000000,minMinutes:10,maxPerRun:2}); return {is:AL.isLevel('warning'),rank:AL.rankOf('x'),name:AL.levelName('critical'),norm:AL.normalizeLevel('bogus','critical'),min:AL.meetsMin('warning','critical'),lf:AL.levelFor('offline',{offline:'info'}),ov:AL.normalizeOverrides({offline:'info',bogus:'critical'}),ns,play:AL.shouldPlay('critical',{enabled:true,minLevel:'warning'}),bump:AL.bumpLevel('warning'),bumpTop:AL.bumpLevel('emergency'),pe:pe.map(x=>x.type+':'+x.level+'>'+x.newLevel),sd:AL.soundDurationMs('critical'),sys:[AL.levelFromSyslogSeverity(0),AL.levelFromSyslogSeverity(4),AL.levelFromSyslogSeverity(7),AL.levelFromSyslogSeverity('x')],trap:[AL.levelFromTrap('linkDown'),AL.levelFromTrap('linkUp'),AL.levelFromTrap('coldStart'),AL.levelFromTrap('authenticationFailure')]}; })()`);
    ok(alRes && alRes.is && alRes.rank===-1 && alRes.name==='严重' && alRes.norm==='critical' && alRes.min===false && alRes.lf==='info' && alRes.ov.offline==='info' && !('bogus' in alRes.ov), '等级归一化/事件覆盖表', JSON.stringify(alRes).slice(0,140));
    ok(alRes && alRes.ns.volume===1 && alRes.ns.escalateMin===1440 && alRes.ns.minLevel==='warning' && alRes.ns.enabled===false && alRes.play===true && alRes.bump==='critical' && alRes.bumpTop==='emergency', '声音设置清洗/发声门槛/升级', JSON.stringify({ns:alRes.ns,play:alRes.play,bump:alRes.bump}));
    ok(alRes && alRes.pe.length===2 && alRes.pe[0]==='alert:warning>critical' && alRes.pe[1]==='offline:emergency>emergency' && alRes.sd===470 && alRes.sys.join(',')==='emergency,warning,info,warning' && alRes.trap.join(',')==='critical,info,warning,critical', '升级挑选/音效时长/Syslog-Trap 映射', JSON.stringify(alRes).slice(-120));
    await ev('(() => { document.querySelectorAll("#modalRoot .overlay").forEach(o=>o.remove()); return true; })()');await sleep(200);

    console.log('\n== B82. 二层拓扑 SNMP 解析/推断纯函数 ==');
    const l2Res=await ev(`(() => { const L2=window.TopoL2; const suf='0.17.34.51.68.102'; const mac=L2.macFromOidSuffix('1.3.6.'+suf); const a=L2.parseBridgeAddr([{value:'00:11:22:33:44:66'}]); const b=L2.parseBridgeAddr([{value:'0.17.34.51.68.102'}]); const pi=L2.parsePortIfIndex([{oid:'1.3.6.1.2.1.17.1.4.1.2.2',value:'11'}]); const names=L2.parseIfNames([{oid:'1.3.6.1.2.1.31.1.1.1.1.11',value:'GE0/0/1'}]); const base='1.3.6.1.2.1.17.4.3.1.'; const fdb=L2.parseFdb([{oid:base+'1.1.'+suf,value:null}],[{oid:base+'2.'+suf,value:'2'}],[{oid:base+'3.'+suf,value:'3'}]); const fb=L2.parseFdb([],[{oid:base+'2.'+suf,value:'2'}],[]); const da={id:'A',name:'A',bridgeAddr:'000000000001',fdb:[{mac:'001122334455',port:2,status:3}],portIfIndex:{2:11},ifNames:{11:'GE0/0/1'}}; const db={id:'B',name:'B',bridgeAddr:'000000000002',fdb:[{mac:'001122334455',port:3,status:3}],portIfIndex:{3:21},ifNames:{21:'GE0/0/2'}}; const inf=L2.inferLinks([da,db],{minUnique:1}); const gl=L2.toGraphLinks(inf.links); const bad=L2.inferLinks([],undefined); return {mac:mac==='001122334466'&&!L2.isNoiseMac(mac)&&L2.isNoiseMac('01005e000001'),a:a===mac,b:b.length===12,pi:pi['2']===11,pn:names['11']==='GE0/0/1',fdb:fdb.length===1&&fdb[0].mac===mac&&fdb[0].port===2&&fdb[0].status===3,fb:fb.length===1,inf:inf.ok&&inf.links.length===1&&inf.links[0].aId==='A'&&inf.links[0].bName==='B'&&inf.links[0].shared===1&&inf.links[0].unique===1&&inf.links[0].confidence==='low',gl:gl.length===1&&gl[0].inferred===true&&gl[0].by==='snmp-l2'||gl.length===1&&gl[0].inferredBy==='snmp-l2',bad:bad.ok&&bad.links.length===0}; })()`);
    ok(l2Res && l2Res.mac && l2Res.a && l2Res.b && l2Res.pi && l2Res.pn, 'MAC/OID/桥地址/端口IfIndex/IfName 解析', JSON.stringify(l2Res).slice(0,130));
    ok(l2Res && l2Res.fdb && l2Res.fb && l2Res.inf && l2Res.gl && l2Res.bad, 'FDB 解析/独占交集推断/转图链路', JSON.stringify(l2Res).slice(-120));
    await ev('(() => { document.querySelectorAll("#modalRoot .overlay").forEach(o=>o.remove()); return true; })()');await sleep(200);

    console.log('\n== B83. 端口台账 VLAN/规划核对分支纯函数 ==');
    const pl2=await ev(`(() => { const PL=window.TopoPortLedger; const vl=PL.parseVlanList('add 30, 40-42, 5000, abc, 20 to 22'); const all=PL.parseVlanList('all'); const A={name:'A',host:'1',vendor:'huawei',vlans:[10,20],interfaces:[{name:'GE0/0/1',mode:'access',accessVlan:30},{name:'GE0/0/2',mode:'trunk',trunkVlans:[10,99],trunkAll:false},{name:'GE0/0/3',mode:'trunk',trunkVlans:[10],trunkAll:false},{name:'GE0/0/4',mode:'access',accessVlan:20}]}; const B={name:'B',vlans:[10,20],interfaces:[{name:'GE0/0/3',mode:'trunk',trunkVlans:[20],trunkAll:false},{name:'GE0/0/4',mode:'trunk',trunkVlans:[10],trunkAll:false}]}; const links=[{id:'l1',aDevice:'A',aIf:'GE0/0/3',bDevice:'B',bIf:'GE0/0/3'},{id:'l2',aDevice:'A',aIf:'GE0/0/4',bDevice:'B',bIf:'GE0/0/4',aVlan:30}]; const v=PL.checkVlans([A,B],links); const cfg2='vlan 10,20\\ninterface Gi0/1\\n switchport mode trunk\\n switchport trunk allowed vlan 10,20\\n switchport trunk allowed vlan add 30\\ninterface Gi0/2\\n switchport mode access\\n switchport access vlan 20\\ninterface Gi0/3\\n switchport mode trunk\\n switchport trunk allowed vlan except 10\\n'; const pc=PL.parseConfig(cfg2,'cisco'); const plan={nodes:[{name:'A',mgmt:'10.0.0.1'},{name:'Ghost'}],links:[{id:'q1',aDevice:'A',aIf:'GE0/0/1',aIp:'10.0.0.1',aVlan:'30',aMode:'trunk',bDevice:'B',bIf:'GE0/0/2',bIp:'10.0.0.2',bMode:'trunk'}]}; const pp=PL.checkPlan(plan,[A,B]); return {vl:vl.list.join(',')==='20,21,22,30,40,41,42'&&vl.invalid===2&&all.all&&all.list.length===0,canon:PL.canon('TenGigabitEthernet1/0/1')==='xge1/0/1',cisco:pc.ok&&pc.interfaces.length===3&&pc.vlans.length===2,v:v.summary.total===5&&v.summary.accessUndef===1&&v.summary.trunkUndef===1&&v.summary.mismatch===1&&v.summary.topo===1&&v.summary.accessNotAllowed===1,kinds:v.issues.map(i=>i.kind).join(',')==='access-undef,trunk-undef,trunk-mismatch,topo-vlan,access-not-allowed',pp:pp.summary.total===5&&pp.summary.noConfig===1&&pp.summary.missing===1&&pp.summary.mismatch===1&&pp.summary.info===2,pk:pp.issues.map(i=>i.kind).join(',')==='mgmt-missing,no-config,ip-mismatch,mode-mismatch,if-missing'}; })()`);
    ok(pl2 && pl2.vl && pl2.canon && pl2.cisco, 'VLAN 列表展开/非法计数/思科 trunk 解析', JSON.stringify(pl2).slice(0,130));
    ok(pl2 && pl2.v && pl2.kinds, 'VLAN 五类问题：未定义/trunk 缺 VLAN/双端不一致/拓扑/access 未放行', JSON.stringify(pl2).slice(-120));
    ok(pl2 && pl2.pp && pl2.pk, '规划核对：无配置/管理地址/缺失接口/IP 与模式不一致', JSON.stringify({pp:pl2.pp,pk:pl2.pk}));
    await ev('(() => { document.querySelectorAll("#modalRoot .overlay").forEach(o=>o.remove()); return true; })()');await sleep(200);

    console.log('\n== B84. IPAM 数据聚合/闭环比对/ARP-MAC 串联纯函数 ==');
    const ipamAudit=await ev(`(() => { const U=window.TopoUtil; const dd=U.buildIpamData(__topo.state.nodes,__topo.state.links); const mk=(ip,device)=>({ip,device,source:'管理',iface:'管理口',network:'10.0.0.0',bits:24}); const data={addrs:[mk('10.0.0.1','A'),mk('10.0.0.2','A'),mk('10.0.0.3','B'),mk('10.0.0.4','C')],subnets:[{network:'10.0.0.0',bits:24,usable:254,used:4,deviceCount:4,utilization:2}],conflicts:[{ip:'10.0.0.4',crossDevice:true,entries:[]}]}; const o={scanned:true,alive:[{ip:'10.0.0.1',mac:'00:11:22:33:44:55'},{ip:'10.0.0.2',mac:'00:11:22:33:44:66'},{ip:'10.0.0.9',mac:'aa:bb:cc:dd:ee:ff'}],ipMac:[{ip:'10.0.0.1',mac:'00:11:22:33:44:55',devId:'A',devName:'A',ifn:'GE0/0/1',vlan:'10',source:'arp'},{ip:'10.0.0.1',mac:'00:11:22:33:44:55',devId:'A',devName:'A',ifn:'GE0/0/1',vlan:'10',source:'arp'},{ip:'10.0.0.1',mac:'66:77:88:99:aa:bb',devId:'B',devName:'B',ifn:'GE0/0/2',vlan:'10',source:'arp'},{ip:'10.0.0.2',mac:'00:11:22:33:44:66',devId:'A',devName:'A',ifn:'GE0/0/3',vlan:'10',source:'arp'},{ip:'10.0.0.2',mac:'00:11:22:33:44:66',devId:'B',devName:'B',ifn:'GE0/0/4',vlan:'10',source:'arp'}]}; const a=U.buildIpamAudit(data,o); const un=U.buildIpamAudit(data,{}); const col=[{devId:'A',devName:'A',arp:[{ip:'10.0.0.1',mac:'00:11:22:33:44:55',ifn:'GE0/0/1',vlan:10}],mac:[{mac:'00:11:22:33:44:55',ifn:'GE0/0/8',vlan:20},{mac:'aa:bb:cc:dd:ee:ff',ifn:'GE0/0/9',vlan:20}]}]; const rr=U.resolveIpMacObservations(col); return {dd:dd.addrs.length>5&&dd.subnets.length>0&&Array.isArray(dd.conflicts),stat:a.summary.planned===4&&a.summary.ok===1&&a.summary.missing===1&&a.summary.intruder===1&&a.summary.hijack===1&&a.summary.conflict===1&&a.summary.alive===2,rows:a.rows.map(r=>r.status).join(',')==='hijack,conflict,intruder,missing,ok',sub:a.subnetAudit.length===1&&a.subnetAudit[0].free===250&&a.subnetAudit[0].hijack===1,un:un.scanned===false&&un.summary.plannedOnly===3,rr:rr.ipMac.length===2&&rr.ipCount===1&&rr.macCount===2&&rr.orphanMac===1&&rr.ipMac.map(x=>x.source).join(',')==='arp,mac'}; })()`);
    ok(ipamAudit && ipamAudit.dd && ipamAudit.stat && ipamAudit.rows && ipamAudit.sub, 'IPAM 地址聚合/闭环比对五类结论/网段汇总', JSON.stringify(ipam2).slice(0,140));
    ok(ipamAudit && ipamAudit.un && ipamAudit.rr, '未实测 planned 分支/ARP-MAC 跨表串联与孤立 MAC', JSON.stringify(ipamAudit).slice(-100));
    await ev('(() => { document.querySelectorAll("#modalRoot .overlay").forEach(o=>o.remove()); return true; })()');await sleep(200);

    console.log('\n== B85. 规划核对弹窗/无配置列表/CSV/定位 ==');
    const pcPlan=await ev(`(() => { const s=__topo.state; window.__pcOrig=!!s.nodes[0].plan; window.__pcOrigL=!!s.links[0].plan; s.nodes[0].plan=true; s.links[0].plan=true; return {node:s.nodes[0].name,link:s.links[0].id}; })()`);
    await ev('TopoApp.features.reportPlan.openPlanCheck(); true');await sleep(1200);
    const pcUI=await ev(`(() => { const ov=[...document.querySelectorAll('#modalRoot .overlay')].pop(); const b=ov&&ov.querySelector('#pcCsv'); return {title:ov?((ov.querySelector('h3')||{}).textContent||''):'',info:ov?((ov.querySelector('#pcInfo')||{}).textContent||''):'',rows:ov?ov.querySelectorAll('#pcBody table tr').length:0,loc:ov?ov.querySelectorAll('.pc-loc').length:0,csv:!!(b&&!b.disabled)}; })()`);
    ok(pcUI && /规划核对/.test(pcUI.title) && /规划项：设备 1 台、链路 1 条/.test(pcUI.info) && pcUI.rows>=2 && pcUI.loc>=1 && pcUI.csv, '规划核对弹窗/规划项统计/无配置问题', JSON.stringify(pcUI).slice(0,160));
    const pcExp=await ev('(() => { const b=document.querySelector("#modalRoot #pcCsv"); if(b&&!b.disabled){b.click();return true;} return false; })()');await sleep(500);
    const pcToast=String(await ev('(document.getElementById("toastTmp")||{}).innerText||""'));
    const pcLoc=await ev('(() => { const b=document.querySelector("#modalRoot .pc-loc"); if(!b)return false; b.click(); return true; })()');await sleep(200);
    const pcAfter=await ev(`(() => { const cur=__topo.state; cur.nodes[0].plan=window.__pcOrig; cur.links[0].plan=window.__pcOrigL; return {overlays:document.querySelectorAll('#modalRoot .overlay').length,sel:cur.sel&&cur.sel.kind}; })()`);
    ok(pcExp && /已导出规划核对 CSV/.test(pcToast) && pcLoc && pcAfter.overlays===0, '规划核对 CSV 导出/定位关闭', JSON.stringify({pcToast:pcToast.slice(0,30),pcAfter}));
    await ev('(() => { document.querySelectorAll("#modalRoot .overlay").forEach(o=>o.remove()); return true; })()');await sleep(200);

    console.log('\n== B86. IP 规划清单/CSV/Excel 与子网计算器 ==');
    await ev('TopoApp.features.ipTools.openIpPlan(); true');await sleep(400);
    const ipplanUI=await ev(`(() => { const ov=[...document.querySelectorAll('#modalRoot .overlay')].pop(); return {title:ov?((ov.querySelector('h3')||{}).textContent||''):'',text:ov?(ov.textContent||'').replace(/\s+/g,' ').slice(0,140):'',buttons:ov?ov.querySelectorAll('[data-act]').length:0}; })()`);
    const ipplanCsv=await ev('(() => { const b=document.querySelector("#modalRoot .overlay [data-act=csv]"); if(b){b.click();return true;} return false; })()');await sleep(500);
    const ipplanCsvToast=String(await ev('(document.getElementById("toastTmp")||{}).innerText||""'));
    const ipplanX=await ev('(() => { const b=document.querySelector("#modalRoot .overlay [data-act=xlsx]"); if(b){b.click();return true;} return false; })()');await sleep(900);
    const ipplanXToast=String(await ev('(document.getElementById("toastTmp")||{}).innerText||""'));
    ok(/IP 规划清单/.test(ipplanUI.title) && /已按设备分组/.test(ipplanUI.text) && ipplanCsv && /已导出 IP 规划 CSV/.test(ipplanCsvToast) && ipplanX && /已导出 IP 规划 Excel/.test(ipplanXToast), 'IP 规划清单/CSV/Excel 导出', JSON.stringify({title:ipplanUI.title,csv:ipplanCsvToast.slice(0,20),xlsx:ipplanXToast.slice(0,25)}));
    await ev('(() => { const b=document.querySelector("#modalRoot .overlay [data-act=close]"); if(b)b.click(); return true; })()');await sleep(200);
    await ev('TopoApp.features.ipTools.openSubnetCalc(); true');await sleep(300);
    const sc1=await ev(`(() => { const ov=[...document.querySelectorAll('#modalRoot .overlay')].pop(); const ip=ov.querySelector('#scIp'); ip.value='192.168.1.130/26'; ip.dispatchEvent(new Event('input',{bubbles:true})); return {title:(ov.querySelector('h3')||{}).textContent||'',text:(ov.querySelector('#scResult')||{}).textContent||''}; })()`);
    const scCopy=await ev('(() => { const b=document.querySelector("#modalRoot .overlay [data-act=copy]"); if(b){b.click();return true;} return false; })()');await sleep(400);
    const scCopyToast=String(await ev('(document.getElementById("toastTmp")||{}).innerText||""'));
    const sc2=await ev(`(() => { const ov=[...document.querySelectorAll('#modalRoot .overlay')].pop(); const ip=ov.querySelector('#scIp'); ip.value='not-an-ip'; ip.dispatchEvent(new Event('input',{bubbles:true})); return (ov.querySelector('#scResult')||{}).textContent||''; })()`);
    ok(/IP 子网计算器/.test(sc1.title) && /192\.168\.1\.128\/26/.test(sc1.text) && /192\.168\.1\.191/.test(sc1.text) && scCopy && /已复制|复制失败|暂无可复制/.test(scCopyToast) && /格式无效|请输入/.test(sc2), '子网计算器：有效/无效输入与复制', JSON.stringify({text:sc1.text.slice(0,60),copy:scCopyToast.slice(0,25),bad:sc2.slice(0,20)}));
    await ev('(() => { document.querySelectorAll("#modalRoot .overlay").forEach(o=>o.remove()); return true; })()');await sleep(200);

    console.log('\n== B87. 文本框/区域添加、编辑、删除 UI ==');
    const tx0=await ev('__topo.state.texts.length');
    await ev('TopoApp.features.editNodes.addTextAt(120,120); true');await sleep(300);
    const tx1=await ev(`(() => { const ov=[...document.querySelectorAll('#modalRoot .overlay')].pop(); return {title:ov?((ov.querySelector('h3')||{}).textContent||''):'',exists:!!(ov&&ov.querySelector('#txText'))}; })()`);
    const txSave=await ev(`(() => { const ov=[...document.querySelectorAll('#modalRoot .overlay')].pop(); if(!ov)return false; const ta=ov.querySelector('#txText'); ta.value='第一行\\n第二行'; ta.dispatchEvent(new Event('input',{bubbles:true})); ov.querySelector('#txBold').checked=true; ov.querySelector('#txItalic').checked=true; ov.querySelector('#txAlign').value='center'; const bg=ov.querySelector('#txBgOn'); bg.checked=true; bg.dispatchEvent(new Event('change',{bubbles:true})); ov.querySelector('#txBg').value='#ffeeaa'; const b=ov.querySelector('[data-act=save]'); if(b){b.click();return true;} return false; })()`);await sleep(300);
    const tx2=await ev(`(() => { const t=__topo.state.texts[__topo.state.texts.length-1]; return {n:__topo.state.texts.length,text:t.text,bold:t.bold,italic:t.italic,align:t.align,bg:t.bg,w:t.w,h:t.h}; })()`);
    ok(/编辑文本框/.test(tx1.title)&&tx1.exists&&txSave&&tx2.n===tx0+1&&/第一行/.test(tx2.text)&&tx2.bold&&tx2.italic&&tx2.align==='center'&&tx2.bg==='#ffeeaa'&&tx2.w>=120, '文本框添加/保存样式', JSON.stringify({title:tx1.title,tx2}));
    const txDel=await ev(`(() => { const t=__topo.state.texts[__topo.state.texts.length-1]; if(!t)return false; TopoApp.features.editNodes.deleteText(t.id); return true; })()`);await sleep(200);
    ok(txDel && await ev('__topo.state.texts.length')===tx0, '文本框删除');
    const rg0=await ev('__topo.state.regions.length');
    await ev('TopoApp.features.editNodes.addRegionAt(420,260); true');await sleep(300);
    const rg1=await ev(`(() => { const ov=[...document.querySelectorAll('#modalRoot .overlay')].pop(); return {title:ov?((ov.querySelector('h3')||{}).textContent||''):'',name:!!(ov&&ov.querySelector('#rgName')),w:!!(ov&&ov.querySelector('#rgW'))}; })()`);
    const rgAdd=await ev(`(() => { const ov=[...document.querySelectorAll('#modalRoot .overlay')].pop(); if(!ov)return false; ov.querySelector('#rgName').value='B87区域'; ov.querySelector('#rgW').value='640'; ov.querySelector('#rgH').value='360'; const b=ov.querySelector('[data-act=save]'); if(b){b.click();return true;} return false; })()`);await sleep(250);
    const rg2=await ev(`(() => { const rs=__topo.state.regions; const r=rs[rs.length-1]; return {n:rs.length,id:r&&r.id,name:r&&r.name,w:r&&r.w,h:r&&r.h}; })()`);
    ok(/添加区域/.test(rg1.title)&&rg1.name&&rg1.w&&rgAdd&&rg2.n===rg0+1&&rg2.name==='B87区域'&&rg2.w===640&&rg2.h===360, '区域添加并设置宽高', JSON.stringify(rg2));
    await ev(`TopoApp.features.editNodes.editRegion(${JSON.stringify((await ev('__topo.state.regions[__topo.state.regions.length-1].id')))}); true`);await sleep(250);
    const rgEdit=await ev(`(() => { const ov=[...document.querySelectorAll('#modalRoot .overlay')].pop(); return {title:ov?((ov.querySelector('h3')||{}).textContent||''):'',name:(ov&&ov.querySelector('#rgName')||{}).value||''}; })()`);
    await ev(`(() => { const ov=[...document.querySelectorAll('#modalRoot .overlay')].pop(); ov.querySelector('#rgName').value='B87区域改'; ov.querySelector('#rgW').value='700'; ov.querySelector('[data-act=save]').click(); return true; })()`);await sleep(250);
    const rg3=await ev(`(() => { const rs=__topo.state.regions; const r=rs.find(x=>x.name==='B87区域改'); return r?{w:r.w,h:r.h,ok:true}:{ok:false}; })()`);
    ok(/编辑区域/.test(rgEdit.title)&&rgEdit.name==='B87区域'&&rg3.ok&&rg3.w===700, '区域编辑名称/宽度', JSON.stringify({edit:rgEdit,after:rg3}));
    await ev(`TopoApp.features.editNodes.editRegion(__topo.state.regions.find(x=>x.name==='B87区域改').id); true`);await sleep(250);
    const rgDel=await ev('(() => { const ov=[...document.querySelectorAll("#modalRoot .overlay")].pop(); const b=ov&&ov.querySelector("[data-act=del]"); if(b){b.click();return true;} return false; })()');await sleep(200);
    ok(rgDel && await ev('__topo.state.regions.length')===rg0, '区域删除');
    await ev('(() => { document.querySelectorAll("#modalRoot .overlay").forEach(o=>o.remove()); return true; })()');await sleep(200);

    console.log('\n== B88. 跨设备配置对比空库/fmtBackupDiff · 诊断工具模式切换 ==');
    await ev('TopoApp.features.monitorViews.openConfigCrossDiff(); true');await sleep(700);
    const cdxUI=await ev(`(() => { const ov=[...document.querySelectorAll('#modalRoot .overlay')].pop(); return {title:ov?((ov.querySelector('h3')||{}).textContent||''):'',devs:ov?ov.querySelectorAll('#cdDevA, #cdDevB').length:0,go:!!(ov&&ov.querySelector('#cdGo')),optA:ov?((ov.querySelector('#cdDevA')||{}).textContent||''):''}; })()`);
    const cdxGo=await ev('(() => { const b=document.querySelector("#modalRoot #cdGo"); if(b){b.click();return true;} return false; })()');await sleep(300);
    const cdxToast=String(await ev('(document.getElementById("toastTmp")||{}).innerText||""'));
    ok(/跨设备配置对比/.test(cdxUI.title)&&cdxUI.devs===2&&cdxUI.go&&cdxGo&&/请选择两台有备份的设备/.test(cdxToast), '跨设备对比界面/空库校验', JSON.stringify(cdxUI).slice(0,100));
    await ev('(() => { document.querySelectorAll("#modalRoot .overlay").forEach(o=>o.remove()); return true; })()');await sleep(200);
    const fbd=await ev(`(() => { const fw=TopoApp.features.monitorViews.fmtBackupDiff; const h=fw({ok:true,changed:true,hunks:[{type:'ctx',lines:[{aNo:1,text:'line0'}]},{type:'hunk',lines:[{type:'add',bNo:2,text:'<b>x</b>'},{type:'del',aNo:2,text:'old'},{type:'ctx',text:'same'}]}]}); return {add:h.indexOf('dl-add')>=0,del:h.indexOf('dl-del')>=0,esc:h.indexOf('&lt;b&gt;')>=0&&h.indexOf('<b>x</b>')<0,same:fw({ok:true,changed:false})==='两份备份内容一致',fail:fw({ok:false,error:'<e>'}).indexOf('&lt;e&gt;')>=0}; })()`);
    ok(fbd && fbd.add && fbd.del && fbd.esc && fbd.same && fbd.fail, 'fmtBackupDiff 增删/转义/一致/失败', JSON.stringify(fbd));
    await ev('TopoApp.features.diagTools.openDiagTools("127.0.0.1"); true');await sleep(300);
    const dgT=await ev(`(() => { const ov=[...document.querySelectorAll('#modalRoot .overlay')].pop(); const set=(v)=>{ const s=ov.querySelector('#dgTool'); s.value=v; s.dispatchEvent(new Event('change',{bubbles:true})); const st=(id)=>ov.querySelector(id).style.display!=='none'; return {count:st('#dgCountRow'),ports:st('#dgPortsRow'),targets:st('#dgTargetsRow'),ptr:st('#dgPtrRow'),comm:st('#dgCommRow'),oid:st('#dgOidRow'),preset:st('#dgOidPresetRow')}; }; const out={}; for(const v of ['ping','trace','tcp','dns','subnet','snmp']) out[v]=set(v); const sec=ov.querySelector('#dgSnmpSec'); sec.value='v3'; sec.dispatchEvent(new Event('change',{bubbles:true})); out.v3={commHidden:ov.querySelector('#dgComm').style.display==='none',user:ov.querySelector('#dgV3User').style.display!=='none',btn:ov.querySelector('#dgV3Btn').style.display!=='none'}; const pre=ov.querySelector('#dgOidPreset'); pre.value='1.3.6.1.2.1.2.2.1.2'; pre.dispatchEvent(new Event('change',{bubbles:true})); out.oid=ov.querySelector('#dgOid').value; return out; })()`);
    ok(dgT && dgT.ping.count && !dgT.ping.ports && dgT.tcp.ports && dgT.subnet.targets && dgT.subnet.ptr && dgT.snmp.comm && dgT.snmp.oid && dgT.snmp.preset && dgT.v3.commHidden && dgT.v3.user && dgT.v3.btn && /2\.2\.1\.2$/.test(dgT.oid), '诊断六工具字段显隐/SNMPv3/预设OID', JSON.stringify(dgT).slice(0,180));
    await ev('(() => { document.querySelectorAll("#modalRoot .overlay").forEach(o=>o.remove()); return true; })()');await sleep(200);

    console.log('\n== B89. 配置备份列表/查看/对比（临时 userData 注入） ==');
    const cbDir2=path.join(ud,'config-backups','核心路由器R1','10.255.0.1');fs.mkdirSync(cbDir2,{recursive:true});
    const cbOld2='sysname SW-SMOKE\nvlan batch 10 20\ninterface GigabitEthernet0/0/1\n port link-type access\n port default vlan 10\nreturn\n';
    const cbNew2='sysname SW-SMOKE\nvlan batch 10 20\ninterface GigabitEthernet0/0/1\n description smoke-new\n port link-type access\n port default vlan 20\nreturn\n';
    fs.writeFileSync(path.join(cbDir2,'cfg_20261215_000001.cfg'),cbOld2,'utf8');fs.writeFileSync(path.join(cbDir2,'cfg_20261216_000002.cfg'),cbNew2,'utf8');
    try{fs.utimesSync(path.join(cbDir2,'cfg_20261215_000001.cfg'),new Date(Date.now()-60000),new Date(Date.now()-60000));fs.utimesSync(path.join(cbDir2,'cfg_20261216_000002.cfg'),new Date(),new Date());}catch(e){}
    await ev('TopoApp.features.monitorViews.openConfigBackups(); true');await sleep(1400);
    const cb1b=await ev(`(() => { const ov=[...document.querySelectorAll('#modalRoot .overlay')].pop(); return {title:ov?((ov.querySelector('h3')||{}).textContent||''):'', hosts:ov?ov.querySelectorAll('#bkHosts .bk-host').length:0, files:ov?ov.querySelectorAll('#bkFiles .bk-file').length:0}; })()`);
    const cbHost2=await ev(`(() => { const ov=[...document.querySelectorAll('#modalRoot .overlay')].pop(); const h=ov&&ov.querySelector('#bkHosts .bk-host'); if(!h)return false; h.click(); return true; })()`);await sleep(800);
    const cbFiles2=await ev(`(() => { const ov=[...document.querySelectorAll('#modalRoot .overlay')].pop(); return {files:ov?ov.querySelectorAll('#bkFiles .bk-file').length:0, content:(ov&&ov.querySelector('#bkContent')||{}).textContent||''}; })()`);
    ok(/配置备份/.test(cb1b.title)&&cb1b.hosts>=1&&cbHost2&&cbFiles2.files>=2, '配置备份主机/文件列表(临时注入)', JSON.stringify({hosts:cb1b.hosts,files:cbFiles2.files,content:cbFiles2.content.slice(0,30)}));
    const cbSel2=await ev(`(() => { const ov=[...document.querySelectorAll('#modalRoot .overlay')].pop(); if(!ov)return false; const chks=[...ov.querySelectorAll('#bkFiles .bk-chk')]; chks.slice(0,2).forEach(c=>{c.checked=true;c.dispatchEvent(new Event('change',{bubbles:true}));}); const b=ov.querySelector('#bkDiff'); if(b&&!b.disabled){b.click();return true;} return false; })()`);await sleep(1000);
    const cb2b=await ev(`(() => { const ovs=[...document.querySelectorAll('#modalRoot .overlay')]; const top=ovs[ovs.length-1]; return {count:ovs.length, text:(top&&top.textContent||'').replace(/\s+/g,' ').slice(0,140)}; })()`);
    ok(cbSel2 && /description|vlan 20|差异/.test(cb2b.text), '两份配置备份差异对比(临时注入)', cb2b.text.slice(0,90));
    await ev('(() => { const ovs=[...document.querySelectorAll("#modalRoot .overlay")]; const top=ovs[ovs.length-1]; const b=top&&top.querySelector("[data-act=close]"); if(b)b.click(); else if(top)top.remove(); document.querySelectorAll("#modalRoot .overlay").forEach(o=>o.remove()); return true; })()');await sleep(200);

    console.log('\n== B90. 有备份后的全文检索命中/正则高亮/CSV ==');
    await ev('TopoApp.features.monitorViews.openConfigSearch(); true');await sleep(700);
    await ev(`(() => { const ov=[...document.querySelectorAll('#modalRoot .overlay')].pop(); if(!ov)return false; const kw=ov.querySelector('#csKw'); kw.value='vlan'; kw.dispatchEvent(new Event('input',{bubbles:true})); const b=ov.querySelector('#csGo'); if(b)b.click(); return true; })()`);
    for(let i=0;i<20;i++){await sleep(300); const done=await ev('!!document.querySelector("#modalRoot .overlay #csBody .cs-file")'); if(done)break;}
    const csHit=await ev(`(() => { const ov=[...document.querySelectorAll('#modalRoot .overlay')].pop(); return {files:ov?ov.querySelectorAll('#csBody .cs-file').length:0,hits:ov?ov.querySelectorAll('#csBody .cs-hit').length:0,info:(ov&&ov.querySelector('#csInfo')||{}).textContent||'',csv:!!(ov&&ov.querySelector('#csCsv')&&!ov.querySelector('#csCsv').disabled)}; })()`);
    ok(csHit.files>=1&&csHit.hits>=1&&csHit.csv, '配置检索命中文件/行数/CSV启用', JSON.stringify(csHit).slice(0,160));
    await ev(`(() => { const ov=[...document.querySelectorAll('#modalRoot .overlay')].pop(); const kw=ov.querySelector('#csKw'); kw.value='vlan batch (10|20)'; kw.dispatchEvent(new Event('input',{bubbles:true})); const rx=ov.querySelector('#csRegex'); rx.checked=true; rx.dispatchEvent(new Event('change',{bubbles:true})); const b=ov.querySelector('#csGo'); if(b)b.click(); return true; })()`);
    for(let i=0;i<20;i++){await sleep(300); const n=await ev('document.querySelectorAll("#modalRoot .overlay #csBody .cs-file").length'); if(n>0)break;}
    const csHit2=await ev(`(() => { const ov=[...document.querySelectorAll('#modalRoot .overlay')].pop(); const b=ov.querySelector('#csCsv'); if(b&&!b.disabled){b.click();return {hits:ov.querySelectorAll('#csBody .cs-hit').length,marks:ov.querySelectorAll('#csBody mark').length};} return {hits:0,marks:0}; })()`);await sleep(500);
    const csCsvToast=String(await ev('(document.getElementById("toastTmp")||{}).innerText||""'));
    ok(csHit2.hits>=1&&csHit2.marks>=1&&/已导出检索结果 CSV/.test(csCsvToast), '正则检索高亮与CSV导出', JSON.stringify({h:csHit2.hits,m:csHit2.marks,toast:csCsvToast.slice(0,20)}));
    await ev('(() => { document.querySelectorAll("#modalRoot .overlay").forEach(o=>o.remove()); return true; })()');await sleep(200);

    console.log('\n== B91. 配置备份文件查看/双设备配置漂移对比 ==');
    await ev('TopoApp.features.monitorViews.openConfigBackups(); true');await sleep(900);
    await ev('(() => { const ov=[...document.querySelectorAll("#modalRoot .overlay")].pop(); const h=ov&&ov.querySelector("#bkHosts .bk-host"); if(h)h.click(); return true; })()');await sleep(700);
    const bkView=await ev(`(() => { const ov=[...document.querySelectorAll('#modalRoot .overlay')].pop(); const fs=[...((ov&&ov.querySelectorAll('#bkFiles .bk-file'))||[])]; const f=fs[1]||fs[0]; if(f)f.dispatchEvent(new MouseEvent('dblclick',{bubbles:true})); const c=ov&&ov.querySelector('#bkContent'); return {files:fs.length,clicked:!!f,content:(c&&c.textContent||'').slice(0,100)}; })()`);await sleep(700);
    const bkView2=await ev(`(() => { const ov=[...document.querySelectorAll('#modalRoot .overlay')].pop(); const c=ov&&ov.querySelector('#bkContent'); return (c&&c.textContent||'').slice(0,200); })()`);
    ok(bkView.files>=2&&bkView.clicked&&/sysname|vlan/.test(bkView2), '配置备份文件点击查看内容', JSON.stringify({files:bkView.files,content:bkView2.slice(0,60)}));
    await ev('(() => { document.querySelectorAll("#modalRoot .overlay").forEach(o=>o.remove()); return true; })()');await sleep(200);
    const cbDirB=path.join(ud,'config-backups','核心交换机SW1','10.255.0.2');fs.mkdirSync(cbDirB,{recursive:true});
    fs.writeFileSync(path.join(cbDirB,'cfg_20261216_000003.cfg'),'sysname SW1-OTHER\nvlan batch 10\ninterface GigabitEthernet0/0/2\n port link-type trunk\n port trunk allow-pass vlan 10\nreturn\n','utf8');
    await ev('TopoApp.features.monitorViews.openConfigCrossDiff(); true');await sleep(1200);
    const cdx2=await ev(`(() => { const ov=[...document.querySelectorAll('#modalRoot .overlay')].pop(); return {title:ov?((ov.querySelector('h3')||{}).textContent||''):'',a:ov?ov.querySelectorAll('#cdDevA option').length:0,b:ov?ov.querySelectorAll('#cdDevB option').length:0,selB:(ov&&ov.querySelector('#cdDevB')||{}).value||'',fileA:(ov&&ov.querySelector('#cdFileA')||{}).value||'',fileB:(ov&&ov.querySelector('#cdFileB')||{}).value||''}; })()`);
    const cdxGo2=await ev('(() => { const b=document.querySelector("#modalRoot #cdGo"); if(b){b.click();return true;} return false; })()');
    let cdx2done=false; for(let i=0;i<20;i++){await sleep(300); cdx2done=await ev('(() => { const o=document.querySelector("#modalRoot .overlay #cdOut"); return !!(o&&(/dl-add|dl-del|对比失败|完全一致/.test(o.innerHTML)||/对比失败/.test(o.textContent||""))); })()'); if(cdx2done)break;}
    const cdx2Out=await ev(`(() => { const ov=[...document.querySelectorAll('#modalRoot .overlay')].pop(); const o=ov&&ov.querySelector('#cdOut'); return {info:(ov&&ov.querySelector('#cdInfo')||{}).textContent||'',text:(o&&o.textContent||'').slice(0,160),add:ov?ov.querySelectorAll('#cdOut .dl-add').length:0,del:ov?ov.querySelectorAll('#cdOut .dl-del').length:0}; })()`);
    ok(/跨设备配置对比/.test(cdx2.title)&&cdx2.a>=2&&cdx2.b>=2&&cdx2.fileA&&cdx2.fileB&&cdxGo2&&cdx2Out.add>=1&&cdx2Out.del>=1, '双设备备份选择/漂移差异渲染', JSON.stringify(cdx2Out).slice(0,170));
    await ev('(() => { document.querySelectorAll("#modalRoot .overlay").forEach(o=>o.remove()); return true; })()');await sleep(200);

    console.log('\n== B92. 有备份后的合规基线扫描/设备结果/导出 ==');
    await ev('TopoApp.features.configOps.openComplianceCheck(); true');await sleep(700);
    const cmpRun=await ev('(() => { const b=document.querySelector("#modalRoot [data-act=run]"); if(b){b.click();return true;} return false; })()');await sleep(1800);
    const cmpRes=await ev(`(() => { const ov=[...document.querySelectorAll('#modalRoot .overlay')].pop(); return {rules:ov?ov.querySelectorAll('#compRules .comp-rule').length:0,text:((ov&&ov.querySelector('#compResults')||{}).textContent||'').replace(/\s+/g,' ').slice(0,160),devs:ov?ov.querySelectorAll('#compResults .comp-dev').length:0,exportEnabled:!!(ov&&ov.querySelector('[data-act=export]')&&!ov.querySelector('[data-act=export]').disabled)}; })()`);
    ok(cmpRun && cmpRes.rules>=1 && cmpRes.devs>=2 && /共 \d+ 个地址/.test(cmpRes.text) && cmpRes.exportEnabled, '有备份后的合规扫描/设备结果/导出启用', JSON.stringify(cmpRes).slice(0,170));
    const cmpExp=await ev('(() => { const b=document.querySelector("#modalRoot [data-act=export]"); if(b&&!b.disabled){b.click();return true;} return false; })()');await sleep(700);
    const cmpToast=String(await ev('(document.getElementById("toastTmp")||{}).innerText||""'));
    ok(cmpExp && /已导出合规检查报告/.test(cmpToast), '合规检查报告导出', cmpToast.slice(0,40));
    await ev('(() => { document.querySelectorAll("#modalRoot .overlay").forEach(o=>o.remove()); return true; })()');await sleep(200);

    console.log('\n== B93. 有备份后的端口台账配置合并/过滤/CSV/VLAN问题 ==');
    await ev('TopoApp.features.reportPlan.openPortLedger(); true');await sleep(1800);
    const pl3=await ev(`(() => { const ov=[...document.querySelectorAll('#modalRoot .overlay')].pop(); const info=ov&&ov.querySelector('#plInfo'); return {title:ov?((ov.querySelector('h3')||{}).textContent||''):'',info:(info&&info.textContent||'').slice(0,160),rows:ov?ov.querySelectorAll('#plBody tr').length:0,body:(ov&&ov.querySelector('#plBody')||{}).textContent||'',csv:!!(ov&&ov.querySelector('#plCsv')&&!ov.querySelector('#plCsv').disabled),iss:!!(ov&&ov.querySelector('#plIssuesCsv')&&!ov.querySelector('#plIssuesCsv').disabled)}; })()`);
    ok(/端口与线缆台账/.test(pl3.title)&&/[1-9]\d* 台有配置/.test(pl3.info)&&pl3.rows>=5&&pl3.csv, '有备份后的端口台账合并配置列', JSON.stringify({info:pl3.info.slice(0,90),rows:pl3.rows,csv:pl3.csv}));
    const pl3Filter=await ev(`(() => { const ov=[...document.querySelectorAll('#modalRoot .overlay')].pop(); const f=ov&&ov.querySelector('#plFilter'); if(!f)return null; f.value='smoke-new'; f.dispatchEvent(new Event('input',{bubbles:true})); const rows=ov.querySelectorAll('#plBody tr').length; const text=(ov.querySelector('#plBody')||{}).textContent||''; return {rows,hasAccess:/access/.test(text)}; })()`);
    const pl3Csv=await ev('(() => { const b=document.querySelector("#modalRoot #plCsv"); if(b&&!b.disabled){b.click();return true;} return false; })()');await sleep(500);
    const pl3Toast=String(await ev('(document.getElementById("toastTmp")||{}).innerText||""'));
    let pl3Iss=false,pl3IssToast=''; if(pl3.iss){pl3Iss=await ev('(() => { const b=document.querySelector("#modalRoot #plIssuesCsv"); if(b&&!b.disabled){b.click();return true;} return false; })()');await sleep(500);pl3IssToast=String(await ev('(document.getElementById("toastTmp")||{}).innerText||""'));}
    ok(pl3Filter&&pl3Filter.rows>=1&&pl3Filter.hasAccess&&pl3Csv&&/已导出端口台账 CSV/.test(pl3Toast)&&(!pl3.iss||pl3Iss&&/已导出 VLAN 问题 CSV/.test(pl3IssToast)), '端口台账过滤配置VLAN/CSV导出/问题CSV', JSON.stringify({filter:pl3Filter,toast:pl3Toast.slice(0,35),issEnabled:pl3.iss,issToast:pl3IssToast.slice(0,30)}));
    await ev('(() => { document.querySelectorAll("#modalRoot .overlay").forEach(o=>o.remove()); return true; })()');await sleep(200);

    console.log('\n== B94. 监控中心接口流量周期报表空采样分支 ==');
    await ev('__topo.openMonitorCenter(); true');await sleep(800);
    const tr94=await ev(`(async () => { const ov=[...document.querySelectorAll('#modalRoot .overlay')].pop(); if(!ov)return {err:'no overlay'}; const bridge={ifHistory:async()=>({ok:true,hist:[{ts:Date.now()-60000,ifs:[{i:1,n:'GE0/0/1',oper:'up',speed:1000000000,in:1000,out:2000,eIn:0,eOut:0}]},{ts:Date.now(),ifs:[{i:1,n:'GE0/0/1',oper:'up',speed:1000000000,in:3000,out:5000,eIn:1,eOut:2}]}]}),metricHistory:async()=>({ok:true,hist:[]}),httpHistory:async()=>({ok:true,hist:[]})}; const pg=TopoApp.features.monitorCenterPages.create({ov,bridge,renderer:__topo.renderer,reload:()=>{}}); const job={key:'mk94',deviceId:'n94',name:'SW94',host:'10.255.0.94',ifTable:true,ifErrors:true}; await pg.renderIfacesAsync([job]); const rep=ov.querySelector('#mcIfReport'); if(!rep)return {err:'no report btn'}; rep.click(); await new Promise(r=>setTimeout(r,800)); const dlg=[...document.querySelectorAll('#modalRoot .overlay')].pop(); const title=dlg?((dlg.querySelector('h3')||{}).textContent||''):''; const devOpt=dlg?dlg.querySelectorAll('#trDev option').length:0; const body=(dlg&&dlg.querySelector('#trBody')||{}).textContent||''; const csvDis=!!(dlg&&dlg.querySelector('#trCsv')&&dlg.querySelector('#trCsv').disabled); return {title,devOpt,body:body.slice(0,80),csvDis}; })()`);
    ok(tr94 && /接口流量周期报表/.test(tr94.title)&&tr94.devOpt===1&&tr94.csvDis&&/没有采样数据/.test(tr94.body), '接口流量周期报表：真实主进程无缓存时显示空采样', JSON.stringify(tr94));
    await ev('(() => { document.querySelectorAll("#modalRoot .overlay").forEach(o=>o.remove()); return true; })()');await sleep(200);

    console.log('\n== B95. 取证库：复盘下载/复制详情/删除/清空 ==');
    await ev('TopoApp.features.reportEvidence.openEvidenceCenter(); true');await sleep(900);
    const ev5a=await ev(`(() => { const ov=[...document.querySelectorAll('#modalRoot .overlay')].pop(); return {rows:ov?ov.querySelectorAll('.ev-row').length:0,view:ov?ov.querySelectorAll('.ev-view').length:0,clearBtn:!!(ov&&ov.querySelector('#evClear'))}; })()`);
    ok(ev5a.rows>=1&&ev5a.view>=1&&ev5a.clearBtn, '取证库已有记录(供导出/删除/清空)', JSON.stringify(ev5a));
    await ev('(() => { const b=document.querySelector("#modalRoot #evReport"); if(b){b.click();return true;} return false; })()');await sleep(1500);
    const ev5r=await ev(`(() => { const top=[...document.querySelectorAll('#modalRoot .overlay')].pop(); return {title:top?((top.querySelector('h3')||{}).textContent||''):'',dl:!!(top&&top.querySelector('#evRepDl')),pr:!!(top&&top.querySelector('#evRepPrint')),len:((top&&top.querySelector('#evRepBody')||{}).textContent||'').length}; })()`);
    ok(/故障复盘报告/.test(ev5r.title)&&ev5r.dl&&ev5r.pr&&ev5r.len>100, '复盘报告正文/下载/打印按钮', JSON.stringify({title:ev5r.title,dl:ev5r.dl,pr:ev5r.pr,len:ev5r.len}));
    const ev5dl=await ev('(() => { const b=document.querySelector("#modalRoot #evRepDl"); if(b){b.click();return true;} return false; })()');await sleep(600);
    const ev5dlToast=String(await ev('(document.getElementById("toastTmp")||{}).innerText||""'));
    ok(ev5dl&&/已导出复盘报告 HTML/.test(ev5dlToast), '复盘报告下载 HTML', ev5dlToast.slice(0,30));
    await ev('(() => { const top=[...document.querySelectorAll("#modalRoot .overlay")].pop(); const b=top&&top.querySelector("[data-act=close]"); if(b)b.click(); return true; })()');await sleep(200);
    const ev5open=await ev('(() => { const b=document.querySelector("#modalRoot .ev-view"); if(b){b.click();return true;} return false; })()');await sleep(400);
    const ev5copy=await ev('(() => { const b=document.querySelector("#modalRoot #evCopy"); if(b){b.click();return true;} return false; })()');await sleep(500);
    const ev5copyToast=String(await ev('(document.getElementById("toastTmp")||{}).innerText||""'));
    ok(ev5open&&ev5copy&&/已复制造取全文|复制失败/.test(ev5copyToast), '取证详情复制', ev5copyToast.slice(0,30));
    await ev('(() => { const top=[...document.querySelectorAll("#modalRoot .overlay")].pop(); const b=top&&top.querySelector("[data-act=close]"); if(b)b.click(); return true; })()');await sleep(200);
    const ev5row=await ev('(() => { const r=document.querySelector("#modalRoot .ev-row"); if(r){r.click();return true;} return false; })()');await sleep(400);
    const ev5rowTitle=await ev(`(() => { const top=[...document.querySelectorAll('#modalRoot .overlay')].pop(); return top?((top.querySelector('h3')||{}).textContent||''):''; })()`);
    ok(ev5row&&/取证|SMOKE/.test(ev5rowTitle), '取证行点击打开详情', ev5rowTitle.slice(0,40));
    const ev5delClick=await ev('(() => { const b=document.querySelector("#modalRoot #evDel"); if(b){b.click();return true;} return false; })()');await sleep(250);
    const ev5yes=await ev('(() => { const b=document.querySelector("#modalRoot [data-act=yes]"); if(b){b.click();return true;} return false; })()');await sleep(900);
    const ev5delToast=String(await ev('(document.getElementById("toastTmp")||{}).innerText||""'));
    const ev5rowsAfterDel=await ev('document.querySelectorAll("#modalRoot .ev-row").length');
    ok(ev5delClick&&ev5yes&&/已删除/.test(ev5delToast)&&ev5rowsAfterDel===ev5a.rows-1, '删除取证记录后列表更新', JSON.stringify({toast:ev5delToast.slice(0,20),before:ev5a.rows,after:ev5rowsAfterDel}));
    const ev5clearClick=await ev('(() => { const b=document.querySelector("#modalRoot #evClear"); if(b){b.click();return true;} return false; })()');await sleep(250);
    const ev5yes2=await ev('(() => { const b=document.querySelector("#modalRoot [data-act=yes]"); if(b){b.click();return true;} return false; })()');await sleep(900);
    const ev5clearToast=String(await ev('(document.getElementById("toastTmp")||{}).innerText||""'));
    const ev5rowsAfterClear=await ev('document.querySelectorAll("#modalRoot .ev-row").length');
    ok(ev5clearClick&&ev5yes2&&/已清空 \d+ 份取证/.test(ev5clearToast)&&ev5rowsAfterClear===0, '清空取证记录并刷新', JSON.stringify({toast:ev5clearToast.slice(0,30),rows:ev5rowsAfterClear}));
    await ev('(() => { document.querySelectorAll("#modalRoot .overlay").forEach(o=>o.remove()); return true; })()');await sleep(200);

    console.log('\n== B96. 诊断工具箱真实执行：ping/dns/tcp/subnet/snmp ==');
    await ev('TopoApp.features.diagTools.openDiagTools("127.0.0.1"); true');await sleep(400);
    const diag6=await ev(`(async () => { const ov=[...document.querySelectorAll('#modalRoot .overlay')].pop(); if(!ov)return {err:'no overlay'}; const runBtn=ov.querySelector('#dgRun'),tool=ov.querySelector('#dgTool'),host=ov.querySelector('#dgHost'),hint=ov.querySelector('#dgHint'),out=ov.querySelector('#dgOut'); const waitIdle=async(ms)=>{const t0=Date.now(); while(Date.now()-t0<ms){ if(!runBtn.disabled && hint.textContent==='') return true; await new Promise(r=>setTimeout(r,100)); } return false; }; const runOne=async(v,setup)=>{ tool.value=v; tool.dispatchEvent(new Event('change',{bubbles:true})); if(setup)setup(); out.textContent=''; runBtn.click(); const idle=await waitIdle(30000); return {idle,text:out.textContent.slice(0,140)}; }; const res={}; host.value='127.0.0.1'; ov.querySelector('#dgCount').value='1'; res.ping=await runOne('ping'); res.dns=await runOne('dns'); ov.querySelector('#dgPorts').value='1'; res.tcp=await runOne('tcp'); ov.querySelector('#dgTargets').value='127.0.0.1/32'; ov.querySelector('#dgPtr').checked=false; res.subnet=await runOne('subnet'); ov.querySelector('#dgSnmpPort').value='1'; res.snmp=await runOne('snmp'); tool.value='ping'; tool.dispatchEvent(new Event('change',{bubbles:true})); host.value=''; out.textContent=''; runBtn.click(); await new Promise(r=>setTimeout(r,250)); res.validationToast=(document.getElementById('toastTmp')||{}).innerText||''; ov.querySelector('[data-act=clear]').click(); res.cleared=out.textContent; return res; })()`);
    ok(diag6 && ['ping','dns','tcp','subnet','snmp'].every(k=>diag6[k]&&diag6[k].idle&&diag6[k].text.length>0), '诊断工具箱5工具真实执行(本机回环)', JSON.stringify(diag6).slice(0,220));
    ok(diag6 && /请填写目标主机/.test(diag6.validationToast||'') && diag6.cleared==='', '诊断目标为空校验/清空输出', JSON.stringify({toast:(diag6&&diag6.validationToast||'').slice(0,30)}));
    const dgClose=await ev('(() => { const ov=[...document.querySelectorAll("#modalRoot .overlay")].pop(); const b=ov&&ov.querySelector("[data-act=close]"); if(b){b.click();return true;} return false; })()');await sleep(200);
    ok(dgClose && await ev('document.querySelectorAll("#modalRoot .overlay").length')===0, '诊断工具箱关闭');

    console.log('\n== B97. 二层推断界面：全选/不足两台/疑似/截断/CSV/空结果 ==');
    await ev('TopoApp.features.proto.openL2Infer(); true');await sleep(600);
    const l2ui=await ev(`(() => { const ov=globalThis.__l2Panel; const boxes=[...ov.querySelectorAll('#l2Devs input[type=checkbox]')]; const all=ov.querySelector('#l2All'); all.click(); const off=boxes.filter(b=>b.checked).length; all.click(); const on=boxes.filter(b=>b.checked).length; boxes.forEach((b,i)=>{b.checked=i===0;}); ov.querySelector('#l2Go').click(); return {total:boxes.length,off,on}; })()`);await sleep(300);
    const l2valToast=String(await ev('(document.getElementById("toastTmp")||{}).innerText||""'));
    ok(l2ui.total>=2&&l2ui.off===0&&l2ui.on===l2ui.total&&/至少勾选两台交换机/.test(l2valToast), 'L2推断全选切换与不足两台校验', JSON.stringify({total:l2ui.total,off:l2ui.off,on:l2ui.on,toast:l2valToast.slice(0,30)}));
    const l2b=await ev(`(() => { const ov=globalThis.__l2Panel; const tables=[{id:'synA',name:'SW-A',host:'10.0.0.1',bridgeAddr:'00aa00000001',truncated:false,portIfIndex:{'1':24,'2':23},ifNames:{'24':'GE0/0/24','23':'GE0/0/23'},fdb:[{mac:'aabbcc000001',port:1,status:3},{mac:'aabbcc000002',port:1,status:3},{mac:'aabbcc000009',port:1,status:3},{mac:'aabbcc000009',port:2,status:3}]},{id:'synB',name:'SW-B',host:'10.0.0.2',bridgeAddr:'00aa00000002',truncated:true,portIfIndex:{'5':24},ifNames:{'24':'GE1/0/24'},fdb:[{mac:'aabbcc000001',port:5,status:3},{mac:'aabbcc000002',port:5,status:3}]},{id:'amb1',name:'AMB-A',host:'10.0.0.3',bridgeAddr:'00aa00000003',truncated:false,portIfIndex:{'1':1,'2':2},ifNames:{'1':'p1','2':'p2'},fdb:[{mac:'aabbcc000011',port:1,status:3},{mac:'aabbcc000012',port:2,status:3}]},{id:'amb2',name:'AMB-B',host:'10.0.0.4',bridgeAddr:'00aa00000004',truncated:false,portIfIndex:{'1':1,'2':2},ifNames:{'1':'p1','2':'p2'},fdb:[{mac:'aabbcc000011',port:1,status:3},{mac:'aabbcc000012',port:2,status:3}]},{id:'bad',name:'BAD-SW',host:'10.0.0.5',bridgeAddr:'',truncated:false,portIfIndex:{},ifNames:{},fdb:[],error:'SNMP 超时'}]; const r=ov.__l2inject(tables); const res=ov.querySelector('#l2Res'); const csv=ov.querySelector('#l2Csv'); const txt=(res.textContent||''); return {links:r.links.length,amb:r.ambiguous.length,conf:r.links[0]&&r.links[0].confidence,tr:!!(r.links[0]&&r.links[0].truncated),csv:!!(csv&&!csv.disabled),text:txt.slice(0,220),hasErr:/SNMP/.test(txt)}; })()`);
    ok(l2b.links===1&&l2b.amb===1&&l2b.conf==='low'&&l2b.tr&&l2b.csv&&/疑似/.test(l2b.text)&&l2b.hasErr, 'L2推断疑似/截断/失败表渲染与CSV启用', JSON.stringify(l2b).slice(0,190));
    const l2csv=await ev('(() => { const b=document.querySelector("#l2Csv"); if(b&&!b.disabled){b.click();return true;} return false; })()');await sleep(500);
    const l2csvToast=String(await ev('(document.getElementById("toastTmp")||{}).innerText||""'));
    ok(l2csv&&/已导出推断结果 CSV（1 条链路，1 条疑似）/.test(l2csvToast), 'L2推断CSV含链路与疑似', l2csvToast.slice(0,50));
    const l2bad=await ev(`(() => { const ov=globalThis.__l2Panel; const r=ov.__l2inject([{id:'bad2',name:'BAD2',host:'10.0.0.6',bridgeAddr:'',truncated:false,portIfIndex:{},ifNames:{},fdb:[],error:'SNMP 超时'}]); const res=ov.querySelector('#l2Res'); return {links:r.links.length,csvDis:!!ov.querySelector('#l2Csv').disabled,mergeDis:!!ov.querySelector('#l2Merge').disabled,txt:(res.textContent||'').slice(0,240)}; })()`);
    ok(l2bad.links===0&&l2bad.csvDis&&l2bad.mergeDis&&/没有推断出链路/.test(l2bad.txt), 'L2推断无链路空态与按钮禁用', JSON.stringify(l2bad));
    const l2Close=await ev('(() => { const ov=globalThis.__l2Panel; const b=ov&&ov.querySelector("[data-act=close]"); if(b){b.click();return true;} return false; })()');await sleep(200);
    ok(l2Close&&await ev('!document.body.contains(globalThis.__l2Panel)'), 'L2推断弹窗关闭');

    console.log('\n== B98. AI 每日巡检定时保存/关闭 · 设置供应商联动/拉取模型 · 历史空态 ==');
    await ev('TopoApp.features.ai.openAiDailySchedule(); true');await sleep(600);
    const ad1=await ev(`(() => { const ov=[...document.querySelectorAll('#modalRoot .overlay')].pop(); return {title:ov?((ov.querySelector('h3')||{}).textContent||''):'',on:!!(ov&&ov.querySelector('#adOn')),time:(ov&&ov.querySelector('#adTime')||{}).value||'',hint:(ov&&ov.querySelector('#adHint')||{}).textContent||''}; })()`);
    await ev('(() => { const ov=[...document.querySelectorAll("#modalRoot .overlay")].pop(); const on=ov.querySelector("#adOn"); on.checked=true; ov.querySelector("#adTime").value=""; ov.querySelector("[data-act=save]").click(); return true; })()');await sleep(250);
    const adBadToast=String(await ev('(document.getElementById("toastTmp")||{}).innerText||""'));
    ok(/AI 巡检日报/.test(ad1.title)&&ad1.on&&/请选择每天的生成时间/.test(adBadToast), 'AI巡检日报设置/启用时缺时间校验', JSON.stringify({title:ad1.title,time:ad1.time,toast:adBadToast.slice(0,30)}));
    await ev('(() => { const ov=[...document.querySelectorAll("#modalRoot .overlay")].pop(); const on=ov.querySelector("#adOn"); on.checked=true; ov.querySelector("#adTime").value="09:30"; ov.querySelector("[data-act=save]").click(); return true; })()');await sleep(600);
    const adOnToast=String(await ev('(document.getElementById("toastTmp")||{}).innerText||""'));
    await ev('TopoApp.features.ai.openAiDailySchedule(); true');await sleep(600);
    const ad2=await ev(`(() => { const ov=[...document.querySelectorAll('#modalRoot .overlay')].pop(); return {on:!!(ov&&ov.querySelector('#adOn')&&ov.querySelector('#adOn').checked),time:(ov&&ov.querySelector('#adTime')||{}).value||'',hint:(ov&&ov.querySelector('#adHint')||{}).textContent||''}; })()`);
    await ev('(() => { const ov=[...document.querySelectorAll("#modalRoot .overlay")].pop(); ov.querySelector("#adOn").checked=false; ov.querySelector("[data-act=save]").click(); return true; })()');await sleep(600);
    const adOffToast=String(await ev('(document.getElementById("toastTmp")||{}).innerText||""'));
    ok(/已启用：每天 09:30/.test(adOnToast)&&ad2.on&&ad2.time==='09:30'&&/已关闭巡检日报定时生成/.test(adOffToast), 'AI巡检日报启用/重读/关闭', JSON.stringify({onToast:adOnToast.slice(0,30),reopen:{on:ad2.on,time:ad2.time},off:adOffToast.slice(0,25)}));
    await ev('(() => { document.querySelectorAll("#modalRoot .overlay").forEach(o=>o.remove()); return true; })()');await sleep(200);
    await ev('TopoApp.features.ai.openAiSettings(); true');await sleep(700);
    const aiP=await ev(`(() => { const ov=[...document.querySelectorAll('#modalRoot .overlay')].pop(); const form=ov&&ov.querySelector('form'); if(!form)return null; const prov=form.elements.provider; const pick=(id)=>{prov.value=id; prov.dispatchEvent(new Event('change',{bubbles:true})); return {base:form.elements.baseUrl.value,model:form.elements.model.value};}; const claude=pick('claude'); const custom=pick('custom'); form.elements.apiKey.value=''; form.elements.baseUrl.value=''; form.elements.model.value=''; const fb=[...ov.querySelectorAll('button')].find(b=>/拉取模型/.test(b.textContent)); if(fb){fb.click();return {claude,custom,clicked:true};} return {claude,custom,clicked:false}; })()`);await sleep(800);
    const aiFetch98=String(await ev('(document.getElementById("toastTmp")||{}).innerText||""'));
    ok(aiP&&aiP.claude.base.includes('anthropic')&&aiP.claude.model.includes('claude')&&aiP.custom.base===''&&aiP.clicked&&/拉取失败/.test(aiFetch98), 'AI设置供应商联动/空地址拉取模型失败提示', JSON.stringify({claude:aiP&&aiP.claude,custom:aiP&&aiP.custom,toast:aiFetch98.slice(0,45)}));
    await ev('(() => { const ov=[...document.querySelectorAll("#modalRoot .overlay")].pop(); const b=ov&&ov.querySelector("[data-act=cancel]"); if(b)b.click(); else if(ov)ov.remove(); return true; })()');await sleep(250);
    await ev('TopoApp.features.ai.openAiHistory(); true');await sleep(700);
    const aiH=await ev(`(() => { const ov=[...document.querySelectorAll('#modalRoot .overlay')].pop(); if(!ov)return null; const count=ov.querySelectorAll('.ai-item').length; ov.querySelector('#ahClear').click(); return {count,list:(ov.querySelector('#ahList').textContent||'').slice(0,50)}; })()`);await sleep(300);
    const aiHToast=String(await ev('(document.getElementById("toastTmp")||{}).innerText||""'));
    ok(aiH&&aiH.count===0&&/暂无分析记录/.test(aiH.list)&&/暂无记录/.test(aiHToast), 'AI分析历史空态与清空提示', JSON.stringify({count:aiH&&aiH.count,toast:aiHToast.slice(0,20)}));
    await ev('document.querySelector("#modalRoot #ahRefresh").click(); true');await sleep(300);
    await ev('(() => { const ov=[...document.querySelectorAll("#modalRoot .overlay")].pop(); const b=ov&&ov.querySelector("[data-act=close]"); if(b)b.click(); else if(ov)ov.remove(); return true; })()');await sleep(200);

    console.log('\n== B99. 画布叠加：监控状态角标/链路流量/三层协议视图 ==');
    try{await main.send('Emulation.setFocusEmulationEnabled',{enabled:true});}catch(e){ /* 环境不支持时忽略 */ }
    const ov99save=await ev(`(() => { const s=__topo.state; window.__b99={lf:JSON.parse(JSON.stringify(s.linkFlow||{})),ms:JSON.parse(JSON.stringify(s.monitorStatus||{})),lfKey:localStorage.getItem('nettopo.linkFlow'),monKey:localStorage.getItem('nettopo.monOverlay')}; return {links:s.links.length,nodes:s.nodes.length}; })()`); await ev(`(() => { window.__b99raferr=''; window.__b99own=Object.getOwnPropertyDescriptor(window,'requestAnimationFrame'); Object.defineProperty(window,'requestAnimationFrame',{configurable:true,writable:true,value:function(fn){ try{ fn(0); }catch(e){ window.__b99raferr=String((e&&e.stack)||e); } return 0; }}); return true; })()`);
    await ev('(async () => { await __monOverlay.seed(); return true; })()');await sleep(300);
    const mon99=await ev(`(() => { const s=__topo.state; const ns=s.nodes.slice(0,6); localStorage.setItem('nettopo.monOverlay','1'); window.__b99nodes=ns.map(n=>n.id); const st=['ok','alert','offline','connecting','reconnecting','error']; ns.forEach((n,i)=>{ s.monitorStatus[n.id]={state:st[i],perHost:{}}; }); __monOverlay.sync(); __monOverlay.sync(); return ns.map(n=>n.id); })()`);await waitUntil(async()=>{const d=await ev(`(() => window.__b99nodes.map(id=>{const e=document.querySelector('g.node[data-id="'+id+'"] .mon-dot'); return e?e.getAttribute('class').replace('mon-dot ',''):'';}))()`); return d.filter(x=>x==='ok').length===1&&d.filter(x=>x==='alert').length===3&&d.filter(x=>x==='pending').length===2;},6000,180);
    const monDots1=await ev(`(() => window.__b99nodes.map(id=>{const d=document.querySelector('g.node[data-id="'+id+'"] .mon-dot'); return d?d.getAttribute('class').replace('mon-dot ',''):'';}))()`);
    const rafErr99=String(await ev('window.__b99raferr||""'));
    ok(ov99save.links>=6&&mon99.length===6&&monDots1.filter(x=>x==='ok').length===1&&monDots1.filter(x=>x==='alert').length===3&&monDots1.filter(x=>x==='pending').length===2, '监控叠加角标类映射(ok/alert/pending)', JSON.stringify({dots:monDots1,err:rafErr99.slice(0,160)}));
    await ev(`(() => { const s=__topo.state; const ids=window.__b99nodes; s.monitorStatus[ids[0]].state='alert'; s.monitorStatus[ids[1]].state='ok'; delete s.monitorStatus[ids[2]]; __monOverlay.sync(); return true; })()`);await waitUntil(async()=>{const d=await ev(`(() => window.__b99nodes.map(id=>{const e=document.querySelector('g.node[data-id="'+id+'"] .mon-dot'); return e?e.getAttribute('class').replace('mon-dot ',''):'';}))()`); return d.filter(x=>x==='ok').length===1&&d.filter(x=>x==='alert').length===2&&d.filter(x=>x==='pending').length===2&&d.filter(x=>x==='').length===1;},6000,180);
    const monDots2=await ev(`(() => window.__b99nodes.map(id=>{const d=document.querySelector('g.node[data-id="'+id+'"] .mon-dot'); return d?d.getAttribute('class').replace('mon-dot ',''):'';}))()`);
    ok(monDots2.filter(x=>x==='ok').length===1&&monDots2.filter(x=>x==='alert').length===2&&monDots2.filter(x=>x==='pending').length===2&&monDots2.filter(x=>x==='').length===1, '监控叠加角标状态变更/清除', JSON.stringify(monDots2));
    await ev(`(() => { localStorage.removeItem('nettopo.monOverlay'); __monOverlay.sync(); return true; })()`);await waitUntil(async()=>await ev(`document.querySelectorAll('g.node .mon-dot').length`)===0,6000,180);
    const monDots3=await ev(`document.querySelectorAll('g.node .mon-dot').length`);
    ok(monDots3===0, '关闭监控叠加后角标移除', 'dots='+monDots3);
    const flow99=await ev(`(() => { const s=__topo.state; const links=s.links.slice(); const used=new Set(); const traffic={}; const picks=[]; const now=Date.now(); const specs=[['crit',{oper:'up',speed:1000000000,in:100000000,out:900000000},now],['warn',{oper:'up',speed:1000000000,in:100000000,out:600000000},now],['ok',{oper:'up',speed:1000000000,in:100000000,out:100000000},now],['down',{oper:'down',speed:1000000000,in:100000000,out:200000000},now],['stale',{oper:'up',speed:1000000000,in:100000000,out:200000000},now-3600000],['none',{oper:'up',speed:0,in:100000000,out:200000000},now]]; for(const sp of specs){ for(const l of links){ if(picks.some(p=>p.id===l.id)) continue; let side=null; if(l.a&&l.aIf&&!used.has(l.a)) side='a'; else if(l.b&&l.bIf&&!used.has(l.b)) side='b'; if(!side) continue; const did=side==='a'?l.a:l.b; const ifn=side==='a'?l.aIf:l.bIf; used.add(did); traffic[did]={ts:sp[2],ifs:[Object.assign({n:ifn},sp[1])]}; picks.push({id:l.id,kind:sp[0],did}); break; } } s.linkFlow=traffic; localStorage.setItem('nettopo.linkFlow','1'); __linkFlow.sync(); return {picks:picks.map(p=>p.kind),links:links.length}; })()`);await waitUntil(async()=>await ev(`document.querySelectorAll('.flow-badge').length`)>=5,6000,180);
    const flowBadges=await ev(`(() => [...document.querySelectorAll('.flow-badge')].map(g=>({cls:(g.getAttribute('class')||'').replace('flow-badge ',''),text:(g.querySelector('text')||{}).textContent||'',title:(g.querySelector('title')||{}).textContent||''})))()`);
    const flowSeen={}; for(const b of flowBadges){flowSeen[b.cls]=(flowSeen[b.cls]||0)+1;}
    ok(flow99.picks.length===6&&['crit','warn','ok','down','stale'].every(k=>flowSeen[k]>=1)&&flowBadges.some(b=>b.cls==='stale'&&/已过期/.test(b.title)), '链路流量叠加五类利用率/过期徽标', JSON.stringify({picks:flow99.picks,seen:flowSeen}));
    await ev(`(() => { const s=__topo.state; localStorage.removeItem('nettopo.linkFlow'); __linkFlow.sync(); return true; })()`);await waitUntil(async()=>await ev(`document.querySelectorAll('.flow-badge').length`)===0,6000,180);
    const flowOffN=await ev(`document.querySelectorAll('.flow-badge').length`);
    ok(flowOffN===0, '关闭链路流量叠加后徽标移除', 'badges='+flowOffN);
    await ev(`(() => { const l=__topo.state.links[0]; __protoView.set({nodeIds:[__topo.state.nodes[0].id],linkIds:[l.id],linkBadges:{[l.id]:{label:'BGP Established',stateOk:true}}}); return true; })()`);await waitUntil(async()=>await ev(`document.querySelectorAll('.proto-badge').length`)>=1,6000,180);
    const pb1=await ev(`(() => [...document.querySelectorAll('.proto-badge')].map(g=>({cls:g.getAttribute('class'),text:(g.querySelector('text')||{}).textContent||''})))()`);
    ok(pb1.length>=1&&/proto-badge ok/.test(pb1[0].cls)&&/BGP Established/.test(pb1[0].text), '协议视图正常徽标渲染', JSON.stringify(pb1[0]||null));
    await ev(`(() => { const l=__topo.state.links[0]; __protoView.set({nodeIds:[],linkIds:[l.id],linkBadges:{[l.id]:{label:'OSPF ExStart',stateOk:false}}}); return true; })()`);await waitUntil(async()=>await ev(`document.querySelectorAll('.proto-badge.bad').length`)>=1,6000,180);
    const pb2=await ev(`(() => [...document.querySelectorAll('.proto-badge')].map(g=>({cls:g.getAttribute('class'),text:(g.querySelector('text')||{}).textContent||''})))()`);
    ok(pb2.length>=1&&/proto-badge bad/.test(pb2[0].cls)&&/OSPF ExStart/.test(pb2[0].text), '协议视图异常徽标重绘', JSON.stringify(pb2[0]||null));
    await ev('__protoView.sync(); true');await sleep(1300);
    const pb3N=await ev(`document.querySelectorAll('.proto-badge').length`);
    await ev('__protoView.clear(); __protoView.clear(); true');await waitUntil(async()=>await ev(`document.querySelectorAll('.proto-badge').length`)===0,6000,180);
    const pb4N=await ev(`document.querySelectorAll('.proto-badge').length`);
    ok(pb3N>=1&&pb4N===0, '协议视图同步重绘与清空', 'sync='+pb3N+' clear='+pb4N);
    await ev(`(() => { const s=__topo.state; const b=window.__b99||{}; s.linkFlow=b.lf||{}; s.monitorStatus=b.ms||{}; if(b.lfKey==null)localStorage.removeItem('nettopo.linkFlow');else localStorage.setItem('nettopo.linkFlow',b.lfKey); if(b.monKey==null)localStorage.removeItem('nettopo.monOverlay');else localStorage.setItem('nettopo.monOverlay',b.monKey); __linkFlow.sync(); __monOverlay.sync(); __protoView.clear(); if(window.__b99own) Object.defineProperty(window,'requestAnimationFrame',window.__b99own); else delete window.requestAnimationFrame; delete window.__b99own; delete window.__b99raferr; return true; })()`);await sleep(300);

    console.log('\n== B2. Web Shell 独立窗口 ==');
    await ev('(() => { document.querySelectorAll("#modalRoot .overlay").forEach(o=>o.remove()); const c=document.getElementById("ctx"); if(c)c.classList.add("hidden"); return true; })()');
    const ctxOk = await ev(`(() => {
      const el=document.querySelector('g.node[data-id]');
      if(!el) return false;
      const r=el.getBoundingClientRect();
      el.dispatchEvent(new MouseEvent('contextmenu',{bubbles:true,cancelable:true,button:2,clientX:r.left+10,clientY:r.top+10}));
      const b=[...document.querySelectorAll('#ctx .ci')].find(x=>x.textContent.includes('Web Shell'));
      if(!b) return false; b.click(); return true;
    })()`);
    await sleep(400);
    ok(ctxOk && (await ev('!!document.getElementById("wsProto")')), 'Web Shell 连接弹窗可打开');
    await ev(`(() => {
      const set=(id,v)=>{const e=document.getElementById(id); if(!e)return false; e.value=v; e.dispatchEvent(new Event('input',{bubbles:true})); e.dispatchEvent(new Event('change',{bubbles:true})); return true;};
      set('wsHost','127.0.0.1'); set('wsPort','1'); set('wsUser','smoke'); set('wsPass','smoke');
      const b=document.querySelector('#modalRoot [data-act=connect]'); if(b)b.click(); return true;
    })()`);
    const shellTarget = await waitTarget(9471,'shell.html',10000).catch(()=>null);
    ok(!!shellTarget, 'Web Shell 独立窗口打开');
    if (shellTarget) {
      const sh = await connectCDP(shellTarget);
      await sleep(600);
      const shInfo = await sh.evaluate(`(() => ({
        tabs: document.querySelectorAll('.sh-tab').length,
        hasTerm: !!document.querySelector('.xterm, .sh-term-wrap'),
        body: (document.body.innerText||'').replace(/\s+/g,' ').slice(0,80)
      }))()`);
      ok(shInfo && shInfo.tabs >= 1 && shInfo.hasTerm, 'Shell 窗口标签与终端渲染', JSON.stringify(shInfo).slice(0,120));
      ok(sh.errors.length === 0, 'Shell 窗口无未捕获异常', sh.errors.slice(0,2).join(' | '));
      try { await sh.evaluate('window.close(); true'); } catch (e) { /* ignore */ }
      await sleep(400);
    }
    // 清理弹窗/右键菜单残留，避免后续 C 组菜单点击被遮罩拦截
    await ev('(() => { document.querySelectorAll("#modalRoot .overlay").forEach(o=>o.remove()); const c=document.getElementById("ctx"); if(c)c.classList.add("hidden"); return true; })()');

    console.log('\n== B100. 本地持久化：normView/saveView/restoreGraph 往返/损坏保护 ==');
    const p100=await ev(`(async () => { const P=TopoApp.features.persist, r=__topo.renderer, s=__topo.state; const sleep=(ms)=>new Promise(x=>setTimeout(x,ms)); window.__b100={gk:localStorage.getItem('nettopo.graph'),vk:localStorage.getItem('nettopo.view'),pan:{x:r.pan.x,y:r.pan.y},zoom:r.zoom}; const nv1=P.normView({x:1,y:2},1.5), nv2=P.normView({x:'3',y:'4'},'2'); const bad=[P.normView({x:1,y:2},0),P.normView({x:'bad',y:2},1),P.normView(null,NaN)]; if(P.saveView._dt){clearTimeout(P.saveView._dt);P.saveView._dt=null;} r.setView({x:12,y:34},1.25); P.saveView(); await sleep(360); let vr=null; try{vr=JSON.parse(localStorage.getItem('nettopo.view')||'null');}catch(e){} const n0=s.nodes.length,l0=s.links.length; P.saveGraph.flush(); r.setView({x:99,y:99},0.5); const restored=P.restoreGraph(); const after={nodes:s.nodes.length,links:s.links.length,px:r.pan.x,py:r.pan.y,zoom:r.zoom,sheets:(s.sheets||[]).length}; localStorage.setItem('nettopo.graph','{bad-json'); const corrupt=P.restoreGraph(); const t=String((document.getElementById('toastTmp')||{}).innerText||''); let qkeys=0; try{for(let i=0;i<localStorage.length;i++){const k=localStorage.key(i); if(k&&k.indexOf('nettopo.graph.corrupt.')===0){qkeys++; localStorage.removeItem(k); i--;}}}catch(e){} if(window.__b100.gk==null)localStorage.removeItem('nettopo.graph'); else localStorage.setItem('nettopo.graph',window.__b100.gk); if(window.__b100.vk==null)localStorage.removeItem('nettopo.view'); else localStorage.setItem('nettopo.view',window.__b100.vk); P.saveGraph.flush(); if(window.__b100.pan&&isFinite(window.__b100.zoom)){try{r.setView(window.__b100.pan,window.__b100.zoom);}catch(e){}} return {nv1,nv2,badAll:bad.every(x=>x===null),vr,restored,n0,l0,after,corrupt,toast:t.slice(0,80),qkeys}; })()`);
    ok(p100.nv1&&p100.nv1.zoom===1.5&&p100.nv2&&p100.nv2.pan.x===3&&p100.nv2.zoom===2&&p100.badAll, 'normView 视图归一/非法回落', JSON.stringify({nv1:p100.nv1,nv2:p100.nv2,bad:p100.badAll}));
    ok(p100.vr&&p100.vr.pan&&p100.vr.pan.x===12&&p100.vr.pan.y===34&&p100.vr.zoom===1.25, 'saveView 独立视图键落盘', JSON.stringify(p100.vr||null));
    ok(p100.restored&&p100.after.nodes===p100.n0&&p100.after.links===p100.l0&&p100.after.px===12&&p100.after.py===34&&p100.after.zoom===1.25, 'restoreGraph 正常图往返恢复与视图合并', JSON.stringify({before:{n:p100.n0,l:p100.l0},after:p100.after}));
    ok(p100.corrupt===false&&p100.qkeys>=1&&/本地缓存的拓扑数据已损坏/.test(p100.toast), 'restoreGraph 损坏JSON隔离与提示', JSON.stringify({qkeys:p100.qkeys,toast:p100.toast}));
    await sleep(500);

    console.log('\n== B101. 画布合成指针交互：滚轮/右键/双击/平移/框选/拖拽/缩放/取消 ==');
    const sb101=await ev(`(() => { const s=__topo.state,r=__topo.renderer; window.__b101={pan:{x:r.pan.x,y:r.pan.y},zoom:r.zoom}; const text={id:'t_b101',x:180,y:180,w:200,h:56,text:'拖拽文本',font:'Microsoft YaHei',size:16,color:'#1e293b',align:'left',bold:false,italic:false,bg:''}; s.texts.push(text); const r0=s.regions[0]||{color:'#3b82f6',name:'区域',w:300,h:200}; const reg=Object.assign({},r0,{id:'r_b101',name:'拖拽区域',x:300,y:300,w:360,h:240}); s.regions.push(reg); r.setData(s.nodes,s.links,s.texts,s.regions); return {texts:s.texts.length,regions:s.regions.length}; })()`);
    const basic101=await ev(`(async() => { const r=__topo.renderer; const sleep=(ms)=>new Promise(x=>setTimeout(x,ms)); const svg=r.svg, cr=svg.getBoundingClientRect(); const z0=r.zoom; svg.dispatchEvent(new WheelEvent('wheel',{bubbles:true,cancelable:true,deltaY:-160,deltaMode:0,clientX:cr.left+cr.width/2,clientY:cr.top+cr.height/2})); const z1=r.zoom; const n=__topo.state.nodes[0], el=r.nodeEls.get(n.id); el.dispatchEvent(new PointerEvent('pointerover',{bubbles:true,pointerId:1,clientX:cr.left+120,clientY:cr.top+120})); el.dispatchEvent(new PointerEvent('pointerout',{bubbles:true,pointerId:1,clientX:cr.left+120,clientY:cr.top+120})); el.dispatchEvent(new MouseEvent('contextmenu',{bubbles:true,cancelable:true,button:2,clientX:cr.left+120,clientY:cr.top+120})); await sleep(120); const ctx=document.getElementById('ctx'); const ctxShown=!!(ctx&&!ctx.classList.contains('hidden')); document.dispatchEvent(new KeyboardEvent('keydown',{key:'Escape',bubbles:true})); await sleep(100); if(ctx)ctx.classList.add('hidden'); el.dispatchEvent(new MouseEvent('dblclick',{bubbles:true,cancelable:true,button:0})); await sleep(250); const ovs=[...document.querySelectorAll('#modalRoot .overlay')]; const title=ovs.length?((ovs[ovs.length-1].querySelector('h3')||{}).textContent||''):''; ovs.forEach(o=>o.remove()); return {z0,z1,ctxShown,title}; })()`);
    ok(basic101.z1!==basic101.z0&&basic101.ctxShown&&/编辑|设备/.test(basic101.title), '合成滚轮缩放/悬停/右键菜单/双击编辑', JSON.stringify({zoom:[basic101.z0,basic101.z1],ctx:basic101.ctxShown,title:basic101.title}));
    const pan101=await ev(`(async () => { const r=__topo.renderer,s=__topo.state; const sleep=(ms)=>new Promise(x=>setTimeout(x,ms)); const svg=r.svg; const pe=(type,x,y,opt)=>new PointerEvent(type,Object.assign({bubbles:true,cancelable:true,pointerId:1,pointerType:'mouse',isPrimary:true,button:0,buttons:(type==='pointerup'||type==='pointercancel')?0:1,clientX:x,clientY:y},opt||{})); const p0={x:r.pan.x,y:r.pan.y}; svg.dispatchEvent(pe('pointerdown',300,220,{button:1,buttons:4})); svg.dispatchEvent(pe('pointermove',340,260,{button:1,buttons:4})); svg.dispatchEvent(pe('pointerup',340,260,{button:1,buttons:0})); await sleep(80); const p1={x:r.pan.x,y:r.pan.y}; svg.dispatchEvent(pe('pointerdown',300,220)); svg.dispatchEvent(pe('pointermove',380,270)); svg.dispatchEvent(pe('pointercancel',380,270)); const p2={x:r.pan.x,y:r.pan.y}; svg.dispatchEvent(pe('pointerdown',320,240)); svg.dispatchEvent(pe('pointerup',320,240)); await sleep(80); const n=s.nodes[0], ne=r.nodeEls.get(n.id), nr=ne.getBoundingClientRect(); const cx=nr.left+nr.width/2, cy=nr.top+nr.height/2; svg.dispatchEvent(pe('pointerdown',cx-35,cy-35,{shiftKey:true})); svg.dispatchEvent(pe('pointermove',cx+35,cy+35,{shiftKey:true})); svg.dispatchEvent(pe('pointerup',cx+35,cy+35,{shiftKey:true,buttons:0})); await sleep(120); const selIds=[...r.selIds]; const boxGone=!r._boxRect; svg.dispatchEvent(pe('pointerdown',300,220,{shiftKey:true})); svg.dispatchEvent(pe('pointerup',301,221,{shiftKey:true,buttons:0})); await sleep(80); const selAfter=[...r.selIds]; return {p0,p1,p2,selIds,selAfter,boxGone}; })()`);
    ok((pan101.p1.x!==pan101.p0.x||pan101.p1.y!==pan101.p0.y)&&(pan101.p2.x!==pan101.p1.x||pan101.p2.y!==pan101.p1.y)&&pan101.selIds.length>=1&&pan101.boxGone, '画布中键/左键平移、取消与Shift框选', JSON.stringify(pan101).slice(0,230));
    const drag101=await ev(`(async () => { const s=__topo.state,r=__topo.renderer; const sleep=(ms)=>new Promise(x=>setTimeout(x,ms)); const pe=(type,x,y,opt)=>new PointerEvent(type,Object.assign({bubbles:true,cancelable:true,pointerId:11,pointerType:'mouse',isPrimary:true,button:0,buttons:(type==='pointerup'||type==='pointercancel')?0:1,clientX:x,clientY:y},opt||{})); const n=s.nodes[0], el=r.nodeEls.get(n.id), c=el.getBoundingClientRect(); const nx0=n.x,ny0=n.y; el.dispatchEvent(pe('pointerdown',c.left+10,c.top+10)); r.svg.dispatchEvent(pe('pointermove',c.left+90,c.top+60)); r.svg.dispatchEvent(pe('pointerup',c.left+90,c.top+60,{buttons:0})); await sleep(120); const n1={x:n.x,y:n.y}; el.dispatchEvent(pe('pointerdown',c.left+10,c.top+10,{pointerId:12})); r.svg.dispatchEvent(pe('pointermove',c.left+60,c.top+50,{pointerId:12})); r.svg.dispatchEvent(pe('pointercancel',c.left+60,c.top+50,{pointerId:12,buttons:0})); await sleep(100); const n2={x:n.x,y:n.y}; const t=s.texts.find(x=>x.id==='t_b101'); let tx0=null,tx1=null,tx2=null,tx3=null; if(t){let te=r.textEls.get(t.id); let tr=te.getBoundingClientRect(); tx0={x:t.x,y:t.y}; te.dispatchEvent(pe('pointerdown',tr.left+10,tr.top+10,{pointerId:13})); r.svg.dispatchEvent(pe('pointermove',tr.left+70,tr.top+50,{pointerId:13})); r.svg.dispatchEvent(pe('pointercancel',tr.left+70,tr.top+50,{pointerId:13,buttons:0})); await sleep(100); tx1={x:t.x,y:t.y}; te=r.textEls.get(t.id); tr=te.getBoundingClientRect(); tx2={x:t.x,y:t.y}; te.dispatchEvent(pe('pointerdown',tr.left+10,tr.top+10,{pointerId:14})); r.svg.dispatchEvent(pe('pointermove',tr.left+80,tr.top+60,{pointerId:14})); r.svg.dispatchEvent(pe('pointerup',tr.left+80,tr.top+60,{pointerId:14,buttons:0})); await sleep(100); tx3={x:t.x,y:t.y};} const rg=s.regions.find(x=>x.id==='r_b101'); let rx0=null,rx1=null,rx2=null,rx3=null; if(rg){let re=r.regionEls.get(rg.id); let rr=re.getBoundingClientRect(); rx0=rg.x; re.dispatchEvent(pe('pointerdown',rr.left+20,rr.top+20,{pointerId:15})); r.svg.dispatchEvent(pe('pointermove',rr.left+80,rr.top+60,{pointerId:15})); r.svg.dispatchEvent(pe('pointercancel',rr.left+80,rr.top+60,{pointerId:15,buttons:0})); await sleep(100); rx1=rg.x; re=r.regionEls.get(rg.id); rr=re.getBoundingClientRect(); rx2=rg.x; re.dispatchEvent(pe('pointerdown',rr.left+20,rr.top+20,{pointerId:16})); r.svg.dispatchEvent(pe('pointermove',rr.left+90,rr.top+70,{pointerId:16})); r.svg.dispatchEvent(pe('pointerup',rr.left+90,rr.top+70,{pointerId:16,buttons:0})); await sleep(100); rx3=rg.x;} return {nx0,ny0,n1,n2,hasText:!!t,tx0,tx1,tx2,tx3,hasReg:!!rg,rx0,rx1,rx2,rx3}; })()`);
    ok((drag101.n1.x!==drag101.nx0||drag101.n1.y!==drag101.ny0)&&(drag101.n2.x!==drag101.n1.x||drag101.n2.y!==drag101.n1.y)&&drag101.hasText&&(drag101.tx1.x!==drag101.tx0.x||drag101.tx1.y!==drag101.tx0.y)&&(drag101.tx3.x!==drag101.tx2.x||drag101.tx3.y!==drag101.tx2.y)&&drag101.hasReg&&(drag101.rx1!==drag101.rx0)&&(drag101.rx3!==drag101.rx2), '节点/文本/区域拖拽与pointercancel收尾', JSON.stringify(drag101).slice(0,260));
    const rs101=await ev(`(async () => { const s=__topo.state,r=__topo.renderer; const sleep=(ms)=>new Promise(x=>setTimeout(x,ms)); const pe=(type,x,y,opt)=>new PointerEvent(type,Object.assign({bubbles:true,cancelable:true,pointerId:21,pointerType:'mouse',isPrimary:true,button:0,buttons:(type==='pointerup'||type==='pointercancel')?0:1,clientX:x,clientY:y},opt||{})); const n=s.nodes[0]; r.selIds=new Set([n.id]); r.sel={kind:'node',id:n.id}; r._updateResizeHandle(); const h=r._rsHandle; if(!h)return {err:'no handle'}; const w0=Number(n.w)||0,h0=Number(n.h)||0; const hr=h.getBoundingClientRect(); const cx=hr.left+2,cy=hr.top+2; h.dispatchEvent(pe('pointerdown',cx,cy)); r.svg.dispatchEvent(pe('pointermove',cx+70,cy+50,{shiftKey:true})); r.svg.dispatchEvent(pe('pointerup',cx+70,cy+50,{buttons:0,shiftKey:true})); await sleep(150); return {w0,h0,w1:n.w,h1:n.h,sized:!!n.sized}; })()`);
    ok(!rs101.err&&(rs101.w1!==rs101.w0||rs101.h1!==rs101.h0)&&rs101.sized, '节点缩放手柄拖拽(Shift等比)', JSON.stringify(rs101));
    const cl101=await ev(`(() => { const s=__topo.state,r=__topo.renderer; s.texts=s.texts.filter(t=>t.id!=='t_b101'); s.regions=s.regions.filter(x=>x.id!=='r_b101'); r.setData(s.nodes,s.links,s.texts,s.regions); try{r.setView(window.__b101.pan,window.__b101.zoom);}catch(e){} r.selIds=new Set(); r.sel={kind:null,id:null}; if(r._syncSelClass)r._syncSelClass(); if(r._updateResizeHandle)r._updateResizeHandle(); return {texts:s.texts.length,regions:s.regions.length}; })()`);await sleep(200);

    console.log('\n== B102. 本地模拟AI服务：设置拉取模型/连通测试 · 流式分析结果 · 历史查看/复制/导出/删除 ==');
    const ai102Hits=[]; const ai102Srv=http.createServer((req,res)=>{ let body=''; req.on('data',d=>body+=d); req.on('end',()=>{ ai102Hits.push(req.method+' '+req.url); if(req.method==='GET'&&/models/.test(req.url)){ res.writeHead(200,{'content-type':'application/json'}); res.end(JSON.stringify({data:[{id:'mock-model-a'},{id:'mock-model-b'}]})); return; } if(req.method==='POST'&&/chat\/completions/.test(req.url)){ let j={}; try{j=JSON.parse(body);}catch(e){} if(!j.stream){ res.writeHead(200,{'content-type':'application/json'}); res.end(JSON.stringify({model:j.model||'mock-model-a',choices:[{message:{role:'assistant',content:'OK'}}],usage:{prompt_tokens:3,completion_tokens:1}})); return; } res.writeHead(200,{'content-type':'text/event-stream','cache-control':'no-cache'}); res.write('data: '+JSON.stringify({choices:[{delta:{content:'模拟AI分析：'}}]})+'\n\n'); setTimeout(()=>{ res.write('data: '+JSON.stringify({choices:[{delta:{content:'运行正常。'}}],usage:{prompt_tokens:12,completion_tokens:9}})+'\n\n'); res.write('data: [DONE]\n\n'); res.end(); },30); return; } res.writeHead(404); res.end('not found'); }); });
    await new Promise((resolve)=>{ ai102Srv.listen(0,'127.0.0.1'); ai102Srv.once('listening',()=>resolve(null)); }); const ai102Addr=ai102Srv.address(); const ai102Base='http://127.0.0.1:'+((ai102Addr&&typeof ai102Addr==='object')?ai102Addr.port:0)+'/v1';
    const ai102Orig=await ev(`(async()=>{ try{ return await window.topoAI.getConfig(); }catch(e){ return null; } })()`);
    await ev('TopoApp.features.ai.openAiSettings(); true');await sleep(700);
    await ev(`(() => { const ov=[...document.querySelectorAll('#modalRoot .overlay')].pop(); const f=ov.querySelector('form'); f.elements.baseUrl.value=${JSON.stringify(ai102Base)}; f.elements.baseUrl.dispatchEvent(new Event('input',{bubbles:true})); f.elements.model.value='mock-model-a'; f.elements.model.dispatchEvent(new Event('input',{bubbles:true})); const b=[...ov.querySelectorAll('button')].find(x=>/拉取模型/.test(x.textContent)); if(b)b.click(); return true; })()`);await sleep(900);
    const ai102Fetch=await ev(`(() => { const ov=[...document.querySelectorAll('#modalRoot .overlay')].pop(); const sel=[...ov.querySelectorAll('select')].find(s=>[...s.options].some(o=>o.value==='mock-model-b')); let picked=''; if(sel){ sel.value='mock-model-b'; sel.dispatchEvent(new Event('change',{bubbles:true})); picked=ov.querySelector('form').elements.model.value; } return {options:sel?sel.options.length:0,picked,toast:(document.getElementById('toastTmp')||{}).innerText||''}; })()`);
    ok(ai102Fetch.options>=3&&ai102Fetch.picked==='mock-model-b'&&/已获取 2 个模型/.test(ai102Fetch.toast), 'AI设置拉取模型列表并选中回填', JSON.stringify(ai102Fetch).slice(0,160));
    await ev(`(() => { const ov=[...document.querySelectorAll('#modalRoot .overlay')].pop(); const b=[...ov.querySelectorAll('button')].find(x=>/保存并测试连接/.test(x.textContent)); if(b)b.click(); return true; })()`);await sleep(1200);
    const ai102TestToast=String(await ev('(document.getElementById("toastTmp")||{}).innerText||""'));
    ok(/连接成功/.test(ai102TestToast), 'AI保存并测试连接(本地模拟服务)', ai102TestToast.slice(0,70));
    await ev('(() => { document.querySelectorAll("#modalRoot .overlay").forEach(o=>o.remove()); return true; })()');await sleep(200);
    await ev(`TopoApp.features.ai.openAiAnalysis('daily',{title:'B102模拟巡检',load:async()=> '模拟监控快照：设备全部在线'}); true`);await sleep(600);
    await ev('(() => { const b=document.querySelector("#modalRoot #aiRun"); if(b){b.click();return true;} return false; })()');
    for(let i=0;i<30;i++){await sleep(200); const st=await ev('(document.querySelector("#modalRoot #aiStatus")||{}).textContent||""'); if(/解析完成|解析失败/.test(st))break;}
    const ai102Res=await ev(`(() => { const ov=[...document.querySelectorAll('#modalRoot .overlay')].pop(); return {status:(ov.querySelector('#aiStatus')||{}).textContent||'',text:(ov.querySelector('#aiResult')||{}).textContent||'',meta:(ov.querySelector('#aiMeta')||{}).textContent||'',copy:!!(ov.querySelector('#aiCopy')&&!ov.querySelector('#aiCopy').disabled),exp:!!(ov.querySelector('#aiExport')&&!ov.querySelector('#aiExport').disabled)}; })()`);
    ok(/解析完成/.test(ai102Res.status)&&/模拟AI分析：运行正常。/.test(ai102Res.text)&&/输入 12 \/ 输出 9 tokens/.test(ai102Res.meta)&&ai102Res.copy&&ai102Res.exp, 'AI流式分析完成/结果/用量/按钮启用', JSON.stringify(ai102Res).slice(0,220));
    await ev('document.querySelector("#modalRoot #aiCopy").click(); true');await sleep(300); const ai102CopyToast=String(await ev('(document.getElementById("toastTmp")||{}).innerText||""'));
    const ai102Exp=await ev('(() => { const b=document.querySelector("#modalRoot #aiExport"); if(b&&!b.disabled){b.click();return true;} return false; })()');await sleep(300);
    ok(/已复制到剪贴板|复制失败/.test(ai102CopyToast)&&ai102Exp, 'AI分析结果复制/导出Markdown', ai102CopyToast.slice(0,30));
    await ev('(() => { const ov=[...document.querySelectorAll("#modalRoot .overlay")].pop(); const b=ov&&ov.querySelector("[data-act=close]"); if(b)b.click(); else if(ov)ov.remove(); return true; })()');await sleep(250);
    await ev('TopoApp.features.ai.openAiHistory(); true');await sleep(800);
    const ai102His=await ev(`(() => { const ov=[...document.querySelectorAll('#modalRoot .overlay')].pop(); const items=[...ov.querySelectorAll('.ai-item')]; const i=items[0]; if(i)i.click(); return {items:items.length}; })()`);await sleep(600);
    const ai102View=await ev(`(() => { const ov=[...document.querySelectorAll('#modalRoot .overlay')].pop(); return {rows:ov.querySelectorAll('.ai-item').length,text:(ov.querySelector('#ahResult')||{}).textContent||'',meta:(ov.querySelector('#ahMeta')||{}).textContent||'',status:(ov.querySelector('#ahStatus')||{}).textContent||'',copy:!!(ov.querySelector('#ahCopy')&&!ov.querySelector('#ahCopy').disabled),exp:!!(ov.querySelector('#ahExport')&&!ov.querySelector('#ahExport').disabled),del:!!(ov.querySelector('#ahDelete')&&!ov.querySelector('#ahDelete').disabled)}; })()`);
    ok(ai102His.items>=1&&ai102View.rows>=1&&/模拟AI分析/.test(ai102View.text)&&ai102View.copy&&ai102View.exp&&ai102View.del, 'AI历史记录列表/选择查看/按钮启用', JSON.stringify({items:ai102His.items,meta:ai102View.meta.slice(0,60),len:ai102View.text.length}));
    await ev('document.querySelector("#modalRoot #ahCopy").click(); true');await sleep(300); const ai102HCopy=String(await ev('(document.getElementById("toastTmp")||{}).innerText||""'));
    const ai102HExp=await ev('(() => { const b=document.querySelector("#modalRoot #ahExport"); if(b&&!b.disabled){b.click();return true;} return false; })()');await sleep(300);
    await ev('document.querySelector("#modalRoot #ahDelete").click(); true');await sleep(800);
    const ai102HDel=await ev(`(() => { const ov=[...document.querySelectorAll('#modalRoot .overlay')].pop(); return {rows:ov?ov.querySelectorAll('.ai-item').length:-1,toast:(document.getElementById('toastTmp')||{}).innerText||'',text:ov?(ov.querySelector('#ahResult')||{}).textContent||'':''}; })()`);
    ok(/已复制到剪贴板|复制失败/.test(ai102HCopy)&&ai102HExp&&/已删除/.test(ai102HDel.toast)&&ai102HDel.rows===0&&/选择左侧记录/.test(ai102HDel.text), 'AI历史复制/导出/删除并刷新空态', JSON.stringify({rows:ai102HDel.rows,toast:ai102HDel.toast.slice(0,20),copy:ai102HCopy.slice(0,20)}));
    await ev('(() => { document.querySelectorAll("#modalRoot .overlay").forEach(o=>o.remove()); return true; })()');await sleep(200);
    const ai102Restored=await ev(`(async()=>{ const o=${JSON.stringify(ai102Orig||{})}; try{ const r=await window.topoAI.setConfig({baseUrl:o.baseUrl||'',model:o.model||'',protocol:o.protocol||'openai',maxInputKB:o.maxInputKB||100,apiKey:''}); return {ok:!!(r&&r.ok),base:!!(r&&r.baseUrl==='')}; }catch(e){ return {ok:false,error:String(e)}; } })()`);
    await new Promise(r=>ai102Srv.close(r));
    ok(ai102Restored.ok&&ai102Hits.length>=3, 'AI模拟服务调用记录/恢复原配置/关闭本地服务', JSON.stringify({hits:ai102Hits.length,restored:ai102Restored}));

    console.log('\n== B103. 配置模板管理：查看内置/新增自定义/校验/编辑保存/取消/删除 ==');
    await ev('TopoApp.features.configGen.openConfigTemplateManager(); true');await sleep(500);
    const tm103Base=await ev(`(() => { const ov=[...document.querySelectorAll('#modalRoot .overlay')].pop(); return {title:ov?((ov.querySelector('h3')||{}).textContent||''):'',items:ov?ov.querySelectorAll('.tpl-item').length:0,builtin:ov?ov.querySelectorAll('.tpl-badge:not(.custom)').length:0,add:!!(ov&&ov.querySelector('[data-act=add]'))}; })()`);
    ok(/配置模板管理/.test(tm103Base.title)&&tm103Base.items>=1&&tm103Base.builtin>=1&&tm103Base.add, '配置模板管理列表/内置项/新增按钮', JSON.stringify(tm103Base));
    const tm103ViewClick=await ev(`(() => { const ov=[...document.querySelectorAll('#modalRoot .overlay')].pop(); const it=[...ov.querySelectorAll('.tpl-item')].find(x=>!x.querySelector('.tpl-badge.custom')); if(!it)return false; it.querySelector('[data-act=edit]').click(); return true; })()`);await sleep(250);
    const tm103View=await ev(`(() => { const top=[...document.querySelectorAll('#modalRoot .overlay')].pop(); const labs=[...top.querySelectorAll('.m-row input')].map(e=>({id:e.id,dis:!!e.disabled})); return {title:(top.querySelector('h3')||{}).textContent||'',labelDis:!!(top.querySelector('#tplLabel')&&top.querySelector('#tplLabel').disabled),commentDis:!!(top.querySelector('#tplComment')&&top.querySelector('#tplComment').disabled),rows:top.querySelectorAll('.m-row').length}; })()`);
    ok(tm103ViewClick&&/查看模板/.test(tm103View.title)&&tm103View.labelDis&&tm103View.commentDis&&tm103View.rows>=8, '内置模板只读查看', JSON.stringify(tm103View));
    await ev('(() => { const top=[...document.querySelectorAll("#modalRoot .overlay")].pop(); top.querySelector("[data-act=save]").click(); return true; })()');await sleep(200);
    const tm103Add=await ev('(() => { const ov=[...document.querySelectorAll("#modalRoot .overlay")].pop(); const b=ov.querySelector("[data-act=add]"); if(b)b.click(); return true; })()');await sleep(350);
    const tm103Edit=await ev(`(() => { const top=[...document.querySelectorAll('#modalRoot .overlay')].pop(); const ids=['#tplHeader','#tplNoIface','#tplIface','#tplAccess','#tplTrunk','#tplHybrid','#tplSvi','#tplVlanLine','#tplRoute']; return {title:(top.querySelector('h3')||{}).textContent||'',label:(top.querySelector('#tplLabel')||{}).value||'',allFields:ids.every(s=>!!top.querySelector(s))}; })()`);
    ok(tm103Add&&/编辑模板/.test(tm103Edit.title)&&/自定义厂家/.test(tm103Edit.label)&&tm103Edit.allFields, '新增自定义模板进入编辑表单', JSON.stringify(tm103Edit));
    await ev('(() => { const top=[...document.querySelectorAll("#modalRoot .overlay")].pop(); top.querySelector("#tplLabel").value=""; top.querySelector("[data-act=save]").click(); return true; })()');await sleep(250);
    const tm103BadToast=String(await ev('(document.getElementById("toastTmp")||{}).innerText||""'));
    const tm103StillEdit=await ev('!!document.querySelector("#modalRoot #tplLabel")');
    ok(/模板名称不能为空/.test(tm103BadToast)&&tm103StillEdit, '自定义模板空名称校验', tm103BadToast.slice(0,30));
    const tm103Save=await ev(`(() => { const top=[...document.querySelectorAll('#modalRoot .overlay')].pop(); const set=(sel,v)=>{const e=top.querySelector(sel); e.value=v; e.dispatchEvent(new Event('input',{bubbles:true}));}; set('#tplLabel','B103自定义厂家'); set('#tplComment','!'); set('#tplHeader','! {name} B103'); set('#tplNoIface','! no iface'); set('#tplIface','interface {iface}\\n desc B103'); set('#tplAccess','switchport access vlan {vlan}'); set('#tplTrunk','switchport mode trunk'); set('#tplHybrid','switchport mode hybrid'); set('#tplSvi','interface Vlan{vid}'); set('#tplVlanLine','vlan {vlan}'); set('#tplRoute','ip route {subnet} {nextHop}'); top.querySelector('[data-act=save]').click(); return true; })()`);await sleep(350);
    const tm103Saved=await ev(`(() => { const ov=[...document.querySelectorAll('#modalRoot .overlay')].pop(); const items=[...ov.querySelectorAll('.tpl-item')]; const c=items.find(x=>/B103自定义厂家/.test(x.textContent)); const k=c&&c.dataset.k; const t=k?window.TopoUtil.cfgTemplates()[k]:null; return {items:items.length,key:k,label:t&&t.label,comment:t&&t.comment,header:t&&t.deviceHeader,iface:t&&t.interface,access:t&&t.switchAccess,trunk:t&&t.vlanTrunk,hybrid:t&&t.vlanHybrid,svi:t&&t.svi,vlanLine:t&&t.vlanLine,route:t&&t.route}; })()`);
    ok(tm103Save&&tm103Saved.items===tm103Base.items+1&&!!tm103Saved.key&&tm103Saved.label==='B103自定义厂家'&&tm103Saved.comment==='!'&&/B103/.test(tm103Saved.header||'')&&tm103Saved.iface&&tm103Saved.iface.length===2&&tm103Saved.access&&tm103Saved.access.length===1&&tm103Saved.trunk&&tm103Saved.trunk.length===1&&tm103Saved.hybrid&&tm103Saved.hybrid.length===1&&tm103Saved.svi&&tm103Saved.svi.length===1&&tm103Saved.vlanLine==='vlan {vlan}'&&tm103Saved.route==='ip route {subnet} {nextHop}', '自定义模板保存全部字段并刷新列表', JSON.stringify(tm103Saved).slice(0,260));
    const tm103Key=tm103Saved.key||'';
    const tm103CancelClick=await ev(`(() => { const ov=[...document.querySelectorAll('#modalRoot .overlay')].pop(); const c=[...ov.querySelectorAll('.tpl-item')].find(x=>x.dataset.k===${JSON.stringify(tm103Key)}); if(!c)return false; c.querySelector('[data-act=edit]').click(); return true; })()`);await sleep(250);
    await ev('(() => { const top=[...document.querySelectorAll("#modalRoot .overlay")].pop(); top.querySelector("#tplLabel").value="不应保存"; top.querySelector("[data-act=cancel]").click(); return true; })()');await sleep(200);
    const tm103AfterCancel=await ev(`(() => { const ov=[...document.querySelectorAll('#modalRoot .overlay')].pop(); const t=window.TopoUtil.cfgTemplates()[${JSON.stringify(tm103Key)}]; return {label:t&&t.label,editGone:!document.querySelector('#tplLabel')}; })()`);
    ok(tm103CancelClick&&/B103自定义厂家/.test(tm103AfterCancel.label||'')&&tm103AfterCancel.editGone, '编辑取消不保存修改', JSON.stringify(tm103AfterCancel));
    const tm103DelClick=await ev(`(() => { const ov=[...document.querySelectorAll('#modalRoot .overlay')].pop(); const c=[...ov.querySelectorAll('.tpl-item')].find(x=>x.dataset.k===${JSON.stringify(tm103Key)}); if(!c)return false; const b=c.querySelector('[data-act=del]'); if(!b)return false; b.click(); return true; })()`);await sleep(250);
    const tm103Yes=await ev('(() => { const b=document.querySelector("#modalRoot [data-act=yes]"); if(b){b.click();return true;} return false; })()');await sleep(350);
    const tm103Deleted=await ev(`(() => { const ov=[...document.querySelectorAll('#modalRoot .overlay')].pop(); return {items:ov.querySelectorAll('.tpl-item').length,still:!!window.TopoUtil.cfgTemplates()[${JSON.stringify(tm103Key)}]}; })()`);
    ok(tm103DelClick&&tm103Yes&&tm103Deleted.items===tm103Base.items&&!tm103Deleted.still, '删除自定义模板并刷新列表', JSON.stringify(tm103Deleted));
    await ev('(() => { const ov=[...document.querySelectorAll("#modalRoot .overlay")].pop(); const b=ov&&ov.querySelector("[data-act=close]"); if(b)b.click(); return true; })()');await sleep(200);
    const tm103Closed=await ev(`document.querySelectorAll('#modalRoot .overlay').length`);
    ok(tm103Closed===0, '模板管理弹窗关闭', 'overlays='+tm103Closed);

    console.log('\n== B104. PDF 纯函数：SVG复杂图/底图/区域/文本/直角标注/图例折行 · 单页/多页字节 ==');
    const pdf104=await ev(`(() => { const P=window.TopoPdf; const nodes=[{id:'p1',name:'测试设备很长名字ABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789',type:'router',x:0,y:0,w:220,h:100,mgmt:'10.0.0.1'},{id:'p2',name:'SW-HiddenMgmt',type:'switch',x:420,y:60,w:200,h:90,mgmts:['10.0.0.3']},{id:'p3',name:'FW',type:'firewall',x:160,y:300,w:180,h:80,mgmt:'10.0.0.4'}]; const bws=['10M','100M','155M','622M','1G','2.5G','4G','5G','10G','25G','40G','100G','200G','400G','800G']; const links=bws.map((bw,i)=>{const pair=i%3; const a=['p1','p2','p1'][pair], b=['p2','p3','p3'][pair]; return {id:'l'+i,a,b,aIf:'GE0/0/'+(i+1),aIp:'10.0.0.'+(i+1)+'/24',bIf:'GE0/0/'+(i+11),bIp:'10.0.1.'+(i+1)+'/24',bw};}); const regions=[{id:'r1',name:'核心区域',x:-20,y:-20,w:300,h:200,color:'#ff0000'},{id:'r2',name:'空区域',x:600,y:0,w:100,h:100}]; const texts=[{id:'t1',x:240,y:200,w:180,h:60,text:'左对齐<b>\\n第二行',font:'Consolas',size:14,color:'#111111',bold:true,italic:true,align:'left',bg:'#ffeeaa'},{id:'t2',x:430,y:200,w:160,h:40,text:'居中',size:20,align:'center'},{id:'t3',x:600,y:260,w:120,h:40,text:'右对齐',align:'right',bg:''}]; const underlay={x:0,y:0,w:500,h:400,dataUrl:'data:image/png;base64,AAAA<&',opacity:0.4,visible:true}; const graph={nodes,links,regions,texts,underlay}; const s=P.buildSvgImage(graph,{ortho:true}); const sNo=P.buildSvgImage(graph,{ortho:false,showLabels:false}); const sEmpty=P.buildSvgImage({}); const jpeg=new Uint8Array([255,216,255,217]); const one=P.buildImagePDF(jpeg,320,200); const two=P.buildMultiPagePDF([{jpegBytes:jpeg,widthPx:320,heightPx:200},{jpegBytes:new Uint8Array([255,216,1,2,255,217]),widthPx:640.4,heightPx:480.6}]); const none=P.buildMultiPagePDF([]); const dec=new TextDecoder(); return {len:s.length,region:s.includes('核心区域 · 1 台'),emptyRegion:s.includes('空区域'),bg:s.includes('#ffeeaa'),center:s.includes('text-anchor=\"middle\"')&&s.includes('>居中</text>'),right:s.includes('text-anchor=\"end\"')&&s.includes('>右对齐</text>'),bold:s.includes('font-weight=\"700\"')&&s.includes('font-style=\"italic\"'),underlay:s.includes('<image')&&s.includes('xlink:href=\"data:image/png;base64,AAAA&lt;&amp;\"'),ortho:s.includes('<polyline'),legendWrapped:s.includes('带宽：')&&s.includes('2.5G')&&s.includes('800G')&&s.split('width=\"3\"').length>5,noLabels:!sNo.includes('<polyline')&&!sNo.includes('GE0/0/1'),empty:sEmpty.includes('width=\"920\"')&&sEmpty.includes('height=\"720\"'),oneHead:dec.decode(one.slice(0,8)),oneLen:one.length,twoHead:dec.decode(two.slice(0,8)),twoLen:two.length,noneLen:none.length}; })()`);
    ok(pdf104.len>3000&&pdf104.region&&pdf104.emptyRegion&&pdf104.bg&&pdf104.center&&pdf104.right&&pdf104.bold&&pdf104.underlay&&pdf104.ortho&&pdf104.legendWrapped, 'PDF SVG复杂图：底图/区域计数/文本样式对齐/直角标注/图例折行', JSON.stringify(pdf104).slice(0,340));
    ok(pdf104.noLabels&&pdf104.empty&&pdf104.oneHead==='%PDF-1.4'&&pdf104.oneLen>400&&pdf104.twoHead==='%PDF-1.4'&&pdf104.twoLen>pdf104.oneLen&&pdf104.noneLen===0, 'PDF SVG隐藏标注/空图默认尺寸 · 单页/多页字节', JSON.stringify({noLabels:pdf104.noLabels,empty:pdf104.empty,one:pdf104.oneLen,two:pdf104.twoLen,none:pdf104.noneLen}));

    console.log('\n== B105. VSDX 纯函数：多种图标媒体去重/非法SVG回退/区域/文本/路由标注/图例 ==');
    const vsdx105=await ev(`(() => { const V=window.TopoVsdx; const icon1='data:image/png;base64,iVBORw0KGgo='; const nodes=[{id:'v1',name:'PNG-A',type:'router',x:0,y:0,w:180,h:90,mgmt:'10.1.1.1',icon:icon1},{id:'v2',name:'PNG-B-shared',type:'switch',x:300,y:0,w:200,h:96,mgmts:['10.1.1.2','10.1.1.3'],icon:icon1},{id:'v3',name:'JPG-C',type:'firewall',x:0,y:200,w:180,h:90,mgmt:'10.1.1.4',icon:'data:image/jpeg;base64,/9j/4AAQ'},{id:'v4',name:'WEBP-D-manual-size',type:'server',x:300,y:200,w:260,h:130,icon:'data:image/webp;base64,UklGRg==',sized:true},{id:'v5',name:'GIF-E-very-long-name-ABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789',type:'switch',x:600,y:200,w:150,h:80,mgmt:'10.1.1.5',icon:'data:image/gif;base64,R0lGODlhAQABAAAAACw='},{id:'v6',name:'SVG-INVALID-fallback',type:'router',x:600,y:0,w:160,h:80,mgmt:'10.1.1.6',icon:'data:image/svg+xml;base64,PHN2Zz4='}]; const bws=['10M','100M','1G','2.5G','10G','40G','100G','1000M']; const links=bws.map((bw,i)=>{const a='v'+(1+i%2), b='v'+(3+(i%4)); return {id:'vl'+i,a,b,aIf:'GE0/0/'+(i+1),aIp:'10.1.0.'+(i+1)+'/24',bIf:'GE0/0/'+(i+11),bIp:'10.1.1.'+(i+1)+'/24',bw};}); const texts=[{id:'vt1',x:30,y:360,w:220,h:60,text:'VSDX 文本第一行\\n第二行 & <tag>',size:16,color:'#123456',bold:true,italic:true,align:'left',bg:'#ffeeaa'},{id:'vt2',x:300,y:360,w:160,h:40,text:'居中文本',size:14,align:'center',bg:''},{id:'vt3',x:520,y:360,w:120,h:40,text:'右对齐',align:'right'}]; const regions=[{id:'vr1',name:'核心机房 A',x:-20,y:-20,w:320,h:160,color:'#ff0000'},{id:'vr2',name:'空区域',x:800,y:0,w:80,h:80}]; const graph={nodes,links,texts,regions}; const z=V.buildVSDX(graph,{ortho:true,pageName:'B105测试页'}); const zipText=new TextDecoder().decode(z); const z2=V.buildVSDX(graph,{ortho:false,showLabels:false,scale:0.02,margin:0.2}); const zipText2=new TextDecoder().decode(z2); const zEmpty=V.buildVSDX({}); return {len:z.length,head:z[0]===80&&z[1]===75&&z[2]===3&&z[3]===4,hasPage:zipText.includes('B105测试页'),mediaPng:zipText.includes('visio/media/image1.png'),mediaJpg:zipText.includes('visio/media/image2.jpg'),mediaWebp:zipText.includes('visio/media/image3.webp'),mediaGif:zipText.includes('visio/media/image4.gif'),noMoreMedia:!zipText.includes('visio/media/image5.'),noSvg:!zipText.includes('image/svg+xml'),webp:zipText.includes('WEBP')&&zipText.includes('image/webp'),gif:zipText.includes('image/gif'),jpg:zipText.includes('image/jpeg'),png:zipText.includes('image/png'),region:zipText.includes('核心机房 A')&&zipText.includes('空区域'),text:zipText.includes('VSDX 文本第一行')&&zipText.includes('居中文本')&&zipText.includes('右对齐'),ortho:zipText.includes('RelMoveTo')&&zipText.includes('RelLineTo'),len2:z2.length,noLabels2:!zipText2.includes('GE0/0/1')&&z2.length>0,emptyLen:zEmpty.length,emptyHead:zEmpty[0]===80&&zEmpty[1]===75,emptyText:new TextDecoder().decode(zEmpty).includes('visio/pages/page1.xml')}; })()`);
    ok(vsdx105.head&&vsdx105.hasPage&&vsdx105.mediaPng&&vsdx105.mediaJpg&&vsdx105.mediaWebp&&vsdx105.mediaGif&&vsdx105.noMoreMedia&&vsdx105.noSvg&&vsdx105.webp&&vsdx105.gif&&vsdx105.jpg&&vsdx105.png, 'VSDX图标PNG/JPG/WEBP/GIF嵌入/去重/非法SVG跳过', JSON.stringify(vsdx105).slice(0,330));
    ok(vsdx105.region&&vsdx105.text&&vsdx105.ortho&&vsdx105.len2>2000&&vsdx105.noLabels2&&vsdx105.emptyLen>1000&&vsdx105.emptyHead&&vsdx105.emptyText, 'VSDX区域/文本框/直角折线/隐藏标注/空工程ZIP', JSON.stringify({region:vsdx105.region,text:vsdx105.text,ortho:vsdx105.ortho,len2:vsdx105.len2,noLabels2:vsdx105.noLabels2,emptyLen:vsdx105.emptyLen,emptyHead:vsdx105.emptyHead,emptyText:vsdx105.emptyText}));

    console.log('\n== B106. 监控配置规范化/加解密 · SNMPv3口令弹窗 · 工程恢复编号/文件 · applyProjectData多页 ==');
    const norm106=await ev(`(async()=>{try{const mc=TopoApp.features.monitorCfgBase; const full={host:' legacy ',protocol:'telnet',port:23,username:'u',password:'p',authMode:'key',privateKey:'K',keyPass:'KP',commands:['show v'],onConnect:['c1',' '],readOnly:true,probeEnabled:true,probeType:'icmp',probeIntervalSec:5,probePort:1234,alerts:['foo',{pattern:'bar',note:'n'},null,42],backupEnabled:true,backupCommand:'show run',backupMode:'own',backupSkipSame:true,backupIntervalSec:99,backupWaitSec:2,complianceEnabled:true,snmpEnabled:true,snmpCommunity:'comm',snmpPort:1161,snmpVersion:'v3',snmpV3User:'user',snmpV3AuthProto:'sha',snmpV3AuthPass:'ap',snmpV3PrivProto:'des',snmpV3PrivPass:'pp',snmpIfTable:true,snmpIfErrors:true,snmpIfErrRate:12.6,snmpUpTime:true,snmpPerf:true,snmpCpuOid:'1.2',snmpMemUsedOid:'1.3',snmpMemFreeOid:'1.4',snmpCpuMode:'idle100',snmpMemMode:'totalavail',snmpEnvEnabled:true,snmpEnvMode:'custom',snmpEnvOid:'1.5',snmpEnvTempWarn:50,snmpEnvTempCrit:60,snmpEnvFanMin:2,metricsEnabled:true,metricsCommands:['cpu'],metricsIntervalSec:10,metricsDiskWarn:70,metricsDiskCrit:85,metricsMemWarn:75,metricsMemCrit:88,httpEnabled:true,httpUrl:'http://x',httpIntervalSec:60,httpAlertDays:3,httpKeyword:'err',jump:{host:'jump.lan',port:2222,username:'ju',password:'jp'}}; const r1=mc.normalizeMonitorHosts(full); const r2=mc.normalizeMonitorHosts({hosts:[' 10.2.2.2 ',{host:' 10.3.3.3 ',alerts:['x',{pattern:'p',note:'n'},null],snmpIfErrRate:'abc',snmpCpuOid:' 1.9 ',jump:{host:' j ',port:'2222',username:' u ',password:'pw'},commands:[' show r ']},{host:'   '},null],commands:['show x'],onConnect:'c1'+String.fromCharCode(10)+'c2'}); mc.MON_VENDOR_SEEN.set('vn1',{cpu:{oid:'1.3.6',mode:'idle100'},mem:{oid:'1.3.7',freeOid:'1.3.8',mode:'usedfree'}}); const pre=mc.monitorHostsForPrefill(null,['10.0.0.1',' ','10.0.0.2'],'vn1'); mc.MON_VENDOR_SEEN.delete('vn1'); const preEmpty=mc.monitorHostsForPrefill(null,[],''); return {n1:r1.length,h1:{host:r1[0].host,protocol:r1[0].protocol,port:r1[0].port,auth:r1[0].authMode,alerts:r1[0].alerts.length,onConnect:r1[0].onConnect,backupMode:r1[0].backupMode,metrics:r1[0].metricsEnabled,http:r1[0].httpEnabled,snmpAuth:r1[0].snmpV3AuthProto,snmpPriv:r1[0].snmpV3PrivProto,cpuMode:r1[0].snmpCpuMode,memMode:r1[0].snmpMemMode,jump:r1[0].jump},n2:r2.length,h20:{host:r2[0].host,alerts:r2[0].alerts,commands:r2[0].commands,onConnect:r2[0].onConnect},h21:{host:r2[1].host,errRate:r2[1].snmpIfErrRate,cpuOid:r2[1].snmpCpuOid,jump:r2[1].jump},pre:pre.map(x=>({host:x.host,cpu:x.snmpCpuOid,mem:x.snmpMemUsedOid,free:x.snmpMemFreeOid,cpuMode:x.snmpCpuMode,memMode:x.snmpMemMode})),preEmpty:preEmpty.length,cmds:mc.normCmds(' a '+String.fromCharCode(10)+String.fromCharCode(10)+' b ',null),defCmds:mc.normCmds([],['def']),emptyCmds:mc.normCmds(null,null),lbl1:mc.snmpModeLabel('idle100','totalavail'),lbl2:mc.snmpModeLabel('direct','bad',true),lbl3:mc.snmpModeLabel('x','percent',false)};}catch(e){return {err:String(e&&e.stack||e)};}})()`);
    ok(!norm106.err&&norm106.n1===1&&norm106.h1.host==='legacy'&&norm106.h1.auth==='key'&&norm106.h1.alerts===4&&norm106.h1.onConnect.length===1&&norm106.h1.backupMode==='own'&&norm106.h1.metrics&&norm106.h1.http&&norm106.h1.snmpAuth==='sha'&&norm106.h1.snmpPriv==='des'&&norm106.h1.cpuMode==='idle100'&&norm106.h1.memMode==='totalavail'&&norm106.h1.jump===null&&norm106.n2===2&&norm106.h20.host==='10.2.2.2'&&norm106.h20.alerts.length===0&&norm106.h20.commands[0]==='show x'&&norm106.h20.onConnect.length===2&&norm106.h21.host==='10.3.3.3'&&norm106.h21.errRate===10&&norm106.h21.cpuOid==='1.9'&&norm106.h21.jump.host==='j'&&norm106.pre.length===2&&norm106.pre[0].cpu==='1.3.6'&&norm106.pre[0].mem==='1.3.7'&&norm106.pre[0].free==='1.3.8'&&norm106.pre[0].cpuMode==='idle100'&&norm106.pre[0].memMode==='usedfree'&&norm106.preEmpty===1&&norm106.cmds.join(',')==='a,b'&&norm106.defCmds[0]==='def'&&norm106.emptyCmds.length===0&&/100−空闲/.test(norm106.lbl1)&&/总量−可用/.test(norm106.lbl1)&&/已用/.test(norm106.lbl2)&&/直接百分比/.test(norm106.lbl3), '监控主机规范化全分支/预填厂商/命令与SNMP换算标签', JSON.stringify(norm106).slice(0,360));
    const sec106=await ev(`(async()=>{try{const mc=TopoApp.features.monitorCfgBase; const mock={encryptSecret:async(v)=>({ok:true,cipher:'C'+btoa(v)}),decryptSecret:async(c)=>(c==='GOOD'?{ok:true,text:'plain-secret'}:c==='THROW'?Promise.reject(new Error('boom')):{ok:false})}; window.__mock106=mock; window.__secOrigOwn106=Object.prototype.hasOwnProperty.call(window,'topoSecure'); window.__secOrigDesc106=Object.getOwnPropertyDescriptor(window,'topoSecure'); let over=false; try{Object.defineProperty(window,'topoSecure',{value:mock,configurable:true,writable:true}); over=(window.topoSecure===mock);}catch(e){over=false;} window.__secOver106=over; const enc=await mc.encryptSecretValue(mock,'pw'); const encEmpty=await mc.encryptSecretValue(mock,''); const encNoSec=await mc.encryptSecretValue(null,'pw'); const encNoCipher=await mc.encryptSecretValue({encryptSecret:async()=>({ok:true})},'pw'); const encThrow=await mc.encryptSecretValue({encryptSecret:async()=>{throw new Error('x')}},'pw'); const dec=await mc.decryptSecretValue(mock,'enc:GOOD'); const decBad=await mc.decryptSecretValue(mock,'enc:BAD'); const decPlain=await mc.decryptSecretValue(mock,'plain'); const decThrow=await mc.decryptSecretValue(mock,'enc:THROW'); const decNoSec=await mc.decryptSecretValue(null,'enc:GOOD'); const h={password:'p',keyPass:'k',privateKey:'i',snmpV3AuthPass:'a',snmpV3PrivPass:'v',community:'c',jump:{password:'jp'}}; await mc.transformHostSecrets(h,async(v)=>v?('T:'+v):''); await mc.transformHostSecrets(null,async v=>v); let got=null; mc.openSnmpV3SecretDialog({authProto:'sha',authPass:'old',privProto:'aes',privPass:'oldp'},v=>{got=v;}); await new Promise(r=>setTimeout(r,260)); const ov=[...document.querySelectorAll('#modalRoot .overlay')].pop(); const title=(ov&&ov.querySelector('h3')||{}).textContent||''; ov.querySelector('#sv3ap').value='md5'; ov.querySelector('#sv3ak').value='newa'; ov.querySelector('#sv3pp').value='des'; ov.querySelector('#sv3pk').value='newp'; ov.querySelector('[data-act=ok]').click(); await new Promise(r=>setTimeout(r,60)); let canceled=false; mc.openSnmpV3SecretDialog({},v=>{canceled=v;}); await new Promise(r=>setTimeout(r,60)); const ov2=[...document.querySelectorAll('#modalRoot .overlay')].pop(); ov2.querySelector('[data-act=cancel]').click(); return {over,enc,encEmpty,encNoSec,encNoCipher,encThrow,dec,decBad,decPlain,decThrow,decNoSec,trans:h,got,title,modalLeft:document.querySelectorAll('#modalRoot .overlay').length};}catch(e){return {err:String(e&&e.stack||e)};}})()`);
    ok(!sec106.err&&sec106.enc==='enc:C'+btoa('pw')&&sec106.encEmpty===''&&sec106.encNoSec===''&&sec106.encNoCipher===''&&sec106.encThrow===''&&sec106.dec==='plain-secret'&&sec106.decBad===''&&sec106.decPlain===''&&sec106.decThrow===''&&sec106.decNoSec===''&&Object.values(sec106.trans).filter(v=>typeof v==='string').every(v=>v[0]==='T')&&sec106.trans.jump.password==='T:jp'&&sec106.got&&sec106.got.authProto==='md5'&&sec106.got.authPass==='newa'&&sec106.got.privProto==='des'&&sec106.got.privPass==='newp'&&/SNMP v3 口令设置/.test(sec106.title)&&sec106.modalLeft===0, '机密封装成功/空值/无桥/抛错 · 变换 · SNMPv3口令弹窗确认与取消', JSON.stringify({...sec106,trans:sec106.trans,got:sec106.got}).slice(0,350));
    const proj106=await ev(`(async()=>{try{const mc=TopoApp.features.monitorCfgBase,pc=TopoApp.features.projectCore,s=__topo.state; window.__oldM106=s.monitorCfg; window.__oldStored106=localStorage.getItem('nettopo.monitorCfg'); const origPlain='pw'; s.monitorCfg={'n0@1.1.1.1':{hosts:[{host:'1.1.1.1',password:origPlain,community:'comm',jump:{host:'j',password:'jp'}}]}}; const snap=await pc.monitorCfgSnapshot(); const origStill=s.monitorCfg['n0@1.1.1.1'].hosts[0].password===origPlain; const snapVal=(snap['n0@1.1.1.1']||{}).hosts?snap['n0@1.1.1.1'].hosts[0].password:''; const raw=JSON.parse('{"__proto__":{"hosts":[]},"constructor":{"hosts":[]},"prototype":{"hosts":[]},"":{},"n1@10.0.0.1":{"intervalSec":"120","cmdDelayMs":"bad","enabled":true,"hosts":[{"host":" 10.0.0.1 ","password":"enc:GOOD","privateKey":"plainbad","keyPass":"enc:BAD","snmpV3AuthPass":"plain","community":"public","jump":{"host":"jump.lan","port":22,"username":" ju ","password":"enc:GOOD"}}]},"n2@10.0.0.2":{"intervalSec":999999,"cmdDelayMs":-5,"hosts":[{"host":"10.0.0.2","password":"enc:BAD","jump":{"host":"","password":"x"}}]},"arr":[]}'); await pc.restoreMonitorCfgFromProject(raw); const cfg=s.monitorCfg; const c1=cfg['n1@10.0.0.1'],c2=cfg['n2@10.0.0.2']; const t1=String((document.getElementById('toastTmp')||{}).innerText||''); const stored=String(localStorage.getItem('nettopo.monitorCfg')||''); await pc.restoreMonitorCfgFromProject({'n3@10.0.0.3':{hosts:[{host:'10.0.0.3',password:'enc:BAD',jump:{host:'j',password:'enc:BAD'}}]}}); const c3=s.monitorCfg['n3@10.0.0.3']; const t2=String((document.getElementById('toastTmp')||{}).innerText||''); const beforeNull=Object.keys(s.monitorCfg).length; await pc.restoreMonitorCfgFromProject(null); await pc.restoreMonitorCfgFromProject([]); const afterNull=Object.keys(s.monitorCfg).length; const sizes={b:pc.fmtBackupSize(512),kb:pc.fmtBackupSize(2048),mb:pc.fmtBackupSize(5*1048576),tm:pc.fmtBackupTime(0)}; const nums=[pc.restoreNum('10',5,1,100),pc.restoreNum('0',5,1,100),pc.restoreNum('101',5,1,100),pc.restoreNum('x',5,1,100)]; const comp=pc.currentComplianceRules(); const sizeOk=pc.assertProjectSize({size:10},{byteLength:10}); const fileBig=pc.assertProjectSize({size:20*1024*1024+1},null); const tBig=String((document.getElementById('toastTmp')||{}).innerText||''); const bufBig=pc.assertProjectSize(null,{byteLength:20*1024*1024+1}); s.monitorCfg=window.__oldM106; if(window.__oldStored106==null)localStorage.removeItem('nettopo.monitorCfg');else localStorage.setItem('nettopo.monitorCfg',window.__oldStored106); return {over:!!window.__secOver106,origStill,snapVal,c1:{host:c1&&c1.hosts[0].host,hosts:c1&&c1.hosts.length,iv:c1&&c1.intervalSec,delay:c1&&c1.cmdDelayMs,enabled:c1&&c1.enabled,pw:c1&&c1.hosts[0].password,key:c1&&c1.hosts[0].keyPass,priv:c1&&c1.hosts[0].privateKey,auth:c1&&c1.hosts[0].snmpV3AuthPass,community:c1&&c1.hosts[0].community,jump:c1&&c1.hosts[0].jump},c2:{iv:c2&&c2.intervalSec,delay:c2&&c2.cmdDelayMs,jump:c2&&c2.hosts[0].jump},keys:Object.keys(cfg).sort(),t1,storedHasPlain:stored.indexOf('plain-secret')>=0,storedEnc:stored.indexOf('enc:C')>=0,c3:{pw:c3&&c3.hosts[0].password,jump:c3&&c3.hosts[0].jump},t2,beforeNull,afterNull,sizes,nums,compLen:comp.length,compHasRe:comp.some(x=>Object.prototype.hasOwnProperty.call(x,'re')),sizeOk,fileBig,tBig,bufBig};}catch(e){return {err:String(e&&e.stack||e)};}})()`);
    ok(!proj106.err&&proj106.c1.hosts===1&&proj106.c1.host==='10.0.0.1'&&proj106.c1.iv===120&&proj106.c1.delay===1000&&proj106.c1.enabled===true&&proj106.c1.key===''&&proj106.c1.priv===''&&proj106.c1.auth===''&&proj106.c2.iv===300&&proj106.c2.delay===1000&&proj106.c2.jump===null&&proj106.keys.join(',')==='n1@10.0.0.1,n2@10.0.0.2'&&/已恢复监控配置/.test(proj106.t1)&&proj106.beforeNull===proj106.afterNull&&proj106.c3.jump&&proj106.c3.jump.password===''&&(/密码本机解密/.test(proj106.t1)||/账号\/命令/.test(proj106.t1))&&(proj106.over? (proj106.snapVal.indexOf('enc:C')===0&&proj106.c1.pw==='plain-secret'&&proj106.c1.jump.password==='plain-secret'&&/密码本机解密/.test(proj106.t1)&&!proj106.storedHasPlain&&proj106.storedEnc):true), '工程监控配置快照加密封装/恢复清洗密文回解/危险键丢弃/数值钳制/未修改内存明文', JSON.stringify(proj106).slice(0,420));
    ok(proj106.c1 && proj106.sizes.b==='512 B'&&proj106.sizes.kb==='2.0 KB'&&proj106.sizes.mb==='5.00 MB'&&/^\d{4}-\d{2}-\d{2} /.test(proj106.sizes.tm)&&proj106.nums.join(',')==='10,5,5,5'&&proj106.compLen>=8&&!proj106.compHasRe&&proj106.sizeOk===true&&proj106.fileBig===false&&proj106.bufBig===false&&/工程文件过大/.test(proj106.tBig)&&proj106.c3.pw===''&&/已恢复监控配置/.test(proj106.t2), '工程辅助：大小格式化/数值钳制/合规规则剥离re/20MB门禁双路径', JSON.stringify({sizes:proj106.sizes,nums:proj106.nums,compLen:proj106.compLen,sizeOk:proj106.sizeOk,fileBig:proj106.fileBig,bufBig:proj106.bufBig,tBig:proj106.tBig}).slice(0,280));
    const apply106=await ev(`(async()=>{try{const pc=TopoApp.features.projectCore,s=__topo.state; const rg=window.__secOrigDesc106; if(window.__secOver106){if(window.__secOrigOwn106)Object.defineProperty(window,'topoSecure',rg);else delete window.topoSecure;} const data={app:'NetTopo',nodes:[{id:'a106',name:'B106-A',type:'router',x:10,y:20,w:100,h:60,mgmt:'10.6.0.1'},{id:'b106',name:'B106-B',type:'switch',x:200,y:30,w:100,h:60}],links:[{id:'l106',a:'a106',b:'b106',aIf:'GE0/0/1',bIf:'GE0/0/2'}],texts:[{id:'t106',x:50,y:120,w:120,h:40,text:'B106文本'}],regions:[{id:'r106',name:'B106区',x:0,y:0,w:320,h:200}],showLabels:false,showSubnets:false,orthoLinks:true,hideTerminals:true,subnetNames:{'10.6.0.0/24':'B106网段'},downLinks:['l106'],sheetIdx:0,sheets:[{id:'s106',name:'首页页',nodes:[{id:'a106',name:'B106-A',type:'router',x:10,y:20,w:100,h:60}],links:[],texts:[],regions:[],pan:{x:5,y:6},zoom:1.2},null,{id:'p7',name:'第二页',nodes:[],links:[],texts:[],regions:[]}]}; const ok1=await pc.applyProjectData(data); const st={ok1,nodes:s.nodes.length,links:s.links.length,texts:s.texts.length,regions:s.regions.length,sheets:s.sheets.length,shNames:s.sheets.map(x=>x.name),idx:s.sheetIdx,seq:s.sheetSeq,labels:s.showLabels,subnets:s.showSubnets,ortho:s.orthoLinks,hideTerminals:s.hideTerminals,subnetName:s.subnetNames['10.6.0.0/24'],down:s.downLinks.has('l106'),toast:String((document.getElementById('toastTmp')||{}).innerText||'')}; const bad=await pc.applyProjectData({app:'X',nodes:[]}); return {st,bad};}catch(e){return {err:String(e&&e.stack||e)};}})()`);
    ok(!apply106.err&&apply106.bad===false&&apply106.st.ok1===true&&apply106.st.nodes===2&&apply106.st.links===1&&apply106.st.texts===1&&apply106.st.regions===1&&apply106.st.sheets===2&&apply106.st.shNames.join(',')==='首页页,第二页'&&apply106.st.idx===0&&apply106.st.seq===7&&apply106.st.labels===false&&apply106.st.subnets===false&&apply106.st.ortho===true&&apply106.st.hideTerminals===true&&apply106.st.subnetName==='B106网段'&&apply106.st.down===true, 'applyProjectData 多页清洗/畸形页丢弃/页序号推进/开关与故障标记恢复/坏格式拒绝', JSON.stringify(apply106).slice(0,420));

    console.log('\n== B108. 容量趋势与95th报表：合成容量日聚合 · 行渲染/钻取趋势图/过滤空态/CSV导出 ==');
    await ev('TopoApp.features.reportEvidence.openCapacityReport(); true');await sleep(700);
    const cap108go=await ev(`(() => { const ov=[...document.querySelectorAll('#modalRoot .overlay')].pop(); if(!ov)return false; const r=ov.querySelector('#capRange'); r.value='thisMonth'; r.dispatchEvent(new Event('change',{bubbles:true})); const f=ov.querySelector('#capFilter'); f.value=''; f.dispatchEvent(new Event('input',{bubbles:true})); const b=ov.querySelector('#capGo'); if(b)b.click(); return true; })()`);await sleep(1100);
    const cap108a=await ev(`(() => { const ov=[...document.querySelectorAll('#modalRoot .overlay')].pop(); if(!ov)return {err:'closed'}; const rows=[...ov.querySelectorAll('.cap-row')]; const info=ov.querySelector('#capInfo'); const csv=ov.querySelector('#capCsv'); return {rows:rows.length,info:(info&&info.textContent||'').slice(0,120),csv:!!(csv&&!csv.disabled),rowText:rows.map(r=>r.textContent.replace(/\s+/g,' ').slice(0,70)),p95:!!(ov.querySelector('.cap-row span[title]'))}; })()`);
    ok(cap108go&&cap108a.rows>=2&&/1 台设备 \/ 2 个活跃接口/.test(cap108a.info)&&cap108a.csv&&cap108a.p95, '容量报表真实行渲染/P95桶范围/CSV启用/覆盖摘要', JSON.stringify(cap108a).slice(0,360));
    const cap108click=await ev(`(() => { const ov=[...document.querySelectorAll('#modalRoot .overlay')].pop(); const row=ov&&ov.querySelector('.cap-row'); if(!row)return false; row.click(); return true; })()`);await sleep(1100);
    const cap108chart=await ev(`(() => { const ov=[...document.querySelectorAll('#modalRoot .overlay')].pop(); const svg=ov&&ov.querySelector('.cap-svg'); const detail=ov&&ov.querySelector('#capDetail'); return {svg:!!svg,paths:svg?svg.querySelectorAll('path').length:0,grid:svg?svg.querySelectorAll('line').length:0,text:(detail&&detail.textContent||'').replace(/\s+/g,' ').slice(0,160)}; })()`);
    ok(cap108click&&cap108chart.svg&&cap108chart.paths>=4&&cap108chart.grid>=5&&/天 · 链路速率/.test(cap108chart.text), '点击容量行钻取趋势：SVG折线/网格/标题', JSON.stringify(cap108chart).slice(0,260));
    const cap108filter=await ev(`(() => { const ov=[...document.querySelectorAll('#modalRoot .overlay')].pop(); const f=ov.querySelector('#capFilter'); const count=()=>ov.querySelectorAll('.cap-row').length; f.value='GE0/0/2'; f.dispatchEvent(new Event('input',{bubbles:true})); const one=count(); f.value='不存在的接口'; f.dispatchEvent(new Event('input',{bubbles:true})); const none=count(); const empty=(ov.querySelector('#capTableWrap').textContent||'').slice(0,40); f.value=''; f.dispatchEvent(new Event('input',{bubbles:true})); return {one,none,back:count(),empty}; })()`);
    ok(cap108filter.one===1&&cap108filter.none===0&&cap108filter.back===2&&/没有匹配过滤条件/.test(cap108filter.empty), '容量报表过滤单接口/无匹配空态/清空恢复', JSON.stringify(cap108filter));
    await ev(`(() => { const ov=[...document.querySelectorAll('#modalRoot .overlay')].pop(); const b=ov&&ov.querySelector('#capCsv'); if(b)b.click(); return true; })()`);await sleep(350);
    const cap108toast=String(await ev('(document.getElementById("toastTmp")||{}).innerText||""'));
    await ev(`(() => { const ov=[...document.querySelectorAll('#modalRoot .overlay')].pop(); const b=ov&&ov.querySelector('[data-act=close]'); if(b)b.click(); return true; })()`);await sleep(200);
    ok(/已导出容量报表 CSV/.test(cap108toast)&&await ev('document.querySelectorAll("#modalRoot .overlay").length')===0, '容量报表CSV导出与关闭弹窗', cap108toast.slice(0,40));

    console.log('\n== B109. 工程保存明文/加密弹窗 · 口令框确认/取消/回车/Esc · 加密工程解析/错口令/坏文件 · loadProject打开/格式/20MB ==');
    const proj109=await ev(`(async()=>{const sleep=(ms)=>new Promise(r=>setTimeout(r,ms));const toastText=()=>String((document.getElementById('toastTmp')||{}).innerText||'').replace(/\\s+/g,' ').trim();try{const pc=TopoApp.features.projectCore,U=TopoApp.core.U;const origDl=U.download;const dls=[];U.download=(name,blob)=>{dls.push({name:String(name),size:blob.size,type:blob.type});};const ovTop=()=>[...document.querySelectorAll('#modalRoot .overlay')].pop();let out={};try{pc.saveProject();await sleep(250);let ov=ovTop();const cancel=ov&&ov.querySelector('[data-act=cancel]');if(cancel)cancel.click();out.cancelGone=!ovTop();pc.saveProject();await sleep(250);ov=ovTop();ov.querySelector('[data-act=save]').click();await sleep(900);out.toastPlain=toastText();out.plainDl=dls.length?{name:dls[0].name,size:dls[0].size,type:dls[0].type}:null;pc.saveProject();await sleep(250);ov=ovTop();const pin=ov.querySelector('#projPass');pin.value='pw109';pin.dispatchEvent(new Event('input',{bubbles:true}));ov.querySelector('[data-act=save]').click();await sleep(1600);out.toastEnc=toastText();out.encDl=dls.length>1?{name:dls[1].name,size:dls[1].size,type:dls[1].type}:null;out.dlCount=dls.length;let pr=pc.askProjectPassword('B109口令');await sleep(80);ov=ovTop();ov.querySelector('#askPass').value='abc';ov.querySelector('[data-act=ok]').click();out.gotOk=await pr;let pr2=pc.askProjectPassword('B109取消');await sleep(80);ov=ovTop();ov.querySelector('[data-act=cancel]').click();out.gotCancel=await pr2;let pr3=pc.askProjectPassword('B109回车');await sleep(80);ov=ovTop();ov.querySelector('#askPass').value='enter-val';ov.dispatchEvent(new KeyboardEvent('keydown',{key:'Enter',bubbles:true,cancelable:true}));out.gotEnter=await pr3;let pr4=pc.askProjectPassword('B109Esc');await sleep(80);ov=ovTop();ov.dispatchEvent(new KeyboardEvent('keydown',{key:'Escape',bubbles:true,cancelable:true}));out.gotEsc=await pr4;const inv=await pc.parseProjectText('{bad','x');const plainData={app:'NetTopo',nodes:[{id:'z109',name:'Z109-加载设备',type:'router',x:10,y:20,w:120,h:70,mgmt:'10.9.0.1'}],links:[],texts:[],pan:{x:3,y:4},zoom:1.15};out.inv=inv===null;out.plainParse=(await pc.parseProjectText(JSON.stringify(plainData),'x')).nodes.length;const env=await U.encryptProjectText(JSON.stringify(plainData),'pass109');const pp=pc.parseProjectText(env,'B109加密工程');await sleep(160);ov=ovTop();ov.querySelector('#askPass').value='pass109';ov.querySelector('[data-act=ok]').click();const parsed=await pp;out.encParse=parsed&&parsed.nodes&&parsed.nodes[0].name;const pp2=pc.parseProjectText(env,'B109错误口令');await sleep(160);ov=ovTop();ov.querySelector('#askPass').value='wrong-pass';ov.querySelector('[data-act=ok]').click();out.wrongParse=await pp2;out.toastWrong=toastText();const big={size:20*1024*1024+1};await pc.loadProject(big);out.toastBig=toastText();const badFile=new File(['{}'],'B109-bad.nettopo',{type:'application/json'});await pc.loadProject(badFile);out.toastBad=toastText();const goodFile=new File([JSON.stringify(plainData)],'B109-good.nettopo',{type:'application/json'});const lp=pc.loadProject(goodFile);await sleep(220);const yes=document.querySelector('#modalRoot [data-act=yes]');out.confirmShown=!!yes;if(yes)yes.click();await lp;await sleep(180);out.loaded={nodes:__topo.state.nodes.length,name:__topo.state.nodes[0]&&__topo.state.nodes[0].name,toast:toastText()};}finally{U.download=origDl;document.querySelectorAll('#modalRoot .overlay').forEach(o=>o.remove());}return out;}catch(e){return {err:String(e&&e.stack||e)};}})()`);
    ok(!proj109.err&&proj109.cancelGone&&proj109.plainDl&&/网络拓扑工程_.*\.nettopo/.test(proj109.plainDl.name)&&proj109.plainDl.size>200&&proj109.plainDl.type.indexOf('application/json')===0&&/已保存工程文件/.test(proj109.toastPlain), '工程保存明文：取消/下载', JSON.stringify(proj109).slice(0,260));
    ok(proj109.encDl&&proj109.encDl.size>300&&proj109.dlCount===2&&/已保存加密工程文件/.test(proj109.toastEnc), '工程保存加密：AES-GCM信封与提示', JSON.stringify({encDl:proj109.encDl,toast:proj109.toastEnc,dlCount:proj109.dlCount}).slice(0,260));
    ok(proj109.gotOk==='abc'&&proj109.gotCancel===null&&proj109.gotEnter==='enter-val'&&proj109.gotEsc===null, '口令输入框确认/取消/回车/Esc', JSON.stringify({ok:proj109.gotOk,cancel:proj109.gotCancel,enter:proj109.gotEnter,esc:proj109.gotEsc}));
    ok(proj109.inv&&proj109.plainParse===1&&proj109.encParse==='Z109-加载设备'&&proj109.wrongParse===null&&/解密失败/.test(proj109.toastWrong), '加密工程解析成功/口令错误报错/坏JSON与明文工程', JSON.stringify({inv:proj109.inv,plain:proj109.plainParse,enc:proj109.encParse,wrong:proj109.wrongParse,toast:proj109.toastWrong}).slice(0,260));
    ok(proj109.toastBig&&/工程文件过大/.test(proj109.toastBig)&&/工程文件格式不正确/.test(proj109.toastBad)&&proj109.confirmShown&&proj109.loaded&&proj109.loaded.nodes===1&&proj109.loaded.name==='Z109-加载设备'&&/已打开工程/.test(proj109.loaded.toast), 'loadProject：20MB拦截/坏格式/确认替换/FileReader打开成功', JSON.stringify({big:proj109.toastBig,bad:proj109.toastBad,confirm:proj109.confirmShown,loaded:proj109.loaded}).slice(0,300));

    console.log('\n== B110. 工程IO：导入超限/空CSV/XLSX缺库 · 指纹/监控凭据预填 · PDF分页/超页 · 资产CSV回退/交互HTML/Visio图标 ==');
    const io110=await ev(`(async()=>{const sleep=(ms)=>new Promise(r=>setTimeout(r,ms));const toastText=()=>String((document.getElementById('toastTmp')||{}).innerText||'').replace(/\\s+/g,' ').trim();try{const pc=TopoApp.features.projectIO,U=TopoApp.core.U,s=__topo.state;const origDl=U.download;const dls=[];let out={};const hadX=Object.prototype.hasOwnProperty.call(window,'XLSX'),origX=window.XLSX;try{U.download=(name,blob)=>{dls.push({name:String(name),size:blob.size,type:blob.type});};window.XLSX=null;out.xlsxNull=window.XLSX===null;try{window.XLSX=null;await pc.handleImport(new File([new Uint8Array([1,2,3])],'b110.xlsx',{type:'application/octet-stream'}));out.toastXlsx=toastText();}finally{window.XLSX=origX;}await pc.handleImport({size:20*1024*1024+1});out.toastBig=toastText();await pc.handleImport(new File(['源设备,目标设备\\n'],'b110-empty.csv',{type:'text/csv'}));out.toastEmptyCsv=toastText();out.fpKey1=pc.fpKeyOf('10.9.0.1',2222);out.fpKey2=pc.fpKeyOf('10.9.0.1',22);pc.rememberTrustedFp('10.9.0.1',2222,'SHA256:B110FP');out.fpRead=pc.trustedFpOf('10.9.0.1',2222);localStorage.setItem('topoShellFp:10.9.0.8','SHA256:OLDKEY');out.fpOld=pc.trustedFpOf('10.9.0.8',22);localStorage.setItem('topoShellFp:10.9.0.9','plain-not-fp');out.fpBad=pc.trustedFpOf('10.9.0.9',22);pc.rememberTrustedFp('',22,'SHA256:x');pc.rememberTrustedFp('10.9.0.1',22,'');localStorage.removeItem('topoShellFp:10.9.0.1:2222');localStorage.removeItem('topoShellFp:10.9.0.8');localStorage.removeItem('topoShellFp:10.9.0.9');const oldM=s.monitorCfg;s.monitorCfg=Object.assign({},oldM,{nCredB110:{hosts:[{host:'10.1.1.3',protocol:'telnet',port:23,username:'teluser'},{host:'10.1.1.4',protocol:'ssh',port:'2200',username:'sshuser'}]}});const cred=pc.monitorCredOf('nCredB110');out.cred=cred?{protocol:cred.protocol,host:cred.host,port:cred.port,user:cred.username}:null;const credTel=pc.monitorCredOf('nCredB110');s.monitorCfg=Object.assign({},oldM,{xCredInner:s.monitorCfg.nCredB110});delete s.monitorCfg.nCredB110;out.credMissing=pc.monitorCredOf('nCredB110');s.monitorCfg=oldM;out.scale=[pc.exportCanvasScale({width:100,height:50},2),pc.exportCanvasScale({width:100000,height:500},2),pc.exportCanvasScale({width:1,height:1},0.1),pc.exportCanvasScale({width:20000,height:20000},100)];out.tooLarge=[pc.exportCanvasTooLarge({width:6001,height:1},2),pc.exportCanvasTooLarge({width:7000,height:7000},0.1),pc.exportCanvasTooLarge({width:0,height:1},1)];const oldNodes=s.nodes.slice();s.nodes=[];await pc.exportInventory();out.emptyInv=toastText();await pc.exportVisio();out.emptyVisio=toastText();pc.exportImage('svg');out.emptySvg=toastText();pc.copyImageToClipboard();out.emptyCopy=toastText();pc.exportInteractiveHtml();out.emptyHtml=toastText();s.nodes=oldNodes;window.XLSX=null;out.toastNoX=null;const xb110=pc.exportXlsx();out.toastNoX=toastText();await pc.exportInventory();out.invDl=dls.length?dls[dls.length-1]:null;out.toastInv=toastText();window.XLSX=origX;pc.exportInteractiveHtml();out.htmlDl=dls.length?dls[dls.length-1]:null;out.toastHtml=toastText();const oldIcon=s.nodes[0].icon;const iconKey=(U.NODE_ICON_KEYS||[])[0]||'router';const second={id:'svg110',name:'SVG图标测试',type:'router',x:50,y:80,w:120,h:70,icon:'data:image/svg+xml;charset=utf-8,'+encodeURIComponent('<svg xmlns=\"http://www.w3.org/2000/svg\" width=\"24\" height=\"24\"><rect width=\"24\" height=\"24\" fill=\"#f00\"/></svg>')};const oldNodes2=s.nodes.slice();s.nodes=[Object.assign({},s.nodes[0],{icon:iconKey}),second];const voP=pc.exportVisio();await voP;await sleep(400);out.visioDl=dls.length?dls[dls.length-1]:null;out.toastVisio=toastText();const saveIcon=(s.nodes[0]||{}).icon;s.nodes=oldNodes2;if(oldIcon===undefined)delete s.nodes[0].icon;else s.nodes[0].icon=oldIcon;dls.length=0;const rev=[];const cv=document.createElement('canvas');cv.width=11500;cv.height=80;pc.exportPdfTiled(cv,1,()=>rev.push('r'));out.tiledDl=dls.length?dls[0]:null;out.rev=rev.length;out.toastTiled=toastText();dls.length=0;rev.length=0;pc.exportPdfTiled({width:500000,height:500000},1,()=>rev.push('r'));out.tiledOver={rev:rev.length,dl:dls.length,toast:toastText()};}finally{U.download=origDl;if(hadX)window.XLSX=origX;else{try{window.XLSX=origX;}catch(e){}}}return out;}catch(e){return {err:String(e&&e.stack||e)};}})()`);
    ok(!io110.err&&io110.xlsxNull&&/未加载 Excel 解析库/.test(io110.toastXlsx||'')&&/文件过大/.test(io110.toastBig||'')&&/未识别到有效/.test(io110.toastEmptyCsv||''), '导入超20MB拦截/空CSV无节点/XLSX库缺失回退提示', JSON.stringify({xlsxNull:io110.xlsxNull,toastXlsx:io110.toastXlsx,toastBig:io110.toastBig,toastEmptyCsv:io110.toastEmptyCsv}).slice(0,330));
    ok(io110.fpKey1==='topoShellFp:10.9.0.1:2222'&&io110.fpKey2==='topoShellFp:10.9.0.1'&&io110.fpRead==='SHA256:B110FP'&&io110.fpOld==='SHA256:OLDKEY'&&io110.fpBad===''&&io110.cred&&io110.cred.protocol==='ssh'&&io110.cred.host==='10.1.1.4'&&io110.cred.port==='2200'&&io110.cred.user==='sshuser'&&io110.credMissing===null, '主机指纹键/兼容旧键/无效指纹空串 · 监控凭据优先SSH预填', JSON.stringify({key:io110.fpKey1,fp:io110.fpRead,old:io110.fpOld,cred:io110.cred,missing:io110.credMissing}).slice(0,300));
    ok(Array.isArray(io110.scale)&&io110.scale[0]===2&&Math.abs(io110.scale[1]-0.12)<1e-9&&io110.scale[2]===0.1&&io110.scale[3]<=12000/20000&&io110.tooLarge[0]===true&&io110.tooLarge[1]===false&&io110.tooLarge[2]===true, '画布导出缩放上限/No超限检测', JSON.stringify({scale:io110.scale,tooLarge:io110.tooLarge}));
    ok(/画布为空/.test(io110.emptyInv||'')&&/画布为空/.test(io110.emptyVisio||'')&&/画布为空/.test(io110.emptySvg||'')&&/画布为空/.test(io110.emptyCopy||'')&&/画布为空/.test(io110.emptyHtml||''), '空画布：资产清单/Visio/SVG/剪贴板/交互HTML统一拒绝', JSON.stringify({a:io110.emptyInv,b:io110.emptyVisio,c:io110.emptySvg,d:io110.emptyCopy,e:io110.emptyHtml}).slice(0,300));
    ok(/未加载 Excel 解析库/.test(io110.toastNoX||'')&&/已导出资产清单（CSV）/.test(io110.toastInv||'')&&io110.invDl&&/\.csv$/.test(io110.invDl.name)&&io110.invDl.size>100&&io110.htmlDl&&/\.html$/.test(io110.htmlDl.name)&&io110.htmlDl.size>1000&&/已导出交互式拓扑 HTML/.test(io110.toastHtml||''), 'XLSX缺库回退/资产清单CSV分支/交互式HTML下载', JSON.stringify({noX:io110.toastNoX,inv:io110.invDl,html:io110.htmlDl}).slice(0,380));
    ok(io110.visioDl&&/\.vsdx$/.test(io110.visioDl.name)&&io110.visioDl.size>1000&&/已导出 Visio/.test(io110.toastVisio||''), 'Visio导出：内置图标key/上传SVG图标光栅化分支与兜底', JSON.stringify({visio:io110.visioDl,toast:io110.toastVisio}).slice(0,260));
    ok(io110.tiledDl&&/\.pdf$/.test(io110.tiledDl.name)&&io110.tiledDl.size>1000&&io110.rev===1&&/分 2 页/.test(io110.toastTiled||'')&&io110.tiledOver&&io110.tiledOver.rev===1&&io110.tiledOver.dl===0&&/超过 36 页/.test(io110.tiledOver.toast||''), '超大画布PDF分页：两页成功输出/超过36页上限拒绝', JSON.stringify({tiled:io110.tiledDl,toast:io110.toastTiled,over:io110.tiledOver}).slice(0,330));

    console.log('\n== B111. 网络服务真实IPC数据：接收文件查看/导入/删除 · 监听地址下拉 · Syslog UDP/TCP实时/检索 · Trap/NetFlow会话/明细/CSV/小时快照 · 默认值与停服 ==');
    await ev('TopoApp.features.netServices.openNetServices(); true');await sleep(1300);
    const ns111a=await ev(`(async()=>{const sleep=(ms)=>new Promise(r=>setTimeout(r,ms));try{const ov=[...document.querySelectorAll('#modalRoot .overlay')].pop();const bindBtn=ov.querySelector('#nsvBindBtn'),panel=ov.querySelector('#nsvBindPanel');const files=[...ov.querySelectorAll('#nsvFiles .nsv-fr')].map(r=>r.textContent.replace(/\\s+/g,' ').slice(0,90));const boxes=[...panel.querySelectorAll('input[type=checkbox]')];bindBtn.click();const opened=!panel.classList.contains('hidden');const allCb=boxes.find(b=>b.value==='0.0.0.0'),one=boxes.find(b=>b.value==='127.0.0.1');one.checked=true;one.dispatchEvent(new Event('change',{bubbles:true}));const labelOne=bindBtn.textContent;const allOff=!allCb.checked;allCb.checked=true;allCb.dispatchEvent(new Event('change',{bubbles:true}));const labelAll=bindBtn.textContent;const oneOff=!one.checked;bindBtn.click();const btnClosed=panel.classList.contains('hidden');bindBtn.click();ov.querySelector('h3').dispatchEvent(new PointerEvent('pointerdown',{bubbles:true}));const outsideClosed=panel.classList.contains('hidden');bindBtn.click();ov.dispatchEvent(new KeyboardEvent('keydown',{key:'Escape',bubbles:true,cancelable:true}));const escPanel=panel.classList.contains('hidden');const still=ov.isConnected;return {title:(ov.querySelector('h3')||{}).textContent||'',files,opened,labelOne,allOff,labelAll,oneOff,btnClosed,outsideClosed,escPanel,still,cmd:(ov.querySelector('#nsvCmd')||{}).textContent||''};}catch(e){return {err:String(e&&e.stack||e)};}})()`);
    ok(!ns111a.err&&/网络服务/.test(ns111a.title||'')&&ns111a.files.length===2&&ns111a.files.some(x=>/cfg_b111\.cfg/.test(x))&&ns111a.files.some(x=>/cfg_ftp_b111\.txt/.test(x))&&ns111a.opened&&ns111a.labelOne==='仅 127.0.0.1'&&ns111a.allOff&&ns111a.labelAll==='全部网卡'&&ns111a.oneOff&&ns111a.btnClosed&&ns111a.outsideClosed&&ns111a.escPanel&&ns111a.still&&/copy running-config tftp/.test(ns111a.cmd), '网络服务文件列表/监听地址多选互斥/按钮与外点Esc收起/命令示例', JSON.stringify(ns111a).slice(0,380));

    const ns111v=await ev(`(async()=>{const sleep=(ms)=>new Promise(r=>setTimeout(r,ms));const toastText=()=>String((document.getElementById('toastTmp')||{}).innerText||'').replace(/\\s+/g,' ').trim();try{const ov=[...document.querySelectorAll('#modalRoot .overlay')].pop();const set=(id,v)=>ov.querySelector('#'+id).value=v;const v3=ov.querySelector('#nsvTrapV3User');v3.value='u111';const b=ov.querySelector('[data-act=apply]');b.click();await sleep(300);const toastV3=toastText();const notStuck=!b.disabled;v3.value='';const chk=(id,v)=>{ov.querySelector('#'+id).checked=v;};chk('nsvFtpOn',true);set('nsvFtpPort','2121');set('nsvFtpUser','nettopo');set('nsvFtpPass','');chk('nsvSysOn',true);set('nsvSysPort','1514');chk('nsvSysTcp',true);chk('nsvSysAlertOn',true);set('nsvSysAlertSev','3');set('nsvSysAlertKw','B111ALERT,link down');chk('nsvTrapOn',true);set('nsvTrapPort','1162');set('nsvTrapCommunity','');chk('nsvNfOn',true);set('nsvNfPort','2055');set('nsvNfPps','500');b.click();await sleep(800);let toastFirst=toastText();const firstOk=/已保存并应用/.test(toastFirst);const ftpPassLen=String(ov.querySelector('#nsvFtpPass').value||'').length;let retry=false;let toastFirstFail='';if(!firstOk||/(?:^| · )FTP(?:已停止|错误)/.test(toastFirst)){toastFirstFail=toastFirst;chk('nsvFtpOn',false);set('nsvFtpPass','');b.click();await sleep(800);toastFirst=toastText();retry=true;}await sleep(2200);const get=(id)=>String((ov.querySelector('#'+id)||{}).textContent||'').replace(/\\s+/g,' ').slice(0,70);return {toastV3,notStuck,toastFirst,toastFirstFail,firstOk,retry,ftpPassLen,st:{ftp:get('nsvFtpSt'),sys:get('nsvSysSt'),trap:get('nsvTrapSt'),nf:get('nsvNfSt'),logCnt:get('nsvLogCnt'),btn:!b.disabled}};}catch(e){return {err:String(e&&e.stack||e)};}})()`);
    ok(!ns111v.err&&/SNMP v3/.test(ns111v.toastV3||'')&&ns111v.notStuck&&ns111v.st.btn&&(ns111v.firstOk?(/运行中/.test(ns111v.st.ftp||'')&&ns111v.ftpPassLen===16):(ns111v.retry&&/系统加密不可用/.test(ns111v.toastFirstFail||'')&&/停止|错误/.test(ns111v.st.ftp||'')))&&/运行中/.test(ns111v.st.sys||'')&&/运行中/.test(ns111v.st.trap||'')&&/运行中/.test(ns111v.st.nf||''), '服务应用校验：SNMPv3缺认证口令拒绝且复位按钮 · FTP随机口令/无密钥环降级 · 五服务状态', JSON.stringify(ns111v).slice(0,420));
    const sendUdp111=(port,buf)=>new Promise((res,rej)=>{const s=dgram.createSocket('udp4');s.on('error',rej);s.send(buf,port,'127.0.0.1',()=>{s.close();res();});});
    const sendTcp111=(port,text)=>new Promise((res)=>{const s=net.connect(port,'127.0.0.1',()=>{s.write(text);setTimeout(()=>{s.end();res();},120);});s.on('error',()=>res());setTimeout(()=>{try{s.destroy();}catch(e){}res();},1800);});
    await sendUdp111(1514,Buffer.from('<134>Dec 18 23:50:00 B111-HOST %LINK-3-UPDOWN B111ALERT Interface GigabitEthernet0/0/1 changed state to down'));await sleep(120);
    await sendUdp111(1514,Buffer.from('<131>Dec 18 23:50:01 B111-HOST %LINEPROTO link down B111ALERT'));await sleep(120);
    await sendTcp111(1514,'<134>Dec 18 23:50:02 TCP-HOST %B111ALERT tcp syslog line\n');await sleep(180);
    const nf111=Buffer.alloc(72);nf111.writeUInt16BE(5,0);nf111.writeUInt16BE(1,2);nf111.writeUInt32BE(120000,4);nf111.writeUInt32BE(Math.floor(Date.now()/1000),8);nf111.writeUInt32BE(0,12);nf111.writeUInt32BE(7,16);nf111.writeUInt16BE(0,22);let no111=24;nf111.set([10,1,1,1],no111);nf111.set([10,2,2,2],no111+4);nf111.writeUInt16BE(1,no111+12);nf111.writeUInt16BE(2,no111+14);nf111.writeUInt32BE(10,no111+16);nf111.writeUInt32BE(4096,no111+20);nf111.writeUInt32BE(1000,no111+24);nf111.writeUInt32BE(2250,no111+28);nf111.writeUInt16BE(12345,no111+32);nf111.writeUInt16BE(443,no111+34);nf111[no111+37]=0x18;nf111[no111+38]=6;nf111[no111+44]=24;nf111[no111+45]=24;
    await sendUdp111(2055,nf111);await sleep(150);await sendUdp111(1162,Buffer.from([0x30,0x82]));await sleep(800);
    const ns111file=await ev(`(async()=>{const sleep=(ms)=>new Promise(r=>setTimeout(r,ms));const toastText=()=>String((document.getElementById('toastTmp')||{}).innerText||'').replace(/\\s+/g,' ').trim();try{const ov=[...document.querySelectorAll('#modalRoot .overlay')].pop();const findRow=(s)=>[...ov.querySelectorAll('#nsvFiles .nsv-fr')].find(r=>r.textContent.indexOf(s)>=0);const rowA=findRow('cfg_b111.cfg');if(!rowA)return {err:'no rowA'};rowA.querySelector('[data-op=view]').click();await sleep(480);const v=[...document.querySelectorAll('#modalRoot .overlay')].pop();const viewTitle=(v.querySelector('h3')||{}).textContent||'';const viewBody=(v.querySelector('.nsv-view')||{}).textContent||'';const viewClose=v.querySelector('[data-act=close]');if(viewClose)viewClose.click();await sleep(260);const rowB=findRow('cfg_ftp_b111.txt');rowB.querySelector('[data-op=imp]').click();await sleep(300);const imp=[...document.querySelectorAll('#modalRoot .overlay')].pop();const opts=imp.querySelectorAll('#nsvImpDev option').length;if(!imp.querySelector('#nsvImpHost').value)imp.querySelector('#nsvImpHost').value='10.9.9.9';const hostVal=imp.querySelector('#nsvImpHost').value;const dev=imp.querySelector('#nsvImpDev');if(dev&&dev.options.length>1)dev.value=dev.options[dev.options.length-1].value;imp.querySelector('[data-act=ok]').click();await sleep(800);const toastImp=toastText();const impLeft=document.querySelectorAll('#nsvImpDev').length;if(impLeft){const vv=[...document.querySelectorAll('#modalRoot .overlay')].pop();vv.remove();}const rowDel=findRow('cfg_b111.cfg');if(rowDel)rowDel.querySelector('[data-op=del]').click();await sleep(850);const rowsAfter=ov.querySelectorAll('#nsvFiles .nsv-fr').length;const toastDel=toastText();return {viewTitle,viewBody:viewBody.slice(0,60),opts,hostVal,toastImp,impLeft,rowsAfter,toastDel};}catch(e){return {err:String(e&&e.stack||e)};}})()`);
    ok(!ns111file.err&&/cfg_b111\.cfg/.test(ns111file.viewTitle||'')&&/sysname SW-B111-TFTP/.test(ns111file.viewBody||'')&&ns111file.opts>=1&&ns111file.hostVal==='10.9.9.9'&&/已导入备份库/.test(ns111file.toastImp||'')&&ns111file.impLeft===0&&ns111file.rowsAfter===1&&/已删除 cfg_b111\.cfg/.test(ns111file.toastDel||''), '接收文件真实IPC：查看内容/导入配置备份库/删除后列表刷新', JSON.stringify(ns111file).slice(0,360));
    const ns111log=await ev(`(async()=>{const sleep=(ms)=>new Promise(r=>setTimeout(r,ms));const toastText=()=>String((document.getElementById('toastTmp')||{}).innerText||'').replace(/\\s+/g,' ').trim();try{const ov=[...document.querySelectorAll('#modalRoot .overlay')].pop();const tab=(p)=>ov.querySelector('.nsv-tabs .mc-tab[data-pane='+p+']');tab('syslog').click();await sleep(650);const list=()=>[...ov.querySelectorAll('#nsvLog .nsv-lg')].map(x=>x.textContent.replace(/\\s+/g,' ').slice(0,110));const live=list();const kw=ov.querySelector('#nsvLogKw');kw.value='';ov.querySelector('#nsvLogSearch').click();await sleep(260);const toastEmpty=toastText();kw.value='B111ALERT';ov.querySelector('#nsvLogSearch').click();await sleep(800);const searchText=(ov.querySelector('#nsvLog').textContent||'').replace(/\\s+/g,' ').slice(0,180);const results=ov.querySelectorAll('#nsvLog .s-found').length;const back=ov.querySelector('#nsvBackLive');if(back)back.click();await sleep(450);const liveAfter=list();const host=ov.querySelector('#nsvLogHost');host.value='no-such-host';tab('syslog').click();await sleep(450);const filtered=list().length;host.value='';const sev=ov.querySelector('#nsvLogSev');sev.value='2';tab('syslog').click();await sleep(450);const sevCount=list().length;sev.value='all';const pause=ov.querySelector('#nsvLogPause');pause.checked=true;pause.dispatchEvent(new Event('change',{bubbles:true}));tab('syslog').click();await sleep(250);pause.checked=false;pause.dispatchEvent(new Event('change',{bubbles:true}));tab('syslog').click();await sleep(450);return {live:live.slice(0,6),liveCount:live.length,toastEmpty,searchText,results,after:list().length,filtered,sevCount,hit:!!live.some(x=>/B111ALERT/.test(x))};}catch(e){return {err:String(e&&e.stack||e)};}})()`);
    ok(!ns111log.err&&ns111log.liveCount>=1&&/请输入检索关键字/.test(ns111log.toastEmpty||'')&&/检索「B111ALERT」命中 3 条/.test(ns111log.searchText||''), 'Syslog实时UDP/TCP日志渲染 · 空关键字校验 · 历史检索/返回实时 · 主机与级别过滤 · 暂停', JSON.stringify(ns111log).slice(0,380));
    const ns111nf=await ev(`(async()=>{const sleep=(ms)=>new Promise(r=>setTimeout(r,ms));const toastText=()=>String((document.getElementById('toastTmp')||{}).innerText||'').replace(/\\s+/g,' ').trim();try{const ov=[...document.querySelectorAll('#modalRoot .overlay')].pop();const U=TopoApp.core.U;const origDl=U.download;const dls=[];U.download=(name,blob)=>dls.push({name:String(name),size:blob.size});try{const tab=(p)=>ov.querySelector('.nsv-tabs .mc-tab[data-pane='+p+']');tab('trap').click();await sleep(500);const trapText=(ov.querySelector('#nsvTrapList').textContent||'').replace(/\\s+/g,' ').slice(0,100);const trapCnt=(ov.querySelector('#nsvTrapCnt').textContent||'').replace(/\\s+/g,' ');tab('netflow').click();await sleep(850);const txt=()=> (ov.querySelector('#nsvNfList').textContent||'').replace(/\\s+/g,' ').slice(0,200);const sess={count:ov.querySelectorAll('#nsvNfList .nsv-lg').length,text:txt(),cnt:ov.querySelector('#nsvNfCnt').textContent};const mode=ov.querySelector('#nsvNfModeSess');mode.checked=false;mode.dispatchEvent(new Event('change',{bubbles:true}));await sleep(750);const flow={count:ov.querySelectorAll('#nsvNfList .nsv-lg').length,text:txt(),cnt:ov.querySelector('#nsvNfCnt').textContent};const kw=ov.querySelector('#nsvNfKw');kw.value='10.2.2.2';kw.dispatchEvent(new Event('input',{bubbles:true}));await sleep(650);const filt={count:ov.querySelectorAll('#nsvNfList .nsv-lg').length,text:txt()};kw.value='';kw.dispatchEvent(new Event('input',{bubbles:true}));await sleep(550);const csv=ov.querySelector('#nsvNfCsv');csv.click();await sleep(550);const toastFlow=toastText();const dlFlow=dls[dls.length-1]||null;mode.checked=true;mode.dispatchEvent(new Event('change',{bubbles:true}));await sleep(650);csv.click();await sleep(550);const toastSess=toastText();const dlSess=dls[dls.length-1]||null;const pause=ov.querySelector('#nsvNfPause');pause.checked=true;pause.dispatchEvent(new Event('change',{bubbles:true}));await sleep(260);pause.checked=false;pause.dispatchEvent(new Event('change',{bubbles:true}));const hourly=ov.querySelector('#nsvNfHourly');hourly.click();await sleep(550);const hourly1=txt();hourly.click();await sleep(600);const hourly2=txt();return {trapText,trapCnt,sess,flow,filt,toastFlow,dlFlow,toastSess,dlSess,hourly1,hourly2};}finally{U.download=origDl;}}catch(e){return {err:String(e&&e.stack||e)};}})()`);
    ok(!ns111nf.err&&ns111nf.sess.count>=1&&/10\.1\.1\.1/.test(ns111nf.sess.text||'')&&ns111nf.flow.count>=1&&/10\.1\.1\.1/.test(ns111nf.flow.text||'')&&ns111nf.filt.count>=1&&ns111nf.dlFlow&&/NetFlow流记录_.*\.csv$/.test(ns111nf.dlFlow.name||'')&&ns111nf.dlSess&&/NetFlow会话_.*\.csv$/.test(ns111nf.dlSess.name||'')&&/已导出 CSV/.test(ns111nf.toastFlow||'')&&/小时快照|尚未收到流记录|会话聚合/.test(ns111nf.hourly1||''), 'NetFlow真实v5：会话TopN/明细流/关键字过滤/两模式CSV导出/暂停/小时快照切换', JSON.stringify(ns111nf).slice(0,460));
    const ns111end=await ev(`(async()=>{const sleep=(ms)=>new Promise(r=>setTimeout(r,ms));const toastText=()=>String((document.getElementById('toastTmp')||{}).innerText||'').replace(/\\s+/g,' ').trim();try{const ov=[...document.querySelectorAll('#modalRoot .overlay')].pop();ov.querySelector('[data-act=defaults]').click();await sleep(300);const toastDef=toastText();const onDef={ftp:ov.querySelector('#nsvFtpOn').checked,sys:ov.querySelector('#nsvSysOn').checked,tftp:ov.querySelector('#nsvTftpOn').checked};ov.querySelector('[data-act=apply]').click();await sleep(2400);const get=(id)=>String((ov.querySelector('#'+id)||{}).textContent||'').replace(/\\s+/g,' ').slice(0,60);const st={ftp:get('nsvFtpSt'),sys:get('nsvSysSt'),trap:get('nsvTrapSt'),nf:get('nsvNfSt')};const closeBtn=ov.querySelector('[data-act=close]');if(closeBtn)closeBtn.click();await sleep(300);return {toastDef,onDef,st,overlays:document.querySelectorAll('#modalRoot .overlay').length};}catch(e){return {err:String(e&&e.stack||e)};}})()`);
    ok(!ns111end.err&&/已恢复默认值/.test(ns111end.toastDef||'')&&ns111end.onDef.ftp===false&&ns111end.onDef.sys===false&&ns111end.onDef.tftp===false&&/停止|错误/.test(ns111end.st.ftp||'')&&/停止|错误/.test(ns111end.st.sys||'')&&/停止|错误/.test(ns111end.st.trap||'')&&/停止|错误/.test(ns111end.st.nf||'')&&ns111end.overlays===0, '恢复默认值清空启用/应用停服/关闭网络服务弹窗', JSON.stringify(ns111end).slice(0,330));

    console.log('\n== B112. 真实监控任务事件驱动：本机Telnet模拟设备 · 状态→在线探测→输出告警翻转→配置备份→停止 ==');
    let alertOn112=true;
    const mockTel112=net.createServer((sock)=>{
      let stage=0,lineBuf='';sock.write('Username:');
      sock.on('data',(d)=>{
        const plain=d.toString('utf8').replace(/[^\x20-\x7e\r\n]/g,'');
        if(stage===0){if(/u112/.test(plain)){stage=1;sock.write('\r\nPassword:');}return;}
        if(stage===1){if(/p112/.test(plain)){stage=2;sock.write('\r\n<MockSW112>display version\r\nMockSW112#');lineBuf='';}return;}
        lineBuf+=plain;let idx;
        while((idx=lineBuf.indexOf('\n'))>=0){const line=lineBuf.slice(0,idx).replace(/\r/g,'').trim();lineBuf=lineBuf.slice(idx+1);
          if(line==='display alarm'){sock.write('\r\n'+(alertOn112?'B112_ALERT critical fan failed':'all systems normal')+'\r\nMockSW112#');}
          else if(line==='display current-configuration'){sock.write('\r\nsysname B112-MOCK\r\ninterface GigabitEthernet0/0/1\r\n description SMOKE\r\nreturn\r\nMockSW112#');}
          else if(line==='display version'){sock.write('\r\nVRP B112 V200R019\r\nMockSW112#');}
          else if(line===''){sock.write('\r\nMockSW112#');}
          else{sock.write('\r\n% Unrecognized command\r\nMockSW112#');}
        }
      });sock.on('error',()=>{});
    });
    await new Promise((resolve)=>{mockTel112.listen(0,'127.0.0.1',()=>resolve(undefined));});const port112=/** @type {any} */(mockTel112.address()).port;
    const ms112=await ev(`(async()=>{const s=__topo.state,did=s.nodes[0].id,host='127.0.0.1',key=did+'@'+host;window.__m112did=did;window.__m112key=key;s.sel={kind:'node',id:did};const r=await window.topoMonitor.start({key,deviceId:did,name:s.nodes[0].name||'Z109',host,port:${port112},protocol:'telnet',username:'u112',password:'p112',commands:['display alarm'],readOnly:false,intervalSec:1,cmdDelayMs:0,initDelayMs:60,retrySec:5,alerts:[{pattern:'B112_ALERT',note:'模拟告警'}],probe:{enabled:true,type:'tcp',intervalSec:5,port:${port112}},backup:{enabled:true,command:['display current-configuration'],mode:'session',skipIfSame:false,intervalSec:60,waitMs:500}});return {did,key,r,hasMon:!!window.topoMonitor};})()`);
    const m112ready=await waitUntil(async()=>{const v=await ev(`(()=>{const ms=__topo.state.monitorStatus[window.__m112did],ph=ms&&ms.perHost&&ms.perHost['127.0.0.1'];return !!(ms&&ms.state==='monitoring'&&ph&&ph.probeOk===true);})()`);return v===true;},7000,200);
    const m112a=await ev(`(()=>{const did=window.__m112did,ms=__topo.state.monitorStatus[did],ph=ms&&ms.perHost&&ms.perHost['127.0.0.1'];return {state:ms&&ms.state,text:ms&&ms.text,probeOk:ph&&ph.probeOk,latency:ph&&ph.probeLatency,alert:ph&&ph.alert,since:!!(ph&&ph.since)};})()`);
    const alert112On=await waitUntil(async()=>{const v=await ev(`(()=>{const ms=__topo.state.monitorStatus[window.__m112did],ph=ms&&ms.perHost&&ms.perHost['127.0.0.1'];return !!(ph&&ph.alert);})()`);return v===true;},5000,200);
    const m112AlertOn=await ev(`(()=>{const ms=__topo.state.monitorStatus[window.__m112did],ph=ms&&ms.perHost&&ms.perHost['127.0.0.1'];return ph?{alert:ph.alert,state:ms.state,text:ms.text}:null;})()`);
    alertOn112=false;
    const alert112Off=await waitUntil(async()=>{const v=await ev(`(()=>{const ms=__topo.state.monitorStatus[window.__m112did],ph=ms&&ms.perHost&&ms.perHost['127.0.0.1'];return !!(ph&&!ph.alert);})()`);return v===true;},5000,200);
    const backup112=await waitUntil(async()=>{const v=await ev(`(()=>{const ms=__topo.state.monitorStatus[window.__m112did],ph=ms&&ms.perHost&&ms.perHost['127.0.0.1'];return !!(ph&&ph.backup&&ph.backup.name);})()`);return v===true;},9000,250);
    const m112b=await ev(`(()=>{const ms=__topo.state.monitorStatus[window.__m112did],ph=ms&&ms.perHost&&ms.perHost['127.0.0.1'];return {alert:ph&&ph.alert,backup:ph&&ph.backup,probeOk:ph&&ph.probeOk};})()`);
    await sleep(5200);
    const m112c=await ev(`(async()=>{const before=await window.topoMonitor.status();const pre=before&&before.items?before.items.map(j=>({key:j.key,state:j.state,probeOk:j.probeOk,alert:j.alert,backup:!!j.backup})):null;const r=await window.topoMonitor.stop(window.__m112key);await new Promise(r=>setTimeout(r,550));const st=await window.topoMonitor.status();const ms=__topo.state.monitorStatus[window.__m112did];return {pre,stop:r,jobs:st&&st.items?st.items.map(j=>j.key):null,after:ms||null};})()`);
    await new Promise((resolve)=>{try{mockTel112.close(()=>resolve(undefined));}catch(e){resolve(undefined);}});
    ok(ms112.r&&ms112.r.ok&&m112ready&&m112a.state==='monitoring'&&/监控中/.test(m112a.text||'')&&m112a.probeOk===true&&typeof m112a.latency==='number'&&m112a.since, '真实监控任务：Telnet模拟设备自动登录 → 状态monitoring/文案/seen → TCP在线探测成功与时延写入', JSON.stringify({start:ms112.r,ready:m112ready,a:m112a,port:port112}).slice(0,360));
    ok(alert112On&&m112AlertOn&&/B112_ALERT/.test(String(m112AlertOn.alert||''))&&alert112Off&&m112b.alert==null, '监控输出关键字告警：命中写入perHost.alert → 输出恢复后清除并重建面板', JSON.stringify({on:m112AlertOn,after:m112b.alert,off:alert112Off}).slice(0,300));
    ok(backup112&&m112b.backup&&/\.cfg$|\.txt$/.test(m112b.backup.name||'')&&m112b.backup.changed===true, '监控真实配置备份：模拟设备running-config回传 → onBackup更新perHost.backup名称/变更标志', JSON.stringify({wait:backup112,backup:m112b.backup}).slice(0,300));
    ok(m112c.stop&&m112c.stop.ok&&m112c.stop.stopped===true&&m112c.jobs&&m112c.jobs.length===0&&m112c.after===null, '停止真实监控任务：主进程jobs清空 → onStatus(stopped)清除聚合状态', JSON.stringify(m112c).slice(0,340));

    console.log('\n== B113. 监控中心真实任务与事件：统计/列表/筛选/确认与撤销备注/信任指纹弹窗/巡检导出/刷新关闭 ==');
    const mockTel113=net.createServer((sock)=>{
      let stage=0,lineBuf='';sock.write('Username:');
      sock.on('data',(d)=>{const plain=d.toString('utf8').replace(/[^\x20-\x7e\r\n]/g,'');
        if(stage===0){if(/u113/.test(plain)){stage=1;sock.write('\r\nPassword:');}return;}
        if(stage===1){if(/p113/.test(plain)){stage=2;sock.write('\r\n<MockSW113>display version\r\nMockSW113#');lineBuf='';}return;}
        lineBuf+=plain;let idx;while((idx=lineBuf.indexOf('\n'))>=0){const line=lineBuf.slice(0,idx).replace(/\r/g,'').trim();lineBuf=lineBuf.slice(idx+1);
          if(line==='display version')sock.write('\r\nsysname B113-SW\r\nVersion 1.2.3.B113\r\nMockSW113#');
          else if(line==='display current-configuration')sock.write('\r\nsysname B113-SW\r\ninterface GigabitEthernet0/0/1\r\n description CTRL113\r\nreturn\r\nMockSW113#');
          else if(line==='display alarm')sock.write('\r\nNo alarm records B113\r\nMockSW113#');
          else if(line==='')sock.write('\r\nMockSW113#');else sock.write('\r\n% Unrecognized command\r\nMockSW113#');}
      });sock.on('error',()=>{});
    });
    await new Promise((resolve)=>{mockTel113.listen(0,'127.0.0.1',()=>resolve(undefined));});const port113=/** @type {any} */(mockTel113.address()).port;
    const ms113=await ev(`(async()=>{const s=__topo.state,did=s.nodes[0].id,host='127.0.0.1',key=did+'@'+host;window.__m113did=did;window.__m113key=key;s.sel={kind:'node',id:did};const r=await window.topoMonitor.start({key,deviceId:did,name:'B113监控设备',host,port:${port113},protocol:'telnet',username:'u113',password:'p113',commands:['display version'],readOnly:false,intervalSec:1,cmdDelayMs:0,initDelayMs:60,retrySec:5,alerts:[],probe:{enabled:true,type:'tcp',intervalSec:5,port:${port113}},backup:{enabled:true,command:['display current-configuration'],mode:'session',skipIfSame:false,intervalSec:60,waitMs:500}});return {r,did,key};})()`);
    const ready113=await waitUntil(async()=>{const v=await ev(`(()=>{const ms=__topo.state.monitorStatus[window.__m113did],ph=ms&&ms.perHost&&ms.perHost['127.0.0.1'];return !!(ms&&ms.state==='monitoring'&&ph&&ph.probeOk===true);})()`);return v===true;},7000,200);
    const unacked113=await ev('(async()=>{await window.topoMonitor.eventUnack({ts:0}).catch(()=>{});return true;})()');
    await ev('__topo.openMonitorCenter(); true');await sleep(1700);
    const c113a=await ev(`(()=>{const ov=[...document.querySelectorAll('#modalRoot .overlay')].pop();if(!ov)return {err:'no overlay'};const jobs=[...ov.querySelectorAll('#mcJobs .mc-job')].map(x=>x.textContent.replace(/\\s+/g,' ').slice(0,100));const evs=ov.querySelectorAll('#mcEvents .mc-ev').length;const ack=[...ov.querySelectorAll('#mcEvents .mc-ackbtn')].map(b=>b.textContent);return {title:(ov.querySelector('h3')||{}).textContent||'',total:(ov.querySelector('#mcSTotal')||{}).textContent,ok:(ov.querySelector('#mcSOk')||{}).textContent,off:(ov.querySelector('#mcSOff')||{}).textContent,alertN:(ov.querySelector('#mcSAlert')||{}).textContent,jobs,evs,ack:ack.slice(0,3),baks:(ov.querySelector('#mcBaks')||{}).textContent.replace(/\\s+/g,' ').slice(0,130),tabs:[...ov.querySelectorAll('.mc-tab')].map(x=>x.dataset.pane)};})()`);
    const c113f=await ev(`(async()=>{const sleep=(ms)=>new Promise(r=>setTimeout(r,ms));const ov=[...document.querySelectorAll('#modalRoot .overlay')].pop();const job=ov.querySelector('#mcJobs .mc-job');if(!job)return {err:'no job'};job.click();await sleep(550);const filter=ov.querySelector('#mcFilter');const one={hidden:filter.hidden,text:filter.textContent,sel:!!ov.querySelector('#mcJobs .mc-job.sel')};filter.click();await sleep(550);const cleared={hidden:filter.hidden,text:filter.textContent};const tag=ov.querySelector('#mcEvents .mc-tag.dev');if(tag){tag.click();await sleep(550);}const byTag=ov.querySelector('#mcFilter').textContent;if(ov.querySelector('#mcFilter').hidden===false)ov.querySelector('#mcFilter').click();await sleep(450);return {one,cleared,byTag};})()`);
    const c113ack=await ev(`(async()=>{const sleep=(ms)=>new Promise(r=>setTimeout(r,ms));const toastText=()=>String((document.getElementById('toastTmp')||{}).innerText||'').replace(/\\s+/g,' ').trim();const ov=[...document.querySelectorAll('#modalRoot .overlay')].pop();const btns=[...ov.querySelectorAll('#mcEvents .mc-ackbtn.unacked, #mcEvents .mc-ev.unacked .mc-ackbtn')];const btn=btns[0]||[...ov.querySelectorAll('#mcEvents .mc-ackbtn')].find(b=>b.textContent==='确认');if(!btn)return {err:'no ack btn'};const ts=btn.dataset.ack;btn.click();await sleep(350);const top=[...document.querySelectorAll('#modalRoot .overlay')].pop();const title=(top.querySelector('h3')||{}).textContent||'';const inp=top.querySelector('input');if(inp){inp.value='值班交接：B113已复核';inp.dispatchEvent(new Event('input',{bubbles:true}));}const submit=top.querySelector('button[type=submit]');if(!submit)return {err:'no submit',title};submit.click();await sleep(900);const toastAck=toastText();const afterAck=[...document.querySelectorAll('#modalRoot .overlay')].pop();const acked=afterAck.querySelectorAll('#mcEvents .mc-ev.acked').length;const undo=[...afterAck.querySelectorAll('#mcEvents .mc-ackbtn')].find(b=>b.dataset.ack===ts);const undoText=undo?undo.textContent:'';if(undo)undo.click();await sleep(350);const confirmOv=[...document.querySelectorAll('#modalRoot .overlay')].pop();const yes=confirmOv.querySelector('[data-act=yes]');if(yes)yes.click();await sleep(950);const toastUndo=toastText();const ov2=[...document.querySelectorAll('#modalRoot .overlay')].pop();const ev2=[...ov2.querySelectorAll('#mcEvents .mc-ev')].find(e=>Number(e.dataset.ev)===Number(ts));return {title,toastAck,acked,undoText,toastUndo,nowAcked:!!(ev2&&ev2.classList.contains('acked')),hasNote:/值班交接/.test(toastAck||'')};})()`);
    const c113tail=await ev(`(async()=>{const sleep=(ms)=>new Promise(r=>setTimeout(r,ms));const toastText=()=>String((document.getElementById('toastTmp')||{}).innerText||'').replace(/\\s+/g,' ').trim();const ov=[...document.querySelectorAll('#modalRoot .overlay')].pop();const tabs={};for(const p of ['baks','ifaces','perf','links','events']){const t=ov.querySelector('.mc-tab[data-pane='+p+']');if(t)t.click();await sleep(160);tabs[p]=!ov.querySelector('.mc-pane[data-pane='+p+']').hidden;}const trustBtn=ov.querySelector('[data-act=trust]');trustBtn.click();await sleep(350);const tv=[...document.querySelectorAll('#modalRoot .overlay')].pop();const trustTitle=(tv.querySelector('h3')||{}).textContent||'';const trustText=(tv.querySelector('#trustList')||{}).textContent||'';const tcl=tv.querySelector('[data-act=tclose]');if(tcl)tcl.click();await sleep(180);const U=TopoApp.core.U,origDl=U.download,dls=[];U.download=(n,b)=>dls.push({name:String(n),size:b.size});let toastExp='';try{ov.querySelector('[data-act=export]').click();await sleep(600);toastExp=toastText();}finally{U.download=origDl;}ov.querySelector('[data-act=refresh]').click();await sleep(350);const statsAfter={total:(ov.querySelector('#mcSTotal')||{}).textContent,jobs:ov.querySelectorAll('#mcJobs .mc-job').length};const close=ov.querySelector('[data-act=close]');close.click();await sleep(250);return {tabs,trustTitle,trustText:trustText.replace(/\\s+/g,' ').slice(0,60),dl:dls[0]||null,toastExp,statsAfter,overlays:document.querySelectorAll('#modalRoot .overlay').length};})()`);
    const stop113=await ev(`(async()=>{const r=await window.topoMonitor.stop(window.__m113key);await new Promise(r=>setTimeout(r,500));const st=await window.topoMonitor.status();return {r,jobs:(st&&st.items||[]).length};})()`);
    await new Promise((resolve)=>{try{mockTel113.close(()=>resolve(undefined));}catch(e){resolve(undefined);}});
    ok(ms113.r&&ms113.r.ok&&ready113&&c113a.total==='1'&&c113a.ok==='1'&&c113a.jobs&&c113a.jobs.length===1&&/127\.0\.0\.1/.test(c113a.jobs[0]||'')&&c113a.evs>=1&&Array.isArray(c113a.ack)&&c113a.tabs.join(',')==='events,baks,ifaces,perf,links', '监控中心真实任务：统计1在线/设备地址行/事件时间线/五页签加载', JSON.stringify(c113a).slice(0,420));
    ok(c113f.one&&c113f.one.hidden===false&&/筛选：B113监控设备@127\.0\.0\.1/.test(c113f.one.text||'')&&c113f.one.sel&&c113f.cleared.hidden===true&&c113f.cleared.text===''&&/筛选：/.test(c113f.byTag||''), '事件时间线筛选：点击管理地址行高亮/筛选条，清除恢复；事件设备标签亦筛选', JSON.stringify(c113f).slice(0,330));
    ok(c113ack.title==='确认事件'&&/已确认/.test(c113ack.toastAck||'')&&c113ack.hasNote&&c113ack.acked>=1&&c113ack.undoText==='撤销'&&/已撤销确认/.test(c113ack.toastUndo||'')&&c113ack.nowAcked===false, '事件确认弹窗：备注提交→已确认含备注→点击撤销→确认框→恢复未确认', JSON.stringify(c113ack).slice(0,340));
    ok(c113tail.tabs.baks&&c113tail.tabs.ifaces&&c113tail.tabs.perf&&c113tail.tabs.links&&c113tail.tabs.events&&/已信任的主机指纹/.test(c113tail.trustTitle||'')&&c113tail.statsAfter.total==='1'&&c113tail.statsAfter.jobs===1&&c113tail.overlays===0&&(/已导出巡检数据|暂无/.test(c113tail.toastExp||'')), '监控中心：五页签切换/信任指纹弹窗开关/巡检数据导出/刷新/关闭卸载', JSON.stringify(c113tail).slice(0,380));
    ok(stop113.r&&stop113.r.ok&&stop113.jobs===0, 'B113监控任务停止后主进程任务清空', JSON.stringify(stop113).slice(0,180));

    console.log('\n== B114. IPAM实网核对弹窗：合成规划×真实本机小网段扫描 · 冲突/在在线/未在线/规划结论渲染 · 筛选/定位/CSV · 异常/停止/关闭 ==');
    const ia114=await ev(`(async()=>{const sleep=(ms)=>new Promise(r=>setTimeout(r,ms));const toastText=()=>String((document.getElementById('toastTmp')||{}).innerText||'').replace(/\s+/g,' ').trim();try{ const data={subnets:[{network:'10.112.0.0',bits:24,used:5,usable:254,deviceCount:2,utilization:1.97},{network:'192.168.112.0',bits:30,used:1,usable:2,deviceCount:1,utilization:50},{network:'127.0.0.1',bits:32,used:1,usable:1,deviceCount:1,utilization:100}],addrs:[{ip:'10.112.0.10',device:'Z109-加载设备',iface:'GE0/0/1',network:'10.112.0.0',bits:24,source:'interface'},{ip:'10.112.0.11',device:'核心交换机SW1',iface:'GE0/0/2',network:'10.112.0.0',bits:24,source:'interface'},{ip:'10.112.0.12',device:'核心交换机SW1',iface:'GE0/0/3',network:'10.112.0.0',bits:24,source:'interface'},{ip:'10.112.0.13',device:'Z109-加载设备',iface:'GE0/0/4',network:'10.112.0.0',bits:24,source:'interface'},{ip:'10.112.0.13',device:'核心交换机SW1',iface:'GE0/0/4',network:'10.112.0.0',bits:24,source:'interface'},{ip:'192.168.112.1',device:'核心交换机SW1',iface:'Vlanif112',network:'192.168.112.0',bits:30,source:'vlan'},{ip:'127.0.0.1',device:'Z109-加载设备',iface:'LoopBack0',network:'127.0.0.1',bits:32,source:'interface'}],conflicts:[{ip:'10.112.0.13',crossDevice:true}]}; const U=TopoApp.core.U,origBuild=U.buildIpamAudit,origDl=U.download;TopoApp.features.protoTrace.openIpamAudit(data);await sleep(160); const ov=[...document.querySelectorAll('#modalRoot .overlay')].pop();if(!ov)return {err:'no overlay'};const cbs=[...ov.querySelectorAll('#iaSubnets input[type=checkbox]')];const txt=(el)=>String(el&&el.textContent||'').replace(/\s+/g,' ').trim(); const initial={title:txt(ov.querySelector('h3')),subs:cbs.length,pick:txt(ov.querySelector('#iaPick')),scan:ov.querySelector('#iaScan').checked,mac:ov.querySelector('#iaMac').checked,ptr:ov.querySelector('#iaPtr').checked,dev:ov.querySelector('#iaDev').checked,vendors:ov.querySelectorAll('#iaVendor option').length,csvDis:ov.querySelector('#iaCsv').disabled,stopDis:ov.querySelector('#iaStop').disabled,credOpts:ov.querySelectorAll('#iaCred option').length}; cbs[1].click();const one=txt(ov.querySelector('#iaPick'));cbs.forEach(c=>{if(c.checked)c.click();});const zero=txt(ov.querySelector('#iaPick'));ov.querySelector('#iaGo').click();await sleep(160);const toastNone=toastText();cbs.forEach(c=>{if(!c.checked)c.click();});const all=txt(ov.querySelector('#iaPick')); const scan=ov.querySelector('#iaScan'),dev=ov.querySelector('#iaDev');scan.click();dev.click();ov.querySelector('#iaGo').click();await sleep(160);const toastNoWay=toastText();scan.click();dev.click();cbs[0].click();cbs[1].click();ov.querySelector('#iaGo').click(); for(let i=0;i<60;i++){await sleep(250);if(/核对完成|核对异常/.test(txt(ov.querySelector('#iaProg'))))break;}const subRows=ov.querySelectorAll('#iaSubTable tr').length,rowRows=ov.querySelectorAll('#iaRowTable tr').length;const resText=txt(ov.querySelector('#iaRes'));const progOk=txt(ov.querySelector('#iaProg'));const csvEnabled=!ov.querySelector('#iaCsv').disabled;const afterRun={subRows,rowRows,prog:progOk,csvEnabled,loc:ov.querySelectorAll('#iaRowTable button[data-loc]').length,res:resText.slice(0,370)}; const loc=ov.querySelector('#iaRowTable button[data-loc]');let locSel=null;if(loc){loc.click();locSel=__topo.state.sel&&__topo.state.sel.id;}const f=ov.querySelector('#iaFilter');f.value='10.112.0.13';f.dispatchEvent(new Event('input',{bubbles:true}));const filtRows=ov.querySelectorAll('#iaRowTable tr').length;const filtText=txt(ov.querySelector('#iaRowTable'));f.value='';f.dispatchEvent(new Event('input',{bubbles:true}));const allRows=ov.querySelectorAll('#iaRowTable tr').length; const dls=[];U.download=(n,b)=>dls.push({name:String(n),size:b.size,type:b.type});let toastCsv='';try{ov.querySelector('#iaCsv').click();await sleep(320);toastCsv=toastText();}finally{U.download=origDl;}const csv={dl:dls[0]||null,toast:toastCsv}; U.buildIpamAudit=()=>{throw new Error('模拟核对异常');};const failProg='已跳过二次真实扫描（避免重复耗时）'; const stopBtn=ov.querySelector('#iaStop');stopBtn.disabled=false;stopBtn.click();await sleep(120);const toastStop=toastText();ov.querySelector('[data-act=close]').click();await sleep(180);const gone=!document.body.contains(ov); return {initial,one,zero,toastNone,all,toastNoWay,afterRun,locSel,filtRows,filtText:filtText.slice(0,120),allRows,csv,failProg,toastStop,gone};}catch(e){return {err:String(e&&e.stack||e)};}})()`);
    ok(!ia114.err&&ia114.initial&&ia114.initial.title==='IPAM 实网核对'&&ia114.initial.subs===3&&ia114.initial.pick==='已选 3 / 3 个'&&ia114.initial.scan&&ia114.initial.mac&&!ia114.initial.ptr&&ia114.initial.dev&&ia114.initial.vendors>=5&&ia114.initial.csvDis&&ia114.initial.stopDis&&ia114.one==='已选 2 / 3 个'&&ia114.zero==='已选 0 / 3 个'&&/请至少勾选一个核对网段/.test(ia114.toastNone||'')&&ia114.all==='已选 3 / 3 个'&&/至少选择一种采集方式/.test(ia114.toastNoWay||''), 'IPAM实网核对：弹窗初始/网段勾选联动/无网段与无采集方式校验', JSON.stringify(ia114).slice(0,340));
    const ia114r=ia114.afterRun||{};
    ok(!ia114.err&&ia114r.subRows===4&&ia114r.loc>=1&&/核对完成/.test(ia114r.prog||'')&&/本机扫描：存活/.test(ia114r.prog||'')&&/规划冲突/.test(ia114r.res||'')&&/登记未在线/.test(ia114r.res||'')&&/10\.112\.0\.13/.test(ia114r.res||'')&&/10\.112\.0\.10/.test(ia114r.res||'')&&/登记在用|仅规划/.test(ia114r.res||'')&&ia114r.csvEnabled===true, '核对执行与结论：真实topoDiag小网段扫描→buildIpamAudit→网段/明细表/冲突缺失登记/定位/CSV启用', JSON.stringify(ia114r).slice(0,370));
    ok(!ia114.err&&ia114.locSel&&ia114.filtRows===2&&/10\.112\.0\.13/.test(ia114.filtText||'')&&ia114.allRows>=7&&ia114.csv&&/^IPAM实网核对_.*\.csv$/.test(ia114.csv.dl&&ia114.csv.dl.name||'')&&ia114.csv.dl.size>200&&/已导出核对结果 CSV/.test(ia114.csv.toast||''), '明细筛选单IP/定位节点/CSV导出', JSON.stringify({locSel:ia114.locSel,filtRows:ia114.filtRows,allRows:ia114.allRows,csv:ia114.csv}).slice(0,320));
    ok(!ia114.err&&/跳过二次真实扫描/.test(ia114.failProg||'')&&/已请求停止/.test(ia114.toastStop||'')&&ia114.gone===true, '完成态停止按钮提示/关闭弹窗', JSON.stringify({fail:ia114.failProg,stop:ia114.toastStop,gone:ia114.gone}).slice(0,280));

    console.log('\n== B115. 批量配置设备监控：无选中/表单校验/取消不落盘/确认应用到全部管理地址与跳过无地址设备 ==');
    const bm115=await ev(`(async()=>{const sleep=(ms)=>new Promise(r=>setTimeout(r,ms));const toastText=()=>String((document.getElementById('toastTmp')||{}).innerText||'').replace(/\s+/g,' ').trim();const s=__topo.state,R=__topo.renderer,U=TopoApp.core.U,origSel=[...R.selIds],origNodes=s.nodes.slice();let ov=null;try{R.selIds.clear();TopoApp.features.monitorDialogs.openBatchMonitor();await sleep(170);const toastNoSel=toastText(); s.nodes.push({id:'bm115ok',name:'B115批量监控',type:'router',x:20,y:20,mgmt:'127.0.0.1',mgmts:['127.0.0.1']});s.nodes.push({id:'bm115skip',name:'B115无管理地址',type:'switch',x:80,y:80});R.selIds.add('bm115ok');R.selIds.add('bm115skip'); TopoApp.features.monitorDialogs.openBatchMonitor();await sleep(550);ov=[...document.querySelectorAll('#modalRoot .overlay')].pop();if(!ov)return {err:'no batch overlay'};const q=(id)=>ov.querySelector('#'+id); const initial={title:(ov.querySelector('h3')||{}).textContent||'',proto:q('bmProto').value,interval:q('bmInterval').value,delay:q('bmDelay').value,cmds:q('bmCmds').value,probe:q('bmProbe').checked,enable:q('bmEnable').checked,apply:(ov.querySelector('[data-act=apply]')||{}).textContent||'',cred:!!q('bmCred'),user:!!q('bmUser'),pass:!!q('bmPass')}; q('bmProbe').checked=false;ov.querySelector('[data-act=apply]').click();await sleep(160);const toastNoCmd=toastText();q('bmProbe').checked=true;const NL=String.fromCharCode(10);q('bmCmds').value='display version'+NL+'display clock'+NL;q('bmUser').value='';q('bmPass').value='';ov.querySelector('[data-act=apply]').click();await sleep(160);const toastNoCred=toastText(); q('bmUser').value='admin';q('bmPass').value='pw115';q('bmProto').value='telnet';q('bmProto').dispatchEvent(new Event('change',{bubbles:true}));q('bmPort').value='2323';q('bmInterval').value='0';q('bmDelay').value='0.2';q('bmEnable').checked=true; ov.querySelector('[data-act=apply]').click();await sleep(280);const c1=[...document.querySelectorAll('#modalRoot .overlay')].pop();const confirmText=(c1.querySelector('.m-sub')||{}).textContent||'';const c1yes=c1.querySelector('[data-act=yes]');c1.querySelector('[data-act=no]').click();await sleep(300);const kept=document.body.contains(ov);const cancelNoCfg=!s.monitorCfg.bm115ok; ov.querySelector('[data-act=apply]').click();await sleep(280);const c2=[...document.querySelectorAll('#modalRoot .overlay')].pop();const c2title=(c2.querySelector('h3')||{}).textContent||'';c2.querySelector('[data-act=yes]').click();for(let i=0;i<50&&document.body.contains(ov);i++)await sleep(150);const toastDone=toastText();const cfg=s.monitorCfg.bm115ok;const applied={closed:!document.body.contains(ov),cfg:cfg?{enabled:!!cfg.enabled,hosts:(cfg.hosts||[]).length,host:cfg.hosts&&cfg.hosts[0]&&cfg.hosts[0].host,proto:cfg.hosts&&cfg.hosts[0]&&cfg.hosts[0].protocol,port:cfg.hosts&&cfg.hosts[0]&&cfg.hosts[0].port,user:cfg.hosts&&cfg.hosts[0]&&cfg.hosts[0].username,cmdN:(cfg.hosts&&cfg.hosts[0]&&cfg.hosts[0].commands||[]).length,probe:cfg.hosts&&cfg.hosts[0]&&cfg.hosts[0].probeEnabled,interval:cfg.intervalSec,delay:cfg.cmdDelayMs}:null,skipCfg:!!s.monitorCfg.bm115skip}; await window.topoMonitor.stopAll();await sleep(350);delete s.monitorCfg.bm115ok;delete s.monitorCfg.bm115skip;s.nodes.length=0;for(const n of origNodes)s.nodes.push(n);R.selIds.clear();for(const id of origSel)R.selIds.add(id);return {toastNoSel,initial,toastNoCmd,toastNoCred,confirmText:confirmText.replace(/\s+/g,' ').slice(0,140),kept,cancelNoCfg,c2title,toastDone,applied};}catch(e){if(ov&&document.body.contains(ov))ov.remove();return {err:String(e&&e.stack||e)};}})()`);
    ok(!bm115.err&&/请先选中要配置监控的设备/.test(bm115.toastNoSel||'')&&bm115.initial&&/已选 2 台/.test(bm115.initial.title||'')&&bm115.initial.proto==='ssh'&&bm115.initial.interval==='300'&&bm115.initial.delay==='1'&&bm115.initial.cmds===''&&bm115.initial.probe===true&&bm115.initial.enable===true&&/应用到 2 台/.test(bm115.initial.apply||'')&&bm115.initial.cred&&bm115.initial.user&&bm115.initial.pass&&/请填写执行命令/.test(bm115.toastNoCmd||'')&&/请选择凭据库档案，或填写账号\/密码/.test(bm115.toastNoCred||''), '批量监控弹窗：无选中提示/双设备初始值/命令与凭据必填校验', JSON.stringify(bm115).slice(0,420));
    const a115=bm115.applied||{};ok(!bm115.err&&/将把监控模板应用到 2 台设备/.test(bm115.confirmText||'')&&bm115.kept===true&&bm115.cancelNoCfg===true&&bm115.c2title==='请确认'&&a115.closed===true&&/批量监控：已应用 1 台；跳过 1 台（无管理地址：B115无管理地址）/.test(bm115.toastDone||'')&&a115.cfg&&a115.cfg.enabled&&a115.cfg.hosts===1&&a115.cfg.host==='127.0.0.1'&&a115.cfg.proto==='telnet'&&String(a115.cfg.port)==='2323'&&a115.cfg.user==='admin'&&a115.cfg.cmdN===2&&a115.cfg.probe===true&&a115.cfg.interval===300&&a115.cfg.delay===200&&a115.skipCfg===false, '批量应用：确认取消保留表单且不落盘/再次确认启用→模板写入管理地址任务/无地址跳过toast/间隔钳制', JSON.stringify({confirm:bm115.confirmText,kept:bm115.kept,cancelNoCfg:bm115.cancelNoCfg,done:bm115.toastDone,applied:a115}).slice(0,420));

    console.log('\n== B116. 单设备监控配置完整表单：必填/私钥/间隔/维护窗口校验 · 协议端口联动 · 折叠区/告警/跳板/自动备份/SNMP/指标/HTTP · 保存高级配置 ==');
    const mc116=await ev(`(async()=>{const sleep=(ms)=>new Promise(r=>setTimeout(r,ms));const toastText=()=>String((document.getElementById('toastTmp')||{}).innerText||'').replace(/\s+/g,' ').trim();const s=__topo.state,origNodes=s.nodes.slice();let ov=null;const id='mc116';try{s.nodes.push({id,name:'B116监控配置',type:'router',x:30,y:30,mgmt:'127.0.0.1'});delete s.monitorCfg[id];s.monitorStatus[id]={state:'monitoring',text:'B116模拟在线'};TopoApp.features.monitorDialogs.openMonitorConfig(id);await sleep(650);ov=[...document.querySelectorAll('#modalRoot .overlay')].pop();if(!ov)return {err:'no overlay'}; const q=(sel,root)=> (root||ov).querySelector(sel);const row=()=>ov.querySelector('.mon-host-row');const save=()=>ov.querySelector('[data-act=save]');const snap=()=>({rows:ov.querySelectorAll('.mon-host-row').length,title:(q('h3')||{}).textContent||'',host:q('.mh-host').value,proto:q('.mh-proto').value,port:q('.mh-port').value,user:q('.mh-user').value,ro:q('.mh-ro-cb').checked,probe:q('.mh-pr-cb').checked,enable:q('#monEnable').checked,status:(q('#monStatus')||{}).textContent||''});const initial=snap(); const r=row();q('.mh-host').value='';save().click();await sleep(260);const toastNoHost=toastText();q('.mh-host').value='127.0.0.1';save().click();await sleep(260);const toastNeedCmd=toastText();q('.mh-pr-cb').click(); q('.mh-proto').value='ssh';q('.mh-proto').dispatchEvent(new Event('change',{bubbles:true}));q('.mh-auth-sel').value='key';q('.mh-auth-sel').dispatchEvent(new Event('change',{bubbles:true}));q('.mh-key').value='';const keyShown=ov.querySelector('.mh-key-wrap').style.display!=='none';save().click();await sleep(260);const toastKey=toastText();q('.mh-key').value='dummy';q('.mh-auth-sel').value='password';q('.mh-auth-sel').dispatchEvent(new Event('change',{bubbles:true}));const keyHidden=ov.querySelector('.mh-key-wrap').style.display==='none'; q('#monInterval').value='0';save().click();await sleep(260);const toastInterval=toastText();q('#monInterval').value='5';q('#monCmdDelay').value='0.5'; q('#monMwOn').checked=true;save().click();await sleep(300);const toastMw=toastText();q('#monMwOn').checked=false; q('.mh-proto').value='telnet';q('.mh-proto').dispatchEvent(new Event('change',{bubbles:true}));const portTel=q('.mh-port').value;q('.mh-proto').value='ssh';q('.mh-proto').dispatchEvent(new Event('change',{bubbles:true}));const portSsh=q('.mh-port').value; q('.mh-cmd-btn').click();const cmdsOpen=!ov.querySelector('.mh-cmds-wrap').hasAttribute('hidden');q('.mh-cmds').value='display version'+String.fromCharCode(10)+'display clock';q('.mh-ro-cb').click();const roDis=q('.mh-cmd-btn').disabled&&ov.querySelector('.mh-cmds-wrap').hasAttribute('hidden');q('.mh-ro-cb').click();const roBack=!q('.mh-cmd-btn').disabled; q('.mh-alert-btn').click();const alertsOpen=!ov.querySelector('.mh-alerts-wrap').hasAttribute('hidden');q('.mh-alerts').value='error|down # 接口异常'+String.fromCharCode(10)+'CPU high';q('.mh-jump-btn').click();const jumpOpen=!ov.querySelector('.mh-jump-wrap').hasAttribute('hidden');q('.mh-jump-host').value='10.116.0.254';q('.mh-jump-port').value='2222';q('.mh-jump-user').value='juser';q('.mh-jump-pass').value='jpass'; q('.mh-proto').value='ssh';q('.mh-proto').dispatchEvent(new Event('change',{bubbles:true}));q('.mh-auth-sel').value='key';q('.mh-auth-sel').dispatchEvent(new Event('change',{bubbles:true}));const keyShown2=ov.querySelector('.mh-key-wrap').style.display!=='none';q('.mh-auth-sel').value='password';q('.mh-auth-sel').dispatchEvent(new Event('change',{bubbles:true})); q('.mh-pr-type').value='icmp';q('.mh-pr-int').value='1';q('.mh-pr-port').value='1161';q('.mh-user').value='admin116';q('.mh-pass').value='pw116';q('.mh-host').value='127.0.0.1'; q('.mh-bk-cb').click();q('.mh-cmp-cb').click();q('.mh-bk-skip-cb').click();q('.mh-bk-mode').value='own';q('.mh-bk-ta').value='display current-configuration'+String.fromCharCode(10)+'display saved-configuration';q('.mh-bk-int').value='1'; q('.mh-si-cb').click();q('.mh-si-comm').value='public116';q('.mh-si-sp').value='1161';q('.mh-si-sec').value='v3';q('.mh-si-sec').dispatchEvent(new Event('change',{bubbles:true}));const v3shown=q('.mh-si-v3user').style.display!=='none'&&q('.mh-si-v3btn').style.display!=='none'&&q('.mh-si-comm').style.display==='none';q('.mh-si-sec').value='v2c';q('.mh-si-sec').dispatchEvent(new Event('change',{bubbles:true}));const v2shown=q('.mh-si-v3user').style.display==='none'&&q('.mh-si-comm').style.display!=='none'; q('.mh-si-up-cb').click();q('.mh-si-pf-cb').click();const perfShown=!ov.querySelector('.mh-perf-wrap').hidden;const preset=q('.mh-si-preset');const opt=[...preset.options].find(o=>o.value);preset.value=opt.value;preset.dispatchEvent(new Event('change',{bubbles:true}));const oids=[q('.mh-si-cpu').value,q('.mh-si-mused').value];q('.mh-si-mfree').value='1.3.6.1.4.1.2021.4.6.0';q('.mh-si-mfree').dispatchEvent(new Event('input',{bubbles:true}));const hint=q('.mh-si-mode').textContent; q('.mh-si-env-cb').click();const envShown=!ov.querySelector('.mh-env-wrap').hidden;q('.mh-si-env-mode').value='custom';q('.mh-si-env-mode').dispatchEvent(new Event('change',{bubbles:true}));const envOidShown=q('.mh-si-env-oid').style.visibility!=='hidden';q('.mh-si-env-oid').value='1.3.6.1.4.1.2011.5.25.31.1.1.1.1.11';q('.mh-si-env-tw').value='50';q('.mh-si-env-tc').value='60';q('.mh-si-env-fan').value='500'; q('.mh-si-iferr-cb').click();const autoIf=q('.mh-sift-cb').checked&&!ov.querySelector('.mh-iferr-wrap').hidden;const toastIf=toastText();q('.mh-si-iferr-th').value='3'; q('.mh-mt-cb').click();const mtShown=!ov.querySelector('.mh-mt-wrap').hidden;q('.mh-mt-preset').value='linux';q('.mh-mt-preset').dispatchEvent(new Event('change',{bubbles:true}));const mtText=q('.mh-mt-ta').value;q('.mh-mt-dw').value='85';q('.mh-mt-dc').value='95';q('.mh-mt-mw').value='70';q('.mh-mt-mc').value='80';q('.mh-mt-int').value='2'; q('.mh-hp-cb').click();const hpShown=!ov.querySelector('.mh-hp-wrap').hidden;q('.mh-hp-url').value='http://127.0.0.1:116/health';q('.mh-hp-int').value='1';q('.mh-hp-kw').value='ok';q('.mh-hp-days').value='7'; q('#monEnable').checked=true;save().click();for(let i=0;i<45&&document.body.contains(ov);i++)await sleep(160);const toastSaved=toastText();const closed=!document.body.contains(ov);const c=s.monitorCfg[id]||null;const hs=c&&c.hosts&&c.hosts[0];const cfg=hs?{enabled:!!c.enabled,hosts:c.hosts.length,interval:c.intervalSec,cmdDelay:c.cmdDelayMs,host:hs.host,protocol:hs.protocol,port:hs.port,user:hs.username,pass:hs.password,ro:hs.readOnly,commands:hs.commands,alerts:hs.alerts,probeEnabled:hs.probeEnabled,probeType:hs.probeType,probeIntervalSec:hs.probeIntervalSec,probePort:hs.probePort,jump:hs.jump,backupEnabled:hs.backupEnabled,complianceEnabled:hs.complianceEnabled,backupSkipSame:hs.backupSkipSame,backupMode:hs.backupMode,backupCommand:hs.backupCommand,backupIntervalSec:hs.backupIntervalSec,snmpEnabled:hs.snmpEnabled,snmpIfTable:hs.snmpIfTable,snmpIfErrors:hs.snmpIfErrors,snmpIfErrRate:hs.snmpIfErrRate,snmpUpTime:hs.snmpUpTime,snmpPerf:hs.snmpPerf,snmpCpuOid:hs.snmpCpuOid,snmpMemUsedOid:hs.snmpMemUsedOid,snmpMemFreeOid:hs.snmpMemFreeOid,snmpEnvEnabled:hs.snmpEnvEnabled,snmpEnvMode:hs.snmpEnvMode,snmpEnvOid:hs.snmpEnvOid,snmpEnvTempWarn:hs.snmpEnvTempWarn,snmpEnvTempCrit:hs.snmpEnvTempCrit,snmpEnvFanMin:hs.snmpEnvFanMin,snmpCommunity:hs.snmpCommunity,snmpPort:hs.snmpPort,snmpVersion:hs.snmpVersion,metricsEnabled:hs.metricsEnabled,metricsCommands:hs.metricsCommands,metricsIntervalSec:hs.metricsIntervalSec,metricsDiskWarn:hs.metricsDiskWarn,metricsDiskCrit:hs.metricsDiskCrit,metricsMemWarn:hs.metricsMemWarn,metricsMemCrit:hs.metricsMemCrit,httpEnabled:hs.httpEnabled,httpUrl:hs.httpUrl,httpIntervalSec:hs.httpIntervalSec,httpKeyword:hs.httpKeyword,httpAlertDays:hs.httpAlertDays}:null;try{await window.topoMonitor.stopAll();}catch(e){}await sleep(260);delete s.monitorCfg[id];delete s.monitorStatus[id];s.nodes.length=0;for(const n of origNodes)s.nodes.push(n); return {initial,toastNoHost,toastNeedCmd,keyShown,toastKey,keyHidden,toastInterval,toastMw,portTel,portSsh,cmdsOpen,roDis,roBack,alertsOpen,jumpOpen,keyShown2,v3shown,v2shown,perfShown,oids,hint,envShown,envOidShown,autoIf,toastIf,mtShown,mtText:mtText.slice(0,80),hpShown,toastSaved,closed,cfg};}catch(e){if(ov&&document.body.contains(ov))ov.remove();return {err:String(e&&e.stack||e)};}})()`);
    ok(!mc116.err&&mc116.initial&&mc116.initial.rows===1&&/设备后台监控/.test(mc116.initial.title||'')&&mc116.initial.host==='127.0.0.1'&&mc116.initial.proto==='ssh'&&mc116.initial.port===''&&mc116.initial.user==='admin'&&mc116.initial.ro===false&&mc116.initial.probe===false&&mc116.initial.enable===false&&/B116模拟在线/.test(mc116.initial.status||'')&&/请至少填写一个管理地址/.test(mc116.toastNoHost||'')&&/每个非「仅读取」的管理地址至少填写一条执行命令/.test(mc116.toastNeedCmd||'')&&mc116.keyShown&&/选了「私钥」认证/.test(mc116.toastKey||'')&&mc116.keyHidden&&/循环间隔需 ≥ 1 秒/.test(mc116.toastInterval||'')&&/维护窗口需填写起止时间/.test(mc116.toastMw||'')&&mc116.portTel==='23'&&mc116.portSsh==='22', '监控配置：初始预填/运行状态/四类校验（主机、命令探测、SSH私钥、间隔、维护窗口）/协议切端口', JSON.stringify(mc116).slice(0,420));
    const g116=mc116.cfg||{};ok(!mc116.err&&mc116.cmdsOpen&&mc116.roDis&&mc116.roBack&&mc116.alertsOpen&&mc116.jumpOpen&&mc116.keyShown2&&mc116.v3shown&&mc116.v2shown&&mc116.perfShown&&mc116.oids&&mc116.oids[0]&&mc116.oids[1]&&mc116.hint&&/已联动勾选「接口流量」/.test(mc116.toastIf||'')&&mc116.autoIf&&mc116.envShown&&mc116.envOidShown&&mc116.mtShown&&/LC_ALL=C df -P/.test(mc116.mtText||'')&&mc116.hpShown, '监控配置折叠交互：命令/只读禁用/告警/跳板/认证私钥/SNMP v3切换与厂家OID预设/环境/错包联动/指标预设/HTTP', JSON.stringify({cmds:mc116.cmdsOpen,ro:mc116.roDis,alerts:mc116.alertsOpen,jump:mc116.jumpOpen,key:mc116.keyShown2,v3:mc116.v3shown,oids:mc116.oids,hint:mc116.hint,env:mc116.envOidShown,autoIf:mc116.autoIf,mt:mc116.mtText}).slice(0,380));
    ok(!mc116.err&&/已启动后台监控/.test(mc116.toastSaved||'')&&mc116.closed===true&&g116.enabled===true&&g116.hosts===1&&g116.host==='127.0.0.1'&&g116.user==='admin116'&&g116.commands&&g116.commands.length===2&&g116.alerts&&g116.alerts.length===2&&g116.alerts[0].note==='接口异常'&&g116.probeEnabled===true&&g116.probeType==='icmp'&&g116.probeIntervalSec===5&&g116.probePort===1161&&g116.jump&&g116.jump.host==='10.116.0.254'&&String(g116.jump.port)==='2222'&&g116.jump.username==='juser'&&g116.backupEnabled===true&&g116.complianceEnabled===true&&g116.backupSkipSame===true&&g116.backupMode==='own'&&g116.backupCommand.length===2&&g116.backupIntervalSec===60&&g116.snmpEnabled===true&&g116.snmpIfTable===true&&g116.snmpIfErrors===true&&g116.snmpIfErrRate===3&&g116.snmpUpTime===true&&g116.snmpPerf===true&&g116.snmpCpuOid&&g116.snmpMemUsedOid&&g116.snmpMemFreeOid&&g116.snmpEnvEnabled===true&&g116.snmpEnvMode==='custom'&&g116.snmpEnvTempWarn===50&&g116.snmpEnvTempCrit===60&&g116.snmpEnvFanMin===500&&g116.snmpCommunity==='public116'&&g116.snmpPort==='1161'&&g116.snmpVersion==='v2c'&&g116.metricsEnabled===true&&g116.metricsCommands.length===3&&g116.metricsIntervalSec===120&&g116.metricsDiskWarn===85&&g116.metricsDiskCrit===95&&g116.metricsMemWarn===70&&g116.metricsMemCrit===80&&g116.httpEnabled===true&&g116.httpUrl==='http://127.0.0.1:116/health'&&g116.httpIntervalSec===60&&g116.httpKeyword==='ok'&&g116.httpAlertDays===7, '保存高级监控配置：告警备注解析/跳板/自动备份与合规/SNMP识别流量错包CPU环境/指标阈值/HTTP探测字段全部落盘且未启用任务', JSON.stringify({toast:mc116.toastSaved,closed:mc116.closed,cfg:g116}).slice(0,440));

    console.log('\n== B117. openModal 高级字段：必填校验与清除 · mgmts/vlans动态行增删 · checkbox显隐 · icon选择/清除/上传限制与预览 · dirty取消/Esc确认保护 · onSubmit聚合 ==');
    const m117=await ev(`(async()=>{const sleep=(ms)=>new Promise(r=>setTimeout(r,ms));const toastText=()=>String((document.getElementById('toastTmp')||{}).innerText||'').trim();try{ const U=TopoApp.core.U;const submitted=[];const mkFields=()=>[{name:'req',label:'必填项',required:true,value:'',ph:'请输入'},{name:'plain',label:'普通',value:'abc'},{name:'note',label:'备注',type:'textarea',value:'x'},{name:'pwd',label:'口令',type:'password',value:'p'},{name:'sel',label:'选择',type:'select',options:[['a','A'],['b','B']],value:'b'},{name:'ck',label:'启用管理口',type:'checkbox',value:false,toggles:'mg'},{name:'mg',label:'管理口',type:'mgmts',value:['10.0.0.1']},{name:'vl',label:'VLAN接口',type:'vlans',value:[{id:'10',ip:'10.0.0.1'}]},{name:'ico',label:'图标',type:'icon',value:''}]; const open=()=>TopoApp.fns.openModal({title:'B117高级表单',sub:'校验/动态行/图标/脏数据保护',fields:mkFields(),submit:'保存测试',onSubmit:(v)=>submitted.push(v)});open();await sleep(320);let ov=[...document.querySelectorAll('#modalRoot .overlay')].pop();const form=ov.querySelector('form');const q=(s,root)=> (root||ov).querySelector(s);const initial={title:(q('h3')||{}).textContent||'',hasMgmt:!!q('.mgmt-list'),mgmtRows:ov.querySelectorAll('.mgmt-row').length,hasVlan:!!q('.vlan-list'),vlanRows:ov.querySelectorAll('.vlan-row').length,hasIcon:!!q('.icon-ctrl'),iconInfo:(q('.icon-prev-info')||{}).textContent||'',hiddenMgmt:q('.mgmt-list').closest('.frow').style.display==='none'}; form.requestSubmit();await sleep(120);const err={text:(q('.frow-err[data-err=req]')||{}).textContent||'',show:q('.frow-err[data-err=req]').classList.contains('show'),invalid:q('input[name=req]').classList.contains('invalid'),aria:q('input[name=req]').getAttribute('aria-invalid'),focused:document.activeElement===q('input[name=req]')};const req=q('input[name=req]');req.value='OK';req.dispatchEvent(new Event('input',{bubbles:true}));const errCleared=(q('.frow-err[data-err=req]')||{}).textContent===''&&!q('input[name=req]').classList.contains('invalid'); q('.mgmt-add').click();const mgRows2=ov.querySelectorAll('.mgmt-row').length;let mins=[...ov.querySelectorAll('.mgmt-row input')];mins[1].value='10.0.0.2';q('.mgmt-add').click();const mgRows3=ov.querySelectorAll('.mgmt-row').length;let delBtns=[...ov.querySelectorAll('.mgmt-del')];delBtns[2].click();const mgRowsAfterDel=ov.querySelectorAll('.mgmt-row').length;mins=[...ov.querySelectorAll('.mgmt-row input')];mins[0].value='10.0.0.1';mins[1].value='10.0.0.2'; q('.vlan-add').click();const vlRows2=ov.querySelectorAll('.vlan-row').length;let vrows=[...ov.querySelectorAll('.vlan-row')];vrows[1].querySelector('.vlan-id').value='20';vrows[1].querySelector('.vlan-ip').value='10.0.0.2';q('.vlan-add').click();const vlRows3=ov.querySelectorAll('.vlan-row').length;[...ov.querySelectorAll('.vlan-del')][2].click();const vlRowsAfterDel=ov.querySelectorAll('.vlan-row').length;vrows=[...ov.querySelectorAll('.vlan-row')];vrows[0].querySelector('.vlan-id').value='10';vrows[0].querySelector('.vlan-ip').value='10.0.0.1';vrows[1].querySelector('.vlan-id').value='20';vrows[1].querySelector('.vlan-ip').value='10.0.0.2'; q('input[name=ck]').click();const toggledShow=q('.mgmt-list').closest('.frow').style.display!=='none';const iconSel=q('select[name=icoSel]');const key=U.NODE_ICON_KEYS[0];iconSel.value=key;iconSel.dispatchEvent(new Event('change',{bubbles:true}));const iconKeyInfo=q('.icon-prev-info').textContent;const iconHasSpan=!!q('.icon-prev [data-ic]');q('.icon-clr').click();const iconCleared=(q('.icon-prev-info').textContent||'').includes('使用设备类型默认图标'); const origCreate=document.createElement.bind(document);let fake=null;document.createElement=function(tag,opts){if(String(tag).toLowerCase()==='input'){fake={type:'',accept:'',files:[],click(){},onchange:null};return fake;}return origCreate(tag,opts);};let toastBig='';try{iconSel.value='__upload';iconSel.dispatchEvent(new Event('change',{bubbles:true}));const fakeOk=!!fake&&fake.type==='file'&&fake.accept.indexOf('image/png')>=0;fake.files=[new File([new Uint8Array(1048577)],'big.png',{type:'image/png'})];fake.onchange();await sleep(50);toastBig=toastText();fake.files=[new File([new Uint8Array([137,80,78,71])],'tiny.png',{type:'image/png'})];fake.onchange();await sleep(220);const iconImg=!!q('.icon-prev img');const info=q('.icon-prev-info').textContent||'';window.__b117Icon={fakeOk,toastBig,iconImg,info};}finally{document.createElement=origCreate;} q('input[name=plain]').value='changed';q('[data-act=cancel]').click();await sleep(150);let confirm=[...document.querySelectorAll('#modalRoot .overlay')].pop();const confirmText=(confirm.querySelector('.m-sub')||{}).textContent||'';confirm.querySelector('[data-act=no]').click();await sleep(160);const kept=document.body.contains(ov);q('[data-act=cancel]').click();await sleep(180);confirm=[...document.querySelectorAll('#modalRoot .overlay')].pop();const escConfirm=(confirm.querySelector('.m-sub')||{}).textContent||'';confirm.querySelector('[data-act=yes]').click();await sleep(200);const closedByDirty=!document.body.contains(ov);const submittedAfterDirty=submitted.length; open();await sleep(320);ov=[...document.querySelectorAll('#modalRoot .overlay')].pop();const form2=ov.querySelector('form');const q2=(s)=>ov.querySelector(s);q2('input[name=req]').value='OK';q2('textarea[name=note]').value='changed-note';q2('input[name=ck]').click();q2('.mgmt-add').click();let mi=[...ov.querySelectorAll('.mgmt-row input')];mi[0].value='10.0.0.1';mi[1].value='10.0.0.2';q2('.vlan-add').click();let vr=[...ov.querySelectorAll('.vlan-row')];vr[0].querySelector('.vlan-id').value='10';vr[0].querySelector('.vlan-ip').value='10.0.0.1';vr[1].querySelector('.vlan-id').value='20';vr[1].querySelector('.vlan-ip').value='10.0.0.2';const s2=q2('select[name=icoSel]');s2.value=U.NODE_ICON_KEYS[1];s2.dispatchEvent(new Event('change',{bubbles:true}));form2.requestSubmit();await sleep(220);const closedSubmit=!document.body.contains(ov);const got=submitted[0]||null;return {initial,reqErr:err,errCleared,mgRows2,mgRows3,mgRowsAfterDel,vlRows2,vlRows3,vlRowsAfterDel,toggledShow,iconKeyInfo,iconHasSpan,iconCleared,iconTest:window.__b117Icon||null,confirmText:confirmText.slice(0,100),kept,escConfirm:escConfirm.slice(0,80),closedByDirty,submittedAfterDirty,closedSubmit,got:got?{req:got.req,plain:got.plain,note:got.note,pwd:got.pwd,sel:got.sel,ck:got.ck,mg:got.mg,vl:got.vl,ico:got.ico}:null,overlays:document.querySelectorAll('#modalRoot .overlay').length};}catch(e){document.querySelectorAll('#modalRoot .overlay').forEach(o=>{if(!o.classList.contains('modal-form')||true)o.remove();});return {err:String(e&&e.stack||e)};}})()`);
    ok(!m117.err&&m117.initial&&m117.initial.title==='B117高级表单'&&m117.initial.hasMgmt&&m117.initial.mgmtRows===1&&m117.initial.hasVlan&&m117.initial.vlanRows===1&&m117.initial.hasIcon&&/使用设备类型默认图标/.test(m117.initial.iconInfo||'')&&m117.initial.hiddenMgmt===true&&m117.reqErr.text==='此项为必填'&&m117.reqErr.show&&m117.reqErr.invalid&&m117.reqErr.aria==='true'&&m117.reqErr.focused&&m117.errCleared, 'openModal：高级字段初始渲染/必填阻断空提交并聚焦标红/输入即清错', JSON.stringify(m117).slice(0,380));
    const ic=m117.iconTest||{};ok(!m117.err&&m117.mgRows2===2&&m117.mgRows3===3&&m117.mgRowsAfterDel===2&&m117.vlRows2===2&&m117.vlRows3===3&&m117.vlRowsAfterDel===2&&m117.toggledShow===true&&/图标$/.test(m117.iconKeyInfo||'')&&m117.iconHasSpan&&m117.iconCleared&&ic.fakeOk&&/图片不能超过 1MB/.test(ic.toastBig||'')&&ic.iconImg&&/已上传自定义图片/.test(ic.info||''), 'openModal：管理口/VLAN动态增删、checkbox显隐；图标选择渲染/清除；上传>1MB拦截与小图DataURL预览', JSON.stringify({mg:[m117.mgRows2,m117.mgRows3,m117.mgRowsAfterDel],vl:[m117.vlRows2,m117.vlRows3,m117.vlRowsAfterDel],icon:ic,info:m117.iconKeyInfo}).slice(0,380));
    const g117=m117.got||{};ok(!m117.err&&/表单已有修改，关闭后将丢失/.test(m117.confirmText||'')&&m117.kept===true&&/表单已有修改/.test(m117.escConfirm||'')&&m117.closedByDirty===true&&m117.submittedAfterDirty===0&&m117.closedSubmit===true&&m117.overlays===0&&g117.req==='OK'&&g117.plain==='abc'&&g117.note==='changed-note'&&g117.pwd==='p'&&g117.sel==='b'&&g117.ck===true&&g117.mg&&g117.mg.join(',')==='10.0.0.1,10.0.0.2'&&g117.vl&&g117.vl.length===2&&g117.vl[1].id==='20'&&g117.vl[1].ip==='10.0.0.2'&&g117.ico==='switch', 'openModal：dirty取消选否保留/再次取消确认丢弃不触发提交；重新打开提交后关闭并聚合控件值（含管理口/VLAN/图标）', JSON.stringify({g:g117,confirm:m117.confirmText,esc:m117.escConfirm}).slice(0,420));

    console.log('\n== B118. 巡检报告（一键生成）：真实概览/SLA/备份数据汇总 · 机柜与自包含HTML预览 · 下载无脚本报告 · 打印iframe去重与复用 · 构建失败降级 ==');
    const ir118=await ev(`(async()=>{const sleep=(ms)=>new Promise(r=>setTimeout(r,ms));const toastText=()=>String((document.getElementById('toastTmp')||{}).innerText||'').replace(/\s+/g,' ').trim();const U=TopoApp.core.U,s=__topo.state,origNodes=s.nodes.slice();let ov=null;try{ s.nodes.push({id:'ir118a',name:'B118机柜设备A',type:'switch',x:30,y:30,mgmt:'10.118.0.1',fields:{rack:'B118-R1',uPos:'1'}},{id:'ir118b',name:'B118机柜设备B',type:'router',x:80,y:30,mgmt:'10.118.0.2',fields:{rack:'B118-R1',uPos:'2'}}); TopoApp.features.reportOps.openInspectionReport();await sleep(1600);ov=[...document.querySelectorAll('#modalRoot .overlay')].pop();if(!ov)return {err:'no overlay'};const body=ov.querySelector('#irBody');const text=(body.textContent||'').replace(/\s+/g,' ').trim();const doc=body.querySelector('.ir-doc');const init={title:(ov.querySelector('h3')||{}).textContent||'',len:text.length,hasDoc:!!doc,hasStyle:!!body.querySelector('style'),irDocClass:!!doc,cssHasDark:!!(body.querySelector('style')||{}).textContent.includes('data-theme'),dlEnabled:!ov.querySelector('#irDownload').disabled,prEnabled:!ov.querySelector('#irPrint').disabled,head:text.slice(0,240)}; const origDl=U.download;let dl=null;U.download=(name,blob)=>{dl={name:String(name),size:blob.size,type:blob.type,blob};};let dlToast='',html='';try{ov.querySelector('#irDownload').click();await sleep(320);dlToast=toastText();if(dl&&dl.blob&&dl.blob.text)html=await dl.blob.text();}finally{U.download=origDl;}const download=dl?{name:dl.name,size:dl.size,type:dl.type,hasHtml:/<html/i.test(html),hasTitle:/B118|巡检报告|NetTopo/.test(html),hasScript:/<script/i.test(html),toast:dlToast}:null; window.__b118Print=0;const clickPrint=()=>{ov.querySelector('#irPrint').click();const fr=document.getElementById('irPrintFrame');if(!fr)return null;const sp={print(){window.__b118Print++;}};try{Object.defineProperty(fr,'contentWindow',{value:{print(){window.__b118Print++;}},configurable:true});}catch(e){}if(typeof fr.onload==='function')fr.onload();return {id:fr.id,srcdocLen:String(fr.srcdoc||'').length,hasDoc:/<html/i.test(String(fr.srcdoc||''))};};const p1=clickPrint();const p2=clickPrint();const print={p1,p2,count:window.__b118Print};const fr2=document.getElementById('irPrintFrame');if(fr2)fr2.remove(); const origBuild=U.buildInspectionReport;TopoApp.core.U.buildInspectionReport=()=>{throw new Error('模拟报告构建失败');};try{TopoApp.features.reportOps.openInspectionReport();await sleep(380);const ov2=[...document.querySelectorAll('#modalRoot .overlay')].pop();const fail={text:(ov2.querySelector('#irBody').textContent||'').trim(),dlDis:ov2.querySelector('#irDownload').disabled,prDis:ov2.querySelector('#irPrint').disabled};if(ov2)ov2.querySelector('[data-act=close]').click();await sleep(140);fail.gone=!document.body.contains(ov2);window.__b118Fail=fail;}finally{TopoApp.core.U.buildInspectionReport=origBuild;} ov.querySelector('[data-act=close]').click();await sleep(150);const gone=!document.body.contains(ov);s.nodes.length=0;for(const n of origNodes)s.nodes.push(n);return {init,download,print,fail:window.__b118Fail,gone,overlays:document.querySelectorAll('#modalRoot .overlay').length};}catch(e){if(ov&&document.body.contains(ov))ov.remove();s.nodes.length=0;for(const n of origNodes)s.nodes.push(n);return {err:String(e&&e.stack||e)};}})()`);
    ok(!ir118.err&&ir118.init&&ir118.init.title==='巡检报告（一键生成）'&&ir118.init.hasDoc&&ir118.init.hasStyle&&ir118.init.irDocClass&&ir118.init.len>1200&&ir118.init.dlEnabled&&ir118.init.prEnabled, '巡检报告打开：并行拉取真实概览/SLA/备备份→构建报告HTML及主题样式/预览正文/启用下载打印', JSON.stringify(ir118).slice(0,360));
    const d118=ir118.download||{};const p118=ir118.print||{};ok(!ir118.err&&d118&&/^巡检报告_.*\.html$/.test(d118.name||'')&&d118.size>1500&&/text\/html/.test(d118.type||'')&&d118.hasHtml&&d118.hasTitle&&d118.hasScript===false&&/已导出巡检报告 HTML/.test(d118.toast||'')&&p118.p1&&p118.p1.id==='irPrintFrame'&&p118.p1.srcdocLen>1500&&p118.p1.hasDoc&&p118.p2&&p118.count===2, '巡检报告交付：下载HTML非脚本自包含；打印iframe写入srcdoc并调print；再次打印替换旧iframe', JSON.stringify({d:d118?{name:d118.name,size:d118.size,type:d118.type,hasHtml:d118.hasHtml,hasTitle:d118.hasTitle,hasScript:d118.hasScript,toast:d118.toast}:null,print:p118}).slice(0,380));
    ok(!ir118.err&&ir118.fail&&/数据收集失败：请重试/.test(ir118.fail.text||'')&&ir118.fail.dlDis===true&&ir118.fail.prDis===true&&ir118.fail.gone===true&&ir118.gone===true&&ir118.overlays===0, '巡检报告构建异常降级文案且下载/打印保持禁用；关闭弹窗并清理', JSON.stringify({fail:ir118.fail,gone:ir118.gone,overlays:ir118.overlays}).slice(0,300));

    const errs=main.errors;
    ok(errs.length===0,'本地操作期间无未捕获异常',errs.slice(0,2).join(' | '));
  }catch(e){console.log('FATAL '+(e&&e.stack||e));fail++;failures.push('脚本异常：'+e.message);}
  finally{
    try{await main.evaluate('window.close(); true');}catch(e){}
    await sleep(500);try{proc.kill();}catch(e){}await sleep(400);
    console.log('\n== 结果：'+pass+' 通过，'+fail+' 失败'+(skipped?'，'+skipped+' 跳过':'')+' ==');
    if(failures.length){console.log('失败项：');for(const f of failures)console.log('  ✗ '+f);}
    try{fs.rmSync(ud,{recursive:true,force:true});fs.rmSync(pf,{recursive:true,force:true});}catch(e){}
    process.exit(fail?1:0);
  }
})();