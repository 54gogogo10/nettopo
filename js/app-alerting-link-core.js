// @ts-check
/* ============================================================
 * NetTopo app-alerting-link-core.js —— 链路监测任务与状态、画布叠加
 * 阶段 2 从 app.js 抽出；依赖 app-core.js 的共享状态与晚绑定桥。
 * ============================================================ */
(function () {
'use strict';
const { U, $, state } = TopoApp.core;
// 仍留在 app.js 的公共函数：晚绑定，调用时再解析（见 app-core.js 的 late 代理）
const { monitorKey, normalizeMonitorHosts, monitorBridge, confirmBox, trustedFpOf, toast } = TopoApp.late;

/* ================= 端到端链路连通性监测（监控 ▾ 采集与告警 ▸ 链路连通性监测…） =================
 * 拓扑 → 任务（逐段与目标地址）由 js/link-path.js 的公用逻辑算好，下发主进程后按间隔探测
 * （本机 ICMP/TCP，或从段起点设备执行 ping），结果经 link:result / link:state 回推，
 * 逐段明细与状态翻转事件都在面板与监控中心「链路」页签里呈现。
 * 持久化只存「拓扑与策略」：探测凭据要么是统一凭据库的 credId，要么在**发送前**从该设备的
 * 监控配置现取——明文只经 IPC 进主进程内存，不落 localStorage（与监控任务同一条安全口径）。 */
const LP = globalThis.TopoLinkPath || null;
const LINK_TASKS_KEY = 'nettopo.linkTasks';
const LINK_OVERLAY_KEY = 'nettopo.linkOverlay';
const LINK_STATE_CN = { up: '连通', down: '中断', unknown: '未知' };
const LINK_MODE_CN = { local: '本机', device: '设备侧' };
/** 视图刷新回调（面板与监控中心「链路」页签各自注册，探测结果到达时统一刷新） */
const linkViewRefreshers = new Set();

function linkBridge(silent) {
  if (window.topoLink && window.topoLink.start) return window.topoLink;
  if (!silent) toast('链路连通性监测需要桌面版（Electron）环境');
  return null;
}
function linkTasks() { if (!Array.isArray(state.linkTasks)) state.linkTasks = []; return state.linkTasks; }
function linkTaskOf(key) { return linkTasks().find(t => t && t.id === key) || null; }
function linkStatusOf(key) { return (state.linkStatus && state.linkStatus[key]) || null; }
/** 链路任务 → 可持久化形态（剥离凭据：只留 credId / 跟随监控配置的标记） */
function stripLinkTask(t) {
  if (!t || !t.id) return null;
  return {
    id: String(t.id), kind: t.kind === 'path' ? 'path' : 'link', name: String(t.name || ''),
    enabled: t.enabled !== false, mode: t.mode === 'device' ? 'device' : 'local',
    protocol: t.protocol === 'tcp' ? 'tcp' : 'icmp', port: parseInt(t.port, 10) || 80,
    intervalSec: parseInt(t.intervalSec, 10) || 60, timeoutMs: parseInt(t.timeoutMs, 10) || 3000,
    vendor: String(t.vendor || 'generic'), failThreshold: parseInt(t.failThreshold, 10) || 2,
    okThreshold: parseInt(t.okThreshold, 10) || 1, baselineFirst: t.baselineFirst !== false,
    credMode: t.credMode === 'cred' ? 'cred' : 'monitor', credId: String(t.credId || ''),
    linkIds: (Array.isArray(t.linkIds) ? t.linkIds : []).map(String).slice(0, 24),
    nodeIds: (Array.isArray(t.nodeIds) ? t.nodeIds : []).map(String).slice(0, 13),
    segments: (Array.isArray(t.segments) ? t.segments : []).slice(0, 12).map(s => ({
      index: s.index, linkId: String(s.linkId || ''), aId: String(s.aId || ''), bId: String(s.bId || ''),
      aName: String(s.aName || ''), bName: String(s.bName || ''), target: String(s.target || ''),
      targetKind: s.targetKind === 'mgmt' ? 'mgmt' : 'ifip', aIf: String(s.aIf || ''), bIf: String(s.bIf || ''),
      from: { deviceId: String((s.from && s.from.deviceId) || ''), name: String((s.from && s.from.name) || ''), host: String((s.from && s.from.host) || '') }
    }))
  };
}
function saveLinkTasks() {
  try { localStorage.setItem(LINK_TASKS_KEY, JSON.stringify(linkTasks().map(stripLinkTask).filter(Boolean))); } catch (e) { /* 存储超限忽略 */ }
}
function loadLinkTasks() {
  try {
    const raw = localStorage.getItem(LINK_TASKS_KEY);
    const arr = raw ? JSON.parse(raw) : [];
    return Array.isArray(arr) ? arr.map(stripLinkTask).filter(Boolean) : [];
  } catch (e) { return []; }
}
/** 发送给主进程的载荷：补上探测凭据（设备模式）。凭据只在这一次 IPC 里出现，不写 state、不落盘 */
function linkPayloadOf(t) {
  const out = stripLinkTask(t);
  if (!out || out.mode !== 'device') return out;
  for (const s of out.segments) {
    const f = s.from;
    if (out.credMode === 'cred' && out.credId) { f.credId = out.credId; continue; }
    // 跟随该设备「设备监控」配置的凭据：优先匹配同一个管理地址，其次该设备的第一行
    const rows = normalizeMonitorHosts(state.monitorCfg[f.deviceId]);
    const row = rows.find(r => String(r.host) === String(f.host)) || rows[0];
    if (!row) continue;                       // 无凭据：主进程会以「缺少管理地址」如实拒绝启动
    f.host = f.host || String(row.host || '');
    // 该管理口的监控配置走凭据库档案：渲染层没有明文可取，直接转交 credId 由主进程补齐
    if (row.credId) { f.credId = row.credId; continue; }
    f.port = row.port || ''; f.protocol = row.protocol || 'ssh';
    f.username = row.username || ''; f.password = row.password || '';
    f.privateKey = row.privateKey || ''; f.keyPassphrase = row.keyPass || '';
    f.expectFp = f.expectFp || trustedFpOf(f.host, row.port);
  }
  return out;
}
/** 配置签名：内容变了才重启任务（主进程不比对配置，重下发即生效） */
function linkTaskSignature(t) {
  const c = stripLinkTask(t);
  if (!c) return '';
  return JSON.stringify(c);
}
function nextLinkTaskId(prefix) {
  const used = new Set(linkTasks().map(t => t.id));
  for (let i = 1; i < 9999; i++) { const id = (prefix || 'lk') + i; if (!used.has(id)) return id; }
  return (prefix || 'lk') + Date.now();
}
/** 链路状态叠加开关（默认开）：连线按监测结论着色 */
function linkOverlayOn() { try { return localStorage.getItem(LINK_OVERLAY_KEY) !== '0'; } catch (e) { return true; } }
/** 取最坏状态：中断 > 未知 > 连通（一条连线被多个任务覆盖时以最差者告警） */
function worstLinkState(a, b) {
  const rank = { '': 0, up: 1, unknown: 2, down: 3 };
  return (rank[b] || 0) > (rank[a] || 0) ? b : a;
}
/** 把监测结论画到连线上（结果按间隔高频到达，渲染层内部做状态比较，未变不重绘） */
function syncLinkMonOverlay() {
  const renderer = TopoApp.core.renderer;
  const map = new Map();
  if (linkOverlayOn()) {
    for (const t of linkTasks()) {
      const st = linkStatusOf(t.id);
      if (!st || !st.baselined || !st.state) continue;
      for (const lid of (t.linkIds || [])) map.set(lid, worstLinkState(map.get(lid), st.state));
    }
  }
  renderer.setLinkStates(map);
}
/** 侧栏设备的链路监测标记（方形小点，与圆形「监控」标记区分）：有中断标红，全部连通标绿 */
function linkBadgeHtml(nodeId) {
  let total = 0, down = 0;
  for (const t of linkTasks()) {
    if (!t.enabled) continue;
    const hit = (t.nodeIds || []).indexOf(nodeId) >= 0
      || (t.segments || []).some(s => s.aId === nodeId || s.bId === nodeId || (s.from && s.from.deviceId === nodeId));
    if (!hit) continue;
    total++;
    const st = linkStatusOf(t.id);
    if (st && st.state === 'down') down++;
  }
  if (!total) return '';
  return down
    ? '<span class="lk-badge down" title="端到端链路监测：' + down + '/' + total + ' 条中断（监控 ▾ 采集与告警 ▸ 链路连通性监测…）"></span>'
    : '<span class="lk-badge ok" title="端到端链路监测：' + total + ' 条全部连通"></span>';
}
/** 拉取主进程运行态并刷新画布着色 / 面板 / 监控中心 */
async function syncLinkStatus() {
  const bridge = linkBridge(true);
  if (!bridge || !bridge.status) return;
  try {
    const r = await bridge.status();
    const items = (r && r.ok && Array.isArray(r.items)) ? r.items : [];
    const map = {};
    for (const it of items) map[it.key] = it;
    state.linkStatus = map;
  } catch (e) { /* 拉取失败保留上次状态 */ }
  syncLinkMonOverlay();
  for (const fn of linkViewRefreshers) { try { fn(); } catch (e) { /* 单个视图刷新失败不影响其余 */ } }
}
/** 与主进程运行态对齐：停掉多余任务、启动缺失或配置已变的任务（与 reconcileMonitors 同口径的置脏重跑） */
async function reconcileLinkMon() {
  const bridge = linkBridge(true);
  if (!bridge) return;
  if (reconcileLinkMon._busy) { reconcileLinkMon._dirty = true; return; }
  reconcileLinkMon._busy = true;
  try {
    let items = [];
    try { const r = await bridge.status(); items = (r && r.ok && Array.isArray(r.items)) ? r.items : []; } catch (e) { /* 视为无运行任务 */ }
    const running = new Map(items.map(i => [i.key, i]));
    const sent = (state.linkSentSig && typeof state.linkSentSig === 'object') ? state.linkSentSig : (state.linkSentSig = {});
    const desired = new Map();
    for (const t of linkTasks()) if (t.enabled) desired.set(t.id, t);
    for (const key of running.keys()) {
      if (!desired.has(key)) { try { await bridge.stop(key); } catch (e) { /* ignore */ } delete sent[key]; }
    }
    for (const [key, t] of desired) {
      const sig = linkTaskSignature(t);
      if (running.has(key) && sent[key] === sig) continue;   // 在跑且配置没变：不动它
      if (running.has(key)) { try { await bridge.stop(key); } catch (e) { /* ignore */ } }
      const res = await bridge.start(linkPayloadOf(t));
      if (res && res.ok) sent[key] = sig;
      else { delete sent[key]; toast('链路监测「' + t.name + '」启动失败：' + ((res && res.error) || '未知错误')); }
    }
    await syncLinkStatus();
  } catch (e) {
    // 桥断/主进程异常：如实提示，不再以 unhandled rejection 形式漏出（置脏重跑语义由 finally 保留）
    toast('链路监测与后台对齐失败：' + String((e && e.message) || e), 'error');
  } finally {
    reconcileLinkMon._busy = false;
    if (reconcileLinkMon._dirty) { reconcileLinkMon._dirty = false; reconcileLinkMon(); }
  }
}
/** 任务增删改的统一出口：落盘 + 与主进程对齐 */
function commitLinkTasks(msg) {
  saveLinkTasks();
  reconcileLinkMon();
  for (const fn of linkViewRefreshers) { try { fn(); } catch (e) { /* ignore */ } }
  if (msg) toast(msg);
}
function removeLinkTask(key) {
  const arr = linkTasks();
  const i = arr.findIndex(t => t.id === key);
  if (i < 0) return;
  arr.splice(i, 1);
  if (state.linkStatus) delete state.linkStatus[key];
  const bridge = linkBridge(true);
  if (bridge && bridge.stop) { try { bridge.stop(key); } catch (e) { /* ignore */ } }
  if (state.linkSentSig) delete state.linkSentSig[key];
  commitLinkTasks('已删除链路监测任务');
}
/** 为当前图纸的全部连线生成监测任务（已有任务覆盖的连线跳过；无可用地址的连线如实计数） */
function addLinkTasksForAllLinks() {
  if (!LP) { toast('链路监测逻辑未加载'); return; }
  if (!state.links.length) { toast('当前图纸没有连线'); return; }
  const covered = new Set();
  for (const t of linkTasks()) for (const lid of (t.linkIds || [])) covered.add(lid);
  const todo = state.links.filter(l => !covered.has(l.id));
  if (!todo.length) { toast('当前图纸的连线都已建立监测任务'); return; }
  const built = LP.buildLinkTasks({ nodes: state.nodes, links: todo });
  if (!built.tasks.length) {
    toast('没有可监测的连线：' + (built.skipped[0] ? built.skipped[0].reason : '缺少地址'));
    return;
  }
  for (const t of built.tasks) {
    t.id = nextLinkTaskId('lk');
    t.mode = 'local';
    linkTasks().push(stripLinkTask(t));
  }
  commitLinkTasks('已为 ' + built.tasks.length + ' 条连线建立监测'
    + (built.skipped.length ? '；' + built.skipped.length + ' 条跳过（' + built.skipped[0].reason + '）' : ''));
}
/** 段明细 HTML（面板与监控中心共用）：逐段给出目标地址与结论，断点高亮——「定位断在哪一段」的证据面 */
function linkSegsHtml(t, st) {
  const rows = (t.segments || []).map((s, i) => {
    const r = st && st.segments ? st.segments.find(x => x.index === i) : null;
    const cls = r ? (r.ok === true ? 'ok' : r.ok === false ? 'bad' : 'unk') : 'none';
    const txt = r ? (r.ok === true ? '通' : r.ok === false ? '不通' : '无法判定') : '未探测';
    const isBroken = !!(st && st.brokenAt === i);
    return '<div class="lm-seg' + (isBroken ? ' broken' : '') + '">'
      + '<span class="lm-seg-i">' + (i + 1) + '</span>'
      + '<span class="lm-seg-from">' + U.escHtml((s.from && s.from.name) || '') + '</span>'
      + '<span class="lm-seg-arrow">→</span>'
      + '<span class="lm-seg-t">' + U.escHtml(s.target) + (s.targetKind === 'mgmt' ? '（管理地址）' : '') + '</span>'
      + '<span class="lm-seg-v ' + cls + '">' + txt + (r && Number.isFinite(r.latencyMs) ? ' · ' + r.latencyMs + 'ms' : '') + '</span>'
      + (r && r.error ? '<span class="lm-seg-e">' + U.escHtml(r.error) + '</span>' : '')
      + '</div>';
  }).join('');
  return '<div class="lm-segs">' + (rows || '<div class="lm-empty">无探测段</div>') + '</div>';
}
/** 任务行的状态文案（面板与监控中心共用口径） */
function linkStateText(t, s) {
  if (t.enabled === false) return '未启用';
  if (!s || !s.baselined) return '等待首轮探测';
  if (s.state === 'down') {
    const seg = (s.brokenAt != null && s.segments && s.segments[s.brokenAt]) ? s.segments[s.brokenAt] : null;
    return '中断' + (seg ? '（第 ' + (s.brokenAt + 1) + ' 段 ' + U.escHtml((seg.fromName || '') + ' → ' + seg.target) + '）' : '');
  }
  return s.state === 'up' ? '连通' : '未知';
}


/** 让启用了监控的设备与主进程运行状态对齐：期望集合 = deviceId@host，停止多余任务、启动缺失任务 */

TopoApp.features.alertLinkCore = { linkBridge, linkTasks, linkTaskOf, linkStatusOf, stripLinkTask, saveLinkTasks, loadLinkTasks, linkPayloadOf, linkTaskSignature, nextLinkTaskId, linkOverlayOn, worstLinkState, syncLinkMonOverlay, linkBadgeHtml, syncLinkStatus, reconcileLinkMon, commitLinkTasks, removeLinkTask, addLinkTasksForAllLinks, linkSegsHtml, linkStateText, LP, LINK_TASKS_KEY, LINK_OVERLAY_KEY, LINK_STATE_CN, LINK_MODE_CN, linkViewRefreshers };
Object.assign(TopoApp.fns, TopoApp.features.alertLinkCore);
})();
