// @ts-check
/* NetTopo 内置 FTP 服务器 —— 主进程纯 Node 模块（不依赖 Electron）
 * 用途：局域网设备执行 copy running-config ftp://<用户名>:<密码>@<本机IP>/<文件名> 时接收配置文件落盘，
 *       或供运维下载（RETR）/浏览（LIST）已接收的文件。
 * 实现 RFC 959 最小服务端子集：USER/PASS 认证、TYPE/STRU/MODE、PASV/EPSV/PORT 数据通道、
 *       STOR/RETR/LIST/NLST/SIZE/MDTM/PWD/CWD/CDUP/MKD/DELE/NOOP/QUIT/ABOR/REST(0)，FEAT/OPTS UTF8。
 * 设计要点：
 *   - 单账号认证（面板配置用户名/密码），连续失败 5 次断开
 *   - 全部文件操作锁定在 rootDir 内（虚拟路径白名单解析，拒 ..、盘符、分隔符注入），杜绝穿越
 *   - 被动模式端口范围可配（默认随机高位端口）；PORT 主动模式同支持（部分设备默认主动）
 *   - 单文件大小上限 maxFileSize，超限以 552 中止并删除半截文件；空闲超时 421 断开
 * 可在 Node 测试中直接使用。
 */
'use strict';
const fs = require('fs');
const path = require('path');
const net = require('net');
const crypto = require('crypto');
const { EventEmitter } = require('events');
const { DiskQuota } = require('./disk-quota.js');

const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
const DATA_CONN_TIMEOUT_MS = 30000; // 数据通道建立等待上限
// .part 临时名单调序号：pid+毫秒时间戳在并发同名传输（两控制连接 STOR 同名）同毫秒时会撞名
let svcTmpSeq = 0;
/** 定长字符串常量时间比较（口令/用户名比对不做早退，消除基于前缀匹配耗时的侧信道） */
function timingSafeStrEq(a, b) {
  const ba = Buffer.from(String(a == null ? '' : a), 'utf8');
  const bb = Buffer.from(String(b == null ? '' : b), 'utf8');
  if (ba.length !== bb.length) return false;
  return crypto.timingSafeEqual(ba, bb);
}
const MAX_CMD_LEN = 2048;           // 单条命令长度上限（防滥用）
const MAX_WRITE_BACKLOG = 1024 * 1024; // 控制通道写积压上限（客户端只发不读时防用户态缓冲无界膨胀）
const MAX_CMD_PER_SEC = 300;        // 单连接命令速率上限（防命令洪泛以响应行放大内存）
const AUTH_FAIL_WINDOW_MS = 10 * 60 * 1000; // 认证失败计数窗口
const AUTH_FAIL_BAN_AFTER = 15;     // 窗口内失败达到该次数即封禁来源 IP
const BAN_MS = 10 * 60 * 1000;      // 封禁时长
const MAX_BANS = 500;               // 封禁表上限（防海量伪造源 IP 撑表）
const MAX_FAILS = 1000;             // 认证失败计数表上限（同上，按插入序淘汰最旧）
const MAX_CONNS_PER_IP = 2;         // 单来源并发控制连接上限（防一台主机占满全部会话槽位）
const DEFAULT_FTP_QUOTA_BYTES = 1024 * 1024 * 1024; // 收件目录总字节配额（与 Syslog/Trap 同口径：默认 1GB）

const pad2 = (n) => String(n).padStart(2, '0');

/** 虚拟路径 → rootDir 内的真实路径。非法（穿越/盘符/分隔符注入/控制字符）返回 null */
function resolveWithin(rootDir, vpath) {
  let p = String(vpath == null ? '' : vpath).trim();
  // RFC 959 允许 PWD/CWD 回复带引号，个别客户端 STOR 参数也可能带引号：剥掉
  if (p.startsWith('"') && p.endsWith('"') && p.length >= 2) p = p.slice(1, -1);
  const segs = [];
  for (const raw of p.split('/')) {
    const s = raw.trim();
    if (!s || s === '.') continue;
    if (s === '..' || s.indexOf('\\') >= 0 || s.indexOf(':') >= 0 || s.indexOf('\0') >= 0) return null;
    // 控制字符拒收（Windows CreateFileW 拒绝，Linux 下会创建出含 CR 等的怪文件名并经 LIST 注入裸 CR）；
    // 尾部点/空格剥除（Win32 路径规范化会吞掉，导致与预期文件名静默碰撞）
    if (/[\u0000-\u001f\u007f]/.test(s)) return null;
    const clean = s.replace(/[. ]+$/, '');
    if (!clean) return null;
    segs.push(clean);
  }
  const root = path.resolve(rootDir);
  const full = segs.length ? path.resolve(root, ...segs) : root;
  if (full !== root && !full.startsWith(root + path.sep)) return null;
  return full;
}

/** 数据连接就绪的包装：PASV 等待对端连入 / PORT 主动连出 */
class DataLink {
  constructor(conn, isPasv) {
    this.conn = conn;   // net.Server（PASV）或目标地址（PORT）
    this.isPasv = isPasv;
  }
}

class FtpConnection {
  constructor(server, socket) {
    this.server = server;
    this.sock = socket;
    this.buf = Buffer.alloc(0);
    this.authed = false;
    this.pendingUser = '';
    this.failCount = 0;
    this.utf8 = false;
    this.cwd = '';                 // 相对 rootDir 的虚拟目录（'' = '/'）
    this.type = 'I';
    this.pasvSrv = null;           // 待用的被动监听
    this.pasvSockPromise = null;
    this.portAddr = null;          // PORT 目标 {host,port}
    this.busy = false;             // 传输进行中（ABOR 用）
    this.closed = false;
    this.idleTimer = null;
    this.lastCmdAt = Date.now();
    this._rateWin = Date.now();    // 命令速率窗口
    this._rateCount = 0;
  }

