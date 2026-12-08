// @ts-check
/* NetTopo 内置 Syslog 服务器 —— 主进程纯 Node 模块（不依赖 Electron）
 * 用途：局域网设备配置 logging host <本机IP>（Cisco）/ info-center loghost <本机IP>（华为/H3C）后，
 *       集中收集设备日志：按 来源主机/日期 归档落盘 + 内存环形缓冲供界面实时查看与关键字检索。
 * 实现：
 *   - UDP（RFC 3164 BSD syslog，也兼容 RFC 5424 头）与可选 TCP（RFC 6587，换行分隔 / 字节数 framing）
 *   - 消息解析：PRI(设施/严重级别) → RFC5424 → RFC3164 → 裸文本 三级回退；无时间戳用本机接收时间
 *   - 存储：<baseDir>/<主机名或来源IP>/<YYYY-MM-DD>.log，行格式「时间 [级别/设施] 主机 消息」
 *   - 防洪限速（每秒 maxPerSec 条，超出丢弃并计数）、按天滚动、过期清理（keepDays）
 *   - 日志告警：关键字 / 级别阈值命中发 alert 事件（同主机同规则冷却防风暴），setAlertRules 热更新
 *   - 目录/文件名全部白名单清洗 + 最终路径必须仍在 baseDir 内，杜绝穿越
 * 可在 Node 测试中直接使用。
 */
'use strict';
const fs = require('fs');
const path = require('path');
const net = require('net');
const dgram = require('dgram');
const { EventEmitter } = require('events');
const { searchSyslogLogs } = require('./log-search.js');

const SEV_NAMES = ['emerg', 'alert', 'crit', 'err', 'warning', 'notice', 'info', 'debug'];
const FAC_NAMES = ['kernel', 'user', 'mail', 'daemon', 'auth', 'syslog', 'lpr', 'news', 'uucp', 'cron', 'authpriv', 'ftp', 'ntp', 'audit', 'alert', 'clock', 'local0', 'local1', 'local2', 'local3', 'local4', 'local5', 'local6', 'local7'];
const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
const MAX_MSG_LEN = 8 * 1024;        // 单条消息长度上限（超长截断）
const MAX_RING = 1000;               // 环形缓冲条数
const TAIL_MAX = 300;                // 单次返回条数上限
const MAX_TCP_CONNS = 64;            // TCP 并发连接上限（内核层挂起超限 accept，防句柄耗尽）
const MAX_HOST_DIRS = 1024;          // 主机目录数上限（HOST 由消息体自报，防伪造 HOST 目录爆炸撑爆磁盘/inode）
const MAX_NEW_DIRS_PER_MIN = 60;     // 每分钟新建主机目录数上限（名额可 LRU 回收后，仍需限住目录洪流速率）
const WRITE_BACKLOG_LIMIT = 8 * 1024 * 1024; // 单写流积压上限（慢盘下防用户态缓冲无界增长）

const pad2 = (n) => String(n).padStart(2, '0');
const pad3 = (n) => String(n).padStart(3, '0');

