// @ts-check
/* NetTopo preload —— 向渲染层暴露 Web Shell IPC 桥（contextIsolation 下安全通信） */
'use strict';
const { contextBridge, ipcRenderer } = require('electron');

/** 订阅主进程广播：返回退订函数。弹窗类界面（监控中心/网络服务面板等）关闭时必须退订，
 *  否则每次打开都在 ipcRenderer 上累积一个监听器，长会话下 CPU/内存随开合次数线性增长。 */
function sub(channel) {
  return (cb) => {
    const h = (_e, ...args) => { try { cb(...args); } catch (e) { /* 回调异常不中断广播 */ } };
    ipcRenderer.on(channel, h);
    return () => { try { ipcRenderer.removeListener(channel, h); } catch (e) { /* ignore */ } };
  };
}

contextBridge.exposeInMainWorld('topoShell', {
  connect: (opts) => ipcRenderer.invoke('shell:connect', opts),
  reconnect: (id) => ipcRenderer.invoke('shell:reconnect', { id }),
  sendData: (id, data) => ipcRenderer.send('shell:data', id, data),
  resize: (id, cols, rows) => ipcRenderer.send('shell:resize', id, cols, rows),
  close: (id) => ipcRenderer.send('shell:close', id),
  /* port 为指纹所在端口（host:port 粒度放行，与主进程待确认队列键同口径）；缺省回落旧版
   *  「放行该主机全部端口」语义——主进程 shell:trust 在未透传 port 时按旧口径裁决 */
  trustFingerprint: (host, trust, port) => ipcRenderer.invoke('shell:trust', { host, trust, port: Number(port) || undefined }),
  /* 一次性命令执行（采集邻居表 / MAC·ARP 定位等无人值守采集；独立会话，主进程内完成） */
  runOneShot: (p) => ipcRenderer.invoke('shell:oneshot', p),
  /* AI 命令闸门：把命令清单交主进程按配置变更下发同一套危险命令表裁决（forbidden/warn/selfLock）。
   *  auto 模式直接执行 LLM 生成物，渲染层启发式词表之外必须有主进程权威二次裁决 */
  cmdGate: (lines) => ipcRenderer.invoke('shell:cmd-gate', { lines }),
  copyText: (text) => ipcRenderer.invoke('shell:clipboard-write', text),
  openExternal: (url) => ipcRenderer.invoke('shell:open-external', url),
  pasteText: () => ipcRenderer.invoke('shell:clipboard-read'),
  onOutput: sub('shell:output'),
  onStatus: sub('shell:status'),
  onEnd: sub('shell:end'),
  onNewTab: sub('shell:newtab'),
  /* 会话录制（JSONL 录像，文件由主进程白名单管理） */
  recordStart: () => ipcRenderer.invoke('shell:record-start'),
  recordAppend: (p) => ipcRenderer.invoke('shell:record-append', p),
  recordStop: () => ipcRenderer.invoke('shell:record-stop'),
  recordList: () => ipcRenderer.invoke('shell:record-list'),
  recordRead: (p) => ipcRenderer.invoke('shell:record-read', p),
  recordDelete: (p) => ipcRenderer.invoke('shell:record-delete', p),
  /* SFTP（远程文件浏览 / 上传 / 下载；本地路径由主进程系统对话框产生） */
  sftpList: (p) => ipcRenderer.invoke('shell:sftp-list', p),
  sftpMkdir: (p) => ipcRenderer.invoke('shell:sftp-mkdir', p),
  sftpRemove: (p) => ipcRenderer.invoke('shell:sftp-remove', p),
  sftpRename: (p) => ipcRenderer.invoke('shell:sftp-rename', p),
  sftpUpload: (p) => ipcRenderer.invoke('shell:sftp-upload', p),
  sftpDownload: (p) => ipcRenderer.invoke('shell:sftp-download', p),
  onSftpProgress: sub('shell:sftp-progress')
});

contextBridge.exposeInMainWorld('topoWeb', {
  open: (url, title) => ipcRenderer.invoke('web:open', { url, title }),
  onNewTab: sub('web:newtab'),
  onCertError: sub('web:cert-error'),
  allowCert: (payload) => ipcRenderer.invoke('web:cert-allow', payload)
});

