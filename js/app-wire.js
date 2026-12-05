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
  const menuView = () => [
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
    { ic: 'undo', label: state.downLinks.size ? '清除故障标记（' + state.downLinks.size + '）' : '清除故障标记', act: clearDownLinks },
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
  $('#btnEmptyNew').onclick = () => {
    newGraph();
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

  // ---- 后台监控实时状态（侧栏标记；任务 key 为 deviceId@host，按设备聚合） ----
  /* ---- 拓扑画布监控状态叠加（监控 ▾「监控状态叠加」开关，localStorage 记忆）：
     节点右上角状态圆点（绿=在线 / 红=离线·告警 / 橙=连接中，无任务不显示），数据复用 state.monitorStatus ---- */
  const MON_OVERLAY_KEY = 'nettopo.monOverlay';
  const monOverlayOn = () => { try { return localStorage.getItem(MON_OVERLAY_KEY) === '1'; } catch (e) { return false; } };
  let monOverlayRaf = 0;
  const syncMonOverlay = () => {
    if (monOverlayRaf || !window.topoMonitor) return;
    monOverlayRaf = requestAnimationFrame(() => {
      monOverlayRaf = 0;
      const on = monOverlayOn();
      const NS = 'http://www.w3.org/2000/svg';
      for (const n of state.nodes) {
        const g = renderer.nodeEls && renderer.nodeEls.get(n.id);
        if (!g || !g.isConnected) continue;
        const old = g.querySelector('.mon-dot');
        const ms = on ? state.monitorStatus[n.id] : null;
        const st = ms && ms.state;
        if (!st) { if (old) old.remove(); continue; }
        const cls = st === 'alert' || st === 'offline' || st === 'error' ? 'alert'
          : (st === 'connecting' || st === 'reconnecting') ? 'pending' : 'ok';
        if (old) {
          if (old.getAttribute('class') === 'mon-dot ' + cls) continue;
          old.remove();
        }
        const dot = document.createElementNS(NS, 'circle');
        dot.setAttribute('class', 'mon-dot ' + cls);
        dot.setAttribute('cx', String((Number(n.w) || U.NODE_W) - 2));
        dot.setAttribute('cy', '-2');
        dot.setAttribute('r', '6');
        g.appendChild(dot);
      }
    });
  };
  const seedMonOverlay = async () => {
    if (!window.topoMonitor || !window.topoMonitor.overview) return;
    try {
      const o = await window.topoMonitor.overview();
      if (!o || !o.ok) return;
      for (const j of (o.jobs || [])) {
        const did = j.deviceId || deviceIdFromMonitorKey(j.key);
        if (!did) continue;
        const ms = { state: null, text: '', perHost: {} };
        ms.perHost[j.host || ''] = { state: j.state, text: j.text || '', since: j.since, probeOk: j.probeOk, alert: j.alert, backup: j.backup };
        ms.state = aggregateMonitorState(ms.perHost);
        state.monitorStatus[did] = ms;
      }
      syncMonOverlay();
      refreshPanel();
    } catch (e) { /* ignore */ }
  };
  if (monOverlayOn()) seedMonOverlay();
  // 供 __topo 顶层导出桥接（函数为 wire 作用域私有，顶层无法直接引用）
  globalThis.__monOverlay = { sync: () => syncMonOverlay(), seed: () => seedMonOverlay() };

  /* ---- 监控历史回放（监控 ▾ 监控视图）：拖时间轴看过去 7 天任意时刻的设备在线状态着色 ----
   * 数据 = 在线率 10 分钟明细采样（UptimeStore，键 deviceId@host）。回放把该时刻的状态写入
   * state.monitorStatus 后走既有「监控状态叠加」渲染；进入前保存原状态、退出时还原——
   * 不写盘、不碰实时监控任务。链路历史不入画布（v1，链路事件在时间线可查）。 */
  let replayActive = null; // { saved: {deviceId: ms 原状态}, at }
  const REPLAY_LOOKBACK = 30 * 60000; // 采样回看窗口：该时刻前 30 分钟内的最后一桶才算数
  const replayStatesAt = (series, at) => {
    const out = { states: {}, on: 0, off: 0, unk: 0 };
    const seen = new Set();
    for (const key of Object.keys(series)) {
      const did = String(key).split('@')[0];
      if (seen.has(did)) continue;
      seen.add(did);
      const arr = series[key] || [];
      let last = null;
      for (const s of arr) { if (s[0] <= at) last = s; else break; }
      if (!last || at - last[0] > REPLAY_LOOKBACK) { out.unk++; continue; }
      const st = last[1] ? 'ok' : 'offline';
      out.states[did] = st;
      if (st === 'ok') out.on++; else out.off++;
    }
    // 有监控配置但没有任何采样的设备：计入「无数据」（画布上无角标）
    for (const did of Object.keys(state.monitorCfg || {})) {
      if (!seen.has(did)) out.unk++;
    }
    return out;
  };
  const replayRestore = () => {
    if (!replayActive) return;
    for (const [did, ms] of Object.entries(replayActive.saved || {})) {
      if (ms) state.monitorStatus[did] = ms; else delete state.monitorStatus[did];
    }
    // 还原进入回放前的叠加开关偏好
    if (replayActive.overlayPrev != null) { try { localStorage.setItem(MON_OVERLAY_KEY, replayActive.overlayPrev); } catch (e) { /* ignore */ } }
    replayActive = null;
    const btn = document.getElementById('urToggle');
    if (btn) { btn.textContent = '进入回放'; }
    const lbl = document.getElementById('urTime');
    if (lbl) lbl.textContent = '已退出回放，画布恢复实时监控状态';
    syncMonOverlay();
  };
  const openUptimeReplay = async () => {
    if (!window.topoMonitor || !window.topoMonitor.uptime) { toast('历史回放需要桌面版（Electron）环境'); return; }
    let series = null;
    try {
      const r = await window.topoMonitor.uptime();
      if (!r || !r.ok || !r.series) { toast('暂无在线率采样数据（先开启设备监控的在线探测）'); return; }
      series = r.series;
    } catch (e) { toast('读取在线率采样失败'); return; }
    const keys = Object.keys(series);
    if (!keys.length) { toast('暂无在线率采样数据（先开启设备监控的在线探测）'); return; }
    let lo = Infinity, hi = -Infinity;
    for (const k of keys) for (const s of (series[k] || [])) { if (s[0] < lo) lo = s[0]; if (s[0] > hi) hi = s[0]; }
    if (!Number.isFinite(lo) || !Number.isFinite(hi)) { toast('暂无在线率采样数据'); return; }
    replayRestore();
    const STEP = 600000;
    const max = Math.floor(hi / STEP) * STEP;
    const min = Math.max(lo - STEP, max - 7 * 86400000);
    const rootNode = $('#modalRoot');
    const ov = document.createElement('div');
    ov.className = 'overlay';
    ov.innerHTML = `
      <div class="modal ws-dialog" role="dialog" style="width:640px">
        <h3>监控历史回放</h3>
        <div class="m-sub">拖动时间轴查看过去 7 天任意时刻的<b>设备在线状态</b>（开启「监控状态叠加」后节点角标随回放着色）。数据取在线率 10 分钟采样；进入回放不影响实时监控，退出即还原。</div>
        <div class="frow"><label>时刻</label>
          <input id="urSlider" type="range" min="${min}" max="${max}" step="${STEP}" value="${max}" style="width:100%"/>
        </div>
        <div class="frow" id="urTime" style="font-weight:600"></div>
        <div class="m-actions">
          <button type="button" class="tb primary" id="urToggle">进入回放</button>
          <button type="button" class="tb" data-act="cancel">关闭</button>
        </div>
      </div>`;
    rootNode.appendChild(ov);
    ov.tabIndex = -1; ov.focus();
    const close = () => { replayRestore(); ov.remove(); };
    ov.addEventListener('pointerdown', (e) => { if (e.target === ov) close(); });
    ov.addEventListener('keydown', (e) => { if (e.key === 'Escape') { e.stopPropagation(); close(); } });
    ov.querySelector('[data-act=cancel]').onclick = close;
    const slider = ov.querySelector('#urSlider');
    const lbl = ov.querySelector('#urTime');
    const showLabel = () => {
      const at = parseInt(slider.value, 10);
      const st = replayStatesAt(series, at);
      lbl.textContent = new Date(at).toLocaleString() + '　在线 ' + st.on + ' · 离线 ' + st.off + ' · 无数据 ' + st.unk + (replayActive ? '　（回放中）' : '');
    };
    const enterReplay = () => {
      if (replayActive) { replayRestore(); return; } // replayRestore 已写「已退出回放」提示，别再被 showLabel 覆盖
      const saved = {};
      for (const did of new Set(Object.keys(state.monitorCfg || {}).concat(Object.keys(state.monitorStatus || {})))) {
        saved[did] = state.monitorStatus[did] || null;
      }
      // 记忆叠加开关原值：回放强制开启叠加，退出时还原——原本没开叠加的用户不应被静默改掉持久化偏好
      let overlayPrev = '1';
      try { overlayPrev = localStorage.getItem(MON_OVERLAY_KEY) || '0'; localStorage.setItem(MON_OVERLAY_KEY, '1'); } catch (e) { /* ignore */ }
      replayActive = { saved, at: parseInt(slider.value, 10), overlayPrev };
      const btn = ov.querySelector('#urToggle');
      btn.textContent = '退出回放';
      applyReplay();
    };
    let applyTimer = 0;
    const applyReplay = () => {
      if (!replayActive) return;
      clearTimeout(applyTimer);
      applyTimer = setTimeout(async () => {
        if (!replayActive) return;
        const at = parseInt(slider.value, 10);
        replayActive.at = at;
        const st = replayStatesAt(series, at);
        for (const did of Object.keys(replayActive.saved)) {
          const s = st.states[did];
          if (s) state.monitorStatus[did] = { state: s, perHost: {}, text: '历史回放' };
          else delete state.monitorStatus[did];
        }
        syncMonOverlay();
        lbl.textContent = new Date(at).toLocaleString() + '　在线 ' + st.on + ' · 离线 ' + st.off + ' · 无数据 ' + st.unk + '　（回放中）';
      }, 120);
    };
    slider.addEventListener('input', showLabel);
    slider.addEventListener('change', () => { if (replayActive) applyReplay(); });
    ov.querySelector('#urToggle').onclick = enterReplay;
    showLabel();
  };


  /* ---- 拓扑画布链路流量叠加（监控 ▾ 开关，localStorage 记忆）：连线中点徽标显示实时利用率。
     数据取各设备 SNMP ifTable 采样速率（monitor:iftraffic 推送），按「设备 + 跨厂家规范化接口名」
     对齐连线两端（U.buildLinkFlow）：绿 <50% / 橙 <80% / 红 ≥80%，接口 DOWN 灰显，采样过期灰显 ---- */
  const LINK_FLOW_KEY = 'nettopo.linkFlow';
  const linkFlowOn = () => { try { return localStorage.getItem(LINK_FLOW_KEY) === '1'; } catch (e) { return false; } };
  let linkFlowRaf = 0;
  const FLOW_MBPS = (v) => v == null ? '—' : (v >= 1e6 ? (v / 1e6).toFixed(v >= 1e7 ? 0 : 1) + ' Gbps' : v >= 1000 ? (v / 1000).toFixed(1) + ' Mbps' : Math.round(v) + ' Kbps');
  const flowBadge = (d) => {
    if (d.oper === 'down') return { cls: 'down', text: 'DOWN' };
    if (d.stale) return { cls: 'stale', text: d.util != null ? Math.min(999, Math.round(d.util * 100)) + '%' : '—' };
    if (d.util == null) return { cls: 'none', text: '—' };
    const p = d.util * 100;
    return { cls: p >= 80 ? 'crit' : p >= 50 ? 'warn' : 'ok', text: (p >= 100 ? '≥100' : Math.round(p)) + '%' };
  };
  /** 连线徽标锚点：直角模式沿折线取弧长中点（与线段重合），直线模式取两端中点（流量/协议徽标共用） */
  const linkMid = (q) => {
    if (q.pts) {
      const segs = []; let total = 0;
      for (let i = 1; i < q.pts.length; i++) { const L = Math.hypot(q.pts[i][0] - q.pts[i - 1][0], q.pts[i][1] - q.pts[i - 1][1]); segs.push(L); total += L; }
      let t = total / 2;
      let mx = q.pts[q.pts.length - 1][0], my = q.pts[q.pts.length - 1][1];
      for (let i = 1; i < q.pts.length; i++) {
        if (t <= segs[i - 1]) { const r = segs[i - 1] ? t / segs[i - 1] : 0; mx = q.pts[i - 1][0] + (q.pts[i][0] - q.pts[i - 1][0]) * r; my = q.pts[i - 1][1] + (q.pts[i][1] - q.pts[i - 1][1]) * r; break; }
        t -= segs[i - 1];
      }
      return { mx, my };
    }
    return { mx: (q.x1 + q.x2) / 2, my: (q.y1 + q.y2) / 2 };
  };
  /* 徽标 title 文本缓存：键为 linkId+采样时间戳——拖拽/缩放期间位置变而采样不变，
   * toLocaleTimeString 等字符串拼装每帧每链路重算纯浪费；容量超界整体清空（下一采样自然重建） */
  const flowTitleCache = new Map();
  const syncLinkFlow = () => {
    if (linkFlowRaf || !window.topoMonitor) return;
    linkFlowRaf = requestAnimationFrame(() => {
      linkFlowRaf = 0;
      const layer = renderer.linkLayer;
      if (!layer) return;
      for (const old of [...layer.querySelectorAll('.flow-badge')]) old.remove();
      if (!linkFlowOn()) return;
      const geom = U.linkGeom(state.nodes, state.links, { ortho: !!renderer.orthoLinks });
      const data = U.buildLinkFlow(state.nodes, state.links, state.linkFlow, { now: Date.now() });
      const z = 1 / (renderer.zoom || 1);
      const NS = 'http://www.w3.org/2000/svg';
      const nameById = new Map(state.nodes.map(n => [n.id, n.name]));
      for (const l of state.links) {
        const d = data[l.id], q = geom[l.id];
        if (!d || !q) continue;
        // 徽标锚点取走线中点（直角模式沿折线取弧长中点，与线段重合）
        const { mx, my } = linkMid(q);
        const bd = flowBadge(d);
        const g = document.createElementNS(NS, 'g');
        g.setAttribute('class', 'flow-badge ' + bd.cls);
        g.setAttribute('transform', 'translate(' + mx + ' ' + my + ') scale(' + z + ')');
        const rect = document.createElementNS(NS, 'rect');
        const txt = document.createElementNS(NS, 'text');
        txt.setAttribute('text-anchor', 'middle');
        txt.setAttribute('dominant-baseline', 'central');
        txt.textContent = bd.text;
        const w = Math.max(30, U.measureText(bd.text, 10) + 12);
        rect.setAttribute('x', String(-w / 2)); rect.setAttribute('y', '-9');
        rect.setAttribute('width', String(w)); rect.setAttribute('height', '18'); rect.setAttribute('rx', '9');
        g.appendChild(rect); g.appendChild(txt);
        const tk = l.id + '|' + (d.ts || 0) + '|' + (nameById.get(l.a) ?? l.a ?? '') + '|' + (nameById.get(l.b) ?? l.b ?? '');
        let title = flowTitleCache.get(tk);
        if (title == null) {
          if (flowTitleCache.size > state.links.length * 4 + 64) flowTitleCache.clear();
          const nm = (id) => nameById.has(id) ? nameById.get(id) : (id || '');
          title = nm(l.a) + (l.aIf ? ' ' + l.aIf : '') + ' ⇄ ' + nm(l.b) + (l.bIf ? ' ' + l.bIf : '')
            + '\n↓ ' + FLOW_MBPS(d.inBps == null ? null : d.inBps / 1000) + ' · ↑ ' + FLOW_MBPS(d.outBps == null ? null : d.outBps / 1000)
            + (d.speedBps ? '（基准 ' + FLOW_MBPS(d.speedBps / 1000) + '）' : '')
            + (d.ts ? '\n采样 ' + new Date(d.ts).toLocaleTimeString() + (d.stale ? '（已过期）' : '') : '');
          flowTitleCache.set(tk, title);
        }
        const tt = document.createElementNS(NS, 'title');
        tt.textContent = title;
        g.appendChild(tt);
        layer.appendChild(g);
      }
    });
  };
  /** 开启叠加时预填最新采样（等下一轮 ifTable 采集前先有数据）：复用监控中心 ifHistory 数据 */
  const seedLinkFlow = async () => {
    if (!window.topoMonitor || !window.topoMonitor.overview || !window.topoMonitor.ifHistory) return;
    try {
      const o = await window.topoMonitor.overview();
      if (!o || !o.ok) return;
      for (const j of (o.jobs || [])) {
        const did = j.deviceId || deviceIdFromMonitorKey(j.key);
        if (!did || state.linkFlow[did]) continue;
        const r = await window.topoMonitor.ifHistory(j.key);
        const hist = (r && r.ok && r.hist) || [];
        const last = hist[hist.length - 1];
        if (last && last.ifs) state.linkFlow[did] = { ts: last.ts, ifs: last.ifs };
      }
      syncLinkFlow();
    } catch (e) { /* ignore */ }
  };
  if (window.topoMonitor && window.topoMonitor.onIfTraffic) {
    window.topoMonitor.onIfTraffic((info) => {
      if (!info) return;
      const did = info.deviceId || deviceIdFromMonitorKey(info.key);
      if (!did) return;
      state.linkFlow[did] = { ts: info.ts, ifs: info.ifs || [] };
      if (linkFlowOn()) syncLinkFlow();
    });
  }
  renderer.onAfterUpdate = () => syncLinkFlow();
  if (linkFlowOn()) seedLinkFlow();
  // 供 __topo 顶层导出桥接（e2e/调试用）
  globalThis.__linkFlow = { sync: () => syncLinkFlow(), seed: () => seedLinkFlow() };

  /* ---- 拓扑画布三层协议视图叠加（监控 ▾ 诊断与协议 ▸ 三层邻居与协议视图）：
     在已匹配到连线的邻接上画徽标（BGP AS65002 Established / OSPF Full），异常红闪；
     数据由 openProtoNeighbors 采集后经 __protoView.set 注入，与「路径高亮」共用同一套高亮 ---- */
  let protoViewData = null;
  let protoRaf = 0;
  let protoDrawn = false; // 当前是否已画有徽标：无数据且无徽标时早退，不再每帧空扫 querySelectorAll
  const syncProtoView = () => {
    if (protoRaf) return;
    protoRaf = requestAnimationFrame(() => {
      protoRaf = 0;
      const layer = renderer.linkLayer;
      if (!layer) return;
      if (!protoViewData || !protoViewData.linkBadges) {
        if (!protoDrawn) return;
        protoDrawn = false;
        for (const old of [...layer.querySelectorAll('.proto-badge')]) old.remove();
        return;
      }
      protoDrawn = true;
      for (const old of [...layer.querySelectorAll('.proto-badge')]) old.remove(); // 先清旧再画新（位置随拖拽/缩放更新）
      const geom = U.linkGeom(state.nodes, state.links, { ortho: !!renderer.orthoLinks });
      const z = 1 / (renderer.zoom || 1);
      const NS = 'http://www.w3.org/2000/svg';
      for (const l of state.links) {
        const b = protoViewData.linkBadges[l.id], q = geom[l.id];
        if (!b || !q) continue;
        const { mx, my } = linkMid(q);
        const label = String(b.label || '').slice(0, 42);
        const g = document.createElementNS(NS, 'g');
        // 与流量徽标同处连线中点会重叠：协议视图上移 14px 避让
        g.setAttribute('class', 'proto-badge ' + (b.stateOk ? 'ok' : 'bad'));
        g.setAttribute('transform', 'translate(' + mx + ' ' + (my - 14) + ') scale(' + z + ')');
        const rect = document.createElementNS(NS, 'rect');
        const txt = document.createElementNS(NS, 'text');
        txt.setAttribute('text-anchor', 'middle');
        txt.setAttribute('dominant-baseline', 'central');
        txt.textContent = label;
        const w = Math.max(34, U.measureText(label, 10) + 12);
        rect.setAttribute('x', String(-w / 2)); rect.setAttribute('y', '-9');
        rect.setAttribute('width', String(w)); rect.setAttribute('height', '18'); rect.setAttribute('rx', '9');
        g.appendChild(rect); g.appendChild(txt);
        const tt = document.createElementNS(NS, 'title');
        tt.textContent = label + (b.stateOk ? '（邻居状态正常）' : '（存在未建立/异常邻居）');
        g.appendChild(tt);
        layer.appendChild(g);
      }
    });
  };
  globalThis.__protoView = {
    set: (data) => {
      protoViewData = data || null;
      if (data) renderer.highlightPath(data.nodeIds || [], data.linkIds || []);
      else renderer.clearPath();
      syncProtoView();
    },
    clear: () => { protoViewData = null; syncProtoView(); try { renderer.clearPath(); } catch (e) { /* ignore */ } },
    sync: () => syncProtoView()
  };
  const prevAfterUpdate = renderer.onAfterUpdate;
  renderer.onAfterUpdate = () => { try { if (prevAfterUpdate) prevAfterUpdate(); } catch (e) { /* 流量叠加异常不阻断协议视图 */ } syncProtoView(); };
  // 节点随画布操作重建后自动补挂角标（监听节点层子树变化，rAF 去抖）
  if (renderer.nodeLayer && typeof MutationObserver !== 'undefined') {
    new MutationObserver(() => syncMonOverlay()).observe(renderer.nodeLayer, { childList: true });
  }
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

TopoApp.features.wire = { wire };
TopoApp.fns.wire = wire;
})();
