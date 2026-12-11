// @ts-check
/* NetTopo Electron 主进程 */
'use strict';
const { app, BrowserWindow, session, ipcMain, dialog, Notification, Tray, Menu, shell: electronShell } = require('electron');
const path = require('path');
const fs = require('fs');
const { ShellManager, sftpRemoteJoin, forbiddenHit, warnHit, selfLockHit, aiConfirmHit } = require('./js/shell.js');
const { BackupStore, MAX_CONTENT_BYTES } = require('./js/backup-store.js');
const { MonitorManager, UptimeStore, fmtUptimeTicks, snmpWalk, snmpGetValue, snmpAdviceText } = require('./js/monitor.js');
const { ConfigBackupStore } = require('./js/config-backup.js');
const { searchConfigBackups } = require('./js/config-search.js');
const { CapacityStore } = require('./js/capacity-store.js');
const { EvidenceStore } = require('./js/evidence-store.js');
const { DEFAULT_IGNORE_RULES, normalizeIgnoreRules } = require('./js/config-backup.js');
const { CredentialStore } = require('./js/credential-store.js');
const { AlertDeps } = require('./js/alert-deps.js');
const AL = require('./js/alert-level.js');
const { WebhookSender, normalizeWebhookCfg } = require('./js/webhook-notify.js');
const { LinkMonitor } = require('./js/link-monitor.js');
const LP = require('./js/link-path.js');
const { applyAck, clearAck, unackedCount } = require('./js/event-ack.js');
const { EventArchive, loadEvents } = require('./js/event-archive.js');
const { buildReport: buildSlaReport, rangeOf: slaRangeOf, fmtPct: slaFmtPct } = require('./js/sla-report.js');
const { DeployStore, deployVendor, maskSecrets: maskSecretLine } = require('./js/config-deploy.js');
const { NetServices } = require('./js/net-services.js');
const { SEV_NAMES: SYSLOG_SEV_NAMES } = require('./js/svc-syslog.js');
const { Maintenance, nextDailyRun } = require('./js/maintenance.js');
const { ping, trace, scanPorts, dnsLookup, isValidDiagHost, parsePortList, expandScanTargets, scanSubnet, parsePingStats, pingEvidenceAlive } = require('./js/diag.js');
const { searchMonitorLogs } = require('./js/log-search.js');
const { Updater } = require('./js/updater.js');
const { AiClient, AiHistoryStore, validateBaseUrl, validateProtocol, buildConfigPrompt, buildLogPrompt, buildShellPrompt, buildCompliancePrompt, buildDailyReportPrompt, parseShellCommands, truncateText, maskKey, DEFAULT_MAX_INPUT_KB } = require('./js/ai-llm.js');

/* ---- Linux 沙箱兜底：以 root 运行（sudo / 容器 / 麒麟等受限环境）时，Chromium 强制要求 --no-sandbox，
 *   否则 SUID 沙箱初始化直接 fatal abort（"Running as root without --no-sandbox is not supported"）。
 *   仅在 root 下自动追加该开关；普通桌面用户保留完整 Chromium 沙箱（评审安全基线 sandbox:true 不受影响）。
 *   注：appendSwitch 在首个渲染进程创建前（window 创建前）同步执行，root 检查有效。 */
if (process.platform === 'linux' && typeof process.getuid === 'function' && process.getuid() === 0) {
  app.commandLine.appendSwitch('no-sandbox');
}

/* ---- 主进程崩溃兜底：任何渲染层回调/定时器里的同步异常（如超大 join 抛 RangeError、
 *   写流 error）此前都会直接整体崩溃，丢掉所有监控/备份状态——记录后降级继续运行 ---- */
function logCrash(kind, err) {
  try {
    const fs = require('fs');
    const line = '[' + new Date().toISOString() + '] ' + kind + ': ' + String((err && (err.stack || err.message)) || err) + '\n';
    const file = path.join(app.getPath('userData'), 'main-crash.log');
    // 异常风暴兜底：日志超 4MB 时保留后半重写（丢最旧一半），防反复 appendFileSync 写满磁盘
    try {
      const st = fs.statSync(file);
      if (st.size > 4 * 1024 * 1024) {
        const fd = fs.openSync(file, 'r');
        try {
          const keep = Buffer.alloc(2 * 1024 * 1024);
          fs.readSync(fd, keep, 0, keep.length, st.size - keep.length);
          const nl = keep.indexOf(10);
          fs.writeFileSync(file, keep.slice(nl >= 0 ? nl + 1 : 0));
        } finally { try { fs.closeSync(fd); } catch (e2) { /* ignore */ } }
      }
    } catch (e2) { /* 大小检查失败照常追加 */ }
    fs.appendFileSync(file, line.slice(0, 8000), 'utf8');
  } catch (e) { /* 日志失败忽略 */ }
  console.error('[main]', kind, err);
}
process.on('uncaughtException', (err) => logCrash('uncaughtException', err));
process.on('unhandledRejection', (reason) => logCrash('unhandledRejection', reason));

// 测试隔离：冒烟测试通过 NETTOPO_USERDATA 覆盖用户数据目录（临时目录），避免污染真实备份数据
if (process.env.NETTOPO_USERDATA) app.setPath('userData', process.env.NETTOPO_USERDATA);

/* ---- 单实例锁：双开会产生双托盘、内置 TFTP/FTP/Syslog 端口互抢（第二实例服务全部起不来）、
 *   两边 settings.json 互相覆盖——第二个实例直接退出并唤起已有主窗。
 *   app.quit() 是异步的：若不立即退出，后续模块级初始化（ShellManager/MonitorManager 建目录读配置、
 *   IPC 注册）会在首实例仍在运行时并发执行——第二实例无任何待清理状态，直接同步退出兜底。 */
if (!app.requestSingleInstanceLock()) {
  app.quit();
  process.exit(0);
} else {
  app.on('second-instance', () => {
    if (mainWin && !mainWin.isDestroyed()) {
      if (mainWin.isMinimized()) mainWin.restore();
      mainWin.show();
      mainWin.focus();
    }
  });
}

let mainWin = null;
let shellWin = null;
let webWin = null;
let tray = null;
let trayQuitting = false;
const trayWanted = () => loadAppSettings().trayEnabled === true; // 设置开关（创建/销毁托盘用）
// 「托盘真实可用」= 设置开且托盘创建成功：图标缺失/Linux 无系统托盘的桌面环境下创建会失败，
// 此时若仍按设置判定，关窗会隐藏成无窗无盘的僵尸进程——创建失败视同托盘关闭（关窗即退出）
const trayEnabled = () => trayWanted() && tray !== null;
let trayJobCount = 0; // 托盘菜单显示的活动监控任务数
let webReady = false;              // Web 管理页窗口渲染层是否就绪
const pendingWebTabs = [];         // 等待 Web 窗口加载完成的 newtab 消息
const pendingCert = new Map();     // id -> { callback, host, url, error, fp, shown }
const allowedCerts = new Map();    // host -> 已允许的证书指纹（按指纹固定，指纹变化重新询问）
const certQueue = [];              // 窗口未就绪时到达的证书告警
let shellReady = false;            // Shell 窗口渲染层是否已就绪（did-finish-load）
const pendingTabs = [];            // 等待新窗口加载完成的 newtab 消息
const shellQueue = [];             // 窗口就绪前到达的会话事件（避免首屏输出丢失）
// 会话审计日志与监控日志同库（monitor-logs），日志浏览器/全局搜索天然覆盖 Web Shell 会话
// deferHousekeeping：审计日志清理推迟到下一个事件循环，避免启动时同步遍历日志库拖慢首帧
const shell = new ShellManager({ logDir: path.join(app.getPath('userData'), 'monitor-logs'), deferHousekeeping: true });

/* ---- 设备后台静默监控（复用 Web Shell 底层连接，独立监视任务） ---- */
const configBackup = new ConfigBackupStore(path.join(app.getPath('userData'), 'config-backups'), { deferScan: true });
/* ---- 配置变更下发记录库（变更单/逐行结果/回滚留痕；口令打码后落盘） ---- */
const deployStore = new DeployStore(path.join(app.getPath('userData'), 'deploy-records'));
const monitor = new MonitorManager(shell, path.join(app.getPath('userData'), 'monitor-logs'), path.join(app.getPath('userData'), 'monitor-trust.json'), { backupStore: configBackup, ignoreRules: () => configIgnoreRules(), resolveCredential: (id) => credPatchOf({ credId: id }), deferHousekeeping: true });
// 指纹信任裁决统一收口到 monitor 的权威信任库：无人值守采集（runOneShot）也必须遵守
// 「首连 TOFU、变化即拒」，否则已钉扎主机的指纹变化会被静默接受并反写渲染层长期钉扎
shell.setTrustGate((host, port, fp) => monitor.verifyFingerprint(host, port, fp));

/* ---- 配置变更判定的「易变行」忽略规则（全局设置）----
 * 时钟/运行时长/时间戳这类天天变却不代表有人改配置的行，不过滤就会让「配置有变化」天天误报。
 * 读取即校验：设置被外部改坏时回落到内置默认规则，绝不让备份变更判定失效。 */
function configIgnoreRules() {
  const raw = loadAppSettings().configIgnoreRules;
  const norm = normalizeIgnoreRules(Array.isArray(raw) ? raw : DEFAULT_IGNORE_RULES);
  return norm.ok ? norm.rules : DEFAULT_IGNORE_RULES;
}
/* ---- 告警依赖抑制（上游失联 → 归并下游离线通知）：邻接表由渲染层在拓扑/监控配置变化时推送 ---- */
const alertDeps = new AlertDeps();

/* ---- 在线率采样（监控中心 7 天趋势）：探测结果按 10 分钟桶落盘 ---- */
const uptimeStore = new UptimeStore(path.join(app.getPath('userData'), 'monitor-uptime.json'));
monitor.on('probe', (info) => { try { uptimeStore.record(info.key, info.ok === true); } catch (e) { /* ignore */ } });
setInterval(() => uptimeStore.flush(), 5 * 60 * 1000).unref();

/* ---- 指标历史归档（磁盘/内存/负载、HTTP、CPU/内存/温度跨重启：性能页不再重启清零；
 *      接口流量不在此列——capacity-store 已做跨重启日聚合） ---- */
const histFile = path.join(app.getPath('userData'), 'monitor-histories.json');
try {
  const ld = monitor.loadHistories(histFile);
  if (ld.error) console.error('指标历史归档读取失败（从空开始）：', ld.error);
} catch (e) { logCrash('hist-load', e); }
setInterval(() => { try { monitor.saveHistories(histFile); } catch (e) { /* ignore */ } }, 10 * 60 * 1000).unref();

/* ---- 容量趋势（接口流量降采样落盘：日聚合 + 直方图，供 95th / 趋势报表；每台设备一个文件） ---- */
const capacity = new CapacityStore(path.join(app.getPath('userData'), 'capacity'));
setInterval(() => { try { capacity.flush(); } catch (e) { /* ignore */ } }, 5 * 60 * 1000).unref();

/* ---- 故障取证（告警触发时由渲染层按只读白名单采集，主进程落盘成证据包） ---- */
const evidenceStore = new EvidenceStore(path.join(app.getPath('userData'), 'evidence'));

/* ---- 内置网络服务（TFTP / FTP / Syslog）：接收设备推送的配置文件与集中收集日志 ---- */
const netSvc = new NetServices({
  baseDir: path.join(app.getPath('userData'), 'net-services'),
  configBackup: configBackup
});
netSvc.on('file', (info) => {
  // 设备推文件是低频事件：实时推送面板 + 系统通知（等待设备 copy 命令执行完成时很有用）
  if (mainWin && !mainWin.isDestroyed()) mainWin.webContents.send('netsvc:file', info);
  if (notifyEnabled()) {
    notifyUser('网络拓扑管理软件 · 收到设备文件',
      (info.svc === 'tftp' ? 'TFTP' : 'FTP') + ' 收到 ' + info.name + '（来自 ' + info.ip + '，' + info.size + ' 字节），可在「网络服务」面板导入配置备份库', levelOf('file'));
  }
});
netSvc.on('status', (st) => { if (mainWin && !mainWin.isDestroyed()) mainWin.webContents.send('netsvc:status', st); });
// Syslog 日志告警（关键字 / 级别阈值命中，服务端已按同主机同规则冷却）：实时推送面板 + 弹系统通知——
// 来源主机匹配到监控任务的设备时走该设备的静默/维护窗口判定并记入事件时间线，未匹配设备直接通知
netSvc.on('syslog-alert', (a) => {
  if (mainWin && !mainWin.isDestroyed()) mainWin.webContents.send('netsvc:syslog-alert', a);
  if (!notifyEnabled()) return;
  let deviceId = '', name = '';
  try {
    const job = monitor.status().find(s => s.host === a.host);
    if (job) { deviceId = job.deviceId; name = job.name || job.deviceId; }
  } catch (e) { /* 匹配失败按未匹配处理 */ }
  const sevName = (a.severity != null && SYSLOG_SEV_NAMES[a.severity]) || String(a.severity);
  const why = (a.matched && a.matched.length)
    ? '命中告警关键字「' + a.matched.join('、') + '」'
    : '日志级别 ' + sevName + ' 达到告警阈值';
  const title = '网络拓扑管理软件 · Syslog 告警';
  const body = (name ? name + '（' + a.host + '）' : a.host) + ' ' + why + '：' + String(a.msg || '').slice(0, 120);
  // 等级按日志自身的严重度取（设备自己标的级别比「命中即同级」更贴近现场）
  const lv = AL.levelFromSyslogSeverity(a.severity);
  if (deviceId) {
    recordMonitorEvent({ key: deviceId + '@' + a.host, deviceId, host: a.host, name }, 'syslog-alert', why + '：' + (a.msg || ''), lv);
    notifyForDevice(deviceId, title, body, lv);
  } else {
    notifyUser(title, body, lv);
  }
});
// SNMP Trap：实时推送面板；标准 Trap（接口 Down/Up、冷/热启动、认证失败等）弹系统通知——
// 来源 IP 能匹配到监控任务的设备时走该设备的静默/维护窗口判定并记入事件时间线，未匹配设备直接通知
netSvc.on('trap', (t) => {
  if (mainWin && !mainWin.isDestroyed()) mainWin.webContents.send('netsvc:trap', t);
  if (!t.standard || !notifyEnabled()) return;
  let deviceId = '', name = '';
  try {
    const job = monitor.status().find(s => s.host === t.host);
    if (job) { deviceId = job.deviceId; name = job.name || job.deviceId; }
  } catch (e) { /* 匹配失败按未匹配处理 */ }
  const title = '网络拓扑管理软件 · 收到 SNMP Trap';
  const body = (name ? name + '（' + t.host + '）' : t.host) + ' 上报 ' + t.trap
    + (t.uptime ? '，设备已运行 ' + t.uptime : '')
    + (t.msg ? '：' + t.msg.slice(0, 120) : '');
  // 等级按 Trap 含义取：接口断开 / 认证失败为严重，接口恢复为提示，冷热启动等为警告
  const lv = AL.levelFromTrap(t.trap);
  if (deviceId) {
    recordMonitorEvent({ key: deviceId + '@' + t.host, deviceId, host: t.host, name }, 'trap', t.trap + (t.msg ? '：' + t.msg : ''), lv);
    notifyForDevice(deviceId, title, body, lv);
  } else {
    notifyUser(title, body, lv);
  }
});

/** 本机 IPv4 地址列表（面板展示，方便在设备侧配置 tftp/ftp/loghost 指向） */
function localIPv4s() {
  const os = require('os');
  const out = [];
  try {
    for (const list of Object.values(os.networkInterfaces())) {
      for (const it of list || []) {
        if (it && it.family === 'IPv4' && !it.internal) out.push(it.address);
      }
    }
  } catch (e) { /* ignore */ }
  return out;
}

/* ---- 应用设置持久化（备份目录等，存于用户数据目录 settings.json） ---- */
let appSettings = null;
function getSettingsFile() {
  return path.join(app.getPath('userData'), 'settings.json');
}
function loadAppSettings() {
  if (appSettings) return appSettings;
  appSettings = {};
  try {
    const fs = require('fs');
    if (fs.existsSync(getSettingsFile())) {
      const raw = JSON.parse(fs.readFileSync(getSettingsFile(), 'utf8'));
      if (raw && typeof raw === 'object') appSettings = raw;
    }
  } catch (e) { appSettings = {}; }
  return appSettings;
}
function saveAppSettings() {
  try {
    // tmp+rename 原子写（与 AiHistoryStore/backup-store 同口径）：直接覆写在中途崩溃/断电时产生
    // 截断 JSON，重启后 loadAppSettings 静默回退 {}——备份目录、网络服务（含加密口令）、AI 配置
    // 等全部设置一次性丢失
    const tmp = getSettingsFile() + '.tmp-' + process.pid;
    fs.writeFileSync(tmp, JSON.stringify(appSettings || {}, null, 2), 'utf8');
    // fsync 后再 rename：Windows 上目标被杀软/同步盘占用时 rename 会 EPERM，磁盘满则 write 失败——
    // 这些都必须如实上报（返回 false），否则界面显示「已保存」而重启后设置凭空消失。
    try { const fd = fs.openSync(tmp, 'r+'); fs.fsyncSync(fd); fs.closeSync(fd); } catch (e2) { /* fsync 失败不阻断 rename */ }
    fs.renameSync(tmp, getSettingsFile());
    return true;
  } catch (e) {
    logCrash('settings-save', e);
    try { fs.unlinkSync(getSettingsFile() + '.tmp-' + process.pid); } catch (e2) { /* ignore */ }
    return false;
  }
}
function defaultBackupDir() {
  return path.join(app.getPath('userData'), 'backups');
}
function effectiveBackupDir() {
  const cfg = loadAppSettings().backupDir;
  if (typeof cfg === 'string' && cfg.trim()) return cfg.trim();
  return defaultBackupDir();
}

/* ---- 工程备份库（用户数据目录 backups/ 或用户自定义目录） ---- */
let backupStore = null;
function getBackupStore() {
  if (!backupStore) backupStore = new BackupStore(effectiveBackupDir(), { deferScan: true });
  return backupStore;
}
function resetBackupStore() { backupStore = null; }

/* ---- 告警静默 / 维护窗口（通知抑制策略，见 js/maintenance.js 头注） ---- */
const maintenance = new Maintenance({
  load: (m) => {
    const saved = loadAppSettings().maintenanceWindows;
    if (saved && typeof saved === 'object') {
      for (const [deviceId, w] of Object.entries(saved)) m.setWindow(deviceId, w);
    }
  }
});
/** 告警等级设置（settings.json ：alertLevels / alertSound）——读写一律经 js/alert-level.js 归一化，
 *  损坏或手改的设置只影响其自身字段，不改变默认等级 */
function alertLevelOverrides() { return AL.normalizeOverrides(loadAppSettings().alertLevels); }
function alertSoundSettings() { return AL.normalizeSoundSettings(loadAppSettings().alertSound); }
/** 事件类型 → 当前生效等级（用户覆盖优先，其次默认表） */
function levelOf(type) { return AL.levelFor(type, alertLevelOverrides()); }

/* ---- 告警外发（Webhook，js/webhook-notify.js）：挂在 notifyUser 上与系统通知同源；
 *   secret 经 safeStorage 密文落盘（settings.json webhookNotify.secret），渲染层只见「已设置」 ---- */
const webhookSender = new WebhookSender({
  loadCfg: () => {
    const saved = loadAppSettings().webhookNotify;
    if (!saved || typeof saved !== 'object') return saved;
    // 落盘的 secret 是 safeStorage 密文（enc1: 前缀），外发前解密成明文——密文算签名必错；明文只在主进程内存
    return Object.assign({}, saved, { secret: decryptSecretValue(String(saved.secret || '')) });
  },
  log: (msg) => { try { console.log('[webhook] ' + msg); } catch (e) { /* ignore */ } }
});

/** 设备告警的系统通知统一出口：静默期内（手动静默 / 维护窗口）不弹通知，事件时间线照常记录。
 *  level 省略时按事件默认等级；告警等级与提示音见 js/alert-level.js */
const { NotifyAggregator } = require('./js/notify-merge.js');
const notifyAgg = new NotifyAggregator({ windowMs: 60000 });
const notifyAggTimers = new Map();
function notifyForDevice(deviceId, title, body, level) {
  try { if (maintenance.isMuted(deviceId).muted) return; } catch (e) { /* 判定失败照常通知 */ }
  // 设备级告警聚合（第二道闸，依赖抑制之外）：同一设备的告警级通知 60 秒窗口内首条立即发、
  // 后续缓存到期合并为一条摘要——48 口交换机闪断不再弹 48 条「接口离线」。
  // 恢复与提示级不聚合直接放行；事件时间线不受影响（各调用点照常全量记录）
  if (deviceId && AL.rankOf(level) >= AL.rankOf('warning')) {
    const r = notifyAgg.push(deviceId, title, body, level);
    if (r === 'hold' || r === 'now') {
      // 定时器对齐「当前窗口起点 + windowMs」（windowEndsIn）：从首条 hold 起算固定 60s 会与
      // 窗口起点错开，边界竞态下开新窗口会覆盖未取走的缓存（模块侧已挂起防丢，对齐后摘要也不再延迟）。
      // 'now'（开新窗口）时旧定时器若还挂着已不对齐新窗口，一并重置
      const old = notifyAggTimers.get(deviceId);
      if (old) clearTimeout(old);
      const t = setTimeout(() => {
        notifyAggTimers.delete(deviceId);
        try { flushDeviceAlerts(deviceId); } catch (e) { logCrash('notify-agg', e); }
      }, Math.max(notifyAgg.windowEndsIn(deviceId), 1));
      if (typeof t.unref === 'function') t.unref();
      notifyAggTimers.set(deviceId, t);
      if (r === 'hold') return;
    }
  }
  notifyUser(title, body, level);
}
/* 聚合窗口到期：把该设备窗口内的告警合并成一条摘要发出（提示音 / Webhook 随摘要按最高等级走一次） */
function flushDeviceAlerts(deviceId) {
  const s = notifyAgg.flushOne(deviceId);
  if (!s) return;
  const parts = Object.keys(s.byKind).map(k => k + (s.byKind[k] > 1 ? '×' + s.byKind[k] : '')).join('、');
  notifyUser('网络拓扑管理软件 · 设备连续告警',
    '告警聚合窗口内 ' + s.count + ' 条告警：' + parts
    + (s.dropped ? '（另有 ' + s.dropped + ' 条超出上限未逐条列出）' : '')
    + '。首条：' + s.firstBody,
    s.level);
}

/** 分级提示音：渲染层用 WebAudio 现场合成（无音频文件、离线可用、CSP 无外链）；
 *  主窗口不可用（已销毁/加载失败）时退回系统提示音，保证告警不至全静音。
 *  多台设备同时告警的合并与节流在渲染层做（见 app.js playAlertSound：按最高等级合并）。 */
function emitAlertSound(level) {
  const st = alertSoundSettings();
  if (!AL.shouldPlay(level, st)) return;
  if (mainWin && !mainWin.isDestroyed()) {
    try {
      mainWin.webContents.send('monitor:alert-sound', { level: AL.normalizeLevel(level), volume: st.volume, ts: Date.now() });
      return;
    } catch (e) { /* 发送失败：走下面的系统提示音兜底 */ }
  }
  try { electronShell.beep(); } catch (e) { /* 提示音失败不阻断通知 */ }
}

/* ---- 系统托盘常驻 ---- */
function rebuildTrayMenu() {
  if (!tray) return;
  /** @type {any[]} */
  const items = [];
  items.push({ label: '监控任务：' + trayJobCount + ' 个', enabled: false });
  items.push({ type: 'separator' });
  items.push({ label: '显示主窗口', click: () => {
    if (mainWin && !mainWin.isDestroyed()) { mainWin.show(); mainWin.focus(); }
  } });
  items.push({ label: '停止全部监控', click: () => { monitor.stopAll(); linkMon.stopAll(); forgetMonitorStateAll(); trayJobCount = 0; rebuildTrayMenu(); } }); // 与 monitor:stopAll IPC 同口径：漏清归并窗口定时器会为已停设备弹离线通知
  items.push({ type: 'separator' });
  items.push({ label: '退出', click: () => { trayQuitting = true; monitor.stopAll(); linkMon.stopAll(); shell.closeAll(); app.quit(); } });
  tray.setContextMenu(Menu.buildFromTemplate(items));
}
function applyTray() {
  if (trayWanted() && !tray) {
    try {
      tray = new Tray(path.join(__dirname, 'icon.png'));
      tray.setToolTip('网络拓扑管理软件（后台监控运行中）');
      tray.on('click', () => { if (mainWin && !mainWin.isDestroyed()) { mainWin.show(); mainWin.focus(); } });
      rebuildTrayMenu();
    } catch (e) { tray = null; }
  } else if (!trayWanted() && tray) {
    try { tray.destroy(); } catch (e) { /* ignore */ }
    tray = null;
  }
}

