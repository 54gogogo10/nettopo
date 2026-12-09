// @ts-check
/* ============================================================
 * NetTopo monitor-manager-lifecycle.js —— 监控任务启停、信任接口、拆除与连接重连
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

  /* ---------------- 对外 API ---------------- */
  /** @this {any} */
  P.start = function (opts) {
    const v = this._validate(opts);
    if (!v.ok) return v;
    const cfg = v.cfg;
    // 同 key 已存在先拆除旧任务（会造成短暂断连，但保证一致）
    const old = this.jobs.get(cfg.key);
    if (old) this._teardown(old, true);
    const job = this._newJob(cfg);
    // 历史归档回填：上次运行的指标采样（磁盘/内存/负载、HTTP、CPU/内存/温度）重启不丢——
    // 监控中心「性能」页此前重启后只剩内存环里的 2 小时；用后即删，长任务运行期不再重复贴档
    if (this._histArch) {
      const arch = this._histArch.get(cfg.key);
      if (arch) {
        job.metricHist = arch.metric || [];
        job.httpHist = arch.http || [];
        job.perfHist = arch.perf || [];
        this._histArch.delete(cfg.key);
      }
    }
    this.jobs.set(cfg.key, job);
    this._emit(job);
    // SNMP 轮询（接口流量 / 重启检测 / CPU·内存 / 环境传感器）：独立于 SSH/Telnet 连接的 UDP 定时轮询（任务级，重连不重启）
    /** @type {any} */
    const si = cfg.sysinfo || {};
    if (si.ifTable || si.sysUpTime || (si.perf && (si.perf.enabled || (si.perf.env && si.perf.env.enabled)))) this._startSnmpPoll(job);
    // HTTP 健康探测 / 证书到期：独立于 SSH/Telnet 会话的本机定时探测（任务级，重连不重启）
    if (cfg.httpProbe && cfg.httpProbe.enabled) {
      clearTimeout(job.httpTimer);
      job.httpTimer = setTimeout(() => this._httpProbeOnce(job), 2000 + phaseOf(job.key, START_JITTER_MS));
    }
    this._startConnect(job);
    return { ok: true, id: cfg.key };
  };

  /** @this {any} */
  P.stop = function (key) {
    key = String(key || '').trim();
    if (!key) return { ok: true };
    // key 可为完整任务 key（deviceId@host）：停止该任务；也可为 deviceId：停止该设备全部管理口的任务。
    // 返回 stoppedKeys：宿主据此逐个清理按任务键记账的告警状态/归并定时器（只清 deviceId 会漏）。
    const stoppedKeys = [];
    for (const job of [...this.jobs.values()]) {
      if (job.key === key || (key.indexOf('@') < 0 && job.deviceId === key)) {
        const k = job.key;
        this._teardown(job, false);
        stoppedKeys.push(k);
      }
    }
    return { ok: true, stopped: stoppedKeys.length > 0, stoppedKeys };
  };

  /** @this {any} */
  P.stopAll = function () {
    for (const k of [...this.jobs.keys()]) this.stop(k);
    return { ok: true };
  };

  /** 返回活跃任务状态快照（供渲染层启动同步；同一设备的多个管理口各占一条） */
  /** @this {any} */
  P.status = function () {
    const out = [];
    for (const job of this.jobs.values()) {
      out.push({
        key: job.key, deviceId: job.deviceId, host: job.host, name: job.name,
        cfgSig: job.cfgSig || '',
        state: job.state, text: job.statusText, since: job.since, readOnly: !!job.readOnly,
        probeOk: job.probeOk, probeLatency: job.probeLatency, probeFailSince: job.probeFailSince,
        alert: job.alertInfo ? job.alertInfo.pattern : null,
        backup: job.backupLast ? { name: job.backupLast.name, at: job.backupLast.at, changed: !!job.backupLast.changed, first: !!job.backupLast.first, error: job.backupLast.error || null } : null,
        backupEnabled: !!job.backup.enabled, backupMode: job.backup.mode,
        compliance: job.complianceLast ? { failed: job.complianceLast.failed, total: job.complianceLast.total, at: job.complianceLast.at } : null,
        ifTable: !!(job.sysinfo && job.sysinfo.ifTable),
        ifErrors: !!(job.sysinfo && job.sysinfo.ifErrors),
        perf: !!(job.sysinfo && job.sysinfo.perf && job.sysinfo.perf.enabled),
        env: !!(job.sysinfo && job.sysinfo.perf && job.sysinfo.perf.env && job.sysinfo.perf.env.enabled),
        upCheck: !!(job.sysinfo && job.sysinfo.sysUpTime),
        metrics: !!(job.metrics && job.metrics.enabled),
        lastMetric: job.metricHist.length ? job.metricHist[job.metricHist.length - 1] : null,
        httpProbe: !!(job.httpProbe && job.httpProbe.enabled),
        httpOk: job.httpOk,
        certDays: job.httpHist.length ? job.httpHist[job.httpHist.length - 1].certDays : null,
        lastPerf: job.perfHist.length ? { ts: job.perfHist[job.perfHist.length - 1].ts, cpu: job.perfHist[job.perfHist.length - 1].cpu, mem: job.perfHist[job.perfHist.length - 1].mem, up: job.perfHist[job.perfHist.length - 1].up, temp: job.perfHist[job.perfHist.length - 1].temp, fanMin: job.perfHist[job.perfHist.length - 1].fanMin, watts: job.perfHist[job.perfHist.length - 1].watts } : null
      });
    }
    return out;
  };

  /** 立即触发一次配置备份（用于界面「立即备份」按钮）；key 可为 deviceId@host 或 设备名@主机。
   *  返回 {ok, saved, skipped, name, error}，界面据此给出明确反馈（保存 / 无变化跳过 / 失败原因）。 */
  /** @this {any} */
  P.runBackupNow = async function (key) {
    key = String(key || '');
    let job = this.jobs.get(key);
    // 兼容用设备名@主机（备份中心目录名）触发：按 name+host 匹配
    if (!job && key.indexOf('@') >= 0) {
      const sp = key.indexOf('@');
      const nm = key.slice(0, sp), hst = key.slice(sp + 1);
      job = [...this.jobs.values()].find(j => (j.name || j.deviceId) === nm && j.host === hst) || null;
      // 兼容备份目录名被安全化（含特殊字符）后的设备名/主机名
      if (!job) {
        job = [...this.jobs.values()].find(j => sanitizeFilename(j.name || j.deviceId) === nm && sanitizeFilename(j.host) === hst) || null;
      }
    }
    if (!job) return { ok: false, error: '该地址没有正在运行的监控任务（请先在「设备监控」中启动）' };
    if (!job.backup.enabled) return { ok: false, error: '该任务未开启自动备份' };
    if (job.stopping || !job.enabled) return { ok: false, error: '任务已停止' };
    // 复用监控会话的备份要求会话在线；独立连接模式内部自建会话，断线重连时也能立即备份
    if (job.backup.mode !== 'own' && job.state !== 'monitoring') return { ok: false, error: '监控会话未在线（当前：' + (job.statusText || job.state) + '）' };
    // 取 _runBackup 的返回值（各中止路径会带 error 的结果对象只放进返回值不写 _bkResult），
    // 否则会话恰好断开时返回 {ok:true, saved:false, error:null}——UI 误报「命令无输出」
    const r = (await this._runBackup(job, job.gen)) || job._bkResult || {};
    return { ok: true, saved: !!r.saved, skipped: !!r.skipped, name: r.name || null, error: r.error || null };
  };

  /** 返回某设备日志目录（不存在则返回日志根目录）；key 可为 deviceId 或 deviceId@host */
  /** @this {any} */
  P.openLogs = function (key) {
    key = String(key || '').trim();
    let job = this.jobs.get(key);
    if (!job && key.indexOf('@') < 0) {
      job = [...this.jobs.values()].find(j => j.deviceId === key) || null;
    }
    return job ? path.join(this.logBaseDir, sanitizeFilename(job.name || job.deviceId)) : this.logBaseDir;
  };

  /** 已信任主机指纹列表（TOFU 信任库，供界面查看/撤销） */
  /** @this {any} */
  P.trustList = function () {
    const items = [];
    for (const [host, fp] of this.trusted) items.push({ host, fp });
    items.sort((a, b) => (a.host < b.host ? -1 : 1));
    return { ok: true, items };
  };

  /** 撤销某主机的信任指纹：后续连接按「首次连接」重新走 TOFU 信任流程 */
  /** @this {any} */
  P.trustRevoke = function (host) {
    host = String(host || '');
    let removed = this.trusted.delete(host);
    // 键可能带端口后缀（host:2222）：界面上「撤销某主机」未带端口时，连同该主机的各端口记录一并撤销
    if (host.indexOf(':') < 0) {
      for (const k of [...this.trusted.keys()]) {
        if (k.startsWith(host + ':')) { this.trusted.delete(k); removed = true; }
      }
    }
    if (removed) this._saveTrust();
    return { ok: true, removed };
  };

  /** 无人值守采集（shell.runOneShot）的指纹裁决：与监控会话共用同一份信任库与同一套语义。
   *  有记录且不一致 → 拒绝；无记录 → TOFU 记录后放行。返回 { ok, first }。
   *  旧实现在 shell 侧无条件放行，等于「已钉扎主机的指纹变化被静默接受」，且攻击者指纹会被
   *  渲染层反写成长期钉扎值——此后真实设备反而被拒。 */
  /** @this {any} */
  P.verifyFingerprint = function (host, port, fp) {
    const h = String(host == null ? '' : host).trim();
    const f = String(fp == null ? '' : fp);
    if (!h) return { ok: false, error: '指纹信息不完整，已拒绝连接' };
    const key = fpKeyOf(h, port);
    const known = this.trusted.get(key);
    // 只读查询（fp 省略）：交互式首连的「静默放行判定」用——已钉扎返回钉扎值不写库，未知返回 first
    if (!f) {
      if (known) return { ok: true, first: false, fp: known };
      return { ok: true, first: true, unknown: true };
    }
    if (known) {
      // 指纹一致：放行（不重复写库）；变化：拒绝并回明确原因（由调用方转成会话失败）
      if (known === f) return { ok: true, first: false };
      return { ok: false, error: '主机指纹变化，可能遭到中间人攻击，已拒绝连接' };
    }
    this.trusted.set(key, f);
    this._saveTrust();
    return { ok: true, first: true };
  };

  /** 该 host:port 是否已钉扎（未传指纹的只读判定）。凭据库跨主机闸门用：
   *  未钉扎主机不得在无人值守场景静默使用已存口令（见 electron-main.js ensureCredHost）。 */
  /** @this {any} */
  P.isTrustedHost = function (host, port) {
    const h = String(host == null ? '' : host).trim();
    if (!h) return false;
    return this.trusted.has(fpKeyOf(h, port));
  };

  /* ---------------- 拆除 ---------------- */
  /** @this {any} */
  P._teardown = function (job, mayReconnect) {
    job.enabled = false;
    job.stopping = true;
    job.gen++;
    this.jobs.delete(job.key);
    // 任务停止（用户改配置重启任务 / 应用退出）时把指标历史转存：重启后 start 回填，性能页不清零
    if (job.metricHist && (job.metricHist.length || job.httpHist.length || job.perfHist.length)) {
      if (!this._histArch) this._histArch = new Map();
      this._histArch.set(job.key, { metric: job.metricHist.slice(), http: job.httpHist.slice(), perf: job.perfHist.slice() });
    }
    if (job.sid) this._bySid.delete(job.sid);
    if (job.loopTimer) { clearTimeout(job.loopTimer); job.loopTimer = null; }
    if (job.retryTimer) { clearTimeout(job.retryTimer); job.retryTimer = null; }
    if (job.probeTimer) { clearTimeout(job.probeTimer); job.probeTimer = null; }
    if (job.backupTimer) { clearTimeout(job.backupTimer); job.backupTimer = null; }
    if (job._alertTimer) { clearTimeout(job._alertTimer); job._alertTimer = null; }
    if (job._moreRetry) { clearTimeout(job._moreRetry); job._moreRetry = null; }
    if (job._sysInfoTimer) { clearTimeout(job._sysInfoTimer); job._sysInfoTimer = null; }
    if (job.snmpTimer) { clearTimeout(job.snmpTimer); job.snmpTimer = null; }
    if (job.metricTimer) { clearTimeout(job.metricTimer); job.metricTimer = null; }
    if (job.httpTimer) { clearTimeout(job.httpTimer); job.httpTimer = null; }
    job._backupCap = null;
    job._cycleActive = false;
    job._alertPending = [];
    job._alertPendingChars = 0;
    this._closeLog(job);
    if (job.sid) { try { this.shell.close(job.sid); } catch (e) { /* ignore */ } }
    job.sid = null;
    if (!mayReconnect) this._emit(job, 'stopped', '已停止');
  };

  /* ---------------- 连接 / 重连 ---------------- */
  /** @this {any} */
  P._startConnect = function (job) {
    if (!job.enabled || job.stopping) return;
    job.state = 'connecting';
    job.statusText = '连接中…';
    job.gen++;
    const gen = job.gen;
    this._emit(job);
    const r = this.shell.connect({
      protocol: job.protocol,
      host: job.host,
      port: job.port,
      username: job.username,
      password: job.password,
      privateKey: job.privateKey || '',
      keyPassphrase: job.keyPassphrase || '',
      jump: job.jump || null,
      cols: 120, rows: 40,
      autoLogin: job.protocol === 'telnet', // Telnet 无传输层认证：由 shell 层自动应答 Username:/Password: 登录提示（SSH 不受影响）
      unattended: true,                     // 无人值守：强制改初始口令这类要人决定的提示一律中止并如实报原因
      expectFp: job.expectFp || '',
      owner: 'monitor' // 标记归属：Web Shell 窗口关闭时 closeAll('monitor') 不会误杀监控连接
    });
    if (!r.ok) {
      if (gen !== job.gen || !job.enabled) return;
      job.statusText = '连接失败：' + (r.error || '未知错误');
      this._scheduleReconnect(job, gen);
      return;
    }
    job.sid = r.id;
    this._bySid.set(r.id, job.key);
    // 注意：这里只是拿到了会话 id，SSH/Telnet 握手尚未完成——失败会经 _onEnd 走 _scheduleReconnect。
    // 因此**不能**在此清零 connFails（否则设备关机/认证失败时每轮都从 0 起算，退避恒为 30 秒）。
    // 真正的清零点见 _onStatus 的 state==='connected' 分支。
  };

  /** @this {any} */
  P._scheduleReconnect = function (job, gen) {
    if (!job.enabled || job.stopping || gen !== job.gen) return;
    job.state = 'reconnecting';
    this._emit(job);
    clearTimeout(job.retryTimer);
    // 连续失败指数退避（1×→2×→4×→8× 封顶）：设备关机/不可达时每次重连都是完整的
    // TCP+SSH 握手开销，固定 30 秒重试对设备和本机都是无谓负载；连接成功即清零
    job.connFails = Math.min(8, (job.connFails || 0) + 1);
    const delayMs = job.retrySec * 1000 * backoffFactor(job.connFails);
    job.retryTimer = setTimeout(() => {
      if (job.enabled && !job.stopping && gen === job.gen) this._startConnect(job);
    }, delayMs);
  };
};
