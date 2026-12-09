// @ts-check
/* NetTopo 网络服务管理器 —— 主进程纯 Node 模块（不依赖 Electron）
 * 汇聚 TFTP / FTP / Syslog 三个内置服务器：
 *   - 配置归一化（端口钳制、账号/开关校验）与应用（按需启动/停止/热更新，不无谓重启）
 *   - TFTP/FTP 收到的文件统一编目（listFiles/readFile/deleteFile，路径白名单校验）
 *   - 收到的配置文件一键导入设备配置备份库（ConfigBackupStore，进入备份中心/合规检查体系）
 *   - Syslog 环形缓冲增量拉取与跨文件检索转发；关键字/级别告警规则热更新并转发 syslog-alert 事件
 * 配置持久化由 electron-main.js 存 settings.json，本模块只负责运行态。
 * 可在 Node 测试中直接使用。
 */
'use strict';
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { EventEmitter } = require('events');
const { TftpServer } = require('./svc-tftp.js');
const { FtpServer } = require('./svc-ftp.js');
const { SyslogServer, normalizeAlertRules } = require('./svc-syslog.js');
const { TrapServer } = require('./svc-trap.js');
const { NetflowServer } = require('./svc-netflow.js');

const READ_CAP = 2 * 1024 * 1024;   // 单文件预览上限
const LIST_CAP = 300;               // 文件列表条数上限
const LIST_SCAN_CAP = 20000;        // 编目扫描的目录项上限（TFTP 无认证且无配额，洪流下不能全量枚举）
const NF_HOURLY_KEEP_HOURS = 24 * 30; // NetFlow 小时快照保留（30 天，720 行）

/** 默认配置（端口 69/21/514/162 为协议标准端口；Linux 非 root 绑定失败时面板会提示改高位端口） */
function defaultConfig() {
  return {
    // 五个服务共用的监听地址列表：默认仅回环（TFTP/Syslog/Trap/NetFlow 均无认证，默认全网卡
    // 监听会把收件口暴露到会议室 Wi-Fi/热点等不可信网络）；多宿主机可在面板勾选本机若干地址
    // （同端口按地址各绑一个套接字）或显式选择 0.0.0.0。兼容旧配置的单地址字符串（清洗时转为数组）；
    // 旧版本保存过 listen:['0.0.0.0'] 的配置按显式选择保留（升级不改变用户已表达的意图）。
    listen: ['127.0.0.1'],
    tftp: { enabled: false, port: 69 },
    ftp: { enabled: false, port: 21, username: 'nettopo', password: 'nettopo', pasvMin: 0, pasvMax: 0, overwrite: true },
    syslog: { enabled: false, port: 514, tcp: false, alert: { enabled: false, severity: 3, keywords: [], cooldownSec: 300 } },
    trap: { enabled: false, port: 162, community: '', v3: { user: '', authProto: 'sha', authPass: '', privProto: 'aes', privPass: '' } },
    netflow: { enabled: false, port: 9995, maxPps: 500 }
  };
}

function clampPort(v, dft) {
  const n = Math.floor(Number(v));
  return Number.isInteger(n) && n >= 1 && n <= 65535 ? n : dft;
}
function clampB(v, dft) {
  return typeof v === 'boolean' ? v : dft;
}
function cleanCred(v, dft) {
  let s = String(v == null ? '' : v);
  // 控制字符一律剔除（防 CR/LF 注入协议行）
  s = s.replace(/[\u0000-\u001f\u007f]/g, '');
  s = s.trim().slice(0, 64);
  return s || dft;
}

/** 监听地址列表归一化：接受旧版单地址字符串或地址数组；'*' / '0.0.0.0' 与其它地址互斥
 *  （显式出现即整体收敛为全部网卡——是用户明确选择的暴露面，保留）；localhost → 127.0.0.1；
 *  其余仅接受点分 IPv4 字面量（绑定主机名语义含糊），非法项剔除；去重后最多 8 个（面板只
 *  勾选本机地址，超限视为异常输入）。未配置/全非法时回落**仅回环**：无认证服务不因输入
 *  缺失而默认暴露全部网卡（旧版回落 0.0.0.0 属历史行为，显式选择仍可达成同样效果） */