/* ---- Web Shell 独立窗口（多标签） ---- */
function createShellWindow() {
  if (shellWin && !shellWin.isDestroyed()) {
    if (shellWin.isMinimized()) shellWin.restore();
    shellWin.focus();
    return shellWin;
  }
  shellWin = new BrowserWindow({
    width: 1080,
    height: 720,
    minWidth: 640,
    minHeight: 400,
    autoHideMenuBar: true,
    title: '网络拓扑管理软件 · Web Shell',
    icon: path.join(__dirname, 'icon.png'),
    webPreferences: {
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
      spellcheck: false,
      // 最小暴露面：本窗口只需 Shell 会话/机密加解密/命令助手三类能力
      preload: path.join(__dirname, 'preload-shell.js')
    }
  });
  shellWin.loadFile('shell.html');
  shellWin.removeMenu();
  shellWin.on('closed', () => {
    shellWin = null;
    shellReady = false;
    shellQueue.length = 0;
    pendingTabs.length = 0; // 丢弃未送达的标签消息，避免下次打开出现死标签
    // 录制随窗口终止：owner 指向已销毁的 webContents，不清理的话重开窗口后 append 永远 forbidden，
    // 录制会话僵死（录制文件保留在磁盘，可从「录制历史」继续查看）
    if (shellRecOwner && shellRecOwner.isDestroyed()) { shellRecFile = null; shellRecOwner = null; }
    // 只收 UI 会话：后台监控/备份与 Web Shell 共用同一连接管理器，无差别 closeAll 会把
    // 进行中的监控连接与配置备份一并强断（监控任务随后引发一轮无谓的重连风暴）
    shell.closeAll('monitor');
  });
  shellWin.webContents.once('did-finish-load', () => {
    // 先送达标签消息，再冲刷连接过程中的输出，避免首屏输出丢失
    while (pendingTabs.length) shellWin.webContents.send('shell:newtab', pendingTabs.shift());
    shellReady = true;
    while (shellQueue.length) {
      const [type, id, payload] = shellQueue.shift();
      shellWin.webContents.send(type, id, payload);
    }
  });
  return shellWin;
}

/** 会话事件统一出口：窗口未就绪时先入队，就绪后按序发送。
 *  入队封顶（FIFO 丢最旧）：渲染进程崩溃/加载失败时 did-finish-load 不触发、shellReady 恒 false，
 *  高频终端输出（cat 大文件等）会无限累积撑爆内存——丢最旧保最新，窗口恢复后仍能看到近段输出 */
const SHELL_QUEUE_MAX = 2000;
function emitShell(type, id, payload) {
  if (!shellWin || shellWin.isDestroyed()) return;
  if (!shellReady) {
    if (shellQueue.length >= SHELL_QUEUE_MAX) shellQueue.shift();
    shellQueue.push([type, id, payload]);
    return;
  }
  shellWin.webContents.send(type, id, payload);
}

function openShellTab(info) {
  const win = createShellWindow();
  // 标签消息封顶：群发全选数百设备时上限远超实际标签数，只挡窗口加载异常期的无界堆积
  if (win.webContents.isLoading()) {
    if (pendingTabs.length >= 1024) pendingTabs.shift();
    pendingTabs.push(info);
  }
  else win.webContents.send('shell:newtab', info);
}

// 会话事件 → 只发往 Web Shell 窗口（标签页在那里）
shell.on('output', (id, data) => emitShell('shell:output', id, data));
shell.on('status', (id, info) => emitShell('shell:status', id, info));
shell.on('end', (id, reason) => emitShell('shell:end', id, reason));

// 监控状态只发往主窗口（侧栏标记），不打扰其它窗口
monitor.on('status', (info) => {
  if (mainWin && !mainWin.isDestroyed()) mainWin.webContents.send('monitor:status', info);
  const n = monitor.status().length;
  if (n !== trayJobCount) { trayJobCount = n; if (tray) rebuildTrayMenu(); }
});
// 监控事件历史（供监控中心时间线；主进程保存最近 500 条）
// 归档落盘 monitor-events.json：重启不丢——同链路的在线率(SLA)/容量趋势/取证库都持久化，
// 事件时间线与「未确认」留痕不能独独清零；坏文件如实回落空表从零开始（不覆盖原文件）
const eventArchive = new EventArchive(path.join(app.getPath('userData'), 'monitor-events.json'));
/* 事件时间戳：单调递增且进程内唯一。确认/取消确认（event-ack）按 ts 定位事件，同一毫秒内
 * 连续入账的孪生事件（批量接口状态翻转、链路批量变化）此前会撞同一个 ts，点确认会把备注写到
 * 另一条上。这里保证每次入账严格递增 1ms（跨重启从已加载事件的最大 ts 继续）。 */
let lastEventTs = 0;
function nextEventTs() {
  const now = Date.now();
  lastEventTs = now > lastEventTs ? now : lastEventTs + 1;
  return lastEventTs;
}
const monitorEvents = (() => {
  const ld = loadEvents(eventArchive.file);
  if (ld.error) console.error('事件时间线归档读取失败（从空开始）：', ld.error);
  return ld.events;
})();
for (const ev of monitorEvents) { const t = Number(ev && ev.ts); if (Number.isFinite(t) && t > lastEventTs) lastEventTs = t; }
eventArchive.bind(monitorEvents);
/** 事件时间线入账：level 省略时按事件类型取默认等级（告警等级见 js/alert-level.js） */
function recordMonitorEvent(info, type, detail, level) {
  let name = info.name || '';
  // 兜底：事件未携带设备名时从任务状态表补齐（避免时间线显示 deviceId）
  if (!name && info && info.key) {
    try {
      const it = monitor.status().find(s => s.key === info.key);
      if (it && it.name) name = it.name;
    } catch (e) { /* ignore */ }
  }
  const ev = { ts: nextEventTs(), type: type, level: AL.normalizeLevel(level || levelOf(type)), key: info.key, deviceId: info.deviceId, host: info.host, name: name, detail: detail || '' };
  monitorEvents.push(ev);
  if (monitorEvents.length > 500) monitorEvents.splice(0, monitorEvents.length - 500);
  try { eventArchive.touch(); } catch (e) { logCrash('event-archive', e); } // 防抖落盘（退出 saveNow 兜底）
  // 告警自动取证：只发请求（采集在渲染层，按只读白名单与设备监控凭据），主进程负责落盘与限流
  try { requestEvidence(ev); } catch (e) { logCrash('evidence-request', e); }
}

/* ---- 告警自动取证：触发与限流 ----
 * 只在「需要看现场」的事件上取证；同一设备 10 分钟内最多一次，避免告警风暴时对设备反复登录。
 * 渲染层若关闭自动取证或该设备没有保存凭据，会直接忽略请求（主进程不重复判断设备配置）。 */
const EVIDENCE_TYPES = new Set(['offline', 'alert', 'if-down', 'if-error', 'metric', 'cert', 'http-fail', 'link-down', 'trap', 'syslog-alert', 'reboot', 'compliance', 'deploy-error']);
const evidenceRequestAt = new Map();
function requestEvidence(ev) {
  if (!ev || !EVIDENCE_TYPES.has(ev.type)) return;
  if (ev.level === 'info') return;                 // 提示级（恢复 / 配置变化）不打扰设备
  if (!mainWin || mainWin.isDestroyed()) return;
  const dev = ev.deviceId || ev.key || ev.host;
  if (!dev) return;
  const now = Date.now();
  const last = evidenceRequestAt.get(dev) || 0;
  if (now - last < 10 * 60 * 1000) return;
  if (evidenceRequestAt.size >= 200) {
    const oldest = [...evidenceRequestAt.entries()].sort((a, b) => a[1] - b[1]).slice(0, 50);
    for (const [k] of oldest) evidenceRequestAt.delete(k);
  }
  evidenceRequestAt.set(dev, now);
  mainWin.webContents.send('monitor:evidence-request', {
    eventTs: ev.ts, eventType: ev.type, level: ev.level, detail: ev.detail,
    key: ev.key, deviceId: ev.deviceId, host: ev.host, name: ev.name
  });
}

/* ---- 告警升级（未确认超时升一级重发）：settings.alertSound.escalateMin 分钟（0 关闭）----
 * 挑选口径见 js/alert-level.js 的 pickEscalations（未确认 + 未升级过 + warning 及以上 + 超时，
 * 单轮封顶 5 条；升级条目自身永不入选）。每条升级：① 标记 escalatedAt 防重复 ② 时间线入账
 * （type=alert-escalate，升后的等级）③ 走统一通知出口（系统通知 + 分级提示音 + Webhook 同源）。 */
let escalateBusy = false;
function escalateTick() {
  if (escalateBusy) return; // 上一轮还没跑完（如 Webhook 冷启动慢）就跳过本轮，不堆积
  escalateBusy = true;
  try {
    const min = Number(alertSoundSettings().escalateMin) || 0;
    if (!(min > 0)) return;
    const picks = AL.pickEscalations(monitorEvents, { now: Date.now(), minMinutes: min, minLevel: 'warning', maxPerRun: 5 });
    for (const p of picks) {
      // 同毫秒多条事件时优先取「尚未升级」的那条（blind find 可能命中同 ts 的另一条，
      // 导致真正该升级的事件永不升级）；事件无唯一 id，按 ts + 未认领启发式匹配
      const ev = monitorEvents.find(x => x && x.ts === p.ts && !x.escalatedAt) || monitorEvents.find(x => x && x.ts === p.ts);
      if (ev) ev.escalatedAt = Date.now();
      const name = p.name || p.host || '设备';
      recordMonitorEvent({ key: p.key, deviceId: p.deviceId, host: p.host, name: p.name }, 'alert-escalate',
        `「${name}」的 ${p.type} 告警已 ${p.ageMin} 分钟未确认，升级为「${AL.levelName(p.newLevel)}」重发`, p.newLevel);
      notifyForDevice(p.deviceId, '告警升级：' + name, `${name} 的 ${p.type} 告警已 ${p.ageMin} 分钟未确认，升级为「${AL.levelName(p.newLevel)}」重发。`, p.newLevel);
    }
  } catch (e) {
    logCrash('escalate', e);
  } finally {
    escalateBusy = false;
  }
}
setInterval(escalateTick, 60000).unref(); // 与本文件其余周期任务同口径：不阻止进程退出
// 在线探测状态 → 主窗口；离线/恢复转换时弹系统通知（受 settings.monitorNotify 开关控制）
const lastProbeOk = new Map();      // key -> 上次探测结果
const lastAlertOn = new Map();      // key -> 上次告警状态
const lastAlertPatterns = new Map(); // key -> 上次告警命中关键字集合（新增关键字时再记录事件）
const lastBackupErrAt = new Map();  // key -> 上次备份失败通知时间
const notifyEnabled = () => loadAppSettings().monitorNotify !== false;
function sendMonitor(channel, info) {
  if (mainWin && !mainWin.isDestroyed()) mainWin.webContents.send(channel, info);
}
function notifyUser(title, body, level) {
  // 分级提示音先发（与系统通知是否可用无关）：渲染层合成的音型才算「按等级发声」
  emitAlertSound(level);
  // 告警外发（Webhook）：与系统通知同源同等级，受「最低外发等级」与冷却约束；尽力而为不阻断
  webhookSender.notify(title, body, level);
  try {
    if (!Notification.isSupported()) return;
    // silent 恒为 true：提示音一律由本软件按等级合成——既避免与系统提示音叠加成两声，
    // 也让「禁用声音」是真正的全静音（系统通知音是关不掉的，只能靠 silent 抑制）
    const n = new Notification({ title: title, body: body, silent: true });
    n.on('click', () => { if (mainWin && !mainWin.isDestroyed()) { if (mainWin.isMinimized()) mainWin.restore(); mainWin.focus(); } });
    // 通知对象须保活至事件触发：局部引用可能被 GC，导致通知不显示/点击失效（告警漏报）。
    // 保活集封顶：部分平台 close 事件不可靠（条目永不回收），超限丢弃最旧引用防 Set 无界增长
    if (liveNotifications.size >= 64) { const oldest = liveNotifications.values().next().value; liveNotifications.delete(oldest); }
    liveNotifications.add(n);
    n.on('close', () => liveNotifications.delete(n));
    n.show();
  } catch (e) { /* 通知失败不阻断 */ }
}
const liveNotifications = new Set();

/* ---- 告警依赖抑制（上游失联时归并下游离线通知）----
 * 拓扑邻接表由渲染层推送（拓扑或监控配置变化时，键与监控任务一致：deviceId@host）。
 * 判定窗口：下游离线后先等一个窗口再决定是否通知——各设备探测定时器彼此独立，上游与下游的离线
 * 事件到达顺序是随机的，不设窗口就只能在一半情况下归并成功；窗口也顺带抑制瞬时抖动（窗口内恢复
 * 则两条通知都不发，在线率采样照常记录）。
 * 窗口长度：有「在监控清单里的邻居」时用 ALERT_DEP_WINDOW_MS（值得等上游事件到达再裁决），
 * 否则只用 ALERT_FLAP_WINDOW_MS 做抖动抑制（行为接近旧版）。
 * 注意：不能等到「邻居已判为离线」才延迟——先失败的那台此刻还不知道邻居的情况，
 * 那样会让它跳过窗口直接通知，归并随即失效（实测踩过）。 */
const ALERT_DEP_WINDOW_MS = 8000;
const ALERT_FLAP_WINDOW_MS = 2000;
const pendingOffline = new Map();   // key -> timer（等待窗口内是否出现上游失联）
/* 离线通知被静默/维护窗口吞掉时记名：恢复时若仍带着这个标记，恢复通知一并不发——
 * 否则用户会收到一条没有对应「离线」的凭空「设备恢复」。事件时间线两侧都如实记录 */
const mutedOfflineNotified = new Map(); // key -> true
function mutedNow(deviceId) {
  try { return maintenance.isMuted(deviceId).muted; } catch (e) { return false; }
}
/* 停止监控任务时联动清理按 key 记账的状态：否则残留的归并窗口定时器仍会为已停止的
 * 设备弹「设备离线」通知，Map 残留也会跨任务串状态（stopAll 全清，stop 清单键） */
function forgetMonitorState(key) {
  // key 既可能是完整任务键 deviceId@host，也可能只是 deviceId（渲染层「停止该设备」传的是后者）。
  // 后者必须连带清理该设备所有管理口的状态：只删精确键会留下 deviceId@host 的归并定时器与
  // lastProbeOk/lastAlertPatterns 等，造成「已停止仍补弹离线」「重新启用后漏报」。
  const k = String(key == null ? '' : key);
  const keys = [k];
  if (k && k.indexOf('@') < 0) {
    // 前缀清理必须扫全部状态表：某管理口可能已恢复（pendingOffline 里没有），但 lastProbeOk/
    // lastAlertPatterns 等仍残留该键，只扫 pendingOffline 会漏。
    const seen = new Set(keys);
    for (const map of [pendingOffline, lastProbeOk, lastAlertOn, lastAlertPatterns, lastBackupErrAt, lastBackupChangeAt, lastHttpOk]) {
      for (const kk of map.keys()) { if (kk.startsWith(k + '@') && !seen.has(kk)) { seen.add(kk); keys.push(kk); } }
    }
  }
  for (const kk of keys) {
    const pend = pendingOffline.get(kk);
    if (pend) clearTimeout(pend);
    pendingOffline.delete(kk);
    mutedOfflineNotified.delete(kk);
    lastProbeOk.delete(kk);
    lastAlertOn.delete(kk);
    lastAlertPatterns.delete(kk);
    lastBackupErrAt.delete(kk);
    lastBackupChangeAt.delete(kk);
    lastHttpOk.delete(kk);
    // 归并登记同清：否则根因恢复时会给已停设备补发「仍不可达」的离线通知
    try { alertDeps.forget(kk); } catch (e) { /* ignore */ }
  }
}
function forgetMonitorStateAll() {
  for (const t of pendingOffline.values()) clearTimeout(t);
  pendingOffline.clear(); mutedOfflineNotified.clear();
  lastProbeOk.clear(); lastAlertOn.clear(); lastAlertPatterns.clear();
  lastBackupErrAt.clear(); lastBackupChangeAt.clear(); lastHttpOk.clear();
  try { alertDeps.forgetAll(); } catch (e) { /* ignore */ }
}
function fireOffline(info) {
  pendingOffline.delete(info.key);
  const dep = alertDeps.judgeOffline(info.key);
  // 根因本身处于静默/维护窗口时不得抑制下游：根因通知被吞、下游通知又被归并，两侧都收不到
  const rootMuted = dep.suppress ? mutedNow(String(dep.rootKey).split('@')[0]) : false;
  if (dep.suppress && !rootMuted) {
    alertDeps.noteSuppressed(info.key, dep.rootKey);
    // 只归并通知；事件时间线照常记录并写明归并原因（证据不丢）
    recordMonitorEvent(info, 'offline', '探测失败，设备可能离线（上游 ' + dep.rootName + ' 同时失联，通知已归并）');
    return;
  }
  recordMonitorEvent(info, 'offline', '探测失败，设备可能离线');
  if (notifyEnabled()) {
    if (mutedNow(info.deviceId)) {
      mutedOfflineNotified.set(info.key, true);
      return; // 离线通知被静默吞掉：记名，恢复时不再单发一条凭空的「设备恢复」
    }
    notifyForDevice(info.deviceId, '网络拓扑管理软件 · 设备离线', info.name + '（' + info.host + '）探测失败，设备可能离线', levelOf('offline'));
  }
}
monitor.on('probe', (info) => {
  sendMonitor('monitor:probe', info);
  // failSince 为该轮故障的起始时刻：根因判据「同故障分量里最早失败者」据此裁决（与事件到达顺序无关）
  alertDeps.noteProbe(info.key, info.ok === true ? true : (info.ok === false ? false : undefined), info.failSince);
  const prev = lastProbeOk.get(info.key);
  if (info.ok === false && prev !== false) {
    lastProbeOk.set(info.key, false);
    const win = alertDeps.hasMonitoredNeighbor(info.key) ? ALERT_DEP_WINDOW_MS : ALERT_FLAP_WINDOW_MS;
    const old = pendingOffline.get(info.key);
    if (old) clearTimeout(old);
    pendingOffline.set(info.key, setTimeout(() => { try { fireOffline(info); } catch (e) { logCrash('alertDeps', e); } }, win));
  } else if (info.ok === true && prev === false) {
    lastProbeOk.set(info.key, true);
    const pend = pendingOffline.get(info.key);
    if (pend) {
      // 窗口内自行恢复：离线通知从未发出，恢复通知同样不必发（只留一条事件说明，避免抖动刷屏）
      clearTimeout(pend);
      pendingOffline.delete(info.key);
      recordMonitorEvent(info, 'recovery', '探测一度失败，在通知归并窗口内自行恢复（未打扰）');
    } else {
      const rc = alertDeps.judgeRecover(info.key);
      const agg = rc.aggregate && rc.aggregate.count ? rc.aggregate : null;
      if (rc.suppress) {
        recordMonitorEvent(info, 'recovery', '探测恢复在线（随上游 ' + rc.rootName + ' 恢复，通知已归并）');
      } else {
        // 根因设备恢复时，把随之恢复的下游一并播报（下游各自的恢复通知已被归并，信号不丢）；
        // 仍未恢复的下游如实单列——它们的离线通知此前从未发出，下面按第一条补发
        let tail = '';
        if (agg) {
          const parts = [];
          if (agg.recoveredNames.length) parts.push('已随之恢复 ' + agg.recoveredNames.join('、'));
          if (agg.stillDownNames.length) parts.push('仍不可达 ' + agg.stillDownNames.join('、'));
          tail = '；此前因其失联的 ' + agg.count + ' 台设备' + (parts.length ? '：' + parts.join('；') : '');
        }
        // 离线通知曾在静默期内被吞：恢复通知一并不发（时间线写明两侧均被抑制），下游补发不受影响
        const wasMutedOffline = mutedOfflineNotified.get(info.key);
        if (wasMutedOffline) mutedOfflineNotified.delete(info.key);
        recordMonitorEvent(info, 'recovery', '探测恢复在线' + tail + (wasMutedOffline ? '（离线与恢复通知均在静默期内抑制）' : ''));
        if (notifyEnabled()) {
          if (!wasMutedOffline) {
            notifyForDevice(info.deviceId, '网络拓扑管理软件 · 设备恢复',
              info.name + '（' + info.host + '）已恢复在线' + tail, levelOf('recovery'));
          }
          for (const k of ((agg && agg.stillDownKeys) || [])) {
            const i = k.lastIndexOf('@');
            const devId = i > 0 ? k.slice(0, i) : k;
            const host = i > 0 ? k.slice(i + 1) : '';
            const nm = alertDeps.nameOf(k);
            // 该设备的离线通知此前被归并（从未发出），此处补发是第一条而非重复；同时记入时间线留痕
            recordMonitorEvent({ key: k, deviceId: devId, host, name: nm }, 'offline',
              '仍不可达（此前因 ' + (agg && agg.rootName) + ' 失联，离线通知已归并）');
            // 补发同样受静默/维护窗口约束：被吞时记名（与 fireOffline 同口径），
            // 否则该下游恢复时会发出一条没有对应「离线」的凭空「设备恢复」
            if (mutedNow(devId)) { mutedOfflineNotified.set(k, true); continue; }
            notifyForDevice(devId, '网络拓扑管理软件 · 设备仍不可达',
              nm + (host ? '（' + host + '）' : '') + '仍未恢复在线（此前因 ' + (agg && agg.rootName) + ' 失联未单独通知）', levelOf('offline'));
          }
        }
      }
    }
  } else {
    lastProbeOk.set(info.key, info.ok);
  }
});
monitor.on('alert', (info) => {
  sendMonitor('monitor:alert', info);
  const detail = '输出匹配告警关键字「' + (info.pattern || '') + '」' + (info.matchedText ? '：' + info.matchedText : '');
  if (info.matched) {
    // 首次告警，或命中集合新增关键字（多告警陆续出现）时各记录一条事件
    const cur = (info.patterns || []).filter(Boolean);
    const prev = lastAlertPatterns.get(info.key);
    const added = prev ? cur.filter(p => !prev.includes(p)) : cur;
    if (!prev) {
      lastAlertOn.set(info.key, true);
      lastAlertPatterns.set(info.key, cur);
      recordMonitorEvent(info, 'alert', detail);
      if (notifyEnabled()) notifyForDevice(info.deviceId, '网络拓扑管理软件 · 输出告警', info.name + '（' + info.host + '）' + detail, levelOf('alert'));
    } else if (added.length) {
      lastAlertPatterns.set(info.key, cur);
      recordMonitorEvent(info, 'alert', detail + '（新增 ' + added.join('、') + '）');
      if (notifyEnabled()) notifyForDevice(info.deviceId, '网络拓扑管理软件 · 输出告警', info.name + '（' + info.host + '）' + detail, levelOf('alert'));
    }
  } else if (lastAlertOn.get(info.key) === true) {
    lastAlertOn.set(info.key, false);
    lastAlertPatterns.delete(info.key);
    recordMonitorEvent(info, 'alert-clear', '告警解除');
  }
});
monitor.on('trust', (info) => {
  // 首次连接自动信任主机指纹：安全敏感事件，始终通知用户（不随 monitorNotify 开关关闭；仍受「告警提示音」开关约束）
  notifyUser('网络拓扑管理软件 · 首次信任主机指纹',
    info.name + '（' + info.host + '）首次连接已自动信任指纹 ' + info.fp + '；后续指纹变化将拒绝连接', levelOf('trust'));
});
const lastBackupChangeAt = new Map(); // key -> 上次变更通知时间（节流）
monitor.on('compliance', (info) => {
  sendMonitor('monitor:compliance', info);
  const detail = info.ok
    ? '合规巡检通过（' + info.total + ' 项）'
    : '合规违规 ' + info.failed + '/' + info.total + '：' + (info.items || []).map(i => i.name).join('、');
  recordMonitorEvent(info, 'compliance', detail);
  if (!info.ok && notifyEnabled()) notifyForDevice(info.deviceId, '网络拓扑管理软件 · 配置合规违规', info.name + '（' + info.host + '）' + detail, levelOf('compliance'));
});
monitor.on('sysinfo', (info) => sendMonitor('monitor:sysinfo', info));
// SNMP 性能采样（CPU/内存/sysUpTime）：实时推送监控中心「性能」页
monitor.on('perf', (info) => sendMonitor('monitor:perf', info));
// 设备重启检测（sysUpTime 骤减）：记入事件时间线并弹系统通知
monitor.on('reboot', (info) => {
  sendMonitor('monitor:reboot', info);
  const detail = '设备可能已重启（sysUpTime ' + fmtUptimeTicks(info.prev) + ' → ' + fmtUptimeTicks(info.cur) + '）';
  recordMonitorEvent(info, 'reboot', detail);
  if (notifyEnabled()) notifyForDevice(info.deviceId, '网络拓扑管理软件 · 设备重启', info.name + '（' + info.host + '）' + detail, levelOf('reboot'));
});
// SNMP 接口流量：实时采样推送主窗口；接口 up/down 跳变记入事件时间线并弹通知（接口离线才弹）
monitor.on('iftraffic', (info) => {
  sendMonitor('monitor:iftraffic', info);
  // 容量趋势落盘：内存环形缓冲重启即丢，95th/月报需要跨重启的降采样数据（见 js/capacity-store.js）
  try { capacity.record(info.ts, info.key, info.name, info.host, info.ifs); } catch (e) { /* 采集异常不影响监控 */ }
});
monitor.on('ifstatus', (info) => {
  for (const ch of (info.changes || [])) {
    if (!ch || (ch.to !== 'up' && ch.to !== 'down')) continue;
    recordMonitorEvent(info, ch.to === 'down' ? 'if-down' : 'if-up',
      '接口 ' + ch.name + ' ' + (ch.to === 'down' ? 'DOWN（离线）' : 'UP（恢复）'));
    if (ch.to === 'down' && notifyEnabled()) {
      notifyForDevice(info.deviceId, '网络拓扑管理软件 · 接口离线', info.name + '（' + info.host + '）接口 ' + ch.name + ' DOWN', levelOf('if-down'));
    }
  }
});
// 接口错包告警（ifInErrors/ifOutErrors 速率超阈值）：变化沿记入时间线并弹通知（与指标告警同口径）
monitor.on('if-error', (info) => {
  sendMonitor('monitor:if-error', info);
  recordMonitorEvent(info, info.alerting ? 'if-error' : 'if-error-clear', info.detail || (info.alerting ? '接口错包超阈值' : '接口错包告警解除'));
  if (info.alerting && notifyEnabled()) {
    notifyForDevice(info.deviceId, '网络拓扑管理软件 · 接口错包告警', info.name + '（' + info.host + '）' + (info.detail || ''), levelOf('if-error'));
  }
});
// SSH 指标采样（df/free/loadavg）：实时推送主窗口；阈值告警变化沿记入时间线并弹通知
monitor.on('metric', (info) => sendMonitor('monitor:metric', info));
monitor.on('metric-alert', (info) => {
  sendMonitor('monitor:metric-alert', info);
  const detail = (info.detail || (info.alerting ? '指标超阈值' : '指标告警解除'));
  recordMonitorEvent(info, info.alerting ? 'metric' : 'metric-clear', detail);
  if (info.alerting && notifyEnabled()) {
    notifyForDevice(info.deviceId, '网络拓扑管理软件 · 指标告警', info.name + '（' + info.host + '）' + detail, levelOf('metric'));
  }
});
// HTTP 健康探测：状态沿（失败/恢复）记入时间线并弹通知（与在线探测同口径）
const lastHttpOk = new Map(); // key -> 上次 HTTP 探测结果
monitor.on('http', (info) => {
  sendMonitor('monitor:http', info);
  const prev = lastHttpOk.get(info.key);
  if (info.ok === false && prev !== false) {
    lastHttpOk.set(info.key, false);
    recordMonitorEvent(info, 'http-fail', 'HTTP 探测失败：' + info.url + (info.error ? '（' + info.error + '）' : ''));
    if (notifyEnabled()) notifyForDevice(info.deviceId, '网络拓扑管理软件 · HTTP 探测失败', info.name + '（' + info.host + '）' + info.url + ' 探测失败' + (info.error ? '：' + info.error : ''), levelOf('http-fail'));
  } else if (info.ok === true && prev === false) {
    lastHttpOk.set(info.key, true);
    recordMonitorEvent(info, 'http-ok', 'HTTP 探测恢复：' + info.url + (info.status ? '（HTTP ' + info.status + '）' : ''));
    if (notifyEnabled()) notifyForDevice(info.deviceId, '网络拓扑管理软件 · HTTP 探测恢复', info.name + '（' + info.host + '）' + info.url + ' 已恢复', levelOf('http-ok'));
  } else {
    lastHttpOk.set(info.key, info.ok);
  }
});
// 证书到期阈值变化沿：告警与恢复都记入时间线，告警弹系统通知
monitor.on('cert-alert', (info) => {
  sendMonitor('monitor:cert-alert', info);
  const detail = info.alerting
    ? '证书剩余 ' + info.days + ' 天（阈值 ' + info.threshold + ' 天），到期时间 ' + (info.expire || '未知') + '：' + info.url
    : '证书剩余 ' + info.days + ' 天，已高于告警阈值：' + info.url;
  recordMonitorEvent(info, info.alerting ? 'cert' : 'cert-clear', detail);
  if (info.alerting && notifyEnabled()) {
    notifyForDevice(info.deviceId, '网络拓扑管理软件 · 证书即将到期', info.name + '（' + info.host + '）' + detail, levelOf('cert'));
  }
});
monitor.on('backup', (info) => {
  sendMonitor('monitor:backup', info);
  // 开启了「无变化不新增」且本次内容与上次一致（skipped）：不新增文件，时间线不刷“与上次一致”事件
  if (info.skipped) return;
  // 事件时间线/归档是无条件记录，通知开关只控制弹窗与声音（与 alert/compliance/ifstatus 等处理器同口径）。
  // 此前这里先 `if (!notifyEnabled()) return`，关掉通知后配置变更/备份失败也不会进时间线，
  // 审计、AI 巡检日报与自动取证全部缺证据。
  if (info.ok) {
    if (info.first) recordMonitorEvent(info, 'backup', '首次备份：' + (info.fileName || ''));
    else if (info.changed) recordMonitorEvent(info, 'backup-change', '配置有变化（+' + (info.added || 0) + '/-' + (info.removed || 0) + ' 行）' + (info.summary ? '：' + info.summary : '') + '　' + (info.fileName || ''));
    else recordMonitorEvent(info, 'backup', '与上次一致：' + (info.fileName || ''));
    if (info.changed && notifyEnabled()) {
      const now = Date.now();
      const last = lastBackupChangeAt.get(info.key) || 0;
      if (now - last > 30 * 60 * 1000) {
        lastBackupChangeAt.set(info.key, now);
        notifyForDevice(info.deviceId, '网络拓扑管理软件 · 配置变更',
          info.name + '（' + info.host + '）配置与上次备份不同（+' + (info.added || 0) + '/-' + (info.removed || 0) + ' 行）' + (info.summary ? '：' + info.summary : ''), levelOf('backup-change'));
      }
    }
  } else {
    recordMonitorEvent(info, 'backup-error', (info.error || '备份失败'));
    if (notifyEnabled()) {
      const now = Date.now();
      const prevErr = lastBackupErrAt.get(info.key) || 0;
      if (now - prevErr > 10 * 60 * 1000) {
        lastBackupErrAt.set(info.key, now);
        notifyForDevice(info.deviceId, '网络拓扑管理软件 · 配置备份失败', info.name + '（' + info.host + '）：' + (info.error || '未知错误'), levelOf('backup-error'));
      }
    }
  }
});

