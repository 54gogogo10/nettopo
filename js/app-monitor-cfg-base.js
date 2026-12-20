// @ts-check
/* ============================================================
 * NetTopo app-monitor-cfg-base.js —— 监控配置核心（机密加解密、持久化、行归一化、应用/静默/协调/状态同步）
 * 阶段 4 从 app-monitor-config.js 拆出；依赖 app-core.js 的共享状态与晚绑定桥。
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

/* ================= 设备后台静默监控（Telnet / SSH 定时采集，桌面版） ================= */
const MON_CFG_KEY = 'nettopo.monitorCfg';
const SECRET_PREFIX = 'enc:';

/** 密码等机密字段经主进程 safeStorage（Windows DPAPI 等）加密后落盘；无桥/不可用时密码不持久化 */
function secureBridge() {
  return (window.topoSecure && window.topoSecure.encryptSecret && window.topoSecure.decryptSecret) ? window.topoSecure : null;
}
/** 监控配置中的机密字段（密码 / 私钥口令 / 私钥内容 / SNMP 凭据），落盘与工程快照统一走 enc: 密文。
 *  community（v2c 团体字）等同设备凭据：明文随 localStorage / .nettopo 工程分发会泄漏全网读社区串，
 *  与「口令密文落盘」口径一致后才补入；但旧版本工程以明文携带 community——恢复路径对它网开一面
 *  （保持原样、下次保存即加密），否则升级后打开旧工程会静默丢掉全部团体字 */
const MON_SECRET_FIELDS = ['password', 'keyPass', 'privateKey', 'snmpV3AuthPass', 'snmpV3PrivPass', 'community'];
const MON_SECRET_STRICT_DROP = ['password', 'keyPass', 'privateKey', 'snmpV3AuthPass', 'snmpV3PrivPass']; // 工程恢复时明文一律丢弃的字段

/** 单个机密值加密（无桥/失败返回空串） */
async function encryptSecretValue(sec, val) {
  if (!val) return '';
  if (sec) {
    try {
      const r = await sec.encryptSecret(val);
      return (r && r.ok && r.cipher) ? SECRET_PREFIX + r.cipher : '';
    } catch (e) { return ''; }
  }
  return ''; // 无加密能力（如浏览器版）：机密仅本次运行内存
}
/** 单个机密值解密（仅接受 enc: 密文；无桥/失败返回空串） */
async function decryptSecretValue(sec, val) {
  if (typeof val !== 'string' || val.indexOf(SECRET_PREFIX) !== 0) return '';
  if (sec) {
    try {
      const r = await sec.decryptSecret(val.slice(SECRET_PREFIX.length));
      return (r && r.ok) ? r.text : '';
    } catch (e) { return ''; }
  }
  return '';
}
/** 一行监控配置的全部机密（行字段 + 跳板密码）统一变换 */
async function transformHostSecrets(h, fn) {
  if (!h || typeof h !== 'object') return;
  for (const f of MON_SECRET_FIELDS) h[f] = await fn(h[f]);
  if (h.jump && typeof h.jump === 'object') h.jump.password = await fn(h.jump.password);
}

// 加密可能异步返回，过期的保存任务不能覆盖后续工程的配置。
let monitorSaveSeq = 0;
async function saveMonitorCfg() {
  const seq = ++monitorSaveSeq;
  try {
    const sec = secureBridge();
    const cfg = JSON.parse(JSON.stringify(state.monitorCfg)); // 深拷贝：不改写内存中的明文
    for (const k of Object.keys(cfg)) {
      const hosts = (cfg[k] && Array.isArray(cfg[k].hosts)) ? cfg[k].hosts : [];
      for (const h of hosts) {
        if (!h || typeof h !== 'object') continue;
        await transformHostSecrets(h, (v) => encryptSecretValue(sec, v));
      }
    }
    if (seq === monitorSaveSeq) localStorage.setItem(MON_CFG_KEY, JSON.stringify(cfg));
  } catch (e) { /* 存储超限忽略 */ }
}
async function loadMonitorCfg() {
  try {
    const raw = localStorage.getItem(MON_CFG_KEY);
    const obj = raw ? JSON.parse(raw) : {};
    if (!obj || typeof obj !== 'object') return {};
    const sec = secureBridge();
    for (const k of Object.keys(obj)) {
      const hosts = (obj[k] && Array.isArray(obj[k].hosts)) ? obj[k].hosts : [];
      for (const h of hosts) {
        if (!h || typeof h !== 'object') continue;
        // 仅解密 enc: 密文；旧版明文残留保持原样（下次保存时统一加密；本轮不落盘新明文）
        await transformHostSecrets(h, (v) => (typeof v === 'string' && v.indexOf(SECRET_PREFIX) === 0) ? decryptSecretValue(sec, v) : v);
      }
    }
    return obj;
  } catch (e) { return {}; }
}

/** 返回 topoMonitor 桥；缺失（浏览器版）时返回 null。silent=true 供后台对齐路径静默降级
 *  （reconcile/sync/stopForNode 在浏览器版每次刷新/导入/切页/删设备都会跑，弹提示会刷屏）；
 *  用户主动操作（打开监控配置/监控中心）保持提示。 */
function monitorBridge(silent) {
  if (window.topoMonitor && window.topoMonitor.start) return window.topoMonitor;
  if (!silent) toast('后台监控需要桌面版（Electron）环境');
  return null;
}