/** 主机名/来源 IP → 目录名（白名单清洗，防分隔符注入与穿越） */
function sanitizeHostDir(s) {
  let out = String(s == null ? '' : s).trim();
  out = out.replace(/[\\/:*?"<>|\u0000-\u001f\u007f]/g, '_');
  out = out.replace(/\.\./g, '_').replace(/^\.+/, '').replace(/[. ]+$/, '');
  if (!out) out = 'unknown';
  if (/^(con|prn|aux|nul|clock\$|com[1-9]|lpt[1-9])(?:\.|$)/i.test(out)) out = '_' + out;
  if (out.length > 60) out = out.slice(0, 60);
  return out;
}

/** 解析一条 syslog 消息（文本已按 framing 切出）。peerHost 为传输层来源地址（兜底主机名）
 *  返回 { pri, facility, severity, ts(ms|null), host, tag, msg } */
function parseSyslogMsg(text, peerHost) {
  let rest = String(text == null ? '' : text);
  let pri = null;
  const m = rest.match(/^<(\d{1,3})>/);
  if (m) {
    pri = Math.min(191, Math.max(0, parseInt(m[1], 10) || 0));
    rest = rest.slice(m[0].length);
  }
  let ts = null;
  let host = String(peerHost || '').replace(/^::ffff:/, '') || 'unknown';
  let tag = '';
  let msg = rest;
  let hit = false;
  // RFC 5424：VERSION=1 ISO 时间戳 HOST APP PROCID MSGID SD MSG
  const m5 = rest.match(/^1 (\S+) (\S+) (\S+) (\S+) (\S+)(?: ([\s\S]*))?$/);
  if (m5) {
    ts = parseIsoTs(m5[1]);
    if (m5[2] !== '-') host = m5[2];
    tag = m5[3] !== '-' ? m5[3] : '';
    msg = m5[6] == null ? '' : m5[6];
    // 剥 STRUCTURED-DATA（一或多个 [...] 块；转义 \] 忽略）
    let body = msg;
    while (body.startsWith('[')) {
      let i = 1, closed = false;
      for (; i < body.length; i++) {
        if (body[i] === '\\') { i++; continue; }
        if (body[i] === ']') { closed = true; break; }
      }
      if (!closed) break;
      body = body.slice(i + 1);
    }
    msg = body.replace(/^[ \t]+/, '');
    hit = ts != null;
  }
  // RFC 3164：Mmm dd HH:MM:SS HOST TAG[: ]MSG（无年份 → 本地当前年；跨年边界回退一年）
  if (!hit) {
    const m3 = rest.match(/^([A-Z][a-z]{2}) {1,2}(\d{1,2}) (\d{2}):(\d{2}):(\d{2}) (\S+)(?: ([\s\S]*))?$/);
    if (m3) {
      const mi = MONTHS.indexOf(m3[1]);
      if (mi >= 0) {
        const now = new Date();
        let d = new Date(now.getFullYear(), mi, parseInt(m3[2], 10), parseInt(m3[3], 10), parseInt(m3[4], 10), parseInt(m3[5], 10));
        if (d.getTime() > now.getTime() + 86400000) d = new Date(now.getFullYear() - 1, mi, parseInt(m3[2], 10), parseInt(m3[3], 10), parseInt(m3[4], 10), parseInt(m3[5], 10));
        ts = d.getTime();
        host = m3[6];
        msg = m3[7] == null ? '' : m3[7];
        hit = true;
      }
    }
  }
  // TAG 提取：sshd[123]: / %LINK-3-UPDOWN: / daemon.info 形态取首词（冒号留在分隔位不入 tag）
  const mt = msg.match(/^([A-Za-z0-9_.%\\/+\-#]+)(?:\[\d+\])?:?\s*/);
  if (mt && mt[1].length <= 32) tag = tag || mt[1];
  // 剥尾部换行 → 剔其余控制字符 → 内嵌 CR/LF 折为空格：日志按行落盘，msg 内嵌换行会被
  // 攻击者用来注入自带时间戳/级别的伪造日志行（TCP octet 帧内容允许原始 \n），破坏审计完整性
  msg = msg.replace(/[\r\n]+$/, '').replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f]/g, '').replace(/[\r\n]+/g, ' ');
  if (msg.length > MAX_MSG_LEN) msg = msg.slice(0, MAX_MSG_LEN);
  // HOST 可来自消息体自报（RFC5424/RFC3164 的 (\S+) 能匹配非换行控制字符）：
  // 与 msg 同口径剔除，防裸控制字符污染落盘行与检索显示
  host = String(host).replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g, '').slice(0, 128) || 'unknown';
  const facility = pri == null ? null : Math.floor(pri / 8);
  const severity = pri == null ? null : pri % 8;
  // TAG 同 msg/host 口径剔除裸控制字符（RFC5424 的 (\S+) 可含 ESC/BEL）：tag 会落盘并经终端复制展示
  tag = String(tag == null ? '' : tag).replace(/[\u0000-\u001f\u007f]/g, '').slice(0, 48);
  return { pri, facility, severity, ts, host, tag, msg };
}

function parseIsoTs(s) {
  const m = String(s).match(/^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})(?:\.(\d+))?(Z|[+-]\d{2}:\d{2})?$/);
  if (!m) return null;
  const ms = m[7] ? parseInt((m[7] + '00').slice(0, 3), 10) : 0;
  let t = Date.UTC(+m[1], +m[2] - 1, +m[3], +m[4], +m[5], +m[6], ms);
  if (m[8] && m[8] !== 'Z') {
    // +08:00 表示墙钟超前 UTC 8 小时：UTC = 墙钟 − 偏移（负偏移则加回）
    const off = (+m[8].slice(1, 3)) * 60 + (+m[8].slice(4, 6));
    t += (m[8][0] === '-' ? 1 : -1) * off * 60000;
  } else if (!m[8]) {
    // 无时区标记按本地时间解释（设备与采集机通常同时区）
    const l = new Date(+m[1], +m[2] - 1, +m[3], +m[4], +m[5], +m[6], ms);
    t = l.getTime();
  }
  return t;
}

function fmtLogLine(d, ent) {
  return d.getFullYear() + '-' + pad2(d.getMonth() + 1) + '-' + pad2(d.getDate())
    + ' ' + pad2(d.getHours()) + ':' + pad2(d.getMinutes()) + ':' + pad2(d.getSeconds()) + '.' + pad3(d.getMilliseconds())
    + ' [' + (ent.severity == null ? '-' : SEV_NAMES[ent.severity]) + '/' + (ent.facility == null ? '-' : FAC_NAMES[ent.facility] || String(ent.facility)) + '] '
    + ent.host + ' ' + (ent.msg || '');
}

function fmtDate(d) { return d.getFullYear() + '-' + pad2(d.getMonth() + 1) + '-' + pad2(d.getDate()); }

/* ---- 日志告警规则（关键字 / 级别阈值）：命中即向管理器发 alert 事件，通知与事件时间线由上层桥接 ---- */
/** 归一化告警规则：非法值回退默认（enabled=false / severity=err）；severity=null 表示不按级别（只按关键字）。
 *  关键字剔除控制字符、截断 64 字符、按大小写不敏感去重、上限 16 个；冷却 10~3600 秒（防告警风暴）。 */
