// @ts-check
/* ============================================================
 * NetTopo app-alerting-deps.js —— 告警依赖抑制推拓扑、设备级监控状态聚合
 * 阶段 2 从 app.js 抽出；依赖 app-core.js 的共享状态与晚绑定桥。
 * ============================================================ */
(function () {
'use strict';
const { U, $, state } = TopoApp.core;
// 仍留在 app.js 的公共函数：晚绑定，调用时再解析（见 app-core.js 的 late 代理）
const { monitorKey, normalizeMonitorHosts, monitorBridge, confirmBox, trustedFpOf, toast } = TopoApp.late;

/* ================= 告警依赖抑制：向主进程推送拓扑邻接表 =================
 * 主进程按「设备间连线 + 哪些设备装了在线探测」判定上游失联，从而归并下游的离线通知。
 * 邻接表键与监控任务一致（deviceId@host）；拓扑/监控配置变化时重推（800ms 防抖 + 内容去重）。
 * ranks 为「上游度」（设备类型序）：只在同一轮齐掉、失败时刻分不出先后时用于裁决根因。 */
const ALERT_RANK = { cloud: 4, firewall: 3, router: 3, switch: 2, other: 1, server: 1, pc: 0 };
function alertRankOf(node) {
  const k = String((node && node.type) || '');
  return Object.prototype.hasOwnProperty.call(ALERT_RANK, k) ? ALERT_RANK[k] : 1;
}
let alertTopoPushed = '';
let alertTopoTimer = null;
function alertTopologySnapshot() {
  const keysOf = new Map();   // nodeId -> [监控任务 key…]
  for (const n of state.nodes) {
    const cfg = state.monitorCfg[n.id];
    if (!cfg || cfg.enabled === false) continue;
    const hosts = normalizeMonitorHosts(cfg);
    if (!hosts.length) continue;
    keysOf.set(n.id, hosts.map(r => monitorKey(n.id, r.host)));
  }
  const names = {}, ranks = {};
  for (const n of state.nodes) {
    const ks = keysOf.get(n.id);
    if (!ks) continue;
    for (const k of ks) { names[k] = String(n.name || ''); ranks[k] = alertRankOf(n); }
  }
  const edges = [];
  for (const l of (state.links || [])) {
    const a = keysOf.get(l.a), b = keysOf.get(l.b);
    if (!a || !b) continue;
    for (const ka of a) for (const kb of b) edges.push([ka, kb]);
  }
  return { edges, names, ranks };
}
function pushAlertTopology() {
  const bridge = window.topoMonitor;
  if (!bridge || !bridge.setTopology) return;
  try {
    const snap = alertTopologySnapshot();
    const json = JSON.stringify(snap);
    if (json === alertTopoPushed) return;      // 内容没变不重复过桥（拓扑不变时不产生 IPC 流量）
    alertTopoPushed = json;
    const r = bridge.setTopology(snap);
    if (r && typeof r.catch === 'function') r.catch(() => { alertTopoPushed = ''; });
  } catch (e) { alertTopoPushed = ''; }
}
/** 防抖推送：画布刷新（refreshPanel）频繁调用，这里合并成一次 */
function scheduleAlertTopology() {
  if (alertTopoTimer) return;
  alertTopoTimer = setTimeout(() => { alertTopoTimer = null; pushAlertTopology(); }, 800);
}

/** 从 hostKey 解析设备 id */
function deviceIdFromMonitorKey(key) {
  const i = String(key || '').lastIndexOf('@');
  return i > 0 ? key.slice(0, i) : String(key || '');
}

/** 聚合同一设备多个管理口的监控状态：任一错误→error；否则任一重连/连接中→对应态；全部监控中→monitoring */
function aggregateMonitorState(perHost) {
  const states = Object.values(perHost || {});
  if (!states.length) return null;
  if (states.some(s => s && s.alert)) return 'alert';
  if (states.some(s => s && s.probeOk === false)) return 'offline';
  if (states.some(s => s && s.state === 'error')) return 'error';
  if (states.some(s => s && s.state === 'reconnecting')) return 'reconnecting';
  if (states.some(s => s && s.state === 'connecting')) return 'connecting';
  if (states.every(s => s && s.state === 'monitoring')) return 'monitoring';
  return 'connecting';
}
/** 聚合文本：各管理口状态摘要 */
function aggregateMonitorText(perHost) {
  const arr = Object.entries(perHost || {});
  if (!arr.length) return '';
  return arr.map(([h, s]) => {
    let t = h + '：' + (s ? (s.text || s.state) : '未启动');
    if (s && s.alert) t += '【告警:' + s.alert + '】';
    else if (s && s.probeOk === false) t += '【探测离线】';
    if (s && s.backup && s.backup.error) t += '【备份失败】';
    else if (s && s.backup && s.backup.name) t += '【备份:' + (s.backup.first ? '首次' : (s.backup.changed ? '有变化' : '一致')) + '】';
    return t;
  }).join('；');
}

/** 命令字段统一为数组（兼容旧版单字符串配置） */


TopoApp.features.alertDeps = { alertRankOf, alertTopologySnapshot, pushAlertTopology, scheduleAlertTopology, deviceIdFromMonitorKey, aggregateMonitorState, aggregateMonitorText };
Object.assign(TopoApp.fns, TopoApp.features.alertDeps);
})();