/** 侧栏监控状态标记 HTML（无状态返回空串） */
/** 监控任务 key：nodeId@host（同一设备多个管理口各一个任务） */
function monitorKey(nodeId, host) { return String(nodeId) + '@' + String(host); }
/** 监控任务配置指纹（FNV-1a）：配置改动后 reconcile 必须重启任务，
 *  否则修改命令/告警/周期只在下次手动停止或重连后才生效。 */
function monitorConfigSig(row, cfg) {
  const s = JSON.stringify([row, cfg.intervalSec, cfg.cmdDelayMs, cfg.readOnly]);
  let h = 2166136261;
  for (let i = 0; i < s.length; i++) { h ^= s.charCodeAt(i); h = Math.imul(h, 16777619); }
  return (h >>> 0).toString(16) + '-' + s.length;
}

// 已抽出到 js/app-alerting.js（阶段 2）：告警依赖抑制

function normCmds(v, def) {
  const arr = Array.isArray(v) ? v : String(v == null ? '' : v).split(/\r?\n/);
  const out = [];
  for (const c of arr) { const s = String(c == null ? '' : c).trim(); if (s) out.push(s); }
  return out.length ? out : (def || []);
}

/** CPU/内存换算方式 → 面板提示（与 js/monitor.js 的 cpuPctOf/memPctOf 同一套语义）：
 *  显式 mode 优先；未给时可从「是否填了空闲 OID」推断（与 monitor 的旧配置兼容口径一致） */
function snmpModeLabel(cpuMode, memMode, freeOid) {
  const cpuTxt = cpuMode === 'idle100' ? 'CPU：100−空闲占比' : 'CPU：直接百分比';
  const m = ['percent', 'usedfree', 'totalavail'].indexOf(memMode) >= 0 ? memMode : (freeOid ? 'usedfree' : 'percent');
  const memTxt = m === 'usedfree' ? '内存：已用/(已用+空闲)'
    : (m === 'totalavail' ? '内存：(总量−可用)/总量' : '内存：直接百分比');
  return cpuTxt + ' · ' + memTxt;
}

/** 管理地址行：host + 各自连接方式（协议/端口/用户名/密码）+ 各自执行命令 + 仅读取开关 */
function monitorRow(host, saved) {
  saved = saved || {};
  return {
    host: String(host == null ? '' : host).trim(),
    protocol: saved.protocol || 'ssh',
    port: saved.port != null ? String(saved.port) : '',
    username: saved.username || 'admin',
    password: saved.password || '',
    authMode: saved.authMode === 'key' ? 'key' : 'password',
    privateKey: typeof saved.privateKey === 'string' ? saved.privateKey : '',
    keyPass: typeof saved.keyPass === 'string' ? saved.keyPass : '',
    commands: Array.isArray(saved.commands) ? saved.commands.slice() : [],
    onConnect: normCmds(saved.onConnect, []),
    readOnly: !!saved.readOnly,
    probeEnabled: !!saved.probeEnabled,
    probeType: saved.probeType === 'icmp' ? 'icmp' : 'tcp',
    probeIntervalSec: saved.probeIntervalSec != null ? saved.probeIntervalSec : 30,
    probePort: saved.probePort != null ? saved.probePort : '',
    alerts: Array.isArray(saved.alerts) ? saved.alerts.slice() : [],
    backupEnabled: !!saved.backupEnabled,
    complianceEnabled: !!saved.complianceEnabled,
    snmpEnabled: !!saved.snmpEnabled,
    snmpCommunity: typeof saved.snmpCommunity === 'string' ? saved.snmpCommunity : 'public',
    snmpPort: saved.snmpPort != null ? String(saved.snmpPort) : '',
    snmpVersion: saved.snmpVersion === 'v3' ? 'v3' : 'v2c',
    snmpV3User: typeof saved.snmpV3User === 'string' ? saved.snmpV3User : '',
    snmpV3AuthProto: U.V3_AUTH_PROTOS.indexOf(saved.snmpV3AuthProto) >= 0 ? saved.snmpV3AuthProto : 'sha',
    snmpV3AuthPass: typeof saved.snmpV3AuthPass === 'string' ? saved.snmpV3AuthPass : '',
    snmpV3PrivProto: saved.snmpV3PrivProto === 'des' ? 'des' : 'aes',
    snmpV3PrivPass: typeof saved.snmpV3PrivPass === 'string' ? saved.snmpV3PrivPass : '',
    snmpIfTable: !!saved.snmpIfTable,
    snmpIfErrors: !!saved.snmpIfErrors,
    snmpIfErrRate: saved.snmpIfErrRate != null ? saved.snmpIfErrRate : 10,
    snmpUpTime: !!saved.snmpUpTime,
    snmpPerf: !!saved.snmpPerf,
    snmpCpuOid: typeof saved.snmpCpuOid === 'string' ? saved.snmpCpuOid : '',
    snmpMemUsedOid: typeof saved.snmpMemUsedOid === 'string' ? saved.snmpMemUsedOid : '',
    snmpMemFreeOid: typeof saved.snmpMemFreeOid === 'string' ? saved.snmpMemFreeOid : '',
    snmpCpuMode: saved.snmpCpuMode === 'idle100' ? 'idle100' : 'direct',
    snmpMemMode: ['percent', 'usedfree', 'totalavail'].indexOf(saved.snmpMemMode) >= 0 ? saved.snmpMemMode : '',
    snmpEnvEnabled: !!saved.snmpEnvEnabled,
    snmpEnvMode: saved.snmpEnvMode === 'custom' ? 'custom' : 'standard',
    snmpEnvOid: typeof saved.snmpEnvOid === 'string' ? saved.snmpEnvOid : '',
    snmpEnvTempWarn: saved.snmpEnvTempWarn != null ? saved.snmpEnvTempWarn : 55,
    snmpEnvTempCrit: saved.snmpEnvTempCrit != null ? saved.snmpEnvTempCrit : 65,
    snmpEnvFanMin: saved.snmpEnvFanMin != null ? saved.snmpEnvFanMin : 0,
    backupCommand: normCmds(saved.backupCommand, ['display current-configuration']),
    backupMode: saved.backupMode === 'own' ? 'own' : 'session',
    backupSkipSame: !!saved.backupSkipSame,
    backupIntervalSec: saved.backupIntervalSec != null ? saved.backupIntervalSec : 3600,
    backupWaitSec: saved.backupWaitSec != null ? saved.backupWaitSec : 1,
    metricsEnabled: !!saved.metricsEnabled,
    metricsCommands: Array.isArray(saved.metricsCommands) ? saved.metricsCommands.slice() : [],
    metricsIntervalSec: saved.metricsIntervalSec != null ? saved.metricsIntervalSec : 300,
    metricsDiskWarn: saved.metricsDiskWarn != null ? saved.metricsDiskWarn : 80,
    metricsDiskCrit: saved.metricsDiskCrit != null ? saved.metricsDiskCrit : 90,
    metricsMemWarn: saved.metricsMemWarn != null ? saved.metricsMemWarn : 80,
    metricsMemCrit: saved.metricsMemCrit != null ? saved.metricsMemCrit : 90,
    httpEnabled: !!saved.httpEnabled,
    httpUrl: typeof saved.httpUrl === 'string' ? saved.httpUrl : '',
    httpIntervalSec: saved.httpIntervalSec != null ? saved.httpIntervalSec : 300,
    httpAlertDays: saved.httpAlertDays != null ? saved.httpAlertDays : 14,
    httpKeyword: typeof saved.httpKeyword === 'string' ? saved.httpKeyword : '',
    jump: null
  };
}