function normalizeAlertRules(a) {
  const out = { enabled: false, severity: 3, keywords: [], cooldownSec: 300 };
  if (!a || typeof a !== 'object') return out;
  out.enabled = a.enabled === true;
  if (a.severity == null || a.severity === 'off') out.severity = null;
  else {
    const sev = Math.floor(Number(a.severity));
    out.severity = (sev >= 0 && sev <= 7) ? sev : 3;
  }
  const kw = Array.isArray(a.keywords) ? a.keywords : [];
  const seen = new Set();
  for (let k of kw) {
    k = String(k == null ? '' : k).replace(/[\u0000-\u001f\u007f]/g, '').trim().slice(0, 64);
    if (!k) continue;
    const key = k.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    out.keywords.push(k);
    if (out.keywords.length >= 16) break;
  }
  const cd = Math.floor(Number(a.cooldownSec));
  out.cooldownSec = (cd >= 10 && cd <= 3600) ? cd : 300;
  return out;
}

/** 评估单条日志是否命中告警规则：命中返回 {matched:[关键字], via}，未启用/未命中返回 null。
 *  匹配范围 = tag + msg（大小写不敏感的子串匹配）；级别命中 = severity <= 阈值（0=emerg 最严重）。 */
function matchAlert(ent, rules) {
  if (!rules || !rules.enabled) return null;
  const matched = [];
  const hay = ((ent.tag ? ent.tag + ' ' : '') + (ent.msg || '')).toLowerCase();
  for (const k of rules.keywords) {
    if (hay.indexOf(k.toLowerCase()) >= 0) matched.push(k);
  }
  const sevHit = rules.severity != null && ent.severity != null && ent.severity <= rules.severity;
  if (!matched.length && !sevHit) return null;
  return { matched, via: matched.length ? (sevHit ? 'keyword+severity' : 'keyword') : 'severity' };
}

class SyslogServer extends EventEmitter {
  /** @param {Record<string, any>} opts */
  constructor(opts) {
    super();
    opts = opts || {};
    this.baseDir = opts.baseDir;
    this.ringMax = Math.max(50, Math.floor(Number(opts.ringMax) || MAX_RING));
    this.keepDays = Math.max(1, Math.floor(Number(opts.keepDays) || 90));
    this.maxPerSec = Math.max(10, Math.floor(Number(opts.maxPerSec) || 200));
    // 目录回收静默期：名额满时只回收「无活跃写流且最新文件早于该静默期」的来源目录（释放磁盘与名额）。
    // 这让目录总量在持续伪造 HOST 洪流下保持有界（约 新建速率×静默期），而不是只靠限速拖时间；
    // 回收计数进 stats.dirsRecycled 并在面板可见，不做无声删除
    this.hostDirReclaimMs = Math.max(60000, Math.floor(Number(opts.hostDirReclaimMs) || 30 * 60000));
    this.udps = [];
    this.tcps = [];
    this.port = 0;
    this.tcpPort = 0;
    this.running = false;
    this.lastError = '';
    this.ring = [];
    this.seq = 0;
    this.streams = new Map();   // 'host\x00date' -> fs.WriteStream
    // 已落盘主机目录名缓存（Set，**插入序即 LRU 序**；null=惰性，首条落盘时从磁盘初始化）。
    // 写入命中时 delete+add 移到队尾；满员时逐出队首（最久未写）——旧实现「满员即永久丢弃」会让
    // 一次伪造 HOST 冲刷（1024 条报文可占满）之后所有真实设备的落盘归档**长期静默失效且无法自愈**。
    this.hostDirs = null;
    // 新建目录速率限制：名额可回收后，攻击者仍可不断用新主机名挤名额。若不限速，目录数会无界增长
    // （这正是当初加 MAX_HOST_DIRS 要防的），故对「新增目录」单独限速：窗口内超过上限的新主机
    // 只进环形缓冲并计入 diskDropped，不建目录。真实设备新增主机名远达不到该速率。
    this._newDirWinStart = 0;
    this._newDirWinCount = 0;
    this.lastDay = '';
    // 归档磁盘总量配额：无认证 UDP 写入在限速内仍可达数十 GB/天（keepDays 清理追不上写满系统盘）。
    // 与 TFTP 收件库同口径的全库字节上限，超限丢档（diskDropped 计数）而非无界落盘
    this.maxTotalBytes = Math.max(1024 * 1024, Math.floor(Number(opts.maxTotalBytes) || 1024 * 1024 * 1024));
    this._diskBytes = 0;  // 全库占用字节（启动扫描 + 写入增量维护，超限清理后重扫校准）
    this._quotaAt = 0;    // 上次超限触发「清理+重扫」的时间（节流，防高频消息拖垮事件循环）
    this.stats = { rxMsgs: 0, dropped: 0, droppedByIp: 0, hosts: 0, alerts: 0, diskDropped: 0, dirsRecycled: 0, hostsOverCap: 0 };
    this.alertRules = normalizeAlertRules(null);
    this.alertLast = new Map();  // 告警冷却：'主机\x00规则键' -> 上次告警时间
    this._winStart = 0;
    this._winCount = 0;
    this._rateByIp = new Map(); // 来源 IP -> { win, n }（每来源独立限速，防单源挤占全局配额）
    try { fs.mkdirSync(this.baseDir, { recursive: true }); } catch (e) { /* start 时再报 */ }
    this._cleanupOld();
    this._scanDiskBytes();
  }

