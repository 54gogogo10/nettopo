// @ts-check
/* ============================================================
 * NetTopo app-proto-neighbors.js —— 三层邻居（BGP/OSPF）采集、协议视图与持续监控
 * 阶段 4 从 app-proto.js 拆出；依赖 app-core.js 的共享状态与晚绑定桥。
 * ============================================================ */
(function () {
'use strict';
const { U, $, state, Layout } = TopoApp.core;
// 仍留在 app.js 的公共函数：晚绑定，调用时再解析（见 app-core.js 的 late 代理）
const { toast, bindCredPicker, bindCredPool, centerOn, credOptionsHtml, credPickerHtml, credPoolHtml,
        deployTargetsOf, hydrateCredPickers, monitorCredOf, normalizeMonitorHosts, openConfigDeploy,
        pushUndo, refreshAll, refreshPanel, rememberTrustedFp, saveGraph, select, trustedFpOf,
        getCredCache } = TopoApp.late;

/* ================= 三层邻居（BGP / OSPF）与协议视图 =================
 * 并发登录设备执行只读命令（display bgp peer / display ospf peer / show ip bgp summary /
 * show ip ospf neighbor），解析邻接关系与状态，匹配到拓扑后在画布上叠加徽标（连线中点）+ 高亮；
 * 同时产出异常清单：状态非 Full/Established（邻居异常）、拓扑外邻居、规划外邻接。
 * 解析与匹配都在 util.js 的纯函数里（U.parseProtoNeighbors / U.buildProtoTopology，单测覆盖）。 */

/** 一轮三层邻居采集（手动面板与持续监控共用）：chosen 为 deployTargetsOf 勾选项，
 *  protos ['ospf','bgp']、vendor 厂家命令集、fbPatch 备用凭据（{credId} 或手填）。
 *  stopFn 可选提前停止；onDone 每台回调（进度展示）。返回 {obs, errs}。 */
async function protoRunCollect(chosen, protos, vendor, fbPatch, stopFn, onDone) {
  // 一条会话内跑完所选协议的命令（去重关分页命令；runOneShot 上限 16 条）
  const cmds = [];
  for (const p of protos) for (const c of (U.PROTO_PRESETS[p][vendor] || U.PROTO_PRESETS[p].auto)) if (cmds.indexOf(c) < 0) cmds.push(c);
  const obs = [];
  const errs = [];
  const CONC = 2;
  for (let i = 0; i < chosen.length; i += CONC) {
    if (stopFn && stopFn()) break;
    await Promise.all(chosen.slice(i, i + CONC).map(async (c) => {
      const host = c.cred ? c.cred.host : c.host;
      if (!host) return;
      const proto2 = c.cred ? c.cred.protocol : c.protocol;
      const port = c.cred && c.cred.port ? c.cred.port : (proto2 === 'telnet' ? 23 : 22);
      try {
        const p = {
          host, commands: cmds.slice(0, 16), waitMs: 800, cmdTimeoutMs: 8000
        };
        if (c.cred) {
          p.protocol = proto2; p.port = port;
          p.username = c.cred.username; p.password = c.cred.password;
          p.privateKey = c.cred.authMode === 'key' ? c.cred.privateKey : '';
          p.keyPassphrase = c.cred.keyPass || '';
        } else if (fbPatch) {
          Object.assign(p, fbPatch);
        } else return;
        p.expectFp = trustedFpOf(host, p.port || port);
        const r = await window.topoShell.runOneShot(p);
        if (r.fingerprint && r.fingerprint.fp) rememberTrustedFp(r.fingerprint.host || host, r.fingerprint.port || port, r.fingerprint.fp);
        for (const p of protos) {
          let best = null;
          for (const o of (r.outputs || [])) {
            const parsed = U.parseProtoNeighbors(o && o.text, p);
            if (parsed.ok && parsed.entries.length && (!best || parsed.entries.length > best.entries.length)) best = parsed;
          }
          if (best) obs.push({ devId: c.node.id, devName: String(c.node.name || c.node.id), protocol: p, entries: best.entries, host });
          else if (!r.ok) errs.push(c.node.name + '：' + (r.error || '连接失败'));
        }
      } catch (e) { errs.push(c.node.name + '：' + String((e && e.message) || e)); }
      if (onDone) onDone();
    }));
  }
  return { obs, errs };
}

/* ---- 协议邻居持续监控运行时（面板关闭后由主窗口定时器继续；托盘常驻时后台不中断） ---- */
const PROTO_WATCH_KEY = 'nettopo.protoWatch';
const protoWatch = { timer: null, running: false, st: null, cfg: null, lastAt: 0, lastSummary: '', lastErrs: 0 };
/** 面板刷新回调（面板打开时注册，关闭时注销） */
const protoWatchRefreshers = new Set();
function protoWatchLoad() {
  try { protoWatch.cfg = U.normalizeProtoWatch(JSON.parse(localStorage.getItem(PROTO_WATCH_KEY) || 'null')); }
  catch (e) { protoWatch.cfg = U.normalizeProtoWatch(null); }
  return protoWatch.cfg;
}
function protoWatchSave(cfg) {
  protoWatch.cfg = U.normalizeProtoWatch(cfg);
  try { localStorage.setItem(PROTO_WATCH_KEY, JSON.stringify(protoWatch.cfg)); } catch (e) { /* ignore */ }
  return protoWatch.cfg;
}
/** 持续监控的目标设备（按存的 deviceId 映射回当前拓扑，设备被删的自然消失） */
function protoWatchChosen() {
  const ids = new Set(protoWatch.cfg.deviceIds);
  return deployTargetsOf().filter(c => ids.has(c.node.id));
}
function protoWatchSchedule(delayMin) {
  clearTimeout(protoWatch.timer);
  protoWatch.timer = null;
  if (!protoWatch.cfg || !protoWatch.cfg.enabled) return;
  const min = delayMin != null ? delayMin : protoWatch.cfg.intervalMin;
  protoWatch.timer = setTimeout(protoWatchTick, Math.max(0.25, min) * 60000);
}
/** 启动/重启持续监控（配置变更后调用）；浏览器版（无 runOneShot）不启动 */
function protoWatchStart(firstDelayMin) {
  clearTimeout(protoWatch.timer);
  protoWatch.timer = null;
  if (!protoWatch.cfg) protoWatchLoad();
  if (!protoWatch.cfg.enabled) return;
  if (!(window.topoShell && window.topoShell.runOneShot)) { protoWatch.cfg.enabled = false; protoWatchSave(protoWatch.cfg); return; }
  protoWatchSchedule(firstDelayMin != null ? firstDelayMin : protoWatch.cfg.intervalMin);
}
function protoWatchStop() {
  if (protoWatch.cfg) { protoWatch.cfg.enabled = false; protoWatchSave(protoWatch.cfg); }
  clearTimeout(protoWatch.timer);
  protoWatch.timer = null;
  protoWatch.st = null; // 停止即复位去抖状态：重启后重新建立基线（首轮不告警）
}
async function protoWatchTick() {
  protoWatch.timer = null;
  if (!protoWatch.cfg || !protoWatch.cfg.enabled) return;
  if (protoWatch.running) { protoWatchSchedule(1); return; }
  const chosen = protoWatchChosen();
  if (!chosen.length) { protoWatchSchedule(); return; }
  protoWatch.running = true;
  try {
    const protos = protoWatch.cfg.protoMode === 'both' ? ['ospf', 'bgp'] : [protoWatch.cfg.protoMode];
    const fbPatch = protoWatch.cfg.credId ? { credId: protoWatch.cfg.credId } : null;
    const r = await protoRunCollect(chosen, protos, protoWatch.cfg.vendor, fbPatch, null, null);
    const topo = U.buildProtoTopology(state.nodes, state.links, r.obs);
    topo.hosts = r.obs.reduce((m, o) => { m[o.devId] = o.host || m[o.devId] || ''; return m; }, {});
    // 只对状态类异常做告警判定：unmatched/unplanned 是规划口径问题（面板与 CSV 里仍可见），不该每轮响
    const bad = topo.anomalies.filter(a => a.kind === 'state');
    protoWatch.st = U.protoWatchStep(protoWatch.st, bad.length > 0);
    protoWatch.lastAt = Date.now();
    protoWatch.lastErrs = r.errs.length;
    protoWatch.lastSummary = '邻接 ' + topo.stats.sessions + ' 条（正常 ' + topo.stats.ok + ' / 异常 ' + topo.stats.bad + '）'
      + (r.errs.length ? ' · 采集失败 ' + r.errs.length + ' 台' : '');
    if (protoWatch.st.edge === 'alert' && window.topoProto && window.topoProto.record) {
      try {
        await window.topoProto.record({
          items: bad.map(a => ({ deviceId: a.devId, device: a.devName, host: topo.hosts[a.devId] || '', detail: a.detail }))
        });
      } catch (e) { /* 记录失败不阻断下一轮 */ }
    } else if (protoWatch.st.edge === 'clear' && window.topoProto && window.topoProto.record) {
      try {
        await window.topoProto.record({
          items: [{ deviceId: '', device: '持续监控', host: '', detail: '三层邻居状态类异常已全部恢复（连续 2 轮采集无异常）' }],
          clear: true
        });
      } catch (e) { /* ignore */ }
    }
    for (const fn of protoWatchRefreshers) { try { fn(); } catch (e) { /* ignore */ } }
  } finally {
    protoWatch.running = false;
    if (protoWatch.cfg && protoWatch.cfg.enabled) protoWatchSchedule();
  }
}

function openProtoNeighbors() {
  if (!(window.topoShell && window.topoShell.runOneShot)) { toast('三层邻居采集需要桌面版（Electron）环境'); return; }
  const cands = deployTargetsOf();
  if (!cands.length) { toast('当前没有配置管理地址的设备：先为设备填写管理地址'); return; }
  const root = $('#modalRoot');
  const ov = document.createElement('div');
  ov.className = 'overlay';
  ov.innerHTML = `
    <div class="modal" role="dialog" style="width:1060px;height:86vh;display:flex;flex-direction:column">
      <h3>三层邻居与协议视图（BGP / OSPF）</h3>
      <div class="m-sub">并发登录设备执行<b>只读</b>命令读取三层邻居（华为 <code>display ospf peer brief</code> / <code>display bgp peer</code>、思科 <code>show ip ospf neighbor</code> / <code>show ip bgp summary</code>），把邻接关系匹配到拓扑后在画布连线上叠加徽标并高亮。异常清单包含：<b>邻居未建立/未达 Full</b>、<b>拓扑外邻居</b>（认不出是哪台设备）、<b>规划外邻接</b>（两台设备有邻接但拓扑里没有这条链路）。凭据优先取各设备监控配置，可填备用账号。</div>
      <div class="frow" style="display:flex;gap:8px;align-items:flex-end;flex-wrap:wrap">
        <div class="frow" style="margin:0"><label>协议</label>
          <select id="pnProto"><option value="both">OSPF + BGP</option><option value="ospf">仅 OSPF</option><option value="bgp">仅 BGP</option></select>
        </div>
        <div class="frow" style="margin:0"><label>厂家命令集</label>
          <select id="pnVendor"><option value="auto">自动尝试</option><option value="huawei">华为 VRP</option><option value="h3c">H3C Comware</option><option value="cisco">思科 IOS</option><option value="ruijie">锐捷</option></select>
        </div>
        ${credPickerHtml('pn', getCredCache() || [])}
        <label style="display:flex;align-items:center;gap:4px;margin:0"><input id="pnAll" type="checkbox" checked/>全选设备</label>
        <span id="pnHint" class="m-sub" style="margin:0;flex:1">采集范围：</span>
      </div>
      <div id="pnDevs" style="max-height:104px;overflow:auto;border:1px solid var(--border);border-radius:8px;padding:6px 10px;font-size:12.5px;display:flex;flex-wrap:wrap;gap:4px 14px"></div>
      <div class="frow" style="display:flex;gap:8px;align-items:center;flex-wrap:wrap;margin:6px 0 0;padding:6px 10px;border:1px dashed var(--border);border-radius:8px">
        <b style="font-size:12.5px">持续监控</b>
        <label style="display:flex;align-items:center;gap:4px;font-size:12.5px" title="按间隔自动轮询上面勾选的设备：状态类异常（邻居未建立/未达 Full）连续 2 轮才告警、连续 2 轮正常才恢复（记入事件时间线并弹通知）；面板关闭后继续，随本机保存恢复">间隔
          <input id="pwInt" type="number" min="1" max="1440" style="width:58px" value="5"/> 分钟</label>
        <button type="button" class="tb" id="pwGo">开启持续监控（按当前勾选）</button>
        <button type="button" class="tb" id="pwStop" hidden>停止持续监控</button>
        <span id="pwState" class="m-sub" style="margin:0;flex:1"></span>
      </div>
      <div id="pnProg" class="m-sub" style="margin:6px 0 2px;min-height:18px">待开始。</div>
      <div id="pnRes" style="flex:1;overflow:auto;border-top:1px solid var(--border);padding-top:6px;min-height:140px"><div class="bk-empty">点「开始采集」后，邻接关系与异常清单汇总在这里。</div></div>
      <div class="m-actions">
        <input id="pnFilter" type="text" placeholder="筛选：设备 / 邻居 / 状态 / 接口…" style="flex:1"/>
        <button type="button" class="tb" id="pnCsv" disabled>导出 CSV</button>
        <button type="button" class="tb" id="pnClearView" disabled>清除协议视图</button>
        <button type="button" class="tb" id="pnView" disabled>高亮协议视图</button>
        <button type="button" class="tb" id="pnRecord" disabled>异常记入事件时间线</button>
        <button type="button" class="tb" id="pnStop" disabled>停止</button>
        <button type="button" class="tb primary" id="pnGo">开始采集</button>
        <button type="button" class="tb" data-act="close">关闭</button>
      </div>
    </div>`;
  root.appendChild(ov);
  ov.tabIndex = -1; ov.focus();
  let busy = false; // 兼容旧引用：真正的运行标志是下方 running（守卫口径同拓扑发现）
  const close = () => { if (busy || running) { toast('采集进行中：请先点「停止」'); return; } protoWatchRefreshers.delete(refreshPw); ov.remove(); };
  ov.addEventListener('pointerdown', (e) => { if (e.target === ov) close(); });
  ov.addEventListener('keydown', (e) => { if (e.key === 'Escape') { e.stopPropagation(); close(); } });
  ov.querySelector('[data-act=close]').onclick = close;

  // 持续监控：按当前勾选设备/协议/厂家/凭据开启定时轮询（面板关闭后继续，随本机保存恢复）
  const pwGo = ov.querySelector('#pwGo'), pwStopBtn = ov.querySelector('#pwStop'), pwStateEl = ov.querySelector('#pwState'), pwIntEl = ov.querySelector('#pwInt');
  protoWatchLoad();
  pwIntEl.value = String(protoWatch.cfg.intervalMin);
  function refreshPw() {
    const cfg = protoWatch.cfg || U.normalizeProtoWatch(null);
    pwGo.hidden = !!cfg.enabled;
    pwStopBtn.hidden = !cfg.enabled;
    if (!cfg.enabled) { pwStateEl.textContent = '未开启'; return; }
    const alive = protoWatchChosen().length;
    pwStateEl.textContent = '运行中：' + alive + ' 台设备 · ' + (cfg.protoMode === 'both' ? 'OSPF+BGP' : cfg.protoMode.toUpperCase())
      + ' · 每 ' + cfg.intervalMin + ' 分钟'
      + (protoWatch.lastAt ? ' · 最近一轮：' + protoWatch.lastSummary + '（' + new Date(protoWatch.lastAt).toLocaleTimeString() + '）' : ' · 等待首轮采集')
      + (protoWatch.st && protoWatch.st.alerting ? ' · 【告警中】' : '');
  }
  protoWatchRefreshers.add(refreshPw);
  refreshPw();
  pwGo.onclick = () => {
    const chosen = [...devsEl.querySelectorAll('input[type=checkbox]')].filter(cb => cb.checked).map(cb => cands[+cb.dataset.idx]).filter(Boolean);
    if (!chosen.length) { toast('持续监控需要先勾选至少一台设备'); return; }
    const credId = (pnCred.patch() && pnCred.patch().credId) || '';
    protoWatchSave({
      enabled: true,
      intervalMin: Math.max(1, Math.min(1440, parseInt(pwIntEl.value, 10) || 5)),
      protoMode: protoEl.value,
      vendor: vEl.value,
      deviceIds: chosen.map(c => c.node.id),
      credId: credId
    });
    protoWatch.st = null;
    protoWatchStart(0.05); // 约 3 秒后首轮（建立基线，首轮不告警）
    refreshPw();
    toast('已开启三层邻居持续监控：' + chosen.length + ' 台设备，每 ' + protoWatch.cfg.intervalMin + ' 分钟一轮（面板关闭后继续）');
  };
  pwStopBtn.onclick = () => { protoWatchStop(); refreshPw(); toast('已停止三层邻居持续监控'); };

  const devsEl = ov.querySelector('#pnDevs'), protoEl = ov.querySelector('#pnProto'), vEl = ov.querySelector('#pnVendor');
  const allEl = ov.querySelector('#pnAll');
  const pnCred = bindCredPicker(ov, 'pn');
  hydrateCredPickers(ov);
  const progEl = ov.querySelector('#pnProg'), resEl = ov.querySelector('#pnRes'), filterEl = ov.querySelector('#pnFilter');
  const goBtn = ov.querySelector('#pnGo'), stopBtn = ov.querySelector('#pnStop'), csvBtn = ov.querySelector('#pnCsv');
  const viewBtn = ov.querySelector('#pnView'), clearViewBtn = ov.querySelector('#pnClearView'), recBtn = ov.querySelector('#pnRecord');
  devsEl.innerHTML = cands.map((c, i) => {
    const mark = c.cred ? '<span style="color:var(--ok,#22c55e)" title="使用监控配置里保存的凭据">●</span>' : '<span style="color:#f59e0b" title="无保存凭据，将使用备用账号">●</span>';
    return `<label style="display:flex;align-items:center;gap:4px"><input type="checkbox" data-idx="${i}" checked/> ${mark} ${U.escHtml(c.node.name)}<span style="opacity:.6">（${U.escHtml(c.host)}）</span></label>`;
  }).join('');
  allEl.onchange = () => devsEl.querySelectorAll('input[type=checkbox]').forEach(cb => { cb.checked = allEl.checked; });
  let proto = null, running = false, stopFlag = false;

  const renderProto = () => {
    if (!proto) return;
    const st = proto.stats;
    const chip = (label, n, color) => `<span style="display:inline-block;margin-right:12px;color:${color || 'inherit'}"><b>${label}</b> ${n}</span>`;
    const head = '<div style="margin:0 0 6px">' + chip('邻接会话', st.sessions)
      + chip('状态正常', st.ok, 'var(--ok,#22c55e)') + chip('状态异常', st.bad, st.bad ? 'var(--danger)' : 'inherit')
      + chip('覆盖连线', st.onLinks) + chip('拓扑外邻居', st.unmatched, st.unmatched ? '#f59e0b' : 'inherit')
      + chip('规划外邻接', st.unplanned, st.unplanned ? '#f59e0b' : 'inherit') + '</div>';
    const kw = (filterEl.value || '').trim().toLowerCase();
    const keep = (s) => !kw || String(s).toLowerCase().includes(kw);
    const adjRows = proto.adj.filter(a => keep([a.devName, a.peer, a.peerId, a.state, a.ifn, a.peerDevName, a.protocol].join(' '))).map(a => '<tr>'
      + '<td>' + (a.protocol === 'bgp' ? 'BGP' : 'OSPF') + '</td>'
      + '<td>' + U.escHtml(a.devName) + '</td>'
      + '<td><code>' + U.escHtml(a.peer || a.peerId || '—') + '</code></td>'
      + '<td>' + U.escHtml(a.as ? 'AS' + a.as : '—') + '</td>'
      + '<td>' + (a.stateOk ? '<span style="color:var(--ok,#22c55e)">' + U.escHtml(a.state || '?') + '</span>' : '<b style="color:var(--danger)">' + U.escHtml(a.state || '未知') + '</b>') + '</td>'
      + '<td><code style="font-size:11.5px">' + U.escHtml(a.ifn || '—') + '</code></td>'
      + '<td>' + U.escHtml(a.peerDevName || '（未匹配）') + (a.matchedBy ? '<span style="opacity:.55"> · ' + U.escHtml({ ip: '地址', id: 'Router ID', iface: '接口' }[a.matchedBy] || a.matchedBy) + '</span>' : '') + '</td>'
      + '<td>' + (a.linkId ? '<span style="color:var(--ok,#22c55e)">✓ 已标记</span>' : '<span style="opacity:.6">—</span>') + '</td></tr>').join('');
    const anomRows = proto.anomalies.filter(a => keep([a.devName, a.peer, a.detail].join(' '))).map(a => '<tr>'
      + '<td>' + ({ state: '<b style="color:var(--danger)">邻居异常</b>', unmatched: '<b style="color:#f59e0b">拓扑外邻居</b>', unplanned: '<b style="color:#f59e0b">规划外邻接</b>' }[a.kind] || a.kind) + '</td>'
      + '<td>' + U.escHtml(a.devName) + '</td><td><code>' + U.escHtml(a.peer || '—') + '</code></td>'
      + '<td>' + (a.protocol === 'bgp' ? 'BGP' : 'OSPF') + '</td><td style="font-size:12px">' + U.escHtml(a.detail) + '</td></tr>').join('');
    resEl.innerHTML = head
      + '<table class="nb-table" id="pnAdjTable"><tr><th>协议</th><th>本端设备</th><th>邻居</th><th>AS</th><th>状态</th><th>接口</th><th>匹配到</th><th>画布</th></tr>' + adjRows + '</table>'
      + '<b style="font-size:12.5px;display:block;margin-top:8px">异常清单（' + proto.anomalies.length + '）</b>'
      + (proto.anomalies.length
        ? '<table class="nb-table" id="pnAnomTable"><tr><th style="width:92px">类型</th><th>本端设备</th><th>邻居</th><th>协议</th><th>说明</th></tr>' + anomRows + '</table>'
        : '<div class="bk-empty">没有异常：所有已采集的邻接都建立且都能匹配到拓扑链路。</div>');
    csvBtn.disabled = !proto.adj.length;
    viewBtn.disabled = !proto.linkIds.length;
    clearViewBtn.disabled = !proto.linkIds.length;
    recBtn.disabled = !proto.anomalies.length;
  };
  filterEl.addEventListener('input', renderProto);

  goBtn.onclick = async () => {
    const chosen = [...devsEl.querySelectorAll('input[type=checkbox]')].filter(cb => cb.checked).map(cb => cands[+cb.dataset.idx]).filter(Boolean);
    if (!chosen.length) { toast('请勾选至少一台设备'); return; }
    const mode = protoEl.value;
    const protos = mode === 'both' ? ['ospf', 'bgp'] : [mode];
    const vendor = vEl.value;
    const fbPatch = pnCred.any() ? pnCred.patch() : null;
    running = true; stopFlag = false;
    goBtn.disabled = true; stopBtn.disabled = false; csvBtn.disabled = true; viewBtn.disabled = true; clearViewBtn.disabled = true; recBtn.disabled = true;
    proto = null;
    let done = 0;
    resEl.innerHTML = '<div class="bk-empty">采集中：' + chosen.length + ' 台设备（并发 2）…</div>';
    const r = await protoRunCollect(chosen, protos, vendor, fbPatch, () => stopFlag, () => {
      done++;
      progEl.textContent = '采集进度 ' + done + ' / ' + chosen.length + ' 台…';
    });
    const obs = r.obs, errs = r.errs;
    proto = U.buildProtoTopology(state.nodes, state.links, obs);
    proto.hosts = obs.reduce((m, o) => { m[o.devId] = o.host || m[o.devId] || ''; return m; }, {});
    running = false; stopFlag = false;
    goBtn.disabled = false; stopBtn.disabled = true;
    const st = proto.stats;
    progEl.innerHTML = '采集完成：' + obs.length + ' 组协议输出 · 邻接 ' + st.sessions + ' 条（正常 ' + st.ok + ' / 异常 ' + st.bad + '）· 覆盖连线 ' + st.onLinks + ' 条'
      + (st.unmatched ? ' · <b style="color:#f59e0b">拓扑外邻居 ' + st.unmatched + '</b>' : '')
      + (st.unplanned ? ' · <b style="color:#f59e0b">规划外邻接 ' + st.unplanned + '</b>' : '')
      + (errs.length ? ' · <span style="color:var(--danger)">失败 ' + errs.length + ' 台（' + U.escHtml(errs.slice(0, 3).join('；')) + '）</span>' : '');
    renderProto();
    if (st.onLinks) { window.__protoView.set(proto); toast('已按协议视图高亮 ' + st.onLinks + ' 条连线（徽标显示邻接状态）'); }
  };
  stopBtn.onclick = () => { stopFlag = true; toast('已请求停止'); };
  viewBtn.onclick = () => { if (proto) { window.__protoView.set(proto); toast('已高亮 ' + proto.linkIds.length + ' 条连线'); } };
  clearViewBtn.onclick = () => { window.__protoView.clear(); toast('已清除协议视图叠加'); };
  recBtn.onclick = async () => {
    if (!proto) { toast('还没有采集结果'); return; }
    if (!(window.topoProto && window.topoProto.record)) { toast('记入事件时间线需要桌面版（Electron）环境'); return; }
    const items = proto.anomalies.map(a => ({
      deviceId: a.devId, device: a.devName, host: (proto.hosts && proto.hosts[a.devId]) || '', detail: a.detail
    }));
    if (!items.length) { toast('没有异常可记录'); return; }
    try {
      const r = await window.topoProto.record({ items });
      toast(r && r.ok ? ('已记入事件时间线 ' + r.recorded + ' 条（监控 ▾ 监控中心 → 事件时间线）') : ('记录失败：' + ((r && r.error) || '未知')));
    } catch (e) { toast('记录失败：' + String((e && e.message) || e)); }
  };
  csvBtn.onclick = () => {
    if (!proto) { toast('还没有采集结果'); return; }
    const rows = [['类型', '协议', '本端设备', '邻居', 'Router ID', 'AS', '状态', '接口', '匹配到设备', '匹配依据', '画布连线', '说明']];
    for (const a of proto.adj) {
      rows.push(['邻接', a.protocol === 'bgp' ? 'BGP' : 'OSPF', a.devName, a.peer, a.peerId, a.as, a.state, a.ifn, a.peerDevName, a.matchedBy, a.linkId, a.stateOk ? '正常' : '异常']);
    }
    for (const a of proto.anomalies) rows.push(['异常', a.protocol === 'bgp' ? 'BGP' : 'OSPF', a.devName, a.peer, '', '', a.kind, '', '', '', '', a.detail]);
    U.download('三层邻居_' + U.fmtDate() + '.csv', new Blob([U.buildCSV(rows)], { type: 'text/csv;charset=utf-8' }));
    toast('已导出 CSV（邻接 ' + proto.adj.length + ' 条 / 异常 ' + proto.anomalies.length + ' 条）');
  };
  setTimeout(() => { if (document.body.contains(ov)) goBtn.focus(); }, 200);
}

TopoApp.features.protoNeighbors = { protoRunCollect, protoWatchLoad, protoWatchSave, protoWatchChosen, protoWatchSchedule, protoWatchStart, protoWatchStop, protoWatchTick, openProtoNeighbors };
Object.assign(TopoApp.fns, TopoApp.features.protoNeighbors);
})();
