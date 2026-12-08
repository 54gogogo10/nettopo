// @ts-check
/* NetTopo 分域测试：配置生成、VSDX/PDF 与打包回归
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
  // 导出用例复用的两节点两链路图
  const nodes2 = [
    { id: 'n1', name: 'A', type: 'router', x: 0, y: 0, w: 160, h: 56 },
    { id: 'n2', name: 'B', type: 'switch', x: 400, y: 0, w: 160, h: 56 }
  ];
  const links2 = [
    { id: 'l1', a: 'n1', b: 'n2', aIf: 'G0', aIp: '1.1.1.1', bIf: 'G1', bIp: '1.1.1.2', bw: '', note: '' },
    { id: 'l2', a: 'n1', b: 'n2', aIf: 'G2', aIp: '1.1.1.3', bIf: 'G3', bIp: '1.1.1.4', bw: '', note: '' }
  ];

console.log('== 设备配置生成 / IP 规划 ==');
{
  const gC = M.textToGraph('源设备,源接口,源IP,目标设备,目标接口,目标IP,带宽\nR1,GE0/0/1,10.0.0.1,SW1,GE1/0/1,10.0.0.2,1000');
  for (const n of gC.nodes) { n.w = U.nodeWidthForName(n.name); n.h = U.nodeHeightFor(n); n.x = 0; n.y = 0; }
  const hw = U.generateConfigs(gC.nodes, gC.links, 'huawei');
  ok(hw.includes('interface GE0/0/1') && hw.includes('ip address 10.0.0.1 255.255.255.0') && hw.includes('description -> SW1:GE1/0/1'), '华为配置含接口/IP/对端描述');
  const cisco = U.generateConfigs(gC.nodes, gC.links, 'cisco');
  ok(cisco.includes('!') && cisco.includes('no shutdown') && !hw.includes('no shutdown'), '思科配置含 ! 与 no shutdown，华为不含');
  // 设备子集：仅生成选中设备，且对端名从全量解析
  {
    const subset = new Set(gC.nodes.filter(n => n.name === 'R1').map(n => n.id));
    const cs = U.generateConfigs(gC.nodes, gC.links, 'huawei', { only: subset });
    ok(cs.includes('interface GE0/0/1') && cs.includes('description -> SW1:GE1/0/1'), '配置生成：设备子集含对端引用（' + cs.split('\n').filter(l => l.includes('description')).join(';') + '）');
    ok(!cs.includes('interface GE1/0/1'), '配置生成：子集不含未选设备的接口');
    const empty = U.generateConfigs(gC.nodes, gC.links, 'huawei', { only: new Set() });
    ok(empty === '', '配置生成：空子集返回空');
  }
  // 设备级厂家：n.vendor 覆盖全局 vendor（在「编辑设备」中设置）
  {
    const gV = M.textToGraph('源设备,源接口,源IP,目标设备,目标接口,目标IP\nR1,GE0/0/1,10.0.0.1,SW1,GE1/0/1,10.0.0.2');
    for (const n of gV.nodes) { n.w = U.nodeWidthForName(n.name); n.h = U.nodeHeightFor(n); n.x = 0; n.y = 0; }
    gV.nodes.find(n => n.name === 'R1').vendor = 'cisco';
    const cv = U.generateConfigs(gV.nodes, gV.links, 'huawei');
    const r1Idx = cv.indexOf('! R1'), sw1Idx = cv.indexOf('# SW1');
    const r1sec = r1Idx >= 0 && sw1Idx > r1Idx ? cv.slice(r1Idx, sw1Idx) : '';
    const sw1sec = sw1Idx >= 0 ? cv.slice(sw1Idx) : '';
    ok(r1sec.includes('no shutdown'), '设备级厂家：R1 用思科风格（no shutdown）');
    ok(sw1sec.includes('interface GE1/0/1') && !sw1sec.includes('no shutdown'), '设备级厂家：SW1 无 vendor 时用全局华为风格');
    gV.nodes.find(n => n.name === 'R1').vendor = 'not-exist';
    const cv2 = U.generateConfigs(gV.nodes, gV.links, 'huawei');
    const r1b = cv2.indexOf('# R1');
    ok(r1b >= 0 && !cv2.slice(r1b).includes('no shutdown'), '设备级厂家：无效 key 回退全局风格');
  }
  const plan = U.ipPlan(gC.nodes, gC.links);
  ok(plan.rows.length >= 2 && plan.rows.some(r => r.IP === '10.0.0.1' && r.网段 === '10.0.0.0/24'), 'IP 规划含接口行与网段');
  ok(plan.rows.some(r => r.IP === '10.0.0.1' && r.对端IP === '10.0.0.2'), 'IP 规划含对端接口 IP');
  ok(plan.rows.every(r => '对端IP' in r), 'IP 规划每行都有对端IP 字段（管理行为空）');
  ok(plan.subnets.length >= 1 && plan.subnets[0].cidr === '10.0.0.0/24', 'IP 规划子网统计');
  // 按设备分组：同一设备的行必须连续（Excel 合并设备名列的前提）
  {
    const gD = M.textToGraph('源设备,源接口,源IP,目标设备,目标接口,目标IP\nR1,GE0/0/1,10.0.0.1,SW1,GE1/0/1,10.0.0.2\nR1,GE0/0/2,10.0.0.9,FW1,eth0,10.0.0.10\nSW1,GE1/0/2,172.16.0.1,FW1,eth1,172.16.0.2');
    const pD = U.ipPlan(gD.nodes, gD.links);
    const names = pD.rows.map(r => r.设备);
    const seen = new Set();
    let prev = null;
    let grouped = true;
    for (const nm of names) {
      if (nm !== prev) { // 新的一组开始
        if (seen.has(nm)) { grouped = false; break; } // 该设备之前已出现过 => 未连续分组
        seen.add(nm);
        prev = nm;
      }
    }
    ok(grouped, 'IP 规划按设备分组（' + names.join(',') + '）');
    const merges = U.deviceMergeRanges(pD.rows);
    const single = merges.filter(m => (m.e.r - m.s.r + 1) === 1);
    ok(merges.length >= 1 && single.length === 0, '设备名列合并区间正确（' + JSON.stringify(merges) + '）');
  }
}

console.log('== IP 改段 / 对齐 / 设计报告 ==');
{
  eq(U.renumberIp('192.168.1.5', '192.168.1.0/24', '172.20.1.0/24'), '172.20.1.5', 'IP 改段保留主机位');
  eq(U.renumberIp('192.168.2.9', '192.168.1.0/24', '172.20.1.0/24'), '192.168.2.9', '不在原网段的 IP 不变');
  eq(U.renumberIp('10.0.0.1', '10.0.0.0/24', '10.255.0.0/24'), '10.255.0.1', '管理网段改段');
  ok(U.cidrInfo('bad') === null && U.cidrInfo('1.2.3.4/33') === null, '非法 CIDR 返回 null');
  // 对齐
  const ns = [
    { id: 'a', x: 0, y: 10, w: 100, h: 50 },
    { id: 'b', x: 200, y: 10, w: 120, h: 50 },
    { id: 'c', x: 400, y: 10, w: 80, h: 50 }
  ];
  U.alignNodes(ns, 'left');
  ok(ns.every(n => n.x === 0), '左对齐后 x 相同');
  ns[0].x = 0; ns[1].x = 200; ns[2].x = 400; // 还原初始位置再测等距
  U.alignNodes(ns, 'hdist');
  ok(ns[0].x === 0 && ns[1].x === 190 && ns[2].x === 400, '水平等距（0/190/400，间隔 90）');
  // 设计报告（不含设备配置片段）
  const gR = M.textToGraph(M.SAMPLE_CSV);
  for (const n of gR.nodes) { n.w = U.nodeWidthForName(n.name); n.h = U.nodeHeightFor(n); n.x = 0; n.y = 0; }
  const rep = U.buildReportHtml(gR.nodes, gR.links);
  ok(rep.includes('设备清单') && rep.includes('IP 规划') && rep.includes('子网统计') && rep.includes('链路明细'), '设计报告含核心章节');
  ok(rep.includes('rowspan='), '设计报告 IP 规划设备名列合并（rowspan）');
  ok(!rep.includes('设备配置') && !rep.includes('<pre>'), '设计报告不再附加设备配置内容');
  ok(rep.startsWith('<!DOCTYPE html>') && rep.includes('</html>'), '设计报告为完整 HTML');
}

console.log('== 自定义配置模板 / 对比 / 重命名 ==');
{
  // 自定义模板：占位符替换
  const gT2 = M.textToGraph('源设备,源接口,源IP,目标设备,目标接口,目标IP,带宽,管理地址\n核心路由器R1,GE0/0/1,10.0.0.1,核心交换机SW1,GE1/0/1,10.0.0.2,1000,10.255.0.1\n核心交换机SW1,GE1/0/2,192.168.1.1,办公PC1,eth0,192.168.1.10,,10.255.0.2');
  for (const n of gT2.nodes) { n.w = U.nodeWidthForName(n.name); n.h = U.nodeHeightFor(n); n.x = 0; n.y = 0; }
  const custom = { key: 'h3c', label: 'H3C', comment: '#', deviceHeader: '{comment} {name} ({type})', noIface: '# none', interface: ['interface {iface}', ' ip address {ip} 24', ' description to {peer}'], switchAccess: null, vlanLine: null, route: null };
  const c1 = U.generateConfigs(gT2.nodes, gT2.links, custom);
  ok(c1.includes('interface GE0/0/1') && c1.includes('ip address 10.0.0.1 24') && c1.includes('description to 核心交换机SW1'), '自定义模板按占位符生成');
  // 占位符覆盖核对：{peerIf} {comment} {name} {mask} {bw} 在接口行均可替换
  const cph = U.generateConfigs(gT2.nodes, gT2.links, {
    key: 'ph', label: 'PH', comment: 'C', deviceHeader: '{comment} {name} {mgmt} {type}',
    noIface: 'C none', interface: ['interface {iface}', ' peer={peerIf} mask={mask} bw={bw} c={comment} me={name}'],
    switchAccess: null, vlanLine: null, route: null
  });
  const ph = cph.split('\n');
  ok(ph.some(l => l === ' peer=GE1/0/1 mask=255.255.255.0 bw=1G c=C me=核心路由器R1'), '接口级占位符全部替换（peerIf/mask/bw/comment/name）');
  ok(ph.some(l => l === 'C 核心路由器R1 10.255.0.1 路由器'), '设备级占位符替换（comment/name/mgmt/type）');
  // 未知占位符原样保留
  const cunk = U.generateConfigs(gT2.nodes, gT2.links, { key: 'u', label: 'U', comment: '#', deviceHeader: '{unknown} {name}', noIface: '# n', interface: ['{foo}'], switchAccess: null, vlanLine: null, route: null });
  ok(cunk.includes('{unknown}') && cunk.includes('{foo}'), '未知占位符原样保留不报错');
  // 自定义模板注册表（内置不可覆盖，自定义可读取）
  U.customCfgTemplates = { h3c: Object.assign({}, custom, { label: 'H3C 自定义' }) };
  const c2 = U.generateConfigs(gT2.nodes, gT2.links, 'h3c');
  ok(c2.includes('H3C') === false && c2.includes('ip address 10.0.0.1 24'), '注册的自定义模板可被 key 引用');
  // 静态路由 + VLAN
  const c3 = U.generateConfigs(gT2.nodes, gT2.links, 'huawei', { routes: true, vlan: true });
  ok(c3.includes('ip route-static 192.168.1.0 255.255.255.0 10.0.0.2'), '华为配置含自动推导静态路由（经 SW1 到 192.168.1.0/24）');
  ok((c3.match(/静态路由（自动推导）/g) || []).length === 1, '静态路由仅路由器等生成（交换机/终端不生成）');
  ok(!c3.includes('port link-type access') && !c3.includes('port default vlan'), '未显式配置 VLAN 时不生成 VLAN 命令');
  // VLAN 仅来自显式配置（源二层/源VLAN 字段），不做按网段自动分配
  const gV = M.textToGraph('源设备,源接口,源IP,源掩码,目标设备,目标接口,目标IP,目标掩码,带宽,管理地址,源二层,源VLAN,源VLAN模式,目标二层,目标VLAN,目标VLAN模式\n核心交换机SW1,GE1/0/2,192.168.1.1,24,办公PC1,eth0,192.168.1.10,24,1000,10.255.0.2,是,10,access,是,10,access');
  for (const n of gV.nodes) { n.w = U.nodeWidthForName(n.name); n.h = U.nodeHeightFor(n); n.x = 0; n.y = 0; }
  const cV = U.generateConfigs(gV.nodes, gV.links, 'huawei', { routes: false, vlan: true });
  ok(cV.includes('port link-type access') && cV.includes('port default vlan 10'), '华为交换机接入端口按显式 VLAN 生成');
  ok(cV.includes('vlan 10'), '华为配置含 VLAN 定义');
  // 对比
  const gA = M.textToGraph('源设备,源接口,源IP,目标设备,目标接口,目标IP\nR1,G0,10.0.0.1,SW1,G1,10.0.0.2');
  const gB = M.textToGraph('源设备,源接口,源IP,目标设备,目标接口,目标IP\nR1,G0,10.0.0.1,SW1,G1,10.0.0.2\nR1,G2,10.0.0.9,FW1,G3,10.0.0.10');
  gA.nodes[0].mgmt = '10.255.0.1'; gB.nodes[0].mgmt = '10.255.0.99';
  const d2 = U.diffProjects({ nodes: gA.nodes, links: gA.links }, { nodes: gB.nodes, links: gB.links });
  ok(d2.addedNodes.length === 1 && d2.removedNodes.length === 0, '对比识别新增设备');
  ok(d2.changedNodes.some(c => c.name === 'R1'), '对比识别变更设备（管理地址）');
  ok(d2.addedLinks.length >= 1, '对比识别新增链路');
  // 重命名
  const rn2 = [{ name: 'SW1' }, { name: 'SW2' }, { name: 'FW1' }];
  U.renameNodes(rn2, { mode: 'number', prefix: 'SW-', start: 1, pad: 2 });
  ok(rn2.every(n => /^SW-\d{2}$/.test(n.name)), '批量序号重命名（SW-01/02/03）');
  const rn3 = [{ name: 'X' }, { name: 'Y' }];
  U.renameNodes(rn3, { mode: 'keep', prefix: '核心-', suffix: '-主' });
  ok(rn3[0].name === '核心-X-主' && rn3[1].name === '核心-Y-主', '批量前缀/后缀重命名');
}

console.log('== Visio VSDX 导出（2012 格式） ==');
{
  vmx.runInContext(fs.readFileSync(path.join(root, 'js', 'vsdx.js'), 'utf8'), sandbox, { filename: 'vsdx.js' });
  const V2 = sandbox.TopoVsdx;
  const buf = V2.buildVSDX({ nodes: nodes2, links: links2 }, {});
  ok(buf instanceof Uint8Array && buf.length > 3000, 'VSDX 返回二进制包（' + buf.length + ' bytes）');
  ok(buf[0] === 0x50 && buf[1] === 0x4B && buf[2] === 0x03 && buf[3] === 0x04, 'VSDX 为 ZIP 格式（PK 签名）');
  const s = Buffer.from(buf).toString('latin1');
  for (const part of ['[Content_Types].xml', '_rels/.rels', 'docProps/core.xml', 'docProps/app.xml',
    'visio/document.xml', 'visio/_rels/document.xml.rels', 'visio/pages/pages.xml',
    'visio/pages/_rels/pages.xml.rels', 'visio/pages/page1.xml', 'visio/windows.xml']) {
    ok(s.includes(part), 'VSDX 包含部件 ' + part);
  }
  ok(s.includes('schemas.microsoft.com/office/visio/2012/main'), 'VSDX 2012 命名空间');
  ok(s.includes("<Cell N='PinX' V='"), 'VSDX 扁平 Cell 形式');
  ok(s.includes('RelMoveTo') && s.includes('RelLineTo'), 'VSDX 相对几何');
  ok(s.includes('<Text>') && s.includes("<cp IX='0'/><pp IX='0'/>"), 'VSDX 文本混合内容 + cp/pp 运行标记');
  ok(!s.includes('&#10;'), 'VSDX 文本不使用 &#10;（&#10; 会让 Visio 多行文字重叠）');
  {
    // 带管理地址的节点：用原始 CRLF 换行（参考 Visio 官方输出；&#10;/<pp> 单独用会重叠或不断行）
    const gM = M.textToGraph('源设备,源接口,源IP,目标设备,目标接口,目标IP,带宽,管理地址,备注\nR1,G0,10.0.0.1,SW1,G1,10.0.0.2,,10.255.0.1,');
    const bufM = V2.buildVSDX(gM, {});
    const sM = Buffer.from(bufM).toString('latin1');
    ok(sM.includes('R1\r\n') && !sM.includes('R1<pp'), 'VSDX 节点名称与管理地址用原始 CRLF 换行');
  }
  ok(s.includes('Label10002') || s.includes('NameU=\'Label'), 'VSDX 独立水平文本框');
  {
    const bufN = V2.buildVSDX({ nodes: nodes2, links: links2 }, { showLabels: false });
    const sN = Buffer.from(bufN).toString('latin1');
    ok(!sN.includes('NameU=\'Label') && !sN.includes('Label10002'), 'VSDX showLabels=false 不生成标注文本框');
  }
  {
    const texts = [{ id: 't1', x: 100, y: 80, w: 200, h: 60, text: '核心区说明\n第二行', font: 'Microsoft YaHei', size: 16, color: '#dc2626', bold: true, italic: false, align: 'center', bg: '#fff7ed' }];
    const bufT = V2.buildVSDX({ nodes: nodes2, links: links2, texts }, {});
    const sT = Buffer.from(bufT).toString('utf8'); // 中文需按 UTF-8 解码
    ok(sT.includes('核心区说明') && sT.includes('第二行'), 'VSDX 导出文本框内容（多行）');
    ok(sT.includes("<Cell N='Color' V='#dc2626'") && sT.includes("<Cell N='Style' V='1'") && sT.includes("<Cell N='Para.HorzAlign' V='1'"), 'VSDX 文本框字体样式（颜色/粗体/居中）');
  }
  // Shape ID 全局唯一：统一计数器分配（旧的 id+10000/30000/40000/50000 分段在链路 ≥10001 时重叠）
  {
    const manyNodes = [{ id: 'a', name: 'A', x: 0, y: 0, w: 160, h: 56 }, { id: 'b', name: 'B', x: 300, y: 0, w: 160, h: 56 }];
    const manyLinks = [];
    for (let i = 0; i < 10050; i++) manyLinks.push({ id: 'L' + i, a: 'a', b: 'b', aIf: 'G' + i, bIf: 'G' + (i + 50000) });
    const sMany = Buffer.from(V2.buildVSDX({ nodes: manyNodes, links: manyLinks }, { showLabels: false })).toString('latin1');
    const ids = [...sMany.matchAll(/<Shape ID='(\d+)'/g)].map(m => m[1]);
    ok(new Set(ids).size === ids.length, `VSDX 万级链路 Shape ID 无重复（${ids.length} 个形状）`);
  }
  ok(s.includes("<Cell N='Angle' V='") && s.includes('LineColor'), 'VSDX 连线 Angle/线色（2-D 直线）');
  // 设备保持色块 + 白字（已回退图标替换改动）：内置类型不嵌入图片，默认色块；自定义图片仍嵌入
  {
    const bufN = V2.buildVSDX({ nodes: nodes2, links: links2 }, {});
    const sN = Buffer.from(bufN).toString('latin1');
    ok(sN.includes("N='FillPattern' V='1'") && sN.includes("Color' V='#FFFFFF'"), 'VSDX 设备色块 + 白字');
    ok(!sN.includes('visio/media/') || sN.indexOf('visio/media/') === -1, 'VSDX 内置类型不嵌入图片（无 media 部件）');
    ok(!sN.includes("N='TxtWidth'"), 'VSDX 设备不使用右侧文字框（居中）');
  }
  // 双链路平行偏移：同一对设备的两条连线 PinY 必须不同（与画布显示一致）
  {
    const pinY = [...s.matchAll(/<Cell N='PinY' V='([^']+)'/g)].map(m => parseFloat(m[1]));
    ok(pinY.length >= 4 && Math.abs(pinY[2] - pinY[3]) > 0.05,
      'VSDX 双链路平行偏移（PinY=' + pinY[2] + '/' + pinY[3] + '）');
  }
  ok(s.includes('MoveTo') && s.includes('LineTo'), 'VSDX 连线直线几何（MoveTo/LineTo）');
  ok(s.includes("<Cell N='BeginArrow' V='0'") && s.includes("<Cell N='EndArrow' V='0'"), 'VSDX 连线无箭头');
  ok(!s.includes('_WALKGLUE') && !s.includes('_XFTRIGGER'), 'VSDX 不使用动态连接线公式（2-D 直线渲染更可靠）');
  ok(!/<t>/.test(s), 'VSDX 无 <t> 元素');
  // 回归：VSDX 标注文本框（ID≥10000）不得与设备矩形重叠（Visio 打开后文字不压节点）
  {
    const gS = M.textToGraph(M.SAMPLE_CSV);
    for (const n of gS.nodes) {
      n.w = U.nodeWidthForName(n.name);
      n.h = U.nodeHeightFor(n);
      n.x = 0; n.y = 0;
    }
    Layout.layoutNow(gS.nodes, gS.links, 320);
    const bufS = V2.buildVSDX({ nodes: gS.nodes, links: gS.links }, {});
    const sS = Buffer.from(bufS).toString('latin1');
    const shapes = [...sS.matchAll(/<Shape ID='(\d+)'[\s\S]*?<\/Shape>/g)].map(m => {
      const body = m[0];
      const cell = (n) => { const mm = body.match(new RegExp("<Cell N='" + n + "' V='([^']+)'")); return mm ? parseFloat(mm[1]) : NaN; };
      const nameu = (body.match(/NameU='([^']*)'/) || [])[1] || '';
      return { id: +m[1], nameu, px: cell('PinX'), py: cell('PinY'), w: cell('Width'), h: cell('Height') };
    });
    // 只统计连线标注文本框（NameU=Label*）；图例/图片等不属于标注
    const labs = shapes.filter(x => x.nameu.indexOf('Label') === 0);
    const nboxes = shapes.filter(x => x.id < 10000 && x.h > 0.1 && !x.nameu); // exclude Dynamic connector / legend
    let ov = 0;
    for (const a of labs) for (const b of nboxes) {
      if (Math.abs(a.px - b.px) < (a.w + b.w) / 2 && Math.abs(a.py - b.py) < (a.h + b.h) / 2) ov++;
    }
    ok(ov === 0, 'VSDX 标注不压设备（重叠对=' + ov + '）');
  // 自定义类型图片嵌入（media 部件 + ForeignData）
  {
    const PNG1x1 = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==';
    const PNG1x1b = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR4nGP4z8DwHwAFAAH/iZk9HQAAAABJRU5ErkJggg==';
    const hadR = U.typeOverrides['router'];
    const hadS = U.typeOverrides['switch'];
    U.typeOverrides['router'] = Object.assign({}, hadR, { img: PNG1x1 });
    U.typeOverrides['switch'] = Object.assign({}, hadS, { img: PNG1x1b });
    const bufI = V2.buildVSDX({ nodes: nodes2, links: links2 }, {});
    const sI = Buffer.from(bufI).toString('latin1');
    ok(sI.includes('visio/media/image1.png') && sI.includes('visio/media/image2.png') && sI.includes('<ForeignData'), 'VSDX 嵌入自定义类型图片（多张）');
    const ctPng = (sI.match(/<Default Extension="png" ContentType="image\/png"\/>/g) || []).length;
    ok(ctPng === 1, 'VSDX Content_Types 中 png Default 仅声明一次（多张同类型图片不重复）');
    ok((sI.match(/Id="rIdImg1"/g) || []).length === 1 && (sI.match(/Id="rIdImg2"/g) || []).length === 1, 'VSDX 两张图片各自有独立关系 ID');
    if (hadR) U.typeOverrides['router'] = hadR; else delete U.typeOverrides['router'];
    if (hadS) U.typeOverrides['switch'] = hadS; else delete U.typeOverrides['switch'];
  }

  }
  // 写入文件 + python-vsdx 解析验证（有 python 且装了 vsdx 时）
  if (!pythonHas('vsdx')) { okSkip('VSDX 可被 python-vsdx 解析', 'vsdx'); }
  else try {
    const tmp = path.join(root, 'test', '_test.vsdx');
    fs.writeFileSync(tmp, buf);
    const out = execFileSync('python', ['-c', "import vsdx; v=vsdx.VisioFile(r'" + tmp + "'); print(len(v.get_page(0).child_shapes)); v.close_vsdx()"], { encoding: 'utf8' });
    fs.unlinkSync(tmp);
    ok(Number(out.trim()) === 6, 'VSDX 可被 python-vsdx 解析（6 形状 = 2 设备 + 2 连线 + 2 文本框）');
  } catch (e) {
    ok(false, 'VSDX 可被 python-vsdx 解析：' + String(e.stderr || e.message).slice(0, 150));
  }
}

console.log('== PDF 导出 ==');
{
  vmx.runInContext(fs.readFileSync(path.join(root, 'js', 'pdf.js'), 'utf8'), sandbox, { filename: 'pdf.js' });
  const P = sandbox.TopoPdf;
  const svg = P.buildSvgImage({ nodes: nodes2, links: links2 }, {});
  ok(svg.includes('<svg') && svg.includes('</svg>'), 'PDF 源 SVG 生成');
  ok(svg.includes('<rect') && (svg.match(/<rect/g) || []).length === 3, 'SVG 含节点与背景（2 节点 + 1 背景）');
  ok(svg.includes('<line'), 'SVG 含连线');
  ok(svg.includes('1.1.1.1') && svg.includes('G0'), 'SVG 标注含接口与 IP');
  {
    const svgN = P.buildSvgImage({ nodes: nodes2, links: links2 }, { showLabels: false });
    ok(!svgN.includes('G0') && !svgN.includes('1.1.1.1'), 'PDF showLabels=false 不生成链路标注');
  }
  {
    const svgT = P.buildSvgImage({ nodes: nodes2, links: links2, texts: [{ id: 't1', x: 50, y: 60, w: 200, h: 50, text: '备注说明', font: 'SimHei', size: 18, color: '#0f766e', bold: true, italic: true, align: 'right', bg: '#fef9c3' }] }, {});
    ok(svgT.includes('备注说明') && svgT.includes('font-family="SimHei"') && svgT.includes('font-size="18"') && svgT.includes('font-weight="700"') && svgT.includes('font-style="italic"') && svgT.includes('text-anchor="end"') && svgT.includes('fill="#fef9c3"'), 'PDF/SVG 导出文本框字体样式');
  }
  ok(svg.includes('font-size="13"'), 'SVG 标注字号');
  // 坐标一致性：布局偏离原点时，线端点仍须落在节点边框上（回归测试）
  {
    const gn = U.clone(nodes2);
    gn[0].x += 800; gn[0].y += 300; gn[1].x += 800; gn[1].y += 300;
    const svg2 = P.buildSvgImage({ nodes: gn, links: links2 }, {});
    const rects = [...svg2.matchAll(/<rect x="([\d.]+)" y="([\d.]+)" width="([\d.]+)" height="([\d.]+)" rx="12"/g)].map(m => m.slice(1, 5).map(Number));
    const lns = [...svg2.matchAll(/<line x1="([\d.]+)" y1="([\d.]+)" x2="([\d.]+)" y2="([\d.]+)"/g)].map(m => m.slice(1, 5).map(Number));
    const hit = (px, py) => rects.some(([rx, ry, rw, rh]) => px >= rx - 2 && px <= rx + rw + 2 && py >= ry - 2 && py <= ry + rh + 2);
    const allHit = lns.every(([x1, y1, x2, y2]) => hit(x1, y1) && hit(x2, y2));
    ok(allHit, '布局偏离原点时线端点仍连接节点（坐标归一化）');
  }
  // 标注防碰撞：构造两个重叠标注，验证被推开
  const labels = [{ x: 100, y: 100, w: 80, h: 30 }, { x: 110, y: 105, w: 80, h: 30 }];
  U.resolveLabelCollisions(labels, { pad: 4 });
  const dx = Math.abs(labels[0].x - labels[1].x), dy = Math.abs(labels[0].y - labels[1].y);
  ok(!(dx < 80 + 4 && dy < 30 + 4), '防碰撞推开重叠标注');
  // 防碰撞：标注必须避开节点（障碍物为左上角矩形；旧实现会因符号翻转把标注推进节点）
  {
    const labels = [{ x: 140, y: 120, w: 80, h: 30 }]; // 位于节点矩形右下区域内
    U.resolveLabelCollisions(labels, { pad: 4, obstacles: [{ x: 60, y: 70, w: 100, h: 60 }] });
    const ocx = 60 + 50, ocy = 70 + 30; // 节点中心
    const dx = Math.abs(labels[0].x - ocx), dy = Math.abs(labels[0].y - ocy);
    ok(!(dx < (80 + 100) / 2 + 4 && dy < (30 + 60) / 2 + 4), '防碰撞把标注推离节点（不压节点文字）');
  }
  // 生成小 JPEG + PDF（需要 PIL 生成样图 + pymupdf 解析校验；缺失则跳过二进制校验）
  if (!pythonHas(['PIL', 'pymupdf'])) { okSkip('PDF 二进制验证（PyMuPDF 解析）', ['PIL', 'pymupdf']); }
  else try {
    const tmp = path.join(root, 'test', '_pdf_tmp');
    fs.writeFileSync(tmp + '.py', 'from PIL import Image\nImage.new("RGB", (300, 200), (200, 100, 50)).save(r"' + tmp + '.jpg", quality=85)\n');
    execFileSync('python', [tmp + '.py']);
    const jpg = fs.readFileSync(tmp + '.jpg');
    const pdf = P.buildImagePDF(jpg, 300, 200, {});
    const ps = Buffer.from(pdf).toString('latin1');
    ok(ps.startsWith('%PDF-1.4') && ps.includes('%%EOF'), 'PDF 头尾完整');
    ok(ps.includes('DCTDecode') && ps.includes('DeviceRGB'), 'PDF 嵌入 JPEG');
    const pdfPath = tmp + '.pdf';
    fs.writeFileSync(pdfPath, pdf);
    const out = execFileSync('python', ['-c', "import pymupdf; d=pymupdf.open(r'" + pdfPath + "'); print(len(d[0].get_images()), d.page_count)"], { encoding: 'utf8' });
    ok(out.trim() === '1 1', 'PDF 可被 PyMuPDF 解析（1 页 1 图）');
    fs.unlinkSync(tmp + '.py'); fs.unlinkSync(tmp + '.jpg'); fs.unlinkSync(pdfPath);
  } catch (e) {
    ok(false, 'PDF 二进制验证：' + String(e.stderr || e.message).slice(0, 120));
  }
}


console.log('== 打包配置 ==');
{
  const yml = fs.readFileSync(path.join(root, 'build', 'electron-builder.yml'), 'utf8');
  ok(yml.includes('- preload.js'), 'electron-builder 打包清单包含 preload.js（Web Shell IPC 桥）');
  ok(yml.includes('- js/**/*'), 'electron-builder 打包清单包含 js/**/*');
}

