// @ts-check
/* ============================================================
 * NetTopo app-project.js —— 导入导出、工程文件、多图纸、自动备份与底图
 * 阶段 2 从 app.js 抽出；依赖 app-core.js 的共享状态与晚绑定桥。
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
// 跨模块共享常量：监控机密封装口径（由 app-monitor-core.js 导出，该文件先于本文件加载）
const { SECRET_PREFIX, MON_SECRET_FIELDS, MON_SECRET_STRICT_DROP } = TopoApp.features.monitorCore;

/* ================= 导入 ================= */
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
  if (state.nodes.length && !(await confirmBox('导入将替换当前拓扑，是否继续？'))) return;
  setLayoutCancel(true);
  setMode('normal');
  // 与工程/备份路径（applyProjectData）一致：导入数据统一过 sanitizeGraph 清洗
  // （ID 白名单、名称限长、坐标钳制 ±1e6、字段截断），防恶意表格/超大坐标/超长字段
  const cleaned = U.sanitizeGraph(graph.nodes || [], graph.links || [], graph.texts || []);
  state.nodes = cleaned.nodes;
  state.links = cleaned.links;
  state.texts = cleaned.texts;
  state.regions = []; // 导入的表格无区域数据
  state.downLinks = new Set(); // 整体替换拓扑：故障标记一并重置（残留 id 指向已不存在的链路）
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

/* ================= 工程对比（diff） ================= */
function openProjectDiff() {
  if (!state.nodes.length) { toast('请先打开或导入一个拓扑作为对比基准'); return; }
  const inp = document.createElement('input');
  inp.type = 'file'; inp.accept = '.nettopo,.json';
  inp.onchange = async (e) => {
    const f = e.target.files[0];
    if (!f) return;
    try {
      const { buffer } = await U.readFile(f);
      if (!assertProjectSize(f, buffer)) return; // 与「打开工程」同一上限：防同步解析冻结渲染线程
      const data = await parseProjectText(U.decodeBytes(buffer), '对比的工程已加密，请输入口令');
      if (!data) return;
      if (!data || data.app !== 'NetTopo' || !Array.isArray(data.nodes)) { toast('对比文件不是有效的 .nettopo 工程'); return; }
      const d = U.diffProjects({ nodes: state.nodes, links: state.links }, { nodes: data.nodes, links: data.links || [] });
      showProjectDiff(d, f.name, `${data.nodes.length} 设备 / ${(data.links || []).length} 链路`);
    } catch (err) { toast('对比文件解析失败：' + err.message); }
    e.target.value = '';
  };
  inp.click();
}

/* ================= 自动备份工程 ================= */
function openAutoBackup() {
  const root = $('#modalRoot');
  const ov = document.createElement('div');
  ov.className = 'overlay';
  ov.innerHTML = `
    <div class="modal" role="dialog" style="width:460px">
      <h3>自动备份工程</h3>
      <div class="m-sub">按固定间隔自动备份工程（内容有变化时才备份，避免重复）${window.topoBackup ? '，备份保存在本机备份库，可在「备份管理」中浏览/恢复' : ''}</div>
      <div class="m-row"><label style="display:flex;align-items:center;gap:6px"><input id="abOn" type="checkbox" ${state.autoBackup.on ? 'checked' : ''}/> 启用自动备份</label></div>
      <div class="m-row"><label>间隔（分钟）</label><input id="abMin" type="number" min="1" max="120" value="${state.autoBackup.minutes}" style="width:90px"/></div>
      <div class="m-row"><label>保留最近份数</label><input id="abKeep" type="number" min="1" max="200" value="${Math.min(200, Math.max(1, state.autoBackup.keep))}" style="width:90px"/></div>
      <div class="m-row" style="align-items:flex-start"><label>${window.topoBackup ? '备份目录' : ''}</label>${window.topoBackup ? `<div style="flex:1;min-width:0"><div id="abDir" title="备份文件存储位置" style="font:11.5px/1.5 Consolas,monospace;color:var(--text);background:var(--panel2);border:1px solid var(--border);border-radius:7px;padding:5px 8px;word-break:break-all;white-space:normal">读取中…</div><div class="frow-inline" style="margin-top:6px;gap:6px;display:flex"><button type="button" class="tb" data-act="chooseDir">更改目录…</button><button type="button" class="tb" data-act="resetDir" style="display:none">恢复默认</button></div></div>` : ''}</div>
      <div class="m-actions">
        <button type="button" class="tb" data-act="cancel">取消</button>
        <button type="button" class="tb primary" data-act="save">保存</button>
      </div>
    </div>`;
  root.appendChild(ov);
  ov.tabIndex = -1; ov.focus();
  const close = () => ov.remove();
  ov.addEventListener('pointerdown', (e) => { if (e.target === ov) close(); });
  ov.querySelector('[data-act=cancel]').onclick = close;

  // 备份目录：读取 / 更改 / 恢复默认
  const dirEl = ov.querySelector('#abDir');
  const resetBtn = ov.querySelector('[data-act=resetDir]');
  const renderDir = (dir, custom) => {
    if (!dirEl) return;
    dirEl.textContent = dir + (custom ? '（自定义）' : '（默认）');
    if (resetBtn) resetBtn.style.display = custom ? '' : 'none';
  };
  if (window.topoBackup && dirEl) {
    window.topoBackup.getDir().then((res) => {
      if (res && res.ok) renderDir(res.dir, res.custom);
      else if (dirEl) dirEl.textContent = '无法读取备份目录';
    }).catch(() => { if (dirEl) dirEl.textContent = '无法读取备份目录'; });
    const cBtn = ov.querySelector('[data-act=chooseDir]');
    if (cBtn) cBtn.onclick = async () => {
      try {
        const res = await window.topoBackup.chooseDir();
        if (res && res.ok) { renderDir(res.dir, true); toast('已更改备份目录'); }
        else if (!res || !res.canceled) toast((res && res.error) || '未能更改备份目录');
      } catch (e) { toast('更改备份目录失败'); }
    };
    if (resetBtn) resetBtn.onclick = async () => {
      try {
        const res = await window.topoBackup.resetDir();
        if (res && res.ok) { renderDir(res.dir, false); toast('已恢复默认备份目录'); }
        else toast((res && res.error) || '恢复默认失败');
      } catch (e) { toast('恢复默认失败'); }
    };
  }

  ov.querySelector('[data-act=save]').onclick = () => {
    state.autoBackup.on = ov.querySelector('#abOn').checked;
    state.autoBackup.minutes = Math.min(120, Math.max(1, Number(ov.querySelector('#abMin').value || 10)));
    state.autoBackup.keep = Math.min(200, Math.max(1, Number(ov.querySelector('#abKeep').value || 30) || 30));
    lsSet('nettopo.autoBackup', state.autoBackup.on ? '1' : '0');
    lsSet('nettopo.autoBackupMin', String(state.autoBackup.minutes));
    lsSet('nettopo.autoBackupKeep', String(state.autoBackup.keep));
    close();
    setupAutoBackup();
    toast(state.autoBackup.on ? '已启用自动备份（每 ' + state.autoBackup.minutes + ' 分钟，保留最近 ' + state.autoBackup.keep + ' 份）' : '已关闭自动备份');
  };
  ov.addEventListener('keydown', (e) => { if (e.key === 'Escape') { e.stopPropagation(); close(); } });
}
function setupAutoBackup() {
  if (setupAutoBackup._timer) { clearInterval(setupAutoBackup._timer); setupAutoBackup._timer = null; }
  if (!state.autoBackup.on) return;
  setupAutoBackup._last = '';
  // 兜底归一：localStorage 被手改/迁移成 0/NaN 时 setInterval(fn, 0) 会连续触发（每个 tick 全图序列化）
  const mins0 = Number(state.autoBackup.minutes);
  const mins = Number.isFinite(mins0) && mins0 > 0 ? Math.min(120, mins0) : 10;
  setupAutoBackup._timer = setInterval(async () => {
    if (!state.nodes.length) return;
    // 变化检测须覆盖区域与其他图纸页：只改区域/他页内容时同样要产生自动备份。
    // 先算哈希再做工程数据：空闲 tick（工程无变化）跳过 buildProjectData 的整库克隆+序列化
    const hash = JSON.stringify([state.nodes, state.links, state.texts, state.regions || [], state.downLinks ? [...state.downLinks] : [], U.clone(state.sheets)]);
    if (hash === setupAutoBackup._last) return;
    const data = await buildProjectData();
    // 建数据过程会把当前页 stash 进 sheets：基线对齐到 stash 后的状态，避免下一 tick 误判再备一份
    setupAutoBackup._last = JSON.stringify([state.nodes, state.links, state.texts, state.regions || [], state.downLinks ? [...state.downLinks] : [], U.clone(state.sheets)]);
    if (window.topoBackup) {
      // 桌面版：写入本机备份库（备份管理可浏览/恢复）
      window.topoBackup.save({ content: JSON.stringify(data, null, 2), label: 'auto', keep: state.autoBackup.keep }).then((res) => {
        if (res && res.ok) toast('已自动备份工程（' + res.name + '，共 ' + res.count + ' 份）');
        else toast('自动备份失败：' + ((res && res.error) || '未知错误'));
      }).catch((e) => { toast('自动备份失败：' + String((e && e.message) || e), 'error'); }); // 桥断/主进程异常不再静默停摆
    } else {
      // 浏览器版：无本地文件能力，回退为下载
      U.download(`自动备份_${U.fmtDate()}.nettopo`, new Blob([JSON.stringify(data, null, 2)], { type: 'application/json;charset=utf-8' }));
      toast('已自动备份工程（' + U.fmtDate() + '）');
    }
  }, mins * 60000);
}

