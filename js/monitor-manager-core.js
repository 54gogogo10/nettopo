// @ts-check
/* ============================================================
 * NetTopo monitor-manager-core.js —— MonitorManager 核心：生命周期 / 日志目录与配额 / 指纹信任 / 校验与任务创建 / 连接与日志写入 / 会话引导
 * 阶段 3 从 monitor.js 的 MonitorManager 类体拆出：以原型方法混入，this 语义不变。
 * 使用方式：require('./monitor-manager-core.js')(MonitorManager)
 * ============================================================ */
'use strict';
const fs = require('fs');
const path = require('path');
const { spawn } = require('child_process');
const { RegexLab } = require('./regex-lab.js');
const { maskSecrets: maskSecretLine, maskExactSecrets, stripAnsiOsc } = require('./config-deploy.js');
const { DiskQuota } = require('./disk-quota.js');
const { sanitizeFilename, fpKeyOf, fmtDateTime, fmtDateDir, fmtTimestamp, extractVersion, compileComplianceRules, DEFAULTS, phaseOf, START_JITTER_MS, backoffFactor, MAX_LOG_BYTES, MAX_LOG_FILES_PER_DAY, LOG_KEEP_DAYS, LOG_MAX_TOTAL_BYTES } = require('./monitor-parse.js');
const { OID_SYSDESCR, OID_SYSOBJECT, MEM_MODES, cpuPctOf, memPctOf, IF_HIST_MAX, snmpGet, snmpTargetOf } = require('./monitor-snmp.js');