/** 规范化 hosts：兼容字符串数组（用共享连接方式/命令补全）与旧单 host，统一为行对象数组 */
function normalizeMonitorHosts(cfg) {
  cfg = cfg || {};
  const fill = (h) => {
    if (typeof h === 'string') return monitorRow(h, cfg);
    if (h && typeof h === 'object' && String(h.host || '').trim()) {
      return {
        host: String(h.host).trim(),
        credId: typeof h.credId === 'string' ? h.credId.trim().slice(0, 128) : '',
        protocol: h.protocol || 'ssh',
        port: h.port != null ? String(h.port) : '',
        username: h.username || 'admin',
        password: h.password || '',
        authMode: h.authMode === 'key' ? 'key' : 'password',
        privateKey: typeof h.privateKey === 'string' ? h.privateKey.slice(0, 65536) : '',
        keyPass: typeof h.keyPass === 'string' ? h.keyPass.slice(0, 1024) : '',
        readOnly: !!h.readOnly,
        probeEnabled: !!h.probeEnabled,
        probeType: h.probeType === 'icmp' ? 'icmp' : 'tcp',
        probeIntervalSec: h.probeIntervalSec != null ? h.probeIntervalSec : 30,
        probePort: h.probePort != null ? h.probePort : '',
        // 告警关键字白名单重建：恶意工程可塞任意对象/超长串直通主进程正则编译——只保留字符串与 {pattern,note} 形态
        alerts: (Array.isArray(h.alerts) ? h.alerts : []).map(a => {
          if (typeof a === 'string') return a.slice(0, 300);
          if (a && typeof a === 'object') return { pattern: String(a.pattern || '').slice(0, 300), note: String(a.note || '').slice(0, 300) };
          return null;
        }).filter(Boolean).slice(0, 32),
        backupEnabled: !!h.backupEnabled,
        complianceEnabled: !!h.complianceEnabled,
        snmpEnabled: !!h.snmpEnabled,
        snmpCommunity: typeof h.snmpCommunity === 'string' ? h.snmpCommunity.slice(0, 64) : 'public',
        snmpPort: h.snmpPort != null ? String(h.snmpPort).slice(0, 6) : '',
        snmpVersion: h.snmpVersion === 'v3' ? 'v3' : 'v2c',
        snmpV3User: typeof h.snmpV3User === 'string' ? h.snmpV3User.trim().slice(0, 32) : '',
        snmpV3AuthProto: U.V3_AUTH_PROTOS.indexOf(h.snmpV3AuthProto) >= 0 ? h.snmpV3AuthProto : 'sha',
        snmpV3AuthPass: typeof h.snmpV3AuthPass === 'string' ? h.snmpV3AuthPass.slice(0, 128) : '',
        snmpV3PrivProto: h.snmpV3PrivProto === 'des' ? 'des' : 'aes',
        snmpV3PrivPass: typeof h.snmpV3PrivPass === 'string' ? h.snmpV3PrivPass.slice(0, 128) : '',
        snmpIfTable: !!h.snmpIfTable,
        snmpIfErrors: !!h.snmpIfErrors,
        snmpIfErrRate: (n => Number.isFinite(n) ? Math.min(1000000, Math.max(0, Math.round(n))) : 10)(parseFloat(h.snmpIfErrRate)),
        snmpUpTime: !!h.snmpUpTime,
        snmpPerf: !!h.snmpPerf,
        snmpCpuOid: typeof h.snmpCpuOid === 'string' ? h.snmpCpuOid.trim().slice(0, 64) : '',
        snmpMemUsedOid: typeof h.snmpMemUsedOid === 'string' ? h.snmpMemUsedOid.trim().slice(0, 64) : '',
        snmpMemFreeOid: typeof h.snmpMemFreeOid === 'string' ? h.snmpMemFreeOid.trim().slice(0, 64) : '',
        snmpCpuMode: h.snmpCpuMode === 'idle100' ? 'idle100' : 'direct',
        snmpMemMode: ['percent', 'usedfree', 'totalavail'].indexOf(h.snmpMemMode) >= 0 ? h.snmpMemMode : '',
        snmpEnvEnabled: !!h.snmpEnvEnabled,
        snmpEnvMode: h.snmpEnvMode === 'custom' ? 'custom' : 'standard',
        snmpEnvOid: typeof h.snmpEnvOid === 'string' ? h.snmpEnvOid.trim().slice(0, 64) : '',
        snmpEnvTempWarn: h.snmpEnvTempWarn != null ? h.snmpEnvTempWarn : 55,
        snmpEnvTempCrit: h.snmpEnvTempCrit != null ? h.snmpEnvTempCrit : 65,
        snmpEnvFanMin: h.snmpEnvFanMin != null ? h.snmpEnvFanMin : 0,
        backupCommand: normCmds(h.backupCommand, ['display current-configuration']),
        backupMode: h.backupMode === 'own' ? 'own' : 'session',
        backupSkipSame: !!h.backupSkipSame,
        backupIntervalSec: h.backupIntervalSec != null ? h.backupIntervalSec : 3600,
        backupWaitSec: h.backupWaitSec != null ? h.backupWaitSec : 1,
        metricsEnabled: !!h.metricsEnabled,
        metricsCommands: Array.isArray(h.metricsCommands) ? h.metricsCommands.slice(0, 8).map(c => String(c == null ? '' : c).slice(0, 256)) : [],
        metricsIntervalSec: h.metricsIntervalSec != null ? h.metricsIntervalSec : 300,
        metricsDiskWarn: h.metricsDiskWarn != null ? h.metricsDiskWarn : 80,
        metricsDiskCrit: h.metricsDiskCrit != null ? h.metricsDiskCrit : 90,
        metricsMemWarn: h.metricsMemWarn != null ? h.metricsMemWarn : 80,
        metricsMemCrit: h.metricsMemCrit != null ? h.metricsMemCrit : 90,
        httpEnabled: !!h.httpEnabled,
        httpUrl: typeof h.httpUrl === 'string' ? h.httpUrl.trim().slice(0, 2048) : '',
        httpIntervalSec: h.httpIntervalSec != null ? h.httpIntervalSec : 300,
        httpAlertDays: h.httpAlertDays != null ? h.httpAlertDays : 14,
        httpKeyword: typeof h.httpKeyword === 'string' ? h.httpKeyword.slice(0, 256) : '',
        // SSH 跳板机（可选）：经堡垒机转发连接该地址（仅 SSH 生效）
        jump: (h.jump && typeof h.jump === 'object' && String(h.jump.host || '').trim()) ? {
          host: String(h.jump.host).trim().slice(0, 256),
          port: h.jump.port != null ? String(h.jump.port) : '',
          username: String(h.jump.username || '').trim().slice(0, 128),
          password: typeof h.jump.password === 'string' ? h.jump.password : ''
        } : null,
        // 兼容旧配置：行内无 commands 时回退到设备级共享命令
        commands: Array.isArray(h.commands) ? h.commands.slice() : (Array.isArray(cfg.commands) ? cfg.commands.slice() : []),
        onConnect: normCmds(h.onConnect, cfg.onConnect ? normCmds(cfg.onConnect, []) : [])
      };
    }
    return null;
  };
  if (Array.isArray(cfg.hosts) && cfg.hosts.length) return cfg.hosts.map(fill).filter(Boolean);
  if (cfg.host && String(cfg.host).trim()) return [monitorRow(cfg.host, cfg)];
  return [];
}

