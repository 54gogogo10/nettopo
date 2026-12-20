// @ts-check
/* ============================================================
 * NetTopo app-history.js —— 撤销 / 重做
 * 阶段 1 从 app.js 抽出；依赖 app-core.js 的共享状态与晚绑定桥。
 * ============================================================ */
(function () {
'use strict';
const { U, $, state, sheetUndoStore } = TopoApp.core;
// 仍留在 app.js 的公共函数：晚绑定，调用时再解析（见 app-core.js 的 late 代理）
const { sheetStash, refreshSheets, applyUnderlay, refreshAll, updateLegend,
        renderSelCard, saveMonitorCfg, reconcileMonitors, saveGraph, abortNudgeMerge } = TopoApp.late;

function snapshot() {
  return {
    nodes: U.clone(state.nodes), links: U.clone(state.links), texts: U.clone(state.texts),
    regions: U.clone(state.regions),
    downLinks: TopoApp.core.pageDownLinks(), subnetNames: Object.assign({}, state.subnetNames),
    sheetIdx: state.sheetIdx
  };
}
function restore(s) {
  const renderer = TopoApp.core.renderer;
  // 跨页撤销：必须先把「当前页」数据写回 sheets 再整体替换活动数据——顺序反了的话
  // sheetStash 会把他页快照写进当前页（两页数据同化，当前页原内容丢失）
  if (s.sheetIdx != null && s.sheetIdx !== state.sheetIdx && state.sheets[state.sheetIdx]) {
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
  // 撤销只替换目标页的故障集合，须在替换 links 前清除本页现存链路。
  if (Array.isArray(s.downLinks)) {
    for (const l of state.links) state.downLinks.delete(l.id);
    for (const id of s.downLinks) state.downLinks.add(id);
    renderer.setDownLinks(state.downLinks);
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
  // 先提交尚在合并的方向键移动，防止它在删除等后续操作之后入栈。
  if (state._nudgePre) abortNudgeMerge();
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

TopoApp.features.history = { snapshot, restore, pushUndo, undo, redo, updateUndoBtns };
// 同时登记到晚绑定公共表：供其他已抽出模块（如 app-selection 的选中卡片）调用
Object.assign(TopoApp.fns, { snapshot, restore, pushUndo, undo, redo, updateUndoBtns });
})();
