// @ts-check
/* ============================================================
 * NetTopo app-persist.js —— 本地持久化与刷新恢复
 * 阶段 1 从 app.js 抽出；依赖 app-core.js 的共享状态与晚绑定桥。
 * ============================================================ */
(function () {
'use strict';
const { U, state } = TopoApp.core;
// 仍留在 app.js 的公共函数：晚绑定，调用时再解析（见 app-core.js 的 late 代理）
const { sheetStash, toast, refreshSheets, applyUnderlay, updateUndoBtns, refreshAll,
        loadLinkTasks, loadMonitorCfg, syncMonitorStatus, reconcileMonitors,
        reconcileLinkMon, protoWatchStart } = TopoApp.late;

const GRAPH_KEY = 'nettopo.graph';
const VIEW_KEY = 'nettopo.view';
/* 本次会话是否「恢复了损坏的本地图」：恢复失败后画布是空的，若照常自动落盘，
 * 第一次编辑/关窗 flush 就会用空图覆盖掉那份虽然解析失败、但可能仍可人工抢救的原始数据。
 * 置位后：空图状态下 saveGraph.flush 直接跳过，直到用户真正画了东西（state 非空）才恢复落盘。 */
let restoreFailed = false;
/** 把无法解析的原始数据另存一份（配额不足时静默失败——原键在覆盖被拦住的情况下仍在） */
function quarantineRaw(raw) {
  try {
    const key = GRAPH_KEY + '.corrupt.' + Date.now();
    localStorage.setItem(key, raw);
    return key;
  } catch (e) { return ''; }
}

/** 视图（pan/zoom）单独轻量持久化：平移/缩放高频发生，若随 saveGraph 落盘，
 *  每次手势结束都要把整图（大规模时 MB 级）重新序列化——独立键只写几十字节。
 *  恢复时（restoreGraph）ts 较新者胜；图数据落盘时也会带上当时的 pan/zoom 作旧版兼容 */
function saveView() {
  const renderer = TopoApp.core.renderer;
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
  const renderer = TopoApp.core.renderer;
  if (saveGraph._dt) { clearTimeout(saveGraph._dt); saveGraph._dt = null; }
  // 恢复失败后的空画布不得覆盖原始数据（见 restoreFailed 注释）
  if (restoreFailed && !TopoApp.core.hasProjectContent()) return;
  try {
    sheetStash(); // 多页数据保持最新
    localStorage.setItem(GRAPH_KEY, JSON.stringify({
      nodes: state.nodes,
      links: state.links,
      texts: state.texts,
      regions: state.regions,
      // 底图必须落盘：单图纸工程没有 sheets，缺这一项刷新后底图就永久消失；
      // 多图纸工程活动页的底图在 sheets[sheetIdx].underlay（restoreGraph 优先取它），
      // 顶层再存一份会让单张 6MB 底图序列化两遍、白白撑爆 localStorage 配额
      // 「调整底图」是临时编辑态：落盘前强制关闭，刷新/重开工程后底图不再吃画布指针事件
      underlay: (state.sheets && state.sheets.length) ? null
        : (state.underlay ? Object.assign({}, state.underlay, { adjust: false }) : null),
      pan: renderer.pan,
      zoom: renderer.zoom,
      // 活动页在 sheets 里的 nodes/links/texts/regions 用占位数组：顶层已是同一份数据的本体，
      // 原样写入会把整页数据序列化两遍（千节点级多页工程单次落盘多出约一倍字节）；
      // restoreGraph 恢复时会把顶层活动数据回填到活动页（act.nodes = state.nodes），语义等价
      sheets: state.sheets.map((sp, i) => {
        const out = i === state.sheetIdx
          ? Object.assign({}, sp, { nodes: [], links: [], texts: [], regions: [] })
          : Object.assign({}, sp);
        if (out.underlay) out.underlay = Object.assign({}, out.underlay, { adjust: false });
        return out;
      }),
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
    restoreFailed = false;            // 已经用真实数据成功落盘：损坏保护的使命结束（用户明确编辑后才会有这一步）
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
  const renderer = TopoApp.core.renderer;
  try {
    const raw = localStorage.getItem(GRAPH_KEY);
    if (!raw) return false;
    let d;
    try {
      d = JSON.parse(raw);
      // 零设备仍可包含文字、区域、底图和命名页。仅拒绝无法识别的结构。
      if (!d || (!Array.isArray(d.nodes) && !Array.isArray(d.sheets))) throw new Error('缺少图纸数据');
    }
    catch (e) {
      // 解析失败（旧版本结构/外部改坏/写入被截断）：绝不能让后续自动保存用空图覆盖原数据
      restoreFailed = true;
      const key = quarantineRaw(raw);
      try {
        toast('本地缓存的拓扑数据已损坏，已暂停自动保存以免覆盖' + (key ? '（原始数据另存为 ' + key + '）' : '（原始数据仍在本地存储中）') + '；请用「保存工程」导出文件备份');
      } catch (e2) { /* 提示失败不影响保护逻辑 */ }
      return false;
    }
    // 视图合并：nettopo.view 是平移/缩放的轻量独立键（saveView），比图数据新则以它为准
    try {
      const v = JSON.parse(localStorage.getItem(VIEW_KEY) || 'null');
      const vz = Number(v && v.zoom);
      if (v && v.pan && Number.isFinite(vz) && vz > 0 && Number.isFinite(Number(v.pan.x)) && Number.isFinite(Number(v.pan.y))
        && (!d.ts || Number(v.ts) >= d.ts)) { d.pan = v.pan; d.zoom = vz; }
    } catch (e) { /* 视图键损坏则用图数据自带的 pan/zoom */ }
    // 兼容仅有图纸数组的旧缓存，避免顶层缺失时覆盖活动页。
    if (!Array.isArray(d.nodes)) {
      const active = d.sheets[Number(d.sheetIdx) || 0] || d.sheets[0];
      if (!active || !Array.isArray(active.nodes)) throw new Error('活动图纸数据无效');
      for (const key of ['nodes', 'links', 'texts', 'regions']) d[key] = active[key];
    }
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
      if (act) {
        act.nodes = state.nodes; act.links = state.links; act.texts = state.texts;
        act.regions = state.regions;
        // 底图取活动页那一份（多图纸各页独立；写回活动页与 switchSheet 同口径）
        // 「调整底图」是临时编辑态：落盘/恢复时一律关闭，否则刷新后底图继续吃画布指针事件
        state.underlay = U.sanitizeUnderlay(act.underlay);
        if (state.underlay) state.underlay.adjust = false;
        act.underlay = state.underlay;
      }
      refreshSheets(); // 页签栏须随 sheets 重建：启动序列的 refreshSheets 先于 restoreGraph 执行，此刻 sheets 仍为空——不补则刷新后页签栏隐藏、他页不可达（与 applyProjectData 同口径）
    } else {
      state.underlay = U.sanitizeUnderlay(d.underlay);   // 单图纸：取顶层（saveGraph 已写入）
      if (state.underlay) state.underlay.adjust = false; // 调整模式不跨会话保留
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
    const initialCfg = state.monitorCfg;
    loadMonitorCfg().then((saved) => {
      if (state.monitorCfg === initialCfg && saved && typeof saved === 'object' && Object.keys(saved).length) state.monitorCfg = saved;
      syncMonitorStatus();  // 对齐主进程监控运行状态
      reconcileMonitors(); // 自启动已启用的监控
      reconcileLinkMon();  // 自启动链路连通性监测（任务持久化在 localStorage，不含凭据）
      protoWatchStart();   // 自启动三层邻居持续监控（配置持久化在 localStorage，凭据按 credId 现解析）
    }).catch(() => { syncMonitorStatus(); reconcileMonitors(); reconcileLinkMon(); protoWatchStart(); });
    return true;
  } catch (e) {
    // 清洗/恢复中途异常：同样按「恢复失败」处理，避免空图覆盖（数据可能只是部分不可用）
    restoreFailed = true;
    try { toast('恢复本地拓扑时出错，已暂停自动保存以免覆盖原始数据：' + String((e && e.message) || e)); } catch (e2) { /* ignore */ }
    return false;
  }
}

TopoApp.features.persist = { saveView, saveGraph, normView, restoreGraph, isRestoreFailed: () => restoreFailed };
// 同时登记到晚绑定公共表：供其他已抽出模块（app-history / app-selection 等）调用
Object.assign(TopoApp.fns, { saveView, saveGraph, normView, restoreGraph });
})();