/** SNMP v3 口令设置子对话框：认证协议/口令 + 加密协议/口令（口令只在内存/DOM，随监控配置统一加密落盘） */
function openSnmpV3SecretDialog(init, onDone) {
  const root = $('#modalRoot');
  const ov = document.createElement('div');
  ov.className = 'overlay';
  ov.innerHTML = `
    <div class="modal" role="dialog" style="width:420px">
      <h3>SNMP v3 口令设置（USM）</h3>
      <div class="m-sub">认证与加密口令经系统级加密后随监控配置保存在本机。设备侧 snmp-agent usm-user 需使用同一组协议与口令。</div>
      <div class="frow"><label>认证协议</label>
        <select id="sv3ap">${U.V3_AUTH_OPTIONS.map(o => '<option value="' + o.v + '"' + (init.authProto === o.v ? ' selected' : '') + '>' + o.label + '</option>').join('')}</select>
      </div>
      <div class="frow"><label>认证口令</label><input id="sv3ak" type="password" value="${U.escHtml(init.authPass || '')}" autocomplete="new-password"/></div>
      <div class="frow"><label>加密协议</label>
        <select id="sv3pp"><option value="aes"${init.privProto === 'aes' ? ' selected' : ''}>AES-128</option><option value="des"${init.privProto === 'des' ? ' selected' : ''}>DES</option></select>
      </div>
      <div class="frow"><label>加密口令</label><input id="sv3pk" type="password" value="${U.escHtml(init.privPass || '')}" autocomplete="new-password"/></div>
      <div class="m-actions">
        <button type="button" class="tb" data-act="cancel">取消</button>
        <button type="button" class="tb primary" data-act="ok">确定</button>
      </div>
    </div>`;
  root.appendChild(ov);
  ov.tabIndex = -1; ov.focus();
  const close = () => ov.remove();
  ov.addEventListener('pointerdown', (e) => { if (e.target === ov) close(); });
  ov.addEventListener('keydown', (e) => { if (e.key === 'Escape') { e.stopPropagation(); close(); } });
  ov.querySelector('[data-act=cancel]').onclick = close;
  ov.querySelector('[data-act=ok]').onclick = () => {
    onDone({
      authProto: ov.querySelector('#sv3ap').value,
      authPass: ov.querySelector('#sv3ak').value,
      privProto: ov.querySelector('#sv3pp').value,
      privPass: ov.querySelector('#sv3pk').value
    });
    close();
  };
  setTimeout(() => { if (document.body.contains(ov)) ov.querySelector('#sv3ak').focus(); }, 250);
}