  reply(a, b) {
    if (this.closed) return;
    const line = b == null ? String(a) : (a + ' ' + b);
    try { this.sock.write(line + '\r\n'); } catch (e) { /* ignore */ }
  }

  _bumpIdle() {
    if (this.idleTimer) clearTimeout(this.idleTimer);
    // 未认证连接用更短的独立超时：默认 10 分钟空闲窗口下，任意 LAN 主机开满会话槽位后
    // 什么都不发就能长期占位，真实设备的 copy 命令持续被 421 拒绝
    const ms = this.authed ? this.server.idleTimeoutMs : Math.min(30000, this.server.idleTimeoutMs);
    this.idleTimer = setTimeout(() => {
      this.reply('421 空闲超时，连接关闭。');
      this.destroy();
    }, ms);
    this.idleTimer.unref();
  }

  start() {
    this._bumpIdle();
    this.reply('220 NetTopo FTP 服务就绪。');
    this.sock.on('data', (d) => this._onData(d));
    this.sock.on('error', () => this.destroy());
    this.sock.on('close', () => this.destroy());
  }

  destroy() {
    if (this.closed) return;
    this.closed = true;
    if (this.idleTimer) { clearTimeout(this.idleTimer); this.idleTimer = null; }
    this._closePasv();
    try { this.sock.destroy(); } catch (e) { /* ignore */ }
    this.server._connClosed(this);
  }

  _closePasv() {
    if (this.pasvSrv) { try { this.pasvSrv.close(); } catch (e) { /* ignore */ } this.pasvSrv = null; }
    if (this.pasvPending && this.pasvPending.sock) { try { this.pasvPending.sock.destroy(); } catch (e) { /* ignore */ } }
    this.pasvPending = null;
    // 已接受、正在传输的数据连接不归 pasvPending 管（accept 后即置 null）：
    // 服务端断开（421/QUIT/stop）不销毁它会造成半开连接泄漏，STOR 收尾回调永不触发
    if (this._activeData) { try { this._activeData.destroy(); } catch (e) { /* ignore */ } this._activeData = null; }
  }

  _onData(d) {
    this.buf = Buffer.concat([this.buf, d]);
    if (this.buf.length > 64 * 1024) { this.reply('500 命令过长。'); this.destroy(); return; }
    let idx;
    while ((idx = this.buf.indexOf(0x0a)) >= 0) {
      const line = this.buf.slice(0, idx).toString('utf8').replace(/\r$/, '');
      this.buf = this.buf.slice(idx + 1);
      if (line.length > MAX_CMD_LEN) { this.reply('500 命令过长。'); continue; }
      // 命令洪泛防护：每条命令至少回一行（约 10 倍放大），客户端只发不读时内核缓冲满后
      // Node 用户态写缓冲无界增长——写积压超限或速率超限直接断开，不给回复
      if (this.sock.writableLength > MAX_WRITE_BACKLOG) { this.destroy(); return; }
      const now = Date.now();
      if (now - this._rateWin >= 1000) { this._rateWin = now; this._rateCount = 0; }
      if (++this._rateCount > MAX_CMD_PER_SEC) { this.destroy(); return; }
      this._dispatch(line);
      if (this.closed) return;
    }
  }

  _vpath(arg) {
    // 参数可能是绝对 /name、相对 name 或带子目录 a/b/name：一律折算到 cwd 下
    let p = String(arg == null ? '' : arg).trim();
    if (p.startsWith('/')) return resolveWithin(this.server.rootDir, p);
    return resolveWithin(this.server.rootDir, (this.cwd ? this.cwd + '/' : '') + p);
  }

