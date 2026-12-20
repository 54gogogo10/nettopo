// @ts-check
/* ============================================================
 * NetTopo app-project-io.js —— CSV/Excel 导入、邻居表导入与导出（CSV/XLSX/Visio/PDF/PNG）
 * 阶段 4 从 app-project.js 拆出；依赖 app-core.js 的共享状态与晚绑定桥。
 * ============================================================ */
(function () {
'use strict';
const { U, M, Layout, $, $$, T, lsGet, lsSet, state, sheetUndoStore } = TopoApp.core;
// 仍留在 app.js 的公共函数：晚绑定，调用时再解析（见 app-core.js 的 late 代理）
const { autoLayout, setMode, abortNudgeMerge, pushUndo, updateUndoBtns, normView, saveGraph,
        refreshAll, renderSelCard, saveMonitorCfg, reconcileMonitors, stopMonitorForNode,
        normalizeMonitorHosts, encryptSecretValue, decryptSecretValue, secureBridge,
        transformHostSecrets, bindCredPicker, credPickerHtml, hydrateCredPickers, confirmBox,
        openModal, toast, getCredCache, setLayoutCancel, showProjectDiff } = TopoApp.late;

async function handleImport(file) {
  // 导入大小上限（20MB）：防超大 CSV/Excel 拖垮渲染线程（本地内存 DoS 纵深）
  if (file && typeof file.size === 'number' && file.size > 20 * 1024 * 1024) {
    toast('文件过大（超过 20MB），请拆分后导入');
    return;
  }
  const { name, buffer } = await U.readFile(file);
  const ext = (name.split('.').pop() || '').toLowerCase();
  let graph = null;
  if (ext === 'xlsx' || ext === 'xls') {
    if (!window.XLSX) { toast('未加载 Excel 解析库（需联网），请改用 CSV 文件'); return; }
    graph = M.xlsxToGraph(buffer);
    if (graph.truncated) toast('表格超出 5000 行或 64 列，超出部分已截断', 'warn');
  } else {
    graph = M.textToGraph(U.decodeBytes(buffer));
  }
  if (!graph.nodes.length) {
    toast('未识别到有效的连线数据：请确认表头包含「源设备 / 目标设备」列');
    return;
  }
  loadGraph(graph, `已导入 ${graph.nodes.length} 台设备、${graph.links.length} 条链路`);
}

async function loadGraph(graph, msg) {
  const renderer = TopoApp.core.renderer;
  if (TopoApp.core.hasPageContent() && !(await confirmBox('导入将替换当前图纸的拓扑，是否继续？'))) return;
  abortNudgeMerge(true);
  for (const l of state.links) state.downLinks.delete(l.id);
  setLayoutCancel(true);
  setMode('normal');
  // 与工程/备份路径（applyProjectData）一致：导入数据统一过 sanitizeGraph 清洗
  // （ID 白名单、名称限长、坐标钳制 ±1e6、字段截断），防恶意表格/超大坐标/超长字段
  const cleaned = U.sanitizeGraph(graph.nodes || [], graph.links || [], graph.texts || []);
  state.nodes = cleaned.nodes;
  state.links = cleaned.links;
  state.texts = cleaned.texts;
  state.regions = []; // 导入的表格无区域数据
  renderer.setDownLinks(state.downLinks);
  state.sel = { kind: null, id: null };
  state.undoStack = []; // 初始状态无需撤销
  state.redoStack = [];
  state.blank = false; // 已导入/载入内容，回到常规模式
  updateUndoBtns();
  renderer.setData(state.nodes, state.links, state.texts, state.regions);
  refreshAll();
  if (msg) toast(msg);
  saveGraph();
  reconcileMonitors(); // 拓扑变更后对齐后台监控（停止已删除设备的监控、启动启用设备）
  // 全部节点带坐标才直接还原布局；部分带坐标时其余节点默认 (0,0) 会全部叠在原点，整体自动布局
  const hasPos = state.nodes.length > 0 && state.nodes.every(n => n.x || n.y);
  if (hasPos) {
    Layout.separateOverlaps(state.nodes); // 坐标本身有重叠（异常表格/老数据）时推开，不影响正常布局
    renderer.fit();
  } else autoLayout();
}

/* ================= 从邻居表导入（LLDP/CDP） =================
 * 粘贴 display lldp neighbor / show cdp neighbors 等命令输出，
 * 解析出「本端接口 ⇄ 对端设备 ⇄ 对端接口」并合并进当前拓扑（缺设备自动建、缺连线自动连）。
 * 桌面版可直接 SSH/Telnet 登录本端设备自动采集邻居表（runOneShot 一次性会话），无需手工粘贴。 */
/** 各厂家邻居表采集命令预设（首条多为关分页命令；auto 逐条尝试直到解析命中） */
const NB_COLLECT_CMDS = {
  auto: ['display lldp neighbor', 'display lldp neighbor-information', 'show lldp neighbors', 'show cdp neighbors'],
  huawei: ['screen-length 0 temporary', 'display lldp neighbor'],
  h3c: ['screen-length disable', 'display lldp neighbor-information'],
  cisco: ['terminal length 0', 'show lldp neighbors', 'show cdp neighbors'],
  ruijie: ['terminal length 0', 'show cdp neighbors', 'show lldp neighbors']
};
/** 设备 SSH/Telnet 凭据预填：优先取该设备监控配置里的连接参数（本机已有，明文在内存） */
function monitorCredOf(nodeId) {
  const rows = normalizeMonitorHosts(state.monitorCfg[nodeId]);
  return rows.find(x => x.protocol === 'ssh') || rows[0] || null;
}
/** 已信任主机指纹（TOFU）：与 Web Shell/监控同一份记录；采集前传入 expectFp 严格比对（变化即拒连）。
 *  非默认端口（≠22）键含端口后缀（与 ssh known_hosts 口径一致，同 IP 不同端口互不挤掉）；读取兼容旧版 host-only 键 */
function fpKeyOf(host, port) { return 'topoShellFp:' + host + (port && Number(port) !== 22 ? ':' + Number(port) : ''); }
function trustedFpOf(host, port) {
  try {
    const fp = localStorage.getItem(fpKeyOf(host, port)) || localStorage.getItem('topoShellFp:' + host);
    return (fp && fp.indexOf('SHA256:') === 0) ? fp : '';
  } catch (e) { return ''; }
}
function rememberTrustedFp(host, port, fp) {
  if (!host || !fp) return;
  try { localStorage.setItem(fpKeyOf(host, port), fp); } catch (e) { /* ignore */ }
}
function openNeighborImport(prefillText, presetLocalId) {
  const renderer = TopoApp.core.renderer;
  if (!state.nodes.length) { toast('当前画布为空：请先添加或导入本端设备'); return; }
  const canCollect = !!(window.topoShell && window.topoShell.runOneShot);
  const rootNode = $('#modalRoot');
  const ov = document.createElement('div');
  ov.className = 'overlay';
  const nodesSorted = [...state.nodes].sort((a, b) => String(a.name).localeCompare(String(b.name), 'zh'));
  const selId = presetLocalId || (state.sel && state.sel.kind === 'node' ? state.sel.id : '');
  ov.innerHTML = `
    <div class="modal" role="dialog" style="width:760px;height:80vh;display:flex;flex-direction:column">
      <h3>从邻居表导入拓扑（LLDP / CDP）</h3>
      <div class="m-sub">在设备上执行 <b>display lldp neighbor</b>（华为/H3C）或 <b>show cdp neighbors</b>（思科），把输出原样粘贴到下方；桌面版也可直接<b>从设备采集</b>（自动登录执行命令并解析，分页提示自动翻页）。纯本机解析，不上传。</div>
      <div class="frow" style="display:flex;gap:10px;align-items:flex-end">
        <div class="frow" style="flex:1;margin-bottom:0"><label>本端设备（粘贴/采集的是该设备的邻居表）</label>
          <select id="nbLocal">${nodesSorted.map(n => `<option value="${U.escHtml(n.id)}"${n.id === selId ? ' selected' : ''}>${U.escHtml(n.name)}</option>`).join('')}</select>
        </div>
        <label style="display:flex;align-items:center;gap:5px;margin:0 0 4px" title="解析结果中对端接口为空时也创建连线（对端接口留空，之后可手动补）"><input id="nbNewIf" type="checkbox" checked/>对端接口未识别也创建连线</label>
        <button type="button" class="tb" id="nbParse"><i class="ic" data-ic="search"></i>解析预览</button>
      </div>
      <div class="frow" style="display:flex;gap:8px;align-items:flex-end;flex-wrap:wrap;border-top:1px dashed var(--border);padding-top:8px">
        <button type="button" class="tb" id="nbCollect" ${canCollect ? '' : 'disabled title="需要桌面版（Electron）环境"'}><i class="ic" data-ic="terminal"></i>从设备采集</button>
        <div class="frow" style="margin:0"><label>协议</label><select id="nbProto"><option value="ssh">SSH</option><option value="telnet">Telnet</option></select></div>
        <div class="frow" style="margin:0"><label>地址</label><input id="nbHost" type="text" style="width:120px" spellcheck="false" autocomplete="off"/></div>
        <div class="frow" style="margin:0"><label>端口</label><input id="nbPort" type="number" style="width:60px" value="22"/></div>
        ${credPickerHtml('nb', getCredCache() || [])}
        <div class="frow" style="margin:0"><label>厂家</label>
          <select id="nbVendor"><option value="auto">自动尝试</option><option value="huawei">华为 VRP</option><option value="h3c">H3C Comware</option><option value="cisco">思科 IOS</option><option value="ruijie">锐捷</option></select>
        </div>
        <label style="display:flex;align-items:center;gap:5px;margin:0 0 4px" title="老设备中文环境输出为 GBK 时勾选"><input id="nbGbk" type="checkbox"/>GBK 输出</label>
      </div>
      <div class="frow"><textarea id="nbText" rows="8" spellcheck="false" style="font-family:Consolas,monospace;font-size:12px" placeholder="<SW1>display lldp neighbor brief&#10;Local Intf     Neighbor Dev     Neighbor Intf&#10;GE0/0/1        SW2              GE0/0/24&#10;...">${U.escHtml(String(prefillText || ''))}</textarea></div>
      <div id="nbPrev" style="flex:1;overflow:auto;border-top:1px solid var(--border);padding-top:8px;min-height:120px"><div class="bk-empty">粘贴输出后点「解析预览」，或填写连接参数后「从设备采集」。</div></div>
      <div class="m-actions">
        <button type="button" class="tb" data-act="cancel">关闭</button>
        <button type="button" class="tb primary" id="nbGo" disabled>导入拓扑</button>
      </div>
    </div>`;
  rootNode.appendChild(ov);
  ov.tabIndex = -1; ov.focus();
  const close = () => ov.remove();
  ov.addEventListener('pointerdown', (e) => { if (e.target === ov) close(); });
  ov.addEventListener('keydown', (e) => { if (e.key === 'Escape') { e.stopPropagation(); close(); } });
  const nbCred = bindCredPicker(ov, 'nb');
  hydrateCredPickers(ov);
  let parsed = null;
  const prevEl = ov.querySelector('#nbPrev');
  const goBtn = ov.querySelector('#nbGo');
  ov.querySelector('[data-act=cancel]').onclick = close;
  /** 解析预览：采集完成与手工点击共用 */
  const parseAndPreview = () => {
    const r = U.parseNeighbors(ov.querySelector('#nbText').value);
    parsed = r.ok ? r : null;
    goBtn.disabled = !r.ok;
    if (!r.ok) {
      prevEl.innerHTML = '<div class="bk-empty">' + U.escHtml(r.error || '未识别到邻居表') + '</div>';
      return;
    }
    const fmtName = { 'cdp-table': '思科 CDP 邻居表', 'lldp-table': 'LLDP 简表', 'key-value': 'LLDP/CDP 详细块' }[r.format] || r.format;
    const rows = r.entries.slice(0, 200).map(e =>
      `<tr><td>${U.escHtml(e.localIf)}</td><td>${U.escHtml(e.peer)}</td><td>${U.escHtml(e.peerIf || '（未识别）')}</td></tr>`).join('');
    prevEl.innerHTML = `<div class="comp-total">识别为「${U.escHtml(fmtName)}」，共 <b>${r.entries.length}</b> 条邻居关系${r.entries.length > 200 ? '（预览前 200 条）' : ''}</div>
      <table class="nb-table"><tr><th>本端接口</th><th>对端设备</th><th>对端接口</th></tr>${rows}</table>`;
  };
  ov.querySelector('#nbParse').onclick = parseAndPreview;
  // 本端设备切换：预填该设备监控配置的连接参数（无则用管理地址）
  const fillCred = () => {
    const node = state.nodes.find(n => n.id === ov.querySelector('#nbLocal').value);
    if (!node) return;
    const cred = monitorCredOf(node.id);
    ov.querySelector('#nbProto').value = cred ? cred.protocol : 'ssh';
    ov.querySelector('#nbHost').value = cred ? cred.host : (U.nodeMgmts(node)[0] || '');
    ov.querySelector('#nbPort').value = (cred && cred.port) ? cred.port : (ov.querySelector('#nbProto').value === 'telnet' ? 23 : 22);
    ov.querySelector('#nbUser').value = cred ? cred.username : 'admin';
    ov.querySelector('#nbPass').value = cred ? (cred.password || '') : '';
  };
  ov.querySelector('#nbLocal').addEventListener('change', fillCred);
  fillCred();
  ov.querySelector('#nbProto').addEventListener('change', () => {
    ov.querySelector('#nbPort').value = ov.querySelector('#nbProto').value === 'telnet' ? 23 : 22;
  });
  // 从设备采集：一次性会话执行厂家预设命令，输出回填后自动解析预览
  ov.querySelector('#nbCollect').onclick = async () => {
    if (!canCollect) { toast('从设备采集需要桌面版（Electron）环境'); return; }
    const host = ov.querySelector('#nbHost').value.trim();
    if (!host) { toast('请填写设备管理地址'); return; }
    const node = state.nodes.find(n => n.id === ov.querySelector('#nbLocal').value);
    const btn = ov.querySelector('#nbCollect');
    btn.disabled = true;
    prevEl.innerHTML = '<div class="bk-empty">连接中…（首次连接自动信任主机指纹；命令执行约数秒）</div>';
    const vendor = ov.querySelector('#nbVendor').value;
    try {
      const cpNb = nbCred.patch();
      const params = {
        host,
        encoding: ov.querySelector('#nbGbk').checked ? 'gbk' : 'utf8',
        commands: NB_COLLECT_CMDS[vendor] || NB_COLLECT_CMDS.auto
      };
      // 选了凭据库档案：协议/端口以档案为准（主进程解析后补齐）；手填路径仍用面板上的协议与端口
      if (!cpNb.credId) { params.protocol = ov.querySelector('#nbProto').value; params.port = ov.querySelector('#nbPort').value; }
      Object.assign(params, cpNb);
      params.expectFp = trustedFpOf(host, params.port || ov.querySelector('#nbPort').value);
      const r = await window.topoShell.runOneShot(params);
      if (r.fingerprint && r.fingerprint.fp) rememberTrustedFp(r.fingerprint.host || host, r.fingerprint.port || ov.querySelector('#nbPort').value, r.fingerprint.fp);
      const text = (r.outputs || []).map(o => o.text).filter(t => t && t.trim()).join('\n');
      if (text) ov.querySelector('#nbText').value = text;
      const errs = (r.errors || []).filter(Boolean);
      const head = r.ok ? '<div class="comp-total">已从 <b>' + U.escHtml(host) + '</b> 采集 ' + (r.outputs || []).length + ' 条命令输出</div>'
        : '<div class="ipam-conflict">采集失败：' + U.escHtml(r.error || '未知') + (text ? '（已捕获部分输出）' : '') + '</div>';
      prevEl.innerHTML = head + '<pre style="white-space:pre-wrap;font:11.5px/1.6 Consolas,monospace;max-height:160px;overflow:auto">' + U.escHtml(text || '（无输出）') + '</pre>';
      if (errs.length) prevEl.innerHTML += '<div class="bk-empty">' + U.escHtml(errs.join('；')) + '</div>';
      if (text) parseAndPreview();
      else if (node && !r.ok) prevEl.innerHTML += '<div class="bk-empty">提示：请核对地址/账号/密码与厂家命令预设，或登录设备手工粘贴输出。</div>';
    } catch (e) {
      prevEl.innerHTML = '<div class="ipam-conflict">采集异常：' + U.escHtml(String((e && e.message) || e)) + '</div>';
    }
    btn.disabled = false;
  };
  goBtn.onclick = () => {
    if (!parsed || !parsed.entries.length) { toast('请先解析预览邻居表'); return; }
    const localId = ov.querySelector('#nbLocal').value;
    const localNode = state.nodes.find(n => n.id === localId);
    if (!localNode) { toast('本端设备不存在'); return; }
    pushUndo();
    const r = U.applyNeighbors(state.nodes, state.links, localId, parsed.entries, { allowMissingPeerIf: ov.querySelector('#nbNewIf').checked });
    if (!r.ok) { toast(r.error || '导入失败'); return; }
    // 统一过清洗（新建节点的字段口径与工程恢复一致），再推开与现有设备重叠的新节点
    const cleaned = U.sanitizeGraph(state.nodes, state.links, state.texts);
    state.nodes = cleaned.nodes; state.links = cleaned.links; state.texts = cleaned.texts;
    Layout.separateOverlaps(state.nodes);
    renderer.setData(state.nodes, state.links, state.texts, state.regions);
    refreshAll();
    saveGraph();
    close();
    const parts = [];
    if (r.addedNodes) parts.push('新建 ' + r.addedNodes + ' 台设备');
    if (r.addedLinks) parts.push('新增 ' + r.addedLinks + ' 条连线');
    if (r.updatedLinks) parts.push('回填 ' + r.updatedLinks + ' 条连线的接口');
    toast(`已从邻居表导入（${localNode.name}）：${parts.length ? parts.join('，') : '无变化'}` + (r.skipped ? `，跳过 ${r.skipped} 条重复/无效` : ''));
  };
  setTimeout(() => { if (document.body.contains(ov)) ov.querySelector('#nbText').focus(); }, 250);
}

/* ================= 导出 ================= */
function exportCSV() {
  const rows = M.graphToTableRows(state.nodes, state.links);
  U.download(`网络拓扑表_${U.fmtDate()}.csv`,
    new Blob([U.buildCSV(rows)], { type: 'text/csv;charset=utf-8' }));
  toast('已导出 CSV 连线表');
}

function exportXlsx() {
  if (!window.XLSX) { toast('未加载 Excel 解析库（需联网），请改用 CSV 导出'); return; }
  const rows = M.graphToTableRows(state.nodes, state.links).map(r => r.map(U.sanitizeCell));
  const ws = window.XLSX.utils.aoa_to_sheet(rows);
  const wb = window.XLSX.utils.book_new();
  window.XLSX.utils.book_append_sheet(wb, ws, '连线关系');
  const buf = window.XLSX.write(wb, { type: 'array', bookType: 'xlsx' });
  U.download(`网络拓扑表_${U.fmtDate()}.xlsx`,
    new Blob([buf], { type: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet' }));
  toast('已导出 Excel 连线表');
}

/** 设备资产清单：拓扑设备 + 管理地址 + 监控状态 + 配置备份概况，汇总导出 Excel（无 XLSX 库时回退 CSV） */
async function exportInventory() {
  if (!state.nodes.length) { toast('画布为空，请先添加设备'); return; }
  const backupInfo = {};
  if (window.topoConfigBackup && window.topoConfigBackup.hosts) {
    try {
      const r = await window.topoConfigBackup.hosts();
      for (const it of ((r && r.items) || [])) backupInfo[it.device] = { lastAt: it.lastAt, count: it.count };
    } catch (e) { /* 备份信息缺失不影响清单 */ }
  }
  const rows = U.buildInventoryRows(state.nodes, state.monitorStatus, backupInfo);
  if (window.XLSX) {
    const ws = window.XLSX.utils.aoa_to_sheet(rows.map(r => r.map(U.sanitizeCell)));
    const wb = window.XLSX.utils.book_new();
    window.XLSX.utils.book_append_sheet(wb, ws, '资产清单');
    const buf = window.XLSX.write(wb, { type: 'array', bookType: 'xlsx' });
    U.download(`设备资产清单_${U.fmtDate()}.xlsx`,
      new Blob([buf], { type: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet' }));
    toast('已导出资产清单（Excel，' + (rows.length - 1) + ' 台设备）');
  } else {
    U.download(`设备资产清单_${U.fmtDate()}.csv`, new Blob([U.buildCSV(rows)], { type: 'text/csv;charset=utf-8' }));
    toast('已导出资产清单（CSV）');
  }
}

/** 交互式拓扑 HTML：自包含单文件（内嵌 SVG + 点击看详情 + 监控状态点），发给同事离线可看 */
function exportInteractiveHtml() {
  if (!state.nodes.length) { toast('画布为空，请先添加设备'); return; }
  const html = U.buildInteractiveHtml({
    nodes: state.nodes, links: state.links, regions: state.regions,
    monitorStatus: state.monitorStatus || {},
    title: (state.projectName ? state.projectName + ' · ' : '') + '网络拓扑图',
    appVersion: U.APP_VERSION
  });
  U.download('网络拓扑图_' + U.fmtDate() + '.html', new Blob([html], { type: 'text/html;charset=utf-8' }));
  toast('已导出交互式拓扑 HTML（' + state.nodes.length + ' 台设备、' + state.links.length + ' 条链路；浏览器打开即可点击查看详情，无需安装软件）');
}
async function exportVisio() {
  if (!state.nodes.length) { toast('画布为空，请先导入或添加设备'); return; }
  // 图标光栅化：VSDX 的 Foreign 图片形状仅接受位图
  //  - 上传的 SVG dataURL：直接光栅化
  //  - 内置图标 key（router/switch…）：U.ICONS[key] 是 24×24 的 currentColor 描边 SVG，
  //    buildVSDX 是纯同步函数没有 canvas，无法自行光栅化——必须在这里包成带尺寸与颜色的
  //    SVG dataURL 再转 PNG（否则内置图标在 Visio 导出中恒丢失：画布优先级是 n.icon > 类型图）
  const iconSvgUrl = (key) => {
    // 限自有属性：继承键（toString 等）truthy 但不是 SVG，会拼出损坏的 dataURL
    const raw = (U.ICONS && Object.prototype.hasOwnProperty.call(U.ICONS, key)) ? U.ICONS[key] : '';
    if (!raw) return '';
    // currentColor 在独立 SVG 文档里没有继承源，必须显式给色，否则描边透明（导出空白图标）
    const colored = raw.replace(/currentColor/g, '#1e293b');
    return 'data:image/svg+xml;charset=utf-8,' + encodeURIComponent(colored.replace('<svg ', '<svg width="48" height="48" '));
  };
  const nodes = await Promise.all(state.nodes.map(async (n) => {
    if (!n.icon) return n;
    if (/^data:image\/svg/i.test(n.icon)) {
      const png = await U.svgDataUrlToPng(n.icon);
      return png ? Object.assign({}, n, { icon: png }) : Object.assign({}, n, { icon: '' });
    }
    if (U.NODE_ICON_KEYS && U.NODE_ICON_KEYS.includes(n.icon)) {
      const png = await U.svgDataUrlToPng(iconSvgUrl(n.icon));
      // 光栅化失败时清空而不是把 key 原样传下去：buildVSDX 对非 dataURL 的 icon 会回退类型图，
      // 但显式清空更不容易在后续改动中把 key 当成图片源
      return png ? Object.assign({}, n, { icon: png }) : Object.assign({}, n, { icon: '' });
    }
    return n;
  }));
  // ortho 透传：直角连线模式下导出与画布/PDF/SVG 显示一致（否则画布直角、Visio 里变斜线）
  const buf = TopoVsdx.buildVSDX({ nodes, links: state.links, texts: state.texts, regions: state.regions }, { showLabels: state.showLabels, ortho: state.orthoLinks });
  U.download(`网络拓扑图_${U.fmtDate()}.vsdx`,
    new Blob([buf], { type: 'application/vnd.ms-visio' }));
  // 如实告知：VSDX 不携带机房平面图底图（vsdx.js 取景只含 regions/nodes/texts，与 PDF 口径不同）
  toast('已导出 Visio 文件（.vsdx，Visio 2013+ 可直接打开编辑' + (state.underlay ? '；底图未包含' : '') + '）');
}

/* 导出 canvas 安全缩放：目标 2 倍像素，但总尺寸/单边受浏览器 canvas 上限（Blink 单边 16384）
 * 与 Acrobat 页面上限（14400 单位，1px=1pt）约束——超限时自动降 scale，超限导出会得到
 * 空白 canvas（toDataURL 返回 "data:,"）并生成 0 字节图片流的“成功”PDF */
function exportCanvasScale(img, wantScale) {
  const MAX_SIDE = 12000;
  const maxDim = Math.max(1, img.width, img.height);
  const s = Math.min(wantScale, MAX_SIDE / maxDim);
  // 下限必须有，但**不能高到顶掉上限**：旧实现 max(0.1, …) 在 maxDim > 120000px 时会把
  // s 顶回 0.1，画布尺寸远超浏览器单边上限 → toDataURL 返回 "data:," → 导出直接失败
  // （注释声称的「超限自动降 scale」实际失效）。这里用极小下限保证数值有效，超限由调用方如实报错。
  return Math.max(1e-6, Math.min(s, 4));
}
/** 导出画布尺寸是否超出浏览器 canvas 上限（单边 16384，留余量到 12000）：超限时调用方须如实提示，
 *  否则拿到 "data:," 会静默产出 0 字节图片流的「成功」文件 */
function exportCanvasTooLarge(img, scale) {
  const w = Math.round(img.width * scale), h = Math.round(img.height * scale);
  return !(w > 0 && h > 0) || w > 12000 || h > 12000;
}

function exportPdf() {
  if (!state.nodes.length) { toast('画布为空，请先导入或添加设备'); return; }
  const svg = TopoPdf.buildSvgImage({ nodes: state.nodes, links: state.links, texts: state.texts, regions: state.regions, underlay: state.underlay }, { showLabels: state.showLabels, ortho: state.orthoLinks });
  const blob = new Blob([svg], { type: 'image/svg+xml;charset=utf-8' });
  const url = URL.createObjectURL(blob);
  const img = new Image();
  img.onload = () => {
    const scale = exportCanvasScale(img, 2);
    if (exportCanvasTooLarge(img, scale)) {
      // 超出单 canvas 上限不再直接失败：PDF 走网格分页（矢量源按区域重采样，每页独立画布），
      // 页数有上限兜底；PNG 仍受 canvas 硬限制无法分页
      exportPdfTiled(img, scale, () => URL.revokeObjectURL(url));
      return;
    }
    const canvas = document.createElement('canvas');
    canvas.width = Math.round(img.width * scale);
    canvas.height = Math.round(img.height * scale);
    const ctx = canvas.getContext('2d');
    ctx.fillStyle = '#ffffff';
    ctx.fillRect(0, 0, canvas.width, canvas.height);
    ctx.drawImage(img, 0, 0, canvas.width, canvas.height);
    const jpeg = canvas.toDataURL('image/jpeg', 0.92);
    // 空白 canvas（超限被浏览器拒绝）时 toDataURL 返回 "data:,"——如实报错，不产 0 字节图片的坏 PDF
    const b64 = jpeg.split(',')[1];
    if (!b64 || !b64.length) { URL.revokeObjectURL(url); toast('PDF 渲染失败：图像尺寸超出浏览器上限'); return; }
    const bin = atob(b64);
    const bytes = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
    const pdf = TopoPdf.buildImagePDF(bytes, canvas.width, canvas.height, {});
    U.download(`网络拓扑图_${U.fmtDate()}.pdf`,
      new Blob([pdf], { type: 'application/pdf' }));
    URL.revokeObjectURL(url);
    toast('已导出 PDF 文件');
  };
  img.onerror = () => { URL.revokeObjectURL(url); toast('PDF 渲染失败'); };
  img.src = url;
}

/* ================= 导出图片（PNG / SVG / 剪贴板） ================= */
/** 超大画布的 PDF 分页导出：单页 canvas 有浏览器上限（12000 留余量），把大图切成 ≤TILE 的
 *  网格逐页渲染（SVG 矢量源按源区域重采样到各页画布，清晰度不降），页数封顶兜底。 */
function exportPdfTiled(img, scale, revoke) {
  const TILE = 11000, MAX_PAGES = 36;
  const W = Math.round(img.width * scale), H = Math.round(img.height * scale);
  const cols = Math.ceil(W / TILE), rows = Math.ceil(H / TILE);
  if (cols * rows > MAX_PAGES) {
    revoke();
    toast('PDF 导出失败：画布尺寸 ' + W + '×' + H + ' 需分 ' + (cols * rows) + ' 页（超过 ' + MAX_PAGES + ' 页上限），请缩小画布或减少设备后重试');
    return;
  }
  const pages = [];
  for (let r = 0; r < rows; r++) {
    for (let c = 0; c < cols; c++) {
      const pw = Math.min(TILE, W - c * TILE), ph = Math.min(TILE, H - r * TILE);
      const cv = document.createElement('canvas');
      cv.width = pw; cv.height = ph;
      const cx = cv.getContext('2d');
      cx.fillStyle = '#ffffff';
      cx.fillRect(0, 0, pw, ph);
      cx.drawImage(img, c * TILE / scale, r * TILE / scale, pw / scale, ph / scale, 0, 0, pw, ph);
      const b64 = cv.toDataURL('image/jpeg', 0.92).split(',')[1];
      if (!b64 || !b64.length) { revoke(); toast('PDF 渲染失败：图像尺寸超出浏览器上限'); return; }
      const bin = atob(b64);
      const bytes = new Uint8Array(bin.length);
      for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
      pages.push({ jpegBytes: bytes, widthPx: pw, heightPx: ph });
    }
  }
  const pdf = TopoPdf.buildMultiPagePDF(pages);
  U.download(`网络拓扑图_${U.fmtDate()}.pdf`, new Blob([pdf], { type: 'application/pdf' }));
  revoke();
  toast('已导出 PDF（超大画布自动分 ' + pages.length + ' 页）');
}

function renderTopologyPng(cb) {
  const svg = TopoPdf.buildSvgImage({ nodes: state.nodes, links: state.links, texts: state.texts, regions: state.regions, underlay: state.underlay }, { showLabels: state.showLabels, ortho: state.orthoLinks });
  const blob = new Blob([svg], { type: 'image/svg+xml;charset=utf-8' });
  const url = URL.createObjectURL(blob);
  const img = new Image();
  img.onload = () => {
    const scale = exportCanvasScale(img, 2);
    if (exportCanvasTooLarge(img, scale)) { URL.revokeObjectURL(url); toast('PNG 导出失败：画布尺寸 ' + img.width + '×' + img.height + ' 超出浏览器上限，请缩小画布或减少设备后重试'); cb(null); return; }
    const canvas = document.createElement('canvas');
    canvas.width = Math.round(img.width * scale);
    canvas.height = Math.round(img.height * scale);
    const ctx = canvas.getContext('2d');
    ctx.fillStyle = '#ffffff';
    ctx.fillRect(0, 0, canvas.width, canvas.height);
    ctx.drawImage(img, 0, 0, canvas.width, canvas.height);
    URL.revokeObjectURL(url);
    canvas.toBlob(cb, 'image/png');
  };
  img.onerror = () => { URL.revokeObjectURL(url); cb(null); };
  img.src = url;
}

function exportImage(kind) {
  if (!state.nodes.length) { toast('画布为空，请先导入或添加设备'); return; }
  if (kind === 'svg') {
    const svg = TopoPdf.buildSvgImage({ nodes: state.nodes, links: state.links, texts: state.texts, regions: state.regions, underlay: state.underlay }, { showLabels: state.showLabels, ortho: state.orthoLinks });
    U.download(`网络拓扑图_${U.fmtDate()}.svg`, new Blob([svg], { type: 'image/svg+xml;charset=utf-8' }));
    toast('已导出 SVG 矢量图');
    return;
  }
  renderTopologyPng((b) => {
    if (!b) { toast('PNG 导出失败'); return; }
    U.download(`网络拓扑图_${U.fmtDate()}.png`, b);
    toast('已导出 PNG 高清图片（2 倍像素）');
  });
}

function copyImageToClipboard() {
  if (!state.nodes.length) { toast('画布为空，请先导入或添加设备'); return; }
  if (!navigator.clipboard || !window.ClipboardItem || !navigator.clipboard.write) {
    toast('当前环境不支持剪贴板图片，请用「导出图片」');
    return;
  }
  renderTopologyPng((blob) => {
    if (!blob) { toast('生成图片失败'); return; }
    navigator.clipboard.write([new ClipboardItem({ 'image/png': blob })])
      .then(() => toast('已复制拓扑图片到剪贴板，可直接粘贴'))
      .catch(() => toast('复制失败：浏览器未授予剪贴板权限，请用「导出图片」'));
  });
}

function openImageExport() {
  const root = $('#modalRoot');
  const ov = document.createElement('div');
  ov.className = 'overlay';
  ov.innerHTML = `
    <div class="modal" role="dialog" style="width:420px">
      <h3>导出图片</h3>
      <div class="m-sub">图例、设备样式与画布一致；PNG 为 2 倍像素高清图，SVG 可无限缩放</div>
      <div class="img-export-actions">
        <button type="button" class="tb big" data-act="png"><i class="ic" data-ic="image"></i><span>PNG 高清图片</span></button>
        <button type="button" class="tb big" data-act="svg"><i class="ic" data-ic="image"></i><span>SVG 矢量图</span></button>
      </div>
      <div class="m-actions"><button type="button" class="tb" data-act="cancel">取消</button></div>
    </div>`;
  root.appendChild(ov);
  ov.tabIndex = -1; ov.focus();
  const close = () => ov.remove();
  ov.addEventListener('pointerdown', (e) => { if (e.target === ov) close(); });
  ov.querySelector('[data-act=cancel]').addEventListener('click', close);
  ov.querySelector('[data-act=png]').addEventListener('click', () => { close(); exportImage('png'); });
  ov.querySelector('[data-act=svg]').addEventListener('click', () => { close(); exportImage('svg'); });
  ov.addEventListener('keydown', (e) => { if (e.key === 'Escape') { e.stopPropagation(); close(); } });
}

TopoApp.features.projectIO = { handleImport, loadGraph, openNeighborImport, monitorCredOf, fpKeyOf, trustedFpOf, rememberTrustedFp, exportCSV, exportXlsx, exportInventory, exportInteractiveHtml, exportVisio, exportCanvasScale, exportCanvasTooLarge, exportPdf, exportPdfTiled, renderTopologyPng, exportImage, copyImageToClipboard, openImageExport };
Object.assign(TopoApp.fns, TopoApp.features.projectIO);
})();
