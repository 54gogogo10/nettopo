// @ts-check
/* ============================================================
 * NetTopo util-plan.js —— 巡检导出、IP 规划、网段表、重编号与对齐
 * 阶段 2 从 util.js 拆出：与 util.js 共享同一 TopoUtil 命名空间，
 * 由 index.html 按顺序加载（Node 侧由调用方按同一顺序 require）。
 * ============================================================ */
(function (global) {
'use strict';

const U = global.TopoUtil;
if (!U) throw new Error('util-plan.js 必须在 util.js 之后加载');

/* ---------- 设备批量重命名 ---------- */
U.renameNodes = (nodes, opts) => {
  opts = opts || {};
  const prefix = opts.prefix || '', suffix = opts.suffix || '';
  const mode = opts.mode || 'keep'; // keep | number
  const start = opts.start != null ? Number(opts.start) : 1;
  const pad = opts.pad || 0;
  const sep = opts.sep || '';
  const sorted = [...nodes].sort((a, b) => (a.name || '').localeCompare(b.name || '', 'zh'));
  sorted.forEach((n, i) => {
    const base = mode === 'number' ? '' : (n.name || '').trim();
    const num = mode === 'number' ? String(start + i).padStart(pad, '0') : '';
    n.name = (prefix + (base || num) + (num && base ? sep : '') + suffix).trim() || n.name;
  });
};

/* ---------- 巡检数据导出（监控中心 CSV） ---------- */
/** SSH 指标采样 + HTTP 探测/证书历史合并为一张扁平表（按「类别」列区分指标行与 HTTP 行），
 *  配合 U.buildCSV 导出。指标行的磁盘按挂载点展开（每采样每挂载点一行）。
 *  @param jobs 监控任务数组（monitor.status()，用 key/name/deviceId/host 标识）
 *  @param histByJob key -> {metric:{hist:[{ts,disks,mem,swap,load}]}, http:{hist:[{ts,ok,status,latency,certDays}]}}
 *  @returns {{header: string[], rows: string[][]}} */
U.buildInspectionExport = (jobs, histByJob) => {
  const header = ['类别', '时间', '设备', '管理地址', '挂载点', '磁盘使用率%', '内存%', '交换区%', '负载1', '负载5', '负载15', 'HTTP状态码', 'HTTP延迟ms', 'HTTP结果', '证书剩余天'];
  /** @type {string[][]} */
  const rows = [];
  const fmtTs = (ts) => (Number.isFinite(Number(ts)) ? U.fmtDateTime(new Date(Number(ts))) : '');
  const num = (v) => (v == null || !Number.isFinite(Number(v))) ? '' : String(v);
  for (const j of (Array.isArray(jobs) ? jobs : [])) {
    if (!j || !j.key) continue;
    const d = (histByJob && typeof histByJob === 'object' ? histByJob[j.key] : null) || {};
    const dev = String(j.name || j.deviceId || '');
    const host = String(j.host || '');
    const metric = (d.metric && Array.isArray(d.metric.hist)) ? d.metric.hist : [];
    for (const s of metric) {
      if (!s || !Number.isFinite(Number(s.ts))) continue;
      const disks = (Array.isArray(s.disks) && s.disks.length) ? s.disks : [{ mount: '', pct: null }];
      for (const dk of disks) {
        rows.push([
          '指标', fmtTs(s.ts), dev, host,
          String((dk && dk.mount) || ''), num(dk && dk.pct), num(s.mem), num(s.swap),
          num(s.load && s.load.l1), num(s.load && s.load.l5), num(s.load && s.load.l15),
          '', '', '', ''
        ]);
      }
    }
    const http = (d.http && Array.isArray(d.http.hist)) ? d.http.hist : [];
    for (const s of http) {
      if (!s || !Number.isFinite(Number(s.ts))) continue;
      rows.push([
        'HTTP', fmtTs(s.ts), dev, host,
        '', '', '', '', '', '', '',
        num(s.status), num(s.latency), s.ok ? '成功' : '失败', num(s.certDays)
      ]);
    }
  }
  return { header, rows };
};

/* ---------- IP 规划清单（设备/接口/网段） ---------- */
U.ipPlan = (nodes, links) => {
  const byId = new Map(nodes.map(n => [n.id, n]));
  const rows = [];
  const subnetMap = new Map(); // 网段 -> Set(设备名)
  const addSubnet = (ip, devName) => {
    const s = U.subnetOf(ip);
    if (!s) return;
    if (!subnetMap.has(s)) subnetMap.set(s, new Set());
    subnetMap.get(s).add(devName);
  };
  const typeLabel = (id) => { const nd = byId.get(id); return nd ? U.getType(nd.type).label : ''; };
  // 按设备聚合：同一台设备的“管理地址 + 全部接口”连续排列，便于 Excel 合并设备名列
  const sorted = [...nodes].sort((a, b) => (a.name || '').localeCompare(b.name || '', 'zh'));
  // 设备→链路邻接表：内层全量扫 links 是 O(节点×链路)，大拓扑生成报表明显变慢
  const linksOf = new Map();
  for (const n of nodes) linksOf.set(n.id, []);
  for (const l of links) {
    if (linksOf.has(l.a)) linksOf.get(l.a).push(l);
    if (linksOf.has(l.b) && l.b !== l.a) linksOf.get(l.b).push(l);
  }
  for (const n of sorted) {
    const mgmts = U.nodeMgmts(n);
    mgmts.forEach((ip, mi) => {
      rows.push({ 设备: n.name, 类型: typeLabel(n.id), 接口: mi === 0 ? '管理' : '管理' + (mi + 1), IP: ip, 对端设备: '', 对端接口: '', 对端IP: '', 带宽: '', 网段: U.subnetOf(ip) || '', 备注: n.note || '' });
      addSubnet(ip, n.name);
    });
    for (const l of linksOf.get(n.id) || []) {
      const other = l.a === n.id ? byId.get(l.b) : byId.get(l.a);
      if (!other) continue;
      const myIf = l.a === n.id ? l.aIf : l.bIf;
      const myIp = l.a === n.id ? l.aIp : l.bIp;
      const otIf = l.a === n.id ? l.bIf : l.aIf;
      const otIp = l.a === n.id ? l.bIp : l.aIp; // 对端接口 IP
      // 接口行按链路掩码归组（/30 互联不应按默认 /24 统计；管理地址保留 /24 默认）
      const ifMask = l.a === n.id ? l.aMask : l.bMask;
      if (myIp) {
        rows.push({ 设备: n.name, 类型: typeLabel(n.id), 接口: myIf || '', IP: myIp, 对端设备: other.name, 对端接口: otIf || '', 对端IP: otIp || '', 带宽: U.formatBw(l.bw), 网段: U.subnetOf(myIp, ifMask) || '', 备注: l.note || '' });
        const s = U.subnetOf(myIp, ifMask);
        if (s) { if (!subnetMap.has(s)) subnetMap.set(s, new Set()); subnetMap.get(s).add(n.name); }
      }
    }
  }
  const subnets = [...subnetMap.entries()]
    .map(([cidr, names]) => ({ cidr, devices: [...names].sort((a, b) => a.localeCompare(b, 'zh')) }))
    .sort((a, b) => (a.cidr < b.cidr ? -1 : a.cidr > b.cidr ? 1 : 0));
  return { rows, subnets };
};

/* ---------- 网段分析（网段视角的 IP 总览；纯函数，Node 测试可调用） ----------
 * 地址来源：链路两端接口 IP（各按其掩码位，缺省 /24；二层接口无 IP 不参与）、
 * 设备三层 VLAN 接口（n.vlans：{id, ip, mask?}）、设备管理地址（无掩码信息，按 /24 归组）。
 * 按 CIDR 精确分组，每组：成员设备/链路、已用 IP（去重）/可用容量、VLAN、来源构成；
 * 异常 flags：overlap 与其他网段区间相交（不同掩码规划冲突）、netbc 误用网段/广播地址（/30 及以下）、
 * overcap 已用 IP 数超过可用容量。返回 { rows, stats }，rows 按网段地址数值升序。 */
U.buildSubnetTable = (nodes, links) => {
  nodes = Array.isArray(nodes) ? nodes : [];
  links = Array.isArray(links) ? links : [];
  const groups = new Map(); // cidr -> 组
  const bitsOf = (v) => {
    const b = parseInt(v, 10);
    return Number.isFinite(b) && b >= 0 && b <= 32 ? b : 24;
  };
  const add = (rawIp, bits, ent, vlans) => {
    const ip = String(rawIp || '').trim();
    const b = bitsOf(bits);
    const cidr = U.subnetOf(ip, b);
    if (!cidr) return null;
    let g = groups.get(cidr);
    if (!g) {
      const calc = U.subnetCalc(ip, b);
      g = {
        cidr, bits: b, netInt: U.ipv4ToInt(calc.network), bcInt: U.ipv4ToInt(calc.broadcast),
        mask: calc.mask, usable: calc.usable,
        entries: [], nodeIds: new Set(), linkIds: new Set(), vlanIds: new Set(),
        ipSet: new Set(), srcIf: 0, srcSvi: 0, srcMgmt: 0
      };
      groups.set(cidr, g);
    }
    g.entries.push(Object.assign({ ip }, ent));
    g.ipSet.add(U.ipv4ToInt(ip));
    if (ent.nodeId) g.nodeIds.add(ent.nodeId);
    if (ent.linkId) g.linkIds.add(ent.linkId);
    if (ent.source === 'svi') g.srcSvi++;
    else if (ent.source === 'mgmt') g.srcMgmt++;
    else g.srcIf++;
    for (const v of vlans || []) g.vlanIds.add(v);
    return g;
  };

  for (const l of links) {
    if (!l) continue;
    for (const side of ['a', 'b']) {
      const ip = String(l[side + 'Ip'] || '').trim();
      if (!ip) continue;
      add(ip, l[side + 'Mask'], {
        source: 'if', nodeId: l[side],
        ifn: String(l[side + 'If'] || '').trim() || '?', linkId: l.id
      }, U.parseVlans(l[side + 'Vlan']));
    }
  }
  for (const n of nodes) {
    if (!n) continue;
    for (const v of (Array.isArray(n.vlans) ? n.vlans : [])) {
      if (!v || !v.ip) continue;
      add(v.ip, v.mask, { source: 'svi', nodeId: n.id, ifn: 'VLAN' + (v.id || '?'), linkId: '' }, U.parseVlans(v.id));
    }
    for (const ip of U.nodeMgmts(n)) {
      add(ip, 24, { source: 'mgmt', nodeId: n.id, ifn: '管理', linkId: '' }, []);
    }
  }

  const rows = [...groups.values()].map((g) => {
    const flags = [];
    if (g.ipSet.size > g.usable) flags.push('overcap');
    if (g.bits <= 30) {
      for (const e of g.entries) {
        const t = U.ipv4ToInt(e.ip);
        if (t === g.netInt || t === g.bcInt) { flags.push('netbc'); break; }
      }
    }
    return {
      cidr: g.cidr, bits: g.bits, mask: g.mask,
      netInt: g.netInt, bcInt: g.bcInt, usable: g.usable,
      used: g.ipSet.size, util: g.usable > 0 ? g.ipSet.size / g.usable : 0,
      vlanIds: [...g.vlanIds].sort((x, y) => x - y),
      nodeIds: [...g.nodeIds], linkIds: [...g.linkIds],
      srcIf: g.srcIf, srcSvi: g.srcSvi, srcMgmt: g.srcMgmt,
      entries: g.entries, flags, overlaps: []
    };
  });
  rows.sort((x, y) => x.netInt - y.netInt || y.bits - x.bits);

  // 网段重叠：已按网段地址升序，右侧网段起点不超过左侧广播地址即区间相交（相同 CIDR 已合并为一组）
  for (let i = 0; i < rows.length; i++) {
    for (let j = i + 1; j < rows.length; j++) {
      if (rows[j].netInt > rows[i].bcInt) break;
      rows[i].overlaps.push(rows[j].cidr);
      rows[j].overlaps.push(rows[i].cidr);
      if (!rows[i].flags.includes('overlap')) rows[i].flags.push('overlap');
      if (!rows[j].flags.includes('overlap')) rows[j].flags.push('overlap');
    }
  }

  const stats = {
    subnetCount: rows.length,
    ipCount: rows.reduce((s, r) => s + r.entries.length, 0),
    overlap: rows.filter(r => r.flags.includes('overlap')).length,
    netbc: rows.filter(r => r.flags.includes('netbc')).length,
    overcap: rows.filter(r => r.flags.includes('overcap')).length
  };
  return { rows, stats };
};

/* Excel 设备名合并区间：同一台设备的连续行合并（数据行从第 1 行起，设备名列 = 0） */
U.deviceMergeRanges = (rows) => {
  const merges = [];
  let excelRow = 1;
  let idx = 0;
  while (idx < rows.length) {
    const name = rows[idx].设备;
    let j = idx;
    while (j < rows.length && rows[j].设备 === name) j++;
    if (j - idx > 1) merges.push({ s: { r: excelRow, c: 0 }, e: { r: excelRow + (j - idx) - 1, c: 0 } });
    excelRow += (j - idx);
    idx = j;
  }
  return merges;
};

/* ---------- IP 批量改段 ---------- */
U.cidrInfo = (cidr) => {
  const m = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})\/(\d{1,2})$/.exec(String(cidr || '').trim());
  if (!m) return null;
  const p = m.slice(1, 5).map(Number);
  const prefix = Number(m[5]);
  if (p.some(v => v > 255) || prefix < 0 || prefix > 32) return null;
  const ip = ((p[0] << 24) | (p[1] << 16) | (p[2] << 8) | p[3]) >>> 0;
  const mask = prefix === 0 ? 0 : (~0 << (32 - prefix)) >>> 0;
  return { ip, mask, prefix, base: (ip & mask) >>> 0 };
};
/* 把 ip 从 oldCidr 段改到 newCidr 段（保留主机位）；不在段内返回原值 */
U.renumberIp = (ip, oldCidr, newCidr) => {
  const a = U.cidrInfo(oldCidr), b = U.cidrInfo(newCidr);
  const n = U.ipv4ToInt(ip);
  if (!a || !b || n == null) return ip;
  if (((n & a.mask) >>> 0) !== a.base) return ip; // 不在原网段
  const host = (n & (~a.mask >>> 0)) >>> 0;
  // 新网段主机位不足时保留可用部分
  const newHost = (host & (~b.mask >>> 0)) >>> 0;
  return U.intToIpv4((b.base | newHost) >>> 0);
};

