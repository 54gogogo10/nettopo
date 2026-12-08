// @ts-check
/* ============================================================
 * NetTopo util-net.js —— 工程加密、IP/掩码、子网分组与检索
 * 阶段 2 从 util.js 拆出：与 util.js 共享同一 TopoUtil 命名空间，
 * 由 index.html 按顺序加载（Node 侧由调用方按同一顺序 require）。
 * ============================================================ */
(function (global) {
'use strict';

const U = global.TopoUtil;
if (!U) throw new Error('util-net.js 必须在 util.js 之后加载');

/* ---------- 工程文件口令加密（PBKDF2-SHA256 + AES-GCM，浏览器/Node 通用 WebCrypto） ---------- */
const _subtle = () => ((typeof globalThis !== 'undefined' && globalThis.crypto && globalThis.crypto.subtle) ? globalThis.crypto.subtle : null);
U.isProjectCryptoAvailable = () => !!_subtle();
const _b64enc = (u8) => { let s = ''; for (let i = 0; i < u8.length; i += 0x8000) s += String.fromCharCode.apply(null, u8.subarray(i, i + 0x8000)); return btoa(s); };
const _b64dec = (s) => { const bin = atob(String(s || '')); const u8 = new Uint8Array(bin.length); for (let i = 0; i < bin.length; i++) u8[i] = bin.charCodeAt(i); return u8; };
/** 加密工程文本 → 信封 JSON（{"app":"NetTopo-Enc",salt,iv,ct}） */
U.encryptProjectText = async (text, pass) => {
  const subtle = _subtle();
  if (!subtle) throw new Error('当前环境不支持 WebCrypto');
  pass = String(pass == null ? '' : pass);
  if (!pass) throw new Error('口令为空');
  const te = new TextEncoder();
  const salt = globalThis.crypto.getRandomValues(new Uint8Array(16));
  const iv = globalThis.crypto.getRandomValues(new Uint8Array(12));
  const key = await subtle.importKey('raw', te.encode(pass), 'PBKDF2', false, ['deriveKey']);
  const dk = await subtle.deriveKey({ name: 'PBKDF2', salt, iterations: 120000, hash: 'SHA-256' }, key, { name: 'AES-GCM', length: 256 }, false, ['encrypt']);
  const ct = new Uint8Array(await subtle.encrypt({ name: 'AES-GCM', iv }, dk, te.encode(String(text))));
  return JSON.stringify({ app: 'NetTopo-Enc', v: 1, kdf: 'PBKDF2-SHA256-120000', salt: _b64enc(salt), iv: _b64enc(iv), ct: _b64enc(ct) });
};
/** 解密信封 JSON → 原文本；口令错误/损坏时抛错 */
U.decryptProjectText = async (envText, pass) => {
  const subtle = _subtle();
  if (!subtle) throw new Error('当前环境不支持 WebCrypto');
  let env;
  try { env = JSON.parse(String(envText)); } catch (e) { throw new Error('信封格式损坏'); }
  if (!env || env.app !== 'NetTopo-Enc' || !env.salt || !env.iv || !env.ct) throw new Error('不是加密工程文件');
  const te = new TextEncoder();
  const key = await subtle.importKey('raw', te.encode(String(pass == null ? '' : pass)), 'PBKDF2', false, ['deriveKey']);
  const dk = await subtle.deriveKey({ name: 'PBKDF2', salt: _b64dec(env.salt), iterations: 120000, hash: 'SHA-256' }, key, { name: 'AES-GCM', length: 256 }, false, ['decrypt']);
  const pt = await subtle.decrypt({ name: 'AES-GCM', iv: _b64dec(env.iv) }, dk, _b64dec(env.ct));
  return new TextDecoder().decode(pt);
};

/* ---------- 子网分组（按 /24 网段归类设备） ---------- */
U.ipv4ToInt = (ip) => {
  const m = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(String(ip || '').trim());
  if (!m) return null;
  const p = m.slice(1).map(Number);
  if (p.some(v => v > 255)) return null;
  return ((p[0] << 24) | (p[1] << 16) | (p[2] << 8) | p[3]) >>> 0;
};
U.intToIpv4 = (n) => [n >>> 24, (n >>> 16) & 255, (n >>> 8) & 255, n & 255].join('.');
U.subnetOf = (ip, bits) => {
  bits = bits == null ? 24 : bits;
  if (!Number.isInteger(bits) || bits < 0 || bits > 32) return null; // 越界位宽不产出非法 CIDR（如 /64 实际按 /32 移位）
  const n = U.ipv4ToInt(ip);
  if (n == null) return null;
  const mask = bits === 0 ? 0 : (~0 << (32 - bits)) >>> 0;
  return U.intToIpv4((n & mask) >>> 0) + '/' + bits;
};

/* 掩码位 → 点分十进制：24 → 255.255.255.0；非法/缺省回退 24 */
U.maskBitsToDotted = (bits) => {
  let n = parseInt(bits, 10);
  if (!Number.isFinite(n) || n < 0 || n > 32) n = 24;
  const mask = n === 0 ? 0 : (~0 << (32 - n)) >>> 0;
  return [(mask >>> 24) & 255, (mask >>> 16) & 255, (mask >>> 8) & 255, mask & 255].join('.');
};

/* 掩码位 → 反掩码（通配掩码，点分）：24 → 0.0.0.255；非法/缺省回退 24 位 */
U.maskBitsToWildcard = (bits) => {
  let n = parseInt(bits, 10);
  if (!Number.isFinite(n) || n < 0 || n > 32) n = 24;
  const w = n === 0 ? 0xffffffff : (~(~0 << (32 - n))) >>> 0;
  return [(w >>> 24) & 255, (w >>> 16) & 255, (w >>> 8) & 255, w & 255].join('.');
};

/* 掩码位 → CIDR 前缀：24 → '/24'；非法/缺省回退 24 位 */
U.maskBitsToCidr = (bits) => {
  let n = parseInt(bits, 10);
  if (!Number.isFinite(n) || n < 0 || n > 32) n = 24;
  return '/' + n;
};

/* CIDR 网段 → 点分掩码：192.168.1.0/24 → 255.255.255.0；非法回退 24 位 */
U.cidrMask = (cidr) => {
  const m = /^\d{1,3}(?:\.\d{1,3}){3}\/(\d{1,2})$/.exec(String(cidr || '').trim());
  return m ? U.maskBitsToDotted(parseInt(m[1], 10)) : '255.255.255.0';
};

/* ---------- IP 子网计算器 ---------- */
/* 掩码文本 → 掩码位：支持 '/24'、整数、点分掩码（255.255.255.192）、反掩码（0.0.0.63）。
 * 按「连续 1 前缀」识别正掩码，按「连续 0 前缀」识别反掩码；混合型（如 0.1.0.0）非法返回 null。 */
U.maskTextToBits = (v) => {
  if (v == null) return null;
  const s = String(v).trim();
  if (!s) return null;
  if (/^\/?(\d{1,2})$/.test(s)) {
    const b = parseInt(s.replace(/^\//, ''), 10);
    return (b >= 0 && b <= 32) ? b : null;
  }
  const m = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(s);
  if (!m) return null;
  const parts = m.slice(1).map(Number);
  if (parts.some(x => x > 255)) return null;
  const n = ((parts[0] << 24) | (parts[1] << 16) | (parts[2] << 8) | parts[3]) >>> 0;
  const ones = (c) => { let k = 0; while (c) { c &= c - 1; k++; } return k; };
  const prefixMask = (bits) => (bits === 0 ? 0 : (~0 << (32 - bits)) >>> 0);
  const onesN = ones(n);
  if ((((n & prefixMask(onesN)) >>> 0) === n) || onesN === 0) return onesN; // 正掩码（前缀连续 1；& 结果转回无符号再比较）
  const wc = (~n) >>> 0;
  const onesW = ones(wc);
  if ((((wc & prefixMask(onesW)) >>> 0) === wc)) return onesW; // 反掩码（wc 为前缀连续 1，前缀位 = ones(wc)）
  return null;
};

/* 「IP[/掩码| 空格 掩码]」输入解析 → {ip, bits}；bits 可能为 null（未给掩码），整体非法返回 null */
U.parseIpMaskText = (text) => {
  const s = String(text == null ? '' : text).trim();
  if (!s) return null;
  const m = /^([0-9.]+)(?:[\s/]+(\S+))?$/.exec(s);
  if (!m) return null;
  if (U.ipv4ToInt(m[1]) == null) return null;
  let bits = null;
  if (m[2] != null && String(m[2]).trim()) {
    bits = U.maskTextToBits(m[2]);
    if (bits == null) return null;
  }
  return { ip: m[1], bits };
};

/* 子网计算：返回 {ip, bits, network, broadcast, mask, wildcard, first, last, total, usable, kind}；
 * kind = 'network'|'broadcast'|'host'；/31 按 RFC 3021 两个可用地址；/32 视为单主机。非法返回 null。 */
U.subnetCalc = (ip, bits) => {
  let b = (typeof bits === 'string' || bits == null) ? U.maskTextToBits(bits == null ? '' : bits) : parseInt(bits, 10);
  if (!Number.isFinite(b)) b = 24; // 缺省 /24
  const n = U.ipv4ToInt(ip);
  if (n == null || b < 0 || b > 32) return null;
  const mask = b === 0 ? 0 : (~0 << (32 - b)) >>> 0;
  const net = (n & mask) >>> 0;
  const bc = (net | ((~mask) >>> 0)) >>> 0;
  const total = b === 0 ? 4294967296 : Math.pow(2, 32 - b);
  let first, last, usable;
  if (b >= 32) { first = net; last = net; usable = 1; }
  else if (b === 31) { first = net; last = bc; usable = 2; }
  else { first = net + 1; last = bc - 1; usable = total - 2; }
  return {
    ip: U.intToIpv4(n), bits: b,
    network: U.intToIpv4(net), broadcast: U.intToIpv4(bc),
    mask: U.maskBitsToDotted(b), wildcard: U.maskBitsToWildcard(b),
    first: U.intToIpv4(first), last: U.intToIpv4(last),
    total, usable,
    kind: b >= 31 ? 'host' : (n === net ? 'network' : (n === bc ? 'broadcast' : 'host'))
  };
};

/* ---------- 拓扑快速搜索（Ctrl+F，画布定位） ----------
 * 设备匹配：名称 / 类型标签 / 管理地址 / 备注 / 型号 / 软件版本 / VLAN 编号与 IP；
 * 连线匹配：两端接口 / 两端 IP / 备注。名称命中优先，其次其他设备字段，最后连线。
 * 返回 [{kind:'node'|'link', id, title, sub}]，最多 limit 条（默认 20）。 */
U.searchTopology = (nodes, links, query, limit) => {
  const q = String(query == null ? '' : query).trim().toLowerCase();
  if (!q) return [];
  limit = Math.max(1, Math.min(100, parseInt(limit, 10) || 20));
  const has = (s) => String(s == null ? '' : s).toLowerCase().indexOf(q) >= 0;
  const nameHits = [], nodeHits = [];
  for (const n of nodes || []) {
    if (!n) continue;
    const t = U.getType(n.type);
    if (has(n.name)) {
      nameHits.push({ kind: 'node', id: n.id, title: n.name, sub: (t && t.label) || '' });
      continue;
    }
    const mg = U.nodeMgmts(n).find(ip => has(ip));
    const vlan = (n.vlans || []).find(v => has(v.id) || has(v.ip));
    if (mg) nodeHits.push({ kind: 'node', id: n.id, title: n.name, sub: '管理地址 ' + mg });
    else if (vlan) nodeHits.push({ kind: 'node', id: n.id, title: n.name, sub: 'VLAN ' + vlan.id + ' ' + vlan.ip });
    else if (has(n.note)) nodeHits.push({ kind: 'node', id: n.id, title: n.name, sub: '备注' });
    else if (has(n.model)) nodeHits.push({ kind: 'node', id: n.id, title: n.name, sub: '型号 ' + n.model });
    else if (has(n.osver)) nodeHits.push({ kind: 'node', id: n.id, title: n.name, sub: '版本 ' + n.osver });
    else if (t && has(t.label)) nodeHits.push({ kind: 'node', id: n.id, title: n.name, sub: '类型 ' + t.label });
  }
  const byId = new Map((nodes || []).map(n => [n.id, n]));
  const linkHits = [];
  for (const l of links || []) {
    if (!l) continue;
    const na = byId.get(l.a), nb = byId.get(l.b);
    if (!na || !nb) continue;
    let field = null;
    if (has(l.aIf) || has(l.bIf)) field = '接口';
    else if (has(l.aIp)) field = 'IP ' + l.aIp;
    else if (has(l.bIp)) field = 'IP ' + l.bIp;
    else if (has(l.note)) field = '备注';
    if (!field) continue;
    linkHits.push({ kind: 'link', id: l.id, title: na.name + ' ⇄ ' + nb.name, sub: field === '接口' ? ('接口 ' + (has(l.aIf) ? l.aIf : l.bIf)) : field });
  }
  return nameHits.concat(nodeHits).slice(0, limit).concat(linkHits).slice(0, limit);
};

/* 解析 VLAN 表达式为编号列表：支持单个（10）、逗号/分号（10,20;30）、
 * 空格（10 20）、范围（10-20、10 to 20）。返回升序去重的数字数组。 */
U.parseVlans = (v) => {
  const s = String(v == null ? '' : v).trim();
  if (!s) return [];
  const out = new Set();
  const norm = s.replace(/\s*to\s*/gi, '-').replace(/\s*-\s*/g, '-');
  for (const seg of norm.split(/[,，;；\s]+/).filter(Boolean)) {
    const m = /^(\d{1,4})(?:-(\d{1,4}))?$/.exec(seg);
    if (!m) continue;
    const a = parseInt(m[1], 10), b = m[2] ? parseInt(m[2], 10) : a;
    if (a < 1 || a > 4094 || b < 1 || b > 4094) continue;
    const lo = Math.min(a, b), hi = Math.max(a, b);
    for (let i = lo; i <= hi; i++) out.add(i);
  }
  return [...out].sort((x, y) => x - y);
};
/* 子网分组配色（按组序号循环取色） */
U.SUBNET_COLORS = ['#6366f1', '#0ea5e9', '#10b981', '#f59e0b', '#ef4444', '#8b5cf6', '#14b8a6', '#f97316', '#84cc16', '#ec4899', '#06b6d4', '#a3e635'];
/* 按接口 IP 网段（优先）/ 管理 IP 网段（兜底）把设备归组，返回可绘制区域 */
U.subnetGroups = (nodes, links, names) => U.subnetGroupsFrom(U.subnetPartition(nodes, links), nodes, names);

/* 网段归组（纯数据段，与节点坐标无关）：[{key, nodeIds[]}]，key 升序。
 * 独立导出供渲染层缓存——拖拽/缩放只改坐标，归组结果不必每帧重算；
 * subnetGroupsFrom 的几何段是 O(组成员) 的轻量计算，随坐标照算。 */
U.subnetPartition = (nodes, links) => {
  const linkIps = new Map(); // nodeId -> [ip...]
  for (const l of links || []) {
    if (!linkIps.has(l.a)) linkIps.set(l.a, []);
    if (!linkIps.has(l.b)) linkIps.set(l.b, []);
    if (l.aIp) linkIps.get(l.a).push(l.aIp);
    if (l.bIp) linkIps.get(l.b).push(l.bIp);
  }
  const primaryOf = (n) => {
    // 优先接口 IP：出现次数最多的网段；其次管理 IP 网段
    const ips = linkIps.get(n.id) || [];
    const cnt = new Map();
    for (const ip of ips) { const s = U.subnetOf(ip); if (s) cnt.set(s, (cnt.get(s) || 0) + 1); }
    let best = null, bestC = 0;
    for (const [s, c] of cnt) {
      if (c > bestC || (c === bestC && (best == null || s < best))) { best = s; bestC = c; }
    }
    if (best) return best;
    const m0 = U.nodeMgmts(n)[0];
    return m0 ? U.subnetOf(m0) : null;
  };
  const groups = new Map();
  for (const n of nodes || []) {
    const s = primaryOf(n);
    if (!s) continue;
    if (!groups.has(s)) groups.set(s, { key: s, nodeIds: [] });
    groups.get(s).nodeIds.push(n.id);
  }
  return [...groups.values()]
    .sort((a, b) => (a.key < b.key ? -1 : a.key > b.key ? 1 : 0))
    .map(g => ({ key: g.key, nodeIds: g.nodeIds }));
};

/** 由归组结果 + 节点当前坐标生成分组框（subnetGroups 的几何段；names 为自定义分组名） */
U.subnetGroupsFrom = (parts, nodes, names) => {
  names = names || {};
  const byId = new Map((nodes || []).map(n => [n.id, n])); // id -> 节点：组内成员解析用
  const pad = 26;
  return (parts || [])
    .map((g, i) => {
      const rects = g.nodeIds.map(id => byId.get(id)).filter(Boolean);
      const [rx0] = U.spreadMinMax(rects.map(r => r.x));
      const [ry0] = U.spreadMinMax(rects.map(r => r.y));
      const [, rx2] = U.spreadMinMax(rects.map(r => r.x + r.w));
      const [, ry2] = U.spreadMinMax(rects.map(r => r.y + r.h));
      const x0 = (rects.length ? rx0 : 0) - pad;
      const y0 = (rects.length ? ry0 : 0) - pad;
      const x1 = (rects.length ? rx2 : 0) + pad;
      const y1 = (rects.length ? ry2 : 0) + pad;
      const custom = names[g.key];
      const n = g.nodeIds.length;
      return {
        key: g.key,
        cidr: g.key,
        name: custom ? custom + '（' + g.key + '·' + n + '台）' : g.key + ' · ' + n + '台',
        color: U.SUBNET_COLORS[i % U.SUBNET_COLORS.length],
        nodeIds: g.nodeIds,
        x: x0, y: y0, w: x1 - x0, h: y1 - y0
      };
    });
};


})(typeof globalThis !== 'undefined' ? globalThis : this);
