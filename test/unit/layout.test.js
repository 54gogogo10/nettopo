// @ts-check
/* NetTopo 分域测试：布局、几何与标注排序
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
  // 布局/几何用例复用的基础图（与 core-model 中的示例同源）
  const g1 = M.textToGraph(M.SAMPLE_CSV);
  const table = M.graphToTableRows(g1.nodes, g1.links);
  const g2 = M.textToGraph(U.buildCSV(table));
  const nameOf = (g, id) => g.nodes.find(n => n.id === id).name;
  // 性能用例会调用 VSDX 导出，单独运行时需要先把 vsdx.js 载入共享沙箱
  if (!sandbox.TopoVsdx) vmx.runInContext(fs.readFileSync(path.join(root, 'js', 'vsdx.js'), 'utf8'), sandbox, { filename: 'vsdx.js' });

console.log('== 加载防重合（separateOverlaps） ==');
{
  const overlap = (p, q) => p.x < q.x + q.w && q.x < p.x + p.w && p.y < q.y + q.h && q.y < p.y + p.h;
  // 完全重合的多节点 → 推开后两两不重叠
  const ns = [
    { id: 'a', name: 'A', x: 100, y: 100, w: 160, h: 56 },
    { id: 'b', name: 'B', x: 100, y: 100, w: 160, h: 56 },
    { id: 'c', name: 'C', x: 100, y: 100, w: 160, h: 56 }
  ];
  Layout.separateOverlaps(ns);
  ok(!overlap(ns[0], ns[1]) && !overlap(ns[0], ns[2]) && !overlap(ns[1], ns[2]), '重合节点被推开（两两不重叠）');
  ok(Number.isFinite(ns[0].x) && Number.isFinite(ns[2].y), '分离后坐标有限');
  // 已分离布局 no-op（坐标不变）
  const sep = [
    { id: 'a', name: 'A', x: 0, y: 0, w: 160, h: 56 },
    { id: 'b', name: 'B', x: 400, y: 300, w: 160, h: 56 }
  ];
  const before = JSON.stringify(sep.map(n => [n.x, n.y]));
  Layout.separateOverlaps(sep);
  ok(JSON.stringify(sep.map(n => [n.x, n.y])) === before, '已分离布局不移动（no-op）');
  // 空数组 / 单节点安全
  eq(Layout.separateOverlaps([]).length, 0, '空数组安全');
  const one = [{ id: 'a', name: 'A', x: 5, y: 5, w: 160, h: 56 }];
  Layout.separateOverlaps(one);
  ok(one[0].x === 5 && one[0].y === 5, '单节点不移动');
  // 大图保护：超过阈值（与 simulate 的 heavy 口径一致）跳过 O(n²) 分离，坐标原样返回
  const big = Array.from({ length: 2600 }, (_, i) => ({ id: 'n' + i, x: 100, y: 100, w: 160, h: 56 }));
  const bigBefore = JSON.stringify(big.map(n => [n.x, n.y]));
  Layout.separateOverlaps(big);
  ok(JSON.stringify(big.map(n => [n.x, n.y])) === bigBefore, '超大工程（>2500 节点）跳过分离不阻塞加载');
}

console.log('== 布局预设 ==');
{
  const ns = [
    { id: 'n1', name: 'R1', type: 'router', x: 0, y: 0, w: 160, h: 56 },
    { id: 'n2', name: 'SW1', type: 'switch', x: 0, y: 0, w: 160, h: 56 },
    { id: 'n3', name: 'FW1', type: 'firewall', x: 0, y: 0, w: 160, h: 56 },
    { id: 'n4', name: 'PC1', type: 'pc', x: 0, y: 0, w: 160, h: 56 }
  ];
  Layout.ringLayout(ns, { cx: 0, cy: 0 });
  ok(ns.every(n => Number.isFinite(n.x) && Number.isFinite(n.y)), '环形布局坐标有限');
  const ringR = ns.map(n => Math.hypot(n.x + n.w / 2, n.y + n.h / 2));
  ok(Math.max(...ringR) - Math.min(...ringR) < 1, '环形布局半径一致');
  Layout.gridLayout(ns, { cx: 0, cy: 0 });
  ok(ns.every(n => Number.isFinite(n.x) && Number.isFinite(n.y)), '网格布局坐标有限');
  Layout.layerLayout(ns, { cx: 0, cy: 0 });
  ok(ns.every(n => Number.isFinite(n.x) && Number.isFinite(n.y)), '分层布局坐标有限');
  const r = ns.find(n => n.name === 'R1'), pc = ns.find(n => n.name === 'PC1');
  ok(r && pc && pc.y > r.y, '分层布局按类型分行（终端在路由器下方）');
}

console.log('== 表格坐标回环 ==');
{
  const g = M.textToGraph(M.SAMPLE_CSV);
  for (const n of g.nodes) { n.x = Math.round((Math.random() * 2000 - 1000) * 10) / 10; n.y = Math.round((Math.random() * 1000 - 500) * 10) / 10; }
  const table = M.graphToTableRows(g.nodes, g.links);
  ok(table[0].includes('源设备X') && table[0].includes('目标设备Y'), '导出表头含坐标列');
  const g2 = M.textToGraph(U.buildCSV(table));
  const nameOf = (gg, id) => gg.nodes.find(n => n.id === id).name;
  const posOk = g2.nodes.every(n2 => {
    const n1 = g.nodes.find(x => x.name === n2.name);
    return n1 && Math.abs(n1.x - n2.x) < 0.5 && Math.abs(n1.y - n2.y) < 0.5;
  });
  ok(posOk, '导入后坐标还原');
  // 回归：坐标解析不得剔除非数字字符后拼接（"1e2" 曾误解析为 12）
  const gSci = M.textToGraph('源设备,目标设备,源设备X,源设备Y,目标设备X,目标设备Y\nR1,SW1,1e2,5,3,4');
  const nSci = gSci.nodes.find(n => n.name === 'R1');
  ok(nSci && nSci.x === 100, '科学计数法坐标解析（1e2=100）');
}

console.log('== linkGeom（平行链路偏移） ==');
const nodes2 = [
  { id: 'n1', name: 'A', type: 'router', x: 0, y: 0, w: 160, h: 56 },
  { id: 'n2', name: 'B', type: 'switch', x: 400, y: 0, w: 160, h: 56 }
];
const links2 = [
  { id: 'l1', a: 'n1', b: 'n2', aIf: 'G0', aIp: '1.1.1.1', bIf: 'G1', bIp: '1.1.1.2', bw: '', note: '' },
  { id: 'l2', a: 'n1', b: 'n2', aIf: 'G2', aIp: '1.1.1.3', bIf: 'G3', bIp: '1.1.1.4', bw: '', note: '' }
];
const geom = U.linkGeom(nodes2, links2);
ok(Math.abs(geom.l1.y1 - geom.l2.y1) >= 14, '平行链路垂直偏移');
ok(geom.l1.labelA.text.includes('G0') && geom.l1.labelA.text.includes('1.1.1.1'), '标签含接口与 IP');
ok(geom.l1.labelA.anchor === 'start' && geom.l1.labelB.anchor === 'end', '标签锚点方向');
const lx = geom.l1.x1, rx = geom.l1.x2;
ok(lx > 158 && lx < 162, 'A 端锚点在边框上（x=' + lx + '）');

console.log('== 标注行按设备上下方位排序（orderLabelLines） ==');
{
  const upA = { id: 'A', x: 0, y: 0, w: 160, h: 56 };   // A 在上
  const downB = { id: 'B', x: 0, y: 300, w: 160, h: 56 }; // B 在下
  const lines = ['G0  1.1.1.1', 'G1  1.1.1.2'];          // [a端行, b端行]；渲染 index0 在下
  // A 在上、B 在下：A 行排上方、B 行排下方（swap）
  const ab = U.orderLabelLines(lines, upA, downB);
  ok(ab[0] === 'G1  1.1.1.2' && ab[1] === 'G0  1.1.1.1', 'A 在上：A 行在上、B 行在下方（' + ab.join(' | ') + '）');
  // A 在下、B 在上：A 行排下方（保持默认，a 行在 index0）
  const ba = U.orderLabelLines(lines, downB, upA);
  ok(ba[0] === 'G0  1.1.1.1' && ba[1] === 'G1  1.1.1.2', 'A 在下：A 行在下方、B 行在上方（' + ba.join(' | ') + '）');
  // 水平等高（y 相同）：不交换
  const levelA = { id: 'A', x: 0, y: 100, w: 160, h: 56 };
  const levelB = { id: 'B', x: 400, y: 100, w: 160, h: 56 };
  ok(U.orderLabelLines(lines, levelA, levelB)[0] === lines[0], '水平等高：保持默认顺序');
  // 单行 / 缺节点：原样返回
  ok(U.orderLabelLines(['only'], upA, downB)[0] === 'only', '单行标注不排序');
  ok(U.orderLabelLines(lines, null, downB) === lines && U.orderLabelLines(lines, upA, undefined) === lines, '缺节点不排序');
}


console.log('== 故障链路 / 三层布局 ==');
{
  // 故障链路：双链路全排除后不可达
  const pOK = U.bestPath(nodes2, links2, 'n1', 'n2', {});
  ok(pOK && pOK.linkIds.length >= 1, '双链路可达');
  const pDown = U.bestPath(nodes2, links2, 'n1', 'n2', { exclude: new Set(['l1', 'l2']) });
  ok(pDown === null, '全部链路故障后不可达（bestPath 排除故障链路）');
  // 三层布局：核心行在最上（y 最小），接入行在最下
  const gT = M.textToGraph(M.SAMPLE_CSV);
  for (const n of gT.nodes) { n.w = U.nodeWidthForName(n.name); n.h = U.nodeHeightFor(n); n.x = 0; n.y = 0; }
  Layout.tierLayout(gT.nodes, { cx: 0, cy: 0 });
  const byName = {};
  for (const n of gT.nodes) byName[n.name] = n;
  ok(byName['核心路由器R1'].y < byName['核心交换机SW1'].y, '三层布局：核心层在汇聚层上方');
  ok(byName['核心交换机SW1'].y < byName['办公PC1'].y, '三层布局：汇聚层在接入层上方');
  const ys = new Set(gT.nodes.map(n => Math.round(n.y)));
  ok(ys.size <= 3, '三层布局最多 3 行（实际 ' + ys.size + '）');
}


console.log('== 力导向布局（原样） / 拓扑分层布局（最少交叉） ==');
{
  const gX = M.textToGraph(M.SAMPLE_CSV);
  for (const n of gX.nodes) { n.w = U.nodeWidthForName(n.name); n.h = U.nodeHeightFor(n); n.x = 0; n.y = 0; }
  Layout.layoutNow(gX.nodes, gX.links, 320); // 纯力导向（不自动套分层）
  ok(gX.nodes.every(n => Number.isFinite(n.x) && Number.isFinite(n.y)), '力导向布局坐标有效');
  const cForce = U.countCrossings(gX.nodes, gX.links);
  ok(typeof cForce === 'number' && cForce >= 0, '连线交叉计数可用（力导向 ' + cForce + '）');
  // 手动拓扑分层布局：交叉数应不高于力导向，且接近 0
  Layout.layerTopoLayout(gX.nodes, gX.links, {});
  ok(gX.nodes.every(n => Number.isFinite(n.x) && Number.isFinite(n.y)), '拓扑分层布局坐标有效');
  const cLayered = U.countCrossings(gX.nodes, gX.links);
  ok(cLayered <= cForce && cLayered <= 2, '拓扑分层布局交叉数 ≤ 力导向（' + cForce + ' → ' + cLayered + '）');
  // 大型拓扑
  const gBig = M.textToGraph('源设备,源接口,源IP,目标设备,目标接口,目标IP\n' +
    Array.from({ length: 30 }, (_, i) => `R${i % 5},G0,10.0.0.${i + 1},S${i % 10},G1,10.0.1.${i + 1}`).join('\n'));
  for (const n of gBig.nodes) { n.w = U.nodeWidthForName(n.name); n.h = U.nodeHeightFor(n); n.x = 0; n.y = 0; }
  Layout.layoutNow(gBig.nodes, gBig.links, 200);
  const cfBig = U.countCrossings(gBig.nodes, gBig.links);
  Layout.layerTopoLayout(gBig.nodes, gBig.links, {});
  const clBig = U.countCrossings(gBig.nodes, gBig.links);
  ok(clBig <= cfBig && clBig <= 40, '大拓扑分层布局交叉数不增（' + cfBig + ' → ' + clBig + '，边数 ' + gBig.links.length + '）');
}

console.log('== 性能：复杂拓扑（核心-汇聚-接入-终端 分层网络） ==');
{
  const ms = (fn) => { const s = Date.now(); const r = fn(); return [Date.now() - s, r]; };
  // 生成拓扑：4 核心路由 + 16 汇聚交换 + 64 接入交换 + 320 终端
  const nodes = [];
  const links = [];
  let seq = 0;
  const ip = (base, k) => { const p = base.split('.'); p[3] = String((Number(p[3]) + k) % 250 + 1); return p.join('.'); };
  const addNode = (name, type, mgmt) => { const n = { id: 'n' + (++seq), name, type, mgmt, note: '', x: 0, y: 0, w: 160, h: 56 }; nodes.push(n); return n; };
  const addLink = (a, b, i, sub) => {
    links.push({ id: 'l' + links.length, a: a.id, b: b.id,
      aIf: 'GE0/0/' + (i % 8), aIp: ip(sub, i), bIf: 'GE1/0/' + (i % 8), bIp: ip(sub, i + 1),
      bw: [100, 1000, 10000][i % 3], note: '' });
  };
  const cores = [];
  for (let i = 1; i <= 4; i++) cores.push(addNode('核心路由器R' + i, 'router', '10.255.0.' + i));
  for (let i = 0; i < cores.length; i++) for (let j = i + 1; j < cores.length; j++) addLink(cores[i], cores[j], i * 10 + j, '10.0.0.0');
  const dists = [];
  for (let i = 1; i <= 16; i++) dists.push(addNode('汇聚交换机DS' + i, 'switch', '10.255.0.' + (i + 10)));
  for (let i = 0; i < dists.length; i++) { addLink(dists[i], cores[i % cores.length], i, '10.1.' + i + '.0'); addLink(dists[i], cores[(i + 1) % cores.length], i + 100, '10.1.' + i + '.0'); }
  const accs = [];
  for (let i = 1; i <= 64; i++) accs.push(addNode('接入交换机AS' + i, 'switch', '10.255.0.' + (i + 30)));
  for (let i = 0; i < accs.length; i++) { addLink(accs[i], dists[i % dists.length], i, '10.2.' + i + '.0'); addLink(accs[i], dists[(i + 3) % dists.length], i + 200, '10.2.' + i + '.0'); }
  for (let i = 1; i <= 320; i++) { const pc = addNode('办公PC' + i, 'pc', ''); addLink(pc, accs[(i - 1) % accs.length], i, '192.168.' + ((i - 1) % accs.length) + '.0'); }
  for (const n of nodes) { n.w = U.nodeWidthForName(n.name); n.h = U.nodeHeightFor(n); }
  ok(nodes.length >= 300 && links.length >= 400, '复杂拓扑生成（' + nodes.length + ' 设备 / ' + links.length + ' 链路）');

  let t, r;
  const report = [];
  // CI 共享 runner 慢且受邻机噪声影响（本地 3.4s 的力导向布局在 windows runner 上可达 13.6s）：
  // 时序断言只用于拦截灾难性性能回归，按环境放宽预算倍数，本地保持原始严格预算
  const CI_FACTOR = process.env.GITHUB_ACTIONS === 'true' ? 4 : 1;
  const measure = (label, fn, minOk, okLabel, budget) => {
    const s = Date.now();
    let val;
    try { val = fn(); } catch (e) { ok(false, label + ' 执行异常：' + e.message); return; }
    const cost = Date.now() - s;
    report.push(label + ' ' + cost + 'ms');
    ok(minOk(val), label + ' 结果有效（' + cost + 'ms）');
    if (budget != null) ok(cost < budget * CI_FACTOR, label + ' 耗时 < ' + (budget * CI_FACTOR) + 'ms（实际 ' + cost + 'ms）' + (CI_FACTOR > 1 ? '（CI 共享 runner 预算放宽 ×4）' : ''));
  };

  measure('子网分组', () => U.subnetGroups(nodes, links, {}), (v) => Array.isArray(v) && v.length >= 60, null, 5000);
  measure('拓扑校验', () => M.validateTopology(nodes, links), (v) => Array.isArray(v), null, 10000);
  measure('路径分析(最宽路径)', () => U.bestPath(nodes, links, nodes[0].id, nodes[nodes.length - 1].id), (v) => v && v.nodeIds.length >= 5, null, 3000);
  measure('IP 规划', () => U.ipPlan(nodes, links), (v) => v && v.rows.length >= 900, null, 5000);
  measure('配置生成(路由+VLAN)', () => U.generateConfigs(nodes, links, 'huawei', { routes: true, vlan: true }), (v) => typeof v === 'string' && v.length > 10000, null, 5000);
  measure('连线几何', () => U.linkGeom(nodes, links), (v) => !!v && !!v[links[0].id], null, 5000);
  measure('力导向布局(80步)', () => Layout.layoutNow(nodes, links, 80), (v) => nodes.every(n => Number.isFinite(n.x) && Number.isFinite(n.y)), null, 12000);
  measure('VSDX 导出', () => sandbox.TopoVsdx.buildVSDX({ nodes, links }, {}), (v) => v instanceof Uint8Array && v.length > 100000, null, 6000);
  measure('PDF/SVG 导出', () => sandbox.TopoPdf.buildSvgImage({ nodes, links }, {}), (v) => typeof v === 'string' && v.includes('</svg>'), null, 6000);

  console.log('性能耗时明细：' + report.join(' | '));
}

console.log('== 回归：大图布局钳制（>2500 节点跳过 O(n²) 斥力/碰撞分离） ==');
{
  // 10000 节点：修复前单步斥力约 5000 万次运算会明显卡顿；修复后 O(n)，单步应在毫秒级
  const big = [];
  for (let i = 0; i < 10000; i++) big.push({ id: 'n' + i, name: 'N' + i, x: 0, y: 0, w: 60, h: 40 });
  const sim = Layout.simulate(big, [], { steps: 10 });
  ok(!!sim, '大图 simulate 正常创建');
  const t0 = Date.now();
  let e = 0;
  for (let k = 0; k < 10; k++) e = sim.step();
  const dt = Date.now() - t0;
  ok(Number.isFinite(e) && dt < 500, '大图单步 10 次 < 500ms（实际 ' + dt + 'ms，跳过 O(n²) 斥力）');
  // 常规小图不受影响：布局仍正常收敛
  const small = [
    { id: 'n1', name: 'A', x: 0, y: 0, w: 60, h: 40 },
    { id: 'n2', name: 'B', x: 0, y: 0, w: 60, h: 40 },
    { id: 'n3', name: 'C', x: 0, y: 0, w: 60, h: 40 }
  ];
  const sim2 = Layout.simulate(small, [{ id: 'l1', a: 'n1', b: 'n2' }], { steps: 50 });
  const p0 = sim2.step();
  ok(Number.isFinite(p0), '小图步进正常');
}


};

if (require.main === module) {
  module.exports()
    .then(() => process.exit(H.finish() ? 1 : 0))
    .catch((err) => { console.error(err); process.exit(1); });
}
