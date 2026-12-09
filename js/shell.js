// @ts-check
/* NetTopo Web Shell —— SSH / Telnet 会话管理（主进程，纯 Node，不依赖 Electron）
 * 由 electron-main.js 通过 IPC 桥接给渲染层；也可在 Node 测试中直接使用。
 */
'use strict';
const { EventEmitter } = require('events');
const fs = require('fs');
const path = require('path');
const { maskSecrets: maskSecretLine, maskExactSecrets, stripAnsiOsc } = require('./config-deploy.js');

const utils = require('./shell-utils.js');
const { SHELL_LOG_MAX_BYTES, WEBLOG_KEEP_DAYS, MAX_UI_SESSIONS, forbiddenHit, warnHit, selfLockHit,
        sanitizeLogName, fpQueueKeyOf, logStamp, logDateDir } = utils;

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
  /** @returns {any} */
  _sftpOf(...args) { throw new Error('由 shell-sftp-methods.js / shell-transports.js 注入'); }
  /** @returns {any} */
  sftpList(...args) { throw new Error('由 shell-sftp-methods.js / shell-transports.js 注入'); }
  /** @returns {any} */
  sftpMkdir(...args) { throw new Error('由 shell-sftp-methods.js / shell-transports.js 注入'); }
  /** @returns {any} */
  sftpRemove(...args) { throw new Error('由 shell-sftp-methods.js / shell-transports.js 注入'); }
  /** @returns {any} */
  sftpRename(...args) { throw new Error('由 shell-sftp-methods.js / shell-transports.js 注入'); }
  /** @returns {any} */
  sftpDownload(...args) { throw new Error('由 shell-sftp-methods.js / shell-transports.js 注入'); }
  /** @returns {any} */
  sftpUpload(...args) { throw new Error('由 shell-sftp-methods.js / shell-transports.js 注入'); }
  /** @returns {any} */
  _ssh(...args) { throw new Error('由 shell-sftp-methods.js / shell-transports.js 注入'); }
  /** @returns {any} */
  _telnet(...args) { throw new Error('由 shell-sftp-methods.js / shell-transports.js 注入'); }
  /** 独立会话逐条命令采集（实现见 shell-one-shot.js） @param {any} opts @returns {any} */
  runOneShot(opts) { throw new Error('由 shell-one-shot.js 注入'); }
  /** 配置变更下发（实现见 shell-deploy-run.js） @param {any} opts @returns {any} */
  runDeploy(opts) { throw new Error('由 shell-deploy-run.js 注入'); }
}
require('./shell-sftp-methods.js')(ShellManager);
require('./shell-transports.js')(ShellManager);
require('./shell-one-shot.js')(ShellManager);
require('./shell-deploy-run.js')(ShellManager);

module.exports = {
  ShellManager,
  cleanSftpRemotePath: utils.cleanSftpRemotePath,
  sftpRemoteJoin: utils.sftpRemoteJoin,
  fmtSftpSize: utils.fmtSftpSize,
  makeDecoder: utils.makeDecoder,
  deploySegments: utils.deploySegments,
  forbiddenHit: utils.forbiddenHit,
  warnHit: utils.warnHit,
  selfLockHit: utils.selfLockHit,
  aiConfirmHit: utils.aiConfirmHit
};