/* SNMP 识别到的厂商（运行期标记，不落盘）：nodeId -> U.SNMP_VENDORS 条目。
 * 用途见 monitorHostsForPrefill：打开监控配置时按识别结果预填 CPU/内存 OID 与换算方式。 */
const MON_VENDOR_SEEN = new Map();

/** 监控配置弹窗预填：已保存的 hosts 优先，否则用设备全部管理地址，否则留空一行。
 *  nodeId 已知且该设备识别出厂商时，对**仍为空**的 CPU/内存 OID 按厂商预设预填（含换算方式）——
 *  识别→采集不必手抄 OID；已有值一律不动（用户手填优先）。 */
function monitorHostsForPrefill(saved, mgmts, nodeId) {
  const vd = nodeId ? MON_VENDOR_SEEN.get(nodeId) : null;
  const fillByVendor = (r) => {
    if (!vd) return r;
    if (vd.cpu && !r.snmpCpuOid) { r.snmpCpuOid = vd.cpu.oid || ''; r.snmpCpuMode = vd.cpu.mode || 'direct'; }
    if (vd.mem && !r.snmpMemUsedOid) {
      r.snmpMemUsedOid = vd.mem.oid || '';
      r.snmpMemFreeOid = vd.mem.freeOid || '';
      r.snmpMemMode = vd.mem.mode || 'percent';
    }
    return r;
  };
  let rows = normalizeMonitorHosts(saved);
  if (!rows.length) {
    const all = (mgmts || []).map(h => String(h).trim()).filter(Boolean);
    rows = all.length ? all.map(h => monitorRow(h, saved)) : [monitorRow('', saved)];
  }
  return rows.map(fillByVendor);
}

function monitorBadgeHtml(nodeId) {
  const ms = state.monitorStatus[nodeId];
  if (!ms) return '';
  if (ms.state === 'alert') return '<span class="mon-badge alert" title="' + U.escHtml(ms.text || '输出匹配告警关键字') + '"></span>';
  if (ms.state === 'offline') return '<span class="mon-badge off" title="' + U.escHtml(ms.text || '设备探测离线') + '"></span>';
  if (ms.state === 'monitoring') return '<span class="mon-badge ok" title="' + U.escHtml(ms.text || '正在监控') + '"></span>';
  if (ms.state === 'connecting') return '<span class="mon-badge pending" title="' + U.escHtml(ms.text || '连接中') + '"></span>';
  if (ms.state === 'reconnecting') return '<span class="mon-badge pending" title="' + U.escHtml(ms.text || '重连中') + '"></span>';
  if (ms.state === 'error') return '<span class="mon-badge err" title="' + U.escHtml(ms.text || '监控异常') + '"></span>';
  return '';
}

