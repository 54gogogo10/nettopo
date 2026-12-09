// @ts-check
/* NetTopo 设备后台静默监控 —— 主进程纯 Node 模块（不依赖 Electron）
 * 复用 js/shell.js 的 ShellManager 建立 SSH/Telnet 会话；本模块负责：
 *   - 按循环周期定时发送命令
 *   - 把全部输出（含命令回显）逐行带时间戳写入日志文件
 *   - 日志按日期归档到带日期的目录，跨天自动切换
 *   - 会话异常断开自动重连，直到手动停止
 *   - SSH 首连主机指纹静默信任并记录（后续指纹变化视为中间人拒绝）
 * 可在 Node 测试中直接使用。
 */
'use strict';
const fs = require('fs');
const { EventEmitter } = require('events');
const { RegexLab } = require('./regex-lab.js');
const parse = require('./monitor-parse.js');
const snmp = require('./monitor-snmp.js');

class MonitorManager extends EventEmitter {
  /** @param {import('./shell').ShellManager} shell 共享的会话管理器
   *  @param {string} logBaseDir 日志根目录（如 userData/monitor-logs）
   *  @param {string} trustFile  指纹记录文件（如 userData/monitor-trust.json） */
  constructor(shell, logBaseDir, trustFile, opts) {
    super();
    opts = opts || {};
    this.shell = shell;
    this.logBaseDir = logBaseDir;
    this.trustFile = trustFile;
    this.backupStore = opts.backupStore || null;
    // 配置变更判定的易变行忽略规则提供者（宿主注入：返回规则字符串数组）。缺省不过滤。
    this._ignoreRules = typeof opts.ignoreRules === 'function' ? opts.ignoreRules : null;
    // 统一凭据库解析器（宿主注入：credId → {ok, patch:{username,password,privateKey,keyPassphrase,protocol,port}}）。
    // 明文只在主进程内存里补齐，不落盘、不回渲染层；monitor.js 保持纯 Node 不依赖凭据存储实现
    this._resolveCredential = typeof opts.resolveCredential === 'function' ? opts.resolveCredential : null;
    this.regexLab = new RegexLab({ timeoutMs: 5000 }); // 用户正则的工作线程超时执行器（防灾难性回溯挂死主进程）
    this.jobs = new Map();       // key -> job
    this._bySid = new Map();     // sid -> key
    this.trusted = new Map();    // host -> fp
    this._loadTrust();
    // 日志保留清理：构造时一次 + 每日一次（unref，不阻塞退出）。删除只针对超期日期目录，
    // 活跃任务的当日目录不可能命中 cutoff（纵深：logDate 与任务比对再跳过）
    // 生产入口（electron-main）传 deferHousekeeping：启动即可见首帧，清理放到下一个事件循环；
    // 测试/CLI 保持构造即清理，便于断言。
    if (opts.deferHousekeeping) setImmediate(() => { try { this._cleanupOldLogs(); } catch (e) { /* ignore */ } });
    else this._cleanupOldLogs();
    this._logKeepTimer = setInterval(() => { try { this._cleanupOldLogs(); } catch (e) { /* ignore */ } }, 24 * 3600 * 1000);
    if (this._logKeepTimer.unref) this._logKeepTimer.unref();
    // 一次性订阅底层会话事件，按 sid 路由到任务
    shell.on('output', (sid, data) => this._onOutput(sid, data));
    shell.on('status', (sid, info) => this._onStatus(sid, info));
    shell.on('end', (sid, reason) => this._onEnd(sid, reason));
  }

