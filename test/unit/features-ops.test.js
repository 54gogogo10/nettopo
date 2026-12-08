// @ts-check
/* NetTopo 分域测试：凭据/告警/SLA/二层/底图/导出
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
    console.log('== 回归：一次性采集的前置命令（凭据库 preCmd）（新功能） ==');
    {
      const seen = [];
      const socks = new Set();
      const server = net.createServer((sock) => {
        socks.add(sock);
        sock.on('close', () => socks.delete(sock));
        sock.on('data', (d) => {
          const s = d.toString('latin1');
          if (s === ' ') return;                            // More 翻页应答（本用例不触发）
          const cmd = s.replace(/\r\n$/, '');
          seen.push(cmd);
          if (cmd === 'enable') sock.write(cmd + '\r\n<SW1>#');
          else sock.write(cmd + '\r\noutput-' + cmd + '\r\n<SW1>#');
        });
        sock.write('\r\nWelcome to mock device\r\n<SW1>');
      });
      await new Promise((res) => server.listen(0, '127.0.0.1', res));
      const port = server.address().port;
      const mgr = new ShellManager();
      try {
        const bad = await mgr.runOneShot({ protocol: 'telnet', host: '127.0.0.1', port, preCmd: 'a\nb', commands: ['show version'] });
        ok(bad.ok === false, 'runOneShot：前置命令含控制字符拒绝（防换行注入）');
        const bad2 = await mgr.runOneShot({ protocol: 'telnet', host: '127.0.0.1', port, preCmd: 'x'.repeat(257), commands: ['show version'] });
        ok(bad2.ok === false, 'runOneShot：前置命令超长拒绝');
        const r = await mgr.runOneShot({
          protocol: 'telnet', host: '127.0.0.1', port, username: 'admin', preCmd: 'enable',
          commands: ['show version'], waitMs: 300, cmdTimeoutMs: 3000, readyTimeoutMs: 3000
        });
        ok(seen.indexOf('enable') >= 0, 'runOneShot：前置命令确实已下发');
        ok(seen.indexOf('enable') < seen.indexOf('show version'), 'runOneShot：前置命令先于采集命令下发');
        ok(r.ok === true && r.outputs.length === 1, 'runOneShot：前置命令不占用命令窗口（输出条数 ' + (r.outputs || []).length + '）');
        ok(r.outputs[0].text.includes('output-show version') && !r.outputs[0].text.includes('enable'), 'runOneShot：前置命令输出不计入采集结果（' + JSON.stringify(r.outputs[0].text) + '）');
      } finally {
        for (const s of socks) s.destroy();
        await new Promise((res) => { server.close(res); setTimeout(res, 500); });
      }
    }

    // 统一凭据库（CredentialStore）：CRUD / 机密落盘语义 / 名称与上限 / 损坏只读 / pick 选取规则
    console.log('== 回归：统一凭据库（CredentialStore）（新功能） ==');
    {
      const { CredentialStore } = /** @type {any} */ (require('../../js/credential-store.js'));
      const tmpCS = fs.mkdtempSync(path.join(require('os').tmpdir(), 'nettopo-cred-'));
      const credFile = path.join(tmpCS, 'credentials.json');
      // 假适配器：加密结果带可识别前缀，用于断言「落盘的是密文、不是明文」
      const fakeCrypto = (tag) => ({
        encrypt: (t) => 'ENC:' + tag + ':' + Buffer.from(String(t), 'utf8').toString('base64'),
        decrypt: (c) => (String(c).indexOf('ENC:' + tag + ':') === 0)
          ? Buffer.from(String(c).slice(('ENC:' + tag + ':').length), 'base64').toString('utf8') : ''
      });
      const store = new CredentialStore(tmpCS, fakeCrypto('k1'));
      ok(store.list().ok === true && store.list().items.length === 0, '凭据库：初始为空且可读');

      const s1 = store.save({ name: '核心交换机 · netops', username: 'netops', password: 'P@ssw0rd-明文', protocol: 'ssh', port: 22, vendor: 'huawei', preCmd: 'enable', note: '机房A', isDefault: true });
      ok(s1.ok === true && s1.item.id && s1.item.hasPassword === true, '凭据库：新增条目成功（含口令）');
      ok(s1.item.name === '核心交换机 · netops' && s1.item.preCmd === 'enable' && s1.item.vendor === 'huawei', '凭据库：名称/前置命令/厂家原样保存');
      const raw1 = fs.readFileSync(credFile, 'utf8');
      ok(raw1.indexOf('P@ssw0rd-明文') < 0, '凭据库：口令明文不落盘');
      ok(raw1.indexOf('ENC:k1:') >= 0, '凭据库：口令以宿主适配器密文落盘');
      ok(fs.readdirSync(tmpCS).every((f) => f.indexOf('.tmp-') < 0), '凭据库：原子写入不残留临时文件');
      if (process.platform !== 'win32') eq(fs.statSync(credFile).mode & 0o777, 0o600, '凭据库：文件权限收紧到 0600');

      const l1 = store.list();
      const publicJson = JSON.stringify(l1.items);
      ok(publicJson.indexOf('ENC:') < 0 && publicJson.indexOf('P@ssw0rd') < 0, '凭据库：list 只回元数据（无密文、无明文）');
      ok(l1.items[0].hasPassword === true && l1.items[0].username === 'netops', '凭据库：list 携带 hasPassword 布尔与账号');
      const idA = l1.items[0].id;
      const r1 = store.resolve(idA);
      ok(r1.ok === true && r1.cred.password === 'P@ssw0rd-明文', '凭据库：resolve 解出明文（仅主进程内部使用）');
      ok(r1.cred.preCmd === 'enable' && r1.cred.vendor === 'huawei', '凭据库：resolve 一并给出前置命令与厂家');

      const s2 = store.save({ id: idA, name: '核心交换机 · netops', username: 'netops2' });
      ok(s2.ok === true && s2.item.hasPassword === true && s2.item.username === 'netops2', '凭据库：编辑未提交口令字段 → 原密文保持不变');
      ok(store.resolve(idA).cred.password === 'P@ssw0rd-明文', '凭据库：未提交口令时解密结果不变');
      const s3 = store.save({ id: idA, name: '核心交换机 · netops', password: '' });
      ok(s3.ok === true && s3.item.hasPassword === false, '凭据库：口令提交空串 → 清空');
      const s3b = store.save({ id: idA, name: '核心交换机 · netops', password: 'N3w@pass' });
      ok(s3b.ok === true && store.resolve(idA).cred.password === 'N3w@pass', '凭据库：重新设置口令生效');

      const s4 = store.save({ name: 'CORE-SW', username: 'a', isDefault: true });
      ok(s4.ok === true, '凭据库：第二条新增成功');
      const s5 = store.save({ name: ' core-sw ', username: 'b' });
      ok(s5.ok === false && /已存在/.test(String(s5.error)), '凭据库：重名拒绝（大小写与首尾空白不敏感）');
      ok(store.save({ name: '   ', username: 'a' }).ok === false, '凭据库：名称为空拒绝');
      ok(store.save({ name: 'X', username: 'a', id: 'nope1' }).ok === false, '凭据库：非法凭据标识拒绝');
      ok(store.resolve('nope1').ok === false && store.remove('nope1').ok === false, '凭据库：非法标识的解析/删除一律拒绝');
      ok(store.resolve('c999999').ok === false, '凭据库：不存在的标识如实报错');
      const l2 = store.list();
      ok(l2.items[0].isDefault === true && l2.items.filter(e => e.isDefault).length === 1, '凭据库：默认项唯一且排在清单首位（新默认生效后旧默认被清）');
      ok(l2.items[0].id === s4.item.id, '凭据库：后设的默认项成为唯一默认');

      const rm = store.remove(s4.item.id);
      ok(rm.ok === true && store.list().items.length === 1, '凭据库：删除生效');
      ok(store.remove(s4.item.id).ok === false, '凭据库：重复删除如实报「不存在」');

      // pick 纯函数：显式 id 优先 → 厂家匹配 → 默认兜底；不隐式遍历全部凭据（防账号锁定）
      const entries = [
        { id: 'c0001', name: 'A', username: 'a', vendor: 'huawei', isDefault: false },
        { id: 'c0002', name: 'B', username: 'b', vendor: 'cisco', isDefault: true },
        { id: 'c0003', name: 'C', username: 'c', vendor: '', isDefault: false }
      ];
      eq(JSON.stringify(CredentialStore.pick(entries, { ids: ['c0003', 'c0001'], vendor: 'huawei' })), JSON.stringify(['c0003', 'c0001', 'c0002']), '选取规则：显式 id 优先 → 厂家匹配 → 默认兜底');
      eq(JSON.stringify(CredentialStore.pick(entries, { vendor: 'ruijie' })), JSON.stringify(['c0002']), '选取规则：厂家不匹配时不隐式遍历全部凭据（只回默认项）');
      eq(JSON.stringify(CredentialStore.pick(entries, {})), JSON.stringify(['c0002']), '选取规则：无任何线索时只回默认项');
      eq(JSON.stringify(CredentialStore.pick(entries, { ids: ['c9999', 'c0001'] })), JSON.stringify(['c0001', 'c0002']), '选取规则：不存在的 id 被忽略、不产生空洞');
      eq(JSON.stringify(CredentialStore.pick([], { ids: ['c0001'] })), '[]', '选取规则：空库返回空（调用方回落手填）');

      // 加密适配器缺失：口令拒存（绝不退化为明文），其余字段照常保存并回报告警
      const tmpNE = fs.mkdtempSync(path.join(require('os').tmpdir(), 'nettopo-cred-ne-'));
      const storeNE = new CredentialStore(tmpNE);
      const s6 = storeNE.save({ name: '无加密', username: 'u', password: 'topsecret' });
      ok(s6.ok === true && s6.item.hasPassword === false && !!s6.warn, '凭据库：系统加密不可用时拒存口令并回报告警');
      ok(fs.readFileSync(path.join(tmpNE, 'credentials.json'), 'utf8').indexOf('topsecret') < 0, '凭据库：加密不可用时绝不把口令退化成明文落盘');
      ok(storeNE.resolve(s6.item.id).cred.password === '', '凭据库：无适配器时解密返回空串（不冒充有口令）');
      rmTmp(tmpNE);

      // 上限：超限报错（不静默丢弃已有条目）
      const tmpMax = fs.mkdtempSync(path.join(require('os').tmpdir(), 'nettopo-cred-max-'));
      const storeMax = new CredentialStore(tmpMax, fakeCrypto('kx'));
      let lastOk = true;
      for (let i = 0; i < 51; i++) lastOk = storeMax.save({ name: 'cred-' + i, username: 'u' + i }).ok;
      ok(lastOk === false, '凭据库：超过 50 条上限时报错拒绝');
      eq(storeMax.list().items.length, 50, '凭据库：达上限后已有条目数量不变（不静默丢弃）');
      rmTmp(tmpMax);

      // 损坏文件：进入只读保护、如实报错、不覆盖原文件（凭据不可再生，留人工挽救余地）
      fs.writeFileSync(credFile, '{ 这不是 JSON', 'utf8');
      const l3 = store.list();
      ok(l3.ok === false && l3.items.length === 0 && /损坏/.test(String(l3.error)), '凭据库：文件损坏时如实报错且不返回半截数据');
      const s7 = store.save({ name: '新条目', username: 'x' });
      ok(s7.ok === false, '凭据库：损坏态拒绝写入（只读保护）');
      ok(store.remove(idA).ok === false, '凭据库：损坏态拒绝删除');
      eq(fs.readFileSync(credFile, 'utf8'), '{ 这不是 JSON', '凭据库：损坏态不覆盖原文件内容');
      fs.unlinkSync(credFile);
      ok(store.list().ok === true && store.list().items.length === 0, '凭据库：文件被移除后恢复可用（空库）');

      // 符号链接拒写（创建失败的环境跳过，不误判）
      if (process.platform !== 'win32') {
        // 只把「创建符号链接」放进 try：此前 save/list 也包在同一 try 里，任何断言失败都会被
        // catch 静默吞掉（安全回归永远显示通过）。链接创建成功后断言必须真实计分。
        let linkMade = false;
        try { fs.symlinkSync('/tmp/nettopo-cred-evil.json', credFile); linkMade = true; }
        catch (e) { /* 无权限创建链接的环境跳过（下面明确计数） */ }
        if (linkMade) {
          try {
            const s8 = store.save({ name: '链路攻击', username: 'x' });
            ok(s8.ok === false && store.list().ok === false, '凭据库：文件被替换为符号链接时拒绝写入并如实报错');
          } finally { try { fs.unlinkSync(credFile); } catch (e) { /* ignore */ } }
        } else {
          console.log('  - 凭据库：当前环境不支持符号链接，跳过（仅本机能力限制）');
        }
      }
      rmTmp(tmpCS);
    }

    // 告警依赖抑制（AlertDeps）：故障连通分量的根因裁决 / 归并与恢复 / 保守判据
    console.log('== 回归：告警依赖抑制（AlertDeps）（新功能） ==');
    {
      const { AlertDeps } = /** @type {any} */ (require('../../js/alert-deps.js'));
      let now = 1000000;
      const mk = (opts) => new AlertDeps(Object.assign({ now: () => now, graceMs: 60000, failTieMs: 5000, maxChain: 32, maxKeys: 16 }, opts || {}));
      // 拓扑：core(路由器) — dist(交换机) — access(交换机)；acc2 — dist2（dist2 未装探测）
      const R = { 'core@10.0.0.1': 3, 'dist@10.0.0.2': 2, 'access@10.0.0.3': 2, 'acc2@10.0.0.9': 2, 'dist2@10.0.0.8': 2 };
      const N = { 'core@10.0.0.1': '核心路由器', 'dist@10.0.0.2': '汇聚交换机', 'access@10.0.0.3': '接入交换机', 'acc2@10.0.0.9': '接入2', 'dist2@10.0.0.8': '汇聚2' };
      const topo = () => ({
        edges: [['core@10.0.0.1', 'dist@10.0.0.2'], ['dist@10.0.0.2', 'access@10.0.0.3'], ['acc2@10.0.0.9', 'dist2@10.0.0.8']],
        names: N, ranks: R
      });

      const d0 = mk();
      ok(d0.judgeOffline('core@10.0.0.1').suppress === false, '未推送拓扑时：不抑制任何离线通知（行为与旧版一致）');

      const d1 = mk();
      d1.setTopology({ edges: [['acc@10.0.0.9', 'unmon@10.0.0.8']], names: { 'acc@10.0.0.9': '接入' }, ranks: { 'acc@10.0.0.9': 2 } });
      ok(d1.hasMonitoredNeighbor('acc@10.0.0.9') === false, '邻居不在监控清单（未推送其键）时 hasMonitoredNeighbor=false（不做延迟判定）');
      ok(d1.isMonitored('acc@10.0.0.9') === true && d1.isMonitored('unmon@10.0.0.8') === false, 'isMonitored 判据：名单内为真、名单外为假');
      const d1b = mk();
      d1b.setTopology(topo());
      d1b.noteProbe('core@10.0.0.1', false, now - 30000);
      ok(d1b.hasMonitoredNeighbor('dist@10.0.0.2') === true, '邻居在监控清单里时 hasMonitoredNeighbor=true（先失败的那台也会延迟判定）');
      d1b.noteProbe('dist@10.0.0.2', false, now);
      const r1 = d1b.judgeOffline('dist@10.0.0.2');
      ok(r1.suppress === true && r1.rootKey === 'core@10.0.0.1' && r1.rootName === '核心路由器', '上游先失联：下游被抑制并归因到根因设备（' + JSON.stringify(r1) + '）');
      ok(d1b.judgeOffline('core@10.0.0.1').suppress === false, '根因自身（分量里最早失败）照常通知');

      const d3 = mk();
      d3.setTopology(topo());
      ok(d3.judgeOffline('acc2@10.0.0.9').suppress === false, '邻居无探测记录（未知）时不抑制：未监控≠故障，不静默真告警');

      // 同轮齐掉（时间戳毫秒级差异不足以定序）：退回上游度裁决 → 路由器当根
      const d4 = mk();
      d4.setTopology(topo());
      d4.noteProbe('core@10.0.0.1', false, now - 800);
      d4.noteProbe('dist@10.0.0.2', false, now - 400);
      d4.noteProbe('access@10.0.0.3', false, now);
      const r4 = d4.judgeOffline('access@10.0.0.3');
      ok(r4.suppress === true && r4.rootKey === 'core@10.0.0.1' && r4.size === 3, '同轮齐掉：按上游度裁决出核心为根因、下游全部归并（' + JSON.stringify(r4) + '）');
      ok(d4.judgeOffline('dist@10.0.0.2').rootKey === 'core@10.0.0.1', '同一分量内各设备的根因判定一致（汇聚也指向核心）');

      // 非同时失败：更早失败的那台优先，不受上游度影响
      const d4b = mk();
      d4b.setTopology(topo());
      d4b.noteProbe('core@10.0.0.1', false, now - 60000);
      d4b.noteProbe('dist@10.0.0.2', false, now - 1000);
      ok(d4b.judgeOffline('dist@10.0.0.2').rootKey === 'core@10.0.0.1', '失败时刻相差超过容差：按最早失败者定根因（不受上游度干扰）');

      // 中间设备在线时分量断开：下游故障不归因到它上游
      const d4c = mk();
      d4c.setTopology(topo());
      d4c.noteProbe('core@10.0.0.1', false, now - 60000);
      d4c.noteProbe('dist@10.0.0.2', true);
      d4c.noteProbe('access@10.0.0.3', false, now);
      ok(d4c.judgeOffline('access@10.0.0.3').suppress === false, '中间设备在线 → 故障分量断开，下游故障不归因到更上游（路径是通的）');

      // 两设备互连且同时离线：必须且只有一台通知（不会互相归并到谁都不报）
      const dMut = mk();
      dMut.setTopology({ edges: [['a@1', 'b@1']], names: { 'a@1': 'A', 'b@1': 'B' }, ranks: { 'a@1': 2, 'b@1': 2 } });
      dMut.noteProbe('a@1', false, now - 1000);
      dMut.noteProbe('b@1', false, now);
      ok(dMut.judgeOffline('a@1').suppress === false, '互连双设备同时离线：更早失败的一台通知');
      const rMut = dMut.judgeOffline('b@1');
      ok(rMut.suppress === true && rMut.rootKey === 'a@1', '互连双设备同时离线：另一台被归并（不会两台互相归并导致静默）');

      // 恢复归并：根因恢复后下游恢复不再单独通知，聚合名单在根因恢复时给出
      const d5 = mk();
      d5.setTopology(topo());
      d5.noteProbe('core@10.0.0.1', false, now - 60000); d5.noteProbe('dist@10.0.0.2', false, now - 1000); d5.noteProbe('access@10.0.0.3', false, now);
      d5.noteSuppressed('dist@10.0.0.2', 'core@10.0.0.1');
      d5.noteSuppressed('access@10.0.0.3', 'core@10.0.0.1');
      ok(d5.pending().length === 1 && d5.pending()[0].names.length === 2, '归并登记：两台下游设备挂在同一根因下');
      d5.noteProbe('core@10.0.0.1', true);
      const rcRoot = d5.judgeRecover('core@10.0.0.1');
      ok(rcRoot.suppress === false, '根因自身恢复照常通知（不抑制根因）');
      ok(rcRoot.aggregate && rcRoot.aggregate.count === 2 && rcRoot.aggregate.recoveredNames.length === 0 && rcRoot.aggregate.stillDownNames.length === 2,
        '根因恢复时聚合：尚未恢复的下游如实列入「仍不可达」而非谎报已恢复（' + JSON.stringify(rcRoot.aggregate && rcRoot.aggregate.stillDownNames) + '）');
      ok(d5.pending().length === 0, '「仍不可达」的下游解除归并：其离线通知此前未发出，补发是第一条而非重复');
      d5.noteSuppressed('dist@10.0.0.2', 'core@10.0.0.1');
      d5.noteProbe('dist@10.0.0.2', true);
      const rcDown = d5.judgeRecover('dist@10.0.0.2');
      ok(rcDown.suppress === true && rcDown.rootKey === 'core@10.0.0.1', '下游恢复被归并（根因已恢复且未超宽限期）');

      // 根因仍离线时下游自行恢复：照常通知（不漏报）
      const d6 = mk();
      d6.setTopology(topo());
      d6.noteProbe('core@10.0.0.1', false, now - 1000);
      d6.noteSuppressed('dist@10.0.0.2', 'core@10.0.0.1');
      d6.noteProbe('dist@10.0.0.2', true);   // 自己起来了，而核心还挂着
      ok(d6.judgeRecover('dist@10.0.0.2').suppress === false, '根因仍离线时下游恢复照常通知（不因归并而漏报）');

      // 宽限期外：不再归并下游恢复
      const d7 = mk({ graceMs: 60000 });
      d7.setTopology(topo());
      d7.noteProbe('core@10.0.0.1', true);
      d7.noteSuppressed('dist@10.0.0.2', 'core@10.0.0.1');
      now += 61000;
      d7.noteProbe('dist@10.0.0.2', true);
      ok(d7.judgeRecover('dist@10.0.0.2').suppress === false, '超过宽限期的下游恢复各自通知（归并只覆盖同一次故障）');
      now = 1000000;

      // 环与病态拓扑：不无限扩散、不崩
      const d8 = mk({ maxChain: 4 });
      d8.setTopology({ edges: [['a@1', 'b@1'], ['b@1', 'c@1'], ['c@1', 'a@1']], names: {}, ranks: {} });
      d8.noteProbe('a@1', false, now); d8.noteProbe('b@1', false, now); d8.noteProbe('c@1', false, now);
      const r8 = d8.judgeOffline('b@1');
      ok(typeof r8.suppress === 'boolean' && d8.component('a@1').length === 3, '环路拓扑：分量扩散不重复访问节点（成员 ' + d8.component('a@1').length + ' 个）');

      // 邻接表校验：自环忽略、非法项忽略、超限整体拒绝、重推清空旧登记
      const d9 = mk();
      const st1 = d9.setTopology({ edges: [['a@1', 'a@1'], ['b@1', 'b@1'], ['a@1', 'b@1'], 'junk', null], names: { 'a@1': 'A', 'b@1': 'B' }, ranks: { 'a@1': 'x', 'b@1': 2 } });
      ok(st1.ok === true && st1.edges === 1, '邻接表校验：自环与非法项被忽略（有效边 1 条）');
      ok(d9.ranks['a@1'] === undefined && d9.ranks['b@1'] === 2, '上游度校验：非数值被丢弃、合法值保留');
      d9.noteProbe('a@1', false, now); d9.noteSuppressed('b@1', 'a@1');
      d9.setTopology({ edges: [['x@1', 'y@1']], names: {}, ranks: {} });
      ok(d9.pending().length === 0, '重推拓扑后清空既有归并登记（避免引用已不存在的链路）');
      const st2 = d9.setTopology({ edges: new Array(4001).fill(['a@1', 'b@1']), names: {} });
      ok(st2.ok === false, '邻接表超过 4000 条：整体拒绝（不半途截断造成错图）');
      ok(d9.judgeOffline('b@1').suppress === false, '拒绝后仍可继续调用（不抛异常）');

      // 状态表上限：超限淘汰最旧（防无界增长）
      const d10 = mk({ maxKeys: 16 });
      for (let i = 0; i < 40; i++) d10.noteProbe('k' + i + '@1', i % 2 === 0);
      ok(d10.states.size <= 16, '状态表有上限（当前 ' + d10.states.size + ' ≤ 16）');
      ok(d10.states.has('k39@1') === true, '淘汰最旧、保留最新探测状态');
      // 非布尔 ok 不污染状态（未知不等于离线）
      const d11 = mk();
      d11.noteProbe('z@1', undefined);
      ok(d11.states.has('z@1') === false, 'ok 非布尔时保持未知（不写入状态）');
      // 恢复清除失败时刻：新一轮故障不沿用上一轮的时间戳
      const d12 = mk();
      d12.setTopology(topo());
      d12.noteProbe('core@10.0.0.1', false, now - 60000);
      d12.noteProbe('core@10.0.0.1', true);
      ok(d12.failAt.has('core@10.0.0.1') === false, '恢复后清除本轮失败时刻（下一轮故障重新计时）');
    }

    // 配置变更漂移：易变行忽略规则（配置备份判定与摘要）（新功能）
    console.log('== 回归：配置变更忽略规则与漂移摘要（新功能） ==');
    {
      const cb = /** @type {any} */ (require('../../js/config-backup.js'));
      const { normalizeIgnoreRules, applyIgnoreRules, sameAfterIgnore, ConfigBackupStore, DEFAULT_IGNORE_RULES } = cb;
      const bad = DEFAULT_IGNORE_RULES.filter(r => { try { new RegExp(r, 'i'); return false; } catch (e) { return true; } });
      ok(bad.length === 0, '内置默认规则全部可编译（' + DEFAULT_IGNORE_RULES.length + ' 条' + (bad.length ? '，坏：' + bad.join('|') : '') + '）');
      const n1 = normalizeIgnoreRules(['^!\\s*Last configuration change', '', '  ', 'uptime\\s+is']);
      ok(n1.ok === true && n1.rules.length === 2, '规则校验：空行跳过、有效规则保留（' + n1.rules.length + ' 条）');
      const n2 = normalizeIgnoreRules(['^!\\s*Last', '^!\\s*Last']);
      ok(n2.ok === true && n2.rules.length === 1, '规则校验：重复规则静默去重');
      const n3 = normalizeIgnoreRules(['[unclosed']);
      ok(n3.ok === false && /第 1 条/.test(n3.error), '规则校验：非法正则如实指出是第几条（' + n3.error + '）');
      const n4 = normalizeIgnoreRules(['a', 'b', '[x']);
      ok(n4.ok === false && /第 3 条/.test(n4.error), '规则校验：定位到出错的那一条（第 3 条）');
      ok(normalizeIgnoreRules(new Array(31).fill('x')).ok === false, '规则校验：超过 30 条拒绝');
      ok(normalizeIgnoreRules(['x'.repeat(201)]).ok === false, '规则校验：单条超长拒绝');
      ok(normalizeIgnoreRules(['bad\u0000rule']).ok === false, '规则校验：控制字符拒绝');
      ok(normalizeIgnoreRules('not-array').ok === true && normalizeIgnoreRules('not-array').rules.length === 0, '规则校验：非数组输入按空处理');

      const volatileA = 'sysname SW1\n! Last configuration change at 10:00:00\ntime-range x\nuptime is 3 days, 2 hours\ninterface GE0/0/1\n ip address 10.0.0.1 255.255.255.0';
      const volatileB = 'sysname SW1\n! Last configuration change at 22:41:07\ntime-range x\nuptime is 9 days, 11 hours\ninterface GE0/0/1\n ip address 10.0.0.1 255.255.255.0';
      ok(applyIgnoreRules(volatileA, DEFAULT_IGNORE_RULES).indexOf('Last configuration change') < 0, '过滤：命中规则的整行被丢弃');
      ok(applyIgnoreRules(volatileA, DEFAULT_IGNORE_RULES).indexOf('sysname SW1') >= 0, '过滤：未命中的行原样保留');
      eq(applyIgnoreRules('a\r\nb', []), 'a\nb', '过滤：空规则集只做换行归一');
      ok(sameAfterIgnore(volatileA, volatileB, DEFAULT_IGNORE_RULES) === true, '噪声行差异不算变更（时钟/运行时长）');
      ok(sameAfterIgnore(volatileA, volatileB, []) === false, '不过滤时噪声行差异当然算变更（对照）');
      const realB = volatileB.replace('10.0.0.1', '10.0.0.9');
      ok(sameAfterIgnore(volatileA, realB, DEFAULT_IGNORE_RULES) === false, '真实配置改动仍然判定为变更（不误吞）');
      // 真机回归（华为 S6700 / YunShan OS V600R025C10SPC500）：配置头两行时间戳每次保存都会变，
      // 旧默认规则只认思科写法 → 两台完全相同的交换机被跨设备漂移对比报成 2 处差异
      {
        const yA = '!Software Version V600R025C10SPC500\n!Last configuration was updated at 2026-10-06 05:56:41+00:00 by _OPS_\n!Last configuration was saved at 2026-10-06 01:08:28+00:00\nsysname HUAWEI\nreturn';
        const yB = '!Software Version V600R025C10SPC500\n!Last configuration was updated at 2026-10-06 05:57:23+00:00 by _OPS_\n!Last configuration was saved at 2026-10-06 01:09:08+00:00\nsysname HUAWEI\nreturn';
        ok(sameAfterIgnore(yA, yB, DEFAULT_IGNORE_RULES) === true, '真机回归：YunShan OS 配置时间戳属易变行（不算配置变更）');
        const yDiff = ConfigBackupStore.diffConfigText(yA, yB, DEFAULT_IGNORE_RULES);
        const yAdd = []; for (const h of (yDiff.hunks || [])) for (const ln of (h.lines || [])) if (ln.type !== 'same') yAdd.push(ln.text);
        eq(yDiff.changed, false, '真机回归：两台仅时间戳不同的交换机跨设备对比不报漂移（实际差异 ' + yAdd.length + ' 行）');
        const yReal = yB.replace('sysname HUAWEI', 'sysname LSW-2');
        ok(sameAfterIgnore(yA, yReal, DEFAULT_IGNORE_RULES) === false, '真机回归：sysname 变化仍判为真实漂移（规则不误吞）');
      }

      // 跨设备漂移对比（配置备份中心「跨设备对比」）：同一库两台设备各自入库，读出后跨内容 diff
      {
        const tmpX = fs.mkdtempSync(path.join(require('os').tmpdir(), 'nettopo-xdev-'));
        const storeX = new ConfigBackupStore(path.join(tmpX, 'cfg'));
        const cfgXA = 'sysname SW-POOL\ninterface GE0/0/1\n ip address 10.0.0.1 255.255.255.0\nsnmp-agent community read %@public';
        const cfgXB = 'sysname SW-POOL\ninterface GE0/0/1\n ip address 10.0.0.2 255.255.255.0\nsnmp-agent community read %@public\nntp-service unicast-server 10.1.1.1';
        ok(storeX.save('SW-A', '10.0.0.1', cfgXA).ok === true && storeX.save('SW-B', '10.0.0.2', cfgXB).ok === true, '跨设备：两台设备备份各自入库');
        eq(storeX.hosts().items.length, 2, '跨设备：hosts 按设备隔离列出两台');
        const raX = storeX.read('SW-A', '10.0.0.1', storeX.latest('SW-A', '10.0.0.1'));
        const rbX = storeX.read('SW-B', '10.0.0.2', storeX.latest('SW-B', '10.0.0.2'));
        const dX = ConfigBackupStore.diffConfigText(raX.content, rbX.content, DEFAULT_IGNORE_RULES);
        ok(dX.ok === true && dX.changed === true, '跨设备：漂移判定为有变更');
        ok(dX.added === 2 && dX.removed === 1, '跨设备：漂移行计数正确（改址 1 增 1 删 + 新增 ntp 行，实际 +' + dX.added + '/-' + dX.removed + '）');
        ok(dX.summary.indexOf('ntp-service') >= 0, '跨设备：摘要含新增的 ntp 行（' + dX.summary + '）');
        const dSame = ConfigBackupStore.diffConfigText(cfgXA, cfgXA, DEFAULT_IGNORE_RULES);
        ok(dSame.changed === false, '跨设备：同批次同配置对比无漂移（对照）');
      }

      const d1 = ConfigBackupStore.diffConfigText(volatileA, volatileB, DEFAULT_IGNORE_RULES);
      ok(d1.ok === true && d1.changed === false && d1.added === 0 && d1.removed === 0, '带规则的 diff：纯噪声差异 → 无变更');
      ok(d1.ignoredRules === DEFAULT_IGNORE_RULES.length, '带规则的 diff：回报生效的规则条数（' + d1.ignoredRules + '）');
      const d2 = ConfigBackupStore.diffConfigText(volatileA, realB, DEFAULT_IGNORE_RULES);
      ok(d2.ok === true && d2.changed === true && d2.added === 1 && d2.removed === 1, '带规则的 diff：真实改动计数正确（+' + d2.added + '/-' + d2.removed + '）');
      ok(d2.summary.indexOf('+ ip address 10.0.0.9') >= 0 && d2.summary.indexOf('- ip address 10.0.0.1') >= 0,
        '漂移摘要：列出具体变更行（新增在前、删除在后）（' + d2.summary + '）');
      eq(ConfigBackupStore.summarizeDiff({ changed: false, hunks: [] }), '', '漂移摘要：无变更返回空串');
      const many = [];
      for (let i = 0; i < 12; i++) many.push({ type: 'change', lines: [{ type: 'add', text: 'line-' + i }] });
      const s3 = ConfigBackupStore.summarizeDiff({ changed: true, added: 12, removed: 0, hunks: many }, 80);
      ok(s3.length <= 80 && /另有 8 行变化/.test(s3), '漂移摘要：超量折叠并截断（' + s3 + '）');

      // 监控侧集成：忽略规则生效时不新增备份、真实变更时事件带摘要
      const { MonitorManager } = /** @type {any} */ (require('../../js/monitor.js'));
      const tmpIG = fs.mkdtempSync(path.join(require('os').tmpdir(), 'nettopo-ign-'));
      const storeIG = new ConfigBackupStore(path.join(tmpIG, 'cfg'));
      const stubIG = { on() {}, removeListener() {}, write() {}, close() {}, connect() { return { ok: true, id: 's1' }; }, trustFingerprint() { return true; } };
      const mgrIG = new MonitorManager(stubIG, tmpIG, null, { backupStore: storeIG, ignoreRules: () => DEFAULT_IGNORE_RULES });
      const eventsIG = [];
      mgrIG.on('backup', (info) => eventsIG.push(info));
      const jobIG = { key: 'n1@10.0.0.1', deviceId: 'n1', name: '核心SW', host: '10.0.0.1', backup: { skipIfSame: true, command: '', mode: 'shared' }, backupLast: null, logDay: null };
      mgrIG._saveBackup(jobIG, 1, volatileA);
      eq(storeIG.list('核心SW', '10.0.0.1').items.length, 1, '忽略规则集成：首份正常入库');
      eq(eventsIG[0].first, true, '忽略规则集成：首份事件标记 first');
      mgrIG._saveBackup(jobIG, 1, volatileB);
      eq(storeIG.list('核心SW', '10.0.0.1').items.length, 1, '忽略规则集成：仅噪声行变化 → 不新增备份文件（skipIfSame 生效）');
      eq(eventsIG[1].skipped, true, '忽略规则集成：噪声变化事件标记 skipped');
      ok(eventsIG[1].ignoredRules === DEFAULT_IGNORE_RULES.length, '忽略规则集成：事件回报生效规则条数');
      mgrIG._saveBackup(jobIG, 1, realB);
      eq(storeIG.list('核心SW', '10.0.0.1').items.length, 2, '忽略规则集成：真实变更正常新增备份');
      ok(eventsIG[2].changed === true && String(eventsIG[2].summary).indexOf('10.0.0.9') >= 0,
        '忽略规则集成：变更事件携带漂移摘要（' + eventsIG[2].summary + '）');
      // 无规则提供者时行为与旧版一致（原始字节比较）
      const mgrNo = new MonitorManager(stubIG, tmpIG, null, { backupStore: storeIG });
      const evNo = [];
      mgrNo.on('backup', (i) => evNo.push(i));
      const jobNo = { key: 'n2@10.0.0.2', deviceId: 'n2', name: '接入SW', host: '10.0.0.2', backup: { skipIfSame: true, command: '', mode: 'shared' }, backupLast: null, logDay: null };
      mgrNo._saveBackup(jobNo, 1, volatileA);
      mgrNo._saveBackup(jobNo, 1, volatileB);
      eq(storeIG.list('接入SW', '10.0.0.2').items.length, 2, '未注入规则时：噪声行差异照旧新增备份（行为与旧版一致）');
      rmTmp(tmpIG);
    }

    // 团队基线包：合规规则集 / 自定义合规模板 / 自定义配置模板 的导出、清洗与导入（新功能）
    console.log('== 回归：团队基线包导入导出（新功能） ==');
    {
      const store = {};   // 本用例专用 localStorage：验证导入导出的落盘与合并语义
      const origGet = sandbox.localStorage.getItem, origSet = sandbox.localStorage.setItem;
      sandbox.localStorage.getItem = (k) => (Object.prototype.hasOwnProperty.call(store, k) ? store[k] : null);
      sandbox.localStorage.setItem = (k, v) => { store[k] = String(v); };
      try {
        U.loadComplianceRules();
        U.loadComplianceTemplates();
        U.loadCustomCfgTemplates();
        const baseRules = U.complianceRules.length;
        ok(baseRules >= 5, '前置：默认规则集已加载（' + baseRules + ' 条）');
        U.customCfgTemplates = { mytpl: { label: '我的模板', comment: '#', body: 'hostname {name}' } };
        U.saveCustomCfgTemplates();
        U.saveComplianceTemplate('团队基线', U.complianceRules.slice(0, 3));
        U.loadComplianceTemplates();

        const pack = U.buildTeamPack();
        ok(pack.format === U.TEAM_PACK_FORMAT && pack.formatVersion === 1, '打包：含 format 与 formatVersion（' + pack.format + ' v' + pack.formatVersion + '）');
        ok(pack.compliance.rules.length === baseRules, '打包：携带当前规则集（' + pack.compliance.rules.length + ' 条）');
        ok(pack.compliance.templates.length === 1 && pack.compliance.templates[0].name === '团队基线', '打包：携带自定义合规模板');
        ok(Object.keys(pack.cfgTemplates).join(',') === 'mytpl', '打包：携带自定义配置模板（' + Object.keys(pack.cfgTemplates).join(',') + '）');
        ok(typeof pack.exportedAt === 'string' && pack.exportedAt.indexOf('T') > 0, '打包：带导出时间戳');

        const rt = U.parseTeamPack(JSON.stringify(pack));
        ok(rt.ok === true, '往返：解析成功');
        ok(rt.stats.rules === baseRules && rt.stats.rulesDropped === 0, '往返：规则数一致且无丢弃');
        ok(rt.stats.templates === 1 && rt.stats.cfgTemplates === 1, '往返：模板与配置模板数一致');
        ok(rt.pack.appVersion === (U.APP_VERSION || ''), '往返：保留导出来源版本号（' + rt.pack.appVersion + '）');

        ok(U.parseTeamPack('').ok === false, '拒绝：空内容');
        ok(U.parseTeamPack('   ').ok === false, '拒绝：纯空白');
        ok(U.parseTeamPack('{bad json').ok === false && /JSON 解析失败/.test(U.parseTeamPack('{bad json').error), '拒绝：JSON 解析失败并说明原因');
        ok(U.parseTeamPack('[1,2,3]').ok === false, '拒绝：顶层为数组');
        ok(/不是 NetTopo 基线包/.test(U.parseTeamPack('{"format":"other","formatVersion":1}').error), '拒绝：非本软件的 JSON');
        ok(/formatVersion/.test(U.parseTeamPack('{"format":"nettopo-team-pack"}').error), '拒绝：缺 formatVersion');
        ok(/高于本软件支持/.test(U.parseTeamPack('{"format":"nettopo-team-pack","formatVersion":99}').error), '拒绝：包版本高于本机支持');
        ok(/过大/.test(U.parseTeamPack('x'.repeat(600 * 1024)).error), '拒绝：超过 512KB');

        // 清洗：坏正则 / 空名模板 / 全非法规则模板 / 原型污染键，全部丢弃并计数
        const dirty = {
          format: 'nettopo-team-pack', formatVersion: 1,
          compliance: {
            rules: [{ id: 'ok1', name: '正常', pattern: '^sysname' }, { id: 'bad1', name: '坏', pattern: '[unclosed' }],
            templates: [
              { name: '好的', rules: [{ id: 't1', name: 'ok', pattern: '^aaa' }] },
              { name: '', rules: [{ id: 't2', name: 'ok', pattern: '^bbb' }] },
              { name: '全坏', rules: [{ id: 't3', name: 'x', pattern: '[bad' }] },
              { name: '好的', rules: [{ id: 't4', name: 'dup', pattern: '^ccc' }] }
            ]
          },
          cfgTemplates: JSON.parse('{"__proto__":{"label":"攻击"},"constructor":{"label":"攻击"},"safe_key":{"label":"合法","body":"x"}}')
        };
        const dm = U.parseTeamPack(JSON.stringify(dirty));
        ok(dm.ok === true, '清洗：脏包仍可解析（逐项清洗而非整包拒绝）');
        ok(dm.stats.rules === 1 && dm.stats.rulesDropped === 1, '清洗：坏正则丢弃并计数（规则 ' + dm.stats.rules + '，丢弃 ' + dm.stats.rulesDropped + '）');
        ok(dm.stats.templates === 1 && dm.stats.templatesDropped === 3, '清洗：空名/全非法/重名模板丢弃并计数（保留 ' + dm.stats.templates + '，丢弃 ' + dm.stats.templatesDropped + '）');
        ok(Object.keys(dm.pack.cfgTemplates).join(',') === 'safe_key', '清洗：原型污染键（__proto__/constructor）被丢弃，合法键保留（' + Object.keys(dm.pack.cfgTemplates).join(',') + '）');
        ok(dm.stats.cfgTemplatesDropped === 2, '清洗：配置模板丢弃数如实计数（' + dm.stats.cfgTemplatesDropped + '）');
        ok(({}).label === undefined, '清洗：未发生原型污染（Object.prototype 干净）');

        // 合并模式：同 id 规则覆盖、新 id 追加；同名模板覆盖；配置模板键合并
        U.loadComplianceRules();
        const before = U.complianceRules.length;
        const incoming = {
          format: 'nettopo-team-pack', formatVersion: 1,
          compliance: {
            rules: [{ id: U.complianceRules[0].id, name: '被覆盖的规则名', pattern: '^covered', negate: false, enabled: true, group: '', note: '' },
              { id: 'brandnew', name: '新增规则', pattern: '^brandnew', negate: true, enabled: true, group: '认证与授权', note: '' }],
            templates: [{ name: '团队基线', rules: [{ id: 'x1', name: '覆盖后', pattern: '^zzz' }] }, { name: '新模板', rules: [{ id: 'x2', name: 'n', pattern: '^yyy' }] }]
          },
          cfgTemplates: { another: { label: '另一个模板', body: 'y' } }
        };
        const ap = U.parseTeamPack(JSON.stringify(incoming));
        const mg = U.applyTeamPack(ap.pack, 'merge');
        ok(mg.ok === true && mg.mode === 'merge', '导入（合并）：返回应用结果');
        eq(U.complianceRules.length, before + 1, '导入（合并）：同 id 覆盖、新 id 追加（' + before + ' → ' + U.complianceRules.length + '）');
        ok(U.complianceRules.some(r => r.name === '被覆盖的规则名'), '导入（合并）：同 id 规则确实被覆盖');
        U.loadComplianceTemplates();
        ok(U.complianceTemplates.length === 2, '导入（合并）：同名模板覆盖、新模板追加（' + U.complianceTemplates.length + ' 套）');
        ok(U.complianceTemplates.find(t => t.name === '团队基线').rules[0].name === '覆盖后', '导入（合并）：同名模板内容已更新');
        U.loadCustomCfgTemplates();
        ok(Object.keys(U.customCfgTemplates).sort().join(',') === 'another,mytpl', '导入（合并）：配置模板键合并保留原有（' + Object.keys(U.customCfgTemplates).sort().join(',') + '）');
        // 落盘：合并结果确实写进了 localStorage（下次启动仍是这套）
        ok(String(store['nettopo.complianceRules'] || '').indexOf('brandnew') >= 0, '导入（合并）：规则集已落盘');

        // 替换模式：清掉本机其余规则与模板
        const ap2 = U.parseTeamPack(JSON.stringify(incoming));
        const rp = U.applyTeamPack(ap2.pack, 'replace');
        ok(rp.ok === true && rp.mode === 'replace', '导入（替换）：返回替换模式');
        eq(U.complianceRules.length, 2, '导入（替换）：规则集被整体替换（2 条）');
        U.loadComplianceTemplates();
        eq(U.complianceTemplates.length, 2, '导入（替换）：模板集被整体替换');
        U.loadCustomCfgTemplates();
        ok(Object.keys(U.customCfgTemplates).join(',') === 'another', '导入（替换）：配置模板被整体替换（' + Object.keys(U.customCfgTemplates).join(',') + '）');
        ok(U.applyTeamPack(null, 'merge').ok === false, '导入：空包拒绝');
      } finally {
        sandbox.localStorage.getItem = origGet;
        sandbox.localStorage.setItem = origSet;
      }
    }

    // 可用性（SLA）报表：区间统计 / 中断切分 / 明细不足时如实降级（新功能）
    console.log('== 回归：可用性（SLA）报表（新功能） ==');
    {
      const S = /** @type {any} */ (require('../../js/sla-report.js'));
      const B = 10 * 60 * 1000;
      const now = new Date(2026, 8, 17, 15, 30, 0).getTime();
      const from = S.startOfDay(now - 6 * 24 * 60 * 60 * 1000);
      const to = now + 1;
      const N = Math.floor((now - from) / B);
      const mk = (down) => { const out = []; for (let i = 0; i < N; i++) out.push([from + i * B, down(i) ? 0 : 1]); return out; };
      ok(N > 900 && N < 1010, '构造：近 7 天约 ' + N + ' 个 10 分钟桶（' + Math.round(N / 144) + ' 天）');

      const rep = S.buildReport({
        targets: [{ key: 'a@10.0.0.1', name: 'A 核心', host: '10.0.0.1' }, { key: 'b@10.0.0.2', name: 'B 接入', host: '10.0.0.2' }, { key: 'c@10.0.0.3', name: 'C 汇聚', host: '10.0.0.3' }, { key: 'd@10.0.0.4', name: 'D 无采样', host: '10.0.0.4' }],
        series: { 'a@10.0.0.1': mk(() => false), 'b@10.0.0.2': mk(i => i >= 100 && i < 103), 'c@10.0.0.3': mk(i => i >= N - 2) },
        daily: {}, from, to, bucketMs: B, now
      });
      const A = rep.rows.find(r => r.key === 'a@10.0.0.1'), Bb = rep.rows.find(r => r.key === 'b@10.0.0.2'), C = rep.rows.find(r => r.key === 'c@10.0.0.3'), D = rep.rows.find(r => r.key === 'd@10.0.0.4');
      ok(A.uptimePct === 100 && A.outages === 0 && A.longestMs === null, '全程在线：可用率 100%、零中断、最长中断为空（不给「0 秒」噪声）');
      ok(A.source === 'detail' && A.partial === false, '数据来源标注：覆盖全区间时为 10 分钟明细');
      ok(Math.abs(Bb.uptimePct - 99.66) < 0.05, '中断已恢复：可用率按桶计（' + Bb.uptimePct.toFixed(2) + '%）');
      ok(Bb.outages === 1 && Bb.downtimeMs === 3 * B && Bb.mttrMs === 3 * B, '中断切分：连续 3 桶记 1 次中断、时长 30 分、MTTR 30 分');
      ok(C.outages === 1 && C.downtimeMs === 2 * B, '末尾未恢复的中断：按「至今」截断（2 桶 = 20 分，不把未来算进去）');
      ok(D.total === 0 && D.uptimePct === null && D.meetsSla === null, '无采样设备：可用率为空而不是 0%（不误判为全掉线）');
      ok(rep.summary.devices === 4 && rep.summary.sampled === 3, '合计：纳入 4 台、其中有采样 3 台');
      ok(rep.summary.below === 2, '目标线判定：低于 99.9% 的共 ' + rep.summary.below + ' 台（B 99.69% 与 C 99.79%）');
      ok(Math.abs(rep.summary.uptimePct - (A.up + Bb.up + C.up) / (A.total + Bb.total + C.total) * 100) < 1e-6, '合计可用率 = 桶数加权（非各设备简单平均）');
      ok(rep.summary.detailLimited === false, '全部有明细时不给「明细受限」提示');

      // 区间超出明细覆盖：可用率退回按天汇总，中断明细如实留空
      const oldFrom = new Date(2026, 0, 1).getTime(), oldTo = new Date(2026, 0, 8).getTime();
      const rep2 = S.buildReport({
        targets: [{ key: 'a@10.0.0.1', name: 'A 核心' }], series: {}, from: oldFrom, to: oldTo, now,
        daily: { 'a@10.0.0.1': { '20260101': { up: 144, down: 0 }, '20260102': { up: 140, down: 4 }, '20260109': { up: 144, down: 144 } } }
      });
      const r2 = rep2.rows[0];
      ok(Math.abs(r2.uptimePct - (284 / 288) * 100) < 1e-6, '长区间：可用率取自按天汇总且只计区间内的天（' + r2.uptimePct.toFixed(2) + '%）');
      ok(r2.outages === null && r2.downtimeMs === null && r2.longestMs === null, '长区间：中断明细如实留空（日汇总切不出中断起止）');
      ok(r2.source === 'daily' && r2.partial === true, '长区间：数据来源标注为按天汇总且标注为部分口径');
      ok(rep2.summary.detailLimited === true, '长区间：合计里给出「明细受限」标记');

      // 混合口径：可用率来自按天汇总（覆盖整段区间），中断明细来自手上那部分明细桶并标注只覆盖一部分
      const mixFrom = new Date(2026, 0, 1).getTime(), mixTo = new Date(2026, 0, 8).getTime();
      const mixDetailFrom = new Date(2026, 0, 6).getTime();
      const mixBuckets = [];
      for (let i = 0; i < 288; i++) mixBuckets.push([mixDetailFrom + i * B, (i >= 100 && i < 103) ? 0 : 1]);
      const mix = S.buildReport({
        targets: [{ key: 'm@1', name: 'M' }], from: mixFrom, to: mixTo, now, bucketMs: B,
        series: { 'm@1': mixBuckets },
        daily: { 'm@1': { '20260101': { up: 144, down: 0 }, '20260106': { up: 141, down: 3 }, '20260107': { up: 144, down: 0 } } }
      });
      const mr = mix.rows[0];
      ok(mr.source === 'daily' && mr.partial === true, '混合口径：可用率取自覆盖整段区间的按天汇总');
      ok(mr.up === 429 && mr.down === 3, '混合口径：在线/离线采样用日汇总数（' + mr.up + '/' + mr.down + '）');
      ok(mr.outages === 1 && mr.downtimeMs === 3 * B && mr.outagePartial === true, '混合口径：中断明细仍照实给出并标注只覆盖一部分（不因降级而丢弃）');
      ok(mix.summary.outageLimited === true && mix.summary.detailLimited === true, '混合口径：合计同时给出「可用率降级」与「中断明细分段」两个标记');

      // 明细分段（区间两端超出明细）：标 detail-partial，仍给中断明细但明确标注
      const seg = S.buildReport({
        targets: [{ key: 'a@10.0.0.1', name: 'A' }], daily: {}, now,
        series: { 'a@10.0.0.1': mk(i => i >= 5 && i < 8) },
        from: from - 3 * 24 * 60 * 60 * 1000, to
      });
      ok(seg.rows[0].source === 'detail-partial' && seg.rows[0].outages === 1, '明细分段：仍算中断但标注「未覆盖全区间」（' + seg.rows[0].source + '）');
      ok(seg.rows[0].coveragePct < 100, '明细分段：采样覆盖率如实体现在 100% 以下（' + seg.rows[0].coveragePct.toFixed(1) + '%）');

      // 输入容错与格式化
      ok(S.buildReport({}).ok === true && S.buildReport({}).rows.length === 0, '空输入：返回空报表而不是抛异常');
      ok(S.buildReport({ targets: [{ key: '' }, null], series: {} }).rows.length === 0, '空键/空对象：跳过不产生行');
      const badSeries = S.buildReport({ targets: [{ key: 'x@1', name: 'X' }], series: { 'x@1': [null, [1, 1], ['a', 0], [from + 100, 0], [from + 200, 1]] }, from, to, now, bucketMs: B });
      ok(badSeries.rows[0].total === 2, '脏采样：非数组/非数值项被忽略，只统计合法桶（' + badSeries.rows[0].total + '）');
      eq(S.fmtPct(null), '—', '格式化：空可用率显示 —');
      eq(S.fmtPct(100), '100%', '格式化：100% 不显示小数');
      eq(S.fmtPct(99.876), '99.88%', '格式化：接近目标线保留两位');
      eq(S.fmtPct(95.4321), '95.4%', '格式化：低可用率保留一位（不假装精确）');
      eq(S.fmtDur(null), '—', '格式化：空时长显示 —');
      eq(S.fmtDur(45 * 1000), '45 秒', '格式化：秒');
      eq(S.fmtDur(90 * 60 * 1000), '1 时 30 分', '格式化：时分');
      eq(S.fmtDur(50 * 60 * 60 * 1000), '2 天 2 时', '格式化：天时');
      ok(S.rangeOf('last7', now).label === '近 7 天' && S.rangeOf('last30', now).label === '近 30 天', '区间：近 7 天 / 近 30 天标签');
      const tm = S.rangeOf('thisMonth', now), lm = S.rangeOf('lastMonth', now);
      ok(new Date(tm.from).getDate() === 1 && tm.to > tm.from, '区间：本月从 1 号起算（' + new Date(tm.from).toDateString() + '）');
      ok(new Date(lm.from).getMonth() === 7 && new Date(lm.to).getMonth() === 8, '区间：上月是完整自然月（8/1 → 9/1）');
      const cu = S.rangeOf('custom', now, from, to);
      ok(cu.from === from && cu.to === to, '区间：自定义区间原样采用');
      ok(S.rangeOf('custom', now, 500, 100).label === '近 7 天', '区间：自定义参数非法时回退近 7 天（不给出空区间）');
      // outagesOf 直接口径
      const od = S.outagesOf([[0, 1], [B, 0], [2 * B, 0], [3 * B, 1], [4 * B, 0]], B, 4 * B + 5 * 60 * 1000);
      ok(od.outages === 2 && od.downtimeMs === 2 * B + 5 * 60 * 1000 && od.longestMs === 2 * B, '中断切分：两次中断分别计数，末次按 now 截断（' + od.downtimeMs + '）');

      // UptimeStore 日汇总：与明细同口径（同桶覆盖要修正当天计数）
      const { UptimeStore } = /** @type {any} */ (require('../../js/monitor.js'));
      const tmpUp = fs.mkdtempSync(path.join(require('os').tmpdir(), 'nettopo-sla-'));
      const upFile = path.join(tmpUp, 'uptime.json');
      const st = new UptimeStore(upFile);
      // 桶内固定偏移取样：直接取「30 分钟前」会在桶边界附近跨桶（本用例曾因此偶发失败）。
      // 取当天中午所在桶 + 1 分钟处，既稳在桶内，也不会跨天（否则日汇总断言会分裂到两天）。
      const noon = new Date(); noon.setHours(12, 0, 0, 0);
      const bucketBase = Math.floor(noon.getTime() / (10 * 60 * 1000)) * (10 * 60 * 1000);
      const t0 = bucketBase + 60 * 1000;
      const bucketOf = (ts) => Math.floor(ts / (10 * 60 * 1000));
      ok(bucketOf(t0) === bucketOf(t0 + 90 * 1000) && bucketOf(t0) !== bucketOf(t0 + 11 * 60 * 1000), '构造：前两次取样同桶、第三次进新桶（用例前提成立）');
      eq(UptimeStore.dayKeyOf(t0), UptimeStore.dayKeyOf(t0 + 11 * 60 * 1000), '构造：三次取样同属一天（日汇总断言不会分裂到两天）');
      st.record('k@1', true, t0);
      st.record('k@1', true, t0 + 60 * 1000);              // 同桶重复：不重复计数
      eq(st.dailyOf('k@1')[UptimeStore.dayKeyOf(t0)].up, 1, '日汇总：同桶重复探测只计一次');
      st.record('k@1', false, t0 + 90 * 1000);            // 同桶改判：当天 up-1 / down+1
      const d1 = st.dailyOf('k@1')[UptimeStore.dayKeyOf(t0)];
      ok(d1.up === 0 && d1.down === 1, '日汇总：同桶内改判为离线时修正当天计数（' + JSON.stringify(d1) + '）');
      st.record('k@1', false, t0 + 11 * 60 * 1000);       // 新桶
      ok(st.dailyOf('k@1')[UptimeStore.dayKeyOf(t0)].down === 2, '日汇总：新桶累加');
      ok(st.flush() === true && fs.existsSync(upFile), '日汇总：落盘成功');
      const rawUp = JSON.parse(fs.readFileSync(upFile, 'utf8'));
      ok(rawUp.v === 2 && rawUp.series && rawUp.daily, '日汇总：落盘为 v2 结构（series + daily）');
      const st2 = new UptimeStore(upFile);                 // 重新载入：明细与日汇总都要恢复
      ok(st2.series('k@1').length === st.series('k@1').length, '日汇总：重载后明细一致（' + st2.series('k@1').length + ' 桶）');
      ok(st2.dailyOf('k@1')[UptimeStore.dayKeyOf(t0)].down === 2, '日汇总：重载后按天汇总一致');
      // 兼容旧版扁平格式（v1：只有 key→数组）
      const legacy = path.join(tmpUp, 'legacy.json');
      fs.writeFileSync(legacy, JSON.stringify({ 'old@1': [[t0, 1], [t0 + 11 * 60 * 1000, 0]] }), 'utf8');
      const st3 = new UptimeStore(legacy);
      ok(st3.series('old@1').length === 2 && Object.keys(st3.dailyOf('old@1')).length === 0, '兼容：旧版扁平格式可读（日汇总从空开始累积）');
      rmTmp(tmpUp);
    }

    // 二层拓扑推断（SNMP 转发表）：varbind 解析、独占交集判据、共享网段拒绝、桥地址证据（新功能）
    console.log('== 回归：二层拓扑推断（BRIDGE-MIB）（新功能） ==');
    {
      const L = /** @type {any} */ (require('../../js/l2-topo.js'));
      const mk = (id, name, pairs, extra) => Object.assign({
        id, name, host: id + '.1',
        bridgeAddr: (extra && extra.addr) || '',
        portIfIndex: Object.fromEntries(pairs.map(([p, ifx]) => [String(p), ifx])),
        ifNames: Object.fromEntries(pairs.map(([p, ifx]) => [String(ifx), 'GE0/0/' + ifx])),
        fdb: (extra && extra.fdb) || [],
        truncated: !!(extra && extra.truncated)
      }, extra && extra.raw ? extra.raw : {});

      // MAC 归一与噪声过滤
      eq(L.normMac('AA:BB:CC:00:11:22'), 'aabbcc001122', 'MAC 归一：冒号/大小写统一为 12 位小写');
      eq(L.normMac('aabb.cc00.1122'), 'aabbcc001122', 'MAC 归一：点分格式');
      eq(L.normMac('nope'), '', 'MAC 归一：非法输入返回空串');
      ok(L.isNoiseMac('ffffffffffff') === true && L.isNoiseMac('01005e000001') === true, '噪声过滤：广播与组播 MAC 不参与推断');
      ok(L.isNoiseMac('000000000000') === true && L.isNoiseMac('aabbcc001122') === false, '噪声过滤：全零排除、单播保留');
      eq(L.macFromOidSuffix('1.3.6.1.2.1.17.4.3.1.2.170.187.204.0.17.34'), 'aabbcc001122', 'OID 索引 → MAC（末 6 段十六进制）');
      eq(L.macFromOidSuffix('1.2.3'), '', 'OID 索引段数不足返回空串');

      // varbind 解析
      eq(L.parseBridgeAddr([{ oid: '1.3.6.1.2.1.17.1.1.0', value: 'AA BB CC 00 11 22' }]), 'aabbcc001122', '解析：桥地址（hex-string）');
      eq(L.parseBridgeAddr([{ oid: 'x', value: '170.187.204.0.17.34' }]), 'aabbcc001122', '解析：桥地址（6 段点分十进制回退）');
      eq(L.parseBridgeAddr([]), '', '解析：无绑定时桥地址为空');
      eq(JSON.stringify(L.parsePortIfIndex([{ oid: '1.3.6.1.2.1.17.1.4.1.2.5', value: '101' }])), '{"5":101}', '解析：桥端口 → ifIndex');
      eq(JSON.stringify(L.parseIfNames([{ oid: '1.3.6.1.2.1.31.1.1.1.1.101', value: 'GE0/0/24' }])), '{"101":"GE0/0/24"}', '解析：ifName 表');
      const fdb = L.parseFdb(
        [{ oid: '1.3.6.1.2.1.17.4.3.1.1.170.187.204.0.17.34', value: 'aabbcc001122' }],
        [{ oid: '1.3.6.1.2.1.17.4.3.1.2.170.187.204.0.17.34', value: '5' }],
        [{ oid: '1.3.6.1.2.1.17.4.3.1.3.170.187.204.0.17.34', value: '3' }]
      );
      ok(fdb.length === 1 && fdb[0].mac === 'aabbcc001122' && fdb[0].port === 5 && fdb[0].status === 3, '解析：转发表三张表按 MAC 索引合并（' + JSON.stringify(fdb) + '）');
      ok(L.parseFdb([], [{ oid: '1.3.6.1.2.1.17.4.3.1.2.170.187.204.0.17.34', value: '5' }], []).length === 1, '解析：缺 address 表时用 port 表索引回退');

      // 推断：基本链路
      const shared = ['aabbcc000001', 'aabbcc000002', 'aabbcc000003'];
      const A = mk('a', 'SW-A', [[1, 24]], { addr: '00aa00000001', fdb: shared.map(m => ({ mac: m, port: 1, status: 3 })) });
      const B = mk('b', 'SW-B', [[2, 24]], { addr: '00aa00000002', fdb: shared.map(m => ({ mac: m, port: 2, status: 3 })) });
      const r1 = L.inferLinks([A, B]);
      ok(r1.links.length === 1, '推断：两端独占交集 → 一条链路');
      ok(r1.links[0].aIf === 'GE0/0/24' && r1.links[0].bIf === 'GE0/0/24', '推断：端口名走 dot1dBasePortIfIndex → ifName 映射（' + r1.links[0].aIf + '/' + r1.links[0].bIf + '）');
      ok(r1.links[0].unique === 3 && r1.links[0].shared === 3, '推断：独占/共有 MAC 计数正确（' + r1.links[0].unique + '/' + r1.links[0].shared + '）');
      ok(r1.links[0].confidence === 'medium' && r1.links[0].evidence.join('/').indexOf('独占交集') >= 0, '推断：置信度与证据（' + r1.links[0].confidence + '：' + r1.links[0].evidence.join('、') + '）');

      // 共享网段：交集 MAC 在 A 的两个端口都出现 → 不判链路（这是二层推断最容易出错的地方）
      const A2 = mk('a', 'SW-A', [[1, 24], [2, 24]], { fdb: shared.flatMap(m => [{ mac: m, port: 1, status: 3 }, { mac: m, port: 2, status: 3 }]) });
      const r2 = L.inferLinks([A2, B]);
      ok(r2.links.length === 0 && r2.stats.skippedNoUnique === 1, '推断：交集 MAC 在别处也出现 → 判为共享网段、不出链路（skippedNoUnique=' + r2.stats.skippedNoUnique + '）');

      // 桥地址证据：不需要转发表交集也成立（交换机通常不把自己的桥 MAC 学进转发表）
      const A3 = mk('a', 'SW-A', [[1, 24]], { addr: '00aa00000001', fdb: [{ mac: '00bb00000009', port: 1, status: 3 }] });
      const B3 = mk('b', 'SW-B', [[9, 24]], { addr: '00bb00000009', fdb: [{ mac: '00aa00000001', port: 9, status: 3 }] });
      const r3 = L.inferLinks([A3, B3]);
      ok(r3.links.length === 1 && r3.links[0].confidence === 'high' && r3.links[0].evidence.join('').indexOf('桥地址命中') >= 0, '推断：双方各自看到对方桥 MAC → 强证据链路（' + (r3.links[0] && r3.links[0].confidence) + '）');
      const r3b = L.inferLinks([A3, mk('b', 'SW-B', [[9, 24]], { addr: '00bb00000009', fdb: [] })]);
      ok(r3b.links.length === 0, '推断：只有单向看到桥 MAC 不算链路（防泛洪误判）');

      // 一对多：A 的两个端口分别连 B、C
      const A5 = mk('a', 'SW-A', [[1, 24], [2, 24]], { fdb: [{ mac: 'aabbcc00000b', port: 1, status: 3 }, { mac: 'aabbcc00000c', port: 2, status: 3 }] });
      const B5 = mk('b', 'SW-B', [[5, 24]], { fdb: [{ mac: 'aabbcc00000b', port: 5, status: 3 }] });
      const C5 = mk('c', 'SW-C', [[7, 24]], { fdb: [{ mac: 'aabbcc00000c', port: 7, status: 3 }] });
      const r5 = L.inferLinks([A5, B5, C5]);
      ok(r5.links.length === 2, '推断：一台设备的多个端口分别连不同设备（' + r5.links.length + ' 条）');

      // 歧义：同一对设备之间两个端口并列最优 → 只报疑似、不判链路
      const A6 = mk('a', 'SW-A', [[1, 24], [2, 24]], { fdb: [{ mac: 'aabbcc00000d', port: 1, status: 3 }, { mac: 'aabbcc00000e', port: 2, status: 3 }] });
      const B6 = mk('b', 'SW-B', [[5, 24], [6, 24]], { fdb: [{ mac: 'aabbcc00000d', port: 5, status: 3 }, { mac: 'aabbcc00000e', port: 6, status: 3 }] });
      const r6 = L.inferLinks([A6, B6]);
      ok(r6.links.length === 0 && r6.ambiguous.length >= 1, '推断：多端口并列最优 → 只报疑似不判链路（疑似 ' + r6.ambiguous.length + ' 条）');
      ok(r6.ambiguous[0] && /并列最优|不一致/.test(r6.ambiguous[0].reason), '推断：疑似条目给出原因（' + (r6.ambiguous[0] && r6.ambiguous[0].reason) + '）');

      // 截断降级：采集被上限截断时置信度下调并注明
      const r7 = L.inferLinks([mk('a', 'SW-A', [[1, 24]], { addr: '00aa00000001', truncated: true, fdb: [{ mac: '00bb00000009', port: 1, status: 3 }] }),
        mk('b', 'SW-B', [[9, 24]], { addr: '00bb00000009', fdb: [{ mac: '00aa00000001', port: 9, status: 3 }] })]);
      ok(r7.links[0].confidence === 'medium' && r7.links[0].truncated === true && r7.links[0].note.indexOf('截断') >= 0, '推断：采集截断时置信度下调并注明（' + r7.links[0].confidence + '）');
      ok(r7.stats.truncated === 1, '推断：统计里标出截断设备数');

      // 输入容错与边界
      ok(L.inferLinks([]).ok === true && L.inferLinks(null).links.length === 0, '容错：空输入返回空结果');
      ok(L.inferLinks([A]).links.length === 0, '容错：单台设备不可能成链路');
      ok(L.inferLinks([mk('a', 'A', [[1, 24]], { fdb: [{ mac: 'zzz', port: 1, status: 3 }] }), B]).links.length === 0, '容错：非法 MAC 被忽略');
      ok(L.inferLinks([A, mk('b', 'B', [[2, 24]], { fdb: [{ mac: 'aabbcc000001', port: 2, status: 3 }, { mac: 'aabbcc000002', port: 2, status: 3 }] })]).links[0].unique === 2, '推断：部分交集也算（独占 2 个）');
      const many = L.inferLinks([A, B], { maxLinks: 1 });
      ok(many.links.length === 1, '边界：maxLinks 生效');
      eq(L.portLabel({ portIfIndex: {}, ifNames: {} }, 7), '桥端口 7', '端口名缺失时回退为「桥端口 N」');

      // 合并成图连线：带 inferred 标记，清洗（sanitizeGraph）后仍保留
      const gl = L.toGraphLinks(r1.links, { uid: (() => { let n = 0; return () => 'lt' + (++n); })() });
      ok(gl.length === 1 && gl[0].inferred === true && gl[0].inferredBy === 'snmp-l2' && gl[0].a === 'a' && gl[0].b === 'b', '合并：产出带 inferred 标记的连线');
      ok(gl[0].note.indexOf('推断') >= 0, '合并：备注写明推断来源（' + gl[0].note + '）');
      const nodes = [{ id: 'a', name: 'SW-A', type: 'switch', x: 0, y: 0, w: 160, h: 56 }, { id: 'b', name: 'SW-B', type: 'switch', x: 300, y: 0, w: 160, h: 56 }];
      const cleaned = U.sanitizeGraph(nodes, gl, []);
      ok(cleaned.links.length === 1 && cleaned.links[0].inferred === true && cleaned.links[0].inferredBy === 'snmp-l2',
        '合并：推断标记能过 sanitizeGraph 字段白名单（否则合并/导入/打开工程时会被静默抹掉，推断结果就冒充实测）');
      ok(cleaned.links[0].evidence.length <= 200, '合并：证据文本限长（防工程膨胀）');
    }

    // 机房平面图底图：清洗（体积/格式/几何钳制）与导出取景（新功能）
    console.log('== 回归：机房平面图底图（新功能） ==');
    {
      const PNG1 = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8DwHwAFAAH/q842iQAAAABJRU5ErkJggg==';
      const su = U.sanitizeUnderlay;
      const a = su({ dataUrl: PNG1, name: '机房 A 平面图', x: 100, y: 50, w: 1200, h: 900, opacity: 0.5 });
      ok(a && a.dataUrl === PNG1 && a.x === 100 && a.w === 1200, '清洗：合法 PNG 底图保留几何');
      ok(a.visible === true && a.locked === false && a.adjust === false, '清洗：缺省可见、未锁定、非调整态');
      eq(a.name, '机房 A 平面图', '清洗：名称保留');
      eq(su({ dataUrl: PNG1 }).opacity, 0.85, '清洗：未给不透明度时默认 0.85（能看清底图也不盖住设备）');
      ok(su({ dataUrl: PNG1, opacity: 5 }).opacity === 1 && su({ dataUrl: PNG1, opacity: -3 }).opacity === 0.05, '清洗：不透明度钳制到 0.05~1');
      ok(su({ dataUrl: PNG1, w: 1, h: 1 }).w === 40 && su({ dataUrl: PNG1, w: 1, h: 1 }).h === 40, '清洗：尺寸下限 40（防缩成一个点找不回来）');
      ok(su({ dataUrl: PNG1, w: 1 }).h === 800, '清洗：只给宽时高取默认 800（未给即默认，不做「按宽度推算」的臆测）');
      ok(su({ dataUrl: PNG1, x: 1e9 }).x === 1e6 && su({ dataUrl: PNG1, y: -1e9 }).y === -1e6, '清洗：坐标钳制到 ±1e6');
      ok(su({ dataUrl: PNG1, w: 'abc' }).w === 1200, '清洗：尺寸非数值回退默认宽');
      ok(su(null) === null && su({}) === null && su({ dataUrl: '' }) === null, '清洗：空/无图一律返回 null');
      ok(su({ dataUrl: 'data:text/html;base64,PHNjcmlwdD4=' }) === null, '清洗：非图片 dataURL 拒绝');
      ok(su({ dataUrl: 'javascript:alert(1)' }) === null, '清洗：javascript: 伪协议拒绝');
      ok(su({ dataUrl: PNG1.replace('base64,', 'base64,QUFB" onload="x') }) === null, '清洗：base64 载荷里塞引号（属性逃逸尝试）拒绝');
      ok(su({ dataUrl: 'data:image/svg+xml;base64,' + 'A'.repeat(6 * 1024 * 1024 + 10) }) === null, '清洗：超过 6MB 上限拒绝（防工程文件被单张图撑爆）');
      ok(su({ dataUrl: 'data:image/svg+xml;base64,PHN2Zy8+' }) !== null, '清洗：SVG 底图允许（与设备图标同一套 image/href 安全上下文）');

      // 导出：底图参与取景并画在最底层
      const graph = { nodes: [{ id: 'n1', name: 'SW1', type: 'switch', x: 300, y: 300, w: 160, h: 56 }], links: [], texts: [], regions: [] };
      const svgNo = sandbox.TopoPdf.buildSvgImage(graph, {});
      ok(svgNo.indexOf('<image') < 0, '导出：无底图时不产生 image 元素');
      const svgYes = sandbox.TopoPdf.buildSvgImage(Object.assign({ underlay: su({ dataUrl: PNG1, x: 0, y: 0, w: 2000, h: 1000, opacity: 0.4 }) }, graph), {});
      ok(svgYes.indexOf('<image') > 0, '导出：有底图时输出 image 元素');
      ok(svgYes.indexOf('opacity="0.4"') > 0, '导出：底图不透明度沿用画布设置');
      ok(svgYes.indexOf('href="data:image/png;base64,') > 0 && svgYes.indexOf('xlink:href="data:image/png;base64,') > 0, '导出：image 同时写 href 与 xlink:href（兼容老渲染器）');
      // 用了 xlink: 前缀就必须在根元素声明 xmlns:xlink —— 否则 SVG 按 XML 解析时报
      // 「Namespace prefix xlink ... is not defined」致命错误：Image 加载失败 → PNG/PDF 导出全废、
      // 导出的 .svg 打不开。此前测试只查 '<image' 字符串，放过了这条。
      ok(svgYes.indexOf('xmlns:xlink="http://www.w3.org/1999/xlink"') > 0, '导出：根元素声明 xmlns:xlink（xlink:href 才合法，否则导出件是坏 XML）');
      ok(svgYes.indexOf('xlink:') < 0 || svgYes.slice(0, svgYes.indexOf('>')).indexOf('xmlns:xlink=') > 0, '导出：凡出现 xlink: 前缀，根元素必有对应声明');
      ok(svgNo.indexOf('xmlns:xlink=') > 0, '导出：无底图时同样带命名空间声明（结构稳定，便于下游 XML 解析）');
      const wNo = Number((svgNo.match(/width="(\d+)"/) || [])[1] || 0);
      const wYes = Number((svgYes.match(/width="(\d+)"/) || [])[1] || 0);
      ok(wYes > wNo, '导出：底图参与取景（画布宽度随底图扩大，' + wNo + ' → ' + wYes + '）');
      ok(svgYes.indexOf('<image') < svgYes.indexOf('SW1'), '导出：image 画在设备之前（垫在最底层；白底 rect 仍在最前）');
      const svgHidden = sandbox.TopoPdf.buildSvgImage(Object.assign({ underlay: su({ dataUrl: PNG1, visible: false }) }, graph), {});
      ok(svgHidden.indexOf('<image') < 0, '导出：底图被隐藏时不输出（导出件与屏幕所见一致）');
    }

    // 交互式拓扑 HTML 导出：自包含、可点击详情、防注入、带监控状态（新功能）
    console.log('== 回归：交互式拓扑 HTML 导出（新功能） ==');
    {
      const nodes = [
        { id: 'n1', name: '核心SW', type: 'switch', x: 100, y: 100, w: 160, h: 56, mgmt: '10.0.0.1', model: 'S5720', osver: 'V200R019', note: '机房A' },
        { id: 'n2', name: '<img src=x onerror=alert(1)>', type: 'router', x: 400, y: 100, w: 160, h: 56, mgmt: '10.0.0.2', note: '"><script>alert(2)</script>' }
      ];
      const links = [{ id: 'l1', a: 'n1', b: 'n2', aIf: 'GE0/0/1', bIf: 'GE0/0/24', bw: 1000, note: '主干' }];
      const html = U.buildInteractiveHtml({ nodes, links, regions: [{ id: 'r1', name: '核心区', color: '#6366f1', x: 60, y: 60, w: 600, h: 200 }], monitorStatus: { n1: { state: 'monitoring', text: '监控中' }, n2: { state: 'offline', text: '探测失败' } }, title: '测试拓扑', appVersion: 'vTEST' });
      ok(html.indexOf('<!DOCTYPE html>') === 0 && html.indexOf('</html>') > 0, '结构：产出完整 HTML 文档');
      ok(html.indexOf('核心SW') > 0 && html.indexOf('GE0/0/1') > 0 && html.indexOf('核心区') > 0, '内容：含设备名、接口与区域');
      ok(html.indexOf('data-mgmt="10.0.0.1"') > 0 && html.indexOf('data-model="S5720"') > 0, '内容：设备详情字段（管理地址/型号）进了数据集');
      ok(html.indexOf('监控中') > 0 && html.indexOf('#22c55e') > 0 && html.indexOf('#ef4444') > 0, '内容：监控状态文案与状态点颜色（在线绿/离线红）');
      ok(html.indexOf('addEventListener') > 0 && html.indexOf('class="nd"') > 0, '交互：内置点击设备看详情的脚本（无需外部依赖）');
      ok(html.indexOf('<img src=x onerror') < 0 && html.indexOf('<script>alert(2)') < 0, '安全：设备名/备注里的标签被转义，不产生可执行元素');
      ok(html.indexOf('&lt;img src=x onerror=alert(1)&gt;') > 0, '安全：恶意内容以转义文本形式呈现');
      // xmlns 是 XML 命名空间（不是网络请求），只查真正会发起请求的引用形式
      ok(!/(?:src|href)=\"https?:/i.test(html) && html.indexOf('<link') < 0 && html.indexOf('@import') < 0 && html.indexOf('//cdn') < 0, '自包含：不引用任何外网资源（离线可看；xmlns 命名空间不算）');
      ok(html.indexOf('new Function') < 0 && html.indexOf('eval(') < 0, '自包含：不使用 eval / new Function');
      const html2 = U.buildInteractiveHtml({ nodes, links: [{ id: 'l1', a: 'n1', b: 'n2', inferred: true }] });
      ok(html2.indexOf('stroke-dasharray="5 5"') > 0, '渲染：推断链路在导出件里同样是虚线（与画布口径一致）');
      const html3 = U.buildInteractiveHtml({ nodes, links });
      ok(html3.indexOf('stroke-dasharray="5 5"') < 0, '渲染：普通链路实线');
      const empty = U.buildInteractiveHtml({});
      ok(empty.indexOf('<!DOCTYPE html>') === 0 && empty.indexOf('设备 0 台') > 0, '边界：空拓扑也能导出（不抛异常）');
      ok(U.buildInteractiveHtml({ nodes, title: 'x'.repeat(200) }).indexOf('x'.repeat(81)) < 0, '边界：标题限长（防超长标题）');
    }

};

if (require.main === module) {
  module.exports()
    .then(() => process.exit(H.finish() ? 1 : 0))
    .catch((err) => { console.error(err); process.exit(1); });
}
