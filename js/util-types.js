// @ts-check
/* ============================================================
 * NetTopo util-types.js —— 设备类型 / 图标 / 图数据清洗
 * 阶段 2 从 util.js 拆出：与 util.js 共享同一 TopoUtil 命名空间，
 * 由 index.html 按顺序加载（Node 侧由调用方按同一顺序 require）。
 * ============================================================ */
(function (global) {
'use strict';

const U = global.TopoUtil;
if (!U) throw new Error('util-types.js 必须在 util.js 之后加载');

/* ============ 自定义设备类型 ============ */
U.CUSTOM_KEY = 'nettopo.customTypes';
U.OVERRIDE_KEY = 'nettopo.typeOverrides';
U.PALETTE = ['#0ea5e9', '#10b981', '#e11d48', '#f59e0b', '#8b5cf6', '#14b8a6', '#ec4899', '#84cc16', '#f97316', '#06b6d4'];
U.customTypes = []; // {key, label, c1, c2, stroke, img}
U.typeOverrides = {}; // { key: { c1?, c2?, img? } }  —— 内置/自定义类型均可覆盖颜色与图片

U.loadCustomTypes = () => {
  try {
    const raw = localStorage.getItem(U.CUSTOM_KEY);
    if (raw) U.customTypes = JSON.parse(raw);
    const ov = localStorage.getItem(U.OVERRIDE_KEY);
    if (ov) U.typeOverrides = JSON.parse(ov);
    const cleaned = U.sanitizeTypeData(U.typeOverrides, U.customTypes);
    U.typeOverrides = cleaned.overrides;
    U.customTypes = cleaned.customTypes;
  } catch (e) {
    // localStorage 损坏/配额异常：不留痕地清空会让用户多年自定义类型无提示归零，
    // 且下次保存还会把空值写回（不可恢复）。至少留下可排查的痕迹
    console.warn('自定义类型数据加载失败，已重置为空：', e);
    U.customTypes = []; U.typeOverrides = {};
  }
};
U.saveCustomTypes = () => {
  try { localStorage.setItem(U.CUSTOM_KEY, JSON.stringify(U.customTypes)); } catch (e) { /* 超限时忽略 */ }
};
U.saveTypeOverrides = () => {
  try { localStorage.setItem(U.OVERRIDE_KEY, JSON.stringify(U.typeOverrides)); } catch (e) { /* 超限时忽略 */ }
};

/* ---------- 类型数据安全校验（防止恶意工程/本地存储注入 HTML/SVG） ---------- */
U.isValidColor = (v) => typeof v === 'string' && /^#[0-9a-fA-F]{6}$/.test(v);
/* 图片 dataURL 白名单：data:image MIME + 纯 base64 字符载荷 + 总长上限。
 * 前缀正则之外必须限定载荷字符集——否则 '……base64,QUFB" onerror="x' 会穿透前缀校验（R4/F-2）。
 * opts.svg=true 用于节点级图标（编辑器允许上传 SVG，渲染面为 image/href 安全上下文）。 */
U.MAX_IMG_CHARS = 1500 * 1024;
// 两种 MIME 白名单预编译：sanitizeGraph 逐节点清洗都会调到这里，现场 new RegExp 是纯浪费
U._IMG_RE = /^data:image\/(?:png|jpe?g|gif|webp);base64,[A-Za-z0-9+/=\s]*$/i;
U._IMG_RE_SVG = /^data:image\/(?:png|jpe?g|gif|webp|svg\+xml);base64,[A-Za-z0-9+/=\s]*$/i;
U.isValidImg = (v, opts) => {
  if (v === '') return true;
  if (typeof v !== 'string' || v.length > U.MAX_IMG_CHARS) return false;
  return ((opts && opts.svg) ? U._IMG_RE_SVG : U._IMG_RE).test(v);
};

/* ---------- 机房平面图底图 ----------
 * 与设备图标同一套校验口径（data:image + 纯 base64 载荷），但上限放宽到 6MB：平面图普遍比图标大。
 * 图片以 base64 存进工程文件，所以体积必须有硬上限——否则一张几 MB 的扫描图能让每个自动备份
 * 都变成几十 MB。超限时导入直接拒绝并给出明确提示（不静默压缩、不静默截断）。 */
U.MAX_UNDERLAY_CHARS = 6 * 1024 * 1024;
U.sanitizeUnderlay = (u) => {
  if (!u || typeof u !== 'object') return null;
  const url = typeof u.dataUrl === 'string' ? u.dataUrl : '';
  if (!url || url.length > U.MAX_UNDERLAY_CHARS) return null;
  if (!/^data:image\/(?:png|jpe?g|gif|webp|svg\+xml);base64,[A-Za-z0-9+/=\s]*$/i.test(url)) return null;
  const num = (v, d) => { const n = Number(v); return Number.isFinite(n) ? n : d; };
  const clamp = (v, lo, hi) => Math.max(lo, Math.min(hi, v));
  return {
    dataUrl: url,
    name: String(u.name == null ? '' : u.name).slice(0, 60),
    x: clamp(num(u.x, 0), -1e6, 1e6),
    y: clamp(num(u.y, 0), -1e6, 1e6),
    w: clamp(num(u.w, 1200), 40, 1e6),
    h: clamp(num(u.h, 800), 40, 1e6),
    opacity: clamp(num(u.opacity, 0.85), 0.05, 1),
    locked: !!u.locked,
    visible: u.visible !== false,
    adjust: !!u.adjust
  };
};
/* ---------- 交互式拓扑 HTML 导出 ----------
 * 把当前拓扑导成一个**自包含单文件 HTML**：内嵌 SVG + 点击设备/连线看详情（类型/管理地址/型号/版本/
 * 接口/备注/监控状态）。发给同事不用装软件、离线可看，是唯一能扩大用户面的导出形式。
 * 全部内容本地内联（无外链、无 CDN、无 eval），所有文本转义后再拼——导出件同样要防注入。 */
U.buildInteractiveHtml = (opt) => {
  const o = opt || {};
  const nodes = Array.isArray(o.nodes) ? o.nodes : [];
  const links = Array.isArray(o.links) ? o.links : [];
  const regions = Array.isArray(o.regions) ? o.regions : [];
  const status = o.monitorStatus || {};
  const esc = U.escHtml;
  const M = 40;
  let minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity;
  for (const r of regions) { minX = Math.min(minX, r.x); minY = Math.min(minY, r.y); maxX = Math.max(maxX, r.x + r.w); maxY = Math.max(maxY, r.y + r.h); }
  for (const n of nodes) { minX = Math.min(minX, n.x); minY = Math.min(minY, n.y); maxX = Math.max(maxX, n.x + n.w); maxY = Math.max(maxY, n.y + n.h); }
  if (!isFinite(minX)) { minX = 0; minY = 0; maxX = 800; maxY = 600; }
  const W = Math.ceil(maxX - minX + M * 2), H = Math.ceil(maxY - minY + M * 2);
  const X = (v) => Math.round(v - minX + M), Y = (v) => Math.round(v - minY + M);
  const byId = new Map(nodes.map(n => [n.id, n]));
  // 节点→链路邻接表：每节点全量 filter(links) 是 O(N×L)，大拓扑导出明显变慢
  const linksOf = new Map();
  for (const n of nodes) linksOf.set(n.id, []);
  for (const l of links) {
    if (linksOf.has(l.a)) linksOf.get(l.a).push(l);
    if (linksOf.has(l.b) && l.b !== l.a) linksOf.get(l.b).push(l);
  }
  /** @type {Record<string, any>} */
  const T = U.TYPES || {};
  const statusOf = (id) => {
    const s = status[id];
    if (!s) return null;
    const st = s.state || '';
    const color = st === 'monitoring' ? '#22c55e' : ((st === 'offline' || st === 'error' || st === 'alert') ? '#ef4444' : '#f59e0b');
    return { text: String(s.text || st).slice(0, 200), color };
  };
  const regionSvg = regions.map(r => `<g><rect x="${X(r.x)}" y="${Y(r.y)}" width="${Math.round(r.w)}" height="${Math.round(r.h)}" rx="14" fill="${esc(r.color || '#6366f1')}" fill-opacity="0.06" stroke="${esc(r.color || '#6366f1')}" stroke-opacity="0.5" stroke-dasharray="6 5"/><text x="${X(r.x) + 10}" y="${Y(r.y) + 18}" font-size="13" fill="${esc(r.color || '#6366f1')}">${esc(r.name || '区域')}</text></g>`).join('');
  const linkSvg = links.map(l => {
    const a = byId.get(l.a), b = byId.get(l.b);
    if (!a || !b) return '';
    const x1 = X(a.x + a.w / 2), y1 = Y(a.y + a.h / 2), x2 = X(b.x + b.w / 2), y2 = Y(b.y + b.h / 2);
    const bw = U.normalizeBw(l.bw);
    const color = bw ? U.bwColor(bw) : '#94a3b8';
    const label = [l.aIf, l.bIf].filter(Boolean).join(' ⇄ ');
    return `<g class="lk" data-a="${esc(a.name)}" data-b="${esc(b.name)}" data-if="${esc(label)}" data-bw="${bw ? esc(U.formatBw(bw)) : ''}" data-note="${esc(l.note || '')}">`
      + `<line x1="${x1}" y1="${y1}" x2="${x2}" y2="${y2}" stroke="${color}" stroke-width="2"${l.inferred ? ' stroke-dasharray="5 5"' : ''}/>`
      + `<text x="${(x1 + x2) / 2}" y="${(y1 + y2) / 2 - 4}" font-size="11" fill="#64748b" text-anchor="middle">${esc(label)}</text></g>`;
  }).join('');
  const nodeSvg = nodes.map(n => {
    const tp = T[n.type] || T.other || { c1: '#4b5563', stroke: '#374151', label: '其他' };
    const st = statusOf(n.id);
    const ifs = (linksOf.get(n.id) || []).map(l => {
      const other = byId.get(l.a === n.id ? l.b : l.a);
      const mine = l.a === n.id ? l.aIf : l.bIf;
      const ip = l.a === n.id ? l.aIp : l.bIp;
      return (mine || '') + (ip ? ' ' + ip : '') + ' → ' + ((other && other.name) || '?');
    });
    return `<g class="nd" data-name="${esc(n.name)}" data-type="${esc(tp.label || n.type || '其他')}"`
      + ` data-mgmt="${esc(U.nodeMgmts(n).join('、') || n.mgmt || '')}" data-model="${esc(n.model || '')}" data-os="${esc(n.osver || '')}"`
      + ` data-note="${esc(n.note || '')}" data-status="${esc(st ? st.text : '')}" data-status-color="${esc(st ? st.color : '')}"`
      + ` data-ifs="${esc(ifs.join('；'))}">`
      + `<rect x="${X(n.x)}" y="${Y(n.y)}" width="${Math.round(n.w)}" height="${Math.round(n.h)}" rx="12" fill="${esc(tp.c1)}" stroke="${esc(tp.stroke || tp.c1)}" stroke-width="1.5"/>`
      + `<text x="${X(n.x + n.w / 2)}" y="${Y(n.y + n.h / 2) + 5}" font-size="13" fill="#fff" text-anchor="middle">${esc(n.name)}</text>`
      + (st ? `<circle cx="${X(n.x + n.w) - 9}" cy="${Y(n.y) + 9}" r="5" fill="${esc(st.color)}"/>` : '')
      + `</g>`;
  }).join('');
  const title = String(o.title || '网络拓扑图').slice(0, 80);
  const ver = String(o.appVersion || '').slice(0, 24);
  return `<!DOCTYPE html>
<html lang="zh-CN"><head><meta charset="utf-8"/><meta name="viewport" content="width=device-width,initial-scale=1"/>
<title>${esc(title)}</title>
<style>
 body{margin:0;font:14px/1.6 "Microsoft YaHei",system-ui,sans-serif;color:#0f172a;background:#f8fafc}
 header{padding:12px 18px;border-bottom:1px solid #e2e8f0;background:#fff}
 h1{font-size:17px;margin:0 0 2px} .meta{color:#64748b;font-size:12px}
 main{display:flex;height:calc(100vh - 62px)} #cv{flex:1;overflow:auto;background:#fff}
 #side{width:320px;border-left:1px solid #e2e8f0;padding:14px 16px;overflow:auto;background:#fff}
 .nd{cursor:pointer} .nd:hover rect{filter:brightness(1.12)}
 .lk{cursor:pointer} .lk:hover line{stroke-width:4}
 #side h2{font-size:14px;margin:0 0 8px} #side dl{margin:0;font-size:12.5px} #side dt{color:#64748b;margin-top:8px} #side dd{margin:2px 0 0;word-break:break-all}
 .dot{display:inline-block;width:8px;height:8px;border-radius:50%;margin-right:6px}
 .hint{color:#94a3b8;font-size:12.5px}
</style></head><body>
<header><h1>${esc(title)}</h1><div class="meta">生成时间 ${esc(new Date().toLocaleString('zh-CN'))}　设备 ${nodes.length} 台 · 链路 ${links.length} 条${ver ? '　由 NetTopo ' + esc(ver) + ' 导出' : ''}　（自包含单文件，离线可看；点击设备或连线查看详情）</div></header>
<main><div id="cv"><svg xmlns="http://www.w3.org/2000/svg" width="${W}" height="${H}" viewBox="0 0 ${W} ${H}"><rect width="${W}" height="${H}" fill="#ffffff"/>${regionSvg}${linkSvg}${nodeSvg}</svg></div>
<aside id="side"><h2>详情</h2><div id="info" class="hint">点击画布上的设备或连线查看详情。</div></aside></main>
<script>
(function(){
  var info = document.getElementById('info');
  function esc(s){ return String(s == null ? '' : s).replace(/[&<>"']/g, function(c){ return ({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'})[c]; }); }
  function row(k, v){ return v ? '<dt>' + k + '</dt><dd>' + v + '</dd>' : ''; }
  function show(el){
    var d = el.dataset, html = '';
    if (el.classList.contains('nd')) {
      html = '<h2>' + esc(d.name) + '</h2><dl>'
        + row('类型', esc(d.type)) + row('管理地址', esc(d.mgmt)) + row('型号', esc(d.model)) + row('软件版本', esc(d.os))
        + (d.status ? '<dt>监控状态</dt><dd><span class="dot" style="background:' + esc(d.statusColor) + '"></span>' + esc(d.status) + '</dd>' : '')
        + row('接口', esc(d.ifs)) + row('备注', esc(d.note)) + '</dl>';
    } else {
      html = '<h2>' + esc(d.a) + ' ⇄ ' + esc(d.b) + '</h2><dl>' + row('接口', esc(d.if)) + row('带宽', esc(d.bw)) + row('备注', esc(d.note)) + '</dl>';
    }
    info.innerHTML = html;
  }
  var all = document.querySelectorAll('.nd,.lk');
  for (var i = 0; i < all.length; i++) all[i].addEventListener('click', function(){ show(this); });
})();
</script>
</body></html>`;
};

/* 清洗 typeOverrides / customTypes：剔除非法颜色与图片，避免拼入 innerHTML/SVG 时注入 */
U.sanitizeTypeData = (overrides, customTypes) => {
  const SAFE_KEY = /^[A-Za-z0-9_-]{1,64}$/;
  // 原型键名能通过「普通字符串」正则但会命中原型 setter（__proto__ 赋值改写对象原型而非自有属性）；
  // Object.prototype 的方法名一并拒绝：自定义类型 key='toString' 之类会撞图标查表的继承键
  const DANGEROUS_KEYS = new Set(['__proto__', 'constructor', 'prototype', 'toString', 'valueOf', 'hasOwnProperty', 'isPrototypeOf']);
  const ov = {};
  for (const [key, o] of Object.entries(overrides || {})) {
    if (!SAFE_KEY.test(key)) continue; // 非法 key 直接丢弃，避免拼入 HTML/SVG 属性
    if (DANGEROUS_KEYS.has(key)) continue;
    if (!o || typeof o !== 'object') continue;
    const clean = {};
    if (U.isValidColor(o.c1)) { clean.c1 = o.c1; clean.c2 = U.isValidColor(o.c2) ? o.c2 : o.c1; clean.stroke = U.isValidColor(o.stroke) ? o.stroke : o.c1; }
    if (U.isValidImg(o.img)) clean.img = o.img;
    if (Object.keys(clean).length) ov[key] = clean;
  }
  const arr = Array.isArray(customTypes) ? customTypes.filter(t => t && typeof t === 'object') : [];
  const known = new Set(U.TYPE_ORDER);
  for (const t of arr) {
    const k = typeof t.key === 'string' ? t.key : '';
    if (SAFE_KEY.test(k) && !DANGEROUS_KEYS.has(k)) known.add(k);
  }
  let seq = 1;
  const ct = arr.map(t => {
    if (typeof t.label !== 'string') return null;
    let key = (typeof t.key === 'string' && SAFE_KEY.test(t.key) && !DANGEROUS_KEYS.has(t.key) && !U.TYPE_ORDER.includes(t.key)) ? t.key : null;
    if (!key) { do { key = 'ct' + (seq++); } while (known.has(key)); known.add(key); }
    const clean = { key, label: t.label.slice(0, 64), c1: t.c1, c2: t.c2 || t.c1, stroke: t.stroke || t.c1, img: '' };
    if (!U.isValidColor(clean.c1)) clean.c1 = U.PALETTE[0];
    if (!U.isValidColor(clean.c2)) clean.c2 = clean.c1;
    if (!U.isValidColor(clean.stroke)) clean.stroke = clean.c1;
    if (U.isValidImg(t.img)) clean.img = t.img; else clean.img = '';
    return clean;
  }).filter(Boolean);
  return { overrides: ov, customTypes: ct };
};

/* ---------- 厂商 SNMP 参数预设（CPU / 内存采集） ----------
 * 语义（monitor.js 的 _collectPerf 按此换算，纯函数 cpuPctOf/memPctOf）：
 *   cpuMode 'direct'    → OID 值即利用率百分比（华为/华三/思科/Juniper/飞塔…）
 *   cpuMode 'idle100'   → OID 值是无负载占比（Linux UCD ssCpuIdle）→ CPU% = 100 − 值
 *   memMode 'percent'   → memUsed 值即占用百分比（华为/华三 entity-ext、Juniper、飞塔）
 *   memMode 'usedfree'  → 已用/(已用+空闲)×100（思科字节型）
 *   memMode 'totalavail'→ (总量−可用)/总量×100（Linux UCD memTotalReal/memAvailReal）
 * 表型 OID 一律填**基础前缀**（不带实例号）：monitor 的 snmpGetValue 在 GET 未命中时自动
 * GETNEXT 取子树首个实例，因此前缀形式对「标量 .0」与「表列 .idx」两种设备都成立。
 * verified 标注置信度：lab = 已在本仓 FRR 真机实验室实测取到有效值（含换算结果）；
 * doc = 按厂商公开 MIB 填写，不同型号/固件版本可能不同，面板已提示先 snmpwalk 核对。
 * 只填企业号的厂商仅用于「按 sysObjectID 识别厂商」，不给出未经核实的 OID。 */
U.SNMP_VENDORS = [
  { key: 'huawei', label: '华为 VRP / CE 系列（百分比型）', enterprise: 2011, verified: 'lab',
    cpu: { oid: '1.3.6.1.4.1.2011.5.25.31.1.1.1.1.5', mode: 'direct' },
    mem: { oid: '1.3.6.1.4.1.2011.5.25.31.1.1.1.1.7', mode: 'percent' } },
  { key: 'h3c', label: '华三 H3C Comware V7（百分比型）', enterprise: 25506, verified: 'doc',
    cpu: { oid: '1.3.6.1.4.1.25506.2.6.1.1.1.1.8', mode: 'direct' },
    mem: { oid: '1.3.6.1.4.1.25506.2.6.1.1.1.1.9', mode: 'percent' } },
  { key: 'cisco', label: '思科 IOS / IOS-XE（内存为字节型 used+free）', enterprise: 9, verified: 'lab',
    cpu: { oid: '1.3.6.1.4.1.9.2.1.58', mode: 'direct' },
    mem: { oid: '1.3.6.1.4.1.9.9.48.1.1.1.5', freeOid: '1.3.6.1.4.1.9.9.48.1.1.1.6', mode: 'usedfree' } },
  { key: 'ucd', label: 'Linux / net-snmp UCD（总量+可用）', enterprise: 2021, verified: 'lab',
    cpu: { oid: '1.3.6.1.4.1.2021.11.11.0', mode: 'idle100' },
    mem: { oid: '1.3.6.1.4.1.2021.4.5.0', freeOid: '1.3.6.1.4.1.2021.4.6.0', mode: 'totalavail' } },
  { key: 'juniper', label: 'Juniper Junos（百分比型）', enterprise: 2636, verified: 'doc',
    cpu: { oid: '1.3.6.1.4.1.2636.3.1.13.1.8', mode: 'direct' },
    mem: { oid: '1.3.6.1.4.1.2636.3.1.13.1.11', mode: 'percent' } },
  { key: 'fortinet', label: '飞塔 FortiGate（百分比型）', enterprise: 12356, verified: 'doc',
    cpu: { oid: '1.3.6.1.4.1.12356.101.4.1.3.0', mode: 'direct' },
    mem: { oid: '1.3.6.1.4.1.12356.101.4.1.4.0', mode: 'percent' } },
  /* 锐捷按公开 RG-PLATFORMCOMMON-MIB 预填（未经真机逐一核验，面板提示先用 snmpwalk 核对）；
   * 其余厂商仅按企业号识别（不给 OID 预设，避免给出未经核实的值）：面板会提示按设备手册填写 */
  { key: 'ruijie', label: '锐捷 Ruijie RGOS（RG-PLATFORMCOMMON-MIB，百分比型）', enterprise: 4881, verified: 'doc',
    cpu: { oid: '1.3.6.1.4.1.4881.1.1.1.1.1.4.0', mode: 'direct' },
    mem: { oid: '1.3.6.1.4.1.4881.1.1.1.1.1.7.0', mode: 'percent' } },
  { key: 'zte', label: '中兴 ZTE ZXR（需按手册填 OID）', enterprise: 3902, verified: 'none' },
  { key: 'arista', label: 'Arista EOS（需按手册填 OID）', enterprise: 30065, verified: 'none' },
  { key: 'hpe', label: 'HPE / Aruba（需按手册填 OID）', enterprise: 11, verified: 'none' },
  { key: 'extreme', label: 'Extreme（需按手册填 OID）', enterprise: 1916, verified: 'none' },
  { key: 'paloalto', label: 'Palo Alto PAN-OS（需按手册填 OID）', enterprise: 25461, verified: 'none' },
  { key: 'mikrotik', label: 'MikroTik RouterOS（需按手册填 OID）', enterprise: 14988, verified: 'none' },
  { key: 'f5', label: 'F5 BIG-IP（需按手册填 OID）', enterprise: 3375, verified: 'none' }
];

/** 按企业号取该条厂商定义；找不到返回 null */
U.snmpVendorByEnterprise = (n) => U.SNMP_VENDORS.find(v => v.enterprise === Number(n)) || null;
/** SNMP v3 认证协议选项（与 js/snmp-v3.js 的 AUTH_ALGOS 同集合）：
 *  新固件普遍禁用弱算法——真机实测华为 S6700（YunShan OS V600R025C10SPC500）对 v2c 与 SHA-1 都回
 *  `Error: This algorithm is insecure … install feature-software WEAKEA`，只有 SHA-2 档免装弱加密特性。
 *  故 SHA-2 放前面并按「推荐」标注；弱算法保留（兼容老设备）但注明新固件可能需要放开。 */
U.V3_AUTH_OPTIONS = [
  { v: 'sha2-256', label: 'SHA-2 256（推荐，新固件默认档）' },
  { v: 'sha2-512', label: 'SHA-2 512' },
  { v: 'sha2-384', label: 'SHA-2 384' },
  { v: 'sha2-224', label: 'SHA-2 224' },
  { v: 'sha', label: 'SHA-1（弱，新固件可能要求装 WEAKEA）' },
  { v: 'md5', label: 'MD5（弱，新固件可能要求装 WEAKEA）' }
];
U.V3_AUTH_PROTOS = U.V3_AUTH_OPTIONS.map(o => o.v);
/** 按 key 取厂商定义 */
U.snmpVendorByKey = (k) => U.SNMP_VENDORS.find(v => v.key === String(k || '')) || null;

/** 从 sysObjectID / sysDescr 识别厂商（SNMP 识别结果回填面板用）。
 *  先用标准 sysObjectID 的企业号（最可靠）；缺失或非标准时按 sysDescr 关键词兜底
 *  （同一厂商不同型号未必带标准企业号，如各类「Linux 服务器」） */
U.snmpVendorOf = (objectId, descr) => {
  const m = String(objectId == null ? '' : objectId).match(/^\.?1\.3\.6\.1\.4\.1\.(\d+)/);
  if (m) { const v = U.snmpVendorByEnterprise(m[1]); if (v) return v; }
  const d = String(descr == null ? '' : descr).toLowerCase();
  /** @type {Array<[string, RegExp]>} */
  const KW = [
    ['huawei', /huawei|versatile routing|\bvrp\b/],
    ['h3c', /h3c|comware|hp comware/],
    ['cisco', /cisco|ios[ -]?xe|ios software|cat9k|nexus/],
    ['juniper', /juniper|junos/],
    ['fortinet', /fortigate|fortinet/],
    ['ruijie', /ruijie|\brgos\b/],
    ['zte', /\bzte\b|zxr|zxros/],
    ['arista', /arista|\beos\b/],
    ['ucd', /linux|net-snmp|ubuntu|debian|centos|red hat/]
  ];
  for (const [key, re] of KW) if (re.test(d)) return U.snmpVendorByKey(key);
  return null;
};

/* 文本框可用字体白名单（防止工程文件注入任意字体名/样式串） */
U.TEXT_FONTS = ['Microsoft YaHei', 'SimSun', 'SimHei', 'DengXian', 'KaiTi', 'Arial', 'Consolas', 'Georgia', 'Times New Roman'];

/* id 白名单与危险键（sanitizeGraph / sanitizeRegions 共用）：
 * 原型键名（__proto__ 等）可通过 SAFE_ID 但会命中原型 setter（赋值改写原型而非自有属性，干扰下游 byId 映射） */
const SAFE_ID = /^[A-Za-z0-9_-]{1,64}$/;
const BAD_ID = new Set(['__proto__', 'constructor', 'prototype']);
const idOk = (s, used) => SAFE_ID.test(s) && !BAD_ID.has(s) && !used.has(s);

/* 清洗工程图数据：保证节点/连线/文本框字段类型正确（防缺失字段、NaN 坐标、畸形数据） */
U.sanitizeGraph = (nodes, links, texts) => {
  const num = (v, d) => { const n = Number(v); return Number.isFinite(n) ? n : d; };
  const coord = (v, d) => Math.max(-1e6, Math.min(1e6, num(v, d))); // 坐标钳制，防超大坐标几何 DoS
  const str = (v) => typeof v === 'string' ? v : String(v == null ? '' : v);
  // 掩码位清洗：0-32 整数，否则回退 24（与 vlans.mask 口径一致）
  const maskBitsOf = (v) => { const n = parseInt(v, 10); return Number.isFinite(n) && n >= 0 && n <= 32 ? n : 24; };
  const usedN = new Set(), usedL = new Set(), usedT = new Set();
  const fresh = (prefix, used) => { let id; do { id = U.uid(prefix); } while (used.has(id)); used.add(id); return id; };
  const idMap = new Map(); // 旧 id -> 新 id（仅在不合法/重复时记录）
  const cleanNodes = (Array.isArray(nodes) ? nodes : []).map(n => {
    if (!n || typeof n !== 'object') return null;
    const oldId = str(n.id);
    const id = idOk(oldId, usedN) ? oldId : fresh('n', usedN);
    usedN.add(id);
    // 记录旧 id → 新 id；重复 id 以首个为准（后续重复的旧 id 不再覆盖）
    if (!idMap.has(oldId)) idMap.set(oldId, id);
    const rawType = typeof n.type === 'string' ? n.type : '';
    return {
      id, name: str(n.name).slice(0, 200),
      // 原型键（constructor/toString…）能过 SAFE_ID 但会命中原型链，与 id 的 BAD_ID 口径对齐
      type: (SAFE_ID.test(rawType) && !BAD_ID.has(rawType)) ? rawType : 'other',
      vendor: str(n.vendor).slice(0, 64), // 设备级图标：内置 key 或图片 dataURL
      icon: (typeof n.icon === 'string' && U.NODE_ICON_KEYS.includes(n.icon)) ? n.icon
        : (U.isValidImg(n.icon, { svg: true }) ? n.icon : ''), // 设备级图标：内置 key 或白名单 dataURL（与 isValidImg 同口径）
      x: coord(n.x, 0), y: coord(n.y, 0),
      // 宽高与坐标同口径双向钳制：只钳下限时 w:1e300 之类的畸形数据能通过清洗，画布/导出几何异常
      w: Math.max(Math.min(num(n.w, U.NODE_W), 1e5), 40), h: Math.max(Math.min(num(n.h, U.NODE_H), 1e5), 24),
      // 手动缩放标志：置位后改名/管理地址变化不再自动改写宽高（右键「恢复自适应尺寸」可清除）
      sized: n.sized === true,
      // 规划态标记（规划中 / 尚未实施）：随工程保存；画布用琥珀色虚线区分，规划核对据此列出待核对项
      plan: n.plan === true,
      mgmt: str(n.mgmt).slice(0, 200), note: str(n.note).slice(0, 2000), web: U.normalizeWebUrl(n.web) || '',
      model: str(n.model).slice(0, 64), osver: str(n.osver).slice(0, 64), // 设备型号 / 软件版本（资产清单；SNMP 识别可自动回填版本）
      fields: U.cleanNodeFields(n.fields), // 自定义字段值（责任人/部门/资产编号/维保到期/机柜/U 位…）
      mgmts: (Array.isArray(n.mgmts) ? n.mgmts : []).map(str).filter(Boolean).slice(0, 20).map(s => s.slice(0, 200)),
      // 三层 VLAN 接口（interface vlan）：[{id, ip}]，最多 32 个
      vlans: (Array.isArray(n.vlans) ? n.vlans : []).map(v => {
        if (!v || typeof v !== 'object') return null;
        const id = str(v.id).trim().slice(0, 16);
        const ip = str(v.ip).trim().slice(0, 64);
        const m = parseInt(v.mask, 10);
        return (id && ip) ? { id, ip, mask: Number.isFinite(m) && m >= 0 && m <= 32 ? m : 24 } : null;
      }).filter(Boolean).slice(0, 32)
    };
  }).filter(Boolean);
  const nodeIds = new Set(cleanNodes.map(n => n.id));
  const cleanLinks = (Array.isArray(links) ? links : []).map(l => {
    if (!l || typeof l !== 'object') return null;
    const oldId = str(l.id);
    const id = idOk(oldId, usedL) ? oldId : fresh('l', usedL);
    usedL.add(id);
    const a = idMap.get(str(l.a)) || str(l.a);
    const b = idMap.get(str(l.b)) || str(l.b);
    if (!nodeIds.has(a) || !nodeIds.has(b)) return null; // 引用不存在/非法的节点则丢弃
    const vlanModeOf = (v) => (v === 'access' || v === 'trunk' || v === 'hybrid') ? v : '';
    // 字符串字段统一限长：20MB 恶意工程可携超长文本拖慢渲染/存储（转义正确，无 XSS，纯 DoS 面）
    return {
      id, a, b, aIf: str(l.aIf).slice(0, 64), aIp: str(l.aIp).slice(0, 64), bIf: str(l.bIf).slice(0, 64), bIp: str(l.bIp).slice(0, 64), bw: str(l.bw).slice(0, 32), note: str(l.note).slice(0, 500),
      // 链路聚合组（同名 = 同一聚合组，如 Eth-Trunk1；空 = 普通链路）
      agg: str(l.agg).trim().slice(0, 32),
      // 二层接口 / VLAN 配置 / 掩码位（生成配置时使用）
      aL2: !!l.aL2, bL2: !!l.bL2,
      aVlan: str(l.aVlan).trim().slice(0, 16), bVlan: str(l.bVlan).trim().slice(0, 16),
      aVlanMode: vlanModeOf(l.aVlanMode), bVlanMode: vlanModeOf(l.bVlanMode),
      // 掩码位与 vlans.mask 同口径钳制 0-32：越界值导出回读会被对端钳成 24，掩码静默漂移
      aMask: maskBitsOf(l.aMask), bMask: maskBitsOf(l.bMask),
      // SNMP 二层推断出来的链路：inferred 标记随工程保存，画布以虚线与实测（LLDP/CDP）链路区分。
      // 不做进白名单的话，清洗（合并/导入/打开工程都会走）会把标记静默抹掉——推断结果就冒充实测结果了
      plan: l.plan === true,
      inferred: !!l.inferred,
      inferredBy: str(l.inferredBy).slice(0, 32),
      evidence: str(l.evidence).slice(0, 200)
    };
  }).filter(Boolean);
  const cleanTexts = (Array.isArray(texts) ? texts : []).map(t => {
    if (!t || typeof t !== 'object') return null;
    const oldId = str(t.id);
    const id = idOk(oldId, usedT) ? oldId : fresh('t', usedT);
    usedT.add(id);
    return {
      id, x: coord(t.x, 0), y: coord(t.y, 0),
      w: Math.max(Math.min(num(t.w, 220), 1e5), 40), h: Math.max(Math.min(num(t.h, 56), 1e5), 24),
      text: str(t.text).slice(0, 10000), font: U.TEXT_FONTS.includes(str(t.font)) ? str(t.font) : 'Microsoft YaHei',
      size: Math.max(Math.min(num(t.size, 16), 200), 8),
      color: U.isValidColor(t.color) ? t.color : '#1e293b',
      bold: !!t.bold, italic: !!t.italic,
      align: ['left', 'center', 'right'].includes(t.align) ? t.align : 'left',
      bg: U.isValidColor(t.bg) ? t.bg : ''
    };
  }).filter(Boolean);
  return { nodes: cleanNodes, links: cleanLinks, texts: cleanTexts };
};

/* 区域分组容器清洗（工程/备份回读）：id 白名单、名称限长、坐标钳制、颜色白名单。
 * 区域为几何容器（设备是否属于某区域由设备中心点是否落在框内决定，不存成员表）。 */
U.sanitizeRegions = (regions) => {
  const num = (v, d) => { const n = Number(v); return Number.isFinite(n) ? n : d; };
  const SAFE_ID = /^[A-Za-z0-9_-]{1,64}$/;
  const used = new Set();
  return (Array.isArray(regions) ? regions : []).map(r => {
    if (!r || typeof r !== 'object') return null;
    const oldId = typeof r.id === 'string' ? r.id : '';
    let id = idOk(oldId, used) ? oldId : null;
    if (!id) { do { id = U.uid('r'); } while (used.has(id)); }
    used.add(id);
    return {
      id,
      name: String(r.name == null ? '' : r.name).trim().slice(0, 64) || '区域',
      x: Math.max(-1e6, Math.min(1e6, num(r.x, 0))),
      y: Math.max(-1e6, Math.min(1e6, num(r.y, 0))),
      w: Math.min(Math.max(num(r.w, 480), 60), 1e6),
      h: Math.min(Math.max(num(r.h, 320), 60), 1e6),
      color: U.isValidColor(r.color) ? r.color : '#6366f1'
    };
  }).filter(Boolean);
};

/* 修改类型颜色（内置/自定义均可） */
U.setTypeColor = (key, c1, c2) => {
  if (!/^#[0-9a-fA-F]{6}$/.test(String(c1 || ''))) return; // 仅接受 #rrggbb
  const o = U.typeOverrides[key] || (U.typeOverrides[key] = {});
  if (c1) { o.c1 = c1; o.c2 = c2 || c1; o.stroke = shade(c1, -0.18); }
  U.saveTypeOverrides();
};

/* 设置 / 清除类型图片（内置/自定义均可） */
U.setTypeImage = (key, img) => {
  const o = U.typeOverrides[key] || (U.typeOverrides[key] = {});
  if (img) o.img = img;
  else delete o.img;
  U.saveTypeOverrides();
};

/* 简单颜色加深（用于描边） */
function shade(hex, f) {
  const v = parseInt(hex.slice(1), 16);
  const c = (x) => Math.round(U.clamp(x + x * f, 0, 255));
  return '#' + [c(v >> 16 & 255), c(v >> 8 & 255), c(v & 255)]
    .map(x => x.toString(16).padStart(2, '0')).join('');
}

U.addCustomType = (label, img) => {
  // 删除中间类型后 length+1 可能与已有 key 冲突，循环找不冲突的序号
  const keys = new Set(U.customTypes.map(t => t.key));
  let seq = U.customTypes.length + 1;
  let key = 'ct' + seq;
  while (keys.has(key)) { seq++; key = 'ct' + seq; }
  const c = U.PALETTE[U.customTypes.length % U.PALETTE.length];
  const t = { key, label: String(label || '').trim(), c1: c, c2: c, stroke: c, img: img || '' };
  U.customTypes.push(t);
  U.saveCustomTypes();
  return t;
};

U.removeCustomType = (key) => {
  U.customTypes = U.customTypes.filter(t => t.key !== key);
  delete U.typeOverrides[key];
  U.saveCustomTypes();
  U.saveTypeOverrides();
};

/* 取类型（内置或自定义 + 用户覆盖），未知回退 other。
 *  取值必须查**自有属性**：U.TYPES['constructor'] 会返回 Object 构造函数（truthy），
 *  U.typeOverrides['constructor'] 同理——工程文件里的 type:"constructor" 会让节点类型退化成
 *  {label:undefined}（画布文字变 "undefined"、渐变引用失效），与 BAD_ID 只拦 id 的口径不一致。 */
const hasOwn = (o, k) => Object.prototype.hasOwnProperty.call(o || {}, k);
U.getType = (key) => {
  const base = (hasOwn(U.TYPES, key) ? U.TYPES[key] : null) || U.customTypes.find(t => t.key === key) || U.TYPES.other;
  const ov = hasOwn(U.typeOverrides, key) ? U.typeOverrides[key] : null;
  if (!ov) return base;
  return {
    key: base.key,
    label: base.label,
    c1: ov.c1 || base.c1,
    c2: ov.c2 || base.c2,
    stroke: ov.stroke || base.stroke,
    img: ov.img != null ? ov.img : (base.img || '')
  };
};

/* 全部类型选项 [{key,label}]：内置 + 自定义 */
U.typeList = () => U.TYPE_ORDER.map(k => ({ key: k, label: U.TYPES[k].label }))
  .concat(U.customTypes.map(t => ({ key: t.key, label: t.label })));

/* 图片文件 → 96×96 cover 裁切的 PNG dataURL（控制 localStorage 体积） */
U.imageToDataURL = (file) => new Promise((resolve, reject) => {
  const fr = new FileReader();
  fr.onload = () => {
    const img = new Image();
    img.onload = () => {
      // onload 内同步异常（如无固有尺寸的 SVG 让 scale=Infinity 后 drawImage 抛错）
      // 必须接住并 reject：否则 Promise 永远挂起，调用方（图标上传）无任何反馈
      try {
        const S = 96;
        const c = document.createElement('canvas');
        c.width = S; c.height = S;
        const ctx = c.getContext('2d');
        // 无固有尺寸（img.width=0）时回退 1：与 svgDataUrlToPng 同口径
        const scale = Math.max(S / (img.width || S), S / (img.height || S)) || 1;
        const w = (img.width || S) * scale, h = (img.height || S) * scale;
        ctx.drawImage(img, (S - w) / 2, (S - h) / 2, w, h);
        resolve(c.toDataURL('image/png'));
      } catch (e) { reject(e); }
    };
    img.onerror = () => reject(new Error('图片解析失败'));
    img.src = /** @type {string} */ (fr.result);
  };
  fr.onerror = () => reject(fr.error);
  fr.readAsDataURL(file);
});

/* SVG dataURL → PNG dataURL（96×96，供 VSDX 等只接受位图的导出链路光栅化）。
 * 画布渲染 SVG 原样可用，但 VSDX 的 Foreign 图片形状仅支持位图格式，否则图标在导出中被静默丢弃。
 * 解析失败返回 null（调用方回退为不带图标导出）。 */
U.svgDataUrlToPng = (dataUrl) => new Promise((resolve) => {
  try {
    const img = new Image();
    img.onload = () => {
      try {
        const S = 96;
        const c = document.createElement('canvas');
        c.width = S; c.height = S;
        const ctx = c.getContext('2d');
        const scale = Math.max(S / img.width, S / img.height) || 1;
        const w = (img.width || S) * scale, h = (img.height || S) * scale;
        ctx.drawImage(img, (S - w) / 2, (S - h) / 2, w, h);
        resolve(c.toDataURL('image/png'));
      } catch (e) { resolve(null); }
    };
    img.onerror = () => resolve(null);
    img.src = String(dataUrl);
  } catch (e) { resolve(null); }
});

/* ---------- SVG 图标（24×24，stroke 风格） ---------- */
const I = {
  upload: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round"><path d="M12 16V4m0 0l-4.5 4.5M12 4l4.5 4.5"/><path d="M4 15v3.5A1.5 1.5 0 0 0 5.5 20h13a1.5 1.5 0 0 0 1.5-1.5V15"/></svg>',
  wand: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round"><path d="M4 20L15.5 8.5M13 5l2-2 3 3-2 2"/><path d="M6 8l-1.5 1.5L6 11l1.5-1.5L6 8zM16 15l-1.5 1.5L16 18l1.5-1.5L16 15zM20 6l-1 1 1 1 1-1-1-1z"/></svg>',
  node: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round"><rect x="5" y="7" width="14" height="10" rx="2.5"/><circle cx="9" cy="12" r="1.1" fill="currentColor" stroke="none"/><circle cx="13" cy="12" r="1.1" fill="currentColor" stroke="none"/><path d="M16.5 12h2M2 12h1.5M20.5 12H22"/></svg>',
  link: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round"><path d="M10 13a5 5 0 0 0 7.5.5l2-2a5 5 0 0 0-7-7l-1.1 1.1"/><path d="M14 11a5 5 0 0 0-7.5-.5l-2 2a5 5 0 0 0 7 7l1.1-1.1"/></svg>',
  trash: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round"><path d="M4 7h16M10 4h4M6.5 7l1 13h9l1-13M10 11v5M14 11v5"/></svg>',
  layout: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round"><circle cx="5" cy="6" r="2.2"/><circle cx="19" cy="6" r="2.2"/><circle cx="12" cy="18" r="2.2"/><path d="M6.8 7.4l3.6 8.8M17.2 7.4l-3.6 8.8M7.2 6h9.6"/></svg>',
  fit: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round"><path d="M9 3H4v5M15 3h5v5M9 21H4v-5M15 21h5v-5"/><path d="M8.5 12h7" stroke-dasharray="1.5 2.5"/></svg>',
  undo: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round"><path d="M9 7L4 12l5 5"/><path d="M4 12h10a6 6 0 0 1 6 6v1"/></svg>',
  redo: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round"><path d="M15 7l5 5-5 5"/><path d="M20 12H10a6 6 0 0 0-6 6v1"/></svg>',
  csv: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round"><path d="M13 3H6a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V9l-7-6z"/><path d="M13 3v6h6"/><path d="M8 14h2.5M8 17h2.5M14 14.5l3 4.5M17 14.5l-3 4.5"/></svg>',
  xlsx: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round"><path d="M13 3H6a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V9l-7-6z"/><path d="M13 3v6h6"/><path d="M8.5 14l3 3.5M11.5 14l-3 3.5"/></svg>',
  visio: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round"><path d="M14 3H6a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V9l-6-6z"/><path d="M14 3v6h6"/><path d="M9.5 14l2.5 4M14.5 14l-2.5 4M8 14h1.5M12 18h.5M16.5 14h-1.5"/></svg>',
  moon: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round"><path d="M20.5 14.5A8.5 8.5 0 0 1 9.5 3.5a8.5 8.5 0 1 0 11 11z"/></svg>',
  sun: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round"><circle cx="12" cy="12" r="4.2"/><path d="M12 2.5v2.2M12 19.3v2.2M4.9 4.9l1.6 1.6M17.5 17.5l1.6 1.6M2.5 12h2.2M19.3 12h2.2M4.9 19.1l1.6-1.6M17.5 6.5l1.6-1.6"/></svg>',
  help: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round"><circle cx="12" cy="12" r="9"/><path d="M9.3 9a2.8 2.8 0 0 1 5.4 1c0 1.8-2.7 2.2-2.7 3.7"/><circle cx="12" cy="17.2" r=".4" fill="currentColor" stroke="none"/></svg>',
  search: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round"><circle cx="11" cy="11" r="6.5"/><path d="M20.5 20.5L16 16"/></svg>',
  panel: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round"><path d="M3 6h18M3 12h12M3 18h18M18 9v6M21 12h-3"/></svg>',
  edit: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round"><path d="M4 20l4.5-1L20 7.5a2.1 2.1 0 0 0-3-3L5.5 16 4 20z"/><path d="M14.5 6l3 3"/></svg>',
  locate: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round"><circle cx="12" cy="12" r="3"/><path d="M12 2.5v4M12 17.5v4M2.5 12h4M17.5 12h4"/></svg>',
  close: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round"><path d="M6 6l12 12M18 6L6 18"/></svg>',
  pdf: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round"><path d="M14 3H6a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V9l-6-6z"/><path d="M14 3v6h6"/><path d="M9 13l1.5 4 1.5-4M8 17h5"/></svg>',
  fileplus: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round"><path d="M14 3H6a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V9l-6-6z"/><path d="M14 3v6h6"/><path d="M12 13v5M9.5 15.5h5"/></svg>',
  tag: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round"><path d="M3 12V5a2 2 0 0 1 2-2h7l9 9-9 9-9-9z"/><circle cx="8.5" cy="8.5" r="1.4" fill="currentColor" stroke="none"/></svg>',
  image: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round"><rect x="3.5" y="4.5" width="17" height="15" rx="2.5"/><circle cx="9" cy="10" r="1.6"/><path d="M4 18l5-5 3.5 3.5L16 13l4 4"/></svg>',
  save: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round"><path d="M5 4h11l3 3v13H5z"/><path d="M8 4v5h8V4M8 20v-6h8v6"/></svg>',
  folder: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round"><path d="M3 6.5A1.5 1.5 0 0 1 4.5 5h4l2 2.5h9A1.5 1.5 0 0 1 21 9v8.5a1.5 1.5 0 0 1-1.5 1.5h-15A1.5 1.5 0 0 1 3 17.5v-11z"/></svg>',
  shield: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round"><path d="M12 3l7 3v5c0 4.6-2.9 7.6-7 9-4.1-1.4-7-4.4-7-9V6l7-3z"/><path d="M9 12l2.2 2.2L15.5 9.5"/></svg>',
  caret: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round" stroke-linejoin="round"><path d="M6 9l6 6 6-6"/></svg>',
  download: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round"><path d="M12 4v11m0 0l-4.5-4.5M12 15l4.5-4.5"/><path d="M4 19h16"/></svg>',
  copy: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round"><rect x="9" y="9" width="11" height="11" rx="2.5"/><path d="M5 15H4.5A1.5 1.5 0 0 1 3 13.5v-9A1.5 1.5 0 0 1 4.5 3h9A1.5 1.5 0 0 1 15 4.5V5"/></svg>',
  eye: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round"><path d="M2.5 12S6 5.5 12 5.5 21.5 12 21.5 12 18 18.5 12 18.5 2.5 12 2.5 12z"/><circle cx="12" cy="12" r="3"/></svg>',
  layers: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round"><path d="M12 3l9 5-9 5-9-5 9-5z"/><path d="M3 13l9 5 9-5"/></svg>',
  code: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round"><path d="M8.5 7L4 12l4.5 5M15.5 7L20 12l-4.5 5M13.5 4l-3 16"/></svg>',
  list: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round"><path d="M9 6h11M9 12h11M9 18h11"/><circle cx="4.5" cy="6" r="1.2" fill="currentColor" stroke="none"/><circle cx="4.5" cy="12" r="1.2" fill="currentColor" stroke="none"/><circle cx="4.5" cy="18" r="1.2" fill="currentColor" stroke="none"/></svg>',
  git: '<svg viewBox=\"0 0 24 24\" fill=\"none\" stroke=\"currentColor\" stroke-width=\"1.9\" stroke-linecap=\"round\" stroke-linejoin=\"round\"><circle cx=\"6\" cy=\"6\" r=\"2.4\"/><circle cx=\"18\" cy=\"6\" r=\"2.4\"/><circle cx=\"6\" cy=\"18\" r=\"2.4\"/><path d=\"M8.2 7.4v9.2M15.8 7.4v9.2M8.4 6h7.2M6 8.4v7.2M18 8.4v7.2\"/></svg>',
  clock: '<svg viewBox=\"0 0 24 24\" fill=\"none\" stroke=\"currentColor\" stroke-width=\"1.9\" stroke-linecap=\"round\" stroke-linejoin=\"round\"><circle cx=\"12\" cy=\"12\" r=\"9\"/><path d=\"M12 7v5l3.5 2\"/></svg>',
  archive: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round"><rect x="3.5" y="7.5" width="17" height="11" rx="2"/><path d="M3.5 7.5v-2h17v2M9.5 12h5"/></svg>',
  terminal: '<svg viewBox=\"0 0 24 24\" fill=\"none\" stroke=\"currentColor\" stroke-width=\"1.9\" stroke-linecap=\"round\" stroke-linejoin=\"round\"><rect x=\"3\" y=\"4.5\" width=\"18\" height=\"15\" rx=\"2.5\"/><path d=\"M6.5 9.5l3 2.5-3 2.5\"/><path d=\"M12 14.5h5.5\"/></svg>',
  web: '<svg viewBox=\"0 0 24 24\" fill=\"none\" stroke=\"currentColor\" stroke-width=\"1.9\" stroke-linecap=\"round\" stroke-linejoin=\"round\"><circle cx=\"12\" cy=\"12\" r=\"9\"/><path d=\"M3 12h18M12 3c2.5 2.5 3.8 5.6 3.8 9s-1.3 6.5-3.8 9c-2.5-2.5-3.8-5.6-3.8-9S9.5 5.5 12 3z\"/></svg>',
  about: '<svg viewBox=\"0 0 24 24\" fill=\"none\" stroke=\"currentColor\" stroke-width=\"1.9\" stroke-linecap=\"round\" stroke-linejoin=\"round\"><circle cx=\"12\" cy=\"12\" r=\"9\"/><path d=\"M12 11v5.5\"/><circle cx=\"12\" cy=\"7.8\" r=\"1.1\" fill=\"currentColor\" stroke=\"none\"/></svg>',
  pulse: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round"><path d="M3 12h4l2.5-6 4 12 2.5-6h5"/></svg>'
};
I.grid = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round"><rect x="3.5" y="3.5" width="7" height="7" rx="1.5"/><rect x="13.5" y="3.5" width="7" height="7" rx="1.5"/><rect x="3.5" y="13.5" width="7" height="7" rx="1.5"/><rect x="13.5" y="13.5" width="7" height="7" rx="1.5"/></svg>';
I.tray = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round"><path d="M4 14.5V5.5A1.5 1.5 0 0 1 5.5 4h13A1.5 1.5 0 0 1 20 5.5v9"/><path d="M4 14.5a3.5 3.5 0 0 0 3.5 3.5h9a3.5 3.5 0 0 0 3.5-3.5"/><path d="M9 14.5h6"/></svg>';
I.doc = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round"><path d="M6 3.5h8L18.5 8v12a1.5 1.5 0 0 1-1.5 1.5h-11A1.5 1.5 0 0 1 4.5 20v-15A1.5 1.5 0 0 1 6 3.5z"/><path d="M14 3.5V8h4.5"/><path d="M8.5 13h7M8.5 16.5h7"/></svg>';
I.router = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round"><rect x="3.5" y="10" width="17" height="6" rx="3"/><path d="M8.5 10V7.5h7V10"/><path d="M12 7.5V4.5"/><circle cx="7" cy="13" r=".9" fill="currentColor" stroke="none"/><circle cx="10.5" cy="13" r=".9" fill="currentColor" stroke="none"/><circle cx="14" cy="13" r=".9" fill="currentColor" stroke="none"/><path d="M17.5 13h1.5"/></svg>';
I.switch = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round"><rect x="3.5" y="7.5" width="17" height="9" rx="2"/><circle cx="7" cy="12" r=".9" fill="currentColor" stroke="none"/><circle cx="10.5" cy="12" r=".9" fill="currentColor" stroke="none"/><circle cx="14" cy="12" r=".9" fill="currentColor" stroke="none"/><path d="M17.5 12h1.5"/><path d="M7 7.5V4.5M12 7.5V4.5M17 7.5V4.5"/></svg>';
I.firewall = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round"><path d="M12 3.5l6.5 2.6v4.8c0 4.3-2.6 7.6-6.5 9.1-3.9-1.5-6.5-4.8-6.5-9.1V6.1z"/><path d="M9.5 11.5l1.8 1.8 3.4-3.6"/></svg>';
I.server = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round"><rect x="4" y="3.5" width="16" height="5.5" rx="1.5"/><rect x="4" y="10.5" width="16" height="5.5" rx="1.5"/><rect x="4" y="17.5" width="16" height="3.5" rx="1.5"/><circle cx="7.5" cy="6.2" r=".8" fill="currentColor" stroke="none"/><circle cx="7.5" cy="13.2" r=".8" fill="currentColor" stroke="none"/><circle cx="7.5" cy="19.2" r=".8" fill="currentColor" stroke="none"/><path d="M16.5 5.5h2M16.5 12.5h2M16.5 18.5h2"/></svg>';
I.pc = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round"><rect x="3.5" y="4.5" width="17" height="11" rx="1.5"/><path d="M9 19.5h6M12 15.5v4"/><path d="M6.5 8h11"/></svg>';
I.cloud = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round"><path d="M7.2 17.5a4.3 4.3 0 0 1-.7-8.55 5.6 5.6 0 0 1 10.7-1.25 4.1 4.1 0 0 1-.5 8.16z"/><path d="M9 13.5l2.2 2.2L16 10.5"/></svg>';
I.other = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round"><circle cx="12" cy="12" r="8.5"/><path d="M9.8 9.3a2.4 2.4 0 0 1 4.5 1.1c0 1.6-2.3 2.1-2.3 3.6"/><path d="M12 17.2h.01"/></svg>';
/* 告警铃铛（告警等级与提示音菜单项）：等级越高声音越急，图标只做入口标识 */
I.bell = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round"><path d="M6.5 10a5.5 5.5 0 0 1 11 0c0 4 1.5 5.5 1.5 5.5H5S6.5 14 6.5 10z"/><path d="M10 18.2a2.2 2.2 0 0 0 4 0"/></svg>';
/* 状态反馈图标（toast / 校验用）：圆勾、警告三角、信息圆 */
I.ok = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round"><circle cx="12" cy="12" r="9"/><path d="M8 12.2l2.6 2.6L16.2 9"/></svg>';
I.warn = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round"><path d="M12 3.6L22 20H2z"/><path d="M12 9.2v4.8"/><circle cx="12" cy="17.2" r=".7" fill="currentColor" stroke="none"/></svg>';
I.info = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round"><circle cx="12" cy="12" r="9"/><path d="M12 11v5.2"/><circle cx="12" cy="7.8" r=".9" fill="currentColor" stroke="none"/></svg>';
U.ICONS = I;

/* 节点可用图标 key（设备级自定义图标选择器） */
U.NODE_ICON_KEYS = ['router', 'switch', 'firewall', 'server', 'pc', 'cloud', 'other', 'ap', 'camera', 'printer', 'nas'];
U.NODE_ICON_LABELS = {
  router: '路由器', switch: '交换机', firewall: '防火墙', server: '服务器',
  pc: '终端', cloud: '云/外网', other: '其他', ap: '无线AP', camera: '摄像头', printer: '打印机', nas: '存储NAS'
};
/* 补充的节点图标（与 U.ICONS 同一集合，供渲染器取用） */
U.ICONS.ap = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round"><path d="M12 18.5v.01"/><path d="M7.5 15a6.4 6.4 0 0 1 9 0"/><path d="M4.9 11.6a10.9 10.9 0 0 1 14.2 0"/><path d="M2.4 8a15.4 15.4 0 0 1 19.2 0"/></svg>';
U.ICONS.camera = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round"><path d="M3 8.5A1.5 1.5 0 0 1 4.5 7H7l1.4-2.2A1.5 1.5 0 0 1 9.6 4h4.8a1.5 1.5 0 0 1 1.2.8L17 7h2.5A1.5 1.5 0 0 1 21 8.5v9A1.5 1.5 0 0 1 19.5 19h-15A1.5 1.5 0 0 1 3 17.5z"/><circle cx="12" cy="13" r="3.2"/></svg>';
U.ICONS.printer = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round"><path d="M7 8V4.5A1.5 1.5 0 0 1 8.5 3h7A1.5 1.5 0 0 1 17 4.5V8"/><rect x="3.5" y="8" width="17" height="8" rx="2"/><path d="M7 15.5h10v4.5a1.5 1.5 0 0 1-1.5 1.5h-7A1.5 1.5 0 0 1 7 20z"/><circle cx="17.5" cy="12" r=".9" fill="currentColor" stroke="none"/></svg>';
U.ICONS.nas = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round"><rect x="3" y="4" width="18" height="10" rx="2"/><path d="M3 15h18v4a1.5 1.5 0 0 1-1.5 1.5h-15A1.5 1.5 0 0 1 3 19z"/><circle cx="7" cy="9" r="1.1" fill="currentColor" stroke="none"/><circle cx="11" cy="9" r="1.1" fill="currentColor" stroke="none"/><path d="M16.5 8.5h2M16.5 11.5h2M6.5 18h2.5"/></svg>';

/* 填充所有 .ic 元素 */
U.fillIcons = () => {
  if (typeof document === 'undefined') return;
  U.$$('.ic[data-ic]').forEach(el => {
    const n = el.getAttribute('data-ic');
    // 限自有属性：继承键（toString 等）truthy 但不是 SVG，会往 DOM 写入函数串
    if (Object.prototype.hasOwnProperty.call(I, n)) el.innerHTML = I[n];
  });
};

/* 标注防碰撞：迭代推开重叠的标签框（布局无关）。
 * labels：矩形中心坐标 {x,y,w,h}（x/y 为中心）
 * obstacles：不可压过的矩形，与 DOM 一致用左上角坐标 {x,y,w,h}（x/y 为左上角）
 * opts.bounds：可选 {x,y,w,h}（左上角坐标）页面/画布边界——推开后钳制回边界内，
 * 密集拓扑的标注不再被推出可见区（导出图标注丢失）
 */
U.resolveLabelCollisions = (labels, opts) => {
  opts = opts || {};
  const pad = opts.pad != null ? opts.pad : 4;
  // 障碍物统一换算为中心坐标，与标签同坐标系再参与碰撞
  const obstacles = (opts.obstacles || []).map(o => ({
    x: o.x + o.w / 2, y: o.y + o.h / 2, w: o.w, h: o.h
  }));
  // 边界钳制（中心坐标口径）：每次推开后执行，重叠消解与边界约束共同收敛
  const b = opts.bounds;
  const clampBounds = (lb) => {
    if (!b) return;
    const hw = lb.w / 2, hh = lb.h / 2;
    const x0 = b.x + hw, x1 = b.x + b.w - hw, y0 = b.y + hh, y1 = b.y + b.h - hh;
    if (x1 < x0) lb.x = b.x + b.w / 2; else lb.x = Math.max(x0, Math.min(x1, lb.x));
    if (y1 < y0) lb.y = b.y + b.h / 2; else lb.y = Math.max(y0, Math.min(y1, lb.y));
  };
  const MAX_STEP = 200; // 单次最大推开距离，防止振荡
  const push = (a, b, lockB) => {
    const ox = (a.w + b.w) / 2 + pad - Math.abs(a.x - b.x);
    const oy = (a.h + b.h) / 2 + pad - Math.abs(a.y - b.y);
    if (ox <= 0 || oy <= 0) return false;
    let sx = 0, sy = 0;
    if (ox < oy) {
      sx = (a.x <= b.x ? -1 : 1) * Math.min(ox, MAX_STEP) / (lockB ? 1 : 2);
    } else {
      sy = (a.y <= b.y ? -1 : 1) * Math.min(oy, MAX_STEP) / (lockB ? 1 : 2);
    }
    // a 始终远离 b 移动；lockB 时 b（障碍物）保持不动
    a.x += sx; a.y += sy;
    if (!lockB) { b.x -= sx; b.y -= sy; }
    return true;
  };
  // 大输入（大量标注/节点）使用空间哈希只检查邻近对，避免 O(n²×迭代)；小输入保持原逻辑（行为不变）
  const maxDim = (() => {
    let m = 0;
    for (const lb of labels) m = Math.max(m, lb.w, lb.h);
    for (const ob of obstacles) m = Math.max(m, ob.w, ob.h);
    return m;
  })();
  const big = labels.length * (labels.length + obstacles.length) > 60000;
  // 大规模时收敛轮数封顶：千标注级每轮都是全量扫描，200 轮上限最坏可达数百毫秒；
  // 60 轮后残余的轻微重叠远好过把交互卡死（调用方已把求解挪出交互帧，这里是求解本身的保险）
  const MAX_ITER = labels.length > 500 ? 60 : 200;
  if (!big) {
    for (let iter = 0; iter < MAX_ITER; iter++) {
      let moved = false;
      for (let i = 0; i < labels.length; i++) {
        for (let j = i + 1; j < labels.length; j++) {
          if (push(labels[i], labels[j], false)) moved = true;
        }
      }
      for (const lb of labels) {
        for (const ob of obstacles) {
          if (push(lb, ob, true)) moved = true;
        }
        clampBounds(lb);
      }
      if (!moved) break;
    }
    return labels;
  }
  const CELL = Math.max(1, Math.ceil(maxDim + pad + 1));
  const cellKey = (x, y) => Math.floor(x / CELL) + ',' + Math.floor(y / CELL);
  const items = labels.map((lb, idx) => ({ lb, idx, kind: 0 }));
  for (const ob of obstacles) items.push({ lb: ob, idx: -1, kind: 1 });
  // 网格每轮重建：静态快照下被推开的标签可跨出原 3×3 邻域（MAX_STEP=200），
  // 初始不相邻、迭代中被挤到一起的标签对将永远漏检——与小输入分支的全对扫描行为不一致。
  // 重建成本 O(n)，相对轮内的 9 格邻域扫描可忽略
  for (let iter = 0; iter < MAX_ITER; iter++) {
    const grid = new Map();
    for (const it of items) {
      const k = cellKey(it.lb.x, it.lb.y);
      if (!grid.has(k)) grid.set(k, []);
      grid.get(k).push(it);
    }
    const near = (it) => {
      const kx = Math.floor(it.lb.x / CELL), ky = Math.floor(it.lb.y / CELL);
      const out = [];
      for (let dx = -1; dx <= 1; dx++) {
        for (let dy = -1; dy <= 1; dy++) {
          const arr = grid.get((kx + dx) + ',' + (ky + dy));
          if (arr) for (const o of arr) if (o !== it) out.push(o);
        }
      }
      return out;
    };
    let moved = false;
    for (let i = 0; i < labels.length; i++) {
      const it = { lb: labels[i] };
      for (const o of near(it)) {
        if (o.kind === 1) { if (push(labels[i], o.lb, true)) moved = true; }
        else if (o.idx > i) { if (push(labels[i], o.lb, false)) moved = true; }
      }
      clampBounds(labels[i]);
    }
    if (!moved) break;
  }
  return labels;
};


})(typeof globalThis !== 'undefined' ? globalThis : this);