function cleanBindList(v) {
  const raw = Array.isArray(v) ? v : [v];
  const out = [];
  const push = (s) => { if (s && out.indexOf(s) < 0) out.push(s); };
  let all = false;
  for (let item of raw) {
    let s = String(item == null ? '' : item).trim();
    if (s === '*' || s === '0.0.0.0') { all = true; continue; }
    if (!s) continue; // 空串视为未设置（非法项），不再解读为「全部网卡」
    if (s.toLowerCase() === 'localhost') s = '127.0.0.1';
    const m = s.match(/^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/);
    if (!(m && [m[1], m[2], m[3], m[4]].every(x => Number(x) <= 255))) continue; // 非法项剔除
    push(s);
  }
  if (all) return ['0.0.0.0'];
  if (!out.length) return ['127.0.0.1'];
  return out.slice(0, 8);
}

const DEFAULT_FTP_PASSWORD = 'nettopo';
/** 随机 FTP 口令（16 位，排除易混字符；与面板自动生成同口径） */
function randomFtpPassword() {
  const chars = 'ABCDEFGHJKLMNPQRSTUVWXYZabcdefghjkmnpqrstuvwxyz23456789';
  const buf = crypto.randomBytes(16);
  let s = '';
  for (let i = 0; i < buf.length; i++) s += chars[buf[i] % chars.length];
  return s;
}

/** 配置归一化：非法值回退默认；返回新配置对象（不抛错，保证任何输入都得到可用配置） */
function normalizeConfig(cfg) {
  const dft = defaultConfig();
  const out = defaultConfig();
  cfg = cfg && typeof cfg === 'object' ? cfg : {};
  out.listen = cleanBindList(cfg.listen);
  const t = cfg.tftp && typeof cfg.tftp === 'object' ? cfg.tftp : {};
  out.tftp.enabled = clampB(t.enabled, dft.tftp.enabled);
  out.tftp.port = clampPort(t.port, dft.tftp.port);
  const f = cfg.ftp && typeof cfg.ftp === 'object' ? cfg.ftp : {};
  out.ftp.enabled = clampB(f.enabled, dft.ftp.enabled);
  out.ftp.port = clampPort(f.port, dft.ftp.port);
  out.ftp.username = cleanCred(f.username, dft.ftp.username);
  // 服务端强制改弱口令：FTP 面向全网段监听且明文传输，默认口令 nettopo 等同无认证。
  // 面板保存路径已生成随机口令，但旧版本启用后未再打开面板的用户会带着默认口令运行——
  // 此处兜底：开启 FTP 且口令仍为默认值的，一律换成随机口令（_ftpPasswordChanged 标记供
  // electron-main 落盘新口令、渲染层回填表单）。
  out.ftp.password = cleanCred(f.password, dft.ftp.password);
  out._ftpPasswordChanged = false;
  if (out.ftp.enabled && out.ftp.password === DEFAULT_FTP_PASSWORD) {
    out.ftp.password = randomFtpPassword();
    out._ftpPasswordChanged = true;
  }
  let pmin = Math.floor(Number(f.pasvMin) || 0), pmax = Math.floor(Number(f.pasvMax) || 0);
  if (!(pmin >= 1024 && pmax >= pmin && pmax - pmin <= 2000)) { pmin = 0; pmax = 0; }
  out.ftp.pasvMin = pmin;
  out.ftp.pasvMax = pmax;
  out.ftp.overwrite = clampB(f.overwrite, true);
  const s = cfg.syslog && typeof cfg.syslog === 'object' ? cfg.syslog : {};
  out.syslog.enabled = clampB(s.enabled, dft.syslog.enabled);
  out.syslog.port = clampPort(s.port, dft.syslog.port);
  out.syslog.tcp = clampB(s.tcp, dft.syslog.tcp);
  out.syslog.alert = normalizeAlertRules(s.alert && typeof s.alert === 'object' ? s.alert : dft.syslog.alert);
  const tr = cfg.trap && typeof cfg.trap === 'object' ? cfg.trap : {};
  out.trap.enabled = clampB(tr.enabled, dft.trap.enabled);
  out.trap.port = clampPort(tr.port, dft.trap.port);
  // v1/v2c 团体字白名单（逗号分隔，最多 16 个）：控制字符已由 cleanCred 剔除
  out.trap.community = String(tr.community == null ? '' : tr.community).split(/[,，;；\n]+/)
    .map(x => cleanCred(x, '')).filter(Boolean).slice(0, 16).join(',');
  const tv = tr.v3 && typeof tr.v3 === 'object' ? tr.v3 : {};
  // 认证算法白名单（与 snmp-v3.js 的 AUTH_ALGOS 同集合；本模块不 require 该模块以免多一层依赖，
  // 故此处独立列一份）：未知值一律回落 SHA-1（旧口径）
  const V3_AUTH_PROTOS = ['md5', 'sha', 'sha2-224', 'sha2-256', 'sha2-384', 'sha2-512'];
  const tvAuth = String(tv.authProto).toLowerCase();
  out.trap.v3 = {
    user: cleanCred(tv.user, ''),
    authProto: V3_AUTH_PROTOS.indexOf(tvAuth) >= 0 ? tvAuth : 'sha',
    authPass: cleanCred(tv.authPass, ''),
    privProto: String(tv.privProto).toLowerCase() === 'des' ? 'des' : 'aes',
    privPass: cleanCred(tv.privPass, '')
  };
  // 配置了 v3 用户却没有认证口令（典型来源：DPAPI/密钥环失效导致密文解不开，解密函数返回空串）：
  // 绝不能带着这个残缺配置去启动 TrapServer——normalizeV3User 会把它归成 level:'noAuth'，
  // 于是「本该 authPriv 的 v3 接收」静默退化成无认证，0.0.0.0 监听时任意主机可用该用户名伪造 Trap。
  // 这里显式标记，applyConfig 据此禁用 v3 用户（不静默降级，配置面板仍能看到用户名并提示重填口令）。
  out.trap.v3Broken = !!(out.trap.v3.user && !out.trap.v3.authPass);
  const nf = cfg.netflow && typeof cfg.netflow === 'object' ? cfg.netflow : {};
  out.netflow.enabled = clampB(nf.enabled, dft.netflow.enabled);
  out.netflow.port = clampPort(nf.port, dft.netflow.port);
  let pps = Math.floor(Number(nf.maxPps));
  if (!Number.isFinite(pps)) pps = dft.netflow.maxPps;
  out.netflow.maxPps = Math.max(1, Math.min(100000, pps));
  return out;
}