/** 应用监控配置并同步主进程启停（每个管理地址独立连接方式：协议/端口/账号/密码） */
async function applyMonitor(id, cfg, enabled) {
  const node = state.nodes.find(n => n.id === id);
  const bridge = monitorBridge();
  if (enabled && !bridge) return;
  const hosts = normalizeMonitorHosts(cfg);
  try {
    if (enabled) {
      // 先校验后持久化：无效配置不落盘
      if (!hosts.length) { toast('请至少填写一个管理地址'); return false; }
      if (hosts.some(r => !r.readOnly && !(Array.isArray(r.commands) && r.commands.length) && !r.probeEnabled)) { toast('每个非「仅读取」的管理地址至少填写一条执行命令，或勾选「在线探测」仅探测'); return false; }
      const cleanCfg = {
        hosts,
        intervalSec: cfg.intervalSec,
        cmdDelayMs: cfg.cmdDelayMs
      };
      state.monitorCfg[id] = Object.assign({}, cleanCfg, { enabled: true });
      saveMonitorCfg().catch(() => {});
      // 立即推送邻接表（不走 800ms 防抖）：探针首次失败可能就在几十毫秒后，
      // 主进程要据此判定上游失联，晚一步就会把下游离线通知照常发出去（归并失效）
      pushAlertTopology();
      const perHost = {};
      for (const r of hosts) perHost[r.host] = { state: 'connecting', text: '启动监控…', since: Date.now() };
      state.monitorStatus[id] = { state: 'connecting', text: aggregateMonitorText(perHost), perHost };
      refreshPanel();
      // 先停掉本次配置里已删除/改名的旧任务：主进程按 key（deviceId@host）只拆同名任务，
      // 不收敛的话旧地址会继续采集、写日志、弹通知，而渲染层状态已不包含它
      try {
        const want = new Set(hosts.map(r => monitorKey(id, r.host)));
        const st0 = await bridge.status();
        for (const it of ((st0 && st0.items) || [])) {
          if (it.deviceId === id && !want.has(it.key)) { try { await bridge.stop(it.key); } catch (e) { /* ignore */ } }
        }
      } catch (e) { /* 状态查询失败不阻塞启动 */ }
      let allOk = true;
      for (const r of hosts) {
        // 复用 Web Shell 已信任的指纹（若此前通过 Web Shell 信任过该主机，则直接严格校验）
        const expectFp = trustedFpOf(r.host, r.port);
        // 凭据库档案：只交 credId，账号/口令/私钥/协议端口由主进程按档案补齐（明文不经过渲染层）
        // 跳板 expectFp：无人值守采集没有指纹确认弹窗，带上已信任的跳板指纹做严格比对
        //（此前该字段在 connect 侧断链，跳板预钉扎永不生效；未信任过则为空串=首连 TOFU）
        const jumpPart = r.jump ? Object.assign({}, r.jump, { expectFp: trustedFpOf(r.jump.host, r.jump.port) }) : null;
        const credPart = r.credId
          ? { credId: r.credId }
          : { protocol: r.protocol, port: r.port, username: r.username, password: r.password, privateKey: r.privateKey || '', keyPassphrase: r.keyPass || '', jump: jumpPart };
        const res = await bridge.start(Object.assign(
          { key: monitorKey(id, r.host), deviceId: id, name: node ? node.name : '', expectFp, host: r.host },
          credPart,
          { commands: r.readOnly ? [] : r.commands, readOnly: !!r.readOnly, onConnect: r.onConnect || [], intervalSec: cleanCfg.intervalSec, cmdDelayMs: cleanCfg.cmdDelayMs },
          { probe: { enabled: r.probeEnabled, type: r.probeType, intervalSec: r.probeIntervalSec, port: r.probePort || 0 } },
          { alerts: r.alerts },
          { backup: { enabled: r.backupEnabled, command: r.backupCommand, mode: r.backupMode, skipIfSame: !!r.backupSkipSame, intervalSec: r.backupIntervalSec, waitMs: Math.round((r.backupWaitSec || 1) * 1000), compliance: { enabled: !!r.complianceEnabled, rules: currentComplianceRules() } } },
        { sysinfo: { enabled: !!r.snmpEnabled, version: r.snmpVersion === 'v3' ? 'v3' : 'v2c', community: r.snmpCommunity || 'public', snmpPort: r.snmpPort || '', v3User: r.snmpV3User || '', v3AuthProto: r.snmpV3AuthProto || 'sha', v3AuthPass: r.snmpV3AuthPass || '', v3PrivProto: r.snmpV3PrivProto || 'aes', v3PrivPass: r.snmpV3PrivPass || '', ifTable: !!r.snmpIfTable, ifErrors: !!r.snmpIfErrors, ifErrRate: r.snmpIfErrRate != null ? r.snmpIfErrRate : 10, sysUpTime: !!r.snmpUpTime, perf: { enabled: !!r.snmpPerf, cpuOid: r.snmpCpuOid || '', memUsedOid: r.snmpMemUsedOid || '', memFreeOid: r.snmpMemFreeOid || '', cpuMode: r.snmpCpuMode === 'idle100' ? 'idle100' : 'direct', memMode: r.snmpMemMode || '', env: { enabled: !!r.snmpEnvEnabled, mode: r.snmpEnvMode === 'custom' ? 'custom' : 'standard', tempOid: r.snmpEnvOid || '', tempWarn: r.snmpEnvTempWarn, tempCrit: r.snmpEnvTempCrit, fanMinRpm: r.snmpEnvFanMin } } } },
        { metrics: { enabled: !!r.metricsEnabled, command: r.metricsCommands, intervalSec: r.metricsIntervalSec, diskWarn: r.metricsDiskWarn, diskCrit: r.metricsDiskCrit, memWarn: r.metricsMemWarn, memCrit: r.metricsMemCrit } },
        { httpProbe: { enabled: !!r.httpEnabled, url: r.httpUrl, intervalSec: r.httpIntervalSec, alertDays: r.httpAlertDays, keyword: r.httpKeyword } }
        ));
        if (!res || !res.ok) {
          perHost[r.host] = { state: 'error', text: (res && res.error) || '启动失败', since: Date.now() };
          allOk = false;
        }
      }
      state.monitorStatus[id] = { state: aggregateMonitorState(perHost) || 'connecting', text: aggregateMonitorText(perHost), perHost };
      refreshPanel();
      if (allOk) toast('已启动后台监控：' + (node ? node.name : id) + '（' + hosts.length + ' 个管理口）');
      else toast('部分管理口启动失败：' + (node ? node.name : id));
      return allOk;
    } else {
      // 停止：仅翻转启用位，不覆盖已保存的 hosts/密码（调用方可能传入脱敏后的配置）
      if (state.monitorCfg[id]) {
        state.monitorCfg[id].enabled = false;
        saveMonitorCfg().catch(() => {});
      } else {
        state.monitorCfg[id] = { hosts: [], enabled: false };
      }
      if (bridge) bridge.stop(id); // deviceId 作用域：停止该设备全部管理口任务
      delete state.monitorStatus[id];
      refreshPanel();
      toast('已停止后台监控');
      return true;
    }
  } catch (err) {
    toast('监控操作失败：' + String(err && err.message || err));
    return false;
  }
}