console.log('== 备份管理（本地备份库） ==');
{
  const os = /** @type {any} */ (require('os'));
  const { BackupStore } = /** @type {any} */ (require('../../js/backup-store.js'));
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'nettopo-bk-'));
  const B = new BackupStore(tmp);
  const cleanup = () => { try { rmTmp(tmp); } catch (e) { /* ignore */ } };

  ok(BackupStore.validName('自动备份_20260813_151020.nettopo'), '文件名白名单：合法中文名');
  ok(BackupStore.validName('备份_20260813_151020_1.nettopo'), '文件名白名单：同秒序号后缀');
  ok(BackupStore.validName('a-b_c.d.nettopo'), '文件名白名单：英文点横线');
  ok(!BackupStore.validName('../evil.nettopo'), '文件名白名单：拒绝 ../ 路径穿越');
  ok(!BackupStore.validName('..\\evil.nettopo'), '文件名白名单：拒绝 ..\\ 路径穿越');
  ok(!BackupStore.validName('a/b.nettopo'), '文件名白名单：拒绝正斜杠');
  ok(!BackupStore.validName('a\\b.nettopo'), '文件名白名单：拒绝反斜杠');
  ok(!BackupStore.validName('a..b.nettopo'), '文件名白名单：拒绝连续点');
  ok(!BackupStore.validName('x.txt'), '文件名白名单：拒绝非 .nettopo');
  ok(!BackupStore.validName(''), '文件名白名单：拒绝空名');
  ok(!BackupStore.validName('NUL.nettopo'), '文件名白名单：拒绝 Windows 设备名 NUL');
  ok(!BackupStore.validName('CON.nettopo'), '文件名白名单：拒绝 Windows 设备名 CON');
  ok(!BackupStore.validName('COM1.nettopo'), '文件名白名单：拒绝 Windows 设备名 COM1');

  ok(!B.save('', 'manual', 30).ok, '空内容拒绝保存');
  ok(!B.save('   ', 'manual', 30).ok, '空白内容拒绝保存');
  const small = new BackupStore(tmp + '-small', { maxBytes: 64 });
  ok(!small.save('x'.repeat(100), 'manual', 30).ok, '超限内容拒绝保存');

  const r1 = B.save('{"a":1}', 'auto', 30);
  ok(r1.ok && /^自动备份_\d{8}_\d{6}\.nettopo$/.test(r1.name), '自动备份文件名格式（label=auto）');
  ok(r1.count === 1, '保存后返回当前份数');
  const r2 = B.save('{"a":2}', 'manual', 30);
  ok(r2.ok && /^备份_\d{8}_\d{6}\.nettopo$/.test(r2.name), '手动备份文件名格式（label=manual）');
  const r2b = B.save('{"a":2b}', 'manual', 30);
  ok(r2b.ok && r2b.name !== r2.name, '同秒多次备份自动追加序号不覆盖');

  const list = B.list();
  ok(list.ok && list.items.length === 3, '列表返回全部 3 份');
  ok(list.items[0].time >= list.items[list.items.length - 1].time, '列表按时间倒序');
  ok(list.items.every(it => typeof it.size === 'number' && it.size > 0), '列表包含文件大小');
  ok(B.read(r1.name).content === '{"a":1}', '读取备份内容一致');
  ok(!B.read('../x.nettopo').ok, '读取拒绝路径穿越');
  ok(!B.read('missing.nettopo').ok, '读取不存在的备份报错');

  // 轮转保留：写入 5 份，keep=3 仅保留最新 3 份
  for (let i = 0; i < 5; i++) B.save('{"i":' + i + '}', 'manual', 3);
  const l5 = B.list();
  ok(l5.items.length === 3, '保留份数裁剪到 3');
  ok(l5.items.every(it => /^备份_/.test(it.name)), '裁剪后保留最新 3 份');
  ok(!B.read('备份_19700101_000000.nettopo').ok, '最旧备份已被裁剪删除');

  // 无效 keep 回退默认 30
  const rk = B.save('{"k":1}', 'manual', 0);
  ok(rk.ok, 'keep=0 时按默认 30 保存');

  // 删除
  ok(B.remove(l5.items[0].name).ok, '删除单份备份');
  ok(!B.remove(l5.items[0].name).ok, '重复删除报错');
  ok(!B.remove('../x.nettopo').ok, '删除拒绝路径穿越');
  const cntBeforeClear = B.list().items.length;
  ok(cntBeforeClear === 3, '清空前应有 3 份（裁剪 3 + 手动 1 - 删除 1）');
  const ra = B.removeAll();
  ok(ra.ok && ra.removed === cntBeforeClear, '清空全部备份（' + cntBeforeClear + ' 份）');
  ok(B.list().items.length === 0, '清空后列表为空');

  // 目录中存在无关文件时不受影响
  fs.writeFileSync(path.join(tmp, 'random.txt'), 'x');
  fs.mkdirSync(path.join(tmp, 'subdir'));
  B.save('{"x":1}', 'manual', 30);
  ok(B.list().items.length === 1, '列表忽略无关文件与子目录');
  const ra2 = B.removeAll();
  ok(ra2.ok && ra2.removed === 1, '清空仅删除 .nettopo 备份');
  ok(fs.existsSync(path.join(tmp, 'random.txt')), '清空不误删无关文件');

  cleanup();
  try { rmTmp(tmp + '-small'); } catch (e) { /* ignore */ }
}

