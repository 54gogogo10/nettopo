// @ts-check
/* ============================================================
 * NetTopo app-reports-ops.js —— 巡检报告一键生成与运维工作台（今日待办）
 * 阶段 4 从 app-reports.js 拆出；依赖 app-core.js 的共享状态与晚绑定桥。
 * ============================================================ */
(function () {
'use strict';
const { U, $, T, state } = TopoApp.core;
// 仍留在 app.js 的公共函数：晚绑定，调用时再解析（见 app-core.js 的 late 代理）
const { toast, confirmBox, autoEvidenceEnabled, setAutoEvidence, focusNodeIds, monitorCredOf,
        normalizeMonitorHosts, openConfigBackups, openLinkMonitor, openMonitorConfig } = TopoApp.late;

/* ================= 巡检报告（一键生成：监控状态 + 可用性 + 备份 + 机柜 + 事件 → 可打印 HTML） ================= */
function openInspectionReport() {
  const root = $('#modalRoot');
  const ov = document.createElement('div');
  ov.className = 'overlay';
  ov.innerHTML = `
    <div class="modal" role="dialog" style="width:1000px;height:86vh;display:flex;flex-direction:column">
      <h3>巡检报告（一键生成）</h3>
      <div class="m-sub">汇总拓扑概况、设备监控状态、近 7 天可用性、配置备份概况、机柜占用与最近事件，生成<b>自包含、可打印</b>的 HTML 报告。全部数据取自本机，不发往任何服务器。</div>
      <div id="irBody" style="flex:1;overflow:auto;border-top:1px solid var(--border);padding-top:8px"><div class="bk-empty">正在收集数据…</div></div>
      <div class="m-actions">
        <button type="button" class="tb" id="irPrint" disabled title="用系统打印机打印或另存为 PDF">打印…</button>
        <button type="button" class="tb primary" id="irDownload" disabled>下载报告 HTML</button>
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
  const bodyEl = ov.querySelector('#irBody');
  const downloadBtn = ov.querySelector('#irDownload'), printBtn = ov.querySelector('#irPrint');
  let html = '';

  const fmtTs = (t) => U.fmtDateTime(new Date(t));
  (async () => {
    // 并行收集（各桥独立，单个失败不影响其余章节——报告按降级文案如实呈现）
    const [ovw, sla, bks] = await Promise.allSettled([
      window.topoMonitor ? window.topoMonitor.overview() : Promise.resolve(null),
      window.topoMonitor && window.topoMonitor.sla ? window.topoMonitor.sla({ range: 'last7' }) : Promise.resolve(null),
      window.topoConfigBackup && window.topoConfigBackup.hosts ? window.topoConfigBackup.hosts() : Promise.resolve(null)
    ]);
    const o = ovw.status === 'fulfilled' ? ovw.value : null;
    const jobs = (o && o.ok && Array.isArray(o.jobs)) ? o.jobs : [];
    const slaRep = (sla.status === 'fulfilled' && sla.value && sla.value.ok) ? sla.value : null;
    const bakItems = (bks.status === 'fulfilled' && bks.value && bks.value.ok) ? (bks.value.items || []) : [];
    const report = U.buildInspectionReport({
      genAt: Date.now(),
      appVersion: U.APP_VERSION,
      project: 'NetTopo 拓扑工程',
      sheets: state.sheets.length,
      topo: { nodes: state.nodes.length, links: state.links.length },
      monitor: o && o.ok ? {
        total: jobs.length,
        online: jobs.filter(j => j.probeOk !== false && j.state === 'monitoring').length,
        offline: jobs.filter(j => j.probeOk === false).length,
        alerting: jobs.filter(j => !!j.alert).length,
        linksDown: (o.links || []).filter(l => l.state === 'down').length,
        unacked: o.unacked || 0,
        jobs: jobs.map(j => ({
          name: j.name || j.deviceId, host: j.host, state: j.state, probeOk: j.probeOk, alert: !!j.alert,
          cpu: j.lastPerf ? j.lastPerf.cpu : null, mem: j.lastPerf ? j.lastPerf.mem : null,
          temp: j.lastPerf ? j.lastPerf.temp : null, fanMin: j.lastPerf ? j.lastPerf.fanMin : null, watts: j.lastPerf ? j.lastPerf.watts : null,
          backupAt: j.backup && j.backup.at ? j.backup.at : null
        }))
      } : null,
      sla: slaRep ? {
        summaryText: slaRep.summaryText, devices: slaRep.summary && slaRep.summary.devices, sampled: slaRep.summary && slaRep.summary.sampled,
        rows: (slaRep.rows || []).map(r => ({ name: r.name, host: r.host, uptimePct: r.uptimePct, outages: r.outages, downtimeMs: r.downtimeMs }))
      } : null,
      backups: bks.status === 'fulfilled' ? { items: bakItems.map(b => ({ device: b.device, host: b.host, count: b.count, lastAt: b.lastAt })) } : null,
      racks: (() => {
        const rv = U.buildRackView(state.nodes, { rackField: 'rack', uField: 'uPos' });
        return rv.racks.length || rv.unplaced.length ? {
          racks: rv.racks.map(r => ({ name: r.name, uHeight: r.uHeight, used: r.used, free: r.free, devices: r.devices, occupancy: r.occupancy })),
          unplaced: rv.unplaced.map(n => n.name), conflicts: rv.conflicts
        } : null;
      })(),
      events: (o && o.ok && Array.isArray(o.events)) ? o.events.slice(0, 20).map(e => ({ ts: e.ts, name: e.name || e.deviceId, type: e.type, level: e.level, detail: e.detail })) : []
    });
    html = report.html;
    // 预览注入 css + cssDark：cssDark 以 html[data-theme=dark] 前缀限定，暗色主题下报告渲染暗色版
    // （主题切换即时生效）；下载/打印用的是不含 cssDark 的独立 HTML，保持浅色纸面交付口径。
    // 全部规则作用域化（.ir-doc/.ir-wrap），注入不波及主界面
    bodyEl.innerHTML = '<style>' + report.css + '\n' + report.cssDark + '</style><div class="ir-doc" style="box-shadow:var(--shadow-sm)">' + report.body + '</div>';
    downloadBtn.disabled = false;
    printBtn.disabled = false;
  })().catch(() => { bodyEl.innerHTML = '<div class="bk-empty">数据收集失败：' + U.escHtml('请重试') + '</div>'; });

  downloadBtn.onclick = () => {
    if (!html) return;
    U.download('巡检报告_' + U.fmtDate() + '.html', new Blob([html], { type: 'text/html;charset=utf-8' }));
    toast('已导出巡检报告 HTML（自包含，可直接打开打印为 PDF）');
  };
  // 打印：把报告写入隐藏 iframe 后调 print——报告无脚本、CSP 同源安全（不走 window.open）
  printBtn.onclick = () => {
    if (!html) return;
    const old = document.getElementById('irPrintFrame');
    if (old) old.remove();
    const f = document.createElement('iframe');
    f.id = 'irPrintFrame';
    f.style.cssText = 'position:fixed;right:0;bottom:0;width:0;height:0;border:0;visibility:hidden';
    document.body.appendChild(f);
    f.onload = () => { try { f.contentWindow.print(); } catch (e) { /* 用户可改用下载后打印 */ } };
    f.srcdoc = html;
  };
}
/* ================= 运维工作台（今日待办） =================
 * 功能入口已经很深（监控 ▾ 分组 ▸ 功能），值班的人每天先要自己想「今天该看什么」。
 * 这里把跨模块的待办聚到一屏：离线 / 告警 / 链路中断 / 未确认事件 / 证书与维保到期 / 备份异常。
 * 数据全部来自现有主进程接口（monitor:overview），不新增采集；每一项都能一键定位或确认。 */
function openWorkbench() {
  const renderer = TopoApp.core.renderer;
  if (!(window.topoMonitor && window.topoMonitor.overview)) { toast('运维工作台需要桌面版（Electron）环境'); return; }
  const ov = document.createElement('div');
  ov.className = 'overlay';
  ov.innerHTML =
    '<div class="modal wb-dialog" role="dialog" style="width:1060px;height:86vh;display:flex;flex-direction:column">' +
      '<h3>运维工作台（今日待办）</h3>' +
      '<div class="m-sub">把离线、告警、链路中断、未确认事件、证书/维保到期与备份异常聚到一屏。点击条目可直接定位设备或确认事件；数据取自本机，不联网。</div>' +
      '<div id="wbCards" class="wb-cards"></div>' +
      '<div class="cs-bar">' +
        '<select id="wbFilter"><option value="all">全部待办</option><option value="urgent">仅紧急 / 严重</option><option value="offline">设备离线</option><option value="alert">告警中</option><option value="link">链路中断 / 无法判定</option><option value="ack">未确认事件</option><option value="expire">证书 / 维保到期</option><option value="backup">备份异常</option></select>' +
        '<span id="wbInfo" class="m-sub" style="margin:0;flex:1"></span>' +
        '<button type="button" class="tb" id="wbRefresh">刷新</button>' +
      '</div>' +
      '<div id="wbBody" class="cs-body"><div class="bk-empty">加载中…</div></div>' +
      '<div class="m-actions"><span class="m-sub" style="margin:0;flex:1">口径：维保到期取自设备自定义字段；备份超过 7 天未更新视为陈旧；证书剩余天数取自 HTTPS 探测。</span><button type="button" class="tb" data-act="close">关闭</button></div>' +
    '</div>';
  $('#modalRoot').appendChild(ov);
  ov.tabIndex = -1; ov.focus();
  const close = () => { clearInterval(timer); ov.remove(); };
  ov.addEventListener('pointerdown', (e) => { if (e.target === ov) close(); });
  ov.addEventListener('keydown', (e) => { if (e.key === 'Escape') { e.stopPropagation(); close(); } });
  ov.querySelector('[data-act=close]').onclick = close;
  const cardsEl = ov.querySelector('#wbCards'), bodyEl = ov.querySelector('#wbBody');
  const infoEl = ov.querySelector('#wbInfo'), filterEl = ov.querySelector('#wbFilter');
  let items = [], filter = 'all';
  const SEV = { emergency: 0, critical: 1, warning: 2, info: 3 };
  const SEV_NAME = ['紧急', '严重', '警告', '提示'];
  const catLabel = { offline: '离线', alert: '告警', link: '链路', event: '事件', cert: '证书', warranty: '维保', backup: '备份' };
  const EVENT_CN = {
    offline: '设备离线', recovery: '设备恢复', alert: '关键字告警', 'alert-clear': '告警解除',
    backup: '配置备份', 'backup-change': '配置有变化', 'backup-error': '备份失败', compliance: '合规违规',
    'if-down': '接口离线', 'if-up': '接口恢复', 'if-error': '接口错包', 'if-error-clear': '错包恢复', reboot: '设备重启',
    metric: '指标告警', 'metric-clear': '指标恢复', 'http-fail': 'HTTP 失败', 'http-ok': 'HTTP 恢复', cert: '证书告警', 'cert-clear': '证书恢复',
    trap: 'SNMP Trap', 'syslog-alert': 'Syslog 告警', deploy: '配置下发', 'deploy-error': '下发失败', proto: '三层邻居', 'proto-clear': '三层邻居恢复',
    'link-down': '链路中断', 'link-up': '链路恢复'
  };

  const nodeOf = (deviceId) => state.nodes.find(n => n.id === deviceId) || null;
  const parseDate = (s) => {
    const parts = String(s == null ? '' : s).trim().split(/[-/.]/);
    if (parts.length !== 3) return NaN;
    const y = Number(parts[0]), m = Number(parts[1]), d = Number(parts[2]);
    if (!(y >= 1900 && y <= 2200 && m >= 1 && m <= 12 && d >= 1 && d <= 31)) return NaN;
    const t = new Date(y, m - 1, d).getTime();
    return Number.isFinite(t) ? t : NaN;
  };
  const daysLeft = (ts) => {
    const today = new Date();
    const t0 = new Date(today.getFullYear(), today.getMonth(), today.getDate()).getTime();
    return Math.round((ts - t0) / 86400000);
  };

  let wbSeq = 0; // 竞态防护：定时刷新与手动刷新/确认后重载并发时，只采纳最新一次结果
  const collect = async () => {
    const my = ++wbSeq;
    let ov2 = null;
    try { ov2 = await window.topoMonitor.overview(); } catch (e) { ov2 = null; }
    if (my !== wbSeq) return; // 已有更新的采集：丢弃本次过期快照
    if (!ov2 || !ov2.ok) { bodyEl.innerHTML = '<div class="bk-empty">加载失败：' + U.escHtml((ov2 && ov2.error) || '主进程无响应') + '</div>'; return; }
    const jobs = Array.isArray(ov2.jobs) ? ov2.jobs : [];
    const links = Array.isArray(ov2.links) ? ov2.links : [];
    const events = Array.isArray(ov2.events) ? ov2.events : [];
    const backups = Array.isArray(ov2.backups) ? ov2.backups : [];
    const out = [];
    const offlineKeys = new Set(), alertKeys = new Set(), downKeys = new Set();
    const now = Date.now();

    // 1. 离线 / 告警（同一台设备离线时不再重复报「告警中」）
    for (const j of jobs) {
      const nm = j.name || j.deviceId || j.host;
      if (j.probeOk === false) {
        offlineKeys.add(j.key);
        out.push({ cat: 'offline', sev: 0, title: nm + ' 离线', sub: (j.host || '') + ' · 探测失败' + (j.probeFailSince ? '，自 ' + U.fmtDateTime(new Date(j.probeFailSince)) + ' 起' : ''), ts: j.probeFailSince || now, act: { kind: 'node', deviceId: j.deviceId } });
      }
      if (j.alert) {
        alertKeys.add(j.key);
        if (j.probeOk !== false) out.push({ cat: 'alert', sev: 1, title: nm + ' 告警中', sub: (j.host || '') + ' · 命中关键字：' + String(j.alert).slice(0, 120), ts: now, act: { kind: 'node', deviceId: j.deviceId } });
      }
    }

    // 2. 链路监测：中断优先；未知（无法判定）单独提示，不冒充中断
    for (const l of links) {
      if (l.state === 'down') {
        downKeys.add(l.key);
        const broken = l.brokenFrom || l.brokenTarget
          ? '断点：' + (l.brokenFrom || '?') + ' → ' + (l.brokenTarget || '?')
          : (l.lastError || '探测中断');
        out.push({ cat: 'link', sev: 1, title: '链路中断：' + (l.name || l.key), sub: broken, ts: l.lastProbeAt || now, act: { kind: 'link', key: l.key } });
      } else if (l.state === 'unknown' && l.baselined && l.lastError) {
        out.push({ cat: 'link', sev: 2, title: '链路无法判定：' + (l.name || l.key), sub: l.lastError, ts: l.lastProbeAt || now, act: { kind: 'link', key: l.key } });
      }
    }

    // 3. 未确认事件（已由离线/告警/链路条目表达的跳过，避免同一件事重复出现）
    for (const e of events) {
      if (!e || e.ackAt) continue;
      if (e.type === 'offline' && offlineKeys.has(e.key)) continue;
      if (e.type === 'alert' && alertKeys.has(e.key)) continue;
      if (e.type === 'link-down' && downKeys.has(e.key)) continue;
      if (e.type === 'link-up') continue;
      out.push({
        cat: 'event', sev: SEV[e.level] == null ? 2 : SEV[e.level],
        title: (e.name || e.deviceId || e.host || '设备') + ' · ' + (EVENT_CN[e.type] || e.type || '事件'),
        sub: String(e.detail || '').slice(0, 160), ts: e.ts, ackTs: e.ts,
        act: { kind: 'event', ts: e.ts, deviceId: e.deviceId }
      });
    }

    // 4. 证书 / 维保到期
    for (const j of jobs) {
      if (j.certDays == null) continue;
      const d = Number(j.certDays);
      if (!Number.isFinite(d) || d > 30) continue;
      out.push({ cat: 'cert', sev: d <= 7 ? 1 : 2, title: (j.name || j.deviceId) + ' 证书即将到期', sub: (j.host || '') + ' · 剩余 ' + d + ' 天', ts: now, act: { kind: 'node', deviceId: j.deviceId } });
    }
    const fields = (typeof U.deviceFields === 'function') ? U.deviceFields() : [];
    const wf = fields.find(f => f.key === 'warranty') || fields.find(f => String(f.label || '').indexOf('维保') >= 0);
    if (wf) {
      const wlist = [];
      for (const n of state.nodes) {
        const raw = U.getNodeField(n, wf.key);
        if (!raw) continue;
        const ts = parseDate(raw);
        if (!Number.isFinite(ts)) continue;
        const d = daysLeft(ts);
        if (d > 60) continue;
        wlist.push({ n, ts, d });
      }
      wlist.sort((a, b) => a.d - b.d);
      for (const w of wlist.slice(0, 50)) {
        out.push({ cat: 'warranty', sev: w.d < 0 ? 1 : (w.d <= 30 ? 2 : 3), title: w.n.name + ' 维保' + (w.d < 0 ? '已过期' : '即将到期'), sub: '到期 ' + U.fmtDateTime(new Date(w.ts)).slice(0, 10) + ' · ' + (w.d < 0 ? '已过期 ' + (-w.d) + ' 天' : '还有 ' + w.d + ' 天'), ts: w.ts, act: { kind: 'nodeid', id: w.n.id } });
      }
    }

    // 5. 备份：失败优先，其次尚未产生 / 超过 7 天未更新（按管理地址匹配，兼容目录名清洗）
    const backupByHost = new Map();
    for (const b of backups) if (b && b.host) backupByHost.set(b.host, b);
    const seenHost = new Set();
    for (const j of jobs) {
      if (!j.backupEnabled || !j.host || seenHost.has(j.host)) continue;
      seenHost.add(j.host);
      const nm = j.name || j.deviceId || j.host;
      if (j.backup && j.backup.error) {
        out.push({ cat: 'backup', sev: 2, title: nm + ' 配置备份失败', sub: String(j.backup.error).slice(0, 160), ts: (j.backup && j.backup.at) || now, act: { kind: 'backup', device: nm } });
        continue;
      }
      const b = backupByHost.get(j.host);
      if (!b || !b.lastAt) {
        out.push({ cat: 'backup', sev: 2, title: nm + ' 尚未产生配置备份', sub: (j.host || '') + ' · 已开启自动备份，但备份库里还没有记录', ts: now, act: { kind: 'backup', device: nm } });
      } else if (now - b.lastAt > 7 * 86400000) {
        out.push({ cat: 'backup', sev: 2, title: nm + ' 配置备份已陈旧', sub: '最近一份 ' + U.fmtDateTime(new Date(b.lastAt)) + '（超过 7 天）', ts: b.lastAt, act: { kind: 'backup', device: nm } });
      }
    }

    items = out.sort((a, b) => (a.sev - b.sev) || (b.ts - a.ts));
    render(ov2);
  };

  const card = (label, n, cls, act) => '<div class="wb-card ' + (cls || '') + '" data-act="' + (act || '') + '"><b>' + n + '</b><span>' + label + '</span></div>';

  const render = (ov2) => {
    const counts = { offline: 0, alert: 0, link: 0, event: 0, cert: 0, warranty: 0, backup: 0 };
    for (const it of items) counts[it.cat] = (counts[it.cat] || 0) + 1;
    cardsEl.innerHTML = card('设备离线', counts.offline, counts.offline ? 'bad' : '', 'offline') +
      card('告警中', counts.alert, counts.alert ? 'warn' : '', 'alert') +
      card('链路中断', counts.link, counts.link ? 'bad' : '', 'link') +
      card('未确认事件', counts.event, counts.event ? 'warn' : '', 'event') +
      card('30 天内到期', counts.cert + counts.warranty, (counts.cert + counts.warranty) ? 'warn' : '', 'expire') +
      card('备份异常', counts.backup, counts.backup ? 'warn' : '', 'backup');
    cardsEl.querySelectorAll('.wb-card').forEach(el => { el.onclick = () => { filter = el.dataset.act; filterEl.value = filter; applyFilter(ov2); }; });
    const unacked = (ov2 && ov2.unacked) || 0;
    infoEl.textContent = '共 ' + items.length + ' 项待办；未确认事件 ' + unacked + ' 条；监控任务 ' + ((ov2 && ov2.jobs) ? ov2.jobs.length : 0) + ' 个。' + (items.length ? '' : '当前没有需要处理的事项。');
    applyFilter(ov2);
  };

  const applyFilter = (ov2) => {
    let list = items;
    if (filter === 'urgent') list = items.filter(i => i.sev <= 1);
    else if (filter === 'ops') list = items.filter(i => i.cat === 'offline' || i.cat === 'alert' || i.cat === 'link');
    else if (filter === 'expire') list = items.filter(i => i.cat === 'cert' || i.cat === 'warranty');
    else if (filter === 'backup') list = items.filter(i => i.cat === 'backup');
    else if (filter === 'ack') list = items.filter(i => i.cat === 'event');
    else if (catLabel[filter]) list = items.filter(i => i.cat === filter);
    if (!list.length) {
      bodyEl.innerHTML = '<div class="bk-empty">' + (items.length ? '该分类下没有待办。' : '当前没有需要处理的事项：设备在线、链路正常、没有未确认事件。') + '</div>';
      return;
    }
    bodyEl.innerHTML = list.map((it, i) => {
      const btn = it.ackTs ? '<button type="button" class="tb wb-ack" data-i="' + i + '">确认</button>' : '<button type="button" class="tb wb-go" data-i="' + i + '">' + (it.act.kind === 'event' ? '查看' : '定位') + '</button>';
      return '<div class="wb-item wb-sev' + it.sev + '" data-i="' + i + '">' +
        '<span class="wb-flag">' + SEV_NAME[it.sev] + '</span>' +
        '<div class="wb-main"><b>' + U.escHtml(it.title) + '</b><div class="wb-sub">' + U.escHtml(it.sub) + '</div></div>' +
        '<span class="wb-time">' + U.escHtml(U.fmtDateTime(new Date(it.ts))) + '</span>' + btn + '</div>';
    }).join('');
    bodyEl.querySelectorAll('.wb-go').forEach(btn => { btn.onclick = (e) => { e.stopPropagation(); runAct(list[Number(btn.dataset.i)]); }; });
    bodyEl.querySelectorAll('.wb-ack').forEach(btn => { btn.onclick = (e) => { e.stopPropagation(); ack(list[Number(btn.dataset.i)]); }; });
    bodyEl.querySelectorAll('.wb-item').forEach(el => { el.onclick = () => runAct(list[Number(el.dataset.i)]); });
  };

  const locateNodeId = (id, extra) => {
    const n = state.nodes.find(x => x.id === id);
    close();
    if (!n) { toast('该设备不在当前拓扑中（可能已删除或换页）'); return; }
    state.sel = { kind: 'node', id };
    try { renderer.update(); } catch (e) { /* ignore */ }
    focusNodeIds([id]);
    if (extra === 'monitor') openMonitorConfig(id);
  };

  const runAct = (it) => {
    if (!it || !it.act) return;
    const a = it.act;
    if (a.kind === 'nodeid') { locateNodeId(a.id); return; }
    if (a.kind === 'node') { const n = nodeOf(a.deviceId); if (n) locateNodeId(n.id, a.extra); else { close(); toast('该设备不在当前拓扑中'); } return; }
    if (a.kind === 'event') { ack(it); return; }
    if (a.kind === 'link') { close(); openLinkMonitor(); return; }
    if (a.kind === 'backup') { close(); openConfigBackups(a.device || ''); return; }
  };

  const ack = async (it) => {
    if (!it || !it.ackTs) return;
    let r = null;
    try { r = await window.topoMonitor.eventAck({ ts: it.ackTs }); } catch (e) { r = null; }
    if (r && r.ok) { toast('已确认该事件'); await collect(); }
    else toast('确认失败：' + ((r && r.error) || '事件可能已被时间线淘汰'));
  };

  filterEl.onchange = () => { filter = filterEl.value; applyFilter(); };
  ov.querySelector('#wbRefresh').onclick = () => { bodyEl.innerHTML = '<div class="bk-empty">刷新中…</div>'; collect(); };
  const timer = setInterval(() => { if (!document.body.contains(ov)) { clearInterval(timer); return; } collect(); }, 60000);
  collect();
}

TopoApp.features.reportOps = { openInspectionReport, openWorkbench };
Object.assign(TopoApp.fns, TopoApp.features.reportOps);
})();