function stopMonitorForNode(id) {
  const bridge = monitorBridge(true); // 后台对齐：浏览器版静默
  if (bridge) bridge.stop(id);
  delete state.monitorStatus[id];
}

/** 右键「告警静默 1 小时」：静默期内该设备的离线/告警/指标/证书通知不弹，事件时间线照常记录 */
async function muteAlertsFor(id) {
  const bridge = monitorBridge();
  if (!bridge || !bridge.mute) { toast('告警静默需要桌面版（Electron）环境'); return; }
  try {
    const r = await bridge.mute({ deviceId: id, minutes: 60 });
    if (r && r.ok) {
      const t = r.until ? new Date(r.until) : null;
      toast('已静默 1 小时' + (t ? '（至 ' + U.fmtDateTime(t).slice(11, 16) + '）' : '') + '：事件仍记录，不再弹通知');
    } else toast((r && r.error) || '静默失败');
  } catch (e) { toast('静默失败：' + String((e && e.message) || e)); }
}

// 已抽出到 js/app-alerting.js（阶段 2）：告警等级 / 分级提示音 / Webhook


// 已抽出到 js/app-alerting.js（阶段 2）：链路连通性监测

async function reconcileMonitors() {
  const bridge = monitorBridge(true); // 后台对齐：浏览器版静默
  if (!bridge) return;
  // 简单互斥 + 置脏重跑：fire-and-forget 的多处调用（loadGraph/loadProject/restoreGraph/拓扑变更）
  // 并发时防止重复 start；忙窗口内的调用置脏而非丢弃——否则删设备等期望集合变更被静默吞掉，
  // 已删设备的后台监控继续运行直到下一次任意触发
  if (reconcileMonitors._busy) { reconcileMonitors._dirty = true; return; }
  reconcileMonitors._busy = true;
  try {
  const validIds = new Set(allSheetNodes().map(n => n.id));
  // 清理已不存在节点的配置（覆盖全部图纸页）
  let changed = false;
  for (const k of Object.keys(state.monitorCfg)) {
    if (!validIds.has(k)) { delete state.monitorCfg[k]; changed = true; }
  }
  if (changed) saveMonitorCfg().catch(() => {});
  // 期望任务集合：hostKey -> {cfg, row, node}（覆盖全部图纸页的启用任务）
  const desired = new Map();
  for (const n of allSheetNodes()) {
    const cfg = state.monitorCfg[n.id];
    if (!cfg || !cfg.enabled) continue;
    for (const r of normalizeMonitorHosts(cfg)) desired.set(monitorKey(n.id, r.host), { cfg, row: r, node: n, sig: monitorConfigSig(r, cfg) });
  }
  // 当前主进程任务
  let current = [];
  try { const res = await bridge.status(); current = (res && res.ok && Array.isArray(res.items)) ? res.items : []; } catch (e) {}
  const currentByKey = new Map(current.map(it => [it.key, it]));
  // 停止不在期望集合中的任务
  for (const it of current) {
    if (!desired.has(it.key)) { try { await bridge.stop(it.key); } catch (e) {} }
  }
  // 启动缺失任务，并构造每设备聚合状态（每个地址用各自连接方式）
  const perDev = {};
  for (const [hk, { cfg, row, node, sig }] of desired) {
    if (!perDev[node.id]) perDev[node.id] = {};
    const cur = currentByKey.get(hk);
    // 配置变化（命令/告警/周期/凭据）→ 先停旧任务再按新配置启动；未变化才沿用现有任务
    if (cur && cur.cfgSig !== sig) { try { await bridge.stop(hk); } catch (e) {} currentByKey.delete(hk); }
    const curLive = currentByKey.get(hk);
    if (curLive && (curLive.state === 'monitoring' || curLive.state === 'connecting' || curLive.state === 'reconnecting')) {
      perDev[node.id][row.host] = { state: curLive.state, text: curLive.text, since: curLive.since };
      continue;
    }
    perDev[node.id][row.host] = { state: 'connecting', text: '启动监控…', since: Date.now() };
    try {
      const expectFp = trustedFpOf(row.host, row.port);
      // 跳板同样带已信任指纹严格比对（无人值守路径无指纹弹窗，见上方 jumpPart 注释）
      const jumpRow = row.jump ? Object.assign({}, row.jump, { expectFp: trustedFpOf(row.jump.host, row.jump.port) }) : null;
      // 与 applyMonitor 同口径：凭据库档案只交 credId（账号/口令由主进程补齐），否则交明文快照。
      // 此前这里漏了 credId，启动/恢复工程后由统一凭据库驱动的监控会全部认证失败。
      const credPart = row.credId
        ? { credId: row.credId, jump: jumpRow }
        : { protocol: row.protocol, port: row.port, username: row.username, password: row.password, privateKey: row.privateKey || '', keyPassphrase: row.keyPass || '', jump: jumpRow };
      const res = await bridge.start(Object.assign(
        { key: hk, deviceId: node.id, name: node.name, expectFp, host: row.host, cfgSig: sig },
        credPart,
        { commands: row.readOnly ? [] : (Array.isArray(row.commands) ? row.commands : []), readOnly: !!row.readOnly, onConnect: row.onConnect || [], intervalSec: cfg.intervalSec, cmdDelayMs: cfg.cmdDelayMs },
        { probe: { enabled: row.probeEnabled, type: row.probeType, intervalSec: row.probeIntervalSec, port: row.probePort || 0 } },
        { alerts: row.alerts },
        { backup: { enabled: row.backupEnabled, command: row.backupCommand, mode: row.backupMode, skipIfSame: !!row.backupSkipSame, intervalSec: row.backupIntervalSec, waitMs: Math.round((row.backupWaitSec || 1) * 1000), compliance: { enabled: !!row.complianceEnabled, rules: currentComplianceRules() } } },
        // 与 applyMonitor 的完整载荷同口径：缺 sysUpTime/perf 会让重启检测与 CPU/内存采集
        // 在软件重启/恢复工程后静默失效（monitor 侧按缺省 false 处理）
        { sysinfo: { enabled: !!row.snmpEnabled, version: row.snmpVersion === 'v3' ? 'v3' : 'v2c', community: row.snmpCommunity || 'public', snmpPort: row.snmpPort || '', v3User: row.snmpV3User || '', v3AuthProto: row.snmpV3AuthProto || 'sha', v3AuthPass: row.snmpV3AuthPass || '', v3PrivProto: row.snmpV3PrivProto || 'aes', v3PrivPass: row.snmpV3PrivPass || '', ifTable: !!row.snmpIfTable, ifErrors: !!row.snmpIfErrors, ifErrRate: row.snmpIfErrRate != null ? row.snmpIfErrRate : 10, sysUpTime: !!row.snmpUpTime, perf: { enabled: !!row.snmpPerf, cpuOid: row.snmpCpuOid || '', memUsedOid: row.snmpMemUsedOid || '', memFreeOid: row.snmpMemFreeOid || '', cpuMode: row.snmpCpuMode === 'idle100' ? 'idle100' : 'direct', memMode: row.snmpMemMode || '', env: { enabled: !!row.snmpEnvEnabled, mode: row.snmpEnvMode === 'custom' ? 'custom' : 'standard', tempOid: row.snmpEnvOid || '', tempWarn: row.snmpEnvTempWarn, tempCrit: row.snmpEnvTempCrit, fanMinRpm: row.snmpEnvFanMin } } } },
        { metrics: { enabled: !!row.metricsEnabled, command: row.metricsCommands, intervalSec: row.metricsIntervalSec, diskWarn: row.metricsDiskWarn, diskCrit: row.metricsDiskCrit, memWarn: row.metricsMemWarn, memCrit: row.metricsMemCrit } },
        { httpProbe: { enabled: !!row.httpEnabled, url: row.httpUrl, intervalSec: row.httpIntervalSec, alertDays: row.httpAlertDays, keyword: row.httpKeyword } }
      ));
      if (!res || !res.ok) perDev[node.id][row.host] = { state: 'error', text: (res && res.error) || '启动失败', since: Date.now() };
    } catch (err) {
      perDev[node.id][row.host] = { state: 'error', text: String(err && err.message || err), since: Date.now() };
    }
  }
  for (const n of state.nodes) {
    if (perDev[n.id]) {
      state.monitorStatus[n.id] = { state: aggregateMonitorState(perDev[n.id]) || 'connecting', text: aggregateMonitorText(perDev[n.id]), perHost: perDev[n.id] };
    }
  }
  refreshPanel();
  } finally {
    reconcileMonitors._busy = false;
    if (reconcileMonitors._dirty) { reconcileMonitors._dirty = false; reconcileMonitors(); }
  }
}