/* ================= 端到端链路连通性监测（调度器 js/link-monitor.js + 本进程注入的探测实现） =================
 * 分层：拓扑与任务由渲染层用 js/link-path.js 算好后送来（段/目标地址），主进程只管
 * 「按间隔发包 → 状态机 → 事件」；本机探测用 link-monitor 的内置实现（diag 的判定口径），
 * 设备侧探测复用 Shell 的一次性会话——凭据要么给统一凭据库的 credId，要么给监控配置的明文快照
 * （只在主进程内存里，与 monitor:start 同一条口径，不落盘）。 */
const linkMon = new LinkMonitor({
  probes: {
    /** 段起点设备上执行 ping：命令由 link-path.probeCommand 按厂家生成（见该模块 VENDOR_PING） */
    device: async (seg, task, o) => {
      const cred = credPatchOf({ credId: seg.from.credId });
      if (!cred.ok) return { ok: null, latencyMs: null, raw: '', error: cred.error };
      const p = cred.patch || {};
      const conn = {
        host: seg.from.host,
        port: seg.from.port || p.port || '',
        protocol: seg.from.protocol || p.protocol || '',
        username: seg.from.username || p.username || '',
        password: seg.from.password || p.password || '',
        privateKey: seg.from.privateKey || p.privateKey || '',
        keyPassphrase: seg.from.keyPassphrase || p.keyPassphrase || '',
        preCmd: seg.from.preCmd || p.preCmd || '',
        expectFp: pinnedFpOf(seg.from.host, seg.from.port || p.port || '', seg.from.expectFp || '')
      };
      let r = null;
      try {
        r = await shell.runOneShot(Object.assign({}, conn, {
          commands: [o.command],
          waitMs: 1500,
          cmdTimeoutMs: Math.max(4000, (o.timeoutMs || 3000) + 3000),
          readyTimeoutMs: 12000
        }));
      } catch (e) {
        return { ok: null, latencyMs: null, raw: '', error: String((e && e.message) || e) };
      }
      if (!r || !r.ok) return { ok: null, latencyMs: null, raw: '', error: (r && r.error) || '设备会话建立失败' };
      const text = String(((r.outputs || [])[0] || {}).text || '');
      // 判定与「在线探测/诊断工具箱」同一口径；判不出来就返回 null（不改链路状态，见 link-path 头注）
      const stats = parsePingStats(text);
      let ok = stats ? pingEvidenceAlive(text, stats, seg.target) : null;
      if (ok === null) ok = LP.judgeProbeText(text, seg.target);
      return { ok: ok, latencyMs: LP.parseProbeLatency(text), raw: text.slice(0, 400), error: ok === null ? '未能从设备回显判定（命令语法/权限/输出格式不匹配？）' : '' };
    }
  }
});
/** 链路状态变化的中文描述（事件时间线与通知共用） */
function linkEventDetail(info, down) {
  const where = info.kind === 'path' ? '端到端路径' : '链路';
  const view = info.mode === 'device' ? '设备视角' : '本机视角';
  if (down) {
    const at = (info.brokenAt != null && info.segments && info.segments[info.brokenAt])
      ? '；断点：第 ' + (info.brokenAt + 1) + ' 段 ' + (info.segments[info.brokenAt].fromName || '') + ' → ' + (info.segments[info.brokenAt].target || '')
      : '';
    const why = info.lastError ? '（' + info.lastError + '）' : '';
    return where + '中断：' + info.name + at + why + '（' + view + '）';
  }
  return where + '恢复：' + info.name + (info.latencyMs != null ? '；往返时延 ' + info.latencyMs + 'ms' : '') + '（' + view + '）';
}
linkMon.on('result', (info) => { try { sendMonitor('link:result', info); } catch (e) { logCrash('linkMon', e); } });
linkMon.on('state', (info) => {
  sendMonitor('link:state', info);
  if (info.reason === 'started' || info.reason === 'stopped') return;   // 启停不是链路事件
  if (!info.event) return;
  const down = info.event === 'link-down';
  const detail = linkEventDetail(info, down);
  const src = { key: 'link:' + info.key, deviceId: info.deviceId || '', host: info.host || '', name: info.name || '' };
  recordMonitorEvent(src, info.event, detail, levelOf(info.event));
  if (!notifyEnabled()) return;
  const title = '网络拓扑管理软件 · ' + (down ? '链路中断' : '链路恢复');
  const body = detail;
  if (info.deviceId) notifyForDevice(info.deviceId, title, body, levelOf(info.event));
  else notifyUser(title, body, levelOf(info.event));
});

/* ---- Web Shell 会话录制（JSONL 录像：{t, dir, d} 每行一条；渲染层缓冲批量追加） ---- */
const SHELL_REC_RE = /^rec_\d{8}_\d{6}(?:_\d+)?\.ntrec\.jsonl$/;
let shellRecFile = null; // 当前录制文件全路径（null = 未在录制；全局单文件）
let shellRecOwner = null; // 发起录制的 webContents：append/stop 只接受同一来源，防另一窗口注入伪造录像行
function shellRecDir() { return path.join(app.getPath('userData'), 'shell-recordings'); }
ipcMain.handle('shell:record-start', (e) => {
  if (!shellWinSender(e)) return { ok: false, error: 'forbidden' };
  if (shellRecFile) return { ok: true, name: path.basename(shellRecFile), existed: true };
  try {
    fs.mkdirSync(shellRecDir(), { recursive: true });
    const d = new Date();
    const p2 = (n) => String(n).padStart(2, '0');
    const base = 'rec_' + d.getFullYear() + p2(d.getMonth() + 1) + p2(d.getDate()) + '_' + p2(d.getHours()) + p2(d.getMinutes()) + p2(d.getSeconds());
    let name = base + '.ntrec.jsonl';
    for (let i = 2; fs.existsSync(path.join(shellRecDir(), name)); i++) name = base + '_' + i + '.ntrec.jsonl';
    shellRecFile = path.join(shellRecDir(), name);
    shellRecOwner = e.sender;
    fs.writeFileSync(shellRecFile, JSON.stringify({ t: 0, dir: 'meta', d: { startedAt: Date.now() } }) + '\n', 'utf8');
    return { ok: true, name };
  } catch (err) { shellRecFile = null; shellRecOwner = null; return { ok: false, error: String((err && err.message) || err) }; }
});
ipcMain.handle('shell:record-append', (e, p) => {
  if (!shellWinSender(e)) return { ok: false, error: 'forbidden' };
  if (!shellRecFile) return { ok: false, error: '未在录制中' };
  // 只接受发起录制的那一个窗口：会话录像属审计证据，别窗口（含被注入的主窗）不得追加伪造行
  if (shellRecOwner && e.sender !== shellRecOwner) return { ok: false, error: 'forbidden' };
  const lines = String((p && p.lines) || '');
  if (!lines || lines.length > 1024 * 1024) return { ok: false, error: '录制数据为空或过大' };
  // 凭据打码（与 shell 审计日志同口径，双重覆盖）：
  // ① 精确串：当前活跃会话的明文口令（录像只录输出方向，但设备未关回显/恶意回显时明文口令仍会出现；
  //    口令含 JSON 转义字符时两种形态一并替换，替换串为纯 ASCII 不破坏结构）；
  // ② 关键字：`enable password X`、`snmp-agent community Y`、`snmp-server user … auth sha Z priv aes W`
  //    这类**配置行内**凭据不会等于会话口令，必须逐行过 maskSecretLine——审计日志（shell.js 的 _logSessionChunk）
  //    正是这么做的，录像此前只做 ①，导致口令明文落进可回放/可导出的 JSONL。
  // 逐行 JSON 解析后只对 d 字段打码再序列化，避免把正则替换直接作用在 JSON 文本上而破坏转义结构。
  const masks = shell.activeSecretMasks();
  const maskOne = (s) => {
    let out = String(s);
    for (const pw of masks) {
      if (!pw) continue;
      out = out.split(pw).join('******');
      let esc = null; try { esc = JSON.stringify(pw); } catch (e2) { esc = null; }
      if (esc && esc.length >= 4) { const inner = esc.slice(1, -1); if (inner !== pw) out = out.split(inner).join('******'); }
    }
    return out.split('\n').map((l) => maskSecretLine(l).text).join('\n');
  };
  const safe = lines.split('\n').map((ln) => {
    if (!ln) return ln;
    let rec;
    try { rec = JSON.parse(ln); } catch (e) { return ''; } // 非法 JSONL 行直接丢弃（渲染层只会写合法 JSON）
    if (rec && typeof rec === 'object' && typeof rec.d === 'string') rec.d = maskOne(rec.d);
    return JSON.stringify(rec);
  }).filter((ln) => ln).join('\n');
  if (!safe) return { ok: true, dropped: true };
  try { fs.appendFileSync(shellRecFile, safe.endsWith('\n') ? safe : safe + '\n', 'utf8'); return { ok: true }; }
  catch (err) { return { ok: false, error: String((err && err.message) || err) }; }
});
ipcMain.handle('shell:record-stop', (e) => {
  if (!shellWinSender(e)) return { ok: false, error: 'forbidden' };
  if (shellRecOwner && e.sender !== shellRecOwner) return { ok: false, error: 'forbidden' };
  const f = shellRecFile;
  shellRecFile = null;
  shellRecOwner = null;
  return { ok: true, name: f ? path.basename(f) : null };
});
ipcMain.handle('shell:record-list', (e) => {
  if (!shellSender(e)) return { ok: false, error: 'forbidden' };
  try {
    const dir = shellRecDir();
    const items = (fs.readdirSync(dir) || [])
      .filter(n => SHELL_REC_RE.test(n))
      // 逐项容错（与 monitor:logs-tree 口径一致）：readdir 与 lstat 之间文件被外部删除时，
      // 单条 ENOENT 不能让整个列表被外层 catch 吞成空
      .map(n => { try { const st = fs.lstatSync(path.join(dir, n)); if (!st.isFile()) return null; return { name: n, size: st.size, at: st.mtimeMs }; } catch (e2) { return null; } })
      .filter(Boolean)
      .sort((a, b) => b.at - a.at);
    return { ok: true, items };
  } catch (err) { return { ok: true, items: [] }; }
});
ipcMain.handle('shell:record-read', (e, p) => {
  if (!shellSender(e)) return { ok: false, error: 'forbidden' };
  const name = String((p && p.name) || '');
  if (!SHELL_REC_RE.test(name)) return { ok: false, error: '非法的录像文件名' };
  const full = path.join(shellRecDir(), name);
  if (!full.startsWith(path.resolve(shellRecDir()) + path.sep)) return { ok: false, error: 'forbidden' };
  try {
    const st = fs.lstatSync(full);
    if (!st.isFile() || st.size > 32 * 1024 * 1024) return { ok: false, error: '录像文件过大' };
    return { ok: true, content: fs.readFileSync(full, 'utf8') };
  } catch (err) { return { ok: false, error: '录像读取失败' }; }
});
ipcMain.handle('shell:record-delete', (e, p) => {
  if (!shellSender(e)) return { ok: false, error: 'forbidden' };
  const name = String((p && p.name) || '');
  if (!SHELL_REC_RE.test(name)) return { ok: false, error: '非法的录像文件名' };
  const full = path.join(shellRecDir(), name);
  if (!full.startsWith(path.resolve(shellRecDir()) + path.sep)) return { ok: false, error: 'forbidden' };
  try { fs.unlinkSync(full); return { ok: true }; }
  catch (err) { return { ok: false, error: String((err && err.code) || err) }; }
});

function createWindow() {
  mainWin = new BrowserWindow({
    width: 1600,
    height: 950,
    minWidth: 1024,
    minHeight: 640,
    autoHideMenuBar: true,
    title: '网络拓扑管理软件',
    icon: path.join(__dirname, 'icon.png'),
    webPreferences: {
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
      spellcheck: false,
      preload: path.join(__dirname, 'preload.js')
    }
  });
  mainWin.loadFile('index.html');
  mainWin.removeMenu();
  // 托盘常驻：关闭按钮 = 最小化到托盘（后台监控继续）；退出走托盘菜单或设置关闭
  mainWin.on('close', (e) => {
    if (trayEnabled() && !trayQuitting) {
      e.preventDefault();
      mainWin.hide();
      if (tray && tray.displayBalloon) { try { tray.displayBalloon({ title: '网络拓扑管理软件 已最小化到托盘', content: '后台监控仍在运行，点击托盘图标可恢复主窗口' }); } catch (err) { /* ignore */ } }
    }
  });
  mainWin.on('closed', () => { mainWin = null; });
}