  /** 启动监听。hosts 为地址数组（同端口按地址各绑一套 UDP（+TCP）套接字；缺省全部网卡）。
   *  部分地址绑定失败（接口已下线、TCP 随机端口撞车）不影响其余地址：失败清单写入 lastError；
   *  全部失败才返回 ok:false */
  start(port, withTcp, hosts) {
    if (this.running) return Promise.resolve({ ok: true, port: this.port });
    const wantTcp = withTcp === true;
    return new Promise((resolve) => {
      const list = (Array.isArray(hosts) ? hosts : [hosts]).map(h => String(h == null ? '' : h).trim()).filter(Boolean);
      // 未配置地址时缺省仅回环：Syslog 无认证，不默认暴露到全部网卡（net-services 管理路径
      // 总会传入归一化后的地址列表，此回落只影响直接实例化）
      const want = list.length ? list : ['127.0.0.1'];
      const failures = [];
      const udps = [], tcps = [];
      let realPort = 0;
      const finish = () => {
        if (!udps.length) {
          this.running = false;
          this.lastError = failures.join('；');
          resolve({ ok: false, error: this._bindHint(this.lastError) });
          return;
        }
        this.udps = udps;
        this.tcps = tcps;
        this.port = realPort;
        this.running = true;
        this.lastError = failures.length ? ('部分地址监听失败：' + failures.join('；')) : '';
        resolve({ ok: true, port: this.port });
      };
      const bindHost = (i) => {
        if (i >= want.length) { finish(); return; }
        const h = want[i];
        const bindAddr = h === '0.0.0.0' ? undefined : h;
        const udp = dgram.createSocket('udp4');
        let settled = false;
        const failHost = (err) => {
          if (settled) return;
          settled = true;
          try { udp.close(); } catch (e) { /* ignore */ }
          failures.push(h + '：' + String((err && err.message) || err));
          bindHost(i + 1);
        };
        udp.once('error', failHost);
        udp.bind(realPort || (port || 0), bindAddr, () => {
          if (settled) return;
          const udpPort = udp.address().port;
          const afterUdp = () => {
            if (settled) return;
            settled = true;
            if (!realPort) realPort = udpPort; // port=0 时后续地址跟随首个实际端口
            udp.on('message', (buf, rinfo) => {
              try { this._ingest(buf.toString('utf8'), rinfo.address); } catch (e) { /* ignore */ }
            });
            udp.on('error', () => this._dropUdp(udp)); // 运行期单套接字故障：摘掉它，其余地址继续
            udps.push(udp);
            bindHost(i + 1);
          };
          if (!wantTcp) { afterUdp(); return; }
          const tcp = net.createServer();
          const failTcp = (err) => {
            if (settled) return;
            settled = true;
            try { udp.close(); } catch (e) { /* ignore */ }
            try { tcp.close(); } catch (e) { /* ignore */ }
            failures.push(h + '：' + String((err && err.message) || err));
            bindHost(i + 1);
          };
          tcp.once('error', failTcp);
          // TCP 与 UDP 同端口（不同协议互不冲突）；仅接受整行/字节数 framing 的 RFC 6587。
          // 固定端口场景保持「同端口」语义；**port=0（自动端口）不能跟随**：UDP 与 TCP 的临时端口
          // 区间在 Windows 上重叠，跟随会随机撞上已占用的 TCP 端口而 EADDRINUSE。多地址场景下
          // 单个地址撞车只损失该地址（计入失败清单），不再拖垮其余地址。
          tcp.listen(udpPort, bindAddr || '0.0.0.0', () => {
            if (settled) return;
            tcp.removeListener('error', failTcp);
            try { const a = tcp.address(); this.tcpPort = a && typeof a === 'object' ? a.port : 0; } catch (e) { this.tcpPort = 0; }
            tcp.maxConnections = MAX_TCP_CONNS; // 内核层限流：连接洪泛超限时挂起 accept 而非耗尽句柄
            tcp.on('error', (err) => {
              this.lastError = String(err && err.message || err);
              // EMFILE/ENFILE（句柄耗尽）不整站停摆：只记错误，等空闲超时回收连接后自愈——
              // 句柄是进程级的，一个服务停摆会连锁拖垮其它服务
              const code = err && /** @type {any} */ (err).code;
              if (code === 'EMFILE' || code === 'ENFILE') return;
              this._dropTcp(tcp);
            });
            tcp.on('connection', (s) => this._onTcpConn(s));
            tcps.push(tcp);
            afterUdp();
          });
        });
      };
      bindHost(0);
    });
  }

  /** 摘除一个 UDP 监听套接字（运行期错误）；全部摘除即服务停止 */
  _dropUdp(sock) {
    const i = this.udps.indexOf(sock);
    if (i >= 0) this.udps.splice(i, 1);
    try { sock.close(); } catch (e) { /* ignore */ }
    if (!this.udps.length) this.running = false;
  }
  /** 摘除一个 TCP 监听 server（运行期错误，不触及已 accept 的连接——它们由空闲超时回收） */
  _dropTcp(srv) {
    const i = this.tcps.indexOf(srv);
    if (i >= 0) this.tcps.splice(i, 1);
    try { srv.close(); } catch (e) { /* ignore */ }
  }

