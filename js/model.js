// @ts-check
/* ============================================================
 * NetTopo model.js —— 数据模型：表格解析 / 表头映射 / 图构建 / 导出
 * ============================================================ */
(function (global) {
'use strict';
const U = global.TopoUtil;

/* ---------- 表头角色 ----------
 * sa=源设备 si=源接口 sip=源IP sb=目标设备 sii=目标接口 sib=目标IP
 * bw=带宽 note=备注
 */
const ROLE_SETS = {
  sa:  ['源设备', '设备a', '设备1', '主机a', '主机1', 'a设备', 'a端设备', 'a端', '源', '源主机',
        'sourcedevice', 'sourcedev', 'source', 'srchost', 'devicea', 'dev_a', 'dev1', 'nodea', 'namea', 'a_device', 'srca', 'a'],
  si:  ['源接口', '接口a', '接口1', 'a接口', '源端口', '端口a', '端口1',
        'sourceinterface', 'sourceif', 'srcif', 'srcintf', 'if_a', 'ifacea', 'porta', 'sourceport', 'srcport'],
  sip: ['源ip', 'ip地址a', 'ipa', '源ip地址', 'ip_a', 'ip_a地址', 'ip1',
        'sourceip', 'srcip', 'sip', 'ipaddressa'],
  sb:  ['目标设备', '目的设备', '对端设备', '设备b', '设备2', '主机b', '主机2', 'b设备', 'b端设备', 'b端',
        '目标', '目的', '对端', '目标主机', '目的主机',
        'targetdevice', 'destdevice', 'target', 'destination', 'dest', 'dsthost', 'deviceb', 'dev_b', 'dev2', 'nodeb', 'nameb', 'b_device', 'dstb', 'b'],
  sii: ['目标接口', '目的接口', '对端接口', '接口b', '接口2', 'b接口', '目标端口', '端口b', '对端端口', '端口2',
        'targetinterface', 'targetif', 'dstif', 'dstintf', 'if_b', 'ifaceb', 'portb', 'destport', 'dstport'],
  sib: ['目标ip', '目的ip', 'ip地址b', 'ipb', '目标ip地址', 'ip_b', 'ip_b地址', 'ip2',
        'targetip', 'dstip', 'dip', 'ipaddressb'],
  bw:  ['带宽', '速率', '链路带宽', '带宽gbps', '带宽mbps',
        'bandwidth', 'bw', 'speed', 'rate'],
  note:['备注', '说明', '注释', '描述', '备注说明',
        'note', 'remark', 'comment', 'desc', 'description'],
  mgmt:['管理地址', '管理ip', '管理ip地址', '管理', '设备管理地址',
        'mgmtip', 'mgmt', 'manageip', 'manage_ip', 'management'],
  a2l:  ['源二层', '源二层接口', 'a二层', 'a端二层', '二层a',
        'srcl2', 'a_l2', 'al2', 'a_l2flag'],
  avlan:['源vlan', '源vlan值', '源vlan编号', 'a端vlan', 'a vlan',
        'srcvlan', 'a_vlan', 'avlan'],
  avm:  ['源vlan模式', '源vlan类型', 'a端vlan模式',
        'srcvlanmode', 'a_vlanmode', 'avlanmode'],
  b2l:  ['目标二层', '目标二层接口', 'b二层', 'b端二层', '二层b',
        'dstl2', 'b_l2', 'bl2', 'b_l2flag'],
  bvlan:['目标vlan', '目标vlan值', '目标vlan编号', 'b端vlan', 'b vlan',
        'dstvlan', 'b_vlan', 'bvlan'],
  bvm:  ['目标vlan模式', '目标vlan类型', 'b端vlan模式',
        'dstvlanmode', 'b_vlanmode', 'bvlanmode'],
  amask:['源掩码', '源掩码位', '源掩码长度', 'a端掩码',
        'srcmask', 'a_mask', 'amask', 'srcnetmask'],
  bmask:['目标掩码', '目标掩码位', '目标掩码长度', 'b端掩码',
        'dstmask', 'b_mask', 'bmask', 'dstnetmask'],
  agg: ['聚合组', '链路聚合', '聚合', '聚合名称', '链路聚合组',
        'agg', 'aggregate', 'lag', 'ethtrunk', 'eth_trunk', 'eth-trunk', 'portchannel', 'port-channel', 'trunkgroup'],
  // 三层 VLAN 接口（SVI）：导出列「VLAN接口」的回读角色——缺了这一项整列导出后无法再导入
  vlans: ['vlan接口', '三层vlan接口', '三层vlan', 'vlaninterface', 'svi', 'vlan'],
  // 按端拆列（R8 扩展）：单链路两端各有管理地址/VLAN 接口/设备备注时既单列无法承载
  sam: ['源管理地址', '源设备管理地址', 'a端管理地址', 'srcmgmt', 'src_mgmt', 'amgmt'],
  sbm: ['目标管理地址', '目标设备管理地址', 'b端管理地址', 'dstmgmt', 'dst_mgmt', 'bmgmt'],
  sav: ['源vlan接口', '源设备vlan接口', 'a端vlan接口', 'srcvlan', 'src_vlan', 'avlans'],
  sbv: ['目标vlan接口', '目标设备vlan接口', 'b端vlan接口', 'dstvlanif', 'dst_vlanif', 'bvlans'],
  san: ['源设备备注', '源备注', 'a端设备备注', 'srcnote', 'src_note', 'anote'],
  sbn: ['目标设备备注', '目标备注', 'b端设备备注', 'dstnote', 'dst_note', 'bnote']
};

/** @type {Array<[RegExp, string]>} */
const RE_ROLES = [
  [/^(源|src|a)(设备|主机|节点|device|node|host)?$/i, 'sa'],
  [/^(目标|目的|对端|dst|dest|target|b)(设备|主机|节点|device|node|host)?$/i, 'sb'],
  [/^(源|src|a)?(接口|端口|port|interface|intf|iface|if)$/i, 'si'],
  [/^(目标|目的|对端|dst|dest|target|b)?(接口|端口|port|interface|intf|iface|if)$/i, 'sii'],
  [/^(源|src|a)?(ip地址|ipaddress|ip|地址|address)$/i, 'sip'],
  [/^(目标|目的|对端|dst|dest|target|b)?(ip地址|ipaddress|ip|地址|address)$/i, 'sib'],
  [/^接口[ab一二12]?$/, 'si'], [/^端口[ab12]?$/, 'si'],
  // IP 列的序号后缀：2/二/B 归目标端，1/一/A 与无后缀归源端（此前正则把 ip1/ip2 一律算源端）
  [/^(ip|ip地址)(b|2|二)$/, 'sib'],
  [/^(ip|ip地址)(a|1|一)?$/, 'sip'],
  [/^设备[12一二]$/, 'sa'], [/^主机[12一二]$/, 'sa'],
  [/^设备[34三四]$/, 'sb'], [/^主机[34三四]$/, 'sb']
];

function normHeader(h) {
  return String(h == null ? '' : h).replace(/[\s_\-／/\\（）()【】\[\]·.：:]/g, '').toLowerCase();
}

/** @type {Array<[RegExp, string]>} */
const RE_COORD = [
  [/^(源设备|设备a|设备1)x$/i, 'sax'], [/^(源设备|设备a|设备1)y$/i, 'say'],
  [/^(目标设备|设备b|设备2)x$/i, 'sbx'], [/^(目标设备|设备b|设备2)y$/i, 'sby']
];
function mapHeader(raw) {
  const h = normHeader(raw);
  if (!h) return null;
  for (const [re, role] of RE_COORD) if (re.test(h)) return role;
  for (const [role, arr] of Object.entries(ROLE_SETS)) {
    if (arr.includes(h)) return role;
  }
  for (const [re, role] of RE_ROLES) {
    if (re.test(h)) return role;
  }
  return null;
}

/* ---------- 表格 → 记录列表 ----------
 * rows: string[][]（含或不含表头）
 */
function parseRows(rows) {
  // 是否第一行是表头：sa/sb 别名表含「设备1/设备2/A/B」这类极常见的设备命名，
  // 仅凭两端命中会把无表头数据的首行误判为表头吞掉（数据丢失）——
  // 要求至少再有一个非端点角色列（接口/IP/带宽/备注等）作强佐证（本项目导出与模板均为全列）
  const head = rows[0] || [];
  const headRoles = head.map(mapHeader);
  const headHits = headRoles.filter(Boolean).length;
  // 两列「源设备,目标设备」表头也要识别：只按 ≥3 列判定时，这类表会被当成数据，
  // 表头行凭空变成两台设备 + 一条链路。为避免把无表头数据首行（设备1/设备2）误判成表头，
  // 两列形态额外要求表头文字带明确的端点语义（源/目标/起点/终点/本端/对端/from/to…）
  const twoColHead = head.length === 2 && headRoles[0] === 'sa' && headRoles[1] === 'sb'
    && head.some(h => /源|目标|起点|终点|本端|对端|from|to|src|dst|source|target/i.test(String(h)));
  const hasHeader = (headHits >= 3 && headRoles.some(r => r === 'sa' || r === 'sb')) || twoColHead;

  let roles;
  let data;
  if (hasHeader) {
    roles = headRoles;
    data = rows.slice(1);
  } else {
    // 无表头：默认按位置推断 [设备A, 设备B, 接口A, IP A, 接口B, IP B, 带宽, 备注]——README 契约列序。
    // 但「本项目导出后删掉表头再导入」的列序是 EXPORT_KEYS（第 3 列源IP、第 4 列掩码），
    // 若不识别会整列错位（源接口被当目标设备）。用首行特征判别后按导出列序映射。
    const first = rows[0] || [];
    const exportedShape = first.length >= 5
      && /^\d{1,3}(\.\d{1,3}){3}$/.test(String(first[2] == null ? '' : first[2]).trim())
      && (/^\d{1,2}$/.test(String(first[3] == null ? '' : first[3]).trim()) || /^255\./.test(String(first[3] == null ? '' : first[3]).trim()));
    const pos = ['sa', 'sb', 'si', 'sip', 'sii', 'sib', 'bw', 'note'];
    roles = exportedShape ? EXPORT_KEYS.slice() : head.map((_, i) => pos[i] || null);
    data = rows;
  }

  const records = [];
  // 回读剥掉导出时 sanitizeCell 为防公式注入加的 ' 前缀（与坐标列 num() 同规则）——
  // 不剥的话设备名 '-SW1' 往返后变 ''-SW1，导出→导入不幂等
  const stripFormulaQuote = (s) => {
    const t = String(s == null ? '' : s).trim();
    return /^'[=+\-@]/.test(t) ? t.slice(1) : t;
  };
  data.forEach((cells, ri) => {
    if (!cells || !cells.some(c => String(c).trim() !== '')) return;
    const rec = { sa: '', si: '', sip: '', sb: '', sii: '', sib: '', bw: '', note: '', mgmt: '', vlans: '', sam: '', sbm: '', sav: '', sbv: '', san: '', sbn: '', sax: '', say: '', sbx: '', sby: '', a2l: '', avlan: '', avm: '', b2l: '', bvlan: '', bvm: '', amask: '', bmask: '', agg: '' };
    cells.forEach((c, ci) => {
      const role = roles[ci];
      if (role && rec[role] !== undefined) rec[role] = stripFormulaQuote(c);
    });
    if (rec.sa || rec.sb) records.push(rec);
  });
  return records;
}

/* ---------- 记录 → 图 ---------- */
/* 掩码位清洗：1-32 有效，其余回退 24（原实现同一表达式重复 parseInt 三次） */
function clampMask(v) {
  const m = parseInt(v, 10);
  return m > 0 && m <= 32 ? m : 24;
}
function recordsToGraph(records) {
  const nodes = [];
  const links = [];
  const nodeMap = new Map(); // name -> node

  const getNode = (name, x, y) => {
    const n = String(name || '').trim();
    if (!n) return null;
    if (nodeMap.has(n)) return nodeMap.get(n);
    const node = {
      id: U.uid('n'),
      name: n,
      type: U.typeOf(n),
      x: Number.isFinite(x) ? x : 0,
      y: Number.isFinite(y) ? y : 0,
      w: U.nodeWidthForName(n), h: U.NODE_H,
      note: '',
      mgmt: ''
    };
    nodeMap.set(n, node);
    nodes.push(node);
    return node;
  };

  // 数字前缀解析：先去掉 sanitizeCell 为防公式注入加的 ' 前缀（负坐标导出回读时带前缀），
  // 再按 parseFloat 解析；不再剔除非数字字符拼接，避免 "1e5"→15、"1 200"→1200 之类误解析
  const num = (v) => {
    let s = String(v == null ? '' : v).trim();
    if (/^'[=+\-@]/.test(s)) s = s.slice(1);
    const f = parseFloat(s);
    return Number.isFinite(f) ? f : NaN;
  };

  // VLAN 接口串 → 结构（格式：10:192.168.10.1/26;20:192.168.10.2，掩码可省略=24）
  const parseVlanStr = (s) => String(s || '').split(/[;；]+/).map(x => x.trim()).filter(Boolean)
    .map(x => {
      const i = x.indexOf(':');
      if (i <= 0) return null;
      let ip = x.slice(i + 1).trim();
      let mask = 24;
      const j = ip.indexOf('/');
      if (j > 0) {
        const m = parseInt(ip.slice(j + 1), 10);
        if (m > 0 && m <= 32) mask = m;
        ip = ip.slice(0, j).trim();
      }
      return { id: x.slice(0, i).trim(), ip, mask };
    })
    .filter(v => v && v.id && v.ip);

  // 按端拆列（源管理地址/目标管理地址/源VLAN接口/目标VLAN接口/源设备备注/目标设备备注）：
  // 首个非空值生效；旧单列（管理地址/VLAN接口）作为该端未填时的回退
  const applyMgmt = (n, val) => {
    if (!n) return;
    const ms = U.splitMgmts(val);
    if (ms.length && !U.nodeMgmts(n).length) { U.setNodeMgmts(n, ms); if (!n.sized) n.h = U.nodeHeightFor(n); }
  };
  const applyVlans = (n, val) => {
    if (!n) return;
    const vs = parseVlanStr(val);
    if (vs.length && !(n.vlans && n.vlans.length)) n.vlans = vs;
  };

  for (const r of records) {
    const a = getNode(r.sa, num(r.sax), num(r.say)), b = getNode(r.sb, num(r.sbx), num(r.sby));
    if (!a && !b) continue;
    // 新按端列优先（含孤立节点行：仅源端有值，无链路）
    applyMgmt(a, r.sam); applyMgmt(b, r.sbm);
    applyVlans(a, r.sav); applyVlans(b, r.sbv);
    if (r.san && a && !a.note) a.note = r.san;
    if (r.sbn && b && !b.note) b.note = r.sbn;
    if (!a || !b || a === b) continue; // 孤立节点行 / 自环：节点数据已应用，不建链路
    const link = {
      id: U.uid('l'),
      a: a.id, b: b.id,
      aIf: r.si, aIp: r.sip,
      bIf: r.sii, bIp: r.sib,
      bw: U.normalizeBw(r.bw), note: r.note,
      agg: String(r.agg || '').trim().slice(0, 32),
      aL2: /^(是|y|yes|1|true|二层)$/i.test(r.a2l), bL2: /^(是|y|yes|1|true|二层)$/i.test(r.b2l),
      aVlan: r.avlan, aVlanMode: (r.avm === 'trunk' || r.avm === 'hybrid') ? r.avm : (r.avlan ? 'access' : ''),
      bVlan: r.bvlan, bVlanMode: (r.bvm === 'trunk' || r.bvm === 'hybrid') ? r.bvm : (r.bvlan ? 'access' : ''),
      aMask: clampMask(r.amask), bMask: clampMask(r.bmask)
    };
    // 旧单列回退：**仅当本行完全没有按端列时**才启用。
    // 按端列存在即说明是新格式导出，旧单列（= 源端值优先、无源端时取目标端值）只是给旧版本软件读的
    // 兼容副本；再拿它回填一次，会把源端的值写到目标端——单端配了管理地址/VLAN 接口时表现为
    // 「导出再导入后对端凭空多出同样的地址」（数据串台，见 test/e2e.js 的 CSV 往返回归）。
    const hasPerSide = !!(String(r.sam || '').trim() || String(r.sbm || '').trim() || String(r.sav || '').trim() || String(r.sbv || '').trim());
    if (!hasPerSide) {
      if (r.mgmt) {
        if (!U.nodeMgmts(a).length) applyMgmt(a, r.mgmt);
        else applyMgmt(b, r.mgmt);
      }
      if (r.vlans) {
        if (!(a.vlans && a.vlans.length)) applyVlans(a, r.vlans);
        else applyVlans(b, r.vlans);
      }
    }
    links.push(link);
  }
  return { nodes, links };
}

/* ---------- 图 → 表格行 ---------- */
const EXPORT_HEAD = ['源设备', '源接口', '源IP', '源掩码', '目标设备', '目标接口', '目标IP', '目标掩码', '带宽', '聚合组', '管理地址', '源管理地址', '目标管理地址', 'VLAN接口', '源VLAN接口', '目标VLAN接口', '备注', '源设备备注', '目标设备备注', '源二层', '源VLAN', '源VLAN模式', '目标二层', '目标VLAN', '目标VLAN模式', '源设备X', '源设备Y', '目标设备X', '目标设备Y'];
const EXPORT_KEYS = ['sa', 'si', 'sip', 'amask', 'sb', 'sii', 'sib', 'bmask', 'bw', 'agg', 'mgmt', 'sam', 'sbm', 'vlans', 'sav', 'sbv', 'note', 'san', 'sbn', 'a2l', 'avlan', 'avm', 'b2l', 'bvlan', 'bvm', 'sax', 'say', 'sbx', 'sby'];

function graphToRecords(nodes, links) {
  const byId = {};
  for (const n of nodes) byId[n.id] = n;
  const vlanStr = (n) => (n.vlans || []).map(v => v.id + ':' + v.ip + (v.mask && v.mask !== 24 ? '/' + v.mask : '')).join(';');
  // 每节点的管理地址/VLAN 接口/备注只在它首次出现的链路行导出一次（按端拆列：源管理地址/目标管理地址…），
  // 同一条链路两端的节点数据互不挤占；「管理地址/VLAN接口」旧单列保留「源优先」语义，
  // 旧版本软件读新导出仍可回读（新列头旧版不识别、自动忽略）
  const emitted = new Set();
  const emittedNote = new Set();
  const recs = links.map(l => {
    const a = byId[l.a], b = byId[l.b];
    let sam = '', sbm = '', sav = '', sbv = '', san = '', sbn = '';
    if (a && !emitted.has(a.id)) { sam = U.nodeMgmts(a).join(','); sav = vlanStr(a); emitted.add(a.id); }
    if (b && !emitted.has(b.id)) { sbm = U.nodeMgmts(b).join(','); sbv = vlanStr(b); emitted.add(b.id); }
    if (a && !emittedNote.has(a.id)) { san = a.note || ''; emittedNote.add(a.id); }
    if (b && !emittedNote.has(b.id)) { sbn = b.note || ''; emittedNote.add(b.id); }
    return {
      sa: a ? a.name : '', si: l.aIf, sip: l.aIp,
      sb: b ? b.name : '', sii: l.bIf, sib: l.bIp,
      bw: l.bw,
      agg: l.agg || '',
      mgmt: sam || sbm || '',
      sam, sbm,
      vlans: sav || sbv || '',
      sav, sbv,
      note: l.note,
      san, sbn,
      amask: l.aMask || 24, bmask: l.bMask || 24,
      a2l: l.aL2 ? '是' : '', avlan: l.aVlan || '', avm: l.aVlanMode || '',
      b2l: l.bL2 ? '是' : '', bvlan: l.bVlan || '', bvm: l.bVlanMode || '',
      sax: a ? Math.round(a.x * 10) / 10 : '', say: a ? Math.round(a.y * 10) / 10 : '',
      sbx: b ? Math.round(b.x * 10) / 10 : '', sby: b ? Math.round(b.y * 10) / 10 : ''
    };
  });
  // 孤立节点（无任何链路）补导出行：仅填源端字段——此前完全不出现在导出里，
  // 「导出 CSV/Excel → 导入」往返后未连线设备静默丢失（含其管理地址/备注/VLAN 接口）
  for (const n of nodes) {
    if (emitted.has(n.id)) continue;
    recs.push({
      sa: n.name, si: '', sip: '', sb: '', sii: '', sib: '', bw: '', agg: '',
      mgmt: U.nodeMgmts(n).join(','), sam: U.nodeMgmts(n).join(','), sbm: '',
      vlans: vlanStr(n), sav: vlanStr(n), sbv: '',
      note: '', san: n.note || '', sbn: '',
      amask: '', bmask: '', a2l: '', avlan: '', avm: '', b2l: '', bvlan: '', bvm: '',
      sax: Math.round(n.x * 10) / 10, say: Math.round(n.y * 10) / 10, sbx: '', sby: ''
    });
    emitted.add(n.id);
  }
  return recs;
}

function graphToTableRows(nodes, links) {
  const recs = graphToRecords(nodes, links);
  return [EXPORT_HEAD].concat(recs.map(r => EXPORT_KEYS.map(k => r[k] == null ? '' : String(r[k]))));
}

/* ---------- 文本（CSV）→ 图 ---------- */
function textToGraph(text) {
  const rows = U.parseCSV(text);
  return recordsToGraph(parseRows(rows));
}

/* ---------- XLSX（SheetJS）→ 图 ---------- */
function xlsxToGraph(buffer) {
  const wb = global.XLSX.read(new Uint8Array(buffer), { type: 'array', cellNF: true });
  const ws = wb.Sheets[wb.SheetNames[0]];
  // 逐单元格取值：数值保持原始精度（raw:false 的格式化文本会把千分位格式的带宽 10000 读成
  // "10,000"，normalizeBw/parseFloat 截断为 10——带宽/坐标全错）；仅日期单元格（数字类型 +
  // 含日期占位的数字格式）改用格式化文本，防备注/描述列的日期以 Excel 序列号（如 45123）回读
  const XLSX = global.XLSX;
  const isDateFormat = (z) => {
    if (typeof z !== 'string' || !z || z === 'General') return false;
    return /[ymdhs]/i.test(z.replace(/"[^"]*"|\[[^\]]*\]/g, ''));
  };
  const rows = [];
  let truncated = false; // 超出 5000 行 / 64 列的部分被丢弃：必须带回调用方提示，静默缺设备最难排查
  try {
    const range = XLSX.utils.decode_range(ws['!ref'] || 'A1');
    const maxR = Math.min(range.e.r, 5000), maxC = Math.min(range.e.c, 63);
    truncated = range.e.r > maxR || range.e.c > maxC;
    for (let r = range.s.r; r <= maxR; r++) {
      const row = [];
      for (let c = range.s.c; c <= maxC; c++) {
        const cell = ws[XLSX.utils.encode_cell({ r, c })];
        if (!cell) { row.push(''); continue; }
        if (cell.t === 'n' && isDateFormat(cell.z)) row.push(cell.w != null ? String(cell.w) : String(cell.v));
        else row.push(cell.v == null ? '' : String(cell.v));
      }
      rows.push(row);
    }
  } catch (e) { /* 空表/坏引用：按空数据处理 */ }
  const graph = recordsToGraph(parseRows(rows));
  if (truncated) graph.truncated = true;
  return graph;
}

/* ---------- 示例数据 ---------- */
const SAMPLE_CSV = [
  '源设备,源接口,源IP,目标设备,目标接口,目标IP,带宽,管理地址,备注',
  '核心路由器R1,GE0/0/0,203.0.113.1,互联网出口Cloud,eth0,203.0.113.254,10000,10.255.0.1,上联运营商',
  '核心路由器R1,GE0/0/1,10.0.0.1,核心交换机SW1,GE1/0/1,10.0.0.2,10000,10.255.0.2,核心互联',
  '核心路由器R1,GE0/0/2,10.0.0.9,防火墙FW1,eth0,10.0.0.10,10000,10.255.0.254,安全出口',
  '防火墙FW1,eth1,172.16.0.1,核心交换机SW1,GE1/0/2,172.16.0.2,10000,,业务区入口',
  '核心交换机SW1,GE1/0/24,192.168.1.1,接入交换机SW2,GE0/0/24,192.168.1.2,1000,10.255.0.3,办公区A',
  '核心交换机SW1,GE1/0/23,192.168.2.1,接入交换机SW2,GE0/0/23,192.168.2.2,1000,,办公区B',
  '接入交换机SW2,GE0/0/1,192.168.1.10,文件服务器FS1,eth0,192.168.1.10,1000,,文件服务',
  '接入交换机SW2,GE0/0/2,192.168.1.20,数据库服务器DB1,eth0,192.168.1.20,1000,,数据库',
  '接入交换机SW2,GE0/0/3,192.168.1.30,办公PC1,eth0,192.168.1.30,100,,行政部',
  '接入交换机SW2,GE0/0/4,192.168.1.31,办公PC2,eth0,192.168.1.31,100,,财务部'
].join('\r\n');


/* ================= 拓扑校验 =================
 * 返回问题列表，每项 { level: error|warning|info, kind, msg, nodeIds?, linkIds? }
 */
function validateTopology(nodes, links) {
  nodes = nodes || []; links = links || [];
  const issues = [];
  const byId = new Map(nodes.map(n => [n.id, n]));
  const nameOf = (id) => { const n = byId.get(id); return n ? n.name : id; };

  // 1. 设备名重复
  const nameMap = new Map();
  for (const n of nodes) {
    const k = (n.name || '').trim();
    if (!k) continue;
    if (!nameMap.has(k)) nameMap.set(k, []);
    nameMap.get(k).push(n);
  }
  for (const [name, list] of nameMap) {
    if (list.length > 1) issues.push({
      level: 'error', kind: 'dup-name', nodeIds: list.map(n => n.id),
      msg: `设备名重复：${name}（${list.length} 台）`
    });
  }

  // 2. 管理地址重复
  const mgmtMap = new Map();
  for (const n of nodes) {
    for (const ip of U.nodeMgmts(n)) {
      if (!mgmtMap.has(ip)) mgmtMap.set(ip, []);
      mgmtMap.get(ip).push(n);
    }
  }
  for (const [ip, list] of mgmtMap) {
    if (list.length > 1) issues.push({
      level: 'error', kind: 'dup-mgmt', nodeIds: list.map(n => n.id),
      msg: `管理地址重复：${ip}（${list.map(n => n.name).join('、')}）`
    });
  }

  // 3. 同一设备同一接口被多条链路使用
  const ifMap = new Map();
  for (const l of links) {
    for (const side of ['a', 'b']) {
      const ifn = (l[side + 'If'] || '').trim();
      if (!ifn) continue;
      const k = l[side] + '|' + ifn;
      if (!ifMap.has(k)) ifMap.set(k, []);
      ifMap.get(k).push(l.id);
    }
  }
  for (const [k, lids] of ifMap) {
    if (lids.length > 1) {
      const sep = k.indexOf('|');
      const nid = k.slice(0, sep), ifn = k.slice(sep + 1);
      issues.push({
        level: 'error', kind: 'dup-if', nodeIds: [nid], linkIds: lids,
        msg: `设备「${nameOf(nid)}」接口重复：${ifn}（${lids.length} 条链路）`
      });
    }
  }

  // 4. 链路 IP 全局重复（同一 IP 出现在多条链路）
  const ipOwner = new Map();
  for (const l of links) {
    for (const side of ['a', 'b']) {
      const ip = (l[side + 'Ip'] || '').trim();
      if (!ip) continue;
      const owner = ipOwner.get(ip);
      if (owner) {
        issues.push({
          level: 'error', kind: 'dup-ip', linkIds: [owner.linkId, l.id],
          nodeIds: [owner.nodeId, l[side]],
          msg: `IP 重复：${ip}（${owner.nodeName}/${owner.ifName} 与 ${nameOf(l[side])}/${l[side + 'If'] || ''}）`
        });
      } else {
        ipOwner.set(ip, { linkId: l.id, nodeId: l[side], nodeName: nameOf(l[side]), ifName: l[side + 'If'] || '' });
      }
    }
  }

  // 5. 孤立设备
  const linked = new Set();
  for (const l of links) { linked.add(l.a); linked.add(l.b); }
  for (const n of nodes) {
    if (!linked.has(n.id)) issues.push({
      level: 'warning', kind: 'isolated', nodeIds: [n.id],
      msg: `孤立设备：${n.name}（没有连线）`
    });
  }

  // 6. 环路检测（无向图存在环）
  const adj = new Map();
  for (const n of nodes) adj.set(n.id, []);
  // 悬空链路引用（手工编辑的工程 JSON 可能出现）跳过：adj.get(undefined).push 会直接抛错炸掉整个校验
  for (const l of links) {
    if (!adj.has(l.a) || !adj.has(l.b)) continue;
    adj.get(l.a).push(l.b); adj.get(l.b).push(l.a);
  }
  const visited = new Set();
  let hasCycle = false;
  // 迭代版 DFS（避免大图递归栈溢出）；语义与递归版一致：节点首次处理时检查邻接已访问节点
  const dfs = (start) => {
    const stack = [[start, null]];
    while (stack.length) {
      const [u, parent] = stack.pop();
      if (visited.has(u)) continue;
      visited.add(u);
      for (const v of adj.get(u) || []) {
        if (v === parent) continue;
        if (visited.has(v)) hasCycle = true;
        else stack.push([v, u]);
      }
    }
  };
  for (const n of nodes) if (!visited.has(n.id)) dfs(n.id);
  if (hasCycle && nodes.length) issues.push({
    level: 'info', kind: 'cycle', nodeIds: [],
    msg: '检测到环路（可能存在冗余链路，允许但请注意）'
  });

  // 7. 平行链路（同一对设备间同名聚合组的链路属正常链路聚合组网，不再提示）
  const pairCount = new Map();
  const pairLinks = new Map();
  for (const l of links) {
    const k = l.a < l.b ? l.a + '|' + l.b : l.b + '|' + l.a;
    pairCount.set(k, (pairCount.get(k) || 0) + 1);
    if (!pairLinks.has(k)) pairLinks.set(k, []);
    pairLinks.get(k).push(l);
  }
  for (const [k, c] of pairCount) {
    if (c > 1) {
      const members = pairLinks.get(k) || [];
      const aggs = members.map(l => String(l.agg || '').trim());
      if (aggs.every(a => a) && new Set(aggs).size === 1) continue; // 全部成员同名聚合组：链路聚合
      const sep = k.indexOf('|');
      const a = k.slice(0, sep), b = k.slice(sep + 1);
      issues.push({
        level: 'info', kind: 'multi', nodeIds: [a, b],
        msg: `「${nameOf(a)}」与「${nameOf(b)}」之间有 ${c} 条平行链路`
          + (aggs.some(a => a) ? '（部分标记了聚合组，若为链路聚合请统一聚合组名）' : '')
      });
    }
  }

  // 8. 链路两端 IP 不同网段（两端掩码一致且合法时按掩码计算网段——/23 等大掩码互联是合法配置；
  //    掩码缺失或两端不一致时按 /24 兜底，与 checkConfigs 的掩码口径对齐）
  const netOf = (ip, mask) => {
    const net = U.subnetOf(ip, mask);
    if (net) return net;
    const p = String(ip).split('.');
    return p.length >= 3 ? p[0] + '.' + p[1] + '.' + p[2] : null;
  };
  for (const l of links) {
    const aip = (l.aIp || '').trim(), bip = (l.bIp || '').trim();
    if (aip && bip && aip !== bip) {
      const mk = (l.aMask > 0 && l.aMask <= 32 && l.aMask === l.bMask) ? l.aMask : 24;
      const an = netOf(aip, mk), bn = netOf(bip, mk);
      if (an && bn && an !== bn) issues.push({
        level: 'warning', kind: 'net-mismatch', linkIds: [l.id],
        msg: `链路 ${nameOf(l.a)}⇄${nameOf(l.b)} 两端 IP 不在同一网段（${aip} / ${bip}）`
      });
    }
  }

  const rank = { error: 0, warning: 1, info: 2 };
  issues.sort((x, y) => rank[x.level] - rank[y.level] || x.msg.localeCompare(y.msg, 'zh'));
  return issues;
}

const Model = {
  mapHeader,
  parseRows,
  recordsToGraph,
  graphToRecords,
  graphToTableRows,
  textToGraph,
  xlsxToGraph,
  validateTopology,
  SAMPLE_CSV,
  EXPORT_HEAD,
  EXPORT_KEYS
};
global.TopoModel = Model;
})(typeof globalThis !== 'undefined' ? globalThis : this);
