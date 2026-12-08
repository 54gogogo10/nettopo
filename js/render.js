// @ts-check
/* ============================================================
 * NetTopo render.js —— SVG 渲染与交互（缩放/平移/拖拽/选中/命中）
 * ============================================================ */
(function (global) {
'use strict';
const U = global.TopoUtil;

const NS = 'http://www.w3.org/2000/svg';
const el = (tag, attrs, parent) => {
  const e = document.createElementNS(NS, tag);
  if (attrs) for (const k in attrs) e.setAttribute(k, attrs[k]);
  if (parent) parent.appendChild(e);
  return e;
};

class Renderer {
  constructor(svg, cb) {
    this.svg = svg;
    this.cb = cb || {};
    this.pan = { x: 0, y: 0 };
    this.zoom = 1;
    this.nodes = [];
    this.links = [];
    this.texts = [];            // 画布文本框（自定义字体样式）
    this.regions = [];          // 区域分组容器（几何包含：设备中心点落在框内即属于该区域）
    this.nodeEls = new Map();
    this.linkEls = new Map();
    this._linkParts = new Map();  // linkId -> {ln, hit, lab, texts}：构建时缓存的子元素引用（update 每帧要用，省去每链路 4 次 querySelector）
    this.textEls = new Map();
    this.regionEls = new Map();
    this._regionSig = '';         // 区域层重建签名（update 高频路径防抖，见 _buildRegions）
    this._groupSig = '';          // 聚合组层重建签名（同上）
    this.sel = { kind: null, id: null };
    this.selIds = new Set(); // 多选（仅节点）
    this.selLinkIds = new Set(); // 多选（连线）
    this.allowDrag = true;   // 由 app 根据模式控制
    this._drag = null;
    this._panning = false;
    this.showLabels = true;      // 链路标注显示开关
    this.showSubnets = false;    // 子网分组显示开关
    /** @type {any} 规划态视图（all | plan | actual，由 app 注入） */
    this.planView = undefined;
    /** @type {any} 直角布线开关（由 app 注入） */
    this.orthoLinks = undefined;
    /** @type {any} 每次 update 完成后的回调（由 app 注入） */
    this.onAfterUpdate = undefined;
    this.subnetNames = {};       // 子网 -> 自定义名称
    this.downLinks = new Set();  // 故障链路 id 集合（模拟断链）
    this.linkStates = new Map(); // 链路连通性监测状态：linkId -> 'up'|'down'|'unknown'

    this._buildDefs();
    this.world = el('g', { id: 'world' }, this.svg);
    // 网格
    const grid = el('g', { id: 'gridLayer' }, this.world);
    el('rect', { x: -100000, y: -100000, width: 200000, height: 200000, fill: 'url(#gridP)' }, grid);

    // 底图（机房平面图/楼层图）：垫在网格之上、区域与连线之下，作为设备摆放的参照
    this.underlayLayer = el('g', { id: 'underlayLayer' }, this.world);
    this.underlayLayer.style.pointerEvents = 'none';   // 默认不吃事件：底图不挡画布操作
    this.regionLayer = el('g', { id: 'regionLayer' }, this.world);
    this.groupLayer = el('g', { id: 'groupLayer' }, this.world);
    this.linkLayer = el('g', { id: 'linkLayer' }, this.world);
    this.nodeLayer = el('g', { id: 'nodeLayer' }, this.world);
    this.textLayer = el('g', { id: 'textLayer' }, this.world);
    // 交互手柄层（最顶）：节点手动缩放手柄。独立于 nodeLayer——setData 会清空 nodeLayer
    this.uiLayer = el('g', { id: 'uiLayer' }, this.world);
    this._rsHandle = el('rect', { class: 'node-resize-handle', display: 'none' }, this.uiLayer);
    this._rsNodeId = null;
    this.hideTerminals = false; // 隐藏终端设备（内置 pc 类型叶子）：纯显示层过滤，数据/导出不受影响

    this._bind();
    this.applyView();
  }



  /* ---------- 视口 ---------- */
  applyView() {
    // 平移范围钳制，避免把画布拖丢后找不到图
    this.pan.x = Math.max(-200000, Math.min(200000, this.pan.x));
    this.pan.y = Math.max(-200000, Math.min(200000, this.pan.y));
    const { x, y } = this.pan;
    this.world.setAttribute('transform', `translate(${x} ${y}) scale(${this.zoom})`);
    if (this.cb.onView) this.cb.onView(this.zoom);
  }

  toWorld(clientX, clientY) {
    const r = this.svg.getBoundingClientRect();
    return {
      x: (clientX - r.left - this.pan.x) / this.zoom,
      y: (clientY - r.top - this.pan.y) / this.zoom
    };
  }

  setView(pan, zoom) {
    this.pan = pan;
    this.zoom = U.clamp(zoom, 0.12, 4); // 与 zoomBy 同一缩放范围（工程文件/本地存储可能含异常 zoom）
    this.applyView();
    this.update();
  }

  zoomBy(factor, cx, cy, soon) {
    const r = this.svg.getBoundingClientRect();
    // px/py 是 svg 本地坐标（pan 相对 svg 左上角）：显式传入时减 r.left 归一，缺省取画布中心
    const px = cx != null ? cx - r.left : r.width / 2;
    const py = cy != null ? cy - r.top : r.height / 2;
    const nz = U.clamp(this.zoom * factor, 0.12, 4);
    const k = nz / this.zoom;
    this.pan.x = px - (px - this.pan.x) * k;
    this.pan.y = py - (py - this.pan.y) * k;
    this.zoom = nz;
    this.applyView();
    // 滚轮为指针级高频事件：视图变换即时生效，重绘合并到下一帧的几何档；
    // 停滚 240ms 后跑一次全量档（区域层描边/标题随缩放重建等收尾；标注已与缩放解耦无需重排）
    if (soon) {
      this.updateSoon('geom');
      clearTimeout(this._zoomSettle);
      this._zoomSettle = setTimeout(() => { this._zoomSettle = null; this.updateSoon(); }, 240);
    } else this.update();
  }

  fit() {
    const b = this.bbox();
    const r = this.svg.getBoundingClientRect();
    if (!b) { this.setView({ x: 0, y: 0 }, 1); return; }
    const m = 90;
    const w = Math.max(b.w + m * 2, 200);
    const h = Math.max(b.h + m * 2, 200);
    const z = U.clamp(Math.min(r.width / w, r.height / h), 0.12, 1.4);
    this.setView({
      x: r.width / 2 - (b.x + b.w / 2) * z,
      y: r.height / 2 - (b.y + b.h / 2) * z
    }, z);
  }

  bbox() {
    // 区域容器与文本框纳入外框（适应视图 / 导出取景都包含区域；文本框与导出链同口径）
    let x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity;
    for (const n of this.nodes) {
      if (this.isNodeHidden(n)) continue; // 隐藏终端不参与取景：适应视图不应为不可见节点缩出去
      x0 = Math.min(x0, n.x); y0 = Math.min(y0, n.y);
      x1 = Math.max(x1, n.x + n.w); y1 = Math.max(y1, n.y + n.h);
    }
    for (const r of this.regions || []) {
      x0 = Math.min(x0, r.x); y0 = Math.min(y0, r.y);
      x1 = Math.max(x1, r.x + r.w); y1 = Math.max(y1, r.y + r.h);
    }
    for (const t of this.texts || []) {
      const tw = t.w || 160, th = t.h || 40;
      x0 = Math.min(x0, t.x); y0 = Math.min(y0, t.y);
      x1 = Math.max(x1, t.x + tw); y1 = Math.max(y1, t.y + th);
    }
    if (!this.nodes.length && !this.regions.length && !this.texts.length) return null;
    if (x0 === Infinity) return null;
    return { x: x0, y: y0, w: x1 - x0, h: y1 - y0 };
  }

  /* ---------- 数据 ---------- */
  /* ---------- defs（内置 + 自定义类型渐变） ---------- */
  _buildDefs() {
    const defs = U.$('#defs', this.svg);
    if (!defs) return;
    defs.innerHTML = '';
    const types = U.TYPE_ORDER.map(k => [k, U.getType(k)])
      .concat(U.customTypes.map(t => [t.key, U.getType(t.key)]));
    for (const [k, c] of types) {
      const g = el('linearGradient', { id: 'g-' + k, x1: 0, y1: 0, x2: 1, y2: 1 }, defs);
      el('stop', { offset: 0, 'stop-color': c.c1 }, g);
      el('stop', { offset: 1, 'stop-color': c.c2 }, g);
    }
    // 顶部受光渐变（玻璃质感）：叠在类型渐变之上的一层白色高光，不改变设备类型色语义
    const sh = el('linearGradient', { id: 'g-sheen', x1: 0, y1: 0, x2: 0, y2: 1 }, defs);
    el('stop', { offset: 0, 'stop-color': '#ffffff', 'stop-opacity': 0.22 }, sh);
    el('stop', { offset: 0.45, 'stop-color': '#ffffff', 'stop-opacity': 0.06 }, sh);
    el('stop', { offset: 1, 'stop-color': '#ffffff', 'stop-opacity': 0 }, sh);
    const p = el('pattern', { id: 'gridP', width: 26, height: 26, patternUnits: 'userSpaceOnUse' }, defs);
    el('circle', { cx: 1.4, cy: 1.4, r: 1.25, class: 'grid-dot' }, p);
  }

  setData(nodes, links, texts, regions) {
    this.nodes = nodes;
    this.links = links;
    this.texts = texts || [];
    if (regions !== undefined) this.regions = regions || [];
    this.nodeEls.clear();
    this.linkEls.clear();
    this._linkParts.clear();
    this.textEls.clear();
    this.regionEls.clear();
    this._regionSig = ''; // regionLayer 已清空：强制下次 update 重建，不吃签名缓存
    this.nodeLayer.innerHTML = '';
    this.linkLayer.innerHTML = '';
    this.textLayer.innerHTML = '';
    this.regionLayer.innerHTML = '';
    this.sel = { kind: null, id: null };
    this.selIds = new Set();
    this.selLinkIds = new Set();
    // 高亮类随旧元素消失：同步清空记录，否则菜单仍显示「已高亮」且拖动节点时单个高亮会"复活"
    this.pathHl = null;
    this.impactHl = null;
    this._buildDefs(); // 同步自定义类型的渐变
    // 平行链路分组（标注垂直错开）
    this._pairIdx = new Map();
    const pc = new Map();
    for (const l of links) {
      const k = l.a < l.b ? l.a + '|' + l.b : l.b + '|' + l.a;
      this._pairIdx.set(l.id, pc.get(k) || 0);
      pc.set(k, (pc.get(k) || 0) + 1);
    }
    for (const n of nodes) this._buildNode(n);
    for (const l of links) this._buildLink(l);
    for (const t of this.texts) this._buildText(t);
    this._labelDirty = true; // 数据整体替换：标注缓存（防碰撞解）全部失效，下次 update 必须重排
    this.update();
  }

  /* ---------- 文本框构建 ---------- */
  _buildText(t) {
    const g = el('g', { class: 'ann', 'data-id': t.id }, this.textLayer);
    if (t.bg) el('rect', { class: 'ann-bg', x: 0, y: 0, width: t.w || 160, height: t.h || 40, rx: 8, fill: t.bg }, g);
    const lines = String(t.text || '').split('\n');
    const anchor = t.align === 'center' ? 'middle' : (t.align === 'right' ? 'end' : 'start');
    const tx = t.align === 'center' ? (t.w || 160) / 2 : (t.align === 'right' ? (t.w || 160) : 8);
    const txt = el('text', {
      class: 'ann-text', x: tx, y: (t.size || 16) + 6,
      'font-family': t.font || 'Microsoft YaHei', 'font-size': t.size || 16,
      fill: t.color || '#1e293b',
      'font-weight': t.bold ? '700' : '400',
      'font-style': t.italic ? 'italic' : 'normal',
      'text-anchor': anchor
    }, g);
    lines.forEach((ln, i) => {
      const ts = el('tspan', { x: tx, dy: i ? (t.size || 16) * 1.25 : 0 }, txt);
      ts.textContent = ln;
    });
    this.textEls.set(t.id, g);
  }

  /* ---------- 显示开关 ---------- */
  setShowLabels(v) {
    this.showLabels = !!v;
    this.update();
  }
  /** 隐藏/显示终端设备（pc 类型）：连带隐藏其连线（端点隐藏的连线悬空无意义）。
   *  显示层过滤（term-hide class → display:none）：不可点选/不进框选/适应视图不含其范围 */
  setHideTerminals(v) {
    this.hideTerminals = !!v;
    this.update();
  }
  isNodeHidden(n) {
    return this.hideTerminals && !!n && n.type === 'pc';
  }
  setSubnetView(show, names) {
    this.showSubnets = !!show;
    if (names) this.subnetNames = names;
    this.update();
  }
  setDownLinks(set) {
    this.downLinks = set || new Set();
    this.update();
  }
  /** 链路连通性监测状态：{linkId: 'up'|'down'|'unknown'}（同一连线被多个任务覆盖时取最坏状态，
   *  由调用方聚合；渲染层只负责上色）。状态未变时不触发重绘（探测结果按间隔高频到达） */
  setLinkStates(map) {
    const next = map || new Map();
    let changed = next.size !== this.linkStates.size;
    if (!changed) { for (const [k, v] of next) { if (this.linkStates.get(k) !== v) { changed = true; break; } } }
    this.linkStates = next;
    if (changed) this.update();
  }

  /* ---------- 子网分组 ---------- */
  _buildGroups() {
    // 归组缓存：分组归属只由 IP 数据（链路两端 IP + 节点管理地址）决定，与坐标无关——
    // 拖拽/缩放不再每帧重算 O(节点+链路) 的 subnetGroups 归组，只剩 O(组成员) 的几何段随帧计算
    let groups = [];
    if (this.showSubnets) {
      let partSig = '';
      for (const l of this.links) partSig += (l.aIp || '') + ',' + (l.bIp || '') + ';';
      for (const n of this.nodes) partSig += n.id + '=' + U.nodeMgmts(n).join(';') + '|';
      if (partSig !== this._partSig) {
        this._partSig = partSig;
        this._parts = U.subnetPartition(this.nodes, this.links);
      }
      groups = U.subnetGroupsFrom(this._parts || [], this.nodes, this.subnetNames);
    }
    // update() 是拖拽/缩放等指针级高频路径：分组几何/名称/缩放未变时跳过整层 DOM 重建
    // （归组已由上方签名缓存；这里省的是 O(分组×元素) 的销毁重建）
    let sig = (this.showSubnets ? 1 : 0) + '/' + this.zoom.toFixed(4) + '/' + groups.length;
    for (const g of groups) {
      sig += `|${g.key},${(Number(g.x) || 0).toFixed(2)},${(Number(g.y) || 0).toFixed(2)},${(Number(g.w) || 0).toFixed(2)},${(Number(g.h) || 0).toFixed(2)},${g.name},${g.color},${g.nodeIds.length}`;
    }
    if (sig === this._groupSig) return;
    this._groupSig = sig;
    this.groupLayer.innerHTML = '';
    if (!this.showSubnets) return;
    for (const g of groups) {
      const grp = el('g', { class: 'subnet', transform: `translate(${g.x} ${g.y})`, 'data-key': g.key }, this.groupLayer);
      el('rect', { class: 'subnet-box', x: 0, y: 0, width: g.w, height: g.h, rx: 16, fill: g.color }, grp).style.opacity = '0.08';
      // 边框与标题按屏幕等效尺寸绘制（除以 zoom），缩放时保持可读
      const z = 1 / this.zoom;
      el('rect', { class: 'subnet-box', x: 0.5, y: 0.5, width: g.w - 1, height: g.h - 1, rx: 16, fill: 'none', stroke: g.color, 'stroke-width': 1.6 / this.zoom, 'stroke-dasharray': `${9 / this.zoom} ${5 / this.zoom}` }, grp);
      const ttG = el('g', { transform: `translate(16 26) scale(${z})` }, grp);
      const tt = el('text', { class: 'subnet-title', x: 0, y: 0, 'data-key': g.key }, ttG);
      tt.textContent = g.name;
      tt.style.fill = g.color;
      el('title', {}, grp).textContent = g.cidr + ' · ' + g.nodeIds.length + ' 台设备';
      tt.addEventListener('dblclick', (e) => {
        e.preventDefault();
        e.stopPropagation();
        if (this.cb.onGroupRename) this.cb.onGroupRename(g.key, g.name);
      });
    }
  }

  /* ---------- 区域分组容器 ---------- */
  /* 区域为用户手画的几何容器（区别于按网段自动归组的 subnetGroups）：
   * 仅渲染框与标题；设备是否属于区域由「中心点是否在框内」实时决定，不存成员表。 */
  _buildRegions() {
    // 同 _buildGroups：区域几何/名称/缩放/框内设备数未变时跳过整层 DOM 重建（节点拖拽不重建，跨框才重建）
    const counts = [];
    let sig = this.zoom.toFixed(4) + '/' + (this.regions ? this.regions.length : -1);
    for (const r of this.regions || []) {
      let inside = 0;
      for (const n of this.nodes) {
        if (n.x + n.w / 2 > r.x && n.x + n.w / 2 < r.x + r.w &&
          n.y + n.h / 2 > r.y && n.y + n.h / 2 < r.y + r.h) inside++;
      }
      counts.push(inside);
      sig += `|${r.id},${(Number(r.x) || 0).toFixed(2)},${(Number(r.y) || 0).toFixed(2)},${(Number(r.w) || 0).toFixed(2)},${(Number(r.h) || 0).toFixed(2)},${r.name},${r.color || ''},${inside}`;
    }
    if (sig === this._regionSig) return;
    this._regionSig = sig;
    this.regionLayer.innerHTML = '';
    this.regionEls.clear();
    let ri = 0;
    for (const r of this.regions || []) {
      const inside = counts[ri++];
      const g = el('g', { class: 'region', 'data-id': r.id, transform: `translate(${r.x} ${r.y})` }, this.regionLayer);
      el('rect', { class: 'region-fill', x: 0, y: 0, width: r.w, height: r.h, rx: 14, fill: r.color || '#6366f1' }, g).style.opacity = '0.06';
      el('rect', {
        class: 'region-frame', x: 0.5, y: 0.5, width: r.w - 1, height: r.h - 1, rx: 14,
        fill: 'none', stroke: r.color || '#6366f1', 'stroke-width': 1.6 / this.zoom,
        'stroke-dasharray': `${10 / this.zoom} ${6 / this.zoom}`
      }, g);
      // 标题按屏幕等效尺寸绘制（除以 zoom），缩放时保持可读
      const ttG = el('g', { transform: `translate(14 ${24 / this.zoom + 8}) scale(${1 / this.zoom})` }, g);
      const tt = el('text', { class: 'region-title', x: 0, y: 0 }, ttG);
      tt.textContent = r.name + (inside ? ` · ${inside} 台` : '');
      tt.style.fill = r.color || '#6366f1';
      el('title', {}, g).textContent = r.name + '（区域分组：双击编辑，右键更多操作，拖动整体移动）';
      this.regionEls.set(r.id, g);
    }
  }

  /* ---------- 节点构建 ---------- */
  _buildNode(n) {
    const t = U.getType(n.type);
    const g = el('g', { class: 'node', 'data-id': n.id, transform: `translate(${n.x} ${n.y})` }, this.nodeLayer);
    const body = el('g', { class: 'body' }, g);
    el('rect', { class: 'shape', x: 0, y: 0, width: n.w, height: n.h, rx: 12, fill: `url(#g-${t.key})` }, body);
    // 玻璃高光层：紧贴 shape 之上、图标与文字之下，赋予节点「受光面」立体感
    el('rect', { class: 'sheen', x: 0, y: 0, width: n.w, height: n.h, rx: 12, fill: 'url(#g-sheen)' }, body);
    // 图标区：设备级自定义图标（n.icon：内置 key 或图片 dataURL）> 类型上传图片 > 内置图标
    // 图标区恒为正方形圆角方框；上传图片直接缩放拉伸填满整个方框（不裁切、不按比例留白）
    const iconKey = (n.icon && U.NODE_ICON_KEYS && U.NODE_ICON_KEYS.includes(n.icon)) ? n.icon : null;
    const iconImg = n.icon && !iconKey ? n.icon : (t.img || '');
    const nh = Number(n.h) > 0 ? Number(n.h) : U.NODE_H; // 兜底：旧工程可能缺 h
    // 手动缩放的节点：框内内容（图标/字号/行距/留白）按 U.nodeContentScale 同步缩放；
    // k=1（未手动缩放）时所有取值与原自适应布局逐项相等，默认外观零变化
    const k = U.nodeContentScale(n);
    const isz = k === 1 ? Math.max(24, Math.min(44, nh - 12)) : Math.max(16, Math.max(24, Math.min(44, U.nodeHeightFor(n) - 12)) * k); // 方框边长（正方形）
    const dispW = isz, dispH = isz;
    const ix = 6 * k, iy = Math.max(0, (nh - dispH) / 2);
    el('rect', { class: 'icon-chip', x: ix, y: iy, width: dispW, height: dispH, rx: 8 * k, fill: 'rgba(255,255,255,.14)' }, body);
    const tx = ix + dispW + 8 * k; // 文字起点
    if (iconImg) {
      const cid = 'clip-' + n.id;
      const cp = el('clipPath', { id: cid }, body);
      // 裁剪区原点必须与图片一致（ix, iy），否则图片右下角被裁掉、内容偏左上
      el('rect', { x: ix, y: iy, width: dispW, height: dispH, rx: 8 * k }, cp);
      const img = el('image', {
        href: iconImg, x: ix, y: iy, width: dispW, height: dispH,
        preserveAspectRatio: 'none', // 直接拉伸缩放填满方框
        'clip-path': `url(#${cid})`
      }, body);
      img.setAttributeNS('http://www.w3.org/1999/xlink', 'xlink:href', iconImg);
      el('rect', { x: ix, y: iy, width: dispW, height: dispH, rx: 8 * k, fill: 'none', stroke: 'rgba(255,255,255,.35)', 'stroke-width': 1 }, body);
    } else {
      const isv = 26 * k; // 内置图标矢量尺寸随内容缩放
      const ic = el('g', { transform: `translate(${ix + (dispH - isv) / 2} ${iy + (dispH - isv) / 2})` }, body);
      ic.setAttribute('color', '#ffffff');
      const sv = el('svg', { viewBox: '0 0 24 24', width: isv, height: isv }, ic);
      // 查表限自有属性：ICONS 是普通对象，继承来的 'toString' 等键 truthy，误撞会把函数串写进 innerHTML
      sv.innerHTML = Object.prototype.hasOwnProperty.call(U.ICONS, iconKey || t.key) ? U.ICONS[iconKey || t.key] : U.ICONS.other;
    }
    // 名称 / 类型 / 管理地址（有管理地址时节点加高，多个地址分行显示）。
    // 字号随 k 缩放须以 inline style 落（class 里的 font-size 优先级高于 SVG 属性）
    const fsNm = 13.5 * k, fsTp = 10.5 * k, fsMg = 10 * k;
    const stNm = k === 1 ? null : 'font-size:' + fsNm + 'px';
    const stTp = k === 1 ? null : 'font-size:' + fsTp + 'px';
    const stMg = k === 1 ? null : 'font-size:' + fsMg + 'px';
    const mgmts = U.nodeMgmts(n);
    const hasMgmt = mgmts.length > 0;
    if (hasMgmt) {
      const lines = Math.min(mgmts.length, 3);
      const shown = mgmts.slice(0, lines);
      if (mgmts.length > lines) shown[lines - 1] = '+' + (mgmts.length - lines + 1) + ' 个';
      const y0 = n.h / 2 - 12 * k - (lines - 1) * 8 * k;
      const nm = el('text', { class: 'nm', x: tx, y: y0, 'text-anchor': 'start' }, body);
      nm.textContent = this._fitName(n.name, n.w, tx, fsNm);
      const tp = el('text', { class: 'tp', x: tx, y: y0 + 16 * k, 'text-anchor': 'start' }, body);
      tp.textContent = t.label;
      if (stNm) nm.setAttribute('style', stNm);
      if (stTp) tp.setAttribute('style', stTp);
      shown.forEach((ip, i) => {
        const mg = el('text', { class: 'mgmt', x: tx, y: y0 + 32 * k + i * 14 * k, 'text-anchor': 'start' }, body);
        mg.textContent = '管理: ' + ip;
        if (stMg) mg.setAttribute('style', stMg);
      });
    } else {
      const nm = el('text', { class: 'nm', x: tx, y: n.h / 2 - 3 * k, 'text-anchor': 'start' }, body);
      nm.textContent = this._fitName(n.name, n.w, tx, fsNm);
      const tp = el('text', { class: 'tp', x: tx, y: n.h / 2 + 15 * k, 'text-anchor': 'start' }, body);
      tp.textContent = t.label;
      if (stNm) nm.setAttribute('style', stNm);
      if (stTp) tp.setAttribute('style', stTp);
    }
    // 标题提示
    el('title', {}, g).textContent = `${n.name}（${t.label}）`;
    this.nodeEls.set(n.id, g);
  }

  _fitName(name, nodeW, tx, size) {
    const start = Number(tx) > 0 ? Number(tx) : 60;
    const fs = Number(size) > 0 ? Number(size) : 13.5; // 字号随节点内容缩放（U.nodeContentScale）
    const avail = (nodeW || 160) - start - 18 * (fs / 13.5); // 尾部留白同比例缩放
    const text = String(name);
    if (U.measureText(text, fs) <= avail) return text;
    // 从头消费「为腾出空间需删除的字符」，返回其余部分 + 省略号——此前误把被删除的头段
    // 当显示内容（长名溢出节点框数倍，略超宽却只剩一两个字符）
    let cut = 0;
    let w = U.measureText(text, fs);
    for (const ch of text) {
      if (w <= avail - 8 * (fs / 13.5)) break;
      w -= /[\u4e00-\u9fff\uff00-\uffef]/.test(ch) ? fs : fs * 0.56;
      cut += ch.length;
    }
    return text.slice(cut) + '…';
  }

  /* ---------- 连线构建 ---------- */
  _buildLink(l) {
    const g = el('g', { class: 'link', 'data-id': l.id }, this.linkLayer);
    // fill none 显式落在属性上：直角折线（多点路径）不设 fill 会被 SVG 默认黑色填充封闭成楔形
    const ln = el('path', { class: 'ln', d: 'M0 0', fill: 'none' }, g);
    const hit = el('path', { class: 'hit', d: 'M0 0', fill: 'none' }, g);
    // 标注组：三行（A端接口IP / B端接口IP / 带宽），防碰撞后定位；
    // 底垫胶囊（lb-bg）在文字之下，解决裸文字与连线/其他标注穿插遮挡的可读性问题
    const lab = el('g', { class: 'lab' }, g);
    const labBg = el('rect', { class: 'lb-bg', x: 0, y: 0, width: 0, height: 0, rx: 6 }, lab);
    const texts = [];
    for (let i = 0; i < 3; i++) {
      texts.push(el('text', { class: 'lb', y: 0 }, lab));
    }
    el('title', {}, g).textContent = '链路';
    this.linkEls.set(l.id, g);
    this._linkParts.set(l.id, { ln, hit, lab, labBg, texts });
  }

  /* ---------- 全量位置更新 ---------- */
  /* ---------- 底图（机房平面图底图） ---------- */
  /** 设置底图：{dataUrl, name, x, y, w, h, opacity, locked, visible, adjust}
   *  「调整」模式下未锁定时可直接拖动移动、右下角手柄缩放（改动经 onUnderlayChange 回传渲染层落库） */
  setUnderlay(u, onChange) {
    this.underlay = u || null;
    if (typeof onChange === 'function') this.onUnderlayChange = onChange;
    this._underlaySig = '';   // 强制下一帧重建（内容比较用轻量签名，避免每帧比较数 MB 的 dataURL）
  }
  _renderUnderlay() {
    const u = this.underlay;
    // 签名含 zoom：调整手柄尺寸按 12/zoom 折算，缩放后必须重建才能保持屏幕视觉大小稳定
    const sig = u ? [u.visible ? 1 : 0, u.x, u.y, u.w, u.h, u.opacity, u.locked ? 1 : 0, u.adjust ? 1 : 0, String(u.dataUrl || '').length, u.name, this.zoom].join('|') : '';
    if (sig === this._underlaySig) return;
    this._underlaySig = sig;
    const layer = this.underlayLayer;
    layer.innerHTML = '';
    if (!u || !u.visible || !u.dataUrl) { layer.style.pointerEvents = 'none'; return; }
    // 只在「调整底图且未锁定」时接管指针事件——否则底图会挡住底下所有画布操作
    layer.style.pointerEvents = (u.adjust && !u.locked) ? 'auto' : 'none';
    const img = el('image', {
      class: 'underlay' + (u.adjust && !u.locked ? ' adjust' : ''),
      x: u.x, y: u.y, width: Math.max(1, u.w), height: Math.max(1, u.h),
      opacity: Math.max(0.02, Math.min(1, u.opacity == null ? 1 : u.opacity)),
      preserveAspectRatio: 'none', href: u.dataUrl
    }, layer);
    // 老 WebKit 只认 xlink:href：必须用 setAttributeNS（el 内部走 setAttribute，双写不生效）
    try { img.setAttributeNS('http://www.w3.org/1999/xlink', 'xlink:href', u.dataUrl); } catch (e) { /* ignore */ }
    if (!(u.adjust && !u.locked)) return;
    // 缩放手柄（右下角）：屏幕等效尺寸随缩放折算，视觉大小稳定
    const hs = 12 / this.zoom;
    const handle = el('rect', { class: 'underlay-handle', x: u.x + u.w - hs / 2, y: u.y + u.h - hs / 2, width: hs, height: hs, rx: hs / 4 }, layer);
    const emit = (patch) => { if (typeof this.onUnderlayChange === 'function') this.onUnderlayChange(patch); };
    const startDrag = (e, mode) => {
      e.preventDefault(); e.stopPropagation();
      const start = this.toWorld(e.clientX, e.clientY);
      const o = { x: u.x, y: u.y, w: u.w, h: u.h };
      const move = (ev) => {
        const p = this.toWorld(ev.clientX, ev.clientY);
        if (mode === 'move') emit({ x: Math.round(o.x + (p.x - start.x)), y: Math.round(o.y + (p.y - start.y)) });
        else emit({ w: Math.max(40, Math.round(o.w + (p.x - start.x))), h: Math.max(40, Math.round(o.h + (p.y - start.y))) });
      };
      // pointercancel 与 up 同收尾：触控笔接管/系统手势打断时 pointerup 永不到来，
      // 不清理的话 window 上的 pointermove 会持续泄漏、底图跟着鼠标漂移（同文件其余拖拽均为三件套配对）
      const up = () => {
        window.removeEventListener('pointermove', move);
        window.removeEventListener('pointerup', up);
        window.removeEventListener('pointercancel', up);
      };
      window.addEventListener('pointermove', move);
      window.addEventListener('pointerup', up);
      window.addEventListener('pointercancel', up);
    };
    img.addEventListener('pointerdown', (e) => startDrag(e, 'move'));
    handle.addEventListener('pointerdown', (e) => startDrag(e, 'resize'));
  }

  update(mode) {
    // mode='geom'：交互帧专用（拖拽移动/滚轮缩放）——只刷几何与样式，跳过区域层重建与
    // 标注防碰撞求解（千节点级求解一次可达上百毫秒，交互每帧跑必卡）；默认全量
    const geomOnly = mode === 'geom';
    this._renderUnderlay();
    if (!geomOnly) {
      this._buildRegions();
      this._buildGroups();
    }
    for (const n of this.nodes) {
      const g = this.nodeEls.get(n.id);
      if (!g) continue;
      // 规划态：琥珀色虚线；planView 为 plan/actual 时隐藏另一类；终端隐藏开关。签名缓存：
      // 交互帧跳过上千次无状态变化的 classList 调用（新元素 _psig 为 undefined 必写一次）
      const psig = (n.plan ? 1 : 0)
        | (this.planView === 'plan' ? (n.plan ? 0 : 2) : this.planView === 'actual' ? (n.plan ? 2 : 0) : 0)
        | (this.hideTerminals && n.type === 'pc' ? 4 : 0);
      if (g._psig !== psig) {
        g._psig = psig;
        g.classList.toggle('planned', !!n.plan);
        g.classList.toggle('plan-hide', (psig & 2) !== 0);
        g.classList.toggle('term-hide', (psig & 4) !== 0);
      }
      // 位置未变不重写 transform（纯缩放/平移视图时节点世界坐标不变；元素重建后 _tx 为 undefined 必写一次）
      if (g._tx === n.x && g._ty === n.y) continue;
      g._tx = n.x; g._ty = n.y;
      g.setAttribute('transform', `translate(${n.x} ${n.y})`);
    }
    const tz = 1 / this.zoom;
    // 终端隐藏时收集被隐藏节点 id：连线任一端隐藏则整条隐藏（悬空连线无意义）
    const hiddenIds = this.hideTerminals ? new Set() : null;
    if (hiddenIds) for (const n of this.nodes) if (n.type === 'pc') hiddenIds.add(n.id);
    for (const t of this.texts) {
      const g = this.textEls.get(t.id);
      if (g) g.setAttribute('transform', `translate(${t.x} ${t.y}) scale(${tz})`);
    }
    // 标注缓存失效：节点几何（拖拽 / 区域整体移动 / 力导向布局 / 手动缩放节点框）变化后必须重排，
    // 否则标注留在旧坐标与连线脱节。旧实现只在 setData / LOD / 开关变化时失效，拖拽后不刷新。
    let gsig = 0;
    for (const n of this.nodes) {
      gsig = (gsig * 31 + Math.round(Number(n.x) || 0) * 73856093
        + Math.round(Number(n.y) || 0) * 19349663
        + Math.round(Number(n.w) || 0) * 83492791
        + Math.round(Number(n.h) || 0) * 2654435) | 0;
    }
    if (gsig !== this._labelGeoSig) { this._labelGeoSig = gsig; this._labelDirty = true; }
    const geom = U.linkGeom(this.nodes, this.links, { ortho: !!this.orthoLinks });
    // ---- 标注布局（量宽 + 防碰撞求解）：重活按需执行，结果缓存供渲染段复用 ----
    const SIZE = 11;
    // 标注与节点同口径「随画布等比缩放」（世界坐标固定尺寸）：缩放时标注与节点同比
    // 缩小/放大，不再出现全景下标注不缩小而遮挡成片小节点；布局因此与 zoom 完全
    // 无关（仅数据变化触发重解），缩放过程零重排。
    // LOD：zoom < 0.5 时标注隐藏——等比缩放后 11px 标注在 0.5 以下不足 5.5px，不可读且成噪点
    const lodHide = this.zoom < 0.5;
    if (this._llLOD !== lodHide) { this._labelDirty = true; this._llLOD = lodHide; }
    if (this._llOn !== !!this.showLabels || this._llOrtho !== !!this.orthoLinks) this._labelDirty = true;
    if (this.showLabels && !lodHide && !geomOnly && (this._labelDirty || !this._labelData)) {
      this._labelDirty = false;
      this._llOn = !!this.showLabels; this._llOrtho = !!this.orthoLinks; this._labelZoom = this.zoom;
      const labelBoxes = [];
      const labelData = [];
      const nodeById = new Map();
      for (const n of this.nodes) nodeById.set(n.id, n);
      for (const l of this.links) {
        const q = geom[l.id];
        if (!q) { labelBoxes.push(null); labelData.push(null); continue; }
        let lines = this.showLabels ? U.labelLines(l) : [];
        if (!lines.length) { labelBoxes.push(null); labelData.push(null); continue; }
        // 标记排列跟随设备在画布上的上下方位（orders 约定 [a端行, b端行]，见 U.orderLabelLines）
        if (lines.length === 2) {
          lines = U.orderLabelLines(lines, nodeById.get(l.a), nodeById.get(l.b));
        }
        const mx = (q.x1 + q.x2) / 2, my = (q.y1 + q.y2) / 2;
        const dx = q.x2 - q.x1, dy = q.y2 - q.y1;
        const len = Math.hypot(dx, dy) || 1;
        const pairOff = (this._pairIdx.get(l.id) || 0) * 50;
        const cx = mx + dx / len * 10;
        const cy = my + dy / len * 10 - 30 - pairOff;
        const maxLine = lines.reduce((a, b) => a.length > b.length ? a : b, '');
        // 框为世界坐标固定尺寸（与节点同口径），随画布等比缩放
        labelBoxes.push({
          x: cx, y: cy,
          w: U.measureText(maxLine, SIZE) + 12,
          h: lines.length * SIZE * 1.25 + 4
        });
        labelData.push({ lines, cx, cy });
      }
      U.resolveLabelCollisions(labelBoxes.filter(Boolean), {
        pad: 8, // 世界坐标固定间距
        obstacles: this.nodes.map(n => ({ x: n.x, y: n.y, w: n.w, h: n.h }))
      });
      this._labelBoxes = labelBoxes;
      this._labelData = labelData;
    }
    const labelBoxes = this._labelBoxes || [];
    const labelData = this._labelData || [];
    const showL = this.showLabels && !lodHide;
    // 标注数组按 this.links 下标一一对齐构建（缺几何占 null）；消费端必须同下标取数，
    // 早期实现用独立游标 bi 且 continue 时不递增，任何一帧出现悬空链路会让其后所有标注整体错位
    for (let li = 0; li < this.links.length; li++) {
      const l = this.links[li];
      const g = this.linkEls.get(l.id);
      const parts = this._linkParts.get(l.id);
      if (!g || !parts) continue;
      const q = geom[l.id];
      if (!q) continue;
      const ln = parts.ln, hit = parts.hit;
      // 端到端链路连通性监测结果（监控 ▾ 链路连通性监测）：按状态给连线上色，手动「故障标记」
      // （.down）优先——用户显式标的断链不该被监测结论覆盖。6 个状态类做签名缓存：
      // 交互帧上千条链路的状态几乎全部未变，命中缓存时整组 classList 调用都省掉
      const lk = this.linkStates.get(l.id) || '';
      const pv = this.planView;
      const csig = (this.downLinks.has(l.id) ? 1 : 0)
        | (lk === 'up' ? 2 : lk === 'down' ? 4 : (lk === 'unknown' || lk === 'degraded') ? 8 : 0)
        | (l.inferred ? 16 : 0) | (l.plan ? 32 : 0)
        | (pv === 'plan' ? (l.plan ? 0 : 64) : pv === 'actual' ? (l.plan ? 64 : 0) : 0)
        | ((hiddenIds && (hiddenIds.has(l.a) || hiddenIds.has(l.b))) ? 128 : 0);
      if (parts.csig !== csig) {
        parts.csig = csig;
        g.classList.toggle('down', this.downLinks.has(l.id));
        g.classList.toggle('lk-up', lk === 'up');
        g.classList.toggle('lk-down', lk === 'down');
        g.classList.toggle('lk-unknown', lk === 'unknown' || lk === 'degraded');
        // SNMP 转发表推断出来的链路：虚线显示，与实测（LLDP/CDP）链路一眼可分（绝不冒充实测结果）
        g.classList.toggle('inferred', !!l.inferred);
        g.classList.toggle('planned', !!l.plan);
        g.classList.toggle('plan-hide', (csig & 64) !== 0);
        g.classList.toggle('term-hide', (csig & 128) !== 0);
      }
      // 带宽颜色（图上不显示带宽文字）：带宽值只在编辑链路时变化，命中缓存时跳过 6 个正则的规格化
      if (parts.bw !== l.bw) { parts.bw = l.bw; g.style.setProperty('--bw-c', U.bwColor(l.bw)); }
      // 直角模式走 pts 折线，直线模式退化为两段式 path（元素统一为 path，命中/样式不变）。
      // 同值不重写：纯视图帧几何不变，省掉每帧数千次 setAttribute 触发的样式失效
      const d = q.pts
        ? 'M' + q.pts.map(p => p[0].toFixed(1) + ' ' + p[1].toFixed(1)).join(' L')
        : 'M' + q.x1.toFixed(1) + ' ' + q.y1.toFixed(1) + ' L' + q.x2.toFixed(1) + ' ' + q.y2.toFixed(1);
      if (parts.d !== d) {
        parts.d = d;
        ln.setAttribute('d', d);
        hit.setAttribute('d', d);
      }
      const box = labelBoxes[li];
      const ld = labelData[li];
      const lab = parts.lab;
      if (!showL || !box || !ld || !lab) {
        if (parts.labOn) { lab.setAttribute('display', 'none'); parts.labOn = false; }
        continue;
      }
      if (!parts.labOn) { lab.setAttribute('display', ''); parts.labOn = true; }
      // 标注等比缩放：不做 1/zoom 反向补偿（transform 只定位，尺寸随画布缩放）
      const ltr = `translate(${box.x} ${box.y})`;
      if (parts.labT !== ltr) { parts.labT = ltr; lab.setAttribute('transform', ltr); }
      // 胶囊底垫：以标注盒（box 已含 12px 水平内衬）为准居中，同值不重写
      if (parts.labBg) {
        const bsig = box.w + '|' + box.h;
        if (parts.labBgS !== bsig) {
          parts.labBgS = bsig;
          parts.labBg.setAttribute('x', (-box.w / 2).toFixed(1));
          parts.labBg.setAttribute('y', (-box.h / 2).toFixed(1));
          parts.labBg.setAttribute('width', box.w.toFixed(1));
          parts.labBg.setAttribute('height', box.h.toFixed(1));
        }
      }
      const texts = parts.texts;
      ld.lines.forEach((ln2, i) => {
        const t = texts[i];
        if (!t) return;
        t.setAttribute('display', '');
        t.setAttribute('text-anchor', 'middle');
        t.setAttribute('y', (ld.lines.length / 2 - i - 0.5) * SIZE * 1.25);
        if (t.textContent !== ln2) t.textContent = ln2;
      });
      for (let i = ld.lines.length; i < 3; i++) texts[i] && texts[i].setAttribute('display', 'none');
    }
    // 画布更新后回调（链路流量叠加等外部叠加层的重定位入口；异常不阻断渲染）
    if (typeof this.onAfterUpdate === 'function') { try { this.onAfterUpdate(); } catch (e) { /* ignore */ } }
    this._updateResizeHandle();
  }

  /** 帧合并刷新：指针级高频路径（拖拽移动/滚轮缩放）用，同一帧内多次请求只做一次全量 update。
   *  mode='geom' 请求几何帧（跳过区域层重建与标注防碰撞求解）；同帧内 geom 与 full 并存按 full 执行 */
  updateSoon(mode) {
    if (mode !== 'geom') this._soonFull = true;
    if (this._updateRaf) return;
    this._updateRaf = true;
    requestAnimationFrame(() => {
      this._updateRaf = false;
      const m = this._soonFull ? undefined : 'geom';
      this._soonFull = false;
      this.update(m);
    });
  }

  /* 更新 pdf/vsdx 风格三行标注不再需要 _setLabel，删除 */
  /* ---------- 选中 ---------- */
  _syncSelClass() {
    for (const [nid, g] of this.nodeEls) g.classList.toggle('selected', this.selIds.has(nid));
    for (const [lid, g] of this.linkEls) g.classList.toggle('selected', this.selLinkIds.has(lid));
    for (const [tid, g] of this.textEls) g.classList.toggle('selected', this.sel.kind === 'text' && this.sel.id === tid);
    this._updateResizeHandle(); // 选中集变化即刷新缩放手柄（setData 清空选中后恢复选中时不走 update）
  }

  select(kind, id, opts) {
    opts = opts || {};
    if (kind === 'text') {
      this.selIds.clear();
      this.selLinkIds.clear();
      this.sel = { kind: 'text', id };
      this._syncSelClass();
      return this.sel;
    }
    if (kind === 'node') {
      this.selLinkIds.clear();
      if (opts.multi) { // Ctrl/Cmd 点选：切换
        if (this.selIds.has(id)) this.selIds.delete(id);
        else this.selIds.add(id);
        this.sel = { kind: 'node', id: this.selIds.size ? id : null };
      } else if (opts.extend) { // Shift 点选：追加
        this.selIds.add(id);
        this.sel = { kind: 'node', id };
      } else {
        // 普通点击：若该节点已在多选中，保留多选（便于整体拖动）；否则单选
        if (!this.selIds.has(id)) this.selIds = new Set([id]);
        this.sel = { kind: 'node', id };
      }
      this._syncSelClass();
      return this.sel;
    }
    if (kind === 'link') {
      this.selIds.clear();
      if (opts.multi) { // Ctrl 点选：切换
        if (this.selLinkIds.has(id)) this.selLinkIds.delete(id);
        else this.selLinkIds.add(id);
        this.sel = { kind: 'link', id: this.selLinkIds.size ? id : null };
      } else if (opts.extend) {
        this.selLinkIds.add(id);
        this.sel = { kind: 'link', id };
      } else {
        this.selLinkIds = new Set([id]);
        this.sel = { kind: 'link', id };
      }
      this._syncSelClass();
      return this.sel;
    }
    // 取消选择：清空全部（_syncSelClass 已把所有 selected 类移除，无需再逐个摘旧 this.sel）
    this.selIds.clear();
    this.selLinkIds.clear();
    this._syncSelClass();
    this.sel = { kind: null, id: null };
    return this.sel;
  }

  clearSelect() { this.select(null, null); }

  selectedNodes() { return [...this.selIds]; }

  selectedLinks() { return [...this.selLinkIds]; }

  /* ---------- 路径高亮 ---------- */
  highlightPath(nodeIds, linkIds) {
    this.clearPath();
    this.clearImpact();
    this.pathHl = { nodeIds: nodeIds || [], linkIds: linkIds || [] };
    for (const id of nodeIds || []) { const g = this.nodeEls.get(id); if (g) g.classList.add('path-hl'); }
    for (const id of linkIds || []) { const g = this.linkEls.get(id); if (g) g.classList.add('path-hl'); }
  }

  clearPath() {
    this.pathHl = null;
    for (const g of this.nodeEls.values()) g.classList.remove('path-hl');
    for (const g of this.linkEls.values()) g.classList.remove('path-hl');
  }

  /* ---------- 故障影响高亮（受影响设备红色标注，与路径高亮互斥） ---------- */
  highlightImpact(nodeIds) {
    this.clearImpact();
    this.clearPath();
    this.impactHl = nodeIds || [];
    for (const id of this.impactHl) { const g = this.nodeEls.get(id); if (g) g.classList.add('impact-hl'); }
  }

  clearImpact() {
    this.impactHl = null;
    for (const g of this.nodeEls.values()) g.classList.remove('impact-hl');
  }

  flash(kind, id) {
    const map = kind === 'node' ? this.nodeEls : this.linkEls;
    const g = map.get(id);
    if (!g) return;
    if (kind === 'node') {
      // 定位脉冲：金色扩散圆环
      const n = this.nodes.find(x => x.id === id);
      if (!n) return;
      const r = el('rect', {
        class: 'ping', x: 0, y: 0, width: n.w, height: n.h, rx: 12,
        fill: 'none', stroke: '#fbbf24', 'stroke-width': 3.5
      }, g);
      setTimeout(() => r.remove(), 1000);
    } else {
      g.classList.add('hover');
      setTimeout(() => g.classList.remove('hover'), 900);
    }
  }

  /* ---------- 事件绑定 ---------- */
  _bind() {
    const svg = this.svg;

    svg.addEventListener('pointerdown', (e) => {
      if (this.cb.onBgDown) this.cb.onBgDown(); // 点击画布时先隐藏悬停提示
      if (e.button === 1) { e.preventDefault(); this._startPan(e); return; }
      // 右键等非主键不启动任何拖拽/平移：Windows 的 contextmenu 在 mouseup 才触发，
      // 右键按下后稍有移动会把设备拖走并在菜单弹出前产生一次错误移动
      if (e.button !== 0) return;
      // 节点缩放手柄（uiLayer 直挂 svg，不在任何 .node 组内）：优先于节点拖拽/画布平移拦截
      if (e.target && e.target.classList && e.target.classList.contains('node-resize-handle')) {
        e.preventDefault();
        if (this.allowDrag) this._startNodeResize(e);
        return;
      }
      const target = e.target.closest ? e.target.closest('.node, .link, .ann, .region') : null;
      if (target) {
        const kind = target.classList.contains('node') ? 'node'
          : (target.classList.contains('ann') ? 'text'
            : (target.classList.contains('region') ? 'region' : 'link'));
        const id = target.getAttribute('data-id');
        if (this.cb.onDown && this.cb.onDown(e, kind, id) === false) return;
        if (kind === 'node' && this.allowDrag) {
          this._startDrag(e, id);
        } else if (kind === 'text' && this.allowDrag) {
          this._startTextDrag(e, id);
        } else if (kind === 'region' && this.allowDrag) {
          this._startRegionDrag(e, id);
        } else if (kind === 'link') {
          // 连线仅选中，不拖拽不平移
        } else {
          this._startPan(e);
        }
      } else {
        if (this.cb.onDown && this.cb.onDown(e, 'bg', null) === false) return;
        if (e.shiftKey) { this._startBoxSelect(e); }
        else this._startPan(e);
      }
    });

    svg.addEventListener('dblclick', (e) => {
      const target = e.target.closest ? e.target.closest('.node, .link, .ann, .region') : null;
      if (!target) return;
      const kind = target.classList.contains('node') ? 'node'
        : (target.classList.contains('ann') ? 'text'
          : (target.classList.contains('region') ? 'region' : 'link'));
      this.cb.onDbl && this.cb.onDbl(kind, target.getAttribute('data-id'));
    });

    svg.addEventListener('contextmenu', (e) => {
      e.preventDefault();
      const target = e.target.closest ? e.target.closest('.node, .link, .ann, .region') : null;
      const kind = target
        ? (target.classList.contains('node') ? 'node'
          : (target.classList.contains('ann') ? 'text'
            : (target.classList.contains('region') ? 'region' : 'link')))
        : 'bg';
      const id = target ? target.getAttribute('data-id') : null;
      this.cb.onCtx && this.cb.onCtx(e, kind, id);
    });

    svg.addEventListener('wheel', (e) => {
      e.preventDefault();
      // deltaMode 归一到像素：Firefox 滚轮为行单位（deltaMode=1，deltaY≈±3），按像素系数
      // 计算每格仅 ~0.5% 缩放（本项目支持浏览器直接打开 index.html，此路径真实可达）
      const dy = e.deltaMode === 1 ? e.deltaY * 33 : (e.deltaMode === 2 ? e.deltaY * 300 : e.deltaY);
      const f = Math.exp(-dy * 0.0016);
      this.zoomBy(f, e.clientX, e.clientY, true);
    }, { passive: false });

    // hover 提示
    svg.addEventListener('pointerover', (e) => {
      const target = e.target.closest ? e.target.closest('.node, .link') : null;
      if (!target) return;
      const kind = target.classList.contains('node') ? 'node' : 'link';
      this.cb.onHover && this.cb.onHover(e, kind, target.getAttribute('data-id'));
    });
    svg.addEventListener('pointerout', (e) => {
      const target = e.target.closest ? e.target.closest('.node, .link') : null;
      if (!target) return;
      const kind = target.classList.contains('node') ? 'node' : 'link';
      this.cb.onHoverOut && this.cb.onHoverOut(e, kind, target.getAttribute('data-id'));
    });
  }

  _startDrag(e, id) {
    const ids = this.selIds.has(id) && this.selIds.size > 1 ? [...this.selIds] : [id];
    const orig = {};
    // id→节点引用映射：move 热路径每帧对每个被拖节点线性 find 是 O(N²)，几百台多选拖拽明显掉帧
    const byId = new Map(this.nodes.map(n => [n.id, n]));
    for (const i of ids) {
      const nn = byId.get(i);
      if (nn) orig[i] = { x: nn.x, y: nn.y };
    }
    const first = byId.get(id);
    if (!first) return;
    const w = this.toWorld(e.clientX, e.clientY);
    this._drag = { ids, dx: w.x - first.x, dy: w.y - first.y, moved: false, orig };
    try { this.svg.setPointerCapture(e.pointerId); } catch (err) { /* 合成事件无活动指针时忽略 */ }
    const move = (ev) => {
      if (!this._drag) return;
      const w2 = this.toWorld(ev.clientX, ev.clientY);
      for (const i of this._drag.ids) {
        const nn = byId.get(i);
        if (!nn) continue;
        const o = this._drag.orig[i];
        // 偏移基准必须与 dx/dy 一致取「被抓取节点」（id）：取 ids[0] 时抓非首个选中节点，
        // 第一次 move 就把整组平移 (orig[id]−orig[ids[0]])，跳变坐标还会入撤销栈并被持久化
        nn.x = w2.x - this._drag.dx + (o.x - this._drag.orig[id].x);
        nn.y = w2.y - this._drag.dy + (o.y - this._drag.orig[id].y);
      }
      const f0 = byId.get(id);
      if (f0 && (Math.abs(f0.x - this._drag.orig[id].x) > 2 || Math.abs(f0.y - this._drag.orig[id].y) > 2)) this._drag.moved = true;
      this.updateSoon('geom'); // 拖拽帧走几何档：标注防碰撞在大规模下是百毫秒级重活，松手再精排
      this.cb.onDrag && this.cb.onDrag(id, f0 && f0.x, f0 && f0.y);
    };
    const up = (ev) => {
      svgElRemove(this.svg, 'pointermove', move);
      svgElRemove(this.svg, 'pointerup', up);
      svgElRemove(this.svg, 'pointercancel', cancel);
      const d = this._drag;
      this._drag = null;
      if (d && d.moved) { this._labelDirty = true; this.updateSoon(); this.cb.onDragEnd && this.cb.onDragEnd(id, true); } // 全量档：标注重排/区域计数
    };
    // 系统取消指针（触控笔接管/窗口失焦等）：同 up 收尾但不带点击语义，防 _drag 悬挂
    const cancel = () => {
      svgElRemove(this.svg, 'pointermove', move);
      svgElRemove(this.svg, 'pointerup', up);
      svgElRemove(this.svg, 'pointercancel', cancel);
      const d = this._drag;
      this._drag = null;
      if (d && d.moved) { this._labelDirty = true; this.updateSoon(); this.cb.onDragEnd && this.cb.onDragEnd(id, true); }
    };
    svgElAdd(this.svg, 'pointermove', move);
    svgElAdd(this.svg, 'pointerup', up);
    svgElAdd(this.svg, 'pointercancel', cancel);
  }

  _startTextDrag(e, id) {
    const t = this.texts.find(x => x.id === id);
    if (!t) return;
    const orig = { x: t.x, y: t.y };
    const w = this.toWorld(e.clientX, e.clientY);
    this._drag = { ids: [id], dx: w.x - t.x, dy: w.y - t.y, moved: false, orig: { [id]: orig } };
    try { this.svg.setPointerCapture(e.pointerId); } catch (err) { /* 合成事件无活动指针时忽略 */ }
    const move = (ev) => {
      if (!this._drag) return;
      const w2 = this.toWorld(ev.clientX, ev.clientY);
      t.x = w2.x - this._drag.dx;
      t.y = w2.y - this._drag.dy;
      if (Math.abs(t.x - orig.x) > 2 || Math.abs(t.y - orig.y) > 2) this._drag.moved = true;
      this.updateSoon('geom');
    };
    const up = (ev) => {
      svgElRemove(this.svg, 'pointermove', move);
      svgElRemove(this.svg, 'pointerup', up);
      svgElRemove(this.svg, 'pointercancel', cancel);
      const d = this._drag;
      this._drag = null;
      if (d && d.moved) this.updateSoon();
      if (d && d.moved) this.cb.onDragEnd && this.cb.onDragEnd(id, true);
    };
    const cancel = () => {
      svgElRemove(this.svg, 'pointermove', move);
      svgElRemove(this.svg, 'pointerup', up);
      svgElRemove(this.svg, 'pointercancel', cancel);
      const d = this._drag;
      this._drag = null;
      if (d && d.moved) this.updateSoon();
      if (d && d.moved) this.cb.onDragEnd && this.cb.onDragEnd(id, true);
    };
    svgElAdd(this.svg, 'pointermove', move);
    svgElAdd(this.svg, 'pointerup', up);
    svgElAdd(this.svg, 'pointercancel', cancel);
  }

  /* ---------- 节点手动缩放 ---------- */
  /** 尺寸变化后重建单个节点 DOM（shape/图标/文字布局全部依赖 w/h）。
   *  保持元素在 nodeLayer 中的次序与选中/高亮等运行时 class，拖拽缩放每帧调用 */
  _rebuildNode(n) {
    const old = this.nodeEls.get(n.id);
    if (!old) { this._buildNode(n); return; }
    const next = old.nextSibling;
    old.remove();
    this._buildNode(n); // append 到 nodeLayer 末尾
    const g = this.nodeEls.get(n.id);
    if (!g) return;
    if (next) this.nodeLayer.insertBefore(g, next);
    if (this.selIds.has(n.id)) g.classList.add('selected');
    if (this.pathHl && this.pathHl.nodeIds && this.pathHl.nodeIds.includes(n.id)) g.classList.add('path-hl');
    if (this.impactHl && this.impactHl.includes(n.id)) g.classList.add('impact-hl');
  }

  /** 手柄可见性与定位：仅「单选节点 + 允许拖拽」时显示在节点右下角。
   *  尺寸取屏幕等效（除以 zoom），缩放画布时视觉大小稳定；update 与选中变化时刷新 */
  _updateResizeHandle() {
    const h = this._rsHandle;
    if (!h) return;
    const nid = (this.sel.kind === 'node' && this.selIds.size === 1) ? [...this.selIds][0] : null;
    const n = nid ? this.nodes.find(x => x.id === nid) : null;
    if (!n || !this.allowDrag) { h.setAttribute('display', 'none'); this._rsNodeId = null; return; }
    const hs = 11 / this.zoom;
    h.setAttribute('display', '');
    h.setAttribute('x', (n.x + n.w - hs / 2).toFixed(1));
    h.setAttribute('y', (n.y + n.h - hs / 2).toFixed(1));
    h.setAttribute('width', hs);
    h.setAttribute('height', hs);
    h.setAttribute('rx', hs / 4);
    this._rsNodeId = n.id;
  }

  _startNodeResize(e) {
    const id = this._rsNodeId;
    const n = id ? this.nodes.find(x => x.id === id) : null;
    if (!n) return;
    this.cb.onNodeResizeStart && this.cb.onNodeResizeStart(id);
    const start = this.toWorld(e.clientX, e.clientY);
    const o = { w: Number(n.w) > 0 ? Number(n.w) : U.NODE_W, h: Number(n.h) > 0 ? Number(n.h) : U.NODE_H };
    let moved = false;
    try { this.svg.setPointerCapture(e.pointerId); } catch (err) { /* 合成事件无活动指针时忽略 */ }
    const move = (ev) => {
      const p = this.toWorld(ev.clientX, ev.clientY);
      let w = o.w + (p.x - start.x), h = o.h + (p.y - start.y);
      // Shift 等比：取宽高两侧中较大的缩放比例（向外扩优先），保证拖拽方向手感一致
      if (ev.shiftKey && o.w > 0 && o.h > 0) {
        const k = Math.max(w / o.w, h / o.h);
        w = o.w * k; h = o.h * k;
      }
      // 下限与 sanitizeGraph 口径一致（40/24），上限防误拖出整屏巨框
      w = U.clamp(Math.round(w), 40, 2000);
      h = U.clamp(Math.round(h), 24, 2000);
      if (w === n.w && h === n.h) return;
      n.w = w; n.h = h;
      n.sized = true; // 手动尺寸：此后改名/管理地址变化不再自动改写宽高
      moved = true;
      this._rebuildNode(n);
      this.updateSoon('geom'); // 链路端点按节点矩形边计算，须随尺寸刷新（几何档；松手全量精排标注）
      this.cb.onNodeResize && this.cb.onNodeResize(id, w, h);
    };
    const finish = () => {
      svgElRemove(this.svg, 'pointermove', move);
      svgElRemove(this.svg, 'pointerup', finish);
      svgElRemove(this.svg, 'pointercancel', finish);
      if (moved) { this.updateSoon(); this.cb.onNodeResizeEnd && this.cb.onNodeResizeEnd(id, true); }
    };
    svgElAdd(this.svg, 'pointermove', move);
    svgElAdd(this.svg, 'pointerup', finish);
    svgElAdd(this.svg, 'pointercancel', finish);
  }

  /* ---------- 区域整体拖动（含框内设备/文本框，几何包含按拖拽开始时判定） ---------- */
  _startRegionDrag(e, id) {
    const r = this.regions.find(x => x.id === id);
    if (!r) return;
    const w0 = this.toWorld(e.clientX, e.clientY);
    const insideN = this.nodes
      .filter(n => n.x + n.w / 2 > r.x && n.x + n.w / 2 < r.x + r.w && n.y + n.h / 2 > r.y && n.y + n.h / 2 < r.y + r.h)
      .map(n => ({ n, dx: n.x - r.x, dy: n.y - r.y }));
    const insideT = (this.texts || [])
      .filter(t => t.x > r.x && t.x < r.x + r.w && t.y > r.y && t.y < r.y + r.h)
      .map(t => ({ t, dx: t.x - r.x, dy: t.y - r.y }));
    const dx0 = w0.x - r.x, dy0 = w0.y - r.y;
    const rx0 = r.x, ry0 = r.y; // 拖拽起点：moved 按累计位移判定（与节点拖动 orig 口径一致），慢速拖动不漏判
    let moved = false;
    try { this.svg.setPointerCapture(e.pointerId); } catch (err) { /* 合成事件无活动指针时忽略 */ }
    const move = (ev) => {
      const w2 = this.toWorld(ev.clientX, ev.clientY);
      const nx = w2.x - dx0, ny = w2.y - dy0;
      if (!moved && (Math.abs(nx - rx0) > 2 || Math.abs(ny - ry0) > 2)) moved = true;
      r.x = nx; r.y = ny;
      for (const it of insideN) { it.n.x = nx + it.dx; it.n.y = ny + it.dy; }
      for (const it of insideT) { it.t.x = nx + it.dx; it.t.y = ny + it.dy; }
      // 区域框本体直接改 transform 跟随（几何档跳过区域层重建，避免每帧 O(区域×节点) 的内点重算）
      const rel = this.regionEls.get(id);
      if (rel) rel.setAttribute('transform', `translate(${nx} ${ny})`);
      this.updateSoon('geom');
      this.cb.onDrag && this.cb.onDrag(id, r.x, r.y);
    };
    const up = (ev) => {
      svgElRemove(this.svg, 'pointermove', move);
      svgElRemove(this.svg, 'pointerup', up);
      svgElRemove(this.svg, 'pointercancel', cancel);
      if (moved) {
        this.updateSoon(); // 全量档：区域层重建（内点计数/描边随缩放）与标注重排
        this.cb.onDragEnd && this.cb.onDragEnd(id, true);
      } else {
        // 单击区域（未拖动）：等同点击空白，取消选中
        this.cb.onBgClick && this.cb.onBgClick(this.toWorld(ev.clientX, ev.clientY), ev);
      }
    };
    // pointercancel：只收尾（已产生的位移入撤销栈），不带单击语义
    const cancel = () => {
      svgElRemove(this.svg, 'pointermove', move);
      svgElRemove(this.svg, 'pointerup', up);
      svgElRemove(this.svg, 'pointercancel', cancel);
      if (moved) { this.updateSoon(); this.cb.onDragEnd && this.cb.onDragEnd(id, true); }
    };
    svgElAdd(this.svg, 'pointermove', move);
    svgElAdd(this.svg, 'pointerup', up);
    svgElAdd(this.svg, 'pointercancel', cancel);
  }

  /* ---------- Shift 拖拽框选 ---------- */
  _startBoxSelect(e) {
    const w0 = this.toWorld(e.clientX, e.clientY);
    if (!this._boxRect) {
      this._boxRect = el('rect', { class: 'box-sel', x: 0, y: 0, width: 0, height: 0 }, this.world);
    }
    // capture：拖出窗口外松开时 svg 也能收到 pointerup/pointercancel，防框选矩形残留与监听器泄漏
    try { this.svg.setPointerCapture(e.pointerId); } catch (err) { /* 合成事件无活动指针时忽略 */ }
    const move = (ev) => {
      const w1 = this.toWorld(ev.clientX, ev.clientY);
      const x = Math.min(w0.x, w1.x), y = Math.min(w0.y, w1.y);
      this._boxRect.setAttribute('x', x);
      this._boxRect.setAttribute('y', y);
      this._boxRect.setAttribute('width', Math.abs(w1.x - w0.x));
      this._boxRect.setAttribute('height', Math.abs(w1.y - w0.y));
    };
    const stop = () => {
      svgElRemove(this.svg, 'pointermove', move);
      svgElRemove(this.svg, 'pointerup', up);
      svgElRemove(this.svg, 'pointercancel', stop);
      if (this._boxRect) { this._boxRect.remove(); this._boxRect = null; }
    };
    const up = (ev) => {
      stop();
      const w1 = this.toWorld(ev.clientX, ev.clientY);
      const x0 = Math.min(w0.x, w1.x), y0 = Math.min(w0.y, w1.y);
      const x1 = Math.max(w0.x, w1.x), y1 = Math.max(w0.y, w1.y);
      if (Math.hypot(w1.x - w0.x, w1.y - w0.y) < 4) { this.cb.onBgClick && this.cb.onBgClick(w1, ev); return; }
      const ids = this.nodes
        .filter(n => !this.isNodeHidden(n) && n.x < x1 && n.x + n.w > x0 && n.y < y1 && n.y + n.h > y0)
        .map(n => n.id);
      if (!ids.length) { this.select(null, null); this.cb.onBoxSelect && this.cb.onBoxSelect([]); return; }
      this.selLinkIds.clear(); // 与 select('node') 同口径：框选设备后旧连线高亮须清（否则高亮集与 Delete 目标不符）
      this.selIds = new Set(ids);
      this.sel = { kind: 'node', id: ids[ids.length - 1] };
      this._syncSelClass();
      this.cb.onBoxSelect && this.cb.onBoxSelect(ids);
    };
    svgElAdd(this.svg, 'pointermove', move);
    svgElAdd(this.svg, 'pointerup', up);
    svgElAdd(this.svg, 'pointercancel', stop);
  }

  _startPan(e) {
    this._panning = true;
    this.svg.classList.add('panning');
    try { this.svg.setPointerCapture(e.pointerId); } catch (err) { /* 合成事件无活动指针时忽略 */ }
    const sx = e.clientX, sy = e.clientY;
    const ox = this.pan.x, oy = this.pan.y;
    const move = (ev) => {
      this.pan.x = ox + (ev.clientX - sx);
      this.pan.y = oy + (ev.clientY - sy);
      this.applyView();
    };
    const stop = () => {
      svgElRemove(this.svg, 'pointermove', move);
      svgElRemove(this.svg, 'pointerup', up);
      svgElRemove(this.svg, 'pointercancel', stop);
      this.svg.classList.remove('panning');
      this._panning = false;
    };
    const up = (ev) => {
      stop();
      const moved = Math.hypot(ev.clientX - sx, ev.clientY - sy) > 4;
      if (!moved) this.cb.onBgClick && this.cb.onBgClick(this.toWorld(ev.clientX, ev.clientY), ev);
    };
    svgElAdd(this.svg, 'pointermove', move);
    svgElAdd(this.svg, 'pointerup', up);
    svgElAdd(this.svg, 'pointercancel', stop);
  }
}

function svgElAdd(svg, name, fn) { svg.addEventListener(name, fn); }
function svgElRemove(svg, name, fn) { svg.removeEventListener(name, fn); }

global.TopoRender = Renderer;
})(typeof globalThis !== 'undefined' ? globalThis : this);
