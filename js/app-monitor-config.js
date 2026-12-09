// @ts-check
/* ============================================================
 * NetTopo app-monitor-config.js —— 监控配置功能域聚合入口
 * 阶段 4 拆分：配置核心见 app-monitor-cfg-base.js；单设备/批量弹窗见 app-monitor-dialogs.js。
 * 对外保持原 features.monitorCfg 的完整 API（含共享常量）不变。
 * ============================================================ */
(function () {
'use strict';
TopoApp.features.monitorCfg = Object.assign({}, TopoApp.features.monitorCfgBase, TopoApp.features.monitorDialogs);
Object.assign(TopoApp.fns, TopoApp.features.monitorCfg);
})();