  _onTcpConn(sock) {
    // stop() 竞态守卫：连接回调排在 stop 之后同批执行时（内核已 accept），不得继续收流重建写流
    if (!this.running) { try { sock.destroy(); } catch (e) { /* ignore */ } return; }
    // 登记：stop() 必须把已 accept 的连接一并销毁——net.Server.close 只停监听不影响存量连接，
    // 长连接设备（rsyslog over TCP 等）会继续收日志、继续重建写流落盘，「停止」语义完全失效
    if (!this._tcpConns) this._tcpConns = new Set();
    this._tcpConns.add(sock);
    let acc = Buffer.alloc(0);
    // 空闲保护覆盖整个连接生命周期：每收到数据都重置（否则发过一条消息后保护消失，
    // 对端僵死/NAT 重置出的半开 TCP 连接会缓慢累积句柄）
    let idle = null;
    const bumpIdle = () => {
      if (idle) clearTimeout(idle);
      idle = setTimeout(() => { try { sock.destroy(); } catch (e) { /* ignore */ } }, 5 * 60 * 1000);
      idle.unref();
    };
    bumpIdle();
    const peer = sock.remoteAddress || '';
    // framing 判定（RFC 6587）：null 未知，'octet' 已确认字节数帧，'newline' 已确认换行切分。
    // 裸文本消息以「数字 空格」开头（如 "100 errors detected"）会被误读成 octet 帧头且帧
    // 永远凑不齐——帧未收全期间若已等到换行，则判定本连接为换行 framing，避免整条流死锁丢日志
    let framing = null;
    sock.on('data', (d) => {
      bumpIdle();
      acc = Buffer.concat([acc, d]);
      if (acc.length > 1 * 1024 * 1024) { try { sock.destroy(); } catch (e) { /* ignore */ } return; }
      // 循环切帧：RFC 6587 字节数 framing（"NNN msg"，首字节为数字）优先，否则换行分隔的非透明 framing
      for (;;) {
        if (framing !== 'newline') {
          const head = acc.toString('latin1', 0, 16).match(/^(\d{1,10}) /);
          if (head) {
            const prefixLen = head[1].length + 1;
            const len = parseInt(head[1], 10);
            if (len > MAX_MSG_LEN * 4) { try { sock.destroy(); } catch (e) { /* ignore */ } return; }
            if (acc.length >= prefixLen + len) {
              this._ingest(acc.slice(prefixLen, prefixLen + len).toString('utf8'), peer);
              acc = acc.slice(prefixLen + len);
              framing = 'octet';
              continue;
            }
            if (acc.indexOf(0x0a) >= 0) framing = 'newline'; // 换行先到：并非 octet 流，落回换行切分
            else break; // 帧未收全，等待后续数据
          }
        }
        const nl = acc.indexOf(0x0a);
        if (nl >= 0) {
          this._ingest(acc.toString('utf8', 0, nl).replace(/\r$/, ''), peer);
          acc = acc.slice(nl + 1);
          continue;
        }
        break;
      }
    });
    sock.on('error', () => { if (idle) clearTimeout(idle); });
    sock.on('close', () => {
      if (idle) clearTimeout(idle);
      if (this._tcpConns) this._tcpConns.delete(sock);
      // 换行 framing 下不少设备发完最后一条即关闭且不带尾部 \n（RFC 6587 未强制）：
      // 不 flush 残留缓冲会丢最后一条日志（日志收集的高频丢包路径）
      if (framing !== 'octet' && acc.length) {
        try { this._ingest(acc.toString('utf8').replace(/\r$/, ''), peer); } catch (e) { /* ignore */ }
        acc = Buffer.alloc(0);
      }
    });
  }

  _bindHint(err) {
    const e = String(err || '');
    if (/EACCES|permission/i.test(e)) return '监听端口被系统拒绝（Linux 下 514 等特权端口需 root，请在面板改用高位端口）';
    if (/EADDRINUSE/i.test(e)) return '端口已被占用（其它 Syslog 服务或本软件另一实例）';
    return e || '监听失败';
  }

  async stop() {
    this.running = false;
    for (const s of this.udps) { try { s.close(); } catch (e) { /* ignore */ } }
    this.udps = [];
    for (const s of this.tcps) { try { s.close(); } catch (e) { /* ignore */ } }
    this.tcps = [];
    // 已 accept 的 TCP 连接一并销毁：close() 只停监听不影响存量连接（长连接设备会继续收日志落盘）
    if (this._tcpConns) {
      for (const s of this._tcpConns) { try { s.destroy(); } catch (e) { /* ignore */ } }
      this._tcpConns.clear();
    }
    for (const st of this.streams.values()) { try { st.end(); } catch (e) { /* ignore */ } }
    this.streams.clear();
  }

  /** 热更新告警规则（不重启服务，下一条件即刻生效） */
  setAlertRules(rules) { this.alertRules = normalizeAlertRules(rules); }

  /** 告警评估：命中的条目在环形缓冲打 alert 标记（面板高亮）；emit 受同主机同规则冷却约束（防风暴） */
  _evalAlert(ent) {
    const hit = matchAlert(ent, this.alertRules);
    if (!hit) return;
    ent.alert = hit;
    const cdKey = ent.host + '\x00' + (hit.matched.length ? hit.matched.join(',').toLowerCase() : 'sev');
    const now = Date.now();
    const last = this.alertLast.get(cdKey) || 0;
    if (now - last < this.alertRules.cooldownSec * 1000) return;
    // 先删后插：Map 保插入序，这样顺序即「最近一次告警时间」，下面淘汰的才是最旧的
    if (this.alertLast.has(cdKey)) this.alertLast.delete(cdKey);
    this.alertLast.set(cdKey, now);
    // 冷却表封顶：按序淘汰最旧的一半，**不能整体 clear()**——伪造 ≥513 个来源即可清空冷却表，
    // 让仍在冷却期内的真实告警立刻重新触发（IPC 推送 + 系统通知 + 事件时间线风暴）
    if (this.alertLast.size > 512) {
      for (const k of [...this.alertLast.keys()].slice(0, 256)) this.alertLast.delete(k);
    }
    this.stats.alerts++;
    this.emit('alert', {
      seq: ent.seq, ts: ent.ts, host: ent.host, severity: ent.severity, facility: ent.facility,
      tag: ent.tag, msg: ent.msg, matched: hit.matched, via: hit.via
    });
  }

