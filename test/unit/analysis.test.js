// @ts-check
/* NetTopo 分域测试：校验、路径、单点故障、网段与聚合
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
console.log('== 拓扑校验 ==');
{
  const nodes = [
    { id: 'n1', name: 'R1', mgmt: '10.255.0.1', x: 0, y: 0, w: 160, h: 56 },
    { id: 'n2', name: 'R1', mgmt: '10.255.0.1', x: 0, y: 0, w: 160, h: 56 }, // 名/管理重复
    { id: 'n3', name: 'SW1', mgmt: '10.255.0.3', x: 0, y: 0, w: 160, h: 56 },
    { id: 'n4', name: '孤岛', mgmt: '', x: 0, y: 0, w: 160, h: 56 }            // 孤立
  ];
  const links = [
    { id: 'l1', a: 'n1', b: 'n3', aIf: 'G0', aIp: '10.0.0.1', bIf: 'G1', bIp: '10.0.0.2' },
    { id: 'l2', a: 'n2', b: 'n3', aIf: 'G0', aIp: '10.0.0.1', bIf: 'G1', bIp: '10.0.0.2' }, // 接口/IP 重复
    { id: 'l3', a: 'n1', b: 'n2', aIf: 'G2', aIp: '172.16.0.1', bIf: 'G3', bIp: '172.16.0.2' }, // 平行链路 + 环路
    { id: 'l4', a: 'n3', b: 'n1', aIf: 'G9', aIp: '192.168.1.1', bIf: 'G8', bIp: '10.99.99.1' }  // 不同网段
  ];
  const issues = M.validateTopology(nodes, links);
  const has = (kind, level) => issues.some(i => i.kind === kind && i.level === level);
  ok(has('dup-name', 'error'), '校验：设备名重复');
  ok(has('dup-mgmt', 'error'), '校验：管理地址重复');
  ok(has('dup-if', 'error'), '校验：接口重复');
  ok(has('dup-ip', 'error'), '校验：链路 IP 重复');
  ok(has('isolated', 'warning'), '校验：孤立设备');
  ok(has('cycle', 'info'), '校验：环路提示');
  ok(has('multi', 'info'), '校验：平行链路提示');
  ok(has('net-mismatch', 'warning'), '校验：不同网段警告');
  ok(M.validateTopology([], []).length === 0, '校验：空图无问题');
  // /23 等大掩码同网段互联不误报（两端掩码一致时按掩码计算网段，与 checkConfigs 口径一致）
  {
    const r23 = M.validateTopology(
      [{ id: 'a', name: 'A' }, { id: 'b', name: 'B' }],
      [{ id: 'l', a: 'a', b: 'b', aIp: '10.0.0.1', bIp: '10.0.1.2', aMask: 23, bMask: 23 }]
    );
    ok(!r23.some(i => i.kind === 'net-mismatch'), '校验：/23 同网段（按掩码）不误报 net-mismatch');
  }
  // 悬空链路引用（手工编辑的工程数据）不炸校验
  {
    const rd = M.validateTopology([{ id: 'a', name: 'A' }], [{ id: 'lx', a: 'a', b: 'ghost' }]);
    ok(Array.isArray(rd), '校验：悬空链路引用不抛错');
  }
}


console.log('== 最短路径 ==');
{
  const ns = [
    { id: 'n1', name: 'A', x: 0, y: 0, w: 160, h: 56 },
    { id: 'n2', name: 'B', x: 0, y: 0, w: 160, h: 56 },
    { id: 'n3', name: 'C', x: 0, y: 0, w: 160, h: 56 },
    { id: 'n4', name: 'D', x: 0, y: 0, w: 160, h: 56 }
  ];
  const ls = [
    { id: 'l1', a: 'n1', b: 'n2', aIf: 'G0', bIf: 'G1' },
    { id: 'l2', a: 'n2', b: 'n3', aIf: 'G2', bIf: 'G3' },
    { id: 'l3', a: 'n1', b: 'n3', aIf: 'G4', bIf: 'G5' }
  ];
  const p1 = U.shortestPath(ns, ls, 'n1', 'n3');
  ok(p1 && p1.nodeIds.length === 2 && p1.linkIds.length === 1, '最短路径：直达优先');
  const p2 = U.shortestPath(ns, ls, 'n1', 'n4');
  ok(p2 === null, '最短路径：不可达返回 null');
  const p3 = U.shortestPath(ns, ls, 'n2', 'n2');
  ok(p3 && p3.nodeIds.length === 1 && p3.linkIds.length === 0, '最短路径：同节点');
  const p4 = U.shortestPath(ns, ls.concat([/** @type {any} */ ({ id: 'lx', a: 'n1', b: 'ghost' })]), 'n1', 'n3');
  ok(p4 && p4.nodeIds.length === 2, '最短路径：悬空链路引用不抛错');
}


