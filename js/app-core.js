// @ts-check
/* ============================================================
 * NetTopo app-core.js —— 应用核心基础设施
 * 仅存放全局别名、localStorage 兜底、全局状态与跨模块命名空间，
 * 不含业务逻辑。必须早于 app.js 加载。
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
  // minutes 必须与保存路径同样夹取：该键被手改/迁移成 "0" 或 "abc" 时，Number() 得到 0/NaN，
  // setInterval 会按 0ms 连续触发，每个 tick 对全图做 JSON.stringify——大工程持续卡顿。
  autoBackup: { on: lsGet('nettopo.autoBackup', '0') === '1', minutes: Math.min(120, Math.max(1, Number(lsGet('nettopo.autoBackupMin', '10')) || 10)), keep: Math.min(200, Math.max(1, Number(lsGet('nettopo.autoBackupKeep', '30') || 30) || 30)) },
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

/* 多图纸各自的撤销/重做栈（sheetIdx -> {undo,redo}），由 app.js 与抽出模块共享 */
const sheetUndoStore = new Map();

// 图纸本身（含空白命名页）也是工程内容。当前页的数组可能尚未写回 sheets。
function hasPageContent() {
  return !!(state.nodes.length || state.links.length || state.texts.length || state.regions.length || state.underlay);
}
function hasProjectContent() {
  return !!state.sheets.length || hasPageContent();
}
function pageDownLinks() {
  if (!state.downLinks.size) return [];
  return state.links.filter(l => state.downLinks.has(l.id)).map(l => l.id);
}

/* 功能域注册表：各功能模块经 defineFeature 显式导出，重名立即抛错（防静默覆盖） */
const features = {};
function defineFeature(name, api) {
  if (typeof name !== 'string' || !/^[A-Za-z_$][A-Za-z0-9_$]*$/.test(name)) {
    throw new Error('TopoApp.defineFeature 非法域名: ' + String(name));
  }
  if (Object.prototype.hasOwnProperty.call(features, name)) {
    throw new Error('TopoApp.features.' + name + ' 重复注册');
  }
  features[name] = Object.freeze(api && typeof api === 'object' ? api : {});
  return features[name];
}

/* 跨模块命名空间：
 * - core：别名、状态、renderer 等共享引用
 * - fns：留在 app.js 的公共函数注册表（阶段 1 起逐步迁出）
 * - features：各功能模块公开 API（新模块经 defineFeature 注册）
 * - late：晚绑定代理，模块内解构后仍按调用时解析，避免加载顺序依赖 */
globalThis.TopoApp = {
  core: { U, M, Layout, $, $$, T, lsGet, lsSet, state, sheetUndoStore, hasPageContent, hasProjectContent, pageDownLinks, renderer: null },
  fns: {},
  features,
  defineFeature,
  late: new Proxy({}, {
    get(target, key) {
      return function () {
        const fn = (/** @type {any} */ (globalThis.TopoApp.fns))[key];
        if (typeof fn !== 'function') throw new Error('TopoApp.fns.' + String(key) + ' 未注册');
        return fn.apply(null, arguments);
      };
    }
  })
};
})();
