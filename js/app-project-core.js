// @ts-check
/* ============================================================
 * NetTopo app-project-core.js —— 工程数据构建/保存/打开、自动备份、图纸管理与工程对比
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

// 跨模块共享常量：监控机密封装口径（由 app-monitor-core.js 导出，该文件先于本文件加载）
const { SECRET_PREFIX, MON_SECRET_FIELDS, MON_SECRET_STRICT_DROP } = TopoApp.features.monitorCore;
// 底图能力（js/app-project-underlay.js 先于本文件加载）
const { applyUnderlay } = TopoApp.features.projectUnderlay;
const { hasProjectContent } = TopoApp.core;
const { monitorConfigSig } = TopoApp.features.monitorCfgBase;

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
  let lastSaved = '', busy = false;
  // 兜底归一：localStorage 被手改/迁移成 0/NaN 时 setInterval(fn, 0) 会连续触发（每个 tick 全图序列化）
  const mins0 = Number(state.autoBackup.minutes);
  const mins = Number.isFinite(mins0) && mins0 > 0 ? Math.min(120, mins0) : 10;
  setupAutoBackup._timer = setInterval(async () => {
    if (busy || !hasProjectContent()) return;
    busy = true;
    try {
      // 变化检测复用工程字段，排除时间和每次均变化的密文。基线只保留监控配置的签名。
      const base = projectFields();
      const signature = JSON.stringify([base, monitorConfigSig(state.monitorCfg, {})]);
      if (signature === lastSaved) return;
      const data = await buildProjectData(base);
      if (window.topoBackup) {
        const res = await window.topoBackup.save({ content: JSON.stringify(data, null, 2), label: 'auto', keep: state.autoBackup.keep });
        if (!res || !res.ok) throw new Error((res && res.error) || '未知错误');
        toast(backupSavedMessage(res, true));
      } else {
        if (!downloadProject('自动备份', JSON.stringify(data, null, 2))) return;
        toast('已自动备份工程（' + U.fmtDate() + '）');
      }
      // 只提交本次写入的快照，等待期间发生的编辑留到下一轮。
      lastSaved = signature;
    } catch (e) {
      toast('自动备份失败：' + String((e && e.message) || e), 'error');
    } finally { busy = false; }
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
  if (state.underlay) state.underlay.adjust = false; // 调整模式只属于当前页的临时编辑态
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
  // 该页链路已不存在：故障标记不能留成死 id（会污染图例计数与路径分析的排除集）
  for (const l of (s.links || [])) state.downLinks.delete(l.id);
  renderer.setDownLinks(state.downLinks);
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
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) raw = {};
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

/** 生成工程的稳定字段，内部仍引用当前画布，写入前统一冻结快照。 */
function projectFields() {
  const renderer = TopoApp.core.renderer;
  sheetStash(); // sheets 内保持最新
  return {
    app: 'NetTopo',
    version: 3,
    nodes: state.nodes,
    links: state.links,
    texts: state.texts,
    regions: state.regions,
    underlay: !state.sheets.length && state.underlay ? Object.assign({}, state.underlay, { adjust: false }) : null,
    pan: renderer.pan,
    zoom: renderer.zoom,
    sheets: state.sheets.map(sp => sp.underlay
      ? { ...sp, underlay: { ...sp.underlay, adjust: false } } : sp),
    sheetIdx: state.sheetIdx,
    orthoLinks: !!state.orthoLinks,
    customTypes: U.customTypes,
    typeOverrides: U.typeOverrides,
    showLabels: state.showLabels,
    hideTerminals: !!state.hideTerminals,
    showSubnets: state.showSubnets,
    subnetNames: state.subnetNames,
    downLinks: [...state.downLinks],
    cfgTemplates: U.customCfgTemplates || {} // 自定义配置模板（纯文本，无敏感数据）
  };
}

async function buildProjectData(base = projectFields()) {
  // 必须在第一次异步加密前固定图纸、模板和类型，防止混入下一次编辑。
  return { ...U.clone(base), savedAt: new Date().toISOString(), monitorCfg: await monitorCfgSnapshot() };
}

