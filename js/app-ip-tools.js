// @ts-check
/* ============================================================
 * NetTopo app-ip-tools.js —— 自动布局、布局预设与 IP 规划/改段/子网计算
 * 阶段 2 从 app.js 抽出；依赖 app-core.js 的共享状态与晚绑定桥。
 * ============================================================ */
(function () {
'use strict';
const { U, Layout, $, $$, state } = TopoApp.core;
// 仍留在 app.js 的公共函数：晚绑定，调用时再解析（见 app-core.js 的 late 代理）
const { toast, pushUndo, refreshAll, saveGraph, fallbackCopy, getLayoutCancel, setLayoutCancel } = TopoApp.late;

/* ================= 自动布局 ================= */
function autoLayout() {
  const renderer = TopoApp.core.renderer;
  if (!state.nodes.length) return;
  pushUndo(); // 力导向重排同样入撤销栈（与其余布局预设一致），否则误触发无法恢复
  setLayoutCancel(false);
  // 先给节点一个圆环初始位（layout 内部处理）
  const pts = {};
  const n = state.nodes.length;
  const cx = renderer.bbox() ? renderer.bbox().x + renderer.bbox().w / 2 : 0;
  const cy = renderer.bbox() ? renderer.bbox().y + renderer.bbox().h / 2 : 0;
  const R = Math.max(280, Math.sqrt(n) * 150);
  state.nodes.forEach((nd, i) => {
    const ang = (i / n) * Math.PI * 2;
    pts[nd.id] = { x: cx + Math.cos(ang) * R, y: cy + Math.sin(ang) * R };
  });
  Layout.runLayout(state.nodes, state.links, () => renderer.update(), {
    cancel: () => getLayoutCancel() || state.mode !== 'normal'
  }).then(() => {
    if (!getLayoutCancel()) renderer.fit();
    renderer.update();
    saveGraph(); // 布局后的位置也持久化
  });
}


/* ================= 布局预设 ================= */
function viewCenter() {
  const renderer = TopoApp.core.renderer;
  const r = $('#svg').getBoundingClientRect();
  return renderer.toWorld(r.left + r.width / 2, r.top + r.height / 2);
}

function applyLayoutPreset(kind) {
  const renderer = TopoApp.core.renderer;
  if (!state.nodes.length) { toast('画布为空，请先添加设备'); return; }
  pushUndo();
  const c = viewCenter();
  if (kind === 'ring') Layout.ringLayout(state.nodes, { cx: c.x, cy: c.y });
  else if (kind === 'grid') Layout.gridLayout(state.nodes, { cx: c.x, cy: c.y });
  else if (kind === 'layer') Layout.layerLayout(state.nodes, { cx: c.x, cy: c.y });
  else if (kind === 'tier') Layout.tierLayout(state.nodes, { cx: c.x, cy: c.y });
  else if (kind === 'topo') Layout.layerTopoLayout(state.nodes, state.links, { cx: c.x, cy: c.y });
  renderer.setData(state.nodes, state.links, state.texts, state.regions);
  refreshAll();
  renderer.fit();
  saveGraph();
  toast(kind === 'ring' ? '已应用环形布局' : kind === 'grid' ? '已应用网格布局' : kind === 'tier' ? '已应用三层架构布局（核心-汇聚-接入）' : kind === 'topo' ? '已应用拓扑分层布局（最少交叉）' : '已应用分层布局（按类型）');
}

// 已抽出到 js/app-analysis.js（阶段 2）：路径分析


// 已抽出到 js/app-analysis.js（阶段 2）：单点故障 / 故障影响



/* ================= IP 规划清单 ================= */
function openIpPlan() {
  if (!state.nodes.length) { toast('画布为空，请先导入或添加设备'); return; }
  const { rows, subnets } = U.ipPlan(state.nodes, state.links);
  const root = $('#modalRoot');
  const ov = document.createElement('div');
  ov.className = 'overlay';
  ov.innerHTML = `
    <div class="modal" role="dialog" style="width:560px">
      <h3>IP 规划清单</h3>
      <div class="m-sub">已按设备分组（${rows.length} 行，子网 ${subnets.length} 个）；Excel 中「设备名」列按设备合并单元格</div>
      <div class="m-actions">
        <button type="button" class="tb" data-act="copy">复制清单</button>
        <button type="button" class="tb" data-act="csv">导出 CSV</button>
        <button type="button" class="tb" data-act="xlsx">导出 Excel</button>
        <button type="button" class="tb" data-act="close">关闭</button>
      </div>
    </div>`;
  root.appendChild(ov);
  ov.tabIndex = -1; ov.focus();
  const close = () => ov.remove();
  const text = () => {
    const head = Object.keys(rows[0] || {});
    const lines = [head.join('\t')].concat(rows.map(r => head.map(k => r[k] == null ? '' : String(r[k])).join('\t')));
    lines.push('');
    lines.push('== 子网统计 ==');
    lines.push('网段\t设备数\t设备');
    for (const s of subnets) lines.push(s.cidr + '\t' + s.devices.length + '\t' + s.devices.join(', '));
    return lines.join('\n');
  };
  ov.addEventListener('pointerdown', (e) => { if (e.target === ov) close(); });
  ov.querySelector('[data-act=close]').onclick = close;
  ov.querySelector('[data-act=copy]').onclick = () => {
    const done = () => toast('IP 规划清单已复制');
    if (navigator.clipboard && navigator.clipboard.writeText) navigator.clipboard.writeText(text()).then(done).catch(() => fallbackCopy(text(), done));
    else fallbackCopy(text(), done);
  };
  ov.querySelector('[data-act=csv]').onclick = () => {
    const head = Object.keys(rows[0] || {});
    const arr = [head].concat(rows.map(r => head.map(k => r[k] == null ? '' : String(r[k]))));
    arr.push([]); arr.push(['== 子网统计 ==']);
    arr.push(['网段', '设备数', '设备']);
    for (const s of subnets) arr.push([s.cidr, s.devices.length, s.devices.join(', ')]);
    U.download(`IP规划_${U.fmtDate()}.csv`, new Blob([U.buildCSV(arr)], { type: 'text/csv;charset=utf-8' }));
    toast('已导出 IP 规划 CSV');
  };
  ov.querySelector('[data-act=xlsx]').onclick = () => {
    if (!window.XLSX) { toast('未加载 Excel 解析库（需联网），请改用 CSV 导出'); return; }
    const safeRows = rows.map(r => { const o = {}; for (const k in r) o[k] = U.sanitizeCell(r[k]); return o; });
    const wb = window.XLSX.utils.book_new();
    const ws = window.XLSX.utils.json_to_sheet(safeRows);
    // 设备名列合并：同一台设备的连续行合并成一个单元格（第 0 行表头，数据从第 1 行起，设备名列=0）
    const merges = U.deviceMergeRanges(safeRows);
    if (merges.length) ws['!merges'] = merges;
    // 列宽自适应
    const keys = Object.keys(rows[0] || {});
    ws['!cols'] = keys.map(k => ({ wch: Math.min(30, Math.max(8, U.spreadMinMax(rows.map(r => String(r[k] == null ? '' : r[k]).length))[1]) + 2) }));
    window.XLSX.utils.book_append_sheet(wb, ws, 'IP规划');
    // 子网统计 sheet 同样过 sanitizeCell：设备名/网段是用户可控值，未消毒会被 Excel 当公式执行（=HYPERLINK 等）
    window.XLSX.utils.book_append_sheet(wb, window.XLSX.utils.json_to_sheet(subnets.map(s => ({ 网段: U.sanitizeCell(s.cidr), 设备数: s.devices.length, 设备: U.sanitizeCell(s.devices.join(', ')) }))), '子网统计');
    const buf = window.XLSX.write(wb, { type: 'array', bookType: 'xlsx' });
    U.download(`IP规划_${U.fmtDate()}.xlsx`, new Blob([buf], { type: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet' }));
    toast('已导出 IP 规划 Excel（设备名已按设备合并单元格）');
  };
  ov.addEventListener('keydown', (e) => { if (e.key === 'Escape') { e.stopPropagation(); close(); } });
}

/* ================= IP 批量改段 ================= */
function openIpRenumber() {
  const renderer = TopoApp.core.renderer;
  if (!state.nodes.length) { toast('画布为空，请先导入或添加设备'); return; }
  // 收集拓扑中的网段（接口 IP + 管理 IP）
  const subSet = new Map(); // cidr -> 数量
  const count = (ip) => { const s = U.subnetOf(ip); if (s) subSet.set(s, (subSet.get(s) || 0) + 1); };
  for (const l of state.links) { if (l.aIp) count(l.aIp); if (l.bIp) count(l.bIp); }
  for (const n of state.nodes) { for (const m of U.nodeMgmts(n)) count(m); }
  const options = [...subSet.keys()].sort();
  if (!options.length) { toast('拓扑中未发现 IP，无法改段'); return; }
  const root = $('#modalRoot');
  const ov = document.createElement('div');
  ov.className = 'overlay';
  ov.innerHTML = `
    <div class="modal" role="dialog" style="width:520px">
      <h3>IP 批量改段</h3>
      <div class="m-sub">把某个网段整体改到新网段，自动保留主机位（如 192.168.1.5 → 172.20.1.5）</div>
      <div class="m-row">
        <label>原网段</label>
        <select id="rnOld">${options.map(s => `<option value="${s}">${s}（${subSet.get(s)} 个 IP）</option>`).join('')}</select>
      </div>
      <div class="m-row">
        <label>新网段</label>
        <input id="rnNew" type="text" placeholder="例如 172.20.1.0/24" style="width:200px"/>
      </div>
      <div class="m-row"><label style="display:flex;align-items:center;gap:6px"><input id="rnMgmt" type="checkbox" checked/> 同步更新网段内的管理地址</label></div>
      <div class="m-sub" id="rnPreview"></div>
      <div class="m-actions">
        <button type="button" class="tb" data-act="cancel">取消</button>
        <button type="button" class="tb primary" data-act="apply">应用改段</button>
      </div>
    </div>`;
  root.appendChild(ov);
  ov.tabIndex = -1; ov.focus();
  const close = () => ov.remove();
  const preview = () => {
    const oldC = ov.querySelector('#rnOld').value;
    const newC = ov.querySelector('#rnNew').value.trim();
    const info = U.cidrInfo(newC);
    let ifCnt = 0, mgmtCnt = 0, devs = new Set();
    for (const l of state.links) {
      if (l.aIp && U.renumberIp(l.aIp, oldC, newC) !== l.aIp) { ifCnt++; devs.add(l.a); }
      if (l.bIp && U.renumberIp(l.bIp, oldC, newC) !== l.bIp) { ifCnt++; devs.add(l.b); }
    }
    if (ov.querySelector('#rnMgmt').checked) {
      for (const n of state.nodes) { for (const m of U.nodeMgmts(n)) { if (U.renumberIp(m, oldC, newC) !== m) { mgmtCnt++; devs.add(n.id); } } }
    }
    const ok = info ? (info.prefix >= U.cidrInfo(oldC).prefix ? '' : '（注意：新网段主机位更少，超出部分会被截断）') : '（新网段格式无效）';
    ov.querySelector('#rnPreview').textContent = `将更新 ${ifCnt} 个接口 IP、${mgmtCnt} 个管理地址，涉及 ${devs.size} 台设备${ok}`;
  };
  ov.querySelector('#rnOld').addEventListener('change', preview);
  ov.querySelector('#rnNew').addEventListener('input', preview);
  ov.querySelector('#rnMgmt').addEventListener('change', preview);
  preview();
  ov.addEventListener('pointerdown', (e) => { if (e.target === ov) close(); });
  ov.querySelector('[data-act=cancel]').onclick = close;
  ov.querySelector('[data-act=apply]').onclick = () => {
    const oldC = ov.querySelector('#rnOld').value;
    const newC = ov.querySelector('#rnNew').value.trim();
    if (!U.cidrInfo(newC)) { toast('新网段格式无效，应为 CIDR 如 172.20.1.0/24'); return; }
    const incMgmt = ov.querySelector('#rnMgmt').checked;
    let changed = 0;
    pushUndo();
    for (const l of state.links) {
      if (l.aIp && U.renumberIp(l.aIp, oldC, newC) !== l.aIp) { l.aIp = U.renumberIp(l.aIp, oldC, newC); changed++; }
      if (l.bIp && U.renumberIp(l.bIp, oldC, newC) !== l.bIp) { l.bIp = U.renumberIp(l.bIp, oldC, newC); changed++; }
    }
    if (incMgmt) {
      for (const n of state.nodes) {
        const list = U.nodeMgmts(n).map(m => U.renumberIp(m, oldC, newC));
        const before = U.nodeMgmts(n).join('|');
        U.setNodeMgmts(n, list);
        if (U.nodeMgmts(n).join('|') !== before) changed++;
      }
    }
    close();
    renderer.setData(state.nodes, state.links, state.texts, state.regions);
    refreshAll();
    saveGraph();
    toast(changed ? `已改段：${oldC} → ${newC}，共更新 ${changed} 个 IP` : '没有 IP 位于该网段，未做修改');
  };
  ov.addEventListener('keydown', (e) => { if (e.key === 'Escape') { e.stopPropagation(); close(); } });
}

/* ================= IP 子网计算器 ================= */
function openSubnetCalc() {
  const renderer = TopoApp.core.renderer;
  // 收集拓扑中的网段供快速填充（接口 IP + 管理 IP，按出现次数排序）
  const subCnt = new Map();
  const count = (ip) => { const s = U.subnetOf(ip); if (s) subCnt.set(s, (subCnt.get(s) || 0) + 1); };
  for (const l of state.links) { if (l.aIp) count(l.aIp); if (l.bIp) count(l.bIp); }
  for (const n of state.nodes) { for (const m of U.nodeMgmts(n)) count(m); }
  const subOptions = [...subCnt.keys()].sort((a, b) => (subCnt.get(b) - subCnt.get(a)) || a.localeCompare(b, 'zh'));
  const KIND_TEXT = { network: '网络地址', broadcast: '广播地址', host: '主机地址' };
  const root = $('#modalRoot');
  const ov = document.createElement('div');
  ov.className = 'overlay';
  ov.innerHTML = `
    <div class="modal" role="dialog" style="width:560px">
      <h3>IP 子网计算器</h3>
      <div class="m-sub">掩码支持 CIDR（/26）、点分掩码（255.255.255.192）与反掩码（0.0.0.63），留空默认 /24</div>
      <div class="m-row">
        <label>IP 地址</label>
        <input id="scIp" type="text" placeholder="例如 192.168.1.130/26" style="width:230px"/>
        <label style="margin-left:10px">掩码</label>
        <input id="scMask" type="text" placeholder="/26 或 255.255.255.192" style="width:170px"/>
      </div>
      ${subOptions.length ? `<div class="m-row"><label>拓扑网段</label><select id="scPreset"><option value="">— 从拓扑中选择网段 —</option>${subOptions.map(s => `<option value="${U.escHtml(s)}">${U.escHtml(s)}（${subCnt.get(s)} 个 IP）</option>`).join('')}</select></div>` : ''}
      <div id="scResult" class="m-sub" style="font-family:Consolas,monospace;line-height:1.9;white-space:pre-wrap"></div>
      <div class="m-actions">
        <button type="button" class="tb" data-act="copy">复制结果</button>
        <span style="flex:1"></span>
        <button type="button" class="tb" data-act="cancel">关闭</button>
      </div>
    </div>`;
  root.appendChild(ov);
  ov.tabIndex = -1; ov.focus();
  const close = () => ov.remove();
  const calc = () => {
    const parsed = U.parseIpMaskText(ov.querySelector('#scIp').value);
    const maskTxt = ov.querySelector('#scMask').value.trim();
    const box = ov.querySelector('#scResult');
    if (!parsed) { box.textContent = ov.querySelector('#scIp').value.trim() ? 'IP 或掩码格式无效（示例：192.168.1.130/26）' : '请输入 IP 地址'; return null; }
    const bits = (maskTxt ? U.maskTextToBits(maskTxt) : null);
    if (maskTxt && bits == null) { box.textContent = '掩码格式无效（支持 /26、255.255.255.192、0.0.0.63）'; return null; }
    const r = U.subnetCalc(parsed.ip, bits == null ? parsed.bits : bits);
    if (!r) { box.textContent = '无法计算：请检查 IP 与掩码'; return null; }
    box.textContent =
      `网络地址  ${r.network}/${r.bits}    掩码  ${r.mask}    反掩码  ${r.wildcard}\n` +
      `广播地址  ${r.broadcast}\n` +
      `可用范围  ${r.first} ~ ${r.last}    可用主机  ${r.usable} 个（共 ${r.total} 个地址）\n` +
      `当前地址  ${r.ip}（${KIND_TEXT[r.kind] || '主机地址'}）`;
    return r;
  };
  ov.querySelector('#scIp').addEventListener('input', calc);
  ov.querySelector('#scMask').addEventListener('input', calc);
  const preset = ov.querySelector('#scPreset');
  if (preset) preset.addEventListener('change', () => {
    const cidr = preset.value;
    if (!cidr) return;
    const i = cidr.lastIndexOf('/');
    ov.querySelector('#scIp').value = cidr.slice(0, i);
    ov.querySelector('#scMask').value = cidr.slice(i);
    calc();
  });
  ov.querySelector('[data-act=copy]').onclick = async () => {
    const txt = ov.querySelector('#scResult').textContent;
    if (!txt) { toast('暂无可复制的结果'); return; }
    try { await navigator.clipboard.writeText(txt); toast('已复制计算结果'); }
    catch (e) { toast('复制失败：' + (e && e.message || e)); }
  };
  ov.querySelector('[data-act=cancel]').onclick = close;
  ov.addEventListener('pointerdown', (e) => { if (e.target === ov) close(); });
  ov.addEventListener('keydown', (e) => { if (e.key === 'Escape') { e.stopPropagation(); close(); } });
  // 默认带入选中设备的管理地址（画布有选中时打开即算）
  const selId = state.sel && state.sel.kind === 'node' ? state.sel.id : (renderer.selIds.size ? [...renderer.selIds][0] : null);
  const selNode = selId ? state.nodes.find(n => n.id === selId) : null;
  const mgmt0 = selNode ? U.nodeMgmts(selNode)[0] : null;
  if (mgmt0) { ov.querySelector('#scIp').value = mgmt0; }
  calc();
}
function exportReport() {
  if (!state.nodes.length) { toast('画布为空，请先导入或添加设备'); return; }
  const html = U.buildReportHtml(state.nodes, state.links);
  U.download(`拓扑设计报告_${U.fmtDate()}.html`, new Blob([html], { type: 'text/html;charset=utf-8' }));
  toast('已导出拓扑设计报告（HTML，含设备/IP/子网/链路）');
}

// 已抽出到 js/app-edit.js（阶段 2）：对齐 / 工程对比 / 批量重命名



// 已抽出到 js/app-analysis.js（阶段 2）：拓扑校验报告

TopoApp.features.ipTools = { autoLayout, viewCenter, applyLayoutPreset, openIpPlan, openIpRenumber, openSubnetCalc, exportReport };
Object.assign(TopoApp.fns, TopoApp.features.ipTools);
})();
