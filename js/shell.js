// @ts-check
/* NetTopo Web Shell —— SSH / Telnet 会话管理（主进程，纯 Node，不依赖 Electron）
 * 由 electron-main.js 通过 IPC 桥接给渲染层；也可在 Node 测试中直接使用。
 */
'use strict';
const { EventEmitter } = require('events');
const fs = require('fs');
const path = require('path');
const net = require('net');
const { StringDecoder } = require('string_decoder');
const { Client } = require('ssh2');
const { maskSecrets: maskSecretLine, maskExactSecrets, stripAnsiOsc } = require('./config-deploy.js');

const IAC = 255, DONT = 254, DO = 253, WONT = 252, WILL = 251, SB = 250, SE = 240;
const OPT_ECHO = 1, OPT_SGA = 3, OPT_NAWS = 31;

/** 单个会话审计日志文件大小上限（超出滚动新文件，防高输出会话占满磁盘） */
const SHELL_LOG_MAX_BYTES = 32 * 1024 * 1024;
/** WebShell 审计日志保留天数（跨天清理，与监控日志/内置 syslog 服务同口径）：此前只有单文件
 *  滚动、无总量回收，长期运行会把 userData 所在盘无界写满 */
const WEBLOG_KEEP_DAYS = 90;
/** 交互式 Web Shell 会话数上限（后台监控/采集不占名额）：防群发或注入的渲染层无上限建连 */
const MAX_UI_SESSIONS = 32;

/* ---------- 配置下发：危险命令闸门（主进程独立实现） ---------- */
/** 危险命令分段归一化：与渲染层 U.deploySegments **同口径、互不依赖**（两侧各有一份，
 *  渲染层被绕过时主进程仍拦得住）。原先两侧都按整行行首锚定，`do reload`（配置模式里的
 *  exec 命令）、`sudo reboot`（FRR/Linux 设备是产品自身支持的写法）、`x; reload`、
 *  `/sbin/reboot` 都能绕过——现在先拆片段（去引号、按分隔符切段、剥 do/sudo/vtysh/nt-cli
 *  包装与 -c 选项、纯路径取末段），再逐片段比对清单。 */
