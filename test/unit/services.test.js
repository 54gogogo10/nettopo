// @ts-check
/* NetTopo 分域测试：内置网络服务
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
  {
    const dgram = /** @type {any} */ (require('dgram'));
    const net = /** @type {any} */ (require('net'));
    const { TftpServer, sanitizeTftpName } = /** @type {any} */ (require('../../js/svc-tftp.js'));
    const { FtpServer } = /** @type {any} */ (require('../../js/svc-ftp.js'));
    const { SyslogServer, parseSyslogMsg } = /** @type {any} */ (require('../../js/svc-syslog.js'));
    const { NetServices, normalizeConfig } = /** @type {any} */ (require('../../js/net-services.js'));
    const { ConfigBackupStore } = /** @type {any} */ (require('../../js/config-backup.js'));
    const waitMs = (ms) => new Promise(r => setTimeout(r, ms));
    const waitUntil = async (fn, ms = 3000, step = 80) => { const t0 = Date.now(); for (;;) { let v; try { v = await fn(); } catch (e) { v = false; } if (v) return true; if (Date.now() - t0 > ms) return false; await waitMs(step); } };
    const tmpSvc = fs.mkdtempSync(path.join(require('os').tmpdir(), 'nettopo-netsvc-'));
    const randPort = () => 20000 + Math.floor(Math.random() * 25000);

    /* ---------- 解析层单测 ---------- */
    console.log('== 网络服务：解析与清洗 ==');
    ok(sanitizeTftpName('r1-config.cfg') === 'r1-config.cfg', 'TFTP 文件名白名单：合法名保留');
    ok(sanitizeTftpName('../../evil.cfg') === null, 'TFTP 文件名白名单：拒绝路径穿越');
    ok(sanitizeTftpName('a/b.cfg') === null && sanitizeTftpName('a\\b.cfg') === null, 'TFTP 文件名白名单：拒绝分隔符');
    // 写入配额（TFTP 无认证：只有单文件上限挡不住「几万个 1KB 文件」写满盘 / 耗尽 inode）
    {
      const { NetServices } = /** @type {any} */ (require('../../js/net-services.js'));
      const qRoot = path.join(root, 'test', '_r3b', 'tftp-quota');
      rmTmp(qRoot);
      fs.mkdirSync(qRoot, { recursive: true });
      const tsq = new TftpServer({ rootDir: qRoot, maxFileSize: 1024, maxFilesPerHost: 2, maxTotalBytes: 4096, quotaScanTtlMs: 0 });
      const hostDir = path.join(qRoot, '10.0.0.1');
      fs.mkdirSync(hostDir, { recursive: true });
      ok(tsq._quotaCheck(hostDir).ok === true, 'TFTP 配额：空目录放行');
      fs.writeFileSync(path.join(hostDir, 'a.cfg'), 'x');
      fs.writeFileSync(path.join(hostDir, 'b.cfg'), 'x');
      const q1 = tsq._quotaCheck(hostDir);
      ok(q1.ok === false && /文件数/.test(q1.why), 'TFTP 配额：单来源文件数超限即拒绝（' + q1.why + '）');
      const other = path.join(qRoot, '10.0.0.2');
      fs.mkdirSync(other, { recursive: true });
      fs.writeFileSync(path.join(other, 'big.bin'), Buffer.alloc(8192));
      const q2 = tsq._quotaCheck(other);
      ok(q2.ok === false && /容量上限/.test(q2.why), 'TFTP 配额：全库字节超限即拒绝（' + q2.why + '）');
      const tsq2 = new TftpServer({ rootDir: qRoot, maxFileSize: 1024, maxFilesPerHost: 10, maxTotalBytes: 1024 * 1024, quotaScanTtlMs: 0 });
      ok(tsq2._quotaCheck(hostDir).ok === true, 'TFTP 配额：未超限（含其他来源文件）照常放行');
      // 收件编目扫描上限：洪流下不整库枚举（此处把上限下调以便复现）
      const nsq = new NetServices({ baseDir: path.join(qRoot, 'nsv'), listScanCap: 10 });
      const nd = path.join(qRoot, 'nsv', 'tftp', '10.0.0.9');
      fs.mkdirSync(nd, { recursive: true });
      for (let i = 0; i < 30; i++) fs.writeFileSync(path.join(nd, 'f' + i + '.cfg'), 'x');
      const lf = nsq.listFiles();
      ok(lf.ok === true && lf.truncated === true && lf.items.length <= 300, '编目：超过扫描上限即停止并置 truncated（洪流下不整库枚举）');
      rmTmp(qRoot);
    }
    const pr3 = parseSyslogMsg('<134>Oct 12 22:14:15 myhost su: \'su root\' failed for lonvick on /dev/pts/8', '10.0.0.9');
    ok(pr3.facility === 16 && pr3.severity === 6, 'syslog RFC3164：facility/severity（local0/info）');
    ok(pr3.host === 'myhost' && pr3.ts != null, 'syslog RFC3164：主机名与时间戳');
    ok(/failed for lonvick/.test(pr3.msg) && pr3.tag === 'su', 'syslog RFC3164：tag 与消息体');
    const pr5 = parseSyslogMsg('<165>1 2003-10-11T22:14:15.003Z mymachine.example.com evntslog 12345 ID47 [exampleSDID@32473 iut="3"] An application event log entry', '10.0.0.9');
    ok(pr5.facility === 20 && pr5.severity === 5, 'syslog RFC5424：facility/severity（local4/notice）');
    ok(pr5.host === 'mymachine.example.com' && pr5.ts === Date.UTC(2003, 9, 11, 22, 14, 15, 3), 'syslog RFC5424：主机名与 ISO 时间戳（UTC）');
    ok(/An application event log entry/.test(pr5.msg) && !pr5.msg.includes('['), 'syslog RFC5424：结构化数据剥除');
    // RFC5424 数字时区偏移：+08:00 表示墙钟超前 UTC 8 小时（UTC = 墙钟 − 偏移）
    {
      const pz = parseSyslogMsg('<134>1 2026-09-02T10:00:00+08:00 dev1 app - - msg', '10.0.0.9');
      ok(pz.ts === Date.UTC(2026, 8, 2, 2, 0, 0), 'syslog RFC5424：+08:00 偏移换算 UTC（减偏移）');
      const pn = parseSyslogMsg('<134>1 2026-09-02T02:00:00-05:00 dev1 app - - msg', '10.0.0.9');
      ok(pn.ts === Date.UTC(2026, 8, 2, 7, 0, 0), 'syslog RFC5424：-05:00 偏移换算 UTC（加偏移）');
    }
    const prRaw = parseSyslogMsg('Interface GigabitEthernet0/0/1 is DOWN', '10.0.0.9');
    ok(prRaw.pri == null && prRaw.host === '10.0.0.9' && /is DOWN/.test(prRaw.msg), 'syslog 裸文本：无 PRI 回退来源地址');
    const prBig = parseSyslogMsg('<999>Sep  1 10:00:00 r1 some message', '10.0.0.9');
    ok(prBig.pri === 191 && prBig.facility === 23 && prBig.severity === 7, 'syslog PRI 越界钳制 191');
    const nc = normalizeConfig({ tftp: { enabled: 1, port: 99999 }, ftp: { port: 'x', username: 'a\u000db', password: ' p ', pasvMin: 80, pasvMax: 90 }, syslog: { enabled: 'true' } });
    ok(nc.tftp.enabled === false && nc.tftp.port === 69, '配置归一化：非法端口/布尔钳制（tftp）');
    ok(nc.ftp.port === 21 && nc.ftp.username === 'ab' && nc.ftp.password === 'p', '配置归一化：端口回退与凭据控制字符剔除');
    ok(nc.ftp.pasvMin === 0 && nc.ftp.pasvMax === 0, '配置归一化：非法被动端口范围（<1024）回退随机');
    ok(nc.syslog.enabled === false, '配置归一化：字符串开关按 false');
    ok(nc.syslog.alert && nc.syslog.alert.enabled === false && nc.syslog.alert.severity === 3 && Array.isArray(nc.syslog.alert.keywords), '配置归一化：Syslog 告警规则回退默认');
    const ncAlert = normalizeConfig({ syslog: { alert: { enabled: true, severity: 4, keywords: [' down ', 'down', ''], cooldownSec: 99999 } } });
    ok(ncAlert.syslog.alert.enabled === true && ncAlert.syslog.alert.severity === 4 && ncAlert.syslog.alert.keywords.length === 1 && ncAlert.syslog.alert.cooldownSec === 300, '配置归一化：Syslog 告警规则清洗与钳制');
    // 监听地址列表归一化（多宿主机限定暴露面，可多选）：''/'*'/'0.0.0.0' 与具体地址互斥
    // （出现即整体收敛全部网卡）；localhost → 127.0.0.1；非法项剔除；去重封顶 8 个；
    // 未配置/全非法回落仅回环（无认证服务不默认暴露全部网卡）；'*'/'0.0.0.0' 为显式全网卡（互斥收敛）；
    // 旧版单地址字符串兼容（转数组）
    const bindCases = [
      [undefined, ['127.0.0.1']], ['', ['127.0.0.1']], ['*', ['0.0.0.0']], ['0.0.0.0', ['0.0.0.0']],
      ['localhost', ['127.0.0.1']], ['127.0.0.1', ['127.0.0.1']], ['192.168.10.5', ['192.168.10.5']],
      ['eth0', ['127.0.0.1']], ['999.1.1.1', ['127.0.0.1']], ['1.2.3', ['127.0.0.1']],
      [['127.0.0.1', '192.168.10.5'], ['127.0.0.1', '192.168.10.5']],
      [['192.168.10.5', 'localhost', '192.168.10.5'], ['192.168.10.5', '127.0.0.1']],
      [['127.0.0.1', '0.0.0.0'], ['0.0.0.0']],
      [['eth0', '10.0.0.1', '999.1.1.1'], ['10.0.0.1']],
      [[], ['127.0.0.1']]
    ];
    let bindBad = 0;
    for (const [inp, want] of bindCases) {
      const got = normalizeConfig({ listen: inp }).listen;
      if (JSON.stringify(got) !== JSON.stringify(want)) { bindBad++; console.log('  监听地址归一化不符：', JSON.stringify(inp), '→', JSON.stringify(got), '期望', JSON.stringify(want)); }
    }
    ok(bindBad === 0, '配置归一化：监听地址列表清洗（' + bindCases.length + ' 例，含互斥/去重/兼容）');
    // 真实绑定：限定 127.0.0.1 后 UDP/TCP 套接字实际地址即回环（设备不可达）
    {
      const { TftpServer: T2 } = /** @type {any} */ (require('../../js/svc-tftp.js'));
      const { SyslogServer: S2 } = /** @type {any} */ (require('../../js/svc-syslog.js'));
      const { TrapServer: T3 } = /** @type {any} */ (require('../../js/svc-trap.js'));
      const { NetflowServer: N2 } = /** @type {any} */ (require('../../js/svc-netflow.js'));
      const { FtpServer: F2 } = /** @type {any} */ (require('../../js/svc-ftp.js'));
      const addrOf = (s) => { try { return s.address().address; } catch (e) { return ''; } };
      const t2 = new T2({ rootDir: path.join(tmpSvc, 'bind-tftp') });
      ok((await t2.start(0, ['127.0.0.1'])).ok && t2.socks.length === 1 && addrOf(t2.socks[0]) === '127.0.0.1', '监听地址：TFTP 绑定回环生效'); await t2.stop();
      // 用 startSyslogWithRetry（先按 TCP 取号并重试）：start(0, true) 的 UDP 随机端口可能撞上
      // Windows 已占用/保留的 TCP 端口而偶发 EADDRINUSE（见上方 freeTcpPort 注释），
      // 该用例只验证回环绑定，不应受随机端口撞车影响
      const { srv: s2, st: s2r } = await startSyslogWithRetry(path.join(tmpSvc, 'bind-syslog'));
      ok(!!s2r && s2r.ok && s2.udps.length === 1 && addrOf(s2.udps[0]) === '127.0.0.1' && s2.tcps.length === 1 && addrOf(s2.tcps[0]) === '127.0.0.1', '监听地址：Syslog UDP+TCP 绑定回环生效'); await s2.stop();
      const t3 = new T3({ baseDir: path.join(tmpSvc, 'bind-trap') });
      ok((await t3.start(0, ['127.0.0.1'])).ok && t3.udps.length === 1 && addrOf(t3.udps[0]) === '127.0.0.1', '监听地址：Trap 绑定回环生效'); await t3.stop();
      const n2 = new N2({});
      ok((await n2.start(0, ['127.0.0.1'])).ok && n2.socks.length === 1 && addrOf(n2.socks[0]) === '127.0.0.1', '监听地址：NetFlow 绑定回环生效'); await n2.stop();
      const f2 = new F2({ rootDir: path.join(tmpSvc, 'bind-ftp') });
      const f2r = await f2.start(0, ['127.0.0.1']);
      ok(f2r.ok && f2.srvs.length === 1 && addrOf(f2.srvs[0]) === '127.0.0.1', '监听地址：FTP 控制通道绑定回环（PASV 随本端地址）'); await f2.stop();
      // 多地址同端口：127.0.0.1 与 127.0.0.2 各绑一个套接字，端口一致、地址各异（真机多网卡同语义）
      const t4 = new T2({ rootDir: path.join(tmpSvc, 'bind-multi') });
      const t4r = await t4.start(0, ['127.0.0.1', '127.0.0.2']);
      ok(t4r.ok && t4.socks.length === 2
        && new Set(t4.socks.map(addrOf)).size === 2
        && new Set(t4.socks.map((s) => s.address().port)).size === 1,
        '监听地址：多地址同端口各绑一个套接字（TFTP 双回环地址）'); await t4.stop();
      const s3 = new S2({ baseDir: path.join(tmpSvc, 'bind-multi-sys') });
      const s3r = await s3.start(0, false, ['127.0.0.1', '127.0.0.2']);
      ok(s3r.ok && s3.udps.length === 2 && new Set(s3.udps.map(addrOf)).size === 2
        && new Set(s3.udps.map((s) => s.address().port)).size === 1,
        '监听地址：Syslog 多地址同端口生效'); await s3.stop();
    }

    /* ---------- TFTP 服务器（协议级客户端） ---------- */
    console.log('== 网络服务：TFTP 服务器 ==');
    const tftpRoot = path.join(tmpSvc, 'tftp');
    const tsrv = new TftpServer({ rootDir: tftpRoot });
    const tstart = await tsrv.start(0);
    ok(tstart.ok && tstart.port > 0, 'TFTP 启动（随机端口）');
    const u16 = (n) => { const b = Buffer.alloc(2); b.writeUInt16BE(n & 0xffff, 0); return b; };
    const req = (op, name, opts) => Buffer.concat([Buffer.from([0, op]), Buffer.from(name + '\0octet\0'),
      ...(opts || []).map(([k, v]) => Buffer.from(k + '\0' + String(v) + '\0'))]);
    const dataPkt = (n, c) => Buffer.concat([Buffer.from([0, 3]), u16(n), c]);
    const ackPkt = (n) => Buffer.concat([Buffer.from([0, 4]), u16(n)]);
    const sendTo = (sock, buf, port) => new Promise((res) => sock.send(buf, 0, buf.length, port, '127.0.0.1', res));
    const recvFrom = (sock, ms) => new Promise((res) => { const t = setTimeout(() => res(null), ms || 3000); sock.once('message', (buf, rinfo) => { clearTimeout(t); res({ buf, rinfo }); }); });
    const files = [];
    tsrv.on('file', (f) => files.push(f));

    /** 模拟设备 WRQ 上传：返回收到的错误码（null=成功）。srvPort 缺省打首个服务器实例 */
    async function tftpPut(name, content, opts, srvPort) {
      const port = srvPort || tsrv.port;
      const sock = dgram.createSocket('udp4');
      try {
        await sendTo(sock, req(2, name, opts), port);
        let r = await recvFrom(sock);
        if (!r) throw new Error('无响应');
        const rp = r.rinfo.port;
        let blksize = 512;
        if (r.buf.readUInt16BE(0) === 6) {
          let p = 2;
          const o = {};
          while (p < r.buf.length - 1) {
            const z1 = r.buf.indexOf(0, p), z2 = r.buf.indexOf(0, z1 + 1);
            if (z1 < 0 || z2 < 0) break;
            o[r.buf.toString('utf8', p, z1)] = r.buf.toString('utf8', z1 + 1, z2);
            p = z2 + 1;
          }
          if (o.blksize) blksize = parseInt(o.blksize, 10);
        } else if (r.buf.readUInt16BE(0) === 5) {
          return r.buf.readUInt16BE(2);
        }
        const buf = Buffer.from(content);
        for (let off = 0, blk = 1; ; blk++) {
          const chunk = buf.slice(off, off + blksize);
          await sendTo(sock, dataPkt(blk, chunk), rp);
          const a = await recvFrom(sock);
          if (!a) throw new Error('等待 ACK 超时');
          if (a.buf.readUInt16BE(0) === 5) return a.buf.readUInt16BE(2);
          if (a.buf.readUInt16BE(0) !== 4 || a.buf.readUInt16BE(2) !== (blk & 0xffff)) throw new Error('ACK 块号错位');
          off += blksize;
          if (chunk.length < blksize) return null;
        }
      } finally { try { sock.close(); } catch (e) { /* ignore */ } }
      }
    /** 模拟设备 RRQ 下载：返回内容或 { error: code } */
    async function tftpGet(name, opts) {
      const sock = dgram.createSocket('udp4');
      try {
        await sendTo(sock, req(1, name, opts), tsrv.port);
        let r = await recvFrom(sock);
        if (!r) throw new Error('无响应');
        const rp = r.rinfo.port;
        let blksize = 512;
        if (r.buf.readUInt16BE(0) === 6) {
          let p = 2;
          while (p < r.buf.length - 1) {
            const z1 = r.buf.indexOf(0, p), z2 = r.buf.indexOf(0, z1 + 1);
            if (z1 < 0 || z2 < 0) break;
            if (r.buf.toString('utf8', p, z1) === 'blksize') blksize = parseInt(r.buf.toString('utf8', z1 + 1, z2), 10);
            p = z2 + 1;
          }
          await sendTo(sock, ackPkt(0), rp); // 接受选项
          r = await recvFrom(sock);
        } else if (r.buf.readUInt16BE(0) === 5) {
          return { error: r.buf.readUInt16BE(2) };
        }
        const parts = [];
        let blk = 0;
        for (;;) {
          if (r.buf.readUInt16BE(0) === 5) return { error: r.buf.readUInt16BE(2) };
          if (r.buf.readUInt16BE(0) !== 3) throw new Error('期望 DATA');
          const n = r.buf.readUInt16BE(2);
          const chunk = r.buf.slice(4);
          parts.push(chunk);
          blk = n;
          await sendTo(sock, ackPkt(n), rp);
          if (chunk.length < blksize) return Buffer.concat(parts);
          r = await recvFrom(sock);
          if (!r) throw new Error('等待 DATA 超时');
        }
      } finally { try { sock.close(); } catch (e) { /* ignore */ } }
    }

    const cfgText = '!\nversion 15.2\nhostname R1\ninterface GigabitEthernet0/0\n ip address 10.1.1.1 255.255.255.0\n!\nend\n';
    const cfg2 = 'A'.repeat(1024); // 恰好 2 个满块：末尾必须补 0 字节块
    ok(await tftpPut('r1.cfg', cfgText, []) === null, 'TFTP WRQ 无选项：短文件上传成功');
    ok(fs.readFileSync(path.join(tftpRoot, '127.0.0.1', 'r1.cfg'), 'utf8') === cfgText, 'TFTP 落盘：内容一致且按来源 IP 分目录');
    ok(await tftpPut('aligned.bin', cfg2, []) === null, 'TFTP WRQ：整块对齐文件（空结束块）上传成功');
    ok(fs.readFileSync(path.join(tftpRoot, '127.0.0.1', 'aligned.bin'), 'utf8') === cfg2, 'TFTP 落盘：整块对齐内容一致');
    ok(await tftpPut('opt.cfg', cfgText, [['blksize', 1024], ['tsize', Buffer.byteLength(cfgText)]]) === null, 'TFTP WRQ blksize+tsize 选项（OACK 协商）');
    ok(await tftpPut('empty.cfg', '', []) === null, 'TFTP WRQ 空文件（单个 0 字节块）');
    ok(fs.statSync(path.join(tftpRoot, '127.0.0.1', 'empty.cfg')).size === 0, 'TFTP 落盘：空文件 0 字节');
    const got = /** @type {any} */ (await tftpGet('r1.cfg', []));
    ok(got && !got.error && got.toString() === cfgText, 'TFTP RRQ 无选项：读回内容一致');
    const got2 = /** @type {any} */ (await tftpGet('aligned.bin', []));
    ok(got2 && !got.error && got2.toString() === cfg2, 'TFTP RRQ：整块对齐文件读回（结束空块）');
    const got3 = /** @type {any} */ (await tftpGet('r1.cfg', [['blksize', 2048]]));
    ok(got3 && !got3.error && got3.toString() === cfgText, 'TFTP RRQ blksize 选项：OACK 后读回一致');
    const gerr = /** @type {any} */ (await tftpGet('nope.cfg', []));
    ok(gerr && gerr.error === 1, 'TFTP RRQ 不存在文件：ERROR 1');
    // 对端重传：非结束块重复发送只触发重复 ACK，文件不损坏
    {
      const sock = dgram.createSocket('udp4');
      await sendTo(sock, req(2, 'dup.cfg', []), tsrv.port);
      const r0 = await recvFrom(sock);
      const rp = r0.rinfo.port;
      ok(r0.buf.readUInt16BE(0) === 4 && r0.buf.readUInt16BE(2) === 0, 'TFTP WRQ：首包 ACK0');
      const half = Buffer.alloc(512, 0x41); // 第一块为满块（非结束块）
      await sendTo(sock, dataPkt(1, half), rp);
      const a1 = await recvFrom(sock);
      ok(a1.buf.readUInt16BE(0) === 4 && a1.buf.readUInt16BE(2) === 1, 'TFTP 块 1 ACK');
      await sendTo(sock, dataPkt(1, half), rp); // 重传块 1
      const a1b = await recvFrom(sock);
      ok(a1b && a1b.buf.readUInt16BE(0) === 4 && a1b.buf.readUInt16BE(2) === 1, 'TFTP 重传块：补发 ACK 不重写');
      await sendTo(sock, dataPkt(2, Buffer.from('tail')), rp);
      const a2 = await recvFrom(sock);
      ok(a2 && a2.buf.readUInt16BE(2) === 2, 'TFTP 结束短块 ACK');
      const dupContent = fs.readFileSync(path.join(tftpRoot, '127.0.0.1', 'dup.cfg'));
      ok(dupContent.length === 516 && dupContent.slice(512).toString() === 'tail', 'TFTP 重传场景文件不损坏');
      try { sock.close(); } catch (e) { /* ignore */ }
    }
    const werr = await tftpPut('../../evil.cfg', 'x', []);
    ok(werr === 2, 'TFTP WRQ 路径穿越：ERROR 2（访问违规）');
    ok(!fs.existsSync(path.join(tmpSvc, 'evil.cfg')), 'TFTP 路径穿越：库外无文件');
    ok(files.length >= 5 && files.every(f => f.svc === 'tftp' && f.ip === '127.0.0.1'), 'TFTP file 事件（含来源 IP）');
    ok(tsrv.status().rxFiles >= 5 && tsrv.status().rxBytes > 1500, 'TFTP 状态计数（rxFiles/rxBytes）');

    /* ---------- FTP 服务器（协议级客户端） ---------- */
    console.log('== 网络服务：FTP 服务器 ==');
    const ftpRoot = path.join(tmpSvc, 'ftp');
    const fsrv = new FtpServer({ rootDir: ftpRoot, username: 'nettopo', password: 'nettopo' });
    const fstart = await fsrv.start(0);
    ok(fstart.ok && fstart.port > 0, 'FTP 启动（随机端口）');
    class FtpCli {
      constructor(sock) {
        this.sock = sock;
        this.buf = '';
        this.group = [];
        this.queue = [];      // 已完成但未被消费的应答组（避免迟到应答与下一条命令串台）
        /** @type {string} 220 就绪横幅（connect 后由调用方写入） */
        this.greet = '';
        this.resolve = null;
        sock.on('data', (d) => {
          this.buf += d.toString('utf8');
          for (;;) {
            const idx = this.buf.indexOf('\r\n');
            if (idx < 0) break;
            const line = this.buf.slice(0, idx);
            this.buf = this.buf.slice(idx + 2);
            this.group.push(line);
            if (/^\d{3} /.test(line)) {
              const text = this.group.join('\n');
              this.group = [];
              const w = this.resolve;
              this.resolve = null;
              if (w) w(text); else this.queue.push(text);
            }
          }
        });
        this.closedP = new Promise((res) => sock.once('close', res));
      }
      resp() {
        if (this.queue.length) return Promise.resolve(this.queue.shift());
        return new Promise((res, rej) => { const t = setTimeout(() => rej(new Error('FTP 响应超时')), 5000); this.resolve = (v) => { clearTimeout(t); res(v); }; });
      }
      async cmd(line) { const p = this.resp(); this.sock.write(line + '\r\n'); return p; }
      static async connect(port) {
        const sock = net.connect(port, '127.0.0.1');
        const cl = new FtpCli(sock);
        await new Promise((res, rej) => { sock.once('connect', res); sock.once('error', rej); });
        cl.greet = await cl.resp();
        return cl;
      }
      async pasv() {
        const r = await this.cmd('PASV');
        const m = r.match(/\((\d+),(\d+),(\d+),(\d+),(\d+),(\d+)\)/);
        if (!m) throw new Error('PASV 解析失败: ' + r);
        const port = parseInt(m[5], 10) * 256 + parseInt(m[6], 10);
        return new Promise((res, rej) => {
          const s = net.connect(port, '127.0.0.1');
          s.on('error', () => {});
          s.once('connect', () => res(s));
          s.once('error', rej);
        });
      }
      async stor(name, buf) {
        const data = await this.pasv();
        data.on('error', () => {});
        const p150 = this.resp();
        this.sock.write('STOR ' + name + '\r\n');
        const r150 = await p150;
        data.write(buf);
        data.end();
        const p226 = this.resp();
        const r226 = await p226;
        return { r150, r226 };
      }
      async retr(name) {
        const data = await this.pasv();
        const chunks = [];
        data.on('data', (c) => chunks.push(c));
        data.on('error', () => {});
        const p150 = this.resp();
        this.sock.write('RETR ' + name + '\r\n');
        await p150;
        await new Promise((res) => data.once('close', res));
        const p226 = this.resp();
        await p226;
        return Buffer.concat(chunks);
      }
    }
    const fc = await FtpCli.connect(fsrv.port);
    ok(fc.greet.startsWith('220'), 'FTP 220 就绪横幅');
    ok((await fc.cmd('USER nettopo')).startsWith('331'), 'FTP USER 331');
    ok((await fc.cmd('PASS wrong')).startsWith('530'), 'FTP 错误密码 530');
    ok((await fc.cmd('USER nettopo')).startsWith('331'), 'FTP 重新 USER');
    ok((await fc.cmd('PASS nettopo')).startsWith('230'), 'FTP 正确密码 230');
    ok((await fc.cmd('SYST')).startsWith('215'), 'FTP SYST');
    ok((await fc.cmd('FEAT')).includes('PASV') && (await fc.cmd('FEAT')).includes('SIZE'), 'FTP FEAT 特性列表');
    ok((await fc.cmd('OPTS UTF8 ON')).startsWith('200'), 'FTP OPTS UTF8');
    ok((await fc.cmd('TYPE I')).startsWith('200') && (await fc.cmd('TYPE A')).startsWith('200'), 'FTP TYPE I/A');
    ok((await fc.cmd('NOOP')).startsWith('200'), 'FTP NOOP');
    ok((await fc.cmd('PWD')).startsWith('257'), 'FTP PWD');
    ok((await fc.cmd('REST 0')).startsWith('350'), 'FTP REST 0（华为/思科 copy 前的习惯探测）');
    const big = require('crypto').randomBytes(700 * 1024); // 700KB：流式分块
    const sres = await fc.stor('r2-big.cfg', big);
    ok(sres.r150.startsWith('150') && sres.r226.startsWith('226'), 'FTP PASV+STOR 上传 700KB（150→226）');
    ok(fs.readFileSync(path.join(ftpRoot, 'r2-big.cfg')).equals(big), 'FTP 上传落盘内容一致');
    const cfgF = 'sysname HW1\n#\nreturn\n';
    await fc.stor('hw1.cfg', Buffer.from(cfgF));
    const down = await fc.retr('hw1.cfg');
    ok(down.toString() === cfgF, 'FTP PASV+RETR 下载内容一致');
    // 模拟 curl 按 SIZE 收齐后立刻关闭数据通道，控制通道仍须给出正确的完成码。
    {
      const data = await fc.pasv();
      const chunks = [];
      data.on('data', chunk => {
        chunks.push(chunk);
        if (Buffer.concat(chunks).length >= Buffer.byteLength(cfgF)) data.end();
      });
      const first = await fc.cmd('RETR hw1.cfg');
      const final = await fc.resp();
      ok(first.startsWith('150') && final.startsWith('226') && Buffer.concat(chunks).toString() === cfgF,
        'FTP 收齐小文件即关闭数据通道仍返回 226');
    }
    {
      const data = await fc.pasv();
      data.once('data', () => data.destroy());
      const first = await fc.cmd('RETR r2-big.cfg');
      const final = await fc.resp();
      ok(first.startsWith('150') && final.startsWith('426'), 'FTP 中途断开数据通道返回 426');
    }
    ok((await fc.cmd('SIZE hw1.cfg')).startsWith('213 '), 'FTP SIZE');
    ok(/^213 \d{14}$/.test((await fc.cmd('MDTM hw1.cfg')).trim()), 'FTP MDTM');
    // PORT 主动模式：客户端开监听并通告，服务器主动连入
    {
      const dl = net.createServer();
      const connP = new Promise((res) => dl.once('connection', (s) => res(s)));
      await new Promise((res) => dl.listen(0, '127.0.0.1', res));
      const dp = dl.address().port;
      const pr = await fc.cmd('PORT 127,0,0,1,' + Math.floor(dp / 256) + ',' + (dp % 256));
      ok(pr.startsWith('200'), 'FTP PORT 主动模式 200');
      const p150 = fc.resp();
      fc.sock.write('STOR active.cfg\r\n');
      ok((await p150).startsWith('150'), 'FTP 主动模式 STOR 150');
      const ds = await connP;
      ds.write('active-mode-ok');
      ds.end();
      ok((await fc.resp()).startsWith('226'), 'FTP PORT+STOR 上传 226');
      ok(fs.readFileSync(path.join(ftpRoot, 'active.cfg'), 'utf8') === 'active-mode-ok', 'FTP 主动模式落盘一致');
      try { dl.close(); } catch (e) { /* ignore */ }
    }
    {
      const d = await fc.pasv();
      const chunks = [];
      d.on('data', (c) => chunks.push(c));
      d.on('error', () => {});
      ok((await fc.cmd('LIST')).startsWith('150'), 'FTP LIST 150');
      await new Promise((r) => d.once('close', r));
      const listing = Buffer.concat(chunks).toString('utf8');
      ok((await fc.resp()).startsWith('226'), 'FTP LIST 226');
      ok(/hw1\.cfg/.test(listing) && /r2-big\.cfg/.test(listing), 'FTP LIST 内容含已上传文件');
      const d2 = await fc.pasv();
      const chunks2 = [];
      d2.on('data', (c) => chunks2.push(c));
      d2.on('error', () => {});
      await fc.cmd('NLST');
      await new Promise((r) => d2.once('close', r));
      const nl = Buffer.concat(chunks2).toString('utf8');
      ok(nl.includes('hw1.cfg') && nl.includes('active.cfg'), 'FTP NLST 包含已上传文件');
      await fc.resp(); // 消费 226
    }
    ok((await fc.cmd('STOR ../evil.cfg')).startsWith('550'), 'FTP STOR 穿越路径 550');
    ok(!fs.existsSync(path.join(tmpSvc, 'evil.cfg')), 'FTP 穿越无文件落盘');
    ok((await fc.cmd('RETR /../../etc/passwd')).startsWith('550'), 'FTP RETR 穿越路径 550');
    ok((await fc.cmd('QUIT')).startsWith('221'), 'FTP QUIT 221');
    await fc.closedP;
    {
      const f2 = await FtpCli.connect(fsrv.port);
      await f2.cmd('USER nettopo'); await f2.cmd('PASS nettopo');
      ok((await f2.cmd('MKD sub1')).startsWith('257'), 'FTP MKD 建目录');
      ok((await f2.cmd('CWD sub1')).startsWith('250'), 'FTP CWD 进子目录');
      const s = await f2.stor('nested.cfg', Buffer.from('nested-ok'));
      ok(s.r226.startsWith('226'), 'FTP 子目录上传');
      ok(fs.readFileSync(path.join(ftpRoot, 'sub1', 'nested.cfg'), 'utf8') === 'nested-ok', 'FTP 子目录落盘正确');
      ok((await f2.cmd('CDUP')).startsWith('250'), 'FTP CDUP');
      ok((await f2.cmd('DELE sub1/nested.cfg')).startsWith('250'), 'FTP DELE 删除');
      ok((await f2.cmd('QUIT')).startsWith('221'), 'FTP（第二会话）QUIT');
      const f3 = await FtpCli.connect(fsrv.port);
      const r3 = await f3.cmd('STOR x.cfg');
      ok(r3.startsWith('530'), 'FTP 未登录 STOR 530');
      await f3.cmd('QUIT');
    }
    {
      // 单文件大小上限：超限 552 中止且不留半截文件
      const fsmall = new FtpServer({ rootDir: path.join(tmpSvc, 'ftp-small'), maxFileSize: 1024 });
      const st2 = await fsmall.start(0);
      ok(st2.ok, 'FTP（小上限实例）启动');
      const c2 = await FtpCli.connect(fsmall.port);
      await c2.cmd('USER nettopo'); await c2.cmd('PASS nettopo');
      const r2 = await c2.stor('too-big.cfg', Buffer.alloc(4096, 0x61));
      ok(r2.r226.startsWith('552'), 'FTP 超单文件上限 552');
      ok(!fs.existsSync(path.join(tmpSvc, 'ftp-small', 'too-big.cfg')), 'FTP 超限文件不落盘');
      await c2.cmd('QUIT');
      await fsmall.stop();
    }

    /* ---------- Syslog 服务器（UDP / TCP） ---------- */
    console.log('== 网络服务：Syslog 服务器 ==');
    const syslogBase = path.join(tmpSvc, 'syslog');
    const sA = await startSyslogWithRetry(syslogBase, { maxPerSec: 10000 }); // 限速在专用用例中单独测
    const ssrv = sA.srv, sstart = sA.st;
    ok(sstart.ok && sstart.port > 0, 'Syslog 启动（UDP+TCP 同端口）' + (sstart && sstart.ok ? '' : '：' + JSON.stringify(sA.errs.slice(0, 3))));
    const us = dgram.createSocket('udp4');
    const sendUdp = (msg, port) => new Promise((res) => us.send(Buffer.from(msg), 0, Buffer.byteLength(msg), port || ssrv.port, '127.0.0.1', res));
    await sendUdp('<134>Oct 12 22:14:15 r1 sshd[123]: Accepted password for admin');
    await sendUdp('Interface GigabitEthernet0/0/1 is DOWN');
    await waitMs(150);
    let tail = ssrv.tail(0);
    ok(tail.msgs.length === 2, 'Syslog UDP 接收 2 条（RFC3164 + 裸文本）');
    ok(tail.msgs[0].host === 'r1' && tail.msgs[0].severity === 6, 'Syslog RFC3164 解析入库（host/severity）');
    ok(tail.msgs[1].host === '127.0.0.1' && /is DOWN/.test(tail.msgs[1].msg), 'Syslog 裸文本回退来源地址');
    const md = new Date(tail.msgs[0].ts); // 归档日期跟随消息时间戳（Oct 12 → 当年 10-12）
    const dayStr = md.getFullYear() + '-' + String(md.getMonth() + 1).padStart(2, '0') + '-' + String(md.getDate()).padStart(2, '0');
    const dayFile = dayStr + '.log';
    const logPath = syslogBase + path.sep + 'r1' + path.sep + dayFile;
    if (!logPath.startsWith(path.resolve(syslogBase))) throw new Error('日志路径异常'); // 测试自检
    ok(await waitUntil(() => /Accepted password/.test(fs.readFileSync(logPath, 'utf8'))), 'Syslog 按主机/日期归档落盘');
    // TCP 换行 framing + 半包
    const tc = net.connect(ssrv.port, '127.0.0.1');
    tc.on('error', () => {});
    await new Promise((res) => tc.once('connect', res));
    tc.write('<133>Sep  1 10:00:0');
    await waitMs(80);
    tc.write('0 sw2 %%01IFNET/4/IF_STATE(l): interface state changed to down.\n<134>sw2 daemon.info: ok\n');
    await waitMs(150);
    tail = ssrv.tail(tail.last);
    ok(tail.msgs.length === 2 && tail.msgs[0].host === 'sw2', 'Syslog TCP 换行 framing（半包拼帧）');
    // TCP 字节数 framing（RFC 6587 octet-counting）
    const m1 = '<190>Sep  1 10:00:01 sw3 %%01SYS/4/STP(l): stp block';
    tc.write(String(Buffer.byteLength(m1)) + ' ' + m1 + String(Buffer.byteLength(m1)) + ' ' + m1);
    await waitMs(150);
    tail = ssrv.tail(tail.last);
    ok(tail.msgs.length === 2 && tail.msgs.every(m => /stp block/.test(m.msg)), 'Syslog TCP 字节数 framing（一包两帧）');
    tc.end();
    await waitMs(80);
    // 增量拉取 + 检索
    const seqBefore = ssrv.tail(0).last;
    await sendUdp('<189>Oct 12 22:14:16 fw1 %%01SEC/4/attack(l): detect attack UNIQUE-KEY-XYZ');
    await waitMs(120);
    const inc = ssrv.tail(seqBefore);
    ok(inc.msgs.length === 1 && /UNIQUE-KEY-XYZ/.test(inc.msgs[0].msg) && inc.msgs[0].severity === 5, 'Syslog 增量拉取（sinceSeq）');
    ok(await waitUntil(async () => { const r = await ssrv.search({ keyword: 'unique-key-xyz' }); return r.ok && r.total >= 1 && r.items.some(i => i.host === 'fw1'); }), 'Syslog 关键字检索（大小写不敏感、含主机，工作线程执行）');
    ok(await waitUntil(async () => { const r = await ssrv.search({ keyword: 'down', host: 'sw2' }); return r.ok && r.total >= 1 && r.items.every(i => i.host === 'sw2'); }), 'Syslog 检索按主机过滤');
    ok((await ssrv.search({ keyword: '' })).ok === false, 'Syslog 检索空关键字拒绝');
    // 过期清理：伪造旧日期文件（注：消息时间戳 Oct 12 经跨年回退判为去年，其文件名日期早于
    // keepDays 窗口同样会被清理——这正是按文件名日期滚动清理的预期行为，不在此断言它）
    fs.mkdirSync(path.join(syslogBase, 'r1'), { recursive: true });
    fs.writeFileSync(path.join(syslogBase, 'r1', '2020-01-01.log'), 'old\n');
    fs.writeFileSync(path.join(syslogBase, 'r1', '1999-12-31.log'), 'older\n');
    fs.writeFileSync(path.join(syslogBase, 'r1', '2099-01-01.log'), 'future\n');
    // 清理带「近 1 小时内有写入不清」保护（防设备时钟错误持续写旧日期文件被误清）：伪旧文件 mtime 一并回拨
    fs.utimesSync(path.join(syslogBase, 'r1', '2020-01-01.log'), new Date('2020-01-02'), new Date('2020-01-02'));
    fs.utimesSync(path.join(syslogBase, 'r1', '1999-12-31.log'), new Date('2000-01-01'), new Date('2000-01-01'));
    ssrv._cleanupOld();
    ok(!fs.existsSync(path.join(syslogBase, 'r1', '2020-01-01.log')) && !fs.existsSync(path.join(syslogBase, 'r1', '1999-12-31.log')) && fs.existsSync(path.join(syslogBase, 'r1', '2099-01-01.log')), 'Syslog 过期日志清理（旧文件删除、未过期保留）');
    await ssrv.stop();

    /* ---------- Syslog 日志告警（关键字 / 级别阈值 / 冷却 / 热更新） ---------- */
    console.log('== 网络服务：Syslog 日志告警 ==');
    {
      const { normalizeAlertRules, matchAlert } = /** @type {any} */ (require('../../js/svc-syslog.js'));
      // 规则归一化：关键字清洗/去重/截断、级别钳制、冷却钳制、非法输入回退默认
      const nr = normalizeAlertRules({ enabled: true, severity: 99, keywords: ['Down', ' down ', '', 'DOWN', 'x'.repeat(100)], cooldownSec: 1 });
      ok(nr.enabled === true && nr.severity === 3, '告警规则归一化：级别越界回退 err');
      ok(nr.keywords.length === 2 && nr.keywords[0] === 'Down' && nr.keywords[1].length === 64, '告警规则归一化：关键字去重（大小写不敏感）与截断');
      ok(nr.cooldownSec === 300, '告警规则归一化：冷却越界回退默认');
      ok(normalizeAlertRules({ enabled: true, severity: 'off' }).severity === null, '告警规则归一化：severity=off 表示不按级别');
      ok(normalizeAlertRules(null).enabled === false && normalizeAlertRules({ keywords: 'x' }).keywords.length === 0, '告警规则归一化：非法输入回退默认（非数组关键字丢弃）');
      // 匹配语义：tag+msg 子串（大小写不敏感）、级别阈值（severity<=阈值）、未启用不告警
      const rules = normalizeAlertRules({ enabled: true, severity: 3, keywords: ['attack'] });
      ok(matchAlert({ severity: 5, tag: 'SEC', msg: 'detect Attack now' }, rules).via === 'keyword', '告警匹配：关键字大小写不敏感含 tag');
      ok(matchAlert({ severity: 2, tag: 'SYS', msg: 'system reboot' }, rules).via === 'severity', '告警匹配：级别阈值（crit<=err）');
      ok(matchAlert({ severity: 3, tag: 'IF', msg: 'link down (attack)' }, rules).via === 'keyword+severity', '告警匹配：关键字与级别同时命中');
      ok(matchAlert({ severity: 5, tag: 'IF', msg: 'link flap' }, rules) === null, '告警匹配：未命中不告警');
      ok(matchAlert({ severity: 2, msg: 'down' }, normalizeAlertRules({ enabled: true, severity: null, keywords: [] })) === null, '告警匹配：不按级别且无关键字等于关闭');
      ok(matchAlert({ severity: 2, msg: 'down' }, normalizeAlertRules({ enabled: false, severity: 3, keywords: ['down'] })) === null, '告警匹配：未启用不告警');
      // 服务器级：事件发出、同主机同规则冷却抑制、跨主机独立、环形缓冲标记、status 计数
      let alerts = [];
      const asrv = new SyslogServer({ baseDir: path.join(tmpSvc, 'syslog-alert') });
      asrv.setAlertRules({ enabled: true, severity: 3, keywords: ['down'], cooldownSec: 3600 });
      asrv.on('alert', (a) => alerts.push(a));
      const astart = await asrv.start(0, false);
      ok(astart.ok, 'Syslog 告警服务器启动');
      await sendUdp('<131>Oct 12 22:20:00 r1 %%01IFNET/4/IF_STATE(l): GigabitEthernet0/0/1 is DOWN', asrv.port); // 关键字+级别双命中
      await sendUdp('<131>Oct 12 22:20:01 r1 another interface is down too', asrv.port);                        // 同主机同规则：冷却抑制
      await sendUdp('<131>Oct 12 22:20:02 r2 interface is down too', asrv.port);                                // 跨主机：独立冷却
      await sendUdp('<135>Oct 12 22:20:03 r3 user login ok', asrv.port);                                        // 未命中
      ok(await waitUntil(() => alerts.length === 2 && asrv.tail(0).msgs.filter(m => m.alert).length === 3), 'Syslog 告警：同主机冷却抑制、跨主机独立');
      ok(alerts[0].host === 'r1' && alerts[1].host === 'r2', 'Syslog 告警：冷却是按主机独立的');
      ok(alerts[0].matched.length === 1 && /^down$/i.test(alerts[0].matched[0]) && alerts[0].severity === 3, 'Syslog 告警事件携带命中关键字与级别');
      ok(asrv.tail(0).msgs.filter(m => m.alert).length === 3, 'Syslog 告警：命中条目（含冷却期）环形缓冲打标');
      ok(asrv.status().alerts === 2, 'Syslog 告警：status 计数已发出的告警');
      // 冷却表封顶不得整体清零：伪造 ≥513 个来源即可让冷却期内的真实告警立刻复触发（通知风暴）。
      // 这里直接操作内部表以固定复现路径（真实洪流用例受 maxPerSec 与限速窗口影响不稳定）。
      {
        asrv.setAlertRules({ enabled: true, severity: 3, keywords: ['down'], cooldownSec: 3600 });
        const before2 = alerts.length;
        asrv.alertLast.clear();
        asrv._evalAlert({ seq: 1, ts: Date.now(), host: 'REAL-COLD', severity: 3, facility: '', tag: '', msg: 'link down', _day: '' });
        eq(alerts.length, before2 + 1, 'Syslog 冷却：首次命中发出告警');
        for (let i = 0; i < 600; i++) {
          asrv.alertLast.set('flood' + i + '\x00down', Date.now());       // 伪造来源填满冷却表
        }
        asrv._evalAlert({ seq: 2, ts: Date.now(), host: 'REAL-COLD', severity: 3, facility: '', tag: '', msg: 'link down', _day: '' });
        eq(alerts.length, before2 + 1, 'Syslog 冷却：冷却表超限只淘汰最旧（真实主机仍在冷却期内，旧实现 clear() 会立刻复触发）');
        ok(asrv.alertLast.has('REAL-COLD\x00down'), 'Syslog 冷却：真实主机的冷却记录未被洪流挤掉');
        asrv._evalAlert({ seq: 3, ts: Date.now(), host: 'REAL-NEW', severity: 3, facility: '', tag: '', msg: 'link down', _day: '' });
        ok(asrv.alertLast.size <= 512, 'Syslog 冷却：超限后冷却表被压回上限（实际 ' + asrv.alertLast.size + '）');
        ok(asrv.alertLast.has('REAL-NEW\x00down'), 'Syslog 冷却：淘汰的是最旧的一半，最新记录保留');
      }
      // 热更新：关闭规则后不再告警（无需重启）；先确认消息已入库再断言「无新告警」
      const before = alerts.length;
      asrv.setAlertRules({ enabled: true, severity: null, keywords: [], cooldownSec: 300 });
      await sendUdp('<131>Oct 12 22:20:05 r9 cpu overload down', asrv.port);
      ok(await waitUntil(() => asrv.tail(0).msgs.some(m => m.host === 'r9')) && alerts.length === before, 'Syslog 告警：规则热更新即刻生效（不按级别且无关键字不再告警）');
      await asrv.stop();
    }

    /* ---------- SNMP Trap 接收器（v1 / v2c / inform / 限速 / 归档） ---------- */
    console.log('== 网络服务：SNMP Trap 接收器 ==');
    {
      const { parseTrapPacket, trapNameOf, TrapServer } = /** @type {any} */ (require('../../js/svc-trap.js'));
      // 测试内联 BER 编码工具（与 svc-trap 解析器对偶）
      const berLen = (n) => n < 128 ? Buffer.from([n]) : Buffer.from([0x81, n]);
      const tlv = (tag, body) => Buffer.concat([Buffer.from([tag]), berLen(body.length), body]);
      const int = (n) => { const b = []; let v = n; do { b.unshift(v & 0xff); v = v >>> 8; } while (v); return tlv(0x02, Buffer.from(b)); };
      const oct = (s) => tlv(0x04, Buffer.from(s, 'utf8'));
      const oidOf = (s) => { const p = s.split('.').map(Number); const body = [p[0] * 40 + p[1]]; for (let i = 2; i < p.length; i++) { let v = p[i]; const t = [v & 0x7f]; v >>>= 7; while (v) { t.unshift((v & 0x7f) | 0x80); v >>>= 7; } body.push(...t); } return tlv(0x06, Buffer.from(body)); };
      const ticksV = (n) => { const b = []; let v = n; do { b.unshift(v & 0xff); v = v >>> 8; } while (v); return tlv(0x43, Buffer.from(b)); };
      const vbPair = (o, v) => tlv(0x30, Buffer.concat([oidOf(o), v]));

      // 纯函数：v2c Trap（linkDown + ifIndex varbind）
      const vbs2 = tlv(0x30, Buffer.concat([
        vbPair('1.3.6.1.2.1.1.3.0', ticksV(123456)),
        vbPair('1.3.6.1.6.3.1.1.4.1.0', oidOf('1.3.6.1.6.3.1.1.5.3')),
        vbPair('1.3.6.1.2.1.2.2.1.1.2', int(2))
      ]));
      const pkt2 = tlv(0x30, Buffer.concat([int(1), oct('public'), tlv(0xa7, Buffer.concat([int(1), int(0), int(0), vbs2]))]));
      const r2 = parseTrapPacket(pkt2);
      ok(r2.ok === true && r2.version === 'v2c' && r2.community === 'public', 'Trap v2c：解析成功（版本/团体名）');
      ok(r2.standard === true && /linkDown/.test(r2.trapName), 'Trap v2c：标准 Trap OID 命名（linkDown）');
      ok(r2.uptimeTicks === 123456, 'Trap v2c：sysUpTime 解析');
      ok(r2.varbinds.length === 1 && r2.varbinds[0].oid === '1.3.6.1.2.1.2.2.1.1.2' && r2.varbinds[0].value === '2', 'Trap v2c：varbind（ifIndex）保留（剔除 uptime/trapOID 约定项）');
      // 纯函数：v1 Trap（generic 3 = linkUp，思科企业 OID + 代理地址）
      const v1pdu = tlv(0xa4, Buffer.concat([
        oidOf('1.3.6.1.4.1.9'),
        tlv(0x40, Buffer.from([10, 1, 1, 1])),
        int(3), int(0), ticksV(999),
        tlv(0x30, vbPair('1.3.6.1.2.1.2.2.1.1.3', int(3)))
      ]));
      const r1 = parseTrapPacket(tlv(0x30, Buffer.concat([int(0), oct('private'), v1pdu])));
      ok(r1.ok === true && r1.version === 'v1' && /linkUp/.test(r1.trapName) && r1.standard === true, 'Trap v1：generic 3 → linkUp');
      ok(r1.agent === '10.1.1.1' && r1.uptimeTicks === 999, 'Trap v1：代理地址与 TimeTicks');
      // 企业自定义 Trap（v2c snmpTrapOID 指向华为私有子树 / v1 generic 6）
      const entVbs = tlv(0x30, Buffer.concat([vbPair('1.3.6.1.2.1.1.3.0', ticksV(1)), vbPair('1.3.6.1.6.3.1.1.4.1.0', oidOf('1.3.6.1.4.1.2011.6.3.300.2.1'))]));
      const r3 = parseTrapPacket(tlv(0x30, Buffer.concat([int(1), oct('public'), tlv(0xa7, Buffer.concat([int(2), int(0), int(0), entVbs]))])));
      ok(r3.ok === true && r3.standard === false && /enterprise/.test(r3.trapName) && r3.trapOid === '1.3.6.1.4.1.2011.6.3.300.2.1', 'Trap 企业自定义：不误判标准、保留完整 OID');
      ok(/enterpriseSpecific/.test(trapNameOf('1.3.6.1.6.3.1.1.5.6.17').name), 'Trap 名称：enterpriseSpecific(specific=N)');
      // 拒绝路径
      ok(parseTrapPacket(Buffer.from([1, 2, 3, 4, 5, 6, 7, 8])).ok === false, 'Trap：畸形包拒绝');
      ok(parseTrapPacket(tlv(0x30, Buffer.concat([int(3), oct('x'), tlv(0xa7, Buffer.concat([int(1), int(0), int(0), vbs2]))]))).ok === false, 'Trap：v3 版本拒绝');
      ok(parseTrapPacket(tlv(0x30, Buffer.concat([int(1), oct('x'), tlv(0xa2, Buffer.concat([int(1), int(0), int(0), vbs2]))]))).ok === false, 'Trap：GET 响应 PDU（0xa2）不当作 Trap');

      // 服务器端到端：UDP 发包 → 事件 + 归档 + tail 增量；inform 应答；限速
      const trapBase = path.join(tmpSvc, 'trap');
      const tsrv2 = new TrapServer({ baseDir: trapBase, maxPerSec: 3 });
      const tstart2 = await tsrv2.start(0);
      ok(tstart2.ok && tstart2.port > 0, 'Trap 服务器启动（随机端口）');
      const trapEvents = [];
      tsrv2.on('trap', (t) => trapEvents.push(t));
      const us2 = dgram.createSocket('udp4');
      const sendTrap = (pkt) => new Promise((res) => us2.send(pkt, 0, pkt.length, tsrv2.port, '127.0.0.1', res));
      await sendTrap(pkt2);
      await waitMs(150);
      ok(trapEvents.length === 1 && /linkDown/.test(trapEvents[0].trap) && trapEvents[0].host === '127.0.0.1', 'Trap 端到端：v2c 入站事件');
      ok(trapEvents[0].uptime === '20m34s' || /m|s/.test(trapEvents[0].uptime), 'Trap 端到端：uptime 可读化（' + trapEvents[0].uptime + '）');
      const trapDayFile = path.join(trapBase, '127.0.0.1', new Date().getFullYear() + '-' + String(new Date().getMonth() + 1).padStart(2, '0') + '-' + String(new Date().getDate()).padStart(2, '0') + '.log');
      ok(await waitUntil(() => /linkDown/.test(fs.readFileSync(trapDayFile, 'utf8'))), 'Trap 按来源/日期归档落盘（含 trap 名称）');
      // InformRequest：应答 GetResponse（同 request-id）
      const ivbs = tlv(0x30, Buffer.concat([vbPair('1.3.6.1.6.3.1.1.4.1.0', oidOf('1.3.6.1.6.3.1.1.5.1'))]));
      const informPkt = tlv(0x30, Buffer.concat([int(1), oct('public'), tlv(0xa6, Buffer.concat([int(4242), int(0), int(0), ivbs]))]));
      const respPromise = new Promise((res) => {
        us2.once('message', (m) => res(m));
        setTimeout(() => res(null), 1500);
      });
      await sendTrap(informPkt);
      const resp = await respPromise;
      ok(resp && resp[0] === 0x30 && resp.includes(Buffer.from([0xa2])), 'Trap InformRequest 回 GetResponse 应答');
      // 大包 Inform（varbind 区 > 255 字节）：应答的 SEQUENCE/PDU 长度必须用 0x82 两字节长形式，
      // 此前 0x81 截断为低 8 位产出坏包（设备按长度解析失败 → 反复重发 inform）
      const berLen2 = (n) => n < 128 ? Buffer.from([n]) : n < 256 ? Buffer.from([0x81, n]) : Buffer.from([0x82, (n >> 8) & 0xff, n & 0xff]);
      const tlv2 = (tag, body) => Buffer.concat([Buffer.from([tag]), berLen2(body.length), body]);
      const bigVbs = tlv2(0x30, Buffer.concat([
        vbPair('1.3.6.1.2.1.1.3.0', ticksV(8888)),
        vbPair('1.3.6.1.6.3.1.1.4.1.0', oidOf('1.3.6.1.6.3.1.1.5.4')),
        vbPair('1.3.6.1.4.1.99999.1.0', tlv2(0x04, Buffer.alloc(600, 0x41)))
      ]));
      const bigInform = tlv2(0x30, Buffer.concat([int(1), oct('public'), tlv2(0xa6, Buffer.concat([int(7777), int(0), int(0), bigVbs]))]));
      const bigRespPromise = new Promise((res) => {
        us2.once('message', (m) => res(m));
        setTimeout(() => res(null), 1500);
      });
      await sendTrap(bigInform);
      const bigResp = await bigRespPromise;
      ok(!!bigResp, '大包 Inform：收到应答');
      if (bigResp) {
        const walk = (buf, start) => { // 长形式长度（0x81/0x82）TLV 解析
          if (start + 2 > buf.length) return null;
          const tag = buf[start]; let len = buf[start + 1]; let hs = 2;
          if (len & 0x80) { const n = len & 0x7f; if (start + 2 + n > buf.length) return null; len = 0; for (let i = 0; i < n; i++) len = len * 256 + buf[start + 2 + i]; hs = 2 + n; }
          if (start + hs + len > buf.length) return null;
          return { tag, body: buf.subarray(start + hs, start + hs + len), next: start + hs + len };
        };
        const t1 = walk(bigResp, 0);
        ok(t1 && t1.tag === 0x30 && t1.next === bigResp.length, '大包 Inform 应答：顶层 SEQUENCE 长度覆盖整包（0x82 长形式未截断）');
        const pduT = walk(t1.body, walk(t1.body, walk(t1.body, 0).next).next); // version, community 之后即 PDU
        ok(pduT && pduT.tag === 0xa2 && pduT.next === t1.body.length, '大包 Inform 应答：GetResponse PDU 长度自洽');
        const ridT = walk(pduT.body, 0);
        const ridVal = ridT && ridT.body.length <= 4 ? ridT.body.readUIntBE(0, ridT.body.length) : -1;
        ok(ridVal === 7777, '大包 Inform 应答：request-id 回显 7777（正数未变负）');
      }
      // 限速：maxPerSec=3，连发 10 个畸形之外的有效包（第 4 个起丢弃）
      for (let i = 0; i < 10; i++) await sendTrap(pkt2);
      await waitMs(250);
      const tr2 = tsrv2.status();
      ok(tr2.dropped >= 5, 'Trap 限速：超频丢弃并计数（dropped=' + tr2.dropped + '）');
      ok(parseTrapPacket(Buffer.from('not a packet')).ok === false && tsrv2.status().malformed === 0, 'Trap：畸形包不入计数（未发送到服务器）');
      // tail 增量
      const tt = tsrv2.tail(0);
      ok(tt.msgs.length >= 2 && tt.last >= tt.msgs.length, 'Trap tail：环形缓冲拉取');
      const tt2 = tsrv2.tail(tt.last);
      ok(tt2.msgs.length === 0, 'Trap tail：增量（sinceSeq 之后为空）');
      us2.close();
      await tsrv2.stop();
    }

    /* ---------- SNMP v3（USM）：密钥本地化 / 三档安全 / mock 代理全链路 / v3 Trap 接收 ---------- */
    console.log('== SNMP v3（USM） ==');
    {
      const V3 = /** @type {any} */ (require('../../js/snmp-v3.js'));
      const { TrapServer } = /** @type {any} */ (require('../../js/svc-trap.js'));
      const { normalizeConfig } = /** @type {any} */ (require('../../js/net-services.js'));
      // 密钥本地化（与 pysnmp 互操作参考实现逐字节对照）
      eq(Buffer.from(V3.passwordToKey('maplesn', '000000000000000000000002', 'md5')).toString('hex'), '2590dce8d939e9f2ce58ffcc1a8b9ebb', 'v3 密钥本地化：MD5（参考实现对照）');
      eq(Buffer.from(V3.passwordToKey('maplesn', '000000000000000000000002', 'sha')).toString('hex'), 'ab9339559d11dfdf679933677bd96be56a81b302', 'v3 密钥本地化：SHA-1（参考实现对照）');
      ok(V3.normalizeV3User({ user: 'u' }).level === 'noAuth', 'v3 用户归一：仅用户名 → noAuth');
      ok(V3.normalizeV3User({ user: 'u', authProto: 'md5', authPass: 'p' }).level === 'auth', 'v3 用户归一：认证 → auth');
      ok(V3.normalizeV3User({ user: 'u', authProto: 'sha', authPass: 'p', privProto: 'aes', privPass: 'x' }).level === 'authPriv', 'v3 用户归一：认证+加密 → authPriv');
      ok(V3.normalizeV3User({ user: '   ' }) === null, 'v3 用户归一：空用户名拒绝');
      // ---- SHA-2 认证档（RFC 7860）：真机回归——华为 S6700（YunShan OS V600R025）对 v2c 与 SHA-1 都回
      //      `Error: This algorithm is insecure … install feature-software WEAKEA`，只允许 SHA-2；
      //      此前只支持 MD5/SHA-1 ⇒ 在这类设备上 SNMP 完全不可用。此处固化档位、截断长度与往返。
      {
        ok(V3.AUTH_ALGOS['sha2-256'].hash === 'sha256' && V3.AUTH_ALGOS['sha2-256'].mac === 24, 'SHA-2 档位：sha2-256 → HMAC-SHA-256 截断 24 字节（RFC 7860 §7.3）');
        const lens = { 'md5': 12, 'sha': 12, 'sha2-224': 16, 'sha2-256': 24, 'sha2-384': 32, 'sha2-512': 48 };
        const badLen = Object.keys(lens).filter(k => V3.authDigest(Buffer.from('abc'), Buffer.alloc(32, 7), k).length !== lens[k]);
        ok(badLen.length === 0, 'SHA-2 档位：六种算法的 authParams 截断长度全部正确' + (badLen.length ? '（不符：' + badLen.join(',') + '）' : ''));
        ok(V3.normalizeV3User({ user: 'u', authProto: 'sha2-256', authPass: 'p' }).authProto === 'sha2-256', 'v3 用户归一：接受 sha2-256');
        ok(V3.normalizeV3User({ user: 'u', authProto: 'sha2-999', authPass: 'p' }).level === 'noAuth', 'v3 用户归一：未知算法回落 noAuth（不静默用错算法）');
        // 渲染层档位表与主进程实现必须同集合：加档位只改数据表也不会漏改（否则界面选了却发不出去）
        const uiSet = U.V3_AUTH_PROTOS.slice().sort().join(',');
        const coreSet = Object.keys(V3.AUTH_ALGOS).sort().join(',');
        eq(uiSet, coreSet, 'SNMP v3 档位表：渲染层 U.V3_AUTH_PROTOS 与 snmp-v3 AUTH_ALGOS 逐项一致');
        const eng2 = Buffer.from('80001f8804e8c1d3b8a1b2c3', 'hex');
        const u256 = V3.normalizeV3User({ user: 's256', authProto: 'sha2-256', authPass: 'AuthKey123', privProto: 'aes', privPass: 'PrivKey456' });
        const b256 = V3.buildV3Message({ pduTag: 0xa0, oids: ['1.3.6.1.2.1.1.1.0'], engineID: eng2, boots: 5, time: 60000, user: u256, reportable: true, saltCounter: 0x99 });
        const p256 = V3.parseV3Message(b256.msg, { user: u256 });
        ok(p256.ok && p256.authenticated && p256.decrypted, 'v3 authPriv SHA-2 256 + AES：构建→解析往返（验签+解密）');
        ok(V3.parseV3Message(b256.msg, { user: V3.normalizeV3User({ user: 's256', authProto: 'sha2-256', authPass: 'WRONG', privProto: 'aes', privPass: 'PrivKey456' }) }).ok === false, 'v3 SHA-2 256：错误认证口令拒绝');
        const t256 = Buffer.from(b256.msg); t256[t256.length - 5] ^= 1;
        ok(V3.parseV3Message(t256, { user: u256 }).ok === false, 'v3 SHA-2 256：篡改检测');
      }
      // 三档消息构建/解析 + 篡改与错误口令
      const engineID = Buffer.from('80001f8804e8c1d3b8a1b2c3', 'hex');
      const uAP = V3.normalizeV3User({ user: 'ops', authProto: 'sha', authPass: 'AuthKey123', privProto: 'aes', privPass: 'PrivKey456' });
      const b1 = V3.buildV3Message({ pduTag: 0xa0, oids: ['1.3.6.1.2.1.1.1.0'], engineID, boots: 5, time: 60000, user: uAP, reportable: true, saltCounter: 0x1234 });
      const p1 = V3.parseV3Message(b1.msg, { user: uAP });
      ok(p1.ok && p1.authenticated && p1.decrypted && p1.pduTag === 0xa0, 'v3 authPriv AES：构建→解析往返（验签+解密）');
      const uA = V3.normalizeV3User({ user: 'na', authProto: 'md5', authPass: 'p2' });
      const b2 = V3.buildV3Message({ pduTag: 0xa1, oids: ['1.3.6.1.2.1.1.3.0'], engineID, boots: 1, time: 100, user: uA });
      const p2 = V3.parseV3Message(b2.msg, { user: uA });
      ok(p2.ok && p2.authenticated && !p2.decrypted && p2.pduTag === 0xa1, 'v3 authNoPriv MD5：往返');
      const t2m = Buffer.from(b2.msg); t2m[t2m.length - 5] ^= 1;
      ok(V3.parseV3Message(t2m, { user: uA }).ok === false, 'v3 篡改检测：改包拒绝');
      ok(V3.parseV3Message(b2.msg, { user: V3.normalizeV3User({ user: 'na', authProto: 'md5', authPass: 'WRONG' }) }).ok === false, 'v3 错误认证口令拒绝');
      const uN = V3.normalizeV3User({ user: 'nn' });
      const b3 = V3.buildV3Message({ pduTag: 0xa0, oids: ['1.3.6.1.2.1.1.1.0'], engineID, boots: 1, time: 1, user: uN });
      const p3 = V3.parseV3Message(b3.msg, { user: uN });
      ok(p3.ok && !p3.authenticated && !p3.decrypted, 'v3 noAuthNoPriv：往返');
      if (V3.desAvailable()) {
        const uD = V3.normalizeV3User({ user: 'nd', authProto: 'sha', authPass: 'a4', privProto: 'des', privPass: 'd4' });
        const b4 = V3.buildV3Message({ pduTag: 0xa0, oids: ['1.3.6.1.2.1.2.2.1.2.1'], engineID, boots: 9, time: 999, user: uD, saltCounter: 7 });
        const p4 = V3.parseV3Message(b4.msg, { user: uD });
        ok(p4.ok && p4.authenticated && p4.decrypted, 'v3 authPriv DES：往返（本环境支持 DES-CBC）');
      } else {
        let threw = false;
        try { V3.buildV3Message({ pduTag: 0xa0, oids: ['1.3.6.1.2.1.1.1.0'], engineID, boots: 9, time: 999, user: V3.normalizeV3User({ user: 'nd', authProto: 'sha', authPass: 'a4', privProto: 'des', privPass: 'd4' }) }); }
        catch (e) { threw = /AES/.test(e.message); }
        ok(threw, 'v3 authPriv DES：本环境不支持时给出改用 AES 的明确提示');
      }

      // RFC 3411/3414 报文形态回归（真实 net-snmp 设备互通实测发现的三处结构性偏差）：
      // 1) msgGlobalData 必须是 SEQUENCE（HeaderData 包裹 msgID/maxSize/flags/secModel）
      const bd = V3.buildV3Message({ pduTag: 0xa0, oids: ['1.3.6.1.6.3.15.1.1.4.0'], engineID: Buffer.alloc(0), boots: 0, time: 0, user: { user: '', level: 'noAuth' }, reportable: true, msgID: 0x44ff2def, rid: 1 });
      ok(bd.msg[0] === 0x30 && bd.msg[2] === 0x02 && bd.msg[4] === 0x03 && bd.msg[5] === 0x30, 'v3 发现包：HeaderData 为内层 SEQUENCE（msgGlobalData）');
      // 2) berInt 正数高位为 1 时补前导 0：65507 → 02 03 00 ff e3（此前编码为 -29 被设备静默丢弃）
      ok(bd.msg.subarray(0, 0x22).toString('hex').includes('020300ffe3'), 'v3 发现包：msgMaxSize=65507 按最小补码正整数编码（02 03 00 ff e3）');
      // 3) USM 安全参数为 OCTET STRING{ SEQUENCE{...} }（内层 SEQUENCE）
      const usmOff = bd.msg.toString('hex').indexOf('041c301a');
      ok(usmOff > 0, 'v3 发现包：USM 为 OCTET STRING{ SEQUENCE{...} }（RFC 3414）');
      // 4) OID 容错：前导点/末尾点/空白不产生 NaN 坏包（实测用户配置 .1.3.6.1... 形态 CPU OID 静默失败）
      eq(V3.berOid('.1.3.6.1.2.1.1.5.0').toString('hex'), V3.berOid('1.3.6.1.2.1.1.5.0').toString('hex'), 'v3 berOid：前导点 OID 与标准形态编码一致');
      // 解析真实 net-snmp 5.9 的 Report 报文（本实验室 10.200.0.12 实抓）：引擎发现回包可解
      const REAL_REPORT = Buffer.from('307202010330110204189cee8e020300ffe304010002010304223020041180001f8880664b722e0145a06a0000000002010102020f4f040004000400303604118000 1f8880664b722e0145a06a000000000400a81f0204189cee8e0201000201003011300f060a2b060106030f01010400410108'.replace(/\s+/g, ''), 'hex');
      const pr = V3.parseV3Message(REAL_REPORT, { user: null });
      ok(pr.ok && pr.pduTag === 0xa8 && pr.engineID === '80001f8880664b722e0145a06a00000000' && pr.boots === 1 && pr.time === 3919, 'v3 解析：真实 net-snmp Report（引擎发现回包）');
      ok(pr.report && String(pr.report.oid) === '1.3.6.1.6.3.15.1.1.4.0', 'v3 解析：真实 Report 携带 usmStatsUnknownEngineIDs');
      // R8-SNMP 真机核对：usmStats OID 映射（.3.0 未知用户 / .5.0 认证失败 / .6.0 解密失败）
      eq(V3.reportReason({ oid: '1.3.6.1.6.3.15.1.1.3.0' }), '用户名不存在（设备未配置该 v3 用户）', 'v3 reportReason：.3.0 = unknownUserNames');
      eq(V3.reportReason({ oid: '1.3.6.1.6.3.15.1.1.5.0' }), '认证失败（认证密码或算法不匹配）', 'v3 reportReason：.5.0 = wrongDigests');
      eq(V3.reportReason({ oid: '1.3.6.1.6.3.15.1.1.6.0' }), '解密失败（隐私密码或加密算法不匹配）', 'v3 reportReason：.6.0 = decryptionErrors');

      // mock v3 代理（引擎发现 + 验签解密 + 加密认证响应）全链路：monitor.js snmpGet/snmpWalk
      const USER = { user: 'ops', authProto: 'sha', authPass: 'AuthKey123', privProto: 'aes', privPass: 'PrivKey456' };
      const ENG = Buffer.from('80001f8804e8c1d3b8a1b2c3', 'hex');
      const BOOTS = 3, TIME = 55555;
      const TABLE = { '1.3.6.1.2.1.1.1.0': 'MockAgent v3', '1.3.6.1.2.1.1.3.0': '12345' };
      const mockSock = dgram.createSocket('udp4');
      mockSock.on('message', (buf, rinfo) => {
        try {
          // 先按已知用户验签解密（authPriv 请求），失败再按发现包（noAuth）解析
          let parsed = V3.parseV3Message(buf, { user: V3.normalizeV3User(USER) });
          if (!parsed.ok) parsed = V3.parseV3Message(buf, { user: null });
          if (!parsed.ok) return;
          if (!parsed.engineID.length || parsed.userName === '') {
            // 引擎发现：回 Report（noAuthNoPriv，携带权威引擎三元组）
            const usm = V3.berTlv(0x30, Buffer.concat([V3.berOct(ENG), V3.berInt(BOOTS), V3.berInt(TIME), V3.berOct(Buffer.alloc(0)), V3.berOct(Buffer.alloc(12)), V3.berOct(Buffer.alloc(0))]));
            const reportVbs = V3.berTlv(0x30, V3.berTlv(0x30, Buffer.concat([V3.berOid(V3.OID_USM_UNKNOWN_ENGINE_IDS), V3.berInt(1)])));
            const scoped = V3.berTlv(0x30, Buffer.concat([V3.berOct(ENG), V3.berOct(Buffer.alloc(0)),
              V3.berTlv(0xa8, Buffer.concat([V3.berInt(1), V3.berInt(0), V3.berInt(0), reportVbs]))]));
            const msg = V3.berTlv(0x30, Buffer.concat([V3.berInt(3), V3.berInt(1), V3.berInt(65507), V3.berOct(Buffer.from([0x04])), V3.berInt(3), usm, scoped]));
            mockSock.send(msg, rinfo.port, rinfo.address);
            return;
          }
          const req = V3.parseV3Message(buf, { user: V3.normalizeV3User(USER) });
          if (!req.ok || !req.authenticated) return;
          const oid = req.varbinds.length ? req.varbinds[0].oid : '';
          let respOid, respVal;
          if (req.pduTag === 0xa0) { respOid = oid; respVal = TABLE[oid] || ''; }
          else { const keys = Object.keys(TABLE).sort(); const nx = keys.find(o => o > (oid || '')); respOid = nx || '1.3.6.1.2.1.2.0'; respVal = TABLE[nx] || 'next'; } // 兜底 OID 须离开所测子树，walk 才能终止
          const user = V3.normalizeV3User(USER);
          // 隐私密钥由「隐私口令」派生（RFC 3414 §2.6，与真实 net-snmp 一致；认证/隐私口令不同）
          const authKul = V3.passwordToKey(user.authPass, ENG, user.authProto);
          const privKul = V3.passwordToKey(user.privPass, ENG, user.authProto);
          const vbs = V3.berTlv(0x30, V3.berTlv(0x30, Buffer.concat([V3.berOid(respOid), Buffer.from([0x04, Buffer.byteLength(respVal)]), Buffer.from(respVal)])));
          const pdu = V3.berTlv(0xa2, Buffer.concat([V3.berInt(req.rid), V3.berInt(0), V3.berInt(0), vbs]));
          const scopedInner = V3.berTlv(0x30, Buffer.concat([V3.berOct(ENG), V3.berOct(Buffer.alloc(0)), pdu])); // 完整 scoped TLV（与客户端 build 口径一致）
          const salt = Buffer.alloc(8); salt.writeUInt32BE(BOOTS, 0); salt.writeUInt32BE(42, 4);
          const iv16 = Buffer.alloc(16); iv16.writeUInt32BE(BOOTS, 0); iv16.writeUInt32BE(TIME, 4); salt.copy(iv16, 8);
          const enc = V3.encryptAES(privKul.subarray(0, 16), iv16, scopedInner);
          const usmBody = Buffer.concat([V3.berOct(ENG), V3.berInt(BOOTS), V3.berInt(TIME), V3.berOct(user.user), V3.berOct(Buffer.alloc(12)), V3.berOct(salt)]);
          let msg = V3.berTlv(0x30, Buffer.concat([V3.berInt(3), V3.berInt(req.rid), V3.berInt(65507), V3.berOct(Buffer.from([0x03])), V3.berInt(3), V3.berOct(usmBody), V3.berOct(enc)]));
          const root = V3.tlvWalk(msg, 0); let cur = 0; const fields = [];
          while (cur < root.body.length) { const t = V3.tlvWalk(root.body, cur); fields.push(t); cur = t.next; }
          const usmT = fields[5]; const uf = []; let c = 0;
          while (c < usmT.body.length) { const t = V3.tlvWalk(usmT.body, c); uf.push(t); c = t.next; }
          const off = root.start + root.hs + usmT.start + usmT.hs + uf[4].start + uf[4].hs;
          const masked = Buffer.from(msg); masked.fill(0, off, off + 12);
          V3.authDigest(masked, authKul, user.authProto).copy(msg, off);
          mockSock.send(msg, rinfo.port, rinfo.address);
        } catch (e) { /* mock 内部异常忽略 */ }
      });
      await new Promise((res) => mockSock.bind(0, '127.0.0.1', res));
      const mockPort = mockSock.address().port;
      const { snmpGet, snmpWalk, snmpV3Reset } = /** @type {any} */ (require('../../js/monitor.js'));
      snmpV3Reset();
      const g3 = await snmpGet('127.0.0.1', USER, ['1.3.6.1.2.1.1.1.0'], 2000, mockPort);
      ok(g3.ok && g3.varbinds[0] && g3.varbinds[0].value === 'MockAgent v3', 'v3 全链路：引擎发现 + authPriv GET（' + (g3.error || JSON.stringify(g3.varbinds)) + '）');
      const w3 = await snmpWalk('1.3.6.1.2.1.1', '127.0.0.1', USER, 2000, mockPort);
      ok(w3.ok && w3.varbinds.length === 2, 'v3 全链路：GETNEXT Walk 遍历 2 条');
      const bad3 = await snmpGet('127.0.0.1', Object.assign({}, USER, { authPass: 'WRONG' }), ['1.3.6.1.2.1.1.1.0'], 2000, mockPort);
      ok(bad3.ok === false && (bad3.error || '').length > 0, 'v3 全链路：错误认证口令明确报错（' + (bad3.error || '').slice(0, 20) + '）');
      const noUser3 = await snmpGet('127.0.0.1', { user: '' }, ['1.3.6.1.2.1.1.1.0'], 500, mockPort);
      ok(noUser3.ok === false && /无效/.test(noUser3.error), 'v3 全链路：空用户配置拒绝');
      mockSock.close();

      // v3 Trap 接收：TrapServer 配置 v3 用户 → 验签解密入库；错误口令/未知用户丢弃
      const trapBase3 = path.join(tmpSvc, 'trapv3');
      const v3u = V3.normalizeV3User({ user: 'trapops', authProto: 'sha', authPass: 'TrapAuth1', privProto: 'aes', privPass: 'TrapPriv1' });
      const tsrv3 = new TrapServer({ baseDir: trapBase3, v3Users: [{ user: 'trapops', authProto: 'sha', authPass: 'TrapAuth1', privProto: 'aes', privPass: 'TrapPriv1' }] });
      const tstart3 = await tsrv3.start(0);
      ok(tstart3.ok, 'v3 Trap：服务器启动');
      const v3Events = [];
      tsrv3.on('trap', (t) => v3Events.push(t));
      const buildV3TrapPkt = (userCfg, oidTrap, ifIdx) => {
        const eng = Buffer.from('80001f8804aaa1b2c3d4e5f6', 'hex');
        const u = V3.normalizeV3User(userCfg);
        // 认证密钥用认证口令、隐私密钥用隐私口令派生（RFC 3414，与真实设备口径一致）
        const authKul = V3.passwordToKey(u.authPass, eng, u.authProto);
        const privKul = V3.passwordToKey(u.privPass, eng, u.authProto);
        const vbs = V3.berTlv(0x30, Buffer.concat([
          V3.berTlv(0x30, Buffer.concat([V3.berOid('1.3.6.1.2.1.1.3.0'), V3.berTlv(0x43, Buffer.from([0x01, 0xe2, 0x40]))])),   // sysUpTime 123456
          V3.berTlv(0x30, Buffer.concat([V3.berOid('1.3.6.1.6.3.1.1.4.1.0'), V3.berOid(oidTrap)])),
          V3.berTlv(0x30, Buffer.concat([V3.berOid('1.3.6.1.2.1.2.2.1.1.' + ifIdx), V3.berInt(ifIdx)]))
        ]));
        const pdu = V3.berTlv(0xa7, Buffer.concat([V3.berInt(9), V3.berInt(0), V3.berInt(0), vbs]));
        const scoped = V3.berTlv(0x30, Buffer.concat([V3.berOct(eng), V3.berOct(Buffer.alloc(0)), pdu]));
        const salt = Buffer.alloc(8); salt.writeUInt32BE(7, 4);
        const iv16 = Buffer.alloc(16); iv16.writeUInt32BE(1, 0); iv16.writeUInt32BE(2000, 4); salt.copy(iv16, 8);
        const enc = V3.encryptAES(privKul.subarray(0, 16), iv16, scoped);
        const usmBody = Buffer.concat([V3.berOct(eng), V3.berInt(1), V3.berInt(2000), V3.berOct(u.user), V3.berOct(Buffer.alloc(12)), V3.berOct(salt)]);
        let msg = V3.berTlv(0x30, Buffer.concat([V3.berInt(3), V3.berInt(77), V3.berInt(65507), V3.berOct(Buffer.from([0x03])), V3.berInt(3), V3.berOct(usmBody), V3.berOct(enc)]));
        const root = V3.tlvWalk(msg, 0); let cur = 0; const flds = [];
        while (cur < root.body.length) { const t = V3.tlvWalk(root.body, cur); flds.push(t); cur = t.next; }
        const usmT = flds[5]; const uf = []; let c = 0;
        while (c < usmT.body.length) { const t = V3.tlvWalk(usmT.body, c); uf.push(t); c = t.next; }
        const off = root.start + root.hs + usmT.start + usmT.hs + uf[4].start + uf[4].hs;
        const masked = Buffer.from(msg); masked.fill(0, off, off + 12);
        V3.authDigest(masked, authKul, u.authProto).copy(msg, off);
        return msg;
      };
      const us3 = dgram.createSocket('udp4');
      const sendV3Trap = (pkt) => new Promise((res) => us3.send(pkt, 0, pkt.length, tsrv3.port, '127.0.0.1', res));
      await sendV3Trap(buildV3TrapPkt(v3u, '1.3.6.1.6.3.1.1.5.3', 2));
      await waitMs(200);
      ok(v3Events.length === 1 && /linkDown/.test(v3Events[0].trap) && v3Events[0].version === 'v3' && v3Events[0].msg.includes('2'), 'v3 Trap：验签解密入库（linkDown + ifIndex）');
      await sendV3Trap(buildV3TrapPkt({ user: 'trapops', authProto: 'sha', authPass: 'WRONG', privProto: 'aes', privPass: 'TrapPriv1' }, '1.3.6.1.6.3.1.1.5.4', 3));
      await sendV3Trap(buildV3TrapPkt({ user: 'nobody', authProto: 'sha', authPass: 'x', privProto: 'aes', privPass: 'y' }, '1.3.6.1.6.3.1.1.5.1', 1));
      await waitMs(200);
      ok(v3Events.length === 1 && tsrv3.status().v3AuthFail >= 1 && tsrv3.status().v3Unknown >= 1, 'v3 Trap：错误口令/未知用户丢弃并计数');
      // 含字母 s 的未知用户名：旧分类正则 [^s）] 匹配不到，误计入 v3AuthFail 而非 v3Unknown
      const stBefore = tsrv3.status();
      await sendV3Trap(buildV3TrapPkt({ user: 'snmpadmin', authProto: 'sha', authPass: 'x', privProto: 'aes', privPass: 'y' }, '1.3.6.1.6.3.1.1.5.1', 1));
      await waitMs(200);
      const stAfter = tsrv3.status();
      ok(v3Events.length === 1 && stAfter.v3Unknown === stBefore.v3Unknown + 1 && stAfter.v3AuthFail === stBefore.v3AuthFail, 'v3 Trap：含 s 的未知用户名归入 v3Unknown（分类正则回归）');
      us3.close();
      await tsrv3.stop();
      // ---- R8-SNMP 真机（net-snmp）回归：Report 绑定按 header msgID（USM 失败时 PDU rid 恒 0） ----
      {
        // 纯函数：引擎时间估计随墙钟推进（RFC 3414 §2.2.3）
        const stX = V3.v3EngineSet ? { engineID: 'aa', boots: 2, time: 100, at: Date.now() - 2500 } : null;
        eq(V3.v3EngineTime(stX).time, 102, 'v3 引擎时间：随流逝秒数推进（at=2.5s 前 → time+2）');
        const stY = { engineID: 'bb', boots: 1, time: 50 };
        V3.v3EngineSet('1.2.3.4', 161, 'u', stY); // at 自动补 now
        ok(V3.v3EngineGet('1.2.3.4', 161, 'u').at != null && V3.v3EngineTime(stY).time >= 50, 'v3 引擎缓存：v3EngineSet 自动补墙钟锚点 at');
        // 全链路 mock：首次 authPriv 请求回 notInTimeWindow Report（PDU rid=0，header msgID 回显，
        // 与真机 net-snmp 同形态），重同步后第二次正常应答
        const mkV3Mini = (opts) => {
          const s = dgram.createSocket('udp4');
          const ENGm = Buffer.from('80001f8804deadbeefcafe', 'hex');
          const Um = V3.normalizeV3User({ user: 'ops', authProto: 'sha', authPass: 'AuthKey123', privProto: 'aes', privPass: 'PrivKey456' });
          const authKul = V3.passwordToKey(Um.authPass, ENGm, 'sha');
          const privKul = V3.passwordToKey(Um.privPass, ENGm, 'sha');
          let phase = 0;
          const wrap = (inner, flagsByte, msgID, ridEcho, authKey, privKey) => {
            const usmBody = Buffer.concat([V3.berOct(ENGm), V3.berInt(3), V3.berInt(888), V3.berOct(Um.user), V3.berOct(Buffer.alloc(12)), flagsByte & 0x02 ? V3.berOct(inner.slice(-8)) : V3.berOct(Buffer.alloc(0))]);
            let msg = V3.berTlv(0x30, Buffer.concat([V3.berInt(3), V3.berInt(msgID), V3.berInt(65507), V3.berOct(Buffer.from([flagsByte])), V3.berInt(3), V3.berOct(usmBody), flagsByte & 0x02 ? V3.berOct(inner) : inner]));
            const root = V3.tlvWalk(msg, 0); let cur = 0; const flds = [];
            while (cur < root.body.length) { const t = V3.tlvWalk(root.body, cur); flds.push(t); cur = t.next; }
            const usmT = flds[5]; const uf = []; let c = 0;
            while (c < usmT.body.length) { const t = V3.tlvWalk(usmT.body, c); uf.push(t); c = t.next; }
            const off = root.start + root.hs + usmT.start + usmT.hs + uf[4].start + uf[4].hs;
            const masked = Buffer.from(msg); masked.fill(0, off, off + 12);
            V3.authDigest(masked, authKey || authKul, 'sha').copy(msg, off);
            return msg;
          };
          s.on('message', (buf, rinfo) => {
            try {
              let p = V3.parseV3Message(buf, { user: Um });
              if (!p.ok) p = V3.parseV3Message(buf, { user: null });
              if (!p.ok) return;
              if (!p.engineID.length) { // 发现
                const rvbs = V3.berTlv(0x30, V3.berTlv(0x30, Buffer.concat([V3.berOid(V3.OID_USM_UNKNOWN_ENGINE_IDS), V3.berInt(1)])));
                const pdu = V3.berTlv(0xa8, Buffer.concat([V3.berInt(0), V3.berInt(0), V3.berInt(0), rvbs])); // net-snmp 发现 Report 亦常见 rid=0
                const scoped = V3.berTlv(0x30, Buffer.concat([V3.berOct(ENGm), V3.berOct(Buffer.alloc(0)), pdu]));
                s.send(wrap(scoped, 0x04, p.msgID, 0), rinfo.port, rinfo.address);
                return;
              }
              if (phase === 0) { // 首请求：notInTimeWindow Report，PDU rid=0（真机形态），msgID 正确回显
                phase = 1;
                const rvbs = V3.berTlv(0x30, V3.berTlv(0x30, Buffer.concat([V3.berOid(V3.OID_USM_NOT_IN_TIME_WINDOWS), V3.berInt(1)])));
                const pdu = V3.berTlv(0xa8, Buffer.concat([V3.berInt(0), V3.berInt(0), V3.berInt(0), rvbs]));
                const scoped = V3.berTlv(0x30, Buffer.concat([V3.berOct(ENGm), V3.berOct(Buffer.alloc(0)), pdu]));
                s.send(wrap(scoped, 0x04, opts.badMsgID ? p.msgID + 1 : p.msgID, 0), rinfo.port, rinfo.address);
                return;
              }
              // 重同步后的正常 authPriv 应答
              const oid = p.varbinds.length ? p.varbinds[0].oid : '1.3.6.1.2.1.1.1.0';
              const vbs = V3.berTlv(0x30, V3.berTlv(0x30, Buffer.concat([V3.berOid(oid), Buffer.from([0x04, 2]), Buffer.from('ok')])));
              const pdu = V3.berTlv(0xa2, Buffer.concat([V3.berInt(p.rid), V3.berInt(0), V3.berInt(0), vbs]));
              const scoped = V3.berTlv(0x30, Buffer.concat([V3.berOct(ENGm), V3.berOct(Buffer.alloc(0)), pdu]));
              const salt = Buffer.alloc(8); salt.writeUInt32BE(9, 4);
              const iv16 = Buffer.alloc(16); iv16.writeUInt32BE(3, 0); iv16.writeUInt32BE(888, 4); salt.copy(iv16, 8);
              const enc = V3.encryptAES(privKul.subarray(0, 16), iv16, scoped);
              const payload = Buffer.concat([enc, salt]); // inner = 密文+盐（wrap 取末 8 字节为 salt）
              s.send(wrap(payload, 0x03, p.msgID, p.rid), rinfo.port, rinfo.address);
            } catch (e) { /* ignore */ }
          });
          return new Promise((res) => s.bind(0, '127.0.0.1', () => res({ sock: s, port: s.address().port })));
        };
        const m1 = await mkV3Mini({});
        const { snmpGet: sg2, snmpV3Reset: rst2 } = /** @type {any} */ (require('../../js/monitor.js'));
        rst2();
        const r1 = await sg2('127.0.0.1', { user: 'ops', authProto: 'sha', authPass: 'AuthKey123', privProto: 'aes', privPass: 'PrivKey456' }, ['1.3.6.1.2.1.1.1.0'], 2000, m1.port);
        ok(r1.ok && r1.varbinds[0] && r1.varbinds[0].value === 'ok', 'v3 Report(PDU rid=0) 按 header msgID 绑定：notInTimeWindow 重同步后取数成功（' + (r1.error || JSON.stringify(r1.varbinds)) + '）');
        m1.sock.close();
        const m2 = await mkV3Mini({ badMsgID: true });
        rst2();
        const r2 = await sg2('127.0.0.1', { user: 'ops', authProto: 'sha', authPass: 'AuthKey123', privProto: 'aes', privPass: 'PrivKey456' }, ['1.3.6.1.2.1.1.1.0'], 2000, m2.port);
        ok(!r2.ok && /不匹配/.test(r2.error || ''), 'v3 Report header msgID 不匹配：伪造 Report 被拒（' + r2.error + '）');
        m2.sock.close();
      }
      // R8-SNMP：Trap 侧 priv 级别强制——authPriv 用户收到「已认证但明文」降级包必须拒收
      {
        const tsrv4 = new TrapServer({ baseDir: path.join(tmpSvc, 'trapv4'), v3Users: [{ user: 'trapops', authProto: 'sha', authPass: 'TrapAuth1', privProto: 'aes', privPass: 'TrapPriv1' }] });
        await tsrv4.start(0);
        const ev4 = [];
        tsrv4.on('trap', (t) => ev4.push(t));
        const eng = Buffer.from('80001f8804aaa1b2c3d4e5f6', 'hex');
        const u4 = V3.normalizeV3User({ user: 'trapops', authProto: 'sha', authPass: 'TrapAuth1', privProto: 'aes', privPass: 'TrapPriv1' });
        const authKul4 = V3.passwordToKey(u4.authPass, eng, 'sha');
        const vbs4 = V3.berTlv(0x30, Buffer.concat([
          V3.berTlv(0x30, Buffer.concat([V3.berOid('1.3.6.1.2.1.1.3.0'), V3.berTlv(0x43, Buffer.from([0x01, 0xe2, 0x40]))])),
          V3.berTlv(0x30, Buffer.concat([V3.berOid('1.3.6.1.6.3.1.1.4.1.0'), V3.berOid('1.3.6.1.6.3.1.1.5.3')]))
        ]));
        const pdu4 = V3.berTlv(0xa7, Buffer.concat([V3.berInt(9), V3.berInt(0), V3.berInt(0), vbs4]));
        const scoped4 = V3.berTlv(0x30, Buffer.concat([V3.berOct(eng), V3.berOct(Buffer.alloc(0)), pdu4]));
        // flags=0x05（auth 无 priv）+ 合法 HMAC + 明文 scopedPDU：合法签名但降级明文
        const usm4 = Buffer.concat([V3.berOct(eng), V3.berInt(1), V3.berInt(2000), V3.berOct(u4.user), V3.berOct(Buffer.alloc(12)), V3.berOct(Buffer.alloc(0))]);
        let msg4 = V3.berTlv(0x30, Buffer.concat([V3.berInt(3), V3.berInt(31), V3.berInt(65507), V3.berOct(Buffer.from([0x05])), V3.berInt(3), V3.berOct(usm4), scoped4]));
        const root4 = V3.tlvWalk(msg4, 0); let cur4 = 0; const flds4 = [];
        while (cur4 < root4.body.length) { const t = V3.tlvWalk(root4.body, cur4); flds4.push(t); cur4 = t.next; }
        const usmT4 = flds4[5]; const uf4 = []; let c4 = 0;
        while (c4 < usmT4.body.length) { const t = V3.tlvWalk(usmT4.body, c4); uf4.push(t); c4 = t.next; }
        const off4 = root4.start + root4.hs + usmT4.start + usmT4.hs + uf4[4].start + uf4[4].hs;
        const masked4 = Buffer.from(msg4); masked4.fill(0, off4, off4 + 12);
        V3.authDigest(masked4, authKul4, 'sha').copy(msg4, off4);
        const s4 = dgram.createSocket('udp4');
        await new Promise((res) => s4.send(msg4, tsrv4.port, '127.0.0.1', res));
        await waitMs(200);
        ok(ev4.length === 0 && tsrv4.status().v3AuthFail >= 1, 'v3 Trap：authPriv 用户收到明文降级包拒收（v3AuthFail 计数）');
        s4.close();
        await tsrv4.stop();
        // R8-SNMP 真机回归：noAuth 用户 + noAuthNoPriv 明文 trap 不被 authPriv 用户抢先错配吞掉
        {
          const tsrv5 = new TrapServer({ baseDir: path.join(tmpSvc, 'trapv5'), v3Users: [
            { user: 'trapops', authProto: 'sha', authPass: 'TrapAuth1', privProto: 'aes', privPass: 'TrapPriv1' },
            { user: 'plainops', authProto: '', authPass: '', privProto: '', privPass: '' }
          ] });
          await tsrv5.start(0);
          const ev5 = [];
          tsrv5.on('trap', (t) => ev5.push(t));
          const eng5 = Buffer.from('80001f8804aaa1b2c3d4e5f6', 'hex');
          const vbs5 = V3.berTlv(0x30, V3.berTlv(0x30, Buffer.concat([V3.berOid('1.3.6.1.6.3.1.1.4.1.0'), V3.berOid('1.3.6.1.6.3.1.1.5.3')])));
          const pdu5 = V3.berTlv(0xa7, Buffer.concat([V3.berInt(9), V3.berInt(0), V3.berInt(0), vbs5]));
          const scoped5 = V3.berTlv(0x30, Buffer.concat([V3.berOct(eng5), V3.berOct(Buffer.alloc(0)), pdu5]));
          const usm5 = Buffer.concat([V3.berOct(eng5), V3.berInt(1), V3.berInt(2000), V3.berOct('plainops'), V3.berOct(Buffer.alloc(0)), V3.berOct(Buffer.alloc(0))]);
          const msg5 = V3.berTlv(0x30, Buffer.concat([V3.berInt(3), V3.berInt(41), V3.berInt(65507), V3.berOct(Buffer.from([0x00])), V3.berInt(3), V3.berOct(usm5), scoped5]));
          const s5 = dgram.createSocket('udp4');
          await new Promise((res) => s5.send(msg5, tsrv5.port, '127.0.0.1', res));
          await waitMs(200);
          ok(ev5.length === 1 && ev5[0].version === 'v3' && /linkDown/.test(ev5[0].trap), 'v3 Trap：noAuth 用户的明文 trap 正常入库（不被 authPriv 用户错配吞掉）');
          s5.close();
          await tsrv5.stop();
        }
      }
      // net-services trap v3 配置归一化
      const ncT = normalizeConfig({ trap: { enabled: true, port: 99999, v3: { user: 'v3u', authProto: 'xx', authPass: 'a', privProto: 'yy', privPass: 'p' } } });
      ok(ncT.trap.enabled === true && ncT.trap.port === 162 && ncT.trap.v3.user === 'v3u' && ncT.trap.v3.authProto === 'sha' && ncT.trap.v3.privProto === 'aes', '配置归一化：trap v3 协议钳制');
    }

    /* ---------- 管理器 NetServices ---------- */
    console.log('== 网络服务：管理器（配置应用/文件编目/导入备份） ==');
    const tmpBk = fs.mkdtempSync(path.join(require('os').tmpdir(), 'nettopo-nsvbk-'));
    const cbk = new ConfigBackupStore(tmpBk);
    const mgrBase = path.join(tmpSvc, 'mgr');
    const mgr = new NetServices({ baseDir: mgrBase, configBackup: cbk });
    // 探测空闲端口（先 bind 0 再释放）并重试：直接随机挑高位端口偶发与本机既有服务撞车；
    // syslog 的「UDP+TCP 同端口」还需该端口号在 TCP 侧也空闲（跨协议端口互不冲突但各自占用）
    const freeUdpPort = () => new Promise((res) => { const s = dgram.createSocket('udp4'); s.bind(0, () => { const p = s.address().port; s.close(() => res(p)); }); });
    const freeTcpPort = () => new Promise((res) => { const s = net.createServer(); s.listen(0, () => { const p = s.address().port; s.close(() => res(p)); }); });
    const freeSyslogPort = async () => {
      for (let i = 0; i < 10; i++) {
        const p = await freeUdpPort();
        const tcpFree = await new Promise((res) => {
          const s = net.createServer();
          s.once('error', () => res(false));
          s.listen(p, '0.0.0.0', () => s.close(() => res(true)));
        });
        if (tcpFree) return p;
      }
      return await freeUdpPort();
    };
    let tPort = 0, fPort = 0, sPort = 0, trPort = 0, st1 = null;
    // 端口绑定可能被系统/其它进程瞬时拒绝（Windows 实测：syslog 的 TCP 监听偶发
    // `listen EACCES 0.0.0.0:<port>`——UDP 与 TCP 的「排除端口区间」在 Windows 上是分开维护的，
    // 探测通过后到真正绑定之间仍可能被占用）。换端口重试即可，重试次数给足以免误报红。
    for (let i = 0; i < 24; i++) {
      tPort = await freeUdpPort(); fPort = await freeTcpPort(); sPort = await freeSyslogPort(); trPort = await freeUdpPort();
      st1 = await mgr.applyConfig({
        tftp: { enabled: true, port: tPort },
        ftp: { enabled: true, port: fPort, username: 'op', password: 'secret' },
        syslog: { enabled: true, port: sPort, tcp: true },
        trap: { enabled: true, port: trPort }
      });
      if (st1.tftp.running && st1.ftp.running && st1.syslog.running && st1.trap.running) break;
    }
    if (!(st1.tftp.running && st1.ftp.running && st1.syslog.running && st1.trap.running)) console.log('    [dbg] manager status:', JSON.stringify(st1));
    ok(st1.tftp.running && st1.tftp.port === tPort, '管理器：TFTP 按配置端口启动');
    ok(st1.ftp.running && st1.ftp.port === fPort, '管理器：FTP 按配置端口启动');
    ok(st1.syslog.running && st1.syslog.tcp === true, '管理器：Syslog（UDP+TCP）启动');
    ok(st1.trap.running && st1.trap.port === trPort, '管理器：Trap 按配置端口启动');
    const mgrFiles = [];
    mgr.on('file', (f) => mgrFiles.push(f));
    // Trap 经管理器端口上报
    {
      const berLen = (n) => n < 128 ? Buffer.from([n]) : Buffer.from([0x81, n]);
      const tlv = (tag, body) => Buffer.concat([Buffer.from([tag]), berLen(body.length), body]);
      const int = (n) => { const b = []; let v = n; do { b.unshift(v & 0xff); v = v >>> 8; } while (v); return tlv(0x02, Buffer.from(b)); };
      const oct = (s) => tlv(0x04, Buffer.from(s, 'utf8'));
      const oidOf = (s) => { const p = s.split('.').map(Number); const body = [p[0] * 40 + p[1]]; for (let i = 2; i < p.length; i++) { let v = p[i]; const t = [v & 0x7f]; v >>>= 7; while (v) { t.unshift((v & 0x7f) | 0x80); v >>>= 7; } body.push(...t); } return tlv(0x06, Buffer.from(body)); };
      const vbPair = (o) => tlv(0x30, Buffer.concat([oidOf(o), Buffer.from([0x05, 0x00])]));
      // snmpTrapOID.0（值类型必须为 OID）→ 标准 Trap .5 = authenticationFailure
      const vbsOk = tlv(0x30, Buffer.concat([
        tlv(0x30, Buffer.concat([oidOf('1.3.6.1.6.3.1.1.4.1.0'), oidOf('1.3.6.1.6.3.1.1.5.5')]))
      ]));
      const pktM = tlv(0x30, Buffer.concat([int(1), oct('public'), tlv(0xa7, Buffer.concat([int(9), int(0), int(0), vbsOk]))]));
      const mgrTrap = new Promise((res) => { mgr.once('trap', (t) => res(t)); setTimeout(() => res(null), 1500); });
      const usM = dgram.createSocket('udp4');
      usM.send(pktM, 0, pktM.length, trPort, '127.0.0.1', () => {});
      const gotT = await mgrTrap;
      usM.close();
      ok(!!gotT && /authenticationFailure/.test(gotT.trap), '管理器：Trap 事件转发（authFailure）');
      const mtt = mgr.trapTail(0);
      ok(mtt.msgs.length >= 1 && mtt.msgs.some(m => /authenticationFailure/.test(m.trap)), '管理器：trapTail 拉取');
    }
    // TFTP 走管理器端口上传
    ok(await tftpPut('mgr-tftp.cfg', cfgText, [['blksize', 1024]], tPort) === null, '管理器：TFTP 上传（经管理器实例）');
    // FTP 走管理器端口上传（用配置的账号）
    {
      const c = await FtpCli.connect(fPort);
      await c.cmd('USER op');
      ok((await c.cmd('PASS secret')).startsWith('230'), '管理器：FTP 配置账号登录');
      const r = await c.stor('mgr-ftp.cfg', Buffer.from(cfgText));
      ok(r.r226.startsWith('226'), '管理器：FTP 上传');
      await c.cmd('QUIT');
    }
    await sendUdp('<134>Oct 12 22:14:15 r1 mgr: syslog via manager', sPort);
    await waitMs(150);
    const lf = mgr.listFiles();
    const tItem = (lf.items || []).find(i => i.svc === 'tftp' && i.name === 'mgr-tftp.cfg');
    const fItem = (lf.items || []).find(i => i.svc === 'ftp' && i.name === 'mgr-ftp.cfg');
    ok(!!tItem && tItem.ip === '127.0.0.1', '管理器：TFTP 文件编目（含来源 IP）');
    ok(!!fItem, '管理器：FTP 文件编目');
    const rf = mgr.readFile({ svc: 'tftp', ip: '127.0.0.1', name: 'mgr-tftp.cfg' });
    ok(rf.ok && rf.content === cfgText, '管理器：读取收到的文件');
    ok(mgr.readFile({ svc: 'tftp', ip: '../../..', name: 'mgr-tftp.cfg' }).ok === false, '管理器：读取路径穿越拒绝');
    ok(mgr.readFile({ svc: 'tftp', ip: '127.0.0.1', name: '../cfg' }).ok === false, '管理器：读取文件名穿越拒绝');
    const imp = mgr.importBackup({ svc: 'tftp', ip: '127.0.0.1', name: 'mgr-tftp.cfg', device: 'R1', host: '10.1.1.1' });
    ok(imp.ok && /^cfg_\d{8}_\d{6}/.test(imp.name), '管理器：导入配置备份库');
    const bkList = cbk.list('R1', '10.1.1.1');
    ok(bkList.ok && bkList.items.length === 1, '导入后备份库列表可见');
    ok(cbk.read('R1', '10.1.1.1', bkList.items[0].name).content === cfgText, '导入备份内容一致');
    const impF = mgr.importBackup({ svc: 'ftp', ip: '', name: 'mgr-ftp.cfg', device: 'SW1', host: '10.2.2.2' });
    ok(impF.ok, '管理器：FTP 文件导入备份库');
    ok(mgr.syslogTail(0).msgs.length >= 1, '管理器：syslogTail 转发');
    ok(mgrFiles.length >= 2 && mgrFiles.some(f => f.svc === 'tftp') && mgrFiles.some(f => f.svc === 'ftp'), '管理器：file 事件（两服务）');
    ok(mgr.deleteFile({ svc: 'tftp', ip: '127.0.0.1', name: 'mgr-tftp.cfg' }).ok, '管理器：删除收到的文件');
    ok(!fs.existsSync(path.join(mgrBase, 'tftp', '127.0.0.1', 'mgr-tftp.cfg')), '删除后文件不在盘上');
    // 同配置重复应用：不重启（端口不变、保持运行）
    const st2 = await mgr.applyConfig(mgr.getConfig());
    ok(st2.tftp.running && st2.tftp.port === tPort && !st2.tftp.error, '管理器：同配置重复应用不重启');
    // FTP 账号热更新（不重启监听）
    await mgr.applyConfig({ tftp: { enabled: true, port: tPort }, ftp: { enabled: true, port: fPort, username: 'newop', password: 'newpass' }, syslog: { enabled: true, port: sPort, tcp: true } });
    {
      const c = await FtpCli.connect(fPort);
      await c.cmd('USER newop');
      ok((await c.cmd('PASS newpass')).startsWith('230'), '管理器：FTP 账号热更新生效（端口未变）');
      await c.cmd('QUIT');
    }
    // 全部停用
    const st3 = await mgr.applyConfig({ tftp: { enabled: false, port: tPort }, ftp: { enabled: false, port: fPort }, syslog: { enabled: false, port: sPort } });
    ok(!st3.tftp.running && !st3.ftp.running && !st3.syslog.running, '管理器：停用后全部停止');
    await mgr.stopAll();
    await tsrv.stop();
    await fsrv.stop();
    try { us.close(); } catch (e) { /* ignore */ }
    rmTmp(tmpBk);
    rmTmp(tmpSvc);
  }

};

if (require.main === module) {
  module.exports()
    .then(() => process.exit(H.finish() ? 1 : 0))
    .catch((err) => { console.error(err); process.exit(1); });
}