class NetServices extends EventEmitter {
  /** @param {Record<string, any>} opts （configBackup 可空：仅收文件不提供导入） */
  constructor(opts) {
    super();
    opts = opts || {};
    this.baseDir = opts.baseDir;
    this.configBackup = opts.configBackup || null;
    // 编目扫描上限（可被测试下调；见 listFiles 注释）
    this.listScanCap = Math.max(10, Math.floor(Number(opts.listScanCap) || LIST_SCAN_CAP));
    this.tftpDir = path.join(this.baseDir, 'tftp');
    this.ftpDir = path.join(this.baseDir, 'ftp');
    this.syslogDir = path.join(this.baseDir, 'syslog');
    this.trapDir = path.join(this.baseDir, 'trap');
    this.cfg = defaultConfig();
    this.applied = { tftp: null, ftp: null, syslog: null, trap: null, netflow: null }; // 各服务当前生效参数（判断是否需要重启）
    this.tftp = new TftpServer({ rootDir: this.tftpDir });
    this.ftp = new FtpServer({ rootDir: this.ftpDir });
    this.syslog = new SyslogServer({ baseDir: this.syslogDir });
    this.trap = new TrapServer({ baseDir: this.trapDir });
    this.netflow = new NetflowServer({});
    this.tftp.on('file', (info) => this.emit('file', info));
    this.ftp.on('file', (info) => this.emit('file', info));
    this.syslog.on('alert', (a) => this.emit('syslog-alert', a));
    this.trap.on('trap', (t) => this.emit('trap', t));
    this.netflow.on('flows', (f) => this.emit('netflow-flows', f));
    // NetFlow 小时快照：会话聚合只活在内存（重启即清），每小时把累计 TopN 落一行 JSONL（保留 30 天）
    this.nfHourlyFile = path.join(this.baseDir, 'netflow-hourly.jsonl');
    this._nfHourlyTimer = setInterval(() => { try { this.snapshotNetflowHourly(); } catch (e) { /* ignore */ } }, 3600000);
    if (typeof this._nfHourlyTimer.unref === 'function') this._nfHourlyTimer.unref();
  }

