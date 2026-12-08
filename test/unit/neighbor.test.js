// @ts-check
/* NetTopo 分域测试：LLDP/CDP、MAC/ARP 与接口总表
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
console.log('== LLDP/CDP 邻居表解析 ==');
{
  // 思科 CDP 表格（Local Intrfce 含单空格 "Gig 0/1"，靠 2+ 空格分列 + 数字 Holdtme 定位）
  const cdp = [
    'Capability Codes: R - Router, T - Trans Bridge, S - Switch, H - Host, I - IGMP,',
    'r - Repeater, P - Phone, D - Remote Device, C - CVTA, M - Two-port Mac Relay',
    '',
    'Device ID        Local Intrfce     Holdtme    Capability  Platform  Port ID',
    'SW2              Gig 0/1           167         S I       WS-C2960   Gig 0/24',
    'R2.cisco.com     Gig 0/2           152          R S I    CISCO3925  Gig 0/0',
    'AP1              Gig 0/3           140        T          AIR-AP     Gi 0',
    ''
  ].join('\n');
  const rc = U.parseNeighbors(cdp);
  ok(rc.ok && rc.format === 'cdp-table' && rc.entries.length === 3, 'CDP 表格识别 3 条（' + (rc.entries || []).length + '）');
  eq(rc.entries[0].localIf, 'Gig0/1', 'CDP 本端接口（去空格）');
  eq(rc.entries[0].peer, 'SW2', 'CDP 对端设备');
  eq(rc.entries[0].peerIf, 'Gig0/24', 'CDP 对端接口');
  eq(rc.entries[2].peerIf, 'Gi0', 'CDP 短接口名');
  // 华为 LLDP 简表
  const hw = [
    '<SW1>display lldp neighbor brief',
    'Local Intf     Neighbor Dev             Neighbor Intf     Exptime',
    'GE0/0/1        core-sw2                 GE0/0/24          105',
    'GE0/0/2        FW1                      GE0/0/3           96',
    ''
  ].join('\n');
  const rh = U.parseNeighbors(hw);
  ok(rh.ok && rh.entries.length === 2, '华为 LLDP 简表识别 2 条');
  eq(rh.entries[0].peer, 'core-sw2', 'LLDP 简表对端设备');
  eq(rh.entries[1].peerIf, 'GE0/0/3', 'LLDP 简表对端接口');
  // 华为详细块（键值对）
  const hwBlock = [
    '<R1>display lldp neighbor',
    '-----',
    'Local Intf : GigabitEthernet0/0/0',
    'Neighbor Chassis Id : 00e0-fc12-3456',
    'Neighbor System Name : core-sw1',
    'Neighbor Port Id : GigabitEthernet0/0/1',
    'Neighbor Port VLAN ID : 100',
    '-----',
    'Local Intf : GigabitEthernet0/0/1',
    'Neighbor System Name : FW-beijing',
    'Neighbor Port Id : Ten-GigabitEthernet1/0/1',
    ''
  ].join('\n');
  const rb = U.parseNeighbors(hwBlock);
  ok(rb.ok && rb.entries.length === 2, '华为详细块识别 2 条');
  eq(rb.entries[0].peer, 'core-sw1', '详细块对端 System Name');
  eq(rb.entries[0].peerIf, 'GigabitEthernet0/0/1', '详细块对端 Port Id');
  ok(rb.entries[0].peerIf !== '100', 'Port VLAN ID 不误当接口');
  // 思科 CDP detail 块（Device ID 起始 + Interface 行）
  const cdpDetail = [
    'Total cdp entries displayed : 2',
    'Device ID: SW2.example.com',
    'Entry address(es):',
    '  IP address: 10.0.0.2',
    'Interface: GigabitEthernet0/1,  Address(es):',
    'Port ID (outgoing port): GigabitEthernet0/24',
    '-----',
    'Device ID: R2.example.com',
    'Interface: GigabitEthernet0/2',
    'Port ID (outgoing port): Serial0/1/0',
    ''
  ].join('\n');
  const rd = U.parseNeighbors(cdpDetail);
  ok(rd.ok && rd.entries.length === 2, 'CDP detail 块识别 2 条');
  eq(rd.entries[0].localIf, 'GigabitEthernet0/1', 'CDP detail 本端接口');
  eq(rd.entries[1].peerIf, 'Serial0/1/0', 'CDP detail 对端接口');
  // 华为/H3C verbose 段头形态（GE0/0/1 has 1 neighbor(s):）
  const hasForm = [
    '<SW1>display lldp neighbor',
    'GigabitEthernet0/0/1 has 1 neighbor(s):',
    '  Neighbor index : 1',
    '  Chassis ID : 00e0-fc12-3456',
    '  Port ID : GigabitEthernet0/0/24',
    '  System Name : core-sw1',
    'GigabitEthernet0/0/2 has 1 neighbor(s):',
    '  Port ID : Ethernet0/0/3',
    '  System Name : FW1',
    ''
  ].join('\n');
  const rf = U.parseNeighbors(hasForm);
  ok(rf.ok && rf.entries.length === 2, 'has-neighbor 段头识别 2 条');
  eq(rf.entries[0].localIf, 'GigabitEthernet0/0/1', '段头本端接口');
  eq(rf.entries[1].peer, 'FW1', '段头对端设备');
  // 段头多邻居（堆叠/挂 hub）：第 2+ 个 Device ID 继承本段 localIf（此前被静默丢弃）
  const hasMulti = [
    'GigabitEthernet0/0/1 has 2 neighbor(s):',
    '  Device ID: SW2',
    '  Port ID : GigabitEthernet0/0/24',
    '  Device ID: SW3',
    '  Port ID : GigabitEthernet0/0/23',
    ''
  ].join('\n');
  const rg = U.parseNeighbors(hasMulti);
  ok(rg.ok && rg.entries.length === 2, '段头下 2 个邻居均识别（不静默丢弃）');
  eq(rg.entries[0].localIf, 'GigabitEthernet0/0/1', '第 1 邻居本端接口');
  eq(rg.entries[1].localIf, 'GigabitEthernet0/0/1', '第 2 邻居继承本端接口');
  eq(rg.entries[1].peer, 'SW3', '第 2 邻居对端设备');
  // 思科 detail：Interface 与 Port ID (outgoing port) 同行（此前 Port ID 被吞、对端接口全空）
  const cdpSameLine = [
    'Device ID: SW2.lab',
    'IP address: 10.1.1.2',
    'Interface: GigabitEthernet0/1,  Port ID (outgoing port): GigabitEthernet0/24',
    ''
  ].join('\n');
  const rsl = U.parseNeighbors(cdpSameLine);
  ok(rsl.ok && rsl.entries.length === 1, 'CDP detail 同行双键识别 1 条');
  eq(rsl.entries[0].localIf, 'GigabitEthernet0/1', '同行双键本端接口');
  eq(rsl.entries[0].peerIf, 'GigabitEthernet0/24', '同行双键对端接口（二次提取）');
  // 思科 show lldp neighbors 标准表格（表头无 neighbor 字样）
  const ciscoLldp = [
    'SW1#show lldp neighbors',
    'Capability Codes:',
    '',
    'Device ID           Local Intf     Hold-time  Capability     Port ID',
    'SW2.lab             Gi1/0/1        120        B,R            Gi1/0/24',
    'FW1.lab             Gi1/0/2        110        R              Gi1/0/3',
    ''
  ].join('\n');
  const rcl = U.parseNeighbors(ciscoLldp);
  ok(rcl.ok && rcl.entries.length === 2, '思科 LLDP 标准表格识别 2 条（' + (rcl.entries || []).length + '）');
  eq(rcl.entries[0].localIf, 'Gi1/0/1', '思科 LLDP 本端接口');
  eq(rcl.entries[0].peerIf, 'Gi1/0/24', '思科 LLDP 对端接口');
  // H3C verbose 段头（neighbor-information of port N[接口]）+ Neighbors' 键名
  const h3cVerbose = [
    '<SW1>display lldp neighbor-information verbose',
    'LLDP neighbor-information of port 1[GigabitEthernet1/0/1]:',
    "  Neighbors' system name : SW2",
    "  Neighbors' port ID : GigabitEthernet1/0/24",
    'LLDP neighbor-information of port 2[GigabitEthernet1/0/2]:',
    "  Neighbors' system name : FW1",
    "  Neighbors' port ID : Ten-GigabitEthernet1/0/3",
    ''
  ].join('\n');
  const rh3 = U.parseNeighbors(h3cVerbose);
  ok(rh3.ok && rh3.entries.length === 2, 'H3C verbose 段头识别 2 条（' + (rh3.entries || []).length + '）');
  eq(rh3.entries[0].localIf, 'GigabitEthernet1/0/1', 'H3C verbose 本端接口（方括号提取）');
  eq(rh3.entries[1].peerIf, 'Ten-GigabitEthernet1/0/3', 'H3C verbose 对端接口');
  // CDP 表格超长 Device ID 换行（独占一行）：续行拼接
  const cdpWrap = [
    'Device ID        Local Intrfce     Holdtme    Capability  Platform  Port ID',
    'SW3.core.lab.local',
    '                 Gig 0/4           150        S I         WS-C2960  Gig 0/24',
    ''
  ].join('\n');
  const rcw = U.parseNeighbors(cdpWrap);
  ok(rcw.ok && rcw.entries.length === 1, 'CDP 表格换行 Device ID 拼接识别（' + (rcw.entries || []).length + '）');
  eq(rcw.entries[0].peer, 'SW3.core.lab.local', '换行 Device ID 对端设备');
  eq(rcw.entries[0].localIf, 'Gig0/4', '换行续行本端接口');
  eq(rcw.entries[0].peerIf, 'Gig0/24', '换行续行对端接口');
  // 非邻居文本：解析失败并给提示
  const rn = U.parseNeighbors('hello world\nnothing here\n');
  ok(!rn.ok && rn.error, '无关文本解析失败并带提示');
  // 合并进图：新建设备/连线、同名复用、重复导入幂等
  const nodes = [{ id: 'n1', name: 'SW1', type: 'switch', x: 0, y: 0, w: 160, h: 56 }];
  const links = [];
  const ent = [
    { localIf: 'GE0/0/1', peer: 'SW2', peerIf: 'GE0/0/24' },
    { localIf: 'GE0/0/2', peer: 'FW1', peerIf: 'GE0/0/3' }
  ];
  const m1 = U.applyNeighbors(nodes, links, 'n1', ent, {});
  ok(m1.ok && m1.addedNodes === 2 && m1.addedLinks === 2, '合并：新建 2 设备 2 连线');
  ok(nodes.length === 3 && links.length === 2, '合并后图规模');
  ok(nodes.find(n => n.name === 'FW1').type === 'firewall', '新建设备类型按名称推断');
  ok(links[0].a === 'n1' && links[0].aIf === 'GE0/0/1' && links[0].bIf === 'GE0/0/24', '连线两端接口正确');
  const m2 = U.applyNeighbors(nodes, links, 'n1', ent, {});
  ok(m2.addedNodes === 0 && m2.addedLinks === 0 && m2.skipped === 2, '重复导入幂等（跳过 2 条）');
  // 已有链路（接口一致但方向相反）不重复创建；空缺接口回填
  const nodes2 = [
    { id: 'a', name: 'A', type: 'switch', x: 0, y: 0, w: 160, h: 56 },
    { id: 'b', name: 'B', type: 'switch', x: 0, y: 0, w: 160, h: 56 }
  ];
  const links2 = [{ id: 'l1', a: 'b', b: 'a', aIf: 'GE0/0/24', aIp: '', bIf: '', bIp: '', bw: '', note: '', agg: '' }];
  const m3 = U.applyNeighbors(nodes2, links2, 'a', [{ localIf: 'GE0/0/1', peer: 'B', peerIf: 'GE0/0/24' }], {});
  ok(m3.addedLinks === 0 && m3.updatedLinks === 1, '反向已有链路回填空缺接口（不新建）');
  eq(links2[0].bIf, 'GE0/0/1', '回填 A 端（本端）接口');
  // 自环/无效条目跳过
  const m4 = U.applyNeighbors(nodes, links, 'n1', [
    { localIf: 'GE0/0/9', peer: 'SW1', peerIf: 'GE0/0/8' },
    { localIf: '', peer: 'X', peerIf: '' }
  ], {});
  ok(m4.skipped === 2 && !nodes.some(n => n.name === 'X'), '自环与无效条目跳过');
}

console.log('== MAC/ARP 表解析与终端定位（normMac / canonIfname / parseArpMacTables / traceMacHops） ==');
{
  // normMac：四种写法归一，非法拒绝
  eq(U.normMac('aabb.cc00.0100'), 'aa:bb:cc:00:01:00', 'normMac：思科点分');
  eq(U.normMac('A4BB-6D11-2233'), 'a4:bb:6d:11:22:33', 'normMac：华为连分');
  eq(U.normMac('AA-BB-CC-DD-EE-FF'), 'aa:bb:cc:dd:ee:ff', 'normMac：连字符大写');
  eq(U.normMac('aabbccddeeff'), 'aa:bb:cc:dd:ee:ff', 'normMac：裸 12 位');
  eq(U.normMac('动态'), '', 'normMac：中文拒绝');
  eq(U.normMac('aa:bb:cc:dd:ee'), '', 'normMac：位数不足拒绝');
  eq(U.normMac('zz:bb:cc:dd:ee:ff'), '', 'normMac：非十六进制拒绝');
  // canonIfname：跨厂家接口名规范化
  eq(U.canonIfname('GigabitEthernet1/0/1'), 'ge1/0/1', 'canon：全名展开');
  eq(U.canonIfname('GE1/0/1'), 'ge1/0/1', 'canon：华为 GE');
  eq(U.canonIfname('Gi1/0/1'), 'ge1/0/1', 'canon：思科缩写');
  eq(U.canonIfname('Ten-GigabitEthernet1/0/3'), 'xge1/0/3', 'canon：Ten-GigabitEthernet');
  eq(U.canonIfname('TE1/0/3'), 'xge1/0/3', 'canon：TE 缩写');
  eq(U.canonIfname('XGE1/0/3'), 'xge1/0/3', 'canon：XGE');
  eq(U.canonIfname('Eth-Trunk1'), 'lag1', 'canon：Eth-Trunk');
  eq(U.canonIfname('Port-channel10'), 'lag10', 'canon：Port-channel');
  eq(U.canonIfname('Po1'), 'lag1', 'canon：Po 缩写');
  eq(U.canonIfname('Vlanif100'), 'vlanif100', 'canon：Vlanif');
  eq(U.canonIfname('Vlan-interface100'), 'vlanif100', 'canon：H3C Vlan-interface');
  eq(U.canonIfname('MEth0/0/0'), 'meth0/0/0', 'canon：MEth 管理口');
  eq(U.canonIfname('eth0'), 'eth0', 'canon：Linux 原样');
  eq(U.canonIfname('Ethernet0/1'), 'eth0/1', 'canon：Ethernet');
  eq(U.canonIfname(''), '', 'canon：空串');
  // buildLinkFlow：链路实时流量叠加（设备+规范化接口名对齐连线两端，计算利用率）
  {
    const lfNodes = [
      { id: 'ra', name: 'RA' }, { id: 'rb', name: 'RB' }, { id: 'rc', name: 'RC' }
    ];
    const lfLinks = [
      { id: 'l1', a: 'ra', b: 'rb', aIf: 'GE0/0/1', bIf: 'GigabitEthernet0/0/1', bw: 1000 },
      { id: 'l2', a: 'ra', b: 'rc', aIf: 'GE0/0/2', bIf: 'Ten-GigabitEthernet1/0/1', bw: 1000 },
      { id: 'l3', a: 'rb', b: 'rc', aIf: 'GE0/0/9', bIf: 'XGE1/0/2', bw: 10000 }
    ];
    const t0 = 1700000000000;
    const traffic = {
      ra: { ts: t0, ifs: [
        { n: 'GigabitEthernet0/0/1', oper: 'up', speed: 1e9, in: 2e8, out: 6e8 },   // 60% of 1Gbps（与 rb 端取峰值更大者）
        { n: 'GigabitEthernet0/0/2', oper: 'up', speed: 0, in: 2e9, out: 1e8 }      // 接口速率缺失回退连线带宽 1000Mbps → 200%
      ] },
      rb: { ts: t0, ifs: [
        { n: 'GE0/0/1', oper: 'up', speed: 1e9, in: 1e8, out: 2e8 },                // 峰值 2e8 < ra 端 6e8
        { n: 'GE0/0/9', oper: 'down', speed: 1e9, in: null, out: null }             // 尚无速率样本但有 oper
      ] },
      rc: { ts: t0 - 20 * 60000, ifs: [
        { n: 'XGE1/0/2', oper: 'up', speed: 1e9, in: 5e7, out: 5e7 }                // 采样 20 分钟前 → stale
      ] }
    };
    const lf = U.buildLinkFlow(lfNodes, lfLinks, traffic, { now: t0 });
    ok(lf.l1 && Math.abs(lf.l1.util - 0.6) < 1e-9 && lf.l1.speedBps === 1e9, '链路流量：两端取峰值更大端，利用率按接口速率');
    ok(lf.l1.inBps === 2e8 && lf.l1.outBps === 6e8 && lf.l1.oper === 'up', '链路流量：携带收发速率与接口状态');
    ok(lf.l2 && Math.abs(lf.l2.util - 2) < 1e-9 && lf.l2.speedBps === 1e8 * 10, '链路流量：接口速率缺失回退连线带宽（Mbps 换算，可 >1）');
    ok(lf.l3 && lf.l3.oper === 'down' && lf.l3.stale === true, '链路流量：对端过期采样标记 stale，DOWN 状态透出');
    ok(!('l9' in lf), '链路流量：无采样连线不出现');
    const lfNone = U.buildLinkFlow(lfNodes, lfLinks, null, { now: t0 });
    eq(Object.keys(lfNone).length, 0, '链路流量：traffic 为空返回空对象');
    const lfFirst = U.buildLinkFlow(lfNodes, [lfLinks[0]], { ra: { ts: t0, ifs: [{ n: 'GE0/0/1', oper: 'up', speed: 1e9, in: null, out: null }] } }, { now: t0 });
    eq(Object.keys(lfFirst).length, 0, '链路流量：仅首采无速率样本不出结果');
  }
  // INSPECT_PRESETS + checkInspectCommands：批量巡检命令预设全部只读、白名单拦截配置类命令
  {
    const presets = U.INSPECT_PRESETS;
    for (const k of Object.keys(presets)) {
      ok(Array.isArray(presets[k]) && presets[k].length >= 4 && presets[k].length <= 16, '巡检预设 ' + k + '：命令数在 4~16（runOneShot 上限内）');
      ok(U.checkInspectCommands(presets[k]).ok === true, '巡检预设 ' + k + '：全部通过只读白名单');
    }
    ok(U.checkInspectCommands(['system-view', 'display version']).ok === false, '白名单拒绝进入配置模式（system-view）');
    ok(U.checkInspectCommands(['show version', 'undo stelnet']).ok === false, '白名单拒绝 undo/关闭类命令');
    ok(U.checkInspectCommands(['display version', 'conf t', 'terminal length 0']).ok === false, '白名单拒绝 conf t');
    ok(U.checkInspectCommands(['screen-length 0 temporary', 'screen-length disable', 'terminal length 0', 'terminal monitor', 'uname -a', 'uptime', 'free -m', 'df -h', 'ip neigh', 'ip -br addr']).ok === true, '白名单放行关分页与 Linux 只读命令');
    ok(U.checkInspectCommands(['display version']).ok === true && U.checkInspectCommands([]).ok === true, '白名单：空命令集视为通过（拒绝逻辑在 runOneShot）');
    ok(U.checkInspectCommands(['display version ' + 'x'.repeat(300)]).ok === false, '白名单拒绝超长命令');
    ok(U.checkInspectCommands('display version').ok === false, '白名单：非数组输入拒绝（防误用）');
    // FortiGate get 前缀（只读查询）：放行 get、拒绝 execute / config / set（其写与执行类前缀）
    ok(U.checkInspectCommands(['get system status', 'get system performance status']).ok === true, '白名单放行 FortiGate get 只读查询');
    ok(U.checkInspectCommands(['get system status', 'execute reboot']).ok === false, '白名单拒绝 execute 执行类命令');
    ok(U.checkInspectCommands(['config system global']).ok === false, '白名单拒绝 config 配置类命令');
    ok(U.checkInspectCommands(['set admin-port 8443']).ok === false, '白名单拒绝 set 写命令');
    // 厂家覆盖：锐捷 OID 预填（公开 MIB 口径）、Juniper/FortiGate 巡检与取证命令集存在且过白名单
    const rj = U.snmpVendorByEnterprise(4881);
    ok(rj && rj.cpu && rj.cpu.oid && rj.mem && rj.mem.oid, '锐捷：CPU/内存 OID 已按 RG-PLATFORMCOMMON-MIB 预填');
    eq(rj.verified, 'doc', '锐捷：标记为文档口径（面板提示先 snmpwalk 核对）');
    ok(Array.isArray(U.INSPECT_PRESETS.juniper) && U.INSPECT_PRESETS.juniper.length >= 4, '巡检预设：Juniper Junos 命令集存在');
    ok(Array.isArray(U.INSPECT_PRESETS.fortinet) && U.INSPECT_PRESETS.fortinet.every(c => /^get /.test(c)), '巡检预设：FortiGate 命令集全部为 get 只读');
    ok(Array.isArray(U.EVIDENCE_PRESETS.juniper) && Array.isArray(U.EVIDENCE_PRESETS.fortinet), '取证预设：Juniper / FortiGate 命令集存在');
    ok(U.INSPECT_PRESETS.auto.indexOf('get system status') >= 0, '自动尝试集：含 FortiGate get（同双厂家混试语义，失败命令跳过）');
  }
  // parseArpMacTables：多厂家混合文本一次解析
  const mixed = [
    'System ARP cache:',
    'Internet  10.1.1.10          5   aabb.cc00.0100  ARPA   GigabitEthernet0/1',
    '  192.168.1.10        a4bb-6d11-2234   15      D       GE0/0/1',
    '192.168.1.10 dev eth0 lladdr aa:bb:cc:dd:ee:ff REACHABLE',
    'MAC Address    VLAN/VSI/BD   Learned-From-Type   Interfaces',
    ' a4bb-6d11-2233 100           Dynamic             GE0/0/2',
    '   1    aabb.cc00.0101    DYNAMIC     Gi0/2',
    '--More--',
    '<SW1>'
  ].join('\n');
  const pm = U.parseArpMacTables(mixed);
  eq(pm.arp.length, 3, 'ARP 行：思科/华为/ip neigh 各 1（共 3）');
  ok(pm.arp.some(r => r.ip === '10.1.1.10' && r.mac === 'aa:bb:cc:00:01:00' && r.ifn === 'GigabitEthernet0/1'), '思科 show ip arp 行解析');
  ok(pm.arp.some(r => r.ip === '192.168.1.10' && r.mac === 'a4:bb:6d:11:22:34' && r.ifn === 'GE0/0/1'), '华为 display arp 行解析');
  ok(pm.arp.some(r => r.ip === '192.168.1.10' && r.mac === 'aa:bb:cc:dd:ee:ff' && r.ifn === 'eth0'), 'Linux ip neigh 行解析');
  eq(pm.mac.length, 2, 'MAC 行：华为/思科各 1（表头与 More/提示符跳过）');
  ok(pm.mac.some(r => r.mac === 'a4:bb:6d:11:22:33' && r.vlan === '100' && r.ifn === 'GE0/0/2'), '华为 display mac-address 行解析');
  ok(pm.mac.some(r => r.mac === 'aa:bb:cc:00:01:01' && r.vlan === '1' && r.ifn === 'Gi0/2'), '思科 show mac address-table 行解析');
  eq(U.parseArpMacTables('hello\nworld').arp.length + U.parseArpMacTables('hello').mac.length, 0, '无 MAC 文本安全返回空');
  // traceMacHops：IP → ARP 命中解析 MAC → 沿拓扑跨厂家接口逐跳 → 末端
  const tNodes = [
    { id: 'r1', name: 'R1', mgmt: '10.0.0.1' },
    { id: 'sw1', name: 'SW1', mgmt: '10.0.0.2' },
    { id: 'sw2', name: 'SW2', mgmt: '10.0.0.3' },
    { id: 'pc', name: 'PC-87', mgmt: '192.168.1.87' }
  ];
  const tLinks = [
    { id: 'tl1', a: 'r1', b: 'sw1', aIf: 'GE0/0', bIf: 'GigabitEthernet0/1' },
    { id: 'tl2', a: 'sw1', b: 'sw2', aIf: 'Gi0/24', bIf: 'GE1/0/24' },
    { id: 'tl3', a: 'sw2', b: 'pc', aIf: 'Ethernet0/3', bIf: 'eth0' }
  ];
  const qr = {
    r1: { arp: [{ ip: '192.168.1.87', mac: 'a4:bb:6d:11:22:33', ifn: 'GE0/0', vlan: '' }], mac: [] },
    sw1: { arp: [], mac: [{ mac: 'a4bb-6d11-2233', vlan: '100', ifn: 'GigabitEthernet0/1' }, { mac: 'a4bb-6d11-2233', vlan: '100', ifn: 'Gi0/24' }] },
    sw2: { arp: [], mac: [{ mac: 'a4bb-6d11-2233', vlan: '100', ifn: 'GE1/0/24' }, { mac: 'a4bb-6d11-2233', vlan: '100', ifn: 'Ethernet0/3' }] }
  };
  const tt = U.traceMacHops(tNodes, tLinks, qr, { ip: '192.168.1.87' });
  ok(tt.ok && tt.mac === 'a4:bb:6d:11:22:33', '定位：IP 经 ARP 解析出 MAC');
  eq(tt.sightings.length, 5, '定位：R1→SW1→SW2 五处命中（跨厂家接口匹配）');
  ok(tt.sightings.some(s => s.nodeId === 'sw1' && s.ifn === 'Gi0/24' && s.next.length && s.next[0].nodeId === 'sw2'), 'SW1 Gi0/24 下一跳 SW2（Gi↔GE1/0/24 规范化匹配）');
  ok(tt.unqueried.includes('pc'), '拓扑下游 PC 未采集 → 记入 unqueried');
  eq(tt.selfHits.length, 1, '目标 IP 同为 PC 管理地址 → selfHits');
  // 直接给 MAC：同样全链路命中
  const tt2 = U.traceMacHops(tNodes, tLinks, qr, { mac: 'A4BB-6D11-2233' });
  ok(tt2.ok && tt2.sightings.length === 5, '定位：直接给 MAC 同样全链路命中');
  // 接入端口（无拓扑下游）：断开 PC 侧连线后 Ethernet0/3 成为 terminal
  const tt3 = U.traceMacHops(tNodes, tLinks.slice(0, 2), qr, { ip: '192.168.1.87' });
  ok(tt3.terminals.some(x => x.nodeId === 'sw2' && x.ifn === 'Ethernet0/3'), '无下游 sighting 记为接入端口候选');
  // 无命中：明确失败
  const tt4 = U.traceMacHops(tNodes, tLinks, {}, { ip: '9.9.9.9' });
  ok(!tt4.ok && tt4.error, '无采集数据时明确失败并提示');
  // 采集范围内有设备数据但 ARP/MAC 均无目标：明确失败（目标 IP 也不是任何设备管理地址）
  const tt5 = U.traceMacHops(tNodes, tLinks, { sw1: { arp: [], mac: [{ mac: '11:22:33:44:55:66', vlan: '1', ifn: 'Gi0/1' }] } }, { ip: '9.9.9.9' });
  ok(tt5.ok === false && tt5.error, '仅有他机 MAC 无目标命中：明确失败');
}

console.log('== 接口总表行构建 ==');
{
  const nodes = [
    { id: 'a', name: 'ASW', type: 'switch', x: 0, y: 0, w: 160, h: 56 },
    { id: 'b', name: 'BSW', type: 'switch', x: 0, y: 0, w: 160, h: 56 },
    { id: 'c', name: 'CR', type: 'router', x: 0, y: 0, w: 160, h: 56 }
  ];
  const links = [
    { id: 'l1', a: 'a', b: 'b', aIf: 'GE1/0/24', aIp: '10.0.0.1', aMask: 24, aL2: false, aVlan: '', aVlanMode: '', bIf: 'GE0/0/24', bIp: '10.0.0.2', bMask: 24, bL2: true, bVlan: '10', bVlanMode: 'access', agg: 'Eth-Trunk1', note: '上联', bw: 1000 },
    { id: 'l2', a: 'a', b: 'c', aIf: 'GE1/0/1', aIp: '10.0.1.1', aMask: 30, aL2: false, aVlan: '', aVlanMode: '', bIf: '', bIp: '', bMask: 24, bL2: false, bVlan: '', bVlanMode: '', agg: '', note: '' }
  ];
  const rows = U.buildIfTableRows(nodes, links);
  eq(rows.length, 3, '接口总表行数（bIf 为空的一端不生成）');
  eq(rows[0].nodeName, 'ASW', '按设备名排序');
  ok(rows[0].ifn === 'GE1/0/1' && rows[1].ifn === 'GE1/0/24', '同设备行按接口名数值序');
  ok(rows[2].side === 'b' && rows[2].l2 === true && rows[2].vlan === '10', 'b 端行携带二层/VLAN');
  ok(rows[1].agg === 'Eth-Trunk1' && rows[1].peerName === 'BSW' && rows[1].peerIf === 'GE0/0/24', '行携带聚合组与对端信息');
  eq(rows[1].key, 'l1|a', '行 key = 链路id|端');
  eq(U.buildIfTableRows([], []).length, 0, '空图无行');
}


};

if (require.main === module) {
  module.exports()
    .then(() => process.exit(H.finish() ? 1 : 0))
    .catch((err) => { console.error(err); process.exit(1); });
}