console.log('== 带宽数值化 / 最宽路径 ==');
{
  eq(U.normalizeBw('万兆'), 10000, '带宽：万兆→10000');
  eq(U.normalizeBw('千兆'), 1000, '带宽：千兆→1000');
  eq(U.normalizeBw('百兆'), 100, '带宽：百兆→100');
  eq(U.normalizeBw('10Gbps'), 10000, '带宽：10Gbps→10000');
  eq(U.normalizeBw('100'), 100, '带宽：纯数字 100');
  eq(U.normalizeBw(''), '', '带宽：空值');
  eq(U.formatBw(10000), '10G', '带宽格式化：10000→10G');
  eq(U.formatBw(1000), '1G', '带宽格式化：1000→1G');
  eq(U.formatBw(100), '100M', '带宽格式化：100→100M');
  eq(U.bwColor(10000), '#8b5cf6', '带宽颜色：10G');
  eq(U.bwColor(1000), '#0ea5e9', '带宽颜色：1G');
  // 最宽路径：A-B-C 是 10G，A-D-C 是 1G，应选 A-B-C
  const ns = [
    { id: 'n1', name: 'A', x: 0, y: 0, w: 160, h: 56 },
    { id: 'n2', name: 'B', x: 0, y: 0, w: 160, h: 56 },
    { id: 'n3', name: 'C', x: 0, y: 0, w: 160, h: 56 },
    { id: 'n4', name: 'D', x: 0, y: 0, w: 160, h: 56 }
  ];
  const ls = [
    { id: 'l1', a: 'n1', b: 'n2', aIf: 'G0', bIf: 'G1', bw: 10000 },
    { id: 'l2', a: 'n2', b: 'n3', aIf: 'G2', bIf: 'G3', bw: 10000 },
    { id: 'l3', a: 'n1', b: 'n4', aIf: 'G4', bIf: 'G5', bw: 1000 },
    { id: 'l4', a: 'n4', b: 'n3', aIf: 'G6', bIf: 'G7', bw: 1000 }
  ];
  const bp = U.bestPath(ns, ls, 'n1', 'n3');
  ok(bp && bp.nodeIds.join(',') === 'n1,n2,n3' && bp.bottleneck === 10000, '最宽路径按带宽优选（瓶颈 10G）');
  ok(U.bestPath(ns, ls, 'n1', 'n1').bottleneck === Infinity, '最宽路径：同节点');
  ok(U.bestPath([{ id: 'x', name: 'X', x: 0, y: 0, w: 160, h: 56 }], [], 'x', 'y') === null, '最宽路径：不可达');
}

