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

  /* ---------------- 指纹记录 ---------------- */
  /** @this {any} */
  P._loadTrust = function () {
    try {
      if (!this.trustFile || !fs.existsSync(this.trustFile)) return;
      const raw = JSON.parse(fs.readFileSync(this.trustFile, 'utf8'));
      if (raw && typeof raw === 'object') {
        for (const [h, fp] of Object.entries(raw)) {
          if (typeof h === 'string' && typeof fp === 'string' && fp) this.trusted.set(h, fp);
        }
      }
    } catch (e) { /* 读取失败忽略，当作无记录 */ }
  };
  /** @this {any} */
  P._saveTrust = function () {
    if (!this.trustFile) return;
    try {
      const obj = {};
      for (const [h, fp] of this.trusted) obj[h] = fp;
      // tmp+rename 原子写（与 UptimeStore.flush/backup-store 同口径）：直接覆写在中途崩溃时产生
      // 截断 JSON，重启后 _loadTrust 当「无记录」吞掉——整个 TOFU 指纹库被静默清空，指纹变化
      // 拒连保护退化为重新首连，恰是攻击者可利用的窗口
      const tmp = this.trustFile + '.tmp';
      fs.writeFileSync(tmp, JSON.stringify(obj, null, 2), 'utf8');
      fs.renameSync(tmp, this.trustFile);
    } catch (e) { /* 失败不中断监控 */ }
  };

  /* ---------------- 入参校验 ---------------- */
  /** @this {any} */
  P._validate = function (opts) {
    opts = opts || {};
    const key = String(opts.key || '').trim();
    if (!key || key.length > 64) return { ok: false, error: '监控标识（key）缺失或过长' };
    // 统一凭据库档案（credId）：账号/口令/私钥/协议端口由宿主注入的解析器补齐——此前设备监控弹窗
    // 只能逐台手填账号密码，给几十台设备开监控要开几十次弹窗。调用方显式给过的字段优先
    // （与 credPatchOf 同语义）；档案不可用如实报错，绝不静默回退成默认/匿名账号
    if (String(opts.credId || '').trim()) {
      const credId = String(opts.credId).trim().slice(0, 128);
      if (typeof this._resolveCredential !== 'function') return { ok: false, error: '当前环境不支持凭据库档案（监控凭据解析器未注入）' };
      const rc = this._resolveCredential(credId);
      if (!rc || !rc.ok) return { ok: false, error: '凭据不可用：' + ((rc && rc.error) || '未知错误') };
      const p = (rc.patch && typeof rc.patch === 'object') ? rc.patch : {};
      if (!String(opts.username || '').trim() && p.username) opts.username = p.username;
      if (!opts.password && p.password) opts.password = p.password;
      if (!opts.privateKey && p.privateKey) opts.privateKey = p.privateKey;
      if (!opts.keyPassphrase && p.keyPassphrase) opts.keyPassphrase = p.keyPassphrase;
      if (!opts.protocol && p.protocol) opts.protocol = p.protocol;
      if (!(parseInt(opts.port, 10) > 0) && p.port) opts.port = p.port;
    }
    // 期望的 SSH 主机指纹（SHA256:<base64>）：渲染层复用 Web Shell 已信任指纹时传入，非空则严格比对
    const expectFp = String(opts.expectFp || '').trim().slice(0, 256);
    // key 形如 <deviceId>@<host>：同一设备多个管理口对应多个任务，按 deviceId 聚合
    const keyHost = key.lastIndexOf('@');
    const explicitDeviceId = String(opts.deviceId || '').trim();
    const deviceId = explicitDeviceId || (keyHost > 0 ? key.slice(0, keyHost) : key);
    const name = String(opts.name == null ? '' : opts.name).slice(0, 200);
    const protocol = String(opts.protocol || 'ssh').toLowerCase();
    if (protocol !== 'ssh' && protocol !== 'telnet') return { ok: false, error: '不支持的协议：' + protocol };
    // host/username 会写进日志头与审计日志（shell.js）：剔除控制字符，防内嵌换行注入伪造审计行
    // 另拒绝 '-' 开头：ICMP 探测把 host 作为 ping 最后一个参数直传 spawn，'-t' 等会被当作选项
    const host = String(opts.host || '').replace(/[\u0000-\u001f\u007f]/g, '').trim();
    if (!host || host.length > 256 || host[0] === '-') return { ok: false, error: '请填写主机地址' };
    let port = parseInt(opts.port, 10);
    if (!(port > 0)) port = protocol === 'telnet' ? DEFAULTS.telnetPort : DEFAULTS.port;
    if (port < 1 || port > 65535) return { ok: false, error: '端口无效' };
    const username = String(opts.username || '').replace(/[\u0000-\u001f\u007f]/g, '').trim().slice(0, 128) || DEFAULTS.username;
    const password = String(opts.password || '').slice(0, 1024);
    // SSH 公钥认证（可选）：私钥 PEM/OpenSSH 文本 + 私钥口令；两者均可为空（回退密码认证）
    const privateKey = typeof opts.privateKey === 'string' ? opts.privateKey.trim().slice(0, 65536) : '';
    const keyPassphrase = typeof opts.keyPassphrase === 'string' ? opts.keyPassphrase.slice(0, 1024) : '';
    // SSH 跳板机（可选）：经堡垒机转发到目标（仅 SSH 目标生效）
    let jump = null;
    if (opts.jump && typeof opts.jump === 'object' && String(opts.jump.host || '').trim()) {
      let jPort = parseInt(opts.jump.port, 10);
      if (!(jPort > 0)) jPort = 22;
      if (!(jPort <= 65535)) jPort = 22;
      jump = {
        host: String(opts.jump.host).replace(/[\u0000-\u001f\u007f]/g, '').trim().slice(0, 256),
        port: jPort,
        username: String(opts.jump.username || '').replace(/[\u0000-\u001f\u007f]/g, '').trim().slice(0, 128) || username,
        password: String(opts.jump.password || '').slice(0, 1024),
        privateKey: typeof opts.jump.privateKey === 'string' ? opts.jump.privateKey.trim().slice(0, 65536) : '',
        keyPassphrase: typeof opts.jump.keyPassphrase === 'string' ? opts.jump.keyPassphrase.slice(0, 1024) : ''
      };
    }
    const readOnly = !!opts.readOnly; // 仅读取模式：不执行周期循环命令，只记录设备主动输出（连接时执行命令仍会执行一次）
    const cmds = Array.isArray(opts.commands) ? opts.commands : [];
    const commands = [];
    for (const c of cmds) {
      // 与 host/username 同口径剔除控制字符：命令会写进监控审计日志（_logCmd），中段换行能在
      // 日志里插出一行可自带时间戳的伪造记录（该注入口此前只堵了 host/username）
      const s = String(c == null ? '' : c).replace(/[\u0000-\u001f\u007f]/g, '').trim();
      if (!s) continue;
      if (commands.length >= 64) break;
      commands.push(s.length > 512 ? s.slice(0, 512) : s);
    }
    // 连接时执行命令：每次连接建立成功时仅执行一次（先于周期循环；重连后的新会话也会再执行一次）；支持多条（数组或按行分割）
    const onConnectCmds = [];
    {
      const ocRaw = Array.isArray(opts.onConnect) ? opts.onConnect : String(opts.onConnect == null ? '' : opts.onConnect).split(/\r?\n/);
      for (const c of ocRaw) {
        const s = String(c == null ? '' : c).replace(/[\u0000-\u001f\u007f]/g, '').trim(); // 同口径：防日志行注入
        if (!s) continue;
        if (onConnectCmds.length >= 16) break;
        onConnectCmds.push(s.length > 512 ? s.slice(0, 512) : s);
      }
    }
    let intervalSec = parseFloat(opts.intervalSec);
    if (!Number.isFinite(intervalSec)) intervalSec = DEFAULTS.intervalSec;
    intervalSec = Math.max(1, Math.min(86400, intervalSec));
    let cmdDelayMs = parseFloat(opts.cmdDelayMs);
    if (!Number.isFinite(cmdDelayMs)) cmdDelayMs = DEFAULTS.cmdDelayMs;
    cmdDelayMs = Math.max(0, Math.min(60000, cmdDelayMs));
    let retrySec = parseFloat(opts.retrySec);
    if (!Number.isFinite(retrySec)) retrySec = DEFAULTS.retrySec;
    retrySec = Math.max(5, Math.min(3600, retrySec));
    let initDelayMs = parseFloat(opts.initDelayMs);
    if (!Number.isFinite(initDelayMs)) initDelayMs = DEFAULTS.initDelayMs;
    initDelayMs = Math.max(0, Math.min(30000, initDelayMs));
    // ---- 在线状态探测（TCP/ICMP） ----
    const probe = {};
    const pOpt = opts.probe && typeof opts.probe === 'object' ? opts.probe : {};
    probe.enabled = !!pOpt.enabled;
    probe.type = String(pOpt.type || 'tcp').toLowerCase() === 'icmp' ? 'icmp' : 'tcp';
    let probePort = parseInt(pOpt.port, 10);
    probe.port = (probePort > 0 && probePort <= 65535) ? probePort : 0; // 0 = 探测管理端口
    let probeIntervalSec = parseFloat(pOpt.intervalSec);
    if (!Number.isFinite(probeIntervalSec)) probeIntervalSec = 30;
    probe.intervalSec = Math.max(5, Math.min(3600, probeIntervalSec));
    // 命令与模式校验：非仅读取须有周期命令，或勾选在线探测使用「仅探测」模式（保持连接、不执行周期命令）
    if (!commands.length && !readOnly && !probe.enabled) return { ok: false, error: '未配置要执行的命令，或勾选「在线探测」使用仅探测模式' };
    // ---- 输出关键字告警（每行一个正则，可带 # 备注） ----
    const alerts = [];
    const aRaw = Array.isArray(opts.alerts) ? opts.alerts : [];
    for (const a of aRaw) {
      let pattern = '', note = '';
      if (a && typeof a === 'object') { pattern = String(a.pattern || ''); note = String(a.note || ''); }
      else pattern = String(a == null ? '' : a);
      pattern = pattern.trim();
      if (!pattern) continue;
      if (pattern.indexOf('#') >= 0) { const i = pattern.indexOf('#'); note = pattern.slice(i + 1).trim(); pattern = pattern.slice(0, i).trim(); }
      if (!pattern) continue;
      // 命中告警时 pattern 会被拼进监控日志与系统通知，中段换行同样能伪造日志行：先剔控制字符
      pattern = pattern.replace(/[\u0000-\u001f\u007f]/g, '');
      if (!pattern) continue;
      if (pattern.length > 256) pattern = pattern.slice(0, 256);
      // 启发式拒绝嵌套量词（如 (a+)+ / (a?)+ / (a|aa)*）：执行期另有 RegexLab 工作线程超时兜底（非完备防线）
      if (/\([^()]*[+*?{|][^()]*\)[+*{]/.test(pattern)) continue;
      let re = null;
      try { re = new RegExp(pattern, 'i'); } catch (e) { re = null; }
      if (!re) continue;
      if (alerts.length >= 32) break;
      alerts.push({ pattern, note: note || pattern, re });
    }
    // ---- 配置自动备份（定时抓取 running-config 类命令输出；命令可多条） ----
    const backup = {};
    const bOpt = opts.backup && typeof opts.backup === 'object' ? opts.backup : {};
    backup.enabled = !!bOpt.enabled;
    const backupCmds = [];
    {
      const bRaw = Array.isArray(bOpt.command) ? bOpt.command : String(bOpt.command == null ? '' : bOpt.command).split(/\r?\n/);
      for (const c of bRaw) {
        // 与 commands / onConnect 同口径剔除控制字符：命令原样发往设备，中段的单个 \r
        // 既不被 /\r?\n/ 拆分也去不掉（pty 的 ICRNL 会把它当回车），等于在「仅读取」模式下
        // 也能执行第二条写命令（如 `display current-configuration\rreload`）。
        const s = String(c == null ? '' : c).replace(/[\u0000-\u001f\u007f]/g, '').trim();
        if (!s) continue;
        if (backupCmds.length >= 16) break;
        backupCmds.push(s.length > 256 ? s.slice(0, 256) : s);
      }
    }
    backup.commands = backupCmds.length ? backupCmds : ['display current-configuration'];
    // 备份连接方式：session = 复用监控会话；own = 每次备份单独建立连接
    backup.mode = String(bOpt.mode || 'session').toLowerCase() === 'own' ? 'own' : 'session';
    // 无变化不新增：内容与上一份完全一致时跳过保存（不生成新文件），仅更新状态
    backup.skipIfSame = !!bOpt.skipIfSame;
    let backupIntervalSec = parseFloat(bOpt.intervalSec);
    if (!Number.isFinite(backupIntervalSec)) backupIntervalSec = 3600;
    backup.intervalSec = Math.max(60, Math.min(86400, backupIntervalSec));
    let backupWaitMs = parseFloat(bOpt.waitMs);
    if (!Number.isFinite(backupWaitMs)) backupWaitMs = 1000; // 备份命令每条间隔默认 1 秒
    backup.waitMs = Math.max(500, Math.min(60000, backupWaitMs));
    // 备份后自动合规巡检（可选）：规则快照来自渲染层合规检查（localStorage 单一来源），随任务保存
    const cOpt = bOpt.compliance && typeof bOpt.compliance === 'object' ? bOpt.compliance : {};
    backup.compliance = { enabled: !!cOpt.enabled, rules: compileComplianceRules(cOpt.rules) };
    // ---- SNMP 自动识别（v2c GET sysDescr/sysObjectID，可选；每次会话建立后执行一次） ----
    // ---- SNMP 接口流量采集（ifTable walk）/ 重启检测（sysUpTime 骤减）/ CPU·内存采集（可配置 OID），独立于连接的 UDP 定时轮询 ----
    const sOpt = opts.sysinfo && typeof opts.sysinfo === 'object' ? opts.sysinfo : {};
    const sysinfo = { enabled: !!sOpt.enabled, community: (String(sOpt.community || 'public').trim().slice(0, 64)) || 'public', ifTable: !!sOpt.ifTable };
    // 错包监控（ifInErrors/ifOutErrors 速率阈值告警）：依赖「接口流量」采集（共享 ifIndex/接口名表），
    // 未开 ifTable 时静默不启用——单独开错包没有意义，差值基线也建立在同一轮 walk 上
    sysinfo.ifErrors = !!sOpt.ifErrors && !!sOpt.ifTable;
    let ifErrRate = parseFloat(sOpt.ifErrRate);
    sysinfo.ifErrRate = Number.isFinite(ifErrRate) ? Math.max(0, Math.min(1000000, Math.round(ifErrRate))) : 10;
    // SNMP v3（USM）：version 'v3' 时启用；认证/隐私协议白名单，口令长度钳制（密钥本地化输入）
    sysinfo.version = String(sOpt.version) === 'v3' ? 'v3' : 'v2c';
    sysinfo.v3User = String(sOpt.v3User || '').trim().slice(0, 32);
    sysinfo.v3AuthProto = String(sOpt.v3AuthProto).toLowerCase() === 'md5' ? 'md5'
      : (/^sha2-(224|256|384|512)$/.test(String(sOpt.v3AuthProto).toLowerCase()) ? String(sOpt.v3AuthProto).toLowerCase() : 'sha');
    sysinfo.v3AuthPass = String(sOpt.v3AuthPass || '').slice(0, 128);
    sysinfo.v3PrivProto = String(sOpt.v3PrivProto).toLowerCase() === 'des' ? 'des' : 'aes';
    sysinfo.v3PrivPass = String(sOpt.v3PrivPass || '').slice(0, 128);
    // 选了 v3 但用户名/认证口令为空：拒绝启动监控并如实报错，不静默降级为 v2c 明文团体字
    // （snmpTargetOf 旧实现会回落 community；noAuth 用户也会让 v3 报文不认证不加密，
    //  与界面「v3 用户名（USM 认证/加密）」的语义不符）
    if (sysinfo.version === 'v3' && (!sysinfo.v3User || !sysinfo.v3AuthPass)) {
      return { ok: false, error: 'SNMP v3 需要填写 v3 用户名与认证口令（在「v3 口令设置」中配置）；如需 v2c 请把安全模式改回 v2c' };
    }
    let snmpIntervalSec = parseFloat(sOpt.intervalSec);
    if (!Number.isFinite(snmpIntervalSec)) snmpIntervalSec = 60;
    sysinfo.intervalSec = Math.max(30, Math.min(3600, snmpIntervalSec));
    // SNMP UDP 端口（默认 161；测试可注入 mock agent 端口）
    let snmpPort = parseInt(sOpt.snmpPort, 10);
    sysinfo.snmpPort = (snmpPort > 0 && snmpPort <= 65535) ? snmpPort : 161;
    sysinfo.sysUpTime = !!sOpt.sysUpTime; // 重启检测：定时 GET sysUpTime，数值骤减 → reboot 事件
    // CPU/内存采集 OID（点分十进制白名单；GET 失败自动 GETNEXT 兜底表型 OID）。
    // 换算语义由 cpuMode/memMode 决定（见 cpuPctOf/memPctOf）：
    //   cpuMode  direct  = OID 值即百分比；idle100 = 值是无负载占比（Linux UCD ssCpuIdle）
    //   memMode  percent = memUsedOid 值即百分比；usedfree = used/(used+free)（思科字节型）；
    //            totalavail = (总量−可用)/总量（Linux UCD memTotalReal/memAvailReal）
    // 未显式给 mode 时按旧口径推导：有 memFreeOid 即 usedfree，否则 percent——老配置行为完全不变。
    const pfOpt = sOpt.perf && typeof sOpt.perf === 'object' ? sOpt.perf : {};
    const cleanOid = (v) => {
      // OID 白名单：点分十进制（最多 20 段——企业 MIB 常见 12~15 段），总长 64 上限；
      // 容忍厂商文档常见的 .1.3.6.1 前导点/末尾点形态（此前会被静默清空导致 CPU/内存不采集）。
      // 每段 ≤ 2^32-1：berOid 按 32 位位运算编码，超出段的值会被 ToUint32 静默截断成错误 OID
      const s = String(v == null ? '' : v).trim().replace(/^\.+/, '').replace(/\.+$/, '');
      return (/^\d{1,10}(?:\.\d{1,10}){1,19}$/.test(s) && s.length <= 64 && s.split('.').every(x => Number(x) <= 4294967295)) ? s : '';
    };
    const cpuOid = cleanOid(pfOpt.cpuOid);
    const memUsedOid = cleanOid(pfOpt.memUsedOid);
    const memFreeOid = cleanOid(pfOpt.memFreeOid);
    const cpuMode = String(pfOpt.cpuMode) === 'idle100' ? 'idle100' : 'direct';
    let memMode = String(pfOpt.memMode || '');
    if (MEM_MODES.indexOf(memMode) < 0) memMode = memFreeOid ? 'usedfree' : 'percent'; // 旧配置兼容
    // 需要 free 的两种模式缺 freeOid 时退回 percent（否则永远算不出内存占用，静默空值）
    if (memMode !== 'percent' && !memFreeOid) memMode = 'percent';
    sysinfo.perf = {
      enabled: !!pfOpt.enabled,
      cpuOid, memUsedOid, memFreeOid, cpuMode, memMode,
      env: (function () {
        // 环境传感器采集（温度/风扇/功率）：standard 走 ENTITY-SENSOR-MIB 全表，custom GET 单个温度 OID
        const e = pfOpt.env && typeof pfOpt.env === 'object' ? pfOpt.env : {};
        const num = (v, d, lo, hi) => { const n = Number(v); return Number.isFinite(n) ? Math.min(hi, Math.max(lo, Math.round(n))) : d; };
        return {
          enabled: !!e.enabled,
          mode: e.mode === 'custom' ? 'custom' : 'standard',
          tempOid: cleanOid(e.tempOid),
          tempWarn: num(e.tempWarn, 55, 1, 120),
          tempCrit: num(e.tempCrit, 65, 1, 150),
          fanMinRpm: num(e.fanMinRpm, 0, 0, 1000000)
        };
      })()
    };
    // ---- 服务器指标采集（SSH，可选）：复用监控会话执行 df/free 等命令并解析数值，
    //      磁盘/内存超阈值告警（仅读取模式下禁用——与「只记录不写命令」语义冲突） ----
    const mtOpt = opts.metrics && typeof opts.metrics === 'object' ? opts.metrics : {};
    const metrics = { enabled: false, commands: [], intervalSec: 300, diskWarn: 80, diskCrit: 90, memWarn: 80, memCrit: 90 };
    metrics.enabled = !!mtOpt.enabled && !readOnly;
    {
      const mtRaw = Array.isArray(mtOpt.command) ? mtOpt.command : String(mtOpt.command == null ? '' : mtOpt.command).split(/\r?\n/);
      for (const c of mtRaw) {
        // 同 backup.commands：命令直发设备，中段控制字符可注入第二条命令（口径与 commands 一致）
        const s = String(c == null ? '' : c).replace(/[\u0000-\u001f\u007f]/g, '').trim();
        if (!s) continue;
        if (metrics.commands.length >= 8) break;
        metrics.commands.push(s.length > 256 ? s.slice(0, 256) : s);
      }
      // 默认命令固定 C locale：真机实测（Ubuntu 中文 locale）下 `free -m` 表头是「内存：/交换：」，
      // 解析器只认 Mem:/Swap:，内存指标恒为空值——同一个命令在不同 locale 设备上结果不一致。
      // LC_ALL=C 是 POSIX 通用写法，设备侧输出因此稳定（用户自定义命令不干预）
      if (metrics.enabled && !metrics.commands.length) metrics.commands = ['LC_ALL=C df -P', 'LC_ALL=C free -m', 'cat /proc/loadavg'];
    }
    let mtInt = parseFloat(mtOpt.intervalSec);
    if (!Number.isFinite(mtInt)) mtInt = 300;
    metrics.intervalSec = Math.max(60, Math.min(86400, mtInt));
    const clampTh = (v, def) => {
      const n = parseFloat(v);
      const x = Number.isFinite(n) ? Math.round(n) : def;
      return Math.max(1, Math.min(100, x));
    };
    metrics.diskWarn = clampTh(mtOpt.diskWarn, 80);
    metrics.diskCrit = Math.max(metrics.diskWarn, clampTh(mtOpt.diskCrit, 90));
    metrics.memWarn = clampTh(mtOpt.memWarn, 80);
    metrics.memCrit = Math.max(metrics.memWarn, clampTh(mtOpt.memCrit, 90));
    // ---- HTTP 健康探测 / 证书到期（可选，独立于 SSH/Telnet 连接，从本机直接发起） ----
    const hpOpt = opts.httpProbe && typeof opts.httpProbe === 'object' ? opts.httpProbe : {};
    const httpProbe = { enabled: false, url: '', intervalSec: 300, alertDays: 14, keyword: '', timeoutMs: 8000 };
    const hUrl = String(hpOpt.url || '').trim().slice(0, 2048);
    if (/^https?:\/\//i.test(hUrl)) httpProbe.url = hUrl;
    let hpInt = parseFloat(hpOpt.intervalSec);
    if (!Number.isFinite(hpInt)) hpInt = 300;
    httpProbe.intervalSec = Math.max(30, Math.min(86400, hpInt));
    let hDays = parseFloat(hpOpt.alertDays);
    if (!Number.isFinite(hDays)) hDays = 14;
    httpProbe.alertDays = Math.max(0, Math.min(365, Math.round(hDays)));
    httpProbe.keyword = String(hpOpt.keyword == null ? '' : hpOpt.keyword).trim().slice(0, 256);
    httpProbe.enabled = !!hpOpt.enabled && !!httpProbe.url;
    return {
      ok: true,
      cfg: { key, deviceId, name, protocol, host, port, username, password, privateKey, keyPassphrase, jump, expectFp, commands, onConnect: onConnectCmds, readOnly, intervalSec, cmdDelayMs, retrySec, initDelayMs, probe, alerts, backup, sysinfo, metrics, httpProbe, cfgSig: String((opts && opts.cfgSig) || '') }
    };
  };

  /** @this {any} */
  P._newJob = function (cfg) {
    return {
      key: cfg.key, deviceId: cfg.deviceId, name: cfg.name,
      cfgSig: String(cfg.cfgSig || ''),
      protocol: cfg.protocol, host: cfg.host, port: cfg.port,
      username: cfg.username, password: cfg.password,
      privateKey: cfg.privateKey || '', keyPassphrase: cfg.keyPassphrase || '',
      jump: cfg.jump || null,
      expectFp: cfg.expectFp || '',
      commands: cfg.commands.slice(),
      onConnect: (cfg.onConnect || []).slice(),
      readOnly: !!cfg.readOnly,
      intervalSec: cfg.intervalSec, cmdDelayMs: cfg.cmdDelayMs, retrySec: cfg.retrySec,
      initDelayMs: cfg.initDelayMs,
      probe: Object.assign({ enabled: false, type: 'tcp', intervalSec: 30 }, cfg.probe || {}),
      alerts: (cfg.alerts || []).map(a => ({ pattern: a.pattern, note: a.note, re: a.re })),
      backup: Object.assign({ enabled: false, commands: ['display current-configuration'], mode: 'session', skipIfSame: false, intervalSec: 3600, waitMs: 1000 }, cfg.backup || {}),
      sysinfo: Object.assign({ enabled: false, community: 'public', ifTable: false, ifErrors: false, ifErrRate: 10, intervalSec: 60, sysUpTime: false, version: 'v2c', v3User: '', v3AuthProto: 'sha', v3AuthPass: '', v3PrivProto: 'aes', v3PrivPass: '', perf: { enabled: false, cpuOid: '', memUsedOid: '', memFreeOid: '' } }, cfg.sysinfo || {}),
      metrics: Object.assign({ enabled: false, commands: [], intervalSec: 300, diskWarn: 80, diskCrit: 90, memWarn: 80, memCrit: 90 }, cfg.metrics || {}),
      metricHist: [],   // SSH 指标采样历史（[{ts, disks:[{mount,pct}], mem, swap, load}]，容量 IF_HIST_MAX）
      metricAlert: { disk: null, mem: null }, // 上次阈值级别（变化沿产生告警事件）
      envAlert: { temp: null, fan: null },    // 上次环境阈值级别（温度/风扇，变化沿产生告警事件）
      metricTimer: null, _metricBusy: false,
      httpProbe: Object.assign({ enabled: false, url: '', intervalSec: 300, alertDays: 14, keyword: '', timeoutMs: 8000 }, cfg.httpProbe || {}),
      httpHist: [],     // HTTP 探测历史（[{ts, ok, status, latency, certDays}]，容量 IF_HIST_MAX）
      httpOk: null,     // 上次探测结果（在线状态沿判定在 electron-main）
      certAlerted: null, // 上次证书到期告警状态（变化沿产生事件）
      httpTimer: null,
      ifHist: [],       // 接口流量采样历史（[{ts, ifs:[{i,n,oper,in,out,eIn,eOut,speed}]}]，容量 IF_HIST_MAX）
      ifPrev: null,     // 上次采样的计数器（算速率用）{ts, map: ifIndex -> {inC, outC, eInC, eOutC}}
      ifOperPrev: {},   // 上次采样的接口状态（ifIndex -> up/down/other），状态变化时发事件
      ifErrAlert: false, // 上次错包告警状态（超阈值接口集合 空↔非空 变化沿产生事件）
      upPrev: null,     // 上次 sysUpTime 采样（TimeTicks，1/100 秒；骤减 → 重启事件）
      perfHist: [],     // CPU/内存/sysUpTime 采样历史（[{ts, up, cpu, mem}]，容量 IF_HIST_MAX）
      snmpTimer: null, _snmpBusy: false,
      probeOk: null, probeLatency: null, probeFailSince: null, probeTimer: null, _probeBusy: false,
      alerting: false, alertInfo: null, _cycleActive: false, _alertPending: [], _alertPendingChars: 0, _alertChecking: false,
      // 凭据掩码（日志防回显泄密）：密码/私钥口令/跳板密码出现在设备输出时写日志前打码
      pwMasks: [cfg.password, cfg.keyPassphrase, cfg.jump && cfg.jump.password, cfg.jump && cfg.jump.keyPassphrase]
        .filter(s => typeof s === 'string' && s.length > 0),
      backupTimer: null, backupRunning: false, backupLast: null, _backupCap: null,
      sid: null, state: 'connecting', statusText: '连接中…',
      enabled: true, stopping: false, fatal: false,
      since: Date.now(), gen: 1, _ready: false,
      logStream: null, logPath: '', logDate: '',
      lineBuf: '', loopTimer: null, retryTimer: null
    };
  };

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
