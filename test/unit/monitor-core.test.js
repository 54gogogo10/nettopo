// @ts-check
/* NetTopo 分域测试：设备监控核心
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
    const { MonitorManager, sanitizeFilename } = /** @type {any} */ (require('../../js/monitor.js'));
    // 0b) verifyFingerprint 只读查询（fp 省略）：交互式首连静默放行判定，不写库
    {
      const fpSelf = { trusted: new Map(), _saveTrust: () => { fpSelf.saved = true; } };
      const vf = MonitorManager.prototype.verifyFingerprint;
      const peek = (h, p) => vf.call(fpSelf, h, p, '');
      const first = peek('10.255.0.9', 22);
      ok(first.ok === true && first.first === true && !fpSelf.saved, '指纹 peek：未知主机返回 first 且不写库');
      // 显式钉扎后再 peek：返回钉扎值
      const pin = vf.call(fpSelf, '10.255.0.9', 22, 'SHA256:abc');
      ok(pin.ok === true && pin.first === true, '指纹钉扎：首连写入');
      const again = peek('10.255.0.9', 22);
      ok(again.ok === true && again.first === false && again.fp === 'SHA256:abc', '指纹 peek：已钉扎返回钉扎值（交互式静默放行判据）');
    }
    // 0) sanitizeFilename 路径穿越回归（R3 修复：正则曾写成 "/字符类" 永不匹配）
    eq(sanitizeFilename('..\\..\\escape'), '____escape', 'sanitizeFilename 剔除 ..（防路径穿越）');
    eq(sanitizeFilename('a/b'), 'a_b', 'sanitizeFilename 剔除斜杠');
    eq(sanitizeFilename('my:device'), 'my_device', 'sanitizeFilename 剔除冒号');
    eq(sanitizeFilename('ok-name'), 'ok-name', 'sanitizeFilename 正常名不变');
    eq(sanitizeFilename('R1.core'), 'R1.core', 'sanitizeFilename 保留单点');
    eq(sanitizeFilename('abc.'), 'abc', 'sanitizeFilename 剔除尾点');
    eq(sanitizeFilename(''), 'device', 'sanitizeFilename 空值兜底');
    eq(sanitizeFilename('CON'), '_CON', 'sanitizeFilename 拦截 Windows 保留名 CON');
    eq(sanitizeFilename('NUL.log'), '_NUL.log', 'sanitizeFilename 拦截保留名 NUL.log（带扩展名）');
    eq(sanitizeFilename('com1'), '_com1', 'sanitizeFilename 拦截保留名 com1（大小写不敏感）');
    eq(sanitizeFilename('console'), 'console', '普通名含保留名前缀不受影响');
    eq(sanitizeFilename('nul.a.b'), '_nul.a.b', 'sanitizeFilename 拦截保留名多级扩展名（nul.a.b，词干判定）');
    eq(sanitizeFilename('com1.tar.gz'), '_com1.tar.gz', 'sanitizeFilename 拦截保留名多级扩展名（com1.tar.gz）');
    eq(sanitizeFilename('lpt1x.log'), 'lpt1x.log', 'lpt1x 等非保留词干不受影响');
    const tmpBase = fs.mkdtempSync(path.join(require('os').tmpdir(), 'nettopo-mon-test-'));
    const stubShell = { on() {}, connect() { return { ok: true, id: 's1' }; }, close() {}, trustFingerprint() { return true; } };
    const mgr = new MonitorManager(stubShell, tmpBase, null, {});
    // 1) expectFp 透传：渲染层复用 Web Shell 已信任指纹时严格比对，不能丢弃
    const v1 = mgr._validate({ key: 'n1@10.0.0.1', host: '10.0.0.1', commands: ['show version'], expectFp: 'SHA256:abc==' });
    eq(v1.ok, true, '监控参数校验通过');
    eq(v1.cfg.expectFp, 'SHA256:abc==', 'expectFp 透传（不丢失）');
    // 2) 告警正则：嵌套量词模式启发式拒绝（主进程同步执行防灾难性回溯）
    const v2 = mgr._validate({ key: 'n2@10.0.0.2', host: '10.0.0.2', commands: ['x'], alerts: ['(a+)+', 'error|down'] });
    eq(v2.ok, true, '含被拒正则时任务仍可启动');
    eq(v2.cfg.alerts.length, 1, '嵌套量词模式 (a+)+ 被启发式拒绝');
    eq(v2.cfg.alerts[0].pattern, 'error|down', '正常正则保留');
    // 2b) 备份/指标命令的控制字符剔除（与 commands/onConnect 同口径）：命令原样发往设备，
    // 中段的单个 \r 既不被 /\r?\n/ 拆开也去不掉（pty 的 ICRNL 当回车）→ 可在「仅读取」模式下
    // 注入第二条写命令，`display current-configuration\rreload` 就是一条可用的绕过
    const vCC = mgr._validate({
      key: 'n3@10.0.0.3', host: '10.0.0.3', commands: ['show version'], readOnly: true,
      backup: { enabled: true, command: ['display current-configuration\rreload'] },
      metrics: { enabled: true, command: ['LC_ALL=C df -P\rmkfs.ext4 /dev/sda1'] },
      onConnect: ['screen-length 0 temporary\u0001']
    });
    eq(vCC.ok, true, '含控制字符的命令仍可启动（清洗而非整批拒绝）');
    eq(vCC.cfg.backup.commands[0], 'display current-configurationreload', '备份命令：控制字符被剔除（\r 不再能注入第二条命令）');
    ok(!/[\u0000-\u001f\u007f]/.test(vCC.cfg.metrics.commands[0]), '指标命令：控制字符被剔除');
    ok(!/[\u0000-\u001f\u007f]/.test(vCC.cfg.onConnect[0]), '连接时命令：控制字符被剔除（原有口径保持）');
    // 3) 超长无换行输出强制断行（lineBuf 上限，防主进程内存无界增长）
    const job = mgr._newJob(v1.cfg);
    job.logStream = { bytesWritten: 0, write() {} };
    mgr.jobs.set(job.key, job);
    mgr._bySid.set('s1', job.key);
    mgr._onOutput('s1', 'x'.repeat(300 * 1024));
    ok(job.lineBuf.length <= 256 * 1024, '无换行超长输出被强制断行（lineBuf 不超限，实际 ' + job.lineBuf.length + '）');
    // 4) 首连指纹自动信任并发出 trust 事件（主进程据此弹系统通知）
    /** @type {any} 信任事件载荷（由 mgr.on('trust') 回调异步写入） */
    let trustEvt = null;
    mgr.on('trust', (i) => { trustEvt = i; });
    mgr._handleFingerprint(job, { fp: 'SHA256:test' });
    ok(trustEvt && trustEvt.fp === 'SHA256:test' && trustEvt.host === '10.0.0.1', '首连信任触发 trust 事件');
    eq(mgr.trusted.get('10.0.0.1'), 'SHA256:test', '指纹已记录');
    // 5) 指纹变化拒绝连接且不篡改已信任记录
    /** @type {any} 错误状态事件载荷（由 mgr.on('status') 回调异步写入） */
    let errEvt = null;
    mgr.on('status', (i) => { if (i.state === 'error') errEvt = i; });
    mgr._handleFingerprint(job, { fp: 'SHA256:other' });
    ok(errEvt && errEvt.text.indexOf('中间人') >= 0, '指纹变化拒绝连接（疑似中间人）');
    eq(mgr.trusted.get('10.0.0.1'), 'SHA256:test', '已信任指纹不被篡改');
    // 6) 会话就绪门槛（回归：首条命令打在设备 banner/登录期会被吞，必须先等提示符）
    //    _onOutput 收提示符行（<SW1>/[SW1]/R1#/Huawei> 等）后才置 _ready
    {
      const job2 = mgr._newJob(v1.cfg);
      job2.logStream = { bytesWritten: 0, write() {} };
      mgr.jobs.set(job2.key, job2); mgr._bySid.set('s1', job2.key);
      eq(job2._ready, false, '新任务初始未就绪');
      mgr._onOutput('s1', 'Device init...\r\n<SW1>\r\n');
      ok(job2._ready === true, '收到提示符行后会话就绪（banner 期间输出不影响）');
      const job3 = mgr._newJob(v1.cfg);
      job3.logStream = { bytesWritten: 0, write() {} };
      mgr.jobs.set(job3.key, job3); mgr._bySid.set('s1', job3.key);
      mgr._onOutput('s1', 'Info: config...\r\nsysname SW1\r\n');
      eq(job3._ready, false, '无提示符行（仅正文）不触发就绪');
      // 提示符形态覆盖：华为用户/系统视图 + 思科风格 + H3C。
      const promptShapes = ['<SW1>', '<SW1> ', '[SW1]', 'R1>', 'R1#', 'Huawei>', '[H3C-GigabitEthernet0/0/0]'];
      let pShapeOk = true;
      for (const p of promptShapes) {
        const j = mgr._newJob(v1.cfg); j.logStream = { bytesWritten: 0, write() {} };
        j.key = 'pshape' + promptShapes.indexOf(p);
        mgr.jobs.set(j.key, j); mgr._bySid.set('s1', j.key);
        mgr._onOutput('s1', p + '\r\n');
        if (j._ready !== true) { pShapeOk = false; console.log('  提示符未识别: ' + JSON.stringify(p)); }
      }
      ok(pShapeOk, '常见厂商提示符全部识别为就绪');
      // 冒烟暴露的两类漏判（R4 修复）：提示符粘连协商残渣/回显、裸提示符（如思科 SSH 的 "> "）
      {
        const j5 = mgr._newJob(v1.cfg); j5.logStream = { bytesWritten: 0, write() {} };
        j5.key = 'promptdirty'; mgr.jobs.set(j5.key, j5); mgr._bySid.set('s1', j5.key);
        mgr._onOutput('s1', 'R1> \uFFFD..x(\r\n');
        eq(j5._ready, true, '提示符粘连协商残渣（R1> <FFFD>..x(）仍判就绪');
        const j6 = mgr._newJob(v1.cfg); j6.logStream = { bytesWritten: 0, write() {} };
        j6.key = 'promptbare'; mgr.jobs.set(j6.key, j6); mgr._bySid.set('s1', j6.key);
        mgr._onOutput('s1', 'SSH-READY\r\n> '); // 裸提示符无换行结尾：残留在 lineBuf
        const t6 = Date.now();
        const got6 = await mgr._waitReady(j6, j6.gen, 2000);
        ok(got6 === true && (Date.now() - t6) < 1500, 'lineBuf 残段中的裸提示符（> ）判就绪（不等满超时）');
      }
      // _waitReady 超时兜底：设备长时间无提示符也不阻塞
      {
        const j4 = mgr._newJob(v1.cfg); j4.logStream = { bytesWritten: 0, write() {} };
        const t0 = Date.now();
        const gotReady = await mgr._waitReady(j4, j4.gen, 300);
        ok(gotReady === false && (Date.now() - t0) < 3000, '就绪等待超时返回且不长时间阻塞');
      }
    }
    // 7) cleanBackupLines：系统视图提示符（[SW1]）/ Telnet 协商残渣粘连行（<SW1>\uFFFD..x(）必须剔除
    {
      const { cleanBackupLines } = /** @type {any} */ (require('../../js/monitor.js'));
      const cmds2 = ['screen-length 0 temporary', 'display current-configuration'];
      const got = cleanBackupLines([
        '[SW1]',                                       // 系统视图提示符（旧正则漏剔）
        '<SW1>\uFFFD\u0001\u0003\u001f\u0000x\u0000(',  // 提示符+协商残渣粘连（own 连接空行探测常见）
        '[SW1]screen-length 0 temporary',              // 首条命令回显（带提示符前缀）
        '<SW1>display current-configuration',          // 次条命令回显
        '#',
        'sysname SW1',
        'return'
      ], cmds2);
      ok(!got.includes('[SW1]') && !got.some(l => l.indexOf('\uFFFD') >= 0) && !got.some(l => l.indexOf('x(') >= 0),
        '提示符粘连行被剔除');
      ok(!got.some(l => l.includes('screen-length 0 temporary') || l.includes('display current-configuration')),
        '两条命令回显全部剔除（首条+次条）');
      ok(got.includes('sysname SW1') && got.includes('return'), '命令真实输出保留');
    }
    // 8) cleanBackupLines：命令回显折行/分片残片（一条命令显示成很多行）剔除
    {
      const { cleanBackupLines } = /** @type {any} */ (require('../../js/monitor.js'));
      const cmds3 = ['screen-length 0 temporary', 'display current-configuration'];
      const got = cleanBackupLines([
        '<SW1>display current-configur',  // 折行首片（含提示符）
        'ation',                          // 折行尾片
        'lay current-configuration',      // 重打分片（无提示符前缀）
        '#',
        'sysname SW1',
        'return'
      ], cmds3);
      ok(got.length >= 2 && got.includes('sysname SW1') && got.includes('return'),
        '命令折行/分片残片全部剔除，真实输出保留（' + JSON.stringify(got) + '）');
      ok(!got.some(l => l.trim() === 'ation' || l.trim() === 'lay current-configuration' || l.trim() === 'current-configur'),
        '命令碎片不再漏入备份');
    }
    // 9) cleanBackupLines：Telnet 回显残片粘连提示符（Cisco 形态 R1#…）/行尾协商误码残渣/短残片/More 分页行剔除
    {
      const { cleanBackupLines } = /** @type {any} */ (require('../../js/monitor.js'));
      const cmds9 = ['display current-configuration'];
      const got = cleanBackupLines([
        'R1#display cur',                        // Cisco 形态提示符+回显首片（无 <>/[] 包裹，旧规则漏剔）
        'rent-configuration\uFFFD\u0001\u0003',  // 回显尾片+Telnet 协商误码残渣（行尾匹配失配，旧规则漏剔）
        'SW1>di',                                // 裸提示符形态+2 字符锚定残片
        '  ---- More ----',                      // 华为/H3C 分页提示行
        '--More--',                              // 思科分页提示行
        '#',
        'sysname SW1',
        'return'
      ], cmds9);
      ok(got.length === 2 && got.includes('sysname SW1') && got.includes('return'),
        '提示符粘连残片/误码残渣/短残片/分页行全部剔除，真实输出保留（' + JSON.stringify(got) + '）');
      ok(!got.some(l => l.includes('displ') || l.includes('rent-') || l.trim() === 'SW1>di' || /more/i.test(l.trim())),
        '命令字符不再残留在备份中');
      // 反向保护：真实配置行（含 > 符号的描述、含 More 字样的正文）不得被误杀
      const keep = cleanBackupLines([
        ' description ->uplink-port',   // 正文含 > ：剥提示符匹配须以残片命中为前提，不整行误杀
        'sysname More-SW',              // 正文含 More 字样：仅「整行只有连字符/空白+More」才算分页行
        'return'
      ], cmds9);
      ok(keep.length === 3, '含 >/More 字样的真实配置行不被误杀（' + JSON.stringify(keep) + '）');
    }
    // 10) own 独立备份会话：分包回显按行组包（Telnet 回显被 TCP/协商字节切碎）+ 只采集命令下发后的输出
    {
      const { MonitorManager } = /** @type {any} */ (require('../../js/monitor.js'));
      const { ConfigBackupStore } = /** @type {any} */ (require('../../js/config-backup.js'));
      const tmpO = fs.mkdtempSync(path.join(require('os').tmpdir(), 'nettopo-ownbk-'));
      const storeO = new ConfigBackupStore(path.join(tmpO, 'cfg'));
      const outLns = [], writes = [];
      const stubO = {
        on(ev, fn) { if (ev === 'output') outLns.push(fn); },
        removeListener(ev, fn) { const i = outLns.indexOf(fn); if (i >= 0) outLns.splice(i, 1); },
        write(_sid, d) { writes.push(d); },
        close() {},
        connect() { return { ok: true, id: 's9' }; },
        trustFingerprint() { return true; }
      };
      const mgrO = new MonitorManager(stubO, tmpO, null, { backupStore: storeO });
      const vO = mgrO._validate({
        key: 'n9@10.0.0.9', host: '10.0.0.9', protocol: 'telnet', password: 'pw', commands: ['display clock'],
        backup: { enabled: true, mode: 'own', command: 'display current-configuration', waitMs: 500 }
      });
      eq(vO.ok, true, 'own 备份任务参数校验通过');
      const jobO = mgrO._newJob(vO.cfg);
      mgrO.jobs.set(jobO.key, jobO);
      const emit = (d) => { for (const fn of outLns.slice()) fn('s9', d); };
      setTimeout(() => {
        emit('Welcome to Huawei...\r\nUsername: ');      // 登录横幅+提示：不属于配置内容
        setTimeout(() => emit('admin\r\nPassword: '), 30); // 用户名回显：曾随备份落盘
        setTimeout(() => emit('\r\nR1#'), 80);           // 提示符（不带换行结尾：半行残段判就绪）
        setTimeout(() => {
          emit('R1#dis');                                // 回显被分包/协商字节切碎的形态
          setTimeout(() => emit('play cur'));
          setTimeout(() => emit('rent-configura'), 20);
          setTimeout(() => emit('tion\r\n#\r\nsysname SW1\r\n#\r\nreturn\r\nR1#'), 40);
        }, 400);
      }, 50);
      await mgrO._runBackupOwnCmds(jobO, jobO.gen, 's9');
      const devKey = jobO.name || jobO.deviceId;
      const nameO = storeO.latest(devKey, jobO.host);
      ok(!!nameO, 'own 备份已保存');
      const contentO = nameO ? storeO.read(devKey, jobO.host, nameO).content : '';
      eq(contentO, 'sysname SW1\nreturn', '分包回显组包整行剔除+登录横幅/用户名回显不落盘（实际：' + JSON.stringify(contentO) + '）');
      ok(writes.some(w => String(w).indexOf('display current-configuration') >= 0), '备份命令确实已下发');
      rmTmp(tmpO);
    }
    // 11) own 独立备份会话（SSH）：回显被 SSH 通道数据切碎/CRLF 跨块切断/MOTD 与提示符重印不落盘
    {
      const { MonitorManager } = /** @type {any} */ (require('../../js/monitor.js'));
      const { ConfigBackupStore } = /** @type {any} */ (require('../../js/config-backup.js'));
      const tmpS = fs.mkdtempSync(path.join(require('os').tmpdir(), 'nettopo-sshbk-'));
      const storeS = new ConfigBackupStore(path.join(tmpS, 'cfg'));
      const outS = [];
      const stubS = {
        on(ev, fn) { if (ev === 'output') outS.push(fn); },
        removeListener(ev, fn) { const i = outS.indexOf(fn); if (i >= 0) outS.splice(i, 1); },
        write() {},
        close() {},
        connect() { return { ok: true, id: 's10' }; },
        trustFingerprint() { return true; }
      };
      const mgrS = new MonitorManager(stubS, tmpS, null, { backupStore: storeS });
      const vS = mgrS._validate({
        key: 'n10@10.0.0.10', host: '10.0.0.10', protocol: 'ssh', username: 'admin', password: 'pw', commands: ['display clock'],
        backup: { enabled: true, mode: 'own', command: ['screen-length 0 temporary', 'display current-configuration'], waitMs: 500 }
      });
      eq(vS.ok, true, 'own 备份（SSH）任务参数校验通过');
      const jobS = mgrS._newJob(vS.cfg);
      mgrS.jobs.set(jobS.key, jobS);
      const emitS = (d) => { for (const fn of outS.slice()) fn('s10', d); };
      setTimeout(() => {
        emitS('Info: The max number of VTY users...\r\n<R1> \r\n');   // MOTD + 提示符 + 探测空行回显
        setTimeout(() => emitS('<R1>'), 120);                          // 提示符重印（无换行结尾：半行残段判就绪）
      }, 30);
      let wiS = 0;
      stubS.write = (_sid, d) => {
        wiS++;
        if (wiS === 2) { // 首次 write 是空行探测，其后依次为两条备份命令
          setTimeout(() => emitS('scr'), 30);
          setTimeout(() => emitS('een-length 0 '), 45);
          setTimeout(() => emitS('tempo'), 60);
          setTimeout(() => emitS('rary\r\n'), 75);          // 首条命令回显被通道数据切碎
        }
        if (wiS === 3) {
          setTimeout(() => emitS('dis'), 30);
          setTimeout(() => emitS('play cur'), 45);
          setTimeout(() => emitS('rent-configura'), 60);
          setTimeout(() => emitS('tion\r'), 75);
          setTimeout(() => emitS('\n#\r\n'), 90);           // 回显行尾 CRLF 跨块切断
          setTimeout(() => emitS('sysname R1\r'), 105);
          setTimeout(() => emitS('\n#\r\nreturn\r\n<R1>'), 130); // 输出 CRLF 跨块切断 + 尾部提示符
        }
      };
      await mgrS._runBackupOwnCmds(jobS, jobS.gen, 's10');
      const devKeyS = jobS.name || jobS.deviceId;
      const nameS = storeS.latest(devKeyS, jobS.host);
      ok(!!nameS, 'own 备份（SSH）已保存');
      const contentS = nameS ? storeS.read(devKeyS, jobS.host, nameS).content : '';
      eq(contentS, 'sysname R1\nreturn', 'SSH 碎片回显/CRLF 跨块切断组包整行剔除，MOTD/提示符重印不落盘（实际：' + JSON.stringify(contentS) + '）');
      rmTmp(tmpS);
    }
    // 12) shared 复用监控会话（SSH）：上一轮提示符残段 + 备份命令碎片回显不落盘
    {
      const { MonitorManager } = /** @type {any} */ (require('../../js/monitor.js'));
      const { ConfigBackupStore } = /** @type {any} */ (require('../../js/config-backup.js'));
      const tmpH = fs.mkdtempSync(path.join(require('os').tmpdir(), 'nettopo-shbk-'));
      const storeH = new ConfigBackupStore(path.join(tmpH, 'cfg'));
      const outH = [];
      const stubH = {
        on(ev, fn) { if (ev === 'output') outH.push(fn); },
        removeListener(ev, fn) { const i = outH.indexOf(fn); if (i >= 0) outH.splice(i, 1); },
        write() {},
        close() {},
        connect() { return { ok: true, id: 's11' }; },
        trustFingerprint() { return true; }
      };
      const mgrH = new MonitorManager(stubH, tmpH, null, { backupStore: storeH });
      const vH = mgrH._validate({
        key: 'n11@10.0.0.11', host: '10.0.0.11', protocol: 'ssh', username: 'admin', password: 'pw', commands: ['display clock'],
        backup: { enabled: true, mode: 'session', command: ['screen-length 0 temporary', 'display current-configuration'], waitMs: 400 }
      });
      eq(vH.ok, true, 'shared 备份（SSH）任务参数校验通过');
      const jobH = mgrH._newJob(vH.cfg);
      mgrH.jobs.set(jobH.key, jobH);
      jobH.sid = 's11'; jobH.state = 'monitoring'; jobH._ready = true;
      jobH.logStream = { bytesWritten: 0, write() {}, end() {} };
      mgrH._bySid.set('s11', jobH.key);
      const emitH = (d) => { for (const fn of outH.slice()) fn('s11', d); };
      emitH('\r\n2026-09-01 10:00:00\r\n<R1>'); // 上一轮时钟输出 + 提示符残段（无换行）
      let wiH = 0;
      stubH.write = (_sid, d) => {
        wiH++;
        const seq = wiH === 1
          ? ['screen-len', 'gth 0 tempo', 'rary\r\n']                                              // 首条命令回显切碎
          : ['dis', 'play current-configuration\r\n#\r\nsysname R1\r\n#\r\nreturn\r\n<R1>'];       // 次条回显+输出
        let i = 0; for (const ch of seq) { setTimeout(() => emitH(ch), 30 + i++ * 20); }
      };
      await mgrH._runBackupShared(jobH, jobH.gen);
      const devKeyH = jobH.name || jobH.deviceId;
      const nameH = storeH.latest(devKeyH, jobH.host);
      ok(!!nameH, 'shared 备份（SSH）已保存');
      const contentH = nameH ? storeH.read(devKeyH, jobH.host, nameH).content : '';
      eq(contentH, 'sysname R1\nreturn', 'SSH shared 会话：碎片回显组包剔除+上一轮提示符残段不落盘（实际：' + JSON.stringify(contentH) + '）');
      rmTmp(tmpH);
    }
    // 13) shared 备份排空：上一条监控命令输出仍在流动（More/尾部行）不混入；排空后迟到的监控/连接时命令回显行被过滤名单剔除
    {
      const { MonitorManager } = /** @type {any} */ (require('../../js/monitor.js'));
      const { ConfigBackupStore } = /** @type {any} */ (require('../../js/config-backup.js'));
      const tmpD = fs.mkdtempSync(path.join(require('os').tmpdir(), 'nettopo-shdr-'));
      const storeD = new ConfigBackupStore(path.join(tmpD, 'cfg'));
      const outD = [];
      const stubD = {
        on(ev, fn) { if (ev === 'output') outD.push(fn); },
        removeListener(ev, fn) { const i = outD.indexOf(fn); if (i >= 0) outD.splice(i, 1); },
        write() {},
        close() {},
        connect() { return { ok: true, id: 's12' }; },
        trustFingerprint() { return true; }
      };
      const mgrD = new MonitorManager(stubD, tmpD, null, { backupStore: storeD });
      const vD = mgrD._validate({
        key: 'n12@10.0.0.12', host: '10.0.0.12', protocol: 'ssh', username: 'admin', password: 'pw',
        commands: ['display interface brief'], onConnect: ['screen-length disable'],
        backup: { enabled: true, mode: 'session', command: ['display current-configuration'], waitMs: 400 }
      });
      eq(vD.ok, true, 'shared 备份排空任务参数校验通过');
      const jobD = mgrD._newJob(vD.cfg);
      mgrD.jobs.set(jobD.key, jobD);
      jobD.sid = 's12'; jobD.state = 'monitoring'; jobD._ready = true;
      jobD.logStream = { bytesWritten: 0, write() {}, end() {} };
      mgrD._bySid.set('s12', jobD.key);
      const emitD = (d) => { for (const fn of outD.slice()) fn('s12', d); };
      emitD('PHY   Speed  Duplex  Link\r\n');                              // 上一命令已刷出的输出行
      setTimeout(() => emitD('\u001b[K  ---- More ----\u001b[K\r\n'), 120); // 仍在流动：More 分页行（带 ANSI）
      setTimeout(() => emitD('Eth0/0/1  up  up\r\n'), 260);                 // 仍在流动：上一命令尾部行
      setTimeout(() => emitD('<HW>'), 420);                                 // 输出完毕：提示符重现（无换行）
      let wiD = 0;
      stubD.write = (_sid, d) => {
        wiD++;
        // 捕获窗口打开后迟到的监控/连接时命令回显（排空兜底：过滤名单剔除）+ 备份命令回显与真实输出
        const seq = ['display interface brief\r\n', 'screen-length disable\r\n', 'dis', 'play current-configuration\r\n', '#\r\nsysname HW\r\nreturn\r\n<HW>'];
        let i = 0; for (const ch of seq) { setTimeout(() => emitD(ch), 30 + i++ * 20); }
      };
      await mgrD._runBackupShared(jobD, jobD.gen);
      const devKeyD = jobD.name || jobD.deviceId;
      const nameD = storeD.latest(devKeyD, jobD.host);
      ok(!!nameD, 'shared 备份排空场景已保存');
      const contentD = nameD ? storeD.read(devKeyD, jobD.host, nameD).content : '';
      eq(contentD, 'sysname HW\nreturn', '监控输出尾部/More/迟到命令回显均不混入备份（实际：' + JSON.stringify(contentD) + '）');
      rmTmp(tmpD);
    }
    // 14) 会话备份分页自动翻页（真机回归）：华为/H3C 未关分页时，More 提示（不带换行的半行）自动补空格翻页，
    //     备份不得截断在第一屏（云路由 running-config 首屏即断的实测缺陷），标记行本身不落备份
    {
      const { MonitorManager } = /** @type {any} */ (require('../../js/monitor.js'));
      const { ConfigBackupStore } = /** @type {any} */ (require('../../js/config-backup.js'));
      const tmpP = fs.mkdtempSync(path.join(require('os').tmpdir(), 'nettopo-shpg-'));
      const storeP = new ConfigBackupStore(path.join(tmpP, 'cfg'));
      const outP = [];
      const writesP = [];
      const stubP = {
        on(ev, fn) { if (ev === 'output') outP.push(fn); },
        removeListener(ev, fn) { const i = outP.indexOf(fn); if (i >= 0) outP.splice(i, 1); },
        write() {},
        close() {},
        connect() { return { ok: true, id: 's13' }; },
        trustFingerprint() { return true; }
      };
      const mgrP = new MonitorManager(stubP, tmpP, null, { backupStore: storeP });
      const vP = mgrP._validate({
        key: 'n13@10.0.0.13', host: '10.0.0.13', protocol: 'ssh', username: 'admin', password: 'pw', commands: ['display clock'],
        backup: { enabled: true, mode: 'session', command: ['display current-configuration'], waitMs: 400 }
      });
      eq(vP.ok, true, '分页翻页任务参数校验通过');
      const jobP = mgrP._newJob(vP.cfg);
      mgrP.jobs.set(jobP.key, jobP);
      jobP.sid = 's13'; jobP.state = 'monitoring'; jobP._ready = true;
      jobP.logStream = { bytesWritten: 0, write() {}, end() {} };
      mgrP._bySid.set('s13', jobP.key);
      const emitP = (d) => { for (const fn of outP.slice()) fn('s13', d); };
      stubP.write = (_sid, d) => {
        writesP.push(String(d));
        if (String(d).includes('display current-configuration')) {
          setTimeout(() => emitP('#\r\nsysname PAGE1\r\ninterface GE0/0/0\r\n'), 30);
          setTimeout(() => emitP('  ---- More ----'), 90);            // 第一屏标记：立即补空格
        } else if (writesP.filter(w => w === ' ').length === 1) {
          // 真机翻页形态：ESC[nD+空格串擦除标记（ANSI 已剥）→ 标记与续行合并；第二屏标记仅 50ms 后到（节流窗口内 → 重试定时器补发）
          setTimeout(() => emitP('                cipher-suite PAGE2\r\n vlan 10\r\n  ---- More ----'), 50);
        } else if (String(d) === ' ') {
          setTimeout(() => emitP('\r\n ip address 10.1.1.1 255.255.255.0\r\n#\r\nreturn\r\n<HW>'), 30);
        }
      };
      await mgrP._runBackupShared(jobP, jobP.gen);
      const devKeyP = jobP.name || jobP.deviceId;
      const nameP = storeP.latest(devKeyP, jobP.host);
      ok(!!nameP, '分页场景备份已保存');
      const contentP = nameP ? storeP.read(devKeyP, jobP.host, nameP).content : '';
      ok(/PAGE1/.test(contentP) && /PAGE2/.test(contentP) && /10\.1\.1\.1/.test(contentP) && /return/.test(contentP), '三屏内容齐备（节流窗口内的标记经重试翻页，未截断）', JSON.stringify(contentP));
      ok(!/More/i.test(contentP), 'More 标记行与标记合并段均不落备份');
      ok(writesP.includes(' '), 'More 提示触发自动补空格（写回设备）');
      rmTmp(tmpP);
    }

  rmTmp(tmpBase);
}
};

if (require.main === module) {
  module.exports()
    .then(() => process.exit(H.finish() ? 1 : 0))
    .catch((err) => { console.error(err); process.exit(1); });
}