  _dispatch(line) {
    this._bumpIdle();
    const sp = line.indexOf(' ');
    const cmd = (sp < 0 ? line : line.slice(0, sp)).toUpperCase();
    const arg = sp < 0 ? '' : line.slice(sp + 1).trim();
    switch (cmd) {
      case 'USER': this._cmdUser(arg); break;
      case 'PASS': this._cmdPass(arg); break;
      case 'AUTH': this.reply('502 不支持。'); break;
      case 'SYST': this.reply('215 UNIX Type: L8'); break;
      case 'FEAT': this.reply('211-Features:\r\n UTF8\r\n SIZE\r\n MDTM\r\n REST STREAM\r\n PASV\r\n EPSV\r\n TVFS\r\n211 End'); break;
      case 'OPTS':
        if (/^UTF8\s+ON$/i.test(arg)) { this.utf8 = true; this.reply('200 Always in UTF-8 mode.'); }
        else this.reply('504 不支持的选项。');
        break;
      case 'TYPE': {
        // RFC 959 参数大小写不敏感（嵌入式设备常发小写 type i）
        const t = arg.toUpperCase();
        if (t === 'I' || t === 'A' || t === 'L 8') { this.type = t === 'I' ? 'I' : 'A'; this.reply('200 切换到 ' + (this.type === 'I' ? '二进制' : 'ASCII') + '模式。'); }
        else this.reply('504 不支持的 TYPE。');
        break;
      }
      case 'STRU': this.reply(arg.toUpperCase() === 'F' ? '200 OK.' : '504 仅支持 F。'); break;
      case 'MODE': this.reply(arg.toUpperCase() === 'S' ? '200 OK.' : '504 仅支持 S。'); break;
      case 'PWD': {
        // RFC 959：路径内的双引号须加倍转义，否则严格客户端解析 257 回复失败
        const p = (this.cwd ? '/' + this.cwd : '/').replace(/"/g, '""');
        this.reply('257 "' + p + '" 是当前目录。');
        break;
      }
      case 'CWD': this._cmdCwd(arg); break;
      case 'CDUP': this._cmdCwd('..'); break;
      case 'NOOP': this.reply('200 NOOP OK.'); break;
      case 'QUIT': this.reply('221 再见。'); this.destroy(); break;
      case 'ABOR': {
        // 传输进行中：置中止标志并销毁数据连接——close 收尾按 426 处理（清 .part，不入库不广播）；
        // 无传输如实回 225。此前对进行中的传输谎报「没有传输」，设备 ABOR 后停发并 FIN，
        // 半截文件仍走正常收尾入库
        if (this.busy && this._activeData) {
          this._dataAbort = true;
          try { this._activeData.destroy(); } catch (e) { /* ignore */ }
        } else this.reply('225 没有正在进行的传输。');
        break;
      }
      // 数据传输类命令在 busy 时一律拒绝：放行会在传输中销毁/替换数据连接（_closePasv），
      // 半截文件被当完整传输 rename 入库并广播「已接收」——正是 STOR 收尾防护要防的场景
      case 'PASV': if (this.busy) { this.reply('425 传输进行中。'); break; } this._cmdPasv(); break;
      case 'EPSV': if (this.busy) { this.reply('425 传输进行中。'); break; } this._cmdEpsv(); break;
      case 'PORT': if (this.busy) { this.reply('425 传输进行中。'); break; } this._cmdPort(arg); break;
      case 'STOR': if (this.busy) { this.reply('425 传输进行中。'); break; } this._cmdStor(arg); break;
      case 'RETR': if (this.busy) { this.reply('425 传输进行中。'); break; } this._cmdRetr(arg); break;
      case 'LIST': if (this.busy) { this.reply('425 传输进行中。'); break; } this._cmdList(arg, true); break;
      case 'NLST': if (this.busy) { this.reply('425 传输进行中。'); break; } this._cmdList(arg, false); break;
      case 'SIZE': this._cmdSize(arg); break;
      case 'MDTM': this._cmdMdtm(arg); break;
      case 'MKD': case 'XMKD': this._cmdMkd(arg); break;
      case 'DELE': this._cmdDele(arg); break;
      case 'RMD': this._cmdRmd(arg); break;
      case 'REST': this.reply(/^[0-9]+$/.test(arg) && parseInt(arg, 10) === 0 ? '350 重新从 0 开始。' : '504 仅支持 REST 0。'); break;
      case 'STAT': this.reply('211-NetTopo FTP\r\n211 结束'); break;
      case 'HELP': this.reply('214 站点命令：USER PASS TYPE PASV PORT STOR RETR LIST SIZE QUIT'); break;
      default: this.reply('500 未知命令。');
    }
  }

  _cmdUser(arg) {
    if (!arg) { this.reply('501 参数缺失。'); return; }
    this.pendingUser = arg;
    this.reply('331 请输入密码。');
  }

  _cmdPass(arg) {
    if (!this.pendingUser) { this.reply('503 请先 USER。'); return; }
    if (timingSafeStrEq(this.pendingUser, this.server.username) && timingSafeStrEq(String(arg), this.server.password)) {
      this.authed = true;
      this.failCount = 0;
      this.reply('230 登录成功。');
    } else {
      // 失败计数既按连接（5 次断开）也按来源 IP（窗口内累计 15 次封禁 10 分钟）：重连绕过连接级计数时仍有 IP 级防线
      const peerIp = (this.sock.remoteAddress || '').replace(/^::ffff:/, '');
      this.server._noteAuthFail(peerIp);
      if (++this.failCount >= 5) { this.reply('530 登录失败次数过多。'); this.destroy(); return; }
      this.reply('530 登录失败：用户名或密码错误。');
    }
    this.pendingUser = '';
  }

  _requireAuth() {
    if (this.authed) return true;
    this.reply('530 请先登录。');
    return false;
  }

  _cmdCwd(arg) {
    if (!this._requireAuth()) return;
    let target;
    if (arg === '..') {
      const segs = this.cwd ? this.cwd.split('/') : [];
      segs.pop();
      target = segs.join('/');
      this.cwd = target;
      this.reply('250 目录已切换。');
      return;
    }
    const full = this._vpath(arg);
    if (!full) { this.reply('550 路径非法。'); return; }
    try {
      const st = fs.lstatSync(full);
      if (!st.isDirectory() || st.isSymbolicLink()) throw new Error();
      const root = path.resolve(this.server.rootDir);
      this.cwd = full === root ? '' : full.slice(root.length + 1).split(path.sep).join('/');
      this.reply('250 目录已切换。');
    } catch (e) { this.reply('550 目录不存在。'); }
  }

  /** 建立被动监听（本轮传输有效；范围端口占用时依次向后轮询，全部占用降级随机端口）。
   *  连接监听器必须在 listen 的同时就挂好：客户端收到 227 后可能立刻连入，
   *  若此时还没有 'connection' 监听，Node 会直接销毁已接受的连接（net.Server 语义）。 */
  _makePasv() {
    this._closePasv();
    const srv = net.createServer();
    this.pasvSrv = srv;
    this.pasvPending = { sock: null, resolve: null, timer: null }; // 对端连入 / STOR-RETR 消费，二者先到先得
    const ctrlPeer = ((this.sock && this.sock.remoteAddress) || '').replace(/^::ffff:/, '');
    srv.on('connection', (s) => {
      // 数据连接必须与控制连接同源：第三方在 PASV 窗口内（最长 30s）抢先连入可窃取下载内容
      // 或顶替上传注入伪造配置。不符直接销毁并继续监听，等真实对端（直至超时/关闭）
      const remote = ((s.remoteAddress || '')).replace(/^::ffff:/, '');
      if (!ctrlPeer || !remote || remote !== ctrlPeer) { try { s.destroy(); } catch (e) { /* ignore */ } return; }
      try { srv.close(); } catch (e) { /* ignore */ }
      this.pasvSrv = null;
      const p = this.pasvPending;
      if (!p) { try { s.destroy(); } catch (e) { /* ignore */ } return; }
      clearTimeout(p.timer);
      if (p.resolve) { this.pasvPending = null; p.resolve(s); }
      else p.sock = s; // STOR/RETR 还没来：先持有这条连入（this.pasvPending 保持指向 p）
    });
    const tryListen = (port) => new Promise((resolve) => {
      if (this.closed) return resolve(false);
      // 每次尝试前清掉上一轮的监听器：onErr 分支不移除 once('listening', onOk)，
      // 端口冲突时同一个 server 上会累积 onOk，成功后再叠加持久 error 监听（MaxListeners 警告 + 重复 closePasv）
      srv.removeAllListeners('listening');
      srv.removeAllListeners('error');
      const onErr = () => resolve(false);
      const onOk = () => {
        srv.removeListener('error', onErr);
        // listening 成功后须保留持久 error 监听：accept 失败（EMFILE/ENOBUFS 等）会向 server 实例
        // emit 'error'，无监听即未捕获异常直接崩掉整个主进程
        srv.on('error', () => this._closePasv());
        resolve(true);
      };
      srv.once('error', onErr);
      srv.once('listening', onOk);
      // PASV 数据通道绑定控制连接的本端地址（多地址监听时与客户端实际到达路径一致，
      // 同源校验与 PASV 应答地址天然对齐）
      try { srv.listen(port, this._advertisedIp()); }
      catch (e) { srv.removeListener('error', onErr); srv.removeListener('listening', onOk); resolve(false); }
    });
    const range = this.server.pasvRange();
    return (async () => {
      for (let i = 0; i < range.count; i++) {
        if (await tryListen(range.min + ((range.next + i) % range.count))) { const a = srv.address(); return a && typeof a === 'object' ? a.port : null; }
      }
      if (await tryListen(0)) { const a = srv.address(); return a && typeof a === 'object' ? a.port : null; }
      this._closePasv();
      return null;
    })();
  }

  _advertisedIp() {
    let ip = this.sock.localAddress || '127.0.0.1';
    if (ip.startsWith('::ffff:')) ip = ip.slice(7);
    if (ip === '::1') ip = '127.0.0.1';
    return ip;
  }

  _cmdPasv() {
    if (!this._requireAuth()) return;
    this._makePasv().then((port) => {
      if (this.closed || !port) { this.reply('425 无法建立数据连接。'); return; }
      const ip = this._advertisedIp();
      const quads = ip.split('.').map(Number);
      if (quads.length !== 4 || quads.some(q => !Number.isInteger(q) || q < 0 || q > 255)) {
        this.reply('425 无法通告数据连接地址。');
        this._closePasv();
        return;
      }
      this.portAddr = null;
      this.reply('227 进入被动模式 (' + quads.join(',') + ',' + Math.floor(port / 256) + ',' + (port % 256) + ')。');
    });
  }

  _cmdEpsv() {
    if (!this._requireAuth()) return;
    this._makePasv().then((port) => {
      if (this.closed || !port) { this.reply('425 无法建立数据连接。'); return; }
      this.portAddr = null;
      this.reply('229 进入扩展被动模式 (|||' + port + '|)');
    });
  }

  _cmdPort(arg) {
    if (!this._requireAuth()) return;
    const parts = String(arg || '').split(',').map(s => parseInt(s, 10));
    if (parts.length !== 6 || parts.some(n => !Number.isInteger(n) || n < 0 || n > 255)) {
      this.reply('501 PORT 参数非法。');
      return;
    }
    // 防 FTP 反弹：PORT 目标必须与控制连接对端同源，否则认证后的客户端可借本服务
    // 向任意第三方 host:port 收发流量（内网端口探测面）
    const host = parts.slice(0, 4).join('.');
    const peerIp = (this.sock.remoteAddress || '').replace(/^::ffff:/, '');
    if (host !== peerIp) { this.reply('501 PORT 目标地址与控制连接来源不一致。'); return; }
    this._closePasv();
    this.portAddr = { host, port: parts[4] * 256 + parts[5] };
    this.reply('200 PORT 命令成功。');
  }

  /** 取一条可用的数据 socket（PASV：等对端连入或复用已连入的；PORT：主动连出）。
   *  登记活动连接：已接受的数据连接不归 pasvPending 管（accept 后即置 null），
   *  destroy/_closePasv 须一并销毁，否则服务端断开时半开泄漏、传输收尾回调永不触发 */
  _openData() {
    return this._openDataRaw().then((sock) => {
      if (sock) {
        // 控制连接已断开（PORT 在途 connect 场景）：立即销毁并视为失败——设为 _activeData 后
        // 无人再销毁（destroy/_closePasv 看不见已断控制连接上的登记），对端不 FIN 即永久泄漏 fd
        if (this.closed) { try { sock.destroy(); } catch (e) { /* ignore */ } return null; }
        this._activeData = sock;
        sock.on('close', () => { if (this._activeData === sock) this._activeData = null; });
      }
      return sock;
    });
  }

  _openDataRaw() {
    if (this.pasvPending || this.pasvSrv) {
      const p = this.pasvPending;
      if (p && p.sock) { this.pasvPending = null; return Promise.resolve(p.sock); }
      if (p && p.resolve) return Promise.resolve(null); // 已有人在等：不该发生（单命令串行）
      if (!p) return Promise.resolve(null);
      return new Promise((resolve) => {
        p.resolve = resolve;
        p.timer = setTimeout(() => {
          const cur = this.pasvPending;
          if (cur === p) { this.pasvPending = null; this._closePasv(); }
          resolve(null);
        }, DATA_CONN_TIMEOUT_MS);
      });
    }
    if (this.portAddr) {
      const addr = this.portAddr;
      this.portAddr = null;
      return new Promise((resolve) => {
        const s = net.connect(addr.port, addr.host);
        const t = setTimeout(() => { s.destroy(); resolve(null); }, DATA_CONN_TIMEOUT_MS);
        s.once('connect', () => { clearTimeout(t); resolve(s); });
        s.once('error', () => { clearTimeout(t); resolve(null); });
      });
    }
    return Promise.resolve(null);
  }

  _cmdStor(arg) {
    if (!this._requireAuth()) return;
    const full = this._vpath(arg);
    if (!full) { this.reply('550 路径非法。'); return; }
    const name = path.basename(full);
    try {
      fs.mkdirSync(path.dirname(full), { recursive: true });
      const st = fs.lstatSync(full);
      if (st.isDirectory()) { this.reply('550 目标是目录。'); return; }
      if (!this.server.overwrite) { this.reply('550 文件已存在（未开启覆盖）。'); return; }
    } catch (e) { /* 不存在：正常 */ }
    const peerIp = this.sock.remoteAddress ? this.sock.remoteAddress.replace(/^::ffff:/, '') : '';
    this.reply('150 准备接收数据。');
    this.busy = true;
    this._openData().then((dataSock) => {
      if (this.closed || !dataSock) { this.reply('425 数据连接建立失败。'); this.busy = false; return; }
      const tmp = full + '.part-' + process.pid + '-' + Date.now() + '-' + (svcTmpSeq++);
      const ws = fs.createWriteStream(tmp, { flags: 'w' });
      let size = 0;
      let failed = false;
      const bail = (code, msg) => {
        if (failed) return;
        failed = true;
        try { ws.destroy(); } catch (e) { /* ignore */ }
        try { dataSock.destroy(); } catch (e) { /* ignore */ }
        try { fs.unlinkSync(tmp); } catch (e) { /* ignore */ }
        this.reply(code, msg);
        this.busy = false;
      };
      // 写流异步错误（磁盘满/临时文件被锁）必须挂监听：无监听的 error 事件会崩掉主进程，
      // 且 Node 的 end 回调在流出错时仍会触发——不带 failed 门卫会把半截文件 rename 成成品
      ws.on('error', () => bail(451, '写入目标文件失败。'));
      dataSock.on('data', (chunk) => {
        this._bumpIdle(); // 数据传输期没有控制命令，空闲超时不能掐断慢速大文件
        size += chunk.length;
        if (size > this.server.maxFileSize) { bail(552, '超出单文件大小上限，传输中止。'); return; }
        // 写背压：慢盘/网络盘上 write 返回 false 表示内核缓冲已满，此时必须暂停数据连接，
        // 否则用户态写队列无界堆积（maxFileSize × 并发会话，默认 64MB × 4 ≈ 256MB 常驻内存，
        // 与同机 Electron 渲染进程抢内存）。Syslog/Trap 侧已是同款处理（见各自 _write 分支）。
        if (!ws.write(chunk)) dataSock.pause();
      });
      ws.on('drain', () => { try { dataSock.resume(); } catch (e) { /* 连接可能已关闭 */ } });
      dataSock.on('error', () => bail(426, '数据连接异常，传输中止。'));
      dataSock.on('close', (hadErr) => {
        if (failed) return;
        // 服务端主动断开（421 空闲超时/QUIT/服务 stop）经 destroy() 产生的 close 同样是 hadErr=false，
        // 与客户端正常 FIN 无法区分——若不拦截，半截传输会被当完整收尾 rename 入库并广播「已接收」；
        // ABOR 中止同此口径；bail 负责清理 .part 临时文件（reply 对已关闭连接自动跳过）
        if (this.closed || this._dataAbort) { this._dataAbort = false; bail(426, '传输中止：连接已关闭。'); return; }
        if (hadErr) { bail(426, '数据连接异常关闭。'); return; }
        ws.end(() => {
          if (failed) return;
          if (this.closed) { try { fs.unlinkSync(tmp); } catch (e) { /* ignore */ } this.busy = false; return; }
          // 覆盖语义复核：存在性检查在 STOR 时执行，rename 无条件覆盖——传输窗口内被并发
          // 创建的同名文件会被静默顶替。复核不能消除 TOCTOU，但把窗口缩到毫秒级
          let oldSize = 0;
          try { const st0 = fs.lstatSync(full); if (st0.isFile()) oldSize = st0.size || 0; } catch (e) { /* 不存在 */ }
          if (!this.server.overwrite) {
            try { fs.lstatSync(full); bail(550, '文件已存在（未开启覆盖）。'); return; }
            catch (e) { /* 不存在：继续 rename */ }
          }
          // 全库字节配额（实扫+增量记账）：覆盖同名文件时只计增量
          if (this.server.quota.usedBytes + size - oldSize > this.server.quota.maxBytes) {
            bail(552, '服务端收件目录容量配额已满，传输中止（请清理旧文件）。');
            return;
          }
          try { fs.renameSync(tmp, full); } catch (e) { bail(451, '写入目标文件失败。'); return; }
          this.server.quota.release(oldSize);
          this.server.quota.check(size);
          this.server.stats.rxFiles++;
          this.server.stats.rxBytes += size;
          this.reply('226 传输完成（' + size + ' 字节）。');
          this.busy = false;
          this.server.emit('file', { svc: 'ftp', ip: peerIp, name, size, path: full, op: 'stor' });
        });
      });
    });
  }

  _cmdRetr(arg) {
    if (!this._requireAuth()) return;
    const full = this._vpath(arg);
    if (!full) { this.reply('550 路径非法。'); return; }
    let st;
    try {
      st = fs.lstatSync(full);
      if (!st.isFile() || st.isSymbolicLink()) throw new Error();
    } catch (e) { this.reply('550 文件不存在。'); return; }
    this.reply('150 准备发送数据。');
    this.busy = true;
    this._openData().then((dataSock) => {
      if (this.closed || !dataSock) { this.reply('425 数据连接建立失败。'); this.busy = false; return; }
      // 按 RETR 开始时的大小读取，最后一块无需再等待一次异步 EOF 探测。
      const rs = fs.createReadStream(full, st.size ? { end: st.size - 1 } : {});
      let failed = false;
      rs.on('data', () => this._bumpIdle()); // 下载传输期同样不能被空闲超时掐断
      rs.on('error', () => { if (!failed) { failed = true; this.reply('451 读取文件失败。'); try { dataSock.destroy(); } catch (e) { /* ignore */ } this.busy = false; } });
      dataSock.on('error', () => { if (!failed) { failed = true; try { rs.destroy(); } catch (e) { /* ignore */ } this.reply(426, '数据连接异常，传输中止。'); this.busy = false; } });
      dataSock.on('close', (hadErr) => {
        if (failed) return;
        // curl 根据 SIZE 收齐字节后可以先关闭数据连接，此时读流的 end 事件可能还在排队。
        // 同时核对文件读取量、套接字发送量和待写队列，提前关闭或文件截短仍返回 426。
        if (this._dataAbort) { this._dataAbort = false; try { rs.destroy(); } catch (e) { /* ignore */ } this.busy = false; return; } // ABOR 中止：不得回 226 传输完成
        const complete = rs.bytesRead === st.size && dataSock.bytesWritten === st.size &&
          dataSock.writableLength === 0 && (st.size > 0 || rs.readableEnded);
        if (!complete || this.closed || hadErr) {
          try { rs.destroy(); } catch (e) { /* ignore */ }
          this.reply(426, '传输连接提前关闭，传输中止。'); // reply 对已断开的控制连接自动跳过
          this.busy = false;
          return;
        }
        if (!rs.readableEnded) rs.destroy();
        this.reply('226 传输完成。');
        this.busy = false;
        this.server.stats.txFiles++;
      });
      rs.pipe(dataSock);
    });
  }

  _cmdList(arg, long) {
    if (!this._requireAuth()) return;
    // 忽略 -a/-l 之类开关参数
    const p = String(arg || '').replace(/^-\w*\s*/, '').trim();
    const full = p ? this._vpath(p) : this._vpath(this.cwd || '/');
    if (!full) { this.reply('550 路径非法。'); return; }
    let names = [];
    try { names = fs.readdirSync(full); } catch (e) { this.reply('550 目录不存在。'); return; }
    const lines = [];
    for (const n of names.slice(0, 500)) {
      if (n.endsWith('.part') || n.includes('.part-')) continue;
      let st;
      try { st = fs.lstatSync(path.join(full, n)); } catch (e) { continue; }
      if (st.isSymbolicLink()) continue;
      if (!long) { lines.push(n); continue; }
      const d = new Date(st.mtimeMs);
      const dateStr = MONTHS[d.getMonth()] + ' ' + pad2(d.getDate()) + ' ' + pad2(d.getHours()) + ':' + pad2(d.getMinutes());
      const perm = st.isDirectory() ? 'drwxr-xr-x' : '-rw-r--r--';
      lines.push(perm + ' 1 nettopo nettopo ' + String(st.size).padStart(12) + ' ' + dateStr + ' ' + n);
    }
    this.reply('150 这里是目录列表。');
    this.busy = true;
    this._openData().then((dataSock) => {
      if (this.closed || !dataSock) { this.reply('425 数据连接建立失败。'); this.busy = false; return; }
      dataSock.end(lines.length ? lines.join('\r\n') + '\r\n' : '');
      dataSock.on('close', () => {
        if (this._dataAbort) { this._dataAbort = false; this.busy = false; return; } // ABOR 中止
        if (!this.closed) { this.reply('226 目录列表发送完成。'); this.busy = false; }
      });
      dataSock.on('error', () => { if (!this.closed) { this.reply(426, '数据连接异常。'); this.busy = false; } });
    });
  }

  _cmdSize(arg) {
    if (!this._requireAuth()) return;
    const full = this._vpath(arg);
    if (!full) { this.reply('550 路径非法。'); return; }
    try {
      const st = fs.lstatSync(full);
      if (!st.isFile() || st.isSymbolicLink()) throw new Error();
      this.reply('213 ' + st.size);
    } catch (e) { this.reply('550 文件不存在。'); }
  }

  _cmdMdtm(arg) {
    if (!this._requireAuth()) return;
    const full = this._vpath(arg);
    if (!full) { this.reply('550 路径非法。'); return; }
    try {
      const st = fs.lstatSync(full);
      if (!st.isFile() || st.isSymbolicLink()) throw new Error();
      const d = new Date(st.mtimeMs);
      this.reply('213 ' + d.getFullYear() + pad2(d.getMonth() + 1) + pad2(d.getDate()) + pad2(d.getHours()) + pad2(d.getMinutes()) + pad2(d.getSeconds()));
    } catch (e) { this.reply('550 文件不存在。'); }
  }

  _cmdMkd(arg) {
    if (!this._requireAuth()) return;
    const full = this._vpath(arg);
    if (!full) { this.reply('550 路径非法。'); return; }
    try { fs.mkdirSync(full, { recursive: false }); this.reply('257 目录已创建。'); }
    catch (e) { this.reply('550 无法创建目录。'); }
  }

  _cmdRmd(arg) {
    if (!this._requireAuth()) return;
    const full = this._vpath(arg);
    if (!full || full === path.resolve(this.server.rootDir)) { this.reply('550 路径非法。'); return; }
    try { fs.rmdirSync(full); this.reply('250 目录已删除。'); }
    catch (e) { this.reply('550 无法删除目录。'); }
  }

  _cmdDele(arg) {
    if (!this._requireAuth()) return;
    const full = this._vpath(arg);
    if (!full) { this.reply('550 路径非法。'); return; }
    try {
      const st = fs.lstatSync(full);
      if (!st.isFile() || st.isSymbolicLink()) throw new Error();
      fs.unlinkSync(full);
      this.server.quota.release(st.size || 0);
      this.reply('250 文件已删除。');
    } catch (e) { this.reply('550 删除失败：文件不存在或被占用。'); }
  }
}

class FtpServer extends EventEmitter {
  /** @param {Record<string, any>} opts */
  constructor(opts) {
    super();
    opts = opts || {};
    this.rootDir = opts.rootDir;
    this.username = String(opts.username || 'nettopo');
    this.password = String(opts.password == null ? 'nettopo' : opts.password);
    this.maxFileSize = Math.max(1024, Math.floor(Number(opts.maxFileSize) || 64 * 1024 * 1024));
    this.maxSessions = Math.max(1, Math.floor(Number(opts.maxSessions) || 4));
    // 收件目录总字节配额：五个内置服务里此前只有 FTP 没有全库上限，认证用户（口令与设备共享、
    // 可能泄露）可反复 STOR 大文件把 userData 所在盘写满。启动实扫校准，之后增删增量记账
    this.quota = new DiskQuota({ maxBytes: Math.max(1024 * 1024, Math.floor(Number(opts.maxTotalBytes) || DEFAULT_FTP_QUOTA_BYTES)) });
    try { this.quota.scan(this.rootDir); } catch (e) { /* 目录不存在时从 0 起算 */ }
    this.idleTimeoutMs = Math.max(10000, Math.floor(Number(opts.idleTimeoutMs) || 10 * 60 * 1000));
    this.overwrite = opts.overwrite !== false;
    this.pasvMin = Math.floor(Number(opts.pasvMin) || 0);
    this.pasvMax = Math.floor(Number(opts.pasvMax) || 0);
    this._pasvNext = 0;
    this.srvs = [];             // 控制 server（多选地址时同端口各绑一个）
    this.port = 0;
    this.running = false;
    this.lastError = '';
    this.conns = new Set();
    this.fails = new Map(); // ip -> { count, first }（认证失败计数，窗口内累计）
    this.bans = new Map();  // ip -> 封禁截止时间戳
    this.stats = { rxFiles: 0, rxBytes: 0, txFiles: 0, denied: 0 };
    try { fs.mkdirSync(this.rootDir, { recursive: true }); } catch (e) { /* start 时再报 */ }
  }

