/* NetTopo 全局对象声明（仅开发期 JSDoc/tsc 使用，不参与运行时）
 *
 * 渲染层没有 ES modules，模块间靠 globalThis 上的命名空间通信；这里只声明
 * 形状，便于逐文件 // @ts-check 时获得补全与错误提示。
 */

/** 纯工具命名空间（js/util*.js） */
declare var TopoUtil: Record<string, any>;
/** 数据模型命名空间（js/model.js） */
declare var TopoModel: Record<string, any>;
/** 布局命名空间（js/layout.js） */
declare var TopoLayout: Record<string, any>;
/** 界面语言层（js/i18n.js）；浏览器/Node 测试中均可能存在 */
declare var TopoI18n: {
  t(key: string, ...args: any[]): string;
  setLang(lang: string): string;
  getLang(): string;
  exportPack(): any;
  importPack(pack: any, mode?: string): any;
  clearPack(): any;
  [key: string]: any;
} | undefined;
/** PDF 导出（js/pdf.js，双形态） */
declare var TopoPdf: Record<string, any>;
/** Visio 导出（js/vsdx.js，双形态） */
declare var TopoVsdx: Record<string, any>;
/** 二层拓扑推断（js/l2-topo.js，双形态） */
declare var TopoL2: Record<string, any>;
/** 端口台账（js/port-ledger.js，双形态） */
declare var TopoPortLedger: Record<string, any>;
/** 告警等级与提示音（js/alert-level.js，双形态） */
declare var TopoAlertLevel: Record<string, any>;
/** 端到端链路监测（js/link-path.js，双形态） */
declare var TopoLinkPath: Record<string, any>;
/** 画布渲染器构造器（js/render.js，class Renderer） */
declare var TopoRender: any;

interface TopoAppCore {
  U: typeof TopoUtil;
  M: typeof TopoModel;
  Layout: typeof TopoLayout;
  $: (sel: string, el?: ParentNode) => any;
  $$: (sel: string, el?: ParentNode) => any[];
  T: (key: string) => string;
  lsGet: (key: string, def?: string) => string | null;
  lsSet: (key: string, val: string) => void;
  state: TopoState;
  sheetUndoStore: Map<number, { undo: any[]; redo: any[] }>;
  hasPageContent(): boolean;
  hasProjectContent(): boolean;
  pageDownLinks(): string[];
  renderer: any;
  [key: string]: any;
}

interface TopoAppNamespace {
  core: TopoAppCore;
  /** 启动入口注册的公共函数（历史形态，逐步迁移到 features） */
  fns: Record<string, (...args: any[]) => any>;
  /** 各功能模块公开 API：features.<域> */
  features: Record<string, any>;
  /** 晚绑定代理：调用时解析 fns 中的函数 */
  late: Record<string, (...args: any[]) => any>;
  /** 显式注册功能域：重名抛错并冻结 API 对象 */
  defineFeature<T extends object>(name: string, api?: T): Readonly<T>;
}

declare var TopoApp: TopoAppNamespace;

interface Window {
  topoShell?: any;
  topoWeb?: any;
  topoUI?: any;
  topoBackup?: any;
  topoMonitor?: any;
  topoCapacity?: any;
  topoEvidence?: any;
  topoLink?: any;
  topoDiag?: any;
  topoCred?: any;
  topoSecure?: any;
  topoNetSvc?: any;
  topoUpdate?: any;
  topoAI?: any;
}