  /** 限速 + 解析 + 落盘 + 环形缓冲 */
  _ingest(text, peer) {
    const now = Date.now();
    // 按来源限速：全局窗口下，单台洪泛主机先占满整秒配额后，同网段真实设备的告警会被静默丢弃。
    // 每来源各自 maxPerSec，另设全局兜底上限（多源合计仍受控）。
    const src = String(peer || '').replace(/^::ffff:/, '') || '?';
    let r = this._rateByIp.get(src);
    if (!r || now - r.win >= 1000) { r = { win: now, n: 0 }; this._rateByIp.set(src, r); }
    if (++r.n > this.maxPerSec) { this.stats.dropped++; this.stats.droppedByIp++; return; }
    if (this._rateByIp.size > 2048) { // 伪造源撑表：按插入序淘汰最旧一半
      for (const k of [...this._rateByIp.keys()].slice(0, 1024)) this._rateByIp.delete(k);
    }
    if (now - this._winStart >= 1000) { this._winStart = now; this._winCount = 0; }
    if (++this._winCount > this.maxPerSec * 10) { this.stats.dropped++; return; }
    const ent = parseSyslogMsg(text, peer);
    ent.ts = ent.ts == null ? now : ent.ts;
    ent.seq = ++this.seq;
    this.stats.rxMsgs++;
    this.ring.push(ent); // 环形缓冲直接持有 ent：告警标记（ent.alert）要能从 tail() 拿到
    if (this.ring.length > this.ringMax) this.ring.splice(0, this.ring.length - this.ringMax);
    this._writeEntry(ent);
    this._evalAlert(ent);
    this.emit('message', ent);
  }

  _writeEntry(ent) {
    let d = new Date(ent.ts);
    // 设备时钟报未来日期（如 9999 年）会生成永不过期的日志文件（清理按 t < cutoff 判定，未来日期恒不满足）。
    // 落盘日期一律不晚于本机当日：未来时间戳折到本机当日归档，消息 ts 原样保留供展示
    const localDay = fmtDate(new Date());
    if (fmtDate(d) > localDay) d = new Date();
    const day = fmtDate(d);
    // 过期清理按本机墙上时钟的「天」滚动触发一次：消息时间戳可能因设备时钟错误落在
    // 过去/未来（差出一天即触发），若按消息日期触发会在正常消息后立即清掉刚写入的
    // 「旧日期」文件（设备时钟回拨场景下日志一写就丢）
    if (this.lastDay && this.lastDay !== localDay) this._cleanupOld();
    this.lastDay = localDay;
    const hostDir = sanitizeHostDir(ent.host);
    const base = path.resolve(this.baseDir);
    const dir = path.resolve(base, hostDir);
    if (!dir.startsWith(base + path.sep)) return; // 纵深兜底：清洗后仍须在库内
    const key = hostDir + '\x00' + day;
    let st = this.streams.get(key);
    if (!st) {
      // 主机目录数封顶：HOST 由发送方自报，需防伪造 HOST 目录爆炸（耗尽目录项/磁盘）。
      // 采用「LRU 名额 + 新建限速」双闸：
      //  - 名额满时逐出**最久未写**的主机（只回收内存名额，不删任何日志文件，保留 keepDays 承诺），
      //    使真实设备永远拿得到名额——旧实现「满员即永久丢弃」会让一次 5 秒冲刷之后所有真实
      //    设备的落盘归档长期静默失效、且重启/清理都无法自愈。
      //  - 新目录单独限速：名额可回收后攻击者仍能靠不断换主机名制造目录洪流，故窗口内新建数超限
      //    的**新**主机只进环形缓冲（计入 diskDropped）；已存在的主机不受此限，真实设备不受影响。
      if (this.hostDirs === null) {
        this.hostDirs = new Set();
        try {
          for (const h of fs.readdirSync(base)) {
            try { if (fs.lstatSync(path.join(base, h)).isDirectory()) this.hostDirs.add(h); } catch (e2) { /* ignore */ }
          }
        } catch (e) { /* ignore */ }
      }
      const known = this.hostDirs.has(hostDir);
      // 新建目录限速对「名额未满」和「名额已满」两条路径都生效：满员分支此前完全绕过限速，
      // 攻击者先用洪流打满 1024 个名额后，每条新 HOST 消息都会走 _reclaimHostDir 全表扫描
      //（readdir+lstat），单源即可把主进程事件循环打满（UI/IPC/采集全部停摆）
      if (!known) {
        const nowMs = Date.now();
        if (nowMs - this._newDirWinStart >= 60000) { this._newDirWinStart = nowMs; this._newDirWinCount = 0; }
        if (++this._newDirWinCount > MAX_NEW_DIRS_PER_MIN) { this.stats.diskDropped++; return; }
      }
      if (known || this.hostDirs.size < MAX_HOST_DIRS) {
        if (known) {
          this.hostDirs.delete(hostDir); this.hostDirs.add(hostDir); // 命中即移到队尾（LRU）
        } else {
          this.hostDirs.add(hostDir);
        }
      } else {
        // 满员：回收一个「最久未写且已静默」的来源（只释放内存名额 + 清过期文件，**保留期内日志不删**）。
        // 回收不到（全部来源都在活跃/保留期内）时本次**不建新目录**：日志进环形缓冲并如实计数，
        // 宁可让陌生新来源不落盘，也不为腾位子去删保留期内的审计日志（keepDays 承诺优先）。
        // 容量会随 keepDays 自然释放，故不是「永久饿死」。
        if (!this._reclaimHostDir(base)) { this.stats.hostsOverCap++; this.stats.diskDropped++; return; }
        this.hostDirs.add(hostDir);
      }
      try {
        // 纵深：主机目录若被同机攻击者替换为符号链接，跟随写入会把日志写到任意位置
        try { if (fs.lstatSync(dir).isSymbolicLink()) { this.stats.diskDropped++; return; } } catch (e2) { /* 不存在则照常创建 */ }
        fs.mkdirSync(dir, { recursive: true });
        st = fs.createWriteStream(path.join(dir, day + '.log'), { flags: 'a' });
        st.on('error', () => { this.streams.delete(key); }); // 写失败：丢弃该流，下次重建
        this.streams.set(key, st);
        if (this.streams.size > 64) { // 主机数过多时收敛：关掉最早的一半（防句柄耗尽）
          const keys = [...this.streams.keys()].slice(0, 32);
          for (const k of keys) { const old = this.streams.get(k); this.streams.delete(k); try { old.end(); } catch (e) { /* ignore */ } }
        }
      } catch (e) { this.stats.diskDropped++; return; }
    }
    // 写流背压：写不动（慢盘/网络盘挂起）时不再无界堆积内存——丢弃本条并计数，环形缓冲与实时
    // 告警不受影响；积压过高时直接重建该流（旧流已失去意义）
    const line = fmtLogLine(d, ent) + '\n';
    // 全库字节配额先于写入判定：超限丢档（环形缓冲与告警不受影响，面板 diskDropped 可见）
    if (!this._diskOk(Buffer.byteLength(line))) { this.stats.diskDropped++; return; }
    try {
      if (!st.write(line)) {
        this.stats.diskDropped++;
        if (st.writableLength > WRITE_BACKLOG_LIMIT) { this.streams.delete(key); try { st.destroy(); } catch (e) { /* ignore */ } }
      }
    } catch (e) { this.stats.diskDropped++; }
  }