  /** 认证失败按来源 IP 计数：窗口内累计达阈值即封禁一段时间（重连绕过单连接 5 次上限的防线） */
  _noteAuthFail(ip) {
    if (!ip) return;
    const now = Date.now();
    let rec = this.fails.get(ip);
    if (!rec || now - rec.first > AUTH_FAIL_WINDOW_MS) { rec = { count: 0, first: now }; }
    rec.count++;
    this.fails.set(ip, rec);
    // fails 随「失败过的不同 IP 数」只增不减：海量伪造源可撑表，按插入序淘汰最旧（与 bans 同口径）
    if (this.fails.size > MAX_FAILS) { const k = this.fails.keys().next().value; if (k != null) this.fails.delete(k); }
    if (rec.count >= AUTH_FAIL_BAN_AFTER) {
      this.fails.delete(ip);
      if (this.bans.size >= MAX_BANS) { // 防海量伪造源 IP 撑表：清掉最早的封禁
        const firstKey = this.bans.keys().next().value;
        if (firstKey != null) this.bans.delete(firstKey);
      }
      this.bans.set(ip, now + BAN_MS);
    }
  }
  _isBanned(ip) {
    if (!ip) return false;
    const until = this.bans.get(ip);
    if (until == null) return false;
    if (until < Date.now()) { this.bans.delete(ip); return false; }
    return true;
  }