/* ---------- 多选对齐 / 分布 ---------- */
U.alignNodes = (nodes, mode) => {
  if (!nodes || nodes.length < 2) return;
  const xs = nodes.map(n => n.x), ys = nodes.map(n => n.y);
  const [minX] = U.spreadMinMax(xs);
  const maxX = U.spreadMinMax(xs.map((x, i) => x + nodes[i].w))[1];
  const [minY] = U.spreadMinMax(ys);
  const maxY = U.spreadMinMax(ys.map((y, i) => y + nodes[i].h))[1];
  const cx = (minX + maxX) / 2, cy = (minY + maxY) / 2;
  if (mode === 'left') nodes.forEach(n => { n.x = minX; });
  else if (mode === 'right') nodes.forEach(n => { n.x = maxX - n.w; });
  else if (mode === 'hcenter') nodes.forEach(n => { n.x = cx - n.w / 2; });
  else if (mode === 'top') nodes.forEach(n => { n.y = minY; });
  else if (mode === 'bottom') nodes.forEach(n => { n.y = maxY - n.h; });
  else if (mode === 'vcenter') nodes.forEach(n => { n.y = cy - n.h / 2; });
  else if (mode === 'hdist' || mode === 'vdist') {
    const sorted = [...nodes].sort((a, b) => mode === 'hdist' ? a.x - b.x : a.y - b.y);
    const first = sorted[0], last = sorted[sorted.length - 1];
    const dims = sorted.map(n => mode === 'hdist' ? n.w : n.h);
    const firstEdge = mode === 'hdist' ? first.x : first.y;
    const lastEdge = mode === 'hdist' ? last.x + last.w : last.y + last.h;
    const gaps = sorted.length - 1;
    const gap = (lastEdge - firstEdge - dims.reduce((s, w) => s + w, 0)) / gaps;
    let cur = firstEdge;
    for (let i = 0; i < sorted.length; i++) {
      if (mode === 'hdist') sorted[i].x = cur; else sorted[i].y = cur;
      cur += dims[i] + gap;
    }
  }
};

