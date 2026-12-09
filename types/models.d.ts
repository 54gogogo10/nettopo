/* NetTopo 数据模型类型声明（仅开发期 JSDoc/tsc 使用，不参与运行时）
 *
 * 命名与 js/model.js 的清洗结果保持一致；字段均为可选，便于渐进纳入 @ts-check。
 */

/** 拓扑设备节点（sanitizeGraph 后的形状） */
interface TopoNode {
  id: string;
  name: string;
  type?: string;
  x?: number;
  y?: number;
  w?: number;
  h?: number;
  sized?: boolean;
  mgmt?: string;
  mgmts?: string[];
  note?: string;
  icon?: string;
  vendor?: string;
  model?: string;
  version?: string;
  web?: string;
  plan?: boolean;
  vlans?: TopoVlanIf[];
  fields?: Record<string, string>;
  [key: string]: any;
}

/** 设备上的三层 VLAN 接口 */
interface TopoVlanIf {
  id?: string;
  ip?: string;
  mask?: number;
  vlan?: string;
}

/** 拓扑链路（含两端接口/IP/带宽/聚合组） */
interface TopoLink {
  id: string;
  a: string;
  b: string;
  aIf?: string;
  bIf?: string;
  aIp?: string;
  bIp?: string;
  aMask?: number;
  bMask?: number;
  aL2?: boolean;
  bL2?: boolean;
  aVlan?: string;
  bVlan?: string;
  aVlanMode?: string;
  bVlanMode?: string;
  bw?: number | string;
  note?: string;
  agg?: string;
  inferred?: boolean;
  down?: boolean;
  [key: string]: any;
}

/** 画布文本框 */
interface TopoText {
  id: string;
  x: number;
  y: number;
  w?: number;
  h?: number;
  text: string;
  font?: string;
  size?: number;
  color?: string;
  bg?: string;
  bold?: boolean;
  italic?: boolean;
  align?: string;
}

/** 区域分组容器 */
interface TopoRegion {
  id: string;
  name: string;
  x: number;
  y: number;
  w: number;
  h: number;
  color?: string;
}

/** 机房平面图底图 */
interface TopoUnderlay {
  url: string;
  x: number;
  y: number;
  w: number;
  h: number;
  opacity?: number;
  hidden?: boolean;
  locked?: boolean;
}

/** 一张图纸（多图纸工程） */
interface TopoSheet {
  id: string;
  name: string;
  nodes: TopoNode[];
  links: TopoLink[];
  texts?: TopoText[];
  regions?: TopoRegion[];
  pan?: { x: number; y: number };
  zoom?: number;
  underlay?: TopoUnderlay | null;
}

/** 主应用共享状态（app-core.js） */
interface TopoState {
  nodes: TopoNode[];
  links: TopoLink[];
  texts: TopoText[];
  regions: TopoRegion[];
  sheets: TopoSheet[];
  sheetIdx: number;
  sel: { kind: string | null; id: string | null };
  monitorCfg: Record<string, MonitorDeviceConfig>;
  monitorStatus: Record<string, any>;
  [key: string]: any;
}

/** 设备监控：单个管理口的配置 */
interface MonitorHostConfig {
  host: string;
  protocol?: string;
  port?: number;
  username?: string;
  password?: string;
  credId?: string;
  commands?: string[];
  onConnect?: string[];
  readOnly?: boolean;
  probeOnly?: boolean;
  [key: string]: unknown;
}

/** 设备监控配置 */
interface MonitorDeviceConfig {
  hosts: MonitorHostConfig[];
  intervalSec?: number;
  enabled?: boolean;
  [key: string]: unknown;
}

/** 监控事件（事件时间线） */
interface MonitorEvent {
  ts: number;
  deviceId?: string;
  device?: string;
  host?: string;
  level?: string;
  type?: string;
  text?: string;
  ack?: boolean;
  ackNote?: string;
  [key: string]: unknown;
}
