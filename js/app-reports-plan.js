// @ts-check
/* ============================================================
 * NetTopo app-reports-plan.js —— 规划核对与端口/线缆台账、VLAN 一致性
 * 阶段 4 从 app-reports.js 拆出；依赖 app-core.js 的共享状态与晚绑定桥。
 * ============================================================ */
(function () {
'use strict';
const { U, $, T, state } = TopoApp.core;
// 仍留在 app.js 的公共函数：晚绑定，调用时再解析（见 app-core.js 的 late 代理）
const { toast, confirmBox, autoEvidenceEnabled, setAutoEvidence, focusNodeIds, monitorCredOf,
        normalizeMonitorHosts, openConfigBackups, openLinkMonitor, openMonitorConfig } = TopoApp.late;

/* ================= 规划核对（规划 vs 配置实网） =================
 * 对标记为「规划中」的设备/链路，逐项比对最近一份配置备份：接口是否存在、IP / access VLAN / 模式是否一致。
 * 没有配置备份的一侧如实标「无法核对」，不因为查不到就判通过。 */
async function openPlanCheck() {
  const renderer = TopoApp.core.renderer;
  const PLG = window.TopoPortLedger;
  if (!PLG) { toast('规划核对组件未加载'); return; }
  if (!(window.topoConfigBackup && window.topoConfigBackup.list)) { toast('规划核对需要桌面版（Electron）环境'); return; }
  const nameOf = (id) => (state.nodes.find(n => n.id === id) || {}).name || '';
  const planNodes = state.nodes.filter(n => n.plan).map(n => ({ id: n.id, name: n.name, mgmt: U.nodeMgmts(n)[0] || '' }));
  const planLinks = state.links.filter(l => l.plan).map(l => ({
    id: l.id, aDevice: nameOf(l.a), aIf: l.aIf, aIp: l.aIp, aVlan: l.aVlan, aMode: l.aVlanMode,
    bDevice: nameOf(l.b), bIf: l.bIf, bIp: l.bIp, bVlan: l.bVlan, bMode: l.bVlanMode
  }));
  if (!planNodes.length && !planLinks.length) { toast('还没有规划项：右键设备/连线选「标记为规划中」后再核对'); return; }
  const ov = document.createElement('div');
  ov.className = 'overlay';
  ov.innerHTML =
    '<div class="modal" role="dialog" style="width:1080px;height:84vh;display:flex;flex-direction:column">' +
      '<h3>规划核对（规划 vs 配置实网）</h3>' +
      '<div class="m-sub">对「规划中」的设备与链路，读取最近一份配置备份并比对接口 / IP / access VLAN / 模式。没有配置备份的一侧标「无法核对」，不判通过。</div>' +
      '<div id="pcInfo" class="bk-diffinfo" style="margin:6px 0">采集中…</div>' +
      '<div id="pcBody" class="cs-body"><div class="bk-empty">采集中…</div></div>' +
      '<div class="m-actions"><button type="button" class="tb" id="pcCsv" disabled>导出核对结果 CSV</button><span style="flex:1"></span><button type="button" class="tb" data-act="close">关闭</button></div>' +
    '</div>';
  $('#modalRoot').appendChild(ov);
  ov.tabIndex = -1; ov.focus();
  const close = () => ov.remove();
  ov.addEventListener('pointerdown', (e) => { if (e.target === ov) close(); });
  ov.addEventListener('keydown', (e) => { if (e.key === 'Escape') { e.stopPropagation(); close(); } });
  ov.querySelector('[data-act=close]').onclick = close;
  const infoEl = ov.querySelector('#pcInfo'), bodyEl = ov.querySelector('#pcBody'), csvBtn = ov.querySelector('#pcCsv');

  let bks = [];
  try { const r = await window.topoConfigBackup.hosts(); bks = (r && r.ok && Array.isArray(r.items)) ? r.items : []; } catch (e) { bks = []; }
  const need = new Set();
  for (const n of planNodes) need.add(n.name);
  for (const l of planLinks) { need.add(l.aDevice); need.add(l.bDevice); }
  const devices = [];
  const missing = [];
  for (const name of [...need]) {
    if (!name) continue;
    const node = state.nodes.find(n => n.name === name);
    const mgmt = node ? (U.nodeMgmts(node)[0] || '') : '';
    const bh = bks.find(x => x.device === name && (!mgmt || x.host === mgmt)) || bks.find(x => x.device === name);
    if (!bh || !bh.count) { missing.push(name); continue; }
    try {
      const list = await window.topoConfigBackup.list(bh.device, bh.host);
      const items = (list && list.ok && Array.isArray(list.items)) ? list.items.slice().sort((a, b) => b.time - a.time) : [];
      if (!items.length) { missing.push(name); continue; }
      const rd = await window.topoConfigBackup.read(bh.device, bh.host, items[0].name);
      if (!rd || !rd.ok) { missing.push(name); continue; }
      const parsed = PLG.parseConfig(rd.content, node ? node.vendor : '');
      devices.push({ name, text: rd.content, interfaces: parsed.interfaces, vlans: parsed.vlans });
    } catch (e) { missing.push(name); }
  }
  const chk = PLG.checkPlan({ nodes: planNodes, links: planLinks }, devices);
  const issues = chk.issues || [];
  infoEl.textContent = '规划项：设备 ' + planNodes.length + ' 台、链路 ' + planLinks.length + ' 条；有配置备份 ' + devices.length + ' 台' + (missing.length ? '，无配置 ' + missing.length + ' 台（' + missing.slice(0, 6).join('、') + (missing.length > 6 ? '…' : '') + '）' : '')
    + '；核对问题 ' + issues.length + ' 条（接口缺失 ' + chk.summary.missing + '、值不一致 ' + chk.summary.mismatch + '、无法核对 ' + chk.summary.noConfig + '）。';
  if (!issues.length) {
    bodyEl.innerHTML = '<div class="bk-empty">规划项与配置事实一致（在可核对的范围内）。</div>';
  } else {
    const kindName = { 'no-config': '无配置（无法核对）', 'mgmt-missing': '管理地址未见', 'if-missing': '接口不存在', 'ip-mismatch': 'IP 不一致', 'vlan-mismatch': 'VLAN 不一致', 'mode-mismatch': '模式不一致' };
    bodyEl.innerHTML = '<table class="nb-table"><tr><th>结论</th><th>设备</th><th>接口</th><th>详情</th><th></th></tr>' +
      issues.map((it, i) => '<tr><td' + (it.kind === 'no-config' || it.kind === 'if-missing' || it.kind === 'ip-mismatch' || it.kind === 'vlan-mismatch' ? ' style="color:#dc2626"' : '') + '>' + U.escHtml(kindName[it.kind] || it.kind) + '</td><td>' + U.escHtml(it.device || '') + '</td><td>' + U.escHtml(it.ifName || '') + '</td><td>' + U.escHtml(it.detail) + '</td><td><button type="button" class="tb pc-loc" data-i="' + i + '">定位</button></td></tr>').join('') + '</table>';
    bodyEl.querySelectorAll('.pc-loc').forEach(btn => {
      btn.onclick = () => {
        const it = issues[Number(btn.dataset.i)];
        close();
        if (it && it.linkId) {
          const l = state.links.find(x => x.id === it.linkId);
          if (l) { state.sel = { kind: 'link', id: l.id }; focusNodeIds([l.a, l.b]); try { renderer.update(); } catch (e) { /* ignore */ } return; }
        }
        const n = state.nodes.find(x => x.name === (it && it.device));
        if (n) focusNodeIds([n.id]);
      };
    });
  }
  csvBtn.disabled = !issues.length;
  csvBtn.onclick = () => {
    const out = [['结论', '设备', '接口', '详情']];
    for (const it of issues) out.push([it.kind, it.device || '', it.ifName || '', it.detail]);
    U.download('规划核对_' + U.fmtDate() + '.csv', new Blob([U.buildCSV(out)], { type: 'text/csv;charset=utf-8' }));
    toast('已导出规划核对 CSV');
  };
}
/* ================= 端口与线缆台账 / VLAN 一致性 =================
 * 把三份数据合到一张端口表：配置备份（描述 / 模式 / VLAN / IP / shutdown）、SNMP ifTable 最新采样
 * （up/down、速率、错包）、拓扑连线（对端设备与接口）。VLAN 检查交给 js/port-ledger.js 的纯逻辑。
 * 配置缺失的设备仍从 SNMP/拓扑出端口，来源列如实标注「无配置」。 */
async function openPortLedger() {
  if (!(window.topoConfigBackup && window.topoConfigBackup.list)) { toast('端口台账需要桌面版（Electron）环境'); return; }
  const PL_GLOBAL = window.TopoPortLedger;
  if (!PL_GLOBAL) { toast('端口台账组件未加载'); return; }
  const ov = document.createElement('div');
  ov.className = 'overlay';
  ov.innerHTML =
    '<div class="modal" role="dialog" style="width:1160px;height:88vh;display:flex;flex-direction:column">' +
      '<h3>端口与线缆台账</h3>' +
      '<div class="m-sub">合并配置备份、SNMP 接口采样与拓扑连线：端口模式 / VLAN / IP / 描述 / 状态 / 速率 / 错包 / 对端，并检查 trunk 放行不一致、access VLAN 未创建等问题。数据全部取自本机。</div>' +
      '<div class="cs-bar">' +
        '<select id="plDev"><option value="">全部设备</option></select>' +
        '<input id="plFilter" type="text" placeholder="过滤设备 / 接口 / 描述 / 对端" style="flex:1;min-width:200px"/>' +
        '<button type="button" class="tb primary" id="plLoad">刷新</button>' +
        '<button type="button" class="tb" id="plCsv" disabled>导出台账 CSV</button>' +
        '<button type="button" class="tb" id="plIssuesCsv" disabled>导出 VLAN 问题 CSV</button>' +
      '</div>' +
      '<div id="plInfo" class="bk-diffinfo" style="margin:6px 0"></div>' +
      '<div id="plBody" class="cs-body"><div class="bk-empty">点「刷新」开始采集。</div></div>' +
      '<div class="m-actions"><span class="m-sub" style="margin:0;flex:1">口径：配置取每台设备最近一份备份；状态/速率取监控任务最近一次 SNMP 采样；无配置/无采样时对应列显示 —。</span><button type="button" class="tb" data-act="close">关闭</button></div>' +
    '</div>';
  $('#modalRoot').appendChild(ov);
  ov.tabIndex = -1; ov.focus();
  const close = () => ov.remove();
  ov.addEventListener('pointerdown', (e) => { if (e.target === ov) close(); });
  ov.addEventListener('keydown', (e) => { if (e.key === 'Escape') { e.stopPropagation(); close(); } });
  ov.querySelector('[data-act=close]').onclick = close;
  const devEl = ov.querySelector('#plDev'), filterEl = ov.querySelector('#plFilter');
  const infoEl = ov.querySelector('#plInfo'), bodyEl = ov.querySelector('#plBody');
  const csvBtn = ov.querySelector('#plCsv'), issCsvBtn = ov.querySelector('#plIssuesCsv');
  let rows = [], issues = [], shown = [], busy = false;
  const byId = new Map(state.nodes.map(n => [n.id, n]));

  const collect = async () => {
    if (busy) return;
    busy = true;
    bodyEl.innerHTML = '<div class="bk-empty">采集中…（读取配置备份与 SNMP 最近采样）</div>';
    infoEl.textContent = '';
    let bks = [], mon = null;
    try { bks = await window.topoConfigBackup.hosts(); } catch (e) { bks = []; }
    try { mon = await window.topoMonitor.status(); } catch (e) { mon = null; }
    const backupHosts = (bks && bks.ok && Array.isArray(bks.items)) ? bks.items : [];
    const jobs = (mon && mon.ok && Array.isArray(mon.items)) ? mon.items : [];
    const nodes = state.nodes.filter(n => U.nodeMgmts(n).length || normalizeMonitorHosts(state.monitorCfg[n.id]).length).slice(0, 30);
    rows = [];
    const devicesWithCfg = [];
    let skippedCfg = 0;
    for (const n of nodes) {
      const cred = monitorCredOf(n.id);
      const mgmt = (cred && cred.host) || U.nodeMgmts(n)[0] || '';
      // 备份库目录名就是设备名：优先按「设备名 + 管理地址」精确匹配。
      // 不能只按 host 匹配——示例/真实工程里多台设备可能共用管理地址，会把 A 的配置算到 B 头上（实测踩过）
      const bh = backupHosts.find(x => x.device === n.name && (!mgmt || x.host === mgmt)) || backupHosts.find(x => x.device === n.name);
      let parsed = null;
      if (bh && bh.count) {
        try {
          const list = await window.topoConfigBackup.list(bh.device, bh.host);
          const items = (list && list.ok && Array.isArray(list.items)) ? list.items.slice().sort((a, b) => b.time - a.time) : [];
          if (items.length) {
            const rd = await window.topoConfigBackup.read(bh.device, bh.host, items[0].name);
            if (rd && rd.ok) parsed = (window.TopoPortLedger || PL_GLOBAL).parseConfig(rd.content, n.vendor);
          }
        } catch (e) { parsed = null; }
      }
      if (!parsed) skippedCfg++;
      if (parsed) devicesWithCfg.push({ name: n.name, host: mgmt, vendor: n.vendor || '', vlans: parsed.vlans, interfaces: parsed.interfaces });

      // SNMP 最近采样：按任务 key 拿内存历史（接口名 → 采样）
      const job = jobs.find(j => j.deviceId === n.id && j.host === mgmt) || jobs.find(j => j.deviceId === n.id);
      const snmp = new Map();
      if (job && window.topoMonitor.ifHistory) {
        try {
          const h = await window.topoMonitor.ifHistory(job.key);
          const hist = (h && h.ok && Array.isArray(h.hist)) ? h.hist : [];
          const last = hist[hist.length - 1];
          for (const s of ((last && last.ifs) || [])) snmp.set(PL_GLOBAL.canon(s.n), s);
        } catch (e) { /* 无采样 */ }
      }
      // 拓扑连线（本端接口 → 对端）
      const topo = new Map();
      for (const l of state.links) {
        let own = '', peer = '', peerIf = '', ip = '', tv = '', tm = '';
        if (l.a === n.id) { own = l.aIf; peer = (byId.get(l.b) || {}).name || ''; peerIf = l.bIf; ip = l.aIp; tv = l.aVlan; tm = l.aVlanMode; }
        else if (l.b === n.id) { own = l.bIf; peer = (byId.get(l.a) || {}).name || ''; peerIf = l.aIf; ip = l.bIp; tv = l.bVlan; tm = l.bVlanMode; }
        if (!own) continue;
        topo.set(PL_GLOBAL.canon(own), { own, peer, peerIf, ip, topoVlan: tv, topoMode: tm, agg: l.agg || '' });
      }
      const names = new Map();
      if (parsed) for (const it of parsed.interfaces) names.set(PL_GLOBAL.canon(it.name), it.name);
      for (const s of snmp.values()) if (!names.has(PL_GLOBAL.canon(s.n))) names.set(PL_GLOBAL.canon(s.n), s.n);
      for (const t of topo.values()) if (!names.has(PL_GLOBAL.canon(t.own))) names.set(PL_GLOBAL.canon(t.own), t.own);
      for (const [key, nm] of names) {
        const pi = parsed ? parsed.interfaces.find(x => PL_GLOBAL.canon(x.name) === key) : null;
        const sp = snmp.get(key) || null;
        const tp = topo.get(key) || null;
        const mode = (pi && pi.mode) || (tp && tp.topoMode) || (pi && pi.ip ? 'routed' : '');
        const access = pi && pi.accessVlan ? pi.accessVlan : (tp && tp.topoVlan ? String(tp.topoVlan) : '');
        const trunkText = pi && (pi.mode === 'trunk' || pi.mode === 'hybrid') ? (pi.trunkAll ? 'all' : pi.trunkVlans.join(',')) : '';
        const vlanText = mode === 'trunk' || mode === 'hybrid' ? ('trunk ' + (trunkText || '—')) : (access ? ('access ' + access) : '');
        rows.push({
          device: n.name, host: mgmt, ifName: nm,
          desc: (pi && pi.desc) || '', mode: mode || '', vlan: vlanText,
          ip: (pi && pi.ip) ? (pi.ip + (pi.mask ? '/' + pi.mask : '')) : ((tp && tp.ip) || ''),
          shutdown: !!(pi && pi.shutdown), oper: sp ? sp.oper : '',
          speed: sp ? sp.speed : 0, inBps: sp ? sp.in : null, outBps: sp ? sp.out : null,
          eIn: sp && sp.eIn != null ? sp.eIn : null, eOut: sp && sp.eOut != null ? sp.eOut : null,
          peer: (tp && tp.peer) || '', peerIf: (tp && tp.peerIf) || '',
          agg: (pi && pi.agg) || (tp && tp.agg) || '',
          src: (pi ? '配置' : '') + (sp ? (pi ? '+SNMP' : 'SNMP') : '') + (tp ? '+拓扑' : '')
        });
      }
    }
    const nameOf = (id) => (byId.get(id) || {}).name || '';
    const linksForCheck = state.links.map(l => ({ id: l.id, aDevice: nameOf(l.a), bDevice: nameOf(l.b), aIf: l.aIf, bIf: l.bIf, aVlan: l.aVlan, bVlan: l.bVlan }));
    const chk = PL_GLOBAL.checkVlans(devicesWithCfg, linksForCheck);
    issues = chk.issues || [];
    rows.sort((a, b) => (a.device < b.device ? -1 : a.device > b.device ? 1 : 0) || (PL_GLOBAL.canon(a.ifName) < PL_GLOBAL.canon(b.ifName) ? -1 : 1));
    devEl.innerHTML = '<option value="">全部设备</option>' + [...new Set(rows.map(r => r.device))].sort().map(d => '<option value="' + U.escHtml(d) + '">' + U.escHtml(d) + '</option>').join('');
    const up = rows.filter(r => r.oper === 'up').length;
    const down = rows.filter(r => r.oper === 'down').length;
    // 「闲置」与「离线」互斥：旧口径把全部 down 端口也算闲置，三项计数之和会超过端口总数
    const idle = rows.filter(r => r.oper !== 'down' && !r.peer && !r.ip && !r.desc).length;
    infoEl.textContent = '设备 ' + nodes.length + ' 台（' + (nodes.length - skippedCfg) + ' 台有配置）+ 端口 ' + rows.length + ' 个；在线 ' + up + ' / 离线 ' + down + ' / 闲置 ' + idle + '；VLAN 问题 ' + issues.length + ' 条。'
      + (nodes.length >= 30 ? '（最多采集 30 台，其余请用设备过滤后重开）' : '') + (skippedCfg ? ' ' + skippedCfg + ' 台无配置备份，仅显示 SNMP/拓扑来源。' : '');
    csvBtn.disabled = !rows.length;
    issCsvBtn.disabled = !issues.length;
    render();
    busy = false;
  };

  const render = () => {
    const q = filterEl.value.trim().toLowerCase();
    const dev = devEl.value;
    shown = rows.filter(r => (!dev || r.device === dev) && (!q || ((r.device + ' ' + r.ifName + ' ' + r.desc + ' ' + r.peer + ' ' + r.ip).toLowerCase().indexOf(q) >= 0)));
    if (!shown.length) { bodyEl.innerHTML = '<div class="bk-empty">没有匹配的端口。</div>'; return; }
    const trs = shown.map((r, i) => {
      const op = r.oper === 'up' ? '<span style="color:#16a34a">up</span>' : (r.oper === 'down' ? '<span style="color:#dc2626">down</span>' : '—');
      const err = (r.eIn != null || r.eOut != null) ? ((r.eIn || 0) + (r.eOut || 0)) : null;
      return '<tr data-i="' + i + '"><td>' + U.escHtml(r.device) + '<div class="cap-sub">' + U.escHtml(r.host) + '</div></td>' +
        '<td>' + U.escHtml(r.ifName) + (r.agg ? '<div class="cap-sub">' + U.escHtml(r.agg) + '</div>' : '') + '</td>' +
        '<td>' + U.escHtml(r.desc || '—') + '</td>' +
        '<td>' + U.escHtml(r.mode || '—') + '</td>' +
        '<td>' + U.escHtml(r.vlan || '—') + '</td>' +
        '<td>' + U.escHtml(r.ip || '—') + '</td>' +
        '<td>' + op + (r.shutdown ? ' <span style="color:#dc2626" title="配置为 shutdown">shut</span>' : '') + '</td>' +
        '<td style="text-align:right">' + U.escHtml(U.fmtBps(r.speed || 0)) + '</td>' +
        '<td style="text-align:right">' + U.escHtml(U.fmtBps(r.inBps)) + ' / ' + U.escHtml(U.fmtBps(r.outBps)) + '</td>' +
        '<td style="text-align:right' + (err > 0 ? ';color:#dc2626' : '') + '">' + (err == null ? '—' : err + '/s') + '</td>' +
        '<td>' + U.escHtml(r.peer ? (r.peer + ' ' + (r.peerIf || '')) : '—') + '</td>' +
        '<td>' + U.escHtml(r.src) + '</td></tr>';
    }).join('');
    let html = '<table class="nb-table cap-table"><tr><th>设备</th><th>接口</th><th>描述</th><th>模式</th><th>VLAN</th><th>IP</th><th>状态</th><th>速率</th><th>收 / 发</th><th>错包</th><th>对端</th><th>来源</th></tr>' + trs + '</table>';
    if (issues.length) {
      html += '<h4 style="margin:14px 0 6px;font-size:13px">VLAN 一致性问题（' + issues.length + '）</h4>' +
        '<table class="nb-table"><tr><th>类型</th><th>设备</th><th>接口</th><th>详情</th></tr>' +
        issues.map(it => '<tr><td>' + U.escHtml({ 'access-undef': 'access 未创建', 'trunk-undef': 'trunk 未创建', 'trunk-mismatch': 'trunk 两端不一致', 'topo-vlan': '拓扑与配置不一致', 'access-not-allowed': 'access 未放行' }[it.kind] || it.kind) + '</td><td>' + U.escHtml(it.device) + '</td><td>' + U.escHtml(it.ifName) + '</td><td>' + U.escHtml(it.detail) + '</td></tr>').join('') +
        '</table>';
    } else {
      html += '<div class="m-sub" style="margin-top:10px">VLAN 检查：未发现问题（仅对同时具备配置备份与 VLAN 定义的设备/链路判定）。</div>';
    }
    bodyEl.innerHTML = html;
  };

  ov.querySelector('#plLoad').onclick = collect;
  devEl.onchange = render;
  filterEl.addEventListener('input', render);
  csvBtn.onclick = () => {
    const out = [['设备', '管理地址', '接口', '描述', '模式', 'VLAN', 'IP', '状态', 'shutdown', '速率bps', '入bps', '出bps', '入错包/s', '出错包/s', '对端设备', '对端接口', '聚合组', '来源']];
    for (const r of shown) out.push([r.device, r.host, r.ifName, r.desc, r.mode, r.vlan, r.ip, r.oper, r.shutdown ? '是' : '否', String(r.speed || ''),
      r.inBps == null ? '' : String(Math.round(r.inBps)), r.outBps == null ? '' : String(Math.round(r.outBps)),
      r.eIn == null ? '' : String(r.eIn), r.eOut == null ? '' : String(r.eOut), r.peer, r.peerIf, r.agg, r.src]);
    U.download('端口台账_' + U.fmtDate() + '.csv', new Blob([U.buildCSV(out)], { type: 'text/csv;charset=utf-8' }));
    toast('已导出端口台账 CSV（' + shown.length + ' 行）');
  };
  issCsvBtn.onclick = () => {
    const out = [['类型', '设备', '对端', '接口', '详情']];
    for (const it of issues) out.push([it.kind, it.device, it.peer || '', it.ifName || '', it.detail]);
    U.download('VLAN一致性问题_' + U.fmtDate() + '.csv', new Blob([U.buildCSV(out)], { type: 'text/csv;charset=utf-8' }));
    toast('已导出 VLAN 问题 CSV');
  };
  collect();
}

TopoApp.features.reportPlan = { openPlanCheck, openPortLedger };
Object.assign(TopoApp.fns, TopoApp.features.reportPlan);
})();
