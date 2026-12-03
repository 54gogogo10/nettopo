/* ============================================================
 * NetTopo app.js —— 应用主逻辑
 * ============================================================ */
(function () {
'use strict';
// 核心基础设施（别名 / localStorage 兜底 / 全局状态）见 js/app-core.js（阶段 0 抽出）
const { U, M, Layout, $, $$, T, lsGet, lsSet, state, sheetUndoStore } = TopoApp.core;
// 撤销/重做见 js/app-history.js（阶段 1 抽出）
const { snapshot, restore, pushUndo, undo, redo, updateUndoBtns } = TopoApp.features.history;
// 选中与选中详情卡片见 js/app-selection.js（阶段 1 抽出）
const { select, centerOn, renderSelCard } = TopoApp.features.selection;
// 侧栏面板、统计与图例见 js/app-panel.js（阶段 1 抽出）
const { refreshAll, updateStats, panelSigOf, refreshPanel, updateLegend } = TopoApp.features.panel;
// 本地持久化与刷新恢复见 js/app-persist.js（阶段 1 抽出）
const { saveView, saveGraph, normView, restoreGraph } = TopoApp.features.persist;
// 主题、侧栏与界面缩放见 js/app-theme.js（阶段 1 抽出）
const { setPanelOff, togglePanel, initResponsivePanel, applyTheme, toggleTheme, applyUiZoom, setUiZoom } = TopoApp.features.theme;
// 下拉菜单、弹窗、提示与右键菜单见 js/app-ui.js（阶段 1 抽出）
const { dropItemHtml, closeDropSub, openDropSub, showDropSub, closeDropSubs, bindDropItems,
  openDrop, closeDrop, installDialogA11y, openModal, toast, confirmBox, resetNodeSize,
  openCtx, closeCtx, showTooltip, posTooltip, hideTooltip } = TopoApp.features.ui;
// 本机诊断工具箱与内置网络服务见 js/app-diag-tools.js / app-net-services.js（阶段 2 抽出）
const { openDiagTools } = TopoApp.features.diagTools;
const { openNetServices, nodeBySvcIp } = TopoApp.features.netServices;
// 机柜视图、类型管理、帮助/关于与在线升级见 js/app-misc.js（阶段 2 抽出）
const { openRackView, openTypeManager, openHelp, openAbout } = TopoApp.features.misc;
// SLA / 巡检 / 工作台 / 规划核对 / 端口台账 / 取证 / 容量见 js/app-reports.js（阶段 2 抽出）
const { openSlaReport, openInspectionReport, openWorkbench, openPlanCheck,
  openPortLedger, openEvidenceCenter, openCapacityReport } = TopoApp.features.reports;
// 监控日志 / 配置备份中心 / 跨设备对比 / 配置检索见 js/app-monitor-views.js（阶段 2 抽出）
const { openMonitorLogs, openConfigBackups, openConfigSearch, openConfigCrossDiff } = TopoApp.features.monitorViews;
// 配置下发 / 合规 / 基线包 / 配置生成见 js/app-config-ops.js（阶段 2 抽出）
const { openConfigIgnoreRules, deployTargetsOf, openConfigDeploy, openDeployHistory,
  cfgVendorOptionList, openConfigGen, openTeamPackImport, openComplianceCheck } = TopoApp.features.configOps;
// 告警依赖 / 等级提示音 / 链路监测见 js/app-alerting.js（阶段 2 抽出）
const { addLinkTasksForAllLinks, aggregateMonitorState, aggregateMonitorText, alertLevelName,
  alertLevelOf, alertLevelRank, alertTopologySnapshot, deviceIdFromMonitorKey, linkBadgeHtml,
  linkOverlayOn, linkSegsHtml, linkStateText, linkStatusOf, linkTaskOf, linkTasks,
  loadLinkTasks, openAlertSoundConfig, openLinkMonitor, openWebhookConfig, playAlertSound,
  pushAlertTopology, reconcileLinkMon, scheduleAlertTopology, syncLinkMonOverlay,
  syncLinkStatus } = TopoApp.features.alerting;
// MAC/ARP / 巡检 / 发现 / 三层邻居 / IPAM / 二层推断见 js/app-proto.js（阶段 2 抽出）
const { openBatchInspect, openIpam, openL2Infer, openMacTrace, openOnboardWizard,
  openProtoNeighbors, openTopoDiscovery, protoWatchStart } = TopoApp.features.proto;
// 设备静默监控 / 监控配置 / 监控中心见 js/app-monitor-core.js（阶段 2 抽出）
const { applyMonitor, autoCollectEvidence, autoEvidenceEnabled, encryptSecretValue,
  loadMonitorCfg, monitorBadgeHtml, monitorBridge, monitorKey, muteAlertsFor,
  normalizeMonitorHosts, openBatchMonitor, openMonitorCenter, openMonitorConfig,
  openSnmpV3SecretDialog, reconcileMonitors, saveMonitorCfg, secureBridge,
  setAutoEvidence, stopMonitorForNode, syncMonitorStatus, transformHostSecrets } = TopoApp.features.monitorCore;
// AI 解析 / 设置 / 巡检日报 / 历史记录见 js/app-ai.js（阶段 2 抽出）
const { openAiSettings, openAiDailySchedule, openAiAnalysis, openAiHistory } = TopoApp.features.ai;
// 导入导出 / 工程文件 / 多图纸 / 自动备份 / 底图见 js/app-project.js（阶段 2 抽出）
const { handleImport, loadGraph, openNeighborImport, monitorCredOf, trustedFpOf, rememberTrustedFp,
  openProjectDiff, openAutoBackup, setupAutoBackup, sheetStash, allSheetNodes, refreshSheets,
  switchSheet, addSheet, renameSheet, removeSheet, exportCSV, exportXlsx, exportInventory,
  exportInteractiveHtml, exportVisio, exportPdf, copyImageToClipboard, openImageExport,
  currentComplianceRules, saveProject, loadProject, openBackupManager, newGraph, applyUnderlay,
  openUnderlayPanel } = TopoApp.features.project;
// 画布编辑 / 模板 / 对齐 / 区域 / 剪贴板 / 模式 / 显示 / 大屏 / 故障模拟见 js/app-edit.js（阶段 2 抽出）
const { openTemplatePicker, openAlign, openRename, openCustomFields, addTextAt, editText, deleteText,
  addRegionAt, editRegion, copySelection, pasteClipboard, selectAllNodes, nudgeSelection,
  abortNudgeMerge, deleteSelection, batchEditNodes, batchEditLinks, batchLinkAgg, setMode,
  handleModeClick, setHint, toggleLabels, toggleHideTerminals, toggleSubnets, setPlanView, togglePlan,
  openDashboard, toggleLinkDown, clearDownLinks, clearPathHl, editNode, deleteNode, addNodeAt,
  editLink, deleteLink, fallbackCopy } = TopoApp.features.edit;
// 接口总表 / 网段 / 路径 / 单点故障 / 拓扑校验见 js/app-analysis.js（阶段 2 抽出）
const { openIfTable, focusNodeIds, openSubnetAnalysis, openPathAnalysis, openSpofAnalysis,
  openImpactAnalysis, runValidation } = TopoApp.features.analysis;
// 自动布局 / 布局预设 / IP 规划 / 批量改段 / 子网计算见 js/app-ip-tools.js（阶段 2 抽出）
const { autoLayout, viewCenter, applyLayoutPreset, openIpPlan, openIpRenumber,
  openSubnetCalc, exportReport } = TopoApp.features.ipTools;
// 过渡桥：仍留在本文件的公共函数注册给已抽出模块（阶段 1，随抽离逐步缩减）
Object.assign(TopoApp.fns, {
  loadMonitorCfg, syncMonitorStatus, protoWatchStart,
  openWebShell, openDeviceWeb,
  getCredCache,
  bindCredPicker, credPickerHtml, hydrateCredPickers,
  bindCredPool, credOptionsHtml, credPoolHtml,
  loadCreds, setLayoutCancel, getLayoutCancel
});
let layoutCancel = false;
/** 供已抽出模块取消进行中的自动布局（layoutCancel 是可变原始值，不能按引用捕获） */
function setLayoutCancel(v) { layoutCancel = !!v; }
function getLayoutCancel() { return layoutCancel; }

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
// 共享引用：供后续抽出的功能模块访问同一个渲染器实例
TopoApp.core.renderer = renderer;
// 显示开关初始状态
renderer.showLabels = state.showLabels;
renderer.hideTerminals = state.hideTerminals;
renderer.showSubnets = state.showSubnets;
renderer.subnetNames = state.subnetNames;
renderer.planView = state.planView;
setupAutoBackup(); // 自动备份（若有配置）
loadCreds();       // 预热统一凭据库清单（各采集/下发面板首帧即可列出档案；失败静默，面板回落手工输入）

/* ================= 选中 ================= */
// 已抽出到 js/app-selection.js（阶段 1）：select / centerOn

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
// 已抽出到 js/app-history.js（阶段 1），此处仅保留共享引用说明

// 已抽出到 js/app-project.js（阶段 2）：导入


// 已抽出到 js/app-project.js（阶段 2）：从邻居表导入 / 凭据匹配


/* ================= 统一凭据库（监控 ▾ 服务与凭据 ▸ 凭据库…） =================
 * 设备访问凭据集中在一处维护，各采集/下发面板改为「优先选档案、必要时手填」。
 * 机密语义：选中档案时只把 id（credId）交给主进程解析，口令明文不回渲染层；手填账号仍是渲染层内存态。
 * credCache 只缓存清单元数据（hasPassword / hasKey 布尔，不含任何机密），增删改后 loadCreds(true) 刷新。 */
let credCache = null;
/** 供已抽出模块在调用时读取最新缓存（credCache 会被 loadCreds 整体替换，不能按引用捕获） */
function getCredCache() { return credCache; }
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

// 已抽出到 js/app-config-ops.js（阶段 2）：配置变更易变行忽略规则


// 已抽出到 js/app-proto.js（阶段 2）：openMacTrace（MAC/ARP 终端定位）


// 已抽出到 js/app-monitor-core.js（阶段 2）：告警自动取证



// 已抽出到 js/app-analysis.js（阶段 2）：接口总表


// 已抽出到 js/app-analysis.js（阶段 2）：网段分析


// 已抽出到 js/app-ip-tools.js（阶段 2）：自动布局 / 布局预设 / IP 规划 / 批量改段 / 子网计算




/* ================= 弹窗 ================= */

// 已抽出到 js/app-ui.js（阶段 1）：下拉菜单 / 弹窗 / toast / 确认框 / 右键菜单 / 悬停提示


/* ================= 选中详情卡片 ================= */
// 已抽出到 js/app-selection.js（阶段 1）：renderSelCard（选中详情卡片）

/* ================= 面板 ================= */
// 已抽出到 js/app-panel.js（阶段 1）：refreshAll / updateStats / refreshPanel / updateLegend


/* ================= 持久化（刷新自动恢复） ================= */
// 已抽出到 js/app-persist.js（阶段 1）：saveView / saveGraph / normView / restoreGraph


/* ================= 主题 ================= */
// 已抽出到 js/app-theme.js（阶段 1）：setPanelOff / togglePanel / initResponsivePanel / applyTheme / toggleTheme / applyUiZoom / setUiZoom


// 已抽出到 js/app-misc.js（阶段 2）：openTypeManager（设备类型管理）


// 已抽出到 js/app-misc.js（阶段 2）：openHelp / openAbout


// 已抽出到 js/app-misc.js（阶段 2）：runUpdateCheck / openReleasePage / showUpdateDialog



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

// 已抽出到 js/app-monitor-core.js（阶段 2）：设备静默监控 / 监控配置 / 批量监控


/* ================= 二层拓扑推断（SNMP BRIDGE-MIB） =================
 * 覆盖不开 LLDP/CDP 的设备：读各交换机的网桥转发表（dot1dTpFdbTable + dot1dBasePortIfIndex），
 * 按「同一批 MAC 只出在这一对端口上」反推链路；桥地址命中给最强证据。推断判据与解析都在
 * js/l2-topo.js 的纯函数里（单测覆盖）；采集走 diag:snmp-walk（v2c/v3 都支持）。
 * 推断链路合并进拓扑时带 inferred 标记：画布上虚线显示并与实测链路区分（不会冒充实测结果）。 */
const L2 = globalThis.TopoL2;   // 二层推断纯逻辑（js/l2-topo.js，双形态导出）

// 已抽出到 js/app-project.js（阶段 2）：机房平面图底图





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

// 已抽出到 js/app-ai.js（阶段 2）：AI 解析 / 设置 / 巡检日报 / 历史记录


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
