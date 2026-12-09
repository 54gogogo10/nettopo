// @ts-check
/* ============================================================
 * NetTopo app-wire-monitor.js —— 监控与链路事件的渲染层接线
 * 阶段 5 从 app.js 整体迁出；依赖 app-core.js 与各功能模块的公共 API。
 * ============================================================ */
(function () {
'use strict';
const { U, M, $, $$, T, state, lsGet, lsSet } = TopoApp.core;
const {
  abortNudgeMerge, addLinkBetween, addLinkTasksForAllLinks, addNodeAt, addRegionAt, addSheet,
  addTemplateDevice, addTextAt, aggregateMonitorState, aggregateMonitorText, aiBridge, alertAudioCtx,
  alertLevelList, alertLevelName, alertLevelOf, alertLevelRank, alertRankOf, alertToneText,
  alertTopologySnapshot, allSheetNodes, applyLayoutPreset, applyMonitor, applyProjectData, applyTheme,
  applyUiZoom, applyUnderlay, askProjectPassword, assertProjectSize, autoCollectEvidence, autoEvidenceEnabled,
  autoLayout, backupNow, batchEditLinks, batchEditNodes, batchLinkAgg, bindCredPicker,
  bindCredPool, bindDropItems, buildProjectData, buildSlaHtml, centerOn, cfgVendorOptionList,
  cfgVendorOptions, clearDownLinks, clearPathHl, closeCtx, closeDashboard, closeDrop,
  closeDropSub, closeDropSubs, closeQuickSearch, collectCustomFields, commitLinkTasks, confirmBox,
  contentBox, copyImageToClipboard, copySelection, credOptionLabel, credOptionsHtml, credPickerHtml,
  credPoolHtml, credVendorLabel, currentComplianceRules, customFieldInputs, decryptSecretValue, deleteLink,
  deleteLinks, deleteNode, deleteNodes, deleteSelection, deleteText, deployBaselineOf,
  deployTargetsOf, deviceIdFromMonitorKey, dropItemHtml, editLink, editNode, editRegion,
  editText, encryptSecretValue, exportCSV, exportCanvasScale, exportCanvasTooLarge, exportImage,
  exportInteractiveHtml, exportInventory, exportPdf, exportPdfTiled, exportReport, exportVisio,
  exportXlsx, fallbackCopy, fmtBackupDiff, fmtBackupSize, fmtBackupTime, focusNodeIds,
  fpKeyOf, getCredCache, getLayoutCancel, handleImport, handleModeClick, hideTooltip,
  hydrateCredPickers, initCommandPalette, initResponsivePanel, installDialogA11y, linkBadgeHtml, linkBridge,
  linkOverlayOn, linkPayloadOf, linkSegsHtml, linkStateText, linkStatusOf, linkTaskOf,
  linkTaskSignature, linkTasks, loadCreds, loadGraph, loadLinkTasks, loadMonitorCfg,
  loadProject, locateIssue, monitorBadgeHtml, monitorBridge, monitorCfgSnapshot, monitorCredOf,
  monitorHostsForPrefill, monitorKey, monitorRow, muteAlertsFor, newGraph, nextLinkTaskId,
  nodeBySvcIp, normCmds, normView, normalizeMonitorHosts, nudgeSelection, openAbout,
  openAiAnalysis, openAiDailySchedule, openAiHistory, openAiSettings, openAlertSoundConfig, openAlign,
  openAutoBackup, openBackupManager, openBatchInspect, openBatchMonitor, openCapacityReport, openCfgDevicePicker,
  openCommandPalette, openComplianceCheck, openConfigBackups, openConfigCrossDiff, openConfigDeploy, openConfigGen,
  openConfigIgnoreRules, openConfigSearch, openConfigTemplateManager, openCredManager, openCtx, openCustomFields,
  openDashboard, openDeployHistory, openDeviceWeb, openDiagTools, openDrop, openDropSub,
  openEvidenceCenter, openHelp, openIfTable, openImageExport, openImpactAnalysis, openInspectionReport,
  openIpPlan, openIpRenumber, openIpam, openIpamAudit, openL2Infer, openLinkDialog,
  openLinkMonitor, openLinkPathDialog, openLinkTaskEdit, openMacTrace, openModal, openMonitorCenter,
  openMonitorConfig, openMonitorLogs, openNeighborImport, openNetServices, openOnboardWizard, openPathAnalysis,
  openPlanCheck, openPortLedger, openProjectDiff, openProtoNeighbors, openQuickSearch, openRackView,
  openReleasePage, openRename, openSlaReport, openSnmpV3SecretDialog, openSpofAnalysis, openSubnetAnalysis,
  openSubnetCalc, openTeamPackImport, openTemplatePicker, openTopoDiscovery, openTypeManager, openUnderlayPanel,
  openWebShell, openWebhookConfig, openWorkbench, panelSigOf, parseCredPool, parseProjectText,
  pasteClipboard, playAlertSound, playAlertTone, posTooltip, previewAlertSound, protoRunCollect,
  protoWatchChosen, protoWatchLoad, protoWatchSave, protoWatchSchedule, protoWatchStart, protoWatchStop,
  protoWatchTick, pumpAlertSound, pushAlertTopology, pushUndo, qsInputChanged, qsJump,
  quickSearchNext, reconcileLinkMon, reconcileMonitors, redo, refreshAll, refreshPanel,
  refreshSheets, rememberTrustedFp, removeLinkTask, removeSheet, renameSheet, renderQsList,
  renderSelCard, renderTopologyPng, resetNodeSize, restore, restoreGraph, restoreMonitorCfgFromProject,
  restoreNum, runUpdateCheck, runValidation, saveAiSettings, saveGraph, saveLinkTasks,
  saveMonitorCfg, saveProject, saveView, scheduleAlertTopology, secureBridge, select,
  selectAllNodes, setAutoEvidence, setHint, setLayoutCancel, setMode, setPanelOff,
  setPlanView, setUiZoom, setupAutoBackup, sheetStash, showDropSub, showPathResult,
  showProjectDiff, showTooltip, showUpdateDialog, slaFmtDur, slaFmtPct, slaRowsForExport,
  snapshot, snmpModeLabel, spofExclude, stopMonitorForNode, stripLinkTask, switchSheet,
  syncLinkMonOverlay, syncLinkStatus, syncMonitorStatus, toast, toggleHideTerminals, toggleLabels,
  toggleLinkDown, togglePanel, togglePlan, toggleSubnets, toggleTheme, transformHostSecrets,
  trustedFpOf, undo, updateLegend, updateStats, updateUndoBtns, viewCenter,
  worstLinkState,
} = TopoApp.late;
// 跨模块共享的常量/集合：分别由 app-alerting.js / app-monitor-core.js 导出（二者先于本文件加载）
const { LINK_OVERLAY_KEY, linkViewRefreshers } = TopoApp.features.alerting;
const { MON_VENDOR_SEEN } = TopoApp.features.monitorCore;

function wireMonitorEvents(deps) {
  const { syncMonOverlay } = deps;
  if (window.topoMonitor && window.topoMonitor.onStatus) {
    window.topoMonitor.onStatus((info) => {
      if (!info || !info.key) return;
      const did = info.deviceId || deviceIdFromMonitorKey(info.key);
      const host = info.host || '';
      if (info.state === 'stopped') {
        const ms = state.monitorStatus[did];
        if (ms && ms.perHost) {
          delete ms.perHost[host];
          ms.state = aggregateMonitorState(ms.perHost);
          ms.text = aggregateMonitorText(ms.perHost);
          if (!ms.state || !Object.keys(ms.perHost).length) delete state.monitorStatus[did];
        } else delete state.monitorStatus[did];
      } else {
        const ms0 = state.monitorStatus[did];
        const prev = ms0 ? { state: ms0.state, text: ms0.text } : null;
        if (!ms0) state.monitorStatus[did] = { state: null, text: '', perHost: {} };
        const oldHost = state.monitorStatus[did].perHost[host] || {};
        state.monitorStatus[did].perHost[host] = Object.assign({}, oldHost, { state: info.state, text: info.text || '', since: info.since, probeOk: info.probeOk, alert: info.alert, backup: info.backup });
        state.monitorStatus[did].state = aggregateMonitorState(state.monitorStatus[did].perHost);
        state.monitorStatus[did].text = aggregateMonitorText(state.monitorStatus[did].perHost);
        // 与 onProbe 同款早退：状态事件高频（N 台启动瞬间的 connecting→monitoring 翻转、重连抖动），
        // 聚合状态与文案均未变时不做面板全量重建（innerHTML 重挂监听器成本高）；选中的正是该设备时
        // 仅轻量刷新选中卡
        if (prev && prev.state === state.monitorStatus[did].state && prev.text === state.monitorStatus[did].text) {
          if (state.sel && state.sel.kind === 'node' && state.sel.id === did) renderSelCard();
          return;
        }
      }
      refreshPanel();
      renderSelCard();
      syncMonOverlay();
    });
  }
  // 探测/告警/备份状态（独立通道，合并进 perHost 明细）
  if (window.topoMonitor && window.topoMonitor.onProbe) {
    window.topoMonitor.onProbe((info) => {
      if (!info || !info.key) return;
      const did = info.deviceId || deviceIdFromMonitorKey(info.key);
      const host = info.host || '';
      const ms = state.monitorStatus[did];
      if (!ms || !ms.perHost || !ms.perHost[host]) return;
      const ph = ms.perHost[host];
      const prev = { state: ms.state, text: ms.text, ok: ph.probeOk };
      ph.probeOk = info.ok;
      ph.probeLatency = info.latencyMs;
      ph.probeFailSince = info.failSince;
      ms.state = aggregateMonitorState(ms.perHost);
      ms.text = aggregateMonitorText(ms.perHost);
      // probe 事件每周期都发（UptimeStore 在线率按周期采样分桶）：聚合状态与探测结论均未变化时
      // 不触发面板/覆盖层的全量重建（innerHTML 重挂监听器，N 台×5s 间隔会把渲染层打满）；
      // 选中卡有「探测时延」展示，选中的正是该设备时单独轻量刷新
      if (prev.state === ms.state && prev.text === ms.text && prev.ok === info.ok) {
        if (state.sel && state.sel.kind === 'node' && state.sel.id === did) renderSelCard();
        return;
      }
      refreshPanel();
      renderSelCard();
      syncMonOverlay();
    });
  }
  if (window.topoMonitor && window.topoMonitor.onAlert) {
    window.topoMonitor.onAlert((info) => {
      if (!info || !info.key) return;
      const did = info.deviceId || deviceIdFromMonitorKey(info.key);
      const host = info.host || '';
      const ms = state.monitorStatus[did];
      if (!ms || !ms.perHost || !ms.perHost[host]) return;
      if (info.matched) ms.perHost[host].alert = info.pattern || true;
      else delete ms.perHost[host].alert;
      ms.state = aggregateMonitorState(ms.perHost);
      ms.text = aggregateMonitorText(ms.perHost);
      refreshPanel();
      renderSelCard();
      syncMonOverlay();
    });
  }
  // 告警自动取证：主进程只发事件摘要，命令采集与只读白名单校验在渲染层
  if (window.topoMonitor && window.topoMonitor.onEvidenceRequest) {
    window.topoMonitor.onEvidenceRequest((req) => { autoCollectEvidence(req); });
  }
  // 分级提示音：主进程已按「声音开关 + 最低发声等级」筛过，这里只负责合成与节流
  if (window.topoMonitor && window.topoMonitor.onAlertSound) {
    window.topoMonitor.onAlertSound((info) => {
      if (!info) return;
      playAlertSound(info.level, info.volume);
    });
  }
  // 链路连通性监测：逐段结果与状态翻转（主进程已记事件时间线并弹通知，这里只更新界面与画布）。
  // 联动做了两级收敛：侧栏整表重建仅在状态翻转时发生（仅 latency 抖动不触发）；监控中心/
  // 链路监测弹窗的全表视图刷新按 500ms 去抖合并——数百任务的工程每个探测间隔原本会触发
  // 数百次 refreshPanel + 全表 innerHTML，画布操作明显掉帧
  const linkStateSig = (info) => [info.state || '', info.baselined ? 1 : 0].join('|');
  let linkViewTimer = null;
  const applyLinkInfo = (info) => {
    if (!info || !info.key) return;
    if (!state.linkStatus || typeof state.linkStatus !== 'object') state.linkStatus = {};
    const prev = state.linkStatus[info.key];
    state.linkStatus[info.key] = info;
    syncLinkMonOverlay();
    if (!prev || linkStateSig(prev) !== linkStateSig(info)) refreshPanel();   // 侧栏链路标记（状态翻转才全表重建）
    if (linkViewTimer) return; // 已有待执行的去抖刷新：本条结果会随该次刷新一并呈现
    linkViewTimer = setTimeout(() => {
      linkViewTimer = null;
      for (const fn of linkViewRefreshers) { try { fn(); } catch (e) { /* 单个视图刷新失败不影响其余 */ } }
    }, 500);
  };
  if (window.topoLink && window.topoLink.onResult) {
    window.topoLink.onResult(applyLinkInfo);
  }
  if (window.topoLink && window.topoLink.onState) {
    window.topoLink.onState(applyLinkInfo);
  }
  if (window.topoMonitor && window.topoMonitor.onBackup) {
    window.topoMonitor.onBackup((info) => {
      if (!info || !info.key) return;
      const did = info.deviceId || deviceIdFromMonitorKey(info.key);
      const host = info.host || '';
      const ms = state.monitorStatus[did];
      if (!ms || !ms.perHost || !ms.perHost[host]) return;
      if (info.ok) {
        // fileName 才是备份文件名（info.name 是设备名——两通道命名不同，onStatus 侧叫 info.backup.name）
        ms.perHost[host].backup = { name: info.fileName || null, changed: !!info.changed, first: !!info.first, added: info.added, removed: info.removed, error: null };
      } else {
        ms.perHost[host].backup = { name: null, changed: false, error: info.error || '备份失败' };
      }
      refreshPanel();
      renderSelCard();
      syncMonOverlay();
    });
    // SNMP 识别结果自动回填设备「软件版本」：仅当原值为空、或原值仍是上次识别回填的结果
    // （未被手工修改）时才回填——识别值变化不能覆盖用户手填的版本号
    if (window.topoMonitor.onSysinfo) {
      const snmpOsverSeen = new Map(); // nodeId -> 上次识别回填的版本（运行期标记，不落盘）
      window.topoMonitor.onSysinfo((info) => {
        if (!info || !info.key) return;
        const did = info.deviceId || deviceIdFromMonitorKey(info.key);
        const n = state.nodes.find(x => x.id === did);
        // 厂商识别（sysObjectID 企业号优先，sysDescr 关键词兜底）：结果只做运行期标记，
        // 供「监控配置」弹窗按厂商预填 CPU/内存 OID；首次识别提示一次，避免反复弹
        const vd = U.snmpVendorOf(info.objectId, info.descr);
        if (vd && n && MON_VENDOR_SEEN.get(did) !== vd) {
          MON_VENDOR_SEEN.set(did, vd);
          toast('已识别「' + n.name + '」厂商：' + vd.label + (vd.cpu || vd.mem ? '（监控配置可按此预填 CPU/内存 OID）' : '（OID 需按设备手册填写）'));
        }
        if (!n || !info.version) return;
        const ver = String(info.version).slice(0, 64); // 钳制：恶意 SNMP 设备可回超长版本串污染图数据/localStorage
        if (!n.osver || n.osver === (snmpOsverSeen.get(did) || '')) {
          snmpOsverSeen.set(did, ver);
          if (n.osver !== ver) {
            n.osver = ver;
            refreshPanel();
            saveGraph();
            toast('已识别「' + n.name + '」软件版本：' + ver);
          }
        }
      });
    }
  }
}
TopoApp.features.wireMonitorEvents = { wireMonitorEvents };
})();