  /* ---- NetFlow 小时快照：回答「昨天这条链路上的大流量会话是谁」——明细与会话聚合此前
   *  全在内存（net-services.js 注释明示「重启即清」）。每行 {at, total, top:[会话 TopN]}；
   *  会话为自启动累计口径（与服务面板「会话 TopN」同数）；保留 30 天，超期行滚动清理。 ---- */
  /** 落一行小时快照（定时器与测试直接调用）。未启用 / 无会话时跳过（不写空行）。 */
  snapshotNetflowHourly(now) {
    try {
      if (!(this.cfg.netflow && this.cfg.netflow.enabled && this.applied.netflow)) return { ok: true, skipped: true };
      const s = this.netflow.sessions(30);
      if (!s.total) return { ok: true, skipped: true };
      const at = Number.isFinite(now) ? now : Date.now();
      const line = JSON.stringify({ at, total: s.total, top: s.items }) + '\n';
      fs.appendFileSync(this.nfHourlyFile, line, 'utf8');
      this._pruneNfHourly(at);
      return { ok: true, at, total: s.total };
    } catch (e) {
      return { ok: false, error: String((e && e.message) || e) };
    }
  }

  /** 超期快照行清理（按 at 字段过滤重写；文件缺失/损坏静默跳过——下次写入自然重建） */
  _pruneNfHourly(now) {
    try {
      const st = fs.statSync(this.nfHourlyFile);
      if (st.size < 512 * 1024) return; // 小文件不折腾
      const keepAt = now - NF_HOURLY_KEEP_HOURS * 3600000;
      const lines = fs.readFileSync(this.nfHourlyFile, 'utf8').split('\n').filter(Boolean);
      const keep = lines.filter(l => { try { return JSON.parse(l).at >= keepAt; } catch (e) { return false; } });
      if (keep.length !== lines.length) fs.writeFileSync(this.nfHourlyFile, keep.join('\n') + '\n', 'utf8');
    } catch (e) { /* ignore */ }
  }

  /** 历史快照查询（面板「小时快照」）：返回最近 hours 小时的快照行（时间倒序、封顶 720 行） */
  netflowHourly(lastHours) {
    const hours = Math.max(1, Math.min(NF_HOURLY_KEEP_HOURS, Math.floor(Number(lastHours) || 24)));
    try {
      const since = Date.now() - hours * 3600000;
      const lines = fs.readFileSync(this.nfHourlyFile, 'utf8').split('\n').filter(Boolean);
      const out = [];
      for (let i = lines.length - 1; i >= 0 && out.length < 720; i--) {
        let j;
        try { j = JSON.parse(lines[i]); } catch (e) { continue; }
        if (!j || !Number.isFinite(j.at) || j.at < since) continue;
        out.push({
          at: j.at, total: Math.max(0, Math.floor(j.total || 0)),
          top: (Array.isArray(j.top) ? j.top : []).slice(0, 30).map(s => ({
            src: String(s.src || ''), dst: String(s.dst || ''),
            sport: Number(s.sport) || 0, dport: Number(s.dport) || 0,
            proto: String(s.proto || ''), bytes: Math.max(0, Math.floor(s.bytes || 0)), pkts: Math.max(0, Math.floor(s.pkts || 0))
          }))
        });
      }
      return { ok: true, items: out };
    } catch (e) {
      return { ok: true, items: [], empty: true }; // 无文件=还没有快照，如实空表
    }
  }

  getConfig() { return JSON.parse(JSON.stringify(this.cfg)); }

  /** 应用配置：仅重启参数真正变化的服务；认证类变化热更新不重启。
   *  串行化：并发 applyConfig（启动恢复 vs 面板保存、快速连续保存）会在 await stop 与
   *  new 替换实例之间交错——被甩掉的实例已 start 成功则监听端口永久泄漏，
   *  applied 标记又被后完成者覆盖为 null：面板显示未运行、后续重试恒 EADDRINUSE 直到重启 */
  applyConfig(cfg) {
    const run = (this._queue || Promise.resolve()).then(() => this._apply(cfg));
    this._queue = run.catch(() => { /* 队列不断链：失败已体现在各服务 status 里 */ });
    return run;
  }

