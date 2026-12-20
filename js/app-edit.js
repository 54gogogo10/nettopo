// @ts-check
/* ============================================================
 * NetTopo app-edit.js —— 剪贴板/批量操作、模式与显示、故障模拟与功能域聚合
 * 阶段 4 从 app-edit.js 拆出；依赖 app-core.js 的共享状态与晚绑定桥。
 * ============================================================ */
(function () {
'use strict';
const { U, $, $$, T, state, lsSet } = TopoApp.core;
// 仍留在 app.js 的公共函数：晚绑定，调用时再解析（见 app-core.js 的 late 代理）
const { toast, confirmBox, openModal, pushUndo, snapshot, select, refreshAll, refreshPanel,
        renderSelCard, saveGraph, updateLegend, saveMonitorCfg, stopMonitorForNode, switchSheet,
        viewCenter, cfgVendorOptionList, alertLevelRank } = TopoApp.late;

const { openTemplatePicker, addTemplateDevice, fallbackCopy, openAlign, showProjectDiff, openRename,
        customFieldInputs, collectCustomFields, openCustomFields } = TopoApp.features.editTools;
const { addNodeAt, addTextAt, editText, deleteText, addRegionAt, editRegion, editNode, deleteNode,
        addLinkBetween, editLink, openLinkDialog, deleteLink } = TopoApp.features.editNodes;

/* ================= 复制 / 粘贴 / 全选 / 方向键微调 ================= */
let _topoCopyBuf = null; // 内部剪贴板：{nodes, links}（选中节点深拷贝 + 两端均在选中的内部连线）
function copySelection() {
  const renderer = TopoApp.core.renderer;
  const ids = renderer.selectedNodes();
  if (!ids.length) { toast('请先选中要复制的设备（可多选）'); return; }
  const idSet = new Set(ids);
  const nodes = state.nodes.filter(n => idSet.has(n.id)).map(n => U.clone(n));
  const links = state.links.filter(l => idSet.has(l.a) && idSet.has(l.b)).map(l => U.clone(l));
  _topoCopyBuf = { nodes, links };
  toast('已复制 ' + nodes.length + ' 台设备' + (links.length ? '（含 ' + links.length + ' 条内部连线）' : '') + '，Ctrl+V 粘贴');
}
function pasteClipboard() {
  const renderer = TopoApp.core.renderer;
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
  const renderer = TopoApp.core.renderer;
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
  const renderer = TopoApp.core.renderer;
  const ids = renderer.selectedNodes();
  if (!ids.length) return;
  const dx = key === 'ArrowLeft' ? -step : key === 'ArrowRight' ? step : 0;
  const dy = key === 'ArrowUp' ? -step : key === 'ArrowDown' ? step : 0;
  const now = Date.now();
  if (now - (state._nudgeAt || 0) > 800) abortNudgeMerge();
  if (!state._nudgePre) state._nudgePre = snapshot();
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
function abortNudgeMerge(discard = false) {
  clearTimeout(state._nudgeT);
  state._nudgeT = null;
  const pre = state._nudgePre;
  state._nudgePre = null;
  if (!discard && pre && pre.sheetIdx === state.sheetIdx) pushUndo(pre);
}

function deleteSelection() {
  const renderer = TopoApp.core.renderer;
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
  const renderer = TopoApp.core.renderer;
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
  const renderer = TopoApp.core.renderer;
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
  const renderer = TopoApp.core.renderer;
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
  const renderer = TopoApp.core.renderer;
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
  const renderer = TopoApp.core.renderer;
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
  const renderer = TopoApp.core.renderer;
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
  const renderer = TopoApp.core.renderer;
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
  const renderer = TopoApp.core.renderer;
  state.showLabels = !state.showLabels;
  renderer.setShowLabels(state.showLabels);
  lsSet('nettopo.showLabels', state.showLabels ? '1' : '0');
  saveGraph();
  toast(state.showLabels ? '已显示链路标注' : '已隐藏链路标注');
}
/** 隐藏/显示终端设备（pc 类型叶子及其连线）：只作用于画布显示（不可点选/框选/不进适应视图），
 *  数据、面板列表与导出保持完整拓扑。开启时清掉选中中的终端，防 Delete 作用于不可见节点 */
function toggleHideTerminals() {
  const renderer = TopoApp.core.renderer;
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
  const renderer = TopoApp.core.renderer;
  state.showSubnets = !state.showSubnets;
  renderer.setSubnetView(state.showSubnets, state.subnetNames);
  lsSet('nettopo.showSubnets', state.showSubnets ? '1' : '0');
  saveGraph();
  updateLegend();
  toast(state.showSubnets ? '已显示子网分组' : '已隐藏子网分组');
}

/** 规划态视图：all 全部 / plan 仅规划中 / actual 仅现状（不影响工程数据，只影响画布显示） */
function setPlanView(v) {
  const renderer = TopoApp.core.renderer;
  const val = (v === 'plan' || v === 'actual') ? v : 'all';
  state.planView = val;
  renderer.planView = val;
  try { localStorage.setItem('nettopo.planView', val); } catch (e) { /* ignore */ }
  renderer.update();
  toast(val === 'plan' ? '仅显示规划中的设备与链路' : (val === 'actual' ? '仅显示现状设备与链路' : '已显示全部（规划 + 现状）'));
}

/** 标记 / 取消「规划中」：规划态数据随工程保存，规划核对据此列出待核对项 */
function togglePlan(kind, id) {
  const renderer = TopoApp.core.renderer;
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
  const renderer = TopoApp.core.renderer;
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
  const renderer = TopoApp.core.renderer;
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
  const renderer = TopoApp.core.renderer;
  pushUndo(); // 故障标记参与撤销（快照包含 downLinks）
  if (state.downLinks.has(id)) state.downLinks.delete(id); else state.downLinks.add(id);
  renderer.setDownLinks(state.downLinks);
  saveGraph();
  updateLegend();
  const down = state.downLinks.has(id);
  toast(down ? '已标记链路故障（红色虚线，路径分析将绕行）' : '已恢复链路');
}
function clearDownLinks() {
  const renderer = TopoApp.core.renderer;
  const ids = TopoApp.core.pageDownLinks();
  if (!ids.length) { toast('当前没有故障标记'); return; }
  pushUndo(); // 故障标记参与撤销
  for (const id of ids) state.downLinks.delete(id);
  renderer.setDownLinks(state.downLinks);
  saveGraph();
  updateLegend();
  toast('已清除当前页全部故障标记');
}
function clearPathHl() {
  const renderer = TopoApp.core.renderer;
  if (!renderer.pathHl) { toast('当前没有路径高亮'); return; }
  renderer.clearPath();
  toast('已清除路径高亮');
}

TopoApp.features.edit = { openTemplatePicker, addTemplateDevice, openAlign, showProjectDiff, openRename, customFieldInputs, collectCustomFields, openCustomFields, addTextAt, editText, deleteText, addRegionAt, editRegion, copySelection, pasteClipboard, selectAllNodes, nudgeSelection, abortNudgeMerge, deleteSelection, deleteNodes, batchEditNodes, deleteLinks, batchEditLinks, batchLinkAgg, setMode, handleModeClick, setHint, toggleLabels, toggleHideTerminals, toggleSubnets, setPlanView, togglePlan, openDashboard, closeDashboard, toggleLinkDown, clearDownLinks, clearPathHl, editNode, deleteNode, addNodeAt, addLinkBetween, editLink, openLinkDialog, deleteLink, fallbackCopy };
Object.assign(TopoApp.fns, TopoApp.features.edit);
})();
