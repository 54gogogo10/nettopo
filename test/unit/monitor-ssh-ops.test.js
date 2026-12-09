// @ts-check
/* NetTopo 分域测试：SFTP、指标采集与终端选项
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

    console.log('== 回归：设备自定义字段与机柜 U 位视图（新功能） ==');
    {
      const def = U.loadDeviceFields();
      ok(def.length === 6 && def.map(x => x.key).join(',') === 'owner,dept,asset,warranty,rack,uPos', '默认 6 个字段（责任人/部门/资产编号/维保/机柜/U 位）');
      const clean = U.cleanDeviceFields([{ key: 'owner', label: '责任人' }, { key: '__proto__', label: 'x' },
        { key: 'bad key', label: 'y' }, { key: 'owner', label: 'dup' }, { key: 'warranty', label: '维保', type: 'date' }]);
      ok(clean.length === 2 && clean[1].type === 'date', '字段定义清洗：危险键/非法键/重复键剔除 + type 白名单');
      ok(U.cleanDeviceFields('x').length === 0 && U.cleanDeviceFields(Array.from({ length: 40 }, (_, i) => ({ key: 'k' + i }))).length === 24, '非数组拒绝、数量上限 24');
      const cf = U.cleanNodeFields({ owner: ' 张三 ', asset: 12345, 'bad key': 'x', constructor: 'y', empty: '  ', long: 'a'.repeat(300) });
      ok(cf.owner === '张三' && cf.asset === '12345' && cf.long.length === 200, '字段值：转字符串/去空白/截断 200');
      ok(!('bad key' in cf) && !Object.prototype.hasOwnProperty.call(cf, 'constructor') && !('empty' in cf), '字段值：非法键/原型键/空值不落盘');
      ok(U.getNodeField({ fields: { owner: '李四' } }, 'owner') === '李四' && U.getNodeField({}, 'owner') === '', 'getNodeField 取值与缺省');
      ok(U.sanitizeGraph([{ id: 'n1', name: 'A', fields: { owner: '张三', 'bad key': 'x' } }], [], []).nodes[0].fields.owner === '张三',
        '工程清洗保留自定义字段（且走同一白名单）');

      ok(U.parseUPos('12', 42).u === 12 && U.parseUPos('12', 42).span === 1, "U 位：'12' → 单 U");
      ok(U.parseUPos('12-14', 42).span === 3 && U.parseUPos('U12~14', 42).u === 12 && U.parseUPos('12至14', 42).span === 3, "U 位：'12-14' / 'U12~14' / 中文分隔");
      ok(U.parseUPos('0', 42) === null && U.parseUPos('', 42) === null && U.parseUPos('abc', 42) === null && U.parseUPos('45', 42) === null, 'U 位：非法与越界返回 null');
      ok(U.parseUPos('41-45', 42).span === 2, 'U 位：跨出上界的跨度钳制到柜内');

      const nodes = [
        { id: 'a', name: '核心SW1', type: 'switch', fields: { rack: 'A01', uPos: '42' } },
        { id: 'b', name: '汇聚SW2', type: 'switch', fields: { rack: 'A01', uPos: '40-41' } },
        { id: 'c', name: '防火墙FW1', type: 'router', fields: { rack: 'A01', uPos: '39' } },
        { id: 'd', name: '接入SW3', type: 'switch', fields: { rack: 'B02', uPos: '10' } },
        { id: 'e', name: '未上架SW9', type: 'switch', fields: { owner: '王五' } }
      ];
      const rv = U.buildRackView(nodes, { uHeight: 42 });
      ok(rv.racks.length === 2 && rv.uHeight === 42, '机柜视图：按机柜字段分组（2 个）');
      const a01 = rv.racks.find(r => r.name === 'A01');
      ok(a01.devices === 3 && a01.used === 4 && a01.free === 38, 'A01：3 台设备占 4U（42 + 40-41 + 39）');
      ok(a01.slots[0].u === 39 && a01.slots[2].u === 42, '槽位按 U 位升序');
      ok(rv.unplaced.length === 1 && rv.unplaced[0].name === '未上架SW9', '缺机柜/U 位的设备进 unplaced');
      ok(rv.conflicts === 0, '无重叠时 conflicts=0');
      const ov2 = U.buildRackView([{ id: 'x', name: 'X', type: 'switch', fields: { rack: 'C', uPos: '10-12' } },
        { id: 'y', name: 'Y', type: 'switch', fields: { rack: 'C', uPos: '12-13' } }]);
      ok(ov2.conflicts === 1 && ov2.racks[0].slots[1].conflicts.join() === 'X', 'U 位重叠被检出并指出与谁重叠');
      ok(U.buildRackView(nodes, { uHeight: 24 }).unplaced.length === 4, '机柜高度可调（24U 时越界设备转入未上架）');

      const svg = U.buildRackSvg(a01, { title: '机房 A' });
      ok(/^<svg /.test(svg) && /<\/svg>$/.test(svg), '机柜立面 SVG：产出完整字符串');
      ok(svg.includes('机房 A · A01') && svg.includes('核心SW1') && svg.includes('已用 4U'), 'SVG 含标题/设备名/容量摘要');
      ok(!/undefined|NaN/.test(svg), 'SVG 无 undefined/NaN');
      ok(/位置重叠/.test(U.buildRackSvg(ov2.racks[0], {})), '冲突在 SVG 中标注');
    }

    // 接口流量周期报表（监控中心「接口流量」页「流量报表…」）
    console.log('== 接口流量周期报表（TopN 聚合） ==');
    {
      const trHist = [
        { ts: 1000, ifs: [{ i: 1, n: 'GE0/0/1', oper: 'up', in: null, out: null, speed: 1e9 }, { i: 2, n: 'GE0/0/2', oper: 'down', in: null, out: null, speed: 1e9 }] },
        { ts: 2000, ifs: [{ i: 1, n: 'GE0/0/1', oper: 'up', in: 5e8, out: 3e8, speed: 1e9 }, { i: 2, n: 'GE0/0/2', oper: 'down', in: 0, out: 0, speed: 1e9 }] },
        { ts: 3000, ifs: [{ i: 1, n: 'GE0/0/1', oper: 'up', in: 9e8, out: 2e8, speed: 1e9 }, { i: 2, n: 'GE0/0/2', oper: 'up', in: 0, out: 0, speed: 1e9 }] }
      ];
      const tr = U.ifTrafficReport(trHist, { topN: 10 });
      ok(tr.ok === true && tr.sampleCount === 3 && tr.from === 1000 && tr.to === 3000, '流量报表：窗口与采样数');
      const trIf1 = tr.ifaces.find(f => f.i === 1);
      ok(trIf1.n === 'GE0/0/1' && trIf1.samples === 3 && trIf1.upPct === 100, '流量报表：接口名与在线率');
      ok(trIf1.inAvg === 700000000 && trIf1.inMax === 9e8, '流量报表：收均值只计有效采样（null 不计入也不当 0）/收峰取最大（' + trIf1.inAvg + '）');
      ok(trIf1.utilMax === 90, '流量报表：利用率峰值 = max(收,发)÷标称带宽（90%）');
      ok(tr.ifaces[0].i === 1, '流量报表：按峰值总流量降序（GE0/0/1 置顶）');
      const tr1 = U.ifTrafficReport(trHist, { topN: 1, sinceTs: 2500 });
      ok(tr1.sampleCount === 1 && tr1.ifaces.length === 1 && tr1.ifaces[0].inAvg === 9e8, '流量报表：TopN 截断与 sinceTs 窗口过滤');
      ok(U.ifTrafficReport([], {}).sampleCount === 0 && U.ifTrafficReport(null).ifaces.length === 0, '流量报表：空历史安全');
      ok(U.ifTrafficReport(trHist, { topN: 0 }).ifaces.length === 10 || U.ifTrafficReport(trHist, { topN: 0 }).ifaces.length === 2, '流量报表：非法 TopN 回落默认 10');
    }

    // 巡检报告（一键生成：数据对象 → 自包含可打印 HTML）
    console.log('== 巡检报告 HTML 生成 ==');
    {
      const ir = U.buildInspectionReport({
        genAt: 1759500000000, appVersion: 'vTEST', project: '演示工程', sheets: 2, topo: { nodes: 12, links: 15 },
        monitor: { total: 3, online: 2, offline: 1, alerting: 1, linksDown: 1, unacked: 2, jobs: [{ name: '核心SW', host: '10.0.0.1', state: 'monitoring', probeOk: true, alert: false, cpu: 23, mem: 56, temp: 46.5, backupAt: 1759400000000 }, { name: '出口AR', host: '10.0.0.2', state: 'monitoring', probeOk: false, alert: true }] },
        sla: { summaryText: '99.98%', devices: 3, sampled: 2, rows: [{ name: '核心SW', host: '10.0.0.1', uptimePct: 99.99, outages: 1, downtimeMs: 300000 }] },
        backups: { items: [{ device: '核心SW', host: '10.0.0.1', count: 12, lastAt: 1759400000000 }] },
        racks: { racks: [{ name: 'A01', uHeight: 42, used: 8, free: 34, devices: 6, occupancy: 19 }], unplaced: ['防火墙'], conflicts: 0 },
        events: [{ ts: 1759500000000, name: '出口AR', type: 'offline', level: 'critical', detail: '在线探测失败：超时' }]
      });
      ok(/^<!DOCTYPE html>/.test(ir.html) && ir.html.includes('</html>'), '巡检报告：产出完整自包含 HTML');
      ok(ir.html.includes('网络巡检报告') && ir.html.includes('演示工程') && ir.html.includes('vTEST'), '巡检报告：标题/工程/版本元信息');
      ok(ir.html.includes('46.5℃') && ir.html.includes('99.98%') && ir.html.includes('A01') && ir.html.includes('防火墙'), '巡检报告：监控/SLA/机柜/未上架数据呈现');
      ok(ir.html.includes('在线探测失败：超时'), '巡检报告：事件详情（转义后原样呈现）');
      ok(ir.html.indexOf('<script') < 0, '巡检报告：无脚本（自包含纯静态，可打印）');
      ok(ir.css.indexOf('.ir-') >= 0 && ir.body.includes('ir-wrap'), '巡检报告：样式 .ir- 前缀 + body 片段（弹窗预览复用）');
      // 预览把 css 注入主文档：选择器必须全量作用域化，裸 body/table/th/td 会覆盖主界面样式（此前暗色模式下报告黑字落暗底不可读）
      ok(!/^(body|table|th|td)\b[\s,{]/m.test(ir.css), '巡检报告：CSS 无裸 body/table/th/td 选择器（预览注入不污染主文档）');
      ok(/^\.ir-doc\{/m.test(ir.css) && ir.html.includes('<body class="ir-doc">'), '巡检报告：独立 HTML 挂 .ir-doc 文档类（纸面样式自持）');
      // 暗色预览：cssDark 全部 html[data-theme=dark] 前缀限定，只进预览不进独立 HTML（交付口径固定浅色）
      ok(typeof ir.cssDark === 'string' && ir.cssDark.length > 0, '巡检报告：提供暗色预览覆盖 cssDark');
      ok(!/^(body|table|th|td)\b[\s,{]/m.test(ir.cssDark) && !/^html\[data-theme/m.test(ir.html) && ir.html.indexOf('cssDark') < 0 && ir.html.indexOf('data-theme="dark"') < 0, '巡检报告：cssDark 全前缀作用域且独立 HTML 保持浅色');
      ok(/^html\[data-theme="dark"\] \.ir-doc\{/m.test(ir.cssDark) && ir.cssDark.indexOf('var(--panel2)') > 0, '巡检报告：cssDark 纸面/文字随主题变量');
      const irEmpty = U.buildInspectionReport({ genAt: 1 });
      ok(irEmpty.html.includes('（无数据）') || irEmpty.html.includes('需桌面版'), '巡检报告：空数据按降级文案呈现');
      ok(!/undefined|NaN>/.test(irEmpty.html), '巡检报告：空数据无 undefined/NaN 泄漏');
    }

    // 指纹记忆：键口径 + 撤销信任时的连带清理（避免「撤销后仍连不上」）
    console.log('== 回归：指纹记忆键与撤销连带清理（真机排障发现） ==');
    {
      ok(U.fpKeyOf('10.0.0.1', 22) === 'topoShellFp:10.0.0.1' && U.fpKeyOf('10.0.0.1') === 'topoShellFp:10.0.0.1',
        '指纹键：默认 22 端口不带后缀');
      ok(U.fpKeyOf('10.0.0.1', 2201) === 'topoShellFp:10.0.0.1:2201', '指纹键：非默认端口带端口后缀（同 IP 不同端口互不覆盖）');
      const mkLs = (init) => {
        const m = new Map(Object.entries(init));
        return {
          get length() { return m.size; },
          key: (i) => [...m.keys()][i] || null,
          removeItem: (k) => { m.delete(k); },
          dump: () => [...m.keys()].sort().join(',')
        };
      };
      const ls = mkLs({
        'topoShellFp:10.0.0.1': 'SHA256:aaa',
        'topoShellFp:10.0.0.1:2201': 'SHA256:bbb',
        'topoShellFp:10.0.0.10': 'SHA256:ccc',
        'topoShellFp:10.0.0.1x': 'SHA256:ddd',
        other: 'x'
      });
      const removed = U.purgeFingerprintKeys('10.0.0.1', ls);
      ok(removed.length === 2 && removed.indexOf('topoShellFp:10.0.0.1') >= 0 && removed.indexOf('topoShellFp:10.0.0.1:2201') >= 0,
        '撤销清理：清掉该主机的两条记忆（含端口变体）');
      ok(ls.dump() === 'other,topoShellFp:10.0.0.10,topoShellFp:10.0.0.1x', '撤销清理：不误伤其它主机与前缀相近的键（10.0.0.10 / 10.0.0.1x）');
      ok(U.purgeFingerprintKeys('', ls).length === 0 && U.purgeFingerprintKeys('10.0.0.1', null).length === 0, '撤销清理：空主机/无存储时安全返回');
    }

    // SFTP：远程文件浏览/上传/下载（注入 mock SSH client，验证 ShellManager 侧逻辑与路径白名单）
    console.log('== 回归：SFTP 远程文件管理（新功能） ==');
    {
      const os = /** @type {any} */ (require('os'));
      const { ShellManager, sftpRemoteJoin, fmtSftpSize, cleanSftpRemotePath } = /** @type {any} */ (require('../../js/shell.js'));
      const tmpD = fs.mkdtempSync(path.join(os.tmpdir(), 'nettopo-sftp-'));
      const rmD = () => { try { fs.rmSync(tmpD, { recursive: true, force: true }); } catch (e) { /* ignore */ } };
      // mock SFTP 通道：内存目录树 + fastGet/fastPut 落盘实现（open/协议层由 ssh2 自测覆盖）
      const tree = new Map();
      tree.set('/', { dir: true });
      tree.set('/etc', { dir: true });
      tree.set('/var', { dir: true });
      tree.set('/etc/hosts', { dir: false, size: 42, mtime: 1700000000 });
      const mkAttrs = (e) => ({ isDirectory: () => e.dir, isSymbolicLink: () => false, isFile: () => !e.dir, size: e.size || 0, mtime: e.mtime || 1600000000 });
      const mkSftp = () => ({
        realpath: (p, cb) => cb(null, p === '.' ? '/' : p),
        readdir: (p, cb) => {
          const e = tree.get(p);
          if (!e || !e.dir) { cb(new Error('No such file')); return; }
          const prefix = p === '/' ? '/' : p + '/';
          const names = [...tree.keys()].filter(k => k !== '/' && k.startsWith(prefix))
            .map(k => k.slice(prefix.length)).filter(n => n && n.indexOf('/') < 0);
          cb(null, names.map(n => ({ filename: n, attrs: mkAttrs(tree.get(prefix + n)) })));
        },
        mkdir: (p, cb) => { if (tree.has(p)) { cb(new Error('Failure')); return; } tree.set(p, { dir: true }); cb(null); },
        rmdir: (p, cb) => { const e = tree.get(p); if (!e || !e.dir) { cb(new Error('No such file')); return; } tree.delete(p); cb(null); },
        unlink: (p, cb) => { const e = tree.get(p); if (!e || e.dir) { cb(new Error('No such file')); return; } tree.delete(p); cb(null); },
        rename: (a, b, cb) => { if (!tree.has(a) || a === b) { cb(new Error('Bad path')); return; } tree.set(b, tree.get(a)); tree.delete(a); cb(null); },
        stat: (p, cb) => { const e = tree.get(p); if (!e) { cb(new Error('No such file')); return; } cb(null, mkAttrs(e)); },
        fastGet: (remote, local, opts, cb) => {
          const e = tree.get(remote);
          if (!e || e.dir) { cb(new Error('No such file')); return; }
          fs.writeFileSync(local, Buffer.alloc(e.size || 8, 7));
          if (opts && opts.step) opts.step(e.size || 8, e.size || 8, e.size || 8);
          cb(null);
        },
        fastPut: (local, remote, opts, cb) => {
          const st = fs.statSync(local);
          tree.set(remote, { dir: false, size: st.size, mtime: 1700000000 });
          if (opts && opts.step) opts.step(st.size, st.size, st.size);
          cb(null);
        },
        end() {}
      });
      const mgr = new ShellManager();
      mgr.sessions.set('s1', { write() {}, resize() {}, _client: { sftp: (cb) => cb(null, mkSftp()) } });
      mgr.sessions.set('s2', { write() {}, resize() {} }); // 无 _client：Telnet 等非 SSH 会话形态

      await (async () => {
        const l1 = await mgr.sftpList('s1', '.');
        ok(l1.ok && l1.path === '/', 'SFTP 列目录：空路径解析为根（realpath）');
        ok(l1.items.length === 2 && l1.items.every(i => i.dir) && l1.items[0].name === 'etc', 'SFTP 列目录：根下仅目录项且按名称排序');
        const l2 = await mgr.sftpList('s1', '/etc');
        ok(l2.ok && l2.items.length === 1 && l2.items[0].name === 'hosts' && !l2.items[0].dir, 'SFTP 列目录：文件项解析');
        ok(l2.items[0].size === 42 && l2.items[0].mtime === 1700000000000, 'SFTP 列目录：大小与 mtime（秒→毫秒）');
        const lErr = await mgr.sftpList('sX', '/');
        ok(!lErr.ok && lErr.error.indexOf('会话不存在') >= 0, 'SFTP 列目录：无效会话拒绝');
        const lNoSftp = await mgr.sftpList('s2', '/');
        ok(!lNoSftp.ok && lNoSftp.error.indexOf('不支持 SFTP') >= 0, 'SFTP：非 SSH 会话明确报不支持');
        const lBad = await mgr.sftpList('s1', 'a\0b');
        ok(!lBad.ok && lBad.error.indexOf('路径无效') >= 0, 'SFTP：含 NUL 的远程路径拒绝');
        ok(!cleanSftpRemotePath('x'.repeat(5000), false) && cleanSftpRemotePath('', true) === '.', 'SFTP：路径超长拒绝 / 空串允许回落当前目录');
        const mk = await mgr.sftpMkdir('s1', '/etc/newdir');
        ok(mk.ok && tree.get('/etc/newdir').dir === true, 'SFTP 新建目录成功');
        const mkDup = await mgr.sftpMkdir('s1', '/etc/newdir');
        ok(!mkDup.ok, 'SFTP 新建目录：已存在时报错');
        const rm = await mgr.sftpRemove('s1', '/etc/newdir', true);
        ok(rm.ok && !tree.has('/etc/newdir'), 'SFTP 删除空目录成功');
        const mv = await mgr.sftpRename('s1', '/etc/hosts', '/etc/hosts.bak');
        ok(mv.ok && tree.has('/etc/hosts.bak') && !tree.has('/etc/hosts'), 'SFTP 重命名成功');
        const mvSame = await mgr.sftpRename('s1', '/etc/hosts.bak', '/etc/hosts.bak');
        ok(!mvSame.ok && mvSame.error.indexOf('相同') >= 0, 'SFTP 重命名：同路径拒绝');
        const prog = [];
        const dl = await mgr.sftpDownload('s1', '/etc/hosts.bak', path.join(tmpD, 'hosts.dl'), (i) => prog.push(i));
        ok(dl.ok && fs.existsSync(path.join(tmpD, 'hosts.dl')) && fs.statSync(path.join(tmpD, 'hosts.dl')).size === 42, 'SFTP 下载：本地文件落盘且大小一致');
        ok(prog.length >= 1 && prog[0].op === 'download' && prog[0].total === 42, 'SFTP 下载：进度回调携带总量');
        const dlBad = await mgr.sftpDownload('s1', '/etc/missing', path.join(tmpD, 'missing.dl'));
        ok(!dlBad.ok && !fs.existsSync(path.join(tmpD, 'missing.dl')), 'SFTP 下载：失败不残留半成品文件');
        const upSrc = path.join(tmpD, 'up.bin');
        fs.writeFileSync(upSrc, Buffer.alloc(1024, 3));
        const up = await mgr.sftpUpload('s1', upSrc, '/var/up.bin', (i) => prog.push(i));
        ok(up.ok && tree.has('/var/up.bin') && tree.get('/var/up.bin').size === 1024, 'SFTP 上传：远端文件登记且大小一致');
        const upNo = await mgr.sftpUpload('s1', path.join(tmpD, 'nope.bin'), '/var/nope.bin');
        ok(!upNo.ok && upNo.error.indexOf('不可读') >= 0, 'SFTP 上传：本地文件不可读时明确报错');
        ok(sftpRemoteJoin('.', 'a') === 'a' && sftpRemoteJoin('/var/log', 'a') === '/var/log/a' && sftpRemoteJoin('/var/', 'a') === '/var/a', 'SFTP 路径拼接：POSIX 口径');
        ok(!sftpRemoteJoin('/var', '..') && !sftpRemoteJoin('/var', 'a/b') && !sftpRemoteJoin('/var', ''), 'SFTP 路径拼接：拒绝 ..、子路径与空名');
        ok(fmtSftpSize(512) === '512 B' && /^2\.0 KB$/.test(fmtSftpSize(2048)), 'SFTP 大小人性化格式');
        mgr.sessions.clear(); // mock 会话无 _close，不走 closeAll
        rmD();
      })();
    }

    // 服务器指标采集（SSH df/free/loadavg 解析 + 阈值判定 + _validate）与 HTTP 探测/证书到期
    console.log('== 回归：服务器指标采集与 HTTP 探测（新功能） ==');
    {
      const { EventEmitter } = /** @type {any} */ (require('events'));
      const http = /** @type {any} */ (require('http'));
      const { MonitorManager, parseLinuxDf, parseLinuxFree, parseLinuxLoadavg, metricLevels, httpCheck, certDaysLeft } = /** @type {any} */ (require('../../js/monitor.js'));

      const dfOut = [
        'Filesystem     1024-blocks      Used Available Capacity Mounted on',
        'udev               4022844         0   4022844    0% /dev',
        'tmpfs               810740      1180    809560    1% /run',
        '/dev/sda1         61316032  41234512  16909872   71% /',
        'tmpfs               4053704       0   4053704    0% /dev/shm',
        '/dev/sdb1        103080888  97926844         0  100% /data',
        'none                102400         0    102400    0% /run/user'
      ].join('\n');
      const df = parseLinuxDf(dfOut);
      ok(df.length === 2 && df[0].mount === '/' && df[0].pct === 71 && df[1].mount === '/data' && df[1].pct === 100, 'df 解析：真实设备保留、伪文件系统排除（' + JSON.stringify(df) + '）');
      const dfH = parseLinuxDf('/dev/sda1       59G   40G   17G  71% /');
      ok(dfH.length === 1 && dfH[0].pct === 71, 'df 解析：df -h 输出同构');
      ok(parseLinuxDf('Filesystem 1024-blocks Used Available Capacity Mounted\n').length === 0 && parseLinuxDf('').length === 0, 'df 解析：表头/空输入安全');
      const freeNew = parseLinuxFree([
        '               total        used        free      shared  buff/cache   available',
        'Mem:          15948       8204        1244         412        6500        7244',
        'Swap:          2047           0        2047'
      ].join('\n'));
      ok(freeNew.mem === 54.6, 'free 解析：available 列口径（' + freeNew.mem + '%）');
      ok(freeNew.swap === 0, 'free 解析：swap 未用为 0%');
      const freeOld = parseLinuxFree([
        '             total       used       free     shared    buffers     cached',
        'Mem:         2048       1800        248          0        300        900',
        '-/+ buffers/cache:        600       1448',
        'Swap:          99           99          0'
      ].join('\n'));
      ok(freeOld.mem === 29.3, 'free 解析：旧版 buffers/cached 口径（' + freeOld.mem + '%）');
      ok(freeOld.swap === 100, 'free 解析：swap 占满 100%');
      ok(parseLinuxFree('no mem here').mem === null && parseLinuxFree('').mem === null, 'free 解析：无 Mem 行安全');
      const la1 = parseLinuxLoadavg('0.52 0.58 0.59 1/234 12345');
      ok(la1.l1 === 0.52 && la1.l5 === 0.58 && la1.l15 === 0.59, 'loadavg 解析：/proc/loadavg');
      const la2 = parseLinuxLoadavg(' 14:00:01 up 5 days,  1:23,  2 users,  load average: 1.10, 0.90, 0.75');
      ok(la2.l1 === 1.10 && la2.l5 === 0.90 && la2.l15 === 0.75, 'loadavg 解析：uptime 格式');
      const lvWarn = metricLevels({ disks: [{ mount: '/', pct: 85 }], mem: 40 }, { diskWarn: 80, diskCrit: 90, memWarn: 80, memCrit: 90 });
      ok(lvWarn.disk === 'warn' && lvWarn.mem === null, '阈值判定：warn 级');
      const lvCrit = metricLevels({ disks: [{ mount: '/', pct: 85 }, { mount: '/data', pct: 95 }], mem: 95 }, { diskWarn: 80, diskCrit: 90, memWarn: 80, memCrit: 90 });
      ok(lvCrit.disk === 'crit' && lvCrit.mem === 'crit' && lvCrit.detail.indexOf('/data 95%') >= 0, '阈值判定：crit 级与明细（' + lvCrit.detail + '）');
      ok(metricLevels({ disks: [{ mount: '/', pct: 10 }], mem: 10 }, { diskWarn: 80, diskCrit: 90 }).disk === null, '阈值判定：未超阈为 null');
      ok(metricLevels(null, {}).disk === null && metricLevels({}, null).mem === null, '阈值判定：空样本安全');

      // 环境传感器（ENTITY-SENSOR-MIB / RFC 3433）：四列 walk → 温度/风扇/功率 + 阈值级别
      const { parseEnvSensors, envLevels, OID_ENV_TYPE, OID_ENV_SCALE, OID_ENV_PREC, OID_ENV_VALUE } = /** @type {any} */ (require('../../js/monitor.js'));
      const envCol = (root, rows) => ({ ok: true, varbinds: rows.map(r => ({ oid: root + '.' + r[0], value: r[1] })) });
      // idx1 温度 46.2℃（462, precision=1）/ idx2 风扇 5760rpm / idx3 功率 125W / idx4 电压（不在三类中，忽略）
      const envMixed = parseEnvSensors(
        envCol(OID_ENV_TYPE, [[1, 8], [2, 10], [3, 6], [4, 3]]),
        envCol(OID_ENV_SCALE, [[1, 9], [2, 9], [3, 9], [4, 9]]),
        envCol(OID_ENV_PREC, [[1, 1], [2, 0], [3, 0], [4, 0]]),
        envCol(OID_ENV_VALUE, [[1, 462], [2, 5760], [3, 125], [4, 12000]]));
      ok(envMixed.temps.length === 1 && envMixed.temps[0].v === 46.2, '环境解析：celsius=8 且按 precision 换算小数（462→46.2℃）');
      ok(envMixed.fans.length === 1 && envMixed.fans[0].v === 5760, '环境解析：rpm=10');
      ok(envMixed.watts.length === 1 && envMixed.watts[0].v === 125, '环境解析：watts=6');
      const envMilli = parseEnvSensors(envCol(OID_ENV_TYPE, [[7, 8]]), envCol(OID_ENV_SCALE, [[7, 8]]), envCol(OID_ENV_PREC, [[7, 0]]), envCol(OID_ENV_VALUE, [[7, 12500]]));
      ok(envMilli.temps[0].v === 12.5, '环境解析：scale=milli（10⁻³）换算（12500 milli℃ → 12.5℃）');
      ok(parseEnvSensors(null, null, null, { ok: true, varbinds: [] }).temps.length === 0, '环境解析：空表安全');
      const envLvOk = envLevels(envMixed, { tempWarn: 55, tempCrit: 65, fanMinRpm: 0 });
      ok(envLvOk.temp === null && envLvOk.fan === null && envLvOk.tempV === 46.2 && envLvOk.fanMinV === 5760, '环境阈值：未超阈为 null（取最高温/最低转速）');
      const envLvBad = envLevels(envMixed, { tempWarn: 40, tempCrit: 65, fanMinRpm: 6000 });
      ok(envLvBad.temp === 'warn' && envLvBad.fan === 'warn', '环境阈值：温度 warn（≥warn）+ 风扇低于下限 warn');
      const envLvCrit = envLevels({ temps: [{ i: 1, v: 70 }] }, { tempWarn: 55, tempCrit: 65, fanMinRpm: 0 });
      ok(envLvCrit.temp === 'crit' && envLvCrit.fan === null, '环境阈值：温度 crit（≥crit 优先）');
      ok(envLevels(null, {}).temp === null && envLevels({}, { fanMinRpm: 1000 }).fan === null, '环境阈值：空传感器安全');

      const mm = new MonitorManager(new EventEmitter(), '', '');
      const vOk = mm._validate({ key: 'd1@10.0.0.9', host: '10.0.0.9', commands: ['display version'], metrics: { enabled: true, command: 'df -P\nfree -m', intervalSec: 10, diskWarn: 70, diskCrit: 50 } });
      ok(vOk.ok && vOk.cfg.metrics.enabled && vOk.cfg.metrics.commands.length === 2, '指标配置：命令解析与启用');
      ok(vOk.cfg.metrics.intervalSec === 60, '指标配置：间隔下限钳制 60s（' + vOk.cfg.metrics.intervalSec + '）');
      ok(vOk.cfg.metrics.diskCrit === 70 && vOk.cfg.metrics.diskWarn === 70, '指标配置：crit 不低于 warn');
      const vDef = mm._validate({ key: 'd1@10.0.0.9', host: '10.0.0.9', commands: ['x'], metrics: { enabled: true } });
      ok(vDef.cfg.metrics.commands.length === 3 && vDef.cfg.metrics.commands[0] === 'LC_ALL=C df -P', '指标配置：未填命令回落 Linux 默认三项');
      // 真机实测回归：中文 locale 设备 `free -m` 表头为「内存：/交换：」，解析器只认 Mem:/Swap:，
      // 不固定 locale 时内存指标恒为空值。默认命令必须自带 LC_ALL=C（用户自定义命令不受影响）
      ok(vDef.cfg.metrics.commands.join('|').includes('LC_ALL=C free -m') && vDef.cfg.metrics.commands.join('|').includes('LC_ALL=C df -P'),
        '指标默认命令固定 C locale（设备本地化输出不再把内存/磁盘指标解析成空值）');
      const vRo = mm._validate({ key: 'd1@10.0.0.9', host: '10.0.0.9', readOnly: true, probe: { enabled: true }, metrics: { enabled: true } });
      ok(vRo.ok && vRo.cfg.metrics.enabled === false, '指标配置：仅读取模式下禁用');
      const vEnv = mm._validate({ key: 'd1@h', host: 'h', commands: ['x'], sysinfo: { perf: { enabled: false, env: { enabled: true, mode: 'custom', tempOid: '.1.3.6.1.4.1.2011.6.133.1.1.1.0', tempWarn: 200, fanMinRpm: -5 } } } });
      ok(vEnv.ok && vEnv.cfg.sysinfo.perf.env.enabled && vEnv.cfg.sysinfo.perf.env.mode === 'custom' && vEnv.cfg.sysinfo.perf.env.tempOid === '1.3.6.1.4.1.2011.6.133.1.1.1.0', '环境配置：模式归一 + OID 白名单清洗（容忍前导点）');
      ok(vEnv.cfg.sysinfo.perf.env.tempWarn === 120 && vEnv.cfg.sysinfo.perf.env.fanMinRpm === 0, '环境配置：阈值钳制（200→120、-5→0）');
      const vH = mm._validate({ key: 'd1@h', host: 'h', commands: ['x'], httpProbe: { enabled: true, url: 'https://1.2.3.4/status', intervalSec: 5, alertDays: 7, keyword: ' ok ' } });
      ok(vH.ok && vH.cfg.httpProbe.enabled && vH.cfg.httpProbe.url === 'https://1.2.3.4/status' && vH.cfg.httpProbe.intervalSec === 30 && vH.cfg.httpProbe.alertDays === 7 && vH.cfg.httpProbe.keyword === 'ok', 'HTTP 探测配置：解析与钳制');
      const vHbad = mm._validate({ key: 'd1@h', host: 'h', commands: ['x'], httpProbe: { enabled: true, url: 'ftp://x/' } });
      ok(vHbad.ok && vHbad.cfg.httpProbe.enabled === false, 'HTTP 探测配置：非 http(s) URL 拒绝启用');
      ok(certDaysLeft('Dec 31 23:59:59 2027 GMT', Date.UTC(2026, 0, 1)) > 700, '证书到期：未来日期为正天数');
      ok(certDaysLeft('Jan 1 00:00:00 2000 GMT', Date.UTC(2026, 0, 1)) < 0, '证书到期：过去日期为负（已过期）');
      ok(certDaysLeft('not-a-date') === null, '证书到期：不可解析返回 null');

      // HTTP 探测：真实本地 http 服务（状态码 + 关键字 + 延迟）
      const hsrv = http.createServer((req, res) => {
        if (req.url === '/empty') { res.writeHead(200); res.end(); return; }
        res.writeHead(200, { 'Content-Type': 'text/plain' });
        res.end('SERVICE-HEALTHY-v1');
      });
      await new Promise((res) => hsrv.listen(0, '127.0.0.1', res));
      const hport = hsrv.address().port;
      try {
        const r1 = await new Promise((resolve) => httpCheck({ url: 'http://127.0.0.1:' + hport + '/health', keyword: 'HEALTHY' }, resolve));
        ok(r1.ok === true && r1.status === 200 && r1.keywordHit === true && r1.latencyMs >= 0, 'HTTP 探测：200 + 关键字命中');
        const r2 = await new Promise((resolve) => httpCheck({ url: 'http://127.0.0.1:' + hport + '/health', keyword: 'NOT-FOUND' }, resolve));
        ok(r2.ok === false && r2.error && r2.error.indexOf('关键字') >= 0, 'HTTP 探测：关键字未命中判失败');
        const r3 = await new Promise((resolve) => httpCheck({ url: 'http://127.0.0.1:' + hport + '/health' }, resolve));
        ok(r3.ok === true && r3.keywordHit === null, 'HTTP 探测：无关键字仅看状态码');
        const r4 = await new Promise((resolve) => httpCheck({ url: 'http://127.0.0.1:1/x' }, resolve));
        ok(r4.ok === false && r4.error && r4.error.indexOf('失败') >= 0, 'HTTP 探测：连接失败判失败');
        const r5 = await new Promise((resolve) => httpCheck({ url: 'ftp://bad/' }, resolve));
        ok(r5.ok === false && r5.error.indexOf('http') >= 0, 'HTTP 探测：非 http(s) 协议拒绝');
      } finally {
        await new Promise((res) => hsrv.close(res));
      }
    }

    // 编码选择（GBK 解码）、连接书签纯函数、告警静默/维护窗口、诊断工具箱、巡检数据导出
    console.log('== 回归：编码/书签/静默/诊断/巡检导出（新功能） ==');
    {
      const { EventEmitter } = /** @type {any} */ (require('events'));
      const http = /** @type {any} */ (require('http'));
      const os = /** @type {any} */ (require('os'));
      const { makeDecoder } = /** @type {any} */ (require('../../js/shell.js'));
      const { sanitizeBookmark, bookmarkKey, parseBookmarkList } = /** @type {any} */ (require('../../js/shell-pure.js'));
      const { Maintenance, inWindow, parseHHMM } = /** @type {any} */ (require('../../js/maintenance.js'));
      const { isValidDiagHost, parsePortList, parsePingStats, tcpProbe, scanPorts, dnsLookup, ping, trace, expandScanTargets, parseLocalArp, scanSubnet, localArpTable } = /** @type {any} */ (require('../../js/diag.js'));

      /* ---- 功能5：编码 ---- */
      let gbkOk = true;
      try { new TextDecoder('gbk'); } catch (e) { gbkOk = false; }
      const utf8Dec = makeDecoder('utf8');
      ok(utf8Dec.encoding === 'utf8' && utf8Dec.write(Buffer.from([0xe4, 0xb8])) + utf8Dec.write(Buffer.from([0xad, 0xe6, 0x96])) + utf8Dec.write(Buffer.from([0x87])) + utf8Dec.end() === '中文', '编码解码：utf8 跨包半字符缓存');
      const gbkDec = makeDecoder('gbk');
      if (gbkOk) {
        ok(gbkDec.encoding === 'gbk' && gbkDec.write(Buffer.from([0xd6])) + gbkDec.write(Buffer.from([0xd0, 0xce, 0xc4])) + gbkDec.end() === '中文', '编码解码：gbk 跨包半字符缓存');
      } else {
        ok(gbkDec.encoding === 'utf8', '编码解码：small-icu 环境 gbk 回落 utf8');
      }

      /* ---- 功能9：连接书签纯函数 ---- */
      const bmOk = sanitizeBookmark({ protocol: 'ssh', host: '10.0.0.9', port: '2222', username: 'ops', encoding: 'gbk', passwordEnc: 'enc1:abc', jump: { host: '10.0.0.1', port: '22', username: 'jmp', passwordEnc: 'enc1:j' } });
      ok(bmOk && bmOk.host === '10.0.0.9' && bmOk.port === '2222' && bmOk.encoding === 'gbk' && bmOk.passwordEnc === 'enc1:abc' && bmOk.jump.passwordEnc === 'enc1:j', '书签清洗：合法项保留');
      ok(sanitizeBookmark({ host: '  ' }) === null, '书签清洗：无宿主拒绝');
      const bmBad = sanitizeBookmark({ host: 'h\x01ost\n', protocol: 'xyz', port: 'abc', username: 'u\x02', password: 'PLAINTEXT' });
      ok(bmBad && bmBad.host === 'host' && bmBad.protocol === 'ssh' && bmBad.username === 'u' && bmBad.passwordEnc === '' && !('password' in bmBad), '书签清洗：控制字符剔除、端口回落、明文密码不落盘（' + JSON.stringify(bmBad) + '）');
      ok(bmBad.port === '22', '书签清洗：非法端口回落 22');
      ok(bookmarkKey({ protocol: 'ssh', host: ' h ', port: '22', username: 'admin' }) === bookmarkKey({ protocol: 'ssh', host: 'h', port: '22', username: 'admin' }), '书签去重键：同参同键');
      ok(bookmarkKey({ host: 'h' }) !== bookmarkKey({ host: 'h', username: 'u' }), '书签去重键：不同用户不同键');
      ok(parseBookmarkList('not-json').length === 0 && parseBookmarkList('{"a":1}').length === 0, '书签列表解析：坏存储安全');
      ok(parseBookmarkList(JSON.stringify([{ host: 'a' }, null, { host: '' }, 'x', { host: 'b', protocol: 'telnet' }])).length === 2
        && parseBookmarkList(JSON.stringify([{ host: 'b', protocol: 'telnet' }]))[0].protocol === 'telnet', '书签列表解析：坏项丢弃保形清洗');

      /* ---- 功能7：告警静默 / 维护窗口 ---- */
      ok(parseHHMM('22:00') && parseHHMM('9:5') === null && parseHHMM('24:00') === null && parseHHMM('abc') === null, '静默：HH:MM 解析白名单（9:5 需两位分钟）');
      ok(inWindow(600, '08:00', '23:00') === true && inWindow(7 * 60 + 59, '08:00', '23:00') === false, '静默：普通窗口 [from, to) 判定');
      ok(inWindow(23 * 60 + 30, '22:00', '06:00') === true && inWindow(3 * 60, '22:00', '06:00') === true && inWindow(12 * 60, '22:00', '06:00') === false, '静默：跨午夜窗口判定');
      ok(inWindow(600, '10:00', '10:00') === false, '静默：from=to 视为空窗口');
      const mt = new Maintenance();
      const until = mt.setMute('d1', 60);
      ok(until > Date.now() && mt.isMuted('d1').muted && mt.isMuted('d1').reason === 'manual', '静默：手动静默生效');
      mt.mutes.set('d2', Date.now() - 1);
      ok(mt.isMuted('d2').muted === false && mt.mutes.has('d2') === false, '静默：手动静默到期惰性清除');
      ok(mt.setWindow('d3', { enabled: true, from: '00:00', to: '23:59' }) && mt.isMuted('d3').muted && mt.isMuted('d3').reason === 'window', '静默：维护窗口生效');
      mt.setWindow('d3', { enabled: false });
      ok(mt.getWindow('d3') === null, '静默：窗口关闭即删除配置');
      ok(mt.setWindow('dX', { enabled: true, from: 'bad', to: '10:00' }) === true && mt.getWindow('dX') === null, '静默：非法时间不入配置');
      ok(mt.snapshotWindows() && typeof mt.snapshotWindows() === 'object', '静默：窗口快照可持久化');

      /* ---- 功能4：诊断工具箱 ---- */
      ok(isValidDiagHost('10.255.0.1') && isValidDiagHost('srv-01.corp.example') && !isValidDiagHost('a b') && !isValidDiagHost('x;rm') && !isValidDiagHost(''), '诊断：主机白名单校验');
      const ports = parsePortList('22, 80，443;8000-8002');
      ok(JSON.stringify(ports) === JSON.stringify([22, 80, 443, 8000, 8001, 8002]), '诊断：端口列表解析（逗号/中文逗号/分号/区间）');
      ok(parsePortList('1-99999').length > 0 && parsePortList('1-99999').every(p => p >= 1 && p <= 65535), '诊断：区间越界钳制');
      ok(parsePortList('1-99999999').length <= 256, '诊断：端口总量封顶 256');
      const winZh = '正在 Ping 10.0.0.1 具有 32 字节的数据:\n来自 10.0.0.1 的回复: 字节=32 时间=1ms TTL=64\n\n10.0.0.1 的 Ping 统计信息:\n    数据包: 已发送 = 4，已接收 = 4，丢失 = 0 (0% 丢失)，\n往返行程的估计时间(以毫秒为单位):\n    最短 = 1ms，最长 = 2ms，平均 = 1ms';
      const stZh = parsePingStats(winZh);
      ok(stZh && stZh.sent === 4 && stZh.received === 4 && stZh.lostPct === 0 && stZh.avg === 1 && stZh.max === 2, 'Ping 统计：Windows 中文格式');
      const stEn = parsePingStats('Packets: Sent = 3, Received = 2, Lost = 1 (33% loss),\nApproximate round trip times in milli-seconds:\n    Minimum = 1ms, Maximum = 5ms, Average = 2ms');
      ok(stEn && stEn.sent === 3 && stEn.received === 2 && stEn.lostPct === 33 && stEn.avg === 2 && stEn.min === 1, 'Ping 统计：Windows 英文格式');
      const stLu = parsePingStats('4 packets transmitted, 4 received, 0% packet loss, time 3005ms\nrtt min/avg/max/mdev = 0.045/0.050/0.058/0.005 ms');
      ok(stLu && stLu.sent === 4 && stLu.received === 4 && stLu.lostPct === 0 && stLu.min === 0.045 && stLu.avg === 0.05, 'Ping 统计：Linux iputils 格式');
      ok(parsePingStats('garbage') === null, 'Ping 统计：无法解析返回 null');
      // 存活必须有证据：真机高并发扫描中出现过「退出码 0 但输出为空」的条目，
      // 只看退出码会把它们当成存活（同网段两次扫描 250 vs 17 台，前者大量条目无 RTT 无 MAC）
      const { pingEvidenceAlive } = /** @type {any} */ (require('../../js/diag.js'));
      ok(pingEvidenceAlive('', null) === false && pingEvidenceAlive('', { sent: 1, received: null }) === false,
        '存活判定：输出为空/无统计时不判存活（真机误判回归）');
      ok(pingEvidenceAlive('', { sent: 1, received: 0 }) === false, '存活判定：received=0 不判存活');
      ok(pingEvidenceAlive('Reply from 10.0.0.1: bytes=32 time=4ms TTL=64', { sent: 1, received: 1 }, '10.0.0.1') === true
        && pingEvidenceAlive('64 bytes from 10.0.0.1: icmp_seq=1 ttl=64 time=0.05 ms', null, '10.0.0.1') === true,
        '存活判定：目标自身的带字节数回复行判为存活');
      // 真机实测的假象：Windows 把路由器的「目标主机不可达」也算 Received=1 且不打印 RTT
      const zhUnreach = '正在 Ping 10.0.0.9 具有 32 字节的数据:\n来自 10.0.0.1 的回复: 无法访问目标主机。\n\n10.0.0.9 的 Ping 统计信息:\n    数据包: 已发送 = 1，已接收 = 1，丢失 = 0 (0% 丢失)，';
      ok(pingEvidenceAlive(zhUnreach, { sent: 1, received: 1, lostPct: 0 }, '10.0.0.9') === false,
        '存活判定：Windows「无法访问目标主机」（Received=1 无 RTT）不判存活（真机误判回归）');
      ok(pingEvidenceAlive('Reply from 10.0.0.1: Destination host unreachable.', { sent: 1, received: 1 }, '10.0.0.9') === false,
        '存活判定：英文 Destination host unreachable 不判存活');
      ok(pingEvidenceAlive('Reply from 10.0.0.3: bytes=32 time=2ms TTL=64', { sent: 1, received: 1 }, '10.0.0.9') === false,
        '存活判定：回复行来自别的地址（网关代答）不判为目标存活');
      ok(pingEvidenceAlive('Request timed out.', { sent: 1, received: 0, lostPct: 100 }, '10.0.0.9') === false, '存活判定：请求超时/100% 丢失不判存活');
      ok(pingEvidenceAlive('Reply from 10.0.0.9: bytes=32 time=2ms TTL=64\nRequest timed out.\n\nPackets: Sent = 4, Received = 3, Lost = 1 (25% loss)', { sent: 4, received: 3, lostPct: 25 }, '10.0.0.9') === true,
        '存活判定：部分丢包但目标有回复仍判存活（抖动不误报离线）');
      const psrv = http.createServer((req, res) => { res.writeHead(200); res.end('ok'); });
      await new Promise((res) => psrv.listen(0, '127.0.0.1', res));
      const pport = psrv.address().port;
      try {
        const open = await tcpProbe('127.0.0.1', pport, 1000);
        const shut = await tcpProbe('127.0.0.1', 1, 300); // 端口 1 常规关闭
        ok(open.open === true && open.ms >= 0, 'TCP 探测：开放端口');
        ok(shut.open === false, 'TCP 探测：关闭端口');
        const scan = await scanPorts('127.0.0.1', [1, pport, pport], 500);
        ok(scan.length === 3 && scan[0].port === 1 && scan.filter(x => x.open).length >= 1, 'TCP 扫描：批量有序去重');
        const dnsR = await dnsLookup('localhost');
        ok(dnsR.addresses.length >= 1, 'DNS 解析：localhost 可解析');
        const pingR = await ping('127.0.0.1', 1);
        ok(pingR.ok === true && pingR.output.length > 0 && pingR.stats && pingR.stats.received >= 1, 'Ping 诊断：本机回环可达且统计可解析（' + (pingR.stats && pingR.stats.avg) + 'ms）');
        const pingBad = await ping('bad host;', 1);
        ok(pingBad.ok === false && pingBad.error.indexOf('无效') >= 0, 'Ping 诊断：非法主机拒绝');
        const traceR = await trace('127.0.0.1');
        ok(traceR.ok === true || (traceR.error && traceR.error.indexOf('未找到') >= 0), '路由跟踪：本机可达或环境无 traceroute 时明确报错');
      } finally {
        await new Promise((res) => psrv.close(res));
      }

      /* ---- 功能4b：网段存活扫描（CIDR/区间展开 + 本机 ARP 解析 + 回环扫描） ---- */
      eq(JSON.stringify(expandScanTargets('192.168.10.0/30')), JSON.stringify(['192.168.10.1', '192.168.10.2']), '网段展开：/30 剔除网段与广播地址');
      eq(JSON.stringify(expandScanTargets('10.0.0.4/31')), JSON.stringify(['10.0.0.4', '10.0.0.5']), '网段展开：/31 按 RFC3021 全保留');
      eq(JSON.stringify(expandScanTargets('10.1.1.10-12')), JSON.stringify(['10.1.1.10', '10.1.1.11', '10.1.1.12']), '网段展开：尾段区间');
      eq(JSON.stringify(expandScanTargets('10.1.1.5-10.1.1.7, 10.1.1.7')), JSON.stringify(['10.1.1.5', '10.1.1.6', '10.1.1.7']), '网段展开：跨 IP 区间去重');
      eq(expandScanTargets('192.168.0.0/8').length, 4096, '网段展开：超大网段封顶 4096');
      eq(expandScanTargets('abc/24').length, 0, '网段展开：非法输入安全返回空');
      eq(expandScanTargets('10.1.1.256').length, 0, '网段展开：非法 IP（>255）拒绝');
      const arpWin = '接口: 192.168.1.55 --- 0x4\nInternet 地址         物理地址              类型\n  192.168.1.1          aa-bb-cc-dd-ee-ff     动态\n  192.168.1.99          a4-bb-6d-11-22-33     动态\n  192.168.1.102        incomplete';
      const arpLu = '? (10.0.0.5) at 11:22:33:44:55:66 [ether] on eth0\n? (10.0.0.6) at <incomplete> on eth0';
      const arpHuawei = '10.0.0.7        a4bb-6d11-2233  15        D          GE0/0/1';
      const arpAll = parseLocalArp(arpWin + '\n' + arpLu + '\n' + arpHuawei);
      eq(arpAll.length, 4, '本机 ARP 解析：Windows 中文/Linux/华为格式共 4 条（incomplete 跳过）');
      ok(arpAll.some(e => e.ip === '192.168.1.1' && e.mac === 'aa:bb:cc:dd:ee:ff'), '本机 ARP：Windows 动态行');
      ok(arpAll.some(e => e.ip === '10.0.0.5' && e.mac === '11:22:33:44:55:66'), '本机 ARP：Linux arp -n 行');
      ok(arpAll.some(e => e.ip === '10.0.0.7' && e.mac === 'a4:bb:6d:11:22:33'), '本机 ARP：华为点分行');
      {
        // 仅回环存活：跨环境确定性（死主机路径依赖网络环境，不做确定性断言）
        const loop = await scanSubnet(['127.0.0.1'], { mac: false });
        ok(loop.alive.length === 1 && loop.alive[0].ip === '127.0.0.1' && loop.dead === 0, '网段扫描：回环存活计入（' + loop.alive.length + '/' + loop.dead + '）');
        ok(loop.alive[0].ms != null, '网段扫描：存活主机带延迟');
        ok(loop.error == null && Array.isArray(loop.alive), '网段扫描：结果结构完整');
        const empty = await scanSubnet([], {});
        ok(empty.error && empty.alive.length === 0, '网段扫描：空目标明确报错');
        const arpL = await localArpTable();
        ok(Array.isArray(arpL), '本机 ARP 表读取：返回数组（无 ARP 命令环境为空数组）');
      }

      /* ---- 功能8：巡检数据导出 ---- */
      const exJobs = [{ key: 'k1', name: 'srv1', deviceId: 'dev1', host: '10.0.0.1', metrics: true, httpProbe: true }];
      const exHist = {
        k1: {
          metric: { hist: [{ ts: 1700000000000, disks: [{ mount: '/', pct: 71 }, { mount: '/data', pct: 100 }], mem: 54.6, swap: 0, load: { l1: 1.1, l5: 0.9, l15: 0.8 } }] },
          http: { hist: [{ ts: 1700000000000, ok: true, status: 200, latency: 12, certDays: 30 }] }
        }
      };
      const exp = U.buildInspectionExport(exJobs, exHist);
      ok(exp.header.length === 15 && exp.rows.length === 3, '巡检导出：表头 15 列，磁盘按挂载点展开 + HTTP 行（' + exp.rows.length + ' 行）');
      const mRow = exp.rows[0];
      ok(mRow[0] === '指标' && mRow[4] === '/' && mRow[5] === '71' && mRow[6] === '54.6' && mRow[9] === '0.9', '巡检导出：指标行数值列');
      const hRow = exp.rows[2];
      ok(hRow[0] === 'HTTP' && hRow[11] === '200' && hRow[13] === '成功' && hRow[14] === '30', '巡检导出：HTTP 行状态与证书列');
      ok(U.buildInspectionExport([], {}).rows.length === 0 && U.buildInspectionExport([{ key: 'k2', host: 'h' }], {}).rows.length === 0, '巡检导出：空输入/无历史安全');
      ok(U.buildInspectionExport([{ key: 'k3', host: 'h' }], { k3: { metric: { hist: [null, { ts: 'bad' }] } } }).rows.length === 0, '巡检导出：坏采样行跳过');
    }

    // 终端搜索（本地化 addon 完整性）+ AI 日报每日调度时间计算
    console.log('== 回归：终端搜索与日报定时（新功能） ==');
    {
      const SA = /** @type {any} */ (require('../../lib/xterm-addon-search.js'));
      ok(typeof SA.SearchAddon === 'function', '终端搜索：UMD addon 可在 Node 加载');
      const addon = new SA.SearchAddon({ highlightLimit: 100 });
      ok(typeof addon.findNext === 'function' && typeof addon.findPrevious === 'function'
        && typeof addon.clearDecorations === 'function' && typeof addon.onDidChangeResults === 'function',
        '终端搜索：SearchAddon 实例含 findNext/findPrevious/clearDecorations/onDidChangeResults');
      const shHtml = fs.readFileSync(path.join(root, 'shell.html'), 'utf8');
      ok(shHtml.includes('lib/xterm-addon-search.js') && shHtml.includes('shSearchInput') && shHtml.includes('shSearchCount'),
        '终端搜索：shell.html 引入 addon 且搜索条元素齐全');

      const { nextDailyRun } = /** @type {any} */ (require('../../js/maintenance.js'));
      const now7 = new Date(2026, 0, 1, 7, 0, 0, 0).getTime();
      const today = nextDailyRun('08:30', now7);
      ok(today === new Date(2026, 0, 1, 8, 30, 0, 0).getTime(), '日报调度：当前时刻早于设定时间取今天');
      const tomorrow = nextDailyRun('06:00', now7);
      ok(tomorrow === new Date(2026, 0, 2, 6, 0, 0, 0).getTime(), '日报调度：当前时刻已过设定时间取明天');
      const exact = nextDailyRun('07:00', now7);
      ok(exact === new Date(2026, 0, 2, 7, 0, 0, 0).getTime(), '日报调度：恰好等于当前时刻取明天（避免立即重复触发）');
      ok(nextDailyRun('25:00', now7) === null && nextDailyRun('abc', now7) === null && nextDailyRun('9:5', now7) === null, '日报调度：非法时间拒绝');
      const midnight = nextDailyRun('00:00', now7);
      ok(midnight === new Date(2026, 0, 2, 0, 0, 0, 0).getTime(), '日报调度：00:00 视为明日零点（当前 7 点已过）');
    }

    // 标签恢复条目合并 + 快速命令面板（模糊评分 / 命令历史）
    console.log('== 回归：标签恢复与命令面板（新功能） ==');
    {
      const { fuzzyScore, mergeCmdHistory, upsertRestoreEntry, sanitizeBookmark } = /** @type {any} */ (require('../../js/shell-pure.js'));
      /* ---- 功能6：模糊评分 ---- */
      ok(fuzzyScore('', '任何文本') === 0, '面板评分：空查询匹配一切');
      ok(fuzzyScore('show', 'show version') === 160, '面板评分：前缀最高分');
      const sub = fuzzyScore('ver', 'show version');
      ok(sub != null && sub > 50 && sub < 160, '面板评分：连续子串次之（' + sub + '）');
      const b1 = fuzzyScore('sv', 'show version');
      ok(b1 != null && b1 < sub, '面板评分：子序列低于连续子串');
      ok(fuzzyScore('xyz', 'show version') === null, '面板评分：不匹配返回 null');
      ok(fuzzyScore('SV', 'show version') != null, '面板评分：不区分大小写');
      ok(fuzzyScore('玻', 'display 玻璃') != null, '面板评分：中文子串');
      const wl = fuzzyScore('ver', 'show-ver-info');
      ok(wl != null && wl > 100, '面板评分：分隔符后词首加分（' + wl + '）');

      /* ---- 功能6：命令历史合并 ---- */
      let hist = mergeCmdHistory([], 'display version', 5);
      ok(hist.length === 1 && hist[0].n === 1, '命令历史：新命令入列');
      hist = mergeCmdHistory(hist, 'display version', 5);
      ok(hist.length === 1 && hist[0].n === 2, '命令历史：重复命令频次 +1 不重复入列');
      hist = mergeCmdHistory(hist, 'display ip routing-table', 5);
      ok(hist[0].text === 'display version' && hist[0].n === 2, '命令历史：按频次排序');
      for (let i = 0; i < 8; i++) hist = mergeCmdHistory(hist, 'cmd-' + i, 5);
      ok(hist.length === 5 && hist.every(x => x.text !== 'display ip routing-table'), '命令历史：容量封顶淘汰低频旧项（' + hist.length + '）');
      ok(mergeCmdHistory(hist, '   \r\n', 5).length === 5, '命令历史：空白命令忽略');
      ok(mergeCmdHistory(null, 'x', 5)[0].text === 'x', '命令历史：非数组入参安全');

      /* ---- 功能5：恢复条目合并 ---- */
      let rl = upsertRestoreEntry([], { protocol: 'ssh', host: '10.0.0.9', port: '22', username: 'ops', encoding: 'gbk', name: 'srv9', passwordEnc: 'enc1:A' }, 3);
      ok(rl.length === 1 && rl[0].passwordEnc === 'enc1:A' && rl[0].encoding === 'gbk', '恢复列表：新条目登记含密文');
      rl = upsertRestoreEntry(rl, { host: '10.0.0.9', port: 22, username: 'ops', protocol: 'ssh' }, 3); // 重连未带密码
      ok(rl.length === 1 && rl[0].passwordEnc === 'enc1:A', '恢复列表：密文为空时保留原密文');
      rl = upsertRestoreEntry(rl, { host: 'h2', protocol: 'telnet', username: 'a' }, 3);
      rl = upsertRestoreEntry(rl, { host: 'h3', protocol: 'telnet', username: 'a' }, 3);
      rl = upsertRestoreEntry(rl, { host: '10.0.0.9', port: '22', username: 'ops', protocol: 'ssh' }, 3); // 再次连接：移到末尾
      ok(rl.length === 3 && rl[2].host === '10.0.0.9', '恢复列表：更新条目移到末尾（最近使用）');
      rl = upsertRestoreEntry(rl, { host: 'h4', username: 'a' }, 3);
      ok(rl.length === 3 && !rl.some(x => x.host === 'h2') && rl.some(x => x.host === '10.0.0.9') && rl.some(x => x.host === 'h4'), '恢复列表：超容量淘汰最旧（' + rl.map(x => x.host) + '）');
      ok(upsertRestoreEntry([], null, 3).length === 0 && upsertRestoreEntry([], { host: '' }, 3).length === 0, '恢复列表：无效条目拒绝');
      const rSan = sanitizeBookmark({ host: 'x', passwordEnc: 'enc1:Z' });
      ok(rSan && rSan.passwordEnc === 'enc1:Z' && !('pwdEnc' in rSan), '恢复列表：清洗后仅保留白名单字段');
      const shHtml2 = fs.readFileSync(path.join(root, 'shell.html'), 'utf8');
      ok(shHtml2.includes('shPalInput') && shHtml2.includes('shPalList') && shHtml2.includes('shSearchInput'), '面板 DOM：shell.html 元素齐全');
    }

    // SSH 跳板机端到端：jump forwardOut 通道上完成目标握手
    console.log('== 回归：SSH 跳板机端到端（新功能） ==');
    {
      const { Server } = /** @type {any} */ (require('ssh2'));
      const hostKey = fs.readFileSync(path.join(root, 'node_modules', 'ssh2', 'test', 'fixtures', 'ssh_host_rsa_key'));
      const mkAuthSsh = (passwd, onReady) => new Server({ hostKeys: [hostKey] }, (client) => {
        client.on('error', () => {});
        client.on('authentication', (ctx) => { if (ctx.method === 'password' && ctx.password === passwd) ctx.accept(); else ctx.reject(); });
        client.on('ready', () => onReady(client));
      });
      // 目标 SSH：shell 输出标志行
      const target = mkAuthSsh('tpass', (client) => {
        client.on('session', (accept) => {
          const sess = accept();
          sess.on('pty', (a) => a());
          sess.on('shell', (acc) => {
            const st = acc();
            st.write('JUMP-TARGET-OK\r\n');
            st.on('close', () => st.end());
          });
        });
      });
      // 跳板 SSH：direct-tcpip 请求转发到真实目标
      const jump = mkAuthSsh('jpass', (client) => {
        client.on('tcpip', (accept, reject, info) => {
          const chan = accept();
          const sock = net.connect(info.destPort, info.destIP, () => {});
          chan.pipe(sock).pipe(chan);
          const kill = () => { try { sock.destroy(); } catch (e) {} try { chan.end(); } catch (e) {} };
          chan.on('close', kill); sock.on('close', kill); sock.on('error', kill);
        });
      });
      const socksJ = [];
      let tPort = 0, jPort = 0;
      await new Promise((res) => target.listen(0, '127.0.0.1', (e) => { tPort = target.address().port; res(); }));
      await new Promise((res) => jump.listen(0, '127.0.0.1', (e) => { jPort = jump.address().port; res(); }));
      const mgr = new ShellManager();
      const outs = [], statuses = [];
      mgr.on('output', (id, d) => outs.push(d));
      mgr.on('status', (id, info) => { statuses.push(info); if (info.state === 'fingerprint') mgr.trustFingerprint(info.host, true); });
      const r = mgr.connect({ protocol: 'ssh', host: '127.0.0.1', port: tPort, username: 'ops', password: 'tpass', jump: { host: '127.0.0.1', port: jPort, username: 'ju', password: 'jpass' } });
      ok(r.ok === true, '经跳板发起连接成功');
      await waitFor(() => outs.join('').includes('JUMP-TARGET-OK'), 10000);
      ok(outs.join('').includes('JUMP-TARGET-OK'), '经跳板 forwardOut 通道建立目标会话并收到输出');
      ok(statuses.some(s => s.state === 'fingerprint' && s.host === '127.0.0.1'), '跳板/目标指纹确认按主机独立排队（同一主机多轮）');
      mgr.close(r.id);
      await new Promise((res) => target.close(res));
      await new Promise((res) => jump.close(res));
    }

    // 监控任务跳板参数透传 + 指纹按事件主机放行
    console.log('== 回归：监控跳板透传与指纹主机（新功能） ==');
    {
      const os = /** @type {any} */ (require('os'));
      const { EventEmitter } = /** @type {any} */ (require('events'));
      const tmpJ = fs.mkdtempSync(path.join(os.tmpdir(), 'nettopo-jmp-'));
      const { MonitorManager } = /** @type {any} */ (require('../../js/monitor.js'));
      const stubShell = new EventEmitter();
      stubShell.connect = (opts) => { stubShell.lastConnect = opts; return { ok: true, id: 'x1' }; };
      stubShell.write = () => {};
      stubShell.close = () => {};
      stubShell.trustFingerprint = (h, t) => { stubShell.trusted = [h, t]; return true; };
      const mm = new MonitorManager(stubShell, tmpJ, path.join(tmpJ, 'trust.json'));
      const rs = mm.start({
        key: 'd1@10.9.9.9', deviceId: 'd1', name: 'd1',
        protocol: 'ssh', host: '10.9.9.9', port: 22, commands: ['display version'], password: 'p1',
        jump: { host: '10.0.0.1', port: '2222', username: 'ju', password: 'jp' }
      });
      ok(rs.ok === true, '监控任务接受跳板参数');
      ok(stubShell.lastConnect && stubShell.lastConnect.jump && stubShell.lastConnect.jump.host === '10.0.0.1'
        && stubShell.lastConnect.jump.port === 2222 && stubShell.lastConnect.jump.username === 'ju',
        '跳板参数透传到连接（端口归一化为数字）');
      mm._onStatus('x1', { state: 'fingerprint', host: '10.0.0.1', fp: 'SHA256:jumpfp' });
      ok(Array.isArray(stubShell.trusted) && stubShell.trusted[0] === '10.0.0.1',
        '指纹确认按事件携带的主机（跳板）放行');
      ok(mm.trusted.get('10.0.0.1') === 'SHA256:jumpfp', '跳板指纹按归属主机记录');
      mm.stopAll();
      rmTmp(tmpJ);
    }

    console.log('== 回归：IP 子网计算器与拓扑快速搜索（新功能） ==');
    {
      // 子网计算：/26 主机地址
      let c = U.subnetCalc('192.168.1.130', 26);
      eq(c.network, '192.168.1.128', '/26 网络地址');
      eq(c.broadcast, '192.168.1.191', '/26 广播地址');
      eq(c.mask, '255.255.255.192', '/26 点分掩码');
      eq(c.wildcard, '0.0.0.63', '/26 反掩码');
      eq(c.first, '192.168.1.129', '/26 可用起始');
      eq(c.last, '192.168.1.190', '/26 可用结束');
      eq(c.usable, 62, '/26 可用主机数');
      eq(c.kind, 'host', '/26 地址类型');
      // 掩码文本格式
      eq(U.subnetCalc('10.0.0.5', '255.255.255.0').bits, 24, '点分掩码识别');
      eq(U.subnetCalc('10.0.0.5', '0.0.0.255').bits, 24, '反掩码识别');
      eq(U.subnetCalc('10.0.0.5').bits, 24, '缺省 /24');
      // 边界位数
      eq(U.subnetCalc('192.168.1.4', 31).usable, 2, '/31 RFC3021 两个可用');
      eq(U.subnetCalc('192.168.1.4', 31).kind, 'host', '/31 两地址均为主机');
      eq(U.subnetCalc('1.2.3.4', 32).usable, 1, '/32 单主机');
      eq(U.subnetCalc('8.8.8.8', 0).total, 4294967296, '/0 全地址空间');
      eq(U.subnetCalc('192.168.0.0', 24).kind, 'network', '网络地址识别');
      eq(U.subnetCalc('192.168.0.255', 24).kind, 'broadcast', '广播地址识别');
      eq(U.subnetCalc('abc', 24), null, '非法 IP 返回 null');
      eq(U.subnetCalc('1.2.3.4', 33), null, '掩码位越界返回 null');
      eq(U.maskTextToBits('0.1.0.0'), null, '混合型掩码非法');
      eq(U.parseIpMaskText('192.168.1.5/24').bits, 24, 'IP/掩码 解析');
      eq(U.parseIpMaskText('10.0.0.1 0.0.0.255').bits, 24, '空格+反掩码 解析');
      eq(U.parseIpMaskText('10.0.0.1/33'), null, '非法掩码整体拒绝');
      // 拓扑快速搜索
      const sNodes = [
        { id: 'n1', name: '核心R1', type: 'router', mgmts: ['10.0.0.1'], vlans: [], note: '出口' },
        { id: 'n2', name: 'SW2', type: 'switch', mgmts: [], vlans: [{ id: '10', ip: '192.168.10.1' }] }
      ];
      const sLinks = [{ id: 'l1', a: 'n1', b: 'n2', aIf: 'GE0/0/1', aIp: '10.0.0.1', bIf: 'GE1/0/1', bIp: '10.0.0.2', note: '' }];
      ok(U.searchTopology(sNodes, sLinks, '核心').length === 1
        && U.searchTopology(sNodes, sLinks, '核心')[0].kind === 'node', '设备名命中');
      ok(U.searchTopology(sNodes, sLinks, '10.0.0').some(x => x.kind === 'link'), '连线 IP 命中');
      ok(U.searchTopology(sNodes, sLinks, '10.0.0').some(x => x.kind === 'node' && x.sub.indexOf('管理地址') >= 0), '管理地址命中');
      eq(U.searchTopology(sNodes, sLinks, '10')[0].id, 'n1', '名称命中优先于其他字段');
      ok(U.searchTopology(sNodes, sLinks, '192.168.10').some(x => x.id === 'n2' && x.sub.indexOf('VLAN') >= 0), 'VLAN 接口命中');
      eq(U.searchTopology(sNodes, sLinks, '').length, 0, '空查询返回空');
      eq(U.searchTopology(sNodes, sLinks, '查无此项xyz').length, 0, '无命中返回空');
    }

    console.log('== 回归：区域分组容器（清洗 + SVG/PDF 导出，新功能） ==');
    {
      const regs = U.sanitizeRegions([
        { id: 'r1', name: '核心区', x: 0, y: 0, w: 480, h: 320, color: '#6366f1' },
        { x: 5, y: 5, w: -10, color: 'javascript:alert(1)' },
        null
      ]);
      eq(regs.length, 2, '区域清洗保留合法项');
      eq(regs[0].name, '核心区', '名称保留');
      eq(regs[1].w, 60, '过小宽钳制到 60');
      eq(regs[1].color, '#6366f1', '非法颜色回退默认');
      eq(U.sanitizeRegions().length, 0, '缺参返回空数组');
      // SVG 导出（PDF/PNG 同链路）：区域在最底层、含名称与设备计数
      const svg = sandbox.TopoPdf.buildSvgImage({
        nodes: [{ id: 'n1', name: 'R1', type: 'router', x: 100, y: 100, w: 160, h: 56 }],
        links: [],
        texts: [],
        regions: [{ id: 'r1', name: '核心区', x: 50, y: 50, w: 480, h: 320, color: '#6366f1' }]
      }, {});
      ok(svg.indexOf('核心区') > 0 && svg.indexOf('1 台') > 0, 'SVG 含区域名称与设备计数');
      ok(svg.indexOf('fill-opacity="0.06"') > 0, 'SVG 区域浅色填充');
      ok(svg.indexOf('stroke-dasharray="10 6"') > 0, 'SVG 区域虚线边框');
      ok(svg.indexOf('>R1<') > 0, 'SVG 仍含设备（区域未遮挡）');
      // 空区域数组不破坏导出
      const svg2 = sandbox.TopoPdf.buildSvgImage({ nodes: [{ id: 'n1', name: 'R1', type: 'router', x: 0, y: 0, w: 160, h: 56 }], links: [] }, {});
      ok(svg2.indexOf('</svg>') > 0, '无区域时导出不受影响');
    }

    console.log('== 回归：VSDX 含区域导出（新功能） ==');
    {
      const buf = sandbox.TopoVsdx.buildVSDX({
        nodes: [{ id: 'n1', name: 'R1', type: 'router', x: 100, y: 100, w: 160, h: 56 }],
        links: [],
        texts: [],
        regions: [{ id: 'r1', name: '核心区', x: 50, y: 50, w: 480, h: 320, color: '#6366f1' }]
      }, {});
      ok(buf instanceof Uint8Array && buf.length > 1000, 'VSDX 含区域可生成（ZIP 字节流）');
      const buf2 = sandbox.TopoVsdx.buildVSDX({ nodes: [{ id: 'n1', name: 'R1', type: 'router', x: 0, y: 0, w: 160, h: 56 }], links: [] }, {});
      ok(buf2 instanceof Uint8Array && buf2.length > 1000, 'VSDX 无区域仍可生成');
    }

};

if (require.main === module) {
  module.exports()
    .then(() => process.exit(H.finish() ? 1 : 0))
    .catch((err) => { console.error(err); process.exit(1); });
}