/* 界面缩放（显示 ▾ 界面缩放）：桌面版由主进程执行 webContents.setZoomFactor，
 * 保证弹窗、固定遮罩与画布坐标一致；浏览器打开时渲染层退回 CSS zoom。 */
contextBridge.exposeInMainWorld('topoUI', {
  setZoom: (factor) => ipcRenderer.invoke('ui:set-zoom', factor),
  getZoom: () => ipcRenderer.invoke('ui:get-zoom')
});

contextBridge.exposeInMainWorld('topoBackup', {
  save: (payload) => ipcRenderer.invoke('backup:save', payload),
  list: () => ipcRenderer.invoke('backup:list'),
  read: (name) => ipcRenderer.invoke('backup:read', { name }),
  remove: (name) => ipcRenderer.invoke('backup:delete', { name }),
  removeAll: () => ipcRenderer.invoke('backup:delete', { all: true }),
  openFolder: () => ipcRenderer.invoke('backup:open-folder'),
  getDir: () => ipcRenderer.invoke('backup:get-dir'),
  chooseDir: () => ipcRenderer.invoke('backup:choose-dir'),
  resetDir: () => ipcRenderer.invoke('backup:reset-dir')
});

contextBridge.exposeInMainWorld('topoMonitor', {
  start: (opts) => ipcRenderer.invoke('monitor:start', opts),
  stop: (key) => ipcRenderer.invoke('monitor:stop', { key }),
  stopAll: () => ipcRenderer.invoke('monitor:stopAll'),
  status: () => ipcRenderer.invoke('monitor:status'),
  openLogs: (key) => ipcRenderer.invoke('monitor:open-logs', { key }),
  logsTree: () => ipcRenderer.invoke('monitor:logs-tree'),
  logsRead: (device, date, file) => ipcRenderer.invoke('monitor:logs-read', { device, date, file }),
  logsSearch: (keyword) => ipcRenderer.invoke('monitor:logs-search', { keyword }),
  runBackup: (key) => ipcRenderer.invoke('monitor:run-backup', { key }),
  getSettings: () => ipcRenderer.invoke('monitor:get-settings'),
  setSettings: (notify) => ipcRenderer.invoke('monitor:set-settings', { notify }),
  /* 告警等级与分级提示音：等级覆盖表与声音开关存主进程 settings.json；发声由渲染层合成 WebAudio */
  setSound: (sound) => ipcRenderer.invoke('monitor:set-settings', { sound }),
  setAlertLevels: (levels) => ipcRenderer.invoke('monitor:set-settings', { levels }),
  /* 告警外发（Webhook）：配置存主进程 settings.json（secret 密文落盘，界面只见「已设置」）；测试即时发送 */
  setWebhook: (webhook) => ipcRenderer.invoke('monitor:set-settings', { webhook }),
  webhookTest: (p) => ipcRenderer.invoke('monitor:webhook-test', p),
  onAlertSound: sub('monitor:alert-sound'),
  setTray: (enabled) => ipcRenderer.invoke('monitor:tray', { enabled }),
  testClose: () => ipcRenderer.invoke('monitor:test-close'),
  overview: () => ipcRenderer.invoke('monitor:overview'),
  uptime: () => ipcRenderer.invoke('monitor:uptime'),
  /* 可用性（SLA）报表：按区间统计在线率 / 中断明细（可导出 CSV / Excel / 打印用 HTML） */
  sla: (p) => ipcRenderer.invoke('monitor:sla', p),
  onStatus: sub('monitor:status'),
  onProbe: sub('monitor:probe'),
  onAlert: sub('monitor:alert'),
  onBackup: sub('monitor:backup'),
  onSysinfo: sub('monitor:sysinfo'),
  ifHistory: (key) => ipcRenderer.invoke('monitor:ifhistory', { key }),
  onIfTraffic: sub('monitor:iftraffic'),
  perfHistory: (key) => ipcRenderer.invoke('monitor:perfhistory', { key }),
  onPerf: sub('monitor:perf'),
  metricHistory: (key) => ipcRenderer.invoke('monitor:methistory', { key }),
  onMetric: sub('monitor:metric'),
  httpHistory: (key) => ipcRenderer.invoke('monitor:httphistory', { key }),
  onHttp: sub('monitor:http'),
  onReboot: sub('monitor:reboot'),
  /* 合规巡检结果 / 指标阈值告警 / 证书到期告警的实时推送（监控中心按需订阅） */
  onCompliance: sub('monitor:compliance'),
  onMetricAlert: sub('monitor:metric-alert'),
  onCertAlert: sub('monitor:cert-alert'),
  /* 已信任主机指纹（TOFU 信任库）的查看与撤销：设备换机/重装后可在此重置 */
  trustList: () => ipcRenderer.invoke('monitor:trust-list'),
  trustRevoke: (host) => ipcRenderer.invoke('monitor:trust-revoke', { host }),
  /* 告警静默 / 维护窗口：静默期内通知不弹、事件时间线照常记录 */
  mute: (p) => ipcRenderer.invoke('monitor:mute', p),
  maintenanceGet: (p) => ipcRenderer.invoke('monitor:maintenance-get', p),
  maintenanceSet: (p) => ipcRenderer.invoke('monitor:maintenance-set', p),
  /* 告警依赖抑制：推送拓扑邻接表（上游失联时归并下游离线通知），另可查看当前归并状态 */
  setTopology: (p) => ipcRenderer.invoke('monitor:topology', p),
  alertDeps: () => ipcRenderer.invoke('monitor:alert-deps'),
  /* 事件时间线确认/取消确认（确认时刻与备注留痕，随事件滚动淘汰） */
  eventAck: (p) => ipcRenderer.invoke('monitor:event-ack', p),
  eventUnack: (p) => ipcRenderer.invoke('monitor:event-unack', p),
  /* 告警自动取证请求：主进程只发事件摘要，命令由渲染层按只读白名单与设备监控凭据执行 */
  onEvidenceRequest: sub('monitor:evidence-request')
});