  /** 跨天日志保留清理：删除超过 LOG_KEEP_DAYS 的日期目录（<设备>/<YYYY-MM-DD>），空设备目录回收。
   *  与 svc-syslog 的 _cleanupOld 同口径：近 1 小时内有写入的不清（设备时钟错误场景），
   *  lstat 拒符号链接，全程 try/catch——清理失败不影响监控主流程。 */
  /** @returns {any} */
  _cleanupOldLogs() { throw new Error('由 monitor-manager-core.js 注入'); }
  /** @returns {any} */
  _enforceLogQuota() { throw new Error('由 monitor-manager-core.js 注入'); }
  /** @returns {any} */
  historiesSnapshot() { throw new Error('由 monitor-manager-core.js 注入'); }
  /** @returns {any} */
  saveHistories(filePath) { throw new Error('由 monitor-manager-core.js 注入'); }
  /** @returns {any} */
  loadHistories(filePath) { throw new Error('由 monitor-manager-core.js 注入'); }
  /** @returns {any} */
  setIgnoreRules(fn) { throw new Error('由 monitor-manager-core.js 注入'); }
  /** @returns {any} */
  _loadTrust() { throw new Error('由 monitor-manager-core.js 注入'); }
  /** @returns {any} */
  _saveTrust() { throw new Error('由 monitor-manager-core.js 注入'); }
  /** @returns {any} */
  _validate(opts) { throw new Error('由 monitor-manager-core.js 注入'); }
  /** @returns {any} */
  _newJob(cfg) { throw new Error('由 monitor-manager-core.js 注入'); }
  /** @returns {any} */
  start(opts) { throw new Error('由 monitor-manager-core.js 注入'); }
  /** @returns {any} */
  stop(key) { throw new Error('由 monitor-manager-core.js 注入'); }
  /** @returns {any} */
  stopAll() { throw new Error('由 monitor-manager-core.js 注入'); }
  /** @returns {any} */
  status() { throw new Error('由 monitor-manager-core.js 注入'); }
  /** @returns {any} */
  runBackupNow(key) { throw new Error('由 monitor-manager-core.js 注入'); }
  /** @returns {any} */
  openLogs(key) { throw new Error('由 monitor-manager-core.js 注入'); }
  /** @returns {any} */
  trustList() { throw new Error('由 monitor-manager-core.js 注入'); }
  /** @returns {any} */
  trustRevoke(host) { throw new Error('由 monitor-manager-core.js 注入'); }
  /** @returns {any} */
  verifyFingerprint(host, port, fp) { throw new Error('由 monitor-manager-core.js 注入'); }
  /** @returns {any} */
  isTrustedHost(host, port) { throw new Error('由 monitor-manager-core.js 注入'); }
  /** @returns {any} */
  _teardown(job, mayReconnect) { throw new Error('由 monitor-manager-core.js 注入'); }
  /** @returns {any} */
  _startConnect(job) { throw new Error('由 monitor-manager-core.js 注入'); }
  /** @returns {any} */
  _scheduleReconnect(job, gen) { throw new Error('由 monitor-manager-core.js 注入'); }
  /** @returns {any} */
  _deviceDir(job) { throw new Error('由 monitor-manager-core.js 注入'); }
  /** @returns {any} */
  _openLog(job, forceNew) { throw new Error('由 monitor-manager-core.js 注入'); }
  /** @returns {any} */
  _pruneLogFiles(dir, keep) { throw new Error('由 monitor-manager-core.js 注入'); }
  /** @returns {any} */
  _closeLog(job) { throw new Error('由 monitor-manager-core.js 注入'); }
  /** @returns {any} */
  _rollLogIfNeeded(job) { throw new Error('由 monitor-manager-core.js 注入'); }
  /** @returns {any} */
  _maskSecrets(job, text) { throw new Error('由 monitor-manager-core.js 注入'); }
  /** @returns {any} */
  _logLine(job, text, preMasked) { throw new Error('由 monitor-manager-core.js 注入'); }
  /** @returns {any} */
  _logCmd(job, cmd) { throw new Error('由 monitor-manager-core.js 注入'); }
  /** @returns {any} */
  _bootstrap(job) { throw new Error('由 monitor-manager-core.js 注入'); }
  /** @returns {any} */
  _fetchSysInfo(job, gen) { throw new Error('由 monitor-manager-core.js 注入'); }
  /** @returns {any} */
  _startMetrics(job) { throw new Error('由 monitor-manager-metrics.js 注入'); }
  /** @returns {any} */
  _runMetrics(job) { throw new Error('由 monitor-manager-metrics.js 注入'); }
  /** @returns {any} */
  _collectMetrics(job, gen) { throw new Error('由 monitor-manager-metrics.js 注入'); }
  /** @returns {any} */
  metricHistory(key) { throw new Error('由 monitor-manager-metrics.js 注入'); }
  /** @returns {any} */
  _httpProbeOnce(job) { throw new Error('由 monitor-manager-metrics.js 注入'); }
  /** @returns {any} */
  httpHistory(key) { throw new Error('由 monitor-manager-metrics.js 注入'); }
  /** @returns {any} */
  _startSnmpPoll(job) { throw new Error('由 monitor-manager-metrics.js 注入'); }
  /** @returns {any} */
  _pollSnmp(job) { throw new Error('由 monitor-manager-metrics.js 注入'); }
  /** @returns {any} */
  _collectIfTable(job) { throw new Error('由 monitor-manager-metrics.js 注入'); }
  /** @returns {any} */
  ifHistory(key) { throw new Error('由 monitor-manager-metrics.js 注入'); }
  /** @returns {any} */
  perfHistory(key) { throw new Error('由 monitor-manager-metrics.js 注入'); }
  /** @returns {any} */
  _collectPerf(job) { throw new Error('由 monitor-manager-metrics.js 注入'); }
  /** @returns {any} */
  _waitReady(job, gen, timeoutMs) { throw new Error('由 monitor-manager-cycle.js 注入'); }
  /** @returns {any} */
  _drainForBackup(job, gen, timeoutMs) { throw new Error('由 monitor-manager-cycle.js 注入'); }
  /** @returns {any} */
  _runCycle(job, gen) { throw new Error('由 monitor-manager-cycle.js 注入'); }
  /** @returns {any} */
  _runOnConnect(job, gen) { throw new Error('由 monitor-manager-cycle.js 注入'); }
  /** @returns {any} */
  _onOutput(sid, data) { throw new Error('由 monitor-manager-cycle.js 注入'); }
  /** @returns {any} */
  _onStatus(sid, info) { throw new Error('由 monitor-manager-cycle.js 注入'); }
  /** @returns {any} */
  _handleFingerprint(job, info) { throw new Error('由 monitor-manager-cycle.js 注入'); }
  /** @returns {any} */
  _onEnd(sid, reason) { throw new Error('由 monitor-manager-cycle.js 注入'); }
  /** @returns {any} */
  _scheduleProbe(job) { throw new Error('由 monitor-manager-cycle.js 注入'); }
  /** @returns {any} */
  _probeOnce(job) { throw new Error('由 monitor-manager-cycle.js 注入'); }
  /** @returns {any} */
  _checkAlerts(job) { throw new Error('由 monitor-manager-cycle.js 注入'); }
  /** @returns {any} */
  _scheduleBackup(job) { throw new Error('由 monitor-manager-backup.js 注入'); }
  /** @returns {any} */
  _runBackup(job, gen) { throw new Error('由 monitor-manager-backup.js 注入'); }
  /** @returns {any} */
  _runBackupShared(job, gen) { throw new Error('由 monitor-manager-backup.js 注入'); }
  /** @returns {any} */
  _runBackupOwn(job, gen) { throw new Error('由 monitor-manager-backup.js 注入'); }
  /** @returns {any} */
  _runBackupOwnCmds(job, gen, sid) { throw new Error('由 monitor-manager-backup.js 注入'); }
  /** @returns {any} */
  _saveBackup(job, gen, content) { throw new Error('由 monitor-manager-backup.js 注入'); }
  /** @returns {any} */
  _runCompliance(job, gen, content) { throw new Error('由 monitor-manager-backup.js 注入'); }
  /** @returns {any} */
  _finishBackup(job, gen, res) { throw new Error('由 monitor-manager-backup.js 注入'); }
  /** @returns {any} */
  _emit(job, state, text) { throw new Error('由 monitor-manager-core.js 注入'); }
}
require('./monitor-manager-core.js')(MonitorManager);
require('./monitor-manager-validate.js')(MonitorManager);
require('./monitor-manager-lifecycle.js')(MonitorManager);
require('./monitor-manager-metrics.js')(MonitorManager);
require('./monitor-manager-cycle.js')(MonitorManager);
require('./monitor-manager-backup.js')(MonitorManager);