/** @param {any} MonitorManager */
module.exports = (MonitorManager) => {
  const P = MonitorManager.prototype;

  /** @this {any} */
  P._cleanupOldLogs = function () {
    try {
      const cutoff = Date.now() - LOG_KEEP_DAYS * 86400000;
      for (const dev of fs.readdirSync(this.logBaseDir)) {
        const devDir = path.join(this.logBaseDir, dev);
        let st;
        try { st = fs.lstatSync(devDir); } catch (e) { continue; }
        if (!st.isDirectory() || st.isSymbolicLink()) continue;
        for (const d of fs.readdirSync(devDir)) {
          if (!/^\d{4}-\d{2}-\d{2}$/.test(d)) continue;
          const dd = path.join(devDir, d);
          let dst;
          try { dst = fs.lstatSync(dd); } catch (e) { continue; }
          if (dst.isSymbolicLink()) continue;
          if (dst.mtimeMs > Date.now() - 3600000) continue; // 近 1 小时有写入不清
          const t = new Date(+d.slice(0, 4), +d.slice(5, 7) - 1, +d.slice(8, 10)).getTime();
          if (!(Number.isFinite(t) && t < cutoff)) continue;
          // 有任务正在往该日期写（理论上当日目录才可能，纵深再挡一次）
          let active = false;
          for (const j of this.jobs.values()) { if (j && j.logDate === d) { active = true; break; } }
          if (active) continue;
          try { fs.rmSync(dd, { recursive: true, force: true }); } catch (e) { /* 句柄占用等：跳过 */ }
        }
        try { fs.rmdirSync(devDir); } catch (e) { /* 非空：保留 */ }
      }
      this._enforceLogQuota();
    } catch (e) { /* 目录不存在等：忽略 */ }
  };

  /** 监控日志全库字节配额（默认 1GB，与 Syslog/Trap 同口径）：此前只按 90 天日期删，
   *  7×24 高输出设备（含 Web Shell 审计日志）可把磁盘写满且毫无防线。
   *  过期清理后仍超限时按日期目录从最旧开始整目录删除（跳过近 1 小时有写入与活跃任务正在写的目录），
   *  直到回到配额内；删除量写一条日志说明。 */
  /** @this {any} */
  P._enforceLogQuota = function () {
    const quota = new DiskQuota({ maxBytes: LOG_MAX_TOTAL_BYTES });
    quota.scan(this.logBaseDir);
    if (quota.ok()) return;
    // 收集全部「设备/日期」目录按日期从旧到新排序，逐个整目录删除直到回配额
    const dirs = [];
    for (const dev of fs.readdirSync(this.logBaseDir)) {
      const devDir = path.join(this.logBaseDir, dev);
      let st;
      try { st = fs.lstatSync(devDir); } catch (e) { continue; }
      if (!st.isDirectory() || st.isSymbolicLink()) continue;
      for (const d of fs.readdirSync(devDir)) {
        if (!/^\d{4}-\d{2}-\d{2}$/.test(d)) continue;
        const dd = path.join(devDir, d);
        let dst;
        try { dst = fs.lstatSync(dd); } catch (e) { continue; }
        if (dst.isSymbolicLink() || dst.mtimeMs > Date.now() - 3600000) continue; // 近 1 小时有写入不动
        let active = false;
        for (const j of this.jobs.values()) { if (j && j.logDate === d) { active = true; break; } }
        if (active) continue;
        dirs.push({ dir: dd, date: d });
      }
    }
    dirs.sort((a, b) => (a.date < b.date ? -1 : 1));
    let removed = 0;
    for (const it of dirs) {
      if (quota.ok()) break;
      // 整目录字节合计（删前求和用于配额记账）
      let size = 0;
      const walk = (d) => {
        let names = [];
        try { names = fs.readdirSync(d); } catch (e) { return; }
        for (const nm of names) {
          const p = path.join(d, nm);
          try {
            const s2 = fs.lstatSync(p);
            if (s2.isFile()) size += s2.size; else if (s2.isDirectory()) walk(p);
          } catch (e) { /* ignore */ }
        }
      };
      walk(it.dir);
      try {
        fs.rmSync(it.dir, { recursive: true, force: true });
        quota.release(size);
        removed++;
      } catch (e) { /* 句柄占用等：跳过该目录 */ }
    }
    try { console.warn('[monitor] 监控日志超过 ' + Math.round(LOG_MAX_TOTAL_BYTES / 1024 / 1024) + 'MB 配额：已删除最旧日期目录 ' + removed + ' 个（保留期内日志优先，配额是更硬的约束）'); } catch (e) { /* ignore */ }
  };

  /* ---------------- 指标历史归档（跨重启：磁盘/内存/负载、HTTP、CPU/内存/温度） ----------------
   * 这些采样此前只活在内存环（IF_HIST_MAX 120 条），重启即丢——监控中心「性能」页只剩约 2 小时。
   * 接口流量不在此列：capacity-store 已做跨重启日聚合。宿主定时调 saveHistories + 退出兜底。 */
  /** 全部任务的指标历史快照（纯收集：每类截尾 120 条，键数封顶，条目仅做 ts 数值校验） */
  /** @this {any} */
  P.historiesSnapshot = function () {
    const out = [];
    for (const job of this.jobs.values()) {
      if (!job || !job.key) continue;
      const clip = (arr) => (Array.isArray(arr) ? arr : [])
        .filter(e => e && typeof e === 'object' && Number.isFinite(Number(e.ts)))
        .slice(-IF_HIST_MAX);
      const metric = clip(job.metricHist), http = clip(job.httpHist), perf = clip(job.perfHist);
      if (!metric.length && !http.length && !perf.length) continue;
      out.push({
        key: String(job.key).slice(0, 128),
        deviceId: String(job.deviceId || '').slice(0, 128),
        name: String(job.name || '').slice(0, 128),
        host: String(job.host || '').slice(0, 128),
        metric: metric, http: http, perf: perf
      });
      if (out.length >= 1000) break; // 键数封顶：异常规模的任务集不让归档文件无界
    }
    return out;
  };

  /** 归档落盘（tmp+rename 原子写）。返回是否实际写入。 */
  /** @this {any} */
  P.saveHistories = function (filePath) {
    if (!filePath) return false;
    const items = this.historiesSnapshot();
    // 运行中的任务之外，_teardown 转存的最近历史（改配置重启任务的空窗）也一并带走
    const extra = [];
    if (this._histArch) {
      const seen = new Set(items.map(i => i.key));
      for (const [key, h] of this._histArch.entries()) {
        if (seen.has(key) || extra.length >= 200) continue;
        extra.push({ key: String(key).slice(0, 128), deviceId: '', name: '', host: '', metric: (h.metric || []).slice(-IF_HIST_MAX), http: (h.http || []).slice(-IF_HIST_MAX), perf: (h.perf || []).slice(-IF_HIST_MAX) });
      }
    }
    const tmp = filePath + '.tmp-' + process.pid;
    try {
      fs.writeFileSync(tmp, JSON.stringify({ v: 1, at: Date.now(), items: items.concat(extra) }), 'utf8');
      fs.renameSync(tmp, filePath);
      return true;
    } catch (e) {
      try { fs.unlinkSync(tmp); } catch (e2) { /* ignore */ }
      return false;
    }
  };

  /** 启动加载归档：按 key 建索引供 start() 回填（文件缺失/损坏一律从空开始，不覆盖原文件） */
  /** @this {any} */
  P.loadHistories = function (filePath) {
    this._histArch = new Map();
    if (!filePath) return { ok: true, items: 0 };
    let raw;
    try { raw = JSON.parse(fs.readFileSync(filePath, 'utf8')); } catch (e) { return { ok: false, items: 0, error: String((e && e.message) || e) }; }
    const items = (raw && Array.isArray(raw.items)) ? raw.items : [];
    const clean = (arr) => (Array.isArray(arr) ? arr.filter(e => e && typeof e === 'object' && Number.isFinite(Number(e.ts))).slice(-IF_HIST_MAX) : []);
    for (const it of items) {
      if (!it || typeof it.key !== 'string' || !it.key || this._histArch.size >= 1000) continue;
      this._histArch.set(it.key.slice(0, 128), { metric: clean(it.metric), http: clean(it.http), perf: clean(it.perf) });
    }
    return { ok: true, items: this._histArch.size };
  };

  /** 更新易变行忽略规则提供者（宿主在设置变更后调用；规则用于「无变化不新增」与变更 diff） */
  /** @this {any} */
  P.setIgnoreRules = function (fn) {
    this._ignoreRules = typeof fn === 'function' ? fn : null;
  };

  /* ---------------- 日志 ---------------- */
  /** @this {any} */
  P._deviceDir = function (job) {
    return path.join(this.logBaseDir, sanitizeFilename(job.name || job.deviceId));
  };
  /** @this {any} */
  P._openLog = function (job, forceNew) {
    const date = fmtDateDir();
    // 按天归档：同日内的连接/重连/滚动后复用同一文件继续追加，不重复生成
    if (!forceNew && job.logStream && job.logDate === date) return;
    this._closeLog(job);
    const devDir = this._deviceDir(job);
    // 纵深：设备目录若已被同机攻击者替换为符号链接，跟随写入会把日志写到任意位置——拒绝写日志
    try { if (fs.lstatSync(devDir).isSymbolicLink()) { job.logStream = null; return; } } catch (e) { /* 不存在则照常创建 */ }
    const dir = path.join(devDir, date);
    try { fs.mkdirSync(dir, { recursive: true }); } catch (e) { /* ignore */ }
    // 日期目录与既有文件同样拒符号链接（与 config-backup 两级检查同口径：mkdir recursive 对
    // 已存在的链接目录不会失败，append 打开会跟随链接把日志引到任意位置）
    try { if (fs.lstatSync(dir).isSymbolicLink()) { job.logStream = null; return; } } catch (e) { /* ignore */ }
    // 文件名含主机地址：同一设备多个管理口各自独立日志，互不覆盖
    const safe = sanitizeFilename(job.name || job.deviceId);
    const safeHost = sanitizeFilename(job.host || 'unknown');
    let fname;
    if (!forceNew) {
      // 每日一个固定文件：<设备名>_<管理口>.log（同日重连/重启只追加，不新建）
      fname = safe + '_' + safeHost + '.log';
    } else {
      // 单文件超过大小上限滚动：追加时间戳序号，生成独立文件（罕见，防高输出占满磁盘）
      let seq = 0;
      do {
        seq++;
        fname = safe + '_' + safeHost + '_' + fmtDateTime() + '_' + seq + '.log';
      } while (fs.existsSync(path.join(dir, fname)));
      // 滚动文件数封顶：恶意设备持续触发滚动时一天可产生数百个 32MB 文件，超限删最旧
      this._pruneLogFiles(dir, MAX_LOG_FILES_PER_DAY);
    }
    job.logDate = date;
    job.logPath = path.join(dir, fname);
    try { if (fs.lstatSync(job.logPath).isSymbolicLink()) { job.logStream = null; job.logPath = ''; return; } } catch (e) { /* 不存在则照常创建 */ }
    try { job.logStream = fs.createWriteStream(job.logPath, { flags: 'a', encoding: 'utf8' }); }
    catch (e) { job.logStream = null; }
    if (job.logStream) {
      // 打开/写入异步失败（目录被清理、磁盘满、权限等）静默降级：日志尽力而为，不影响监控主流程
      job.logStream.on('error', () => {
        if (job.logStream) { try { job.logStream.destroy(); } catch (e2) { /* ignore */ } }
        job.logStream = null;
      });
    }
  };
  /** 滚动文件数封顶：目录内 .log 按 mtime 保留最新 keep 个，其余删除（lstat 拒符号链接） */
  /** @this {any} */
  P._pruneLogFiles = function (dir, keep) {
    try {
      // 目录 <设备>/<日期> 由同设备多管理口任务共享：删除命中另一任务正持有写流的文件时，
      // Windows unlink 失败尚可（静默跳过），Linux 会删成功但句柄继续写已 unlink 的 inode，磁盘不释放
      const active = new Set();
      for (const j of this.jobs.values()) {
        if (j.logPath && path.dirname(j.logPath) === dir) active.add(path.basename(j.logPath));
      }
      const files = fs.readdirSync(dir)
        .map(n => {
          let st = null;
          try { st = fs.lstatSync(path.join(dir, n)); } catch (e) { return null; }
          return (st && st.isFile() && !st.isSymbolicLink() && n.endsWith('.log')) ? { n, t: st.mtimeMs } : null;
        })
        .filter(Boolean)
        .sort((a, b) => b.t - a.t);
      for (const f of files.slice(keep)) { if (active.has(f.n)) continue; try { fs.unlinkSync(path.join(dir, f.n)); } catch (e) { /* ignore */ } }
    } catch (e) { /* ignore */ }
  };
  /** @this {any} */
  P._closeLog = function (job) {
    if (job.logStream) { try { job.logStream.end(); } catch (e) { /* ignore */ } job.logStream = null; }
  };
  /** @this {any} */
  P._rollLogIfNeeded = function (job) {
    if (fmtDateDir() !== job.logDate) this._openLog(job);
  };
  /** 凭据打码：设备回显密码/私钥口令时（恶意服务端可故意回显），写日志前替换，防凭据落入日志文件 */
  /** @this {any} */
  P._maskSecrets = function (job, text) {
    let out = String(text == null ? '' : text);
    const masks = job && job.pwMasks;
    // 短口令（<4 字符）不替换：会破坏 hostname、MAC 十六进制与普通单词（a/a 实验环境实测）
    out = maskExactSecrets(out, masks);
    // 关键字打码（与 DeployStore/WebShell 审计日志同源口径）：精确串只覆盖连接口令本身，
    // `enable <密码>`、配置行内的 community/password 值同样不该明文落监控日志
    return out.split('\n').map((l) => maskSecretLine(l).text).join('\n');
  };
  /** @this {any} */
  P._logLine = function (job, text, preMasked) {
    // 已拆除任务不再写日志：teardown 已关流并移出 jobs，迟到路径（采集/备份 await 期间恰好停止）
    // 若放行会重开写流——句柄永不关闭泄漏，且已停任务仍写日志/发事件（对照 _fetchSysInfo/_probeOnce 均有守卫）
    if (!job.enabled || job.stopping) return;
    // 写入前自查跨天滚动：仅读取/仅探测任务没有命令轮次（_runCycle/_runBackupShared 才调
    // _rollLogIfNeeded），不自查会一直往昨天的日期目录里追加
    if (!job.logStream || fmtDateDir() !== job.logDate) this._openLog(job);
    if (!job.logStream) return;
    // 单文件超过大小上限即滚动新文件（防高输出设备占满磁盘）
    if (job.logStream.bytesWritten > MAX_LOG_BYTES) this._openLog(job, true);
    if (!job.logStream) return;
    try { job.logStream.write('[' + fmtTimestamp() + '] ' + (preMasked ? text : this._maskSecrets(job, text)) + '\n'); } catch (e) { /* ignore */ }
  };
  /** @this {any} */
  P._logCmd = function (job, cmd) {
    this._logLine(job, '>> ' + cmd);
  };

  /* ---------------- 命令循环 ---------------- */
  /** @this {any} */
  P._bootstrap = function (job) {
    job.state = 'monitoring';
    // 会话就绪门槛：TCP/认证完成 ≠ 设备命令行就绪（banner/初始化期间下发的首条命令会被吞）。
    // 发送空行探测，收到设备提示符行后 _ready=true，命令才正式下发；超时兜底照常执行。
    job._ready = false;
    // Telnet 自动登录进行中不发空行探测：空行落在 Username:/Password: 提示上会引发提示重印，干扰登录应答
    if (job.sid && !(job.protocol === 'telnet' && job.password)) { try { this.shell.write(job.sid, '\r\n'); } catch (e) { /* ignore */ } }
    // 状态文本三态：监控中（有周期命令）/ 仅读取中 / 仅探测中（无命令无仅读取，只做在线探测）
    const modeText = job.readOnly ? '仅读取中：' : (job.commands.length ? '监控中：' : '仅探测中：');
    job.statusText = modeText + job.host + ':' + job.port + '（' + job.protocol.toUpperCase() + '）';
    this._openLog(job);
    this._logLine(job, '===== 开始后台监控 =====');
    this._logLine(job, '主机: ' + job.host + ':' + job.port + ' 协议: ' + job.protocol.toUpperCase() + ' 用户名: ' + job.username);
    if (job.readOnly) this._logLine(job, '模式: 仅读取（不执行命令，持续记录设备输出）');
    else if (!job.commands.length) this._logLine(job, '模式: 仅探测（不执行命令，只做在线状态探测）');
    this._emit(job);
    // 在线探测：连接建立后立即探测一次，并按间隔调度
    if (job.probe.enabled) {
      this._probeOnce(job);
      this._scheduleProbe(job);
    }
    if (job.readOnly && !(job.onConnect && job.onConnect.length)) {
      // 仅读取且无连接时命令：不执行周期循环，只保持连接并记录输出；自动备份仍按间隔抓取（备份命令为只读操作）
      if (job.backup.enabled) {
        job.gen++;
        const gen = job.gen;
        clearTimeout(job.backupTimer);
        job.backupTimer = setTimeout(() => this._runBackup(job, gen), Math.max(job.initDelayMs, 1000) + 1500 + phaseOf(job.key, START_JITTER_MS));
      }
      return;
    }
    job.gen++;
    const gen = job.gen;
    clearTimeout(job.loopTimer);
    if (job.onConnect && job.onConnect.length) {
      // 连接时执行命令：每次连接建立成功仅执行一次，先于周期循环（仅读取/仅探测模式同样执行，用于会话初始化）
      this._logLine(job, '连接时执行命令（每次连接成功仅执行一次）: ' + job.onConnect.join('；'));
      job.loopTimer = setTimeout(() => {
        this._runOnConnect(job, gen);
        if (job.readOnly || !job.commands.length) return; // 仅读取/仅探测模式：不进入周期循环
        if (!job.enabled || job.stopping || gen !== job.gen) return;
        job.loopTimer = setTimeout(() => { Promise.resolve(this._runCycle(job, gen)).catch(() => { /* 周期循环异常不中断监控 */ }); }, job.initDelayMs + 800);
      }, job.initDelayMs);
    } else if (job.commands.length) {
      job.loopTimer = setTimeout(() => { Promise.resolve(this._runCycle(job, gen)).catch(() => { /* 周期循环异常不中断监控 */ }); }, job.initDelayMs);
    }
    // 无命令且无连接时命令（仅探测模式）：不调度周期循环
    // 配置自动备份：先于命令循环执行一次，之后按备份间隔调度（用当前 gen，避免快照过期）
    if (job.backup.enabled) {
      clearTimeout(job.backupTimer);
      job.backupTimer = setTimeout(() => this._runBackup(job, gen), Math.max(job.initDelayMs, 1000) + 1500 + phaseOf(job.key, START_JITTER_MS));
    }
    // SNMP 自动识别：每次会话建立后执行一次（延迟 2s 等设备就绪），结果经 sysinfo 事件回填
    if (job.sysinfo && job.sysinfo.enabled) {
      clearTimeout(job._sysInfoTimer);
      job._sysInfoTimer = setTimeout(() => { job._sysInfoTimer = null; this._fetchSysInfo(job, gen); }, 2000);
    }
    // SSH 指标采集：会话建立后启动定时轮询（复用监控会话执行指标命令）
    if (job.metrics && job.metrics.enabled && !job.readOnly) {
      this._startMetrics(job);
    }
  };

  /** SNMP v2c 识别：GET sysDescr/sysObjectID，启发式提取软件版本后广播 sysinfo 事件 */
  /** @this {any} */
  P._fetchSysInfo = function (job, gen) {
    if (!job.enabled || job.stopping || gen !== job.gen || !job.sysinfo || !job.sysinfo.enabled) return;
    snmpGet(job.host, snmpTargetOf(job), [OID_SYSDESCR, OID_SYSOBJECT], 3000, job.sysinfo.snmpPort || 161).then((r) => {
      if (!job.enabled || job.stopping || gen !== job.gen || !r.ok) return;
      const map = {};
      for (const vb of (r.varbinds || [])) if (vb.oid) map[vb.oid] = vb.value;
      const descr = String(map[OID_SYSDESCR] || '');
      const objectId = String(map[OID_SYSOBJECT] || '');
      if (!descr && !objectId) return;
      this._logLine(job, 'SNMP 识别：' + (descr || objectId).slice(0, 160));
      this.emit('sysinfo', {
        key: job.key, deviceId: job.deviceId, name: job.name, host: job.host,
        descr: descr.slice(0, 300), objectId, version: extractVersion(descr)
      });
    }).catch(() => { /* 识别失败静默：不影响监控 */ });
  };

  /* ---------------- SSH 指标采集（复用监控会话执行 df/free/loadavg，超阈值告警） ---------------- */
  /** @this {any} */
  P._emit = function (job, state, text) {
    this.emit('status', {
      key: job.key,
      deviceId: job.deviceId,
      host: job.host,
      name: job.name,
      state: state || job.state,
      text: text || job.statusText,
      since: job.since,
      probeOk: job.probeOk,
      alert: job.alertInfo ? job.alertInfo.pattern : null,
      backup: job.backupLast ? { name: job.backupLast.name, at: job.backupLast.at, changed: !!job.backupLast.changed, first: !!job.backupLast.first, error: job.backupLast.error || null } : null
    });
  };

};