function deploySegments(line) {
  const out = [];
  const src = String(line == null ? '' : line).trim();
  if (!src) return out;
  for (let seg of src.replace(/["']/g, ' ').split(/;|&&|\|\||\|/)) {
    // 多个 -c 的包装行（`vtysh -c "conf t" -c "reload"`）：每个 -c 后的参数都是独立命令，
    // 必须各自参与比对，否则第二个 -c 之后的 reload 等危险命令会漏检（与渲染层同口径）
    for (const part of String(seg).split(/\s+(?:-c|--command)(?:\s+|=)/)) {
      seg = String(part).trim();
      if (!seg) continue;
      let prev = '', guard = 0;
      while (prev !== seg && guard++ < 8) {
        prev = seg;
        seg = seg.replace(/^(?:sudo|do|vtysh|nt-cli)\b\s*/i, '')
          .replace(/^(?:-[A-Za-z]|--[A-Za-z][A-Za-z-]*)\s*/, '')
          .replace(/^[^A-Za-z0-9/._-]+/, '')
          .replace(/[^A-Za-z0-9/._-]+$/, '')
          .trim();
      }
      if (!seg) continue;
      out.push(seg);
      // 纯路径（无空格）额外取末段：/sbin/reboot → reboot（含空格的说明文字不取，防误判）
      if (!/\s/.test(seg) && /\//.test(seg)) {
        const base = seg.replace(/^.*\//, '');
        if (base && base !== seg) out.push(base);
      }
    }
  }
  return out;
}
/** 不可逆动作清单（与渲染层 U.DEPLOY_FORBIDDEN 同口径）：重启 / 擦除 / 格式化 / 恢复出厂 / 删文件 */
const DEPLOY_FORBIDDEN = [
  /^reload\b/i, /^reboot\b/i, /^erase\b/i, /^format\b/i, /^factory-reset\b/i,
  /^reset\s+saved-configuration\b/i, /^write\s+erase\b/i, /^undo\s+startup\s+saved-configuration\b/i,
  /^startup\s+saved-configuration\b/i, /^delete\b/i, /^undelete\b/i,
  /^(rm|rmdir|mkfs|dd|fdisk|parted|mkswap)\b/i, /^shutdown\s+[-/]/, /^boot\b/i, /^patch\b/i
];
/** 命中禁止清单时返回命中的**片段**（便于错误信息定位），否则 null */
function forbiddenHit(line) {
  for (const s of deploySegments(line)) {
    if (DEPLOY_FORBIDDEN.some(re => re.test(s))) return s;
  }
  return null;
}
/** 需调用方**显式确认**才放行的告警类命令（与渲染层 U.DEPLOY_WARN 同口径）：
 *  删除/关闭/清除/复位类——不可逆性弱于禁止清单，但同样不该「顺手就下发」。 */
const DEPLOY_WARN = [
  { re: /^(undo|no)\s+/i, why: '删除或关闭类命令' },
  { re: /^(clear|reset|default)\b/i, why: '清除/复位类命令' },
  { re: /^shutdown\s*$/i, why: '关闭接口（业务中断）' }
];
/** 管理面通道关键字：变更里对它们的删除/关闭可能自断管理连接 */
const DEPLOY_MGMT_RE = /\b(ssh|stelnet|telnet|snmp-agent|snmp-server|ip\s+http|http\s+server|https|web-manager|netconf|restconf|management)\b/i;
/** 告警类命中判定（返回原因文本，未命中返回 null） */
function warnHit(line) {
  for (const s of deploySegments(line)) {
    const w = DEPLOY_WARN.find(x => x.re.test(s));
    if (w) return w.why + '（' + s + '）';
  }
  return null;
}
/** 是否可能自断管理通道（对管理协议对象执行 undo/no） */
function selfLockHit(line) {
  for (const s of deploySegments(line)) {
    if (/^(undo|no)\s+/i.test(s) && DEPLOY_MGMT_RE.test(s)) return s;
  }
  return null;
}
/** AI 命令助手 auto 模式专用的「降级人工确认」类：账号/口令/AAA/SNMP 凭据/ACL/远程拷贝等
 *  安全敏感变更。这些动作不在禁止清单（业务上合法），但经提示注入的 LLM 输出静默落到设备上
 *  等于开了后门——auto 直执行前必须转人工确认。仅 AI 路径使用，不影响配置变更下发的清单语义。 */
const AI_CONFIRM_RES = [
  { re: /^(local-user|username|user|useradd|adduser|passwd)\b/i, why: '创建/修改设备账号' },
  { re: /^(aaa)\b/i, why: '修改 AAA 认证' },
  { re: /\b(password|passphrase|community)\b/i, why: '口令/团体字类变更' },
  { re: /^(snmp-agent|snmp-server)\b/i, why: '修改 SNMP 配置' },
  { re: /^(copy|put|get)\b.*\b(tftp|ftp|scp|sftp)\b/i, why: '与远程文件服务器互拷（配置外传风险）' },
  { re: /^(ip\s+acl|acl\s+number|firewall)\b/i, why: 'ACL/防火墙规则变更' },
  { re: /^(ssh|telnet)\s+[^\s]+@/i, why: '从设备外连其它主机' }
];
/** 命中 AI 确认类返回原因文本，未命中返回 null */
function aiConfirmHit(line) {
  for (const s of deploySegments(line)) {
    for (const x of AI_CONFIRM_RES) { if (x.re.test(s)) return x.why; }
  }
  return null;
}

/** 文件名/目录名安全化（与 monitor.js 同款）：白名单外字符替换 + 剔除穿越成分与首尾点号 */
function sanitizeLogName(s) {
  let out = String(s == null ? '' : s);
  out = out.replace(/[\\/:*?"<>|\u0000-\u001f\u007f]/g, '_').trim();
  out = out.replace(/\.\./g, '_').replace(/^\.+/, '').replace(/[. ]+$/, '');
  if (!out) out = 'unknown';
  // Windows 保留设备名（CON/NUL/COM1…）：判定看首个圆点前的词干（con.a.b 同样保留），
  // 写入会静默失败，前缀下划线规避（与 monitor.js/backup-store 口径一致）
  if (/^(con|prn|aux|nul|clock\$|com[1-9]|lpt[1-9])(?:\.|$)/i.test(out)) out = '_' + out;
  if (out.length > 60) out = out.slice(0, 60);
  return out;
}
const p2 = (n) => String(n).padStart(2, '0');
/** 指纹待确认队列的键：host[:port]（与 monitor.js fpKeyOf 权威信任库、渲染层 fpKeyOf 同口径：
 *  默认 22 端口省略后缀，非 22 端口带 :port 后缀）。SSH 主机密钥本就按「主机 + 端口」隔离——
 *  同一 host 经不同端口可能是两台完全不同的设备，只按 host 排队/放行会把 A 端口的确认
 *  误放行 B 端口的握手（用户核对的是 A 的指纹，B 的握手却被放行）。 */
function fpQueueKeyOf(host, port) {
  const h = String(host == null ? '' : host).trim();
  const p = parseInt(port, 10);
  return (p && p !== 22) ? h + ':' + p : h;
}
function logStamp(d) {
  d = d || new Date();
  return d.getFullYear() + p2(d.getMonth() + 1) + p2(d.getDate()) + '_' + p2(d.getHours()) + p2(d.getMinutes()) + p2(d.getSeconds());
}
function logDateDir(d) {
  d = d || new Date();
  return d.getFullYear() + '-' + p2(d.getMonth() + 1) + '-' + p2(d.getDate());
}

/* ---------- SFTP 辅助 ---------- */
/** 远程路径白名单校验：非空、无 NUL、限长 4096（SFTP 服务端自带权限体系，本地只挡明显异常）。
 *  空串按当前目录（'.'）处理由调用方决定；返回规范化后的字符串或空串（表示无效）。 */
function cleanSftpRemotePath(p, allowEmpty) {
  let s = String(p == null ? '' : p);
  if (!s.trim() && allowEmpty) s = '.';
  if (!s || s.length > 4096 || s.indexOf('\0') >= 0) return '';
  return s;
}
/** 远程 POSIX 路径拼接（浏览面板导航 / 上传目标文件名用）：
 *  SFTP 服务端几乎都为 POSIX 路径语义（Windows OpenSSH 同样接受 /），统一按 / 拼接。 */
function sftpRemoteJoin(dir, name) {
  dir = String(dir == null ? '.' : dir).trim() || '.';
  name = String(name == null ? '' : name).trim().replace(/[\r\n\0]/g, '');
  if (!name || name === '.' || name === '..' || name.indexOf('/') >= 0) return '';
  if (dir === '.' || dir === '' || dir === '~') return name;
  return (dir.endsWith('/') ? dir : dir + '/') + name;
}
/** 字节数人性化（1 位小数 KB/MB/GB；B 原样） */
function fmtSftpSize(n) {
  if (!Number.isFinite(Number(n)) || n < 0) return '';
  if (n < 1024) return n + ' B';
  const units = ['KB', 'MB', 'GB', 'TB'];
  let v = n;
  for (const u of units) { v /= 1024; if (v < 1024 || u === 'TB') return v.toFixed(v >= 100 ? 0 : 1) + ' ' + u; }
  return '';
}

/* ---------- 终端输出解码（编码可选：utf8 / gbk） ---------- */
/** 流式解码器：缓存跨包的多字节半字符。utf8 用 StringDecoder（零依赖）；
 *  gbk 用 TextDecoder（Node/Electron 均为全量 ICU，small-icu 环境不支持 gbk 时回落 utf8）。
 *  仅输出方向解码：输入（键入）方向统一 UTF-8 写入，老设备中文输入请用 ASCII 命令名。 */
function makeDecoder(encoding) {
  if (encoding === 'gbk') {
    try {
      const dec = new TextDecoder('gbk');
      return {
        encoding: 'gbk',
        write: (buf) => dec.decode(buf, { stream: true }),
        end: () => { try { return dec.decode(); } catch (e) { return ''; } }
      };
    } catch (e) { /* small-icu 构建：无 gbk 支持回落 utf8 */ }
  }
  const dec = new StringDecoder('utf8');
  return { encoding: 'utf8', write: (buf) => dec.write(buf), end: () => dec.end() };
}

class ShellManager extends EventEmitter {
  /** @param {object} [opts] opts.logDir：会话审计日志根目录（通常为 userData/monitor-logs，
   *  按天归档为 <logDir>/WebShell-<主机>/<日期>/<主机>_<端口>_<时间>.log，与监控日志共用浏览/搜索） */
  constructor(opts) {
    super();
    // 每个在飞的一次性会话（runOneShot/runDeploy/监控独立备份）都在 manager 上挂 3 个临时监听器，
    // 批量巡检/链路监测并发 ≥9 时会超 EventEmitter 默认 10 上限刷告警——抬高阈值（监听器均有 finish 清理，无泄漏）
    this.setMaxListeners(100);
    opts = opts || {};
    this.sessions = new Map();
    this._seq = 0;
    this._params = new Map(); // sid -> 建连参数副本（断线重连用；仅内存，不落盘）
    this._pendingVerify = new Map(); // host[:port] -> [{verify, ...}]（SSH 首次连接待确认指纹；键口径
    // 见模块级 fpQueueKeyOf：同一主机不同端口各自排队，互不代放行）
    this.logDir = (typeof opts.logDir === 'string' && opts.logDir.trim()) ? opts.logDir.trim() : '';
    // 审计日志保留清理：构造时一次 + 每日一次（unref，不阻塞退出）。只删超期日期目录，
    // 活跃会话的写流始终落在当天目录（滚动也按当天），不会命中 cutoff
    if (opts.deferHousekeeping) setImmediate(() => { try { this._cleanupOldLogs(); } catch (e) { /* ignore */ } });
    else this._cleanupOldLogs();
    this._logKeepTimer = setInterval(() => { try { this._cleanupOldLogs(); } catch (e) { /* ignore */ } }, 24 * 3600 * 1000);
    if (this._logKeepTimer.unref) this._logKeepTimer.unref();
  }

  /** WebShell 审计日志跨天保留清理：删除 WebShell-<主机>/<YYYY-MM-DD> 中超过保留期的日期目录，
   *  空主机目录回收。lstat 拒符号链接；近 1 小时有写入的不清（设备/本机时钟错误场景）。 */
  _cleanupOldLogs() {
    if (!this.logDir) return;
    try {
      const cutoff = Date.now() - WEBLOG_KEEP_DAYS * 86400000;
      for (const host of fs.readdirSync(this.logDir)) {
        if (!/^WebShell-/.test(host)) continue; // 只动自己的审计日志目录
        const hd = path.join(this.logDir, host);
        let st;
        try { st = fs.lstatSync(hd); } catch (e) { continue; }
        if (!st.isDirectory() || st.isSymbolicLink()) continue;
        for (const d of fs.readdirSync(hd)) {
          if (!/^\d{4}-\d{2}-\d{2}$/.test(d)) continue;
          const dd = path.join(hd, d);
          let dst;
          try { dst = fs.lstatSync(dd); } catch (e) { continue; }
          if (dst.isSymbolicLink()) continue;
          if (dst.mtimeMs > Date.now() - 3600000) continue; // 近 1 小时有写入不清
          const t = new Date(+d.slice(0, 4), +d.slice(5, 7) - 1, +d.slice(8, 10)).getTime();
          if (!(Number.isFinite(t) && t < cutoff)) continue;
          try { fs.rmSync(dd, { recursive: true, force: true }); } catch (e) { /* 句柄占用等：跳过 */ }
        }
        try { fs.rmdirSync(hd); } catch (e) { /* 非空：保留 */ }
      }
    } catch (e) { /* 目录不存在等：忽略 */ }
  }

  /** 建立会话。opts: {protocol:'ssh'|'telnet', host, port, username, password, cols, rows}
   *  返回 {ok:true, id} 或 {ok:false, error}；连接过程异步，结果通过 status/end 事件上报。 */
  connect(opts) {
    opts = opts || {};
    const protocol = String(opts.protocol || 'ssh').toLowerCase();
    // host/username 会进审计日志头：剔除控制字符，防内嵌换行在日志中注入伪造的「会话开始/命令」行
    const cleanLog = (s) => String(s == null ? '' : s).replace(/[\u0000-\u001f\u007f]/g, '');
    const host = cleanLog(opts.host).trim();
    if (!host) return { ok: false, error: '未填写主机地址' };
    // 交互式会话数上限：群发全选数百设备 / 被注入的渲染层可无上限新建连接与 socket；
    // 后台监控/采集（owner='monitor'）不占该名额（它们有任务表与并发上限自管）
    if (opts.owner !== 'monitor') {
      let uiN = 0;
      for (const s of this.sessions.values()) { if (s && s.owner !== 'monitor' && !s.ended) uiN++; }
      if (uiN >= MAX_UI_SESSIONS) return { ok: false, error: '打开的会话过多（' + MAX_UI_SESSIONS + ' 个），请先关闭部分标签' };
    }
    let port = parseInt(opts.port, 10);
    if (!(port >= 1)) port = protocol === 'telnet' ? 23 : 22;
    if (!(port <= 65535)) port = protocol === 'telnet' ? 23 : 22; // 端口钳制，防异常大端口
    let tout = opts.timeout != null ? parseInt(opts.timeout, 10) : undefined;
    if (!(tout > 0)) tout = undefined; // NaN/0/负数回落默认：负数会让 setTimeout 同步抛错并留下尚未挂监听的 socket
    // SSH 跳板机（可选）：先连跳板，forwardOut 开直达目标端口通道后在其上完成目标 SSH 握手
    let jump = null;
    if (opts.jump && typeof opts.jump === 'object' && String(opts.jump.host || '').trim()) {
      let jPort = parseInt(opts.jump.port, 10);
      if (!(jPort > 0)) jPort = 22;
      if (!(jPort <= 65535)) jPort = 22;
      jump = {
        host: cleanLog(opts.jump.host).trim(),
        port: jPort,
        username: cleanLog(opts.jump.username).trim() || 'admin',
        password: String(opts.jump.password || '').slice(0, 1024),
        privateKey: typeof opts.jump.privateKey === 'string' ? opts.jump.privateKey.trim() : '',
        keyPassphrase: typeof opts.jump.keyPassphrase === 'string' ? opts.jump.keyPassphrase.slice(0, 1024) : '',
        // 跳板预钉扎指纹透传：渲染层连接对话框传入已信任的跳板指纹时，跳板握手严格比对
        //（_ssh 的 makeVerifier 消费 o.jump.expectFp；此前漏拷导致该值恒空、严格比对永不生效）
        expectFp: String(opts.jump.expectFp || '').trim().slice(0, 256)
      };
    }
    const base = {
      host, port, protocol,
      // 会话归属：'ui'（Web Shell 窗口，断开后可用 reconnect 复用 sid）或 'monitor'（监控/备份，
      // 断开后总是全新 connect 重建）。closeAll('monitor') 借此只关 UI 会话，不误杀后台监控连接
      owner: opts.owner === 'monitor' ? 'monitor' : 'ui',
      username: cleanLog(opts.username).trim().slice(0, 128) || 'admin',
      // 凭据长度钳制（与 monitor._validate 同口径）：摘要有上限，避免超长字符串常驻内存/审计日志
      password: String(opts.password || '').slice(0, 1024),
      cols: Math.max(parseInt(opts.cols, 10) || 80, 10),
      rows: Math.max(parseInt(opts.rows, 10) || 24, 5),
      timeout: tout,
      expectFp: String(opts.expectFp || '').trim(),
      // Telnet 明文登录自动应答（仅 _telnet 消费；后台监控场景无人工介入，必须自动过登录提示）
      autoLogin: !!opts.autoLogin,
      // 无人值守标记（监控/一次性采集/下发置 true；交互式 Web Shell 不置）：
      // 用于「设备要求先修改初始口令」这类**必须由人决定**的交互提示——无人值守时中止并如实报原因，
      // 交互式则把提示原样留给用户处理（见 _telnet 的 loginFeed）
      unattended: !!opts.unattended,
      jump,
      // SSH 公钥认证（可选）：私钥内容 + 私钥口令；缺省仍走密码/keyboard-interactive
      privateKey: typeof opts.privateKey === 'string' ? opts.privateKey.trim().slice(0, 65536) : '',
      keyPassphrase: typeof opts.keyPassphrase === 'string' ? opts.keyPassphrase.slice(0, 1024) : '',
      // 输出编码（utf8 | gbk）：老设备/中文环境常为 GBK，其余回落 utf8
      encoding: opts.encoding === 'gbk' ? 'gbk' : 'utf8'
    };
    let session;
    try {
      if (protocol === 'ssh') session = this._ssh(base);
      else if (protocol === 'telnet') session = this._telnet(base);
      else return { ok: false, error: '不支持的协议：' + protocol };
    } catch (err) {
      // 私钥解析失败等初始化异常转为常规失败，避免监控侧任务已登记却同步抛出成僵尸
      return { ok: false, error: '连接初始化失败：' + ((err && err.message) || err) };
    }

    const id = 's' + (++this._seq);
    this._params.set(id, base); // 保存建连参数：会话断开后原地重建（reconnect）用
    this._attach(id, base, session);
    return { ok: true, id };
  }

  /** 把会话 emitter 接入事件转发（output/status/end → 按 id 对外 emit），并注册到 sessions 表。
   *  connect 与 reconnect 共用：保证两路以同一 sid 对外发事件。 */
  _attach(id, base, session) {
    const slog = this.logDir ? this._openSessionLog(base) : null; // 会话审计日志（可选）
    session.on('output', (d) => {
      this._logSessionChunk(slog, d);
      this.emit('output', id, d);
    });
    session.on('status', (info) => this.emit('status', id, info));
    session.on('end', (reason) => {
      this._closeSessionLog(slog, reason);
      this.sessions.delete(id);
      // 监控侧断开后总是以全新 connect() 重建（不复用 sid），参数副本随会话结束即清，
      // 防 7×24 重连循环下凭据副本在 _params 无界累积；UI 会话保留参数供「重新连接」
      if (base.owner === 'monitor') this._params.delete(id);
      this.emit('end', id, reason);
    });
    this.sessions.set(id, session);
  }

  /** 会话断开后用保存的建连参数原地重建（复用同一 sid）。返回 {ok:true, id} 或 {ok:false, error}。
   *  仅供 Web Shell 窗口「重新连接」使用；SSH TOFU/认证与首次建连走同一会话逻辑。 */
  reconnect(id) {
    const base = typeof id === 'string' ? this._params.get(id) : null;
    if (!base) return { ok: false, error: '会话参数不存在，无法重连' };
    // 旧会话尚未 end（如还卡在指纹确认/连接超时窗口）时禁止原地重建：
    // 同 sid 双会话会让旧会话的收尾逻辑误删新会话并向前端误报结束
    if (this.sessions.has(id)) return { ok: false, error: '会话仍在进行中，请稍候再试' };
    let session;
    try {
      session = base.protocol === 'ssh' ? this._ssh(base) : this._telnet(base);
    } catch (err) {
      return { ok: false, error: '重连初始化失败：' + ((err && err.message) || err) };
    }
    this._attach(id, base, session); // 同 sid 重建：前端终端闭包/监听全部复用，无需重新挂接
    return { ok: true, id };
  }

  /* ---------- 会话审计日志（<logDir>/WebShell-<主机>/<日期>/<主机>_<端口>_<时间>.log） ---------- */
  /** 创建审计日志写流。必须同步挂 error 监听：WriteStream 的失败（磁盘满/文件被锁）
   *  走异步 error 事件，无监听器时 EventEmitter 直接抛出并崩掉整个主进程。 */
  _makeLogStream(rec, dateDir, fname) {
    const stream = fs.createWriteStream(path.join(dateDir, fname), { flags: 'a' });
    stream.on('error', () => {
      try { stream.destroy(); } catch (e) { /* ignore */ }
      if (rec.stream === stream) rec.stream = null; // 静默降级：后续日志跳过，不影响会话本身
    });
    return stream;
  }
  _openSessionLog(base) {
    try {
      const hostSan = sanitizeLogName(base.host);
      const dateDir = path.join(this.logDir, 'WebShell-' + hostSan, logDateDir());
      fs.mkdirSync(dateDir, { recursive: true });
      let fname = hostSan + '_' + base.port + '_' + logStamp() + '.log';
      let seq = 0;
      while (fs.existsSync(path.join(dateDir, fname))) { seq++; fname = hostSan + '_' + base.port + '_' + logStamp() + '_' + seq + '.log'; }
      const rec = { stream: null, hostSan, port: base.port, bytes: 0, seq: 0,
        // 凭据掩码：恶意服务端可在认证后回显密码，原样留痕会把凭据写进日志文件——写前打码
        masks: [base.password, base.keyPassphrase, base.jump && base.jump.password, base.jump && base.jump.keyPassphrase]
          .filter(s => typeof s === 'string' && s.length > 0) };
      rec.stream = this._makeLogStream(rec, dateDir, fname);
      rec.stream.write('[' + logStamp() + '] ===== 会话开始 ' + String(base.protocol).toUpperCase() + ' ' + base.host + ':' + base.port + ' 用户名: ' + base.username + ' =====\r\n');
      return rec;
    } catch (e) { return null; } // 日志失败不影响会话
  }
  _logSessionChunk(rec, data) {
    if (!rec || !rec.stream) return;
    try {
      // 单文件超限：结束当前文件，滚动带序号的新文件（文件名仍兼容日志浏览器白名单）
      if (rec.stream.bytesWritten > SHELL_LOG_MAX_BYTES) {
        rec.seq++;
        const dirName = 'WebShell-' + rec.hostSan; // hostSan 已过 sanitizeLogName 白名单
        const dateDir = this.logDir + path.sep + dirName + path.sep + logDateDir();
        // 边界终判：纵深兜底滚动目录仍在审计日志库内
        if (!dateDir.startsWith(path.resolve(this.logDir) + path.sep)) return;
        fs.mkdirSync(dateDir, { recursive: true });
        const fname = rec.hostSan + '_' + rec.port + '_' + logStamp() + '_' + rec.seq + '.log';
        rec.stream.end();
        rec.stream = this._makeLogStream(rec, dateDir, fname);
      }
      let out = stripAnsiOsc(data);
      if (typeof out === 'string') {
        // 短口令（<4 字符）不做精确串替换：会毁掉 hostname/MAC/普通单词（实验环境 a/a 已实测）
        out = maskExactSecrets(out, rec.masks);
        // 关键字打码（与 DeployStore 同源口径）：精确串匹配只覆盖连接口令本身，
        // `enable <密码>`、`snmp-agent community XyZ` 这类**配置行内**的凭据仍会随回显落盘——
        // 审计日志保留 90 天且可能随备份/同步盘外流，必须与「凭据绝不进审计文件」口径一致
        out = out.split('\n').map((l) => maskSecretLine(l).text).join('\n');
      }
      rec.stream.write(typeof out === 'string' ? out : Buffer.from(out)); // 原样留痕（设备回显即含用户命令）
    } catch (e) { try { rec.stream = null; } catch (e2) { /* ignore */ } }
  }
  _closeSessionLog(rec, reason) {
    if (!rec || !rec.stream) return;
    try { rec.stream.end('[' + logStamp() + '] ===== 会话结束' + (reason ? '：' + String(reason).slice(0, 200) : '') + ' =====\r\n'); } catch (e) { /* ignore */ }
    rec.stream = null;
  }

  write(id, data) {
    const s = this.sessions.get(id);
    if (s) s.write(data);
  }
  /** 会话归属（'ui' | 'monitor'）：IPC 侧据此只允许操作 Web Shell 窗口自己的 UI 会话，
   *  防 Shell 窗渲染层向后台监控/独立采集会话注入命令或掐断连接（越过 readOnly 语义）。 */
  ownerOf(id) {
    const base = this._params.get(id);
    return base ? (base.owner === 'monitor' ? 'monitor' : 'ui') : null;
  }
  /** 当前全部在册会话的凭据明文集合：供主进程侧的录像等通道打码使用（与审计日志 masks 同口径）。
   *  会话关闭即参数清掉，集合随之收敛——只覆盖「本进程自己发起的连接」的凭据，属尽力而为防护。 */
  activeSecretMasks() {
    const out = [];
    for (const base of this._params.values()) {
      if (!base) continue;
      for (const s of [base.password, base.keyPassphrase,
        base.jump && base.jump.password, base.jump && base.jump.keyPassphrase]) {
        if (typeof s === 'string' && s.length > 0 && out.indexOf(s) < 0) out.push(s);
      }
    }
    return out;
  }
  resize(id, cols, rows) {
    const s = this.sessions.get(id);
    if (!s) return;
    // 上限钳制 65535：防止 16 位编码回绕出无意义尺寸
    s.resize(Math.min(Math.max(parseInt(cols, 10) || 80, 10), 65535),
             Math.min(Math.max(parseInt(rows, 10) || 24, 5), 65535));
  }
  close(id) {
    const s = this.sessions.get(id);
    if (s) { s._close(); this.sessions.delete(id); }
    this._params.delete(id); // 用户显式关闭标签：参数随之清掉，内存不留凭据副本
  }
  /** 关闭会话。exceptOwner 提供时跳过该归属的会话（如 Web Shell 窗口关闭时
   *  closeAll('monitor') 只收 UI 会话，后台监控连接不受牵连）。 */
  closeAll(exceptOwner) {
    for (const id of [...this.sessions.keys()]) {
      if (exceptOwner) {
        const base = this._params.get(id);
        if (base && base.owner === exceptOwner) continue;
      }
      this.close(id);
    }
    // 已断开的 UI 会话不在 sessions 里（end 即移除），close 走不到——但其建连参数（含明文
    // 密码）仍在 _params 滞留供「重新连接」；窗口关闭后前端已不可能再触发重连，一并清掉，
    // 否则用户反复开关窗口会累积不可达的凭据副本（与 close() 的「内存不留凭据」语义对齐）
    if (exceptOwner) {
      for (const id of [...this._params.keys()]) {
        const base = this._params.get(id);
        if (base && base.owner === exceptOwner) continue;
        this._params.delete(id);
      }
    }
  }

  /** 注入指纹信任裁决（由 electron-main 接到 MonitorManager.verifyFingerprint）。
   *  无人值守采集没有渲染层介入，必须由主进程的权威信任库裁决「已钉扎且变化 ⇒ 拒」。
   *  未注入时（纯 Node 单测/独立使用）保持 TOFU 放行语义。 */
  setTrustGate(fn) {
    this._trustGate = typeof fn === 'function' ? fn : null;
  }

  /** SSH 首次连接指纹确认：用户信任后放行待确认握手（TOFU）。队列按 host:port 粒度（键口径见
   *  fpQueueKeyOf）：port 提供（渲染层指纹确认框带 info.port、runOneShot/runDeploy 的自动信任）
   *  时只裁决该 host:port 的排队握手，同主机其它端口的记录保持排队等各自的确认；
   *  port 未提供时保持旧版行为——裁决该主机**全部端口**的排队记录（过渡期兼容：老调用方
   *  electron-main.js 的 shell:trust 尚未透传 port 时的语义回落）。
   *  onlyOwner 提供时仅放行/拒绝该归属的握手，其余保持排队：后台（monitor/一次性采集）
   *  的自动信任不得绕过 UI 会话正在等待的人工确认（用户还没点「信任」连接已建立、
   *  点「取消」已无效果），反向的用户拒绝也不误杀后台采集 */
  trustFingerprint(host, trust, onlyOwner, port) {
    const h = String(host == null ? '' : host).trim();
    if (!h) return false;
    const pn = parseInt(port, 10);
    // 命中的队列键集合：带端口 → 单键；不带端口 → 主机名精确匹配 + host:port 后缀形态一并命中
    const keys = [];
    if (pn >= 1 && pn <= 65535) {
      keys.push(fpQueueKeyOf(h, pn));
    } else {
      for (const k of this._pendingVerify.keys()) {
        if (k === h || k.indexOf(h + ':') === 0) keys.push(k);
      }
    }
    let hitAny = false;
    for (const k of keys) {
      const arr = this._pendingVerify.get(k);
      if (!arr || !arr.length) continue;
      if (onlyOwner) {
        let hit = false;
        const rest = arr.filter((rec) => {
          if (rec && rec.owner === onlyOwner) { hit = true; try { rec.verify(!!trust); } catch (e) { /* ignore */ } return false; }
          return true;
        });
        if (rest.length) this._pendingVerify.set(k, rest);
        else this._pendingVerify.delete(k);
        hitAny = hitAny || hit;
        continue;
      }
      this._pendingVerify.delete(k);
      for (const rec of arr) {
        try { rec.verify(!!trust); } catch (e) { /* ignore */ }
        // 用户显式信任 → 写入主进程权威信任库：下次交互式连接经只读 peek 静默放行（不再重复弹窗）
        if (trust && rec && rec.fp && typeof this._trustGate === 'function') {
          try { this._trustGate(h, rec.port, rec.fp); } catch (e) { /* ignore */ }
        }
      }
      hitAny = true;
    }
    return hitAny;
  }

  /* ---------- 一次性命令执行（采集邻居表 / MAC·ARP 定位等无人值守单次采集） ---------- */
  /** 独立建立会话（SSH/Telnet），等命令行就绪后逐条下发命令并按命令分窗收集输出，完成后关闭会话。
   *  复用监控独立备份的成熟状态机（就绪判据/输出组包/凭据打码），另加：
   *  - 「---- More ----」分页提示自动补空格翻页（未关分页的设备输出不被截断）；
   *  - 首次连接指纹自动信任（TOFU，与监控同语义），事件携带指纹供渲染层记录；
   *  opts: {protocol, host, port, username, password, privateKey, keyPassphrase, jump, encoding,
   *         commands:[cmd,...], waitMs(命令输出最短等待,默认1200), cmdTimeoutMs(单命令上限,默认10000),
   *         expectFp(已知指纹则严格比对), readyTimeoutMs}
   *  返回 Promise<{ok, outputs:[{cmd,text}], fingerprint:{host,fp}|null, error, errors:[]}> */
  runOneShot(opts) {
    return new Promise((resolve) => {
      opts = opts || {};
      const cleanLog = (s) => String(s == null ? '' : s).replace(/[\u0000-\u001f\u007f]/g, '');
      const protocol = String(opts.protocol || 'ssh').toLowerCase() === 'telnet' ? 'telnet' : 'ssh';
      const host = cleanLog(opts.host).trim();
      if (!host) { resolve({ ok: false, outputs: [], fingerprint: null, error: '未填写主机地址', errors: [] }); return; }
      let port = parseInt(opts.port, 10);
      if (!(port >= 1 && port <= 65535)) port = protocol === 'telnet' ? 23 : 22;
      // 命令白名单校验：含控制字符（防换行注入拆分/伪造命令）或超长的整批拒绝，空白行跳过。
      // 另按 runDeploy 同源口径做主进程危险命令复核（forbiddenHit）：oneshot 面板可只给 credId
      // （主进程自动补齐凭据），渲染层的「只读白名单」被 XSS 即失效——破坏性命令必须在主进程侧拦截
      const commands = [];
      let cmdInvalid = false;
      for (const c of (Array.isArray(opts.commands) ? opts.commands : [])) {
        const raw = String(c == null ? '' : c);
        if (/[\u0000-\u001f\u007f]/.test(raw) || raw.length > 256) { cmdInvalid = true; break; }
        const t = raw.trim();
        if (!t) continue;
        const fh = forbiddenHit(t);
        if (fh) { resolve({ ok: false, outputs: [], fingerprint: null, error: '命令命中禁止清单，已拒绝执行：' + t.slice(0, 80) + '（命中片段 ' + fh + '）', errors: [] }); return; }
        // 告警类/自断管理通道类：与 runDeploy 同口径要求显式确认（渲染层只读白名单失效时，
        // oneshot 仍不能无确认地下发 shutdown / undo ssh 这类命令）
        const wh = warnHit(t);
        if (wh && !opts.ackWarn) { resolve({ ok: false, outputs: [], fingerprint: null, error: '命令属告警类，需显式确认（ackWarn）后执行：' + t.slice(0, 80) + '（' + wh + '）', errors: [] }); return; }
        const lk = selfLockHit(t);
        if (lk && !opts.ackSelfLock) { resolve({ ok: false, outputs: [], fingerprint: null, error: '命令可能自断管理通道，需显式确认（ackSelfLock）后执行：' + t.slice(0, 80) + '（' + lk + '）', errors: [] }); return; }
        if (commands.length >= 16) break;
        commands.push(t);
      }
      if (cmdInvalid) { resolve({ ok: false, outputs: [], fingerprint: null, error: '命令包含控制字符或超过 256 字符，已拒绝执行', errors: [] }); return; }
      if (!commands.length) { resolve({ ok: false, outputs: [], fingerprint: null, error: '未提供要执行的命令', errors: [] }); return; }
      // 前置命令（凭据档案携带，如思科用户模式需先 enable、FRR 直连 vty 需先 enable 才能读配置）：
      // 单条、同样禁控制字符（防换行注入拆分/伪造命令），并同过禁止清单（与 runDeploy 的前置命令闸门同口径）
      const preCmd = String(opts.preCmd == null ? '' : opts.preCmd).trim();
      if (preCmd && (/[\u0000-\u001f\u007f]/.test(preCmd) || preCmd.length > 256)) {
        resolve({ ok: false, outputs: [], fingerprint: null, error: '前置命令包含控制字符或超过 256 字符，已拒绝执行', errors: [] }); return;
      }
      if (preCmd) {
        const ph = forbiddenHit(preCmd);
        if (ph) { resolve({ ok: false, outputs: [], fingerprint: null, error: '前置命令命中禁止清单，已拒绝执行：' + preCmd.slice(0, 80) + '（命中片段 ' + ph + '）', errors: [] }); return; }
        const pwh = warnHit(preCmd);
        if (pwh && !opts.ackWarn) { resolve({ ok: false, outputs: [], fingerprint: null, error: '前置命令属告警类，需显式确认（ackWarn）后执行：' + preCmd.slice(0, 80) + '（' + pwh + '）', errors: [] }); return; }
        const plk = selfLockHit(preCmd);
        if (plk && !opts.ackSelfLock) { resolve({ ok: false, outputs: [], fingerprint: null, error: '前置命令可能自断管理通道，需显式确认（ackSelfLock）后执行：' + preCmd.slice(0, 80) + '（' + plk + '）', errors: [] }); return; }
      }
      const clamp = (v, lo, hi, d) => { const n = parseInt(v, 10); return (n >= lo && n <= hi) ? n : d; };
      const waitMs = clamp(opts.waitMs, 200, 20000, 1200);
      const cmdTimeoutMs = clamp(opts.cmdTimeoutMs, 1000, 60000, 10000);
      const readyTimeoutMs = clamp(opts.readyTimeoutMs, 3000, 60000, 15000);
      const overallMs = readyTimeoutMs + commands.length * (cmdTimeoutMs + waitMs) + (preCmd ? cmdTimeoutMs + waitMs : 0) + 15000;

      const r = this.connect({
        protocol, host, port,
        username: cleanLog(opts.username).trim().slice(0, 128) || 'admin',
        password: String(opts.password || ''),
        privateKey: typeof opts.privateKey === 'string' ? opts.privateKey.trim().slice(0, 65536) : '',
        keyPassphrase: typeof opts.keyPassphrase === 'string' ? opts.keyPassphrase.slice(0, 1024) : '',
        jump: opts.jump && typeof opts.jump === 'object' ? opts.jump : null,
        cols: 200, rows: 50, // 宽终端：减少设备输出折行（表格解析更稳）
        autoLogin: protocol === 'telnet',
        unattended: true,   // 无人值守：要求人工决定的交互提示（如强制改初始口令）一律中止并如实报原因
        encoding: opts.encoding === 'gbk' ? 'gbk' : 'utf8',
        expectFp: String(opts.expectFp || '').trim(),
        owner: 'monitor' // 后台采集语义：Web Shell 窗口关闭的 closeAll('monitor') 不误杀；结束后参数副本自动清理
      });
      if (!r.ok) { resolve({ ok: false, outputs: [], fingerprint: null, error: r.error || '连接失败', errors: [] }); return; }
      const sid = r.id;
      // 凭据打码（与审计日志 _logSessionChunk 同口径）：Telnet 未关回显/恶意服务端故意回显时，
      // 捕获输出不得把明文口令带回渲染层或写进采集留痕——比会话日志宽松的等价威胁，此处补齐
      const pwMasks = [String(opts.password || ''),
        typeof opts.keyPassphrase === 'string' ? opts.keyPassphrase : '',
        opts.jump && typeof opts.jump.password === 'string' ? opts.jump.password : '',
        opts.jump && typeof opts.jump.keyPassphrase === 'string' ? opts.jump.keyPassphrase : '']
        .filter(s => typeof s === 'string' && s.length > 0); // 非空即打码：1~2 字符口令同样不该明文回显/落盘
      const sleep = (ms) => new Promise(x => setTimeout(x, ms));
      const eol = protocol === 'telnet' ? '\r\n' : '\n';
      // 就绪/提示符判据（与 monitor.js PROMPT_RE 同形态，不锚定行尾：首包提示符常与协商残渣粘连）
      const PROMPT_RE = /^[A-Za-z0-9_.\-\[\]()/:<> +]{0,80}[>#\]]/;
      const MORE_RE = /--+\s*more\s*--+\s*$/i;

      let settled = false;
      let curCap = null;          // 当前命令捕获窗 {lines:[], chars:0}
      let lineBuf = '';
      let promptSeen = false;     // 连接以来是否出现过命令提示符（就绪判据）
      let connectedOnce = false;
      let lastMoreAt = 0;
      const fpOut = { v: null };  // 首连指纹（TOFU 自动信任后回传渲染层记录）
      const errors = [];

      const finish = (ok, error) => {
        if (settled) return;
        settled = true;
        clearTimeout(overallTimer);
        this.removeListener('output', onOutput);
        this.removeListener('status', onStatus);
        this.removeListener('end', onEnd);
        try { this.close(sid); } catch (e) { /* ignore */ }
        resolve({ ok: !!ok, outputs, fingerprint: fpOut.v, error: error || null, errors });
      };
      const overallTimer = setTimeout(() => {
        // 超时收尾：已收集的输出照常返回（ok=false 标注），供界面展示部分结果
        finish(false, '采集超时（部分输出已保留）');
      }, overallMs);

      /** 分页提示自动翻页：输出尾部（含未换行的半行）命中 More 即补发一个空格。节流 150ms。 */
      const maybeMore = () => {
        const now = Date.now();
        if (now - lastMoreAt < 150) return;
        const tail = (lineBuf || '').trimEnd();
        if (MORE_RE.test(tail)) { lastMoreAt = now; try { this.write(sid, ' '); } catch (e) { /* ignore */ } }
      };
      const onOutput = (sid2, data) => {
        if (sid2 !== sid) return;
        let text = stripAnsiOsc(data).replace(/\u001b\[[0-9;?]*[ -/]*[@-~]/g, '').replace(/\u001b[()][0-9A-B]/g, '');
        text = text.replace(/\r\n/g, '\n').replace(/\r/g, '\n');
        lineBuf += text;
        const parts = lineBuf.split('\n');
        lineBuf = parts.pop(); // 半行留缓冲（More 提示/提示符常不带换行）
        for (const ln of parts) {
          let t = ln.replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g, '');
          if (!t) continue;
          if (!promptSeen && PROMPT_RE.test(t.trim())) promptSeen = true;
          t = maskExactSecrets(t, pwMasks);
          if (curCap) {
            if (curCap.chars + t.length + 1 <= 1024 * 1024) { curCap.lines.push(t); curCap.chars += t.length + 1; }
            else curCap.truncated = true; // 超上限：如实标记，调用方（巡检/采集）能看出输出不完整
          }
        }
        maybeMore();
      };
      const onStatus = (sid2, info) => {
        if (sid2 !== sid || !info) return;
        if (info.state === 'connected') {
          connectedOnce = true;
        } else if (info.state === 'fingerprint') {
          // 无人值守采集的指纹语义与监控一致：首次连接自动信任（TOFU）、**变化即拒**。
          // 变化判定必须问主进程的权威信任库（MonitorManager，经 setTrustGate 注入）——此前这里
          // 无条件放行，于是「已钉扎主机的指纹变化」被静默接受，采集到的指纹还会被渲染层反写成
          // 长期钉扎值，此后真实设备反而被拒（钉扎语义被一次采集反转）
          // port 必须随回执带出：渲染层指纹记忆键按 host:port 拆分（非 22 端口）
          const fh = String((info && info.host) || host);
          const fpv = String(info.fp || '');
          fpOut.v = { host: fh, port: info.port, fp: fpv };
          let verdict = null;
          if (typeof this._trustGate === 'function') {
            try { verdict = this._trustGate(fh, info.port, fpv); } catch (e) { verdict = null; }
          }
          if (verdict && verdict.ok === false) {
            // 顺序要紧：先 finish 把**明确的中文原因**定为本次结果，再以「不信任」释放挂起的握手。
            // 反过来的话，verify(false) 会同步触发 ssh2 的 error 事件，把结果写成它自己的
            // "Host denied (verification failed)"，用户看不到「可能为中间人攻击」这一关键提示
            finish(false, verdict.error || '主机指纹变化，已拒绝连接');
            try { this.trustFingerprint(fh, false, 'monitor', info.port); } catch (e) { /* ignore */ }
            return;
          }
          try { this.trustFingerprint(fh, true, 'monitor', info.port); } catch (e) { /* ignore */ }
        } else if (info.state === 'error') {
          if (!connectedOnce) { finish(false, info.text || '连接失败'); return; }
          errors.push(String(info.text || '会话错误'));
        }
      };
      const onEnd = (sid2, reason) => {
        if (sid2 !== sid) return;
        finish(false, '连接已断开：' + String(reason || '').slice(0, 120) + (outputs.length ? '（部分输出已保留）' : ''));
      };
      this.on('output', onOutput);
      this.on('status', onStatus);
      this.on('end', onEnd);

      const outputs = [];
      const waitReady = async () => {
        // 空行探测提示符（Telnet 自动登录中跳过：空行落在 Username:/Password: 上会引发提示重印）
        if (!(protocol === 'telnet' && String(opts.password || ''))) { try { this.write(sid, '\r\n'); } catch (e) { /* ignore */ } }
        const t0 = Date.now();
        while (!settled && (Date.now() - t0) < readyTimeoutMs) {
          if (promptSeen) return true;
          const tail = (lineBuf || '').trim();
          if (tail && PROMPT_RE.test(tail)) { promptSeen = true; return true; }
          await sleep(150);
        }
        return !!promptSeen; // 超时兜底：照常执行（等价监控的既有行为），命令可能被吞但输出窗口仍会等待
      };
      /** 等待当前命令完成：输出静默 ≥350ms 且半行残留为提示符形态（提示符重现 = 命令执行完毕）；
       *  输出彻底静默 ≥3s 也推进（个别设备提示符形态特殊，兜底防单命令拖满超时）；期间处理 More 翻页 */
      const waitCmdDone = async () => {
        const t0 = Date.now();
        let lastLen = -1, quietMs = 0;
        while (!settled && (Date.now() - t0) < cmdTimeoutMs) {
          maybeMore();
          const len = curCap ? curCap.lines.length : 0;
          quietMs = (len === lastLen) ? quietMs + 100 : 0;
          lastLen = len;
          const tail = (lineBuf || '').trimEnd();
          if (quietMs >= 350 && tail && PROMPT_RE.test(tail)) break;
          if (quietMs >= 3000) break;
          await sleep(100);
        }
      };

      (async () => {
        const ready = await waitReady();
        if (!ready) errors.push('未识别到命令提示符（会话可能未就绪），已按超时继续');
        // 首条命令前的输出（登录横幅/提示符回显）不属于命令输出：丢弃
        lineBuf = '';
        // 前置命令：先于采集命令下发一次并等提示符，其输出不进任何命令窗口（与配置下发的 preCmd 语义一致）
        if (preCmd) {
          curCap = { lines: [], chars: 0, truncated: false };
          try { this.write(sid, preCmd + eol); } catch (e) { errors.push('前置命令写入失败：' + preCmd); }
          await sleep(Math.min(waitMs, 800));
          await waitCmdDone();
          await sleep(150);
          curCap = null;
          lineBuf = '';
        }
        for (const cmd of commands) {
          if (settled) break;
          curCap = { lines: [], chars: 0, truncated: false };
          try { this.write(sid, cmd + eol); } catch (e) { errors.push('命令写入失败：' + cmd); curCap = null; outputs.push({ cmd, text: '' }); continue; }
          await sleep(Math.min(waitMs, 800)); // 最短输出等待（慢设备首包）
          await waitCmdDone();
          await sleep(150); // 尾部缓冲
          // 半行残留冲进本命令窗口（末行无换行/收尾提示符）
          const tail = (lineBuf || '').replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g, '');
          if (tail.trim()) {
            if (curCap.chars + tail.length + 1 <= 1024 * 1024) { curCap.lines.push(tail); curCap.chars += tail.length + 1; }
            else curCap.truncated = true;
          }
          lineBuf = '';
          // 剥命令回显：首行「提示符+命令」或命令本身
          const lines = curCap.lines;
          if (lines.length && (lines[0].trim() === cmd || lines[0].trim().endsWith(cmd))) lines.shift();
          outputs.push({ cmd, text: lines.join('\n'), truncated: !!curCap.truncated });
        }
        finish(true, null);
      })().catch((e) => finish(false, '采集异常：' + String((e && e.message) || e)));
    });
  }

  /* ---------- 配置变更下发（监控 ▾ 配置变更下发） ---------- */
  /** 在**一条会话内**完成「前置备份 → 逐行下发（失败即停）→ 退出配置模式 → 可选保存 → 可选回采校验」。
   *  与 runOneShot 的差别（配置段不是几条只读命令）：
   *  - 行数上限 200、逐行等提示符并用**设备报错模式**判定该行失败（失败即停，不再往下灌）；
   *  - 进出配置模式由管道显式下发；中段视图切换（quit/exit）照常下发；
   *  - 下发途中若设备要求交互确认（[Y/N]）**立即中止**——变更工具不该替人确认未知影响
   *    （保存配置的提示是唯一的例外，见 doSave）；
   *  - 主进程独立硬守卫：控制字符/超长/超行数/**自己的禁止清单**一律拒绝（不依赖渲染层校验）。
   *  opts: {protocol, host, port, username, password, privateKey, keyPassphrase, jump, encoding, expectFp,
   *         vendor, lines:[...], showCmd, screenCmd, enterCmd, exitCmd, saveCmd, doSave, verify,
   *         waitMs, cmdTimeoutMs, readyTimeoutMs}
   *  返回 {ok, error, applied:[{line, ok, out, error}], appliedCount, failedAt, remaining,
   *        backup:{ok, content, error}, post:{ok, content, error}, saved:{ok, error, out}, fingerprint, errors} */
  runDeploy(opts) {
    return new Promise((resolve) => {
      opts = opts || {};
      const cleanLog = (s) => String(s == null ? '' : s).replace(/[\u0000-\u001f\u007f]/g, '');
      const protocol = String(opts.protocol || 'ssh').toLowerCase() === 'telnet' ? 'telnet' : 'ssh';
      const host = cleanLog(opts.host).trim();
      const errors = [];
      const empty = {
        ok: false, error: null, applied: [], appliedCount: 0, failedAt: -1, remaining: 0,
        backup: { ok: false, content: '', error: null }, post: { ok: false, content: '', error: null },
        saved: { ok: false, error: null, out: '' }, fingerprint: null, errors
      };
      const bail = (error) => resolve(Object.assign({}, empty, { error }));
      if (!host) { bail('未填写主机地址'); return; }
      let port = parseInt(opts.port, 10);
      if (!(port >= 1 && port <= 65535)) port = protocol === 'telnet' ? 23 : 22;
      // ---- 主进程独立硬守卫（与渲染层 U.checkChangeSet 口径一致但互不依赖）----
      const lines = [];
      for (const c of (Array.isArray(opts.lines) ? opts.lines : [])) {
        const raw = String(c == null ? '' : c);
        if (/[\u0000-\u001f\u007f]/.test(raw)) { bail('配置行含控制字符，已拒绝执行'); return; }
        const t = raw.replace(/[ ]+$/, '');
        if (!t.trim()) continue;
        if (t.length > 256) { bail('配置行超过 256 字符，已拒绝执行'); return; }
        const hit = forbiddenHit(t);
        if (hit) { bail('配置行命中禁止下发清单，已拒绝执行：' + t.trim().slice(0, 80) + '（命中片段 ' + hit + '）'); return; }
        lines.push(t);
        if (lines.length > 200) { bail('配置行超过 200 行上限，已拒绝执行'); return; }
      }
      if (!lines.length) { bail('未提供要下发的配置行'); return; }
      // ---- 告警类命令的**主进程侧确认校验**（纵深：渲染层的勾选框只是 UI，绕过它就等于没确认）----
      // 删除/关闭/清除类与「可能自断管理通道」的变更必须带调用方的显式确认标记；
      // 编辑过变更集后渲染层会清掉勾选，因此确认始终对应**本次这批行**。
      const warnReasons = [];
      for (const t of lines) { const w = warnHit(t); if (w && warnReasons.indexOf(w) < 0) warnReasons.push(w); }
      if (warnReasons.length && !opts.ackWarn) {
        bail('变更集含需显式确认的危险动作，未收到确认：' + warnReasons.join('；'));
        return;
      }
      const lockLine = lines.map(selfLockHit).find(Boolean) || '';
      if (lockLine && !opts.ackSelfLock) {
        bail('变更可能关闭本机管理通道（SSH/Telnet/SNMP/HTTP），未收到确认：' + lockLine);
        return;
      }
      const clamp = (v, lo, hi, d) => { const n = parseInt(v, 10); return (n >= lo && n <= hi) ? n : d; };
      const waitMs = clamp(opts.waitMs, 200, 20000, 1200);
      const cmdTimeoutMs = clamp(opts.cmdTimeoutMs, 1000, 60000, 10000);
      const readyTimeoutMs = clamp(opts.readyTimeoutMs, 3000, 60000, 15000);
      const showCmd = cleanLog(opts.showCmd).trim().slice(0, 256);
      const screenCmd = cleanLog(opts.screenCmd).trim().slice(0, 256);
      // 前置命令（如 FRR/vtysh 设备需先 `enable` 进特权模式才能读配置与进配置模式）：
      // 在关分页与前置备份之前发送，失败即中止——后面每一步都依赖它。
      // 与变更行**同一套闸门**：前置命令同样会发到设备上，此前的实现漏检，一条 `reload`
      // 填在「前置命令」里就能绕过整批禁止清单（凭据档案里的 preCmd 也会被自动注入）。
      const preCmd = cleanLog(opts.preCmd).trim().slice(0, 256);
      if (preCmd) {
        const ph = forbiddenHit(preCmd);
        if (ph) { bail('前置命令命中禁止下发清单，已拒绝执行：' + preCmd.slice(0, 80) + '（命中片段 ' + ph + '）'); return; }
      }
      const enterCmd = cleanLog(opts.enterCmd).trim().slice(0, 256);
      const exitCmd = cleanLog(opts.exitCmd).trim().slice(0, 256);
      const saveCmd = cleanLog(opts.saveCmd).trim().slice(0, 256);
      const doSave = !!opts.doSave && !!saveCmd;
      const verify = !!opts.verify && !!showCmd;
      // 上限：逐行等待按 4s 估（实际多为提示符就绪即返回）；最多 30 分钟兜底
      const overallMs = Math.min(30 * 60 * 1000, readyTimeoutMs + 60000 + lines.length * 4000);

      const r = this.connect({
        protocol, host, port,
        username: cleanLog(opts.username).trim().slice(0, 128) || 'admin',
        password: String(opts.password || ''),
        privateKey: typeof opts.privateKey === 'string' ? opts.privateKey.trim().slice(0, 65536) : '',
        keyPassphrase: typeof opts.keyPassphrase === 'string' ? opts.keyPassphrase.slice(0, 1024) : '',
        jump: opts.jump && typeof opts.jump === 'object' ? opts.jump : null,
        cols: 200, rows: 50,
        autoLogin: protocol === 'telnet',
        unattended: true,   // 无人值守：要求人工决定的交互提示（如强制改初始口令）一律中止并如实报原因
        encoding: opts.encoding === 'gbk' ? 'gbk' : 'utf8',
        expectFp: String(opts.expectFp || '').trim(),
        owner: 'monitor' // 后台语义：Web Shell 窗口关闭的 closeAll('monitor') 不误杀
      });
      if (!r.ok) { bail(r.error || '连接失败'); return; }
      const sid = r.id;
      // 凭据打码（与 runOneShot/审计日志同口径）：前置备份/下发回显/保存输出都源于捕获行，
      // 打码后明文口令不随 backup.content 落盘、不随结果回渲染层
      const pwMasks = [String(opts.password || ''),
        typeof opts.keyPassphrase === 'string' ? opts.keyPassphrase : '',
        opts.jump && typeof opts.jump.password === 'string' ? opts.jump.password : '',
        opts.jump && typeof opts.jump.keyPassphrase === 'string' ? opts.jump.keyPassphrase : '']
        .filter(s => typeof s === 'string' && s.length > 0); // 非空即打码：1~2 字符口令同样不该明文回显/落盘
      const sleep = (ms) => new Promise(x => setTimeout(x, ms));
      const eol = protocol === 'telnet' ? '\r\n' : '\n';
      const PROMPT_RE = /^[A-Za-z0-9_.\-\[\]()/:<> +]{0,80}[>#\]]/;
      const MORE_RE = /--+\s*more\s*--+\s*$/i;
      // 设备报错模式（逐行判定，避免多行噪声误伤）：只在被判定行的输出里找。
      // 注意 FRR 会在 `%` 后带**守护进程标签**（真机实测：`% [ZEBRA] Unknown command: ip route ...`），
      // 不接受该标签会漏判——配置下发就成了「以为下发成功、其实一条没生效」。
      const ERR_RES = [
        /^%\s*(?:\[[A-Za-z0-9_-]{1,16}\]\s*)?(invalid|incomplete|ambiguous|unrecognized|unknown|error|wrong|too many)/i,
        // error/failure 起头必须带冒号：华为云路由配置里有形如「error-down auto-recovery cause …」的合法配置行，
        // 冒号可选时 ^error 会把它误判成设备报错，前置备份被拦、下发整体中止
        /^(error|failure)[:：]/i,
        /^(wrong parameter|invalid input|incomplete command|ambiguous command|unrecognized command|unknown command|too many parameters)(\s|[:：]|$)/i,
        /(^|\s)(invalid input|incomplete command|ambiguous command|unrecognized command|unknown command|wrong parameter|too many parameters)(\s|$)/i,
        /^failed to\b/i
      ];
      const CONFIRM_RE = /(\[Y\/N\]|\[y\/n\]|\(y\/n\)|\[yes\/no\]|are you sure|continue\?)/i;
      const FILENAME_RE = /(destination filename|startup-config\]|\[flash:)/i;

      let settled = false;
      let curCap = null;
      let lineBuf = '';
      let promptSeen = false;
      let connectedOnce = false;
      let lastMoreAt = 0;
      const fpOut = { v: null };
      const applied = [];
      let failedAt = -1;
      const backup = { ok: false, content: '', error: null };
      const post = { ok: false, content: '', error: null };
      const saved = { ok: false, error: null, out: '' };

      const finish = (ok, error) => {
        if (settled) return;
        settled = true;
        clearTimeout(overallTimer);
        this.removeListener('output', onOutput);
        this.removeListener('status', onStatus);
        this.removeListener('end', onEnd);
        try { this.close(sid); } catch (e) { /* ignore */ }
        resolve({
          ok: !!ok, error: error || null, applied, appliedCount: applied.filter(a => a.ok).length,
          failedAt, remaining: failedAt >= 0 ? lines.length - failedAt - 1 : 0,
          backup, post, saved, fingerprint: fpOut.v, errors
        });
      };
      const overallTimer = setTimeout(() => { finish(false, '下发超时（已下发的行照常返回，请核对设备当前配置）'); }, overallMs);

      const maybeMore = () => {
        const now = Date.now();
        if (now - lastMoreAt < 150) return;
        const tail = (lineBuf || '').trimEnd();
        if (MORE_RE.test(tail)) { lastMoreAt = now; try { this.write(sid, ' '); } catch (e) { /* ignore */ } }
      };
      const onOutput = (sid2, data) => {
        if (sid2 !== sid) return;
        let text = stripAnsiOsc(data).replace(/\u001b\[[0-9;?]*[ -/]*[@-~]/g, '').replace(/\u001b[()][0-9A-B]/g, '');
        text = text.replace(/\r\n/g, '\n').replace(/\r/g, '\n');
        lineBuf += text;
        const parts = lineBuf.split('\n');
        lineBuf = parts.pop();
        for (const ln of parts) {
          let t = ln.replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g, '');
          if (!t) continue;
          if (!promptSeen && PROMPT_RE.test(t.trim())) promptSeen = true;
          t = maskExactSecrets(t, pwMasks);
          if (curCap) {
            if (curCap.chars + t.length + 1 <= 4 * 1024 * 1024) { curCap.lines.push(t); curCap.chars += t.length + 1; }
            else curCap.truncated = true; // 超 4MB：标记输出被截断（备份基线不完整，不得当成功）
          }
        }
        maybeMore();
      };
      const onStatus = (sid2, info) => {
        if (sid2 !== sid || !info) return;
        if (info.state === 'connected') { connectedOnce = true; return; }
        if (info.state === 'fingerprint') {
          // 指纹语义与监控/一次性采集一致：首连 TOFU 自动信任、**变化即拒**（问主进程权威信任库）
          const fh = String((info && info.host) || host);
          const fpv = String(info.fp || '');
          fpOut.v = { host: fh, port: info.port, fp: fpv };
          let verdict = null;
          if (typeof this._trustGate === 'function') {
            try { verdict = this._trustGate(fh, info.port, fpv); } catch (e) { verdict = null; }
          }
          if (verdict && verdict.ok === false) {
            finish(false, verdict.error || '主机指纹变化，已拒绝连接');
            try { this.trustFingerprint(fh, false, 'monitor', info.port); } catch (e) { /* ignore */ }
            return;
          }
          try { this.trustFingerprint(fh, true, 'monitor', info.port); } catch (e) { /* ignore */ }
          return;
        }
        if (info.state === 'error') {
          if (!connectedOnce) { finish(false, info.text || '连接失败'); return; }
          errors.push(String(info.text || '会话错误'));
        }
      };
      const onEnd = (sid2, reason) => {
        if (sid2 !== sid) return;
        finish(false, '连接已断开：' + String(reason || '').slice(0, 120) + (applied.length ? '（已下发的行见结果）' : ''));
      };
      this.on('output', onOutput);
      this.on('status', onStatus);
      this.on('end', onEnd);

      const waitReady = async () => {
        if (!(protocol === 'telnet' && String(opts.password || ''))) { try { this.write(sid, '\r\n'); } catch (e) { /* ignore */ } }
        const t0 = Date.now();
        while (!settled && (Date.now() - t0) < readyTimeoutMs) {
          if (promptSeen) return true;
          const tail = (lineBuf || '').trim();
          if (tail && PROMPT_RE.test(tail)) { promptSeen = true; return true; }
          await sleep(150);
        }
        return !!promptSeen;
      };
      const waitCmdDone = async () => {
        const t0 = Date.now();
        let lastLen = -1, quietMs = 0;
        while (!settled && (Date.now() - t0) < cmdTimeoutMs) {
          maybeMore();
          const len = curCap ? curCap.lines.length : 0;
          quietMs = (len === lastLen) ? quietMs + 100 : 0;
          lastLen = len;
          const tail = (lineBuf || '').trimEnd();
          if (quietMs >= 350 && tail && PROMPT_RE.test(tail)) break;
          if (quietMs >= 3000) break;
          await sleep(100);
        }
      };
      /** 下发一条命令并收集其输出（剥命令回显）。返回 {text, err} */
      const sendOne = async (cmd) => {
        if (settled) return { text: '', err: '会话已结束' };
        curCap = { lines: [], chars: 0, truncated: false };
        try { this.write(sid, cmd + eol); } catch (e) { curCap = null; return { text: '', err: '命令写入失败' }; }
        await sleep(Math.min(waitMs, 800));
        await waitCmdDone();
        await sleep(150);
        const tail = (lineBuf || '').replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g, '');
        if (tail.trim() && curCap) { curCap.lines.push(tail); curCap.chars += tail.length + 1; }
        lineBuf = '';
        const cap = curCap;
        curCap = null;
        const ls = cap ? cap.lines : [];
        if (ls.length && (ls[0].trim() === cmd || (cmd && ls[0].trim().endsWith(cmd)))) ls.shift();
        return { text: ls.join('\n'), err: null, truncated: !!(cap && cap.truncated) };
      };
      /** 设备报错行提取（无则空串） */
      const errOf = (text) => {
        for (const ln of String(text || '').split('\n')) {
          const t = ln.trim();
          if (!t) continue;
          if (ERR_RES.some(re => re.test(t))) return t.slice(0, 200);
        }
        return '';
      };

      (async () => {
        const ready = await waitReady();
        if (!ready) errors.push('未识别到命令提示符（会话可能未就绪），已按超时继续');
        lineBuf = '';
        // 0) 前置命令（best-effort 不成立：失败即中止，见上）
        if (preCmd) {
          const rp = await sendOne(preCmd);
          const pe = errOf(rp.text);
          // 交互确认同样是"不该继续"的信号：设备要求 [Y/N] / "Proceed?" 时若照常往下发
          // 关分页与取配置命令，那些命令会被当成对确认提示的应答（语义完全失控）
          if (CONFIRM_RE.test(rp.text)) { finish(false, '前置命令触发设备交互确认，已中止（请确认影响后手工执行）：' + preCmd); return; }
          if (rp.err || pe) { finish(false, '前置命令失败（' + preCmd + '）：' + (rp.err || pe)); return; }
          if (settled) return;
        }
        // 1) 关分页（best-effort：部分平台无此命令，报错忽略）
        if (screenCmd) await sendOne(screenCmd);
        // 2) 前置备份：抓当前运行配置（这是回滚的唯一依据，拿不到就不该继续）
        if (showCmd) {
          const rb = await sendOne(showCmd);
          backup.content = rb.text;
          const be = errOf(rb.text);
          if (rb.err) backup.error = rb.err;
          else if (!backup.content.trim()) backup.error = '取当前运行配置为空（' + showCmd + '）';
          else if (rb.truncated) backup.error = '当前运行配置输出超过 4MB 上限被截断，回滚基线不完整';
          else if (be) backup.error = '取当前运行配置时设备报错：' + be;
          else backup.ok = true;
          if (settled) return;
          if (!backup.ok) { finish(false, '前置备份失败，已中止下发：' + backup.error); return; }
        }
        // 3) 进入配置模式
        if (enterCmd) {
          const re = await sendOne(enterCmd);
          const ee = errOf(re.text);
          if (re.err || ee) { finish(false, '进入配置模式失败：' + (re.err || ee)); return; }
          if (settled) return;
        }
        // 4) 逐行下发：失败即停
        for (let i = 0; i < lines.length; i++) {
          if (settled) return;
          const res = await sendOne(lines[i]);
          if (settled) return;
          const e = errOf(res.text);
          if (res.err) { applied.push({ line: lines[i], ok: false, out: res.text, error: res.err }); failedAt = i; break; }
          if (CONFIRM_RE.test(res.text)) {
            applied.push({ line: lines[i], ok: false, out: res.text, error: '设备要求交互确认，已中止（请确认影响后手工执行）' });
            failedAt = i; break;
          }
          if (e) { applied.push({ line: lines[i], ok: false, out: res.text, error: '设备报错：' + e }); failedAt = i; break; }
          applied.push({ line: lines[i], ok: true, out: res.text, error: null });
        }
        // 5) 退出配置模式（无论成败都要退，避免会话停在配置视图）
        if (!settled && exitCmd) await sendOne(exitCmd);
        // 6) 保存（可选）：仅此处的交互提示自动应答
        if (!settled && doSave) {
          const rs = await sendOne(saveCmd);
          let out = rs.text;
          let resp = rs.text;   // 只看**最新一次**应答：累积文本里的旧提示会导致重复应答
          for (let k = 0; k < 2 && !settled; k++) {
            if (CONFIRM_RE.test(resp)) { resp = (await sendOne('y')).text; out += '\n' + resp; }
            else if (FILENAME_RE.test(resp)) { resp = (await sendOne('')).text; out += '\n' + resp; }
            else break;
          }
          saved.out = out;
          const se = errOf(out);
          saved.ok = !rs.err && !se;
          saved.error = rs.err || se || null;
        }
        // 7) 回采校验（可选）：再抓一次运行配置，供界面与变更前做 diff
        if (!settled && verify) {
          const rp = await sendOne(showCmd);
          post.content = rp.text;
          const pe = errOf(rp.text);
          if (rp.err) post.error = rp.err;
          else if (!post.content.trim()) post.error = '回采为空';
          else if (pe) post.error = '回采时设备报错：' + pe;
          else post.ok = true;
        }
        if (settled) return;
        finish(failedAt < 0, failedAt < 0 ? null : ('第 ' + (failedAt + 1) + ' 行下发失败，已停止后续下发'));
      })().catch((e) => finish(false, '下发异常：' + String((e && e.message) || e)));
    });
  }

  /* ---------- SFTP（复用已建立的 SSH 会话，同连接按需开 SFTP 通道；Telnet 会话不支持） ---------- */
  /** 取会话的 SFTP 通道。每次操作新开一条通道（open 延迟约 1 个 RTT，可接受），
   *  不做通道缓存：会话关闭/重连时无失效状态需要追踪，实现更简单可靠。 */
  _sftpOf(id) {
    const s = this.sessions.get(String(id || ''));
    if (!s) return Promise.reject(new Error('会话不存在或已断开'));
    const client = s._client;
    if (!client || typeof client.sftp !== 'function') {
      return Promise.reject(new Error('该会话不支持 SFTP（仅 SSH 会话可用，Telnet 无文件通道）'));
    }
    return new Promise((resolve, reject) => {
      try {
        client.sftp((err, ch) => {
          if (err) reject(new Error('SFTP 通道打开失败：' + (err && err.message || err)));
          else resolve(ch);
        });
      } catch (e) { reject(new Error('SFTP 通道打开失败：' + ((e && e.message) || e))); }
    });
  }
  /** 目录列表：{ok, path(规范绝对路径), items:[{name, dir, size, mtime}], error} */
  async sftpList(id, dirPath) {
    const p = cleanSftpRemotePath(dirPath, true);
    if (!p) return { ok: false, error: '远程路径无效' };
    let sftp = null;
    try {
      sftp = await this._sftpOf(id);
      const resolved = await new Promise((resolve, reject) => {
        sftp.realpath(p, (err, rp) => { try { err ? reject(err) : resolve(String(rp || p)); } catch (e) { reject(e); } });
      });
      const list = await new Promise((resolve, reject) => {
        sftp.readdir(resolved, (err, list) => { try { err ? reject(err) : resolve(list || []); } catch (e) { reject(e); } });
      });
      const items = list.map((it) => {
        const a = it.attrs || {};
        const isDir = typeof a.isDirectory === 'function' && a.isDirectory();
        const isLink = typeof a.isSymbolicLink === 'function' && a.isSymbolicLink();
        return {
          name: String(it.filename || ''),
          dir: isDir || isLink, // 符号链接按可进入处理（指向文件时由服务端报错兜底）
          size: Number.isFinite(a.size) ? a.size : null,
          mtime: Number.isFinite(a.mtime) ? a.mtime * 1000 : null
        };
      }).filter(it => it.name && it.name !== '.');
      // 目录在前、隐藏文件其次、名称不分大小写排序（与常见文件管理器口径一致）
      items.sort((a, b) => (a.dir !== b.dir) ? (a.dir ? -1 : 1)
        : (a.name.startsWith('.') !== b.name.startsWith('.')) ? (a.name.startsWith('.') ? -1 : 1)
        : a.name.localeCompare(b.name, undefined, { sensitivity: 'base' }));
      return { ok: true, path: resolved, items };
    } catch (e) {
      return { ok: false, error: String((e && e.message) || e) };
    } finally {
      if (sftp) { try { sftp.end(); } catch (e) { /* ignore */ } }
    }
  }
  async sftpMkdir(id, dirPath) {
    const p = cleanSftpRemotePath(dirPath, false);
    if (!p) return { ok: false, error: '目录名无效' };
    let sftp = null;
    try {
      sftp = await this._sftpOf(id);
      await new Promise((resolve, reject) => { sftp.mkdir(p, (err) => { try { err ? reject(err) : resolve(); } catch (e) { reject(e); } }); });
      return { ok: true };
    } catch (e) {
      return { ok: false, error: String((e && e.message) || e) };
    } finally {
      if (sftp) { try { sftp.end(); } catch (e) { /* ignore */ } }
    }
  }
  /** 删除远程文件或空目录（isDir=true 走 rmdir；目录需先清空，防一键误删整树） */
  async sftpRemove(id, targetPath, isDir) {
    const p = cleanSftpRemotePath(targetPath, false);
    if (!p) return { ok: false, error: '远程路径无效' };
    let sftp = null;
    try {
      sftp = await this._sftpOf(id);
      await new Promise((resolve, reject) => {
        const done = (err) => { try { err ? reject(err) : resolve(); } catch (e) { reject(e); } };
        if (isDir) sftp.rmdir(p, done); else sftp.unlink(p, done);
      });
      return { ok: true };
    } catch (e) {
      return { ok: false, error: String((e && e.message) || e) };
    } finally {
      if (sftp) { try { sftp.end(); } catch (e) { /* ignore */ } }
    }
  }
  async sftpRename(id, fromPath, toPath) {
    const from = cleanSftpRemotePath(fromPath, false);
    const to = cleanSftpRemotePath(toPath, false);
    if (!from || !to) return { ok: false, error: '远程路径无效' };
    if (from === to) return { ok: false, error: '新路径与原路径相同' };
    let sftp = null;
    try {
      sftp = await this._sftpOf(id);
      await new Promise((resolve, reject) => { sftp.rename(from, to, (err) => { try { err ? reject(err) : resolve(); } catch (e) { reject(e); } }); });
      return { ok: true };
    } catch (e) {
      return { ok: false, error: String((e && e.message) || e) };
    } finally {
      if (sftp) { try { sftp.end(); } catch (e) { /* ignore */ } }
    }
  }
  /** 下载远程文件到本地路径（localPath 由主进程「另存为」对话框产生，渲染层不传本地路径）。
   *  onProgress(info: {op:'download', id, name, transferred, total}) 节流 400ms 回调。 */
  async sftpDownload(id, remotePath, localPath, onProgress) {
    const p = cleanSftpRemotePath(remotePath, false);
    if (!p) return { ok: false, error: '远程路径无效' };
    const local = String(localPath == null ? '' : localPath).trim();
    if (!local) return { ok: false, error: '本地保存路径无效' };
    let sftp = null;
    // 先写 .part 临时文件再 rename 覆盖：用户在另存为对话框选择覆盖既有文件时，下载中途
    // 失败不得删掉原文件（系统覆盖确认的语义是「成功后才替换」，直接 unlink 会把原文件一并毁掉）
    const part = local + '.nettopo.part';
    try {
      sftp = await this._sftpOf(id);
      const total = await new Promise((resolve) => {
        sftp.stat(p, (err, st) => { try { resolve((!err && st && Number.isFinite(st.size)) ? st.size : null); } catch (e) { resolve(null); } });
      });
      await new Promise((resolve, reject) => {
        let lastEmit = 0;
        sftp.fastGet(p, part, {
          step: (transferred) => {
            if (typeof onProgress !== 'function') return;
            const now = Date.now();
            if (now - lastEmit < 400) return;
            lastEmit = now;
            try { onProgress({ op: 'download', id: String(id), name: p, transferred: transferred, total }); } catch (e) { /* ignore */ }
          }
        }, (err) => { try { err ? reject(err) : resolve(); } catch (e) { reject(e); } });
      });
      fs.renameSync(part, local);
      if (typeof onProgress === 'function') { try { onProgress({ op: 'download', id: String(id), name: p, transferred: total, total }); } catch (e) { /* ignore */ } }
      return { ok: true, path: local, size: total };
    } catch (e) {
      // 失败时只清理 .part 半成品，用户选择覆盖的本地原文件保持原样
      try { fs.unlinkSync(part); } catch (e2) { /* ignore */ }
      return { ok: false, error: String((e && e.message) || e) };
    } finally {
      if (sftp) { try { sftp.end(); } catch (e) { /* ignore */ } }
    }
  }
  /** 上传本地文件到远程路径（localPath 由主进程「打开文件」对话框产生） */
  async sftpUpload(id, localPath, remotePath, onProgress) {
    const local = String(localPath == null ? '' : localPath).trim();
    const p = cleanSftpRemotePath(remotePath, false);
    if (!local) return { ok: false, error: '本地文件路径无效' };
    if (!p) return { ok: false, error: '远程路径无效' };
    let sftp = null;
    try {
      let localSize = null;
      try { localSize = fs.statSync(local).size; } catch (e) { return { ok: false, error: '本地文件不可读' }; }
      sftp = await this._sftpOf(id);
      await new Promise((resolve, reject) => {
        let lastEmit = 0;
        sftp.fastPut(local, p, {
          step: (transferred) => {
            if (typeof onProgress !== 'function') return;
            const now = Date.now();
            if (now - lastEmit < 400) return;
            lastEmit = now;
            try { onProgress({ op: 'upload', id: String(id), name: p, transferred, total: localSize }); } catch (e) { /* ignore */ }
          }
        }, (err) => { try { err ? reject(err) : resolve(); } catch (e) { reject(e); } });
      });
      if (typeof onProgress === 'function') { try { onProgress({ op: 'upload', id: String(id), name: p, transferred: localSize, total: localSize }); } catch (e) { /* ignore */ } }
      return { ok: true, path: p, size: localSize };
    } catch (e) {
      return { ok: false, error: String((e && e.message) || e) };
    } finally {
      if (sftp) { try { sftp.end(); } catch (e) { /* ignore */ } }
    }
  }

  /* ---------- SSH（ssh2） ---------- */
  _ssh(o) {
    /** @type {any} */
    const em = new EventEmitter();
    const decoder = makeDecoder(o.encoding); // 缓存跨包多字节半字符（gbk 会话按 gbk 解码）
    const client = new Client();
    let stream = null;
    let closed = false;
    const recOwner = o.owner === 'monitor' ? 'monitor' : 'ui';
    const pendingRec = { verify: null, owner: recOwner }; // 目标主机的指纹确认记录（结束时只移除自己的，不影响同主机其它会话）
    const jumpRec = { verify: null, owner: recOwner };    // 跳板主机的指纹确认记录（独立排队）
    let jumpClient = null;
    let targetStarted = false; // 跳板通道建立后置位：此后跳板断开由目标会话收尾，避免双重 end
    const removeFromPending = (host, port, rec) => {
      // 队列键与排队时同口径（host:port）：跳板与目标各自按自己的 host:port 移除
      const arr = this._pendingVerify.get(fpQueueKeyOf(host, port));
      if (arr) {
        const i = arr.indexOf(rec);
        if (i >= 0) arr.splice(i, 1);
        if (!arr.length) this._pendingVerify.delete(fpQueueKeyOf(host, port));
      }
    };
    const finish = (reason) => {
      if (closed) return;
      closed = true;
      removeFromPending(o.host, o.port, pendingRec); // 会话结束即移除本会话的指纹等待
      if (o.jump && o.jump.host) removeFromPending(o.jump.host, o.jump.port || 22, jumpRec);
      try { if (stream && !stream.destroyed) stream.end(); } catch (e) { /* ignore */ }
      try { client.end(); } catch (e) { /* ignore */ }
      try { if (jumpClient) jumpClient.end(); } catch (e) { /* ignore */ }
      try { const rest = decoder.end(); if (rest) em.emit('output', rest); } catch (e) { /* ignore */ } // 冲洗残留半字符
      em.emit('end', reason || '连接已关闭');
    };

    client.on('ready', () => {
      em.emit('status', { state: 'connected', text: `已连接 ${o.host}:${o.port}（SSH）` });
      client.shell({ term: 'xterm-256color', cols: o.cols, rows: o.rows }, (err, s) => {
        if (err) { finish('无法打开远程 Shell：' + err.message); return; }
        stream = s;
        s.on('data', (d) => em.emit('output', decoder.write(d)));
        s.on('close', () => finish('连接已关闭'));
        s.on('error', (e) => em.emit('status', { state: 'error', text: e.message }));
      });
    });
    // keyboard-interactive 应答（RFC 4256 数量契约）：密码只回填到首个「口令类」提示，其余位与后续轮次空串
    const makeKi = (pwd) => {
      let n = 0;
      return (name, instructions, lang, prompts, respond) => {
        n++;
        if (n > 4) { finish('keyboard-interactive 认证轮次过多，已中止'); return; }
        let used = false;
        respond(prompts.map((p) => {
          const t = String((p && p.prompt) || '');
          // 无文案的单提示兼容旧行为（部分设备不下发提示文本但期待密码），其余非口令位一律空
          const secretish = /pass\s?(word|code)|口令|密码/i.test(t)
            || (!t && !used && prompts.length === 1);
          if (!used && secretish) { used = true; return pwd; }
          return '';
        }));
      };
    };
    // 主机密钥校验（TOFU）：目标与跳板各自独立排队确认；带 expectFp 的端（目标或跳板）严格比对
    const makeVerifier = (host, port, rec, expectFp) => (key, verify) => {
      try {
        const hex = String(key).toLowerCase();
        // ssh2 传入的是 SHA256 的 hex 摘要，转成 OpenSSH 标准 SHA256:<base64> 格式，便于与 ssh-keygen 输出核对
        const fp = 'SHA256:' + Buffer.from(hex, 'hex').toString('base64').replace(/=+$/, '');
        if (expectFp) {
          if (expectFp !== fp) {
            em.emit('status', { state: 'error', text: (host === o.host ? '主机' : '跳板') + '密钥指纹不匹配：' + fp + '（期望 ' + expectFp + '），可能存在中间人攻击' });
            return false;
          }
          em.emit('status', { state: 'info', host, fp, text: '主机密钥指纹: ' + fp });
          return true;
        }
        // 首次连接：暂停握手，等用户/监控确认信任该指纹（同主机多会话各自排队）。
        // 交互式连接先问主进程权威信任库（只读）：已钉扎且一致 → 静默放行（不再每次弹窗）；
        // 已钉扎但不一致 → 直接拒绝（中间人）；未知 → 走下面的人工确认。
        if (!expectFp && typeof this._trustGate === 'function') {
          let peek = null;
          try { peek = this._trustGate(host, port); } catch (e) { peek = null; }
          if (peek && peek.ok && !peek.first && peek.fp) {
            if (peek.fp !== fp) {
              em.emit('status', { state: 'error', text: (host === o.host ? '主机' : '跳板') + '密钥指纹不匹配：' + fp + '（钉扎 ' + peek.fp + '），可能存在中间人攻击' });
              return false;
            }
            em.emit('status', { state: 'info', host, fp, text: '主机密钥指纹与已钉扎一致，自动连接: ' + fp });
            return true;
          }
        }
        rec.verify = verify;
        rec.fp = fp;
        rec.port = port;
        // 注意不能命名为 key：本函数参数即 key，同作用域 const 遮蔽会让上方 String(key) 落入
        // TDZ 抛 ReferenceError（被 catch 吞成 return false，表现为首连即「指纹校验失败」拒连）
        const qKey = fpQueueKeyOf(host, port); // host:port 粒度排队：放行只作用于同一 host:port
        const arr = this._pendingVerify.get(qKey);
        if (arr) arr.push(rec);
        else this._pendingVerify.set(qKey, [rec]);
        em.emit('status', { state: 'fingerprint', host, port, fp, text: '首次连接，请核对主机指纹: ' + fp });
        return undefined; // 异步确认，不立即 verify
      } catch (e) {
        return false;
      }
    };
    client.on('keyboard-interactive', makeKi(o.password));
    client.on('error', (err) => {
      em.emit('status', { state: 'error', text: err.message });
      finish('连接失败：' + err.message);
    });
    client.on('close', () => finish('连接已关闭'));

    const cfg = {
      host: o.host,
      port: o.port,
      username: o.username,
      readyTimeout: 12000,
      // 周期 keepalive 探活：NAT/防火墙静默掐断空闲 TCP 后本地 socket 仍是 ESTABLISHED，
      // 无探活时命令写进黑洞要等内核级重传超时（十几分钟）才报错，监控/备份长时间假死
      keepaliveInterval: 15000,
      keepaliveCountMax: 4,
      hostHash: 'sha256',
      hostVerifier: makeVerifier(o.host, o.port, pendingRec, o.expectFp || '')
    };
    // 交互式首连要等人工核对指纹（见上方 readyTimeout 注释）：无人值守路径保持 12 秒快速失败
    cfg.readyTimeout = o.unattended ? 12000 : 120000;
    if (o.privateKey) {
      cfg.privateKey = o.privateKey;
      if (o.keyPassphrase) cfg.passphrase = o.keyPassphrase; // 私钥口令错误时 ssh2 报 decrypt 错误走 error 状态
    }
    if (o.password) { cfg.password = o.password; cfg.tryKeyboard = true; }

    if (o.jump && o.jump.host) {
      // 跳板：先与跳板机建立 SSH（独立指纹确认），ready 后 forwardOut 开「目标:端口」直达通道，
      // 目标 Client 以该通道为 sock 完成真正的目标握手与会话
      jumpClient = new Client();
      jumpClient.on('keyboard-interactive', makeKi(o.jump.password));
      jumpClient.on('error', (err) => {
        em.emit('status', { state: 'error', text: '跳板：' + err.message });
        finish('跳板连接失败：' + err.message);
      });
      jumpClient.on('close', () => { if (!targetStarted) finish('跳板连接已关闭'); });
      jumpClient.on('ready', () => {
        jumpClient.forwardOut('127.0.0.1', 0, o.host, o.port, (err, chan) => {
          if (err) { finish('无法建立跳板通道：' + err.message); return; }
          targetStarted = true;
          cfg.sock = chan;
          client.connect(cfg);
        });
      });
      const jumpCfg = {
        host: o.jump.host,
        port: o.jump.port || 22,
        username: o.jump.username || o.username,
        readyTimeout: 12000,
        keepaliveInterval: 15000,
        keepaliveCountMax: 4,
        hostHash: 'sha256',
        hostVerifier: makeVerifier(o.jump.host, o.jump.port || 22, jumpRec, o.jump.expectFp || '')
      };
      jumpCfg.readyTimeout = o.unattended ? 12000 : 120000; // 跳板同样可能等待人工核对指纹
      if (o.jump.privateKey) {
        jumpCfg.privateKey = o.jump.privateKey;
        if (o.jump.keyPassphrase) jumpCfg.passphrase = o.jump.keyPassphrase;
      }
      if (o.jump.password) { jumpCfg.password = o.jump.password; jumpCfg.tryKeyboard = true; }
      jumpClient.connect(jumpCfg);
    } else {
      client.connect(cfg);
    }

    em.write = (data) => { if (stream && !closed) stream.write(data); };
    // 回写 o.cols/o.rows（与 _telnet 同口径）：reconnect 按首次 connect 的 base 尺寸开新 shell 通道，
    // 不回写则重连后 pty 停留在最初的 80x24，与本地 xterm 尺寸错位（折行错乱、全屏程序花屏）
    em.resize = (cols, rows) => { o.cols = cols; o.rows = rows; if (stream && !closed) stream.setWindow(rows, cols); };
    em._close = () => finish('closed');
    em._client = client; // SFTP 复用同一 SSH 连接按需开通道（会话关闭时随 client.end() 一并失效）
    return em;
  }

  /* ---------- Telnet（RFC854 + NAWS） ---------- */
  _telnet(o) {
    /** @type {any} */
    const em = new EventEmitter();
    const sock = net.createConnection({ host: o.host, port: o.port });
    const decoder = makeDecoder(o.encoding); // 处理跨包的多字节（gbk 会话按 gbk 解码）
    let buf = Buffer.alloc(0);
    let closed = false;
    // 连接超时（默认 12s，测试可传 opts.timeout 缩短）；连接建立后关闭空闲超时
    sock.setTimeout(o.timeout || 12000);
    const send = (b) => { if (!sock.destroyed) sock.write(b); };
    const finish = (reason) => {
      if (loginTimer) { clearTimeout(loginTimer); loginTimer = null; }
      if (closed) return;
      closed = true;
      try { sock.destroy(); } catch (e) { /* ignore */ }
      try { decoder.end(); } catch (e) { /* ignore */ }
      em.emit('end', reason || '连接已关闭');
    };

    // Telnet 明文登录自动应答（可选，o.autoLogin）。Telnet 协议无传输层认证（SSH 的认证在 _ssh
    // 握手期完成），登录靠设备弹出 Username:/Password: 提示由人工输入——后台监控无人工介入，
    // 不应答则永远等不到提示符，命令全部被吞。状态机：0 等用户名提示 → 1 已发用户名 →
    // 2 已发密码 → 3 终止（完成/失败/超窗）。仅在 password 非空时启用。
    const autoLogin = !!o.autoLogin && String(o.password || '').length > 0;
    let loginPhase = autoLogin ? 0 : 3;
    let loginBuf = '';
    let loginPwdRetry = false;
    // 登录窗口 30s：超窗后不再应答——防登录完成很久后，设备输出恰好以 "Password:" 字样结尾
    // （chunk 边界落在提示冒号处）时把凭据误发进命令行
    let loginTimer = autoLogin ? setTimeout(() => { loginPhase = 3; }, 30000) : null;
    const loginFail = (text) => {
      loginPhase = 3;
      em.emit('status', { state: 'error', text });
      finish(text);
    };
    const loginFeed = (plain) => {
      if (loginPhase >= 3) return;
      loginBuf = (loginBuf + plain).slice(-160); // 提示符可能跨包拆分（"Usernam"+"e: "），滑窗匹配尾部
      // 登录后设备弹出「需要人工决定」的对话框——典型是华为 VRP 强制改初始口令：
      //   `Warning: The initial password poses security risks. The password needs to be changed, Continue? [Y/N]:`
      // 一旦出现，**必须立刻停止登录自动化**：后续的 `Please enter old/new password:` 会被登录状态机
      // 当成登录提示而重发登录口令，最后以「Telnet 认证失败：密码被设备拒绝」误报并断开会话——
      // 真机实测（192.168.50.102）：交互式应答 y 之后正是被自家状态机打断，人工根本无法完成改密。
      // 注意**只停止接管、不擅自断链**：`Continue? [Y/N]` 这个通用形态在登录后 30s 窗口内也可能来自
      // 普通确认提示（真机实测：`snmp-agent sys-info version v2c` 回显 "This protocol is insecure…
      // Continue? [Y/N]"、save 的保存确认等），那时该由上层（下发管道的 CONFIRM_RE / 保存自动应答）
      // 或人处理——只有**明确是"初始口令必须改"**这种无人值守办不到的事才中止并如实报原因。
      const pwdDialog = /(?:initial\s+password|password\s+needs?\s+to\s+be\s+changed|must\s+be\s+changed)/i.test(loginBuf);
      if (pwdDialog || /Continue\?\s*\[Y\/N\]/i.test(loginBuf)) {
        loginPhase = 3;
        if (pwdDialog && o.unattended) {
          loginFail('设备要求先修改初始口令（' + String(o.host) + '）：请在设备本地/SSH/Web 首次登录改密后再采集（无人值守不代改口令）');
        }
        return;
      }
      // **登录成功判据**：口令已提交（phase 2）后出现命令行提示符即可认定登录完成，立刻停止接管。
      // 没有这条判据时状态机会一直盯到 30s 超窗，期间登录后任何以 `…Password:` 结尾的交互提示
      // （真机实测：`snmp-agent usm-user v3 X authentication-mode sha2-256` 会弹
      //  `Enter Password:` / `Confirm Password:`）都被当成登录提示重发登录口令，最后以
      // 「Telnet 认证失败：密码被设备拒绝」断链——Web Shell 里人工配置口令同样会被打断。
      // 只取最后一行判定，避免 banner 里的 `>`/`]` 之类误判（提示符形态与 monitor/runOneShot 同口径）。
      if (loginPhase === 2) {
        const lastLine = (loginBuf.split(/\r?\n/).filter(x => x.trim()).pop() || '').trim();
        if (lastLine && /^[A-Za-z0-9_.\-\[\]()/:<> +]{0,80}[>#\]]/.test(lastLine)) { loginPhase = 3; return; }
      }
      // 提示符后的尾随空白只认空格/制表符：登录提示总是行内等待输入，永不被 \r\n 收尾。
      // 华为 VRP 真机会在收下口令后单独回包一个 \r\n 换行，若尾随 \s 也匹配，滑窗尾串
      // "Password: \r\n" 仍命中重发逻辑，口令被二次发送并落在命令行提示符上明文回显。
      if (/(?:user\s*name|username|login)[ \t]*[:：][ \t]*$/i.test(loginBuf)) {
        if (loginPhase === 2) { loginFail('Telnet 认证失败：用户名或密码被设备拒绝'); return; } // 密码已提交仍要用户名＝凭据被拒
        if (loginPhase === 0) { loginPhase = 1; send(String(o.username) + '\r\n'); }
        // phase 1 的重复 Username:（重印提示）不重复发送，等 Password:
      } else if (/password[ \t]*[:：][ \t]*$/i.test(loginBuf)) {
        // 口令发送前剔除 C0 控制字符：真实终端上口令本就无法输入 \r\n 等控制符；
        // 恶意工程/表格把口令字段填成「x\r\n<命令>」时，不剔除会在自动登录阶段注入额外命令行
        const pw = String(o.password || '').replace(/[\u0000-\u001f\u007f]/g, '');
        if (loginPhase === 2) {
          if (loginPwdRetry) { loginFail('Telnet 认证失败：密码被设备拒绝'); return; }
          loginPwdRetry = true; // 密码提示重印（探测空行落在提示上）：容忍一次重发
          send(pw + '\r\n');
          return;
        }
        loginPhase = 2; // phase 0/1：有些设备只要密码不要用户名
        send(pw + '\r\n');
      }
    };
    const sendNaws = () => {
      // RFC1073：NAWS 载荷为 16 位大端（65535 表示「未知」），载荷内出现 0xFF 必须双写 IAC 转义，否则被服务端当作 IAC 误读
      const enc = (v) => {
        v = Math.min(Math.max(v, 10), 65535);
        return [(v >> 8) & 0xff, v & 0xff].flatMap((b) => (b === IAC ? [IAC, IAC] : [b]));
      };
      send(Buffer.from([IAC, SB, OPT_NAWS, ...enc(o.cols), ...enc(o.rows), IAC, SE]));
    };

    sock.on('connect', () => {
      em.emit('status', { state: 'connected', text: `已连接 ${o.host}:${o.port}（Telnet）` });
      // 请求服务器回显 + 双方启用 SGA + NAWS 窗口尺寸
      send(Buffer.from([IAC, DO, OPT_ECHO, IAC, WILL, OPT_SGA, IAC, DO, OPT_SGA, IAC, DO, OPT_NAWS]));
      sendNaws();
    });
    let firstData = false;
    sock.on('data', (chunk) => {
      if (!firstData) { firstData = true; sock.setTimeout(0); } // 收到首包后关闭空闲超时
      buf = Buffer.concat([buf, chunk]);
      const out = [];
      while (buf.length) {
        const i = buf.indexOf(IAC);
        if (i < 0) { out.push(buf); buf = Buffer.alloc(0); break; }
        if (i > 0) { out.push(buf.slice(0, i)); buf = buf.slice(i); }
        if (buf.length < 2) break;
        const cmd = buf[1];
        if (cmd === IAC) { out.push(Buffer.from([IAC])); buf = buf.slice(2); continue; }
        if (cmd === SB) {
          const j = buf.indexOf(Buffer.from([IAC, SE]), 2);
          if (j < 0) {
            // 畸形/恶意对端持续发 IAC SB 不收尾：滞留缓冲设上限，超限断链防内存无界增长
            if (buf.length > 64 * 1024) { finish('协议数据异常：子协商无结束符'); return; }
            break;
          }
          buf = buf.slice(j + 2);
          continue;
        }
        if (cmd === WILL || cmd === WONT || cmd === DO || cmd === DONT) {
          if (buf.length < 3) break;
          const opt = buf[2];
          if (cmd === WILL) {
            if (opt === OPT_ECHO) send(Buffer.from([IAC, DO, OPT_ECHO]));       // 服务器回显
            else if (opt === OPT_SGA) send(Buffer.from([IAC, DO, OPT_SGA]));
            else send(Buffer.from([IAC, DONT, opt]));
          } else if (cmd === DO) {
            if (opt === OPT_SGA) send(Buffer.from([IAC, WILL, OPT_SGA]));
            else send(Buffer.from([IAC, WONT, opt]));
          }
          buf = buf.slice(3);
          continue;
        }
        buf = buf.slice(2); // 其它命令（NOP 等）丢弃
      }
      if (out.length) {
        const plain = decoder.write(Buffer.concat(out));
        loginFeed(plain); // 自动登录应答先于 output 事件（monitor 侧无人值守，靠这里回填凭据）
        em.emit('output', plain);
      }
    });
    sock.on('timeout', () => {
      em.emit('status', { state: 'error', text: '连接超时' });
      finish('连接超时：请检查主机地址和端口是否可达');
    });
    sock.on('error', (err) => {
      em.emit('status', { state: 'error', text: err.message });
      finish('连接失败：' + err.message);
    });
    sock.on('close', () => finish('连接已关闭'));

    em.write = (data) => { if (!closed) send(Buffer.from(String(data), 'utf8')); };
    em.resize = (cols, rows) => {
      o.cols = cols; o.rows = rows;
      if (!closed && sock.readyState === 'open') sendNaws();
    };
    em._close = () => finish('closed');
    return em;
  }
}

module.exports = { ShellManager, cleanSftpRemotePath, sftpRemoteJoin, fmtSftpSize, makeDecoder, deploySegments, forbiddenHit, warnHit, selfLockHit, aiConfirmHit };
