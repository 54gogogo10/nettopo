// @ts-check
/* ============================================================
 * NetTopo app-monitor-evidence.js —— 告警自动取证（只读命令）
 * 阶段 4 从原 app-monitor-core.js 保留：配置/单设备弹窗已拆到 app-monitor-config.js。
 * ============================================================ */
(function () {
'use strict';
const { U, $, state, lsGet } = TopoApp.core;
// 仍留在 app.js 的公共函数：晚绑定，调用时再解析（见 app-core.js 的 late 代理）
const { toast, confirmBox, openModal, refreshPanel, pushAlertTopology,
        aggregateMonitorState, aggregateMonitorText, deviceIdFromMonitorKey,
        alertLevelName, alertLevelRank, linkSegsHtml, linkStateText, linkStatusOf,
        linkTaskOf, linkTasks, syncLinkStatus, openConfigBackups, openMonitorLogs,
        allSheetNodes, bindCredPicker, credOptionsHtml, credPickerHtml, trustedFpOf,
        rememberTrustedFp, monitorCredOf, loadCreds, currentComplianceRules,
        openAiAnalysis, getCredCache } = TopoApp.late;
const { linkViewRefreshers, LINK_MODE_CN } = TopoApp.features.alerting;
const { monitorBridge } = TopoApp.features.monitorCfg;
/* ================= 告警自动取证（渲染层执行只读命令，主进程落盘） =================
 * 主进程在告警事件入账后发 monitor:evidence-request；这里按设备监控凭据执行只读命令集（U.EVIDENCE_PRESETS），
 * 结果交给 topoEvidence.save 落盘。限制：同设备 10 分钟一次、全局每小时 6 次；可在取证中心关闭。 */
const EVIDENCE_LS_KEY = 'nettopo.autoEvidence';
function autoEvidenceEnabled() { return lsGet(EVIDENCE_LS_KEY, '1') !== '0'; }
function setAutoEvidence(on) { try { localStorage.setItem(EVIDENCE_LS_KEY, on ? '1' : '0'); } catch (e) { /* ignore */ } }
const evidenceRuntime = { lastByDevice: new Map(), times: [] };
async function autoCollectEvidence(req) {
  if (!req || !req.deviceId || !req.eventTs) return;
  if (!autoEvidenceEnabled()) return;
  if (!(window.topoShell && window.topoShell.runOneShot) || !(window.topoEvidence && window.topoEvidence.save)) return;
  const now = Date.now();
  const last = evidenceRuntime.lastByDevice.get(req.deviceId) || 0;
  if (now - last < 10 * 60 * 1000) return;
  evidenceRuntime.times = evidenceRuntime.times.filter(t => now - t < 3600000);
  if (evidenceRuntime.times.length >= 6) return;   // 告警风暴时全局封顶，避免对设备反复登录
  const node = state.nodes.find(n => n.id === req.deviceId);
  if (!node) return;
  const cred = monitorCredOf(node.id);
  if (!cred || !cred.host) return;
  const vendor = U.EVIDENCE_PRESETS[node.vendor] ? node.vendor : 'auto';
  const cmds = U.EVIDENCE_PRESETS[vendor];
  const guard = U.checkInspectCommands(cmds);
  if (!guard.ok) return;
  evidenceRuntime.lastByDevice.set(req.deviceId, now);
  evidenceRuntime.times.push(now);
  const proto = cred.protocol === 'telnet' ? 'telnet' : 'ssh';
  const port = cred.port ? Number(cred.port) : (proto === 'telnet' ? 23 : 22);
  const p = { host: cred.host, protocol: proto, port, username: cred.username, password: cred.password, commands: cmds, expectFp: trustedFpOf(cred.host, port) };
  if (cred.authMode === 'key') { p.privateKey = cred.privateKey || ''; p.keyPassphrase = cred.keyPass || ''; } // monitorCfg 存 keyPass，runOneShot 要 keyPassphrase
  const t0 = now;
  let r = null;
  try { r = await window.topoShell.runOneShot(p); }
  catch (e) { r = { ok: false, error: String((e && e.message) || e), outputs: [] }; }
  if (r && r.fingerprint && r.fingerprint.fp) rememberTrustedFp(r.fingerprint.host || cred.host, r.fingerprint.port || port, r.fingerprint.fp);
  const outputs = (r && Array.isArray(r.outputs) ? r.outputs : []).map(o => ({ cmd: o.cmd, text: U.stripAnsi(o.text).trim() })).filter(o => o.text);
  const real = outputs.length;
  if (!real) outputs.push({ cmd: '（连接 / 采集）', text: (r && r.error) ? ('取证失败：' + r.error) : '设备未返回可识别的输出' });
  let saved = null;
  try {
    saved = await window.topoEvidence.save({
      eventTs: req.eventTs, eventType: req.eventType, eventDetail: req.detail,
      deviceId: req.deviceId, name: req.name || node.name, host: cred.host, vendor,
      ok: !!(r && r.ok) && real > 0, error: (r && r.error) || '', ms: Date.now() - t0, commands: outputs
    });
  } catch (e) { saved = null; }
  if (saved && saved.ok) toast('已自动取证：' + (req.name || node.name) + '（' + real + ' 条输出）');
}

// 已抽出到 js/app-proto.js（阶段 2）：批量巡检 / 纳管向导 / 自动发现 / 三层邻居 / IPAM


TopoApp.features.monitorEvidence = { autoEvidenceEnabled, setAutoEvidence, autoCollectEvidence };
Object.assign(TopoApp.fns, TopoApp.features.monitorEvidence);
})();