/** 从主进程拉取当前运行状态并刷新侧栏（按设备聚合成 perHost 明细） */
async function syncMonitorStatus() {
  const bridge = monitorBridge(true); // 后台对齐：浏览器版静默
  if (!bridge) return;
  try {
    const res = await bridge.status();
    const items = (res && res.ok && Array.isArray(res.items)) ? res.items : [];
    const perDev = {};
    for (const it of items) {
      const did = it.deviceId || deviceIdFromMonitorKey(it.key);
      const host = it.host || '';
      if (!perDev[did]) perDev[did] = {};
      perDev[did][host] = { state: it.state, text: it.text, since: it.since, probeOk: it.probeOk, alert: it.alert, backup: it.backup };
    }
    const next = {};
    for (const [did, perHost] of Object.entries(perDev)) {
      next[did] = { state: aggregateMonitorState(perHost) || 'connecting', text: aggregateMonitorText(perHost), perHost };
    }
    state.monitorStatus = next;
    refreshPanel();
  } catch (e) { /* 忽略 */ }
}

TopoApp.features.monitorCfgBase = {
  secureBridge, encryptSecretValue, decryptSecretValue, transformHostSecrets, saveMonitorCfg, loadMonitorCfg,
  monitorBridge, monitorKey, monitorConfigSig, normCmds, snmpModeLabel, monitorRow, normalizeMonitorHosts, openSnmpV3SecretDialog,
  monitorHostsForPrefill, monitorBadgeHtml, applyMonitor, stopMonitorForNode, muteAlertsFor, reconcileMonitors, syncMonitorStatus,
  // 跨模块共享的常量/集合（app-project.js、app-wire.js、app.js 会解构使用，勿在本地重复声明）
  SECRET_PREFIX, MON_SECRET_FIELDS, MON_SECRET_STRICT_DROP, MON_VENDOR_SEEN
};
Object.assign(TopoApp.fns, TopoApp.features.monitorCfgBase);
})();
