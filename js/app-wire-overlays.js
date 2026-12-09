// @ts-check
/* ============================================================
 * NetTopo app-wire-overlays.js —— 画布叠加：监控状态角标、历史回放、链路流量、协议视图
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

function wireOverlays() {
  const renderer = TopoApp.core.renderer;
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
        // 同一设备可能有多个管理地址：按 host 合并到已有 perHost，不能整体覆盖成只剩最后一个地址
        const ms = state.monitorStatus[did] || { state: null, text: '', perHost: {} };
        if (!ms.perHost || typeof ms.perHost !== 'object') ms.perHost = {};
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
  return { MON_OVERLAY_KEY, LINK_FLOW_KEY, monOverlayOn, seedMonOverlay, syncMonOverlay,
    openUptimeReplay, linkFlowOn, seedLinkFlow, syncLinkFlow };
}
TopoApp.features.wireOverlays = { wireOverlays };
})();
