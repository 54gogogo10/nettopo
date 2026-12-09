// @ts-check
/* ============================================================
 * NetTopo render-interact.js —— 渲染器指针交互（拖拽节点/文本/区域、缩放、框选、平移）
 * 阶段 4 从 render.js 的类体拆出：以原型方法混入，this 语义不变。
 * 使用方式：global.TopoRenderInteract(Renderer, { U, el })
 * ============================================================ */
'use strict';
(function (global) {
'use strict';
/** @param {any} Renderer @param {any} helpers */
global.TopoRenderInteract = (Renderer, helpers) => {
  const P = Renderer.prototype;
  const { U, el } = helpers;

  const svgElAdd = (svg, name, fn) => { svg.addEventListener(name, fn); };
  const svgElRemove = (svg, name, fn) => { svg.removeEventListener(name, fn); };

  /** @this {any} */
  P._bind = function () {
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
  };

  /** @this {any} */
  P._startDrag = function (e, id) {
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
  };

  /** @this {any} */
  P._startTextDrag = function (e, id) {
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
  };

  /* ---------- 节点手动缩放 ---------- */
  /** 尺寸变化后重建单个节点 DOM（shape/图标/文字布局全部依赖 w/h）。
   *  保持元素在 nodeLayer 中的次序与选中/高亮等运行时 class，拖拽缩放每帧调用 */
  /** @this {any} */
  P._rebuildNode = function (n) {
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
  };

  /** 手柄可见性与定位：仅「单选节点 + 允许拖拽」时显示在节点右下角。
   *  尺寸取屏幕等效（除以 zoom），缩放画布时视觉大小稳定；update 与选中变化时刷新 */
  /** @this {any} */
  P._updateResizeHandle = function () {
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
  };

  /** @this {any} */
  P._startNodeResize = function (e) {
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
  };

  /* ---------- 区域整体拖动（含框内设备/文本框，几何包含按拖拽开始时判定） ---------- */
  /** @this {any} */
  P._startRegionDrag = function (e, id) {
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
  };

  /* ---------- Shift 拖拽框选 ---------- */
  /** @this {any} */
  P._startBoxSelect = function (e) {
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
  };

  /** @this {any} */
  P._startPan = function (e) {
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
  };

};
})(typeof globalThis !== 'undefined' ? globalThis : this);