console.log('== 单点故障 / 故障影响分析 ==');
{
  const mkN = (ids) => ids.map(i => ({ id: i, name: i.toUpperCase(), x: 0, y: 0, w: 160, h: 56 }));
  const mkL = (pairs) => pairs.map((p, i) => ({ id: 'l' + i, a: p[0], b: p[1] }));

  // 连通分量
  const compLs = mkL([['a', 'b'], ['b', 'c'], ['x', 'y']]);
  const comps = U.graphComponents(mkN(['a', 'b', 'c', 'x', 'y']), compLs);
  eq(comps.length, 2, '连通分量：不连通拆两个分量');
  ok(comps.some(c => c.length === 3 && c.includes('a')) && comps.some(c => c.length === 2), '连通分量：按连接关系分组');
  eq(U.graphComponents(mkN(['a', 'b', 'c']), compLs, { exclude: new Set(['l1']) }).length, 2, '连通分量：排除链路后重新分组');

  // 链 A-B-C：B 是割点，两条链路均为割边
  const chainN = mkN(['a', 'b', 'c']);
  const chainL = mkL([['a', 'b'], ['b', 'c']]);
  let sp = U.spofAnalysis(chainN, chainL);
  ok(sp.points.length === 1 && sp.points[0] === 'b', '割点：链式拓扑中点为单点');
  eq(sp.bridges.length, 2, '割边：链式两条全为关键链路');

  // 三角形：无割点无割边（全冗余）
  sp = U.spofAnalysis(mkN(['a', 'b', 'c']), mkL([['a', 'b'], ['b', 'c'], ['a', 'c']]));
  eq(sp.points.length, 0, '三角形无割点');
  eq(sp.bridges.length, 0, '三角形无割边');

  // 平行链路互为冗余；聚合成员同理；单成员聚合仍算关键链路
  eq(U.spofAnalysis(mkN(['a', 'b']), mkL([['a', 'b'], ['a', 'b']])).bridges.length, 0, '平行链路：不构成关键链路');
  eq(U.spofAnalysis(mkN(['a', 'b']), [{ id: 'l1', a: 'a', b: 'b', agg: 'Eth1' }, { id: 'l2', a: 'a', b: 'b', agg: 'Eth1' }]).bridges.length, 0, '聚合组成员互为冗余');
  eq(U.spofAnalysis(mkN(['a', 'b']), [{ id: 'l1', a: 'a', b: 'b', agg: 'Eth1' }]).bridges.length, 1, '单成员聚合仍为关键链路');

  // 故障链路排除后重算
  sp = U.spofAnalysis(chainN, chainL, { exclude: new Set(['l1']) });
  ok(sp.points.length === 0 && sp.bridges.length === 1 && sp.bridges[0].linkId === 'l0', '排除故障链路后割点/割边重算');
  eq(U.spofAnalysis([], []).points.length, 0, '空图分析安全');
  eq(U.spofAnalysis(mkN(['a', 'b']), mkL([['a', 'b'], ['zz', 'b']])).bridges.length, 1, '悬空链路（端点不存在）忽略');

  // 设备故障影响：枢纽拆成两个并列区域（无存续主网络，全部计为失联）
  const dumbN = mkN(['a', 'b', 'c', 'd', 'e']);
  const dumbL = mkL([['a', 'b'], ['b', 'c'], ['c', 'd'], ['d', 'e']]);
  const imNode = U.failureImpact(dumbN, dumbL, 'node', 'c');
  ok(imNode.isSPOF && imNode.groups.length === 2, '设备影响：枢纽为单点，拆 2 区域');
  eq(imNode.isolatedCount, 4, '设备影响：并列最大区域全部计为失联');
  eq(imNode.survivorCount, 0, '设备影响：并列时无存续主网络');
  const flat = imNode.groups.reduce((s, g) => s.concat(g.nodeIds), []);
  ok(flat.includes('a') && flat.includes('e'), '设备影响：失联覆盖两侧');

  // 非对称：a-b-c-d 去掉 c → 主网络 {a,b} 存续、{d} 失联
  const imAsym = U.failureImpact(mkN(['a', 'b', 'c', 'd']), mkL([['a', 'b'], ['b', 'c'], ['c', 'd']]), 'node', 'c');
  ok(imAsym.isSPOF && imAsym.survivorCount === 2 && imAsym.isolatedCount === 1, '设备影响：非对称拆分存续/失联');
  ok(imAsym.groups[0].nodeIds.includes('d'), '设备影响：失联区域为 d');

  // 星形中心：拆成多个单台区域
  const imStar = U.failureImpact(mkN(['s', 'p', 'q', 'r']), mkL([['s', 'p'], ['s', 'q'], ['s', 'r']]), 'node', 's');
  ok(imStar.isSPOF && imStar.groups.length === 3 && imStar.isolatedCount === 3, '设备影响：星形中心拆 3 区域');

  // 环形无单点；预先不连通不误报
  ok(!U.failureImpact(mkN(['a', 'b', 'c']), mkL([['a', 'b'], ['b', 'c'], ['a', 'c']]), 'node', 'a').isSPOF, '设备影响：环形无单点');
  ok(!U.failureImpact(mkN(['a', 'b', 'x', 'y']), mkL([['a', 'b'], ['x', 'y']]), 'node', 'a').isSPOF, '设备影响：预先不连通不误报');
  ok(!U.failureImpact(chainN, chainL, 'node', 'zz').isSPOF, '设备影响：不存在设备返回非单点');

  // 链路故障影响：关键链路隔离较少一侧；冗余链路给最短绕行
  const imLink = U.failureImpact(chainN, chainL, 'link', 'l0');
  ok(!imLink.redundant && imLink.isolatedCount === 1 && imLink.isolated.includes('a'), '链路影响：链式为关键链路，隔离较少侧');
  const imRer = U.failureImpact(mkN(['a', 'b', 'c']), mkL([['a', 'b'], ['b', 'c'], ['a', 'c']]), 'link', 'l0');
  ok(imRer.redundant && imRer.reroute && imRer.reroute.linkIds.length === 2 && imRer.isolatedCount === 0, '链路影响：冗余绕行 2 跳');
  const imPar = U.failureImpact(mkN(['a', 'b']), mkL([['a', 'b'], ['a', 'b']]), 'link', 'l0');
  ok(imPar.redundant && imPar.reroute.linkIds.length === 1, '链路影响：平行链路互为冗余');
  ok(!U.failureImpact(chainN, chainL, 'link', 'l0', { exclude: new Set(['l1']) }).redundant, '链路影响：结合故障标记重算');
  eq(U.failureImpact(chainN, chainL, 'link', 'zz').redundant, null, '链路影响：不存在链路冗余为 null');
}

