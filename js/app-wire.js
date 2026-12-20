// @ts-check
/* ============================================================
 * NetTopo app-wire.js —— 事件接线（工具栏 / 画布 / 面板 / 快捷键 / 监控菜单）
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

const { wireOverlays } = TopoApp.features.wireOverlays;
const { wireMonitorEvents } = TopoApp.features.wireMonitorEvents;

function wire() {
  const renderer = TopoApp.core.renderer;
  U.fillIcons();
  installDialogA11y();

  // ---- 工具栏下拉菜单（文件 / 编辑 / 布局 / 导出） ----
  const loadSample = () => {
    loadGraph(M.textToGraph(M.SAMPLE_CSV), '已载入示例拓扑：9 台设备、10 条链路'); // 是否覆盖由 loadGraph 内确认框处理
  };
  const togglePlace = () => setMode(state.mode === 'place' ? 'normal' : 'place');
  const toggleLink = () => setMode(state.mode === 'link' ? 'normal' : 'link');

  const menuFile = () => [
    { ic: 'fileplus', label: '新建空白画布', act: newGraph },
    { ic: 'upload', label: '导入表格…', act: () => $('#fileInput').click() },
    { ic: 'search', label: '从邻居表导入（LLDP/CDP）…', act: openNeighborImport },
    { ic: 'grid', label: '拓扑自动发现…', act: openTopoDiscovery },
    { ic: 'wand', label: '载入示例拓扑', act: loadSample },
    { sep: true },
    { ic: 'save', label: '保存工程…', act: saveProject },
    { ic: 'folder', label: '打开工程…', act: () => $('#projInput').click() },
    { ic: 'git', label: '对比工程…', act: openProjectDiff },
    { ic: 'clock', label: '自动备份工程…', act: openAutoBackup },
    { ic: 'archive', label: '备份管理…', act: openBackupManager }
  ];
  const menuEdit = () => [
    { ic: 'node', label: '添加设备', active: state.mode === 'place', act: togglePlace },
    { ic: 'link', label: '添加连线', active: state.mode === 'link', act: toggleLink },
    { ic: 'edit', label: '添加文本框', act: () => { const c = viewCenter(); addTextAt(c.x, c.y); } },
    { ic: 'layers', label: '添加区域…', act: () => { const c = viewCenter(); addRegionAt(c.x, c.y); } },
    { ic: 'fileplus', label: '从模板添加设备…', act: openTemplatePicker },
    { sep: true },
    { ic: 'edit', label: '对齐 / 分布选中…', act: openAlign },
    { ic: 'edit', label: '批量重命名…', act: openRename },
    { ic: 'edit', label: 'IP 批量改段…', act: openIpRenumber },
    { ic: 'wand', label: 'IP 子网计算器…', act: openSubnetCalc },
    { ic: 'list', label: '接口总表…', act: openIfTable },
    { ic: 'grid', label: 'IP 地址管理…', act: openIpam },
    { sep: true },
    { ic: 'tag', label: '自定义字段…', act: openCustomFields },
    { ic: 'grid', label: '机柜视图（U 位）…', act: openRackView },
    { sep: true },
    { ic: 'tag', label: '类型管理…', act: openTypeManager },
    { ic: 'trash', label: '删除选中', danger: true, act: () => deleteSelection() }
  ];
  const menuLayout = () => [
    { ic: 'layout', label: '自动布局（力导向）(L)', act: () => autoLayout() },
    { ic: 'layout', label: '环形布局', act: () => applyLayoutPreset('ring') },
    { ic: 'layout', label: '分层布局（按类型）', act: () => applyLayoutPreset('layer') },
    { ic: 'layout', label: '三层架构布局（核心-汇聚-接入）', act: () => applyLayoutPreset('tier') },
    { ic: 'layout', label: '拓扑分层布局（最少交叉）', act: () => applyLayoutPreset('topo') },
    { ic: 'layout', label: '网格布局', act: () => applyLayoutPreset('grid') },
    { sep: true },
    { ic: 'fit', label: '适应视图 (F)', act: () => renderer.fit() },
    { ic: 'git', label: '直角布线（正交走线）' + (state.orthoLinks ? ' ✓' : ''), act: () => {
      state.orthoLinks = !state.orthoLinks;
      try { localStorage.setItem('nettopo.orthoLinks', state.orthoLinks ? '1' : '0'); } catch (e) { /* ignore */ }
      renderer.orthoLinks = state.orthoLinks;
      renderer.update();
      saveGraph();
      toast(state.orthoLinks ? '已切换为直角布线（PDF/PNG 导出同步）' : '已切换为直线布线');
    } },
    { ic: 'locate', label: '路径分析…', act: openPathAnalysis },
    { ic: 'grid', label: '网段分析…', act: openSubnetAnalysis },
    { sep: true },
    { ic: 'shield', label: '拓扑校验', act: runValidation },
    { ic: 'shield', label: '单点故障分析', act: openSpofAnalysis },
    { ic: 'layers', label: '规划核对（规划 vs 配置）…', act: () => openPlanCheck() }
  ];
  const menuMonitor = () => [
    { ic: 'pulse', label: '运维工作台（今日待办）…', act: () => openWorkbench() },
    { ic: 'grid', label: '监控中心…', act: () => openMonitorCenter() },
    { sep: true },
    { ic: 'layers', label: '监控视图', sub: [
      { ic: 'pulse', label: (monOverlayOn() ? '✓ ' : '') + '监控状态叠加（节点角标）', act: () => {
        const on = !monOverlayOn();
        try { localStorage.setItem(MON_OVERLAY_KEY, on ? '1' : '0'); } catch (e) { /* ignore */ }
        if (on) seedMonOverlay(); else syncMonOverlay();
        toast(on ? '已开启监控状态叠加：节点右上角显示状态圆点' : '已关闭监控状态叠加');
      } },
      { ic: 'pulse', label: (linkFlowOn() ? '✓ ' : '') + '链路流量叠加（连线徽标）', act: () => {
        const on = !linkFlowOn();
        try { localStorage.setItem(LINK_FLOW_KEY, on ? '1' : '0'); } catch (e) { /* ignore */ }
        if (on) seedLinkFlow(); else syncLinkFlow();
        toast(on ? '已开启链路流量叠加：连线中点显示实时利用率（需设备开启「接口流量」SNMP 采集）' : '已关闭链路流量叠加');
      } },
      { ic: 'link', label: (linkOverlayOn() ? '✓ ' : '') + '链路状态叠加（连线着色）', act: () => {
        const on = !linkOverlayOn();
        try { localStorage.setItem(LINK_OVERLAY_KEY, on ? '1' : '0'); } catch (e) { /* ignore */ }
        syncLinkMonOverlay();
        toast(on ? '已开启链路状态叠加：连通绿 / 中断红（虚线闪烁）/ 未知灰' : '已关闭链路状态叠加');
      } },
      { ic: 'clock', label: '监控历史回放…', act: () => openUptimeReplay() }
    ] },
    { ic: 'pulse', label: '采集与告警', sub: [
      { ic: 'pulse', label: '设备监控（静默采集）…', act: () => {
        const selId = state.sel && state.sel.kind === 'node' ? state.sel.id : (renderer.selIds && renderer.selIds.size ? [...renderer.selIds][0] : '');
        if (selId) openMonitorConfig(selId); else toast('请先选中一台设备，或右键设备进入');
      } },
      { ic: 'link', label: '链路连通性监测…', act: openLinkMonitor },
      { sep: true },
      { ic: 'bell', label: '告警等级与提示音…', act: openAlertSoundConfig },
      { ic: 'bell', label: '告警外发（Webhook）…', act: openWebhookConfig }
    ] },
    { ic: 'archive', label: '配置与日志', sub: [
      { ic: 'doc', label: '监控日志…', act: () => {
        const selId = state.sel && state.sel.kind === 'node' ? state.sel.id : '';
        openMonitorLogs(selId || '');
      } },
      { ic: 'archive', label: '配置备份…', act: () => {
        const selId = state.sel && state.sel.kind === 'node' ? state.sel.id : '';
        openConfigBackups(selId || '');
      } },
      { ic: 'search', label: '配置全文检索…', act: () => openConfigSearch('') },
      { sep: true },
      { ic: 'archive', label: '配置合规检查…', act: () => openComplianceCheck() },
      { ic: 'terminal', label: '配置变更下发…', act: () => openConfigDeploy() }
    ] },
    { ic: 'doc', label: '巡检与报表', sub: [
      { ic: 'doc', label: '巡检报告（一键生成）…', act: () => openInspectionReport() },
      { ic: 'pulse', label: '可用性报表（SLA）…', act: () => openSlaReport() },
      { ic: 'grid', label: '容量趋势与 95th 报表…', act: () => openCapacityReport() },
      { ic: 'shield', label: '故障取证与复盘…', act: () => openEvidenceCenter() },
      { ic: 'grid', label: '批量巡检（只读命令）…', act: () => openBatchInspect() }
    ] },
    { ic: 'terminal', label: '诊断与协议', sub: [
      { ic: 'clock', label: '诊断工具箱（Ping / 路由 / 端口 / SNMP）…', act: () => openDiagTools() },
      { ic: 'search', label: 'MAC/ARP 终端定位…', act: () => openMacTrace() },
      { sep: true },
      { ic: 'grid', label: '端口与线缆台账…', act: () => openPortLedger() },
      { ic: 'grid', label: '二层拓扑推断（SNMP 转发表）…', act: () => openL2Infer() },
      { ic: 'pulse', label: '三层邻居与协议视图（BGP / OSPF）…', act: () => openProtoNeighbors() }
    ] },
    { ic: 'server', label: '服务与凭据', sub: [
      { ic: 'server', label: '网络服务（TFTP / FTP / Syslog / Trap）…', act: openNetServices },
      { sep: true },
      { ic: 'shield', label: '凭据库…', act: () => openCredManager() },
      { ic: 'shield', label: '设备纳管预配…', act: () => openOnboardWizard() }
    ] },
    { sep: true },
    { ic: 'tray', label: '托盘常驻（关闭窗口后台继续监控）', act: async () => {
      if (!window.topoMonitor || !window.topoMonitor.setTray) { toast('托盘常驻需要桌面版软件'); return; }
      let cur = false;
      try { const s = await window.topoMonitor.getSettings(); cur = !!(s && s.tray); } catch (e) {}
      const r = await window.topoMonitor.setTray(!cur);
      toast(r && r.ok ? (r.enabled ? '已启用托盘常驻：关闭窗口后监控在后台继续，点击托盘图标恢复' : '已关闭托盘常驻') : '设置失败');
    } }
  ];
  const menuAI = () => [
    { ic: 'wand', label: '解析设备配置…', act: () => openAiAnalysis('config') },
    { ic: 'list', label: '解析设备日志…', act: () => openAiAnalysis('logs') },
    { ic: 'clock', label: '巡检日报定时…', act: openAiDailySchedule },
    { sep: true },
    { ic: 'clock', label: '分析记录…', act: openAiHistory },
    { ic: 'cloud', label: 'AI 设置…', act: openAiSettings }
  ];
  const menuView = (faultCount = TopoApp.core.pageDownLinks().length) => [
    { ic: 'eye', label: '链路标注', active: state.showLabels, act: toggleLabels },
    { ic: 'monitor', label: '终端设备', active: !state.hideTerminals, act: toggleHideTerminals },
    { ic: 'layers', label: '子网分组', active: state.showSubnets, act: toggleSubnets },
    { ic: 'image', label: state.underlay ? ('底图：' + (state.underlay.name || '已导入')) : '机房平面图底图…', act: () => openUnderlayPanel() },
    { ic: 'layers', label: '规划态视图', sub: [
      { ic: 'layers', label: '显示全部', active: state.planView === 'all', act: () => setPlanView('all') },
      { ic: 'layers', label: '仅看规划中', active: state.planView === 'plan', act: () => setPlanView('plan') },
      { ic: 'layers', label: '仅看现状', active: state.planView === 'actual', act: () => setPlanView('actual') }
    ] },
    { ic: 'eye', label: '界面缩放', sub: [0.9, 1, 1.1, 1.25, 1.5].map(z => ({
      ic: 'grid', label: Math.round(z * 100) + '%',
      active: Math.abs(state.uiZoom - z) < 0.01,
      act: () => setUiZoom(z)
    })) },
    { sep: true },
    { ic: 'pulse', label: '监控大屏模式（值班投屏）', act: openDashboard },
    { ic: 'undo', label: '清除故障标记' + (faultCount ? '（' + faultCount + '）' : ''), act: clearDownLinks },
    { ic: 'close', label: '清除路径高亮', active: !!renderer.pathHl, act: clearPathHl }
  ];
  const menuExport = () => [
    { ic: 'csv', label: '导出 CSV 表格', act: exportCSV },
    { ic: 'xlsx', label: '导出 Excel 表格', act: exportXlsx },
    { ic: 'cloud', label: '导出交互式拓扑 HTML（可点击看详情）', act: exportInteractiveHtml },
    { ic: 'archive', label: '导出资产清单（Excel）', act: exportInventory },
    { ic: 'pdf', label: '导出 PDF', act: exportPdf },
    { ic: 'image', label: '导出图片（PNG / SVG）', act: openImageExport },
    { ic: 'copy', label: '复制图片到剪贴板', act: copyImageToClipboard },
    { ic: 'visio', label: '导出 Visio', act: exportVisio },
    { sep: true },
    { ic: 'list', label: '导出设计报告（HTML）', act: exportReport },
    { ic: 'code', label: '生成设备配置…', act: openConfigGen },
    { ic: 'list', label: '导出 IP 规划清单…', act: openIpPlan }
  ];
  const MENU_DEFS = [
    { id: 'btnDropFile', label: '文件', items: menuFile },
    { id: 'btnDropEdit', label: '编辑', items: menuEdit },
    { id: 'btnDropLayout', label: '布局', items: menuLayout },
    { id: 'btnDropView', label: '显示', items: menuView },
    { id: 'btnDropMonitor', label: '监控', items: menuMonitor },
    { id: 'btnDropAI', label: 'AI', items: menuAI },
    { id: 'btnDropExport', label: '导出', items: menuExport }
  ];
  for (const m of MENU_DEFS) {
    const btn = $('#' + m.id);
    if (btn) btn.onclick = (e) => openDrop(e.currentTarget, m.items());
  }
  const cmdBtn = $('#btnCmd');
  if (cmdBtn) cmdBtn.onclick = openCommandPalette;
  initCommandPalette(MENU_DEFS);

  $('#btnEmptyImport').onclick = () => $('#fileInput').click();
  $('#fileInput').addEventListener('change', (e) => {
    const f = e.target.files[0];
    if (f) handleImport(f).catch(err => toast('读取文件失败：' + err.message));
    e.target.value = '';
  });
  $('#btnEmptySample').onclick = loadSample;
  $('#projInput').addEventListener('change', (e) => {
    const f = e.target.files[0];
    if (f) loadProject(f).catch(err => toast('打开工程失败：' + err.message));
    e.target.value = '';
  });
  $('#btnEmptyNew').onclick = async () => {
    if (!(await newGraph())) return;
    setMode('place'); // 直接进入放置模式，点击画布即可添加第一台设备
    setHint('放置模式：点击画布空白处放置设备；Esc 或右键取消');
  };

  $('#btnUndo').onclick = undo;
  $('#btnRedo').onclick = redo;
  $('#btnTheme').onclick = toggleTheme;
  $('#btnHelp').onclick = openHelp;
  // 界面语言切换：菜单 / 右键菜单 / 提示在下次打开时经 t() 生效，工具栏铬件立即生效
  const switchLang = (l) => {
    if (!globalThis.TopoI18n) return;
    const prev = TopoI18n.getLang();
    if (TopoI18n.setLang(l) === prev) return;
    TopoI18n.applyChrome();
    toast(l === 'en' ? '已切换为英文界面（Language switched to English）' : '已切换为中文界面（Language switched to Chinese）');
  };
  const exportLangPack = () => {
    if (!globalThis.TopoI18n) return;
    const pack = TopoI18n.exportPack();
    U.download('nettopo-english-langpack.json', new Blob([JSON.stringify(pack, null, 2)], { type: 'application/json' }));
    toast('已导出语言包（' + pack.count + ' 条词条）');
  };
  const importLangPack = () => {
    if (!globalThis.TopoI18n) return;
    const inp = document.createElement('input');
    inp.type = 'file';
    inp.accept = '.json,application/json';
    inp.onchange = () => {
      const f = inp.files && inp.files[0];
      if (!f) return;
      const rd = new FileReader();
      rd.onload = () => {
        let obj = null;
        try { obj = JSON.parse(String(rd.result)); } catch (e) { toast('语言包导入失败：不是有效的 JSON'); return; }
        const r = TopoI18n.importPack(obj, 'merge');
        if (!r || !r.ok) { toast('导入失败：' + ((r && r.error) || '格式不正确')); return; }
        TopoI18n.applyChrome();
        if (r.persisted === false) toast('语言包已临时生效（' + r.count + ' 条），但保存失败（浏览器存储空间不足）：重启后将丢失', 'warn');
        else toast('语言包已导入：' + r.count + ' 条词条' + (r.dropped ? '，丢弃 ' + r.dropped + ' 条不合法项' : ''));
      };
      rd.readAsText(f, 'utf8');
    };
    inp.click();
  };
  if (globalThis.TopoI18n && TopoI18n.getLang() !== 'zh') TopoI18n.applyChrome();
  $('#btnLang').onclick = (e) => {
    const cur = globalThis.TopoI18n ? TopoI18n.getLang() : 'zh';
    openDrop(e.currentTarget, [
      { ic: 'web', label: '中文（简体）', active: cur === 'zh', act: () => switchLang('zh') },
      { ic: 'web', label: 'English', active: cur === 'en', act: () => switchLang('en') },
      { sep: true },
      { ic: 'download', label: '导出语言包…', act: exportLangPack },
      { ic: 'upload', label: '导入语言包…', act: importLangPack },
      { ic: 'undo', label: '恢复内建词典', act: () => { if (!globalThis.TopoI18n) return; TopoI18n.clearPack(); TopoI18n.applyChrome(); toast('已恢复内建词典（用户语言包已清除）'); } }
    ]);
  };
  $('#btnAbout').onclick = openAbout;

  $('#zIn').onclick = () => renderer.zoomBy(1.25);
  $('#zOut').onclick = () => renderer.zoomBy(0.8);
  $('#zFit').onclick = () => renderer.fit();

  $('#btnPanel').onclick = () => togglePanel();
  $('#panelOpen').onclick = () => togglePanel();

  $$('.tab').forEach(t => t.addEventListener('click', () => {
    state.tab = t.getAttribute('data-tab');
    $$('.tab').forEach(x => x.classList.toggle('active', x === t));
    refreshPanel();
  }));
  // 侧栏搜索防抖（150ms）：数千设备时逐字符全量重建列表明显卡顿
  let _panelSearchTimer = null;
  $('#searchInput').addEventListener('input', (e) => {
    state.search = e.target.value;
    if (_panelSearchTimer) clearTimeout(_panelSearchTimer);
    _panelSearchTimer = setTimeout(() => { _panelSearchTimer = null; refreshPanel(); }, 150);
  });

  // 画布快速搜索（Ctrl+F 呼出）：输入即搜，Enter/↑/↓ 循环定位，点击结果直接跳转
  $('#qsInput').addEventListener('input', qsInputChanged);
  $('#qsInput').addEventListener('keydown', (e) => {
    e.stopPropagation(); // 输入框内按键不触发全局快捷键
    if (e.key === 'Enter') { e.preventDefault(); quickSearchNext(e.shiftKey ? -1 : 1); }
    else if (e.key === 'ArrowDown') { e.preventDefault(); quickSearchNext(1); }
    else if (e.key === 'ArrowUp') { e.preventDefault(); quickSearchNext(-1); }
    else if (e.key === 'Escape') { e.preventDefault(); closeQuickSearch(); }
  });
  $('#qsClose').onclick = closeQuickSearch;
  $('#qsList').addEventListener('click', (e) => {
    const it = e.target.closest('.qs-item');
    if (it) qsJump(parseInt(it.dataset.i, 10));
  });

  document.addEventListener('pointerdown', (e) => {
    if (!$('#ctx').classList.contains('hidden') && !e.target.closest('#ctx')) closeCtx();
    const drop = $('#drop');
    if (!drop.classList.contains('hidden')) {
      const anchor = drop._anchor;
      const inDrop = e.target.closest && e.target.closest('#drop');
      const inAnchor = anchor && e.target.closest && e.target.closest('#' + anchor.id);
      if (!inDrop && !inAnchor) closeDrop();
    }
  }, true);

  // hintBar：点击任意位置关闭（pointerdown + mousedown + click 三重兼容）
  const closeHint = (e) => { e.stopPropagation(); e.preventDefault(); setMode('normal'); };
  $('#hintBar').addEventListener('pointerdown', closeHint);
  $('#hintBar').addEventListener('mousedown', closeHint);
  $('#hintBar').addEventListener('click', closeHint);

  // 多图纸页签：单击切换 · 双击重命名 · 右键删除 · ＋ 新建
  const sheetTabs = $('#sheetTabs');
  if (sheetTabs) {
    sheetTabs.addEventListener('click', (e) => {
      const t = e.target.closest('.sheet-tab');
      if (t) switchSheet(parseInt(t.dataset.idx, 10));
    });
    sheetTabs.addEventListener('dblclick', (e) => {
      const t = e.target.closest('.sheet-tab');
      if (t) renameSheet(parseInt(t.dataset.idx, 10));
    });
    sheetTabs.addEventListener('contextmenu', (e) => {
      e.preventDefault();
      const t = e.target.closest('.sheet-tab');
      if (t) removeSheet(parseInt(t.dataset.idx, 10));
    });
  }
  const sheetAdd = $('#sheetAdd');
  if (sheetAdd) sheetAdd.onclick = () => addSheet();

  // 全局兜底（pointerdown + mousedown 双兼容）
  const exitOnBlank = (e) => {
    if (state.mode === 'normal') return;
    if (state.mode === 'place') return; // 放置模式点击空白 = 放置设备，不退出
    const t = e.target;
    const keep = t && t.closest && t.closest('.node, .link, .modal, #toolbar, #panel, #hintBar, #ctx, #empty, #selCard, #zoomCtl');
    if (!keep) setMode('normal');
  };
  document.addEventListener('pointerdown', exitOnBlank, true);
  document.addEventListener('mousedown', exitOnBlank, true);

  document.addEventListener('keydown', (e) => {
    // Ctrl+F 画布快速搜索：即便焦点在输入框（面板搜索等）也优先呼出
    if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'f') { e.preventDefault(); openQuickSearch(); return; }
    // Ctrl+K 命令面板：同样不受焦点限制（输入框里也能唤出）
    if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'k') { e.preventDefault(); openCommandPalette(); return; }
    const tag = (e.target.tagName || '').toLowerCase();
    if (tag === 'input' || tag === 'textarea' || tag === 'select') return;
    if (state.mode !== 'normal') {
      // 模式中按任意键退出（Esc 或其他键均可）
      setMode('normal');
      return;
    }
    if (e.key === 'Escape') {
      closeDrop();
      closeCtx();
      select(null, null);
      return;
    }
    // 弹窗 / 右键菜单打开时不响应画布快捷键：焦点在其按钮上时 Delete/方向键/Ctrl+A
    // 不得误删画布选中物或微调节点（Esc 在守卫之前处理——右键菜单开着时按 Esc 要能关菜单）
    if (document.querySelector('.overlay:not(.hidden)') || !$('#ctx').classList.contains('hidden')) return;
    if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'n') { e.preventDefault(); newGraph(); return; }
    if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'z') {
      e.preventDefault();
      if (e.shiftKey) redo(); else undo();
      return;
    }
    if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'y') { e.preventDefault(); redo(); return; }
    if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'c') { e.preventDefault(); copySelection(); return; }
    if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'v') { e.preventDefault(); pasteClipboard(); return; }
    if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'a') { e.preventDefault(); selectAllNodes(); return; }
    if (e.key.indexOf('Arrow') === 0 && renderer.selectedNodes().length) {
      e.preventDefault();
      nudgeSelection(e.key, e.shiftKey ? 10 : 1);
      return;
    }
    if (e.key === 'Delete' || e.key === 'Backspace') { deleteSelection(); return; }
    if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 's') { e.preventDefault(); saveProject(); return; }
    if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'e') { e.preventDefault(); $('#btnDropExport').click(); return; }
    if ((e.ctrlKey || e.metaKey) && e.shiftKey && e.key.toLowerCase() === 'l') { e.preventDefault(); toggleLabels(); return; }
    // 裸字母快捷键只认无修饰键：Ctrl+L/Ctrl+F 等组合键（浏览器地址栏/查找）不得触发自动布局/适应视图
    if (!(e.ctrlKey || e.metaKey || e.altKey)) {
      if (e.key.toLowerCase() === 'l') { autoLayout(); return; }
      if (e.key.toLowerCase() === 'f') { renderer.fit(); return; }
    }
    if (e.key === '+' || e.key === '=') { renderer.zoomBy(1.25); return; }
    if (e.key === '-') { renderer.zoomBy(0.8); return; }
  });

  // 画布叠加与监控事件接线（子域文件已就绪：overlays → monitor → wire 顺序加载）
  const { MON_OVERLAY_KEY, LINK_FLOW_KEY, monOverlayOn, seedMonOverlay, syncMonOverlay,
    openUptimeReplay, linkFlowOn, seedLinkFlow, syncLinkFlow } = wireOverlays();
  wireMonitorEvents({ syncMonOverlay });
}

TopoApp.features.wire = { wire };
})();
