// @ts-check
/* ============================================================
 * NetTopo app-project.js —— 工程功能域聚合入口
 * 阶段 4 拆分：导入/导出见 app-project-io.js；工程文件/备份/图纸见 app-project-core.js；底图见 app-project-underlay.js。
 * 对外保持原 features.project 的完整 API 不变。
 * ============================================================ */
(function () {
'use strict';
const { handleImport, loadGraph, openNeighborImport, monitorCredOf, fpKeyOf, trustedFpOf, rememberTrustedFp,
        exportCSV, exportXlsx, exportInventory, exportInteractiveHtml, exportVisio, exportCanvasScale,
        exportCanvasTooLarge, exportPdf, exportPdfTiled, renderTopologyPng, exportImage, copyImageToClipboard,
        openImageExport } = TopoApp.features.projectIO;
const { openProjectDiff, openAutoBackup, setupAutoBackup, sheetStash, allSheetNodes, refreshSheets, switchSheet,
        addSheet, renameSheet, removeSheet, monitorCfgSnapshot, restoreNum, restoreMonitorCfgFromProject,
        currentComplianceRules, buildProjectData, saveProject, askProjectPassword, parseProjectText, applyProjectData,
        assertProjectSize, loadProject, fmtBackupTime, fmtBackupSize, backupNow, openBackupManager,
        newGraph } = TopoApp.features.projectCore;
const { contentBox, applyUnderlay, openUnderlayPanel } = TopoApp.features.projectUnderlay;

TopoApp.features.project = { handleImport, loadGraph, openNeighborImport, monitorCredOf, fpKeyOf, trustedFpOf, rememberTrustedFp, openProjectDiff, openAutoBackup, setupAutoBackup, sheetStash, allSheetNodes, refreshSheets, switchSheet, addSheet, renameSheet, removeSheet, exportCSV, exportXlsx, exportInventory, exportInteractiveHtml, exportVisio, exportCanvasScale, exportCanvasTooLarge, exportPdf, exportPdfTiled, renderTopologyPng, exportImage, copyImageToClipboard, openImageExport, monitorCfgSnapshot, restoreNum, restoreMonitorCfgFromProject, currentComplianceRules, buildProjectData, saveProject, askProjectPassword, parseProjectText, applyProjectData, assertProjectSize, loadProject, fmtBackupTime, fmtBackupSize, backupNow, openBackupManager, newGraph, contentBox, applyUnderlay, openUnderlayPanel };
Object.assign(TopoApp.fns, TopoApp.features.project);
})();