console.log('== 网段分析 ==');
{
  const mkN = (ids) => ids.map(i => ({ id: i, name: i.toUpperCase(), x: 0, y: 0, w: 160, h: 56 }));
  // 基本：一条 /30 链路 → 1 个网段、2 台设备、1 条链路、无异常
  const st1 = U.buildSubnetTable(
    mkN(['r1', 'net']),
    [{ id: 'l1', a: 'r1', b: 'net', aIf: 'GE0/0/0', aIp: '203.0.113.1', aMask: 30, bIf: 'eth0', bIp: '203.0.113.2', bMask: 30 }]
  );
  eq(st1.rows.length, 1, '网段分组：/30 链路归入一个网段');
  const r1 = st1.rows[0];
  eq(r1.cidr, '203.0.113.0/30', '网段 CIDR（按两端掩码位）');
  eq(r1.mask, '255.255.255.252', '网段点分掩码');
  eq(r1.used, 2, '已用 IP 数（去重）');
  eq(r1.usable, 2, '/30 可用容量');
  eq(r1.nodeIds.length, 2, '成员设备数');
  eq(r1.linkIds.length, 1, '成员链路数');
  eq(r1.srcIf, 2, '来源：接口地址 2 条');
  eq(r1.flags.length, 0, '/30 满配不误报异常');

  // 掩码缺省 /24；两端掩码不同 → 不同网段且区间相交（overlap）
  const st2 = U.buildSubnetTable(
    mkN(['a', 'b', 'c']),
    [
      { id: 'l1', a: 'a', b: 'b', aIp: '10.0.0.1', bIp: '10.0.0.2' },
      { id: 'l2', a: 'b', b: 'c', aIp: '10.0.0.9', aMask: 30, bIp: '10.0.0.10', bMask: 30 }
    ]
  );
  eq(st2.rows.length, 2, '不同掩码拆分不同网段');
  const c124 = st2.rows.find(r => r.cidr === '10.0.0.0/24');
  const c130 = st2.rows.find(r => r.cidr === '10.0.0.8/30');
  ok(!!c124 && !!c130, '缺省掩码 /24 与 /30 分别成组');
  ok(c124.flags.includes('overlap') && c130.flags.includes('overlap'), '子网区间相交 → 重叠异常');
  ok(c124.overlaps.includes('10.0.0.8/30') && c130.overlaps.includes('10.0.0.0/24'), '重叠网段互相列出');

  // SVI（VLAN 接口）来源与 VLAN 归属；SVI 掩码位生效
  const nSvi = mkN(['sw']);
  nSvi[0].vlans = [{ id: '10', ip: '192.168.10.1' }, { id: '20', ip: '10.10.0.1', mask: 16 }];
  const st3 = U.buildSubnetTable(nSvi, []);
  eq(st3.rows.length, 2, 'VLAN 接口各自成段');
  const sv1 = st3.rows.find(r => r.cidr === '192.168.10.0/24');
  const sv2 = st3.rows.find(r => r.cidr === '10.10.0.0/16');
  ok(!!sv1 && sv1.srcSvi === 1 && sv1.vlanIds.includes(10), 'SVI 归组并携带 VLAN 编号');
  ok(!!sv2 && sv2.bits === 16, 'SVI 掩码位生效（/16）');

  // 管理地址按 /24 归组（无掩码信息）
  const nMg = mkN(['r']);
  nMg[0].mgmt = '10.255.0.1';
  nMg[0].mgmts = ['10.255.1.1'];
  const st4 = U.buildSubnetTable(nMg, []);
  eq(st4.rows.length, 2, '多个管理地址分别归段');
  ok(st4.rows.every(r => r.srcMgmt === 1 && r.srcIf === 0), '来源标记：管理');

  // 接口 VLAN 表达式（10,20）计入网段 VLAN；非法 IP 忽略；空输入安全
  const st5 = U.buildSubnetTable(
    mkN(['a', 'b']),
    [
      { id: 'l1', a: 'a', b: 'b', aIp: '192.168.1.1', aVlan: '10,20', bIp: '192.168.1.2' },
      { id: 'l2', a: 'a', b: 'b', aIp: '不是IP', bIp: '' }
    ]
  );
  eq(st5.rows.length, 1, '非法/空 IP 不产生网段');
  ok(st5.rows[0].vlanIds.join(',') === '10,20', '接口 VLAN 表达式计入网段 VLAN');

  // 网段/广播地址误用（/30 内用 .0）与超容量
  const st6 = U.buildSubnetTable(
    mkN(['a', 'b', 'c']),
    [
      { id: 'l1', a: 'a', b: 'b', aIp: '192.168.0.1', bIp: '192.168.0.2', aMask: 30, bMask: 30 },
      { id: 'l2', a: 'b', b: 'c', aIp: '192.168.0.3', bIp: '', aMask: 30 }
    ]
  );
  ok(st6.rows[0].flags.includes('netbc'), '误用广播地址 → netbc');
  ok(st6.rows[0].flags.includes('overcap'), '/30 用 3 个 IP → 超容量');
  eq(st6.rows[0].used, 3, '超容量时已用计数正确');

  // 排序：按网段地址数值升序（10.0.2.0 应排在 10.0.10.0 前，字符串序会排错）
  const ips = ['10.0.10.1', '10.0.2.1', '10.0.1.1'];
  const ls = ips.map((ip, i) => ({ id: 'l' + i, a: 'x' + i, b: 'y' + i, aIp: ip, bIp: '' }));
  const st7 = U.buildSubnetTable(mkN(['x0', 'y0', 'x1', 'y1', 'x2', 'y2']), ls);
  eq(st7.rows.map(r => r.cidr).join('|'), '10.0.1.0/24|10.0.2.0/24|10.0.10.0/24', '网段按数值序排列');

  // stats 汇总
  ok(st2.stats.subnetCount === 2 && st2.stats.ipCount === 4 && st2.stats.overlap === 2, 'stats 汇总计数');
  eq(U.buildSubnetTable([], []).rows.length, 0, '空输入安全');
}

