// @ts-check
/* ============================================================
 * NetTopo pdf.js —— 导出 PDF（图片嵌入方案，文字 100% 可靠显示）
 *   buildSvgImage(): 生成纯属性 SVG（无 CSS 依赖，供 canvas 渲染）
 *   buildImagePDF(): 把 JPEG 嵌入单页 PDF（手写 PDF，DCTDecode）
 * 纯函数，可在 Node 中测试。
 * ============================================================ */
(function (global) {
'use strict';
const U = global.TopoUtil;

/* ---------- 导出用 SVG（矢量，纯属性） ---------- */
function buildSvgImage(graph, opts) {
  opts = opts || {};
  const nodes = graph.nodes || [];
  const links = graph.links || [];
  const regions = graph.regions || [];
  const M = 60; // 边距 px

  let minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity;
  // 底图（机房平面图）也参与取景：否则导出的图会把平面图裁掉一半
  const underlay = (graph.underlay && graph.underlay.visible !== false && graph.underlay.dataUrl) ? graph.underlay : null;
  if (underlay) {
    minX = Math.min(minX, underlay.x); minY = Math.min(minY, underlay.y);
    maxX = Math.max(maxX, underlay.x + underlay.w); maxY = Math.max(maxY, underlay.y + underlay.h);
  }
  for (const r of regions) {
    minX = Math.min(minX, r.x); minY = Math.min(minY, r.y);
    maxX = Math.max(maxX, r.x + r.w); maxY = Math.max(maxY, r.y + r.h);
  }
  for (const n of nodes) {
    minX = Math.min(minX, n.x); minY = Math.min(minY, n.y);
    maxX = Math.max(maxX, n.x + n.w); maxY = Math.max(maxY, n.y + n.h);
  }
  for (const t of (graph.texts || [])) {
    minX = Math.min(minX, t.x); minY = Math.min(minY, t.y);
    maxX = Math.max(maxX, t.x + (t.w || 160)); maxY = Math.max(maxY, t.y + (t.h || 40));
  }
  if (!isFinite(minX)) { minX = 0; minY = 0; maxX = 800; maxY = 600; }
  const W = Math.ceil(maxX - minX + M * 2), H = Math.ceil(maxY - minY + M * 2);
  const X = (px) => px - minX + M, Y = (py) => py - minY + M;

  const esc = U.escXml;
  const parts = [];
  // 根元素必须声明 xmlns:xlink：底图 `<image>` 双写 href/xlink:href（老 WebKit 只认 xlink），
  // 而 SVG 被 Image/文件打开时按 XML 解析——未声明的前缀是致命错误，会导致
  // 「有底图的工程」导出 PDF/PNG 直接走 img.onerror、导出的 .svg 打不开（实测 Chrome 报
  // Namespace prefix xlink for href on image is not defined）。设备图标走 DOM setAttributeNS，不受影响。
  parts.push(`<svg xmlns="http://www.w3.org/2000/svg" xmlns:xlink="http://www.w3.org/1999/xlink" width="${W}" height="${H}" viewBox="0 0 ${W} ${H}">`);
  parts.push(`<rect x="0" y="0" width="${W}" height="${H}" fill="#ffffff"/>`);

  // 底图先画（垫在所有元素之下）：透明度沿用画布设置，导出件与屏幕所见一致。
  // dataUrl 属性值过 esc：正常 base64 载荷不含 XML 特殊字符属纵深防御，防上游白名单失守时属性逃逸
  if (underlay) {
    parts.push(`<image x="${X(underlay.x)}" y="${Y(underlay.y)}" width="${underlay.w}" height="${underlay.h}" opacity="${Math.max(0.02, Math.min(1, underlay.opacity == null ? 1 : underlay.opacity))}" preserveAspectRatio="none" href="${esc(underlay.dataUrl)}" xlink:href="${esc(underlay.dataUrl)}"/>`);
  }

  // 区域分组容器（设备底层背景框：浅色填充 + 虚线边 + 左上角标题）
  for (const r of regions) {
    const color = r.color || '#6366f1';
    const inside = nodes.filter(n =>
      n.x + n.w / 2 > r.x && n.x + n.w / 2 < r.x + r.w &&
      n.y + n.h / 2 > r.y && n.y + n.h / 2 < r.y + r.h).length;
    parts.push(`<rect x="${X(r.x)}" y="${Y(r.y)}" width="${r.w}" height="${r.h}" rx="14" fill="${esc(color)}" fill-opacity="0.06"/>`);
    parts.push(`<rect x="${X(r.x) + 0.5}" y="${Y(r.y) + 0.5}" width="${r.w - 1}" height="${r.h - 1}" rx="14" fill="none" stroke="${esc(color)}" stroke-width="1.6" stroke-dasharray="10 6"/>`);
    parts.push(`<text x="${X(r.x) + 14}" y="${Y(r.y) + 30}" font-family="Microsoft YaHei, SimHei, sans-serif" font-size="13" font-weight="bold" fill="${esc(color)}" stroke="rgba(255,255,255,.55)" stroke-width="3" paint-order="stroke">${esc(r.name)}${inside ? ' · ' + inside + ' 台' : ''}</text>`);
  }

  // 连线（平行偏移；opts.ortho 时走直角折线）——坐标必须与节点一样经过 minX/minY 归一化！
  const geom = U.linkGeom(nodes, links, { ortho: !!(opts && opts.ortho) });
  for (const l of links) {
    const g = geom[l.id];
    if (!g) continue;
    if (g.pts) {
      const ptsAttr = g.pts.map(p => X(p[0]).toFixed(1) + ',' + Y(p[1]).toFixed(1)).join(' ');
      parts.push(`<polyline points="${ptsAttr}" fill="none" stroke="${esc(U.bwColor(l.bw))}" stroke-width="2"/>`);
    } else {
      parts.push(`<line x1="${X(g.x1).toFixed(1)}" y1="${Y(g.y1).toFixed(1)}" x2="${X(g.x2).toFixed(1)}" y2="${Y(g.y2).toFixed(1)}" stroke="${esc(U.bwColor(l.bw))}" stroke-width="2"/>`);
    }
  }

  // 标注（三行，先算位置再防碰撞推开）
  const byId = {};
  for (const n of nodes) byId[n.id] = n;
  const pairIdx = new Map(), pairCount = new Map();
  for (const l of links) {
    const k = l.a < l.b ? l.a + '|' + l.b : l.b + '|' + l.a;
    pairIdx.set(l.id, pairCount.get(k) || 0);
    pairCount.set(k, (pairCount.get(k) || 0) + 1);
  }
  const SIZE = 13;
  const labels = [];
  const labelData = [];
  for (const l of links) {
    const g = geom[l.id];
    if (!g) continue;
    const lines = opts.showLabels === false ? [] : U.labelLines(l).map(s => U.truncate(s, 40));
    if (!lines.length) continue;
    // 两行标注按两端设备在画布上的上下方位排序（与 render.js 同一口径）：否则 A 端接口/IP
    // 会被画到下方，而画布上 A 在上，导出件与屏幕所见相反、读者会把两端读反
    const ordered = lines.length === 2 ? U.orderLabelLines(lines, byId[l.a], byId[l.b]) : lines;
    const mx = X((g.x1 + g.x2) / 2), my = Y((g.y1 + g.y2) / 2);
    const dx = g.x2 - g.x1, dy = g.y2 - g.y1;
    const len = Math.hypot(dx, dy) || 1;
    const pairOff = (pairIdx.get(l.id) || 0) * 67;
    const cx = mx + dx / len * 10;
    const cy = my + dy / len * 10 - 34 - pairOff;
    const maxLine = ordered.reduce((a, b) => a.length > b.length ? a : b, '');
    labels.push({ x: cx, y: cy, w: U.measureText(maxLine, SIZE) + 12, h: ordered.length * SIZE * 1.2 + 4 });
    // 绘制时 index0 在下方（见下方 forEach 的 y 计算），与画布口径一致
    labelData.push({ lines: ordered, cx, cy });
  }
  U.resolveLabelCollisions(labels, {
    pad: 6,
    // SVG 坐标系 Y 向下：节点矩形左上角为 (X(n.x), Y(n.y))。
    // （旧写法用底边 Y(n.y + n.h)，障碍物整体下移一个节点高度，导致覆盖在节点上的标注不被推开）
    obstacles: nodes.map(n => ({ x: X(n.x), y: Y(n.y), w: n.w, h: n.h })),
    // 页面边界钳制：密集拓扑的标注不被推出 PDF 页面可见区
    bounds: { x: 0, y: 0, w: W, h: H }
  });
  for (let i = 0; i < labels.length; i++) {
    const lb = labels[i], ld = labelData[i];
    const cx = lb.x, cy = lb.y;
    ld.lines.forEach((ln, k) => {
      const y = cy + (ld.lines.length / 2 - k - 0.5) * SIZE * 1.2;
      parts.push(`<text x="${cx.toFixed(1)}" y="${y.toFixed(1)}" font-family="Microsoft YaHei, SimHei, sans-serif" font-size="${SIZE}" fill="#334155" text-anchor="middle">${esc(ln)}</text>`);
    });
  }

  // 文本框（自定义字体样式）
  for (const t of (graph.texts || [])) {
    const x = X(t.x), y = Y(t.y), w = t.w || 160, h = t.h || 40;
    if (t.bg) parts.push(`<rect x="${x}" y="${y}" width="${w}" height="${h}" rx="8" fill="${esc(t.bg)}"/>`);
    const anchor = t.align === 'center' ? 'middle' : (t.align === 'right' ? 'end' : 'start');
    const tx = t.align === 'center' ? x + w / 2 : (t.align === 'right' ? x + w : x + 8);
    const size = t.size || 16;
    String(t.text || '').split('\n').forEach((ln, i) => {
      parts.push(`<text x="${tx}" y="${y + size + 6 + i * size * 1.25}" font-family="${esc(t.font || 'Microsoft YaHei')}" font-size="${size}" fill="${esc(t.color || '#1e293b')}" font-weight="${t.bold ? '700' : '400'}" font-style="${t.italic ? 'italic' : 'normal'}" text-anchor="${anchor}">${esc(ln)}</text>`);
    });
  }

  // 节点
  for (const n of nodes) {
    const t = U.getType(n.type);
    const x = X(n.x), y = Y(n.y), w = n.w, h = n.h;
    parts.push(`<rect x="${x}" y="${y}" width="${w}" height="${h}" rx="12" fill="${esc(t.c1)}" stroke="${esc(t.stroke)}" stroke-width="1.5"/>`);
    const cx = x + w / 2, cy = y + h / 2;
    // 手动缩放的节点：字号随 U.nodeContentScale 同步放大（与画布同一口径，导出观感一致）
    const ck = U.nodeContentScale(n);
    const fsNm = (13.5 * ck).toFixed(2), fsSub = (10 * ck).toFixed(2);
    // 管理地址判定与画布/VSDX 同口径走 nodeMgmts：mgmt 单字段为空而 mgmts 有值是合法数据
    const hasMgmt = U.nodeMgmts(n).length > 0;
    // 超长设备名截断：SVG text 无裁剪直接溢出绘制，200 字符名会压盖相邻设备（画布上有 _fitName，导出同口径收敛）
    parts.push(`<text x="${cx}" y="${hasMgmt ? cy - 11 * ck : cy - 4 * ck}" font-family="Microsoft YaHei, SimHei, sans-serif" font-size="${fsNm}" font-weight="bold" fill="#ffffff" text-anchor="middle">${esc(U.truncate(n.name, 40))}</text>`);
    parts.push(`<text x="${cx}" y="${hasMgmt ? cy + 5 * ck : cy + 15 * ck}" font-family="Microsoft YaHei, SimHei, sans-serif" font-size="${fsSub}" fill="rgba(255,255,255,0.8)" text-anchor="middle">${esc(t.label)}</text>`);
    if (hasMgmt) {
      parts.push(`<text x="${cx}" y="${cy + 19 * ck}" font-family="Microsoft YaHei, SimHei, sans-serif" font-size="${fsSub}" fill="rgba(255,255,255,0.7)" text-anchor="middle">管理: ${esc(U.truncate(U.nodeMgmts(n).join(', '), 60))}</text>`);
    }
  }

  // 带宽图例（颜色标识带宽大小）
  const bwSet = new Map();
  for (const l of links) { const n = U.normalizeBw(l.bw); if (n && !bwSet.has(n)) bwSet.set(n, U.bwColor(n)); }
  if (bwSet.size) {
    const entries = [...bwSet.entries()].sort((a, b) => b[0] - a[0]);
    let lx = 14;
    let ly = H - 22; // 图例基线（超宽折行时整块上移一行，与 VSDX 图例同口径）
    parts.push(`<text x="${lx}" y="${ly}" font-family="Microsoft YaHei, SimHei, sans-serif" font-size="10" fill="#64748b">带宽：</text>`);
    lx += 34;
    for (const [n, color] of entries) {
      const lab = U.formatBw(n);
      const itemW = 22 + U.measureText(lab, 10) + 14;
      if (lx + itemW > W - 14) { // 折行：normalizeBw 通用分支可产出任意档位（155M/622M/2.5G…），单行横排放不下
        ly -= 16;
        lx = 14 + itemW;
        parts.push(`<line x1="${14 + 0}" y1="${ly + 4}" x2="${14 + 16}" y2="${ly + 4}" stroke="${color}" stroke-width="3"/>`);
        parts.push(`<text x="${14 + 22}" y="${ly + 8}" font-family="Microsoft YaHei, SimHei, sans-serif" font-size="10" fill="#334155">${esc(lab)}</text>`);
        continue;
      }
      parts.push(`<line x1="${lx}" y1="${ly + 4}" x2="${lx + 16}" y2="${ly + 4}" stroke="${color}" stroke-width="3"/>`);
      parts.push(`<text x="${lx + 22}" y="${ly + 8}" font-family="Microsoft YaHei, SimHei, sans-serif" font-size="10" fill="#334155">${esc(lab)}</text>`);
      lx += itemW;
    }
  }

  parts.push('</svg>');
  return parts.join('\n');
}

/* ---------- JPEG → 单页 PDF（字节级组装） ---------- */
function buildImagePDF(jpegBytes, widthPx, heightPx, opts) {
  opts = opts || {};
  const W = Math.round(widthPx), H = Math.round(heightPx);
  const enc = new TextEncoder();

  const imgObj = `<</Type/XObject/Subtype/Image/Width ${W}/Height ${H}/ColorSpace/DeviceRGB/BitsPerComponent 8/Filter/DCTDecode/Length ${jpegBytes.length}>>\nstream\n`;
  const contentStream = `q ${W} 0 0 ${H} 0 0 cm /Im0 Do Q\n`;
  const contentObj = `<</Length ${enc.encode(contentStream).length}>>\nstream\n${contentStream}endstream`;

  // 对象顺序：1 Catalog, 2 Pages, 3 Page, 4 XObject(JPEG), 5 Contents
  const objTexts = [
    `<</Type/Catalog/Pages 2 0 R>>`,
    `<</Type/Pages/Kids[3 0 R]/Count 1>>`,
    `<</Type/Page/Parent 2 0 R/MediaBox[0 0 ${W} ${H}]/Resources<</XObject<</Im0 4 0 R>>>>/Contents 5 0 R>>`,
    imgObj,
    contentObj
  ];

  const chunks = [];
  const offsets = [];
  let pos = 0;
  const pushStr = (s) => { const b = enc.encode(s); chunks.push(b); pos += b.length; };

  pushStr('%PDF-1.4\n');
  for (let i = 0; i < 5; i++) {
    offsets.push(pos);
    pushStr(`${i + 1} 0 obj\n${objTexts[i]}`);
    if (i === 3) {
      chunks.push(jpegBytes); pos += jpegBytes.length;   // JPEG 二进制
      pushStr('\nendstream\nendobj\n');
    } else {
      pushStr('\nendobj\n');
    }
  }
  const xrefPos = pos;
  pushStr(`xref\n0 6\n0000000000 65535 f \n`);
  for (const o of offsets) pushStr(String(o).padStart(10, '0') + ' 00000 n \n');
  pushStr(`trailer\n<</Size 6/Root 1 0 R>>\nstartxref\n${xrefPos}\n%%EOF`);

  const total = chunks.reduce((s, c) => s + c.length, 0);
  const out = new Uint8Array(total);
  let p = 0;
  for (const c of chunks) { out.set(c, p); p += c.length; }
  return out;
}

/* ---------- 多页 PDF（超大画布分页导出） ----------
 * 单页 canvas 有浏览器尺寸上限（导出入口按 12000 留余量拦），此前超大拓扑直接导不出 PDF。
 * 分页由导出入口切块渲染，本函数把 N 张 JPEG 组装成 N 页 PDF（每页独立 MediaBox，共享 Pages 树）。 */
function buildMultiPagePDF(pages) {
  const enc = new TextEncoder();
  const list = (Array.isArray(pages) ? pages : []).filter(p => p && p.jpegBytes && p.widthPx > 0 && p.heightPx > 0);
  const n = list.length;
  if (!n) return new Uint8Array(0);
  const kids = list.map((_, i) => (3 + 3 * i) + ' 0 R').join(' ');
  const objTexts = [
    '<</Type/Catalog/Pages 2 0 R>>',
    `<</Type/Pages/Kids[${kids}]/Count ${n}>>`
  ];
  for (let i = 0; i < n; i++) {
    const p = list[i];
    const W = Math.round(p.widthPx), H = Math.round(p.heightPx);
    const cs = `q ${W} 0 0 ${H} 0 0 cm /Im${i} Do Q\n`;
    objTexts.push(`<</Type/Page/Parent 2 0 R/MediaBox[0 0 ${W} ${H}]/Resources<</XObject<</Im${i} ${4 + 3 * i} 0 R>>>>/Contents ${5 + 3 * i} 0 R>>`);
    objTexts.push(`<</Type/XObject/Subtype/Image/Width ${W}/Height ${H}/ColorSpace/DeviceRGB/BitsPerComponent 8/Filter/DCTDecode/Length ${p.jpegBytes.length}>>\nstream\n`);
    objTexts.push(`<</Length ${enc.encode(cs).length}>>\nstream\n${cs}endstream`);
  }
  const total = 2 + 3 * n;
  const chunks = [], offsets = [];
  let pos = 0;
  const pushStr = (s) => { const b = enc.encode(s); chunks.push(b); pos += b.length; };
  pushStr('%PDF-1.4\n');
  for (let oi = 0; oi < total; oi++) {
    offsets.push(pos);
    pushStr((oi + 1) + ' 0 obj\n' + objTexts[oi]);
    if (oi >= 3 && (oi - 3) % 3 === 0) {           // Image 对象：JPEG 二进制内嵌
      const img = list[(oi - 3) / 3].jpegBytes;
      chunks.push(img); pos += img.length;
      pushStr('\nendstream\nendobj\n');
    } else {
      pushStr('\nendobj\n');
    }
  }
  const xrefPos = pos;
  pushStr(`xref\n0 ${total + 1}\n0000000000 65535 f \n`);
  for (const o of offsets) pushStr(String(o).padStart(10, '0') + ' 00000 n \n');
  pushStr(`trailer\n<</Size ${total + 1}/Root 1 0 R>>\nstartxref\n${xrefPos}\n%%EOF`);
  const sum = chunks.reduce((s, c) => s + c.length, 0);
  const out = new Uint8Array(sum);
  let q = 0;
  for (const c of chunks) { out.set(c, q); q += c.length; }
  return out;
}

global.TopoPdf = { buildSvgImage, buildImagePDF, buildMultiPagePDF };
})(typeof globalThis !== 'undefined' ? globalThis : this);
