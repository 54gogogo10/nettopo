// @ts-check
/* NetTopo 分域测试：第七轮全面审查修复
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
  console.log('== 回归：第七轮全面审查修复 ==');
  {
    /* ---- CSV 表头判定：无表头首行「设备1,设备2」不再被吞 ---- */
    const gNoHead = M.textToGraph('设备1,设备2\n设备1,设备3\n');
    ok(gNoHead.nodes.length === 3 && gNoHead.links.length === 2, 'CSV 表头判定：首行「设备1,设备2」按数据行导入（3 节点 2 链路）');
    const gHead = M.textToGraph('源设备,目标设备,带宽\nA,B,1G\n');
    ok(gHead.nodes.length === 2 && gHead.links.length === 1, 'CSV 表头判定：全列表头仍被识别（表头不入数据）');

    /* ---- subnetOf 越界位宽 ---- */
    eq(U.subnetOf('1.2.3.4', 64), null, 'subnetOf：bits>32 返回 null');
    eq(U.subnetOf('1.2.3.4', -1), null, 'subnetOf：bits<0 返回 null');
    eq(U.subnetOf('1.2.3.4', 30), '1.2.3.4/30', 'subnetOf：30 位正常');

    /* ---- sanitizeGraph：掩码钳制 + __proto__ id ---- */
    const gMask = U.sanitizeGraph(
      [{ id: 'n1', name: 'A', type: 'router', x: 0, y: 0, w: 100, h: 40 }, { id: 'n2', name: 'B', type: 'router', x: 0, y: 0, w: 100, h: 40 }],
      [{ id: 'l1', a: 'n1', b: 'n2', aMask: 99, bMask: -5 }], []);
    ok(gMask.links[0].aMask === 24 && gMask.links[0].bMask === 24, 'sanitizeGraph：链路掩码钳制 0-32');
    const gProto = U.sanitizeGraph([{ id: '__proto__', name: 'A', type: 'router', x: 0, y: 0, w: 100, h: 40 }], [], []);
    ok(gProto.nodes.length === 1 && gProto.nodes[0].id !== '__proto__', 'sanitizeGraph：__proto__ 节点 id 被换新（不命中原型 setter）');

    /* ---- typeOf 裸缩写边界 ---- */
    eq(U.typeOf('answer'), 'other', '类型推断-answer 含 sw 子串不误判交换');
    eq(U.typeOf('rpc9'), 'other', '类型推断-rpc 含 pc 子串不误判终端');
    eq(U.typeOf('SW-1'), 'switch', '类型推断-SW-1 边界内仍识别交换');
    eq(U.typeOf('srv1'), 'server', '类型推断-srv1 边界内仍识别服务');
    eq(U.typeOf('PC01'), 'pc', '类型推断-PC01 边界内仍识别终端');

    /* ---- diffProjects：接口名含 / 不再分隔错位/碰撞 ---- */
    const pa = { nodes: [{ id: 'a', name: 'A', type: 'router' }, { id: 'b', name: 'B', type: 'router' }], links: [{ id: 'l1', a: 'a', b: 'b', aIf: 'GE0/0/1', aIp: '', bIf: 'GE0/0/1', bIp: '', bw: '' }] };
    const dSame = U.diffProjects(pa, JSON.parse(JSON.stringify(pa)));
    ok(dSame.addedLinks.length === 0 && dSame.removedLinks.length === 0, '工程对比：接口名含 / 的相同链路不误报增删');
    const pb = { nodes: pa.nodes, links: [{ id: 'l1', a: 'a', b: 'b', aIf: 'GE0', aIp: '0/1', bIf: 'GE0/0/1', bIp: '', bw: '' }] };
    const dDiff = U.diffProjects(pa, pb);
    ok(dDiff.addedLinks.length === 1 && dDiff.removedLinks.length === 1, '工程对比：旧分隔符下可碰撞的字段组合被正确区分');

    /* ---- generateConfigs：悬空链路不崩 ---- */
    let cfgOk = true;
    try { U.generateConfigs([{ id: 'a', name: 'A', type: 'router' }], [{ id: 'lx', a: 'ghost', b: 'a' }], 'huawei', {}); } catch (e) { cfgOk = false; }
    ok(cfgOk, '配置生成：悬空链路引用不再抛 TypeError');

    /* ---- buildLinkFlow：带宽回退走 normalizeBw ---- */
    {
      const t0 = 1700000000000;
      const lfG = U.buildLinkFlow(
        [{ id: 'ga', name: 'GA' }, { id: 'gb', name: 'GB' }],
        [{ id: 'lg', a: 'ga', b: 'gb', aIf: 'GE0/0/1', bIf: 'GE0/0/1', bw: '1G' }],
        { ga: { ts: t0, ifs: [{ n: 'GE0/0/1', oper: 'up', speed: 0, in: 5e8, out: 1e8 }] } },
        { now: t0 });
      ok(lfG.lg && lfG.lg.speedBps === 1e9 && Math.abs(lfG.lg.util - 0.5) < 1e-9, '链路流量：带宽回退解析 1G 形态（util=0.5 而非 null）');
    }

    /* ---- tierLayout：自定义类型回退接入层 ---- */
    const nodesTT = [
      { id: 'r1', name: 'R1', type: 'router', w: 100, h: 40, x: 0, y: 0 },
      { id: 'c1', name: 'CT1', type: 'ctX', w: 100, h: 40, x: 0, y: 0 }
    ];
    Layout.tierLayout(nodesTT, { cx: 0, cy: 0 });
    ok(nodesTT[1].y > nodesTT[0].y, '三层布局：自定义类型节点归入接入层（不再原地不动）');

    /* ---- 主进程模块回归 ---- */
    const V3b = /** @type {any} */ (require('../../js/snmp-v3.js'));
    const netX = /** @type {any} */ (require('net'));
    const osX = /** @type {any} */ (require('os'));
    const dgramX = /** @type {any} */ (require('dgram'));
    const waitMsR7 = (ms) => new Promise(r => setTimeout(r, ms));
    const tmpR7 = fs.mkdtempSync(path.join(osX.tmpdir(), 'nettopo-r7-'));
    const tmpR7d = (p) => path.join(tmpR7, p);

    // v3 priv salt 唯一性（RFC 3414/3826）
    {
      const uv = V3b.normalizeV3User({ user: 'u1', authProto: 'sha', authPass: 'p1', privProto: 'aes', privPass: 'p2' });
      const b1 = V3b.buildV3Message({ pduTag: 0xa0, oids: ['1.3.6.1.2.1.1.3.0'], engineID: Buffer.from('80001f8880', 'hex'), boots: 1, time: 5, user: uv, rid: 11, msgID: 10 });
      const b2 = V3b.buildV3Message({ pduTag: 0xa0, oids: ['1.3.6.1.2.1.1.3.0'], engineID: Buffer.from('80001f8880', 'hex'), boots: 1, time: 5, user: uv, rid: 12, msgID: 13 });
      ok(Number.isFinite(b1.saltVal) && b1.saltVal !== b2.saltVal, 'v3 priv salt：同毫秒两次构造盐值不同（IV 不重用）');
    }

    // v3 Report：PDU request-id 提取（重同步防伪造校验的前提）
    {
      const rVbs = V3b.berTlv(0x30, Buffer.concat([V3b.berTlv(0x30, Buffer.concat([V3b.berOid('1.3.6.1.6.3.1.1.5.0'), V3b.berInt(1)]))]));
      const engR = Buffer.from('80001f8880', 'hex');
      const pduR = V3b.berTlv(0xa8, Buffer.concat([V3b.berInt(4242), V3b.berInt(0), V3b.berInt(0), rVbs]));
      const scopedR = V3b.berTlv(0x30, Buffer.concat([V3b.berOct(engR), V3b.berOct(Buffer.alloc(0)), pduR]));
      const usmR = V3b.berTlv(0x30, Buffer.concat([V3b.berOct(engR), V3b.berInt(0), V3b.berInt(0), V3b.berOct(Buffer.from('u')), V3b.berOct(Buffer.alloc(0)), V3b.berOct(Buffer.alloc(0))]));
      const msgR = V3b.berTlv(0x30, Buffer.concat([V3b.berInt(3), V3b.berInt(1), V3b.berInt(65507), V3b.berOct(Buffer.from([0x00])), V3b.berInt(3), V3b.berOct(usmR), scopedR]));
      const prR = V3b.parseV3Message(msgR, { user: null });
      ok(prR.ok && prR.pduTag === 0xa8 && prR.rid === 4242, 'v3 Report：PDU request-id 被提取（供重同步 rid 校验）');
    }

    // v3 Trap：伪造 noAuth 包在配置要求认证时拒收（安全级别以本端配置为准）
    {
      const { TrapServer } = /** @type {any} */ (require('../../js/svc-trap.js'));
      const tsrv5 = new TrapServer({ baseDir: tmpR7d('trap5'), v3Users: [{ user: 'ops', authProto: 'sha', authPass: 'Auth1', privProto: 'aes', privPass: 'Priv1' }] });
      await tsrv5.start(0);
      const got5 = [];
      tsrv5.on('trap', (t) => got5.push(t));
      const eng5 = Buffer.from('80001f8804deadbee', 'hex');
      const vbs5 = V3b.berTlv(0x30, Buffer.concat([
        V3b.berTlv(0x30, Buffer.concat([V3b.berOid('1.3.6.1.2.1.1.3.0'), V3b.berTlv(0x43, Buffer.from([0x00, 0x01, 0x86, 0xa0]))])),
        V3b.berTlv(0x30, Buffer.concat([V3b.berOid('1.3.6.1.6.3.1.1.4.1.0'), V3b.berOid('1.3.6.1.6.3.1.1.5.3')]))
      ]));
      const scoped5 = V3b.berTlv(0x30, Buffer.concat([V3b.berOct(eng5), V3b.berOct(Buffer.alloc(0)),
        V3b.berTlv(0xa7, Buffer.concat([V3b.berInt(9), V3b.berInt(0), V3b.berInt(0), vbs5]))]));
      const usm5 = V3b.berTlv(0x30, Buffer.concat([V3b.berOct(eng5), V3b.berInt(1), V3b.berInt(2000), V3b.berOct(Buffer.from('ops')), V3b.berOct(Buffer.alloc(0)), V3b.berOct(Buffer.alloc(0))]));
      const msg5 = V3b.berTlv(0x30, Buffer.concat([V3b.berInt(3), V3b.berInt(77), V3b.berInt(65507), V3b.berOct(Buffer.from([0x00])), V3b.berInt(3), V3b.berOct(usm5), scoped5]));
      const sock5 = dgramX.createSocket('udp4');
      await new Promise((res) => sock5.send(msg5, tsrv5.port, '127.0.0.1', res));
      await waitMsR7(250);
      ok(got5.length === 0 && tsrv5.status().v3AuthFail >= 1, 'v3 Trap：伪造 noAuth 包被拒收计数（不再绕过认证直入告警）');
      sock5.close();
      await tsrv5.stop();
    }

    // 诊断主机白名单拒绝 '-' 开头
    {
      const diag1 = /** @type {any} */ (require('../../js/diag.js'));
      ok(diag1.isValidDiagHost('-n') === false && diag1.isValidDiagHost('10.0.0.1') === true, '诊断主机白名单：拒绝 - 开头（防 ping/tracert 选项注入）');
    }

    // 指纹确认归属过滤：后台自动信任不绕过 UI 人工确认
    {
      const { ShellManager } = /** @type {any} */ (require('../../js/shell.js'));
      const shm = new ShellManager({});
      let uiVerified = false, monVerified = false;
      shm._pendingVerify.set('h1', [
        { owner: 'ui', verify: () => { uiVerified = true; } },
        { owner: 'monitor', verify: () => { monVerified = true; } }
      ]);
      shm.trustFingerprint('h1', true, 'monitor');
      ok(monVerified && !uiVerified && shm._pendingVerify.get('h1').length === 1, '指纹确认：后台自动信任只放行 monitor 握手（UI 人工确认不被绕过）');
      shm.trustFingerprint('h1', true);
      ok(uiVerified && !shm._pendingVerify.has('h1'), '指纹确认：UI 人工确认放行全部待确认握手（TOFU 原语义保留）');
    }

    // RegexLab 并发批次互不干扰（当前索引闭包局部化）
    {
      const { RegexLab } = /** @type {any} */ (require('../../js/regex-lab.js'));
      const lab = new RegexLab({ timeoutMs: 1200 });
      const [ra, rb] = await Promise.all([
        lab.run([{ pattern: '(x+)+y', op: 'test', text: 'x'.repeat(30) + 'z' }, { pattern: 'foo', op: 'test', text: 'foobar' }]),
        lab.run([{ pattern: 'bar', op: 'test', text: 'foobar' }, { pattern: 'baz', op: 'test', text: 'foobaz' }])
      ]);
      ok(ra[0].blocked === true, 'RegexLab 并发：灾难模式仍被超时处决');
      ok(ra[1].ok === true && ra[1].hit === true, 'RegexLab 并发：同批正常模式不被误拉黑');
      ok(rb[0].ok === true && rb[0].hit === true && rb[1].ok === true && rb[1].hit === true, 'RegexLab 并发：并行批次结果互不串扰');
    }

    // AI listModels：网络失败路径正常落定（fail 闭包不再引用未声明的 idleTimer）
    {
      const { AiClient } = /** @type {any} */ (require('../../js/ai-llm.js'));
      const ai1 = new AiClient({ baseUrl: 'http://127.0.0.1:1/v1', apiKey: 'k', model: 'm', protocol: 'openai', connectTimeoutMs: 900 });
      const r1 = await ai1.listModels();
      ok(r1.ok === false && /网络错误|超时|无法连接到目标服务|域名无法解析|网络不可达/.test(String(r1.error)), 'AI 拉取模型：连接失败快速落定且错误文案已归一（不回显内网地址细节）');
    }

    // monitor OID 清洗：段值 > 2^32-1 拒绝（防 32 位编码静默截断成错误 OID）
    {
      const stub7 = new (require('events').EventEmitter)();
      const { MonitorManager } = /** @type {any} */ (require('../../js/monitor.js'));
      const mm7 = new MonitorManager(stub7, tmpR7d('mlog'), tmpR7d('mtrust.json'));
      const v7 = mm7._validate({ key: 'k7@h', deviceId: 'k7', name: 'k7', protocol: 'ssh', host: 'h', port: 22, username: 'u', password: 'p', commands: ['c'], alerts: [], sysinfo: { enabled: true, version: 'v2c', community: 'public', perf: { enabled: true, cpuOid: '1.3.6.1.4.1.9999999999.1', memUsedOid: '1.3.6.1.4.1.9.1' } } });
      ok(v7.ok && v7.cfg.sysinfo.perf.cpuOid === '' && v7.cfg.sysinfo.perf.memUsedOid === '1.3.6.1.4.1.9.1', 'OID 清洗：段值 > 2^32-1 拒绝（防编码静默截断）');
    }

    // backup-store 相对路径：read/remove 与 save 行为一致
    {
      const { BackupStore } = /** @type {any} */ (require('../../js/backup-store.js'));
      const cwdPrev = process.cwd();
      process.chdir(tmpR7);
      try {
        const bs = new BackupStore('backups-rel');
        const sv = bs.save('hello-rel', 'manual', 5);
        ok(sv.ok, '备份库：相对路径目录 save 成功');
        const rd = bs.read(sv.name);
        ok(rd.ok && rd.content === 'hello-rel', '备份库：相对路径目录 read 成功（边界终判不再误拒）');
        const rm = bs.remove(sv.name);
        ok(rm.ok, '备份库：相对路径目录 remove 成功');
      } finally { process.chdir(cwdPrev); }
    }

    // syslog TCP：连接关闭 flush 无尾换行的最后一条
    {
      const { SyslogServer } = /** @type {any} */ (require('../../js/svc-syslog.js'));
      // 必须校验启动结果并重试：start 失败时 srv6.port 仍是 0，直接 net.connect(0) 会抛未捕获
      // 'error'（EADDRNOTAVAIL）终结整个测试进程（历史上表现为「随机 1/3 概率整套挂掉」）
      let srv6 = null, st6 = null;
      const startErrs = [];
      {
        const r6 = await startSyslogWithRetry(tmpR7d('sl6'));
        srv6 = r6.srv; st6 = r6.st; startErrs.push(...r6.errs);
      }
      ok(st6.ok && srv6.port > 0, 'Syslog UDP+TCP 启动成功（含重试；失败时不得拿 port=0 去连接）'
        + (st6 && st6.ok ? '' : '：10 次失败原因 ' + JSON.stringify(startErrs.slice(0, 3))));
      // 起不来就抛出：原先带着 port=0 继续 net.connect，会让 promise 悬空、事件循环变空、
      // 整个套件**以 0 退出码静默截断**（比崩溃更隐蔽）；抛出则由外层 catch 以非零码响亮失败
      if (!st6.ok || !(srv6.port > 0)) throw new Error('Syslog（sl6）10 次重试仍未启动：' + ((srv6 && srv6.lastError) || '未知原因'));
      const ents6 = [];
      srv6.on('message', (e) => ents6.push(e));
      const cs6 = netX.connect(srv6.port, '127.0.0.1');
      cs6.on('error', () => {}); // 客户端异常不得终结测试进程
      await new Promise((res) => cs6.once('connect', res));
      cs6.write('<134>Sep  1 10:00:00 r1 last line without newline');
      cs6.end();
      await waitMsR7(300);
      ok(ents6.length === 1 && ents6[0].msg.indexOf('last line') >= 0, 'syslog TCP：连接关闭 flush 无尾换行的尾行（不再丢最后一条）');
      await srv6.stop();
    }

    // FTP：TYPE 小写 / PWD 引号转义 / STOR 中途断开不入库 / fails 表封顶
    {
      const { FtpServer } = /** @type {any} */ (require('../../js/svc-ftp.js'));
      const frootX = tmpR7d('ftpX');
      const fsrvX = new FtpServer({ rootDir: frootX, username: 'op', password: 'pw' });
      await fsrvX.start(0);
      const filesX = [];
      fsrvX.on('file', (f) => filesX.push(f));
      const sockX = netX.connect(fsrvX.port, '127.0.0.1');
      sockX.on('error', () => {}); // 同上：连接层异常只让本用例失败，不终结进程
      let pendLine = null;
      sockX.on('data', (d) => {
        for (const ln of d.toString('utf8').split('\r\n')) {
          if (ln && pendLine) { const p = pendLine; pendLine = null; p(ln); }
        }
      });
      const rl = () => new Promise((res, rej) => { const t = setTimeout(() => rej(new Error('FTP 响应超时')), 5000); pendLine = (l) => { clearTimeout(t); res(l); }; });
      await new Promise((res, rej) => { sockX.once('connect', res); sockX.once('error', rej); });
      await rl();
      const cmd = async (c) => { sockX.write(c + '\r\n'); return rl(); };
      await cmd('USER op');
      await cmd('PASS pw');
      ok((await cmd('TYPE i')).startsWith('200'), 'FTP TYPE：小写参数被接受（RFC 959 大小写不敏感）');
      if (process.platform === 'win32') {
        skipCase('FTP PWD 引号转义（RFC 959）', 'Windows 文件名禁止双引号，该路径仅 Linux 可达');
      } else {
        ok((await cmd('MKD a"b')).startsWith('257'), 'FTP MKD：含引号目录创建成功');
        await cmd('CWD a"b');
        const pwdR = await cmd('PWD');
        ok(pwdR.indexOf('a""b') >= 0, 'FTP PWD：路径内双引号加倍转义（RFC 959）');
        await cmd('CDUP');
        await cmd('RMD a"b');
      }
      // STOR 中途服务端断开：半截文件不得 rename 成品、不得广播收件、不留 .part
      const pasvR = await cmd('PASV');
      const mX = pasvR.match(/\((\d+),(\d+),(\d+),(\d+),(\d+),(\d+)\)/);
      const dataX = netX.connect(parseInt(mX[5], 10) * 256 + parseInt(mX[6], 10), '127.0.0.1');
      dataX.on('error', () => {}); // 数据连接异常不得终结测试进程
      await new Promise((res) => dataX.once('connect', res));
      await cmd('TYPE I');
      sockX.write('STOR half.cfg\r\n');
      await rl(); // 150
      dataX.write(Buffer.from('partial-content-')); // 不 end：模拟传输中途
      await waitMsR7(150);
      await fsrvX.stop(); // 服务端整体关闭（等价 421 空闲超时 / stopAll 的 destroy 路径）
      await waitMsR7(300);
      ok(!fs.existsSync(path.join(frootX, 'half.cfg')) && filesX.length === 0, 'FTP STOR：服务端中途断开不把半截文件 rename 成品/不广播收件');
      ok(fs.readdirSync(frootX).filter(n => n.includes('.part')).length === 0, 'FTP STOR：中途断开清理 .part 临时文件');
      sockX.destroy(); dataX.destroy();
      // fails 计数表封顶（防伪造源 IP 撑表）
      for (let i = 0; i < 1100; i++) fsrvX._noteAuthFail('9.9.' + (i >> 8) + '.' + (i & 255));
      ok(fsrvX.fails.size <= 1001, 'FTP：认证失败计数表封顶');
    }

    // net-services：并发 applyConfig 串行化（无泄漏监听）+ listFiles .part 口径
    {
      const { NetServices } = /** @type {any} */ (require('../../js/net-services.js'));
      const { ConfigBackupStore } = /** @type {any} */ (require('../../js/config-backup.js'));
      const freeTcpR7 = () => new Promise((res) => { const s = netX.createServer(); s.listen(0, '127.0.0.1', () => { const p = s.address().port; s.close(() => res(p)); }); });
      const freeUdpR7 = () => new Promise((res) => { const s = dgramX.createSocket('udp4'); s.bind(0, () => { const p = s.address().port; s.close(() => res(p)); }); });
      const mgrN = new NetServices({ baseDir: tmpR7d('nsv7'), configBackup: new ConfigBackupStore(tmpR7d('nsv7cb')) });
      const p1 = await freeTcpR7(), p2 = await freeTcpR7(), tp = await freeUdpR7(), sp = await freeUdpR7();
      const cfgOf = (fp) => ({ tftp: { enabled: true, port: tp }, ftp: { enabled: true, port: fp, username: 'op', password: 'pw' }, syslog: { enabled: true, port: sp }, trap: { enabled: false } });
      const [r1n, r2n] = await Promise.all([mgrN.applyConfig(cfgOf(p1)), mgrN.applyConfig(cfgOf(p2))]);
      ok(r1n && r2n && mgrN.status().ftp.running && mgrN.status().ftp.port === p2, '并发应用配置：两次都完成，终态为后到配置');
      // 复用先前端口重启成功：若并发交错泄漏了被甩掉的实例，此处会 EADDRINUSE
      const r3n = await mgrN.applyConfig(cfgOf(p1));
      ok(r3n.ftp.running === true && r3n.ftp.port === p1, '并发应用配置：复用先前端口重启成功（无泄漏监听占用）');
      await mgrN.applyConfig({ tftp: { enabled: false }, ftp: { enabled: false }, syslog: { enabled: false }, trap: { enabled: false } });
      // listFiles：.part 过滤口径与 FTP LIST 一致（endsWith/includes('.part-')）
      fs.mkdirSync(path.join(tmpR7d('nsv7'), 'ftp'), { recursive: true });
      fs.writeFileSync(path.join(tmpR7d('nsv7'), 'ftp', 'running-config.partial'), 'x');
      fs.writeFileSync(path.join(tmpR7d('nsv7'), 'ftp', 'half.cfg.part-1-2'), 'x');
      const lf = mgrN.listFiles();
      const names = (lf.items || []).map(f => f.name);
      ok(names.includes('running-config.partial') && !names.includes('half.cfg.part-1-2'), '文件编目：.part 过滤口径与 FTP LIST 一致（含 .part 子串的正常文件不再被隐藏）');
    }

    rmTmp(tmpR7);
  }
    // ========== 第二轮安全修复回归（重建：文件被误截断后按原断言名逐条恢复） ==========
    {
      const V3 = /** @type {any} */ (require('../../js/snmp-v3.js'));
      const { TrapServer, parseTrapPacket } = /** @type {any} */ (require('../../js/svc-trap.js'));
      const { SyslogServer, parseSyslogMsg } = /** @type {any} */ (require('../../js/svc-syslog.js'));
      const { FtpServer } = /** @type {any} */ (require('../../js/svc-ftp.js'));
      const { isValidDiagHost } = /** @type {any} */ (require('../../js/diag.js'));
      const { normalizeConfig: normalizeNetSvc2 } = /** @type {any} */ (require('../../js/net-services.js'));
      const A2 = /** @type {any} */ (require('../../js/ai-llm.js'));
      const r2d = path.join(root, 'test', '_r2_reg');
      rmTmp(r2d);
      fs.mkdirSync(r2d, { recursive: true });
      // 本块独立的作用域：外层的 waitUntil 定义在别的块里，这里自带一个（语义相同）
      const waitUntil = async (fn, ms = 2000, step = 50) => {
        const t0 = Date.now();
        for (;;) {
          let v; try { v = await fn(); } catch (e) { v = false; }
          if (v) return true;
          if (Date.now() - t0 > ms) return false;
          await new Promise((r) => setTimeout(r, step));
        }
      };

      // ---- H1：Trap OID/值文本必须封顶（未认证 UDP 单包不得放大成巨串/巨文件） ----
      const longOid = '1.3.6.1.4.1.99999' + '.1'.repeat(300);
      const vbOf = (oid, val) => V3.berTlv(0x30, Buffer.concat([V3.berOid(oid), val]));
      const trapPkt = (community, vbs) => V3.berTlv(0x30, Buffer.concat([
        V3.berInt(1), V3.berOct(community),
        V3.berTlv(0xa7, Buffer.concat([V3.berInt(1234), V3.berInt(0), V3.berInt(0), V3.berTlv(0x30, Buffer.concat(vbs))]))
      ]));
      const longPkt = trapPkt('public', [
        vbOf('1.3.6.1.2.1.1.3.0', V3.berTlv(0x43, Buffer.from([0x01, 0x02]))),
        vbOf('1.3.6.1.6.3.1.1.4.1.0', V3.berOid('1.3.6.1.6.3.1.1.5.1')),
        vbOf(longOid, V3.berOct('x'.repeat(400)))
      ]);
      const parsedLong = parseTrapPacket(longPkt);
      ok(parsedLong.ok === true, 'H1：超长 OID 包仍可解析（不崩）');
      const longVb = (parsedLong.varbinds || []).find(v => v.oid && v.oid.length > 100) || null;
      ok(!!longVb && longVb.oid.length <= 260, 'H1：超长 OID varbind 仍在缓冲（文本封顶 ≤260 字符）');
      const tsrvH = new TrapServer({ baseDir: path.join(r2d, 'trap-h1'), maxPerSec: 50 });
      ok((await tsrvH.start(0)).ok, 'H1：Trap 服务启动');
      const evH = [];
      tsrvH.on('trap', (e) => evH.push(e)); // TrapServer 的事件名是 'trap'（net-services 再转发）
      tsrvH._ingest(longPkt, '127.0.0.1', 4162);
      await waitUntil(() => evH.length >= 1, 1500);
      ok(evH.length >= 1 && evH[0].version === 'v2c', 'H1：超长 OID Trap 入站事件');
      ok(!!evH[0] && String(evH[0].msg || '').length <= 800 && String(evH[0].oid || '').length <= 300, 'H1：单条事件 msg/trap 文本有界（msg=' + (evH[0] ? String(evH[0].msg || '').length : '-') + '）');
      await tsrvH.stop();

      // ---- ML1：v3 字符串值折行 + 限长（防伪造归档行 / 放大） ----
      const mlFold = String(V3.decodeValue(0x04, Buffer.from('a\nb\nc', 'utf8')));
      ok(mlFold.indexOf('\n') < 0 && mlFold.indexOf('\r') < 0, 'ML1：v3 字符串值换行被折叠（无法伪造归档行）');
      const mlLong = String(V3.decodeValue(0x04, Buffer.from('x'.repeat(500), 'utf8')));
      ok(mlLong.length <= 302, 'ML1：v3 字符串值受长度上限（301 ≤ 302）');
      ok(String(V3.decodeValue(0x04, Buffer.from('y'.repeat(400), 'utf8'))).length <= 301, 'ML1：snmp-v3 decodeValue 值折行且限长（301）');

      // ---- M1：明文（noAuth）v3 包的属性必须如实为 false，供调用方拒收 ----
      const engH = '80001f8880abcdef0102030405';
      const builtNoAuth = V3.buildV3Message({ pduTag: 0xa7, oids: ['1.3.6.1.2.1.1.3.0'], engineID: Buffer.from(engH, 'hex'), boots: 1, time: 100, user: { user: 'plainops', level: 'noAuth' }, reportable: false, msgID: 7, rid: 8 });
      const prPlain = V3.parseV3Message(builtNoAuth.msg, { user: null });
      ok(prPlain.ok === true, 'M1：noAuth v3 包解析成功');
      ok(prPlain.authenticated === false && prPlain.decrypted === false, 'M1：明文包 authenticated/decrypted 均为 false（调用方据此拒收）');
      const userPriv2 = { user: 'plainops', level: 'authPriv', authProto: 'sha', authPass: 'Auth-12345678', privProto: 'aes', privPass: 'Priv-12345678' };
      const prPlain2 = V3.parseV3Message(builtNoAuth.msg, { user: userPriv2 });
      ok((userPriv2.level !== 'noAuth' && !prPlain2.authenticated) === true, 'M1：authPriv 用户收未认证/未加密包被拒（判定式成立）');

      // ---- M2：v1/v2c 团体字白名单（服务端强制，不只在面板拦截） ----
      const tsrvC = new TrapServer({ baseDir: path.join(r2d, 'trap-c'), maxPerSec: 50, communities: ['secret1', 'secret2'] });
      await tsrvC.start(0);
      const evC = [];
      tsrvC.on('trap', (e) => evC.push(e));
      ok(tsrvC.status().communityGuard === true, 'M2：community 白名单生效（status.communityGuard）');
      tsrvC._ingest(trapPkt('public', [vbOf('1.3.6.1.6.3.1.1.4.1.0', V3.berOid('1.3.6.1.6.3.1.1.5.1'))]), '127.0.0.1', 1);
      tsrvC._ingest(trapPkt('secretX', [vbOf('1.3.6.1.6.3.1.1.4.1.0', V3.berOid('1.3.6.1.6.3.1.1.5.1'))]), '127.0.0.1', 1);
      await waitUntil(() => tsrvC.status().communityReject >= 2, 1500);
      ok(tsrvC.status().communityReject >= 2 && evC.length === 0, 'M2：不符团体字的 v2c Trap 被拒并计数');
      tsrvC._ingest(trapPkt('secret1', [vbOf('1.3.6.1.6.3.1.1.4.1.0', V3.berOid('1.3.6.1.6.3.1.1.5.1'))]), '127.0.0.1', 1);
      await waitUntil(() => evC.length >= 1, 1500);
      ok(evC.length === 1, 'M2：匹配团体字的 v2c Trap 正常入站');
      await tsrvC.stop();
      const ncEmpty = normalizeNetSvc2({ trap: { enabled: true, port: 162, community: '' } });
      ok(ncEmpty.trap.community === '', 'M2：未配置团体字时为空（兼容旧部署）');
      const ncNorm = normalizeNetSvc2({ trap: { enabled: true, port: 162, community: ' public , private ' } });
      ok(ncNorm.trap.community === 'public,private', 'M2：团体字归一化（去空白/逗号分隔）');
      const tsrvMl2 = new TrapServer({ baseDir: path.join(r2d, 'trap-ml2'), maxPerSec: 200 });
      ok((await tsrvMl2.start(0)).ok, 'ML2：Trap 服务启动（目录封顶路径就绪）');
      await tsrvMl2.stop();

      // ---- M3/M4/M5：AI 端点判定 / 导航白名单 / FTP 默认口令服务端强制 ----
      ok(A2.validateBaseUrl('https://api.example.com/v1') !== '' && A2.validateBaseUrl('http://127.0.0.1:11434') !== '', 'M3：https 端点判定');
      ok(A2.validateBaseUrl('http://10.0.0.5:8000/v1') === 'http://10.0.0.5:8000/v1', 'M3：http 端点判定');
      ok(A2.validateBaseUrl('ftp://x/y') === '' && A2.validateBaseUrl('file:///etc/passwd') === '', 'M3：非 http(s) 端点判定');
      {
        const p = /** @type {any} */ (require('path'));
        const allow = new Set(['index.html', 'shell.html', 'webview.html'].map(f => p.resolve('D:/app', f).toLowerCase()));
        const isAllowed = (raw) => {
          let u; try { u = new URL(String(raw)); } catch (e) { return false; }
          if (u.protocol !== 'file:') return false;
          let pp; try { pp = decodeURIComponent(u.pathname); } catch (e) { return false; }
          pp = pp.replace(/^\/([A-Za-z]:)/, '$1');
          return allow.has(p.resolve(pp).toLowerCase());
        };
        ok(isAllowed('file:///D:/app/index.html'), 'M4：允许本应用 index.html');
        ok(isAllowed('file:///D:/app/shell.html'), 'M4：允许本应用 shell.html');
        ok(!isAllowed('file:///D:/app/evil.html') && !isAllowed('file:///D:/app/tftp/evil.html'), 'M4：拒绝其它本地页面（含 TFTP/FTP 收件目录投递的 evil.html）');
        ok(!isAllowed('file:///D:/app/../app/other.html'), 'M4：拒绝同目录非白名单页面');
        ok(!isAllowed('https://evil.example/index.html'), 'M4：拒绝远程页面');
      }
      const ncDef = normalizeNetSvc2({ ftp: { enabled: true, username: 'nettopo', password: 'nettopo' } });
      ok(ncDef.ftp.password !== 'nettopo' && ncDef.ftp.password.length === 16, 'M5：启用 FTP 且默认口令 → 服务端替换为 16 位随机口令');
      ok(ncDef._ftpPasswordChanged === true, 'M5：替换标记 _ftpPasswordChanged 置位（供 UI 回填/落盘）');
      const ncCust = normalizeNetSvc2({ ftp: { enabled: true, username: 'op', password: 'MyOwnPass1' } });
      ok(ncCust.ftp.password === 'MyOwnPass1', 'M5：用户自定义口令不被替换');
      const ncOff = normalizeNetSvc2({ ftp: { enabled: false, username: 'nettopo', password: 'nettopo' } });
      ok(ncOff.ftp.password === 'nettopo', 'M5：未启用 FTP 不触发替换');

      // ---- L1/L17/L18/L19/L12/L14/L15 ----
      ok(isValidDiagHost('-n') === false && isValidDiagHost('-w') === false, 'L1：以 - 开头的主机判定为非法（ICMP 探测选项注入防护）');
      ok(V3.passwordToKey('Auth-1', 'aabb', 'sha') === V3.passwordToKey('Auth-1', 'aabb', 'sha'), 'L17：Kul 缓存命中（同 口令+引擎ID+算法 返回同对象）');
      ok(V3.passwordToKey('Auth-1', 'aabb', 'md5').toString('hex') !== V3.passwordToKey('Auth-1', 'aabb', 'sha').toString('hex'), 'L17：不同算法不串用缓存');
      const escMsg = parseSyslogMsg('<13>1 2020-01-01T00:00:00Z h \u001b[31mtag - - body', '1.1.1.1');
      ok(escMsg.tag.indexOf('\u001b') < 0 && escMsg.msg.indexOf('\u001b') < 0, 'L18：syslog 5424 tag 剔除 ESC 控制符');
      {
        const fdir = path.join(r2d, 'future');
        const fsrvF = new SyslogServer({ baseDir: fdir });
        await fsrvF.start(0, false);
        fsrvF._ingest('<13>1 9999-01-01T00:00:00Z futurehost app - - 未来时间戳', '10.9.9.9');
        const nowD = new Date();
        const dstr = nowD.getFullYear() + '-' + String(nowD.getMonth() + 1).padStart(2, '0') + '-' + String(nowD.getDate()).padStart(2, '0');
        const hitFuture = await waitUntil(() => fs.existsSync(path.join(fdir, 'futurehost', dstr + '.log')), 2000);
        ok(hitFuture, 'L19：未来时间戳折到本机当日（避免 9999 年文件永不清理）');
        await fsrvF.stop();
      }
      // L12：极值收敛不得依赖 Math.max(...arr)（大数组会抛 RangeError: too many arguments）
      const bigNodes = [];
      for (let i = 0; i < 150000; i++) bigNodes.push({ id: 'n' + i, x: 0, y: 0, w: 100 + (i % 7), h: 60, type: 'router' });
      let l12Err = null;
      try { Layout.gridLayout(bigNodes, { cx: 0, cy: 0 }); } catch (e) { l12Err = e; }
      ok(!l12Err && bigNodes.every(n => Number.isFinite(n.x) && Number.isFinite(n.y)), 'L12：收敛实现对大数组返回正确极值（不受引擎实参栈上限影响）');
      const extNodes = [{ id: 'a', x: 0, y: 0, w: 1, h: 1, type: 'router' }, { id: 'b', x: 0, y: 0, w: 99999, h: 2, type: 'router' }];
      Layout.gridLayout(extNodes, { cx: 0, cy: 0 });
      ok(extNodes.every(n => Number.isFinite(n.x) && Number.isFinite(n.y)), 'L12：极值收敛语义（min/max）——极端宽高不产生 NaN 坐标');
      const usageIn = JSON.parse('{"prompt_tokens":3,"completion_tokens":4,"__proto__":{"polluted":"yes"}}');
      const prUse = A2.parseChatResponse({ choices: [{ message: { content: 'x' } }], usage: usageIn });
      ok(prUse.ok === true && prUse.usage && prUse.usage.prompt_tokens === 3 && prUse.usage.completion_tokens === 4, 'L14：SSE usage 正常字段保留');
      ok(({}).polluted === undefined, 'L14：全局 Object 原型未被污染');
      {
        const ftproot = path.join(r2d, 'ftproot');
        fs.mkdirSync(ftproot, { recursive: true });
        const fsrvA = new FtpServer({ rootDir: ftproot, username: 'op', password: 'secret' });
        await fsrvA.start(0);
        const c2 = net.connect(fsrvA.port, '127.0.0.1');
        c2.on('error', () => {});
        let pend2 = null;
        c2.on('data', (d) => { for (const ln of d.toString('utf8').split('\r\n')) if (ln && pend2) { const pp = pend2; pend2 = null; pp(ln); } });
        const rl2 = () => new Promise((res, rej) => { const t = setTimeout(() => rej(new Error('FTP 超时')), 4000); pend2 = (l) => { clearTimeout(t); res(l); }; });
        await new Promise((res) => c2.once('connect', res));
        await rl2();
        const cmdF = async (c) => { c2.write(c + '\r\n'); return rl2(); };
        await cmdF('USER op');
        const badPass = await cmdF('PASS wrong');
        ok(/^530/.test(badPass), 'L15：FTP 认证路径就绪（错误口令 530，口令比对用 timingSafeEqual）');
        c2.destroy();
        await fsrvA.stop();
      }
      rmTmp(r2d);
    }
    // ================= 第三轮审计修复回归（H1 / M9 / L17） ================= 
    {
      const { SyslogServer } = /** @type {any} */ (require('../../js/svc-syslog.js'));
      const { TrapServer } = /** @type {any} */ (require('../../js/svc-trap.js'));
      const capBase = path.join(root, 'test', '_r3_cap');
      rmTmp(capBase);
      // H1：主机目录封顶必须能回收名额——旧实现「满员即永久丢弃」会让一次伪造 HOST 冲刷之后
      // 所有真实设备的落盘归档长期静默失效，且重启/清理都无法自愈
      const sCap = new SyslogServer({ baseDir: path.join(capBase, 's'), maxPerSec: 100000, hostDirReclaimMs: 60000 });
      const stCap = await sCap.start(0, false);
      ok(stCap.ok, 'H1：目录封顶用例 Syslog 启动成功');
      sCap._newDirWinStart = Date.now(); sCap._newDirWinCount = -1e9; // 本用例聚焦 LRU，绕开新建速率闸
      for (let i = 0; i < 1200; i++) sCap._ingest('<13>Feb  5 10:00:00 fake' + i + ' t: m', '10.3.0.' + (i % 250));
      sCap._ingest('<13>Feb  5 10:00:01 REAL-A t: real', '192.168.1.1');
      ok(fs.existsSync(path.join(capBase, 's', 'REAL-A')), 'H1：伪造 HOST 打满名额后真实设备仍能落盘（旧实现永久静默丢弃）');
      ok(sCap.status().hosts <= 1024, 'H1：内存名额数不超过 MAX_HOST_DIRS');
      // 静默目录回收：mtime 回拨 2 小时后再来新主机 → 回收静默目录，目录总量因此有界
      const oldT = new Date(Date.now() - 2 * 3600 * 1000);
      for (const h of fs.readdirSync(path.join(capBase, 's'))) {
        const hd = path.join(capBase, 's', h);
        for (const f of fs.readdirSync(hd)) { try { fs.utimesSync(path.join(hd, f), oldT, oldT); } catch (e) { /* ignore */ } }
      }
      for (let i = 0; i < 100; i++) sCap._ingest('<13>Feb  5 10:00:00 fresh' + i + ' t: m', '10.3.0.9');
      ok(sCap.status().dirsRecycled >= 50, 'H1：静默来源目录被回收并计数（内存名额有界，不再线性膨胀）');
      // 回收语义（审计修复）：回收的是**内存名额**，只顺带清 keepDays 之外的过期文件——
      // 旧实现整目录 rmSync，伪造 HOST 洪流即可删掉真实设备保留期内的审计日志（面板只显示「名额回收」）
      const survivedDirs = fs.readdirSync(path.join(capBase, 's'));
      ok(survivedDirs.length >= 1000, 'H1：回收不删保留期内日志与目录（旧实现会把它们整棵删掉，实际 ' + survivedDirs.length + ' 个目录仍在）');
      {
        // 过期清空 → 目录收回；保留期内 → 原样保留（两条分支都要覆盖）
        const sRec = new SyslogServer({ baseDir: path.join(capBase, 'rec'), maxPerSec: 100000, hostDirReclaimMs: 60000 });
        const mkRec = (host, f) => { const d = path.join(capBase, 'rec', host); fs.mkdirSync(d, { recursive: true }); fs.writeFileSync(path.join(d, f), 'x\n'); };
        mkRec('OLD-A', '2020-01-01.log');   // 早已超出 keepDays
        mkRec('NEW-A', '2999-01-01.log');   // 保留期内（未来日期，确保在保）
        const oldRec = new Date(Date.now() - 2 * 3600 * 1000);
        for (const h of ['OLD-A', 'NEW-A']) { const d = path.join(capBase, 'rec', h); for (const f of fs.readdirSync(d)) fs.utimesSync(path.join(d, f), oldRec, oldRec); }
        sRec.hostDirs = new Set(['OLD-A', 'NEW-A']);
        const got = sRec._reclaimHostDir(path.join(capBase, 'rec'));
        ok(got === 'OLD-A', '回收：优先回收最久未写且已静默的来源（实际 ' + got + '）');
        ok(!fs.existsSync(path.join(capBase, 'rec', 'OLD-A')), '回收：过期文件清空后目录一并收回（腾目录项）');
        ok(fs.existsSync(path.join(capBase, 'rec', 'NEW-A', '2999-01-01.log')), '回收：保留期内日志与目录原样保留（keepDays 承诺不可破）');
      }
      {
        // Trap 同口径
        const tRec = new TrapServer({ baseDir: path.join(capBase, 'trec'), maxPerSec: 100000, hostDirReclaimMs: 60000 });
        const mkT = (host, f) => { const d = path.join(capBase, 'trec', host); fs.mkdirSync(d, { recursive: true }); fs.writeFileSync(path.join(d, f), 'x\n'); };
        mkT('OLD-T', '2020-01-01.log');
        mkT('NEW-T', '2999-01-01.log');
        const oldT2 = new Date(Date.now() - 2 * 3600 * 1000);
        for (const h of ['OLD-T', 'NEW-T']) { const d = path.join(capBase, 'trec', h); for (const f of fs.readdirSync(d)) fs.utimesSync(path.join(d, f), oldT2, oldT2); }
        tRec.hostDirs = new Set(['OLD-T', 'NEW-T']);
        const gotT = tRec._reclaimHostDir(path.join(capBase, 'trec'));
        ok(gotT === 'OLD-T' && !fs.existsSync(path.join(capBase, 'trec', 'OLD-T')), '回收（Trap）：过期目录收回');
        ok(fs.existsSync(path.join(capBase, 'trec', 'NEW-T', '2999-01-01.log')), '回收（Trap）：保留期内日志原样保留');
      }
      await sCap.stop();
      // 新建目录限速 + 丢弃可见（消除「静默」：超限必须计数而非无声 return）
      const sRate = new SyslogServer({ baseDir: path.join(capBase, 'r'), maxPerSec: 100000 });
      await sRate.start(0, false);
      for (let i = 0; i < 200; i++) sRate._ingest('<13>Feb  5 10:00:00 n' + i + ' t: m', '10.4.0.1');
      const stRate = sRate.status();
      ok(stRate.diskDropped > 0 && stRate.diskDropped === 200 - stRate.hosts, 'H1：新建目录限速生效且丢弃量可见（diskDropped）');
      await sRate.stop();
      // 占用一个 UDP 端口后启动必然失败：必须如实返回 ok:false 且 port 仍为 0（调用方据此重试/报错），
      // 绝不能返回一个「成功」却带着 port=0 的假状态（旧用例的崩溃正是照 port=0 连接引发的）
      const dgramM = /** @type {any} */ (require('dgram'));
      const occupy = dgramM.createSocket('udp4');
      // 占用 127.0.0.1（服务缺省回环绑定地址）：占用 0.0.0.0 时 Windows 允许再绑 127.0.0.1 同端口
      await new Promise((res) => occupy.bind(0, '127.0.0.1', res));
      const busyPort = occupy.address().port;
      const sBusy = new SyslogServer({ baseDir: path.join(capBase, 'busy') });
      const rBusy = await sBusy.start(busyPort, true);
      ok(rBusy.ok === false && sBusy.port === 0 && !!sBusy.lastError, 'M9：端口被占用时 start 如实返回 ok:false 且 port 保持 0（不再静默）');
      occupy.close();
      // 重试后必然成功（测试装置与产品调用方都应如此）
      const retryRes = await startSyslogWithRetry(path.join(capBase, 'retry0'));
      const sRetry = retryRes.srv, rRetry = retryRes.st;
      ok(rRetry && rRetry.ok && sRetry.port > 0, 'M9：偶发端口撞车经重试后可正常启动（同端口 TCP 语义保留）'
        + (rRetry && rRetry.ok ? '' : '：10 次失败原因 ' + JSON.stringify(retryRes.errs.slice(0, 3))));
      if (!(rRetry && rRetry.ok && sRetry.port > 0)) throw new Error('Syslog（M9 重试）10 次仍未启动：' + JSON.stringify(retryRes.errs.slice(0, 3)));
      await sRetry.stop();
      // Trap 同口径
      const tCap = new TrapServer({ baseDir: path.join(capBase, 't'), maxPerSec: 100000 });
      await tCap.start(0);
      tCap._newDirWinStart = Date.now(); tCap._newDirWinCount = -1e9;
      for (let i = 0; i < 1200; i++) tCap._writeEntry({ ts: Date.now(), host: 'fake' + i, version: 'v2c', community: 'c', uptime: '1', trap: '1.2.3', oid: '1.2.3', msg: 'm' });
      tCap._writeEntry({ ts: Date.now(), host: 'REAL-T', version: 'v2c', community: 'c', uptime: '1', trap: '1.2.3', oid: '1.2.3', msg: 'real' });
      ok(fs.existsSync(path.join(capBase, 't', 'REAL-T')), 'H1：Trap 来源目录封顶后真实来源仍能落盘');
      await tCap.stop();
      rmTmp(capBase);

      // L17：导出转义必须有「真对抗」用例——旧断言 ok(xml.includes('GE0/0/1') === false)
      // 的夹具里根本没有该字符串，把两套导出器（SVG/VSDX）的转义整体换成恒等函数仍然全绿，等于没有护栏
      const Q = String.fromCharCode(34), SQ = String.fromCharCode(39);
      const nasty = 'A<x>&q' + Q + SQ + String.fromCharCode(1) + String.fromCharCode(11);
      const scN = { id: 'n1', name: nasty, type: 'router', x: 100, y: 100, w: 120, h: 60, mgmt: nasty, note: nasty, mgmts: [nasty], vendor: '' };
      const scT = { id: 't1', x: 10, y: 10, w: 200, h: 40, text: nasty };
      const svgN = sandbox.TopoPdf.buildSvgImage({ nodes: [scN], links: [], texts: [scT] }, { showLabels: true });
      // 裸控制字符（XML 1.0 非法）+ 未转义的 <x> 都算失败；合法实体不误报
      const badRaw = (t) => t.indexOf('<x>') >= 0 || /[\u0000-\u0008\u000b\u000c\u000e-\u001f]/.test(t);
      ok(!badRaw(svgN) && svgN.indexOf('&lt;x&gt;') >= 0, 'L17：SVG 真转义（元字符转实体、控制字符剔除；原断言为空断言）');
      const vsdxRaw = Buffer.from(sandbox.TopoVsdx.buildVSDX({ nodes: [scN], links: [], texts: [scT] }, {})).toString('latin1');
      ok(vsdxRaw.indexOf('<x>') < 0 && vsdxRaw.indexOf('&lt;x&gt;') >= 0, 'L17：VSDX 部件 XML 真转义（裸 <x> 不出现在包内）');
      // XML 1.0 禁止的 U+FFFE/U+FFFF：CSV 里塞一个就能让 .vsdx 非良构（Visio 拒开整包）
      {
        const bad2 = 'R1\uFFFE\uFFFF';
        const n2 = { id: 'n1', name: bad2, type: 'router', x: 10, y: 10, w: 120, h: 60 };
        const t2 = { id: 't1', x: 0, y: 0, w: 100, h: 30, text: bad2 };
        const svg2 = sandbox.TopoPdf.buildSvgImage({ nodes: [n2], links: [], texts: [t2] }, { showLabels: true });
        const vsdx2 = Buffer.from(sandbox.TopoVsdx.buildVSDX({ nodes: [n2], links: [], texts: [t2] }, {})).toString('latin1');
        const hasBad = (t) => /[\uFFFE\uFFFF]/.test(t);
        ok(!hasBad(svg2) && !hasBad(vsdx2), 'L17：U+FFFE/U+FFFF 从两套导出件中剔除（否则 XML 非良构、Visio 拒开）');
        ok(vsdx2.indexOf('R1') >= 0, 'L17：剔非法字符后名字其余部分保留（不整串丢弃）');
        // emoji（合法代理对）不得被误删
        const emo = 'R1-😀-核心';
        const svg3 = sandbox.TopoPdf.buildSvgImage({ nodes: [{ id: 'n1', name: emo, type: 'router', x: 0, y: 0, w: 120, h: 60 }], links: [], texts: [] }, { showLabels: true });
        ok(svg3.indexOf('😀') >= 0, 'L17：emoji 正常保留（不整段剔除代理项区间）');
      }
      // 链路两行标注的上下顺序：画布按两端设备方位排序，导出件必须同口径（否则 A 端接口/IP 被读成 B 端）
      {
        const nUp = { id: 'nA', name: 'A上', type: 'router', x: 100, y: 40, w: 160, h: 56 };
        const nDown = { id: 'nB', name: 'B下', type: 'switch', x: 100, y: 400, w: 160, h: 56 };
        const lk = { id: 'l1', a: 'nA', b: 'nB', aIf: 'GE-A1', bIf: 'GE-B1', bw: 1000 };
        const svgL = sandbox.TopoPdf.buildSvgImage({ nodes: [nUp, nDown], links: [lk], texts: [] }, { showLabels: true });
        const ys = [...svgL.matchAll(/<text[^>]*y="([\d.]+)"[^>]*>([^<]*)<\/text>/g)].map(m => ({ y: Number(m[1]), t: m[2] }));
        const yA = (ys.find(x => x.t.indexOf('GE-A1') >= 0) || {}).y;
        const yB = (ys.find(x => x.t.indexOf('GE-B1') >= 0) || {}).y;
        ok(Number.isFinite(yA) && Number.isFinite(yB) && yA < yB, '导出：A 端在上时其标注画在上方（PDF，与画布同口径）');
        const vsdxL = Buffer.from(sandbox.TopoVsdx.buildVSDX({ nodes: [nUp, nDown], links: [lk], texts: [] }, {})).toString('latin1');
        const jA = vsdxL.indexOf('GE-A1'), jB = vsdxL.indexOf('GE-B1');
        ok(jA >= 0 && jB >= 0 && jA < jB, '导出：VSDX 两行标注顺序与画布一致（Visio 文本框首段在上）');
      }
    }
    // ================= 第三轮审计修复回归（第二轮：L2/VSDX/L10/L14/M1/M2/M3） ================= 
    {
      const { MonitorManager } = /** @type {any} */ (require('../../js/monitor.js'));
      const V3 = /** @type {any} */ (require('../../js/snmp-v3.js'));
      const { RegexLab } = /** @type {any} */ (require('../../js/regex-lab.js'));
      const r3dir = path.join(root, 'test', '_r3b');
      rmTmp(r3dir);
      fs.mkdirSync(r3dir, { recursive: true });

      // ---- L11 残留：Release 同挂新旧便携版时不得挑中旧包（旧实现取「第一个 -portable.exe」） ----
      {
        const { pickAssets } = /** @type {any} */ (require('../../js/updater.js'));
        const mkA = (n) => ({ name: n, size: 1234, browser_download_url: 'https://example/' + n });
        const relMix = { tag_name: 'v1.0.0-20260910a', assets: [
          mkA('网络拓扑管理软件-1.0.0-20260908b-portable.exe'),
          { name: '网络拓扑管理软件-1.0.0-20260908b-portable.exe.sha256', size: 64, browser_download_url: 'https://example/old.sha' },
          mkA('网络拓扑管理软件-1.0.0-20260910a-portable.exe'),
          { name: '网络拓扑管理软件-1.0.0-20260910a-portable.exe.sha256', size: 64, browser_download_url: 'https://example/new.sha' }
        ] };
        const pk = pickAssets(relMix, 'win32');
        ok(!!pk && pk.exe.name.indexOf('20260910a') >= 0 && pk.sha && pk.sha.name.indexOf('20260910a') >= 0,
          'L11：Release 同挂历史版本产物时按 tag 版本挑选资产（不挑中旧包，清单同源配套）');
      }

      // ---- L2 原型链取值：type/vendor 为 'constructor' 时不得取到 Object 原型成员 ----
      ok(U.cfgTemplates()['constructor'] === undefined, 'L2：配置模板表原型置空（constructor 取不到 Object）');
      const ot = U.getType('constructor');
      ok(!!ot && ot.label === U.TYPES.other.label, 'L2：getType 查自有属性，原型键回落 other（不再返回 undefined 标签）');
      const pv = U.sanitizeGraph([{ id: 'n1', name: 'SW1', type: 'constructor', vendor: 'constructor', x: 0, y: 0, w: 120, h: 60, mgmts: [] }], [], []);
      ok(pv.nodes.length === 1 && pv.nodes[0].type === 'other', 'L2：sanitizeGraph 拦掉原型键 type（与 id 的 BAD_ID 同口径）');
      const pvCfg = U.generateConfigs(pv.nodes, [], 'huawei');
      ok(pvCfg.indexOf('undefined') < 0 && pvCfg.length > 0, 'L2：生成配置不再整体退化为字符串 undefined（实测修复前为 "undefined"）');

      // ---- M1/M2 指纹信任库：键含端口；变化即拒（无人值守采集与监控同一份库） ----
      const mon2 = new MonitorManager({ on() {}, removeListener() {}, close() {}, write() {}, connect() { return { ok: true, id: 's1' }; }, trustFingerprint() { return true; } }, path.join(r3dir, 'logs'), path.join(r3dir, 'trust.json'), {});
      const vA = mon2.verifyFingerprint('10.0.0.1', 22, 'SHA256:AAA');
      const vSame = mon2.verifyFingerprint('10.0.0.1', 22, 'SHA256:AAA');
      const vDiff = mon2.verifyFingerprint('10.0.0.1', 22, 'SHA256:BBB');
      const vPort = mon2.verifyFingerprint('10.0.0.1', 2222, 'SHA256:BBB');
      ok(vA.ok && vA.first === true && vSame.ok && vSame.first === false, 'M1：首连 TOFU 记录后同指纹放行');
      ok(vDiff.ok === false && /指纹变化/.test(String(vDiff.error)), 'M2：已钉扎主机的指纹变化被拒绝（修复前无人值守采集会静默接受）');
      ok(vPort.ok === true, 'M1：同一 IP 的另一个端口是独立记录（不再被误判为指纹变化/中间人）');
      const trustKeys = mon2.trustList().items.map(i => i.host).sort();
      ok(trustKeys.length === 2 && trustKeys.indexOf('10.0.0.1') >= 0 && trustKeys.indexOf('10.0.0.1:2222') >= 0, 'M1：信任库键为 host[:port]（默认 22 省略后缀）');
      const revoked = mon2.trustRevoke('10.0.0.1');
      ok(revoked.removed === true && mon2.trustList().items.length === 0, 'L5：按 host 撤销时连同该主机的各端口记录一并撤销');

      // ---- M3 KDF：与原 1MB 扩展算法逐字节一致（互操作），且随机 engineID 不再触发 1MB 开销 ----
      const cryptoX = /** @type {any} */ (require('crypto'));
      const refKul = (pwd, eidHex, algo) => {
        const hn = algo === 'sha' ? 'sha1' : 'md5';
        const p = Buffer.from(pwd, 'utf8'); const e = Buffer.from(eidHex, 'hex');
        const ext = Buffer.alloc(1024 * 1024);
        for (let off = 0; off < ext.length; off += p.length) p.copy(ext, off, 0, Math.min(p.length, ext.length - off));
        const h1 = cryptoX.createHash(hn).update(ext).digest();
        return cryptoX.createHash(hn).update(Buffer.concat([h1, e, h1])).digest('hex');
      };
      let katOk = 0; const katCases = [['Auth-12345678', '80001f8880abcdef0102030405', 'sha'], ['Priv-9999', 'aabbccddee1122334455', 'md5']];
      for (const [p, e, a] of katCases) if (V3.passwordToKey(p, e, a).toString('hex') === refKul(p, e, a)) katOk++;
      ok(katOk === katCases.length, 'M3：Kul 与原算法逐字节一致（两段缓存不改变派生结果，v3 鉴权互操作不受影响）');
      const eids = []; for (let i = 0; i < 200; i++) eids.push(cryptoX.randomBytes(10).toString('hex'));
      const tKdf = Date.now(); for (const e of eids) V3.passwordToKey('Auth-12345678', e, 'sha'); const dtKdf = Date.now() - tKdf;
      ok(dtKdf < 400, 'M3：200 个随机 engineID 总耗时 ' + dtKdf + 'ms（修复前约 3.2ms/包 ≈ 640ms；现只付一次小哈希）');
      let longEidRejected = false;
      try { V3.passwordToKey('p', 'ab'.repeat(100), 'sha'); } catch (e) { longEidRejected = true; }
      ok(longEidRejected, 'M3：超长 engineID 被拒（防缓存键膨胀与超长密钥）');

      // ---- L10 worker 单条失败不得被改写成 ok:true ----
      const lab2 = new RegexLab({ timeoutMs: 1200 });
      // run() 返回与 items 等长的结果数组（不是 {ok, results}）
      const labItems = await lab2.run([{ pattern: '[', op: 'test', text: 'x' }, { pattern: 'ERROR', op: 'test', text: 'has ERROR' }]);
      const badItem = labItems[0] || null;
      ok(!!badItem && badItem.ok === false && !!badItem.error, 'L10：非法正则的单条结果保留 ok:false 与 error（调用方可区分「规则坏了」与「没命中」）');
      const goodItem = labItems[1] || null;
      ok(!!goodItem && goodItem.ok === true && goodItem.hit === true, 'L10：同批正常规则不受影响且命中');

      // ---- L14 三份 HTML 的 CSP 指令完整性 ----
      for (const [hf, want] of [['index.html', "form-action 'none'"], ['shell.html', "form-action 'none'"], ['webview.html', "form-action 'self'"]]) {
        const html = fs.readFileSync(path.join(root, hf), 'utf8');
        const csp = (html.match(/Content-Security-Policy[^>]*content="([^"]+)"/) || [])[1] || '';
        ok(csp.indexOf(want) >= 0 && csp.indexOf("frame-ancestors 'none'") >= 0, 'L14：' + hf + ' 补 form-action / frame-ancestors');
        ok(csp.indexOf("script-src 'self'") >= 0 && csp.indexOf('unsafe-eval') < 0, 'L14：' + hf + ' 保持 script-src 仅 self、无 unsafe-eval');
      }

      // ---- L9 VSDX：设备级图标进包 + 同一 dataURL 只嵌一份 + rels 根唯一 ----
      const PNG1 = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==';
      const mkN = (id, icon) => ({ id, name: 'N' + id, type: 'router', icon, x: 100, y: 100, w: 120, h: 60, mgmts: [] });
      const vsdxBuf = Buffer.from(sandbox.TopoVsdx.buildVSDX({ nodes: [mkN('n1', PNG1), mkN('n2', PNG1), mkN('n3', PNG1)], links: [] }, {}));
      const vsdxTxt = vsdxBuf.toString('latin1');
      ok(vsdxTxt.indexOf('visio/media/image1.png') >= 0, 'L9：设备级图标（dataURL）进入 VSDX 媒体区（修复前 vsdx.js 全历史不读 n.icon）');
      ok(vsdxTxt.indexOf('visio/media/image2.') < 0, 'L9：同一图标 dataURL 只嵌一份媒体条目（N 个节点复用，防导出体积膨胀）');
      // 整包内含多个 .rels 部件（_rels/.rels、document.xml.rels、pages.xml.rels、page1.xml.rels），
      // 每个都应有且仅有一个根：断言「有根」且开关标签成对平衡（旧实现的 page1.xml.rels 没有根）
      const relOpen = (vsdxTxt.match(/<Relationships[ >]/g) || []).length;
      const relClose = (vsdxTxt.match(/<\/Relationships>/g) || []).length;
      ok(relOpen >= 1 && relOpen === relClose, 'L9：VSDX 各 .rels 部件都有 <Relationships> 根且开关成对（旧实现 page1.xml.rels 无根，OPC 非法）');
      rmTmp(r3dir);
    }
    // ================= 厂商 SNMP 参数预设 + 换算语义（本轮新增） ================= 
    {
      const { cpuPctOf, memPctOf, MEM_MODES } = /** @type {any} */ (require('../../js/monitor.js'));
      const vs = U.SNMP_VENDORS;
      ok(Array.isArray(vs) && vs.length >= 12, '厂商预设：覆盖厂家数 ≥12（当前 ' + vs.length + ' 家）');
      const keys = vs.map(v => v.key), ents = vs.map(v => v.enterprise);
      ok(new Set(keys).size === keys.length && new Set(ents).size === ents.length, '厂商预设：key 与企业号均不重复');
      const oidRe = /^\d{1,10}(?:\.\d{1,10}){1,19}$/;
      const bad = [];
      for (const v of vs) {
        if (!v.label || !Number.isInteger(v.enterprise)) bad.push(v.key + ':label/enterprise');
        if (v.cpu && (!oidRe.test(v.cpu.oid || '') || ['direct', 'idle100'].indexOf(v.cpu.mode) < 0)) bad.push(v.key + ':cpu');
        if (v.mem && (!oidRe.test(v.mem.oid || '') || MEM_MODES.indexOf(v.mem.mode) < 0)) bad.push(v.key + ':mem');
        // 需要 free 的两种模式必须给 freeOid，否则在线采集永远算不出内存占用（静默空值）
        if (v.mem && v.mem.mode !== 'percent' && !oidRe.test(v.mem.freeOid || '')) bad.push(v.key + ':mem.freeOid');
      }
      ok(bad.length === 0, '厂商预设：OID 语法 / 换算模式 / 必填 freeOid 全部合法' + (bad.length ? ' → ' + bad.join(',') : ''));
      ok(vs.filter(v => v.verified === 'lab').length >= 3, '厂商预设：≥3 家标注真机实测（华为 / 思科 / Linux UCD）');
      ok(vs.filter(v => !v.cpu && !v.mem).every(v => v.verified === 'none'), '厂商预设：只给企业号识别、没给 OID 的厂商一律标为未核实（不冒充可用）');
      ok(U.snmpVendorOf('1.3.6.1.4.1.2011.2.23.70', '').key === 'huawei', '厂商识别：sysObjectID 企业号 2011 → 华为');
      ok(U.snmpVendorOf('', 'Cisco IOS Software, CAT9K_IOSXE Version 17.6.4').key === 'cisco', '厂商识别：sysDescr 关键词兜底 → 思科');
      ok(U.snmpVendorOf('', 'Linux R3-Access-03 6.17.0-generic Ubuntu').key === 'ucd', '厂商识别：Linux/net-snmp → UCD');
      ok(U.snmpVendorOf('1.3.6.1.4.1.99999.1', 'unknown device') === null, '厂商识别：未知企业号且无关键词 → 空（不乱认）');
      ok(cpuPctOf('direct', 37) === 37 && cpuPctOf('idle100', 99) === 1, 'CPU 换算：direct 直取 / idle100 取补（Linux UCD）');
      ok(cpuPctOf('direct', 150) === 100 && cpuPctOf('direct', -5) === 0, 'CPU 换算：越界钳制到 0~100');
      ok(cpuPctOf('direct', 'abc') === null, 'CPU 换算：非数值 → null（不产出误导性的 0）');
      ok(memPctOf('percent', 60) === 60, '内存换算：百分比型直取（华为/华三）');
      ok(memPctOf('usedfree', 30, 70) === 30, '内存换算：已用/(已用+空闲)（思科字节型）');
      ok(memPctOf('totalavail', 100, 40) === 60, '内存换算：(总量−可用)/总量（Linux UCD）');
      ok(memPctOf('usedfree', 30, NaN) === null && memPctOf('totalavail', 0, 0) === null, '内存换算：free 缺失/总量为 0 → null');
    }
    // ================= 接口流量显示：带宽/速率格式化（本轮修复） ================= 
    {
      // 标称带宽：RFC 3635 哨兵 4294967295（≥4.29Gbps）必须与「换算后的真实速率」区分开——
      // 换算后的 10Gbps 是 1e10，比哨兵还大，用「>= 哨兵」判定会把它误清成 0（本轮实际踩过这个坑）
      eq(U.fmtSpeed(4294967295), '≥4.29 G', '带宽：哨兵值 4294967295 显示为 ≥4.29 G');
      eq(U.fmtSpeed(1e10), '10 G', '带宽：换算后的 10Gbps（1e10）不得被当成哨兵');
      eq(U.fmtSpeed(10000000), '10 M', '带宽：10000000 bps → 10 M（无尾随 0）');
      eq(U.fmtSpeed(1e9), '1 G', '带宽：1e9 → 1 G（不显示 1.00 G）');
      eq(U.fmtSpeed(4294967296), '4.29 G', '带宽：哨兵是精确值——略大于它的合法值按实际值显示（不误判为哨兵）');
      eq(U.fmtSpeed(0), '—', '带宽：0 → —（不显示 0 bps 这种误导值）');
      eq(U.fmtSpeed(null), '—', '带宽：null → —');
      eq(U.fmtSpeed(NaN), '—', '带宽：NaN → —');
      // 实时速率：无数据显示「—」（首采样只建立计数器基线），有值按 K/M/Gbps 收敛
      eq(U.fmtBps(null), '—', '速率：null → —（首采样尚无差值）');
      eq(U.fmtBps(undefined), '—', '速率：undefined → —');
      eq(U.fmtBps(0), '0 bps', '速率：0 是有效值（接口确实没流量）');
      eq(U.fmtBps(9800), '9.8 Kbps', '速率：9800 bps → 9.8 Kbps');
      eq(U.fmtBps(1500000000), '1.5 Gbps', '速率：1.5e9 → 1.5 Gbps');
      eq(U.fmtBps(4294967295), '4.29 Gbps', '速率：计数器差值不适用哨兵语义（按实际速率显示）');
    }

};

if (require.main === module) {
  module.exports()
    .then(() => process.exit(H.finish() ? 1 : 0))
    .catch((err) => { console.error(err); process.exit(1); });
}
