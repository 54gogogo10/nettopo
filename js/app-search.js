// @ts-check
/* ============================================================
 * NetTopo app-search.js —— 画布快速搜索（Ctrl+F）与全局命令面板（Ctrl+K）
 * 阶段 2 从 app.js 抽出；依赖 app-core.js 的共享状态与晚绑定桥。
 * ============================================================ */
(function () {
'use strict';
const { U, $, T, state } = TopoApp.core;
const { toast, select, undo, redo, toggleTheme, openHelp, addSheet, togglePanel } = TopoApp.late;

/* ================= 画布快速搜索（Ctrl+F） ================= */
let qsMatches = [];   // 当前匹配结果 [{kind, id, title, sub}]
let qsIdx = -1;       // 当前定位序号（Enter 循环下一个）
function openQuickSearch() {
  $('#quickSearch').classList.remove('hidden');
  const inp = $('#qsInput');
  // 记忆上次关键词并立即出结果（无记忆时空表）：反复按前缀搜同一批设备不用重输；全选便于直接覆盖
  inp.value = qsLastQuery || '';
  qsMatches = qsLastQuery ? U.searchTopology(state.nodes, state.links, qsLastQuery, 20) : [];
  qsIdx = -1;
  $('#qsCount').textContent = qsMatches.length ? qsMatches.length + ' 个匹配' : '';
  renderQsList();
  inp.focus();
  inp.select();
}
let qsLastQuery = ''; // 顶层记忆上次快速搜索关键词（input 回调与 openQuickSearch 共用）
function closeQuickSearch() { $('#quickSearch').classList.add('hidden'); }
function renderQsList() {
  const list = $('#qsList');
  if (!qsMatches.length) {
    list.innerHTML = $('#qsInput').value.trim() ? '<div class="qs-empty">没有匹配的设备或连线</div>' : '';
    $('#qsCount').textContent = '';
    return;
  }
  $('#qsCount').textContent = qsMatches.length + ' 个匹配';
  list.innerHTML = qsMatches.map((m, i) => `
    <div class="qs-item${i === qsIdx ? ' active' : ''}" data-i="${i}">
      <span class="qs-kind">${m.kind === 'node' ? '设备' : '连线'}</span>
      <span class="qs-t">${U.escHtml(m.title || '')}</span>
      <span class="qs-s">${U.escHtml(m.sub || '')}</span>
    </div>`).join('');
}
function qsJump(i) {
  if (i < 0 || i >= qsMatches.length) return;
  qsIdx = i;
  const m = qsMatches[i];
  select(m.kind, m.id, { center: true }); // 选中 + 视图居中 + 金色脉冲
  renderQsList();
  const act = $('#qsList').querySelector('.qs-item.active');
  if (act) act.scrollIntoView({ block: 'nearest' });
}
function quickSearchNext(dir) {
  if (!qsMatches.length) return;
  qsJump(((qsIdx < 0 ? (dir > 0 ? -1 : 0) : qsIdx) + dir + qsMatches.length) % qsMatches.length);
}

/* ================= 全局命令面板（Ctrl+K） =================
 * 把工具栏菜单动作与拓扑实体（设备/连线）放进同一个检索框：
 * 输入即筛、↑↓ 选择、↵ 执行、Esc 关闭。菜单仍是单一事实来源（MENU_DEFS）。 */
let commandPaletteApi = null;
function openCommandPalette() { if (commandPaletteApi) commandPaletteApi.open(); }
function initCommandPalette(menuDefs) {
  let ov = null, input = null, listEl = null, rows = [], idx = -1;
  const label = (s) => U.escHtml(T(s));
  const flatten = () => {
    const out = [];
    const walk = (arr, menuLabel, groupLabel) => {
      for (const it of arr || []) {
        if (!it || it.sep || it.head) continue;
        if (it.sub) { walk(it.sub, menuLabel, it.label); continue; }
        if (typeof it.act !== 'function' || it.danger) continue;
        const active = !!it.active || /^\s*✓/.test(it.label);
        const text = T(it.label).replace(/^\s*✓\s*/, '');
        out.push({
          lb: text + (active ? ' ✓' : ''),
          grp: [T(menuLabel), groupLabel ? T(groupLabel) : ''].filter(Boolean).join(' › '),
          ic: it.ic || 'grid',
          act: it.act
        });
      }
    };
    for (const m of menuDefs) walk(m.items(), m.label, '');
    return out;
  };
  const extras = () => [
    { lb: T('撤销'), grp: T('通用'), ic: 'undo', act: undo, kw: 'undo ctrl+z' },
    { lb: T('重做'), grp: T('通用'), ic: 'redo', act: redo, kw: 'redo ctrl+y' },
    { lb: T('切换明暗主题'), grp: T('通用'), ic: 'moon', act: toggleTheme },
    { lb: T('界面语言…'), grp: T('通用'), ic: 'web', act: () => $('#btnLang').click() },
    { lb: T('使用帮助'), grp: T('通用'), ic: 'help', act: openHelp },
    { lb: T('新建图纸页'), grp: T('通用'), ic: 'fileplus', act: addSheet },
    { lb: T('画布快速搜索（Ctrl+F）'), grp: T('通用'), ic: 'search', act: openQuickSearch },
    { lb: T('筛选设备面板…'), grp: T('通用'), ic: 'search', act: () => { const i = $('#searchInput'); if (i) { i.focus(); i.select(); } } },
    { lb: T('收起/展开设备面板'), grp: T('通用'), ic: 'panel', act: togglePanel }
  ];
  const allCommands = () => {
    const list = extras();
    for (const c of flatten()) {
      if (!list.some(x => x.lb === c.lb && x.grp === c.grp)) list.push(c);
    }
    return list;
  };
  const score = (c, q) => {
    if (!q) return 1;
    const lb = c.lb.toLowerCase(), grp = c.grp.toLowerCase();
    if (lb.startsWith(q)) return 100;
    if (lb.includes(q)) return 60;
    if (grp.includes(q)) return 30;
    return 0;
  };
  const topologyRows = (q) => {
    if (!q) return [];
    return U.searchTopology(state.nodes, state.links, q, 6).map(m => ({
      lb: m.title || '', grp: T(m.kind === 'node' ? '设备' : '连线') + (m.sub ? ' · ' + m.sub : ''),
      ic: m.kind === 'node' ? 'node' : 'link',
      act: () => select(m.kind, m.id, { center: true })
    }));
  };
  const close = () => {
    if (!ov) return;
    const el = ov; ov = null; input = null; listEl = null; rows = []; idx = -1;
    el.remove();
  };
  const run = (i) => {
    const it = rows[i];
    if (!it) return;
    close();
    try { it.act(); } catch (e) { toast('执行失败：' + ((e && e.message) || e), 'error'); }
  };
  const updateSel = () => {
    if (!listEl) return;
    listEl.querySelectorAll('.cp-row.sel').forEach(el => el.classList.remove('sel'));
    if (idx < 0 || !rows[idx]) { input.removeAttribute('aria-activedescendant'); return; }
    const el = listEl.querySelector('[data-i="' + idx + '"]');
    if (!el) return;
    listEl.querySelectorAll('.cp-row').forEach(x => x.setAttribute('aria-selected', x === el ? 'true' : 'false'));
    el.classList.add('sel');
    input.setAttribute('aria-activedescendant', el.id);
    el.scrollIntoView({ block: 'nearest' });
  };
  const render = () => {
    if (!listEl) return;
    const q = input.value.trim().toLowerCase();
    let cmds = allCommands().filter(c => score(c, q) > 0);
    if (q) cmds.sort((a, b) => score(b, q) - score(a, q) || a.lb.length - b.lb.length);
    cmds = cmds.slice(0, 50);
    const devs = topologyRows(q);
    rows = cmds.concat(devs);
    idx = rows.length ? 0 : -1;
    if (!rows.length) {
      listEl.innerHTML = '<div class="cp-empty">' + U.escHtml(T('没有匹配的功能或设备')) + '</div>';
      input.removeAttribute('aria-activedescendant');
      return;
    }
    let html = '', n = 0;
    if (cmds.length) {
      html += '<div class="cp-sec">' + label('功能') + '</div>';
      html += cmds.map(c => {
        const i = n++;
        return '<div class="cp-row" id="cpOpt' + i + '" data-i="' + i + '" role="option" aria-selected="false">' +
          '<i class="ic" data-ic="' + c.ic + '"></i><span class="cp-lb">' + U.escHtml(c.lb) + '</span><span class="cp-grp">' + U.escHtml(c.grp) + '</span></div>';
      }).join('');
    }
    if (devs.length) {
      html += '<div class="cp-sec">' + label('设备与连线') + '</div>';
      html += devs.map(c => {
        const i = n++;
        return '<div class="cp-row" id="cpOpt' + i + '" data-i="' + i + '" role="option" aria-selected="false">' +
          '<i class="ic" data-ic="' + c.ic + '"></i><span class="cp-lb">' + U.escHtml(c.lb) + '</span><span class="cp-grp">' + U.escHtml(c.grp) + '</span></div>';
      }).join('');
    }
    listEl.innerHTML = html;
    U.fillIcons();
    updateSel();
  };
  const open = () => {
    if (ov) return;
    const root = $('#modalRoot');
    ov = document.createElement('div');
    ov.className = 'overlay cp-overlay';
    ov.innerHTML = `
      <div class="cmd-palette" role="dialog" aria-label="${U.escHtml(T('命令面板'))}">
        <div class="cp-head">
          <i class="ic" data-ic="search"></i>
          <input id="cpInput" type="text" autocomplete="off" spellcheck="false" role="combobox" aria-expanded="true" aria-controls="cpList" aria-autocomplete="list" placeholder="${U.escHtml(T('搜索功能、设备、接口、IP…'))}"/>
          <button type="button" class="cp-close" id="cpClose" title="${U.escHtml(T('关闭'))}"><i class="ic" data-ic="close"></i></button>
        </div>
        <div class="cp-list" id="cpList" role="listbox" aria-label="${U.escHtml(T('命令结果'))}"></div>
        <div class="cp-foot"><span>${U.escHtml(T('↑↓ 选择 · ↵ 执行 · Esc 关闭'))}</span><span>Ctrl+K</span></div>
      </div>`;
    root.appendChild(ov);
    input = ov.querySelector('#cpInput');
    listEl = ov.querySelector('#cpList');
    U.fillIcons();
    input.addEventListener('input', render);
    input.addEventListener('keydown', (e) => {
      if (e.isComposing || e.keyCode === 229) return; // 中文输入法组合中，回车用于上屏而不是执行
      if (e.key === 'ArrowDown') { e.preventDefault(); e.stopPropagation(); if (rows.length) { idx = (idx + 1) % rows.length; updateSel(); } }
      else if (e.key === 'ArrowUp') { e.preventDefault(); e.stopPropagation(); if (rows.length) { idx = (idx - 1 + rows.length) % rows.length; updateSel(); } }
      else if (e.key === 'Enter') { e.preventDefault(); e.stopPropagation(); run(idx); }
      else if (e.key === 'Escape') { e.preventDefault(); e.stopPropagation(); close(); }
    });
    listEl.addEventListener('mousemove', (e) => {
      const row = e.target.closest && e.target.closest('.cp-row');
      if (!row) return;
      const i = Number(row.dataset.i);
      if (i !== idx) { idx = i; updateSel(); }
    });
    listEl.addEventListener('click', (e) => {
      const row = e.target.closest && e.target.closest('.cp-row');
      if (row) run(Number(row.dataset.i));
    });
    ov.querySelector('#cpClose').onclick = close;
    ov.addEventListener('keydown', (e) => { if (e.key === 'Escape') { e.stopPropagation(); close(); } });
    ov.addEventListener('pointerdown', (e) => { if (e.target === ov) close(); });
    render();
    input.focus();
  };
  commandPaletteApi = { open, close };
}

/** 输入即搜：更新匹配并重绘（供 app.js 的事件接线调用，避免跨模块直接读写模块内状态） */
function qsInputChanged() {
  const v = $('#qsInput').value;
  qsMatches = U.searchTopology(state.nodes, state.links, v, 20);
  qsLastQuery = v;
  qsIdx = -1;
  renderQsList();
}

TopoApp.features.search = { openQuickSearch, closeQuickSearch, renderQsList, qsJump, quickSearchNext, qsInputChanged, openCommandPalette, initCommandPalette };
Object.assign(TopoApp.fns, TopoApp.features.search);
})();
