// @ts-check
/* ============================================================
 * NetTopo util-discover.js —— 拓扑对比、邻居解析、自动发现与 ARP/MAC 表解析
 * 阶段 2 从 util.js 拆出：与 util.js 共享同一 TopoUtil 命名空间，
 * 由 index.html 按顺序加载（Node 侧由调用方按同一顺序 require）。
 * ============================================================ */
(function (global) {
'use strict';

const U = global.TopoUtil;
if (!U) throw new Error('util-discover.js 必须在 util.js 之后加载');

/* ---------- 拓扑对比（工程 diff） ---------- */
U.diffProjects = (a, b) => {
  const keyOf = (n) => n.name || '';
  const linkKey = (l, byName) => {
    const an = byName.get(l.a) || '', bn = byName.get(l.b) || '';
    // 接口名天然含 '/'（GE0/0/1）、设备名可含 '|'：用不可见控制符做分隔，展示时再拆回
    const k = [an, bn].sort().join('\u0001');
    const ifs = [l.aIf || '', l.aIp || '', l.bIf || '', l.bIp || '', String(l.bw || '')].join('\u0001');
    return k + '\u0002' + ifs;
  };
  const byNameA = new Map(a.nodes.map(n => [n.id, n.name]));
  const byNameB = new Map(b.nodes.map(n => [n.id, n.name]));
  const nameA = new Map(a.nodes.map(n => [n.name, n]));
  const nameB = new Map(b.nodes.map(n => [n.name, n]));
  const addedNodes = [], removedNodes = [], changedNodes = [];
  for (const n of a.nodes) {
    const m = nameB.get(n.name);
    if (!m) removedNodes.push(n.name);
    else if (U.nodeMgmts(n).join('|') !== U.nodeMgmts(m).join('|') || n.type !== m.type || (n.note || '') !== (m.note || '')) changedNodes.push({ name: n.name, from: { mgmt: U.nodeMgmts(n).join(', '), type: n.type, note: n.note }, to: { mgmt: U.nodeMgmts(m).join(', '), type: m.type, note: m.note } });
  }
  for (const n of b.nodes) if (!nameA.has(n.name)) addedNodes.push(n.name);
  const linkSetA = new Set(a.links.map(l => linkKey(l, byNameA)));
  const linkSetB = new Set(b.links.map(l => linkKey(l, byNameB)));
  const addedLinks = [], removedLinks = [];
  const keyToText = (k) => { const [pair, rest] = k.split('\u0002'); const [x, y] = pair.split('\u0001'); const [aIf, aIp, bIf, bIp, bw] = rest.split('\u0001'); return x + ' ⇄ ' + y + (aIf ? ' ' + aIf + ' ' + aIp + ' / ' + bIf + ' ' + bIp : '') + (bw ? ' ' + bw : ''); };
  for (const k of linkSetB) if (!linkSetA.has(k)) addedLinks.push(keyToText(k));
  for (const k of linkSetA) if (!linkSetB.has(k)) removedLinks.push(keyToText(k));
  return { addedNodes, removedNodes, changedNodes, addedLinks, removedLinks };
};

/* ---------- LLDP/CDP 邻居表解析（纯函数，Node 测试可调用） ----------
 * 支持：思科 show cdp neighbors 表格 / show cdp neighbors detail 块、
 * 华为 display lldp neighbor(-brief) 与 H3C display lldp neighbor-information 等键值块、
 * 以及中英文表头的 LLDP 简表。自动尝试三种格式并取命中最多者。
 * 返回 { ok, format, entries:[{localIf, peer, peerIf}], lines } */
const NB_IFACE_CLEAN = (s) => String(s || '').replace(/\s+/g, '');
const nbIsIface = (s) => {
  const t = NB_IFACE_CLEAN(s);
  return /^[A-Za-z][A-Za-z0-9.\/:\-]{0,31}$/.test(t) && /\d/.test(t);
};
const nbFirstToken = (v) => String(v == null ? '' : v).trim().split(/[,\s，、（(]/)[0].slice(0, 64);
/** 从一段文本里取首个合法 IPv4（跳 0.0.0.0 / 255.255.255.255 / 掩码形态）：用于抽取「对端管理地址」。
 *  「IP: 10.0.0.2」「Management address : 10.0.0.2」「IP address: 10.0.0.2 (interface ...)」都能命中。 */
const nbFirstIp = (v) => {
  const m = /(?:^|[^\d.])(\d{1,3}(?:\.\d{1,3}){3})(?![\d.])/.exec(String(v == null ? '' : v));
  if (!m) return '';
  const ip = m[1];
  if (ip.split('.').some(o => +o > 255)) return '';
  if (ip === '0.0.0.0' || ip === '255.255.255.255') return '';
  return ip;
};
const nbIsPeerName = (s) => {
  const t = String(s || '').trim();
  if (!t || t.length > 64) return false;
  if (/^\d+$/.test(t)) return false;                      // 纯数字多为过期时间/序号列
  if (/^[0-9a-fA-F]{2}([-:][0-9a-fA-F]{2}){5}$/.test(t)) return false; // 纯 MAC（ChassisId）
  return /[A-Za-z]/.test(t) || /[\u4e00-\u9fff]/.test(t);
};

U.parseNeighbors = (text) => {
  const clean = String(text == null ? '' : text)
    .replace(/\u001b\[[0-9;?]*[ -/]*[@-~]/g, '')            // 去 ANSI 转义
    .replace(/\u001b[()][0-9A-B]/g, '')
    .slice(0, 200 * 1024);                                  // 误粘贴超大文本兜底
  const lines = clean.replace(/\r\n?/g, '\n').split('\n').slice(0, 5000);

  const mk = (localIf, peer, peerIf, mgmt) => ({ localIf: NB_IFACE_CLEAN(localIf), peer: String(peer || '').trim(), peerIf: peerIf ? NB_IFACE_CLEAN(peerIf) : '', mgmt: String(mgmt || '').trim() });

  /* A. 思科 CDP 表格：Device ID / Local Intrfce / Holdtme / Capability / Platform / Port ID */
  const parseCdpTable = () => {
    const out = [];
    for (let i = 0; i < lines.length; i++) {
      if (!/Device\s+ID\s+.*Local\s+Intrf/i.test(lines[i])) continue;
      for (let j = i + 1; j < lines.length; j++) {
        const ln = lines[j];
        if (!ln.trim()) break;
        if (/Device\s+ID\s+.*Local\s+Intrf/i.test(ln)) continue; // 换页重复表头
        let cells = ln.trim().split(/\s{2,}/);
        if (cells.length < 3 && j + 1 < lines.length) {
          // 超长 Device ID 换行（独占一行，下一行才是接口/保持时间列）：拼接一次续行（防误并后续行）
          const nc = lines[j + 1].trim().split(/\s{2,}/);
          if (nc.length && cells.length + nc.length >= 3) { cells = cells.concat(nc); j++; }
        }
        if (cells.length < 3) break;
        const holdIdx = cells.findIndex((c, x) => x > 0 && /^\d+$/.test(c));
        if (holdIdx < 2) break; // 列结构异常：本表结束
        const peer = cells[0].trim();
        const localIf = cells.slice(1, holdIdx).join(' ').trim();
        const peerIf = cells[cells.length - 1].trim();
        if (!nbIsPeerName(peer) || !nbIsIface(localIf) || !nbIsIface(peerIf)) continue;
        out.push(mk(localIf, peer, peerIf));
        if (out.length >= 2000) return out;
      }
      if (out.length) break;
    }
    return out;
  };

  /* B. LLDP 简表（含中英文表头）：按表头单元格定位 本地接口 / 对端设备 / 对端接口 列 */
  const parseLldpTable = () => {
    const out = [];
    for (let i = 0; i < lines.length; i++) {
      const h = lines[i];
      // 思科标准表头（Device ID / Local Intf / Hold-time / Capability / Port ID）不含 neighbor 字样，
      // 放宽为「local + (port|接口列) + (neighbor|device id)」组合识别
      if (!/local|本地/i.test(h) || !/(intf|port|interface|接口|端口)/i.test(h) || !/(neighbor|对端|邻居|device\s*id)/i.test(h)) continue;
      if (!/\s{2,}/.test(h)) continue;
      const headCells = h.trim().split(/\s{2,}/);
      const idxLocal = headCells.findIndex(c => /local|本地/i.test(c));
      const idxPeer = headCells.findIndex(c => (/(neighbor|对端|邻居)/i.test(c) || /device\s*id/i.test(c)) && !/(intf|port|interface|接口|端口)/i.test(c));
      const idxPeerIf = headCells.findIndex(c => /(intf|port|interface|接口|端口)/i.test(c) && !/local|本地/i.test(c));
      if (idxLocal < 0 || idxPeer < 0) continue;
      for (let j = i + 1; j < lines.length; j++) {
        const ln = lines[j];
        if (!ln.trim() || /Local\s*Intf|Device\s+ID/i.test(ln)) { if (out.length) break; continue; }
        const cells = ln.trim().split(/\s{2,}/);
        if (cells.length <= Math.max(idxPeer, idxPeerIf)) { if (out.length) break; continue; }
        const peer = nbFirstToken(cells[idxPeer]);
        if (!nbIsPeerName(peer)) { if (out.length) break; continue; }
        const localIf = cells[idxLocal] || '';
        const peerIf = idxPeerIf >= 0 ? cells[idxPeerIf] : '';
        if (!nbIsIface(localIf)) { if (out.length) break; continue; }
        out.push(mk(localIf, peer, peerIf));
        if (out.length >= 2000) return out;
      }
      if (out.length) break;
    }
    return out;
  };

  /* C. 键值块（华为/H3C display lldp neighbor、思科 show cdp neighbors detail、H3C verbose）
   * 记录起始三种形态：Local Intf : GE0/0/1（或 Local Interface / 本地接口）、
   * 「GigabitEthernet0/0/1 has 1 neighbor(s):」（华为/H3C verbose 段头）、
   * 「LLDP neighbor-information of port 1[GigabitEthernet1/0/1]:」（H3C verbose 段头，接口在方括号内） */
  const parseBlocks = () => {
    const out = [];
    const REC_START = /^\s*(?:(?:Local\s*Intf(?:\s*ace)?|Local\s*Interface|本地接口)\s*[:：]|[A-Za-z][A-Za-z0-9.\-/]*\d[A-Za-z0-9.\-/]*\s+has\s+\d+\s+neighbors?\s*[(:：])/i;
    const REC_HAS = /^\s*([A-Za-z][A-Za-z0-9.\-/]*\d[A-Za-z0-9.\-/]*)\s+has\s+\d+\s+neighbors?/i;
    const REC_H3C = /^\s*LLDP\s+neighbor-information\s+of\s+port\s*\d*\s*\[([^\]]+)\]/i;
    const DEV_START = /^\s*Device\s*ID\s*[:：]/i;
    const KV = /^\s*([^:：]{1,48}?)\s*[:：]\s*(.+?)\s*$/;
    /** @type {any} */
    let cur = null;
    let segLocal = ''; // 「has N neighbor(s)」/H3C 段头所在端口：段内多个 Device ID 共用
    const flush = () => {
      if (cur && cur.localIf && cur.peer && nbIsIface(cur.localIf) && nbIsPeerName(cur.peer) && out.length < 2000) {
        out.push(mk(cur.localIf, cur.peer, cur.peerIf, cur.mgmt));
      }
      cur = null;
    };
    for (const ln of lines) {
      const h3m = REC_H3C.exec(ln);
      if (REC_START.test(ln) || h3m) {
        flush();
        const hm = REC_HAS.exec(ln);
        segLocal = hm ? NB_IFACE_CLEAN(hm[1]) : (h3m ? NB_IFACE_CLEAN(h3m[1]) : '');
        cur = hm ? { localIf: hm[1], peer: '', peerIf: '' }
                 : { localIf: h3m ? h3m[1] : nbFirstToken(ln.replace(/^[^:：]*[:：]/, '')), peer: '', peerIf: '' };
        continue;
      }
      if (DEV_START.test(ln)) {
        const v = nbFirstToken(ln.replace(/^[^:：]*[:：]/, ''));
        if (cur && cur.localIf && !cur.peer) { cur.peer = v; continue; } // 华为块内的对端 Device ID 行
        // 段头（has N neighbors / H3C verbose）下第 2 个及以后的邻居：继承本段 localIf（此前被静默丢弃）；
        // CDP detail 等无段头场景 segLocal 为空，localIf 由各块自身的 Interface 行回填，不受影响
        flush(); cur = { localIf: segLocal, peer: v, peerIf: '' };
        continue;
      }
      if (!cur) continue;
      const m = KV.exec(ln);
      if (!m) continue;
      const k = m[1].replace(/\s+/g, ' ').toLowerCase();
      const v = m[2].trim();
      if (!cur.peer && /^(?:neighbor\s*(?:s?'\s*)?(?:device|system\s*name)|system\s*name|sysname|对端设备|邻居系统名)$/.test(k)) cur.peer = nbFirstToken(v);
      // 结尾锚定必不可少：华为/H3C verbose 的「Port ID type : Interface name」先于「Port ID : X」出现，
      // 不锚定会把对端接口取成「Interface」（真实设备上必然发生的错配）
      else if (!cur.peerIf && /^(?:neighbors?'\s*port\s*id|neighbor\s*port\s*id|port\s*id(?:\s*\(outgoing\s*port\))?|neighbor\s*intf(?:\s*ace)?|outgoing\s*port|对端接口)$/.test(k)) cur.peerIf = nbFirstToken(v);
      // 对端管理地址（拓扑自动发现靠它递归下钻）：华为/H3C「Management address : 1.2.3.4」、
      // 思科 LLDP detail「Management Addresses:」下的「IP: 1.2.3.4」、CDP detail「IP address: 1.2.3.4」
      else if (!cur.mgmt && /^(?:management\s+address(?:es)?|ip(?:\s+address)?|ipv4(?:\s+address)?|管理地址)$/.test(k)) {
        const ip = nbFirstIp(v);
        if (ip) cur.mgmt = ip;
      }
      else if (!cur.localIf && /^interface\s*[:：]?/.test(k)) { // CDP detail 的 Interface 行
        // 思科 detail 的 Interface 与 Port ID (outgoing port) 同行：
        // 「Interface: Gi0/1,  Port ID (outgoing port): Gi0/24」——逗号后是对端接口，需二次提取
        const pm = /[,，]\s*port\s*id(?:\s*\(outgoing\s*port\))?\s*[:：]\s*(.+)$/i.exec(v);
        if (pm) {
          cur.localIf = nbFirstToken(v.slice(0, pm.index));
          if (!cur.peerIf) cur.peerIf = nbFirstToken(pm[1]);
        } else {
          cur.localIf = nbFirstToken(v);
        }
      }
    }
    flush();
    return out;
  };

  const cdpT = parseCdpTable(), lldpT = parseLldpTable(), blocks = parseBlocks();
  const cands = [
    { format: 'cdp-table', entries: cdpT },
    { format: 'lldp-table', entries: lldpT },
    { format: 'key-value', entries: blocks }
  ].sort((a, b) => b.entries.length - a.entries.length);
  const best = cands[0];
  if (!best.entries.length) {
    return { ok: false, format: '', entries: [], lines: lines.length,
      error: '未识别到邻居表：支持思科 show cdp neighbors、华为/H3C display lldp neighbor 等输出' };
  }
  // 同一本地接口多条记录（如聚合口/重复粘贴）按首条去重
  const seen = new Set();
  const entries = best.entries.filter(e => {
    const k = e.localIf + '→' + e.peer;
    if (seen.has(k)) return false;
    seen.add(k);
    return true;
  });
  return { ok: true, format: best.format, entries, lines: lines.length };
};

/* ---------- 拓扑自动发现（文件 ▾ 拓扑自动发现…）：爬取状态机（**无 I/O，可 Node 测试**） ----------
 * 调用方循环 next() 取设备去查、查到结果后 submit()，直到 next() 返回 null。
 * 状态机只负责「该查谁 / 查到的东西怎么归并」，网络访问由调用方（渲染层 runOneShot）完成。
 * - 设备身份归一：有管理地址按地址认（同 IP 即同一台）；只有名字时按名称认（大小写、末尾域名归一），
 *   后续拿到地址时**原地升格**为地址键并继承已有链路（避免同一台设备被算成两台）
 * - 只有拿到管理地址的邻居才能继续下钻（LLDP/CDP verbose 的 Management address / IP address）；
 *   拿不到地址的邻居仍会进入结果（作为待补地址的节点），但不会被排入查询队列
 * - 深度上限、设备数上限在此强制（超限标记 truncated）；同名自环、两端接口不齐、重复链路全部剔除 */
U.createDiscovery = (opts) => {
  opts = opts || {};
  const clampInt = (v, lo, hi, d) => { const n = parseInt(v, 10); return (n >= lo && n <= hi) ? n : d; };
  const maxDepth = clampInt(opts.maxDepth, 1, 5, 2);
  const maxDevices = clampInt(opts.maxDevices, 1, 200, 60);
  // 名称归一：去首尾空白、小写、去末尾点号与常见域名后缀（SW1 / sw1.corp.local 视为同一台）
  const normName = (s) => String(s == null ? '' : s).trim().toLowerCase().replace(/\.+$/, '').replace(/\.(?:local|lan|corp|domain|com|cn|net|org)$/, '');
  const list = [];
  const byIp = new Map();
  const byName = new Map();
  const links = [];
  const linkSeen = new Set();
  let seq = 0;

  const register = (host, name, depth, source) => {
    host = String(host || '').trim();
    name = String(name || '').trim();
    let d = host ? byIp.get(host) : null;
    if (!d && name) d = byName.get(normName(name));
    if (!d) {
      d = {
        id: 'd' + (++seq), host, name, depth, source: source || 'neighbor',
        queried: false, claimed: false, ok: false, error: '', vendor: '', model: '', version: '', sysName: '',
        neighborCount: 0, discoveredFrom: ''
      };
      list.push(d);
    } else {
      if (host && !d.host) d.host = host;                       // 名字键 → 地址键升格
      if (name && !d.name) d.name = name;
      if (depth < d.depth) d.depth = depth;                     // 更短路径发现时收敛深度
      if (source === 'seed') d.source = 'seed';
    }
    if (d.host) byIp.set(d.host, d);
    if (d.name) byName.set(normName(d.name), d);
    return d;
  };

  /** 加入种子设备（必须有管理地址才会被查询）。返回设备 id */
  const addSeed = (seed) => {
    const d = register(String(seed && seed.host || '').trim(), String(seed && seed.name || '').trim(), 0, 'seed');
    return d.id;
  };
  /** 取下一台待查询设备（有地址、未查过、深度未超限），无则 null */
  const next = () => {
    const d = list.find(x => !x.queried && x.host && x.depth <= maxDepth);
    return d ? { id: d.id, host: d.host, name: d.name, depth: d.depth } : null;
  };
  /** 并发安全取件：取一台并立刻标记「查询中」，供多个 worker 并行爬取（next() 不标记，仅单线程用） */
  const claim = () => {
    const d = list.find(x => !x.queried && !x.claimed && x.host && x.depth <= maxDepth);
    if (!d) return null;
    d.claimed = true;
    return { id: d.id, host: d.host, name: d.name, depth: d.depth };
  };
  const pendingCount = () => list.filter(x => !x.queried && x.host && x.depth <= maxDepth).length;
  /** 提交一台设备的查询结果：entries 形态与 U.parseNeighbors 一致（额外带 mgmt = 对端管理地址） */
  const submit = (id, res) => {
    const d = list.find(x => x.id === id);
    if (!d) return { ok: false, error: '未知设备' };
    res = res || {};
    d.claimed = true;
    d.queried = true;
    d.ok = !!res.ok;
    if (res.error) d.error = String(res.error).slice(0, 200);
    if (res.vendor) d.vendor = String(res.vendor).slice(0, 32);
    if (res.model) d.model = String(res.model).slice(0, 64);
    if (res.version) d.version = String(res.version).slice(0, 64);
    if (res.sysName) { if (!d.name) d.name = String(res.sysName).slice(0, 64); byName.set(normName(d.name), d); }
    const entries = Array.isArray(res.entries) ? res.entries : [];
    d.neighborCount = entries.length;
    const childDepth = d.depth + 1;
    let addedDevices = 0, addedLinks = 0, skipped = 0;
    for (const e of entries) {
      if (!e || !e.peer) { skipped++; continue; }
      const eName = String(e.peer).trim();
      const eHost = String(e.mgmt || '').trim();
      // 自环：对端名/地址与自身相同
      if ((eHost && d.host && eHost === d.host) || (eName && d.name && normName(eName) === normName(d.name))) { skipped++; continue; }
      const aIf = String(e.localIf || '').trim();
      const bIf = String(e.peerIf || '').trim();
      if (!aIf || !bIf) { skipped++; continue; }                 // 两端接口不齐：对建图没用
      const known = (eHost ? byIp.get(eHost) : null) || (eName ? byName.get(normName(eName)) : null);
      const before = list.length;
      let peer = known || null;
      if (peer) {
        // 已知设备也走 register：把「仅有名字」的条目升格为带管理地址，或补全缺失的名字
        peer = register(eHost, eName, childDepth, peer.source || 'neighbor');
      } else if (childDepth <= maxDepth) {
        if (list.length >= maxDevices) { skipped++; continue; }   // 设备数上限：不再新增，只连已知
        peer = register(eHost, eName, childDepth, 'neighbor');
        peer.discoveredFrom = d.host || d.name;
      }
      if (!peer) { skipped++; continue; }                        // 超出深度且未知：不画无地址孤点
      if (list.length > before) addedDevices++;
      const pairKey = [peer.id, d.id].sort().join('|');
      const key = pairKey + '|' + [aIf, bIf].sort().join('→');
      if (linkSeen.has(key)) { skipped++; continue; }
      linkSeen.add(key);
      links.push({
        aId: d.id, bId: peer.id, aIf, bIf, depth: childDepth,
        aHost: d.host, bHost: peer.host, aName: d.name, bName: peer.name
      });
      addedLinks++;
    }
    return { ok: true, addedDevices, addedLinks, skipped };
  };
  const devices = () => list.map(x => ({
    id: x.id, host: x.host, name: x.name, depth: x.depth, source: x.source, queried: x.queried, claimed: x.claimed,
    ok: x.ok, error: x.error, vendor: x.vendor, model: x.model, version: x.version,
    neighborCount: x.neighborCount, discoveredFrom: x.discoveredFrom,
    queryable: !!x.host && x.depth <= maxDepth
  }));
  const linkList = () => links.slice();
  const stats = () => ({
    devices: list.length, queried: list.filter(x => x.queried).length, ok: list.filter(x => x.ok).length,
    failed: list.filter(x => x.queried && !x.ok).length, pending: pendingCount(), links: links.length,
    maxDepth, maxDevices, truncated: list.length >= maxDevices
  });
  return { addSeed, next, claim, submit, devices, links: linkList, stats, maxDepth, maxDevices };
};

/** 从「display version / show version」输出识别厂家（高置信关键词）、型号与版本（尽力而为）。
 *  只填能认出来的字段；认不出就留空（不猜）。用于拓扑自动发现顺带登记厂商/型号。 */
U.parseDeviceVersion = (text) => {
  const s = String(text == null ? '' : text).replace(/\u001b\[[0-9;?]*[ -/]*[@-~]/g, '');
  const out = { vendor: '', model: '', version: '' };
  if (!s.trim()) return out;
  if (/H3C|Comware/i.test(s)) out.vendor = 'h3c';
  else if (/Huawei|Versatile Routing Platform|\bVRP\b/i.test(s)) out.vendor = 'huawei';
  else if (/Ruijie|RGOS|锐捷/i.test(s)) out.vendor = 'ruijie';
  else if (/Cisco IOS|IOS-XE|Cisco Systems|Cisco Nexus/i.test(s)) out.vendor = 'cisco';
  const ver = /VRP\s*\(R\)\s*software,\s*Version\s+([^\r\n]{1,40})/i.exec(s)
    || /\bVersion\s+([0-9][^\s,);]{1,30})/i.exec(s);
  if (ver) out.version = ver[1].trim();
  const model = /HUAWEI\s+([A-Za-z0-9\-\/]{3,24})\s+[^\r\n]{0,24}?uptime is/i.exec(s)
    || /^cisco\s+(\S{3,24})\s*\(/im.exec(s)
    || /^\s*H3C\s+(\S{3,24})\s+/im.exec(s);
  if (model) out.model = model[1].trim();
  return out;
};

/** 把拓扑自动发现的结果合并进图（原地修改 nodes/links）。
 *  与 U.applyNeighbors 同一套匹配语义，但入参是整张发现结果（多设备 + 多链路）：
 *  - 设备：先按管理地址、再按名称（归一：大小写/域名后缀）匹配已有节点；匹配不到才新建
 *    （位置摆在「发现它的那台设备」右侧，同批新节点按 8 行铺开）
 *  - 回填：已有节点缺管理地址时补上发现的地址，缺厂家时补厂家（不覆盖用户已填的值）
 *  - 链路：同设备对且接口一致则复用并回填空缺接口；两端接口不齐的候选在状态机里已被剔除
 *  返回 {ok, addedNodes, addedLinks, updatedLinks, filledMgmt, filledVendor, skipped} */
U.applyDiscovery = (nodes, links, disco, opts) => {
  opts = opts || {};
  if (!disco || typeof disco.devices !== 'function') return { ok: false, error: '发现结果不可用' };
  const normName = (s) => String(s == null ? '' : s).trim().toLowerCase().replace(/\.+$/, '').replace(/\.(?:local|lan|corp|domain|com|cn|net|org)$/, '');
  const devs = disco.devices();
  const dlinks = disco.links();
  const byName = new Map();
  const byIp = new Map();
  const mgmtsOf = (n) => U.nodeMgmts(n).map(x => String(x).trim()).filter(Boolean);
  for (const n of (nodes || [])) {
    byName.set(normName(n.name), n);
    for (const ip of mgmtsOf(n)) byIp.set(ip, n);
  }
  const findNode = (host, name) => (host ? byIp.get(host) : null) || (name ? byName.get(normName(name)) : null) || null;
  const idMap = new Map();
  let addedNodes = 0, filledMgmt = 0, filledVendor = 0;
  for (const d of devs) {
    let node = findNode(d.host, d.name);
    if (!node) {
      const src = findNode('', d.discoveredFrom) || byIp.get(d.discoveredFrom) || null;
      const yOff = (addedNodes % 8) * 70 - 140;
      const nm = d.name || d.host || '未知设备';
      node = {
        id: U.uid('n'), name: nm, type: U.typeOf(nm),
        x: (Number(src && src.x) || 0) + 260, y: (Number(src && src.y) || 0) + yOff,
        w: U.nodeWidthForName(nm), h: U.NODE_H, note: '', mgmt: d.host || ''
      };
      nodes.push(node);
      byName.set(normName(node.name), node);
      if (d.host) byIp.set(d.host, node);
      addedNodes++;
    } else {
      if (d.host && !mgmtsOf(node).length) { node.mgmt = d.host; filledMgmt++; }
      if (d.vendor && !node.vendor && U.cfgTemplates()[d.vendor]) { node.vendor = d.vendor; filledVendor++; }
      if (d.model && !node.note) { node.note = '型号 ' + d.model + (d.version ? ' · ' + d.version : ''); }
    }
    idMap.set(d.id, node);
  }
  let addedLinks = 0, updatedLinks = 0, skipped = 0;
  for (const l of dlinks) {
    const A = idMap.get(l.aId), B = idMap.get(l.bId);
    if (!A || !B || A === B) { skipped++; continue; }
    const la = String(l.aIf || '').trim(), lb = String(l.bIf || '').trim();
    if (!la || !lb) { skipped++; continue; }
    const found = (links || []).find(x => {
      const ab = x.a === A.id && x.b === B.id;
      const ba = x.a === B.id && x.b === A.id;
      if (!ab && !ba) return false;
      const lIf = ab ? (x.aIf || '') : (x.bIf || '');
      const pIf = ab ? (x.bIf || '') : (x.aIf || '');
      if (lIf && pIf) return lIf === la && pIf === lb;
      return !lIf || lIf === la;
    });
    if (found) {
      const ab = found.a === A.id && found.b === B.id;
      let changed = false;
      const fill = (slot, val) => { if (!found[slot] && val) { found[slot] = val; changed = true; } };
      if (ab) { fill('aIf', la); fill('bIf', lb); }
      else { fill('bIf', la); fill('aIf', lb); }
      if (changed) updatedLinks++; else skipped++;
      continue;
    }
    links.push({
      id: U.uid('l'), a: A.id, b: B.id, aIf: la, aIp: '', bIf: lb, bIp: '', bw: '',
      note: String(opts.note || ''), agg: ''
    });
    addedLinks++;
  }
  return { ok: true, addedNodes, addedLinks, updatedLinks, filledMgmt, filledVendor, skipped };
};

/** 邻居表解析结果合并进图（原地修改 nodes/links；返回 {addedNodes, addedLinks, updatedLinks, skipped}）。
 *  - 对端设备按名称匹配：已存在则复用，不存在则新建（类型按名称推断，位置摆在本端设备右侧）
 *  - 已有链路（同设备对、任一端接口名匹配）回填空缺的接口名；两接口齐备但不匹配则跳过 */
U.applyNeighbors = (nodes, links, localId, entries, opts) => {
  opts = opts || {};
  const local = (nodes || []).find(n => n.id === localId);
  if (!local) return { ok: false, error: '本端设备不存在' };
  const byName = new Map((nodes || []).map(n => [String(n.name || '').trim(), n]));
  let addedNodes = 0, addedLinks = 0, updatedLinks = 0, skipped = 0;
  for (const e of (Array.isArray(entries) ? entries : [])) {
    if (!e || !e.localIf || !e.peer) { skipped++; continue; }
    const peerName = String(e.peer).trim();
    let peer = byName.get(peerName);
    if (peer && peer.id === local.id) { skipped++; continue; } // 自环
    if (!peer) {
      const yOff = (addedNodes % 8) * 70 - 140;
      peer = {
        id: U.uid('n'), name: peerName, type: U.typeOf(peerName),
        x: (Number(local.x) || 0) + 260, y: (Number(local.y) || 0) + yOff,
        w: U.nodeWidthForName(peerName), h: U.NODE_H, note: '', mgmt: ''
      };
      nodes.push(peer);
      byName.set(peerName, peer);
      addedNodes++;
    }
    const la = (e.localIf || '').trim(), lb = (e.peerIf || '').trim();
    // 匹配已有链路：同设备对，且（接口齐备并一致）或（对端接口未识别时按本端接口匹配）
    const found = (links || []).find(l => {
      const ab = l.a === local.id && l.b === peer.id;
      const ba = l.a === peer.id && l.b === local.id;
      if (!ab && !ba) return false;
      const lIf = ab ? (l.aIf || '') : (l.bIf || '');
      const pIf = ab ? (l.bIf || '') : (l.aIf || '');
      if (!lb) return !lIf || lIf === la;
      if (lIf && pIf) return lIf === la && pIf === lb;
      return !lIf || lIf === la;
    });
    if (found) {
      const ab = found.a === local.id && found.b === peer.id;
      let changed = false;
      const fill = (slot, val) => { if (!found[slot] && val) { found[slot] = val; changed = true; } };
      if (ab) { fill('aIf', la); fill('bIf', lb); }
      else { fill('bIf', la); fill('aIf', lb); }
      if (changed) updatedLinks++; else skipped++;
      continue;
    }
    if (!lb && !opts.allowMissingPeerIf) { skipped++; continue; }
    links.push({
      id: U.uid('l'), a: local.id, b: peer.id,
      aIf: la, aIp: '', bIf: lb, bIp: '', bw: '',
      note: String(opts.note || ''), agg: ''
    });
    addedLinks++;
  }
  return { ok: true, addedNodes, addedLinks, updatedLinks, skipped };
};

/* ---------- MAC/ARP 表解析与终端定位（纯函数，Node 测试可调用） ----------
 * 支持华为/H3C display arp / display mac-address、思科 show ip arp / show mac address-table、
 * Linux ip neigh / arp -n 的表格输出；接口名跨厂家规范化后与拓扑连线接口匹配，
 * 供「MAC/IP 终端定位」沿拓扑逐跳追踪接入端口。 */

/** MAC 地址规范化：冒号/连字符/思科点分/华为连分/裸 12 位十六进制 → 小写冒号形式；非法返回空串 */
U.normMac = (s) => {
  const t = String(s == null ? '' : s).trim().toLowerCase();
  if (!t) return '';
  if (!/^[0-9a-f]{2}(?:[:-][0-9a-f]{2}){5}$/.test(t)
    && !/^[0-9a-f]{4}[.-][0-9a-f]{4}[.-][0-9a-f]{4}$/.test(t)
    && !/^[0-9a-f]{12}$/.test(t)) return '';
  const hex = t.replace(/[^0-9a-f]/g, '');
  return hex.match(/.{2}/g).join(':');
};

/** 接口名跨厂家规范化：GigabitEthernet1/0/1、GE1/0/1、Gi1/0/1 → ge1/0/1；
 *  Ten-GigabitEthernet/TE/XGE → xge，Eth-Trunk/Port-channel/Po → lag，Vlan-if/Vlanif → vlanif 等。
 *  未识别前缀按小写原样返回（仍支持同写法精确匹配）。用于连线两端接口与设备表内接口的对齐。 */
U.canonIfname = (s) => {
  const t = String(s == null ? '' : s).trim().toLowerCase().replace(/[\s_]/g, '');
  if (!t) return '';
  /** @type {Array<[RegExp, string]>} */
  const MAP = [
    [/^tengigabitethernet/, 'xge'], [/^ten-gigabitethernet/, 'xge'], [/^xgigabitethernet/, 'xge'],
    [/^10gigabitethernet/, 'xge'], [/^tengig/, 'xge'], [/^xge/, 'xge'], [/^10ge(?=\d)/, 'xge'], [/^te(?=\d)/, 'xge'],
    [/^fortygigabitethernet/, 'fge'], [/^40ge(?=\d)/, 'fge'], [/^fo(?=\d)/, 'fge'],
    [/^hundredgigabitethernet/, 'hge'], [/^hundredgige/, 'hge'], [/^100ge(?=\d)/, 'hge'], [/^hu(?=\d)/, 'hge'],
    [/^twentyfivegige/, 'tge'], [/^25ge(?=\d)/, 'tge'],
    [/^gigabitethernet/, 'ge'], [/^gigabiteth/, 'ge'], [/^gi(?=\d)/, 'ge'], [/^ge(?=\d)/, 'ge'],
    [/^eth-trunk/, 'lag'], [/^port-channel/, 'lag'], [/^portchannel/, 'lag'], [/^po(?=\d)/, 'lag'], [/^lag/, 'lag'],
    [/^managementethernet/, 'meth'], [/^management(?=\d)/, 'meth'], [/^meth(?=\d)/, 'meth'], [/^ma(?=\d)/, 'meth'],
    [/^vlan-interface/, 'vlanif'], [/^vlanif(?=\d)/, 'vlanif'], [/^vlan(?=\d)/, 'vlan'],
    [/^loopback/, 'lo'], [/^lo(?=\d)/, 'lo'],
    [/^tunnel/, 'tun'], [/^tu(?=\d)/, 'tun'],
    [/^null(?=\d)/, 'null'], [/^register(?=\d)/, 'reg'],
    [/^fastethernet/, 'fe'], [/^fa(?=\d)/, 'fe'],
    [/^ethernet/, 'eth'], [/^eth(?=\d)/, 'eth'], [/^et(?=\d)/, 'eth'], [/^e(?=\d)/, 'eth'],
    [/^serial/, 'ser'], [/^se(?=\d)/, 'ser'],
    [/^posix/, 'pos'], [/^pos(?=\d)/, 'pos'],
    [/^virtual-ethernet/, 've'], [/^ve(?=\d)/, 've'],
    [/^nve(?=\d)/, 'nve'], [/^mtunnel/, 'mtun'],
    [/^console/, 'con'], [/^aux/, 'aux']
  ];
  for (const [re, pre] of MAP) {
    const m = re.exec(t);
    if (m) return pre + t.slice(m[0].length);
  }
  return t;
};

/** 链路实时流量叠加（监控 ▾ 链路流量叠加）：把各设备最新 ifTable 采样按「设备 + 跨厂家规范化接口名」
 *  对齐到连线两端，计算链路利用率。traffic: { deviceId: { ts, ifs: [{n, oper, speed, in, out}] } }，
 *  in/out 为 bps 速率（首次采样前为 null）。返回 { linkId: { util, inBps, outBps, speedBps, oper, ts, stale } }：
 *  util 为 0~1（可为 >1：配置带宽低于接口速率时），无速率基准为 null；两端都有采样取峰值方向更大的一端；
 *  接口速率缺失回退连线带宽（Mbps）；无匹配采样的连线不出现在结果中；采样超过 maxAgeMs（默认 10 分钟）标 stale。 */
U.buildLinkFlow = (nodes, links, traffic, opts) => {
  const out = {};
  if (!traffic) return out;
  const maxAgeMs = (opts && opts.maxAgeMs) || 10 * 60 * 1000;
  const now = (opts && opts.now) || 0;
  // 设备 -> 规范化接口名 -> 采样行（同名取首行）
  const ifMaps = new Map();
  for (const [devId, t] of Object.entries(traffic)) {
    if (!t || !Array.isArray(t.ifs)) continue;
    const m = new Map();
    for (const f of t.ifs) {
      const key = U.canonIfname(f && f.n);
      if (key && !m.has(key)) m.set(key, f);
    }
    ifMaps.set(devId, { ts: Number(t.ts) || 0, m });
  }
  for (const l of links || []) {
    if (!l || !l.id) continue;
    const ea = ifMaps.get(l.a), eb = ifMaps.get(l.b);
    const ka = U.canonIfname(l.aIf), kb = U.canonIfname(l.bIf);
    const sa = ea && ka ? ea.m.get(ka) : null;
    const sb = eb && kb ? eb.m.get(kb) : null;
    const cands = [];
    for (const [s, ts] of [[sa, ea && ea.ts], [sb, eb && eb.ts]]) {
      if (!s) continue;
      cands.push({ s, ts: ts || 0 });
    }
    if (!cands.length) continue;
    // 速率样本（首采前 in/out 为 null 的行不参与速率比较，但 DOWN 状态仍透出）
    const withRate = cands.filter(c => (c.s.in != null && c.s.in >= 0) || (c.s.out != null && c.s.out >= 0));
    // 取峰值方向更大的一端（链路利用率以重端为准；同一链路两端计数互为收发）
    let best = null;
    for (const c of withRate) {
      const peak = Math.max(c.s.in || 0, c.s.out || 0);
      if (!best || peak > Math.max(best.s.in || 0, best.s.out || 0)) best = c;
    }
    if (!best) continue;
    const anyDown = cands.some(c => c.s.oper === 'down');
    // 速率基准：接口 ifSpeed 优先（bps），缺失回退连线带宽（Mbps 换算）——经 normalizeBw
    // 解析（'1G'/'100M' 等形态），裸 Number('1G')=NaN 会让利用率恒为 null
    const bwMbps = Number(U.normalizeBw(l.bw)) || 0;
    const speedBps = best.s.speed > 0 ? best.s.speed : (bwMbps > 0 ? bwMbps * 1e6 : 0);
    out[l.id] = {
      util: speedBps > 0 ? Math.max(best.s.in || 0, best.s.out || 0) / speedBps : null,
      inBps: best.s.in == null ? null : best.s.in,
      outBps: best.s.out == null ? null : best.s.out,
      speedBps: speedBps || null,
      oper: anyDown ? 'down' : (best.s.oper || ''),
      ts: best.ts,
      stale: best.ts > 0 && now - best.ts > maxAgeMs
    };
  }
  return out;
};

/* ---------- 批量只读巡检（监控 ▾ 批量巡检）：厂家命令预设与只读白名单 ---------- */
/** 各厂家巡检命令预设（全部只读；首条为关分页命令；auto 双厂家 flavor 逐条尝试，与邻居表采集同思路） */
U.INSPECT_PRESETS = {
  auto: ['display version', 'show version', 'get system status', 'display clock', 'show clock', 'display cpu-usage', 'show processes cpu',
    'display memory-usage', 'show memory summary', 'display interface brief', 'show ip interface brief'],
  huawei: ['screen-length 0 temporary', 'display version', 'display clock', 'display cpu-usage', 'display memory-usage',
    'display interface brief', 'display ip routing-table statistics', 'display device'],
  h3c: ['screen-length disable', 'display version', 'display clock', 'display cpu-usage summary', 'display memory',
    'display interface brief', 'display ip routing-table statistics', 'display device'],
  cisco: ['terminal length 0', 'show version', 'show clock', 'show processes cpu', 'show memory summary', 'show ip interface brief'],
  ruijie: ['terminal length 0', 'show version', 'show clock', 'show cpu', 'show memory', 'show ip interface brief'],
  juniper: ['show version', 'show system uptime', 'show chassis environment', 'show system storage', 'show interfaces terse'],
  fortinet: ['get system status', 'get system performance status', 'get router info routing-table summary', 'get system interface physical'],
  linux: ['uname -a', 'uptime', 'free -m', 'df -h']
};

/** 告警自动取证命令集（只读，必须全部通过 U.checkInspectCommands 白名单）：
 *  目标是「告警时刻的现场」——接口状态、路由/邻居、日志尾部；不抓全量配置，避免把口令类内容带进证据。 */
U.EVIDENCE_PRESETS = {
  auto: ['display interface brief', 'show ip interface brief', 'get system interface physical', 'display version', 'show version'],
  huawei: ['screen-length 0 temporary', 'display interface brief', 'display ip routing-table', 'display logbuffer level 6', 'display lldp neighbor'],
  h3c: ['screen-length disable', 'display interface brief', 'display ip routing-table', 'display logbuffer level 6', 'display lldp neighbor-information'],
  cisco: ['terminal length 0', 'show ip interface brief', 'show ip route', 'show logging', 'show lldp neighbors'],
  ruijie: ['terminal length 0', 'show ip interface brief', 'show ip route', 'show logging', 'show lldp neighbors'],
  juniper: ['show interfaces terse', 'show system alarms', 'show lldp neighbors', 'show version'],
  fortinet: ['get system interface physical', 'get system performance status', 'get system status'],
  linux: ['uname -a', 'uptime', 'free -m', 'df -h', 'ip -br a', 'ip neigh']
};

/** 终端输出去 ANSI 转义（取证/巡检结果落盘前统一清洗：颜色码会污染证据文本与 HTML 报告） */
U.stripAnsi = (s) => String(s == null ? '' : s).replace(/\u001b\[[0-9;?]*[ -/]*[@-~]/g, '');

/** 批量巡检只读白名单校验：每条命令必须命中只读前缀（display/show/关分页/Linux 只读），防止配置类命令混入。
 *  非数组输入一律拒绝（防误用）。返回 {ok:true} 或 {ok:false, error}（首条不合规命令）。 */
U.checkInspectCommands = (cmds) => {
  if (!Array.isArray(cmds)) return { ok: false, error: '命令集必须是数组' };
  const ALLOW = [
    /^display\b/, /^show\b/,
    /^get\b/,   // FortiGate 的 get 系列为只读查询（get system status 等）；其写/执行类前缀 config/execute/set 一律不放行
    /^screen-length 0 temporary$/, /^screen-length disable$/, /^terminal length 0$/, /^terminal monitor$/,
    /^uname\b/, /^uptime$/, /^free\b/, /^df\b/, /^ip neigh\b/, /^ip -br\b/
  ];
  for (const c of cmds) {
    const t = String(c == null ? '' : c).trim().toLowerCase();
    if (!t) continue;
    if (t.length > 256) return { ok: false, error: '命令超长：' + t.slice(0, 40) + '…' };
    if (!ALLOW.some(re => re.test(t))) return { ok: false, error: '非只读白名单命令：' + t };
  }
  return { ok: true };
};

/* ================= 配置变更下发（监控 ▾ 配置变更下发） =================
 * 把「生成设备配置」的产物或手工编写的配置片段安全地下发到设备：
 *   变更集解析 → 安全闸门 → 与变更前配置的 dry-run 预判（新增/覆盖/删除、自断管理面）
 *   → 逐行下发（失败即停，前置强制备份）→ 依据变更前配置生成回滚变更单。
 * 全部是纯字符串处理（无网络、无 DOM 依赖），可在 Node 测试中直接调用。
 * 分工：这里是**渲染层的友好校验与预览**；真正兜底的硬守卫在 shell.runDeploy（主进程），
 * 两侧口径保持一致但互不依赖（与批量巡检只读白名单的分工相同，纵深防御）。 */

/** 解析 ARP / MAC 地址表输出（多厂家混合文本，可一次粘贴多张表）：
 *  返回 { arp:[{ip, mac, ifn, vlan}], mac:[{mac, vlan, ifn}] }。
 *  行判定：同时含 IPv4 与合法 MAC → ARP 行；仅含合法 MAC → MAC 表行（vlan 取行内首个 1~4094 整数，
 *  接口取最后一个形如接口的 token）。提示符行/表头/分隔线/无 MAC 行自动跳过。 */
U.parseArpMacTables = (text) => {
  const clean = String(text == null ? '' : text)
    .replace(/\u001b\[[0-9;?]*[ -/]*[@-~]/g, '')
    .replace(/\u001b[()][0-9A-B]/g, '')
    .slice(0, 400 * 1024);
  const arp = [], mac = [];
  const seen = new Set();
  const IPv4_RE = /(?:^|[\s(])(\d{1,3}(?:\.\d{1,3}){3})(?=[\s):]|$)/;
  for (const raw of clean.replace(/\r\n?/g, '\n').split('\n')) {
    const t = raw.replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g, '').trim();
    if (!t) continue;
    const tokens = t.split(/\s+/);
    // MAC token：任一 token 能规范化为 MAC（表头/分隔线/无 MAC 行自动落空）
    let macTok = '';
    for (const tok of tokens) { const m = U.normMac(tok); if (m) { macTok = m; break; } }
    if (!macTok) continue;
    const ipm = IPv4_RE.exec(t);
    const ip = ipm ? ipm[1] : '';
    // 接口 token：含字母与数字、形如接口（复用邻居解析的 nbIsIface 判据），取最后一个
    let ifn = '';
    for (const tok of tokens) { if (nbIsIface(tok)) ifn = NB_IFACE_CLEAN(tok); }
    // vlan：行内首个 1~4094 的整数 token（不含点分数字）
    let vlan = '';
    for (const tok of tokens) {
      if (/^\d{1,4}$/.test(tok) && +tok >= 1 && +tok <= 4094) { vlan = tok; break; }
    }
    if (ip && IPv4_RE.test(ip) && ip.split('.').every(o => +o <= 255)) {
      const k = ip + '|' + macTok;
      if (!seen.has(k)) { seen.add(k); arp.push({ ip, mac: macTok, ifn, vlan }); }
    } else {
      const k = macTok + '|' + (ifn || '') + '|' + vlan;
      if (!seen.has(k)) { seen.add(k); mac.push({ mac: macTok, vlan, ifn }); }
    }
  }
  return { arp, mac };
};

})(typeof globalThis !== 'undefined' ? globalThis : this);