  /** 认证与限制项热更新（不重启监听） */
  setAuth(o) {
    o = o || {};
    if (typeof o.username === 'string' && o.username.trim()) this.username = o.username.trim().slice(0, 64);
    if (typeof o.password === 'string') this.password = o.password.slice(0, 64);
    if (typeof o.overwrite === 'boolean') this.overwrite = o.overwrite;
    if (Number.isFinite(Number(o.maxFileSize))) this.maxFileSize = Math.max(1024, Math.floor(Number(o.maxFileSize)));
  }

  pasvRange() {
    let min = this.pasvMin, max = this.pasvMax;
    if (!(min >= 1024 && max >= min && max - min <= 2000)) return { min: 0, count: 0, next: 0 };
    const count = max - min + 1;
    const next = (this._pasvNext++) % count;
    return { min, count, next };
  }

  /** 启动监听。hosts 为地址数组（同端口按地址各绑一个控制 server；缺省仅回环 127.0.0.1）。部分地址
   *  绑定失败（接口已下线等）不影响其余地址：失败清单写入 lastError；全部失败才返回 ok:false。
   *  PASV 数据通道绑定控制连接的本端地址（多地址下天然与客户端到达路径一致） */
  start(port, hosts) {
    if (this.running) return Promise.resolve({ ok: true, port: this.port });
    return new Promise((resolve) => {
      const list = (Array.isArray(hosts) ? hosts : [hosts]).map(h => String(h == null ? '' : h).trim()).filter(Boolean);
      // 未配置地址时缺省仅回环：FTP 明文口令 + 无加密传输，不默认暴露到全部网卡
      //（net-services 管理路径总会传入归一化后的地址列表，此回落只影响直接实例化）
      const want = list.length ? list : ['127.0.0.1'];
      const failures = [];
      const srvs = [];
      let realPort = 0;
      const finish = () => {
        if (!srvs.length) {
          this.running = false;
          this.lastError = failures.join('；');
          resolve({ ok: false, error: this._bindHint(this.lastError) });
          return;
        }
        this.srvs = srvs;
        this.port = realPort;
        this.running = true;
        this.lastError = failures.length ? ('部分地址监听失败：' + failures.join('；')) : '';
        resolve({ ok: true, port: this.port });
      };
      const bindOne = (i) => {
        if (i >= want.length) { finish(); return; }
        const h = want[i];
        const bindAddr = h === '0.0.0.0' ? '0.0.0.0' : h;
        const srv = net.createServer();
        let settled = false;
        const onErr = (err) => {
          if (settled) return;
          settled = true;
          try { srv.close(); } catch (e) { /* ignore */ }
          failures.push(h + '：' + String((err && err.message) || err));
          bindOne(i + 1);
        };
        srv.once('error', onErr);
        srv.maxConnections = Math.max(4, this.maxSessions + 16); // 内核层限流：超限连接排队而非耗尽句柄
        srv.listen(realPort || (port || 0), bindAddr, () => {
          if (settled) return;
          settled = true;
          srv.removeListener('error', onErr);
          if (!realPort) { const a = srv.address(); realPort = a && typeof a === 'object' ? a.port : realPort; } // port=0 时后续地址跟随首个实际端口
          srv.on('connection', (socket) => {
            const peerIp = (socket.remoteAddress || '').replace(/^::ffff:/, '');
            if (this._isBanned(peerIp)) {
              this.stats.denied++;
              try { socket.end('421 登录失败次数过多，来源已被临时拒绝。\r\n'); } catch (e) { /* ignore */ }
              return;
            }
            if (this.conns.size >= this.maxSessions) {
              this.stats.denied++;
              try { socket.end('421 连接数已达上限。\r\n'); } catch (e) { /* ignore */ }
              return;
            }
            // 单来源并发上限：不设的话一台主机开满全部会话槽位即可饿死真实设备
            let sameIp = 0;
            for (const c of this.conns) {
              const ip = (c.sock && c.sock.remoteAddress || '').replace(/^::ffff:/, '');
              if (ip && ip === peerIp) sameIp++;
            }
            if (sameIp >= MAX_CONNS_PER_IP) {
              this.stats.denied++;
              try { socket.end('421 同一来源连接数过多，请稍后重试。\r\n'); } catch (e) { /* ignore */ }
              return;
            }
            const conn = new FtpConnection(this, socket);
            this.conns.add(conn);
            conn.start();
          });
          // EMFILE/ENFILE（句柄耗尽）不整站停摆：句柄是进程级的，stop() 会拖垮使用方对其余
          // 服务的管理；只记错误，等连接自然回收后自愈
          srv.on('error', (err) => {
            this.lastError = String(err && err.message || err);
            const code = err && /** @type {any} */ (err).code;
            if (code === 'EMFILE' || code === 'ENFILE') return;
            this._dropSrv(srv);
          });
          srvs.push(srv);
          bindOne(i + 1);
        });
      };
      bindOne(0);
    });
  }