/* ---- 设备管理 Web 页独立窗口（多标签） ---- */
function createWebWindow() {
  if (webWin && !webWin.isDestroyed()) {
    if (webWin.isMinimized()) webWin.restore();
    webWin.focus();
    return webWin;
  }
  webWin = new BrowserWindow({
    width: 1180,
    height: 780,
    minWidth: 720,
    minHeight: 480,
    autoHideMenuBar: true,
    title: '网络拓扑管理软件 · 设备管理页',
    icon: path.join(__dirname, 'icon.png'),
    webPreferences: {
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
      spellcheck: false,
      webviewTag: true, // 标签页内嵌浏览器视图
      // 最小暴露面：该窗口只承载设备页消息桥（topoWeb），不挂 Shell/监控/备份等主进程能力
      preload: path.join(__dirname, 'preload-webview.js')
    }
  });
  webWin.loadFile('webview.html');
  webWin.removeMenu();
  webWin.on('closed', () => {
    webWin = null;
    webReady = false;
    pendingWebTabs.length = 0;
    certQueue.length = 0; // 丢弃未送达的证书告警
    for (const rec of pendingCert.values()) { try { rec.callback(false); } catch (e) { /* ignore */ } }
    pendingCert.clear();
  });
  webWin.webContents.once('did-finish-load', () => {
    while (pendingWebTabs.length) webWin.webContents.send('web:newtab', pendingWebTabs.shift());
    webReady = true;
    while (certQueue.length) webWin.webContents.send('web:cert-error', certQueue.shift());
  });
  // 设备页面 window.open 弹窗 → 转为本窗口新标签（必须在加载前安装）
  webWin.webContents.on('did-attach-webview', (e, guest) => {
    try {
      guest.setWindowOpenHandler(({ url }) => {
        // 仅放行 http/https，避免设备页面弹出 file:/javascript: 等危险地址
        if (/^https?:\/\//i.test(url) && webWin && !webWin.isDestroyed()) webWin.webContents.send('web:newtab', { url });
        return { action: 'deny' };
      });
    } catch (err) { /* ignore */ }
  });
  return webWin;
}

/** 证书告警统一出口：窗口未就绪先入队；无窗口则直接拒绝该请求。
 *  队列封顶（FIFO 拒最旧）：设备页持坏证书自动重连且窗口长时间未就绪时，certQueue 与挂起的
 *  Chromium 请求句柄会无限累积——与 pendingCert 的 32 上限同思路，超限先拒最旧的等待项 */
const CERT_QUEUE_MAX = 64;
function emitCertError(info) {
  if (!webWin || webWin.isDestroyed()) {
    const rec = pendingCert.get(info.id);
    if (rec) { pendingCert.delete(info.id); rec.callback(false); }
    return;
  }
  if (!webReady) {
    if (certQueue.length >= CERT_QUEUE_MAX) {
      const oldest = certQueue.shift();
      const rec = oldest ? pendingCert.get(oldest.id) : null;
      if (oldest) pendingCert.delete(oldest.id);
      if (rec) { try { rec.callback(false); } catch (e) { /* ignore */ } }
    }
    certQueue.push(info);
    return;
  }
  webWin.webContents.send('web:cert-error', info);
}

function openWebTab(info) {
  const win = createWebWindow();
  if (win.webContents.isLoading()) {
    if (pendingWebTabs.length >= 256) pendingWebTabs.shift();
    pendingWebTabs.push(info);
  }
  else win.webContents.send('web:newtab', info);
}

/* ---- IPC 安全辅助 ---- */
function isHttpUrl(u) {
  try { const p = new URL(u).protocol; return p === 'http:' || p === 'https:'; } catch (e) { return false; }
}

/* ---- 机密落盘（FTP 服务口令、Trap v3 口令、Webhook 加签密钥、AI Key 等 settings.json 内容）：
 *   safeStorage 加密，前缀 enc1: 标记密文。
 *   **加密不可用时拒存该字段（返回空串）并让调用方如实报错**——绝不退化成明文落盘：
 *   本机其他用户、备份工具与同步盘都能读到 settings.json 明文。此处与统一凭据库
 *   （credential-store 加密不可用即拒存并告警）保持同一口径。 */
const ENC_PREFIX = 'enc1:';
/** 系统加密是否可用（DPAPI / 密钥环）。不可用时所有口令类字段一律拒存 */
function secretsEncryptable() {
  try {
    const { safeStorage } = require('electron');
    return !!(safeStorage && safeStorage.isEncryptionAvailable());
  } catch (e) { return false; }
}
/** 拒存口令时的统一提示（界面据此提示用户，不静默丢字段） */
const SECRET_STORE_ERR = '系统加密不可用（缺少 DPAPI / 系统密钥环），口令未保存——请先在系统层启用密钥环后重试';
function encryptSecretValue(text) {
  try {
    const { safeStorage } = require('electron');
    if (!safeStorage || !safeStorage.isEncryptionAvailable()) return '';   // 拒存：不落明文
    return ENC_PREFIX + safeStorage.encryptString(String(text)).toString('base64');
  } catch (e) { return ''; }
}
function decryptSecretValue(value) {
  const v = String(value == null ? '' : value);
  if (v.indexOf(ENC_PREFIX) !== 0) return v;
  try {
    const { safeStorage } = require('electron');
    if (!safeStorage || !safeStorage.isEncryptionAvailable()) return '';
    return safeStorage.decryptString(Buffer.from(v.slice(ENC_PREFIX.length), 'base64')) || '';
  } catch (e) { return ''; }
}

/* ---- 统一凭据库（监控 ▾ 凭据库…）：设备访问凭据集中管理，口令经 safeStorage 密文落盘 ----
 * 与 settings.json 的「加密不可用则原样落盘」不同，凭据库**不允许退化成明文**：
 * 适配器在加密不可用时返回空串，由 CredentialStore 拒存口令并回报「口令未保存」告警。
 * 渲染层只拿得到元数据（hasPassword 布尔）与 id，明文只在主进程内解密后交给会话/下发管道。 */
const credStore = new CredentialStore(path.join(app.getPath('userData'), 'credentials'), {
  encrypt: (text) => {
    try {
      const { safeStorage } = require('electron');
      if (!safeStorage || !safeStorage.isEncryptionAvailable()) return '';
      return ENC_PREFIX + safeStorage.encryptString(String(text)).toString('base64');
    } catch (e) { return ''; }
  },
  decrypt: (cipher) => decryptSecretValue(cipher)
});

/** 把渲染层给出的「凭据标识」解析成可连接参数（明文只在主进程内存在，不跨 IPC 回渲染层）。
 *  显式 credId 优先；解析失败即如实报错——不静默回退成默认/匿名账号，否则排障方向会被带偏。
 *  协议与端口：调用方显式给了就以调用方为准（面板上用户看得见也改得动），否则取凭据档案里的值。 */
function credPatchOf(p) {
  const id = p && p.credId;
  if (!id) return { ok: true, patch: {} };
  const r = credStore.resolve(String(id));
  if (!r.ok) return { ok: false, error: '凭据不可用：' + (r.error || '') };
  const c = r.cred;
  // 解密失败（DPAPI 密钥随换机/重装变化）：明文口令为空还继续连接只会一路认证失败，
  // 把原因如实带回调用方（连接错误信息里可见），排障方向不被「密码错误」带偏
  if (r.warn && !(c.password || c.privateKey)) return { ok: false, error: '凭据不可用：' + r.warn };
  const patch = { username: c.username, password: c.password, privateKey: c.privateKey, keyPassphrase: c.keyPassphrase };
  // 前置命令：调用方显式给了就以调用方为准（配置下发面板上那条前置命令是变更计划的一部分，不该被档案悄悄换掉）
  if (c.preCmd && !(p && p.preCmd)) patch.preCmd = c.preCmd;
  if (!(p && p.protocol)) patch.protocol = c.protocol;
  if (!(p && p.port)) patch.port = c.port;
  return { ok: true, patch };
}

/* ---- 凭据库跨主机闸门 ----
 * credId 解析出的是明文口令/私钥。渲染层一旦被注入，就可能拿它连任意 host 把口令送给对方，
 * 而无人值守路径（监控/一次性采集/下发）对未知主机还会自动信任指纹，等于「凭据 → 任意主机」
 * 一条直通链路。这里加一道**主进程原生对话框**确认：内容由主进程拼装（主机/档案名不受渲染层控制），
 * 同一 host:port 本会话批准一次即记名；批量发现/巡检可一次批准本会话全部，避免逐台弹窗。
 * 已钉扎主机（Web Shell 首连确认过）与手填口令路径不弹窗，行为不变。 */
const credHostApproved = new Set();
let credHostApproveAll = false;
function credHostKey(host, port) {
  const p = parseInt(port, 10);
  return String(host || '').trim().toLowerCase() + ':' + ((p > 0 && p <= 65535) ? p : 22);
}
async function ensureCredHost(p, purpose) {
  const credId = String((p && p.credId) || '').trim();
  if (!credId) return { ok: true };
  const host = String((p && p.host) || '').trim();
  if (!host) return { ok: false, error: '缺少管理地址' };
  let port = parseInt(p && p.port, 10) || 0;
  if (!port) {
    // 凭据库可能指定了协议端口：确认框与批准记名要用同一个 host:port，否则会按默认 22 记名而实际连 2222
    try { const rr = credStore.resolve(credId); if (rr && rr.ok && parseInt(rr.cred && rr.cred.port, 10) > 0) port = parseInt(rr.cred.port, 10); } catch (err) { /* ignore */ }
  }
  if (monitor.isTrustedHost(host, port)) return { ok: true };
  if (credHostApproveAll || credHostApproved.has(credHostKey(host, port))) return { ok: true };
  if (!mainWin || mainWin.isDestroyed()) return { ok: false, error: '未信任主机且无窗口可确认，已拒绝使用凭据库' };
  let name = '';
  try { const l = credStore.list(); const it = ((l && l.items) || []).find(x => x && x.id === credId); name = it ? String(it.name || '') : ''; } catch (err) { /* 取不到名字不影响确认 */ }
  const shown = host + (port ? ':' + port : '');
  let resp = { response: 0 };
  try {
    resp = await dialog.showMessageBox(mainWin, {
      type: 'warning',
      noLink: true,
      buttons: ['取消', '仅本次允许', '本会话允许全部'],
      defaultId: 0,
      cancelId: 0,
      title: '使用凭据库连接未信任主机',
      message: '即将用凭据库档案' + (name ? '「' + name + '」' : '') + '连接 ' + shown + '（' + purpose + '）。',
      detail: '该主机尚未确认过 SSH 指纹。若不是你正在管的设备请点「取消」——口令可能被发往未知主机。\n确认后本次连接会记住该主机指纹（后续指纹变化即拒连）。'
    });
  } catch (err) { return { ok: false, error: '确认对话框打开失败，已拒绝使用凭据库' }; }
  if (resp && resp.response === 2) { credHostApproveAll = true; return { ok: true }; }
  if (resp && resp.response === 1) { credHostApproved.add(credHostKey(host, port)); return { ok: true }; }
  return { ok: false, error: '已取消：未信任主机 ' + shown + ' 不允许使用凭据库档案' };
}

/* ---- Web Shell IPC ---- */
/** 渲染层提交的 expectFp 只接受「该 host:port 已钉扎的指纹」。
 *  expectFp 的语义是"复用已信任指纹做严格比对"，不是"自行指定要信任哪把钥匙"——
 *  若放任渲染层自造，被注入的渲染层可拿凭据库里的 credId 把口令送往任意主机并短路 TOFU
 *  （shell.js 的 makeVerifier 在有 expectFp 时完全不查信任库）。不匹配/主机未钉扎时返回空串，
 *  交回信任门：首连人工确认或钉扎变化即拒。 */
function pinnedFpOf(host, port, fp) {
  const f = String(fp == null ? '' : fp).trim();
  if (!f) return '';
  let v = null;
  try { v = monitor.verifyFingerprint(host, port); } catch (e) { v = null; }
  return (v && v.ok && !v.first && v.fp === f) ? f : '';
}
/** 一次性会话/下发载荷的指纹字段净化：目标与跳板各自只保留已钉扎值 */
function sanitizeExpectFp(p) {
  if (!p || typeof p !== 'object') return p;
  if (p.expectFp) p.expectFp = pinnedFpOf(p.host, p.port, p.expectFp);
  if (p.jump && typeof p.jump === 'object' && p.jump.expectFp) {
    p.jump = Object.assign({}, p.jump, { expectFp: pinnedFpOf(p.jump.host, p.jump.port, p.jump.expectFp) });
  }
  return p;
}
/** Shell 相关 IPC 仅允许主窗口与 Shell 窗口调用（两窗口都加载同一 preload） */
function shellSender(e) {
  return !!(e && e.sender && (
    (mainWin && !mainWin.isDestroyed() && e.sender === mainWin.webContents) ||
    (shellWin && !shellWin.isDestroyed() && e.sender === shellWin.webContents)
  ));
}
/** 仅 Web Shell 窗口：会话录像（审计证据）的**写入**通道专用。
 *  recordStart/append/stop 若沿用 shellSender（主窗口也算合法），被注入的主窗口可以自行
 *  recordStart 成为 owner，再 recordAppend 凭空写入一条合法命名的录像——审计证据的完整性
 *  就没有保证了。录像 UI 只存在于 shell-ui.js（app.js 对 record* 调用数为 0），收紧无功能损失。 */
function shellWinSender(e) {
  return !!(e && e.sender && shellWin && !shellWin.isDestroyed() && e.sender === shellWin.webContents);
}
ipcMain.handle('web:cert-allow', (e, payload) => {
  if (!webWin || webWin.isDestroyed() || e.sender !== webWin.webContents) return { ok: false, error: 'forbidden' };
  const rec = pendingCert.get(payload && payload.id);
  if (!rec) return { ok: false, error: '请求已过期' };
  pendingCert.delete(payload.id);
  // 记住的是「主机 + 证书指纹」：同主机指纹变化后仍需重新确认（防证书被替换的中间人）
  if (payload.allow && payload.remember && rec.fp) allowedCerts.set(rec.host, rec.fp);
  rec.callback(!!payload.allow);
  return { ok: true };
});
ipcMain.handle('web:open', (e, opts) => {
  // 仅主窗口可发起（设备右键菜单），防其它渲染层向设备页窗口注入标签
  if (!mainWin || mainWin.isDestroyed() || e.sender !== mainWin.webContents) return { ok: false, error: 'forbidden' };
  opts = opts || {};
  const url = String(opts.url || '').trim();
  if (!isHttpUrl(url)) return { ok: false, error: 'URL 必须以 http:// 或 https:// 开头' };
  if (url.length > 2048) return { ok: false, error: 'URL 过长' };
  openWebTab({ url, title: String(opts.title || url).slice(0, 80) });
  return { ok: true };
});
/* ---- 界面缩放（显示 ▾ 界面缩放）：只允许主窗口调整，范围 80%~150% ----
 * 用 webContents zoom 而不是 CSS zoom：固定遮罩、弹窗与画布坐标都保持同一缩放口径。 */
ipcMain.handle('ui:set-zoom', (e, factor) => {
  if (!mainWin || mainWin.isDestroyed() || e.sender !== mainWin.webContents) return { ok: false, error: 'forbidden' };
  const f = Number(factor);
  if (!(f >= 0.8 && f <= 1.5)) return { ok: false, error: '缩放范围 80%~150%' };
  mainWin.webContents.setZoomFactor(f);
  return { ok: true, factor: f };
});
ipcMain.handle('ui:get-zoom', (e) => {
  if (!mainWin || mainWin.isDestroyed() || e.sender !== mainWin.webContents) return { ok: false, error: 'forbidden' };
  return { ok: true, factor: mainWin.webContents.getZoomFactor() };
});
ipcMain.handle('shell:connect', (e, opts) => {
  if (!shellSender(e)) return { ok: false, error: 'forbidden' };
  opts = sanitizeExpectFp(Object.assign({}, opts || {}));
  // 会话归属只能由主进程内部决定：渲染层自封 owner='monitor' 可绕开 MAX_UI_SESSIONS 上限，
  // 且这些会话 shell:close 关不掉、Shell 窗口关闭也不回收（socket 与口令副本滞留）。
  opts.owner = 'ui';
  const r = shell.connect(opts);
  if (r.ok) {
    const host = String(opts.host || '').trim();
    const proto = String(opts.protocol || 'ssh').toUpperCase();
    // 会话元数据随标签下发：群发/快捷按钮的 {ip}/{hostname}/{port}/{user} 变量替换用。
    // pwdEnc/jumpPwdEnc 为 DPAPI 密文（渲染层加密后透传），供 Shell 窗口「标签恢复」保存，
    // 不含任何明文凭据。
    const tabInfo = {
      sid: r.id,
      title: String(opts.title || host).slice(0, 256) + ' · ' + proto + ' ' + host + ':' + (opts.port || (proto === 'TELNET' ? 23 : 22)),
      host: host.slice(0, 256),
      port: String(opts.port || (proto === 'TELNET' ? 23 : 22)),
      protocol: proto.toLowerCase(),
      username: String(opts.username || '').slice(0, 128),
      deviceName: String(opts.title || '').slice(0, 256),
      encoding: opts.encoding === 'gbk' ? 'gbk' : 'utf8'
    };
    if (typeof opts.pwdEnc === 'string' && opts.pwdEnc && opts.pwdEnc.length <= 8192) tabInfo.pwdEnc = opts.pwdEnc;
    if (typeof opts.jumpPwdEnc === 'string' && opts.jumpPwdEnc && opts.jumpPwdEnc.length <= 8192) tabInfo.jumpPwdEnc = opts.jumpPwdEnc;
    if (opts.jump && typeof opts.jump === 'object' && String(opts.jump.host || '').trim()) {
      tabInfo.jump = {
        host: String(opts.jump.host).trim().slice(0, 256),
        port: String(opts.jump.port == null ? '' : opts.jump.port).replace(/\D/g, '').slice(0, 5),
        username: String(opts.jump.username == null ? '' : opts.jump.username).trim().slice(0, 128)
      };
    }
    openShellTab(tabInfo);
  }
  return r;
});
ipcMain.handle('shell:trust', (e, p) => {
  if (!shellWin || shellWin.isDestroyed() || e.sender !== shellWin.webContents) return { ok: false, error: 'forbidden' };
  // port 透传：指纹确认按 host:port 粒度放行（用户只核对过该端口的指纹，同主机其它端口的排队握手保持等待）
  return { ok: shell.trustFingerprint(String((p && p.host) || ''), !!(p && p.trust), null, p && p.port) };
});
ipcMain.handle('shell:reconnect', (e, p) => {
  // 会话断开后原地重连：用保存的建连参数重建同一 sid 的会话（不新开标签，前端终端复用）
  if (!shellSender(e)) return { ok: false, error: 'forbidden' };
  const sid = String((p && p.id) || '');
  if (!/^s\d+$/.test(sid)) return { ok: false, error: '无效会话' };
  // 只允许重连 Web Shell 自己的 ui 会话：与 shell:data/resize/close 的归属校验同口径，
  // 防被注入的窗口强制重连后台监控/采集会话（打断备份、重复 bootstrap）
  if (!shellUiSession(sid)) return { ok: false, error: 'forbidden' };
  return shell.reconnect(sid);
});
/** IPC 的 shell:data/resize/close 只允许操作 Web Shell 窗口自己的 UI 会话。
 *  监控/独立采集会话（owner='monitor'）的输出与 id 会广播给 Shell 窗，若不加归属校验，
 *  被注入的 Shell 窗渲染层可向正在运行的后台监控/备份连接注入命令（越过监控 readOnly 语义）或掐断连接。 */
const shellUiSession = (id) => shell.ownerOf(id) === 'ui';
ipcMain.on('shell:data', (e, id, data) => {
  if (!shellSender(e) || !shellUiSession(id)) return;
  if (typeof data !== 'string') return; // 仅接受字符串：防非字符串绕过限长并致流写入崩溃
  if (data.length > 1024 * 1024) return; // 防超大粘贴/异常数据
  shell.write(id, data);
});
ipcMain.on('shell:resize', (e, id, cols, rows) => { if (shellSender(e) && shellUiSession(id)) shell.resize(id, cols, rows); });
ipcMain.on('shell:close', (e, id) => { if (shellSender(e) && shellUiSession(id)) shell.close(id); });
/* AI 命令闸门：对命令清单做主进程权威裁决（与配置变更下发同一套 forbiddenHit/warnHit/selfLockHit）。
 *  auto 模式会把 LLM 生成物直接发到真实设备，渲染层启发式词表被绕过/过用时这里是第二道闸。 */
ipcMain.handle('shell:cmd-gate', (e, p) => {
  if (!shellSender(e)) return { ok: false, error: 'forbidden' };
  const lines = Array.isArray(p && p.lines) ? p.lines : [];
  const out = [];
  for (const c of lines.slice(0, 64)) {
    const t = String(c == null ? '' : c).replace(/[\u0000-\u001f\u007f]/g, '').trim();
    if (!t || t.length > 256) continue; // 空行/超长行不参与裁决，渲染层按原样处理
    out.push({ text: t, forbidden: forbiddenHit(t) || null, warn: warnHit(t) || null, selfLock: !!selfLockHit(t), aiConfirm: aiConfirmHit(t) || null });
  }
  return { ok: true, lines: out };
});
ipcMain.handle('shell:clipboard-write', (e, text) => {
  if (!shellSender(e)) return { ok: false, error: 'forbidden' };
  text = String(text == null ? '' : text);
  if (text.length > 1024 * 1024) return { ok: false, error: '内容过大' }; // 与 shell:data 一致限长
  const { clipboard } = require('electron');
  clipboard.writeText(text);
  return { ok: true };
});
ipcMain.handle('shell:open-external', (e, url) => {
  if (!shellSender(e)) return { ok: false, error: 'forbidden' };
  const u = String(url || '');
  if (!(u.length < 2048 && isHttpUrl(u))) return { ok: false, error: '仅允许打开 http/https 链接' };
  require('electron').shell.openExternal(u);
  return { ok: true };
});
ipcMain.handle('shell:clipboard-read', (e) => {
  if (!shellSender(e)) return '';
  return require('electron').clipboard.readText();
});

/* ---- Web Shell SFTP（远程文件浏览 / 上传 / 下载）----
 * 复用已建立的 SSH 会话开 SFTP 通道；本地路径一律由主进程系统对话框产生，
 * 渲染层只传远程路径与会话 id，杜绝借 IPC 读写任意本地路径。
 * 会话归属同 shell:data 的 shellUiSession 口径：SFTP 面板只存在于 Shell 窗的 ui 会话上，
 * 会话 id 顺序自增可被枚举——不校验 owner 的话，被注入的渲染层可对后台监控/备份会话
 * （owner='monitor'，凭据已由主进程建立）直接增删改远程设备文件系统，恰好绕过 shell:data 想拦的同一威胁 */
ipcMain.handle('shell:sftp-list', (e, p) => {
  if (!shellSender(e) || !shellUiSession(p && p.id)) return Promise.resolve({ ok: false, error: 'forbidden' });
  return shell.sftpList(p && p.id, p && p.path);
});
ipcMain.handle('shell:sftp-mkdir', (e, p) => {
  if (!shellSender(e) || !shellUiSession(p && p.id)) return Promise.resolve({ ok: false, error: 'forbidden' });
  return shell.sftpMkdir(p && p.id, p && p.path);
});
ipcMain.handle('shell:sftp-remove', (e, p) => {
  if (!shellSender(e) || !shellUiSession(p && p.id)) return Promise.resolve({ ok: false, error: 'forbidden' });
  return shell.sftpRemove(p && p.id, p && p.path, !!(p && p.isDir));
});
ipcMain.handle('shell:sftp-rename', (e, p) => {
  if (!shellSender(e) || !shellUiSession(p && p.id)) return Promise.resolve({ ok: false, error: 'forbidden' });
  return shell.sftpRename(p && p.id, p && p.from, p && p.to);
});
ipcMain.handle('shell:sftp-download', async (e, p) => {
  if (!shellSender(e) || !shellUiSession(p && p.id)) return { ok: false, error: 'forbidden' };
  const sid = p && p.id;
  const remote = String((p && p.remotePath) || '');
  if (!sid || !remote || remote.length > 4096 || remote.indexOf('\0') >= 0) return { ok: false, error: '远程路径无效' };
  const parent = (shellWin && !shellWin.isDestroyed()) ? shellWin : undefined;
  let r;
  try {
    r = await dialog.showSaveDialog(parent, {
      title: '保存远程文件',
      defaultPath: path.join(app.getPath('downloads'), remote.split('/').pop() || 'download')
    });
  } catch (err) { return { ok: false, error: '无法打开保存对话框' }; }
  if (r.canceled || !r.filePath) return { ok: false, canceled: true };
  const onProgress = (info) => { const w = (shellWin && !shellWin.isDestroyed()) ? shellWin : (e && e.sender); try { w.webContents.send('shell:sftp-progress', info); } catch (err) { /* ignore */ } };
  const res = await shell.sftpDownload(sid, remote, r.filePath, onProgress);
  if (res.ok) res.path = r.filePath;
  return res;
});
ipcMain.handle('shell:sftp-upload', async (e, p) => {
  if (!shellSender(e) || !shellUiSession(p && p.id)) return { ok: false, error: 'forbidden' };
  const sid = p && p.id;
  const dir = String((p && p.dir) || '.');
  if (!sid || dir.length > 4096 || dir.indexOf('\0') >= 0) return { ok: false, error: '远程目录无效' };
  const parent = (shellWin && !shellWin.isDestroyed()) ? shellWin : undefined;
  let r;
  try {
    r = await dialog.showOpenDialog(parent, {
      title: '选择要上传的文件',
      defaultPath: app.getPath('downloads'),
      properties: ['openFile', 'multiSelections']
    });
  } catch (err) { return { ok: false, error: '无法打开文件对话框' }; }
  if (r.canceled || !r.filePaths || !r.filePaths.length) return { ok: false, canceled: true };
  const onProgress = (info) => { const w = (shellWin && !shellWin.isDestroyed()) ? shellWin : (e && e.sender); try { w.webContents.send('shell:sftp-progress', info); } catch (err) { /* ignore */ } };
  const files = [];
  for (const lp of r.filePaths.slice(0, 32)) { // 单次上传数量封顶，防误选巨型目录
    const name = path.basename(lp);
    const remote = sftpRemoteJoin(dir, name);
    if (!remote) { files.push({ name, ok: false, error: '远程路径无效' }); continue; }
    const res = await shell.sftpUpload(sid, lp, remote, onProgress);
    files.push({ name, ok: !!res.ok, error: res.ok ? null : (res.error || null) });
  }
  return { ok: true, files, failed: files.filter(f => !f.ok).length };
});

/* ---- 工程备份管理 IPC（仅主窗口可调用，防其它窗口/被注入脚本越权读写备份） ---- */
function backupGuard(e) {
  return !!(mainWin && !mainWin.isDestroyed() && e && e.sender === mainWin.webContents);
}
ipcMain.handle('backup:save', (e, p) => {
  if (!backupGuard(e)) return { ok: false, error: 'forbidden' };
  const content = String((p && p.content) || '');
  // 与 BackupStore 的字节上限（MAX_CONTENT_BYTES）保持一致；字符串 length 是 UTF-16 码元，中文场景偏小，按字节拦截
  if (Buffer.byteLength(content, 'utf8') > MAX_CONTENT_BYTES) return { ok: false, error: '备份内容过大' };
  return getBackupStore().save(content, (p && p.label) === 'auto' ? 'auto' : 'manual', parseInt((p && p.keep), 10));
});
ipcMain.handle('backup:list', (e) => backupGuard(e) ? getBackupStore().list() : { ok: false, error: 'forbidden' });
ipcMain.handle('backup:read', (e, p) => backupGuard(e) ? getBackupStore().read(String((p && p.name) || '')) : { ok: false, error: 'forbidden' });
ipcMain.handle('backup:delete', (e, p) => {
  if (!backupGuard(e)) return { ok: false, error: 'forbidden' };
  if (p && p.all) return getBackupStore().removeAll();
  return getBackupStore().remove(String((p && p.name) || ''));
});
ipcMain.handle('backup:open-folder', (e) => backupGuard(e)
  ? require('electron').shell.openPath(getBackupStore().dir).then(() => ({ ok: true }), (err) => ({ ok: false, error: String(err && err.message || err) }))
  : { ok: false, error: 'forbidden' });
ipcMain.handle('backup:get-dir', (e) => backupGuard(e)
  ? { ok: true, dir: effectiveBackupDir(), defaultDir: defaultBackupDir(), custom: !!loadAppSettings().backupDir }
  : { ok: false, error: 'forbidden' });
ipcMain.handle('backup:choose-dir', async (e) => {
  if (!backupGuard(e)) return { ok: false, error: 'forbidden' };
  try {
    const r = await dialog.showOpenDialog(mainWin, {
      title: '选择备份工程目录',
      defaultPath: effectiveBackupDir(),
      properties: ['openDirectory', 'createDirectory']
    });
    if (r.canceled || !r.filePaths || !r.filePaths.length) return { ok: false, canceled: true };
    const dir = r.filePaths[0];
    loadAppSettings().backupDir = dir;
    if (!saveAppSettings()) return { ok: false, error: '备份目录写入设置失败（磁盘只读或文件被占用），请检查后重试' };
    resetBackupStore();
    return { ok: true, dir: effectiveBackupDir(), custom: true };
  } catch (err) {
    return { ok: false, error: '选择目录失败：' + String(err && err.message || err) };
  }
});
ipcMain.handle('backup:reset-dir', (e) => {
  if (!backupGuard(e)) return { ok: false, error: 'forbidden' };
  delete loadAppSettings().backupDir;
  if (!saveAppSettings()) return { ok: false, error: '恢复默认备份目录写入设置失败，请检查磁盘/占用后重试' };
  resetBackupStore();
  return { ok: true, dir: effectiveBackupDir(), custom: false };
});

/* ---- 后台静默监控 IPC（仅主窗口可调用） ---- */
function monitorGuard(e) {
  return !!(mainWin && !mainWin.isDestroyed() && e && e.sender === mainWin.webContents);
}
ipcMain.handle('monitor:start', async (e, opts) => {
  if (!monitorGuard(e)) return { ok: false, error: 'forbidden' };
  // 凭据库档案 + 未钉扎主机：先经主进程原生对话框向用户确认（防被注入的渲染层把口令送往任意主机）
  const gate = await ensureCredHost(opts, '设备监控');
  if (!gate.ok) return { ok: false, error: gate.error };
  // expectFp 只接受已钉扎值：被注入的渲染层不能自造指纹让主进程用已存口令连任意主机
  sanitizeExpectFp(opts);
  return monitor.start(opts || {});
});
ipcMain.handle('monitor:stop', (e, p) => {
  if (!monitorGuard(e)) return { ok: false, error: 'forbidden' };
  const key = String((p && p.key) || '');
  const r = monitor.stop(key);
  // 以实际停掉的任务键为准逐个清理（stop 可能一次停掉同一设备的多个管理口）
  if (key) forgetMonitorState(key);
  if (r && Array.isArray(r.stoppedKeys)) for (const k of r.stoppedKeys) forgetMonitorState(k);
  return r;
});
ipcMain.handle('monitor:stopAll', (e) => {
  if (!monitorGuard(e)) return { ok: false, error: 'forbidden' };
  const r = monitor.stopAll();
  forgetMonitorStateAll();
  return r;
});
ipcMain.handle('monitor:status', (e) => monitorGuard(e) ? { ok: true, items: monitor.status() } : { ok: false, error: 'forbidden' });
ipcMain.handle('monitor:open-logs', (e, p) => {
  if (!monitorGuard(e)) return { ok: false, error: 'forbidden' };
  const dir = monitor.openLogs(String((p && p.key) || ''));
  return require('electron').shell.openPath(dir).then(() => ({ ok: true, dir }), (err) => ({ ok: false, error: String(err && err.message || err) }));
});
ipcMain.handle('monitor:run-backup', (e, p) => monitorGuard(e) ? monitor.runBackupNow(String((p && p.key) || '')) : { ok: false, error: 'forbidden' });
ipcMain.handle('secure:encrypt', (e, text) => {
  // 主窗口（监控配置等落盘凭据）与 Shell 窗口（连接书签「记住密码」）均可调用
  if (!monitorGuard(e) && !shellSender(e)) return { ok: false, error: 'forbidden' };
  text = String(text == null ? '' : text);
  if (!text) return { ok: true, cipher: '' };
  if (text.length > 4096) return { ok: false, error: '内容过长' };
  try {
    const { safeStorage } = require('electron');
    if (!safeStorage.isEncryptionAvailable()) return { ok: false, error: '系统加密不可用' };
    return { ok: true, cipher: safeStorage.encryptString(text).toString('base64') };
  } catch (err) { return { ok: false, error: '加密失败' }; }
});
ipcMain.handle('secure:decrypt', (e, cipher) => {
  if (!monitorGuard(e) && !shellSender(e)) return { ok: false, error: 'forbidden' };
  cipher = String(cipher == null ? '' : cipher);
  if (!cipher || cipher.length > 8192) return { ok: false, error: '密文无效' };
  try {
    const { safeStorage } = require('electron');
    if (!safeStorage.isEncryptionAvailable()) return { ok: false, error: '系统加密不可用' };
    const text = safeStorage.decryptString(Buffer.from(cipher, 'base64'));
    // decryptString 对损坏/异机密文不抛错而是返回空串：须显式判失败，否则监控拿空密码
    // 无限重试登录（表象是认证失败，实为 DPAPI 密钥已随换机/重装丢失，排障方向完全错误）
    if (!text) return { ok: false, error: '解密失败（密文无效或本机加密密钥已变化，请重新保存密码）' };
    return { ok: true, text };
  } catch (err) { return { ok: false, error: '解密失败' }; }
});
/* ---- 统一凭据库 IPC（监控 ▾ 凭据库…，仅主窗口可调用）----
 * 清单不含机密：口令/私钥只回 hasPassword / hasKey 布尔，明文永不跨 IPC 回渲染层。
 * 连接类流程（采集/下发）只提交 credId，由主进程解析后补齐参数（见 credPatchOf）。 */
ipcMain.handle('cred:list', (e) => monitorGuard(e) ? credStore.list() : { ok: false, error: 'forbidden', items: [] });
ipcMain.handle('cred:save', (e, p) => monitorGuard(e) ? credStore.save(p || {}) : { ok: false, error: 'forbidden' });
ipcMain.handle('cred:remove', (e, p) => monitorGuard(e) ? credStore.remove(String((p && p.id) || '')) : { ok: false, error: 'forbidden' });
/** 按厂家 / 显式 id 选取凭据 id 顺序（面板「自动匹配」用；选取规则见 CredentialStore.pick） */
ipcMain.handle('cred:pick', (e, p) => monitorGuard(e)
  ? credStore.pickFor({ ids: p && p.ids, vendor: p && p.vendor })
  : { ok: false, error: 'forbidden', ids: [] });
/* 告警依赖抑制的拓扑邻接表（渲染层推送；键与监控任务一致 deviceId@host）：
 * 只用于「上游同时失联时归并下游离线通知」的判定，不落盘、不出网 */
ipcMain.handle('monitor:topology', (e, p) => monitorGuard(e) ? alertDeps.setTopology(p || {}) : { ok: false, error: 'forbidden' });
/* 事件时间线确认（值班交接用）：确认只落在事件对象上，随容量滚动一起淘汰，不额外占空间（确认状态随归档落盘） */
ipcMain.handle('monitor:event-ack', (e, p) => {
  if (!monitorGuard(e)) return { ok: false, error: 'forbidden' };
  const r = applyAck(monitorEvents, p || {});
  if (r.ok) eventArchive.touch();
  return r;
});
ipcMain.handle('monitor:event-unack', (e, p) => {
  if (!monitorGuard(e)) return { ok: false, error: 'forbidden' };
  const r = clearAck(monitorEvents, p || {});
  if (r.ok) eventArchive.touch();
  return r;
});
ipcMain.handle('monitor:alert-deps', (e) => monitorGuard(e)
  ? { ok: true, pending: alertDeps.pending(), stats: alertDeps.stats(), debug: alertDeps.debugView() }
  : { ok: false, error: 'forbidden', pending: [], stats: null, debug: [] });
/* 监控/告警全局设置：通知开关、托盘常驻、告警等级覆盖表（alertLevels）与分级提示音（alertSound）。
 * 渲染层的「设备监控」与「告警等级与提示音…」共用这一对接口（settings.json 单点持久化） */
function monitorSettingsView() {
  const wh = normalizeWebhookCfg(loadAppSettings().webhookNotify);
  return {
    ok: true,
    notify: loadAppSettings().monitorNotify !== false,
    tray: trayEnabled(),
    sound: alertSoundSettings(),
    levels: alertLevelOverrides(),
    // secret 不回明文：只告诉渲染层「已设置」，修改走 set-settings 的 webhook.secret（空串=清除）
    webhook: { enabled: wh.enabled, url: wh.url, format: wh.format, minLevel: wh.minLevel, cooldownSec: wh.cooldownSec, timeoutSec: wh.timeoutSec, hasSecret: !!wh.secret }
  };
}
ipcMain.handle('monitor:get-settings', (e) => monitorGuard(e) ? monitorSettingsView() : { ok: false, error: 'forbidden' });
ipcMain.handle('monitor:set-settings', (e, p) => {
  if (!monitorGuard(e)) return { ok: false, error: 'forbidden' };
  const s = loadAppSettings();
  let dirty = false;
  if (p && typeof p.notify === 'boolean') { s.monitorNotify = p.notify; dirty = true; }
  // 声音与等级覆盖一律经 alert-level 归一化后落盘：渲染层传来的脏数据不会写出半有效的设置。
  // 声音设置按字段合并（局部更新不会把未提交的字段重置回默认）
  if (p && p.sound && typeof p.sound === 'object' && !Array.isArray(p.sound)) {
    s.alertSound = AL.normalizeSoundSettings(Object.assign({}, s.alertSound, p.sound));
    dirty = true;
  }
  if (p && p.levels && typeof p.levels === 'object' && !Array.isArray(p.levels)) {
    s.alertLevels = AL.normalizeOverrides(p.levels);
    dirty = true;
  }
  // 告警外发（Webhook）：字段合并（局部更新不重置未提交字段）；secret 三态——undefined 不动、
  // 空串清除、非空加密落盘（加密不可用时如实保留明文，与网络服务口令同口径）
  if (p && p.webhook && typeof p.webhook === 'object' && !Array.isArray(p.webhook)) {
    const w = p.webhook;
    const cur = normalizeWebhookCfg(s.webhookNotify);
    const next = normalizeWebhookCfg({
      enabled: w.enabled != null ? !!w.enabled : cur.enabled,
      url: w.url != null ? String(w.url) : cur.url,
      format: w.format != null ? String(w.format) : cur.format,
      minLevel: w.minLevel != null ? String(w.minLevel) : cur.minLevel,
      cooldownSec: w.cooldownSec != null ? w.cooldownSec : cur.cooldownSec,
      timeoutSec: w.timeoutSec != null ? w.timeoutSec : cur.timeoutSec
    });
    if (w.secret === '') next.secret = '';
    else if (typeof w.secret === 'string' && w.secret) {
      // 加密不可用则整次保存拒绝（其余字段也不落盘）——不静默丢密钥，更不退化成明文
      if (!secretsEncryptable()) return { ok: false, error: SECRET_STORE_ERR };
      next.secret = encryptSecretValue(w.secret);
    } else next.secret = (s.webhookNotify && s.webhookNotify.secret) || '';
    s.webhookNotify = next;
    dirty = true;
  }
  if (dirty && !saveAppSettings()) return { ok: false, error: '设置写入失败（磁盘只读或文件被占用），本次修改未保存' };
  return monitorSettingsView();
});
/* 告警外发测试：按当前已保存配置（或入参覆盖，便于保存前先试）发一条测试消息 */
ipcMain.handle('monitor:webhook-test', async (e, p) => {
  if (!monitorGuard(e)) return { ok: false, error: 'forbidden' };
  const saved = loadAppSettings().webhookNotify || {};
  const override = (p && typeof p === 'object' && !Array.isArray(p)) ? p : {};
  // secret 优先用入参明文（保存前试发）；否则解密落盘密文——密文直接当 secret 算签名必错
  const secret = (typeof override.secret === 'string' && override.secret)
    ? override.secret : decryptSecretValue(String(saved.secret || ''));
  const base = normalizeWebhookCfg(saved);
  const sender = new WebhookSender({
    loadCfg: () => normalizeWebhookCfg(Object.assign({}, base, {
      url: override.url != null ? String(override.url) : base.url,
      format: override.format != null ? String(override.format) : base.format,
      secret: secret
    }))
  });
  return sender.test();
});
/* 端到端链路连通性监测：任务载荷由渲染层（js/link-path.js）算好，主进程只调度探测并回推结果。
 * 状态与历史只存内存——链路任务是「运行态」，重启后由渲染层按工程配置重新下发（与监控任务同口径）。 */
ipcMain.handle('link:start', async (e, p) => {
  if (!monitorGuard(e)) return { ok: false, error: 'forbidden' };
  // 设备模式会从段起点设备执行 ping（复用统一凭据库的 credId 解出明文口令）：
  // 与 monitor:start / shell:oneshot / deploy:run 同一道跨主机确认闸门，否则被注入的
  // 渲染层可拿已存凭据向任意 host 发起 SSH，把口令送给对方。
  const task = p || {};
  const segs = Array.isArray(task.segments) ? task.segments : [];
  for (const s of segs) {
    const from = s && s.from;
    if (!from || !from.credId) continue;
    const gate = await ensureCredHost({ host: from.host, port: from.port, credId: from.credId }, '链路监测');
    if (!gate.ok) return { ok: false, error: gate.error };
  }
  return linkMon.start(task);
});
ipcMain.handle('link:stop', (e, p) => monitorGuard(e) ? linkMon.stop((p && p.key) || p) : { ok: false, error: 'forbidden' });
ipcMain.handle('link:stop-all', (e) => monitorGuard(e) ? linkMon.stopAll() : { ok: false, error: 'forbidden' });
ipcMain.handle('link:status', (e) => monitorGuard(e) ? linkMon.status() : { ok: false, error: 'forbidden', items: [] });
ipcMain.handle('link:probe', (e, p) => monitorGuard(e) ? linkMon.probeNow((p && p.key) || p) : { ok: false, error: 'forbidden' });
ipcMain.handle('link:probe-all', (e) => monitorGuard(e) ? linkMon.probeAll() : { ok: false, error: 'forbidden' });
ipcMain.handle('link:history', (e, p) => monitorGuard(e) ? linkMon.history((p && p.key) || p) : { ok: false, error: 'forbidden', items: [] });
ipcMain.handle('monitor:overview', (e) => {
  if (!monitorGuard(e)) return { ok: false, error: 'forbidden' };
  return {
    ok: true,
    jobs: monitor.status(),
    links: linkMon.status().items,
    events: monitorEvents.slice(-200).reverse(),
    unacked: unackedCount(monitorEvents),
    backups: (configBackup.hosts().items || []).slice(0, 100)
  };
});
// 在线率趋势（近 7 天，10 分钟桶；key → [[bucketTs, 0|1], ...]）
ipcMain.handle('monitor:uptime', (e) => monitorGuard(e)
  ? { ok: true, series: uptimeStore.snapshot() }
  : { ok: false, error: 'forbidden' });
/* 可用性（SLA）报表：在线探测采样的区间统计。明细桶（10 分钟，7 天）算中断明细，
 * 按天汇总（400 天）兜长期可用率；区间超出明细覆盖时如实降级并标注（不拿部分数据冒充全区间）。 */
ipcMain.handle('monitor:sla', (e, p) => {
  if (!monitorGuard(e)) return { ok: false, error: 'forbidden' };
  const rg = slaRangeOf(String((p && p.range) || 'last7'), Date.now(), p && p.from, p && p.to);
  const series = uptimeStore.snapshot();
  const daily = uptimeStore.dailyOf();
  const targets = [];
  const seen = new Set();
  const push = (key, name, host) => {
    const k = String(key || '');
    if (!k || seen.has(k)) return;
    seen.add(k);
    const i = k.indexOf('@');
    targets.push({ key: k, name: name || (i > 0 ? k.slice(0, i) : k), host: host || (i > 0 ? k.slice(i + 1) : '') });
  };
  for (const j of monitor.status()) push(j.key, j.name || j.deviceId, j.host);
  // 只有历史采样、当前已停监控的键也要纳入，否则「停掉监控」会让设备的 SLA 凭空消失
  for (const k of Object.keys(series)) push(k);
  for (const k of Object.keys(daily)) push(k);
  const rep = buildSlaReport({
    targets, series, daily, from: rg.from, to: rg.to,
    bucketMs: uptimeStore.bucketMs, now: Date.now(),
    minUptime: Number.isFinite(Number(p && p.minUptime)) ? Number(p.minUptime) : 99.9
  });
  const days = Object.keys(daily).reduce((m, k) => Math.max(m, Object.keys(daily[k] || {}).length), 0);
  return Object.assign({}, rep, {
    label: rg.label,
    rangeKind: String((p && p.range) || 'last7'),
    detailKeepDays: Math.round(uptimeStore.keepMs / (24 * 60 * 60 * 1000)),
    dailyKeepDays: uptimeStore.keepDays,
    historyDays: days,
    summaryText: rep.summary.uptimePct == null ? '（区间内无采样）' : slaFmtPct(rep.summary.uptimePct)
  });
});
/* 容量趋势与 95th 报表（跨重启的日聚合 + 直方图，见 js/capacity-store.js）：
 * 查询由主进程读盘/合并，渲染层只拿聚合结果；不提供任意路径读取。 */
ipcMain.handle('capacity:report', (e, p) => {
  if (!monitorGuard(e)) return { ok: false, error: 'forbidden', rows: [] };
  return capacity.report(p || {});
});
ipcMain.handle('capacity:trend', (e, p) => {
  if (!monitorGuard(e)) return { ok: false, error: 'forbidden', days: [] };
  return capacity.trend((p && p.key) || '', (p && p.ifName) || '', p || {});
});
ipcMain.handle('capacity:status', (e) => monitorGuard(e) ? capacity.status() : { ok: false, error: 'forbidden' });

/* ---- 故障取证库 IPC：保存时把 evidenceId 挂回对应事件（事件时间线点「证据」直接读） ---- */
ipcMain.handle('evidence:save', (e, p) => {
  if (!monitorGuard(e)) return { ok: false, error: 'forbidden' };
  const r = evidenceStore.save(p || {});
  if (r.ok) {
    try {
      const ts = Number(p && p.eventTs);
      // 同毫秒多条事件时优先挂「尚未挂证据」的那条（blind find 会把证据挂到同 ts 的孪生事件上）
      const ev = monitorEvents.find(x => x && x.ts === ts && !x.evidenceId && (!p.deviceId || x.deviceId === p.deviceId))
        || monitorEvents.find(x => x && x.ts === ts && (!p.deviceId || x.deviceId === p.deviceId));
      if (ev) ev.evidenceId = r.id;
    } catch (err) { /* 挂接失败不影响取证本身 */ }
  }
  return r;
});
ipcMain.handle('evidence:list', (e, p) => monitorGuard(e) ? evidenceStore.list(p || {}) : { ok: false, error: 'forbidden', items: [] });
ipcMain.handle('evidence:read', (e, p) => monitorGuard(e) ? evidenceStore.read((p && p.id) || '') : { ok: false, error: 'forbidden' });
ipcMain.handle('evidence:by-event', (e, p) => monitorGuard(e) ? evidenceStore.byEvent(Number(p && p.eventTs)) : { ok: false, error: 'forbidden', items: [] });
ipcMain.handle('evidence:remove', (e, p) => monitorGuard(e) ? evidenceStore.remove((p && p.id) || '') : { ok: false, error: 'forbidden' });
ipcMain.handle('evidence:clear', (e) => monitorGuard(e) ? evidenceStore.clear() : { ok: false, error: 'forbidden' });
ipcMain.handle('evidence:status', (e) => monitorGuard(e) ? evidenceStore.status() : { ok: false, error: 'forbidden' });
ipcMain.handle('capacity:flush', (e) => monitorGuard(e) ? capacity.flush() : { ok: false, error: 'forbidden' });

// 接口流量历史（监控中心「接口流量」页按需拉取采样序列）
ipcMain.handle('monitor:ifhistory', (e, key) => monitorGuard(e)
  ? monitor.ifHistory(String((key && key.key) || key || ''))
  : { ok: false, error: 'forbidden' });
// CPU/内存/sysUpTime 采样历史（监控中心「性能」页按需拉取）
ipcMain.handle('monitor:perfhistory', (e, key) => monitorGuard(e)
  ? monitor.perfHistory(String((key && key.key) || key || ''))
  : { ok: false, error: 'forbidden' });
// SSH 指标（磁盘/内存/负载）采样历史
ipcMain.handle('monitor:methistory', (e, key) => monitorGuard(e)
  ? monitor.metricHistory(String((key && key.key) || key || ''))
  : { ok: false, error: 'forbidden' });
// HTTP 探测 / 证书到期历史
ipcMain.handle('monitor:httphistory', (e, key) => monitorGuard(e)
  ? monitor.httpHistory(String((key && key.key) || key || ''))
  : { ok: false, error: 'forbidden' });
// 测试钩子（仅冒烟测试环境）：模拟用户点击窗口关闭按钮
if (process.env.NETTOPO_USERDATA) {
  ipcMain.handle('monitor:test-close', (e) => {
    if (!monitorGuard(e)) return { ok: false };
    if (mainWin && !mainWin.isDestroyed()) mainWin.close();
    return { ok: true };
  });
}
ipcMain.handle('monitor:tray', (e, p) => {
  if (!monitorGuard(e)) return { ok: false, error: 'forbidden' };
  if (p && typeof p.enabled === 'boolean') {
    loadAppSettings().trayEnabled = p.enabled;
    if (!saveAppSettings()) return { ok: false, error: '托盘设置写入失败，本次修改未保存' };
    applyTray();
  }
  return { ok: true, enabled: trayEnabled() };
});

/* ---- 已信任主机指纹管理（TOFU 信任库的查看/撤销） ---- */
ipcMain.handle('monitor:trust-list', (e) => monitorGuard(e) ? monitor.trustList() : { ok: false, error: 'forbidden' });
ipcMain.handle('monitor:trust-revoke', (e, p) => monitorGuard(e) ? monitor.trustRevoke(String((p && p.host) || '')) : { ok: false, error: 'forbidden' });

/* ---- 告警静默 / 维护窗口（手动静默内存态；维护窗口随 settings.json 持久化） ---- */
ipcMain.handle('monitor:mute', (e, p) => {
  if (!monitorGuard(e)) return { ok: false, error: 'forbidden' };
  const deviceId = String((p && p.deviceId) || '');
  const minutes = parseInt(p && p.minutes, 10) || 60;
  if (!deviceId) return { ok: false, error: '设备无效' };
  const until = maintenance.setMute(deviceId, minutes);
  return { ok: true, until };
});
ipcMain.handle('monitor:maintenance-get', (e, p) => {
  if (!monitorGuard(e)) return { ok: false, error: 'forbidden' };
  const deviceId = String((p && p.deviceId) || '');
  return { ok: true, window: maintenance.getWindow(deviceId), muted: maintenance.isMuted(deviceId) };
});
ipcMain.handle('monitor:maintenance-set', (e, p) => {
  if (!monitorGuard(e)) return { ok: false, error: 'forbidden' };
  const deviceId = String((p && p.deviceId) || '');
  if (!deviceId) return { ok: false, error: '设备无效' };
  const w = (p && p.window && typeof p.window === 'object') ? p.window : { enabled: false };
  const r = maintenance.setWindow(deviceId, w);
  if (!r) return { ok: false, error: '时间格式无效（需 HH:MM）' };
  // 全量持久化维护窗口配置（手动静默不落盘）：写盘失败必须如实上报，
  // 否则界面显示已保存、重启后静默期失效
  try {
    loadAppSettings().maintenanceWindows = maintenance.snapshotWindows();
    if (!saveAppSettings()) return { ok: false, error: '维护窗口写入设置失败（磁盘只读或文件被占用），重启后不会保留', window: maintenance.getWindow(deviceId) };
  } catch (err) {
    return { ok: false, error: '维护窗口写入设置失败：' + String((err && err.message) || err), window: maintenance.getWindow(deviceId) };
  }
  return { ok: true, window: maintenance.getWindow(deviceId) };
});

/* ---- 本机诊断工具箱（Ping / 路由跟踪 / TCP 端口 / DNS，仅主窗口可调用）----
 * 主机地址经白名单校验；外部命令以受控参数列表 spawn，不经 shell 拼接。 */
ipcMain.handle('diag:ping', (e, p) => {
  if (!monitorGuard(e)) return Promise.resolve({ ok: false, error: 'forbidden' });
  return ping(String((p && p.host) || ''), parseInt(p && p.count, 10) || 4);
});
ipcMain.handle('diag:trace', (e, p) => {
  if (!monitorGuard(e)) return Promise.resolve({ ok: false, error: 'forbidden' });
  return trace(String((p && p.host) || ''));
});
ipcMain.handle('diag:tcp', async (e, p) => {
  if (!monitorGuard(e)) return { ok: false, error: 'forbidden' };
  const host = String((p && p.host) || '');
  if (!isValidDiagHost(host)) return { ok: false, error: '主机地址无效' };
  const ports = parsePortList(String((p && p.ports) || ''));
  if (!ports.length) return { ok: false, error: '请填写有效端口（1~65535，支持 8000-8002 区间）' };
  const results = await scanPorts(host, ports, 2000);
  return { ok: true, results };
});
ipcMain.handle('diag:dns', async (e, p) => {
  if (!monitorGuard(e)) return { ok: false, error: 'forbidden' };
  const host = String((p && p.host) || '');
  if (!isValidDiagHost(host)) return { ok: false, error: '主机地址无效' };
  return dnsLookup(host);
});
/* 网段存活扫描：目标为 CIDR/区间展开后的 IPv4 列表（expandScanTargets 内封顶 4096），
 * 逐主机 spawn 系统 ping（1 包短超时），并发与 PTR 反查在 diag.scanSubnet 内钳制 */
ipcMain.handle('diag:subnet-scan', async (e, p) => {
  if (!monitorGuard(e)) return { ok: false, error: 'forbidden' };
  const targets = expandScanTargets(String((p && p.targets) || ''));
  if (!targets.length) return { ok: false, error: '没有可扫描的 IPv4 地址（支持 192.168.1.0/24、192.168.1.10-20、单 IP）' };
  return scanSubnet(targets, { resolvePtr: !!(p && p.resolvePtr) });
});
/* SNMP v2c Walk / Get（诊断工具箱用）：复用监控模块的零依赖 SNMP 客户端；OID 白名单校验 */
const DIAG_OID_RE = /^\d{1,10}(?:\.\d{1,10}){1,19}$/;
ipcMain.handle('diag:snmp-walk', async (e, p) => {
  if (!monitorGuard(e)) return { ok: false, error: 'forbidden' };
  const host = String((p && p.host) || '');
  if (!isValidDiagHost(host)) return { ok: false, error: '主机地址无效' };
  // 前导点/末尾点容错（厂商文档常写 .1.3.6.1，与监控侧 cleanOid/berOid 口径一致）
  const oid = String((p && p.oid) || '').trim().replace(/^\.+/, '').replace(/\.+$/, '');
  if (!DIAG_OID_RE.test(oid) || oid.length > 64) return { ok: false, error: 'OID 无效（点分十进制，如 1.3.6.1.2.1.1.1）' };
  // v2c 团体字；v3 时 target 为用户对象（walk 与回退 GET 均走 USM 通道）
  const community = String((p && p.community) || 'public').trim().slice(0, 64);
  /** @type {any} */
  let target = community;
  if (String((p && p.version) || '') === 'v3') {
    const v3user = String((p && p.v3User) || '').trim().slice(0, 32);
    if (!v3user) return { ok: false, error: 'SNMP v3 需填写用户名' };
    target = {
      user: v3user,
      // 内层箭头不得再声明 const p（遮蔽外层形参会 TDZ 报错——真机暴露：v3 Walk 一律
      // 「Cannot access 'p' before initialization」，v2c 不受影响，smoke mock 测不出）
      authProto: (() => { const ap = String((p && p.v3AuthProto) || 'sha').toLowerCase(); return ap === 'md5' ? 'md5' : (/^sha2-(224|256|384|512)$/.test(ap) ? ap : 'sha'); })(),
      authPass: String((p && p.v3AuthPass) || '').slice(0, 128),
      privProto: String((p && p.v3PrivProto) || 'aes').toLowerCase() === 'des' ? 'des' : 'aes',
      privPass: String((p && p.v3PrivPass) || '').slice(0, 128)
    };
  }
  let port = parseInt(p && p.port, 10);
  if (!(port > 0 && port <= 65535)) port = 161;
  const timeoutMs = Math.max(300, Math.min(10000, parseInt(p && p.timeoutMs, 10) || 1500));
  // 行数上限：默认 512（诊断随手查足够）；二层拓扑推断要拉整张转发表，允许调到 8192
  const maxRows = Math.max(1, Math.min(8192, parseInt(p && p.max, 10) || 512));
  const r = await snmpWalk(oid, host, target, timeoutMs, port, maxRows);
  // walk 为空时回退单值 GET（叶子 OID 无子树，GETNEXT 也不命中时给 GET 一次机会）；
  // 回退必须沿用同一 target——v3 模式下若误用 v2c 团体字，v3-only 设备永远白等一次超时
  if (r.ok && !r.varbinds.length) {
    const g = await snmpGetValue(host, target, oid, timeoutMs, port);
    if (g.ok) return { ok: true, varbinds: [{ oid: g.oid, value: g.value }] };
  }
  if (!r.ok) {
    // 失败诊断：ICMP 可达性 + 失败分类中文建议（尽力而为，不改变失败语义）
    let reachable = null;
    try { const p = await ping(host, 1); if (p && typeof p.ok === 'boolean') reachable = p.ok; } catch (e) { /* ignore */ }
    const advice = snmpAdviceText({ error: r.error, v3: !!(target && typeof target === 'object'), reachable });
    return { ok: false, varbinds: r.varbinds || [], error: ((r.error || '采集失败') + (advice ? '\n[诊断] ' + advice : '')), advice };
  }
  return { ok: !!r.ok, varbinds: r.varbinds || [], error: r.error || null };
});
/* 一次性命令执行（采集邻居表 / MAC·ARP 定位）：独立会话在 shell.js 内完成，凭据不落盘不进日志明文。
 * 面板可只给 credId（统一凭据库），账号/口令/前置命令由主进程补齐，明文不经过渲染层 */
ipcMain.handle('shell:oneshot', async (e, p) => {
  if (!monitorGuard(e)) return { ok: false, outputs: [], fingerprint: null, error: 'forbidden', errors: [] };
  const gate = await ensureCredHost(p, '一次性采集');
  if (!gate.ok) return { ok: false, outputs: [], fingerprint: null, error: gate.error, errors: [] };
  const cp = credPatchOf(p);
  if (!cp.ok) return { ok: false, outputs: [], fingerprint: null, error: cp.error, errors: [] };
  const opts = Object.assign({}, p || {}, cp.patch);
  delete opts.credId;
  sanitizeExpectFp(opts); // expectFp 只接受已钉扎值，防自造指纹短路 TOFU
  return shell.runOneShot(opts);
});

/* ---- 配置变更下发（监控 ▾ 配置变更下发）----
 * 事务顺序（任一步失败都留下明确结论，不静默降级）：
 *   ① shell.runDeploy：一条会话内 前置备份 → 逐行下发（失败即停）→ 退出配置模式 → 可选保存 → 可选回采
 *   ② 前置备份正文落配置备份库（回滚基线；下发记录里只留文件名，正文不进审计文件）
 *   ③ 下发记录落 DeployStore（口令类关键字打码后才落盘）
 *   ④ 事件时间线 + 系统通知（失败必通知；成功但保存失败也通知）
 * 模式控制命令（关分页/取配置/进配置模式/退出/保存）由主进程按厂家表决定，渲染层只传厂家键。 */
const DEPLOY_MAX_LINES = 200;
function deployTargetOf(p) {
  const device = String((p && p.device) || '').slice(0, 120);
  const host = String((p && p.host) || '').trim().slice(0, 120);
  if (!host || host.indexOf('..') >= 0) return null;
  return { device: device || host, host };
}
ipcMain.handle('deploy:run', async (e, p) => {
  if (!monitorGuard(e)) return { ok: false, error: 'forbidden' };
  const gate = await ensureCredHost(p, '配置变更下发');
  if (!gate.ok) return { ok: false, error: gate.error };
  // 凭据可以是「统一凭据库」里的一条（credId）：账号/口令/私钥/前置命令在主进程内补齐后统一走同一条管道
  const cpD = credPatchOf(p);
  if (!cpD.ok) return { ok: false, error: cpD.error };
  p = Object.assign({}, p || {}, cpD.patch);
  sanitizeExpectFp(p); // expectFp 只接受已钉扎值，防自造指纹短路 TOFU
  const dh = deployTargetOf(p);
  if (!dh) return { ok: false, error: '缺少管理地址' };
  const v = deployVendor(p && p.vendor);
  const lines = Array.isArray(p && p.lines) ? p.lines.slice(0, DEPLOY_MAX_LINES + 1) : [];
  if (!lines.length) return { ok: false, error: '未提供要下发的配置行' };
  if (lines.length > DEPLOY_MAX_LINES) return { ok: false, error: '配置行超过 ' + DEPLOY_MAX_LINES + ' 行上限' };
  const protocol = String((p && p.protocol) || 'ssh').toLowerCase() === 'telnet' ? 'telnet' : 'ssh';
  const port = parseInt(p && p.port, 10) || (protocol === 'telnet' ? 23 : 22);
  const doSave = !!(p && p.doSave);
  const verify = !!(p && p.verify);
  const kind = (p && p.kind === 'rollback') ? 'rollback' : 'change';
  const r = await shell.runDeploy({
    protocol, host: dh.host, port,
    username: p && p.username, password: p && p.password,
    privateKey: p && p.privateKey, keyPassphrase: p && p.keyPassphrase,
    jump: p && p.jump, encoding: p && p.encoding, expectFp: p && p.expectFp,
    lines,
    screenCmd: v.screen, showCmd: v.showCfg, enterCmd: v.enter, exitCmd: v.exit, saveCmd: v.save,
    // 前置命令由渲染层显式给出（如思科用户模式需先 enable）：空则不发
    preCmd: String((p && p.preCmd) || '').trim().slice(0, 256),
    // 告警类确认（删除/关闭类、自断管理连接）由主进程复核：渲染层勾选框只是 UI，
    // 主进程按收到的行自行判定「是否必须有确认」并核对这两个标记
    ackWarn: !!(p && p.ackWarn), ackSelfLock: !!(p && p.ackSelfLock),
    doSave, verify,
    waitMs: p && p.waitMs, cmdTimeoutMs: p && p.cmdTimeoutMs, readyTimeoutMs: p && p.readyTimeoutMs
  });
  // ② 前置备份正文入库（这是回滚的唯一基线，入库失败要显式告知）
  let backupFile = '';
  if (r.backup && r.backup.ok && r.backup.content) {
    const sv = configBackup.save(dh.device, dh.host, r.backup.content);
    if (sv.ok) backupFile = sv.name;
    else if (!r.backup.error) r.backup.error = '备份正文入库失败：' + sv.error;
  }
  // ③ 审计留痕（口令打码）
  const kindLabel = kind === 'rollback' ? '配置回滚' : '配置变更';
  const saved = deployStore.save({
    device: dh.device, deviceId: String((p && p.deviceId) || ''), host: dh.host, port, protocol,
    vendor: String((p && p.vendor) || ''), vendorLabel: v.label, user: String((p && p.username) || ''),
    kind, plan: String((p && p.plan) || ''), lines, applied: r.applied,
    result: { ok: r.ok, appliedCount: r.appliedCount, failedAt: r.failedAt, remaining: r.remaining, error: r.error },
    backup: { ok: r.backup.ok && !!backupFile, file: backupFile, error: r.backup.error },
    saved: { ok: r.saved.ok, error: r.saved.error },
    verify: { ok: r.post.ok, error: r.post.error }
  });
  // ④ 事件时间线 + 通知
  const info = { key: 'deploy:' + dh.host, deviceId: String((p && p.deviceId) || ''), host: dh.host, name: dh.device };
  const detail = (r.ok ? '下发成功 ' + r.appliedCount + '/' + lines.length + ' 行' : (r.error || '下发失败'))
    + (backupFile ? '；前置备份 ' + backupFile : '；前置备份未入库')
    + (doSave ? (r.saved.ok ? '；已保存配置' : '；保存配置失败') : '')
    + (saved.ok && saved.maskedCount ? '；记录已打码 ' + saved.maskedCount + ' 行' : '');
  recordMonitorEvent(info, r.ok ? 'deploy' : 'deploy-error', kindLabel + '：' + detail);
  if (!r.ok) notifyForDevice(info.deviceId, '网络拓扑管理软件 · ' + kindLabel + '失败', dh.device + '（' + dh.host + '）：' + (r.error || '未知错误'), levelOf('deploy-error'));
  else if (doSave && !r.saved.ok) notifyForDevice(info.deviceId, '网络拓扑管理软件 · 保存配置失败', dh.device + '（' + dh.host + '）：变更已下发但保存配置失败，设备重启后可能丢失', levelOf('deploy-error'));
  sendMonitor('monitor:deploy', { host: dh.host, deviceId: info.deviceId, ok: r.ok, error: r.error || null, appliedCount: r.appliedCount, kind });
  return Object.assign({}, r, {
    backupFile, vendorLabel: v.label,
    record: saved.ok ? saved.name : '', recordError: saved.ok ? null : saved.error, maskedCount: saved.maskedCount || 0
  });
});
ipcMain.handle('deploy:history', (e, p) => monitorGuard(e) ? deployStore.list(p && p.limit) : { ok: false, error: 'forbidden' });
ipcMain.handle('deploy:record', (e, p) => monitorGuard(e) ? deployStore.read(String((p && p.name) || '')) : { ok: false, error: 'forbidden' });
ipcMain.handle('deploy:record-remove', (e, p) => monitorGuard(e) ? deployStore.remove(String((p && p.name) || '')) : { ok: false, error: 'forbidden' });
ipcMain.handle('deploy:clear', (e) => monitorGuard(e) ? deployStore.clear() : { ok: false, error: 'forbidden' });
ipcMain.handle('deploy:open-folder', (e) => {
  if (!monitorGuard(e)) return { ok: false, error: 'forbidden' };
  try { fs.mkdirSync(deployStore.baseDir, { recursive: true }); } catch (err) { /* ignore */ }
  return require('electron').shell.openPath(deployStore.baseDir).then(() => ({ ok: true }), (err) => ({ ok: false, error: String((err && err.message) || err) }));
});

/* ---- 三层邻居（BGP/OSPF）异常留痕：采集是一次性的，异常写进监控事件时间线并弹通知 ----
 * 只接受「设备名 + 主机 + 明细」，不做任何采集（采集在渲染层经 shell:oneshot 完成）。
 * clear=true 为持续监控的恢复事件（proto-clear），通知不再弹出打扰。 */
ipcMain.handle('proto:record', (e, p) => {
  if (!monitorGuard(e)) return { ok: false, error: 'forbidden' };
  const clear = !!(p && p.clear);
  const items = (Array.isArray(p && p.items) ? p.items : []).slice(0, 50);
  let n = 0;
  for (const it of items) {
    const host = String((it && it.host) || '').slice(0, 120);
    const info = { key: 'proto:' + host, deviceId: String((it && it.deviceId) || ''), host, name: String((it && it.device) || '') .slice(0, 120) };
    recordMonitorEvent(info, clear ? 'proto-clear' : 'proto', String((it && it.detail) || '').slice(0, 300));
    n++;
  }
  const first = items[0];
  if (!clear && first && notifyEnabled()) {
    notifyForDevice(String(first.deviceId || ''), '网络拓扑管理软件 · 三层邻居异常',
      String(first.device || first.host || '') + '：共 ' + items.length + ' 条邻居异常（详见事件时间线）', levelOf('proto'));
  }
  return { ok: true, recorded: n };
});

/* ---- 在线升级（仅主窗口可调用）----
 * 源为 GitHub Releases：检查/下载/校验/换入全部在主进程完成，渲染层只收进度与结果。
 * apply 成功后延迟退出（trayQuitting 置位绕过「关窗到托盘」），由辅助进程拉起新版。 */
let updater = null;
function getUpdater() {
  if (!updater) {
    updater = new Updater({
      repo: '54gogogo10/nettopo',
      currentVersion: app.getVersion(),
      platform: process.platform,
      updateDir: app.getPath('userData') + path.sep + 'updates',
      // 便携版运行时 exe 是启动器自身（PORTABLE_EXECUTABLE_FILE 由打包器注入）；开发态指向 node_modules 的 electron，apply 会拒绝
      exePath: process.env.PORTABLE_EXECUTABLE_FILE || process.execPath,
      isPackaged: app.isPackaged
    });
    const push = (ch, data) => { if (mainWin && !mainWin.isDestroyed()) mainWin.webContents.send(ch, data); };
    updater.on('status', (s) => push('update:status', s));
    updater.on('progress', (p) => push('update:progress', p));
  }
  return updater;
}
ipcMain.handle('update:check', (e) => monitorGuard(e) ? getUpdater().check() : { ok: false, error: 'forbidden' });
ipcMain.handle('update:download', async (e) => {
  if (!monitorGuard(e)) return { ok: false, error: 'forbidden' };
  const u = getUpdater();
  // 资产信息一律以主进程实时拉取的 release 为准：渲染层回传的 assets 属不可信输入，
  // 直接采信其中的下载 URL 会让 SHA256 完整性校验退化为自证（exe 与清单都来自同一注入源），
  // 也绕过 check() 的「仅严格更新版本」约束（降级风险）。check 内部按平台 pickAssets 并核对版本。
  const c = await u.check();
  if (!c.ok || !c.update || !c.assets) return { ok: false, error: (c && c.error) || '当前没有可下载的升级资产' };
  return u.downloadAndVerify(c.assets);
});
ipcMain.handle('update:apply', async (e) => {
  if (!monitorGuard(e)) return { ok: false, error: 'forbidden' };
  const r = await getUpdater().apply();
  if (r && r.ok && r.restart) {
    // 先让 invoke 应答送达渲染层再退出；trayQuitting 置位绕过「关闭即隐藏到托盘」
    setTimeout(() => { trayQuitting = true; app.quit(); }, 600);
  }
  return r;
});
ipcMain.handle('update:cancel', (e) => monitorGuard(e) ? getUpdater().cancel() : { ok: false, error: 'forbidden' });
ipcMain.handle('update:reveal', (e) => {
  if (!monitorGuard(e)) return { ok: false, error: 'forbidden' };
  const fs = require('fs');
  const u = getUpdater();
  if (!u.pendingFile || !fs.existsSync(u.pendingFile)) return { ok: false, error: '尚无已下载的升级包' };
  // 只允许打开本模块升级目录内的文件（防渲染层借 IPC 揭示任意路径）
  const updatesRoot = u.updateDir.endsWith(path.sep) ? u.updateDir : u.updateDir + path.sep;
  if (!u.pendingFile.startsWith(updatesRoot)) return { ok: false, error: 'forbidden' };
  require('electron').shell.showItemInFolder(u.pendingFile);
  return { ok: true };
});

/* ---- 监控日志浏览器：目录树 + 内容读取（路径逐级白名单校验） ---- */
const LOG_DIR_RE = /^(\d{4}-\d{2}-\d{2})$/;
function safeLogComponent(name, allowDate) {
  name = String(name || '');
  /* 同 net-services._resolveFile 口径拒 ':'（NTFS 交替数据流 / c: 跨盘形态）；纵深防御，
   * 后续还有 date 正则与 startsWith(resolve) 边界终判兜底 */
  if (!name || name.indexOf('/') >= 0 || name.indexOf('\\') >= 0 || name.indexOf('..') >= 0 || name.indexOf(':') >= 0 || name.length > 200) return null;
  if (allowDate && !LOG_DIR_RE.test(name)) return null;
  return name;
}
ipcMain.handle('monitor:logs-tree', async (e) => {
  if (!monitorGuard(e)) return { ok: false, error: 'forbidden' };
  // 异步 IO：设备×日期目录可能上千个，逐个 lstatSync/readdirSync 会把主进程事件循环占满
  // （监控采集、托盘、全部 IPC 一起排队）。改用 fs.promises，语义与返回结构保持不变。
  const fsp = require('fs').promises;
  const base = monitor.logBaseDir;
  // 与 monitor-parse.sanitizeFilename 的清洗口径对齐：设备名可含中文全角括号/间隔号等，
  // 只要不含路径分隔符、':'、控制字符且以 .log 结尾即可（旧白名单过窄，这类日志永远列不出）
  const LOG_FILE_RE = /^[^\\/:*?"<>|\u0000-\u001f\u007f]{1,200}\.log$/;
  const devices = [];
  let names = [];
  try { names = await fsp.readdir(base); } catch (err) { names = []; }
  for (const dev of names) {
    const devDir = path.join(base, dev);
    let st;
    try { st = await fsp.lstat(devDir); } catch (err) { continue; }
    if (!st.isDirectory() || st.isSymbolicLink()) continue;
    const dates = [];
    let ds = [];
    try { ds = await fsp.readdir(devDir); } catch (err) { ds = []; }
    for (const d of ds) {
      if (!LOG_DIR_RE.test(d)) continue;
      const dDir = path.join(devDir, d);
      try { st = await fsp.lstat(dDir); } catch (err) { continue; }
      if (!st.isDirectory() || st.isSymbolicLink()) continue;
      const files = [];
      let fnames = [];
      try { fnames = await fsp.readdir(dDir); } catch (err) { fnames = []; }
      // 先按文件名白名单过滤再取量：readdir 是目录序（NTFS 近字母序/ext4 哈希序），
      // 直接触发 slice(-300) 会无差别丢弃白名单内的日志（列表查不到实际存在的文件）
      fnames = fnames.filter(f => LOG_FILE_RE.test(f));
      if (fnames.length > 1000) fnames = fnames.slice(-1000); // 病态目录兜底，正常每日滚动远达不到
      for (const f of fnames) {
        const full = path.join(dDir, f);
        try { st = await fsp.lstat(full); } catch (err) { continue; }
        if (!st.isFile() || st.isSymbolicLink()) continue;
        files.push({ name: f, time: st.mtimeMs, size: st.size });
      }
      files.sort((a, b) => (b.time - a.time) || (a.name < b.name ? 1 : -1));
      if (files.length) dates.push({ date: d, files: files.slice(0, 100) });
    }
    dates.sort((a, b) => (a.date < b.date ? 1 : -1));
    if (dates.length) devices.push({ device: dev, dates });
  }
  devices.sort((a, b) => (a.device < b.device ? 1 : -1));
  return { ok: true, devices };
});
ipcMain.handle('monitor:logs-read', (e, p) => {
  if (!monitorGuard(e)) return { ok: false, error: 'forbidden' };
  const device = safeLogComponent(p && p.device, false);
  const date = safeLogComponent(p && p.date, true);
  const file = safeLogComponent(p && p.file, false);
  if (!device || !date || !file || !/^[^\\/:*?"<>|\u0000-\u001f\u007f]{1,200}\.log$/.test(file)) return { ok: false, error: '非法的日志文件路径' };
  const fs = require('fs');
  const full = monitor.logBaseDir + path.sep + device + path.sep + date + path.sep + file;
  // 边界终判：device/date/file 均已过 safeLogComponent 白名单，纵深兜底拼接结果仍在日志库内
  if (!full.startsWith(path.resolve(monitor.logBaseDir) + path.sep)) return { ok: false, error: '非法的日志文件路径' };
  try {
    const st = fs.lstatSync(full);
    if (!st.isFile() || st.isSymbolicLink()) return { ok: false, error: '日志文件不存在' };
    // 超 4MB 只读尾部（丢弃首个残缺半行）：与 logs-search 的尾部读取同口径，命中行号保持可对齐；
    // 渲染层按 truncated 标记提示「仅显示末尾 4MB」
    let content = '', truncated = false;
    if (st.size > 4 * 1024 * 1024) {
      truncated = true;
      const fd = fs.openSync(full, 'r');
      try {
        const buf = Buffer.alloc(4 * 1024 * 1024);
        fs.readSync(fd, buf, 0, buf.length, st.size - buf.length);
        content = buf.toString('utf8');
        const nl = content.indexOf('\n');
        if (nl >= 0) content = content.slice(nl + 1);
      } finally {
        try { fs.closeSync(fd); } catch (err2) { /* ignore */ }
      }
    } else {
      content = fs.readFileSync(full, 'utf8');
    }
    return { ok: true, content, size: st.size, truncated };
  } catch (err) {
    return { ok: false, error: '读取日志失败' };
  }
});

ipcMain.handle('monitor:logs-search', (e, p) => {
  if (!monitorGuard(e)) return Promise.resolve({ ok: false, error: 'forbidden' });
  const keyword = String((p && p.keyword) || '').trim().slice(0, 200);
  if (!keyword) return Promise.resolve({ ok: false, error: '关键字为空' });
  // 检索在工作线程内执行：大目录（300 文件 × 4MB）的同步扫描不再冻结主进程
  return searchMonitorLogs(monitor.logBaseDir, keyword);
});

/* ---- 设备配置备份 IPC（复用 monitorGuard 防越权） ---- */
function backupCfgPath(p) {
  const device = String((p && p.device) || '');
  const host = String((p && p.host) || '');
  if (!device || !host || device.indexOf('..') >= 0 || host.indexOf('..') >= 0) return null;
  return { device, host };
}
/* 读两份备份做行级 diff（同设备两份 / 跨设备漂移共用）。与自动备份的变更判定同口径：
 * 先按「易变行忽略规则」过滤，界面看到的差异就是会触发告警的那些差异 */
function diffBackupFiles(a, b) {
  const ra = configBackup.read(a.device, a.host, a.name), rb = configBackup.read(b.device, b.host, b.name);
  if (!ra.ok || !rb.ok) return { ok: false, error: '读取备份失败：' + ((ra.error || rb.error) || '') };
  return ConfigBackupStore.diffConfigText(ra.content, rb.content, configIgnoreRules());
}
ipcMain.handle('backupcfg:hosts', (e) => monitorGuard(e) ? configBackup.hosts() : { ok: false, error: 'forbidden' });
ipcMain.handle('backupcfg:list', (e, p) => {
  if (!monitorGuard(e)) return { ok: false, error: 'forbidden' };
  const dh = backupCfgPath(p);
  return dh ? configBackup.list(dh.device, dh.host) : { ok: false, error: '非法的设备/主机' };
});
ipcMain.handle('backupcfg:read', (e, p) => {
  if (!monitorGuard(e)) return { ok: false, error: 'forbidden' };
  const dh = backupCfgPath(p);
  return dh ? configBackup.read(dh.device, dh.host, String((p && p.name) || '')) : { ok: false, error: '非法的设备/主机' };
});
ipcMain.handle('backupcfg:remove', (e, p) => {
  if (!monitorGuard(e)) return { ok: false, error: 'forbidden' };
  const dh = backupCfgPath(p);
  return dh ? configBackup.remove(dh.device, dh.host, String((p && p.name) || '')) : { ok: false, error: '非法的设备/主机' };
});
ipcMain.handle('backupcfg:diff', (e, p) => {
  if (!monitorGuard(e)) return { ok: false, error: 'forbidden' };
  const dh = backupCfgPath(p);
  if (!dh) return { ok: false, error: '非法的设备/主机' };
  const a = String((p && p.a) || ''), b = String((p && p.b) || '');
  if (!a || !b) return { ok: false, error: '请选择两份备份' };
  if (a === b) return { ok: false, error: '请选择两份不同的备份' };
  return diffBackupFiles({ device: dh.device, host: dh.host, name: a }, { device: dh.device, host: dh.host, name: b });
});
/* 跨设备对比（配置漂移）：两台设备各选一份备份，与同设备对比同口径走忽略规则 + 行级 diff */
ipcMain.handle('backupcfg:diff-cross', (e, p) => {
  if (!monitorGuard(e)) return { ok: false, error: 'forbidden' };
  const A = backupCfgPath(p && p.a), B = backupCfgPath(p && p.b);
  if (!A || !B) return { ok: false, error: '非法的设备/主机' };
  const na = String((p && p.a && p.a.name) || ''), nb = String((p && p.b && p.b.name) || '');
  if (!na || !nb) return { ok: false, error: '请为两台设备各选择一份备份' };
  if (A.device === B.device && A.host === B.host && na === nb) return { ok: false, error: '请选择不同的备份' };
  return diffBackupFiles({ device: A.device, host: A.host, name: na }, { device: B.device, host: B.host, name: nb });
});
/* 配置备份全文检索：跨设备/跨时间找一行配置。扫描在独立工作线程内完成，避免大备份库冻结主进程；
 * 备份库根目录由主进程给，渲染层只能提交查询条件，拿不到任意路径。 */
ipcMain.handle('backupcfg:search', (e, p) => {
  if (!monitorGuard(e)) return { ok: false, error: 'forbidden' };
  return searchConfigBackups(configBackup.baseDir, p || {});
});
ipcMain.handle('backupcfg:open', (e) => {
  if (!monitorGuard(e)) return { ok: false, error: 'forbidden' };
  try { require('fs').mkdirSync(configBackup.baseDir, { recursive: true }); } catch (err) { /* ignore */ }
  return require('electron').shell.openPath(configBackup.baseDir).then(() => ({ ok: true }), (err) => ({ ok: false, error: String(err && err.message || err) }));
});

/* ---- 配置变更判定的易变行忽略规则（全局设置，仅主窗口可改）---- */
ipcMain.handle('backupcfg:ignore-get', (e) => {
  if (!monitorGuard(e)) return { ok: false, error: 'forbidden', rules: [], defaults: [] };
  return { ok: true, rules: configIgnoreRules(), defaults: DEFAULT_IGNORE_RULES.slice(), isDefault: !Array.isArray(loadAppSettings().configIgnoreRules) };
});
ipcMain.handle('backupcfg:ignore-set', (e, p) => {
  if (!monitorGuard(e)) return { ok: false, error: 'forbidden' };
  const list = (p && Array.isArray(p.rules)) ? p.rules.slice(0, 200) : [];
  const norm = normalizeIgnoreRules(list);
  if (!norm.ok) return { ok: false, error: norm.error };
  loadAppSettings().configIgnoreRules = norm.rules;
  if (!saveAppSettings()) return { ok: false, error: '忽略规则写入设置失败，本次修改未保存' };
  monitor.setIgnoreRules(() => configIgnoreRules());   // 立即生效，不必重启监控任务
  return { ok: true, rules: norm.rules };
});
ipcMain.handle('backupcfg:ignore-reset', (e) => {
  if (!monitorGuard(e)) return { ok: false, error: 'forbidden' };
  delete loadAppSettings().configIgnoreRules;
  if (!saveAppSettings()) return { ok: false, error: '恢复默认忽略规则写入设置失败' };
  monitor.setIgnoreRules(() => configIgnoreRules());
  return { ok: true, rules: DEFAULT_IGNORE_RULES.slice() };
});

/* ---- 内置网络服务 IPC（TFTP / FTP / Syslog，仅主窗口可调用） ---- */
/** 内置网络服务配置的对外视图：机密字段一律清空，只回「是否已设置」布尔。
 *  运行态明文（FTP 口令、SNMPv3 auth/priv 口令）只在主进程内使用——与凭据库/AI 密钥
 *  「明文不回渲染层」的口径一致。新生成的随机 FTP 口令经 _generatedFtpPassword 单独下发
 * （设备侧 copy 命令必须用到，属于一次性告知；不是已存口令的读取通道）。 */
function netSvcPublicCfg(cfg, generatedPwd) {
  const out = JSON.parse(JSON.stringify(cfg || {}));
  const set = { ftpPassword: false, v3AuthPass: false, v3PrivPass: false };
  if (out.ftp && typeof out.ftp === 'object') { set.ftpPassword = !!out.ftp.password; out.ftp.password = ''; }
  if (out.trap && out.trap.v3 && typeof out.trap.v3 === 'object') {
    set.v3AuthPass = !!out.trap.v3.authPass; out.trap.v3.authPass = '';
    set.v3PrivPass = !!out.trap.v3.privPass; out.trap.v3.privPass = '';
  }
  delete out._ftpPasswordChanged;
  out._secretSet = set;
  if (generatedPwd) out._generatedFtpPassword = generatedPwd;
  return out;
}
ipcMain.handle('netsvc:get', (e) => {
  if (!monitorGuard(e)) return { ok: false, error: 'forbidden' };
  return { ok: true, cfg: netSvcPublicCfg(netSvc.getConfig()), status: netSvc.status(), ips: localIPv4s() };
});
ipcMain.handle('netsvc:set', async (e, p) => {
  if (!monitorGuard(e)) return { ok: false, error: 'forbidden' };
  const cfg = (p && p.cfg && typeof p.cfg === 'object') ? p.cfg : {};
  // 渲染层载荷尺寸封顶（纵深）：正常面板载荷 < 4KB，超限视为异常输入直接拒绝，
  // 防 settings.json 被无界撑大（applyConfig 内各字段本身有白名单归一化）
  try { if (Buffer.byteLength(JSON.stringify(cfg), 'utf8') > 64 * 1024) return { ok: false, error: '配置载荷过大' }; } catch (err) { return { ok: false, error: '配置载荷无效' }; }
  // 机密字段留空 = 保持原值（面板回显已被清空，空串不能当成「清空口令」）
  {
    const curCfg = netSvc.getConfig() || {};
    // 仅启用的服务才需要继承/校验口令：FTP 关闭时默认口令不参与启动，
    // 若仍按机密字段处理，Linux 无 keyring（safeStorage 不可用）会整次保存被拒。
    if (cfg.ftp && cfg.ftp.enabled && typeof cfg.ftp === 'object' && cfg.ftp.password === '' && curCfg.ftp && curCfg.ftp.password) {
      cfg.ftp.password = curCfg.ftp.password;
    }
    if (cfg.trap && cfg.trap.v3 && typeof cfg.trap.v3 === 'object' && curCfg.trap && curCfg.trap.v3) {
      for (const f of ['authPass', 'privPass']) {
        if (cfg.trap.v3[f] === '' && curCfg.trap.v3[f]) cfg.trap.v3[f] = curCfg.trap.v3[f];
      }
    }
  }
  // SNMP v3 用户名与认证口令必须成对：只填用户名会让 normalizeV3User 静默降级为 noAuth，
  // 此后同网段任意主机都能伪造（含空用户名的）明文 Trap 进系统通知与事件时间线。
  // 要收无认证 Trap 就清空用户名（v3 接收整体不启用），不存在「填了用户却不认证」的合法形态。
  if (cfg.trap && cfg.trap.v3 && typeof cfg.trap.v3 === 'object') {
    const vu = String(cfg.trap.v3.user || '').trim();
    if (vu && !String(cfg.trap.v3.authPass || '')) {
      return { ok: false, error: 'SNMP v3 已填用户名但未填认证口令：请补全认证口令，或清空用户名（不用 v3 接收）' };
    }
  }
  // 口令类字段一律要求系统加密可用：不可用时整次保存拒绝（此前会明文写进 settings.json）
  {
    const wantSecret = (cfg.ftp && cfg.ftp.enabled && typeof cfg.ftp.password === 'string' && cfg.ftp.password && cfg.ftp.password.indexOf(ENC_PREFIX) !== 0)
      || (cfg.trap && cfg.trap.enabled && cfg.trap.v3 && typeof cfg.trap.v3 === 'object' && ['authPass', 'privPass'].some(f => typeof cfg.trap.v3[f] === 'string' && cfg.trap.v3[f]));
    if (wantSecret && !secretsEncryptable()) return { ok: false, error: SECRET_STORE_ERR };
  }
  const status = await netSvc.applyConfig(cfg);
  // 落盘用 applyConfig 后的「生效配置」：normalizeConfig 可能把默认/空 FTP 口令替换为随机口令，
  // 若仍落盘原始 payload，重启后又会生成新随机口令，设备侧配置的 copy 口令每次重启即失效
  const effective = netSvc.getConfig();
  const ftpPasswordChanged = !!effective._ftpPasswordChanged;
  // 运行态用明文；落盘前把 FTP 口令密文化（与项目「密码经 safeStorage 落盘」惯例对齐，
  // 此前明文写 settings.json，本机其他用户可读）
  try {
    const stored = JSON.parse(JSON.stringify(effective));
    delete stored._ftpPasswordChanged;
    if (stored.ftp && typeof stored.ftp === 'object' && typeof stored.ftp.password === 'string'
      && stored.ftp.password && stored.ftp.password.indexOf(ENC_PREFIX) !== 0) {
      stored.ftp.password = encryptSecretValue(stored.ftp.password);
    }
    // Trap v3 口令同样密文化落盘
    if (stored.trap && typeof stored.trap === 'object' && stored.trap.v3 && typeof stored.trap.v3 === 'object') {
      for (const f of ['authPass', 'privPass']) {
        if (typeof stored.trap.v3[f] === 'string' && stored.trap.v3[f] && stored.trap.v3[f].indexOf(ENC_PREFIX) !== 0) {
          stored.trap.v3[f] = encryptSecretValue(stored.trap.v3[f]);
        }
      }
    }
    loadAppSettings().netSvc = stored;
    if (!saveAppSettings()) return { ok: false, error: '网络服务设置写入失败（FTP 口令等未落盘，重启后会丢失）' };
  } catch (err) { /* 运行态已生效；落盘失败在下方返回值里如实提示 */ }
  return { ok: true, cfg: netSvcPublicCfg(effective, ftpPasswordChanged ? effective.ftp.password : ''), status, ftpPasswordChanged };
});
ipcMain.handle('netsvc:files', (e) => monitorGuard(e) ? netSvc.listFiles() : { ok: false, error: 'forbidden' });
ipcMain.handle('netsvc:file-read', (e, p) => monitorGuard(e) ? netSvc.readFile(p) : { ok: false, error: 'forbidden' });
ipcMain.handle('netsvc:file-delete', (e, p) => monitorGuard(e) ? netSvc.deleteFile(p) : { ok: false, error: 'forbidden' });
ipcMain.handle('netsvc:import', (e, p) => monitorGuard(e) ? netSvc.importBackup(p) : { ok: false, error: 'forbidden' });
ipcMain.handle('netsvc:syslog-tail', (e, p) => monitorGuard(e) ? netSvc.syslogTail(p && p.since) : { ok: false, error: 'forbidden' });
ipcMain.handle('netsvc:trap-tail', (e, p) => monitorGuard(e) ? netSvc.trapTail(p && p.since) : { ok: false, error: 'forbidden' });
/* NetFlow / IPFIX 收集：明细增量 / 会话 TopN / 过滤查询 / 清空（数据在内存，重启即清） */
ipcMain.handle('netsvc:netflow-tail', (e, p) => monitorGuard(e) ? netSvc.netflowTail(p && p.since) : { ok: false, error: 'forbidden' });
ipcMain.handle('netsvc:netflow-sessions', (e, p) => monitorGuard(e) ? netSvc.netflowSessions(p && p.topN) : { ok: false, error: 'forbidden' });
ipcMain.handle('netsvc:netflow-flows', (e, p) => monitorGuard(e) ? netSvc.netflowFlows(p) : { ok: false, error: 'forbidden' });
ipcMain.handle('netsvc:netflow-clear', (e) => monitorGuard(e) ? netSvc.netflowClear() : { ok: false, error: 'forbidden' });
/* NetFlow 小时快照（跨重启的会话排行：内存聚合重启即清，小时快照按 JSONL 落盘保留 30 天） */
ipcMain.handle('netsvc:netflow-hourly', (e, p) => monitorGuard(e) ? netSvc.netflowHourly(p && p.hours) : { ok: false, error: 'forbidden', items: [] });
ipcMain.handle('netsvc:syslog-search', (e, p) => monitorGuard(e) ? netSvc.syslogSearch(p) : { ok: false, error: 'forbidden' });
ipcMain.handle('netsvc:open-folder', (e, p) => {
  if (!monitorGuard(e)) return { ok: false, error: 'forbidden' };
  const dir = netSvc.dirOf(String((p && p.svc) || ''));
  if (!dir) return { ok: false, error: '未知的服务' };
  return require('electron').shell.openPath(dir).then(() => ({ ok: true, dir }), (err) => ({ ok: false, error: String(err && err.message || err) }));
});

/* ---- Syslog 历史日志文件只读通道（AI 解析日志的取数口；仅主窗口可调用）----
 * 目录结构：<netSvc.syslogDir>/<主机目录>/<YYYY-MM-DD>.log，逐级白名单校验（与 monitor:logs-read 同口径） */
ipcMain.handle('netsvc:syslog-files', (e) => {
  if (!monitorGuard(e)) return { ok: false, error: 'forbidden' };
  const fs = require('fs');
  const base = netSvc.syslogDir;
  const hosts = [];
  let names = [];
  try { names = fs.readdirSync(base); } catch (err) { names = []; }
  for (const host of names) {
    const hDir = path.join(base, host);
    let st;
    try { st = fs.lstatSync(hDir); } catch (err) { continue; }
    if (!st.isDirectory() || st.isSymbolicLink()) continue;
    const dates = [];
    let ds = [];
    try { ds = fs.readdirSync(hDir); } catch (err) { ds = []; }
    for (const d of ds) {
      const m = d.match(/^(\d{4}-\d{2}-\d{2})\.log$/);
      if (!m) continue;
      const full = path.join(hDir, d);
      let fst;
      try { fst = fs.lstatSync(full); } catch (err) { continue; }
      if (!fst.isFile() || fst.isSymbolicLink()) continue;
      dates.push({ date: m[1], name: d, size: fst.size, time: fst.mtimeMs });
    }
    dates.sort((a, b) => (a.date < b.date ? 1 : -1));
    if (dates.length) hosts.push({ host, dates: dates.slice(0, 120) });
  }
  hosts.sort((a, b) => (a.host < b.host ? 1 : -1));
  return { ok: true, hosts };
});
ipcMain.handle('netsvc:syslog-read', (e, p) => {
  if (!monitorGuard(e)) return { ok: false, error: 'forbidden' };
  const host = safeLogComponent(p && p.host, false);
  const date = safeLogComponent(p && p.date, true);
  if (!host || !date) return { ok: false, error: '非法的日志文件路径' };
  const fs = require('fs');
  const full = netSvc.syslogDir + path.sep + host + path.sep + date + '.log';
  // 边界终判：host/date 均已过 safeLogComponent 白名单，纵深兜底拼接结果仍在 syslog 库内
  if (!full.startsWith(path.resolve(netSvc.syslogDir) + path.sep)) return { ok: false, error: '非法的日志文件路径' };
  try {
    const st = fs.lstatSync(full);
    if (!st.isFile() || st.isSymbolicLink()) return { ok: false, error: '日志文件不存在' };
    // 超 4MB 只读尾部（丢弃首个残缺半行）：与 monitor:logs-read 同口径
    let content = '', truncated = false;
    if (st.size > 4 * 1024 * 1024) {
      truncated = true;
      const fd = fs.openSync(full, 'r');
      try {
        const buf = Buffer.alloc(4 * 1024 * 1024);
        fs.readSync(fd, buf, 0, buf.length, st.size - buf.length);
        content = buf.toString('utf8');
        const nl = content.indexOf('\n');
        if (nl >= 0) content = content.slice(nl + 1);
      } finally {
        try { fs.closeSync(fd); } catch (err2) { /* ignore */ }
      }
    } else {
      content = fs.readFileSync(full, 'utf8');
    }
    return { ok: true, content, size: st.size, truncated };
  } catch (err) {
    return { ok: false, error: '读取日志失败' };
  }
});

/* ---- AI 解析（LLM，仅主窗口可调用）----
 * OpenAI 兼容接口的调用全部在主进程完成（渲染层 CSP 禁止直连外网）；
 * API Key 经 safeStorage 密文存 settings.json 的 ai 键，明文只在主进程内存中出现、不回传渲染层。 */
/** 已存 API Key 只随 https 端点出网：http:// baseUrl 不自动附带已存 Key。
 *  否则渲染层被注入后仅需 `ai:set-config({baseUrl:'http://attacker'})`（不动 Key 字段）再触发任意
 *  一次请求，主进程就会把用户已存的 Key 明文发往攻击者（CSP 禁渲染层直连、但主进程代发不受限）。 */
function isHttpsUrl(u) {
  try { return new URL(String(u)).protocol === 'https:'; } catch (e) { return false; }
}
/** 端点主机（小写 host:port）：已存 API Key 的绑定键——Key 只在它被保存时的那台主机上出网 */
function aiHostOf(u) {
  try { const p = new URL(String(u)); return (p.hostname || '').toLowerCase() + ':' + (p.port || (p.protocol === 'https:' ? '443' : '80')); } catch (e) { return ''; }
}
/** 端点变更审计：API 地址被改动会决定「凭据与数据发往哪台主机」，是本应用最敏感的可写配置之一。
 *  记录到 userData/ai-endpoint.log，使「渲染层被注入后改端点」这类行为事后可查（不是无声的）。 */
function logAiEndpointChange(from, to) {
  try {
    const line = '[' + new Date().toISOString() + '] AI 端点变更：' + (from || '(未配置)') + ' → ' + (to || '(清空)') + '\n';
    fs.appendFileSync(path.join(app.getPath('userData'), 'ai-endpoint.log'), line, 'utf8');
  } catch (e) { /* 审计日志失败不影响主流程 */ }
}
function aiCfgFromSettings() {
  const s = loadAppSettings().ai || {};
  const baseUrl = typeof s.baseUrl === 'string' ? s.baseUrl : '';
  const apiKeyStored = s.apiKeyEnc ? decryptSecretValue(s.apiKeyEnc) : '';
  // 已存 Key **只随它被保存时的那台主机出网**：仅挡 http 是不够的——渲染层只要把 baseUrl 改成
  // 攻击者的 https 地址（ai:set-config 不动 Key 字段，或 ai:list-models 空 Key 触发回退），主进程就会
  // 把 Key 作为 Authorization 头发出去。绑定主机后，「改端点」这一动作本身带不走凭据。
  // 兼容旧配置：升级前保存的 Key 没有 apiKeyHost，首次使用时就地绑定到当前端点（不改变既有行为）。
  if (apiKeyStored && !s.ai_host) { s.ai_host = aiHostOf(baseUrl); try { saveAppSettings(); } catch (e) { /* ignore */ } }
  const hostOk = !apiKeyStored || !s.ai_host || aiHostOf(baseUrl) === s.ai_host;
  const apiKey = (apiKeyStored && hostOk && isHttpsUrl(baseUrl)) ? apiKeyStored : ''; // 非 https 或主机不符：不带 Key
  return {
    baseUrl,
    model: typeof s.model === 'string' ? s.model : '',
    apiKey,
    apiKeyStored,
    // 有已存 Key 但当前端点主机与保存时不一致：界面据此提示「端点已改，请重新填写 API Key」
    apiKeyHostMismatch: !!(apiKeyStored && s.ai_host && aiHostOf(baseUrl) !== s.ai_host),
    maxInputKB: Number(s.maxInputKB) > 0 ? Math.min(2048, Math.floor(Number(s.maxInputKB))) : DEFAULT_MAX_INPUT_KB,
    protocol: validateProtocol(s.protocol)
  };
}
/** 分析记录库（惰性单例，库存 userData/ai-analysis） */
let aiHistory = null;
function getAiHistory() {
  if (!aiHistory) aiHistory = new AiHistoryStore(path.join(app.getPath('userData'), 'ai-analysis'));
  return aiHistory;
}
/** 进行中的分析客户端（ai:cancel 的取消目标；客户端按次新建，结束即清空） */
let aiActiveClient = null;
ipcMain.handle('ai:get-config', (e) => {
  if (!monitorGuard(e)) return { ok: false, error: 'forbidden' };
  const c = aiCfgFromSettings();
  return { ok: true, baseUrl: c.baseUrl, model: c.model, maxInputKB: c.maxInputKB, protocol: c.protocol, apiKeySet: !!c.apiKeyStored, apiKeyMasked: maskKey(c.apiKeyStored), apiKeyHttpBlocked: !!c.apiKeyStored && !c.apiKey, apiKeyHostMismatch: !!c.apiKeyHostMismatch };
});
ipcMain.handle('ai:set-config', (e, p) => {
  if (!monitorGuard(e)) return { ok: false, error: 'forbidden' };
  const s = loadAppSettings();
  if (!s.ai || typeof s.ai !== 'object') s.ai = {};
  let keyClearedByEndpoint = false;
  if (p && 'protocol' in p) s.ai.protocol = validateProtocol(p.protocol);
  if (p && 'baseUrl' in p) {
    const base = validateBaseUrl(p.baseUrl); // 空值合法（表示未配置）；非法格式直接拒绝并提示
    if (!base && String(p.baseUrl || '').trim()) return { ok: false, error: 'API 地址无效：需以 http:// 或 https:// 开头' };
    if (aiHostOf(base) !== aiHostOf(s.ai.baseUrl)) {
      logAiEndpointChange(s.ai.baseUrl, base); // 端点变更留痕
      // 端点换了主机：已存 Key 立即作废，必须重新填写。否则「先改端点、再触发 ai:test/list-models」
      // 这条组合拳就能把旧 Key 作为 Authorization 发往新主机（无 ai_host 的旧配置尤其明显）。
      if (s.ai.apiKeyEnc) { delete s.ai.apiKeyEnc; delete s.ai.ai_host; keyClearedByEndpoint = true; }
    }
    s.ai.baseUrl = base;
  }
  if (p && 'model' in p) s.ai.model = String(p.model || '').trim().slice(0, 200);
  if (p && 'maxInputKB' in p) {
    const n = Math.floor(Number(p.maxInputKB));
    s.ai.maxInputKB = (n >= 4 && n <= 2048) ? n : DEFAULT_MAX_INPUT_KB;
  }
  if (p && p.clearApiKey) { delete s.ai.apiKeyEnc; delete s.ai.ai_host; }
  else if (p && typeof p.apiKey === 'string' && p.apiKey) {
    // 空串=保持不变；限长与 secure:encrypt 口径一致。保存 Key 的同时绑定当前端点主机：
    // 之后无论谁改动 baseUrl，这把 Key 都不会被发往别的主机（见 aiCfgFromSettings）
    if (!secretsEncryptable()) return { ok: false, error: SECRET_STORE_ERR };
    s.ai.apiKeyEnc = encryptSecretValue(p.apiKey.slice(0, 4096));
    s.ai.ai_host = aiHostOf(s.ai.baseUrl);
  }
  if (!saveAppSettings()) return { ok: false, error: 'AI 配置写入失败（磁盘只读或文件被占用），本次修改未保存' };
  const c = aiCfgFromSettings();
  return { ok: true, baseUrl: c.baseUrl, model: c.model, maxInputKB: c.maxInputKB, protocol: c.protocol, apiKeySet: !!c.apiKeyStored, apiKeyMasked: maskKey(c.apiKeyStored), apiKeyHttpBlocked: !!c.apiKeyStored && !c.apiKey, apiKeyHostMismatch: !!c.apiKeyHostMismatch, apiKeyCleared: keyClearedByEndpoint };
});
ipcMain.handle('ai:test', async (e) => {
  if (!monitorGuard(e)) return { ok: false, error: 'forbidden' };
  const client = new AiClient(aiCfgFromSettings());
  return client.test();
});
ipcMain.handle('ai:list-models', async (e, p) => {
  if (!monitorGuard(e)) return { ok: false, error: 'forbidden' };
  const protocol = validateProtocol(p && p.protocol);
  const baseUrl = String((p && p.baseUrl) || '');
  if (!validateBaseUrl(baseUrl)) return { ok: false, error: '请先填写有效的 API 地址（http:// 或 https:// 开头）' };
  // 表单未填 Key 时回退已保存的 Key（编辑已配置服务时不必重复输入）；但必须同时满足：
  // ① https；② 该端点主机与 Key 保存时的主机一致。否则渲染层只要传一个自己的 https 地址
  // 就能借这次回退把已存 Key 作为 Authorization 头发往任意主机（仅挡 http 挡不住这条路）。
  let apiKey = String((p && p.apiKey) || '');
  const cfg = aiCfgFromSettings();
  if (!apiKey && isHttpsUrl(baseUrl) && cfg.apiKey && aiHostOf(baseUrl) === aiHostOf(cfg.baseUrl)) apiKey = cfg.apiKey;
  const client = new AiClient({ baseUrl, apiKey, protocol });
  return client.listModels();
});
ipcMain.handle('ai:analyze', async (e, p) => {
  if (!monitorGuard(e)) return { ok: false, error: 'forbidden' };
  // 单飞：分析客户端按次新建，若并发发起，aiActiveClient 会被覆盖、ai:cancel 只能取消最近一次，
  // 先前的分析无法停止且 chunk 推送交错——与 AiClient 自身的「进行中拒绝新请求」语义保持一致
  if (aiActiveClient) return { ok: false, error: '已有分析正在进行中，请先取消或等待完成' };
  const kind = String((p && p.kind) || '');
  if (kind !== 'config' && kind !== 'syslog' && kind !== 'monlog' && kind !== 'compliance' && kind !== 'daily') return { ok: false, error: '未知的分析类型' };
  const content = String((p && p.content) == null ? '' : p.content);
  if (!content.trim()) return { ok: false, error: '分析内容为空' };
  if (Buffer.byteLength(content, 'utf8') > 32 * 1024 * 1024) return { ok: false, error: '分析内容过大' };
  const client = new AiClient(aiCfgFromSettings());
  if (!client.ready) return { ok: false, error: !client.baseUrl ? '请先在 AI 设置中配置 API 地址' : '请先在 AI 设置中配置模型名' };
  // 输入按设置上限截断（日志保尾部，其余保头部），再组装提示词
  const cut = truncateText(content, (aiCfgFromSettings().maxInputKB || DEFAULT_MAX_INPUT_KB) * 1024, kind === 'syslog' || kind === 'monlog' ? 'tail' : 'head');
  const messages = kind === 'config' ? buildConfigPrompt(cut.text, p && p.extra)
    : kind === 'compliance' ? buildCompliancePrompt(cut.text, p && p.extra)
    : kind === 'daily' ? buildDailyReportPrompt(cut.text, p && p.extra)
    : buildLogPrompt(kind, cut.text, p && p.extra);
  const title = String((p && p.title) || '').slice(0, 200);
  // 流式增量批量转发主窗口（120ms 合批，避免高频 IPC 淹没渲染层）。
  // 注意只走 chat 的 onDelta 回调一条通道：AiClient 的 'chunk' 事件对同一批增量也会再发一次，
  // 两路同时挂会把每段增量重复推送（界面逐句出现两遍直到完成态覆盖）
  const push = (ch, data) => { if (mainWin && !mainWin.isDestroyed()) mainWin.webContents.send(ch, data); };
  let pend = '';
  let lastFlush = Date.now();
  const onDelta = (d) => {
    pend += d;
    const now = Date.now();
    if (now - lastFlush >= 120) { lastFlush = now; if (pend) { push('ai:chunk', { text: pend }); pend = ''; } }
  };
  aiActiveClient = client;
  let r;
  try { r = await client.chat({ messages, onDelta }); }
  finally { aiActiveClient = null; } // 异常路径同样释放单飞锁，防后续分析被永久拒绝
  if (pend) push('ai:chunk', { text: pend });
  if (r && r.ok) {
    // 成功的分析落历史库（含截断标注），供「分析记录」回看/导出
    const hist = getAiHistory().add({
      kind, title, model: r.model || client.model, ms: r.ms, usage: r.usage,
      content: (cut.truncated ? '【输入已截断：原文共 ' + cut.totalBytes + ' 字节】\n\n' : '') + r.text
    });
    if (!hist.ok) console.warn('[ai] 分析记录保存失败：' + hist.error);
  }
  return r;
});
/* ---- Web Shell AI 命令助手：自然语言需求 → 终端命令（主窗口与 Shell 窗口均可发起） ---- */
const aiShellClients = new Set(); // 进行中的命令生成客户端（ai:cancel 一并取消）
ipcMain.handle('ai:cancel', (e) => {
  // 取消属无害操作：主窗口（分析/命令生成）与 Shell 窗口（命令生成）均可发起
  if (!monitorGuard(e) && !shellSender(e)) return { ok: false, error: 'forbidden' };
  // 客户端按次新建（防重入），进行中的请求挂在最近一次分析上：用模块级引用兜底取消
  if (aiActiveClient) aiActiveClient.cancel();
  for (const c of aiShellClients) c.cancel();
  return { ok: true };
});
ipcMain.handle('ai:history-list', (e) => monitorGuard(e) ? getAiHistory().list() : { ok: false, error: 'forbidden' });
ipcMain.handle('ai:history-read', (e, p) => monitorGuard(e) ? getAiHistory().read(String((p && p.name) || '')) : { ok: false, error: 'forbidden' });
ipcMain.handle('ai:history-remove', (e, p) => monitorGuard(e) ? getAiHistory().remove(String((p && p.name) || '')) : { ok: false, error: 'forbidden' });
ipcMain.handle('ai:history-clear', (e) => monitorGuard(e) ? getAiHistory().clear() : { ok: false, error: 'forbidden' });
ipcMain.handle('ai:shell-chat', async (e, p) => {
  if (!shellSender(e)) return { ok: false, error: 'forbidden' };
  const requirement = String((p && p.requirement) || '').trim();
  if (!requirement) return { ok: false, error: '需求描述为空' };
  if (requirement.length > 4000) return { ok: false, error: '需求描述过长（上限 4000 字符）' };
  const client = new AiClient(aiCfgFromSettings());
  if (!client.ready) return { ok: false, error: '请先在主窗口菜单「AI 设置」中配置 API 地址与模型名' };
  // 终端上下文保尾部截断（提示词注入面收敛：内容在提示词中声明为不可信数据）
  const cut = truncateText(String((p && p.termContext) == null ? '' : p.termContext), 32 * 1024, 'tail');
  // 设备类型注入（SHELL_DEVICE_TYPES 白名单键，非法值回落 auto 不注入）；生成类型 cmd/config
  const kind = (p && p.kind === 'config') ? 'config' : 'cmd';
  const messages = buildShellPrompt(requirement, cut.text, String((p && p.deviceType) || ''), kind);
  // 并发上限：渲染层异常时不得同时发起任意数量 LLM 请求（各持 socket/定时器，空耗配额与内存）
  if (aiShellClients.size >= 4) return { ok: false, error: '命令生成请求过多，请稍候再试' };
  aiShellClients.add(client);
  try {
    const r = await client.chat({ messages, maxTokens: kind === 'config' ? 4096 : 1024 });
    if (!r.ok) return r;
    // 配置段行数放宽到 40（配置变更序列较长）
    const parsed = parseShellCommands(r.text, kind === 'config' ? 40 : 10);
    return {
      ok: parsed.ok, commands: parsed.commands, refused: parsed.refused, reason: parsed.reason,
      reply: r.text, model: r.model || client.model, ms: r.ms
    };
  } finally {
    aiShellClients.delete(client);
  }
});

/* ---- AI 巡检日报定时生成（默认关闭；设置存 settings.aiDaily）----
 * 到点在主进程组装巡检快照（monitor.status + 事件 + 在线率）→ 调 AI 生成 → 存「分析记录」并弹通知。
 * 快照与提示词组装全部在主进程完成；AI 未配置时跳过并提示。 */
const p2n = (n) => String(n).padStart(2, '0');
function fmtDTMain(d) {
  return d.getFullYear() + '-' + p2n(d.getMonth() + 1) + '-' + p2n(d.getDate())
    + ' ' + p2n(d.getHours()) + ':' + p2n(d.getMinutes()) + ':' + p2n(d.getSeconds());
}
function buildDailySnapshotMain() {
  const jobs = monitor.status();
  const lines = [];
  const statOk = jobs.filter(j => !j.alert && j.probeOk !== false && j.state === 'monitoring').length;
  lines.push('【概览】巡检时间：' + fmtDTMain(new Date()));
  lines.push('监控任务 ' + jobs.length + ' 台：在线 ' + statOk
    + '，离线 ' + jobs.filter(j => j.probeOk === false).length
    + '，告警中 ' + jobs.filter(j => !!j.alert).length
    + '，配置备份覆盖 ' + jobs.filter(j => j.backupEnabled).length + ' 台。');
  lines.push('');
  lines.push('【设备明细】');
  if (!jobs.length) lines.push('（无监控任务）');
  for (const j of jobs) {
    const bits = [];
    bits.push(j.probeOk === false ? '离线' : (j.alert ? '告警中' : (j.state === 'monitoring' ? '在线' : (j.state || '未知'))));
    if (j.probeLatency != null) bits.push('探测时延 ' + j.probeLatency + 'ms');
    if (j.alert) bits.push('命中告警关键字「' + j.alert + '」');
    if (j.backupEnabled) {
      bits.push('最近备份 ' + (j.backup && j.backup.at ? fmtDTMain(new Date(j.backup.at)) : '无')
        + (j.backup && j.backup.error ? '（失败：' + j.backup.error + '）' : (j.backup && j.backup.changed ? '（有变化）' : '')));
    }
    if (j.compliance && j.compliance.total) bits.push('合规违规 ' + j.compliance.failed + '/' + j.compliance.total);
    if (j.lastPerf && (j.lastPerf.cpu != null || j.lastPerf.mem != null)) {
      bits.push('CPU ' + (j.lastPerf.cpu == null ? '—' : j.lastPerf.cpu + '%') + ' / 内存 ' + (j.lastPerf.mem == null ? '—' : j.lastPerf.mem + '%'));
    }
    if (j.metrics && j.lastMetric) {
      const lm = j.lastMetric;
      if (Array.isArray(lm.disks) && lm.disks.length) bits.push('磁盘 ' + lm.disks.map(d => (d.mount || '?') + ' ' + d.pct + '%').join('，'));
      if (lm.mem != null) bits.push('内存(SSH) ' + lm.mem + '%');
      if (lm.load && lm.load.l1 != null) bits.push('负载 ' + lm.load.l1 + '/' + lm.load.l5 + '/' + lm.load.l15);
    }
    if (j.httpProbe) bits.push('HTTP ' + (j.httpOk ? '正常' : '失败') + (j.certDays != null ? '，证书剩余 ' + j.certDays + ' 天' : ''));
    lines.push('- ' + (j.name || j.deviceId || '?') + '（' + j.host + '）：' + bits.join('；'));
  }
  lines.push('');
  const evs = monitorEvents.slice(-30);
  const byType = {};
  for (const e of monitorEvents) byType[e.type] = (byType[e.type] || 0) + 1;
  lines.push('【近期事件】累计 ' + monitorEvents.length + ' 条，按类型：' + (Object.entries(byType).map(([t, n]) => t + ' ' + n).join('、') || '无'));
  for (const e of evs) lines.push('- ' + fmtDTMain(new Date(e.ts)) + ' [' + (e.name || e.deviceId || '?') + '] ' + (e.type || '') + '：' + (e.detail || ''));
  lines.push('');
  lines.push('【近 7 天在线率】');
  try {
    const series = uptimeStore.snapshot();
    const keys = Object.keys(series);
    if (!keys.length) lines.push('-（暂无在线率采样数据）');
    else {
      const jobByKey = {};
      for (const j of jobs) jobByKey[j.key] = j;
      for (const key of keys) {
        const arr = series[key] || [];
        if (!arr.length) continue;
        const okPts = arr.filter(pt => pt[1] === 1).length;
        const j = jobByKey[key];
        lines.push('- ' + ((j && (j.name || j.host)) || key) + '：' + Math.round(okPts / arr.length * 100) + '%（' + arr.length + ' 个采样）');
      }
    }
  } catch (e2) { lines.push('-（在线率数据不可用）'); }
  return lines.join('\n');
}
async function runAiDailyReportNow() {
  const cfg = aiCfgFromSettings();
  const client = new AiClient(cfg);
  if (!client.ready) {
    notifyUser('网络拓扑管理软件 · AI 巡检日报未生成', '请先在「AI ▾ AI 设置」中配置 API 地址与模型名', levelOf('ai-daily-error'));
    return { ok: false, error: 'AI 未配置' };
  }
  const snapshot = buildDailySnapshotMain();
  const cut = truncateText(snapshot, (cfg.maxInputKB || DEFAULT_MAX_INPUT_KB) * 1024, 'head');
  const messages = buildDailyReportPrompt(cut.text, null);
  try {
    const r = await client.chat({ messages });
    if (r && r.ok) {
      const hist = getAiHistory().add({
        kind: 'daily',
        title: '定时巡检 ' + fmtDTMain(new Date()),
        model: r.model || client.model, ms: r.ms, usage: r.usage,
        content: (cut.truncated ? '【输入已截断：原文共 ' + cut.totalBytes + ' 字节】\n\n' : '') + r.text
      });
      if (!hist.ok) console.warn('[ai] 定时日报保存失败：' + hist.error);
      notifyUser('网络拓扑管理软件 · AI 巡检日报已生成', '已保存到「AI ▾ 分析记录」（' + fmtDTMain(new Date()).slice(11, 16) + '）', levelOf('ai-daily'));
      return { ok: true };
    }
    notifyUser('网络拓扑管理软件 · AI 巡检日报生成失败', String((r && r.error) || '未知错误').slice(0, 200), levelOf('ai-daily-error'));
    return { ok: false, error: (r && r.error) || 'unknown' };
  } catch (err) {
    notifyUser('网络拓扑管理软件 · AI 巡检日报生成失败', String((err && err.message) || err).slice(0, 200), levelOf('ai-daily-error'));
    return { ok: false, error: String((err && err.message) || err) };
  }
}
let aiDailyTimer = null;
let aiDailyNextRun = 0;
function scheduleAiDailyReport() {
  clearTimeout(aiDailyTimer);
  aiDailyTimer = null;
  aiDailyNextRun = 0;
  const s = loadAppSettings().aiDaily;
  const next = (s && s.enabled) ? nextDailyRun(s.time, Date.now()) : null;
  if (!next) return;
  aiDailyNextRun = next;
  // setTimeout 时长上限 2^31-1ms：nextDailyRun 至多指向明天，实际 delay 远小于上限，仍钳制兜底
  const delay = Math.min(Math.max(next - Date.now(), 1000), 2147483000);
  aiDailyTimer = setTimeout(() => {
    aiDailyTimer = null;
    runAiDailyReportNow().catch(() => { /* 失败已通知 */ }).finally(() => {
      if (loadAppSettings().aiDaily && loadAppSettings().aiDaily.enabled) scheduleAiDailyReport();
    });
  }, delay);
}
ipcMain.handle('ai:daily-get', (e) => {
  if (!monitorGuard(e)) return { ok: false, error: 'forbidden' };
  const s = loadAppSettings().aiDaily || {};
  const c = aiCfgFromSettings();
  return { ok: true, enabled: !!s.enabled, time: typeof s.time === 'string' ? s.time : '08:00', nextRun: aiDailyNextRun || null, aiReady: !!(c.baseUrl && c.model) };
});
ipcMain.handle('ai:daily-set', (e, p) => {
  if (!monitorGuard(e)) return { ok: false, error: 'forbidden' };
  const enabled = !!(p && p.enabled);
  const time = String((p && p.time) || '').trim();
  if (enabled && !nextDailyRun(time, Date.now())) return { ok: false, error: '时间格式无效（需 HH:MM）' };
  loadAppSettings().aiDaily = { enabled, time: time || '08:00' };
  if (!saveAppSettings()) return { ok: false, error: '巡检日报计划写入失败，本次修改未保存' };
  scheduleAiDailyReport();
  const s = loadAppSettings().aiDaily;
  return { ok: true, enabled: !!s.enabled, time: s.time, nextRun: aiDailyNextRun || null };
});

app.whenReady().then(() => {
  // 备份库字节配额：settings.json 可配（configBackupQuotaMB / projectBackupQuotaMB，单位 MB）。
  // 此前上限写死 2GB、报错让用户「调大配额」却无处可调；这里在设置加载后统一应用
  try {
    const qs = loadAppSettings() || {};
    const applyQuota = (store, key) => {
      const mb = Number(qs[key]);
      if (store && store.quota && Number.isFinite(mb) && mb >= 16) {
        store.quota.maxBytes = Math.min(1024 * 1024, Math.floor(mb)) * 1024 * 1024; // 上限 1TB
      }
    };
    applyQuota(configBackup, 'configBackupQuotaMB');
    try { applyQuota(getBackupStore(), 'projectBackupQuotaMB'); } catch (e) { /* ignore */ }
  } catch (e) { /* 设置不可读时沿用默认配额 */ }
  // Web Serial（Console 串口）：渲染层 navigator.serial 需要主进程放行——
  // 选择器自动取首个端口（Console 场景插上即可用）。权限检查处理器统一在下方
  // defaultSession 的合并注册里放行 serial（setPermissionCheckHandler 是覆盖语义，不能分两次注册）
  try {
    session.defaultSession.on('select-serial-port', (event, contents, portList, webContents, callback) => {
      event.preventDefault();
      callback(portList && portList.length ? portList[0].portId : '');
    });
    session.defaultSession.setDevicePermissionHandler((details) => !!(details && details.deviceType === 'serial'));
  } catch (e) { logCrash('serial', e); }
  // 导出文件时弹出「另存为」对话框
  session.defaultSession.on('will-download', (e, item) => {
    item.setSaveDialogOptions({
      title: '保存导出文件',
      defaultPath: path.join(app.getPath('downloads'), item.getFilename())
    });
  });
  // 设备管理 Web 页兼容性：使用干净的 Chrome UA（去掉 Electron 标识，避免设备页面误判）
  // 弹窗抑制与 window.open 转标签由 webview 元素的 preload/allowpopups 处理
  session.fromPartition('persist:nettopo-web').setUserAgent('Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36');
  // 设备管理页（webview 分区，远程不可信内容）权限默认拒绝：通知/地理位置/媒体等一律不授予
  // （fullscreen 例外，设备控制台全屏查看属正常诉求）；同步权限检查同口径
  const webPartition = session.fromPartition('persist:nettopo-web');
  webPartition.setPermissionRequestHandler((wc, permission, callback) => callback(permission === 'fullscreen'));
  webPartition.setPermissionCheckHandler((wc, permission) => permission === 'fullscreen');
  // 主窗/Shell 窗（defaultSession，本地渲染层）同口径收敛：被注入的渲染层不应能静默请求
  // 通知/定位/媒体等权限；仅放行 fullscreen 与 serial（Web Serial Console 功能需要）。
  // 注意 setPermissionCheckHandler 是覆盖语义：必须一次注册合并放行项，分两次写会把 serial 抹掉
  session.defaultSession.setPermissionRequestHandler((wc, permission, callback) => { const perm = /** @type {string} */ (permission); callback(perm === 'fullscreen' || perm === 'serial'); });
  session.defaultSession.setPermissionCheckHandler((wc, permission) => { const perm = /** @type {string} */ (permission); return perm === 'fullscreen' || perm === 'serial'; });
  // 设备管理页（webview 分区，远程不可信内容）下载同样弹出「另存为」，避免静默写文件到下载目录
  session.fromPartition('persist:nettopo-web').on('will-download', (e, item) => {
    item.setSaveDialogOptions({
      title: '保存下载文件',
      defaultPath: path.join(app.getPath('downloads'), item.getFilename())
    });
  });
  // 导航守卫：宿主窗口（主窗/Shell 窗/设备页宿主窗）只允许导航到本应用自身的三个本地页面——
  // 一旦被诱导跳转到其它本地 HTML（如攻击者经 TFTP/FTP 收件目录投递的 evil.html），preload 桥
  //（topoShell/topoSecure/topoUpdate/topoNetSvc）会随之泄露，且绕开页面 CSP；webview guest 不受限
  // 允许的本地页面：loadFile 相对 app.getAppPath() 解析，打包后可能与 __dirname 不等，两者都纳入
  // 注意：必须先于 createWindow() 注册——BrowserWindow 构造时同步触发 web-contents-created，
  // 注册晚了主窗口就完全没有 will-navigate / setWindowOpenHandler 这层保护
  const pageBases = [__dirname];
  try { const ap = app.getAppPath(); if (ap && ap !== __dirname) pageBases.push(ap); } catch (e) { /* ignore */ }
  const ALLOWED_PAGES = new Set();
  for (const b of pageBases) for (const f of ['index.html', 'shell.html', 'webview.html']) ALLOWED_PAGES.add(path.resolve(b, f).toLowerCase());
  const isAllowedLocalPage = (rawUrl) => {
    let u;
    try { u = new URL(String(rawUrl)); } catch (e) { return false; }
    if (u.protocol !== 'file:') return false;
    let p;
    try { p = decodeURIComponent(u.pathname); } catch (e) { return false; }
    // Windows 下 file:///D:/... 的 pathname 为 /D:/...：去除前导斜杠后交由 path.resolve 归一
    p = p.replace(/^\/([A-Za-z]:)/, '$1');
    return ALLOWED_PAGES.has(path.resolve(p).toLowerCase());
  };
  app.on('web-contents-created', (e, contents) => {
    contents.on('will-navigate', (ev, url) => {
      // 设备页内嵌 guest 可自由导航（另有 popup 拦截），但仅限 http(s)——与 will-attach-webview
      // 的 src 校验同口径：guest 后续跳到 file:/javascript: 等一律拒（Chromium webSecurity 之外再兜一层）
      if (contents.getType() === 'webview') {
        if (!/^https?:\/\//i.test(url)) ev.preventDefault();
        return;
      }
      if (!isAllowedLocalPage(url)) ev.preventDefault();
    });
    // 纵深：guest 一律无 preload、无 Node；src 仅放行 http(s)（渲染层已校验，此处兜底）
    contents.on('will-attach-webview', (ev, webPreferences, params) => {
      try {
        delete webPreferences.preload;
        webPreferences.nodeIntegration = false;
        webPreferences.contextIsolation = true;
        // 显式覆写而非依赖从宿主继承：<webview webpreferences="sandbox=no"> / disablewebsecurity
        // 这类元素属性会带来降级的 guest，只有在这里主动纠正才拦得住（Electron 安全清单的要求）
        webPreferences.sandbox = true;
        webPreferences.webSecurity = true;
        webPreferences.allowRunningInsecureContent = false;
        webPreferences.nodeIntegrationInSubFrames = false;
        webPreferences.webviewTag = false;
        // guest 会话固定为设备页专用分区：该分区装有 deny-all 权限处理器与下载另存为；
        // 不强制的话被注入的宿主可自建 <webview partition="persist:x"> 落到无任何处理器的会话
        webPreferences.partition = 'persist:nettopo-web';
        if (!/^https?:\/\//i.test(String((params && params.src) || ''))) ev.preventDefault();
      } catch (err) { /* ignore */ }
    });
    if (contents.getType() !== 'webview') {
      try { contents.setWindowOpenHandler(() => ({ action: 'deny' })); } catch (err) { /* ignore */ }
    }
  });
  createWindow();
  applyTray();
  // AI 巡检日报定时任务：按 settings.aiDaily 恢复调度（默认关闭）
  scheduleAiDailyReport();
  // 启动 30s 后静默检查一次在线升级：仅发现新版本时通知渲染层（检查失败完全静默，不打扰）
  setTimeout(() => {
    try {
      getUpdater().check().then((r) => {
        if (r && r.ok && r.update && mainWin && !mainWin.isDestroyed()) {
          mainWin.webContents.send('update:available', { version: r.latest.version, notes: r.latest.notes, url: r.latest.url, reason: r.reason });
        }
      }).catch(() => { /* ignore */ });
    } catch (e) { /* ignore */ }
  }, 30 * 1000);
  // 内置网络服务：上次启用的服务自动恢复（配置存 settings.netSvc；FTP 口令为 enc1: 密文，恢复前解密）
  try {
    const saved = loadAppSettings().netSvc;
    if (saved && typeof saved === 'object') {
      const restored = JSON.parse(JSON.stringify(saved));
      if (restored.ftp && typeof restored.ftp === 'object' && typeof restored.ftp.password === 'string'
        && restored.ftp.password.indexOf(ENC_PREFIX) === 0) {
        restored.ftp.password = decryptSecretValue(restored.ftp.password);
      }
      if (restored.trap && typeof restored.trap === 'object' && restored.trap.v3 && typeof restored.trap.v3 === 'object') {
        for (const f of ['authPass', 'privPass']) {
          if (typeof restored.trap.v3[f] === 'string' && restored.trap.v3[f].indexOf(ENC_PREFIX) === 0) {
            const plain = decryptSecretValue(restored.trap.v3[f]);
            // 解密失败（DPAPI/密钥环随换机/重装失效）时如实记录：net-services 会因口令为空而禁用 v3 接收，
            // 绝不带着空口令启动成 noAuth——那等于把认证过的 Trap 接收静默降级为可伪造。
            if (!plain) logCrash('snmpv3-restore', new Error('SNMPv3 ' + f + ' 解密失败，已禁用该 v3 用户'));
            restored.trap.v3[f] = plain;
          }
        }
      }
      netSvc.applyConfig(restored).then(() => {
        // 旧版本可能带着默认/空 FTP 口令落盘运行：applyConfig 会替换为随机口令（见 normalizeConfig），
        // 这里把生效口令密文化回写，避免每次重启重新生成随机口令导致设备侧 copy 口令失效
        const eff = netSvc.getConfig();
        if (eff && eff._ftpPasswordChanged && eff.ftp) {
          try {
            const s2 = loadAppSettings();
            const nsv = s2.netSvc && typeof s2.netSvc === 'object' ? s2.netSvc : {};
            if (!nsv.ftp || typeof nsv.ftp !== 'object') nsv.ftp = {};
            nsv.ftp.password = encryptSecretValue(eff.ftp.password);
            s2.netSvc = nsv;
            saveAppSettings();
          } catch (err) { /* ignore */ }
        }
      }).catch(() => { /* 恢复失败由面板状态展示 */ });
    }
  } catch (e) { /* ignore */ }
  // Linux 无密钥环（gnome-keyring/kwallet）时 safeStorage 回退 basic_text（弱混淆非加密）：
  // 工程文件内的设备密码近似明文，启动时明确提示一次，提醒注意文件访问权限
  if (process.platform === 'linux') {
    try {
      const { safeStorage } = require('electron');
      if (safeStorage.getSelectedStorageBackend && safeStorage.getSelectedStorageBackend() === 'basic_text') {
        setTimeout(() => notifyUser('网络拓扑管理软件 · 凭据保护降级',
          '未检测到系统密钥环（gnome-keyring/kwallet），设备密码仅以弱混淆方式保存在本机工程文件中，请注意文件访问权限', levelOf('cred-degraded')), 3000);
      }
    } catch (e) { /* ignore */ }
  }
  // 设备管理 Web 页（webview）证书处理：自签名/无效证书需用户手动确认
  app.on('certificate-error', (event, webContents, url, error, certificate, callback) => {
    // 非 webview 目标必须显式回调，否则该请求永久悬挂（既不拒绝也不放行）
    if (webContents.getType() !== 'webview') return callback(false); // 仅处理设备管理页内嵌浏览器
    let host = '';
    try { host = new URL(url).host; } catch (e) { host = url; }
    // 按证书指纹信任：仅当「本次运行已允许该主机且指纹一致」才静默放行；指纹变化视为证书被替换，重新询问
    if (allowedCerts.get(host) === certificate.fingerprint) { callback(true); return; }
    event.preventDefault();
    // id 用随机值（非自增）：渲染层若被注入，可循环猜自增 id 抢先放行他人未确认的证书（含 MITM 坏证书）
    const id = 'cert' + require('crypto').randomBytes(16).toString('hex');
    // 挂起确认封顶（FIFO 拒最旧）：设备页持坏证书自动重连/重载且用户不处理弹窗时，
    // pendingCert 与对应挂起的 Chromium 请求句柄会无限累积（慢速内存/句柄泄漏）
    if (pendingCert.size >= 32) {
      const oldest = pendingCert.keys().next().value;
      const rec = oldest != null ? pendingCert.get(oldest) : null;
      if (oldest != null) pendingCert.delete(oldest);
      if (rec) { try { rec.callback(false); } catch (e) { /* ignore */ } }
    }
    pendingCert.set(id, { callback, host, url, error, fp: certificate.fingerprint });
    emitCertError({ id, host, url, error });
  });
  app.on('activate', () => {
    if (BrowserWindow.getAllWindows().length === 0) createWindow();
    else if (mainWin && !mainWin.isDestroyed()) { mainWin.show(); mainWin.focus(); } // 托盘模式隐藏后经 Dock 唤回
  });
});

/* 退出收口：日志写流 end() 与内置服务 stopAll() 都是异步的，同步的 will-quit 内无法完成——
 * 之前的「正常退出」会丢掉审计日志尾行、FTP/TFTP 连接与 Syslog 写流尾部。
 * 现在 before-quit 先阻止一次退出，异步收尾（最多等 2.5s，防服务卡死拖住退出）后再真正 quit；
 * will-quit 里保留同步兜底（幂等：各 flush 重复调用无害），确保异常路径也能落盘。 */
let quitFlushStarted = false;
async function flushBeforeQuit() {
  try { monitor.stopAll(); } catch (e) { /* ignore */ }
  try { linkMon.stopAll(); } catch (e) { /* ignore */ }
  try { shell.closeAll(); } catch (e) { /* ignore */ }
  try { uptimeStore.flush(); } catch (e) { /* ignore */ }
  try { capacity.flush(); } catch (e) { /* ignore */ }
  try { monitor.saveHistories(histFile); } catch (e) { /* ignore */ }
  try { eventArchive.saveNow(); } catch (e) { /* ignore */ }
  try { await Promise.race([Promise.resolve(netSvc.stopAll()), new Promise((r) => setTimeout(r, 2500))]); } catch (e) { /* ignore */ }
  // 日志/录像写流 end() 后的刷新是异步的：留出短暂窗口再退出
  try { await new Promise((r) => setTimeout(r, 300)); } catch (e) { /* ignore */ }
}
app.on('before-quit', (e) => {
  trayQuitting = true;
  if (quitFlushStarted) return;
  quitFlushStarted = true;
  try { e.preventDefault(); } catch (err) { /* ignore */ }
  flushBeforeQuit().finally(() => { try { app.quit(); } catch (err) { /* ignore */ } });
});
app.on('will-quit', () => {
  monitor.stopAll();
  linkMon.stopAll();
  shell.closeAll();
  uptimeStore.flush();
  try { capacity.flush(); } catch (e) { /* ignore */ }
  try { monitor.saveHistories(histFile); } catch (e) { /* ignore */ }
  try { eventArchive.saveNow(); } catch (e) { /* ignore */ }
  try { const p = netSvc.stopAll(); if (p && typeof p.catch === 'function') p.catch(() => {}); } catch (e) { /* ignore */ }
  if (tray) { try { tray.destroy(); } catch (e) { /* ignore */ } tray = null; }
});

app.on('window-all-closed', () => {
  // 托盘常驻模式：所有窗口关闭后继续在后台运行监控；否则退出
  if (process.platform !== 'darwin' && !(trayEnabled() && !trayQuitting)) app.quit();
});
