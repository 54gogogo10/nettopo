// @ts-check
/* NetTopo 分域测试：工具、CSV、表格⇄图与基础布局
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
console.log('== util ==');
eq(U.escXml('a<b&c"d'), 'a&lt;b&amp;c&quot;d', 'XML 转义');
eq(U.escXml('多\n行'), '多&#10;行', 'XML 换行转义');
eq(U.truncate('12345678901234567890', 10), '123456789…', '截断');
eq(U.anchorPoint(0, 0, 50, 30, 100, 0).x, 50, '锚点：水平交点');
eq(U.anchorPoint(0, 0, 50, 30, 0, 100).y, 30, '锚点：垂直交点');
ok(U.pointSegDist(3, 5, 0, 0, 0, 10) === 3, '点到线段距离');
eq(U.typeOf('核心路由器R1'), 'router', '类型推断-路由');
eq(U.typeOf('核心交换机SW1'), 'switch', '类型推断-交换');
eq(U.typeOf('防火墙FW1'), 'firewall', '类型推断-防火墙');
eq(U.typeOf('文件服务器FS1'), 'server', '类型推断-服务器');
eq(U.typeOf('办公PC1'), 'pc', '类型推断-终端');
eq(U.typeOf('互联网出口Cloud'), 'cloud', '类型推断-云');
eq(U.typeOf('RT01'), 'router', '类型推断-RT 前缀路由');
eq(U.typeOf('RTR-1'), 'router', '类型推断-RTR 路由');
eq(U.typeOf('PortChannel1'), 'other', '类型推断-port 含 rt 子串不误判路由');
eq(U.typeOf('support01'), 'other', '类型推断-support 含 rt 子串不误判路由');

console.log('== CSV 解析 ==');
const csv = 'a,b,c\n"1,2",3,"he said ""hi"""\n4,5,6';
const rows = U.parseCSV(csv);
eq(rows.length, 3, 'CSV 行数');
eq(rows[1][0], '1,2', 'CSV 引号内逗号');
eq(rows[1][2], 'he said "hi"', 'CSV 双引号转义');
ok(U.parseCSV('x\tb\n1\t2')[0][1] === 'b', '制表符分隔检测');
const rt = U.buildCSV([['a', 'b,c'], ['d', 'e"f']]);
ok(rt.includes('"b,c"') && rt.includes('"e""f"'), 'CSV 构建转义');
ok(U.buildCSV([['a', 'b;c']], { delim: ';' }).includes('"b;c"'), 'CSV 构建转义含自定义分隔符');
ok(U.detectDelim('a,b\n' + 'x;y;y;y;y;y;y;y;y;y\n'.repeat(3)) === ';', '分隔符检测按出现次数计票');
ok(rt.charCodeAt(0) === 0xFEFF, 'CSV 带 BOM');
ok(U.escXml("a'b<c&d\"e") === 'a&#39;b&lt;c&amp;d&quot;e', 'XML 转义含单引号');
ok(U.escXml('a\x00b\x1Fc') === 'abc', 'XML 非法控制字符剔除');
// 公式注入防护：以 = + - @ 开头的单元格加 ' 前缀
const fi = U.buildCSV([['=1+1', '+x', '-y', '@z', 'normal', 123]]);
ok(fi.includes("'=1+1") && fi.includes("'+x") && fi.includes("'-y") && fi.includes("'@z"), 'CSV 公式注入加前缀');
ok(fi.includes(',normal,') && fi.includes(',123'), 'CSV 普通单元格不受影响');
ok(U.sanitizeCell('=SUM(1)') === "'=SUM(1)" && U.sanitizeCell('hello') === 'hello', 'sanitizeCell 公式注入防护');
ok(U.sanitizeCell(' =1+1') === "' =1+1" && U.sanitizeCell('\t@x') === "'\t@x" && U.sanitizeCell(' ok') === ' ok', 'sanitizeCell 前导空白绕过修复');
// 回归：零宽空格绕过（\s 不含 \u200B，Excel trim 会处理）
ok(U.sanitizeCell('\u200B=1+1') === "'\u200B=1+1" && U.sanitizeCell('\u200Bok') === '\u200Bok', 'sanitizeCell 零宽空格绕过修复');
// 回归：ZIP 条目名穿越过滤（zip-slip 生成面）
{
  const zSafe = U.zipFiles([{ name: 'huawei/R1.txt', content: 'a' }]);
  ok(zSafe.length > 22, 'ZIP 正常条目保留');
  const zBad = U.zipFiles([
    { name: 'huawei/..\\..\\evil.txt', content: 'a' },
    { name: 'x/../y.txt', content: 'b' },
    { name: '/abs.txt', content: 'c' },
    { name: 'C:\\x.txt', content: 'd' }
  ]);
  ok(zBad.length === 22, 'ZIP 危险条目（..\\、绝对路径、盘符）被过滤');
}
// 回归：自定义配置模板加载键白名单（防 Object.assign 原型污染 CWE-1321）
{
  const savedLS = sandbox.localStorage;
  sandbox.localStorage = {
    getItem: (k) => k === 'nettopo.cfgTemplates' ? '{"__proto__":{"polluted":1},"constructor":{"y":1},"huawei":{"x":1}}' : null,
    setItem: () => {}
  };
  vmx.runInContext('TopoUtil.loadCustomCfgTemplates()', sandbox);
  sandbox.localStorage = savedLS;
  ok(!Object.prototype.hasOwnProperty.call(U.customCfgTemplates, '__proto__')
    && !Object.prototype.hasOwnProperty.call(U.customCfgTemplates, 'constructor')
    && !Object.prototype.hasOwnProperty.call(U.customCfgTemplates, 'prototype')
    && !!U.customCfgTemplates.huawei, '模板加载键白名单（拒 __proto__/constructor/prototype）');
  const merged = U.cfgTemplates();
  ok(merged.polluted === undefined && ({}).polluted === undefined, '模板合并无原型污染');
  U.customCfgTemplates = {}; // 恢复初始态，避免影响后续配置生成测试
}
// 回归：子网自定义名称安全化（仅保留 CIDR 键 + 字符串值）
{
  const sn = U.sanitizeSubnetNames({ '10.0.0.0/24': '核心区', '__proto__': { x: 1 }, 'not-a-cidr': 'x', '10.1.0.0/16': 123 });
  ok(sn['10.0.0.0/24'] === '核心区' && !Object.prototype.hasOwnProperty.call(sn, '__proto__') && Object.keys(sn).length === 1, 'sanitizeSubnetNames 仅保留 CIDR+字符串键');
}
// 回归：工程恢复自定义配置模板（白名单合并，工程覆盖本机同名）
{
  U.customCfgTemplates = {};
  const n = U.mergeCustomCfgTemplates({ 'huawei': { x: 1 }, 'ok-tpl': { k: 1 }, '__proto__': { p: 2 }, 'constructor': { c: 3 }, 'bad key': { z: 1 } });
  ok(n === 2 && !!U.customCfgTemplates['ok-tpl'] && !!U.customCfgTemplates.huawei
    && !Object.prototype.hasOwnProperty.call(U.customCfgTemplates, '__proto__')
    && !Object.prototype.hasOwnProperty.call(U.customCfgTemplates, 'constructor')
    && !('bad key' in U.customCfgTemplates), 'mergeCustomCfgTemplates 白名单合并（工程模板）');
  U.customCfgTemplates = {}; // 恢复初始态
}

console.log('== 表头映射 ==');
eq(M.mapHeader('源设备'), 'sa', '中文-源设备');
eq(M.mapHeader('目标设备'), 'sb', '中文-目标设备');
eq(M.mapHeader('源接口'), 'si', '中文-源接口');
eq(M.mapHeader('目标接口'), 'sii', '中文-目标接口');
eq(M.mapHeader('源IP'), 'sip', '中文-源IP');
eq(M.mapHeader('目标IP'), 'sib', '中文-目标IP');
eq(M.mapHeader('IP地址B'), 'sib', '中文-IP地址B');
eq(M.mapHeader('带宽'), 'bw', '中文-带宽');
eq(M.mapHeader('备注'), 'note', '中文-备注');
eq(M.mapHeader('设备A'), 'sa', '中文-设备A');
eq(M.mapHeader('设备2'), 'sb', '中文-设备2');
eq(M.mapHeader('Source Device'), 'sa', '英文-Source Device');
eq(M.mapHeader('source_ip'), 'sip', '英文-source_ip');
eq(M.mapHeader('B端设备'), 'sb', '中文-B端设备');
eq(M.mapHeader('对端'), 'sb', '中文-对端');
eq(M.mapHeader('IP_A'), 'sip', '英文-IP_A');

console.log('== 表格→图 ==');
const g1 = M.textToGraph(M.SAMPLE_CSV);
eq(g1.nodes.length, 9, '示例节点数 9');
eq(g1.links.length, 10, '示例连线数 10');
eq(g1.nodes.find(n => n.name === '核心路由器R1').type, 'router', 'R1 类型');
eq(g1.nodes.find(n => n.name === '防火墙FW1').type, 'firewall', 'FW1 类型');
const sw2 = g1.nodes.find(n => n.name === '接入交换机SW2');
eq(g1.links.filter(l => l.a === sw2.id || l.b === sw2.id).length, 6, 'SW2 连线数 6');
ok(g1.links.every(l => l.aIf && l.bIf), '示例链路均带接口');
ok(g1.links.every(l => l.aIp && l.bIp), '示例链路均带 IP');
eq(g1.nodes.find(n => n.name === '核心路由器R1').mgmt, '10.255.0.1', '示例 R1 管理地址');
eq(g1.nodes.find(n => n.name === '核心交换机SW1').mgmt, '10.255.0.2', '示例 SW1 管理地址');
ok(!g1.nodes.find(n => n.name === '办公PC1').mgmt, '示例 PC1 无管理地址');
eq(U.nodeHeightFor(g1.nodes.find(n => n.name === '核心路由器R1')), 72, '有管理地址节点加高');
eq(U.nodeHeightFor(g1.nodes.find(n => n.name === '办公PC1')), 56, '无管理地址节点默认高');

console.log('== 图→表格 回环 ==');
const table = M.graphToTableRows(g1.nodes, g1.links);
eq(table.length, 11, '导出行数（含表头）');
eq(table[0][0], '源设备', '导出表头');
ok(table[0].includes('管理地址'), '导出表头含管理地址列');
const mgmtCol = table[0].indexOf('管理地址');
ok(mgmtCol >= 0 && table[1][mgmtCol] === '10.255.0.1', '导出行含管理地址值');
const g2 = M.textToGraph(U.buildCSV(table));
eq(g2.nodes.length, g1.nodes.length, '回环节点数一致');
eq(g2.links.length, g1.links.length, '回环连线数一致');
const l1 = g1.links[0], l2 = g2.links[0];
const nameOf = (g, id) => g.nodes.find(n => n.id === id).name;
ok(nameOf(g1, l1.a) === nameOf(g2, l2.a) && nameOf(g1, l1.b) === nameOf(g2, l2.b)
  && l1.aIf === l2.aIf && l1.aIp === l2.aIp && l1.bIf === l2.bIf && l1.bIp === l2.bIp
  && l1.bw === l2.bw && l1.note === l2.note, '回环字段一致（含带宽/备注）');

console.log('== 管理地址回环（导出→再导入不丢失/不错挂） ==');
{
  const mb = (g, name) => g.nodes.find(n => n.name === name).mgmt;
  // 场景1：目标端 C 获得管理地址，且 C 只作为目标出现
  const csvA = [
    '源设备,源接口,源IP,目标设备,目标接口,目标IP,管理地址,备注',
    'A,eth0,10.0.0.1,B,eth1,10.0.0.2,10.255.0.1,',
    'A,eth2,10.0.1.1,C,eth3,10.0.1.2,10.255.0.2,'
  ].join('\r\n');
  const ga = M.textToGraph(csvA);
  eq(mb(ga, 'C'), '10.255.0.2', '目标端 C 获得管理地址');
  const ga2 = M.textToGraph(U.buildCSV(M.graphToTableRows(ga.nodes, ga.links)));
  eq(mb(ga2, 'A'), '10.255.0.1', '回环后 A 管理地址');
  eq(mb(ga2, 'C'), '10.255.0.2', '回环后目标端 C 管理地址不丢失');
  // 场景2：源端 A 在第二条链路无管理地址，C 不应被“传染”
  const csvB = [
    '源设备,源接口,源IP,目标设备,目标接口,目标IP,管理地址,备注',
    'A,eth0,10.0.0.1,B,eth1,10.0.0.2,10.255.0.1,',
    'A,eth2,10.0.1.1,C,eth3,10.0.1.2,,'
  ].join('\r\n');
  const gb = M.textToGraph(csvB);
  const gb2 = M.textToGraph(U.buildCSV(M.graphToTableRows(gb.nodes, gb.links)));
  ok(!mb(gb2, 'C'), '回环后 C 不被源端管理地址传染');
}

console.log('== ID 计数器恢复（刷新后新增不冲突） ==');
{
  const g = M.textToGraph('A,B\nC,D\nE,F');
  U.seedCounters(g.nodes, g.links);
  const nid = U.uid('n');
  ok(!g.nodes.some(n => n.id === nid), 'seedCounters 后新设备 ID 不与恢复节点冲突');
  const lid = U.uid('l');
  ok(!g.links.some(l => l.id === lid), 'seedCounters 后新连线 ID 不冲突');
  const gt = [{ id: 't1' }, { id: 't7' }];
  U.seedCounters(g.nodes, g.links, gt);
  const tid = U.uid('t');
  ok(!gt.some(t => t.id === tid), 'seedCounters 后新文本框 ID 不与恢复文本框冲突（' + tid + '）');
}

console.log('== 无表头按位置推断 ==');
const g3 = M.textToGraph('R1,SW1,GE0/0/1,10.0.0.1,GE1/0/1,10.0.0.2\nR2,SW2,GE0/0/1,10.0.1.1,GE1/0/1,10.0.1.2');
eq(g3.nodes.length, 4, '无表头节点数');
eq(g3.links.length, 2, '无表头连线数');
eq(g3.links[0].aIf, 'GE0/0/1', '无表头接口列识别');

console.log('== GBK 编码 CSV（国内 Excel 导出场景） ==');
{
  const srcTxt = path.join(root, 'test', '_gbk_src.txt');
  const tmpGbk = path.join(root, 'test', '_gbk.csv');
  fs.writeFileSync(srcTxt, M.SAMPLE_CSV.replace(/\r\n/g, '\n'), 'utf8');
  execFileSync('python', ['-c', "open(r'" + tmpGbk + "','wb').write(open(r'" + srcTxt + "',encoding='utf-8').read().encode('gbk'))"]);
  const buf = fs.readFileSync(tmpGbk);
  const text = U.decodeBytes(buf.buffer.slice(buf.byteOffset, buf.byteOffset + buf.byteLength));
  const gg = M.textToGraph(text);
  eq(gg.nodes.length, 9, 'GBK CSV 解析节点数');
  eq(gg.nodes.find(n => n.name === '核心路由器R1').type, 'router', 'GBK 中文设备名');
  fs.unlinkSync(tmpGbk); fs.unlinkSync(srcTxt);
}

console.log('== XLSX 导入（SheetJS 真实解析） ==');
{
  vmx.runInContext(fs.readFileSync(path.join(root, 'lib', 'xlsx.full.min.js'), 'utf8'), sandbox, { filename: 'xlsx.full.min.js' });
  const X = sandbox.XLSX;
  const aoa = M.graphToTableRows(g1.nodes, g1.links);
  const ws = X.utils.aoa_to_sheet(aoa);
  const wb = X.utils.book_new();
  X.utils.book_append_sheet(wb, ws, '连线');
  const arr = X.write(wb, { type: 'array', bookType: 'xlsx' });
  const ab = new Uint8Array(arr).buffer; // SheetJS array → ArrayBuffer
  const gx = M.xlsxToGraph(ab);
  eq(gx.nodes.length, 9, 'XLSX 导入节点数');
  eq(gx.links.length, 10, 'XLSX 导入连线数');
  ok(gx.links[0].aIf === g1.links[0].aIf && gx.links[0].bIp === g1.links[0].bIp, 'XLSX 字段一致');
}

console.log('== 自定义类型 / 名称宽度 ==');
{
  const before = U.customTypes.length;
  U.addCustomType('核心存储', '');
  const t = U.customTypes[U.customTypes.length - 1];
  ok(t.key === 'ct' + (before + 1), '自定义类型 key');
  ok(U.getType(t.key).label === '核心存储', 'getType 返回自定义类型');
  ok(U.getType('router').label === '路由器', 'getType 返回内置类型');
  ok(U.typeList().length === U.TYPE_ORDER.length + 1, 'typeList 含自定义类型');
  const before2 = U.customTypes.length;
  U.removeCustomType(t.key);
  ok(U.customTypes.length === before2 - 1, '删除自定义类型');
  ok(U.getType('不存在的类型').key === 'other', '未知类型回退 other');
}
eq(U.nodeWidthForName('SW1'), 160, '短名称保持最小宽度');
eq(U.nodeWidthForName('核心交换机SW1'), 172, '中等名称按实际宽度（172）');
const longW = U.nodeWidthForName('这是一个非常非常长的设备名称用于测试宽度自适应显示效果');
ok(longW > 200 && longW <= 320, '长名称宽度自适应（' + longW + '）');
ok(U.measureText('中文A', 13.5) > U.measureText('AA', 13.5), 'CJK 测量宽于 ASCII');

console.log('== 类型数据安全清洗 ==');
{
  const bad = U.sanitizeTypeData(
    { router: { c1: '" onload="x', img: '"><svg onload=alert(1)>' } },
    [{ key: 'ct1', label: '坏类型', c1: 'red" onerror="x', img: 'javascript:alert(1)' }]
  );
  ok(Object.keys(bad.overrides).length === 0, '清洗非法类型颜色/图片（overrides 清空）');
  ok(bad.customTypes.length === 1 && /^#[0-9a-f]{6}$/i.test(bad.customTypes[0].c1) && bad.customTypes[0].img === '', '清洗自定义类型非法字段（颜色回退、图片清空）');
  const good = U.sanitizeTypeData({ router: { c1: '#ff0000', img: 'data:image/png;base64,AAA' } }, []);
  ok(good.overrides.router && good.overrides.router.c1 === '#ff0000' && good.overrides.router.img === 'data:image/png;base64,AAA', '合法颜色/图片保留');
  ok(U.isValidColor('#aBcDeF') && !U.isValidColor('red') && !U.isValidColor('#12345'), '颜色校验只接受 #rrggbb');
  // Object.prototype 方法名 key 拒绝（回归）：ICONS 是普通对象，继承键 toString/valueOf truthy，
  // 若当作类型 key 放行会在图标查表时把函数串写进 innerHTML
  const proto = U.sanitizeTypeData({}, [{ key: 'toString', label: '继承键', c1: '#112233' }]);
  ok(proto.customTypes.length === 1 && proto.customTypes[0].key !== 'toString' && /^ct\d+$/.test(proto.customTypes[0].key), '清洗：Object.prototype 方法名 key 被换为安全自动键');
}

console.log('== 类型覆盖（颜色/图片） ==');
{
  // 内置类型：改颜色 + 传图片
  U.setTypeColor('router', '#ff0000');
  const rt = U.getType('router');
  ok(rt.c1 === '#ff0000', '内置类型改颜色生效');
  ok(rt.label === '路由器', '内置类型标签不变');
  ok(rt.stroke && rt.stroke !== '#ff0000', '描边自动加深');
  U.setTypeImage('router', 'data:image/png;base64,AAA');
  ok(U.getType('router').img === 'data:image/png;base64,AAA', '内置类型传图片生效');
  U.setTypeImage('router', '');
  ok(!U.getType('router').img, '清除内置类型图片');
  delete U.typeOverrides['router'];
  ok(U.getType('router').c1 === '#4338ca', '清除覆盖后回退默认颜色');
  // 自定义类型：改颜色
  U.addCustomType('测试类型B', '');
  const key = U.customTypes[U.customTypes.length - 1].key;
  U.setTypeColor(key, '#00ff00');
  ok(U.getType(key).c1 === '#00ff00', '自定义类型改颜色生效');
  U.removeCustomType(key);
  ok(U.getType('不存在的类型').key === 'other', '未知类型回退 other');
}

console.log('== 带宽单位解析 / 工程数据清洗 ==');
{
  ok(U.normalizeBw('2g') === 2000 && U.normalizeBw('2.5g') === 2500 && U.normalizeBw('500m') === 500 && U.normalizeBw('800mbps') === 800, '带宽通用单位解析（2g/2.5g/500m/800mbps）');
  ok(U.formatBw(40000) === '40G' && U.formatBw(50000) === '50G' && U.formatBw(2500) === '2.5G', '带宽格式化（40G/50G/2.5G）');
  const sg = U.sanitizeGraph(
    [{ id: 'n1' }, { id: 'n2', name: 'R1', x: 'abc', y: 10, w: 0, h: 0, type: 123, mgmt: null, note: 5 }],
    [{ id: 'l1', a: 'n1', b: 'n2', aIf: 1, aIp: null }],
    [{ id: 't1', x: 'x', size: 0, color: 'red', bg: '#fff', align: 'up', text: 42 }]
  );
  ok(sg.nodes.length === 2 && sg.nodes[1].x === 0 && sg.nodes[1].w >= 40 && sg.nodes[1].type === 'other' && sg.nodes[1].name === 'R1' && sg.nodes[1].mgmt === '', '清洗节点缺失/畸形字段（坐标回退、宽度下限、类型回退）');
  ok(sg.nodes[0].sized === false && sg.nodes[1].sized === false, '缺省节点为自适应尺寸（sized=false）');
  const sgSized = U.sanitizeGraph([{ id: 'n3', name: 'R2', w: 500, h: 200, sized: true }, { id: 'n4', name: 'R3', w: 500, h: 200, sized: 'yes' }], [], []);
  ok(sgSized.nodes[0].sized === true && sgSized.nodes[0].w === 500 && sgSized.nodes[0].h === 200, '手动缩放标志与宽高经清洗保留（不被自适应值覆盖）');
  ok(sgSized.nodes[1].sized === false, 'sized 仅认严格布尔 true（字符串不置位）');
  ok(sg.links.length === 1 && sg.links[0].aIf === '1' && sg.links[0].aIp === '', '清洗连线字段为字符串');
  ok(sg.texts.length === 1 && sg.texts[0].x === 0 && sg.texts[0].size === 8 && sg.texts[0].color === '#1e293b' && sg.texts[0].bg === '' && sg.texts[0].align === 'left' && sg.texts[0].text === '42', '清洗文本框字段（颜色/对齐/字号回退）');
}

console.log('== 多管理地址 ==');
{
  const n = { id: 'n1', name: 'R1', mgmt: '10.0.0.1', mgmts: ['10.0.0.2', '10.0.0.1', ''] };
  ok(U.nodeMgmts(n).join(',') === '10.0.0.1,10.0.0.2', 'nodeMgmts 去重保序返回全部管理地址');
  U.setNodeMgmts(n, ['10.1.1.1', '10.1.1.2', '10.1.1.2']);
  ok(n.mgmt === '10.1.1.1' && n.mgmts.join(',') === '10.1.1.2', 'setNodeMgmts 主地址+附加地址去重');
  ok(U.splitMgmts('10.0.0.1, 10.0.0.2；10.0.0.3\n10.0.0.4').length === 4, 'splitMgmts 支持逗号/分号/换行');
  ok(U.nodeHeightFor({ mgmt: '1.1.1.1', mgmts: ['1.1.1.2'] }) === 88, '两个管理口节点高度 88');
  ok(U.nodeHeightFor({ mgmt: '1.1.1.1', mgmts: ['1.1.1.2', '1.1.1.3', '1.1.1.4'] }) === 104, '三个及以上管理口高度封顶 104');
  eq(U.nodeContentScale({ name: 'SW1' }), 1, '未手动缩放节点内容系数恒 1');
  eq(U.nodeContentScale({ name: 'SW1', w: 320, h: 112, sized: true }), 2, '等比放大 2 倍内容系数 2');
  eq(U.nodeContentScale({ name: 'SW1', w: 240, h: 56, sized: true }), 1, '仅放大宽度时内容系数取两方向较小者（高度未变不放大，防文字溢出）');
  eq(U.nodeContentScale({ name: 'SW1', w: 40, h: 24, sized: true }), 0.5, '内容系数下限 0.5');
  eq(U.nodeContentScale({ name: 'SW1', w: 2000, h: 2000, sized: true }), 4, '内容系数上限 4');
  eq(U.nodeContentScale({ name: 'SW1', w: 0, h: 0, sized: true }), 1, '异常宽高回退系数 1');
  const sg = U.sanitizeGraph([{ id: 'n2', name: 'SW', mgmt: '2.2.2.1', mgmts: ['2.2.2.2', 5, ''], web: 'http://10.0.0.1' }], [], []);
  ok(sg.nodes[0].mgmts.join(',') === '2.2.2.2,5', 'sanitizeGraph 清洗 mgmts 为字符串数组');
  ok(sg.nodes[0].web === 'http://10.0.0.1', 'sanitizeGraph 保留管理 Web 页 URL');
  const ip = U.ipPlan([{ id: 'n3', name: 'FW', type: 'firewall', mgmt: '3.3.3.1', mgmts: ['3.3.3.2'] }], []);
  ok(ip.rows.length === 2 && ip.rows[0].接口 === '管理' && ip.rows[1].接口 === '管理2' && ip.rows[1].IP === '3.3.3.2', 'IP 规划每个管理口一行');
  const v = M.validateTopology([{ id: 'a', name: 'A', mgmt: '9.9.9.9' }, { id: 'b', name: 'B', mgmt: '', mgmts: ['9.9.9.9'] }], []);
  ok(v.some(i => i.kind === 'dup-mgmt'), '附加管理地址参与重复校验');
  const cfg = U.generateConfigs([{ id: 'a', name: 'A', type: 'router', mgmt: '8.8.8.1', mgmts: ['8.8.8.2'] }], [], 'huawei', {});
  ok(cfg.includes('管理: 8.8.8.1, 8.8.8.2'), '配置生成含全部管理地址');
  const gM = M.textToGraph(M.SAMPLE_CSV);
  gM.nodes[0].mgmt = '5.5.5.1'; gM.nodes[0].mgmts = ['5.5.5.2'];
  const csv = U.buildCSV(M.graphToTableRows(gM.nodes, gM.links));
  const gM2 = M.textToGraph(csv);
  const nm = gM2.nodes.find(x => x.name === gM.nodes[0].name);
  ok(U.nodeMgmts(nm).join(',') === '5.5.5.1,5.5.5.2', '多管理口 CSV 导出→导入回环');
  // VLAN 接口（SVI）列往返：导出表头「VLAN接口」必须能映射回 vlans 角色（含掩码）
  {
    const gV = M.textToGraph('源设备,目标设备,VLAN接口\nSW1,R1,10:192.168.10.1/26;20:192.168.20.1');
    const nv = gV.nodes.find(n => n.name === 'SW1');
    ok(nv && Array.isArray(nv.vlans) && nv.vlans.length === 2 && nv.vlans[0].mask === 26 && nv.vlans[1].mask === 24, 'VLAN接口列导入（含 /mask 掩码，默认 24）');
    const csvV = U.buildCSV(M.graphToTableRows(gV.nodes, gV.links));
    const gV2 = M.textToGraph(csvV);
    const nv2 = gV2.nodes.find(n => n.name === 'SW1');
    ok(nv2 && nv2.vlans && nv2.vlans.length === 2 && nv2.vlans[0].ip === '192.168.10.1' && nv2.vlans[0].mask === 26, 'VLAN接口列导出→导入回环（掩码保留）');
  }
  // 常见表头 IP1/IP2 与端口1/端口2：数字后缀按端归属（1→源、2→目标）
  {
    const gH = M.textToGraph('设备1,接口1,IP1,设备2,接口2,IP2\nRT1,GE0/0/0,10.1.1.1,SW1,GE0/0/1,10.1.1.2');
    const lH = gH.links[0];
    ok(lH && lH.aIf === 'GE0/0/0' && lH.aIp === '10.1.1.1' && lH.bIf === 'GE0/0/1' && lH.bIp === '10.1.1.2', 'IP1/IP2 表头按端归属识别');
    const gH2 = M.textToGraph('源设备,端口1,目标设备,端口2\nRT1,GE0,SW1,GE1');
    ok(gH2.links[0] && gH2.links[0].aIf === 'GE0' && gH2.links[0].bIf === 'GE1', '端口1/端口2 表头识别');
  }
  // 公式注入前缀往返：导出时 sanitizeCell 给 =+-@ 开头加 '，导入须剥掉（导出→导入幂等）
  {
    const gQ = M.textToGraph('源设备,目标设备,备注\n-SW1,R1,-测试');
    const csvQ = U.buildCSV(M.graphToTableRows(gQ.nodes, gQ.links));
    const gQ2 = M.textToGraph(csvQ);
    ok(gQ2.nodes.some(n => n.name === '-SW1'), "公式注入 ' 前缀导出→导入不污染文本（'-SW1 → -SW1）");
  }
  // R8 导出扩展：按端管理地址/设备备注/VLAN 接口列 + 孤立节点行往返
  {
    const gE = M.textToGraph('源设备,目标设备,备注,源设备备注,目标设备备注,源管理地址,目标管理地址,源VLAN接口,目标VLAN接口\nSW1,R1,互联备注,交换机备注,路由器备注,10.1.1.1,10.1.1.2,10:192.168.10.1,20:192.168.20.1');
    const sw = gE.nodes.find(n => n.name === 'SW1'), rt = gE.nodes.find(n => n.name === 'R1');
    ok(gE.links.length === 1 && gE.links[0].note === '互联备注', '按端列导入：链路备注保持独立');
    ok(sw && U.nodeMgmts(sw).join(',') === '10.1.1.1' && sw.note === '交换机备注' && sw.vlans.length === 1 && sw.vlans[0].id === '10', '按端列导入：源端管理地址/设备备注/VLAN 接口各归其位');
    ok(rt && U.nodeMgmts(rt).join(',') === '10.1.1.2' && rt.note === '路由器备注' && rt.vlans.length === 1 && rt.vlans[0].id === '20', '按端列导入：目标端管理地址/设备备注/VLAN 接口各归其位');
    // 往返：两端各有管理地址 + 设备备注的链路不再互相挤占
    const csvE = U.buildCSV(M.graphToTableRows(gE.nodes, gE.links));
    const gE2 = M.textToGraph(csvE);
    const sw2 = gE2.nodes.find(n => n.name === 'SW1'), rt2 = gE2.nodes.find(n => n.name === 'R1');
    ok(sw2 && U.nodeMgmts(sw2).join(',') === '10.1.1.1' && sw2.note === '交换机备注', '两端各有管理地址：导出→导入回环（源端不丢）');
    ok(rt2 && U.nodeMgmts(rt2).join(',') === '10.1.1.2' && rt2.note === '路由器备注', '两端各有管理地址：导出→导入回环（目标端不丢）');
    ok(gE2.links.length === 1 && gE2.links[0].note === '互联备注', '链路备注不再串位到设备备注');
  }
  {
    // 孤立节点（无链路）导出→导入回环：含管理地址/备注/VLAN 接口
    const gI = M.textToGraph('源设备,目标设备,带宽\nSW1,R1,1000');
    const iso = { id: 'n_iso', name: '备用设备', type: 'switch', x: 0, y: 0, w: 160, h: 40, note: '', mgmt: '' };
    U.setNodeMgmts(iso, ['192.168.50.9']); iso.note = '孤立设备备注'; iso.vlans = [{ id: '30', ip: '192.168.30.1', mask: 24 }];
    gI.nodes.push(iso);
    const csvI = U.buildCSV(M.graphToTableRows(gI.nodes, gI.links));
    const gI2 = M.textToGraph(csvI);
    const iso2 = gI2.nodes.find(n => n.name === '备用设备');
    ok(gI2.nodes.length === 3 && gI2.links.length === 1, '孤立节点导出：不产生多余链路（3 节点 1 链路）');
    ok(iso2 && U.nodeMgmts(iso2).join(',') === '192.168.50.9' && iso2.note === '孤立设备备注' && iso2.vlans && iso2.vlans.length === 1 && iso2.vlans[0].id === '30', '孤立节点行导出→导入：管理地址/备注/VLAN 接口完整保留');
  }
  {
    // 单端配置的导出→导入回环：**只有一端**有管理地址/VLAN 接口时，另一端不得被写入同样的值。
    // 旧实现里「管理地址/VLAN接口」旧单列 = 源端值（无源端时取目标端），导入时又拿旧单列回填了
    // 对端——两端都有值时看不出问题，单端配置时对端会凭空多出源端的地址（真实数据串台）。
    const gOne = M.textToGraph('源设备,目标设备\nSW1,R1');
    const sw = gOne.nodes.find(n => n.name === 'SW1'), rt = gOne.nodes.find(n => n.name === 'R1');
    U.setNodeMgmts(sw, ['10.9.9.1']);
    sw.vlans = [{ id: '10', ip: '10.9.10.1', mask: 24 }];
    sw.note = '只有源端有配置';
    const csvOne = U.buildCSV(M.graphToTableRows(gOne.nodes, gOne.links));
    const gOne2 = M.textToGraph(csvOne);
    const sw2 = gOne2.nodes.find(n => n.name === 'SW1'), rt2 = gOne2.nodes.find(n => n.name === 'R1');
    ok(sw2 && U.nodeMgmts(sw2).join(',') === '10.9.9.1' && sw2.vlans && sw2.vlans.length === 1 && sw2.vlans[0].id === '10', '单端配置回环：源端管理地址/VLAN 接口保留');
    ok(rt2 && U.nodeMgmts(rt2).length === 0 && !(rt2.vlans && rt2.vlans.length), '单端配置回环：目标端保持为空（旧单列不得回填对端）');
    // 反向：只有目标端有配置
    const gOneR = M.textToGraph('源设备,目标设备\nSW1,R1');
    const rtR = gOneR.nodes.find(n => n.name === 'R1');
    U.setNodeMgmts(rtR, ['10.9.9.2']);
    rtR.vlans = [{ id: '20', ip: '10.9.20.1', mask: 24 }];
    const csvR = U.buildCSV(M.graphToTableRows(gOneR.nodes, gOneR.links));
    const gOneR2 = M.textToGraph(csvR);
    const swR2 = gOneR2.nodes.find(n => n.name === 'SW1'), rtR2 = gOneR2.nodes.find(n => n.name === 'R1');
    ok(rtR2 && U.nodeMgmts(rtR2).join(',') === '10.9.9.2' && rtR2.vlans && rtR2.vlans.length === 1, '单端配置回环（反向）：目标端配置保留');
    ok(swR2 && U.nodeMgmts(swR2).length === 0 && !(swR2.vlans && swR2.vlans.length), '单端配置回环（反向）：源端保持为空');
    // 旧格式（只有旧单列、无按端列）仍按旧语义回退：源端为空则给源端
    const gLegacy = M.textToGraph('源设备,目标设备,管理地址\nSW1,R1,10.7.7.7');
    const swL = gLegacy.nodes.find(n => n.name === 'SW1');
    ok(swL && U.nodeMgmts(swL).join(',') === '10.7.7.7', '旧格式（仅旧单列）回退语义保留：管理地址落到源端');
  }
  // M1：非法/重复 id 与 type 清洗
  const bad = U.sanitizeGraph(
    [{ id: 'n" onload="x', name: 'A', type: 'r" onload="x' }, { id: 'n1', name: 'B' }, { id: 'n1', name: 'C' }],
    [{ id: 'l1', a: 'n" onload="x', b: 'n1' }],
    [{ id: 't" onload="x', text: 'x' }]
  );
  ok(bad.nodes.length === 3 && new Set(bad.nodes.map(n => n.id)).size === 3, '非法/重复节点 id 被替换且无重复');
  ok(bad.nodes.every(n => /^[A-Za-z0-9_-]{1,64}$/.test(n.id) && /^[A-Za-z0-9_-]{1,64}$/.test(n.type)), '节点 id/type 均为安全字符');
  ok(bad.links.length === 1 && bad.nodes.some(n => n.name === 'A' && n.id === bad.links[0].a) && bad.nodes.some(n => n.name === 'B' && n.id === bad.links[0].b), '连线端点随 id 重映射');
  ok(bad.texts.length === 1 && /^[A-Za-z0-9_-]{1,64}$/.test(bad.texts[0].id), '文本框非法 id 被替换');
  const td = U.sanitizeTypeData(
    { 'bad" key': { c1: '#ff0000' }, router: { c1: '#00ff00' } },
    [{ key: 'x" onclick="x', label: '坏' }, { key: 'router', label: '冲突' }, { key: 'ct1', label: '好' }]
  );
  ok(!td.overrides['bad" key'] && td.overrides.router && td.overrides.router.c1 === '#00ff00', '非法 override key 丢弃，合法保留');
  ok(td.customTypes.length === 3 && td.customTypes.every(t => /^[A-Za-z0-9_-]{1,64}$/.test(t.key)) && !td.customTypes.some(t => t.key === 'router') && td.customTypes.some(t => t.label === '好' && t.key === 'ct1'), '自定义类型 key 安全化且不与内置冲突');
}

console.log('== Web 地址规范化 ==');
{
  ok(U.normalizeWebUrl('10.255.0.1') === 'http://10.255.0.1', '无协议自动补 http');
  ok(U.normalizeWebUrl('https://x.com') === 'https://x.com' && U.normalizeWebUrl('http://x.com/path') === 'http://x.com/path', 'http(s) 原样保留');
  ok(U.normalizeWebUrl('javascript:alert(1)') === null && U.normalizeWebUrl('file:///C:/x') === null && U.normalizeWebUrl('') === null && U.normalizeWebUrl('  ') === null, '拒绝非 http(s) 协议与空值');
}

console.log('== 布局 ==');
const posBefore = g1.nodes.map(n => [n.x, n.y]);
Layout.layoutNow(g1.nodes, g1.links, 200);
const posAfter = g1.nodes.map(n => [n.x, n.y]);
ok(posAfter.every(([x, y]) => Number.isFinite(x) && Number.isFinite(y)), '布局坐标有限');
const maxMove = Math.max(...g1.nodes.map((n, i) => Math.hypot(n.x - posBefore[i][0], n.y - posBefore[i][1])));
ok(maxMove > 10, '布局产生移动（' + maxMove.toFixed(1) + 'px）');
let minPair = Infinity;
for (let i = 0; i < g1.nodes.length; i++)
  for (let j = i + 1; j < g1.nodes.length; j++)
    minPair = Math.min(minPair, Math.hypot(g1.nodes[i].x - g1.nodes[j].x, g1.nodes[i].y - g1.nodes[j].y));
ok(minPair > 100, '布局后节点无重叠（最近 ' + minPair.toFixed(0) + 'px）');
// 矩形零遮挡：任意两节点矩形不相交
let overlap = 0;
for (let i = 0; i < g1.nodes.length; i++)
  for (let j = i + 1; j < g1.nodes.length; j++) {
    const a = g1.nodes[i], b = g1.nodes[j];
    if (a.x < b.x + b.w && b.x < a.x + a.w && a.y < b.y + b.h && b.y < a.y + a.h) overlap++;
  }
ok(overlap === 0, '布局后矩形零遮挡（碰撞对=' + overlap + '）');
// 大图（50 节点随机链）同样零重叠
const big = { nodes: [], links: [] };
for (let i = 0; i < 50; i++) {
  big.nodes.push({ id: 'n' + i, name: '设备' + i + '号', type: 'switch', x: 0, y: 0, w: 160 + (i % 3) * 30, h: 56 });
  if (i > 0) big.links.push({ id: 'l' + i, a: 'n' + (i - 1), b: 'n' + i, aIf: '', aIp: '', bIf: '', bIp: '', bw: '', note: '' });
}
Layout.layoutNow(big.nodes, big.links, 400);
let bigOverlap = 0;
for (let i = 0; i < 50; i++)
  for (let j = i + 1; j < 50; j++) {
    const a = big.nodes[i], b = big.nodes[j];
    if (a.x < b.x + b.w && b.x < a.x + a.w && a.y < b.y + b.h && b.y < a.y + a.h) bigOverlap++;
  }
ok(bigOverlap === 0, '50 节点布局零遮挡（碰撞对=' + bigOverlap + '）');



};

if (require.main === module) {
  module.exports()
    .then(() => process.exit(H.finish() ? 1 : 0))
    .catch((err) => { console.error(err); process.exit(1); });
}