console.log('== 链路聚合标记 ==');
{
  // 标注第三行携带聚合组名（画布/PDF/VSDX 共用 labelLines）
  const aggLines = U.labelLines({ aIf: 'G0', aIp: '10.0.0.1', bIf: 'G1', bIp: '10.0.0.2', agg: 'Eth-Trunk1' });
  eq(aggLines.length, 3, '聚合链路标注 3 行');
  ok(aggLines[2].includes('Eth-Trunk1'), '标注第三行为聚合组名');
  eq(U.labelLines({}).length, 0, '无接口无聚合不产生标注行');
  eq(U.labelLines({ aIf: 'G0', bIf: 'G1' }).length, 2, '仅有接口时标注 2 行');
  // 工程清洗保留聚合组（限长 32）
  const sg = U.sanitizeGraph(
    [{ id: 'n1', name: 'A', x: 0, y: 0, w: 160, h: 56 }, { id: 'n2', name: 'B', x: 0, y: 0, w: 160, h: 56 }],
    [{ id: 'l1', a: 'n1', b: 'n2', agg: '  Eth-Trunk1  ' },
     { id: 'l2', a: 'n1', b: 'n2', agg: 'x'.repeat(40) }]);
  eq(sg.links[0].agg, 'Eth-Trunk1', 'sanitizeGraph 保留聚合组名');
  eq(sg.links[1].agg.length, 32, '聚合组名限长 32');
  // CSV 回环：聚合组列导出后可再导入
  const rt = M.textToGraph(U.buildCSV(M.graphToTableRows(
    [{ id: 'n1', name: 'A', x: 0, y: 0, w: 160, h: 56 }, { id: 'n2', name: 'B', x: 0, y: 0, w: 160, h: 56 }],
    [{ id: 'l1', a: 'n1', b: 'n2', aIf: 'G0', bIf: 'G1', agg: 'Eth-Trunk1', bw: 1000 }])));
  eq(rt.links.length, 1, '聚合回环：链路数不变');
  eq(rt.links[0].agg, 'Eth-Trunk1', '聚合组经 CSV 导出再导入不丢失');
  // 表头映射：聚合组列
  eq(M.mapHeader('聚合组'), 'agg', '表头映射：聚合组');
  eq(M.mapHeader('Eth-Trunk'), 'agg', '表头映射：Eth-Trunk');
  // 校验：同名聚合组的平行链路不再提示；部分标记仍提示
  const vNodes = [
    { id: 'n1', name: 'A', x: 0, y: 0, w: 160, h: 56 },
    { id: 'n2', name: 'B', x: 0, y: 0, w: 160, h: 56 }
  ];
  const mkL = (id, agg) => ({ id, a: 'n1', b: 'n2', aIf: 'G' + id, bIf: 'H' + id, agg });
  const okAgg = M.validateTopology(vNodes, [mkL('l1', 'Eth-Trunk1'), mkL('l2', 'Eth-Trunk1')]);
  ok(!okAgg.some(i => i.kind === 'multi'), '同名聚合组平行链路不提示');
  const partAgg = M.validateTopology(vNodes, [mkL('l1', 'Eth-Trunk1'), mkL('l2', '')]);
  ok(partAgg.some(i => i.kind === 'multi') && partAgg.find(i => i.kind === 'multi').msg.includes('统一聚合组名'), '部分标记聚合仍提示（附提示语）');
  const diffAgg = M.validateTopology(vNodes, [mkL('l1', 'Eth-Trunk1'), mkL('l2', 'Eth-Trunk2')]);
  ok(diffAgg.some(i => i.kind === 'multi'), '不同聚合组名的平行链路仍提示');
  // 最宽路径：聚合成员带宽相加
  const pNodes = [
    { id: 'n1', name: 'A', x: 0, y: 0, w: 160, h: 56 },
    { id: 'n2', name: 'B', x: 0, y: 0, w: 160, h: 56 },
    { id: 'n3', name: 'C', x: 0, y: 0, w: 160, h: 56 }
  ];
  const aggLs = [
    { id: 'l1', a: 'n1', b: 'n2', bw: 1000, agg: 'AGG1' },
    { id: 'l2', a: 'n1', b: 'n2', bw: 1000, agg: 'AGG1' },
    { id: 'l3', a: 'n1', b: 'n2', bw: 10000 },            // 未标记聚合：独立参与
    { id: 'l4', a: 'n2', b: 'n3', bw: 2000, agg: 'AGG2' },
    { id: 'l5', a: 'n2', b: 'n3', bw: 2000, agg: 'AGG2' }
  ];
  const bp1 = U.bestPath(pNodes, aggLs, 'n1', 'n3');
  ok(bp1 && bp1.bottleneck === 4000, '聚合带宽相加（2×2G=4G 瓶颈）');
  ok(bp1 && bp1.linkIds.sort().join(',') === 'l3,l4,l5', '路径高亮含独立链路与全部聚合成员');
  // 成员标记故障：聚合容量减去故障成员（AGG2 是 n2→n3 唯一路径）
  const bp2 = U.bestPath(pNodes, aggLs, 'n2', 'n3');
  ok(bp2 && bp2.bottleneck === 4000, '聚合两条成员时瓶颈 4G');
  const bp3 = U.bestPath(pNodes, aggLs, 'n2', 'n3', { exclude: new Set(['l4']) });
  ok(bp3 && bp3.bottleneck === 2000 && bp3.linkIds.join(',') === 'l5', '聚合成员故障后容量降为剩余成员（2G）');
  const bp4 = U.bestPath(pNodes, aggLs, 'n2', 'n3', { exclude: new Set(['l4', 'l5']) });
  ok(bp4 === null, '聚合成员全部故障则该链路不可用');
  // 未标记聚合的平行链路不合并（旧行为）：n1→n2 直连瓶颈 = max(AGG1 2G, 独立 10G)
  const bp5 = U.bestPath(pNodes, aggLs, 'n1', 'n2');
  ok(bp5 && bp5.bottleneck === 10000, '平行独立链路不与聚合组合并（取最大瓶颈）');
}


