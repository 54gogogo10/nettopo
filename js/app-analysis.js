// @ts-check
/* ============================================================
 * NetTopo app-analysis.js —— 接口总表、网段分析、路径分析、单点故障与拓扑校验
 * 阶段 2 从 app.js 抽出；依赖 app-core.js 的共享状态与晚绑定桥。
 * ============================================================ */
(function () {
'use strict';
const { U, M, $, state } = TopoApp.core;
// 仍留在 app.js 的公共函数：晚绑定，调用时再解析（见 app-core.js 的 late 代理）
const { toast, confirmBox, openModal, pushUndo, refreshAll, saveGraph, select } = TopoApp.late;

/* ================= 接口总表（全部链路两端接口集中编辑） =================
 * 一张可筛选的表格集中查看/修改所有接口：接口名、IP、掩码位、VLAN、二层、聚合组；
 * 修改在「应用修改」时一次性写入（单个撤销步骤），与画布标注/校验/导出实时一致。 */
function openIfTable() {
  const renderer = TopoApp.core.renderer;
  const rows = U.buildIfTableRows(state.nodes, state.links);
  if (!rows.length) { toast('当前没有已配置接口名的连线'); return; }
  const root = $('#modalRoot');
  const ov = document.createElement('div');
  ov.className = 'overlay';
  ov.innerHTML = `
    <div class="modal" role="dialog" style="width:1040px;height:82vh;display:flex;flex-direction:column">
      <h3>接口总表</h3>
      <div class="m-sub">全部链路两端接口集中编辑（${rows.length} 行，按设备排序）：直接修改后点<b>应用修改</b>一次写入（一个撤销步骤）；同一连线在「接口总表」中的行与画布/校验/生成配置/导出实时一致。</div>
      <div class="frow" style="display:flex;gap:10px;align-items:center;margin-bottom:6px">
        <input id="iftFilter" type="text" placeholder="筛选：设备 / 接口 / IP / VLAN / 对端…" style="flex:1"/>
        <span style="font-size:11.5px;color:var(--muted)">勾选「二层」将清空该接口 IP（与连线编辑弹窗口径一致）</span>
      </div>
      <div id="iftBody" style="flex:1;overflow:auto;border-top:1px solid var(--border);padding-top:6px"></div>
      <div class="m-actions">
        <button type="button" class="tb" data-act="csv">导出 CSV</button>
        <span style="flex:1"></span>
        <button type="button" class="tb" data-act="cancel">关闭</button>
        <button type="button" class="tb primary" data-act="apply">应用修改</button>
      </div>
    </div>`;
  root.appendChild(ov);
  ov.tabIndex = -1; ov.focus();
  // 未应用的修改先确认再丢弃（edits 为「应用修改」前的暂存表，非空即有未保存编辑）
  const close = () => {
    if (edits.size) {
      confirmBox('接口总表有 ' + edits.size + ' 处未应用的修改，关闭将丢失。仍要关闭？').then(ok => { if (ok) ov.remove(); });
      return;
    }
    ov.remove();
  };
  ov.addEventListener('pointerdown', (e) => { if (e.target === ov) close(); });
  ov.addEventListener('keydown', (e) => { if (e.key === 'Escape') { e.stopPropagation(); close(); } });
  ov.querySelector('[data-act=cancel]').onclick = close;
  const bodyEl = ov.querySelector('#iftBody');
  // 未保存的修改：key -> {ifn/ip/mask/vlan/agg/l2}（筛选重渲染时回填，不丢编辑）
  const edits = new Map();
  const val = (r, f) => {
    const e = edits.get(r.key);
    return e && e[f] !== undefined ? e[f] : r[f];
  };
  const rowHtml = (r) => `
    <tr data-key="${U.escHtml(r.key)}">
      <td class="ift-ro" title="${U.escHtml(r.nodeName)}">${U.escHtml(U.truncate(r.nodeName, 14))}</td>
      <td><input data-f="ifn" type="text" value="${U.escHtml(val(r, 'ifn'))}"/></td>
      <td><input data-f="ip" type="text" value="${U.escHtml(val(r, 'ip'))}"/></td>
      <td><input data-f="mask" type="number" min="0" max="32" style="width:56px" value="${U.escHtml(val(r, 'mask'))}"/></td>
      <td><input data-f="vlan" type="text" style="width:86px" value="${U.escHtml(val(r, 'vlan'))}"/></td>
      <td><input data-f="agg" type="text" style="width:110px" value="${U.escHtml(val(r, 'agg'))}" placeholder="如 Eth-Trunk1"/></td>
      <td style="text-align:center"><input data-f="l2" type="checkbox"${val(r, 'l2') ? ' checked' : ''}/></td>
      <td class="ift-ro">${U.escHtml(U.truncate(r.peerName, 14))}</td>
      <td class="ift-ro">${U.escHtml(r.peerIf)}</td>
      <td class="ift-ro">${U.escHtml(U.truncate(r.note, 20))}</td>
    </tr>`;
  const render = () => {
    const q = ov.querySelector('#iftFilter').value.trim().toLowerCase();
    const list = rows.filter(r => !q || [r.nodeName, r.ifn, r.ip, r.vlan, r.agg, r.peerName, r.peerIf]
      .some(v => v && String(v).toLowerCase().includes(q)));
    bodyEl.innerHTML = list.length
      ? `<table class="ift-table"><thead><tr><th>设备</th><th>接口</th><th>IP</th><th>掩码</th><th>VLAN</th><th>聚合组</th><th>二层</th><th>对端设备</th><th>对端接口</th><th>备注</th></tr></thead><tbody>${list.map(rowHtml).join('')}</tbody></table>`
      : '<div class="bk-empty">无匹配接口行</div>';
    bodyEl.querySelectorAll('tr[data-key]').forEach(tr => {
      const key = tr.dataset.key;
      tr.querySelectorAll('input[data-f]').forEach(inp => {
        const f = inp.dataset.f;
        const handler = () => {
          const e = Object.assign({}, edits.get(key) || {});
          e[f] = f === 'l2' ? inp.checked : inp.value;
          edits.set(key, e);
        };
        if (f === 'l2') inp.addEventListener('change', handler);
        else inp.addEventListener('input', handler);
      });
    });
  };
  render();
  ov.querySelector('#iftFilter').addEventListener('input', render);
  ov.querySelector('[data-act=csv]').onclick = () => {
    const data = [['设备', '接口', 'IP', '掩码位', 'VLAN', '二层', '聚合组', '对端设备', '对端接口', '备注']];
    for (const r0 of rows) {
      const r = { ifn: val(r0, 'ifn'), ip: val(r0, 'ip'), mask: val(r0, 'mask'), vlan: val(r0, 'vlan'), agg: val(r0, 'agg'), l2: val(r0, 'l2') };
      data.push([r0.nodeName, r.ifn, r.ip, String(r.mask), r.vlan, r.l2 ? '是' : '', r.agg, r0.peerName, r0.peerIf, r0.note]);
    }
    U.download(`接口总表_${U.fmtDate()}.csv`, new Blob([U.buildCSV(data)], { type: 'text/csv;charset=utf-8' }));
    toast('已导出接口总表 CSV');
  };
  ov.querySelector('[data-act=apply]').onclick = () => {
    if (!edits.size) { toast('没有需要应用的修改'); return; }
    pushUndo();
    let applied = 0;
    for (const [key, e] of edits) {
      const sp = key.lastIndexOf('|');
      const linkId = key.slice(0, sp), side = key.slice(sp + 1);
      const l = state.links.find(x => x.id === linkId);
      if (!l || (side !== 'a' && side !== 'b')) continue;
      if (e.ifn !== undefined) l[side + 'If'] = String(e.ifn).trim();
      if (e.mask !== undefined) {
        const m = parseInt(e.mask, 10);
        l[side + 'Mask'] = (m >= 0 && m <= 32) ? m : 24;
      }
      if (e.vlan !== undefined) {
        const v = String(e.vlan).trim();
        l[side + 'Vlan'] = v;
        if (v) { if (!l[side + 'VlanMode']) l[side + 'VlanMode'] = 'access'; }
        else l[side + 'VlanMode'] = '';
      }
      if (e.ip !== undefined) l[side + 'Ip'] = String(e.ip).trim();
      if (e.l2 !== undefined) {
        l[side + 'L2'] = !!e.l2;
        // 勾二层无条件清空 IP（写入顺序在 ip 之后）：同一行既勾二层又改 IP 时不得产出
        // 「二层接口却带 IP」的矛盾数据（与连线弹窗的「勾二层禁用 IP 输入」同口径）
        if (e.l2) l[side + 'Ip'] = '';
      }
      if (e.agg !== undefined) l.agg = String(e.agg).trim().slice(0, 32);
      applied++;
    }
    renderer.setData(state.nodes, state.links, state.texts, state.regions);
    refreshAll();
    saveGraph();
    edits.clear(); // 已全部写入：清空暂存表，下面走干净关闭（不再触发未保存确认）
    close();
    toast(`接口总表：已更新 ${applied} 个接口行（Ctrl+Z 可撤销）`);
  };
  setTimeout(() => { if (document.body.contains(ov)) ov.querySelector('#iftFilter').focus(); }, 250);
}

/* ================= 网段分析（网段视角的 IP 总览与异常检测） =================
 * 全部接口 IP / VLAN 接口 / 管理地址按 CIDR 归段：成员设备与链路、已用/可用与利用率、VLAN、来源；
 * 检测网段重叠、网段/广播地址误用、超容量；点击行定位并金色高亮该网段全部成员。 */
function focusNodeIds(ids) {
  const renderer = TopoApp.core.renderer;
  const set = new Set(ids || []);
  const ns = state.nodes.filter(n => set.has(n.id));
  if (!ns.length) return;
  let x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity;
  for (const n of ns) {
    x0 = Math.min(x0, n.x); y0 = Math.min(y0, n.y);
    x1 = Math.max(x1, n.x + n.w); y1 = Math.max(y1, n.y + n.h);
  }
  const r = $('#svg').getBoundingClientRect();
  const w = Math.max(x1 - x0 + 180, 240), h = Math.max(y1 - y0 + 180, 240);
  const z = U.clamp(Math.min(r.width / w, r.height / h), 0.12, 1.4);
  renderer.setView({ x: r.width / 2 - (x0 + x1) / 2 * z, y: r.height / 2 - (y0 + y1) / 2 * z }, z);
}

function openSubnetAnalysis() {
  const renderer = TopoApp.core.renderer;
  const { rows, stats } = U.buildSubnetTable(state.nodes, state.links);
  if (!rows.length) { toast('当前拓扑没有可分析的 IP 地址（先为连线接口或设备配置 IP）'); return; }
  const nameOf = (id) => { const n = state.nodes.find(x => x.id === id); return n ? n.name : '?'; };
  const flagText = (r) => {
    const t = [];
    if (r.flags.includes('overlap')) t.push(`与网段重叠：${r.overlaps.join('、')}（掩码规划冲突，请复核）`);
    if (r.flags.includes('netbc')) t.push('有接口 IP 误用网段地址或广播地址');
    if (r.flags.includes('overcap')) t.push(`已用 IP 数超过可用容量（${r.used}/${r.usable}）`);
    return t.join('；');
  };
  const badCount = stats.overlap + stats.netbc + stats.overcap;
  const sumHtml = badCount
    ? `<span style="color:var(--danger)">发现异常：${stats.overlap ? `网段重叠 ${stats.overlap} ` : ''}${stats.netbc ? `地址误用 ${stats.netbc} ` : ''}${stats.overcap ? `超容量 ${stats.overcap}` : ''}（状态列悬停查看详情）</span>`
    : '<span style="color:#10b981">未发现网段异常（重叠 / 地址误用 / 超容量）</span>';
  const srcText = (r) => [
    r.srcIf ? `接口 ${r.srcIf}` : '', r.srcSvi ? `VLAN接口 ${r.srcSvi}` : '', r.srcMgmt ? `管理 ${r.srcMgmt}` : ''
  ].filter(Boolean).join(' · ');
  const root = $('#modalRoot');
  const ov = document.createElement('div');
  ov.className = 'overlay';
  ov.innerHTML = `
    <div class="modal" role="dialog" style="width:1020px;height:82vh;display:flex;flex-direction:column">
      <h3>网段分析</h3>
      <div class="m-sub">${stats.subnetCount} 个网段 · ${stats.ipCount} 个地址（接口 / VLAN 接口 / 管理地址，管理地址无掩码信息按 /24 归组）；${sumHtml}；<b>点击行定位并金色高亮该网段全部成员</b></div>
      <div class="frow" style="display:flex;gap:10px;align-items:center;margin-bottom:6px">
        <input id="sntFilter" type="text" placeholder="筛选：网段 / VLAN / 设备名 / 来源…" style="flex:1"/>
        <span style="font-size:11.5px;color:var(--muted)">高亮可用「显示 ▾ 清除路径高亮」或下方按钮清除</span>
      </div>
      <div id="sntBody" style="flex:1;overflow:auto;border-top:1px solid var(--border);padding-top:6px"></div>
      <div class="m-actions">
        <button type="button" class="tb" data-act="csv">导出 CSV</button>
        <button type="button" class="tb" data-act="clear">清除高亮</button>
        <span style="flex:1"></span>
        <button type="button" class="tb" data-act="close">关闭</button>
      </div>
    </div>`;
  root.appendChild(ov);
  ov.tabIndex = -1; ov.focus();
  const close = () => { ov.remove(); renderer.clearPath(); };
  ov.addEventListener('pointerdown', (e) => { if (e.target === ov) close(); });
  ov.addEventListener('keydown', (e) => { if (e.key === 'Escape') { e.stopPropagation(); close(); } });
  ov.querySelector('[data-act=close]').onclick = close;
  ov.querySelector('[data-act=clear]').onclick = () => renderer.clearPath();
  const bodyEl = ov.querySelector('#sntBody');
  const locate = (r) => {
    renderer.highlightPath(r.nodeIds, r.linkIds);
    focusNodeIds(r.nodeIds);
  };
  const rowHtml = (r, i) => {
    const bad = r.flags.length > 0;
    const utilPct = Math.round(r.util * 100);
    const flagLines = [
      r.overlaps.length ? `重叠 ${U.escHtml(r.overlaps.join('、'))}` : '',
      r.flags.includes('netbc') ? '误用网段/广播地址' : '',
      r.flags.includes('overcap') ? `超容量 ${r.used}/${r.usable}` : ''
    ].filter(Boolean);
    return `
    <tr data-i="${i}" style="cursor:pointer" title="${U.escHtml(flagText(r) || '点击定位并高亮该网段成员')}">
      <td style="text-align:center;color:${bad ? 'var(--danger)' : 'var(--muted)'}">${bad ? '!' : '·'}</td>
      <td><b>${U.escHtml(r.cidr)}</b>${flagLines.length ? `<div style="font-size:11px;color:var(--danger)">${flagLines.join('<br/>')}</div>` : ''}</td>
      <td>${U.escHtml(r.mask)}</td>
      <td>${U.escHtml(r.vlanIds.join(', ')) || '—'}</td>
      <td style="text-align:center">${r.nodeIds.length}</td>
      <td style="text-align:center">${r.linkIds.length}</td>
      <td style="text-align:center">${r.used}/${r.usable}</td>
      <td style="text-align:center;${utilPct > 100 ? 'color:var(--danger)' : utilPct >= 80 ? 'color:#f59e0b' : ''}">${utilPct}%</td>
      <td>${U.escHtml(srcText(r))}</td>
    </tr>`;
  };
  const render = () => {
    const q = ov.querySelector('#sntFilter').value.trim().toLowerCase();
    const list = rows.map((r, i) => ({ r, i })).filter(({ r }) => !q
      || [r.cidr, r.vlanIds.join(' '), srcText(r), r.nodeIds.map(nameOf).join(' ')]
        .some(v => v && String(v).toLowerCase().includes(q)));
    bodyEl.innerHTML = list.length
      ? `<table class="ift-table"><thead><tr><th>状态</th><th>网段</th><th>掩码</th><th>VLAN</th><th>设备</th><th>链路</th><th>已用/可用</th><th>利用率</th><th>来源</th></tr></thead><tbody>${list.map(({ r, i }) => rowHtml(r, i)).join('')}</tbody></table>`
      : '<div class="bk-empty">无匹配网段</div>';
    bodyEl.querySelectorAll('tr[data-i]').forEach(tr => {
      tr.addEventListener('click', () => locate(rows[+tr.dataset.i]));
    });
  };
  render();
  ov.querySelector('#sntFilter').addEventListener('input', render);
  ov.querySelector('[data-act=csv]').onclick = () => {
    const data = [['网段', '掩码', 'VLAN', '设备数', '链路数', '已用IP', '可用地址', '利用率%', '接口地址', 'VLAN接口', '管理地址', '异常', '重叠网段', '成员设备']];
    for (const r of rows) {
      data.push([
        r.cidr, r.mask, r.vlanIds.join(' '), String(r.nodeIds.length), String(r.linkIds.length),
        String(r.used), String(r.usable), String(Math.round(r.util * 100)),
        String(r.srcIf), String(r.srcSvi), String(r.srcMgmt),
        flagText(r) || '', r.overlaps.join('、'), r.nodeIds.map(nameOf).join('、')
      ]);
    }
    U.download(`网段分析_${U.fmtDate()}.csv`, new Blob([U.buildCSV(data)], { type: 'text/csv;charset=utf-8' }));
    toast('已导出网段分析 CSV');
  };
  setTimeout(() => { if (document.body.contains(ov)) ov.querySelector('#sntFilter').focus(); }, 250);
}

/* ================= 路径分析 ================= */
function openPathAnalysis() {
  const faults = TopoApp.core.pageDownLinks().length;
  const renderer = TopoApp.core.renderer;
  if (state.nodes.length < 2) { toast('至少需要两台设备才能分析路径'); return; }
  openModal({
    title: '路径分析',
    fields: [
      { name: 'from', label: '起点设备', type: 'select', options: state.nodes.map(n => [n.id, n.name]) },
      { name: 'to', label: '终点设备', type: 'select', options: state.nodes.map(n => [n.id, n.name]) }
    ],
    sub: faults ? `选择起点与终点（已排除 ${faults} 条故障链路）` : '选择起点与终点，高亮显示最短路径（BFS）',
    submit: '分析',
    onSubmit: (v) => {
      if (!v.from || !v.to) { toast('请选择起点与终点'); return; }
      const path = U.bestPath(state.nodes, state.links, v.from, v.to, { exclude: faults ? state.downLinks : null });
      if (!path) { toast(faults ? '两台设备之间不可达（可能因故障链路导致）' : '两台设备之间不可达'); return; }
      renderer.highlightPath(path.nodeIds, path.linkIds);
      const names = path.nodeIds.map(id => { const n = state.nodes.find(x => x.id === id); return n ? n.name : id; });
      // 逐跳查找链路而非按下标对应：bestPath 会把聚合组的多条成员链路展开为连续 lid，
      // linkIds 可能长于 nodeIds-1，按 ifText[i-1] 取值会整体错位导致接口标注丢失
      let steps = names[0];
      for (let i = 0; i + 1 < path.nodeIds.length; i++) {
        const a = path.nodeIds[i], b2 = path.nodeIds[i + 1];
        const hopLinks = path.linkIds
          .map(lid => state.links.find(x => x.id === lid))
          .filter(l => l && ((l.a === a && l.b === b2) || (l.a === b2 && l.b === a)));
        const ift = hopLinks
          .map(l => `（${(l.a === a ? l.aIf : l.bIf) || '—'} / ${(l.a === a ? l.bIf : l.aIf) || '—'}）`)
          .join('');
        steps += ' → ' + ift + names[i + 1];
      }
      const bottleneck = Number.isFinite(path.bottleneck) ? U.formatBw(path.bottleneck) : '';
      showPathResult(names.length - 1, steps, bottleneck);
    }
  });
}

function showPathResult(hops, steps, bottleneck) {
  const faults = TopoApp.core.pageDownLinks().length;
  const renderer = TopoApp.core.renderer;
  const faultNote = faults ? `<div class="m-sub">已排除 ${faults} 条故障链路（红色虚线）</div>` : '';
  const root = $('#modalRoot');
  const ov = document.createElement('div');
  ov.className = 'overlay';
  ov.innerHTML = `
    <div class="modal" role="dialog" style="width:520px">
      <h3>路径分析结果</h3>
      <div class="m-sub">共 ${hops} 跳${bottleneck ? `，瓶颈带宽 <b>${bottleneck}</b>（按带宽优选）` : '（未设置带宽，按跳数优先）'}；路径已在画布中高亮为金色</div>
      ${faultNote}
      <div class="path-steps">${U.escHtml(steps)}</div>
      <div class="m-actions">
        <button type="button" class="tb" data-act="clear">清除高亮</button>
        <button type="button" class="tb" data-act="close">关闭</button>
      </div>
    </div>`;
  root.appendChild(ov);
  ov.tabIndex = -1; ov.focus();
  const close = () => { ov.remove(); };
  ov.addEventListener('pointerdown', (e) => { if (e.target === ov) { renderer.clearPath(); close(); } });
  ov.querySelector('[data-act=clear]').onclick = () => { renderer.clearPath(); close(); };
  ov.querySelector('[data-act=close]').onclick = () => close();
  ov.addEventListener('keydown', (e) => { if (e.key === 'Escape') { e.stopPropagation(); renderer.clearPath(); close(); } });
}

/* ================= 单点故障 / 故障影响分析 =================
 * 依据无向连通性：单点设备 = 割点（故障拆散网络）、关键链路 = 割边（两端无冗余路径）；
 * 同一对设备间的平行链路（含链路聚合成员）互为冗余。已标记故障的链路视为已断开。 */
function spofExclude() {
  const ids = TopoApp.core.pageDownLinks();
  return ids.length ? new Set(ids) : null;
}

function openSpofAnalysis() {
  const renderer = TopoApp.core.renderer;
  if (!state.nodes.length) { toast('画布为空，请先导入或添加设备'); return; }
  const exclude = spofExclude();
  const { points, bridges } = U.spofAnalysis(state.nodes, state.links, { exclude });
  const byId = new Map(state.nodes.map(n => [n.id, n]));
  const nameOf = (id) => { const n = byId.get(id); return n ? n.name : id; };
  // 直连邻接（用于区分「结构性单点」与「仅隔离直连挂载设备」的局部单点，后者不逐条列出）
  const neighborsOf = (nid) => {
    const s = new Set();
    for (const l of state.links) {
      if (exclude && exclude.has(l.id)) continue;
      if (l.a === nid) s.add(l.b); else if (l.b === nid) s.add(l.a);
    }
    return s;
  };
  const rows = []; // { level, msg, sel: [kind, id], impactIds }
  let foldedPoints = 0, foldedBridges = 0;
  const impacts = points
    .map(pid => ({ pid, im: U.failureImpact(state.nodes, state.links, 'node', pid, { exclude }) }))
    .sort((x, y) => y.im.isolatedCount - x.im.isolatedCount || nameOf(x.pid).localeCompare(nameOf(y.pid), 'zh'));
  for (const { pid, im } of impacts) {
    const nbs = neighborsOf(pid);
    // 结构性单点：任一失联区域 ≥2 台，或含非直连设备（故障波及下游转接）；纯直连挂载折叠不列
    if (!im.groups.some(g => g.size >= 2 || g.nodeIds.some(x => !nbs.has(x)))) { foldedPoints++; continue; }
    rows.push({
      level: 'warning', sel: ['node', pid],
      impactIds: im.groups.reduce((s, g) => s.concat(g.nodeIds), []),
      msg: im.survivorCount === 0
        ? `单点设备：「${nameOf(pid)}」故障将拆散全部网络（${im.groups.length} 个孤立区域、${im.isolatedCount} 台设备互达中断）`
        : `单点设备：「${nameOf(pid)}」故障将导致 ${im.isolatedCount} 台设备失联`
          + (im.groups.length > 1 ? `（拆分为 ${im.groups.length} 个孤立区域）` : '')
    });
  }
  const bridgeImpacts = bridges
    .map(br => ({ br, im: U.failureImpact(state.nodes, state.links, 'link', br.linkId, { exclude }) }))
    .sort((x, y) => y.im.isolatedCount - x.im.isolatedCount);
  for (const { br, im } of bridgeImpacts) {
    if (im.isolatedCount < 2) { foldedBridges++; continue; } // 仅隔离单台直连设备 = 单上联，不逐条列出
    rows.push({
      level: 'info', sel: ['link', br.linkId], impactIds: im.isolated || [],
      msg: `关键链路（无冗余）：${nameOf(br.a)} ⇄ ${nameOf(br.b)} 故障将隔离 ${im.isolatedCount} 台设备`
    });
  }

  const pCount = rows.filter(r => r.sel[0] === 'node').length;
  const bCount = rows.length - pCount;
  const cls = { warning: 'warn', info: 'info' };
  const icon = { warning: '!', info: 'i' };
  const rowsHtml = rows.length ? rows.map((r, idx) => `
    <div class="vrow ${cls[r.level]}" data-idx="${idx}" style="cursor:pointer" title="点击定位并在画布高亮受影响设备">
      <span class="v-ic">${icon[r.level]}</span>
      <span class="v-msg">${U.escHtml(r.msg)}</span>
      <button type="button" class="tb icon" data-act="locate" title="定位到画布">
        <svg viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" stroke-width="2"><circle cx="12" cy="12" r="3"/><path d="M12 2.5v4M12 17.5v4M2.5 12h4M17.5 12h4"/></svg>
      </button>
    </div>`).join('') : `<div class="vrow ok"><span class="v-ic">✓</span><span class="v-msg">未发现结构性单点故障：任意单台设备或单条链路故障，其余设备仍保持互联。</span></div>`;
  const foldedParts = [];
  if (foldedPoints) foldedParts.push(`${foldedPoints} 台设备故障仅隔离直连挂载设备`);
  if (foldedBridges) foldedParts.push(`${foldedBridges} 条链路仅影响单台直连设备`);
  const foldedNote = foldedParts.length
    ? `<div class="m-sub" style="margin-top:6px">另有 ${foldedParts.join('、')}（影响范围局部，未逐条列出；右键设备/连线「故障影响分析」可单独分析）</div>` : '';
  const root = $('#modalRoot');
  const ov = document.createElement('div');
  ov.className = 'overlay';
  ov.innerHTML = `
    <div class="modal" role="dialog" style="width:620px">
      <h3>单点故障分析</h3>
      <div class="m-sub">${pCount} 台单点设备 · ${bCount} 条无冗余关键链路${exclude ? `（已排除 ${exclude.size} 条故障链路）` : ''}；点击条目定位并红色高亮受影响设备</div>
      <div class="v-list">${rowsHtml}</div>
      ${foldedNote}
      <div class="m-actions"><button type="button" class="tb" data-act="close">关闭</button></div>
    </div>`;
  root.appendChild(ov);
  ov.tabIndex = -1; ov.focus();
  const close = () => { ov.remove(); renderer.clearImpact(); };
  ov.addEventListener('pointerdown', (e) => { if (e.target === ov) close(); });
  ov.querySelector('[data-act=close]').addEventListener('click', close);
  ov.addEventListener('keydown', (e) => { if (e.key === 'Escape') { e.stopPropagation(); close(); } });
  ov.querySelectorAll('[data-act=locate]').forEach(btn => {
    btn.addEventListener('click', () => {
      const r = rows[+btn.closest('.vrow').dataset.idx];
      close();
      const [kind, id] = r.sel;
      select(kind, id, { center: true });
      if (r.impactIds.length) renderer.highlightImpact(r.impactIds);
    });
  });
}

/* 右键单台设备 / 单条链路的故障影响分析：精确模拟该单点故障 */
function openImpactAnalysis(kind, id) {
  const renderer = TopoApp.core.renderer;
  const exclude = spofExclude();
  const byId = new Map(state.nodes.map(n => [n.id, n]));
  const nameOf = (nid) => { const n = byId.get(nid); return n ? n.name : nid; };
  const chips = (ids) => ids.map(nid => `<button type="button" class="imp-chip" data-nid="${nid}" title="点击定位">${U.escHtml(nameOf(nid))}</button>`).join('');
  let title = '', sub = '', body = '';

  if (kind === 'node') {
    const n = byId.get(id);
    if (!n) return;
    const im = U.failureImpact(state.nodes, state.links, 'node', id, { exclude });
    title = `故障影响分析：${n.name}`;
    if (!im.isSPOF) {
      sub = `「${n.name}」非单点设备：故障后其余设备仍保持互联（无下游转接依赖或存在冗余路径）`;
    } else if (im.survivorCount === 0) {
      sub = `「${n.name}」为单点设备：故障后网络拆分为 ${im.groups.length} 个孤立区域、${im.isolatedCount} 台设备互达中断（红色高亮），无存续主网络`;
    } else {
      sub = `「${n.name}」为单点设备：故障后 ${im.isolatedCount} 台设备与主网络失联（红色高亮），存续主网络 ${im.survivorCount} 台`;
      body = `<div class="imp-groups">${im.groups.map((g, i) => `
        <div class="imp-group">
          <div class="imp-gt">失联区域 ${i + 1}（${g.size} 台，点击设备名定位）</div>
          <div class="imp-chips">${chips(g.nodeIds)}</div>
        </div>`).join('')}</div>`;
      renderer.highlightImpact(im.groups.reduce((s, g) => s.concat(g.nodeIds), []));
    }
  } else {
    const l = state.links.find(x => x.id === id);
    if (!l) return;
    const im = U.failureImpact(state.nodes, state.links, 'link', id, { exclude });
    title = `故障影响分析：${nameOf(l.a)} ⇄ ${nameOf(l.b)}`;
    if (im.redundant) {
      sub = `该链路故障不影响连通：两端存在冗余路径${im.reroute && im.reroute.linkIds.length ? `（绕行 ${im.reroute.linkIds.length} 跳，画布已金色高亮）` : ''}`;
      if (im.reroute && im.reroute.nodeIds.length > 1) {
        const steps = im.reroute.nodeIds.map(nid => nameOf(nid)).join(' → ');
        body = `<div class="path-steps">${U.escHtml(steps)}</div>`;
        renderer.highlightPath(im.reroute.nodeIds, im.reroute.linkIds);
      }
    } else {
      sub = `该链路为关键链路（无冗余）：故障将使 ${im.isolatedCount} 台设备与主网络隔离（红色高亮）`;
      body = `<div class="imp-groups"><div class="imp-group">
        <div class="imp-gt">受影响区域（${im.isolatedCount} 台，点击设备名定位）</div>
        <div class="imp-chips">${chips(im.isolated)}</div>
      </div></div>`;
      renderer.highlightImpact(im.isolated);
    }
  }

  const root = $('#modalRoot');
  const ov = document.createElement('div');
  ov.className = 'overlay';
  ov.innerHTML = `
    <div class="modal" role="dialog" style="width:560px">
      <h3>${U.escHtml(title)}</h3>
      <div class="m-sub">${U.escHtml(sub)}</div>
      ${exclude ? `<div class="m-sub">已排除 ${exclude.size} 条故障链路（红色虚线）</div>` : ''}
      ${body}
      <div class="m-actions">
        <button type="button" class="tb" data-act="clear">清除高亮</button>
        <button type="button" class="tb" data-act="close">关闭</button>
      </div>
    </div>`;
  root.appendChild(ov);
  ov.tabIndex = -1; ov.focus();
  const close = () => { ov.remove(); renderer.clearImpact(); }; // 金色绕行路径保留，用「显示 ▾ 清除路径高亮」清除
  ov.addEventListener('pointerdown', (e) => { if (e.target === ov) close(); });
  ov.querySelector('[data-act=clear]').onclick = () => { renderer.clearImpact(); renderer.clearPath(); close(); };
  ov.querySelector('[data-act=close]').onclick = close;
  ov.addEventListener('keydown', (e) => { if (e.key === 'Escape') { e.stopPropagation(); close(); } });
  ov.querySelectorAll('.imp-chip').forEach(c => {
    c.onclick = () => select('node', c.dataset.nid, { center: true });
  });
}

// 已抽出到 js/app-edit.js（阶段 2）：设备模板库

/* ================= 拓扑校验报告 ================= */
function runValidation() {
  if (!state.nodes.length) { toast('画布为空，请先导入或添加设备'); return; }
  const issues = M.validateTopology(state.nodes, state.links);
  const errs = issues.filter(i => i.level === 'error').length;
  const warns = issues.filter(i => i.level === 'warning').length;
  const infos = issues.filter(i => i.level === 'info').length;
  const cls = { error: 'err', warning: 'warn', info: 'info' };
  const icon = { error: '✕', warning: '!', info: 'i' };
  const rows = issues.length ? issues.map((it, idx) => `
    <div class="vrow ${cls[it.level]}" data-idx="${idx}">
      <span class="v-ic">${icon[it.level]}</span>
      <span class="v-msg">${U.escHtml(it.msg)}</span>
      <button type="button" class="tb icon" data-act="locate" title="定位到画布">
        <svg viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" stroke-width="2"><circle cx="12" cy="12" r="3"/><path d="M12 2.5v4M12 17.5v4M2.5 12h4M17.5 12h4"/></svg>
      </button>
    </div>`).join('') : '<div class="vrow ok"><span class="v-ic">✓</span><span class="v-msg">未发现问题，拓扑健康。</span></div>';
  const root = $('#modalRoot');
  const ov = document.createElement('div');
  ov.className = 'overlay';
  ov.innerHTML = `
    <div class="modal" role="dialog" style="width:600px">
      <h3>拓扑校验报告</h3>
      <div class="m-sub">${errs} 个错误 · ${warns} 个警告 · ${infos} 条提示</div>
      <div class="v-list">${rows}</div>
      <div class="m-actions"><button type="button" class="tb" data-act="close">关闭</button></div>
    </div>`;
  root.appendChild(ov);
  ov.tabIndex = -1; ov.focus();
  const close = () => ov.remove();
  ov.addEventListener('pointerdown', (e) => { if (e.target === ov) close(); });
  ov.querySelector('[data-act=close]').addEventListener('click', close);
  ov.addEventListener('keydown', (e) => { if (e.key === 'Escape') { e.stopPropagation(); close(); } });
  ov.querySelectorAll('[data-act=locate]').forEach(btn => {
    btn.addEventListener('click', () => {
      const it = issues[+btn.closest('.vrow').dataset.idx];
      close();
      locateIssue(it);
    });
  });
}

function locateIssue(issue) {
  const nid = (issue.nodeIds || []).find(id => state.nodes.some(n => n.id === id));
  const lid = (issue.linkIds || []).find(id => state.links.some(l => l.id === id));
  if (nid) select('node', nid, { center: true });
  else if (lid) select('link', lid, { center: true });
  else toast(issue.msg);
}

// 已抽出到 js/app-project.js（阶段 2）：新建


// 已抽出到 js/app-edit.js（阶段 2）：自定义字段 / 文本 / 区域 / 剪贴板 / 模式 / 显示 / 大屏 / 故障模拟

TopoApp.features.analysis = { openIfTable, focusNodeIds, openSubnetAnalysis, openPathAnalysis, showPathResult, spofExclude, openSpofAnalysis, openImpactAnalysis, runValidation, locateIssue };
Object.assign(TopoApp.fns, TopoApp.features.analysis);
})();