  async _apply(cfg) {
    const n = normalizeConfig(cfg);
    this.cfg = n;
    // 监听地址签名：地址列表任一变化即重启对应服务（数组顺序无关化）
    const listenSig = JSON.stringify(n.listen.slice().sort());
    // TFTP：端口/监听地址变化或启停才动
    if (!n.tftp.enabled) {
      if (this.applied.tftp) { await this.tftp.stop(); this.applied.tftp = null; }
    } else if (!this.applied.tftp || this.applied.tftp.port !== n.tftp.port || this.applied.tftp.listenSig !== listenSig) {
      await this.tftp.stop();
      const r = await this.tftp.start(n.tftp.port, n.listen);
      // 启动失败（端口被占等）不记录 applied：否则同端口配置被短路永不再尝试启动，错误粘滞到重启
      this.applied.tftp = (r && r.ok) ? { port: n.tftp.port, listenSig } : null;
    }
    // FTP：端口/被动范围/监听地址变化或启停才重启；账号/覆盖热更新
    if (!n.ftp.enabled) {
      if (this.applied.ftp) { await this.ftp.stop(); this.applied.ftp = null; }
    } else {
      const a = this.applied.ftp;
      const portChanged = !a || a.port !== n.ftp.port || a.pasvMin !== n.ftp.pasvMin || a.pasvMax !== n.ftp.pasvMax || a.listenSig !== listenSig;
      if (portChanged) {
        await this.ftp.stop();
        this.ftp = new FtpServer({
          rootDir: this.ftpDir, username: n.ftp.username, password: n.ftp.password,
          pasvMin: n.ftp.pasvMin, pasvMax: n.ftp.pasvMax, overwrite: n.ftp.overwrite
        });
        this.ftp.on('file', (info) => this.emit('file', info));
        const r = await this.ftp.start(n.ftp.port, n.listen);
        this.applied.ftp = (r && r.ok) ? { port: n.ftp.port, pasvMin: n.ftp.pasvMin, pasvMax: n.ftp.pasvMax, listenSig } : null;
      } else {
        this.ftp.setAuth({ username: n.ftp.username, password: n.ftp.password, overwrite: n.ftp.overwrite });
      }
    }
    // Syslog：端口/TCP 开关/监听地址变化或启停才重启；告警规则热更新（不重启，即刻生效）
    if (!n.syslog.enabled) {
      if (this.applied.syslog) { await this.syslog.stop(); this.applied.syslog = null; }
    } else {
      if (!this.applied.syslog || this.applied.syslog.port !== n.syslog.port || this.applied.syslog.tcp !== n.syslog.tcp || this.applied.syslog.listenSig !== listenSig) {
        await this.syslog.stop();
        const r = await this.syslog.start(n.syslog.port, n.syslog.tcp, n.listen);
        this.applied.syslog = (r && r.ok) ? { port: n.syslog.port, tcp: n.syslog.tcp, listenSig } : null;
      }
      this.syslog.setAlertRules(n.syslog.alert);
    }
    // Trap：端口/监听地址变化或启停才重启
    if (!n.trap.enabled) {
      if (this.applied.trap) { await this.trap.stop(); this.applied.trap = null; }
    } else {
      const v3sig = JSON.stringify(n.trap.v3) + '|' + n.trap.community;
      if (!this.applied.trap || this.applied.trap.port !== n.trap.port || this.applied.trap.v3sig !== v3sig || this.applied.trap.listenSig !== listenSig) {
        await this.trap.stop();
        // v3 用户只在「用户名 + 认证口令」齐备时才登记：残缺配置（解密失败/被手改）不得
        // 降级成 noAuth 用户——那等于把 v3 接收静默变成无认证（见 normalizeConfig 的 v3Broken 注释）
        const v3Users = (n.trap.v3.user && n.trap.v3.authPass) ? [n.trap.v3] : [];
        if (n.trap.v3Broken) console.warn('[net-services] SNMPv3 Trap 用户「' + n.trap.v3.user + '」缺少认证口令（可能是密文解密失败），已禁用 v3 接收，请在面板重新填写口令');
        this.trap = new TrapServer({ baseDir: this.trapDir, v3Users, communities: n.trap.community ? n.trap.community.split(',') : [] });
        this.trap.on('trap', (t) => this.emit('trap', t));
        const r = await this.trap.start(n.trap.port, n.listen);
        this.applied.trap = (r && r.ok) ? { port: n.trap.port, v3sig, listenSig } : null;
      }
    }
    // NetFlow/IPFIX：端口/限速/监听地址变化或启停才重启（流数据在内存，重启即清——面板有说明）
    if (!n.netflow.enabled) {
      if (this.applied.netflow) { await this.netflow.stop(); this.applied.netflow = null; }
    } else {
      const sig = n.netflow.port + '|' + n.netflow.maxPps + '|' + listenSig;
      if (!this.applied.netflow || this.applied.netflow.sig !== sig) {
        await this.netflow.stop();
        this.netflow = new NetflowServer({ maxPps: n.netflow.maxPps });
        this.netflow.on('flows', (f) => this.emit('netflow-flows', f));
        const r = await this.netflow.start(n.netflow.port, n.listen);
        this.applied.netflow = (r && r.ok) ? { port: n.netflow.port, sig } : null;
      }
    }
    this.emit('status', this.status());
    return this.status();
  }