console.log('== 子网分组 ==');
{
  eq(U.subnetOf('10.255.0.1'), '10.255.0.0/24', '子网计算 /24');
  eq(U.subnetOf('10.255.0.1', 16), '10.255.0.0/16', '子网计算 /16');
  ok(U.subnetOf('not-an-ip') === null && U.ipv4ToInt('999.1.1.1') === null, '非法 IP 返回 null');
  const gS = M.textToGraph(M.SAMPLE_CSV);
  for (const n of gS.nodes) {
    n.w = U.nodeWidthForName(n.name);
    n.h = U.nodeHeightFor(n);
    n.x = 0; n.y = 0;
  }
  // 手工摆位，避免布局随机性影响分组结果（分组只依赖 IP）
  gS.nodes.forEach((n, i) => { n.x = i * 200; n.y = i * 150; });
  const grps = U.subnetGroups(gS.nodes, gS.links, {});
  const keys = grps.map(g => g.key).sort();
  ok(keys.length === 3 && keys[0] === '10.0.0.0/24' && keys[1] === '192.168.1.0/24' && keys[2] === '203.0.113.0/24',
    '示例拓扑按接口 IP 归为 3 个网段（' + keys.join(',') + '）');
  const core = grps.find(g => g.key === '10.0.0.0/24');
  const access = grps.find(g => g.key === '192.168.1.0/24');
  ok(core && core.nodeIds.length === 3, '核心网段 3 台设备（R1/SW1/FW1）');
  ok(access && access.nodeIds.length === 5, '接入网段 5 台设备（SW2/FS1/DB1/PC1/PC2）');
  ok(core && typeof core.x === 'number' && core.w > 0 && core.h > 0 && core.color, '分组含可绘制区域与配色');
  const named = U.subnetGroups(gS.nodes, gS.links, { '10.0.0.0/24': '核心区' });
  ok(named.find(g => g.key === '10.0.0.0/24').name.includes('核心区'), '子网分组支持自定义命名');
  // 无 IP 设备不归组
  const iso = { nodes: [{ id: 'x', name: 'X', x: 0, y: 0, w: 100, h: 50 }], links: [] };
  ok(U.subnetGroups(iso.nodes, iso.links, {}).length === 0, '无 IP 设备不产生分组');
}


};

if (require.main === module) {
  module.exports()
    .then(() => process.exit(H.finish() ? 1 : 0))
    .catch((err) => { console.error(err); process.exit(1); });
}