/* ================= 回归测试（代码审查修复项） ================= */
console.log('== 回归：normalizeBw 锚定 ==');
{
  ok(U.normalizeBw('21gbps') === 21000, "normalizeBw('21gbps')=21000（未被 '1gbps' 分支误命中）");
  ok(U.normalizeBw('x100gbps') === '', "normalizeBw('x100gbps')=''（未锚定分支不误匹配）");
  ok(U.normalizeBw('100gbps') === 100000 && U.normalizeBw('1000m') === 1000 && U.normalizeBw('100m') === 100 && U.normalizeBw('10m') === 10, '锚定后常规取值不变');
}

console.log('== 回归：normalizeWebUrl host:port ==');
{
  ok(U.normalizeWebUrl('example.com:8080') === 'http://example.com:8080', '域名:端口 视为主机+端口');
  ok(U.normalizeWebUrl('10.0.0.1:8080/path') === 'http://10.0.0.1:8080/path', 'IP:端口/路径 保留');
  ok(U.normalizeWebUrl('javascript:alert(1)') === null && U.normalizeWebUrl('file:///C:/x') === null && U.normalizeWebUrl('ftp://x') === null, '危险/非 http(s) 协议仍拒绝');
}

console.log('== 回归：addCustomType 键唯一 ==');
{
  const prev = U.customTypes.slice();
  try {
    U.customTypes = [{ key: 'ct1', label: 'A' }, { key: 'ct2', label: 'B' }, { key: 'ct3', label: 'C' }];
    U.removeCustomType('ct2'); // 删除中间类型后新增，旧实现会复用 ct3
    const t = U.addCustomType('新类型', '');
    ok(U.customTypes.filter(x => x.key === t.key).length === 1, '删除中间类型后新增 key 不冲突（' + t.key + '）');
  } finally {
    U.customTypes = prev;
  }
}