/* 容量趋势与 95th 报表（监控 ▾ 巡检与报表 ▸ 容量趋势与 95th 报表…）：
 * 主进程按日聚合接口流量并落盘（跨重启），渲染层只提交时间窗口与查询条件 */
contextBridge.exposeInMainWorld('topoCapacity', {
  report: (p) => ipcRenderer.invoke('capacity:report', p),
  trend: (p) => ipcRenderer.invoke('capacity:trend', p),
  status: () => ipcRenderer.invoke('capacity:status'),
  flush: () => ipcRenderer.invoke('capacity:flush')
});

/* 故障取证库（告警自动取证 / 复盘）：主进程落盘，渲染层只提交采集结果与查询条件 */
contextBridge.exposeInMainWorld('topoEvidence', {
  save: (p) => ipcRenderer.invoke('evidence:save', p),
  list: (p) => ipcRenderer.invoke('evidence:list', p),
  read: (id) => ipcRenderer.invoke('evidence:read', { id }),
  byEvent: (eventTs) => ipcRenderer.invoke('evidence:by-event', { eventTs }),
  remove: (id) => ipcRenderer.invoke('evidence:remove', { id }),
  clear: () => ipcRenderer.invoke('evidence:clear'),
  status: () => ipcRenderer.invoke('evidence:status')
});

/* 端到端链路连通性监测（监控 ▾ 链路连通性监测…）：任务由渲染层按拓扑算好后下发（js/link-path.js），
 * 主进程按间隔探测（本机 ICMP/TCP，或从段起点设备执行 ping）并回推逐段结果与状态变化 */
contextBridge.exposeInMainWorld('topoLink', {
  start: (task) => ipcRenderer.invoke('link:start', task),
  stop: (key) => ipcRenderer.invoke('link:stop', { key }),
  stopAll: () => ipcRenderer.invoke('link:stop-all'),
  status: () => ipcRenderer.invoke('link:status'),
  probeNow: (key) => ipcRenderer.invoke('link:probe', { key }),
  probeAll: () => ipcRenderer.invoke('link:probe-all'),
  history: (key) => ipcRenderer.invoke('link:history', { key }),
  onResult: sub('link:result'),
  onState: sub('link:state')
});

