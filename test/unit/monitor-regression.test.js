// @ts-check
/* NetTopo 分域测试：监控/备份/协议功能回归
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
  const { MonitorManager, sanitizeFilename } = /** @type {any} */ (require('../../js/monitor.js'));
  const { EventEmitter } = /** @type {any} */ (require('events'));

    console.log('== 回归：isValidImg 收紧与节点图标口径统一（R4/F-2②③） ==');
    {
      ok(U.isValidImg('data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg=='), '常规 PNG dataURL 通过');
      ok(U.isValidImg('data:image/JPEG;base64,/9j/4AAQ'), 'MIME 大小写不敏感');
      ok(!U.isValidImg('data:image/png;base64,QUFB" onerror="alert(1)'), '载荷体含引号等非法字符被拒（前缀穿透封死）');
      ok(!U.isValidImg('data:image/svg+xml;base64,PHN2Zy8+'), '类型图片不接受 svg（类型面走 innerHTML img）');
      ok(!U.isValidImg('data:image/png;base64,' + 'A'.repeat(1600 * 1024)), '超过长度上限拒绝');
      const g5 = U.sanitizeGraph([
        { id: 'n1', name: 'R1', type: 'router', x: 0, y: 0, icon: 'data:image/svg+xml;base64,PHN2Zy8+' },
        { id: 'n2', name: 'SW', type: 'switch', x: 0, y: 0, icon: 'data:image/png;base64,QUFB' },
        { id: 'n3', name: 'FW', type: 'firewall', x: 0, y: 0, icon: 'data:image/svg+xml;base64,QUFB" onload="x' },
        { id: 'n4', name: 'PC', type: 'pc', x: 0, y: 0, icon: 'server' }
      ], [], []);
      const ic = Object.fromEntries(g5.nodes.map(n => [n.id, n.icon]));
      ok(ic.n1 === 'data:image/svg+xml;base64,PHN2Zy8+', '节点图标 svg dataURL 保留（渲染走 image/href 安全上下文）');
      ok(ic.n2 === 'data:image/png;base64,QUFB', '节点图标 png dataURL 保留');
      ok(ic.n3 === '', '节点图标载荷含引号清除（与 isValidImg 同一口径）');
      ok(ic.n4 === 'server', '内置图标 key 保留');
    }

    console.log('== 回归：删除错误如实上报（R4/L-8） ==');
    {
      const os = /** @type {any} */ (require('os'));
      const { BackupStore } = /** @type {any} */ (require('../../js/backup-store.js'));
      const dir8 = fs.mkdtempSync(path.join(os.tmpdir(), 'nettopo-rm8-'));
      const store8 = new BackupStore(dir8);
      store8.save('A', 'manual'); store8.save('B', 'manual');
      const missing = store8.remove('备份_20990101_000000.nettopo');
      ok(missing.ok === false && /不存在/.test(missing.error), '删除不存在备份仍报「不存在」');
      const rma = store8.removeAll();
      ok(rma.ok === true && rma.removed === 2 && Array.isArray(rma.failed) && rma.failed.length === 0,
        'removeAll 成功路径返回 failed 明细数组（新增形状向后兼容）');
      rmTmp(dir8);
    }
    {
      // 确定性失败模拟：合法备份名处放同位名目录 → unlink 必失败（Linux EISDIR / Windows EPERM），
      // 断言错误如实携带码值而非谎报「不存在」
      const os = /** @type {any} */ (require('os'));
      const dir9 = fs.mkdtempSync(path.join(os.tmpdir(), 'nettopo-bk9-'));
      fs.mkdirSync(path.join(dir9, '备份_20990101_000000.nettopo'));
      const { BackupStore } = /** @type {any} */ (require('../../js/backup-store.js'));
      const store9 = new BackupStore(dir9);
      const rr = store9.remove('备份_20990101_000000.nettopo');
      ok(rr.ok === false && !/不存在/.test(rr.error), '删除失败的错误如实上报而非「不存在」（' + rr.error + '）');
      rmTmp(dir9);
    }

    /* ================= 回归（R4 审查修复项） ================= */
    console.log('== 回归：config-backup 目录穿越（R4/F-1） ==');
    {
      const os = /** @type {any} */ (require('os'));
      const cbDir = fs.mkdtempSync(path.join(os.tmpdir(), 'nettopo-cb-'));
      const { ConfigBackupStore } = /** @type {any} */ (require('../../js/config-backup.js'));
      const store = new ConfigBackupStore(cbDir);
      const rs = store.save('..', '..', 'sysname SW1\nreturn');
      ok(rs.ok === true, '.. 作为 device/host 仍可正常保存（不被误拒）');
      const written = path.join(cbDir, '_', '_', rs.name || '#');
      ok(fs.existsSync(written), '备份落在库内清洗后的占位目录 _/_（含 monitor.js 同款 ".." 剔除）');
      const walk = (dir) => fs.readdirSync(dir, { withFileTypes: true })
        .flatMap(e => e.isDirectory() ? walk(path.join(dir, e.name)) : [path.basename(e.name)]);
      const inLib = walk(cbDir).filter(n => /^cfg_\d{8}_\d{6}(_\d+)?\.cfg$/.test(n));
      ok(inLib.length === 1, '整库仅此一份备份，无库外落盘（旧实现会把 cfg 文件写到临时目录上级）');
      // R5：保留设备名多级扩展名（词干判定）——修复前 mkdirSync('nul.a.b') 在 Windows 静默失败
      const rn = store.save('nul.a.b', '1.2.3.4', 'sysname R1\nreturn');
      ok(rn.ok === true && fs.existsSync(path.join(cbDir, '_nul.a.b', '1.2.3.4', rn.name || '#')), '保留名设备目录加下划线前缀后可正常落盘（nul.a.b → _nul.a.b）');
      rmTmp(cbDir);
    }

    console.log('== 回归：负数 timeout 与 SSH 多字节撕裂（R4/L-1、L-2） ==');
    {
      const socks = [];
      const server = net.createServer((s) => { socks.push(s); s.on('error', () => {}); });
      await new Promise((res) => server.listen(0, '127.0.0.1', res));
      const mgr = new ShellManager();
      let threw = null, rr = null;
      try { rr = mgr.connect({ protocol: 'telnet', host: '127.0.0.1', port: server.address().port, timeout: -5 }); }
      catch (e) { threw = e; }
      ok(!threw && rr && rr.ok === true, 'Telnet 负数 timeout 不同步抛错（旧行为抛 ERR_OUT_OF_RANGE）');
      if (rr && rr.ok) mgr.close(rr.id);
      for (const s of socks) s.destroy();
      await new Promise((res) => server.close(res));
    }
    {
      const { Server } = /** @type {any} */ (require('ssh2'));
      const hostKey = fs.readFileSync(path.join(root, 'node_modules', 'ssh2', 'test', 'fixtures', 'ssh_host_rsa_key'));
      const socks = [];
      const server = new Server({ hostKeys: [hostKey] }, (client) => {
        client.on('error', () => {});
        client.on('authentication', (ctx) => ctx.accept());
        client.on('ready', () => {
          client.on('session', (accept) => {
            const sess = accept();
            sess.on('pty', (a, r2, info) => a());
            sess.on('shell', (acc) => {
              const st = acc();
              const b = Buffer.from('中文OK', 'utf8');
              st.write(b.slice(0, 1)); // 把首个多字节字符按字节撕裂
              setTimeout(() => st.write(b.slice(1)), 60);
            });
          });
        });
      });
      await new Promise((res) => server.listen(0, '127.0.0.1', res));
      const mgr = new ShellManager();
      const outs = [], statuses = [];
      mgr.on('output', (id, d) => outs.push(d));
      mgr.on('status', (id, info) => statuses.push(info));
      const r = mgr.connect({ protocol: 'ssh', host: '127.0.0.1', port: server.address().port, username: 'admin', password: 'secret' });
      await waitFor(() => statuses.some(s => s.state === 'fingerprint'), 4000);
      ok(mgr.trustFingerprint('127.0.0.1', true), 'SSH 指纹确认放行');
      await waitFor(() => outs.join('').includes('OK'), 4000);
      ok(outs.join('').includes('中文OK'), 'SSH 跨包多字节 UTF-8 正常（' + JSON.stringify(outs.join('')) + '）');
      ok(!outs.join('').includes('\uFFFD'), 'SSH 输出无替换符（旧实现 toString 撕裂半字符）');
      mgr.close(r.id);
      for (const s of socks) s.destroy();
      await new Promise((res) => server.close(res));
    }

    console.log('== 回归：NAWS 0xFF 双写转义与尺寸钳制（R4/F-3） ==');
    {
      const nawsData = [];
      const nawsSocks = [];
      const server = net.createServer((sock) => {
        nawsSocks.push(sock);
        sock.on('data', (d) => nawsData.push(d));
        sock.on('error', () => {});
        sock.write('\r\nOK\r\n> ');
      });
      await new Promise((res) => server.listen(0, '127.0.0.1', res));
      const mgr = new ShellManager();
      const outs = [];
      mgr.on('output', (id, d) => outs.push(d));
      const r = mgr.connect({ protocol: 'telnet', host: '127.0.0.1', port: server.address().port, cols: 80, rows: 255 });
      await waitFor(() => outs.join('').includes('> '), 3000);
      // rows=255：载荷低字节恰为 0xFF，必须双写（wire …00 FF FF… 后接 IAC SE）；旧实现少一个 FF 致服务端解协商错乱
      await waitFor(() => nawsData.some(b => b.includes(Buffer.from([255, 250, 31, 0, 80, 0, 255, 255, 255, 240]))), 3000);
      ok(nawsData.some(b => b.includes(Buffer.from([255, 250, 31, 0, 80, 0, 255, 255, 255, 240]))),
        'NAWS 载荷 0xFF 双写转义（rows=255）');
      mgr.resize(r.id, 70000, 30); // 上限钳制 65535（16 位语义），不再回绕
      await waitFor(() => nawsData.some(b => b.includes(Buffer.from([255, 250, 31, 255, 255, 255, 255, 0, 30, 255, 240]))), 3000);
      ok(nawsData.some(b => b.includes(Buffer.from([255, 250, 31, 255, 255, 255, 255, 0, 30, 255, 240]))),
        'resize 超上限钳制为 65535 且转义正确');
      mgr.close(r.id);
      for (const s of nawsSocks) s.destroy();
      await new Promise((res) => server.close(res));
    }

    // RFC 4256 数量契约（R4/L-3）：多提示服务器下应答数必须等于提示数、密码只进口令位
    {
      const { Server } = /** @type {any} */ (require('ssh2'));
      const hostKey = fs.readFileSync(path.join(root, 'node_modules', 'ssh2', 'test', 'fixtures', 'ssh_host_rsa_key'));
      const socks = [];
      /** @type {any} 服务端收到的 KI 应答（由认证回调写入） */
      let got = null;
      /** @type {boolean} 是否完成认证（由 ready 回调写入） */
      let connected = false;
      const server = new Server({ hostKeys: [hostKey] }, (client) => {
        client.on('error', () => {});
        client.on('authentication', (ctx) => {
          if (ctx.method === 'password') return ctx.reject(['keyboard-interactive']); // 引导客户端进入 KI 流程
          if (ctx.method !== 'keyboard-interactive') return ctx.reject();
          ctx.prompt(['Username: ', { prompt: 'Password: ', echo: false }], '', '', (answers) => {
            got = { n: answers.length, first: answers[0], second: answers[1] };
            if (answers.length === 2 && answers[0] === '' && answers[1] === 'secret') ctx.accept();
            else ctx.reject();
          });
        });
        client.on('ready', () => { connected = true; client.end(); });
      });
      await new Promise((res) => server.listen(0, '127.0.0.1', res));
      const mgr = new ShellManager();
      const statuses = [], ends = [];
      mgr.on('status', (id, info) => statuses.push(info));
      mgr.on('end', (id, reason) => ends.push(reason));
      const r = mgr.connect({ protocol: 'ssh', host: '127.0.0.1', port: server.address().port, username: 'user1', password: 'secret' });
      await waitFor(() => statuses.some(s => s.state === 'fingerprint'), 4000);
      ok(mgr.trustFingerprint('127.0.0.1', true), 'KI 测试指纹确认放行');
      await waitFor(() => connected || ends.length, 6000);
      ok(connected, '双提示 keyboard-interactive 认证成功（旧实现固定回 1 个应答必败）');
      ok(got !== null && got.n === 2 && got.first === '' && got.second === 'secret',
        '应答数==提示数且密码只进 Password 位（' + JSON.stringify(got) + '）');
      mgr.close(r.id);
      for (const s of socks) s.destroy();
      await new Promise((res) => server.close(res));
    }

    // SSH 公钥认证（R4 新功能）：PKCS#8 私钥完成认证（服务端仅放行 publickey）
    {
      const { generateKeyPairSync } = /** @type {any} */ (require('crypto'));
      const { privateKey: privPem } = generateKeyPairSync('rsa', {
        modulusLength: 2048,
        publicKeyEncoding: { type: 'spki', format: 'pem' },
        privateKeyEncoding: { type: 'pkcs1', format: 'pem' } // PKCS#1（ssh2 1.17 对 Node 生成的 PKCS#8 解析不支持）
      });
      const { Server } = /** @type {any} */ (require('ssh2'));
      const hostKey = fs.readFileSync(path.join(root, 'node_modules', 'ssh2', 'test', 'fixtures', 'ssh_host_rsa_key'));
      const socks = [];
      const server = new Server({ hostKeys: [hostKey] }, (client) => {
        client.on('error', () => {});
        client.on('authentication', (ctx) => {
          if (ctx.method === 'publickey') return ctx.accept();
          ctx.reject(); // 密码/keyboard-interactive 一律拒绝：证明走的是公钥
        });
        client.on('ready', () => {
          client.on('session', (accept) => {
            const sess = accept();
            sess.on('pty', (a, r2, info) => a());
            sess.on('shell', (acc) => { acc().write('PUBKEY-OK\r\n'); });
          });
        });
      });
      await new Promise((res) => server.listen(0, '127.0.0.1', res));
      const mgr = new ShellManager();
      const outs = [], statuses = [];
      mgr.on('output', (id, d) => outs.push(d));
      mgr.on('status', (id, info) => statuses.push(info));
      const r = mgr.connect({ protocol: 'ssh', host: '127.0.0.1', port: server.address().port, username: 'ops', privateKey: privPem });
      await waitFor(() => statuses.some(s => s.state === 'fingerprint'), 4000);
      ok(mgr.trustFingerprint('127.0.0.1', true), '公钥测试指纹确认放行');
      await waitFor(() => outs.join('').includes('PUBKEY-OK'), 5000);
      ok(outs.join('').includes('PUBKEY-OK'), 'SSH 私钥（PKCS#1 PEM）认证成功建立会话');
      ok(!statuses.some(s => s.state === 'error'), '私钥认证过程无错误状态');
      mgr.close(r.id);
      for (const s of socks) s.destroy();
      await new Promise((res) => server.close(res));
    }

    // 监控私钥链路：start 接受私钥参数且 status() 不泄露机密字段
    {
      const os = /** @type {any} */ (require('os'));
      const tmpM = fs.mkdtempSync(path.join(os.tmpdir(), 'nettopo-mon-'));
      const { MonitorManager } = /** @type {any} */ (require('../../js/monitor.js'));
      const mm = new MonitorManager(new ShellManager(), tmpM, path.join(tmpM, 'trust.json'));
      const rs = mm.start({
        key: 'devA@10.255.255.1', deviceId: 'devA', name: 'devA',
        protocol: 'ssh', host: '10.255.255.1', port: 22, commands: ['display version'],
        password: 'pw1', privateKey: '-----BEGIN TEST KEY-----', keyPassphrase: 'topsecret'
      });
      ok(rs.ok === true, '监控任务接受私钥/口令参数');
      const items = mm.status();
      const it = items[0] || {};
      ok(items.length === 1, '任务已登记');
      ok(!('privateKey' in it) && !('password' in it) && !('keyPassphrase' in it),
        'status() 不输出 password/privateKey/keyPassphrase 字段');
      mm.stopAll();
      rmTmp(tmpM);
    }

    // 资产清单行构建（R4 新功能）
    console.log('== 回归：资产清单行构建（新功能） ==');    {
      const nodes = [
        { id: 'n1', name: '核心-R1', type: 'router', mgmt: '10.0.0.1', note: '出口' },
        { id: 'n2', name: '接入-SW1', type: 'switch', mgmt: '10.0.0.2', mgmts: ['10.0.0.2', '192.168.1.2'], note: '' }
      ];
      const mon = { n1: { state: 'monitoring', text: '监控中：10.0.0.1:22（SSH）' } };
      const bk = { '核心-R1': { lastAt: Date.now(), count: 3 } };
      const rows = U.buildInventoryRows(nodes, mon, bk);
      ok(rows[0].join(',') === '设备名,类型,管理地址,设备型号,软件版本,备注,监控状态,最近配置备份,备份份数,责任人,部门,资产编号,维保到期,机柜,U 位',
        '表头完整（含型号/软件版本列 + 6 个自定义字段列）');
      ok(rows[1][0] === '核心-R1' && rows[1][1] === '路由器', '内置类型中文标签');
      ok(rows[1][2] === '10.0.0.1' && rows[1][6].indexOf('监控中') === 0, '管理地址与监控状态取值');
      ok(/^\d{8}_\d{4}$/.test(rows[1][7]) && rows[1][8] === '3', '最近备份时间与份数');
      ok(rows[2][2] === '10.0.0.2 / 192.168.1.2', '多管理口斜杠连接');
      ok(rows[2][6] === '未监控', '无监控状态设备回退「未监控」');
      ok(U.buildInventoryRows(null, null, null)[0].length === 15, '空入参不抛错仅表头（9 基础列 + 6 自定义列）');
    }

    // 本批新功能：直角布线几何 / 工程口令加密 / SNMP 编解码 / 备份自动合规巡检
    console.log('== 回归：直角布线几何（新功能） ==');
    {
      const nodes = [
        { id: 'a', name: 'A', type: 'router', x: 0, y: 0, w: 160, h: 56 },
        { id: 'b', name: 'B', type: 'switch', x: 500, y: 300, w: 160, h: 56 }
      ];
      const links = [{ id: 'l1', a: 'a', b: 'b', aIf: 'GE0/0/1', aIp: '10.0.0.1', bIf: 'GE0/0/2', bIp: '10.0.0.2', bw: '1000' }];
      const straight = U.linkGeom(nodes, links);
      ok(!straight.l1.pts && straight.l1.x1 != null, '默认直线模式无 pts');
      const ortho = U.linkGeom(nodes, links, { ortho: true });
      ok(Array.isArray(ortho.l1.pts) && ortho.l1.pts.length === 4, '直角模式产出 4 点折线');
      const p = ortho.l1.pts;
      ok(p[0][1] === p[1][1] && p[1][0] === p[2][0] && p[2][1] === p[3][1], '折线为正交（横-竖-横三段）');
      ok(p[0][0] === straight.l1.x1 && p[3][0] === straight.l1.x2, '端点与直线模式一致');
      const same = U.linkGeom(
        [{ id: 'a', name: 'A', type: 'router', x: 0, y: 0, w: 160, h: 56 }, { id: 'b', name: 'B', type: 'switch', x: 500, y: 0, w: 160, h: 56 }],
        [{ id: 'l1', a: 'a', b: 'b' }], { ortho: true });
      ok(!same.l1.pts, '等高设备退化为直线（pts=null）');
    }

    console.log('== 回归：工程口令加解密（新功能） ==');
    {
      ok(U.isProjectCryptoAvailable() === true, 'Node webcrypto 可用（沙箱注入）');
      const secret = JSON.stringify({ app: 'NetTopo', nodes: [{ id: 'n1', name: '机密拓扑' }] });
      const env = await U.encryptProjectText(secret, '口令123');
      const envObj = JSON.parse(env);
      ok(envObj.app === 'NetTopo-Enc' && envObj.v === 1 && !!envObj.ct && !!envObj.salt && !!envObj.iv, '信封格式正确（NetTopo-Enc）');
      ok(env.indexOf('机密拓扑') < 0, '密文中不含明文');
      const back = await U.decryptProjectText(env, '口令123');
      eq(back, secret, '正确口令解密还原');
      let threw = false;
      try { await U.decryptProjectText(env, '错口令'); } catch (e) { threw = true; }
      ok(threw === true, '错误口令解密抛错');
      threw = false;
      try { await U.decryptProjectText('{"app":"NetTopo"}', 'x'); } catch (e) { threw = true; }
      ok(threw === true, '非加密工程被拒绝');
    }

    console.log('== 回归：SNMP v2c 编解码（新功能） ==');
    {
      const { snmpGet, extractVersion, OID_SYSDESCR } = /** @type {any} */ (require('../../js/monitor.js'));
      const dgram = /** @type {any} */ (require('dgram'));
      const agent = dgram.createSocket('udp4');
      agent.on('message', (msg, rinfo) => {
        const tlv = (tag, body) => Buffer.concat([Buffer.from([tag, body.length]), body]);
        const val = Buffer.from('Huawei Versatile Routing Platform Software VRP (R) software V300R019 Version 8.180', 'utf8');
        const vb = tlv(0x30, Buffer.concat([tlv(0x06, Buffer.from([43, 6, 1, 2, 1, 1, 1, 0])), tlv(0x04, val)]));
        // 回显请求的 request-id（真实 agent 行为；响应按 rid/community 校验，不匹配的抢答包被丢弃）
        const rd = (buf, p) => ({ body: buf.subarray(p + 2, p + 2 + buf[p + 1]), next: p + 2 + buf[p + 1] });
        const top = rd(msg, 0);
        const f2 = rd(top.body, rd(top.body, 0).next); // community（version 之后）
        const reqRid = rd(rd(top.body, f2.next).body, 0).body; // PDU 首字段 = request-id
        const pduBody = Buffer.concat([tlv(0x02, reqRid), tlv(0x02, Buffer.from([0])), tlv(0x02, Buffer.from([0])), tlv(0x30, vb)]);
        const resp = tlv(0x30, Buffer.concat([tlv(0x02, Buffer.from([1])), tlv(0x04, Buffer.from('public')), tlv(0xa2, pduBody)]));
        agent.send(resp, rinfo.port, rinfo.address);
      });
      await new Promise((res) => agent.bind(0, '127.0.0.1', res));
      const r = await snmpGet('127.0.0.1', 'public', [OID_SYSDESCR], 2000, agent.address().port);
      ok(r.ok === true, 'SNMP GET 收到 mock agent 响应');
      const vb0 = (r.varbinds || [])[0] || {};
      ok(vb0.oid === OID_SYSDESCR, '响应 OID 正确解码（' + vb0.oid + '）');
      ok(String(vb0.value).indexOf('Huawei') === 0, 'OCTET STRING 值解码正确');
      ok(extractVersion(String(vb0.value)) === '8.180', 'sysDescr 启发式提取版本（华为 Version 8.180）');
      ok(extractVersion('Huawei Versatile Routing Platform Software VRP (R) software, Version 8.180 (S5735-H48UM V300R019C00SPC500)') === '8.180', '真实华为 sysDescr 格式提取');
      ok(extractVersion('Cisco IOS Software, Version 15.2(4)M') === '15.2(4)M', '思科 IOS 版本提取');
      const r2 = await snmpGet('127.0.0.1', 'public', [OID_SYSDESCR], 250, agent.address().port + 7);
      ok(r2.ok === false, '无响应端口超时返回失败');
      agent.close();
    }

    console.log('== 回归：SNMP v2c request-id 编码（正数高位补零） ==');
    {
      const { snmpGet, OID_SYSDESCR } = /** @type {any} */ (require('../../js/monitor.js'));
      const dgram = /** @type {any} */ (require('dgram'));
      const captured = [];
      const agent = dgram.createSocket('udp4');
      agent.on('message', (msg) => captured.push(msg));
      await new Promise((res) => agent.bind(0, '127.0.0.1', res));
      // 强制 rid 落在 0x8000~0xFFFF 高位区间（salt=1,seq=2 → 0x8002）：
      // 此前 berInt 缺前导零会把 32770 编码成 02 02 80 02（补码解读为 -32766，协议值错误）
      snmpGet._salt = 1; snmpGet._rid = 1;
      await snmpGet('127.0.0.1', 'public', [OID_SYSDESCR], 300, agent.address().port);
      ok(captured.length === 1, 'v2c 请求已捕获（mock agent 不应答，仅录包）');
      // 报文内唯一的 3 字节 INTEGER 是 request-id（version/error-status/error-index 均为 1 字节）
      ok(captured[0].includes(Buffer.from([0x02, 0x03, 0x00, 0x80, 0x02])), 'v2c request-id=0x8002 编码补前导零（02 03 00 80 02）');
      ok(!captured[0].includes(Buffer.from([0x02, 0x02, 0x80, 0x02])), 'v2c request-id 不再产出负补码形态（02 02 80 02）');
      snmpGet._salt = null; // 恢复随机盐：后续测试（防伪造抢答等）不受固定 rid 影响
      agent.close();
    }

    console.log('== 回归：SNMP 响应 rid/community 校验（防伪造抢答） ==');
    {
      const { snmpGet, snmpResponseMeta, OID_SYSDESCR } = /** @type {any} */ (require('../../js/monitor.js'));
      const dgram = /** @type {any} */ (require('dgram'));
      const tlv = (tag, body) => Buffer.concat([Buffer.from([tag, body.length]), body]);
      const val = Buffer.from('fake-agent', 'utf8');
      const vb = tlv(0x30, Buffer.concat([tlv(0x06, Buffer.from([43, 6, 1, 2, 1, 1, 1, 0])), tlv(0x04, val)]));
      const mkResp = (ridBytes, community) => tlv(0x30, Buffer.concat([
        tlv(0x02, Buffer.from([1])),
        tlv(0x04, Buffer.from(community, 'utf8')),
        tlv(0xa2, Buffer.concat([tlv(0x02, ridBytes), tlv(0x02, Buffer.from([0])), tlv(0x02, Buffer.from([0])), tlv(0x30, vb)]))
      ]));
      // 响应元数据提取
      const meta = snmpResponseMeta(mkResp(Buffer.from([7]), 'public'));
      ok(!!meta && meta.rid === 7 && meta.community === 'public', 'snmpResponseMeta 提取 rid/community');
      ok(snmpResponseMeta(Buffer.from('junk')) === null, '非 SNMP 报文返回 null');
      // 伪造抢答：rid 或 community 不匹配的响应被丢弃，等待真实响应直至超时
      const evil = dgram.createSocket('udp4');
      evil.on('message', (msg, rinfo) => {
        evil.send(mkResp(Buffer.from([9]), 'public'), rinfo.port, rinfo.address); // rid 不匹配
        evil.send(mkResp(Buffer.from([1]), 'hacker'), rinfo.port, rinfo.address); // community 不匹配
      });
      await new Promise((res) => evil.bind(0, '127.0.0.1', res));
      const rBad = await snmpGet('127.0.0.1', 'public', [OID_SYSDESCR], 400, evil.address().port);
      ok(rBad.ok === false, 'rid/community 不匹配的伪造响应被拒收');
      evil.close();
      // 正确回显 rid/community 的响应被采信
      const good = dgram.createSocket('udp4');
      good.on('message', (msg, rinfo) => {
        const rd = (buf, p) => ({ body: buf.subarray(p + 2, p + 2 + buf[p + 1]), next: p + 2 + buf[p + 1] });
        const top = rd(msg, 0);
        const f2 = rd(top.body, rd(top.body, 0).next); // community（version 之后）
        const reqRid = rd(rd(top.body, f2.next).body, 0).body; // PDU 首字段 = request-id
        good.send(mkResp(reqRid, 'public'), rinfo.port, rinfo.address);
      });
      await new Promise((res) => good.bind(0, '127.0.0.1', res));
      const rGood = await snmpGet('127.0.0.1', 'public', [OID_SYSDESCR], 2000, good.address().port);
      ok(rGood.ok === true && String((rGood.varbinds || [])[0].value) === 'fake-agent', 'rid/community 匹配的真实响应被采信');
      good.close();
    }

    console.log('== 回归：备份自动合规巡检与 sysinfo（新功能） ==');
    {
      const os = /** @type {any} */ (require('os'));
      const { MonitorManager, compileComplianceRules, runCompliance } = /** @type {any} */ (require('../../js/monitor.js'));
      const rules = compileComplianceRules([{ id: 'r1', name: '必须NTP', pattern: 'ntp', negate: false }, { id: 'r2', name: '禁Telnet', pattern: 'telnet server enable', negate: true }]);
      ok(rules.length === 2 && typeof rules[0].re.test === 'function', '主进程侧规则编译可用');
      ok(compileComplianceRules([{ id: 'bad', name: '灾难回溯', pattern: '(a+)+$' }, { id: 'r1', name: 'NTP', pattern: 'ntp' }]).length === 1, '主进程侧嵌套量词规则同样被启发式拒绝');
      const rep = runCompliance('ntp-service unicast-server 1.1.1.1\n#\ntelnet server enable', rules);
      ok(rep.failed === 1 && rep.results[1].pass === false, '主进程侧检查口径与渲染层一致');
      const tmpC = fs.mkdtempSync(path.join(os.tmpdir(), 'nettopo-cmp-'));
      const { EventEmitter } = /** @type {any} */ (require('events'));
      const stubShell = new EventEmitter();
      stubShell.connect = (opts) => { stubShell.lastConnect = opts; return { ok: true, id: 'x9' }; };
      stubShell.write = () => {}; stubShell.close = () => {}; stubShell.trustFingerprint = () => true;
      const mm = new MonitorManager(stubShell, tmpC, path.join(tmpC, 't.json'));
      const comps = [], sys = [];
      mm.on('compliance', (info) => comps.push(info));
      mm.on('sysinfo', (info) => sys.push(info));
      const rs = mm.start({
        key: 'd1@10.9.9.9', deviceId: 'd1', name: 'd1', protocol: 'ssh', host: '10.9.9.9', port: 22,
        commands: ['display version'], password: 'p',
        backup: { enabled: true, command: 'display current-configuration', compliance: { enabled: true, rules: [{ id: 'r1', name: '必须NTP', pattern: 'ntp', negate: false }, { id: 'r2', name: '禁Telnet', pattern: 'telnet server enable', negate: true }] } },
        sysinfo: { enabled: true, community: 'pub1' }
      });
      ok(rs.ok === true, '任务接受合规/SNMP 参数');
      const jobC = mm.jobs.get('d1@10.9.9.9');
      await mm._runCompliance(jobC, jobC.gen, 'telnet server enable\n#'); // 巡检经 RegexLab 工作线程执行（异步）
      ok(comps.length === 1 && comps[0].ok === false && comps[0].failed === 2 && comps[0].total === 2,
        '合规巡检违规触发事件（必须NTP 缺失 + 禁Telnet 命中，failed=2）');
      ok(comps[0].items[0].name === '必须NTP' && comps[0].items[0].line === '未找到匹配行'
        && comps[0].items[1].name === '禁Telnet' && comps[0].items[1].line === 'telnet server enable',
        '违规项携带规则名与命中行/说明');
      const it = mm.status()[0] || {};
      ok(it.compliance && it.compliance.failed === 2 && it.compliance.total === 2, 'status() 携带合规概要（failed/total）');
      mm._fetchSysInfo(jobC, jobC.gen);
      await new Promise((res) => setTimeout(res, 300));
      ok(sys.length === 0, '无 SNMP agent 时识别静默不广播（不抛错）');
      // 回归：识别 GET 必须采用任务的自定义 snmpPort（实测发现漏传端口导致识别永远打默认 161）
      const dg = /** @type {any} */ (require('dgram'));
      const sysAgent = dg.createSocket('udp4');
      const tlvS = (tag, body) => Buffer.concat([Buffer.from([tag, body.length]), body]);
      sysAgent.on('message', (msg, rinfo) => {
        const rd = (buf, p) => ({ body: buf.subarray(p + 2, p + 2 + buf[p + 1]), next: p + 2 + buf[p + 1] });
        const top = rd(msg, 0);
        const f2 = rd(top.body, rd(top.body, 0).next);
        const reqRid = rd(rd(top.body, f2.next).body, 0).body;
        const val = Buffer.from('Linux ffr 6.8.0-generic #1 SMP net-snmp', 'utf8');
        const vb = tlvS(0x30, Buffer.concat([tlvS(0x06, Buffer.from([43, 6, 1, 2, 1, 1, 1, 0])), tlvS(0x04, val)]));
        const pduBody = Buffer.concat([tlvS(0x02, reqRid), tlvS(0x02, Buffer.from([0])), tlvS(0x02, Buffer.from([0])), tlvS(0x30, vb)]);
        sysAgent.send(tlvS(0x30, Buffer.concat([tlvS(0x02, Buffer.from([1])), tlvS(0x04, Buffer.from('pub9')), tlvS(0xa2, pduBody)])), rinfo.port, rinfo.address);
      });
      await new Promise((res) => sysAgent.bind(0, '127.0.0.1', res));
      const rs2 = mm.start({
        key: 'd2@127.0.0.1', deviceId: 'd2', name: 'd2', protocol: 'ssh', host: '127.0.0.1', port: 22,
        commands: ['display version'], password: 'p',
        sysinfo: { enabled: true, community: 'pub9', snmpPort: sysAgent.address().port }
      });
      ok(rs2.ok === true, '自定义 snmpPort 任务接受');
      const jobD = mm.jobs.get('d2@127.0.0.1');
      mm._fetchSysInfo(jobD, jobD.gen);
      await new Promise((res) => setTimeout(res, 500));
      ok(sys.length === 1 && /Linux ffr/.test(sys[0].descr || ''), '识别 GET 走任务自定义 snmpPort（真实设备实测回归）');
      sysAgent.close();
      mm.stopAll();
      rmTmp(tmpC);
    }

    /* ---------- 回归：输出关键字告警的预算截断（实测发现：小输出场景告警永不触发） ---------- */
    console.log('== 回归：输出关键字告警预算截断 ==');
    {
      const os = /** @type {any} */ (require('os'));
      const { EventEmitter } = /** @type {any} */ (require('events'));
      const stub2 = new EventEmitter();
      stub2.connect = () => ({ ok: true, id: 'x' }); stub2.write = () => {}; stub2.close = () => {}; stub2.trustFingerprint = () => true;
      const tmpA = fs.mkdtempSync(path.join(os.tmpdir(), 'nettopo-alert-'));
      const mm2 = new MonitorManager(stub2, tmpA, path.join(tmpA, 't.json'));
      const events = [];
      mm2.on('alert', (i) => events.push(i));
      mm2.start({ key: 'a@h', deviceId: 'a', name: 'a', protocol: 'ssh', host: '1.2.3.4', port: 22, commands: ['echo x'], alerts: [{ pattern: 'ffr-alarm', note: 't' }] });
      const job = mm2.jobs.get('a@h');
      job._alertPending.push('ffr-alarm-heartbeat-CPU-high');
      await mm2._checkAlerts(job);
      await new Promise((res) => setTimeout(res, 600));
      ok(events.some(e => e.matched === true && /ffr-alarm-heartbeat/.test(e.matchedText || '')), '关键字告警：预算内小输出触发告警事件（实测回归）');
      mm2.start({ key: 'b@h', deviceId: 'b', name: 'b', protocol: 'ssh', host: '1.2.3.4', port: 22, commands: ['echo x'], alerts: [{ pattern: 'ffr-tail', note: 't' }] });
      const job2 = mm2.jobs.get('b@h');
      for (let i = 0; i < 1200; i++) job2._alertPending.push('x'.repeat(100));
      job2._alertPending.push('final ffr-tail hit');
      await mm2._checkAlerts(job2);
      await new Promise((res) => setTimeout(res, 600));
      ok(events.some(e => e.matched === true && /ffr-tail/.test(e.matchedText || '')), '关键字告警：超预算时丢最旧保留最新命中行');
      // 触发路径（真机回归）：普通监控任务（非"仅读取"）的输出到达后应即在去抖窗口内检到命中，
      // 而不是等下一个周期——周期检查点在「命令下发结束」那一刻，真机（华为 S6700）输出要 ~1s 才回来，
      // 于是首轮永远检不到、命中要等 next cycle（intervalSec 大时延迟可达一小时）
      mm2.start({ key: 'c@h', deviceId: 'c', name: 'c', protocol: 'ssh', host: '1.2.3.4', port: 22, commands: ['echo x'], alerts: [{ pattern: 'realdev-hit', note: 't' }] });
      const job3 = mm2.jobs.get('c@h');
      mm2._bySid.set('sx3', job3.key);
      const evBefore = events.length;
      mm2._onOutput('sx3', 'banner\r\nrealdev-hit cpu 95%\r\n');
      await new Promise((res) => setTimeout(res, 900));
      ok(events.length > evBefore && events.some(e => e.matched === true && /realdev-hit/.test(e.matchedText || '')),
        '关键字告警：普通任务输出到达后即在去抖窗口内触发（真机回归：此前要等下一个周期）');
      mm2.stopAll();
      rmTmp(tmpA);
    }

    // 配置合规基线引擎（新功能）
    console.log('== 回归：配置合规基线引擎（新功能） ==');
    {
      const rules = U.cleanComplianceRules([
        { id: 'r1', name: '必须NTP', pattern: 'ntp', negate: false },
        { id: 'bad', name: '非法正则', pattern: '(', negate: false },
        { id: 'r1', name: '重复id', pattern: 'x' },
        { name: '缺id', pattern: 'x' },
        { id: 'r2', name: '禁Telnet', pattern: 'telnet server enable', negate: true }
      ]);
      ok(rules.length === 2, '非法正则/重复id/缺id 规则被清洗（' + rules.length + ' 条）');
      ok(rules.every(r => typeof (r.re && r.re.test) === 'function'), '规则编译为正则');
      const rep = U.checkCompliance('ntp-service unicast-server 1.1.1.1\ntelnet server enable\n#', rules);
      const byId = Object.fromEntries(rep.results.map(r => [r.id, r]));
      ok(byId.r1.pass === true && byId.r1.lines[0].includes('ntp-service'), '必须类规则命中即通过并携带行');
      ok(byId.r2.pass === false && byId.r2.lines[0].includes('telnet server enable'), '禁止类规则命中即违规并携带行');
      const rep2 = U.checkCompliance('sysname SW1\n#', rules);
      ok(rep2.results.find(r => r.id === 'r1').pass === false, '必须类规则缺失即违规');
      ok(rep2.results.find(r => r.id === 'r2').pass === true, '禁止类规则无命中即通过');
      const defs = U.loadComplianceRules();
      ok(defs.length >= 5 && defs.every(r => r.re), '默认规则加载可用（' + defs.length + ' 条）');
      U.saveComplianceRules(defs);
      ok(U.complianceRules.length === defs.length, '规则保存后内存一致');
      U.saveComplianceRules([{ id: 'x1', name: '启用', pattern: 'x', enabled: true }, { id: 'x2', name: '停用', pattern: 'y', enabled: false }]);
      const rep3 = U.checkCompliance('x\ny\n', U.complianceRules);
      ok(rep3.results.length === 1 && rep3.results[0].id === 'x1', '停用规则不参与检查');
      U.saveComplianceRules(U.COMPLIANCE_DEFAULT_RULES); // 还原默认，避免污染后续用例
    }

    // 合规默认规则包扩充（分组 + undo/no 误报排除）
    console.log('== 回归：合规默认规则包扩充（分组 + undo/no 误报排除） ==');
    {
      const defs = U.cleanComplianceRules(U.COMPLIANCE_DEFAULT_RULES);
      ok(defs.length >= 10, '默认规则扩充到 ≥10 条（' + defs.length + ' 条）');
      ok(defs.every(r => typeof r.group === 'string' && r.group), '每条默认规则都带分组');
      ok(new Set(defs.map(r => r.group)).size >= 4, '分组 ≥4 类（时间/日志/认证/服务/路由）');
      ok(new Set(defs.map(r => r.id)).size === defs.length, '规则 id 无重复');
      const telnet = defs.find(r => r.id === 'telnet');
      ok(!!telnet && telnet.negate, 'Telnet 禁止规则存在且为禁止类');
      ok(U.checkCompliance('undo telnet server enable\n#', [telnet]).results[0].pass === true, 'undo telnet server enable（已关闭）不误报');
      ok(U.checkCompliance('telnet server enable\n#', [telnet]).results[0].pass === false, 'telnet server enable 仍判违规');
      ok(U.checkCompliance('stelnet server enable\n#', [telnet]).results[0].pass === true, 'stelnet server enable（SSH 开启）不误报');
      ok(U.checkCompliance('transport input none\n#', [telnet]).results[0].pass === true, 'transport input none（仅 SSH）不误报');
      const http = defs.find(r => r.id === 'http');
      ok(!!http && U.checkCompliance('interface GigabitEthernet0/0/1\n no ip http server\n#', [http]).results[0].pass === true, '缩进 no ip http server 不误报');
      ok(U.checkCompliance(' ip http server\n#', [http]).results[0].pass === false, '缩进 ip http server 仍判违规');
      ok(U.checkCompliance(' ip http secure-server\n#', [http]).results[0].pass === true, 'ip http secure-server（HTTPS）不误报');
      const snmp = defs.find(r => r.id === 'snmpv2');
      ok(!!snmp && U.checkCompliance('undo snmp-agent community read abc\n#', [snmp]).results[0].pass === true, 'undo snmp-agent community 不误报');
      ok(U.checkCompliance('snmp-agent community read cipher %^%#abc\n#', [snmp]).results[0].pass === false, 'snmp-agent community 仍判违规');
      // transport input / protocol inbound 混合词序与 all（此前 transport input ssh telnet 漏报）
      ok(U.checkCompliance('transport input ssh telnet\n#', [telnet]).results[0].pass === false, 'transport input ssh telnet（混合词序）判违规');
      ok(U.checkCompliance('transport input all\n#', [telnet]).results[0].pass === false, 'transport input all 判违规');
      ok(U.checkCompliance('protocol inbound all\n#', [telnet]).results[0].pass === false, 'protocol inbound all 判违规');
      ok(U.checkCompliance('transport input ssh\n#', [telnet]).results[0].pass === true, 'transport input ssh 不误报');
      // 灾难性回溯规则被启发式拒绝（其余规则不受影响）
      const redos = U.cleanComplianceRules([{ id: 'bad', name: '灾难回溯', pattern: '(a+)+$' }, { id: 'ok1', name: '正常', pattern: 'ntp' }]);
      ok(redos.length === 1 && redos[0].id === 'ok1', '嵌套量词规则被启发式拒绝');
      const saved = U.saveComplianceRules(U.COMPLIANCE_DEFAULT_RULES);
      ok(saved.every(r => r.group) && saved.find(r => r.id === 'ntp').group === '时间同步', '分组字段随规则保存保留');
    }

    // 合规模板包（内置多套）与自定义模板（多套保存、按需加载）
    console.log('== 回归：合规模板包与自定义模板（新功能） ==');
    {
      // 内置模板包：数量 / 规则可编译 / id 无重复
      ok(Array.isArray(U.COMPLIANCE_PACKS) && U.COMPLIANCE_PACKS.length >= 4, '内置模板 ≥4 套（' + (U.COMPLIANCE_PACKS || []).length + ' 套）');
      for (const p of U.COMPLIANCE_PACKS) {
        const cleaned = U.cleanComplianceRules(p.rules);
        ok(cleaned.length >= 5 && cleaned.every(r => r.re), '模板「' + p.name + '」≥5 条且全部可编译（' + cleaned.length + ' 条）');
        ok(new Set(cleaned.map(r => r.id)).size === cleaned.length, '模板「' + p.name + '」规则 id 无重复');
      }
      // 厂家模板按命令风格判定：华为配置过华为模板、思科配置过思科模板
      const hwPack = U.COMPLIANCE_PACKS.find(p => p.key === 'huawei');
      const hwCfg = [
        'ntp-service unicast-server 1.1.1.1',
        'info-center loghost 10.1.1.1',
        'aaa',
        ' password-policy',
        'user-interface vty 0 4',
        ' idle-timeout 5 0',
        ' acl 2001 inbound',
        'stelnet server enable',
        'ip route-static 0.0.0.0 0.0.0.0 10.0.0.254',
        '#'
      ].join('\n');
      const hwRep = U.checkCompliance(hwCfg, U.cleanComplianceRules(hwPack.rules));
      eq(hwRep.failed, 0, '华为模板对合规华为配置 0 违规（' + hwRep.passed + ' 项通过）');
      const badHw = U.checkCompliance('telnet server enable\nsnmp-agent community read public\n#', U.cleanComplianceRules(hwPack.rules));
      ok(badHw.failed >= 2, '华为模板对 Telnet/SNMPv2c 开启判违规（' + badHw.failed + ' 项）');
      const ciPack = U.COMPLIANCE_PACKS.find(p => p.key === 'cisco');
      const ciCfg = [
        'ntp server 1.1.1.1',
        'logging 10.1.1.2',
        'aaa new-model',
        'security passwords min-length 8',
        'banner motd #Authorized Only#',
        'line vty 0 4',
        ' exec-timeout 5 0',
        ' access-class 99 in',
        ' transport input ssh',
        'ip route 0.0.0.0 0.0.0.0 10.0.0.254',
        '#'
      ].join('\n');
      const ciRep = U.checkCompliance(ciCfg, U.cleanComplianceRules(ciPack.rules));
      eq(ciRep.failed, 0, '思科模板对合规思科配置 0 违规（' + ciRep.passed + ' 项通过）');
      const noTelnetCi = U.checkCompliance('line vty 0 4\n no transport input telnet\n#', U.cleanComplianceRules(ciPack.rules));
      ok(noTelnetCi.results.find(r => r.id === 'ci-telnet').pass === true, '思科模板：no transport input telnet 不误报');
      // 接入层模板：无默认路由/VTY ACL 的接入交换机不误报
      const acPack = U.COMPLIANCE_PACKS.find(p => p.key === 'access');
      const acCfg = 'ntp-service unicast-server 1.1.1.1\ninfo-center loghost 10.1.1.1\naaa\n idle-timeout 5 0\n password-policy\n#';
      eq(U.checkCompliance(acCfg, U.cleanComplianceRules(acPack.rules)).failed, 0, '接入层模板不要求默认路由/VTY ACL');
      // 默认模板与「恢复默认规则」同源
      const defPack = U.COMPLIANCE_PACKS.find(p => p.key === 'default');
      eq(U.cleanComplianceRules(defPack.rules).length, U.cleanComplianceRules(U.COMPLIANCE_DEFAULT_RULES).length, 'default 模板与默认规则同源');
      // 自定义模板：多套保存 / 同名覆盖 / 存储 / 删除（vm 沙箱 localStorage 回环）
      const savedLS = sandbox.localStorage;
      sandbox.localStorage = {
        store: {},
        getItem(k) { return this.store[k] != null ? this.store[k] : null; },
        setItem(k, v) { this.store[k] = String(v); }
      };
      U.complianceTemplates = [];
      U.saveComplianceTemplate('等保-2026', U.COMPLIANCE_PACKS[0].rules);
      U.saveComplianceTemplate('核心层基线', U.COMPLIANCE_PACKS[1].rules);
      U.saveComplianceTemplate('等保-2026', U.COMPLIANCE_PACKS[2].rules); // 同名覆盖
      let arr = U.loadComplianceTemplates();
      eq(arr.length, 2, '同名覆盖 + 多套共存（' + arr.length + ' 套）');
      const t1 = arr.find(t => t.name === '等保-2026');
      eq(t1.rules.length, U.cleanComplianceRules(U.COMPLIANCE_PACKS[2].rules).length, '同名覆盖取最新规则');
      ok(t1.rules.every(r => !r.re), '模板存储不含编译后 re');
      // 空名 / 无有效规则不落模板
      U.saveComplianceTemplate('   ', []);
      U.saveComplianceTemplate('bad', [{ id: 'x', name: '坏正则', pattern: '(' }]);
      eq(U.loadComplianceTemplates().length, 2, '空名/无有效规则的模板被拒');
      // 超长名称截断到 32
      U.saveComplianceTemplate('x'.repeat(50), U.COMPLIANCE_PACKS[1].rules);
      ok(U.loadComplianceTemplates().every(t => t.name.length <= 32), '模板名称限长 32');
      U.deleteComplianceTemplate('核心层基线');
      U.deleteComplianceTemplate('等保-2026');
      eq(U.loadComplianceTemplates().length, 1, '删除模板（剩超长名 1 套）');
      sandbox.localStorage = savedLS; // 还原，避免影响后续用例
    }

    // Web Shell 会话审计日志（新功能）
    console.log('== 回归：Web Shell 会话审计日志（新功能） ==');
    {
      const os = /** @type {any} */ (require('os'));
      const tmpL = fs.mkdtempSync(path.join(os.tmpdir(), 'nettopo-shlog-'));
      const socksL = [];
      const srvL = net.createServer((s) => {
        socksL.push(s);
        s.on('error', () => {});
        s.write('WELCOME-SHLOG\r\n');
        s.on('data', (d) => { if (d.toString().includes('cmd1')) s.write('ECHO-CMD1\r\n'); });
      });
      await new Promise((res) => srvL.listen(0, '127.0.0.1', res));
      const mgrL = new ShellManager({ logDir: tmpL });
      const outsL = [];
      mgrL.on('output', (id, d) => outsL.push(d));
      const rL = mgrL.connect({ protocol: 'telnet', host: '127.0.0.1', port: srvL.address().port, timeout: 3000, username: 'op' });
      ok(rL.ok === true, '带审计日志目录发起连接成功');
      await waitFor(() => outsL.join('').includes('WELCOME-SHLOG'), 3000);
      mgrL.write(rL.id, 'cmd1\r\n');
      await waitFor(() => outsL.join('').includes('ECHO-CMD1'), 3000);
      const endL = new Promise((res) => mgrL.on('end', () => res()));
      mgrL.close(rL.id);
      await endL;
      await new Promise((res) => setTimeout(res, 300)); // 等待流 flush
      const walkL = (d, out = []) => { for (const e of fs.readdirSync(d, { withFileTypes: true })) { const p2 = path.join(d, e.name); e.isDirectory() ? walkL(p2, out) : out.push(p2); } return out; };
      const logs = walkL(tmpL);
      ok(logs.length === 1 && /WebShell-127\.0\.0\.1/.test(logs[0]), '审计日志按 WebShell-<主机> 设备目录生成');
      const logName = path.basename(logs[0]);
      ok(/^(?:[\u4e00-\u9fa5A-Za-z0-9_.-]+)_(?:[\u4e00-\u9fa5A-Za-z0-9_.-]+)(?:_\d{8}_\d{6}(?:_\d+)?)?\.log$/.test(logName),
        '文件名兼容监控日志浏览器白名单（' + logName + '）');
      const contentL = fs.readFileSync(logs[0], 'utf8');
      ok(contentL.includes('会话开始') && contentL.includes('TELNET') && contentL.includes('用户名: op'),
        '日志含开始头（协议/地址/用户名）');
      ok(contentL.includes('WELCOME-SHLOG') && contentL.includes('ECHO-CMD1'), '设备输出（含命令回显）原样留痕');
      ok(contentL.includes('会话结束'), '日志含结束尾');
      // 不传 logDir 的旧行为不受影响
      const mgrNoLog = new ShellManager();
      ok(mgrNoLog.logDir === '', '未配置 logDir 时不启用审计日志（兼容旧行为）');
      for (const s of socksL) s.destroy();
      await new Promise((res) => srvL.close(res));
      rmTmp(tmpL);
    }

    // 群发结果对比（纯函数）+ 合规报告行构建
    console.log('== 回归：群发结果对比与合规报告行（新功能） ==');
    {
      const { diffSessionOutputs, parseRecording } = /** @type {any} */ (require('../../js/shell-pure.js'));
      // 会话录像解析：meta / 只保留 out / 坏行跳过 / 时间排序 / 时长 / in 条目剔除
      const recLines = [
        JSON.stringify({ t: 0, dir: 'meta', d: JSON.stringify({ startedAt: 123 }) }),
        JSON.stringify({ t: 300, dir: 'out', d: '欢迎' }),
        'not-json-line',
        JSON.stringify({ t: 100, dir: 'out', d: '登录提示' }),
        JSON.stringify({ t: 700, dir: 'in', d: 'secret\r' }),
        '',
        JSON.stringify({ t: 'bad', dir: 'out', d: 'x' })
      ].join('\n');
      const rec = parseRecording(recLines);
      ok(rec.meta && rec.meta.startedAt === 123, 'Shell 录像解析：meta 行提取');
      ok(rec.entries.length === 2 && rec.entries[0].d === '登录提示' && rec.entries[1].d === '欢迎', 'Shell 录像解析：只保留 out 并按时间排序');
      ok(rec.duration === 300, 'Shell 录像解析：时长取最后一条时间');
      ok(parseRecording('').entries.length === 0 && parseRecording(null).entries.length === 0, 'Shell 录像解析：空内容安全');
      ok(rec.entries.every(e => e.d.indexOf('secret') < 0), 'Shell 录像解析：不回放敏感输入（in 条目剔除）');
      const d = diffSessionOutputs([
        { name: 'R1', lines: ['sysname R1', 'vlan 10', 'uptime 5d'] },
        { name: 'R2', lines: ['sysname R2', 'vlan 10', 'uptime 99d'] }
      ]);
      ok(d.names.join('|') === 'R1|R2', '输出名称保留');
      ok(d.perOut[0][1].diff === false && d.perOut[1][1].diff === false, '共有行（vlan 10）不标差异');
      ok(d.perOut[0][0].diff === true && d.perOut[1][0].diff === true, '各自主机名行标差异');
      ok(d.perOut[0][2].diff === true && d.perOut[0][2].text === 'uptime 5d', '不同值行标差异');
      ok(diffSessionOutputs([]).perOut.length === 0, '空入参不抛错');
      const rows = U.buildComplianceReportRows([
        { device: 'SW1', host: '10.0.0.1', time: '20260828_1800', rep: { results: [
          { name: '必须配置 NTP', negate: false, pass: false, lines: [] },
          { name: '禁止 Telnet', negate: true, pass: true, lines: [] }
        ] } }
      ]);
      eq(rows.length, 3, '报告行=表头+规则数');
      ok(rows[1][4] === '违规' && rows[1][5].includes('未找到'), '必须类违规说明');
      ok(rows[2][4] === '通过' && rows[2][2] === '禁止 Telnet', '禁止类通过行');
    }

    // 在线率采样库（UptimeStore）
    console.log('== 回归：在线率采样库（新功能） ==');
    {
      const os = /** @type {any} */ (require('os'));
      const { UptimeStore } = /** @type {any} */ (require('../../js/monitor.js'));
      const fU = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'nettopo-up-')), 'up.json');
      const us = new UptimeStore(fU, { bucketMs: 100, keepMs: 7 * 86400000, maxKeys: 3 });
      const base = Math.floor(Date.now() / 100) * 100; // 对齐 100ms 桶，避免被 7 天保留期清掉
      us.record('k1', true, base + 10);
      us.record('k1', false, base + 60); // 同桶覆盖
      us.record('k1', true, base + 150); // 新桶
      const s1 = us.series('k1');
      ok(s1.length === 2 && s1[0][1] === 0 && s1[1][1] === 1, '同桶覆盖保留最后一次、异桶追加（' + JSON.stringify(s1) + '）');
      us.record('k2', true, base + 10); us.record('k3', true, base + 10); us.record('k4', true, base + 10);
      ok(us.map.size <= 3, '键数超限淘汰最旧键（' + us.map.size + '）');
      us.record('kX', true, base + 10);
      ok(us.flush() === true, '有变更时落盘成功');
      ok(us.flush() === false, '无变更时跳过写盘');
      const us2 = new UptimeStore(fU, { bucketMs: 100 });
      ok(us2.series('kX').length === 1 && us2.series('kX')[0][1] === 1, '重启后从文件恢复采样');
      const empty = new UptimeStore('', { bucketMs: 100 });
      empty.record('z', true);
      ok(empty.series('z').length === 1 && empty.file === '', '无文件路径时仅内存可用');
    }

    // 一次性命令执行（runOneShot）：本地模拟 Telnet 设备（就绪/回显剥离/分页自动空格）
    console.log('== 回归：一次性命令执行 runOneShot（新功能） ==');
    {
      const serverData = [];
      const socks = new Set();
      const server = net.createServer((sock) => {
        socks.add(sock);
        sock.on('close', () => socks.delete(sock));
        sock.on('data', (d) => {
          serverData.push(Buffer.from(d));
          const s = d.toString('latin1');
          if (s === ' ') { sock.write('last page line\r\n<SW1>'); return; } // More 翻页应答
          const cmd = s.replace(/\r\n$/, '');
          if (cmd === 'display lldp neighbor') {
            sock.write(cmd + '\r\n GE0/0/1  SW2  GE0/0/24\r\n GE0/0/2  SW3  GE0/0/3\r\n<SW1>');
          } else if (cmd === 'leak-cmd') {
            // 模拟未关回显/恶意的 Telnet 设备：把客户端口令回显进输出
            sock.write(cmd + '\r\nPassword is EchoSecret7 here\r\n<SW1>');
          } else if (cmd === 'page-cmd') {
            sock.write(cmd + '\r\nfirst page line\r\n---- More ----'); // 等空格翻页
          } else if (cmd === 'flood-cmd') {
            // 恶意/异常设备：长时间不输出换行，半行缓冲会无界增长（回归：按 256KB 强制断行）
            sock.write(cmd + '\r\n' + 'X'.repeat(2 * 1024 * 1024) + '\r\n<SW1>');
          } else {
            sock.write('\r\n<SW1>');
          }
        });
        sock.write('\r\nWelcome to mock device\r\n<SW1>');
      });
      await new Promise((res) => server.listen(0, '127.0.0.1', res));
      const port = server.address().port;
      const mgr = new ShellManager();
      try {
        const bad = await mgr.runOneShot({ protocol: 'telnet', host: '', commands: ['x'] });
        ok(bad.ok === false, 'runOneShot：空主机拒绝');
        const bad2 = await mgr.runOneShot({ protocol: 'telnet', host: '127.0.0.1', port, commands: [] });
        ok(bad2.ok === false, 'runOneShot：空命令拒绝');
        const bad3 = await mgr.runOneShot({ protocol: 'telnet', host: '127.0.0.1', port, commands: ['a\nb'] });
        ok(bad3.ok === false, 'runOneShot：含控制字符的命令拒绝（防换行注入）');
        const r = await mgr.runOneShot({
          protocol: 'telnet', host: '127.0.0.1', port, username: 'admin',
          commands: ['display lldp neighbor', 'page-cmd'],
          waitMs: 400, cmdTimeoutMs: 4000, readyTimeoutMs: 4000
        });
        ok(r.ok === true && r.outputs.length === 2, 'runOneShot：两条命令分别捕获（' + (r.outputs || []).length + '）');
        ok(r.outputs[0].text.includes('GE0/0/1') && r.outputs[0].text.includes('SW2'), 'runOneShot：命令输出内容捕获');
        ok(!r.outputs[0].text.includes('display lldp neighbor'), 'runOneShot：命令回显剥离');
        ok(r.outputs[0].text.includes('GE0/0/2'), 'runOneShot：多行输出完整');
        ok(r.outputs[1].text.includes('first page line') && r.outputs[1].text.includes('last page line'), 'runOneShot：More 分页自动空格翻页');
        ok(serverData.some((b) => b.toString('latin1') === ' '), 'runOneShot：More 提示时发送了空格');
        ok(Array.isArray(r.errors) && r.errors.length === 0, 'runOneShot：无会话错误');
        ok(r.fingerprint === null, 'runOneShot：Telnet 无指纹事件');
        // 凭据打码：设备未关回显/恶意回显时，捕获输出不得把明文口令带回渲染层（与审计日志同口径）
        const rMask = await mgr.runOneShot({
          protocol: 'telnet', host: '127.0.0.1', port, username: 'admin', password: 'EchoSecret7',
          commands: ['leak-cmd'],
          waitMs: 400, cmdTimeoutMs: 4000, readyTimeoutMs: 4000
        });
        ok(rMask.ok === true && rMask.outputs.length === 1, 'runOneShot：打码用例采集成功');
        ok(!JSON.stringify(rMask.outputs).includes('EchoSecret7'), 'runOneShot：设备回显的口令已打码（明文不回渲染层）');
        ok(rMask.outputs[0].text.includes('******'), 'runOneShot：打码留痕为 ******');
        // 半行缓冲上限：2MB 无换行输出必须被强制断行后仍能入捕获窗（旧实现整行超限直接丢弃）
        const rFlood = await mgr.runOneShot({
          protocol: 'telnet', host: '127.0.0.1', port, username: 'admin',
          commands: ['flood-cmd'],
          waitMs: 400, cmdTimeoutMs: 6000, readyTimeoutMs: 4000
        });
        ok(rFlood.ok === true && rFlood.outputs.length === 1, 'runOneShot：无换行超长输出采集不失败');
        ok(rFlood.outputs[0].text.length > 100000, 'runOneShot：无换行超长输出按 256KB 断行后仍被捕获（' + rFlood.outputs[0].text.length + ' 字符）');
      } finally {
        for (const s of socks) s.destroy();
        await new Promise((res) => { server.close(res); setTimeout(res, 500); });
      }
    }

    // 配置变更下发（监控 ▾ 配置变更下发）：变更集解析 / 安全闸门 / dry-run 预判 / 回滚求逆（纯逻辑）
    console.log('== 回归：配置变更下发——变更集解析与安全闸门（新功能） ==');
    {
      const t1 = U.parseChangeSet([
        '# SW1  管理: 10.0.0.1  [交换机]',
        '[SW1]system-view',
        'interface Vlanif30',
        ' ip address 10.0.30.1 255.255.255.0',
        '',
        ' description TO-CORE',
        'interface Vlanif30',
        'return'
      ].join('\n'));
      ok(t1.ok === true && t1.lines.length === 3, '解析：注释/空行/模式控制行/末行 return/重复行剥离（剩 ' + t1.lines.length + ' 行）');
      ok(t1.lines[0].text === 'interface Vlanif30', '解析：粘贴自终端时提示符前缀 [SW1] 被剥离');
      ok(t1.lines[1].text === ' ip address 10.0.30.1 255.255.255.0' && t1.lines[1].indent === 1, '解析：子命令缩进保留（块归属判据）');
      ok(t1.lines[1].ctx === 'interface Vlanif30', '解析：子命令记录块上下文（dry-run/回滚要用）');
      ok(t1.skipped.comment === 1 && t1.skipped.blank === 1 && t1.skipped.dup === 1 && t1.skipped.mode === 2,
        '解析：跳过计数（注释/空行/重复/模式控制）' + JSON.stringify(t1.skipped));
      const t2 = U.parseChangeSet('interface GE0/0/1\n shutdown\n quit\ninterface GE0/0/2\n shutdown\nreturn');
      ok(t2.lines.length === 5, '解析：中段 quit 保留（视图切换）、跨块同名子命令不去重（' + t2.lines.length + ' 行）');
      ok(U.parseChangeSet('interface GE0/0/1\n shutdown\n shutdown').skipped.dup === 1, '解析：同块内重复子命令去重');
      ok(U.parseChangeSet('interface Vlanif40\n ip address 10.0.40.1 24\nsave').skipped.save === 1, '解析：save 剥离并单独计数（保存走管道选项）');
      ok(U.parseChangeSet('a'.repeat(300)).ok === false && /超过 256 字符/.test(U.parseChangeSet('a'.repeat(300)).error), '解析：单行超长整批拒绝');
      ok(/行上限/.test(U.parseChangeSet(Array.from({ length: 205 }, (_, i) => 'vlan ' + i).join('\n')).error || ''), '解析：超行数整批拒绝');
      ok(/控制字符/.test(U.parseChangeSet('interface GE0/0/1\n x\u0001y').error || ''), '解析：控制字符整批拒绝（静默剔除会掩盖损坏粘贴）');
      const cs = U.parseChangeSet('interface Vlanif30\n ip address 10.0.30.1 24').lines;
      ok(U.checkChangeSet(U.parseChangeSet('reload').lines).ok === false, '闸门：reload 硬拒绝');
      ok(U.checkChangeSet(U.parseChangeSet('erase startup-config').lines).ok === false, '闸门：erase 硬拒绝');
      ok(U.checkChangeSet(U.parseChangeSet('write erase').lines).ok === false, '闸门：write erase 硬拒绝');
      ok(U.checkChangeSet(U.parseChangeSet('delete flash:/vrpcfg.zip').lines).ok === false, '闸门：delete 硬拒绝');
      const g1 = U.checkChangeSet(U.parseChangeSet('interface GE0/0/1\n undo shutdown\n undo snmp-agent').lines);
      ok(g1.ok === true && g1.warn.length === 2, '闸门：删除/关闭类放行但要求显式确认（' + g1.warn.length + ' 条告警）');
      ok(U.checkChangeSet(cs).warn.length === 0 && U.checkChangeSet(cs).ok === true, '闸门：正常配置行无告警');
      // 包装绕过：清单逐**片段**比对（do/sudo/分隔符/绝对路径/命令替换），见 U.deploySegments
      const DANGER_WRAP = ['do reload', 'sudo reboot', '/sbin/reboot', 'x; reload', 'a && reboot',
        'vtysh -c "write erase"', 'do erase startup-config', 'sudo rm -rf /etc', 'do write erase',
        'do format flash:', 'do shutdown -h now', '`reboot`', '$(reboot)',
        // sudo 带参选项：选项参数必须连同选项一起剥掉，否则 `-u root reboot` 归一成 `root reboot` 漏检
        'sudo -u root reboot', 'sudo -g wheel reload', 'sudo -uroot reboot', 'sudo --user=root reboot',
        'sudo -n -u root reboot', 'sudo --user root reboot'];
      for (const bad of DANGER_WRAP) {
        const gb = U.checkChangeSet([bad]);
        ok(gb.ok === false && /禁止下发/.test(gb.error || ''), '闸门：包装写法硬拒绝——' + bad);
      }
      const LEGIT_KEEP = ['enable', 'sudo vtysh -c "configure terminal"', 'nt-cli -c "configure terminal"',
        'description do not reload this device', 'banner motd ^C reboot only in window ^C',
        'sysname reboot-core-01', 'interface GigabitEthernet0/0/1', ' ip address 10.0.0.1 255.255.255.0'];
      for (const good of LEGIT_KEEP) {
        ok(U.checkChangeSet([good]).ok === true, '闸门：正常行不被误伤——' + good);
      }
      // 渲染层与主进程两层清单必须同口径（各持一份实现，逐条对齐防漂移）
      {
        const { forbiddenHit } = /** @type {any} */ (require('../../js/shell.js'));
        let mismatch = 0;
        for (const ln of DANGER_WRAP.concat(LEGIT_KEEP, ['reload', 'undo shutdown', 'delete flash:/x']).concat(cs.map(l => l.text))) {
          if (!!forbiddenHit(ln) !== (U.checkChangeSet([ln]).ok === false)) mismatch++;
        }
        eq(mismatch, 0, '闸门：渲染层与主进程禁止清单口径一致（' + (DANGER_WRAP.length + LEGIT_KEEP.length + 3 + cs.length) + ' 条对照零分歧）');
      }
      eq(U.deploySegments('sudo vtysh -c "write erase" ; reload').join('|'), 'write erase|reload', '闸门：分段归一化（剥包装/引号/分隔符）');
      eq(U.deploySegments('sudo -u root reboot').join('|'), 'reboot', '闸门：sudo 带参选项（-u root）归一化后仍命中禁止清单');
      // 多 -c 包装：第二个 -c 之后的危险命令同样要拆出来参与比对（旧实现只剥行首 -c，直接漏检）
      for (const bad of ['vtysh -c "configure terminal" -c "reload"', 'nt-cli -c "conf t" -c "write erase"',
        'sudo vtysh --command "configure terminal" --command "reboot"']) {
        const gb = U.checkChangeSet([bad]);
        ok(gb.ok === false && /禁止下发/.test(gb.error || ''), '闸门：多 -c 包装写法硬拒绝——' + bad);
      }
      ok(U.checkChangeSet(['vtysh -c "configure terminal" -c "interface eth0"']).ok === true, '闸门：多 -c 的正常配置行不被误伤');
    }

    console.log('== 回归：配置变更下发——dry-run 预判与回滚求逆（新功能） ==');
    {
      const prev = ['#', 'sysname SW1', '#', 'interface Vlanif10',
        ' ip address 10.0.10.1 255.255.255.0', ' description OLD', '#',
        'interface GigabitEthernet0/0/1', ' port link-type access', '#', 'return'].join('\n');
      const cs = U.parseChangeSet('interface Vlanif10\n ip address 10.0.10.2 255.255.255.0\n description NEW\ninterface Vlanif30\n ip address 10.0.30.1 255.255.255.0').lines;
      const pv = U.deployPreview(cs, prev, 'huawei', '10.0.10.1');
      ok(pv.noBaseline === false && pv.count === 5, 'dry-run：基线存在且行数正确');
      ok(pv.modify === 2 && pv.add === 2 && pv.same === 1, 'dry-run：覆盖 2 / 新增 2 / 幂等 1（' + JSON.stringify({ add: pv.add, modify: pv.modify, same: pv.same, remove: pv.remove }) + '）');
      ok(/10\.0\.10\.1/.test(pv.rows[1].note), 'dry-run：覆盖行指出被覆盖的旧值');
      ok(pv.risk.selfLock === true && /管理地址被改写/.test(pv.risk.why[0]), 'dry-run：管理地址被改写 → 自断风险');
      ok(U.deployPreview(U.parseChangeSet(' undo ip address 10.0.10.1 255.255.255.0').lines, prev, 'huawei', '10.0.10.1').risk.selfLock === true, 'dry-run：删除管理地址行 → 自断风险');
      ok(U.deployPreview(U.parseChangeSet(' undo ssh server enable').lines, prev, 'huawei', '10.0.10.1').risk.selfLock === true, 'dry-run：关闭 SSH → 自断风险');
      ok(U.deployPreview(U.parseChangeSet(' undo snmp-agent').lines, prev, 'huawei', '10.0.10.1').risk.selfLock === true, 'dry-run：关闭 SNMP → 自断风险');
      ok(U.deployPreview(U.parseChangeSet('interface Vlanif40\n ip address 10.0.40.1 24').lines, '', 'huawei', '10.0.10.1').noBaseline === true, 'dry-run：无基线时明确标记（界面据此提示先备份）');
      ok(U.deployPreview(cs, prev, 'huawei', '10.0.10.1').rows[0].kind === 'same', 'dry-run：已存在的块判为幂等而非新增');

      const rb = U.buildRollback(cs, prev, 'huawei');
      ok(rb.ok === true, '回滚：生成成功');
      const rbLines = rb.lines.map(l => l.text);
      ok(rbLines.indexOf(' undo ip address 10.0.30.1 255.255.255.0') >= 0 && rbLines.indexOf('interface Vlanif30') >= 0,
        '回滚：新建块的子命令取反删除且保留缩进（块上下文无缩进）');
      const iSub = rbLines.indexOf(' undo ip address 10.0.30.1 255.255.255.0');
      // 真机实测：块内子命令的逆操作之后必须先 `quit` 退出子视图，否则在接口视图里下发
      // `undo interface …` 会被设备拒绝（整条回滚中断、新建块删不掉）
      ok(iSub >= 0 && rbLines[iSub + 1] === 'quit' && rbLines.indexOf('undo interface Vlanif30') === iSub + 2,
        '回滚：先撤销子命令、退出子视图、再删除新建块（LIFO + 视图回退）', JSON.stringify(rbLines.slice(0, 6)));
      ok(rbLines.indexOf(' ip address 10.0.10.1 255.255.255.0') >= 0, '回滚：覆盖式变更回填变更前原值（含缩进）');
      ok(rbLines.indexOf(' description OLD') >= 0, '回滚：description 回填原值');
      ok(/^# 回滚变更单/.test(rb.text), '回滚：文本带表头说明');
      ok(U.buildRollback(cs, '', 'huawei').ok === false, '回滚：无基线时拒绝生成（前置备份的意义）');
      const rbNeg = U.buildRollback(U.parseChangeSet('interface GigabitEthernet0/0/1\n undo port link-type access').lines, prev, 'huawei');
      ok(rbNeg.lines.map(l => l.text).indexOf(' port link-type access') >= 0, '回滚：取反行的逆操作 = 去掉取反（重新启用）');
      const rbCisco = U.buildRollback(U.parseChangeSet('interface GigabitEthernet0/0/9\n description X').lines, prev, 'cisco');
      ok(rbCisco.manual.length === 1 && /no interface/.test(rbCisco.manual[0].why), '回滚：思科无法删除接口 → 列入人工项');
      ok(/#   \[需人工\]/.test(rbCisco.text), '回滚：人工项以注释形式出现在文本里（不会被下发）');
      // 外壳包装行（真机 FRR 验证：配置要经 vtysh/nt-cli -c 推送）不得产出 `no nt-cli -c "…"` 这种非法命令
      const wrapLine = 'nt-cli -c "configure terminal" -c "neighbor 10.99.12.2 description X"';
      const rbWrap = U.buildRollback(U.parseChangeSet(wrapLine).lines, prev, 'cisco');
      ok(rbWrap.manual.length === 1 && /外壳包装行/.test(rbWrap.manual[0].why), '回滚：外壳包装行列为人工项（不产出非法取反）');
      ok(rbWrap.lines.every(l => l.text.indexOf('no nt-cli') < 0), '回滚：可下发部分不含 `no nt-cli …` 这类非法命令');
      // 真机回归（华为 S6700 / YunShan OS）：新增的 `description <文本>` 取反成 `undo description <文本>`
      // 被设备拒（Error: Too many parameters found at '^' position.）→ 整条回滚中断、新建块删不掉。
      // 属性型子命令的取反形式不接取值，必须生成 `undo description`。
      {
        const prevDesc = 'interface GigabitEthernet0/0/1\n port link-type access';
        const rbDesc = U.buildRollback(U.parseChangeSet('interface LoopBack99\n description nettopo-verify').lines, prevDesc, 'huawei');
        const dl = rbDesc.lines.map(l => l.text);
        ok(dl.indexOf(' undo description') >= 0, '真机回归：属性型子命令取反不带取值（undo description）', JSON.stringify(dl));
        ok(dl.every(l => !/undo description\s+\S/.test(l)), '真机回归：不产出 `undo description <文本>`（设备会报 Too many parameters）');
        ok(dl.indexOf('undo interface LoopBack99') >= 0, '真机回归：新建块仍按 LIFO 删除');
        ok(/不接参数/.test(rbDesc.lines.filter(l => l.text.indexOf('undo description') >= 0)[0].why || ''), '真机回归：回滚单里说明该行为何不带取值');
        // 取值的命令（标识符型）必须保留取值，不能被这条规则误伤
        const rbId = U.buildRollback(U.parseChangeSet('interface GigabitEthernet0/0/2\n port default vlan 20').lines, prevDesc, 'huawei');
        ok(rbId.lines.map(l => l.text).indexOf(' undo port default vlan') >= 0, '取反规则：port default vlan 同样不接取值');
        const rbKeep = U.buildRollback(U.parseChangeSet('vlan 30\n description X2').lines, prevDesc, 'huawei');
        ok(rbKeep.lines.map(l => l.text).indexOf('undo vlan 30') >= 0, '取反规则：标识符型命令（vlan 30）保留取值（不误删参数）');
        const rbSys = U.buildRollback(U.parseChangeSet('sysname NEW-SW').lines, prevDesc, 'huawei');
        ok(rbSys.lines.map(l => l.text).indexOf('undo sysname') >= 0, '取反规则：顶层属性命令（sysname）也不带取值');
        // 真机回归：块内子命令逆操作后必须退出子视图再删块（华为 quit / 思科 exit）
        const iSubD = dl.indexOf(' undo description');
        ok(iSubD >= 0 && dl[iSubD + 1] === 'quit' && dl.indexOf('undo interface LoopBack99') === iSubD + 2,
          '真机回归：删块前先退出子视图（华为 quit）', JSON.stringify(dl));
        // 思科接口块按设计列为人工项（无法 no interface）→ 用思科可删的块验证 exit
        const rbCiscoSub = U.buildRollback(U.parseChangeSet('router ospf 1\n network 10.0.0.0 0.0.0.255 area 0').lines, prevDesc, 'cisco');
        const cl = rbCiscoSub.lines.map(l => l.text);
        ok(cl.indexOf('exit') >= 0 && cl.indexOf('no router ospf 1') === cl.indexOf('exit') + 1,
          '真机回归：思科用 exit 退出子视图后再删块', JSON.stringify(cl));
      }
      ok(/需人工确认 1 行/.test(rbWrap.text), '回滚：表头如实标注人工项数量');
      // 真机回归（华为 S6700 / YunShan OS 2026-10-08）：多上下文变更单里的**中段视图切换行**
      // （quit——退出 LoopBack99 子视图再配 info-center loghost）此前被按标识符型求逆成
      // `undo quit`，真机必拒（Error: Unrecognized command），回滚第 2 行即中断、LoopBack99 删不掉。
      // 视图切换行是位置性行、不是配置状态，不参与求逆。
      {
        const planQ = U.parseChangeSet('interface LoopBack99\n description nettopo-verify\nquit\ninfo-center loghost 192.168.50.111');
        ok(planQ.lines.length === 4 && planQ.skipped.mode === 0, '变更单解析：中段 quit 保留（下发时用于退出子视图）', JSON.stringify(planQ.lines.map(l => l.text)));
        const rbQ = U.buildRollback(planQ.lines, 'interface Vlanif1\n ip address 10.0.0.1 255.255.255.0', 'huawei');
        const ql = rbQ.lines.map(l => l.text);
        ok(ql.every(l => !/^undo (quit|return|exit|end)$/i.test(l.trim())), '真机回归：视图切换行不产出 `undo quit` 这类非法逆操作', JSON.stringify(ql));
        const iLog = ql.indexOf('undo info-center loghost 192.168.50.111');
        ok(iLog === 0, '真机回归：回滚按逆序先撤后配的 loghost（system 视图直发）');
        ok(ql.indexOf('interface LoopBack99') === iLog + 1 && ql[iLog + 2] === ' undo description' && ql[iLog + 3] === 'quit' && ql[iLog + 4] === 'undo interface LoopBack99',
          '真机回归：块子命令求逆仍先重进块、退出子视图、再删块（顺序不被视图切换行破坏）', JSON.stringify(ql));
        // 恢复变更单同口径：配置文本里若混入视图切换行，不产出 undo quit / 也不当新增行重放
        const rsQ = U.buildRestoreChangeSet('sysname A\nquit\nvlan 20', 'sysname B', 'huawei');
        ok(rsQ.ok && rsQ.text.indexOf('undo quit') < 0 && rsQ.text.split('\n').every(l => l.trim() !== 'quit' || l.startsWith('#')),
          '真机回归：恢复变更单同样跳过视图切换行', rsQ.text.replace(/\s+/g, ' ').slice(0, 90));
      }

      // 恢复变更单（备份中心「恢复此备份」）：current（当前配置近似）→ target（所选备份）
      const restoreTarget = 'sysname SW-POOL\nvlan 20\nvlan 30\ninterface Vlanif30\n ip address 10.0.30.1 255.255.255.0\n description TO-CORE\ninterface GE0/0/1\n port link-type trunk\nip route-static 0.0.0.0 0 10.0.0.1';
      const restoreCurrent = 'sysname SW-POOL\nvlan 20\nvlan 99\nacl number 3001\n rule 5 permit ip\ninterface Vlanif30\n ip address 10.0.30.254 255.255.255.0\ninterface GE0/0/1\n port link-type access\n port default vlan 99\nip route-static 0.0.0.0 0 10.0.0.254';
      const rr = U.buildRestoreChangeSet(restoreTarget, restoreCurrent, 'huawei');
      ok(rr.ok === true && rr.del === 4 && rr.add === 5, '恢复：删除 4 行 / 恢复+覆盖 5 行（实际 ' + rr.del + '/' + rr.add + '）');
      ok(rr.text.indexOf('undo vlan 99') >= 0 && rr.text.indexOf('undo acl number 3001') >= 0, '恢复：消失的顶层块取反删除');
      ok(rr.text.indexOf(' rule 5 permit ip') < 0, '恢复：整块删除时子命令不再逐行取反（块级 undo 已覆盖）');
      ok(rr.text.indexOf('interface GE0/0/1\nundo port default vlan') >= 0, '恢复：子命令取反先补块头（重新进入所在块）且属性型命令不带取值');
      ok(rr.text.indexOf('undo ip address 10.0.30.254') < 0 && rr.text.indexOf('ip address 10.0.30.1 255.255.255.0') >= 0, '恢复：同块同键不同值走覆盖，不产出冗余 undo');
      ok(rr.text.indexOf('ip route-static 0.0.0.0 0 10.0.0.1') >= 0, '恢复：覆盖式恢复新取值');
      const rrSame = U.buildRestoreChangeSet(restoreTarget, restoreTarget, 'huawei');
      ok(rrSame.ok === true && rrSame.text === '' && rrSame.add === 0 && rrSame.del === 0, '恢复：目标与当前一致 → 空变更单');
      const rrCisco = U.buildRestoreChangeSet('vlan 20\nvlan 99', 'vlan 20\ninterface GigabitEthernet0/0/9\nvlan 99', 'cisco');
      ok(rrCisco.del === 0 && rrCisco.add === 0 && rrCisco.manual.length === 1 && /no interface/.test(rrCisco.manual[0].why), '恢复：思科 interface 顶层行（target 已无该块）列为人工项，不产出可下发删除');
      const rrBanner = U.buildRestoreChangeSet('banner motif\n welcome A\nvlan 20', 'banner motif\n welcome B\nvlan 20', 'huawei');
      ok(rrBanner.manual.length === 1 && rrBanner.text.indexOf('undo welcome') < 0, '恢复：banner 自由文本块不自动求逆（列人工）');
      const rrBig = U.buildRestoreChangeSet(Array.from({ length: 500 }, (_, i) => 'vlan ' + (i + 10)).join('\n'), 'vlan 1', 'huawei');
      ok(rrBig.ok === false && /超过/.test(rrBig.error), '恢复：差异超 DEPLOY_MAX_LINES 拒绝并提示拆分（' + (rrBig.error || '').slice(0, 30) + '…）');
    }

};

if (require.main === module) {
  module.exports()
    .then(() => process.exit(H.finish() ? 1 : 0))
    .catch((err) => { console.error(err); process.exit(1); });
}
