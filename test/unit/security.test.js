// @ts-check
/* NetTopo 分域测试：安全审查修复与在线升级
 *
 * 由 test/run-tests.js 原段落机械拆分而来，断言与执行顺序保持不变。
 * 共享沙箱、断言计数与临时端口/目录助手见 _harness.js。
 */
'use strict';
const H = /** @type {any} */ (require('./_harness'));
const {
  fs, path, os, net, vmx, root, sandbox,
  execFileSync, execSync, spawn,
  U, M, Layout, PL,
  ok, eq, okSkip, skipCase, rmTmp, pythonHas,
  freeTcpPort, startSyslogWithRetry, waitFor, ShellManager
} = H;

module.exports = async function run() {
  console.log('== 安全修复回归 ==');
  {
    const dgram = /** @type {any} */ (require('dgram'));
    const net = /** @type {any} */ (require('net'));
    const { RegexLab } = /** @type {any} */ (require('../../js/regex-lab.js'));
    const { ShellManager } = /** @type {any} */ (require('../../js/shell.js'));
    const { resolveWithin } = /** @type {any} */ (require('../../js/svc-ftp.js'));
    const { FtpServer } = /** @type {any} */ (require('../../js/svc-ftp.js'));
    const { SyslogServer, parseSyslogMsg } = /** @type {any} */ (require('../../js/svc-syslog.js'));
    const { TftpServer } = /** @type {any} */ (require('../../js/svc-tftp.js'));
    const { MonitorManager, compileComplianceRules, snmpGet, OID_SYSDESCR } = /** @type {any} */ (require('../../js/monitor.js'));
    const waitMs = (ms) => new Promise(r => setTimeout(r, ms));
    const waitUntil = async (fn, ms = 3000, step = 60) => { const t0 = Date.now(); for (;;) { let v; try { v = await fn(); } catch (e) { v = false; } if (v) return true; if (Date.now() - t0 > ms) return false; await waitMs(step); } };
    const tmpSec = fs.mkdtempSync(path.join(require('os').tmpdir(), 'nettopo-sec-'));
    const tmpdir2 = (p) => path.join(tmpSec, p);

    /* ---- M1 RegexLab：工作线程超时执行 + 拉黑 ---- */
    {
      const lab = new RegexLab({ timeoutMs: 900 });
      const evil = '(a|aa)+$';
      const res = await lab.run([
        { pattern: evil, op: 'test', text: 'a'.repeat(40) + 'b' },
        { pattern: 'ntp', op: 'test', text: 'ntp-service enable' },
        { pattern: 'err', flags: 'i', op: 'scan', lines: ['ok', 'ERR line'], maxHits: 5 }
      ]);
      ok(res[0].blocked === true && res[0].hit === false, 'RegexLab：灾难回溯模式被超时处决并拉黑（主进程不阻塞）');
      ok(res[1].ok === true && res[1].hit === true, 'RegexLab：正常模式正常执行');
      ok(res[2].ok === true && res[2].hits.length === 1, 'RegexLab：scan 逐行扫描命中');
      ok(lab.isBlocked(evil), 'RegexLab：黑名单记录该模式');
      const res2 = await lab.run([{ pattern: evil, op: 'test', text: 'ab' }]);
      ok(res2[0].blocked === true && res2[0].ok === false, 'RegexLab：已拉黑模式直接标记，不再执行');
    }
    /* ---- M1 扩展启发式：(a?)+ / (a|aa)* 形态编译期拒绝 ---- */
    ok(compileComplianceRules([
      { id: 'e1', name: 'evil1', pattern: '(a?)+x' },
      { id: 'e2', name: 'evil2', pattern: '(a|aa)*b' },
      { id: 'ok1', name: 'ok', pattern: '\\bntp\\b' }
    ]).map(r => r.id).join(',') === 'ok1', '合规编译：可选/交替嵌套量词形态被拒');

    /* ---- M2/L4 monitor：凭据打码 ---- */
    {
      const stubShell = new (require('events').EventEmitter)();
      const mm3 = new MonitorManager(stubShell, tmpdir2('mlog'), tmpdir2('mtrust.json'));
      const job3 = mm3._newJob({ key: 'k1@h', deviceId: 'k1', name: 'k1', protocol: 'ssh', host: 'h', port: 22, username: 'u', password: 'MYPASS3', commands: ['c'], alerts: [] });
      ok(mm3._maskSecrets(job3, 'echo MYPASS3 done') === 'echo ****** done', '监控日志：设备回显密码写日志前打码');
      ok(mm3._maskSecrets(job3, 'normal line') === 'normal line', '监控日志：无凭据行原样保留');
    }

    /* ---- M3 syslog：msg 内嵌换行折叠（防日志行注入） ---- */
    {
      const ent = parseSyslogMsg('<134>Sep  1 10:00:00 r1 admin login from 1.1.1.1\n2026-09-01 10:00:00 [info] FORGED LINE', '10.0.0.9');
      ok(ent.msg.indexOf('\n') < 0 && ent.msg.indexOf('FORGED LINE') >= 0 && ent.msg.indexOf('\r') < 0, 'syslog：msg 内嵌 CR/LF 折叠为空格（无法注入第二行）');
    }

    /* ---- 归档磁盘总量配额：无认证 UDP 写满系统盘的防线（syslog/trap 与 TFTP 同口径） ---- */
    {
      const sdir = tmpdir2('slog-quota');
      // 预置 900KB 已归档文件：构造时启动扫描计入，使后续写入很快触顶（避免依赖异步 flush 时序）
      fs.mkdirSync(path.join(sdir, 'prehost'), { recursive: true });
      fs.writeFileSync(path.join(sdir, 'prehost', '2026-01-01.log'), Buffer.alloc(900 * 1024, 0x61));
      const ss3 = new SyslogServer({ baseDir: sdir, maxTotalBytes: 1024 * 1024 });
      ok(ss3.status().diskBytes >= 900 * 1024, 'syslog 配额：启动扫描把既有归档计入占用');
      const ent3 = { ts: Date.now(), host: 'q1', severity: 6, facility: 1, tag: 'QTAG', msg: 'x'.repeat(300) };
      for (let i = 0; i < 4000; i++) ss3._writeEntry(ent3);
      const st3 = ss3.status();
      ok(st3.diskDropped > 0, 'syslog 配额：超限后丢档如实计数（diskDropped=' + st3.diskDropped + '）');
      ok(st3.diskBytes <= st3.diskQuota, 'syslog 配额：占用计数不超过上限（' + st3.diskBytes + '/' + st3.diskQuota + '）');
    }
    {
      const { TrapServer } = /** @type {any} */ (require('../../js/svc-trap.js'));
      const tdir = tmpdir2('trap-quota');
      fs.mkdirSync(path.join(tdir, 'prehost'), { recursive: true });
      fs.writeFileSync(path.join(tdir, 'prehost', '2026-01-01.log'), Buffer.alloc(900 * 1024, 0x61));
      const ts3 = new TrapServer({ baseDir: tdir, maxTotalBytes: 1024 * 1024 });
      ok(ts3.status().diskBytes >= 900 * 1024, 'trap 配额：启动扫描把既有归档计入占用');
      const tent = { ts: Date.now(), host: 'q2', version: 2, community: 'pub', uptime: 123, trap: 'coldStart', oid: '1.3.6.1.6.3.1.1.5.1', msg: 'y'.repeat(300) };
      for (let i = 0; i < 4000; i++) ts3._writeEntry(tent);
      const tst = ts3.status();
      ok(tst.diskDropped > 0, 'trap 配额：超限后丢档如实计数（diskDropped=' + tst.diskDropped + '）');
      ok(tst.diskBytes <= tst.diskQuota, 'trap 配额：占用计数不超过上限（' + tst.diskBytes + '/' + tst.diskQuota + '）');
    }

    /* ---- 日志跨天保留：监控日志与 WebShell 审计日志的超期日期目录清理（磁盘不再无界增长） ---- */
    {
      const p2k = (n) => String(n).padStart(2, '0');
      const now = new Date();
      const todayDir = now.getFullYear() + '-' + p2k(now.getMonth() + 1) + '-' + p2k(now.getDate());
      const oldMs = new Date(2020, 0, 15).getTime();
      const age = (p) => { try { fs.utimesSync(p, new Date(oldMs), new Date(oldMs)); } catch (e) { /* ignore */ } };
      // 监控日志：<设备>/<日期>/；近 1 小时有写入的不清（守卫），旧目录 mtime 需一并拨回
      {
        const { MonitorManager: MM4 } = /** @type {any} */ (require('../../js/monitor.js'));
        const mdir = tmpdir2('mkeep');
        fs.mkdirSync(path.join(mdir, 'SW1', '2020-01-01'), { recursive: true });
        fs.writeFileSync(path.join(mdir, 'SW1', '2020-01-01', 'a.log'), 'old');
        age(path.join(mdir, 'SW1', '2020-01-01'));
        age(path.join(mdir, 'SW1', '2020-01-01', 'a.log'));
        fs.mkdirSync(path.join(mdir, 'SW1', todayDir), { recursive: true });
        fs.writeFileSync(path.join(mdir, 'SW1', todayDir, 'b.log'), 'now');
        const stub4 = new (require('events').EventEmitter)();
        new MM4(stub4, mdir, tmpdir2('mtrust-keep.json'));
        ok(!fs.existsSync(path.join(mdir, 'SW1', '2020-01-01')), '日志保留：监控超期日期目录已清理');
        ok(fs.existsSync(path.join(mdir, 'SW1', todayDir, 'b.log')), '日志保留：当日监控日志保留');
      }
      // WebShell 审计日志：WebShell-<主机>/<日期>/
      {
        const { ShellManager: SM4 } = /** @type {any} */ (require('../../js/shell.js'));
        const sdir = tmpdir2('wkeep');
        fs.mkdirSync(path.join(sdir, 'WebShell-r1', '2020-01-01'), { recursive: true });
        fs.writeFileSync(path.join(sdir, 'WebShell-r1', '2020-01-01', 'a.log'), 'x');
        age(path.join(sdir, 'WebShell-r1', '2020-01-01'));
        age(path.join(sdir, 'WebShell-r1', '2020-01-01', 'a.log'));
        fs.mkdirSync(path.join(sdir, 'WebShell-r1', todayDir), { recursive: true });
        fs.writeFileSync(path.join(sdir, 'WebShell-r1', todayDir, 'b.log'), 'y');
        new SM4({ logDir: sdir });
        ok(!fs.existsSync(path.join(sdir, 'WebShell-r1', '2020-01-01')), '日志保留：WebShell 超期审计日期目录已清理');
        ok(fs.existsSync(path.join(sdir, 'WebShell-r1', todayDir, 'b.log')), '日志保留：当日 WebShell 审计保留');
      }
    }

    /* ---- M5 syslog：超限大文件只读尾部仍可检索 ---- */
    {
      const sdir = tmpdir2('slog');
      const ss2 = new SyslogServer({ baseDir: sdir });
      const big = path.join(sdir, 'host1', '2026-09-03.log');
      fs.mkdirSync(path.dirname(big), { recursive: true });
      const pad = 'x'.repeat(100) + '\n';
      const tail = 'Sep  1 10:00:00 r1 SPECIALNEEDLE found\n';
      const body = pad.repeat(Math.ceil((4.5 * 1024 * 1024 - tail.length) / pad.length));
      fs.writeFileSync(big, body + tail, 'utf8');
      const r = await ss2.search({ keyword: 'SPECIALNEEDLE' });
      ok(r.ok && r.total === 1 && r.items.length === 1 && r.items[0].host === 'host1', 'syslog 检索：4.5MB 大文件尾部读取仍命中（不再全量读入内存）');
      rmTmp(sdir);
    }

    /* ---- M9 FTP：来源 IP 认证失败封禁 ---- */
    {
      const froot2 = tmpdir2('ftpban');
      const fsrv2 = new FtpServer({ rootDir: froot2 });
      for (let i = 0; i < 15; i++) fsrv2._noteAuthFail('10.6.6.6');
      ok(fsrv2._isBanned('10.6.6.6') === true, 'FTP：认证失败窗口内累计 15 次封禁来源 IP');
      ok(fsrv2._isBanned('10.6.6.7') === false, 'FTP：未达阈值的其它 IP 不受影响');
      fsrv2.bans.set('10.6.6.8', Date.now() - 1000);
      ok(fsrv2._isBanned('10.6.6.8') === false, 'FTP：封禁到期自动解除');
      rmTmp(froot2);
    }

    /* ---- L13 FTP：resolveWithin 控制字符 / 尾部点号 ---- */
    {
      const rwRoot = tmpdir2('rw');
      fs.mkdirSync(rwRoot, { recursive: true });
      ok(resolveWithin(rwRoot, 'a\rb.cfg') === null && resolveWithin(rwRoot, 'a\x01b.cfg') === null, 'FTP 路径：控制字符拒收（防 Linux 怪文件名 + LIST 注入裸 CR）');
      const dotName = resolveWithin(rwRoot, 'file.cfg..');
      ok(dotName != null && dotName.endsWith('file.cfg'), 'FTP 路径：尾部点号剥除（与 Win32 规范化一致防静默碰撞）');
      ok(resolveWithin(rwRoot, '...') === null, 'FTP 路径：纯点号段拒收');
      rmTmp(rwRoot);
    }

    /* ---- L15 TFTP：单来源 IP 会话配额 ---- */
    {
      const troot2 = tmpdir2('tftpquota');
      const tsrv2 = new TftpServer({ rootDir: troot2, maxSessions: 8, maxSessionsPerIp: 1 });
      ok((await tsrv2.start(0)).ok, 'TFTP 启动（配额测试）');
      const sendWrq = () => new Promise((res, rej) => {
        const s = dgram.createSocket('udp4');
        const t = setTimeout(() => rej(new Error('TFTP 应答超时')), 3000);
        s.on('message', (m) => { clearTimeout(t); s.close(); res(m); });
        s.bind(0, () => s.send(Buffer.concat([Buffer.from([0, 2]), Buffer.from('perip' + Math.random() + '.cfg\0octet\0')]), tsrv2.port, '127.0.0.1'));
      });
      const first = await sendWrq();
      ok(first.length >= 4 && (first.readUInt16BE(0) === 4 || first.readUInt16BE(0) === 6), 'TFTP：首个 WRQ 正常应答');
      // 语义已收紧（第三轮 M4）：单来源配额只统计**已真正交换数据**的会话。
      // 旧实现按伪源 IP 计数，而 UDP 源地址可任意伪造——攻击者用 2 个伪源各发 4 个 WRQ 即可占满
      // 全部槽位，真实设备恒收 ERROR 4；反过来伪造受害设备 IP 也能定向顶掉它的传输。
      // 未进展会话改由「握手期短超时 + 全局满员时逐出未进展会话」治理，真实设备永远进得来。
      const second = await sendWrq();
      ok(second.length >= 4 && (second.readUInt16BE(0) === 4 || second.readUInt16BE(0) === 6), 'TFTP：未进展会话不再占用单来源配额（伪源 IP 计数无防护价值）');
      // 全局满员时必须逐出未进展会话而不是回 ERROR 4（真实设备据此永远拿得到槽位）
      const tsrv3 = new TftpServer({ rootDir: troot2, maxSessions: 2, maxSessionsPerIp: 4 });
      ok((await tsrv3.start(0)).ok, 'TFTP 启动（逐出用例）');
      const wrqTo = (port) => new Promise((res, rej) => {
        const s = dgram.createSocket('udp4');
        const t = setTimeout(() => rej(new Error('TFTP 应答超时')), 3000);
        s.on('message', (m) => { clearTimeout(t); s.close(); res(m); });
        s.bind(0, () => s.send(Buffer.concat([Buffer.from([0, 2]), Buffer.from('ev' + Math.random() + '.cfg\0octet\0')]), port, '127.0.0.1'));
      });
      await wrqTo(tsrv3.port); await wrqTo(tsrv3.port); // 占满 maxSessions=2（均未进展）
      const evicted = await wrqTo(tsrv3.port);
      ok(evicted.length >= 4 && (evicted.readUInt16BE(0) === 4 || evicted.readUInt16BE(0) === 6) && tsrv3.status().evicted >= 1,
        'M4：会话槽满员时逐出未进展会话，真实来源仍被服务（旧实现恒回 ERROR 4）');
      await tsrv3.stop();
      await tsrv2.stop();
      rmTmp(troot2);
    }

    /* ---- M8 SNMP：响应来源校验 ---- */
    {
      const tlv = (tag, body) => Buffer.concat([Buffer.from([tag, body.length]), body]);
      const val = Buffer.from('fake-agent', 'utf8');
      const vb = tlv(0x30, Buffer.concat([tlv(0x06, Buffer.from([43, 6, 1, 2, 1, 1, 1, 0])), tlv(0x04, val)]));
      const mkResp = (ridBytes, community) => tlv(0x30, Buffer.concat([
        tlv(0x02, Buffer.from([1])),
        tlv(0x04, Buffer.from(community, 'utf8')),
        tlv(0xa2, Buffer.concat([tlv(0x02, ridBytes), tlv(0x02, Buffer.from([0])), tlv(0x02, Buffer.from([0])), tlv(0x30, vb)]))
      ]));
      const agent = dgram.createSocket('udp4');
      const rd = (buf, p) => ({ body: buf.subarray(p + 2, p + 2 + buf[p + 1]), next: p + 2 + buf[p + 1] });
      let spoofSock = null;
      try {
        spoofSock = dgram.createSocket('udp4');
        await new Promise((res, rej) => { spoofSock.once('error', rej); spoofSock.bind(0, '127.0.0.2', res); });
      } catch (e) { try { if (spoofSock) spoofSock.close(); } catch (e2) { /* ignore */ } spoofSock = null; }
      agent.on('message', (msg, rinfo) => {
        const top = rd(msg, 0);
        const f2 = rd(top.body, rd(top.body, 0).next);
        const reqRid = rd(rd(top.body, f2.next).body, 0).body;
        const resp = mkResp(reqRid, 'public');
        try {
          if (agent.spoof && spoofSock) spoofSock.send(resp, rinfo.port, '127.0.0.1'); // 从绑定 127.0.0.2 的套接字发出：来源非请求目标
          else agent.send(resp, rinfo.port, rinfo.address);
        } catch (e) { /* 平台不支持 127.0.0.2 时忽略 */ }
      });
      await new Promise((res) => agent.bind(0, '127.0.0.1', res));
      const aport = agent.address().port;
      // 正向对照：来源正确的响应被采信
      const rOk = await snmpGet('127.0.0.1', 'public', [OID_SYSDESCR], 2000, aport);
      ok(rOk.ok === true, 'SNMP 来源校验：目标本体的响应被采信（正向对照）');
      // 负向：rid/community 全部合法但来源非请求目标 → 拒收直至超时
      if (spoofSock) {
        agent.spoof = true;
        const rSpoof = await snmpGet('127.0.0.1', 'public', [OID_SYSDESCR], 700, aport);
        ok(rSpoof.ok === false, 'SNMP 来源校验：rid/community 合法但来源非目标 IP 的抢答包被拒收');
      } else {
        skipCase('SNMP 来源校验：rid/community 合法但来源非目标 IP 的抢答包被拒收', '平台不支持绑定 127.0.0.2');
      }
      agent.close();
      if (spoofSock) spoofSock.close();
    }

    /* ---- L3/L4 shell：host 控制字符清洗 + 审计日志密码打码 ---- */
    {
      // L3：host 内嵌换行被剔除，审计日志头不再能注入伪造行
      const logDir1 = tmpdir2('shlog1');
      const sm1 = new ShellManager({ logDir: logDir1 });
      sm1.connect({ protocol: 'telnet', host: 'host\nINJ', port: 1, username: 'op', timeout: 300 });
      await waitUntil(() => sm1.sessions.size === 0, 3000); // 连接失败（拒连）即收尾
      await waitMs(200);
      const d1 = path.join(logDir1, fs.readdirSync(logDir1)[0]);
      const day1 = path.join(d1, fs.readdirSync(d1)[0]);
      const log1 = fs.readFileSync(path.join(day1, fs.readdirSync(day1)[0]), 'utf8');
      ok(log1.indexOf('\nINJ') < 0 && log1.indexOf('hostINJ') >= 0, 'Shell 审计日志：host 内嵌换行已剔除（无法注入伪造审计行）');
      // L4：设备回显密码写日志前打码
      const logDir2 = tmpdir2('shlog2');
      const fake = net.createServer((s) => {
        s.write('Password: ');
        s.on('data', (d) => { s.write('echo:' + d.toString()); });
      });
      await new Promise((res) => fake.listen(0, '127.0.0.1', res));
      const sm2 = new ShellManager({ logDir: logDir2 });
      sm2.connect({ protocol: 'telnet', host: '127.0.0.1', port: fake.address().port, username: 'op1', password: 'SECRETPW1', autoLogin: true, timeout: 3000 });
      await waitMs(1000); // 等自动登录提交与设备回显写入日志
      sm2.closeAll();
      await waitMs(300);
      const d2 = path.join(logDir2, fs.readdirSync(logDir2)[0]);
      const day2 = path.join(d2, fs.readdirSync(d2)[0]);
      const log2 = fs.readFileSync(path.join(day2, fs.readdirSync(day2)[0]), 'utf8');
      ok(log2.indexOf('SECRETPW1') < 0 && log2.indexOf('******') >= 0, 'Shell 审计日志：设备回显的密码已打码（恶意服务端无法借日志扩散凭据）');
      fake.close();
      rmTmp(tmpSec);
    }

    /* ---- L7/L10 util：类型数据原型键 + 工程字段限长 ---- */
    {
      // util.js 在 vm 沙箱内执行：原型断言用「in」判别（跨 realm 可比），不用宿主 Object.prototype 恒等比较
      const rProto = U.sanitizeTypeData(JSON.parse('{"__proto__":{"c1":"#ff0000","c2":"#ff0000","stroke":"#ff0000"}}'), []);
      ok(Object.keys(rProto.overrides).length === 0 && !('c1' in rProto.overrides), '类型清洗：__proto__ 键被丢弃（不再触发改写 overrides 原型）');
      const rCt = U.sanitizeTypeData({}, [{ key: '__proto__', label: 'x', c1: '#ff0000' }, { key: 'ok1', label: 'y', c1: '#ff0000' }]);
      ok(rCt.customTypes.length === 2 && rCt.customTypes.every(t => t.key !== '__proto__'), '类型清洗：自定义类型原型键名被拒（自动重生成为安全 key）');
      const g = U.sanitizeGraph(
        [{ id: 'n1', name: 'dev1', note: 'a'.repeat(3000) }],
        [{ a: 'n1', b: 'n1', aIf: 'x'.repeat(100), note: 'n'.repeat(1000) }],
        [{ id: 't1', text: 't'.repeat(20000) }]
      );
      ok(g.nodes[0].note.length === 2000, '工程清洗：设备备注限长 2000');
      ok(g.links[0].aIf.length === 64 && g.links[0].note.length === 500, '工程清洗：接口名/连线备注限长');
      ok(g.texts[0].text.length === 10000, '工程清洗：文本框限长 10000');
    }

    /* ---- 日志检索工作线程（主进程不再被大目录同步扫描阻塞） ---- */
    {
      const { searchMonitorLogs, searchSyslogLogs } = /** @type {any} */ (require('../../js/log-search.js'));
      // monitor 布局：<base>/<设备>/<日期>/<设备_管理口>.log
      const monDir = tmpdir2('monsearch');
      const monFile = path.join(monDir, '核心SW1', '2026-09-03', '核心SW1_10.1.1.1.log');
      fs.mkdirSync(path.dirname(monFile), { recursive: true });
      fs.writeFileSync(monFile, ['line one', 'Sep  3 10:00:00 CORESWITCH-MARKER down', 'line three', ''].join('\n'), 'utf8');
      const rm1 = await searchMonitorLogs(monDir, 'coreswitch-marker');
      ok(rm1.ok && rm1.total === 1 && rm1.items.length === 1 && rm1.items[0].device === '核心SW1'
        && rm1.items[0].file === '核心SW1_10.1.1.1.log' && rm1.items[0].matches[0].line === 1,
        '日志检索（monitor 布局，工作线程）：命中行携带设备/文件/行号');
      // 与 logs-read 尾部截断口径一致：>4MB 文件行号仍可与 logs-read 内容对齐（同为尾部读取）
      const bigFile = path.join(monDir, '核心SW1', '2026-09-03', '核心SW1_10.1.1.2.log');
      fs.writeFileSync(bigFile, ('x'.repeat(100) + '\n').repeat(44000) + 'TAIL-MARKER-98765' + '\n', 'utf8'); // ~4.5MB
      const rm2 = await searchMonitorLogs(monDir, 'tail-marker-98765');
      ok(rm2.ok && rm2.total === 1, '日志检索（monitor）：超 4MB 文件只读尾部仍可命中');
      const rm3 = await searchMonitorLogs(monDir, '');
      ok(rm3.ok === false, '日志检索（monitor）：空关键字拒绝');
      // syslog 布局：<base>/<主机>/<日期>.log（含 hostFilter 与大小写不敏感）
      const sysDir = tmpdir2('syssearch');
      const sysFile = path.join(sysDir, 'fw1', '2026-09-03.log');
      fs.mkdirSync(path.dirname(sysFile), { recursive: true });
      fs.writeFileSync(sysFile, ['Sep  3 10:00:00 fw1 ADMIN LOGIN SUCCESS', 'Sep  3 10:00:01 fw1 link down', ''].join('\n'), 'utf8');
      const rs1 = await searchSyslogLogs(sysDir, 'admin login', '');
      ok(rs1.ok && rs1.total === 1 && rs1.items.length === 1 && rs1.items[0].host === 'fw1'
        && typeof rs1.items[0].matches[0] === 'string', '日志检索（syslog 布局，工作线程）：命中返回主机与行文本');
      const rs2 = await searchSyslogLogs(sysDir, 'link down', 'fw2');
      ok(rs2.ok && rs2.total === 0 && rs2.items.length === 0, '日志检索（syslog）：hostFilter 精确过滤');
      rmTmp(monDir);
      rmTmp(sysDir);
    }

    /* ---- 已信任主机指纹管理（TOFU 信任库查看/撤销） ---- */
    {
      const stubShell2 = new (require('events').EventEmitter)();
      const trustFile = tmpdir2('trust.json');
      const mm4 = new MonitorManager(stubShell2, tmpdir2('tlog4'), trustFile);
      mm4.trusted.set('10.7.7.7', 'SHA256:AAAA');
      mm4.trusted.set('core-sw.local', 'SHA256:BBBB');
      const tl = mm4.trustList();
      ok(tl.ok && tl.items.length === 2 && tl.items[0].host === '10.7.7.7', '信任管理：列表返回 host 与指纹（按主机排序）');
      const rv = mm4.trustRevoke('10.7.7.7');
      ok(rv.ok && rv.removed === true && mm4.trustList().items.length === 1, '信任管理：撤销后从信任库移除');
      // 撤销落盘：重新加载信任库（新实例指向同一文件）不再包含已撤销主机
      const mm5 = new MonitorManager(stubShell2, tmpdir2('tlog5'), trustFile);
      ok(mm5.trustList().items.every(i => i.host !== '10.7.7.7'), '信任管理：撤销持久化（重载后不复活）');
      ok(mm4.trustRevoke('not-exist').removed === false, '信任管理：撤销不存在的主机如实返回未删除');
    }

    /* ---- 在线升级：版本比对 / 资产挑选 / 校验 / 清洗 ---- */
    console.log('== 在线升级 ==');
    {
      const U2 = /** @type {any} */ (require('../../js/updater.js'));
      // 版本比对：日期优先、字母次之；semver 段一致性；格式无法解析返回 null
      const cv = U2.compareVersion;
      eq(cv('1.0.0-20260903e', 'v1.0.0-20260903e'), 0, '升级版本比对：v 前缀归一相等');
      eq(cv('1.0.0-20260903e', '1.0.0-20260903d'), 1, '升级版本比对：字母递增为更新');
      eq(cv('1.0.0-20260903e', '1.0.0-20260910a'), -1, '升级版本比对：日期跨天为更新');
      eq(cv('1.0.0-20260903e', '1.0.0-20260903'), 1, '升级版本比对：带字母大于无字母');
      eq(cv('2.0.0-20250101a', '1.0.0-20260903e'), 1, '升级版本比对：semver 主版本优先于日期');
      eq(cv('1.0.0-20260903e', '20260910a'), -1, '升级版本比对：纯日期 tag 兼容');
      eq(cv('1.0.0-20260903e', 'v2'), null, '升级版本比对：无法解析返回 null（不自动升级）');
      // 资产挑选：便携版 exe 优先 + 同名 sha256；缺 sha 如实标记；平台不符返回 null
      const rel = { assets: [
        { name: 'nettopo-setup.exe', size: 10, browser_download_url: 'http://x/1' },
        { name: '网络拓扑管理软件-1.0.0-20260910a-portable.exe', size: 90300000, browser_download_url: 'http://x/2' },
        { name: '网络拓扑管理软件-1.0.0-20260910a-portable.exe.sha256', size: 65, browser_download_url: 'http://x/3' }
      ] };
      const pk = U2.pickAssets(rel, 'win32');
      ok(pk && pk.exe.name.indexOf('portable.exe') > 0 && pk.sha && pk.sha.name.endsWith('.sha256'), '升级资产挑选：便携版 exe 与同名 SHA256 清单');
      ok(U2.pickAssets({ assets: rel.assets.slice(0, 2) }, 'win32').sha === null, '升级资产挑选：缺 SHA256 清单如实标记 null');
      ok(U2.pickAssets(rel, 'darwin') === null, '升级资产挑选：不支持平台返回 null');
      // 文件名清洗：穿越与分隔符
      ok(String(U2.sanitizeAssetName('../../evil exe')).indexOf('/') < 0, '升级资产名清洗：分隔符替换');
      ok(U2.sanitizeAssetName('a/../..\\b.exe').indexOf('..') < 0, '升级资产名清洗：穿越成分剔除');
      // SHA256 校验：正确通过 / 篡改拒绝 / 清单缺失拒绝
      const vfDir = fs.mkdtempSync(path.join(require('os').tmpdir(), 'nettopo-upd-'));
      const vfFile = path.join(vfDir, 'app.exe'), vfSha = path.join(vfDir, 'app.exe.sha256');
      fs.writeFileSync(vfFile, 'payload-bytes');
      fs.writeFileSync(vfSha, require('crypto').createHash('sha256').update('payload-bytes').digest('hex') + '\n');
      ok((await U2.verifySha256File(vfFile, vfSha)).ok === true, '升级校验：SHA256 匹配通过');
      fs.writeFileSync(vfSha, require('crypto').createHash('sha256').update('tampered').digest('hex') + '\n');
      ok((await U2.verifySha256File(vfFile, vfSha)).ok === false, '升级校验：内容被篡改拒绝');
      ok((await U2.verifySha256File(vfFile, path.join(vfDir, 'missing.sha256'))).ok === false, '升级校验：清单缺失拒绝');
      rmTmp(vfDir);
      // psQuote：单引号翻倍（路径进 PowerShell 命令行）
      eq(U2.psQuote("D:\\a'b\\c.exe"), "'D:\\a''b\\c.exe'", '升级 psQuote：单引号转义');
      // 辅助脚本拼装：快路径（改名换入）与慢路径（退出后换入，便携版启动器锁映像 EBUSY 的降级）。
      // 等待方式必须为文件锁轮询——Wait-Process 在目标退出后 PID 复用时永远等错对象（真机实测挂死）
      const rs = U2.buildRestartScript("D:\\app\\NetTopo.exe", "D:\\app\\NetTopo.exe.old-1");
      ok(rs.indexOf('[System.IO.File]::Open(\'D:\\app\\NetTopo.exe.old-1\', \'Open\', \'ReadWrite\', \'None\')') >= 0
        && rs.indexOf('foreach ($i in 1..360)') >= 0, '升级辅助脚本：快路径轮询旧映像文件锁');
      ok(rs.indexOf("Start-Process -FilePath 'D:\\app\\NetTopo.exe'") >= 0
        && rs.indexOf("Remove-Item -LiteralPath 'D:\\app\\NetTopo.exe.old-1' -Force") >= 0
        && rs.indexOf('foreach ($j in 1..10)') >= 0, '升级辅助脚本：快路径启动新版（带扫描重试）并清理备份');
      ok(rs.indexOf('Wait-Process') < 0, '升级辅助脚本：不再使用 Wait-Process（PID 复用挂死风险）');
      const ss = U2.buildSwapScript('D:\\app\\NetTopo.exe', 'D:\\app\\NetTopo.exe.new-7', 'D:\\app\\NetTopo.exe.old-7');
      ok(ss.indexOf("Move-Item -LiteralPath 'D:\\app\\NetTopo.exe' -Destination 'D:\\app\\NetTopo.exe.old-7' -Force") >= 0
        && ss.indexOf("Move-Item -LiteralPath 'D:\\app\\NetTopo.exe.new-7' -Destination 'D:\\app\\NetTopo.exe' -Force") >= 0, '升级辅助脚本：慢路径两次换入（旧版先入 .old）');
      ok(ss.indexOf("Move-Item -LiteralPath 'D:\\app\\NetTopo.exe.old-7' -Destination 'D:\\app\\NetTopo.exe'") >= 0, '升级辅助脚本：换入失败回滚旧版');
      ok(ss.indexOf("Start-Process -FilePath 'D:\\app\\NetTopo.exe'") >= 0 && ss.indexOf("Remove-Item -LiteralPath 'D:\\app\\NetTopo.exe.old-7' -Force") >= 0
        && ss.indexOf('foreach ($j in 1..10)') >= 0, '升级辅助脚本：换入成功启动新版（带扫描重试）并清理备份');
      ok(ss.indexOf("Remove-Item -LiteralPath 'D:\\app\\NetTopo.exe.new-7' -Force") >= 0 && ss.indexOf('foreach ($i in 1..360)') >= 0, '升级辅助脚本：超时保留旧版并清理预置包');
      ok(ss.indexOf('Wait-Process') < 0, '升级辅助脚本：慢路径同样不使用 Wait-Process');
      // apply 拒绝语义：未打包/未下载/非 Windows
      const upd = new U2.Updater({ isPackaged: false });
      const ap1 = upd.apply();
      ok(ap1.ok === false && ap1.error.indexOf('开发环境') >= 0, '升级 apply：开发环境拒绝');
      const upd2 = new U2.Updater({ isPackaged: true, platform: 'win32', updateDir: vfDir });
      const ap2 = upd2.apply();
      ok(ap2.ok === false && ap2.error.indexOf('尚未下载') >= 0, '升级 apply：无已下载包拒绝');
      const upd3 = new U2.Updater({ isPackaged: true, platform: 'linux', updateDir: vfDir });
      upd3.pendingFile = __filename; // 任意存在中的文件即可触发平台分支
      const ap3 = upd3.apply();
      ok(ap3.ok === false && ap3.manual === true, '升级 apply：非 Windows 降级手动');
      // apply 换入前复验（二阶防护）：updates 目录在 userData 下（同用户可写），下载验证与
      // apply 之间升级包可能被替换——此前只查存在性即换入，现在无清单/复验不符都必须拒绝
      {
        const updDir2 = fs.mkdtempSync(path.join(require('os').tmpdir(), 'nettopo-apl-'));
        const pkg = path.join(updDir2, 'a.exe');
        fs.writeFileSync(pkg, 'payload-bytes');
        const uw = new U2.Updater({ isPackaged: true, platform: 'win32', updateDir: updDir2, exePath: pkg });
        uw.pendingFile = pkg;
        const noSha = await uw.apply();
        ok(noSha.ok === false && noSha.error.indexOf('清单缺失') >= 0, '升级 apply：win32 换入前无校验清单拒绝');
        const shaF = pkg + '.sha256';
        fs.writeFileSync(shaF, require('crypto').createHash('sha256').update('other').digest('hex') + '\n');
        uw.pendingShaFile = shaF;
        const bad = await uw.apply();
        ok(bad.ok === false && bad.error.indexOf('复验失败') >= 0, '升级 apply：换入前复验不符拒绝');
        ok(uw.pendingFile === null && uw.state === 'idle', '升级 apply：复验不符后待应用状态作废并复位 idle');
        rmTmp(updDir2);
      }
      // 下载失败路径的状态收尾（审计修复）：任一步失败都必须回到 idle 并清理残留，
      // 否则 state 永远停在 downloading —— check() 恒答「正在下载升级包」、再次下载恒答
      // 「已在下载中」，升级功能直到重启应用才恢复
      {
        const updDir = fs.mkdtempSync(path.join(require('os').tmpdir(), 'nettopo-upd2-'));
        const uw = new U2.Updater({ isPackaged: true, platform: 'win32', updateDir: updDir, currentVersion: 'v1' });
        const big = await uw.downloadAndVerify({ exe: { name: 'a.exe', browser_download_url: 'https://127.0.0.1:1/a.exe', size: 999 * 1024 * 1024 } });
        ok(big.ok === false && uw.state === 'idle', '升级下载：超上限失败后状态复位 idle（旧实现卡在 downloading）');
        const again = await uw.downloadAndVerify({ exe: { name: 'a.exe', browser_download_url: 'https://127.0.0.1:1/a.exe', size: 999 * 1024 * 1024 } });
        ok(/超出大小上限/.test(again.error || ''), '升级下载：复位后可再次发起（不再恒答「已在下载中」）');
        // 缺 SHA256 清单分支：此前既不复位状态也不 cleanup，已下载的 exe 会留在 updates/ 里
        const uw2 = new U2.Updater({ isPackaged: true, platform: 'win32', updateDir: updDir, currentVersion: 'v1' });
        uw2._download = async (url, dest) => { fs.writeFileSync(dest, 'x'); return 1; };  // 桩：模拟下载成功
        const noSha = await uw2.downloadAndVerify({ exe: { name: 'b.exe', browser_download_url: 'https://127.0.0.1:1/b.exe', size: 1 } });
        ok(noSha.ok === false && /SHA256 清单/.test(noSha.error || ''), '升级下载：缺清单时如实拒绝');
        ok(uw2.state === 'idle' && fs.readdirSync(updDir).length === 0, '升级下载：缺清单失败后状态复位且不残留已下载文件');
        rmTmp(updDir);
      }
    }

}
};

if (require.main === module) {
  module.exports()
    .then(() => process.exit(H.finish() ? 1 : 0))
    .catch((err) => { console.error(err); process.exit(1); });
}
