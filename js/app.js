/* ============================================================
 * NetTopo app.js —— 应用主逻辑
 * ============================================================ */
(function () {
'use strict';
const U = TopoUtil, M = TopoModel, Layout = TopoLayout;
const $ = U.$, $$ = U.$$;
// 界面语言（js/i18n.js）：t() 按当前语言翻译界面文案，未命中回落中文原文
const T = (s) => (globalThis.TopoI18n ? TopoI18n.t(s) : s);

/* localStorage 安全读取：浏览器禁用存储（隐私模式/沙箱）时 getItem 会抛异常，
 * 顶层状态初始化不能因此中断整个应用 */
const lsGet = (k, d) => { try { const v = localStorage.getItem(k); return v == null ? d : v; } catch (e) { return d; } };
/* 写入同口径兜底：浏览器禁用存储时 setItem 同样会抛，裸调用会把后续 close()/toast 全部短路 */
const lsSet = (k, v) => { try { localStorage.setItem(k, v); } catch (e) { /* 存储被禁：忽略 */ } };

/* ================= 状态 ================= */
const state = {
  nodes: [],
  links: [],
  sel: { kind: null, id: null },
  mode: 'normal',      // normal | link | place
  linkPick: null,      // 连线模式下已选中的源节点
  undoStack: [],
  redoStack: [],
  theme: lsGet('nettopo.theme', 'light'),
  uiZoom: Math.min(1.5, Math.max(0.8, Number(lsGet('nettopo.uiZoom', '1')) || 1)),
  search: '',
  tab: 'nodes',
  blank: false,   // 用户主动新建空白画布（无表格也能直接画）
  showLabels: lsGet('nettopo.showLabels', '1') !== '0',   // 链路标注显示开关
  hideTerminals: lsGet('nettopo.hideTerminals', '0') === '1', // 终端设备（pc）隐藏开关：画布聚焦网络层
  showSubnets: lsGet('nettopo.showSubnets', '0') === '1', // 子网分组显示开关
  planView: (function () { const v = lsGet('nettopo.planView', 'all'); return (v === 'plan' || v === 'actual') ? v : 'all'; })(), // 规划态视图：all | plan | actual
  orthoLinks: lsGet('nettopo.orthoLinks', '0') === '1',   // 直角（正交）布线开关
  subnetNames: {},  // 子网 -> 自定义名称（子网分组命名）
  downLinks: new Set(),  // 故障链路 id 集合（模拟断链，路径分析绕行）
  autoBackup: { on: lsGet('nettopo.autoBackup', '0') === '1', minutes: Number(lsGet('nettopo.autoBackupMin', '10') || 10), keep: Math.min(200, Math.max(1, Number(lsGet('nettopo.autoBackupKeep', '30') || 30) || 30)) },
  texts: [],  // 画布文本框（自定义字体样式）
  regions: [], // 区域分组容器（几何包含，双击编辑/拖动整体移动；随图纸保存）
  underlay: null, // 机房平面图底图（每张图纸一张；图片以 dataURL 存进工程文件，体积有硬上限）
  monitorCfg: {},   // 设备后台监控配置：nodeId -> {hosts:[{host,protocol,port,username,password,commands,onConnect,readOnly,...}],intervalSec,cmdDelayMs,enabled}
  monitorStatus: {}, // 设备后台监控运行状态：nodeId -> {state,text,since}（运行时态，不持久化）
  linkFlow: {},      // 链路流量叠加数据：nodeId -> {ts, ifs:[{n,oper,speed,in,out}]}（最新 ifTable 采样，运行时态）
  sheets: [],       // 多图纸：[{id,name,nodes,links,texts,pan,zoom}]；活动页数据即 state.nodes/links/texts 本体
  sheetIdx: 0,      // 当前活动页索引
  sheetSeq: 0       // 页 id 生成计数（跨保存持久，避免恢复后撞 id）
};
let layoutCancel = false;

U.loadCustomTypes(); // 恢复自定义设备类型
U.loadCustomCfgTemplates(); // 恢复自定义配置模板
U.loadDeviceFields();       // 恢复设备自定义字段定义（责任人/部门/资产编号/维保/机柜/U 位…）

const renderer = new TopoRender($('#svg'), {
  onDown(e, kind, id) {
    hideTooltip();
    if (state.mode === 'link' || state.mode === 'place') {
      e.preventDefault();
      handleModeClick(e, kind, id);
      return false;
    }
    if (kind === 'region') {
      // 区域不参与选中模型：只记录拖拽前快照（拖动结束若移动则入撤销栈）
      state._dragPre = snapshot();
      return true;
    }
    if (kind !== 'bg') select(kind, id, { center: false, multi: e.ctrlKey || e.metaKey, extend: e.shiftKey });
    // 记录拖拽前的状态，拖动结束时用于撤销（文本框与节点同样可拖动，均须有快照）
    state._dragPre = (kind === 'node' || kind === 'text') ? snapshot() : null;
    return true;
  },
  onBoxSelect(ids) {
    if (!ids.length) { select(null, null); return; }
    state.sel = { kind: 'node', id: ids[ids.length - 1] };
    renderSelCard();
    refreshPanel();
  },
  onDbl(kind, id) { kind === 'node' ? editNode(id) : (kind === 'region' ? editRegion(id) : (kind === 'text' ? editText(id) : editLink(id))); },
  onCtx(e, kind, id) { openCtx(e, kind, id); },
  onDrag() {},
  onDragEnd(id, moved) {
    if (moved && state._dragPre) pushUndo(state._dragPre); // 拖拽前快照
    state._dragPre = null;
    refreshPanel();
  },
  // 节点手动缩放（右下角手柄）：与拖动同口径走 _dragPre 快照撤销
  onNodeResizeStart(id) { state._dragPre = snapshot(); },
  onNodeResizeEnd(id, moved) {
    if (moved && state._dragPre) pushUndo(state._dragPre);
    state._dragPre = null;
    refreshPanel();
  },
  onBgClick() { if (state.mode === 'normal') select(null, null); },
  onHover(e, kind, id) { showTooltip(e, kind, id); },
  onHoverOut() { hideTooltip(); },
  onGroupRename(key, cur) {
    openModal({
      title: '子网分组命名',
      sub: '留空则恢复为网段名',
      fields: [{ name: 'name', label: '分组名称', value: state.subnetNames[key] || '', ph: '例如：核心区' }],
      submit: '确定',
      onSubmit: (v) => {
        pushUndo(); // 分组命名是图数据变更（snapshot 含 subnetNames），须可撤销
        if (!String(v.name).trim()) delete state.subnetNames[key];
        else state.subnetNames[key] = String(v.name).trim();
        renderer.setSubnetView(state.showSubnets, state.subnetNames);
        saveGraph();
      }
    });
  },
  onView(z) {
    $('#zVal').textContent = Math.round(z * 100) + '%';
    // 视图平移/缩放写独立的轻量键（几十字节）：此前走 saveGraph 会把整图（大规模时 MB 级）
    // 重新序列化落盘，每次平移/缩放手势结束都卡一下
    saveView();
  }
});
// 显示开关初始状态
renderer.showLabels = state.showLabels;
renderer.hideTerminals = state.hideTerminals;
renderer.showSubnets = state.showSubnets;
renderer.subnetNames = state.subnetNames;
renderer.planView = state.planView;
setupAutoBackup(); // 自动备份（若有配置）
loadCreds();       // 预热统一凭据库清单（各采集/下发面板首帧即可列出档案；失败静默，面板回落手工输入）

/* ================= 选中 ================= */
function select(kind, id, opts) {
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

/* ================= 撤销 / 重做 ================= */
function snapshot() {
  return {
    nodes: U.clone(state.nodes), links: U.clone(state.links), texts: U.clone(state.texts),
    regions: U.clone(state.regions),
    downLinks: [...state.downLinks], subnetNames: Object.assign({}, state.subnetNames),
    sheetIdx: state.sheetIdx
  };
}
function restore(s) {
  // 跨页撤销：必须先把「当前页」数据写回 sheets 再整体替换活动数据——顺序反了的话
  // sheetStash 会把他页快照写进当前页（两页数据同化，当前页原内容丢失）
  if (s.sheetIdx != null && s.sheetIdx !== state.sheetIdx && state.sheets[s.sheetIdx]) {
    sheetStash();
    state.sheetIdx = s.sheetIdx;
    refreshSheets();
    // 跨页撤销：底图跟随目标页（与 switchSheet 同口径）
    state.underlay = U.sanitizeUnderlay(state.sheets[state.sheetIdx].underlay);
    // 撤销栈同步换到目标页的栈（纵深防御：正常流程本页栈内快照不会走此分支，
    // 只有脏快照才会；不换栈的话后续编辑会写进 store 里原页的栈）
    const st2 = sheetUndoStore.get(state.sheetIdx) || { undo: [], redo: [] };
    state.undoStack = st2.undo; state.redoStack = st2.redo;
  }
  state.nodes = s.nodes; state.links = s.links; state.texts = s.texts || [];
  state.regions = s.regions || [];
  // 删除自定义类型随快照带回的类型定义副本（undo 时还原——否则节点 type 指向已删类型成悬空 key）；
  // 须在 setData 之前恢复：_buildDefs 只为现存类型生成渐变。副本同样走 sanitizeTypeData 白名单清洗
  if (s.customTypesUndo && Array.isArray(s.customTypesUndo.customTypes)) {
    const cleaned = U.sanitizeTypeData(s.customTypesUndo.overrides || {}, s.customTypesUndo.customTypes);
    U.typeOverrides = cleaned.overrides;
    U.customTypes = cleaned.customTypes;
    U.saveCustomTypes();
    U.saveTypeOverrides();
  }
  // 底图不参与撤销（导入/调整底图本身不入撤销栈，snapshot() 里也没有 underlay）：
  // 若按快照回填（sanitizeUnderlay(undefined) → null），任意一次 Ctrl+Z 都会清空当前页底图。
  // 同页撤销保持当前底图不动；跨页撤销已在上方跟随目标页取回。
  state.sel = { kind: null, id: null };
  if (state.sheets[state.sheetIdx]) { state.sheets[state.sheetIdx].nodes = state.nodes; state.sheets[state.sheetIdx].links = state.links; state.sheets[state.sheetIdx].texts = state.texts; state.sheets[state.sheetIdx].regions = state.regions; state.sheets[state.sheetIdx].underlay = state.underlay; }
  if (Array.isArray(s.downLinks)) { state.downLinks = new Set(s.downLinks); renderer.setDownLinks(state.downLinks); }
  if (s.subnetNames && typeof s.subnetNames === 'object') { state.subnetNames = s.subnetNames; renderer.subnetNames = s.subnetNames; }
  renderer.setSubnetView(state.showSubnets, state.subnetNames);
  renderer.setData(state.nodes, state.links, state.texts, state.regions);
  applyUnderlay();
  refreshAll();
  updateLegend();
  renderSelCard(); // 隐藏可能残留的选中卡
  // deleteNode/deleteNodes 随快照带走的监控配置（含加密口令）：撤销删除时一并放回
  if (s.monitorCfgUndo && s.monitorCfgUndo.cfg) {
    state.monitorCfg[s.monitorCfgUndo.id] = s.monitorCfgUndo.cfg;
    saveMonitorCfg().catch(() => {});
  }
  if (Array.isArray(s.monitorCfgUndoList)) {
    for (const it of s.monitorCfgUndoList) { if (it && it.cfg) state.monitorCfg[it.id] = it.cfg; }
    saveMonitorCfg().catch(() => {});
  }
  reconcileMonitors(); // 撤销/重做后对齐后台监控
  saveGraph(); // 立即落盘：正常退出有 beforeunload 兜底，但崩溃/被杀后重开会让已撤销的修改「复活」
}
function pushUndo(pre) {
  // 快照入栈：pre 为拖拽开始前捕获的状态；其余操作在变更前调用本函数
  state.undoStack.push(pre || snapshot());
  if (state.undoStack.length > 60) state.undoStack.shift();
  state.redoStack = [];
  updateUndoBtns();
  saveGraph(); // 任何修改都持久化
}
function undo() {
  abortNudgeMerge(); // 有未入栈的方向键微调时先结算：随后 pop 到的正是它，Ctrl+Z 直觉上就是撤销本次微调
  const s = state.undoStack.pop();
  if (!s) return;
  state.redoStack.push(snapshot());
  restore(s);
  updateUndoBtns();
}
function redo() {
  abortNudgeMerge(); // 同上：先结算微调快照，避免随后的 redoStack 清空把它连带丢掉
  const s = state.redoStack.pop();
  if (!s) return;
  state.undoStack.push(snapshot());
  restore(s);
  updateUndoBtns();
}
function updateUndoBtns() {
  $('#btnUndo').disabled = !state.undoStack.length;
  $('#btnRedo').disabled = !state.redoStack.length;
}

/* ================= 导入 ================= */
async function handleImport(file) {
  // 导入大小上限（20MB）：防超大 CSV/Excel 拖垮渲染线程（本地内存 DoS 纵深）
  if (file && typeof file.size === 'number' && file.size > 20 * 1024 * 1024) {
    toast('文件过大（超过 20MB），请拆分后导入');
    return;
  }
  const { name, buffer } = await U.readFile(file);
  const ext = (name.split('.').pop() || '').toLowerCase();
  let graph = null;
  if (ext === 'xlsx' || ext === 'xls') {
    if (!window.XLSX) { toast('未加载 Excel 解析库（需联网），请改用 CSV 文件'); return; }
    graph = M.xlsxToGraph(buffer);
    if (graph.truncated) toast('表格超出 5000 行或 64 列，超出部分已截断', 'warn');
  } else {
    graph = M.textToGraph(U.decodeBytes(buffer));
  }
  if (!graph.nodes.length) {
    toast('未识别到有效的连线数据：请确认表头包含「源设备 / 目标设备」列');
    return;
  }
  loadGraph(graph, `已导入 ${graph.nodes.length} 台设备、${graph.links.length} 条链路`);
}

async function loadGraph(graph, msg) {
  if (state.nodes.length && !(await confirmBox('导入将替换当前拓扑，是否继续？'))) return;
  layoutCancel = true;
  setMode('normal');
  // 与工程/备份路径（applyProjectData）一致：导入数据统一过 sanitizeGraph 清洗
  // （ID 白名单、名称限长、坐标钳制 ±1e6、字段截断），防恶意表格/超大坐标/超长字段
  const cleaned = U.sanitizeGraph(graph.nodes || [], graph.links || [], graph.texts || []);
  state.nodes = cleaned.nodes;
  state.links = cleaned.links;
  state.texts = cleaned.texts;
  state.regions = []; // 导入的表格无区域数据
  state.downLinks = new Set(); // 整体替换拓扑：故障标记一并重置（残留 id 指向已不存在的链路）
  renderer.setDownLinks(state.downLinks);
  state.sel = { kind: null, id: null };
  state.undoStack = []; // 初始状态无需撤销
  state.redoStack = [];
  state.blank = false; // 已导入/载入内容，回到常规模式
  updateUndoBtns();
  renderer.setData(state.nodes, state.links, state.texts, state.regions);
  refreshAll();
  if (msg) toast(msg);
  saveGraph();
  reconcileMonitors(); // 拓扑变更后对齐后台监控（停止已删除设备的监控、启动启用设备）
  // 全部节点带坐标才直接还原布局；部分带坐标时其余节点默认 (0,0) 会全部叠在原点，整体自动布局
  const hasPos = state.nodes.length > 0 && state.nodes.every(n => n.x || n.y);
  if (hasPos) {
    Layout.separateOverlaps(state.nodes); // 坐标本身有重叠（异常表格/老数据）时推开，不影响正常布局
    renderer.fit();
  } else autoLayout();
}

/* ================= 从邻居表导入（LLDP/CDP） =================
 * 粘贴 display lldp neighbor / show cdp neighbors 等命令输出，
 * 解析出「本端接口 ⇄ 对端设备 ⇄ 对端接口」并合并进当前拓扑（缺设备自动建、缺连线自动连）。
 * 桌面版可直接 SSH/Telnet 登录本端设备自动采集邻居表（runOneShot 一次性会话），无需手工粘贴。 */
/** 各厂家邻居表采集命令预设（首条多为关分页命令；auto 逐条尝试直到解析命中） */
const NB_COLLECT_CMDS = {
  auto: ['display lldp neighbor', 'display lldp neighbor-information', 'show lldp neighbors', 'show cdp neighbors'],
  huawei: ['screen-length 0 temporary', 'display lldp neighbor'],
  h3c: ['screen-length disable', 'display lldp neighbor-information'],
  cisco: ['terminal length 0', 'show lldp neighbors', 'show cdp neighbors'],
  ruijie: ['terminal length 0', 'show cdp neighbors', 'show lldp neighbors']
};
/** 设备 SSH/Telnet 凭据预填：优先取该设备监控配置里的连接参数（本机已有，明文在内存） */
function monitorCredOf(nodeId) {
  const rows = normalizeMonitorHosts(state.monitorCfg[nodeId]);
  return rows.find(x => x.protocol === 'ssh') || rows[0] || null;
}
/** 已信任主机指纹（TOFU）：与 Web Shell/监控同一份记录；采集前传入 expectFp 严格比对（变化即拒连）。
 *  非默认端口（≠22）键含端口后缀（与 ssh known_hosts 口径一致，同 IP 不同端口互不挤掉）；读取兼容旧版 host-only 键 */
function fpKeyOf(host, port) { return 'topoShellFp:' + host + (port && Number(port) !== 22 ? ':' + Number(port) : ''); }
function trustedFpOf(host, port) {
  try {
    const fp = localStorage.getItem(fpKeyOf(host, port)) || localStorage.getItem('topoShellFp:' + host);
    return (fp && fp.indexOf('SHA256:') === 0) ? fp : '';
  } catch (e) { return ''; }
}
function rememberTrustedFp(host, port, fp) {
  if (!host || !fp) return;
  try { localStorage.setItem(fpKeyOf(host, port), fp); } catch (e) { /* ignore */ }
}
function openNeighborImport(prefillText, presetLocalId) {
  if (!state.nodes.length) { toast('当前画布为空：请先添加或导入本端设备'); return; }
  const canCollect = !!(window.topoShell && window.topoShell.runOneShot);
  const rootNode = $('#modalRoot');
  const ov = document.createElement('div');
  ov.className = 'overlay';
  const nodesSorted = [...state.nodes].sort((a, b) => String(a.name).localeCompare(String(b.name), 'zh'));
  const selId = presetLocalId || (state.sel && state.sel.kind === 'node' ? state.sel.id : '');
  ov.innerHTML = `
    <div class="modal" role="dialog" style="width:760px;height:80vh;display:flex;flex-direction:column">
      <h3>从邻居表导入拓扑（LLDP / CDP）</h3>
      <div class="m-sub">在设备上执行 <b>display lldp neighbor</b>（华为/H3C）或 <b>show cdp neighbors</b>（思科），把输出原样粘贴到下方；桌面版也可直接<b>从设备采集</b>（自动登录执行命令并解析，分页提示自动翻页）。纯本机解析，不上传。</div>
      <div class="frow" style="display:flex;gap:10px;align-items:flex-end">
        <div class="frow" style="flex:1;margin-bottom:0"><label>本端设备（粘贴/采集的是该设备的邻居表）</label>
          <select id="nbLocal">${nodesSorted.map(n => `<option value="${U.escHtml(n.id)}"${n.id === selId ? ' selected' : ''}>${U.escHtml(n.name)}</option>`).join('')}</select>
        </div>
        <label style="display:flex;align-items:center;gap:5px;margin:0 0 4px" title="解析结果中对端接口为空时也创建连线（对端接口留空，之后可手动补）"><input id="nbNewIf" type="checkbox" checked/>对端接口未识别也创建连线</label>
        <button type="button" class="tb" id="nbParse"><i class="ic" data-ic="search"></i>解析预览</button>
      </div>
      <div class="frow" style="display:flex;gap:8px;align-items:flex-end;flex-wrap:wrap;border-top:1px dashed var(--border);padding-top:8px">
        <button type="button" class="tb" id="nbCollect" ${canCollect ? '' : 'disabled title="需要桌面版（Electron）环境"'}><i class="ic" data-ic="terminal"></i>从设备采集</button>
        <div class="frow" style="margin:0"><label>协议</label><select id="nbProto"><option value="ssh">SSH</option><option value="telnet">Telnet</option></select></div>
        <div class="frow" style="margin:0"><label>地址</label><input id="nbHost" type="text" style="width:120px" spellcheck="false" autocomplete="off"/></div>
        <div class="frow" style="margin:0"><label>端口</label><input id="nbPort" type="number" style="width:60px" value="22"/></div>
        ${credPickerHtml('nb', credCache || [])}
        <div class="frow" style="margin:0"><label>厂家</label>
          <select id="nbVendor"><option value="auto">自动尝试</option><option value="huawei">华为 VRP</option><option value="h3c">H3C Comware</option><option value="cisco">思科 IOS</option><option value="ruijie">锐捷</option></select>
        </div>
        <label style="display:flex;align-items:center;gap:5px;margin:0 0 4px" title="老设备中文环境输出为 GBK 时勾选"><input id="nbGbk" type="checkbox"/>GBK 输出</label>
      </div>
      <div class="frow"><textarea id="nbText" rows="8" spellcheck="false" style="font-family:Consolas,monospace;font-size:12px" placeholder="<SW1>display lldp neighbor brief&#10;Local Intf     Neighbor Dev     Neighbor Intf&#10;GE0/0/1        SW2              GE0/0/24&#10;...">${U.escHtml(String(prefillText || ''))}</textarea></div>
      <div id="nbPrev" style="flex:1;overflow:auto;border-top:1px solid var(--border);padding-top:8px;min-height:120px"><div class="bk-empty">粘贴输出后点「解析预览」，或填写连接参数后「从设备采集」。</div></div>
      <div class="m-actions">
        <button type="button" class="tb" data-act="cancel">关闭</button>
        <button type="button" class="tb primary" id="nbGo" disabled>导入拓扑</button>
      </div>
    </div>`;
  rootNode.appendChild(ov);
  ov.tabIndex = -1; ov.focus();
  const close = () => ov.remove();
  ov.addEventListener('pointerdown', (e) => { if (e.target === ov) close(); });
  ov.addEventListener('keydown', (e) => { if (e.key === 'Escape') { e.stopPropagation(); close(); } });
  const nbCred = bindCredPicker(ov, 'nb');
  hydrateCredPickers(ov);
  let parsed = null;
  const prevEl = ov.querySelector('#nbPrev');
  const goBtn = ov.querySelector('#nbGo');
  ov.querySelector('[data-act=cancel]').onclick = close;
  /** 解析预览：采集完成与手工点击共用 */
  const parseAndPreview = () => {
    const r = U.parseNeighbors(ov.querySelector('#nbText').value);
    parsed = r.ok ? r : null;
    goBtn.disabled = !r.ok;
    if (!r.ok) {
      prevEl.innerHTML = '<div class="bk-empty">' + U.escHtml(r.error || '未识别到邻居表') + '</div>';
      return;
    }
    const fmtName = { 'cdp-table': '思科 CDP 邻居表', 'lldp-table': 'LLDP 简表', 'key-value': 'LLDP/CDP 详细块' }[r.format] || r.format;
    const rows = r.entries.slice(0, 200).map(e =>
      `<tr><td>${U.escHtml(e.localIf)}</td><td>${U.escHtml(e.peer)}</td><td>${U.escHtml(e.peerIf || '（未识别）')}</td></tr>`).join('');
    prevEl.innerHTML = `<div class="comp-total">识别为「${U.escHtml(fmtName)}」，共 <b>${r.entries.length}</b> 条邻居关系${r.entries.length > 200 ? '（预览前 200 条）' : ''}</div>
      <table class="nb-table"><tr><th>本端接口</th><th>对端设备</th><th>对端接口</th></tr>${rows}</table>`;
  };
  ov.querySelector('#nbParse').onclick = parseAndPreview;
  // 本端设备切换：预填该设备监控配置的连接参数（无则用管理地址）
  const fillCred = () => {
    const node = state.nodes.find(n => n.id === ov.querySelector('#nbLocal').value);
    if (!node) return;
    const cred = monitorCredOf(node.id);
    ov.querySelector('#nbProto').value = cred ? cred.protocol : 'ssh';
    ov.querySelector('#nbHost').value = cred ? cred.host : (U.nodeMgmts(node)[0] || '');
    ov.querySelector('#nbPort').value = (cred && cred.port) ? cred.port : (ov.querySelector('#nbProto').value === 'telnet' ? 23 : 22);
    ov.querySelector('#nbUser').value = cred ? cred.username : 'admin';
    ov.querySelector('#nbPass').value = cred ? (cred.password || '') : '';
  };
  ov.querySelector('#nbLocal').addEventListener('change', fillCred);
  fillCred();
  ov.querySelector('#nbProto').addEventListener('change', () => {
    ov.querySelector('#nbPort').value = ov.querySelector('#nbProto').value === 'telnet' ? 23 : 22;
  });
  // 从设备采集：一次性会话执行厂家预设命令，输出回填后自动解析预览
  ov.querySelector('#nbCollect').onclick = async () => {
    if (!canCollect) { toast('从设备采集需要桌面版（Electron）环境'); return; }
    const host = ov.querySelector('#nbHost').value.trim();
    if (!host) { toast('请填写设备管理地址'); return; }
    const node = state.nodes.find(n => n.id === ov.querySelector('#nbLocal').value);
    const btn = ov.querySelector('#nbCollect');
    btn.disabled = true;
    prevEl.innerHTML = '<div class="bk-empty">连接中…（首次连接自动信任主机指纹；命令执行约数秒）</div>';
    const vendor = ov.querySelector('#nbVendor').value;
    try {
      const cpNb = nbCred.patch();
      const params = {
        host,
        encoding: ov.querySelector('#nbGbk').checked ? 'gbk' : 'utf8',
        commands: NB_COLLECT_CMDS[vendor] || NB_COLLECT_CMDS.auto
      };
      // 选了凭据库档案：协议/端口以档案为准（主进程解析后补齐）；手填路径仍用面板上的协议与端口
      if (!cpNb.credId) { params.protocol = ov.querySelector('#nbProto').value; params.port = ov.querySelector('#nbPort').value; }
      Object.assign(params, cpNb);
      params.expectFp = trustedFpOf(host, params.port || ov.querySelector('#nbPort').value);
      const r = await window.topoShell.runOneShot(params);
      if (r.fingerprint && r.fingerprint.fp) rememberTrustedFp(r.fingerprint.host || host, r.fingerprint.port || ov.querySelector('#nbPort').value, r.fingerprint.fp);
      const text = (r.outputs || []).map(o => o.text).filter(t => t && t.trim()).join('\n');
      if (text) ov.querySelector('#nbText').value = text;
      const errs = (r.errors || []).filter(Boolean);
      const head = r.ok ? '<div class="comp-total">已从 <b>' + U.escHtml(host) + '</b> 采集 ' + (r.outputs || []).length + ' 条命令输出</div>'
        : '<div class="ipam-conflict">采集失败：' + U.escHtml(r.error || '未知') + (text ? '（已捕获部分输出）' : '') + '</div>';
      prevEl.innerHTML = head + '<pre style="white-space:pre-wrap;font:11.5px/1.6 Consolas,monospace;max-height:160px;overflow:auto">' + U.escHtml(text || '（无输出）') + '</pre>';
      if (errs.length) prevEl.innerHTML += '<div class="bk-empty">' + U.escHtml(errs.join('；')) + '</div>';
      if (text) parseAndPreview();
      else if (node && !r.ok) prevEl.innerHTML += '<div class="bk-empty">提示：请核对地址/账号/密码与厂家命令预设，或登录设备手工粘贴输出。</div>';
    } catch (e) {
      prevEl.innerHTML = '<div class="ipam-conflict">采集异常：' + U.escHtml(String((e && e.message) || e)) + '</div>';
    }
    btn.disabled = false;
  };
  goBtn.onclick = () => {
    if (!parsed || !parsed.entries.length) { toast('请先解析预览邻居表'); return; }
    const localId = ov.querySelector('#nbLocal').value;
    const localNode = state.nodes.find(n => n.id === localId);
    if (!localNode) { toast('本端设备不存在'); return; }
    pushUndo();
    const r = U.applyNeighbors(state.nodes, state.links, localId, parsed.entries, { allowMissingPeerIf: ov.querySelector('#nbNewIf').checked });
    if (!r.ok) { toast(r.error || '导入失败'); return; }
    // 统一过清洗（新建节点的字段口径与工程恢复一致），再推开与现有设备重叠的新节点
    const cleaned = U.sanitizeGraph(state.nodes, state.links, state.texts);
    state.nodes = cleaned.nodes; state.links = cleaned.links; state.texts = cleaned.texts;
    Layout.separateOverlaps(state.nodes);
    renderer.setData(state.nodes, state.links, state.texts, state.regions);
    refreshAll();
    saveGraph();
    close();
    const parts = [];
    if (r.addedNodes) parts.push('新建 ' + r.addedNodes + ' 台设备');
    if (r.addedLinks) parts.push('新增 ' + r.addedLinks + ' 条连线');
    if (r.updatedLinks) parts.push('回填 ' + r.updatedLinks + ' 条连线的接口');
    toast(`已从邻居表导入（${localNode.name}）：${parts.length ? parts.join('，') : '无变化'}` + (r.skipped ? `，跳过 ${r.skipped} 条重复/无效` : ''));
  };
  setTimeout(() => { if (document.body.contains(ov)) ov.querySelector('#nbText').focus(); }, 250);
}

/* ================= 统一凭据库（监控 ▾ 服务与凭据 ▸ 凭据库…） =================
 * 设备访问凭据集中在一处维护，各采集/下发面板改为「优先选档案、必要时手填」。
 * 机密语义：选中档案时只把 id（credId）交给主进程解析，口令明文不回渲染层；手填账号仍是渲染层内存态。
 * credCache 只缓存清单元数据（hasPassword / hasKey 布尔，不含任何机密），增删改后 loadCreds(true) 刷新。 */
let credCache = null;
async function loadCreds(force) {
  if (!(window.topoCred && window.topoCred.list)) return [];
  if (credCache && !force) return credCache;
  try {
    const r = await window.topoCred.list();
    credCache = (r && r.ok && Array.isArray(r.items)) ? r.items : [];
  } catch (e) { credCache = []; }
  return credCache;
}
const CRED_VENDORS = [['', '不限（不参与自动匹配）'], ['huawei', '华为 VRP'], ['h3c', 'H3C Comware'], ['cisco', '思科 IOS'], ['ruijie', '锐捷'], ['linux', 'Linux']];
function credVendorLabel(k) { const f = CRED_VENDORS.find(v => v[0] === String(k || '')); return f ? f[1] : String(k || ''); }
/** 下拉里的档案摘要：账号 / 协议端口 / 有无口令 / 有无前置命令——选之前就能确认是哪一条 */
function credOptionLabel(e) {
  const bits = [e.username || '无账号'];
  if (e.protocol === 'telnet') bits.push('Telnet' + (e.port && e.port !== 23 ? ':' + e.port : ''));
  if (!e.hasPassword) bits.push('无口令');
  if (e.preCmd) bits.push('前置命令');
  return e.name + '（' + bits.join(' · ') + '）';
}
/** 下拉选项（含「手工输入」空项）：面板自定义紧凑布局时复用 */
function credOptionsHtml(list, selected) {
  const items = Array.isArray(list) ? list : [];
  const sel = items.some(e => e.id === selected) ? String(selected) : '';
  return ['<option value="">手工输入</option>'].concat(items.map(e =>
    `<option value="${U.escHtml(e.id)}"${e.id === sel ? ' selected' : ''}>${U.escHtml(credOptionLabel(e))}</option>`)).join('');
}
/** 凭据选择器 HTML：档案下拉 + 手填账号/口令（选中档案时手填行自动隐藏）。
 *  pfx 为元素 id 前缀（如 mt → #mtCred/#mtUser/#mtPass），data-cred-manual 按前缀精确归属 */
function credPickerHtml(pfx, list, opts) {
  const o = opts || {};
  const defU = o.userDefault == null ? 'admin' : o.userDefault;
  return `<div class="frow" style="margin:0"><label>凭据库</label><select id="${pfx}Cred" style="max-width:210px" title="凭据库档案（监控 ▾ 服务与凭据 ▸ 凭据库… 维护）：只把档案标识交给主进程解析，口令不回界面">${credOptionsHtml(list, o.selected)}</select></div>`
    + `<div class="frow" style="margin:0" data-cred-manual="${pfx}"><label>${U.escHtml(o.userLabel || '账号')}</label><input id="${pfx}User" type="text" style="width:${o.userWidth || 90}px" value="${U.escHtml(defU)}" spellcheck="false" autocomplete="off"/></div>`
    + `<div class="frow" style="margin:0" data-cred-manual="${pfx}"><label>${U.escHtml(o.passLabel || '密码')}</label><input id="${pfx}Pass" type="password" style="width:${o.passWidth || 100}px" autocomplete="new-password"/></div>`;
}
/** 接线凭据选择器：返回 {patch(), any()}。
 *  patch() 可直接展开进 runOneShot / deploy 参数：选了档案给 {credId}，否则给手填账号口令。 */
function bindCredPicker(ov, pfx) {
  const selEl = ov.querySelector('#' + pfx + 'Cred');
  const userEl = ov.querySelector('#' + pfx + 'User');
  const passEl = ov.querySelector('#' + pfx + 'Pass');
  const manual = Array.prototype.slice.call(ov.querySelectorAll('[data-cred-manual="' + pfx + '"]'));
  const sync = () => { const has = !!(selEl && selEl.value); for (const el of manual) el.style.display = has ? 'none' : ''; };
  if (selEl) selEl.addEventListener('change', sync);
  sync();
  return {
    patch() {
      if (selEl && selEl.value) return { credId: selEl.value };
      return { username: userEl ? userEl.value.trim() : '', password: passEl ? passEl.value : '' };
    },
    /** 是否配置了任何回退凭据（沿用既有「两项都空则跳过该设备」的语义） */
    any() { return !!((selEl && selEl.value) || (userEl && userEl.value.trim()) || (passEl && passEl.value)); }
  };
}
/** 凭据池选择器（拓扑自动发现要多组凭据按顺序试）：多选档案 + 手填行。
 *  返回 {ids(), lines()}：ids 供逐条解析，lines 为手填的「账号 密码」行 */
function credPoolHtml(pfx, list, opts) {
  const o = opts || {};
  const items = Array.isArray(list) ? list : [];
  const selHtml = items.map(e => `<option value="${U.escHtml(e.id)}">${U.escHtml(credOptionLabel(e))}</option>`).join('');
  return `<div class="m-sub" style="margin:0 0 2px">备用凭据池（<b>凭据库档案</b>可多选，按列表顺序尝试；下方手填行排在档案之后）</div>`
    + `<select id="${pfx}Creds" multiple size="4" style="width:100%;font-size:12px" title="Ctrl / Shift 多选；顺序即尝试顺序（档案内部顺序）">${selHtml}</select>`
    + `<textarea id="${pfx}Lines" spellcheck="false" style="width:100%;height:${o.linesHeight || 46}px;margin-top:4px;font-family:ui-monospace,Consolas,monospace;font-size:12px" placeholder="手工补一组：admin Admin@123"></textarea>`;
}
function bindCredPool(ov, pfx) {
  const selEl = ov.querySelector('#' + pfx + 'Creds');
  const linesEl = ov.querySelector('#' + pfx + 'Lines');
  return {
    ids() { return selEl ? Array.prototype.slice.call(selEl.selectedOptions).map(o => o.value).filter(Boolean) : []; },
    lines() { return linesEl ? linesEl.value : ''; }
  };
}
/** 面板打开后异步补全凭据下拉：首帧用缓存渲染，缓存冷（刚启动）时这里再填一次。
 *  选择值由 bindCredPicker 在提交时刻读取，补全不会丢用户已选内容 */
async function hydrateCredPickers(ov) {
  const list = await loadCreds();
  if (!list.length || !document.body.contains(ov)) return;
  const optHtml = (e) => `<option value="${U.escHtml(e.id)}">${U.escHtml(credOptionLabel(e))}</option>`;
  ov.querySelectorAll('select[id$="Creds"]').forEach(sel => {
    if (sel.options.length) return;
    const keep = Array.prototype.slice.call(sel.selectedOptions).map(o => o.value);
    sel.innerHTML = list.map(optHtml).join('');
    Array.prototype.slice.call(sel.options).forEach(o => { if (keep.indexOf(o.value) >= 0) o.selected = true; });
  });
  ov.querySelectorAll('select[id$="Cred"]').forEach(sel => {
    if (sel.options.length > 1) return;
    const keep = sel.value;
    sel.innerHTML = '<option value="">手工输入</option>' + list.map(optHtml).join('');
    sel.value = keep;
  });
}
/** 凭据库管理面板：清单 + 新增/编辑表单（口令只填不回显，留空即保持不变） */
async function openCredManager() {
  if (!(window.topoCred && window.topoCred.list)) { toast('凭据库需要桌面版（Electron）环境'); return; }
  const root = $('#modalRoot');
  const ov = document.createElement('div');
  ov.className = 'overlay';
  ov.innerHTML = `
    <div class="modal" role="dialog" style="width:900px;height:82vh;display:flex;flex-direction:column">
      <h3>凭据库</h3>
      <div class="m-sub">设备访问凭据集中维护：各面板（邻居表采集 / MAC·ARP 定位 / 批量巡检 / 三层邻居 / IPAM 实网核对 / 拓扑发现 / 配置变更下发）可直接选用这里的档案。口令经系统加密（Windows DPAPI）仅存本机、<b>不回显也不回传界面</b>；凭据库文件损坏时进入只读保护并如实报错，不会静默重建。</div>
      <div id="cmBody" style="flex:1;overflow:auto;min-height:160px"></div>
      <div class="m-actions">
        <span id="cmHint" class="m-sub" style="margin:0;flex:1"></span>
        <button type="button" class="tb" id="cmNew"><i class="ic" data-ic="shield"></i>新增凭据</button>
        <button type="button" class="tb" data-act="close">关闭</button>
      </div>
    </div>`;
  root.appendChild(ov);
  ov.tabIndex = -1; ov.focus();
  const bodyEl = ov.querySelector('#cmBody'), hintEl = ov.querySelector('#cmHint');
  const close = () => ov.remove();
  ov.addEventListener('pointerdown', (e) => { if (e.target === ov) close(); });
  ov.addEventListener('keydown', (e) => { if (e.key === 'Escape') { e.stopPropagation(); close(); } });
  ov.querySelector('[data-act=close]').onclick = close;

  const esc = (s) => U.escHtml(String(s == null ? '' : s));
  const renderList = async () => {
    const items = await loadCreds(true);
    hintEl.textContent = window.topoCred ? ('共 ' + items.length + ' 条（上限 50）') : '';
    if (!items.length) { bodyEl.innerHTML = '<div class="bk-empty">凭据库为空：点右下角「新增凭据」录入第一条（如「核心交换机 · netops」）。</div>'; return; }
    const rows = items.map(e => `<tr>
      <td>${e.isDefault ? '<b style="color:var(--accent)">默认</b> ' : ''}${esc(e.name)}</td>
      <td>${esc(e.username || '—')}</td>
      <td>${e.protocol === 'telnet' ? 'Telnet' : 'SSH'}:${e.port}</td>
      <td>${e.vendor ? esc(credVendorLabel(e.vendor)) : '—'}</td>
      <td>${e.preCmd ? esc(e.preCmd) : '—'}</td>
      <td>${e.hasPassword ? '已存' : (e.hasKey ? '密钥' : '<span style="color:#f59e0b">未存</span>')}</td>
      <td style="white-space:nowrap"><button type="button" class="tb" data-edit="${esc(e.id)}">编辑</button> <button type="button" class="tb" data-del="${esc(e.id)}">删除</button></td>
    </tr>`).join('');
    bodyEl.innerHTML = `<table class="nb-table"><tr><th>名称</th><th>账号</th><th>协议</th><th>厂家匹配</th><th>前置命令</th><th>口令</th><th>操作</th></tr>${rows}</table>
      <div class="m-sub" style="margin-top:8px">厂家匹配：拓扑自动发现等「按厂家自动挑凭据」的流程会优先用与目标厂家一致的档案（同厂家多条时按清单顺序）；标为<b>默认</b>的档案兜底。不会把整库口令挨个去试——乱试会锁设备账号。</div>`;
    bodyEl.querySelectorAll('[data-edit]').forEach(b => { b.onclick = () => renderForm(items.find(x => x.id === b.getAttribute('data-edit'))); });
    bodyEl.querySelectorAll('[data-del]').forEach(b => { b.onclick = async () => {
      const id = b.getAttribute('data-del');
      const it = items.find(x => x.id === id);
      if (!confirm('删除凭据「' + ((it && it.name) || id) + '」？使用该档案的面板会回落到手填账号。')) return;
      const r = await window.topoCred.remove(id);
      if (!r || !r.ok) { toast('删除失败：' + ((r && r.error) || '未知错误')); return; }
      await loadCreds(true); renderList();
    } });
  };
  const renderForm = (entry) => {
    const e = entry || null;
    const vOpts = CRED_VENDORS.map(v => `<option value="${v[0]}"${e && String(e.vendor || '') === v[0] ? ' selected' : ''}>${U.escHtml(v[1])}</option>`).join('');
    bodyEl.innerHTML = `
      <div class="frow"><label>名称 <span class="req">*</span></label><input id="cfName" type="text" maxlength="40" value="${esc(e && e.name)}" placeholder="如：核心交换机 · netops" spellcheck="false"/></div>
      <div class="frow"><label>账号</label><input id="cfUser" type="text" maxlength="128" value="${esc(e && e.username)}" spellcheck="false" autocomplete="off"/></div>
      <div class="frow"><label>口令${e ? '（留空 = 保持不变）' : ''}</label><input id="cfPass" type="password" autocomplete="new-password" placeholder="${e && e.hasPassword ? '已保存（不回显）：留空即不改动' : '输入口令'}"/></div>
      <div class="frow" style="display:flex;gap:8px">
        <div style="flex:1"><label>协议</label><select id="cfProto"><option value="ssh"${!e || e.protocol === 'ssh' ? ' selected' : ''}>SSH</option><option value="telnet"${e && e.protocol === 'telnet' ? ' selected' : ''}>Telnet</option></select></div>
        <div style="flex:1"><label>端口（留空按协议默认 22 / 23）</label><input id="cfPort" type="number" min="1" max="65535" value="${e ? e.port : ''}"/></div>
      </div>
      <div class="frow"><label>厂家（供「按厂家自动匹配」使用）</label><select id="cfVendor">${vOpts}</select></div>
      <div class="frow"><label>前置命令（可选，如思科用户模式需先 <code>enable</code>）</label><input id="cfPre" type="text" maxlength="256" value="${esc(e && e.preCmd)}" spellcheck="false" autocomplete="off"/></div>
      <div class="frow"><label>私钥（可选，公钥认证用；留空${e ? ' = 保持不变' : ''}）</label><textarea id="cfKey" spellcheck="false" placeholder="-----BEGIN OPENSSH PRIVATE KEY-----"></textarea></div>
      <div class="frow"><label>私钥口令（可选${e ? '，留空 = 保持不变' : ''}）</label><input id="cfKeyPass" type="password" autocomplete="new-password"/></div>
      <div class="frow"><label>备注</label><input id="cfNote" type="text" maxlength="200" value="${esc(e && e.note)}" spellcheck="false"/></div>
      <div class="frow"><label style="display:flex;align-items:center;gap:6px"><input id="cfDefault" type="checkbox"${e && e.isDefault ? ' checked' : ''}/> 设为默认凭据（厂家未匹配时的兜底）</label></div>`;
    hintEl.innerHTML = '<button type="button" class="tb" id="cfCancel">返回清单</button> <button type="button" class="tb primary" id="cfSave">保存</button>';
    ov.querySelector('#cfCancel').onclick = () => { renderList(); };
    ov.querySelector('#cfSave').onclick = async () => {
      const payload = {
        name: ov.querySelector('#cfName').value,
        username: ov.querySelector('#cfUser').value,
        protocol: ov.querySelector('#cfProto').value,
        port: ov.querySelector('#cfPort').value,
        vendor: ov.querySelector('#cfVendor').value,
        preCmd: ov.querySelector('#cfPre').value,
        note: ov.querySelector('#cfNote').value,
        isDefault: ov.querySelector('#cfDefault').checked
      };
      if (e) payload.id = e.id;
      // 机密字段只在填了内容时提交：字段缺席 = 保持不变（口令不回显，空串提交会被当成「清空」）
      const pv = ov.querySelector('#cfPass').value; if (pv) payload.password = pv;
      const kv = ov.querySelector('#cfKey').value.trim(); if (kv) payload.privateKey = kv;
      const kp = ov.querySelector('#cfKeyPass').value; if (kp) payload.keyPassphrase = kp;
      const r = await window.topoCred.save(payload);
      if (!r || !r.ok) { toast('保存失败：' + ((r && r.error) || '未知错误')); return; }
      await loadCreds(true);
      toast(r.warn ? ('已保存，但' + r.warn) : ('已保存凭据「' + payload.name + '」'));
      renderList();
    };
    const f = ov.querySelector('#cfName'); if (f) f.focus();
  };
  ov.querySelector('#cmNew').onclick = () => renderForm(null);
  renderList();
}

/* ================= 配置变更的「易变行」忽略规则 =================
 * 设备配置里天天变却不代表有人改配置的行（时钟、运行时长、构建时间戳、会话计数器……）——
 * 不忽略它们，「配置有变化」告警每天必然误报。规则为正则（大小写不敏感、逐行匹配），
 * 命中即视为噪声行：既不参与变更判定，也不产生新备份文件。规则存本机设置、全局生效。 */
async function openConfigIgnoreRules() {
  if (!(window.topoConfigBackup && window.topoConfigBackup.ignoreGet)) { toast('该功能需要桌面版（Electron）环境'); return; }
  const cur = await window.topoConfigBackup.ignoreGet();
  if (!cur || !cur.ok) { toast('读取规则失败：' + ((cur && cur.error) || '未知错误')); return; }
  const root = $('#modalRoot');
  const ov = document.createElement('div');
  ov.className = 'overlay';
  ov.innerHTML = `
    <div class="modal" role="dialog" style="width:760px;height:74vh;display:flex;flex-direction:column">
      <h3>配置变更忽略规则（易变行）</h3>
      <div class="m-sub">每行一条<b>正则</b>（大小写不敏感、逐行匹配）：命中的行视为噪声，<b>不参与「配置有变化」判定</b>，也不会因此新增备份文件。用于时钟、运行时长、构建时间戳、会话/计数器这类天天变但不代表有人改配置的行。最多 30 条。</div>
      <div class="frow" style="flex:1;min-height:0;display:flex;flex-direction:column">
        <label>规则列表（一行一条，留空行忽略）</label>
        <textarea id="igText" spellcheck="false" style="flex:1;min-height:120px;font-family:ui-monospace,Consolas,monospace;font-size:12px"></textarea>
      </div>
      <div id="igHint" class="m-sub" style="margin:2px 0"></div>
      <div class="m-actions">
        <button type="button" class="tb" id="igDefaults">恢复默认规则</button>
        <span style="flex:1"></span>
        <button type="button" class="tb" data-act="close">关闭</button>
        <button type="button" class="tb primary" id="igSave">保存</button>
      </div>
    </div>`;
  root.appendChild(ov);
  ov.tabIndex = -1; ov.focus();
  const close = () => ov.remove();
  ov.addEventListener('pointerdown', (e) => { if (e.target === ov) close(); });
  ov.addEventListener('keydown', (e) => { if (e.key === 'Escape') { e.stopPropagation(); close(); } });
  ov.querySelector('[data-act=close]').onclick = close;
  const ta = ov.querySelector('#igText'), hintEl = ov.querySelector('#igHint');
  ta.value = (cur.rules || []).join('\n');
  hintEl.textContent = '当前 ' + (cur.rules || []).length + ' 条' + (cur.isDefault ? '（内置默认）' : '（自定义）');
  ov.querySelector('#igDefaults').onclick = () => {
    ta.value = (cur.defaults || []).join('\n');
    hintEl.textContent = '已填入内置默认规则（' + (cur.defaults || []).length + ' 条），点「保存」生效';
  };
  ov.querySelector('#igSave').onclick = async () => {
    const rules = ta.value.split('\n').map(s => s.trim()).filter(Boolean);
    // 先本地编译一遍，把「第几条写坏了」直接指出来（主进程也会再校验一次）
    for (let i = 0; i < rules.length; i++) {
      try { new RegExp(rules[i], 'i'); } catch (e) { toast('第 ' + (i + 1) + ' 条正则无法编译：' + ((e && e.message) || e)); return; }
    }
    const r = await window.topoConfigBackup.ignoreSet(rules);
    if (!r || !r.ok) { toast('保存失败：' + ((r && r.error) || '未知错误')); return; }
    toast('已保存 ' + (r.rules || []).length + ' 条忽略规则（对后续备份变更判定立即生效）');
    close();
  };
  setTimeout(() => { if (document.body.contains(ov)) ta.focus(); }, 200);
}

/* ================= MAC/ARP 终端定位 =================
 * 输入 IP 或 MAC，并发 SSH/Telnet 采集范围内设备的 ARP / MAC 地址表（凭据取自各设备监控配置，
 * 无则用弹窗内的备用账号），U.traceMacHops 沿拓扑逐跳追踪到接入端口并高亮。 */
const MAC_TRACE_CMDS = {
  auto: ['display arp', 'display mac-address', 'show ip arp', 'show mac address-table', 'show mac-address-table', 'ip neigh'],
  huawei: ['screen-length 0 temporary', 'display arp', 'display mac-address'],
  h3c: ['screen-length disable', 'display arp', 'display mac-address'],
  cisco: ['terminal length 0', 'show ip arp', 'show mac address-table'],
  linux: ['ip neigh']
};
function openMacTrace(prefill) {
  if (!(window.topoShell && window.topoShell.runOneShot)) { toast('MAC/ARP 定位需要桌面版（Electron）环境'); return; }
  const cands = state.nodes
    .filter(n => U.nodeMgmts(n).length || normalizeMonitorHosts(state.monitorCfg[n.id]).length)
    .map(n => ({ node: n, cred: monitorCredOf(n.id) }));
  if (!cands.length) { toast('当前没有配置管理地址或监控凭据的设备：先为设备填写管理地址'); return; }
  const root = $('#modalRoot');
  const ov = document.createElement('div');
  ov.className = 'overlay';
  ov.innerHTML = `
    <div class="modal" role="dialog" style="width:860px;height:80vh;display:flex;flex-direction:column">
      <h3>MAC / ARP 终端定位</h3>
      <div class="m-sub">输入终端的 <b>IP 或 MAC 地址</b>，软件并发登录范围内设备采集 ARP / MAC 地址表，沿拓扑逐跳追踪到<b>接入端口</b>并高亮。凭据优先取各设备「设备监控」里保存的账号；未保存的设备用下方备用账号（留空则跳过）。只读查询，不修改设备。</div>
      <div class="frow" style="display:flex;gap:8px;align-items:flex-end;flex-wrap:wrap">
        <div class="frow" style="flex:1;margin-bottom:0"><label>目标 IP / MAC</label>
          <input id="mtTarget" type="text" placeholder="如 192.168.1.87 或 a4bb-6d11-2233" value="${U.escHtml(String(prefill || ''))}" spellcheck="false" autocomplete="off"/>
        </div>
        <div class="frow" style="margin:0"><label>厂家</label>
          <select id="mtVendor"><option value="auto">自动尝试</option><option value="huawei">华为 VRP</option><option value="h3c">H3C Comware</option><option value="cisco">思科 IOS</option><option value="linux">Linux</option></select>
        </div>
        ${credPickerHtml('mt', credCache || [])}
        <button type="button" class="tb primary" id="mtRun"><i class="ic" data-ic="search"></i>开始定位</button>
      </div>
      <div class="frow" style="display:flex;gap:8px;align-items:center">
        <span id="mtHint" class="m-sub" style="margin:0;flex:1">采集范围（勾选要登录查询的设备，默认勾选已保存凭据的）：</span>
        <label style="display:flex;align-items:center;gap:4px;margin:0"><input id="mtAll" type="checkbox"/>全选</label>
      </div>
      <div id="mtDevs" style="max-height:140px;overflow:auto;border:1px solid var(--border);border-radius:8px;padding:6px 10px;font-size:12.5px;display:flex;flex-wrap:wrap;gap:4px 14px"></div>
      <div id="mtResult" style="flex:1;overflow:auto;border-top:1px solid var(--border);padding-top:8px;min-height:120px;margin-top:8px"><div class="bk-empty">填写目标后点「开始定位」。</div></div>
      <div class="m-actions">
        <button type="button" class="tb" data-act="close">关闭</button>
      </div>
    </div>`;
  root.appendChild(ov);
  ov.tabIndex = -1; ov.focus();
  const close = () => ov.remove();
  ov.addEventListener('pointerdown', (e) => { if (e.target === ov) close(); });
  ov.addEventListener('keydown', (e) => { if (e.key === 'Escape') { e.stopPropagation(); close(); } });
  ov.querySelector('[data-act=close]').onclick = close;
  const devsEl = ov.querySelector('#mtDevs');
  devsEl.innerHTML = cands.map((c, i) => {
    const host = c.cred ? c.cred.host : U.nodeMgmts(c.node)[0] || '';
    const mark = c.cred ? '<span style="color:var(--ok,#22c55e)" title="使用监控配置里保存的凭据">●</span>'
      : (host ? '<span style="color:#f59e0b" title="无保存凭据，将使用备用账号">●</span>' : '<span style="color:var(--danger)" title="无管理地址，不可查询">✕</span>');
    return `<label style="display:flex;align-items:center;gap:4px"><input type="checkbox" data-idx="${i}" ${c.cred && host ? 'checked' : ''}/> ${mark} ${U.escHtml(c.node.name)}<span style="opacity:.6">（${U.escHtml(host || '无地址')}）</span></label>`;
  }).join('');
  ov.querySelector('#mtAll').addEventListener('change', (e) => {
    devsEl.querySelectorAll('input[type=checkbox]').forEach(cb => { cb.checked = e.target.checked; });
  });
  const resultEl = ov.querySelector('#mtResult');
  const hintEl = ov.querySelector('#mtHint');
  const runBtn = ov.querySelector('#mtRun');
  const mtCred = bindCredPicker(ov, 'mt');
  hydrateCredPickers(ov);
  const queryResults = {};   // nodeId → parseArpMacTables 结果（跨「继续查询」轮次累积）
  let lastUnqueried = [];    // 上一轮定位中「拓扑下游存在但未采集」的设备，供「继续查询下游」增量采集
  const nameOf = (id) => { const n = state.nodes.find(x => x.id === id); return n ? n.name : id; };
  /** 采集一组设备（并发 2）：返回 {got, fails}；fb 为凭据选择器（档案 → credId / 手填账号口令） */
  const collectDevices = async (items, vendor, fb) => {
    const got = [], fails = [];
    const CONC = 2;
    for (let i = 0; i < items.length; i += CONC) {
      const batch = items.slice(i, i + CONC);
      await Promise.all(batch.map(async (c) => {
        const host = c.cred ? c.cred.host : (U.nodeMgmts(c.node)[0] || '');
        if (!host || (!c.cred && !fb.any())) { fails.push(c.node.name + '（无凭据，跳过）'); return; }
        const proto = c.cred ? c.cred.protocol : 'ssh';
        try {
          hintEl.textContent = '采集中：' + c.node.name + '（' + host + '）…';
          const p = { host, commands: MAC_TRACE_CMDS[vendor] || MAC_TRACE_CMDS.auto };
          if (c.cred) {
            // 设备自身「设备监控」里的凭据优先（原有语义不变）
            p.protocol = proto;
            p.port = c.cred.port ? c.cred.port : (proto === 'telnet' ? 23 : 22);
            p.username = c.cred.username;
            p.password = c.cred.password;
          } else {
            // 回退到凭据选择器：选中档案时只给 credId，协议/端口由主进程按档案补齐
            Object.assign(p, fb.patch());
          }
          p.expectFp = trustedFpOf(host, p.port || (proto === 'telnet' ? 23 : 22));
          const r = await window.topoShell.runOneShot(p);
          if (r.fingerprint && r.fingerprint.fp) rememberTrustedFp(r.fingerprint.host || host, r.fingerprint.port, r.fingerprint.fp);
          const text = (r.outputs || []).map(o => o.text).join('\n');
          const t = U.parseArpMacTables(text);
          if (t.arp.length || t.mac.length) { queryResults[c.node.id] = t; got.push(c.node.name); }
          else fails.push(c.node.name + '（未解析到 ARP/MAC 表' + (r.ok ? '' : '：' + (r.error || '')) + '）');
        } catch (e) { fails.push(c.node.name + '（' + String((e && e.message) || e) + '）'); }
      }));
    }
    return { got, fails };
  };
  /** 执行定位：目标解析 → trace → 渲染结果 + 画布高亮（terminal 金色/脉冲） */
  const runTrace = () => {
    const raw = ov.querySelector('#mtTarget').value.trim();
    if (!raw) { toast('请填写目标 IP 或 MAC'); return false; }
    const isMacLike = U.normMac(raw);
    const target = isMacLike ? { mac: raw } : { ip: raw };
    const t = U.traceMacHops(state.nodes, state.links, queryResults, target);
    if (!t.ok) { resultEl.innerHTML = '<div class="ipam-conflict">' + U.escHtml(t.error || '定位失败') + '</div>'; return false; }
    lastUnqueried = t.unqueried.slice();
    // 画布高亮：全部 sighting 设备 + 经过的连线；接入端口候选定位脉冲
    const nodeIds = [...new Set(t.sightings.map(s => s.nodeId).concat(t.selfHits))];
    const linkIds = [...new Set(t.sightings.flatMap(s => s.next.map(n => n.linkId)))];
    renderer.highlightPath(nodeIds, linkIds);
    const srcName = { arp: 'ARP', mac: 'MAC表', 'arp-mac': 'ARP' };
    const rows = t.sightings.map(s => {
      const nx = s.next.map(n => U.escHtml(nameOf(n.nodeId))).join('、');
      return `<tr><td>${U.escHtml(nameOf(s.nodeId))}</td><td>${U.escHtml(s.ifn || '（未识别）')}</td><td>${U.escHtml(s.vlan || '—')}</td><td>${srcName[s.source] || s.source}</td><td>${s.terminal ? '<b style="color:#f59e0b">接入端口</b>' : U.escHtml(nx || '—')}</td></tr>`;
    }).join('');
    let html = '';
    if (t.selfHits.length) html += '<div class="comp-total">目标 IP 是设备 <b>' + U.escHtml(t.selfHits.map(nameOf).join('、')) + '</b> 自身的管理地址</div>';
    html += `<div class="comp-total">目标 <b>${U.escHtml(raw)}</b>${t.mac && !isMacLike ? '（MAC ' + U.escHtml(t.mac) + '）' : ''}：共 <b>${t.sightings.length}</b> 处命中</div>`;
    if (rows) html += `<table class="nb-table"><tr><th>设备</th><th>接口</th><th>VLAN</th><th>来源</th><th>下一跳</th></tr>${rows}</table>`;
    if (t.terminals.length) {
      html += '<div class="comp-total">接入端口候选：<b style="color:#f59e0b">' + t.terminals.map(x => U.escHtml(nameOf(x.nodeId) + ' ' + (x.ifn || '?'))).join('；') + '</b></div>';
      const first = t.terminals[0];
      renderer.flash('node', first.nodeId);
      centerOn('node', first.nodeId);
    } else if (t.unqueried.length) {
      html += '<div class="ipam-conflict">下游还有未查询的设备：' + U.escHtml(t.unqueried.map(nameOf).join('、')) +
        ' <button type="button" class="tb" id="mtMore">继续查询下游</button></div>';
    } else if (t.sightings.length) {
      html += '<div class="bk-empty">命中的接口均未连到其他已查询设备：若下游设备不在采集范围，请勾选后重新定位。</div>';
    }
    html += '<div class="bk-empty">已画布高亮全部命中设备与链路。</div>';
    resultEl.innerHTML = html;
    const moreBtn = resultEl.querySelector('#mtMore');
    if (moreBtn) moreBtn.onclick = async () => {
      const vendor = ov.querySelector('#mtVendor').value;
      const items = lastUnqueried.map(id => cands.find(c => c.node.id === id)).filter(Boolean);
      if (!items.length) { toast('没有可继续查询的下游设备'); return; }
      runBtn.disabled = true;
      resultEl.innerHTML = '<div class="bk-empty">继续采集下游设备…</div>';
      await collectDevices(items, vendor, mtCred);
      runBtn.disabled = false;
      runTrace();
    };
    refreshPanel();
    return true;
  };
  runBtn.onclick = async () => {
    const vendor = ov.querySelector('#mtVendor').value;
    const items = devsEl.querySelectorAll('input[type=checkbox]');
    const chosen = [...items].filter(cb => cb.checked).map(cb => cands[+cb.dataset.idx]).filter(Boolean);
    if (!chosen.length) { toast('请勾选至少一台要查询的设备'); return; }
    runBtn.disabled = true;
    resultEl.innerHTML = '<div class="bk-empty">采集中…（并发 2 台，每台执行 ' + (MAC_TRACE_CMDS[vendor] || MAC_TRACE_CMDS.auto).length + ' 条只读命令）</div>';
    const { got, fails } = await collectDevices(chosen, vendor, mtCred);
    hintEl.textContent = '采集完成：成功 ' + got.length + ' 台' + (fails.length ? '，失败 ' + fails.length + ' 台' : '');
    runTrace();
    runBtn.disabled = false;
  };
  setTimeout(() => { if (document.body.contains(ov)) ov.querySelector('#mtTarget').focus(); }, 250);
}

/* ================= 告警自动取证（渲染层执行只读命令，主进程落盘） =================
 * 主进程在告警事件入账后发 monitor:evidence-request；这里按设备监控凭据执行只读命令集（U.EVIDENCE_PRESETS），
 * 结果交给 topoEvidence.save 落盘。限制：同设备 10 分钟一次、全局每小时 6 次；可在取证中心关闭。 */
const EVIDENCE_LS_KEY = 'nettopo.autoEvidence';
function autoEvidenceEnabled() { return lsGet(EVIDENCE_LS_KEY, '1') !== '0'; }
function setAutoEvidence(on) { try { localStorage.setItem(EVIDENCE_LS_KEY, on ? '1' : '0'); } catch (e) { /* ignore */ } }
const evidenceRuntime = { lastByDevice: new Map(), times: [] };
async function autoCollectEvidence(req) {
  if (!req || !req.deviceId || !req.eventTs) return;
  if (!autoEvidenceEnabled()) return;
  if (!(window.topoShell && window.topoShell.runOneShot) || !(window.topoEvidence && window.topoEvidence.save)) return;
  const now = Date.now();
  const last = evidenceRuntime.lastByDevice.get(req.deviceId) || 0;
  if (now - last < 10 * 60 * 1000) return;
  evidenceRuntime.times = evidenceRuntime.times.filter(t => now - t < 3600000);
  if (evidenceRuntime.times.length >= 6) return;   // 告警风暴时全局封顶，避免对设备反复登录
  const node = state.nodes.find(n => n.id === req.deviceId);
  if (!node) return;
  const cred = monitorCredOf(node.id);
  if (!cred || !cred.host) return;
  const vendor = U.EVIDENCE_PRESETS[node.vendor] ? node.vendor : 'auto';
  const cmds = U.EVIDENCE_PRESETS[vendor];
  const guard = U.checkInspectCommands(cmds);
  if (!guard.ok) return;
  evidenceRuntime.lastByDevice.set(req.deviceId, now);
  evidenceRuntime.times.push(now);
  const proto = cred.protocol === 'telnet' ? 'telnet' : 'ssh';
  const port = cred.port ? Number(cred.port) : (proto === 'telnet' ? 23 : 22);
  const p = { host: cred.host, protocol: proto, port, username: cred.username, password: cred.password, commands: cmds, expectFp: trustedFpOf(cred.host, port) };
  if (cred.authMode === 'key') { p.privateKey = cred.privateKey || ''; p.keyPassphrase = cred.keyPass || ''; } // monitorCfg 存 keyPass，runOneShot 要 keyPassphrase
  const t0 = now;
  let r = null;
  try { r = await window.topoShell.runOneShot(p); }
  catch (e) { r = { ok: false, error: String((e && e.message) || e), outputs: [] }; }
  if (r && r.fingerprint && r.fingerprint.fp) rememberTrustedFp(r.fingerprint.host || cred.host, r.fingerprint.port || port, r.fingerprint.fp);
  const outputs = (r && Array.isArray(r.outputs) ? r.outputs : []).map(o => ({ cmd: o.cmd, text: U.stripAnsi(o.text).trim() })).filter(o => o.text);
  const real = outputs.length;
  if (!real) outputs.push({ cmd: '（连接 / 采集）', text: (r && r.error) ? ('取证失败：' + r.error) : '设备未返回可识别的输出' });
  let saved = null;
  try {
    saved = await window.topoEvidence.save({
      eventTs: req.eventTs, eventType: req.eventType, eventDetail: req.detail,
      deviceId: req.deviceId, name: req.name || node.name, host: cred.host, vendor,
      ok: !!(r && r.ok) && real > 0, error: (r && r.error) || '', ms: Date.now() - t0, commands: outputs
    });
  } catch (e) { saved = null; }
  if (saved && saved.ok) toast('已自动取证：' + (req.name || node.name) + '（' + real + ' 条输出）');
}

/* ================= 批量巡检（设备清单并发执行只读命令，结果汇总/查看/导出） ================= */
function openBatchInspect() {
  if (!(window.topoShell && window.topoShell.runOneShot)) { toast('批量巡检需要桌面版（Electron）环境'); return; }
  const cands = state.nodes
    .filter(n => U.nodeMgmts(n).length || normalizeMonitorHosts(state.monitorCfg[n.id]).length)
    .map(n => ({ node: n, cred: monitorCredOf(n.id) }));
  if (!cands.length) { toast('当前没有配置管理地址或监控凭据的设备：先为设备填写管理地址'); return; }
  const BI_VENDOR_LB = { auto: '自动尝试', huawei: '华为 VRP', h3c: 'H3C Comware', cisco: '思科 IOS', ruijie: '锐捷', juniper: 'Juniper Junos', fortinet: '飞塔 FortiGate', linux: 'Linux' };
  const biVendorOpts = Object.keys(U.INSPECT_PRESETS)
    .map(k => `<option value="${k}">${BI_VENDOR_LB[k] || k}（${U.INSPECT_PRESETS[k].length} 条）</option>`).join('');
  const root = $('#modalRoot');
  const ov = document.createElement('div');
  ov.className = 'overlay';
  ov.innerHTML = `
    <div class="modal" role="dialog" style="width:920px;height:82vh;display:flex;flex-direction:column">
      <h3>批量巡检（只读命令）</h3>
      <div class="m-sub">并发登录勾选的设备执行<b>只读白名单命令</b>（版本 / 时钟 / CPU / 内存 / 接口概览等），汇总各设备输出，可查看与导出 CSV。凭据优先取各设备「设备监控」里保存的账号；未保存的设备用下方备用账号（留空则跳过）。不会修改设备配置。</div>
      <div class="frow" style="display:flex;gap:8px;align-items:flex-end;flex-wrap:wrap">
        <div class="frow" style="margin:0"><label>厂家命令集</label>
          <select id="biVendor">${biVendorOpts}</select>
        </div>
        ${credPickerHtml('bi', credCache || [])}
        <button type="button" class="tb primary" id="biRun"><i class="ic" data-ic="search"></i>开始巡检</button>
        <span id="biHint" class="m-sub" style="margin:0;flex:1">巡检范围（默认勾选已保存凭据的设备）：</span>
        <label style="display:flex;align-items:center;gap:4px;margin:0"><input id="biAll" type="checkbox"/>全选</label>
      </div>
      <div id="biDevs" style="max-height:130px;overflow:auto;border:1px solid var(--border);border-radius:8px;padding:6px 10px;font-size:12.5px;display:flex;flex-wrap:wrap;gap:4px 14px"></div>
      <div id="biResult" style="flex:1;overflow:auto;border-top:1px solid var(--border);padding-top:8px;min-height:120px;margin-top:8px"><div class="bk-empty">点「开始巡检」后结果汇总在这里。</div></div>
      <div class="m-actions">
        <button type="button" class="tb" id="biCsv" disabled>导出 CSV</button>
        <span style="flex:1"></span>
        <button type="button" class="tb" data-act="close">关闭</button>
      </div>
    </div>`;
  root.appendChild(ov);
  ov.tabIndex = -1; ov.focus();
  const close = () => ov.remove();
  ov.addEventListener('pointerdown', (e) => { if (e.target === ov) close(); });
  ov.addEventListener('keydown', (e) => { if (e.key === 'Escape') { e.stopPropagation(); close(); } });
  ov.querySelector('[data-act=close]').onclick = close;
  const devsEl = ov.querySelector('#biDevs');
  devsEl.innerHTML = cands.map((c, i) => {
    const host = c.cred ? c.cred.host : U.nodeMgmts(c.node)[0] || '';
    const mark = c.cred ? '<span style="color:var(--ok,#22c55e)" title="使用监控配置里保存的凭据">●</span>'
      : (host ? '<span style="color:#f59e0b" title="无保存凭据，将使用备用账号">●</span>' : '<span style="color:var(--danger)" title="无管理地址，不可查询">✕</span>');
    return `<label style="display:flex;align-items:center;gap:4px"><input type="checkbox" data-idx="${i}" ${c.cred && host ? 'checked' : ''}/> ${mark} ${U.escHtml(c.node.name)}<span style="opacity:.6">（${U.escHtml(host || '无地址')}）</span></label>`;
  }).join('');
  ov.querySelector('#biAll').addEventListener('change', (e) => {
    devsEl.querySelectorAll('input[type=checkbox]').forEach(cb => { cb.checked = e.target.checked; });
  });
  const resultEl = ov.querySelector('#biResult');
  const hintEl = ov.querySelector('#biHint');
  const runBtn = ov.querySelector('#biRun');
  const csvBtn = ov.querySelector('#biCsv');
  const biCred = bindCredPicker(ov, 'bi');
  hydrateCredPickers(ov);
  const results = [];   // {node, host, proto, ok, cmds:[{cmd, text}], error, ms}
  /** 查看单设备输出：按命令分节，可复制全文 */
  const viewOutput = (r) => {
    const v = document.createElement('div');
    v.className = 'overlay';
    const body = (r.cmds || []).map(o => '<h4 style="margin:10px 0 4px;font-size:12.5px">' + U.escHtml(o.cmd) + '</h4>' +
      '<pre class="nsv-view" spellcheck="false">' + (o.text ? U.escHtml(o.text) : '（无输出）') + '</pre>').join('')
      || '<div class="bk-empty">（无输出' + (r.error ? '：' + U.escHtml(r.error) : '') + '）</div>';
    v.innerHTML = '<div class="modal" role="dialog" style="width:860px;height:80vh;display:flex;flex-direction:column">' +
      '<h3>' + U.escHtml(r.node.name) + '（' + U.escHtml(r.host || '—') + '）巡检输出</h3>' +
      '<div class="m-sub">' + (r.ok ? '巡检成功' : '巡检失败：' + U.escHtml(r.error || '未知错误')) + ' · ' + r.ms + ' ms · ' + (r.cmds || []).length + ' 条命令</div>' +
      '<div style="flex:1;overflow:auto;border-top:1px solid var(--border);padding-top:4px">' + body + '</div>' +
      '<div class="m-actions"><button type="button" class="tb" id="biCopy">复制全部输出</button><button type="button" class="tb" data-act="close">关闭</button></div></div>';
    $('#modalRoot').appendChild(v);
    v.tabIndex = -1; v.focus();
    const vc = () => v.remove();
    v.addEventListener('pointerdown', (e) => { if (e.target === v) vc(); });
    v.addEventListener('keydown', (e) => { if (e.key === 'Escape') { e.stopPropagation(); vc(); } });
    v.querySelector('[data-act=close]').onclick = vc;
    v.querySelector('#biCopy').onclick = () => {
      const text = (r.cmds || []).map(o => '<' + r.node.name + '> ' + o.cmd + '\n' + o.text).join('\n\n');
      if (navigator.clipboard && navigator.clipboard.writeText) navigator.clipboard.writeText(text).then(() => toast('已复制全部输出')).catch(() => toast('复制失败'));
    };
  };
  const renderResults = () => {
    if (!results.length) { resultEl.innerHTML = '<div class="bk-empty">无结果。</div>'; return; }
    const rows = results.map((r, i) => `<tr>` +
      `<td>${r.ok ? '<b style="color:var(--ok,#22c55e)">✓ 成功</b>' : '<b style="color:var(--danger)">✕ 失败</b>'}</td>` +
      `<td>${U.escHtml(r.node.name)}</td><td>${U.escHtml(r.host || '—')}</td><td>${U.escHtml(r.proto.toUpperCase())}</td>` +
      `<td>${(r.cmds || []).length} 条</td><td>${r.ms} ms</td>` +
      `<td>${r.error ? '<span title="' + U.escHtml(r.error) + '" style="color:var(--danger)">' + U.escHtml(r.error.slice(0, 40)) + (r.error.length > 40 ? '…' : '') + '</span> ' : ''}` +
      `<button type="button" class="tb nsv-mini-btn" data-i="${i}">查看</button></td></tr>`).join('');
    resultEl.innerHTML = '<table class="nb-table"><tr><th>状态</th><th>设备</th><th>地址</th><th>协议</th><th>命令</th><th>耗时</th><th>明细</th></tr>' + rows + '</table>';
    resultEl.querySelectorAll('button[data-i]').forEach(btn => {
      btn.onclick = () => viewOutput(results[parseInt(btn.dataset.i, 10)]);
    });
  };
  csvBtn.onclick = () => {
    if (!results.length) { toast('还没有巡检结果'); return; }
    const rows = [['设备', '地址', '协议', '命令', '状态', '输出']];
    for (const r of results) {
      if (r.ok && (r.cmds || []).length) {
        for (const o of r.cmds) rows.push([r.node.name, r.host || '', r.proto, o.cmd, '成功', o.text || '']);
      } else {
        rows.push([r.node.name, r.host || '', r.proto, '', '失败', r.error || '（无输出）']);
      }
    }
    U.download('批量巡检_' + U.fmtDate() + '.csv', new Blob([U.buildCSV(rows)], { type: 'text/csv;charset=utf-8' }));
    toast('已导出巡检结果 CSV（' + (rows.length - 1) + ' 行）');
  };
  runBtn.onclick = async () => {
    const vendor = ov.querySelector('#biVendor').value;
    const chosen = [...devsEl.querySelectorAll('input[type=checkbox]')].filter(cb => cb.checked).map(cb => cands[+cb.dataset.idx]).filter(Boolean);
    if (!chosen.length) { toast('请勾选至少一台要巡检的设备'); return; }
    const cmds = U.INSPECT_PRESETS[vendor] || U.INSPECT_PRESETS.auto;
    const guard = U.checkInspectCommands(cmds);
    if (!guard.ok) { toast('命令集未通过只读白名单校验：' + guard.error); return; }
    results.length = 0;
    runBtn.disabled = true; csvBtn.disabled = true;
    resultEl.innerHTML = '<div class="bk-empty">巡检中…（并发 2 台，每台 ' + cmds.length + ' 条只读命令）</div>';
    const CONC = 2;
    for (let i = 0; i < chosen.length; i += CONC) {
      await Promise.all(chosen.slice(i, i + CONC).map(async (c) => {
        const host = c.cred ? c.cred.host : (U.nodeMgmts(c.node)[0] || '');
        if (!host || (!c.cred && !biCred.any())) {
          results.push({ node: c.node, host, proto: c.cred ? c.cred.protocol : 'ssh', ok: false, cmds: [], error: '无凭据，已跳过', ms: 0 });
          renderResults();
          return;
        }
        const proto = c.cred ? c.cred.protocol : 'ssh';
        const t0 = Date.now();
        hintEl.textContent = '巡检中：' + c.node.name + '（' + host + '）…';
        try {
          const p = { host, commands: cmds };
          if (c.cred) {
            p.protocol = proto;
            p.port = c.cred.port ? c.cred.port : (proto === 'telnet' ? 23 : 22);
            p.username = c.cred.username;
            p.password = c.cred.password;
          } else {
            Object.assign(p, biCred.patch());
          }
          p.expectFp = trustedFpOf(host, p.port || (proto === 'telnet' ? 23 : 22));
          const r = await window.topoShell.runOneShot(p);
          if (r.fingerprint && r.fingerprint.fp) rememberTrustedFp(r.fingerprint.host || host, r.fingerprint.port, r.fingerprint.fp);
          const textOf = (o) => { const t = String((o && o.text) || '').replace(/\u001b\[[0-9;?]*[ -/]*[@-~]/g, ''); return t.trim(); };
          const got = (r.outputs || []).map(o => ({ cmd: o.cmd, text: textOf(o) })).filter(o => o.text);
          const okDev = r.ok && got.length > 0;
          results.push({ node: c.node, host, proto, ok: okDev, cmds: got, error: okDev ? '' : (r.error || '未取得有效输出'), ms: Date.now() - t0 });
        } catch (e) {
          results.push({ node: c.node, host, proto, ok: false, cmds: [], error: String((e && e.message) || e), ms: Date.now() - t0 });
        }
        renderResults();
      }));
    }
    hintEl.textContent = '巡检完成：成功 ' + results.filter(r => r.ok).length + ' / ' + results.length + ' 台';
    runBtn.disabled = false; csvBtn.disabled = false;
  };
  setTimeout(() => { if (document.body.contains(ov)) ov.querySelector('#biVendor').focus(); }, 250);
}

/* ================= 设备纳管预配向导（生成管理开通清单 → 控制台手工行 / 经变更单下发自动行） =================
 * 回答「新设备怎么才能被纳管」：按厂家生成 SNMP v3（只读采集账号）/ Stelnet / LLDP 的开通命令，
 * 分「非交互行（可走变更单安全闸门下发）」与「交互行（usm-user 建号弹口令提示，需控制台手工）」。
 * 命令口径来自真机验证（U.onboardPlan，含华为禁 v2c/SHA-1、usm-user 单独挂组等固件口径）。 */
function openOnboardWizard() {
  const cands = state.nodes.filter(n => (U.nodeMgmts(n)[0] || ''));
  if (!cands.length) { toast('拓扑中还没有带管理地址的设备'); return; }
  const rootNode = $('#modalRoot');
  const ov = document.createElement('div');
  ov.className = 'overlay';
  ov.innerHTML = `
    <div class="modal ws-dialog" role="dialog" style="width:760px;max-height:88vh;display:flex;flex-direction:column">
      <h3>设备纳管预配</h3>
      <div class="m-sub">按厂家生成开通 SNMP v3 采集 / Stelnet / LLDP 所需的命令清单。<b>非交互行</b>可经「配置变更下发」安全下发；<b>控制台交互行</b>（usm-user 建号弹口令提示）请在设备控制台手工执行。命令口径来自真机验证。</div>
      <div class="frow" style="display:flex;gap:12px;flex-wrap:wrap">
        <label>目标设备 <select id="obDev">${cands.map(n => '<option value="' + U.escHtml(n.id) + '">' + U.escHtml(n.name + '（' + (U.nodeMgmts(n)[0] || '') + '）') + '</option>').join('')}</select></label>
        <label>厂家 <select id="obVendor">
          <option value="huawei">华为 VRP / YunShan</option>
          <option value="h3c">H3C Comware</option>
          <option value="cisco">思科 IOS</option>
        </select></label>
      </div>
      <div class="frow" style="display:flex;gap:12px;flex-wrap:wrap">
        <label>SNMP v3 组名 <input id="obGrp" type="text" value="NetTopoGrp" style="width:120px"/></label>
        <label>用户名 <input id="obUser" type="text" value="nettopov3" style="width:110px"/></label>
        <label>认证口令 <input id="obAuth" type="text" value="NetTopoAuth1" style="width:130px"/></label>
        <label>加密口令 <input id="obPriv" type="text" value="NetTopoPriv1" style="width:130px"/></label>
      </div>
      <div class="frow" style="display:flex;gap:14px;flex-wrap:wrap">
        <label class="ck-field"><input id="obSnmp" type="checkbox" checked/><span>SNMP v3 采集账号</span></label>
        <label class="ck-field"><input id="obSsh" type="checkbox" checked/><span>Stelnet/SSH 服务</span></label>
        <label class="ck-field"><input id="obLldp" type="checkbox" checked/><span>LLDP（拓扑发现）</span></label>
        <button type="button" class="tb" id="obGen">重新生成</button>
      </div>
      <div class="as-sect">非交互行（经「配置变更下发」安全闸门下发）</div>
      <textarea id="obAuto" readonly spellcheck="false" style="width:100%;height:130px;font-family:ui-monospace,Consolas,monospace;font-size:12px"></textarea>
      <div class="as-sect">控制台交互行（在设备控制台 system-view 下逐条手工执行）</div>
      <textarea id="obManual" readonly spellcheck="false" style="width:100%;height:110px;font-family:ui-monospace,Consolas,monospace;font-size:12px"></textarea>
      <div id="obNotes" class="m-sub" style="margin:6px 0 0"></div>
      <div class="m-actions">
        <button type="button" class="tb" id="obCopyM">复制控制台清单</button>
        <button type="button" class="tb primary" id="obDeploy">经变更单下发自动行…</button>
        <button type="button" class="tb" data-act="cancel">关闭</button>
      </div>
    </div>`;
  rootNode.appendChild(ov);
  ov.tabIndex = -1; ov.focus();
  const close = () => ov.remove();
  ov.addEventListener('pointerdown', (e) => { if (e.target === ov) close(); });
  ov.addEventListener('keydown', (e) => { if (e.key === 'Escape') { e.stopPropagation(); close(); } });
  ov.querySelector('[data-act=cancel]').onclick = close;
  const regen = () => {
    const node = state.nodes.find(n => n.id === ov.querySelector('#obDev').value);
    const plan = U.onboardPlan({
      vendor: ov.querySelector('#obVendor').value,
      v3Group: ov.querySelector('#obGrp').value,
      v3User: ov.querySelector('#obUser').value,
      v3AuthPass: ov.querySelector('#obAuth').value,
      v3PrivPass: ov.querySelector('#obPriv').value,
      snmp: ov.querySelector('#obSnmp').checked,
      ssh: ov.querySelector('#obSsh').checked,
      lldp: ov.querySelector('#obLldp').checked
    });
    ov.querySelector('#obAuto').value = plan.auto.join('\n');
    ov.querySelector('#obManual').value = plan.manual.map(m => m.cmd + '\n    ↳ ' + m.note).join('\n');
    ov.querySelector('#obNotes').textContent = plan.notes.join(' ');
    ov.querySelector('#obDeploy').disabled = !plan.auto.length;
    return { node, plan };
  };
  ov.querySelector('#obVendor').addEventListener('change', () => {
    const node = state.nodes.find(n => n.id === ov.querySelector('#obDev').value);
    if (node && node.vendor && ['huawei', 'h3c', 'cisco'].includes(node.vendor)) ov.querySelector('#obVendor').value = node.vendor;
    regen();
  });
  ['obDev', 'obGrp', 'obUser', 'obAuth', 'obPriv', 'obSnmp', 'obSsh', 'obLldp'].forEach(id => {
    ov.querySelector('#' + id).addEventListener('change', regen);
  });
  const copyText = (txt, done) => {
    if (navigator.clipboard && navigator.clipboard.writeText) {
      navigator.clipboard.writeText(txt).then(done).catch(() => toast('复制失败'));
    } else {
      const ta = document.createElement('textarea');
      ta.value = txt; document.body.appendChild(ta); ta.select();
      try { document.execCommand('copy'); done(); } catch (e) { toast('复制失败'); }
      ta.remove();
    }
  };
  ov.querySelector('#obCopyM').onclick = () => {
    const { plan } = regen();
    const txt = plan.manual.map(m => m.cmd + '\n! ' + m.note).join('\n') || '（该厂家无需控制台交互行）';
    copyText(txt, () => toast('已复制控制台清单'));
  };
  ov.querySelector('#obDeploy').onclick = () => {
    const { node, plan } = regen();
    if (!plan.auto.length) { toast('没有可自动下发的行'); return; }
    close();
    openConfigDeploy(node ? node.id : '', { plan: plan.auto.join('\n') });
  };
  regen();
  setTimeout(() => { if (document.body.contains(ov)) ov.querySelector('#obDev').focus(); }, 250);
}

/* ================= 配置变更下发（变更单 → dry-run → 强制前置备份 → 逐行下发 → 回滚/审计） =================
 * 这是**会改动设备**的功能，整条链路按「先看后做」设计：
 *  ① 变更集解析 + 安全闸门：重启 / 擦除 / 格式化 / 恢复出厂 / 删文件类命令一律拒绝（不可覆盖）；
 *     删除与关闭类命令（undo / no / clear / reset / shutdown）必须显式勾选确认才放行
 *  ② dry-run 预判：与最近一次配置备份逐行比对（新增 / 覆盖 / 删除 / 幂等）+ 自断管理面风险提示
 *  ③ 主进程在**一条会话内**：强制前置备份（拿不到基线即中止）→ 逐行下发（设备报错即停）
 *     → 退出配置模式 → 可选保存 → 可选回采校验（厂家模式命令由主进程按厂家表决定）
 *  ④ 依前置备份生成回滚变更单（逆序 + 逆操作求逆），回滚同样走 ①②③，不是旁路
 *  ⑤ 每次下发落审计记录（口令类关键字打码），可回看 / 载入 / 导出 */
function deployTargetsOf() {
  return state.nodes
    .filter(n => U.nodeMgmts(n).length || normalizeMonitorHosts(state.monitorCfg[n.id]).length)
    .map(n => {
      const cred = monitorCredOf(n.id);
      const host = cred ? cred.host : (U.nodeMgmts(n)[0] || '');
      return { node: n, cred, host, protocol: cred ? cred.protocol : 'ssh', port: cred && cred.port ? cred.port : (cred && cred.protocol === 'telnet' ? 23 : 22) };
    });
}
/** 该设备在配置备份库里的最近一份备份正文（dry-run 与回滚生成的基线）；无则返回 '' */
async function deployBaselineOf(device, host) {
  if (!(window.topoConfigBackup && window.topoConfigBackup.list)) return { text: '', name: '', error: '配置备份库不可用' };
  try {
    const ls = await window.topoConfigBackup.list(device, host);
    if (!ls.ok || !(ls.items || []).length) return { text: '', name: '', error: '' };
    const rd = await window.topoConfigBackup.read(device, host, ls.items[0].name);
    if (!rd.ok) return { text: '', name: '', error: rd.error || '读取备份失败' };
    return { text: String(rd.content || ''), name: ls.items[0].name, error: '' };
  } catch (e) { return { text: '', name: '', error: String((e && e.message) || e) }; }
}
function openConfigDeploy(presetNodeId, preset) {
  preset = preset || {};
  if (!(window.topoDeploy && window.topoDeploy.run)) { toast('配置变更下发需要桌面版（Electron）环境'); return; }
  const cands = deployTargetsOf();
  if (!cands.length) { toast('当前没有配置管理地址的设备：先为设备填写管理地址'); return; }
  const VK = Object.keys(U.DEPLOY_VENDORS);
  const vOpts = VK.map(k => `<option value="${k}">${U.DEPLOY_VENDORS[k].label}</option>`).join('');
  const selIdx = Math.max(0, cands.findIndex(c => c.node.id === (presetNodeId || (state.sel && state.sel.kind === 'node' ? state.sel.id : ''))));
  const root = $('#modalRoot');
  const ov = document.createElement('div');
  ov.className = 'overlay';
  ov.innerHTML = `
    <div class="modal" role="dialog" style="width:1020px;height:88vh;display:flex;flex-direction:column">
      <h3>配置变更下发</h3>
      <div class="m-sub">把「生成设备配置」的产物或手写配置片段下发到设备：<b>先 dry-run 预判</b> → <b>强制前置备份</b> → 逐行下发（设备报错即停）→ 可选保存 / 回采。失败时依前置备份生成<b>回滚变更单</b>。下发记录经口令打码后落本机审计。</div>
      <div class="frow" style="display:flex;gap:8px;align-items:flex-end;flex-wrap:wrap">
        <div class="frow" style="margin:0"><label>目标设备</label>
          <select id="cdDev">${cands.map((c, i) => `<option value="${i}"${i === selIdx ? ' selected' : ''}>${U.escHtml(c.node.name)}（${U.escHtml(c.host || '无地址')}）</option>`).join('')}</select>
        </div>
        <div class="frow" style="margin:0"><label>厂家口径</label><select id="cdVendor">${vOpts}</select></div>
        <div class="frow" style="margin:0"><label>前置命令</label><input id="cdPre" type="text" style="width:110px" spellcheck="false" autocomplete="off" placeholder="如 enable（可空）" title="连接后、读配置前先执行的一条命令：部分设备（如思科用户模式、直连 vty 的 FRR）需要先 enable 才能读配置与进配置模式。留空则不发。"/></div>
        ${credPickerHtml('cd', credCache || [], { userDefault: '' })}
        <label style="display:flex;align-items:center;gap:4px;margin:0" title="把当前运行配置写入启动配置（华为 save / 思科 write memory）。多数平台会二次确认，工具会自动应答"><input id="cdSave" type="checkbox"/>下发后保存配置</label>
        <label style="display:flex;align-items:center;gap:4px;margin:0" title="下发完成后再次抓取运行配置作为结果记录（便于与变更前对比）"><input id="cdVerify" type="checkbox" checked/>回采校验</label>
      </div>
      <div class="m-sub" id="cdBase" style="margin:4px 0">基线：读取中…</div>
      <div style="display:flex;gap:6px;align-items:center;margin:2px 0">
        <b style="font-size:12.5px">变更集</b>
        <button type="button" class="tb nsv-mini-btn" id="cdGen">从「生成设备配置」填充</button>
        <button type="button" class="tb nsv-mini-btn" id="cdHist">下发记录…</button>
        <button type="button" class="tb nsv-mini-btn" id="cdWipe">清空变更集</button>
        <span id="cdSkip" class="m-sub" style="margin:0;flex:1"></span>
      </div>
      <textarea id="cdPlan" spellcheck="false" style="height:22vh;font-family:ui-monospace,Consolas,monospace;font-size:12.5px;white-space:pre" placeholder="每行一条配置命令，子命令请保留缩进（与设备回显一致）：&#10;&#10;# 变更单：新增 VLAN 30 与 SVI（注释行与空行会被忽略）&#10;vlan 30&#10;interface Vlanif30&#10; ip address 10.0.30.1 255.255.255.0&#10; description TO-CORE&#10;&#10;也可直接粘贴「生成设备配置」的输出，或点上方按钮填充。"></textarea>
      <div id="cdPrev" style="flex:1;overflow:auto;border-top:1px solid var(--border);margin-top:6px;padding-top:6px;min-height:140px"><div class="bk-empty">粘贴或填充变更集后自动预判（不连接设备）。</div></div>
      <div class="m-actions">
        <label id="cdAckWrap" class="m-sub" style="display:flex;align-items:center;gap:4px;margin:0"><input type="checkbox" id="cdAck"/>我已核对预览与风险</label>
        <label id="cdWarnWrap" class="m-sub" style="display:none;align-items:center;gap:4px;margin:0;color:#f59e0b"><input type="checkbox" id="cdWarnAck"/>确认包含删除/关闭类命令</label>
        <label id="cdLockWrap" class="m-sub" style="display:none;align-items:center;gap:4px;margin:0;color:var(--danger)"><input type="checkbox" id="cdLockAck"/>确认可能中断管理连接</label>
        <span style="flex:1"></span>
        <button type="button" class="tb" id="cdCsv" disabled>导出结果 CSV</button>
        <button type="button" class="tb" id="cdRoll" disabled>生成回滚变更单</button>
        <button type="button" class="tb primary" id="cdRun" disabled><i class="ic" data-ic="terminal"></i>执行下发</button>
        <button type="button" class="tb" data-act="close">关闭</button>
      </div>
    </div>`;
  root.appendChild(ov);
  ov.tabIndex = -1; ov.focus();
  // 下发进行中禁止关窗（遮罩/Esc/关闭按钮同口径）：误关会丢掉结果视图与「生成回滚变更单」唯一入口
  const close = () => { if (runBtn && !runBtn.disabled) { toast('下发进行中：请等待完成后再关闭'); return; } ov.remove(); };
  ov.addEventListener('pointerdown', (e) => { if (e.target === ov) close(); });
  ov.addEventListener('keydown', (e) => { if (e.key === 'Escape') { e.stopPropagation(); close(); } });
  ov.querySelector('[data-act=close]').onclick = close;

  const devEl = ov.querySelector('#cdDev'), vEl = ov.querySelector('#cdVendor');
  const userEl = ov.querySelector('#cdUser'), passEl = ov.querySelector('#cdPass');
  const cdCred = bindCredPicker(ov, 'cd');
  hydrateCredPickers(ov);
  const saveEl = ov.querySelector('#cdSave'), verifyEl = ov.querySelector('#cdVerify');
  const planEl = ov.querySelector('#cdPlan'), prevEl = ov.querySelector('#cdPrev');
  const baseEl = ov.querySelector('#cdBase'), skipEl = ov.querySelector('#cdSkip');
  const ackEl = ov.querySelector('#cdAck'), warnAckEl = ov.querySelector('#cdWarnAck'), lockAckEl = ov.querySelector('#cdLockAck');
  const warnWrap = ov.querySelector('#cdWarnWrap'), lockWrap = ov.querySelector('#cdLockWrap');
  const runBtn = ov.querySelector('#cdRun'), csvBtn = ov.querySelector('#cdCsv'), rollBtn = ov.querySelector('#cdRoll');
  const preEl = ov.querySelector('#cdPre');            // 前置命令：与变更行同一套禁止清单
  let baseline = { text: '', name: '', error: '' };   // 当前设备的基线（最近一次配置备份）
  let preview = null;                                  // 最近一次 dry-run 结果
  let parsed = { ok: true, lines: [], skipped: { comment: 0, blank: 0, dup: 0, mode: 0, save: 0 } };
  let lastResult = null;                               // 最近一次下发结果（含 backupFile）
  let baseToken = 0;

  const cur = () => cands[parseInt(devEl.value, 10)] || cands[0];
  const curDevice = () => { const c = cur(); return { device: String(c.node.name || c.node.id), ...c }; };
  /** 目标设备变化：预填凭据与厂家、重新拉基线 */
  const syncDevice = async () => {
    const c = cur();
    vEl.value = VK.indexOf(c.node.vendor) >= 0 ? c.node.vendor : 'huawei';
    userEl.value = c.cred ? c.cred.username : (userEl.value || 'admin');
    passEl.value = c.cred ? (c.cred.password || '') : passEl.value;
    const tok = ++baseToken;
    baseline = { text: '', name: '', error: '' };
    if (!c.host) { baseEl.innerHTML = '<span style="color:var(--danger)">该设备没有管理地址，无法下发。</span>'; return; }
    baseEl.textContent = '基线：读取最近一次配置备份…';
    const b = await deployBaselineOf(String(c.node.name || c.node.id), c.host);
    if (tok !== baseToken) return;                     // 设备已切换：丢弃过期结果
    baseline = b;
    baseEl.innerHTML = baseline.text
      ? '基线：<b>' + U.escHtml(baseline.name) + '</b>（' + U.cfgSplit(baseline.text).length + ' 行，用于 dry-run 预判与回滚生成）'
      : (baseline.error
        ? '<span style="color:#f59e0b">基线：读取失败（' + U.escHtml(baseline.error) + '）——仍可下发，但 dry-run 无法预判、失败后也无法自动生成回滚</span>'
        : '<span style="color:#f59e0b">基线：该设备还没有配置备份——下发时会先强制备份一次（拿不到基线即中止）；dry-run 暂无对比基准</span>');
    refreshPreview();
  };
  /** 变更集与基线 → dry-run 预览 + 可执行性判定 */
  const refreshPreview = () => {
    if (lastResult) return;                            // 结果视图展示中：不覆盖（点「返回预览」才刷新）
    parsed = U.parseChangeSet(planEl.value);
    const sk = parsed.skipped || {};
    const skTxt = [];
    if (sk.comment) skTxt.push('注释 ' + sk.comment);
    if (sk.blank) skTxt.push('空行 ' + sk.blank);
    if (sk.dup) skTxt.push('重复 ' + sk.dup);
    if (sk.mode) skTxt.push('模式控制 ' + sk.mode);
    if (sk.save) skTxt.push('保存命令 ' + sk.save);
    skipEl.textContent = skTxt.length ? '（已忽略：' + skTxt.join('、') + '）' : '';
    if (!parsed.ok) {
      preview = null;
      prevEl.innerHTML = '<div class="bk-empty" style="color:var(--danger)">变更集解析失败：' + U.escHtml(parsed.error) + '</div>';
      updateRunState();
      return;
    }
    if (!parsed.lines.length) {
      preview = null;
      prevEl.innerHTML = '<div class="bk-empty">' + (planEl.value.trim() ? '没有可下发的配置行（整份内容都是注释 / 空行 / 模式控制命令）。' : '粘贴或填充变更集后自动预判（不连接设备）。') + '</div>';
      updateRunState();
      return;
    }
    const c = cur();
    preview = U.deployPreview(parsed.lines, baseline.text, vEl.value, c.host);
    const risk = preview.risk;
    const KIND = { add: ['新增', 'var(--ok,#22c55e)'], modify: ['覆盖', '#f59e0b'], remove: ['删除', 'var(--danger)'], same: ['幂等', 'var(--muted)'], context: ['上下文', 'var(--muted)'] };
    const head = '<div class="m-sub" style="margin:0 0 4px">将下发 <b>' + preview.count + '</b> 行'
      + '（新增 <b>' + preview.add + '</b> · 覆盖 <b>' + preview.modify + '</b> · 删除/关闭 <b style="color:' + (preview.remove ? 'var(--danger)' : 'inherit') + '">' + preview.remove + '</b> · 幂等 ' + preview.same + '）'
      + (preview.noBaseline ? ' · <b style="color:#f59e0b">无基线，无法预判差异</b>' : '')
      + (preview.persist ? ' · 含保存命令' : '') + '</div>';
    const issues = [];
    if ((parsed.hard || []).length) { /* 硬禁止已在 check 阶段拦截，这里不会到 */ }
    for (const h of (parsed.hard || [])) issues.push('<div style="color:var(--danger)">⛔ 禁止下发：' + U.escHtml(h.line) + '（' + U.escHtml(h.why) + '）</div>');
    for (const w of (preview.risk.selfLock ? risk.why : [])) issues.push('<div style="color:var(--danger)">⚠ ' + U.escHtml(w) + '</div>');
    const rows = preview.rows.slice(0, 60).map((r, i) => {
      const k = KIND[r.kind] || ['', ''];
      return '<tr><td style="text-align:right;opacity:.6">' + (i + 1) + '</td>'
        + '<td><code style="font-size:12px">' + U.escHtml(r.text) + '</code></td>'
        + '<td style="color:' + k[1] + '">' + k[0] + '</td>'
        + '<td style="opacity:.75">' + U.escHtml(r.note || '') + '</td></tr>';
    }).join('');
    prevEl.innerHTML = head + issues.join('')
      + '<table class="nb-table" style="margin-top:4px"><tr><th style="width:36px">#</th><th>配置行</th><th style="width:60px">性质</th><th>说明</th></tr>' + rows + '</table>'
      + (preview.rows.length > 60 ? '<div class="bk-empty">（仅显示前 60 行，共 ' + preview.rows.length + ' 行）</div>' : '');
    updateRunState();
  };
  /** 执行按钮可用性：解析通过 + 无硬禁止（变更行与前置命令同口径）+ 必勾选项齐备 */
  const updateRunState = () => {
    const gate = parsed.ok ? U.checkChangeSet(parsed.lines || []) : { ok: false, warn: [] };
    const hasLines = !!(parsed.ok && parsed.lines && parsed.lines.length);
    // 前置命令与变更行同属"要发到设备上的东西"：一并过闸门（主进程还有一遍独立校验）
    const pre = preEl ? String(preEl.value || '').trim() : '';
    const preHit = pre ? U.checkChangeSet([pre]) : null;
    const preBad = !!(preHit && preHit.ok === false);
    const needWarn = hasLines && (gate.warn || []).length > 0;
    const needLock = hasLines && !!(preview && preview.risk.selfLock);
    warnWrap.style.display = needWarn ? 'flex' : 'none';
    lockWrap.style.display = needLock ? 'flex' : 'none';
    if (!needWarn) warnAckEl.checked = false;
    if (!needLock) lockAckEl.checked = false;
    const gateOk = hasLines && gate.ok !== false && !preBad && (!needWarn || warnAckEl.checked) && (!needLock || lockAckEl.checked);
    runBtn.disabled = !(gateOk && ackEl.checked);
    runBtn.title = !hasLines ? '请先填写变更集'
      : (preBad ? ('禁止下发：前置命令 ' + preHit.error)
        : (gate.ok === false ? ('禁止下发：' + gate.error)
          : (!ackEl.checked ? '请先勾选「我已核对预览与风险」' : '')));
  };

  ov.querySelector('#cdGen').onclick = () => {
    const c = cur();
    const text = U.generateConfigs(state.nodes, state.links, vEl.value, { only: new Set([c.node.id]) });
    if (!text || !text.trim()) { toast('该设备没有可生成的配置（缺少接口/地址等信息）'); return; }
    planEl.value = text;
    lastResult = null;
    refreshPreview();
    toast('已按当前拓扑生成该设备的配置片段，请核对后再下发');
  };
  ov.querySelector('#cdWipe').onclick = () => { planEl.value = ''; lastResult = null; rollBtn.disabled = true; refreshPreview(); };
  ackEl.onchange = updateRunState;
  warnAckEl.onchange = updateRunState;
  lockAckEl.onchange = updateRunState;
  // 输入防抖：变更集较大时避免每次按键都全量预判；**编辑后原确认作废**（必须重新核对预览）
  let deb = 0;
  planEl.addEventListener('input', () => {
    lastResult = null; rollBtn.disabled = true;
    ackEl.checked = false;
    clearTimeout(deb);
    // 定时器 id 归零：点击「执行」时据此判断"是否还在防抖窗口内"（见 runBtn.onclick）
    deb = setTimeout(() => { deb = 0; refreshPreview(); }, 250);
  });
  devEl.onchange = () => { lastResult = null; rollBtn.disabled = true; ackEl.checked = false; syncDevice(); };
  vEl.onchange = () => { ackEl.checked = false; refreshPreview(); };
  // 前置命令改动即时复查（禁止下发时按钮直接置灰并给出原因，避免走到连接设备才发现）
  if (preEl) preEl.addEventListener('input', updateRunState);

  /** 结果视图：逐行成功/失败 + 设备回显 */
  const renderResult = (r) => {
    const head = r.ok
      ? '<div style="color:var(--ok,#22c55e);margin-bottom:4px"><b>✓ 下发成功</b>：' + r.appliedCount + ' 行 · 前置备份 ' + U.escHtml(r.backupFile || '未入库') + ' · 保存配置 ' + (saveEl.checked ? (r.saved.ok ? '成功' : '失败') : '未执行') + ' · 回采 ' + (r.post && r.post.ok ? '成功' : (verifyEl.checked ? '失败' : '未执行')) + (r.maskedCount ? ' · 记录已打码 ' + r.maskedCount + ' 行' : '') + '</div>'
      : '<div style="color:var(--danger);margin-bottom:4px"><b>✕ 下发未完成</b>：' + U.escHtml(r.error || '未知错误') + '（剩余 ' + (r.remaining || 0) + ' 行未下发）· 前置备份 ' + U.escHtml(r.backupFile || (r.backup && r.backup.ok ? '未入库' : '未取得')) + (r.backup && r.backup.error ? '（' + U.escHtml(r.backup.error) + '）' : '') + '</div>';
    const rows = (r.applied || []).map((a, i) => '<tr>'
      + '<td style="text-align:right;opacity:.6">' + (i + 1) + '</td>'
      + '<td><code style="font-size:12px">' + U.escHtml(a.line) + '</code></td>'
      + '<td>' + (a.ok ? '<span style="color:var(--ok,#22c55e)">✓</span>' : '<span style="color:var(--danger)">✕</span>') + '</td>'
      + '<td style="color:var(--danger);font-size:12px">' + U.escHtml(a.error || '') + '</td>'
      + '<td>' + (a.out ? '<button type="button" class="tb nsv-mini-btn" data-out="' + i + '">回显</button>' : '') + '</td></tr>').join('');
    const extra = [];
    if (r.saved && saveEl.checked) extra.push('<div class="m-sub" style="margin:4px 0">保存配置：' + (r.saved.ok ? '成功' : '<span style="color:var(--danger)">失败：' + U.escHtml(r.saved.error || '') + '</span>') + '</div>');
    if (r.post && verifyEl.checked) extra.push('<div class="m-sub" style="margin:2px 0">回采校验：' + (r.post.ok ? '已取回 ' + r.post.content.split('\n').length + ' 行运行配置' : '<span style="color:var(--danger)">失败：' + U.escHtml(r.post.error || '') + '</span>') + '</div>');
    if (r.recordError) extra.push('<div class="m-sub" style="margin:2px 0;color:#f59e0b">审计记录写入失败：' + U.escHtml(r.recordError) + '（本次下发未留痕，请检查磁盘）</div>');
    prevEl.innerHTML = head + extra.join('')
      + '<table class="nb-table"><tr><th style="width:36px">#</th><th>配置行</th><th style="width:40px">结果</th><th>失败原因</th><th style="width:56px">设备</th></tr>' + rows + '</table>'
      + '<div style="margin-top:6px"><button type="button" class="tb nsv-mini-btn" id="cdBack">← 返回预览</button></div>';
    const back = prevEl.querySelector('#cdBack');
    if (back) back.onclick = () => { lastResult = null; refreshPreview(); };
    prevEl.querySelectorAll('button[data-out]').forEach(b => {
      b.onclick = () => {
        const a = (r.applied || [])[parseInt(b.dataset.out, 10)];
        if (a) deployShowOutput(a);
      };
    });
  };
  const deployShowOutput = (a) => {
    const v = document.createElement('div');
    v.className = 'overlay';
    v.innerHTML = '<div class="modal" role="dialog" style="width:820px;height:70vh;display:flex;flex-direction:column">'
      + '<h3>命令回显</h3><div class="m-sub"><code>' + U.escHtml(a.line) + '</code></div>'
      + '<pre class="nsv-view" style="flex:1;overflow:auto" spellcheck="false">' + (a.out ? U.escHtml(a.out) : '（无回显）') + '</pre>'
      + '<div class="m-actions"><button type="button" class="tb" data-act="close">关闭</button></div></div>';
    $('#modalRoot').appendChild(v);
    v.tabIndex = -1; v.focus();
    const vc = () => v.remove();
    v.addEventListener('pointerdown', (e) => { if (e.target === v) vc(); });
    v.addEventListener('keydown', (e) => { if (e.key === 'Escape') { e.stopPropagation(); vc(); } });
    v.querySelector('[data-act=close]').onclick = vc;
  };

  runBtn.onclick = async () => {
    const c = cur();
    if (!c.host) { toast('该设备没有管理地址'); return; }
    if (!parsed.ok || !parsed.lines.length) { toast('变更集为空或解析失败'); return; }
    // 输入防抖窗口（250ms）内点击：parsed/preview 还是编辑前的内容，照此下发等于**静默下发旧变更集**。
    // 先把预览刷新到最新，并要求用户重新核对（与「编辑后原确认作废」的语义一致）。
    if (deb) { clearTimeout(deb); deb = 0; refreshPreview(); toast('变更集刚编辑过，已刷新预览——请重新核对后再执行'); return; }
    const gate = U.checkChangeSet(parsed.lines);
    if (!gate.ok) { toast('已拦截：' + gate.error); return; }
    const preTxt = preEl ? String(preEl.value || '').trim() : '';
    const preGate = preTxt ? U.checkChangeSet([preTxt]) : null;
    if (preGate && preGate.ok === false) { toast('已拦截：' + preGate.error); return; }
    const port = c.port;
    const proto = c.protocol;
    // 账号来源：手填 / 设备监控配置（预填在上方字段里）优先；字段为空时才回落到凭据库档案
    const cdPatch = (!userEl.value.trim() && !passEl.value && cdCred.any()) ? cdCred.patch() : {};
    const user = userEl.value.trim() || (c.cred ? c.cred.username : '');
    const pass = passEl.value || (c.cred ? c.cred.password : '');
    if (!user && !cdPatch.credId) { toast('请填写账号，或在「凭据库」里选一条档案'); return; }
    runBtn.disabled = true; csvBtn.disabled = true; rollBtn.disabled = true;
    lastResult = null;
    prevEl.innerHTML = '<div class="bk-empty">下发中：' + U.escHtml(c.node.name) + '（' + U.escHtml(c.host) + '）——先强制备份当前运行配置，再逐行下发 ' + parsed.lines.length + ' 行…</div>';
    let r;
    try {
      r = await window.topoDeploy.run(Object.assign({
        device: String(c.node.name || c.node.id), deviceId: c.node.id, host: c.host, port, protocol: proto,
        username: user, password: pass,
        privateKey: c.cred && c.cred.authMode === 'key' ? c.cred.privateKey : '',
        keyPassphrase: c.cred ? c.cred.keyPass : '',
        encoding: c.cred ? c.cred.encoding : '',
        vendor: vEl.value,
        preCmd: preTxt,
        lines: parsed.lines.map(l => l.text),
        plan: planEl.value,
        kind: 'change',
        // 主进程会按收到的行自行判定是否需要告警类确认，并核对这些标记（UI 勾选只是第一道）
        ackWarn: warnAckEl.checked, ackSelfLock: lockAckEl.checked,
        doSave: saveEl.checked, verify: verifyEl.checked,
        expectFp: trustedFpOf(c.host, port)
      }, cdPatch));
    } catch (e) {
      r = { ok: false, error: String((e && e.message) || e), applied: [], appliedCount: 0, remaining: parsed.lines.length, backup: {}, saved: {}, post: {} };
    }
    if (r && r.fingerprint && r.fingerprint.fp) rememberTrustedFp(r.fingerprint.host || c.host, r.fingerprint.port, r.fingerprint.fp);
    lastResult = r;
    renderResult(r);
    ackEl.checked = false;
    updateRunState();
    csvBtn.disabled = false;
    rollBtn.disabled = !(r && r.backupFile);          // 有前置备份才谈得上回滚
    toast(r.ok ? '下发完成：' + r.appliedCount + ' 行' : ('下发未完成：' + (r.error || '未知错误')));
  };

  csvBtn.onclick = () => {
    if (!lastResult) { toast('还没有下发结果'); return; }
    const r = lastResult, c = cur();
    const rows = [['设备', '地址', '厂家', '序号', '配置行', '结果', '失败原因', '设备回显', '下发时间']];
    const ts = new Date().toLocaleString();
    (r.applied || []).forEach((a, i) => {
      rows.push([String(c.node.name || c.node.id), c.host || '', (U.DEPLOY_VENDORS[vEl.value] || {}).label || '', String(i + 1), a.line, a.ok ? '成功' : '失败', a.error || '', a.out || '', ts]);
    });
    if (!(r.applied || []).length) rows.push([String(c.node.name || c.node.id), c.host || '', '', '', '', '未下发', r.error || '', '', ts]);
    U.download('配置变更下发_' + U.fmtDate() + '.csv', new Blob([U.buildCSV(rows)], { type: 'text/csv;charset=utf-8' }));
    toast('已导出下发结果 CSV（' + (rows.length - 1) + ' 行）');
  };

  rollBtn.onclick = async () => {
    const r = lastResult, c = cur();
    if (!r || !r.backupFile) { toast('没有可用的前置备份，无法生成回滚变更单'); return; }
    const bd = await window.topoConfigBackup.read(String(c.node.name || c.node.id), c.host, r.backupFile);
    if (!bd.ok) { toast('读取前置备份失败：' + (bd.error || '')); return; }
    const rb = U.buildRollback(parsed.lines, bd.content, vEl.value);
    if (!rb.ok) { toast(rb.error); return; }
    deployShowRollback(rb, r, c);
  };
  /** 回滚变更单预览：确认后载入变更集（回滚同样走 dry-run → 备份 → 下发，不是旁路） */
  const deployShowRollback = (rb, r, c) => {
    const v = document.createElement('div');
    v.className = 'overlay';
    v.innerHTML = '<div class="modal" role="dialog" style="width:860px;height:80vh;display:flex;flex-direction:column">'
      + '<h3>回滚变更单（依 ' + U.escHtml(r.backupFile) + ' 生成）</h3>'
      + '<div class="m-sub">对本次已下发的 ' + (r.appliedCount || 0) + ' 行逐行求逆、逆序下发：可自动回滚 <b>' + rb.reversible + '</b> 行' + (rb.manual.length ? '，<b style="color:#f59e0b">' + rb.manual.length + ' 行无法自动求逆</b>（已作为注释列在下方，不会下发）' : '') + '。载入后<b>不会立即下发</b>，仍需核对预览并点「执行下发」。</div>'
      + '<pre style="flex:1;overflow:auto;font-family:ui-monospace,Consolas,monospace;font-size:12.5px;border:1px solid var(--border);border-radius:8px;padding:8px" spellcheck="false">' + U.escHtml(rb.text) + '</pre>'
      + (rb.manual.length ? '<div class="m-sub" style="color:#f59e0b">需人工处理：' + rb.manual.map(m => U.escHtml(m.line) + '（' + U.escHtml(m.why) + '）').join('；') + '</div>' : '')
      + '<div class="m-actions"><span class="m-sub" style="margin:0;flex:1">提示：部分平台不接受带参数的 undo/no 形式，个别行下发失败时按结果报告手工处理。</span>'
      + '<button type="button" class="tb primary" id="rbLoad">载入到变更集</button><button type="button" class="tb" data-act="close">关闭</button></div></div>';
    $('#modalRoot').appendChild(v);
    v.tabIndex = -1; v.focus();
    const vc = () => v.remove();
    v.addEventListener('pointerdown', (e) => { if (e.target === v) vc(); });
    v.addEventListener('keydown', (e) => { if (e.key === 'Escape') { e.stopPropagation(); vc(); } });
    v.querySelector('[data-act=close]').onclick = vc;
    v.querySelector('#rbLoad').onclick = () => {
      planEl.value = rb.text;
      lastResult = null;
      rollBtn.disabled = true;
      vc();
      refreshPreview();
      toast('回滚变更单已载入：请核对预览后执行（记为回滚下发）');
    };
  };

  ov.querySelector('#cdHist').onclick = () => openDeployHistory({
    onLoad: (plan) => { planEl.value = plan; lastResult = null; rollBtn.disabled = true; refreshPreview(); }
  });

  // 预填变更集（备份中心「恢复此备份」入口）：先于首次 syncDevice，拉到基线后 refreshPreview 即用该内容预判
  if (preset.plan) planEl.value = String(preset.plan);
  setTimeout(async () => { await syncDevice(); planEl.focus(); }, 60);
}

/** 下发记录（审计）浏览器：列表 / 详情 / 载入变更集 / 导出 / 删除 / 打开目录 */
function openDeployHistory(opts) {
  opts = opts || {};
  if (!(window.topoDeploy && window.topoDeploy.history)) { toast('下发记录需要桌面版（Electron）环境'); return; }
  const root = $('#modalRoot');
  const ov = document.createElement('div');
  ov.className = 'overlay';
  ov.innerHTML = `
    <div class="modal" role="dialog" style="width:1000px;height:82vh;display:flex;flex-direction:column">
      <h3>配置变更下发记录</h3>
      <div class="m-sub">每次下发（含回滚）一条记录：设备 / 厂家 / 逐行结果 / 前置备份文件名 / 保存与回采结论。记录在落盘前对 <code>password</code>、<code>community</code> 等口令类内容打码（打码行数见「打码」列）。</div>
      <div id="dhList" style="flex:1;overflow:auto;border-top:1px solid var(--border);padding-top:6px"><div class="bk-empty">读取中…</div></div>
      <div class="m-actions">
        <button type="button" class="tb" id="dhFolder">打开记录目录</button>
        <button type="button" class="tb" id="dhCsv" disabled>导出记录清单 CSV</button>
        <button type="button" class="tb" id="dhClear">清空记录</button>
        <span style="flex:1"></span>
        <button type="button" class="tb" data-act="close">关闭</button>
      </div>
    </div>`;
  root.appendChild(ov);
  ov.tabIndex = -1; ov.focus();
  const close = () => ov.remove();
  ov.addEventListener('pointerdown', (e) => { if (e.target === ov) close(); });
  ov.addEventListener('keydown', (e) => { if (e.key === 'Escape') { e.stopPropagation(); close(); } });
  ov.querySelector('[data-act=close]').onclick = close;
  const listEl = ov.querySelector('#dhList'), csvBtn = ov.querySelector('#dhCsv');
  let items = [];
  const fmtT = (ts) => { try { return new Date(ts).toLocaleString(); } catch (e) { return String(ts || ''); } };
  const render = () => {
    if (!items.length) { listEl.innerHTML = '<div class="bk-empty">还没有下发记录。</div>'; csvBtn.disabled = true; return; }
    csvBtn.disabled = false;
    const rows = items.map((it, i) => '<tr>'
      + '<td>' + (it.ok ? '<b style="color:var(--ok,#22c55e)">✓ 成功</b>' : '<b style="color:var(--danger)">✕ 失败</b>') + '</td>'
      + '<td>' + U.escHtml(it.device || '') + '<div style="opacity:.6;font-size:11.5px">' + U.escHtml(it.host || '') + '</div></td>'
      + '<td>' + U.escHtml(it.vendorLabel || '') + '</td>'
      + '<td>' + (it.kind === 'rollback' ? '<span style="color:#f59e0b">回滚</span>' : '变更') + '</td>'
      + '<td>' + it.appliedCount + '/' + it.lineCount + (it.failedAt ? '（第 ' + (it.failedAt + 1) + ' 行失败）' : '') + '</td>'
      + '<td>' + (it.backupFile ? '<code style="font-size:11.5px">' + U.escHtml(it.backupFile) + '</code>' : '<span style="color:#f59e0b">无</span>') + '</td>'
      + '<td>' + (it.saved ? '✓' : '—') + '</td>'
      + '<td>' + (it.maskedCount ? it.maskedCount : '—') + '</td>'
      + '<td>' + U.escHtml(fmtT(it.ts)) + '</td>'
      + '<td><button type="button" class="tb nsv-mini-btn" data-view="' + i + '">详情</button>'
      + '<button type="button" class="tb nsv-mini-btn" data-load="' + i + '">载入</button>'
      + '<button type="button" class="tb nsv-mini-btn" data-del="' + i + '">删除</button></td></tr>').join('');
    listEl.innerHTML = '<table class="nb-table"><tr><th>结果</th><th>设备</th><th>厂家</th><th>类型</th><th>行数</th><th>前置备份</th><th>已保存</th><th>打码</th><th>时间</th><th>操作</th></tr>' + rows + '</table>'
      + (items.length >= 200 ? '<div class="bk-empty">（仅显示最近 200 条）</div>' : '');
    listEl.querySelectorAll('button[data-view]').forEach(b => { b.onclick = () => viewRec(items[parseInt(b.dataset.view, 10)]); });
    listEl.querySelectorAll('button[data-load]').forEach(b => {
      b.onclick = async () => {
        const it = items[parseInt(b.dataset.load, 10)];
        let rd;
        try { rd = await window.topoDeploy.record(it.name); } catch (e) { toast('读取记录失败：' + String((e && e.message) || e), 'error'); return; }
        if (!rd.ok) { toast('读取记录失败：' + (rd.error || '')); return; }
        if (typeof opts.onLoad === 'function') { opts.onLoad(String(rd.rec.plan || rd.rec.lines.join('\n'))); close(); toast('已载入该次变更集：请核对后重新下发'); }
        else toast('请从「配置变更下发…」面板打开记录后再载入');
      };
    });
    listEl.querySelectorAll('button[data-del]').forEach(b => {
      b.onclick = async () => {
        const it = items[parseInt(b.dataset.del, 10)];
        let r;
        try { r = await window.topoDeploy.recordRemove(it.name); } catch (e) { toast('删除失败：' + String((e && e.message) || e), 'error'); return; }
        if (!r.ok) { toast('删除失败：' + (r.error || '')); return; }
        items = items.filter(x => x.name !== it.name);
        render();
      };
    });
  };
  const viewRec = async (it) => {
    let rd;
    try { rd = await window.topoDeploy.record(it.name); } catch (e) { toast('读取记录失败：' + String((e && e.message) || e), 'error'); return; }
    if (!rd.ok) { toast('读取记录失败：' + (rd.error || '')); return; }
    const rec = rd.rec;
    const v = document.createElement('div');
    v.className = 'overlay';
    const lines = (rec.applied || []).map((a, i) => '<tr><td style="text-align:right;opacity:.6">' + (i + 1) + '</td><td><code style="font-size:12px">' + U.escHtml(a.line) + '</code></td><td>' + (a.ok ? '<span style="color:var(--ok,#22c55e)">✓</span>' : '<span style="color:var(--danger)">✕</span>') + '</td><td style="color:var(--danger);font-size:12px">' + U.escHtml(a.error || '') + '</td></tr>').join('');
    v.innerHTML = '<div class="modal" role="dialog" style="width:900px;height:82vh;display:flex;flex-direction:column">'
      + '<h3>' + U.escHtml(rec.device) + '（' + U.escHtml(rec.host) + '）' + (rec.kind === 'rollback' ? ' · 回滚下发' : ' · 配置变更') + '</h3>'
      + '<div class="m-sub">' + U.escHtml(rec.at || '') + ' · ' + U.escHtml(rec.vendorLabel || '') + ' · ' + U.escHtml(rec.protocol) + ':' + rec.port + ' · 账号 ' + U.escHtml(rec.user || '') + ' · ' + (rec.result.ok ? '成功 ' + rec.result.appliedCount + '/' + rec.lineCount + ' 行' : '失败：' + U.escHtml(rec.result.error || '')) + (rec.maskedCount ? ' · 已打码 ' + rec.maskedCount + ' 行' : '') + '</div>'
      + '<div class="m-sub">前置备份：' + (rec.backup.file ? '<code>' + U.escHtml(rec.backup.file) + '</code>' : '<span style="color:#f59e0b">未入库</span>' + (rec.backup.error ? '（' + U.escHtml(rec.backup.error) + '）' : '')) + ' · 保存配置：' + (rec.saved.ok ? '成功' : (rec.saved.error ? '失败' : '未执行')) + ' · 回采：' + (rec.verify.ok ? '成功' : (rec.verify.error ? '失败' : '未执行')) + '</div>'
      + '<div style="flex:1;overflow:auto;border-top:1px solid var(--border);padding-top:4px"><table class="nb-table"><tr><th style="width:36px">#</th><th>配置行</th><th style="width:40px">结果</th><th>失败原因</th></tr>' + lines + '</table></div>'
      + '<div class="m-actions"><button type="button" class="tb" id="dhPlan">查看变更集原文</button><span style="flex:1"></span><button type="button" class="tb" data-act="close">关闭</button></div></div>';
    $('#modalRoot').appendChild(v);
    v.tabIndex = -1; v.focus();
    const vc = () => v.remove();
    v.addEventListener('pointerdown', (e) => { if (e.target === v) vc(); });
    v.addEventListener('keydown', (e) => { if (e.key === 'Escape') { e.stopPropagation(); vc(); } });
    v.querySelector('[data-act=close]').onclick = vc;
    v.querySelector('#dhPlan').onclick = () => {
      const w = document.createElement('div');
      w.className = 'overlay';
      w.innerHTML = '<div class="modal" role="dialog" style="width:820px;height:70vh;display:flex;flex-direction:column">'
        + '<h3>变更集原文（已打码）</h3><pre style="flex:1;overflow:auto;font-family:ui-monospace,Consolas,monospace;font-size:12.5px;border:1px solid var(--border);border-radius:8px;padding:8px" spellcheck="false">' + U.escHtml(rec.plan || '') + '</pre>'
        + '<div class="m-actions"><button type="button" class="tb" data-act="close">关闭</button></div></div>';
      $('#modalRoot').appendChild(w);
      w.tabIndex = -1; w.focus();
      const wc = () => w.remove();
      w.addEventListener('pointerdown', (e) => { if (e.target === w) wc(); });
      w.addEventListener('keydown', (e) => { if (e.key === 'Escape') { e.stopPropagation(); wc(); } });
      w.querySelector('[data-act=close]').onclick = wc;
    };
  };
  const load = async () => {
    try {
      const r = await window.topoDeploy.history(200);
      items = (r && r.items) || [];
    } catch (e) { items = []; }
    render();
  };
  ov.querySelector('#dhFolder').onclick = () => { if (window.topoDeploy.openFolder) window.topoDeploy.openFolder().catch(() => {}); };
  ov.querySelector('#dhClear').onclick = async () => {
    if (!items.length) { toast('没有记录可清空'); return; }
    let r;
    try { r = await window.topoDeploy.clear(); } catch (e) { toast('清空失败：' + String((e && e.message) || e), 'error'); return; }
    if (!r.ok) { toast('清空失败：' + (r.error || '')); return; }
    items = []; render(); toast('已清空下发记录');
  };
  csvBtn.onclick = () => {
    if (!items.length) return;
    const rows = [['时间', '设备', '地址', '厂家', '类型', '结果', '成功行', '总行数', '失败行', '前置备份', '已保存', '打码行', '错误']];
    for (const it of items) {
      rows.push([fmtT(it.ts), it.device || '', it.host || '', it.vendorLabel || '', it.kind === 'rollback' ? '回滚' : '变更',
        it.ok ? '成功' : '失败', String(it.appliedCount), String(it.lineCount), it.failedAt ? String(it.failedAt + 1) : '',
        it.backupFile || '', it.saved ? '是' : '否', String(it.maskedCount || 0), it.error || '']);
    }
    U.download('下发记录_' + U.fmtDate() + '.csv', new Blob([U.buildCSV(rows)], { type: 'text/csv;charset=utf-8' }));
    toast('已导出 ' + items.length + ' 条记录');
  };
  load();
}

/* ================= 拓扑自动发现（种子设备 + 凭据池 → 递归爬 LLDP/CDP 邻居 → 合并进拓扑） =================
 * 与「从邻居表导入」的关系：那个是**单台**设备手工/自动采集一次；这里是**多台递归**测绘——
 * 从种子出发按 LLDP/CDP 的「对端管理地址」下钻 N 层，最后一并合并进当前拓扑。
 * 关键前提：邻居表必须带对端管理地址（verbose 形态）才能继续下钻；只有名称的邻居会进结果但不再展开。
 * 爬取状态机（层数/去重/升格/上限）在 U.createDiscovery（纯逻辑，单测覆盖）；这里只负责 I/O 与界面。 */
const DISCO_CMDS = {
  auto: ['display lldp neighbor', 'display lldp neighbor-information verbose', 'show lldp neighbors detail', 'show cdp neighbors detail'],
  huawei: ['screen-length 0 temporary', 'display lldp neighbor'],
  h3c: ['screen-length disable', 'display lldp neighbor-information verbose'],
  cisco: ['terminal length 0', 'show lldp neighbors detail', 'show cdp neighbors detail'],
  ruijie: ['terminal length 0', 'show lldp neighbors detail', 'show cdp neighbors detail']
};
const DISCO_VERSION_CMD = { huawei: 'display version', h3c: 'display version', cisco: 'show version', ruijie: 'show version', auto: 'display version' };
/** 凭据池解析：每行「账号 密码」（空格/逗号/制表符分隔），最多 5 组 */
function parseCredPool(text) {
  const out = [];
  for (const raw of String(text == null ? '' : text).replace(/\r\n?/g, '\n').split('\n')) {
    const t = raw.trim();
    if (!t || /^#/.test(t)) continue;
    const parts = t.split(/[\s,;|]+/).filter(Boolean);
    if (!parts.length) continue;
    out.push({ username: parts[0].slice(0, 128), password: parts.slice(1).join(' ').slice(0, 256) });
    if (out.length >= 5) break;
  }
  return out;
}
function openTopoDiscovery() {
  if (!(window.topoShell && window.topoShell.runOneShot)) { toast('拓扑自动发现需要桌面版（Electron）环境'); return; }
  const seedCands = state.nodes.filter(n => U.nodeMgmts(n).length).map(n => ({ node: n, host: U.nodeMgmts(n)[0], cred: monitorCredOf(n.id) }));
  const root = $('#modalRoot');
  const ov = document.createElement('div');
  ov.className = 'overlay';
  const vOpts = Object.keys(DISCO_CMDS).map(k => `<option value="${k}">${{ auto: '自动尝试', huawei: '华为 VRP', h3c: 'H3C Comware', cisco: '思科 IOS', ruijie: '锐捷' }[k] || k}</option>`).join('');
  ov.innerHTML = `
    <div class="modal" role="dialog" style="width:1040px;height:88vh;display:flex;flex-direction:column">
      <h3>拓扑自动发现</h3>
      <div class="m-sub">从<b>种子设备</b>出发，自动登录并读取 LLDP / CDP 邻居表，沿邻居的<b>管理地址</b>递归下钻 N 层，最后把发现的设备与链路合并进当前拓扑（同名/同地址设备复用，已有节点回填管理地址与厂家）。纯本机操作，不上传任何数据。</div>
      <div class="frow" style="display:flex;gap:8px;align-items:flex-end;flex-wrap:wrap">
        <div class="frow" style="margin:0"><label>厂家命令集</label><select id="dcVendor">${vOpts}</select></div>
        <div class="frow" style="margin:0"><label>最大层数</label><select id="dcDepth">${[1, 2, 3, 4, 5].map(d => `<option value="${d}"${d === 2 ? ' selected' : ''}>${d} 层</option>`).join('')}</select></div>
        <div class="frow" style="margin:0"><label>并发</label><select id="dcConc">${[1, 2, 3, 4].map(c => `<option value="${c}"${c === 2 ? ' selected' : ''}>${c} 台</option>`).join('')}</select></div>
        <label style="display:flex;align-items:center;gap:4px;margin:0" title="同一会话内附带执行 show/display version，识别厂家与型号并回填到设备（更慢但结果更完整）"><input id="dcVer" type="checkbox" checked/>识别厂家/型号</label>
        <label style="display:flex;align-items:center;gap:4px;margin:0" title="只发现不合并：仅生成预览与 CSV，不动当前画布"><input id="dcDry" type="checkbox"/>仅预览（不改画布）</label>
      </div>
      <div style="display:flex;gap:10px;margin-top:4px">
        <div style="flex:1.2;min-width:0">
          <div class="m-sub" style="margin:0 0 2px">种子设备（勾选拓扑中已有管理地址的设备）</div>
          <div id="dcSeeds" style="max-height:92px;overflow:auto;border:1px solid var(--border);border-radius:8px;padding:6px 10px;font-size:12.5px;display:flex;flex-wrap:wrap;gap:4px 14px"></div>
        </div>
        <div style="flex:1;min-width:0">
          <div class="m-sub" style="margin:0 0 2px">手工种子（每行一台：<code>IP</code> 或 <code>IP 名称</code>）</div>
          <textarea id="dcManual" spellcheck="false" style="width:100%;height:92px;font-family:ui-monospace,Consolas,monospace;font-size:12px" placeholder="10.0.0.1 CORE&#10;10.0.0.2"></textarea>
        </div>
        <div style="flex:1;min-width:0">
          ${credPoolHtml('dc', credCache || [], { linesHeight: 44 })}
        </div>
      </div>
      <div id="dcProg" class="m-sub" style="margin:6px 0 2px;min-height:18px">待开始。</div>
      <div id="dcRes" style="flex:1;overflow:auto;border-top:1px solid var(--border);padding-top:6px;min-height:150px"><div class="bk-empty">点「开始发现」后，发现的设备与链路汇总在这里。</div></div>
      <div class="m-actions">
        <span id="dcHint" class="m-sub" style="margin:0;flex:1"></span>
        <button type="button" class="tb" id="dcCsv" disabled>导出发现结果 CSV</button>
        <button type="button" class="tb" id="dcStop" disabled>停止</button>
        <button type="button" class="tb primary" id="dcGo">开始发现</button>
        <button type="button" class="tb" id="dcMerge" disabled>合并进拓扑</button>
        <button type="button" class="tb" data-act="close">关闭</button>
      </div>
    </div>`;
  root.appendChild(ov);
  ov.tabIndex = -1; ov.focus();
  let busy = false; // 兼容旧引用：真正的运行标志是下方 running（此前守卫误判 busy 恒 false，运行中可关窗导致采集失控）
  const close = () => { if (busy || running) { toast('发现进行中：请先点「停止」'); return; } ov.remove(); };
  ov.addEventListener('pointerdown', (e) => { if (e.target === ov) close(); });
  ov.addEventListener('keydown', (e) => { if (e.key === 'Escape') { e.stopPropagation(); close(); } });
  ov.querySelector('[data-act=close]').onclick = close;

  const seedsEl = ov.querySelector('#dcSeeds'), manualEl = ov.querySelector('#dcManual');
  const dcPool = bindCredPool(ov, 'dc');
  hydrateCredPickers(ov);
  const vEl = ov.querySelector('#dcVendor'), depthEl = ov.querySelector('#dcDepth'), concEl = ov.querySelector('#dcConc');
  const verEl = ov.querySelector('#dcVer'), dryEl = ov.querySelector('#dcDry');
  const progEl = ov.querySelector('#dcProg'), resEl = ov.querySelector('#dcRes'), hintEl = ov.querySelector('#dcHint');
  const goBtn = ov.querySelector('#dcGo'), stopBtn = ov.querySelector('#dcStop'), csvBtn = ov.querySelector('#dcCsv'), mergeBtn = ov.querySelector('#dcMerge');
  seedsEl.innerHTML = seedCands.length
    ? seedCands.map((c, i) => `<label style="display:flex;align-items:center;gap:4px"><input type="checkbox" data-idx="${i}"${c.cred ? ' checked' : ''}/> ${U.escHtml(c.node.name)}<span style="opacity:.6">（${U.escHtml(c.host)}${c.cred ? ' · 有凭据' : ''}）</span></label>`).join('')
    : '<span class="bk-empty">拓扑中没有带管理地址的设备：可直接在右侧手工填写种子地址。</span>';
  let disco = null, running = false, stopFlag = false, merged = false;
  // 本次发现使用的凭据库档案顺序（开始发现时定：指定档案 + 按厂家命令集自动匹配的档案）
  let libCredIds = [];

  /** 该设备的候选凭据：监控配置优先，其次凭据库档案（只传 credId，主进程解析），最后手填池（按顺序） */
  const credsFor = (host, name) => {
    const node = state.nodes.find(n => String(n.name) === String(name));
    const mc = node ? monitorCredOf(node.id) : null;
    const out = [];
    if (mc && mc.host === host && (mc.username || mc.password)) out.push({ username: mc.username, password: mc.password, protocol: mc.protocol, port: mc.port, privateKey: mc.authMode === 'key' ? mc.privateKey : '', keyPassphrase: mc.keyPass });
    for (const id of libCredIds) out.push({ credId: id });
    for (const c of parseCredPool(dcPool.lines())) out.push({ username: c.username, password: c.password });
    if (!out.length) out.push({ username: 'admin', password: '' });
    return out;
  };
  const renderProgress = () => {
    if (!disco) return;
    const st = disco.stats();
    progEl.innerHTML = '已查询 <b>' + st.queried + '</b> / 共发现 <b>' + st.devices + '</b> 台（成功 ' + st.ok + ' · 失败 ' + st.failed + '）· 待查 ' + st.pending + ' · 链路 <b>' + st.links + '</b>'
      + (st.truncated ? ' · <b style="color:#f59e0b">已达设备数上限（60），未继续展开</b>' : '');
    hintEl.textContent = running ? '发现中…' : (st.queried ? '发现结束。' : '');
  };
  const renderResult = () => {
    if (!disco) return;
    const devs = disco.devices(), links = disco.links();
    if (!devs.length) { resEl.innerHTML = '<div class="bk-empty">尚未开始发现。</div>'; return; }
    const dRows = devs.map((d, i) => '<tr>'
      + '<td>' + (d.queried ? (d.ok ? '<span style="color:var(--ok,#22c55e)">✓</span>' : '<span style="color:var(--danger)">✕</span>') : (d.claimed ? '…' : '待查')) + '</td>'
      + '<td>' + U.escHtml(d.name || '（未知）') + (d.source === 'seed' ? ' <span style="opacity:.6">种子</span>' : '') + '</td>'
      + '<td>' + U.escHtml(d.host || '—') + '</td>'
      + '<td>' + d.depth + '</td>'
      + '<td>' + U.escHtml(d.discoveredFrom || '—') + '</td>'
      + '<td>' + d.neighborCount + '</td>'
      + '<td>' + U.escHtml([d.vendor, d.model].filter(Boolean).join(' / ') || '—') + '</td>'
      + '<td style="color:var(--danger);font-size:12px">' + U.escHtml(d.error || '') + '</td></tr>').join('');
    const lRows = links.map((l, i) => '<tr><td style="text-align:right;opacity:.6">' + (i + 1) + '</td>'
      + '<td>' + U.escHtml(l.aName || l.aHost || '?') + '</td><td><code style="font-size:12px">' + U.escHtml(l.aIf) + '</code></td>'
      + '<td>' + U.escHtml(l.bName || l.bHost || '?') + '</td><td><code style="font-size:12px">' + U.escHtml(l.bIf) + '</code></td>'
      + '<td>' + l.depth + '</td></tr>').join('');
    resEl.innerHTML = '<b style="font-size:12.5px">发现的设备（' + devs.length + '）</b>'
      + '<table class="nb-table" id="dcDevTable"><tr><th>状态</th><th>设备名</th><th>管理地址</th><th>层</th><th>发现自</th><th>邻居</th><th>厂家/型号</th><th>错误</th></tr>' + dRows + '</table>'
      + '<b style="font-size:12.5px;display:block;margin-top:8px">发现的链路（' + links.length + '）</b>'
      + '<table class="nb-table" id="dcLinkTable"><tr><th style="width:36px">#</th><th>本端</th><th>本端接口</th><th>对端</th><th>对端接口</th><th>层</th></tr>' + lRows + '</table>';
    csvBtn.disabled = !devs.length;
    const usable = links.length > 0;
    mergeBtn.disabled = !usable || running || merged || dryEl.checked;
    mergeBtn.title = dryEl.checked ? '已勾选「仅预览」：不会改动画布' : (!usable ? '没有可合并的链路' : '');
  };

  goBtn.onclick = async () => {
    const seeds = [];
    seedsEl.querySelectorAll('input[type=checkbox]').forEach(cb => { if (cb.checked) seeds.push({ host: seedCands[+cb.dataset.idx].host, name: seedCands[+cb.dataset.idx].node.name }); });
    for (const raw of manualEl.value.replace(/\r\n?/g, '\n').split('\n')) {
      const t = raw.trim();
      if (!t) continue;
      const parts = t.split(/[\s,;]+/).filter(Boolean);
      if (!/^\d{1,3}(?:\.\d{1,3}){3}$/.test(parts[0])) { toast('手工种子地址不合法：' + parts[0]); return; }
      seeds.push({ host: parts[0], name: parts[1] || '' });
    }
    if (!seeds.length) { toast('请至少选择或填写一台种子设备'); return; }
    const vendor = vEl.value, cmds = (DISCO_CMDS[vendor] || DISCO_CMDS.auto).slice(0, 15);
    const withVer = verEl.checked;
    const vcmd = DISCO_VERSION_CMD[vendor] || DISCO_VERSION_CMD.auto;
    // 一次会话内：关分页 + 邻居命令若干 + （可选）版本命令；runOneShot 上限 16 条
    const allCmds = withVer ? cmds.concat([vcmd]).slice(0, 16) : cmds;
    // 凭据顺序：显式勾选的档案优先；若厂家命令集不是「自动尝试」，再按该厂家自动匹配档案补齐（默认项兜底）
    const selIds = dcPool.ids();
    libCredIds = selIds.slice();
    if (vendor && vendor !== 'auto' && window.topoCred && window.topoCred.pick) {
      try {
        const pr = await window.topoCred.pick({ ids: selIds, vendor: vendor });
        if (pr && pr.ok && Array.isArray(pr.ids) && pr.ids.length) libCredIds = pr.ids;
      } catch (e) { /* 自动匹配失败就用手工勾选的 */ }
    }
    disco = U.createDiscovery({ maxDepth: parseInt(depthEl.value, 10), maxDevices: 60 });
    for (const s of seeds) disco.addSeed(s);
    running = true; stopFlag = false; merged = false;
    goBtn.disabled = true; stopBtn.disabled = false; csvBtn.disabled = true; mergeBtn.disabled = true;
    renderResult(); renderProgress();
    const CONC = parseInt(concEl.value, 10) || 2;
    const worker = async () => {
      for (;;) {
        if (stopFlag) return;
        const t = disco.claim();
        if (!t) return;
        const cands = credsFor(t.host, t.name);
        let lastErr = '未取得可用输出';
        let done = false;
        for (const c of cands) {
          if (stopFlag) return;
          const proto = c.protocol || 'ssh';
          const port = c.port ? String(c.port) : (proto === 'telnet' ? '23' : '22');
          try {
            const p = { host: t.host, commands: allCmds, waitMs: 800, cmdTimeoutMs: 8000 };
            if (c.credId) {
              p.credId = c.credId;   // 凭据库档案：账号/口令/协议/端口/前置命令由主进程补齐
            } else {
              p.protocol = proto; p.port = port;
              p.username = c.username || 'admin'; p.password = c.password || '';
              p.privateKey = c.privateKey || ''; p.keyPassphrase = c.keyPassphrase || '';
            }
            p.expectFp = trustedFpOf(t.host, p.port || port);
            const r = await window.topoShell.runOneShot(p);
            if (r.fingerprint && r.fingerprint.fp) rememberTrustedFp(r.fingerprint.host || t.host, r.fingerprint.port || port, r.fingerprint.fp);
            // 逐条命令解析邻居表：取命中邻居最多的一条（auto 命令集会同时下发多家命令）
            let best = null;
            for (const o of (r.outputs || [])) {
              const p = U.parseNeighbors(o && o.text);
              if (p.ok && p.entries.length && (!best || p.entries.length > best.entries.length)) best = p;
            }
            if (best) {
              let ver = null;
              if (withVer) {
                const vt = (r.outputs || []).find(o => o && String(o.cmd || '').trim().toLowerCase() === vcmd);
                ver = U.parseDeviceVersion(vt && vt.text);
              }
              disco.submit(t.id, {
                ok: true, entries: best.entries,
                vendor: (ver && ver.vendor) || (DISCO_CMDS[vendor] ? vendor : ''), model: ver && ver.model, version: ver && ver.version
              });
              done = true;
              break;
            }
            lastErr = r.ok ? '未识别到邻居表输出（设备可能未启用 LLDP/CDP 或需 verbose 命令）' : (r.error || '连接失败');
          } catch (e) {
            lastErr = String((e && e.message) || e);
          }
        }
        if (!done) disco.submit(t.id, { ok: false, error: lastErr });
        renderResult(); renderProgress();
      }
    };
    await Promise.all(Array.from({ length: CONC }, () => worker()));
    running = false; stopFlag = false;
    goBtn.disabled = false; stopBtn.disabled = true;
    renderResult(); renderProgress();
    const st = disco.stats();
    toast('发现结束：' + st.devices + ' 台设备 / ' + st.links + ' 条链路（成功 ' + st.ok + '，失败 ' + st.failed + '）');
    if (st.ok && !dryEl.checked && st.links) toast('点「合并进拓扑」把发现的设备与链路写入当前画布');
  };
  stopBtn.onclick = () => { stopFlag = true; toast('已请求停止：正在进行的设备查询完成后结束'); };
  dryEl.onchange = renderResult;
  csvBtn.onclick = () => {
    if (!disco) return;
    const devs = disco.devices(), links = disco.links();
    const rows = [['类型', '名称', '管理地址', '层', '发现自', '邻居数', '厂家', '型号', '状态', '本端接口', '对端', '对端接口']];
    for (const d of devs) rows.push(['设备', d.name || '', d.host || '', String(d.depth), d.discoveredFrom || '', String(d.neighborCount), d.vendor || '', d.model || '',
      d.queried ? (d.ok ? '成功' : ('失败：' + (d.error || ''))) : (d.claimed ? '查询中' : '待查'), '', '', '']);
    for (const l of links) rows.push(['链路', l.aName || l.aHost || '', l.aHost || '', String(l.depth), '', '', '', '', '', l.aIf, l.bName || l.bHost || '', l.bIf]);
    U.download('拓扑自动发现_' + U.fmtDate() + '.csv', new Blob([U.buildCSV(rows)], { type: 'text/csv;charset=utf-8' }));
    toast('已导出发现结果 CSV（' + devs.length + ' 台设备 / ' + links.length + ' 条链路）');
  };
  mergeBtn.onclick = () => {
    if (!disco || dryEl.checked) { toast('没有可合并的结果'); return; }
    const st = disco.stats();
    if (!st.links) { toast('没有发现任何链路，无可合并'); return; }
    pushUndo();
    const r = U.applyDiscovery(state.nodes, state.links, disco, {});
    if (!r.ok) { toast(r.error || '合并失败'); return; }
    const cleaned = U.sanitizeGraph(state.nodes, state.links, state.texts);
    state.nodes = cleaned.nodes; state.links = cleaned.links; state.texts = cleaned.texts;
    Layout.separateOverlaps(state.nodes);
    renderer.setData(state.nodes, state.links, state.texts, state.regions);
    refreshAll();
    saveGraph();
    merged = true;
    renderResult();
    const parts = [];
    if (r.addedNodes) parts.push('新建 ' + r.addedNodes + ' 台设备');
    if (r.filledMgmt) parts.push('回填 ' + r.filledMgmt + ' 个管理地址');
    if (r.filledVendor) parts.push('回填 ' + r.filledVendor + ' 个厂家');
    if (r.addedLinks) parts.push('新增 ' + r.addedLinks + ' 条连线');
    if (r.updatedLinks) parts.push('补全 ' + r.updatedLinks + ' 条连线接口');
    toast('已合并进拓扑：' + (parts.length ? parts.join('，') : '无变化'));
  };
  setTimeout(() => { if (document.body.contains(ov)) manualEl.focus(); }, 200);
}

/* ================= 三层邻居（BGP / OSPF）与协议视图 =================
 * 并发登录设备执行只读命令（display bgp peer / display ospf peer / show ip bgp summary /
 * show ip ospf neighbor），解析邻接关系与状态，匹配到拓扑后在画布上叠加徽标（连线中点）+ 高亮；
 * 同时产出异常清单：状态非 Full/Established（邻居异常）、拓扑外邻居、规划外邻接。
 * 解析与匹配都在 util.js 的纯函数里（U.parseProtoNeighbors / U.buildProtoTopology，单测覆盖）。 */

/** 一轮三层邻居采集（手动面板与持续监控共用）：chosen 为 deployTargetsOf 勾选项，
 *  protos ['ospf','bgp']、vendor 厂家命令集、fbPatch 备用凭据（{credId} 或手填）。
 *  stopFn 可选提前停止；onDone 每台回调（进度展示）。返回 {obs, errs}。 */
async function protoRunCollect(chosen, protos, vendor, fbPatch, stopFn, onDone) {
  // 一条会话内跑完所选协议的命令（去重关分页命令；runOneShot 上限 16 条）
  const cmds = [];
  for (const p of protos) for (const c of (U.PROTO_PRESETS[p][vendor] || U.PROTO_PRESETS[p].auto)) if (cmds.indexOf(c) < 0) cmds.push(c);
  const obs = [];
  const errs = [];
  const CONC = 2;
  for (let i = 0; i < chosen.length; i += CONC) {
    if (stopFn && stopFn()) break;
    await Promise.all(chosen.slice(i, i + CONC).map(async (c) => {
      const host = c.cred ? c.cred.host : c.host;
      if (!host) return;
      const proto2 = c.cred ? c.cred.protocol : c.protocol;
      const port = c.cred && c.cred.port ? c.cred.port : (proto2 === 'telnet' ? 23 : 22);
      try {
        const p = {
          host, commands: cmds.slice(0, 16), waitMs: 800, cmdTimeoutMs: 8000
        };
        if (c.cred) {
          p.protocol = proto2; p.port = port;
          p.username = c.cred.username; p.password = c.cred.password;
          p.privateKey = c.cred.authMode === 'key' ? c.cred.privateKey : '';
          p.keyPassphrase = c.cred.keyPass || '';
        } else if (fbPatch) {
          Object.assign(p, fbPatch);
        } else return;
        p.expectFp = trustedFpOf(host, p.port || port);
        const r = await window.topoShell.runOneShot(p);
        if (r.fingerprint && r.fingerprint.fp) rememberTrustedFp(r.fingerprint.host || host, r.fingerprint.port || port, r.fingerprint.fp);
        for (const p of protos) {
          let best = null;
          for (const o of (r.outputs || [])) {
            const parsed = U.parseProtoNeighbors(o && o.text, p);
            if (parsed.ok && parsed.entries.length && (!best || parsed.entries.length > best.entries.length)) best = parsed;
          }
          if (best) obs.push({ devId: c.node.id, devName: String(c.node.name || c.node.id), protocol: p, entries: best.entries, host });
          else if (!r.ok) errs.push(c.node.name + '：' + (r.error || '连接失败'));
        }
      } catch (e) { errs.push(c.node.name + '：' + String((e && e.message) || e)); }
      if (onDone) onDone();
    }));
  }
  return { obs, errs };
}

/* ---- 协议邻居持续监控运行时（面板关闭后由主窗口定时器继续；托盘常驻时后台不中断） ---- */
const PROTO_WATCH_KEY = 'nettopo.protoWatch';
const protoWatch = { timer: null, running: false, st: null, cfg: null, lastAt: 0, lastSummary: '', lastErrs: 0 };
/** 面板刷新回调（面板打开时注册，关闭时注销） */
const protoWatchRefreshers = new Set();
function protoWatchLoad() {
  try { protoWatch.cfg = U.normalizeProtoWatch(JSON.parse(localStorage.getItem(PROTO_WATCH_KEY) || 'null')); }
  catch (e) { protoWatch.cfg = U.normalizeProtoWatch(null); }
  return protoWatch.cfg;
}
function protoWatchSave(cfg) {
  protoWatch.cfg = U.normalizeProtoWatch(cfg);
  try { localStorage.setItem(PROTO_WATCH_KEY, JSON.stringify(protoWatch.cfg)); } catch (e) { /* ignore */ }
  return protoWatch.cfg;
}
/** 持续监控的目标设备（按存的 deviceId 映射回当前拓扑，设备被删的自然消失） */
function protoWatchChosen() {
  const ids = new Set(protoWatch.cfg.deviceIds);
  return deployTargetsOf().filter(c => ids.has(c.node.id));
}
function protoWatchSchedule(delayMin) {
  clearTimeout(protoWatch.timer);
  protoWatch.timer = null;
  if (!protoWatch.cfg || !protoWatch.cfg.enabled) return;
  const min = delayMin != null ? delayMin : protoWatch.cfg.intervalMin;
  protoWatch.timer = setTimeout(protoWatchTick, Math.max(0.25, min) * 60000);
}
/** 启动/重启持续监控（配置变更后调用）；浏览器版（无 runOneShot）不启动 */
function protoWatchStart(firstDelayMin) {
  clearTimeout(protoWatch.timer);
  protoWatch.timer = null;
  if (!protoWatch.cfg) protoWatchLoad();
  if (!protoWatch.cfg.enabled) return;
  if (!(window.topoShell && window.topoShell.runOneShot)) { protoWatch.cfg.enabled = false; protoWatchSave(protoWatch.cfg); return; }
  protoWatchSchedule(firstDelayMin != null ? firstDelayMin : protoWatch.cfg.intervalMin);
}
function protoWatchStop() {
  if (protoWatch.cfg) { protoWatch.cfg.enabled = false; protoWatchSave(protoWatch.cfg); }
  clearTimeout(protoWatch.timer);
  protoWatch.timer = null;
  protoWatch.st = null; // 停止即复位去抖状态：重启后重新建立基线（首轮不告警）
}
async function protoWatchTick() {
  protoWatch.timer = null;
  if (!protoWatch.cfg || !protoWatch.cfg.enabled) return;
  if (protoWatch.running) { protoWatchSchedule(1); return; }
  const chosen = protoWatchChosen();
  if (!chosen.length) { protoWatchSchedule(); return; }
  protoWatch.running = true;
  try {
    const protos = protoWatch.cfg.protoMode === 'both' ? ['ospf', 'bgp'] : [protoWatch.cfg.protoMode];
    const fbPatch = protoWatch.cfg.credId ? { credId: protoWatch.cfg.credId } : null;
    const r = await protoRunCollect(chosen, protos, protoWatch.cfg.vendor, fbPatch, null, null);
    const topo = U.buildProtoTopology(state.nodes, state.links, r.obs);
    topo.hosts = r.obs.reduce((m, o) => { m[o.devId] = o.host || m[o.devId] || ''; return m; }, {});
    // 只对状态类异常做告警判定：unmatched/unplanned 是规划口径问题（面板与 CSV 里仍可见），不该每轮响
    const bad = topo.anomalies.filter(a => a.kind === 'state');
    protoWatch.st = U.protoWatchStep(protoWatch.st, bad.length > 0);
    protoWatch.lastAt = Date.now();
    protoWatch.lastErrs = r.errs.length;
    protoWatch.lastSummary = '邻接 ' + topo.stats.sessions + ' 条（正常 ' + topo.stats.ok + ' / 异常 ' + topo.stats.bad + '）'
      + (r.errs.length ? ' · 采集失败 ' + r.errs.length + ' 台' : '');
    if (protoWatch.st.edge === 'alert' && window.topoProto && window.topoProto.record) {
      try {
        await window.topoProto.record({
          items: bad.map(a => ({ deviceId: a.devId, device: a.devName, host: topo.hosts[a.devId] || '', detail: a.detail }))
        });
      } catch (e) { /* 记录失败不阻断下一轮 */ }
    } else if (protoWatch.st.edge === 'clear' && window.topoProto && window.topoProto.record) {
      try {
        await window.topoProto.record({
          items: [{ deviceId: '', device: '持续监控', host: '', detail: '三层邻居状态类异常已全部恢复（连续 2 轮采集无异常）' }],
          clear: true
        });
      } catch (e) { /* ignore */ }
    }
    for (const fn of protoWatchRefreshers) { try { fn(); } catch (e) { /* ignore */ } }
  } finally {
    protoWatch.running = false;
    if (protoWatch.cfg && protoWatch.cfg.enabled) protoWatchSchedule();
  }
}

function openProtoNeighbors() {
  if (!(window.topoShell && window.topoShell.runOneShot)) { toast('三层邻居采集需要桌面版（Electron）环境'); return; }
  const cands = deployTargetsOf();
  if (!cands.length) { toast('当前没有配置管理地址的设备：先为设备填写管理地址'); return; }
  const root = $('#modalRoot');
  const ov = document.createElement('div');
  ov.className = 'overlay';
  ov.innerHTML = `
    <div class="modal" role="dialog" style="width:1060px;height:86vh;display:flex;flex-direction:column">
      <h3>三层邻居与协议视图（BGP / OSPF）</h3>
      <div class="m-sub">并发登录设备执行<b>只读</b>命令读取三层邻居（华为 <code>display ospf peer brief</code> / <code>display bgp peer</code>、思科 <code>show ip ospf neighbor</code> / <code>show ip bgp summary</code>），把邻接关系匹配到拓扑后在画布连线上叠加徽标并高亮。异常清单包含：<b>邻居未建立/未达 Full</b>、<b>拓扑外邻居</b>（认不出是哪台设备）、<b>规划外邻接</b>（两台设备有邻接但拓扑里没有这条链路）。凭据优先取各设备监控配置，可填备用账号。</div>
      <div class="frow" style="display:flex;gap:8px;align-items:flex-end;flex-wrap:wrap">
        <div class="frow" style="margin:0"><label>协议</label>
          <select id="pnProto"><option value="both">OSPF + BGP</option><option value="ospf">仅 OSPF</option><option value="bgp">仅 BGP</option></select>
        </div>
        <div class="frow" style="margin:0"><label>厂家命令集</label>
          <select id="pnVendor"><option value="auto">自动尝试</option><option value="huawei">华为 VRP</option><option value="h3c">H3C Comware</option><option value="cisco">思科 IOS</option><option value="ruijie">锐捷</option></select>
        </div>
        ${credPickerHtml('pn', credCache || [])}
        <label style="display:flex;align-items:center;gap:4px;margin:0"><input id="pnAll" type="checkbox" checked/>全选设备</label>
        <span id="pnHint" class="m-sub" style="margin:0;flex:1">采集范围：</span>
      </div>
      <div id="pnDevs" style="max-height:104px;overflow:auto;border:1px solid var(--border);border-radius:8px;padding:6px 10px;font-size:12.5px;display:flex;flex-wrap:wrap;gap:4px 14px"></div>
      <div class="frow" style="display:flex;gap:8px;align-items:center;flex-wrap:wrap;margin:6px 0 0;padding:6px 10px;border:1px dashed var(--border);border-radius:8px">
        <b style="font-size:12.5px">持续监控</b>
        <label style="display:flex;align-items:center;gap:4px;font-size:12.5px" title="按间隔自动轮询上面勾选的设备：状态类异常（邻居未建立/未达 Full）连续 2 轮才告警、连续 2 轮正常才恢复（记入事件时间线并弹通知）；面板关闭后继续，随本机保存恢复">间隔
          <input id="pwInt" type="number" min="1" max="1440" style="width:58px" value="5"/> 分钟</label>
        <button type="button" class="tb" id="pwGo">开启持续监控（按当前勾选）</button>
        <button type="button" class="tb" id="pwStop" hidden>停止持续监控</button>
        <span id="pwState" class="m-sub" style="margin:0;flex:1"></span>
      </div>
      <div id="pnProg" class="m-sub" style="margin:6px 0 2px;min-height:18px">待开始。</div>
      <div id="pnRes" style="flex:1;overflow:auto;border-top:1px solid var(--border);padding-top:6px;min-height:140px"><div class="bk-empty">点「开始采集」后，邻接关系与异常清单汇总在这里。</div></div>
      <div class="m-actions">
        <input id="pnFilter" type="text" placeholder="筛选：设备 / 邻居 / 状态 / 接口…" style="flex:1"/>
        <button type="button" class="tb" id="pnCsv" disabled>导出 CSV</button>
        <button type="button" class="tb" id="pnClearView" disabled>清除协议视图</button>
        <button type="button" class="tb" id="pnView" disabled>高亮协议视图</button>
        <button type="button" class="tb" id="pnRecord" disabled>异常记入事件时间线</button>
        <button type="button" class="tb" id="pnStop" disabled>停止</button>
        <button type="button" class="tb primary" id="pnGo">开始采集</button>
        <button type="button" class="tb" data-act="close">关闭</button>
      </div>
    </div>`;
  root.appendChild(ov);
  ov.tabIndex = -1; ov.focus();
  let busy = false; // 兼容旧引用：真正的运行标志是下方 running（守卫口径同拓扑发现）
  const close = () => { if (busy || running) { toast('采集进行中：请先点「停止」'); return; } protoWatchRefreshers.delete(refreshPw); ov.remove(); };
  ov.addEventListener('pointerdown', (e) => { if (e.target === ov) close(); });
  ov.addEventListener('keydown', (e) => { if (e.key === 'Escape') { e.stopPropagation(); close(); } });
  ov.querySelector('[data-act=close]').onclick = close;

  // 持续监控：按当前勾选设备/协议/厂家/凭据开启定时轮询（面板关闭后继续，随本机保存恢复）
  const pwGo = ov.querySelector('#pwGo'), pwStopBtn = ov.querySelector('#pwStop'), pwStateEl = ov.querySelector('#pwState'), pwIntEl = ov.querySelector('#pwInt');
  protoWatchLoad();
  pwIntEl.value = String(protoWatch.cfg.intervalMin);
  function refreshPw() {
    const cfg = protoWatch.cfg || U.normalizeProtoWatch(null);
    pwGo.hidden = !!cfg.enabled;
    pwStopBtn.hidden = !cfg.enabled;
    if (!cfg.enabled) { pwStateEl.textContent = '未开启'; return; }
    const alive = protoWatchChosen().length;
    pwStateEl.textContent = '运行中：' + alive + ' 台设备 · ' + (cfg.protoMode === 'both' ? 'OSPF+BGP' : cfg.protoMode.toUpperCase())
      + ' · 每 ' + cfg.intervalMin + ' 分钟'
      + (protoWatch.lastAt ? ' · 最近一轮：' + protoWatch.lastSummary + '（' + new Date(protoWatch.lastAt).toLocaleTimeString() + '）' : ' · 等待首轮采集')
      + (protoWatch.st && protoWatch.st.alerting ? ' · 【告警中】' : '');
  }
  protoWatchRefreshers.add(refreshPw);
  refreshPw();
  pwGo.onclick = () => {
    const chosen = [...devsEl.querySelectorAll('input[type=checkbox]')].filter(cb => cb.checked).map(cb => cands[+cb.dataset.idx]).filter(Boolean);
    if (!chosen.length) { toast('持续监控需要先勾选至少一台设备'); return; }
    const credId = (pnCred.patch() && pnCred.patch().credId) || '';
    protoWatchSave({
      enabled: true,
      intervalMin: Math.max(1, Math.min(1440, parseInt(pwIntEl.value, 10) || 5)),
      protoMode: protoEl.value,
      vendor: vEl.value,
      deviceIds: chosen.map(c => c.node.id),
      credId: credId
    });
    protoWatch.st = null;
    protoWatchStart(0.05); // 约 3 秒后首轮（建立基线，首轮不告警）
    refreshPw();
    toast('已开启三层邻居持续监控：' + chosen.length + ' 台设备，每 ' + protoWatch.cfg.intervalMin + ' 分钟一轮（面板关闭后继续）');
  };
  pwStopBtn.onclick = () => { protoWatchStop(); refreshPw(); toast('已停止三层邻居持续监控'); };

  const devsEl = ov.querySelector('#pnDevs'), protoEl = ov.querySelector('#pnProto'), vEl = ov.querySelector('#pnVendor');
  const allEl = ov.querySelector('#pnAll');
  const pnCred = bindCredPicker(ov, 'pn');
  hydrateCredPickers(ov);
  const progEl = ov.querySelector('#pnProg'), resEl = ov.querySelector('#pnRes'), filterEl = ov.querySelector('#pnFilter');
  const goBtn = ov.querySelector('#pnGo'), stopBtn = ov.querySelector('#pnStop'), csvBtn = ov.querySelector('#pnCsv');
  const viewBtn = ov.querySelector('#pnView'), clearViewBtn = ov.querySelector('#pnClearView'), recBtn = ov.querySelector('#pnRecord');
  devsEl.innerHTML = cands.map((c, i) => {
    const mark = c.cred ? '<span style="color:var(--ok,#22c55e)" title="使用监控配置里保存的凭据">●</span>' : '<span style="color:#f59e0b" title="无保存凭据，将使用备用账号">●</span>';
    return `<label style="display:flex;align-items:center;gap:4px"><input type="checkbox" data-idx="${i}" checked/> ${mark} ${U.escHtml(c.node.name)}<span style="opacity:.6">（${U.escHtml(c.host)}）</span></label>`;
  }).join('');
  allEl.onchange = () => devsEl.querySelectorAll('input[type=checkbox]').forEach(cb => { cb.checked = allEl.checked; });
  let proto = null, running = false, stopFlag = false;

  const renderProto = () => {
    if (!proto) return;
    const st = proto.stats;
    const chip = (label, n, color) => `<span style="display:inline-block;margin-right:12px;color:${color || 'inherit'}"><b>${label}</b> ${n}</span>`;
    const head = '<div style="margin:0 0 6px">' + chip('邻接会话', st.sessions)
      + chip('状态正常', st.ok, 'var(--ok,#22c55e)') + chip('状态异常', st.bad, st.bad ? 'var(--danger)' : 'inherit')
      + chip('覆盖连线', st.onLinks) + chip('拓扑外邻居', st.unmatched, st.unmatched ? '#f59e0b' : 'inherit')
      + chip('规划外邻接', st.unplanned, st.unplanned ? '#f59e0b' : 'inherit') + '</div>';
    const kw = (filterEl.value || '').trim().toLowerCase();
    const keep = (s) => !kw || String(s).toLowerCase().includes(kw);
    const adjRows = proto.adj.filter(a => keep([a.devName, a.peer, a.peerId, a.state, a.ifn, a.peerDevName, a.protocol].join(' '))).map(a => '<tr>'
      + '<td>' + (a.protocol === 'bgp' ? 'BGP' : 'OSPF') + '</td>'
      + '<td>' + U.escHtml(a.devName) + '</td>'
      + '<td><code>' + U.escHtml(a.peer || a.peerId || '—') + '</code></td>'
      + '<td>' + U.escHtml(a.as ? 'AS' + a.as : '—') + '</td>'
      + '<td>' + (a.stateOk ? '<span style="color:var(--ok,#22c55e)">' + U.escHtml(a.state || '?') + '</span>' : '<b style="color:var(--danger)">' + U.escHtml(a.state || '未知') + '</b>') + '</td>'
      + '<td><code style="font-size:11.5px">' + U.escHtml(a.ifn || '—') + '</code></td>'
      + '<td>' + U.escHtml(a.peerDevName || '（未匹配）') + (a.matchedBy ? '<span style="opacity:.55"> · ' + U.escHtml({ ip: '地址', id: 'Router ID', iface: '接口' }[a.matchedBy] || a.matchedBy) + '</span>' : '') + '</td>'
      + '<td>' + (a.linkId ? '<span style="color:var(--ok,#22c55e)">✓ 已标记</span>' : '<span style="opacity:.6">—</span>') + '</td></tr>').join('');
    const anomRows = proto.anomalies.filter(a => keep([a.devName, a.peer, a.detail].join(' '))).map(a => '<tr>'
      + '<td>' + ({ state: '<b style="color:var(--danger)">邻居异常</b>', unmatched: '<b style="color:#f59e0b">拓扑外邻居</b>', unplanned: '<b style="color:#f59e0b">规划外邻接</b>' }[a.kind] || a.kind) + '</td>'
      + '<td>' + U.escHtml(a.devName) + '</td><td><code>' + U.escHtml(a.peer || '—') + '</code></td>'
      + '<td>' + (a.protocol === 'bgp' ? 'BGP' : 'OSPF') + '</td><td style="font-size:12px">' + U.escHtml(a.detail) + '</td></tr>').join('');
    resEl.innerHTML = head
      + '<table class="nb-table" id="pnAdjTable"><tr><th>协议</th><th>本端设备</th><th>邻居</th><th>AS</th><th>状态</th><th>接口</th><th>匹配到</th><th>画布</th></tr>' + adjRows + '</table>'
      + '<b style="font-size:12.5px;display:block;margin-top:8px">异常清单（' + proto.anomalies.length + '）</b>'
      + (proto.anomalies.length
        ? '<table class="nb-table" id="pnAnomTable"><tr><th style="width:92px">类型</th><th>本端设备</th><th>邻居</th><th>协议</th><th>说明</th></tr>' + anomRows + '</table>'
        : '<div class="bk-empty">没有异常：所有已采集的邻接都建立且都能匹配到拓扑链路。</div>');
    csvBtn.disabled = !proto.adj.length;
    viewBtn.disabled = !proto.linkIds.length;
    clearViewBtn.disabled = !proto.linkIds.length;
    recBtn.disabled = !proto.anomalies.length;
  };
  filterEl.addEventListener('input', renderProto);

  goBtn.onclick = async () => {
    const chosen = [...devsEl.querySelectorAll('input[type=checkbox]')].filter(cb => cb.checked).map(cb => cands[+cb.dataset.idx]).filter(Boolean);
    if (!chosen.length) { toast('请勾选至少一台设备'); return; }
    const mode = protoEl.value;
    const protos = mode === 'both' ? ['ospf', 'bgp'] : [mode];
    const vendor = vEl.value;
    const fbPatch = pnCred.any() ? pnCred.patch() : null;
    running = true; stopFlag = false;
    goBtn.disabled = true; stopBtn.disabled = false; csvBtn.disabled = true; viewBtn.disabled = true; clearViewBtn.disabled = true; recBtn.disabled = true;
    proto = null;
    let done = 0;
    resEl.innerHTML = '<div class="bk-empty">采集中：' + chosen.length + ' 台设备（并发 2）…</div>';
    const r = await protoRunCollect(chosen, protos, vendor, fbPatch, () => stopFlag, () => {
      done++;
      progEl.textContent = '采集进度 ' + done + ' / ' + chosen.length + ' 台…';
    });
    const obs = r.obs, errs = r.errs;
    proto = U.buildProtoTopology(state.nodes, state.links, obs);
    proto.hosts = obs.reduce((m, o) => { m[o.devId] = o.host || m[o.devId] || ''; return m; }, {});
    running = false; stopFlag = false;
    goBtn.disabled = false; stopBtn.disabled = true;
    const st = proto.stats;
    progEl.innerHTML = '采集完成：' + obs.length + ' 组协议输出 · 邻接 ' + st.sessions + ' 条（正常 ' + st.ok + ' / 异常 ' + st.bad + '）· 覆盖连线 ' + st.onLinks + ' 条'
      + (st.unmatched ? ' · <b style="color:#f59e0b">拓扑外邻居 ' + st.unmatched + '</b>' : '')
      + (st.unplanned ? ' · <b style="color:#f59e0b">规划外邻接 ' + st.unplanned + '</b>' : '')
      + (errs.length ? ' · <span style="color:var(--danger)">失败 ' + errs.length + ' 台（' + U.escHtml(errs.slice(0, 3).join('；')) + '）</span>' : '');
    renderProto();
    if (st.onLinks) { window.__protoView.set(proto); toast('已按协议视图高亮 ' + st.onLinks + ' 条连线（徽标显示邻接状态）'); }
  };
  stopBtn.onclick = () => { stopFlag = true; toast('已请求停止'); };
  viewBtn.onclick = () => { if (proto) { window.__protoView.set(proto); toast('已高亮 ' + proto.linkIds.length + ' 条连线'); } };
  clearViewBtn.onclick = () => { window.__protoView.clear(); toast('已清除协议视图叠加'); };
  recBtn.onclick = async () => {
    if (!proto) { toast('还没有采集结果'); return; }
    if (!(window.topoProto && window.topoProto.record)) { toast('记入事件时间线需要桌面版（Electron）环境'); return; }
    const items = proto.anomalies.map(a => ({
      deviceId: a.devId, device: a.devName, host: (proto.hosts && proto.hosts[a.devId]) || '', detail: a.detail
    }));
    if (!items.length) { toast('没有异常可记录'); return; }
    try {
      const r = await window.topoProto.record({ items });
      toast(r && r.ok ? ('已记入事件时间线 ' + r.recorded + ' 条（监控 ▾ 监控中心 → 事件时间线）') : ('记录失败：' + ((r && r.error) || '未知')));
    } catch (e) { toast('记录失败：' + String((e && e.message) || e)); }
  };
  csvBtn.onclick = () => {
    if (!proto) { toast('还没有采集结果'); return; }
    const rows = [['类型', '协议', '本端设备', '邻居', 'Router ID', 'AS', '状态', '接口', '匹配到设备', '匹配依据', '画布连线', '说明']];
    for (const a of proto.adj) {
      rows.push(['邻接', a.protocol === 'bgp' ? 'BGP' : 'OSPF', a.devName, a.peer, a.peerId, a.as, a.state, a.ifn, a.peerDevName, a.matchedBy, a.linkId, a.stateOk ? '正常' : '异常']);
    }
    for (const a of proto.anomalies) rows.push(['异常', a.protocol === 'bgp' ? 'BGP' : 'OSPF', a.devName, a.peer, '', '', a.kind, '', '', '', '', a.detail]);
    U.download('三层邻居_' + U.fmtDate() + '.csv', new Blob([U.buildCSV(rows)], { type: 'text/csv;charset=utf-8' }));
    toast('已导出 CSV（邻接 ' + proto.adj.length + ' 条 / 异常 ' + proto.anomalies.length + ' 条）');
  };
  setTimeout(() => { if (document.body.contains(ov)) goBtn.focus(); }, 200);
}

/* ================= IP 地址管理（地址清单 / 网段汇总 / 冲突检测） =================
 * 从管理口与接口总表聚合全部 IPv4 地址：按网段汇总容量与利用率，检测跨设备同 IP 冲突。
 * 只读视图 + CSV 导出，不修改拓扑数据。 */
function openIpam() {
  const data = U.buildIpamData(state.nodes, state.links);
  if (!data.addrs.length) { toast('当前没有可管理的 IP 地址：先为设备配置管理口或接口 IP'); return; }
  const root = $('#modalRoot');
  const ov = document.createElement('div');
  ov.className = 'overlay';
  const conflictN = data.conflicts.length;
  ov.innerHTML = `
    <div class="modal" role="dialog" style="width:1040px;height:82vh;display:flex;flex-direction:column">
      <h3>IP 地址管理</h3>
      <div class="m-sub">共 <b>${data.addrs.length}</b> 个地址（管理口 + 接口，去重后）、<b>${data.subnets.length}</b> 个网段；<b style="color:${conflictN ? 'var(--danger)' : 'inherit'}">${conflictN} 个 IP 存在多处使用</b>（同设备同 IP 已自动去重）。利用率 = 已用地址 / 网段可用容量。</div>
      <div id="ipamConflicts" style="margin:4px 0">${conflictN ? `
        <div class="ipam-conflict"><b>⚠ IP 冲突：</b>${data.conflicts.map(c =>
          `<span class="ipam-cip" title="${U.escHtml(c.entries.map(e => e.device + '（' + e.source + ' ' + (e.iface || '—') + '）').join('，'))}">${U.escHtml(c.ip)}${c.crossDevice ? '（跨设备）' : ''}</span>`).join(' ')}</div>` : ''}
      </div>
      <div class="frow" style="display:flex;gap:10px;align-items:center;margin-bottom:6px">
        <div class="mc-tabs" style="margin:0">
          <button type="button" class="mc-tab on" data-pane="subnets">网段汇总</button>
          <button type="button" class="mc-tab" data-pane="addrs">地址清单</button>
        </div>
        <input id="ipamFilter" type="text" placeholder="筛选：网段 / 设备 / IP / 接口…" style="flex:1"/>
      </div>
      <div id="ipamBody" style="flex:1;overflow:auto;border-top:1px solid var(--border);padding-top:6px"></div>
      <div class="m-actions">
        <button type="button" class="tb" data-act="audit">实网核对（存活扫描 + ARP/MAC 比对）…</button>
        <button type="button" class="tb" data-act="csv">导出 CSV</button>
        <span style="flex:1"></span>
        <button type="button" class="tb" data-act="close">关闭</button>
      </div>
    </div>`;
  root.appendChild(ov);
  ov.tabIndex = -1; ov.focus();
  const close = () => ov.remove();
  ov.addEventListener('pointerdown', (e) => { if (e.target === ov) close(); });
  ov.addEventListener('keydown', (e) => { if (e.key === 'Escape') { e.stopPropagation(); close(); } });
  ov.querySelector('[data-act=close]').onclick = close;
  const bodyEl = ov.querySelector('#ipamBody');
  const filterEl = ov.querySelector('#ipamFilter');
  let pane = 'subnets';
  const bar = (pct) => {
    const color = pct >= 90 ? 'var(--danger)' : pct >= 75 ? '#f59e0b' : 'var(--ok, #22c55e)';
    return `<span class="ipam-bar" title="利用率 ${pct}%"><span style="width:${pct}%;background:${color}"></span></span> ${pct}%`;
  };
  const render = () => {
    const kw = (filterEl.value || '').trim().toLowerCase();
    const hit = (s) => !kw || String(s).toLowerCase().includes(kw);
    if (pane === 'subnets') {
      const rows = data.subnets.filter(s => hit(s.network + '/' + s.bits));
      bodyEl.innerHTML = rows.length ? `<table class="ipam-t"><thead><tr><th>网段</th><th>可用容量</th><th>已用</th><th>设备数</th><th style="width:180px">利用率</th></tr></thead><tbody>`
        + rows.map(s => `<tr><td><code>${U.escHtml(s.network)}/${s.bits}</code></td><td>${s.usable}</td><td>${s.used}</td><td>${s.deviceCount}</td><td>${bar(s.utilization)}</td></tr>`).join('')
        + '</tbody></table>' : '<div class="bk-empty">无匹配网段</div>';
    } else {
      const conflictMap = new Map(data.conflicts.map(c => [c.ip, c]));
      const rows = data.addrs.filter(a => hit(a.device + ' ' + a.ip + ' ' + a.iface + ' ' + a.network + '/' + a.bits + ' ' + a.source));
      bodyEl.innerHTML = rows.length ? `<table class="ipam-t"><thead><tr><th>设备</th><th>来源</th><th>接口</th><th>IP</th><th>掩码</th><th>网段</th></tr></thead><tbody>`
        + rows.map(a => {
          const cf = conflictMap.get(a.ip);
          return `<tr${cf ? ' style="background:rgba(220,38,38,.08)"' : ''}><td>${U.escHtml(a.device)}</td><td>${U.escHtml(a.source)}</td><td>${U.escHtml(a.iface || '—')}</td><td><code>${U.escHtml(a.ip)}</code>${cf ? ' ⚠' : ''}</td><td>/${a.bits}</td><td><code>${U.escHtml(a.network)}</code></td></tr>`;
        }).join('')
        + '</tbody></table>' : '<div class="bk-empty">无匹配地址</div>';
    }
  };
  ov.querySelectorAll('.mc-tab').forEach(tab => {
    tab.onclick = () => {
      ov.querySelectorAll('.mc-tab').forEach(x => x.classList.remove('on'));
      tab.classList.add('on');
      pane = tab.dataset.pane;
      render();
    };
  });
  filterEl.addEventListener('input', render);
  ov.querySelector('[data-act=csv]').onclick = () => {
    const rows = [['类型', '网段', '掩码位', '可用容量', '已用', '设备数', '设备', '来源', '接口', 'IP', '冲突']];
    for (const s of data.subnets) rows.push(['网段汇总', s.network, '/' + s.bits, s.usable, s.used, s.deviceCount, '', '', '', '', '']);
    for (const a of data.addrs) rows.push(['地址清单', a.network, '/' + a.bits, '', '', '', a.device, a.source, a.iface, a.ip, conflictMapOf(data).has(a.ip) ? '是' : '']);
    U.download(`IP地址管理_${U.fmtDate()}.csv`, new Blob([U.buildCSV(rows)], { type: 'text/csv;charset=utf-8' }));
    toast('已导出 IP 地址管理 CSV');
  };
  const conflictMapOf = (d) => new Map(d.conflicts.map(c => [c.ip, c]));
  ov.querySelector('[data-act=audit]').onclick = () => openIpamAudit(data);
  render();
}

/* ================= IPAM 实网核对（规划清单 × 存活扫描 × 设备 ARP/MAC 表） =================
 * 三块既有能力在这里打通：
 *   ① 规划清单（U.buildIpamData：管理口 + 接口 IP，含跨设备冲突）
 *   ② 实网存活（诊断工具箱的网段 ICMP 扫描 + 本机 ARP 的 MAC）
 *   ③ 设备侧事实（MAC/ARP 定位那套并发采集：ARP 表给出 IP→MAC，MAC 表给出 MAC→端口）
 * 比对结论：私接嫌疑（某登记 IP 的 MAC 出现在非登记设备端口）/ 规划冲突 / 未登记在用（黑户）/
 * 登记未在线 / 登记在用；按网段给出容量与命中统计。纯本地：扫描从本机发出、采集只读。 */
function openIpamAudit(data) {
  if (!(window.topoDiag && window.topoDiag.subnetScan)) { toast('实网核对需要桌面版（Electron）环境'); return; }
  const subnets = (data && data.subnets) || [];
  if (!subnets.length) { toast('当前没有可核对的网段'); return; }
  const cands = deployTargetsOf();
  const root = $('#modalRoot');
  const ov = document.createElement('div');
  ov.className = 'overlay';
  ov.innerHTML = `
    <div class="modal" role="dialog" style="width:1080px;height:86vh;display:flex;flex-direction:column">
      <h3>IPAM 实网核对</h3>
      <div class="m-sub">把<b>规划清单</b>与实网事实比对：从本机做<b>网段存活扫描</b>（ICMP + 本机 ARP 的 MAC），并可并发登录设备采集 <b>ARP / MAC 地址表</b>（只读命令）。结论分五类：<b style="color:var(--danger)">私接嫌疑</b>（某登记 IP 的 MAC 出现在非登记设备的端口上）、<b style="color:var(--danger)">规划冲突</b>、<b style="color:#f59e0b">未登记在用</b>（黑户）、<b style="color:#f59e0b">登记未在线</b>、登记在用。</div>
      <div style="display:flex;gap:10px">
        <div style="flex:1;min-width:0">
          <div class="m-sub" style="margin:0 0 2px">核对网段（<span id="iaPick"></span>）</div>
          <div id="iaSubnets" style="max-height:104px;overflow:auto;border:1px solid var(--border);border-radius:8px;padding:6px 10px;font-size:12.5px"></div>
        </div>
        <div style="flex:1.1;min-width:0">
          <div class="m-sub" style="margin:0 0 2px">采集选项</div>
          <div style="border:1px solid var(--border);border-radius:8px;padding:6px 10px;font-size:12.5px;display:flex;flex-direction:column;gap:3px;height:104px;box-sizing:border-box;overflow:auto">
            <label style="display:flex;align-items:center;gap:5px"><input id="iaScan" type="checkbox" checked/>本机存活扫描（ICMP）</label>
            <label style="display:flex;align-items:center;gap:5px" title="对本机 ARP 表中的存活主机取 MAC；也是「私接」判据在无设备凭据时的退路"><input id="iaMac" type="checkbox" checked/>取本机 ARP 的 MAC</label>
            <label style="display:flex;align-items:center;gap:5px" title="对存活主机做 PTR 反查（较慢）"><input id="iaPtr" type="checkbox"/>PTR 反查主机名</label>
            <label style="display:flex;align-items:center;gap:5px" title="并发登录设备采集 ARP/MAC 地址表（只读命令）：ARP 给出 IP→MAC，MAC 表给出 MAC→接入端口，二者串起来才能定位私接端口"><input id="iaDev" type="checkbox" checked/>设备侧 ARP/MAC 采集</label>
          </div>
        </div>
        <div style="flex:0.9;min-width:0">
          <div class="m-sub" style="margin:0 0 2px">设备采集凭据（优先取各设备监控配置，其次下方凭据库档案 / 手填账号）</div>
          <div style="border:1px solid var(--border);border-radius:8px;padding:6px 10px;height:128px;box-sizing:border-box;font-size:12.5px;display:flex;flex-direction:column;gap:4px;overflow:auto">
            <div style="display:flex;gap:6px;align-items:center"><label style="width:44px">厂家</label>
              <select id="iaVendor" style="flex:1"><option value="auto">自动尝试</option><option value="huawei">华为 VRP</option><option value="h3c">H3C Comware</option><option value="cisco">思科 IOS</option><option value="linux">Linux</option></select>
            </div>
            <div style="display:flex;gap:6px;align-items:center"><label style="width:44px">凭据库</label><select id="iaCred" style="flex:1">${credOptionsHtml(credCache || [])}</select></div>
            <div style="display:flex;gap:6px;align-items:center" data-cred-manual="ia"><label style="width:44px">账号</label><input id="iaUser" type="text" style="flex:1" value="admin" spellcheck="false" autocomplete="off"/></div>
            <div style="display:flex;gap:6px;align-items:center" data-cred-manual="ia"><label style="width:44px">密码</label><input id="iaPass" type="password" style="flex:1" autocomplete="new-password"/></div>
          </div>
        </div>
      </div>
      <div id="iaProg" class="m-sub" style="margin:6px 0 2px;min-height:18px">待开始。</div>
      <div id="iaRes" style="flex:1;overflow:auto;border-top:1px solid var(--border);padding-top:6px;min-height:140px"><div class="bk-empty">点「开始核对」后，比对结果按结论分类汇总在这里。</div></div>
      <div class="m-actions">
        <input id="iaFilter" type="text" placeholder="筛选：IP / 状态 / 网段 / 设备…" style="flex:1"/>
        <button type="button" class="tb" id="iaCsv" disabled>导出核对 CSV</button>
        <button type="button" class="tb" id="iaStop" disabled>停止</button>
        <button type="button" class="tb primary" id="iaGo">开始核对</button>
        <button type="button" class="tb" data-act="close">关闭</button>
      </div>
    </div>`;
  root.appendChild(ov);
  ov.tabIndex = -1; ov.focus();
  let busy = false; // 兼容旧引用：真正的运行标志是下方 running（守卫口径同拓扑发现）
  const close = () => { if (busy || running) { toast('核对进行中：请先点「停止」'); return; } ov.remove(); };
  ov.addEventListener('pointerdown', (e) => { if (e.target === ov) close(); });
  ov.addEventListener('keydown', (e) => { if (e.key === 'Escape') { e.stopPropagation(); close(); } });
  ov.querySelector('[data-act=close]').onclick = close;

  const subsEl = ov.querySelector('#iaSubnets'), pickEl = ov.querySelector('#iaPick');
  const scanEl = ov.querySelector('#iaScan'), macEl = ov.querySelector('#iaMac'), ptrEl = ov.querySelector('#iaPtr'), devEl = ov.querySelector('#iaDev');
  const vEl = ov.querySelector('#iaVendor'), userEl = ov.querySelector('#iaUser'), passEl = ov.querySelector('#iaPass');
  const iaCred = bindCredPicker(ov, 'ia');
  hydrateCredPickers(ov);
  const progEl = ov.querySelector('#iaProg'), resEl = ov.querySelector('#iaRes'), filterEl = ov.querySelector('#iaFilter');
  const goBtn = ov.querySelector('#iaGo'), stopBtn = ov.querySelector('#iaStop'), csvBtn = ov.querySelector('#iaCsv');
  subsEl.innerHTML = subnets.map((s, i) => `<label style="display:block"><input type="checkbox" data-idx="${i}" checked/> <code>${U.escHtml(s.network)}/${s.bits}</code> · 已用 ${s.used}/${s.usable} · ${s.deviceCount} 台</label>`).join('');
  const selSubnets = () => {
    const out = [];
    subsEl.querySelectorAll('input[type=checkbox]').forEach(cb => { if (cb.checked) out.push(subnets[+cb.dataset.idx]); });
    return out;
  };
  const syncPick = () => { pickEl.textContent = '已选 ' + selSubnets().length + ' / ' + subnets.length + ' 个'; };
  subsEl.addEventListener('change', syncPick);
  syncPick();
  let audit = null, running = false, stopFlag = false;

  const ST = U.IPAM_AUDIT_STATUS;
  const renderAudit = () => {
    if (!audit) return;
    const s = audit.summary;
    const chip = (k, n) => `<span style="display:inline-block;margin-right:10px;color:${(ST[k] || {}).color || 'inherit'}"><b>${(ST[k] || {}).label || k}</b> ${n}</span>`;
    const head = '<div class="m-sub" style="margin:0 0 4px">规划 <b>' + s.planned + '</b> 个地址 · 实测观测 <b>' + s.observed + '</b> 个'
      + (s.unplannedSubnet ? ' · <b style="color:#f59e0b">' + s.unplannedSubnet + ' 个黑户落在规划网段之外</b>' : '')
      + ' · 网段空闲合计 ' + s.free + '</div>'
      + '<div style="margin:0 0 6px">' + chip('hijack', s.hijack) + chip('conflict', s.conflict) + chip('intruder', s.intruder) + chip('missing', s.missing) + chip('ok', s.ok) + (s.plannedOnly ? chip('planned', s.plannedOnly) : '') + '</div>';
    const subRows = audit.subnetAudit.map(x => '<tr><td><code>' + U.escHtml(x.network) + '/' + x.bits + '</code></td><td>' + x.used + '/' + x.usable + '</td>'
      + '<td>' + x.free + '</td><td>' + x.ok + '</td><td>' + (x.hijack ? '<b style="color:var(--danger)">' + x.hijack + '</b>' : '0') + '</td>'
      + '<td>' + (x.intruder ? '<b style="color:#f59e0b">' + x.intruder + '</b>' : '0') + '</td><td>' + x.missing + '</td><td>' + x.conflict + '</td></tr>').join('');
    const kw = (filterEl.value || '').trim().toLowerCase();
    const rows = audit.rows.filter(r => {
      if (!kw) return true;
      return (r.ip + ' ' + r.status + ' ' + (ST[r.status] || {}).label + ' ' + r.network + ' ' + (r.plannedBy || []).join(' ') + ' ' + (r.note || '')).toLowerCase().includes(kw);
    }).slice(0, 800);
    const rowHtml = rows.map(r => {
      const st = ST[r.status] || { label: r.status, color: 'inherit' };
      const node = (r.plannedBy || []).map(nm => state.nodes.find(n => String(n.name) === String(nm))).filter(Boolean)[0];
      return '<tr>'
        + '<td><code>' + U.escHtml(r.ip) + '</code></td>'
        + '<td style="color:' + st.color + '"><b>' + U.escHtml(st.label) + '</b></td>'
        + '<td><code style="font-size:11.5px">' + U.escHtml(r.network) + '/' + r.bits + '</code></td>'
        + '<td>' + U.escHtml((r.plannedBy || []).join('、') || '—') + '</td>'
        + '<td style="font-size:11.5px">' + U.escHtml((r.macs || []).join(' ') || '—') + '</td>'
        + '<td style="font-size:11.5px">' + U.escHtml((r.observedOn || []).map(x => x.devName + (x.ifn ? '/' + x.ifn : '') + (x.vlan ? '(V' + x.vlan + ')' : '')).join('、') || '—') + '</td>'
        + '<td style="font-size:11.5px">' + U.escHtml(r.note || '') + '</td>'
        + '<td>' + (node ? '<button type="button" class="tb nsv-mini-btn" data-loc="' + U.escHtml(node.id) + '">定位</button>' : '') + '</td></tr>';
    }).join('');
    resEl.innerHTML = head
      + '<table class="nb-table" id="iaSubTable"><tr><th>网段</th><th>已用/容量</th><th>空闲</th><th>登记在用</th><th>私接</th><th>黑户</th><th>未在线</th><th>冲突</th></tr>' + subRows + '</table>'
      + '<table class="nb-table" id="iaRowTable" style="margin-top:8px"><tr><th>IP</th><th>结论</th><th>网段</th><th>登记设备</th><th>MAC</th><th>观测点（设备/接口）</th><th>说明</th><th></th></tr>' + rowHtml + '</table>'
      + (audit.rows.length > rows.length ? '<div class="bk-empty">（仅显示前 800 行，共 ' + audit.rows.length + ' 行；可用筛选缩小范围）</div>' : '');
    resEl.querySelectorAll('button[data-loc]').forEach(b => { b.onclick = () => { select('node', b.dataset.loc); centerOn('node', b.dataset.loc); }; });
  };
  filterEl.addEventListener('input', renderAudit);

  goBtn.onclick = async () => {
    const picked = selSubnets();
    if (!picked.length) { toast('请至少勾选一个核对网段'); return; }
    const doScan = scanEl.checked, doDev = devEl.checked;
    if (!doScan && !doDev) { toast('至少选择一种采集方式（本机扫描 / 设备侧 ARP·MAC）'); return; }
    const deviceCands = devEl.checked ? cands : [];
    running = true; stopFlag = false;
    goBtn.disabled = true; stopBtn.disabled = false; csvBtn.disabled = true;
    audit = null;
    const alive = [];
    const ipMac = [];
    const log = [];
    const targets = picked.map(s => s.network + '/' + s.bits).join('\n');
    try {
      // ① 本机存活扫描（ICMP + 本机 ARP 的 MAC）
      if (doScan) {
        progEl.textContent = '本机存活扫描中（' + picked.length + ' 个网段，最多 4096 个地址）…';
        const r = await window.topoDiag.subnetScan({ targets, resolvePtr: ptrEl.checked });
        if (r && r.ok !== false && Array.isArray(r.alive)) {
          const macOn = macEl.checked;
          for (const a of r.alive) alive.push({ ip: a.ip, mac: macOn ? (a.mac || '') : '', ptr: a.ptr || '' });
          log.push('本机扫描：存活 ' + r.alive.length + '，未响应 ' + (r.dead || 0) + (macEl.checked ? '' : '（未取 MAC）'));
        } else {
          log.push('本机扫描失败：' + ((r && r.error) || '未知错误'));
        }
      }
      // ② 设备侧 ARP / MAC 表采集（只读；ARP 给 IP→MAC，MAC 表给 MAC→端口）
      if (doDev && !stopFlag) {
        const cmds = MAC_TRACE_CMDS[vEl.value] || MAC_TRACE_CMDS.auto;
        const fbPatch = iaCred.any() ? iaCred.patch() : null;
        let done = 0;
        const collected = [];
        const CONC = 2;
        for (let i = 0; i < deviceCands.length; i += CONC) {
          if (stopFlag) break;
          await Promise.all(deviceCands.slice(i, i + CONC).map(async (c) => {
            const host = c.cred ? c.cred.host : c.host;
            if (!host) return;
            const proto = c.cred ? c.cred.protocol : c.protocol;
            const port = c.cred && c.cred.port ? c.cred.port : (proto === 'telnet' ? 23 : 22);
            if (!c.cred && !fbPatch) return;
            try {
              const p = { host, commands: cmds, waitMs: 800, cmdTimeoutMs: 8000 };
              if (c.cred) {
                p.protocol = proto; p.port = port;
                p.username = c.cred.username; p.password = c.cred.password;
                p.privateKey = c.cred.authMode === 'key' ? c.cred.privateKey : '';
                p.keyPassphrase = c.cred.keyPass || '';
              } else {
                Object.assign(p, fbPatch);
              }
              p.expectFp = trustedFpOf(host, p.port || port);
              const r = await window.topoShell.runOneShot(p);
              if (r.fingerprint && r.fingerprint.fp) rememberTrustedFp(r.fingerprint.host || host, r.fingerprint.port || port, r.fingerprint.fp);
              const arp = [], mac = [];
              for (const o of (r.outputs || [])) {
                const p = U.parseArpMacTables(o && o.text);
                for (const x of p.arp) arp.push(x);
                for (const x of p.mac) mac.push(x);
              }
              if (arp.length || mac.length) {
                collected.push({ devId: c.node.id, devName: String(c.node.name || c.node.id), arp, mac });
              }
            } catch (e) { /* 单台失败不影响整体核对 */ }
            done++;
            progEl.textContent = '设备采集：' + done + ' / ' + deviceCands.length + ' 台（已采到 ' + collected.length + ' 台有 ARP/MAC 记录）…';
          }));
        }
        const rs = U.resolveIpMacObservations(collected);
        for (const x of rs.ipMac) ipMac.push(x);
        log.push('设备采集：' + collected.length + '/' + deviceCands.length + ' 台有记录，ARP/MAC 观测点 ' + rs.ipMac.length + ' 条'
          + (rs.orphanMac ? '（' + rs.orphanMac + ' 条纯二层 MAC 无 IP 佐证，未参与比对）' : ''));
      }
      audit = U.buildIpamAudit(data, { alive, ipMac, scanned: doScan });
      csvBtn.disabled = false;
      progEl.innerHTML = '核对完成。' + U.escHtml(log.join('；'));
    } catch (e) {
      progEl.innerHTML = '<span style="color:var(--danger)">核对异常：' + U.escHtml(String((e && e.message) || e)) + '</span>';
    }
    running = false; stopFlag = false;
    goBtn.disabled = false; stopBtn.disabled = true;
    renderAudit();
  };
  stopBtn.onclick = () => { stopFlag = true; toast('已请求停止'); };
  csvBtn.onclick = () => {
    if (!audit) { toast('还没有核对结果'); return; }
    const rows = [['IP', '结论', '网段', '掩码位', '登记设备', 'MAC', '观测点', '说明']];
    for (const r of audit.rows) {
      rows.push([r.ip, (ST[r.status] || {}).label || r.status, r.network, '/' + r.bits,
        (r.plannedBy || []).join('、'), (r.macs || []).join(' '),
        (r.observedOn || []).map(x => x.devName + (x.ifn ? '/' + x.ifn : '')).join('、'), r.note || '']);
    }
    rows.push([]);
    rows.push(['网段', '已用', '容量', '空闲', '登记在用', '私接', '黑户', '未在线', '冲突']);
    for (const x of audit.subnetAudit) rows.push([x.network + '/' + x.bits, String(x.used), String(x.usable), String(x.free), String(x.ok), String(x.hijack), String(x.intruder), String(x.missing), String(x.conflict)]);
    U.download('IPAM实网核对_' + U.fmtDate() + '.csv', new Blob([U.buildCSV(rows)], { type: 'text/csv;charset=utf-8' }));
    toast('已导出核对结果 CSV（' + audit.rows.length + ' 行）');
  };
  setTimeout(() => { if (document.body.contains(ov)) goBtn.focus(); }, 200);
}

/* ================= 接口总表（全部链路两端接口集中编辑） =================
 * 一张可筛选的表格集中查看/修改所有接口：接口名、IP、掩码位、VLAN、二层、聚合组；
 * 修改在「应用修改」时一次性写入（单个撤销步骤），与画布标注/校验/导出实时一致。 */
function openIfTable() {
  const rows = U.buildIfTableRows(state.nodes, state.links);
  if (!rows.length) { toast('当前没有已配置接口名的连线'); return; }
  const root = $('#modalRoot');
  const ov = document.createElement('div');
  ov.className = 'overlay';
  ov.innerHTML = `
    <div class="modal" role="dialog" style="width:1040px;height:82vh;display:flex;flex-direction:column">
      <h3>接口总表</h3>
      <div class="m-sub">全部链路两端接口集中编辑（${rows.length} 行，按设备排序）：直接修改后点<b>应用修改</b>一次写入（一个撤销步骤）；同一连线在「接口总表」中的行与画布/校验/生成配置/导出实时一致。</div>
      <div class="frow" style="display:flex;gap:10px;align-items:center;margin-bottom:6px">
        <input id="iftFilter" type="text" placeholder="筛选：设备 / 接口 / IP / VLAN / 对端…" style="flex:1"/>
        <span style="font-size:11.5px;color:var(--muted)">勾选「二层」将清空该接口 IP（与连线编辑弹窗口径一致）</span>
      </div>
      <div id="iftBody" style="flex:1;overflow:auto;border-top:1px solid var(--border);padding-top:6px"></div>
      <div class="m-actions">
        <button type="button" class="tb" data-act="csv">导出 CSV</button>
        <span style="flex:1"></span>
        <button type="button" class="tb" data-act="cancel">关闭</button>
        <button type="button" class="tb primary" data-act="apply">应用修改</button>
      </div>
    </div>`;
  root.appendChild(ov);
  ov.tabIndex = -1; ov.focus();
  // 未应用的修改先确认再丢弃（edits 为「应用修改」前的暂存表，非空即有未保存编辑）
  const close = () => {
    if (edits.size) {
      confirmBox('接口总表有 ' + edits.size + ' 处未应用的修改，关闭将丢失。仍要关闭？').then(ok => { if (ok) ov.remove(); });
      return;
    }
    ov.remove();
  };
  ov.addEventListener('pointerdown', (e) => { if (e.target === ov) close(); });
  ov.addEventListener('keydown', (e) => { if (e.key === 'Escape') { e.stopPropagation(); close(); } });
  ov.querySelector('[data-act=cancel]').onclick = close;
  const bodyEl = ov.querySelector('#iftBody');
  // 未保存的修改：key -> {ifn/ip/mask/vlan/agg/l2}（筛选重渲染时回填，不丢编辑）
  const edits = new Map();
  const val = (r, f) => {
    const e = edits.get(r.key);
    return e && e[f] !== undefined ? e[f] : r[f];
  };
  const rowHtml = (r) => `
    <tr data-key="${U.escHtml(r.key)}">
      <td class="ift-ro" title="${U.escHtml(r.nodeName)}">${U.escHtml(U.truncate(r.nodeName, 14))}</td>
      <td><input data-f="ifn" type="text" value="${U.escHtml(val(r, 'ifn'))}"/></td>
      <td><input data-f="ip" type="text" value="${U.escHtml(val(r, 'ip'))}"/></td>
      <td><input data-f="mask" type="number" min="0" max="32" style="width:56px" value="${U.escHtml(val(r, 'mask'))}"/></td>
      <td><input data-f="vlan" type="text" style="width:86px" value="${U.escHtml(val(r, 'vlan'))}"/></td>
      <td><input data-f="agg" type="text" style="width:110px" value="${U.escHtml(val(r, 'agg'))}" placeholder="如 Eth-Trunk1"/></td>
      <td style="text-align:center"><input data-f="l2" type="checkbox"${val(r, 'l2') ? ' checked' : ''}/></td>
      <td class="ift-ro">${U.escHtml(U.truncate(r.peerName, 14))}</td>
      <td class="ift-ro">${U.escHtml(r.peerIf)}</td>
      <td class="ift-ro">${U.escHtml(U.truncate(r.note, 20))}</td>
    </tr>`;
  const render = () => {
    const q = ov.querySelector('#iftFilter').value.trim().toLowerCase();
    const list = rows.filter(r => !q || [r.nodeName, r.ifn, r.ip, r.vlan, r.agg, r.peerName, r.peerIf]
      .some(v => v && String(v).toLowerCase().includes(q)));
    bodyEl.innerHTML = list.length
      ? `<table class="ift-table"><thead><tr><th>设备</th><th>接口</th><th>IP</th><th>掩码</th><th>VLAN</th><th>聚合组</th><th>二层</th><th>对端设备</th><th>对端接口</th><th>备注</th></tr></thead><tbody>${list.map(rowHtml).join('')}</tbody></table>`
      : '<div class="bk-empty">无匹配接口行</div>';
    bodyEl.querySelectorAll('tr[data-key]').forEach(tr => {
      const key = tr.dataset.key;
      tr.querySelectorAll('input[data-f]').forEach(inp => {
        const f = inp.dataset.f;
        const handler = () => {
          const e = Object.assign({}, edits.get(key) || {});
          e[f] = f === 'l2' ? inp.checked : inp.value;
          edits.set(key, e);
        };
        if (f === 'l2') inp.addEventListener('change', handler);
        else inp.addEventListener('input', handler);
      });
    });
  };
  render();
  ov.querySelector('#iftFilter').addEventListener('input', render);
  ov.querySelector('[data-act=csv]').onclick = () => {
    const data = [['设备', '接口', 'IP', '掩码位', 'VLAN', '二层', '聚合组', '对端设备', '对端接口', '备注']];
    for (const r0 of rows) {
      const r = { ifn: val(r0, 'ifn'), ip: val(r0, 'ip'), mask: val(r0, 'mask'), vlan: val(r0, 'vlan'), agg: val(r0, 'agg'), l2: val(r0, 'l2') };
      data.push([r0.nodeName, r.ifn, r.ip, String(r.mask), r.vlan, r.l2 ? '是' : '', r.agg, r0.peerName, r0.peerIf, r0.note]);
    }
    U.download(`接口总表_${U.fmtDate()}.csv`, new Blob([U.buildCSV(data)], { type: 'text/csv;charset=utf-8' }));
    toast('已导出接口总表 CSV');
  };
  ov.querySelector('[data-act=apply]').onclick = () => {
    if (!edits.size) { toast('没有需要应用的修改'); return; }
    pushUndo();
    let applied = 0;
    for (const [key, e] of edits) {
      const sp = key.lastIndexOf('|');
      const linkId = key.slice(0, sp), side = key.slice(sp + 1);
      const l = state.links.find(x => x.id === linkId);
      if (!l || (side !== 'a' && side !== 'b')) continue;
      if (e.ifn !== undefined) l[side + 'If'] = String(e.ifn).trim();
      if (e.mask !== undefined) {
        const m = parseInt(e.mask, 10);
        l[side + 'Mask'] = (m >= 0 && m <= 32) ? m : 24;
      }
      if (e.vlan !== undefined) {
        const v = String(e.vlan).trim();
        l[side + 'Vlan'] = v;
        if (v) { if (!l[side + 'VlanMode']) l[side + 'VlanMode'] = 'access'; }
        else l[side + 'VlanMode'] = '';
      }
      if (e.ip !== undefined) l[side + 'Ip'] = String(e.ip).trim();
      if (e.l2 !== undefined) {
        l[side + 'L2'] = !!e.l2;
        // 勾二层无条件清空 IP（写入顺序在 ip 之后）：同一行既勾二层又改 IP 时不得产出
        // 「二层接口却带 IP」的矛盾数据（与连线弹窗的「勾二层禁用 IP 输入」同口径）
        if (e.l2) l[side + 'Ip'] = '';
      }
      if (e.agg !== undefined) l.agg = String(e.agg).trim().slice(0, 32);
      applied++;
    }
    renderer.setData(state.nodes, state.links, state.texts, state.regions);
    refreshAll();
    saveGraph();
    edits.clear(); // 已全部写入：清空暂存表，下面走干净关闭（不再触发未保存确认）
    close();
    toast(`接口总表：已更新 ${applied} 个接口行（Ctrl+Z 可撤销）`);
  };
  setTimeout(() => { if (document.body.contains(ov)) ov.querySelector('#iftFilter').focus(); }, 250);
}

/* ================= 网段分析（网段视角的 IP 总览与异常检测） =================
 * 全部接口 IP / VLAN 接口 / 管理地址按 CIDR 归段：成员设备与链路、已用/可用与利用率、VLAN、来源；
 * 检测网段重叠、网段/广播地址误用、超容量；点击行定位并金色高亮该网段全部成员。 */
function focusNodeIds(ids) {
  const set = new Set(ids || []);
  const ns = state.nodes.filter(n => set.has(n.id));
  if (!ns.length) return;
  let x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity;
  for (const n of ns) {
    x0 = Math.min(x0, n.x); y0 = Math.min(y0, n.y);
    x1 = Math.max(x1, n.x + n.w); y1 = Math.max(y1, n.y + n.h);
  }
  const r = $('#svg').getBoundingClientRect();
  const w = Math.max(x1 - x0 + 180, 240), h = Math.max(y1 - y0 + 180, 240);
  const z = U.clamp(Math.min(r.width / w, r.height / h), 0.12, 1.4);
  renderer.setView({ x: r.width / 2 - (x0 + x1) / 2 * z, y: r.height / 2 - (y0 + y1) / 2 * z }, z);
}

function openSubnetAnalysis() {
  const { rows, stats } = U.buildSubnetTable(state.nodes, state.links);
  if (!rows.length) { toast('当前拓扑没有可分析的 IP 地址（先为连线接口或设备配置 IP）'); return; }
  const nameOf = (id) => { const n = state.nodes.find(x => x.id === id); return n ? n.name : '?'; };
  const flagText = (r) => {
    const t = [];
    if (r.flags.includes('overlap')) t.push(`与网段重叠：${r.overlaps.join('、')}（掩码规划冲突，请复核）`);
    if (r.flags.includes('netbc')) t.push('有接口 IP 误用网段地址或广播地址');
    if (r.flags.includes('overcap')) t.push(`已用 IP 数超过可用容量（${r.used}/${r.usable}）`);
    return t.join('；');
  };
  const badCount = stats.overlap + stats.netbc + stats.overcap;
  const sumHtml = badCount
    ? `<span style="color:var(--danger)">发现异常：${stats.overlap ? `网段重叠 ${stats.overlap} ` : ''}${stats.netbc ? `地址误用 ${stats.netbc} ` : ''}${stats.overcap ? `超容量 ${stats.overcap}` : ''}（状态列悬停查看详情）</span>`
    : '<span style="color:#10b981">未发现网段异常（重叠 / 地址误用 / 超容量）</span>';
  const srcText = (r) => [
    r.srcIf ? `接口 ${r.srcIf}` : '', r.srcSvi ? `VLAN接口 ${r.srcSvi}` : '', r.srcMgmt ? `管理 ${r.srcMgmt}` : ''
  ].filter(Boolean).join(' · ');
  const root = $('#modalRoot');
  const ov = document.createElement('div');
  ov.className = 'overlay';
  ov.innerHTML = `
    <div class="modal" role="dialog" style="width:1020px;height:82vh;display:flex;flex-direction:column">
      <h3>网段分析</h3>
      <div class="m-sub">${stats.subnetCount} 个网段 · ${stats.ipCount} 个地址（接口 / VLAN 接口 / 管理地址，管理地址无掩码信息按 /24 归组）；${sumHtml}；<b>点击行定位并金色高亮该网段全部成员</b></div>
      <div class="frow" style="display:flex;gap:10px;align-items:center;margin-bottom:6px">
        <input id="sntFilter" type="text" placeholder="筛选：网段 / VLAN / 设备名 / 来源…" style="flex:1"/>
        <span style="font-size:11.5px;color:var(--muted)">高亮可用「显示 ▾ 清除路径高亮」或下方按钮清除</span>
      </div>
      <div id="sntBody" style="flex:1;overflow:auto;border-top:1px solid var(--border);padding-top:6px"></div>
      <div class="m-actions">
        <button type="button" class="tb" data-act="csv">导出 CSV</button>
        <button type="button" class="tb" data-act="clear">清除高亮</button>
        <span style="flex:1"></span>
        <button type="button" class="tb" data-act="close">关闭</button>
      </div>
    </div>`;
  root.appendChild(ov);
  ov.tabIndex = -1; ov.focus();
  const close = () => { ov.remove(); renderer.clearPath(); };
  ov.addEventListener('pointerdown', (e) => { if (e.target === ov) close(); });
  ov.addEventListener('keydown', (e) => { if (e.key === 'Escape') { e.stopPropagation(); close(); } });
  ov.querySelector('[data-act=close]').onclick = close;
  ov.querySelector('[data-act=clear]').onclick = () => renderer.clearPath();
  const bodyEl = ov.querySelector('#sntBody');
  const locate = (r) => {
    renderer.highlightPath(r.nodeIds, r.linkIds);
    focusNodeIds(r.nodeIds);
  };
  const rowHtml = (r, i) => {
    const bad = r.flags.length > 0;
    const utilPct = Math.round(r.util * 100);
    const flagLines = [
      r.overlaps.length ? `重叠 ${U.escHtml(r.overlaps.join('、'))}` : '',
      r.flags.includes('netbc') ? '误用网段/广播地址' : '',
      r.flags.includes('overcap') ? `超容量 ${r.used}/${r.usable}` : ''
    ].filter(Boolean);
    return `
    <tr data-i="${i}" style="cursor:pointer" title="${U.escHtml(flagText(r) || '点击定位并高亮该网段成员')}">
      <td style="text-align:center;color:${bad ? 'var(--danger)' : 'var(--muted)'}">${bad ? '!' : '·'}</td>
      <td><b>${U.escHtml(r.cidr)}</b>${flagLines.length ? `<div style="font-size:11px;color:var(--danger)">${flagLines.join('<br/>')}</div>` : ''}</td>
      <td>${U.escHtml(r.mask)}</td>
      <td>${U.escHtml(r.vlanIds.join(', ')) || '—'}</td>
      <td style="text-align:center">${r.nodeIds.length}</td>
      <td style="text-align:center">${r.linkIds.length}</td>
      <td style="text-align:center">${r.used}/${r.usable}</td>
      <td style="text-align:center;${utilPct > 100 ? 'color:var(--danger)' : utilPct >= 80 ? 'color:#f59e0b' : ''}">${utilPct}%</td>
      <td>${U.escHtml(srcText(r))}</td>
    </tr>`;
  };
  const render = () => {
    const q = ov.querySelector('#sntFilter').value.trim().toLowerCase();
    const list = rows.map((r, i) => ({ r, i })).filter(({ r }) => !q
      || [r.cidr, r.vlanIds.join(' '), srcText(r), r.nodeIds.map(nameOf).join(' ')]
        .some(v => v && String(v).toLowerCase().includes(q)));
    bodyEl.innerHTML = list.length
      ? `<table class="ift-table"><thead><tr><th>状态</th><th>网段</th><th>掩码</th><th>VLAN</th><th>设备</th><th>链路</th><th>已用/可用</th><th>利用率</th><th>来源</th></tr></thead><tbody>${list.map(({ r, i }) => rowHtml(r, i)).join('')}</tbody></table>`
      : '<div class="bk-empty">无匹配网段</div>';
    bodyEl.querySelectorAll('tr[data-i]').forEach(tr => {
      tr.addEventListener('click', () => locate(rows[+tr.dataset.i]));
    });
  };
  render();
  ov.querySelector('#sntFilter').addEventListener('input', render);
  ov.querySelector('[data-act=csv]').onclick = () => {
    const data = [['网段', '掩码', 'VLAN', '设备数', '链路数', '已用IP', '可用地址', '利用率%', '接口地址', 'VLAN接口', '管理地址', '异常', '重叠网段', '成员设备']];
    for (const r of rows) {
      data.push([
        r.cidr, r.mask, r.vlanIds.join(' '), String(r.nodeIds.length), String(r.linkIds.length),
        String(r.used), String(r.usable), String(Math.round(r.util * 100)),
        String(r.srcIf), String(r.srcSvi), String(r.srcMgmt),
        flagText(r) || '', r.overlaps.join('、'), r.nodeIds.map(nameOf).join('、')
      ]);
    }
    U.download(`网段分析_${U.fmtDate()}.csv`, new Blob([U.buildCSV(data)], { type: 'text/csv;charset=utf-8' }));
    toast('已导出网段分析 CSV');
  };
  setTimeout(() => { if (document.body.contains(ov)) ov.querySelector('#sntFilter').focus(); }, 250);
}

/* ================= 自动布局 ================= */
function autoLayout() {
  if (!state.nodes.length) return;
  pushUndo(); // 力导向重排同样入撤销栈（与其余布局预设一致），否则误触发无法恢复
  layoutCancel = false;
  // 先给节点一个圆环初始位（layout 内部处理）
  const pts = {};
  const n = state.nodes.length;
  const cx = renderer.bbox() ? renderer.bbox().x + renderer.bbox().w / 2 : 0;
  const cy = renderer.bbox() ? renderer.bbox().y + renderer.bbox().h / 2 : 0;
  const R = Math.max(280, Math.sqrt(n) * 150);
  state.nodes.forEach((nd, i) => {
    const ang = (i / n) * Math.PI * 2;
    pts[nd.id] = { x: cx + Math.cos(ang) * R, y: cy + Math.sin(ang) * R };
  });
  Layout.runLayout(state.nodes, state.links, () => renderer.update(), {
    cancel: () => layoutCancel || state.mode !== 'normal'
  }).then(() => {
    if (!layoutCancel) renderer.fit();
    renderer.update();
    saveGraph(); // 布局后的位置也持久化
  });
}


/* ================= 布局预设 ================= */
function viewCenter() {
  const r = $('#svg').getBoundingClientRect();
  return renderer.toWorld(r.left + r.width / 2, r.top + r.height / 2);
}

function applyLayoutPreset(kind) {
  if (!state.nodes.length) { toast('画布为空，请先添加设备'); return; }
  pushUndo();
  const c = viewCenter();
  if (kind === 'ring') Layout.ringLayout(state.nodes, { cx: c.x, cy: c.y });
  else if (kind === 'grid') Layout.gridLayout(state.nodes, { cx: c.x, cy: c.y });
  else if (kind === 'layer') Layout.layerLayout(state.nodes, { cx: c.x, cy: c.y });
  else if (kind === 'tier') Layout.tierLayout(state.nodes, { cx: c.x, cy: c.y });
  else if (kind === 'topo') Layout.layerTopoLayout(state.nodes, state.links, { cx: c.x, cy: c.y });
  renderer.setData(state.nodes, state.links, state.texts, state.regions);
  refreshAll();
  renderer.fit();
  saveGraph();
  toast(kind === 'ring' ? '已应用环形布局' : kind === 'grid' ? '已应用网格布局' : kind === 'tier' ? '已应用三层架构布局（核心-汇聚-接入）' : kind === 'topo' ? '已应用拓扑分层布局（最少交叉）' : '已应用分层布局（按类型）');
}

/* ================= 路径分析 ================= */
function openPathAnalysis() {
  if (state.nodes.length < 2) { toast('至少需要两台设备才能分析路径'); return; }
  openModal({
    title: '路径分析',
    fields: [
      { name: 'from', label: '起点设备', type: 'select', options: state.nodes.map(n => [n.id, n.name]) },
      { name: 'to', label: '终点设备', type: 'select', options: state.nodes.map(n => [n.id, n.name]) }
    ],
    sub: state.downLinks.size ? `选择起点与终点（已排除 ${state.downLinks.size} 条故障链路）` : '选择起点与终点，高亮显示最短路径（BFS）',
    submit: '分析',
    onSubmit: (v) => {
      if (!v.from || !v.to) { toast('请选择起点与终点'); return; }
      const path = U.bestPath(state.nodes, state.links, v.from, v.to, { exclude: state.downLinks.size ? state.downLinks : null });
      if (!path) { toast(state.downLinks.size ? '两台设备之间不可达（可能因故障链路导致）' : '两台设备之间不可达'); return; }
      renderer.highlightPath(path.nodeIds, path.linkIds);
      const names = path.nodeIds.map(id => { const n = state.nodes.find(x => x.id === id); return n ? n.name : id; });
      // 逐跳查找链路而非按下标对应：bestPath 会把聚合组的多条成员链路展开为连续 lid，
      // linkIds 可能长于 nodeIds-1，按 ifText[i-1] 取值会整体错位导致接口标注丢失
      let steps = names[0];
      for (let i = 0; i + 1 < path.nodeIds.length; i++) {
        const a = path.nodeIds[i], b2 = path.nodeIds[i + 1];
        const hopLinks = path.linkIds
          .map(lid => state.links.find(x => x.id === lid))
          .filter(l => l && ((l.a === a && l.b === b2) || (l.a === b2 && l.b === a)));
        const ift = hopLinks
          .map(l => `（${(l.a === a ? l.aIf : l.bIf) || '—'} / ${(l.a === a ? l.bIf : l.aIf) || '—'}）`)
          .join('');
        steps += ' → ' + ift + names[i + 1];
      }
      const bottleneck = Number.isFinite(path.bottleneck) ? U.formatBw(path.bottleneck) : '';
      showPathResult(names.length - 1, steps, bottleneck);
    }
  });
}

function showPathResult(hops, steps, bottleneck) {
  const faultNote = state.downLinks.size ? `<div class="m-sub">已排除 ${state.downLinks.size} 条故障链路（红色虚线）</div>` : '';
  const root = $('#modalRoot');
  const ov = document.createElement('div');
  ov.className = 'overlay';
  ov.innerHTML = `
    <div class="modal" role="dialog" style="width:520px">
      <h3>路径分析结果</h3>
      <div class="m-sub">共 ${hops} 跳${bottleneck ? `，瓶颈带宽 <b>${bottleneck}</b>（按带宽优选）` : '（未设置带宽，按跳数优先）'}；路径已在画布中高亮为金色</div>
      ${faultNote}
      <div class="path-steps">${U.escHtml(steps)}</div>
      <div class="m-actions">
        <button type="button" class="tb" data-act="clear">清除高亮</button>
        <button type="button" class="tb" data-act="close">关闭</button>
      </div>
    </div>`;
  root.appendChild(ov);
  ov.tabIndex = -1; ov.focus();
  const close = () => { ov.remove(); };
  ov.addEventListener('pointerdown', (e) => { if (e.target === ov) { renderer.clearPath(); close(); } });
  ov.querySelector('[data-act=clear]').onclick = () => { renderer.clearPath(); close(); };
  ov.querySelector('[data-act=close]').onclick = () => close();
  ov.addEventListener('keydown', (e) => { if (e.key === 'Escape') { e.stopPropagation(); renderer.clearPath(); close(); } });
}

/* ================= 单点故障 / 故障影响分析 =================
 * 依据无向连通性：单点设备 = 割点（故障拆散网络）、关键链路 = 割边（两端无冗余路径）；
 * 同一对设备间的平行链路（含链路聚合成员）互为冗余。已标记故障的链路视为已断开。 */
function spofExclude() { return state.downLinks.size ? state.downLinks : null; }

function openSpofAnalysis() {
  if (!state.nodes.length) { toast('画布为空，请先导入或添加设备'); return; }
  const exclude = spofExclude();
  const { points, bridges } = U.spofAnalysis(state.nodes, state.links, { exclude });
  const byId = new Map(state.nodes.map(n => [n.id, n]));
  const nameOf = (id) => { const n = byId.get(id); return n ? n.name : id; };
  // 直连邻接（用于区分「结构性单点」与「仅隔离直连挂载设备」的局部单点，后者不逐条列出）
  const neighborsOf = (nid) => {
    const s = new Set();
    for (const l of state.links) {
      if (exclude && exclude.has(l.id)) continue;
      if (l.a === nid) s.add(l.b); else if (l.b === nid) s.add(l.a);
    }
    return s;
  };
  const rows = []; // { level, msg, sel: [kind, id], impactIds }
  let foldedPoints = 0, foldedBridges = 0;
  const impacts = points
    .map(pid => ({ pid, im: U.failureImpact(state.nodes, state.links, 'node', pid, { exclude }) }))
    .sort((x, y) => y.im.isolatedCount - x.im.isolatedCount || nameOf(x.pid).localeCompare(nameOf(y.pid), 'zh'));
  for (const { pid, im } of impacts) {
    const nbs = neighborsOf(pid);
    // 结构性单点：任一失联区域 ≥2 台，或含非直连设备（故障波及下游转接）；纯直连挂载折叠不列
    if (!im.groups.some(g => g.size >= 2 || g.nodeIds.some(x => !nbs.has(x)))) { foldedPoints++; continue; }
    rows.push({
      level: 'warning', sel: ['node', pid],
      impactIds: im.groups.reduce((s, g) => s.concat(g.nodeIds), []),
      msg: im.survivorCount === 0
        ? `单点设备：「${nameOf(pid)}」故障将拆散全部网络（${im.groups.length} 个孤立区域、${im.isolatedCount} 台设备互达中断）`
        : `单点设备：「${nameOf(pid)}」故障将导致 ${im.isolatedCount} 台设备失联`
          + (im.groups.length > 1 ? `（拆分为 ${im.groups.length} 个孤立区域）` : '')
    });
  }
  const bridgeImpacts = bridges
    .map(br => ({ br, im: U.failureImpact(state.nodes, state.links, 'link', br.linkId, { exclude }) }))
    .sort((x, y) => y.im.isolatedCount - x.im.isolatedCount);
  for (const { br, im } of bridgeImpacts) {
    if (im.isolatedCount < 2) { foldedBridges++; continue; } // 仅隔离单台直连设备 = 单上联，不逐条列出
    rows.push({
      level: 'info', sel: ['link', br.linkId], impactIds: im.isolated || [],
      msg: `关键链路（无冗余）：${nameOf(br.a)} ⇄ ${nameOf(br.b)} 故障将隔离 ${im.isolatedCount} 台设备`
    });
  }

  const pCount = rows.filter(r => r.sel[0] === 'node').length;
  const bCount = rows.length - pCount;
  const cls = { warning: 'warn', info: 'info' };
  const icon = { warning: '!', info: 'i' };
  const rowsHtml = rows.length ? rows.map((r, idx) => `
    <div class="vrow ${cls[r.level]}" data-idx="${idx}" style="cursor:pointer" title="点击定位并在画布高亮受影响设备">
      <span class="v-ic">${icon[r.level]}</span>
      <span class="v-msg">${U.escHtml(r.msg)}</span>
      <button type="button" class="tb icon" data-act="locate" title="定位到画布">
        <svg viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" stroke-width="2"><circle cx="12" cy="12" r="3"/><path d="M12 2.5v4M12 17.5v4M2.5 12h4M17.5 12h4"/></svg>
      </button>
    </div>`).join('') : `<div class="vrow ok"><span class="v-ic">✓</span><span class="v-msg">未发现结构性单点故障：任意单台设备或单条链路故障，其余设备仍保持互联。</span></div>`;
  const foldedParts = [];
  if (foldedPoints) foldedParts.push(`${foldedPoints} 台设备故障仅隔离直连挂载设备`);
  if (foldedBridges) foldedParts.push(`${foldedBridges} 条链路仅影响单台直连设备`);
  const foldedNote = foldedParts.length
    ? `<div class="m-sub" style="margin-top:6px">另有 ${foldedParts.join('、')}（影响范围局部，未逐条列出；右键设备/连线「故障影响分析」可单独分析）</div>` : '';
  const root = $('#modalRoot');
  const ov = document.createElement('div');
  ov.className = 'overlay';
  ov.innerHTML = `
    <div class="modal" role="dialog" style="width:620px">
      <h3>单点故障分析</h3>
      <div class="m-sub">${pCount} 台单点设备 · ${bCount} 条无冗余关键链路${exclude ? `（已排除 ${state.downLinks.size} 条故障链路）` : ''}；点击条目定位并红色高亮受影响设备</div>
      <div class="v-list">${rowsHtml}</div>
      ${foldedNote}
      <div class="m-actions"><button type="button" class="tb" data-act="close">关闭</button></div>
    </div>`;
  root.appendChild(ov);
  ov.tabIndex = -1; ov.focus();
  const close = () => { ov.remove(); renderer.clearImpact(); };
  ov.addEventListener('pointerdown', (e) => { if (e.target === ov) close(); });
  ov.querySelector('[data-act=close]').addEventListener('click', close);
  ov.addEventListener('keydown', (e) => { if (e.key === 'Escape') { e.stopPropagation(); close(); } });
  ov.querySelectorAll('[data-act=locate]').forEach(btn => {
    btn.addEventListener('click', () => {
      const r = rows[+btn.closest('.vrow').dataset.idx];
      close();
      const [kind, id] = r.sel;
      select(kind, id, { center: true });
      if (r.impactIds.length) renderer.highlightImpact(r.impactIds);
    });
  });
}

/* 右键单台设备 / 单条链路的故障影响分析：精确模拟该单点故障 */
function openImpactAnalysis(kind, id) {
  const exclude = spofExclude();
  const byId = new Map(state.nodes.map(n => [n.id, n]));
  const nameOf = (nid) => { const n = byId.get(nid); return n ? n.name : nid; };
  const chips = (ids) => ids.map(nid => `<button type="button" class="imp-chip" data-nid="${nid}" title="点击定位">${U.escHtml(nameOf(nid))}</button>`).join('');
  let title = '', sub = '', body = '';

  if (kind === 'node') {
    const n = byId.get(id);
    if (!n) return;
    const im = U.failureImpact(state.nodes, state.links, 'node', id, { exclude });
    title = `故障影响分析：${n.name}`;
    if (!im.isSPOF) {
      sub = `「${n.name}」非单点设备：故障后其余设备仍保持互联（无下游转接依赖或存在冗余路径）`;
    } else if (im.survivorCount === 0) {
      sub = `「${n.name}」为单点设备：故障后网络拆分为 ${im.groups.length} 个孤立区域、${im.isolatedCount} 台设备互达中断（红色高亮），无存续主网络`;
    } else {
      sub = `「${n.name}」为单点设备：故障后 ${im.isolatedCount} 台设备与主网络失联（红色高亮），存续主网络 ${im.survivorCount} 台`;
      body = `<div class="imp-groups">${im.groups.map((g, i) => `
        <div class="imp-group">
          <div class="imp-gt">失联区域 ${i + 1}（${g.size} 台，点击设备名定位）</div>
          <div class="imp-chips">${chips(g.nodeIds)}</div>
        </div>`).join('')}</div>`;
      renderer.highlightImpact(im.groups.reduce((s, g) => s.concat(g.nodeIds), []));
    }
  } else {
    const l = state.links.find(x => x.id === id);
    if (!l) return;
    const im = U.failureImpact(state.nodes, state.links, 'link', id, { exclude });
    title = `故障影响分析：${nameOf(l.a)} ⇄ ${nameOf(l.b)}`;
    if (im.redundant) {
      sub = `该链路故障不影响连通：两端存在冗余路径${im.reroute && im.reroute.linkIds.length ? `（绕行 ${im.reroute.linkIds.length} 跳，画布已金色高亮）` : ''}`;
      if (im.reroute && im.reroute.nodeIds.length > 1) {
        const steps = im.reroute.nodeIds.map(nid => nameOf(nid)).join(' → ');
        body = `<div class="path-steps">${U.escHtml(steps)}</div>`;
        renderer.highlightPath(im.reroute.nodeIds, im.reroute.linkIds);
      }
    } else {
      sub = `该链路为关键链路（无冗余）：故障将使 ${im.isolatedCount} 台设备与主网络隔离（红色高亮）`;
      body = `<div class="imp-groups"><div class="imp-group">
        <div class="imp-gt">受影响区域（${im.isolatedCount} 台，点击设备名定位）</div>
        <div class="imp-chips">${chips(im.isolated)}</div>
      </div></div>`;
      renderer.highlightImpact(im.isolated);
    }
  }

  const root = $('#modalRoot');
  const ov = document.createElement('div');
  ov.className = 'overlay';
  ov.innerHTML = `
    <div class="modal" role="dialog" style="width:560px">
      <h3>${U.escHtml(title)}</h3>
      <div class="m-sub">${U.escHtml(sub)}</div>
      ${exclude ? `<div class="m-sub">已排除 ${state.downLinks.size} 条故障链路（红色虚线）</div>` : ''}
      ${body}
      <div class="m-actions">
        <button type="button" class="tb" data-act="clear">清除高亮</button>
        <button type="button" class="tb" data-act="close">关闭</button>
      </div>
    </div>`;
  root.appendChild(ov);
  ov.tabIndex = -1; ov.focus();
  const close = () => { ov.remove(); renderer.clearImpact(); }; // 金色绕行路径保留，用「显示 ▾ 清除路径高亮」清除
  ov.addEventListener('pointerdown', (e) => { if (e.target === ov) close(); });
  ov.querySelector('[data-act=clear]').onclick = () => { renderer.clearImpact(); renderer.clearPath(); close(); };
  ov.querySelector('[data-act=close]').onclick = close;
  ov.addEventListener('keydown', (e) => { if (e.key === 'Escape') { e.stopPropagation(); close(); } });
  ov.querySelectorAll('.imp-chip').forEach(c => {
    c.onclick = () => select('node', c.dataset.nid, { center: true });
  });
}

/* ================= 设备模板库 ================= */
const DEVICE_TEMPLATES = [
  { label: '路由器（华为 AR）', type: 'router', name: 'AR-核心路由器', mgmt: '10.255.0.1' },
  { label: '路由器（思科 ISR）', type: 'router', name: 'ISR-边界路由器', mgmt: '10.255.0.1' },
  { label: '核心交换机', type: 'switch', name: '核心交换机', mgmt: '10.255.0.2' },
  { label: '接入交换机', type: 'switch', name: '接入交换机', mgmt: '10.255.0.3' },
  { label: '防火墙', type: 'firewall', name: '防火墙', mgmt: '10.255.0.254' },
  { label: '服务器', type: 'server', name: '服务器', mgmt: '' },
  { label: '终端 PC', type: 'pc', name: '办公PC', mgmt: '' },
  { label: '云 / 外网', type: 'cloud', name: '互联网出口', mgmt: '' }
];

function openTemplatePicker() {
  const root = $('#modalRoot');
  const ov = document.createElement('div');
  ov.className = 'overlay';
  ov.innerHTML = `
    <div class="modal" role="dialog" style="width:560px">
      <h3>从模板添加设备</h3>
      <div class="m-sub">点击模板即在画布中心添加（重名自动加序号），可随后双击编辑</div>
      <div class="tpl-grid">
        ${DEVICE_TEMPLATES.map((t, i) => `
          <button type="button" class="tb tpl" data-i="${i}">
            <i class="ic" data-ic="node"></i>
            <span><b>${U.escHtml(t.label)}</b><small>${U.escHtml(t.mgmt ? '管理 ' + t.mgmt : t.type)}</small></span>
          </button>`).join('')}
      </div>
      <div class="m-actions"><button type="button" class="tb" data-act="close">关闭</button></div>
    </div>`;
  root.appendChild(ov);
  ov.tabIndex = -1; ov.focus();
  const close = () => ov.remove();
  ov.addEventListener('pointerdown', (e) => { if (e.target === ov) close(); });
  ov.querySelector('[data-act=close]').onclick = close;
  ov.addEventListener('keydown', (e) => { if (e.key === 'Escape') { e.stopPropagation(); close(); } });
  ov.querySelectorAll('.tpl').forEach(btn => {
    btn.onclick = () => { const t = DEVICE_TEMPLATES[+btn.dataset.i]; close(); addTemplateDevice(t); };
  });
}

function addTemplateDevice(t) {
  const c = viewCenter();
  let name = t.name;
  let k = 2;
  while (state.nodes.some(n => n.name === name)) name = `${t.name}-${k++}`;
  pushUndo();
  const node = {
    id: U.uid('n'), name, type: t.type, note: '',
    x: c.x - U.nodeWidthForName(name) / 2, y: c.y - U.NODE_H / 2,
    w: U.nodeWidthForName(name), h: U.NODE_H, mgmt: t.mgmt
  };
  node.h = U.nodeHeightFor(node);
  node.y = c.y - node.h / 2;
  state.nodes.push(node);
  renderer.setData(state.nodes, state.links, state.texts, state.regions);
  refreshAll();
  saveGraph();
  select('node', node.id, { center: true });
  toast(`已添加「${name}」，双击可编辑`);
}

/* ================= 设备配置生成（自定义厂家风格） ================= */
function cfgVendorOptions() {
  const tpls = U.cfgTemplates();
  const builtin = [], custom = [];
  for (const k in tpls) {
    const t = tpls[k];
    (t.builtin ? builtin : custom).push(`<option value="${k}">${U.escHtml(t.label)}${t.builtin ? '' : '（自定义）'}</option>`);
  }
  return builtin.join('') + (custom.length ? '<optgroup label="自定义厂家">' + custom.join('') + '</optgroup>' : '');
}
/* 厂家选项（数组格式，供 openModal 的 select 字段使用） */
function cfgVendorOptionList() {
  const tpls = U.cfgTemplates();
  const out = [];
  for (const k in tpls) out.push([k, tpls[k].label + (tpls[k].builtin ? '' : '（自定义）')]);
  return out;
}
function openConfigGen() {
  if (!state.nodes.length) { toast('画布为空，请先导入或添加设备'); return; }
  const root = $('#modalRoot');
  const selIds = renderer.selIds;
  // 默认选中：画布有选中则取画布选中设备，否则全部
  const selDev = new Set(selIds.size ? selIds : state.nodes.map(n => n.id));
  const ov = document.createElement('div');
  ov.className = 'overlay';
  ov.innerHTML = `
    <div class="modal" role="dialog" style="width:700px">
      <h3>生成设备配置</h3>
      <div class="m-sub">按拓扑接口/IP 生成配置片段；可选 <b>静态路由</b>（自动推导）与 <b>VLAN</b>（连线/设备上显式配置的 VLAN 相关配置）；设备可在「编辑设备」中单独指定厂家（默认跟随此处全局选择）</div>
      <div class="m-row">
        <label>厂家风格</label>
        <select id="cfgVendor">${cfgVendorOptions()}</select>
        <button type="button" class="tb" id="cfgPick" title="勾选要生成配置的设备">选择设备</button>
        <span class="dp-count" id="cfgPickCnt" style="color:var(--muted);font-size:12px"></span>
        <label style="margin-left:16px;display:flex;align-items:center;gap:5px"><input id="cfgRoutes" type="checkbox" checked/> 静态路由</label>
        <label style="display:flex;align-items:center;gap:5px"><input id="cfgVlan" type="checkbox" checked/> VLAN</label>
        <button type="button" class="tb" id="cfgTplMgr" style="margin-left:auto">管理模板…</button>
      </div>
      <div id="cfgIssues" class="cfg-issues" style="display:none"></div>
      <textarea id="cfgOut" class="cfg-box" readonly spellcheck="false"></textarea>
      <div class="m-actions">
        <button type="button" class="tb" data-act="copy">复制配置</button>
        <button type="button" class="tb" data-act="dl">下载 .txt</button>
        <button type="button" class="tb" data-act="zip" title="全部选中设备各导出一个 .txt，按厂家分目录打包">下载 ZIP</button>
        <button type="button" class="tb" data-act="close">关闭</button>
      </div>
    </div>`;
  root.appendChild(ov);
  ov.tabIndex = -1; ov.focus();
  const close = () => ov.remove();
  const total = state.nodes.length;
  const refreshCount = () => {
    const n = selDev.size;
    ov.querySelector('#cfgPickCnt').textContent = n === total ? `（全部 ${total} 台）` : `（${n} / ${total} 台）`;
  };
  const issuesEl = ov.querySelector('#cfgIssues');
  const renderIssues = () => {
    const r = U.checkConfigs(state.nodes, state.links);
    if (!r.issues.length) { issuesEl.style.display = 'none'; issuesEl.innerHTML = ''; return; }
    issuesEl.style.display = '';
    const errs = r.issues.filter(i => i.level === 'error');
    const warns = r.issues.filter(i => i.level === 'warn');
    issuesEl.innerHTML = '<div class="ci-head">生成前冲突检查：' + (errs.length ? '<b class="ci-err">' + errs.length + ' 处错误</b>' : '<b class="ci-ok">无错误</b>') + '，' + (warns.length ? '<b class="ci-warn">' + warns.length + ' 处警告</b>' : '无警告') + '</div>'
      + [...errs, ...warns].map(i => '<div class="ci-item ' + (i.level === 'error' ? 'ci-err' : 'ci-warn') + '">' + U.escHtml(i.device) + '：' + U.escHtml(i.msg) + '</div>').join('');
  };
  const gen = () => {
    renderIssues();
    const vendor = ov.querySelector('#cfgVendor').value;
    ov.querySelector('#cfgOut').value = selDev.size
      ? U.generateConfigs(state.nodes, state.links, vendor, {
          routes: ov.querySelector('#cfgRoutes').checked,
          vlan: ov.querySelector('#cfgVlan').checked,
          only: selDev
        })
      : '（未选择任何设备，请点击「选择设备」勾选）';
  };
  ov.querySelector('#cfgVendor').addEventListener('change', gen);
  ov.querySelector('#cfgRoutes').addEventListener('change', gen);
  ov.querySelector('#cfgVlan').addEventListener('change', gen);
  ov.querySelector('#cfgPick').onclick = () => openCfgDevicePicker(selDev, () => { refreshCount(); gen(); });
  ov.querySelector('#cfgTplMgr').onclick = () => openConfigTemplateManager(() => {
    ov.querySelector('#cfgVendor').innerHTML = cfgVendorOptions();
    gen();
  });
  refreshCount();
  gen();
  ov.addEventListener('pointerdown', (e) => { if (e.target === ov) close(); });
  ov.querySelector('[data-act=close]').onclick = close;
  ov.querySelector('[data-act=copy]').onclick = () => {
    const txt = ov.querySelector('#cfgOut').value;
    const done = () => toast('配置已复制到剪贴板');
    if (navigator.clipboard && navigator.clipboard.writeText) {
      navigator.clipboard.writeText(txt).then(done).catch(() => fallbackCopy(txt, done));
    } else fallbackCopy(txt, done);
  };
  ov.querySelector('[data-act=dl]').onclick = () => {
    U.download(`设备配置_${U.fmtDate()}.txt`, new Blob([ov.querySelector('#cfgOut').value], { type: 'text/plain;charset=utf-8' }));
    toast('已下载设备配置文本');
  };
  ov.querySelector('[data-act=zip]').onclick = () => {
    const vendor = ov.querySelector('#cfgVendor').value;
    const tplOf = (n) => (n.vendor && U.cfgTemplates()[n.vendor]) ? n.vendor : vendor;
    const targets = selDev.size ? state.nodes.filter(n => selDev.has(n.id)) : state.nodes;
    const files = targets.map(n => {
      const v = tplOf(n);
      // 设备名做条目名消毒：剔除路径分隔符/保留字符/..，防 ZIP 条目名穿越（zip-slip 生成面）
      const safeName = String(n.name || n.id)
        .replace(/[\\/:*?"<>|\u0000-\u001f\u007f]/g, '_').replace(/\.\./g, '_')
        .replace(/^\.+/, '').replace(/[. ]+$/, '').trim().slice(0, 60) || n.id;
      return { name: (v || 'huawei') + '/' + safeName + '.txt', content: U.generateConfigs(state.nodes, state.links, v, { routes: ov.querySelector('#cfgRoutes').checked, vlan: ov.querySelector('#cfgVlan').checked, only: new Set([n.id]) }) };
    });
    if (!files.length) { toast('没有可导出的设备'); return; }
    U.download(`设备配置_${U.fmtDate()}.zip`, new Blob([U.zipFiles(files)], { type: 'application/zip' }));
    toast('已下载配置 ZIP（' + files.length + ' 个设备，按厂家分目录）');
  };
  ov.addEventListener('keydown', (e) => { if (e.key === 'Escape') { e.stopPropagation(); close(); } });
}

/* 设备多选选择器：从 state.nodes 勾选子集（供配置生成/其它批量功能复用） */
function openCfgDevicePicker(selSet, onDone) {
  const root = $('#modalRoot');
  const ov = document.createElement('div');
  ov.className = 'overlay';
  ov.innerHTML = `
    <div class="modal" role="dialog" style="width:520px">
      <h3>选择设备</h3>
      <div class="m-sub">勾选要生成配置的设备，仅输出所选设备。</div>
      <div class="search" style="margin:2px 0 8px"><i class="ic" data-ic="search"></i><input id="dpSearch" type="text" placeholder="搜索设备 / 类型 / 管理地址…"/></div>
      <div class="dp-list" id="dpList"></div>
      <div class="m-row" style="margin-top:8px">
        <button type="button" class="tb" data-act="all">全选</button>
        <button type="button" class="tb" data-act="none">清空</button>
        <button type="button" class="tb" data-act="inv">反选</button>
        <span class="dp-count" style="margin-left:auto">已选 <b id="dpCount">0</b> 台</span>
      </div>
      <div class="m-actions">
        <button type="button" class="tb" data-act="cancel">取消</button>
        <button type="button" class="tb primary" data-act="confirm">确定</button>
      </div>
    </div>`;
  root.appendChild(ov);
  ov.tabIndex = -1; ov.focus();
  const close = () => ov.remove();
  const check = {}; // id -> bool（工作副本，取消时丢弃）
  for (const n of state.nodes) check[n.id] = selSet.has(n.id);
  const dpList = ov.querySelector('#dpList');
  const dpCount = ov.querySelector('#dpCount');
  const q = () => (ov.querySelector('#dpSearch').value || '').trim().toLowerCase();
  const updateCount = () => { dpCount.textContent = Object.values(check).filter(Boolean).length; };
  const render = () => {
    const list = state.nodes.filter(n => {
      if (q()) {
        const name = String(n.name).toLowerCase(), mgmt = String(n.mgmt || '').toLowerCase(), type = U.getType(n.type).label.toLowerCase();
        if (!(name.includes(q()) || mgmt.includes(q()) || type.includes(q()))) return false;
      }
      return true;
    });
    dpList.innerHTML = list.map(n => {
      const t = U.getType(n.type);
      return `<label class="dp-item"><input type="checkbox" data-id="${n.id}" ${check[n.id] ? 'checked' : ''}/><span class="nm">${U.escHtml(n.name)}<span class="sub">${U.escHtml(t.label)}${n.mgmt ? ' · ' + U.escHtml(n.mgmt) : ''}</span></span></label>`;
    }).join('');
    dpList.querySelectorAll('input[type=checkbox]').forEach(i => {
      i.addEventListener('change', () => { check[i.dataset.id] = i.checked; updateCount(); });
    });
    if (!list.length) dpList.innerHTML = '<div style="color:var(--muted);font-size:12px;padding:14px 6px">无匹配设备</div>';
  };
  const setAll = (val) => { for (const n of state.nodes) check[n.id] = val; render(); updateCount(); };
  ov.querySelector('#dpSearch').addEventListener('input', render);
  ov.querySelector('[data-act=all]').onclick = () => setAll(true);
  ov.querySelector('[data-act=none]').onclick = () => setAll(false);
  ov.querySelector('[data-act=inv]').onclick = () => { for (const n of state.nodes) check[n.id] = !check[n.id]; render(); updateCount(); };
  ov.querySelector('[data-act=cancel]').onclick = close;
  ov.querySelector('[data-act=confirm]').onclick = () => {
    selSet.clear();
    for (const n of state.nodes) if (check[n.id]) selSet.add(n.id);
    close();
    onDone && onDone();
  };
  ov.addEventListener('pointerdown', (e) => { if (e.target === ov) close(); });
  ov.addEventListener('keydown', (e) => { if (e.key === 'Escape') { e.stopPropagation(); close(); } });
  render();
  updateCount();
  setTimeout(() => { if (document.body.contains(ov)) ov.querySelector('#dpSearch').focus(); }, 200);
}

/* 配置模板管理：内置模板只读，自定义模板可增删改（占位符 {name}{mgmt}{type}{iface}{ip}{peer}{peerIf}{vlan}{subnet}{nextHop}） */
function openConfigTemplateManager(done) {
  const root = $('#modalRoot');
  const ov = document.createElement('div');
  ov.className = 'overlay';
  ov.innerHTML = `
    <div class="modal" role="dialog" style="width:720px">
      <h3>配置模板管理</h3>
      <div class="m-sub" style="line-height:1.7">占位符（模板里直接写，生成时替换）：
        设备级 <b>{name}</b> 设备名 · <b>{mgmt}</b> 管理地址 · <b>{type}</b> 类型 · <b>{comment}</b> 注释符
        接口级 <b>{iface}</b> 本端接口 · <b>{ip}</b> 接口 IP · <b>{mask}</b> 掩码(255.255.255.0) · <b>{maskCidr}</b>(/24) · <b>{wildcard}</b>(0.0.0.255) · <b>{peer}</b> 对端设备 · <b>{peerIf}</b> 对端接口 · <b>{bw}</b> 带宽 · <b>{vlan}</b> VLAN · <b>{vlanList}</b>/<b>{vlanCsv}</b> VLAN列表 · <b>{vid}</b> SVI编号
        路由级 <b>{subnet}</b> 远端网段 · <b>{nextHop}</b> 下一跳</div>
      <div id="tplList" style="max-height:46vh;overflow:auto"></div>
      <div class="m-actions">
        <button type="button" class="tb" data-act="add">新增模板</button>
        <button type="button" class="tb" data-act="close">关闭</button>
      </div>
    </div>`;
  root.appendChild(ov);
  ov.tabIndex = -1; ov.focus();
  const close = () => { ov.remove(); done && done(); };
  const render = () => {
    const list = ov.querySelector('#tplList');
    const tpls = U.cfgTemplates();
    list.innerHTML = Object.keys(tpls).map(k => {
      const t = tpls[k];
      return `<div class="tpl-item" data-k="${k}">
        <div class="tpl-head"><b>${U.escHtml(t.label)}</b>${t.builtin ? '<span class="tpl-badge">内置</span>' : '<span class="tpl-badge custom">自定义</span>'}</div>
        <div class="tpl-actions">
          <button type="button" class="tb" data-act="edit">编辑</button>
          ${t.builtin ? '' : '<button type="button" class="tb danger" data-act="del">删除</button>'}
        </div>
      </div>`;
    }).join('');
    list.querySelectorAll('.tpl-item').forEach(item => {
      const k = item.dataset.k;
      item.querySelector('[data-act=edit]').onclick = () => editCfgTemplate(k);
      const del = item.querySelector('[data-act=del]');
      if (del) del.onclick = () => {
        confirmBox('删除自定义模板「' + (U.cfgTemplates()[k] || {}).label + '」？').then(ok => {
          if (!ok) return;
          delete (U.customCfgTemplates || {})[k];
          U.saveCustomCfgTemplates();
          render();
        });
      };
    });
  };
  const editCfgTemplate = (k) => {
    const t = U.cfgTemplates()[k];
    if (!t) return;
    const edit = document.createElement('div');
    edit.className = 'overlay';
    edit.innerHTML = `
      <div class="modal" role="dialog" style="width:680px">
        <h3>${t.builtin ? '查看模板' : '编辑模板'}：${U.escHtml(t.label)}</h3>
        <div class="m-row"><label>名称</label><input id="tplLabel" type="text" value="${U.escHtml(t.label)}" ${t.builtin ? 'disabled' : ''}/></div>
        <div class="m-row"><label>注释符</label><input id="tplComment" type="text" value="${U.escHtml(t.comment || '')}" style="width:70px" ${t.builtin ? 'disabled' : ''}/></div>
        <div class="m-sub" style="line-height:1.6">可用占位符：<b>{name}</b>设备名 <b>{mgmt}</b>管理 <b>{type}</b>类型 <b>{comment}</b>注释符 <b>{iface}</b>接口 <b>{ip}</b>IP <b>{mask}</b>掩码(255.255.255.0) <b>{maskCidr}</b>/24 <b>{wildcard}</b>反掩码 <b>{peer}</b>对端设备 <b>{peerIf}</b>对端接口 <b>{bw}</b>带宽 <b>{vlan}</b>VLAN <b>{vid}</b>SVI编号 <b>{vlanList}</b>VLAN列表(空格) <b>{vlanCsv}</b>VLAN列表(逗号) <b>{net}</b>远端网段 <b>{subnet}</b>网段CIDR <b>{nextHop}</b>下一跳</div>
        <div class="m-row" style="align-items:flex-start"><label>设备头</label><textarea id="tplHeader" style="height:54px">${U.escHtml(t.deviceHeader || '')}</textarea></div>
        <div class="m-row" style="align-items:flex-start"><label>无接口行<br/><small>无接口时显示</small></label><textarea id="tplNoIface" style="height:40px">${U.escHtml(t.noIface || '')}</textarea></div>
        <div class="m-row" style="align-items:flex-start"><label>接口块<br/><small>每行一条，三层口</small></label><textarea id="tplIface" style="height:110px">${U.escHtml((t.interface || []).join('\n'))}</textarea></div>
        <div class="m-row" style="align-items:flex-start"><label>接入端口<br/><small>access 模式</small></label><textarea id="tplAccess" style="height:48px">${U.escHtml((t.switchAccess || []).join('\n'))}</textarea></div>
        <div class="m-row" style="align-items:flex-start"><label>Trunk 口<br/><small>trunk 模式</small></label><textarea id="tplTrunk" style="height:48px">${U.escHtml((t.vlanTrunk || []).join('\n'))}</textarea></div>
        <div class="m-row" style="align-items:flex-start"><label>Hybrid 口<br/><small>hybrid 模式</small></label><textarea id="tplHybrid" style="height:48px">${U.escHtml((t.vlanHybrid || []).join('\n'))}</textarea></div>
        <div class="m-row" style="align-items:flex-start"><label>三层VLAN接口<br/><small>SVI，每行一条</small></label><textarea id="tplSvi" style="height:66px">${U.escHtml((t.svi || []).join('\n'))}</textarea></div>
        <div class="m-row" style="align-items:flex-start"><label>VLAN定义行<br/><small>单个</small></label><input id="tplVlanLine" type="text" value="${U.escHtml(t.vlanLine || '')}" style="flex:1" placeholder="如 vlan {vlan}"/></div>
        <div class="m-row" style="align-items:flex-start"><label>路由行<br/><small>可选</small></label><input id="tplRoute" type="text" value="${U.escHtml(t.route || '')}" style="flex:1"/></div>
        <div class="m-actions">
          <button type="button" class="tb" data-act="cancel">取消</button>
          <button type="button" class="tb primary" data-act="save">${t.builtin ? '关闭' : '保存'}</button>
        </div>
      </div>`;
    root.appendChild(edit);
    edit.tabIndex = -1; edit.focus();
    const c2 = () => edit.remove();
    edit.addEventListener('pointerdown', (e) => { if (e.target === edit) c2(); });
    edit.querySelector('[data-act=cancel]').onclick = c2;
    edit.querySelector('[data-act=save]').onclick = () => {
      if (t.builtin) { c2(); return; }
      const label = edit.querySelector('#tplLabel').value.trim();
      if (!label) { toast('模板名称不能为空'); return; }
      U.customCfgTemplates = U.customCfgTemplates || {};
      U.customCfgTemplates[k] = {
        key: k, label,
        comment: edit.querySelector('#tplComment').value.trim() || '#',
        deviceHeader: edit.querySelector('#tplHeader').value,
        noIface: edit.querySelector('#tplNoIface').value,
        interface: edit.querySelector('#tplIface').value.split('\n').map(s => s.trim()).filter(Boolean),
        switchAccess: edit.querySelector('#tplAccess').value.split('\n').map(s => s.trim()).filter(Boolean),
        vlanTrunk: edit.querySelector('#tplTrunk').value.split('\n').map(s => s.trim()).filter(Boolean),
        vlanHybrid: edit.querySelector('#tplHybrid').value.split('\n').map(s => s.trim()).filter(Boolean),
        svi: edit.querySelector('#tplSvi').value.split('\n').map(s => s.trim()).filter(Boolean),
        vlanLine: edit.querySelector('#tplVlanLine').value.trim(),
        route: edit.querySelector('#tplRoute').value.trim() || null
      };
      U.saveCustomCfgTemplates();
      c2(); render();
    };
    edit.addEventListener('keydown', (e) => { if (e.key === 'Escape') { e.stopPropagation(); c2(); } });
  };
  ov.querySelector('[data-act=add]').onclick = () => {
    let k = 'custom' + (Date.now() % 100000);
    while ((U.cfgTemplates())[k]) k = 'custom' + (Date.now() % 100000);
    U.customCfgTemplates = U.customCfgTemplates || {};
    U.customCfgTemplates[k] = {
      key: k, label: '自定义厂家',
      comment: '#',
      deviceHeader: '{comment} {name}  管理: {mgmt}  [{type}]',
      noIface: '{comment} （无接口配置）',
      interface: ['interface {iface}', ' ip address {ip} 255.255.255.0', ' description -> {peer}{peerIf}'],
      switchAccess: [],
      vlanTrunk: [], vlanHybrid: [], svi: [], vlanLine: '',
      route: null
    };
    U.saveCustomCfgTemplates();
    render();
    editCfgTemplate(k);
  };
  ov.addEventListener('pointerdown', (e) => { if (e.target === ov) close(); });
  ov.querySelector('[data-act=close]').onclick = close;
  ov.addEventListener('keydown', (e) => { if (e.key === 'Escape') { e.stopPropagation(); close(); } });
  render();
}

function fallbackCopy(text, done) {
  const ta = document.createElement('textarea');
  ta.value = text; ta.style.position = 'fixed'; ta.style.opacity = '0';
  document.body.appendChild(ta); ta.select();
  try { document.execCommand('copy'); done(); } catch (e) { toast('复制失败，请手动选择复制'); }
  ta.remove();
}

/* ================= IP 规划清单 ================= */
function openIpPlan() {
  if (!state.nodes.length) { toast('画布为空，请先导入或添加设备'); return; }
  const { rows, subnets } = U.ipPlan(state.nodes, state.links);
  const root = $('#modalRoot');
  const ov = document.createElement('div');
  ov.className = 'overlay';
  ov.innerHTML = `
    <div class="modal" role="dialog" style="width:560px">
      <h3>IP 规划清单</h3>
      <div class="m-sub">已按设备分组（${rows.length} 行，子网 ${subnets.length} 个）；Excel 中「设备名」列按设备合并单元格</div>
      <div class="m-actions">
        <button type="button" class="tb" data-act="copy">复制清单</button>
        <button type="button" class="tb" data-act="csv">导出 CSV</button>
        <button type="button" class="tb" data-act="xlsx">导出 Excel</button>
        <button type="button" class="tb" data-act="close">关闭</button>
      </div>
    </div>`;
  root.appendChild(ov);
  ov.tabIndex = -1; ov.focus();
  const close = () => ov.remove();
  const text = () => {
    const head = Object.keys(rows[0] || {});
    const lines = [head.join('\t')].concat(rows.map(r => head.map(k => r[k] == null ? '' : String(r[k])).join('\t')));
    lines.push('');
    lines.push('== 子网统计 ==');
    lines.push('网段\t设备数\t设备');
    for (const s of subnets) lines.push(s.cidr + '\t' + s.devices.length + '\t' + s.devices.join(', '));
    return lines.join('\n');
  };
  ov.addEventListener('pointerdown', (e) => { if (e.target === ov) close(); });
  ov.querySelector('[data-act=close]').onclick = close;
  ov.querySelector('[data-act=copy]').onclick = () => {
    const done = () => toast('IP 规划清单已复制');
    if (navigator.clipboard && navigator.clipboard.writeText) navigator.clipboard.writeText(text()).then(done).catch(() => fallbackCopy(text(), done));
    else fallbackCopy(text(), done);
  };
  ov.querySelector('[data-act=csv]').onclick = () => {
    const head = Object.keys(rows[0] || {});
    const arr = [head].concat(rows.map(r => head.map(k => r[k] == null ? '' : String(r[k]))));
    arr.push([]); arr.push(['== 子网统计 ==']);
    arr.push(['网段', '设备数', '设备']);
    for (const s of subnets) arr.push([s.cidr, s.devices.length, s.devices.join(', ')]);
    U.download(`IP规划_${U.fmtDate()}.csv`, new Blob([U.buildCSV(arr)], { type: 'text/csv;charset=utf-8' }));
    toast('已导出 IP 规划 CSV');
  };
  ov.querySelector('[data-act=xlsx]').onclick = () => {
    if (!window.XLSX) { toast('未加载 Excel 解析库（需联网），请改用 CSV 导出'); return; }
    const safeRows = rows.map(r => { const o = {}; for (const k in r) o[k] = U.sanitizeCell(r[k]); return o; });
    const wb = window.XLSX.utils.book_new();
    const ws = window.XLSX.utils.json_to_sheet(safeRows);
    // 设备名列合并：同一台设备的连续行合并成一个单元格（第 0 行表头，数据从第 1 行起，设备名列=0）
    const merges = U.deviceMergeRanges(safeRows);
    if (merges.length) ws['!merges'] = merges;
    // 列宽自适应
    const keys = Object.keys(rows[0] || {});
    ws['!cols'] = keys.map(k => ({ wch: Math.min(30, Math.max(8, U.spreadMinMax(rows.map(r => String(r[k] == null ? '' : r[k]).length))[1]) + 2) }));
    window.XLSX.utils.book_append_sheet(wb, ws, 'IP规划');
    // 子网统计 sheet 同样过 sanitizeCell：设备名/网段是用户可控值，未消毒会被 Excel 当公式执行（=HYPERLINK 等）
    window.XLSX.utils.book_append_sheet(wb, window.XLSX.utils.json_to_sheet(subnets.map(s => ({ 网段: U.sanitizeCell(s.cidr), 设备数: s.devices.length, 设备: U.sanitizeCell(s.devices.join(', ')) }))), '子网统计');
    const buf = window.XLSX.write(wb, { type: 'array', bookType: 'xlsx' });
    U.download(`IP规划_${U.fmtDate()}.xlsx`, new Blob([buf], { type: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet' }));
    toast('已导出 IP 规划 Excel（设备名已按设备合并单元格）');
  };
  ov.addEventListener('keydown', (e) => { if (e.key === 'Escape') { e.stopPropagation(); close(); } });
}

/* ================= IP 批量改段 ================= */
function openIpRenumber() {
  if (!state.nodes.length) { toast('画布为空，请先导入或添加设备'); return; }
  // 收集拓扑中的网段（接口 IP + 管理 IP）
  const subSet = new Map(); // cidr -> 数量
  const count = (ip) => { const s = U.subnetOf(ip); if (s) subSet.set(s, (subSet.get(s) || 0) + 1); };
  for (const l of state.links) { if (l.aIp) count(l.aIp); if (l.bIp) count(l.bIp); }
  for (const n of state.nodes) { for (const m of U.nodeMgmts(n)) count(m); }
  const options = [...subSet.keys()].sort();
  if (!options.length) { toast('拓扑中未发现 IP，无法改段'); return; }
  const root = $('#modalRoot');
  const ov = document.createElement('div');
  ov.className = 'overlay';
  ov.innerHTML = `
    <div class="modal" role="dialog" style="width:520px">
      <h3>IP 批量改段</h3>
      <div class="m-sub">把某个网段整体改到新网段，自动保留主机位（如 192.168.1.5 → 172.20.1.5）</div>
      <div class="m-row">
        <label>原网段</label>
        <select id="rnOld">${options.map(s => `<option value="${s}">${s}（${subSet.get(s)} 个 IP）</option>`).join('')}</select>
      </div>
      <div class="m-row">
        <label>新网段</label>
        <input id="rnNew" type="text" placeholder="例如 172.20.1.0/24" style="width:200px"/>
      </div>
      <div class="m-row"><label style="display:flex;align-items:center;gap:6px"><input id="rnMgmt" type="checkbox" checked/> 同步更新网段内的管理地址</label></div>
      <div class="m-sub" id="rnPreview"></div>
      <div class="m-actions">
        <button type="button" class="tb" data-act="cancel">取消</button>
        <button type="button" class="tb primary" data-act="apply">应用改段</button>
      </div>
    </div>`;
  root.appendChild(ov);
  ov.tabIndex = -1; ov.focus();
  const close = () => ov.remove();
  const preview = () => {
    const oldC = ov.querySelector('#rnOld').value;
    const newC = ov.querySelector('#rnNew').value.trim();
    const info = U.cidrInfo(newC);
    let ifCnt = 0, mgmtCnt = 0, devs = new Set();
    for (const l of state.links) {
      if (l.aIp && U.renumberIp(l.aIp, oldC, newC) !== l.aIp) { ifCnt++; devs.add(l.a); }
      if (l.bIp && U.renumberIp(l.bIp, oldC, newC) !== l.bIp) { ifCnt++; devs.add(l.b); }
    }
    if (ov.querySelector('#rnMgmt').checked) {
      for (const n of state.nodes) { for (const m of U.nodeMgmts(n)) { if (U.renumberIp(m, oldC, newC) !== m) { mgmtCnt++; devs.add(n.id); } } }
    }
    const ok = info ? (info.prefix >= U.cidrInfo(oldC).prefix ? '' : '（注意：新网段主机位更少，超出部分会被截断）') : '（新网段格式无效）';
    ov.querySelector('#rnPreview').textContent = `将更新 ${ifCnt} 个接口 IP、${mgmtCnt} 个管理地址，涉及 ${devs.size} 台设备${ok}`;
  };
  ov.querySelector('#rnOld').addEventListener('change', preview);
  ov.querySelector('#rnNew').addEventListener('input', preview);
  ov.querySelector('#rnMgmt').addEventListener('change', preview);
  preview();
  ov.addEventListener('pointerdown', (e) => { if (e.target === ov) close(); });
  ov.querySelector('[data-act=cancel]').onclick = close;
  ov.querySelector('[data-act=apply]').onclick = () => {
    const oldC = ov.querySelector('#rnOld').value;
    const newC = ov.querySelector('#rnNew').value.trim();
    if (!U.cidrInfo(newC)) { toast('新网段格式无效，应为 CIDR 如 172.20.1.0/24'); return; }
    const incMgmt = ov.querySelector('#rnMgmt').checked;
    let changed = 0;
    pushUndo();
    for (const l of state.links) {
      if (l.aIp && U.renumberIp(l.aIp, oldC, newC) !== l.aIp) { l.aIp = U.renumberIp(l.aIp, oldC, newC); changed++; }
      if (l.bIp && U.renumberIp(l.bIp, oldC, newC) !== l.bIp) { l.bIp = U.renumberIp(l.bIp, oldC, newC); changed++; }
    }
    if (incMgmt) {
      for (const n of state.nodes) {
        const list = U.nodeMgmts(n).map(m => U.renumberIp(m, oldC, newC));
        const before = U.nodeMgmts(n).join('|');
        U.setNodeMgmts(n, list);
        if (U.nodeMgmts(n).join('|') !== before) changed++;
      }
    }
    close();
    renderer.setData(state.nodes, state.links, state.texts, state.regions);
    refreshAll();
    saveGraph();
    toast(changed ? `已改段：${oldC} → ${newC}，共更新 ${changed} 个 IP` : '没有 IP 位于该网段，未做修改');
  };
  ov.addEventListener('keydown', (e) => { if (e.key === 'Escape') { e.stopPropagation(); close(); } });
}

/* ================= IP 子网计算器 ================= */
function openSubnetCalc() {
  // 收集拓扑中的网段供快速填充（接口 IP + 管理 IP，按出现次数排序）
  const subCnt = new Map();
  const count = (ip) => { const s = U.subnetOf(ip); if (s) subCnt.set(s, (subCnt.get(s) || 0) + 1); };
  for (const l of state.links) { if (l.aIp) count(l.aIp); if (l.bIp) count(l.bIp); }
  for (const n of state.nodes) { for (const m of U.nodeMgmts(n)) count(m); }
  const subOptions = [...subCnt.keys()].sort((a, b) => (subCnt.get(b) - subCnt.get(a)) || a.localeCompare(b, 'zh'));
  const KIND_TEXT = { network: '网络地址', broadcast: '广播地址', host: '主机地址' };
  const root = $('#modalRoot');
  const ov = document.createElement('div');
  ov.className = 'overlay';
  ov.innerHTML = `
    <div class="modal" role="dialog" style="width:560px">
      <h3>IP 子网计算器</h3>
      <div class="m-sub">掩码支持 CIDR（/26）、点分掩码（255.255.255.192）与反掩码（0.0.0.63），留空默认 /24</div>
      <div class="m-row">
        <label>IP 地址</label>
        <input id="scIp" type="text" placeholder="例如 192.168.1.130/26" style="width:230px"/>
        <label style="margin-left:10px">掩码</label>
        <input id="scMask" type="text" placeholder="/26 或 255.255.255.192" style="width:170px"/>
      </div>
      ${subOptions.length ? `<div class="m-row"><label>拓扑网段</label><select id="scPreset"><option value="">— 从拓扑中选择网段 —</option>${subOptions.map(s => `<option value="${U.escHtml(s)}">${U.escHtml(s)}（${subCnt.get(s)} 个 IP）</option>`).join('')}</select></div>` : ''}
      <div id="scResult" class="m-sub" style="font-family:Consolas,monospace;line-height:1.9;white-space:pre-wrap"></div>
      <div class="m-actions">
        <button type="button" class="tb" data-act="copy">复制结果</button>
        <span style="flex:1"></span>
        <button type="button" class="tb" data-act="cancel">关闭</button>
      </div>
    </div>`;
  root.appendChild(ov);
  ov.tabIndex = -1; ov.focus();
  const close = () => ov.remove();
  const calc = () => {
    const parsed = U.parseIpMaskText(ov.querySelector('#scIp').value);
    const maskTxt = ov.querySelector('#scMask').value.trim();
    const box = ov.querySelector('#scResult');
    if (!parsed) { box.textContent = ov.querySelector('#scIp').value.trim() ? 'IP 或掩码格式无效（示例：192.168.1.130/26）' : '请输入 IP 地址'; return null; }
    const bits = (maskTxt ? U.maskTextToBits(maskTxt) : null);
    if (maskTxt && bits == null) { box.textContent = '掩码格式无效（支持 /26、255.255.255.192、0.0.0.63）'; return null; }
    const r = U.subnetCalc(parsed.ip, bits == null ? parsed.bits : bits);
    if (!r) { box.textContent = '无法计算：请检查 IP 与掩码'; return null; }
    box.textContent =
      `网络地址  ${r.network}/${r.bits}    掩码  ${r.mask}    反掩码  ${r.wildcard}\n` +
      `广播地址  ${r.broadcast}\n` +
      `可用范围  ${r.first} ~ ${r.last}    可用主机  ${r.usable} 个（共 ${r.total} 个地址）\n` +
      `当前地址  ${r.ip}（${KIND_TEXT[r.kind] || '主机地址'}）`;
    return r;
  };
  ov.querySelector('#scIp').addEventListener('input', calc);
  ov.querySelector('#scMask').addEventListener('input', calc);
  const preset = ov.querySelector('#scPreset');
  if (preset) preset.addEventListener('change', () => {
    const cidr = preset.value;
    if (!cidr) return;
    const i = cidr.lastIndexOf('/');
    ov.querySelector('#scIp').value = cidr.slice(0, i);
    ov.querySelector('#scMask').value = cidr.slice(i);
    calc();
  });
  ov.querySelector('[data-act=copy]').onclick = async () => {
    const txt = ov.querySelector('#scResult').textContent;
    if (!txt) { toast('暂无可复制的结果'); return; }
    try { await navigator.clipboard.writeText(txt); toast('已复制计算结果'); }
    catch (e) { toast('复制失败：' + (e && e.message || e)); }
  };
  ov.querySelector('[data-act=cancel]').onclick = close;
  ov.addEventListener('pointerdown', (e) => { if (e.target === ov) close(); });
  ov.addEventListener('keydown', (e) => { if (e.key === 'Escape') { e.stopPropagation(); close(); } });
  // 默认带入选中设备的管理地址（画布有选中时打开即算）
  const selId = state.sel && state.sel.kind === 'node' ? state.sel.id : (renderer.selIds.size ? [...renderer.selIds][0] : null);
  const selNode = selId ? state.nodes.find(n => n.id === selId) : null;
  const mgmt0 = selNode ? U.nodeMgmts(selNode)[0] : null;
  if (mgmt0) { ov.querySelector('#scIp').value = mgmt0; }
  calc();
}
function exportReport() {
  if (!state.nodes.length) { toast('画布为空，请先导入或添加设备'); return; }
  const html = U.buildReportHtml(state.nodes, state.links);
  U.download(`拓扑设计报告_${U.fmtDate()}.html`, new Blob([html], { type: 'text/html;charset=utf-8' }));
  toast('已导出拓扑设计报告（HTML，含设备/IP/子网/链路）');
}

/* ================= 多选对齐 / 分布 ================= */
function openAlign() {
  const ids = new Set(renderer.selectedNodes()); // selectedNodes() 返回数组，这里转 Set 供 has() 判断
  if (ids.size < 2) { toast('请先多选至少两台设备（Ctrl 点选 / Shift 框选）'); return; }
  const root = $('#modalRoot');
  const ov = document.createElement('div');
  ov.className = 'overlay';
  const acts = [
    ['left', '左对齐'], ['hcenter', '水平居中'], ['right', '右对齐'],
    ['top', '顶部对齐'], ['vcenter', '垂直居中'], ['bottom', '底部对齐'],
    ['hdist', '水平等距'], ['vdist', '垂直等距']
  ];
  ov.innerHTML = `
    <div class="modal" role="dialog" style="width:520px">
      <h3>对齐 / 分布（已选 ${ids.size} 台设备）</h3>
      <div class="m-sub">按当前相对位置对齐或等距分布，Ctrl+Z 可撤销</div>
      <div class="align-grid">
        ${acts.map(([k, lb]) => `<button type="button" class="tb" data-k="${k}">${lb}</button>`).join('')}
      </div>
      <div class="m-actions"><button type="button" class="tb" data-act="close">关闭</button></div>
    </div>`;
  root.appendChild(ov);
  ov.tabIndex = -1; ov.focus();
  const close = () => ov.remove();
  ov.addEventListener('pointerdown', (e) => { if (e.target === ov) close(); });
  ov.querySelector('[data-act=close]').onclick = close;
  ov.querySelectorAll('.align-grid .tb').forEach(btn => {
    btn.onclick = () => {
      const nodes = state.nodes.filter(n => ids.has(n.id));
      pushUndo();
      U.alignNodes(nodes, btn.dataset.k);
      renderer.setData(state.nodes, state.links, state.texts, state.regions);
      refreshAll(); saveGraph();
      toast('已执行「' + btn.textContent + '」');
      close();
    };
  });
  ov.addEventListener('keydown', (e) => { if (e.key === 'Escape') { e.stopPropagation(); close(); } });
}

/** 工程对比结果弹窗（复用：文件对比 / 备份库对比） */
function showProjectDiff(d, vsTitle, vsMeta) {
  const row = (items) => items.length ? items.map(x => `<div class="tt-r">· ${U.escHtml(x)}</div>`).join('') : '<div class="tt-r" style="color:var(--muted)">无</div>';
  const chg = d.changedNodes.length ? d.changedNodes.map(c => `<div class="tt-r">· ${U.escHtml(c.name)}：${U.escHtml(c.from.mgmt || '-')} → ${U.escHtml(c.to.mgmt || '-')}</div>`).join('') : '<div class="tt-r" style="color:var(--muted)">无</div>';
  const root = $('#modalRoot');
  const ov = document.createElement('div');
  ov.className = 'overlay';
  ov.innerHTML = `
    <div class="modal" role="dialog" style="width:560px">
      <h3>工程对比结果</h3>
      <div class="m-sub">当前工程 vs ${U.escHtml(vsTitle)}${vsMeta ? `（${U.escHtml(vsMeta)}）` : ''}</div>
      <div style="display:grid;grid-template-columns:1fr 1fr;gap:4px 18px;max-height:48vh;overflow:auto">
        <div><b style="color:var(--danger)">新增设备 ${d.addedNodes.length}</b>${row(d.addedNodes)}</div>
        <div><b style="color:var(--danger)">删除设备 ${d.removedNodes.length}</b>${row(d.removedNodes)}</div>
        <div><b>变更设备 ${d.changedNodes.length}</b>${chg}</div>
        <div><b style="color:var(--accent)">新增链路 ${d.addedLinks.length}</b>${row(d.addedLinks)}</div>
        <div><b style="color:var(--accent)">删除链路 ${d.removedLinks.length}</b>${row(d.removedLinks)}</div>
      </div>
      <div class="m-actions"><button type="button" class="tb" data-act="close">关闭</button></div>
    </div>`;
  root.appendChild(ov);
  ov.tabIndex = -1; ov.focus();
  const close = () => ov.remove();
  ov.addEventListener('pointerdown', (e) => { if (e.target === ov) close(); });
  ov.querySelector('[data-act=close]').onclick = close;
  ov.addEventListener('keydown', (e) => { if (e.key === 'Escape') { e.stopPropagation(); close(); } });
}

/* ================= 工程对比（diff） ================= */
function openProjectDiff() {
  if (!state.nodes.length) { toast('请先打开或导入一个拓扑作为对比基准'); return; }
  const inp = document.createElement('input');
  inp.type = 'file'; inp.accept = '.nettopo,.json';
  inp.onchange = async (e) => {
    const f = e.target.files[0];
    if (!f) return;
    try {
      const { buffer } = await U.readFile(f);
      if (!assertProjectSize(f, buffer)) return; // 与「打开工程」同一上限：防同步解析冻结渲染线程
      const data = await parseProjectText(U.decodeBytes(buffer), '对比的工程已加密，请输入口令');
      if (!data) return;
      if (!data || data.app !== 'NetTopo' || !Array.isArray(data.nodes)) { toast('对比文件不是有效的 .nettopo 工程'); return; }
      const d = U.diffProjects({ nodes: state.nodes, links: state.links }, { nodes: data.nodes, links: data.links || [] });
      showProjectDiff(d, f.name, `${data.nodes.length} 设备 / ${(data.links || []).length} 链路`);
    } catch (err) { toast('对比文件解析失败：' + err.message); }
    e.target.value = '';
  };
  inp.click();
}

/* ================= 批量重命名 ================= */
function openRename() {
  const ids = new Set(renderer.selectedNodes()); // selectedNodes() 返回数组，这里转 Set 供 size/has 判断
  const nodes = ids.size ? state.nodes.filter(n => ids.has(n.id)) : state.nodes;
  if (!nodes.length) { toast('画布为空，请先添加设备'); return; }
  const root = $('#modalRoot');
  const ov = document.createElement('div');
  ov.className = 'overlay';
  ov.innerHTML = `
    <div class="modal" role="dialog" style="width:520px">
      <h3>批量重命名（${nodes.length} 台设备）</h3>
      <div class="m-sub">${ids.size ? '对选中的设备' : '对全部设备'}统一加前缀/后缀，或按序号重命名；Ctrl+Z 可撤销</div>
      <div class="m-row"><label>方式</label>
        <select id="rnMode">
          <option value="keep">保留原名 + 前缀/后缀</option>
          <option value="number">按序号重命名</option>
        </select>
      </div>
      <div class="m-row"><label>前缀</label><input id="rnPrefix" type="text" placeholder="例如 接入-"/></div>
      <div class="m-row"><label>后缀</label><input id="rnSuffix" type="text" placeholder="例如 -主"/></div>
      <div class="m-row" id="rnNumRow" style="display:none">
        <label>起始序号</label><input id="rnStart" type="number" value="1" style="width:90px"/>
        <label>位数</label><input id="rnPad" type="number" value="2" style="width:70px"/>
      </div>
      <div class="m-sub" id="rnPrev"></div>
      <div class="m-actions">
        <button type="button" class="tb" data-act="cancel">取消</button>
        <button type="button" class="tb primary" data-act="apply">应用</button>
      </div>
    </div>`;
  root.appendChild(ov);
  ov.tabIndex = -1; ov.focus();
  const close = () => ov.remove();
  const prev = () => {
    const mode = ov.querySelector('#rnMode').value;
    const p = ov.querySelector('#rnPrefix').value, s = ov.querySelector('#rnSuffix').value;
    const start = Number(ov.querySelector('#rnStart').value || 1), pad = Number(ov.querySelector('#rnPad').value || 0);
    ov.querySelector('#rnNumRow').style.display = mode === 'number' ? '' : 'none';
    const sample = [...nodes].sort((a, b) => a.name.localeCompare(b.name, 'zh')).slice(0, 4);
    const names = [];
    sample.forEach((n, i) => {
      if (mode === 'number') names.push(p + String(start + i).padStart(pad, '0') + s);
      else names.push(p + n.name + s);
    });
    ov.querySelector('#rnPrev').textContent = '示例：' + names.join('、') + (nodes.length > 4 ? ' …' : '');
  };
  ['rnMode','rnPrefix','rnSuffix','rnStart','rnPad'].forEach(id2 => ov.querySelector('#'+id2).addEventListener('input', prev));
  ov.querySelector('#rnMode').addEventListener('change', prev);
  prev();
  ov.addEventListener('pointerdown', (e) => { if (e.target === ov) close(); });
  ov.querySelector('[data-act=cancel]').onclick = close;
  ov.querySelector('[data-act=apply]').onclick = () => {
    const mode = ov.querySelector('#rnMode').value;
    const prefix = ov.querySelector('#rnPrefix').value.trim();
    const suffix = ov.querySelector('#rnSuffix').value.trim();
    const start = Number(ov.querySelector('#rnStart').value || 1);
    const pad = Number(ov.querySelector('#rnPad').value || 0);
    pushUndo();
    U.renameNodes(nodes, { mode, prefix, suffix, start, pad });
    // 名称变化 → 宽度自适应（保持中心不变；手动缩放过的节点保持用户尺寸）
    for (const n of nodes) {
      if (n.sized) continue;
      const nw = U.nodeWidthForName(n.name);
      const dw = nw - n.w;
      if (dw) { n.w = nw; n.x -= dw / 2; }
    }
    close();
    renderer.setData(state.nodes, state.links, state.texts, state.regions);
    refreshAll(); saveGraph();
    toast('已重命名 ' + nodes.length + ' 台设备');
  };
  ov.addEventListener('keydown', (e) => { if (e.key === 'Escape') { e.stopPropagation(); close(); } });
}

/* ================= 自动备份工程 ================= */
function openAutoBackup() {
  const root = $('#modalRoot');
  const ov = document.createElement('div');
  ov.className = 'overlay';
  ov.innerHTML = `
    <div class="modal" role="dialog" style="width:460px">
      <h3>自动备份工程</h3>
      <div class="m-sub">按固定间隔自动备份工程（内容有变化时才备份，避免重复）${window.topoBackup ? '，备份保存在本机备份库，可在「备份管理」中浏览/恢复' : ''}</div>
      <div class="m-row"><label style="display:flex;align-items:center;gap:6px"><input id="abOn" type="checkbox" ${state.autoBackup.on ? 'checked' : ''}/> 启用自动备份</label></div>
      <div class="m-row"><label>间隔（分钟）</label><input id="abMin" type="number" min="1" max="120" value="${state.autoBackup.minutes}" style="width:90px"/></div>
      <div class="m-row"><label>保留最近份数</label><input id="abKeep" type="number" min="1" max="200" value="${Math.min(200, Math.max(1, state.autoBackup.keep))}" style="width:90px"/></div>
      <div class="m-row" style="align-items:flex-start"><label>${window.topoBackup ? '备份目录' : ''}</label>${window.topoBackup ? `<div style="flex:1;min-width:0"><div id="abDir" title="备份文件存储位置" style="font:11.5px/1.5 Consolas,monospace;color:var(--text);background:var(--panel2);border:1px solid var(--border);border-radius:7px;padding:5px 8px;word-break:break-all;white-space:normal">读取中…</div><div class="frow-inline" style="margin-top:6px;gap:6px;display:flex"><button type="button" class="tb" data-act="chooseDir">更改目录…</button><button type="button" class="tb" data-act="resetDir" style="display:none">恢复默认</button></div></div>` : ''}</div>
      <div class="m-actions">
        <button type="button" class="tb" data-act="cancel">取消</button>
        <button type="button" class="tb primary" data-act="save">保存</button>
      </div>
    </div>`;
  root.appendChild(ov);
  ov.tabIndex = -1; ov.focus();
  const close = () => ov.remove();
  ov.addEventListener('pointerdown', (e) => { if (e.target === ov) close(); });
  ov.querySelector('[data-act=cancel]').onclick = close;

  // 备份目录：读取 / 更改 / 恢复默认
  const dirEl = ov.querySelector('#abDir');
  const resetBtn = ov.querySelector('[data-act=resetDir]');
  const renderDir = (dir, custom) => {
    if (!dirEl) return;
    dirEl.textContent = dir + (custom ? '（自定义）' : '（默认）');
    if (resetBtn) resetBtn.style.display = custom ? '' : 'none';
  };
  if (window.topoBackup && dirEl) {
    window.topoBackup.getDir().then((res) => {
      if (res && res.ok) renderDir(res.dir, res.custom);
      else if (dirEl) dirEl.textContent = '无法读取备份目录';
    }).catch(() => { if (dirEl) dirEl.textContent = '无法读取备份目录'; });
    const cBtn = ov.querySelector('[data-act=chooseDir]');
    if (cBtn) cBtn.onclick = async () => {
      try {
        const res = await window.topoBackup.chooseDir();
        if (res && res.ok) { renderDir(res.dir, true); toast('已更改备份目录'); }
        else if (!res || !res.canceled) toast((res && res.error) || '未能更改备份目录');
      } catch (e) { toast('更改备份目录失败'); }
    };
    if (resetBtn) resetBtn.onclick = async () => {
      try {
        const res = await window.topoBackup.resetDir();
        if (res && res.ok) { renderDir(res.dir, false); toast('已恢复默认备份目录'); }
        else toast((res && res.error) || '恢复默认失败');
      } catch (e) { toast('恢复默认失败'); }
    };
  }

  ov.querySelector('[data-act=save]').onclick = () => {
    state.autoBackup.on = ov.querySelector('#abOn').checked;
    state.autoBackup.minutes = Math.min(120, Math.max(1, Number(ov.querySelector('#abMin').value || 10)));
    state.autoBackup.keep = Math.min(200, Math.max(1, Number(ov.querySelector('#abKeep').value || 30) || 30));
    lsSet('nettopo.autoBackup', state.autoBackup.on ? '1' : '0');
    lsSet('nettopo.autoBackupMin', String(state.autoBackup.minutes));
    lsSet('nettopo.autoBackupKeep', String(state.autoBackup.keep));
    close();
    setupAutoBackup();
    toast(state.autoBackup.on ? '已启用自动备份（每 ' + state.autoBackup.minutes + ' 分钟，保留最近 ' + state.autoBackup.keep + ' 份）' : '已关闭自动备份');
  };
  ov.addEventListener('keydown', (e) => { if (e.key === 'Escape') { e.stopPropagation(); close(); } });
}
function setupAutoBackup() {
  if (setupAutoBackup._timer) { clearInterval(setupAutoBackup._timer); setupAutoBackup._timer = null; }
  if (!state.autoBackup.on) return;
  setupAutoBackup._last = '';
  setupAutoBackup._timer = setInterval(async () => {
    if (!state.nodes.length) return;
    // 变化检测须覆盖区域与其他图纸页：只改区域/他页内容时同样要产生自动备份。
    // 先算哈希再做工程数据：空闲 tick（工程无变化）跳过 buildProjectData 的整库克隆+序列化
    const hash = JSON.stringify([state.nodes, state.links, state.texts, state.regions || [], state.downLinks ? [...state.downLinks] : [], U.clone(state.sheets)]);
    if (hash === setupAutoBackup._last) return;
    const data = await buildProjectData();
    // 建数据过程会把当前页 stash 进 sheets：基线对齐到 stash 后的状态，避免下一 tick 误判再备一份
    setupAutoBackup._last = JSON.stringify([state.nodes, state.links, state.texts, state.regions || [], state.downLinks ? [...state.downLinks] : [], U.clone(state.sheets)]);
    if (window.topoBackup) {
      // 桌面版：写入本机备份库（备份管理可浏览/恢复）
      window.topoBackup.save({ content: JSON.stringify(data, null, 2), label: 'auto', keep: state.autoBackup.keep }).then((res) => {
        if (res && res.ok) toast('已自动备份工程（' + res.name + '，共 ' + res.count + ' 份）');
        else toast('自动备份失败：' + ((res && res.error) || '未知错误'));
      }).catch((e) => { toast('自动备份失败：' + String((e && e.message) || e), 'error'); }); // 桥断/主进程异常不再静默停摆
    } else {
      // 浏览器版：无本地文件能力，回退为下载
      U.download(`自动备份_${U.fmtDate()}.nettopo`, new Blob([JSON.stringify(data, null, 2)], { type: 'application/json;charset=utf-8' }));
      toast('已自动备份工程（' + U.fmtDate() + '）');
    }
  }, state.autoBackup.minutes * 60000);
}

/* ================= 多图纸（多页拓扑） ================= */
/** 当前页数据写回 sheets（nodes/links/texts 为活动数据本体，直接引用；视图随存） */
/* 按图纸分撤销栈：切页不再清空编辑历史（误点页签不丢 Ctrl+Z）。
 * 存独立 Map 而非挂在页对象上——saveGraph 会整体序列化 state.sheets，挂页上会把
 * 60 步全量快照写进工程文件；Map 不在序列化白名单里。 */
const sheetUndoStore = new Map(); // sheetIdx -> {undo:[], redo:[]}
function sheetStash() {
  const s = state.sheets[state.sheetIdx];
  if (!s) return;
  s.nodes = state.nodes; s.links = state.links; s.texts = state.texts;
  s.regions = state.regions || [];
  s.underlay = state.underlay || null;   // 底图同样写回：sheets 是每页数据的唯一权威副本
  s.pan = renderer.pan; s.zoom = renderer.zoom;
  sheetUndoStore.set(state.sheetIdx, { undo: state.undoStack, redo: state.redoStack });
}
/** 全部页的节点合集（监控 reconcile 覆盖所有页，切页不打断后台任务） */
function allSheetNodes() {
  const arr = [...state.nodes];
  for (let i = 0; i < state.sheets.length; i++) {
    if (i === state.sheetIdx) continue;
    for (const n of (state.sheets[i].nodes || [])) arr.push(n);
  }
  return arr;
}
function refreshSheets() {
  const bar = $('#sheetBar'), tabs = $('#sheetTabs');
  if (!bar || !tabs) return;
  bar.classList.toggle('hidden', !state.sheets.length);
  tabs.innerHTML = state.sheets.map((s, i) => `
    <span class="sheet-tab${i === state.sheetIdx ? ' active' : ''}" data-idx="${i}" title="双击重命名 · 右键删除">${U.escHtml(s.name || ('页面 ' + (i + 1)))}</span>`).join('');
}
function switchSheet(idx) {
  if (idx === state.sheetIdx || !state.sheets[idx]) return;
  abortNudgeMerge(); // 微调合并定时器不能跨页存活：先在本页结算（入栈）再切页
  sheetStash();
  const s = state.sheets[idx];
  state.sheetIdx = idx;
  state.nodes = s.nodes || []; state.links = s.links || []; state.texts = s.texts || [];
  state.regions = s.regions || [];
  state.underlay = U.sanitizeUnderlay(s.underlay);
  state.sel = { kind: null, id: null };
  // 载入目标页自己的撤销/重做栈：各页编辑历史互不干扰（快照里的 sheetIdx 与本页一致，
  // restore 的跨页分支不会误跳）；未编辑过的新页从空栈开始
  const saved = sheetUndoStore.get(idx) || { undo: [], redo: [] };
  state.undoStack = saved.undo; state.redoStack = saved.redo;
  renderer.orthoLinks = state.orthoLinks;
  renderer.showLabels = state.showLabels; renderer.showSubnets = state.showSubnets; renderer.subnetNames = state.subnetNames;
  renderer.setDownLinks(state.downLinks);
  Layout.separateOverlaps(state.nodes); // 页数据有节点重叠时推开（正常页为 no-op）
  renderer.setData(state.nodes, state.links, state.texts, state.regions);
  const vws = normView(s.pan, s.zoom);
  if (vws) renderer.setView(vws.pan, vws.zoom); else renderer.fit();
  applyUnderlay();   // 每张图纸一张底图：切页必须重绘，否则画布留着上一页的底图
  updateUndoBtns();
  refreshSheets();
  refreshAll();
  renderSelCard();
  saveGraph();
  reconcileMonitors();
}
function addSheet() {
  if (!state.sheets.length) {
    // 第一次加页：当前拓扑成为第 1 页（underlay 一并带过去——否则「先导底图再加页」时第 1 页的底图丢了）
    state.sheets.push({ id: 'p' + (++state.sheetSeq), name: '页面 1', nodes: state.nodes, links: state.links, texts: state.texts, regions: state.regions || [], underlay: state.underlay, pan: renderer.pan, zoom: renderer.zoom });
    state.sheetIdx = 0;
  } else {
    sheetStash();
  }
  state.sheets.push({ id: 'p' + (++state.sheetSeq), name: '页面 ' + (state.sheets.length + 1), nodes: [], links: [], underlay: null, texts: [], regions: [], pan: null, zoom: null });
  switchSheet(state.sheets.length - 1);
  toast('已新建图纸页（' + (state.sheets.length) + ' 页）');
}
function renameSheet(idx) {
  const s = state.sheets[idx];
  if (!s) return;
  openModal({
    title: '重命名图纸页',
    sub: '为该图纸页设置名称（如：核心机房 / 分支机构）。',
    fields: [{ name: 'name', label: '页面名称', value: s.name || '', ph: '例如：核心机房' }],
    submit: '保存',
    onSubmit: (v) => {
      const name = String(v.name || '').trim();
      if (name) s.name = name.slice(0, 64);
      refreshSheets();
      saveGraph();
    }
  });
}
async function removeSheet(idx) {
  if (state.sheets.length <= 1) { toast('至少保留一个图纸页'); return; }
  const s = state.sheets[idx];
  if (!s) return;
  const cnt = (s.nodes || []).length;
  if (!(await confirmBox(`删除图纸页「${s.name || '页面 ' + (idx + 1)}」（${cnt} 台设备）？其监控配置将一并停止并删除，此操作不可撤销。`))) return;
  // 停止并清理该页节点的监控配置与状态
  for (const n of (s.nodes || [])) {
    stopMonitorForNode(n.id);
    delete state.monitorCfg[n.id];
  }
  saveMonitorCfg().catch(() => {});
  abortNudgeMerge(); // 微调合并定时器不能跨删页存活（索引位移已让按页分栈作废）
  state.sheets.splice(idx, 1);
  sheetUndoStore.clear(); // 页索引位移会让按页分栈错位：全部作废（与旧口径清全局栈一致保守）
  if (state.sheetIdx > idx) {
    state.sheetIdx--;
    // 前面的页被删后索引左移：撤销栈里旧快照的 sheetIdx 已指向别的页，跨页撤销会跳错页
    // 并覆盖他页数据（restore 的跨页分支），与删除当前页同口径清空撤销栈
    state.undoStack = []; state.redoStack = [];
  } else if (state.sheetIdx === idx) {
    state.sheetIdx = Math.min(state.sheetIdx, state.sheets.length - 1);
    const t = state.sheets[state.sheetIdx];
    state.nodes = t.nodes || []; state.links = t.links || []; state.texts = t.texts || [];
    state.regions = t.regions || []; // 漏切会让已删页的区域框串到新页并被 saveGraph 持久化
    state.underlay = U.sanitizeUnderlay(t.underlay); // 底图同口径：漏切会让已删页底图写进替代页并覆盖其原底图
    state.sel = { kind: null, id: null };
    state.undoStack = []; state.redoStack = [];
    renderer.setData(state.nodes, state.links, state.texts, state.regions);
    applyUnderlay(); // 重绘替代页底图（与 switchSheet 同口径）
    renderer.fit();
    refreshAll();
    reconcileMonitors();
  }
  refreshSheets();
  updateUndoBtns(); // 清空撤销栈后同步按钮可用态
  saveGraph();
  toast('已删除图纸页');
}

/* ================= 导出 ================= */
function exportCSV() {
  const rows = M.graphToTableRows(state.nodes, state.links);
  U.download(`网络拓扑表_${U.fmtDate()}.csv`,
    new Blob([U.buildCSV(rows)], { type: 'text/csv;charset=utf-8' }));
  toast('已导出 CSV 连线表');
}

function exportXlsx() {
  if (!window.XLSX) { toast('未加载 Excel 解析库（需联网），请改用 CSV 导出'); return; }
  const rows = M.graphToTableRows(state.nodes, state.links).map(r => r.map(U.sanitizeCell));
  const ws = window.XLSX.utils.aoa_to_sheet(rows);
  const wb = window.XLSX.utils.book_new();
  window.XLSX.utils.book_append_sheet(wb, ws, '连线关系');
  const buf = window.XLSX.write(wb, { type: 'array', bookType: 'xlsx' });
  U.download(`网络拓扑表_${U.fmtDate()}.xlsx`,
    new Blob([buf], { type: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet' }));
  toast('已导出 Excel 连线表');
}

/** 设备资产清单：拓扑设备 + 管理地址 + 监控状态 + 配置备份概况，汇总导出 Excel（无 XLSX 库时回退 CSV） */
async function exportInventory() {
  if (!state.nodes.length) { toast('画布为空，请先添加设备'); return; }
  const backupInfo = {};
  if (window.topoConfigBackup && window.topoConfigBackup.hosts) {
    try {
      const r = await window.topoConfigBackup.hosts();
      for (const it of ((r && r.items) || [])) backupInfo[it.device] = { lastAt: it.lastAt, count: it.count };
    } catch (e) { /* 备份信息缺失不影响清单 */ }
  }
  const rows = U.buildInventoryRows(state.nodes, state.monitorStatus, backupInfo);
  if (window.XLSX) {
    const ws = window.XLSX.utils.aoa_to_sheet(rows.map(r => r.map(U.sanitizeCell)));
    const wb = window.XLSX.utils.book_new();
    window.XLSX.utils.book_append_sheet(wb, ws, '资产清单');
    const buf = window.XLSX.write(wb, { type: 'array', bookType: 'xlsx' });
    U.download(`设备资产清单_${U.fmtDate()}.xlsx`,
      new Blob([buf], { type: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet' }));
    toast('已导出资产清单（Excel，' + (rows.length - 1) + ' 台设备）');
  } else {
    U.download(`设备资产清单_${U.fmtDate()}.csv`, new Blob([U.buildCSV(rows)], { type: 'text/csv;charset=utf-8' }));
    toast('已导出资产清单（CSV）');
  }
}

/** 交互式拓扑 HTML：自包含单文件（内嵌 SVG + 点击看详情 + 监控状态点），发给同事离线可看 */
function exportInteractiveHtml() {
  if (!state.nodes.length) { toast('画布为空，请先添加设备'); return; }
  const html = U.buildInteractiveHtml({
    nodes: state.nodes, links: state.links, regions: state.regions,
    monitorStatus: state.monitorStatus || {},
    title: (state.projectName ? state.projectName + ' · ' : '') + '网络拓扑图',
    appVersion: U.APP_VERSION
  });
  U.download('网络拓扑图_' + U.fmtDate() + '.html', new Blob([html], { type: 'text/html;charset=utf-8' }));
  toast('已导出交互式拓扑 HTML（' + state.nodes.length + ' 台设备、' + state.links.length + ' 条链路；浏览器打开即可点击查看详情，无需安装软件）');
}
async function exportVisio() {
  if (!state.nodes.length) { toast('画布为空，请先导入或添加设备'); return; }
  // 图标光栅化：VSDX 的 Foreign 图片形状仅接受位图
  //  - 上传的 SVG dataURL：直接光栅化
  //  - 内置图标 key（router/switch…）：U.ICONS[key] 是 24×24 的 currentColor 描边 SVG，
  //    buildVSDX 是纯同步函数没有 canvas，无法自行光栅化——必须在这里包成带尺寸与颜色的
  //    SVG dataURL 再转 PNG（否则内置图标在 Visio 导出中恒丢失：画布优先级是 n.icon > 类型图）
  const iconSvgUrl = (key) => {
    // 限自有属性：继承键（toString 等）truthy 但不是 SVG，会拼出损坏的 dataURL
    const raw = (U.ICONS && Object.prototype.hasOwnProperty.call(U.ICONS, key)) ? U.ICONS[key] : '';
    if (!raw) return '';
    // currentColor 在独立 SVG 文档里没有继承源，必须显式给色，否则描边透明（导出空白图标）
    const colored = raw.replace(/currentColor/g, '#1e293b');
    return 'data:image/svg+xml;charset=utf-8,' + encodeURIComponent(colored.replace('<svg ', '<svg width="48" height="48" '));
  };
  const nodes = await Promise.all(state.nodes.map(async (n) => {
    if (!n.icon) return n;
    if (/^data:image\/svg/i.test(n.icon)) {
      const png = await U.svgDataUrlToPng(n.icon);
      return png ? Object.assign({}, n, { icon: png }) : Object.assign({}, n, { icon: '' });
    }
    if (U.NODE_ICON_KEYS && U.NODE_ICON_KEYS.includes(n.icon)) {
      const png = await U.svgDataUrlToPng(iconSvgUrl(n.icon));
      // 光栅化失败时清空而不是把 key 原样传下去：buildVSDX 对非 dataURL 的 icon 会回退类型图，
      // 但显式清空更不容易在后续改动中把 key 当成图片源
      return png ? Object.assign({}, n, { icon: png }) : Object.assign({}, n, { icon: '' });
    }
    return n;
  }));
  // ortho 透传：直角连线模式下导出与画布/PDF/SVG 显示一致（否则画布直角、Visio 里变斜线）
  const buf = TopoVsdx.buildVSDX({ nodes, links: state.links, texts: state.texts, regions: state.regions }, { showLabels: state.showLabels, ortho: state.orthoLinks });
  U.download(`网络拓扑图_${U.fmtDate()}.vsdx`,
    new Blob([buf], { type: 'application/vnd.ms-visio' }));
  // 如实告知：VSDX 不携带机房平面图底图（vsdx.js 取景只含 regions/nodes/texts，与 PDF 口径不同）
  toast('已导出 Visio 文件（.vsdx，Visio 2013+ 可直接打开编辑' + (state.underlay ? '；底图未包含' : '') + '）');
}

/* 导出 canvas 安全缩放：目标 2 倍像素，但总尺寸/单边受浏览器 canvas 上限（Blink 单边 16384）
 * 与 Acrobat 页面上限（14400 单位，1px=1pt）约束——超限时自动降 scale，超限导出会得到
 * 空白 canvas（toDataURL 返回 "data:,"）并生成 0 字节图片流的“成功”PDF */
function exportCanvasScale(img, wantScale) {
  const MAX_SIDE = 12000;
  const maxDim = Math.max(1, img.width, img.height);
  const s = Math.min(wantScale, MAX_SIDE / maxDim);
  // 下限必须有，但**不能高到顶掉上限**：旧实现 max(0.1, …) 在 maxDim > 120000px 时会把
  // s 顶回 0.1，画布尺寸远超浏览器单边上限 → toDataURL 返回 "data:," → 导出直接失败
  // （注释声称的「超限自动降 scale」实际失效）。这里用极小下限保证数值有效，超限由调用方如实报错。
  return Math.max(1e-6, Math.min(s, 4));
}
/** 导出画布尺寸是否超出浏览器 canvas 上限（单边 16384，留余量到 12000）：超限时调用方须如实提示，
 *  否则拿到 "data:," 会静默产出 0 字节图片流的「成功」文件 */
function exportCanvasTooLarge(img, scale) {
  const w = Math.round(img.width * scale), h = Math.round(img.height * scale);
  return !(w > 0 && h > 0) || w > 12000 || h > 12000;
}

function exportPdf() {
  if (!state.nodes.length) { toast('画布为空，请先导入或添加设备'); return; }
  const svg = TopoPdf.buildSvgImage({ nodes: state.nodes, links: state.links, texts: state.texts, regions: state.regions, underlay: state.underlay }, { showLabels: state.showLabels, ortho: state.orthoLinks });
  const blob = new Blob([svg], { type: 'image/svg+xml;charset=utf-8' });
  const url = URL.createObjectURL(blob);
  const img = new Image();
  img.onload = () => {
    const scale = exportCanvasScale(img, 2);
    if (exportCanvasTooLarge(img, scale)) {
      // 超出单 canvas 上限不再直接失败：PDF 走网格分页（矢量源按区域重采样，每页独立画布），
      // 页数有上限兜底；PNG 仍受 canvas 硬限制无法分页
      exportPdfTiled(img, scale, () => URL.revokeObjectURL(url));
      return;
    }
    const canvas = document.createElement('canvas');
    canvas.width = Math.round(img.width * scale);
    canvas.height = Math.round(img.height * scale);
    const ctx = canvas.getContext('2d');
    ctx.fillStyle = '#ffffff';
    ctx.fillRect(0, 0, canvas.width, canvas.height);
    ctx.drawImage(img, 0, 0, canvas.width, canvas.height);
    const jpeg = canvas.toDataURL('image/jpeg', 0.92);
    // 空白 canvas（超限被浏览器拒绝）时 toDataURL 返回 "data:,"——如实报错，不产 0 字节图片的坏 PDF
    const b64 = jpeg.split(',')[1];
    if (!b64 || !b64.length) { URL.revokeObjectURL(url); toast('PDF 渲染失败：图像尺寸超出浏览器上限'); return; }
    const bin = atob(b64);
    const bytes = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
    const pdf = TopoPdf.buildImagePDF(bytes, canvas.width, canvas.height, {});
    U.download(`网络拓扑图_${U.fmtDate()}.pdf`,
      new Blob([pdf], { type: 'application/pdf' }));
    URL.revokeObjectURL(url);
    toast('已导出 PDF 文件');
  };
  img.onerror = () => { URL.revokeObjectURL(url); toast('PDF 渲染失败'); };
  img.src = url;
}

/* ================= 导出图片（PNG / SVG / 剪贴板） ================= */
/** 超大画布的 PDF 分页导出：单页 canvas 有浏览器上限（12000 留余量），把大图切成 ≤TILE 的
 *  网格逐页渲染（SVG 矢量源按源区域重采样到各页画布，清晰度不降），页数封顶兜底。 */
function exportPdfTiled(img, scale, revoke) {
  const TILE = 11000, MAX_PAGES = 36;
  const W = Math.round(img.width * scale), H = Math.round(img.height * scale);
  const cols = Math.ceil(W / TILE), rows = Math.ceil(H / TILE);
  if (cols * rows > MAX_PAGES) {
    revoke();
    toast('PDF 导出失败：画布尺寸 ' + W + '×' + H + ' 需分 ' + (cols * rows) + ' 页（超过 ' + MAX_PAGES + ' 页上限），请缩小画布或减少设备后重试');
    return;
  }
  const pages = [];
  for (let r = 0; r < rows; r++) {
    for (let c = 0; c < cols; c++) {
      const pw = Math.min(TILE, W - c * TILE), ph = Math.min(TILE, H - r * TILE);
      const cv = document.createElement('canvas');
      cv.width = pw; cv.height = ph;
      const cx = cv.getContext('2d');
      cx.fillStyle = '#ffffff';
      cx.fillRect(0, 0, pw, ph);
      cx.drawImage(img, c * TILE / scale, r * TILE / scale, pw / scale, ph / scale, 0, 0, pw, ph);
      const b64 = cv.toDataURL('image/jpeg', 0.92).split(',')[1];
      if (!b64 || !b64.length) { revoke(); toast('PDF 渲染失败：图像尺寸超出浏览器上限'); return; }
      const bin = atob(b64);
      const bytes = new Uint8Array(bin.length);
      for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
      pages.push({ jpegBytes: bytes, widthPx: pw, heightPx: ph });
    }
  }
  const pdf = TopoPdf.buildMultiPagePDF(pages);
  U.download(`网络拓扑图_${U.fmtDate()}.pdf`, new Blob([pdf], { type: 'application/pdf' }));
  revoke();
  toast('已导出 PDF（超大画布自动分 ' + pages.length + ' 页）');
}

function renderTopologyPng(cb) {
  const svg = TopoPdf.buildSvgImage({ nodes: state.nodes, links: state.links, texts: state.texts, regions: state.regions, underlay: state.underlay }, { showLabels: state.showLabels, ortho: state.orthoLinks });
  const blob = new Blob([svg], { type: 'image/svg+xml;charset=utf-8' });
  const url = URL.createObjectURL(blob);
  const img = new Image();
  img.onload = () => {
    const scale = exportCanvasScale(img, 2);
    if (exportCanvasTooLarge(img, scale)) { URL.revokeObjectURL(url); toast('PNG 导出失败：画布尺寸 ' + img.width + '×' + img.height + ' 超出浏览器上限，请缩小画布或减少设备后重试'); cb(null); return; }
    const canvas = document.createElement('canvas');
    canvas.width = Math.round(img.width * scale);
    canvas.height = Math.round(img.height * scale);
    const ctx = canvas.getContext('2d');
    ctx.fillStyle = '#ffffff';
    ctx.fillRect(0, 0, canvas.width, canvas.height);
    ctx.drawImage(img, 0, 0, canvas.width, canvas.height);
    URL.revokeObjectURL(url);
    canvas.toBlob(cb, 'image/png');
  };
  img.onerror = () => { URL.revokeObjectURL(url); cb(null); };
  img.src = url;
}

function exportImage(kind) {
  if (!state.nodes.length) { toast('画布为空，请先导入或添加设备'); return; }
  if (kind === 'svg') {
    const svg = TopoPdf.buildSvgImage({ nodes: state.nodes, links: state.links, texts: state.texts, regions: state.regions, underlay: state.underlay }, { showLabels: state.showLabels, ortho: state.orthoLinks });
    U.download(`网络拓扑图_${U.fmtDate()}.svg`, new Blob([svg], { type: 'image/svg+xml;charset=utf-8' }));
    toast('已导出 SVG 矢量图');
    return;
  }
  renderTopologyPng((b) => {
    if (!b) { toast('PNG 导出失败'); return; }
    U.download(`网络拓扑图_${U.fmtDate()}.png`, b);
    toast('已导出 PNG 高清图片（2 倍像素）');
  });
}

function copyImageToClipboard() {
  if (!state.nodes.length) { toast('画布为空，请先导入或添加设备'); return; }
  if (!navigator.clipboard || !window.ClipboardItem || !navigator.clipboard.write) {
    toast('当前环境不支持剪贴板图片，请用「导出图片」');
    return;
  }
  renderTopologyPng((blob) => {
    if (!blob) { toast('生成图片失败'); return; }
    navigator.clipboard.write([new ClipboardItem({ 'image/png': blob })])
      .then(() => toast('已复制拓扑图片到剪贴板，可直接粘贴'))
      .catch(() => toast('复制失败：浏览器未授予剪贴板权限，请用「导出图片」'));
  });
}

function openImageExport() {
  const root = $('#modalRoot');
  const ov = document.createElement('div');
  ov.className = 'overlay';
  ov.innerHTML = `
    <div class="modal" role="dialog" style="width:420px">
      <h3>导出图片</h3>
      <div class="m-sub">图例、设备样式与画布一致；PNG 为 2 倍像素高清图，SVG 可无限缩放</div>
      <div class="img-export-actions">
        <button type="button" class="tb big" data-act="png"><i class="ic" data-ic="image"></i><span>PNG 高清图片</span></button>
        <button type="button" class="tb big" data-act="svg"><i class="ic" data-ic="image"></i><span>SVG 矢量图</span></button>
      </div>
      <div class="m-actions"><button type="button" class="tb" data-act="cancel">取消</button></div>
    </div>`;
  root.appendChild(ov);
  ov.tabIndex = -1; ov.focus();
  const close = () => ov.remove();
  ov.addEventListener('pointerdown', (e) => { if (e.target === ov) close(); });
  ov.querySelector('[data-act=cancel]').addEventListener('click', close);
  ov.querySelector('[data-act=png]').addEventListener('click', () => { close(); exportImage('png'); });
  ov.querySelector('[data-act=svg]').addEventListener('click', () => { close(); exportImage('svg'); });
  ov.addEventListener('keydown', (e) => { if (e.key === 'Escape') { e.stopPropagation(); close(); } });
}

/* ================= 工程文件（.nettopo 保存/打开） ================= */
/** 监控配置加密快照（密码/私钥等机密经 safeStorage 加密后随工程/备份文件落盘；明文永不进文件） */
async function monitorCfgSnapshot() {
  const cfg = JSON.parse(JSON.stringify(state.monitorCfg || {})); // 深拷贝：不改写内存明文
  const sec = secureBridge();
  for (const k of Object.keys(cfg)) {
    const hosts = (cfg[k] && Array.isArray(cfg[k].hosts)) ? cfg[k].hosts : [];
    for (const h of hosts) {
      if (!h || typeof h !== 'object') continue;
      await transformHostSecrets(h, (v) => (v && String(v).indexOf(SECRET_PREFIX) === 0) ? v : encryptSecretValue(sec, v)); // 已是密文（防御）原样保留
    }
  }
  return cfg;
}

/** 工程/备份恢复监控配置：结构清洗（复用 normalizeMonitorHosts）、密码仅接受密文/空，
 *  解密回内存后持久化（DPAPI 密文本机可解；跨机器/密钥变更时密码留空需重新输入） */
/** 恢复自不可信工程文件的数值钳制：非有限数回落默认，并夹到边界内（与主进程 _validate 口径一致） */
function restoreNum(v, def, lo, hi) {
  const n = Number(v);
  return Number.isFinite(n) && n >= lo && n <= hi ? n : def;
}

async function restoreMonitorCfgFromProject(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return;
  const cleaned = {};
  // 键黑名单对齐 util 的 cleanCfgTemplates：__proto__ 能过「普通字符串」检查但会命中原型 setter
  const DANGEROUS_KEYS = new Set(['__proto__', 'constructor', 'prototype']);
  for (const [k, v] of Object.entries(raw)) {
    if (typeof k !== 'string' || !k.trim() || k.length > 64 || DANGEROUS_KEYS.has(k)) continue;
    if (!v || typeof v !== 'object' || Array.isArray(v)) continue;
    const hosts = (normalizeMonitorHosts(v) || []).map(h => {
      const clean = Object.assign({}, h);
      // 工程文件只接受密文/空：明文机密一律丢弃（与密码同语义）；跳板字段白名单重建。
      // community 例外：旧版工程以明文携带，保留原样（下次保存统一加密），不静默丢数据
      for (const f of MON_SECRET_STRICT_DROP) {
        clean[f] = (typeof clean[f] === 'string' && (clean[f] === '' || clean[f].indexOf(SECRET_PREFIX) === 0)) ? clean[f] : '';
      }
      if (typeof clean.community === 'string') clean.community = clean.community.slice(0, 128); else clean.community = '';
      if (clean.jump && typeof clean.jump === 'object' && String(clean.jump.host || '').trim()) {
        clean.jump = {
          host: String(clean.jump.host).trim().slice(0, 256),
          port: clean.jump.port != null ? String(clean.jump.port) : '',
          username: String(clean.jump.username || '').trim().slice(0, 128),
          password: (typeof clean.jump.password === 'string' && (clean.jump.password === '' || clean.jump.password.indexOf(SECRET_PREFIX) === 0)) ? clean.jump.password : ''
        };
      } else clean.jump = null;
      return clean;
    });
    cleaned[k] = {
      hosts,
      intervalSec: restoreNum(v.intervalSec, 300, 1, 86400),
      cmdDelayMs: restoreNum(v.cmdDelayMs, 1000, 0, 60000),
      enabled: !!v.enabled
    };
  }
  state.monitorCfg = cleaned;
  const sec = secureBridge();
  let recovered = false;
  for (const k of Object.keys(cleaned)) {
    for (const h of cleaned[k].hosts) {
      for (const f of MON_SECRET_FIELDS) {
        if (h[f] && h[f].indexOf(SECRET_PREFIX) === 0) {
          const cipher = h[f];
          h[f] = '';
          if (sec) {
            try {
              const r = await sec.decryptSecret(cipher.slice(SECRET_PREFIX.length));
              if (r && r.ok) { h[f] = r.text; recovered = true; }
            } catch (e) { /* 跨机/密钥变更：机密留空 */ }
          }
        }
      }
      const jp = (h.jump && typeof h.jump === 'object') ? h.jump : null;
      if (jp && jp.password && jp.password.indexOf(SECRET_PREFIX) === 0) {
        const cipher2 = jp.password;
        jp.password = '';
        if (sec) {
          try {
            const r2 = await sec.decryptSecret(cipher2.slice(SECRET_PREFIX.length));
            if (r2 && r2.ok) { jp.password = r2.text; recovered = true; }
          } catch (e) { /* 跨机/密钥变更：机密留空 */ }
        }
      }
    }
  }
  await saveMonitorCfg(); // 持久化（明文重新加密后写 localStorage）
  if (Object.keys(cleaned).length) toast(recovered ? '已恢复监控配置（密码本机解密；跨机器工程密码需重新输入）' : '已恢复监控配置（账号/命令/告警等；密码需重新输入）');
}

/** 当前合规规则快照（剥掉编译后的 re，主进程自行编译） */
function currentComplianceRules() {
  const rules = U.complianceRules || U.loadComplianceRules();
  return rules.map(r => ({ id: r.id, name: r.name, pattern: r.pattern, negate: r.negate, enabled: r.enabled }));
}

/** 构建工程数据对象（保存工程 / 自动备份 / 立即备份共用） */
async function buildProjectData() {
  sheetStash(); // sheets 内保持最新
  return {
    app: 'NetTopo',
    version: 3,
    savedAt: new Date().toISOString(),
    nodes: state.nodes,
    links: state.links,
    texts: state.texts,
    regions: state.regions,
    underlay: state.underlay ? Object.assign({}, state.underlay, { adjust: false }) : null,
    pan: renderer.pan,
    zoom: renderer.zoom,
    sheets: U.clone(state.sheets),
    sheetIdx: state.sheetIdx,
    orthoLinks: !!state.orthoLinks,
    customTypes: U.customTypes,
    typeOverrides: U.typeOverrides,
    showLabels: state.showLabels,
    hideTerminals: !!state.hideTerminals,
    showSubnets: state.showSubnets,
    subnetNames: state.subnetNames,
    downLinks: [...state.downLinks],
    monitorCfg: await monitorCfgSnapshot(),  // 监控配置（密码 safeStorage 密文）
    cfgTemplates: U.customCfgTemplates || {} // 自定义配置模板（纯文本，无敏感数据）
  };
}

async function saveProject() {
  const root = $('#modalRoot');
  const ov = document.createElement('div');
  ov.className = 'overlay';
  ov.innerHTML = `
    <div class="modal" role="dialog" style="width:460px">
      <h3>保存工程文件</h3>
      <div class="m-sub">可选设置口令加密（PBKDF2 + AES-GCM）：含监控配置的工程外发/交付时防止泄密。口令遗失无法恢复，请妥善保管。</div>
      <div class="frow"><label>加密口令（留空则不加密）</label><input id="projPass" type="password" autocomplete="new-password"/></div>
      <div class="m-actions">
        <button type="button" class="tb" data-act="cancel">取消</button>
        <button type="button" class="tb primary" data-act="save">保存</button>
      </div>
    </div>`;
  root.appendChild(ov);
  ov.tabIndex = -1; ov.focus();
  const close = () => ov.remove();
  ov.addEventListener('pointerdown', (e) => { if (e.target === ov) close(); });
  ov.addEventListener('keydown', (e) => { if (e.key === 'Escape') { e.stopPropagation(); close(); } });
  ov.querySelector('[data-act=cancel]').onclick = close;
  const doSave = async () => {
    const pass = ov.querySelector('#projPass').value;
    close();
    const data = await buildProjectData();
    let text = JSON.stringify(data, null, 2);
    if (pass) {
      if (!U.isProjectCryptoAvailable()) { toast('当前环境不支持加密（缺少 WebCrypto）'); return; }
      try { text = await U.encryptProjectText(text, pass); }
      catch (err) { toast('加密失败：' + (err && err.message || err)); return; }
    }
    U.download(`网络拓扑工程_${U.fmtDate()}.nettopo`,
      new Blob([text], { type: 'application/json;charset=utf-8' }));
    toast(pass ? '已保存加密工程文件（AES-GCM，含监控配置与配置模板）' : '已保存工程文件（.nettopo，含位置、自定义类型、监控配置与配置模板）');
  };
  ov.querySelector('[data-act=save]').onclick = doSave;
  ov.querySelector('#projPass').addEventListener('keydown', (e) => { if (e.key === 'Enter') { e.preventDefault(); doSave(); } });
  setTimeout(() => { if (document.body.contains(ov)) ov.querySelector('#projPass').focus(); }, 250);
}

/** 口令输入弹窗：返回输入值（取消返回 null）——打开/对比加密工程共用 */
function askProjectPassword(title) {
  return new Promise((resolve) => {
    const root = $('#modalRoot');
    const ov = document.createElement('div');
    ov.className = 'overlay';
    ov.innerHTML = `
      <div class="modal" role="dialog" style="width:420px">
        <h3>${U.escHtml(title || '输入口令')}</h3>
        <div class="frow"><label>口令</label><input id="askPass" type="password" autocomplete="off"/></div>
        <div class="m-actions">
          <button type="button" class="tb" data-act="cancel">取消</button>
          <button type="button" class="tb primary" data-act="ok">确定</button>
        </div>
      </div>`;
    root.appendChild(ov);
    ov.tabIndex = -1; ov.focus();
    const done = (v) => { ov.remove(); resolve(v); };
    ov.querySelector('[data-act=cancel]').onclick = () => done(null);
    ov.querySelector('[data-act=ok]').onclick = () => done(ov.querySelector('#askPass').value);
    ov.addEventListener('keydown', (e) => {
      if (e.key === 'Escape') { e.stopPropagation(); done(null); }
      if (e.key === 'Enter') { e.preventDefault(); done(ov.querySelector('#askPass').value); }
    });
    setTimeout(() => { if (document.body.contains(ov)) ov.querySelector('#askPass').focus(); }, 250);
  });
}

/** 解析工程文件文本：若是加密信封则弹口令解密；返回数据对象或 null（已 toast） */
async function parseProjectText(text, title) {
  let data = null;
  try { data = JSON.parse(text); } catch (e) { data = null; }
  if (data && data.app === 'NetTopo-Enc') {
    if (!U.isProjectCryptoAvailable()) { toast('当前环境不支持解密（缺少 WebCrypto）'); return null; }
    const pass = await askProjectPassword(title || '该工程已加密，请输入口令');
    if (pass == null) return null;
    try { data = JSON.parse(await U.decryptProjectText(text, pass)); }
    catch (err) { toast('解密失败：口令错误或文件已损坏'); return null; }
  }
  return data;
}

/** 解析并应用工程数据（打开工程 / 恢复备份共用） */
async function applyProjectData(data) {
  if (!data || data.app !== 'NetTopo' || !Array.isArray(data.nodes)) {
    toast('工程文件格式不正确'); return false;
  }
  if (Array.isArray(data.customTypes) || (data.typeOverrides && typeof data.typeOverrides === 'object')) {
    // 清洗非法颜色/图片，防止恶意工程注入 HTML/SVG
    const cleaned = U.sanitizeTypeData(data.typeOverrides, data.customTypes);
    if (Array.isArray(data.customTypes)) { U.customTypes = cleaned.customTypes; U.saveCustomTypes(); }
    if (data.typeOverrides && typeof data.typeOverrides === 'object') { U.typeOverrides = cleaned.overrides; U.saveTypeOverrides(); }
  }
  const cleaned = U.sanitizeGraph(data.nodes, data.links, data.texts);
  state.nodes = cleaned.nodes;
  state.links = cleaned.links;
  state.texts = cleaned.texts;
  state.regions = U.sanitizeRegions(data.regions);
  state.underlay = U.sanitizeUnderlay(data.underlay);
  state.sel = { kind: null, id: null };
  state.undoStack = [];
  state.redoStack = [];
  if (typeof data.showLabels === 'boolean') state.showLabels = data.showLabels;
  if (typeof data.showSubnets === 'boolean') state.showSubnets = data.showSubnets;
  if (typeof data.orthoLinks === 'boolean') { state.orthoLinks = data.orthoLinks; try { localStorage.setItem('nettopo.orthoLinks', state.orthoLinks ? '1' : '0'); } catch (e) { /* ignore */ } }
  if (typeof data.hideTerminals === 'boolean') { state.hideTerminals = data.hideTerminals; try { localStorage.setItem('nettopo.hideTerminals', state.hideTerminals ? '1' : '0'); } catch (e) { /* ignore */ } }
  renderer.orthoLinks = state.orthoLinks;
  if (data.subnetNames && typeof data.subnetNames === 'object') state.subnetNames = U.sanitizeSubnetNames(data.subnetNames);
  state.downLinks = new Set(Array.isArray(data.downLinks) ? data.downLinks : []);
  // 多图纸（v3）：恢复全部页；各页分别 sanitize 并推进全局 id 计数器，避免跨页 id/监控配置冲突
  state.sheets = []; state.sheetIdx = 0; state.sheetSeq = 0;
  if (Array.isArray(data.sheets) && data.sheets.length) {
    data.sheets.forEach((sp, i) => {
      if (!sp || typeof sp !== 'object') return;
      const c = U.sanitizeGraph(sp.nodes, sp.links, sp.texts);
      const sheet = {
        id: (typeof sp.id === 'string' && /^[A-Za-z0-9_-]{1,32}$/.test(sp.id)) ? sp.id : ('p' + (++state.sheetSeq)),
        name: typeof sp.name === 'string' ? sp.name.trim().slice(0, 64) : ('页面 ' + (state.sheets.length + 1)),
        nodes: c.nodes, links: c.links, texts: c.texts,
        regions: U.sanitizeRegions(sp.regions),
          underlay: U.sanitizeUnderlay(sp.underlay),
        pan: (sp.pan && typeof sp.pan === 'object') ? { x: Number(sp.pan.x) || 0, y: Number(sp.pan.y) || 0 } : null,
        zoom: Number(sp.zoom) || null
      };
      U.seedCounters(sheet.nodes, sheet.links, sheet.texts, sheet.regions);
      state.sheets.push(sheet);
      const pid = /^p(\d+)$/.exec(sheet.id);
      if (pid) state.sheetSeq = Math.max(state.sheetSeq, parseInt(pid[1], 10) || 0);
    });
    state.sheetIdx = Math.min(Math.max(0, parseInt(data.sheetIdx, 10) || 0), state.sheets.length - 1);
    const act = state.sheets[state.sheetIdx];
    act.nodes = state.nodes; act.links = state.links; act.texts = state.texts; // 顶层即当前页（避免二次 sanitize）
    act.regions = state.regions;
    // 底图取活动页那一份（与 restoreGraph / switchSheet 同口径，老工程顶层缺 underlay 时也能取回）
    state.underlay = U.sanitizeUnderlay(act.underlay || state.underlay);
    act.underlay = state.underlay;
    refreshSheets();
  }
  renderer.showLabels = state.showLabels;
  renderer.hideTerminals = state.hideTerminals;
  renderer.showSubnets = state.showSubnets;
  renderer.subnetNames = state.subnetNames;
  renderer.setDownLinks(state.downLinks);
  U.seedCounters(state.nodes, state.links, state.texts);
  // 恢复自定义配置模板（B）：白名单合并，工程覆盖本机同名
  if (data.cfgTemplates) {
    const n = U.mergeCustomCfgTemplates(data.cfgTemplates);
    if (n > 0) toast('已恢复自定义配置模板（' + n + ' 个，覆盖本机同名）');
  }
  // 恢复监控配置（A）：结构清洗 + 密码密文校验 + 解密 + 持久化（在 reconcileMonitors 之前完成）
  if (data.monitorCfg) await restoreMonitorCfgFromProject(data.monitorCfg);
  updateUndoBtns();
  Layout.separateOverlaps(state.nodes); // 工程数据本身有节点重叠（异常/老版本工程）时推开，正常工程为 no-op
  renderer.setData(state.nodes, state.links, state.texts, state.regions);
  const vw = normView(data.pan, data.zoom);
  if (vw) renderer.setView(vw.pan, vw.zoom);
  else renderer.fit();
  applyUnderlay();   // 工程文件里的底图必须在打开后立即绘制（此前只赋了 state.underlay，画布空白）
  refreshAll();
  saveGraph();
  reconcileMonitors();
  return true;
}

/** 工程文件大小上限（20MB）：同步 JSON.parse 超大文本会冻结渲染线程（Electron 主窗口无响应，
 *  只能强杀）。打开工程与工程对比走的是同一条 readFile→decodeBytes→parseProjectText 链路，
 *  守卫必须两处都过——只补一处会留下同类路径（L13 修复遗漏点）。 */
const PROJECT_MAX_BYTES = 20 * 1024 * 1024;
function assertProjectSize(file, buffer) {
  if (file && typeof file.size === 'number' && file.size > PROJECT_MAX_BYTES) { toast('工程文件过大（超过 20MB），已取消打开'); return false; }
  if (buffer && buffer.byteLength > PROJECT_MAX_BYTES) { toast('工程文件过大（超过 20MB），已取消打开'); return false; }
  return true;
}

async function loadProject(file) {
  // 工程文件大小上限（20MB，与 CSV/Excel 导入同口径）：同步 JSON.parse 超大文本会冻结渲染线程。
  // 两道判定都保留：file.size 在 readFile 前拦住（省掉一次全量读），byteLength 兜住其缺失/失真的浏览器差异
  if (file && typeof file.size === 'number' && file.size > PROJECT_MAX_BYTES) {
    toast('工程文件过大（超过 20MB），已取消打开'); return;
  }
  const { buffer } = await U.readFile(file);
  if (!assertProjectSize(file, buffer)) return;
  const data = await parseProjectText(U.decodeBytes(buffer), '该工程已加密，请输入口令打开');
  if (!data) return;
  if (!data || data.app !== 'NetTopo' || !Array.isArray(data.nodes)) {
    toast('工程文件格式不正确'); return;
  }
  if (state.nodes.length && !(await confirmBox('打开工程将替换当前拓扑，是否继续？'))) return;
  if (await applyProjectData(data)) toast(`已打开工程：${state.nodes.length} 台设备、${state.links.length} 条链路`);
}

/* ================= 备份管理（桌面版本地备份库） ================= */
const BACKUP_ICON_HTML = '<svg viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round"><rect x="3.5" y="8.5" width="17" height="10" rx="1.8"/><path d="M3.5 8.5v-3h17v3M9 12h6"/></svg>';

function fmtBackupTime(ms) {
  const d = new Date(ms);
  const p = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}:${p(d.getSeconds())}`;
}
function fmtBackupSize(n) {
  if (n < 1024) return n + ' B';
  if (n < 1024 * 1024) return (n / 1024).toFixed(1) + ' KB';
  return (n / 1024 / 1024).toFixed(2) + ' MB';
}

/** 立即备份当前工程（桌面版写入备份库，浏览器版回退为下载） */
async function backupNow() {
  if (!state.nodes.length) { toast('画布为空，无需备份'); return; }
  const data = await buildProjectData();
  if (window.topoBackup) {
    window.topoBackup.save({ content: JSON.stringify(data, null, 2), label: 'manual', keep: state.autoBackup.keep }).then((res) => {
      if (res && res.ok) toast('已备份工程（' + res.name + '，共 ' + res.count + ' 份）');
      else toast('备份失败：' + ((res && res.error) || '未知错误'));
    }).catch(() => toast('备份失败'));
  } else {
    U.download(`网络拓扑备份_${U.fmtDate()}.nettopo`, new Blob([JSON.stringify(data, null, 2)], { type: 'application/json;charset=utf-8' }));
    toast('浏览器版不支持备份库，已下载备份文件');
  }
}

/** 备份管理弹窗：浏览 / 恢复 / 删除 / 立即备份 / 清空 */
function openBackupManager() {
  if (!window.topoBackup) {
    openModal({
      title: '备份管理',
      sub: '备份管理为桌面版专属功能：自动/手动备份集中保存在本机备份库，可浏览、恢复与清理。浏览器版仍可通过下载保存备份文件。',
      submit: '知道了',
      onSubmit: () => {}
    });
    return;
  }
  const root = $('#modalRoot');
  const ov = document.createElement('div');
  ov.className = 'overlay';
  ov.innerHTML = `
    <div class="modal" role="dialog" style="width:620px">
      <h3>备份管理</h3>
      <div class="m-sub" id="bkSub">正在读取备份列表…</div>
      <div class="v-list" id="bkList" style="max-height:52vh"></div>
      <div class="m-actions">
        <button type="button" class="tb danger" data-act="clear">清空全部</button>
        <span style="flex:1"></span>
        <button type="button" class="tb" data-act="folder"><i class="ic" data-ic="folder"></i>打开备份文件夹</button>
        <button type="button" class="tb" data-act="now"><i class="ic" data-ic="save"></i>立即备份</button>
        <button type="button" class="tb" data-act="close">关闭</button>
      </div>
    </div>`;
  root.appendChild(ov);
  ov.tabIndex = -1; ov.focus();
  const close = () => ov.remove();
  ov.addEventListener('pointerdown', (e) => { if (e.target === ov) close(); });
  ov.addEventListener('keydown', (e) => { if (e.key === 'Escape') { e.stopPropagation(); close(); } });

  const listEl = ov.querySelector('#bkList');
  const subEl = ov.querySelector('#bkSub');
  const busy = new Set(); // 防止重复点击

  async function refreshList() {
    let res;
    try { res = await window.topoBackup.list(); } catch (e) { res = { ok: false, error: String(e && e.message || e) }; }
    if (!ov.isConnected) return;
    if (!res || !res.ok) { subEl.textContent = (res && res.error) || '读取备份列表失败'; listEl.innerHTML = ''; return; }
    const items = res.items || [];
    subEl.textContent = `共 ${items.length} 份备份 · 保留最近 ${Math.min(200, Math.max(1, state.autoBackup.keep || 30))} 份 · 内容有变化的自动备份按间隔写入`;
    (async () => { try { const dr = await window.topoBackup.getDir(); if (dr && dr.ok && subEl.isConnected) subEl.textContent += '\n目录：' + dr.dir + (dr.custom ? '（自定义）' : ''); } catch (e) {} })();
    if (!items.length) {
      listEl.innerHTML = '<div class="vrow ok"><span class="v-ic">✓</span><span class="v-msg">暂无备份，点击「立即备份」创建第一份。</span></div>';
      return;
    }
    listEl.innerHTML = items.map((it) => `
      <div class="vrow" data-name="${U.escHtml(it.name)}">
        <span class="v-ic" style="background:var(--accent)">${BACKUP_ICON_HTML}</span>
        <span class="v-msg">
          <b style="color:var(--text)">${U.escHtml(it.name)}</b><br>
          <span style="color:var(--muted)">${fmtBackupTime(it.time)} · ${fmtBackupSize(it.size)}</span>
        </span>
        <button type="button" class="tb" data-act="diff" title="当前画布 vs 该备份：设备与链路差异">对比</button>
        <button type="button" class="tb" data-act="restore" title="恢复该备份（替换当前拓扑）">恢复</button>
        <button type="button" class="tb icon danger" data-act="del" title="删除该备份">
          <i class="ic" data-ic="trash"></i>
        </button>
      </div>`).join('');
    U.fillIcons();
  }

  listEl.addEventListener('click', async (e) => {
    const row = e.target.closest('.vrow');
    const btn = e.target.closest('button[data-act]');
    if (!row || !btn) return;
    const name = row.dataset.name;
    const act = btn.dataset.act;
    if (busy.has(name + act)) return;
    if (act === 'del') {
      if (!(await confirmBox(`删除备份「${name}」？此操作不可撤销。`))) return;
      busy.add(name + act);
      let res;
      try { res = await window.topoBackup.remove(name); } catch (err) { res = { ok: false, error: String(err && err.message || err) }; }
      busy.delete(name + act);
      if (res && res.ok) toast('已删除备份');
      else toast('删除失败：' + ((res && res.error) || '未知错误'));
      refreshList();
    } else if (act === 'diff') {
      busy.add(name + act);
      let res;
      try { res = await window.topoBackup.read(name); } catch (err) { res = { ok: false, error: String(err && err.message || err) }; }
      busy.delete(name + act);
      if (!res || !res.ok) { toast('读取备份失败：' + ((res && res.error) || '未知错误')); return; }
      let data;
      try { data = JSON.parse(res.content); } catch (e) { toast('备份内容解析失败'); return; }
      if (!data || data.app !== 'NetTopo' || !Array.isArray(data.nodes)) { toast('备份文件格式不正确'); return; }
      const d = U.diffProjects({ nodes: state.nodes, links: state.links }, { nodes: data.nodes, links: data.links || [] });
      showProjectDiff(d, name, `${data.nodes.length} 设备 / ${(data.links || []).length} 链路`);
    } else if (act === 'restore') {
      if (state.nodes.length && !(await confirmBox(`恢复备份「${name}」将替换当前拓扑，是否继续？`))) return;
      busy.add(name + act);
      let res;
      try { res = await window.topoBackup.read(name); } catch (err) { res = { ok: false, error: String(err && err.message || err) }; }
      busy.delete(name + act);
      if (!res || !res.ok) { toast('恢复失败：' + ((res && res.error) || '未知错误')); return; }
      let data;
      try { data = JSON.parse(res.content); } catch (e) { toast('备份内容解析失败'); return; }
      if (!data || data.app !== 'NetTopo' || !Array.isArray(data.nodes)) { toast('备份文件格式不正确'); return; }
      close();
      if (await applyProjectData(data)) toast(`已恢复备份：${state.nodes.length} 台设备、${state.links.length} 条链路`);
    }
  });

  ov.querySelector('[data-act=close]').onclick = close;
  ov.querySelector('[data-act=folder]').onclick = () => {
    window.topoBackup.openFolder().then((res) => { if (res && !res.ok) toast('打开文件夹失败：' + (res.error || '')); }).catch(() => {});
  };
  ov.querySelector('[data-act=now]').onclick = async () => {
    if (!state.nodes.length) { toast('画布为空，无需备份'); return; }
    const data = await buildProjectData();
    let res;
    try { res = await window.topoBackup.save({ content: JSON.stringify(data, null, 2), label: 'manual', keep: state.autoBackup.keep }); } catch (err) { res = { ok: false, error: String(err && err.message || err) }; }
    if (res && res.ok) toast('已备份工程（' + res.name + '）');
    else toast('备份失败：' + ((res && res.error) || '未知错误'));
    refreshList();
  };
  ov.querySelector('[data-act=clear]').onclick = async () => {
    if (!(await confirmBox('清空全部备份？此操作不可撤销。'))) return;
    let res;
    try { res = await window.topoBackup.removeAll(); } catch (err) { res = { ok: false, error: String(err && err.message || err) }; }
    if (res && res.ok) toast('已清空 ' + (res.removed || 0) + ' 份备份');
    else toast('清空失败：' + ((res && res.error) || '未知错误'));
    refreshList();
  };

  refreshList();
}

/* ================= 拓扑校验报告 ================= */
function runValidation() {
  if (!state.nodes.length) { toast('画布为空，请先导入或添加设备'); return; }
  const issues = M.validateTopology(state.nodes, state.links);
  const errs = issues.filter(i => i.level === 'error').length;
  const warns = issues.filter(i => i.level === 'warning').length;
  const infos = issues.filter(i => i.level === 'info').length;
  const cls = { error: 'err', warning: 'warn', info: 'info' };
  const icon = { error: '✕', warning: '!', info: 'i' };
  const rows = issues.length ? issues.map((it, idx) => `
    <div class="vrow ${cls[it.level]}" data-idx="${idx}">
      <span class="v-ic">${icon[it.level]}</span>
      <span class="v-msg">${U.escHtml(it.msg)}</span>
      <button type="button" class="tb icon" data-act="locate" title="定位到画布">
        <svg viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" stroke-width="2"><circle cx="12" cy="12" r="3"/><path d="M12 2.5v4M12 17.5v4M2.5 12h4M17.5 12h4"/></svg>
      </button>
    </div>`).join('') : '<div class="vrow ok"><span class="v-ic">✓</span><span class="v-msg">未发现问题，拓扑健康。</span></div>';
  const root = $('#modalRoot');
  const ov = document.createElement('div');
  ov.className = 'overlay';
  ov.innerHTML = `
    <div class="modal" role="dialog" style="width:600px">
      <h3>拓扑校验报告</h3>
      <div class="m-sub">${errs} 个错误 · ${warns} 个警告 · ${infos} 条提示</div>
      <div class="v-list">${rows}</div>
      <div class="m-actions"><button type="button" class="tb" data-act="close">关闭</button></div>
    </div>`;
  root.appendChild(ov);
  ov.tabIndex = -1; ov.focus();
  const close = () => ov.remove();
  ov.addEventListener('pointerdown', (e) => { if (e.target === ov) close(); });
  ov.querySelector('[data-act=close]').addEventListener('click', close);
  ov.addEventListener('keydown', (e) => { if (e.key === 'Escape') { e.stopPropagation(); close(); } });
  ov.querySelectorAll('[data-act=locate]').forEach(btn => {
    btn.addEventListener('click', () => {
      const it = issues[+btn.closest('.vrow').dataset.idx];
      close();
      locateIssue(it);
    });
  });
}

function locateIssue(issue) {
  const nid = (issue.nodeIds || []).find(id => state.nodes.some(n => n.id === id));
  const lid = (issue.linkIds || []).find(id => state.links.some(l => l.id === id));
  if (nid) select('node', nid, { center: true });
  else if (lid) select('link', lid, { center: true });
  else toast(issue.msg);
}

/* ================= 新建 ================= */
async function newGraph() {
  if (state.nodes.length && !(await confirmBox('新建将清空当前拓扑，是否继续？'))) return;
  layoutCancel = true;
  setMode('normal');
  state.nodes = [];
  state.links = [];
  state.texts = []; // 空白画布不保留旧文本框
  state.regions = []; // 空白画布不保留旧区域
  state.downLinks = new Set(); // 故障标记一并重置（链路已不存在）
  renderer.setDownLinks(state.downLinks);
  state.sel = { kind: null, id: null };
  state.undoStack = [];
  state.redoStack = [];
  state.blank = true; // 空白画布：无表格也可直接添加设备/连线
  updateUndoBtns();
  renderer.setData(state.nodes, state.links, state.texts, state.regions);
  refreshAll();
  saveGraph();
  toast('已新建空白画布：点击「添加设备」或右键画布添加设备');
}

/* ================= 设备自定义字段（编辑 ▾ 自定义字段…） =================
 * 字段定义（有哪些列）存本机 localStorage；字段值存节点 n.fields，随工程/图纸持久化。
 * 用途：编辑设备弹窗直接填、资产清单导出附加列、机柜 U 位视图按「机柜」分组按「U 位」摆放。 */
/** 生成「编辑/添加设备」弹窗里的自定义字段输入项（name 前缀 cf_ 便于回收集） */
function customFieldInputs(node) {
  return U.deviceFields().map(f => ({
    name: 'cf_' + f.key,
    label: f.label + (f.type === 'date' ? '（日期）' : ''),
    value: node ? U.getNodeField(node, f.key) : '',
    ph: f.key === 'rack' ? '例如 A01（机柜视图按它分组）' : (f.key === 'uPos' ? '例如 12 或 12-14' : '')
  }));
}
/** 从弹窗返回值里回收自定义字段（空值不落盘） */
function collectCustomFields(v) {
  const out = {};
  for (const f of U.deviceFields()) {
    const val = String(v['cf_' + f.key] == null ? '' : v['cf_' + f.key]).trim();
    if (val) out[f.key] = val.slice(0, 200);
  }
  return U.cleanNodeFields(out);
}
/** 「编辑 ▾ 自定义字段…」：增删改字段定义；已有节点的取值按 key 保留（删除定义不会删节点数据） */
function openCustomFields() {
  const root = $('#modalRoot');
  const ov = document.createElement('div');
  ov.className = 'overlay';
  const rowHtml = (f, i) => `<tr data-i="${i}">
      <td><input type="text" data-f="label" value="${U.escHtml(f.label)}" style="width:100%" spellcheck="false"/></td>
      <td><input type="text" data-f="key" value="${U.escHtml(f.key)}" style="width:100%" spellcheck="false"${f.custom ? '' : ' readonly title="内置字段键名不可改（资产清单/机柜视图按它取值）"'}/></td>
      <td><select data-f="type"><option value="text"${f.type !== 'date' ? ' selected' : ''}>文本</option><option value="date"${f.type === 'date' ? ' selected' : ''}>日期</option></select></td>
      <td><button type="button" class="tb nsv-mini-btn" data-del="${i}">删除</button></td>
    </tr>`;
  const builtin = new Set(U.DEFAULT_DEVICE_FIELDS.map(x => x.key));
  let list = U.deviceFields().map(f => ({ key: f.key, label: f.label, type: f.type, custom: !builtin.has(f.key) }));
  const render = () => {
    ov.querySelector('#cfBody').innerHTML = list.length
      ? list.map((f, i) => rowHtml(f, i)).join('')
      : '<tr><td colspan="4" style="color:var(--muted)">已无字段：至少保留一个才能记录设备属性。</td></tr>';
    ov.querySelectorAll('button[data-del]').forEach(b => {
      b.onclick = () => { list.splice(parseInt(b.dataset.del, 10), 1); render(); };
    });
  };
  ov.innerHTML = `
    <div class="modal" role="dialog" style="width:720px;height:74vh;display:flex;flex-direction:column">
      <h3>设备自定义字段</h3>
      <div class="m-sub">给设备加自有属性（内置 6 项：责任人 / 部门 / 资产编号 / 维保到期 / 机柜 / U 位）。字段值保存在工程里，随工程/图纸持久化，并作为<b>资产清单导出</b>的附加列；<b>机柜视图</b>按「机柜」分组、按「U 位」摆放（U 位支持 <code>12</code> 或 <code>12-14</code>）。<b>删除字段定义不会删除设备上已填的值</b>（重新加回同名字段即可恢复显示）。</div>
      <div style="flex:1;overflow:auto;border:1px solid var(--border);border-radius:8px;padding:6px 8px">
        <table class="nb-table" id="cfTable"><tr><th>显示名称</th><th>字段键（英文，导出/机柜视图按它取值）</th><th style="width:90px">类型</th><th style="width:70px"></th></tr><tbody id="cfBody"></tbody></table>
      </div>
      <div class="m-actions">
        <button type="button" class="tb" id="cfAdd">添加字段</button>
        <button type="button" class="tb" id="cfReset">恢复内置 6 项</button>
        <span style="flex:1"></span>
        <button type="button" class="tb primary" id="cfSave">保存</button>
        <button type="button" class="tb" data-act="close">关闭</button>
      </div>
    </div>`;
  root.appendChild(ov);
  ov.tabIndex = -1; ov.focus();
  const close = () => ov.remove();
  ov.addEventListener('pointerdown', (e) => { if (e.target === ov) close(); });
  ov.addEventListener('keydown', (e) => { if (e.key === 'Escape') { e.stopPropagation(); close(); } });
  ov.querySelector('[data-act=close]').onclick = close;
  render();
  ov.querySelector('#cfAdd').onclick = () => {
    if (list.length >= 24) { toast('字段数量上限 24 个'); return; }
    let n = 1;
    while (list.some(f => f.key === 'field' + n)) n++;
    list.push({ key: 'field' + n, label: '自定义字段' + n, type: 'text', custom: true });
    render();
    const inp = ov.querySelector('#cfBody tr:last-child input[data-f=label]');
    if (inp) inp.focus();
  };
  ov.querySelector('#cfReset').onclick = () => {
    list = U.DEFAULT_DEVICE_FIELDS.map(f => ({ key: f.key, label: f.label, type: f.type, custom: false }));
    render();
    toast('已恢复内置 6 项（设备上已填的值未动）');
  };
  ov.querySelector('#cfSave').onclick = () => {
    const rows = [...ov.querySelectorAll('#cfBody tr[data-i]')];
    const next = rows.map(tr => ({
      key: (tr.querySelector('input[data-f=key]').value || '').trim(),
      label: (tr.querySelector('input[data-f=label]').value || '').trim(),
      type: tr.querySelector('select[data-f=type]').value
    }));
    const clean = U.cleanDeviceFields(next);
    if (next.length && !clean.length) { toast('字段定义全部非法：键名只能是字母开头的英文/数字/下划线（≤32 字符）'); return; }
    if (clean.length < next.length) toast('已忽略 ' + (next.length - clean.length) + ' 个非法/重复字段（键名需字母开头、不许重复）');
    U.saveDeviceFields(clean);
    close();
    toast('已保存 ' + U.deviceFields().length + ' 个自定义字段（编辑设备即可填写）');
  };
}

/** 「编辑 ▾ 机柜视图…」：按「机柜」字段分组的 U 位立面图 + 占用表导出 */
function openRackView() {
  const UH_KEY = 'nettopo.rackU';
  const uH = (function () { const n = parseInt(localStorage.getItem(UH_KEY), 10); return (n >= 1 && n <= 60) ? n : 42; })();
  const root = $('#modalRoot');
  const ov = document.createElement('div');
  ov.className = 'overlay';
  ov.innerHTML = `
    <div class="modal" role="dialog" style="width:1080px;height:86vh;display:flex;flex-direction:column">
      <h3>机柜 U 位视图</h3>
      <div class="m-sub">按设备自定义字段「<b>机柜</b>」分组、按「<b>U 位</b>」摆放（U 位支持 <code>12</code> 或 <code>12-14</code>；U1 在最下方）。U 位重叠时该位置只画先声明的那台并标 <b style="color:var(--danger)">⚠</b>（悬浮看与谁重叠），顶部摘要给出重叠处数；缺机柜或 U 位的设备列在下方「未上架」。字段值在「编辑 ▾ 自定义字段…」里定义、在「编辑设备」里填写。</div>
      <div class="frow" style="display:flex;gap:8px;align-items:center;margin:0 0 4px">
        <div class="frow" style="margin:0"><label>机柜高度</label>
          <select id="rvU">${[12, 18, 22, 24, 27, 32, 36, 42, 45, 47].map(n => `<option value="${n}"${n === uH ? ' selected' : ''}>${n}U</option>`).join('')}</select>
        </div>
        <div class="frow" style="margin:0"><label>机柜字段</label><input id="rvRackKey" type="text" value="rack" style="width:80px" spellcheck="false"/></div>
        <div class="frow" style="margin:0"><label>U 位字段</label><input id="rvUKey" type="text" value="uPos" style="width:80px" spellcheck="false"/></div>
        <button type="button" class="tb" id="rvCsv">导出占用表 CSV</button>
        <button type="button" class="tb" id="rvSvg">导出全部机柜 SVG</button>
        <span id="rvHint" class="m-sub" style="margin:0;flex:1"></span>
      </div>
      <div id="rvBody" style="flex:1;overflow:auto;border-top:1px solid var(--border);padding-top:6px"></div>
      <div class="m-actions"><span class="m-sub" style="margin:0;flex:1">提示：SVG 为矢量图，可直接插入交付文档或打印张贴。</span><button type="button" class="tb" data-act="close">关闭</button></div>
    </div>`;
  root.appendChild(ov);
  ov.tabIndex = -1; ov.focus();
  const close = () => ov.remove();
  ov.addEventListener('pointerdown', (e) => { if (e.target === ov) close(); });
  ov.addEventListener('keydown', (e) => { if (e.key === 'Escape') { e.stopPropagation(); close(); } });
  ov.querySelector('[data-act=close]').onclick = close;
  const bodyEl = ov.querySelector('#rvBody'), hintEl = ov.querySelector('#rvHint');
  const uEl = ov.querySelector('#rvU'), rackKeyEl = ov.querySelector('#rvRackKey'), uKeyEl = ov.querySelector('#rvUKey');
  let data = null;
  const build = () => {
    const height = parseInt(uEl.value, 10) || 42;
    try { localStorage.setItem(UH_KEY, String(height)); } catch (e) { /* ignore */ }
    data = U.buildRackView(state.nodes, { uHeight: height, rackField: rackKeyEl.value.trim() || 'rack', uField: uKeyEl.value.trim() || 'uPos' });
    render();
  };
  const render = () => {
    if (!data) return;
    const rv = data;
    hintEl.innerHTML = rv.racks.length
      ? ('机柜 <b>' + rv.racks.length + '</b> 个 · 上架设备 <b>' + rv.racks.reduce((a, r) => a + r.devices, 0) + '</b> 台'
        + (rv.conflicts ? ' · <b style="color:var(--danger)">' + rv.conflicts + ' 处 U 位重叠</b>' : '')
        + (rv.unplaced.length ? ' · <b style="color:#f59e0b">' + rv.unplaced.length + ' 台未上架</b>' : ''))
      : '没有设备填写了「机柜」+「U 位」：先在「编辑设备」里填写这两个字段。';
    if (!rv.racks.length) {
      bodyEl.innerHTML = '<div class="bk-empty">没有可展示的机柜。已填字段的设备：'
        + U.escHtml(state.nodes.filter(n => U.getNodeField(n, rackKeyEl.value.trim() || 'rack') || U.getNodeField(n, uKeyEl.value.trim() || 'uPos')).map(n => n.name).join('、') || '无')
        + '</div>';
      return;
    }
    const cols = rv.racks.map(r => {
      const cells = [];
      const byU = new Map();     // u → 声明该 U 的槽位（升序：U 位小的先）
      for (const s of r.slots) for (let u = s.u; u < s.u + s.span && u <= r.uHeight; u++) {
        if (!byU.has(u)) byU.set(u, []);
        byU.get(u).push(s);
      }
      const claimed = new Set();  // 已由上面的多 U 设备块覆盖的 U，避免同一设备被重复渲染
      for (let u = r.uHeight; u >= 1; u--) {
        if (claimed.has(u)) continue;
        const arr = byU.get(u) || [];
        if (!arr.length) { cells.push('<div class="rv-u"><span class="rv-n">' + u + 'U</span></div>'); continue; }
        const s = arr[0];
        // 重叠判据：该 U 被多个槽位声明，或该槽位自身被算出冲突（两种都要标红）
        const others = arr.slice(1).map(x => x.node.name).concat(s.conflicts || []);
        const bad = others.length > 0;
        const n = s.node;
        const color = (U.getType(n.type) || {}).color || '#8fa0b8';
        for (let k = u; k > u - s.span && k >= 1; k--) claimed.add(k);
        cells.push('<div class="rv-u rv-filled' + (bad ? ' rv-bad' : '') + '" style="height:' + (22 * s.span) + 'px" title="' + U.escHtml(n.name + '（' + ((U.getType(n.type) || {}).label || '') + '）' + (n.model ? ' · ' + n.model : '') + (bad ? ' · U 位与 ' + [...new Set(others)].join('、') + ' 重叠' : '')) + '">'
          + '<span class="rv-n">' + (s.span > 1 ? (s.u + '-' + (s.u + s.span - 1)) + 'U' : s.u + 'U') + '</span>'
          + '<span class="rv-dev" style="border-left-color:' + U.escHtml(color) + '">' + U.escHtml(n.name) + (bad ? ' ⚠' : '') + '</span>'
          + '</div>');
      }
      return '<div class="rv-rack"><div class="rv-hd"><b>' + U.escHtml(r.name) + '</b><span class="m-sub">' + r.devices + ' 台 · 已用 ' + r.used + 'U / 空 ' + r.free + 'U（' + r.occupancy + '%）</span></div><div class="rv-body">' + cells.join('') + '</div></div>';
    }).join('');
    const un = rv.unplaced.length
      ? '<div class="bk-empty" style="color:#f59e0b">未上架（缺机柜或 U 位）：' + U.escHtml(rv.unplaced.map(n => n.name).join('、')) + '</div>'
      : '';
    bodyEl.innerHTML = '<div class="rv-wrap">' + cols + '</div>' + un;
  };
  uEl.onchange = build;
  rackKeyEl.onchange = build;
  uKeyEl.onchange = build;
  ov.querySelector('#rvCsv').onclick = () => {
    if (!data) return;
    const rows = [['机柜', 'U 位', '跨度', '设备', '类型', '型号', '软件版本', '管理地址', '责任人', '资产编号', '重叠']];
    const owner = U.deviceFields().some(f => f.key === 'owner') ? 'owner' : '';
    const asset = U.deviceFields().some(f => f.key === 'asset') ? 'asset' : '';
    for (const r of data.racks) {
      for (const s of r.slots) {
        const n = s.node;
        rows.push([r.name, String(s.u), String(s.span), String(n.name || ''), (U.getType(n.type) || {}).label || '',
          String(n.model || ''), String(n.osver || ''), U.nodeMgmts(n).join(' / '),
          owner ? U.getNodeField(n, owner) : '', asset ? U.getNodeField(n, asset) : '', (s.conflicts || []).join('、')]);
      }
    }
    for (const n of data.unplaced) rows.push(['（未上架）', '', '', String(n.name || ''), (U.getType(n.type) || {}).label || '', String(n.model || ''), String(n.osver || ''), U.nodeMgmts(n).join(' / '), '', '', '']);
    U.download('机柜占用_' + U.fmtDate() + '.csv', new Blob([U.buildCSV(rows)], { type: 'text/csv;charset=utf-8' }));
    toast('已导出机柜占用表 CSV（' + (rows.length - 1) + ' 行）');
  };
  ov.querySelector('#rvSvg').onclick = () => {
    if (!data || !data.racks.length) { toast('没有可导出的机柜'); return; }
    if (data.racks.length === 1) {
      U.download('机柜_' + String(data.racks[0].name).replace(/[\\/:*?"<>|]/g, '_') + '_' + U.fmtDate() + '.svg',
        new Blob([U.buildRackSvg(data.racks[0], { title: '机柜立面' })], { type: 'image/svg+xml;charset=utf-8' }));
      toast('已导出机柜立面 SVG');
      return;
    }
    // 多机柜：横向拼接为一个 SVG（每柜一列）
    const parts = data.racks.map((r, i) => {
      const one = U.buildRackSvg(r, { title: '机柜立面', width: 380 });
      const inner = one.replace(/^<svg[^>]*>/, '').replace(/<\/svg>$/, '');
      const w = 380, h = (parseInt(/height="(\d+)"/.exec(one)[1], 10) || 600);
      return { inner, w, h, x: i * w, y: 0 };
    });
    const totalW = parts.reduce((a, p) => a + p.w, 0);
    const maxH = Math.max.apply(null, parts.map(p => p.h));
    const svg = '<svg xmlns="http://www.w3.org/2000/svg" width="' + totalW + '" height="' + maxH + '" viewBox="0 0 ' + totalW + ' ' + maxH + '">'
      + '<rect width="' + totalW + '" height="' + maxH + '" fill="#ffffff"/>'
      + parts.map(p => '<g transform="translate(' + p.x + ' ' + p.y + ')">' + p.inner + '</g>').join('')
      + '</svg>';
    U.download('机柜立面_' + U.fmtDate() + '.svg', new Blob([svg], { type: 'image/svg+xml;charset=utf-8' }));
    toast('已导出 ' + data.racks.length + ' 个机柜的立面 SVG');
  };
  build();
}

/* ================= 设备 / 连线 增删改 ================= */
function addNodeAt(wx, wy) {
  openModal({
    title: '添加设备', width: 640,
    fields: [
      { name: 'name', label: '设备名称', required: true, ph: '例如：核心交换机SW1' },
      { name: 'type', label: '设备类型', type: 'select', options: U.typeList().map(t => [t.key, t.label]) },
      { name: 'vendor', label: '配置厂家', type: 'select', options: [['', '跟随全局（生成配置时选择）']].concat(cfgVendorOptionList()) },
      { name: 'icon', label: '设备图标', type: 'icon', value: '' },
      { name: 'mgmts', label: '管理地址', type: 'mgmts', value: [] },
      { name: 'web', label: '管理Web页URL', ph: '例如 http://10.255.0.1（可选）' },
      { name: 'hasVlanIf', label: '三层 VLAN 接口', type: 'checkbox', value: false, tip: '有 VLAN 接口（生成 interface vlan 及 IP 地址）', toggles: 'vlans' },
      { name: 'vlans', label: 'VLAN 接口列表（VLAN 编号 + IP 地址）', type: 'vlans', value: [] },
      { name: 'note', label: '备注', type: 'textarea' }
    ].concat(customFieldInputs(null)),
    submit: '创建',
    onSubmit: (v) => {
      pushUndo(); // 变更前快照
      const ms = Array.isArray(v.mgmts) ? v.mgmts : [];
      const node = {
        id: U.uid('n'), name: v.name.trim(),
        type: v.type || U.typeOf(v.name),
        vendor: v.vendor || '',
        icon: v.icon || '',
        x: wx - U.nodeWidthForName(v.name) / 2, y: wy - U.NODE_H / 2,
        w: U.nodeWidthForName(v.name), h: U.NODE_H,
        note: v.note.trim(), mgmt: ms[0] || '', mgmts: ms.slice(1), web: U.normalizeWebUrl(v.web) || '',
        vlans: (v.hasVlanIf && Array.isArray(v.vlans)) ? v.vlans : [],
        fields: collectCustomFields(v)
      };
      node.h = U.nodeHeightFor(node);
      node.y = wy - node.h / 2;
      state.nodes.push(node);
      renderer.setData(state.nodes, state.links, state.texts, state.regions);
      refreshAll();
      select('node', node.id, { center: true });
      saveGraph(); // pushUndo 里的 saveGraph 保存的是变更前状态，新增设备须显式再落一次（否则仅靠视图节流保存的 500ms 窗口内刷新即丢）
    }
  });
}

const TEXT_FONTS = U.TEXT_FONTS;

/* ================= 文本框（自定义字体样式） ================= */
function addTextAt(wx, wy) {
  const t = {
    id: U.uid('t'),
    x: wx, y: wy,
    w: 220, h: 56,
    text: '双击编辑文字',
    font: 'Microsoft YaHei', size: 16, color: '#1e293b',
    bold: false, italic: false, align: 'left', bg: ''
  };
  pushUndo();
  state.texts.push(t);
  renderer.setData(state.nodes, state.links, state.texts, state.regions);
  refreshAll(); saveGraph();
  select('text', t.id);
  editText(t.id);
}
function editText(id) {
  const t = state.texts.find(x => x.id === id);
  if (!t) return;
  const root = $('#modalRoot');
  const ov = document.createElement('div');
  ov.className = 'overlay';
  ov.innerHTML = `
    <div class="modal" role="dialog" style="width:540px">
      <h3>编辑文本框</h3>
      <div class="m-sub">支持多行文字与字体样式；保存后自动按内容调整框大小，Ctrl+Z 可撤销</div>
      <div class="m-row" style="align-items:flex-start"><label>内容</label><textarea id="txText" style="height:90px">${U.escHtml(t.text || '')}</textarea></div>
      <div class="m-row"><label>字体</label><select id="txFont">${TEXT_FONTS.map(f => `<option value="${f}" ${t.font === f ? 'selected' : ''}>${f}</option>`).join('')}</select>
        <label style="margin-left:16px">字号</label><input id="txSize" type="number" min="10" max="72" value="${t.size || 16}" style="width:70px"/></div>
      <div class="m-row"><label>颜色</label><input id="txColor" type="color" value="${t.color || '#1e293b'}"/>
        <label style="margin-left:16px;display:flex;align-items:center;gap:5px"><input id="txBold" type="checkbox" ${t.bold ? 'checked' : ''}/> 粗体</label>
        <label style="display:flex;align-items:center;gap:5px"><input id="txItalic" type="checkbox" ${t.italic ? 'checked' : ''}/> 斜体</label></div>
      <div class="m-row"><label>对齐</label>
        <select id="txAlign"><option value="left" ${t.align === 'left' ? 'selected' : ''}>左对齐</option><option value="center" ${t.align === 'center' ? 'selected' : ''}>居中</option><option value="right" ${t.align === 'right' ? 'selected' : ''}>右对齐</option></select>
        <label style="margin-left:16px;display:flex;align-items:center;gap:5px"><input id="txBgOn" type="checkbox" ${t.bg ? 'checked' : ''}/> 背景色</label>
        <input id="txBg" type="color" value="${t.bg || '#ffffff'}" ${t.bg ? '' : 'disabled'}/></div>
      <div class="m-actions">
        <button type="button" class="tb" data-act="cancel">取消</button>
        <button type="button" class="tb primary" data-act="save">保存</button>
      </div>
    </div>`;
  root.appendChild(ov);
  ov.tabIndex = -1; ov.focus();
  const close = () => ov.remove();
  ov.querySelector('#txBgOn').addEventListener('change', (e) => { ov.querySelector('#txBg').disabled = !e.target.checked; });
  ov.addEventListener('pointerdown', (e) => { if (e.target === ov) close(); });
  ov.querySelector('[data-act=cancel]').onclick = close;
  ov.querySelector('[data-act=save]').onclick = () => {
    const text = ov.querySelector('#txText').value;
    if (!text.trim()) { toast('内容不能为空'); return; }
    pushUndo();
    t.text = text;
    t.font = ov.querySelector('#txFont').value;
    t.size = Math.max(10, Number(ov.querySelector('#txSize').value || 16));
    t.color = ov.querySelector('#txColor').value;
    t.bold = ov.querySelector('#txBold').checked;
    t.italic = ov.querySelector('#txItalic').checked;
    t.align = ov.querySelector('#txAlign').value;
    t.bg = ov.querySelector('#txBgOn').checked ? ov.querySelector('#txBg').value : '';
    const lines = text.split('\n');
    const maxLine = lines.reduce((a, b) => a.length > b.length ? a : b, '');
    t.w = Math.max(120, U.measureText(maxLine, t.size) + 24);
    t.h = Math.max(40, lines.length * t.size * 1.25 + 16);
    close();
    renderer.setData(state.nodes, state.links, state.texts, state.regions);
    refreshAll(); saveGraph();
    select('text', t.id);
  };
  ov.addEventListener('keydown', (e) => { if (e.key === 'Escape') { e.stopPropagation(); close(); } });
}
function deleteText(id) {
  const t = state.texts.find(x => x.id === id);
  if (!t) return;
  pushUndo();
  state.texts = state.texts.filter(x => x.id !== id);
  renderer.setData(state.nodes, state.links, state.texts, state.regions);
  refreshAll(); saveGraph();
  select(null, null);
  toast('已删除文本框');
}

/* ================= 区域分组容器 ================= */
/* 区域是画在设备「底层」的几何容器：设备是否属于某区域由中心点是否在框内决定，
 * 拖动区域时框内设备/文本框整体跟随；随工程/图纸/自动备份持久化。 */
const REGION_COLORS = ['#6366f1', '#0ea5e9', '#10b981', '#f59e0b', '#ef4444', '#8b5cf6', '#14b8a6', '#f97316'];
function addRegionAt(wx, wy, preset) {
  const root = $('#modalRoot');
  const ov = document.createElement('div');
  ov.className = 'overlay';
  const color = preset || REGION_COLORS[state.regions.length % REGION_COLORS.length];
  ov.innerHTML = `
    <div class="modal" role="dialog" style="width:440px">
      <h3>添加区域</h3>
      <div class="m-sub">区域为背景分组框（如核心区 / DMZ / 机房 A）：设备拖入框内即归入该区域，拖动区域时框内设备整体移动</div>
      <div class="m-row"><label>名称</label><input id="rgName" type="text" value="新区域" maxlength="64"/></div>
      <div class="m-row"><label>颜色</label><input id="rgColor" type="color" value="${color}"/>
        <label style="margin-left:16px">宽 × 高</label>
        <input id="rgW" type="number" min="60" max="100000" value="480" style="width:80px"/> ×
        <input id="rgH" type="number" min="60" max="100000" value="320" style="width:80px"/></div>
      <div class="m-actions">
        <button type="button" class="tb" data-act="cancel">取消</button>
        <button type="button" class="tb primary" data-act="save">添加</button>
      </div>
    </div>`;
  root.appendChild(ov);
  ov.tabIndex = -1; ov.focus();
  const close = () => ov.remove();
  ov.addEventListener('pointerdown', (e) => { if (e.target === ov) close(); });
  ov.addEventListener('keydown', (e) => { if (e.key === 'Escape') { e.stopPropagation(); close(); } });
  ov.querySelector('[data-act=cancel]').onclick = close;
  ov.querySelector('[data-act=save]').onclick = () => {
    const name = ov.querySelector('#rgName').value.trim() || '区域';
    const w = Math.max(60, parseInt(ov.querySelector('#rgW').value, 10) || 480);
    const h = Math.max(60, parseInt(ov.querySelector('#rgH').value, 10) || 320);
    const c = ov.querySelector('#rgColor').value;
    pushUndo();
    const r = { id: U.uid('r'), name, x: Math.round(wx - w / 2), y: Math.round(wy - h / 2), w, h, color: c };
    state.regions.push(r);
    renderer.setData(state.nodes, state.links, state.texts, state.regions);
    refreshAll(); saveGraph();
    close();
    toast('已添加区域「' + name + '」：双击区域可编辑，拖动区域整体移动');
  };
  setTimeout(() => { if (document.body.contains(ov)) { ov.querySelector('#rgName').focus(); ov.querySelector('#rgName').select(); } }, 250);
}

function editRegion(id) {
  const r = state.regions.find(x => x.id === id);
  if (!r) return;
  const root = $('#modalRoot');
  const ov = document.createElement('div');
  ov.className = 'overlay';
  ov.innerHTML = `
    <div class="modal" role="dialog" style="width:440px">
      <h3>编辑区域</h3>
      <div class="m-row"><label>名称</label><input id="rgName" type="text" value="${U.escHtml(r.name)}" maxlength="64"/></div>
      <div class="m-row"><label>颜色</label><input id="rgColor" type="color" value="${r.color || '#6366f1'}"/>
        <label style="margin-left:16px">宽 × 高</label>
        <input id="rgW" type="number" min="60" max="100000" value="${Math.round(r.w)}" style="width:80px"/> ×
        <input id="rgH" type="number" min="60" max="100000" value="${Math.round(r.h)}" style="width:80px"/></div>
      <div class="m-actions">
        <button type="button" class="tb" data-act="cancel">取消</button>
        <button type="button" class="tb danger" data-act="del">删除区域</button>
        <button type="button" class="tb primary" data-act="save">保存</button>
      </div>
    </div>`;
  root.appendChild(ov);
  ov.tabIndex = -1; ov.focus();
  const close = () => ov.remove();
  ov.addEventListener('pointerdown', (e) => { if (e.target === ov) close(); });
  ov.addEventListener('keydown', (e) => { if (e.key === 'Escape') { e.stopPropagation(); close(); } });
  ov.querySelector('[data-act=cancel]').onclick = close;
  ov.querySelector('[data-act=del]').onclick = () => {
    pushUndo();
    state.regions = state.regions.filter(x => x.id !== id);
    renderer.setData(state.nodes, state.links, state.texts, state.regions);
    refreshAll(); saveGraph();
    close();
    toast('已删除区域「' + r.name + '」（框内设备保留在画布）');
  };
  ov.querySelector('[data-act=save]').onclick = () => {
    const name = ov.querySelector('#rgName').value.trim() || '区域';
    const w = Math.max(60, parseInt(ov.querySelector('#rgW').value, 10) || r.w);
    const h = Math.max(60, parseInt(ov.querySelector('#rgH').value, 10) || r.h);
    pushUndo();
    r.name = name;
    r.color = ov.querySelector('#rgColor').value;
    // 宽高以区域左上角为锚调整（拖拽手柄语义）
    r.w = w; r.h = h;
    renderer.setData(state.nodes, state.links, state.texts, state.regions);
    refreshAll(); saveGraph();
    close();
  };
}

function editNode(id) {
  const n = state.nodes.find(n => n.id === id);
  if (!n) return;
  openModal({
    title: '编辑设备', width: 640,
    fields: [
      { name: 'name', label: '设备名称', required: true, value: n.name },
      { name: 'type', label: '设备类型', type: 'select', options: U.typeList().map(t => [t.key, t.label]), value: n.type },
      { name: 'vendor', label: '配置厂家', type: 'select', options: [['', '跟随全局（生成配置时选择）']].concat(cfgVendorOptionList()), value: n.vendor || '' },
      { name: 'icon', label: '设备图标', type: 'icon', value: n.icon || '' },
      { name: 'mgmts', label: '管理地址', type: 'mgmts', value: U.nodeMgmts(n) },
      { name: 'web', label: '管理Web页URL', value: n.web || '', ph: '例如 http://10.255.0.1（可选）' },
      { name: 'model', label: '设备型号', value: n.model || '', ph: '例如 S5735-L48P4X（可由 SNMP 识别辅助）' },
      { name: 'osver', label: '软件版本', value: n.osver || '', ph: '例如 V200R019（开启监控 SNMP 识别可自动回填）' },
      { name: 'hasVlanIf', label: '三层 VLAN 接口', type: 'checkbox', value: !!(Array.isArray(n.vlans) && n.vlans.length), tip: '有 VLAN 接口（生成 interface vlan 及 IP 地址）', toggles: 'vlans' },
      { name: 'vlans', label: 'VLAN 接口列表（VLAN 编号 + IP 地址）', type: 'vlans', value: Array.isArray(n.vlans) ? n.vlans : [] },
      { name: 'note', label: '备注', type: 'textarea', value: n.note }
    ].concat(customFieldInputs(n)),
    submit: '保存',
    onSubmit: (v) => {
      pushUndo(); // 变更前快照
      n.name = v.name.trim() || n.name;
      // 管理地址仍须更新；宽高仅在未手动缩放时自适应（保持中心不变）
      U.setNodeMgmts(n, v.mgmts);
      if (!n.sized) {
        // 名称变化 → 宽度自适应，保持中心不变
        const nw = U.nodeWidthForName(n.name);
        const dw = nw - n.w;
        if (dw) { n.w = nw; n.x -= dw / 2; }
        // 管理地址变化 → 高度自适应（保持中心不变）
        const nh = U.nodeHeightFor(n);
        if (nh !== n.h) { const dh = nh - n.h; n.h = nh; n.y -= dh / 2; }
      }
      n.type = v.type;
      n.vendor = v.vendor || '';
      n.icon = v.icon || '';
      n.web = U.normalizeWebUrl(v.web) || '';
      n.model = (v.model || '').trim();
      n.osver = (v.osver || '').trim();
      n.note = v.note.trim();
      n.vlans = (v.hasVlanIf && Array.isArray(v.vlans)) ? v.vlans : [];
      n.fields = collectCustomFields(v);
      renderer.setData(state.nodes, state.links, state.texts, state.regions);
      refreshAll();
      select('node', n.id);
      saveGraph(); // pushUndo 里的 saveGraph 保存的是变更前状态，变更后须再落一次
    }
  });
}

function deleteNode(id) {
  const n = state.nodes.find(n => n.id === id);
  if (!n) return;
  pushUndo(); // 变更前快照
  // 监控配置随快照带走：撤销栈不覆盖 monitorCfg，Ctrl+Z 恢复设备时把配置（含加密口令）一并放回，
  // 否则误删后撤销设备回来了、整套监控配置与凭据却永久丢失
  state.undoStack[state.undoStack.length - 1].monitorCfgUndo = { id, cfg: U.clone(state.monitorCfg[id]) };
  stopMonitorForNode(id); // 删除设备时停止其后台监控
  delete state.monitorCfg[id]; saveMonitorCfg().catch(() => {});
  const removed = state.links.filter(l => l.a === id || l.b === id);
  for (const rl of removed) state.downLinks.delete(rl.id); // 故障标记随链路删除，防死 id 残留
  state.links = state.links.filter(l => l.a !== id && l.b !== id);
  state.nodes = state.nodes.filter(x => x.id !== id);
  renderer.setData(state.nodes, state.links, state.texts, state.regions);
  refreshAll();
  select(null, null);
  saveGraph();
  toast(`已删除 ${n.name} 及其 ${removed.length} 条连线`);
}

function addLinkBetween(aId, bId) {
  const a = state.nodes.find(n => n.id === aId);
  const b = state.nodes.find(n => n.id === bId);
  if (!a || !b) return;
  openLinkDialog(a, b, null);
}

function editLink(id) {
  const l = state.links.find(x => x.id === id);
  if (!l) return;
  const a = state.nodes.find(n => n.id === l.a);
  const b = state.nodes.find(n => n.id === l.b);
  if (!a || !b) return;
  openLinkDialog(a, b, l);
}

/** 连线配置弹窗：每端可配置接口名、是否二层接口、VLAN 与 VLAN 模式（access/trunk/hybrid） */
function openLinkDialog(a, b, l) {
  const rootNode = $('#modalRoot');
  const ov = document.createElement('div');
  ov.className = 'overlay';
  const vlanModeOpts = (v) => `<select class="lk-vlanmode">
    <option value="access"${v === 'access' ? ' selected' : ''}>access（仅一个 VLAN）</option>
    <option value="trunk"${v === 'trunk' ? ' selected' : ''}>trunk（透传）</option>
    <option value="hybrid"${v === 'hybrid' ? ' selected' : ''}>hybrid（混杂）</option>
  </select>`;
  const sideHtml = (nm, p) => `
    <div class="lk-side" data-side="${p}">
      <div class="lk-side-title">${U.escHtml(nm)}</div>
      <div class="frow-inline" style="display:flex;gap:8px">
        <div class="frow" style="flex:1.4;margin-bottom:0"><label>接口</label><input class="lk-if" type="text" placeholder="例如 GE0/0/1" value="${U.escHtml(l ? l[p + 'If'] : '')}"/></div>
        <div class="frow" style="flex:1.2;margin-bottom:0"><label>IP（三层）</label><input class="lk-ip" type="text" placeholder="二层无需填写" value="${U.escHtml(l ? l[p + 'Ip'] : '')}"/></div>
        <div class="frow" style="flex:0.55;margin-bottom:0"><label>掩码位</label><input class="lk-mask" type="number" min="0" max="32" placeholder="24" value="${U.escHtml(l ? (l[p + 'Mask'] || '') : '')}"/></div>
      </div>
      <div class="lk-row2">
        <label class="ck-field"><input class="lk-l2" type="checkbox"${l && l[p + 'L2'] ? ' checked' : ''}/><span>二层接口（不配置 IP）</span></label>
        <label class="ck-field"><input class="lk-hasvlan" type="checkbox"${l && l[p + 'Vlan'] ? ' checked' : ''}/><span>有 VLAN</span></label>
        <input class="lk-vlan" type="text" placeholder="VLAN 编号" value="${U.escHtml(l ? l[p + 'Vlan'] : '')}" style="width:92px"/>
        ${vlanModeOpts(l ? l[p + 'VlanMode'] : 'access')}
      </div>
    </div>`;
  ov.innerHTML = `
    <div class="modal lk-dialog" role="dialog" style="width:600px">
      <h3>${l ? '编辑连线' : '添加连线'}</h3>
      <div class="m-sub">${U.escHtml(a.name)} ⇄ ${U.escHtml(b.name)}。二层接口生成配置时不配置 IP 地址，并按所选 VLAN 模式生成 VLAN 配置；三层接口配置 IP 地址。</div>
      ${sideHtml(a.name, 'a')}
      ${sideHtml(b.name, 'b')}
      <div class="frow" style="margin-top:12px"><div class="frow-inline" style="display:flex;gap:8px">
        <div class="frow" style="flex:0.8;margin-bottom:0"><label>带宽 (Mbps)</label><input class="lk-bw" type="text" placeholder="例如 1000" value="${U.escHtml(l ? U.normalizeBw(l.bw) : '')}"/></div>
        <div class="frow" style="flex:1.2;margin-bottom:0"><label>链路聚合组</label><input class="lk-agg" type="text" placeholder="如 Eth-Trunk1；同名=同一聚合组" value="${U.escHtml(l ? l.agg || '' : '')}" title="同一对设备之间填写相同聚合组名的平行链路视为链路聚合（Eth-Trunk / Port-Channel），路径分析按成员带宽之和计算；留空 = 普通链路"/></div>
        <div class="frow" style="flex:1.6;margin-bottom:0"><label>备注</label><input class="lk-note" type="text" value="${U.escHtml(l ? l.note : '')}"/></div>
      </div></div>
      <div class="m-actions">
        <button type="button" class="tb" data-act="cancel">取消</button>
        <button type="button" class="tb primary" data-act="save">${l ? '保存' : '创建'}</button>
      </div>
    </div>`;
  rootNode.appendChild(ov);
  ov.tabIndex = -1; ov.focus();
  const close = () => ov.remove();
  ov.addEventListener('pointerdown', (e) => { if (e.target === ov) close(); });
  ov.addEventListener('keydown', (e) => { if (e.key === 'Escape') { e.stopPropagation(); close(); } });

  // 联动：二层 → 禁用 IP；有 VLAN → 启用 VLAN 值与模式
  U.$$('.lk-side', ov).forEach(side => {
    const l2 = side.querySelector('.lk-l2');
    const ip = side.querySelector('.lk-ip');
    const mask = side.querySelector('.lk-mask');
    const hv = side.querySelector('.lk-hasvlan');
    const vlan = side.querySelector('.lk-vlan');
    const mode = side.querySelector('.lk-vlanmode');
    const apply = () => {
      ip.disabled = l2.checked;
      ip.style.opacity = l2.checked ? '0.45' : '';
      ip.placeholder = l2.checked ? '二层接口，不配置 IP' : '例如 10.0.0.1';
      mask.disabled = l2.checked;
      mask.style.opacity = l2.checked ? '0.45' : '';
      vlan.disabled = !hv.checked;
      mode.disabled = !hv.checked;
      vlan.style.opacity = hv.checked ? '' : '0.45';
      mode.style.opacity = hv.checked ? '' : '0.45';
      if (!hv.checked) vlan.value = '';
    };
    l2.addEventListener('change', apply);
    hv.addEventListener('change', apply);
    apply();
  });

  const save = () => {
    const side = (p) => {
      const s = ov.querySelector('[data-side="' + p + '"]');
      const ifn = s.querySelector('.lk-if').value.trim();
      const l2 = s.querySelector('.lk-l2').checked;
      const hv = s.querySelector('.lk-hasvlan').checked;
      const mask = parseInt(s.querySelector('.lk-mask').value, 10);
      return {
        ifn, ip: l2 ? '' : s.querySelector('.lk-ip').value.trim(),
        mask: l2 ? 24 : (Number.isFinite(mask) && mask >= 0 && mask <= 32 ? mask : 24),
        l2, vlan: hv ? s.querySelector('.lk-vlan').value.trim() : '',
        vlanMode: hv ? s.querySelector('.lk-vlanmode').value : ''
      };
    };
    const sa = side('a'), sb = side('b');
    if (!sa.ifn || !sb.ifn) { toast('两端接口名不能为空'); return; }
    pushUndo(); // 变更前快照
    const base = {
      aIf: sa.ifn, aIp: sa.ip, aL2: sa.l2, aVlan: sa.vlan, aVlanMode: sa.vlanMode, aMask: sa.mask,
      bIf: sb.ifn, bIp: sb.ip, bL2: sb.l2, bVlan: sb.vlan, bVlanMode: sb.vlanMode, bMask: sb.mask,
      bw: U.normalizeBw(ov.querySelector('.lk-bw').value),
      agg: ov.querySelector('.lk-agg').value.trim().slice(0, 32),
      note: ov.querySelector('.lk-note').value.trim()
    };
    let id;
    if (l) {
      Object.assign(l, base);
      id = l.id;
    } else {
      id = U.uid('l');
      state.links.push(Object.assign({ id, a: a.id, b: b.id }, base));
    }
    close();
    renderer.setData(state.nodes, state.links, state.texts, state.regions);
    refreshAll();
    select('link', id);
    saveGraph();
  };
  ov.querySelector('[data-act=cancel]').onclick = close;
  ov.querySelector('[data-act=save]').onclick = save;
  setTimeout(() => { if (document.body.contains(ov)) ov.querySelector('.lk-if').focus(); }, 250);
}

function deleteLink(id) {
  const l = state.links.find(l => l.id === id);
  if (!l) return;
  pushUndo(); // 变更前快照
  state.links = state.links.filter(x => x.id !== id);
  state.downLinks.delete(id); // 故障标记随链路删除：死 id 残留会让图例计数/路径分析排除集引用不存在的链路
  renderer.setData(state.nodes, state.links, state.texts, state.regions);
  refreshAll();
  select(null, null);
  saveGraph();
}

/* ================= 复制 / 粘贴 / 全选 / 方向键微调 ================= */
let _topoCopyBuf = null; // 内部剪贴板：{nodes, links}（选中节点深拷贝 + 两端均在选中的内部连线）
function copySelection() {
  const ids = renderer.selectedNodes();
  if (!ids.length) { toast('请先选中要复制的设备（可多选）'); return; }
  const idSet = new Set(ids);
  const nodes = state.nodes.filter(n => idSet.has(n.id)).map(n => U.clone(n));
  const links = state.links.filter(l => idSet.has(l.a) && idSet.has(l.b)).map(l => U.clone(l));
  _topoCopyBuf = { nodes, links };
  toast('已复制 ' + nodes.length + ' 台设备' + (links.length ? '（含 ' + links.length + ' 条内部连线）' : '') + '，Ctrl+V 粘贴');
}
function pasteClipboard() {
  if (!_topoCopyBuf || !_topoCopyBuf.nodes.length) { toast('剪贴板里没有设备（先选中设备按 Ctrl+C）'); return; }
  pushUndo();
  const idMap = new Map();
  const names = new Set(state.nodes.map(n => String(n.name || '').toLowerCase()));
  const newIds = [];
  for (const n of _topoCopyBuf.nodes) {
    const nid = 'n' + Date.now().toString(36) + Math.random().toString(36).slice(2, 7);
    idMap.set(n.id, nid);
    let nm = String(n.name || '');
    if (names.has(nm.toLowerCase())) {
      // 副本、副本2、副本3……顺序递增（i 从 1 起探测，首份不带编号）
      let i = 1;
      while (names.has((nm + ' 副本' + (i > 1 ? i : '')).toLowerCase())) i++;
      nm = nm + ' 副本' + (i > 1 ? i : '');
    }
    names.add(nm.toLowerCase());
    state.nodes.push(Object.assign(U.clone(n), { id: nid, name: nm, x: (Number(n.x) || 0) + 24, y: (Number(n.y) || 0) + 24 }));
    newIds.push(nid);
  }
  for (const l of _topoCopyBuf.links) {
    const a = idMap.get(l.a), b = idMap.get(l.b);
    if (!a || !b) continue;
    state.links.push(Object.assign(U.clone(l), { id: 'l' + Date.now().toString(36) + Math.random().toString(36).slice(2, 7), a, b }));
  }
  renderer.setData(state.nodes, state.links, state.texts, state.regions);
  refreshAll();
  saveGraph();
  // 选中粘贴出来的那批（与多选框选同口径）：selIds 直接赋值不会触发高亮同步，
  // 必须补 _syncSelClass；state.sel 也要同步，否则 Delete 走旧选中删错目标
  renderer.selIds = new Set(newIds);
  renderer.sel = { kind: 'node', id: newIds[newIds.length - 1] };
  state.sel = { kind: 'node', id: newIds[newIds.length - 1] };
  renderer.selLinkIds.clear();
  renderer._syncSelClass();
  renderSelCard();
  refreshPanel();
  toast('已粘贴 ' + newIds.length + ' 台设备（偏移 24px，名称重复已加「副本」）');
}
function selectAllNodes() {
  if (!state.nodes.length) return;
  // 隐藏的终端不进全选（不可见的选中会成为 Delete/批量编辑的暗目标）
  const vis = state.nodes.filter(n => !renderer.isNodeHidden(n));
  if (!vis.length) return;
  renderer.selIds = new Set(vis.map(n => n.id));
  renderer.sel = { kind: 'node', id: vis[vis.length - 1].id };
  state.sel = { kind: 'node', id: vis[vis.length - 1].id };
  renderer.selLinkIds.clear(); // 清后仍需 _syncSelClass，否则旧连线高亮残留
  renderer._syncSelClass();
  renderSelCard();
  refreshPanel();
}
/** 方向键微调选中设备：Arrow=1px、Shift+Arrow=10px；800ms 内的连续按键合并为一个撤销步骤 */
function nudgeSelection(key, step) {
  const ids = renderer.selectedNodes();
  if (!ids.length) return;
  const dx = key === 'ArrowLeft' ? -step : key === 'ArrowRight' ? step : 0;
  const dy = key === 'ArrowUp' ? -step : key === 'ArrowDown' ? step : 0;
  const now = Date.now();
  if (!state._nudgePre || now - (state._nudgeAt || 0) > 800) state._nudgePre = snapshot();
  state._nudgeAt = now;
  const idSet = new Set(ids);
  for (const n of state.nodes) if (idSet.has(n.id)) { n.x += dx; n.y += dy; }
  renderer.updateSoon('geom'); // 连按微调走几何档（防碰撞求解不随每次按键跑），结算时全量精排
  saveGraph();
  clearTimeout(state._nudgeT);
  state._nudgeT = setTimeout(() => {
    const pre = state._nudgePre; state._nudgePre = null;
    // 快照页号须与当前页一致才入栈：定时器跨过切页/删页时丢弃，防止旧页快照污染新页撤销栈
    if (pre && pre.sheetIdx === state.sheetIdx) pushUndo(pre);
    renderer.update(); // 全量：连续微调期间的标注位置与区域计数在此一次性精排
  }, 800);
}
/** 结束方向键微调的合并等待（切页/删页/撤销重做前调用）：同页快照立即入栈（微调仍可撤销），跨页丢弃 */
function abortNudgeMerge() {
  clearTimeout(state._nudgeT);
  state._nudgeT = null;
  const pre = state._nudgePre;
  state._nudgePre = null;
  if (pre && pre.sheetIdx === state.sheetIdx) pushUndo(pre);
}

function deleteSelection() {
  const { kind, id } = state.sel;
  if (kind === 'node' && renderer.selIds.size > 1) {
    deleteNodes(renderer.selectedNodes());
    return;
  }
  if (kind === 'link' && renderer.selLinkIds.size > 1) {
    deleteLinks(renderer.selectedLinks());
    return;
  }
  if (!id) return;
  if (kind === 'node') deleteNode(id);
  else if (kind === 'link') deleteLink(id);
  else if (kind === 'text') deleteText(id);
}

function deleteNodes(ids) {
  const set = new Set(ids);
  const names = state.nodes.filter(n => set.has(n.id)).map(n => n.name);
  const removedLinks = state.links.filter(l => set.has(l.a) || set.has(l.b)).length;
  pushUndo();
  // 与单删同口径：批量删除也要停止后台监控并清理监控配置（含凭据），
  // 并随快照带走配置供撤销恢复——否则被删设备的采集任务仍在后台运行、继续写监控日志
  const cfgUndo = [];
  for (const id of set) {
    const cfg = state.monitorCfg[id];
    if (cfg) cfgUndo.push({ id, cfg: U.clone(cfg) });
    stopMonitorForNode(id);
    delete state.monitorCfg[id];
  }
  if (cfgUndo.length) state.undoStack[state.undoStack.length - 1].monitorCfgUndoList = cfgUndo;
  saveMonitorCfg().catch(() => {});
  // 连带删除的链路同步清故障标记（死 id 残留会污染图例计数与路径分析排除集）
  for (const l of state.links) if (set.has(l.a) || set.has(l.b)) state.downLinks.delete(l.id);
  state.links = state.links.filter(l => !set.has(l.a) && !set.has(l.b));
  state.nodes = state.nodes.filter(n => !set.has(n.id));
  renderer.setData(state.nodes, state.links, state.texts, state.regions);
  refreshAll();
  select(null, null);
  saveGraph();
  toast(`已删除 ${names.length} 台设备及 ${removedLinks} 条连线`);
}

function batchEditNodes() {
  const ids = renderer.selectedNodes();
  if (!ids.length) return;
  openModal({
    title: `批量编辑（${ids.length} 台设备）`,
    sub: '留空的字段保持原值不变',
    fields: [
      { name: 'type', label: '设备类型', type: 'select', options: [['', '（保持不变）']].concat(U.typeList().map(t => [t.key, t.label])) },
      { name: 'mgmts', label: '管理地址', type: 'mgmts', value: [] },
      { name: 'model', label: '型号', ph: '留空不修改（如 S5720-28X-SI）' },
      { name: 'osver', label: '软件版本', ph: '留空不修改' },
      { name: 'vendor', label: '配置厂家', type: 'select', options: [['', '（保持不变）']].concat(Object.keys(U.DEPLOY_VENDORS).map(k => [k, U.DEPLOY_VENDORS[k].label])) },
      { name: 'web', label: '管理Web页URL', ph: '留空不修改' },
      { name: 'note', label: '备注', type: 'textarea', ph: '留空不修改' }
    ],
    submit: '应用',
    onSubmit: (v) => {
      pushUndo();
      const ms = Array.isArray(v.mgmts) ? v.mgmts : [];
      for (const id of ids) {
        const n = state.nodes.find(x => x.id === id);
        if (!n) continue;
        if (v.type) n.type = v.type;
        if (ms.length) U.setNodeMgmts(n, ms);
        if (String(v.model).trim()) n.model = String(v.model).trim().slice(0, 120);
        if (String(v.osver).trim()) n.osver = String(v.osver).trim().slice(0, 120);
        if (v.vendor) n.vendor = v.vendor;
        // 与单设备编辑同口径：过 normalizeWebUrl（自动补 http://、拒绝 javascript:/data: 等危险协议与限长）
        if (String(v.web).trim()) n.web = U.normalizeWebUrl(v.web) || '';
        if (String(v.note).trim()) n.note = String(v.note).trim();
        if (n.sized) continue; // 手动缩放过：高度保持用户尺寸
        const nh = U.nodeHeightFor(n);
        if (nh !== n.h) { const dh = nh - n.h; n.h = nh; n.y -= dh / 2; }
      }
      renderer.setData(state.nodes, state.links, state.texts, state.regions);
      refreshAll();
      // 保留多选，便于继续操作
      renderer.selIds = new Set(ids);
      renderer.sel = { kind: 'node', id: ids[ids.length - 1] };
      renderer._syncSelClass();
      state.sel = { kind: 'node', id: ids[ids.length - 1] };
      renderSelCard();
      saveGraph();
      toast(`已批量更新 ${ids.length} 台设备`);
    }
  });
}

function deleteLinks(ids) {
  const set = new Set(ids);
  const removed = state.links.filter(l => set.has(l.id));
  pushUndo();
  state.links = state.links.filter(l => !set.has(l.id));
  for (const rl of removed) state.downLinks.delete(rl.id); // 故障标记随链路删除，防死 id 残留
  renderer.setData(state.nodes, state.links, state.texts, state.regions);
  refreshAll();
  select(null, null);
  saveGraph();
  toast(`已删除 ${removed.length} 条连线`);
}

function batchEditLinks() {
  const ids = renderer.selectedLinks();
  if (!ids.length) return;
  openModal({
    title: `批量编辑连线（${ids.length} 条）`,
    sub: '留空的字段保持原值不变',
    fields: [
      { name: 'bw', label: '带宽 (Mbps)', ph: '留空不修改，例如 1000 / 10000' },
      { name: 'note', label: '备注', type: 'textarea', ph: '留空不修改' }
    ],
    submit: '应用',
    onSubmit: (v) => {
      pushUndo();
      for (const id of ids) {
        const l = state.links.find(x => x.id === id);
        if (!l) continue;
        if (String(v.bw).trim()) l.bw = U.normalizeBw(v.bw);
        if (String(v.note).trim()) l.note = String(v.note).trim();
      }
      renderer.setData(state.nodes, state.links, state.texts, state.regions);
      refreshAll();
      // 保留多选
      renderer.selLinkIds = new Set(ids);
      renderer.sel = { kind: 'link', id: ids[ids.length - 1] };
      renderer._syncSelClass();
      state.sel = { kind: 'link', id: ids[ids.length - 1] };
      renderSelCard();
      saveGraph();
      toast(`已批量更新 ${ids.length} 条连线`);
    }
  });
}

/** 批量设置/取消连线聚合组：同名聚合组（如 Eth-Trunk1）的平行链路视为一条逻辑链路，
 *  路径分析按成员带宽之和计算容量，拓扑校验不再提示平行链路；名称留空 = 取消聚合标记。 */
function batchLinkAgg(ids) {
  const links = ids.map(id2 => state.links.find(x => x.id === id2)).filter(Boolean);
  if (!links.length) return;
  const allAgg = links.every(l => l.agg);
  openModal({
    title: allAgg ? `取消聚合标记（${links.length} 条连线）` : `设为链路聚合组（${links.length} 条连线）`,
    sub: '同一对设备之间同名聚合组的平行链路会合并计算带宽（路径分析），拓扑校验不再提示平行链路',
    fields: allAgg
      ? [{ name: 'confirm', label: '确认取消', type: 'select', options: [['1', '取消这些连线的聚合标记（保留其他字段）']] }]
      : [{ name: 'agg', label: '聚合组名称', ph: '如 Eth-Trunk1 / Port-Channel1（同一对设备间同名 = 同一组）' }],
    submit: allAgg ? '取消聚合' : '应用',
    onSubmit: (v) => {
      pushUndo();
      const name = allAgg ? '' : String(v.agg || '').trim().slice(0, 32);
      for (const l of links) l.agg = name;
      renderer.setData(state.nodes, state.links, state.texts, state.regions);
      refreshAll();
      saveGraph();
      toast(name ? `已把 ${links.length} 条连线加入聚合组「${name}」` : `已取消 ${links.length} 条连线的聚合标记`);
    }
  });
}

/* ================= 模式（添加连线 / 添加设备） ================= */
function setMode(mode, silent) {
  const prev = state.mode;
  state.mode = mode;
  state.linkPick = null;
  $('#hintBar').classList.toggle('hidden', mode === 'normal');
  // 没有表格时进入放置/连线模式，直接收起空态遮罩，允许在空白画布上操作
  if (mode !== 'normal' && !state.nodes.length) {
    state.blank = true;
    $('#empty').classList.add('hidden');
  }
  renderer.allowDrag = mode === 'normal';
  // 工具栏按钮高亮显示模式状态
  const dEdit = $('#btnDropEdit');
  if (dEdit) dEdit.classList.toggle('mode-on', mode === 'link' || mode === 'place');
  if (mode === 'link') {
    setHint('连线模式：依次点击两台设备；Esc 或右键取消');
  } else if (mode === 'place') {
    setHint('放置模式：点击画布空白处放置设备；Esc 或右键取消');
  } else {
    select(null, null);
    clearTimeout(setHint._t); // 停掉倒计时循环：残留 tick 会在退出模式后继续改写已隐藏的提示条
    if (!silent && prev !== 'normal') toast(`已退出${prev === 'link' ? '连线' : '放置'}模式`);
  }
}

function setHint(msg) {
  const t0 = Date.now();
  const DUR = 3;
  const show = (left) => {
    $('#hintBar').innerHTML = `<span class="hb-txt">${U.escHtml(T(msg))}</span>${left == null ? '' : `<span class="hb-ct">${Math.max(left, 0)}s</span>`}<button class="hb-x" type="button" title="${U.escHtml(T('退出当前模式'))}">✕</button>`;
  };
  const render = () => {
    const left = DUR - Math.floor((Date.now() - t0) / 1000);
    if (left <= 0) {
      // 倒计时结束：模式仍激活则保留提示（去掉计时，模式提示不能自动消失——否则用户无感知
      // 连线/放置仍在生效）；非模式场景（当前无调用方）维持旧的自动隐藏
      if (state.mode !== 'normal') { show(null); return; }
      $('#hintBar').classList.add('hidden');
      return;
    }
    show(left);
    setHint._t = setTimeout(render, 500);
  };
  clearTimeout(setHint._t);
  $('#hintBar').classList.remove('hidden');
  render();
}

function handleModeClick(e, kind, id) {
  if (kind === 'bg') {
    if (state.mode === 'place') {
      const w = renderer.toWorld(e.clientX, e.clientY);
      setMode('normal');
      addNodeAt(w.x, w.y);
    } else if (state.mode === 'link') {
      if (state.linkPick) {
        // 取消已选源节点，保持连线模式
        state.linkPick = null;
        renderer.clearSelect();
        setHint('连线模式：依次点击两台设备；Esc 或右键取消');
      } else {
        // 未选择任何节点时，点击空白退出连线模式
        setMode('normal');
      }
    }
    return;
  }
  if (kind !== 'node') return;
  if (state.mode === 'link') {
    if (!state.linkPick) {
      state.linkPick = id;
      renderer.flash('node', id);
      // 走 setHint 重新发起：直接改 textContent 会在 ≤500ms 后被倒计时 tick 用旧文案覆盖
      setHint('已选源设备，再点击目标设备（Esc 取消）');
    } else {
      const a = state.linkPick, b = id;
      if (a === b) { toast('不能连接到自身'); return; }
      setMode('normal');
      addLinkBetween(a, b);
    }
  }
}

/* ================= 显示开关 ================= */
function toggleLabels() {
  state.showLabels = !state.showLabels;
  renderer.setShowLabels(state.showLabels);
  lsSet('nettopo.showLabels', state.showLabels ? '1' : '0');
  saveGraph();
  toast(state.showLabels ? '已显示链路标注' : '已隐藏链路标注');
}
/** 隐藏/显示终端设备（pc 类型叶子及其连线）：只作用于画布显示（不可点选/框选/不进适应视图），
 *  数据、面板列表与导出保持完整拓扑。开启时清掉选中中的终端，防 Delete 作用于不可见节点 */
function toggleHideTerminals() {
  state.hideTerminals = !state.hideTerminals;
  renderer.setHideTerminals(state.hideTerminals);
  lsSet('nettopo.hideTerminals', state.hideTerminals ? '1' : '0');
  if (state.hideTerminals) {
    let dropped = 0;
    for (const id of [...renderer.selIds]) {
      const n = state.nodes.find(x => x.id === id);
      if (renderer.isNodeHidden(n)) { renderer.selIds.delete(id); dropped++; }
    }
    if (dropped) {
      if (!renderer.selIds.size) { renderer.sel = { kind: null, id: null }; state.sel = { kind: null, id: null }; }
      renderer._syncSelClass();
      renderSelCard();
      refreshPanel();
    }
  }
  saveGraph();
  const cnt = state.nodes.filter(n => n.type === 'pc').length;
  toast(state.hideTerminals ? ('已隐藏终端设备 ' + cnt + ' 台（画布聚焦网络层，数据不受影响）') : '已显示终端设备');
}
function toggleSubnets() {
  state.showSubnets = !state.showSubnets;
  renderer.setSubnetView(state.showSubnets, state.subnetNames);
  lsSet('nettopo.showSubnets', state.showSubnets ? '1' : '0');
  saveGraph();
  updateLegend();
  toast(state.showSubnets ? '已显示子网分组' : '已隐藏子网分组');
}

/** 规划态视图：all 全部 / plan 仅规划中 / actual 仅现状（不影响工程数据，只影响画布显示） */
function setPlanView(v) {
  const val = (v === 'plan' || v === 'actual') ? v : 'all';
  state.planView = val;
  renderer.planView = val;
  try { localStorage.setItem('nettopo.planView', val); } catch (e) { /* ignore */ }
  renderer.update();
  toast(val === 'plan' ? '仅显示规划中的设备与链路' : (val === 'actual' ? '仅显示现状设备与链路' : '已显示全部（规划 + 现状）'));
}

/** 标记 / 取消「规划中」：规划态数据随工程保存，规划核对据此列出待核对项 */
function togglePlan(kind, id) {
  pushUndo();
  const obj = kind === 'node' ? state.nodes.find(x => x.id === id) : state.links.find(x => x.id === id);
  if (!obj) return;
  obj.plan = !obj.plan;
  renderer.setData(state.nodes, state.links, state.texts, state.regions);
  refreshAll();
  saveGraph();
  toast(obj.plan ? '已标记为规划中（画布琥珀色虚线）' : '已取消规划标记');
}

/* ================= 监控大屏模式 ================= */
/* 值班室大屏：全屏隐藏工具界面，拓扑适应视图（多图纸自动轮播）、顶部页名 + 大字时钟 + 在线统计、
 * 底部最近事件横向滚动；链路监测着色与设备状态徽标沿用画布当前状态。Esc 或按钮退出。
 * 浏览器直接打开也可用（全屏 API 通用），监控数据仅桌面版有（无桥时统计与事件条显示降级文案）。 */
let dashState = null;
function openDashboard() {
  if (dashState) return;
  document.body.classList.add('dashboard');
  const bar = document.createElement('div');
  bar.id = 'dashBar';
  bar.innerHTML = `
    <div class="dash-left"><span class="dash-app">NetTopo 值班大屏</span><span id="dashPage"></span></div>
    <div class="dash-clock" id="dashClock"></div>
    <div class="dash-right">
      <span id="dashStat" class="dash-stat"></span>
      <button type="button" class="tb" id="dashExit" title="退出大屏（Esc）">退出大屏</button>
    </div>`;
  const feed = document.createElement('div');
  feed.id = 'dashFeed';
  feed.innerHTML = '<div class="dash-feed-inner" id="dashFeedInner"><span class="dash-feed-item">事件时间线加载中…</span></div>';
  document.body.appendChild(bar);
  document.body.appendChild(feed);
  const pageEl = $('#dashPage'), clockEl = $('#dashClock'), statEl = $('#dashStat'), feedEl = $('#dashFeedInner');
  const curPageName = () => {
    const s = state.sheets[state.sheetIdx];
    return s && s.name ? s.name : '当前图纸';
  };
  const tick = () => {
    const d = new Date();
    const p2 = (n) => String(n).padStart(2, '0');
    clockEl.textContent = `${d.getFullYear()}-${p2(d.getMonth() + 1)}-${p2(d.getDate())} 周${'日一二三四五六'[d.getDay()]} ${p2(d.getHours())}:${p2(d.getMinutes())}:${p2(d.getSeconds())}`;
    pageEl.textContent = curPageName() + `（${state.nodes.length} 台设备）`;
  };
  const refreshFeed = async () => {
    if (!(window.topoMonitor && window.topoMonitor.overview)) {
      statEl.textContent = '';
      feedEl.innerHTML = '<span class="dash-feed-item">监控数据需桌面版（Electron）环境；拓扑视图照常展示</span>';
      return;
    }
    try {
      const r = await window.topoMonitor.overview();
      if (!r || !r.ok) return;
      const jobs = r.jobs || [];
      const off = jobs.filter(j => j.probeOk === false).length;
      const alert = jobs.filter(j => !!j.alert).length;
      const linksDown = (r.links || []).filter(l => l.state === 'down').length;
      statEl.innerHTML =
        `<span class="${off ? 'ds-bad' : 'ds-ok'}">离线 ${off}</span>` +
        `<span class="${alert ? 'ds-warn' : ''}">告警中 ${alert}</span>` +
        `<span class="${linksDown ? 'ds-bad' : ''}">链路中断 ${linksDown}</span>` +
        `<span>未确认事件 ${(r.unacked || 0)}</span>`;
      const evs = (r.events || []).slice(0, 14);
      const seg = evs.map(e => {
        const lv = (e.level && alertLevelRank(e.level) >= 1) ? e.level : '';
        const t = U.fmtDateTime(new Date(e.ts)).slice(11, 19);
        return `<span class="dash-feed-item${lv ? ' lv-' + U.escHtml(lv) : ''}">${U.escHtml(t)}　${U.escHtml(e.name || e.deviceId || '?')}　${U.escHtml(String(e.detail || '').slice(0, 80))}</span>`;
      }).join('<span class="dash-sep">◆</span>');
      // 内容渲染两遍：单份事件在长屏上稀疏，复制拼接加密滚条；滚动位移取元素自身宽度（两份计），仍无缝循环
      feedEl.innerHTML = evs.length ? seg + '<span class="dash-sep">◆</span>' + seg : '<span class="dash-feed-item">暂无事件</span>';
    } catch (e) { /* 桥异常保持上一次内容 */ }
  };
  tick();
  refreshFeed();
  const clockTimer = setInterval(tick, 1000);
  const feedTimer = setInterval(refreshFeed, 30000);
  // 多图纸轮播：每 15 秒切下一张并适应视图（单页不轮播）；撤销栈按页独立，轮播切页天然不清栈
  const rotTimer = state.sheets.length > 1 ? setInterval(() => {
    switchSheet((state.sheetIdx + 1) % state.sheets.length);
    renderer.fit();
  }, 15000) : null;
  const escHandler = (e) => {
    if (e.key === 'Escape') { e.stopPropagation(); closeDashboard(); }
  };
  document.addEventListener('keydown', escHandler, true);
  const exitBtn = $('#dashExit');
  if (exitBtn) exitBtn.onclick = closeDashboard;
  dashState = { clockTimer, feedTimer, rotTimer, escHandler };
  // 进入全屏 + 布局变化后的重适配（全屏尺寸与窗口不同，svg 需按新视口取景）
  try { document.documentElement.requestFullscreen().catch(() => { /* 浏览器拒绝全屏（如无手势）时仅铺满窗口 */ }); } catch (e) { /* ignore */ }
  setTimeout(() => renderer.fit(), 350);
}
function closeDashboard() {
  if (!dashState) return;
  document.body.classList.remove('dashboard');
  clearInterval(dashState.clockTimer);
  clearInterval(dashState.feedTimer);
  if (dashState.rotTimer) clearInterval(dashState.rotTimer);
  document.removeEventListener('keydown', dashState.escHandler, true);
  dashState = null;
  const bar = $('#dashBar'), feed = $('#dashFeed');
  if (bar) bar.remove();
  if (feed) feed.remove();
  if (document.fullscreenElement) { try { document.exitFullscreen().catch(() => { /* ignore */ }); } catch (e) { /* ignore */ } }
  setTimeout(() => renderer.fit(), 350);
}

/* ================= 链路故障模拟 ================= */
function toggleLinkDown(id) {
  pushUndo(); // 故障标记参与撤销（快照包含 downLinks）
  if (state.downLinks.has(id)) state.downLinks.delete(id); else state.downLinks.add(id);
  renderer.setDownLinks(state.downLinks);
  saveGraph();
  updateLegend();
  const down = state.downLinks.has(id);
  toast(down ? '已标记链路故障（红色虚线，路径分析将绕行）' : '已恢复链路');
}
function clearDownLinks() {
  if (!state.downLinks.size) { toast('当前没有故障标记'); return; }
  pushUndo(); // 故障标记参与撤销
  state.downLinks.clear();
  renderer.setDownLinks(state.downLinks);
  saveGraph();
  updateLegend();
  toast('已清除全部故障标记');
}
function clearPathHl() {
  if (!renderer.pathHl) { toast('当前没有路径高亮'); return; }
  renderer.clearPath();
  toast('已清除路径高亮');
}

/* ================= 弹窗 ================= */

/* ================= 工具栏下拉菜单 =================
 * 条目形态：
 *   { sep: true }                              分隔线
 *   { head: '文案' }                           分组标题（仅展示，不可点）
 *   { ic, label, act, active, danger }         叶子项：点击关闭菜单并执行
 *   { ic, label, sub: [...] }                  分组项：悬停/点击展开二级面板（可继续嵌套）
 * 二级面板在 #drop 内绝对定位（右展，空间不足自动左展/上移），主菜单关闭时一并收起。 */
function dropItemHtml(it) {
  if (it.sep) return '<div class="d-sep"></div>';
  if (it.head) return '<div class="d-head">' + U.escHtml(T(it.head)) + '</div>';
  const cls = 'ci' + (it.danger ? ' danger' : '') + (it.active ? ' mode-on' : '') + (it.sub ? ' d-sub-btn' : '');
  const icon = '<i class="ic" data-ic="' + U.escHtml(it.ic || '') + '"></i>';
  if (!it.sub) return '<button type="button" class="' + cls + '">' + icon + '<span class="d-lb">' + U.escHtml(T(it.label)) + '</span></button>';
  return '<div class="d-item has-sub"><button type="button" class="' + cls + '" aria-haspopup="true" aria-expanded="false">' +
    icon + '<span class="d-lb">' + U.escHtml(T(it.label)) + '</span><i class="ic d-caret" data-ic="caret"></i></button>' +
    '<div class="d-sub hidden">' + it.sub.map(dropItemHtml).join('') + '</div></div>';
}
/* 收起单个分组（含它自己的嵌套） */
function closeDropSub(item) {
  item.classList.remove('open');
  const btn = item.querySelector(':scope > .ci');
  const panel = item.querySelector(':scope > .d-sub');
  if (btn) btn.setAttribute('aria-expanded', 'false');
  if (panel) {
    panel.classList.add('hidden');
    panel.querySelectorAll('.d-item.has-sub.open').forEach(closeDropSub);
  }
}
/* 展开分组：同级只留一个展开，右侧/下方空间不足时翻转 */
function openDropSub(item) {
  const box = item.parentElement;
  if (!box) return;
  for (const el of box.children) {
    if (el !== item && el.classList.contains('has-sub')) closeDropSub(el);
  }
  const panel = item.querySelector(':scope > .d-sub');
  const btn = item.querySelector(':scope > .ci');
  if (!panel) return;
  if (!item.classList.contains('open')) {
    panel.classList.remove('hidden');
    item.classList.add('open');
    if (btn) btn.setAttribute('aria-expanded', 'true');
  }
  panel.classList.remove('left');
  if (panel.getBoundingClientRect().right > innerWidth - 4) panel.classList.add('left');
  const ir = item.getBoundingClientRect();
  const top = Math.max(4, Math.min(ir.top - 6, innerHeight - 4 - panel.offsetHeight));
  panel.style.top = (top - ir.top) + 'px';
}
/* 点击分组：只负责展开（悬停已经展开时不再收起——鼠标点击前必然先悬停，
 * 若做成开关会出现「刚移上去已展开、一点就收起」的反直觉行为）；收起走 Esc / 点外部。 */
function showDropSub(item) {
  if (item.querySelector(':scope > .d-sub')) openDropSub(item);
}
/* 收起整个下拉里所有展开的分组（保留主菜单） */
function closeDropSubs(drop) {
  drop.querySelectorAll('.d-item.has-sub.open').forEach(closeDropSub);
}
/* 按条目结构递归绑定：容器子元素与 items 一一对应（sep/head 也占一个元素） */
function bindDropItems(container, items) {
  const kids = Array.from(container.children);
  items.forEach((it, i) => {
    const el = kids[i];
    if (!el) return;
    if (it.sep || it.head) return;
    if (it.sub) {
      const btn = el.querySelector(':scope > .ci');
      const panel = el.querySelector(':scope > .d-sub');
      if (!btn || !panel) return;
      btn.onclick = (e) => { e.stopPropagation(); showDropSub(el); };
      el.addEventListener('mouseenter', () => openDropSub(el));
      bindDropItems(panel, it.sub);
    } else {
      el.onclick = () => { closeDrop(); it.act && it.act(); };
      // 悬停叶子项时收起同级已展开的其它分组（自身所属分组保持展开）
      el.addEventListener('mouseenter', () => {
        const drop = $('#drop');
        for (const open of drop.querySelectorAll('.d-item.has-sub.open')) {
          if (!open.contains(el)) closeDropSub(open);
        }
      });
    }
  });
}
function openDrop(anchor, items) {
  const drop = $('#drop');
  drop._anchor = anchor;
  drop.innerHTML = items.map(dropItemHtml).join('');
  U.fillIcons();
  drop.classList.remove('hidden');
  const r = anchor.getBoundingClientRect();
  const mw = drop.offsetWidth, mh = drop.offsetHeight;
  drop.style.left = Math.max(4, Math.min(r.left, innerWidth - mw - 4)) + 'px';
  drop.style.top = (r.bottom + 4) + 'px';
  if (r.bottom + 4 + mh > innerHeight - 4) drop.style.top = Math.max(4, r.top - mh - 4) + 'px';
  bindDropItems(drop, items);
  // 指针离开整个下拉（含二级面板）时收起分组，主菜单仍等点击外部/Esc 关闭
  drop.onmouseleave = () => closeDropSubs(drop);
  anchor.classList.add('mode-on');
}
function closeDrop() {
  const drop = $('#drop');
  if (!drop.classList.contains('hidden')) {
    drop.classList.add('hidden');
    closeDropSubs(drop);
    if (drop._anchor) drop._anchor.classList.remove('mode-on');
    drop._anchor = null;
  }
}

/* ================= 弹窗可访问性壳 =================
 * 对 #modalRoot 下所有现有/将来创建的 .overlay 统一补齐：
 *   role=dialog / aria-modal / aria-labelledby、焦点陷阱、初始焦点、背景 inert、
 *   关闭后焦点回到打开它的元素。Esc 仍交给各弹窗既有处理器（保留各自的清理语义）。 */
function installDialogA11y() {
  const root = $('#modalRoot');
  if (!root) return;
  const FOCUSABLE = 'a[href],button:not([disabled]),input:not([disabled]):not([type="hidden"]),select:not([disabled]),textarea:not([disabled]),[tabindex]:not([tabindex="-1"])';
  const stack = [];
  let seq = 0;
  // 焦点历史：弹窗创建时可能在观察者回调前就把焦点移到输入框，导致 activeElement 已不是触发元素。
  // 记录最近获得焦点的元素，创建弹窗时回溯到第一个不在该弹窗内的可见元素作为“返回焦点”。
  const focusHist = [];
  document.addEventListener('focusin', (e) => {
    const el = e.target;
    if (!el || el === document.body || el === document.documentElement) return;
    focusHist.push(el);
    if (focusHist.length > 24) focusHist.shift();
  }, true);
  const prevFocusFor = (ov) => {
    for (let i = focusHist.length - 1; i >= 0; i--) {
      const el = focusHist[i];
      if (!ov.contains(el) && document.body.contains(el) && el.getClientRects().length) return el;
    }
    return null;
  };
  const syncInert = () => {
    const on = stack.length > 0;
    for (const id of ['toolbar', 'main', 'status', 'sheetBar']) {
      const el = document.getElementById(id);
      if (!el) continue;
      if (on) el.setAttribute('inert', '');
      else el.removeAttribute('inert');
    }
  };
  const visible = (el) => !!(el.getClientRects && el.getClientRects().length);
  const focusables = (dlg) => [...dlg.querySelectorAll(FOCUSABLE)].filter(visible);
  const setup = (ov) => {
    if (ov._a11y) return;
    ov._a11y = true;
    const dlg = ov.querySelector('.modal, .cmd-palette, [role="dialog"]') || ov.firstElementChild;
    if (!dlg) return;
    if (!dlg.hasAttribute('role')) dlg.setAttribute('role', 'dialog');
    dlg.setAttribute('aria-modal', 'true');
    const title = dlg.querySelector('h3, .cp-title');
    if (title) {
      if (!title.id) title.id = 'dlgTitle' + (++seq);
      dlg.setAttribute('aria-labelledby', title.id);
    } else if (!dlg.getAttribute('aria-label') && !dlg.getAttribute('aria-labelledby')) {
      dlg.setAttribute('aria-label', '对话框');
    }
    dlg.setAttribute('tabindex', '-1');
    ov._prevFocus = prevFocusFor(ov);
    stack.push(ov);
    syncInert();
    // 初始焦点：优先第一个输入控件，其次主按钮，最后弹窗本身（保证 Esc/键盘可达）
    setTimeout(() => {
      if (!document.body.contains(ov)) return;
      const first = [...dlg.querySelectorAll('input:not([type="hidden"]):not([disabled]),textarea:not([disabled]),select:not([disabled])')].find(visible);
      const primary = [...dlg.querySelectorAll('.tb.primary, [data-act="yes"], [data-act="ok"]')].find(visible);
      const btn = primary || [...dlg.querySelectorAll('button:not([disabled])')].find(visible);
      (first || btn || dlg).focus({ preventScroll: true });
    }, 40);
    ov.addEventListener('keydown', (e) => {
      if (e.key !== 'Tab') return;
      if (stack[stack.length - 1] !== ov) return; // 只约束最上层弹窗
      const items = focusables(dlg);
      if (!items.length) { e.preventDefault(); dlg.focus(); return; }
      const first = items[0], last = items[items.length - 1];
      const cur = document.activeElement;
      if (!ov.contains(cur)) { e.preventDefault(); first.focus(); return; }
      if (e.shiftKey && (cur === first || cur === dlg || cur === ov)) { e.preventDefault(); last.focus(); }
      else if (!e.shiftKey && cur === last) { e.preventDefault(); first.focus(); }
    }, true);
  };
  const observer = new MutationObserver((muts) => {
    for (const m of muts) {
      for (const n of m.addedNodes) {
        if (n.nodeType === 1 && n.classList && n.classList.contains('overlay')) setup(n);
      }
      for (const n of m.removedNodes) {
        if (!(n.nodeType === 1 && n.classList && n.classList.contains('overlay'))) continue;
        const at = stack.indexOf(n);
        if (at >= 0) stack.splice(at, 1);
        syncInert();
        const p = n._prevFocus;
        if (p && document.body.contains(p) && !p.closest('[inert]')) {
          try { p.focus({ preventScroll: true }); } catch (e) { /* ignore */ }
        }
      }
    }
  });
  observer.observe(root, { childList: true });
  root.querySelectorAll('.overlay').forEach(setup);
}

function openModal(opts) {
  closeDrop();
  const root = $('#modalRoot');
  const ov = document.createElement('div');
  ov.className = 'overlay';
  const fields = opts.fields || [];
  const rowsHtml = fields.map((f, i) => {
    const req = f.required ? ' <span class="req">*</span>' : '';
    // 字段名进属性统一转义（当前调用方均为代码内字面量/白名单键，此处为防御纵深）
    const fn = U.escHtml(f.name);
    let ctrl = '';
    if (f.type === 'select') {
      ctrl = `<select name="${fn}">${f.options.map(([v, lb]) =>
        `<option value="${U.escHtml(v)}" ${String(f.value) === String(v) ? 'selected' : ''}>${U.escHtml(lb)}</option>`).join('')}</select>`;
    } else if (f.type === 'checkbox') {
      ctrl = `<label class="ck-field"><input name="${fn}" type="checkbox"${f.value ? ' checked' : ''}/><span>${U.escHtml(f.tip || '')}</span></label>`;
    } else if (f.type === 'mgmts') {
      const vals = Array.isArray(f.value) ? f.value : [];
      const rows = (vals.length ? vals : ['']).map(v =>
        `<div class="mgmt-row"><input type="text" value="${U.escHtml(v)}" placeholder="例如 10.255.0.1（第一个为默认）"/><button type="button" class="tb icon mgmt-del" title="删除该管理口">✕</button></div>`).join('');
      ctrl = `<div class="mgmt-list" data-field="${fn}">${rows}<button type="button" class="tb mgmt-add" title="再增加一个管理口">＋ 增加管理口</button></div>`;
    } else if (f.type === 'vlans') {
      const rows = Array.isArray(f.value) && f.value.length ? f.value : [{ id: '', ip: '' }];
      const vrows = rows.map(v =>
        `<div class="vlan-row"><input class="vlan-id" type="text" value="${U.escHtml(String(v.id || ''))}" placeholder="VLAN 编号 如 10"/><input class="vlan-ip" type="text" value="${U.escHtml(String(v.ip || ''))}" placeholder="IP 如 192.168.10.1"/><button type="button" class="tb icon vlan-del" title="删除该 VLAN 接口">✕</button></div>`).join('');
      ctrl = `<div class="vlan-ctrl" data-vlan-ctrl="${fn}"><div class="vlan-list" data-field="${fn}">${vrows}<button type="button" class="tb vlan-add" title="再增加一个 VLAN 接口">＋ 增加 VLAN 接口</button></div></div>`;
    } else if (f.type === 'icon') {
      const curKey = f.value && U.NODE_ICON_KEYS.includes(f.value) ? f.value : '';
      const curImg = f.value && !U.NODE_ICON_KEYS.includes(f.value) ? f.value : '';
      const optRows = [['', '跟随类型（使用设备类型默认图标）']]
        .concat((U.NODE_ICON_KEYS || []).map(k => [k, (U.NODE_ICON_LABELS[k] || k) + ' 图标']));
      ctrl = `<div class="icon-ctrl" data-icon-ctrl="${fn}">
        <input type="hidden" name="${fn}" value="${U.escHtml(curKey)}"/>
        <input type="hidden" name="${fn}Data" value="${U.escHtml(curImg)}"/>
        <div class="icon-line">
          <select name="${fn}Sel">${optRows.map(([v, lb]) => `<option value="${U.escHtml(v)}"${String(curKey) === String(v) && !curImg ? ' selected' : ''}>${U.escHtml(lb)}</option>`).join('')}<option value="__upload">＋ 上传图片…（按正方形裁切显示）</option></select>
          <button type="button" class="tb icon-clr" title="清除自定义图标">清除</button>
        </div>
        <div class="icon-prev-row">
          <span class="icon-prev" data-icon-prev>${curImg ? `<img src="${U.escHtml(curImg)}" alt=""/>` : (curKey ? `<span class="ic" data-ic="${curKey}"></span>` : '<span class="tip">跟随类型</span>')}</span>
          <span class="icon-prev-info">${curImg ? '已上传自定义图片（画布上按正方形显示）' : (curKey ? (U.NODE_ICON_LABELS[curKey] || curKey) + ' 图标' : '未设置：使用设备类型默认图标')}</span>
        </div>
      </div>`;
      setTimeout(() => U.fillIcons(), 0);
    } else if (f.type === 'textarea') {
      ctrl = `<textarea name="${fn}" placeholder="${U.escHtml(f.ph || '')}">${U.escHtml(f.value || '')}</textarea>`;
    } else if (f.type === 'password') {
      ctrl = `<input name="${fn}" type="password" value="${U.escHtml(f.value || '')}" placeholder="${U.escHtml(f.ph || '')}" autocomplete="off"/>`;
    } else {
      ctrl = `<input name="${fn}" type="text" value="${U.escHtml(f.value || '')}" placeholder="${U.escHtml(f.ph || '')}"/>`;
    }
    return `<div class="frow"><label>${U.escHtml(T(f.label))}${req}</label>${ctrl}${f.required ? `<div class="frow-err" data-err="${fn}"></div>` : ''}</div>`;
  }).join('');

  ov.innerHTML = `
    <div class="modal modal-form" role="dialog">
      <div class="mf-head">
        <h3>${U.escHtml(T(opts.title))}</h3>
        ${opts.sub ? `<div class="m-sub">${U.escHtml(opts.sub)}</div>` : ''}
        <button type="button" class="mf-x" data-act="cancel" title="${U.escHtml(T('关闭'))}" aria-label="${U.escHtml(T('关闭'))}">✕</button>
      </div>
      <form>
        <div class="mf-body">${rowsHtml}</div>
        <div class="m-actions">
          <button type="button" class="tb" data-act="cancel">${U.escHtml(T('取消'))}</button>
          <button type="submit" class="tb primary">${U.escHtml(T(opts.submit || '确定'))}</button>
        </div>
      </form>
    </div>`;
  root.appendChild(ov);
  // 弹窗宽度：JS 赋值（模板内联 style 在部分环境解析异常，改用属性赋值）
  if (opts.width) { const md = ov.querySelector('.modal'); if (md) md.style.width = String(opts.width) + 'px'; }
  try { window.focus(); } catch (e) {} // 确保窗口有键盘焦点（原生 confirm/对话框后可能失焦）

  const close = () => ov.remove();
  const form = ov.querySelector('form');
  // 管理口列表：增加 / 删除行
  U.$$('.mgmt-list', form).forEach(list => {
    const addRow = () => {
      const d = document.createElement('div');
      d.className = 'mgmt-row';
      d.innerHTML = '<input type="text" placeholder="例如 10.255.0.1（第一个为默认）"/><button type="button" class="tb icon mgmt-del" title="删除该管理口">✕</button>';
      d.querySelector('.mgmt-del').onclick = () => d.remove();
      list.insertBefore(d, list.querySelector('.mgmt-add'));
      d.querySelector('input').focus();
    };
    list.querySelector('.mgmt-add').onclick = addRow;
    list.querySelectorAll('.mgmt-del').forEach(b => { b.onclick = () => b.closest('.mgmt-row').remove(); });
  });
  // VLAN 接口列表（三层 SVI）：增加 / 删除行
  U.$$('.vlan-list', form).forEach(list => {
    const addRow = () => {
      const d = document.createElement('div');
      d.className = 'vlan-row';
      d.innerHTML = '<input class="vlan-id" type="text" placeholder="VLAN 编号 如 10"/><input class="vlan-ip" type="text" placeholder="IP 如 192.168.10.1"/><button type="button" class="tb icon vlan-del" title="删除该 VLAN 接口">✕</button>';
      d.querySelector('.vlan-del').onclick = () => d.remove();
      list.insertBefore(d, list.querySelector('.vlan-add'));
      d.querySelector('.vlan-id').focus();
    };
    list.querySelector('.vlan-add').onclick = addRow;
    list.querySelectorAll('.vlan-del').forEach(b => { b.onclick = () => b.closest('.vlan-row').remove(); });
  });
  // 图标字段：下拉列表选择 / 上传图片（正方形预览）/ 清除
  U.$$('.icon-ctrl', form).forEach(ctrl => {
    const keyEl = ctrl.querySelector('input[name="' + ctrl.dataset.iconCtrl + '"]');
    const dataEl = ctrl.querySelector('input[name="' + ctrl.dataset.iconCtrl + 'Data"]');
    const sel = ctrl.querySelector('select[name="' + ctrl.dataset.iconCtrl + 'Sel"]');
    const prev = ctrl.querySelector('[data-icon-prev]');
    const info = ctrl.querySelector('.icon-prev-info');
    const renderPrev = () => {
      const img = dataEl.value;
      const key = keyEl.value;
      if (img) { prev.innerHTML = `<img src="${U.escHtml(img)}" alt=""/>`; info.textContent = '已上传自定义图片（画布上按正方形显示）'; }
      else if (key) { prev.innerHTML = `<span class="ic" data-ic="${key}"></span>`; info.textContent = (U.NODE_ICON_LABELS[key] || key) + ' 图标'; }
      else { prev.innerHTML = '<span class="tip">跟随类型</span>'; info.textContent = '未设置：使用设备类型默认图标'; }
      U.fillIcons();
    };
    const pickFile = () => {
      const inp = document.createElement('input');
      inp.type = 'file';
      inp.accept = 'image/png,image/jpeg,image/gif,image/webp,image/svg+xml';
      inp.onchange = () => {
        const f = inp.files && inp.files[0];
        if (!f) return;
        if (f.size > 1024 * 1024) { toast('图片不能超过 1MB'); return; }
        const rd = new FileReader();
        rd.onload = () => {
          keyEl.value = '';
          dataEl.value = String(rd.result);
          renderPrev();
        };
        rd.readAsDataURL(f);
      };
      inp.click();
    };
    sel.addEventListener('change', () => {
      const v = sel.value;
      if (v === '__upload') { pickFile(); sel.value = keyEl.value || ''; return; }
      keyEl.value = v;
      dataEl.value = '';
      renderPrev();
    });
    ctrl.querySelector('.icon-clr').onclick = () => { keyEl.value = ''; dataEl.value = ''; sel.value = ''; renderPrev(); };
    renderPrev();
  });
  // 复选框联动：勾选时显示关联的字段（如「有VLAN接口」→ VLAN 接口列表）
  fields.forEach(f => {
    if (f.type === 'checkbox' && f.toggles) {
      const cb = form.elements[f.name];
      const ctrl = form.querySelector('[data-vlan-ctrl="' + f.toggles + '"]') || form.querySelector('[data-field="' + f.toggles + '"]')?.closest('.frow');
      const apply = () => { if (ctrl) ctrl.style.display = cb.checked ? '' : 'none'; };
      cb.addEventListener('change', apply);
      apply();
    }
  });
  const grab = () => {
    const o = {};
    fields.forEach(f => {
      if (f.type === 'mgmts') {
        const list = form.querySelector('.mgmt-list[data-field="' + f.name + '"]');
        o[f.name] = list ? [...list.querySelectorAll('.mgmt-row input')].map(i => i.value.trim()).filter(Boolean) : [];
        return;
      }
      if (f.type === 'vlans') {
        const list = form.querySelector('.vlan-list[data-field="' + f.name + '"]');
        o[f.name] = list ? [...list.querySelectorAll('.vlan-row')].map(r => ({ id: r.querySelector('.vlan-id').value.trim(), ip: r.querySelector('.vlan-ip').value.trim() })).filter(v => v.id && v.ip) : [];
        return;
      }
      if (f.type === 'checkbox') {
        const el2 = form.elements[f.name];
        if (el2) o[f.name] = el2.checked;
        return;
      }
      if (f.type === 'icon') {
        const sel = form.elements[f.name];
        const dataEl = form.elements[f.name + 'Data'];
        const img = dataEl ? dataEl.value : '';
        o[f.name] = img || (sel ? sel.value : '');
        return;
      }
      const el2 = form.elements[f.name];
      if (el2) o[f.name] = el2.value;
    });
    return o;
  };
  const submit = () => {
    const v = grab();
    let firstBad = null;
    for (const f of fields) {
      const bad = !!(f.required && f.type !== 'mgmts' && !String(v[f.name] == null ? '' : v[f.name]).trim());
      const errEl = form.querySelector('.frow-err[data-err="' + f.name + '"]');
      if (errEl) {
        errEl.textContent = bad ? '此项为必填' : '';
        errEl.classList.toggle('show', bad);
      }
      const el2 = form.elements[f.name];
      if (el2 && el2.classList) {
        el2.classList.toggle('invalid', bad);
        el2.setAttribute('aria-invalid', bad ? 'true' : 'false');
      }
      if (bad && !firstBad) firstBad = el2;
    }
    if (firstBad) { firstBad.focus(); return; }
    close();
    opts.onSubmit && opts.onSubmit(v);
  };

  // 输入即清掉该行的错误标记：避免用户改完后红框/错误文案还挂着
  form.addEventListener('input', (e) => {
    const row = e.target.closest && e.target.closest('.frow');
    if (!row) return;
    const err = row.querySelector('.frow-err');
    if (err) { err.textContent = ''; err.classList.remove('show'); }
    if (e.target.classList) { e.target.classList.remove('invalid'); e.target.removeAttribute('aria-invalid'); }
  });

  // ---- dirty 保护：误点遮罩 / Esc / 取消时，已有修改的表单先确认再丢弃 ----
  // 判定用 grab() 快照对比（打开时 vs 关闭请求时），天然覆盖管理口/VLAN/图标等动态行的增删
  const initialGrab = JSON.stringify(grab());
  const isDirty = () => { try { return JSON.stringify(grab()) !== initialGrab; } catch (e) { return false; } };
  const closeGuarded = () => {
    if (!isDirty()) { ov.remove(); return; }
    confirmBox('表单已有修改，关闭后将丢失。仍要关闭？').then(ok => { if (ok && document.body.contains(ov)) ov.remove(); });
  };

  ov.addEventListener('pointerdown', (e) => { if (e.target === ov) closeGuarded(); });
  // 头部 ✕ 与底部「取消」同 data-act：querySelectorAll 全量绑定（单取第一个会让底部按钮失效）
  ov.querySelectorAll('[data-act=cancel]').forEach(b => b.addEventListener('click', closeGuarded));
  form.addEventListener('submit', (e) => { e.preventDefault(); submit(); });
  ov.addEventListener('keydown', (e) => {
    if (e.key === 'Escape') { e.stopPropagation(); closeGuarded(); }
  });
  const first = [...form.querySelectorAll('input:not([type=hidden]), select, textarea')].find(el => el.getClientRects().length);
  // 弹窗动画（rise .2s）完成后再聚焦，避免个别环境下动画期间聚焦被重置
  if (first) setTimeout(() => { if (document.body.contains(ov)) first.focus(); }, 250);
}

function toast(msg, type) {
  // 堆叠队列（最多 3 条同时显示、各自计时淡出）：此前单元素复用，第二条提示直接覆盖第一条，
  // 批量操作后只看得到最后一条。最新一条携带 id=toastTmp（兼容既有锚点/断言语义）
  const KIND = { ok: 'ok', success: 'ok', warn: 'warn', warning: 'warn', error: 'error', danger: 'error', info: 'info' };
  const ICON = { ok: 'ok', success: 'ok', warn: 'warn', warning: 'warn', error: 'close', danger: 'warn', info: 'info' };
  const kind = type && KIND[type] ? KIND[type] : '';
  let stack = document.getElementById('toastStack');
  if (!stack) {
    stack = document.createElement('div');
    stack.id = 'toastStack';
    stack.setAttribute('role', 'status');
    stack.setAttribute('aria-live', 'polite');
    document.body.appendChild(stack);
  }
  if (stack.children.length >= 3) { const oldest = stack.firstElementChild; if (oldest) oldest.remove(); } // 超限丢最旧
  const t = document.createElement('div');
  t.className = 'toast-item' + (kind ? ' toast-' + kind : '');
  t.innerHTML = (kind ? '<i class="ic" data-ic="' + ICON[type] + '"></i>' : '') + '<span>' + U.escHtml(T(msg)) + '</span>';
  const prev = document.getElementById('toastTmp');
  if (prev) prev.removeAttribute('id');
  t.id = 'toastTmp';
  stack.appendChild(t);
  U.fillIcons();
  requestAnimationFrame(() => { t.classList.add('show'); });
  t._h = setTimeout(() => {
    t.classList.remove('show');
    setTimeout(() => { if (t.parentNode) t.remove(); }, 350);
  }, 3200);
}

/* ================= 应用内确认框（替代原生 confirm，避免 Electron 原生对话框后的焦点问题） ================= */
function confirmBox(message) {
  return new Promise((resolve) => {
    const root = $('#modalRoot');
    const ov = document.createElement('div');
    ov.className = 'overlay';
    ov.innerHTML = `
      <div class="modal" role="dialog" style="width:380px">
        <h3>请确认</h3>
        <div class="m-sub">${U.escHtml(message)}</div>
        <div class="m-actions">
          <button type="button" class="tb" data-act="no">取消</button>
          <button type="button" class="tb primary" data-act="yes">确定</button>
        </div>
      </div>`;
    root.appendChild(ov);
    ov.tabIndex = -1; ov.focus();
    const close = (val) => { ov.remove(); resolve(val); };
    ov.addEventListener('pointerdown', (e) => { if (e.target === ov) close(false); });
    ov.querySelector('[data-act=no]').onclick = () => close(false);
    ov.querySelector('[data-act=yes]').onclick = () => close(true);
    ov.addEventListener('keydown', (e) => { if (e.key === 'Escape') { e.stopPropagation(); close(false); } });
  });
}

/* ================= 右键菜单 ================= */
/* 恢复自适应尺寸：清除手动缩放标志，按名称/管理地址重算宽高（中心保持不变） */
function resetNodeSize(id) {
  const n = state.nodes.find(x => x.id === id);
  if (!n) return;
  pushUndo();
  const nw = U.nodeWidthForName(n.name), nh = U.nodeHeightFor(n);
  n.x -= (nw - n.w) / 2; n.y -= (nh - n.h) / 2;
  n.w = nw; n.h = nh; n.sized = false;
  renderer.setData(state.nodes, state.links, state.texts, state.regions);
  // setData 清空选中：恢复选中（与批量编辑同口径），否则后续 Delete/详情卡片作用于错误目标
  renderer.selIds = new Set([id]);
  renderer.sel = { kind: 'node', id };
  renderer._syncSelClass();
  state.sel = { kind: 'node', id };
  refreshAll(); saveGraph();
  toast(`已恢复「${n.name}」自适应尺寸`);
}

function openCtx(e, kind, id) {
  closeDrop();
  const menu = $('#ctx');
  let items = [];
  if (kind === 'node') {
    const n = state.nodes.find(x => x.id === id);
    items = [
      { ic: 'edit', label: '编辑设备…', act: () => editNode(id) },
      { ic: 'locate', label: '定位到视图', act: () => { select('node', id); centerOn('node', id); } },
      { ic: 'terminal', label: 'Web Shell（SSH/Telnet）…', act: () => openWebShell(id) },
      { ic: 'search', label: '采集邻居表（SSH）…', act: () => openNeighborImport('', id) },
      { ic: 'pulse', label: '设备监控（静默采集）…', act: () => openMonitorConfig(id) },
      { ic: 'clock', label: '告警静默 1 小时', act: () => muteAlertsFor(id) },
      { ic: 'web', label: '打开设备管理页面', act: () => openDeviceWeb(id) },
      { ic: 'shield', label: '故障影响分析…', act: () => openImpactAnalysis('node', id) },
      { ic: 'layers', label: n && n.plan ? '取消规划标记' : '标记为规划中', act: () => togglePlan('node', id) },
      { sep: true },
      { ic: 'trash', label: '删除设备及连线', danger: true, act: () => deleteNode(id) }
    ];
    // 手动缩放过的节点提供退出途径：清标志并按名称/管理地址重算宽高
    if (n && n.sized) items.splice(2, 0, { ic: 'fit', label: '恢复自适应尺寸', act: () => resetNodeSize(id) });
    if (n) items.unshift({ head: `${n.name}（${U.getType(n.type).label}）` });
  } else if (kind === 'link') {
    const l = state.links.find(x => x.id === id);
    const na = l ? state.nodes.find(n => n.id === l.a) : null;
    const nb = l ? state.nodes.find(n => n.id === l.b) : null;
    const isDown = state.downLinks.has(id);
    items = [
      { ic: 'edit', label: '编辑连线…', act: () => editLink(id) },
      { ic: isDown ? 'undo' : 'shield', label: isDown ? '恢复链路（解除故障）' : '标记链路故障（模拟断链）', act: () => toggleLinkDown(id) },
      { ic: 'shield', label: '故障影响分析…', act: () => openImpactAnalysis('link', id) },
      { ic: 'layers', label: l && l.plan ? '取消规划标记' : '标记为规划中', act: () => togglePlan('link', id) },
      { ic: 'link', label: l && l.agg ? '取消聚合标记' : '与平行链路组成聚合组…', act: () => {
        if (l && l.agg) { batchLinkAgg([id]); return; }
        const keyOf = (x) => x.a < x.b ? x.a + '|' + x.b : x.b + '|' + x.a;
        const peers = state.links.filter(x => keyOf(x) === keyOf(l));
        batchLinkAgg(peers.map(x => x.id));
      } },
      { sep: true },
      { ic: 'trash', label: '删除连线', danger: true, act: () => deleteLink(id) }
    ];
    if (na && nb) items.unshift({ head: `${na.name} ⇄ ${nb.name}${isDown ? '（故障）' : ''}` });
  } else if (kind === 'text') {
    const t = state.texts.find(x => x.id === id);
    items = [
      { ic: 'edit', label: '编辑文本框…', act: () => editText(id) },
      { sep: true },
      { ic: 'trash', label: '删除文本框', danger: true, act: () => deleteText(id) }
    ];
    if (t) items.unshift({ head: (t.text || '').split('\n')[0].slice(0, 20) || '文本框' });
  } else if (kind === 'region') {
    const r = state.regions.find(x => x.id === id);
    const w = renderer.toWorld(e.clientX, e.clientY);
    items = [
      { ic: 'node', label: '在此添加设备', act: () => { setMode('normal'); addNodeAt(w.x, w.y); } },
      { ic: 'edit', label: '在此添加文本框', act: () => { setMode('normal'); addTextAt(w.x, w.y); } },
      { sep: true },
      { ic: 'edit', label: '编辑区域…', act: () => editRegion(id) },
      { ic: 'trash', label: '删除区域（框内设备保留）', danger: true, act: () => {
        pushUndo();
        state.regions = state.regions.filter(x => x.id !== id);
        renderer.setData(state.nodes, state.links, state.texts, state.regions);
        refreshAll(); saveGraph();
        toast('已删除区域「' + (r ? r.name : '') + '」（框内设备保留在画布）');
      } }
    ];
    if (r) items.unshift({ head: `区域：${r.name}` });
  } else {
    items = [
      { ic: 'node', label: '在此添加设备', act: () => { const w = renderer.toWorld(e.clientX, e.clientY); setMode('normal'); addNodeAt(w.x, w.y); } },
      { ic: 'edit', label: '在此添加文本框', act: () => { const w = renderer.toWorld(e.clientX, e.clientY); setMode('normal'); addTextAt(w.x, w.y); } },
      { ic: 'layers', label: '在此添加区域…', act: () => { const w = renderer.toWorld(e.clientX, e.clientY); setMode('normal'); addRegionAt(w.x, w.y); } },
      { ic: 'link', label: '添加连线…', act: () => setMode('link') },
      { sep: true },
      { ic: 'layout', label: '自动布局', act: () => autoLayout() },
      { ic: 'fit', label: '适应视图', act: () => renderer.fit() },
      { sep: true },
      { ic: 'upload', label: '导入表格…', act: () => $('#fileInput').click() }
    ];
  }
  menu.innerHTML = items.map(it => {
    if (it.sep) return '<div style="height:1px;background:var(--border);margin:4px 8px" role="separator"></div>';
    if (it.head) return `<div style="padding:5px 10px 3px;font-size:11px;color:var(--muted);font-weight:600">${U.escHtml(it.head)}</div>`;
    return `<button class="ci ${it.danger ? 'danger' : ''}" role="menuitem"><i class="ic" data-ic="${it.ic}"></i>${U.escHtml(T(it.label))}</button>`;
  }).join('');
  U.fillIcons();
  menu.classList.remove('hidden');
  menu.setAttribute('role', 'menu');
  const mw = menu.offsetWidth, mh = menu.offsetHeight;
  menu.style.left = Math.min(e.clientX, innerWidth - mw - 8) + 'px';
  menu.style.top = Math.min(e.clientY, innerHeight - mh - 8) + 'px';
  // 按钮与 items 一一绑定（items 含 head/分隔符占位项，不能用索引对应）
  const btns = menu.querySelectorAll('.ci');
  let bi = 0;
  for (const it of items) {
    if (it.sep || it.head) continue;
    btns[bi].addEventListener('click', () => { closeCtx(); it.act && it.act(); });
    bi++;
  }
  // 键盘可达：打开后首项聚焦，↑/↓ 在菜单项间移动（Enter/空格触发由按钮原生聚焦行为完成）。
  // stopPropagation 必须有：否则 ↑/↓ 冒泡到 document 的画布快捷键，菜单导航与节点微调同时发生
  if (btns.length) btns[0].focus();
  menu.onkeydown = (ev) => {
    if (ev.key !== 'ArrowDown' && ev.key !== 'ArrowUp') return;
    ev.preventDefault();
    ev.stopPropagation();
    const cur = menu.querySelector('.ci:focus');
    let idx = cur ? [...btns].indexOf(cur) : -1;
    idx = ev.key === 'ArrowDown' ? (idx + 1) % btns.length : (idx - 1 + btns.length) % btns.length;
    btns[idx].focus();
  };
}
function closeCtx() { $('#ctx').classList.add('hidden'); }

/* ================= 悬停提示 ================= */
let tooltipTimer = null;
function showTooltip(e, kind, id) {
  clearTimeout(tooltipTimer);
  if (kind === 'node') {
    const n = state.nodes.find(x => x.id === id);
    if (!n) return;
    const t = U.getType(n.type);
    const links = state.links.filter(l => l.a === id || l.b === id);
    const html = `<div class="tt-t">${U.escHtml(n.name)}</div>
      <div class="tt-r">类型：${U.escHtml(t.label)} · 连线 ${links.length} 条</div>
      ${U.nodeMgmts(n).length ? `<div class="tt-r">管理地址：${U.escHtml(U.nodeMgmts(n).join('、'))}</div>` : ''}
      ${n.web ? `<div class="tt-r">管理Web页：${U.escHtml(n.web)}</div>` : ''}
      ${n.note ? `<div class="tt-r">备注：${U.escHtml(n.note)}</div>` : ''}
      ${state.monitorStatus[id] ? `<div class="tt-r">后台监控：${U.escHtml(state.monitorStatus[id].text || state.monitorStatus[id].state)}</div>` : ''}`;
    posTooltip(e, html);
  } else if (kind === 'link') {
    const l = state.links.find(x => x.id === id);
    if (!l) return;
    const na = state.nodes.find(n => n.id === l.a), nb = state.nodes.find(n => n.id === l.b);
    const row = (ifn, ip) => `<div class="tt-r">${U.escHtml(ifn || '—')} ${U.escHtml(ip || '')}</div>`;
    const html = `<div class="tt-t">${U.escHtml(na ? na.name : '?')} ⇄ ${U.escHtml(nb ? nb.name : '?')}</div>
      ${row(l.aIf, l.aIp)}${row(l.bIf, l.bIp)}
      ${l.agg ? `<div class="tt-r">链路聚合：${U.escHtml(l.agg)}</div>` : ''}
      ${l.bw ? `<div class="tt-r">带宽：${U.escHtml(U.formatBw(l.bw))}</div>` : ''}
      ${l.note ? `<div class="tt-r">备注：${U.escHtml(l.note)}</div>` : ''}
      ${state.downLinks.has(l.id) ? '<div class="tt-r" style="color:var(--danger)">故障：已标记断链（路径分析将绕行）</div>' : ''}`;
    posTooltip(e, html);
  }
}
function posTooltip(e, html) {
  const t = $('#tooltip');
  t.innerHTML = html;
  t.classList.remove('hidden');
  const r = t.getBoundingClientRect();
  let x = e.clientX + 14, y = e.clientY + 14;
  if (x + r.width > innerWidth - 8) x = e.clientX - r.width - 10;
  if (y + r.height > innerHeight - 8) y = e.clientY - r.height - 10;
  t.style.left = x + 'px';
  t.style.top = y + 'px';
}
function hideTooltip() {
  clearTimeout(tooltipTimer);
  tooltipTimer = setTimeout(() => $('#tooltip').classList.add('hidden'), 120);
}

/* ================= 选中详情卡片 ================= */
function renderSelCard() {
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

/* ================= 面板 ================= */
function refreshAll() {
  updateStats();
  refreshPanel();
  updateLegend();
  // 拓扑重建（setData）会重建连线元素，这里按监测结论重新上色（状态未变时渲染层内部跳过重绘）
  syncLinkMonOverlay();
  $('#empty').classList.toggle('hidden', state.blank || state.nodes.length > 0);
  $('#zoomCtl').classList.toggle('hidden', state.nodes.length === 0);
}

function updateStats() {
  $('#statGraph').innerHTML = `${U.escHtml(T('设备'))} <b>${state.nodes.length}</b> · ${U.escHtml(T('连线'))} <b>${state.links.length}</b>`;
  $('#cntNodes').textContent = state.nodes.length;
  $('#cntLinks').textContent = state.links.length;
}

/* 侧栏列表内容签名：点选/拖拽结束等高频 refreshPanel 调用里，签名没变说明列表内容相同
 * （含监控/链路徽标状态），此时只同步选中态 class、不重建 DOM——数千设备时点一下画布
 * 不再触发整个侧栏重排。签名是 O(节点/链路) 的字符串拼接，远轻于重建列表。 */
let _panelSig = '';
function panelSigOf(q) {
  const mon = Object.keys(state.monitorStatus).map(k => k + '\x03' + (state.monitorStatus[k] && state.monitorStatus[k].state || '')).join('\x04');
  const lnk = linkTasks().filter(t => t.enabled).map(t => t.id).join(',');
  if (state.tab === 'nodes') {
    return 'N\x01' + q + '\x02' + state.nodes.map(n => n.id + '\x03' + n.name + '\x03' + (n.note || '') + '\x03' + (n.type || '')).join('\x04') + '\x05' + mon + '\x06' + lnk;
  }
  return 'L\x01' + q + '\x02' + state.links.map(l => l.id + '\x03' + (l.aIf || '') + '\x03' + (l.bIf || '') + '\x03' + (l.aIp || '') + '\x03' + (l.bIp || '') + '\x03' + (l.bw || '')).join('\x04') + '\x05' + mon;
}
function refreshPanel() {
  scheduleAlertTopology();   // 拓扑/监控配置变化后重推邻接表（防抖 + 去重，供主进程归并上游失联告警）
  const wrap = $('#listWrap');
  const q = state.search.trim().toLowerCase();
  const sig = panelSigOf(q);
  if (sig === _panelSig) {
    // 内容未变：只同步选中态（select/拖拽结束路径），不重建列表 DOM
    const selKey = (state.sel.kind === 'node' || state.sel.kind === 'link') ? state.sel.kind + ':' + state.sel.id : '';
    $$('.pitem', wrap).forEach(it => {
      it.classList.toggle('sel', !!selKey && it.getAttribute('data-kind') + ':' + it.getAttribute('data-id') === selKey);
    });
    return;
  }
  _panelSig = sig;
  if (state.tab === 'nodes') {
    // 度数索引一次建好：逐节点对全量链路 filter 是 O(节点×链路)，数千节点大图上一次刷新即数千万次比较
    const linkCnt = new Map();
    for (const l of state.links) {
      linkCnt.set(l.a, (linkCnt.get(l.a) || 0) + 1);
      linkCnt.set(l.b, (linkCnt.get(l.b) || 0) + 1);
    }
    const list = state.nodes
      .filter(n => !q || String(n.name || '').toLowerCase().includes(q) || String(n.note || '').toLowerCase().includes(q))
      .sort((a, b) => String(a.name || '').localeCompare(String(b.name || ''), 'zh'));
    if (!list.length) {
      wrap.innerHTML = `<div class="list-empty">${state.nodes.length ? '无匹配设备' : '暂无设备，可新建空白画布或添加设备'}</div>`;
      return;
    }
    wrap.innerHTML = list.map(n => {
      const t = U.getType(n.type);
      const cnt = linkCnt.get(n.id) || 0;
      return `<div class="pitem ${state.sel.kind === 'node' && state.sel.id === n.id ? 'sel' : ''}" data-kind="node" data-id="${n.id}">
        <span class="dot" style="background:${t.c1}"></span>
        <span class="nm">${U.escHtml(n.name)}<span class="sub">${U.escHtml(t.label)}${n.note ? ' · ' + U.escHtml(n.note) : ''}</span></span>
        ${monitorBadgeHtml(n.id)}
        ${linkBadgeHtml(n.id)}
        <span class="cnt2">${cnt} 线</span>
      </div>`;
    }).join('');
  } else {
    // 端点索引一次建好：逐链路两次 find 是 O(链路×节点)
    const nodeById = new Map(state.nodes.map(n => [n.id, n]));
    const list = state.links
      .map(l => {
        const a = nodeById.get(l.a), b = nodeById.get(l.b);
        return { l, a, b };
      })
      .filter(({ l, a, b }) => {
        if (!q) return true;
        return [a && a.name, b && b.name, l.aIf, l.bIf, l.aIp, l.bIp].some(v => v && v.toLowerCase().includes(q));
      });
    if (!list.length) {
      wrap.innerHTML = `<div class="list-empty">${state.links.length ? '无匹配连线' : '暂无连线'}</div>`;
      return;
    }
    wrap.innerHTML = list.map(({ l, a, b }) => `
      <div class="pitem ${state.sel.kind === 'link' && state.sel.id === l.id ? 'sel' : ''}" data-kind="link" data-id="${l.id}">
        <span class="dot" style="background:#64748b"></span>
        <span class="nm">${U.escHtml(a ? a.name : '?')} ⇄ ${U.escHtml(b ? b.name : '?')}
          <span class="sub">${U.escHtml(l.aIf || '')} ${U.escHtml(l.aIp || '')} ⇄ ${U.escHtml(l.bIf || '')} ${U.escHtml(l.bIp || '')}</span>
        </span>
        ${l.bw ? `<span class="ifc">${U.escHtml(U.formatBw(l.bw))}</span>` : ''}
      </div>`).join('');
  }
  $$('.pitem', wrap).forEach(it => {
    it.addEventListener('click', () => {
      const kind = it.getAttribute('data-kind'), id = it.getAttribute('data-id');
      select(kind, id, { center: true });
    });
    // 右键：在面板项上直接打开与画布一致的编辑菜单（设备/连线）
    it.addEventListener('contextmenu', (e) => {
      e.preventDefault();
      e.stopPropagation();
      const kind = it.getAttribute('data-kind'), id = it.getAttribute('data-id');
      select(kind, id);
      openCtx(e, kind, id);
    });
    // 双击：直接编辑设备 / 连线
    it.addEventListener('dblclick', () => {
      const kind = it.getAttribute('data-kind'), id = it.getAttribute('data-id');
      if (kind === 'node') editNode(id);
      else if (kind === 'link') editLink(id);
    });
  });
}

function updateLegend() {
  const typeHtml = U.typeList().map(t => {
    const c = U.getType(t.key);
    return `<span class="lg" title="${U.escHtml(t.label)}"><i style="background:${c.c1}"></i>${U.escHtml(t.label)}</span>`;
  }).join('');
  // 带宽图例：颜色标识带宽大小（图上不显示带宽文字）
  const bwSet = new Map();
  for (const l of state.links) { const n = U.normalizeBw(l.bw); if (n && !bwSet.has(n)) bwSet.set(n, U.bwColor(n)); }
  const bwHtml = bwSet.size ? [...bwSet.entries()].sort((a, b) => b[0] - a[0])
    .map(([n, c]) => `<span class="lg bw" title="带宽 ${U.formatBw(n)}"><i style="background:${c}"></i>${U.formatBw(n)}</span>`).join('') : '';
  // 故障图例
  const faultHtml = state.downLinks.size
    ? `<span class="lg fault" title="已标记故障的链路（模拟断链）"><i></i>故障 ${state.downLinks.size}</span>` : '';
  // 推断链路图例：SNMP 转发表推断出来的链路（虚线），与实测 LLDP/CDP 链路区分
  const infCount = state.links.filter(l => l && l.inferred).length;
  const inferredHtml = infCount
    ? `<span class="lg" title="由 SNMP 网桥转发表推断出来的链路（非实测 LLDP/CDP），画布上以虚线显示"><i style="border-top:2px dashed var(--link-c);height:0"></i>推断 ${infCount}</span>` : '';
  // 子网分组图例（显示子网分组时展示配色）
  let subnetHtml = '';
  if (state.showSubnets) {
    const groups = U.subnetGroups(state.nodes, state.links, state.subnetNames);
    subnetHtml = groups.map(g =>
      `<span class="lg subnet" title="${U.escHtml(g.cidr)}"><i style="border-color:${g.color};color:${g.color}"></i>${U.escHtml(g.name)}</span>`
    ).join('');
  }
  // 规划态图例：标记为「规划中」的设备/链路（琥珀色虚线）
  const planCount = state.nodes.filter(n => n && n.plan).length + state.links.filter(l => l && l.plan).length;
  const planHtml = planCount
    ? '<span class="lg" title="标记为规划中（尚未实施 / 待核对），画布以琥珀色虚线显示"><i style="border-top:2px dashed #f59e0b;height:0"></i>规划 ' + planCount + '</span>' : '';
  const parts = [typeHtml, bwHtml, faultHtml, inferredHtml, planHtml, subnetHtml].filter(Boolean);
  $('#legend').innerHTML = parts.map((p, i) => i ? '<span class="lg-sep"></span>' + p : p).join('');
}

/* ================= 持久化（刷新自动恢复） ================= */
const GRAPH_KEY = 'nettopo.graph';
const VIEW_KEY = 'nettopo.view';

/** 视图（pan/zoom）单独轻量持久化：平移/缩放高频发生，若随 saveGraph 落盘，
 *  每次手势结束都要把整图（大规模时 MB 级）重新序列化——独立键只写几十字节。
 *  恢复时（restoreGraph）ts 较新者胜；图数据落盘时也会带上当时的 pan/zoom 作旧版兼容 */
function saveView() {
  if (saveView._dt) return;
  saveView._dt = setTimeout(() => {
    saveView._dt = null;
    try { localStorage.setItem(VIEW_KEY, JSON.stringify({ pan: { x: renderer.pan.x, y: renderer.pan.y }, zoom: renderer.zoom, ts: Date.now() })); } catch (e) { /* 视图丢失可接受 */ }
  }, 250);
}

function saveGraph() {
  // 落盘防抖：大工程（多页 + MB 级底图）的同步 stringify 可达数十 ms，拖拽结束/连续编辑
  // 高频触发时合并为一次；关窗/刷新前由 flush 同步兜底（延迟读的仍是当时的最新 state）
  if (saveGraph._dt) return;
  saveGraph._dt = setTimeout(() => { saveGraph._dt = null; saveGraph.flush(); }, 400);
}
saveGraph.flush = () => {
  if (saveGraph._dt) { clearTimeout(saveGraph._dt); saveGraph._dt = null; }
  try {
    sheetStash(); // 多页数据保持最新
    localStorage.setItem(GRAPH_KEY, JSON.stringify({
      nodes: state.nodes,
      links: state.links,
      texts: state.texts,
      regions: state.regions,
      // 底图必须落盘：单图纸工程没有 sheets，缺这一项刷新后底图就永久消失；
      // 多图纸工程另有 sheets[i].underlay 一份（本项与活动页保持一致）
      underlay: state.underlay,
      pan: renderer.pan,
      zoom: renderer.zoom,
      // 活动页在 sheets 里的 nodes/links/texts/regions 用占位数组：顶层已是同一份数据的本体，
      // 原样写入会把整页数据序列化两遍（千节点级多页工程单次落盘多出约一倍字节）；
      // restoreGraph 恢复时会把顶层活动数据回填到活动页（act.nodes = state.nodes），语义等价
      sheets: state.sheets.map((sp, i) => i === state.sheetIdx
        ? Object.assign({}, sp, { nodes: [], links: [], texts: [], regions: [] })
        : sp),
      sheetIdx: state.sheetIdx,
      sheetSeq: state.sheetSeq,
      orthoLinks: state.orthoLinks,
      showLabels: state.showLabels,
      hideTerminals: state.hideTerminals,
      showSubnets: state.showSubnets,
      subnetNames: state.subnetNames,
      downLinks: [...state.downLinks],
      ts: Date.now()
    }));
    saveGraph._quotaWarned = false;   // 成功后复位，下次再超限还能提醒
  } catch (e) {
    // 配额超限（QuotaExceededError）：底图/自定义类型图片很容易把 localStorage 撑爆。
    // 此前静默忽略，后果是**整个自动保存（含节点编辑）永久失效且用户毫无察觉**——
    // 这里如实提示一次并引导改用工程文件/自动备份（不重复刷屏）。
    const name = String((e && e.name) || '');
    const quota = name === 'QuotaExceededError' || name === 'NS_ERROR_DOM_QUOTA_REACHED' || (e && e.code === 22);
    if (quota && !saveGraph._quotaWarned) {
      saveGraph._quotaWarned = true;
      try { toast('本机存储已满，自动保存失败：请「保存工程」到文件备份，并精简底图或自定义类型图片'); } catch (e2) { /* ignore */ }
    }
  }
};
// 防抖窗口内关闭/刷新页面：同步落盘兜底（pagehide 兜 Electron 隐藏卸载，beforeunload 兜常规刷新）
window.addEventListener('beforeunload', () => { try { saveGraph.flush(); } catch (e) { /* ignore */ } });
window.addEventListener('pagehide', () => { try { saveGraph.flush(); } catch (e) { /* ignore */ } });

/** 视图参数归一（工程文件 / 本地存储 / 图纸页都可能带非数字 pan·zoom——旧版本或被手改）：
 *  直接交给 renderer.setView 时 clamp 对非数字返回 NaN → transform 失效、toWorld() 全 NaN，
 *  之后一次拖动就把节点坐标写成 NaN、落盘为 null，刷新后设备跳到原点。
 *  返回 null 表示不可用，调用方回落 fit()。 */
function normView(pan, zoom) {
  const z = Number(zoom);
  if (!Number.isFinite(z) || z <= 0) return null;
  const x = Number(pan && pan.x), y = Number(pan && pan.y);
  if (!Number.isFinite(x) || !Number.isFinite(y)) return null;
  return { pan: { x, y }, zoom: z };
}

function restoreGraph() {
  try {
    const raw = localStorage.getItem(GRAPH_KEY);
    if (!raw) return false;
    const d = JSON.parse(raw);
    // 视图合并：nettopo.view 是平移/缩放的轻量独立键（saveView），比图数据新则以它为准
    try {
      const v = JSON.parse(localStorage.getItem(VIEW_KEY) || 'null');
      const vz = Number(v && v.zoom);
      if (v && v.pan && Number.isFinite(vz) && vz > 0 && Number.isFinite(Number(v.pan.x)) && Number.isFinite(Number(v.pan.y))
        && (!d.ts || Number(v.ts) >= d.ts)) { d.pan = v.pan; d.zoom = vz; }
    } catch (e) { /* 视图键损坏则用图数据自带的 pan/zoom */ }
    // 顶层 nodes 是「当前活动页」本体（可为空数组），其他页数据只在 sheets 里：
    // 活动页为空但其他页有数据时必须照常恢复——否则 state.sheets 保持 []，刷新后的第一次
    // saveGraph（滚轮缩放的 500ms 节流保存即触发）会以空 sheets 覆盖 localStorage，他页数据永久丢失
    const hasSheetData = Array.isArray(d.sheets) && d.sheets.some(sp => sp && Array.isArray(sp.nodes) && sp.nodes.length);
    const hasTopData = Array.isArray(d.nodes) && d.nodes.length;
    if (!hasTopData && !hasSheetData) return false;
    if (!Array.isArray(d.nodes)) d.nodes = [];
    if (!Array.isArray(d.links)) d.links = [];
    if (!Array.isArray(d.texts)) d.texts = [];
    const cleaned = U.sanitizeGraph(d.nodes, d.links, d.texts);
    state.nodes = cleaned.nodes;
    state.links = cleaned.links;
    state.texts = cleaned.texts;
    state.regions = U.sanitizeRegions(d.regions);
    // 底图的最终取值在多图纸分支之后确定（活动页的 sheets[i].underlay 优先，单图纸取顶层）；
    // 这里先留 null，避免沿用上一次会话的残留值
    state.underlay = null;
    U.seedCounters(state.nodes, state.links, state.texts, state.regions); // 避免新 ID 与恢复节点/文本框冲突
    state.sel = { kind: null, id: null };
    state.undoStack = []; // 初始状态无需撤销
    state.redoStack = [];
    if (typeof d.showLabels === 'boolean') state.showLabels = d.showLabels;
    if (typeof d.hideTerminals === 'boolean') state.hideTerminals = d.hideTerminals;
    if (typeof d.showSubnets === 'boolean') state.showSubnets = d.showSubnets;
    if (typeof d.orthoLinks === 'boolean') state.orthoLinks = d.orthoLinks;
    renderer.orthoLinks = state.orthoLinks;
    if (d.subnetNames && typeof d.subnetNames === 'object') state.subnetNames = U.sanitizeSubnetNames(d.subnetNames);
    state.downLinks = new Set(Array.isArray(d.downLinks) ? d.downLinks : []);
    // 多图纸恢复：各页分别 sanitize 并推进 id 计数器；当前页使用顶层已 sanitize 数据
    state.sheets = []; state.sheetIdx = 0; state.sheetSeq = 0;
    if (Array.isArray(d.sheets) && d.sheets.length) {
      d.sheets.forEach((sp, i) => {
        if (!sp || typeof sp !== 'object') return;
        const c = U.sanitizeGraph(sp.nodes, sp.links, sp.texts);
        const sheet = {
          id: (typeof sp.id === 'string' && /^[A-Za-z0-9_-]{1,32}$/.test(sp.id)) ? sp.id : ('p' + (++state.sheetSeq)),
          name: typeof sp.name === 'string' ? sp.name.trim().slice(0, 64) : ('页面 ' + (state.sheets.length + 1)),
          nodes: c.nodes, links: c.links, texts: c.texts,
          regions: U.sanitizeRegions(sp.regions),
          underlay: U.sanitizeUnderlay(sp.underlay),
          pan: (sp.pan && typeof sp.pan === 'object') ? { x: Number(sp.pan.x) || 0, y: Number(sp.pan.y) || 0 } : null,
          zoom: Number(sp.zoom) || null
        };
        U.seedCounters(sheet.nodes, sheet.links, sheet.texts, sheet.regions);
        state.sheets.push(sheet);
        const pid = /^p(\d+)$/.exec(sheet.id);
        if (pid) state.sheetSeq = Math.max(state.sheetSeq, parseInt(pid[1], 10) || 0);
      });
      state.sheetIdx = Math.min(Math.max(0, parseInt(d.sheetIdx, 10) || 0), state.sheets.length - 1);
      const act = state.sheets[state.sheetIdx];
      act.nodes = state.nodes; act.links = state.links; act.texts = state.texts;
      act.regions = state.regions;
      // 底图取活动页那一份（多图纸各页独立；写回活动页与 switchSheet 同口径）
      state.underlay = U.sanitizeUnderlay(act.underlay);
      act.underlay = state.underlay;
      refreshSheets(); // 页签栏须随 sheets 重建：启动序列的 refreshSheets 先于 restoreGraph 执行，此刻 sheets 仍为空——不补则刷新后页签栏隐藏、他页不可达（与 applyProjectData 同口径）
    } else {
      state.underlay = U.sanitizeUnderlay(d.underlay);   // 单图纸：取顶层（saveGraph 已写入）
    }
    renderer.showLabels = state.showLabels;
    renderer.hideTerminals = state.hideTerminals;
    renderer.showSubnets = state.showSubnets;
    renderer.subnetNames = state.subnetNames;
    renderer.setDownLinks(state.downLinks);
    renderer.setData(state.nodes, state.links, state.texts, state.regions);
    const vwr = normView(d.pan, d.zoom);
    if (vwr) renderer.setView(vwr.pan, vwr.zoom);
    else renderer.fit();
    applyUnderlay();   // 恢复后必须显式绘制底图：渲染层只认 applyUnderlay 下发的对象
    updateUndoBtns();
    refreshAll();
    // 恢复持久化的链路监测任务（保存时已剥离凭据，凭据在启动载荷时按 credMode/credId 现解析）——
    // 此前只存不读，重启后任务静默丢失（见 saveLinkTasks/commitLinkTasks 的落盘口径）
    const savedLinkTasks = loadLinkTasks();
    if (savedLinkTasks.length) state.linkTasks = savedLinkTasks;
    // 先解密加载持久化的监控配置，再对齐主进程状态并自启动已启用的监控
    loadMonitorCfg().then((saved) => {
      if (saved && typeof saved === 'object' && Object.keys(saved).length) state.monitorCfg = saved;
      syncMonitorStatus();  // 对齐主进程监控运行状态
      reconcileMonitors(); // 自启动已启用的监控
      reconcileLinkMon();  // 自启动链路连通性监测（任务持久化在 localStorage，不含凭据）
      protoWatchStart();   // 自启动三层邻居持续监控（配置持久化在 localStorage，凭据按 credId 现解析）
    }).catch(() => { syncMonitorStatus(); reconcileMonitors(); reconcileLinkMon(); protoWatchStart(); });
    return true;
  } catch (e) { return false; }
}

/* ================= 主题 ================= */
function setPanelOff(off, persist, fit) {
  const was = document.body.classList.contains('panel-off');
  document.body.classList.toggle('panel-off', !!off);
  const el = $('#btnPanel');
  if (el) el.title = off ? '展开面板' : '收起面板';
  if (persist) { try { localStorage.setItem('nettopo.panelUser', '1'); } catch (e) { /* ignore */ } }
  if (fit && was !== !!off && !off) renderer.fit(); // 手动展开后画布宽度变化，重新适应视图
}
function togglePanel() { setPanelOff(!document.body.classList.contains('panel-off'), true, true); }
/* 最小窗口（1024~1099）默认收起侧栏，把宽度让给画布；用户手动切换过则尊重用户选择 */
function initResponsivePanel() {
  const mq = window.matchMedia('(max-width: 1099px)');
  const apply = () => {
    if (lsGet('nettopo.panelUser', '')) return;
    setPanelOff(mq.matches, false, false);
  };
  apply();
  if (mq.addEventListener) mq.addEventListener('change', apply);
}
function applyTheme() {
  document.documentElement.setAttribute('data-theme', state.theme);
  $('#btnTheme').innerHTML = `<i class="ic" data-ic="${state.theme === 'dark' ? 'sun' : 'moon'}"></i>`;
  U.fillIcons();
  renderer.update();
}
function toggleTheme() {
  state.theme = state.theme === 'dark' ? 'light' : 'dark';
  lsSet('nettopo.theme', state.theme);
  applyTheme();
}

/* 界面缩放：桌面版走 Electron 的 webContents zoom（原生缩放，弹窗/坐标都正确）。
 * 浏览器路径不启用：CSS zoom 会让 fixed 遮罩与 vh 尺寸失真，宁可明确提示桌面版专属。 */
function applyUiZoom(z, persist) {
  const v = Math.min(1.5, Math.max(0.8, Number(z) || 1));
  if (!(window.topoUI && window.topoUI.setZoom)) {
    state.uiZoom = 1;
    if (persist) toast('界面缩放需要桌面版（Electron）环境', 'warn');
    return false;
  }
  state.uiZoom = v;
  try {
    const p = window.topoUI.setZoom(v);
    if (p && p.catch) p.catch(() => {});
  } catch (e) { /* ignore */ }
  if (persist) { try { localStorage.setItem('nettopo.uiZoom', String(v)); } catch (e) { /* ignore */ } }
  return true;
}
function setUiZoom(z) {
  if (!applyUiZoom(z, true)) return;
  toast(T('界面缩放已设为') + ' ' + Math.round(state.uiZoom * 100) + '%', 'info');
}

/* ================= 设备类型管理 ================= */
function openTypeManager() {
  const root = $('#modalRoot');
  const ov = document.createElement('div');
  ov.className = 'overlay';
  ov.innerHTML = `
    <div class="modal" style="width:540px">
      <h3>设备类型管理</h3>
      <div class="m-sub">内置与自定义类型均可<b>修改颜色</b>、<b>上传设备图片</b>（拓扑中以图片显示）；数据保存在本机浏览器中</div>
      <div class="help-body">
        <h4>内置类型</h4>
        <div id="tmBuiltin"></div>
        <h4>自定义类型</h4>
        <div id="tmCustom"></div>
        <h4>添加自定义类型</h4>
        <div class="frow"><label>类型名称 <span class="req">*</span></label><input id="tmName" placeholder="例如：出口防火墙、核心存储…"/></div>
        <div class="frow"><label>设备图片（可选）</label>
          <input type="file" id="tmFile" accept="image/*"/>
          <div class="hint2">上传后自动压缩为 96×96，用于拓扑中的设备图标；也可在下方列表中为任意类型单独上传</div>
        </div>
      </div>
      <div class="m-actions">
        <button class="tb" data-act="close">关闭</button>
        <button class="tb primary" id="tmAdd">添加类型</button>
      </div>
    </div>`;
  root.appendChild(ov);

  const builtinEl = ov.querySelector('#tmBuiltin');
  const customEl = ov.querySelector('#tmCustom');
  // 行内图片上传：共享一个隐藏 file input
  const rowFile = document.createElement('input');
  rowFile.type = 'file';
  rowFile.accept = 'image/*';
  rowFile.style.display = 'none';
  ov.appendChild(rowFile);
  let rowFileKey = null;

  const afterChange = () => {
    renderer.setData(state.nodes, state.links, state.texts, state.regions);
    refreshAll();
    render();
    saveGraph(); // 删除类型会把使用该类型的节点改为 other，属图数据变更须落盘
  };

  const rowHtml = (t, isCustom) => {
    const c = U.getType(t.key);
    const thumb = c.img
      ? `<img class="tm-thumb" src="${U.escHtml(c.img)}" alt=""/>`
      : `<span class="dot" style="background:${c.c1};width:26px;height:26px;border-radius:7px"></span>`;
    return `
      <div class="tm-row" data-key="${t.key}">
        ${thumb}
        <span class="tm-label">${U.escHtml(t.label)}${isCustom ? '' : '<span class="tm-tag">内置</span>'}</span>
        <input type="color" class="tm-color" value="${c.c1}" title="修改颜色"/>
        <button class="tb" data-act="img" title="上传设备图片">图片</button>
        ${c.img ? '<button class="tb" data-act="clr-img" title="清除图片">清除图</button>' : ''}
        ${isCustom ? `<button class="tb danger" data-act="del" title="删除该类型（已使用该类型的设备将变为「其他」）">删除</button>` : ''}
      </div>`;
  };

  const render = () => {
    builtinEl.innerHTML = U.TYPE_ORDER.map(k => rowHtml({ key: k, label: U.TYPES[k].label }, false)).join('');
    customEl.innerHTML = U.customTypes.length
      ? U.customTypes.map(t => rowHtml(t, true)).join('')
      : '<div class="list-empty">尚未添加自定义类型</div>';
    $$('.tm-row', builtinEl).concat($$('.tm-row', customEl)).forEach(row => {
      const key = row.getAttribute('data-key');
      row.querySelector('[data-act=img]').addEventListener('click', () => {
        rowFileKey = key;
        rowFile.click();
      });
      const clr = row.querySelector('[data-act=clr-img]');
      if (clr) clr.addEventListener('click', () => {
        U.setTypeImage(key, '');
        afterChange();
      });
      // 取色器拖动：数据即时生效（写覆盖表，导出 SVG/后续视图读到新色），但不触发 afterChange
      // 全量重建——大拓扑上每拖一像素 setData + 刷新面板会明显卡顿；画布视觉只改 defs 渐变 stop，
      // 松手（change）统一走 afterChange 重建（修正描边色、持久化、刷新面板）
      const colorInp = row.querySelector('.tm-color');
      colorInp.addEventListener('input', (e) => {
        const c = String(e.target.value || '');
        if (!/^#[0-9a-fA-F]{6}$/.test(c)) return;
        U.setTypeColor(key, c);
        for (const st of document.querySelectorAll('#g-' + key + ' stop')) st.setAttribute('stop-color', c);
      });
      colorInp.addEventListener('change', (e) => {
        U.setTypeColor(key, e.target.value);
        afterChange();
      });
      const del = row.querySelector('[data-act=del]');
      if (del) del.addEventListener('click', () => {
        confirmBox(`删除类型「${U.customTypes.find(t => t.key === key).label}」？`).then(ok => {
          if (!ok) return;
          // 节点 type 重写是图数据变更，必须可撤销；类型定义本身存本机（改色/改图同不入栈），
          // 但撤销若只回节点 type 会指向已删类型（悬空 key）——快照额外携带类型定义副本一并还原
          const snap = snapshot();
          snap.customTypesUndo = { customTypes: U.clone(U.customTypes), overrides: U.clone(U.typeOverrides) };
          pushUndo(snap);
          U.removeCustomType(key);
          // 跨全部页重写：只改当前页会让其他页节点的 type 悬空，切页后渐变引用失效
          // （_buildDefs 只为现存类型生成渐变）节点卡片无底色，且悬空 key 随 saveGraph 持久化
          for (const n of allSheetNodes()) {
            if (n.type === key) { n.type = 'other'; }
          }
          afterChange();
        });
      });
    });
  };

  rowFile.addEventListener('change', async () => {
    const f = rowFile.files[0];
    rowFile.value = '';
    if (!f || !rowFileKey) return;
    try {
      const img = await U.imageToDataURL(f);
      U.setTypeImage(rowFileKey, img);
      toast(`已为类型设置图片`);
      afterChange();
    } catch (e) { toast('图片读取失败：' + e.message); }
  });

  ov.querySelector('#tmAdd').addEventListener('click', async () => {
    const name = ov.querySelector('#tmName').value.trim();
    if (!name) { toast('请输入类型名称'); return; }
    if (U.typeList().some(t => t.label === name)) { toast('该类型名称已存在'); return; }
    const file = ov.querySelector('#tmFile').files[0];
    let img = '';
    if (file) {
      try { img = await U.imageToDataURL(file); }
      catch (e) { toast('图片读取失败：' + e.message); return; }
    }
    U.addCustomType(name, img);
    afterChange();
    ov.querySelector('#tmName').value = '';
    ov.querySelector('#tmFile').value = '';
    toast(`已添加类型「${name}」`);
  });

  ov.querySelector('[data-act=close]').addEventListener('click', () => ov.remove());
  ov.addEventListener('pointerdown', (e) => { if (e.target === ov) ov.remove(); });
  ov.addEventListener('keydown', (e) => {
    if (e.key === 'Escape') { e.stopPropagation(); ov.remove(); }
  });
  render();
  setTimeout(() => ov.querySelector('#tmName').focus(), 30);
}

/* ================= 帮助 ================= */
function openHelp() {
  openModal({
    title: '使用帮助',
    submit: '知道了',
    onSubmit: () => {},
    fields: []
  });
  const ov = $('#modalRoot').lastElementChild;
  const modal = ov.querySelector('.modal');
  modal.style.width = '700px';
  // 插到 m-actions 之前而不是替换 form 内容：整体替换会把「知道了/取消」按钮连同监听一起抹掉
  const form = ov.querySelector('form');
  const body = document.createElement('div');
  body.innerHTML = `
  <div class="help-body">
    <h4>① 快速开始</h4>
    <ul>
      <li><b>「文件 ▾ 导入表格…」</b>——选择连线关系表（CSV / Excel / TXT），自动生成拓扑</li>
      <li><b>「文件 ▾ 从邻居表导入（LLDP/CDP）…」</b>——粘贴或自动采集设备邻居表，自动生成拓扑（见③）</li>
      <li><b>「文件 ▾ 拓扑自动发现…」</b>——从种子设备递归下钻测绘整片网络（见③b）</li>
      <li><b>「文件 ▾ 载入示例拓扑」</b>——体验内置数据；<b>「文件 ▾ 新建空白画布」</b>——直接手动画</li>
      <li>导入后自动布局：拖拽调整位置、双击编辑、右键更多操作，<kbd>Ctrl+Z</kbd> / <kbd>Ctrl+Y</kbd> 撤销重做</li>
    </ul>
    <h4>② 表格格式（导入）</h4>
    <table>
      <tr><th>中文表头</th><th>英文表头</th><th>说明</th></tr>
      <tr><td>源设备 / 设备A / 设备1</td><td>source / device_a</td><td>必填</td></tr>
      <tr><td>源接口 / 接口A</td><td>source_interface</td><td>可选</td></tr>
      <tr><td>源IP / IP地址A</td><td>source_ip</td><td>可选</td></tr>
      <tr><td>目标设备 / 设备B / 设备2</td><td>target / device_b</td><td>必填</td></tr>
      <tr><td>目标接口 / 接口B</td><td>target_interface</td><td>可选</td></tr>
      <tr><td>目标IP / IP地址B</td><td>target_ip</td><td>可选</td></tr>
      <tr><td>带宽 / 备注 / 管理地址</td><td>bandwidth / note / mgmt</td><td>可选</td></tr>
      <tr><td>聚合组</td><td>eth-trunk / lag / aggregate</td><td>可选（链路聚合，见⑥）</td></tr>
    </table>
    <p>无表头按「设备A, 设备B, 接口A, IP A, 接口B, IP B, 带宽, 备注」顺序识别；自动识别 UTF-8 / GBK 编码，兼容 .csv / .txt / .xlsx / .xls。</p>
    <h4>③ 从邻居表导入（LLDP / CDP）</h4>
    <ul>
      <li><b>粘贴解析</b>：在设备上执行 <b>display lldp neighbor</b>（华为/H3C，支持 brief 简表、详细键值块、「接口 has N neighbor(s)」段头、H3C verbose）或 <b>show cdp neighbors</b> / <b>show lldp neighbors</b>（思科表格 / detail 块），输出原样粘贴后点「解析预览」，确认后合并进拓扑</li>
      <li><b>从设备采集（桌面版）</b>：弹窗内直接自动登录取回邻居表——连接参数预填自该设备的监控配置（也可手填），厂家命令预设可选（自动尝试 / 华为 / H3C / 思科 / 锐捷），分页提示自动空格翻页，Telnet 自动应答登录</li>
      <li><b>合并规则</b>：同名对端复用画布设备、新设备按名称推断类型自动创建、已有链路回填空缺接口、重复导入幂等</li>
      <li>SSH 首次连接自动信任主机指纹（TOFU）并记忆，指纹变化即拒连；纯本机解析，不上传</li>
    </ul>
    <h4>③b 拓扑自动发现（递归测绘）</h4>
    <ul>
      <li><b>文件 ▾ 拓扑自动发现…</b>：从<b>种子设备</b>出发自动登录读取 LLDP / CDP 邻居表，沿邻居的<b>管理地址</b>递归下钻 N 层（默认 2 层，可选 1~5 层），把整片网络一次性测绘出来</li>
      <li><b>种子</b>：勾选拓扑中已有管理地址的设备，或手工填写（每行 <code>IP</code> 或 <code>IP 名称</code>）；<b>凭据</b>优先取该设备的监控配置，其次按「备用凭据池」（每行 <code>账号 密码</code>，最多 5 组、按顺序尝试）</li>
      <li><b>前提</b>：邻居表需带对端管理地址（verbose 形态，如华为 <code>display lldp neighbor</code> 的 <code>Management address</code>）才能继续下钻；只有名称的邻居仍会进结果但不再展开</li>
      <li><b>结果</b>：设备表（状态 / 名称 / 地址 / 层 / 发现自 / 邻居数 / 厂家型号）与链路表（两端设备与接口），可导出 CSV；「合并进拓扑」按<b>管理地址优先、名称次之</b>复用已有设备（同名大小写、域名后缀视为同一台），回填缺失的管理地址与厂家，重复执行幂等</li>
      <li><b>仅预览</b>：勾选后只生成预览与 CSV，不改动画布。设备数上限 60 台、并发 1~4，可随时停止</li>
    </ul>
    <h4>④ 画布操作与编辑</h4>
    <ul>
      <li><b>视图</b>：滚轮缩放（以光标为中心）、拖拽空白或中键平移、<kbd>L</kbd> 自动布局 / <kbd>F</kbd> 适应视图</li>
      <li><b>节点缩放</b>：单选设备后拖动右下角金色手柄自由调整宽高（<kbd>Shift</kbd> 等比），框内图标与文字同步缩放并随工程保存；手动尺寸不会被改名/管理地址的自动加宽加高覆盖，右键「恢复自适应尺寸」随时回到自动宽高（中心保持）</li>
      <li><b>多选</b>：Ctrl 点选、Shift 拖拽框选；多选后可整体拖动、批量编辑、对齐 / 分布、批量删除</li>
      <li><b>快速搜索</b>：<kbd>Ctrl+F</kbd> 按设备名 / 类型 / 管理地址 / 接口 / IP / VLAN 即输即搜，Enter / ↑ / ↓ 循环定位</li>
      <li><b>多图纸</b>：一个工程多张拓扑页（按机房 / 楼层拆分），页签切换 / 重命名 / 删除，各页独立视图</li>
      <li><b>监控大屏</b>：<b>显示 ▾ 监控大屏模式</b>全屏值班投屏——拓扑适应视图（多图纸每 15 秒轮播）、大字时钟、离线 / 告警 / 链路中断 / 未确认事件统计、底部最近事件滚动（悬停暂停），<kbd>Esc</kbd> 退出</li>
      <li><b>区域分组</b>：「编辑 ▾ 添加区域」画背景分组框，设备拖入框内即归入该区域，拖动区域整体移动</li>
      <li><b>设备类型与模板</b>：内置类型 + 自定义类型可上传图片；「从模板添加设备」一键放置；「IP 子网计算器」即时算网段</li>
      <li><b>自定义字段</b>（编辑 ▾）：给设备加自有属性（内置责任人 / 部门 / 资产编号 / 维保到期 / <b>机柜</b> / <b>U 位</b>，可增删改）；值在「编辑设备」里填写、随工程持久化，并进入<b>资产清单导出</b>的附加列</li>
      <li><b>机柜视图（U 位）</b>（编辑 ▾）：按「机柜」分组画 <b>U 位立面图</b>（高度 12~47U；U 位支持 <code>12</code> / <code>12-14</code>），U 位重叠标 ⚠、缺机柜或 U 位的设备列「未上架」；可导出占用表 CSV 与矢量立面 SVG（多机柜拼一张）</li>
      <li><b>IP 地址管理</b>（编辑 ▾）：全部地址清单、网段汇总利用率、跨设备同 IP 冲突检测，可导出 CSV</li>
      <li><b>实网核对</b>（IP 地址管理面板内）：把<b>规划清单</b>与实网事实比对——本机网段存活扫描（ICMP，附本机 ARP 的 MAC、可选 PTR）＋ 并发登录设备采集 <b>ARP / MAC 地址表</b>（只读）。结论：<b>IP 冲突/私接</b>（同一 IP 出现多个不同 MAC，附每个 MAC 的设备与端口）、<b>规划冲突</b>、<b>未登记在用（黑户）</b>、<b>登记未在线</b>、登记在用；按网段给出容量/空闲与各类计数，可筛选、定位到画布设备、导出 CSV</li>
    </ul>
    <h4>⑤ 工具栏菜单速览</h4>
    <ul>
      <li><b>文件</b>：新建 / 导入表格 / 从邻居表导入 / 示例 / 保存·打开工程(.nettopo) / 对比工程 / 自动备份 / 备份管理</li>
      <li><b>编辑</b>：添加设备·连线·文本框·区域 / 从模板添加 / 对齐分布 / 批量重命名 / IP 批量改段 / IP 子网计算器 / <b>接口总表</b> / IP 地址管理 / 自定义字段 / 机柜视图 / 类型管理</li>
      <li><b>布局</b>：力导向 / 环形 / 分层 / 三层架构 / 拓扑分层 / 网格、适应视图、路径分析、网段分析、拓扑校验、单点故障分析</li>
      <li><b>显示</b>：链路标注、子网分组、界面缩放（90%~150%）、清除故障标记、清除路径高亮</li>
      <li><b>导出</b>：CSV / Excel / 资产清单 / PDF / 图片(PNG/SVG) / 复制图片 / Visio / 设计报告 / 生成设备配置 / IP 规划清单（见⑧）</li>
      <li><b>监控 / AI</b>（桌面版）：监控 ▾ 一级是监控中心，其余按「监控视图 / 采集与告警 / 配置与日志 / 巡检与报表 / 诊断与协议 / 服务与凭据」分二级菜单（设备监控、诊断工具箱、MAC/ARP 终端定位、网络服务、合规检查等）；AI 助手见⑯</li>
      <li><b>命令面板（Ctrl+K）</b>：工具栏 🔍 或 Ctrl+K 打开，输入功能名 / 设备名 / 接口 / IP 即可筛选并回车执行，不用背菜单路径</li>
      <li><b>窗口与键盘</b>：1024 宽度自动收起右侧设备栏、品牌收为图标；弹窗 Tab 在窗内循环、Esc 关闭并把焦点还给打开它的按钮；必填项错误直接显示在字段下方；界面缩放随本机记住（桌面版）</li>
    </ul>
    <h4>⑥ 设备、连线与接口总表</h4>
    <ul>
      <li><b>设备</b>：可配置多个管理口地址（编辑设备点「＋ 增加管理口」）、管理 Web 页 URL、型号 / 软件版本 / 厂家 / 设备级图标与备注；「编辑 ▾ 类型管理」自定义类型并上传图片</li>
      <li><b>连线</b>：接口 / IP / 掩码 / VLAN / 带宽 / 备注；带宽按 Mbps 存色（100M 灰 / 1G 蓝 / 10G 紫 / 40G 橙 / 100G 红）；右键连线可<b>标记故障</b>（模拟断链，路径分析自动绕行）</li>
      <li><b>链路聚合</b>：编辑连线填「聚合组」（如 Eth-Trunk1 / Port-Channel1）或多选连线批量设置；同一对设备间同名聚合组的平行链路视为一条聚合链路——校验不再提示平行链路、路径分析按<b>成员带宽之和</b>计算、标注第三行显示聚合名并同步导出</li>
      <li><b>接口总表</b>（编辑 ▾）：全部链路两端接口集中成一张可筛选表格，修改接口 / IP / 掩码 / VLAN / 聚合组 / 二层后「应用修改」一次写入（一个撤销步骤），支持导出 CSV——批量改 IP 不用逐台双击</li>
    </ul>
    <h4>⑦ 分析与校验</h4>
    <ul>
      <li><b>路径分析</b>：选两台设备按带宽优选最宽路径并高亮（显示瓶颈带宽），故障链路自动绕行</li>
      <li><b>网段分析</b>（布局 ▾）：全部接口 IP / VLAN 接口 / 管理地址按网段汇总利用率与 VLAN，自动检测<b>网段重叠 / 网段·广播地址误用 / 超容量</b>，点击行定位并高亮成员，可导出 CSV</li>
      <li><b>拓扑校验</b>：一键检查重复 IP / 接口 / 管理地址、孤立设备、环路、平行链路、跨网段等，报告内点击定位到画布</li>
      <li><b>单点故障分析</b>（布局 ▾）：找出单点设备与无冗余关键链路，红色高亮受影响设备；右键设备 / 连线「故障影响分析…」模拟任一单点故障，查看失联区域或最短绕行路径</li>
      <li><b>对比工程</b>（文件 ▾）：另一份工程 / 表格与当前拓扑做差异对比（新增 / 删除 / 变更）</li>
    </ul>
    <h4>⑧ 保存与导出</h4>
    <ul>
      <li><b>工程文件 .nettopo</b>：保存 / 打开含位置、视图、自定义类型、多管理口、监控配置的完整工程，可选<b>口令加密</b>（PBKDF2 + AES-GCM）</li>
      <li><b>CSV / Excel</b>：把拓扑保存回连线关系表（多管理口、聚合组列，可再导入回环）</li>
      <li><b>PDF 矢量</b>高清交付；<b>PNG / SVG</b> 图片导出与一键复制到剪贴板；<b>Visio .vsdx</b> 原生格式可在 Visio 中继续编辑</li>
      <li><b>资产清单（Excel）</b>：设备台账含监控状态与备份概况；<b>IP 规划清单</b>：全部管理口与接口 IP 附对端信息；<b>设计报告</b>：自包含 HTML</li>
      <li><b>生成设备配置</b>：华为 / H3C / 思科 / 锐捷及自定义模板（{name} {mgmt} {iface} {ip} {peer} {vlan}…），生成前自动<b>冲突检查</b>，可下载 ZIP 按厂家分目录；掩码变量三种写法：{mask}（255.255.255.0）/ {maskCidr}（/24）/ {wildcard}（0.0.0.255）</li>
    </ul>
    <h4>⑨ Web Shell（桌面版）</h4>
    <ul>
      <li><b>连接</b>：右键设备「Web Shell（SSH/Telnet）…」，<b>独立窗口多标签</b>管理，主界面不锁定；SSH 支持密码 / 公钥 / keyboard-interactive 与<b>跳板机（堡垒机）</b>转发，主机指纹 SHA256 展示、首连信任变化拒连（已钉扎一致自动连接）；协议另有<b>串口 Console</b>（USB 调试线，点「连接」后选口，「端口」框填波特率默认 9600）——开箱初始化、口令恢复等带外场景</li>
      <li><b>编码与书签</b>：输出编码可选 UTF-8 / GBK（老设备中文不乱码）；连接可「保存为书签」（密码经系统级加密），顶栏「☆ 书签」双击即连；关窗重开自动<b>恢复上次的标签连接</b>，断连后原地重建不丢终端历史</li>
      <li><b>终端效率</b>：选中即复制、Ctrl+Shift+C/V、字号调节；底部<b>快捷按钮条</b>（支持 \n 回车、\t 制表、\p 暂停，可插 {ip}/{hostname} 等设备变量）；<kbd>Ctrl+F</kbd> 终端内即输即搜；<kbd>Ctrl+P</kbd> 快速命令面板（按钮 / 书签 / 历史命令模糊搜索）</li>
      <li><b>群发</b>：顶栏「⇉ 群发」向多标签广播命令（支持 {ip} 等变量模板），并可<b>对比</b>各标签输出、高亮差异行</li>
      <li><b>SFTP 文件面板</b>（顶栏「⇅ 文件」）：浏览当前 SSH 会话远程目录，上传 / 下载 / 新建目录 / 重命名 / 删除，本地保存路径走系统对话框（Telnet 不支持）</li>
      <li><b>录制 / 回放</b>：顶栏「⏺ 录制」把终端输出录成 JSONL 录像，「▶ 回放」在只读终端按 0.5~8 倍速回放（键入不回放，避免敏感信息二次显示）</li>
      <li><b>AI 助手</b>（顶栏「✦ AI 助手」）：自然语言生成命令，设备类型下拉注入提示词，执行权限三档（确认后执行 / 仅填入不执行 / 直接执行），详见⑯</li>
    </ul>
    <h4>⑩ 设备管理 Web 页（桌面版）</h4>
    <p>设备编辑中配置「管理Web页URL」，右键设备「打开设备管理页面」在<b>独立窗口</b>以<b>多标签</b>打开；支持地址栏 / 后退 / 前进 / 刷新与页面缩放记忆；HTTPS 自签名 / 无效证书会弹出<b>安全告警</b>，手动确认后可继续访问并记住该站点。</p>
    <h4>⑪ 后台监控（桌面版）</h4>
    <ul>
      <li><b>入口</b>：右键设备「设备监控（静默采集）…」配置协议 / 管理口 / 账号 / 命令与循环间隔，后台静默经 SSH/Telnet 定时采集；全部输出带时间戳写入本地日志（<code>userData/monitor-logs/设备名/日期/</code>，按天归档，同日重连只追加同一文件）</li>
      <li><b>连接时执行命令</b>：每行一条可多条，每次连接成功仅执行一次、先于周期循环（会话初始化用）</li>
      <li><b>在线探测</b>：TCP / ICMP，离线变红并弹通知</li>
      <li><b>输出关键字告警</b>：逐行正则匹配即告警（周期 / 连接时 / 仅读取输出均参与）；多关键字全部命中才显示、全部不再命中才解除，事件携带具体匹配行</li>
      <li><b>配置自动备份</b>：命令可多条、输出合并保存，连接方式可选复用监控连接或独立连接；首份显示「首次」；勾选<b>自动合规</b>后每次备份按合规模板自动扫描，违规进事件时间线并弹通知</li>
      <li><b>跨设备配置对比</b>：配置备份中心「跨设备对比…」选两台设备各一份备份做行级 diff——双机/堆叠成员、同批次接入交换机找配置漂移；与同设备对比同口径先过滤易变行，看到的差异即真实漂移</li>
      <li><b>SNMP 采集组</b>：SNMP 识别（sysDescr 自动回填软件版本）、重启检测（sysUpTime 骤减判定）、CPU / 内存采集（OID 可配置，华为 / 思科厂家预设一键填充，GET 失败自动 GETNEXT）、<b>环境温度</b>（standard 走标准 ENTITY-SENSOR-MIB：温度 / 风扇 / 功率三类传感器全表；设备不支持时选 custom 填单个温度 OID；温度 warn/crit 双阈值与风扇转速下限告警，监控中心「性能」页看趋势）、接口流量（ifTable 每接口 UP/DOWN 与收发速率）、<b>错包监控</b>（随接口流量采集 ifInErrors/ifOutErrors 并算速率：光模块老化 / 线缆接触不良在收发速率上不可见，错包速率是唯一早期信号；超阈值记入事件时间线，监控中心「接口流量」页错包列非零标红置顶）；SNMP 安全模式可选 <b>v2c 团体字或 v3（USM）</b>——无认证无加密 / 仅认证（SHA-1 / MD5）/ 认证加密（AES-128 / DES）三档，引擎发现与时间窗自动同步，v3 口令经系统级加密保存</li>
      <li><b>服务器管理组</b>：磁盘 / 内存（SSH）——复用监控会话执行 df/free 等并解析数值，超告警 / 严重双阈值记事件并弹通知；HTTP 探测 / 证书——本机按间隔探测 HTTP(S)（2xx/3xx 且可选关键字判定），HTTPS 同时读证书剩余天数，低于阈值告警、续期自动解除</li>
      <li><b>轻量模式</b>：仅读取（不执行周期命令，其余能力保留）/ 仅探测（不填命令，只做在线探测保持连接）</li>
      <li>断线自动重连；正在监控的设备在<b>右侧设备列表显示状态标记</b>（绿在线 / 琥珀红异常）</li>
    </ul>
    <h4>⑫ 监控中心与告警（桌面版）</h4>
    <ul>
      <li><b>监控中心…</b>（监控 ▾ 或右键设备）：聚合全部设备状态与统计、<b>近 7 天在线率</b>；「事件时间线 / 配置备份 / 接口流量 / 性能」标签页切换，点击设备名或管理地址可筛选时间线，事件带设备徽标、告警显示匹配内容；接口流量页「<b>流量报表…</b>」按窗口聚合每接口收发均值 / 峰值与在线率（TopN 排序，可导出 CSV）；「导出巡检数据」一键导出指标与 HTTP / 证书历史 CSV</li>
      <li><b>巡检报告（一键生成）…</b>（监控 ▾ 巡检与报表）：把拓扑概况、设备监控状态（含温度）、近 7 天可用性、配置备份概况、机柜占用与最近事件汇总成<b>自包含、可打印</b>的 HTML 报告——弹窗预览、系统打印（可另存 PDF）或下载 HTML；全部数据取自本机，不发往任何服务器</li>
      <li><b>监控日志…</b>：按设备 / 日期浏览，支持<b>全局跨文件搜索</b>，点击结果定位到对应行</li>
      <li><b>告警静默</b>：右键设备「告警静默 1 小时」快速静默；或在监控配置弹窗设每日<b>维护窗口</b>（支持跨午夜）——静默期内通知不弹、<b>事件时间线照常记录</b>，计划内重启不再刷屏</li>
      <li><b>告警等级与提示音…</b>（监控 ▾ 采集与告警）：告警分<b>提示 / 警告 / 严重 / 紧急</b>四级，不同等级发出不同音型（本机合成，无需音频文件）；可设<b>最低发声等级</b>与<b>音量</b>，也可<b>整体关闭提示音</b>（关闭后系统通知一并静音，事件照常记录）；每种事件的等级可逐项改写，事件时间线按等级标注</li>
      <li><b>告警升级</b>：「告警等级与提示音…」可设<b>未确认升级重发</b>分钟数（默认 0 关闭）——未确认的警告及以上告警超时后自动升一级并重发通知（系统通知 + 提示音 + Webhook 同源），时间线入账「升级重发」条目；每条只升级一次，单轮封顶 5 条</li>
      <li><b>监控历史回放…</b>（监控 ▾ 监控视图）：拖时间轴看过去 7 天任意时刻的<b>设备在线状态</b>——开启「监控状态叠加」后节点角标随回放着色（在线率 10 分钟采样，30 分钟回看窗口），故障复盘不用翻日志；进入前保存原状态，退出即还原实时监控</li>
      <li><b>告警外发（Webhook）…</b>（监控 ▾ 采集与告警）：把告警转发到<b>企业微信 / 钉钉 / 飞书群机器人</b>或自建接收端（通用 JSON），人不在电脑前手机也能收到；与系统通知同源同等级，可设<b>最低外发等级</b>与冷却间隔；钉钉/飞书加签密钥经系统加密落盘、界面只见「已设置」，弹窗内可「发送测试」验证连通</li>
      <li><b>链路连通性监测…</b>（监控 ▾ 采集与告警）：把<b>链路本身</b>当监测对象——「为全部连线生成」给每条连线建「两端接口 IP 互探」任务；「＋ 端到端路径监测」指定起止设备后<b>沿拓扑自动选路并逐段探测</b>，断在哪一段是测出来的。探测可选<b>本机</b>（零配置，本机逐跳 ICMP/TCP）或<b>设备侧</b>（从每段起点设备执行 ping，复用监控/凭据库凭据，各厂家语法已内置）；结论连通/中断/未知，中断与恢复记入事件时间线并按<b>分级告警</b>通知。画布连线按结论着色（连通绿 / 中断红虚线闪烁 / 未知灰，可关），侧栏设备带链路标记（方形小点），监控中心新增「<b>链路</b>」页签看逐段明细与断点。解析不出结论时保持原状态不误报；默认「首轮探测只建基线」，避免本机天生不可达的地址刷屏</li>
      <li><b>拓扑状态叠加</b>（监控 ▾ 监控视图）：节点右上角状态圆点实时刷新（绿=在线 / 红=离线·告警 / 橙=连接中）</li>
      <li><b>链路流量叠加</b>（监控 ▾ 监控视图）：连线中点徽标显示实时利用率（绿 &lt;50% / 橙 &lt;80% / 红 ≥80%，接口 DOWN 灰显）——数据取各设备「接口流量」SNMP 采集的收发速率，按跨厂家规范化接口名对齐连线两端，悬浮查看收发速率与采样时间</li>
      <li><b>托盘常驻</b>：开启后关闭主窗口仅最小化到托盘，后台监控继续运行</li>
    </ul>
    <h4>⑬ 诊断与终端定位（桌面版）</h4>
    <ul>
      <li><b>设备纳管预配…</b>（监控 ▾ 服务与凭据）：按厂家生成开通 SNMP v3 / Stelnet / LLDP 的命令清单——<b>非交互行</b>一键进「配置变更下发」安全闸门下发，<b>控制台交互行</b>（usm-user 建号弹口令提示）带口令说明复制到设备控制台执行；新设备上线第一天即可纳管</li>
      <li><b>诊断工具箱…</b>（监控 ▾ 诊断与协议）：从本机发起 <b>Ping</b>（丢包 / 延迟统计，中英文输出通吃）、<b>路由跟踪</b>（tracert / traceroute / tracepath 自动回退）、<b>TCP 端口批量探测</b>（区间 + 常用预设）、<b>DNS 查询</b>（A 记录 + PTR 反查）、<b>网段存活扫描</b>（CIDR / 区间 / 单 IP 展开逐主机并发 Ping，附本机 ARP 解析的 MAC 与可选 PTR 反查）、<b>SNMP Walk</b>（v2c 团体字或 v3 USM 用户遍历任意 OID 子树，内置 system / ifDescr / ARP 表等常用前缀；<b>失败诊断</b>：采集失败时自动附 ICMP 可达性判定与中文处置建议（区分超时 / 授权错误 / 视图权限））</li>
      <li><b>三层邻居与协议视图…</b>（监控 ▾ 诊断与协议）：并发登录设备执行只读命令采集 <b>BGP / OSPF 邻接</b>（华为 <code>display ospf peer</code> / <code>display bgp peer</code>、思科 <code>show ip ospf neighbor</code> / <code>show ip bgp summary</code>），匹配到拓扑后在连线中点叠加状态徽标；异常清单区分<b>邻居状态异常</b>（未建立 / 未达 Full）、<b>拓扑外邻居</b>与<b>规划外邻接</b>，可导出 CSV、一键记入事件时间线。<b>持续监控</b>：按间隔自动轮询勾选设备，状态类异常<b>连续 2 轮才告警、连续 2 轮正常才恢复</b>（防邻接翻动刷屏），记入事件时间线并走分级通知；面板关闭后继续、随本机保存自动恢复，凭据走监控配置或凭据库档案</li>
      <li><b>MAC/ARP 终端定位…</b>（监控 ▾ 诊断与协议）：输入终端的 IP 或 MAC，并发登录范围内设备采集 ARP / MAC 地址表（凭据取自各设备监控配置，可填备用账号），<b>沿拓扑逐跳追踪到接入端口</b>并画布高亮；接口名跨厂家规范化匹配（GE / Gi / GigabitEthernet 视为同一接口），下游未查询设备可一键续查</li>
      <li><b>批量巡检…</b>（监控 ▾ 巡检与报表）：勾选设备并发执行<b>只读白名单命令</b>（自动尝试 / 华为 / H3C / 思科 / 锐捷 / Linux 命令集：版本 / 时钟 / CPU / 内存 / 接口概览等），凭据取自各设备监控配置、可填备用账号；结果汇总可按设备查看输出、一键复制、<b>导出 CSV</b>——白名单拦截配置类命令，不会修改设备</li>
      <li><b>配置变更下发…</b>（监控 ▾ 配置与日志）：把「生成设备配置」的产物或手写配置片段<b>安全地下发到设备</b>——整条链路「先看后做」：① 变更集解析 + 安全闸门（<b>重启 / 擦除 / 格式化 / 恢复出厂 / 删文件类命令一律拒绝且不可覆盖</b>；删除与关闭类命令、可能中断管理连接的变更需分别勾选确认）② dry-run 预判（与最近一次配置备份逐行比对：新增 / 覆盖 / 删除 / 幂等，并提示「管理地址被改写」「关闭管理通道」等自断风险）③ 主进程在<b>一条会话内</b>完成：（可选）<b>前置命令</b>（部分设备如思科用户模式需先 <code>enable</code>）→ 强制前置备份（拿不到基线即中止）→ 逐行下发（设备报错即停，兼容 FRR 的 <code>% [ZEBRA] Unknown command</code> 形式）→ 退出配置模式 → 可选保存配置 → 可选回采校验 ④ 失败时依前置备份<b>生成回滚变更单</b>（逐行求逆、逆序下发，回滚同样走 ①②③；<code>vtysh -c "…"</code> 这类外壳包装行列人工项）⑤ 每次下发落审计记录（<code>password</code>/<code>community</code> 等口令类内容<b>打码</b>后落盘），可回看 / 载入 / 导出 CSV</li>
      <li><b>配置备份一键恢复</b>（备份中心「恢复此备份…」）：勾选一份历史备份，与最近一份备份自动生成<b>恢复变更单</b>——消失的配置行取反删除（<code>undo</code>/<code>no</code>）、缺失的行回填、同键不同值直接覆盖，块上下文自动补齐；思科 interface、banner 自由文本这类无法可靠求逆的行列「需人工」。确认后进入「配置变更下发」走同一套 dry-run → 强制前置备份 → 逐行下发的安全闸门，失败同样可生成回滚</li>
    </ul>
    <h4>⑭ 网络服务：TFTP / FTP / Syslog / Trap / NetFlow（桌面版）</h4>
    <p>「监控 ▾ 服务与凭据 ▸ 网络服务…」把本机变成一台内网运维服务器：</p>
    <ul>
      <li><b>TFTP / FTP 服务器</b>：接收设备主动推送的配置文件（思科 <b>copy running-config tftp://本机地址/文件名</b>、华为/H3C <b>tftp 本机地址 put vrpcfg.zip</b>；FTP 需在面板配置账号），文件<b>按来源 IP 分目录</b>落盘、收到弹通知，可查看 / 删除并<b>一键导入配置备份库</b>（按来源 IP 自动匹配拓扑设备，进入备份 / 对比 / 合规体系）</li>
      <li><b>Syslog 服务器</b>（UDP 可选 TCP）：收集设备日志（<b>info-center loghost</b> / <b>logging host</b> 指向本机），按来源主机 / 日期归档，实时滚动、级别与来源过滤、关键字检索历史；可配置<b>日志告警</b>（级别阈值如 err 及以上、或自定义关键字），命中弹系统通知并记入事件时间线（受设备静默 / 维护窗口约束，同主机同规则 5 分钟冷却防刷屏），命中的日志行实时视图红色高亮</li>
      <li><b>SNMP Trap 接收</b>（UDP）：设备把 trap 目标指向本机（<b>snmp-agent target-host trap address …</b> / <b>snmp-server host …</b>）后接收主动告警——支持 SNMP v1 / v2c / <b>v3</b>（v3 按面板配置的 USM 用户验签并解密），标准 Trap 识别（接口 Down/Up、冷/热启动、认证失败等，中文名显示）、企业自定义 Trap 保留完整 OID、InformRequest 按协议回应答；来源 IP 匹配到拓扑设备的标准 Trap <b>弹系统通知</b>（受该设备静默 / 维护窗口约束）并记入事件时间线，全部按来源 / 日期归档可回查</li>
      <li><b>NetFlow / IPFIX 收集</b>（UDP，默认 9995）：设备把流量记录导出到本机（华为/H3C <b>ip netstream export host</b>、思科 <b>ip flow-export destination</b>、Linux softflowd）后，在「NetFlow 流量」页看<b>会话 TopN</b>（五元组聚合按流量降序）与<b>明细流记录</b>——回答「这条链路上的流量是谁发给谁」（接口流量采集只有接口级速率，这里是会话级）；支持 v5 / v9 / IPFIX 三种格式、关键字过滤与 CSV 导出；数据在内存保留（不落盘、重启即清），超限限速丢弃并计数</li>
      <li>端口默认 69 / 21 / 514 / 162 / 9995（可改，Linux 特权端口需 root）；面板展示本机地址与各厂家命令示例（点击复制），服务随设置自动启停</li>
    </ul>
    <h4>⑮ 配置合规基线检查（桌面版）</h4>
    <ul>
      <li><b>入口</b>：「监控 ▾ 配置与日志 ▸ 配置合规检查…」对配置备份库各地址的<b>最新配置</b>执行本地规则扫描（纯本机，不上传）</li>
      <li><b>模板</b>：内置 5 套基线——等保通用（11 条，推荐）/ 最小基线 / 华为 VRP / 思科 IOS / 接入层交换机；当前规则可<b>另存为模板</b>多套自定义（同名覆盖、可删除）</li>
      <li><b>规则</b>：按「时间同步 / 日志审计 / 认证与授权 / 服务与协议 / 路由与网关」五组，逐行正则（必须存在 / 禁止出现）；禁止类自动排除 undo / no 关闭命令与 stelnet 误命中</li>
      <li><b>结果</b>：违规定位到具体配置行，一键导出报告（Excel / CSV）；监控「自动合规」在每次备份后按当前规则集自动扫描</li>
    </ul>
    <h4>⑯ AI 助手（桌面版）</h4>
    <ul>
      <li><b>AI 设置…</b>（AI ▾）：接入 OpenAI 兼容接口与 Anthropic Claude 协议，内置知名供应商预设（DeepSeek / 智谱 GLM / 通义千问 / Kimi / Ollama 本地等，选中自动填充地址），可一键拉取服务端<b>模型列表</b>下拉选择；API Key 经系统加密仅存本机</li>
      <li><b>解析设备配置 / 日志</b>：LLM 解读配置备份与监控 / Syslog 日志，流式输出、可附加要求（如「重点检查 ACL」），结果自动存入<b>分析记录</b>可回看导出</li>
      <li><b>Shell 命令助手</b>：Web Shell 内自然语言生成命令（设备类型下拉注入语法提示词，可附带终端输出作上下文），执行权限三档：<b>确认后执行</b>（默认）/ 仅填入不执行 / 直接执行；支持生成<b>配置段</b>（完整变更序列含进入 / 退出配置模式）</li>
      <li><b>合规修复建议</b>：合规报告一键汇总违规清单，生成分设备修复命令序列（无法自动修复的标注需人工评估）</li>
      <li><b>巡检日报</b>：监控中心一键汇总快照生成中文日报；「AI ▾ 巡检日报定时…」可设每日自动生成并存入分析记录</li>
      <li><b>隐私边界</b>：AI 为唯一需外网调用的功能——发送内容为所选配置 / 日志（分隔符包裹声明为不可信数据，防提示注入）；不配置 AI 服务则完全无外网流量</li>
    </ul>
    <h4>⑰ 工作台、取证与容量（桌面版）</h4>
    <ul>
      <li><b>运维工作台（今日待办）…</b>（监控 ▾）：把离线 / 告警 / 链路中断 / 未确认事件 / 证书与维保到期 / 备份异常聚到一屏，按紧急度排序，一键定位或确认</li>
      <li><b>配置全文检索…</b>（配置备份中心 / 监控 ▾ 配置与日志）：跨设备、跨时间按关键字或正则查配置行，默认对口令类内容打码；扫描在工作线程内完成</li>
      <li><b>故障取证与复盘…</b>（监控 ▾ 巡检与报表）：告警后自动执行只读命令留存现场（同设备 10 分钟一次、全局每小时 6 次），选定窗口生成可打印的复盘 HTML；设备不可达时如实记「取证失败」</li>
      <li><b>容量趋势与 95th 报表…</b>（监控 ▾ 巡检与报表）：接口流量按日聚合跨重启保留，看均值 / 峰值 / P95 / 可用率 / 峰值利用率与日趋势，可导出 CSV；P95 桶宽与覆盖率如实标注</li>
      <li><b>端口与线缆台账…</b>（监控 ▾ 诊断与协议）：配置备份 + SNMP 采样 + 拓扑连线合成端口表，检查 access VLAN 未创建、trunk 两端不一致、拓扑与配置不一致</li>
      <li><b>规划态</b>：「显示 ▾ 规划态视图」切换全部 / 仅看规划 / 仅看现状；右键设备 / 连线「标记为规划中」；「布局 ▾ 规划核对」按配置备份逐项核对规划是否落地</li>
    </ul>
    <h4>快捷键</h4>
    <table>
      <tr><td>滚轮</td><td>缩放</td></tr>
      <tr><td>拖拽空白 / 中键</td><td>平移</td></tr>
      <tr><td>Ctrl+Z / Ctrl+Y</td><td>撤销 / 重做</td></tr>
      <tr><td>Delete / Backspace</td><td>删除选中</td></tr>
      <tr><td>L / F</td><td>自动布局 / 适应视图</td></tr>
      <tr><td>+ / -</td><td>放大 / 缩小</td></tr>
      <tr><td>Ctrl+S</td><td>保存工程</td></tr>
      <tr><td>Ctrl+K</td><td>聚焦搜索</td></tr>
      <tr><td>Ctrl+F</td><td>画布快速搜索（Enter 定位下一个）</td></tr>
      <tr><td>Ctrl+E</td><td>打开导出菜单</td></tr>
      <tr><td>Ctrl+Shift+L</td><td>切换链路标注</td></tr>
    </table>
    <h4>说明</h4>
    <p>浏览器打开 index.html 亦可编辑与导出（画布、导入导出等核心功能通用）；<b>Web Shell、设备管理 Web 页、后台监控、诊断 / 终端定位、网络服务、合规检查与 AI 助手为桌面版专属</b>（需 Electron 环境）。全部数据仅保存在本机，建议用「保存工程」定期备份；桌面版支持在线升级（帮助 → 关于 → 检查更新）。<b>界面语言</b>：工具栏「Language / 语言」按钮可在中文 / English 间切换（覆盖菜单 / 右键菜单 / 常用按钮与提示，选择随本机记住），支持<b>导出 / 导入语言包</b>（JSON 词典，可修正译文或贡献新语言，「恢复内建词典」一键还原）。更多信息见右上角「关于」。仓库另提供 <code>cli.js</code> 无头模式：不开界面批量巡检 / 配置备份 / 合规扫描（合规违规退出码 2，可接 cron 与 CI），用法见项目 README。</p>
    <h4>许可证</h4>
    <p>本软件遵循 <b>GNU AGPL-3.0</b> 许可证并附带附加条款发布（全文见项目根目录 <code>LICENSE</code> 文件）：个人和非营利组织可按 AGPL-3.0 条款自由使用；<b>公司、组织和营利性实体在使用、分发或修改本软件之前必须获得商业许可</b>（商业用途需单独授权）。商业许可查询：<code>gogogo10@163.com</code>。所集成的第三方组件许可见项目 <code>THIRD-PARTY-NOTICES.md</code> 与 <code>lib/</code> 内声明文件。</p>
  </div>`;
  const bodyHost = form.querySelector('.mf-body');
  if (bodyHost) bodyHost.appendChild(body);
  else form.insertBefore(body, form.querySelector('.m-actions'));
}

function openAbout() {
  openModal({
    title: '关于',
    submit: '关闭',
    onSubmit: () => {},
    fields: []
  });
  const ov = $('#modalRoot').lastElementChild;
  const modal = ov.querySelector('.modal');
  modal.style.width = '480px';
  const form = ov.querySelector('form');
  const body = document.createElement('div');
  body.innerHTML = `
  <div class="about-body">
    <div class="about-logo">
      <svg viewBox="0 0 32 32" width="52" height="52"><rect width="32" height="32" rx="7" fill="#4f46e5"/><circle cx="16" cy="16" r="4.5" fill="#fff"/><circle cx="8" cy="8" r="2.6" fill="#a5b4fc"/><circle cx="24" cy="8" r="2.6" fill="#a5b4fc"/><circle cx="8" cy="24" r="2.6" fill="#a5b4fc"/><circle cx="24" cy="24" r="2.6" fill="#a5b4fc"/><path d="M8 8h6.2M24 8h-6.2M8 24h6.2M24 24h-6.2M16 11.5v4.5M13 20l3-4 3 4" stroke="#a5b4fc" stroke-width="1.6" fill="none"/></svg>
    </div>
    <div class="about-title">网络拓扑管理软件</div>
    <div class="about-row"><b>版本</b><span>${U.APP_VERSION}</span></div>
    <div class="about-row"><b>用途</b><span>网络拓扑可视化设计、后台监控与配置管理工具</span></div>
    <div class="about-row"><b>运行环境</b><span>Windows 桌面版（Electron）/ 现代浏览器</span></div>
    <div class="about-row"><b>版权</b><span>© 2026 NetTopo 项目，保留所有权利</span></div>
    <div class="about-row"><b>许可</b><span>GNU AGPL-3.0（附附加条款，商业用途需商业许可）</span></div>
    <div class="about-row"><b>项目主页</b><span class="about-url">https://github.com/54gogogo10/nettopo</span></div>
    <div class="about-actions">
      <button type="button" class="tb" id="aboutUpdate" hidden>检查更新</button>
      <button type="button" class="tb" id="aboutCopy">复制链接</button>
      <button type="button" class="tb primary" id="aboutOpen">在浏览器打开</button>
    </div>
    <div class="about-license">本软件遵循 <b>GNU AGPL-3.0</b> 许可证并附带附加条款发布：个人和非营利组织可按 AGPL-3.0 条款自由使用；公司、组织和营利性实体在使用、分发或修改前须获得商业许可，商业用途需单独授权。商业许可查询：<span class="about-url">gogogo10@163.com</span>。全文见项目 LICENSE 文件；第三方组件许可见 THIRD-PARTY-NOTICES.md 与 lib/ 内声明。</div>
    <div class="about-note">数据仅保存在本机；Web Shell 与设备管理 Web 页为桌面版功能。</div>
  </div>`;
  const aboutHost = form.querySelector('.mf-body');
  if (aboutHost) aboutHost.appendChild(body);
  else form.insertBefore(body, form.querySelector('.m-actions'));
  const ABOUT_URL = 'https://github.com/54gogogo10/nettopo';
  const aboutCopy = ov.querySelector('#aboutCopy');
  if (aboutCopy) aboutCopy.onclick = () => {
    if (window.topoShell && window.topoShell.copyText) window.topoShell.copyText(ABOUT_URL);
    toast('已复制项目地址：' + ABOUT_URL);
  };
  const aboutOpen = ov.querySelector('#aboutOpen');
  if (aboutOpen) aboutOpen.onclick = () => {
    if (window.topoShell && window.topoShell.openExternal) window.topoShell.openExternal(ABOUT_URL);
    else window.open(ABOUT_URL, '_blank');
  };
  const aboutUpdate = ov.querySelector('#aboutUpdate');
  if (aboutUpdate && updateBridge()) {
    aboutUpdate.hidden = false;
    aboutUpdate.onclick = () => runUpdateCheck(aboutUpdate);
  }
}

/* ================= 在线升级（桌面版；源：GitHub Releases 54gogogo10/nettopo） =================
 * 检查/下载/SHA256 校验/换入全部在主进程完成，渲染层只发起与展示进度。
 * 发布约定见 README「在线升级」节：tag 与 package.json 版本同为 1.0.0-<YYYYMMDD><字母>。 */
const updateBridge = () => window.topoUpdate || null;
let updateBarEl = null, updateTextEl = null; // 下载进度条当前引用（升级弹窗存活时非空）

/** 检查更新（关于弹窗按钮入口） */
async function runUpdateCheck(btn) {
  const bridge = updateBridge();
  if (!bridge) { toast('在线升级需要桌面版（Electron）环境'); return; }
  if (btn) { btn.disabled = true; btn.textContent = '检查中…'; }
  let r = null;
  try { r = await bridge.check(); } catch (e) { r = null; }
  if (btn) { btn.disabled = false; btn.textContent = '检查更新'; }
  if (!r || !r.ok) { toast((r && r.error) || '检查更新失败'); return; }
  if (r.update) {
    const aboutOv = $('#modalRoot').lastElementChild; // 关闭「关于」弹窗（如有）再展示升级弹窗
    if (aboutOv) aboutOv.remove();
    showUpdateDialog(r);
    return;
  }
  if (r.reason === 'version-format') {
    // 版本号无法解析（如发布改用其它命名）：不自动升级，引导到发布页人工确认
    if (confirm('无法自动比对版本号（发布页最新：' + ((r.latest && r.latest.version) || '?') + '）。是否打开发布页确认？')) openReleasePage(r.latest && r.latest.url);
  } else {
    toast('已是最新版本（' + (r.current || '') + '）');
  }
}

function openReleasePage(url) {
  // 发布页地址来自升级检查响应（外部数据）：限定 GitHub 发布/仓库域 + https，防响应被篡改后
  // 触发 file:/ms-msdt: 等危险协议处理器（openExternal 由系统协议分发）
  let u = String(url || '').trim();
  if (!/^https:\/\/github\.com\/[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+(?:[/?#].*)?$/i.test(u)) {
    u = 'https://github.com/54gogogo10/nettopo/releases';
  }
  if (window.topoShell && window.topoShell.openExternal) window.topoShell.openExternal(u);
  else window.open(u, '_blank');
}

/** 「发现新版本」弹窗：展示版本与发布说明，一键下载校验后重启升级 */
function showUpdateDialog(res) {
  const latest = res.latest || {};
  openModal({
    title: '发现新版本',
    submit: '稍后再说',
    onSubmit: () => {},
    fields: []
  });
  const ov = $('#modalRoot').lastElementChild;
  const modal = ov.querySelector('.modal');
  modal.style.width = '560px';
  const form = ov.querySelector('form');
  const body = document.createElement('div');
  body.innerHTML = `
  <div class="about-body">
    <div class="about-title">新版本 ${U.escHtml(latest.version || '')} 可用（当前 ${U.escHtml(res.current || '')}）</div>
    <pre class="about-license" style="max-height:180px;overflow:auto;white-space:pre-wrap;word-break:break-word">${U.escHtml(String(latest.notes || '').slice(0, 2000)) || '（发布说明见发布页）'}</pre>
    <div class="about-actions" id="updActions">
      <button type="button" class="tb primary" id="updGo">立即升级</button>
      <button type="button" class="tb" id="updCancel" hidden>取消下载</button>
      <button type="button" class="tb" id="updPage">去发布页</button>
    </div>
    <div class="about-actions" id="updDone" hidden>
      <button type="button" class="tb primary" id="updRestart">立即重启升级</button>
      <button type="button" class="tb" id="updLater">稍后手动升级</button>
    </div>
    <div id="updProgressWrap" hidden style="margin-top:8px">
      <div style="height:8px;border-radius:4px;background:var(--panel2,#e2e8f0);overflow:hidden"><div id="updBar" style="height:100%;width:0;background:#4f46e5;transition:width .2s"></div></div>
      <div id="updText" style="font-size:12px;color:var(--muted,#64748b);margin-top:4px">准备下载…</div>
    </div>
    <div class="about-note">升级包经 SHA256 校验后才会安装；安装时程序会自动重启。</div>
  </div>`;
  const updHost = form.querySelector('.mf-body');
  if (updHost) updHost.appendChild(body);
  else form.insertBefore(body, form.querySelector('.m-actions'));
  updateBarEl = ov.querySelector('#updBar');
  updateTextEl = ov.querySelector('#updText');
  const bridge = updateBridge();
  const actions = ov.querySelector('#updActions'), done = ov.querySelector('#updDone'), wrap = ov.querySelector('#updProgressWrap');
  const goBtn = ov.querySelector('#updGo');
  const cancelBtn = ov.querySelector('#updCancel');
  if (cancelBtn) cancelBtn.onclick = async () => {
    cancelBtn.disabled = true;
    cancelBtn.textContent = '正在取消…';
    try { await bridge.cancel(); } catch (e) { /* 取消请求失败由下载结果兜底 */ }
  };
  if (goBtn) goBtn.onclick = async () => {
    if (!bridge) return;
    goBtn.disabled = true;
    goBtn.textContent = '下载中…';
    if (cancelBtn) { cancelBtn.hidden = false; cancelBtn.disabled = false; cancelBtn.textContent = '取消下载'; }
    wrap.hidden = false;
    let r = null;
    try { r = await bridge.download(res.assets || null); } catch (e) { r = null; }
    if (cancelBtn) cancelBtn.hidden = true;
    if (r && r.ok) {
      actions.hidden = true;
      done.hidden = false;
      if (updateTextEl) updateTextEl.textContent = '升级包校验通过，可以重启升级';
    } else {
      goBtn.disabled = false;
      goBtn.textContent = '重试升级';
      if (updateTextEl) updateTextEl.textContent = (r && r.error) || '下载失败';
      if (r && r.manual && bridge.reveal) { try { await bridge.reveal(); } catch (e) { /* ignore */ } }
    }
  };
  const restartBtn = ov.querySelector('#updRestart');
  if (restartBtn) restartBtn.onclick = async () => {
    restartBtn.disabled = true;
    let ar = null;
    try { ar = await bridge.apply(); } catch (e) { ar = null; }
    if (ar && ar.ok) {
      toast(ar.warn || '即将重启完成升级…');
      if (restartBtn) restartBtn.textContent = '正在重启…';
    } else {
      restartBtn.disabled = false;
      toast((ar && ar.error) || '升级失败');
      if (ar && ar.manual && bridge.reveal) { try { await bridge.reveal(); } catch (e) { /* ignore */ } }
    }
  };
  const pageBtn = ov.querySelector('#updPage');
  if (pageBtn) pageBtn.onclick = () => openReleasePage(latest.url);
  const laterBtn = ov.querySelector('#updLater');
  if (laterBtn) laterBtn.onclick = () => { if (bridge && bridge.reveal) { try { bridge.reveal(); } catch (e) { /* ignore */ } } toast('升级包已保留，可随时手动安装'); };
}

/* 下载进度推送（主进程 → 进度条）；弹窗关闭后引用失效自动静默 */
if (window.topoUpdate && window.topoUpdate.onProgress) {
  window.topoUpdate.onProgress((p) => {
    if (!updateBarEl || !updateBarEl.isConnected) return;
    const total = Math.max(0, (p && p.total) || 0), got = Math.max(0, (p && p.received) || 0);
    const pct = total > 0 ? Math.min(100, Math.round(got / total * 100)) : 0;
    updateBarEl.style.width = pct + '%';
    if (updateTextEl && updateTextEl.isConnected) {
      updateTextEl.textContent = total > 0
        ? ('下载中 ' + pct + '%（' + U.fmtSize(got) + ' / ' + U.fmtSize(total) + '）')
        : ('已下载 ' + U.fmtSize(got));
    }
  });
}
/* 启动静默检查发现新版本：轻提示（主进程启动 30s 后检查一次） */
if (window.topoUpdate && window.topoUpdate.onAvailable) {
  window.topoUpdate.onAvailable((info) => {
    if (info && info.version) toast('发现新版本 ' + info.version + '，可在「帮助 → 关于」中升级');
  });
}


/* ================= 事件接线 ================= */
function wire() {
  U.fillIcons();
  installDialogA11y();

  // ---- 工具栏下拉菜单（文件 / 编辑 / 布局 / 导出） ----
  const loadSample = () => {
    loadGraph(M.textToGraph(M.SAMPLE_CSV), '已载入示例拓扑：9 台设备、10 条链路'); // 是否覆盖由 loadGraph 内确认框处理
  };
  const togglePlace = () => setMode(state.mode === 'place' ? 'normal' : 'place');
  const toggleLink = () => setMode(state.mode === 'link' ? 'normal' : 'link');

  const menuFile = () => [
    { ic: 'fileplus', label: '新建空白画布', act: newGraph },
    { ic: 'upload', label: '导入表格…', act: () => $('#fileInput').click() },
    { ic: 'search', label: '从邻居表导入（LLDP/CDP）…', act: openNeighborImport },
    { ic: 'grid', label: '拓扑自动发现…', act: openTopoDiscovery },
    { ic: 'wand', label: '载入示例拓扑', act: loadSample },
    { sep: true },
    { ic: 'save', label: '保存工程…', act: saveProject },
    { ic: 'folder', label: '打开工程…', act: () => $('#projInput').click() },
    { ic: 'git', label: '对比工程…', act: openProjectDiff },
    { ic: 'clock', label: '自动备份工程…', act: openAutoBackup },
    { ic: 'archive', label: '备份管理…', act: openBackupManager }
  ];
  const menuEdit = () => [
    { ic: 'node', label: '添加设备', active: state.mode === 'place', act: togglePlace },
    { ic: 'link', label: '添加连线', active: state.mode === 'link', act: toggleLink },
    { ic: 'edit', label: '添加文本框', act: () => { const c = viewCenter(); addTextAt(c.x, c.y); } },
    { ic: 'layers', label: '添加区域…', act: () => { const c = viewCenter(); addRegionAt(c.x, c.y); } },
    { ic: 'fileplus', label: '从模板添加设备…', act: openTemplatePicker },
    { sep: true },
    { ic: 'edit', label: '对齐 / 分布选中…', act: openAlign },
    { ic: 'edit', label: '批量重命名…', act: openRename },
    { ic: 'edit', label: 'IP 批量改段…', act: openIpRenumber },
    { ic: 'wand', label: 'IP 子网计算器…', act: openSubnetCalc },
    { ic: 'list', label: '接口总表…', act: openIfTable },
    { ic: 'grid', label: 'IP 地址管理…', act: openIpam },
    { sep: true },
    { ic: 'tag', label: '自定义字段…', act: openCustomFields },
    { ic: 'grid', label: '机柜视图（U 位）…', act: openRackView },
    { sep: true },
    { ic: 'tag', label: '类型管理…', act: openTypeManager },
    { ic: 'trash', label: '删除选中', danger: true, act: () => deleteSelection() }
  ];
  const menuLayout = () => [
    { ic: 'layout', label: '自动布局（力导向）(L)', act: () => autoLayout() },
    { ic: 'layout', label: '环形布局', act: () => applyLayoutPreset('ring') },
    { ic: 'layout', label: '分层布局（按类型）', act: () => applyLayoutPreset('layer') },
    { ic: 'layout', label: '三层架构布局（核心-汇聚-接入）', act: () => applyLayoutPreset('tier') },
    { ic: 'layout', label: '拓扑分层布局（最少交叉）', act: () => applyLayoutPreset('topo') },
    { ic: 'layout', label: '网格布局', act: () => applyLayoutPreset('grid') },
    { sep: true },
    { ic: 'fit', label: '适应视图 (F)', act: () => renderer.fit() },
    { ic: 'git', label: '直角布线（正交走线）' + (state.orthoLinks ? ' ✓' : ''), act: () => {
      state.orthoLinks = !state.orthoLinks;
      try { localStorage.setItem('nettopo.orthoLinks', state.orthoLinks ? '1' : '0'); } catch (e) { /* ignore */ }
      renderer.orthoLinks = state.orthoLinks;
      renderer.update();
      saveGraph();
      toast(state.orthoLinks ? '已切换为直角布线（PDF/PNG 导出同步）' : '已切换为直线布线');
    } },
    { ic: 'locate', label: '路径分析…', act: openPathAnalysis },
    { ic: 'grid', label: '网段分析…', act: openSubnetAnalysis },
    { sep: true },
    { ic: 'shield', label: '拓扑校验', act: runValidation },
    { ic: 'shield', label: '单点故障分析', act: openSpofAnalysis },
    { ic: 'layers', label: '规划核对（规划 vs 配置）…', act: () => openPlanCheck() }
  ];
  const menuMonitor = () => [
    { ic: 'pulse', label: '运维工作台（今日待办）…', act: () => openWorkbench() },
    { ic: 'grid', label: '监控中心…', act: () => openMonitorCenter() },
    { sep: true },
    { ic: 'layers', label: '监控视图', sub: [
      { ic: 'pulse', label: (monOverlayOn() ? '✓ ' : '') + '监控状态叠加（节点角标）', act: () => {
        const on = !monOverlayOn();
        try { localStorage.setItem(MON_OVERLAY_KEY, on ? '1' : '0'); } catch (e) { /* ignore */ }
        if (on) seedMonOverlay(); else syncMonOverlay();
        toast(on ? '已开启监控状态叠加：节点右上角显示状态圆点' : '已关闭监控状态叠加');
      } },
      { ic: 'pulse', label: (linkFlowOn() ? '✓ ' : '') + '链路流量叠加（连线徽标）', act: () => {
        const on = !linkFlowOn();
        try { localStorage.setItem(LINK_FLOW_KEY, on ? '1' : '0'); } catch (e) { /* ignore */ }
        if (on) seedLinkFlow(); else syncLinkFlow();
        toast(on ? '已开启链路流量叠加：连线中点显示实时利用率（需设备开启「接口流量」SNMP 采集）' : '已关闭链路流量叠加');
      } },
      { ic: 'link', label: (linkOverlayOn() ? '✓ ' : '') + '链路状态叠加（连线着色）', act: () => {
        const on = !linkOverlayOn();
        try { localStorage.setItem(LINK_OVERLAY_KEY, on ? '1' : '0'); } catch (e) { /* ignore */ }
        syncLinkMonOverlay();
        toast(on ? '已开启链路状态叠加：连通绿 / 中断红（虚线闪烁）/ 未知灰' : '已关闭链路状态叠加');
      } },
      { ic: 'clock', label: '监控历史回放…', act: () => openUptimeReplay() }
    ] },
    { ic: 'pulse', label: '采集与告警', sub: [
      { ic: 'pulse', label: '设备监控（静默采集）…', act: () => {
        const selId = state.sel && state.sel.kind === 'node' ? state.sel.id : (renderer.selIds && renderer.selIds.size ? [...renderer.selIds][0] : '');
        if (selId) openMonitorConfig(selId); else toast('请先选中一台设备，或右键设备进入');
      } },
      { ic: 'link', label: '链路连通性监测…', act: openLinkMonitor },
      { sep: true },
      { ic: 'bell', label: '告警等级与提示音…', act: openAlertSoundConfig },
      { ic: 'bell', label: '告警外发（Webhook）…', act: openWebhookConfig }
    ] },
    { ic: 'archive', label: '配置与日志', sub: [
      { ic: 'doc', label: '监控日志…', act: () => {
        const selId = state.sel && state.sel.kind === 'node' ? state.sel.id : '';
        openMonitorLogs(selId || '');
      } },
      { ic: 'archive', label: '配置备份…', act: () => {
        const selId = state.sel && state.sel.kind === 'node' ? state.sel.id : '';
        openConfigBackups(selId || '');
      } },
      { ic: 'search', label: '配置全文检索…', act: () => openConfigSearch('') },
      { sep: true },
      { ic: 'archive', label: '配置合规检查…', act: () => openComplianceCheck() },
      { ic: 'terminal', label: '配置变更下发…', act: () => openConfigDeploy() }
    ] },
    { ic: 'doc', label: '巡检与报表', sub: [
      { ic: 'doc', label: '巡检报告（一键生成）…', act: () => openInspectionReport() },
      { ic: 'pulse', label: '可用性报表（SLA）…', act: () => openSlaReport() },
      { ic: 'grid', label: '容量趋势与 95th 报表…', act: () => openCapacityReport() },
      { ic: 'shield', label: '故障取证与复盘…', act: () => openEvidenceCenter() },
      { ic: 'grid', label: '批量巡检（只读命令）…', act: () => openBatchInspect() }
    ] },
    { ic: 'terminal', label: '诊断与协议', sub: [
      { ic: 'clock', label: '诊断工具箱（Ping / 路由 / 端口 / SNMP）…', act: () => openDiagTools() },
      { ic: 'search', label: 'MAC/ARP 终端定位…', act: () => openMacTrace() },
      { sep: true },
      { ic: 'grid', label: '端口与线缆台账…', act: () => openPortLedger() },
      { ic: 'grid', label: '二层拓扑推断（SNMP 转发表）…', act: () => openL2Infer() },
      { ic: 'pulse', label: '三层邻居与协议视图（BGP / OSPF）…', act: () => openProtoNeighbors() }
    ] },
    { ic: 'server', label: '服务与凭据', sub: [
      { ic: 'server', label: '网络服务（TFTP / FTP / Syslog / Trap）…', act: openNetServices },
      { sep: true },
      { ic: 'shield', label: '凭据库…', act: () => openCredManager() },
      { ic: 'shield', label: '设备纳管预配…', act: () => openOnboardWizard() }
    ] },
    { sep: true },
    { ic: 'tray', label: '托盘常驻（关闭窗口后台继续监控）', act: async () => {
      if (!window.topoMonitor || !window.topoMonitor.setTray) { toast('托盘常驻需要桌面版软件'); return; }
      let cur = false;
      try { const s = await window.topoMonitor.getSettings(); cur = !!(s && s.tray); } catch (e) {}
      const r = await window.topoMonitor.setTray(!cur);
      toast(r && r.ok ? (r.enabled ? '已启用托盘常驻：关闭窗口后监控在后台继续，点击托盘图标恢复' : '已关闭托盘常驻') : '设置失败');
    } }
  ];
  const menuAI = () => [
    { ic: 'wand', label: '解析设备配置…', act: () => openAiAnalysis('config') },
    { ic: 'list', label: '解析设备日志…', act: () => openAiAnalysis('logs') },
    { ic: 'clock', label: '巡检日报定时…', act: openAiDailySchedule },
    { sep: true },
    { ic: 'clock', label: '分析记录…', act: openAiHistory },
    { ic: 'cloud', label: 'AI 设置…', act: openAiSettings }
  ];
  const menuView = () => [
    { ic: 'eye', label: '链路标注', active: state.showLabels, act: toggleLabels },
    { ic: 'monitor', label: '终端设备', active: !state.hideTerminals, act: toggleHideTerminals },
    { ic: 'layers', label: '子网分组', active: state.showSubnets, act: toggleSubnets },
    { ic: 'image', label: state.underlay ? ('底图：' + (state.underlay.name || '已导入')) : '机房平面图底图…', act: () => openUnderlayPanel() },
    { ic: 'layers', label: '规划态视图', sub: [
      { ic: 'layers', label: '显示全部', active: state.planView === 'all', act: () => setPlanView('all') },
      { ic: 'layers', label: '仅看规划中', active: state.planView === 'plan', act: () => setPlanView('plan') },
      { ic: 'layers', label: '仅看现状', active: state.planView === 'actual', act: () => setPlanView('actual') }
    ] },
    { ic: 'eye', label: '界面缩放', sub: [0.9, 1, 1.1, 1.25, 1.5].map(z => ({
      ic: 'grid', label: Math.round(z * 100) + '%',
      active: Math.abs(state.uiZoom - z) < 0.01,
      act: () => setUiZoom(z)
    })) },
    { sep: true },
    { ic: 'pulse', label: '监控大屏模式（值班投屏）', act: openDashboard },
    { ic: 'undo', label: state.downLinks.size ? '清除故障标记（' + state.downLinks.size + '）' : '清除故障标记', act: clearDownLinks },
    { ic: 'close', label: '清除路径高亮', active: !!renderer.pathHl, act: clearPathHl }
  ];
  const menuExport = () => [
    { ic: 'csv', label: '导出 CSV 表格', act: exportCSV },
    { ic: 'xlsx', label: '导出 Excel 表格', act: exportXlsx },
    { ic: 'cloud', label: '导出交互式拓扑 HTML（可点击看详情）', act: exportInteractiveHtml },
    { ic: 'archive', label: '导出资产清单（Excel）', act: exportInventory },
    { ic: 'pdf', label: '导出 PDF', act: exportPdf },
    { ic: 'image', label: '导出图片（PNG / SVG）', act: openImageExport },
    { ic: 'copy', label: '复制图片到剪贴板', act: copyImageToClipboard },
    { ic: 'visio', label: '导出 Visio', act: exportVisio },
    { sep: true },
    { ic: 'list', label: '导出设计报告（HTML）', act: exportReport },
    { ic: 'code', label: '生成设备配置…', act: openConfigGen },
    { ic: 'list', label: '导出 IP 规划清单…', act: openIpPlan }
  ];
  const MENU_DEFS = [
    { id: 'btnDropFile', label: '文件', items: menuFile },
    { id: 'btnDropEdit', label: '编辑', items: menuEdit },
    { id: 'btnDropLayout', label: '布局', items: menuLayout },
    { id: 'btnDropView', label: '显示', items: menuView },
    { id: 'btnDropMonitor', label: '监控', items: menuMonitor },
    { id: 'btnDropAI', label: 'AI', items: menuAI },
    { id: 'btnDropExport', label: '导出', items: menuExport }
  ];
  for (const m of MENU_DEFS) {
    const btn = $('#' + m.id);
    if (btn) btn.onclick = (e) => openDrop(e.currentTarget, m.items());
  }
  const cmdBtn = $('#btnCmd');
  if (cmdBtn) cmdBtn.onclick = openCommandPalette;
  initCommandPalette(MENU_DEFS);

  $('#btnEmptyImport').onclick = () => $('#fileInput').click();
  $('#fileInput').addEventListener('change', (e) => {
    const f = e.target.files[0];
    if (f) handleImport(f).catch(err => toast('读取文件失败：' + err.message));
    e.target.value = '';
  });
  $('#btnEmptySample').onclick = loadSample;
  $('#projInput').addEventListener('change', (e) => {
    const f = e.target.files[0];
    if (f) loadProject(f).catch(err => toast('打开工程失败：' + err.message));
    e.target.value = '';
  });
  $('#btnEmptyNew').onclick = () => {
    newGraph();
    setMode('place'); // 直接进入放置模式，点击画布即可添加第一台设备
    setHint('放置模式：点击画布空白处放置设备；Esc 或右键取消');
  };

  $('#btnUndo').onclick = undo;
  $('#btnRedo').onclick = redo;
  $('#btnTheme').onclick = toggleTheme;
  $('#btnHelp').onclick = openHelp;
  // 界面语言切换：菜单 / 右键菜单 / 提示在下次打开时经 t() 生效，工具栏铬件立即生效
  const switchLang = (l) => {
    if (!globalThis.TopoI18n) return;
    const prev = TopoI18n.getLang();
    if (TopoI18n.setLang(l) === prev) return;
    TopoI18n.applyChrome();
    toast(l === 'en' ? '已切换为英文界面（Language switched to English）' : '已切换为中文界面（Language switched to Chinese）');
  };
  const exportLangPack = () => {
    if (!globalThis.TopoI18n) return;
    const pack = TopoI18n.exportPack();
    U.download('nettopo-english-langpack.json', new Blob([JSON.stringify(pack, null, 2)], { type: 'application/json' }));
    toast('已导出语言包（' + pack.count + ' 条词条）');
  };
  const importLangPack = () => {
    if (!globalThis.TopoI18n) return;
    const inp = document.createElement('input');
    inp.type = 'file';
    inp.accept = '.json,application/json';
    inp.onchange = () => {
      const f = inp.files && inp.files[0];
      if (!f) return;
      const rd = new FileReader();
      rd.onload = () => {
        let obj = null;
        try { obj = JSON.parse(String(rd.result)); } catch (e) { toast('语言包导入失败：不是有效的 JSON'); return; }
        const r = TopoI18n.importPack(obj, 'merge');
        if (!r || !r.ok) { toast('导入失败：' + ((r && r.error) || '格式不正确')); return; }
        TopoI18n.applyChrome();
        if (r.persisted === false) toast('语言包已临时生效（' + r.count + ' 条），但保存失败（浏览器存储空间不足）：重启后将丢失', 'warn');
        else toast('语言包已导入：' + r.count + ' 条词条' + (r.dropped ? '，丢弃 ' + r.dropped + ' 条不合法项' : ''));
      };
      rd.readAsText(f, 'utf8');
    };
    inp.click();
  };
  if (globalThis.TopoI18n && TopoI18n.getLang() !== 'zh') TopoI18n.applyChrome();
  $('#btnLang').onclick = (e) => {
    const cur = globalThis.TopoI18n ? TopoI18n.getLang() : 'zh';
    openDrop(e.currentTarget, [
      { ic: 'web', label: '中文（简体）', active: cur === 'zh', act: () => switchLang('zh') },
      { ic: 'web', label: 'English', active: cur === 'en', act: () => switchLang('en') },
      { sep: true },
      { ic: 'download', label: '导出语言包…', act: exportLangPack },
      { ic: 'upload', label: '导入语言包…', act: importLangPack },
      { ic: 'undo', label: '恢复内建词典', act: () => { if (!globalThis.TopoI18n) return; TopoI18n.clearPack(); TopoI18n.applyChrome(); toast('已恢复内建词典（用户语言包已清除）'); } }
    ]);
  };
  $('#btnAbout').onclick = openAbout;

  $('#zIn').onclick = () => renderer.zoomBy(1.25);
  $('#zOut').onclick = () => renderer.zoomBy(0.8);
  $('#zFit').onclick = () => renderer.fit();

  $('#btnPanel').onclick = () => togglePanel();
  $('#panelOpen').onclick = () => togglePanel();

  $$('.tab').forEach(t => t.addEventListener('click', () => {
    state.tab = t.getAttribute('data-tab');
    $$('.tab').forEach(x => x.classList.toggle('active', x === t));
    refreshPanel();
  }));
  // 侧栏搜索防抖（150ms）：数千设备时逐字符全量重建列表明显卡顿
  let _panelSearchTimer = null;
  $('#searchInput').addEventListener('input', (e) => {
    state.search = e.target.value;
    if (_panelSearchTimer) clearTimeout(_panelSearchTimer);
    _panelSearchTimer = setTimeout(() => { _panelSearchTimer = null; refreshPanel(); }, 150);
  });

  // 画布快速搜索（Ctrl+F 呼出）：输入即搜，Enter/↑/↓ 循环定位，点击结果直接跳转
  $('#qsInput').addEventListener('input', () => {
    qsMatches = U.searchTopology(state.nodes, state.links, $('#qsInput').value, 20);
    qsLastQuery = $('#qsInput').value;
    qsIdx = -1;
    renderQsList();
  });
  $('#qsInput').addEventListener('keydown', (e) => {
    e.stopPropagation(); // 输入框内按键不触发全局快捷键
    if (e.key === 'Enter') { e.preventDefault(); quickSearchNext(e.shiftKey ? -1 : 1); }
    else if (e.key === 'ArrowDown') { e.preventDefault(); quickSearchNext(1); }
    else if (e.key === 'ArrowUp') { e.preventDefault(); quickSearchNext(-1); }
    else if (e.key === 'Escape') { e.preventDefault(); closeQuickSearch(); }
  });
  $('#qsClose').onclick = closeQuickSearch;
  $('#qsList').addEventListener('click', (e) => {
    const it = e.target.closest('.qs-item');
    if (it) qsJump(parseInt(it.dataset.i, 10));
  });

  document.addEventListener('pointerdown', (e) => {
    if (!$('#ctx').classList.contains('hidden') && !e.target.closest('#ctx')) closeCtx();
    const drop = $('#drop');
    if (!drop.classList.contains('hidden')) {
      const anchor = drop._anchor;
      const inDrop = e.target.closest && e.target.closest('#drop');
      const inAnchor = anchor && e.target.closest && e.target.closest('#' + anchor.id);
      if (!inDrop && !inAnchor) closeDrop();
    }
  }, true);

  // hintBar：点击任意位置关闭（pointerdown + mousedown + click 三重兼容）
  const closeHint = (e) => { e.stopPropagation(); e.preventDefault(); setMode('normal'); };
  $('#hintBar').addEventListener('pointerdown', closeHint);
  $('#hintBar').addEventListener('mousedown', closeHint);
  $('#hintBar').addEventListener('click', closeHint);

  // 多图纸页签：单击切换 · 双击重命名 · 右键删除 · ＋ 新建
  const sheetTabs = $('#sheetTabs');
  if (sheetTabs) {
    sheetTabs.addEventListener('click', (e) => {
      const t = e.target.closest('.sheet-tab');
      if (t) switchSheet(parseInt(t.dataset.idx, 10));
    });
    sheetTabs.addEventListener('dblclick', (e) => {
      const t = e.target.closest('.sheet-tab');
      if (t) renameSheet(parseInt(t.dataset.idx, 10));
    });
    sheetTabs.addEventListener('contextmenu', (e) => {
      e.preventDefault();
      const t = e.target.closest('.sheet-tab');
      if (t) removeSheet(parseInt(t.dataset.idx, 10));
    });
  }
  const sheetAdd = $('#sheetAdd');
  if (sheetAdd) sheetAdd.onclick = () => addSheet();

  // 全局兜底（pointerdown + mousedown 双兼容）
  const exitOnBlank = (e) => {
    if (state.mode === 'normal') return;
    if (state.mode === 'place') return; // 放置模式点击空白 = 放置设备，不退出
    const t = e.target;
    const keep = t && t.closest && t.closest('.node, .link, .modal, #toolbar, #panel, #hintBar, #ctx, #empty, #selCard, #zoomCtl');
    if (!keep) setMode('normal');
  };
  document.addEventListener('pointerdown', exitOnBlank, true);
  document.addEventListener('mousedown', exitOnBlank, true);

  document.addEventListener('keydown', (e) => {
    // Ctrl+F 画布快速搜索：即便焦点在输入框（面板搜索等）也优先呼出
    if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'f') { e.preventDefault(); openQuickSearch(); return; }
    // Ctrl+K 命令面板：同样不受焦点限制（输入框里也能唤出）
    if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'k') { e.preventDefault(); openCommandPalette(); return; }
    const tag = (e.target.tagName || '').toLowerCase();
    if (tag === 'input' || tag === 'textarea' || tag === 'select') return;
    if (state.mode !== 'normal') {
      // 模式中按任意键退出（Esc 或其他键均可）
      setMode('normal');
      return;
    }
    if (e.key === 'Escape') {
      closeDrop();
      closeCtx();
      select(null, null);
      return;
    }
    // 弹窗 / 右键菜单打开时不响应画布快捷键：焦点在其按钮上时 Delete/方向键/Ctrl+A
    // 不得误删画布选中物或微调节点（Esc 在守卫之前处理——右键菜单开着时按 Esc 要能关菜单）
    if (document.querySelector('.overlay:not(.hidden)') || !$('#ctx').classList.contains('hidden')) return;
    if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'n') { e.preventDefault(); newGraph(); return; }
    if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'z') {
      e.preventDefault();
      if (e.shiftKey) redo(); else undo();
      return;
    }
    if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'y') { e.preventDefault(); redo(); return; }
    if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'c') { e.preventDefault(); copySelection(); return; }
    if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'v') { e.preventDefault(); pasteClipboard(); return; }
    if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'a') { e.preventDefault(); selectAllNodes(); return; }
    if (e.key.indexOf('Arrow') === 0 && renderer.selectedNodes().length) {
      e.preventDefault();
      nudgeSelection(e.key, e.shiftKey ? 10 : 1);
      return;
    }
    if (e.key === 'Delete' || e.key === 'Backspace') { deleteSelection(); return; }
    if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 's') { e.preventDefault(); saveProject(); return; }
    if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'e') { e.preventDefault(); $('#btnDropExport').click(); return; }
    if ((e.ctrlKey || e.metaKey) && e.shiftKey && e.key.toLowerCase() === 'l') { e.preventDefault(); toggleLabels(); return; }
    // 裸字母快捷键只认无修饰键：Ctrl+L/Ctrl+F 等组合键（浏览器地址栏/查找）不得触发自动布局/适应视图
    if (!(e.ctrlKey || e.metaKey || e.altKey)) {
      if (e.key.toLowerCase() === 'l') { autoLayout(); return; }
      if (e.key.toLowerCase() === 'f') { renderer.fit(); return; }
    }
    if (e.key === '+' || e.key === '=') { renderer.zoomBy(1.25); return; }
    if (e.key === '-') { renderer.zoomBy(0.8); return; }
  });

  // ---- 后台监控实时状态（侧栏标记；任务 key 为 deviceId@host，按设备聚合） ----
  /* ---- 拓扑画布监控状态叠加（监控 ▾「监控状态叠加」开关，localStorage 记忆）：
     节点右上角状态圆点（绿=在线 / 红=离线·告警 / 橙=连接中，无任务不显示），数据复用 state.monitorStatus ---- */
  const MON_OVERLAY_KEY = 'nettopo.monOverlay';
  const monOverlayOn = () => { try { return localStorage.getItem(MON_OVERLAY_KEY) === '1'; } catch (e) { return false; } };
  let monOverlayRaf = 0;
  const syncMonOverlay = () => {
    if (monOverlayRaf || !window.topoMonitor) return;
    monOverlayRaf = requestAnimationFrame(() => {
      monOverlayRaf = 0;
      const on = monOverlayOn();
      const NS = 'http://www.w3.org/2000/svg';
      for (const n of state.nodes) {
        const g = renderer.nodeEls && renderer.nodeEls.get(n.id);
        if (!g || !g.isConnected) continue;
        const old = g.querySelector('.mon-dot');
        const ms = on ? state.monitorStatus[n.id] : null;
        const st = ms && ms.state;
        if (!st) { if (old) old.remove(); continue; }
        const cls = st === 'alert' || st === 'offline' || st === 'error' ? 'alert'
          : (st === 'connecting' || st === 'reconnecting') ? 'pending' : 'ok';
        if (old) {
          if (old.getAttribute('class') === 'mon-dot ' + cls) continue;
          old.remove();
        }
        const dot = document.createElementNS(NS, 'circle');
        dot.setAttribute('class', 'mon-dot ' + cls);
        dot.setAttribute('cx', String((Number(n.w) || U.NODE_W) - 2));
        dot.setAttribute('cy', '-2');
        dot.setAttribute('r', '6');
        g.appendChild(dot);
      }
    });
  };
  const seedMonOverlay = async () => {
    if (!window.topoMonitor || !window.topoMonitor.overview) return;
    try {
      const o = await window.topoMonitor.overview();
      if (!o || !o.ok) return;
      for (const j of (o.jobs || [])) {
        const did = j.deviceId || deviceIdFromMonitorKey(j.key);
        if (!did) continue;
        const ms = { state: null, text: '', perHost: {} };
        ms.perHost[j.host || ''] = { state: j.state, text: j.text || '', since: j.since, probeOk: j.probeOk, alert: j.alert, backup: j.backup };
        ms.state = aggregateMonitorState(ms.perHost);
        state.monitorStatus[did] = ms;
      }
      syncMonOverlay();
      refreshPanel();
    } catch (e) { /* ignore */ }
  };
  if (monOverlayOn()) seedMonOverlay();
  // 供 __topo 顶层导出桥接（函数为 wire 作用域私有，顶层无法直接引用）
  globalThis.__monOverlay = { sync: () => syncMonOverlay(), seed: () => seedMonOverlay() };

  /* ---- 监控历史回放（监控 ▾ 监控视图）：拖时间轴看过去 7 天任意时刻的设备在线状态着色 ----
   * 数据 = 在线率 10 分钟明细采样（UptimeStore，键 deviceId@host）。回放把该时刻的状态写入
   * state.monitorStatus 后走既有「监控状态叠加」渲染；进入前保存原状态、退出时还原——
   * 不写盘、不碰实时监控任务。链路历史不入画布（v1，链路事件在时间线可查）。 */
  let replayActive = null; // { saved: {deviceId: ms 原状态}, at }
  const REPLAY_LOOKBACK = 30 * 60000; // 采样回看窗口：该时刻前 30 分钟内的最后一桶才算数
  const replayStatesAt = (series, at) => {
    const out = { states: {}, on: 0, off: 0, unk: 0 };
    const seen = new Set();
    for (const key of Object.keys(series)) {
      const did = String(key).split('@')[0];
      if (seen.has(did)) continue;
      seen.add(did);
      const arr = series[key] || [];
      let last = null;
      for (const s of arr) { if (s[0] <= at) last = s; else break; }
      if (!last || at - last[0] > REPLAY_LOOKBACK) { out.unk++; continue; }
      const st = last[1] ? 'ok' : 'offline';
      out.states[did] = st;
      if (st === 'ok') out.on++; else out.off++;
    }
    // 有监控配置但没有任何采样的设备：计入「无数据」（画布上无角标）
    for (const did of Object.keys(state.monitorCfg || {})) {
      if (!seen.has(did)) out.unk++;
    }
    return out;
  };
  const replayRestore = () => {
    if (!replayActive) return;
    for (const [did, ms] of Object.entries(replayActive.saved || {})) {
      if (ms) state.monitorStatus[did] = ms; else delete state.monitorStatus[did];
    }
    // 还原进入回放前的叠加开关偏好
    if (replayActive.overlayPrev != null) { try { localStorage.setItem(MON_OVERLAY_KEY, replayActive.overlayPrev); } catch (e) { /* ignore */ } }
    replayActive = null;
    const btn = document.getElementById('urToggle');
    if (btn) { btn.textContent = '进入回放'; }
    const lbl = document.getElementById('urTime');
    if (lbl) lbl.textContent = '已退出回放，画布恢复实时监控状态';
    syncMonOverlay();
  };
  const openUptimeReplay = async () => {
    if (!window.topoMonitor || !window.topoMonitor.uptime) { toast('历史回放需要桌面版（Electron）环境'); return; }
    let series = null;
    try {
      const r = await window.topoMonitor.uptime();
      if (!r || !r.ok || !r.series) { toast('暂无在线率采样数据（先开启设备监控的在线探测）'); return; }
      series = r.series;
    } catch (e) { toast('读取在线率采样失败'); return; }
    const keys = Object.keys(series);
    if (!keys.length) { toast('暂无在线率采样数据（先开启设备监控的在线探测）'); return; }
    let lo = Infinity, hi = -Infinity;
    for (const k of keys) for (const s of (series[k] || [])) { if (s[0] < lo) lo = s[0]; if (s[0] > hi) hi = s[0]; }
    if (!Number.isFinite(lo) || !Number.isFinite(hi)) { toast('暂无在线率采样数据'); return; }
    replayRestore();
    const STEP = 600000;
    const max = Math.floor(hi / STEP) * STEP;
    const min = Math.max(lo - STEP, max - 7 * 86400000);
    const rootNode = $('#modalRoot');
    const ov = document.createElement('div');
    ov.className = 'overlay';
    ov.innerHTML = `
      <div class="modal ws-dialog" role="dialog" style="width:640px">
        <h3>监控历史回放</h3>
        <div class="m-sub">拖动时间轴查看过去 7 天任意时刻的<b>设备在线状态</b>（开启「监控状态叠加」后节点角标随回放着色）。数据取在线率 10 分钟采样；进入回放不影响实时监控，退出即还原。</div>
        <div class="frow"><label>时刻</label>
          <input id="urSlider" type="range" min="${min}" max="${max}" step="${STEP}" value="${max}" style="width:100%"/>
        </div>
        <div class="frow" id="urTime" style="font-weight:600"></div>
        <div class="m-actions">
          <button type="button" class="tb primary" id="urToggle">进入回放</button>
          <button type="button" class="tb" data-act="cancel">关闭</button>
        </div>
      </div>`;
    rootNode.appendChild(ov);
    ov.tabIndex = -1; ov.focus();
    const close = () => { replayRestore(); ov.remove(); };
    ov.addEventListener('pointerdown', (e) => { if (e.target === ov) close(); });
    ov.addEventListener('keydown', (e) => { if (e.key === 'Escape') { e.stopPropagation(); close(); } });
    ov.querySelector('[data-act=cancel]').onclick = close;
    const slider = ov.querySelector('#urSlider');
    const lbl = ov.querySelector('#urTime');
    const showLabel = () => {
      const at = parseInt(slider.value, 10);
      const st = replayStatesAt(series, at);
      lbl.textContent = new Date(at).toLocaleString() + '　在线 ' + st.on + ' · 离线 ' + st.off + ' · 无数据 ' + st.unk + (replayActive ? '　（回放中）' : '');
    };
    const enterReplay = () => {
      if (replayActive) { replayRestore(); return; } // replayRestore 已写「已退出回放」提示，别再被 showLabel 覆盖
      const saved = {};
      for (const did of new Set(Object.keys(state.monitorCfg || {}).concat(Object.keys(state.monitorStatus || {})))) {
        saved[did] = state.monitorStatus[did] || null;
      }
      // 记忆叠加开关原值：回放强制开启叠加，退出时还原——原本没开叠加的用户不应被静默改掉持久化偏好
      let overlayPrev = '1';
      try { overlayPrev = localStorage.getItem(MON_OVERLAY_KEY) || '0'; localStorage.setItem(MON_OVERLAY_KEY, '1'); } catch (e) { /* ignore */ }
      replayActive = { saved, at: parseInt(slider.value, 10), overlayPrev };
      const btn = ov.querySelector('#urToggle');
      btn.textContent = '退出回放';
      applyReplay();
    };
    let applyTimer = 0;
    const applyReplay = () => {
      if (!replayActive) return;
      clearTimeout(applyTimer);
      applyTimer = setTimeout(async () => {
        if (!replayActive) return;
        const at = parseInt(slider.value, 10);
        replayActive.at = at;
        const st = replayStatesAt(series, at);
        for (const did of Object.keys(replayActive.saved)) {
          const s = st.states[did];
          if (s) state.monitorStatus[did] = { state: s, perHost: {}, text: '历史回放' };
          else delete state.monitorStatus[did];
        }
        syncMonOverlay();
        lbl.textContent = new Date(at).toLocaleString() + '　在线 ' + st.on + ' · 离线 ' + st.off + ' · 无数据 ' + st.unk + '　（回放中）';
      }, 120);
    };
    slider.addEventListener('input', showLabel);
    slider.addEventListener('change', () => { if (replayActive) applyReplay(); });
    ov.querySelector('#urToggle').onclick = enterReplay;
    showLabel();
  };


  /* ---- 拓扑画布链路流量叠加（监控 ▾ 开关，localStorage 记忆）：连线中点徽标显示实时利用率。
     数据取各设备 SNMP ifTable 采样速率（monitor:iftraffic 推送），按「设备 + 跨厂家规范化接口名」
     对齐连线两端（U.buildLinkFlow）：绿 <50% / 橙 <80% / 红 ≥80%，接口 DOWN 灰显，采样过期灰显 ---- */
  const LINK_FLOW_KEY = 'nettopo.linkFlow';
  const linkFlowOn = () => { try { return localStorage.getItem(LINK_FLOW_KEY) === '1'; } catch (e) { return false; } };
  let linkFlowRaf = 0;
  const FLOW_MBPS = (v) => v == null ? '—' : (v >= 1e6 ? (v / 1e6).toFixed(v >= 1e7 ? 0 : 1) + ' Gbps' : v >= 1000 ? (v / 1000).toFixed(1) + ' Mbps' : Math.round(v) + ' Kbps');
  const flowBadge = (d) => {
    if (d.oper === 'down') return { cls: 'down', text: 'DOWN' };
    if (d.stale) return { cls: 'stale', text: d.util != null ? Math.min(999, Math.round(d.util * 100)) + '%' : '—' };
    if (d.util == null) return { cls: 'none', text: '—' };
    const p = d.util * 100;
    return { cls: p >= 80 ? 'crit' : p >= 50 ? 'warn' : 'ok', text: (p >= 100 ? '≥100' : Math.round(p)) + '%' };
  };
  /** 连线徽标锚点：直角模式沿折线取弧长中点（与线段重合），直线模式取两端中点（流量/协议徽标共用） */
  const linkMid = (q) => {
    if (q.pts) {
      const segs = []; let total = 0;
      for (let i = 1; i < q.pts.length; i++) { const L = Math.hypot(q.pts[i][0] - q.pts[i - 1][0], q.pts[i][1] - q.pts[i - 1][1]); segs.push(L); total += L; }
      let t = total / 2;
      let mx = q.pts[q.pts.length - 1][0], my = q.pts[q.pts.length - 1][1];
      for (let i = 1; i < q.pts.length; i++) {
        if (t <= segs[i - 1]) { const r = segs[i - 1] ? t / segs[i - 1] : 0; mx = q.pts[i - 1][0] + (q.pts[i][0] - q.pts[i - 1][0]) * r; my = q.pts[i - 1][1] + (q.pts[i][1] - q.pts[i - 1][1]) * r; break; }
        t -= segs[i - 1];
      }
      return { mx, my };
    }
    return { mx: (q.x1 + q.x2) / 2, my: (q.y1 + q.y2) / 2 };
  };
  /* 徽标 title 文本缓存：键为 linkId+采样时间戳——拖拽/缩放期间位置变而采样不变，
   * toLocaleTimeString 等字符串拼装每帧每链路重算纯浪费；容量超界整体清空（下一采样自然重建） */
  const flowTitleCache = new Map();
  const syncLinkFlow = () => {
    if (linkFlowRaf || !window.topoMonitor) return;
    linkFlowRaf = requestAnimationFrame(() => {
      linkFlowRaf = 0;
      const layer = renderer.linkLayer;
      if (!layer) return;
      for (const old of [...layer.querySelectorAll('.flow-badge')]) old.remove();
      if (!linkFlowOn()) return;
      const geom = U.linkGeom(state.nodes, state.links, { ortho: !!renderer.orthoLinks });
      const data = U.buildLinkFlow(state.nodes, state.links, state.linkFlow, { now: Date.now() });
      const z = 1 / (renderer.zoom || 1);
      const NS = 'http://www.w3.org/2000/svg';
      const nameById = new Map(state.nodes.map(n => [n.id, n.name]));
      for (const l of state.links) {
        const d = data[l.id], q = geom[l.id];
        if (!d || !q) continue;
        // 徽标锚点取走线中点（直角模式沿折线取弧长中点，与线段重合）
        const { mx, my } = linkMid(q);
        const bd = flowBadge(d);
        const g = document.createElementNS(NS, 'g');
        g.setAttribute('class', 'flow-badge ' + bd.cls);
        g.setAttribute('transform', 'translate(' + mx + ' ' + my + ') scale(' + z + ')');
        const rect = document.createElementNS(NS, 'rect');
        const txt = document.createElementNS(NS, 'text');
        txt.setAttribute('text-anchor', 'middle');
        txt.setAttribute('dominant-baseline', 'central');
        txt.textContent = bd.text;
        const w = Math.max(30, U.measureText(bd.text, 10) + 12);
        rect.setAttribute('x', String(-w / 2)); rect.setAttribute('y', '-9');
        rect.setAttribute('width', String(w)); rect.setAttribute('height', '18'); rect.setAttribute('rx', '9');
        g.appendChild(rect); g.appendChild(txt);
        const tk = l.id + '|' + (d.ts || 0) + '|' + (nameById.get(l.a) ?? l.a ?? '') + '|' + (nameById.get(l.b) ?? l.b ?? '');
        let title = flowTitleCache.get(tk);
        if (title == null) {
          if (flowTitleCache.size > state.links.length * 4 + 64) flowTitleCache.clear();
          const nm = (id) => nameById.has(id) ? nameById.get(id) : (id || '');
          title = nm(l.a) + (l.aIf ? ' ' + l.aIf : '') + ' ⇄ ' + nm(l.b) + (l.bIf ? ' ' + l.bIf : '')
            + '\n↓ ' + FLOW_MBPS(d.inBps == null ? null : d.inBps / 1000) + ' · ↑ ' + FLOW_MBPS(d.outBps == null ? null : d.outBps / 1000)
            + (d.speedBps ? '（基准 ' + FLOW_MBPS(d.speedBps / 1000) + '）' : '')
            + (d.ts ? '\n采样 ' + new Date(d.ts).toLocaleTimeString() + (d.stale ? '（已过期）' : '') : '');
          flowTitleCache.set(tk, title);
        }
        const tt = document.createElementNS(NS, 'title');
        tt.textContent = title;
        g.appendChild(tt);
        layer.appendChild(g);
      }
    });
  };
  /** 开启叠加时预填最新采样（等下一轮 ifTable 采集前先有数据）：复用监控中心 ifHistory 数据 */
  const seedLinkFlow = async () => {
    if (!window.topoMonitor || !window.topoMonitor.overview || !window.topoMonitor.ifHistory) return;
    try {
      const o = await window.topoMonitor.overview();
      if (!o || !o.ok) return;
      for (const j of (o.jobs || [])) {
        const did = j.deviceId || deviceIdFromMonitorKey(j.key);
        if (!did || state.linkFlow[did]) continue;
        const r = await window.topoMonitor.ifHistory(j.key);
        const hist = (r && r.ok && r.hist) || [];
        const last = hist[hist.length - 1];
        if (last && last.ifs) state.linkFlow[did] = { ts: last.ts, ifs: last.ifs };
      }
      syncLinkFlow();
    } catch (e) { /* ignore */ }
  };
  if (window.topoMonitor && window.topoMonitor.onIfTraffic) {
    window.topoMonitor.onIfTraffic((info) => {
      if (!info) return;
      const did = info.deviceId || deviceIdFromMonitorKey(info.key);
      if (!did) return;
      state.linkFlow[did] = { ts: info.ts, ifs: info.ifs || [] };
      if (linkFlowOn()) syncLinkFlow();
    });
  }
  renderer.onAfterUpdate = () => syncLinkFlow();
  if (linkFlowOn()) seedLinkFlow();
  // 供 __topo 顶层导出桥接（e2e/调试用）
  globalThis.__linkFlow = { sync: () => syncLinkFlow(), seed: () => seedLinkFlow() };

  /* ---- 拓扑画布三层协议视图叠加（监控 ▾ 诊断与协议 ▸ 三层邻居与协议视图）：
     在已匹配到连线的邻接上画徽标（BGP AS65002 Established / OSPF Full），异常红闪；
     数据由 openProtoNeighbors 采集后经 __protoView.set 注入，与「路径高亮」共用同一套高亮 ---- */
  let protoViewData = null;
  let protoRaf = 0;
  let protoDrawn = false; // 当前是否已画有徽标：无数据且无徽标时早退，不再每帧空扫 querySelectorAll
  const syncProtoView = () => {
    if (protoRaf) return;
    protoRaf = requestAnimationFrame(() => {
      protoRaf = 0;
      const layer = renderer.linkLayer;
      if (!layer) return;
      if (!protoViewData || !protoViewData.linkBadges) {
        if (!protoDrawn) return;
        protoDrawn = false;
        for (const old of [...layer.querySelectorAll('.proto-badge')]) old.remove();
        return;
      }
      protoDrawn = true;
      for (const old of [...layer.querySelectorAll('.proto-badge')]) old.remove(); // 先清旧再画新（位置随拖拽/缩放更新）
      const geom = U.linkGeom(state.nodes, state.links, { ortho: !!renderer.orthoLinks });
      const z = 1 / (renderer.zoom || 1);
      const NS = 'http://www.w3.org/2000/svg';
      for (const l of state.links) {
        const b = protoViewData.linkBadges[l.id], q = geom[l.id];
        if (!b || !q) continue;
        const { mx, my } = linkMid(q);
        const label = String(b.label || '').slice(0, 42);
        const g = document.createElementNS(NS, 'g');
        // 与流量徽标同处连线中点会重叠：协议视图上移 14px 避让
        g.setAttribute('class', 'proto-badge ' + (b.stateOk ? 'ok' : 'bad'));
        g.setAttribute('transform', 'translate(' + mx + ' ' + (my - 14) + ') scale(' + z + ')');
        const rect = document.createElementNS(NS, 'rect');
        const txt = document.createElementNS(NS, 'text');
        txt.setAttribute('text-anchor', 'middle');
        txt.setAttribute('dominant-baseline', 'central');
        txt.textContent = label;
        const w = Math.max(34, U.measureText(label, 10) + 12);
        rect.setAttribute('x', String(-w / 2)); rect.setAttribute('y', '-9');
        rect.setAttribute('width', String(w)); rect.setAttribute('height', '18'); rect.setAttribute('rx', '9');
        g.appendChild(rect); g.appendChild(txt);
        const tt = document.createElementNS(NS, 'title');
        tt.textContent = label + (b.stateOk ? '（邻居状态正常）' : '（存在未建立/异常邻居）');
        g.appendChild(tt);
        layer.appendChild(g);
      }
    });
  };
  globalThis.__protoView = {
    set: (data) => {
      protoViewData = data || null;
      if (data) renderer.highlightPath(data.nodeIds || [], data.linkIds || []);
      else renderer.clearPath();
      syncProtoView();
    },
    clear: () => { protoViewData = null; syncProtoView(); try { renderer.clearPath(); } catch (e) { /* ignore */ } },
    sync: () => syncProtoView()
  };
  const prevAfterUpdate = renderer.onAfterUpdate;
  renderer.onAfterUpdate = () => { try { if (prevAfterUpdate) prevAfterUpdate(); } catch (e) { /* 流量叠加异常不阻断协议视图 */ } syncProtoView(); };
  // 节点随画布操作重建后自动补挂角标（监听节点层子树变化，rAF 去抖）
  if (renderer.nodeLayer && typeof MutationObserver !== 'undefined') {
    new MutationObserver(() => syncMonOverlay()).observe(renderer.nodeLayer, { childList: true });
  }
  if (window.topoMonitor && window.topoMonitor.onStatus) {
    window.topoMonitor.onStatus((info) => {
      if (!info || !info.key) return;
      const did = info.deviceId || deviceIdFromMonitorKey(info.key);
      const host = info.host || '';
      if (info.state === 'stopped') {
        const ms = state.monitorStatus[did];
        if (ms && ms.perHost) {
          delete ms.perHost[host];
          ms.state = aggregateMonitorState(ms.perHost);
          ms.text = aggregateMonitorText(ms.perHost);
          if (!ms.state || !Object.keys(ms.perHost).length) delete state.monitorStatus[did];
        } else delete state.monitorStatus[did];
      } else {
        const ms0 = state.monitorStatus[did];
        const prev = ms0 ? { state: ms0.state, text: ms0.text } : null;
        if (!ms0) state.monitorStatus[did] = { state: null, text: '', perHost: {} };
        const oldHost = state.monitorStatus[did].perHost[host] || {};
        state.monitorStatus[did].perHost[host] = Object.assign({}, oldHost, { state: info.state, text: info.text || '', since: info.since, probeOk: info.probeOk, alert: info.alert, backup: info.backup });
        state.monitorStatus[did].state = aggregateMonitorState(state.monitorStatus[did].perHost);
        state.monitorStatus[did].text = aggregateMonitorText(state.monitorStatus[did].perHost);
        // 与 onProbe 同款早退：状态事件高频（N 台启动瞬间的 connecting→monitoring 翻转、重连抖动），
        // 聚合状态与文案均未变时不做面板全量重建（innerHTML 重挂监听器成本高）；选中的正是该设备时
        // 仅轻量刷新选中卡
        if (prev && prev.state === state.monitorStatus[did].state && prev.text === state.monitorStatus[did].text) {
          if (state.sel && state.sel.kind === 'node' && state.sel.id === did) renderSelCard();
          return;
        }
      }
      refreshPanel();
      renderSelCard();
      syncMonOverlay();
    });
  }
  // 探测/告警/备份状态（独立通道，合并进 perHost 明细）
  if (window.topoMonitor && window.topoMonitor.onProbe) {
    window.topoMonitor.onProbe((info) => {
      if (!info || !info.key) return;
      const did = info.deviceId || deviceIdFromMonitorKey(info.key);
      const host = info.host || '';
      const ms = state.monitorStatus[did];
      if (!ms || !ms.perHost || !ms.perHost[host]) return;
      const ph = ms.perHost[host];
      const prev = { state: ms.state, text: ms.text, ok: ph.probeOk };
      ph.probeOk = info.ok;
      ph.probeLatency = info.latencyMs;
      ph.probeFailSince = info.failSince;
      ms.state = aggregateMonitorState(ms.perHost);
      ms.text = aggregateMonitorText(ms.perHost);
      // probe 事件每周期都发（UptimeStore 在线率按周期采样分桶）：聚合状态与探测结论均未变化时
      // 不触发面板/覆盖层的全量重建（innerHTML 重挂监听器，N 台×5s 间隔会把渲染层打满）；
      // 选中卡有「探测时延」展示，选中的正是该设备时单独轻量刷新
      if (prev.state === ms.state && prev.text === ms.text && prev.ok === info.ok) {
        if (state.sel && state.sel.kind === 'node' && state.sel.id === did) renderSelCard();
        return;
      }
      refreshPanel();
      renderSelCard();
      syncMonOverlay();
    });
  }
  if (window.topoMonitor && window.topoMonitor.onAlert) {
    window.topoMonitor.onAlert((info) => {
      if (!info || !info.key) return;
      const did = info.deviceId || deviceIdFromMonitorKey(info.key);
      const host = info.host || '';
      const ms = state.monitorStatus[did];
      if (!ms || !ms.perHost || !ms.perHost[host]) return;
      if (info.matched) ms.perHost[host].alert = info.pattern || true;
      else delete ms.perHost[host].alert;
      ms.state = aggregateMonitorState(ms.perHost);
      ms.text = aggregateMonitorText(ms.perHost);
      refreshPanel();
      renderSelCard();
      syncMonOverlay();
    });
  }
  // 告警自动取证：主进程只发事件摘要，命令采集与只读白名单校验在渲染层
  if (window.topoMonitor && window.topoMonitor.onEvidenceRequest) {
    window.topoMonitor.onEvidenceRequest((req) => { autoCollectEvidence(req); });
  }
  // 分级提示音：主进程已按「声音开关 + 最低发声等级」筛过，这里只负责合成与节流
  if (window.topoMonitor && window.topoMonitor.onAlertSound) {
    window.topoMonitor.onAlertSound((info) => {
      if (!info) return;
      playAlertSound(info.level, info.volume);
    });
  }
  // 链路连通性监测：逐段结果与状态翻转（主进程已记事件时间线并弹通知，这里只更新界面与画布）。
  // 联动做了两级收敛：侧栏整表重建仅在状态翻转时发生（仅 latency 抖动不触发）；监控中心/
  // 链路监测弹窗的全表视图刷新按 500ms 去抖合并——数百任务的工程每个探测间隔原本会触发
  // 数百次 refreshPanel + 全表 innerHTML，画布操作明显掉帧
  const linkStateSig = (info) => [info.state || '', info.baselined ? 1 : 0].join('|');
  let linkViewTimer = null;
  const applyLinkInfo = (info) => {
    if (!info || !info.key) return;
    if (!state.linkStatus || typeof state.linkStatus !== 'object') state.linkStatus = {};
    const prev = state.linkStatus[info.key];
    state.linkStatus[info.key] = info;
    syncLinkMonOverlay();
    if (!prev || linkStateSig(prev) !== linkStateSig(info)) refreshPanel();   // 侧栏链路标记（状态翻转才全表重建）
    if (linkViewTimer) return; // 已有待执行的去抖刷新：本条结果会随该次刷新一并呈现
    linkViewTimer = setTimeout(() => {
      linkViewTimer = null;
      for (const fn of linkViewRefreshers) { try { fn(); } catch (e) { /* 单个视图刷新失败不影响其余 */ } }
    }, 500);
  };
  if (window.topoLink && window.topoLink.onResult) {
    window.topoLink.onResult(applyLinkInfo);
  }
  if (window.topoLink && window.topoLink.onState) {
    window.topoLink.onState(applyLinkInfo);
  }
  if (window.topoMonitor && window.topoMonitor.onBackup) {
    window.topoMonitor.onBackup((info) => {
      if (!info || !info.key) return;
      const did = info.deviceId || deviceIdFromMonitorKey(info.key);
      const host = info.host || '';
      const ms = state.monitorStatus[did];
      if (!ms || !ms.perHost || !ms.perHost[host]) return;
      if (info.ok) {
        // fileName 才是备份文件名（info.name 是设备名——两通道命名不同，onStatus 侧叫 info.backup.name）
        ms.perHost[host].backup = { name: info.fileName || null, changed: !!info.changed, first: !!info.first, added: info.added, removed: info.removed, error: null };
      } else {
        ms.perHost[host].backup = { name: null, changed: false, error: info.error || '备份失败' };
      }
      refreshPanel();
      renderSelCard();
      syncMonOverlay();
    });
    // SNMP 识别结果自动回填设备「软件版本」：仅当原值为空、或原值仍是上次识别回填的结果
    // （未被手工修改）时才回填——识别值变化不能覆盖用户手填的版本号
    if (window.topoMonitor.onSysinfo) {
      const snmpOsverSeen = new Map(); // nodeId -> 上次识别回填的版本（运行期标记，不落盘）
      window.topoMonitor.onSysinfo((info) => {
        if (!info || !info.key) return;
        const did = info.deviceId || deviceIdFromMonitorKey(info.key);
        const n = state.nodes.find(x => x.id === did);
        // 厂商识别（sysObjectID 企业号优先，sysDescr 关键词兜底）：结果只做运行期标记，
        // 供「监控配置」弹窗按厂商预填 CPU/内存 OID；首次识别提示一次，避免反复弹
        const vd = U.snmpVendorOf(info.objectId, info.descr);
        if (vd && n && MON_VENDOR_SEEN.get(did) !== vd) {
          MON_VENDOR_SEEN.set(did, vd);
          toast('已识别「' + n.name + '」厂商：' + vd.label + (vd.cpu || vd.mem ? '（监控配置可按此预填 CPU/内存 OID）' : '（OID 需按设备手册填写）'));
        }
        if (!n || !info.version) return;
        const ver = String(info.version).slice(0, 64); // 钳制：恶意 SNMP 设备可回超长版本串污染图数据/localStorage
        if (!n.osver || n.osver === (snmpOsverSeen.get(did) || '')) {
          snmpOsverSeen.set(did, ver);
          if (n.osver !== ver) {
            n.osver = ver;
            refreshPanel();
            saveGraph();
            toast('已识别「' + n.name + '」软件版本：' + ver);
          }
        }
      });
    }
  }
}

/* 诊断条（F2 调试）已移除：常驻 setInterval 与全局捕获监听不再随生产包发布；
 * 需要排查交互问题时可在控制台临时挂载等价监听 */

/* ================= 设备管理 Web 页（独立窗口多标签，不锁定主界面） ================= */
function openDeviceWeb(id) {
  const n = state.nodes.find(x => x.id === id);
  if (!n) return;
  if (!window.topoWeb) { toast('打开设备管理页面需要桌面版（Electron）环境'); return; }
  const url = String(n.web || '').trim();
  if (!url) { toast(`设备「${n.name}」未设置管理 Web 页 URL，请在编辑设备中添加`); return; }
  if (!/^https?:\/\//i.test(url)) { toast('管理 Web 页 URL 必须以 http:// 或 https:// 开头'); return; }
  window.topoWeb.open(url, n.name).then((res) => {
    if (res && res.ok) toast(`已在「设备管理页」窗口打开 ${n.name} 的管理页面（多标签，不锁定主界面）`);
    else toast((res && res.error) || '无法打开管理页面');
  }).catch(() => toast('无法打开管理页面'));
}

/* ================= 设备后台静默监控（Telnet / SSH 定时采集，桌面版） ================= */
const MON_CFG_KEY = 'nettopo.monitorCfg';
const SECRET_PREFIX = 'enc:';

/** 密码等机密字段经主进程 safeStorage（Windows DPAPI 等）加密后落盘；无桥/不可用时密码不持久化 */
function secureBridge() {
  return (window.topoSecure && window.topoSecure.encryptSecret && window.topoSecure.decryptSecret) ? window.topoSecure : null;
}
/** 监控配置中的机密字段（密码 / 私钥口令 / 私钥内容 / SNMP 凭据），落盘与工程快照统一走 enc: 密文。
 *  community（v2c 团体字）等同设备凭据：明文随 localStorage / .nettopo 工程分发会泄漏全网读社区串，
 *  与「口令密文落盘」口径一致后才补入；但旧版本工程以明文携带 community——恢复路径对它网开一面
 *  （保持原样、下次保存即加密），否则升级后打开旧工程会静默丢掉全部团体字 */
const MON_SECRET_FIELDS = ['password', 'keyPass', 'privateKey', 'snmpV3AuthPass', 'snmpV3PrivPass', 'community'];
const MON_SECRET_STRICT_DROP = ['password', 'keyPass', 'privateKey', 'snmpV3AuthPass', 'snmpV3PrivPass']; // 工程恢复时明文一律丢弃的字段

/** 单个机密值加密（无桥/失败返回空串） */
async function encryptSecretValue(sec, val) {
  if (!val) return '';
  if (sec) {
    try {
      const r = await sec.encryptSecret(val);
      return (r && r.ok && r.cipher) ? SECRET_PREFIX + r.cipher : '';
    } catch (e) { return ''; }
  }
  return ''; // 无加密能力（如浏览器版）：机密仅本次运行内存
}
/** 单个机密值解密（仅接受 enc: 密文；无桥/失败返回空串） */
async function decryptSecretValue(sec, val) {
  if (typeof val !== 'string' || val.indexOf(SECRET_PREFIX) !== 0) return '';
  if (sec) {
    try {
      const r = await sec.decryptSecret(val.slice(SECRET_PREFIX.length));
      return (r && r.ok) ? r.text : '';
    } catch (e) { return ''; }
  }
  return '';
}
/** 一行监控配置的全部机密（行字段 + 跳板密码）统一变换 */
async function transformHostSecrets(h, fn) {
  if (!h || typeof h !== 'object') return;
  for (const f of MON_SECRET_FIELDS) h[f] = await fn(h[f]);
  if (h.jump && typeof h.jump === 'object') h.jump.password = await fn(h.jump.password);
}

async function saveMonitorCfg() {
  try {
    const sec = secureBridge();
    const cfg = JSON.parse(JSON.stringify(state.monitorCfg)); // 深拷贝：不改写内存中的明文
    for (const k of Object.keys(cfg)) {
      const hosts = (cfg[k] && Array.isArray(cfg[k].hosts)) ? cfg[k].hosts : [];
      for (const h of hosts) {
        if (!h || typeof h !== 'object') continue;
        await transformHostSecrets(h, (v) => encryptSecretValue(sec, v));
      }
    }
    localStorage.setItem(MON_CFG_KEY, JSON.stringify(cfg));
  } catch (e) { /* 存储超限忽略 */ }
}
async function loadMonitorCfg() {
  try {
    const raw = localStorage.getItem(MON_CFG_KEY);
    const obj = raw ? JSON.parse(raw) : {};
    if (!obj || typeof obj !== 'object') return {};
    const sec = secureBridge();
    for (const k of Object.keys(obj)) {
      const hosts = (obj[k] && Array.isArray(obj[k].hosts)) ? obj[k].hosts : [];
      for (const h of hosts) {
        if (!h || typeof h !== 'object') continue;
        // 仅解密 enc: 密文；旧版明文残留保持原样（下次保存时统一加密；本轮不落盘新明文）
        await transformHostSecrets(h, (v) => (typeof v === 'string' && v.indexOf(SECRET_PREFIX) === 0) ? decryptSecretValue(sec, v) : v);
      }
    }
    return obj;
  } catch (e) { return {}; }
}

/** 返回 topoMonitor 桥；缺失（浏览器版）时返回 null。silent=true 供后台对齐路径静默降级
 *  （reconcile/sync/stopForNode 在浏览器版每次刷新/导入/切页/删设备都会跑，弹提示会刷屏）；
 *  用户主动操作（打开监控配置/监控中心）保持提示。 */
function monitorBridge(silent) {
  if (window.topoMonitor && window.topoMonitor.start) return window.topoMonitor;
  if (!silent) toast('后台监控需要桌面版（Electron）环境');
  return null;
}

/** 侧栏监控状态标记 HTML（无状态返回空串） */
/** 监控任务 key：nodeId@host（同一设备多个管理口各一个任务） */
function monitorKey(nodeId, host) { return String(nodeId) + '@' + String(host); }

/* ================= 告警依赖抑制：向主进程推送拓扑邻接表 =================
 * 主进程按「设备间连线 + 哪些设备装了在线探测」判定上游失联，从而归并下游的离线通知。
 * 邻接表键与监控任务一致（deviceId@host）；拓扑/监控配置变化时重推（800ms 防抖 + 内容去重）。
 * ranks 为「上游度」（设备类型序）：只在同一轮齐掉、失败时刻分不出先后时用于裁决根因。 */
const ALERT_RANK = { cloud: 4, firewall: 3, router: 3, switch: 2, other: 1, server: 1, pc: 0 };
function alertRankOf(node) {
  const k = String((node && node.type) || '');
  return Object.prototype.hasOwnProperty.call(ALERT_RANK, k) ? ALERT_RANK[k] : 1;
}
let alertTopoPushed = '';
let alertTopoTimer = null;
function alertTopologySnapshot() {
  const keysOf = new Map();   // nodeId -> [监控任务 key…]
  for (const n of state.nodes) {
    const cfg = state.monitorCfg[n.id];
    if (!cfg || cfg.enabled === false) continue;
    const hosts = normalizeMonitorHosts(cfg);
    if (!hosts.length) continue;
    keysOf.set(n.id, hosts.map(r => monitorKey(n.id, r.host)));
  }
  const names = {}, ranks = {};
  for (const n of state.nodes) {
    const ks = keysOf.get(n.id);
    if (!ks) continue;
    for (const k of ks) { names[k] = String(n.name || ''); ranks[k] = alertRankOf(n); }
  }
  const edges = [];
  for (const l of (state.links || [])) {
    const a = keysOf.get(l.a), b = keysOf.get(l.b);
    if (!a || !b) continue;
    for (const ka of a) for (const kb of b) edges.push([ka, kb]);
  }
  return { edges, names, ranks };
}
function pushAlertTopology() {
  const bridge = window.topoMonitor;
  if (!bridge || !bridge.setTopology) return;
  try {
    const snap = alertTopologySnapshot();
    const json = JSON.stringify(snap);
    if (json === alertTopoPushed) return;      // 内容没变不重复过桥（拓扑不变时不产生 IPC 流量）
    alertTopoPushed = json;
    const r = bridge.setTopology(snap);
    if (r && typeof r.catch === 'function') r.catch(() => { alertTopoPushed = ''; });
  } catch (e) { alertTopoPushed = ''; }
}
/** 防抖推送：画布刷新（refreshPanel）频繁调用，这里合并成一次 */
function scheduleAlertTopology() {
  if (alertTopoTimer) return;
  alertTopoTimer = setTimeout(() => { alertTopoTimer = null; pushAlertTopology(); }, 800);
}

/** 从 hostKey 解析设备 id */
function deviceIdFromMonitorKey(key) {
  const i = String(key || '').lastIndexOf('@');
  return i > 0 ? key.slice(0, i) : String(key || '');
}

/** 聚合同一设备多个管理口的监控状态：任一错误→error；否则任一重连/连接中→对应态；全部监控中→monitoring */
function aggregateMonitorState(perHost) {
  const states = Object.values(perHost || {});
  if (!states.length) return null;
  if (states.some(s => s && s.alert)) return 'alert';
  if (states.some(s => s && s.probeOk === false)) return 'offline';
  if (states.some(s => s && s.state === 'error')) return 'error';
  if (states.some(s => s && s.state === 'reconnecting')) return 'reconnecting';
  if (states.some(s => s && s.state === 'connecting')) return 'connecting';
  if (states.every(s => s && s.state === 'monitoring')) return 'monitoring';
  return 'connecting';
}
/** 聚合文本：各管理口状态摘要 */
function aggregateMonitorText(perHost) {
  const arr = Object.entries(perHost || {});
  if (!arr.length) return '';
  return arr.map(([h, s]) => {
    let t = h + '：' + (s ? (s.text || s.state) : '未启动');
    if (s && s.alert) t += '【告警:' + s.alert + '】';
    else if (s && s.probeOk === false) t += '【探测离线】';
    if (s && s.backup && s.backup.error) t += '【备份失败】';
    else if (s && s.backup && s.backup.name) t += '【备份:' + (s.backup.first ? '首次' : (s.backup.changed ? '有变化' : '一致')) + '】';
    return t;
  }).join('；');
}

/** 命令字段统一为数组（兼容旧版单字符串配置） */
function normCmds(v, def) {
  const arr = Array.isArray(v) ? v : String(v == null ? '' : v).split(/\r?\n/);
  const out = [];
  for (const c of arr) { const s = String(c == null ? '' : c).trim(); if (s) out.push(s); }
  return out.length ? out : (def || []);
}

/** CPU/内存换算方式 → 面板提示（与 js/monitor.js 的 cpuPctOf/memPctOf 同一套语义）：
 *  显式 mode 优先；未给时可从「是否填了空闲 OID」推断（与 monitor 的旧配置兼容口径一致） */
function snmpModeLabel(cpuMode, memMode, freeOid) {
  const cpuTxt = cpuMode === 'idle100' ? 'CPU：100−空闲占比' : 'CPU：直接百分比';
  const m = ['percent', 'usedfree', 'totalavail'].indexOf(memMode) >= 0 ? memMode : (freeOid ? 'usedfree' : 'percent');
  const memTxt = m === 'usedfree' ? '内存：已用/(已用+空闲)'
    : (m === 'totalavail' ? '内存：(总量−可用)/总量' : '内存：直接百分比');
  return cpuTxt + ' · ' + memTxt;
}

/** 管理地址行：host + 各自连接方式（协议/端口/用户名/密码）+ 各自执行命令 + 仅读取开关 */
function monitorRow(host, saved) {
  saved = saved || {};
  return {
    host: String(host == null ? '' : host).trim(),
    protocol: saved.protocol || 'ssh',
    port: saved.port != null ? String(saved.port) : '',
    username: saved.username || 'admin',
    password: saved.password || '',
    authMode: saved.authMode === 'key' ? 'key' : 'password',
    privateKey: typeof saved.privateKey === 'string' ? saved.privateKey : '',
    keyPass: typeof saved.keyPass === 'string' ? saved.keyPass : '',
    commands: Array.isArray(saved.commands) ? saved.commands.slice() : [],
    onConnect: normCmds(saved.onConnect, []),
    readOnly: !!saved.readOnly,
    probeEnabled: !!saved.probeEnabled,
    probeType: saved.probeType === 'icmp' ? 'icmp' : 'tcp',
    probeIntervalSec: saved.probeIntervalSec != null ? saved.probeIntervalSec : 30,
    probePort: saved.probePort != null ? saved.probePort : '',
    alerts: Array.isArray(saved.alerts) ? saved.alerts.slice() : [],
    backupEnabled: !!saved.backupEnabled,
    complianceEnabled: !!saved.complianceEnabled,
    snmpEnabled: !!saved.snmpEnabled,
    snmpCommunity: typeof saved.snmpCommunity === 'string' ? saved.snmpCommunity : 'public',
    snmpPort: saved.snmpPort != null ? String(saved.snmpPort) : '',
    snmpVersion: saved.snmpVersion === 'v3' ? 'v3' : 'v2c',
    snmpV3User: typeof saved.snmpV3User === 'string' ? saved.snmpV3User : '',
    snmpV3AuthProto: U.V3_AUTH_PROTOS.indexOf(saved.snmpV3AuthProto) >= 0 ? saved.snmpV3AuthProto : 'sha',
    snmpV3AuthPass: typeof saved.snmpV3AuthPass === 'string' ? saved.snmpV3AuthPass : '',
    snmpV3PrivProto: saved.snmpV3PrivProto === 'des' ? 'des' : 'aes',
    snmpV3PrivPass: typeof saved.snmpV3PrivPass === 'string' ? saved.snmpV3PrivPass : '',
    snmpIfTable: !!saved.snmpIfTable,
    snmpIfErrors: !!saved.snmpIfErrors,
    snmpIfErrRate: saved.snmpIfErrRate != null ? saved.snmpIfErrRate : 10,
    snmpUpTime: !!saved.snmpUpTime,
    snmpPerf: !!saved.snmpPerf,
    snmpCpuOid: typeof saved.snmpCpuOid === 'string' ? saved.snmpCpuOid : '',
    snmpMemUsedOid: typeof saved.snmpMemUsedOid === 'string' ? saved.snmpMemUsedOid : '',
    snmpMemFreeOid: typeof saved.snmpMemFreeOid === 'string' ? saved.snmpMemFreeOid : '',
    snmpCpuMode: saved.snmpCpuMode === 'idle100' ? 'idle100' : 'direct',
    snmpMemMode: ['percent', 'usedfree', 'totalavail'].indexOf(saved.snmpMemMode) >= 0 ? saved.snmpMemMode : '',
    snmpEnvEnabled: !!saved.snmpEnvEnabled,
    snmpEnvMode: saved.snmpEnvMode === 'custom' ? 'custom' : 'standard',
    snmpEnvOid: typeof saved.snmpEnvOid === 'string' ? saved.snmpEnvOid : '',
    snmpEnvTempWarn: saved.snmpEnvTempWarn != null ? saved.snmpEnvTempWarn : 55,
    snmpEnvTempCrit: saved.snmpEnvTempCrit != null ? saved.snmpEnvTempCrit : 65,
    snmpEnvFanMin: saved.snmpEnvFanMin != null ? saved.snmpEnvFanMin : 0,
    backupCommand: normCmds(saved.backupCommand, ['display current-configuration']),
    backupMode: saved.backupMode === 'own' ? 'own' : 'session',
    backupSkipSame: !!saved.backupSkipSame,
    backupIntervalSec: saved.backupIntervalSec != null ? saved.backupIntervalSec : 3600,
    backupWaitSec: saved.backupWaitSec != null ? saved.backupWaitSec : 1,
    metricsEnabled: !!saved.metricsEnabled,
    metricsCommands: Array.isArray(saved.metricsCommands) ? saved.metricsCommands.slice() : [],
    metricsIntervalSec: saved.metricsIntervalSec != null ? saved.metricsIntervalSec : 300,
    metricsDiskWarn: saved.metricsDiskWarn != null ? saved.metricsDiskWarn : 80,
    metricsDiskCrit: saved.metricsDiskCrit != null ? saved.metricsDiskCrit : 90,
    metricsMemWarn: saved.metricsMemWarn != null ? saved.metricsMemWarn : 80,
    metricsMemCrit: saved.metricsMemCrit != null ? saved.metricsMemCrit : 90,
    httpEnabled: !!saved.httpEnabled,
    httpUrl: typeof saved.httpUrl === 'string' ? saved.httpUrl : '',
    httpIntervalSec: saved.httpIntervalSec != null ? saved.httpIntervalSec : 300,
    httpAlertDays: saved.httpAlertDays != null ? saved.httpAlertDays : 14,
    httpKeyword: typeof saved.httpKeyword === 'string' ? saved.httpKeyword : '',
    jump: null
  };
}

/** 规范化 hosts：兼容字符串数组（用共享连接方式/命令补全）与旧单 host，统一为行对象数组 */
function normalizeMonitorHosts(cfg) {
  cfg = cfg || {};
  const fill = (h) => {
    if (typeof h === 'string') return monitorRow(h, cfg);
    if (h && typeof h === 'object' && String(h.host || '').trim()) {
      return {
        host: String(h.host).trim(),
        credId: typeof h.credId === 'string' ? h.credId.trim().slice(0, 128) : '',
        protocol: h.protocol || 'ssh',
        port: h.port != null ? String(h.port) : '',
        username: h.username || 'admin',
        password: h.password || '',
        authMode: h.authMode === 'key' ? 'key' : 'password',
        privateKey: typeof h.privateKey === 'string' ? h.privateKey.slice(0, 65536) : '',
        keyPass: typeof h.keyPass === 'string' ? h.keyPass.slice(0, 1024) : '',
        readOnly: !!h.readOnly,
        probeEnabled: !!h.probeEnabled,
        probeType: h.probeType === 'icmp' ? 'icmp' : 'tcp',
        probeIntervalSec: h.probeIntervalSec != null ? h.probeIntervalSec : 30,
        probePort: h.probePort != null ? h.probePort : '',
        // 告警关键字白名单重建：恶意工程可塞任意对象/超长串直通主进程正则编译——只保留字符串与 {pattern,note} 形态
        alerts: (Array.isArray(h.alerts) ? h.alerts : []).map(a => {
          if (typeof a === 'string') return a.slice(0, 300);
          if (a && typeof a === 'object') return { pattern: String(a.pattern || '').slice(0, 300), note: String(a.note || '').slice(0, 300) };
          return null;
        }).filter(Boolean).slice(0, 32),
        backupEnabled: !!h.backupEnabled,
        complianceEnabled: !!h.complianceEnabled,
        snmpEnabled: !!h.snmpEnabled,
        snmpCommunity: typeof h.snmpCommunity === 'string' ? h.snmpCommunity.slice(0, 64) : 'public',
        snmpPort: h.snmpPort != null ? String(h.snmpPort).slice(0, 6) : '',
        snmpVersion: h.snmpVersion === 'v3' ? 'v3' : 'v2c',
        snmpV3User: typeof h.snmpV3User === 'string' ? h.snmpV3User.trim().slice(0, 32) : '',
        snmpV3AuthProto: U.V3_AUTH_PROTOS.indexOf(h.snmpV3AuthProto) >= 0 ? h.snmpV3AuthProto : 'sha',
        snmpV3AuthPass: typeof h.snmpV3AuthPass === 'string' ? h.snmpV3AuthPass.slice(0, 128) : '',
        snmpV3PrivProto: h.snmpV3PrivProto === 'des' ? 'des' : 'aes',
        snmpV3PrivPass: typeof h.snmpV3PrivPass === 'string' ? h.snmpV3PrivPass.slice(0, 128) : '',
        snmpIfTable: !!h.snmpIfTable,
        snmpIfErrors: !!h.snmpIfErrors,
        snmpIfErrRate: (n => Number.isFinite(n) ? Math.min(1000000, Math.max(0, Math.round(n))) : 10)(parseFloat(h.snmpIfErrRate)),
        snmpUpTime: !!h.snmpUpTime,
        snmpPerf: !!h.snmpPerf,
        snmpCpuOid: typeof h.snmpCpuOid === 'string' ? h.snmpCpuOid.trim().slice(0, 64) : '',
        snmpMemUsedOid: typeof h.snmpMemUsedOid === 'string' ? h.snmpMemUsedOid.trim().slice(0, 64) : '',
        snmpMemFreeOid: typeof h.snmpMemFreeOid === 'string' ? h.snmpMemFreeOid.trim().slice(0, 64) : '',
        snmpCpuMode: h.snmpCpuMode === 'idle100' ? 'idle100' : 'direct',
        snmpMemMode: ['percent', 'usedfree', 'totalavail'].indexOf(h.snmpMemMode) >= 0 ? h.snmpMemMode : '',
        snmpEnvEnabled: !!h.snmpEnvEnabled,
        snmpEnvMode: h.snmpEnvMode === 'custom' ? 'custom' : 'standard',
        snmpEnvOid: typeof h.snmpEnvOid === 'string' ? h.snmpEnvOid.trim().slice(0, 64) : '',
        snmpEnvTempWarn: h.snmpEnvTempWarn != null ? h.snmpEnvTempWarn : 55,
        snmpEnvTempCrit: h.snmpEnvTempCrit != null ? h.snmpEnvTempCrit : 65,
        snmpEnvFanMin: h.snmpEnvFanMin != null ? h.snmpEnvFanMin : 0,
        backupCommand: normCmds(h.backupCommand, ['display current-configuration']),
        backupMode: h.backupMode === 'own' ? 'own' : 'session',
        backupSkipSame: !!h.backupSkipSame,
        backupIntervalSec: h.backupIntervalSec != null ? h.backupIntervalSec : 3600,
        backupWaitSec: h.backupWaitSec != null ? h.backupWaitSec : 1,
        metricsEnabled: !!h.metricsEnabled,
        metricsCommands: Array.isArray(h.metricsCommands) ? h.metricsCommands.slice(0, 8).map(c => String(c == null ? '' : c).slice(0, 256)) : [],
        metricsIntervalSec: h.metricsIntervalSec != null ? h.metricsIntervalSec : 300,
        metricsDiskWarn: h.metricsDiskWarn != null ? h.metricsDiskWarn : 80,
        metricsDiskCrit: h.metricsDiskCrit != null ? h.metricsDiskCrit : 90,
        metricsMemWarn: h.metricsMemWarn != null ? h.metricsMemWarn : 80,
        metricsMemCrit: h.metricsMemCrit != null ? h.metricsMemCrit : 90,
        httpEnabled: !!h.httpEnabled,
        httpUrl: typeof h.httpUrl === 'string' ? h.httpUrl.trim().slice(0, 2048) : '',
        httpIntervalSec: h.httpIntervalSec != null ? h.httpIntervalSec : 300,
        httpAlertDays: h.httpAlertDays != null ? h.httpAlertDays : 14,
        httpKeyword: typeof h.httpKeyword === 'string' ? h.httpKeyword.slice(0, 256) : '',
        // SSH 跳板机（可选）：经堡垒机转发连接该地址（仅 SSH 生效）
        jump: (h.jump && typeof h.jump === 'object' && String(h.jump.host || '').trim()) ? {
          host: String(h.jump.host).trim().slice(0, 256),
          port: h.jump.port != null ? String(h.jump.port) : '',
          username: String(h.jump.username || '').trim().slice(0, 128),
          password: typeof h.jump.password === 'string' ? h.jump.password : ''
        } : null,
        // 兼容旧配置：行内无 commands 时回退到设备级共享命令
        commands: Array.isArray(h.commands) ? h.commands.slice() : (Array.isArray(cfg.commands) ? cfg.commands.slice() : []),
        onConnect: normCmds(h.onConnect, cfg.onConnect ? normCmds(cfg.onConnect, []) : [])
      };
    }
    return null;
  };
  if (Array.isArray(cfg.hosts) && cfg.hosts.length) return cfg.hosts.map(fill).filter(Boolean);
  if (cfg.host && String(cfg.host).trim()) return [monitorRow(cfg.host, cfg)];
  return [];
}

/** SNMP v3 口令设置子对话框：认证协议/口令 + 加密协议/口令（口令只在内存/DOM，随监控配置统一加密落盘） */
function openSnmpV3SecretDialog(init, onDone) {
  const root = $('#modalRoot');
  const ov = document.createElement('div');
  ov.className = 'overlay';
  ov.innerHTML = `
    <div class="modal" role="dialog" style="width:420px">
      <h3>SNMP v3 口令设置（USM）</h3>
      <div class="m-sub">认证与加密口令经系统级加密后随监控配置保存在本机。设备侧 snmp-agent usm-user 需使用同一组协议与口令。</div>
      <div class="frow"><label>认证协议</label>
        <select id="sv3ap">${U.V3_AUTH_OPTIONS.map(o => '<option value="' + o.v + '"' + (init.authProto === o.v ? ' selected' : '') + '>' + o.label + '</option>').join('')}</select>
      </div>
      <div class="frow"><label>认证口令</label><input id="sv3ak" type="password" value="${U.escHtml(init.authPass || '')}" autocomplete="new-password"/></div>
      <div class="frow"><label>加密协议</label>
        <select id="sv3pp"><option value="aes"${init.privProto === 'aes' ? ' selected' : ''}>AES-128</option><option value="des"${init.privProto === 'des' ? ' selected' : ''}>DES</option></select>
      </div>
      <div class="frow"><label>加密口令</label><input id="sv3pk" type="password" value="${U.escHtml(init.privPass || '')}" autocomplete="new-password"/></div>
      <div class="m-actions">
        <button type="button" class="tb" data-act="cancel">取消</button>
        <button type="button" class="tb primary" data-act="ok">确定</button>
      </div>
    </div>`;
  root.appendChild(ov);
  ov.tabIndex = -1; ov.focus();
  const close = () => ov.remove();
  ov.addEventListener('pointerdown', (e) => { if (e.target === ov) close(); });
  ov.addEventListener('keydown', (e) => { if (e.key === 'Escape') { e.stopPropagation(); close(); } });
  ov.querySelector('[data-act=cancel]').onclick = close;
  ov.querySelector('[data-act=ok]').onclick = () => {
    onDone({
      authProto: ov.querySelector('#sv3ap').value,
      authPass: ov.querySelector('#sv3ak').value,
      privProto: ov.querySelector('#sv3pp').value,
      privPass: ov.querySelector('#sv3pk').value
    });
    close();
  };
  setTimeout(() => { if (document.body.contains(ov)) ov.querySelector('#sv3ak').focus(); }, 250);
}

/* SNMP 识别到的厂商（运行期标记，不落盘）：nodeId -> U.SNMP_VENDORS 条目。
 * 用途见 monitorHostsForPrefill：打开监控配置时按识别结果预填 CPU/内存 OID 与换算方式。 */
const MON_VENDOR_SEEN = new Map();

/** 监控配置弹窗预填：已保存的 hosts 优先，否则用设备全部管理地址，否则留空一行。
 *  nodeId 已知且该设备识别出厂商时，对**仍为空**的 CPU/内存 OID 按厂商预设预填（含换算方式）——
 *  识别→采集不必手抄 OID；已有值一律不动（用户手填优先）。 */
function monitorHostsForPrefill(saved, mgmts, nodeId) {
  const vd = nodeId ? MON_VENDOR_SEEN.get(nodeId) : null;
  const fillByVendor = (r) => {
    if (!vd) return r;
    if (vd.cpu && !r.snmpCpuOid) { r.snmpCpuOid = vd.cpu.oid || ''; r.snmpCpuMode = vd.cpu.mode || 'direct'; }
    if (vd.mem && !r.snmpMemUsedOid) {
      r.snmpMemUsedOid = vd.mem.oid || '';
      r.snmpMemFreeOid = vd.mem.freeOid || '';
      r.snmpMemMode = vd.mem.mode || 'percent';
    }
    return r;
  };
  let rows = normalizeMonitorHosts(saved);
  if (!rows.length) {
    const all = (mgmts || []).map(h => String(h).trim()).filter(Boolean);
    rows = all.length ? all.map(h => monitorRow(h, saved)) : [monitorRow('', saved)];
  }
  return rows.map(fillByVendor);
}

function monitorBadgeHtml(nodeId) {
  const ms = state.monitorStatus[nodeId];
  if (!ms) return '';
  if (ms.state === 'alert') return '<span class="mon-badge alert" title="' + U.escHtml(ms.text || '输出匹配告警关键字') + '"></span>';
  if (ms.state === 'offline') return '<span class="mon-badge off" title="' + U.escHtml(ms.text || '设备探测离线') + '"></span>';
  if (ms.state === 'monitoring') return '<span class="mon-badge ok" title="' + U.escHtml(ms.text || '正在监控') + '"></span>';
  if (ms.state === 'connecting') return '<span class="mon-badge pending" title="' + U.escHtml(ms.text || '连接中') + '"></span>';
  if (ms.state === 'reconnecting') return '<span class="mon-badge pending" title="' + U.escHtml(ms.text || '重连中') + '"></span>';
  if (ms.state === 'error') return '<span class="mon-badge err" title="' + U.escHtml(ms.text || '监控异常') + '"></span>';
  return '';
}

/** 应用监控配置并同步主进程启停（每个管理地址独立连接方式：协议/端口/账号/密码） */
async function applyMonitor(id, cfg, enabled) {
  const node = state.nodes.find(n => n.id === id);
  const bridge = monitorBridge();
  if (enabled && !bridge) return;
  const hosts = normalizeMonitorHosts(cfg);
  try {
    if (enabled) {
      // 先校验后持久化：无效配置不落盘
      if (!hosts.length) { toast('请至少填写一个管理地址'); return false; }
      if (hosts.some(r => !r.readOnly && !(Array.isArray(r.commands) && r.commands.length) && !r.probeEnabled)) { toast('每个非「仅读取」的管理地址至少填写一条执行命令，或勾选「在线探测」仅探测'); return false; }
      const cleanCfg = {
        hosts,
        intervalSec: cfg.intervalSec,
        cmdDelayMs: cfg.cmdDelayMs
      };
      state.monitorCfg[id] = Object.assign({}, cleanCfg, { enabled: true });
      saveMonitorCfg().catch(() => {});
      // 立即推送邻接表（不走 800ms 防抖）：探针首次失败可能就在几十毫秒后，
      // 主进程要据此判定上游失联，晚一步就会把下游离线通知照常发出去（归并失效）
      pushAlertTopology();
      const perHost = {};
      for (const r of hosts) perHost[r.host] = { state: 'connecting', text: '启动监控…', since: Date.now() };
      state.monitorStatus[id] = { state: 'connecting', text: aggregateMonitorText(perHost), perHost };
      refreshPanel();
      let allOk = true;
      for (const r of hosts) {
        // 复用 Web Shell 已信任的指纹（若此前通过 Web Shell 信任过该主机，则直接严格校验）
        const expectFp = trustedFpOf(r.host, r.port);
        // 凭据库档案：只交 credId，账号/口令/私钥/协议端口由主进程按档案补齐（明文不经过渲染层）
        // 跳板 expectFp：无人值守采集没有指纹确认弹窗，带上已信任的跳板指纹做严格比对
        //（此前该字段在 connect 侧断链，跳板预钉扎永不生效；未信任过则为空串=首连 TOFU）
        const jumpPart = r.jump ? Object.assign({}, r.jump, { expectFp: trustedFpOf(r.jump.host, r.jump.port) }) : null;
        const credPart = r.credId
          ? { credId: r.credId }
          : { protocol: r.protocol, port: r.port, username: r.username, password: r.password, privateKey: r.privateKey || '', keyPassphrase: r.keyPass || '', jump: jumpPart };
        const res = await bridge.start(Object.assign(
          { key: monitorKey(id, r.host), deviceId: id, name: node ? node.name : '', expectFp, host: r.host },
          credPart,
          { commands: r.readOnly ? [] : r.commands, readOnly: !!r.readOnly, onConnect: r.onConnect || [], intervalSec: cleanCfg.intervalSec, cmdDelayMs: cleanCfg.cmdDelayMs },
          { probe: { enabled: r.probeEnabled, type: r.probeType, intervalSec: r.probeIntervalSec, port: r.probePort || 0 } },
          { alerts: r.alerts },
          { backup: { enabled: r.backupEnabled, command: r.backupCommand, mode: r.backupMode, skipIfSame: !!r.backupSkipSame, intervalSec: r.backupIntervalSec, waitMs: Math.round((r.backupWaitSec || 1) * 1000), compliance: { enabled: !!r.complianceEnabled, rules: currentComplianceRules() } } },
        { sysinfo: { enabled: !!r.snmpEnabled, version: r.snmpVersion === 'v3' ? 'v3' : 'v2c', community: r.snmpCommunity || 'public', snmpPort: r.snmpPort || '', v3User: r.snmpV3User || '', v3AuthProto: r.snmpV3AuthProto || 'sha', v3AuthPass: r.snmpV3AuthPass || '', v3PrivProto: r.snmpV3PrivProto || 'aes', v3PrivPass: r.snmpV3PrivPass || '', ifTable: !!r.snmpIfTable, ifErrors: !!r.snmpIfErrors, ifErrRate: r.snmpIfErrRate != null ? r.snmpIfErrRate : 10, sysUpTime: !!r.snmpUpTime, perf: { enabled: !!r.snmpPerf, cpuOid: r.snmpCpuOid || '', memUsedOid: r.snmpMemUsedOid || '', memFreeOid: r.snmpMemFreeOid || '', cpuMode: r.snmpCpuMode === 'idle100' ? 'idle100' : 'direct', memMode: r.snmpMemMode || '', env: { enabled: !!r.snmpEnvEnabled, mode: r.snmpEnvMode === 'custom' ? 'custom' : 'standard', tempOid: r.snmpEnvOid || '', tempWarn: r.snmpEnvTempWarn, tempCrit: r.snmpEnvTempCrit, fanMinRpm: r.snmpEnvFanMin } } } },
        { metrics: { enabled: !!r.metricsEnabled, command: r.metricsCommands, intervalSec: r.metricsIntervalSec, diskWarn: r.metricsDiskWarn, diskCrit: r.metricsDiskCrit, memWarn: r.metricsMemWarn, memCrit: r.metricsMemCrit } },
        { httpProbe: { enabled: !!r.httpEnabled, url: r.httpUrl, intervalSec: r.httpIntervalSec, alertDays: r.httpAlertDays, keyword: r.httpKeyword } }
        ));
        if (!res || !res.ok) {
          perHost[r.host] = { state: 'error', text: (res && res.error) || '启动失败', since: Date.now() };
          allOk = false;
        }
      }
      state.monitorStatus[id] = { state: aggregateMonitorState(perHost) || 'connecting', text: aggregateMonitorText(perHost), perHost };
      refreshPanel();
      if (allOk) toast('已启动后台监控：' + (node ? node.name : id) + '（' + hosts.length + ' 个管理口）');
      else toast('部分管理口启动失败：' + (node ? node.name : id));
      return allOk;
    } else {
      // 停止：仅翻转启用位，不覆盖已保存的 hosts/密码（调用方可能传入脱敏后的配置）
      if (state.monitorCfg[id]) {
        state.monitorCfg[id].enabled = false;
        saveMonitorCfg().catch(() => {});
      } else {
        state.monitorCfg[id] = { hosts: [], enabled: false };
      }
      if (bridge) bridge.stop(id); // deviceId 作用域：停止该设备全部管理口任务
      delete state.monitorStatus[id];
      refreshPanel();
      toast('已停止后台监控');
      return true;
    }
  } catch (err) {
    toast('监控操作失败：' + String(err && err.message || err));
    return false;
  }
}

function stopMonitorForNode(id) {
  const bridge = monitorBridge(true); // 后台对齐：浏览器版静默
  if (bridge) bridge.stop(id);
  delete state.monitorStatus[id];
}

/** 右键「告警静默 1 小时」：静默期内该设备的离线/告警/指标/证书通知不弹，事件时间线照常记录 */
async function muteAlertsFor(id) {
  const bridge = monitorBridge();
  if (!bridge || !bridge.mute) { toast('告警静默需要桌面版（Electron）环境'); return; }
  try {
    const r = await bridge.mute({ deviceId: id, minutes: 60 });
    if (r && r.ok) {
      const t = r.until ? new Date(r.until) : null;
      toast('已静默 1 小时' + (t ? '（至 ' + U.fmtDateTime(t).slice(11, 16) + '）' : '') + '：事件仍记录，不再弹通知');
    } else toast((r && r.error) || '静默失败');
  } catch (e) { toast('静默失败：' + String((e && e.message) || e)); }
}

/* ================= 告警等级与分级提示音 =================
 * 等级定义、事件默认等级、音型规格都在 js/alert-level.js（与主进程同一份，避免两处口径漂移）；
 * 这里负责三件事：① 用 WebAudio 现场合成各等级音型（无音频文件、无外链，CSP 下可用）；
 * ② 「告警等级与提示音…」设置界面；③ 事件时间线上的等级徽标。 */
const ALV = globalThis.TopoAlertLevel || null;
const ALERT_LEVEL_FALLBACK = ['info', 'warning', 'critical', 'emergency'];
const ALERT_LEVEL_CN = { info: '提示', warning: '警告', critical: '严重', emergency: '紧急' };
/** 事件等级取值数组（alert-level.js 缺失时的兜底，保证界面不至于整块空白） */
function alertLevelList() { return (ALV && ALV.LEVELS) || ALERT_LEVEL_FALLBACK; }
function alertLevelName(lv) { return (ALV && ALV.levelName(lv)) || ALERT_LEVEL_CN[lv] || String(lv == null ? '' : lv); }
function alertLevelRank(lv) { return ALV ? ALV.rankOf(lv) : alertLevelList().indexOf(lv); }
/** 事件默认等级（渲染层只用于界面提示，权威判定在主进程） */
function alertLevelOf(type) { return ALV ? ALV.levelFor(type, null) : 'warning'; }

/* ---- 发声：WebAudio 合成。多台设备同时掉线时按最高等级合并 + 固定间隔，避免糊成一片长鸣 ---- */
const alertAudio = { ctx: null, pending: null, timer: null, busyUntil: 0, volume: 0.6 };
function alertAudioCtx() {
  if (alertAudio.ctx) return alertAudio.ctx;
  const Ctx = window.AudioContext || window.webkitAudioContext;
  if (!Ctx) return null;
  try { alertAudio.ctx = new Ctx(); } catch (e) { alertAudio.ctx = null; }
  return alertAudio.ctx;
}
/** 播放一个等级的音型：返回是否真的发声（无 WebAudio 环境返回 false） */
function playAlertTone(level, volume) {
  const spec = ALV && ALV.soundSpec ? ALV.soundSpec(level) : null;
  const ac = alertAudioCtx();
  if (!spec || !ac) return false;
  // 自动播放策略：首个用户手势前 AudioContext 可能处于 suspended；这里顺手 resume，
  // 恢复不了就这一次静默（值班场景下用户总有交互，不会一直哑）
  if (ac.state === 'suspended') { try { ac.resume(); } catch (e) { /* ignore */ } }
  const v = Math.max(0, Math.min(1, Number(volume))) * (Number(spec.gain) || 0.7) * 0.3;
  let at = ac.currentTime + 0.02;
  try {
    for (const w of (spec.waves || [])) {
      const dur = Number(w.d) || 0.1;
      const osc = ac.createOscillator();
      const g = ac.createGain();
      osc.type = w.type || 'sine';
      osc.frequency.value = Number(w.f) || 800;
      // 梯形包络（起落各 8ms）：直接开关增益会有咔哒爆音
      g.gain.setValueAtTime(0, at);
      g.gain.linearRampToValueAtTime(v, at + 0.008);
      g.gain.setValueAtTime(v, at + Math.max(0.008, dur - 0.008));
      g.gain.linearRampToValueAtTime(0, at + dur);
      osc.connect(g); g.connect(ac.destination);
      osc.start(at); osc.stop(at + dur + 0.01);
      at += dur + (Number(w.after) || 0);
    }
  } catch (e) { return false; }
  return true;
}
/** 主进程告警音入口：冷却期内的多次告警只保留最高等级（一条紧急不会淹没在十条提示里） */
function playAlertSound(level, volume) {
  if (!ALV || !ALV.isLevel(level)) return;
  if (Number.isFinite(Number(volume))) alertAudio.volume = Math.max(0, Math.min(1, Number(volume)));
  if (!alertAudio.pending || alertLevelRank(level) > alertLevelRank(alertAudio.pending)) alertAudio.pending = level;
  pumpAlertSound();
}
function pumpAlertSound() {
  if (alertAudio.timer) return;
  const now = Date.now();
  if (now < alertAudio.busyUntil) {
    alertAudio.timer = setTimeout(() => { alertAudio.timer = null; pumpAlertSound(); }, alertAudio.busyUntil - now);
    return;
  }
  const lv = alertAudio.pending;
  if (!lv) return;
  alertAudio.pending = null;
  const dur = (ALV && ALV.soundDurationMs) ? ALV.soundDurationMs(lv) : 600;
  alertAudio.busyUntil = Date.now() + dur + ((ALV && ALV.MIN_GAP_MS) || 900);
  playAlertTone(lv, alertAudio.volume);
}
/** 试听：无视冷却与最低等级门槛（用户显式点的），但会占用冷却窗口避免与真实告警叠音 */
function previewAlertSound(level, volume) {
  if (Number.isFinite(Number(volume))) alertAudio.volume = Math.max(0, Math.min(1, Number(volume)));
  const dur = (ALV && ALV.soundDurationMs) ? ALV.soundDurationMs(level) : 600;
  alertAudio.pending = null;
  if (alertAudio.timer) { clearTimeout(alertAudio.timer); alertAudio.timer = null; }
  alertAudio.busyUntil = Date.now() + dur + 300;
  if (!playAlertTone(level, alertAudio.volume)) toast('当前环境不支持提示音（需桌面版 / 支持 WebAudio 的浏览器）');
}
/** 音型摘要（设置界面展示：几声、最高频率），让「等级不同声音不同」看得见 */
function alertToneText(level) {
  const spec = ALV && ALV.soundSpec ? ALV.soundSpec(level) : null;
  if (!spec || !spec.waves || !spec.waves.length) return '';
  const freqs = spec.waves.map(w => Number(w.f) || 0);
  return spec.waves.length + ' 声 · ' + Math.min.apply(null, freqs) + '~' + Math.max.apply(null, freqs) + ' Hz';
}

/** 「告警等级与提示音…」：声音开关 / 最低发声等级 / 音量 / 逐事件等级改写（存主进程 settings.json） */
function openAlertSoundConfig() {
  const bridge = monitorBridge();
  if (!bridge || !bridge.getSettings) { toast('告警等级与提示音需要桌面版（Electron）环境'); return; }
  const rootNode = $('#modalRoot');
  const ov = document.createElement('div');
  ov.className = 'overlay';
  const levels = alertLevelList();
  const lvOptions = (cur) => levels.map(lv => '<option value="' + U.escHtml(lv) + '"' + (lv === cur ? ' selected' : '') + '>' + U.escHtml(alertLevelName(lv)) + '</option>').join('');
  const evTypes = (ALV && ALV.EVENT_TYPES) || [];
  const evRows = evTypes.map(e => {
    const dft = alertLevelOf(e.type);
    return '<div class="as-ev" data-type="' + U.escHtml(e.type) + '"><span class="as-ev-nm">' + U.escHtml(e.label)
      + ' <span class="as-ev-dft" title="默认等级（本项已被改写）" hidden>默认 ' + U.escHtml(alertLevelName(dft)) + '</span></span>'
      + '<select class="as-ev-sel" title="该事件的告警等级">' + lvOptions(dft) + '</select></div>';
  }).join('');
  ov.innerHTML = `
    <div class="modal ws-dialog as-dialog" role="dialog" style="width:660px">
      <h3>告警等级与提示音</h3>
      <div class="m-sub">告警按 <b>提示 &lt; 警告 &lt; 严重 &lt; 紧急</b> 四级提醒，不同等级发出不同音型（现场合成，不依赖音频文件）。等级决定两件事：<b>是否发声</b>（低于「最低发声等级」的告警只记事件、不出声）与<b>怎么响</b>。事件时间线同样按等级标注，便于值班时快速分辨轻重缓急。</div>
      <div class="frow" style="display:flex;align-items:center;gap:18px;flex-wrap:wrap">
        <label class="as-ck" title="关闭后所有告警都不再发声，系统通知也一并静音（事件时间线照常记录）"><input id="asEnabled" type="checkbox" checked/>告警时按等级发出提示音</label>
        <label class="as-ck">最低发声等级 <select id="asMin">${lvOptions('warning')}</select></label>
        <label class="as-ck">音量 <input id="asVol" type="range" min="0" max="100" step="1" value="60" style="width:110px"/>
          <span id="asVolTxt" class="as-vol">60%</span></label>
        <label class="as-ck" title="未确认的告警（警告及以上）超过该时长后，升一级并重发通知（系统通知 + 提示音 + Webhook 同源）；每条只升级一次，0 = 关闭">未确认升级重发 <input id="asEsc" type="number" min="0" max="1440" step="5" value="0" style="width:66px"/> 分钟（0 关闭）</label>
        <button type="button" class="tb as-tryall" id="asTryAll" title="依次试听四个等级的音型">依次试听</button>
      </div>
      <div class="as-sect">各等级音型</div>
      <div class="as-tone-list">${levels.map(lv => '<div class="as-tone"><span class="as-lv lvl-' + U.escHtml(lv) + '">' + U.escHtml(alertLevelName(lv)) + '</span><span class="as-tone-t">' + U.escHtml(alertToneText(lv)) + '</span><button type="button" class="tb as-try" data-lv="' + U.escHtml(lv) + '">试听</button></div>').join('')}</div>
      <div class="as-sect">事件等级（逐项可改；「设备离线」等已有合理默认）</div>
      <div class="as-ev-list">${evRows || '<div class="m-sub">等级表不可用</div>'}</div>
      <div class="m-actions">
        <button type="button" class="tb" data-act="reset" title="恢复全部默认等级与提示音设置">恢复默认</button>
        <button type="button" class="tb" data-act="cancel">取消</button>
        <button type="button" class="tb primary" data-act="save">保存</button>
      </div>
    </div>`;
  rootNode.appendChild(ov);
  ov.tabIndex = -1; ov.focus();
  const close = () => ov.remove();
  ov.addEventListener('pointerdown', (e) => { if (e.target === ov) close(); });
  ov.addEventListener('keydown', (e) => { if (e.key === 'Escape') { e.stopPropagation(); close(); } });
  const volEl = ov.querySelector('#asVol');
  const volTxt = ov.querySelector('#asVolTxt');
  const curVolume = () => Math.max(0, Math.min(100, parseInt(volEl.value, 10) || 0)) / 100;
  // 「默认 X」小标只在等级被改写后出现：与下拉同值时是冗余信息，一堆重复标签只会让人看不清哪几项被改过
  const syncDftChip = (row) => {
    const dft = alertLevelOf(row.dataset.type);
    const chip = row.querySelector('.as-ev-dft');
    if (!chip) return;
    chip.hidden = (row.querySelector('.as-ev-sel').value === dft);
    chip.textContent = '默认 ' + alertLevelName(dft);
  };
  ov.querySelectorAll('.as-ev').forEach(row => {
    row.querySelector('.as-ev-sel').onchange = () => syncDftChip(row);
    syncDftChip(row);
  });
  volEl.oninput = () => { volTxt.textContent = volEl.value + '%'; };
  // 音量滑条即点即听：拖动时能直接听出音量大小（不试听就不知道该设多少）
  volEl.onchange = () => previewAlertSound('warning', curVolume());
  ov.querySelectorAll('.as-try').forEach(btn => { btn.onclick = () => previewAlertSound(btn.dataset.lv, curVolume()); });
  ov.querySelector('#asTryAll').onclick = () => {
    // 依次试听：靠合成器排程错开，不阻塞界面（点一次听全，不用逐个点）
    let i = 0;
    const next = () => {
      if (!document.body.contains(ov) || i >= levels.length) return;
      previewAlertSound(levels[i], curVolume());
      const ms = ((ALV && ALV.soundDurationMs) ? ALV.soundDurationMs(levels[i]) : 600) + 250;
      i++;
      setTimeout(next, ms);
    };
    next();
  };
  // 读当前设置（含用户已改写的等级表）
  bridge.getSettings().then((r) => {
    if (!r || !r.ok || !document.body.contains(ov)) return;
    const snd = r.sound || {};
    ov.querySelector('#asEnabled').checked = snd.enabled !== false;
    ov.querySelector('#asMin').value = snd.minLevel || 'warning';
    ov.querySelector('#asEsc').value = snd.escalateMin || 0;
    const pct = Math.round((snd.volume != null ? snd.volume : 0.6) * 100);
    volEl.value = String(pct);
    volTxt.textContent = pct + '%';
    const lvMap = r.levels || {};
    ov.querySelectorAll('.as-ev').forEach(row => {
      const v = lvMap[row.dataset.type];
      if (v) row.querySelector('.as-ev-sel').value = v;
      syncDftChip(row);
    });
  }).catch(() => { /* 读取失败按默认展示，保存时会覆盖 */ });
  ov.querySelector('[data-act=cancel]').onclick = close;
  ov.querySelector('[data-act=reset]').onclick = () => {
    ov.querySelector('#asEnabled').checked = true;
    ov.querySelector('#asMin').value = (ALV && ALV.DEFAULT_MIN_LEVEL) || 'warning';
    ov.querySelector('#asEsc').value = 0;
    volEl.value = String(Math.round(((ALV && ALV.DEFAULT_VOLUME) || 0.6) * 100));
    volTxt.textContent = volEl.value + '%';
    ov.querySelectorAll('.as-ev').forEach(row => { row.querySelector('.as-ev-sel').value = alertLevelOf(row.dataset.type); syncDftChip(row); });
    toast('已恢复默认等级与提示音设置，点「保存」生效');
  };
  ov.querySelector('[data-act=save]').onclick = async () => {
    const levels2 = {};
    ov.querySelectorAll('.as-ev').forEach(row => {
      const v = row.querySelector('.as-ev-sel').value;
      // 只提交与默认不同的项：默认表升级后未被用户改写的类型自动跟随新默认
      if (v && v !== alertLevelOf(row.dataset.type)) levels2[row.dataset.type] = v;
    });
    const sound = { enabled: ov.querySelector('#asEnabled').checked, minLevel: ov.querySelector('#asMin').value, volume: curVolume(), escalateMin: Math.max(0, Math.min(1440, parseInt(ov.querySelector('#asEsc').value, 10) || 0)) };
    alertAudio.volume = sound.volume;
    try {
      if (bridge.setSound) await bridge.setSound(sound);
      if (bridge.setAlertLevels) await bridge.setAlertLevels(levels2);
    } catch (e) { toast('保存失败：' + String((e && e.message) || e)); return; }
    close();
    toast(sound.enabled
      ? '已保存：' + alertLevelName(sound.minLevel) + '及以上告警发声，音量 ' + Math.round(sound.volume * 100) + '%'
      : '已保存：告警提示音已关闭（事件与系统通知照常，通知本身也静音）');
  };
}

/** 「告警外发（Webhook）…」：把告警转发到企业微信/钉钉/飞书群机器人或自建接收端——人离开电脑也能收到。
 *  与系统通知同源同等级（挂在 notifyUser 出口），受「最低外发等级」与冷却约束；secret 密文落盘、
 *  界面只见「已设置」；发送失败尽力而为（事件时间线仍有全量记录）。 */
function openWebhookConfig() {
  const bridge = monitorBridge();
  if (!bridge || !bridge.getSettings || !bridge.setWebhook) { toast('告警外发需要桌面版（Electron）环境'); return; }
  const rootNode = $('#modalRoot');
  const ov = document.createElement('div');
  ov.className = 'overlay';
  const levels = alertLevelList();
  const lvOptions = (cur) => levels.map(lv => '<option value="' + U.escHtml(lv) + '"' + (lv === cur ? ' selected' : '') + '>' + U.escHtml(alertLevelName(lv)) + '</option>').join('');
  const fmtOptions = (cur) => ['generic', 'wecom', 'dingtalk', 'feishu'].map(f =>
    '<option value="' + f + '"' + (f === cur ? ' selected' : '') + '>'
    + ({ generic: '通用 JSON（自建接收端）', wecom: '企业微信群机器人', dingtalk: '钉钉群机器人（可选加签）', feishu: '飞书群机器人（可选签名）' }[f]) + '</option>').join('');
  ov.innerHTML = `
    <div class="modal ws-dialog" role="dialog" style="width:600px">
      <h3>告警外发（Webhook）</h3>
      <div class="m-sub">把告警转发到 <b>企业微信 / 钉钉 / 飞书群机器人</b>或自建接收端——手机上即可收到，人不在电脑前也不漏。与系统通知<b>同源同等级</b>：低于最低外发等级的告警不外发；冷却期内的新告警不重复外发（事件时间线均有全量记录）。地址与密钥仅保存在本机（密钥加密落盘）。</div>
      <div class="frow" style="display:flex;align-items:center;gap:16px;flex-wrap:wrap">
        <label class="as-ck" title="开启后按最低外发等级转发告警"><input id="whEnabled" type="checkbox"/>启用告警外发</label>
        <label class="as-ck">最低外发等级 <select id="whMin">${lvOptions('critical')}</select></label>
        <label class="as-ck" title="两次外发的最小间隔：防极端刷屏（依赖抑制已归并下游离线，通常无需调大）">冷却 <input id="whCd" type="number" min="0" max="3600" style="width:64px" value="10"/> 秒</label>
      </div>
      <div class="frow"><label>消息格式</label><select id="whFmt" style="flex:1">${fmtOptions('generic')}</select></div>
      <div class="frow"><label>Webhook 地址</label><input id="whUrl" type="text" placeholder="https://qyapi.weixin.qq.com/cgi-bin/webhook/send?key=…" style="flex:1" autocomplete="off" spellcheck="false"/></div>
      <div class="frow"><label>加签密钥</label><input id="whSecret" type="password" placeholder="（钉钉/飞书加签密钥，可选）" style="flex:1" autocomplete="new-password"/>
        <button type="button" class="tb" id="whSecretClear" hidden style="padding:2px 8px;font-size:11px" title="移除已保存的加签密钥">移除</button>
        <span id="whSecretState" class="t-mut" style="white-space:nowrap"></span></div>
      <div class="m-sub">钉钉机器人安全设置选「加签」、飞书选「签名校验」时填密钥；企业微信与通用 JSON 留空。密钥经系统加密保存在本机，界面上不再回显。</div>
      <div class="m-actions">
        <button type="button" class="tb" id="whTest" title="按当前弹窗里填写的地址/格式/密钥立即发一条测试消息（无需先保存）">发送测试</button>
        <button type="button" class="tb" data-act="cancel">取消</button>
        <button type="button" class="tb primary" data-act="save">保存</button>
      </div>
    </div>`;
  rootNode.appendChild(ov);
  ov.tabIndex = -1; ov.focus();
  const close = () => ov.remove();
  ov.addEventListener('pointerdown', (e) => { if (e.target === ov) close(); });
  ov.addEventListener('keydown', (e) => { if (e.key === 'Escape') { e.stopPropagation(); close(); } });
  let savedHasSecret = false, clearSecret = false;
  bridge.getSettings().then((r) => {
    if (!r || !r.ok || !document.body.contains(ov)) return;
    const w = r.webhook || {};
    ov.querySelector('#whEnabled').checked = !!w.enabled;
    ov.querySelector('#whMin').value = w.minLevel || 'critical';
    ov.querySelector('#whCd').value = String(w.cooldownSec != null ? w.cooldownSec : 10);
    ov.querySelector('#whFmt').value = w.format || 'generic';
    ov.querySelector('#whUrl').value = w.url || '';
    savedHasSecret = !!w.hasSecret;
    ov.querySelector('#whSecretState').textContent = savedHasSecret ? '已设置（输入框留空保存则保持不变）' : '';
    ov.querySelector('#whSecretClear').hidden = !savedHasSecret;
  }).catch(() => { /* 读取失败按默认展示 */ });
  ov.querySelector('#whSecretClear').onclick = () => {
    clearSecret = true;
    ov.querySelector('#whSecretClear').hidden = true;
    ov.querySelector('#whSecretState').textContent = '保存后将移除已设置的密钥';
  };
  ov.querySelector('#whTest').onclick = async () => {
    if (!bridge.webhookTest) { toast('当前版本主进程不支持测试发送'); return; }
    const btn = ov.querySelector('#whTest');
    btn.disabled = true; btn.textContent = '发送中…';
    try {
      const r = await bridge.webhookTest({
        url: ov.querySelector('#whUrl').value.trim(),
        format: ov.querySelector('#whFmt').value,
        secret: ov.querySelector('#whSecret').value
      });
      toast(r && r.ok ? '测试消息已发出：接收端返回成功（2xx）' : '测试失败：' + ((r && r.error) || '未知错误'));
    } catch (e) { toast('测试失败：' + String((e && e.message) || e)); }
    btn.disabled = false; btn.textContent = '发送测试';
  };
  ov.querySelector('[data-act=cancel]').onclick = close;
  ov.querySelector('[data-act=save]').onclick = async () => {
    const url = ov.querySelector('#whUrl').value.trim();
    if (ov.querySelector('#whEnabled').checked && !/^https?:\/\/./i.test(url)) { toast('启用外发需填写有效的 http(s) Webhook 地址'); return; }
    const secretInput = ov.querySelector('#whSecret').value;
    const webhook = {
      enabled: ov.querySelector('#whEnabled').checked,
      url: url,
      format: ov.querySelector('#whFmt').value,
      minLevel: ov.querySelector('#whMin').value,
      cooldownSec: Math.max(0, Math.min(3600, parseInt(ov.querySelector('#whCd').value, 10) || 10))
    };
    // secret 三态：有输入 → 提交明文（落盘前主进程加密）；留空且已设置 → 不提交（保持不变）；点过「移除」→ 提交空串
    if (secretInput) webhook.secret = secretInput;
    else if (clearSecret) webhook.secret = '';
    try { await bridge.setWebhook(webhook); } catch (e) { toast('保存失败：' + String((e && e.message) || e)); return; }
    close();
    toast(webhook.enabled ? '已保存：' + alertLevelName(webhook.minLevel) + '及以上告警将外发到 Webhook' : '已保存：告警外发已关闭');
  };
}

/* ================= 端到端链路连通性监测（监控 ▾ 采集与告警 ▸ 链路连通性监测…） =================
 * 拓扑 → 任务（逐段与目标地址）由 js/link-path.js 的公用逻辑算好，下发主进程后按间隔探测
 * （本机 ICMP/TCP，或从段起点设备执行 ping），结果经 link:result / link:state 回推，
 * 逐段明细与状态翻转事件都在面板与监控中心「链路」页签里呈现。
 * 持久化只存「拓扑与策略」：探测凭据要么是统一凭据库的 credId，要么在**发送前**从该设备的
 * 监控配置现取——明文只经 IPC 进主进程内存，不落 localStorage（与监控任务同一条安全口径）。 */
const LP = globalThis.TopoLinkPath || null;
const LINK_TASKS_KEY = 'nettopo.linkTasks';
const LINK_OVERLAY_KEY = 'nettopo.linkOverlay';
const LINK_STATE_CN = { up: '连通', down: '中断', unknown: '未知' };
const LINK_MODE_CN = { local: '本机', device: '设备侧' };
/** 视图刷新回调（面板与监控中心「链路」页签各自注册，探测结果到达时统一刷新） */
const linkViewRefreshers = new Set();

function linkBridge(silent) {
  if (window.topoLink && window.topoLink.start) return window.topoLink;
  if (!silent) toast('链路连通性监测需要桌面版（Electron）环境');
  return null;
}
function linkTasks() { if (!Array.isArray(state.linkTasks)) state.linkTasks = []; return state.linkTasks; }
function linkTaskOf(key) { return linkTasks().find(t => t && t.id === key) || null; }
function linkStatusOf(key) { return (state.linkStatus && state.linkStatus[key]) || null; }
/** 链路任务 → 可持久化形态（剥离凭据：只留 credId / 跟随监控配置的标记） */
function stripLinkTask(t) {
  if (!t || !t.id) return null;
  return {
    id: String(t.id), kind: t.kind === 'path' ? 'path' : 'link', name: String(t.name || ''),
    enabled: t.enabled !== false, mode: t.mode === 'device' ? 'device' : 'local',
    protocol: t.protocol === 'tcp' ? 'tcp' : 'icmp', port: parseInt(t.port, 10) || 80,
    intervalSec: parseInt(t.intervalSec, 10) || 60, timeoutMs: parseInt(t.timeoutMs, 10) || 3000,
    vendor: String(t.vendor || 'generic'), failThreshold: parseInt(t.failThreshold, 10) || 2,
    okThreshold: parseInt(t.okThreshold, 10) || 1, baselineFirst: t.baselineFirst !== false,
    credMode: t.credMode === 'cred' ? 'cred' : 'monitor', credId: String(t.credId || ''),
    linkIds: (Array.isArray(t.linkIds) ? t.linkIds : []).map(String).slice(0, 24),
    nodeIds: (Array.isArray(t.nodeIds) ? t.nodeIds : []).map(String).slice(0, 13),
    segments: (Array.isArray(t.segments) ? t.segments : []).slice(0, 12).map(s => ({
      index: s.index, linkId: String(s.linkId || ''), aId: String(s.aId || ''), bId: String(s.bId || ''),
      aName: String(s.aName || ''), bName: String(s.bName || ''), target: String(s.target || ''),
      targetKind: s.targetKind === 'mgmt' ? 'mgmt' : 'ifip', aIf: String(s.aIf || ''), bIf: String(s.bIf || ''),
      from: { deviceId: String((s.from && s.from.deviceId) || ''), name: String((s.from && s.from.name) || ''), host: String((s.from && s.from.host) || '') }
    }))
  };
}
function saveLinkTasks() {
  try { localStorage.setItem(LINK_TASKS_KEY, JSON.stringify(linkTasks().map(stripLinkTask).filter(Boolean))); } catch (e) { /* 存储超限忽略 */ }
}
function loadLinkTasks() {
  try {
    const raw = localStorage.getItem(LINK_TASKS_KEY);
    const arr = raw ? JSON.parse(raw) : [];
    return Array.isArray(arr) ? arr.map(stripLinkTask).filter(Boolean) : [];
  } catch (e) { return []; }
}
/** 发送给主进程的载荷：补上探测凭据（设备模式）。凭据只在这一次 IPC 里出现，不写 state、不落盘 */
function linkPayloadOf(t) {
  const out = stripLinkTask(t);
  if (!out || out.mode !== 'device') return out;
  for (const s of out.segments) {
    const f = s.from;
    if (out.credMode === 'cred' && out.credId) { f.credId = out.credId; continue; }
    // 跟随该设备「设备监控」配置的凭据：优先匹配同一个管理地址，其次该设备的第一行
    const rows = normalizeMonitorHosts(state.monitorCfg[f.deviceId]);
    const row = rows.find(r => String(r.host) === String(f.host)) || rows[0];
    if (!row) continue;                       // 无凭据：主进程会以「缺少管理地址」如实拒绝启动
    f.host = f.host || String(row.host || '');
    // 该管理口的监控配置走凭据库档案：渲染层没有明文可取，直接转交 credId 由主进程补齐
    if (row.credId) { f.credId = row.credId; continue; }
    f.port = row.port || ''; f.protocol = row.protocol || 'ssh';
    f.username = row.username || ''; f.password = row.password || '';
    f.privateKey = row.privateKey || ''; f.keyPassphrase = row.keyPass || '';
    f.expectFp = f.expectFp || trustedFpOf(f.host, row.port);
  }
  return out;
}
/** 配置签名：内容变了才重启任务（主进程不比对配置，重下发即生效） */
function linkTaskSignature(t) {
  const c = stripLinkTask(t);
  if (!c) return '';
  return JSON.stringify(c);
}
function nextLinkTaskId(prefix) {
  const used = new Set(linkTasks().map(t => t.id));
  for (let i = 1; i < 9999; i++) { const id = (prefix || 'lk') + i; if (!used.has(id)) return id; }
  return (prefix || 'lk') + Date.now();
}
/** 链路状态叠加开关（默认开）：连线按监测结论着色 */
function linkOverlayOn() { try { return localStorage.getItem(LINK_OVERLAY_KEY) !== '0'; } catch (e) { return true; } }
/** 取最坏状态：中断 > 未知 > 连通（一条连线被多个任务覆盖时以最差者告警） */
function worstLinkState(a, b) {
  const rank = { '': 0, up: 1, unknown: 2, down: 3 };
  return (rank[b] || 0) > (rank[a] || 0) ? b : a;
}
/** 把监测结论画到连线上（结果按间隔高频到达，渲染层内部做状态比较，未变不重绘） */
function syncLinkMonOverlay() {
  const map = new Map();
  if (linkOverlayOn()) {
    for (const t of linkTasks()) {
      const st = linkStatusOf(t.id);
      if (!st || !st.baselined || !st.state) continue;
      for (const lid of (t.linkIds || [])) map.set(lid, worstLinkState(map.get(lid), st.state));
    }
  }
  renderer.setLinkStates(map);
}
/** 侧栏设备的链路监测标记（方形小点，与圆形「监控」标记区分）：有中断标红，全部连通标绿 */
function linkBadgeHtml(nodeId) {
  let total = 0, down = 0;
  for (const t of linkTasks()) {
    if (!t.enabled) continue;
    const hit = (t.nodeIds || []).indexOf(nodeId) >= 0
      || (t.segments || []).some(s => s.aId === nodeId || s.bId === nodeId || (s.from && s.from.deviceId === nodeId));
    if (!hit) continue;
    total++;
    const st = linkStatusOf(t.id);
    if (st && st.state === 'down') down++;
  }
  if (!total) return '';
  return down
    ? '<span class="lk-badge down" title="端到端链路监测：' + down + '/' + total + ' 条中断（监控 ▾ 采集与告警 ▸ 链路连通性监测…）"></span>'
    : '<span class="lk-badge ok" title="端到端链路监测：' + total + ' 条全部连通"></span>';
}
/** 拉取主进程运行态并刷新画布着色 / 面板 / 监控中心 */
async function syncLinkStatus() {
  const bridge = linkBridge(true);
  if (!bridge || !bridge.status) return;
  try {
    const r = await bridge.status();
    const items = (r && r.ok && Array.isArray(r.items)) ? r.items : [];
    const map = {};
    for (const it of items) map[it.key] = it;
    state.linkStatus = map;
  } catch (e) { /* 拉取失败保留上次状态 */ }
  syncLinkMonOverlay();
  for (const fn of linkViewRefreshers) { try { fn(); } catch (e) { /* 单个视图刷新失败不影响其余 */ } }
}
/** 与主进程运行态对齐：停掉多余任务、启动缺失或配置已变的任务（与 reconcileMonitors 同口径的置脏重跑） */
async function reconcileLinkMon() {
  const bridge = linkBridge(true);
  if (!bridge) return;
  if (reconcileLinkMon._busy) { reconcileLinkMon._dirty = true; return; }
  reconcileLinkMon._busy = true;
  try {
    let items = [];
    try { const r = await bridge.status(); items = (r && r.ok && Array.isArray(r.items)) ? r.items : []; } catch (e) { /* 视为无运行任务 */ }
    const running = new Map(items.map(i => [i.key, i]));
    const sent = (state.linkSentSig && typeof state.linkSentSig === 'object') ? state.linkSentSig : (state.linkSentSig = {});
    const desired = new Map();
    for (const t of linkTasks()) if (t.enabled) desired.set(t.id, t);
    for (const key of running.keys()) {
      if (!desired.has(key)) { try { await bridge.stop(key); } catch (e) { /* ignore */ } delete sent[key]; }
    }
    for (const [key, t] of desired) {
      const sig = linkTaskSignature(t);
      if (running.has(key) && sent[key] === sig) continue;   // 在跑且配置没变：不动它
      if (running.has(key)) { try { await bridge.stop(key); } catch (e) { /* ignore */ } }
      const res = await bridge.start(linkPayloadOf(t));
      if (res && res.ok) sent[key] = sig;
      else { delete sent[key]; toast('链路监测「' + t.name + '」启动失败：' + ((res && res.error) || '未知错误')); }
    }
    await syncLinkStatus();
  } catch (e) {
    // 桥断/主进程异常：如实提示，不再以 unhandled rejection 形式漏出（置脏重跑语义由 finally 保留）
    toast('链路监测与后台对齐失败：' + String((e && e.message) || e), 'error');
  } finally {
    reconcileLinkMon._busy = false;
    if (reconcileLinkMon._dirty) { reconcileLinkMon._dirty = false; reconcileLinkMon(); }
  }
}
/** 任务增删改的统一出口：落盘 + 与主进程对齐 */
function commitLinkTasks(msg) {
  saveLinkTasks();
  reconcileLinkMon();
  for (const fn of linkViewRefreshers) { try { fn(); } catch (e) { /* ignore */ } }
  if (msg) toast(msg);
}
function removeLinkTask(key) {
  const arr = linkTasks();
  const i = arr.findIndex(t => t.id === key);
  if (i < 0) return;
  arr.splice(i, 1);
  if (state.linkStatus) delete state.linkStatus[key];
  const bridge = linkBridge(true);
  if (bridge && bridge.stop) { try { bridge.stop(key); } catch (e) { /* ignore */ } }
  if (state.linkSentSig) delete state.linkSentSig[key];
  commitLinkTasks('已删除链路监测任务');
}
/** 为当前图纸的全部连线生成监测任务（已有任务覆盖的连线跳过；无可用地址的连线如实计数） */
function addLinkTasksForAllLinks() {
  if (!LP) { toast('链路监测逻辑未加载'); return; }
  if (!state.links.length) { toast('当前图纸没有连线'); return; }
  const covered = new Set();
  for (const t of linkTasks()) for (const lid of (t.linkIds || [])) covered.add(lid);
  const todo = state.links.filter(l => !covered.has(l.id));
  if (!todo.length) { toast('当前图纸的连线都已建立监测任务'); return; }
  const built = LP.buildLinkTasks({ nodes: state.nodes, links: todo });
  if (!built.tasks.length) {
    toast('没有可监测的连线：' + (built.skipped[0] ? built.skipped[0].reason : '缺少地址'));
    return;
  }
  for (const t of built.tasks) {
    t.id = nextLinkTaskId('lk');
    t.mode = 'local';
    linkTasks().push(stripLinkTask(t));
  }
  commitLinkTasks('已为 ' + built.tasks.length + ' 条连线建立监测'
    + (built.skipped.length ? '；' + built.skipped.length + ' 条跳过（' + built.skipped[0].reason + '）' : ''));
}
/** 新建端到端路径监测：选起点/终点 + 探测方式（本机逐跳 / 从源设备侧） */
function openLinkPathDialog() {
  if (!LP) { toast('链路监测逻辑未加载'); return; }
  if (state.nodes.length < 2) { toast('至少需要两台设备才能建立端到端路径监测'); return; }
  const nodeOpts = (selId) => state.nodes.map(n => '<option value="' + U.escHtml(n.id) + '"' + (n.id === selId ? ' selected' : '') + '>' + U.escHtml(n.name) + '</option>').join('');
  const optsFrom = nodeOpts(state.nodes[0].id);
  const optsTo = nodeOpts((state.nodes[1] || state.nodes[0]).id);   // 终点默认第二台：默认两端同一台会让「建立监测」直接被拒
  const byId = new Map(state.nodes.map(n => [n.id, n]));
  const rootNode = $('#modalRoot');
  const ov = document.createElement('div');
  ov.className = 'overlay';
  ov.innerHTML = `
    <div class="modal ws-dialog" role="dialog" style="width:560px">
      <h3>新建端到端路径监测</h3>
      <div class="m-sub">沿拓扑自动选路（最宽路径），逐段探测并定位断点。<b>本机</b>模式从本机逐跳探测目标接口 IP（零配置，要求本机能到达这些地址）；<b>设备侧</b>模式从每段起点设备执行 ping（设备视角最准，需该设备有可用凭据）。</div>
      <div class="frow"><div class="frow-inline">
        <div class="frow"><label>起点设备</label><select id="lkFrom">${optsFrom}</select></div>
        <div class="frow"><label>终点设备</label><select id="lkTo">${optsTo}</select></div>
      </div></div>
      <div class="frow"><div class="frow-inline">
        <div class="frow"><label>探测方式</label><select id="lkMode">
          <option value="local">本机逐跳探测</option>
          <option value="device">从段起点设备探测</option>
        </select></div>
        <div class="frow"><label>协议</label><select id="lkProto"><option value="icmp">ICMP（ping）</option><option value="tcp">TCP 端口</option></select></div>
        <div class="frow" id="lkPortRow" hidden><label>TCP 端口</label><input id="lkPort" type="number" min="1" max="65535" value="80"/></div>
      </div></div>
      <div class="frow"><div class="frow-inline">
        <div class="frow"><label>探测间隔（秒）</label><input id="lkInterval" type="number" min="10" max="3600" value="60"/></div>
        <div class="frow"><label>连续失败判中断</label><input id="lkFail" type="number" min="1" max="5" value="2"/></div>
        <div class="frow"><label>超时（毫秒）</label><input id="lkTimeout" type="number" min="500" max="30000" step="500" value="3000"/></div>
      </div></div>
      <div class="frow" id="lkDevRow" hidden><label>设备厂家（设备侧模式的 ping 语法）</label><select id="lkVendor">
        <option value="generic">通用 / Linux（ping -c N -W S）</option>
        <option value="huawei">华为（ping -c N，经典 VRP / 云路由通用）</option>
        <option value="h3c">H3C Comware（ping -c N）</option>
        <option value="cisco">思科 IOS（ping ip repeat N timeout S）</option>
        <option value="ruijie">锐捷（ping -c N）</option>
        <option value="juniper">Juniper Junos（ping ip count N rapid）</option>
        <option value="fortinet">飞塔 FortiGate（execute ping）</option>
      </select></div>
      <div class="frow" id="lkCredRow" hidden><label>探测凭据</label>
        <select id="lkCred">
          <option value="monitor">跟随各段起点设备的「设备监控」凭据</option>
          <option value="cred">统一凭据库条目</option>
        </select>
        <select id="lkCredId" hidden title="统一凭据库条目"></select>
      </div>
      <div class="frow"><label class="ck-field"><input id="lkBaseline" type="checkbox" checked/><span>首轮探测只建立基线（不报警），此后仅状态翻转时告警——避免「本机天生到不了该地址」刷屏</span></label></div>
      <div class="m-actions">
        <button type="button" class="tb" data-act="cancel">取消</button>
        <button type="button" class="tb primary" data-act="ok">建立监测</button>
      </div>
    </div>`;
  rootNode.appendChild(ov);
  ov.tabIndex = -1; ov.focus();
  const close = () => ov.remove();
  ov.addEventListener('pointerdown', (e) => { if (e.target === ov) close(); });
  ov.addEventListener('keydown', (e) => { if (e.key === 'Escape') { e.stopPropagation(); close(); } });
  const syncRows = () => {
    const dev = ov.querySelector('#lkMode').value === 'device';
    ov.querySelector('#lkDevRow').hidden = !dev;
    ov.querySelector('#lkCredRow').hidden = !dev;
    ov.querySelector('#lkPortRow').hidden = ov.querySelector('#lkProto').value !== 'tcp';
    const byCred = ov.querySelector('#lkCred').value === 'cred';
    ov.querySelector('#lkCredId').hidden = !dev || !byCred;
    if (dev && byCred) loadCredOptions();
  };
  ov.querySelector('#lkMode').onchange = syncRows;
  ov.querySelector('#lkProto').onchange = syncRows;
  ov.querySelector('#lkCred').onchange = syncRows;
  /** 统一凭据库条目按需拉取（只回 id 与展示名，不含口令） */
  const loadCredOptions = async () => {
    const sel = ov.querySelector('#lkCredId');
    if (sel.dataset.loaded === '1') return;
    sel.dataset.loaded = '1';
    try {
      const r = await window.topoCred.list();
      const items = (r && r.ok && Array.isArray(r.items)) ? r.items : [];
      sel.innerHTML = items.length
        ? items.map(c => '<option value="' + U.escHtml(c.id) + '">' + U.escHtml(c.name || c.username || c.id) + '</option>').join('')
        : '<option value="">（凭据库为空）</option>';
    } catch (e) { sel.innerHTML = '<option value="">（读取失败）</option>'; }
  };
  syncRows();
  ov.querySelector('[data-act=cancel]').onclick = close;
  ov.querySelector('[data-act=ok]').onclick = () => {
    const from = ov.querySelector('#lkFrom').value, to = ov.querySelector('#lkTo').value;
    if (from === to) { toast('起点与终点不能相同'); return; }
    const id = nextLinkTaskId('p');
    // 渲染层传 U.bestPath：选路语义（聚合组求和、最宽路径）与「路径分析」完全一致
    const r = LP.buildPathTask({ nodes: state.nodes, links: state.links }, from, to, {
      id: id, bestPath: U.bestPath,
      mode: ov.querySelector('#lkMode').value,
      protocol: ov.querySelector('#lkProto').value,
      port: parseInt(ov.querySelector('#lkPort').value, 10) || 80,
      intervalSec: parseInt(ov.querySelector('#lkInterval').value, 10) || 60,
      timeoutMs: parseInt(ov.querySelector('#lkTimeout').value, 10) || 3000,
      failThreshold: parseInt(ov.querySelector('#lkFail').value, 10) || 2,
      vendor: ov.querySelector('#lkVendor').value,
      baselineFirst: ov.querySelector('#lkBaseline').checked,
      fromExtra: (deviceId) => {
        const n = byId.get(deviceId);
        const row = normalizeMonitorHosts(state.monitorCfg[deviceId])[0];
        return {
          deviceId: deviceId, name: String((n && n.name) || ''),
          host: (row && row.host) || U.nodeMgmts(n)[0] || '',
          port: row ? row.port : '', protocol: row ? row.protocol : '',
          expectFp: trustedFpOf((row && row.host) || U.nodeMgmts(n)[0] || '', row && row.port)
        };
      }
    });
    if (!r.ok) { toast(r.error); return; }
    const t = stripLinkTask(r.task);
    t.credMode = ov.querySelector('#lkCred') && ov.querySelector('#lkCred').value === 'cred' ? 'cred' : 'monitor';
    if (t.mode === 'device' && t.credMode === 'cred') {
      const cid = String(ov.querySelector('#lkCredId').value || '');
      if (!cid) { toast('请先选择统一凭据库条目（或在「监控 ▾ 服务与凭据 ▸ 凭据库…」中新增）'); return; }
      t.credId = cid;
    }
    linkTasks().push(t);
    close();
    commitLinkTasks('已建立' + t.name + '（' + (t.mode === 'device' ? '设备侧' : '本机') + '探测）'
      + (r.skipped && r.skipped.length ? '；' + r.skipped.length + ' 段跳过' : ''));
  };
}
/** 编辑任务：间隔 / 阈值 / 探测方式 / 启停（不改段结构——段由拓扑决定，拓扑变了请重建） */
function openLinkTaskEdit(key) {
  const t = linkTaskOf(key);
  if (!t) { toast('任务不存在'); return; }
  const rootNode = $('#modalRoot');
  const ov = document.createElement('div');
  ov.className = 'overlay';
  ov.innerHTML = `
    <div class="modal ws-dialog" role="dialog" style="width:520px">
      <h3>链路监测设置</h3>
      <div class="m-sub">${U.escHtml(t.name)}<br/>共 ${t.segments.length} 段：${U.escHtml(t.segments.map(s => s.from.name + ' → ' + s.target).join('；'))}</div>
      <div class="frow"><label>任务名称</label><input id="leName" type="text" maxlength="120" value="${U.escHtml(t.name)}"/></div>
      <div class="frow"><div class="frow-inline">
        <div class="frow"><label>探测方式</label><select id="leMode">
          <option value="local"${t.mode !== 'device' ? ' selected' : ''}>本机逐跳探测</option>
          <option value="device"${t.mode === 'device' ? ' selected' : ''}>从段起点设备探测</option>
        </select></div>
        <div class="frow"><label>协议</label><select id="leProto">
          <option value="icmp"${t.protocol !== 'tcp' ? ' selected' : ''}>ICMP（ping）</option>
          <option value="tcp"${t.protocol === 'tcp' ? ' selected' : ''}>TCP 端口</option>
        </select></div>
        <div class="frow"><label>TCP 端口</label><input id="lePort" type="number" min="1" max="65535" value="${U.escHtml(t.port)}"/></div>
      </div></div>
      <div class="frow"><div class="frow-inline">
        <div class="frow"><label>探测间隔（秒）</label><input id="leInterval" type="number" min="10" max="3600" value="${U.escHtml(t.intervalSec)}"/></div>
        <div class="frow"><label>连续失败判中断</label><input id="leFail" type="number" min="1" max="5" value="${U.escHtml(t.failThreshold)}"/></div>
        <div class="frow"><label>连续成功判恢复</label><input id="leOk" type="number" min="1" max="5" value="${U.escHtml(t.okThreshold)}"/></div>
      </div></div>
      <div class="frow"><div class="frow-inline">
        <div class="frow"><label>厂家（设备侧 ping 语法）</label><select id="leVendor">
          <option value="generic"${t.vendor === 'generic' ? ' selected' : ''}>通用 / Linux</option>
          <option value="huawei"${t.vendor === 'huawei' ? ' selected' : ''}>华为 VRP</option>
          <option value="h3c"${t.vendor === 'h3c' ? ' selected' : ''}>H3C Comware</option>
          <option value="cisco"${t.vendor === 'cisco' ? ' selected' : ''}>思科 IOS</option>
          <option value="ruijie"${t.vendor === 'ruijie' ? ' selected' : ''}>锐捷</option>
          <option value="juniper"${t.vendor === 'juniper' ? ' selected' : ''}>Juniper Junos</option>
          <option value="fortinet"${t.vendor === 'fortinet' ? ' selected' : ''}>飞塔 FortiGate</option>
        </select></div>
        <div class="frow"><label>凭据来源</label><select id="leCred">
          <option value="monitor"${t.credMode !== 'cred' ? ' selected' : ''}>跟随设备监控配置</option>
          <option value="cred"${t.credMode === 'cred' ? ' selected' : ''}>统一凭据库</option>
        </select></div>
      </div></div>
      <div class="frow"><label class="ck-field"><input id="leBaseline" type="checkbox"${t.baselineFirst !== false ? ' checked' : ''}/><span>首轮探测只建立基线（不报警）</span></label></div>
      <div class="frow"><label class="ck-field"><input id="leEnabled" type="checkbox"${t.enabled !== false ? ' checked' : ''}/><span>启用该监测任务</span></label></div>
      <div class="m-actions">
        <button type="button" class="tb" data-act="del">删除</button>
        <button type="button" class="tb" data-act="cancel">取消</button>
        <button type="button" class="tb primary" data-act="save">保存</button>
      </div>
    </div>`;
  rootNode.appendChild(ov);
  ov.tabIndex = -1; ov.focus();
  const close = () => ov.remove();
  ov.addEventListener('pointerdown', (e) => { if (e.target === ov) close(); });
  ov.addEventListener('keydown', (e) => { if (e.key === 'Escape') { e.stopPropagation(); close(); } });
  ov.querySelector('[data-act=cancel]').onclick = close;
  ov.querySelector('[data-act=del]').onclick = () => { close(); removeLinkTask(key); };
  ov.querySelector('[data-act=save]').onclick = () => {
    t.name = ov.querySelector('#leName').value.trim().slice(0, 120) || t.name;
    t.mode = ov.querySelector('#leMode').value === 'device' ? 'device' : 'local';
    t.protocol = ov.querySelector('#leProto').value === 'tcp' ? 'tcp' : 'icmp';
    t.port = parseInt(ov.querySelector('#lePort').value, 10) || 80;
    t.intervalSec = Math.max(10, Math.min(3600, parseInt(ov.querySelector('#leInterval').value, 10) || 60));
    t.timeoutMs = t.timeoutMs || 3000;
    t.failThreshold = Math.max(1, Math.min(5, parseInt(ov.querySelector('#leFail').value, 10) || 2));
    t.okThreshold = Math.max(1, Math.min(5, parseInt(ov.querySelector('#leOk').value, 10) || 1));
    t.vendor = ov.querySelector('#leVendor').value;
    t.credMode = ov.querySelector('#leCred').value === 'cred' ? 'cred' : 'monitor';
    t.baselineFirst = ov.querySelector('#leBaseline').checked;
    t.enabled = ov.querySelector('#leEnabled').checked;
    close();
    commitLinkTasks('已保存链路监测设置');
  };
}
/** 段明细 HTML（面板与监控中心共用）：逐段给出目标地址与结论，断点高亮——「定位断在哪一段」的证据面 */
function linkSegsHtml(t, st) {
  const rows = (t.segments || []).map((s, i) => {
    const r = st && st.segments ? st.segments.find(x => x.index === i) : null;
    const cls = r ? (r.ok === true ? 'ok' : r.ok === false ? 'bad' : 'unk') : 'none';
    const txt = r ? (r.ok === true ? '通' : r.ok === false ? '不通' : '无法判定') : '未探测';
    const isBroken = !!(st && st.brokenAt === i);
    return '<div class="lm-seg' + (isBroken ? ' broken' : '') + '">'
      + '<span class="lm-seg-i">' + (i + 1) + '</span>'
      + '<span class="lm-seg-from">' + U.escHtml((s.from && s.from.name) || '') + '</span>'
      + '<span class="lm-seg-arrow">→</span>'
      + '<span class="lm-seg-t">' + U.escHtml(s.target) + (s.targetKind === 'mgmt' ? '（管理地址）' : '') + '</span>'
      + '<span class="lm-seg-v ' + cls + '">' + txt + (r && Number.isFinite(r.latencyMs) ? ' · ' + r.latencyMs + 'ms' : '') + '</span>'
      + (r && r.error ? '<span class="lm-seg-e">' + U.escHtml(r.error) + '</span>' : '')
      + '</div>';
  }).join('');
  return '<div class="lm-segs">' + (rows || '<div class="lm-empty">无探测段</div>') + '</div>';
}
/** 任务行的状态文案（面板与监控中心共用口径） */
function linkStateText(t, s) {
  if (t.enabled === false) return '未启用';
  if (!s || !s.baselined) return '等待首轮探测';
  if (s.state === 'down') {
    const seg = (s.brokenAt != null && s.segments && s.segments[s.brokenAt]) ? s.segments[s.brokenAt] : null;
    return '中断' + (seg ? '（第 ' + (s.brokenAt + 1) + ' 段 ' + U.escHtml((seg.fromName || '') + ' → ' + seg.target) + '）' : '');
  }
  return s.state === 'up' ? '连通' : '未知';
}

/** 链路连通性监测面板：任务列表 + 逐段明细 + 一键生成/启停/探测 */
function openLinkMonitor() {
  const bridge = linkBridge();
  if (!bridge) return;
  if (!LP) { toast('链路监测逻辑未加载'); return; }
  const rootNode = $('#modalRoot');
  const ov = document.createElement('div');
  ov.className = 'overlay';
  ov.innerHTML = `
    <div class="modal ws-dialog lm-dialog" role="dialog" style="width:900px">
      <h3>链路连通性监测</h3>
      <div class="m-sub">把<b>链路本身</b>当作监测对象：连线级任务两端接口 IP 互探；端到端路径任务沿拓扑选路后<b>逐段探测</b>，断在哪一段是测出来的。<b>本机</b>探测零配置（要求本机能到达目标接口 IP）；<b>设备侧</b>从每段起点设备执行 ping（设备视角最准，需凭据）。解析不出结论时保持原状态不误报；「首轮只建基线」可避免本机天生不可达地址刷屏。</div>
      <div class="lm-stats" id="lmStats"></div>
      <div class="lm-actions">
        <button type="button" class="tb" data-act="addPath">＋ 端到端路径监测…</button>
        <button type="button" class="tb" data-act="addLinks" title="为当前图纸的每条连线建立「两端接口 IP 互探」任务">为全部连线生成</button>
        <button type="button" class="tb" data-act="probeAll">立即探测全部</button>
        <button type="button" class="tb" data-act="startAll">全部启动</button>
        <button type="button" class="tb" data-act="stopAll">全部停止</button>
        <span class="lm-hint" id="lmHint"></span>
      </div>
      <div class="lm-list" id="lmList"></div>
      <div class="m-actions">
        <button type="button" class="tb" data-act="close">关闭</button>
      </div>
    </div>`;
  rootNode.appendChild(ov);
  ov.tabIndex = -1; ov.focus();
  const close = () => { linkViewRefreshers.delete(render); ov.remove(); };
  ov.addEventListener('pointerdown', (e) => { if (e.target === ov) close(); });
  ov.addEventListener('keydown', (e) => { if (e.key === 'Escape') { e.stopPropagation(); close(); } });
  ov.querySelector('[data-act=close]').onclick = close;
  const listEl = ov.querySelector('#lmList');

  /** 段明细 / 状态文案统一走公用实现（与监控中心「链路」页签同口径） */
  const segsHtml = (t, st) => linkSegsHtml(t, st);
  const render = () => {
    const tasks = linkTasks();
    const st = { up: 0, down: 0, unknown: 0, off: 0 };
    for (const t of tasks) {
      if (!t.enabled) { st.off++; continue; }
      const s = linkStatusOf(t.id);
      if (!s || !s.baselined) { st.unknown++; continue; }
      if (s.state === 'down') st.down++;
      else if (s.state === 'up') st.up++;
      else st.unknown++;
    }
    ov.querySelector('#lmStats').innerHTML =
      '<span class="lm-st">任务 <b>' + tasks.length + '</b></span>'
      + '<span class="lm-st ok">连通 <b>' + st.up + '</b></span>'
      + '<span class="lm-st bad">中断 <b>' + st.down + '</b></span>'
      + '<span class="lm-st unk">未知/未探测 <b>' + st.unknown + '</b></span>'
      + '<span class="lm-st off">未启用 <b>' + st.off + '</b></span>';
    ov.querySelector('#lmHint').textContent = linkOverlayOn() ? '画布连线已按监测结论着色' : '（画布着色已关闭：监控 ▾ 监控视图 ▸ 链路状态叠加）';
    if (!tasks.length) {
      listEl.innerHTML = '<div class="lm-empty">暂无链路监测任务：点「为全部连线生成」批量建立，或用「＋ 端到端路径监测」指定起止设备。</div>';
      return;
    }
    listEl.innerHTML = tasks.map(t => {
      const s = linkStatusOf(t.id);
      const state = !t.enabled ? 'off' : (s && s.baselined ? s.state : 'unknown');
      const stateTxt = linkStateText(t, s);
      const latency = (s && Number.isFinite(s.latencyMs)) ? s.latencyMs + 'ms' : '—';
      const lastAt = (s && s.lastProbeAt) ? U.fmtDateTime(new Date(s.lastProbeAt)).slice(11) : '—';
      const probeTxt = !s ? ''
        : (s.probeState === s.state ? '' : '（本轮探测：' + (LINK_STATE_CN[s.probeState] || s.probeState || '—') + '）');
      const err = (s && s.lastError) ? '<span class="lm-err" title="' + U.escHtml(s.lastError) + '">!</span>' : '';
      return '<div class="lm-row" data-key="' + U.escHtml(t.id) + '">'
        + '<span class="lm-dot ' + U.escHtml(state) + '" title="' + U.escHtml(LINK_STATE_CN[state] || state) + '"></span>'
        + '<span class="lm-name" title="' + U.escHtml(t.name) + '">' + U.escHtml(t.name)
          + '<span class="lm-kind">' + (t.kind === 'path' ? '端到端 ' + t.segments.length + ' 跳' : '连线') + '</span>'
          + '<span class="lm-kind">' + (LINK_MODE_CN[t.mode] || t.mode) + '·' + (t.protocol === 'tcp' ? 'TCP ' + t.port : 'ICMP') + '·' + t.intervalSec + 's</span></span>'
        + '<span class="lm-state ' + U.escHtml(state) + '">' + stateTxt + probeTxt + err + '</span>'
        + '<span class="lm-lat">' + latency + '</span>'
        + '<span class="lm-time">' + U.escHtml(lastAt) + '</span>'
        + '<span class="lm-ops">'
          + '<button type="button" class="tb icon" data-op="probe" title="立即探测一轮">⟳</button>'
          + '<button type="button" class="tb icon" data-op="toggle" title="' + (t.enabled ? '停用' : '启用') + '">' + (t.enabled ? '⏸' : '▶') + '</button>'
          + '<button type="button" class="tb icon" data-op="edit" title="设置">⚙</button>'
          + '<button type="button" class="tb icon" data-op="del" title="删除">✕</button>'
        + '</span>'
        + '</div>'
        + '<div class="lm-detail" hidden>' + segsHtml(t, s) + '</div>';
    }).join('');
    listEl.querySelectorAll('.lm-row').forEach(row => {
      const key = row.dataset.key;
      const t = linkTaskOf(key);
      row.querySelector('.lm-name').onclick = () => {
        const detail = row.nextElementSibling;
        if (!detail) return;
        detail.hidden = !detail.hidden;
        if (!detail.hidden) { try { renderer.highlightPath(t.nodeIds || [], t.linkIds || []); } catch (e) { /* 无路径高亮能力时忽略 */ } }
      };
      row.querySelector('[data-op=probe]').onclick = async (e) => {
        e.stopPropagation();
        const r = await bridge.probeNow(key);
        if (!r || !r.ok) toast('探测失败：' + ((r && r.error) || '未知错误'));
        await syncLinkStatus();
      };
      row.querySelector('[data-op=toggle]').onclick = (e) => {
        e.stopPropagation();
        t.enabled = !t.enabled;
        commitLinkTasks(t.enabled ? '已启用该链路监测' : '已停用该链路监测');
        render();
      };
      row.querySelector('[data-op=edit]').onclick = (e) => { e.stopPropagation(); openLinkTaskEdit(key); };
      row.querySelector('[data-op=del]').onclick = (e) => {
        e.stopPropagation();
        confirmBox('删除链路监测任务「' + t.name + '」？').then((yes) => { if (yes) removeLinkTask(key); });
      };
    });
  };
  ov.querySelector('[data-act=addPath]').onclick = () => { openLinkPathDialog(); };
  ov.querySelector('[data-act=addLinks]').onclick = () => { addLinkTasksForAllLinks(); render(); };
  ov.querySelector('[data-act=probeAll]').onclick = async () => { await bridge.probeAll(); await syncLinkStatus(); };
  ov.querySelector('[data-act=startAll]').onclick = () => {
    for (const t of linkTasks()) t.enabled = true;
    commitLinkTasks('已启动全部链路监测');
    render();
  };
  ov.querySelector('[data-act=stopAll]').onclick = () => {
    for (const t of linkTasks()) t.enabled = false;
    commitLinkTasks('已停止全部链路监测');
    render();
  };
  linkViewRefreshers.add(render);
  render();
  syncLinkStatus();
  reconcileLinkMon();
}

/** 让启用了监控的设备与主进程运行状态对齐：期望集合 = deviceId@host，停止多余任务、启动缺失任务 */
async function reconcileMonitors() {
  const bridge = monitorBridge(true); // 后台对齐：浏览器版静默
  if (!bridge) return;
  // 简单互斥 + 置脏重跑：fire-and-forget 的多处调用（loadGraph/loadProject/restoreGraph/拓扑变更）
  // 并发时防止重复 start；忙窗口内的调用置脏而非丢弃——否则删设备等期望集合变更被静默吞掉，
  // 已删设备的后台监控继续运行直到下一次任意触发
  if (reconcileMonitors._busy) { reconcileMonitors._dirty = true; return; }
  reconcileMonitors._busy = true;
  try {
  const validIds = new Set(allSheetNodes().map(n => n.id));
  // 清理已不存在节点的配置（覆盖全部图纸页）
  let changed = false;
  for (const k of Object.keys(state.monitorCfg)) {
    if (!validIds.has(k)) { delete state.monitorCfg[k]; changed = true; }
  }
  if (changed) saveMonitorCfg().catch(() => {});
  // 期望任务集合：hostKey -> {cfg, row, node}（覆盖全部图纸页的启用任务）
  const desired = new Map();
  for (const n of allSheetNodes()) {
    const cfg = state.monitorCfg[n.id];
    if (!cfg || !cfg.enabled) continue;
    for (const r of normalizeMonitorHosts(cfg)) desired.set(monitorKey(n.id, r.host), { cfg, row: r, node: n });
  }
  // 当前主进程任务
  let current = [];
  try { const res = await bridge.status(); current = (res && res.ok && Array.isArray(res.items)) ? res.items : []; } catch (e) {}
  const currentByKey = new Map(current.map(it => [it.key, it]));
  // 停止不在期望集合中的任务
  for (const it of current) {
    if (!desired.has(it.key)) { try { await bridge.stop(it.key); } catch (e) {} }
  }
  // 启动缺失任务，并构造每设备聚合状态（每个地址用各自连接方式）
  const perDev = {};
  for (const [hk, { cfg, row, node }] of desired) {
    if (!perDev[node.id]) perDev[node.id] = {};
    const cur = currentByKey.get(hk);
    if (cur && (cur.state === 'monitoring' || cur.state === 'connecting' || cur.state === 'reconnecting')) {
      perDev[node.id][row.host] = { state: cur.state, text: cur.text, since: cur.since };
      continue;
    }
    perDev[node.id][row.host] = { state: 'connecting', text: '启动监控…', since: Date.now() };
    try {
      const expectFp = trustedFpOf(row.host, row.port);
      // 跳板同样带已信任指纹严格比对（无人值守路径无指纹弹窗，见上方 jumpPart 注释）
      const jumpRow = row.jump ? Object.assign({}, row.jump, { expectFp: trustedFpOf(row.jump.host, row.jump.port) }) : null;
      const res = await bridge.start(Object.assign(
        { key: hk, deviceId: node.id, name: node.name, expectFp, host: row.host },
        { protocol: row.protocol, port: row.port, username: row.username, password: row.password, privateKey: row.privateKey || '', keyPassphrase: row.keyPass || '', jump: jumpRow },
        { commands: row.readOnly ? [] : (Array.isArray(row.commands) ? row.commands : []), readOnly: !!row.readOnly, onConnect: row.onConnect || [], intervalSec: cfg.intervalSec, cmdDelayMs: cfg.cmdDelayMs },
        { probe: { enabled: row.probeEnabled, type: row.probeType, intervalSec: row.probeIntervalSec, port: row.probePort || 0 } },
        { alerts: row.alerts },
        { backup: { enabled: row.backupEnabled, command: row.backupCommand, mode: row.backupMode, skipIfSame: !!row.backupSkipSame, intervalSec: row.backupIntervalSec, waitMs: Math.round((row.backupWaitSec || 1) * 1000), compliance: { enabled: !!row.complianceEnabled, rules: currentComplianceRules() } } },
        // 与 applyMonitor 的完整载荷同口径：缺 sysUpTime/perf 会让重启检测与 CPU/内存采集
        // 在软件重启/恢复工程后静默失效（monitor 侧按缺省 false 处理）
        { sysinfo: { enabled: !!row.snmpEnabled, version: row.snmpVersion === 'v3' ? 'v3' : 'v2c', community: row.snmpCommunity || 'public', snmpPort: row.snmpPort || '', v3User: row.snmpV3User || '', v3AuthProto: row.snmpV3AuthProto || 'sha', v3AuthPass: row.snmpV3AuthPass || '', v3PrivProto: row.snmpV3PrivProto || 'aes', v3PrivPass: row.snmpV3PrivPass || '', ifTable: !!row.snmpIfTable, ifErrors: !!row.snmpIfErrors, ifErrRate: row.snmpIfErrRate != null ? row.snmpIfErrRate : 10, sysUpTime: !!row.snmpUpTime, perf: { enabled: !!row.snmpPerf, cpuOid: row.snmpCpuOid || '', memUsedOid: row.snmpMemUsedOid || '', memFreeOid: row.snmpMemFreeOid || '', cpuMode: row.snmpCpuMode === 'idle100' ? 'idle100' : 'direct', memMode: row.snmpMemMode || '', env: { enabled: !!row.snmpEnvEnabled, mode: row.snmpEnvMode === 'custom' ? 'custom' : 'standard', tempOid: row.snmpEnvOid || '', tempWarn: row.snmpEnvTempWarn, tempCrit: row.snmpEnvTempCrit, fanMinRpm: row.snmpEnvFanMin } } } },
        { metrics: { enabled: !!row.metricsEnabled, command: row.metricsCommands, intervalSec: row.metricsIntervalSec, diskWarn: row.metricsDiskWarn, diskCrit: row.metricsDiskCrit, memWarn: row.metricsMemWarn, memCrit: row.metricsMemCrit } },
        { httpProbe: { enabled: !!row.httpEnabled, url: row.httpUrl, intervalSec: row.httpIntervalSec, alertDays: row.httpAlertDays, keyword: row.httpKeyword } }
      ));
      if (!res || !res.ok) perDev[node.id][row.host] = { state: 'error', text: (res && res.error) || '启动失败', since: Date.now() };
    } catch (err) {
      perDev[node.id][row.host] = { state: 'error', text: String(err && err.message || err), since: Date.now() };
    }
  }
  for (const n of state.nodes) {
    if (perDev[n.id]) {
      state.monitorStatus[n.id] = { state: aggregateMonitorState(perDev[n.id]) || 'connecting', text: aggregateMonitorText(perDev[n.id]), perHost: perDev[n.id] };
    }
  }
  refreshPanel();
  } finally {
    reconcileMonitors._busy = false;
    if (reconcileMonitors._dirty) { reconcileMonitors._dirty = false; reconcileMonitors(); }
  }
}

/** 从主进程拉取当前运行状态并刷新侧栏（按设备聚合成 perHost 明细） */
async function syncMonitorStatus() {
  const bridge = monitorBridge(true); // 后台对齐：浏览器版静默
  if (!bridge) return;
  try {
    const res = await bridge.status();
    const items = (res && res.ok && Array.isArray(res.items)) ? res.items : [];
    const perDev = {};
    for (const it of items) {
      const did = it.deviceId || deviceIdFromMonitorKey(it.key);
      const host = it.host || '';
      if (!perDev[did]) perDev[did] = {};
      perDev[did][host] = { state: it.state, text: it.text, since: it.since, probeOk: it.probeOk, alert: it.alert, backup: it.backup };
    }
    const next = {};
    for (const [did, perHost] of Object.entries(perDev)) {
      next[did] = { state: aggregateMonitorState(perHost) || 'connecting', text: aggregateMonitorText(perHost), perHost };
    }
    state.monitorStatus = next;
    refreshPanel();
  } catch (e) { /* 忽略 */ }
}

/* ---------------- 批量监控配置（多选设备一键套模板） ----------------
 * 此前设备监控只能逐台打开弹窗手填账号密码，给几十台设备开监控要重复几十次。
 * 选中 N 台后把同一份监控模板应用到每台的全部管理地址（各地址一个任务）：
 * 凭据可走统一凭据库档案（只交 credId，主进程补齐）或手填同一组账号；无管理地址的设备如实跳过。 */
function openBatchMonitor() {
  const ids = renderer.selectedNodes();
  if (!ids.length) { toast('请先选中要配置监控的设备（Ctrl 点选 / Shift 框选）'); return; }
  const bridge = monitorBridge();
  if (!bridge) { toast('批量监控配置需桌面版'); return; }
  loadCreds().then((list) => {
    const rootNode = $('#modalRoot');
    const ov = document.createElement('div');
    ov.className = 'overlay';
    ov.innerHTML = `
      <div class="modal ws-dialog" role="dialog" style="width:600px">
        <h3>批量配置设备监控 — 已选 ${ids.length} 台</h3>
        <div class="m-sub">把同一份监控模板应用到每台选中设备的<b>全部管理地址</b>（每地址一个任务，协议/账号同模板）；<b>无管理地址的设备自动跳过</b>，已有监控配置的设备会被该模板覆盖。</div>
        <div class="frow">${credPickerHtml('bm', list, { userDefault: '' })}</div>
        <div class="frow-inline" style="display:flex;gap:10px;flex-wrap:wrap;align-items:flex-end">
          <div class="frow" style="margin:0"><label>协议</label><select id="bmProto"><option value="ssh">SSH</option><option value="telnet">Telnet</option></select></div>
          <div class="frow" style="margin:0"><label>端口（空=默认）</label><input id="bmPort" type="number" min="1" max="65535" style="width:90px" placeholder="22 / 23"/></div>
          <div class="frow" style="margin:0"><label>循环间隔（秒）</label><input id="bmInterval" type="number" min="1" value="300" style="width:80px"/></div>
          <div class="frow" style="margin:0"><label>命令间隔（秒）</label><input id="bmDelay" type="number" min="0" step="0.1" value="1" style="width:70px"/></div>
        </div>
        <div class="frow"><label>执行命令（每行一条，全部地址相同；只读巡检类命令）</label>
          <textarea id="bmCmds" rows="3" placeholder="display version&#10;display clock"></textarea></div>
        <div class="frow" style="display:flex;align-items:center;gap:16px;flex-wrap:wrap">
          <label style="display:flex;align-items:center;gap:6px;margin:0" title="按间隔 TCP 探测各管理地址连通性，离线告警（与执行命令二选一即可满足启动校验）"><input id="bmProbe" type="checkbox" checked/>在线探测（TCP，60 秒）</label>
          <label style="display:flex;align-items:center;gap:6px;margin:0"><input id="bmEnable" type="checkbox" checked/>应用后立即启用</label>
        </div>
        <div class="m-actions">
          <button type="button" class="tb" data-act="cancel">取消</button>
          <button type="button" class="tb primary" data-act="apply">应用到 ${ids.length} 台</button>
        </div>
      </div>`;
    rootNode.appendChild(ov);
    ov.tabIndex = -1; ov.focus();
    const close = () => ov.remove();
    ov.addEventListener('pointerdown', (e) => { if (e.target === ov) close(); });
    ov.addEventListener('keydown', (e) => { if (e.key === 'Escape') { e.stopPropagation(); close(); } });
    const bmCred = bindCredPicker(ov, 'bm');
    const applyBtn = ov.querySelector('[data-act=apply]');
    ov.querySelector('[data-act=cancel]').onclick = close;
    applyBtn.onclick = async () => {
      const commands = ov.querySelector('#bmCmds').value.split(/\r?\n/).map(s => s.trim()).filter(Boolean);
      const probeEnabled = ov.querySelector('#bmProbe').checked;
      if (!commands.length && !probeEnabled) { toast('请填写执行命令，或勾选「在线探测」（至少一项）'); return; }
      const patch = bmCred.patch();
      if (!patch.credId && !patch.username && !patch.password) { toast('请选择凭据库档案，或填写账号/密码'); return; }
      const enabled = ov.querySelector('#bmEnable').checked;
      const okGo = await confirmBox(`将把监控模板应用到 ${ids.length} 台设备的全部管理地址，已有监控配置会被覆盖。继续？`);
      if (!okGo) return;
      applyBtn.disabled = true;
      const cfgT = {
        intervalSec: Math.max(1, parseInt(ov.querySelector('#bmInterval').value, 10) || 300),
        cmdDelayMs: Math.round((parseFloat(ov.querySelector('#bmDelay').value) || 0) * 1000)
      };
      const hostT = Object.assign({
        commands: commands.slice(), readOnly: false,
        probeEnabled, probeType: 'tcp', probeIntervalSec: 60
      }, patch.credId
        ? { credId: patch.credId }
        : { protocol: ov.querySelector('#bmProto').value, port: ov.querySelector('#bmPort').value.trim(), username: patch.username, password: patch.password, authMode: 'password' });
      let applied = 0;
      const skipped = [];
      for (const id of ids) {
        const n = state.nodes.find(x => x.id === id);
        const mgmts = n ? U.nodeMgmts(n) : [];
        if (!mgmts.length) { skipped.push(n ? n.name : id); continue; }
        const hosts = mgmts.map(h => Object.assign({ host: h }, hostT));
        const r = await applyMonitor(id, Object.assign({ hosts }, cfgT), enabled);
        if (r !== false) applied++;
      }
      close();
      toast('批量监控：已应用 ' + applied + ' 台' + (skipped.length ? '；跳过 ' + skipped.length + ' 台（无管理地址：' + skipped.slice(0, 3).join('、') + (skipped.length > 3 ? '…' : '') + '）' : ''));
    };
  });
}

/* ---------------- 监控配置弹窗 ---------------- */
function openMonitorConfig(id) {
  const n = state.nodes.find(x => x.id === id);
  if (!n) return;
  const bridge = monitorBridge();
  if (!bridge) return;
  const saved = state.monitorCfg[id] || {};
  const mgmts = U.nodeMgmts(n);
  const rootNode = $('#modalRoot');
  const ov = document.createElement('div');
  ov.className = 'overlay';
  ov.innerHTML = `
    <div class="modal ws-dialog mon-dialog" role="dialog" style="width:640px">
      <h3>设备后台监控 — ${U.escHtml(n.name)}</h3>
      <div class="m-sub">通过 Telnet 或 SSH 在后台静默连接设备，按循环周期定时执行命令，全部输出连同时间戳保存到本地日志（按日期自动归档）。每个管理地址可单独开启<b>连接时执行命令</b>（每次连接成功仅执行一次，先于周期循环，适用于登录后会话初始化命令）、<b>在线探测</b>（TCP/ICMP，离线告警）、<b>输出关键字告警</b>与<b>配置自动备份</b>（定时抓取配置并保留历史，可对比差异）。</div>
      <div class="frow">
        <label>管理地址与执行配置 <span style="color:var(--muted);font-weight:400">（每个地址可单独设置协议 / 端口 / 账号 / 密码 / 执行命令 / 连接时命令）</span></label>
        <div id="monHostList" class="mon-host-list"></div>
        <button type="button" class="tb mon-host-add" data-act="addHost">＋ 增加管理地址</button>
      </div>
      <div class="frow"><div class="frow-inline">
        <div class="frow"><label>循环间隔（秒，每轮命令之间）</label><input id="monInterval" type="number" min="1" value="${U.escHtml(saved.intervalSec != null ? saved.intervalSec : 300)}"/></div>
        <div class="frow"><label>命令间隔（秒，一轮内命令之间）</label><input id="monCmdDelay" type="number" min="0" step="0.1" value="${U.escHtml(saved.cmdDelayMs != null ? saved.cmdDelayMs / 1000 : 1)}"/></div>
      </div></div>
      <div class="frow" style="display:flex;align-items:center;gap:16px">
        <label style="display:flex;align-items:center;gap:6px;margin:0"><input id="monEnable" type="checkbox"${saved.enabled ? ' checked' : ''}/>启用后台监控</label>
        <label style="display:flex;align-items:center;gap:6px;margin:0" title="设备离线 / 输出匹配告警关键字 / 备份失败时弹出系统通知"><input id="monNotify" type="checkbox" checked/>离线/告警/备份失败时弹系统通知</label>
        <label style="display:flex;align-items:center;gap:6px;margin:0" title="关闭主窗口后应用最小化到系统托盘，后台监控继续运行"><input id="monTray" type="checkbox"/>托盘常驻（关窗后后台继续监控）</label>
      </div>
      <div class="frow" style="display:flex;align-items:center;gap:10px;flex-wrap:wrap">
        <label style="display:flex;align-items:center;gap:6px;margin:0" title="维护窗口（每日）内该设备的全部告警通知（离线 / 关键字 / 指标 / 证书 / 备份等）不再弹出，事件时间线照常记录；支持跨午夜时段（如 22:00~06:00）"><input id="monMwOn" type="checkbox"/>维护窗口（每日静默）</label>
        <input id="monMwFrom" type="time" style="width:96px"/><span style="color:var(--muted)">至</span><input id="monMwTo" type="time" style="width:96px"/>
      </div>
      <div class="m-sub" style="margin:0 0 4px">临时维护可右键设备选「<b>告警静默 1 小时</b>」；「监控中心」支持一键<b>导出巡检数据 CSV</b>（磁盘 / 内存 / 负载 / HTTP / 证书）。</div>
      <div id="monStatus" class="m-sub" style="margin-top:4px"></div>
      <div class="m-actions">
        <button type="button" class="tb" data-act="cancel">取消</button>
        <button type="button" class="tb" data-act="browse" style="display:${bridge.logsTree ? '' : 'none'}">日志浏览器…</button>
        <button type="button" class="tb" data-act="bk" style="display:${window.topoConfigBackup ? '' : 'none'}">配置备份…</button>
        <button type="button" class="tb" data-act="logs" style="display:${bridge.openLogs ? '' : 'none'}">打开日志目录</button>
        <button type="button" class="tb primary" data-act="save">保存</button>
      </div>
    </div>`;
  rootNode.appendChild(ov);
  ov.tabIndex = -1; ov.focus();
  const close = () => ov.remove();
  ov.addEventListener('pointerdown', (e) => { if (e.target === ov) close(); });
  ov.addEventListener('keydown', (e) => { if (e.key === 'Escape') { e.stopPropagation(); close(); } });

  // ---- 管理地址行列表（每行独立协议/端口/账号/密码） ----
  const listEl = ov.querySelector('#monHostList');
  const protoOpts = '<option value="ssh">SSH</option><option value="telnet">Telnet</option>';
  const rowHtml = (r) => `
    <div class="mon-host-row" data-cpu-mode="${r.snmpCpuMode === 'idle100' ? 'idle100' : 'direct'}" data-mem-mode="${U.escHtml(r.snmpMemMode || '')}" data-v3-auth-proto="${U.escHtml(r.snmpV3AuthProto || 'sha')}" data-v3-auth-pass="${U.escHtml(r.snmpV3AuthPass || '')}" data-v3-priv-proto="${U.escHtml(r.snmpV3PrivProto || 'aes')}" data-v3-priv-pass="${U.escHtml(r.snmpV3PrivPass || '')}">
      <input class="mh-host" type="text" placeholder="管理地址" value="${U.escHtml(r.host)}" autocomplete="off"/>
      <select class="mh-proto">${protoOpts.replace('value="ssh"', 'value="ssh"' + (r.protocol === 'ssh' ? ' selected' : '')).replace('value="telnet"', 'value="telnet"' + (r.protocol === 'telnet' ? ' selected' : ''))}</select>
      <input class="mh-port" type="number" min="1" max="65535" placeholder="端口" value="${U.escHtml(r.port)}"/>
      <input class="mh-user" type="text" placeholder="用户名" value="${U.escHtml(r.username)}" autocomplete="off"/>
      <input class="mh-pass" type="password" placeholder="密码" value="${U.escHtml(r.password)}" autocomplete="new-password"/>
      <button type="button" class="tb mh-cmd-btn" title="设置该地址的执行命令">命令${Array.isArray(r.commands) && r.commands.length ? `（${r.commands.length}）` : ''}</button>
      <label class="mh-ro" title="仅读取模式：只记录设备主动输出的内容，不执行周期循环命令（连接时执行命令仍会执行一次，输出同样参与关键字告警匹配）"><input type="checkbox" class="mh-ro-cb"${r.readOnly ? ' checked' : ''}/>仅读取</label>
      <button type="button" class="tb icon mh-del" title="删除该管理地址">✕</button>
      <div class="mh-cmds-wrap" hidden><textarea class="mh-cmds" rows="3" placeholder="该地址的执行命令（每行一条）：&#10;display version&#10;display current-configuration">${U.escHtml(Array.isArray(r.commands) ? r.commands.join('\n') : '')}</textarea></div>
      <div class="mh-ext">
        <div class="mh-sep">连接与认证</div>
        <label class="mh-cred-row" title="统一凭据库档案（监控 ▾ 服务与凭据 ▸ 凭据库… 维护）：选中后账号/口令/私钥/协议端口由主进程按档案补齐（口令不回界面），协议端口输入框随之隐藏；档案不可用时该管理口启动会如实报错">凭据库
          <select class="mh-cred-sel">${credOptionsHtml(credCache || [], r.credId)}</select>
        </label>
        <label class="mh-onc" title="连接时执行命令：每次连接成功（含自动重连）仅执行一次，先于周期循环命令发出；每行一条，依次执行">连接时
          <textarea class="mh-onc-ta" rows="2" placeholder="命令（每行一条，连接成功时依次执行）">${U.escHtml(Array.isArray(r.onConnect) ? r.onConnect.join('\n') : (r.onConnect || ''))}</textarea>
        </label>
        <button type="button" class="tb mh-jump-btn" title="经 SSH 跳板机（堡垒机）连接该地址，仅 SSH 目标生效">跳板${r.jump && r.jump.host ? '（已配）' : ''}</button>
        <label class="mh-auth" title="SSH 认证方式：密码，或公钥（粘贴/导入私钥，Telnet 不适用）">认证
          <select class="mh-auth-sel"><option value="password"${r.authMode !== 'key' ? ' selected' : ''}>密码</option><option value="key"${r.authMode === 'key' ? ' selected' : ''}>私钥</option></select>
        </label>
        <div class="mh-jump-wrap" hidden>
          <input class="mh-jump-host" type="text" placeholder="跳板地址（留空=不使用）" value="${U.escHtml(r.jump && r.jump.host || '')}" autocomplete="off"/>
          <input class="mh-jump-port" type="number" min="1" max="65535" placeholder="端口(22)" value="${U.escHtml(r.jump && r.jump.port || '')}"/>
          <input class="mh-jump-user" type="text" placeholder="跳板用户名" value="${U.escHtml(r.jump && r.jump.username || '')}" autocomplete="off"/>
          <input class="mh-jump-pass" type="password" placeholder="跳板密码" value="${U.escHtml(r.jump && r.jump.password || '')}" autocomplete="new-password"/>
          <span class="mh-unit">跳板认证：密码；仅 SSH 目标生效</span>
        </div>
        <div class="mh-key-wrap" style="display:none;width:100%">
          <textarea class="mh-key" rows="3" placeholder="-----BEGIN OPENSSH PRIVATE KEY-----&#10;粘贴 OpenSSH / PEM / PKCS#8 私钥，或点「导入私钥文件」">${U.escHtml(typeof r.privateKey === 'string' ? r.privateKey : '')}</textarea>
          <div style="display:flex;gap:8px;margin-top:4px;align-items:center">
            <input class="mh-keypass" type="password" placeholder="私钥口令（可空）" value="${U.escHtml(typeof r.keyPass === 'string' ? r.keyPass : '')}" autocomplete="new-password"/>
            <button type="button" class="tb mh-keyfile">导入私钥文件…</button>
          </div>
        </div>
        <div class="mh-sep">在线探测</div>
        <label class="mh-pr" title="按间隔探测该地址连通性，失败时侧栏变红并弹通知（仅读取模式同样适用）"><input type="checkbox" class="mh-pr-cb"${r.probeEnabled ? ' checked' : ''}/>在线探测</label>
        <select class="mh-pr-type" title="探测方式"><option value="tcp"${r.probeType !== 'icmp' ? ' selected' : ''}>TCP</option><option value="icmp"${r.probeType === 'icmp' ? ' selected' : ''}>ICMP</option></select>
        <input class="mh-pr-int" type="number" min="5" max="3600" title="探测间隔（秒）。对 Telnet(23) 等CLI 端口建议 ≥300：每次 TCP 探测设备侧都要挂一个 VTY 会话，间隔过短会触发设备连接防御甚至占满 VTY（真机实测：5 秒间隔数分钟后该设备所有新连接被拒）" value="${U.escHtml(r.probeIntervalSec)}"/><span class="mh-unit">秒</span>
        <input class="mh-pr-port" type="number" min="1" max="65535" placeholder="端口(默认管理口)" title="探测目标端口，留空 = 管理端口" value="${U.escHtml(r.probePort)}"/>
        <div class="mh-sep">输出关键字告警</div>
        <button type="button" class="tb mh-alert-btn" title="输出匹配这些关键字时告警">告警${Array.isArray(r.alerts) && r.alerts.length ? '（' + r.alerts.length + '）' : ''}</button>
        <div class="mh-alerts-wrap" hidden><textarea class="mh-alerts" rows="2" placeholder="每行一个正则表达式，输出匹配即告警；可写：error|down # 接口异常">${U.escHtml(Array.isArray(r.alerts) ? r.alerts.map(a => (a && typeof a === 'object' ? (a.pattern || '') + (a.note && a.note !== (a.pattern || '') ? ' # ' + a.note : '') : String(a))) .join('\n') : '')}</textarea></div>
        <div class="mh-sep">配置自动备份</div>
        <label class="mh-bk" title="定时抓取配置保存为备份，保留历史并可对比差异"><input type="checkbox" class="mh-bk-cb"${r.backupEnabled ? ' checked' : ''}/>自动备份</label>
        <label class="mh-cmp" title="每次配置备份保存后自动按「配置合规检查」的规则扫描；违规写入事件时间线并弹系统通知"><input type="checkbox" class="mh-cmp-cb"${r.complianceEnabled ? ' checked' : ''}/>自动合规</label>
        <label class="mh-bk-skip" title="配置无变化时不新增备份文件，只有配置变化时才新增（开启后备份库只保留发生变化的版本）"><input type="checkbox" class="mh-bk-skip-cb"${r.backupSkipSame ? ' checked' : ''}/>无变化不新增</label>
        <select class="mh-bk-mode" title="备份连接方式：复用监控连接 = 在监控会话内执行备份命令；独立连接 = 每次备份单独建立连接，不干扰监控会话">
          <option value="session"${r.backupMode !== 'own' ? ' selected' : ''}>复用监控连接</option>
          <option value="own"${r.backupMode === 'own' ? ' selected' : ''}>独立连接</option>
        </select>
        <textarea class="mh-bk-ta" rows="2" placeholder="备份命令（每行一条，依次执行并合并保存）" title="抓取配置的命令，可多条">${U.escHtml(Array.isArray(r.backupCommand) ? r.backupCommand.join('\n') : (r.backupCommand || ''))}</textarea>
        <input class="mh-bk-int" type="number" min="1" max="1440" title="备份间隔（分钟）" value="${U.escHtml(Math.round((r.backupIntervalSec || 3600) / 60))}"/><span class="mh-unit">分钟</span>
        <div class="mh-sep">SNMP 采集</div>
        <label class="mh-si" title="每次会话建立后经 SNMP v2c 读取 sysDescr/sysObjectID，自动回填设备「软件版本」（只读操作）"><input type="checkbox" class="mh-si-cb"${r.snmpEnabled ? ' checked' : ''}/>SNMP 识别</label>
        <label class="mh-si" title="按间隔经 SNMP v2c 采集接口状态与收发流量（ifTable，独立于连接的 UDP 轮询）：监控中心「接口流量」页查看趋势，接口 DOWN 记入事件时间线并弹通知"><input type="checkbox" class="mh-sift-cb"${r.snmpIfTable ? ' checked' : ''}/>接口流量</label>
        <label class="mh-si" title="随接口流量一并采集 ifInErrors/ifOutErrors 错包计数器并计算速率：光模块老化、线缆接触不良在收发速率上不可见，错包速率是唯一早期信号；超阈值记入事件时间线并弹通知（需勾选「接口流量」）"><input type="checkbox" class="mh-si-iferr-cb"${(r.snmpIfErrors && r.snmpIfTable) ? ' checked' : ''}/>错包监控</label>
        <label class="mh-si" title="按间隔 GET sysUpTime（TimeTicks），数值骤减判定为设备重启：记入事件时间线并弹通知（独立于 SSH/Telnet 连接）"><input type="checkbox" class="mh-si-up-cb"${r.snmpUpTime ? ' checked' : ''}/>重启检测</label>
        <label class="mh-si" title="按间隔 GET CPU/内存 OID（百分比型或字节型均可），监控中心「性能」页查看趋势"><input type="checkbox" class="mh-si-pf-cb"${r.snmpPerf ? ' checked' : ''}/>CPU/内存</label>
        <label class="mh-si" title="按间隔采集环境传感器：standard 走标准 ENTITY-SENSOR-MIB（RFC 3433，温度/风扇/功率全表）；设备不支持时选 custom 填单个温度 OID。超阈值记入事件时间线并弹通知"><input type="checkbox" class="mh-si-env-cb"${r.snmpEnvEnabled ? ' checked' : ''}/>环境温度</label>
        <select class="mh-si-sec" title="SNMP 安全模式：v2c 团体字，或 v3 用户名（USM 认证/加密，口令在「v3 口令设置」中配置）">
          <option value="v2c"${r.snmpVersion === 'v3' ? '' : ' selected'}>v2c</option>
          <option value="v3"${r.snmpVersion === 'v3' ? ' selected' : ''}>v3</option>
        </select>
        <input class="mh-si-comm" type="text" title="SNMP v2c 团体字（SNMP 识别 / 接口流量 / 重启检测 / CPU·内存共用）" placeholder="团体字(public)" value="${U.escHtml(r.snmpCommunity || '')}" autocomplete="off"/>
        <input class="mh-si-sp" type="number" min="1" max="65535" title="SNMP UDP 端口（默认 161；设备端口映射/非标端口填此，如对接公网网管 1161）" placeholder="端口(161)" value="${U.escHtml(r.snmpPort || '')}" autocomplete="off" style="width:72px"/>
        <input class="mh-si-v3user" type="text" style="display:none" title="SNMP v3 用户名（USM）" placeholder="v3 用户名" value="${U.escHtml(r.snmpV3User || '')}" autocomplete="off" spellcheck="false"/>
        <button type="button" class="tb mh-si-v3btn" style="display:none;padding:2px 8px;font-size:11px">v3 口令…</button>
        <div class="mh-perf-wrap" hidden>
          <select class="mh-si-preset" title="按厂家预填 CPU/内存 OID 与换算方式（可手动修改；同厂商不同型号/固件可能不同，建议先用 snmpwalk 核对）">
            <option value="">OID 预设（选厂家自动填充）…</option>
            ${U.SNMP_VENDORS.map(v => '<option value="' + U.escHtml(v.key) + '">' + U.escHtml(v.label) + (v.verified === 'lab' ? '（已实测）' : '') + '</option>').join('')}
          </select>
          <input class="mh-si-cpu" type="text" placeholder="CPU 利用率 OID" title="表型 OID 填基础前缀即可：GET 未命中会自动 GETNEXT 取该子树首个实例" value="${U.escHtml(r.snmpCpuOid || '')}" autocomplete="off" spellcheck="false"/>
          <input class="mh-si-mused" type="text" placeholder="内存 OID（量纲见右侧提示）" title="量纲由右侧「换算」提示决定：直接百分比 / 已用+空闲 / 总量+可用" value="${U.escHtml(r.snmpMemUsedOid || '')}" autocomplete="off" spellcheck="false"/>
          <input class="mh-si-mfree" type="text" placeholder="空闲/可用 OID（可选）" title="思科字节型填 Free、Linux UCD 填 memAvailReal；华为/华三百分比型留空" value="${U.escHtml(r.snmpMemFreeOid || '')}" autocomplete="off" spellcheck="false"/>
          <span class="mh-si-mode" title="CPU/内存换算方式（选厂家预设会自动带上；手动改 OID 时请确认量纲一致）">${U.escHtml(snmpModeLabel(r.snmpCpuMode, r.snmpMemMode, r.snmpMemFreeOid))}</span>
        </div>
        <div class="mh-env-wrap" hidden>
          <select class="mh-si-env-mode" title="standard：走标准 ENTITY-SENSOR-MIB 全表（同时拿温度/风扇/功率）；custom：GET 单个温度 OID（设备不支持标准 MIB 时用）">
            <option value="standard"${r.snmpEnvMode !== 'custom' ? ' selected' : ''}>标准 MIB（ENTITY-SENSOR）</option>
            <option value="custom"${r.snmpEnvMode === 'custom' ? ' selected' : ''}>自定义温度 OID</option>
          </select>
          <input class="mh-si-env-oid" type="text" placeholder="温度 OID（custom 模式）" title="custom 模式的温度 GET OID（读数即摄氏度）；standard 模式忽略此框" value="${U.escHtml(r.snmpEnvOid || '')}" autocomplete="off" spellcheck="false"/>
          <span class="mh-unit">温度阈值</span>
          <input class="mh-si-env-tw" type="number" min="1" max="120" title="温度告警下限（℃）" value="${U.escHtml(r.snmpEnvTempWarn != null ? r.snmpEnvTempWarn : 55)}"/><span class="mh-unit">/</span>
          <input class="mh-si-env-tc" type="number" min="1" max="150" title="严重告警下限（℃）" value="${U.escHtml(r.snmpEnvTempCrit != null ? r.snmpEnvTempCrit : 65)}"/><span class="mh-unit">℃</span>
          <span class="mh-unit">风扇下限</span>
          <input class="mh-si-env-fan" type="number" min="0" max="1000000" title="风扇转速告警下限（RPM，取最低转速传感器比对；0 = 不检测）" value="${U.escHtml(r.snmpEnvFanMin != null ? r.snmpEnvFanMin : 0)}"/><span class="mh-unit">RPM</span>
        </div>
        <div class="mh-iferr-wrap" hidden>
          <span class="mh-unit">告警阈值</span>
          <input class="mh-si-iferr-th" type="number" min="0" max="1000000" title="接口错包速率告警阈值（个/秒，入/出任一方向超过即告警；0 = 出现任何错包即告警）" value="${U.escHtml(r.snmpIfErrRate != null ? r.snmpIfErrRate : 10)}"/><span class="mh-unit">个/秒（持续增长的错包计数器才计速率；计数器不再增长的历史错包不告警）</span>
        </div>
        <div class="mh-sep">服务器指标采集（SSH）</div>
        <label class="mh-si" title="复用监控会话按间隔执行 df/free 等命令并解析数值：磁盘/内存超阈值时记入事件时间线并弹通知（仅读取模式下不执行）"><input type="checkbox" class="mh-mt-cb"${r.metricsEnabled ? ' checked' : ''}/>磁盘/内存</label>
        <input class="mh-mt-int" type="number" min="1" max="1440" title="指标采集间隔（分钟）" value="${U.escHtml(Math.round((r.metricsIntervalSec || 300) / 60))}"/><span class="mh-unit">分钟</span>
        <div class="mh-mt-wrap" hidden>
          <select class="mh-mt-preset" title="一键填充常用采集命令（解析器按命令内容自动匹配：df→磁盘、free→内存、loadavg/uptime→负载）">
            <option value="">命令预设（选后自动填充）…</option>
            <option value="linux">Linux 服务器（df / free / loadavg）</option>
          </select>
          <textarea class="mh-mt-ta" rows="3" placeholder="指标采集命令（每行一条）：&#10;LC_ALL=C df -P&#10;LC_ALL=C free -m&#10;cat /proc/loadavg">${U.escHtml(Array.isArray(r.metricsCommands) ? r.metricsCommands.join('\n') : '')}</textarea>
          <div style="display:flex;gap:5px;flex-wrap:wrap;align-items:center;margin-top:4px">
            <span class="mh-unit">磁盘</span><input class="mh-mt-dw" type="number" min="1" max="100" style="width:52px" title="磁盘告警阈值（%）" value="${U.escHtml(r.metricsDiskWarn != null ? r.metricsDiskWarn : 80)}"/><span class="mh-unit">% / 严重</span><input class="mh-mt-dc" type="number" min="1" max="100" style="width:52px" title="磁盘严重阈值（%）" value="${U.escHtml(r.metricsDiskCrit != null ? r.metricsDiskCrit : 90)}"/><span class="mh-unit">%</span>
            <span class="mh-unit">内存</span><input class="mh-mt-mw" type="number" min="1" max="100" style="width:52px" title="内存告警阈值（%）" value="${U.escHtml(r.metricsMemWarn != null ? r.metricsMemWarn : 80)}"/><span class="mh-unit">% / 严重</span><input class="mh-mt-mc" type="number" min="1" max="100" style="width:52px" title="内存严重阈值（%）" value="${U.escHtml(r.metricsMemCrit != null ? r.metricsMemCrit : 90)}"/><span class="mh-unit">%</span>
          </div>
        </div>
        <div class="mh-sep">HTTP 探测 / 证书</div>
        <label class="mh-si" title="从本机按间隔探测 HTTP(S) 服务：状态码 2xx/3xx 且（可选）包含关键字判定在线；HTTPS 同时读取证书剩余天数，低于阈值告警（独立于 SSH 会话）"><input type="checkbox" class="mh-hp-cb"${r.httpEnabled ? ' checked' : ''}/>启用</label>
        <input class="mh-hp-url" type="text" placeholder="https://服务器地址/健康检查路径（完整 URL）" title="完整 URL，http/https 均可；不校验证书链，内网自签名同样可用" value="${U.escHtml(r.httpUrl || '')}" autocomplete="off" spellcheck="false"/>
        <input class="mh-hp-int" type="number" min="1" max="1440" title="探测间隔（分钟）" value="${U.escHtml(Math.round((r.httpIntervalSec || 300) / 60))}"/><span class="mh-unit">分钟</span>
        <div class="mh-hp-wrap" hidden>
          <input class="mh-hp-kw" type="text" placeholder="响应须包含的关键字（可空）" title="填写后响应体需包含该关键字才判在线（如 ok / healthy）" value="${U.escHtml(r.httpKeyword || '')}" autocomplete="off" spellcheck="false"/>
          <span class="mh-unit">证书告警</span><input class="mh-hp-days" type="number" min="0" max="365" style="width:56px" title="证书剩余天数低于该值时告警" value="${U.escHtml(r.httpAlertDays != null ? r.httpAlertDays : 14)}"/><span class="mh-unit">天前开始</span>
        </div>
      </div>
    </div>`;
  const autoPort = (proto) => proto === 'telnet' ? '23' : '22';
  const wireRow = (rowEl) => {
    const protoEl2 = rowEl.querySelector('.mh-proto');
    const portEl2 = rowEl.querySelector('.mh-port');
    protoEl2.addEventListener('change', () => {
      const cur = portEl2.value.trim();
      const otherDefault = autoPort(protoEl2.value) === '23' ? '22' : '23';
      if (!cur || cur === otherDefault) portEl2.value = autoPort(protoEl2.value);
    });
    // SNMP 安全模式切换：v2c 显示团体字；v3 显示用户名 + 口令设置按钮
    const secSel = rowEl.querySelector('.mh-si-sec');
    const commEl = rowEl.querySelector('.mh-si-comm');
    const v3UserEl = rowEl.querySelector('.mh-si-v3user');
    const v3Btn = rowEl.querySelector('.mh-si-v3btn');
    const applySec = () => {
      const isV3 = secSel.value === 'v3';
      commEl.style.display = isV3 ? 'none' : '';
      v3UserEl.style.display = isV3 ? '' : 'none';
      v3Btn.style.display = isV3 ? '' : 'none';
    };
    secSel.addEventListener('change', applySec);
    applySec();
    v3Btn.onclick = () => {
      openSnmpV3SecretDialog({
        authProto: U.V3_AUTH_PROTOS.indexOf(rowEl.dataset.v3AuthProto) >= 0 ? rowEl.dataset.v3AuthProto : 'sha',
        authPass: rowEl.dataset.v3AuthPass || '',
        privProto: rowEl.dataset.v3PrivProto === 'des' ? 'des' : 'aes',
        privPass: rowEl.dataset.v3PrivPass || ''
      }, (v) => {
        rowEl.dataset.v3AuthProto = v.authProto;
        rowEl.dataset.v3AuthPass = v.authPass;
        rowEl.dataset.v3PrivProto = v.privProto;
        rowEl.dataset.v3PrivPass = v.privPass;
        v3Btn.textContent = (v.authPass ? 'v3 口令已设' : 'v3 口令…');
        toast('SNMP v3 口令已更新（保存弹窗后生效）');
      });
    };
    const cmdBtn = rowEl.querySelector('.mh-cmd-btn');
    const cmdsWrap = rowEl.querySelector('.mh-cmds-wrap');
    cmdBtn.onclick = () => {
      const hidden = cmdsWrap.hasAttribute('hidden');
      cmdsWrap.toggleAttribute('hidden');
      cmdBtn.classList.toggle('on', hidden);
      if (hidden) cmdsWrap.querySelector('textarea').focus();
    };
    const roCb = rowEl.querySelector('.mh-ro-cb');
    // 仅读取禁用的控件：仅周期命令按钮（连接时命令、在线探测、自动备份在仅读取模式下仍可用）
    const extEls = [];
    const applyRo = () => {
      cmdBtn.disabled = roCb.checked;
      cmdBtn.style.opacity = roCb.checked ? '0.45' : '';
      if (roCb.checked) { cmdsWrap.setAttribute('hidden', ''); cmdBtn.classList.remove('on'); }
      for (const el of extEls) { el.disabled = roCb.checked; el.style.opacity = roCb.checked ? '0.45' : ''; }
    };
    roCb.addEventListener('change', applyRo);
    applyRo();
    const alertBtn = rowEl.querySelector('.mh-alert-btn');
    const alertsWrap = rowEl.querySelector('.mh-alerts-wrap');
    alertBtn.onclick = () => {
      const hidden = alertsWrap.hasAttribute('hidden');
      alertsWrap.toggleAttribute('hidden');
      alertBtn.classList.toggle('on', hidden);
      if (hidden) alertsWrap.querySelector('textarea').focus();
    };
    rowEl.querySelector('.mh-del').onclick = () => rowEl.remove();
    // 凭据库档案：选中后手填协议/端口/账号/密码隐藏（保存时只交 credId，主进程按档案补齐，口令不回界面）；
    // 切回「手工输入」恢复显示，原值不清空
    const credSel = rowEl.querySelector('.mh-cred-sel');
    const applyCredUi = () => {
      const useCred = !!(credSel && credSel.value);
      for (const cls of ['.mh-proto', '.mh-port', '.mh-user', '.mh-pass']) {
        const el = rowEl.querySelector(cls);
        if (el) el.style.display = useCred ? 'none' : '';
      }
    };
    if (credSel) { credSel.addEventListener('change', applyCredUi); applyCredUi(); }
    // 跳板机行内折叠区：填写地址即启用（清空即停用）
    const jumpBtn = rowEl.querySelector('.mh-jump-btn');
    const jumpWrap = rowEl.querySelector('.mh-jump-wrap');
    jumpBtn.onclick = () => {
      const hidden = jumpWrap.hasAttribute('hidden');
      jumpWrap.toggleAttribute('hidden');
      jumpBtn.classList.toggle('on', hidden);
      if (hidden) jumpWrap.querySelector('.mh-jump-host').focus();
    };
    // 认证方式切换：私钥模式展开私钥区（仅 SSH 生效；Telnet 仍走密码）
    const authSel = rowEl.querySelector('.mh-auth-sel');
    const keyWrap = rowEl.querySelector('.mh-key-wrap');
    const applyAuthUi = () => { keyWrap.style.display = (authSel.value === 'key' && rowEl.querySelector('.mh-proto').value === 'ssh') ? '' : 'none'; };
    authSel.addEventListener('change', applyAuthUi);
    rowEl.querySelector('.mh-proto').addEventListener('change', applyAuthUi);
    rowEl.querySelector('.mh-keyfile').onclick = () => {
      const inp = document.createElement('input');
      inp.type = 'file'; inp.accept = '.pem,.key,.txt,.id_rsa,.ed25519,.ecdsa';
      inp.onchange = () => {
        const f = inp.files && inp.files[0];
        if (!f) return;
        const rd = new FileReader();
        rd.onload = () => { rowEl.querySelector('.mh-key').value = String(rd.result || ''); toast('已导入私钥：' + f.name); };
        rd.readAsText(f);
      };
      inp.click();
    };
    // CPU/内存 OID 折叠区：勾选「CPU/内存」展开；厂家预设一键填充
    const pfCb = rowEl.querySelector('.mh-si-pf-cb');
    const pfWrap = rowEl.querySelector('.mh-perf-wrap');
    const applyPfUi = () => { pfWrap.hidden = !pfCb.checked; };
    pfCb.addEventListener('change', applyPfUi);
    applyPfUi();
    // 厂家预设直接来自 U.SNMP_VENDORS（js/util.js）：加厂商/改 OID 只动数据表，不动这里
    const vm = (k) => U.snmpVendorByKey(k);
    const syncModeHint = () => {
      const el = rowEl.querySelector('.mh-si-mode');
      if (el) el.textContent = snmpModeLabel(rowEl.dataset.cpuMode, rowEl.dataset.memMode, rowEl.querySelector('.mh-si-mfree').value.trim());
    };
    rowEl.querySelector('.mh-si-preset').addEventListener('change', (e) => {
      const p = vm(e.target.value);
      if (!p || (!p.cpu && !p.mem)) return;
      if (p.cpu) {
        rowEl.querySelector('.mh-si-cpu').value = p.cpu.oid || '';
        rowEl.dataset.cpuMode = p.cpu.mode || 'direct';
      }
      if (p.mem) {
        rowEl.querySelector('.mh-si-mused').value = p.mem.oid || '';
        rowEl.querySelector('.mh-si-mfree').value = p.mem.freeOid || '';
        rowEl.dataset.memMode = p.mem.mode || 'percent';
      }
      syncModeHint();
      // 未实测过的厂商预设只是按 MIB 文档填的值：明确提示先核对，避免「填了就信」
      if (p.verified !== 'lab') toast('「' + p.label + '」OID 按厂商 MIB 预填，建议先用 snmpwalk 核对再启用');
    });
    // 空闲 OID 会改变换算语义（有 free 才谈得上 used+free / 总量−可用），输入即刷新提示
    rowEl.querySelector('.mh-si-mfree').addEventListener('input', syncModeHint);
    // 环境采集折叠区：勾选展开；custom 模式才显示 OID 输入框
    const envCb = rowEl.querySelector('.mh-si-env-cb');
    const envWrap = rowEl.querySelector('.mh-env-wrap');
    const envOid = rowEl.querySelector('.mh-si-env-oid');
    const applyEnvUi = () => { envWrap.hidden = !envCb.checked; envOid.style.visibility = rowEl.querySelector('.mh-si-env-mode').value === 'custom' ? '' : 'hidden'; };
    envCb.addEventListener('change', applyEnvUi);
    rowEl.querySelector('.mh-si-env-mode').addEventListener('change', applyEnvUi);
    applyEnvUi();
    // 错包监控折叠区：勾选「错包监控」展开阈值；「接口流量」未勾时联动勾上（错包采集依赖 ifTable 轮询）
    const ifErrCb = rowEl.querySelector('.mh-si-iferr-cb');
    const ifErrWrap = rowEl.querySelector('.mh-iferr-wrap');
    const ifTcb = rowEl.querySelector('.mh-sift-cb');
    const applyIfErrUi = (byUser) => {
      ifErrWrap.hidden = !ifErrCb.checked;
      if (byUser && ifErrCb.checked && !ifTcb.checked) { ifTcb.checked = true; toast('已联动勾选「接口流量」：错包监控随接口采集一并 walk（共享接口表）'); }
    };
    ifErrCb.addEventListener('change', () => applyIfErrUi(true));
    applyIfErrUi(false);
    // 服务器指标采集折叠区：勾选展开；Linux 预设一键填充
    const mtCb = rowEl.querySelector('.mh-mt-cb');
    const mtWrap = rowEl.querySelector('.mh-mt-wrap');
    const applyMtUi = () => { mtWrap.hidden = !mtCb.checked; };
    mtCb.addEventListener('change', applyMtUi);
    applyMtUi();
    rowEl.querySelector('.mh-mt-preset').addEventListener('change', (e) => {
      if (e.target.value === 'linux') rowEl.querySelector('.mh-mt-ta').value = 'LC_ALL=C df -P\nLC_ALL=C free -m\ncat /proc/loadavg'; // 固定 locale：设备本地化表头会让解析恒为空值
    });
    // HTTP 探测折叠区：勾选展开
    const hpCb = rowEl.querySelector('.mh-hp-cb');
    const hpWrap = rowEl.querySelector('.mh-hp-wrap');
    const applyHpUi = () => { hpWrap.hidden = !hpCb.checked; };
    hpCb.addEventListener('change', applyHpUi);
    applyHpUi();
    for (const inp of rowEl.querySelectorAll('input, select')) {
      inp.addEventListener('keydown', (e) => { if (e.key === 'Enter') { e.preventDefault(); doSave(); } });
    }
  };
  const addRow = (r) => {
    const d = document.createElement('div');
    d.innerHTML = rowHtml(r || { host: '', protocol: 'ssh', port: '', username: 'admin', password: '', authMode: 'password', privateKey: '', keyPass: '', commands: [] });
    const rowEl = d.firstElementChild;
    listEl.appendChild(rowEl);
    wireRow(rowEl);
    return rowEl;
  };
  const prefillRows = monitorHostsForPrefill(saved, mgmts, id); // id：按 SNMP 识别到的厂商预填 OID
  if (!prefillRows.length) prefillRows.push(monitorRow('', saved));
  for (const r of prefillRows) addRow(r);
  const addBtn = ov.querySelector('[data-act=addHost]');
  addBtn.onclick = () => { const el = addRow(); setTimeout(() => el.querySelector('.mh-host').focus(), 50); };

  const renderStatus = () => {
    const st = state.monitorStatus[id];
    ov.querySelector('#monStatus').textContent = st
      ? '当前状态：' + (st.text || st.state)
      : (saved.enabled ? '当前状态：已配置（未运行）' : '当前状态：未启用');
  };
  renderStatus();
  if (bridge.getSettings) {
    bridge.getSettings().then((r) => {
      if (r && r.ok && document.body.contains(ov)) {
        ov.querySelector('#monNotify').checked = !!r.notify;
        if (bridge.setTray) ov.querySelector('#monTray').checked = !!r.tray;
      }
    }).catch(() => {});
  }
  // 维护窗口：读取该设备已配置的每日静默时段
  if (bridge.maintenanceGet) {
    bridge.maintenanceGet({ deviceId: id }).then((r) => {
      if (r && r.ok && r.window && document.body.contains(ov)) {
        ov.querySelector('#monMwOn').checked = true;
        ov.querySelector('#monMwFrom').value = r.window.from || '';
        ov.querySelector('#monMwTo').value = r.window.to || '';
      }
    }).catch(() => {});
  }

  let saving = false; // 重入守卫：保存按钮与每行输入框的 Enter 都直连 doSave，连点两次会把
  // 刚 applyMonitor 启动的任务整批 teardown 重启（连接闪断、日志重开、定时器全部重置）
  const doSave = async () => {
    if (saving) return;
    saving = true;
    try { await doSaveInner(); } finally { saving = false; }
  };
  const doSaveInner = async () => {
    const rows = [...listEl.querySelectorAll('.mon-host-row')].map(rowEl => {
      const alerts = rowEl.querySelector('.mh-alerts').value.split(/\r?\n/).map(s => s.trim()).filter(Boolean).map(s => {
        const i = s.indexOf('#');
        if (i > 0) return { pattern: s.slice(0, i).trim(), note: s.slice(i + 1).trim() };
        return { pattern: s, note: s };
      }).filter(a => a.pattern);
      return {
        host: rowEl.querySelector('.mh-host').value.trim(),
        credId: String((rowEl.querySelector('.mh-cred-sel') || {}).value || '').trim().slice(0, 128),
        protocol: rowEl.querySelector('.mh-proto').value,
        port: rowEl.querySelector('.mh-port').value.trim(),
        username: rowEl.querySelector('.mh-user').value.trim(),
        password: rowEl.querySelector('.mh-pass').value,
        authMode: rowEl.querySelector('.mh-auth-sel').value === 'key' ? 'key' : 'password',
        privateKey: rowEl.querySelector('.mh-key').value.trim().slice(0, 65536),
        keyPass: rowEl.querySelector('.mh-keypass').value.slice(0, 1024),
        readOnly: rowEl.querySelector('.mh-ro-cb').checked,
        commands: rowEl.querySelector('.mh-cmds').value.split(/\r?\n/).map(s => s.trim()).filter(Boolean),
        onConnect: rowEl.querySelector('.mh-onc-ta').value.split(/\r?\n/).map(s => s.trim()).filter(Boolean),
        probeEnabled: rowEl.querySelector('.mh-pr-cb').checked,
        probeType: rowEl.querySelector('.mh-pr-type').value,
        probeIntervalSec: Math.max(5, Math.min(3600, parseInt(rowEl.querySelector('.mh-pr-int').value, 10) || 30)),
        probePort: parseInt(rowEl.querySelector('.mh-pr-port').value, 10) > 0 ? parseInt(rowEl.querySelector('.mh-pr-port').value, 10) : '',
        alerts,
        backupEnabled: rowEl.querySelector('.mh-bk-cb').checked,
        complianceEnabled: rowEl.querySelector('.mh-cmp-cb').checked,
        snmpEnabled: rowEl.querySelector('.mh-si-cb').checked,
        snmpIfTable: rowEl.querySelector('.mh-sift-cb').checked,
        snmpIfErrors: rowEl.querySelector('.mh-si-iferr-cb').checked && rowEl.querySelector('.mh-sift-cb').checked,
        // 0 是合法阈值（出现任何错包即告警），只有空输入/非数值才回默认 10——不能用 || 兜底
        snmpIfErrRate: (() => { const v = parseInt(rowEl.querySelector('.mh-si-iferr-th').value, 10); return Number.isFinite(v) ? Math.max(0, Math.min(1000000, v)) : 10; })(),
        snmpUpTime: rowEl.querySelector('.mh-si-up-cb').checked,
        snmpPerf: rowEl.querySelector('.mh-si-pf-cb').checked,
        snmpCpuOid: rowEl.querySelector('.mh-si-cpu').value.trim().slice(0, 64),
        snmpMemUsedOid: rowEl.querySelector('.mh-si-mused').value.trim().slice(0, 64),
        snmpMemFreeOid: rowEl.querySelector('.mh-si-mfree').value.trim().slice(0, 64),
        snmpCpuMode: rowEl.dataset.cpuMode === 'idle100' ? 'idle100' : 'direct',
        snmpMemMode: ['percent', 'usedfree', 'totalavail'].indexOf(rowEl.dataset.memMode) >= 0 ? rowEl.dataset.memMode : '',
        snmpEnvEnabled: rowEl.querySelector('.mh-si-env-cb').checked,
        snmpEnvMode: rowEl.querySelector('.mh-si-env-mode').value === 'custom' ? 'custom' : 'standard',
        snmpEnvOid: rowEl.querySelector('.mh-si-env-oid').value.trim().slice(0, 64),
        snmpEnvTempWarn: Math.max(1, Math.min(120, parseInt(rowEl.querySelector('.mh-si-env-tw').value, 10) || 55)),
        snmpEnvTempCrit: Math.max(1, Math.min(150, parseInt(rowEl.querySelector('.mh-si-env-tc').value, 10) || 65)),
        snmpEnvFanMin: Math.max(0, Math.min(1000000, parseInt(rowEl.querySelector('.mh-si-env-fan').value, 10) || 0)),
        snmpCommunity: rowEl.querySelector('.mh-si-comm').value.trim().slice(0, 64),
        snmpPort: (() => { const v = parseInt(rowEl.querySelector('.mh-si-sp').value, 10); return (v > 0 && v <= 65535) ? String(v) : ''; })(),
        snmpVersion: rowEl.querySelector('.mh-si-sec').value === 'v3' ? 'v3' : 'v2c',
        snmpV3User: rowEl.querySelector('.mh-si-v3user').value.trim().slice(0, 32),
        snmpV3AuthProto: U.V3_AUTH_PROTOS.indexOf(rowEl.dataset.v3AuthProto) >= 0 ? rowEl.dataset.v3AuthProto : 'sha',
        snmpV3AuthPass: rowEl.dataset.v3AuthPass || '',
        snmpV3PrivProto: rowEl.dataset.v3PrivProto === 'des' ? 'des' : 'aes',
        snmpV3PrivPass: rowEl.dataset.v3PrivPass || '',
        backupCommand: (() => { const v = rowEl.querySelector('.mh-bk-ta').value.split(/\r?\n/).map(s => s.trim()).filter(Boolean); return v.length ? v : ['display current-configuration']; })(),
        backupMode: rowEl.querySelector('.mh-bk-mode').value,
        backupSkipSame: rowEl.querySelector('.mh-bk-skip-cb').checked,
        backupIntervalSec: Math.max(1, Math.min(1440, parseInt(rowEl.querySelector('.mh-bk-int').value, 10) || 60)) * 60,
        backupWaitSec: 1,
        metricsEnabled: rowEl.querySelector('.mh-mt-cb').checked,
        metricsCommands: rowEl.querySelector('.mh-mt-ta').value.split(/\r?\n/).map(s => s.trim()).filter(Boolean),
        metricsIntervalSec: Math.max(1, Math.min(1440, parseInt(rowEl.querySelector('.mh-mt-int').value, 10) || 5)) * 60,
        metricsDiskWarn: Math.max(1, Math.min(100, parseInt(rowEl.querySelector('.mh-mt-dw').value, 10) || 80)),
        metricsDiskCrit: Math.max(1, Math.min(100, parseInt(rowEl.querySelector('.mh-mt-dc').value, 10) || 90)),
        metricsMemWarn: Math.max(1, Math.min(100, parseInt(rowEl.querySelector('.mh-mt-mw').value, 10) || 80)),
        metricsMemCrit: Math.max(1, Math.min(100, parseInt(rowEl.querySelector('.mh-mt-mc').value, 10) || 90)),
        httpEnabled: rowEl.querySelector('.mh-hp-cb').checked,
        httpUrl: rowEl.querySelector('.mh-hp-url').value.trim(),
        httpIntervalSec: Math.max(1, Math.min(1440, parseInt(rowEl.querySelector('.mh-hp-int').value, 10) || 5)) * 60,
        httpAlertDays: Math.max(0, Math.min(365, parseInt(rowEl.querySelector('.mh-hp-days').value, 10) || 14)),
        httpKeyword: rowEl.querySelector('.mh-hp-kw').value.trim(),
        jump: (() => {
          const jh = rowEl.querySelector('.mh-jump-host').value.trim();
          if (!jh) return null;
          return {
            host: jh,
            port: rowEl.querySelector('.mh-jump-port').value.trim(),
            username: rowEl.querySelector('.mh-jump-user').value.trim(),
            password: rowEl.querySelector('.mh-jump-pass').value
          };
        })()
      };
    }).filter(r => r.host);
    if (!rows.length) { toast('请至少填写一个管理地址'); return; }
    if (rows.some(r => !r.readOnly && !r.commands.length && !r.probeEnabled)) { toast('每个非「仅读取」的管理地址至少填写一条执行命令，或勾选「在线探测」仅探测'); return; }
    if (rows.some(r => r.protocol === 'ssh' && r.authMode === 'key' && !r.privateKey)) { toast('选了「私钥」认证的管理地址需粘贴或导入私钥（或改回密码认证）'); return; }
    const intervalSec = parseFloat(ov.querySelector('#monInterval').value);
    if (!Number.isFinite(intervalSec) || intervalSec < 1) { toast('循环间隔需 ≥ 1 秒'); return; }
    const cfg = {
      hosts: rows,
      intervalSec: Math.round(intervalSec),
      cmdDelayMs: Math.round((parseFloat(ov.querySelector('#monCmdDelay').value) || 0) * 1000)
    };
    const enabled = ov.querySelector('#monEnable').checked;
    const notify = ov.querySelector('#monNotify').checked;
    if (bridge.setSettings) { try { await bridge.setSettings(notify); } catch (e) {} }
    if (bridge.setTray) { try { await bridge.setTray(ov.querySelector('#monTray').checked); } catch (e) {} }
    // 维护窗口：勾选时校验时段格式后保存（保存失败不阻断监控配置）
    if (bridge.maintenanceSet) {
      const mwOn = ov.querySelector('#monMwOn').checked;
      const mwFrom = ov.querySelector('#monMwFrom').value;
      const mwTo = ov.querySelector('#monMwTo').value;
      if (mwOn && (!mwFrom || !mwTo)) { toast('维护窗口需填写起止时间（HH:MM）'); return; }
      try { await bridge.maintenanceSet({ deviceId: id, window: { enabled: mwOn, from: mwFrom, to: mwTo } }); } catch (e) {}
    }
    close();
    await applyMonitor(id, cfg, enabled);
  };
  ov.querySelector('[data-act=cancel]').onclick = close;
  ov.querySelector('[data-act=save]').onclick = doSave;
  ov.querySelector('[data-act=logs]').onclick = async () => {
    try { await bridge.openLogs(id); }
    catch (e) { toast('无法打开日志目录'); }
  };
  ov.querySelector('[data-act=browse]').onclick = () => { close(); openMonitorLogs(id); };
  ov.querySelector('[data-act=bk]').onclick = () => { close(); openConfigBackups(id); };
  for (const sel of ['#monInterval', '#monCmdDelay']) {
    ov.querySelector(sel).addEventListener('keydown', (e) => { if (e.key === 'Enter') { e.preventDefault(); doSave(); } });
  }
  setTimeout(() => { if (document.body.contains(ov)) { const f = listEl.querySelector('.mh-host'); if (f) f.focus(); } }, 250);
}

/* ================= 二层拓扑推断（SNMP BRIDGE-MIB） =================
 * 覆盖不开 LLDP/CDP 的设备：读各交换机的网桥转发表（dot1dTpFdbTable + dot1dBasePortIfIndex），
 * 按「同一批 MAC 只出在这一对端口上」反推链路；桥地址命中给最强证据。推断判据与解析都在
 * js/l2-topo.js 的纯函数里（单测覆盖）；采集走 diag:snmp-walk（v2c/v3 都支持）。
 * 推断链路合并进拓扑时带 inferred 标记：画布上虚线显示并与实测链路区分（不会冒充实测结果）。 */
const L2 = globalThis.TopoL2;   // 二层推断纯逻辑（js/l2-topo.js，双形态导出）

/* ================= 机房平面图底图 =================
 * 把机房/楼层的平面图垫在画布最底层当参照，设备按真实位置摆放。每张图纸一张底图，
 * 图片以 dataURL 存进工程文件（所以体积有 6MB 硬上限——否则一张扫描图会让每次自动备份都变成几十 MB）。
 * 「调整底图」模式下可直接拖动移动、右下角手柄缩放；锁定后不再响应拖动（防误移动）。 */
let underlaySaveTimer = null;
/** 内容包围盒（设备 + 文字）：底图初始尺寸与「对齐内容」用 */
function contentBox() {
  let minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity;
  for (const n of state.nodes) { minX = Math.min(minX, n.x); minY = Math.min(minY, n.y); maxX = Math.max(maxX, n.x + n.w); maxY = Math.max(maxY, n.y + n.h); }
  for (const t of state.texts) { minX = Math.min(minX, t.x); minY = Math.min(minY, t.y); maxX = Math.max(maxX, t.x + (t.w || 160)); maxY = Math.max(maxY, t.y + (t.h || 40)); }
  if (!isFinite(minX)) return { x: 0, y: 0, w: 0, h: 0 };
  return { x: minX, y: minY, w: maxX - minX, h: maxY - minY };
}
/** 把当前底图交给渲染层（拖动/缩放改动回写 state；落盘 600ms 防抖——拖动中不断序列化几 MB 图片会卡） */
function applyUnderlay() {
  if (!renderer || typeof renderer.setUnderlay !== 'function') return;
  renderer.setUnderlay(state.underlay, (patch) => {
    if (!state.underlay) return;
    for (const [k, v] of Object.entries(patch || {})) if (Number.isFinite(v)) state.underlay[k] = v;
    if (state.sheets[state.sheetIdx]) state.sheets[state.sheetIdx].underlay = state.underlay;
    renderer.setUnderlay(state.underlay);   // 立即重绘（拖动要跟手）
    renderer.update();                      // 拖动路径必须显式重绘：setUnderlay 只清重建标记，不触发帧
    if (underlaySaveTimer) clearTimeout(underlaySaveTimer);
    underlaySaveTimer = setTimeout(() => { underlaySaveTimer = null; try { saveGraph(); } catch (e) { /* ignore */ } }, 600);
  });
  // setUnderlay 只清「重建标记」，真正的 DOM 重建在 update() 里（_renderUnderlay）：
  // 不下发这一帧，调用方拿到的仍是上一张底图（切页/打开工程/撤销恢复都会表现为「底图没出现」）。
  renderer.update();
}
function openUnderlayPanel() {
  const root = $('#modalRoot');
  const ov = document.createElement('div');
  ov.className = 'overlay';
  const u = state.underlay;
  ov.innerHTML = `
    <div class="modal" role="dialog" style="width:740px;max-height:84vh;display:flex;flex-direction:column">
      <h3>机房平面图底图</h3>
      <div class="m-sub">导入机房/楼层平面图作为画布底图（<b>每张图纸一张</b>，随工程保存）。勾选「调整底图」后可直接在画布上<b>拖动移动</b>、<b>右下角手柄缩放</b>；锁定后不再响应拖动。导出 PDF / 图片 / SVG <b>会带上底图</b>（与屏幕所见一致），Visio 导出不含底图。</div>
      <div class="frow"><label>图片（PNG / JPG / GIF / WebP / SVG，建议 2MB 以内）</label>
        <input id="ulFile" type="file" accept="image/png,image/jpeg,image/gif,image/webp,image/svg+xml"/></div>
      <div id="ulInfo" class="m-sub" style="margin:2px 0 8px"></div>
      <div class="frow" style="display:flex;gap:14px;align-items:center;flex-wrap:wrap">
        <label style="display:flex;align-items:center;gap:5px;margin:0"><input id="ulVisible" type="checkbox"/> 显示底图</label>
        <label style="display:flex;align-items:center;gap:5px;margin:0"><input id="ulAdjust" type="checkbox"/> 调整底图（拖动/缩放）</label>
        <label style="display:flex;align-items:center;gap:5px;margin:0"><input id="ulLocked" type="checkbox"/> 锁定位置</label>
        <label style="display:flex;align-items:center;gap:5px;margin:0">不透明度 <input id="ulOpacity" type="range" min="5" max="100" step="5" style="width:110px"/><span id="ulOpacityVal" style="width:40px;text-align:right"></span></label>
      </div>
      <div class="frow" style="display:flex;gap:8px;align-items:flex-end;flex-wrap:wrap">
        <div class="frow" style="margin:0"><label>X</label><input id="ulX" type="number" style="width:88px"/></div>
        <div class="frow" style="margin:0"><label>Y</label><input id="ulY" type="number" style="width:88px"/></div>
        <div class="frow" style="margin:0"><label>宽</label><input id="ulW" type="number" style="width:88px"/></div>
        <div class="frow" style="margin:0"><label>高</label><input id="ulH" type="number" style="width:88px"/></div>
        <button type="button" class="tb" id="ulFit">对齐内容（设备范围）</button>
        <button type="button" class="tb" id="ulReset">按原始比例</button>
      </div>
      <div class="m-actions">
        <button type="button" class="tb" id="ulRemove"${u ? '' : ' disabled'}>移除底图</button>
        <span style="flex:1"></span>
        <button type="button" class="tb" data-act="close">关闭</button>
      </div>
    </div>`;
  root.appendChild(ov);
  ov.tabIndex = -1; ov.focus();
  const close = () => ov.remove();
  ov.addEventListener('pointerdown', (e) => { if (e.target === ov) close(); });
  ov.addEventListener('keydown', (e) => { if (e.key === 'Escape') { e.stopPropagation(); close(); } });
  ov.querySelector('[data-act=close]').onclick = close;
  const infoEl = ov.querySelector('#ulInfo');
  const ids = ['#ulVisible', '#ulAdjust', '#ulLocked', '#ulOpacity', '#ulX', '#ulY', '#ulW', '#ulH', '#ulFit', '#ulReset'];
  const sync = () => {
    const c = state.underlay;
    ov.querySelector('#ulVisible').checked = !!(c && c.visible !== false);
    ov.querySelector('#ulAdjust').checked = !!(c && c.adjust);
    ov.querySelector('#ulLocked').checked = !!(c && c.locked);
    const op = c ? Math.round((c.opacity == null ? 0.85 : c.opacity) * 100) : 85;
    ov.querySelector('#ulOpacity').value = String(op);
    ov.querySelector('#ulOpacityVal').textContent = op + '%';
    ov.querySelector('#ulX').value = c ? Math.round(c.x) : '';
    ov.querySelector('#ulY').value = c ? Math.round(c.y) : '';
    ov.querySelector('#ulW').value = c ? Math.round(c.w) : '';
    ov.querySelector('#ulH').value = c ? Math.round(c.h) : '';
    ov.querySelector('#ulRemove').disabled = !c;
    for (const id of ids) ov.querySelector(id).disabled = !c;
    infoEl.innerHTML = c
      ? ('当前：<b>' + U.escHtml(c.name || '未命名') + '</b>　' + Math.round(c.w) + '×' + Math.round(c.h) + ' @ (' + Math.round(c.x) + ', ' + Math.round(c.y) + ')'
        + '　图片约 <b>' + (c.dataUrl.length / 1024 / 1024).toFixed(2) + ' MB</b>（base64，随工程保存）'
        + (c.dataUrl.length > 2 * 1024 * 1024 ? ' <span style="color:#f59e0b">偏大：会明显增加工程与自动备份体积</span>' : ''))
      : '尚未导入底图。';
    if (typeof renderer.syncUnderlayMode === 'function') renderer.syncUnderlayMode(!!(c && c.adjust && !c.locked));
  };
  const commit = (patch) => {
    if (!state.underlay) return;
    Object.assign(state.underlay, patch);
    state.underlay = U.sanitizeUnderlay(state.underlay);
    if (state.sheets[state.sheetIdx]) state.sheets[state.sheetIdx].underlay = state.underlay;
    applyUnderlay(); renderer.update(); sync();
    if (underlaySaveTimer) clearTimeout(underlaySaveTimer);
    underlaySaveTimer = setTimeout(() => { underlaySaveTimer = null; try { saveGraph(); } catch (e) { /* ignore */ } }, 600);
  };
  ov.querySelector('#ulFile').onchange = async (e) => {
    const f = (e.target.files || [])[0];
    if (!f) return;
    if (f.size > 4.5 * 1024 * 1024) { toast('图片过大（' + (f.size / 1024 / 1024).toFixed(1) + ' MB）：请压到 4MB 以内再导入（base64 后受 6MB 上限约束）'); e.target.value = ''; return; }
    const dataUrl = await new Promise((res) => { const fr = new FileReader(); fr.onload = () => res(String(fr.result || '')); fr.onerror = () => res(''); fr.readAsDataURL(f); });
    if (!U.sanitizeUnderlay({ dataUrl })) { toast('图片格式不受支持（PNG / JPG / GIF / WebP / SVG）或体积超限'); e.target.value = ''; return; }
    const size = await new Promise((res) => {
      const im = new Image();
      im.onload = () => res({ w: im.naturalWidth || 1200, h: im.naturalHeight || 800 });
      im.onerror = () => res({ w: 1200, h: 800 });
      im.src = dataUrl;
    });
    const box = contentBox();
    const targetW = Math.max(400, Math.min(4000, box.w || 1200));
    const scale = targetW / (size.w || 1200);
    state.underlay = U.sanitizeUnderlay({
      dataUrl, name: f.name, x: Math.round(box.x || 0), y: Math.round(box.y || 0),
      w: Math.round(size.w * scale), h: Math.round(size.h * scale), opacity: 0.85, visible: true, locked: false, adjust: true
    });
    if (state.sheets[state.sheetIdx]) state.sheets[state.sheetIdx].underlay = state.underlay;
    applyUnderlay(); renderer.update(); sync(); saveGraph();
    toast('已导入底图：' + f.name + '（' + Math.round(size.w * scale) + '×' + Math.round(size.h * scale) + '；勾选「调整底图」后可拖动摆放）');
    e.target.value = '';
  };
  ov.querySelector('#ulVisible').onchange = (e) => commit({ visible: e.target.checked });
  ov.querySelector('#ulAdjust').onchange = (e) => commit({ adjust: e.target.checked });
  ov.querySelector('#ulLocked').onchange = (e) => commit({ locked: e.target.checked });
  ov.querySelector('#ulOpacity').oninput = (e) => commit({ opacity: Number(e.target.value) / 100 });
  for (const [id, key] of [['#ulX', 'x'], ['#ulY', 'y'], ['#ulW', 'w'], ['#ulH', 'h']]) {
    ov.querySelector(id).onchange = (e) => { const v = Number(e.target.value); if (Number.isFinite(v)) commit({ [key]: v }); };
  }
  ov.querySelector('#ulFit').onclick = () => {
    const box = contentBox();
    if (!box.w || !box.h) { toast('画布暂无内容（设备/文字），无法对齐'); return; }
    const ratio = (state.underlay && state.underlay.w) ? state.underlay.h / state.underlay.w : 0.75;
    commit({ x: Math.round(box.x), y: Math.round(box.y), w: Math.round(box.w), h: Math.round(box.w * ratio) });
    toast('底图已对齐到设备范围（' + Math.round(box.w) + '×' + Math.round(box.w * ratio) + '）');
  };
  ov.querySelector('#ulReset').onclick = () => {
    if (!state.underlay) return;
    const box = contentBox();
    const targetW = Math.max(400, Math.min(4000, box.w || 1200));
    const ratio = state.underlay.h / state.underlay.w;
    commit({ w: Math.round(targetW), h: Math.round(targetW * ratio) });
    toast('已按原始宽高比重新设定尺寸');
  };
  ov.querySelector('#ulRemove').onclick = async () => {
    if (!state.underlay) return;
    if (!(await confirmBox('移除当前图纸的底图？（设备位置不受影响）'))) return;
    state.underlay = null;
    if (state.sheets[state.sheetIdx]) state.sheets[state.sheetIdx].underlay = null;
    applyUnderlay(); renderer.update(); sync(); saveGraph();
    toast('已移除底图');
  };
  sync();
}

function openL2Infer() {
  if (!(window.topoDiag && window.topoDiag.snmpWalk)) { toast('二层拓扑推断需要桌面版（Electron）环境'); return; }
  const cands = state.nodes
    .map(n => {
      const mc = normalizeMonitorHosts(state.monitorCfg[n.id]) || [];
      const row = mc.find(r => r && r.host && r.snmpEnabled) || mc.find(r => r && r.host) || null;
      const host = row ? row.host : (U.nodeMgmts(n)[0] || '');
      return { node: n, host, snmp: row && row.snmpEnabled ? row : null };
    })
    .filter(c => c.host);
  if (!cands.length) { toast('当前没有带管理地址的设备：先为设备填写管理地址'); return; }
  const root = $('#modalRoot');
  const ov = document.createElement('div');
  ov.className = 'overlay';
  ov.innerHTML = `
    <div class="modal" role="dialog" style="width:1080px;height:86vh;display:flex;flex-direction:column">
      <h3>二层拓扑推断（SNMP 转发表）</h3>
      <div class="m-sub">读各交换机的网桥转发表（<code>dot1dTpFdbTable</code> + <code>dot1dBasePortIfIndex</code>），按「<b>同一批 MAC 只出现在这一对端口上</b>」反推交换机之间的链路——适用于<b>不开 LLDP/CDP 的老设备</b>。判据从强到弱：① 双方各自在唯一端口上看到<b>对方的桥 MAC</b>（最强）；② 转发表在两端都独占的交集。交集里的 MAC 在任一方<b>其他端口</b>也出现时不判链路（那多半是共享网段/环路）；双方认定的端口不一致时只报「疑似」。<b>推断结果与实测（LLDP/CDP）是两回事</b>，合并进拓扑后画布用虚线与图例区分。凭据取各设备「设备监控」里的 SNMP 配置（v2c 团体字 / v3 用户）。</div>
      <div class="frow" style="display:flex;gap:10px;align-items:flex-end;flex-wrap:wrap">
        <div class="frow" style="margin:0"><label>团体字（未配 SNMP 的设备用这个）</label><input id="l2Comm" type="text" value="public" style="width:110px" spellcheck="false"/></div>
        <div class="frow" style="margin:0"><label>单表行数上限</label><select id="l2Max"><option value="512">512</option><option value="2048" selected>2048</option><option value="8192">8192（大表）</option></select></div>
        <div class="frow" style="margin:0"><label>并发</label><select id="l2Conc"><option value="1">1 台</option><option value="2" selected>2 台</option><option value="4">4 台</option></select></div>
        <label style="display:flex;align-items:center;gap:4px;margin:0 0 4px"><input id="l2All" type="checkbox" checked/>全选设备</label>
        <span id="l2Hint" class="m-sub" style="margin:0;flex:1"></span>
      </div>
      <div id="l2Devs" style="max-height:120px;overflow:auto;border:1px solid var(--border);border-radius:8px;padding:6px 10px;font-size:12.5px;display:flex;flex-wrap:wrap;gap:4px 14px"></div>
      <div id="l2Res" style="flex:1;overflow:auto;border-top:1px solid var(--border);padding-top:8px;min-height:140px;margin-top:8px"><div class="bk-empty">点「采集并推断」后结果汇总在这里。</div></div>
      <div class="m-actions">
        <button type="button" class="tb" id="l2Csv" disabled>导出推断结果 CSV</button>
        <span style="flex:1"></span>
        <button type="button" class="tb" id="l2Stop" disabled>停止</button>
        <button type="button" class="tb primary" id="l2Go"><i class="ic" data-ic="search"></i>采集并推断</button>
        <button type="button" class="tb" id="l2Merge" disabled>合并进拓扑（标注推断）</button>
        <button type="button" class="tb" data-act="close">关闭</button>
      </div>
    </div>`;
  root.appendChild(ov);
  ov.tabIndex = -1; ov.focus();
  const close = () => ov.remove();
  ov.addEventListener('pointerdown', (e) => { if (e.target === ov) close(); });
  ov.addEventListener('keydown', (e) => { if (e.key === 'Escape') { e.stopPropagation(); close(); } });
  ov.querySelector('[data-act=close]').onclick = close;
  const devsEl = ov.querySelector('#l2Devs'), resEl = ov.querySelector('#l2Res'), hintEl = ov.querySelector('#l2Hint');
  const goBtn = ov.querySelector('#l2Go'), stopBtn = ov.querySelector('#l2Stop'), csvBtn = ov.querySelector('#l2Csv'), mergeBtn = ov.querySelector('#l2Merge');
  devsEl.innerHTML = cands.map((c, i) => `<label style="display:flex;align-items:center;gap:4px" title="${c.snmp ? '使用设备监控里的 SNMP 配置' : '用上方团体字'}"><input type="checkbox" data-idx="${i}" checked/> ${c.snmp ? '<span style="color:var(--ok,#22c55e)">●</span>' : '<span style="color:#f59e0b">●</span>'} ${U.escHtml(c.node.name)}<span style="opacity:.6">（${U.escHtml(c.host)}）</span></label>`).join('');
  ov.querySelector('#l2All').addEventListener('change', (e) => {
    devsEl.querySelectorAll('input[type=checkbox]').forEach(cb => { cb.checked = e.target.checked; });
  });
  let result = null, stopFlag = false;

  /** 采集一台交换机：桥地址 / 端口→ifIndex / 转发表三张 + 接口名 */
  const collectOne = async (c) => {
    const base = { host: c.host, port: 161, timeoutMs: 2500, max: parseInt(ov.querySelector('#l2Max').value, 10) || 2048 };
    if (c.snmp) {
      const v3 = String(c.snmp.snmpVersion || 'v2c') === 'v3';
      Object.assign(base, {
        version: v3 ? 'v3' : 'v2c',
        community: c.snmp.snmpCommunity || 'public',
        v3User: c.snmp.snmpV3User || '', v3AuthProto: c.snmp.snmpV3AuthProto || 'sha', v3AuthPass: c.snmp.snmpV3AuthPass || '',
        v3PrivProto: c.snmp.snmpV3PrivProto || 'aes', v3PrivPass: c.snmp.snmpV3PrivPass || ''
      });
      if (c.snmp.snmpPort) base.port = parseInt(c.snmp.snmpPort, 10) || 161;
    } else {
      base.community = ov.querySelector('#l2Comm').value.trim() || 'public';
    }
    const walk = (oid) => window.topoDiag.snmpWalk(Object.assign({}, base, { oid }));
    const addr = await walk(L2.OIDS.bridgeAddr);
    const p2i = await walk(L2.OIDS.portIfIndex);
    const fdbAddr = await walk(L2.OIDS.fdbAddress);
    const fdbPort = await walk(L2.OIDS.fdbPort);
    const fdbStat = await walk(L2.OIDS.fdbStatus);
    const ifName = await walk(L2.OIDS.ifName);
    let ifDesc = { varbinds: [] };
    if (!(ifName.varbinds || []).length) ifDesc = await walk(L2.OIDS.ifDescr);
    const maxRows = base.max;
    const truncated = [fdbAddr, fdbPort, fdbStat].some(r => (r.varbinds || []).length >= maxRows);
    const err = [addr, p2i, fdbAddr, fdbPort].map(r => r && r.error).filter(Boolean)[0] || '';
    const fdb = L2.parseFdb(fdbAddr.varbinds, fdbPort.varbinds, fdbStat.varbinds);
    return {
      id: c.node.id, name: c.node.name, host: c.host,
      bridgeAddr: L2.parseBridgeAddr(addr.varbinds),
      portIfIndex: L2.parsePortIfIndex(p2i.varbinds),
      ifNames: Object.assign({}, L2.parseIfNames(ifDesc.varbinds), L2.parseIfNames(ifName.varbinds)),
      fdb, truncated, error: fdb.length ? '' : (err || '未读到转发表（设备可能不是交换机 / 未启用 BRIDGE-MIB / 团体字无权限）')
    };
  };

  const run = async () => {
    const chosen = [...devsEl.querySelectorAll('input[type=checkbox]')].filter(cb => cb.checked).map(cb => cands[+cb.dataset.idx]).filter(Boolean);
    if (chosen.length < 2) { toast('至少勾选两台交换机（链路是两台之间的事）'); return; }
    result = null; mergeBtn.disabled = true; csvBtn.disabled = true;
    goBtn.disabled = true; stopBtn.disabled = false; stopFlag = false;
    const tables = [], fails = [];
    const CONC = parseInt(ov.querySelector('#l2Conc').value, 10) || 2;
    const t0 = Date.now();
    for (let i = 0; i < chosen.length; i += CONC) {
      if (stopFlag) break;
      await Promise.all(chosen.slice(i, i + CONC).map(async (c) => {
        hintEl.textContent = '采集中：' + c.node.name + '（' + c.host + '）…';
        try {
          const t = await collectOne(c);
          tables.push(t);
          if (!t.fdb.length) fails.push(c.node.name + '（' + (t.error || '无转发表') + '）');
        } catch (e) { fails.push(c.node.name + '（' + String((e && e.message) || e) + '）'); }
      }));
    }
    hintEl.textContent = '';
    goBtn.disabled = false; stopBtn.disabled = true;
    if (!tables.filter(t => t.fdb.length).length) {
      resEl.innerHTML = '<div class="ipam-conflict">没有采到任何转发表：' + U.escHtml(fails.join('、') || '请核对 SNMP 配置') + '</div>';
      return;
    }
    result = L2.inferLinks(tables);
    result.tables = tables;
    result.fails = fails;
    result.ms = Date.now() - t0;
    renderResult();
  };

  const renderResult = () => {
    if (!result) return;
    const st = result.stats;
    const conf = { high: '<b style="color:#22c55e">强</b>（桥地址命中）', medium: '<b style="color:#0ea5e9">中</b>（独占交集）', low: '<span style="color:#f59e0b">弱</span>（仅 1 个独占 MAC）' };
    const rows = result.links.map(l => `<tr>
      <td>${U.escHtml(l.aName)}</td><td><code style="font-size:12px">${U.escHtml(l.aIf)}</code></td>
      <td>${U.escHtml(l.bName)}</td><td><code style="font-size:12px">${U.escHtml(l.bIf)}</code></td>
      <td style="text-align:right">${l.unique}</td><td style="text-align:right">${l.shared}</td>
      <td>${conf[l.confidence] || l.confidence}${l.truncated ? ' <span style="color:#f59e0b" title="采集被上限截断，置信度已下调">截断</span>' : ''}</td>
      <td style="font-size:12px;opacity:.8">${U.escHtml((l.evidence || []).join('、'))}</td></tr>`).join('');
    const amb = (result.ambiguous || []).map(a => `<tr><td>${U.escHtml(a.aName)}</td><td><code style="font-size:12px">${U.escHtml(a.aIf)}</code></td>
      <td>${U.escHtml(a.bName)}</td><td><code style="font-size:12px">${U.escHtml(a.bIf)}</code></td><td colspan="4" style="color:#f59e0b">${U.escHtml(a.reason)}（共有 MAC ${a.shared}，不判链路）</td></tr>`).join('');
    const tbl = result.tables.map(t => `<tr><td>${U.escHtml(t.name)}</td><td>${U.escHtml(t.host)}</td>
      <td style="text-align:right">${t.fdb.length}</td><td style="font-size:12px">${t.bridgeAddr ? U.escHtml(t.bridgeAddr.replace(/(..)(?=.)/g, '$1:')) : '—'}</td>
      <td style="text-align:right">${Object.keys(t.portIfIndex).length}</td>
      <td style="font-size:12px">${t.fdb.length ? (t.error ? '' : '正常') : '<span style="color:var(--danger)">' + U.escHtml(t.error || '无数据') + '</span>'}${t.truncated ? ' <span style="color:#f59e0b">（表已截断）</span>' : ''}</td></tr>`).join('');
    resEl.innerHTML = `
      <div class="comp-total">采集 ${result.tables.filter(t => t.fdb.length).length} 台（转发表合计 <b>${st.macs}</b> 条 MAC）· 比较 <b>${st.pairs}</b> 对设备 · 推断出 <b>${result.links.length}</b> 条链路 · 疑似（不判）<b>${result.ambiguous.length}</b> 条 · 耗时 ${result.ms} ms${failsText(result)}</div>
      ${result.links.length ? `<table class="nb-table"><tr><th>设备 A</th><th>端口 A</th><th>设备 B</th><th>端口 B</th><th>独占 MAC</th><th>共有 MAC</th><th>置信度</th><th>证据</th></tr>${rows}</table>` : '<div class="bk-empty">没有推断出链路：两台设备之间没有转发表交集，或交集 MAC 在双方的其他端口上也出现（共享网段不判链路）。</div>'}
      ${result.ambiguous.length ? `<div class="m-sub" style="margin:8px 0 2px">疑似但<b>不判</b>（歧义：多个端口并列最优或双方认定不一致，通常是共享网段/环路）</div>
        <table class="nb-table"><tr><th>设备 A</th><th>端口 A</th><th>设备 B</th><th>端口 B</th><th colspan="4">原因</th></tr>${amb}</table>` : ''}
      <div class="m-sub" style="margin-top:8px">采集明细</div>
      <table class="nb-table"><tr><th>设备</th><th>管理地址</th><th>转发表条数</th><th>桥 MAC</th><th>端口映射</th><th>状态</th></tr>${tbl}</table>
      <div class="m-sub" style="margin-top:8px">判据：独占交集 = 该批 MAC 在这两台设备上都只挂这一对端口；桥地址命中 = 双方各自在唯一端口上看到对方的桥 MAC（最强证据）。转发表是<b>学到的</b>，会随流量变化；合并进拓扑后以虚线与实测链路区分，建议核对后再据此施工。</div>`;
    csvBtn.disabled = !result.links.length;
    mergeBtn.disabled = !result.links.length;
  };
  const failsText = (r) => (r.fails && r.fails.length) ? ` · <span style="color:#f59e0b">失败 ${r.fails.length} 台：${U.escHtml(r.fails.join('、'))}</span>` : '';

  csvBtn.onclick = () => {
    if (!result) return;
    const rows = [['设备A', '端口A', '设备B', '端口B', '独占MAC', '共有MAC', '置信度', '证据', '备注']];
    for (const l of result.links) rows.push([l.aName, l.aIf, l.bName, l.bIf, String(l.unique), String(l.shared), l.confidence, (l.evidence || []).join('、'), l.note || '']);
    for (const a of (result.ambiguous || [])) rows.push([a.aName, a.aIf, a.bName, a.bIf, '', String(a.shared), '疑似（不判）', a.reason, '']);
    U.download('二层拓扑推断_' + U.fmtDate() + '.csv', new Blob([U.buildCSV(rows)], { type: 'text/csv;charset=utf-8' }));
    toast('已导出推断结果 CSV（' + result.links.length + ' 条链路，' + (result.ambiguous || []).length + ' 条疑似）');
  };
  mergeBtn.onclick = () => {
    if (!result || !result.links.length) return;
    const exist = new Set(state.links.map(l => [l.a, l.b].sort().join('|')));
    const add = [];
    for (const l of result.links) {
      const k = [l.aId, l.bId].sort().join('|');
      if (exist.has(k)) continue;      // 已有这条链路（无论实测还是先前推断）：不重复添加
      exist.add(k);
      add.push(l);
    }
    if (!add.length) { toast('推断出的链路在拓扑里都已存在，无需合并'); return; }
    pushUndo();
    for (const l of L2.toGraphLinks(add, { uid: () => U.uid('l') })) state.links.push(l);
    renderer.setData(state.nodes, state.links, state.texts, state.regions);
    refreshAll();
    saveGraph();
    toast('已合并 ' + add.length + ' 条链路（标注为 SNMP 推断，画布上以虚线显示）' + (add.some(l => l.confidence === 'low') ? '；其中含低置信项，建议核对' : ''));
  };
  stopBtn.onclick = () => { stopFlag = true; toast('已请求停止：正在进行的采集完成后结束'); };
  goBtn.onclick = run;
  // 测试挂具：注入采集结果，直接验证推断与界面渲染（不依赖真实 SNMP 设备）
  ov.__l2inject = (tables) => { result = L2.inferLinks(tables); result.tables = tables; result.fails = []; result.ms = 0; renderResult(); return result; };
  globalThis.__l2Panel = ov;
  setTimeout(() => { if (document.body.contains(ov)) ov.querySelector('#l2Go').focus(); }, 250);
}

/* ================= 可用性报表（SLA） =================
 * 把监控在线探测的采样按区间汇总成可交付的可用率报表：可用率 / 中断次数 / 累计中断 / MTTR /
 * 最长单次中断。10 分钟明细桶保留 7 天（中断明细靠它切分），按天汇总保留 400 天（长期可用率口径），
 * 区间超出明细覆盖时如实降级并在界面上标注——验收材料里最忌讳看起来精确的假数字。 */
function slaFmtPct(v) { return (v == null || !isFinite(v)) ? '—' : ((v >= 99.995 ? '100' : v.toFixed(v >= 99 ? 2 : 1)) + '%'); }
function slaFmtDur(ms) {
  if (ms == null || !isFinite(ms)) return '—';
  const s = Math.round(ms / 1000);
  if (s < 60) return s + ' 秒';
  const m = Math.floor(s / 60), rs = s % 60;
  if (m < 60) return m + ' 分' + (rs ? ' ' + rs + ' 秒' : '');
  const h = Math.floor(m / 60), rm = m % 60;
  if (h < 24) return h + ' 时' + (rm ? ' ' + rm + ' 分' : '');
  return Math.floor(h / 24) + ' 天' + (h % 24 ? ' ' + (h % 24) + ' 时' : '');
}
function slaRowsForExport(rep) {
  const head = ['设备', '管理地址', '可用率(%)', '在线采样', '离线采样', '中断次数', '累计中断', '平均恢复(MTTR)', '最长单次中断', '采样覆盖(%)', '数据来源'];
  const src = { detail: '10 分钟明细', 'detail-partial': '明细分段（未覆盖全区间）', daily: '按天汇总', none: '无采样' };
  const rows = [head];
  for (const r of rep.rows) {
    rows.push([
      r.name, r.host,
      r.uptimePct == null ? '' : Number(r.uptimePct.toFixed(3)),
      r.up, r.down,
      r.outages == null ? '（无明细）' : (r.outagePartial ? r.outages + '（仅部分区间）' : r.outages),
      r.downtimeMs == null ? '（无明细）' : slaFmtDur(r.downtimeMs),
      r.mttrMs == null ? '—' : slaFmtDur(r.mttrMs),
      r.longestMs == null ? '—' : slaFmtDur(r.longestMs),
      Number((r.coveragePct || 0).toFixed(1)),
      (src[r.source] || r.source) + (r.outagePartial && r.source === 'daily' ? ' + 中断明细分段' : '')
    ]);
  }
  rows.push(['合计', rep.summary.devices + ' 台', rep.summary.uptimePct == null ? '' : Number(rep.summary.uptimePct.toFixed(3)),
    rep.summary.up, rep.summary.down, rep.summary.outages, slaFmtDur(rep.summary.downtimeMs), '', '', '', '']);
  return rows;
}
/** 自包含、可直接打印为 PDF 的 HTML 报表（不引外网资源，符合项目 CSP 口径） */
function buildSlaHtml(rep, meta) {
  const esc = U.escHtml;
  const body = rep.rows.map(r => `<tr${r.meetsSla === false ? ' class="bad"' : ''}>
    <td>${esc(r.name)}</td><td>${esc(r.host)}</td>
    <td class="num"><b>${slaFmtPct(r.uptimePct)}</b></td>
    <td class="num">${r.up}</td><td class="num">${r.down}</td>
    <td class="num">${r.outages == null ? '（无明细）' : (r.outagePartial ? r.outages + ' *' : r.outages)}</td>
    <td class="num">${r.downtimeMs == null ? '（无明细）' : slaFmtDur(r.downtimeMs)}</td>
    <td class="num">${r.mttrMs == null ? '—' : slaFmtDur(r.mttrMs)}</td>
    <td class="num">${r.longestMs == null ? '—' : slaFmtDur(r.longestMs)}</td>
    <td class="num">${(r.coveragePct || 0).toFixed(1)}%</td></tr>`).join('');
  return `<!DOCTYPE html>
<html lang="zh-CN"><head><meta charset="utf-8"/><title>可用性（SLA）报表 ${esc(meta.rangeText)}</title>
<style>
 body{font:13px/1.6 "Microsoft YaHei",system-ui,sans-serif;color:#111;margin:28px}
 h1{font-size:19px;margin:0 0 4px} .meta{color:#555;font-size:12px;margin-bottom:14px}
 table{border-collapse:collapse;width:100%;font-size:12px}
 th,td{border:1px solid #bbb;padding:5px 7px;text-align:left} th{background:#f2f4f7}
 td.num{text-align:right;font-variant-numeric:tabular-nums}
 tr.bad td{background:#fff3f3} tr.bad td:nth-child(3){color:#c00;font-weight:600}
 tfoot td{background:#fafafa;font-weight:600}
 .note{color:#666;font-size:11.5px;margin-top:12px;line-height:1.7}
</style></head><body>
<h1>网络可用性（SLA）报表</h1>
<div class="meta">统计区间：${esc(meta.rangeText)}（${esc(meta.fromText)} ~ ${esc(meta.toText)}）　目标线：${meta.minUptime}%　生成时间：${esc(meta.genText)}　工具：${esc(meta.appVersion)}</div>
<table><thead><tr><th>设备</th><th>管理地址</th><th>可用率</th><th>在线采样</th><th>离线采样</th><th>中断次数</th><th>累计中断</th><th>平均恢复</th><th>最长中断</th><th>采样覆盖</th></tr></thead>
<tbody>${body || '<tr><td colspan="10">区间内没有采样数据</td></tr>'}</tbody>
<tfoot><tr><td>合计</td><td>${rep.summary.devices} 台（有采样 ${rep.summary.sampled} 台）</td><td class="num">${slaFmtPct(rep.summary.uptimePct)}</td><td class="num">${rep.summary.up}</td><td class="num">${rep.summary.down}</td><td class="num">${rep.summary.outages}</td><td class="num">${slaFmtDur(rep.summary.downtimeMs)}</td><td colspan="3"></td></tr></tfoot></table>
<div class="note">口径说明：可用率 = 在线采样桶 ÷ 有效采样桶（按 10 分钟桶计数，非秒级探针统计）；中断时长 = 连续离线桶数 × 桶宽，最后一次中断按「至今」截断；同一桶内先失败后恢复只记该桶最后一次结果（桶内闪断不可见，这是探针采样粒度的固有限制）。${rep.summary.detailLimited ? '<br><b>注意：</b>本区间超出 10 分钟明细保留范围，可用率来自按天汇总。' : ''}${rep.summary.outageLimited ? '<br><b>注意：</b>标 * 的中断明细仅覆盖 10 分钟明细保留期内的部分（约近 ' + rep.detailKeepDays + ' 天），不等同于整段区间。' : ''}</div>
</body></html>`;
}
/* ================= 巡检报告（一键生成：监控状态 + 可用性 + 备份 + 机柜 + 事件 → 可打印 HTML） ================= */
function openInspectionReport() {
  const root = $('#modalRoot');
  const ov = document.createElement('div');
  ov.className = 'overlay';
  ov.innerHTML = `
    <div class="modal" role="dialog" style="width:1000px;height:86vh;display:flex;flex-direction:column">
      <h3>巡检报告（一键生成）</h3>
      <div class="m-sub">汇总拓扑概况、设备监控状态、近 7 天可用性、配置备份概况、机柜占用与最近事件，生成<b>自包含、可打印</b>的 HTML 报告。全部数据取自本机，不发往任何服务器。</div>
      <div id="irBody" style="flex:1;overflow:auto;border-top:1px solid var(--border);padding-top:8px"><div class="bk-empty">正在收集数据…</div></div>
      <div class="m-actions">
        <button type="button" class="tb" id="irPrint" disabled title="用系统打印机打印或另存为 PDF">打印…</button>
        <button type="button" class="tb primary" id="irDownload" disabled>下载报告 HTML</button>
        <span style="flex:1"></span>
        <button type="button" class="tb" data-act="close">关闭</button>
      </div>
    </div>`;
  root.appendChild(ov);
  ov.tabIndex = -1; ov.focus();
  const close = () => ov.remove();
  ov.addEventListener('pointerdown', (e) => { if (e.target === ov) close(); });
  ov.addEventListener('keydown', (e) => { if (e.key === 'Escape') { e.stopPropagation(); close(); } });
  ov.querySelector('[data-act=close]').onclick = close;
  const bodyEl = ov.querySelector('#irBody');
  const downloadBtn = ov.querySelector('#irDownload'), printBtn = ov.querySelector('#irPrint');
  let html = '';

  const fmtTs = (t) => U.fmtDateTime(new Date(t));
  (async () => {
    // 并行收集（各桥独立，单个失败不影响其余章节——报告按降级文案如实呈现）
    const [ovw, sla, bks] = await Promise.allSettled([
      window.topoMonitor ? window.topoMonitor.overview() : Promise.resolve(null),
      window.topoMonitor && window.topoMonitor.sla ? window.topoMonitor.sla({ range: 'last7' }) : Promise.resolve(null),
      window.topoConfigBackup && window.topoConfigBackup.hosts ? window.topoConfigBackup.hosts() : Promise.resolve(null)
    ]);
    const o = ovw.status === 'fulfilled' ? ovw.value : null;
    const jobs = (o && o.ok && Array.isArray(o.jobs)) ? o.jobs : [];
    const slaRep = (sla.status === 'fulfilled' && sla.value && sla.value.ok) ? sla.value : null;
    const bakItems = (bks.status === 'fulfilled' && bks.value && bks.value.ok) ? (bks.value.items || []) : [];
    const report = U.buildInspectionReport({
      genAt: Date.now(),
      appVersion: U.APP_VERSION,
      project: 'NetTopo 拓扑工程',
      sheets: state.sheets.length,
      topo: { nodes: state.nodes.length, links: state.links.length },
      monitor: o && o.ok ? {
        total: jobs.length,
        online: jobs.filter(j => j.probeOk !== false && j.state === 'monitoring').length,
        offline: jobs.filter(j => j.probeOk === false).length,
        alerting: jobs.filter(j => !!j.alert).length,
        linksDown: (o.links || []).filter(l => l.state === 'down').length,
        unacked: o.unacked || 0,
        jobs: jobs.map(j => ({
          name: j.name || j.deviceId, host: j.host, state: j.state, probeOk: j.probeOk, alert: !!j.alert,
          cpu: j.lastPerf ? j.lastPerf.cpu : null, mem: j.lastPerf ? j.lastPerf.mem : null,
          temp: j.lastPerf ? j.lastPerf.temp : null, fanMin: j.lastPerf ? j.lastPerf.fanMin : null, watts: j.lastPerf ? j.lastPerf.watts : null,
          backupAt: j.backup && j.backup.at ? j.backup.at : null
        }))
      } : null,
      sla: slaRep ? {
        summaryText: slaRep.summaryText, devices: slaRep.summary && slaRep.summary.devices, sampled: slaRep.summary && slaRep.summary.sampled,
        rows: (slaRep.rows || []).map(r => ({ name: r.name, host: r.host, uptimePct: r.uptimePct, outages: r.outages, downtimeMs: r.downtimeMs }))
      } : null,
      backups: bks.status === 'fulfilled' ? { items: bakItems.map(b => ({ device: b.device, host: b.host, count: b.count, lastAt: b.lastAt })) } : null,
      racks: (() => {
        const rv = U.buildRackView(state.nodes, { rackField: 'rack', uField: 'uPos' });
        return rv.racks.length || rv.unplaced.length ? {
          racks: rv.racks.map(r => ({ name: r.name, uHeight: r.uHeight, used: r.used, free: r.free, devices: r.devices, occupancy: r.occupancy })),
          unplaced: rv.unplaced.map(n => n.name), conflicts: rv.conflicts
        } : null;
      })(),
      events: (o && o.ok && Array.isArray(o.events)) ? o.events.slice(0, 20).map(e => ({ ts: e.ts, name: e.name || e.deviceId, type: e.type, level: e.level, detail: e.detail })) : []
    });
    html = report.html;
    // 预览注入 css + cssDark：cssDark 以 html[data-theme=dark] 前缀限定，暗色主题下报告渲染暗色版
    // （主题切换即时生效）；下载/打印用的是不含 cssDark 的独立 HTML，保持浅色纸面交付口径。
    // 全部规则作用域化（.ir-doc/.ir-wrap），注入不波及主界面
    bodyEl.innerHTML = '<style>' + report.css + '\n' + report.cssDark + '</style><div class="ir-doc" style="box-shadow:var(--shadow-sm)">' + report.body + '</div>';
    downloadBtn.disabled = false;
    printBtn.disabled = false;
  })().catch(() => { bodyEl.innerHTML = '<div class="bk-empty">数据收集失败：' + U.escHtml('请重试') + '</div>'; });

  downloadBtn.onclick = () => {
    if (!html) return;
    U.download('巡检报告_' + U.fmtDate() + '.html', new Blob([html], { type: 'text/html;charset=utf-8' }));
    toast('已导出巡检报告 HTML（自包含，可直接打开打印为 PDF）');
  };
  // 打印：把报告写入隐藏 iframe 后调 print——报告无脚本、CSP 同源安全（不走 window.open）
  printBtn.onclick = () => {
    if (!html) return;
    const old = document.getElementById('irPrintFrame');
    if (old) old.remove();
    const f = document.createElement('iframe');
    f.id = 'irPrintFrame';
    f.style.cssText = 'position:fixed;right:0;bottom:0;width:0;height:0;border:0;visibility:hidden';
    document.body.appendChild(f);
    f.onload = () => { try { f.contentWindow.print(); } catch (e) { /* 用户可改用下载后打印 */ } };
    f.srcdoc = html;
  };
}

/* ================= 运维工作台（今日待办） =================
 * 功能入口已经很深（监控 ▾ 分组 ▸ 功能），值班的人每天先要自己想「今天该看什么」。
 * 这里把跨模块的待办聚到一屏：离线 / 告警 / 链路中断 / 未确认事件 / 证书与维保到期 / 备份异常。
 * 数据全部来自现有主进程接口（monitor:overview），不新增采集；每一项都能一键定位或确认。 */
function openWorkbench() {
  if (!(window.topoMonitor && window.topoMonitor.overview)) { toast('运维工作台需要桌面版（Electron）环境'); return; }
  const ov = document.createElement('div');
  ov.className = 'overlay';
  ov.innerHTML =
    '<div class="modal wb-dialog" role="dialog" style="width:1060px;height:86vh;display:flex;flex-direction:column">' +
      '<h3>运维工作台（今日待办）</h3>' +
      '<div class="m-sub">把离线、告警、链路中断、未确认事件、证书/维保到期与备份异常聚到一屏。点击条目可直接定位设备或确认事件；数据取自本机，不联网。</div>' +
      '<div id="wbCards" class="wb-cards"></div>' +
      '<div class="cs-bar">' +
        '<select id="wbFilter"><option value="all">全部待办</option><option value="urgent">仅紧急 / 严重</option><option value="offline">设备离线</option><option value="alert">告警中</option><option value="link">链路中断 / 无法判定</option><option value="ack">未确认事件</option><option value="expire">证书 / 维保到期</option><option value="backup">备份异常</option></select>' +
        '<span id="wbInfo" class="m-sub" style="margin:0;flex:1"></span>' +
        '<button type="button" class="tb" id="wbRefresh">刷新</button>' +
      '</div>' +
      '<div id="wbBody" class="cs-body"><div class="bk-empty">加载中…</div></div>' +
      '<div class="m-actions"><span class="m-sub" style="margin:0;flex:1">口径：维保到期取自设备自定义字段；备份超过 7 天未更新视为陈旧；证书剩余天数取自 HTTPS 探测。</span><button type="button" class="tb" data-act="close">关闭</button></div>' +
    '</div>';
  $('#modalRoot').appendChild(ov);
  ov.tabIndex = -1; ov.focus();
  const close = () => { clearInterval(timer); ov.remove(); };
  ov.addEventListener('pointerdown', (e) => { if (e.target === ov) close(); });
  ov.addEventListener('keydown', (e) => { if (e.key === 'Escape') { e.stopPropagation(); close(); } });
  ov.querySelector('[data-act=close]').onclick = close;
  const cardsEl = ov.querySelector('#wbCards'), bodyEl = ov.querySelector('#wbBody');
  const infoEl = ov.querySelector('#wbInfo'), filterEl = ov.querySelector('#wbFilter');
  let items = [], filter = 'all';
  const SEV = { emergency: 0, critical: 1, warning: 2, info: 3 };
  const SEV_NAME = ['紧急', '严重', '警告', '提示'];
  const catLabel = { offline: '离线', alert: '告警', link: '链路', event: '事件', cert: '证书', warranty: '维保', backup: '备份' };
  const EVENT_CN = {
    offline: '设备离线', recovery: '设备恢复', alert: '关键字告警', 'alert-clear': '告警解除',
    backup: '配置备份', 'backup-change': '配置有变化', 'backup-error': '备份失败', compliance: '合规违规',
    'if-down': '接口离线', 'if-up': '接口恢复', 'if-error': '接口错包', 'if-error-clear': '错包恢复', reboot: '设备重启',
    metric: '指标告警', 'metric-clear': '指标恢复', 'http-fail': 'HTTP 失败', 'http-ok': 'HTTP 恢复', cert: '证书告警', 'cert-clear': '证书恢复',
    trap: 'SNMP Trap', 'syslog-alert': 'Syslog 告警', deploy: '配置下发', 'deploy-error': '下发失败', proto: '三层邻居', 'proto-clear': '三层邻居恢复',
    'link-down': '链路中断', 'link-up': '链路恢复'
  };

  const nodeOf = (deviceId) => state.nodes.find(n => n.id === deviceId) || null;
  const parseDate = (s) => {
    const parts = String(s == null ? '' : s).trim().split(/[-/.]/);
    if (parts.length !== 3) return NaN;
    const y = Number(parts[0]), m = Number(parts[1]), d = Number(parts[2]);
    if (!(y >= 1900 && y <= 2200 && m >= 1 && m <= 12 && d >= 1 && d <= 31)) return NaN;
    const t = new Date(y, m - 1, d).getTime();
    return Number.isFinite(t) ? t : NaN;
  };
  const daysLeft = (ts) => {
    const today = new Date();
    const t0 = new Date(today.getFullYear(), today.getMonth(), today.getDate()).getTime();
    return Math.round((ts - t0) / 86400000);
  };

  const collect = async () => {
    let ov2 = null;
    try { ov2 = await window.topoMonitor.overview(); } catch (e) { ov2 = null; }
    if (!ov2 || !ov2.ok) { bodyEl.innerHTML = '<div class="bk-empty">加载失败：' + U.escHtml((ov2 && ov2.error) || '主进程无响应') + '</div>'; return; }
    const jobs = Array.isArray(ov2.jobs) ? ov2.jobs : [];
    const links = Array.isArray(ov2.links) ? ov2.links : [];
    const events = Array.isArray(ov2.events) ? ov2.events : [];
    const backups = Array.isArray(ov2.backups) ? ov2.backups : [];
    const out = [];
    const offlineKeys = new Set(), alertKeys = new Set(), downKeys = new Set();
    const now = Date.now();

    // 1. 离线 / 告警（同一台设备离线时不再重复报「告警中」）
    for (const j of jobs) {
      const nm = j.name || j.deviceId || j.host;
      if (j.probeOk === false) {
        offlineKeys.add(j.key);
        out.push({ cat: 'offline', sev: 0, title: nm + ' 离线', sub: (j.host || '') + ' · 探测失败' + (j.probeFailSince ? '，自 ' + U.fmtDateTime(new Date(j.probeFailSince)) + ' 起' : ''), ts: j.probeFailSince || now, act: { kind: 'node', deviceId: j.deviceId } });
      }
      if (j.alert) {
        alertKeys.add(j.key);
        if (j.probeOk !== false) out.push({ cat: 'alert', sev: 1, title: nm + ' 告警中', sub: (j.host || '') + ' · 命中关键字：' + String(j.alert).slice(0, 120), ts: now, act: { kind: 'node', deviceId: j.deviceId } });
      }
    }

    // 2. 链路监测：中断优先；未知（无法判定）单独提示，不冒充中断
    for (const l of links) {
      if (l.state === 'down') {
        downKeys.add(l.key);
        const broken = l.brokenFrom || l.brokenTarget
          ? '断点：' + (l.brokenFrom || '?') + ' → ' + (l.brokenTarget || '?')
          : (l.lastError || '探测中断');
        out.push({ cat: 'link', sev: 1, title: '链路中断：' + (l.name || l.key), sub: broken, ts: l.lastProbeAt || now, act: { kind: 'link', key: l.key } });
      } else if (l.state === 'unknown' && l.baselined && l.lastError) {
        out.push({ cat: 'link', sev: 2, title: '链路无法判定：' + (l.name || l.key), sub: l.lastError, ts: l.lastProbeAt || now, act: { kind: 'link', key: l.key } });
      }
    }

    // 3. 未确认事件（已由离线/告警/链路条目表达的跳过，避免同一件事重复出现）
    for (const e of events) {
      if (!e || e.ackAt) continue;
      if (e.type === 'offline' && offlineKeys.has(e.key)) continue;
      if (e.type === 'alert' && alertKeys.has(e.key)) continue;
      if (e.type === 'link-down' && downKeys.has(e.key)) continue;
      if (e.type === 'link-up') continue;
      out.push({
        cat: 'event', sev: SEV[e.level] == null ? 2 : SEV[e.level],
        title: (e.name || e.deviceId || e.host || '设备') + ' · ' + (EVENT_CN[e.type] || e.type || '事件'),
        sub: String(e.detail || '').slice(0, 160), ts: e.ts, ackTs: e.ts,
        act: { kind: 'event', ts: e.ts, deviceId: e.deviceId }
      });
    }

    // 4. 证书 / 维保到期
    for (const j of jobs) {
      if (j.certDays == null) continue;
      const d = Number(j.certDays);
      if (!Number.isFinite(d) || d > 30) continue;
      out.push({ cat: 'cert', sev: d <= 7 ? 1 : 2, title: (j.name || j.deviceId) + ' 证书即将到期', sub: (j.host || '') + ' · 剩余 ' + d + ' 天', ts: now, act: { kind: 'node', deviceId: j.deviceId } });
    }
    const fields = (typeof U.deviceFields === 'function') ? U.deviceFields() : [];
    const wf = fields.find(f => f.key === 'warranty') || fields.find(f => String(f.label || '').indexOf('维保') >= 0);
    if (wf) {
      const wlist = [];
      for (const n of state.nodes) {
        const raw = U.getNodeField(n, wf.key);
        if (!raw) continue;
        const ts = parseDate(raw);
        if (!Number.isFinite(ts)) continue;
        const d = daysLeft(ts);
        if (d > 60) continue;
        wlist.push({ n, ts, d });
      }
      wlist.sort((a, b) => a.d - b.d);
      for (const w of wlist.slice(0, 50)) {
        out.push({ cat: 'warranty', sev: w.d < 0 ? 1 : (w.d <= 30 ? 2 : 3), title: w.n.name + ' 维保' + (w.d < 0 ? '已过期' : '即将到期'), sub: '到期 ' + U.fmtDateTime(new Date(w.ts)).slice(0, 10) + ' · ' + (w.d < 0 ? '已过期 ' + (-w.d) + ' 天' : '还有 ' + w.d + ' 天'), ts: w.ts, act: { kind: 'nodeid', id: w.n.id } });
      }
    }

    // 5. 备份：失败优先，其次尚未产生 / 超过 7 天未更新（按管理地址匹配，兼容目录名清洗）
    const backupByHost = new Map();
    for (const b of backups) if (b && b.host) backupByHost.set(b.host, b);
    const seenHost = new Set();
    for (const j of jobs) {
      if (!j.backupEnabled || !j.host || seenHost.has(j.host)) continue;
      seenHost.add(j.host);
      const nm = j.name || j.deviceId || j.host;
      if (j.backup && j.backup.error) {
        out.push({ cat: 'backup', sev: 2, title: nm + ' 配置备份失败', sub: String(j.backup.error).slice(0, 160), ts: (j.backup && j.backup.at) || now, act: { kind: 'backup', device: nm } });
        continue;
      }
      const b = backupByHost.get(j.host);
      if (!b || !b.lastAt) {
        out.push({ cat: 'backup', sev: 2, title: nm + ' 尚未产生配置备份', sub: (j.host || '') + ' · 已开启自动备份，但备份库里还没有记录', ts: now, act: { kind: 'backup', device: nm } });
      } else if (now - b.lastAt > 7 * 86400000) {
        out.push({ cat: 'backup', sev: 2, title: nm + ' 配置备份已陈旧', sub: '最近一份 ' + U.fmtDateTime(new Date(b.lastAt)) + '（超过 7 天）', ts: b.lastAt, act: { kind: 'backup', device: nm } });
      }
    }

    items = out.sort((a, b) => (a.sev - b.sev) || (b.ts - a.ts));
    render(ov2);
  };

  const card = (label, n, cls, act) => '<div class="wb-card ' + (cls || '') + '" data-act="' + (act || '') + '"><b>' + n + '</b><span>' + label + '</span></div>';

  const render = (ov2) => {
    const counts = { offline: 0, alert: 0, link: 0, event: 0, cert: 0, warranty: 0, backup: 0 };
    for (const it of items) counts[it.cat] = (counts[it.cat] || 0) + 1;
    cardsEl.innerHTML = card('设备离线', counts.offline, counts.offline ? 'bad' : '', 'offline') +
      card('告警中', counts.alert, counts.alert ? 'warn' : '', 'alert') +
      card('链路中断', counts.link, counts.link ? 'bad' : '', 'link') +
      card('未确认事件', counts.event, counts.event ? 'warn' : '', 'event') +
      card('30 天内到期', counts.cert + counts.warranty, (counts.cert + counts.warranty) ? 'warn' : '', 'expire') +
      card('备份异常', counts.backup, counts.backup ? 'warn' : '', 'backup');
    cardsEl.querySelectorAll('.wb-card').forEach(el => { el.onclick = () => { filter = el.dataset.act; filterEl.value = filter; applyFilter(ov2); }; });
    const unacked = (ov2 && ov2.unacked) || 0;
    infoEl.textContent = '共 ' + items.length + ' 项待办；未确认事件 ' + unacked + ' 条；监控任务 ' + ((ov2 && ov2.jobs) ? ov2.jobs.length : 0) + ' 个。' + (items.length ? '' : '当前没有需要处理的事项。');
    applyFilter(ov2);
  };

  const applyFilter = (ov2) => {
    let list = items;
    if (filter === 'urgent') list = items.filter(i => i.sev <= 1);
    else if (filter === 'ops') list = items.filter(i => i.cat === 'offline' || i.cat === 'alert' || i.cat === 'link');
    else if (filter === 'expire') list = items.filter(i => i.cat === 'cert' || i.cat === 'warranty');
    else if (filter === 'backup') list = items.filter(i => i.cat === 'backup');
    else if (filter === 'ack') list = items.filter(i => i.cat === 'event');
    else if (catLabel[filter]) list = items.filter(i => i.cat === filter);
    if (!list.length) {
      bodyEl.innerHTML = '<div class="bk-empty">' + (items.length ? '该分类下没有待办。' : '当前没有需要处理的事项：设备在线、链路正常、没有未确认事件。') + '</div>';
      return;
    }
    bodyEl.innerHTML = list.map((it, i) => {
      const btn = it.ackTs ? '<button type="button" class="tb wb-ack" data-i="' + i + '">确认</button>' : '<button type="button" class="tb wb-go" data-i="' + i + '">' + (it.act.kind === 'event' ? '查看' : '定位') + '</button>';
      return '<div class="wb-item wb-sev' + it.sev + '" data-i="' + i + '">' +
        '<span class="wb-flag">' + SEV_NAME[it.sev] + '</span>' +
        '<div class="wb-main"><b>' + U.escHtml(it.title) + '</b><div class="wb-sub">' + U.escHtml(it.sub) + '</div></div>' +
        '<span class="wb-time">' + U.escHtml(U.fmtDateTime(new Date(it.ts))) + '</span>' + btn + '</div>';
    }).join('');
    bodyEl.querySelectorAll('.wb-go').forEach(btn => { btn.onclick = (e) => { e.stopPropagation(); runAct(list[Number(btn.dataset.i)]); }; });
    bodyEl.querySelectorAll('.wb-ack').forEach(btn => { btn.onclick = (e) => { e.stopPropagation(); ack(list[Number(btn.dataset.i)]); }; });
    bodyEl.querySelectorAll('.wb-item').forEach(el => { el.onclick = () => runAct(list[Number(el.dataset.i)]); });
  };

  const locateNodeId = (id, extra) => {
    const n = state.nodes.find(x => x.id === id);
    close();
    if (!n) { toast('该设备不在当前拓扑中（可能已删除或换页）'); return; }
    state.sel = { kind: 'node', id };
    try { renderer.update(); } catch (e) { /* ignore */ }
    focusNodeIds([id]);
    if (extra === 'monitor') openMonitorConfig(id);
  };

  const runAct = (it) => {
    if (!it || !it.act) return;
    const a = it.act;
    if (a.kind === 'nodeid') { locateNodeId(a.id); return; }
    if (a.kind === 'node') { const n = nodeOf(a.deviceId); if (n) locateNodeId(n.id, a.extra); else { close(); toast('该设备不在当前拓扑中'); } return; }
    if (a.kind === 'event') { ack(it); return; }
    if (a.kind === 'link') { close(); openLinkMonitor(); return; }
    if (a.kind === 'backup') { close(); openConfigBackups(a.device || ''); return; }
  };

  const ack = async (it) => {
    if (!it || !it.ackTs) return;
    let r = null;
    try { r = await window.topoMonitor.eventAck({ ts: it.ackTs }); } catch (e) { r = null; }
    if (r && r.ok) { toast('已确认该事件'); await collect(); }
    else toast('确认失败：' + ((r && r.error) || '事件可能已被时间线淘汰'));
  };

  filterEl.onchange = () => { filter = filterEl.value; applyFilter(); };
  ov.querySelector('#wbRefresh').onclick = () => { bodyEl.innerHTML = '<div class="bk-empty">刷新中…</div>'; collect(); };
  const timer = setInterval(() => { if (!document.body.contains(ov)) { clearInterval(timer); return; } collect(); }, 60000);
  collect();
}

/* ================= 规划核对（规划 vs 配置实网） =================
 * 对标记为「规划中」的设备/链路，逐项比对最近一份配置备份：接口是否存在、IP / access VLAN / 模式是否一致。
 * 没有配置备份的一侧如实标「无法核对」，不因为查不到就判通过。 */
async function openPlanCheck() {
  const PLG = window.TopoPortLedger;
  if (!PLG) { toast('规划核对组件未加载'); return; }
  if (!(window.topoConfigBackup && window.topoConfigBackup.list)) { toast('规划核对需要桌面版（Electron）环境'); return; }
  const nameOf = (id) => (state.nodes.find(n => n.id === id) || {}).name || '';
  const planNodes = state.nodes.filter(n => n.plan).map(n => ({ id: n.id, name: n.name, mgmt: U.nodeMgmts(n)[0] || '' }));
  const planLinks = state.links.filter(l => l.plan).map(l => ({
    id: l.id, aDevice: nameOf(l.a), aIf: l.aIf, aIp: l.aIp, aVlan: l.aVlan, aMode: l.aVlanMode,
    bDevice: nameOf(l.b), bIf: l.bIf, bIp: l.bIp, bVlan: l.bVlan, bMode: l.bVlanMode
  }));
  if (!planNodes.length && !planLinks.length) { toast('还没有规划项：右键设备/连线选「标记为规划中」后再核对'); return; }
  const ov = document.createElement('div');
  ov.className = 'overlay';
  ov.innerHTML =
    '<div class="modal" role="dialog" style="width:1080px;height:84vh;display:flex;flex-direction:column">' +
      '<h3>规划核对（规划 vs 配置实网）</h3>' +
      '<div class="m-sub">对「规划中」的设备与链路，读取最近一份配置备份并比对接口 / IP / access VLAN / 模式。没有配置备份的一侧标「无法核对」，不判通过。</div>' +
      '<div id="pcInfo" class="bk-diffinfo" style="margin:6px 0">采集中…</div>' +
      '<div id="pcBody" class="cs-body"><div class="bk-empty">采集中…</div></div>' +
      '<div class="m-actions"><button type="button" class="tb" id="pcCsv" disabled>导出核对结果 CSV</button><span style="flex:1"></span><button type="button" class="tb" data-act="close">关闭</button></div>' +
    '</div>';
  $('#modalRoot').appendChild(ov);
  ov.tabIndex = -1; ov.focus();
  const close = () => ov.remove();
  ov.addEventListener('pointerdown', (e) => { if (e.target === ov) close(); });
  ov.addEventListener('keydown', (e) => { if (e.key === 'Escape') { e.stopPropagation(); close(); } });
  ov.querySelector('[data-act=close]').onclick = close;
  const infoEl = ov.querySelector('#pcInfo'), bodyEl = ov.querySelector('#pcBody'), csvBtn = ov.querySelector('#pcCsv');

  let bks = [];
  try { const r = await window.topoConfigBackup.hosts(); bks = (r && r.ok && Array.isArray(r.items)) ? r.items : []; } catch (e) { bks = []; }
  const need = new Set();
  for (const n of planNodes) need.add(n.name);
  for (const l of planLinks) { need.add(l.aDevice); need.add(l.bDevice); }
  const devices = [];
  const missing = [];
  for (const name of [...need]) {
    if (!name) continue;
    const node = state.nodes.find(n => n.name === name);
    const mgmt = node ? (U.nodeMgmts(node)[0] || '') : '';
    const bh = bks.find(x => x.device === name && (!mgmt || x.host === mgmt)) || bks.find(x => x.device === name);
    if (!bh || !bh.count) { missing.push(name); continue; }
    try {
      const list = await window.topoConfigBackup.list(bh.device, bh.host);
      const items = (list && list.ok && Array.isArray(list.items)) ? list.items.slice().sort((a, b) => b.time - a.time) : [];
      if (!items.length) { missing.push(name); continue; }
      const rd = await window.topoConfigBackup.read(bh.device, bh.host, items[0].name);
      if (!rd || !rd.ok) { missing.push(name); continue; }
      const parsed = PLG.parseConfig(rd.content, node ? node.vendor : '');
      devices.push({ name, text: rd.content, interfaces: parsed.interfaces, vlans: parsed.vlans });
    } catch (e) { missing.push(name); }
  }
  const chk = PLG.checkPlan({ nodes: planNodes, links: planLinks }, devices);
  const issues = chk.issues || [];
  infoEl.textContent = '规划项：设备 ' + planNodes.length + ' 台、链路 ' + planLinks.length + ' 条；有配置备份 ' + devices.length + ' 台' + (missing.length ? '，无配置 ' + missing.length + ' 台（' + missing.slice(0, 6).join('、') + (missing.length > 6 ? '…' : '') + '）' : '')
    + '；核对问题 ' + issues.length + ' 条（接口缺失 ' + chk.summary.missing + '、值不一致 ' + chk.summary.mismatch + '、无法核对 ' + chk.summary.noConfig + '）。';
  if (!issues.length) {
    bodyEl.innerHTML = '<div class="bk-empty">规划项与配置事实一致（在可核对的范围内）。</div>';
  } else {
    const kindName = { 'no-config': '无配置（无法核对）', 'mgmt-missing': '管理地址未见', 'if-missing': '接口不存在', 'ip-mismatch': 'IP 不一致', 'vlan-mismatch': 'VLAN 不一致', 'mode-mismatch': '模式不一致' };
    bodyEl.innerHTML = '<table class="nb-table"><tr><th>结论</th><th>设备</th><th>接口</th><th>详情</th><th></th></tr>' +
      issues.map((it, i) => '<tr><td' + (it.kind === 'no-config' || it.kind === 'if-missing' || it.kind === 'ip-mismatch' || it.kind === 'vlan-mismatch' ? ' style="color:#dc2626"' : '') + '>' + U.escHtml(kindName[it.kind] || it.kind) + '</td><td>' + U.escHtml(it.device || '') + '</td><td>' + U.escHtml(it.ifName || '') + '</td><td>' + U.escHtml(it.detail) + '</td><td><button type="button" class="tb pc-loc" data-i="' + i + '">定位</button></td></tr>').join('') + '</table>';
    bodyEl.querySelectorAll('.pc-loc').forEach(btn => {
      btn.onclick = () => {
        const it = issues[Number(btn.dataset.i)];
        close();
        if (it && it.linkId) {
          const l = state.links.find(x => x.id === it.linkId);
          if (l) { state.sel = { kind: 'link', id: l.id }; focusNodeIds([l.a, l.b]); try { renderer.update(); } catch (e) { /* ignore */ } return; }
        }
        const n = state.nodes.find(x => x.name === (it && it.device));
        if (n) focusNodeIds([n.id]);
      };
    });
  }
  csvBtn.disabled = !issues.length;
  csvBtn.onclick = () => {
    const out = [['结论', '设备', '接口', '详情']];
    for (const it of issues) out.push([it.kind, it.device || '', it.ifName || '', it.detail]);
    U.download('规划核对_' + U.fmtDate() + '.csv', new Blob([U.buildCSV(out)], { type: 'text/csv;charset=utf-8' }));
    toast('已导出规划核对 CSV');
  };
}

/* ================= 端口与线缆台账 / VLAN 一致性 =================
 * 把三份数据合到一张端口表：配置备份（描述 / 模式 / VLAN / IP / shutdown）、SNMP ifTable 最新采样
 * （up/down、速率、错包）、拓扑连线（对端设备与接口）。VLAN 检查交给 js/port-ledger.js 的纯逻辑。
 * 配置缺失的设备仍从 SNMP/拓扑出端口，来源列如实标注「无配置」。 */
async function openPortLedger() {
  if (!(window.topoConfigBackup && window.topoConfigBackup.list)) { toast('端口台账需要桌面版（Electron）环境'); return; }
  const PL_GLOBAL = window.TopoPortLedger;
  if (!PL_GLOBAL) { toast('端口台账组件未加载'); return; }
  const ov = document.createElement('div');
  ov.className = 'overlay';
  ov.innerHTML =
    '<div class="modal" role="dialog" style="width:1160px;height:88vh;display:flex;flex-direction:column">' +
      '<h3>端口与线缆台账</h3>' +
      '<div class="m-sub">合并配置备份、SNMP 接口采样与拓扑连线：端口模式 / VLAN / IP / 描述 / 状态 / 速率 / 错包 / 对端，并检查 trunk 放行不一致、access VLAN 未创建等问题。数据全部取自本机。</div>' +
      '<div class="cs-bar">' +
        '<select id="plDev"><option value="">全部设备</option></select>' +
        '<input id="plFilter" type="text" placeholder="过滤设备 / 接口 / 描述 / 对端" style="flex:1;min-width:200px"/>' +
        '<button type="button" class="tb primary" id="plLoad">刷新</button>' +
        '<button type="button" class="tb" id="plCsv" disabled>导出台账 CSV</button>' +
        '<button type="button" class="tb" id="plIssuesCsv" disabled>导出 VLAN 问题 CSV</button>' +
      '</div>' +
      '<div id="plInfo" class="bk-diffinfo" style="margin:6px 0"></div>' +
      '<div id="plBody" class="cs-body"><div class="bk-empty">点「刷新」开始采集。</div></div>' +
      '<div class="m-actions"><span class="m-sub" style="margin:0;flex:1">口径：配置取每台设备最近一份备份；状态/速率取监控任务最近一次 SNMP 采样；无配置/无采样时对应列显示 —。</span><button type="button" class="tb" data-act="close">关闭</button></div>' +
    '</div>';
  $('#modalRoot').appendChild(ov);
  ov.tabIndex = -1; ov.focus();
  const close = () => ov.remove();
  ov.addEventListener('pointerdown', (e) => { if (e.target === ov) close(); });
  ov.addEventListener('keydown', (e) => { if (e.key === 'Escape') { e.stopPropagation(); close(); } });
  ov.querySelector('[data-act=close]').onclick = close;
  const devEl = ov.querySelector('#plDev'), filterEl = ov.querySelector('#plFilter');
  const infoEl = ov.querySelector('#plInfo'), bodyEl = ov.querySelector('#plBody');
  const csvBtn = ov.querySelector('#plCsv'), issCsvBtn = ov.querySelector('#plIssuesCsv');
  let rows = [], issues = [], shown = [], busy = false;
  const byId = new Map(state.nodes.map(n => [n.id, n]));

  const collect = async () => {
    if (busy) return;
    busy = true;
    bodyEl.innerHTML = '<div class="bk-empty">采集中…（读取配置备份与 SNMP 最近采样）</div>';
    infoEl.textContent = '';
    let bks = [], mon = null;
    try { bks = await window.topoConfigBackup.hosts(); } catch (e) { bks = []; }
    try { mon = await window.topoMonitor.status(); } catch (e) { mon = null; }
    const backupHosts = (bks && bks.ok && Array.isArray(bks.items)) ? bks.items : [];
    const jobs = (mon && mon.ok && Array.isArray(mon.items)) ? mon.items : [];
    const nodes = state.nodes.filter(n => U.nodeMgmts(n).length || normalizeMonitorHosts(state.monitorCfg[n.id]).length).slice(0, 30);
    rows = [];
    const devicesWithCfg = [];
    let skippedCfg = 0;
    for (const n of nodes) {
      const cred = monitorCredOf(n.id);
      const mgmt = (cred && cred.host) || U.nodeMgmts(n)[0] || '';
      // 备份库目录名就是设备名：优先按「设备名 + 管理地址」精确匹配。
      // 不能只按 host 匹配——示例/真实工程里多台设备可能共用管理地址，会把 A 的配置算到 B 头上（实测踩过）
      const bh = backupHosts.find(x => x.device === n.name && (!mgmt || x.host === mgmt)) || backupHosts.find(x => x.device === n.name);
      let parsed = null;
      if (bh && bh.count) {
        try {
          const list = await window.topoConfigBackup.list(bh.device, bh.host);
          const items = (list && list.ok && Array.isArray(list.items)) ? list.items.slice().sort((a, b) => b.time - a.time) : [];
          if (items.length) {
            const rd = await window.topoConfigBackup.read(bh.device, bh.host, items[0].name);
            if (rd && rd.ok) parsed = (window.TopoPortLedger || PL_GLOBAL).parseConfig(rd.content, n.vendor);
          }
        } catch (e) { parsed = null; }
      }
      if (!parsed) skippedCfg++;
      if (parsed) devicesWithCfg.push({ name: n.name, host: mgmt, vendor: n.vendor || '', vlans: parsed.vlans, interfaces: parsed.interfaces });

      // SNMP 最近采样：按任务 key 拿内存历史（接口名 → 采样）
      const job = jobs.find(j => j.deviceId === n.id && j.host === mgmt) || jobs.find(j => j.deviceId === n.id);
      const snmp = new Map();
      if (job && window.topoMonitor.ifHistory) {
        try {
          const h = await window.topoMonitor.ifHistory(job.key);
          const hist = (h && h.ok && Array.isArray(h.hist)) ? h.hist : [];
          const last = hist[hist.length - 1];
          for (const s of ((last && last.ifs) || [])) snmp.set(PL_GLOBAL.canon(s.n), s);
        } catch (e) { /* 无采样 */ }
      }
      // 拓扑连线（本端接口 → 对端）
      const topo = new Map();
      for (const l of state.links) {
        let own = '', peer = '', peerIf = '', ip = '', tv = '', tm = '';
        if (l.a === n.id) { own = l.aIf; peer = (byId.get(l.b) || {}).name || ''; peerIf = l.bIf; ip = l.aIp; tv = l.aVlan; tm = l.aVlanMode; }
        else if (l.b === n.id) { own = l.bIf; peer = (byId.get(l.a) || {}).name || ''; peerIf = l.aIf; ip = l.bIp; tv = l.bVlan; tm = l.bVlanMode; }
        if (!own) continue;
        topo.set(PL_GLOBAL.canon(own), { own, peer, peerIf, ip, topoVlan: tv, topoMode: tm, agg: l.agg || '' });
      }
      const names = new Map();
      if (parsed) for (const it of parsed.interfaces) names.set(PL_GLOBAL.canon(it.name), it.name);
      for (const s of snmp.values()) if (!names.has(PL_GLOBAL.canon(s.n))) names.set(PL_GLOBAL.canon(s.n), s.n);
      for (const t of topo.values()) if (!names.has(PL_GLOBAL.canon(t.own))) names.set(PL_GLOBAL.canon(t.own), t.own);
      for (const [key, nm] of names) {
        const pi = parsed ? parsed.interfaces.find(x => PL_GLOBAL.canon(x.name) === key) : null;
        const sp = snmp.get(key) || null;
        const tp = topo.get(key) || null;
        const mode = (pi && pi.mode) || (tp && tp.topoMode) || (pi && pi.ip ? 'routed' : '');
        const access = pi && pi.accessVlan ? pi.accessVlan : (tp && tp.topoVlan ? String(tp.topoVlan) : '');
        const trunkText = pi && (pi.mode === 'trunk' || pi.mode === 'hybrid') ? (pi.trunkAll ? 'all' : pi.trunkVlans.join(',')) : '';
        const vlanText = mode === 'trunk' || mode === 'hybrid' ? ('trunk ' + (trunkText || '—')) : (access ? ('access ' + access) : '');
        rows.push({
          device: n.name, host: mgmt, ifName: nm,
          desc: (pi && pi.desc) || '', mode: mode || '', vlan: vlanText,
          ip: (pi && pi.ip) ? (pi.ip + (pi.mask ? '/' + pi.mask : '')) : ((tp && tp.ip) || ''),
          shutdown: !!(pi && pi.shutdown), oper: sp ? sp.oper : '',
          speed: sp ? sp.speed : 0, inBps: sp ? sp.in : null, outBps: sp ? sp.out : null,
          eIn: sp && sp.eIn != null ? sp.eIn : null, eOut: sp && sp.eOut != null ? sp.eOut : null,
          peer: (tp && tp.peer) || '', peerIf: (tp && tp.peerIf) || '',
          agg: (pi && pi.agg) || (tp && tp.agg) || '',
          src: (pi ? '配置' : '') + (sp ? (pi ? '+SNMP' : 'SNMP') : '') + (tp ? '+拓扑' : '')
        });
      }
    }
    const nameOf = (id) => (byId.get(id) || {}).name || '';
    const linksForCheck = state.links.map(l => ({ id: l.id, aDevice: nameOf(l.a), bDevice: nameOf(l.b), aIf: l.aIf, bIf: l.bIf, aVlan: l.aVlan, bVlan: l.bVlan }));
    const chk = PL_GLOBAL.checkVlans(devicesWithCfg, linksForCheck);
    issues = chk.issues || [];
    rows.sort((a, b) => (a.device < b.device ? -1 : a.device > b.device ? 1 : 0) || (PL_GLOBAL.canon(a.ifName) < PL_GLOBAL.canon(b.ifName) ? -1 : 1));
    devEl.innerHTML = '<option value="">全部设备</option>' + [...new Set(rows.map(r => r.device))].sort().map(d => '<option value="' + U.escHtml(d) + '">' + U.escHtml(d) + '</option>').join('');
    const up = rows.filter(r => r.oper === 'up').length;
    const down = rows.filter(r => r.oper === 'down').length;
    const idle = rows.filter(r => r.oper === 'down' || (!r.peer && !r.ip && !r.desc)).length;
    infoEl.textContent = '设备 ' + nodes.length + ' 台（' + (nodes.length - skippedCfg) + ' 台有配置）+ 端口 ' + rows.length + ' 个；在线 ' + up + ' / 离线 ' + down + ' / 闲置 ' + idle + '；VLAN 问题 ' + issues.length + ' 条。'
      + (nodes.length >= 30 ? '（最多采集 30 台，其余请用设备过滤后重开）' : '') + (skippedCfg ? ' ' + skippedCfg + ' 台无配置备份，仅显示 SNMP/拓扑来源。' : '');
    csvBtn.disabled = !rows.length;
    issCsvBtn.disabled = !issues.length;
    render();
    busy = false;
  };

  const render = () => {
    const q = filterEl.value.trim().toLowerCase();
    const dev = devEl.value;
    shown = rows.filter(r => (!dev || r.device === dev) && (!q || ((r.device + ' ' + r.ifName + ' ' + r.desc + ' ' + r.peer + ' ' + r.ip).toLowerCase().indexOf(q) >= 0)));
    if (!shown.length) { bodyEl.innerHTML = '<div class="bk-empty">没有匹配的端口。</div>'; return; }
    const trs = shown.map((r, i) => {
      const op = r.oper === 'up' ? '<span style="color:#16a34a">up</span>' : (r.oper === 'down' ? '<span style="color:#dc2626">down</span>' : '—');
      const err = (r.eIn != null || r.eOut != null) ? ((r.eIn || 0) + (r.eOut || 0)) : null;
      return '<tr data-i="' + i + '"><td>' + U.escHtml(r.device) + '<div class="cap-sub">' + U.escHtml(r.host) + '</div></td>' +
        '<td>' + U.escHtml(r.ifName) + (r.agg ? '<div class="cap-sub">' + U.escHtml(r.agg) + '</div>' : '') + '</td>' +
        '<td>' + U.escHtml(r.desc || '—') + '</td>' +
        '<td>' + U.escHtml(r.mode || '—') + '</td>' +
        '<td>' + U.escHtml(r.vlan || '—') + '</td>' +
        '<td>' + U.escHtml(r.ip || '—') + '</td>' +
        '<td>' + op + (r.shutdown ? ' <span style="color:#dc2626" title="配置为 shutdown">shut</span>' : '') + '</td>' +
        '<td style="text-align:right">' + U.escHtml(U.fmtBps(r.speed || 0)) + '</td>' +
        '<td style="text-align:right">' + U.escHtml(U.fmtBps(r.inBps)) + ' / ' + U.escHtml(U.fmtBps(r.outBps)) + '</td>' +
        '<td style="text-align:right' + (err > 0 ? ';color:#dc2626' : '') + '">' + (err == null ? '—' : err + '/s') + '</td>' +
        '<td>' + U.escHtml(r.peer ? (r.peer + ' ' + (r.peerIf || '')) : '—') + '</td>' +
        '<td>' + U.escHtml(r.src) + '</td></tr>';
    }).join('');
    let html = '<table class="nb-table cap-table"><tr><th>设备</th><th>接口</th><th>描述</th><th>模式</th><th>VLAN</th><th>IP</th><th>状态</th><th>速率</th><th>收 / 发</th><th>错包</th><th>对端</th><th>来源</th></tr>' + trs + '</table>';
    if (issues.length) {
      html += '<h4 style="margin:14px 0 6px;font-size:13px">VLAN 一致性问题（' + issues.length + '）</h4>' +
        '<table class="nb-table"><tr><th>类型</th><th>设备</th><th>接口</th><th>详情</th></tr>' +
        issues.map(it => '<tr><td>' + U.escHtml({ 'access-undef': 'access 未创建', 'trunk-undef': 'trunk 未创建', 'trunk-mismatch': 'trunk 两端不一致', 'topo-vlan': '拓扑与配置不一致', 'access-not-allowed': 'access 未放行' }[it.kind] || it.kind) + '</td><td>' + U.escHtml(it.device) + '</td><td>' + U.escHtml(it.ifName) + '</td><td>' + U.escHtml(it.detail) + '</td></tr>').join('') +
        '</table>';
    } else {
      html += '<div class="m-sub" style="margin-top:10px">VLAN 检查：未发现问题（仅对同时具备配置备份与 VLAN 定义的设备/链路判定）。</div>';
    }
    bodyEl.innerHTML = html;
  };

  ov.querySelector('#plLoad').onclick = collect;
  devEl.onchange = render;
  filterEl.addEventListener('input', render);
  csvBtn.onclick = () => {
    const out = [['设备', '管理地址', '接口', '描述', '模式', 'VLAN', 'IP', '状态', 'shutdown', '速率bps', '入bps', '出bps', '入错包/s', '出错包/s', '对端设备', '对端接口', '聚合组', '来源']];
    for (const r of shown) out.push([r.device, r.host, r.ifName, r.desc, r.mode, r.vlan, r.ip, r.oper, r.shutdown ? '是' : '否', String(r.speed || ''),
      r.inBps == null ? '' : String(Math.round(r.inBps)), r.outBps == null ? '' : String(Math.round(r.outBps)),
      r.eIn == null ? '' : String(r.eIn), r.eOut == null ? '' : String(r.eOut), r.peer, r.peerIf, r.agg, r.src]);
    U.download('端口台账_' + U.fmtDate() + '.csv', new Blob([U.buildCSV(out)], { type: 'text/csv;charset=utf-8' }));
    toast('已导出端口台账 CSV（' + shown.length + ' 行）');
  };
  issCsvBtn.onclick = () => {
    const out = [['类型', '设备', '对端', '接口', '详情']];
    for (const it of issues) out.push([it.kind, it.device, it.peer || '', it.ifName || '', it.detail]);
    U.download('VLAN一致性问题_' + U.fmtDate() + '.csv', new Blob([U.buildCSV(out)], { type: 'text/csv;charset=utf-8' }));
    toast('已导出 VLAN 问题 CSV');
  };
  collect();
}

/* ================= 故障取证中心与复盘报告 =================
 * 自动取证结果在这里回看：按时间/设备/事件列出，点开看命令原文；选定窗口一键生成自包含复盘 HTML。
 * 复盘数据全部取自本机（事件时间线 + 取证库 + 当前拓扑/监控状态），不发往任何服务器。 */
function openEvidenceCenter() {
  if (!(window.topoEvidence && window.topoEvidence.list)) { toast('故障取证需要桌面版（Electron）环境'); return; }
  const ov = document.createElement('div');
  ov.className = 'overlay';
  ov.innerHTML =
    '<div class="modal" role="dialog" style="width:1080px;height:86vh;display:flex;flex-direction:column">' +
      '<h3>故障取证与复盘</h3>' +
      '<div class="m-sub">告警触发时自动执行只读命令（接口 / 路由 / 日志 / 邻居），把现场原样留存；选定窗口可生成可交付的复盘报告。设备不可达时如实记录「取证失败」，不补造数据。</div>' +
      '<div class="cs-bar">' +
        '<select id="evRange"><option value="1">近 24 小时</option><option value="7" selected>近 7 天</option><option value="30">近 30 天</option><option value="0">全部</option></select>' +
        '<label class="ck-inline" title="告警事件入账后自动登录设备执行只读命令（同设备 10 分钟一次、全局每小时最多 6 次）"><input id="evAuto" type="checkbox" checked/>自动取证</label>' +
        '<span id="evInfo" class="m-sub" style="margin:0;flex:1"></span>' +
        '<button type="button" class="tb" id="evRefresh">刷新</button>' +
        '<button type="button" class="tb primary" id="evReport">生成复盘报告…</button>' +
        '<button type="button" class="tb" id="evClear">清空取证</button>' +
      '</div>' +
      '<div id="evBody" class="cs-body"><div class="bk-empty">加载中…</div></div>' +
      '<div class="m-actions"><span class="m-sub" style="margin:0;flex:1">取证仅使用批量巡检同一份只读白名单（display / show / 关分页 / Linux 只读）。</span><button type="button" class="tb" data-act="close">关闭</button></div>' +
    '</div>';
  $('#modalRoot').appendChild(ov);
  ov.tabIndex = -1; ov.focus();
  const close = () => ov.remove();
  ov.addEventListener('pointerdown', (e) => { if (e.target === ov) close(); });
  ov.addEventListener('keydown', (e) => { if (e.key === 'Escape') { e.stopPropagation(); close(); } });
  ov.querySelector('[data-act=close]').onclick = close;
  const rangeEl = ov.querySelector('#evRange'), autoEl = ov.querySelector('#evAuto');
  const infoEl = ov.querySelector('#evInfo'), bodyEl = ov.querySelector('#evBody');
  autoEl.checked = autoEvidenceEnabled();
  autoEl.onchange = () => { setAutoEvidence(autoEl.checked); toast(autoEl.checked ? '已开启告警自动取证' : '已关闭告警自动取证（已有取证仍可回看）'); };
  const EV_CN = {
    offline: '设备离线', alert: '关键字告警', 'if-down': '接口离线', 'if-error': '接口错包', metric: '指标告警',
    cert: '证书告警', 'http-fail': 'HTTP 失败', 'link-down': '链路中断', trap: 'SNMP Trap', 'syslog-alert': 'Syslog 告警',
    reboot: '设备重启', compliance: '合规违规', 'deploy-error': '下发失败'
  };
  let lastItems = [];
  const rangeOf = () => {
    const d = Number(rangeEl.value) || 0;
    return d ? { from: Date.now() - d * 86400000, to: 0 } : { from: 0, to: 0 };
  };

  const load = async () => {
    const rg = rangeOf();
    bodyEl.innerHTML = '<div class="bk-empty">加载中…</div>';
    let st = null, ls = null;
    try { st = await window.topoEvidence.status(); } catch (e) { st = null; }
    try { ls = await window.topoEvidence.list({ from: rg.from, to: rg.to, limit: 200 }); } catch (e) { ls = null; }
    if (!ls || !ls.ok) { bodyEl.innerHTML = '<div class="bk-empty">加载失败：' + U.escHtml((ls && ls.error) || '主进程无响应') + '</div>'; return; }
    lastItems = ls.items || [];
    if (st && st.ok) {
      infoEl.textContent = '取证库 ' + st.files + ' 份 / ' + U.fmtSize(st.bytes) + '（上限 ' + st.maxFiles + ' 份）；当前窗口 ' + lastItems.length + ' 份。';
    }
    if (!lastItems.length) {
      bodyEl.innerHTML = '<div class="bk-empty">当前窗口没有取证记录。告警触发且设备配置了监控凭据时才会自动取证；也可确认右上角「自动取证」已开启。</div>';
      return;
    }
    const rows = lastItems.map((it, i) => '<tr class="ev-row" data-i="' + i + '">' +
      '<td>' + U.escHtml(U.fmtDateTime(new Date(it.eventTs))) + '</td>' +
      '<td>' + U.escHtml(it.name || it.deviceId) + '<div class="cap-sub">' + U.escHtml(it.host || '') + '</div></td>' +
      '<td>' + U.escHtml(EV_CN[it.eventType] || it.eventType || '—') + '</td>' +
      '<td>' + (it.ok ? '<b style="color:#16a34a">成功</b>' : '<b style="color:#dc2626">失败</b>' + (it.error ? '<div class="cap-sub">' + U.escHtml(it.error.slice(0, 60)) + '</div>' : '')) + '</td>' +
      '<td style="text-align:right">' + it.commands.length + ' 条</td>' +
      '<td style="text-align:right"><button type="button" class="tb ev-view" data-i="' + i + '">查看</button></td></tr>').join('');
    bodyEl.innerHTML = '<table class="nb-table cap-table"><tr><th>事件时间</th><th>设备</th><th>事件</th><th>状态</th><th>命令</th><th></th></tr>' + rows + '</table>';
    bodyEl.querySelectorAll('.ev-view').forEach(btn => { btn.onclick = (e) => { e.stopPropagation(); view(lastItems[Number(btn.dataset.i)]); }; });
    bodyEl.querySelectorAll('.ev-row').forEach(tr => { tr.onclick = () => view(lastItems[Number(tr.dataset.i)]); });
  };

  const view = (it) => {
    if (!it) return;
    const v = document.createElement('div');
    v.className = 'overlay';
    v.innerHTML = '<div class="modal" role="dialog" style="width:980px;height:86vh;display:flex;flex-direction:column">' +
      '<h3>' + U.escHtml(it.name || it.deviceId) + ' · ' + U.escHtml(U.fmtDateTime(new Date(it.eventTs))) + '</h3>' +
      '<div class="m-sub">' + U.escHtml(it.host || '') + ' · ' + U.escHtml(EV_CN[it.eventType] || it.eventType || '事件') + ' · ' + (it.ok ? '取证成功' : '取证失败' + (it.error ? '：' + U.escHtml(it.error) : '')) + ' · ' + it.ms + ' ms</div>' +
      '<div class="cs-body">' + it.commands.map(c => '<div class="inc-cmd" style="margin-top:8px">' + U.escHtml(c.cmd) + '</div><pre class="bk-content" style="max-height:300px;overflow:auto">' + U.escHtml(c.text || '（无输出）') + '</pre>').join('') + '</div>' +
      '<div class="m-actions"><button type="button" class="tb" id="evCopy">复制全部</button><button type="button" class="tb" id="evDel">删除此份</button><span style="flex:1"></span><button type="button" class="tb" data-act="close">关闭</button></div></div>';
    $('#modalRoot').appendChild(v);
    v.tabIndex = -1; v.focus();
    const vc = () => v.remove();
    v.addEventListener('pointerdown', (e) => { if (e.target === v) vc(); });
    v.addEventListener('keydown', (e) => { if (e.key === 'Escape') { e.stopPropagation(); vc(); } });
    v.querySelector('[data-act=close]').onclick = vc;
    v.querySelector('#evCopy').onclick = () => {
      const text = it.commands.map(c => '> ' + c.cmd + String.fromCharCode(10) + c.text).join(String.fromCharCode(10) + String.fromCharCode(10));
      if (navigator.clipboard && navigator.clipboard.writeText) navigator.clipboard.writeText(text).then(() => toast('已复制造取全文')).catch(() => toast('复制失败'));
    };
    v.querySelector('#evDel').onclick = async () => {
      if (!(await confirmBox('删除这份取证？删除后不可恢复。'))) return;
      let r = null;
      try { r = await window.topoEvidence.remove(it.id); } catch (e) { r = null; }
      if (r && r.ok) { toast('已删除'); vc(); load(); } else toast('删除失败');
    };
  };

  const report = async () => {
    const rg = rangeOf();
    const from = rg.from || (Date.now() - 7 * 86400000);
    const to = Date.now();
    bodyEl.innerHTML = '<div class="bk-empty">正在汇总事件与取证…</div>';
    let ovw = null, ls = null;
    try { ovw = await window.topoMonitor.overview(); } catch (e) { ovw = null; }
    try { ls = await window.topoEvidence.list({ from, to: 0, limit: 200 }); } catch (e) { ls = null; }
    const events = (ovw && ovw.ok && Array.isArray(ovw.events) ? ovw.events : []).filter(e => e && e.ts >= from && e.ts <= to).slice().reverse();
    const jobs = (ovw && ovw.ok && Array.isArray(ovw.jobs)) ? ovw.jobs : [];
    const links = (ovw && ovw.ok && Array.isArray(ovw.links)) ? ovw.links : [];
    const impacts = [];
    for (const j of jobs) {
      if (j.probeOk === false || j.alert) impacts.push({ name: j.name || j.deviceId, host: j.host, type: j.alert ? '输出关键字告警' : '离线', reason: j.alert ? ('命中：' + j.alert) : '在线探测失败' });
    }
    const downLinks = links.filter(l => l.state === 'down' || (l.state === 'unknown' && l.baselined)).map(l => ({ key: l.key, name: l.name, state: l.state, brokenFrom: l.brokenFrom, brokenTarget: l.brokenTarget, lastError: l.lastError }));
    const configChanges = events.filter(e => e.type === 'backup-change' || e.type === 'deploy' || e.type === 'deploy-error').map(e => ({ ts: e.ts, name: e.name || e.deviceId, detail: e.detail }));
    const rep = U.buildIncidentReport({
      title: '网络故障复盘报告', from, to, genAt: Date.now(), appVersion: U.APP_VERSION,
      events, evidence: (ls && ls.ok && ls.items) ? ls.items : [], impacts, links: downLinks, configChanges
    });
    bodyEl.innerHTML = '<div class="bk-empty">已生成报告。</div>';
    const v = document.createElement('div');
    v.className = 'overlay';
    v.innerHTML = '<div class="modal" role="dialog" style="width:1100px;height:88vh;display:flex;flex-direction:column">' +
      '<h3>故障复盘报告</h3>' +
      '<div class="m-sub">窗口 ' + U.escHtml(U.fmtDateTime(new Date(from))) + ' ~ ' + U.escHtml(U.fmtDateTime(new Date(to))) + '；事件 ' + events.length + ' 条、取证 ' + ((ls && ls.items) ? ls.items.length : 0) + ' 份。根因与处置栏留空供填写。</div>' +
      '<div id="evRepBody" style="flex:1;overflow:auto;border-top:1px solid var(--border);padding-top:8px"></div>' +
      '<div class="m-actions"><button type="button" class="tb" id="evRepDl">下载报告 HTML</button><button type="button" class="tb" id="evRepPrint">打印…</button><span style="flex:1"></span><button type="button" class="tb" data-act="close">关闭</button></div></div>';
    $('#modalRoot').appendChild(v);
    v.tabIndex = -1; v.focus();
    const vc = () => v.remove();
    v.addEventListener('pointerdown', (e) => { if (e.target === v) vc(); });
    v.addEventListener('keydown', (e) => { if (e.key === 'Escape') { e.stopPropagation(); vc(); } });
    v.querySelector('[data-act=close]').onclick = vc;
    v.querySelector('#evRepBody').innerHTML = '<style>' + rep.css + String.fromCharCode(10) + rep.cssDark + '</style><div class="inc-doc">' + rep.body + '</div>';
    v.querySelector('#evRepDl').onclick = () => { U.download('故障复盘_' + U.fmtDate() + '.html', new Blob([rep.html], { type: 'text/html;charset=utf-8' })); toast('已导出复盘报告 HTML'); };
    v.querySelector('#evRepPrint').onclick = () => {
      const old = document.getElementById('evPrintFrame');
      if (old) old.remove();
      const f = document.createElement('iframe');
      f.id = 'evPrintFrame';
      f.style.cssText = 'position:fixed;right:0;bottom:0;width:0;height:0;border:0;visibility:hidden';
      document.body.appendChild(f);
      f.onload = () => { try { f.contentWindow.print(); } catch (e) { /* 用户可下载后打印 */ } };
      f.srcdoc = rep.html;
    };
    load();
  };

  ov.querySelector('#evRefresh').onclick = load;
  rangeEl.onchange = load;
  ov.querySelector('#evReport').onclick = report;
  ov.querySelector('#evClear').onclick = async () => {
    if (!(await confirmBox('清空全部取证记录？此操作不可恢复（事件时间线不受影响）。'))) return;
    let r = null;
    try { r = await window.topoEvidence.clear(); } catch (e) { r = null; }
    toast(r && r.ok ? ('已清空 ' + r.removed + ' 份取证') : '清空失败');
    load();
  };
  load();
}

/* ================= 容量趋势与 95th 报表 =================
 * 数据来自 js/capacity-store.js 的日聚合（跨重启），不是内存里的 1h/24h/7d 环形缓冲。
 * 95th 由直方图桶合并得出：界面同时给出桶的上下界与覆盖率，不把一个近似值当成精确账单。 */
function openCapacityReport() {
  if (!(window.topoCapacity && window.topoCapacity.report)) { toast('容量报表需要桌面版（Electron）环境'); return; }
  const ov = document.createElement('div');
  ov.className = 'overlay';
  ov.innerHTML =
    '<div class="modal cap-dialog" role="dialog" style="width:1120px;height:86vh;display:flex;flex-direction:column">' +
      '<h3>容量趋势与 95th 报表</h3>' +
      '<div class="m-sub">接口流量按监控间隔采样后按日聚合落盘（跨重启保留）。看的是「这条链路什么时候会打满」与月度 95th，不是瞬时速率。P95 由日直方图合并计算，桶宽与覆盖率在表内标出。</div>' +
      '<div class="cs-bar">' +
        '<select id="capRange">' +
          '<option value="7">近 7 天</option>' +
          '<option value="30" selected>近 30 天</option>' +
          '<option value="90">近 90 天</option>' +
          '<option value="thisMonth">本月（至今）</option>' +
          '<option value="lastMonth">上月</option>' +
        '</select>' +
        '<input id="capFilter" type="text" placeholder="过滤设备 / 接口" style="flex:1;min-width:180px"/>' +
        '<button type="button" class="tb primary" id="capGo">统计</button>' +
        '<button type="button" class="tb" id="capFlush" title="把内存里的当日聚合立即落盘（正常情况下每 5 分钟自动落盘）">立即落盘</button>' +
      '</div>' +
      '<div id="capInfo" class="bk-diffinfo" style="margin:6px 0"></div>' +
      '<div id="capTableWrap" class="cs-body" style="flex:1;min-height:120px"><div class="bk-empty">选择区间后点「统计」。</div></div>' +
      '<div id="capDetail" class="cap-detail hidden"></div>' +
      '<div class="m-actions"><button type="button" class="tb" id="capCsv" disabled>导出 CSV</button><span style="flex:1"></span><button type="button" class="tb" data-act="close">关闭</button></div>' +
    '</div>';
  $('#modalRoot').appendChild(ov);
  ov.tabIndex = -1; ov.focus();
  const close = () => ov.remove();
  ov.addEventListener('pointerdown', (e) => { if (e.target === ov) close(); });
  ov.addEventListener('keydown', (e) => { if (e.key === 'Escape') { e.stopPropagation(); close(); } });
  ov.querySelector('[data-act=close]').onclick = close;
  const rangeEl = ov.querySelector('#capRange'), filterEl = ov.querySelector('#capFilter');
  const infoEl = ov.querySelector('#capInfo'), tableWrap = ov.querySelector('#capTableWrap');
  const detailEl = ov.querySelector('#capDetail'), csvBtn = ov.querySelector('#capCsv');
  let last = null, shown = [];

  const bps = (kbps) => U.fmtBps(Number(kbps) * 1000);
  const pct = (v) => (v == null ? '—' : v + '%');
  const rangeOf = () => {
    const v = rangeEl.value;
    const now = new Date();
    if (v === 'thisMonth') return { from: new Date(now.getFullYear(), now.getMonth(), 1).getTime(), to: now.getTime() };
    if (v === 'lastMonth') {
      const from = new Date(now.getFullYear(), now.getMonth() - 1, 1).getTime();
      const to = new Date(now.getFullYear(), now.getMonth(), 1).getTime() - 1;
      return { from, to };
    }
    const days = Number(v) || 30;
    return { from: now.getTime() - days * 86400000, to: now.getTime() };
  };

  const chart = (days, speedBps) => {
    const W = 860, H = 250, L = 62, R = 14, T = 18, B = 30;
    const vals = [];
    for (const d of days) {
      vals.push(d.inAvgKbps || 0, d.outAvgKbps || 0, d.inMaxKbps || 0, d.outMaxKbps || 0);
    }
    const max = Math.max(1, ...vals) * 1.08;
    const x = (i) => L + (days.length <= 1 ? 0 : (i / (days.length - 1)) * (W - L - R));
    const y = (v) => H - B - (v / max) * (H - T - B);
    const line = (key) => days.map((d, i) => (i ? 'L' : 'M') + x(i).toFixed(1) + ' ' + y(d[key] || 0).toFixed(1)).join(' ');
    let grid = '';
    for (let g = 0; g <= 4; g++) {
      const v = max * g / 4, yy = y(v);
      grid += '<line x1="' + L + '" y1="' + yy.toFixed(1) + '" x2="' + (W - R) + '" y2="' + yy.toFixed(1) + '" stroke="currentColor" opacity=".12"/>';
      grid += '<text x="' + (L - 6) + '" y="' + (yy + 4).toFixed(1) + '" text-anchor="end" font-size="10" fill="currentColor" opacity=".55">' + U.escHtml(bps(v)) + '</text>';
    }
    const labels = days.length === 1 ? [0] : [0, Math.floor((days.length - 1) / 2), days.length - 1];
    let xlabels = '';
    for (const i of labels) {
      xlabels += '<text x="' + x(i).toFixed(1) + '" y="' + (H - 8) + '" text-anchor="middle" font-size="10" fill="currentColor" opacity=".55">' + U.escHtml(days[i].date.slice(5)) + '</text>';
    }
    const legend = [
      ['#2563eb', '入均值'], ['#16a34a', '出均值'], ['#93c5fd', '入峰值'], ['#86efac', '出峰值']
    ].map((it, i) => '<g transform="translate(' + (L + i * 92) + ',14)"><rect width="9" height="9" rx="2" fill="' + it[0] + '"/><text x="13" y="9" font-size="10" fill="currentColor" opacity=".75">' + it[1] + '</text></g>').join('');
    return '<svg viewBox="0 0 ' + W + ' ' + H + '" class="cap-svg" role="img" aria-label="容量趋势">' +
      grid + xlabels + legend +
      '<path d="' + line('inMaxKbps') + '" fill="none" stroke="#93c5fd" stroke-width="1.2" stroke-dasharray="3 3"/>' +
      '<path d="' + line('outMaxKbps') + '" fill="none" stroke="#86efac" stroke-width="1.2" stroke-dasharray="3 3"/>' +
      '<path d="' + line('inAvgKbps') + '" fill="none" stroke="#2563eb" stroke-width="1.8"/>' +
      '<path d="' + line('outAvgKbps') + '" fill="none" stroke="#16a34a" stroke-width="1.8"/>' +
      '</svg>';
  };

  const loadTrend = async (key, ifName, title) => {
    detailEl.classList.remove('hidden');
    detailEl.innerHTML = '<div class="bk-empty">加载趋势…</div>';
    let tr = null;
    try { tr = await window.topoCapacity.trend({ key, ifName, from: last.range.from, to: last.range.to }); } catch (e) { tr = null; }
    if (!tr || !tr.ok) { detailEl.innerHTML = '<div class="bk-empty">趋势加载失败：' + U.escHtml((tr && tr.error) || '未知错误') + '</div>'; return; }
    const days = tr.days || [];
    if (!days.length) { detailEl.innerHTML = '<div class="bk-empty">该接口在区间内没有日聚合数据。</div>'; return; }
    detailEl.innerHTML =
      '<div class="cap-detail-head"><b>' + U.escHtml(title) + '</b><span class="sub">' + U.escHtml(days[0].date) + ' ~ ' + U.escHtml(days[days.length - 1].date) + ' · ' + days.length + ' 天 · 链路速率 ' + U.escHtml(U.fmtBps(tr.speedBps || 0)) + '</span></div>' +
      chart(days, tr.speedBps) +
      '<div class="m-sub" style="margin:4px 0 0">蓝/绿实线为日平均速率，浅色虚线为日峰值；鼠标悬停表格行可切换接口。P95 不画线，见表格与 CSV。</div>';
  };

  const render = () => {
    if (!last) return;
    const q = filterEl.value.trim().toLowerCase();
    shown = last.rows.filter(r => !q || ((r.name + ' ' + r.host + ' ' + r.ifName).toLowerCase().indexOf(q) >= 0));
    if (!shown.length) {
      tableWrap.innerHTML = '<div class="bk-empty">' + (last.rows.length ? '没有匹配过滤条件的接口。' : '暂无容量数据：设备需开启「接口流量」SNMP 采集，并运行一段时间（跨重启会继续累计）。') + '</div>';
      csvBtn.disabled = !last.rows.length;
      return;
    }
    const trs = shown.map((r, i) => {
      const util = r.utilizationPct;
      const utilTxt = util == null ? '—' : util + '%';
      const utilStyle = util != null && util >= 80 ? ' style="color:#dc2626;font-weight:600"' : (util != null && util >= 60 ? ' style="color:#d97706"' : '');
      // P95 主值只显示中点；桶上下界放 title（表格窄，长串会把整行撑得很高）
      const p95Text = (mid, low, high, approx) => {
        if (mid == null) return '—';
        const band = (low != null && high != null) ? ('桶范围 ' + bps(low) + ' ~ ' + bps(high)) : '按日 P95 加权估算';
        return '<span title="' + U.escHtml(band + '（覆盖率 ' + r.p95Coverage + '%）') + '">' + U.escHtml(bps(mid)) + (approx ? ' ≈' : '') + '</span>';
      };
      const pi = p95Text(r.inP95Kbps, r.inP95LowKbps, r.inP95HighKbps, r.inP95Approx);
      const po = p95Text(r.outP95Kbps, r.outP95LowKbps, r.outP95HighKbps, r.outP95Approx);
      return '<tr data-i="' + i + '" class="cap-row"><td>' + U.escHtml(r.name) + '<div class="cap-sub">' + U.escHtml(r.host) + '</div></td>' +
        '<td>' + U.escHtml(r.ifName) + '</td>' +
        '<td>' + U.escHtml(U.fmtBps(r.speedBps || 0)) + '</td>' +
        '<td style="text-align:right">' + r.days + ' 天 / ' + r.samples + '</td>' +
        '<td style="text-align:right">' + pct(r.availPct) + '</td>' +
        '<td style="text-align:right">' + bps(r.inAvgKbps) + ' / ' + bps(r.outAvgKbps) + '</td>' +
        '<td style="text-align:right">' + bps(r.inMaxKbps) + ' / ' + bps(r.outMaxKbps) + '</td>' +
        '<td style="text-align:right">' + pi + ' / ' + po + '</td>' +
        '<td style="text-align:right"' + utilStyle + '>' + utilTxt + '</td></tr>';
    }).join('');
    tableWrap.innerHTML = '<table class="nb-table cap-table"><tr><th>设备</th><th>接口</th><th>速率</th><th>覆盖</th><th>可用率</th><th>均值 入/出</th><th>峰值 入/出</th><th>P95 入/出</th><th>峰值利用率</th></tr>' + trs + '</table>';
    tableWrap.querySelectorAll('.cap-row').forEach((tr) => {
      tr.onclick = () => {
        const r = shown[Number(tr.dataset.i)];
        if (!r) return;
        tableWrap.querySelectorAll('.cap-row.sel').forEach(x => x.classList.remove('sel'));
        tr.classList.add('sel');
        loadTrend(r.key, r.ifName, r.name + ' · ' + r.ifName);
      };
    });
    csvBtn.disabled = false;
    const s = last.summary;
    infoEl.textContent = s.devices + ' 台设备 / ' + s.ifaces + ' 个活跃接口；直方图保留 ' + s.histDays + ' 天、日记录保留 ' + s.keepDays + ' 天。'
      + 'P95 覆盖率低于 100% 的行（更早日期只有日 P95）按日 P95 加权估算，标 ≈。';
  };

  const load = async () => {
    const rg = rangeOf();
    tableWrap.innerHTML = '<div class="bk-empty">统计中…</div>';
    detailEl.classList.add('hidden');
    csvBtn.disabled = true;
    let rep = null;
    try { rep = await window.topoCapacity.report({ from: rg.from, to: rg.to }); } catch (e) { rep = null; }
    if (!rep || !rep.ok) { tableWrap.innerHTML = '<div class="bk-empty">统计失败：' + U.escHtml((rep && rep.error) || '未知错误') + '</div>'; return; }
    last = rep;
    render();
  };

  ov.querySelector('#capGo').onclick = load;
  rangeEl.onchange = load;
  filterEl.addEventListener('input', render);
  ov.querySelector('#capFlush').onclick = async () => {
    let r = null;
    try { r = await window.topoCapacity.flush(); } catch (e) { r = null; }
    toast(r && r.ok ? ('已落盘 ' + (r.written || 0) + ' 台设备的容量数据') : '落盘失败');
  };
  csvBtn.onclick = () => {
    if (!last || !shown.length) return;
    const rows = [['设备', '管理地址', '接口', '链路速率bps', '覆盖天数', '样本数', '在线样本', '可用率%', '入均值Kbps', '出均值Kbps', '入峰值Kbps', '出峰值Kbps', '入P95Kbps', '入P95低Kbps', '入P95高Kbps', '入P95近似', '出P95Kbps', '出P95低Kbps', '出P95高Kbps', '出P95近似', 'P95覆盖率%', '峰值利用率%']];
    for (const r of shown) {
      rows.push([r.name, r.host, r.ifName, String(r.speedBps || 0), String(r.days), String(r.samples), String(r.upSamples), String(r.availPct == null ? '' : r.availPct),
        String(r.inAvgKbps), String(r.outAvgKbps), String(r.inMaxKbps), String(r.outMaxKbps),
        String(r.inP95Kbps == null ? '' : r.inP95Kbps), String(r.inP95LowKbps == null ? '' : r.inP95LowKbps), String(r.inP95HighKbps == null ? '' : r.inP95HighKbps), r.inP95Approx ? '是' : '否',
        String(r.outP95Kbps == null ? '' : r.outP95Kbps), String(r.outP95LowKbps == null ? '' : r.outP95LowKbps), String(r.outP95HighKbps == null ? '' : r.outP95HighKbps), r.outP95Approx ? '是' : '否',
        String(r.p95Coverage), String(r.utilizationPct == null ? '' : r.utilizationPct)]);
    }
    U.download('容量与95th报表_' + U.fmtDate() + '.csv', new Blob([U.buildCSV(rows)], { type: 'text/csv;charset=utf-8' }));
    toast('已导出容量报表 CSV');
  };
  load();
}

async function openSlaReport() {
  if (!(window.topoMonitor && window.topoMonitor.sla)) { toast('可用性报表需要桌面版（Electron）环境'); return; }
  const root = $('#modalRoot');
  const ov = document.createElement('div');
  ov.className = 'overlay';
  ov.innerHTML = `
    <div class="modal" role="dialog" style="width:1080px;height:84vh;display:flex;flex-direction:column">
      <h3>可用性报表（SLA）</h3>
      <div class="m-sub">监控在线探测每次结果都按 10 分钟落桶（明细保留 7 天，按天汇总保留 400 天）。这里按区间汇总成可交付的可用率报表：可用率 / 中断次数 / 累计中断 / 平均恢复（MTTR）/ 最长单次中断。</div>
      <div class="frow" style="display:flex;gap:10px;align-items:flex-end;flex-wrap:wrap">
        <div class="frow" style="margin:0"><label>统计区间</label>
          <select id="slaRange">
            <option value="last7" selected>近 7 天</option>
            <option value="last30">近 30 天</option>
            <option value="thisMonth">本月（至今）</option>
            <option value="lastMonth">上月</option>
            <option value="custom">自定义…</option>
          </select>
        </div>
        <div class="frow" style="margin:0" id="slaFromWrap" hidden><label>起（含）</label><input id="slaFrom" type="date"/></div>
        <div class="frow" style="margin:0" id="slaToWrap" hidden><label>止（含）</label><input id="slaTo" type="date"/></div>
        <div class="frow" style="margin:0"><label>目标线 %</label><input id="slaMin" type="number" step="0.01" min="0" max="100" value="99.9" style="width:90px"/></div>
        <button type="button" class="tb primary" id="slaGo"><i class="ic" data-ic="pulse"></i>统计</button>
        <span id="slaHint" class="m-sub" style="margin:0;flex:1"></span>
      </div>
      <div id="slaBody" style="flex:1;overflow:auto;border-top:1px solid var(--border);padding-top:8px"><div class="bk-empty">选好区间后点「统计」。</div></div>
      <div class="m-actions">
        <button type="button" class="tb" id="slaCsv" disabled>导出 CSV</button>
        <button type="button" class="tb" id="slaXlsx" disabled>导出 Excel</button>
        <button type="button" class="tb" id="slaHtml" disabled title="自包含、可直接打印为 PDF 的 HTML 报表（发给同事/附在验收材料里）">导出报表 HTML</button>
        <span style="flex:1"></span>
        <button type="button" class="tb" data-act="close">关闭</button>
      </div>
    </div>`;
  root.appendChild(ov);
  ov.tabIndex = -1; ov.focus();
  const close = () => ov.remove();
  ov.addEventListener('pointerdown', (e) => { if (e.target === ov) close(); });
  ov.addEventListener('keydown', (e) => { if (e.key === 'Escape') { e.stopPropagation(); close(); } });
  ov.querySelector('[data-act=close]').onclick = close;
  const bodyEl = ov.querySelector('#slaBody'), hintEl = ov.querySelector('#slaHint');
  const rangeEl = ov.querySelector('#slaRange'), minEl = ov.querySelector('#slaMin');
  const fromWrap = ov.querySelector('#slaFromWrap'), toWrap = ov.querySelector('#slaToWrap');
  const csvBtn = ov.querySelector('#slaCsv'), xlsxBtn = ov.querySelector('#slaXlsx'), htmlBtn = ov.querySelector('#slaHtml');
  let last = null;
  const setDisabled = (v) => { csvBtn.disabled = v; xlsxBtn.disabled = v; htmlBtn.disabled = v; };
  rangeEl.onchange = () => {
    const custom = rangeEl.value === 'custom';
    fromWrap.hidden = !custom; toWrap.hidden = !custom;
    if (custom) {
      const t = new Date();
      const iso = (d) => d.getFullYear() + '-' + String(d.getMonth() + 1).padStart(2, '0') + '-' + String(d.getDate()).padStart(2, '0');
      if (!ov.querySelector('#slaTo').value) ov.querySelector('#slaTo').value = iso(t);
      if (!ov.querySelector('#slaFrom').value) ov.querySelector('#slaFrom').value = iso(new Date(t.getTime() - 6 * 86400000));
    }
  };
  const dayStart = (s) => { const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(String(s || '')); return m ? new Date(Number(m[1]), Number(m[2]) - 1, Number(m[3])).getTime() : NaN; };
  const load = async () => {
    const p = { range: rangeEl.value, minUptime: Number(minEl.value) || 99.9 };
    if (rangeEl.value === 'custom') {
      const f = dayStart(ov.querySelector('#slaFrom').value), t = dayStart(ov.querySelector('#slaTo').value);
      if (!isFinite(f) || !isFinite(t)) { toast('请填写自定义区间的起止日期'); return; }
      p.from = f; p.to = t + 86400000;   // 「止」当天含在内
    }
    setDisabled(true);
    bodyEl.innerHTML = '<div class="bk-empty">统计中…</div>';
    let rep = null;
    try { rep = await window.topoMonitor.sla(p); } catch (e) { rep = null; }
    if (!rep || !rep.ok) { bodyEl.innerHTML = '<div class="ipam-conflict">统计失败：' + U.escHtml((rep && rep.error) || '未知错误') + '</div>'; return; }
    last = rep;
    if (!rep.rows.length || !rep.summary.total) {
      bodyEl.innerHTML = '<div class="bk-empty">该区间没有在线探测采样：设备需开启「在线探测」并运行一段时间后才有数据。</div>';
      hintEl.textContent = rep.label + '：无采样';
      return;
    }
    const fdate = (ts) => { const d = new Date(ts); return d.getFullYear() + '-' + String(d.getMonth() + 1).padStart(2, '0') + '-' + String(d.getDate()).padStart(2, '0') + ' ' + String(d.getHours()).padStart(2, '0') + ':' + String(d.getMinutes()).padStart(2, '0'); };
    const rows = rep.rows.map(r => `<tr${r.meetsSla === false ? ' style="background:rgba(220,38,38,.08)"' : ''}>
      <td>${U.escHtml(r.name)}</td><td>${U.escHtml(r.host || '—')}</td>
      <td><b${r.meetsSla === false ? ' style="color:var(--danger)"' : ''}>${slaFmtPct(r.uptimePct)}</b></td>
      <td style="text-align:right">${r.up}</td><td style="text-align:right">${r.down}</td>
      <td style="text-align:right">${r.outages == null ? '<span style="opacity:.6">无明细</span>' : (r.outagePartial ? r.outages + ' <span style="opacity:.6" title="中断明细仅覆盖 10 分钟明细保留期内的部分">*</span>' : r.outages)}</td>
      <td style="text-align:right">${r.downtimeMs == null ? '<span style="opacity:.6">无明细</span>' : slaFmtDur(r.downtimeMs)}</td>
      <td style="text-align:right">${r.mttrMs == null ? '—' : slaFmtDur(r.mttrMs)}</td>
      <td style="text-align:right">${r.longestMs == null ? '—' : slaFmtDur(r.longestMs)}</td>
      <td style="text-align:right">${(r.coveragePct || 0).toFixed(1)}%</td></tr>`).join('');
    bodyEl.innerHTML = `<table class="nb-table"><tr><th>设备</th><th>管理地址</th><th>可用率</th><th>在线采样</th><th>离线采样</th><th>中断次数</th><th>累计中断</th><th>平均恢复</th><th>最长中断</th><th>采样覆盖</th></tr>${rows}
      <tr style="font-weight:600"><td>合计</td><td>${rep.summary.devices} 台（有采样 ${rep.summary.sampled} 台）</td><td>${slaFmtPct(rep.summary.uptimePct)}</td>
      <td style="text-align:right">${rep.summary.up}</td><td style="text-align:right">${rep.summary.down}</td><td style="text-align:right">${rep.summary.outages}</td>
      <td style="text-align:right">${slaFmtDur(rep.summary.downtimeMs)}</td><td colspan="3"></td></tr></table>
      <div class="m-sub" style="margin-top:8px">区间 ${U.escHtml(fdate(rep.range.from))} ~ ${U.escHtml(fdate(rep.range.to))}；低于目标线 ${rep.summary.minUptime}% 的共 <b>${rep.summary.below}</b> 台。
      ${rep.summary.detailLimited ? '<br><b style="color:#f59e0b">本区间超出 10 分钟明细保留范围（' + rep.detailKeepDays + ' 天）：可用率取自按天汇总（保留 ' + rep.dailyKeepDays + ' 天）。</b>' : ''}
      ${rep.summary.outageLimited && !rep.summary.detailLimited ? '<br>标 <b>*</b> 的中断明细仅覆盖 10 分钟明细保留期（近 ' + rep.detailKeepDays + ' 天）内的部分，不等同于整段区间。' : ''}
      ${rep.summary.detailLimited && rep.summary.outageLimited ? '<br>中断次数 / MTTR / 最长中断只覆盖 10 分钟明细保留期（近 ' + rep.detailKeepDays + ' 天）内的部分，标 <b>*</b> 者尤其注意。' : ''}
      <br>口径：按 ' + Math.round(rep.bucketMs / 60000) + ' 分钟采样桶计（非秒级探针统计）；中断时长 = 连续离线桶数 × 桶宽，最后一次按「至今」截断；桶内闪断不可见。</div>`;
    hintEl.textContent = rep.label + '：' + rep.summaryText + '（' + rep.summary.sampled + ' 台有采样）';
    setDisabled(false);
  };
  ov.querySelector('#slaGo').onclick = load;
  const metaOf = () => {
    const d = new Date(last.range.from), t2 = new Date(last.range.to - 1);
    const f = (x) => x.getFullYear() + '-' + String(x.getMonth() + 1).padStart(2, '0') + '-' + String(x.getDate()).padStart(2, '0');
    return { rangeText: last.label, fromText: f(d), toText: f(t2), genText: U.fmtDateTime(new Date()), appVersion: U.APP_VERSION, minUptime: last.summary.minUptime };
  };
  csvBtn.onclick = () => { if (!last) return; U.download('可用性报表_' + U.fmtDate() + '.csv', new Blob([U.buildCSV(slaRowsForExport(last))], { type: 'text/csv;charset=utf-8' })); toast('已导出可用性报表 CSV'); };
  xlsxBtn.onclick = () => {
    if (!last) return;
    const rows = slaRowsForExport(last);
    if (!window.XLSX) { U.download('可用性报表_' + U.fmtDate() + '.csv', new Blob([U.buildCSV(rows)], { type: 'text/csv;charset=utf-8' })); toast('本机无 Excel 库，已回退导出 CSV'); return; }
    const ws = window.XLSX.utils.aoa_to_sheet(rows.map(r => r.map(U.sanitizeCell)));
    const wb = window.XLSX.utils.book_new();
    window.XLSX.utils.book_append_sheet(wb, ws, '可用性报表');
    const buf = window.XLSX.write(wb, { type: 'array', bookType: 'xlsx' });
    U.download('可用性报表_' + U.fmtDate() + '.xlsx', new Blob([buf], { type: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet' }));
    toast('已导出可用性报表 Excel');
  };
  htmlBtn.onclick = () => {
    if (!last) return;
    U.download('可用性报表_' + U.fmtDate() + '.html', new Blob([buildSlaHtml(last, metaOf())], { type: 'text/html;charset=utf-8' }));
    toast('已导出报表 HTML（浏览器打开后可直接打印为 PDF）');
  };
  rangeEl.dispatchEvent(new Event('change'));
  load();
}

/* ================= 团队基线包（合规规则集 + 自定义模板 的导入导出） =================
 * 规则集与模板此前只活在本机：三个人的网络组各配一套基线，改一条要挨个通知，最后没人维护。
 * 基线包是一个 JSON 文件（含格式版本号），导出即发同事；导入前逐项白名单清洗：
 * 正则逐条编译（写坏的那条丢弃并计数），配置模板键走原型污染白名单。 */
function openTeamPackImport() {
  const root = $('#modalRoot');
  const ov = document.createElement('div');
  ov.className = 'overlay';
  ov.innerHTML = `
    <div class="modal" role="dialog" style="width:760px;height:76vh;display:flex;flex-direction:column">
      <h3>导入团队基线包</h3>
      <div class="m-sub">粘贴同事发来的基线包 JSON（「配置合规检查 ▾ 导出基线包…」生成）。导入前会逐项清洗：<b>写坏的正则会被丢弃并如实计数</b>，配置模板键走安全白名单，不会污染本机数据。</div>
      <div class="frow" style="flex:1;min-height:0;display:flex;flex-direction:column">
        <label>基线包 JSON</label>
        <textarea id="tpText" spellcheck="false" style="flex:1;min-height:140px;font-family:ui-monospace,Consolas,monospace;font-size:12px" placeholder='{"format":"nettopo-team-pack","formatVersion":1,…}'></textarea>
      </div>
      <div class="frow" style="display:flex;gap:14px;align-items:center;margin:6px 0">
        <label style="display:flex;align-items:center;gap:5px;margin:0"><input type="radio" name="tpMode" value="merge" checked/> 合并（同名覆盖，其余保留）</label>
        <label style="display:flex;align-items:center;gap:5px;margin:0"><input type="radio" name="tpMode" value="replace"/> 整体替换本机规则集与模板</label>
      </div>
      <div id="tpPrev" class="m-sub" style="min-height:38px;margin:2px 0"></div>
      <div class="m-actions">
        <button type="button" class="tb" id="tpCheck">解析预览</button>
        <span style="flex:1"></span>
        <button type="button" class="tb" data-act="close">关闭</button>
        <button type="button" class="tb primary" id="tpApply" disabled>导入</button>
      </div>
    </div>`;
  root.appendChild(ov);
  ov.tabIndex = -1; ov.focus();
  const close = () => ov.remove();
  ov.addEventListener('pointerdown', (e) => { if (e.target === ov) close(); });
  ov.addEventListener('keydown', (e) => { if (e.key === 'Escape') { e.stopPropagation(); close(); } });
  ov.querySelector('[data-act=close]').onclick = close;
  const ta = ov.querySelector('#tpText'), prevEl = ov.querySelector('#tpPrev'), applyBtn = ov.querySelector('#tpApply');
  let parsed = null;
  const doParse = () => {
    const r = U.parseTeamPack(ta.value);
    parsed = r.ok ? r : null;
    applyBtn.disabled = !r.ok;
    if (!r.ok) { prevEl.innerHTML = '<span style="color:var(--danger)">' + U.escHtml(r.error) + '</span>'; return; }
    const st = r.stats, pk = r.pack;
    const drops = [];
    if (st.rulesDropped) drops.push('规则丢弃 ' + st.rulesDropped);
    if (st.templatesDropped) drops.push('模板丢弃 ' + st.templatesDropped);
    if (st.cfgTemplatesDropped) drops.push('配置模板丢弃 ' + st.cfgTemplatesDropped);
    prevEl.innerHTML = '格式版本 v' + pk.formatVersion + (pk.appVersion ? '（导出自 ' + U.escHtml(pk.appVersion) + '）' : '') + '：合规规则 <b>' + st.rules + '</b> 条'
      + '、自定义合规模板 <b>' + st.templates + '</b> 套' + (pk.compliance.templates.length ? '（' + U.escHtml(pk.compliance.templates.map(t => t.name).join('、')) + '）' : '')
      + '、自定义配置模板 <b>' + st.cfgTemplates + '</b> 个'
      + (drops.length ? '<br><span style="color:#f59e0b">清洗丢弃：' + U.escHtml(drops.join('，')) + '（格式不合法或正则无法编译）</span>' : '');
  };
  ov.querySelector('#tpCheck').onclick = doParse;
  ta.addEventListener('paste', () => setTimeout(doParse, 0));
  applyBtn.onclick = () => {
    if (!parsed) return;
    const mode = (ov.querySelector('input[name=tpMode]:checked') || {}).value || 'merge';
    if (mode === 'replace' && !confirm('整体替换会清空本机现有的合规规则与自定义模板（建议先「导出基线包」备份）。继续？')) return;
    const r = U.applyTeamPack(parsed.pack, mode);
    if (!r || !r.ok) { toast('导入失败：' + ((r && r.error) || '未知错误')); return; }
    toast('已导入：规则 ' + r.applied.rules + ' 条、合规模板 ' + r.applied.templates + ' 套、配置模板 ' + r.applied.cfgTemplates + ' 个（'
      + (r.mode === 'replace' ? '整体替换' : '合并') + '）');
    close();
    try { openComplianceCheck(); } catch (e) { /* 打开失败不影响导入结果 */ }
  };
  setTimeout(() => { if (document.body.contains(ov)) ta.focus(); }, 200);
}

/* ================= 配置合规基线检查（本地规则扫描备份库） ================= */
function openComplianceCheck() {
  if (!window.topoConfigBackup) { toast('配置合规检查需要桌面版（Electron）环境'); return; }
  if (!U.complianceRules) U.loadComplianceRules();
  const root = $('#modalRoot');
  const ov = document.createElement('div');
  ov.className = 'overlay';
  ov.innerHTML = `
    <div class="modal" role="dialog" style="width:880px;height:82vh;display:flex;flex-direction:column">
      <h3>配置合规基线检查</h3>
      <div class="m-sub">对配置备份库中各地址的<b>最新备份</b>执行本地规则扫描（纯本机，不上传）。内置多套基线模板（等保通用 / 最小快速 / 华为 / 思科 / 接入层），也可把当前规则<b>另存为模板</b>，按需加载后扫描；监控「自动合规」同样使用下方当前规则集。规则为逐行正则（不区分大小写）：「必须存在」无命中即违规，「禁止出现」命中即违规。</div>
      <div class="comp-tpl">
        <span class="comp-tpl-label">模板</span>
        <select id="compTpl"></select>
        <button type="button" class="tb" data-act="tplload" title="把选中模板加载到下方规则编辑器（并设为当前规则集）">加载</button>
        <button type="button" class="tb" data-act="tplsave" title="把下方当前规则保存为一套自定义模板（可保存多套，同名覆盖）">另存为模板…</button>
        <button type="button" class="tb" data-act="tpldel" title="删除选中的自定义模板（内置模板不可删）">删除模板</button>
        <span style="flex:1"></span>
        <button type="button" class="tb" data-act="packexport" title="把当前规则集 + 自定义合规模板 + 自定义配置模板打包成 JSON 基线包，发给同事导入即可对齐">导出基线包…</button>
        <button type="button" class="tb" data-act="packimport" title="导入同事发来的基线包 JSON（导入前逐项清洗：坏正则丢弃并计数）">导入基线包…</button>
      </div>
      <div class="comp-rules" id="compRules"></div>
      <div class="m-actions" style="justify-content:flex-start;margin:8px 0">
        <button type="button" class="tb" data-act="addrule">＋ 添加规则</button>
        <button type="button" class="tb" data-act="reset">恢复默认规则</button>
        <span style="flex:1"></span>
        <button type="button" class="tb" data-act="aifix" title="调用大模型为违规项生成修复命令序列（发送到「AI 设置」中配置的服务；执行前请人工核对）">AI 修复建议</button>
        <button type="button" class="tb" data-act="export" disabled title="将最近一次扫描结果导出为 Excel/CSV">导出报告</button>
        <button type="button" class="tb primary" data-act="run">保存规则并扫描备份库</button>
        <button type="button" class="tb" data-act="close">关闭</button>
      </div>
      <div id="compResults" style="flex:1;overflow:auto;border-top:1px solid var(--border);padding-top:8px"><div class="bk-empty">点击「保存规则并扫描备份库」开始检查。</div></div>
    </div>`;
  root.appendChild(ov);
  ov.tabIndex = -1; ov.focus();
  const close = () => ov.remove();
  ov.addEventListener('pointerdown', (e) => { if (e.target === ov) close(); });
  ov.addEventListener('keydown', (e) => { if (e.key === 'Escape') { e.stopPropagation(); close(); } });

  const rulesEl = ov.querySelector('#compRules');
  const resEl = ov.querySelector('#compResults');
  const ruleRow = (r) => `
    <div class="comp-rule">
      <input type="checkbox" class="cr-on"${r.enabled !== false ? ' checked' : ''} title="启用该规则"/>
      <input class="cr-name" type="text" value="${U.escHtml(r.name || '')}" placeholder="规则名称"/>
      <select class="cr-negate" title="规则类型">
        <option value="0"${!r.negate ? ' selected' : ''}>必须存在</option>
        <option value="1"${r.negate ? ' selected' : ''}>禁止出现</option>
      </select>
      <input class="cr-pat" type="text" value="${U.escHtml(r.pattern || '')}" placeholder="逐行正则，如 ntp|telnet server enable" spellcheck="false"/>
      <button type="button" class="tb icon cr-del" title="删除规则">✕</button>
    </div>`;
  const renderRules = () => {
    // 规则按 group 顺序分组显示（相邻同名组只插一条分割线；无组名的规则不分组）
    let lastGroup = null;
    let html = '<div class="comp-head"><span>启用</span><span>名称</span><span>类型</span><span>逐行正则</span><span></span></div>';
    for (const r of U.complianceRules) {
      const g = (r && r.group) || '';
      if (g && g !== lastGroup) html += `<div class="comp-grp">${U.escHtml(g)}</div>`;
      lastGroup = g;
      html += ruleRow(r);
    }
    rulesEl.innerHTML = html;
    rulesEl.querySelectorAll('.comp-rule').forEach((el, i) => {
      el.querySelector('.cr-del').onclick = () => { U.complianceRules.splice(i, 1); renderRules(); };
    });
  };
  renderRules();
  const collectRules = () => {
    const rows = [...rulesEl.querySelectorAll('.comp-rule')].map((el, i) => ({
      id: (U.complianceRules[i] && U.complianceRules[i].id) || ('cr' + (i + 1)),
      name: el.querySelector('.cr-name').value.trim(),
      pattern: el.querySelector('.cr-pat').value.trim(),
      negate: el.querySelector('.cr-negate').value === '1',
      enabled: el.querySelector('.cr-on').checked,
      group: (U.complianceRules[i] && U.complianceRules[i].group) || '',
      note: (U.complianceRules[i] && U.complianceRules[i].note) || ''
    }));
    return U.saveComplianceRules(rows);
  };
  // ---- 模板：内置基线包 + 自定义模板（多套保存、按需加载；加载即设为当前规则集并持久化） ----
  U.loadComplianceTemplates();
  const tplSel = ov.querySelector('#compTpl');
  const renderTplSel = () => {
    const cur = tplSel.value;
    const builtins = U.COMPLIANCE_PACKS.map(p =>
      `<option value="builtin:${U.escHtml(p.key)}" title="${U.escHtml(p.desc || '')}">${U.escHtml(p.name)}（${p.rules.length} 条）</option>`).join('');
    const users = U.complianceTemplates.map(t =>
      `<option value="user:${U.escHtml(t.name)}">${U.escHtml(t.name)}（${t.rules.length} 条）</option>`).join('');
    tplSel.innerHTML = (builtins ? `<optgroup label="内置模板">${builtins}</optgroup>` : '')
      + (users ? `<optgroup label="我的模板">${users}</optgroup>` : '');
    if (cur && [...tplSel.options].some(o => o.value === cur)) tplSel.value = cur;
  };
  renderTplSel();
  ov.querySelector('[data-act=tplload]').onclick = () => {
    const v = tplSel.value || '';
    let rules = null, label = '';
    if (v.startsWith('builtin:')) {
      const p = U.COMPLIANCE_PACKS.find(x => x.key === v.slice(8));
      if (!p) return;
      rules = p.rules; label = p.name;
    } else if (v.startsWith('user:')) {
      const t = U.complianceTemplates.find(x => x.name === v.slice(5));
      if (!t) return;
      rules = t.rules; label = t.name;
    }
    if (!rules) return;
    U.saveComplianceRules(rules); // 加载即设为当前规则集（自动合规与扫描共用）
    renderRules();
    toast('已加载模板「' + label + '」（' + U.complianceRules.length + ' 条规则），点「保存规则并扫描备份库」开始检查');
  };
  // 团队基线包：导出当前规则集 + 自定义模板；导入见 openTeamPackImport
  ov.querySelector('[data-act=packexport]').onclick = () => {
    const pack = U.buildTeamPack({ rules: collectRules() });   // 用编辑器里的当前规则（含未保存的改动）
    U.download('NetTopo基线包_' + U.fmtDate() + '.json', new Blob([JSON.stringify(pack, null, 2)], { type: 'application/json' }));
    toast('已导出基线包：规则 ' + pack.compliance.rules.length + ' 条、合规模板 ' + pack.compliance.templates.length + ' 套、配置模板 ' + Object.keys(pack.cfgTemplates).length + ' 个');
  };
  ov.querySelector('[data-act=packimport]').onclick = () => openTeamPackImport();
  ov.querySelector('[data-act=tplsave]').onclick = () => {
    const cur = collectRules();
    if (!cur.length) { toast('当前规则为空，无法保存为模板'); return; }
    openModal({
      title: '把当前规则保存为模板',
      sub: '同名模板会被覆盖；模板保存后不影响当前规则集，可随时在「模板」下拉中加载',
      fields: [{ name: 'name', label: '模板名称', value: '', ph: '如：等保三级-2026 / 核心层基线' }],
      submit: '保存模板',
      onSubmit: (v2) => {
        const name = String(v2.name || '').trim().slice(0, 32);
        if (!name) { toast('模板名称不能为空'); return; }
        U.saveComplianceTemplate(name, cur);
        renderTplSel();
        const v3 = 'user:' + name;
        if ([...tplSel.options].some(o => o.value === v3)) tplSel.value = v3;
        toast('已保存模板「' + name + '」（' + cur.length + ' 条规则）');
      }
    });
  };
  ov.querySelector('[data-act=tpldel]').onclick = async () => {
    const v = tplSel.value || '';
    if (!v.startsWith('user:')) { toast('请先在下拉中选择一套自定义模板（内置模板不可删除）'); return; }
    const name = v.slice(5);
    if (!(await confirmBox('删除自定义模板「' + name + '」？当前规则集不受影响。'))) return;
    U.deleteComplianceTemplate(name);
    renderTplSel();
    toast('已删除模板「' + name + '」');
  };
  ov.querySelector('[data-act=addrule]').onclick = () => {
    U.complianceRules.push({ id: 'cr' + Date.now(), name: '', pattern: '', negate: false, enabled: true, note: '' });
    renderRules();
    const els = rulesEl.querySelectorAll('.comp-rule');
    if (els.length) els[els.length - 1].querySelector('.cr-name').focus();
  };
  ov.querySelector('[data-act=reset]').onclick = () => {
    U.saveComplianceRules(U.COMPLIANCE_DEFAULT_RULES);
    renderRules();
    toast('已恢复默认规则');
  };
  ov.querySelector('[data-act=close]').onclick = close;
  const exportBtn = ov.querySelector('[data-act=export]');
  const aiFixBtn = ov.querySelector('[data-act=aifix]');
  let lastScan = null; // 最近一次扫描结果（[{device, host, time, rep}]），供导出
  /** 汇总违规清单文本（AI 修复建议用）：按设备列出违规规则与定位行 */
  const buildViolationsText = () => {
    if (!lastScan || !lastScan.length) return null;
    const parts = [];
    let count = 0;
    for (const { device, host, time, rep } of lastScan) {
      if (!rep || !rep.failed) continue;
      const fails = (rep.results || []).filter(r => !r.pass);
      if (!fails.length) continue;
      parts.push('【设备】' + device + '（' + host + '） 备份时间：' + time);
      for (const f of fails) {
        count++;
        parts.push('- 违规规则「' + f.name + '」（' + (f.negate ? '禁止出现' : '必须存在') + '）：'
          + (f.negate ? ('违规行：' + (f.lines[0] || '')) : ('未找到匹配行' + (f.note ? '；' + f.note : ''))));
      }
    }
    return count ? { text: parts.join('\n'), count } : null;
  };
  aiFixBtn.onclick = () => {
    const v = buildViolationsText();
    if (!v) { toast('请先执行扫描，且需存在违规项'); return; }
    if (!window.topoAI || !window.topoAI.analyze) { toast('AI 功能需要桌面版（Electron）环境'); return; }
    openAiAnalysis('compliance', { title: v.count + ' 条违规 · ' + U.fmtDate(), load: async () => v.text });
  };
  exportBtn.onclick = () => {
    if (!lastScan || !lastScan.length) { toast('请先执行一次扫描'); return; }
    const rows = U.buildComplianceReportRows(lastScan).map(r => r.map(U.sanitizeCell));
    if (window.XLSX) {
      const ws = window.XLSX.utils.aoa_to_sheet(rows);
      const wb = window.XLSX.utils.book_new();
      window.XLSX.utils.book_append_sheet(wb, ws, '合规检查');
      const buf = window.XLSX.write(wb, { type: 'array', bookType: 'xlsx' });
      U.download(`合规检查报告_${U.fmtDate()}.xlsx`, new Blob([buf], { type: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet' }));
    } else {
      U.download(`合规检查报告_${U.fmtDate()}.csv`, new Blob([U.buildCSV(rows)], { type: 'text/csv;charset=utf-8' }));
    }
    toast('已导出合规检查报告');
  };
  ov.querySelector('[data-act=run]').onclick = async () => {
    const rules = collectRules();
    if (!rules.length) { toast('请至少配置一条启用的规则（名称与正则需填写，正则需合法）'); return; }
    renderRules();
    resEl.innerHTML = '<div class="bk-empty">正在扫描备份库…</div>';
    let hosts = [];
    try { const r = await window.topoConfigBackup.hosts(); hosts = (r && r.items) || []; } catch (e) { hosts = []; }
    if (!hosts.length) { resEl.innerHTML = '<div class="bk-empty">备份库为空：先在「设备监控」中开启「自动备份」生成配置备份</div>'; return; }
    const rows = [];
    for (const h of hosts) {
      let rep = null;
      try {
        const rd = await window.topoConfigBackup.read(h.device, h.host, h.last);
        if (rd && rd.ok) rep = U.checkCompliance(rd.content, rules);
      } catch (e) { rep = null; }
      rows.push({ h, rep });
    }
    const bad = rows.filter(r => r.rep && r.rep.failed > 0).length;
    lastScan = rows.map(({ h, rep }) => ({ device: h.device, host: h.host, time: h.lastAt ? U.fmtDateTime(new Date(h.lastAt)) : '', rep }));
    exportBtn.disabled = false;
    resEl.innerHTML = `<div class="comp-total">共 ${rows.length} 个地址，<b style="color:${bad ? 'var(--danger)' : 'var(--text)'}">${bad} 个存在违规项</b>（鼠标悬停规则可查看命中行）</div>` +
      rows.map(({ h, rep }) => {
        if (!rep) return `<div class="comp-dev"><div class="comp-dev-h"><b>${U.escHtml(h.device)}</b> <span class="comp-host">${U.escHtml(h.host)}</span><span class="comp-chip fail">读取备份失败</span></div></div>`;
        const chips = rep.results.map(r => {
          const tip = r.pass ? (r.lines[0] || r.note || '') : (r.negate ? ('违规行：' + (r.lines[0] || '')) : ('未找到匹配行。' + (r.note || '')));
          return `<span class="comp-chip ${r.pass ? 'pass' : 'fail'}" title="${U.escHtml(tip)}">${r.pass ? '✓' : '✗'} ${U.escHtml(r.name)}</span>`;
        }).join('');
        return `<div class="comp-dev"><div class="comp-dev-h"><b>${U.escHtml(h.device)}</b> <span class="comp-host">${U.escHtml(h.host)}</span><span class="comp-sum">${rep.passed}/${rep.passed + rep.failed} 项通过 · ${U.fmtDateTime(new Date(h.lastAt))}</span></div><div class="comp-chips">${chips}</div></div>`;
      }).join('');
  };
}

/* ================= 监控中心总览（设备状态 + 告警历史 + 备份差异） ================= */
/* ================= 本机诊断工具箱（Ping / 路由跟踪 / TCP 端口 / DNS） ================= */
/** 从本机对目标发起诊断；外部命令与网络探测全部在主进程完成（js/diag.js） */
function openDiagTools(prefillHost) {
  if (!window.topoDiag || !window.topoDiag.ping) { toast('诊断工具箱需要桌面版（Electron）环境'); return; }
  const selNode = state.sel && state.sel.kind === 'node' ? state.nodes.find(x => x.id === state.sel.id) : null;
  const defHost = String(prefillHost || (selNode && (selNode.mgmt || U.nodeMgmts(selNode)[0])) || '').trim();
  const root = $('#modalRoot');
  const ov = document.createElement('div');
  ov.className = 'overlay';
  ov.innerHTML = `
    <div class="modal" role="dialog" style="width:700px">
      <h3>网络诊断工具箱</h3>
      <div class="m-sub">从本机对目标发起诊断：Ping 测速 / 路由跟踪 / TCP 端口批量探测 / DNS 解析 / 网段存活扫描 / SNMP Walk。诊断经本机网络发出（与设备监控的探测相互独立）。</div>
      <div class="frow"><div class="frow-inline">
        <div class="frow" style="flex:2"><label>目标主机</label><input id="dgHost" type="text" placeholder="IP 或主机名" value="${U.escHtml(defHost)}" autocomplete="off" spellcheck="false"/></div>
        <div class="frow"><label>工具</label>
          <select id="dgTool">
            <option value="ping">Ping</option>
            <option value="trace">路由跟踪</option>
            <option value="tcp">端口扫描</option>
            <option value="dns">DNS 查询</option>
            <option value="subnet">网段扫描</option>
            <option value="snmp">SNMP Walk</option>
          </select>
        </div>
        <div class="frow" id="dgCountRow"><label>次数</label><input id="dgCount" type="number" min="1" max="10" value="4" style="width:64px"/></div>
        <div class="frow" id="dgPortsRow" style="display:none"><label>端口</label><input id="dgPorts" type="text" value="22,80,443,3389,8080" style="width:230px" title="逗号分隔，支持区间 8000-8002，最多 256 个" spellcheck="false"/></div>
        <div class="frow" id="dgTargetsRow" style="display:none"><label>网段</label><input id="dgTargets" type="text" value="192.168.1.0/24" style="width:190px" title="支持 CIDR（192.168.1.0/24）、区间（192.168.1.10-20）、单 IP，逗号分隔混合；总量封顶 4096" spellcheck="false"/></div>
        <label id="dgPtrRow" style="display:none;align-items:center;gap:4px;margin-bottom:4px"><input id="dgPtr" type="checkbox"/>PTR 反查</label>
        <div class="frow" id="dgCommRow" style="display:none;gap:6px;align-items:flex-end;flex-wrap:wrap"><label>SNMP</label>
          <select id="dgSnmpSec" style="width:76px"><option value="v2c">v2c</option><option value="v3">v3</option></select>
          <input id="dgComm" type="text" value="public" style="width:90px" spellcheck="false" title="v2c 团体名"/>
          <input id="dgSnmpPort" type="number" min="1" max="65535" value="161" style="width:72px" spellcheck="false" title="SNMP UDP 端口（默认 161；设备端口映射/非标端口填此）"/>
          <input id="dgV3User" type="text" placeholder="v3 用户名" style="width:110px;display:none" spellcheck="false" autocomplete="off"/>
          <button type="button" class="tb" id="dgV3Btn" style="display:none;padding:3px 10px;font-size:11.5px">v3 口令…</button>
        </div>
        <div class="frow" id="dgOidRow" style="display:none"><label>OID 前缀</label><input id="dgOid" type="text" value="1.3.6.1.2.1.1" style="width:150px" spellcheck="false"/></div>
        <div class="frow" id="dgOidPresetRow" style="display:none"><label>常用</label>
          <select id="dgOidPreset">
            <option value="1.3.6.1.2.1.1">系统信息（system）</option>
            <option value="1.3.6.1.2.1.2.2.1.2">接口名（ifDescr）</option>
            <option value="1.3.6.1.2.1.4.22.1.2">ARP 表（ipNetToMedia）</option>
            <option value="1.3.6.1.2.1.2.2.1.8">接口状态（ifOperStatus）</option>
          </select>
        </div>
      </div></div>
      <div class="frow" style="display:flex;gap:8px;align-items:center">
        <button type="button" class="tb primary" id="dgRun">执行</button>
        <span id="dgHint" class="m-sub" style="margin:0"></span>
      </div>
      <pre id="dgOut" style="max-height:40vh;overflow:auto;background:var(--panel2);border:1px solid var(--border);border-radius:8px;padding:10px;font:11.5px/1.7 Consolas,monospace;white-space:pre-wrap;word-break:break-all;margin:8px 0 0"></pre>
      <div class="m-actions">
        <button type="button" class="tb" data-act="clear">清空</button>
        <button type="button" class="tb" data-act="close">关闭</button>
      </div>
    </div>`;
  root.appendChild(ov);
  ov.tabIndex = -1; ov.focus();
  const close = () => ov.remove();
  ov.addEventListener('pointerdown', (e) => { if (e.target === ov) close(); });
  ov.addEventListener('keydown', (e) => { if (e.key === 'Escape') { e.stopPropagation(); close(); } });
  ov.querySelector('[data-act=close]').onclick = close;
  ov.querySelector('[data-act=clear]').onclick = () => { ov.querySelector('#dgOut').textContent = ''; };
  const toolEl = ov.querySelector('#dgTool');
  toolEl.addEventListener('change', () => {
    const v = toolEl.value;
    ov.querySelector('#dgCountRow').style.display = v === 'ping' ? '' : 'none';
    ov.querySelector('#dgPortsRow').style.display = v === 'tcp' ? '' : 'none';
    ov.querySelector('#dgTargetsRow').style.display = v === 'subnet' ? '' : 'none';
    ov.querySelector('#dgPtrRow').style.display = v === 'subnet' ? 'flex' : 'none';
    ov.querySelector('#dgCommRow').style.display = v === 'snmp' ? '' : 'none';
    ov.querySelector('#dgOidRow').style.display = v === 'snmp' ? '' : 'none';
    ov.querySelector('#dgOidPresetRow').style.display = v === 'snmp' ? '' : 'none';
  });
  ov.querySelector('#dgOidPreset').addEventListener('change', (e) => {
    ov.querySelector('#dgOid').value = e.target.value;
  });
  // SNMP 安全模式：v2c 团体名 / v3 用户名 + 口令对话框（口令仅本次会话内存，不落 localStorage）
  const dgV3 = { authProto: 'sha', authPass: '', privProto: 'aes', privPass: '' };
  const dgSecEl = ov.querySelector('#dgSnmpSec');
  const dgApplySec = () => {
    const isV3 = dgSecEl.value === 'v3';
    ov.querySelector('#dgComm').style.display = isV3 ? 'none' : '';
    ov.querySelector('#dgV3User').style.display = isV3 ? '' : 'none';
    ov.querySelector('#dgV3Btn').style.display = isV3 ? '' : 'none';
  };
  dgSecEl.addEventListener('change', dgApplySec);
  dgApplySec();
  ov.querySelector('#dgV3Btn').onclick = () => {
    openSnmpV3SecretDialog(dgV3, (v) => { Object.assign(dgV3, v); ov.querySelector('#dgV3Btn').textContent = v.authPass ? 'v3 口令已设' : 'v3 口令…'; });
  };
  const out = ov.querySelector('#dgOut');
  const hint = ov.querySelector('#dgHint');
  const runBtn = ov.querySelector('#dgRun');
  const append = (s) => {
    out.textContent += (out.textContent ? '\n' : '') + String(s == null ? '' : s);
    out.scrollTop = out.scrollHeight;
  };
  let busy = false;
  const run = async () => {
    if (busy) return;
    const host = ov.querySelector('#dgHost').value.trim();
    const tool = toolEl.value;
    if (!host && tool !== 'subnet') { toast('请填写目标主机（IP 或主机名）'); return; }
    const toolName = { ping: 'Ping', trace: '路由跟踪', tcp: '端口扫描', dns: 'DNS 查询', subnet: '网段扫描', snmp: 'SNMP Walk' }[tool] || tool;
    busy = true; runBtn.disabled = true; hint.textContent = '执行中…';
    append('');
    append('$ ' + toolName + ' ' + (tool === 'subnet' ? ov.querySelector('#dgTargets').value.trim() : host) + '（' + U.fmtDateTime(new Date()).slice(11) + '）');
    try {
      if (tool === 'ping') {
        const r = await window.topoDiag.ping({ host, count: parseInt(ov.querySelector('#dgCount').value, 10) || 4 });
        append(r.output || '（无输出）' + (r.error ? '：' + r.error : ''));
        if (r.stats) {
          const s = r.stats;
          append('—— 统计：发送 ' + s.sent + '，接收 ' + s.received + '，丢包 ' + s.lostPct + '%' + (s.avg != null ? '，平均 ' + s.avg + 'ms' : ''));
        } else if (!r.ok) append('—— 失败：' + (r.error || '未知'));
      } else if (tool === 'trace') {
        append('路由跟踪进行中（最长约 1 分钟）…');
        const r = await window.topoDiag.trace({ host });
        append(r.output || '（无输出）');
        if (!r.ok) append('—— 失败：' + (r.error || '未知'));
      } else if (tool === 'tcp') {
        const r = await window.topoDiag.tcp({ host, ports: ov.querySelector('#dgPorts').value });
        if (!r.ok) append('—— 失败：' + (r.error || '未知'));
        else {
          for (const x of r.results) append('  ' + x.port + (x.open ? '  开放（' + x.ms + 'ms）' : '  关闭'));
          const open = r.results.filter(x => x.open);
          append('—— 共 ' + r.results.length + ' 个端口，开放 ' + open.length + ' 个' + (open.length ? '：' + open.map(x => x.port).join(', ') : ''));
        }
      } else if (tool === 'dns') {
        const r = await window.topoDiag.dns({ host });
        if (r.error) append('—— ' + r.error);
        append(r.addresses.length ? 'A 记录：' + r.addresses.join('，') : (r.error ? '' : '（无 A 记录）'));
        if (r.cname) append('CNAME：' + r.cname);
        if (r.reverse.length) append('PTR 反查：' + r.reverse.join('，'));
      } else if (tool === 'subnet') {
        const r = await window.topoDiag.subnetScan({
          targets: ov.querySelector('#dgTargets').value,
          resolvePtr: ov.querySelector('#dgPtr').checked
        });
        if (!r.ok) append('—— 失败：' + (r.error || '未知'));
        else {
          for (const a of r.alive) append('  ' + a.ip.padEnd(16) + (a.ms != null ? String(a.ms).padStart(5) + 'ms  ' : '          ') + (a.mac ? a.mac + '  ' : '') + (a.ptr || ''));
          append('—— 存活 ' + r.alive.length + '，无响应 ' + r.dead + '（ICMP 被禁ping的主机不会出现）');
        }
      } else if (tool === 'snmp') {
        const walkReq = { host, oid: ov.querySelector('#dgOid').value.trim(), port: (() => { const v = parseInt(ov.querySelector('#dgSnmpPort').value, 10); return (v > 0 && v <= 65535) ? v : 161; })() };
        if (dgSecEl.value === 'v3') {
          walkReq.version = 'v3';
          walkReq.v3User = ov.querySelector('#dgV3User').value.trim();
          Object.assign(walkReq, { v3AuthProto: dgV3.authProto, v3AuthPass: dgV3.authPass, v3PrivProto: dgV3.privProto, v3PrivPass: dgV3.privPass });
        } else {
          walkReq.community = ov.querySelector('#dgComm').value.trim() || 'public';
        }
        const r = await window.topoDiag.snmpWalk(walkReq);
        if (!r.ok && !(r.varbinds || []).length) append('—— 失败：' + (r.error || '未知') + '（请核对设备已启用 SNMP 且团体名正确）');
        for (const vb of (r.varbinds || [])) append('  ' + vb.oid + ' = ' + String(vb.value));
        append('—— 共 ' + (r.varbinds || []).length + ' 个绑定' + ((r.varbinds || []).length >= 512 ? '（已达单次上限）' : ''));
      }
    } catch (e) { append('—— 异常：' + String((e && e.message) || e)); }
    busy = false; runBtn.disabled = false; hint.textContent = '';
  };
  runBtn.onclick = run;
  ov.querySelector('#dgHost').addEventListener('keydown', (e) => { if (e.key === 'Enter') { e.preventDefault(); run(); } });
  setTimeout(() => { if (document.body.contains(ov)) ov.querySelector('#dgHost').focus(); }, 250);
}

function openMonitorCenter() {
  const bridge = monitorBridge();
  if (!bridge || !bridge.overview) { toast('监控中心需要桌面版（Electron）环境'); return; }
  const root = $('#modalRoot');
  const ov = document.createElement('div');
  ov.className = 'overlay';
  ov.innerHTML = `
    <div class="modal mc-dialog" role="dialog" style="width:960px;height:82vh">
      <h3>监控中心</h3>
      <div class="m-sub">所有设备的监控状态、告警事件与配置备份差异一览（实时刷新）。</div>
      <div class="mc-stats">
        <div class="mc-stat"><b id="mcSTotal">0</b><span>监控任务</span></div>
        <div class="mc-stat s-ok"><b id="mcSOk">0</b><span>在线</span></div>
        <div class="mc-stat s-off"><b id="mcSOff">0</b><span>离线</span></div>
        <div class="mc-stat s-alert"><b id="mcSAlert">0</b><span>告警中</span></div>
        <div class="mc-stat"><b id="mcSBak">0</b><span>备份设备</span></div>
      </div>
      <div class="mc-uptime" id="mcUptime"></div>
      <div class="mc-main">
        <div class="mc-col">
          <div class="mc-h">设备监控状态</div>
          <div class="mc-jobs" id="mcJobs"></div>
        </div>
        <div class="mc-col">
          <div class="mc-tabs">
            <button type="button" class="mc-tab on" data-pane="events">事件时间线<span id="mcUnack" class="mc-badge" hidden></span></button>
            <button type="button" class="mc-tab" data-pane="baks">配置备份</button>
            <button type="button" class="mc-tab" data-pane="ifaces">接口流量</button>
            <button type="button" class="mc-tab" data-pane="perf">性能</button>
            <button type="button" class="mc-tab" data-pane="links">链路<span id="mcLinkBad" class="mc-badge" hidden></span></button>
            <span id="mcFilter" class="mc-filt" hidden></span>
          </div>
          <div class="mc-pane" data-pane="events">
            <div class="mc-events" id="mcEvents"></div>
          </div>
          <div class="mc-pane" data-pane="baks" hidden>
            <div class="mc-baks" id="mcBaks"></div>
          </div>
          <div class="mc-pane" data-pane="ifaces" hidden>
            <div class="mc-ifaces" id="mcIfaces"></div>
          </div>
          <div class="mc-pane" data-pane="perf" hidden>
            <div class="mc-perfs" id="mcPerfs"></div>
          </div>
          <div class="mc-pane" data-pane="links" hidden>
            <div class="mc-links" id="mcLinks"></div>
          </div>
        </div>
      </div>
      <div class="m-actions">
        <button type="button" class="tb" data-act="daily" title="汇总当前监控状态、近期事件与在线率，交大模型生成中文巡检日报（数据发送到「AI 设置」中配置的服务）；定时自动生成可在「AI ▾ 巡检日报定时…」配置">AI 巡检日报</button>
        <button type="button" class="tb" data-act="export" title="导出全部设备的 SSH 指标采样（磁盘/内存/负载）与 HTTP 探测 / 证书历史为 CSV">导出巡检数据</button>
        <button type="button" class="tb" data-act="trust" title="查看已自动信任的 SSH 主机指纹，可撤销（后续连接按首次连接重新确认）">信任的主机</button>
        <button type="button" class="tb" data-act="refresh">刷新</button>
        <button type="button" class="tb" data-act="close">关闭</button>
      </div>
    </div>`;
  root.appendChild(ov);
  ov.tabIndex = -1; ov.focus();
  const mcSubs = []; // ipc 订阅退订函数：关闭弹窗时全部注销（onX 每次调用都新增监听器，反复打开会累积）
  const close = () => { linkViewRefreshers.delete(linkCenterRefresh); while (mcSubs.length) { try { mcSubs.pop()(); } catch (e) { /* ignore */ } } ov.remove(); };
  ov.addEventListener('pointerdown', (e) => { if (e.target === ov) close(); });
  ov.addEventListener('keydown', (e) => { if (e.key === 'Escape') { e.stopPropagation(); close(); } });
  ov.querySelector('[data-act=close]').onclick = close;
  ov.querySelector('[data-act=refresh]').onclick = load;
  // AI 巡检日报：聚合监控快照 → AI 生成中文日报（复用 AI 解析弹窗，结果入「分析记录」）
  ov.querySelector('[data-act=daily]').onclick = async () => {
    if (!window.topoAI || !window.topoAI.analyze) { toast('AI 功能需要桌面版（Electron）环境'); return; }
    let text = '';
    try { text = await buildDailySnapshot(); } catch (e) { toast('采集巡检数据失败：' + String((e && e.message) || e)); return; }
    openAiAnalysis('daily', { title: U.fmtDateTime(new Date()), load: async () => text });
  };
  // 巡检数据导出：全部设备的 SSH 指标采样 + HTTP 探测/证书历史 → CSV
  ov.querySelector('[data-act=export]').onclick = async () => {
    try {
      const o = await bridge.overview();
      const jobs = (o && o.ok && o.jobs) || [];
      if (!jobs.length) { toast('暂无监控任务数据'); return; }
      const histByJob = {};
      for (const j of jobs) {
        const one = {};
        if (j.metrics && bridge.metricHistory) { try { const r = await bridge.metricHistory(j.key); if (r && r.ok) one.metric = r; } catch (e) { /* ignore */ } }
        if (j.httpProbe && bridge.httpHistory) { try { const r = await bridge.httpHistory(j.key); if (r && r.ok) one.http = r; } catch (e) { /* ignore */ } }
        histByJob[j.key] = one;
      }
      const exp = U.buildInspectionExport(jobs, histByJob);
      if (!exp.rows.length) { toast('暂无可导出的采样数据（等待指标 / HTTP 采集产生首批数据）'); return; }
      U.download('巡检数据_' + U.fmtDate() + '.csv', new Blob([U.buildCSV([exp.header].concat(exp.rows))], { type: 'text/csv;charset=utf-8' }));
      toast('已导出巡检数据 CSV（' + exp.rows.length + ' 行）');
    } catch (e) { toast('导出失败：' + String((e && e.message) || e)); }
  };
  /** 组装巡检数据快照文本：概览统计 + 设备明细 + 近期事件 + 近 7 天在线率 */
  const buildDailySnapshot = async () => {
    const o = await bridge.overview();
    if (!o || !o.ok) throw new Error((o && o.error) || '获取监控数据失败');
    const jobs = o.jobs || [];
    const evs = o.events || [];
    const lines = [];
    const statOk = jobs.filter(j => !j.alert && j.probeOk !== false && j.state === 'monitoring').length;
    const off = jobs.filter(j => j.probeOk === false);
    const alerting = jobs.filter(j => !!j.alert);
    lines.push('【概览】巡检时间：' + U.fmtDateTime(new Date()));
    lines.push('监控任务 ' + jobs.length + ' 台：在线 ' + statOk + '，离线 ' + off.length + '，告警中 ' + alerting.length
      + '，配置备份覆盖 ' + jobs.filter(j => j.backupEnabled).length + ' 台，启用自动合规 ' + jobs.filter(j => j.compliance).length + ' 台。');
    lines.push('');
    lines.push('【设备明细】');
    if (!jobs.length) lines.push('（无监控任务）');
    for (const j of jobs) {
      const bits = [];
      bits.push(j.probeOk === false ? '离线' : (j.alert ? '告警中' : (j.state === 'monitoring' ? '在线' : (j.state || '未知'))));
      if (j.probeLatency != null) bits.push('探测时延 ' + j.probeLatency + 'ms');
      if (j.alert) bits.push('命中告警关键字「' + j.alert + '」');
      if (j.backupEnabled) {
        bits.push('最近备份 ' + (j.backup && j.backup.at ? U.fmtDateTime(new Date(j.backup.at)) : '无')
          + (j.backup && j.backup.error ? '（失败：' + j.backup.error + '）' : (j.backup && j.backup.changed ? '（有变化）' : '')));
      } else bits.push('未启用自动备份');
      if (j.compliance) bits.push('合规 ' + (j.compliance.total - j.compliance.failed) + '/' + j.compliance.total + ' 项通过');
      if (j.lastPerf && (j.lastPerf.cpu != null || j.lastPerf.mem != null)) {
        bits.push('CPU ' + (j.lastPerf.cpu == null ? '—' : j.lastPerf.cpu + '%') + ' / 内存 ' + (j.lastPerf.mem == null ? '—' : j.lastPerf.mem + '%'));
      }
      if (j.lastPerf && j.lastPerf.temp != null) bits.push('温度 ' + j.lastPerf.temp + '℃' + (j.lastPerf.fanMin != null ? ' / 风扇 ' + j.lastPerf.fanMin + ' RPM' : ''));
      // SSH 指标与 HTTP 探测 / 证书（服务器管理采集项）
      if (j.metrics && j.lastMetric) {
        const lm = j.lastMetric;
        if (Array.isArray(lm.disks) && lm.disks.length) {
          bits.push('磁盘 ' + lm.disks.map(d => (d.mount || '?') + ' ' + d.pct + '%').join('，'));
        }
        if (lm.mem != null) bits.push('内存(SSH) ' + lm.mem + '%');
        if (lm.load && lm.load.l1 != null) bits.push('负载 ' + lm.load.l1 + '/' + lm.load.l5 + '/' + lm.load.l15);
      }
      if (j.httpProbe) {
        bits.push('HTTP ' + (j.httpOk ? '正常' : '失败') + (j.certDays != null ? '，证书剩余 ' + j.certDays + ' 天' : ''));
      }
      lines.push('- ' + (j.name || j.deviceId || '?') + '（' + j.host + '）：' + bits.join('；'));
    }
    lines.push('');
    const byType = {};
    for (const e of evs) byType[e.type] = (byType[e.type] || 0) + 1;
    lines.push('【近期事件】共 ' + evs.length + ' 条，按类型：' + (Object.entries(byType).map(([t, n]) => (evTypeLabel[t] || t) + ' ' + n).join('、') || '无'));
    for (const e of evs.slice(0, 20)) {
      lines.push('- ' + U.fmtDateTime(new Date(e.ts)) + ' [' + (e.name || e.deviceId || '?') + '] ' + (evTypeLabel[e.type] || e.type || '事件') + '：' + (e.detail || ''));
    }
    lines.push('');
    lines.push('【近 7 天在线率】');
    try {
      const up = await bridge.uptime();
      const series = (up && up.ok && up.series) || {};
      const keys = Object.keys(series);
      if (!keys.length) { lines.push('-（暂无在线率采样数据）'); }
      else {
        const jobByKey = {};
        for (const j of jobs) jobByKey[j.key] = j;
        for (const key of keys) {
          const arr = series[key] || [];
          if (!arr.length) continue;
          const okPts = arr.filter(p => p[1] === 1).length;
          const j = jobByKey[key];
          lines.push('- ' + ((j && (j.name || j.host)) || key) + '：' + Math.round(okPts / arr.length * 100) + '%（' + arr.length + ' 个采样）');
        }
      }
    } catch (e) { lines.push('-（在线率数据不可用）'); }
    return lines.join('\n');
  };
  // 已信任主机指纹管理：列出 TOFU 信任库（host → SHA256 指纹），支持撤销
  if (bridge.trustList) {
    ov.querySelector('[data-act=trust]').onclick = async () => {
      let r = null;
      try { r = await bridge.trustList(); } catch (e) { r = null; }
      const items = (r && r.ok && Array.isArray(r.items)) ? r.items : [];
      const tRoot = $('#modalRoot');
      const tOv = document.createElement('div');
      tOv.className = 'overlay';
      tOv.innerHTML = `
        <div class="modal" role="dialog" style="width:640px">
          <h3>已信任的主机指纹</h3>
          <div class="m-sub">SSH 首次连接时自动信任并钉扎的主机指纹（TOFU）。设备更换硬件或重装系统导致指纹变化被拒连时，可在此撤销后重新连接确认。</div>
          <div class="lb-files" id="trustList" style="max-height:50vh;overflow:auto">${items.length ? '' : '<div class="lb-empty">暂无已信任的主机</div>'}</div>
          <div class="m-actions">
            <button type="button" class="tb" data-act="tclose">关闭</button>
          </div>
        </div>`;
      tRoot.appendChild(tOv);
      const tClose = () => tOv.remove();
      tOv.addEventListener('pointerdown', (e2) => { if (e2.target === tOv) tClose(); });
      tOv.addEventListener('keydown', (e2) => { if (e2.key === 'Escape') { e2.stopPropagation(); tClose(); } });
      tOv.querySelector('[data-act=tclose]').onclick = tClose;
      const listEl = tOv.querySelector('#trustList');
      if (items.length) {
        listEl.innerHTML = items.map(it => `
          <div class="lb-file" style="cursor:default">
            <span class="nm">${U.escHtml(it.host)}</span>
            <span class="sub" style="font:11px/1.4 Consolas,monospace;word-break:break-all;max-width:360px">${U.escHtml(it.fp || '')}</span>
            <button type="button" class="tb trust-del" data-host="${U.escHtml(it.host)}" title="撤销该主机的信任指纹">撤销</button>
          </div>`).join('');
        listEl.querySelectorAll('.trust-del').forEach(btn => {
          btn.onclick = async () => {
            const host = btn.dataset.host;
            btn.disabled = true;
            try {
              await bridge.trustRevoke(host);
              // 主进程信任库与渲染层指纹记忆是两份存储：撤销时必须一并清掉渲染层那份，
              // 否则旧指纹仍会作为 expectFp 把连接挡在客户端（用户会觉得「撤销没用」）
              let purged = 0;
              try { purged = U.purgeFingerprintKeys(host, localStorage).length; } catch (e) { purged = 0; }
              btn.closest('.lb-file').remove();
              if (!listEl.querySelector('.lb-file')) listEl.innerHTML = '<div class="lb-empty">暂无已信任的主机</div>';
              toast('已撤销 ' + host + ' 的信任，下次连接将重新确认指纹' + (purged ? '（同时清理 ' + purged + ' 条本机指纹记忆）' : ''));
            } catch (e) { toast('撤销失败'); btn.disabled = false; }
          };
        });
      }
    };
  }
  const jobsEl = ov.querySelector('#mcJobs');
  const evsEl = ov.querySelector('#mcEvents');
  const baksEl = ov.querySelector('#mcBaks');
  // 事件时间线 / 配置备份 标签切换
  ov.querySelectorAll('.mc-tab').forEach(tab => {
    tab.onclick = () => {
      ov.querySelectorAll('.mc-tab').forEach(t => t.classList.toggle('on', t === tab));
      ov.querySelectorAll('.mc-pane').forEach(p => { p.hidden = p.dataset.pane !== tab.dataset.pane; });
    };
  });

  const stateIcon = (s) => {
    if (s && s.alert) return '<span class="mc-dot alert"></span>';
    if (s && s.probeOk === false) return '<span class="mc-dot off"></span>';
    if (s && s.state === 'monitoring') return '<span class="mc-dot ok"></span>';
    if (s && (s.state === 'connecting' || s.state === 'reconnecting')) return '<span class="mc-dot pending"></span>';
    if (s && s.state === 'error') return '<span class="mc-dot err"></span>';
    return '<span class="mc-dot none"></span>';
  };
  const evIcon = (t) => ({
    offline: '🔴', recovery: '🟢', alert: '🟠', 'alert-clear': '⚪',
    backup: '📦', 'backup-change': '📦', 'backup-error': '❌', compliance: '🛡️',
    'if-down': '🔻', 'if-up': '🔺', 'if-error': '⚠️', 'if-error-clear': '☑️', reboot: '🔄',
    metric: '📈', 'metric-clear': '📉', 'http-fail': '🌐', 'http-ok': '🌐', cert: '🔐', 'cert-clear': '🔓',
    trap: '📨', 'syslog-alert': '📋', deploy: '🚀', 'deploy-error': '💥', proto: '🔗', 'proto-clear': '🔗',
    'link-down': '🔌', 'link-up': '🔗'
  }[t] || '•');
  const evTypeLabel = {
    offline: '离线', recovery: '恢复', alert: '告警', 'alert-clear': '解除',
    backup: '备份', 'backup-change': '配置变化', 'backup-error': '备份失败', compliance: '合规',
    'if-down': '接口离线', 'if-up': '接口恢复', 'if-error': '接口错包', 'if-error-clear': '错包恢复', reboot: '设备重启',
    metric: '指标告警', 'metric-clear': '指标恢复', 'http-fail': 'HTTP 失败', 'http-ok': 'HTTP 恢复', cert: '证书告警', 'cert-clear': '证书恢复',
    trap: 'SNMP Trap', 'syslog-alert': 'Syslog 告警', deploy: '配置下发', 'deploy-error': '下发失败', proto: '三层邻居', 'proto-clear': '三层邻居恢复',
    'link-down': '链路中断', 'link-up': '链路恢复'
  };
  // 事件时间线筛选：null = 全部；curDev = 设备；curHost = 具体管理地址
  let curDev = null, curHost = null, curDevName = '';
  const filterEl = ov.querySelector('#mcFilter');
  const setFilter = (devId, host, name) => {
    if (curDev === devId && curHost === (host || null)) { curDev = null; curHost = null; curDevName = ''; }
    else { curDev = devId; curHost = host || null; curDevName = name || devId || ''; }
    filterEl.hidden = !curDev;
    filterEl.textContent = curDev ? ('筛选：' + curDevName + (curHost ? '@' + curHost : '') + ' ✕') : '';
    load();
  };
  filterEl.onclick = () => { curDev = null; curHost = null; curDevName = ''; filterEl.hidden = true; filterEl.textContent = ''; load(); };

  /** 近 7 天在线率（探测采样 10 分钟桶聚合；任一管理口在线即视为该设备在线） */
  function renderUptime() {
    if (!bridge.uptime) return;
    const upEl = ov.querySelector('#mcUptime');
    bridge.uptime().then((ur) => {
      if (!ur || !ur.ok || !ov.isConnected) return;
      const series = ur.series || {};
      const perDev = {}; // deviceId -> { bucketTs: 0|1 }
      for (const [key, arr] of Object.entries(series)) {
        const at = key.indexOf('@');
        const did = at > 0 ? key.slice(0, at) : key;
        const map = perDev[did] || (perDev[did] = {});
        for (const e of (Array.isArray(arr) ? arr : [])) {
          if (!Array.isArray(e) || !Number.isFinite(e[0])) continue;
          if (e[1]) map[e[0]] = 1;
          else if (map[e[0]] == null) map[e[0]] = 0;
        }
      }
      const day0 = (d) => { const x = new Date(d); x.setHours(0, 0, 0, 0); return x.getTime(); };
      const today = day0(Date.now());
      const rowsHtml = Object.entries(perDev).map(([did, map]) => {
        const node = state.nodes.find(n => n.id === did);
        const name = (node && node.name) || did;
        const cells = [];
        let okAll = 0, knownAll = 0;
        for (let i = 6; i >= 0; i--) {
          const dStart = today - i * 86400000;
          let ok = 0, known = 0;
          for (const [t, okv] of Object.entries(map)) {
            const tt = Number(t);
            if (tt >= dStart && tt < dStart + 86400000) { known++; if (okv) ok++; }
          }
          okAll += ok; knownAll += known;
          const pct = known ? Math.round(ok / known * 100) : null;
          const cls = pct == null ? 'nodata' : pct >= 99 ? 'good' : pct >= 90 ? 'warn' : 'bad';
          cells.push(`<span class="up-day ${cls}" title="${new Date(dStart).toLocaleDateString()}：${pct == null ? '无数据' : '在线率 ' + pct + '%'}">${pct == null ? '—' : pct + '%'}</span>`);
        }
        const allPct = knownAll ? Math.round(okAll / knownAll * 100) : null;
        return `<div class="up-row"><b class="up-dev" title="${U.escHtml(name)}">${U.escHtml(name)}</b><span class="up-days">${cells.join('')}</span><span class="up-all">${allPct == null ? '' : '合计 ' + allPct + '%'}</span></div>`;
      }).join('');
      upEl.innerHTML = '<div class="up-title">近 7 天在线率（探测采样，10 分钟粒度，悬停查看单日）</div>' +
        (rowsHtml || '<div class="up-empty">暂无探测数据：为监控地址勾选「在线探测」后自动累积</div>');
    }).catch(() => {});
  }

  /* ---------- 接口流量页（SNMP ifTable 采集：最新采样表 + 采样历史趋势线） ---------- */
  let curIfDev = null;                       // 当前查看的任务 key（deviceId@host）
  const ifCache = new Map();                 // key -> 采样历史数组
  // 直接复用 U.fmtBps / U.fmtSpeed（js/util.js，纯函数已单测）：旧实现在此处直除，
  // 标称 4.29Gbps 的哨兵值会显示成「4.294967295 G」
  const fmtBps = U.fmtBps, fmtSpeed = U.fmtSpeed;
  const spark = (vals, color) => {
    const w = 108, h = 20;
    const max = Math.max(1, ...vals.filter(v => v != null));
    const pts = vals.map((v, i) =>
      ((i / Math.max(1, vals.length - 1)) * w).toFixed(1) + ',' +
      (h - 1 - (v == null ? 0 : (v / max) * (h - 2))).toFixed(1)).join(' ');
    return '<svg class="mc-spark" width="' + w + '" height="' + h + '" viewBox="0 0 ' + w + ' ' + h + '"><polyline points="' + pts + '" fill="none" stroke="' + color + '" stroke-width="1.4"/></svg>';
  };
  function renderIfaces(jobs) {
    const el = ov.querySelector('#mcIfaces');
    if (!el) return;
    // 候选：勾选了「接口流量」的任务（按设备取第一个管理口）
    const cands = [];
    const seen = new Set();
    for (const j of jobs) {
      if (!j.ifTable || seen.has(j.deviceId)) continue;
      seen.add(j.deviceId);
      cands.push(j);
    }
    if (!cands.length) {
      el.innerHTML = '<div class="mc-empty">暂无接口流量采集：在「设备监控（静默采集）」弹窗勾选「接口流量」并填写 SNMP 团体字</div>';
      return;
    }
    if (!curIfDev || !cands.some(c => c.key === curIfDev)) curIfDev = cands[0].key;
    const cur = cands.find(c => c.key === curIfDev) || cands[0];
    const chips = cands.map(c =>
      '<span class="mc-ifdev' + (c.key === cur.key ? ' on' : '') + '" data-key="' + U.escHtml(c.key) + '" title="' + U.escHtml(c.host) + '">' + U.escHtml(c.name || c.deviceId) + '</span>').join('');
    const hist = ifCache.get(cur.key) || [];
    const last = hist[hist.length - 1];
    let rowsHtml = '';
    const hasErr = !!cur.ifErrors; // 任务开启了错包监控才显示错包列（否则整列都是「—」纯占位）
    if (!last || !last.ifs || !last.ifs.length) {
      rowsHtml = '<div class="mc-empty">正在等待第一次采样（SNMP 轮询约每 60 秒一次）…</div>';
    } else {
      // 只有 ≥2 次采样才有趋势可看：否则趋势列会白占最宽的 flex 并把接口名挤成「e...」
      const showSpark = hist.length >= 2;
      // 排序：down 接口置顶，其次错包非零（劣化链路最需要被看到），其余按当前收发流量降序
      const rows = last.ifs.map(s => {
        const series = hist.map(sm => {
          const f = (sm.ifs || []).find(x => x.i === s.i);
          return f || null;
        });
        return { s, series };
      }).sort((a, b) => {
        const ad = a.s.oper === 'down' ? 0 : 1, bd = b.s.oper === 'down' ? 0 : 1;
        if (ad !== bd) return ad - bd;
        const ae = ((a.s.eIn || 0) + (a.s.eOut || 0)) > 0 ? 0 : 1, be = ((b.s.eIn || 0) + (b.s.eOut || 0)) > 0 ? 0 : 1;
        if (ae !== be) return ae - be;
        const at = (a.s.out || 0) + (a.s.in || 0), bt = (b.s.out || 0) + (b.s.in || 0);
        return bt - at;
      });
      rowsHtml = rows.map(({ s, series }) => {
        const oper = s.oper === 'up'
          ? '<b class="t-ok">UP</b>'
          : (s.oper === 'down' ? '<b class="t-off">DOWN</b>' : '<span class="t-mut">其他</span>');
        const util = s.speed && s.out != null ? ' (' + Math.min(100, Math.round(s.out / s.speed * 100)) + '%)' : '';
        // 速率缺失（首采样尚无计数器差值）用弱化样式 + 悬停说明，别只丢一个「↓ —」让人猜
        const rate = (arrow, v) => '<span class="mc-if-rate' + (v == null ? ' mc-none' : '') + '"'
          + (v == null ? ' title="首次采样只建立计数器基线，收发速率需第二次采样后才有值"' : '') + '>'
          + arrow + ' ' + fmtBps(v) + '</span>';
        // 错包速率（个/秒）：非零标红置顶提示；两向都缺数据（设备不实现 ifErrors 列）弱化显示
        const errCell = (s.eIn == null && s.eOut == null)
          ? '<span class="mc-if-rate mc-none" title="设备未返回 ifInErrors/ifOutErrors（或首采样无差值）">— </span>'
          : '<span class="mc-if-rate' + ((s.eIn || 0) + (s.eOut || 0) > 0 ? ' t-off' : '') + '"'
            + ' title="错包速率（个/秒，入/出）：非零提示链路质量劣化（CRC 校验失败 / 光模块 / 线缆接触）">↓' + (s.eIn || 0) + ' ↑' + (s.eOut || 0) + '</span>';
        return '<div class="mc-if-row">'
          + '<span class="mc-if-nm" title="' + U.escHtml(s.n) + '">' + U.escHtml(s.n) + '</span>'
          + '<span class="mc-if-op">' + oper + '</span>'
          + rate('↓', s.in) + rate('↑', s.out)
          + (hasErr ? errCell : '')
          + '<span class="mc-if-spd" title="标称带宽（ifSpeed；≥4.29Gbps 链路按 ifHighSpeed 换算）">' + fmtSpeed(s.speed) + util + '</span>'
          + (showSpark ? '<span class="mc-if-spark">' + spark(series.map(f => f && f.in), '#0ea5e9') + spark(series.map(f => f && f.out), '#f59e0b') + '</span>' : '')
          + '</div>';
      }).join('');
      rowsHtml = '<div class="mc-if-head"><span>接口</span><span>状态</span><span>入流量</span><span>出流量</span>' + (hasErr ? '<span>错包/秒</span>' : '') + '<span>带宽</span>'
        + (showSpark ? '<span>近 ' + hist.length + ' 次采样</span>' : '') + '</div>' + rowsHtml;
    }
    el.innerHTML = '<div class="mc-if-devs">' + chips + '</div>'
      + '<div class="mc-if-sub">主机 ' + U.escHtml(cur.host) + ' · 采样间隔约 60 秒 · ↓入 ↑出（设备视角），接口 DOWN 记入事件时间线'
      + (hasErr ? ' · 错包列为入/出方向速率（个/秒），非零接口置顶标红' : '')
      + (hist.length < 2 ? ' · 首次采样已就绪：收发速率与趋势线需第二次采样后显示' : '')
      + '</div><div style="margin:4px 0"><button type="button" class="tb" id="mcIfReport" title="按窗口聚合各接口收发均值/峰值与在线率，TopN 排序，可导出 CSV（数据取本机保留的采样历史）">流量报表…</button></div>'
      + '<div class="mc-if-body">' + rowsHtml + '</div>';
    el.querySelectorAll('.mc-ifdev').forEach(ch => {
      ch.onclick = () => { curIfDev = ch.dataset.key; ifCache.delete(curIfDev); load(); };
    });
    const repBtn = el.querySelector('#mcIfReport');
    if (repBtn) repBtn.onclick = () => openIfTrafficReport(lastJobs, curIfDev);
  }

  /** 先按需拉取各采集设备的历史（IPC，缓存后复用），再渲染接口流量页 */
  let lastJobs = [];
  async function renderIfacesAsync(jobs) {
    lastJobs = jobs || [];
    const seen = new Set();
    for (const j of (jobs || [])) {
      if (!j.ifTable || seen.has(j.deviceId)) continue;
      seen.add(j.deviceId);
      if (ifCache.has(j.key)) continue;
      try {
        const r = await bridge.ifHistory(j.key);
        ifCache.set(j.key, (r && r.ok) ? (r.hist || []) : []);
      } catch (e) { ifCache.set(j.key, []); }
    }
    if (document.body.contains(ov)) renderIfaces(lastJobs);
  }

  /* ---------- 接口流量周期报表（TopN 接口 + CSV 导出；聚合口径在 U.ifTrafficReport 纯函数） ---------- */
  function openIfTrafficReport(jobs, presetKey) {
    if (!(window.topoMonitor && window.topoMonitor.ifHistory)) { toast('接口流量报表需要桌面版（Electron）环境'); return; }
    const cands = (jobs || []).filter(j => j.ifTable);
    if (!cands.length) { toast('暂无接口流量采集：先在「设备监控」里勾选「接口流量」'); return; }
    const root = $('#modalRoot');
    const ov = document.createElement('div');
    ov.className = 'overlay';
    ov.innerHTML = `
      <div class="modal" role="dialog" style="width:980px;height:78vh;display:flex;flex-direction:column">
        <h3>接口流量周期报表</h3>
        <div class="m-sub">按窗口聚合每接口收发均值 / 峰值与在线率，按峰值流量 TopN 排序。数据取本机保留的采样历史（约 120 点），窗口超出保留范围的部分自动按实际数据统计。</div>
        <div class="frow" style="display:flex;gap:8px;align-items:flex-end;flex-wrap:wrap;margin:6px 0">
          <div class="frow" style="margin:0"><label>设备</label><select id="trDev">${cands.map(c => '<option value="' + U.escHtml(c.key) + '"' + (c.key === presetKey ? ' selected' : '') + '>' + U.escHtml(c.name || c.deviceId) + '（' + U.escHtml(c.host) + '）</option>').join('')}</select></div>
          <div class="frow" style="margin:0"><label>统计窗口</label>
            <select id="trWin">
              <option value="0">全部保留数据</option>
              <option value="1">近 1 小时</option>
              <option value="24" selected>近 24 小时</option>
              <option value="168">近 7 天</option>
            </select>
          </div>
          <div class="frow" style="margin:0"><label>TopN</label>
            <select id="trTop"><option value="10" selected>10</option><option value="20">20</option><option value="50">50</option></select>
          </div>
          <button type="button" class="tb primary" id="trGo">生成</button>
          <button type="button" class="tb" id="trCsv" disabled>导出 CSV</button>
          <span class="m-sub" id="trHint" style="margin:0;flex:1"></span>
        </div>
        <div id="trBody" style="flex:1;overflow:auto;border-top:1px solid var(--border);padding-top:6px"><div class="mc-empty">选择设备与窗口后点「生成」。</div></div>
        <div class="m-actions"><span class="m-sub" style="margin:0;flex:1">口径：均值只计有效速率采样（首采样无差值不计入）；利用率峰值 = max(收,发) ÷ 标称带宽。</span><button type="button" class="tb" data-act="close">关闭</button></div>
      </div>`;
    root.appendChild(ov);
    ov.tabIndex = -1; ov.focus();
    const close = () => ov.remove();
    ov.addEventListener('pointerdown', (e) => { if (e.target === ov) close(); });
    ov.addEventListener('keydown', (e) => { if (e.key === 'Escape') { e.stopPropagation(); close(); } });
    ov.querySelector('[data-act=close]').onclick = close;
    const devEl = ov.querySelector('#trDev'), winEl = ov.querySelector('#trWin'), topEl = ov.querySelector('#trTop');
    const bodyEl = ov.querySelector('#trBody'), hintEl = ov.querySelector('#trHint'), csvBtn = ov.querySelector('#trCsv');
    let lastRows = null;
    const fmtPct = (v) => v == null ? '—' : v + '%';
    const run = async () => {
      const key = devEl.value;
      const hours = parseInt(winEl.value, 10) || 0;
      bodyEl.innerHTML = '<div class="mc-empty">统计中…</div>';
      let hist = [];
      try {
        const r = await window.topoMonitor.ifHistory(key);
        hist = (r && r.ok) ? (r.hist || []) : [];
      } catch (e) { /* 桥异常按空数据处理 */ }
      const sinceTs = hours ? Date.now() - hours * 3600 * 1000 : 0;
      const rep = U.ifTrafficReport(hist, { topN: parseInt(topEl.value, 10) || 10, sinceTs });
      if (!rep.sampleCount) {
        bodyEl.innerHTML = '<div class="mc-empty">窗口内没有采样数据（接口流量刚开启或窗口内设备未监控）。</div>';
        hintEl.textContent = ''; csvBtn.disabled = true; lastRows = null;
        return;
      }
      hintEl.textContent = '采样 ' + rep.sampleCount + ' 点（' + (rep.from ? U.fmtDateTime(new Date(rep.from)) : '—') + ' ～ ' + (rep.to ? U.fmtDateTime(new Date(rep.to)) : '—') + '）'
        + (hours ? ' · 窗口近 ' + (hours >= 24 ? (hours / 24) + ' 天' : hours + ' 小时') : '');
      const rows = rep.ifaces.map(f => [
        f.n, f.samples + '/' + (f.upPct == null ? '—' : f.upPct + '%'),
        U.fmtBps(f.inAvg), U.fmtBps(f.inMax), U.fmtBps(f.outAvg), U.fmtBps(f.outMax),
        U.fmtSpeed(f.speed), fmtPct(f.utilMax)
      ]);
      lastRows = rep.ifaces.map(f => [f.n, f.samples, f.upPct, f.inAvg, f.inMax, f.outAvg, f.outMax, f.speed, f.utilMax]);
      bodyEl.innerHTML = '<div class="mc-if-head"><span>接口</span><span>采样/在线率</span><span>收均</span><span>收峰</span><span>发均</span><span>发峰</span><span>带宽</span><span>利用率峰值</span></div>'
        + rows.map(r => '<div class="mc-if-row" style="display:grid;grid-template-columns:2fr 1fr 1fr 1fr 1fr 1fr .8fr .9fr;gap:6px">'
          + r.map((c, i) => '<span style="' + (i >= 2 && i <= 5 ? 'font-family:ui-monospace,Consolas,monospace' : '') + '">' + U.escHtml(c) + '</span>').join('') + '</div>').join('');
      csvBtn.disabled = false;
    };
    ov.querySelector('#trGo').onclick = run;
    csvBtn.onclick = () => {
      if (!lastRows) return;
      const head = ['接口', '采样数', '在线率%', '收均bps', '收峰bps', '发均bps', '发峰bps', '标称带宽bps', '利用率峰值%'];
      U.download('接口流量报表_' + U.fmtDate() + '.csv', new Blob([U.buildCSV([head].concat(lastRows))], { type: 'text/csv;charset=utf-8' }));
      toast('已导出接口流量报表 CSV（' + lastRows.length + ' 行）');
    };
    run();
  }

  /* ---------- 链路页（端到端链路连通性监测：任务状态 + 断点 + 逐段明细） ---------- */
  const linksEl = ov.querySelector('#mcLinks');
  /** 渲染链路页：数据取渲染层的任务表 + 主进程回推的实时状态（比 overview 快照更新） */
  function renderLinks() {
    if (!linksEl || !document.body.contains(ov)) return;
    const tasks = linkTasks();
    let up = 0, down = 0, unknown = 0, off = 0;
    for (const t of tasks) {
      if (t.enabled === false) { off++; continue; }
      const s = linkStatusOf(t.id);
      if (!s || !s.baselined) { unknown++; continue; }
      if (s.state === 'down') down++;
      else if (s.state === 'up') up++;
      else unknown++;
    }
    const badge = ov.querySelector('#mcLinkBad');
    if (badge) { badge.hidden = !down; badge.textContent = down ? String(down) : ''; }
    if (!tasks.length) {
      linksEl.innerHTML = '<div class="mc-empty">暂无链路监测任务：在「监控 ▾ 采集与告警 ▸ 链路连通性监测…」里为全部连线批量生成，或建立端到端路径监测</div>';
      return;
    }
    linksEl.innerHTML = '<div class="mc-lk-sum">任务 <b>' + tasks.length + '</b> · 连通 <b class="t-ok">' + up
      + '</b> · 中断 <b class="t-off">' + down + '</b> · 未知 <b>' + unknown + '</b> · 未启用 <b>' + off + '</b></div>'
      + tasks.map(t => {
        const s = linkStatusOf(t.id);
        const state = t.enabled === false ? 'off' : (s && s.baselined ? s.state : 'unknown');
        const lat = (s && Number.isFinite(s.latencyMs)) ? s.latencyMs + 'ms' : '—';
        const at = (s && s.lastProbeAt) ? U.fmtDateTime(new Date(s.lastProbeAt)).slice(5, 16) : '—';
        return '<div class="lm-row mc-lk-row" data-key="' + U.escHtml(t.id) + '">'
          + '<span class="lm-dot ' + U.escHtml(state) + '"></span>'
          + '<span class="lm-name" title="' + U.escHtml(t.name) + '">' + U.escHtml(t.name)
            + '<span class="lm-kind">' + (t.kind === 'path' ? '端到端 ' + t.segments.length + ' 跳' : '连线')
            + '</span><span class="lm-kind">' + (LINK_MODE_CN[t.mode] || t.mode) + '·' + (t.protocol === 'tcp' ? 'TCP ' + t.port : 'ICMP') + '</span></span>'
          + '<span class="lm-state ' + U.escHtml(state) + '">' + linkStateText(t, s) + '</span>'
          + '<span class="lm-lat">' + lat + '</span>'
          + '<span class="lm-time">' + U.escHtml(at) + '</span>'
          + '</div>'
          + '<div class="lm-detail" hidden>' + linkSegsHtml(t, s) + '</div>';
      }).join('');
    linksEl.querySelectorAll('.mc-lk-row .lm-name').forEach(el => {
      el.onclick = () => {
        const row = el.parentElement;
        const t = linkTaskOf(row.dataset.key);
        const detail = row.nextElementSibling;
        if (!detail) return;
        detail.hidden = !detail.hidden;
        if (!detail.hidden && t) { try { renderer.highlightPath(t.nodeIds || [], t.linkIds || []); } catch (e) { /* ignore */ } }
      };
    });
  }
  const linkCenterRefresh = () => { try { renderLinks(); } catch (e) { /* ignore */ } };
  linkViewRefreshers.add(linkCenterRefresh);

  /* ---------- 性能页（SNMP CPU/内存/sysUpTime + SSH 磁盘/内存/负载 + HTTP 探测/证书：当前值 + 采样趋势线） ---------- */
  let curPerfDev = null;
  const perfCache = new Map();               // key -> SNMP 采样历史 [{ts, up, cpu, mem}]
  const metricCache = new Map();             // key -> SSH 指标历史 [{ts, disks, mem, swap, load}]
  const httpCache = new Map();               // key -> HTTP 探测历史 {enabled, url, hist, alertDays}
  const fmtUpTicks = (ticks) => {
    const s = Math.floor(Number(ticks) / 100);
    if (!Number.isFinite(s) || s < 0) return '—';
    const d = Math.floor(s / 86400), h = Math.floor((s % 86400) / 3600), m = Math.floor((s % 3600) / 60);
    if (d > 0) return d + '天' + h + '小时';
    if (h > 0) return h + '小时' + m + '分';
    return m + '分' + (s % 60) + '秒';
  };
  const gauge = (v) => {
    if (v == null || !Number.isFinite(Number(v))) return '<span class="t-mut">—</span>';
    const n = Number(v);
    const cls = n >= 90 ? 't-off' : n >= 75 ? 't-alert' : 't-ok';
    return '<b class="' + cls + '">' + n + '%</b>';
  };
  const certGauge = (days, alertDays) => {
    if (days == null || !Number.isFinite(Number(days))) return '<span class="t-mut">—</span>';
    const n = Number(days);
    const cls = n < 0 ? 't-off' : n <= alertDays ? 't-off' : n <= 30 ? 't-alert' : 't-ok';
    return '<b class="' + cls + '">' + (n < 0 ? '已过期' + (-n) + '天' : n + ' 天') + '</b>';
  };
  function renderPerf(jobs) {
    const el = ov.querySelector('#mcPerfs');
    if (!el) return;
    const cands = [];
    const seen = new Set();
    for (const j of (jobs || [])) {
      if ((!j.perf && !j.upCheck && !j.metrics && !j.httpProbe && !j.env) || seen.has(j.deviceId)) continue;
      seen.add(j.deviceId);
      cands.push(j);
    }
    if (!cands.length) {
      el.innerHTML = '<div class="mc-empty">暂无性能采集：在「设备监控（静默采集）」弹窗勾选「CPU/内存」或「重启检测」并填写 SNMP 团体字（可用「OID 预设」一键填充厂家 OID）；服务器可勾选「磁盘/内存（SSH）」或「HTTP 探测 / 证书」</div>';
      return;
    }
    if (!curPerfDev || !cands.some(c => c.key === curPerfDev)) curPerfDev = cands[0].key;
    const cur = cands.find(c => c.key === curPerfDev) || cands[0];
    const chips = cands.map(c =>
      '<span class="mc-ifdev' + (c.key === cur.key ? ' on' : '') + '" data-pkey="' + U.escHtml(c.key) + '" title="' + U.escHtml(c.host) + '">' + U.escHtml(c.name || c.deviceId) + '</span>').join('');
    const hist = perfCache.get(cur.key) || [];
    const mhist = metricCache.get(cur.key) || [];
    const hrec = httpCache.get(cur.key) || null;
    const lastJob = (jobs || []).find(j => j.key === cur.key) || {};
    const last = hist[hist.length - 1] || (lastJob.lastPerf ? { cpu: lastJob.lastPerf.cpu, mem: lastJob.lastPerf.mem, up: lastJob.lastPerf.up } : null);
    const mlast = mhist.length ? mhist[mhist.length - 1] : null;
    // 趋势列只在真有 ≥2 次采样时渲染：否则它白占最宽的 flex，行里也只剩一个空格子
    const maxSamples = Math.max(hist.length, mhist.length, (hrec && hrec.hist || []).length);
    const showSpark = maxSamples >= 2;
    const perfRow = (name, value, sparkHtml) => '<div class="mc-if-row">'
      + '<span class="mc-if-nm">' + name + '</span>'
      + '<span class="mc-if-rate">' + value + '</span>'
      + (showSpark ? '<span class="mc-if-spark">' + (sparkHtml || '') + '</span>' : '')
      + '</div>';
    let rowsHtml = '';
    if (!hist.length && !last && !mlast && !(hrec && hrec.hist && hrec.hist.length)) {
      rowsHtml = '<div class="mc-empty">正在等待第一次采样（SNMP 轮询间隔约 ' + (lastJob.lastPerf ? '' : '60') + ' 秒）…</div>';
    } else {
      const showCpuMem = !!(lastJob.perf || (last && (last.cpu != null || last.mem != null)));
      const showUp = !!(lastJob.upCheck || (last && last.up != null));
      const showEnv = !!(lastJob.env || (last && (last.temp != null || last.fanMin != null || last.watts != null)));
      if (showCpuMem) {
        rowsHtml += perfRow('CPU 利用率', gauge(last ? last.cpu : null), spark(hist.map(s => s.cpu), '#ef4444'));
        rowsHtml += perfRow('内存占用', gauge(last ? last.mem : null), spark(hist.map(s => s.mem), '#0ea5e9'));
      }
      if (showEnv) {
        const tempV = last ? last.temp : null;
        rowsHtml += perfRow('环境温度', tempV == null ? '<span class="t-mut">—</span>'
          : '<b class="' + (tempV >= 65 ? 't-off' : tempV >= 55 ? 't-alert' : 't-ok') + '">' + U.escHtml(tempV) + '℃</b>', spark(hist.map(s => s.temp), '#f97316'));
        if (last && last.fanMin != null) rowsHtml += perfRow('风扇转速（最低）', '<b class="t-ok">' + U.escHtml(last.fanMin) + ' RPM</b>' + (last.fanCount ? ' ×' + U.escHtml(last.fanCount) : ''), spark(hist.map(s => s.fanMin), '#64748b'));
        if (last && last.watts != null) rowsHtml += perfRow('整机功率', '<b class="t-ok">' + U.escHtml(last.watts) + ' W</b>', spark(hist.map(s => s.watts), '#8b5cf6'));
      }
      if (showUp) {
        // 开机时长也给趋势：单调上升，重启会归零——一眼能看出「最近有没有重启过」
        rowsHtml += perfRow('本次开机时长', '<b class="t-ok">' + U.escHtml(fmtUpTicks(last ? last.up : null)) + '</b>', spark(hist.map(s => s.up), '#22c55e'));
      }
      if (lastJob.metrics || mlast) {
        if (mlast && Array.isArray(mlast.disks) && mlast.disks.length) {
          for (const d of mlast.disks) {
            const vals = mhist.map(s => { const x = (s.disks || []).find(v => v.mount === d.mount); return x ? x.pct : null; });
            rowsHtml += perfRow('磁盘 ' + U.escHtml(d.mount), gauge(d.pct), spark(vals, '#f59e0b'));
          }
        }
        if (mlast && mlast.mem != null) {
          rowsHtml += perfRow('内存占用（SSH）', gauge(mlast.mem), spark(mhist.map(s => s.mem), '#0ea5e9'));
        }
        if (mlast && mlast.load && mlast.load.l1 != null) {
          const l = mlast.load;
          rowsHtml += perfRow('系统负载', '<b class="' + (l.l1 >= 4 ? 't-off' : l.l1 >= 2 ? 't-alert' : 't-ok') + '">' + U.escHtml(l.l1 + ' / ' + l.l5 + ' / ' + l.l15) + '</b>', spark(mhist.map(s => (s.load && s.load.l1 != null) ? s.load.l1 : null), '#8b5cf6'));
        }
      }
      if ((lastJob.httpProbe || (hrec && hrec.enabled)) && hrec) {
        const h = hrec.hist || [];
        const hLast = h.length ? h[h.length - 1] : null;
        const stBits = hLast
          ? (hLast.ok ? '<b class="t-ok">HTTP ' + U.escHtml(hLast.status == null ? '—' : hLast.status) + '</b>（' + U.escHtml(hLast.latency == null ? '—' : hLast.latency) + 'ms）' : '<b class="t-off">失败</b>')
          : '<span class="t-mut">—</span>';
        rowsHtml += perfRow('HTTP 探测' + (hrec.url ? '<br/><span class="t-mut" style="font-size:10.5px">' + U.escHtml(hrec.url.slice(0, 48)) + '</span>' : ''),
          stBits + (hLast && hLast.certDays != null ? ' · 证书 ' + certGauge(hLast.certDays, hrec.alertDays || 14) : ''),
          spark(h.map(s => s.ok === false ? 0 : 1), hLast && hLast.ok === false ? '#ef4444' : '#22c55e'));
      }
      rowsHtml = '<div class="mc-if-head"><span>指标</span><span>当前值</span>'
        + (showSpark ? '<span>近 ' + maxSamples + ' 次采样</span>' : '') + '</div>' + rowsHtml;
    }
    el.innerHTML = '<div class="mc-if-devs">' + chips + '</div>'
      + '<div class="mc-if-sub">主机 ' + U.escHtml(cur.host) + ' · CPU/内存为设备视角（≥75% 橙 / ≥90% 红），sysUpTime 骤减判定为设备重启并记入事件时间线；SSH 指标与 HTTP 探测来自「设备监控」勾选项，证书剩余天数低于阈值时告警'
      + (lastJob.perf || (last && (last.cpu != null || last.mem != null)) ? '' : (lastJob.env ? ' · 未启用 CPU/内存采集（环境温度已启用）' : ' · <b>该设备未启用 CPU/内存采集</b>：在「监控 ▾ 采集与告警 ▸ 设备监控（静默采集）」里勾选「CPU/内存」并填 OID（可选厂家预设）')) + '</div>'
      + '<div class="mc-if-body">' + rowsHtml + '</div>';
    el.querySelectorAll('.mc-ifdev').forEach(ch => {
      ch.onclick = () => { curPerfDev = ch.dataset.pkey; perfCache.delete(curPerfDev); metricCache.delete(curPerfDev); httpCache.delete(curPerfDev); load(); };
    });
  }
  async function renderPerfAsync(jobs) {
    const seen = new Set();
    for (const j of (jobs || [])) {
      if ((!j.perf && !j.upCheck && !j.metrics && !j.httpProbe && !j.env) || seen.has(j.deviceId)) continue;
      seen.add(j.deviceId);
      if (!perfCache.has(j.key)) {
        try { const r = await bridge.perfHistory(j.key); perfCache.set(j.key, (r && r.ok) ? (r.hist || []) : []); }
        catch (e) { perfCache.set(j.key, []); }
      }
      if (!metricCache.has(j.key) && bridge.metricHistory) {
        try { const r = await bridge.metricHistory(j.key); metricCache.set(j.key, (r && r.ok) ? (r.hist || []) : []); }
        catch (e) { metricCache.set(j.key, []); }
      }
      if (!httpCache.has(j.key) && bridge.httpHistory) {
        try { const r = await bridge.httpHistory(j.key); httpCache.set(j.key, (r && r.ok) ? r : { hist: [] }); }
        catch (e) { httpCache.set(j.key, { hist: [] }); }
      }
    }
    if (document.body.contains(ov)) renderPerf(lastJobs);
  }

  async function load() {
    try {
      const r = await bridge.overview();
      if (!r || !r.ok) { jobsEl.innerHTML = '<div class="mc-empty">加载失败</div>'; return; }
      renderUptime(); // 在线率趋势（异步，不阻塞主视图）
      // 设备状态：按 job 展示（同一设备多地址合并为一行明细）
      const jobs = r.jobs || [];
      renderIfacesAsync(jobs); // 接口流量页（异步，不阻塞主视图）
      renderPerfAsync(jobs);   // 性能页（异步，不阻塞主视图）
      renderLinks();           // 链路页（端到端连通性监测）
      const byDev = new Map();
      for (const j of jobs) {
        if (!byDev.has(j.deviceId)) byDev.set(j.deviceId, []);
        byDev.get(j.deviceId).push(j);
      }
      jobsEl.innerHTML = byDev.size
        ? [...byDev.values()].map(arr => {
            const j = arr[0];
            const devSelCls = (curDev === j.deviceId && !curHost) ? ' sel' : '';
            const hosts = arr.map(h => {
              const icon = stateIcon(h);
              const bits = [];
              if (h.probeOk === false) bits.push('<b class="t-off">离线</b>');
              if (h.alert) bits.push('<b class="t-alert">告警:' + U.escHtml(h.alert) + '</b>');
              if (h.probeOk && h.probeLatency != null) bits.push(h.probeLatency + 'ms');
              if (h.backup && h.backup.error) bits.push('<b class="t-off">备份失败</b>');
              else if (h.backup && h.backup.name) bits.push(h.backup.first ? '首次备份' : (h.backup.changed ? '<b class="t-alert">备份有变化</b>' : '备份一致'));
              if (h.compliance && h.compliance.failed > 0) bits.push('<b class="t-alert">合规违规 ' + h.compliance.failed + '/' + h.compliance.total + '</b>');
              const selCls = (curDev === h.deviceId && curHost === h.host) ? ' sel' : '';
              return '<div class="mc-job' + selCls + '" data-dev="' + U.escHtml(h.deviceId) + '" data-name="' + U.escHtml(j.name || j.deviceId) + '" data-host="' + U.escHtml(h.host) + '" title="点击筛选该地址的事件">' + icon + ' <b>' + U.escHtml(h.host) + '</b> ' + (bits.length ? '<span class="mc-bits">' + bits.join(' · ') + '</span>' : '') + '</div>';
            }).join('');
            return '<div class="mc-dev"><div class="mc-dev-nm' + devSelCls + '" data-dev="' + U.escHtml(j.deviceId) + '" data-name="' + U.escHtml(j.name || j.deviceId) + '" title="点击筛选该设备的事件">' + U.escHtml(j.name || j.deviceId) + '</div>' + hosts + '</div>';
          }).join('')
        : '<div class="mc-empty">暂无监控任务（右键设备 → 设备监控 启动）</div>';
      // 设备名 / 管理地址可点击筛选事件时间线
      jobsEl.querySelectorAll('[data-dev]').forEach(el => {
        el.onclick = () => setFilter(el.dataset.dev, el.dataset.host || null, el.dataset.name || '');
      });
      // 事件时间线（按设备 / 地址筛选；跨天处插入带日期标记的分割线）
      const evs = (r.events || []).filter(e => (!curDev || e.deviceId === curDev) && (!curHost || (e.host === curHost && e.deviceId === curDev)));
      const dayKeyOf = (ts) => U.fmtDateTime(new Date(ts)).slice(0, 10);
      const todayKey = dayKeyOf(Date.now());
      const ystKey = dayKeyOf(Date.now() - 86400000);
      const thisYear = new Date().getFullYear();
      const evRows = [];
      let lastDay = '';
      for (const e of evs.slice(0, 120)) {
        const day = dayKeyOf(e.ts);
        if (day !== lastDay) {
          lastDay = day;
          const d = new Date(e.ts);
          const y = d.getFullYear();
          const md = (d.getMonth() + 1) + '月' + d.getDate() + '日';
          const week = '周' + '日一二三四五六'[d.getDay()];
          const label = (day === todayKey ? '今天 · ' : day === ystKey ? '昨天 · ' : (y !== thisYear ? y + '年' : '')) + md + ' ' + week;
          evRows.push('<div class="mc-day-sep"><span>' + U.escHtml(label) + '</span></div>');
        }
        const devTag = '<span class="mc-tag dev" data-dev="' + U.escHtml(e.deviceId || '') + '" data-name="' + U.escHtml(e.name || e.deviceId || '') + '"' + (e.host ? ' data-host="' + U.escHtml(e.host) + '"' : '') + ' title="点击筛选该设备的事件">' + U.escHtml(e.name || e.deviceId || '?') + '</span>';
        const typeTag = '<span class="mc-tag ' + U.escHtml(e.type || '') + '">' + U.escHtml(evTypeLabel[e.type] || e.type || '事件') + '</span>';
        // 告警等级徽标（提示级不标：时间线里绝大多数是提示，标出来只剩噪声）
        const evLv = (e.level && alertLevelRank(e.level) >= 1) ? e.level : '';
        const lvTag = evLv
          ? '<span class="mc-tag as-lv lvl-' + U.escHtml(evLv) + '" title="告警等级：' + U.escHtml(alertLevelName(evLv)) + '（可在「监控 ▾ 采集与告警 ▸ 告警等级与提示音…」中逐项调整）">' + U.escHtml(alertLevelName(evLv)) + '</span>'
          : '';
        // 确认状态：未确认的条目左侧加竖条提示，已确认显示确认时刻 + 备注（值班交接一眼看出谁看过）
        const acked = !!e.ackAt;
        const ackHtml = acked
          ? '<span class="mc-ack" title="已在 ' + U.escHtml(U.fmtDateTime(new Date(e.ackAt))) + ' 确认">✔ ' + U.escHtml(U.fmtDateTime(new Date(e.ackAt)).slice(5, 16)) + (e.ackNote ? '　' + U.escHtml(e.ackNote) : '') + '</span>'
          : '';
        evRows.push('<div class="mc-ev' + (acked ? ' acked' : ' unacked') + '" data-ev="' + Number(e.ts) + '">'
          + '<span class="mc-ev-ic">' + evIcon(e.type) + '</span><span class="mc-ev-t">' + U.escHtml(U.fmtDateTime(new Date(e.ts)).slice(11)) + '</span>'
          + devTag + typeTag + lvTag + '<span class="mc-ev-d">' + U.escHtml(e.detail || '') + ackHtml + '</span>'
          + '<button type="button" class="tb mc-ackbtn" data-ack="' + Number(e.ts) + '" title="' + (acked ? '撤销确认' : '确认该事件（可留备注，便于交接）') + '">' + (acked ? '撤销' : '确认') + '</button>'
          + '</div>');
      }
      evsEl.innerHTML = evs.length
        ? evRows.join('')
        : '<div class="mc-empty">' + (curDev ? '该设备暂无事件' : '暂无事件') + '</div>';
      evsEl.querySelectorAll('.mc-tag.dev').forEach(el => {
        el.onclick = () => setFilter(el.dataset.dev, el.dataset.host || null, el.dataset.name || '');
      });
      // 确认 / 撤销确认：确认时可选填备注（写进事件的 ackNote，随事件一起滚动淘汰）
      evsEl.querySelectorAll('.mc-ackbtn').forEach(btn => {
        btn.onclick = () => {
          const ts = Number(btn.dataset.ack);
          const ev = evs.find(x => Number(x.ts) === ts);
          if (!ev) { toast('事件已滚动淘汰'); return; }
          if (ev.ackAt) {
            confirmBox('撤销该事件的确认？（' + (ev.detail || '').slice(0, 60) + '）').then(async (yes) => {
              if (!yes) return;
              let r;
              try { r = await window.topoMonitor.eventUnack({ ts }); } catch (e) { toast('撤销失败：' + String((e && e.message) || e), 'error'); return; }
              if (!r || !r.ok) { toast('撤销失败：' + ((r && r.error) || '未知错误')); return; }
              toast('已撤销确认（未确认 ' + r.unacked + ' 条）');
              load();
            });
            return;
          }
          openModal({
            title: '确认事件',
            sub: (ev.name || ev.deviceId || '') + '　' + (ev.detail || '').slice(0, 120),
            fields: [{ name: 'note', label: '备注（可留空，便于值班交接）', value: '', ph: '如：已联系机房现场确认，等待备件' }],
            submit: '确认',
            onSubmit: async (v) => {
              let r;
              try { r = await window.topoMonitor.eventAck({ ts, note: v.note || '' }); } catch (e) { toast('确认失败：' + String((e && e.message) || e), 'error'); return false; }
              if (!r || !r.ok) { toast('确认失败：' + ((r && r.error) || '未知错误')); return false; }
              toast('已确认' + (v.note ? '（备注：' + v.note + '）' : '') + '　剩余未确认 ' + r.unacked + ' 条');
              load();
              return true;
            }
          });
        };
      });
      // 备份
      const baks = r.backups || [];
      baksEl.innerHTML = baks.length
        ? baks.map(b => '<div class="mc-bak"><span class="mc-bak-nm">' + U.escHtml(b.device + '@' + b.host) + '</span><span class="mc-bak-sub">' + b.count + ' 份 · 最近 ' + U.escHtml(U.fmtDateTime(new Date(b.lastAt))) + '</span></div>').join('')
        : '<div class="mc-empty">暂无配置备份</div>';
      // 顶部统计（任务总数 / 在线 / 离线 / 告警中 / 备份设备）——与设备列表状态图标口径一致
      const statOk = jobs.filter(j => !j.alert && j.probeOk !== false && j.state === 'monitoring').length;
      const statOff = jobs.filter(j => j.probeOk === false).length;
      const statAlert = jobs.filter(j => !!j.alert).length;
      const unackEl = ov.querySelector('#mcUnack');
      if (unackEl) { const n = Number(r.unacked || 0); unackEl.hidden = !n; unackEl.textContent = n ? String(n) : ''; unackEl.title = n ? (n + ' 条事件未确认（值班交接用：点事件右侧「确认」留痕）') : ''; }
      ov.querySelector('#mcSTotal').textContent = jobs.length;
      ov.querySelector('#mcSOk').textContent = statOk;
      ov.querySelector('#mcSOff').textContent = statOff;
      ov.querySelector('#mcSAlert').textContent = statAlert;
      ov.querySelector('#mcSBak').textContent = baks.length;
    } catch (e) { jobsEl.innerHTML = '<div class="mc-empty">加载失败</div>'; }
  }
  // 实时事件刷新
  const refreshOn = (() => {
    // 五路事件（状态/探测/告警/备份/重启）在同一探测周期内每台设备各发一条，
    // 直接逐条 load() 会造成 N 台设备每 30 秒 N 次整页全量重建（事件时间线滚动位置反复重置）。
    // 600ms 去抖把同批事件合并为一次刷新，语义仍是最终一致
    let t = null;
    return () => {
      if (t) clearTimeout(t);
      t = setTimeout(() => { t = null; if (document.body.contains(ov)) load(); }, 600);
    };
  })();
  // 接口流量实时推送：只更新缓存与当前设备详情，不整页刷新（避免其他页签闪烁）
  if (window.topoMonitor && window.topoMonitor.onIfTraffic) {
    const off = window.topoMonitor.onIfTraffic((info) => {
      if (!info || !info.key || !document.body.contains(ov)) return;
      const hist = ifCache.get(info.key) || [];
      hist.push({ ts: info.ts, ifs: info.ifs });
      while (hist.length > 120) hist.shift();
      ifCache.set(info.key, hist);
      if (curIfDev === info.key) renderIfaces(lastJobs);
    });
    if (typeof off === 'function') mcSubs.push(off);
  }
  // 性能采样实时推送（同接口流量：只更新缓存与当前设备）
  if (window.topoMonitor && window.topoMonitor.onPerf) {
    const off = window.topoMonitor.onPerf((info) => {
      if (!info || !info.key || !document.body.contains(ov)) return;
      const hist = perfCache.get(info.key) || [];
      hist.push({ ts: info.ts, cpu: info.cpu, mem: info.mem, up: info.up, temp: info.temp, fanMin: info.fanMin, fanCount: info.fanCount, watts: info.watts });
      while (hist.length > 120) hist.shift();
      perfCache.set(info.key, hist);
      if (curPerfDev === info.key) renderPerf(lastJobs);
    });
    if (typeof off === 'function') mcSubs.push(off);
  }
  if (window.topoMonitor) {
    for (const ch of ['onStatus', 'onProbe', 'onAlert', 'onBackup', 'onReboot']) {
      if (typeof window.topoMonitor[ch] === 'function') {
        const off = window.topoMonitor[ch](() => refreshOn());
        if (typeof off === 'function') mcSubs.push(off);
      }
    }
  }
  load();
  syncLinkStatus();   // 链路页首屏：拉一次主进程运行态（link 事件只推变化，历史状态要靠这次拉取）
}

/* ================= 监控日志浏览器（按设备/日期浏览、搜索） ================= */
function openMonitorLogs(devicePreset) {
  const bridge = monitorBridge();
  if (!bridge || !bridge.logsTree) { toast('日志浏览器需要桌面版（Electron）环境'); return; }
  const root = $('#modalRoot');
  const ov = document.createElement('div');
  ov.className = 'overlay';
  ov.innerHTML = `
    <div class="modal lb-dialog" role="dialog" style="width:900px;height:78vh">
      <h3>监控日志浏览器</h3>
      <div class="m-sub">按设备 / 日期 / 文件浏览后台监控日志（<userData>\monitor-logs），可搜索关键字并高亮定位。</div>
      <div class="lb-main">
        <div class="lb-side">
          <div class="lb-nav">
            <label>设备</label><select id="lbDevice"></select>
            <label>日期</label><select id="lbDate"></select>
          </div>
          <div class="lb-files" id="lbFiles"></div>
        </div>
        <div class="lb-body">
          <div class="lb-toolbar">
            <input id="lbSearch" type="text" placeholder="搜索关键字…" autocomplete="off"/>
            <span id="lbCount" class="lb-count"></span>
            <button type="button" class="tb" id="lbPrev" title="上一个匹配">↑</button>
            <button type="button" class="tb" id="lbNext" title="下一个匹配">↓</button>
            <button type="button" class="tb" data-act="ai">AI 解析</button>
            <button type="button" class="tb" data-act="openfolder">打开目录</button>
            <button type="button" class="tb" data-act="close">关闭</button>
          </div>
          <pre class="lb-content" id="lbContent" spellcheck="false"></pre>
        </div>
      </div>
    </div>`;
  root.appendChild(ov);
  ov.tabIndex = -1; ov.focus();
  const close = () => ov.remove();
  ov.addEventListener('pointerdown', (e) => { if (e.target === ov) close(); });
  ov.addEventListener('keydown', (e) => { if (e.key === 'Escape') { e.stopPropagation(); close(); } });
  let tree = { devices: [] };
  let cur = { device: '', date: '', file: '' };
  const devSel = ov.querySelector('#lbDevice');
  const dateSel = ov.querySelector('#lbDate');
  const filesEl = ov.querySelector('#lbFiles');
  const contentEl = ov.querySelector('#lbContent');
  const searchEl = ov.querySelector('#lbSearch');
  let rawContent = '';
  let rawTruncated = false; // 主进程只回传尾部 4MB 时为 true（渲染提示）
  let matches = [];   // {line, idx}
  let matchPos = -1;
  let globalHits = []; // 全局跨文件搜索扁平命中：{device,date,file,line,text}
  let hitPos = -1;
  let searchJob = 0;   // 竞态防护：只展示最后一次搜索的结果

  const renderFiles = () => {
    const dev = tree.devices.find(d => d.device === cur.device);
    const dt = dev && dev.dates.find(x => x.date === cur.date);
    const files = dt ? dt.files : [];
    filesEl.innerHTML = files.map(f => `<div class="lb-file${f.name === cur.file ? ' sel' : ''}" data-name="${U.escHtml(f.name)}"><span class="nm">${U.escHtml(f.name)}</span><span class="sub">${U.fmtSize(f.size)}</span></div>`).join('') || '<div class="lb-empty">该日期无日志文件</div>';
    filesEl.querySelectorAll('.lb-file').forEach(el => {
      el.onclick = async () => {
        cur.file = el.dataset.name;
        renderFiles();
        rawContent = '';
        rawTruncated = false;
        try {
          const r = await bridge.logsRead(cur.device, cur.date, cur.file);
          if (r && r.ok) { rawContent = r.content; rawTruncated = !!r.truncated; }
          else rawContent = '（读取失败：' + ((r && r.error) || '未知错误') + '）';
        } catch (e) { rawContent = '（读取失败）'; }
        // 点击具体文件：退出全局搜索态，直接浏览该文件
        if (searchEl.value.trim()) { searchEl.value = ''; globalHits = []; hitPos = -1; }
        renderFileWithTarget(-1);
      };
    });
  };
  const renderNav = () => {
    const devs = tree.devices.map(d => `<option value="${U.escHtml(d.device)}"${d.device === cur.device ? ' selected' : ''}>${U.escHtml(d.device)}</option>`).join('');
    devSel.innerHTML = devs || '<option value="">（无日志）</option>';
    const dev = tree.devices.find(d => d.device === cur.device);
    const dates = dev ? dev.dates.map(x => `<option value="${U.escHtml(x.date)}"${x.date === cur.date ? ' selected' : ''}>${U.escHtml(x.date)}</option>`).join('') : '';
    dateSel.innerHTML = dates || '<option value="">（无日期）</option>';
    renderFiles();
  };
  const applySearch = () => {
    const kw = searchEl.value.trim();
    if (!kw) { renderFileWithTarget(-1); return; }   // 无关键字：浏览当前文件
    doGlobalSearch(kw);                               // 有关键字：跨全部文件搜索
  };
  // 当前文件浏览渲染（targetLine >= 0 时定位高亮该行）
  const renderFileWithTarget = (targetLine) => {
    matches = [];
    matchPos = -1;
    const kw = searchEl.value.trim();
    const lines = rawContent ? rawContent.split('\n') : [];
    const lower = kw.toLowerCase();
    if (kw) {
      for (let i = 0; i < lines.length; i++) {
        if (lines[i].toLowerCase().indexOf(lower) >= 0) matches.push(i);
      }
    }
    // 行号命中集合：4MB 日志数万行时数组 includes 是二次方扫描，Set 判定 O(1)
    const matchSet = kw ? new Set(matches) : null;
    const targetIdx = targetLine >= 0 ? targetLine : (matches.length ? matches[0] : -1);
    const headNote = rawTruncated ? '<div class="lb-note" style="color:var(--muted,#64748b)">（文件超过 4MB，仅显示末尾 4MB；完整内容请用「打开目录」查看）</div>' : '';
    contentEl.innerHTML = headNote + lines.map((ln, i) => {
      let html = U.escHtml(ln);
      if (kw) {
        const idx = ln.toLowerCase().indexOf(lower);
        if (idx >= 0) html = U.escHtml(ln.slice(0, idx)) + '<mark>' + U.escHtml(ln.slice(idx, idx + kw.length)) + '</mark>' + U.escHtml(ln.slice(idx + kw.length));
      }
      return '<div class="lb-line' + (matchSet && matchSet.has(i) ? ' hit' : '') + (i === targetIdx ? ' cur' : '') + '">' + html + '</div>';
    }).join('');
    ov.querySelector('#lbCount').textContent = rawContent ? (matches.length ? matches.length + ' 处匹配' : lines.length + ' 行') : '';
    if (targetIdx >= 0) {
      const el = contentEl.querySelectorAll('.lb-line')[targetIdx];
      if (el) el.scrollIntoView({ block: 'center' });
    }
  };
  // 全局跨文件搜索：主进程扫全部日志文件，结果列表展示每个文件里的匹配行，点击跳转定位
  const doGlobalSearch = (kw) => {
    const my = ++searchJob;
    globalHits = [];
    hitPos = -1;
    clearTimeout(doGlobalSearch._t);
    doGlobalSearch._t = setTimeout(async () => {
      if (my !== searchJob) return; // 输入已变化，丢弃过期结果
      if (!bridge.logsSearch) { contentEl.innerHTML = '<div class="lb-empty">当前环境不支持全局搜索</div>'; ov.querySelector('#lbCount').textContent = ''; return; }
      let r = null;
      try { r = await bridge.logsSearch(kw); } catch (e) { r = null; }
      if (my !== searchJob) return;
      if (!r || !r.ok) {
        contentEl.innerHTML = '<div class="lb-empty">搜索失败：' + U.escHtml((r && r.error) || '未知错误') + '</div>';
        ov.querySelector('#lbCount').textContent = '';
        return;
      }
      for (const it of (r.items || [])) {
        for (const mt of (it.matches || [])) globalHits.push({ device: it.device, date: it.date, file: it.file, line: mt.line, text: mt.text });
      }
      ov.querySelector('#lbCount').textContent = r.total + ' 处匹配（' + (r.items || []).length + ' 个文件）';
      if (!globalHits.length) { contentEl.innerHTML = '<div class="lb-empty">未找到匹配内容</div>'; return; }
      const kv = kw.toLowerCase();
      contentEl.innerHTML = globalHits.map((h, i) => {
        const idx = h.text.toLowerCase().indexOf(kv);
        let html = U.escHtml(h.text);
        if (idx >= 0) html = U.escHtml(h.text.slice(0, idx)) + '<mark>' + U.escHtml(h.text.slice(idx, idx + kw.length)) + '</mark>' + U.escHtml(h.text.slice(idx + kw.length));
        return '<div class="lb-sres" data-i="' + i + '">'
          + '<span class="fr">' + U.escHtml(h.device) + ' / ' + U.escHtml(h.date) + ' / ' + U.escHtml(h.file) + ' · 第 ' + (h.line + 1) + ' 行</span>'
          + '<span class="mt">' + html + '</span></div>';
      }).join('');
      contentEl.querySelectorAll('.lb-sres').forEach(el => {
        el.onclick = () => loadHit(parseInt(el.dataset.i, 10));
      });
    }, 300);
  };
  // 加载命中文件并定位到匹配行（同步侧栏/日期选择器）
  const loadHit = async (i) => {
    if (!globalHits.length) return;
    const h = globalHits[i];
    hitPos = i;
    cur.device = h.device; cur.date = h.date; cur.file = h.file;
    devSel.value = h.device;
    dateSel.value = h.date;
    renderNav();
    rawContent = '';
    try { const r = await bridge.logsRead(h.device, h.date, h.file); if (r && r.ok) { rawContent = r.content; rawTruncated = !!r.truncated; } } catch (e) { rawContent = ''; }
    renderFileWithTarget(h.line);
  };
  const jumpTo = (pos) => {
    if (!matches.length) return;
    matchPos = (pos + matches.length) % matches.length;
    const lineEls = contentEl.querySelectorAll('.lb-line');
    lineEls.forEach((el, i) => el.classList.toggle('cur', i === matches[matchPos]));
    const el = lineEls[matches[matchPos]];
    if (el) el.scrollIntoView({ block: 'center' });
  };
  devSel.addEventListener('change', () => {
    cur.device = devSel.value;
    const dev = tree.devices.find(d => d.device === cur.device);
    cur.date = dev && dev.dates.length ? dev.dates[0].date : '';
    cur.file = '';
    rawContent = '';
    renderNav();
    applySearch();
  });
  dateSel.addEventListener('change', () => {
    cur.date = dateSel.value;
    cur.file = '';
    rawContent = '';
    renderNav();
    applySearch();
  });
  searchEl.addEventListener('input', applySearch);
  const stepHit = (dir) => {
    // 全局搜索态：跨文件遍历全部命中；否则当前文件内跳转
    if (globalHits.length && searchEl.value.trim()) {
      const i = (hitPos + dir + globalHits.length) % globalHits.length;
      loadHit(i);
    } else jumpTo(matchPos + dir);
  };
  ov.querySelector('#lbPrev').onclick = () => stepHit(-1);
  ov.querySelector('#lbNext').onclick = () => stepHit(1);
  ov.querySelector('[data-act=openfolder]').onclick = async () => { try { await bridge.openLogs(cur.device || ''); } catch (e) {} };
  ov.querySelector('[data-act=ai]').onclick = () => {
    if (!cur.device || !cur.date || !cur.file) { toast('请先在左侧选择一个日志文件再进行 AI 解析'); return; }
    const device = cur.device, date = cur.date, file = cur.file;
    openAiAnalysis('logs', {
      title: device + '/' + date + '/' + file,
      load: async () => {
        const r = await bridge.logsRead(device, date, file);
        if (!r || !r.ok) throw new Error((r && r.error) || '读取日志失败');
        return r.content;
      }
    });
  };
  ov.querySelector('[data-act=close]').onclick = close;

  bridge.logsTree().then((r) => {
    if (r && r.ok) tree = r;
    if (devicePreset) {
      const hit = tree.devices.find(d => d.device === String(devicePreset));
      if (hit) { cur.device = hit.device; cur.date = hit.dates[0] ? hit.dates[0].date : ''; if (cur.date && hit.dates[0].files.length) cur.file = hit.dates[0].files[0].name; }
    }
    if (!cur.device && tree.devices.length) {
      cur.device = tree.devices[0].device;
      cur.date = tree.devices[0].dates[0] ? tree.devices[0].dates[0].date : '';
      if (cur.date && tree.devices[0].dates[0].files.length) cur.file = tree.devices[0].dates[0].files[0].name;
    }
    renderNav();
    if (cur.file) {
      bridge.logsRead(cur.device, cur.date, cur.file).then((r2) => {
        if (r2 && r2.ok) { rawContent = r2.content; rawTruncated = !!r2.truncated; }
        applySearch();
      }).catch(() => applySearch());
    } else applySearch();
  }).catch(() => renderNav());
}

/* ================= 配置备份中心（自动备份的历史 + 对比差异） ================= */
/* 配置 diff 行渲染（同设备两份备份对比与跨设备漂移对比共用；d 为主进程 diffConfigText/diffLines 结构） */
function fmtBackupDiff(d) {
  if (!d.ok) return '（对比失败：' + U.escHtml(d.error || '') + '）'; // 返回值可能经 innerHTML 渲染，内部也转义
  if (!d.changed) return '两份备份内容一致';
  const html = [];
  for (const h of d.hunks) {
    if (h.type === 'ctx') {
      for (const ln of h.lines) html.push('<div class="dl-ctx"><span class="no">' + (ln.aNo || '') + '</span>' + U.escHtml(ln.text) + '</div>');
    } else {
      for (const ln of h.lines) {
        const cls = ln.type === 'add' ? 'dl-add' : (ln.type === 'del' ? 'dl-del' : 'dl-ctx');
        const no = ln.type === 'add' ? ln.bNo : (ln.type === 'del' ? ln.aNo : (ln.aNo || ''));
        const mark = ln.type === 'add' ? '+' : (ln.type === 'del' ? '-' : ' ');
        html.push('<div class="' + cls + '"><span class="no">' + (no || '') + '</span>' + mark + ' ' + U.escHtml(ln.text) + '</div>');
      }
    }
  }
  return html.join('');
}

/* ================= 跨设备配置对比（配置漂移检测） ================= */
/* 两台设备各选一份备份做行级 diff（双机/堆叠成员、同批次接入交换机找配置漂移）。
 *  与同设备对比同口径：主进程先按「易变行忽略规则」过滤噪声行再 diff（备份中心叠开） */
function openConfigCrossDiff() {
  if (!(window.topoConfigBackup && window.topoConfigBackup.diffCross)) { toast('跨设备对比需要桌面版（Electron）环境'); return; }
  const ov = document.createElement('div');
  ov.className = 'overlay';
  ov.innerHTML = `
    <div class="modal bk-dialog" role="dialog" style="width:960px;height:78vh">
      <h3>跨设备配置对比（配置漂移）</h3>
      <div class="m-sub">两台设备各选一份备份对比差异；已按「易变行忽略规则」过滤时钟/时间戳这类噪声行，界面看到的差异即真实配置差异</div>
      <div style="display:flex;gap:10px;align-items:flex-end;flex-wrap:wrap;margin:10px 0">
        <label style="flex:1;min-width:230px">设备 A<br><select id="cdDevA" style="width:100%"></select></label>
        <label style="flex:1;min-width:230px">备份 A<br><select id="cdFileA" style="width:100%"></select></label>
        <span style="padding:0 2px 20px;font-size:16px">⇄</span>
        <label style="flex:1;min-width:230px">设备 B<br><select id="cdDevB" style="width:100%"></select></label>
        <label style="flex:1;min-width:230px">备份 B<br><select id="cdFileB" style="width:100%"></select></label>
        <button type="button" class="tb primary" id="cdGo" style="margin-bottom:2px">对比</button>
      </div>
      <div id="cdInfo" class="bk-diffinfo" style="margin:0 0 6px"></div>
      <pre class="bk-content" id="cdOut" spellcheck="false">在上方选择两台设备（默认各取最近一份备份）后点「对比」。</pre>
      <div style="text-align:right;margin-top:10px"><button type="button" class="tb" data-act="close">关闭</button></div>
    </div>`;
  const rootEl = $('#modalRoot');
  rootEl.appendChild(ov);
  ov.tabIndex = -1; ov.focus();
  const close = () => ov.remove();
  ov.addEventListener('pointerdown', (e) => { if (e.target === ov) close(); });
  ov.addEventListener('keydown', (e) => { if (e.key === 'Escape') { e.stopPropagation(); close(); } });
  const devA = ov.querySelector('#cdDevA'), devB = ov.querySelector('#cdDevB');
  const fileA = ov.querySelector('#cdFileA'), fileB = ov.querySelector('#cdFileB');
  const info = ov.querySelector('#cdInfo'), out = ov.querySelector('#cdOut');
  // 设备列表项：device@host 作为一个选项（同一设备名多管理口会各自成项）；value 用索引，
  // 设备名是用户自由文本、可能含 '@'，不能拿字符串拼拆当键
  let hosts = [];
  const opt = (v, label) => `<option value="${U.escHtml(v)}">${U.escHtml(label)}</option>`;
  const hostOf = (devSel) => (devSel.value !== '' && hosts[+devSel.value]) || null;
  const fillFiles = async (devSel, fileSel) => {
    const my = (fileSel._seq = (fileSel._seq || 0) + 1); // 快速切换设备时，晚到的旧响应作废
    fileSel.innerHTML = '<option value="">（无备份）</option>';
    const h = hostOf(devSel);
    if (!h) return;
    try {
      const r = await window.topoConfigBackup.list(h.device, h.host);
      if (my !== fileSel._seq) return;
      const items = (r && r.ok && Array.isArray(r.items)) ? r.items.slice().sort((x, y) => y.time - x.time) : [];
      fileSel.innerHTML = items.length
        ? items.map(i => opt(i.name, i.name + (i.first ? '（首次）' : ''))).join('')
        : '<option value="">（无备份）</option>';
    } catch (e) { /* 网络桥异常时保留下拉占位 */ }
  };
  const loadHosts = async () => {
    try {
      const r = await window.topoConfigBackup.hosts();
      hosts = (r && r.ok && Array.isArray(r.items)) ? r.items.filter(h => h.count > 0) : [];
    } catch (e) { hosts = []; }
    const html = hosts.length
      ? hosts.map((h, i) => opt(String(i), h.device + '（' + h.host + ' · ' + h.count + ' 份）')).join('')
      : '<option value="">（暂无有备份的设备）</option>';
    devA.innerHTML = html; devB.innerHTML = html;
    if (hosts.length >= 2) devB.selectedIndex = 1; // 默认选两台不同设备
    await fillFiles(devA, fileA);
    await fillFiles(devB, fileB);
  };
  devA.onchange = () => fillFiles(devA, fileA);
  devB.onchange = () => fillFiles(devB, fileB);
  ov.querySelector('#cdGo').onclick = async () => {
    const ha = hostOf(devA), hb = hostOf(devB);
    if (!ha || !hb) { toast('请选择两台有备份的设备'); return; }
    if (ha === hb) { toast('请选择两台不同的设备'); return; }
    if (!fileA.value || !fileB.value) { toast('所选设备没有可对比的备份'); return; }
    out.textContent = '对比中…';
    info.textContent = '';
    try {
      const d = await window.topoConfigBackup.diffCross(
        { device: ha.device, host: ha.host, name: fileA.value },
        { device: hb.device, host: hb.host, name: fileB.value });
      if (!d || !d.ok) { out.textContent = '（对比失败：' + ((d && d.error) || '未知错误') + '）'; return; }
      info.textContent = `${ha.device} / ${fileA.value}  ⇄  ${hb.device} / ${fileB.value}（+${d.added || 0}/-${d.removed || 0} 行`
        + (d.ignoredRules ? '，已按 ' + d.ignoredRules + ' 条规则忽略易变行' : '') + '）'
        + (d.summary ? '　变更摘要：' + d.summary : '');
      out.innerHTML = d.changed ? fmtBackupDiff(d) : '<div class="bk-empty">两台设备在忽略易变行后配置完全一致（无漂移）。</div>';
    } catch (e) { out.textContent = '（对比失败）'; }
  };
  loadHosts();
}

/* ================= 配置备份全文检索（跨设备 / 跨时间找一行配置） =================
 * 备份库本身只提供「按设备看列表 / 两份 diff」，回答不了「10.1.1.0/24 配在哪」「谁还开着 telnet」。
 * 检索在主进程工作线程内完成；这里只做查询与结果渲染，口令打码由主进程按查询参数处理。 */
function openConfigSearch(presetDevice) {
  if (!(window.topoConfigBackup && window.topoConfigBackup.search)) { toast('配置检索需要桌面版（Electron）环境'); return; }
  const ov = document.createElement('div');
  ov.className = 'overlay';
  ov.innerHTML =
    '<div class="modal cs-dialog" role="dialog" style="width:1100px;height:84vh;display:flex;flex-direction:column">' +
      '<h3>配置备份全文检索</h3>' +
      '<div class="m-sub">跨设备、跨时间在所有配置备份里找一行配置：谁还开着 telnet、某网段配在哪、某条 ACL 从哪台设备抄来。扫描在本机工作线程内完成，不上传任何数据。</div>' +
      '<div class="cs-bar">' +
        '<input id="csKw" type="text" placeholder="关键字或正则，如 10.1.1.0 / telnet / snmp-server community" style="flex:1;min-width:260px"/>' +
        '<select id="csDev"><option value="">全部设备</option></select>' +
        '<select id="csRange"><option value="0">全部时间</option><option value="7">近 7 天</option><option value="30">近 30 天</option><option value="90">近 90 天</option></select>' +
        '<label class="ck-inline"><input id="csRegex" type="checkbox"/>正则</label>' +
        '<label class="ck-inline"><input id="csCase" type="checkbox"/>区分大小写</label>' +
        '<label class="ck-inline" title="从 password / secret / community 等关键字起打码，避免截图与导出泄密"><input id="csMask" type="checkbox" checked/>口令打码</label>' +
        '<button type="button" class="tb primary" id="csGo">检索</button>' +
      '</div>' +
      '<div id="csInfo" class="bk-diffinfo" style="margin:6px 0"></div>' +
      '<div id="csBody" class="cs-body"><div class="bk-empty">输入关键字后回车或点「检索」。</div></div>' +
      '<div class="m-actions"><button type="button" class="tb" id="csCsv" disabled>导出 CSV</button><span style="flex:1"></span><button type="button" class="tb" data-act="close">关闭</button></div>' +
    '</div>';
  $('#modalRoot').appendChild(ov);
  ov.tabIndex = -1; ov.focus();
  const close = () => ov.remove();
  ov.addEventListener('pointerdown', (e) => { if (e.target === ov) close(); });
  ov.addEventListener('keydown', (e) => { if (e.key === 'Escape') { e.stopPropagation(); close(); } });
  ov.querySelector('[data-act=close]').onclick = close;
  const kwEl = ov.querySelector('#csKw'), devEl = ov.querySelector('#csDev'), rangeEl = ov.querySelector('#csRange');
  const regexEl = ov.querySelector('#csRegex'), caseEl = ov.querySelector('#csCase'), maskEl = ov.querySelector('#csMask');
  const infoEl = ov.querySelector('#csInfo'), bodyEl = ov.querySelector('#csBody'), csvBtn = ov.querySelector('#csCsv');
  let last = null;

  // 正则元字符转义（不用正则字面量，避免与构建/拼接脚本的转义层级纠缠）：逐个字符判断，反斜杠用码位构造
  const escRe = (s) => {
    const SPECIAL = '^$.*+?()[]{}|';
    let out = '';
    for (const ch of String(s)) out += SPECIAL.indexOf(ch) >= 0 ? String.fromCharCode(92) + ch : ch;
    return out;
  };
  const markHtml = (raw) => {
    if (!last) return U.escHtml(raw);
    const kw = String(last.query.keyword || '');
    if (!kw) return U.escHtml(raw);
    // 正则模式：复用合规规则同款嵌套量词启发式——高亮在主线程逐行 exec，
    // 用户自输入的灾难性正则会卡死主窗口界面（用户自伤型 ReDoS，尽力拦截）
    if (last.query.regex && /\([^()]*[+*?{|][^()]*\)[+*{]/.test(kw)) return U.escHtml(raw);
    let re = null;
    try {
      re = new RegExp(last.query.regex ? kw : escRe(kw), 'g' + (last.query.caseSensitive ? '' : 'i'));
    } catch (e) { return U.escHtml(raw); }
    let out = '', pos = 0, m, n = 0;
    while (n++ < 50 && (m = re.exec(raw))) {
      if (!m[0]) { re.lastIndex++; continue; }
      out += U.escHtml(raw.slice(pos, m.index)) + '<mark>' + U.escHtml(m[0]) + '</mark>';
      pos = m.index + m[0].length;
    }
    return out + U.escHtml(raw.slice(pos));
  };

  const render = (rep) => {
    last = rep;
    if (!rep.items.length) {
      bodyEl.innerHTML = '<div class="bk-empty">没有命中：换个关键字，或放宽设备 / 时间范围。</div>';
      csvBtn.disabled = true;
      return;
    }
    const html = rep.items.map((it) => {
      const hits = it.matches.map((m) => {
        let rows = '<div class="cs-hit"><div class="cs-ln">' + m.line + '</div><div class="cs-code">';
        for (const b of m.before) rows += '<div class="cs-ctx">' + U.escHtml(b) + '</div>';
        rows += '<div class="cs-main">' + markHtml(m.text) + '</div>';
        for (const a of m.after) rows += '<div class="cs-ctx">' + U.escHtml(a) + '</div>';
        return rows + '</div></div>';
      }).join('');
      return '<div class="cs-file">' +
        '<div class="cs-file-head"><b>' + U.escHtml(it.device) + '</b>' +
        '<span class="sub">' + U.escHtml(it.host) + ' · ' + U.escHtml(U.fmtDateTime(new Date(it.ts))) + ' · ' + U.escHtml(it.name) + '</span>' +
        '<span class="cs-count">' + it.matches.length + ' 处</span>' +
        '</div>' + hits + '</div>';
    }).join('');
    bodyEl.innerHTML = html;
    csvBtn.disabled = false;
  };

  const run = async () => {
    const keyword = kwEl.value.trim();
    if (!keyword) { toast('请输入检索关键字'); kwEl.focus(); return; }
    const days = Number(rangeEl.value) || 0;
    const p = {
      keyword, regex: regexEl.checked, caseSensitive: caseEl.checked,
      device: devEl.value || '', maskSecrets: maskEl.checked, context: 2,
      from: days ? Date.now() - days * 86400000 : 0
    };
    bodyEl.innerHTML = '<div class="bk-empty">检索中…（备份多时需要几秒）</div>';
    infoEl.textContent = '';
    csvBtn.disabled = true;
    let rep = null;
    try { rep = await window.topoConfigBackup.search(p); } catch (e) { rep = null; }
    if (!rep || !rep.ok) {
      bodyEl.innerHTML = '<div class="bk-empty">检索失败：' + U.escHtml((rep && rep.error) || '未知错误') + '</div>';
      return;
    }
    render(rep);
    infoEl.textContent = '扫描 ' + rep.scanned + ' 份备份，' + rep.files + ' 份命中 ' + rep.total + ' 处，用时 ' + rep.elapsedMs + 'ms'
      + (rep.truncated ? '；已达上限，结果被截断（请缩小范围或加关键字）' : '')
      + (rep.masked ? '；口令类内容已打码' : '；未打码');
  };

  const loadDevices = async () => {
    let hosts = [];
    try { const r = await window.topoConfigBackup.hosts(); hosts = (r && r.ok && Array.isArray(r.items)) ? r.items : []; } catch (e) { hosts = []; }
    const names = [];
    for (const h of hosts) if (h.device && names.indexOf(h.device) < 0) names.push(h.device);
    names.sort();
    devEl.innerHTML = '<option value="">全部设备</option>' + names.map(n => '<option value="' + U.escHtml(n) + '">' + U.escHtml(n) + '</option>').join('');
    if (presetDevice && names.indexOf(presetDevice) >= 0) devEl.value = presetDevice;
  };
  ov.querySelector('#csGo').onclick = run;
  kwEl.addEventListener('keydown', (e) => { if (e.key === 'Enter') { e.preventDefault(); run(); } });
  csvBtn.onclick = () => {
    if (!last) return;
    const rows = [['设备', '管理地址', '备份', '时间', '行号', '命中行', '已打码']];
    for (const it of last.items) for (const m of it.matches) {
      rows.push([it.device, it.host, it.name, U.fmtDateTime(new Date(it.ts)), String(m.line), m.text, last.masked ? '是' : '否']);
    }
    U.download('配置检索_' + U.fmtDate() + '.csv', new Blob([U.buildCSV(rows)], { type: 'text/csv;charset=utf-8' }));
    toast('已导出检索结果 CSV');
  };
  loadDevices();
  setTimeout(() => { if (document.body.contains(ov)) kwEl.focus(); }, 200);
}

function openConfigBackups(devicePreset) {
  if (!window.topoConfigBackup) { toast('配置备份需要桌面版（Electron）环境'); return; }
  const root = $('#modalRoot');
  const ov = document.createElement('div');
  ov.className = 'overlay';
  ov.innerHTML = `
    <div class="modal bk-dialog" role="dialog" style="width:980px;height:80vh">
      <h3>配置备份中心</h3>
      <div class="m-sub">监控中开启「自动备份」后，设备配置会按间隔抓取归档（<userData>\config-backups）。勾选两份备份可对比差异（旧 → 新）。</div>
      <div class="bk-main">
        <div class="bk-side">
          <div class="bk-hosts" id="bkHosts"></div>
          <div class="bk-files" id="bkFiles"></div>
        </div>
        <div class="bk-body">
          <div class="bk-toolbar">
            <span id="bkDiffInfo" class="bk-diffinfo"></span>
            <button type="button" class="tb" id="bkDiff" disabled>对比选中（旧 → 新）</button>
            <button type="button" class="tb" id="bkCross" title="两台设备各选一份备份对比差异（双机/堆叠成员、同批次接入交换机找配置漂移）">跨设备对比…</button>
            <button type="button" class="tb" id="bkSearch" title="跨设备、跨时间检索配置行：谁还开着 telnet、某网段配在哪、某条 ACL 从哪台设备抄来">全文检索…</button>
            <button type="button" class="tb" id="bkRestore" title="勾选一份备份，与最近一份备份生成恢复变更单，进入「配置变更下发」走 dry-run → 强制前置备份 → 逐行下发">恢复此备份…</button>
            <button type="button" class="tb" id="bkDelete" disabled>删除选中</button>
            <button type="button" class="tb" id="bkComp">合规检查…</button>
            <button type="button" class="tb" id="bkAi">AI 解析…</button>
            <button type="button" class="tb" id="bkIgnores" title="配置里时钟/运行时长/时间戳这类天天变却不代表有人改配置的行，在此按正则忽略，避免「配置有变化」天天误报">变更忽略规则…</button>
            <button type="button" class="tb" id="bkNow">立即备份当前地址</button>
            <button type="button" class="tb" data-act="openfolder">打开目录</button>
            <button type="button" class="tb" data-act="close">关闭</button>
          </div>
          <pre class="bk-content" id="bkContent" spellcheck="false"></pre>
        </div>
      </div>
    </div>`;
  root.appendChild(ov);
  ov.tabIndex = -1; ov.focus();
  const close = () => ov.remove();
  ov.addEventListener('pointerdown', (e) => { if (e.target === ov) close(); });
  ov.addEventListener('keydown', (e) => { if (e.key === 'Escape') { e.stopPropagation(); close(); } });
  let cur = { device: '', host: '' };
  let items = [];
  let sel = new Set();

  const hostEl = ov.querySelector('#bkHosts');
  const filesEl = ov.querySelector('#bkFiles');
  const contentEl = ov.querySelector('#bkContent');
  const diffBtn = ov.querySelector('#bkDiff');
  const delBtn = ov.querySelector('#bkDelete');
  const restoreBtn = ov.querySelector('#bkRestore');
  const diffInfoEl = ov.querySelector('#bkDiffInfo');

  const renderFiles = () => {
    filesEl.innerHTML = items.map(f => `<label class="bk-file${sel.has(f.name) ? ' sel' : ''}" data-name="${U.escHtml(f.name)}"><input type="checkbox" class="bk-chk" data-name="${U.escHtml(f.name)}"${sel.has(f.name) ? ' checked' : ''}/><span class="nm">${U.escHtml(f.name)}</span><span class="sub">${U.fmtDateTime(new Date(f.time))} · ${U.fmtSize(f.size)}</span></label>`).join('') || '<div class="bk-empty">该地址暂无备份（开启监控的「自动备份」后自动生成）</div>';
    filesEl.querySelectorAll('.bk-file').forEach(el => {
      el.querySelector('input').addEventListener('change', () => {
        const name = el.dataset.name;
        if (sel.has(name)) sel.delete(name); else sel.add(name);
        if (sel.size > 2) { const first = sel.values().next().value; sel.delete(first); }
        renderFiles();
        updateBtns();
      });
      el.addEventListener('dblclick', () => viewFile(el.dataset.name));
    });
  };
  const updateBtns = () => {
    diffBtn.disabled = sel.size !== 2;
    delBtn.disabled = sel.size !== 1;
    restoreBtn.disabled = sel.size !== 1;
  };
  const viewFile = async (name) => {
    try {
      const r = await window.topoConfigBackup.read(cur.device, cur.host, name);
      contentEl.textContent = r && r.ok ? r.content : ('（读取失败：' + ((r && r.error) || '未知错误') + '）');
      diffInfoEl.textContent = '查看 ' + name;
    } catch (e) { contentEl.textContent = '（读取失败）'; }
  };
  let filesSeq = 0; // 计数器放 loadHosts 外层：重绘重置会让连点主机的旧响应守卫失效
  const loadFiles = async () => {
    const my = ++filesSeq; // 快速连点两台主机时，晚到的旧 list 响应作废（否则 items 与 cur 各指一台，双击读文件必失败）
    const r2 = await window.topoConfigBackup.list(cur.device, cur.host);
    if (my !== filesSeq) return;
    items = (r2 && r2.ok && r2.items) || [];
    renderFiles();
    updateBtns();
    contentEl.textContent = '';
    diffInfoEl.textContent = '';
  };
  const loadHosts = async () => {
    try {
      const r = await window.topoConfigBackup.hosts();
      const items2 = (r && r.ok && Array.isArray(r.items)) ? r.items.slice() : [];
      // 合并「正在监控且已开启自动备份、但尚未产生备份」的地址，让首份备份也能用「立即备份」触发
      try {
        const st = await window.topoMonitor.status();
        const mon = (st && st.ok && Array.isArray(st.items)) ? st.items : [];
        const known = new Set(items2.map(h => h.device + '@' + h.host));
        for (const it of mon) {
          if (!it.backupEnabled || !it.host) continue;
          const dev = it.name || it.deviceId || '';
          if (!dev || known.has(dev + '@' + it.host)) continue;
          known.add(dev + '@' + it.host);
          items2.push({ device: dev, host: it.host, count: 0, lastAt: 0, last: null, pending: true });
        }
      } catch (e) { /* 忽略：监控桥不可用时仅展示已有备份 */ }
      hostEl.innerHTML = items2.map(h => `<div class="bk-host${h.device === cur.device && h.host === cur.host ? ' sel' : ''}" data-d="${U.escHtml(h.device)}" data-h="${U.escHtml(h.host)}"><span class="nm">${U.escHtml(h.device)}</span><span class="sub">${U.escHtml(h.host)} · ${h.pending ? '监控中' : h.count + ' 份'} · ${h.pending ? '尚未产生备份' : '最近 ' + U.fmtDateTime(new Date(h.lastAt))}</span></div>`).join('') || '<div class="bk-empty">暂无配置备份（开启监控的「自动备份」后自动生成）</div>';
      hostEl.querySelectorAll('.bk-host').forEach(el => {
        el.onclick = () => {
          cur.device = el.dataset.d;
          cur.host = el.dataset.h;
          sel.clear();
          loadHosts();
          loadFiles();
        };
      });
      if (devicePreset) {
        const hit = items2.find(h => h.device === String(devicePreset));
        if (hit) {
          cur.device = hit.device; cur.host = hit.host;
          loadFiles();
          loadHosts(); // 重绘选中态
          return;
        }
      }
    } catch (e) { hostEl.innerHTML = '<div class="bk-empty">加载失败</div>'; }
  };
  diffBtn.onclick = async () => {
    if (sel.size !== 2) return;
    const [a, b] = [...sel];
    // 时间早的作为旧版本
    const fa = items.find(i => i.name === a), fb = items.find(i => i.name === b);
    const [oldN, newN] = (fa && fb && fa.time <= fb.time) ? [a, b] : [b, a];
    try {
      const d = await window.topoConfigBackup.diff(cur.device, cur.host, oldN, newN);
      if (!d || !d.ok) { diffInfoEl.textContent = ''; contentEl.textContent = '（对比失败：' + ((d && d.error) || '') + '）'; return; }
      diffInfoEl.textContent = '对比 ' + oldN + ' → ' + newN + '（+' + (d.added || 0) + '/-' + (d.removed || 0) + ' 行'
        + (d.ignoredRules ? '，已按 ' + d.ignoredRules + ' 条规则忽略易变行' : '') + '）';
      contentEl.innerHTML = d.changed
        ? fmtBackupDiff(d)
        : '<div class="bk-empty">两份备份在忽略易变行后完全一致（时钟 / 运行时长这类噪声行不算变更）。</div>';
    } catch (e) { contentEl.textContent = '（对比失败）'; }
  };
  ov.querySelector('#bkComp').onclick = () => { close(); openComplianceCheck(); };
  ov.querySelector('#bkCross').onclick = () => openConfigCrossDiff();
  ov.querySelector('#bkSearch').onclick = () => openConfigSearch(cur.device || '');
  // 恢复此备份：与最近一份备份（当前配置的近似）生成恢复变更单 → 进入「配置变更下发」走既有安全闸门
  restoreBtn.onclick = async () => {
    if (sel.size !== 1) return;
    const name = [...sel][0];
    const device = cur.device, host = cur.host;
    if (!device || !host) { toast('请先在左侧选择一台设备'); return; }
    try {
      const ls = await window.topoConfigBackup.list(device, host);
      const items = (ls && ls.ok && Array.isArray(ls.items)) ? ls.items : [];
      if (!items.length) { toast('该设备没有配置备份'); return; }
      if (name === items[0].name) { toast('所选备份已是最新一份（即当前配置记录）：无需恢复'); return; }
      const [rd, rc] = await Promise.all([
        window.topoConfigBackup.read(device, host, name),
        window.topoConfigBackup.read(device, host, items[0].name)
      ]);
      if (!rd || !rd.ok || !rc || !rc.ok) { toast('读取备份失败：' + ((rd && rd.error) || (rc && rc.error) || '')); return; }
      const node = state.nodes.find(n => String(n.name || n.id) === device && U.nodeMgmts(n).includes(host));
      const vendor = (node && U.DEPLOY_VENDORS[node.vendor]) ? node.vendor : 'huawei';
      const plan = U.buildRestoreChangeSet(String(rd.content || ''), String(rc.content || ''), vendor);
      if (!plan.ok) { toast(plan.error || '生成恢复变更单失败'); return; }
      if (!plan.text) { toast('与所选备份对比无差异，无需恢复'); return; }
      const summary = '将为 ' + device + '（' + host + '）生成恢复变更单：删除 ' + plan.del + ' 行 / 恢复+覆盖 ' + plan.add + ' 行'
        + (plan.manual.length ? ' / 需人工 ' + plan.manual.length + ' 行' : '')
        + '。以最近一份备份（' + items[0].name + '）为当前配置的近似；进入「配置变更下发」后仍会先 dry-run 预判、强制前置备份，逐行失败即停。';
      if (!(await confirmBox(summary))) return;
      close();
      openConfigDeploy(node ? node.id : '', { plan: plan.text });
    } catch (e) { toast('生成恢复变更单失败'); }
  };
  ov.querySelector('#bkIgnores').onclick = () => openConfigIgnoreRules();
  ov.querySelector('#bkAi').onclick = () => {
    if (sel.size !== 1) { toast('请先勾选一份备份再进行 AI 解析'); return; }
    const name = [...sel][0];
    const device = cur.device, host = cur.host;
    openAiAnalysis('config', {
      title: device + '/' + host + '/' + name,
      load: async () => {
        const r = await window.topoConfigBackup.read(device, host, name);
        if (!r || !r.ok) throw new Error((r && r.error) || '读取备份失败');
        return r.content;
      }
    });
  };
  ov.querySelector('#bkNow').onclick = async () => {
    if (!cur.host) { toast('请先选择一个管理地址'); return; }
    if (!window.topoMonitor || !window.topoMonitor.runBackup) { toast('立即备份需要监控任务在运行'); return; }
    const key = monitorKey(cur.device, cur.host);
    const r = await window.topoMonitor.runBackup(key);
    if (r && r.ok) {
      if (r.saved) { toast('已保存新备份：' + (r.name || '')); loadHosts(); }
      else if (r.skipped) toast('已备份：内容与上次一致，未新增文件（「无变化不新增」已开启）');
      else toast('备份未产生新文件：' + (r.error || '命令无输出'));
    } else {
      toast((r && r.error) || '触发备份失败');
    }
  };
  delBtn.onclick = async () => {
    if (sel.size !== 1) return;
    const name = [...sel][0];
    const r = await window.topoConfigBackup.remove(cur.device, cur.host, name);
    if (r && r.ok) { sel.clear(); const r2 = await window.topoConfigBackup.list(cur.device, cur.host); items = (r2 && r2.ok && r2.items) || []; renderFiles(); updateBtns(); toast('已删除备份 ' + name); }
    else toast('删除失败');
  };
  ov.querySelector('[data-act=openfolder]').onclick = () => { window.topoConfigBackup.openFolder().catch(() => {}); };
  ov.querySelector('[data-act=close]').onclick = close;
  loadHosts();
}

/* ================= 内置网络服务（TFTP / FTP / Syslog） ================= */
/** 按 IP 找设备：管理地址或任一接口 IP 命中即返回（网络服务收到的文件按来源 IP 归目录） */
function nodeBySvcIp(ip) {
  if (!ip) return null;
  for (const n of state.nodes) {
    try { if ((U.nodeMgmts(n) || []).some(m => m === ip)) return n; } catch (e) { /* ignore */ }
  }
  // 接口 IP 匹配：连线端点是节点 id 字符串，接口 IP 存于 aIp/bIp（l.a.node 并不存在）
  for (const l of state.links) {
    if (!l) continue;
    if (l.aIp === ip) return state.nodes.find(n => n.id === l.a) || null;
    if (l.bIp === ip) return state.nodes.find(n => n.id === l.b) || null;
  }
  return null;
}

const NSV_SEV = [
  { v: 'all', t: '全部级别' }, { v: 0, t: 'emerg 及以上' }, { v: 1, t: 'alert 及以上' }, { v: 2, t: 'crit 及以上' },
  { v: 3, t: 'err 及以上' }, { v: 4, t: 'warning 及以上' }, { v: 5, t: 'notice 及以上' }, { v: 6, t: 'info 及以上' }, { v: 7, t: 'debug（全部）' }
];
const NSV_SEV_NAME = ['emerg', 'alert', 'crit', 'err', 'warning', 'notice', 'info', 'debug'];
const NSV_SEV_CLS = ['s-emerg', 's-alert', 's-crit', 's-err', 's-warn', 's-note', 's-info', 's-dbg'];

function openNetServices() {
  if (!window.topoNetSvc || !window.topoNetSvc.getConfig) { toast('网络服务需要桌面版（Electron）环境'); return; }
  const root = $('#modalRoot');
  const ov = document.createElement('div');
  ov.className = 'overlay';
  ov.innerHTML = `
    <div class="modal nsv-dialog" role="dialog" style="width:1100px;height:86vh">
      <h3>网络服务（TFTP / FTP / Syslog / Trap / NetFlow）</h3>
      <div class="m-sub">在本机开启服务后，局域网设备可把<b>配置文件推送到本机</b>（TFTP / FTP）、<b>向本机发送 syslog 日志</b>、<b>把 SNMP Trap 告警上报到本机</b>、<b>把 NetFlow / IPFIX 流量记录导出到本机</b>；收到的文件可一键导入「配置备份库」（进入备份中心 / 合规检查体系）。全部数据仅保存在本机。</div>
      <div class="nsv-bindbar">
        <label>监听地址</label>
        <div class="nsv-binddd" id="nsvBindDd">
          <button type="button" class="tb nsv-bindbtn" id="nsvBindBtn" title="点击选择监听地址（可多选）">全部网卡</button>
          <div class="nsv-bindpanel hidden" id="nsvBindPanel"></div>
        </div>
        <span class="nsv-hint">五个服务共用，可多选（「全部网卡」与其余互斥，一个不选等同全部网卡）。TFTP / Syslog / Trap / NetFlow 无认证——多宿主机（同时连内网与 Wi-Fi/热点）建议只勾选受信网络的地址</span>
      </div>
      <div class="nsv-top">
        <div class="nsv-cards">
          <div class="nsv-card">
            <div class="nsv-card-h"><label class="nsv-sw"><input type="checkbox" id="nsvTftpOn"/>启用</label><b>TFTP 服务器</b><span class="nsv-dot" id="nsvTftpDot"></span></div>
            <div class="nsv-st" id="nsvTftpSt"></div>
            <div class="nsv-row"><label>端口</label><input type="number" id="nsvTftpPort" min="1" max="65535"/><span class="nsv-hint">标准 69</span></div>
            <div class="nsv-note">设备推配置最常用。同名文件直接覆盖（先落 .part 临时文件，失败不残留）。</div>
          </div>
          <div class="nsv-card">
            <div class="nsv-card-h"><label class="nsv-sw"><input type="checkbox" id="nsvFtpOn"/>启用</label><b>FTP 服务器</b><span class="nsv-dot" id="nsvFtpDot"></span></div>
            <div class="nsv-st" id="nsvFtpSt"></div>
            <div class="nsv-row"><label>端口</label><input type="number" id="nsvFtpPort" min="1" max="65535"/><span class="nsv-hint">标准 21</span></div>
            <div class="nsv-row"><label>用户名</label><input type="text" id="nsvFtpUser" maxlength="64" autocomplete="off"/></div>
            <div class="nsv-row"><label>密码</label><input type="text" id="nsvFtpPass" maxlength="64" autocomplete="off"/><span class="nsv-hint">设备侧 copy 命令使用；FTP 为明文协议，勿复用高权限口令</span></div>
            <div class="nsv-row"><label>被动端口</label><input type="text" id="nsvFtpPasv" placeholder="如 50000-50100，留空随机"/><label class="nsv-mini"><input type="checkbox" id="nsvFtpOverwrite"/>允许覆盖同名文件</label></div>
          </div>
          <div class="nsv-card">
            <div class="nsv-card-h"><label class="nsv-sw"><input type="checkbox" id="nsvSysOn"/>启用</label><b>Syslog 服务器</b><span class="nsv-dot" id="nsvSysDot"></span></div>
            <div class="nsv-st" id="nsvSysSt"></div>
            <div class="nsv-row"><label>端口</label><input type="number" id="nsvSysPort" min="1" max="65535"/><span class="nsv-hint">标准 514（UDP）</span></div>
            <div class="nsv-row"><label class="nsv-mini"><input type="checkbox" id="nsvSysTcp"/>同时监听 TCP（RFC 6587）</label></div>
            <div class="nsv-note">按来源主机 / 日期归档，支持级别过滤与关键字检索；超限自动限速丢弃并计数。</div>
            <div style="border-top:1px dashed var(--border);padding-top:6px;margin-top:auto">
              <div style="font-size:11px;color:var(--muted);margin-bottom:3px">日志告警（命中弹通知并记入事件时间线，受设备静默策略约束；同主机同规则 5 分钟冷却）</div>
              <div class="nsv-row"><label class="nsv-mini"><input type="checkbox" id="nsvSysAlertOn"/>启用</label>
                <select id="nsvSysAlertSev" style="flex:1;min-width:0">
                  <option value="off">不按级别（仅关键字）</option>
                  <option value="2">crit 及以上告警</option>
                  <option value="3" selected>err 及以上告警</option>
                  <option value="4">warning 及以上告警</option>
                  <option value="5">notice 及以上告警</option>
                </select></div>
              <div class="nsv-row"><label>关键字</label><input type="text" id="nsvSysAlertKw" placeholder="逗号分隔，如 down,attack（至多 16 个）" style="flex:1;min-width:0" spellcheck="false"/></div>
            </div>
          </div>
          <div class="nsv-card">
            <div class="nsv-card-h"><label class="nsv-sw"><input type="checkbox" id="nsvTrapOn"/>启用</label><b>SNMP Trap 接收</b><span class="nsv-dot" id="nsvTrapDot"></span></div>
            <div class="nsv-st" id="nsvTrapSt"></div>
            <div class="nsv-row"><label>端口</label><input type="number" id="nsvTrapPort" min="1" max="65535"/><span class="nsv-hint">标准 162（UDP）</span></div>
            <div class="nsv-row"><label>团体字</label><input type="text" id="nsvTrapCommunity" maxlength="128" placeholder="留空接收全部（如 public）" autocomplete="off" spellcheck="false"/></div>
            <div class="nsv-note">接收设备主动上报的告警（v1 / v2c / v3）：接口 Down/Up、重启、认证失败等；标准 Trap 弹通知（受静默策略约束），按来源 / 日期归档。填写团体字后仅接收匹配的 v1/v2c Trap（多个用逗号分隔）——v1/v2c 无源认证，建议填写以防伪造告警。</div>
            <div style="border-top:1px dashed var(--border);padding-top:6px;margin-top:auto">
              <div style="font-size:11px;color:var(--muted);margin-bottom:3px">SNMP v3 接收用户（USM，可选：v3 Trap 按此验签并解密）</div>
              <div class="nsv-row"><label>用户名</label><input type="text" id="nsvTrapV3User" maxlength="32" autocomplete="off" spellcheck="false"/></div>
              <div class="nsv-row"><label>认证</label>
                <select id="nsvTrapV3AP">${U.V3_AUTH_OPTIONS.map(o => '<option value="' + o.v + '">' + o.label + '</option>').join('')}</select>
                <input type="password" id="nsvTrapV3AK" placeholder="认证口令" autocomplete="new-password" style="flex:1;min-width:90px"/>
              </div>
              <div class="nsv-row"><label>加密</label>
                <select id="nsvTrapV3PP"><option value="aes">AES-128</option><option value="des">DES</option></select>
                <input type="password" id="nsvTrapV3PK" placeholder="加密口令" autocomplete="new-password" style="flex:1;min-width:90px"/>
              </div>
            </div>
          </div>
          <div class="nsv-card">
            <div class="nsv-card-h"><label class="nsv-sw"><input type="checkbox" id="nsvNfOn"/>启用</label><b>NetFlow / IPFIX 收集</b><span class="nsv-dot" id="nsvNfDot"></span></div>
            <div class="nsv-st" id="nsvNfSt"></div>
            <div class="nsv-row"><label>端口</label><input type="number" id="nsvNfPort" min="1" max="65535"/><span class="nsv-hint">常用 9995（UDP）</span></div>
            <div class="nsv-row"><label>限速</label><input type="number" id="nsvNfPps" min="1" max="100000"/><span class="nsv-hint">包/秒，超出丢弃</span></div>
            <div class="nsv-note">接收设备导出的流量记录（v5 / v9 / IPFIX）：回答「这条链路上的流量是谁发给谁」——接口流量采集只有接口级速率，这里是会话级视图。流数据在内存保留（明细 5000 条 + 会话聚合），重启即清；不落盘。</div>
          </div>
        </div>
        <div class="nsv-aside">
          <div class="nsv-h">本机地址（设备侧指向）</div>
          <div class="nsv-ips" id="nsvIps"></div>
          <div class="nsv-h">设备侧命令示例</div>
          <pre class="nsv-cmd" id="nsvCmd"></pre>
          <div class="nsv-note">如设备连不通：检查本机防火墙是否放行对应端口；Linux 特权端口（69/21/514）需 root 或改用高位端口。</div>
        </div>
      </div>
      <div class="nsv-tabs">
        <button type="button" class="mc-tab on" data-pane="files">接收文件（TFTP / FTP）</button>
        <button type="button" class="mc-tab" data-pane="syslog">Syslog 日志</button>
        <button type="button" class="mc-tab" data-pane="trap">SNMP Trap</button>
        <button type="button" class="mc-tab" data-pane="netflow">NetFlow 流量</button>
        <span class="nsv-tabs-sp"></span>
        <button type="button" class="tb nsv-mini-btn" data-act="openfiles">打开文件目录</button>
        <button type="button" class="tb nsv-mini-btn" data-act="opensys">打开日志目录</button>
        <button type="button" class="tb nsv-mini-btn" data-act="opentrap">打开 Trap 目录</button>
        <button type="button" class="tb nsv-mini-btn" data-act="refresh">刷新</button>
      </div>
      <div class="nsv-pane" data-pane="files">
        <div class="nsv-files" id="nsvFiles"></div>
      </div>
      <div class="nsv-pane" data-pane="syslog" hidden>
        <div class="nsv-logbar">
          <select id="nsvLogSev">${NSV_SEV.map(s => '<option value="' + s.v + '">' + s.t + '</option>').join('')}</select>
          <input type="text" id="nsvLogHost" placeholder="按来源主机过滤…"/>
          <label class="nsv-mini"><input type="checkbox" id="nsvLogPause"/>暂停滚动</label>
          <span class="nsv-tabs-sp"></span>
          <input type="text" id="nsvLogKw" placeholder="检索历史日志关键字…"/>
          <button type="button" class="tb nsv-mini-btn" id="nsvLogSearch">检索</button>
          <span class="nsv-logcnt" id="nsvLogCnt"></span>
        </div>
        <div class="nsv-log" id="nsvLog"></div>
      </div>
      <div class="nsv-pane" data-pane="trap" hidden>
        <div class="nsv-logbar">
          <input type="text" id="nsvTrapHost" placeholder="按来源地址过滤…"/>
          <label class="nsv-mini"><input type="checkbox" id="nsvTrapPause"/>暂停滚动</label>
          <span class="nsv-tabs-sp"></span>
          <span class="nsv-logcnt" id="nsvTrapCnt"></span>
        </div>
        <div class="nsv-log" id="nsvTrapList"></div>
      </div>
      <div class="nsv-pane" data-pane="netflow" hidden>
        <div class="nsv-logbar">
          <label class="nsv-mini"><input type="checkbox" id="nsvNfModeSess" checked/>会话 TopN（按流量排序）</label>
          <input type="text" id="nsvNfKw" placeholder="过滤：地址 / 端口 / 协议 / 来源…" style="min-width:180px"/>
          <label class="nsv-mini"><input type="checkbox" id="nsvNfPause"/>暂停刷新</label>
          <span class="nsv-tabs-sp"></span>
          <button type="button" class="tb nsv-mini-btn" id="nsvNfHourly" title="跨重启的小时级会话快照（每小时把会话 TopN 落盘一行，保留 30 天）——回答「昨天的大流量会话是谁」；内存明细重启即清，快照不丢">小时快照</button>
          <button type="button" class="tb nsv-mini-btn" id="nsvNfCsv">导出 CSV</button>
          <button type="button" class="tb nsv-mini-btn" id="nsvNfClear">清空</button>
          <span class="nsv-logcnt" id="nsvNfCnt"></span>
        </div>
        <div class="nsv-log" id="nsvNfList"></div>
      </div>
      <div class="m-actions">
        <button type="button" class="tb" data-act="defaults">恢复默认</button>
        <button type="button" class="tb primary" data-act="apply">保存并应用</button>
        <button type="button" class="tb" data-act="close">关闭</button>
      </div>
    </div>`;
  root.appendChild(ov);
  ov.tabIndex = -1; ov.focus();
  const close = () => {
    clearInterval(pollTimer);
    while (nsvOffs.length) { try { nsvOffs.pop()(); } catch (e) { /* ignore */ } } // 注销 ipc 订阅
    ov.remove();
  };
  ov.addEventListener('pointerdown', (e) => { if (e.target === ov) close(); });
  ov.addEventListener('keydown', (e) => {
    if (e.key === 'Escape') {
      e.stopPropagation();
      // 下拉面板先收起：Escape 只关面板，再按一次才关弹窗
      if (bindPanelOpen()) { closeBindPanel(); return; }
      close();
    }
  });
  ov.querySelector('[data-act=close]').onclick = close;
  ov.querySelector('[data-act=refresh]').onclick = () => { loadFiles(); refreshTail(true); };
  // 监听地址下拉多选：「全部网卡」与具体地址互斥（勾全部即清其余，勾任一具体地址即取消全部）
  const bindDd = ov.querySelector('#nsvBindDd'), bindBtn = ov.querySelector('#nsvBindBtn'), bindPanel = ov.querySelector('#nsvBindPanel');
  const bindPanelOpen = () => !bindPanel.classList.contains('hidden');
  const closeBindPanel = () => { bindPanel.classList.add('hidden'); bindDd.classList.remove('open'); };
  bindBtn.onclick = () => {
    if (bindPanelOpen()) { closeBindPanel(); return; }
    bindPanel.classList.remove('hidden');
    bindDd.classList.add('open');
    // 面板绝对定位在按钮正下方（.nsv-binddd 为定位上下文，offsetTop 即按钮在其中的纵偏移）
    bindPanel.style.left = '0';
    bindPanel.style.top = (bindBtn.offsetTop + bindBtn.offsetHeight + 4) + 'px';
  };
  // 面板外点击即收起（弹窗内其它区域/其它控件）；注销监听在 nsvOffs 声明处统一登记（声明在后，此处只挂监听）
  // closest 需判存在：合成事件的 target 可能是 document（真实点击恒为元素）
  const bindOutside = (e) => { if (bindPanelOpen() && e.target.closest && !e.target.closest('#nsvBindDd')) closeBindPanel(); };
  document.addEventListener('pointerdown', bindOutside, true);
  bindPanel.addEventListener('change', (e) => {
    const cb = e.target;
    if (!cb || cb.type !== 'checkbox') return;
    const boxes = [...bindPanel.querySelectorAll('input[type=checkbox]')];
    const allCb = boxes.find((b) => b.value === '0.0.0.0');
    if (cb === allCb && cb.checked) {
      for (const b of boxes) { if (b !== allCb) b.checked = false; }
    } else if (cb !== allCb && cb.checked && allCb) {
      allCb.checked = false;
    }
    for (const b of boxes) { const lab = b.closest('.nsv-opt'); if (lab) lab.classList.toggle('on', b.checked); }
    updateBindBtnLabel();
  });

  /* ---------- 服务状态与配置回填 ---------- */
  let st = null;   // netsvc status
  let ips = [];
  const dotFor = (el, s) => {
    el.className = 'nsv-dot ' + (s.error ? 'err' : (s.running ? 'ok' : ''));
    el.title = s.error || '';
  };
  const stText = (s) => s.error ? ('错误：' + s.error)
    : (s.running ? '运行中 :' + s.port + (s.cfgPort !== s.port ? '（配置 ' + s.cfgPort + '）' : '')
      + ((Array.isArray(st.listen) && st.listen.length && !(st.listen.length === 1 && st.listen[0] === '0.0.0.0')) ? ' @' + st.listen.join('、') : '') : '已停止');
  function renderStatus() {
    if (!st) return;
    const lst = Array.isArray(st.listen) ? st.listen : [];
    const bindTag = (lst.length && !(lst.length === 1 && lst[0] === '0.0.0.0')) ? ' @' + lst.join('、') : '';
    dotFor(ov.querySelector('#nsvTftpDot'), st.tftp); ov.querySelector('#nsvTftpSt').textContent = stText(st.tftp);
    dotFor(ov.querySelector('#nsvFtpDot'), st.ftp); ov.querySelector('#nsvFtpSt').textContent = stText(st.ftp);
    dotFor(ov.querySelector('#nsvSysDot'), st.syslog); ov.querySelector('#nsvSysSt').textContent = st.syslog.running
      ? ('运行中 :' + st.syslog.port + (st.syslog.tcp ? '（UDP+TCP）' : '（UDP）') + bindTag) : (st.syslog.error ? '错误：' + st.syslog.error : '已停止');
    dotFor(ov.querySelector('#nsvTrapDot'), st.trap); ov.querySelector('#nsvTrapSt').textContent = st.trap.running
      ? ('运行中 :' + st.trap.port + '（UDP）' + bindTag + (st.trap.rxPackets ? ' · 已收 ' + st.trap.rxPackets + ' 包' : '')
        + (st.trap.communityGuard ? ' · 团体字白名单' + (st.trap.communityReject ? '（已拒 ' + st.trap.communityReject + '）' : '') : ''))
      : (st.trap.error ? '错误：' + st.trap.error : '已停止');
    if (st.netflow) {
      dotFor(ov.querySelector('#nsvNfDot'), st.netflow);
      const nfs = st.netflow.stats || {};
      ov.querySelector('#nsvNfSt').textContent = st.netflow.running
        ? ('运行中 :' + st.netflow.port + '（UDP）' + bindTag + (nfs.flows ? ' · 已收 ' + nfs.flows + ' 条流记录' : '') + (nfs.badPkts ? ' · 畸形包 ' + nfs.badPkts : ''))
        : (st.netflow.error ? '错误：' + st.netflow.error : '已停止');
    }
    ov.querySelector('#nsvLogCnt').textContent = (st.syslog.rxMsgs
      ? ('已收 ' + st.syslog.rxMsgs + ' 条' + (st.syslog.dropped ? ' · 限速丢弃 ' + st.syslog.dropped : ''))
      : '') + (st.syslog.alerts ? (st.syslog.rxMsgs ? ' · ' : '') + '告警 ' + st.syslog.alerts + ' 条' : '');
  }
  /** 渲染监听地址下拉多选面板：候选 = 全部网卡 + 本机各 IPv4（含回环）；
   *  已保存但当前不在本机的地址仍列出（标「已不在本机」），接口恢复后重新应用即生效。
   *  按钮文案反映当前选择：全部网卡 / 仅 <IP> / 已选 N 个地址（明细进 title） */
  function updateBindBtnLabel() {
    const boxes = [...bindPanel.querySelectorAll('input[type=checkbox]')];
    const checked = boxes.filter((b) => b.checked).map((b) => b.value);
    const all = !checked.length || checked.indexOf('0.0.0.0') >= 0;
    bindBtn.textContent = all ? '全部网卡' : (checked.length === 1 ? ('仅 ' + checked[0]) : ('已选 ' + checked.length + ' 个地址'));
    bindBtn.title = all ? '点击选择监听地址（可多选）' : ('当前监听：' + checked.join('、'));
  }
  function renderBindChips(saved) {
    const savedSet = new Set((Array.isArray(saved) ? saved : []).map(String));
    const all = savedSet.has('0.0.0.0') || !savedSet.size;
    const seen = new Set(['127.0.0.1']);
    const items = [
      { ip: '0.0.0.0', label: '全部网卡', sub: '默认，局域网设备可达', isAll: true },
      { ip: '127.0.0.1', label: '127.0.0.1', sub: '本机回环（仅本机可连）' }
    ];
    for (const ip of (ips || [])) {
      if (!ip || ip === '127.0.0.1' || ip === '0.0.0.0' || seen.has(ip)) continue;
      seen.add(ip);
      items.push({ ip, label: ip, sub: '本机地址' });
    }
    for (const ip of savedSet) {
      if (ip === '0.0.0.0' || seen.has(ip)) continue;
      seen.add(ip);
      items.push({ ip, label: ip, sub: '已不在本机（接口恢复后重新应用生效）', dead: true });
    }
    bindPanel.innerHTML = items.map((it) => {
      const on = it.isAll ? all : (!all && savedSet.has(it.ip));
      return '<label class="nsv-opt' + (on ? ' on' : '') + (it.dead ? ' dead' : '') + '">'
        + '<input type="checkbox" value="' + U.escHtml(it.ip) + '"' + (on ? ' checked' : '') + '/>'
        + '<span class="nsv-opt-tx"><b>' + U.escHtml(it.label) + '</b><i>' + U.escHtml(it.sub || '') + '</i></span></label>';
    }).join('');
    updateBindBtnLabel();
  }
  function fillForm(cfg) {
    // 监听地址（五服务共用，可多选本机地址）：先渲染下拉面板再回填表单（依赖 loadCfg 已更新的 ips）
    renderBindChips(Array.isArray(cfg && cfg.listen) ? cfg.listen : ['0.0.0.0']);
    ov.querySelector('#nsvTftpOn').checked = !!cfg.tftp.enabled;
    ov.querySelector('#nsvTftpPort').value = cfg.tftp.port;
    ov.querySelector('#nsvFtpOn').checked = !!cfg.ftp.enabled;
    ov.querySelector('#nsvFtpPort').value = cfg.ftp.port;
    ov.querySelector('#nsvFtpUser').value = cfg.ftp.username;
    ov.querySelector('#nsvFtpPass').value = cfg.ftp.password;
    ov.querySelector('#nsvFtpPasv').value = cfg.ftp.pasvMax ? (cfg.ftp.pasvMin + '-' + cfg.ftp.pasvMax) : '';
    ov.querySelector('#nsvFtpOverwrite').checked = cfg.ftp.overwrite !== false;
    ov.querySelector('#nsvSysOn').checked = !!cfg.syslog.enabled;
    ov.querySelector('#nsvSysPort').value = cfg.syslog.port;
    ov.querySelector('#nsvSysTcp').checked = !!cfg.syslog.tcp;
    const sa = cfg.syslog.alert || {};
    ov.querySelector('#nsvSysAlertOn').checked = !!sa.enabled;
    ov.querySelector('#nsvSysAlertSev').value = (sa.severity == null ? 'off' : String(sa.severity));
    if (ov.querySelector('#nsvSysAlertSev').selectedIndex < 0) ov.querySelector('#nsvSysAlertSev').value = '3';
    ov.querySelector('#nsvSysAlertKw').value = (sa.keywords || []).join(',');
    ov.querySelector('#nsvTrapOn').checked = !!cfg.trap.enabled;
    ov.querySelector('#nsvTrapPort').value = cfg.trap.port;
    ov.querySelector('#nsvTrapCommunity').value = cfg.trap.community || '';
    const tv3 = (cfg.trap && cfg.trap.v3) || {};
    ov.querySelector('#nsvTrapV3User').value = tv3.user || '';
    ov.querySelector('#nsvTrapV3AP').value = U.V3_AUTH_PROTOS.indexOf(tv3.authProto) >= 0 ? tv3.authProto : 'sha';
    ov.querySelector('#nsvTrapV3AK').value = tv3.authPass || '';
    ov.querySelector('#nsvTrapV3PP').value = tv3.privProto === 'des' ? 'des' : 'aes';
    ov.querySelector('#nsvTrapV3PK').value = tv3.privPass || '';
    const nf = cfg.netflow || {};
    ov.querySelector('#nsvNfOn').checked = !!nf.enabled;
    ov.querySelector('#nsvNfPort').value = nf.port || 9995;
    ov.querySelector('#nsvNfPps').value = nf.maxPps || 500;
  }
  function readForm() {
    const pasv = String(ov.querySelector('#nsvFtpPasv').value || '').match(/^(\d+)\s*-\s*(\d+)$/);
    // 监听地址多选（下拉面板）：勾了任一具体地址即按勾选集合保存；「全部网卡」或一个未勾都等同全部网卡
    const bindSel = [...ov.querySelectorAll('#nsvBindPanel input[type=checkbox]:checked')].map((b) => b.value)
      .filter((v) => v !== '0.0.0.0');
    return {
      listen: bindSel.length ? bindSel : ['0.0.0.0'],
      tftp: { enabled: ov.querySelector('#nsvTftpOn').checked, port: parseInt(ov.querySelector('#nsvTftpPort').value, 10) || 69 },
      ftp: {
        enabled: ov.querySelector('#nsvFtpOn').checked,
        port: parseInt(ov.querySelector('#nsvFtpPort').value, 10) || 21,
        username: ov.querySelector('#nsvFtpUser').value.trim() || 'nettopo',
        password: ov.querySelector('#nsvFtpPass').value,
        pasvMin: pasv ? parseInt(pasv[1], 10) : 0,
        pasvMax: pasv ? parseInt(pasv[2], 10) : 0,
        overwrite: ov.querySelector('#nsvFtpOverwrite').checked
      },
      syslog: {
        enabled: ov.querySelector('#nsvSysOn').checked,
        port: parseInt(ov.querySelector('#nsvSysPort').value, 10) || 514,
        tcp: ov.querySelector('#nsvSysTcp').checked,
        alert: {
          enabled: ov.querySelector('#nsvSysAlertOn').checked,
          severity: ov.querySelector('#nsvSysAlertSev').value === 'off' ? null : parseInt(ov.querySelector('#nsvSysAlertSev').value, 10),
          keywords: String(ov.querySelector('#nsvSysAlertKw').value || '').split(/[,，;；\n]+/).map(s => s.trim()).filter(Boolean),
          cooldownSec: 300
        }
      },
      trap: {
        enabled: ov.querySelector('#nsvTrapOn').checked,
        port: parseInt(ov.querySelector('#nsvTrapPort').value, 10) || 162,
        community: ov.querySelector('#nsvTrapCommunity').value.trim(),
        v3: {
          user: ov.querySelector('#nsvTrapV3User').value.trim(),
          authProto: ov.querySelector('#nsvTrapV3AP').value,
          authPass: ov.querySelector('#nsvTrapV3AK').value,
          privProto: ov.querySelector('#nsvTrapV3PP').value,
          privPass: ov.querySelector('#nsvTrapV3PK').value
        }
      },
      netflow: {
        enabled: ov.querySelector('#nsvNfOn').checked,
        port: parseInt(ov.querySelector('#nsvNfPort').value, 10) || 9995,
        maxPps: Math.max(1, Math.min(100000, parseInt(ov.querySelector('#nsvNfPps').value, 10) || 500))
      }
    };
  }
  async function loadCfg() {
    try {
      const r = await window.topoNetSvc.getConfig();
      if (!r || !r.ok || !ov.isConnected) return;
      st = r.status;
      ips = r.ips || [];
      fillForm(r.cfg);   // 依赖 ips（监听地址 chips 的候选来自本机地址列表）
      renderStatus();
      ov.querySelector('#nsvIps').innerHTML = ips.length
        ? ips.map(i => '<span class="nsv-ip" data-ip="' + U.escHtml(i) + '" title="点击复制">' + U.escHtml(i) + '</span>').join('')
        : '<span class="nsv-ip none">未检测到（未联网亦可使用本机回环地址 127.0.0.1 调试）</span>';
      ov.querySelector('#nsvCmd').textContent = buildCmdExample(ips[0] || '192.168.1.10');
      ov.querySelectorAll('.nsv-ip[data-ip]').forEach(el => {
        el.onclick = () => {
          const ip = el.dataset.ip;
          ov.querySelector('#nsvCmd').textContent = buildCmdExample(ip);
          // writeText 返回 Promise：权限被拒/非安全上下文是异步 reject，同步 try/catch 捕不到
          if (navigator.clipboard && navigator.clipboard.writeText) {
            navigator.clipboard.writeText(ip)
              .then(() => toast('已复制 ' + ip + '，命令示例已同步'))
              .catch(() => toast('命令示例已切换为 ' + ip));
          } else toast('命令示例已切换为 ' + ip);
        };
      });
    } catch (e) { /* ignore */ }
  }
  /** 随机 FTP 口令（16 位无易混淆字符）：优先 crypto.getRandomValues */
  function randomFtpPassword() {
    const chars = 'ABCDEFGHJKLMNPQRSTUVWXYZabcdefghjkmnpqrstuvwxyz23456789';
    const rnd = new Uint32Array(16);
    if (window.crypto && crypto.getRandomValues) crypto.getRandomValues(rnd);
    else for (let i = 0; i < rnd.length; i++) rnd[i] = Math.floor(Math.random() * 0x100000000);
    let s = '';
    for (const v of rnd) s += chars[v % chars.length];
    return s;
  }
  function buildCmdExample(ip) {
    const comm = ov.querySelector('#nsvTrapCommunity').value.trim().split(/[,，;；\n]+/)[0] || 'public';
    return [
      '# 思科：推送配置到 TFTP / FTP',
      'copy running-config tftp://' + ip + '/r1.cfg',
      'copy running-config ftp://' + (ov.querySelector('#nsvFtpUser').value.trim() || 'nettopo') + '@' + ip + '/r1.cfg',
      '',
      '# 华为 / H3C：推送配置到 TFTP',
      'tftp ' + ip + ' put vrpcfg.zip',
      '',
      '# 日志发送到本机 Syslog（华为/H3C：info-center；思科：logging）',
      'info-center loghost ' + ip,
      'logging host ' + ip,
      '',
      '# Trap 上报到本机（华为，需开启 snmp-agent）',
      'snmp-agent target-host trap address udp-domain ' + ip + ' params securityname ' + comm,
      'snmp-agent trap enable',
      '# H3C 同华为；思科：',
      'snmp-server host ' + ip + ' ' + comm,
      'snmp-server enable traps',
      '',
      '# NetFlow / IPFIX 导出到本机（端口 ' + (parseInt(ov.querySelector('#nsvNfPort').value, 10) || 9995) + '）',
      '# 华为 / H3C（NetStream，接口视图下采样）：',
      'ip netstream export host ' + ip + ' ' + (parseInt(ov.querySelector('#nsvNfPort').value, 10) || 9995),
      'ip netstream export version 9',
      '# 思科（接口视图 ip flow ingress / egress）：',
      'ip flow-export destination ' + ip + ' ' + (parseInt(ov.querySelector('#nsvNfPort').value, 10) || 9995),
      'ip flow-export version 9',
      '# Linux 主机可用 softflowd / fprobe 导出'
    ].join('\n');
  }
  ov.querySelector('[data-act=apply]').onclick = async () => {
    const btn = ov.querySelector('[data-act=apply]');
    btn.disabled = true;
    try {
      const form = readForm();
      // 默认口令防线：FTP 面向全网段监听，开启服务仍用默认口令 nettopo（或空）时自动生成随机口令并回填表单
      if (form.ftp.enabled && (!form.ftp.password || form.ftp.password === 'nettopo')) {
        form.ftp.password = randomFtpPassword();
        ov.querySelector('#nsvFtpPass').value = form.ftp.password;
        toast('FTP 已自动生成随机口令，请在设备侧 copy 命令中使用新口令');
      }
      // SNMP v3 用户名必须与认证口令成对：只填用户名会被解析层静默降级为 noAuth，
      // 同网段任意主机即可伪造（含空用户名的）明文 Trap 进系统通知与事件时间线（主进程也会校验）
      if (form.trap.v3.user && !form.trap.v3.authPass) {
        toast('SNMP v3 已填用户名但未填认证口令：请补全认证口令，或清空用户名');
        btn.disabled = false;   // 提前返回必须自己复位按钮，否则「保存并应用」会永久置灰
        return;
      }
      const r = await window.topoNetSvc.setConfig(form);
      if (r && r.ok) {
        st = r.status;
        renderStatus();
        // 服务端兜底可能把默认/空口令替换为随机口令（旧版本带弱口令运行、或前端未拦住的路径）：
        // 回填表单并提示，避免面板显示与实际生效口令不一致
        if (r.ftpPasswordChanged && r.cfg && r.cfg.ftp) {
          ov.querySelector('#nsvFtpPass').value = r.cfg.ftp.password || '';
          toast('FTP 默认口令已由服务端替换为随机口令，请更新设备侧的 copy 命令');
        }
        const parts = [];
        for (const [k, nm] of [['tftp', 'TFTP'], ['ftp', 'FTP'], ['syslog', 'Syslog'], ['trap', 'Trap'], ['netflow', 'NetFlow']]) {
          const s = r.status[k];
          parts.push(nm + (s.error ? '错误' : (s.running ? ':' + s.port : '已停止')));
        }
        toast('已保存并应用：' + parts.join(' · '));
      } else toast((r && r.error) || '应用失败');
    } catch (e) { toast('应用失败'); }
    btn.disabled = false;
  };
  ov.querySelector('[data-act=defaults]').onclick = async () => {
    fillForm({ listen: ['0.0.0.0'], tftp: { enabled: false, port: 69 }, ftp: { enabled: false, port: 21, username: 'nettopo', password: 'nettopo', pasvMin: 0, pasvMax: 0, overwrite: true }, syslog: { enabled: false, port: 514, tcp: false, alert: { enabled: false, severity: 3, keywords: [], cooldownSec: 300 } }, trap: { enabled: false, port: 162, community: '', v3: { user: '', authProto: 'sha', authPass: '', privProto: 'aes', privPass: '' } }, netflow: { enabled: false, port: 9995, maxPps: 500 } });
    ov.querySelector('#nsvCmd').textContent = buildCmdExample(ips[0] || '192.168.1.10');
    toast('已恢复默认值（尚未保存，请点「保存并应用」）');
  };
  ov.querySelector('[data-act=openfiles]').onclick = () => { window.topoNetSvc.openFolder('tftp').catch(() => {}); };
  ov.querySelector('[data-act=opensys]').onclick = () => { window.topoNetSvc.openFolder('syslog').catch(() => {}); };
  ov.querySelector('[data-act=opentrap]').onclick = () => { window.topoNetSvc.openFolder('trap').catch(() => {}); };

  /* ---------- 接收文件表 ---------- */
  async function loadFiles() {
    const el = ov.querySelector('#nsvFiles');
    let items = [];
    try {
      const r = await window.topoNetSvc.files();
      items = (r && r.ok && Array.isArray(r.items)) ? r.items : [];
    } catch (e) { /* ignore */ }
    if (!items.length) {
      el.innerHTML = '<div class="nsv-empty">尚未收到文件：在设备上执行 copy running-config tftp://<本机地址>/<文件名> 后，文件会出现在这里（按来源 IP 分目录）</div>';
      return;
    }
    el.innerHTML = '<div class="nsv-fh"><span>时间</span><span>服务</span><span>来源</span><span>文件名</span><span>大小</span><span></span></div>' +
      items.map((f, i) => {
        const dev = nodeBySvcIp(f.ip);
        return '<div class="nsv-fr" data-i="' + i + '">' +
          '<span>' + U.fmtDateTime(new Date(f.time)) + '</span>' +
          '<span><b class="nsv-badge ' + U.escHtml(f.svc) + '">' + (f.svc === 'tftp' ? 'TFTP' : 'FTP') + '</b></span>' +
          '<span title="' + U.escHtml(dev ? '已匹配设备：' + dev.name : '未匹配到拓扑设备') + '">' + U.escHtml(f.ip || '—') + (dev ? ' ⇢ ' + U.escHtml(dev.name) : '') + '</span>' +
          '<span class="nm" title="' + U.escHtml(f.name) + '">' + U.escHtml(f.name) + '</span>' +
          '<span>' + U.fmtSize(f.size) + '</span>' +
          '<span class="ops"><button type="button" class="tb nsv-mini-btn" data-op="view">查看</button><button type="button" class="tb nsv-mini-btn" data-op="imp">导入备份</button><button type="button" class="tb nsv-mini-btn" data-op="del">删除</button></span>' +
          '</div>';
      }).join('');
    el.querySelectorAll('.nsv-fr .ops button').forEach(btn => {
      btn.onclick = () => {
        const f = items[parseInt(btn.closest('.nsv-fr').dataset.i, 10)];
        const op = btn.dataset.op;
        if (op === 'view') viewSvcFile(f);
        else if (op === 'imp') importSvcFile(f);
        else if (op === 'del') delSvcFile(f);
      };
    });
  }
  function viewSvcFile(f) {
    window.topoNetSvc.fileRead(f).then((r) => {
      const v = document.createElement('div');
      v.className = 'overlay';
      v.innerHTML = '<div class="modal" role="dialog" style="width:820px;height:76vh">' +
        '<h3>' + U.escHtml(f.name) + '</h3>' +
        '<div class="m-sub">' + (f.svc === 'tftp' ? 'TFTP' : 'FTP') + ' 收到 · 来源 ' + U.escHtml(f.ip || '—') + ' · ' + U.fmtSize(f.size) + '</div>' +
        '<pre class="nsv-view" spellcheck="false">' + (r && r.ok ? U.escHtml(r.content) : '（读取失败：' + U.escHtml((r && r.error) || '未知错误') + '）') + '</pre>' +
        '<div class="m-actions"><button type="button" class="tb" data-act="close">关闭</button></div></div>';
      $('#modalRoot').appendChild(v);
      v.tabIndex = -1; v.focus();
      const vc = () => v.remove();
      v.addEventListener('pointerdown', (e) => { if (e.target === v) vc(); });
      v.addEventListener('keydown', (e) => { if (e.key === 'Escape') { e.stopPropagation(); vc(); } });
      v.querySelector('[data-act=close]').onclick = vc;
    }).catch(() => toast('读取失败'));
  }
  function importSvcFile(f) {
    const hit = nodeBySvcIp(f.ip);
    const v = document.createElement('div');
    v.className = 'overlay';
    const opts = state.nodes.map(n => {
      const mg = U.nodeMgmts(n);
      const selIp = (n === hit) ? (f.ip || mg[0] || '') : (mg[0] || '');
      return '<option value="' + U.escHtml(n.id) + '"' + (n === hit ? ' selected' : '') + (selIp ? ' data-ip="' + U.escHtml(selIp) + '"' : '') + '>' + U.escHtml(n.name) + (mg.length ? '（' + U.escHtml(mg[0]) + '）' : '（无管理地址）') + '</option>';
    }).join('');
    v.innerHTML = '<div class="modal" role="dialog" style="width:460px">' +
      '<h3>导入配置备份库</h3>' +
      '<div class="m-sub">把 ' + U.escHtml(f.name) + '（来源 ' + U.escHtml(f.ip || '—') + '）保存为设备的配置备份：可在「监控 ▾ 配置与日志 ▸ 配置备份…」浏览 / 对比 / 合规检查。</div>' +
      '<div class="frow"><label>设备</label><select id="nsvImpDev">' + (opts || '<option value="">（画布中没有设备）</option>') + '</select></div>' +
      '<div class="frow"><label>归属地址</label><input type="text" id="nsvImpHost" value="' + U.escHtml(f.ip || '') + '"/></div>' +
      '<div class="m-actions"><button type="button" class="tb" data-act="cancel">取消</button><button type="button" class="tb primary" data-act="ok">导入</button></div></div>';
    $('#modalRoot').appendChild(v);
    v.tabIndex = -1; v.focus();
    const vc = () => v.remove();
    v.addEventListener('pointerdown', (e) => { if (e.target === v) vc(); });
    v.addEventListener('keydown', (e) => { if (e.key === 'Escape') { e.stopPropagation(); vc(); } });
    v.querySelector('[data-act=cancel]').onclick = vc;
    const devSel = v.querySelector('#nsvImpDev');
    const hostIn = v.querySelector('#nsvImpHost');
    devSel.onchange = () => {
      const o = devSel.selectedOptions[0];
      if (o && o.dataset.ip && !hostIn.value.trim()) hostIn.value = o.dataset.ip;
    };
    v.querySelector('[data-act=ok]').onclick = async () => {
      const node = state.nodes.find(n => n.id === devSel.value);
      if (!node) { toast('请选择设备'); return; }
      const r = await window.topoNetSvc.importBackup({ svc: f.svc, ip: f.ip, name: f.name, device: node.name, host: hostIn.value.trim() || f.ip || '' });
      if (r && r.ok) { toast('已导入备份库：' + node.name + ' @ ' + (hostIn.value.trim() || f.ip) + ' → ' + (r.name || '')); vc(); }
      else toast((r && r.error) || '导入失败');
    };
    setTimeout(() => { if (document.body.contains(v)) devSel.focus(); }, 150);
  }
  async function delSvcFile(f) {
    const r = await window.topoNetSvc.fileDelete(f);
    if (r && r.ok) { toast('已删除 ' + f.name); loadFiles(); }
    else toast((r && r.error) || '删除失败');
  }

  /* ---------- Syslog 实时视图 / 检索 ---------- */
  let lastSeq = 0, paused = false, searchMode = false;
  const logEl = ov.querySelector('#nsvLog');
  ov.querySelector('#nsvLogPause').addEventListener('change', (e) => { paused = e.target.checked; });
  async function refreshTail(reset) {
    if (reset) searchMode = false;
    if (searchMode && !reset) return;
    if (paused && !reset) return;
    try {
      const r = await window.topoNetSvc.syslogTail(reset ? 0 : lastSeq);
      if (!r || !ov.isConnected) return;
      lastSeq = r.last;
      if (reset) { logEl.innerHTML = ''; appendLog(r.msgs || [], true); return; }
      appendLog(r.msgs || [], false);
    } catch (e) { /* ignore */ }
  }
  function appendLog(msgs, replaceAll) {
    if (replaceAll) logEl.innerHTML = '';
    if (!msgs.length && !replaceAll) return;
    const sevSel = ov.querySelector('#nsvLogSev').value;
    const sevMax = sevSel === 'all' ? 7 : parseInt(sevSel, 10);
    const hostF = String(ov.querySelector('#nsvLogHost').value || '').trim().toLowerCase();
    const html = [];
    for (const m of msgs) {
      // severity 是 3 位字段（合法 0-7）：畸形包越界值按不显示处理，防查表出 undefined 样式
      if (m.severity != null && !(m.severity >= 0 && m.severity <= 7 && m.severity <= sevMax)) continue;
      if (hostF && String(m.host || '').toLowerCase().indexOf(hostF) < 0) continue;
      const d = new Date(m.ts);
      const hitTitle = m.alert ? (' title="日志告警：命中「' + U.escHtml((m.alert.matched || []).join('、') || '级别阈值') + '」"') : '';
      html.push('<div class="nsv-lg ' + (m.alert ? 's-hit ' : '') + (m.severity != null ? (NSV_SEV_CLS[m.severity] || '') : '') + '"' + hitTitle + '>' +
        '<span class="t">' + pad2s(d.getHours()) + ':' + pad2s(d.getMinutes()) + ':' + pad2s(d.getSeconds()) + '</span>' +
        '<span class="sev">' + (m.severity != null ? (NSV_SEV_NAME[m.severity] || '-') : '-') + '</span>' +
        '<span class="h" title="' + U.escHtml(m.host || '') + '">' + U.escHtml(m.host || '-') + '</span>' +
        '<span class="m">' + U.escHtml(m.msg || '') + '</span></div>');
    }
    if (!html.length && !replaceAll) return;
    const stick = logEl.scrollHeight - logEl.scrollTop - logEl.clientHeight < 40;
    logEl.insertAdjacentHTML('beforeend', html.join(''));
    while (logEl.childElementCount > 600) logEl.firstElementChild.remove();
    if (stick || replaceAll) logEl.scrollTop = logEl.scrollHeight;
  }
  const pad2s = (n) => String(n).padStart(2, '0');
  ov.querySelector('#nsvLogSearch').onclick = async () => {
    const kw = String(ov.querySelector('#nsvLogKw').value || '').trim();
    if (!kw) { toast('请输入检索关键字'); return; }
    const r = await window.topoNetSvc.syslogSearch({ keyword: kw });
    if (!r || !r.ok) { toast((r && r.error) || '检索失败'); return; }
    searchMode = true;
    const rows = [];
    for (const it of (r.items || [])) {
      for (const ln of it.matches) rows.push('<div class="nsv-lg s-found"><span class="h">' + U.escHtml(it.host) + '</span><span class="dt">' + U.escHtml(it.date) + '</span><span class="m">' + U.escHtml(ln) + '</span></div>');
    }
    logEl.innerHTML = '<div class="nsv-lg s-srchhead">检索「' + U.escHtml(kw) + '」命中 ' + (r.total || 0) + ' 条（最多显示 500）—— <button type="button" class="tb nsv-mini-btn" id="nsvBackLive">返回实时视图</button></div>' + (rows.join('') || '<div class="nsv-lg">无命中</div>');
    logEl.querySelector('#nsvBackLive').onclick = () => { searchMode = false; refreshTail(true); };
  };
  ov.querySelector('#nsvLogKw').addEventListener('keydown', (e) => { if (e.key === 'Enter') { e.stopPropagation(); ov.querySelector('#nsvLogSearch').click(); } });

  /* ---------- SNMP Trap 实时视图 ---------- */
  let trapSeq = 0, trapPaused = false;
  const trapEl = ov.querySelector('#nsvTrapList');
  ov.querySelector('#nsvTrapPause').addEventListener('change', (e) => { trapPaused = e.target.checked; });
  async function refreshTrapTail(reset) {
    if (trapPaused && !reset) return;
    try {
      const r = await window.topoNetSvc.trapTail(reset ? 0 : trapSeq);
      if (!r || !ov.isConnected) return;
      trapSeq = r.last;
      const cnt = ov.querySelector('#nsvTrapCnt');
      if (cnt) cnt.textContent = ((r.last ? '已收 ' + r.last + ' 包' : '') + (r.dropped ? ' · 限速丢弃 ' + r.dropped : '') + (r.malformed ? ' · 畸形 ' + r.malformed : '')).trim();
      appendTraps(r.msgs || [], reset);
    } catch (e) { /* ignore */ }
  }
  function appendTraps(msgs, replaceAll) {
    if (replaceAll) trapEl.innerHTML = '';
    if (!msgs.length && !replaceAll) return;
    const hostF = String(ov.querySelector('#nsvTrapHost').value || '').trim().toLowerCase();
    const html = [];
    for (const m of msgs) {
      if (hostF && String(m.host || '').toLowerCase().indexOf(hostF) < 0) continue;
      const d = new Date(m.ts);
      html.push('<div class="nsv-lg ' + (m.standard ? 's-note' : 's-info') + '">' +
        '<span class="t">' + pad2s(d.getHours()) + ':' + pad2s(d.getMinutes()) + ':' + pad2s(d.getSeconds()) + '</span>' +
        '<span class="sev">' + U.escHtml(m.version || '-') + '</span>' +
        '<span class="h" title="' + U.escHtml(m.host || '') + '">' + U.escHtml(m.host || '-') + '</span>' +
        '<span class="m"><b>' + U.escHtml(m.trap || 'unknown') + '</b>' + (m.uptime ? '（运行 ' + U.escHtml(m.uptime) + '）' : '') + (m.msg ? '：' + U.escHtml(m.msg) : '') + '</span></div>');
    }
    if (!html.length && !replaceAll) return;
    const stick = trapEl.scrollHeight - trapEl.scrollTop - trapEl.clientHeight < 40;
    trapEl.insertAdjacentHTML('beforeend', html.join(''));
    while (trapEl.childElementCount > 600) trapEl.firstElementChild.remove();
    if (stick || replaceAll) trapEl.scrollTop = trapEl.scrollHeight;
  }

  /* ---------- NetFlow / IPFIX 流量视图（会话 TopN ⇄ 明细流记录） ---------- */
  const nfEl = ov.querySelector('#nsvNfList');
  const nfProtoName = (p) => ({ 1: 'ICMP', 6: 'TCP', 17: 'UDP', 47: 'GRE', 89: 'OSPF' }[p] || String(p));
  function nfRender(rows, isSess) {
    if (!rows.length) {
      nfEl.innerHTML = '<div class="nsv-empty">尚未收到流记录：在设备上配置 NetStream / NetFlow 导出指向本机（命令示例见右侧），流量记录会出现在这里</div>';
      return;
    }
    if (isSess) {
      nfEl.innerHTML = '<div class="nsv-lg s-srchhead">会话聚合（' + rows.length + ' 条，按流量降序；持续累计中，清空后重新统计）</div>' +
        rows.map(s => '<div class="nsv-lg">' +
          '<span class="m"><b>' + U.escHtml(s.src) + '</b> ⇢ <b>' + U.escHtml(s.dst) + '</b> · ' + U.escHtml(s.proto)
            + (s.proto === 'TCP' || s.proto === 'UDP' || s.proto === 'SCTP' ? ' ' + (s.sport || '?') + '→' + (s.dport || '?') : '')
            + ' · ' + U.fmtSize(s.bytes) + ' / ' + s.pkts + ' 包 ×' + s.flows + ' 批</span>' +
          '<span class="h" title="来源设备（exporter）">' + U.escHtml(s.exporter || '-') + '</span></div>').join('');
    } else {
      nfEl.innerHTML = '<div class="nsv-lg s-srchhead">最近流记录（明细，最多显示 300 条）</div>' +
        rows.map(f => '<div class="nsv-lg">' +
          '<span class="t">' + pad2s(new Date(f.ts).getHours()) + ':' + pad2s(new Date(f.ts).getMinutes()) + ':' + pad2s(new Date(f.ts).getSeconds()) + '</span>' +
          '<span class="sev">v' + U.escHtml(f.version) + '</span>' +
          '<span class="m"><b>' + U.escHtml(f.src || '?') + '</b> ⇢ <b>' + U.escHtml(f.dst || '?') + '</b> · ' + nfProtoName(f.proto)
            + ' ' + (f.sport || '?') + '→' + (f.dport || '?') + ' · ' + U.fmtSize(f.bytes) + ' / ' + (f.pkts != null ? f.pkts + ' 包' : '?')
            + (f.durMs != null ? ' · ' + (f.durMs / 1000).toFixed(1) + 's' : '') + '</span>' +
          '<span class="h" title="来源设备（exporter）">' + U.escHtml(f.exporter || '-') + '</span></div>').join('');
    }
    nfEl.scrollTop = 0;
  }
  let nfPaused = false;
  let nfHourlyView = false; // 小时快照视图：暂停实时刷新覆写，再次点击回实时视图
  ov.querySelector('#nsvNfPause').addEventListener('change', (e) => { nfPaused = e.target.checked; });
  ov.querySelector('#nsvNfHourly').addEventListener('click', async () => {
    if (nfHourlyView) { nfHourlyView = false; refreshNetflow(); return; }
    if (!(window.topoNetSvc && window.topoNetSvc.netflowHourly)) { toast('当前版本不支持小时快照'); return; }
    let r;
    try { r = await window.topoNetSvc.netflowHourly(72); } catch (e) { r = null; }
    if (!r || !r.ok || !ov.isConnected) return;
    nfHourlyView = true;
    const items = r.items || [];
    if (!items.length) {
      nfEl.innerHTML = '<div class="nsv-empty">尚无小时快照：NetFlow 服务启用并收到流量后，每小时自动落一份会话 TopN 快照（保留 30 天，重启不丢）。再点「小时快照」回到实时视图。</div>';
      return;
    }
    nfEl.innerHTML = '<div class="nsv-lg s-srchhead">小时快照（最近 ' + items.length + ' 份，时间倒序；会话为快照时刻的累计口径。再点「小时快照」回到实时视图）</div>' +
      items.map(s => '<div class="nsv-lg">' +
        '<span class="t">' + U.fmtDateTime(new Date(s.at)) + '</span>' +
        '<span class="m"><b>' + s.total + '</b> 个会话 · Top：' + (s.top.slice(0, 3).map(t =>
          U.escHtml(t.src) + ' ⇢ ' + U.escHtml(t.dst) + (t.dport ? ':' + t.dport : '') + '（' + U.fmtSize(t.bytes) + ')').join('；') || '-') + '</span>' +
        '</div>').join('');
    nfEl.scrollTop = 0;
  });
  async function refreshNetflow() {
    if (nfPaused || nfHourlyView) return;
    const kw = String(ov.querySelector('#nsvNfKw').value || '').trim().toLowerCase();
    const sessMode = ov.querySelector('#nsvNfModeSess').checked;
    try {
      const cnt = ov.querySelector('#nsvNfCnt');
      let rows = [];
      if (sessMode) {
        const r = await window.topoNetSvc.netflowSessions(50);
        if (!r || !r.ok || !ov.isConnected) return;
        rows = (r.items || []).filter(s => !kw || (s.src + ' ' + s.dst + ' ' + s.proto + ' ' + s.sport + ' ' + s.dport + ' ' + s.exporter).toLowerCase().includes(kw));
        if (cnt) cnt.textContent = '会话 ' + r.total + ' 个';
      } else {
        const r = await window.topoNetSvc.netflowFlows({ kw });
        if (!r || !r.ok || !ov.isConnected) return;
        rows = r.items || [];
        if (cnt) cnt.textContent = '显示 ' + rows.length + ' 条';
      }
      nfRender(rows, sessMode);
    } catch (e) { /* ignore */ }
  }
  ov.querySelector('#nsvNfKw').addEventListener('input', () => refreshNetflow());
  ov.querySelector('#nsvNfModeSess').addEventListener('change', () => refreshNetflow());
  ov.querySelector('#nsvNfClear').onclick = async () => {
    try {
      const r = await window.topoNetSvc.netflowClear();
      if (r && r.ok) { refreshNetflow(); toast('已清空流记录与会话统计'); }
    } catch (e) { toast('清空失败'); }
  };
  ov.querySelector('#nsvNfCsv').onclick = async () => {
    const sessMode = ov.querySelector('#nsvNfModeSess').checked;
    try {
      if (sessMode) {
        const r = await window.topoNetSvc.netflowSessions(200);
        const rows = [['源地址', '目的地址', '协议', '源端口', '目的端口', '字节数', '包数', '流批次', '首见', '末见', '来源设备']];
        for (const s of (r && r.items) || []) rows.push([s.src, s.dst, s.proto, s.sport, s.dport, s.bytes, s.pkts, s.flows, new Date(s.first).toLocaleString(), new Date(s.last).toLocaleString(), s.exporter]);
        U.download('NetFlow会话_' + U.fmtDate() + '.csv', new Blob([U.buildCSV(rows)], { type: 'text/csv;charset=utf-8' }));
      } else {
        const r = await window.topoNetSvc.netflowFlows({});
        const rows = [['时间', '版本', '源地址', '目的地址', '协议', '源端口', '目的端口', '字节数', '包数', '持续秒', '入接口', '出接口', '来源设备']];
        for (const f of (r && r.items) || []) rows.push([new Date(f.ts).toLocaleString(), 'v' + f.version, f.src, f.dst, nfProtoName(f.proto), f.sport, f.dport, f.bytes, f.pkts, f.durMs != null ? (f.durMs / 1000).toFixed(1) : '', f.inIf != null ? f.inIf : '', f.outIf != null ? f.outIf : '', f.exporter]);
        U.download('NetFlow流记录_' + U.fmtDate() + '.csv', new Blob([U.buildCSV(rows)], { type: 'text/csv;charset=utf-8' }));
      }
      toast('已导出 CSV');
    } catch (e) { toast('导出失败'); }
  };

  /* ---------- 标签切换 / 轮询 / 实时事件 ---------- */
  ov.querySelectorAll('.nsv-tabs .mc-tab').forEach(tab => {
    tab.onclick = () => {
      ov.querySelectorAll('.nsv-tabs .mc-tab').forEach(t => t.classList.toggle('on', t === tab));
      ov.querySelectorAll('.nsv-pane').forEach(p => { p.hidden = p.dataset.pane !== tab.dataset.pane; });
      if (tab.dataset.pane === 'syslog') refreshTail(true);
      else if (tab.dataset.pane === 'trap') refreshTrapTail(true);
      else if (tab.dataset.pane === 'netflow') refreshNetflow();
      else loadFiles();
    };
  });
  const onFileEvt = () => { if (ov.isConnected && ov.querySelector('.nsv-pane[data-pane=files]').hidden === false) loadFiles(); };
  const onStEvt = (s) => { st = s; renderStatus(); };
  // onX 每次调用都会新增 ipcRenderer 监听器：退订函数随弹窗关闭注销，防反复开合累积
  const nsvOffs = [];
  // 监听地址下拉的外点收起监听（bindOutside 声明见上方 bind 块）随弹窗关闭注销
  nsvOffs.push(() => document.removeEventListener('pointerdown', bindOutside, true));
  const offFile = window.topoNetSvc.onFile(onFileEvt);
  if (typeof offFile === 'function') nsvOffs.push(offFile);
  const offSt = window.topoNetSvc.onStatus(onStEvt);
  if (typeof offSt === 'function') nsvOffs.push(offSt);
  const pollTimer = setInterval(() => {
    if (!ov.isConnected) { clearInterval(pollTimer); return; }
    window.topoNetSvc.getConfig().then((r) => { if (r && r.ok && ov.isConnected) { st = r.status; renderStatus(); } }).catch(() => {});
    refreshTail(false);
    refreshTrapTail(false);
    if (!ov.querySelector('.nsv-pane[data-pane=netflow]').hidden) refreshNetflow();
  }, 2500);

  loadCfg();
  loadFiles();
  refreshTail(true);
  refreshTrapTail(true);
}

/* ================= Web Shell ================= */
function openWebShell(id) {
  const n = state.nodes.find(x => x.id === id);
  if (!n) return;
  if (!window.topoShell) { toast('Web Shell 需要桌面版（Electron）环境'); return; }
  let saved = null;
  try { saved = JSON.parse(localStorage.getItem('topoShellCfg') || 'null'); } catch (e) { saved = null; }
  saved = saved || {};
  const root = $('#modalRoot');
  const ov = document.createElement('div');
  ov.className = 'overlay';
  ov.innerHTML = `
    <div class="modal ws-dialog" role="dialog" style="width:440px">
      <h3>Web Shell — ${U.escHtml(n.name)}</h3>
      <div class="m-sub">通过 SSH 或 Telnet 连接设备的管理口地址${U.nodeMgmts(n).length ? ` <b class="ws-mgmt">${U.escHtml(U.nodeMgmts(n)[0])}</b>${U.nodeMgmts(n).length > 1 ? `（共 ${U.nodeMgmts(n).length} 个，可下拉选择）` : ''}` : '（该设备未设置管理地址，请手动填写）'}。连接后将在独立的「Web Shell」窗口以标签页显示，主界面可继续操作。</div>
      <div class="frow">
        <label>连接协议</label>
        <select id="wsProto">
          <option value="ssh"${(saved.protocol || 'ssh') === 'ssh' ? ' selected' : ''}>SSH（默认端口 22）</option>
          <option value="telnet"${saved.protocol === 'telnet' ? ' selected' : ''}>Telnet（默认端口 23）</option>
        </select>
      </div>
      <div class="frow">
        <label>主机 / 管理口</label>
        ${U.nodeMgmts(n).length > 1
          ? `<select id="wsHost">${U.nodeMgmts(n).map(m => `<option value="${U.escHtml(m)}">${U.escHtml(m)}</option>`).join('')}</select>`
          : `<input id="wsHost" type="text" placeholder="例如 10.255.0.1" value="${U.escHtml(n.mgmt || '')}" autocomplete="off"/>`}
      </div>
      <div class="frow"><div class="frow-inline">
        <div class="frow"><label>端口</label><input id="wsPort" type="number" min="1" max="65535" value="${U.escHtml(saved.port || '')}"/></div>
        <div class="frow"><label>用户名</label><input id="wsUser" type="text" placeholder="admin" value="${U.escHtml(saved.username || 'admin')}" autocomplete="off"/></div>
      </div></div>
      <div class="frow"><div class="frow-inline">
        <div class="frow"><label>输出编码</label>
          <select id="wsEnc">
            <option value="utf8"${(saved.encoding || 'utf8') === 'utf8' ? ' selected' : ''}>UTF-8（默认）</option>
            <option value="gbk"${saved.encoding === 'gbk' ? ' selected' : ''}>GBK（老设备 / 中文环境）</option>
          </select>
        </div>
        <div class="frow"><label>SSH 认证</label>
          <select id="wsAuth"><option value="password">密码</option><option value="key">私钥</option></select>
        </div>
      </div></div>
      <div class="frow"><div class="frow-inline">
        <div class="frow" style="flex:1"><label>私钥口令（可空）</label>
          <input id="wsKeyPass" type="password" autocomplete="new-password"/>
        </div>
      </div></div>
      <div class="frow" id="wsKeyRow" style="display:none">
        <label>私钥（OpenSSH / PEM / PKCS#8，粘贴或导入）</label>
        <textarea id="wsKey" rows="4" placeholder="-----BEGIN OPENSSH PRIVATE KEY-----"></textarea>
        <div style="margin-top:6px"><button type="button" class="tb" id="wsKeyFile">导入私钥文件…</button></div>
      </div>
      <div class="frow" id="wsPassRow">
        <label>密码</label>
        <input id="wsPass" type="password" placeholder="SSH 密码；Telnet 通常可留空" autocomplete="new-password"/>
      </div>
      <div class="frow"><label style="display:flex;align-items:center;gap:6px"><input id="wsJumpOn" type="checkbox"/> 经跳板机连接（仅 SSH 目标生效）</label></div>
      <div class="frow" id="wsJumpWrap" style="display:none"><div class="frow-inline">
        <div class="frow"><label>跳板地址</label><input id="wsJumpHost" type="text" placeholder="堡垒机/跳板 IP" autocomplete="off"/></div>
        <div class="frow"><label>跳板端口</label><input id="wsJumpPort" type="number" min="1" max="65535" placeholder="22"/></div>
        <div class="frow"><label>跳板用户名</label><input id="wsJumpUser" type="text" placeholder="admin" autocomplete="off"/></div>
        <div class="frow"><label>跳板密码</label><input id="wsJumpPass" type="password" autocomplete="new-password"/></div>
      </div></div>
      <div class="m-actions">
        <button type="button" class="tb" data-act="cancel">取消</button>
        <button type="button" class="tb primary" data-act="connect">连接</button>
      </div>
    </div>`;
  root.appendChild(ov);
  ov.tabIndex = -1; ov.focus();
  const close = () => ov.remove();
  ov.addEventListener('pointerdown', (e) => { if (e.target === ov) close(); });
  ov.querySelector('[data-act=cancel]').onclick = close;
  ov.addEventListener('keydown', (e) => { if (e.key === 'Escape') { e.stopPropagation(); close(); } });
  const protoEl = ov.querySelector('#wsProto');
  const portEl = ov.querySelector('#wsPort');
  const autoPort = () => protoEl.value === 'telnet' ? '23' : '22';
  protoEl.addEventListener('change', () => {
    const cur = portEl.value.trim();
    const otherDefault = autoPort() === '23' ? '22' : '23';
    if (!cur || cur === otherDefault) portEl.value = autoPort();
  });
  if (!portEl.value.trim()) portEl.value = autoPort();
  // 认证方式切换：私钥模式显示私钥区、隐藏密码行（Telnet 固定密码模式）
  const authEl = ov.querySelector('#wsAuth');
  const applyAuthUi = () => {
    const key = authEl.value === 'key' && protoEl.value === 'ssh';
    ov.querySelector('#wsKeyRow').style.display = key ? '' : 'none';
    ov.querySelector('#wsPassRow').style.display = (authEl.value === 'key' && protoEl.value === 'ssh') ? 'none' : '';
  };
  authEl.addEventListener('change', applyAuthUi);
  protoEl.addEventListener('change', applyAuthUi);
  const jumpOnEl = ov.querySelector('#wsJumpOn');
  jumpOnEl.addEventListener('change', () => { ov.querySelector('#wsJumpWrap').style.display = jumpOnEl.checked ? '' : 'none'; });
  ov.querySelector('#wsKeyFile').onclick = () => {
    const inp = document.createElement('input');
    inp.type = 'file'; inp.accept = '.pem,.key,.txt,.id_rsa,.ed25519,.ecdsa';
    inp.onchange = () => {
      const f = inp.files && inp.files[0];
      if (!f) return;
      const rd = new FileReader();
      rd.onload = () => { ov.querySelector('#wsKey').value = String(rd.result || ''); toast('已导入私钥：' + f.name); };
      rd.readAsText(f);
    };
    inp.click();
  };
  const doConnect = async () => {
    const cfg = {
      protocol: protoEl.value,
      host: ov.querySelector('#wsHost').value.trim(),
      port: ov.querySelector('#wsPort').value.trim(),
      username: ov.querySelector('#wsUser').value.trim(),
      password: ov.querySelector('#wsPass').value,
      encoding: ov.querySelector('#wsEnc').value === 'gbk' ? 'gbk' : 'utf8',
      title: n.name
    };
    if (cfg.protocol === 'ssh' && authEl.value === 'key') {
      cfg.privateKey = ov.querySelector('#wsKey').value.trim().slice(0, 65536);
      cfg.keyPassphrase = ov.querySelector('#wsKeyPass').value.slice(0, 1024);
      if (!cfg.privateKey) { toast('请粘贴或导入私钥（或改回密码认证）'); return; }
    }
    if (cfg.protocol === 'ssh' && jumpOnEl.checked && ov.querySelector('#wsJumpHost').value.trim()) {
      cfg.jump = {
        host: ov.querySelector('#wsJumpHost').value.trim(),
        port: ov.querySelector('#wsJumpPort').value.trim(),
        username: ov.querySelector('#wsJumpUser').value.trim(),
        password: ov.querySelector('#wsJumpPass').value,
        expectFp: trustedFpOf(ov.querySelector('#wsJumpHost').value.trim(), ov.querySelector('#wsJumpPort').value.trim())
      };
    }
    cfg.expectFp = trustedFpOf(cfg.host, cfg.port);
    if (!cfg.host) { toast('请填写主机地址（管理口 IP）'); return; }
    // 标签恢复：密码加密为 DPAPI 密文随连接参数透传（Shell 窗口保存进恢复列表，明文不落盘）
    try {
      if (cfg.password && window.topoSecure && window.topoSecure.encryptSecret) {
        const r = await window.topoSecure.encryptSecret(cfg.password);
        if (r && r.ok && r.cipher) cfg.pwdEnc = r.cipher;
      }
      if (cfg.jump && cfg.jump.password && window.topoSecure && window.topoSecure.encryptSecret) {
        const rj = await window.topoSecure.encryptSecret(cfg.jump.password);
        if (rj && rj.ok && rj.cipher) cfg.jumpPwdEnc = rj.cipher;
      }
    } catch (e) { /* 加密失败仅影响恢复列表，不影响本次连接 */ }
    try { localStorage.setItem('topoShellCfg', JSON.stringify({ protocol: cfg.protocol, port: cfg.port, username: cfg.username, encoding: cfg.encoding })); } catch (e) {}
    const btn = ov.querySelector('[data-act=connect]');
    btn.disabled = true; btn.textContent = '连接中…';
    let res;
    try { res = await window.topoShell.connect(cfg); } catch (err) { res = { ok: false, error: String(err && err.message || err) }; }
    if (!res || !res.ok) {
      btn.disabled = false; btn.textContent = '连接';
      toast((res && res.error) || '无法发起连接');
      return;
    }
    close();
    toast(`已连接 ${cfg.host}，请在「Web Shell」窗口查看（可继续操作拓扑）`);
  };
  ov.querySelector('[data-act=connect]').onclick = doConnect;
  for (const sel of ['#wsHost', '#wsPort', '#wsUser', '#wsPass']) {
    ov.querySelector(sel).addEventListener('keydown', (e) => { if (e.key === 'Enter') { e.preventDefault(); doConnect(); } });
  }
  // 弹窗动画完成后聚焦主机输入框（避免动画期间焦点被重置）
  setTimeout(() => { if (document.body.contains(ov)) ov.querySelector('#wsHost').focus(); }, 250);
}

/* ================= AI 解析（LLM 解析设备配置 / 日志） ================= */
/** 桌面桥探测：AI 调用全部经主进程发起（渲染层 CSP 禁止直连外网），浏览器环境降级提示 */
function aiBridge() {
  if (!window.topoAI || !window.topoAI.analyze) { toast('AI 功能需要桌面版（Electron）环境'); return null; }
  return window.topoAI;
}
const AI_KIND_LB = { config: '配置解析', syslog: 'Syslog 日志', monlog: '监控采集日志' };

/** 知名 AI 供应商预设：下拉选择后自动填充 API 地址与模型名（均可再手改） */
const AI_PROVIDERS = [
  { id: 'openai', label: 'OpenAI', baseUrl: 'https://api.openai.com/v1', model: 'gpt-4o', protocol: 'openai' },
  { id: 'claude', label: 'Anthropic Claude', baseUrl: 'https://api.anthropic.com', model: 'claude-sonnet-4-5', protocol: 'claude' },
  { id: 'deepseek', label: 'DeepSeek（深度求索）', baseUrl: 'https://api.deepseek.com/v1', model: 'deepseek-chat', protocol: 'openai' },
  { id: 'zhipu', label: '智谱 GLM（bigmodel.cn）', baseUrl: 'https://open.bigmodel.cn/api/paas/v4', model: 'glm-4.6', protocol: 'openai' },
  { id: 'qwen', label: '通义千问（阿里云百炼）', baseUrl: 'https://dashscope.aliyuncs.com/compatible-mode/v1', model: 'qwen-plus', protocol: 'openai' },
  { id: 'kimi', label: 'Kimi（月之暗面）', baseUrl: 'https://api.moonshot.cn/v1', model: 'kimi-k2', protocol: 'openai' },
  { id: 'siliconflow', label: '硅基流动 SiliconFlow', baseUrl: 'https://api.siliconflow.cn/v1', model: 'deepseek-ai/DeepSeek-V3', protocol: 'openai' },
  { id: 'openrouter', label: 'OpenRouter', baseUrl: 'https://openrouter.ai/api/v1', model: 'anthropic/claude-sonnet-4.5', protocol: 'openai' },
  { id: 'ollama', label: 'Ollama（本机）', baseUrl: 'http://127.0.0.1:11434/v1', model: 'llama3', protocol: 'openai' },
  { id: 'custom', label: '自定义（OpenAI 兼容）', baseUrl: '', model: '', protocol: 'openai' },
  { id: 'custom-claude', label: '自定义（Claude 协议）', baseUrl: '', model: '', protocol: 'claude' }
];

async function saveAiSettings(ai, v) {
  const maxKb = Math.floor(Number(v.maxInputKB));
  try {
    return await ai.setConfig({
      baseUrl: String(v.baseUrl || '').trim(),
      model: String(v.model || '').trim(),
      apiKey: String(v.apiKey || ''),
      maxInputKB: Number.isFinite(maxKb) && maxKb > 0 ? maxKb : 100,
      protocol: v.protocol
    });
  } catch (e) { return { ok: false, error: String((e && e.message) || e) }; }
}

/** AI 设置：供应商预设下拉 / API 地址 / API Key（只填不读，回显脱敏）/ 模型名 / 输入上限 + 连通性测试 */
async function openAiSettings() {
  const ai = aiBridge(); if (!ai) return;
  let cfg = { baseUrl: '', model: '', maxInputKB: 100, protocol: 'openai', apiKeySet: false, apiKeyMasked: '' };
  try { const r = await ai.getConfig(); if (r && r.ok) cfg = r; } catch (e) { /* 首次使用无配置 */ }
  // 预设匹配：API 地址与某预设一致 → 选中该预设；否则按协议落到自定义项
  const normBase = (s) => String(s || '').trim().replace(/\/+$/, '').toLowerCase();
  let matched = AI_PROVIDERS.find(p => p.baseUrl && normBase(p.baseUrl) === normBase(cfg.baseUrl))
    || AI_PROVIDERS.find(p => p.id === (cfg.protocol === 'claude' ? 'custom-claude' : 'custom'));
  let protocol = matched.protocol; // 协议由选中的预设决定（选择后可自由改地址/模型，协议保持）
  openModal({
    title: 'AI 设置',
    sub: '支持 OpenAI 兼容接口与 Anthropic Claude 协议的大模型服务：下拉选择知名供应商自动填充地址与模型名（均可手改），'
      + '也可选「自定义」接入任意兼容服务或本机 Ollama。API Key 经系统加密保存在本机 settings.json，界面只显示脱敏形式；使用 http:// 地址时数据明文传输，请注意。',
    width: 560,
    fields: [
      { name: 'provider', label: '服务商预设', type: 'select', options: AI_PROVIDERS.map(p => [p.id, p.label]), value: matched.id },
      { name: 'baseUrl', label: 'API 地址', type: 'text', required: true, value: cfg.baseUrl, ph: '例如 https://api.deepseek.com/v1 或 http://127.0.0.1:11434/v1' },
      { name: 'apiKey', label: 'API Key', type: 'password', value: '', ph: cfg.apiKeySet ? (cfg.apiKeyHttpBlocked ? '已保存但当前为 http 地址，不会自动发送；如需使用请在此重新填写' : '已保存（' + cfg.apiKeyMasked + '），留空表示保持不变') : 'sk-…（本地服务可留空）' },
      { name: 'model', label: '模型名', type: 'text', required: true, value: cfg.model, ph: '例如 deepseek-chat / claude-sonnet-4-5 / glm-4.6' },
      { name: 'maxInputKB', label: '单次发送上限（KB，超出部分自动截断）', type: 'text', value: String(cfg.maxInputKB || 100) }
    ],
    submit: '保存',
    onSubmit: async (v) => {
      const r = await saveAiSettings(ai, Object.assign(v, { protocol }));
      toast(r && r.ok ? 'AI 设置已保存' : '保存失败：' + ((r && r.error) || '未知错误'));
    }
  });
  // 预设联动：切换供应商自动填充地址与模型（自定义项不覆盖已填内容，仅切换协议）
  const ov = $('#modalRoot').lastElementChild;
  const form = ov && ov.querySelector('form');
  if (!form) return;
  const provSel = form.elements.provider;
  provSel.addEventListener('change', () => {
    const p = AI_PROVIDERS.find(x => x.id === provSel.value);
    if (!p) return;
    protocol = p.protocol;
    if (p.baseUrl) form.elements.baseUrl.value = p.baseUrl;
    if (p.model) form.elements.model.value = p.model;
    if (!p.baseUrl && !p.model) {
      form.elements.baseUrl.value = '';
      form.elements.baseUrl.placeholder = p.protocol === 'claude'
        ? 'Claude 协议服务地址，例如 https://api.anthropic.com'
        : 'OpenAI 兼容服务地址，例如 https://api.deepseek.com/v1';
    }
  });
  // 模型名旁追加「拉取模型」：按当前表单的地址/Key/协议取服务端模型列表，
  // 结果显示在下方显式 <select> 下拉中（datalist 原生弹层在深色弹窗下不可靠），点选即填入，输入框保留手填
  const modelInput = form.elements.model;
  const modelWrap = document.createElement('div');
  modelWrap.style.cssText = 'display:flex;gap:6px;width:100%;flex-wrap:wrap;align-items:center';
  modelInput.replaceWith(modelWrap);
  modelInput.style.flex = '1';
  modelInput.style.minWidth = '0';
  modelInput.style.width = 'auto';
  modelWrap.appendChild(modelInput);
  const fetchBtn = document.createElement('button');
  fetchBtn.type = 'button'; fetchBtn.className = 'tb'; fetchBtn.textContent = '拉取模型';
  fetchBtn.title = '按当前 API 地址与 Key 拉取该服务支持的模型列表';
  modelWrap.appendChild(fetchBtn);
  let modelSel = null;
  fetchBtn.onclick = async () => {
    fetchBtn.disabled = true; fetchBtn.textContent = '拉取中…';
    const r = await ai.listModels({
      baseUrl: form.elements.baseUrl.value.trim(),
      apiKey: form.elements.apiKey.value,
      protocol
    }).catch((err) => ({ ok: false, error: String((err && err.message) || err) }));
    fetchBtn.disabled = false; fetchBtn.textContent = '拉取模型';
    if (!(r && r.ok && Array.isArray(r.models) && r.models.length)) {
      toast('拉取失败：' + ((r && r.error) || '服务未返回模型列表，请手动填写'));
      return;
    }
    if (!modelSel) {
      modelSel = document.createElement('select');
      modelSel.style.width = '100%';
      modelSel.addEventListener('change', () => { if (modelSel.value) modelInput.value = modelSel.value; });
      modelWrap.appendChild(modelSel); // flex-wrap 自动换行到输入框下方
    }
    modelSel.innerHTML = '<option value="">— 从服务返回的 ' + r.models.length + ' 个模型中选择 —</option>'
      + r.models.map(m => `<option value="${U.escHtml(m)}">${U.escHtml(m)}</option>`).join('');
    if (r.models.length === 1) modelInput.value = r.models[0];
    toast('已获取 ' + r.models.length + ' 个模型：在下方下拉中选择，或直接手填');
  };
  // 在操作区追加「保存并测试连接」：先保存当前表单值再发连通性测试请求
  const actions = ov.querySelector('.m-actions');
  if (!actions) return;
  const btn = document.createElement('button');
  btn.type = 'button'; btn.className = 'tb'; btn.textContent = '保存并测试连接';
  btn.onclick = async () => {
    const v = {
      baseUrl: form.elements.baseUrl.value,
      apiKey: form.elements.apiKey.value,
      model: form.elements.model.value,
      maxInputKB: form.elements.maxInputKB.value,
      protocol
    };
    btn.disabled = true; btn.textContent = '测试中…';
    const saved = await saveAiSettings(ai, v);
    if (!saved || !saved.ok) {
      btn.disabled = false; btn.textContent = '保存并测试连接';
      toast('保存失败：' + ((saved && saved.error) || '未知错误'));
      return;
    }
    const r = await ai.test().catch((err) => ({ ok: false, error: String((err && err.message) || err) }));
    btn.disabled = false; btn.textContent = '保存并测试连接';
    if (r && r.ok) toast('连接成功（' + r.ms + 'ms）· 模型 ' + (r.model || '') + ' · 回复：' + (r.reply || 'OK'));
    else toast('连接失败：' + ((r && r.error) || '未知错误'));
  };
  actions.insertBefore(btn, actions.firstChild);
}

/** AI 巡检日报定时生成配置（默认关闭）：到点由主进程自动组装快照、调用 AI、存入「分析记录」并弹通知 */
async function openAiDailySchedule() {
  if (!window.topoAI || !window.topoAI.dailyGet) { toast('巡检日报定时需要桌面版（Electron）环境'); return; }
  let cur = null;
  try { cur = await window.topoAI.dailyGet(); } catch (e) { cur = null; }
  if (!cur || !cur.ok) { toast('读取定时配置失败'); return; }
  const root = $('#modalRoot');
  const ov = document.createElement('div');
  ov.className = 'overlay';
  ov.innerHTML = `
    <div class="modal" role="dialog" style="width:480px">
      <h3>AI 巡检日报 · 定时生成</h3>
      <div class="m-sub">每天到点自动汇总监控状态、磁盘/内存/负载指标、HTTP 探测与证书剩余天数、近期事件与近 7 天在线率，交 AI 生成中文巡检日报。生成结果保存到「AI ▾ 分析记录」，成功 / 失败均弹系统通知。</div>
      <div class="frow" style="display:flex;align-items:center;gap:12px;flex-wrap:wrap">
        <label style="display:flex;align-items:center;gap:6px;margin:0"><input id="adOn" type="checkbox"${cur.enabled ? ' checked' : ''}/>启用定时生成</label>
        <label style="display:flex;align-items:center;gap:6px;margin:0">每天 <input id="adTime" type="time" style="width:104px" value="${U.escHtml(cur.time || '08:00')}"/> 生成</label>
      </div>
      <div id="adHint" class="m-sub" style="margin:4px 0 0"></div>
      <div class="m-actions">
        <button type="button" class="tb" data-act="cancel">取消</button>
        <button type="button" class="tb primary" data-act="save">保存</button>
      </div>
    </div>`;
  root.appendChild(ov);
  ov.tabIndex = -1; ov.focus();
  const close = () => ov.remove();
  ov.addEventListener('pointerdown', (e) => { if (e.target === ov) close(); });
  ov.addEventListener('keydown', (e) => { if (e.key === 'Escape') { e.stopPropagation(); close(); } });
  const hint = ov.querySelector('#adHint');
  const renderHint = (r) => {
    const bits = [];
    if (!r.aiReady) bits.push('<span style="color:var(--danger)">尚未配置 AI 服务：请先在「AI ▾ AI 设置」中填写地址与模型名，否则到点会跳过生成</span>');
    else bits.push('AI 服务已配置。');
    if (r.enabled && r.nextRun) bits.push('下次生成：' + U.fmtDateTime(new Date(r.nextRun)));
    hint.innerHTML = bits.join('<br/>');
  };
  renderHint(cur);
  ov.querySelector('[data-act=cancel]').onclick = close;
  ov.querySelector('[data-act=save]').onclick = async () => {
    const enabled = ov.querySelector('#adOn').checked;
    const time = ov.querySelector('#adTime').value;
    if (enabled && !time) { toast('请选择每天的生成时间'); return; }
    let r;
    try { r = await window.topoAI.dailySet({ enabled, time }); } catch (e) { r = { ok: false, error: String((e && e.message) || e) }; }
    if (!r || !r.ok) { toast((r && r.error) || '保存失败'); return; }
    close();
    toast(r.enabled ? ('已启用：每天 ' + r.time + ' 自动生成 AI 巡检日报') : '已关闭巡检日报定时生成');
  };
}

/** AI 解析主弹窗。kind: 'config'（配置备份）| 'logs'（设备日志）| 'compliance'（合规修复建议）| 'daily'（巡检日报）。
 *  compliance/daily 仅支持 preset 直开。preset: { title, load }——从备份/日志浏览器/合规报告/监控中心带入内容。 */
async function openAiAnalysis(kind, preset) {
  const ai = aiBridge(); if (!ai) return;
  if (kind !== 'config' && kind !== 'logs' && kind !== 'compliance' && kind !== 'daily') kind = 'config';
  if ((kind === 'compliance' || kind === 'daily') && !(preset && typeof preset.load === 'function')) return;
  const isCfg = kind === 'config';
  const isComp = kind === 'compliance';
  const isDaily = kind === 'daily';
  const headTitle = isCfg ? 'AI 解析设备配置' : isComp ? 'AI 合规修复建议' : isDaily ? 'AI 巡检日报' : 'AI 解析设备日志';
  const headSub = isCfg
    ? '调用大模型解读设备配置备份，输出中文分析报告（设备概况 / 接口与 IP / 路由交换 / 安全配置 / 风险 / 优化建议）。分析内容会发送到「AI 设置」中配置的服务。'
    : isComp
    ? '调用大模型为合规违规项生成修复命令序列（含进入/退出配置模式命令，无法自动修复的项会标注需人工评估）。违规清单会发送到「AI 设置」中配置的服务；修复命令执行前请人工核对。'
    : isDaily
    ? '调用大模型解读监控巡检数据快照（设备状态 / 近期事件 / 在线率），输出中文巡检日报（总体状况 / 需重点关注设备 / 事件分析 / 运维建议）。巡检数据会发送到「AI 设置」中配置的服务。'
    : '调用大模型解读设备日志（监控采集日志 / Syslog 服务日志），输出中文分析报告（概况 / 级别统计 / 关键事件 / 异常迹象 / 根因推测）。分析内容会发送到「AI 设置」中配置的服务。';
  const root = $('#modalRoot');
  const ov = document.createElement('div');
  ov.className = 'overlay';
  ov.innerHTML = `
    <div class="modal ai-dialog" role="dialog" style="width:1080px;height:82vh">
      <h3>${headTitle}</h3>
      <div class="m-sub">${headSub}</div>
      <div class="ai-main">
        <div class="ai-side" id="aiSide">
          ${isCfg ? `
          <div class="ai-nav"><label>设备（配置备份）</label><select id="aiDevice"></select></div>
          <div class="ai-list" id="aiFiles"></div>
          ` : `
          <div class="ai-nav"><label>日志来源</label><select id="aiSource">
            <option value="monlog">监控采集日志（SSH / Telnet）</option>
            <option value="syslog">Syslog 服务日志</option>
          </select></div>
          <div class="ai-nav"><label>主机</label><select id="aiHost"></select></div>
          <div class="ai-nav"><label>日期</label><select id="aiDate"></select></div>
          <div class="ai-list" id="aiFiles"></div>
          `}
          <div class="ai-extra"><label>附加要求（可选）</label><textarea id="aiExtra" placeholder="例如：重点检查 ACL 与口令加密 / 关注凌晨的异常登录"></textarea></div>
        </div>
        <div class="ai-body">
          <div class="ai-toolbar">
            <span id="aiStatus" class="ai-status">请选择内容后点击「开始解析」</span>
            <button type="button" class="tb primary" id="aiRun">开始解析</button>
            <button type="button" class="tb" id="aiStop" disabled>停止</button>
            <button type="button" class="tb" id="aiCopy" disabled>复制结果</button>
            <button type="button" class="tb" id="aiExport" disabled>导出 Markdown</button>
            <button type="button" class="tb" data-act="close">关闭</button>
          </div>
          <pre class="ai-result" id="aiResult" spellcheck="false">（尚未解析）</pre>
          <div class="ai-meta" id="aiMeta"></div>
        </div>
      </div>
    </div>`;
  root.appendChild(ov);
  ov.tabIndex = -1; ov.focus();
  const statusEl = ov.querySelector('#aiStatus');
  const resultEl = ov.querySelector('#aiResult');
  const metaEl = ov.querySelector('#aiMeta');
  const runBtn = ov.querySelector('#aiRun');
  const stopBtn = ov.querySelector('#aiStop');
  const copyBtn = ov.querySelector('#aiCopy');
  const exportBtn = ov.querySelector('#aiExport');
  const filesEl = ov.querySelector('#aiFiles');
  let running = false;
  let unsub = null;
  let lastResult = null;  // { text, ms, usage, model }
  let source = null;      // { kind:'config'|'syslog'|'monlog', title, load(): Promise<string> }
  const setStatus = (msg, isRun) => { statusEl.textContent = msg; statusEl.classList.toggle('run', !!isRun); };
  const updateBtns = () => {
    runBtn.disabled = running || !source;
    stopBtn.disabled = !running;
    copyBtn.disabled = running || !lastResult;
    exportBtn.disabled = running || !lastResult;
  };
  const copyText = (text) => {
    if (window.topoShell && window.topoShell.copyText) { window.topoShell.copyText(text); toast('已复制到剪贴板'); return; }
    navigator.clipboard.writeText(text).then(() => toast('已复制到剪贴板'), () => toast('复制失败'));
  };
  const exportMd = () => {
    if (!lastResult) return;
    const name = 'AI解析-' + String(source ? source.title : '结果').replace(/[\\/:*?"<>|]/g, '_') + '.md';
    const a = document.createElement('a');
    a.href = URL.createObjectURL(new Blob([lastResult.text], { type: 'text/markdown' }));
    a.download = name;
    a.click();
    setTimeout(() => { try { URL.revokeObjectURL(a.href); } catch (e) { /* ignore */ } }, 5000);
  };
  const close = () => {
    if (running && ai.cancel) ai.cancel().catch(() => {});
    if (unsub) { unsub(); unsub = null; }
    ov.remove();
  };
  ov.addEventListener('pointerdown', (e) => { if (e.target === ov) close(); });
  ov.addEventListener('keydown', (e) => { if (e.key === 'Escape') { e.stopPropagation(); close(); } });
  ov.querySelector('[data-act=close]').onclick = close;
  copyBtn.onclick = () => { if (lastResult) copyText(lastResult.text); };
  exportBtn.onclick = exportMd;

  /* ---- 开始解析：读内容 → 检查配置 → 流式接收 ---- */
  const runAnalyze = async () => {
    if (running || !source) return;
    let cfg = null;
    try { cfg = await ai.getConfig(); } catch (e) { /* ignore */ }
    if (!cfg || !cfg.ok || !cfg.baseUrl || !cfg.model) {
      toast('请先在「AI 设置」中配置 API 地址与模型名');
      openAiSettings();
      return;
    }
    let content = '';
    setStatus('正在读取内容…', true);
    try { content = source.load ? await source.load() : String(source.content || ''); }
    catch (e) { setStatus('读取内容失败：' + String((e && e.message) || e)); updateBtns(); return; }
    if (!String(content).trim()) { setStatus('内容为空，无法解析'); updateBtns(); return; }
    running = true; updateBtns();
    lastResult = null;
    resultEl.textContent = '';
    metaEl.textContent = '';
    setStatus('解析中…（长文本可能需要数十秒，可随时「停止」）', true);
    unsub = ai.onChunk((d) => {
      if (d && d.text) {
        resultEl.textContent += d.text;
        resultEl.scrollTop = resultEl.scrollHeight;
      }
    });
    const extraEl = ov.querySelector('#aiExtra');
    const extra = extraEl ? extraEl.value.trim() : '';
    const r = await ai.analyze({ kind: source.kind, title: source.title, content, extra })
      .catch((err) => ({ ok: false, error: String((err && err.message) || err) }));
    if (unsub) { unsub(); unsub = null; }
    running = false;
    if (r && r.ok) {
      lastResult = r;
      resultEl.textContent = r.text;
      setStatus('解析完成');
      metaEl.textContent = '用时 ' + Math.round((r.ms || 0) / 1000) + ' 秒 · 模型 ' + (r.model || '')
        + (r.usage ? ' · 输入 ' + (r.usage.prompt_tokens || 0) + ' / 输出 ' + (r.usage.completion_tokens || 0) + ' tokens' : '')
        + ' · 结果已保存到「分析记录」';
    } else if (r && r.cancelled) {
      setStatus('已取消');
      resultEl.textContent = (resultEl.textContent ? resultEl.textContent + '\n\n' : '') + '（已取消）';
    } else {
      setStatus('解析失败');
      resultEl.textContent = '解析失败：' + ((r && r.error) || '未知错误') + '\n\n请检查「AI 设置」中的 API 地址 / Key / 模型名，以及服务是否可用。';
    }
    updateBtns();
  };
  runBtn.onclick = runAnalyze;
  stopBtn.onclick = () => { if (running) { setStatus('正在停止…', true); ai.cancel().catch(() => {}); } };

  /* ---- 内容选择（preset 直开 / 配置备份 / 设备日志） ---- */
  const setSource = (src, tip) => {
    source = src;
    setStatus(tip);
    updateBtns();
  };
  if (preset && typeof preset.load === 'function') {
    // 快捷入口：从备份中心 / 日志浏览器 / 合规报告带入当前内容，隐藏左侧选择区
    ov.querySelector('#aiSide').style.display = 'none';
    ov.querySelector('h3').textContent = headTitle + ' · ' + (preset.title || '');
    setSource({ kind: isCfg ? 'config' : isComp ? 'compliance' : isDaily ? 'daily' : 'monlog', title: preset.title || '当前内容', load: preset.load },
      '已选择：' + (preset.title || '当前内容') + '，点击「开始解析」');
    return;
  }

  if (isCfg) {
    // 配置备份：设备(主机)下拉 + 备份文件列表（数据口 topoConfigBackup，与备份中心一致）
    const devSel = ov.querySelector('#aiDevice');
    let hostsItems = [];
    let curCfg = { device: '', host: '' };
    const loadFiles = async () => {
      if (!curCfg.device) { filesEl.innerHTML = '<div class="ai-empty">暂无配置备份（在监控中开启「自动备份」后生成）</div>'; setSource(null, '暂无可用配置备份'); return; }
      let items = [];
      try { const r = await window.topoConfigBackup.list(curCfg.device, curCfg.host); items = (r && r.ok && r.items) || []; } catch (e) { /* ignore */ }
      filesEl.innerHTML = items.map(f =>
        `<div class="ai-item" data-name="${U.escHtml(f.name)}"><span class="nm">${U.escHtml(f.name)}</span><span class="sub">${U.fmtDateTime(new Date(f.time))} · ${U.fmtSize(f.size)}</span></div>`
      ).join('') || '<div class="ai-empty">该地址暂无备份</div>';
      filesEl.querySelectorAll('.ai-item').forEach(el => {
        el.onclick = () => {
          filesEl.querySelectorAll('.ai-item').forEach(x => x.classList.remove('sel'));
          el.classList.add('sel');
          const device = curCfg.device, host = curCfg.host, name = el.dataset.name;
          setSource({
            kind: 'config', title: device + '/' + host + '/' + name,
            load: async () => {
              const r = await window.topoConfigBackup.read(device, host, name);
              if (!r || !r.ok) throw new Error((r && r.error) || '读取备份失败');
              return r.content;
            }
          }, '已选择：' + name + '，点击「开始解析」');
        };
      });
      if (!items.length) setSource(null, '该地址暂无配置备份');
    };
    try {
      const r = await window.topoConfigBackup.hosts();
      hostsItems = (r && r.ok && Array.isArray(r.items)) ? r.items : [];
    } catch (e) { /* ignore */ }
    if (hostsItems.length) curCfg = { device: hostsItems[0].device, host: hostsItems[0].host };
    devSel.innerHTML = hostsItems.map(h =>
      `<option value="${U.escHtml(h.device + '@' + h.host)}"${h.device === curCfg.device && h.host === curCfg.host ? ' selected' : ''}>${U.escHtml(h.device)}（${U.escHtml(h.host)}）</option>`
    ).join('') || '<option value="">（暂无配置备份）</option>';
    devSel.onchange = () => {
      const it = hostsItems.find(h => h.device + '@' + h.host === devSel.value);
      if (it) { curCfg = { device: it.device, host: it.host }; loadFiles(); }
    };
    loadFiles();
  } else {
    // 设备日志：来源（监控采集 / Syslog）+ 主机 + 日期 + 文件列表
    const srcSel = ov.querySelector('#aiSource');
    const hostSel = ov.querySelector('#aiHost');
    const dateSel = ov.querySelector('#aiDate');
    let tree = []; // [{ host, dates: [{ date, files: [{name,size}] }] }]
    const curLog = { kind: 'monlog', host: '', date: '', file: '' };
    const loadTree = async () => {
      curLog.kind = srcSel.value;
      curLog.host = ''; curLog.date = ''; curLog.file = '';
      try {
        if (curLog.kind === 'monlog') {
          if (!window.topoMonitor || !window.topoMonitor.logsTree) throw new Error('监控日志不可用');
          const r = await window.topoMonitor.logsTree();
          tree = (r && r.ok && Array.isArray(r.devices) ? r.devices : []).map(d => ({ host: d.device, dates: d.dates || [] }));
        } else {
          if (!window.topoNetSvc || !window.topoNetSvc.syslogFiles) throw new Error('Syslog 日志不可用');
          const r = await window.topoNetSvc.syslogFiles();
          tree = (r && r.ok && Array.isArray(r.hosts) ? r.hosts : []).map(h => ({
            host: h.host,
            dates: (h.dates || []).map(x => ({ date: x.date, files: [{ name: x.name, size: x.size }] }))
          }));
        }
      } catch (e) { tree = []; }
      if (tree.length) { curLog.host = tree[0].host; curLog.date = tree[0].dates[0] ? tree[0].dates[0].date : ''; }
      renderLogNav();
    };
    const renderLogNav = () => {
      const curTree = tree.find(t => t.host === curLog.host);
      hostSel.innerHTML = tree.map(t => `<option value="${U.escHtml(t.host)}"${t.host === curLog.host ? ' selected' : ''}>${U.escHtml(t.host)}</option>`).join('') || '<option value="">（无日志）</option>';
      dateSel.innerHTML = (curTree ? curTree.dates : []).map(d => `<option value="${U.escHtml(d.date)}"${d.date === curLog.date ? ' selected' : ''}>${U.escHtml(d.date)}</option>`).join('') || '<option value="">（无日期）</option>';
      const dt = curTree && curTree.dates.find(x => x.date === curLog.date);
      const files = dt ? dt.files : [];
      filesEl.innerHTML = files.map(f =>
        `<div class="ai-item" data-name="${U.escHtml(f.name)}"><span class="nm">${U.escHtml(f.name)}</span><span class="sub">${U.fmtSize(f.size)}</span></div>`
      ).join('') || '<div class="ai-empty">该日期暂无日志文件</div>';
      filesEl.querySelectorAll('.ai-item').forEach(el => {
        el.onclick = () => {
          filesEl.querySelectorAll('.ai-item').forEach(x => x.classList.remove('sel'));
          el.classList.add('sel');
          const kind = curLog.kind, host = curLog.host, date = curLog.date, file = el.dataset.name;
          const load = kind === 'monlog'
            ? async () => {
              const r = await window.topoMonitor.logsRead(host, date, file);
              if (!r || !r.ok) throw new Error((r && r.error) || '读取日志失败');
              return r.content;
            }
            : async () => {
              const r = await window.topoNetSvc.syslogRead(host, date);
              if (!r || !r.ok) throw new Error((r && r.error) || '读取日志失败');
              return r.content;
            };
          setSource({ kind, title: host + '/' + date + '/' + file, load }, '已选择：' + host + '/' + date + '/' + file + '，点击「开始解析」');
        };
      });
      if (!files.length) setSource(null, '该日期暂无日志文件');
    };
    srcSel.onchange = loadTree;
    hostSel.onchange = () => {
      curLog.host = hostSel.value;
      const t = tree.find(x => x.host === curLog.host);
      curLog.date = t && t.dates[0] ? t.dates[0].date : '';
      renderLogNav();
    };
    dateSel.onchange = () => { curLog.date = dateSel.value; renderLogNav(); };
    loadTree();
  }
}

/** AI 分析记录：历史结果列表 + 查看 / 导出 / 删除 / 清空 */
async function openAiHistory() {
  const ai = aiBridge(); if (!ai) return;
  const root = $('#modalRoot');
  const ov = document.createElement('div');
  ov.className = 'overlay';
  ov.innerHTML = `
    <div class="modal ai-dialog" role="dialog" style="width:1080px;height:80vh">
      <h3>AI 分析记录</h3>
      <div class="m-sub">历次 AI 解析结果（存于本机 &lt;userData&gt;\\ai-analysis，最多保留 200 条），可回看、导出或删除。</div>
      <div class="ai-main">
        <div class="ai-side">
          <div class="ai-list" id="ahList"></div>
          <div class="ai-toolbar" style="margin:0">
            <button type="button" class="tb" id="ahRefresh">刷新</button>
            <button type="button" class="tb" id="ahClear">清空全部</button>
          </div>
        </div>
        <div class="ai-body">
          <div class="ai-toolbar">
            <span id="ahStatus" class="ai-status"></span>
            <button type="button" class="tb" id="ahCopy" disabled>复制</button>
            <button type="button" class="tb" id="ahExport" disabled>导出 Markdown</button>
            <button type="button" class="tb" id="ahDelete" disabled>删除此条</button>
            <button type="button" class="tb" data-act="close">关闭</button>
          </div>
          <pre class="ai-result" id="ahResult" spellcheck="false">（选择左侧记录查看）</pre>
          <div class="ai-meta" id="ahMeta"></div>
        </div>
      </div>
    </div>`;
  root.appendChild(ov);
  ov.tabIndex = -1; ov.focus();
  const listEl = ov.querySelector('#ahList');
  const resultEl = ov.querySelector('#ahResult');
  const metaEl = ov.querySelector('#ahMeta');
  const statusEl = ov.querySelector('#ahStatus');
  const copyBtn = ov.querySelector('#ahCopy');
  const exportBtn = ov.querySelector('#ahExport');
  const delBtn = ov.querySelector('#ahDelete');
  let items = [];
  let curName = '';
  let curText = '';
  const close = () => ov.remove();
  ov.addEventListener('pointerdown', (e) => { if (e.target === ov) close(); });
  ov.addEventListener('keydown', (e) => { if (e.key === 'Escape') { e.stopPropagation(); close(); } });
  ov.querySelector('[data-act=close]').onclick = close;
  ov.querySelector('#ahRefresh').onclick = load;
  ov.querySelector('#ahClear').onclick = async () => {
    if (!items.length) { toast('暂无记录'); return; }
    if (!(await confirmBox('确定清空全部 ' + items.length + ' 条分析记录？此操作不可恢复。'))) return;
    const r = await ai.historyClear().catch(() => null);
    if (r && r.ok) { curName = ''; curText = ''; resultEl.textContent = '（选择左侧记录查看）'; metaEl.textContent = ''; statusEl.textContent = ''; copyBtn.disabled = exportBtn.disabled = delBtn.disabled = true; toast('已清空'); }
    else toast('清空失败：' + ((r && r.error) || '未知错误'));
    load();
  };
  const copyText = (text) => {
    if (window.topoShell && window.topoShell.copyText) { window.topoShell.copyText(text); toast('已复制到剪贴板'); return; }
    navigator.clipboard.writeText(text).then(() => toast('已复制到剪贴板'), () => toast('复制失败'));
  };
  copyBtn.onclick = () => { if (curText) copyText(curText); };
  exportBtn.onclick = () => {
    if (!curText) return;
    const meta = items.find(i => i.name === curName);
    const label = meta ? (meta.title || meta.name) : curName;
    const a = document.createElement('a');
    a.href = URL.createObjectURL(new Blob([curText], { type: 'text/markdown' }));
    a.download = 'AI解析-' + String(label).replace(/[\\/:*?"<>|]/g, '_') + '.md';
    a.click();
    setTimeout(() => { try { URL.revokeObjectURL(a.href); } catch (e) { /* ignore */ } }, 5000);
  };
  delBtn.onclick = async () => {
    if (!curName) return;
    const r = await ai.historyRemove(curName).catch(() => null);
    if (r && r.ok) {
      curName = ''; curText = '';
      resultEl.textContent = '（选择左侧记录查看）';
      metaEl.textContent = ''; statusEl.textContent = '';
      copyBtn.disabled = exportBtn.disabled = delBtn.disabled = true;
      toast('已删除');
    } else toast('删除失败：' + ((r && r.error) || '未知错误'));
    load();
  };
  const view = async (name) => {
    curName = name;
    const r = await ai.historyRead(name).catch(() => null);
    if (r && r.ok) {
      curText = r.content;
      resultEl.textContent = r.content;
      copyBtn.disabled = exportBtn.disabled = delBtn.disabled = false;
    } else {
      curText = '';
      resultEl.textContent = '（读取失败：' + ((r && r.error) || '未知错误') + '）';
      copyBtn.disabled = exportBtn.disabled = delBtn.disabled = true;
    }
    const meta = items.find(i => i.name === name);
    statusEl.textContent = name;
    metaEl.textContent = meta
      ? [AI_KIND_LB[meta.kind] || meta.kind || '解析', meta.title, meta.model, meta.ms ? Math.round(meta.ms / 1000) + ' 秒' : '',
        (meta.inTokens || meta.outTokens) ? 'tokens ' + meta.inTokens + '/' + meta.outTokens : '', U.fmtSize(meta.bytes || 0)].filter(Boolean).join(' · ')
      : '';
    renderList();
  };
  const renderList = () => {
    listEl.innerHTML = items.map(it =>
      `<div class="ai-item${it.name === curName ? ' sel' : ''}" data-name="${U.escHtml(it.name)}"><span class="nm">${U.fmtDateTime(new Date(it.at))} · ${U.escHtml(AI_KIND_LB[it.kind] || it.kind || '解析')}</span><span class="sub">${U.escHtml(it.title || '（无标题）')}${it.model ? ' · ' + U.escHtml(it.model) : ''}</span></div>`
    ).join('') || '<div class="ai-empty">暂无分析记录（完成一次 AI 解析后自动保存）</div>';
    listEl.querySelectorAll('.ai-item').forEach(el => { el.onclick = () => view(el.dataset.name); });
  };
  async function load() {
    const r = await ai.historyList().catch(() => null);
    items = (r && r.ok && Array.isArray(r.items)) ? r.items : [];
    if (curName && !items.some(i => i.name === curName)) { curName = ''; curText = ''; resultEl.textContent = '（选择左侧记录查看）'; }
    renderList();
  }
  load();
}

/* ================= 启动 ================= */
// 版本号统一取自 U.APP_VERSION（唯一来源），并同步到界面显示
console.log('[网络拓扑管理软件] 版本 ' + U.APP_VERSION);
$('#statVer').textContent = U.APP_VERSION;
document.title = '网络拓扑管理软件 ' + U.APP_VERSION;
// 启动时强制隐藏悬浮层（避免上次会话残留的黑点/提示条）
$('#tooltip').classList.add('hidden');
$('#hintBar').classList.add('hidden');
applyTheme();
applyUiZoom(state.uiZoom, false);
wire();
initResponsivePanel();
renderer.orthoLinks = state.orthoLinks;
refreshSheets();
updateUndoBtns();
refreshAll();
setMode('normal');
restoreGraph(); // 恢复上次的拓扑（刷新不丢失）

// 自动化/调试钩子
if (typeof globalThis !== 'undefined') {
  // 脱敏副本：调试钩子/自动化不暴露设备密码（state 直出时经 Proxy 拦截 monitorCfg 返回脱敏视图）
  const maskMonitorCfg = () => {
    const out = {};
    for (const [k, v] of Object.entries(state.monitorCfg)) {
      out[k] = Object.assign({}, v, { hosts: (Array.isArray(v.hosts) ? v.hosts : []).map(h => {
        const m = Object.assign({}, h);
        for (const f of MON_SECRET_FIELDS) m[f] = (h && h[f]) ? '***' : '';
        if (m.jump && typeof m.jump === 'object') m.jump = Object.assign({}, m.jump, { password: h.jump && h.jump.password ? '***' : '' });
        return m;
      }) });
    }
    return out;
  };
  globalThis.__topo = {
    _closeHint: () => setMode('normal'),
    state: new Proxy(state, {
      get: (t, k) => (k === 'monitorCfg' ? maskMonitorCfg() : t[k]),
      set: (t, k, v) => { t[k] = v; return true; }
    }),
    renderer,
    loadSample: () => loadGraph(M.textToGraph(M.SAMPLE_CSV), '示例'),
    loadGraph: (graph, msg) => loadGraph(graph, msg),
    newGraph,
    autoLayout,
    exportCSV,
    openComplianceCheck,
    exportXlsx,
    exportVisio,
    exportInteractiveHtml,
    exportPdf,
    openMonitorConfig,
    openMonitorCenter,
    openWorkbench,
    openEvidenceCenter,
    openConfigSearch,
    openCapacityReport,
    openPortLedger,
    openPlanCheck,
    setPlanView,
    togglePlan,
    openAlertSoundConfig,
    alertLevelOf,
    openLinkMonitor,
    addLinkTasksForAllLinks,
    reconcileLinkMon,
    syncLinkMonOverlay,
    openMonitorLogs,
    openConfigBackups,
    openConfigDeploy,
    openDeployHistory,
    openCredManager,
    openOnboardWizard,
    openTeamPackImport,
    openSlaReport,
    openInspectionReport,
    openL2Infer,
    openUnderlayPanel,
    applyUnderlay,
    alertTopology: () => alertTopologySnapshot(),
    openMacTrace,
    openBatchInspect,
    loadCreds,
    openTopoDiscovery,
    openIpam,
    openProtoNeighbors,
    openCustomFields,
    openRackView,
    editNode,
    openNetServices,
    openAiSettings,
    openAiAnalysis,
    openAiHistory,
    syncMonOverlay: () => { try { globalThis.__monOverlay && globalThis.__monOverlay.sync(); } catch (e) { /* ignore */ } },
    seedMonOverlay: () => { try { globalThis.__monOverlay && globalThis.__monOverlay.seed(); } catch (e) { /* ignore */ } },
    applyMonitor,
    reconcileMonitors,
    monitorStatus: state.monitorStatus,
    monitorCfg: maskMonitorCfg()
  };
}
})();