/* 本机诊断工具箱（Ping / 路由跟踪 / TCP 端口 / DNS / 网段存活扫描 / SNMP Walk）：
 * 命令与探测全部在主进程完成 */
contextBridge.exposeInMainWorld('topoDiag', {
  ping: (p) => ipcRenderer.invoke('diag:ping', p),
  trace: (p) => ipcRenderer.invoke('diag:trace', p),
  tcp: (p) => ipcRenderer.invoke('diag:tcp', p),
  dns: (p) => ipcRenderer.invoke('diag:dns', p),
  subnetScan: (p) => ipcRenderer.invoke('diag:subnet-scan', p),
  snmpWalk: (p) => ipcRenderer.invoke('diag:snmp-walk', p)
});

contextBridge.exposeInMainWorld('topoConfigBackup', {
  hosts: () => ipcRenderer.invoke('backupcfg:hosts'),
  list: (device, host) => ipcRenderer.invoke('backupcfg:list', { device, host }),
  read: (device, host, name) => ipcRenderer.invoke('backupcfg:read', { device, host, name }),
  remove: (device, host, name) => ipcRenderer.invoke('backupcfg:remove', { device, host, name }),
  diff: (device, host, a, b) => ipcRenderer.invoke('backupcfg:diff', { device, host, a, b }),
  /* 配置备份全文检索：跨设备/跨时间按关键字或正则查找配置行（扫描在主进程工作线程内） */
  search: (q) => ipcRenderer.invoke('backupcfg:search', q),
  /* 跨设备配置漂移对比：a/b 各为 {device, host, name} */
  diffCross: (a, b) => ipcRenderer.invoke('backupcfg:diff-cross', { a, b }),
  /* 配置变更判定的易变行忽略规则（时钟/运行时长等噪声行，避免「配置有变化」天天误报） */
  ignoreGet: () => ipcRenderer.invoke('backupcfg:ignore-get'),
  ignoreSet: (rules) => ipcRenderer.invoke('backupcfg:ignore-set', { rules }),
  ignoreReset: () => ipcRenderer.invoke('backupcfg:ignore-reset'),
  openFolder: () => ipcRenderer.invoke('backupcfg:open')
});

/* 配置变更下发（监控 ▾ 配置变更下发）：会话、厂家命令口径与安全闸门全在主进程；
 * 渲染层只提交「厂家键 + 配置行」，模式控制命令由主进程按厂家表决定 */
contextBridge.exposeInMainWorld('topoDeploy', {
  run: (p) => ipcRenderer.invoke('deploy:run', p),
  history: (limit) => ipcRenderer.invoke('deploy:history', { limit }),
  record: (name) => ipcRenderer.invoke('deploy:record', { name }),
  recordRemove: (name) => ipcRenderer.invoke('deploy:record-remove', { name }),
  clear: () => ipcRenderer.invoke('deploy:clear'),
  openFolder: () => ipcRenderer.invoke('deploy:open-folder'),
  onDone: sub('monitor:deploy')
});

/* 三层邻居（BGP/OSPF）异常留痕：采集结果由渲染层给出，主进程写事件时间线并弹通知 */
contextBridge.exposeInMainWorld('topoProto', {
  record: (p) => ipcRenderer.invoke('proto:record', p)
});

/* 密码等机密字段经主进程 safeStorage 加密后落盘（仅主窗口可用，主进程校验） */
contextBridge.exposeInMainWorld('topoSecure', {
  encryptSecret: (text) => ipcRenderer.invoke('secure:encrypt', text),
  decryptSecret: (cipher) => ipcRenderer.invoke('secure:decrypt', cipher)
});

/* 统一凭据库（监控 ▾ 凭据库…）：设备访问凭据集中管理。清单不含机密（只回 hasPassword / hasKey 布尔），
 * 连接类流程改传 credId，账号/口令/前置命令由主进程解析——明文永不跨 IPC 回渲染层（仅主窗口可用） */
contextBridge.exposeInMainWorld('topoCred', {
  list: () => ipcRenderer.invoke('cred:list'),
  save: (p) => ipcRenderer.invoke('cred:save', p),
  remove: (id) => ipcRenderer.invoke('cred:remove', { id }),
  pick: (p) => ipcRenderer.invoke('cred:pick', p)
});

