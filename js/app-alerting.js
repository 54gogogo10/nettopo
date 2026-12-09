// @ts-check
/* ============================================================
 * NetTopo app-alerting.js —— 告警与链路监测功能域聚合入口
 * 阶段 2 从 app.js 抽出；依赖 app-core.js 的共享状态与晚绑定桥。
 * ============================================================ */
(function () {
'use strict';
const { U, $, state } = TopoApp.core;
// 仍留在 app.js 的公共函数：晚绑定，调用时再解析（见 app-core.js 的 late 代理）
const { monitorKey, normalizeMonitorHosts, monitorBridge, confirmBox, trustedFpOf, toast } = TopoApp.late;

TopoApp.features.alerting = Object.assign({}, TopoApp.features.alertDeps, TopoApp.features.alertSound,
  TopoApp.features.alertWebhook, TopoApp.features.alertLinkCore, TopoApp.features.alertLinkUI);
// 保持原 alerting 域对外键不变：链路核心的内部常量不进入聚合导出
delete TopoApp.features.alerting.LP;
delete TopoApp.features.alerting.LINK_TASKS_KEY;
delete TopoApp.features.alerting.LINK_STATE_CN;
Object.assign(TopoApp.fns, TopoApp.features.alerting);
})();
