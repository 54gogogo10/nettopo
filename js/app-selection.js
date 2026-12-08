// @ts-check
/* ============================================================
 * NetTopo app-selection.js —— 选中与选中详情卡片
 * 阶段 1 从 app.js 抽出；依赖 app-core.js 的共享状态与晚绑定桥。
 * ============================================================ */
(function () {
'use strict';
const { U, $, state } = TopoApp.core;
// 仍留在 app.js 的公共函数：晚绑定，调用时再解析（见 app-core.js 的 late 代理）
const { refreshPanel, batchEditNodes, openBatchMonitor, deleteSelection, batchEditLinks,
        batchLinkAgg, pushUndo, saveGraph, updateLegend, toast, editText, deleteText,
        editNode, editLink } = TopoApp.late;

function select(kind, id, opts) {
  const renderer = TopoApp.core.renderer;
  opts = opts || {};
  // renderer.select 会因 multi 切换/清空而修正最终选中（如 Ctrl 取消后 sel.id 可为 null）：
  // 以返回值为准同步 state.sel，否则详情卡片与 Delete 作用于「已取消选中」的元素
  const s = renderer.select(kind, id, opts);
  state.sel = s || { kind, id };
  renderSelCard();
  if (opts.center && id) {
    centerOn(kind, id);
  }
  refreshPanel();
}

function centerOn(kind, id) {
  const renderer = TopoApp.core.renderer;
  let x = 0, y = 0;
  if (kind === 'node') {
    const n = state.nodes.find(n => n.id === id);
    if (!n) return;
    x = n.x + n.w / 2; y = n.y + n.h / 2;
  } else {
    const l = state.links.find(l => l.id === id);
    if (!l) return;
    const na = state.nodes.find(n => n.id === l.a), nb = state.nodes.find(n => n.id === l.b);
    if (!na || !nb) return;
    x = (na.x + nb.x) / 2; y = (na.y + nb.y) / 2;
  }
  const r = $('#svg').getBoundingClientRect();
  renderer.setView({ x: r.width / 2 - x * renderer.zoom, y: r.height / 2 - y * renderer.zoom }, renderer.zoom);
  renderer.flash(kind, id);
}

function renderSelCard() {
  const renderer = TopoApp.core.renderer;
  const card = $('#selCard');
  const { kind, id } = state.sel;
  if (kind === 'node' && renderer.selIds.size > 1) {
    const ids = renderer.selectedNodes();
    card.classList.remove('hidden');
    card.innerHTML = `
      <div class="sc-head"><span class="sc-type">多选</span><span class="sc-title">已选 ${ids.length} 台设备</span></div>
      <div class="sc-row">拖动任意一台可整体移动；Delete 删除选中</div>
      <div class="sc-actions">
        <button class="tb" data-act="batch">批量编辑</button>
        <button class="tb" data-act="batchmon">批量监控…</button>
        <button class="tb danger" data-act="del">删除</button>
        <button class="tb" data-act="clear">取消选择</button>
      </div>`;
    card.querySelector('[data-act=batch]').onclick = () => batchEditNodes();
    card.querySelector('[data-act=batchmon]').onclick = () => openBatchMonitor();
    card.querySelector('[data-act=del]').onclick = () => deleteSelection();
    card.querySelector('[data-act=clear]').onclick = () => select(null, null);
    return;
  }
  if (kind === 'link' && renderer.selLinkIds.size > 1) {
    const ids = renderer.selectedLinks();
    card.classList.remove('hidden');
    card.innerHTML = `
      <div class="sc-head"><span class="sc-type">多选</span><span class="sc-title">已选 ${ids.length} 条连线</span></div>
      <div class="sc-row">Ctrl+点选切换；Delete 删除选中</div>
      <div class="sc-actions">
        <button class="tb" data-act="batch">批量编辑</button>
        <button class="tb" data-act="fault">${ids.every(id2 => state.downLinks.has(id2)) ? '批量恢复' : '批量标记故障'}</button>
        <button class="tb" data-act="agg">${ids.every(id2 => { const l = state.links.find(x => x.id === id2); return l && l.agg; }) ? '取消聚合' : '设为聚合组'}</button>
        <button class="tb danger" data-act="del">删除</button>
        <button class="tb" data-act="clear">取消选择</button>
      </div>`;
    card.querySelector('[data-act=batch]').onclick = () => batchEditLinks();
    card.querySelector('[data-act=agg]').onclick = () => batchLinkAgg(ids);
    card.querySelector('[data-act=fault]').onclick = () => {
      const down = !ids.every(id2 => state.downLinks.has(id2));
      pushUndo(); // 批量故障标记参与撤销
      for (const id2 of ids) { if (down) state.downLinks.add(id2); else state.downLinks.delete(id2); }
      renderer.setDownLinks(state.downLinks);
      saveGraph();
      updateLegend();
      toast(down ? '已批量标记 ' + ids.length + ' 条链路故障（红色虚线，路径分析绕行）' : '已批量恢复 ' + ids.length + ' 条链路');
      renderSelCard();
    };
    card.querySelector('[data-act=del]').onclick = () => deleteSelection();
    card.querySelector('[data-act=clear]').onclick = () => select(null, null);
    return;
  }
  if (kind === 'text') {
    const t = state.texts.find(x => x.id === id);
    if (!t) { card.classList.add('hidden'); return; }
    card.classList.remove('hidden');
    const first = (t.text || '').split('\n')[0] || '';
    card.innerHTML = `
      <div class="sc-head"><span class="sc-type" style="background:var(--accent)">文本框</span><span class="sc-title">${U.escHtml(first.slice(0, 18))}</span></div>
      <div class="sc-row">${U.escHtml(t.font)} · ${t.size}px${t.bold ? ' · 粗体' : ''}${t.italic ? ' · 斜体' : ''}${t.bg ? ' · 有背景' : ''}</div>
      <div class="sc-actions">
        <button class="tb" data-act="edit">编辑</button>
        <button class="tb danger" data-act="del">删除</button>
        <button class="tb" data-act="clear">取消选择</button>
      </div>`;
    card.querySelector('[data-act=edit]').onclick = () => editText(id);
    card.querySelector('[data-act=del]').onclick = () => deleteText(id);
    card.querySelector('[data-act=clear]').onclick = () => select(null, null);
    return;
  }
  if (!id) { card.classList.add('hidden'); return; }
  let html = '';
  if (kind === 'node') {
    const n = state.nodes.find(x => x.id === id);
    if (!n) { card.classList.add('hidden'); return; }
    const t = U.getType(n.type);
    const cnt = state.links.filter(l => l.a === id || l.b === id).length;
    html = `<div class="sc-head"><span class="sc-type" style="background:${t.c1}">${U.escHtml(t.label)}</span>
      <span class="sc-title">${U.escHtml(n.name)}</span></div>
      <div class="sc-row">接口数量：<b>${cnt}</b> 条连线</div>
      ${U.nodeMgmts(n).length ? `<div class="sc-row">管理地址：<b>${U.escHtml(U.nodeMgmts(n).join('、'))}</b></div>` : ''}
      ${n.web ? `<div class="sc-row">管理Web页：<b>${U.escHtml(n.web)}</b></div>` : ''}
      ${n.note ? `<div class="sc-row">备注：<b>${U.escHtml(n.note)}</b></div>` : ''}
      ${state.monitorStatus[id] ? `<div class="sc-row">后台监控：<b>${U.escHtml(state.monitorStatus[id].text || state.monitorStatus[id].state)}</b></div>` : ''}
      <div class="sc-actions">
        <button class="tb" data-act="edit">编辑</button>
        <button class="tb" data-act="locate">定位</button>
        <button class="tb danger" data-act="del">删除</button>
      </div>`;
  } else {
    const l = state.links.find(x => x.id === id);
    if (!l) { card.classList.add('hidden'); return; }
    const na = state.nodes.find(n => n.id === l.a), nb = state.nodes.find(n => n.id === l.b);
    const row = (nm, ifn, ip) => `<div class="sc-row">${U.escHtml(nm)} <b>${U.escHtml(ifn || '—')}</b> ${U.escHtml(ip || '')}</div>`;
    html = `<div class="sc-head"><span class="sc-type" style="background:#64748b">连线</span>
      <span class="sc-title">${U.escHtml(na ? na.name : '?')} ⇄ ${U.escHtml(nb ? nb.name : '?')}</span></div>
      ${row(na ? na.name : '', l.aIf, l.aIp)}
      ${row(nb ? nb.name : '', l.bIf, l.bIp)}
      ${l.agg ? `<div class="sc-row">链路聚合：<b>${U.escHtml(l.agg)}</b></div>` : ''}
      ${l.bw ? `<div class="sc-row">带宽：<b>${U.escHtml(U.formatBw(l.bw))}</b></div>` : ''}
      ${l.note ? `<div class="sc-row">备注：<b>${U.escHtml(l.note)}</b></div>` : ''}
      <div class="sc-actions">
        <button class="tb" data-act="edit">编辑</button>
        <button class="tb" data-act="agg">${l.agg ? '取消聚合' : '与平行链路聚合'}</button>
        <button class="tb danger" data-act="del">删除</button>
      </div>`;
  }
  card.innerHTML = html;
  card.classList.remove('hidden');
  card.querySelector('[data-act=edit]').onclick = () => kind === 'node' ? editNode(id) : editLink(id);
  const aggBtn = card.querySelector('[data-act=agg]');
  if (aggBtn) aggBtn.onclick = () => {
    const l = state.links.find(x => x.id === id);
    if (!l) return;
    if (l.agg) { batchLinkAgg([id]); return; }
    // 与同对设备的其他平行链路一键成组：预填全部平行链路，弹窗输入聚合组名
    const keyOf = (x) => x.a < x.b ? x.a + '|' + x.b : x.b + '|' + x.a;
    const peers = state.links.filter(x => keyOf(x) === keyOf(l));
    batchLinkAgg(peers.map(x => x.id));
  };
  const loc = card.querySelector('[data-act=locate]');
  if (loc) loc.onclick = () => centerOn('node', id);
  card.querySelector('[data-act=del]').onclick = () => deleteSelection();
}

TopoApp.features.selection = { select, centerOn, renderSelCard };
// 同时登记到晚绑定公共表：供其他已抽出模块（如 app-history 的 restore）调用
Object.assign(TopoApp.fns, { select, centerOn, renderSelCard });
})();