/* 在线升级（仅主窗口可用）：检查 / 下载校验 / 取消下载 / 应用重启；进度与发现新版本经事件推送 */
contextBridge.exposeInMainWorld('topoUpdate', {
  check: () => ipcRenderer.invoke('update:check'),
  download: (assets) => ipcRenderer.invoke('update:download', { assets }),
  apply: () => ipcRenderer.invoke('update:apply'),
  cancel: () => ipcRenderer.invoke('update:cancel'),
  reveal: () => ipcRenderer.invoke('update:reveal'),
  onStatus: sub('update:status'),
  onProgress: sub('update:progress'),
  onAvailable: sub('update:available')
});

/* 内置网络服务（TFTP / FTP / Syslog）：接收设备配置文件与收集日志（仅主窗口可用） */
contextBridge.exposeInMainWorld('topoNetSvc', {
  getConfig: () => ipcRenderer.invoke('netsvc:get'),
  setConfig: (cfg) => ipcRenderer.invoke('netsvc:set', { cfg }),
  files: () => ipcRenderer.invoke('netsvc:files'),
  fileRead: (p) => ipcRenderer.invoke('netsvc:file-read', p),
  fileDelete: (p) => ipcRenderer.invoke('netsvc:file-delete', p),
  importBackup: (p) => ipcRenderer.invoke('netsvc:import', p),
  syslogTail: (since) => ipcRenderer.invoke('netsvc:syslog-tail', { since }),
  syslogSearch: (p) => ipcRenderer.invoke('netsvc:syslog-search', p),
  syslogFiles: () => ipcRenderer.invoke('netsvc:syslog-files'),
  syslogRead: (host, date) => ipcRenderer.invoke('netsvc:syslog-read', { host, date }),
  trapTail: (since) => ipcRenderer.invoke('netsvc:trap-tail', { since }),
  netflowTail: (since) => ipcRenderer.invoke('netsvc:netflow-tail', { since }),
  netflowSessions: (topN) => ipcRenderer.invoke('netsvc:netflow-sessions', { topN }),
  netflowFlows: (p) => ipcRenderer.invoke('netsvc:netflow-flows', p),
  netflowClear: () => ipcRenderer.invoke('netsvc:netflow-clear'),
  netflowHourly: (hours) => ipcRenderer.invoke('netsvc:netflow-hourly', { hours }),
  openFolder: (svc) => ipcRenderer.invoke('netsvc:open-folder', { svc }),
  onFile: sub('netsvc:file'),
  onStatus: sub('netsvc:status'),
  onTrap: sub('netsvc:trap'),
  onSyslogAlert: sub('netsvc:syslog-alert')
});

/* AI 解析（LLM，仅主窗口可用）：配置/分析经主进程发起（渲染层 CSP 禁止直连外网）；
 * API Key 明文只填不读（回显为脱敏形式），流式增量经 ai:chunk 事件推送。
 * shellChat 为 Web Shell 命令助手专用（主窗口与 Shell 窗口均可调用） */
contextBridge.exposeInMainWorld('topoAI', {
  getConfig: () => ipcRenderer.invoke('ai:get-config'),
  setConfig: (p) => ipcRenderer.invoke('ai:set-config', p),
  test: () => ipcRenderer.invoke('ai:test'),
  listModels: (p) => ipcRenderer.invoke('ai:list-models', p),
  analyze: (p) => ipcRenderer.invoke('ai:analyze', p),
  shellChat: (p) => ipcRenderer.invoke('ai:shell-chat', p),
  cancel: () => ipcRenderer.invoke('ai:cancel'),
  /* 巡检日报定时生成（默认关闭；到点主进程自动生成并存入分析记录） */
  dailyGet: () => ipcRenderer.invoke('ai:daily-get'),
  dailySet: (p) => ipcRenderer.invoke('ai:daily-set', p),
  historyList: () => ipcRenderer.invoke('ai:history-list'),
  historyRead: (name) => ipcRenderer.invoke('ai:history-read', { name }),
  historyRemove: (name) => ipcRenderer.invoke('ai:history-remove', { name }),
  historyClear: () => ipcRenderer.invoke('ai:history-clear'),
  onChunk: sub('ai:chunk')
});
