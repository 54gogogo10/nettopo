// @ts-check
/* NetTopo 分域测试：SNMP 接口流量与资源采集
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

    console.log('== 回归：SNMP ifTable 接口流量采集（新功能） ==');
    {
      const os = /** @type {any} */ (require('os'));
      const dgram = /** @type {any} */ (require('dgram'));
      const {
        MonitorManager, snmpWalk, rateBps, errRatePps, ifErrOver,
        OID_IF_DESCR, OID_IF_SPEED, OID_IF_OPER, OID_IF_HCIN, OID_IF_HCOUT, OID_IF_INERR, OID_IF_OUTERR
      } = /** @type {any} */ (require('../../js/monitor.js'));
      // 速率计算
      eq(rateBps(12500000, 10000000, 10), 2000000, '速率 = Δ计数×8/Δ秒');
      eq(rateBps(1000, 2000, 10), null, '计数器回绕（负差）返回 null');
      eq(rateBps(1000, 1000, 0), null, 'dt=0 返回 null');
      eq(rateBps(null, 1000, 10), null, '缺计数返回 null');
      // 错包速率（个/秒，不乘 8）
      eq(errRatePps(1100, 1000, 10), 10, '错包速率 = Δ计数/Δ秒');
      eq(errRatePps(1000, 2000, 10), null, '错包计数器回绕返回 null');
      eq(errRatePps(null, 1000, 10), null, '错包缺计数返回 null');
      // 超阈值接口判定：>0 且 ≥max(阈值,1)；两向均无数据不判（没有数据 ≠ 没有错包）
      const overs = ifErrOver([
        { n: 'GE1', eIn: 51, eOut: 0 }, { n: 'GE2', eIn: 0, eOut: 49 }, { n: 'GE3', eIn: null, eOut: null }, { n: 'GE4', eIn: 0, eOut: 0 }
      ], 50);
      eq(overs.length, 1, '仅入向 51 超阈值 50 的接口入选（49 不达、null 不判、0 不判）');
      eq(overs[0].n, 'GE1', '超阈值接口携带接口名');
      eq(overs[0].eIn, 51, '携带入向速率');
      eq(overs[0].eOut, 0, '未超方向计 0');
      eq(ifErrOver([{ n: 'GE1', eIn: 1, eOut: 0 }], 0).length, 1, '阈值 0 = 出现任何错包即告警');
      eq(ifErrOver([{ n: 'GE1', eIn: 0, eOut: 0 }], 0).length, 0, '阈值 0 时速率 0（计数器不再增长的历史错包）不告警');
      eq(ifErrOver(null, 10).length, 0, '空采样安全');
      // mock SNMP agent：3 个接口的 ifTable 子树（GETNEXT 遍历）
      const counters = { 1: 10000000, 2: 20000000, 3: 30000000 };
      const outCounters = { 1: 5000000, 2: 8000000, 3: 9000000 };
      const errCounters = { 1: 1000, 2: 0, 3: 200000 }; // 历史累计错包（首采样基线）
      const errOutCounters = { 1: 500, 2: 0, 3: 0 };
      let operMap = { 1: 1, 2: 2, 3: 1 }; // if2 初始 down，用于状态变化事件
      const tree = {};
      for (const i of [1, 2, 3]) {
        tree[OID_IF_DESCR + '.' + i] = { tag: 0x04, val: Buffer.from('GE0/0/' + i, 'utf8') };
        tree[OID_IF_SPEED + '.' + i] = { tag: 0x42, val: [0x3B, 0x9A, 0xCA, 0x00] }; // Gauge 1e9
        tree[OID_IF_OPER + '.' + i] = { tag: 0x02, val: null }; // 运行时填充（可翻转）
        tree[OID_IF_HCIN + '.' + i] = { tag: 0x46, val: null }; // Counter64（测试 64 位解析路径）
        tree[OID_IF_HCOUT + '.' + i] = { tag: 0x46, val: null };
        tree[OID_IF_INERR + '.' + i] = { tag: 0x41, val: null }; // Counter32（错包，运行时填充）
        tree[OID_IF_OUTERR + '.' + i] = { tag: 0x41, val: null };
      }
      const fillDyn = () => {
        for (const i of [1, 2, 3]) {
          tree[OID_IF_OPER + '.' + i].val = [operMap[i]];
          tree[OID_IF_HCIN + '.' + i].val = u64Bytes(counters[i]);
          tree[OID_IF_HCOUT + '.' + i].val = u64Bytes(outCounters[i]);
          tree[OID_IF_INERR + '.' + i].val = u32err(errCounters[i]);
          tree[OID_IF_OUTERR + '.' + i].val = u32err(errOutCounters[i]);
        }
      };
      function u32err(n) {
        const out = [];
        let v = n;
        do { out.unshift(v & 0xff); v = Math.floor(v / 256); } while (v);
        return out.length ? out : [0];
      }
      function u64Bytes(n) {
        const out = [];
        let v = n;
        do { out.unshift(v & 0xff); v = Math.floor(v / 256); } while (v);
        return out.length ? out : [0];
      }
      const oidBytes = (s) => {
        const p = String(s).split('.').map(Number);
        const b = [p[0] * 40 + p[1]];
        for (let k = 2; k < p.length; k++) {
          let v = p[k];
          const t = [v & 0x7f];
          v = Math.floor(v / 128);
          while (v) { t.unshift((v & 0x7f) | 0x80); v = Math.floor(v / 128); }
          b.push(...t);
        }
        return Buffer.from(b);
      };
      const tlv = (tag, body) => Buffer.concat([Buffer.from([tag, body.length]), Buffer.from(body)]);
      // 完整 TLV 解析请求首 varbind 的 OID（比 indexOf 稳健：rid/社区字里可能恰有 0x06 字节）
      const parseReqOid = (msg) => {
        const rdFrom = (buf, p) => {
          const tag = buf[p];
          let len = buf[p + 1];
          let hs = 2;
          if (len & 0x80) { const n = len & 0x7f; len = 0; for (let i = 0; i < n; i++) len = len * 256 + buf[p + 2 + i]; hs = 2 + n; }
          return { tag, body: buf.subarray(p + hs, p + hs + len), next: p + hs + len };
        };
        const top = rdFrom(msg, 0);       // MSG-SEQ
        const f1 = rdFrom(top.body, 0);   // version INT
        const f2 = rdFrom(top.body, f1.next); // community
        const pdu = rdFrom(top.body, f2.next); // GetNext PDU（0xa1）
        const rid = rdFrom(pdu.body, 0);
        const err = rdFrom(pdu.body, rid.next);
        const ei = rdFrom(pdu.body, err.next);
        const vbs = rdFrom(pdu.body, ei.next); // varbind SEQ
        const vb = rdFrom(vbs.body, 0);
        const oid = rdFrom(vb.body, 0);
        const b = oid.body;
        const arcs = [Math.floor(b[0] / 40), b[0] % 40];
        let v = 0;
        for (let k = 1; k < b.length; k++) {
          v = (v << 7) | (b[k] & 0x7f);
          if (!(b[k] & 0x80)) { arcs.push(v); v = 0; }
        }
        return { req: arcs.join('.'), rid: rid.body }; // rid 原样回显（响应按 rid/community 校验）
      };
      const agent = dgram.createSocket('udp4');
      agent.on('message', (msg, rinfo) => {
        const q = parseReqOid(msg);
        const req = q.req;
        fillDyn();
        const keys = Object.keys(tree).sort();
        const next = keys.find(k => k > req);
        const pick = next || '1.3.6.1.2.1.1.1.0'; // 表结束：返回子树外 OID 让 walk 停止
        const ent = next ? tree[pick] : { tag: 0x04, val: Buffer.from('x') };
        const vb = tlv(0x30, Buffer.concat([tlv(0x06, oidBytes(pick)), tlv(ent.tag, ent.val)]));
        const pduBody = Buffer.concat([tlv(0x02, q.rid), tlv(0x02, [0]), tlv(0x02, [0]), tlv(0x30, vb)]);
        const resp = tlv(0x30, Buffer.concat([tlv(0x02, [1]), tlv(0x04, Buffer.from('c', 'utf8')), tlv(0xa2, pduBody)]));
        agent.send(resp, rinfo.port, rinfo.address);
      });
      await new Promise((res) => agent.bind(0, '127.0.0.1', res));
      const port = agent.address().port;
      const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
      // snmpWalk：子树内 3 条 + 离开子树停止
      const w = await snmpWalk(OID_IF_DESCR, '127.0.0.1', 'c', 2000, port);
      ok(w.ok === true && w.varbinds.length === 3, 'snmpWalk 遍历 ifDescr 子树 3 条');
      eq(w.varbinds[0].oid, OID_IF_DESCR + '.1', 'walk 起点为子树首个实例');
      eq(w.varbinds[2].value, 'GE0/0/3', 'OCTET STRING 值正确');
      // MonitorManager 端到端：任务级采集 + 速率 + 状态事件
      const tmpIf = fs.mkdtempSync(path.join(os.tmpdir(), 'nettopo-if-'));
      const { EventEmitter } = /** @type {any} */ (require('events'));
      const stubShell = new EventEmitter();
      stubShell.connect = () => ({ ok: true, id: 'if1' });
      stubShell.write = () => {}; stubShell.close = () => {}; stubShell.trustFingerprint = () => true;
      const mm = new MonitorManager(stubShell, tmpIf, path.join(tmpIf, 't.json'));
      // 校验：intervalSec 钳制
      const vcfg = mm._validate({ key: 'dev1@127.0.0.1', host: '127.0.0.1', commands: ['display version'], sysinfo: { ifTable: true, intervalSec: 5 } });
      eq(vcfg.cfg.sysinfo.intervalSec, 30, '采集间隔下限钳制 30 秒');
      eq(vcfg.cfg.sysinfo.ifTable, true, 'ifTable 开关透传');
      // 错包配置校验：依赖 ifTable；阈值钳制与非法值回默认
      const vcfgErr = mm._validate({ key: 'dev1@127.0.0.1', host: '127.0.0.1', commands: ['display version'], sysinfo: { ifTable: true, ifErrors: true, ifErrRate: 2000000 } });
      eq(vcfgErr.cfg.sysinfo.ifErrors, true, '错包开关透传');
      eq(vcfgErr.cfg.sysinfo.ifErrRate, 1000000, '错包阈值上限钳制 1000000');
      const vcfgErr2 = mm._validate({ key: 'dev1@127.0.0.1', host: '127.0.0.1', commands: ['display version'], sysinfo: { ifTable: false, ifErrors: true, ifErrRate: 'abc' } });
      eq(vcfgErr2.cfg.sysinfo.ifErrors, false, '未开接口流量时错包监控不启用（共享接口表）');
      eq(vcfgErr2.cfg.sysinfo.ifErrRate, 10, '非法阈值回默认 10');
      const traffics = [], statuses = [], errEvents = [];
      mm.on('iftraffic', (info) => traffics.push(info));
      mm.on('ifstatus', (info) => statuses.push(info));
      mm.on('if-error', (info) => errEvents.push(info));
      const rs = mm.start({
        key: 'dev1@127.0.0.1', deviceId: 'dev1', name: '核心R1',
        protocol: 'ssh', host: '127.0.0.1', port: 22,
        commands: ['display version'], password: 'p1',
        sysinfo: { ifTable: true, ifErrors: true, ifErrRate: 50, community: 'c', intervalSec: 30, snmpPort: port }
      });
      ok(rs.ok === true, '接口流量任务启动成功');
      const job = mm.jobs.get('dev1@127.0.0.1');
      // 首次采样：只有计数器基线，无速率、无状态事件
      await mm._pollSnmp(job);
      eq(job.ifHist.length, 1, '首采样入历史');
      eq(traffics.length, 1, '首采样广播 iftraffic');
      eq(traffics[0].ifs.length, 3, '采样含 3 个接口');
      eq(traffics[0].ifs[0].oper, 'up', '接口 1 状态 up');
      eq(traffics[0].ifs[1].oper, 'down', '接口 2 状态 down（首采样基线不报事件）');
      eq(traffics[0].ifs[0].in, null, '首采样无速率');
      eq(statuses.length, 0, '首采样不发状态事件');
      // 第二次采样：计数器增长 → 速率；接口 2 恢复 → 状态事件
      await sleep(1100);
      counters[1] += 12500000; outCounters[1] += 1250000;
      counters[2] += 625000; outCounters[2] += 625000;
      counters[3] += 0; outCounters[3] += 0;
      operMap[2] = 1;
      await mm._pollSnmp(job);
      eq(job.ifHist.length, 2, '第二采样入历史');
      const if1 = traffics[1].ifs.find(x => x.i === 1);
      ok(Number.isFinite(if1.in) && if1.in > 0, '计数器差值算出正速率（' + if1.in + ' bps）');
      const if3 = traffics[1].ifs.find(x => x.i === 3);
      eq(if3.in, 0, '计数器无增长速率为 0');
      eq(statuses.length, 1, '接口恢复产生 ifstatus 事件');
      eq(statuses[0].changes[0].name, 'GE0/0/2', '状态事件携带接口名');
      eq(statuses[0].changes[0].from + '>' + statuses[0].changes[0].to, 'down>up', '状态变化方向 down→up');
      ok(job.ifHist.length <= 120, '历史容量上限 120');
      // 错包监控端到端：首采样基线（历史累计错包不算）→ 第二轮增长超阈值告警 → 第三轮停止增长恢复
      eq(errEvents.length, 0, '首两轮采样（错包计数未增长）不产生告警事件');
      eq(traffics[1].ifs[0].eIn, 0, '错包计数无增长时速率为 0');
      await sleep(1050);
      errCounters[1] += 100; errOutCounters[1] += 0; // 入向 ~95 个/秒 ≥ 阈值 50
      await mm._pollSnmp(job);
      eq(errEvents.length, 1, '错包速率超阈值产生 if-error 事件');
      eq(errEvents[0].alerting, true, '事件为告警方向');
      eq(errEvents[0].threshold, 50, '事件携带阈值');
      ok(String(errEvents[0].detail).indexOf('GE0/0/1') >= 0, '事件详情含接口名');
      const errSmp = job.ifHist[job.ifHist.length - 1].ifs.find(x => x.i === 1);
      ok(errSmp.eIn >= 50 && errSmp.eIn <= 200, '采样记录入向错包速率（' + errSmp.eIn + ' 个/秒）');
      await sleep(1050);
      await mm._pollSnmp(job); // 计数器不再增长（历史错包不再累计）
      eq(errEvents.length, 2, '错包停止增长产生恢复事件');
      eq(errEvents[1].alerting, false, '事件为恢复方向');
      mm.stopAll(); // 清理 snmp 定时器
      agent.close();
      rmTmp(tmpIf);
    }

    console.log('== 回归：SNMP 重启检测与 CPU/内存采集（新功能） ==');
    {
      const os = /** @type {any} */ (require('os'));
      const dgram = /** @type {any} */ (require('dgram'));
      const {
        MonitorManager, snmpGetValue, fmtUptimeTicks, OID_SYSUPTIME
      } = /** @type {any} */ (require('../../js/monitor.js'));
      // TimeTicks → 运行时长
      eq(fmtUptimeTicks(100 * 86400 * 12 + 100 * 3600 * 3 + 100 * 60 * 5), '12天3小时', 'TimeTicks → 天小时');
      eq(fmtUptimeTicks(100 * 3600 * 5 + 100 * 60 * 20), '5小时20分', 'TimeTicks → 小时分');
      eq(fmtUptimeTicks(100 * 60 * 2 + 100 * 30), '2分30秒', 'TimeTicks → 分秒');
      eq(fmtUptimeTicks('abc'), '', '非数值返回空串');
      // mock agent：sysUpTime（TimeTicks）+ 华为百分比型 CPU/MEM 表型 OID（GET 未命中 → GETNEXT 取首个实例）
      const CPU_BASE = '1.3.6.1.4.1.2011.5.25.31.1.1.1.1.5';
      const MEM_BASE = '1.3.6.1.4.1.2011.5.25.31.1.1.1.1.7';
      const CISCO_USED = '1.3.6.1.4.1.9.9.48.1.1.1.5.1';
      const CISCO_FREE = '1.3.6.1.4.1.9.9.48.1.1.1.6.1';
      let upTicks = 100 * 86400 * 30; // 30 天
      const perfTree = {
        [OID_SYSUPTIME]: { tag: 0x43, val: null },       // TimeTicks（运行时填充）
        [CPU_BASE + '.1']: { tag: 0x02, val: [23] },     // CPU 23%
        [MEM_BASE + '.1']: { tag: 0x02, val: [46] },     // 内存 46%
        [CISCO_USED]: { tag: 0x42, val: null },          // 思科内存池已用（Gauge，运行时填充）
        [CISCO_FREE]: { tag: 0x42, val: null }
      };
      const u32Bytes = (n) => { const o = []; let v = n; do { o.unshift(v & 0xff); v = Math.floor(v / 256); } while (v); return o; };
      const fillPerf = () => {
        perfTree[OID_SYSUPTIME].val = u32Bytes(upTicks);
        perfTree[CISCO_USED].val = u32Bytes(629145600);  // 600MB
        perfTree[CISCO_FREE].val = u32Bytes(400000000);  // 400MB → 占用约 61.2%
      };
      const oidBytes2 = (s) => {
        const p = String(s).split('.').map(Number);
        const b = [p[0] * 40 + p[1]];
        for (let k = 2; k < p.length; k++) {
          let v = p[k];
          const t = [v & 0x7f];
          v = Math.floor(v / 128);
          while (v) { t.unshift((v & 0x7f) | 0x80); v = Math.floor(v / 128); }
          b.push(...t);
        }
        return Buffer.from(b);
      };
      const tlv2 = (tag, body) => Buffer.concat([Buffer.from([tag, body.length]), Buffer.from(body)]);
      // 解析请求 PDU：tag（0xa0 GET / 0xa1 GETNEXT）+ 首 varbind OID
      const parsePdu2 = (msg) => {
        const rd = (buf, p) => {
          const tag = buf[p]; let len = buf[p + 1]; let hs = 2;
          if (len & 0x80) { const n = len & 0x7f; len = 0; for (let i = 0; i < n; i++) len = len * 256 + buf[p + 2 + i]; hs = 2 + n; }
          return { tag, body: buf.subarray(p + hs, p + hs + len), next: p + hs + len };
        };
        const top = rd(msg, 0);
        rd(top.body, 0);                    // version INT（跳过）
        const f2 = rd(top.body, rd(top.body, 0).next); // community
        const pdu = rd(top.body, f2.next);
        const f1 = rd(pdu.body, 0);         // rid
        const f2b = rd(pdu.body, f1.next);  // errStatus
        const f3 = rd(pdu.body, f2b.next);  // errIndex
        const vbs = rd(pdu.body, f3.next);  // varbind SEQ
        const vb = rd(vbs.body, 0);
        const oidT = rd(vb.body, 0);
        const b = oidT.body;
        const arcs = [Math.floor(b[0] / 40), b[0] % 40];
        let v = 0;
        for (let k = 1; k < b.length; k++) { v = (v << 7) | (b[k] & 0x7f); if (!(b[k] & 0x80)) { arcs.push(v); v = 0; } }
        return { tag: pdu.tag, rid: f1.body, oid: arcs.join('.') }; // rid 原样回显（响应按 rid/community 校验）
      };
      const agent2 = dgram.createSocket('udp4');
      agent2.on('message', (msg, rinfo) => {
        fillPerf();
        const { tag, rid: reqRid, oid: req } = parsePdu2(msg);
        const keys = Object.keys(perfTree).sort();
        let pick = (tag === 0xa0 && perfTree[req]) ? req : keys.find(k => k > req) || null;
        if (!pick) pick = '1.3.6.1.2.1.1.99.0'; // 子树外空 OID
        const ent = perfTree[pick] || { tag: 0x04, val: Buffer.from('x') };
        const vb = tlv2(0x30, Buffer.concat([tlv2(0x06, oidBytes2(pick)), tlv2(ent.tag, ent.val)]));
        const pduBody = Buffer.concat([tlv2(0x02, reqRid), tlv2(0x02, [0]), tlv2(0x02, [0]), tlv2(0x30, vb)]);
        const resp = tlv2(0x30, Buffer.concat([tlv2(0x02, [1]), tlv2(0x04, Buffer.from('c', 'utf8')), tlv2(0xa2, pduBody)]));
        agent2.send(resp, rinfo.port, rinfo.address);
      });
      await new Promise((res) => agent2.bind(0, '127.0.0.1', res));
      const perfPort = agent2.address().port;
      // snmpGetValue：GET 精确命中 / GETNEXT 兜底
      const g1 = await snmpGetValue('127.0.0.1', 'c', OID_SYSUPTIME, 2000, perfPort);
      ok(g1.ok && Number(g1.value) === 100 * 86400 * 30, 'GET 精确命中 sysUpTime');
      const g2 = await snmpGetValue('127.0.0.1', 'c', CPU_BASE, 2000, perfPort);
      ok(g2.ok && Number(g2.value) === 23, '表型 OID 回退 GETNEXT 取首个实例');
      const g3 = await snmpGetValue('127.0.0.1', 'c', '1.3.6.1.99.99', 2000, perfPort);
      ok(!g3.ok, '子树外 OID 返回失败');
      // MonitorManager 端到端：性能采样 + 重启检测 + perfHistory
      const tmpPf = fs.mkdtempSync(path.join(os.tmpdir(), 'nettopo-pf-'));
      const { EventEmitter } = /** @type {any} */ (require('events'));
      const stubShell2 = new EventEmitter();
      stubShell2.connect = () => ({ ok: true, id: 'pf1' });
      stubShell2.write = () => {}; stubShell2.close = () => {}; stubShell2.trustFingerprint = () => true;
      const mm2 = new MonitorManager(stubShell2, tmpPf, null, {});
      // OID 白名单清洗
      const vcfg2 = mm2._validate({
        key: 'dev9@127.0.0.1', host: '127.0.0.1', commands: ['display version'],
        sysinfo: { sysUpTime: true, perf: { enabled: true, cpuOid: 'abc', memUsedOid: CPU_BASE, memFreeOid: '1.2..3' } }
      });
      eq(vcfg2.cfg.sysinfo.perf.cpuOid, '', '非法 OID 被清洗');
      eq(vcfg2.cfg.sysinfo.perf.memUsedOid, CPU_BASE, '合法 OID 保留');
      eq(vcfg2.cfg.sysinfo.perf.memFreeOid, '', '畸形 OID 被清洗');
      eq(vcfg2.cfg.sysinfo.sysUpTime, true, '重启检测开关透传');
      const perfs = [], reboots = [];
      mm2.on('perf', (info) => perfs.push(info));
      mm2.on('reboot', (info) => reboots.push(info));
      const rs2 = mm2.start({
        key: 'dev9@127.0.0.1', deviceId: 'dev9', name: '核心SW9',
        protocol: 'ssh', host: '127.0.0.1', port: 22,
        commands: ['display version'], password: 'p1',
        sysinfo: { sysUpTime: true, community: 'c', intervalSec: 30, snmpPort: perfPort, perf: { enabled: true, cpuOid: CPU_BASE, memUsedOid: MEM_BASE } }
      });
      ok(rs2.ok === true, '性能采集任务启动成功');
      const job2 = mm2.jobs.get('dev9@127.0.0.1');
      await mm2._pollSnmp(job2);
      eq(job2.perfHist.length, 1, '性能首采样入历史');
      eq(job2.perfHist[0].cpu, 23, 'CPU 采样 23%');
      eq(job2.perfHist[0].mem, 46, '内存采样 46%（百分比型）');
      ok(job2.perfHist[0].up === 100 * 86400 * 30, 'sysUpTime 采样 30 天');
      ok(perfs.length === 1 && perfs[0].cpu === 23, '性能采样广播 perf 事件');
      eq(reboots.length, 0, '正常采样不触发重启事件');
      // 重启检测：sysUpTime 骤降（30 天 → 1 分钟）
      upTicks = 100 * 60;
      await mm2._pollSnmp(job2);
      eq(reboots.length, 1, 'sysUpTime 骤减触发 reboot 事件');
      ok(reboots[0].prev === 100 * 86400 * 30 && reboots[0].cur === 100 * 60, '重启事件携带前后 sysUpTime');
      // 思科字节型内存：used/(used+free)
      job2.sysinfo.perf = { enabled: true, cpuOid: CPU_BASE, memUsedOid: CISCO_USED, memFreeOid: CISCO_FREE };
      await mm2._pollSnmp(job2);
      const last = job2.perfHist[job2.perfHist.length - 1];
      ok(last.mem > 60 && last.mem < 62, '字节型内存换算百分比（' + last.mem + '%）');
      // perfHistory / status
      const ph = mm2.perfHistory('dev9@127.0.0.1');
      ok(ph.ok && ph.hist.length === job2.perfHist.length && ph.perf === true && ph.sysUpTime === true, 'perfHistory 返回采样历史');
      const st2 = mm2.status().find(s => s.key === 'dev9@127.0.0.1');
      ok(st2.perf === true && st2.upCheck === true && st2.lastPerf && st2.lastPerf.cpu === 23, 'status 携带性能字段');
      mm2.stopAll();
      agent2.close();
      rmTmp(tmpPf);
    }

};

if (require.main === module) {
  module.exports()
    .then(() => process.exit(H.finish() ? 1 : 0))
    .catch((err) => { console.error(err); process.exit(1); });
}