  /** 名额满时回收一个「已静默」的主机目录（按 LRU 序尝试）：
   *  条件 = 无活跃写流 + 目录内无符号链接 + 最新文件 mtime 早于 hostDirReclaimMs。
   *  **回收的是内存名额，不是日志**：只顺带删除**已超出 keepDays 保留期**的日期文件
   *  （保留期承诺不可破——此前整目录 rmSync，伪造 HOST 洪流就能把真实设备的在保日志一起删掉，
   *  面板只显示「名额回收」，用户毫无察觉；过期清理另有 _cleanupOld 按天跑，这里只是顺手做）。
   *  成功返回目录名，否则 null。 */
  _reclaimHostDir(base) {
    if (!this.hostDirs) return null;
    const nowMs = Date.now();
    const cutoff = nowMs - this.keepDays * 86400000;
    // 每次最多检查 64 个候选：满员洪流下不能让单条消息同步扫描上千个目录（O(n) 磁盘 I/O 可被
    // 单源打满事件循环）；Set 按插入序（LRU 命中移到队尾）迭代，最久未写的来源优先被检查
    let scanned = 0;
    for (const h of this.hostDirs) {
      if (scanned++ >= 64) break;
      let active = false;
      for (const k of this.streams.keys()) { if (k.slice(0, k.indexOf('\x00')) === h) { active = true; break; } }
      if (active) continue;
      const hd = path.join(base, h);
      if (!hd.startsWith(base + path.sep)) continue; // 纵深：只动库内目录
      let newest = 0, ok = true;
      const files = [];
      try {
        for (const f of fs.readdirSync(hd)) {
          const fst = fs.lstatSync(path.join(hd, f));
          if (fst.isSymbolicLink()) { ok = false; break; } // 含链接的目录不碰（防误删链接目标）
          if (fst.mtimeMs > newest) newest = fst.mtimeMs;
          files.push(f);
        }
      } catch (e) { ok = false; }
      if (!ok) continue;
      if (nowMs - newest < this.hostDirReclaimMs) continue; // 仍在活跃期：不回收
      for (const f of files) {
        const m = /^(\d{4})-(\d{2})-(\d{2})\.log$/.exec(f);
        if (!m) continue;                                   // 非日期归档不动
        const t = new Date(+m[1], +m[2] - 1, +m[3]).getTime();
        if (!Number.isFinite(t) || t >= cutoff) continue;    // 保留期内：一律保留
        try { fs.unlinkSync(path.join(hd, f)); } catch (e) { /* ignore */ }
      }
      // 清完过期文件后目录若已空，连目录一起收回（腾 inode/目录项）；还有保留期内文件就保留目录
      try { if (fs.readdirSync(hd).length === 0) fs.rmdirSync(hd); } catch (e) { /* ignore */ }
      this.hostDirs.delete(h);
      this.stats.dirsRecycled++;
      return h;
    }
    return null;
  }

