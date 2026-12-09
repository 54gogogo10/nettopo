// @ts-check
/* ============================================================
 * NetTopo app-reports-evidence.js —— 故障取证中心、复盘报告与容量趋势 95th 报表
 * 阶段 4 从 app-reports.js 拆出；依赖 app-core.js 的共享状态与晚绑定桥。
 * ============================================================ */
(function () {
'use strict';
const { U, $, T, state } = TopoApp.core;
// 仍留在 app.js 的公共函数：晚绑定，调用时再解析（见 app-core.js 的 late 代理）
const { toast, confirmBox, autoEvidenceEnabled, setAutoEvidence, focusNodeIds, monitorCredOf,
        normalizeMonitorHosts, openConfigBackups, openLinkMonitor, openMonitorConfig } = TopoApp.late;

/* ================= 故障取证中心与复盘报告 =================
 * 自动取证结果在这里回看：按时间/设备/事件列出，点开看命令原文；选定窗口一键生成自包含复盘 HTML。
 * 复盘数据全部取自本机（事件时间线 + 取证库 + 当前拓扑/监控状态），不发往任何服务器。 */
function openEvidenceCenter() {
  if (!(window.topoEvidence && window.topoEvidence.list)) { toast('故障取证需要桌面版（Electron）环境'); return; }
  const ov = document.createElement('div');
  ov.className = 'overlay';
  ov.innerHTML =
    '<div class="modal" role="dialog" style="width:1080px;height:86vh;display:flex;flex-direction:column">' +
      '<h3>故障取证与复盘</h3>' +
      '<div class="m-sub">告警触发时自动执行只读命令（接口 / 路由 / 日志 / 邻居），把现场原样留存；选定窗口可生成可交付的复盘报告。设备不可达时如实记录「取证失败」，不补造数据。</div>' +
      '<div class="cs-bar">' +
        '<select id="evRange"><option value="1">近 24 小时</option><option value="7" selected>近 7 天</option><option value="30">近 30 天</option><option value="0">全部</option></select>' +
        '<label class="ck-inline" title="告警事件入账后自动登录设备执行只读命令（同设备 10 分钟一次、全局每小时最多 6 次）"><input id="evAuto" type="checkbox" checked/>自动取证</label>' +
        '<span id="evInfo" class="m-sub" style="margin:0;flex:1"></span>' +
        '<button type="button" class="tb" id="evRefresh">刷新</button>' +
        '<button type="button" class="tb primary" id="evReport">生成复盘报告…</button>' +
        '<button type="button" class="tb" id="evClear">清空取证</button>' +
      '</div>' +
      '<div id="evBody" class="cs-body"><div class="bk-empty">加载中…</div></div>' +
      '<div class="m-actions"><span class="m-sub" style="margin:0;flex:1">取证仅使用批量巡检同一份只读白名单（display / show / 关分页 / Linux 只读）。</span><button type="button" class="tb" data-act="close">关闭</button></div>' +
    '</div>';
  $('#modalRoot').appendChild(ov);
  ov.tabIndex = -1; ov.focus();
  const close = () => ov.remove();
  ov.addEventListener('pointerdown', (e) => { if (e.target === ov) close(); });
  ov.addEventListener('keydown', (e) => { if (e.key === 'Escape') { e.stopPropagation(); close(); } });
  ov.querySelector('[data-act=close]').onclick = close;
  const rangeEl = ov.querySelector('#evRange'), autoEl = ov.querySelector('#evAuto');
  const infoEl = ov.querySelector('#evInfo'), bodyEl = ov.querySelector('#evBody');
  autoEl.checked = autoEvidenceEnabled();
  autoEl.onchange = () => { setAutoEvidence(autoEl.checked); toast(autoEl.checked ? '已开启告警自动取证' : '已关闭告警自动取证（已有取证仍可回看）'); };
  const EV_CN = {
    offline: '设备离线', alert: '关键字告警', 'if-down': '接口离线', 'if-error': '接口错包', metric: '指标告警',
    cert: '证书告警', 'http-fail': 'HTTP 失败', 'link-down': '链路中断', trap: 'SNMP Trap', 'syslog-alert': 'Syslog 告警',
    reboot: '设备重启', compliance: '合规违规', 'deploy-error': '下发失败'
  };
  let lastItems = [];
  const rangeOf = () => {
    const d = Number(rangeEl.value) || 0;
    return d ? { from: Date.now() - d * 86400000, to: 0 } : { from: 0, to: 0 };
  };

  const load = async () => {
    const rg = rangeOf();
    bodyEl.innerHTML = '<div class="bk-empty">加载中…</div>';
    let st = null, ls = null;
    try { st = await window.topoEvidence.status(); } catch (e) { st = null; }
    try { ls = await window.topoEvidence.list({ from: rg.from, to: rg.to, limit: 200 }); } catch (e) { ls = null; }
    if (!ls || !ls.ok) { bodyEl.innerHTML = '<div class="bk-empty">加载失败：' + U.escHtml((ls && ls.error) || '主进程无响应') + '</div>'; return; }
    lastItems = ls.items || [];
    if (st && st.ok) {
      infoEl.textContent = '取证库 ' + st.files + ' 份 / ' + U.fmtSize(st.bytes) + '（上限 ' + st.maxFiles + ' 份）；当前窗口 ' + lastItems.length + ' 份。';
    }
    if (!lastItems.length) {
      bodyEl.innerHTML = '<div class="bk-empty">当前窗口没有取证记录。告警触发且设备配置了监控凭据时才会自动取证；也可确认右上角「自动取证」已开启。</div>';
      return;
    }
    const rows = lastItems.map((it, i) => '<tr class="ev-row" data-i="' + i + '">' +
      '<td>' + U.escHtml(U.fmtDateTime(new Date(it.eventTs))) + '</td>' +
      '<td>' + U.escHtml(it.name || it.deviceId) + '<div class="cap-sub">' + U.escHtml(it.host || '') + '</div></td>' +
      '<td>' + U.escHtml(EV_CN[it.eventType] || it.eventType || '—') + '</td>' +
      '<td>' + (it.ok ? '<b style="color:#16a34a">成功</b>' : '<b style="color:#dc2626">失败</b>' + (it.error ? '<div class="cap-sub">' + U.escHtml(it.error.slice(0, 60)) + '</div>' : '')) + '</td>' +
      '<td style="text-align:right">' + it.commands.length + ' 条</td>' +
      '<td style="text-align:right"><button type="button" class="tb ev-view" data-i="' + i + '">查看</button></td></tr>').join('');
    bodyEl.innerHTML = '<table class="nb-table cap-table"><tr><th>事件时间</th><th>设备</th><th>事件</th><th>状态</th><th>命令</th><th></th></tr>' + rows + '</table>';
    bodyEl.querySelectorAll('.ev-view').forEach(btn => { btn.onclick = (e) => { e.stopPropagation(); view(lastItems[Number(btn.dataset.i)]); }; });
    bodyEl.querySelectorAll('.ev-row').forEach(tr => { tr.onclick = () => view(lastItems[Number(tr.dataset.i)]); });
  };

  const view = async (it) => {
    if (!it) return;
    // 列表只回摘要（不含命令原文）：打开详情时按需读取全文，避免一次把上百 MB 搬运到渲染层
    try {
      if (!Array.isArray(it.commands) || !it.commands.length || it.commands[0].text === undefined) {
        const fr = await window.topoEvidence.read(it.id);
        if (fr && fr.ok && fr.item) it = fr.item;
      }
    } catch (e) { /* 读取失败退回摘要（正文为空） */ }
    const v = document.createElement('div');
    v.className = 'overlay';
    v.innerHTML = '<div class="modal" role="dialog" style="width:980px;height:86vh;display:flex;flex-direction:column">' +
      '<h3>' + U.escHtml(it.name || it.deviceId) + ' · ' + U.escHtml(U.fmtDateTime(new Date(it.eventTs))) + '</h3>' +
      '<div class="m-sub">' + U.escHtml(it.host || '') + ' · ' + U.escHtml(EV_CN[it.eventType] || it.eventType || '事件') + ' · ' + (it.ok ? '取证成功' : '取证失败' + (it.error ? '：' + U.escHtml(it.error) : '')) + ' · ' + it.ms + ' ms</div>' +
      '<div class="cs-body">' + it.commands.map(c => '<div class="inc-cmd" style="margin-top:8px">' + U.escHtml(c.cmd) + '</div><pre class="bk-content" style="max-height:300px;overflow:auto">' + U.escHtml(c.text || '（无输出）') + '</pre>').join('') + '</div>' +
      '<div class="m-actions"><button type="button" class="tb" id="evCopy">复制全部</button><button type="button" class="tb" id="evDel">删除此份</button><span style="flex:1"></span><button type="button" class="tb" data-act="close">关闭</button></div></div>';
    $('#modalRoot').appendChild(v);
    v.tabIndex = -1; v.focus();
    const vc = () => v.remove();
    v.addEventListener('pointerdown', (e) => { if (e.target === v) vc(); });
    v.addEventListener('keydown', (e) => { if (e.key === 'Escape') { e.stopPropagation(); vc(); } });
    v.querySelector('[data-act=close]').onclick = vc;
    v.querySelector('#evCopy').onclick = () => {
      const text = it.commands.map(c => '> ' + c.cmd + String.fromCharCode(10) + c.text).join(String.fromCharCode(10) + String.fromCharCode(10));
      if (navigator.clipboard && navigator.clipboard.writeText) navigator.clipboard.writeText(text).then(() => toast('已复制造取全文')).catch(() => toast('复制失败'));
    };
    v.querySelector('#evDel').onclick = async () => {
      if (!(await confirmBox('删除这份取证？删除后不可恢复。'))) return;
      let r = null;
      try { r = await window.topoEvidence.remove(it.id); } catch (e) { r = null; }
      if (r && r.ok) { toast('已删除'); vc(); load(); } else toast('删除失败');
    };
  };

  const report = async () => {
    const rg = rangeOf();
    const from = rg.from || (Date.now() - 7 * 86400000);
    const to = Date.now();
    bodyEl.innerHTML = '<div class="bk-empty">正在汇总事件与取证…</div>';
    let ovw = null, ls = null;
    try { ovw = await window.topoMonitor.overview(); } catch (e) { ovw = null; }
    try { ls = await window.topoEvidence.list({ from, to: 0, limit: 200, text: true }); } catch (e) { ls = null; } // 复盘报告需要命令原文
    const events = (ovw && ovw.ok && Array.isArray(ovw.events) ? ovw.events : []).filter(e => e && e.ts >= from && e.ts <= to).slice().reverse();
    const jobs = (ovw && ovw.ok && Array.isArray(ovw.jobs)) ? ovw.jobs : [];
    const links = (ovw && ovw.ok && Array.isArray(ovw.links)) ? ovw.links : [];
    const impacts = [];
    for (const j of jobs) {
      if (j.probeOk === false || j.alert) impacts.push({ name: j.name || j.deviceId, host: j.host, type: j.alert ? '输出关键字告警' : '离线', reason: j.alert ? ('命中：' + j.alert) : '在线探测失败' });
    }
    const downLinks = links.filter(l => l.state === 'down' || (l.state === 'unknown' && l.baselined)).map(l => ({ key: l.key, name: l.name, state: l.state, brokenFrom: l.brokenFrom, brokenTarget: l.brokenTarget, lastError: l.lastError }));
    const configChanges = events.filter(e => e.type === 'backup-change' || e.type === 'deploy' || e.type === 'deploy-error').map(e => ({ ts: e.ts, name: e.name || e.deviceId, detail: e.detail }));
    const rep = U.buildIncidentReport({
      title: '网络故障复盘报告', from, to, genAt: Date.now(), appVersion: U.APP_VERSION,
      events, evidence: (ls && ls.ok && ls.items) ? ls.items : [], impacts, links: downLinks, configChanges
    });
    bodyEl.innerHTML = '<div class="bk-empty">已生成报告。</div>';
    const v = document.createElement('div');
    v.className = 'overlay';
    v.innerHTML = '<div class="modal" role="dialog" style="width:1100px;height:88vh;display:flex;flex-direction:column">' +
      '<h3>故障复盘报告</h3>' +
      '<div class="m-sub">窗口 ' + U.escHtml(U.fmtDateTime(new Date(from))) + ' ~ ' + U.escHtml(U.fmtDateTime(new Date(to))) + '；事件 ' + events.length + ' 条、取证 ' + ((ls && ls.items) ? ls.items.length : 0) + ' 份。根因与处置栏留空供填写。</div>' +
      '<div id="evRepBody" style="flex:1;overflow:auto;border-top:1px solid var(--border);padding-top:8px"></div>' +
      '<div class="m-actions"><button type="button" class="tb" id="evRepDl">下载报告 HTML</button><button type="button" class="tb" id="evRepPrint">打印…</button><span style="flex:1"></span><button type="button" class="tb" data-act="close">关闭</button></div></div>';
    $('#modalRoot').appendChild(v);
    v.tabIndex = -1; v.focus();
    const vc = () => v.remove();
    v.addEventListener('pointerdown', (e) => { if (e.target === v) vc(); });
    v.addEventListener('keydown', (e) => { if (e.key === 'Escape') { e.stopPropagation(); vc(); } });
    v.querySelector('[data-act=close]').onclick = vc;
    v.querySelector('#evRepBody').innerHTML = '<style>' + rep.css + String.fromCharCode(10) + rep.cssDark + '</style><div class="inc-doc">' + rep.body + '</div>';
    v.querySelector('#evRepDl').onclick = () => { U.download('故障复盘_' + U.fmtDate() + '.html', new Blob([rep.html], { type: 'text/html;charset=utf-8' })); toast('已导出复盘报告 HTML'); };
    v.querySelector('#evRepPrint').onclick = () => {
      const old = document.getElementById('evPrintFrame');
      if (old) old.remove();
      const f = document.createElement('iframe');
      f.id = 'evPrintFrame';
      f.style.cssText = 'position:fixed;right:0;bottom:0;width:0;height:0;border:0;visibility:hidden';
      document.body.appendChild(f);
      f.onload = () => { try { f.contentWindow.print(); } catch (e) { /* 用户可下载后打印 */ } };
      f.srcdoc = rep.html;
    };
    load();
  };

  ov.querySelector('#evRefresh').onclick = load;
  rangeEl.onchange = load;
  ov.querySelector('#evReport').onclick = report;
  ov.querySelector('#evClear').onclick = async () => {
    if (!(await confirmBox('清空全部取证记录？此操作不可恢复（事件时间线不受影响）。'))) return;
    let r = null;
    try { r = await window.topoEvidence.clear(); } catch (e) { r = null; }
    toast(r && r.ok ? ('已清空 ' + r.removed + ' 份取证') : '清空失败');
    load();
  };
  load();
}
/* ================= 容量趋势与 95th 报表 =================
 * 数据来自 js/capacity-store.js 的日聚合（跨重启），不是内存里的 1h/24h/7d 环形缓冲。
 * 95th 由直方图桶合并得出：界面同时给出桶的上下界与覆盖率，不把一个近似值当成精确账单。 */
function openCapacityReport() {
  if (!(window.topoCapacity && window.topoCapacity.report)) { toast('容量报表需要桌面版（Electron）环境'); return; }
  const ov = document.createElement('div');
  ov.className = 'overlay';
  ov.innerHTML =
    '<div class="modal cap-dialog" role="dialog" style="width:1120px;height:86vh;display:flex;flex-direction:column">' +
      '<h3>容量趋势与 95th 报表</h3>' +
      '<div class="m-sub">接口流量按监控间隔采样后按日聚合落盘（跨重启保留）。看的是「这条链路什么时候会打满」与月度 95th，不是瞬时速率。P95 由日直方图合并计算，桶宽与覆盖率在表内标出。</div>' +
      '<div class="cs-bar">' +
        '<select id="capRange">' +
          '<option value="7">近 7 天</option>' +
          '<option value="30" selected>近 30 天</option>' +
          '<option value="90">近 90 天</option>' +
          '<option value="thisMonth">本月（至今）</option>' +
          '<option value="lastMonth">上月</option>' +
        '</select>' +
        '<input id="capFilter" type="text" placeholder="过滤设备 / 接口" style="flex:1;min-width:180px"/>' +
        '<button type="button" class="tb primary" id="capGo">统计</button>' +
        '<button type="button" class="tb" id="capFlush" title="把内存里的当日聚合立即落盘（正常情况下每 5 分钟自动落盘）">立即落盘</button>' +
      '</div>' +
      '<div id="capInfo" class="bk-diffinfo" style="margin:6px 0"></div>' +
      '<div id="capTableWrap" class="cs-body" style="flex:1;min-height:120px"><div class="bk-empty">选择区间后点「统计」。</div></div>' +
      '<div id="capDetail" class="cap-detail hidden"></div>' +
      '<div class="m-actions"><button type="button" class="tb" id="capCsv" disabled>导出 CSV</button><span style="flex:1"></span><button type="button" class="tb" data-act="close">关闭</button></div>' +
    '</div>';
  $('#modalRoot').appendChild(ov);
  ov.tabIndex = -1; ov.focus();
  const close = () => ov.remove();
  ov.addEventListener('pointerdown', (e) => { if (e.target === ov) close(); });
  ov.addEventListener('keydown', (e) => { if (e.key === 'Escape') { e.stopPropagation(); close(); } });
  ov.querySelector('[data-act=close]').onclick = close;
  const rangeEl = ov.querySelector('#capRange'), filterEl = ov.querySelector('#capFilter');
  const infoEl = ov.querySelector('#capInfo'), tableWrap = ov.querySelector('#capTableWrap');
  const detailEl = ov.querySelector('#capDetail'), csvBtn = ov.querySelector('#capCsv');
  let last = null, shown = [];

  const bps = (kbps) => U.fmtBps(Number(kbps) * 1000);
  const pct = (v) => (v == null ? '—' : v + '%');
  const rangeOf = () => {
    const v = rangeEl.value;
    const now = new Date();
    if (v === 'thisMonth') return { from: new Date(now.getFullYear(), now.getMonth(), 1).getTime(), to: now.getTime() };
    if (v === 'lastMonth') {
      const from = new Date(now.getFullYear(), now.getMonth() - 1, 1).getTime();
      const to = new Date(now.getFullYear(), now.getMonth(), 1).getTime() - 1;
      return { from, to };
    }
    const days = Number(v) || 30;
    return { from: now.getTime() - days * 86400000, to: now.getTime() };
  };

  const chart = (days, speedBps) => {
    const W = 860, H = 250, L = 62, R = 14, T = 18, B = 30;
    const vals = [];
    for (const d of days) {
      vals.push(d.inAvgKbps || 0, d.outAvgKbps || 0, d.inMaxKbps || 0, d.outMaxKbps || 0);
    }
    const max = Math.max(1, ...vals) * 1.08;
    const x = (i) => L + (days.length <= 1 ? 0 : (i / (days.length - 1)) * (W - L - R));
    const y = (v) => H - B - (v / max) * (H - T - B);
    const line = (key) => days.map((d, i) => (i ? 'L' : 'M') + x(i).toFixed(1) + ' ' + y(d[key] || 0).toFixed(1)).join(' ');
    let grid = '';
    for (let g = 0; g <= 4; g++) {
      const v = max * g / 4, yy = y(v);
      grid += '<line x1="' + L + '" y1="' + yy.toFixed(1) + '" x2="' + (W - R) + '" y2="' + yy.toFixed(1) + '" stroke="currentColor" opacity=".12"/>';
      grid += '<text x="' + (L - 6) + '" y="' + (yy + 4).toFixed(1) + '" text-anchor="end" font-size="10" fill="currentColor" opacity=".55">' + U.escHtml(bps(v)) + '</text>';
    }
    const labels = days.length === 1 ? [0] : [0, Math.floor((days.length - 1) / 2), days.length - 1];
    let xlabels = '';
    for (const i of labels) {
      xlabels += '<text x="' + x(i).toFixed(1) + '" y="' + (H - 8) + '" text-anchor="middle" font-size="10" fill="currentColor" opacity=".55">' + U.escHtml(days[i].date.slice(5)) + '</text>';
    }
    const legend = [
      ['#2563eb', '入均值'], ['#16a34a', '出均值'], ['#93c5fd', '入峰值'], ['#86efac', '出峰值']
    ].map((it, i) => '<g transform="translate(' + (L + i * 92) + ',14)"><rect width="9" height="9" rx="2" fill="' + it[0] + '"/><text x="13" y="9" font-size="10" fill="currentColor" opacity=".75">' + it[1] + '</text></g>').join('');
    return '<svg viewBox="0 0 ' + W + ' ' + H + '" class="cap-svg" role="img" aria-label="容量趋势">' +
      grid + xlabels + legend +
      '<path d="' + line('inMaxKbps') + '" fill="none" stroke="#93c5fd" stroke-width="1.2" stroke-dasharray="3 3"/>' +
      '<path d="' + line('outMaxKbps') + '" fill="none" stroke="#86efac" stroke-width="1.2" stroke-dasharray="3 3"/>' +
      '<path d="' + line('inAvgKbps') + '" fill="none" stroke="#2563eb" stroke-width="1.8"/>' +
      '<path d="' + line('outAvgKbps') + '" fill="none" stroke="#16a34a" stroke-width="1.8"/>' +
      '</svg>';
  };

  const loadTrend = async (key, ifName, title) => {
    detailEl.classList.remove('hidden');
    detailEl.innerHTML = '<div class="bk-empty">加载趋势…</div>';
    let tr = null;
    try { tr = await window.topoCapacity.trend({ key, ifName, from: last.range.from, to: last.range.to }); } catch (e) { tr = null; }
    if (!tr || !tr.ok) { detailEl.innerHTML = '<div class="bk-empty">趋势加载失败：' + U.escHtml((tr && tr.error) || '未知错误') + '</div>'; return; }
    const days = tr.days || [];
    if (!days.length) { detailEl.innerHTML = '<div class="bk-empty">该接口在区间内没有日聚合数据。</div>'; return; }
    detailEl.innerHTML =
      '<div class="cap-detail-head"><b>' + U.escHtml(title) + '</b><span class="sub">' + U.escHtml(days[0].date) + ' ~ ' + U.escHtml(days[days.length - 1].date) + ' · ' + days.length + ' 天 · 链路速率 ' + U.escHtml(U.fmtBps(tr.speedBps || 0)) + '</span></div>' +
      chart(days, tr.speedBps) +
      '<div class="m-sub" style="margin:4px 0 0">蓝/绿实线为日平均速率，浅色虚线为日峰值；鼠标悬停表格行可切换接口。P95 不画线，见表格与 CSV。</div>';
  };

  const render = () => {
    if (!last) return;
    const q = filterEl.value.trim().toLowerCase();
    shown = last.rows.filter(r => !q || ((r.name + ' ' + r.host + ' ' + r.ifName).toLowerCase().indexOf(q) >= 0));
    if (!shown.length) {
      tableWrap.innerHTML = '<div class="bk-empty">' + (last.rows.length ? '没有匹配过滤条件的接口。' : '暂无容量数据：设备需开启「接口流量」SNMP 采集，并运行一段时间（跨重启会继续累计）。') + '</div>';
      csvBtn.disabled = !last.rows.length;
      return;
    }
    const trs = shown.map((r, i) => {
      const util = r.utilizationPct;
      const utilTxt = util == null ? '—' : util + '%';
      const utilStyle = util != null && util >= 80 ? ' style="color:#dc2626;font-weight:600"' : (util != null && util >= 60 ? ' style="color:#d97706"' : '');
      // P95 主值只显示中点；桶上下界放 title（表格窄，长串会把整行撑得很高）
      const p95Text = (mid, low, high, approx) => {
        if (mid == null) return '—';
        const band = (low != null && high != null) ? ('桶范围 ' + bps(low) + ' ~ ' + bps(high)) : '按日 P95 加权估算';
        return '<span title="' + U.escHtml(band + '（覆盖率 ' + r.p95Coverage + '%）') + '">' + U.escHtml(bps(mid)) + (approx ? ' ≈' : '') + '</span>';
      };
      const pi = p95Text(r.inP95Kbps, r.inP95LowKbps, r.inP95HighKbps, r.inP95Approx);
      const po = p95Text(r.outP95Kbps, r.outP95LowKbps, r.outP95HighKbps, r.outP95Approx);
      return '<tr data-i="' + i + '" class="cap-row"><td>' + U.escHtml(r.name) + '<div class="cap-sub">' + U.escHtml(r.host) + '</div></td>' +
        '<td>' + U.escHtml(r.ifName) + '</td>' +
        '<td>' + U.escHtml(U.fmtBps(r.speedBps || 0)) + '</td>' +
        '<td style="text-align:right">' + r.days + ' 天 / ' + r.samples + '</td>' +
        '<td style="text-align:right">' + pct(r.availPct) + '</td>' +
        '<td style="text-align:right">' + bps(r.inAvgKbps) + ' / ' + bps(r.outAvgKbps) + '</td>' +
        '<td style="text-align:right">' + bps(r.inMaxKbps) + ' / ' + bps(r.outMaxKbps) + '</td>' +
        '<td style="text-align:right">' + pi + ' / ' + po + '</td>' +
        '<td style="text-align:right"' + utilStyle + '>' + utilTxt + '</td></tr>';
    }).join('');
    tableWrap.innerHTML = '<table class="nb-table cap-table"><tr><th>设备</th><th>接口</th><th>速率</th><th>覆盖</th><th>可用率</th><th>均值 入/出</th><th>峰值 入/出</th><th>P95 入/出</th><th>峰值利用率</th></tr>' + trs + '</table>';
    tableWrap.querySelectorAll('.cap-row').forEach((tr) => {
      tr.onclick = () => {
        const r = shown[Number(tr.dataset.i)];
        if (!r) return;
        tableWrap.querySelectorAll('.cap-row.sel').forEach(x => x.classList.remove('sel'));
        tr.classList.add('sel');
        loadTrend(r.key, r.ifName, r.name + ' · ' + r.ifName);
      };
    });
    csvBtn.disabled = false;
    const s = last.summary;
    infoEl.textContent = s.devices + ' 台设备 / ' + s.ifaces + ' 个活跃接口；直方图保留 ' + s.histDays + ' 天、日记录保留 ' + s.keepDays + ' 天。'
      + 'P95 覆盖率低于 100% 的行（更早日期只有日 P95）按日 P95 加权估算，标 ≈。';
  };

  let capSeq = 0; // 竞态防护：切换区间/连点统计时，只采纳最后一次查询的结果
  const load = async () => {
    const my = ++capSeq;
    const rg = rangeOf();
    tableWrap.innerHTML = '<div class="bk-empty">统计中…</div>';
    detailEl.classList.add('hidden');
    csvBtn.disabled = true;
    let rep = null;
    try { rep = await window.topoCapacity.report({ from: rg.from, to: rg.to }); } catch (e) { rep = null; }
    if (my !== capSeq) return; // 过期响应：界面上已是新区间
    if (!rep || !rep.ok) { tableWrap.innerHTML = '<div class="bk-empty">统计失败：' + U.escHtml((rep && rep.error) || '未知错误') + '</div>'; return; }
    last = rep;
    render();
  };

  ov.querySelector('#capGo').onclick = load;
  rangeEl.onchange = load;
  filterEl.addEventListener('input', render);
  ov.querySelector('#capFlush').onclick = async () => {
    let r = null;
    try { r = await window.topoCapacity.flush(); } catch (e) { r = null; }
    toast(r && r.ok ? ('已落盘 ' + (r.written || 0) + ' 台设备的容量数据') : '落盘失败');
  };
  csvBtn.onclick = () => {
    if (!last || !shown.length) return;
    const rows = [['设备', '管理地址', '接口', '链路速率bps', '覆盖天数', '样本数', '在线样本', '可用率%', '入均值Kbps', '出均值Kbps', '入峰值Kbps', '出峰值Kbps', '入P95Kbps', '入P95低Kbps', '入P95高Kbps', '入P95近似', '出P95Kbps', '出P95低Kbps', '出P95高Kbps', '出P95近似', 'P95覆盖率%', '峰值利用率%']];
    for (const r of shown) {
      rows.push([r.name, r.host, r.ifName, String(r.speedBps || 0), String(r.days), String(r.samples), String(r.upSamples), String(r.availPct == null ? '' : r.availPct),
        String(r.inAvgKbps), String(r.outAvgKbps), String(r.inMaxKbps), String(r.outMaxKbps),
        String(r.inP95Kbps == null ? '' : r.inP95Kbps), String(r.inP95LowKbps == null ? '' : r.inP95LowKbps), String(r.inP95HighKbps == null ? '' : r.inP95HighKbps), r.inP95Approx ? '是' : '否',
        String(r.outP95Kbps == null ? '' : r.outP95Kbps), String(r.outP95LowKbps == null ? '' : r.outP95LowKbps), String(r.outP95HighKbps == null ? '' : r.outP95HighKbps), r.outP95Approx ? '是' : '否',
        String(r.p95Coverage), String(r.utilizationPct == null ? '' : r.utilizationPct)]);
    }
    U.download('容量与95th报表_' + U.fmtDate() + '.csv', new Blob([U.buildCSV(rows)], { type: 'text/csv;charset=utf-8' }));
    toast('已导出容量报表 CSV');
  };
  load();
}

TopoApp.features.reportEvidence = { openEvidenceCenter, openCapacityReport };
Object.assign(TopoApp.fns, TopoApp.features.reportEvidence);
})();