function downloadProject(label, text) {
  const file = new Blob([text], { type: 'application/json;charset=utf-8' });
  if (file.size > PROJECT_MAX_BYTES) {
    toast('工程文件超过 20MB，未下载。请压缩底图或拆分图纸后重试', 'error');
    return false;
  }
  U.download(label + '_' + U.fmtDate() + '.nettopo', file);
  return true;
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
    if (!downloadProject('网络拓扑工程', text)) return;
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
  abortNudgeMerge(true);
  setLayoutCancel(true);
  state.blank = false;
  state.subnetNames = {};
  state.nodes = cleaned.nodes;
  state.links = cleaned.links;
  state.texts = cleaned.texts;
  state.regions = U.sanitizeRegions(data.regions);
  state.underlay = U.sanitizeUnderlay(data.underlay);
  if (state.underlay) state.underlay.adjust = false; // 调整模式不随工程保存（避免重开后底图吃画布事件）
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
  // 按页撤销栈存的是上一个工程的页快照：不清空的话，打开新工程后 Ctrl+Z 会把旧工程
  // 的数据写回当前页并 saveGraph 落盘（跨工程数据污染）
  sheetUndoStore.clear();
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
        underlay: (() => { const u = U.sanitizeUnderlay(sp.underlay); if (u) u.adjust = false; return u; })(),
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
      if (state.underlay) state.underlay.adjust = false;
      act.underlay = state.underlay;
    }
  }
  // 无条件重建页签：旧版单页工程没有 sheets，必须把上一个工程残留的页签清掉
  refreshSheets();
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
  await restoreMonitorCfgFromProject(data.monitorCfg);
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
  if (hasProjectContent() && !(await confirmBox('打开工程将替换当前工程的全部图纸和设备监控配置，是否继续？'))) return;
  if (await applyProjectData(data)) toast(`已打开工程：${state.nodes.length} 台设备、${state.links.length} 条链路`);
}

/* ================= 备份管理（桌面版本地备份库） ================= */
const BACKUP_ICON_HTML = '<svg viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round"><rect x="3.5" y="8.5" width="17" height="10" rx="1.8"/><path d="M3.5 8.5v-3h17v3M9 12h6"/></svg>';

function backupSavedMessage(res, automatic = false) {
  const msg = (automatic ? '已自动备份工程' : '已备份工程') + '（' + res.name + '，共 ' + res.count + ' 份）';
  return res.cleanupFailed ? msg + '，有 ' + res.cleanupFailed + ' 份旧备份未能清理' : msg;
}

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
  if (!hasProjectContent()) { toast('画布为空，无需备份'); return; }
  const data = await buildProjectData();
  if (window.topoBackup) {
    window.topoBackup.save({ content: JSON.stringify(data, null, 2), label: 'manual', keep: state.autoBackup.keep }).then((res) => {
      if (res && res.ok) toast(backupSavedMessage(res));
      else toast('备份失败：' + ((res && res.error) || '未知错误'));
    }).catch(() => toast('备份失败'));
  } else {
    if (!downloadProject('网络拓扑备份', JSON.stringify(data, null, 2))) return;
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
      if (hasProjectContent() && !(await confirmBox(`恢复备份「${name}」将替换当前工程的全部图纸和设备监控配置，是否继续？`))) return;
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
    if (!hasProjectContent()) { toast('画布为空，无需备份'); return; }
    const data = await buildProjectData();
    let res;
    try { res = await window.topoBackup.save({ content: JSON.stringify(data, null, 2), label: 'manual', keep: state.autoBackup.keep }); } catch (err) { res = { ok: false, error: String(err && err.message || err) }; }
    if (res && res.ok) toast(backupSavedMessage(res));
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
  if (hasProjectContent() && !(await confirmBox('新建将清空当前工程的全部图纸、底图和设备监控配置，是否继续？'))) return false;
  abortNudgeMerge(true);
  setLayoutCancel(true);
  setMode('normal');
  // 旧拓扑的静默监控不能留在后台：采集/备份/告警会继续跑，monitorCfg 还会被写进后续工程
  for (const n of allSheetNodes()) stopMonitorForNode(n.id);
  state.monitorCfg = {};
  saveMonitorCfg().catch(() => {});
  state.nodes = [];
  state.links = [];
  state.texts = []; // 空白画布不保留旧文本框
  state.regions = []; // 空白画布不保留旧区域
  state.sheets = []; state.sheetIdx = 0; state.sheetSeq = 0;
  sheetUndoStore.clear();
  state.underlay = null;
  state.subnetNames = {};
  renderer.setSubnetView(state.showSubnets, state.subnetNames);
  refreshSheets();
  applyUnderlay();
  state.downLinks = new Set(); // 故障标记一并重置（链路已不存在）
  renderer.setDownLinks(state.downLinks);
  state.sel = { kind: null, id: null };
  state.undoStack = [];
  state.redoStack = [];
  state.blank = true; // 空白画布：无表格也可直接添加设备/连线
  updateUndoBtns();
  renderer.setData(state.nodes, state.links, state.texts, state.regions);
  refreshAll();
  reconcileMonitors();
  saveGraph();
  toast('已新建空白画布：点击「添加设备」或右键画布添加设备');
  return true;
}

TopoApp.features.projectCore = { openProjectDiff, openAutoBackup, setupAutoBackup, sheetStash, allSheetNodes, refreshSheets, switchSheet, addSheet, renameSheet, removeSheet, monitorCfgSnapshot, restoreNum, restoreMonitorCfgFromProject, currentComplianceRules, buildProjectData, saveProject, askProjectPassword, parseProjectText, applyProjectData, assertProjectSize, loadProject, fmtBackupTime, fmtBackupSize, backupNow, openBackupManager, newGraph };
Object.assign(TopoApp.fns, TopoApp.features.projectCore);
})();