  /** 删除超过 keepDays 天的日期文件（按文件名日期判定） */
  _cleanupOld() {
    try {
      const cutoff = Date.now() - this.keepDays * 86400000;
      for (const host of fs.readdirSync(this.baseDir)) {
        const hd = path.join(this.baseDir, host);
        let st;
        try { st = fs.lstatSync(hd); } catch (e) { continue; }
        if (!st.isDirectory() || st.isSymbolicLink()) continue;
        for (const f of fs.readdirSync(hd)) {
          const m = f.match(/^(\d{4})-(\d{2})-(\d{2})\.log$/);
          if (!m) continue;
          const full = path.join(hd, f);
          let fst;
          try { fst = fs.lstatSync(full); } catch (e) { continue; }
          if (fst.mtimeMs > Date.now() - 3600000) continue; // 近 1 小时内有写入的不清（设备时钟错误也会持续写「旧日期」文件）
          const t = new Date(+m[1], +m[2] - 1, +m[3]).getTime();
          if (Number.isFinite(t) && t < cutoff) { try { fs.unlinkSync(full); } catch (e) { /* ignore */ } }
        }
        // 清理过期日志后顺手删掉空主机目录（rmdir 仅在目录为空时成功）：过期文件清完目录永久残留，
        // 既放大伪造 HOST 的目录爆炸，也让每日清理的同步遍历越来越重。有活跃写流的主机跳过
        let streaming = false;
        for (const k of this.streams.keys()) { if (k.slice(0, k.indexOf('\x00')) === host) { streaming = true; break; } }
        if (!streaming) {
          try { fs.rmdirSync(hd); if (this.hostDirs) this.hostDirs.delete(host); } catch (e) { /* 非空：忽略 */ }
        }
        // 目录已在外部被删除（人工清理/误删）时同步剔除内存名额，否则名额被幽灵条目永久占用
        try { if (!fs.existsSync(hd) && this.hostDirs) this.hostDirs.delete(host); } catch (e) { /* ignore */ }
      }
    } catch (e) { /* ignore */ }
  }

  /** 全库占用字节扫描（启动时与超限清理后校准增量计数）：与 TFTP 收件库同口径，跳过符号链接 */
  _scanDiskBytes() {
    let total = 0;
    const walk = (dir) => {
      let names = [];
      try { names = fs.readdirSync(dir); } catch (e) { return; }
      for (const n of names) {
        let st;
        try { st = fs.lstatSync(path.join(dir, n)); } catch (e) { continue; }
        if (st.isSymbolicLink()) continue;
        if (st.isDirectory()) walk(path.join(dir, n));
        else if (st.isFile()) total += st.size;
      }
    };
    walk(this.baseDir);
    this._diskBytes = total;
  }

  /** 落盘配额闸门：超限时节流触发一次过期清理 + 全库重扫（keepDays 是主要释放途径），
   *  仍超限则丢档返回 false——环形缓冲/实时告警不受影响，stats.diskDropped 如实计数 */
  _diskOk(addBytes) {
    if (this._diskBytes + addBytes <= this.maxTotalBytes) { this._diskBytes += addBytes; return true; }
    const now = Date.now();
    if (now - this._quotaAt > 600000) {
      this._quotaAt = now;
      this._cleanupOld();
      this._scanDiskBytes();
    }
    if (this._diskBytes + addBytes <= this.maxTotalBytes) { this._diskBytes += addBytes; return true; }
    return false;
  }

  /** 环形缓冲增量拉取（seq 之后的条目） */
  tail(sinceSeq) {
    const since = Number.isFinite(Number(sinceSeq)) ? Number(sinceSeq) : 0;
    const msgs = this.ring.filter(m => m.seq > since).slice(-TAIL_MAX);
    return { msgs, last: this.seq, dropped: this.stats.dropped };
  }

  /** 跨文件关键字检索（工作线程内执行：目录遍历 + 逐文件尾部读取不再阻塞主进程）。
   *  keyword 必填；host 可选过滤（目录名精确匹配，先经 sanitizeHostDir 清洗）。 */
  async search(q) {
    const keyword = String((q && q.keyword) || '').trim().slice(0, 200);
    if (!keyword) return { ok: false, error: '关键字为空' };
    const hostFilter = String((q && q.host) || '').trim() ? sanitizeHostDir(String(q.host).trim()) : '';
    return searchSyslogLogs(this.baseDir, keyword, hostFilter);
  }

  status() {
    return {
      running: this.running, port: this.port, tcpPort: this.tcps.length ? this.tcpPort : 0, tcp: this.tcps.length > 0,
      addrs: this.udps.map((s) => { try { return s.address().address; } catch (e) { return ''; } }).filter(Boolean),
      error: this.lastError,
      rxMsgs: this.stats.rxMsgs, dropped: this.stats.dropped, diskDropped: this.stats.diskDropped,
      diskBytes: this._diskBytes, diskQuota: this.maxTotalBytes,
      dirsRecycled: this.stats.dirsRecycled, hostsOverCap: this.stats.hostsOverCap,
      hosts: this.hostDirs ? this.hostDirs.size : 0,
      buffered: this.ring.length, alerts: this.stats.alerts, alertOn: this.alertRules.enabled
    };
  }
}

module.exports = { SyslogServer, parseSyslogMsg, sanitizeHostDir, SEV_NAMES, FAC_NAMES, normalizeAlertRules, matchAlert };
