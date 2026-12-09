// @ts-check
/* ============================================================
 * NetTopo util-ipam.js —— MAC 定位、接口总表、IPAM 实网核对
 * 阶段 2 从 util.js 拆出：与 util.js 共享同一 TopoUtil 命名空间，
 * 由 index.html 按顺序加载（Node 侧由调用方按同一顺序 require）。
 * ============================================================ */
(function (global) {
'use strict';

const U = global.TopoUtil;
if (!U) throw new Error('util-ipam.js 必须在 util.js 之后加载');


/** MAC/IP 终端定位（纯函数）：在多设备 ARP/MAC 表采集结果中逐跳追踪目标 MAC 的接入端口。
 *  @param nodes/links 拓扑数据；@param queryResults deviceId → U.parseArpMacTables 的结果
 *  @param {{ip?: string, mac?: string}} target （至少其一；mac 缺省时先从 ARP 命中行解析出 MAC）
 *  返回 {ok, mac, ip, selfHits, sightings, terminals, unqueried, error}
 *  - sightings：某设备某接口看到目标（arp 命中 IP / mac 表命中 MAC），附沿拓扑推导的下一跳；
 *  - terminals：无拓扑下游连接的 sighting —— 即接入端口候选（金色高亮/定位目标）；
 *  - unqueried：拓扑下游存在但尚未采集的设备（界面可继续查询扩链）。 */
U.traceMacHops = (nodes, links, queryResults, target) => {
  target = target || {};
  queryResults = queryResults || {};
  const nodeList = Array.isArray(nodes) ? nodes : [];
  const linkList = Array.isArray(links) ? links : [];
  const tgtIp = String(target.ip || '').trim();
  const tgtMacIn = U.normMac(target.mac);
  // 目标 IP 即某设备管理地址：直接命中设备本身
  const selfHits = tgtIp ? nodeList.filter(n => U.nodeMgmts(n).includes(tgtIp)).map(n => n.id) : [];
  // 解析目标 MAC：显式给定优先，否则从 ARP 表命中行收集
  const macs = new Set();
  if (tgtMacIn) macs.add(tgtMacIn);
  for (const r of Object.values(queryResults)) {
    for (const row of ((r && r.arp) || [])) {
      if (tgtIp && row.ip === tgtIp && U.normMac(row.mac)) macs.add(U.normMac(row.mac));
    }
  }
  if (!macs.size && !selfHits.length) {
    return { ok: false, mac: '', ip: tgtIp, selfHits: [], sightings: [], terminals: [], unqueried: [], error: '未在已采集设备的 ARP 表中找到该 IP（也未提供 MAC），请扩大采集范围或直接填写 MAC' };
  }
  const macList = [...macs];
  // 连线索引：nodeId → [{linkId, localIf, peerId}]
  const byNode = new Map();
  for (const l of linkList) {
    if (!l || !l.a || !l.b || l.a === l.b) continue;
    if (!byNode.has(l.a)) byNode.set(l.a, []);
    if (!byNode.has(l.b)) byNode.set(l.b, []);
    byNode.get(l.a).push({ linkId: l.id, localIf: l.aIf || '', peerId: l.b });
    byNode.get(l.b).push({ linkId: l.id, localIf: l.bIf || '', peerId: l.a });
  }
  const sightings = [];
  const terminals = [];
  const unqueriedSet = new Set();
  const examined = new Set();
  const queue = [];
  const pushSighting = (nodeId, ifn, vlan, source) => {
    const rec = { nodeId, ifn: String(ifn || ''), vlan: String(vlan || ''), source, next: [], terminal: false };
    // 沿拓扑推导下一跳：连线本端接口与 sighting 接口规范化后一致
    for (const e of (byNode.get(nodeId) || [])) {
      if (!e.localIf || !rec.ifn) continue;
      if (U.canonIfname(e.localIf) === U.canonIfname(rec.ifn)) rec.next.push({ linkId: e.linkId, nodeId: e.peerId });
    }
    if (rec.next.length) {
      for (const nx of rec.next) {
        if (queryResults[nx.nodeId]) { if (!examined.has(nx.nodeId) && !queue.includes(nx.nodeId)) queue.push(nx.nodeId); }
        else unqueriedSet.add(nx.nodeId);
      }
    } else {
      rec.terminal = true;
      terminals.push({ nodeId: rec.nodeId, ifn: rec.ifn, vlan: rec.vlan });
    }
    sightings.push(rec);
  };
  // 种子：有直接命中（ARP 命中 IP / MAC 表或 ARP 行命中 MAC）的设备；随后按 sighting 的拓扑下一跳 BFS 扩散
  for (const devId of Object.keys(queryResults)) {
    const r = queryResults[devId];
    const direct = (r.arp || []).some(row => (tgtIp && row.ip === tgtIp) || macList.includes(row.mac))
      || (r.mac || []).some(row => macList.includes(row.mac));
    if (direct && !queue.includes(devId)) queue.push(devId);
  }
  let guard = 0;
  while (queue.length && guard++ < 512) {
    const devId = queue.shift();
    if (examined.has(devId)) continue;
    examined.add(devId);
    const r = queryResults[devId];
    if (!r) continue;
    for (const row of (r.arp || [])) {
      if (tgtIp && row.ip === tgtIp) pushSighting(devId, row.ifn, row.vlan, 'arp');
      else if (macList.includes(U.normMac(row.mac))) pushSighting(devId, row.ifn, row.vlan, 'arp-mac');
    }
    for (const row of (r.mac || [])) {
      if (macList.includes(U.normMac(row.mac))) pushSighting(devId, row.ifn, row.vlan, 'mac');
    }
  }
  return { ok: true, mac: macList.join('、'), ip: tgtIp, selfHits, sightings, terminals, unqueried: [...unqueriedSet], error: null };
};

/* ---------- 接口总表（全部链路两端接口集中编辑用；纯函数，Node 测试可调用） ----------
 * 每条链路的 a/b 两端各一行（接口名为空的行不生成），按设备名（中文序）+ 接口名排序。 */
U.buildIfTableRows = (nodes, links) => {
  const byId = new Map((Array.isArray(nodes) ? nodes : []).map(n => [n.id, n]));
  const rows = [];
  for (const l of (Array.isArray(links) ? links : [])) {
    const na = byId.get(l.a), nb = byId.get(l.b);
    for (const side of ['a', 'b']) {
      const ifn = String(l[side + 'If'] || '').trim();
      if (!ifn) continue;
      const self = side === 'a' ? na : nb;
      const peer = side === 'a' ? nb : na;
      rows.push({
        key: l.id + '|' + side,
        linkId: l.id, side,
        nodeId: self ? self.id : '', nodeName: self ? self.name : '?',
        ifn,
        ip: String(l[side + 'Ip'] || ''),
        mask: parseInt(l[side + 'Mask'], 10) > 0 && parseInt(l[side + 'Mask'], 10) <= 32 ? parseInt(l[side + 'Mask'], 10) : 24,
        l2: !!l[side + 'L2'],
        vlan: String(l[side + 'Vlan'] || ''),
        vlanMode: l[side + 'VlanMode'] || '',
        agg: String(l.agg || ''),
        peerName: peer ? peer.name : '?', peerIf: String(side === 'a' ? (l.bIf || '') : (l.aIf || '')).trim(),
        note: String(l.note || ''),
        bw: String(l.bw || '')
      });
    }
  }
  rows.sort((x, y) => x.nodeName.localeCompare(y.nodeName, 'zh') || x.ifn.localeCompare(y.ifn, 'zh', { numeric: true }));
  return rows;
};

/* ---------- IP 地址管理（地址清单 / 网段汇总 / 冲突检测） ----------
 * 数据源：设备管理口 + 接口总表（跳过二层接口）。同设备同 IP 去重（管理口与接口重合为同一条目）；
 * 跨设备同 IP 记入冲突。网段按「网络地址/掩码位」聚合，利用率 = 已用 / 可用（subnetCalc 口径）。 */
U.buildIpamData = (nodes, links) => {
  const addrs = [];
  const seen = new Map();   // ip → [{device, source, iface}]
  const dedupe = new Set(); // device|ip 去重（管理口与接口重合）
  const subMap = new Map(); // netKey → 聚合
  const pushAddr = (device, source, iface, ip, maskBits) => {
    const n = U.ipv4ToInt(ip);
    if (n == null) return;
    device = String(device || '?');
    const dk = device + '|' + ip;
    if (dedupe.has(dk)) return;
    dedupe.add(dk);
    let bits = parseInt(maskBits, 10);
    if (!(bits >= 0 && bits <= 32)) bits = 24;
    const calc = U.subnetCalc(ip, bits);
    if (!calc) return;
    const network = calc.network;
    addrs.push({ device, source, iface: String(iface || ''), ip, bits, network });
    const arr = seen.get(ip) || [];
    arr.push({ device, source, iface: String(iface || '') });
    seen.set(ip, arr);
    const sk = network + '/' + bits;
    let sm = subMap.get(sk);
    if (!sm) { sm = { network, bits, usable: calc.usable, ips: [], devices: new Set() }; subMap.set(sk, sm); }
    sm.ips.push(ip);
    sm.devices.add(device);
  };
  for (const n of (Array.isArray(nodes) ? nodes : [])) {
    U.nodeMgmts(n).forEach((ip, i) => pushAddr(n.name, '管理', i === 0 ? '管理口' : '管理口' + (i + 1), ip, 24));
  }
  for (const r of U.buildIfTableRows(nodes, links)) {
    if (r.l2) continue;
    pushAddr(r.nodeName, '接口', r.ifn, r.ip, r.mask);
  }
  const conflicts = [];
  for (const [ip, arr] of seen) {
    if (arr.length > 1) {
      const devs = new Set(arr.map(a => a.device));
      conflicts.push({ ip, entries: arr, crossDevice: devs.size > 1 });
    }
  }
  conflicts.sort((a, b) => (Number(b.crossDevice) - Number(a.crossDevice)) || a.ip.localeCompare(b.ip, 'zh', { numeric: true }));
  const subnets = [...subMap.values()].map(sm => ({
    network: sm.network, bits: sm.bits,
    usable: sm.usable, used: sm.ips.length,
    utilization: sm.usable > 0 ? Math.min(100, Math.round(sm.ips.length / sm.usable * 100)) : 100,
    deviceCount: sm.devices.size
  })).sort((a, b) => b.utilization - a.utilization || a.network.localeCompare(b.network, 'zh', { numeric: true }));
  addrs.sort((a, b) => a.device.localeCompare(b.device, 'zh') || a.network.localeCompare(b.network, 'zh', { numeric: true }) || a.ip.localeCompare(b.ip, 'zh', { numeric: true }));
  return { addrs, subnets, conflicts };
};

/* ---------- IPAM 闭环比对（规划 vs 实网；纯函数，Node 测试可调用） ----------
 * 把「规划清单」（U.buildIpamData：管理口 + 接口 IP）与「实网观测」比对：
 *   实网观测 = 本机存活扫描（ICMP + 本机 ARP 的 MAC） ∪ 设备侧 ARP/MAC 表采集（U.parseArpMacTables）
 * 产出五类结论：私接嫌疑 / 规划冲突 / 未登记在用（黑户）/ 登记未在线 / 登记在用（+ 仅规划、空闲）。
 * 「私接嫌疑」的判据：某登记 IP 的 MAC 出现在**登记设备之外**的设备端口上（设备侧 ARP/MAC 表能定位到端口）。 */
U.IPAM_AUDIT_STATUS = {
  hijack: { label: 'IP 冲突/私接', color: 'var(--danger)', order: 0 },
  conflict: { label: '规划冲突', color: 'var(--danger)', order: 1 },
  intruder: { label: '未登记在用', color: '#f59e0b', order: 2 },
  missing: { label: '登记未在线', color: '#f59e0b', order: 3 },
  ok: { label: '登记在用', color: 'var(--ok, #22c55e)', order: 4 },
  planned: { label: '仅规划', color: 'var(--muted)', order: 5 }
};
/** 规划清单 × 实网观测 → 分类结论。
 *  opts: { alive:[{ip, mac?, ptr?}],            // 本机存活扫描（U.diag.subnetScan 口径）
 *          ipMac:[{ip, mac, devId, devName, ifn, vlan, source}], // 设备侧 ARP/MAC 表采集（已带设备归属）
 *          scanned: 是否做过实测（false 时只输出规划侧，未在线/黑户/私接都不判定） }
 *  返回 { rows, summary, subnetAudit, scanned }
 *  rows 每行：{ip, status, network, bits, plannedBy:[设备名], plannedRows, macs, observedOn, conflict, note} */
U.buildIpamAudit = (data, opts) => {
  opts = opts || {};
  data = (data && typeof data === 'object') ? data : { addrs: [], subnets: [], conflicts: [] };
  const scanned = !!opts.scanned;
  const planned = new Map();   // ip → {ip, network, bits, devices:Set, rows:[]}
  for (const a of (Array.isArray(data.addrs) ? data.addrs : [])) {
    if (!a || !a.ip) continue;
    let p = planned.get(a.ip);
    if (!p) { p = { ip: a.ip, network: a.network, bits: a.bits, devices: new Set(), rows: [] }; planned.set(a.ip, p); }
    p.devices.add(String(a.device || '?'));
    p.rows.push({ device: String(a.device || '?'), source: a.source, iface: String(a.iface || '') });
  }
  const conflictOf = new Map();
  for (const c of (Array.isArray(data.conflicts) ? data.conflicts : [])) if (c && c.ip) conflictOf.set(c.ip, c);
  const obs = new Map();       // ip → {ip, alive, macs:Set, on:[{devId,devName,ifn,vlan,source}]}
  const touch = (ip) => { let o = obs.get(ip); if (!o) { o = { ip, alive: false, macs: new Set(), on: [] }; obs.set(ip, o); } return o; };
  for (const a of (Array.isArray(opts.alive) ? opts.alive : [])) {
    if (!a || !a.ip) continue;
    const o = touch(String(a.ip));
    o.alive = true;
    const m = U.normMac(a.mac);
    if (m) o.macs.add(m);
  }
  for (const r of (Array.isArray(opts.ipMac) ? opts.ipMac : [])) {
    if (!r || !r.ip) continue;
    const o = touch(String(r.ip));
    const m = U.normMac(r.mac);
    if (m) o.macs.add(m);
    const devName = String(r.devName || r.devId || '');
    const k = String(r.devId || '') + '|' + String(r.ifn || '') + '|' + m;
    if (o._seen && o._seen.has(k)) continue;
    (o._seen || (o._seen = new Set())).add(k);
    o.on.push({ devId: String(r.devId || ''), devName, ifn: String(r.ifn || ''), vlan: String(r.vlan || ''), source: String(r.source || ''), mac: m });
  }
  const where = (o) => o.on.filter(x => x.devName).map(x => x.devName + (x.ifn ? '/' + x.ifn : '')).join('、');
  const rows = [];
  const summary = { planned: planned.size, observed: obs.size, ok: 0, missing: 0, intruder: 0, hijack: 0, conflict: 0, plannedOnly: 0, alive: 0 };
  for (const [ip, p] of planned) {
    const o = obs.get(ip);
    const cf = conflictOf.get(ip) || null;
    const owners = [...p.devices];
    let status, note = '';
    if (cf && cf.crossDevice) {
      status = 'conflict';
      note = '规划内 ' + owners.length + ' 台设备使用同一地址：' + owners.join('、');
      summary.conflict++;
    } else if (!o) {
      status = scanned ? 'missing' : 'planned';
      note = scanned ? '实测未发现该地址在线（设备可能未启用或已改址）' : '未做实测（仅规划侧）';
      if (scanned) summary.missing++; else summary.plannedOnly++;
    } else {
      if (o.alive) summary.alive++;
      // 私接/冲突判据必须可证伪：同一 IP 被观测到**多个不同 MAC** 才是硬证据。
      // 不能拿「MAC 出现在非登记设备上」当判据——真实网络里下游设备经上联口可见邻居 MAC，这是常态。
      const macOwners = new Map(o.macs.size ? [...o.macs].map(m => [m, new Set()]) : []);
      for (const x of o.on) {
        if (!x.devName || !macOwners.has(x.mac)) continue;
        macOwners.get(x.mac).add(x.devName + (x.ifn ? '/' + x.ifn : ''));
      }
      if (o.macs.size >= 2) {
        status = 'hijack';
        note = '同一 IP 实测出现 ' + o.macs.size + ' 个不同 MAC：' + [...macOwners.entries()]
          .map(([m, devs]) => m + '（' + ([...devs].join('、') || '本机扫描') + '）').join('；') + ' —— IP 冲突或地址被他人占用';
        summary.hijack++;
      } else {
        status = 'ok';
        note = o.on.length ? ('实测命中：' + where(o)) : (o.alive ? '本机扫描存活' : '设备表中有记录');
        const others = o.on.filter(x => x.devName && !owners.includes(x.devName));
        if (others.length) note += '（该 MAC 亦在 ' + others.map(x => x.devName).filter((v, i, a) => a.indexOf(v) === i).join('、') + ' 上可见，属正常转发路径）';
        summary.ok++;
      }
    }
    rows.push({ ip, status, network: p.network, bits: p.bits, plannedBy: owners, plannedRows: p.rows, macs: o ? [...o.macs] : [], observedOn: o ? o.on : [], conflict: cf, note });
  }
  for (const [ip, o] of obs) {
    if (planned.has(ip)) continue;
    const net = U.subnetOf(ip, 24) || '';
    summary.intruder++;
    rows.push({
      ip, status: 'intruder', network: net, bits: 24, plannedBy: [], plannedRows: [],
      macs: [...o.macs], observedOn: o.on, conflict: null,
      note: (o.on.length ? ('未登记却出现在：' + where(o)) : (o.alive ? '本机扫描存活，规划清单中无此地址' : '设备表中存在该地址，规划清单中无此地址'))
        + (o.macs.size >= 2 ? '（且出现 ' + o.macs.size + ' 个不同 MAC，IP 冲突）' : '')
    });
  }
  const orderOf = (s) => (U.IPAM_AUDIT_STATUS[s] ? U.IPAM_AUDIT_STATUS[s].order : 9);
  const ipNum = (ip) => { const n = U.ipv4ToInt(ip); return n == null ? 0 : n; };
  rows.sort((a, b) => (orderOf(a.status) - orderOf(b.status)) || (a.network === b.network ? ipNum(a.ip) - ipNum(b.ip) : String(a.network).localeCompare(String(b.network), 'zh', { numeric: true })));
  // 网段级汇总：规划容量与实测命中对比（黑户/私接按就近网段归属）
  const subnetAudit = (Array.isArray(data.subnets) ? data.subnets : []).map(s => {
    const mask = s.bits === 0 ? 0 : (0xFFFFFFFF << (32 - s.bits)) >>> 0;
    const base = U.ipv4ToInt(s.network);
    const inNet = (ip) => {
      const n = U.ipv4ToInt(ip);
      return n != null && base != null && ((n & mask) >>> 0) === ((base & mask) >>> 0);
    };
    const mine = rows.filter(r => inNet(r.ip));
    const cnt = (st) => mine.filter(r => r.status === st).length;
    return {
      network: s.network, bits: s.bits, usable: s.usable, used: s.used, deviceCount: s.deviceCount, utilization: s.utilization,
      ok: cnt('ok'), missing: cnt('missing'), intruder: cnt('intruder'), hijack: cnt('hijack'), conflict: cnt('conflict'),
      free: Math.max(0, (s.usable || 0) - (s.used || 0))
    };
  }).sort((a, b) => (b.hijack + b.intruder + b.conflict) - (a.hijack + a.intruder + a.conflict) || b.utilization - a.utilization);
  const unrouted = rows.filter(r => r.status === 'intruder' && !subnetAudit.some(s => {
    const mask = s.bits === 0 ? 0 : (0xFFFFFFFF << (32 - s.bits)) >>> 0;
    const base = U.ipv4ToInt(s.network);
    const n = U.ipv4ToInt(r.ip);
    return n != null && base != null && ((n & mask) >>> 0) === ((base & mask) >>> 0);
  })).length;
  summary.free = subnetAudit.reduce((a, s) => a + s.free, 0);
  summary.unplannedSubnet = unrouted;   // 黑户落在规划网段之外的数量
  return { rows, summary, subnetAudit, scanned };
};

/** 把各设备的 ARP/MAC 采集结果展开成「IP → 观测点」列表，供 IPAM 闭环比对使用。
 *  关键：MAC 地址表行本身只有 MAC 没有 IP，必须把「同一 MAC 在别处 ARP 表里对应的 IP」串起来，
 *  才能发现「这个 IP 的 MAC 出现在另一台设备的接入端口上」——这正是私接判据的来源。
 *  入参 collected: [{devId, devName, arp:[{ip,mac,ifn,vlan}], mac:[{mac,vlan,ifn}]}]
 *  返回 {ipMac:[{ip,mac,devId,devName,ifn,vlan,source}], macCount, ipCount, orphanMac} */
U.resolveIpMacObservations = (collected) => {
  const macToIps = new Map();
  const top = (v) => v == null ? '' : String(v);
  for (const c of (Array.isArray(collected) ? collected : [])) {
    for (const a of ((c && c.arp) || [])) {
      const m = U.normMac(a && a.mac);
      const ip = top(a && a.ip).trim();
      if (!m || U.ipv4ToInt(ip) == null) continue;
      if (!macToIps.has(m)) macToIps.set(m, new Set());
      macToIps.get(m).add(ip);
    }
  }
  const ipMac = [];
  const seen = new Set();
  let macCount = 0, orphanMac = 0;
  const key = (dev, a, b, c, d) => dev + '|' + a + '|' + b + '|' + c + '|' + d;
  for (const c of (Array.isArray(collected) ? collected : [])) {
    if (!c) continue;
    const devId = top(c.devId);
    const base = { devId, devName: top(c.devName) };
    for (const a of (c.arp || [])) {
      const m = U.normMac(a && a.mac);
      const ip = top(a && a.ip).trim();
      if (!m || U.ipv4ToInt(ip) == null) continue;
      // auto 命令集会同时下发多家方言命令，同一张表可能被解析两次：按「设备+IP+MAC+接口」去重
      const k = key(devId, 'arp', ip, m, top(a.ifn));
      if (seen.has(k)) continue;
      seen.add(k);
      ipMac.push(Object.assign({ ip, mac: m, ifn: top(a.ifn), vlan: top(a.vlan), source: 'arp' }, base));
    }
    for (const r of (c.mac || [])) {
      const m = U.normMac(r && r.mac);
      if (!m) continue;
      macCount++;
      const ips = macToIps.get(m);
      if (!ips || !ips.size) { orphanMac++; continue; }   // 没有 IP 佐证的 MAC（纯二层表项）不参与比对
      for (const ip of ips) {
        const k = key(devId, 'mac', ip, m, top(r.ifn));
        if (seen.has(k)) continue;
        seen.add(k);
        ipMac.push(Object.assign({ ip, mac: m, ifn: top(r.ifn), vlan: top(r.vlan), source: 'mac' }, base));
      }
    }
  }
  return { ipMac, macCount, ipCount: new Set(ipMac.map(x => x.ip)).size, orphanMac };
};


})(typeof globalThis !== 'undefined' ? globalThis : this);