/** 在线率采样库（纯 Node 可测）：按任务 key 记录探测结果的 10 分钟桶，保留 7 天，可落盘恢复。
 *  桶内同刻多次探测以后到为准；供监控中心渲染可用率趋势。 */
class UptimeStore {
  /** @param {string} filePath 落盘 JSON 路径（空串则不落盘，仅内存）
   *  @param {object} [opts] {bucketMs=600000, keepMs=7天, maxKeys=200, keepDays=400}
   *  两级保留：10 分钟明细桶（keepMs，默认 7 天，供中断次数/MTTR 这类需要逐桶切分的指标）
   *  + 按天汇总（keepDays，默认 400 天，供月度可用率这类长期 SLA 口径，体积可忽略）。 */
  constructor(filePath, opts) {
    opts = opts || {};
    this.file = typeof filePath === 'string' ? filePath : '';
    this.bucketMs = opts.bucketMs || 10 * 60 * 1000;
    this.keepMs = opts.keepMs || 7 * 24 * 60 * 60 * 1000;
    this.keepDays = opts.keepDays || 400;
    this.maxKeys = opts.maxKeys || 200;
    this.map = new Map();   // key -> [[bucketTs, 0|1], ...]（按时间升序）
    this.daily = new Map(); // key -> { 'YYYYMMDD': {up, down} }（按天汇总，长期保留）
    this._last = new Map(); // key -> {bucket, ok}：同桶覆盖时同步修正当天汇总（否则日汇总会重复计数）
    this._dirty = false;
    this._load();
  }
  static dayKeyOf(ts) {
    const d = new Date(ts);
    const p = (n) => String(n).padStart(2, '0');
    return d.getFullYear() + p(d.getMonth() + 1) + p(d.getDate());
  }
  _load() {
    if (!this.file) return;
    try {
      const raw = JSON.parse(fs.readFileSync(this.file, 'utf8'));
      const series = (raw && typeof raw === 'object' && raw.v === 2 && raw.series && typeof raw.series === 'object') ? raw.series : raw;
      const daily = (raw && typeof raw === 'object' && raw.v === 2 && raw.daily && typeof raw.daily === 'object') ? raw.daily : null;
      if (series && typeof series === 'object' && !Array.isArray(series)) {
        for (const [k, arr] of Object.entries(series)) {
          if (!Array.isArray(arr)) continue;
          const clean = arr.filter(e => Array.isArray(e) && e.length === 2 && Number.isFinite(e[0]))
            .map(e => [e[0], e[1] ? 1 : 0]).slice(-1024);
          if (clean.length) this.map.set(String(k).slice(0, 128), clean);
        }
      }
      if (daily && !Array.isArray(daily)) {
        for (const [k, days] of Object.entries(daily)) {
          if (!days || typeof days !== 'object') continue;
          const clean = {};
          for (const [dk, v] of Object.entries(days)) {
            if (!/^\d{8}$/.test(dk) || !v || typeof v !== 'object') continue;
            const up = Math.max(0, parseInt(v.up, 10) || 0), down = Math.max(0, parseInt(v.down, 10) || 0);
            if (up || down) clean[dk] = { up, down };
          }
          if (Object.keys(clean).length) this.daily.set(String(k).slice(0, 128), clean);
        }
      }
      // 恢复各键「最近一次采样」记录：没有它，重启后首个 record 落进重启前已计过的同桶时，
      // 日汇总会把同一桶再计一次（SLA 高估）。旧格式文件无 last 字段则跳过（保持原行为）
      const last = (raw && typeof raw === 'object' && raw.last && typeof raw.last === 'object' && !Array.isArray(raw.last)) ? raw.last : null;
      if (last) {
        for (const [k, v] of Object.entries(last)) {
          if (!v || typeof v !== 'object') continue;
          const bucket = Number(v.bucket);
          if (!Number.isFinite(bucket) || bucket <= 0) continue;
          this._last.set(String(k).slice(0, 128), { bucket, ok: v.ok ? 1 : 0 });
        }
      }
    } catch (e) { /* 无记录/损坏则从空开始 */ }
  }
  record(key, ok, t) {
    key = String(key == null ? '' : key).slice(0, 128);
    if (!key) return;
    const ts = Number.isFinite(t) ? t : Date.now();
    const bucket = Math.floor(ts / this.bucketMs) * this.bucketMs;
    const arr = this.map.get(key) || [];
    const val = ok ? 1 : 0;
    const last = arr[arr.length - 1];
    if (last && last[0] === bucket) last[1] = val; // 同桶覆盖：保留该时段最后一次探测结果
    else {
      arr.push([bucket, val]);
      if (arr.length > 1100) arr.splice(0, arr.length - 1024); // 单键上限兜底（7 天 ≈ 1008 桶）
    }
    this.map.set(key, arr);
    // 按天汇总：与明细桶同一套「同桶覆盖」语义，覆盖时先减旧值再加新值（否则日汇总重复计数）
    const day = UptimeStore.dayKeyOf(bucket);
    const days = this.daily.get(key) || {};
    const cell = days[day] || { up: 0, down: 0 };
    const prev = this._last.get(key);
    if (prev && prev.bucket === bucket) {
      if (prev.ok !== val) {
        if (prev.ok) cell.up = Math.max(0, cell.up - 1); else cell.down = Math.max(0, cell.down - 1);
        if (val) cell.up++; else cell.down++;
      }
    } else if (val) cell.up++;
    else cell.down++;
    days[day] = cell;
    this.daily.set(key, days);
    this._last.set(key, { bucket, ok: val });
    this._dirty = true;
    this._prune();
  }
  series(key) { return (this.map.get(String(key)) || []).slice(); }
  /** 某键的按天汇总（key 省略则返回全部） */
  dailyOf(key) {
    if (key == null) {
      const out = {};
      for (const [k, days] of this.daily) out[k] = Object.assign({}, days);
      return out;
    }
    return Object.assign({}, this.daily.get(String(key)) || {});
  }
  snapshot() {
    const out = {};
    for (const [k, arr] of this.map) out[k] = arr;
    return out;
  }
  /** 落盘（tmp+rename 原子写）。有变更才写；返回是否实际写入。
   *  文件格式 v2：{v:2, series:{}, daily:{}, last:{}}；last 为 v2 增补字段（重启恢复同桶去重依据，
   *  旧版代码读到多出的 last 不受影响）；读取兼容旧版扁平格式与无 last 的旧 v2（累积后自然补齐）。 */
  flush() {
    if (!this.file || !this._dirty) return false;
    const tmp = this.file + '.tmp-' + process.pid;
    const lastObj = {};
    for (const [k, v] of this._last) lastObj[k] = v;
    try {
      fs.writeFileSync(tmp, JSON.stringify({ v: 2, series: this.snapshot(), daily: this.dailyOf(), last: lastObj }), 'utf8');
      fs.renameSync(tmp, this.file);
      this._dirty = false;
      return true;
    } catch (e) { try { fs.unlinkSync(tmp); } catch (e2) { /* ignore */ } return false; }
  }
  _prune() {
    const cutoff = Date.now() - this.keepMs;
    for (const [k, arr] of this.map) {
      while (arr.length && arr[0][0] < cutoff) arr.shift();
      if (!arr.length) this.map.delete(k);
    }
    // 日汇总按天保留（长期 SLA 口径）：超期整日丢弃
    const minDay = UptimeStore.dayKeyOf(Date.now() - this.keepDays * 24 * 60 * 60 * 1000);
    for (const [k, days] of this.daily) {
      for (const dk of Object.keys(days)) if (dk < minDay) delete days[dk];
      if (!Object.keys(days).length) { this.daily.delete(k); this._last.delete(k); }
    }
    // 键数超限：淘汰最近活动最旧的键
    while (this.map.size > this.maxKeys) {
      let oldestKey = null, oldestTs = Infinity;
      for (const [k, arr] of this.map) {
        const ts = arr.length ? arr[arr.length - 1][0] : 0;
        if (ts < oldestTs) { oldestTs = ts; oldestKey = k; }
      }
      if (oldestKey === null) break;
      this.map.delete(oldestKey);
      this.daily.delete(oldestKey);
      this._last.delete(oldestKey);
    }
  }
}