  status() {
    const ts = this.tftp.status(), fs2 = this.ftp.status(), ss = this.syslog.status(), trs = this.trap.status();
    return {
      listen: this.cfg.listen,
      tftp: Object.assign({ enabled: this.cfg.tftp.enabled, cfgPort: this.cfg.tftp.port }, ts),
      ftp: Object.assign({ enabled: this.cfg.ftp.enabled, cfgPort: this.cfg.ftp.port }, fs2),
      syslog: Object.assign({ enabled: this.cfg.syslog.enabled, cfgPort: this.cfg.syslog.port }, ss),
      trap: Object.assign({ enabled: this.cfg.trap.enabled, cfgPort: this.cfg.trap.port }, trs),
      netflow: Object.assign({ enabled: this.cfg.netflow.enabled, cfgPort: this.cfg.netflow.port, maxPps: this.cfg.netflow.maxPps }, this.netflow.status())
    };
  }

  async stopAll() {
    await Promise.all([this.tftp.stop(), this.ftp.stop(), this.syslog.stop(), this.trap.stop(), this.netflow.stop()]);
    this.applied = { tftp: null, ftp: null, syslog: null, trap: null, netflow: null };
    this.emit('status', this.status());
  }

  _svcDir(svc) {
    if (svc === 'tftp') return this.tftpDir;
    if (svc === 'ftp') return this.ftpDir;
    return null;
  }

  /** 收到的文件编目（TFTP 按来源 IP 分目录；FTP 根目录与一级子目录都计入），时间倒序。
   *  **扫描上限**：TFTP 无认证、无写入配额，LAN 任意主机可推入数万文件；此前先全量
   *  readdir+lstat 再排序截断，等于每次打开面板都在主进程同步遍历整库（界面卡死）。
   *  现在边遍历边计数，超过 LIST_SCAN_CAP 立即停止并置 truncated，面板可如实提示未列全。 */
  listFiles() {
    const out = [];
    let scanned = 0, truncated = false;
    const hitCap = () => { if (scanned < this.listScanCap) return false; truncated = true; return true; };
    const walk = (svc, root) => {
      if (hitCap()) return;
      let names = [];
      try { names = fs.readdirSync(root); } catch (e) { return; }
      for (const n of names) {
        if (hitCap()) return;
        if (n.endsWith('.part') || n.includes('.part-')) continue;
        scanned++;
        const full = path.join(root, n);
        let st;
        try { st = fs.lstatSync(full); } catch (e) { continue; }
        if (st.isSymbolicLink()) continue;
        if (st.isDirectory()) {
          // 一级子目录（TFTP 的来源 IP 目录 / FTP 用户自建目录）：只收其中的直接文件
          let subs = [];
          try { subs = fs.readdirSync(full); } catch (e) { subs = []; }
          for (const f of subs) {
            if (hitCap()) return;
            if (f.endsWith('.part') || f.includes('.part-')) continue;
            scanned++;
            const fp = path.join(full, f);
            let st2;
            try { st2 = fs.lstatSync(fp); } catch (e) { continue; }
            if (!st2.isFile() || st2.isSymbolicLink()) continue;
            out.push({ svc, ip: n, name: f, size: st2.size, time: st2.mtimeMs });
          }
        } else if (st.isFile()) {
          out.push({ svc, ip: '', name: n, size: st.size, time: st.mtimeMs });
        }
      }
    };
    walk('tftp', this.tftpDir);
    walk('ftp', this.ftpDir);
    out.sort((a, b) => b.time - a.time);
    return { ok: true, items: out.slice(0, LIST_CAP), truncated, total: out.length };
  }

