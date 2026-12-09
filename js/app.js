// @ts-check
/* ============================================================
 * NetTopo app.js —— 应用主逻辑
 * ============================================================ */
(function () {
'use strict';
// 核心基础设施（别名 / localStorage 兜底 / 全局状态）见 js/app-core.js（阶段 0 抽出）
const { U, M, Layout, $, $$, T, lsGet, lsSet, state, sheetUndoStore } = TopoApp.core;
// 跨模块共享常量：监控机密字段清单（由 app-monitor-core.js 导出，调试钩子脱敏用）
const { MON_SECRET_FIELDS } = TopoApp.features.monitorCore;
// 撤销/重做见 js/app-history.js（阶段 1 抽出）
const { snapshot, restore, pushUndo, undo, redo, updateUndoBtns } = TopoApp.features.history;
// 选中与选中详情卡片见 js/app-selection.js（阶段 1 抽出）
const { select, centerOn, renderSelCard } = TopoApp.features.selection;
// 侧栏面板、统计与图例见 js/app-panel.js（阶段 1 抽出）
const { refreshAll, updateStats, panelSigOf, refreshPanel, updateLegend } = TopoApp.features.panel;
// 本地持久化与刷新恢复见 js/app-persist.js（阶段 1 抽出）
const { saveView, saveGraph, normView, restoreGraph } = TopoApp.features.persist;
// 主题、侧栏与界面缩放见 js/app-theme.js（阶段 1 抽出）
const { setPanelOff, togglePanel, initResponsivePanel, applyTheme, toggleTheme, applyUiZoom, setUiZoom } = TopoApp.features.theme;
// 下拉菜单、弹窗、提示与右键菜单见 js/app-ui.js（阶段 1 抽出）
const { dropItemHtml, closeDropSub, openDropSub, showDropSub, closeDropSubs, bindDropItems,
  openDrop, closeDrop, installDialogA11y, openModal, toast, confirmBox, resetNodeSize,
  openCtx, closeCtx, showTooltip, posTooltip, hideTooltip } = TopoApp.features.ui;
// 本机诊断工具箱与内置网络服务见 js/app-diag-tools.js / app-net-services.js（阶段 2 抽出）
const { openDiagTools } = TopoApp.features.diagTools;
const { openNetServices, nodeBySvcIp } = TopoApp.features.netServices;
// 机柜视图、类型管理、帮助/关于与在线升级见 js/app-misc.js（阶段 2 抽出）
const { openRackView, openTypeManager, openHelp, openAbout } = TopoApp.features.misc;
// SLA / 巡检 / 工作台 / 规划核对 / 端口台账 / 取证 / 容量见 js/app-reports.js（阶段 2 抽出）
const { openSlaReport, openInspectionReport, openWorkbench, openPlanCheck,
  openPortLedger, openEvidenceCenter, openCapacityReport } = TopoApp.features.reports;
// 监控日志 / 配置备份中心 / 跨设备对比 / 配置检索见 js/app-monitor-views.js（阶段 2 抽出）
const { openMonitorLogs, openConfigBackups, openConfigSearch, openConfigCrossDiff } = TopoApp.features.monitorViews;
// 配置下发 / 合规 / 基线包 / 配置生成见 js/app-config-ops.js（阶段 2 抽出）
const { openConfigIgnoreRules, deployTargetsOf, openConfigDeploy, openDeployHistory,
  cfgVendorOptionList, openConfigGen, openTeamPackImport, openComplianceCheck } = TopoApp.features.configOps;
// 告警依赖 / 等级提示音 / 链路监测见 js/app-alerting.js（阶段 2 抽出）
const { addLinkTasksForAllLinks, aggregateMonitorState, aggregateMonitorText, alertLevelName,
  alertLevelOf, alertLevelRank, alertTopologySnapshot, deviceIdFromMonitorKey, linkBadgeHtml,
  linkOverlayOn, linkSegsHtml, linkStateText, linkStatusOf, linkTaskOf, linkTasks,
  loadLinkTasks, openAlertSoundConfig, openLinkMonitor, openWebhookConfig, playAlertSound,
  pushAlertTopology, reconcileLinkMon, scheduleAlertTopology, syncLinkMonOverlay,
  syncLinkStatus } = TopoApp.features.alerting;
// MAC/ARP / 巡检 / 发现 / 三层邻居 / IPAM / 二层推断见 js/app-proto.js（阶段 2 抽出）
const { openBatchInspect, openIpam, openL2Infer, openMacTrace, openOnboardWizard,
  openProtoNeighbors, openTopoDiscovery, protoWatchStart } = TopoApp.features.proto;
// 设备静默监控 / 监控配置 / 监控中心见 js/app-monitor-core.js（阶段 2 抽出）
const { applyMonitor, autoCollectEvidence, autoEvidenceEnabled, encryptSecretValue,
  loadMonitorCfg, monitorBadgeHtml, monitorBridge, monitorKey, muteAlertsFor,
  normalizeMonitorHosts, openBatchMonitor, openMonitorCenter, openMonitorConfig,
  openSnmpV3SecretDialog, reconcileMonitors, saveMonitorCfg, secureBridge,
  setAutoEvidence, stopMonitorForNode, syncMonitorStatus, transformHostSecrets } = TopoApp.features.monitorCore;
// AI 解析 / 设置 / 巡检日报 / 历史记录见 js/app-ai.js（阶段 2 抽出）
const { openAiSettings, openAiDailySchedule, openAiAnalysis, openAiHistory } = TopoApp.features.ai;
// 导入导出 / 工程文件 / 多图纸 / 自动备份 / 底图见 js/app-project.js（阶段 2 抽出）
const { handleImport, loadGraph, openNeighborImport, monitorCredOf, trustedFpOf, rememberTrustedFp,
  openProjectDiff, openAutoBackup, setupAutoBackup, sheetStash, allSheetNodes, refreshSheets,
  switchSheet, addSheet, renameSheet, removeSheet, exportCSV, exportXlsx, exportInventory,
  exportInteractiveHtml, exportVisio, exportPdf, copyImageToClipboard, openImageExport,
  currentComplianceRules, saveProject, loadProject, openBackupManager, newGraph, applyUnderlay,
  openUnderlayPanel } = TopoApp.features.project;
// 画布编辑 / 模板 / 对齐 / 区域 / 剪贴板 / 模式 / 显示 / 大屏 / 故障模拟见 js/app-edit.js（阶段 2 抽出）
const { openTemplatePicker, openAlign, openRename, openCustomFields, addTextAt, editText, deleteText,
  addRegionAt, editRegion, copySelection, pasteClipboard, selectAllNodes, nudgeSelection,
  abortNudgeMerge, deleteSelection, batchEditNodes, batchEditLinks, batchLinkAgg, setMode,
  handleModeClick, setHint, toggleLabels, toggleHideTerminals, toggleSubnets, setPlanView, togglePlan,
  openDashboard, toggleLinkDown, clearDownLinks, clearPathHl, editNode, deleteNode, addNodeAt,
  editLink, deleteLink, fallbackCopy } = TopoApp.features.edit;
// 接口总表 / 网段 / 路径 / 单点故障 / 拓扑校验见 js/app-analysis.js（阶段 2 抽出）
const { openIfTable, focusNodeIds, openSubnetAnalysis, openPathAnalysis, openSpofAnalysis,
  openImpactAnalysis, runValidation } = TopoApp.features.analysis;
// 自动布局 / 布局预设 / IP 规划 / 批量改段 / 子网计算见 js/app-ip-tools.js（阶段 2 抽出）
const { autoLayout, viewCenter, applyLayoutPreset, openIpPlan, openIpRenumber,
  openSubnetCalc, exportReport } = TopoApp.features.ipTools;
// 快速搜索 / 命令面板与统一凭据库见 js/app-search.js / app-credentials.js（阶段 2 抽出）
const { openQuickSearch, closeQuickSearch, renderQsList, qsJump, quickSearchNext,
  qsInputChanged, openCommandPalette, initCommandPalette } = TopoApp.features.search;
const { openCredManager, getCredCache, loadCreds, credOptionsHtml, credPickerHtml,
  bindCredPicker, credPoolHtml, bindCredPool, hydrateCredPickers } = TopoApp.features.credentials;
// 事件接线见 js/app-wire.js（阶段 5 抽出）
const { wire } = TopoApp.features.wire;
// 过渡桥：仍留在本文件的公共函数注册给已抽出模块（阶段 1，随抽离逐步缩减）
Object.assign(TopoApp.fns, {
  loadMonitorCfg, syncMonitorStatus, protoWatchStart,
  openWebShell, openDeviceWeb,
  setLayoutCancel, getLayoutCancel
});
let layoutCancel = false;
/** 供已抽出模块取消进行中的自动布局（layoutCancel 是可变原始值，不能按引用捕获） */
function setLayoutCancel(v) { layoutCancel = !!v; }
function getLayoutCancel() { return layoutCancel; }

U.loadCustomTypes(); // 恢复自定义设备类型
U.loadCustomCfgTemplates(); // 恢复自定义配置模板
U.loadDeviceFields();       // 恢复设备自定义字段定义（责任人/部门/资产编号/维保/机柜/U 位…）

const renderer = new TopoRender($('#svg'), {
  onDown(e, kind, id) {
    hideTooltip();
    if (state.mode === 'link' || state.mode === 'place') {
      e.preventDefault();
      handleModeClick(e, kind, id);
      return false;
    }
    if (kind === 'region') {
      // 区域不参与选中模型：只记录拖拽前快照（拖动结束若移动则入撤销栈）
      state._dragPre = snapshot();
      return true;
    }
    if (kind !== 'bg') select(kind, id, { center: false, multi: e.ctrlKey || e.metaKey, extend: e.shiftKey });
    // 记录拖拽前的状态，拖动结束时用于撤销（文本框与节点同样可拖动，均须有快照）
    state._dragPre = (kind === 'node' || kind === 'text') ? snapshot() : null;
    return true;
  },
  onBoxSelect(ids) {
    if (!ids.length) { select(null, null); return; }
    state.sel = { kind: 'node', id: ids[ids.length - 1] };
    renderSelCard();
    refreshPanel();
  },
  onDbl(kind, id) { kind === 'node' ? editNode(id) : (kind === 'region' ? editRegion(id) : (kind === 'text' ? editText(id) : editLink(id))); },
  onCtx(e, kind, id) { openCtx(e, kind, id); },
  onDrag() {},
  onDragEnd(id, moved) {
    if (moved && state._dragPre) pushUndo(state._dragPre); // 拖拽前快照
    state._dragPre = null;
    refreshPanel();
  },
  // 节点手动缩放（右下角手柄）：与拖动同口径走 _dragPre 快照撤销
  onNodeResizeStart(id) { state._dragPre = snapshot(); },
  onNodeResizeEnd(id, moved) {
    if (moved && state._dragPre) pushUndo(state._dragPre);
    state._dragPre = null;
    refreshPanel();
  },
  onBgClick() { if (state.mode === 'normal') select(null, null); },
  onHover(e, kind, id) { showTooltip(e, kind, id); },
  onHoverOut() { hideTooltip(); },
  onGroupRename(key, cur) {
    openModal({
      title: '子网分组命名',
      sub: '留空则恢复为网段名',
      fields: [{ name: 'name', label: '分组名称', value: state.subnetNames[key] || '', ph: '例如：核心区' }],
      submit: '确定',
      onSubmit: (v) => {
        pushUndo(); // 分组命名是图数据变更（snapshot 含 subnetNames），须可撤销
        if (!String(v.name).trim()) delete state.subnetNames[key];
        else state.subnetNames[key] = String(v.name).trim();
        renderer.setSubnetView(state.showSubnets, state.subnetNames);
        saveGraph();
      }
    });
  },
  onView(z) {
    $('#zVal').textContent = Math.round(z * 100) + '%';
    // 视图平移/缩放写独立的轻量键（几十字节）：此前走 saveGraph 会把整图（大规模时 MB 级）
    // 重新序列化落盘，每次平移/缩放手势结束都卡一下
    saveView();
  }
});
// 共享引用：供后续抽出的功能模块访问同一个渲染器实例
TopoApp.core.renderer = renderer;
// 显示开关初始状态
renderer.showLabels = state.showLabels;
renderer.hideTerminals = state.hideTerminals;
renderer.showSubnets = state.showSubnets;
renderer.subnetNames = state.subnetNames;
renderer.planView = state.planView;
setupAutoBackup(); // 自动备份（若有配置）
loadCreds();       // 预热统一凭据库清单（各采集/下发面板首帧即可列出档案；失败静默，面板回落手工输入）

/* ================= 选中 ================= */
// 已抽出到 js/app-selection.js（阶段 1）：select / centerOn

// 已抽出到 js/app-search.js（阶段 2）：快速搜索 / 命令面板


/* ================= 撤销 / 重做 ================= */
// 已抽出到 js/app-history.js（阶段 1），此处仅保留共享引用说明

// 已抽出到 js/app-project.js（阶段 2）：导入


// 已抽出到 js/app-project.js（阶段 2）：从邻居表导入 / 凭据匹配


// 已抽出到 js/app-credentials.js（阶段 2）：统一凭据库



// 已抽出到 js/app-ip-tools.js（阶段 2）：自动布局 / 布局预设 / IP 规划 / 批量改段 / 子网计算




/* ================= 弹窗 ================= */

// 已抽出到 js/app-ui.js（阶段 1）：下拉菜单 / 弹窗 / toast / 确认框 / 右键菜单 / 悬停提示


/* ================= 选中详情卡片 ================= */
// 已抽出到 js/app-selection.js（阶段 1）：renderSelCard（选中详情卡片）

/* ================= 面板 ================= */
// 已抽出到 js/app-panel.js（阶段 1）：refreshAll / updateStats / refreshPanel / updateLegend


/* ================= 持久化（刷新自动恢复） ================= */
// 已抽出到 js/app-persist.js（阶段 1）：saveView / saveGraph / normView / restoreGraph


/* ================= 主题 ================= */
// 已抽出到 js/app-theme.js（阶段 1）：setPanelOff / togglePanel / initResponsivePanel / applyTheme / toggleTheme / applyUiZoom / setUiZoom


// 已抽出到 js/app-misc.js（阶段 2）：openTypeManager（设备类型管理）


// 已抽出到 js/app-misc.js（阶段 2）：openHelp / openAbout


// 已抽出到 js/app-misc.js（阶段 2）：runUpdateCheck / openReleasePage / showUpdateDialog



/* ================= 事件接线 ================= */
// 事件接线已迁出到 js/app-wire.js（阶段 5）：wire()

/* 诊断条（F2 调试）已移除：常驻 setInterval 与全局捕获监听不再随生产包发布；
 * 需要排查交互问题时可在控制台临时挂载等价监听 */

/* ================= 设备管理 Web 页（独立窗口多标签，不锁定主界面） ================= */
function openDeviceWeb(id) {
  const n = state.nodes.find(x => x.id === id);
  if (!n) return;
  if (!window.topoWeb) { toast('打开设备管理页面需要桌面版（Electron）环境'); return; }
  const url = String(n.web || '').trim();
  if (!url) { toast(`设备「${n.name}」未设置管理 Web 页 URL，请在编辑设备中添加`); return; }
  if (!/^https?:\/\//i.test(url)) { toast('管理 Web 页 URL 必须以 http:// 或 https:// 开头'); return; }
  window.topoWeb.open(url, n.name).then((res) => {
    if (res && res.ok) toast(`已在「设备管理页」窗口打开 ${n.name} 的管理页面（多标签，不锁定主界面）`);
    else toast((res && res.error) || '无法打开管理页面');
  }).catch(() => toast('无法打开管理页面'));
}

// 已抽出到 js/app-monitor-core.js（阶段 2）：设备静默监控 / 监控配置 / 批量监控


/* ================= 二层拓扑推断（SNMP BRIDGE-MIB） =================
 * 覆盖不开 LLDP/CDP 的设备：读各交换机的网桥转发表（dot1dTpFdbTable + dot1dBasePortIfIndex），
 * 按「同一批 MAC 只出在这一对端口上」反推链路；桥地址命中给最强证据。推断判据与解析都在
 * js/l2-topo.js 的纯函数里（单测覆盖）；采集走 diag:snmp-walk（v2c/v3 都支持）。
 * 推断链路合并进拓扑时带 inferred 标记：画布上虚线显示并与实测链路区分（不会冒充实测结果）。 */
const L2 = globalThis.TopoL2;   // 二层推断纯逻辑（js/l2-topo.js，双形态导出）

// 已抽出到 js/app-project.js（阶段 2）：机房平面图底图





/* ================= Web Shell ================= */
function openWebShell(id) {
  const n = state.nodes.find(x => x.id === id);
  if (!n) return;
  if (!window.topoShell) { toast('Web Shell 需要桌面版（Electron）环境'); return; }
  /** @type {any} 上次 Web Shell 连接参数（本地记忆） */
  let saved = null;
  try { saved = JSON.parse(localStorage.getItem('topoShellCfg') || 'null'); } catch (e) { saved = null; }
  saved = saved || {};
  const root = $('#modalRoot');
  const ov = document.createElement('div');
  ov.className = 'overlay';
  ov.innerHTML = `
    <div class="modal ws-dialog" role="dialog" style="width:440px">
      <h3>Web Shell — ${U.escHtml(n.name)}</h3>
      <div class="m-sub">通过 SSH 或 Telnet 连接设备的管理口地址${U.nodeMgmts(n).length ? ` <b class="ws-mgmt">${U.escHtml(U.nodeMgmts(n)[0])}</b>${U.nodeMgmts(n).length > 1 ? `（共 ${U.nodeMgmts(n).length} 个，可下拉选择）` : ''}` : '（该设备未设置管理地址，请手动填写）'}。连接后将在独立的「Web Shell」窗口以标签页显示，主界面可继续操作。</div>
      <div class="frow">
        <label>连接协议</label>
        <select id="wsProto">
          <option value="ssh"${(saved.protocol || 'ssh') === 'ssh' ? ' selected' : ''}>SSH（默认端口 22）</option>
          <option value="telnet"${saved.protocol === 'telnet' ? ' selected' : ''}>Telnet（默认端口 23）</option>
        </select>
      </div>
      <div class="frow">
        <label>主机 / 管理口</label>
        ${U.nodeMgmts(n).length > 1
          ? `<select id="wsHost">${U.nodeMgmts(n).map(m => `<option value="${U.escHtml(m)}">${U.escHtml(m)}</option>`).join('')}</select>`
          : `<input id="wsHost" type="text" placeholder="例如 10.255.0.1" value="${U.escHtml(n.mgmt || '')}" autocomplete="off"/>`}
      </div>
      <div class="frow"><div class="frow-inline">
        <div class="frow"><label>端口</label><input id="wsPort" type="number" min="1" max="65535" value="${U.escHtml(saved.port || '')}"/></div>
        <div class="frow"><label>用户名</label><input id="wsUser" type="text" placeholder="admin" value="${U.escHtml(saved.username || 'admin')}" autocomplete="off"/></div>
      </div></div>
      <div class="frow"><div class="frow-inline">
        <div class="frow"><label>输出编码</label>
          <select id="wsEnc">
            <option value="utf8"${(saved.encoding || 'utf8') === 'utf8' ? ' selected' : ''}>UTF-8（默认）</option>
            <option value="gbk"${saved.encoding === 'gbk' ? ' selected' : ''}>GBK（老设备 / 中文环境）</option>
          </select>
        </div>
        <div class="frow"><label>SSH 认证</label>
          <select id="wsAuth"><option value="password">密码</option><option value="key">私钥</option></select>
        </div>
      </div></div>
      <div class="frow"><div class="frow-inline">
        <div class="frow" style="flex:1"><label>私钥口令（可空）</label>
          <input id="wsKeyPass" type="password" autocomplete="new-password"/>
        </div>
      </div></div>
      <div class="frow" id="wsKeyRow" style="display:none">
        <label>私钥（OpenSSH / PEM / PKCS#8，粘贴或导入）</label>
        <textarea id="wsKey" rows="4" placeholder="-----BEGIN OPENSSH PRIVATE KEY-----"></textarea>
        <div style="margin-top:6px"><button type="button" class="tb" id="wsKeyFile">导入私钥文件…</button></div>
      </div>
      <div class="frow" id="wsPassRow">
        <label>密码</label>
        <input id="wsPass" type="password" placeholder="SSH 密码；Telnet 通常可留空" autocomplete="new-password"/>
      </div>
      <div class="frow"><label style="display:flex;align-items:center;gap:6px"><input id="wsJumpOn" type="checkbox"/> 经跳板机连接（仅 SSH 目标生效）</label></div>
      <div class="frow" id="wsJumpWrap" style="display:none"><div class="frow-inline">
        <div class="frow"><label>跳板地址</label><input id="wsJumpHost" type="text" placeholder="堡垒机/跳板 IP" autocomplete="off"/></div>
        <div class="frow"><label>跳板端口</label><input id="wsJumpPort" type="number" min="1" max="65535" placeholder="22"/></div>
        <div class="frow"><label>跳板用户名</label><input id="wsJumpUser" type="text" placeholder="admin" autocomplete="off"/></div>
        <div class="frow"><label>跳板密码</label><input id="wsJumpPass" type="password" autocomplete="new-password"/></div>
      </div></div>
      <div class="m-actions">
        <button type="button" class="tb" data-act="cancel">取消</button>
        <button type="button" class="tb primary" data-act="connect">连接</button>
      </div>
    </div>`;
  root.appendChild(ov);
  ov.tabIndex = -1; ov.focus();
  const close = () => ov.remove();
  ov.addEventListener('pointerdown', (e) => { if (e.target === ov) close(); });
  ov.querySelector('[data-act=cancel]').onclick = close;
  ov.addEventListener('keydown', (e) => { if (e.key === 'Escape') { e.stopPropagation(); close(); } });
  const protoEl = ov.querySelector('#wsProto');
  const portEl = ov.querySelector('#wsPort');
  const autoPort = () => protoEl.value === 'telnet' ? '23' : '22';
  protoEl.addEventListener('change', () => {
    const cur = portEl.value.trim();
    const otherDefault = autoPort() === '23' ? '22' : '23';
    if (!cur || cur === otherDefault) portEl.value = autoPort();
  });
  if (!portEl.value.trim()) portEl.value = autoPort();
  // 认证方式切换：私钥模式显示私钥区、隐藏密码行（Telnet 固定密码模式）
  const authEl = ov.querySelector('#wsAuth');
  const applyAuthUi = () => {
    const key = authEl.value === 'key' && protoEl.value === 'ssh';
    ov.querySelector('#wsKeyRow').style.display = key ? '' : 'none';
    ov.querySelector('#wsPassRow').style.display = (authEl.value === 'key' && protoEl.value === 'ssh') ? 'none' : '';
  };
  authEl.addEventListener('change', applyAuthUi);
  protoEl.addEventListener('change', applyAuthUi);
  const jumpOnEl = ov.querySelector('#wsJumpOn');
  jumpOnEl.addEventListener('change', () => { ov.querySelector('#wsJumpWrap').style.display = jumpOnEl.checked ? '' : 'none'; });
  ov.querySelector('#wsKeyFile').onclick = () => {
    const inp = document.createElement('input');
    inp.type = 'file'; inp.accept = '.pem,.key,.txt,.id_rsa,.ed25519,.ecdsa';
    inp.onchange = () => {
      const f = inp.files && inp.files[0];
      if (!f) return;
      const rd = new FileReader();
      rd.onload = () => { ov.querySelector('#wsKey').value = String(rd.result || ''); toast('已导入私钥：' + f.name); };
      rd.readAsText(f);
    };
    inp.click();
  };
  const doConnect = async () => {
    const cfg = {
      protocol: protoEl.value,
      host: ov.querySelector('#wsHost').value.trim(),
      port: ov.querySelector('#wsPort').value.trim(),
      username: ov.querySelector('#wsUser').value.trim(),
      password: ov.querySelector('#wsPass').value,
      encoding: ov.querySelector('#wsEnc').value === 'gbk' ? 'gbk' : 'utf8',
      title: n.name
    };
    if (cfg.protocol === 'ssh' && authEl.value === 'key') {
      cfg.privateKey = ov.querySelector('#wsKey').value.trim().slice(0, 65536);
      cfg.keyPassphrase = ov.querySelector('#wsKeyPass').value.slice(0, 1024);
      if (!cfg.privateKey) { toast('请粘贴或导入私钥（或改回密码认证）'); return; }
    }
    if (cfg.protocol === 'ssh' && jumpOnEl.checked && ov.querySelector('#wsJumpHost').value.trim()) {
      cfg.jump = {
        host: ov.querySelector('#wsJumpHost').value.trim(),
        port: ov.querySelector('#wsJumpPort').value.trim(),
        username: ov.querySelector('#wsJumpUser').value.trim(),
        password: ov.querySelector('#wsJumpPass').value,
        expectFp: trustedFpOf(ov.querySelector('#wsJumpHost').value.trim(), ov.querySelector('#wsJumpPort').value.trim())
      };
    }
    cfg.expectFp = trustedFpOf(cfg.host, cfg.port);
    if (!cfg.host) { toast('请填写主机地址（管理口 IP）'); return; }
    // 标签恢复：密码加密为 DPAPI 密文随连接参数透传（Shell 窗口保存进恢复列表，明文不落盘）
    try {
      if (cfg.password && window.topoSecure && window.topoSecure.encryptSecret) {
        const r = await window.topoSecure.encryptSecret(cfg.password);
        if (r && r.ok && r.cipher) cfg.pwdEnc = r.cipher;
      }
      if (cfg.jump && cfg.jump.password && window.topoSecure && window.topoSecure.encryptSecret) {
        const rj = await window.topoSecure.encryptSecret(cfg.jump.password);
        if (rj && rj.ok && rj.cipher) cfg.jumpPwdEnc = rj.cipher;
      }
    } catch (e) { /* 加密失败仅影响恢复列表，不影响本次连接 */ }
    try { localStorage.setItem('topoShellCfg', JSON.stringify({ protocol: cfg.protocol, port: cfg.port, username: cfg.username, encoding: cfg.encoding })); } catch (e) {}
    const btn = ov.querySelector('[data-act=connect]');
    btn.disabled = true; btn.textContent = '连接中…';
    let res;
    try { res = await window.topoShell.connect(cfg); } catch (err) { res = { ok: false, error: String(err && err.message || err) }; }
    if (!res || !res.ok) {
      btn.disabled = false; btn.textContent = '连接';
      toast((res && res.error) || '无法发起连接');
      return;
    }
    close();
    toast(`已连接 ${cfg.host}，请在「Web Shell」窗口查看（可继续操作拓扑）`);
  };
  ov.querySelector('[data-act=connect]').onclick = doConnect;
  for (const sel of ['#wsHost', '#wsPort', '#wsUser', '#wsPass']) {
    ov.querySelector(sel).addEventListener('keydown', (e) => { if (e.key === 'Enter') { e.preventDefault(); doConnect(); } });
  }
  // 弹窗动画完成后聚焦主机输入框（避免动画期间焦点被重置）
  setTimeout(() => { if (document.body.contains(ov)) ov.querySelector('#wsHost').focus(); }, 250);
}

// 已抽出到 js/app-ai.js（阶段 2）：AI 解析 / 设置 / 巡检日报 / 历史记录


/* ================= 启动 ================= */
// 版本号统一取自 U.APP_VERSION（唯一来源），并同步到界面显示
console.log('[网络拓扑管理软件] 版本 ' + U.APP_VERSION);
$('#statVer').textContent = U.APP_VERSION;
document.title = '网络拓扑管理软件 ' + U.APP_VERSION;
// 启动时强制隐藏悬浮层（避免上次会话残留的黑点/提示条）
$('#tooltip').classList.add('hidden');
$('#hintBar').classList.add('hidden');
applyTheme();
applyUiZoom(state.uiZoom, false);
wire();
initResponsivePanel();
renderer.orthoLinks = state.orthoLinks;
refreshSheets();
updateUndoBtns();
refreshAll();
setMode('normal');
restoreGraph(); // 恢复上次的拓扑（刷新不丢失）

// 自动化/调试钩子
if (typeof globalThis !== 'undefined') {
  // 脱敏副本：调试钩子/自动化不暴露设备密码（state 直出时经 Proxy 拦截 monitorCfg 返回脱敏视图）
  const maskMonitorCfg = () => {
    const out = {};
    for (const [k, v] of Object.entries(state.monitorCfg)) {
      out[k] = Object.assign({}, v, { hosts: (Array.isArray(v.hosts) ? v.hosts : []).map(h => {
        const m = Object.assign({}, h);
        for (const f of MON_SECRET_FIELDS) m[f] = (h && h[f]) ? '***' : '';
        if (m.jump && typeof m.jump === 'object') m.jump = Object.assign({}, m.jump, { password: /** @type {any} */ (h.jump) && /** @type {any} */ (h.jump).password ? '***' : '' });
        return m;
      }) });
    }
    return out;
  };
  globalThis.__topo = {
    _closeHint: () => setMode('normal'),
    state: new Proxy(state, {
      get: (t, k) => (k === 'monitorCfg' ? maskMonitorCfg() : t[/** @type {string} */ (k)]),
      set: (t, k, v) => { t[/** @type {string} */ (k)] = v; return true; }
    }),
    renderer,
    loadSample: () => loadGraph(M.textToGraph(M.SAMPLE_CSV), '示例'),
    loadGraph: (graph, msg) => loadGraph(graph, msg),
    newGraph,
    autoLayout,
    exportCSV,
    openComplianceCheck,
    exportXlsx,
    exportVisio,
    exportInteractiveHtml,
    exportPdf,
    openMonitorConfig,
    openMonitorCenter,
    openWorkbench,
    openEvidenceCenter,
    openConfigSearch,
    openCapacityReport,
    openPortLedger,
    openPlanCheck,
    setPlanView,
    togglePlan,
    openAlertSoundConfig,
    alertLevelOf,
    openLinkMonitor,
    addLinkTasksForAllLinks,
    reconcileLinkMon,
    syncLinkMonOverlay,
    openMonitorLogs,
    openConfigBackups,
    openConfigDeploy,
    openDeployHistory,
    openCredManager,
    openOnboardWizard,
    openTeamPackImport,
    openSlaReport,
    openInspectionReport,
    openL2Infer,
    openUnderlayPanel,
    applyUnderlay,
    alertTopology: () => alertTopologySnapshot(),
    openMacTrace,
    openBatchInspect,
    loadCreds,
    openTopoDiscovery,
    openIpam,
    openProtoNeighbors,
    openCustomFields,
    openRackView,
    editNode,
    openNetServices,
    openAiSettings,
    openAiAnalysis,
    openAiHistory,
    syncMonOverlay: () => { try { globalThis.__monOverlay && globalThis.__monOverlay.sync(); } catch (e) { /* ignore */ } },
    seedMonOverlay: () => { try { globalThis.__monOverlay && globalThis.__monOverlay.seed(); } catch (e) { /* ignore */ } },
    applyMonitor,
    reconcileMonitors,
    monitorStatus: state.monitorStatus,
    monitorCfg: maskMonitorCfg()
  };
}
})();
