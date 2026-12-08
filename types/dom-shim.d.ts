/* 渲染层过渡期 DOM 类型垫片（仅开发期类型检查，不参与运行时）
 *
 * 现状：大量代码经 TopoApp.core.$ / element.querySelector 取得 Element 后直接访问
 * value / checked / onclick 等属性——这在浏览器里成立，但 lib.dom 的 Element 没有这些成员。
 * 第一阶段先集中补成可选成员，避免在几十个 app 模块里散落 any 断言；
 * 后续按模块收紧时，可逐步删除本文件中的条目。
 */
interface Element {
  value?: any;
  checked?: any;
  files?: any;
  onclick?: any;
  onchange?: any;
  oninput?: any;
  dataset?: any;
  style?: any;
  disabled?: any;
  hidden?: any;
  title?: any;
  placeholder?: any;
  selectedIndex?: any;
  options?: any;
  selectedOptions?: any;
  min?: any;
  max?: any;
  offsetTop?: number;
  offsetHeight?: number;
  /** 动态挂载的内部缓存（如表格列宽、注入内容） */
  _h?: any;
  _prevFocus?: any;
  click?(): void;
  focus?(): void;
  select?(): void;
}

interface EventTarget {
  classList?: DOMTokenList;
  closest?(sel: string): Element | null;
  tagName?: string;
  type?: string;
  value?: any;
  checked?: any;
  dataset?: any;
  removeAttribute?(name: string): void;
}

interface Event {
  key?: string;
  keyCode?: number;
  isComposing?: boolean;
}

interface Node {
  _prevFocus?: any;
}

interface Function {
  _t?: any;
  _dt?: any;
  _quotaWarned?: any;
  _busy?: any;
  _dirty?: any;
  _timer?: any;
  _last?: any;
  _seq?: any;
}

interface Navigator {
  serial?: any;
}

interface Window {
  webkitAudioContext?: any;
  topoConfigBackup?: any;
  topoDeploy?: any;
  topoProto?: any;
  /** 协议邻居视图的临时缓存（app-proto.js） */
  __protoView?: any;
}

declare var XLSX: any;
declare var Terminal: any;
declare var FitAddon: any;
declare var SearchAddon: any;
