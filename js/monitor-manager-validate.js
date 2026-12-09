// @ts-check
/* ============================================================
 * NetTopo monitor-manager-validate.js —— 指纹信任、入参校验与监控任务创建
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
};
