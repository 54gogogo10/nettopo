// @ts-check
/* NetTopo 分域测试：事件/检索/容量/取证/台账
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
    console.log('== 回归：事件时间线确认与备注（新功能） ==');
    {
      const A = /** @type {any} */ (require('../../js/event-ack.js'));
      const evs = [
        { ts: 1000, type: 'offline', detail: '探测失败' },
        { ts: 2000, type: 'recovery', detail: '探测恢复在线' },
        { ts: 3000, type: 'backup-change', detail: '配置有变化' }
      ];
      eq(A.unackedCount(evs), 3, '计数：初始 3 条未确认');
      const r1 = A.applyAck(evs, { ts: 2000, note: '已联系机房' }, 5000);
      ok(r1.ok === true && r1.first === true && r1.ackAt === 5000, '确认：写入确认时刻并标记首次确认');
      eq(evs[1].ackNote, '已联系机房', '确认：备注落在事件上');
      eq(A.unackedCount(evs), 2, '计数：确认后未确认数减一');
      const r2 = A.applyAck(evs, { ts: 2000, note: '改备注' }, 9000);
      ok(r2.ok === true && r2.first === false && evs[1].ackAt === 5000, '重复确认：保留首次确认时刻（不改写「谁先看过」）');
      eq(evs[1].ackNote, '改备注', '重复确认：备注可更新');
      const r3 = A.applyAck(evs, { ts: 2000, note: 'x'.repeat(500) }, 9000);
      eq(evs[1].ackNote.length, 200, '备注：限长 200（界面与导出件都会被渲染）');
      A.applyAck(evs, { ts: 1000, note: 'bad\u0000note\n换行' }, 9000);
      ok(evs[0].ackNote.indexOf('\u0000') < 0 && evs[0].ackNote.indexOf('\n') < 0, '备注：控制字符被清洗成空格（' + JSON.stringify(evs[0].ackNote) + '）');
      ok(A.applyAck(evs, { ts: 9999 }, 9000).ok === false, '容错：不存在的时间戳如实报错（事件可能已被滚动淘汰）');
      ok(A.applyAck(evs, {}, 9000).ok === false && A.applyAck(evs, null, 9000).ok === false, '容错：缺时间戳/空载荷拒绝');
      const r4 = A.clearAck(evs, { ts: 2000 });
      ok(r4.ok === true && evs[1].ackAt === undefined && evs[1].ackNote === undefined, '撤销：确认时刻与备注一并清除');
      eq(A.unackedCount(evs), 2, '撤销后计数回到 2（' + A.unackedCount(evs) + '）');
      ok(A.clearAck(evs, { ts: 1 }).ok === false, '撤销：不存在的事件如实报错');
      eq(A.unackedCount(null), 0, '容错：空列表计数为 0');
      eq(A.normalizeNote(null), '', '备注清洗：null → 空串');
    }

    /* ================= 事件时间线归档（js/event-archive.js）：重启不丢 ================= */
    {
      const EA = /** @type {any} */ (require('../../js/event-archive.js'));
      const A = /** @type {any} */ (require('../../js/event-ack.js'));
      const os = /** @type {any} */ (require('os'));
      const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'nettopo-evt-'));
      const file = path.join(dir, 'monitor-events.json');
      // 入账 → 确认留痕 → 落盘 → 重新加载：重启后事件与确认状态都在
      const arc = new EA.EventArchive(file, { debounceMs: 10 });
      const evs = [
        { ts: 1000, type: 'offline', level: 'emergency', key: 'k1', deviceId: 'd1', host: '10.0.0.1', name: 'SW1', detail: '探测失败' },
        { ts: 2000, type: 'recovery', level: 'info', name: 'SW1', detail: '恢复在线' }
      ];
      arc.bind(evs);
      A.applyAck(evs, { ts: 1000, note: '已联系机房' }, 5000);
      arc.touch();
      ok(arc.saveNow() === true, '归档：有变更时落盘返回 true');
      const ld = EA.loadEvents(file);
      eq(ld.events.length, 2, '归档：事件条数完整（重启不丢）');
      ok(ld.events[0].ackAt === 5000 && ld.events[0].ackNote === '已联系机房', '归档：确认留痕随事件落盘（值班交接重启后仍在）');
      ok(ld.events[0].level === 'emergency', '归档：等级字段保留（升级判定 pickEscalations 依赖 ackAt/等级）');
      // 清洗：坏条目剔除、字段限长、未知字段不进归档
      const ne = EA.normalizeEvent({ ts: 5, type: 'a', detail: 'y'.repeat(9999), hack: 'x', extra: { deep: 1 } });
      ok(ne && !('hack' in ne) && !('extra' in ne), '清洗：未知字段不进归档（结构只认入账已知键）');
      eq(ne.detail.length, EA.MAX_FIELD, '清洗：detail 限长 ' + EA.MAX_FIELD);
      ok(EA.normalizeEvent({ ts: 'x' }) === null && EA.normalizeEvent(null) === null, '清洗：ts 非法/空对象剔除');
      arc.bind([{ ts: 'bad' }, null, { ts: 3000, type: 'offline', detail: '' }]);
      arc.touch();
      arc.saveNow();
      const ld2 = EA.loadEvents(file);
      eq(ld2.events.length, 1, '清洗：坏条目落盘后再加载同样被剔除');
      // 容量：与内存时间线同容量 500，超出保留最新
      arc.bind(Array.from({ length: 600 }, (_, i) => ({ ts: i + 1, type: 'offline', detail: '' })));
      arc.touch();
      arc.saveNow();
      const ld3 = EA.loadEvents(file);
      eq(ld3.events.length, EA.MAX_EVENTS, '容量：超出归档上限只保留最新 500 条');
      eq(ld3.events[0].ts, 101, '容量：保留的是最新一段（ts 从 101 起）');
      // 坏文件：如实回落空表并带错误信息（只读不覆盖）
      fs.writeFileSync(file, '{oops', 'utf8');
      const ld4 = EA.loadEvents(file);
      eq(ld4.events.length, 0, '容错：坏文件回落空表');
      ok(!!ld4.error, '容错：坏文件如实带错误信息');
      // 无变更不写盘 / 空路径不落盘 / dispose 停防抖
      const arc2 = new EA.EventArchive(path.join(dir, 'none.json'));
      ok(arc2.saveNow() === false, '落盘：无变更不写盘');
      ok(!fs.existsSync(path.join(dir, 'none.json')), '落盘：未产生文件');
      let arc3Err = null;
      const arc3 = new EA.EventArchive('');
      try { const r3 = arc3.saveNow(); arc3.dispose(); if (r3 !== false) arc3Err = new Error('空路径不应返回已落盘'); } catch (e) { arc3Err = e; }
      ok(arc3Err === null, '容错：空路径不落盘不抛异常');
      // 防抖定时器确实会触发落盘（touch 后等待 debounceMs+缓冲）
      const arc4 = new EA.EventArchive(file, { debounceMs: 10 });
      arc4.bind([{ ts: 9000, type: 'trap', detail: 'x' }]);
      arc4.touch();
      await new Promise(res => setTimeout(res, 60));
      ok(EA.loadEvents(file).events.length === 1 && EA.loadEvents(file).events[0].ts === 9000, '防抖：touch 后定时器自动落盘');
      arc4.dispose();
      fs.rmSync(dir, { recursive: true, force: true });
    }

    /* ================= CLI 备份口径（cli.js）：易变行规则同源 + 无变化不新增 ================= */
    {
      const cli = /** @type {any} */ (require('../../cli.js'));
      const cb = /** @type {any} */ (require('../../js/config-backup.js'));
      const os = /** @type {any} */ (require('os'));
      const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'nettopo-cli-'));
      // 默认目录必须是 Electron userData 的 productName 目录（旧实现用 name=nettopo，永远读不到 GUI 设置）
      if (!process.env.NETTOPO_USERDATA) {
        ok(cli.cliSettingsDir().endsWith(path.sep + '网络拓扑管理软件'), 'CLI 默认设置目录与 Electron userData（productName）一致');
      }
      // 规则来源：与 GUI 同一份 settings.json configIgnoreRules（字符串正则数组）；缺失/损坏/非数组一律回落内置默认
      fs.writeFileSync(path.join(dir, 'settings.json'), JSON.stringify({ configIgnoreRules: ['^clock \\d{2}:\\d{2}'] }), 'utf8');
      const r1 = cli.cliIgnoreRules({ settingsDir: dir });
      eq(r1.length, 1, 'CLI 规则：读 settings.json 的自定义忽略规则（与 GUI 同源）');
      fs.writeFileSync(path.join(dir, 'settings.json'), JSON.stringify({ configIgnoreRules: 'bad' }), 'utf8');
      eq(cli.cliIgnoreRules({ settingsDir: dir }).length, cb.DEFAULT_IGNORE_RULES.length, 'CLI 规则：非数组回落内置默认');
      fs.writeFileSync(path.join(dir, 'settings.json'), '{broken', 'utf8');
      eq(cli.cliIgnoreRules({ settingsDir: dir }).length, cb.DEFAULT_IGNORE_RULES.length, 'CLI 规则：坏 JSON 回落内置默认');
      eq(cli.cliIgnoreRules({ settingsDir: path.join(dir, 'nope') }).length, cb.DEFAULT_IGNORE_RULES.length, 'CLI 规则：文件不存在回落内置默认');
      // 漂移口径：必须带规则比较——时钟行变化在过滤后判等价（旧 CLI 不传规则必误报「有变化」）
      const a = 'clock 10:00\nhostname SW1\nvlan 10', b = 'clock 11:30\nhostname SW1\nvlan 10';
      ok(!cb.sameAfterIgnore(a, b), '口径：不传规则时时钟行判不等（旧 CLI 行为，每轮 cron 必误报）');
      ok(cb.sameAfterIgnore(a, b, r1), '口径：传 GUI 同源规则后判等价（漂移=无）');
      ok(!cb.sameAfterIgnore(a, 'clock 11:30\nhostname SW2\nvlan 10', r1), '口径：真实配置变化仍判有变化');
      // 默认规则口径（CLI 回落态）：思科「Last configuration change」时间戳行不触发漂移
      const c1 = '! Last configuration change at 10:00:00 by admin\nhostname R1\ninterface Gi0/0';
      const c2 = '! Last configuration change at 23:59:59 by admin\nhostname R1\ninterface Gi0/0';
      ok(cb.sameAfterIgnore(c1, c2, cb.DEFAULT_IGNORE_RULES), '默认规则：配置变更时间戳行不触发漂移');
      ok(!cb.sameAfterIgnore(c1, '! Last configuration change at 10:00:00 by admin\nhostname R2\ninterface Gi0/0', cb.DEFAULT_IGNORE_RULES), '默认规则：真实配置变化仍判有变化');
      // 无变化不新增（skipIfSame 同语义）：CLI 用 latest 内容 + 同源规则判等价后可安全不新增
      const store = new cb.ConfigBackupStore(path.join(dir, 'base'));
      const s1 = store.save('R1', '10.0.0.1', c1);
      ok(s1.ok && s1.first === true, '备份：首份正常入库');
      const latestContent = store.read('R1', '10.0.0.1', store.latest('R1', '10.0.0.1')).content;
      ok(cb.sameAfterIgnore(latestContent, c2, cb.DEFAULT_IGNORE_RULES), '跳过判定：c2 与已存 latest 等价（可安全不新增）');
      ok(!cb.sameAfterIgnore(latestContent, 'hostname R9\ninterface Gi0/0', cb.DEFAULT_IGNORE_RULES), '跳过判定：真实变化不跳过');
      const args = cli.parseArgs(['backup', '--devs', 'h.csv', '--save-same']);
      ok(args['save-same'] === true, '参数：--save-same 解析为布尔开关');
      // 回归：取值型参数无条件吃掉下一个 argv——以 -- 开头的口令（--pass --x9k）不能被误判成下一个开关
      const argsPw = cli.parseArgs(['inspect', '--devs', 'h.csv', '--pass', '--x9kSecret']);
      ok(argsPw.pass === '--x9kSecret', '参数：以 -- 开头的口令不被吞为开关');
      ok(argsPw.devs === 'h.csv' && argsPw._[0] === 'inspect', '参数：常规取值与位置参数不受影响');
      fs.rmSync(dir, { recursive: true, force: true });
    }

    /* ================= 设备监控接统一凭据库（monitor.js credId 解析） ================= */
    {
      const { MonitorManager } = /** @type {any} */ (require('../../js/monitor.js'));
      const os = /** @type {any} */ (require('os'));
      const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ntmon-cred-'));
      const stubShell = { on() {}, connect() { return { ok: true, id: 's1' }; }, close() {}, trustFingerprint() { return true; } };
      const CRED = { username: 'netops', password: 'secret', protocol: 'ssh', port: 2222, privateKey: 'KEYPEM', keyPassphrase: 'kp' };
      const mk = (resolver) => new MonitorManager(stubShell, dir, null, resolver ? { resolveCredential: resolver } : {});
      // 档案字段补齐（此前设备监控只能逐台手填账号密码）
      const m1 = mk((id) => id === 'c1' ? { ok: true, patch: CRED } : { ok: false, error: '档案不存在' });
      const v1 = m1._validate({ key: 'd1@10.0.0.1', deviceId: 'd1', host: '10.0.0.1', credId: 'c1', commands: ['display version'] });
      ok(v1.ok === true, 'credId：带档案校验通过');
      eq(v1.cfg.username, 'netops', 'credId：档案账号补齐');
      eq(v1.cfg.password, 'secret', 'credId：档案口令补齐');
      eq(v1.cfg.port, 2222, 'credId：档案端口补齐（调用方未显式给）');
      ok(v1.cfg.privateKey === 'KEYPEM' && v1.cfg.keyPassphrase === 'kp', 'credId：私钥与私钥口令补齐');
      eq(v1.cfg.protocol, 'ssh', 'credId：协议随档案');
      // 调用方显式字段优先（与 credPatchOf 同语义）
      const v2 = m1._validate({ key: 'd1@10.0.0.1', host: '10.0.0.1', credId: 'c1', username: 'admin2', port: 23, commands: ['x'] });
      eq(v2.cfg.username, 'admin2', 'credId：显式账号优先于档案');
      eq(v2.cfg.port, 23, 'credId：显式端口优先于档案');
      // 档案不可用：如实报错，绝不静默回退成默认/匿名账号
      const v3 = m1._validate({ key: 'd1@10.0.0.1', host: '10.0.0.1', credId: 'gone', commands: ['x'] });
      ok(v3.ok === false && /凭据不可用/.test(v3.error), 'credId：档案不可用如实报错（不静默回退）');
      // 未注入解析器（纯 Node / 测试环境）：明确报错
      const m2 = mk(null);
      const v4 = m2._validate({ key: 'd1@10.0.0.1', host: '10.0.0.1', credId: 'c1', commands: ['x'] });
      ok(v4.ok === false && /不支持凭据库档案/.test(v4.error), 'credId：未注入解析器明确报错');
      // 无 credId：手填路径不受影响
      const v5 = m2._validate({ key: 'd1@10.0.0.1', host: '10.0.0.1', username: 'admin', commands: ['x'] });
      ok(v5.ok === true && v5.cfg.username === 'admin', '无 credId：手填路径不受影响');
      fs.rmSync(dir, { recursive: true, force: true });
    }

    /* ================= 设备级告警通知聚合（js/notify-merge.js） ================= */
    {
      const NM = /** @type {any} */ (require('../../js/notify-merge.js'));
      eq(NM.kindOf('网络拓扑管理软件 · 接口离线'), '接口离线', '分类：从标题提取类型名');
      eq(NM.kindOf('无分隔符标题'), '无分隔符标题', '分类：无「·」时整题作类型');
      const agg = new NM.NotifyAggregator({ windowMs: 60000, maxPerDevice: 3 });
      eq(agg.push('d1', '网络拓扑管理软件 · 接口离线', 'SW1 接口 Gi0/1 DOWN', 'critical', 1000), 'now', '聚合：窗口内第一条立即发出');
      eq(agg.push('d1', '网络拓扑管理软件 · 接口离线', 'SW1 接口 Gi0/2 DOWN', 'critical', 2000), 'hold', '聚合：第二条缓存（不再逐条弹）');
      eq(agg.push('d1', '网络拓扑管理软件 · 指标告警', 'SW1 CPU 99%', 'warning', 3000), 'hold', '聚合：同设备异类告警同样缓存');
      eq(agg.push('d2', '网络拓扑管理软件 · 接口离线', 'SW2 Gi0/1 DOWN', 'critical', 3500), 'now', '聚合：设备之间互不干扰（各自开窗）');
      const s1 = agg.flushOne('d1');
      eq(s1.count, 2, '聚合：窗口到期取回 2 条缓存');
      eq(s1.byKind['接口离线'], 1, '聚合：接口离线计数（首条已发出不计入）');
      eq(s1.byKind['指标告警'], 1, '聚合：指标告警计数');
      eq(s1.level, 'critical', '聚合：摘要取缓存中最高等级');
      ok(s1.firstBody.indexOf('Gi0/1 DOWN') >= 0, '聚合：摘要携带首条内容');
      ok(agg.flushOne('d1') === null, '聚合：flush 后缓存清空（不重复发）');
      ok(agg.flushOne('nobody') === null, '聚合：无缓存设备返回 null');
      // 窗口过期：重新开窗，本条作为新窗口首条立即发
      eq(agg.push('d1', '网络拓扑管理软件 · 接口离线', 'SW1 Gi0/9 DOWN', 'critical', 1000 + 60000), 'now', '聚合：窗口过期后重新开窗（新告警立即发）');
      // 单设备缓存上限：超出只计数，flush 如实标注
      const agg2 = new NM.NotifyAggregator({ windowMs: 60000, maxPerDevice: 2 });
      agg2.push('x', '软件 · 接口离线', 'a', 'critical', 0);
      agg2.push('x', '软件 · 接口离线', 'b', 'critical', 1);
      agg2.push('x', '软件 · 接口离线', 'c', 'critical', 2);
      agg2.push('x', '软件 · 接口离线', 'd', 'critical', 3);
      const s2 = agg2.flushOne('x');
      eq(s2.count, 2, '上限：缓存封顶 2 条');
      eq(s2.dropped, 1, '上限：超出条目如实计数（摘要标注「另有 N 条」）');
      eq(agg2.stats().devices, 0, '统计：flush 后设备数为 0');
      eq(NM.NotifyAggregator && new NM.NotifyAggregator({}).windowMs, NM.DEFAULT_WINDOW_MS, '默认：窗口 60 秒');
      // 窗口边界竞态（回归）：到期未 flush 的旧窗口被新开窗口顶替时，旧缓存挂起待取、绝不静默丢
      const agg3 = new NM.NotifyAggregator({ windowMs: 60000 });
      agg3.push('k', '软件 · 接口离线', 'a', 'critical', 0);
      eq(agg3.push('k', '软件 · 指标告警', 'b', 'warning', 59000), 'hold', '竞态：窗口尾部 hold');
      eq(agg3.push('k', '软件 · 设备离线', 'c', 'emergency', 61000), 'now', '竞态：越界开新窗（旧窗未及 flush 被顶替）');
      eq(agg3.windowEndsIn('k', 62000), 59000, '窗口对齐：距新窗口到期剩余毫秒（宿主定时器对齐起点用）');
      const s3 = agg3.flushOne('k');
      eq(s3 && s3.count, 1, '竞态：被顶替的旧窗口 hold 条目可取回（不丢）');
      ok(s3 && s3.byKind['指标告警'] === 1, '竞态：取回内容是旧窗口的（非新窗口）');
      ok(agg3.flushOne('k') === null, '竞态：新窗口空缓存 flush 为 null');
      eq(agg3.windowEndsIn('none'), 0, '窗口对齐：无窗口返回 0');
    }

    /* ================= 磁盘字节配额（js/disk-quota.js + 配置备份库全库配额） ================= */
    {
      const DQ = /** @type {any} */ (require('../../js/disk-quota.js'));
      const cb = /** @type {any} */ (require('../../js/config-backup.js'));
      const os = /** @type {any} */ (require('os'));
      // 模块：记账 / 超限拒绝不记账 / 释放不减到负 / 下限回落（配额下限 1MB，测试值须 ≥ 下限）
      const q = new DQ.DiskQuota({ maxBytes: 1024 * 1024 });
      ok(q.check(600 * 1024) === true, '配额：配额内记账通过');
      ok(q.check(500 * 1024) === false, '配额：超限拒绝');
      ok(q.check(400 * 1024) === true, '配额：拒绝的那次未记账（余量准确，600K+400K 恰满 1MB）');
      q.release(100 * 1024 * 1024);
      eq(q.usedBytes, 0, '配额：释放不减到负数（满额后释放 100MB 归零）');
      eq(new DQ.DiskQuota({ maxBytes: 10 }).maxBytes, DQ.DEFAULT_MAX_BYTES, '配额：低于下限回落默认 1GB');
      // 实扫：目录树求和、符号链接不计入
      const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ntdq-'));
      fs.mkdirSync(path.join(dir, 'a', 'b'), { recursive: true });
      fs.writeFileSync(path.join(dir, 'a', 'x.bin'), Buffer.alloc(100));
      fs.writeFileSync(path.join(dir, 'a', 'b', 'y.bin'), Buffer.alloc(50));
      const q2 = new DQ.DiskQuota({ maxBytes: 1024 * 1024 });
      eq(q2.scan(dir), 150, '配额：目录树求和（含子目录）');
      ok(q2.truncated === false, '配额：未截断');
      try { fs.symlinkSync(path.join(dir, 'a', 'x.bin'), path.join(dir, 'link.bin')); } catch (e) { /* Windows 无权限时跳过（断言对两种情形都成立） */ }
      eq(q2.scan(dir), 150, '配额：符号链接不计入');
      fs.rmSync(dir, { recursive: true, force: true });
      // 配置备份库：全库配额超限 → 先跨设备淘汰最旧再保存；单份超总配额 → 直接拒绝
      const bdir = fs.mkdtempSync(path.join(os.tmpdir(), 'ntbkq-'));
      const store = new cb.ConfigBackupStore(bdir, { maxTotalBytes: 1024 * 1024 });
      eq(store.quota.maxBytes, 1024 * 1024, '备份库：配额可配置（默认 2GB）');
      const big = 'x'.repeat(300 * 1024);
      ok(store.save('D1', '10.0.0.1', big).ok === true, '备份库：第 1 份入库（300KB）');
      ok(store.save('D1', '10.0.0.1', big + big).ok === true, '备份库：第 2 份入库（600KB，累计 900KB）');
      ok(store.save('D2', '10.0.0.2', big).ok === true, '备份库：第 3 份入库（触发超限淘汰最旧后成功）');
      eq(store.list('D1', '10.0.0.1').items.length, 1, '备份库：D1 最旧一份被全局淘汰（余 1 份）');
      eq(store.list('D2', '10.0.0.2').items.length, 1, '备份库：D2 保留');
      // remove 负记账：删掉一份后小份可再入（配额回落生效）
      const lst = store.list('D2', '10.0.0.2').items;
      ok(store.remove('D2', '10.0.0.2', lst[0].name).ok === true, '备份库：删除一份');
      ok(store.save('D2', '10.0.0.2', big).ok === true, '备份库：删除后配额回落，可再保存');
      // 单份超总配额：立即拒绝（不清空整库）
      const r4 = store.save('D3', '10.0.0.3', 'y'.repeat(1024 * 1024 + 100));
      ok(r4.ok === false && /超过备份库配额上限/.test(r4.error), '备份库：单份超总配额如实拒绝（' + (r4.error || '').slice(0, 30) + '…）');
      ok(store.list('D1', '10.0.0.1').items.length === 1, '备份库：拒绝路径不动已有备份');
      fs.rmSync(bdir, { recursive: true, force: true });
    }

    /* ================= 采集调度错峰与失败退避（monitor.js phaseOf / backoffFactor） ================= */
    {
      const { phaseOf, backoffFactor } = /** @type {any} */ (require('../../js/monitor.js'));
      // 相位：同 key 稳定、落在 [0, win)、不同 key 分散（批量启动不再同刻）
      eq(phaseOf('dev1@10.0.0.1', 8000), phaseOf('dev1@10.0.0.1', 8000), '错峰：同一任务每次启动相位一致');
      let inRange = true, distinct = new Set();
      for (let i = 0; i < 200; i++) {
        const p = phaseOf('task-' + i, 8000);
        if (!(p >= 0 && p < 8000)) inRange = false;
        distinct.add(Math.floor(p / 1000));
      }
      ok(inRange, '错峰：相位始终落在 [0, 8000)');
      ok(distinct.size >= 6, '错峰：不同任务相位充分分散（' + distinct.size + '/8 个桶）');
      eq(phaseOf('', 8000) >= 0, true, '错峰：空 key 也有合法相位');
      eq(phaseOf('k', 1), 0, '错峰：窗口 1ms 时相位为 0');
      // 退避倍数：首败 1×（与旧行为一致），持续失败 2×/4×/8× 封顶，非法值钳制
      eq(backoffFactor(1), 1, '退避：首次失败 1×（单次失败行为不变）');
      eq(backoffFactor(2), 2, '退避：连续第 2 次失败 2×');
      eq(backoffFactor(3), 4, '退避：连续第 3 次失败 4×');
      eq(backoffFactor(4), 8, '退避：连续第 4 次失败 8×');
      eq(backoffFactor(9), 8, '退避：封顶 8×');
      eq(backoffFactor(0), 1, '退避：非法计数钳制为 1×');
      eq(backoffFactor(-3), 1, '退避：负数钳制为 1×');
    }

    /* ================= 指标历史归档（monitor.js：性能页跨重启不清零） ================= */
    {
      const { MonitorManager } = /** @type {any} */ (require('../../js/monitor.js'));
      const os = /** @type {any} */ (require('os'));
      const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ntmon-hist-'));
      const stubShell = { on() {}, connect() { return { ok: true, id: 's1' }; }, close() {}, trustFingerprint() { return true; } };
      const fakeJob = () => ({
        key: 'd1@10.0.0.1', deviceId: 'd1', name: 'SW1', host: '10.0.0.1',
        enabled: true, stopping: false, gen: 0, sid: null,
        loopTimer: null, retryTimer: null, probeTimer: null, backupTimer: null, httpTimer: null,
        snmpTimer: null, metricTimer: null, _sysInfoTimer: null, _alertTimer: null, _moreRetry: null,
        metricHist: [{ ts: 1000, mem: 50 }], httpHist: [{ ts: 2000, ok: true, latency: 12 }],
        perfHist: [{ ts: 3000, cpu: 10, temp: 40 }], ifHist: [{ ts: 4000, ifs: [] }]
      });
      const mgr = new MonitorManager(stubShell, dir, null, {});
      mgr.jobs.set('d1@10.0.0.1', fakeJob());
      const snap = mgr.historiesSnapshot();
      eq(snap.length, 1, '归档：快照含 1 个任务');
      ok(snap[0].metric.length === 1 && snap[0].http[0].latency === 12 && snap[0].perf[0].temp === 40, '归档：磁盘/HTTP/CPU·温度三类采样齐全');
      ok(snap[0].if === undefined, '归档：接口流量不落盘（capacity-store 已做跨重启日聚合）');
      // 清洗：无 ts 的坏条目剔除
      mgr.jobs.get('d1@10.0.0.1').metricHist.push({ bad: 1 });
      eq(mgr.historiesSnapshot()[0].metric.length, 1, '归档：无 ts 条目剔除');
      // save → load 往返（原子写 + 索引回填）
      const f = path.join(dir, 'hist.json');
      ok(mgr.saveHistories(f) === true, '归档：落盘成功');
      const mgr2 = new MonitorManager(stubShell, dir, null, {});
      const ld = mgr2.loadHistories(f);
      eq(ld.items, 1, '归档：加载索引 1 个任务');
      ok(mgr2._histArch.get('d1@10.0.0.1').http.length === 1, '归档：按 key 建索引（供 start 回填）');
      // teardown 转存：任务停止（改配置重启）历史不随 job 丢弃
      const j2 = fakeJob();
      mgr2.jobs.set(j2.key, j2);
      mgr2._teardown(j2, false);
      ok(mgr2._histArch.get('d1@10.0.0.1') && mgr2._histArch.get('d1@10.0.0.1').perf.length === 1, '转存：teardown 后历史进归档索引');
      // 坏文件：如实报错不覆盖
      fs.writeFileSync(f, '{broken', 'utf8');
      const mgr3 = new MonitorManager(stubShell, dir, null, {});
      ok(mgr3.loadHistories(f).ok === false, '容错：坏文件如实报错（从空开始）');
      eq(mgr3.loadHistories(path.join(dir, 'none.json')).items, 0, '容错：文件不存在空索引');
      fs.rmSync(dir, { recursive: true, force: true });
    }

    /* ================= NetFlow 小时快照（net-services.js：会话排行跨重启） ================= */
    {
      const { NetServices } = /** @type {any} */ (require('../../js/net-services.js'));
      const os = /** @type {any} */ (require('os'));
      const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ntnf-hourly-'));
      const svc = new NetServices({ baseDir: dir });
      // 未启用 / 无会话：跳过不写空行
      eq(svc.snapshotNetflowHourly().skipped, true, '快照：未启用 NetFlow 跳过');
      svc.cfg.netflow.enabled = true;
      svc.applied.netflow = { port: 9995, sig: 'x' };
      eq(svc.snapshotNetflowHourly().skipped, true, '快照：无会话不写空行');
      // 有会话：落一行 + 读回（at 取 2 小时前：仍在 24 小时窗口内，稍后用于验证窄窗口过滤）
      const atOld = Date.now() - 2 * 3600000;
      svc.netflow = { sessions: () => ({ ok: true, total: 2, items: [{ src: '10.0.0.1', dst: '10.0.0.2', sport: 1234, dport: 80, proto: 'TCP', bytes: 1024000, pkts: 900, flows: 3, exporter: 'SW1' }] }) };
      const r = svc.snapshotNetflowHourly(atOld);
      ok(r.ok === true && r.total === 2 && r.at === atOld, '快照：落一行会话 TopN');
      ok(fs.existsSync(path.join(dir, 'netflow-hourly.jsonl')), '快照：JSONL 文件生成');
      const hh = svc.netflowHourly(24);
      eq(hh.items.length, 1, '查询：读回 1 行');
      eq(hh.items[0].top[0].dst, '10.0.0.2', '查询：会话字段完整（清洗后保留 src/dst/端口/字节）');
      eq(hh.items[0].top[0].bytes, 1024000, '查询：字节数值完整');
      // 新快照 + 时间窗过滤：2 小时前的旧快照落在「最近 1 小时」窗口外
      svc.netflow = { sessions: () => ({ ok: true, total: 5, items: [{ src: 'a', dst: 'b', dport: 443, proto: 'TCP', bytes: 1, pkts: 1 }] }) };
      svc.snapshotNetflowHourly(Date.now());
      const hh2 = svc.netflowHourly(1); // 最近 1 小时
      eq(hh2.items.length, 1, '查询：时间窗外的旧快照被过滤（时间倒序）');
      eq(hh2.items[0].total, 5, '查询：最新快照在前');
      // 无文件：空表不报错
      const svc2 = new NetServices({ baseDir: path.join(dir, 'nope') });
      eq(svc2.netflowHourly(24).items.length, 0, '容错：无快照文件返回空表');
      fs.rmSync(dir, { recursive: true, force: true });
    }

    /* ================= 超大画布 PDF 分页（pdf.js buildMultiPagePDF） ================= */
    {
      const P = sandbox.TopoPdf;
      const fake = new Uint8Array([0xFF, 0xD8, 0xFF, 0xE0, 1, 2, 3, 0xFF, 0xD9]);
      const pdf1 = P.buildMultiPagePDF([{ jpegBytes: fake, widthPx: 100, heightPx: 80 }, { jpegBytes: fake, widthPx: 90, heightPx: 70 }]);
      const s = Buffer.from(pdf1).toString('latin1');
      ok(s.indexOf('%PDF-1.4') === 0 && s.indexOf('%%EOF') > 0, '分页：文件头尾完整');
      ok(s.indexOf('/Count 2') > 0, '分页：Pages 计数 2');
      eq((s.match(/\/Type\/Page[^s]/g) || []).length, 2, '分页：两个 Page 对象');
      ok(s.indexOf('MediaBox[0 0 100 80]') > 0 && s.indexOf('MediaBox[0 0 90 70]') > 0, '分页：各页独立 MediaBox');
      ok(s.indexOf('xref') > 0 && s.indexOf('/Size 9') > 0, '分页：xref 与对象数正确（2 + 3×2 + 1）');
      // 二进制 JPEG 原样内嵌（不因字符串拼接被编码破坏）
      const at = s.indexOf(String.fromCharCode(0xFF, 0xD8, 0xFF, 0xE0));
      ok(at > 0, '分页：JPEG 二进制内嵌');
      eq(P.buildMultiPagePDF([]).length, 0, '分页：空页列表返回空');
      eq(P.buildMultiPagePDF([{ jpegBytes: fake }]).length, 0, '分页：缺尺寸的页被过滤');
    }

    /* ================= 画布归组缓存（util.js subnetPartition/subnetGroupsFrom 拆分） ================= */
    {
      const nodes = [
        { id: 'n1', name: 'A', x: 0, y: 0, w: 120, h: 48, mgmt: '10.1.0.1' },
        { id: 'n2', name: 'B', x: 300, y: 10, w: 120, h: 48, mgmt: '10.1.0.2' },
        { id: 'n3', name: 'C', x: 600, y: 20, w: 120, h: 48, mgmt: '10.2.0.1' }
      ];
      const links = [
        { id: 'l1', a: 'n1', b: 'n2', aIp: '10.1.0.1', bIp: '10.1.0.2' },
        { id: 'l2', a: 'n1', b: 'n3', aIp: '10.1.0.1', bIp: '10.2.0.1' }
      ];
      // 拆分后组合与原 subnetGroups 完全等价（回归保护：渲染层缓存依赖此口径）
      const whole = U.subnetGroups(nodes, links, {});
      const parts = U.subnetPartition(nodes, links);
      const viaParts = U.subnetGroupsFrom(parts, nodes, {});
      eq(parts.length, 2, '归组：两个网段（10.1.0.0/24 与 10.2.0.0/24）');
      eq(whole.length, viaParts.length, '等价：分组数一致');
      eq(JSON.stringify(whole.map(g => [g.key, g.nodeIds])), JSON.stringify(viaParts.map(g => [g.key, g.nodeIds])), '等价：键与成员完全一致');
      eq(whole[0].x, viaParts[0].x, '等价：分组框几何一致');
      // 坐标变化只影响几何段，归组结果（缓存对象）不变
      const parts2 = U.subnetPartition([{ ...nodes[0], x: 9999 }, nodes[1], nodes[2]], links);
      eq(JSON.stringify(parts2.map(g => g.nodeIds)), JSON.stringify(parts.map(g => g.nodeIds)), '缓存：坐标变化不改变归组（拖拽可复用缓存）');
      const viaMoved = U.subnetGroupsFrom(parts, [{ ...nodes[0], x: 9999 }, nodes[1], nodes[2]], {});
      ok(viaMoved[0].x > viaParts[0].x, '几何：坐标变化反映到分组框（几何段随帧计算）');
      // 自定义分组名仍生效
      const named = U.subnetGroupsFrom(parts, nodes, { '10.1.0.0/24': '核心区' });
      ok(String(named[0].name).indexOf('核心区') === 0, '命名：自定义分组名沿用');
    }

    /* ================= 告警等级与分级提示音（js/alert-level.js） ================= */
    {
      const A = /** @type {any} */ (require('../../js/alert-level.js'));
      // 等级与排序：四级固定次序，非法值一律回退默认（脏设置只能影响自己那一项）
      eq(A.LEVELS.join(','), 'info,warning,critical,emergency', '等级：四级固定次序');
      ok(A.rankOf('info') < A.rankOf('warning') && A.rankOf('warning') < A.rankOf('critical') && A.rankOf('critical') < A.rankOf('emergency'), '排序：提示 < 警告 < 严重 < 紧急');
      eq(A.rankOf('nope'), -1, '排序：未知等级返回 -1（不参与比较）');
      eq(A.normalizeLevel('critical'), 'critical', '归一化：合法等级原样返回');
      eq(A.normalizeLevel('CRITICAL'), 'warning', '归一化：大小写不同视为非法（避免脏设置半生效）');
      eq(A.normalizeLevel(null), 'warning', '归一化：空值回退默认等级');
      eq(A.normalizeLevel('x', 'emergency'), 'emergency', '归一化：可指定回退等级');
      eq(A.levelName('emergency'), '紧急', '名称：中文名映射');

      // 事件默认等级表：告警类事件有明确等级，恢复/通知类为提示
      eq(A.levelFor('offline'), 'emergency', '默认表：设备离线为紧急');
      eq(A.levelFor('alert'), 'critical', '默认表：输出关键字告警为严重');
      eq(A.levelFor('recovery'), 'info', '默认表：设备恢复为提示');
      eq(A.levelFor('backup-change'), 'info', '默认表：配置有变化为提示（不值得半夜响铃）');
      eq(A.levelFor('if-error'), 'warning', '默认表：接口错包超阈值为警告（劣化未中断）');
      eq(A.levelFor('if-error-clear'), 'info', '默认表：接口错包恢复为提示');
      eq(A.levelFor('proto'), 'warning', '默认表：三层邻居异常为警告');
      eq(A.levelFor('proto-clear'), 'info', '默认表：三层邻居恢复为提示');
      eq(A.levelFor('unknown-type'), 'warning', '默认表：未知事件类型回退警告');
      let evAllLeveled = true;
      for (const e of A.EVENT_TYPES) if (!A.isLevel(A.EVENT_LEVELS[e.type])) evAllLeveled = false;
      ok(evAllLeveled && A.EVENT_TYPES.length >= 20, '默认表：配置界面的 ' + A.EVENT_TYPES.length + ' 类事件都有合法等级');

      // 用户覆盖：只认合法键值，脏数据不污染其它类型，也不产生原型污染
      const ov = A.normalizeOverrides({ offline: 'warning', 'alert-clear': 'bogus', '__proto__': 'emergency', nope: 'critical', constructor: 'critical' });
      eq(Object.keys(ov).join(','), 'offline', '覆盖：只保留已知事件类型的合法等级');
      eq(A.levelFor('offline', ov), 'warning', '覆盖：用户改写生效');
      eq(A.levelFor('alert', ov), 'critical', '覆盖：未改写的类型仍按默认表');
      ok(({}).offline === undefined, '覆盖：未发生原型污染');
      eq(Object.keys(A.normalizeOverrides(null)).length, 0, '覆盖：空值归一为空表');
      eq(Object.keys(A.normalizeOverrides([1, 2])).length, 0, '覆盖：数组视为非法输入');

      // 声音设置：任何输入都返回可用三件套；音量夹取到 [0,1]
      const sfx = A.normalizeSoundSettings(null);
      ok(sfx.enabled === true && sfx.minLevel === 'warning' && sfx.volume === 0.6, '声音设置：缺省为 开启/警告/60%');
      eq(A.normalizeSoundSettings({ enabled: false }).enabled, false, '声音设置：可整体关闭');
      eq(A.normalizeSoundSettings({ volume: 5 }).volume, 1, '声音设置：音量上限夹到 1');
      eq(A.normalizeSoundSettings({ volume: -3 }).volume, 0, '声音设置：音量下限夹到 0');
      eq(A.normalizeSoundSettings({ volume: 'abc' }).volume, 0.6, '声音设置：非法音量回退默认');
      eq(A.normalizeSoundSettings({ minLevel: 'emergency' }).minLevel, 'emergency', '声音设置：最低发声等级可设');
      eq(A.normalizeSoundSettings({ minLevel: 'zzz' }).minLevel, 'warning', '声音设置：非法最低等级回退默认');

      // 是否发声：总开关优先；低于最低等级不响
      ok(A.shouldPlay('emergency', { enabled: true, minLevel: 'critical' }) === true, '发声：紧急 ≥ 严重门槛');
      ok(A.shouldPlay('warning', { enabled: true, minLevel: 'critical' }) === false, '发声：警告低于严重门槛不响');
      ok(A.shouldPlay('emergency', { enabled: false, minLevel: 'info' }) === false, '发声：总开关关闭后紧急也不响');
      ok(A.shouldPlay('info', { enabled: true, minLevel: 'info' }) === true, '发声：门槛设为提示时提示也响');

      // 音型规格：四个等级必须互不相同，否则「按等级发声」形同虚设
      const sigs = A.LEVELS.map(lv => JSON.stringify(A.SOUNDS[lv].waves));
      ok(new Set(sigs).size === 4, '音型：四个等级的音型互不相同');
      ok(A.soundDurationMs('emergency') > A.soundDurationMs('info'), '音型：紧急比提示更长（更抓耳）');
      let toneOk = true;
      for (const lv of A.LEVELS) {
        const sp = A.soundSpec(lv);
        if (!sp || !Array.isArray(sp.waves) || !sp.waves.length || !sp.waves.every(w => w.f > 0 && w.d > 0)) toneOk = false;
      }
      ok(toneOk, '音型：每个等级的音都有合法频率与时长');
      eq(A.soundSpec('bogus').waves.length, A.SOUNDS.warning.waves.length, '音型：未知等级回退默认等级音型');
      ok(A.SOUNDS.emergency.gain >= A.SOUNDS.info.gain, '音量系数：越紧急越响');
      ok(A.MIN_GAP_MS >= 300, '节流：最短发声间隔 ≥300ms（多台同时告警不糊成一片）');

      // Syslog 级别 / Trap 含义映射
      eq(A.levelFromSyslogSeverity(0), 'emergency', 'Syslog：emerg 为紧急');
      eq(A.levelFromSyslogSeverity(3), 'critical', 'Syslog：err 为严重');
      eq(A.levelFromSyslogSeverity(4), 'warning', 'Syslog：warning 为警告');
      eq(A.levelFromSyslogSeverity(6), 'info', 'Syslog：info 为提示');
      eq(A.levelFromSyslogSeverity(undefined), 'warning', 'Syslog：缺级别回退警告');
      eq(A.levelFromTrap('linkDown（接口断开）'), 'critical', 'Trap：接口断开为严重');
      eq(A.levelFromTrap('authenticationFailure（认证失败）'), 'critical', 'Trap：认证失败为严重');
      eq(A.levelFromTrap('linkUp（接口恢复）'), 'info', 'Trap：接口恢复为提示');
      eq(A.levelFromTrap('coldStart（冷启动）'), 'warning', 'Trap：冷启动为警告');
      eq(A.levelFromTrap('enterprise（1.3.6.1.4.1.9）'), 'warning', 'Trap：企业自定义为警告');

      // 双形态导出：渲染层无打包器，经 globalThis 取用同一份定义
      ok(!!globalThis.TopoAlertLevel && globalThis.TopoAlertLevel.LEVELS.length === 4, '双形态导出：挂载 globalThis.TopoAlertLevel（渲染层可用）');

      // 告警升级（bumpLevel / pickEscalations）
      eq(A.bumpLevel('warning'), 'critical', '升级：warning → critical');
      eq(A.bumpLevel('critical'), 'emergency', '升级：critical → emergency');
      eq(A.bumpLevel('emergency'), 'emergency', '升级：emergency 封顶不再升');
      eq(A.normalizeSoundSettings({ escalateMin: 9999 }).escalateMin, 1440, '升级：设置分钟数钳制 0~1440');
      eq(A.normalizeSoundSettings({}).escalateMin, 0, '升级：缺省关闭（0），不改变既有行为');
      const now = Date.now();
      const evs = [
        { ts: now - 40 * 60000, type: 'offline', level: 'emergency', name: 'R1', detail: 'TCP 探测失败', deviceId: 'd1', host: 'h1', key: 'k1' },
        { ts: now - 40 * 60000, type: 'offline', level: 'emergency', name: 'R2', ackAt: now - 1000, key: 'k2' },
        { ts: now - 40 * 60000, type: 'offline', level: 'emergency', name: 'R3', escalatedAt: now - 1000, key: 'k3' },
        { ts: now - 40 * 60000, type: 'recovery', level: 'info', name: 'R4', key: 'k4' },
        { ts: now - 1 * 60000, type: 'alert', level: 'critical', name: 'R5', key: 'k5' },
        { ts: now - 40 * 60000, type: 'alert-escalate', level: 'emergency', name: 'R1', key: 'k1e' }
      ];
      const picks = A.pickEscalations(evs, { now, minMinutes: 30, maxPerRun: 5 });
      eq(picks.length, 1, '升级挑选：仅未确认+未升级+达门槛+超时的入选（已确认/已升级/info/未超时/升级条目均排除）');
      eq(picks[0].name, 'R1', '升级挑选：命中 R1');
      eq(picks[0].newLevel, 'emergency', '升级挑选：emergency 已封顶');
      eq(picks[0].ageMin, 40, '升级挑选：携带未确认时长');
      eq(A.pickEscalations(evs, { now, minMinutes: 30, maxPerRun: 5, minLevel: 'emergency' }).length, 1, '升级挑选：门槛 emergency 仍含 emergency 事件');
      eq(A.pickEscalations(evs, { now, minMinutes: 0 }).length, 0, '升级挑选：0 分钟 = 关闭');
      eq(A.pickEscalations(evs.slice(0, 1).concat(evs.slice(1)).map((e, i) => i === 1 ? Object.assign({}, e, { ackAt: 0, escalatedAt: 0 }) : e), { now, minMinutes: 30, maxPerRun: 1 }).length, 1, '升级挑选：单轮封顶生效');
    }

    /* ================= 告警外发 Webhook（js/webhook-notify.js） ================= */
    {
      const WHN = /** @type {any} */ (require('../../js/webhook-notify.js'));
      // 配置归一化：URL 校验 / 格式白名单 / 钳制 / 脏数据逐字段回默认
      const c0 = WHN.normalizeWebhookCfg(null);
      eq(c0.enabled, false, '外发：默认未启用');
      eq(c0.format, 'generic', '外发：默认通用 JSON');
      eq(c0.minLevel, 'warning', '外发：默认最低等级警告');
      eq(c0.cooldownSec, 10, '外发：默认冷却 10 秒');
      const c1 = WHN.normalizeWebhookCfg({ enabled: true, url: 'https://qyapi.weixin.qq.com/hook?key=x', format: 'wecom', minLevel: 'critical', cooldownSec: 99999, timeoutSec: 0 });
      eq(c1.enabled, true, '外发：合法地址可启用');
      eq(c1.format, 'wecom', '外发：格式白名单透传');
      eq(c1.minLevel, 'critical', '外发：最低等级透传');
      eq(c1.cooldownSec, 3600, '外发：冷却上限钳制 3600');
      eq(c1.timeoutSec, 1, '外发：超时下限钳制 1 秒');
      eq(WHN.normalizeWebhookCfg({ enabled: true, url: 'ftp://x', format: 'bogus', minLevel: 'zzz' }).enabled, false, '外发：非 http(s) 地址不启用');
      eq(WHN.normalizeWebhookCfg({ enabled: true, url: 'http://evil.example/hook' }).enabled, false, '外发：公网 http 明文地址不启用（签名/正文会明文外发）');
      eq(WHN.normalizeWebhookCfg({ enabled: true, url: 'http://127.0.0.1:8080/hook' }).enabled, true, '外发：回环 http 地址放行（本地联调）');
      eq(WHN.normalizeWebhookCfg({ enabled: true, url: 'https://a', format: 'bogus' }).format, 'generic', '外发：未知格式回退通用');
      eq(WHN.normalizeWebhookCfg({ enabled: 1, url: 'https://a', secret: { bad: 1 } }).secret, '', '外发：非字符串密钥清空');
      // 消息构造：四种格式 payload 结构 + 钉钉/飞书加签字段
      const msg = { title: '网络拓扑管理软件 · 设备离线', body: '核心R1（10.0.0.1）探测失败', level: 'emergency', ts: 1700000000000 };
      const g = WHN.buildDispatch({ url: 'https://hook.example/x', format: 'generic' }, msg);
      eq(g.payload.source, 'NetTopo', '通用：payload 带 source');
      eq(g.payload.level, 'emergency', '通用：payload 带等级');
      eq(g.payload.title, '设备离线', '通用：标题剥离本软件前缀');
      eq(g.url, 'https://hook.example/x', '通用：URL 原样');
      const w = WHN.buildDispatch({ url: 'https://qyapi.weixin.qq.com/hook?key=x', format: 'wecom' }, msg);
      eq(w.payload.msgtype, 'text', '企业微信：msgtype=text');
      ok(w.payload.text.content.indexOf('核心R1') >= 0 && w.payload.text.content.indexOf('网络拓扑管理软件') < 0, '企业微信：正文含设备信息且不含软件前缀');
      ok(w.payload.text.content.indexOf('[紧急]') >= 0, '企业微信：文本尾部带等级名');
      const d = WHN.buildDispatch({ url: 'https://oapi.dingtalk.com/robot/send?access_token=t', format: 'dingtalk', secret: 'SEC123' }, msg);
      eq(d.payload.msgtype, 'text', '钉钉：msgtype=text');
      ok(d.url.indexOf('timestamp=1700000000000') > 0 && d.url.indexOf('&sign=') > 0, '钉钉：加签拼到 URL（timestamp+sign）');
      const d2 = WHN.buildDispatch({ url: 'https://oapi.dingtalk.com/robot/send?access_token=t', format: 'dingtalk' }, msg);
      eq(d2.url, 'https://oapi.dingtalk.com/robot/send?access_token=t', '钉钉：未配置密钥不改 URL');
      const f = WHN.buildDispatch({ url: 'https://open.feishu.cn/hook/x', format: 'feishu', secret: 'SEC456' }, msg);
      eq(f.payload.msg_type, 'text', '飞书：msg_type=text');
      eq(f.payload.timestamp, '1700000000', '飞书：加签带秒级 timestamp');
      ok(/^[A-Za-z0-9+/]{43}=$/.test(f.payload.sign), '飞书：sign 为 base64(HMAC-SHA256)（44 字符）');
      // 签名确定性：同输入同输出、不同 ts 不同签名
      eq(WHN.dingtalkSign('SEC', 1000), WHN.dingtalkSign('SEC', 1000), '签名：钉钉确定性');
      ok(WHN.dingtalkSign('SEC', 1000) !== WHN.dingtalkSign('SEC', 2000), '签名：钉钉随时间变化');
      ok(WHN.feishuSign('SEC', 1000) !== WHN.feishuSign('SEC', 2000), '签名：飞书随时间变化');
      // postJson：本地 HTTP 假接收端（收包断言 + 2xx/5xx/坏地址三分支）
      const http = /** @type {any} */ (require('http'));
      const got = [];
      const srv = http.createServer((req, res) => {
        let n = 0; const chunks = [];
        req.on('data', (c) => { chunks.push(c); n += c.length; });
        req.on('end', () => {
          got.push({ url: req.url, ct: req.headers['content-type'], body: Buffer.concat(chunks).toString('utf8') });
          if (req.url.indexOf('fail') >= 0) { res.writeHead(500); res.end('boom'); return; }
          res.writeHead(200); res.end('ok');
        });
      });
      await new Promise((res) => srv.listen(0, '127.0.0.1', res));
      const wport = srv.address().port;
      const pr1 = await WHN.postJson('http://127.0.0.1:' + wport + '/hook', { a: 1 }, 3000);
      eq(pr1.ok, true, 'postJson：2xx 判成功');
      eq(got[0].ct, 'application/json', 'postJson：Content-Type 为 JSON');
      eq(JSON.parse(got[0].body).a, 1, 'postJson：JSON 正文到达接收端');
      const pr2 = await WHN.postJson('http://127.0.0.1:' + wport + '/fail', { a: 1 }, 3000);
      eq(pr2.ok, false, 'postJson：5xx 判失败');
      ok(String(pr2.error).indexOf('500') >= 0, 'postJson：失败原因带状态码');
      const pr3 = await WHN.postJson('http://127.0.0.1:1/nope', { a: 1 }, 1500);
      eq(pr3.ok, false, 'postJson：连接失败如实返回');
      // WebhookSender：等级过滤 + 冷却 + notify 端到端送达
      const logs = [];
      const sender = new WHN.WebhookSender({
        loadCfg: () => ({ enabled: true, url: 'http://127.0.0.1:' + wport + '/hook', format: 'generic', minLevel: 'critical', cooldownSec: 3600, timeoutSec: 3 }),
        log: (m) => logs.push(m)
      });
      eq(sender.shouldSend(sender.cfg(), 'emergency'), true, '调度：紧急 ≥ 最低等级（严重）外发');
      eq(sender.shouldSend(sender.cfg(), 'warning'), false, '调度：警告低于最低等级不外发');
      sender.notify('网络拓扑管理软件 · 设备离线', 'SW1 探测失败', 'critical'); // 触发发送（冷却窗口开启）
      sender.notify('网络拓扑管理软件 · 接口错包告警', 'GE0/0/1 错包', 'emergency'); // 冷却期内但等级更高 → 穿透
      await new Promise((r) => setTimeout(r, 300));
      const hookGot = () => got.filter(x => x.url === '/hook'); // /fail 是 5xx 探测用例，不计入外发
      eq(hookGot().length, 3, '调度：冷却期只压同等级/更低等级，紧急告警穿透外发（首条 + 探测 + 穿透）');
      eq(JSON.parse(hookGot()[1].body).title, '设备离线', '调度：外发正文剥离软件前缀');
      eq(JSON.parse(hookGot()[2].body).level, 'emergency', '调度：穿透外发的是更高等级那条');
      sender.notify('x', 'y', 'info'); // 等级不足 → 不发
      await new Promise((r) => setTimeout(r, 150));
      eq(hookGot().length, 3, '调度：低于最低等级的外发被过滤');
      const tr = await sender.test();
      eq(tr.ok, true, '测试：绕过冷却与等级直发成功');
      srv.close();
    }

    /* ================= NetFlow / IPFIX 收集器（js/svc-netflow.js + net-services 集成） ================= */
    {
      const dgram = /** @type {any} */ (require('dgram'));
      const { NetflowServer, parseNetflowPacket } = /** @type {any} */ (require('../../js/svc-netflow.js'));
      const { normalizeConfig } = /** @type {any} */ (require('../../js/net-services.js'));
      // —— 包构造器 ——
      const ipBytes = (s) => s.split('.').map(Number);
      function v5Packet(flows) {
        const buf = Buffer.alloc(24 + flows.length * 48);
        buf.writeUInt16BE(5, 0); buf.writeUInt16BE(flows.length, 2);
        buf.writeUInt32BE(Math.floor(Date.now() / 1000), 8);
        flows.forEach((f, i) => {
          const o = 24 + i * 48;
          ipBytes(f.src).forEach((x, k) => { buf[o + k] = x; });
          ipBytes(f.dst).forEach((x, k) => { buf[o + 4 + k] = x; });
          buf.writeUInt16BE(f.inIf || 1, o + 12); buf.writeUInt16BE(f.outIf || 2, o + 14);
          buf.writeUInt32BE(f.pkts, o + 16); buf.writeUInt32BE(f.bytes, o + 20);
          buf.writeUInt32BE(f.first || 0, o + 24); buf.writeUInt32BE(f.last || 1000, o + 28);
          buf.writeUInt16BE(f.sport, o + 32); buf.writeUInt16BE(f.dport, o + 34);
          buf[o + 38] = f.proto;
        });
        return buf;
      }
      const V9_FIELDS = [[8, 4], [12, 4], [7, 2], [11, 2], [4, 1], [1, 4], [2, 4], [22, 4], [21, 4]]; // 29B/记录
      const V9_REC_LEN = 29;
      function tmplPacket(version, tplFsId, sourceId, tplId) {
        const body = Buffer.alloc(4 + V9_FIELDS.length * 4);
        body.writeUInt16BE(tplId, 0); body.writeUInt16BE(V9_FIELDS.length, 2);
        V9_FIELDS.forEach(([t, l], i) => { body.writeUInt16BE(t, 4 + i * 4); body.writeUInt16BE(l, 6 + i * 4); });
        const fs = Buffer.alloc(4 + body.length);
        fs.writeUInt16BE(tplFsId, 0); fs.writeUInt16BE(fs.length, 2); body.copy(fs, 4);
        const hdrLen = version === 10 ? 16 : 20;
        const pkt = Buffer.alloc(hdrLen + fs.length);
        pkt.writeUInt16BE(version, 0); pkt.writeUInt16BE(1, 2);
        pkt.writeUInt32BE(Math.floor(Date.now() / 1000), version === 10 ? 4 : 8);
        pkt.writeUInt32BE(sourceId, version === 10 ? 12 : 16);
        fs.copy(pkt, hdrLen);
        return pkt;
      }
      function dataPacket(version, sourceId, tplId, recs) {
        const dataBody = Buffer.alloc(recs.length * V9_REC_LEN);
        recs.forEach((r, i) => {
          const o = i * V9_REC_LEN;
          ipBytes(r.src).forEach((x, k) => { dataBody[o + k] = x; });
          ipBytes(r.dst).forEach((x, k) => { dataBody[o + 4 + k] = x; });
          dataBody.writeUInt16BE(r.sport, o + 8); dataBody.writeUInt16BE(r.dport, o + 10);
          dataBody[o + 12] = r.proto;
          dataBody.writeUInt32BE(r.bytes, o + 13); dataBody.writeUInt32BE(r.pkts, o + 17);
          dataBody.writeUInt32BE(r.first || 0, o + 21); dataBody.writeUInt32BE(r.last || 500, o + 25);
        });
        const fs = Buffer.alloc(4 + dataBody.length);
        fs.writeUInt16BE(tplId, 0); fs.writeUInt16BE(fs.length, 2); dataBody.copy(fs, 4);
        const hdrLen = version === 10 ? 16 : 20;
        const pkt = Buffer.alloc(hdrLen + fs.length);
        pkt.writeUInt16BE(version, 0); pkt.writeUInt16BE(recs.length, 2);
        pkt.writeUInt32BE(Math.floor(Date.now() / 1000), version === 10 ? 4 : 8);
        pkt.writeUInt32BE(sourceId, version === 10 ? 12 : 16);
        fs.copy(pkt, hdrLen);
        return pkt;
      }
      // —— v5 解析 ——
      const r5 = parseNetflowPacket(v5Packet([
        { src: '10.0.0.1', dst: '10.0.0.2', sport: 1234, dport: 443, proto: 6, pkts: 100, bytes: 50000, first: 0, last: 2500 },
        { src: '10.0.0.3', dst: '8.8.8.8', sport: 0, dport: 0, proto: 1, pkts: 2, bytes: 168, first: 100, last: 100 }
      ]), '192.168.1.1', new Map());
      ok(r5.ok && r5.version === 5 && r5.records.length === 2, 'NetFlow v5：2 条记录解析');
      const f0 = r5.records[0];
      eq(f0.src + '>' + f0.dst, '10.0.0.1>10.0.0.2', 'v5：源/目的地址');
      eq(f0.sport + '/' + f0.dport, '1234/443', 'v5：端口');
      eq(f0.proto, 6, 'v5：协议号 TCP');
      eq(f0.bytes, 50000, 'v5：字节数');
      eq(f0.durMs, 2500, 'v5：持续时间 = last − first（毫秒）');
      eq(r5.records[1].proto, 1, 'v5：ICMP 记录');
      // —— v9：模板先到才可解 ——
      const tmpl = new Map();
      const rNoT = parseNetflowPacket(dataPacket(9, 7, 256, [{ src: '10.0.0.1', dst: '10.0.0.2', sport: 80, dport: 51000, proto: 6, bytes: 9000, pkts: 10 }]), '192.168.1.1', tmpl);
      eq(rNoT.records.length, 0, 'NetFlow v9：模板未到时数据流丢弃并计数');
      ok(rNoT.dropped >= 1, 'NetFlow v9：丢弃计数如实');
      const rT = parseNetflowPacket(tmplPacket(9, 0, 7, 256), '192.168.1.1', tmpl);
      ok(rT.ok && rT.templates.length === 1, 'NetFlow v9：模板 FlowSet 解析并缓存');
      const rD = parseNetflowPacket(dataPacket(9, 7, 256, [{ src: '10.0.0.1', dst: '10.0.0.2', sport: 80, dport: 51000, proto: 6, bytes: 9000, pkts: 10, first: 0, last: 500 }]), '192.168.1.1', tmpl);
      eq(rD.records.length, 1, 'NetFlow v9：按模板展开数据记录');
      const v9f = rD.records[0];
      eq(v9f.src + '>' + v9f.dst, '10.0.0.1>10.0.0.2', 'v9：字段映射（源/目的）');
      eq(v9f.bytes, 9000, 'v9：IN_BYTES 映射');
      eq(v9f.durMs, 500, 'v9：FIRST/LAST_SWITCHED 差值');
      // 不同 sourceId 的模板互不串用
      const rD2 = parseNetflowPacket(dataPacket(9, 8, 256, [{ src: '10.0.0.1', dst: '10.0.0.2', sport: 80, dport: 51000, proto: 6, bytes: 9000, pkts: 10 }]), '192.168.1.1', tmpl);
      eq(rD2.records.length, 0, 'v9：模板按 来源+sourceId+模板Id 隔离（不同 sourceId 不共用）');
      // —— IPFIX v10：模板 FlowSet id=2 ——
      const tmpl10 = new Map();
      parseNetflowPacket(tmplPacket(10, 2, 3, 256), '192.168.1.2', tmpl10);
      const r10 = parseNetflowPacket(dataPacket(10, 3, 256, [{ src: '172.16.0.5', dst: '172.16.0.9', sport: 22, dport: 40000, proto: 6, bytes: 777, pkts: 7 }]), '192.168.1.2', tmpl10);
      eq(r10.records.length, 1, 'IPFIX v10：模板+数据解析');
      eq(r10.records[0].dport, 40000, 'IPFIX：字段映射');
      // —— 畸形包安全 ——
      ok(parseNetflowPacket(Buffer.from([1, 2]), 'x', new Map()).ok === false, '畸形：短包拒绝');
      ok(parseNetflowPacket(Buffer.from([0, 3, 0, 1, 0, 0, 0, 0, 0, 0]), 'x', new Map()).ok === false, '畸形：不支持的版本');
      const rBad = parseNetflowPacket((() => { const b = v5Packet([{ src: '10.0.0.1', dst: '10.0.0.2', sport: 1, dport: 2, proto: 17, pkts: 1, bytes: 60 }]); b.writeUInt16BE(999, 2); return b.subarray(0, 60); })(), 'x', new Map());
      ok(rBad.ok && rBad.records.length === 0, '畸形：count 与实际长度不符按可解析条数（0 条）不抛错');
      // —— 0 长度模板：曾经一个 32 字节 UDP 包就能让主进程死循环（fOff 不前进 → q 不变、parsed 不自增）——
      // 模板构造：任意字段表（含空表与长度 0 的字段）
      const tmplOf = (tplId, fields) => {
        const body = Buffer.alloc(4 + fields.length * 4);
        body.writeUInt16BE(tplId, 0); body.writeUInt16BE(fields.length, 2);
        fields.forEach(([t, l], i) => { body.writeUInt16BE(t, 4 + i * 4); body.writeUInt16BE(l, 6 + i * 4); });
        const pkt = Buffer.alloc(24 + body.length);
        pkt.writeUInt16BE(9, 0); pkt.writeUInt16BE(1, 2); pkt.writeUInt32BE(1, 12); pkt.writeUInt32BE(0, 16);
        pkt.writeUInt16BE(0, 20); pkt.writeUInt16BE(4 + body.length, 22); body.copy(pkt, 24);
        return pkt;
      };
      // 空数据 FlowSet（body 长度为 0）
      const emptyDataFs = (tplId) => {
        const pkt = Buffer.alloc(24);
        pkt.writeUInt16BE(9, 0); pkt.writeUInt16BE(1, 2); pkt.writeUInt32BE(1, 12); pkt.writeUInt32BE(0, 16);
        pkt.writeUInt16BE(tplId, 20); pkt.writeUInt16BE(4, 22);
        return pkt;
      };
      const tmplZero = new Map();
      parseNetflowPacket(tmplOf(256, []), '10.9.9.7', tmplZero);            // fieldCount = 0
      const rZ0 = parseNetflowPacket(emptyDataFs(256), '10.9.9.7', tmplZero);
      ok(rZ0.ok && rZ0.records.length === 0 && rZ0.dropped >= 1, 'NetFlow v9：0 字段模板的数据流整段丢弃且不死循环');
      const tmplZeroLen = new Map();
      parseNetflowPacket(tmplOf(257, [[8, 0], [12, 0]]), '10.9.9.8', tmplZeroLen); // 字段长度全 0
      const rZ1 = parseNetflowPacket(emptyDataFs(257), '10.9.9.8', tmplZeroLen);
      ok(rZ1.ok && rZ1.records.length === 0 && rZ1.dropped >= 1, 'NetFlow v9：字段长度全 0 的模板同样丢弃不死循环');
      // 同包「0 长度模板 + 数据 FlowSet」＝当初实测挂死的最短报文（32 字节）
      const attackPkt = (() => {
        const hdr = Buffer.alloc(20);
        hdr.writeUInt16BE(9, 0); hdr.writeUInt16BE(2, 2); hdr.writeUInt32BE(1, 12); hdr.writeUInt32BE(0, 16);
        return Buffer.concat([hdr, tmplOf(256, []).subarray(20), emptyDataFs(256).subarray(20)]);
      })();
      const rAtk = parseNetflowPacket(attackPkt, '10.9.9.9', new Map());
      ok(attackPkt.length === 32 && rAtk.ok && rAtk.records.length === 0, 'NetFlow v9：32 字节「0 长度模板+空数据流」报文立即返回（防主进程死循环）');
      // 防御不得误伤正常模板：同一 exporter 同时存在 0 长度与正常模板时，正常记录仍要解出来
      const tmplMix = new Map();
      parseNetflowPacket(tmplPacket(9, 0, 9, 256), '10.9.9.10', tmplMix);
      parseNetflowPacket(tmplOf(257, []), '10.9.9.10', tmplMix);
      const rMix = parseNetflowPacket(dataPacket(9, 9, 256, [{ src: '10.0.0.1', dst: '10.0.0.2', sport: 80, dport: 51000, proto: 6, bytes: 9000, pkts: 10 }]), '10.9.9.10', tmplMix);
      eq(rMix.records.length, 1, 'NetFlow v9：存在 0 长度模板时正常模板的记录仍解析（防御不误伤）');
      // 模板缓存分桶淘汰：外部源不得挤掉真实设备的模板（旧实现全局删最旧一半，一包即可冲刷）
      {
        const tmA = new Map();
        parseNetflowPacket(tmplPacket(9, 0, 77, 400), '10.0.0.1', tmA);   // 真实设备模板
        const flood = [];
        for (let i = 0; i < 300; i++) {
          const body = Buffer.alloc(4);
          body.writeUInt16BE(1000 + i, 0); body.writeUInt16BE(0, 2);     // fieldCount=0 的伪造模板
          const fs = Buffer.alloc(4 + body.length);
          fs.writeUInt16BE(0, 0); fs.writeUInt16BE(fs.length, 2); body.copy(fs, 4);
          flood.push(fs);
        }
        const hdr = Buffer.alloc(20);
        hdr.writeUInt16BE(9, 0); hdr.writeUInt16BE(300, 2); hdr.writeUInt32BE(1, 12); hdr.writeUInt32BE(0, 16);
        const floodPkt = Buffer.concat([hdr].concat(flood));
        const rFlood = parseNetflowPacket(floodPkt, '10.0.0.66', tmA);
        ok(rFlood.ok, 'NetFlow：洪流模板包解析不抛错');
        ok(tmA.has('10.0.0.1|77|400'), 'NetFlow：模板缓存分桶——外部洪流不挤掉真实设备的模板');
        const rReal = parseNetflowPacket(dataPacket(9, 77, 400, [{ src: '10.0.0.1', dst: '10.0.0.2', sport: 80, dport: 51000, proto: 6, bytes: 9000, pkts: 10 }]), '10.0.0.1', tmA);
        eq(rReal.records.length, 1, 'NetFlow：洪流之后真实设备的数据流仍能正常解析');
        ok(rFlood.templates.length <= 64, 'NetFlow：单包模板数封顶（实际 ' + rFlood.templates.length + ' ≤ 64）');
      }
      // —— 服务器端到端（UDP 回环）——
      const srv2 = new NetflowServer({ maxPps: 1000 });
      const sr = await srv2.start(0);
      ok(sr.ok && sr.port > 0, '服务器：回环随机端口启动');
      const cli = dgram.createSocket('udp4');
      const sendP = (buf) => new Promise((res) => cli.send(buf, srv2.port, '127.0.0.1', res));
      // v9 全流程：模板包 + 数据包
      await sendP(tmplPacket(9, 0, 42, 1024));
      await sendP(dataPacket(9, 42, 1024, [
        { src: '10.1.1.1', dst: '10.2.2.2', sport: 4444, dport: 80, proto: 6, bytes: 10000, pkts: 20, first: 0, last: 400 },
        { src: '10.1.1.1', dst: '10.2.2.2', sport: 4444, dport: 80, proto: 6, bytes: 5000, pkts: 10, first: 0, last: 400 }
      ]));
      await sendP(v5Packet([{ src: '10.1.1.1', dst: '10.2.2.2', sport: 4444, dport: 80, proto: 6, pkts: 5, bytes: 2500 }]));
      await new Promise((r) => setTimeout(r, 250));
      const tail = srv2.tail(0);
      eq(tail.items.length, 3, '端到端：tail 返回 3 条明细（v9×2 + v5×1）');
      ok(tail.items[0].exporter === '127.0.0.1' && tail.items[0].version === 9, '端到端：明细带来源与版本');
      const sess = srv2.sessions(10);
      eq(sess.items.length, 1, '端到端：五元组聚合为 1 个会话（三批合并）');
      eq(sess.items[0].bytes, 17500, '端到端：会话字节数累计（10000+5000+2500）');
      eq(sess.items[0].flows, 3, '端到端：会话流批数累计');
      const flt = srv2.flows({ kw: '10.2.2.2' });
      eq(flt.items.length, 3, '端到端：关键字过滤命中全部');
      eq(srv2.flows({ kw: '999.1.1.1' }).items.length, 0, '端到端：无命中返回空');
      srv2.clear();
      eq(srv2.tail(0).items.length, 0 && srv2.sessions(5).total, '端到端：清空后明细与统计复位');
      // 限速：maxPps=1 时同秒第二个包被丢弃
      const srv3 = new NetflowServer({ maxPps: 1 });
      await srv3.start(0);
      const c3 = dgram.createSocket('udp4');
      const p = v5Packet([{ src: '10.0.0.1', dst: '10.0.0.2', sport: 1, dport: 2, proto: 17, pkts: 1, bytes: 60 }]);
      c3.send(p, srv3.port, '127.0.0.1');
      c3.send(p, srv3.port, '127.0.0.1');
      c3.send(p, srv3.port, '127.0.0.1');
      await new Promise((r) => setTimeout(r, 200));
      eq(srv3.status().stats.rateLimited, 2, '限速：超限包丢弃并计数');
      c3.close();
      await srv3.stop();
      // NetServices 集成：配置归一化 + 启停
      const nc = normalizeConfig({ netflow: { enabled: true, port: 10995, maxPps: 999999 } });
      ok(nc.netflow.enabled === true && nc.netflow.port === 10995, 'net-services：NetFlow 配置透传');
      eq(nc.netflow.maxPps, 100000, 'net-services：限速上限钳制 100000');
      eq(normalizeConfig({}).netflow.port, 9995, 'net-services：默认端口 9995');
      cli.close();
      await srv2.stop();
    }

    /* ================= 端到端链路连通性监测：路径与判定（js/link-path.js） ================= */
    {
      const L = /** @type {any} */ (require('../../js/link-path.js'));
      const g = {
        nodes: [
          { id: 'a', name: 'SW1', mgmt: '10.0.0.1' },
          { id: 'b', name: 'SW2', mgmt: '10.0.0.2' },
          { id: 'c', name: 'SW3', mgmt: '10.0.0.3' },
          { id: 'd', name: 'ISO', mgmt: '' }
        ],
        links: [
          { id: 'l1', a: 'a', b: 'b', aIp: '', bIp: '10.1.0.2', aIf: 'GE0/0/1', bIf: 'GE0/0/1', bw: 1000 },
          { id: 'l2', a: 'b', b: 'c', aIp: '10.2.0.1', bIp: '10.2.0.2', aIf: 'GE0/0/2', bIf: 'GE0/0/1', bw: 1000 },
          { id: 'l3', a: 'c', b: 'd', aIp: '', bIp: '', aIf: 'GE0/0/9', bIf: 'eth0', bw: 100 }
        ]
      };

      // 地址与主机名校验：任何会跑进命令行的字符串都必须先过这里（'-t' 之类会被 ping 当选项）
      ok(L.isIpv4('10.0.0.1') && !L.isIpv4('10.0.0.256') && !L.isIpv4('10.0.0'), '校验：IPv4 字面量');
      ok(L.isHost('sw1.core') && L.isHost('10.0.0.1'), '校验：主机名与地址都能用');
      ok(!L.isHost('-t') && !L.isHost('a b') && !L.isHost('a\nb') && !L.isHost('x'.repeat(80)), '校验：选项前缀/空白/换行/超长一律拒绝');
      eq(L.mgmtHostsOf({ mgmt: '10.0.0.1', mgmts: ['10.0.0.2', '10.0.0.1'] }).join(','), '10.0.0.1,10.0.0.2', '管理地址：去重保序');
      eq(L.mgmtHostsOf(null).length, 0, '管理地址：空节点返回空表');

      // 连线级任务：每条连线一个任务、双向各一段（只认接口 IP——管理地址通不代表这条链路通）
      const built = L.buildLinkTasks(g, { idOf: (i) => 'lk' + (i + 1) });
      eq(built.tasks.length, 2, '连线任务：两端有接口 IP 的连线各建一个任务（l3 两端都没接口 IP 被跳过）');
      eq(built.skipped.length, 1, '连线任务：没接口 IP 的连线如实计入 skipped，且说明管理地址不能代表链路');
      const t1 = built.tasks[0];
      eq(t1.kind, 'link', '连线任务：kind=link');
      eq(t1.segments.length, 1, '连线任务：一侧缺接口 IP 时只建单向段');
      eq(t1.segments[0].target, '10.1.0.2', '连线任务：目标取对端接口 IP');
      ok(/仅单向监测/.test(t1.name), '连线任务：单向监测在名称里如实标注（' + t1.name + '）');
      eq(built.tasks[1].segments.length, 2, '连线任务：两端都有接口 IP 时双向各一段');
      eq(built.tasks[1].linkIds.join(','), 'l2,l2', '连线任务：两段都挂在同一条连线上（画布着色用）');
      ok(/SW2/.test(t1.name) && /SW1/.test(t1.name), '连线任务：名称含两端设备（' + t1.name + '）');

      // 端到端路径：沿拓扑选路 + 逐段目标；跳数上限与不可达都要如实报错
      const p = L.buildPathTask(g, 'a', 'c', { id: 'p1', bestPath: null });
      ok(p.ok === true && p.task.nodeIds.join(',') === 'a,b,c', '路径任务：选到 A→B→C（' + (p.ok ? p.task.nodeIds.join('→') : p.error) + '）');
      eq(p.task.segments.length, 2, '路径任务：2 跳 = 2 段');
      eq(p.task.segments[1].target, '10.2.0.2', '路径任务：第二段目标取该跳对端接口 IP');
      eq(p.task.kind, 'path', '路径任务：kind=path');
      ok(/端到端/.test(p.task.name) && /2 跳/.test(p.task.name), '路径任务：名称写明端到端与跳数（' + p.task.name + '）');
      const pSelf = L.buildPathTask(g, 'a', 'a', { id: 'p2' });
      ok(pSelf.ok === false && /相同/.test(pSelf.error), '路径任务：起止相同如实拒绝');
      const pIso = L.buildPathTask(g, 'a', 'd', { id: 'p3' });
      ok(pIso.ok === true && pIso.skipped.length === 1 && /无可用地址/.test(pIso.task.name), '路径任务：有跳没有地址时仍建任务，但名称如实标注未纳入探测（' + (pIso.ok ? pIso.task.name : pIso.error) + '）');
      const pMissing = L.buildPathTask(g, 'a', 'nope', { id: 'p4' });
      ok(pMissing.ok === false && /不存在/.test(pMissing.error), '路径任务：设备不存在如实报错');
      // 注入的最宽路径选择（渲染层传 U.bestPath）：走注入实现而不是内建 BFS
      let injected = false;
      const pInj = L.buildPathTask(g, 'a', 'c', { id: 'p5', bestPath: () => { injected = true; return { nodeIds: ['a', 'b', 'c'], linkIds: ['l1', 'l2'], bottleneck: 1000 }; } });
      ok(injected && pInj.ok, '路径任务：注入的 bestPath 被采用（与「路径分析」同一套聚合/最宽语义）');

      // 归一化：渲染层载荷当不可信输入
      ok(L.normTask(null) === null, '归一化：空载荷拒绝');
      ok(L.normTask({ id: 'bad id!', segments: [{ target: '10.0.0.1' }] }) === null, '归一化：非法 id 拒绝');
      ok(L.normTask({ id: 'x1', segments: [] }) === null, '归一化：没有可探测段的任务拒绝');
      ok(L.normTask({ id: 'x1', segments: [{ target: '-t' }] }) === null, '归一化：目标地址非法的段被丢弃（任务随之作废）');
      const nt = L.normTask({ id: 'x1', name: 'n', mode: 'device', protocol: 'tcp', port: 99999, intervalSec: 1, timeoutMs: 1, failThreshold: 99, vendor: 'huawei',
        segments: [{ index: 0, target: '10.0.0.2', from: { deviceId: 'a', host: '10.0.0.1', password: 'p' } }, { target: 'bad host' }] });
      eq(nt.id, 'x1', '归一化：保留合法 id（主进程按 id 建任务）');
      eq(nt.segments.length, 1, '归一化：非法段被丢弃');
      eq(nt.intervalSec, 10, '归一化：间隔下限钳制到 10s（防误填 1s 打爆设备）');
      eq(nt.timeoutMs, 500, '归一化：超时下限钳制到 500ms');
      eq(nt.port, 65535, '归一化：端口钳制到上限（' + nt.port + '）');
      eq(nt.failThreshold, 5, '归一化：去抖阈值上限钳制到 5');
      eq(nt.mode, 'device', '归一化：探测方式保留');
      eq(nt.vendor, 'huawei', '归一化：厂家保留');

      // 本机逐跳目标去重（同一地址只发一次包）
      const tgt = L.localTargets({ segments: [{ index: 0, target: '10.0.0.9' }, { index: 1, target: '10.0.0.9' }, { index: 2, target: '10.0.0.8' }] });
      eq(tgt.length, 2, '本机目标：重复地址去重');
      eq(tgt[0].segIndexes.join(','), '0,1', '本机目标：记下引用同一地址的段（结果回填用）');

      // 设备侧命令：各厂家语法
      eq(L.probeCommand('linux', '10.0.0.1', { count: 2, timeoutMs: 3000 }), 'ping -c 2 -W 3 10.0.0.1', '命令：Linux/通用语法');
      eq(L.probeCommand('huawei', '10.0.0.1', { count: 2, timeoutMs: 2000 }), 'ping -c 2 10.0.0.1', '命令：华为语法（-c 次数；-t 量纲两代不一故不带）');
      eq(L.probeCommand('h3c', '10.0.0.1', { count: 3, timeoutMs: 3000 }), 'ping -c 3 10.0.0.1', '命令：H3C 语法');
      eq(L.probeCommand('cisco', '10.0.0.1', { count: 2, timeoutMs: 4000 }), 'ping 10.0.0.1 repeat 2 timeout 4', '命令：思科 IOS 语法');
      eq(L.probeCommand('ruijie', '10.0.0.1', { count: 2, timeoutMs: 3000 }), 'ping -c 2 10.0.0.1', '命令：锐捷语法');
      eq(L.probeCommand('juniper', '10.0.0.1', { count: 3, timeoutMs: 3000 }), 'ping 10.0.0.1 count 3 rapid', '命令：Juniper Junos 语法（count + rapid）');
      eq(L.probeCommand('fortinet', '10.0.0.9', { count: 3, timeoutMs: 3000 }), 'execute ping 10.0.0.9', '命令：FortiGate 语法（execute ping，次数为系统默认）');
      eq(L.probeCommand('huawei', '-t', {}), '', '命令：目标地址非法时不出命令（防命令注入）');

      // 回显判定：四类厂家 + 判不出来返回 null（不改状态）
      eq(L.judgeProbeText('3 packets transmitted, 3 received, 0% packet loss\nrtt min/avg/max = 0.045/0.050/0.058 ms', '10.0.0.1'), true, '判定：Linux 通');
      eq(L.judgeProbeText('3 packets transmitted, 0 received, 100% packet loss', '10.0.0.1'), false, '判定：Linux 100% 丢包');
      eq(L.judgeProbeText('    5 packet(s) transmitted\n    5 packet(s) received\n    0.00% packet loss', '10.0.0.1'), true, '判定：华为/H3C 通');
      eq(L.judgeProbeText('    5 packet(s) transmitted\n    0 packet(s) received\n    100.00% packet loss', '10.0.0.1'), false, '判定：华为/H3C 不通');
      eq(L.judgeProbeText('Success rate is 100 percent (2/2), round-trip min/avg/max = 1/2/4 ms', '10.0.0.1'), true, '判定：思科通');
      eq(L.judgeProbeText('.....\nSuccess rate is 0 percent (0/2)', '10.0.0.1'), false, '判定：思科不通');
      eq(L.judgeProbeText('来自 10.0.0.1 的回复: 字节=32 时间<1ms TTL=255\n数据包: 已发送 = 2，已接收 = 2，丢失 = 0 (0% 丢失)', '10.0.0.1'), true, '判定：中文 Windows 通');
      eq(L.judgeProbeText('请求超时。\n数据包: 已发送 = 2，已接收 = 0，丢失 = 2 (100% 丢失)', '10.0.0.1'), false, '判定：中文 Windows 超时');
      eq(L.judgeProbeText('Reply from 10.0.0.9: Destination host unreachable.', '10.0.0.1'), false, '判定：中途不可达算不通（Windows 会把它算成 Received=1 的陷阱）');
      eq(L.judgeProbeText('Error: Unrecognized command found at \'^\' position.', '10.0.0.1'), null, '判定：命令不认/输出无关 → 无法判定');
      eq(L.judgeProbeText('', '10.0.0.1'), null, '判定：空回显 → 无法判定');
      eq(L.parseProbeLatency('rtt min/avg/max/mdev = 0.045/0.050/0.058/0.005 ms'), 0.05, '时延：Linux rtt 取平均');
      eq(L.parseProbeLatency('Success rate is 100 percent'), null, '时延：取不到返回 null');

      // 结论与状态机
      const ev1 = L.evaluateSegments([{ index: 0, ok: true, latencyMs: 3 }, { index: 1, ok: true, latencyMs: 5 }]);
      ok(ev1.state === 'up' && ev1.latencyMs === 8, '结论：全段通 → up，时延为各段之和（' + ev1.latencyMs + 'ms）');
      const ev2 = L.evaluateSegments([{ index: 0, ok: true, latencyMs: 3 }, { index: 1, ok: false }, { index: 2, ok: false }]);
      ok(ev2.state === 'down' && ev2.brokenAt === 1 && ev2.down === 2, '结论：有明确失败 → down，断点=第一段失败处');
      const ev3 = L.evaluateSegments([{ index: 0, ok: null }, { index: 1, ok: null }]);
      ok(ev3.state === 'unknown' && ev3.unknown === 2, '结论：全无法判定 → unknown');
      const ev4 = L.evaluateSegments([{ index: 0, ok: null }, { index: 1, ok: false }]);
      ok(ev4.state === 'down', '结论：混合时以明确失败为准（不可判定段不掩盖真故障）');
      const ev5 = L.evaluateSegments([{ index: 0, ok: true }, { index: 1, ok: null }, { index: 2, ok: null }]);
      ok(ev5.state === 'unknown' && ev5.up === 1 && ev5.unknown === 2, '结论：部分通+部分不可判定 → unknown（不得假绿灯判 up）');

      // 基线：首个能判定的结论直接作为初始状态且不报警（防「本机天生不通」刷屏）
      const b1 = L.applyProbe(null, [{ index: 0, ok: false }], { failThreshold: 2, okThreshold: 1, ts: 1000 });
      ok(b1.state === 'down' && b1.baseline === true && b1.changed === false && b1.event === null, '基线：首轮结论直接作为初始状态、不产生事件');
      const b2 = L.applyProbe(b1, [{ index: 0, ok: false }], { failThreshold: 2, okThreshold: 1, ts: 2000 });
      ok(b2.state === 'down' && b2.changed === false && b2.event === null, '基线：持续不通不再重复告警');
      const b3 = L.applyProbe(b2, [{ index: 0, ok: true }], { failThreshold: 2, okThreshold: 1, ts: 3000 });
      ok(b3.state === 'up' && b3.changed === true && b3.event === 'link-up', '基线：相对基线翻转为通 → link-up 事件');
      const b4 = L.applyProbe(b3, [{ index: 0, ok: false }], { failThreshold: 2, okThreshold: 1, ts: 4000 });
      ok(b4.state === 'up' && b4.changed === false, '去抖：单次失败不改状态（默认连续 2 次才判中断）');
      const b5 = L.applyProbe(b4, [{ index: 0, ok: false }], { failThreshold: 2, okThreshold: 1, ts: 5000 });
      ok(b5.state === 'down' && b5.event === 'link-down', '去抖：连续 2 次失败判中断并产生 link-down 事件');
      const b6 = L.applyProbe(b5, [{ index: 0, ok: null }], { failThreshold: 2, okThreshold: 1, ts: 6000 });
      ok(b6.state === 'down' && b6.failStreak === b5.failStreak, '去抖：无法判定既不计成功也不计失败（streak 不变）');
      const b7 = L.applyProbe(null, [{ index: 0, ok: null }], { baselineFirst: true, ts: 7000 });
      ok(b7.baselined === false, '基线：首轮判不出来时不消费基线（留给下一次能判定时再建）');
      const b8 = L.applyProbe(null, [{ index: 0, ok: false }], { baselineFirst: false, failThreshold: 1, okThreshold: 1, ts: 8000 });
      ok(b8.state === 'down' && b8.event === 'link-down' && b8.baseline === false, '基线：关掉「首轮只建基线」时首轮即告警');
      eq(L.stateLabel('down'), '中断', '展示：状态中文名');

      ok(!!globalThis.TopoLinkPath && globalThis.TopoLinkPath.LIMITS.segments === 12, '双形态导出：挂载 globalThis.TopoLinkPath（渲染层可用）');
    }

    /* ================= 端到端链路连通性监测：调度器（js/link-monitor.js） ================= */
    {
      const { LinkMonitor, mapLimit, probeLocal } = /** @type {any} */ (require('../../js/link-monitor.js'));
      const mkTask = (over) => Object.assign({
        id: 'k1', name: '测试链路', kind: 'link', enabled: true, intervalSec: 60, timeoutMs: 1000,
        failThreshold: 1, okThreshold: 1, baselineFirst: true,
        segments: [{ index: 0, target: '10.0.0.1', from: { deviceId: 'a', name: 'A', host: '10.0.0.9' } }]
      }, over || {});

      // 载入校验
      const m0 = new LinkMonitor({ probes: { local: async () => ({ ok: true, latencyMs: 1 }) } });
      ok(m0.start({ id: 'bad', segments: [] }).ok === false, '启动：没有可探测段的任务拒绝');
      const badDev = m0.start(mkTask({ id: 'd0', mode: 'device', segments: [{ index: 0, target: '10.0.0.1', from: { deviceId: 'a' } }] }));
      ok(badDev.ok === false && /管理地址/.test(badDev.error), '启动：设备模式缺段起点管理地址直接拒绝（不让每轮白跑）');
      m0.stopAll();

      // mapLimit：保序 + 单项异常不影响其余
      const mapped = await mapLimit([1, 2, 3, 4, 5], 2, async (n) => { if (n === 3) throw new Error('boom'); return n * 2; });
      ok(mapped[0] === 2 && mapped[4] === 10 && mapped[2] && mapped[2].ok === null, 'mapLimit：保序返回，异常项兜成 ok=null（不中断整轮、不改状态）');

      // 状态机与事件：基线 → 中断（真实调度路径，注入探测）
      // 探测序列：OK OK 失败 失败 —— 基线取首轮，默认连续 2 次失败才判中断
      let n = 0;
      const mon = new LinkMonitor({ probes: { local: async () => ({ ok: (n++ < 2), latencyMs: 7 }) } });
      const states = [];
      let results = 0;
      mon.on('state', (i) => { if (i.reason) return; states.push(i.state + (i.event ? ':' + i.event : '')); });
      mon.on('result', () => { results++; });
      const st = mon.start(mkTask({ id: 'k1', failThreshold: 2 }));
      ok(st.ok === true && st.key === 'k1', '启动：任务建立并返回 key');
      await mon.probeNow('k1');
      eq(mon.status().items[0].state, 'up', '探测：首轮建立基线（通）');
      await mon.probeNow('k1');
      await mon.probeNow('k1');
      eq(mon.status().items[0].state, 'up', '去抖：单次失败不改状态（未达连续 2 次阈值）');
      await mon.probeNow('k1');
      eq(mon.status().items[0].state, 'down', '探测：连续失败达阈值判中断');
      ok(states.indexOf('down:link-down') >= 0, '事件：状态翻转发出 link-down（' + states.join(' | ') + '）');
      eq(results, 4, '事件：每轮探测都发 result（面板可看过程）');
      eq(mon.status().items[0].latencyMs, null, '结果：中断轮次没有时延');
      const hist = mon.history('k1').items;
      ok(hist.length === 4 && hist[0].state === 'up' && hist[3].state === 'down', '历史：逐轮记录（' + hist.map(h => h.state).join(',') + '）');
      ok(mon.stop('k1').ok === true && mon.status().count === 0, '停止：任务移除');
      ok(mon.history('k1').ok === false, '停止后：历史不可查（任务已不存在）');
      ok(mon.probeNow('k1').then !== undefined, '停止后：探测调用返回 Promise 结果而非抛异常');

      // 本机模式：同地址去重（只发一次包），结果回填到所有引用它的段
      const probedHosts = [];
      const m2 = new LinkMonitor({ probes: { local: async (h) => { probedHosts.push(h); return { ok: true, latencyMs: 2 }; } } });
      m2.start(mkTask({
        id: 'k2', segments: [
          { index: 0, target: '10.9.9.9', from: { deviceId: 'a', name: 'A', host: '10.0.0.9' } },
          { index: 1, target: '10.9.9.9', from: { deviceId: 'b', name: 'B', host: '10.0.0.8' } }
        ]
      }));
      await m2.probeNow('k2');
      eq(probedHosts.length, 1, '本机模式：同一目标地址一轮只探测一次（去重）');
      eq(m2.status().items[0].segments.length, 2, '本机模式：段结果按原段数回填');
      eq(m2.status().items[0].latencyMs, 4, '本机模式：两段时延各自累计（' + m2.status().items[0].latencyMs + 'ms）');
      m2.stopAll();

      // 设备模式：串行下发厂家命令，逐段独立判定
      const cmds = [];
      const m3 = new LinkMonitor({
        probes: { device: async (seg, task, o) => { cmds.push(o.command); return { ok: seg.index === 0, latencyMs: 3 }; } }
      });
      m3.start(mkTask({
        id: 'k3', mode: 'device', vendor: 'huawei', baselineFirst: false, failThreshold: 1,
        segments: [
          { index: 0, target: '10.0.0.1', from: { deviceId: 'a', name: 'A', host: '10.0.0.9' } },
          { index: 1, target: '10.0.0.2', from: { deviceId: 'b', name: 'B', host: '10.0.0.8' } }
        ]
      }));
      await m3.probeNow('k3');
      eq(cmds.length, 2, '设备模式：逐段执行一次探测');
      eq(cmds[0], 'ping -c 2 10.0.0.1', '设备模式：按厂家生成命令（' + cmds[0] + '）');
      const dev3 = m3.status().items[0];
      ok(dev3.state === 'down' && dev3.brokenAt === 1, '设备模式：第二段不通 → 断点定位到第 2 段');
      m3.stopAll();

      // 探测实现异常：不误判（保持 unknown 并记错误）
      const m4 = new LinkMonitor({ probes: { local: async () => { throw new Error('boom'); } } });
      m4.start(mkTask({ id: 'k4' }));
      await m4.probeNow('k4');
      eq(m4.status().items[0].state, 'unknown', '异常探测：保持 unknown，不误判断链');
      ok(/boom/.test(m4.status().items[0].lastError), '异常探测：错误如实记进任务状态（' + m4.status().items[0].lastError + '）');
      m4.stopAll();

      // 本机真实探测实现（回环地址必通）与地址白名单
      const rLoop = await probeLocal('127.0.0.1', { protocol: 'icmp', timeoutMs: 2000 });
      ok(rLoop.ok === true, '本机探测：回环地址判定为通（' + JSON.stringify({ ok: rLoop.ok, ms: rLoop.latencyMs }) + '）');
      const rBad = await probeLocal('-t', { protocol: 'icmp' });
      ok(rBad.ok === null && /非法/.test(rBad.error), '本机探测：非法地址直接拒绝（不拼进 ping 参数）');
      eq(require('../../js/link-path.js').LIMITS.segments, 12, '上限：单条路径段数上限 12');
    }

};

if (require.main === module) {
  module.exports()
    .then(() => process.exit(H.finish() ? 1 : 0))
    .catch((err) => { console.error(err); process.exit(1); });
}
