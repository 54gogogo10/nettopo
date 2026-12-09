// @ts-check
/* ============================================================
 * NetTopo app-reports.js —— 报表功能域聚合入口
 * 阶段 4 从 app-reports.js 拆出；依赖 app-core.js 的共享状态与晚绑定桥。
 * ============================================================ */
(function () {
'use strict';
const { U, $, T, state } = TopoApp.core;
// 仍留在 app.js 的公共函数：晚绑定，调用时再解析（见 app-core.js 的 late 代理）
const { toast, confirmBox, autoEvidenceEnabled, setAutoEvidence, focusNodeIds, monitorCredOf,
        normalizeMonitorHosts, openConfigBackups, openLinkMonitor, openMonitorConfig } = TopoApp.late;

const { slaFmtPct, slaFmtDur, slaRowsForExport, buildSlaHtml, openSlaReport } = TopoApp.features.reportSla;
const { openInspectionReport, openWorkbench } = TopoApp.features.reportOps;
const { openPlanCheck, openPortLedger } = TopoApp.features.reportPlan;
const { openEvidenceCenter, openCapacityReport } = TopoApp.features.reportEvidence;

TopoApp.features.reports = { slaFmtPct, slaFmtDur, slaRowsForExport, buildSlaHtml, openInspectionReport,
  openWorkbench, openPlanCheck, openPortLedger, openEvidenceCenter, openCapacityReport, openSlaReport };
Object.assign(TopoApp.fns, TopoApp.features.reports);
})();