/** 默认值 / 限制（与渲染层保持一致） */

module.exports = {
  MonitorManager, UptimeStore,
  sanitizeFilename: parse.sanitizeFilename,
  phaseOf: parse.phaseOf, backoffFactor: parse.backoffFactor,
  cleanBackupLines: parse.cleanBackupLines,
  compileComplianceRules: parse.compileComplianceRules, runCompliance: parse.runCompliance,
  extractVersion: parse.extractVersion, fmtUptimeTicks: parse.fmtUptimeTicks,
  parseLinuxDf: parse.parseLinuxDf, parseLinuxFree: parse.parseLinuxFree,
  parseLinuxLoadavg: parse.parseLinuxLoadavg, metricLevels: parse.metricLevels,
  httpCheck: parse.httpCheck, certDaysLeft: parse.certDaysLeft,
  cpuPctOf: snmp.cpuPctOf, memPctOf: snmp.memPctOf, MEM_MODES: snmp.MEM_MODES,
  snmpV3Reset: () => require('./snmp-v3.js').v3EngineReset(),
  snmpGet: snmp.snmpGet, snmpGetNext: snmp.snmpGetNext, snmpGetValue: snmp.snmpGetValue, snmpWalk: snmp.snmpWalk,
  snmpAdviceText: snmp.snmpAdviceText, parseSnmpResponse: snmp.parseSnmpResponse,
  snmpResponseMeta: snmp.snmpResponseMeta,
  rateBps: snmp.rateBps, errRatePps: snmp.errRatePps, ifErrOver: snmp.ifErrOver,
  envLevels: snmp.envLevels, parseEnvSensors: snmp.parseEnvSensors,
  OID_SYSDESCR: snmp.OID_SYSDESCR, OID_SYSOBJECT: snmp.OID_SYSOBJECT, OID_SYSUPTIME: snmp.OID_SYSUPTIME,
  OID_IF_DESCR: snmp.OID_IF_DESCR, OID_IF_SPEED: snmp.OID_IF_SPEED, OID_IF_OPER: snmp.OID_IF_OPER,
  OID_IF_IN32: snmp.OID_IF_IN32, OID_IF_OUT32: snmp.OID_IF_OUT32,
  OID_IF_HCIN: snmp.OID_IF_HCIN, OID_IF_HCOUT: snmp.OID_IF_HCOUT,
  OID_IF_INERR: snmp.OID_IF_INERR, OID_IF_OUTERR: snmp.OID_IF_OUTERR,
  OID_ENV_TYPE: snmp.OID_ENV_TYPE, OID_ENV_SCALE: snmp.OID_ENV_SCALE,
  OID_ENV_PREC: snmp.OID_ENV_PREC, OID_ENV_VALUE: snmp.OID_ENV_VALUE
};