  /** 定位一个收到的文件（白名单校验 + 库内路径校验）。返回绝对路径或 null */
  _resolveFile(p) {
    const svc = p && p.svc;
    const root = this._svcDir(svc);
    if (!root) return null;
    const ip = String((p && p.ip) || '').trim();
    const name = String((p && p.name) || '').trim();
    // 冒号一并拒收：Windows 上 "file.txt:ads" 形态会命中 NTFS 交替数据流（与全库清洗口径一致）
    if (!name || name.indexOf('/') >= 0 || name.indexOf('\\') >= 0 || name.indexOf('..') >= 0 || name.indexOf(':') >= 0 || name.length > 200) return null;
    // ip 段同口径拒冒号（"c:" 跨盘相对形态）与单点（resolve 回库根绕过子目录语义）
    if (ip && (ip.indexOf('/') >= 0 || ip.indexOf('\\') >= 0 || ip.indexOf('..') >= 0 || ip.indexOf(':') >= 0 || ip === '.' || ip.length > 80)) return null;
    const base = path.resolve(root) + path.sep;
    const sub = ip || '.';                 // 来源 IP 子目录（已过分隔符/穿越白名单）或库根
    const dir = path.resolve(root, sub);
    const full = path.resolve(dir, name);  // name 已过白名单：两段 resolve 分步归一
    if ((dir !== path.resolve(root) && !dir.startsWith(base)) || !full.startsWith(base)) return null; // 双重边界终判（dir 允许为库根本身）
    return full;
  }

  readFile(p) {
    const full = this._resolveFile(p);
    if (!full) return { ok: false, error: '非法的文件路径' };
    try {
      const st = fs.lstatSync(full);
      if (!st.isFile() || st.isSymbolicLink()) return { ok: false, error: '文件不存在' };
      if (st.size > READ_CAP) return { ok: false, error: '文件过大（超过 2MB），请打开目录查看' };
      return { ok: true, content: fs.readFileSync(full, 'utf8'), size: st.size };
    } catch (e) {
      return { ok: false, error: '文件不存在或读取失败' };
    }
  }

  deleteFile(p) {
    const full = this._resolveFile(p);
    if (!full) return { ok: false, error: '非法的文件路径' };
    try {
      fs.unlinkSync(full);
      return { ok: true };
    } catch (e) {
      return { ok: false, error: (e && e.code === 'ENOENT') ? '文件不存在' : '删除失败' };
    }
  }

  /** 把收到的配置文件导入设备配置备份库（进入备份中心 / 合规检查体系） */
  importBackup(p) {
    if (!this.configBackup) return { ok: false, error: '备份库不可用' };
    const device = String((p && p.device) || '').trim();
    const host = String((p && p.host) || (p && p.ip) || '').trim();
    if (!device) return { ok: false, error: '请选择设备' };
    if (!host) return { ok: false, error: '缺少来源地址' };
    const rf = this.readFile(p);
    if (!rf.ok) return rf;
    const r = this.configBackup.save(device, host, rf.content);
    if (r && r.ok) return { ok: true, name: r.name, device: device, host: host, size: rf.size };
    return r;
  }

  /** 目录句柄（electron-main 打开文件夹用） */
  dirOf(svc) {
    if (svc === 'syslog') return this.syslogDir;
    if (svc === 'trap') return this.trapDir;
    const d = this._svcDir(svc);
    if (!d) return null;
    try { fs.mkdirSync(d, { recursive: true }); } catch (e) { /* ignore */ }
    return d;
  }

  syslogTail(sinceSeq) { return this.syslog.tail(sinceSeq); }
  syslogSearch(q) { return this.syslog.search(q || {}); }
  trapTail(sinceSeq) { return this.trap.tail(sinceSeq); }
  netflowTail(sinceSeq) { return this.netflow.tail(sinceSeq); }
  netflowSessions(topN) { return this.netflow.sessions(topN); }
  netflowFlows(f) { return this.netflow.flows(f || {}); }
  netflowClear() { return this.netflow.clear(); }
}

module.exports = { NetServices, defaultConfig, normalizeConfig };