console.log('== 回归：导出标注防碰撞（pdf.js 障碍物坐标） ==');
{
  // 节点 n3 位于链路 n1-n2 中点上方：标注初始位置会压到 n3 上半部分。
  // 修复前障碍物取了节点底边（SVG 坐标下整体下移一个节点高度），标注不被推开；修复后必须推出 n3 范围。
  const nodes = [
    { id: 'n1', name: 'R1', type: 'router', x: 0, y: 100, w: 160, h: 56 },
    { id: 'n2', name: 'SW1', type: 'switch', x: 300, y: 100, w: 160, h: 56 },
    { id: 'n3', name: 'FW1', type: 'firewall', x: 70, y: 30, w: 160, h: 56 }
  ];
  const links = [
    { id: 'l1', a: 'n1', b: 'n2', aIf: 'GE0/0/1', aIp: '10.0.0.1', bIf: 'GE1/0/1', bIp: '10.0.0.2', bw: '1000' }
  ];
  const svg = sandbox.TopoPdf.buildSvgImage({ nodes, links, texts: [] }, { showLabels: true });
  // 节点 n3 在导出 SVG 中的 y 范围：Y(30)=60 ~ Y(30)+56=116（buildSvgImage 的 minY=30、M=60）
  const re = /<text x="[\d.]+" y="([\d.]+)"[^>]*font-size="13"[^>]*>(GE0\/0\/1|GE1\/0\/1)[^<]*<\/text>/g;
  const ys = [];
  let m;
  while ((m = re.exec(svg)) !== null) ys.push(parseFloat(m[1]));
  ok(ys.length >= 1, '导出的 SVG 包含链路标注');
  const inside = ys.filter(y => y > 56 && y < 120);
  ok(inside.length === 0, '标注不落在节点 n3 范围内（标注 y=' + ys.join('/') + '，n3 范围 60~116）');
}


};

if (require.main === module) {
  module.exports()
    .then(() => process.exit(H.finish() ? 1 : 0))
    .catch((err) => { console.error(err); process.exit(1); });
}