  /** 摘除一个控制 server（运行期错误，不触及已 accept 的连接——它们按会话生命周期回收） */
  _dropSrv(srv) {
    const i = this.srvs.indexOf(srv);
    if (i >= 0) this.srvs.splice(i, 1);
    try { srv.close(); } catch (e) { /* ignore */ }
    if (!this.srvs.length) this.running = false;
  }

  _bindHint(err) {
    const e = String(err || '');
    if (/EACCES|permission/i.test(e)) return '监听端口被系统拒绝（Linux 下 21 等特权端口需 root，请在面板改用高位端口）';
    if (/EADDRINUSE/i.test(e)) return '端口已被占用（其它 FTP 服务或本软件另一实例）';
    return e || '监听失败';
  }

  async stop() {
    this.running = false;
    for (const c of [...this.conns]) { try { c.destroy(); } catch (e) { /* ignore */ } }
    // 等待各 server 真正关闭（端口释放）再返回：只调 close() 不等待时，改监听配置后立刻
    // start() 在同一端口上可能 EADDRINUSE（Windows 上尤其明显）
    const waits = this.srvs.map((s) => new Promise((resolve) => {
      try { s.close(() => resolve()); } catch (e) { resolve(); }
      setTimeout(resolve, 1000).unref(); // 兜底：close 回调异常时不无限等待
    }));
    this.srvs = [];
    try { await Promise.all(waits); } catch (e) { /* ignore */ }
  }

  _connClosed(conn) { this.conns.delete(conn); }

  status() {
    return {
      running: this.running, port: this.port, error: this.lastError,
      addrs: this.srvs.map((s) => { try { return s.address().address; } catch (e) { return ''; } }).filter(Boolean),
      sessions: this.conns.size, rxFiles: this.stats.rxFiles, rxBytes: this.stats.rxBytes, denied: this.stats.denied
    };
  }
}

module.exports = { FtpServer, resolveWithin };