/* ---------- 拓扑设计报告（自包含 HTML） ---------- */
U.buildReportHtml = (nodes, links) => {
  const { rows, subnets } = U.ipPlan(nodes, links);
  const esc = U.escHtml;
  const bwMap = new Map();
  for (const l of links) { const n = U.normalizeBw(l.bw); if (n) bwMap.set(n, (bwMap.get(n) || 0) + 1); }
  const bwRows = [...bwMap.entries()].sort((a, b) => b[0] - a[0])
    .map(([n, c]) => `<tr><td>${esc(U.formatBw(n))}</td><td>${c}</td></tr>`).join('');
  // IP 规划表：设备名列按设备合并（rowspan）
  const ipRows = [];
  let i = 0;
  while (i < rows.length) {
    const name = rows[i].设备;
    let j = i;
    while (j < rows.length && rows[j].设备 === name) j++;
    const span = j - i;
    for (let k = i; k < j; k++) {
      const r = rows[k];
      ipRows.push(`<tr>${k === i ? `<td rowspan="${span}"><b>${esc(name)}</b></td>` : ''}
        <td>${esc(r.类型)}</td><td>${esc(r.接口)}</td><td>${esc(r.IP)}</td>
        <td>${esc(r.对端设备)}</td><td>${esc(r.对端接口)}</td><td>${esc(r.对端IP)}</td><td>${esc(r.带宽)}</td><td>${esc(r.网段)}</td><td>${esc(r.备注)}</td></tr>`);
    }
    i = j;
  }
  // O(N×L) 降为 O(N+L)：byId 索引替代每链路两次 nodes.find，接口计数用邻接表替代每节点全量 filter
  const byId = new Map(nodes.map(n => [n.id, n]));
  const ifCnt = new Map();
  for (const n of nodes) ifCnt.set(n.id, 0);
  for (const l of links) {
    if (ifCnt.has(l.a)) ifCnt.set(l.a, ifCnt.get(l.a) + 1);
    if (ifCnt.has(l.b) && l.b !== l.a) ifCnt.set(l.b, ifCnt.get(l.b) + 1);
  }
  const linkRows = links.map(l => {
    const a = byId.get(l.a), b = byId.get(l.b);
    return `<tr><td>${esc(a ? a.name : '?')}</td><td>${esc(l.aIf || '')}</td><td>${esc(l.aIp || '')}</td>
      <td>${esc(b ? b.name : '?')}</td><td>${esc(l.bIf || '')}</td><td>${esc(l.bIp || '')}</td>
      <td>${esc(l.bw ? U.formatBw(l.bw) : '')}</td><td>${esc(l.note || '')}</td></tr>`;
  }).join('');
  const devRows = nodes.map(n => {
    const t = U.getType(n.type);
    return `<tr><td><b>${esc(n.name)}</b></td><td>${esc(t.label)}</td><td>${esc(U.nodeMgmts(n).join(', '))}</td><td>${ifCnt.get(n.id) || 0}</td><td>${esc(n.note || '')}</td></tr>`;
  }).join('');
  const subRows = subnets.map(s => `<tr><td><b>${esc(s.cidr)}</b></td><td>${s.devices.length}</td><td>${esc(s.devices.join('、'))}</td></tr>`).join('');
  return `<!DOCTYPE html><html lang="zh-CN"><head><meta charset="utf-8"><title>网络拓扑设计报告</title>
<style>
body{font:13px/1.6 system-ui,"Microsoft YaHei",sans-serif;color:#1e293b;margin:32px auto;max-width:980px;padding:0 16px}
h1{font-size:22px;margin:0 0 4px}h2{font-size:16px;margin:28px 0 8px;border-left:4px solid #4f46e5;padding-left:8px}
.meta{color:#64748b;font-size:12px;margin-bottom:20px}
table{border-collapse:collapse;width:100%;margin:6px 0 10px;font-size:12.5px}
th,td{border:1px solid #dbe2ec;padding:5px 8px;text-align:left;vertical-align:top}
th{background:#f1f5f9;font-weight:600}tr:nth-child(even) td{background:#f8fafc}
.stats{display:flex;gap:24px;flex-wrap:wrap;margin:14px 0}
.stat{background:#f1f5f9;border-radius:10px;padding:10px 18px;text-align:center}
.stat b{display:block;font-size:20px;color:#4f46e5}
pre{background:#0f172a;color:#e2e8f0;padding:12px 14px;border-radius:10px;font:12px/1.55 Consolas,monospace;overflow:auto;white-space:pre}
</style></head><body>
<h1>网络拓扑设计报告</h1>
<div class="meta">生成时间：${esc(new Date().toLocaleString('zh-CN'))} · 设备 ${nodes.length} 台 · 连线 ${links.length} 条 · 网段 ${subnets.length} 个</div>
<div class="stats">
  <div class="stat"><b>${nodes.length}</b>设备</div>
  <div class="stat"><b>${links.length}</b>链路</div>
  <div class="stat"><b>${subnets.length}</b>网段</div>
  <div class="stat"><b>${rows.length}</b>接口/IP</div>
</div>
<h2>设备清单</h2>
<table><tr><th>设备名</th><th>类型</th><th>管理地址</th><th>接口数</th><th>备注</th></tr>${devRows}</table>
<h2>IP 规划</h2>
<table><tr><th>设备名</th><th>类型</th><th>接口</th><th>IP</th><th>对端设备</th><th>对端接口</th><th>对端IP</th><th>带宽</th><th>网段</th><th>备注</th></tr>${ipRows}</table>
<h2>子网统计</h2>
<table><tr><th>网段</th><th>设备数</th><th>设备</th></tr>${subRows}</table>
<h2>链路明细</h2>
<table><tr><th>A设备</th><th>A接口</th><th>A IP</th><th>B设备</th><th>B接口</th><th>B IP</th><th>带宽</th><th>备注</th></tr>${linkRows}</table>
${bwRows ? `<h2>带宽汇总</h2><table><tr><th>带宽</th><th>链路数</th></tr>${bwRows}</table>` : ''}
</body></html>`;
};


})(typeof globalThis !== 'undefined' ? globalThis : this);
