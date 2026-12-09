// @ts-check
/* ============================================================
 * NetTopo render-view.js —— 渲染器视口（缩放/平移/适应）与选中/高亮状态
 * 阶段 4 从 render.js 的类体拆出：以原型方法混入，this 语义不变。
 * 使用方式：global.TopoRenderView(Renderer, { U, el })
 * ============================================================ */
'use strict';
(function (global) {
'use strict';
/** @param {any} Renderer @param {any} helpers */
global.TopoRenderView = (Renderer, helpers) => {
  const P = Renderer.prototype;
  const { U, el } = helpers;

  /** @this {any} */
  P.applyView = function () {
    // 平移范围钳制，避免把画布拖丢后找不到图
    this.pan.x = Math.max(-200000, Math.min(200000, this.pan.x));
    this.pan.y = Math.max(-200000, Math.min(200000, this.pan.y));
    const { x, y } = this.pan;
    this.world.setAttribute('transform', `translate(${x} ${y}) scale(${this.zoom})`);
    if (this.cb.onView) this.cb.onView(this.zoom);
  };

  /** @this {any} */
  P.toWorld = function (clientX, clientY) {
    const r = this.svg.getBoundingClientRect();
    return {
      x: (clientX - r.left - this.pan.x) / this.zoom,
      y: (clientY - r.top - this.pan.y) / this.zoom
    };
  };

  /** @this {any} */
  P.setView = function (pan, zoom) {
    this.pan = pan;
    this.zoom = U.clamp(zoom, 0.12, 4); // 与 zoomBy 同一缩放范围（工程文件/本地存储可能含异常 zoom）
    this.applyView();
    this.update();
  };

  /** @this {any} */
  P.zoomBy = function (factor, cx, cy, soon) {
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
  };

  /** @this {any} */
  P.fit = function () {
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
  };

  /** @this {any} */
  P.bbox = function () {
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
  };

  /* ---------- 数据 ---------- */
  /* ---------- defs（内置 + 自定义类型渐变） ---------- */
  /** @this {any} */
  P._syncSelClass = function () {
    for (const [nid, g] of this.nodeEls) g.classList.toggle('selected', this.selIds.has(nid));
    for (const [lid, g] of this.linkEls) g.classList.toggle('selected', this.selLinkIds.has(lid));
    for (const [tid, g] of this.textEls) g.classList.toggle('selected', this.sel.kind === 'text' && this.sel.id === tid);
    this._updateResizeHandle(); // 选中集变化即刷新缩放手柄（setData 清空选中后恢复选中时不走 update）
  };

  /** @this {any} */
  P.select = function (kind, id, opts) {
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
  };

  /** @this {any} */
  P.clearSelect = function () { this.select(null, null); };

  /** @this {any} */
  P.selectedNodes = function () { return [...this.selIds]; };

  /** @this {any} */
  P.selectedLinks = function () { return [...this.selLinkIds]; };

  /* ---------- 路径高亮 ---------- */
  /** @this {any} */
  P.highlightPath = function (nodeIds, linkIds) {
    this.clearPath();
    this.clearImpact();
    this.pathHl = { nodeIds: nodeIds || [], linkIds: linkIds || [] };
    for (const id of nodeIds || []) { const g = this.nodeEls.get(id); if (g) g.classList.add('path-hl'); }
    for (const id of linkIds || []) { const g = this.linkEls.get(id); if (g) g.classList.add('path-hl'); }
  };

  /** @this {any} */
  P.clearPath = function () {
    this.pathHl = null;
    for (const g of this.nodeEls.values()) g.classList.remove('path-hl');
    for (const g of this.linkEls.values()) g.classList.remove('path-hl');
  };

  /* ---------- 故障影响高亮（受影响设备红色标注，与路径高亮互斥） ---------- */
  /** @this {any} */
  P.highlightImpact = function (nodeIds) {
    this.clearImpact();
    this.clearPath();
    this.impactHl = nodeIds || [];
    for (const id of this.impactHl) { const g = this.nodeEls.get(id); if (g) g.classList.add('impact-hl'); }
  };

  /** @this {any} */
  P.clearImpact = function () {
    this.impactHl = null;
    for (const g of this.nodeEls.values()) g.classList.remove('impact-hl');
  };

  /** @this {any} */
  P.flash = function (kind, id) {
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
  };

  /* ---------- 事件绑定 ---------- */

};
})(typeof globalThis !== 'undefined' ? globalThis : this);