/* ================= 多图纸（多页拓扑） ================= */
/** 当前页数据写回 sheets（nodes/links/texts 为活动数据本体，直接引用；视图随存） */
/* 按图纸分撤销栈：切页不再清空编辑历史（误点页签不丢 Ctrl+Z）。
 * 存独立 Map 而非挂在页对象上——saveGraph 会整体序列化 state.sheets，挂页上会把
 * 60 步全量快照写进工程文件；Map 不在序列化白名单里。
 * 共享引用已移至 js/app-core.js（sheetIdx -> {undo:[], redo:[]}）。 */
function sheetStash() {
  const renderer = TopoApp.core.renderer;
  const s = state.sheets[state.sheetIdx];
  if (!s) return;
  s.nodes = state.nodes; s.links = state.links; s.texts = state.texts;
  s.regions = state.regions || [];
  s.underlay = state.underlay || null;   // 底图同样写回：sheets 是每页数据的唯一权威副本
  s.pan = renderer.pan; s.zoom = renderer.zoom;
  sheetUndoStore.set(state.sheetIdx, { undo: state.undoStack, redo: state.redoStack });
}
/** 全部页的节点合集（监控 reconcile 覆盖所有页，切页不打断后台任务） */
function allSheetNodes() {
  const arr = [...state.nodes];
  for (let i = 0; i < state.sheets.length; i++) {
    if (i === state.sheetIdx) continue;
    for (const n of (state.sheets[i].nodes || [])) arr.push(n);
  }
  return arr;
}
function refreshSheets() {
  const bar = $('#sheetBar'), tabs = $('#sheetTabs');
  if (!bar || !tabs) return;
  bar.classList.toggle('hidden', !state.sheets.length);
  tabs.innerHTML = state.sheets.map((s, i) => `
    <span class="sheet-tab${i === state.sheetIdx ? ' active' : ''}" data-idx="${i}" title="双击重命名 · 右键删除">${U.escHtml(s.name || ('页面 ' + (i + 1)))}</span>`).join('');
}
function switchSheet(idx) {
  const renderer = TopoApp.core.renderer;
  if (idx === state.sheetIdx || !state.sheets[idx]) return;
  abortNudgeMerge(); // 微调合并定时器不能跨页存活：先在本页结算（入栈）再切页
  sheetStash();
  const s = state.sheets[idx];
  state.sheetIdx = idx;
  state.nodes = s.nodes || []; state.links = s.links || []; state.texts = s.texts || [];
  state.regions = s.regions || [];
  state.underlay = U.sanitizeUnderlay(s.underlay);
  state.sel = { kind: null, id: null };
  // 载入目标页自己的撤销/重做栈：各页编辑历史互不干扰（快照里的 sheetIdx 与本页一致，
  // restore 的跨页分支不会误跳）；未编辑过的新页从空栈开始
  const saved = sheetUndoStore.get(idx) || { undo: [], redo: [] };
  state.undoStack = saved.undo; state.redoStack = saved.redo;
  renderer.orthoLinks = state.orthoLinks;
  renderer.showLabels = state.showLabels; renderer.showSubnets = state.showSubnets; renderer.subnetNames = state.subnetNames;
  renderer.setDownLinks(state.downLinks);
  Layout.separateOverlaps(state.nodes); // 页数据有节点重叠时推开（正常页为 no-op）
  renderer.setData(state.nodes, state.links, state.texts, state.regions);
  const vws = normView(s.pan, s.zoom);
  if (vws) renderer.setView(vws.pan, vws.zoom); else renderer.fit();
  applyUnderlay();   // 每张图纸一张底图：切页必须重绘，否则画布留着上一页的底图
  updateUndoBtns();
  refreshSheets();
  refreshAll();
  renderSelCard();
  saveGraph();
  reconcileMonitors();
}
function addSheet() {
  const renderer = TopoApp.core.renderer;
  if (!state.sheets.length) {
    // 第一次加页：当前拓扑成为第 1 页（underlay 一并带过去——否则「先导底图再加页」时第 1 页的底图丢了）
    state.sheets.push({ id: 'p' + (++state.sheetSeq), name: '页面 1', nodes: state.nodes, links: state.links, texts: state.texts, regions: state.regions || [], underlay: state.underlay, pan: renderer.pan, zoom: renderer.zoom });
    state.sheetIdx = 0;
  } else {
    sheetStash();
  }
  state.sheets.push({ id: 'p' + (++state.sheetSeq), name: '页面 ' + (state.sheets.length + 1), nodes: [], links: [], underlay: null, texts: [], regions: [], pan: null, zoom: null });
  switchSheet(state.sheets.length - 1);
  toast('已新建图纸页（' + (state.sheets.length) + ' 页）');
}
function renameSheet(idx) {
  const s = state.sheets[idx];
  if (!s) return;
  openModal({
    title: '重命名图纸页',
    sub: '为该图纸页设置名称（如：核心机房 / 分支机构）。',
    fields: [{ name: 'name', label: '页面名称', value: s.name || '', ph: '例如：核心机房' }],
    submit: '保存',
    onSubmit: (v) => {
      const name = String(v.name || '').trim();
      if (name) s.name = name.slice(0, 64);
      refreshSheets();
      saveGraph();
    }
  });
}
async function removeSheet(idx) {
  const renderer = TopoApp.core.renderer;
  if (state.sheets.length <= 1) { toast('至少保留一个图纸页'); return; }
  const s = state.sheets[idx];
  if (!s) return;
  const cnt = (s.nodes || []).length;
  if (!(await confirmBox(`删除图纸页「${s.name || '页面 ' + (idx + 1)}」（${cnt} 台设备）？其监控配置将一并停止并删除，此操作不可撤销。`))) return;
  // 停止并清理该页节点的监控配置与状态
  for (const n of (s.nodes || [])) {
    stopMonitorForNode(n.id);
    delete state.monitorCfg[n.id];
  }
  saveMonitorCfg().catch(() => {});
  abortNudgeMerge(); // 微调合并定时器不能跨删页存活（索引位移已让按页分栈作废）
  state.sheets.splice(idx, 1);
  sheetUndoStore.clear(); // 页索引位移会让按页分栈错位：全部作废（与旧口径清全局栈一致保守）
  if (state.sheetIdx > idx) {
    state.sheetIdx--;
    // 前面的页被删后索引左移：撤销栈里旧快照的 sheetIdx 已指向别的页，跨页撤销会跳错页
    // 并覆盖他页数据（restore 的跨页分支），与删除当前页同口径清空撤销栈
    state.undoStack = []; state.redoStack = [];
  } else if (state.sheetIdx === idx) {
    state.sheetIdx = Math.min(state.sheetIdx, state.sheets.length - 1);
    const t = state.sheets[state.sheetIdx];
    state.nodes = t.nodes || []; state.links = t.links || []; state.texts = t.texts || [];
    state.regions = t.regions || []; // 漏切会让已删页的区域框串到新页并被 saveGraph 持久化
    state.underlay = U.sanitizeUnderlay(t.underlay); // 底图同口径：漏切会让已删页底图写进替代页并覆盖其原底图
    state.sel = { kind: null, id: null };
    state.undoStack = []; state.redoStack = [];
    renderer.setData(state.nodes, state.links, state.texts, state.regions);
    applyUnderlay(); // 重绘替代页底图（与 switchSheet 同口径）
    renderer.fit();
    refreshAll();
    reconcileMonitors();
  }
  refreshSheets();
  updateUndoBtns(); // 清空撤销栈后同步按钮可用态
  saveGraph();
  toast('已删除图纸页');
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

/* ================= 工程文件（.nettopo 保存/打开） ================= */
/** 监控配置加密快照（密码/私钥等机密经 safeStorage 加密后随工程/备份文件落盘；明文永不进文件） */
async function monitorCfgSnapshot() {
  const cfg = JSON.parse(JSON.stringify(state.monitorCfg || {})); // 深拷贝：不改写内存明文
  const sec = secureBridge();
  for (const k of Object.keys(cfg)) {
    const hosts = (cfg[k] && Array.isArray(cfg[k].hosts)) ? cfg[k].hosts : [];
    for (const h of hosts) {
      if (!h || typeof h !== 'object') continue;
      await transformHostSecrets(h, (v) => (v && String(v).indexOf(SECRET_PREFIX) === 0) ? v : encryptSecretValue(sec, v)); // 已是密文（防御）原样保留
    }
  }
  return cfg;
}

/** 工程/备份恢复监控配置：结构清洗（复用 normalizeMonitorHosts）、密码仅接受密文/空，
 *  解密回内存后持久化（DPAPI 密文本机可解；跨机器/密钥变更时密码留空需重新输入） */
/** 恢复自不可信工程文件的数值钳制：非有限数回落默认，并夹到边界内（与主进程 _validate 口径一致） */
function restoreNum(v, def, lo, hi) {
  const n = Number(v);
  return Number.isFinite(n) && n >= lo && n <= hi ? n : def;
}

async function restoreMonitorCfgFromProject(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return;
  /** @type {Record<string, any>} */
  const cleaned = {};
  // 键黑名单对齐 util 的 cleanCfgTemplates：__proto__ 能过「普通字符串」检查但会命中原型 setter
  const DANGEROUS_KEYS = new Set(['__proto__', 'constructor', 'prototype']);
  for (const [k, v] of Object.entries(raw)) {
    if (typeof k !== 'string' || !k.trim() || k.length > 64 || DANGEROUS_KEYS.has(k)) continue;
    if (!v || typeof v !== 'object' || Array.isArray(v)) continue;
    const hosts = (normalizeMonitorHosts(v) || []).map(h => {
      const clean = Object.assign({}, h);
      // 工程文件只接受密文/空：明文机密一律丢弃（与密码同语义）；跳板字段白名单重建。
      // community 例外：旧版工程以明文携带，保留原样（下次保存统一加密），不静默丢数据
      for (const f of MON_SECRET_STRICT_DROP) {
        clean[f] = (typeof clean[f] === 'string' && (clean[f] === '' || clean[f].indexOf(SECRET_PREFIX) === 0)) ? clean[f] : '';
      }
      if (typeof clean.community === 'string') clean.community = clean.community.slice(0, 128); else clean.community = '';
      if (clean.jump && typeof clean.jump === 'object' && String(clean.jump.host || '').trim()) {
        clean.jump = {
          host: String(clean.jump.host).trim().slice(0, 256),
          port: clean.jump.port != null ? String(clean.jump.port) : '',
          username: String(clean.jump.username || '').trim().slice(0, 128),
          password: (typeof clean.jump.password === 'string' && (clean.jump.password === '' || clean.jump.password.indexOf(SECRET_PREFIX) === 0)) ? clean.jump.password : ''
        };
      } else clean.jump = null;
      return clean;
    });
    cleaned[k] = {
      hosts,
      intervalSec: restoreNum(v.intervalSec, 300, 1, 86400),
      cmdDelayMs: restoreNum(v.cmdDelayMs, 1000, 0, 60000),
      enabled: !!v.enabled
    };
  }
  state.monitorCfg = cleaned;
  const sec = secureBridge();
  let recovered = false;
  for (const k of Object.keys(cleaned)) {
    for (const h of cleaned[k].hosts) {
      for (const f of MON_SECRET_FIELDS) {
        if (h[f] && h[f].indexOf(SECRET_PREFIX) === 0) {
          const cipher = h[f];
          h[f] = '';
          if (sec) {
            try {
              const r = await sec.decryptSecret(cipher.slice(SECRET_PREFIX.length));
              if (r && r.ok) { h[f] = r.text; recovered = true; }
            } catch (e) { /* 跨机/密钥变更：机密留空 */ }
          }
        }
      }
      const jp = (h.jump && typeof h.jump === 'object') ? h.jump : null;
      if (jp && jp.password && jp.password.indexOf(SECRET_PREFIX) === 0) {
        const cipher2 = jp.password;
        jp.password = '';
        if (sec) {
          try {
            const r2 = await sec.decryptSecret(cipher2.slice(SECRET_PREFIX.length));
            if (r2 && r2.ok) { jp.password = r2.text; recovered = true; }
          } catch (e) { /* 跨机/密钥变更：机密留空 */ }
        }
      }
    }
  }
  await saveMonitorCfg(); // 持久化（明文重新加密后写 localStorage）
  if (Object.keys(cleaned).length) toast(recovered ? '已恢复监控配置（密码本机解密；跨机器工程密码需重新输入）' : '已恢复监控配置（账号/命令/告警等；密码需重新输入）');
}

/** 当前合规规则快照（剥掉编译后的 re，主进程自行编译） */
function currentComplianceRules() {
  const rules = U.complianceRules || U.loadComplianceRules();
  return rules.map(r => ({ id: r.id, name: r.name, pattern: r.pattern, negate: r.negate, enabled: r.enabled }));
}

/** 构建工程数据对象（保存工程 / 自动备份 / 立即备份共用） */
async function buildProjectData() {
  const renderer = TopoApp.core.renderer;
  sheetStash(); // sheets 内保持最新
  return {
    app: 'NetTopo',
    version: 3,
    savedAt: new Date().toISOString(),
    nodes: state.nodes,
    links: state.links,
    texts: state.texts,
    regions: state.regions,
    underlay: state.underlay ? Object.assign({}, state.underlay, { adjust: false }) : null,
    pan: renderer.pan,
    zoom: renderer.zoom,
    sheets: U.clone(state.sheets),
    sheetIdx: state.sheetIdx,
    orthoLinks: !!state.orthoLinks,
    customTypes: U.customTypes,
    typeOverrides: U.typeOverrides,
    showLabels: state.showLabels,
    hideTerminals: !!state.hideTerminals,
    showSubnets: state.showSubnets,
    subnetNames: state.subnetNames,
    downLinks: [...state.downLinks],
    monitorCfg: await monitorCfgSnapshot(),  // 监控配置（密码 safeStorage 密文）
    cfgTemplates: U.customCfgTemplates || {} // 自定义配置模板（纯文本，无敏感数据）
  };
}

async function saveProject() {
  const root = $('#modalRoot');
  const ov = document.createElement('div');
  ov.className = 'overlay';
  ov.innerHTML = `
    <div class="modal" role="dialog" style="width:460px">
      <h3>保存工程文件</h3>
      <div class="m-sub">可选设置口令加密（PBKDF2 + AES-GCM）：含监控配置的工程外发/交付时防止泄密。口令遗失无法恢复，请妥善保管。</div>
      <div class="frow"><label>加密口令（留空则不加密）</label><input id="projPass" type="password" autocomplete="new-password"/></div>
      <div class="m-actions">
        <button type="button" class="tb" data-act="cancel">取消</button>
        <button type="button" class="tb primary" data-act="save">保存</button>
      </div>
    </div>`;
  root.appendChild(ov);
  ov.tabIndex = -1; ov.focus();
  const close = () => ov.remove();
  ov.addEventListener('pointerdown', (e) => { if (e.target === ov) close(); });
  ov.addEventListener('keydown', (e) => { if (e.key === 'Escape') { e.stopPropagation(); close(); } });
  ov.querySelector('[data-act=cancel]').onclick = close;
  const doSave = async () => {
    const pass = ov.querySelector('#projPass').value;
    close();
    const data = await buildProjectData();
    let text = JSON.stringify(data, null, 2);
    if (pass) {
      if (!U.isProjectCryptoAvailable()) { toast('当前环境不支持加密（缺少 WebCrypto）'); return; }
      try { text = await U.encryptProjectText(text, pass); }
      catch (err) { toast('加密失败：' + (err && err.message || err)); return; }
    }
    U.download(`网络拓扑工程_${U.fmtDate()}.nettopo`,
      new Blob([text], { type: 'application/json;charset=utf-8' }));
    toast(pass ? '已保存加密工程文件（AES-GCM，含监控配置与配置模板）' : '已保存工程文件（.nettopo，含位置、自定义类型、监控配置与配置模板）');
  };
  ov.querySelector('[data-act=save]').onclick = doSave;
  ov.querySelector('#projPass').addEventListener('keydown', (e) => { if (e.key === 'Enter') { e.preventDefault(); doSave(); } });
  setTimeout(() => { if (document.body.contains(ov)) ov.querySelector('#projPass').focus(); }, 250);
}

/** 口令输入弹窗：返回输入值（取消返回 null）——打开/对比加密工程共用 */
function askProjectPassword(title) {
  return new Promise((resolve) => {
    const root = $('#modalRoot');
    const ov = document.createElement('div');
    ov.className = 'overlay';
    ov.innerHTML = `
      <div class="modal" role="dialog" style="width:420px">
        <h3>${U.escHtml(title || '输入口令')}</h3>
        <div class="frow"><label>口令</label><input id="askPass" type="password" autocomplete="off"/></div>
        <div class="m-actions">
          <button type="button" class="tb" data-act="cancel">取消</button>
          <button type="button" class="tb primary" data-act="ok">确定</button>
        </div>
      </div>`;
    root.appendChild(ov);
    ov.tabIndex = -1; ov.focus();
    const done = (v) => { ov.remove(); resolve(v); };
    ov.querySelector('[data-act=cancel]').onclick = () => done(null);
    ov.querySelector('[data-act=ok]').onclick = () => done(ov.querySelector('#askPass').value);
    ov.addEventListener('keydown', (e) => {
      if (e.key === 'Escape') { e.stopPropagation(); done(null); }
      if (e.key === 'Enter') { e.preventDefault(); done(ov.querySelector('#askPass').value); }
    });
    setTimeout(() => { if (document.body.contains(ov)) ov.querySelector('#askPass').focus(); }, 250);
  });
}

/** 解析工程文件文本：若是加密信封则弹口令解密；返回数据对象或 null（已 toast） */
async function parseProjectText(text, title) {
  let data = null;
  try { data = JSON.parse(text); } catch (e) { data = null; }
  if (data && data.app === 'NetTopo-Enc') {
    if (!U.isProjectCryptoAvailable()) { toast('当前环境不支持解密（缺少 WebCrypto）'); return null; }
    const pass = await askProjectPassword(title || '该工程已加密，请输入口令');
    if (pass == null) return null;
    try { data = JSON.parse(await U.decryptProjectText(text, pass)); }
    catch (err) { toast('解密失败：口令错误或文件已损坏'); return null; }
  }
  return data;
}

/** 解析并应用工程数据（打开工程 / 恢复备份共用） */
async function applyProjectData(data) {
  const renderer = TopoApp.core.renderer;
  if (!data || data.app !== 'NetTopo' || !Array.isArray(data.nodes)) {
    toast('工程文件格式不正确'); return false;
  }
  if (Array.isArray(data.customTypes) || (data.typeOverrides && typeof data.typeOverrides === 'object')) {
    // 清洗非法颜色/图片，防止恶意工程注入 HTML/SVG
    const cleaned = U.sanitizeTypeData(data.typeOverrides, data.customTypes);
    if (Array.isArray(data.customTypes)) { U.customTypes = cleaned.customTypes; U.saveCustomTypes(); }
    if (data.typeOverrides && typeof data.typeOverrides === 'object') { U.typeOverrides = cleaned.overrides; U.saveTypeOverrides(); }
  }
  const cleaned = U.sanitizeGraph(data.nodes, data.links, data.texts);
  state.nodes = cleaned.nodes;
  state.links = cleaned.links;
  state.texts = cleaned.texts;
  state.regions = U.sanitizeRegions(data.regions);
  state.underlay = U.sanitizeUnderlay(data.underlay);
  state.sel = { kind: null, id: null };
  state.undoStack = [];
  state.redoStack = [];
  if (typeof data.showLabels === 'boolean') state.showLabels = data.showLabels;
  if (typeof data.showSubnets === 'boolean') state.showSubnets = data.showSubnets;
  if (typeof data.orthoLinks === 'boolean') { state.orthoLinks = data.orthoLinks; try { localStorage.setItem('nettopo.orthoLinks', state.orthoLinks ? '1' : '0'); } catch (e) { /* ignore */ } }
  if (typeof data.hideTerminals === 'boolean') { state.hideTerminals = data.hideTerminals; try { localStorage.setItem('nettopo.hideTerminals', state.hideTerminals ? '1' : '0'); } catch (e) { /* ignore */ } }
  renderer.orthoLinks = state.orthoLinks;
  if (data.subnetNames && typeof data.subnetNames === 'object') state.subnetNames = U.sanitizeSubnetNames(data.subnetNames);
  state.downLinks = new Set(Array.isArray(data.downLinks) ? data.downLinks : []);
  // 多图纸（v3）：恢复全部页；各页分别 sanitize 并推进全局 id 计数器，避免跨页 id/监控配置冲突
  state.sheets = []; state.sheetIdx = 0; state.sheetSeq = 0;
  if (Array.isArray(data.sheets) && data.sheets.length) {
    data.sheets.forEach((sp, i) => {
      if (!sp || typeof sp !== 'object') return;
      const c = U.sanitizeGraph(sp.nodes, sp.links, sp.texts);
      const sheet = {
        id: (typeof sp.id === 'string' && /^[A-Za-z0-9_-]{1,32}$/.test(sp.id)) ? sp.id : ('p' + (++state.sheetSeq)),
        name: typeof sp.name === 'string' ? sp.name.trim().slice(0, 64) : ('页面 ' + (state.sheets.length + 1)),
        nodes: c.nodes, links: c.links, texts: c.texts,
        regions: U.sanitizeRegions(sp.regions),
          underlay: U.sanitizeUnderlay(sp.underlay),
        pan: (sp.pan && typeof sp.pan === 'object') ? { x: Number(sp.pan.x) || 0, y: Number(sp.pan.y) || 0 } : null,
        zoom: Number(sp.zoom) || null
      };
      U.seedCounters(sheet.nodes, sheet.links, sheet.texts, sheet.regions);
      state.sheets.push(sheet);
      const pid = /^p(\d+)$/.exec(sheet.id);
      if (pid) state.sheetSeq = Math.max(state.sheetSeq, parseInt(pid[1], 10) || 0);
    });
    state.sheetIdx = Math.min(Math.max(0, parseInt(data.sheetIdx, 10) || 0), state.sheets.length - 1);
    const act = state.sheets[state.sheetIdx];
    // 畸形工程（sheets 条目全为非对象）会得到空数组：按单页语义回落，不能让 act 为 undefined 抛错
    // （此时 state.nodes/links/regions 已被改写，抛错会留下半应用状态）
    if (act) {
      act.nodes = state.nodes; act.links = state.links; act.texts = state.texts; // 顶层即当前页（避免二次 sanitize）
      act.regions = state.regions;
      // 底图取活动页那一份（与 restoreGraph / switchSheet 同口径，老工程顶层缺 underlay 时也能取回）
      state.underlay = U.sanitizeUnderlay(act.underlay || state.underlay);
      act.underlay = state.underlay;
    }
    refreshSheets();
  }
  renderer.showLabels = state.showLabels;
  renderer.hideTerminals = state.hideTerminals;
  renderer.showSubnets = state.showSubnets;
  renderer.subnetNames = state.subnetNames;
  renderer.setDownLinks(state.downLinks);
  U.seedCounters(state.nodes, state.links, state.texts, state.regions);
  // 恢复自定义配置模板（B）：白名单合并，工程覆盖本机同名
  if (data.cfgTemplates) {
    const n = U.mergeCustomCfgTemplates(data.cfgTemplates);
    if (n > 0) toast('已恢复自定义配置模板（' + n + ' 个，覆盖本机同名）');
  }
  // 恢复监控配置（A）：结构清洗 + 密码密文校验 + 解密 + 持久化（在 reconcileMonitors 之前完成）
  if (data.monitorCfg) await restoreMonitorCfgFromProject(data.monitorCfg);
  updateUndoBtns();
  Layout.separateOverlaps(state.nodes); // 工程数据本身有节点重叠（异常/老版本工程）时推开，正常工程为 no-op
  renderer.setData(state.nodes, state.links, state.texts, state.regions);
  const vw = normView(data.pan, data.zoom);
  if (vw) renderer.setView(vw.pan, vw.zoom);
  else renderer.fit();
  applyUnderlay();   // 工程文件里的底图必须在打开后立即绘制（此前只赋了 state.underlay，画布空白）
  refreshAll();
  saveGraph();
  reconcileMonitors();
  return true;
}

/** 工程文件大小上限（20MB）：同步 JSON.parse 超大文本会冻结渲染线程（Electron 主窗口无响应，
 *  只能强杀）。打开工程与工程对比走的是同一条 readFile→decodeBytes→parseProjectText 链路，
 *  守卫必须两处都过——只补一处会留下同类路径（L13 修复遗漏点）。 */
const PROJECT_MAX_BYTES = 20 * 1024 * 1024;
function assertProjectSize(file, buffer) {
  if (file && typeof file.size === 'number' && file.size > PROJECT_MAX_BYTES) { toast('工程文件过大（超过 20MB），已取消打开'); return false; }
  if (buffer && buffer.byteLength > PROJECT_MAX_BYTES) { toast('工程文件过大（超过 20MB），已取消打开'); return false; }
  return true;
}

async function loadProject(file) {
  // 工程文件大小上限（20MB，与 CSV/Excel 导入同口径）：同步 JSON.parse 超大文本会冻结渲染线程。
  // 两道判定都保留：file.size 在 readFile 前拦住（省掉一次全量读），byteLength 兜住其缺失/失真的浏览器差异
  if (file && typeof file.size === 'number' && file.size > PROJECT_MAX_BYTES) {
    toast('工程文件过大（超过 20MB），已取消打开'); return;
  }
  const { buffer } = await U.readFile(file);
  if (!assertProjectSize(file, buffer)) return;
  const data = await parseProjectText(U.decodeBytes(buffer), '该工程已加密，请输入口令打开');
  if (!data) return;
  if (!data || data.app !== 'NetTopo' || !Array.isArray(data.nodes)) {
    toast('工程文件格式不正确'); return;
  }
  if (state.nodes.length && !(await confirmBox('打开工程将替换当前拓扑，是否继续？'))) return;
  if (await applyProjectData(data)) toast(`已打开工程：${state.nodes.length} 台设备、${state.links.length} 条链路`);
}

/* ================= 备份管理（桌面版本地备份库） ================= */
const BACKUP_ICON_HTML = '<svg viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round"><rect x="3.5" y="8.5" width="17" height="10" rx="1.8"/><path d="M3.5 8.5v-3h17v3M9 12h6"/></svg>';

function fmtBackupTime(ms) {
  const d = new Date(ms);
  const p = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}:${p(d.getSeconds())}`;
}
function fmtBackupSize(n) {
  if (n < 1024) return n + ' B';
  if (n < 1024 * 1024) return (n / 1024).toFixed(1) + ' KB';
  return (n / 1024 / 1024).toFixed(2) + ' MB';
}

/** 立即备份当前工程（桌面版写入备份库，浏览器版回退为下载） */
async function backupNow() {
  if (!state.nodes.length) { toast('画布为空，无需备份'); return; }
  const data = await buildProjectData();
  if (window.topoBackup) {
    window.topoBackup.save({ content: JSON.stringify(data, null, 2), label: 'manual', keep: state.autoBackup.keep }).then((res) => {
      if (res && res.ok) toast('已备份工程（' + res.name + '，共 ' + res.count + ' 份）');
      else toast('备份失败：' + ((res && res.error) || '未知错误'));
    }).catch(() => toast('备份失败'));
  } else {
    U.download(`网络拓扑备份_${U.fmtDate()}.nettopo`, new Blob([JSON.stringify(data, null, 2)], { type: 'application/json;charset=utf-8' }));
    toast('浏览器版不支持备份库，已下载备份文件');
  }
}

/** 备份管理弹窗：浏览 / 恢复 / 删除 / 立即备份 / 清空 */
function openBackupManager() {
  if (!window.topoBackup) {
    openModal({
      title: '备份管理',
      sub: '备份管理为桌面版专属功能：自动/手动备份集中保存在本机备份库，可浏览、恢复与清理。浏览器版仍可通过下载保存备份文件。',
      submit: '知道了',
      onSubmit: () => {}
    });
    return;
  }
  const root = $('#modalRoot');
  const ov = document.createElement('div');
  ov.className = 'overlay';
  ov.innerHTML = `
    <div class="modal" role="dialog" style="width:620px">
      <h3>备份管理</h3>
      <div class="m-sub" id="bkSub">正在读取备份列表…</div>
      <div class="v-list" id="bkList" style="max-height:52vh"></div>
      <div class="m-actions">
        <button type="button" class="tb danger" data-act="clear">清空全部</button>
        <span style="flex:1"></span>
        <button type="button" class="tb" data-act="folder"><i class="ic" data-ic="folder"></i>打开备份文件夹</button>
        <button type="button" class="tb" data-act="now"><i class="ic" data-ic="save"></i>立即备份</button>
        <button type="button" class="tb" data-act="close">关闭</button>
      </div>
    </div>`;
  root.appendChild(ov);
  ov.tabIndex = -1; ov.focus();
  const close = () => ov.remove();
  ov.addEventListener('pointerdown', (e) => { if (e.target === ov) close(); });
  ov.addEventListener('keydown', (e) => { if (e.key === 'Escape') { e.stopPropagation(); close(); } });

  const listEl = ov.querySelector('#bkList');
  const subEl = ov.querySelector('#bkSub');
  const busy = new Set(); // 防止重复点击

  async function refreshList() {
    let res;
    try { res = await window.topoBackup.list(); } catch (e) { res = { ok: false, error: String(e && e.message || e) }; }
    if (!ov.isConnected) return;
    if (!res || !res.ok) { subEl.textContent = (res && res.error) || '读取备份列表失败'; listEl.innerHTML = ''; return; }
    const items = res.items || [];
    subEl.textContent = `共 ${items.length} 份备份 · 保留最近 ${Math.min(200, Math.max(1, state.autoBackup.keep || 30))} 份 · 内容有变化的自动备份按间隔写入`;
    (async () => { try { const dr = await window.topoBackup.getDir(); if (dr && dr.ok && subEl.isConnected) subEl.textContent += '\n目录：' + dr.dir + (dr.custom ? '（自定义）' : ''); } catch (e) {} })();
    if (!items.length) {
      listEl.innerHTML = '<div class="vrow ok"><span class="v-ic">✓</span><span class="v-msg">暂无备份，点击「立即备份」创建第一份。</span></div>';
      return;
    }
    listEl.innerHTML = items.map((it) => `
      <div class="vrow" data-name="${U.escHtml(it.name)}">
        <span class="v-ic" style="background:var(--accent)">${BACKUP_ICON_HTML}</span>
        <span class="v-msg">
          <b style="color:var(--text)">${U.escHtml(it.name)}</b><br>
          <span style="color:var(--muted)">${fmtBackupTime(it.time)} · ${fmtBackupSize(it.size)}</span>
        </span>
        <button type="button" class="tb" data-act="diff" title="当前画布 vs 该备份：设备与链路差异">对比</button>
        <button type="button" class="tb" data-act="restore" title="恢复该备份（替换当前拓扑）">恢复</button>
        <button type="button" class="tb icon danger" data-act="del" title="删除该备份">
          <i class="ic" data-ic="trash"></i>
        </button>
      </div>`).join('');
    U.fillIcons();
  }

  listEl.addEventListener('click', async (e) => {
    const row = e.target.closest('.vrow');
    const btn = e.target.closest('button[data-act]');
    if (!row || !btn) return;
    const name = row.dataset.name;
    const act = btn.dataset.act;
    if (busy.has(name + act)) return;
    if (act === 'del') {
      if (!(await confirmBox(`删除备份「${name}」？此操作不可撤销。`))) return;
      busy.add(name + act);
      let res;
      try { res = await window.topoBackup.remove(name); } catch (err) { res = { ok: false, error: String(err && err.message || err) }; }
      busy.delete(name + act);
      if (res && res.ok) toast('已删除备份');
      else toast('删除失败：' + ((res && res.error) || '未知错误'));
      refreshList();
    } else if (act === 'diff') {
      busy.add(name + act);
      let res;
      try { res = await window.topoBackup.read(name); } catch (err) { res = { ok: false, error: String(err && err.message || err) }; }
      busy.delete(name + act);
      if (!res || !res.ok) { toast('读取备份失败：' + ((res && res.error) || '未知错误')); return; }
      let data;
      try { data = JSON.parse(res.content); } catch (e) { toast('备份内容解析失败'); return; }
      if (!data || data.app !== 'NetTopo' || !Array.isArray(data.nodes)) { toast('备份文件格式不正确'); return; }
      const d = U.diffProjects({ nodes: state.nodes, links: state.links }, { nodes: data.nodes, links: data.links || [] });
      showProjectDiff(d, name, `${data.nodes.length} 设备 / ${(data.links || []).length} 链路`);
    } else if (act === 'restore') {
      if (state.nodes.length && !(await confirmBox(`恢复备份「${name}」将替换当前拓扑，是否继续？`))) return;
      busy.add(name + act);
      let res;
      try { res = await window.topoBackup.read(name); } catch (err) { res = { ok: false, error: String(err && err.message || err) }; }
      busy.delete(name + act);
      if (!res || !res.ok) { toast('恢复失败：' + ((res && res.error) || '未知错误')); return; }
      let data;
      try { data = JSON.parse(res.content); } catch (e) { toast('备份内容解析失败'); return; }
      if (!data || data.app !== 'NetTopo' || !Array.isArray(data.nodes)) { toast('备份文件格式不正确'); return; }
      close();
      if (await applyProjectData(data)) toast(`已恢复备份：${state.nodes.length} 台设备、${state.links.length} 条链路`);
    }
  });

  ov.querySelector('[data-act=close]').onclick = close;
  ov.querySelector('[data-act=folder]').onclick = () => {
    window.topoBackup.openFolder().then((res) => { if (res && !res.ok) toast('打开文件夹失败：' + (res.error || '')); }).catch(() => {});
  };
  ov.querySelector('[data-act=now]').onclick = async () => {
    if (!state.nodes.length) { toast('画布为空，无需备份'); return; }
    const data = await buildProjectData();
    let res;
    try { res = await window.topoBackup.save({ content: JSON.stringify(data, null, 2), label: 'manual', keep: state.autoBackup.keep }); } catch (err) { res = { ok: false, error: String(err && err.message || err) }; }
    if (res && res.ok) toast('已备份工程（' + res.name + '）');
    else toast('备份失败：' + ((res && res.error) || '未知错误'));
    refreshList();
  };
  ov.querySelector('[data-act=clear]').onclick = async () => {
    if (!(await confirmBox('清空全部备份？此操作不可撤销。'))) return;
    let res;
    try { res = await window.topoBackup.removeAll(); } catch (err) { res = { ok: false, error: String(err && err.message || err) }; }
    if (res && res.ok) toast('已清空 ' + (res.removed || 0) + ' 份备份');
    else toast('清空失败：' + ((res && res.error) || '未知错误'));
    refreshList();
  };

  refreshList();
}

/* ================= 新建 ================= */
async function newGraph() {
  const renderer = TopoApp.core.renderer;
  if (state.nodes.length && !(await confirmBox('新建将清空当前拓扑，是否继续？'))) return;
  setLayoutCancel(true);
  setMode('normal');
  state.nodes = [];
  state.links = [];
  state.texts = []; // 空白画布不保留旧文本框
  state.regions = []; // 空白画布不保留旧区域
  state.downLinks = new Set(); // 故障标记一并重置（链路已不存在）
  renderer.setDownLinks(state.downLinks);
  state.sel = { kind: null, id: null };
  state.undoStack = [];
  state.redoStack = [];
  state.blank = true; // 空白画布：无表格也可直接添加设备/连线
  updateUndoBtns();
  renderer.setData(state.nodes, state.links, state.texts, state.regions);
  refreshAll();
  saveGraph();
  toast('已新建空白画布：点击「添加设备」或右键画布添加设备');
}

/* ================= 机房平面图底图 =================
 * 把机房/楼层的平面图垫在画布最底层当参照，设备按真实位置摆放。每张图纸一张底图，
 * 图片以 dataURL 存进工程文件（所以体积有 6MB 硬上限——否则一张扫描图会让每次自动备份都变成几十 MB）。
 * 「调整底图」模式下可直接拖动移动、右下角手柄缩放；锁定后不再响应拖动（防误移动）。 */
let underlaySaveTimer = null;
/** 内容包围盒（设备 + 文字）：底图初始尺寸与「对齐内容」用 */
function contentBox() {
  let minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity;
  for (const n of state.nodes) { minX = Math.min(minX, n.x); minY = Math.min(minY, n.y); maxX = Math.max(maxX, n.x + n.w); maxY = Math.max(maxY, n.y + n.h); }
  for (const t of state.texts) { minX = Math.min(minX, t.x); minY = Math.min(minY, t.y); maxX = Math.max(maxX, t.x + (t.w || 160)); maxY = Math.max(maxY, t.y + (t.h || 40)); }
  if (!isFinite(minX)) return { x: 0, y: 0, w: 0, h: 0 };
  return { x: minX, y: minY, w: maxX - minX, h: maxY - minY };
}
/** 把当前底图交给渲染层（拖动/缩放改动回写 state；落盘 600ms 防抖——拖动中不断序列化几 MB 图片会卡） */
function applyUnderlay() {
  const renderer = TopoApp.core.renderer;
  if (!renderer || typeof renderer.setUnderlay !== 'function') return;
  renderer.setUnderlay(state.underlay, (patch) => {
    if (!state.underlay) return;
    for (const [k, v] of Object.entries(patch || {})) if (Number.isFinite(v)) state.underlay[k] = v;
    if (state.sheets[state.sheetIdx]) state.sheets[state.sheetIdx].underlay = state.underlay;
    renderer.setUnderlay(state.underlay);   // 立即重绘（拖动要跟手）
    renderer.update();                      // 拖动路径必须显式重绘：setUnderlay 只清重建标记，不触发帧
    if (underlaySaveTimer) clearTimeout(underlaySaveTimer);
    underlaySaveTimer = setTimeout(() => { underlaySaveTimer = null; try { saveGraph(); } catch (e) { /* ignore */ } }, 600);
  });
  // setUnderlay 只清「重建标记」，真正的 DOM 重建在 update() 里（_renderUnderlay）：
  // 不下发这一帧，调用方拿到的仍是上一张底图（切页/打开工程/撤销恢复都会表现为「底图没出现」）。
  renderer.update();
}
function openUnderlayPanel() {
  const renderer = TopoApp.core.renderer;
  const root = $('#modalRoot');
  const ov = document.createElement('div');
  ov.className = 'overlay';
  const u = state.underlay;
  ov.innerHTML = `
    <div class="modal" role="dialog" style="width:740px;max-height:84vh;display:flex;flex-direction:column">
      <h3>机房平面图底图</h3>
      <div class="m-sub">导入机房/楼层平面图作为画布底图（<b>每张图纸一张</b>，随工程保存）。勾选「调整底图」后可直接在画布上<b>拖动移动</b>、<b>右下角手柄缩放</b>；锁定后不再响应拖动。导出 PDF / 图片 / SVG <b>会带上底图</b>（与屏幕所见一致），Visio 导出不含底图。</div>
      <div class="frow"><label>图片（PNG / JPG / GIF / WebP / SVG，建议 2MB 以内）</label>
        <input id="ulFile" type="file" accept="image/png,image/jpeg,image/gif,image/webp,image/svg+xml"/></div>
      <div id="ulInfo" class="m-sub" style="margin:2px 0 8px"></div>
      <div class="frow" style="display:flex;gap:14px;align-items:center;flex-wrap:wrap">
        <label style="display:flex;align-items:center;gap:5px;margin:0"><input id="ulVisible" type="checkbox"/> 显示底图</label>
        <label style="display:flex;align-items:center;gap:5px;margin:0"><input id="ulAdjust" type="checkbox"/> 调整底图（拖动/缩放）</label>
        <label style="display:flex;align-items:center;gap:5px;margin:0"><input id="ulLocked" type="checkbox"/> 锁定位置</label>
        <label style="display:flex;align-items:center;gap:5px;margin:0">不透明度 <input id="ulOpacity" type="range" min="5" max="100" step="5" style="width:110px"/><span id="ulOpacityVal" style="width:40px;text-align:right"></span></label>
      </div>
      <div class="frow" style="display:flex;gap:8px;align-items:flex-end;flex-wrap:wrap">
        <div class="frow" style="margin:0"><label>X</label><input id="ulX" type="number" style="width:88px"/></div>
        <div class="frow" style="margin:0"><label>Y</label><input id="ulY" type="number" style="width:88px"/></div>
        <div class="frow" style="margin:0"><label>宽</label><input id="ulW" type="number" style="width:88px"/></div>
        <div class="frow" style="margin:0"><label>高</label><input id="ulH" type="number" style="width:88px"/></div>
        <button type="button" class="tb" id="ulFit">对齐内容（设备范围）</button>
        <button type="button" class="tb" id="ulReset">按原始比例</button>
      </div>
      <div class="m-actions">
        <button type="button" class="tb" id="ulRemove"${u ? '' : ' disabled'}>移除底图</button>
        <span style="flex:1"></span>
        <button type="button" class="tb" data-act="close">关闭</button>
      </div>
    </div>`;
  root.appendChild(ov);
  ov.tabIndex = -1; ov.focus();
  const close = () => ov.remove();
  ov.addEventListener('pointerdown', (e) => { if (e.target === ov) close(); });
  ov.addEventListener('keydown', (e) => { if (e.key === 'Escape') { e.stopPropagation(); close(); } });
  ov.querySelector('[data-act=close]').onclick = close;
  const infoEl = ov.querySelector('#ulInfo');
  const ids = ['#ulVisible', '#ulAdjust', '#ulLocked', '#ulOpacity', '#ulX', '#ulY', '#ulW', '#ulH', '#ulFit', '#ulReset'];
  const sync = () => {
    const c = state.underlay;
    ov.querySelector('#ulVisible').checked = !!(c && c.visible !== false);
    ov.querySelector('#ulAdjust').checked = !!(c && c.adjust);
    ov.querySelector('#ulLocked').checked = !!(c && c.locked);
    const op = c ? Math.round((c.opacity == null ? 0.85 : c.opacity) * 100) : 85;
    ov.querySelector('#ulOpacity').value = String(op);
    ov.querySelector('#ulOpacityVal').textContent = op + '%';
    ov.querySelector('#ulX').value = c ? Math.round(c.x) : '';
    ov.querySelector('#ulY').value = c ? Math.round(c.y) : '';
    ov.querySelector('#ulW').value = c ? Math.round(c.w) : '';
    ov.querySelector('#ulH').value = c ? Math.round(c.h) : '';
    ov.querySelector('#ulRemove').disabled = !c;
    for (const id of ids) ov.querySelector(id).disabled = !c;
    infoEl.innerHTML = c
      ? ('当前：<b>' + U.escHtml(c.name || '未命名') + '</b>　' + Math.round(c.w) + '×' + Math.round(c.h) + ' @ (' + Math.round(c.x) + ', ' + Math.round(c.y) + ')'
        + '　图片约 <b>' + (c.dataUrl.length / 1024 / 1024).toFixed(2) + ' MB</b>（base64，随工程保存）'
        + (c.dataUrl.length > 2 * 1024 * 1024 ? ' <span style="color:#f59e0b">偏大：会明显增加工程与自动备份体积</span>' : ''))
      : '尚未导入底图。';
    if (typeof renderer.syncUnderlayMode === 'function') renderer.syncUnderlayMode(!!(c && c.adjust && !c.locked));
  };
  const commit = (patch) => {
    if (!state.underlay) return;
    Object.assign(state.underlay, patch);
    state.underlay = U.sanitizeUnderlay(state.underlay);
    if (state.sheets[state.sheetIdx]) state.sheets[state.sheetIdx].underlay = state.underlay;
    applyUnderlay(); renderer.update(); sync();
    if (underlaySaveTimer) clearTimeout(underlaySaveTimer);
    underlaySaveTimer = setTimeout(() => { underlaySaveTimer = null; try { saveGraph(); } catch (e) { /* ignore */ } }, 600);
  };
  ov.querySelector('#ulFile').onchange = async (e) => {
    const f = (e.target.files || [])[0];
    if (!f) return;
    if (f.size > 4.5 * 1024 * 1024) { toast('图片过大（' + (f.size / 1024 / 1024).toFixed(1) + ' MB）：请压到 4MB 以内再导入（base64 后受 6MB 上限约束）'); e.target.value = ''; return; }
    const dataUrl = await new Promise((res) => { const fr = new FileReader(); fr.onload = () => res(String(fr.result || '')); fr.onerror = () => res(''); fr.readAsDataURL(f); });
    if (!U.sanitizeUnderlay({ dataUrl })) { toast('图片格式不受支持（PNG / JPG / GIF / WebP / SVG）或体积超限'); e.target.value = ''; return; }
    const size = await new Promise((res) => {
      const im = new Image();
      im.onload = () => res({ w: im.naturalWidth || 1200, h: im.naturalHeight || 800 });
      im.onerror = () => res({ w: 1200, h: 800 });
      im.src = dataUrl;
    });
    const box = contentBox();
    const targetW = Math.max(400, Math.min(4000, box.w || 1200));
    const scale = targetW / (size.w || 1200);
    state.underlay = U.sanitizeUnderlay({
      dataUrl, name: f.name, x: Math.round(box.x || 0), y: Math.round(box.y || 0),
      w: Math.round(size.w * scale), h: Math.round(size.h * scale), opacity: 0.85, visible: true, locked: false, adjust: true
    });
    if (state.sheets[state.sheetIdx]) state.sheets[state.sheetIdx].underlay = state.underlay;
    applyUnderlay(); renderer.update(); sync(); saveGraph();
    toast('已导入底图：' + f.name + '（' + Math.round(size.w * scale) + '×' + Math.round(size.h * scale) + '；勾选「调整底图」后可拖动摆放）');
    e.target.value = '';
  };
  ov.querySelector('#ulVisible').onchange = (e) => commit({ visible: e.target.checked });
  ov.querySelector('#ulAdjust').onchange = (e) => commit({ adjust: e.target.checked });
  ov.querySelector('#ulLocked').onchange = (e) => commit({ locked: e.target.checked });
  ov.querySelector('#ulOpacity').oninput = (e) => commit({ opacity: Number(e.target.value) / 100 });
  for (const [id, key] of [['#ulX', 'x'], ['#ulY', 'y'], ['#ulW', 'w'], ['#ulH', 'h']]) {
    ov.querySelector(id).onchange = (e) => { const v = Number(e.target.value); if (Number.isFinite(v)) commit({ [key]: v }); };
  }
  ov.querySelector('#ulFit').onclick = () => {
    const box = contentBox();
    if (!box.w || !box.h) { toast('画布暂无内容（设备/文字），无法对齐'); return; }
    const ratio = (state.underlay && state.underlay.w) ? state.underlay.h / state.underlay.w : 0.75;
    commit({ x: Math.round(box.x), y: Math.round(box.y), w: Math.round(box.w), h: Math.round(box.w * ratio) });
    toast('底图已对齐到设备范围（' + Math.round(box.w) + '×' + Math.round(box.w * ratio) + '）');
  };
  ov.querySelector('#ulReset').onclick = () => {
    if (!state.underlay) return;
    const box = contentBox();
    const targetW = Math.max(400, Math.min(4000, box.w || 1200));
    const ratio = state.underlay.h / state.underlay.w;
    commit({ w: Math.round(targetW), h: Math.round(targetW * ratio) });
    toast('已按原始宽高比重新设定尺寸');
  };
  ov.querySelector('#ulRemove').onclick = async () => {
    if (!state.underlay) return;
    if (!(await confirmBox('移除当前图纸的底图？（设备位置不受影响）'))) return;
    state.underlay = null;
    if (state.sheets[state.sheetIdx]) state.sheets[state.sheetIdx].underlay = null;
    applyUnderlay(); renderer.update(); sync(); saveGraph();
    toast('已移除底图');
  };
  sync();
}

// 已抽出到 js/app-proto.js（阶段 2）：openL2Infer（二层拓扑推断）



// 已抽出到 js/app-monitor-core.js（阶段 2）：openMonitorCenter（监控中心）

TopoApp.features.project = { handleImport, loadGraph, openNeighborImport, monitorCredOf, fpKeyOf, trustedFpOf, rememberTrustedFp, openProjectDiff, openAutoBackup, setupAutoBackup, sheetStash, allSheetNodes, refreshSheets, switchSheet, addSheet, renameSheet, removeSheet, exportCSV, exportXlsx, exportInventory, exportInteractiveHtml, exportVisio, exportCanvasScale, exportCanvasTooLarge, exportPdf, exportPdfTiled, renderTopologyPng, exportImage, copyImageToClipboard, openImageExport, monitorCfgSnapshot, restoreNum, restoreMonitorCfgFromProject, currentComplianceRules, buildProjectData, saveProject, askProjectPassword, parseProjectText, applyProjectData, assertProjectSize, loadProject, fmtBackupTime, fmtBackupSize, backupNow, openBackupManager, newGraph, contentBox, applyUnderlay, openUnderlayPanel };
Object.assign(TopoApp.fns, TopoApp.features.project);
})();
