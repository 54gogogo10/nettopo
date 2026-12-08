// @ts-check
/* ============================================================
 * NetTopo app-reports.js —— SLA / 巡检报告 / 工作台 / 规划核对 / 端口台账 / 取证 / 容量
 * 阶段 2 从 app.js 抽出；依赖 app-core.js 的共享状态与晚绑定桥。
 * ============================================================ */
(function () {
'use strict';
const { U, $, T, state } = TopoApp.core;
// 仍留在 app.js 的公共函数：晚绑定，调用时再解析（见 app-core.js 的 late 代理）
const { toast, confirmBox, autoEvidenceEnabled, setAutoEvidence, focusNodeIds, monitorCredOf,
        normalizeMonitorHosts, openConfigBackups, openLinkMonitor, openMonitorConfig } = TopoApp.late;

/* ================= 可用性报表（SLA） =================
 * 把监控在线探测的采样按区间汇总成可交付的可用率报表：可用率 / 中断次数 / 累计中断 / MTTR /
 * 最长单次中断。10 分钟明细桶保留 7 天（中断明细靠它切分），按天汇总保留 400 天（长期可用率口径），
 * 区间超出明细覆盖时如实降级并在界面上标注——验收材料里最忌讳看起来精确的假数字。 */
function slaFmtPct(v, down) {
  if (v == null || !isFinite(v)) return '—';
  // 有中断样本时不显示 100%：99.996% 四舍五入成 100% 会让验收材料看不出曾中断（向下取整到 2 位）
  if (v >= 99.995) return down > 0 ? (Math.floor(v * 100) / 100).toFixed(2) + '%' : '100%';
  return v.toFixed(v >= 99 ? 2 : 1) + '%';
}
function slaFmtDur(ms) {
  if (ms == null || !isFinite(ms)) return '—';
  const s = Math.round(ms / 1000);
  if (s < 60) return s + ' 秒';
  const m = Math.floor(s / 60), rs = s % 60;
  if (m < 60) return m + ' 分' + (rs ? ' ' + rs + ' 秒' : '');
  const h = Math.floor(m / 60), rm = m % 60;
  if (h < 24) return h + ' 时' + (rm ? ' ' + rm + ' 分' : '');
  return Math.floor(h / 24) + ' 天' + (h % 24 ? ' ' + (h % 24) + ' 时' : '');
}
function slaRowsForExport(rep) {
  const head = ['设备', '管理地址', '可用率(%)', '在线采样', '离线采样', '中断次数', '累计中断', '平均恢复(MTTR)', '最长单次中断', '采样覆盖(%)', '数据来源'];
  const src = { detail: '10 分钟明细', 'detail-partial': '明细分段（未覆盖全区间）', daily: '按天汇总', none: '无采样' };
  const rows = [head];
  for (const r of rep.rows) {
    rows.push([
      r.name, r.host,
      r.uptimePct == null ? '' : Number(r.uptimePct.toFixed(3)),
      r.up, r.down,
      r.outages == null ? '（无明细）' : (r.outagePartial ? r.outages + '（仅部分区间）' : r.outages),
      r.downtimeMs == null ? '（无明细）' : slaFmtDur(r.downtimeMs),
      r.mttrMs == null ? '—' : slaFmtDur(r.mttrMs),
      r.longestMs == null ? '—' : slaFmtDur(r.longestMs),
      Number((r.coveragePct || 0).toFixed(1)),
      (src[r.source] || r.source) + (r.outagePartial && r.source === 'daily' ? ' + 中断明细分段' : '')
    ]);
  }
  rows.push(['合计', rep.summary.devices + ' 台', rep.summary.uptimePct == null ? '' : Number(rep.summary.uptimePct.toFixed(3)),
    rep.summary.up, rep.summary.down, rep.summary.outages, slaFmtDur(rep.summary.downtimeMs), '', '', '', '']);
  return rows;
}
/** 自包含、可直接打印为 PDF 的 HTML 报表（不引外网资源，符合项目 CSP 口径） */
function buildSlaHtml(rep, meta) {
  const esc = U.escHtml;
  const body = rep.rows.map(r => `<tr${r.meetsSla === false ? ' class="bad"' : ''}>
    <td>${esc(r.name)}</td><td>${esc(r.host)}</td>
    <td class="num"><b>${slaFmtPct(r.uptimePct, r.down)}</b></td>
    <td class="num">${r.up}</td><td class="num">${r.down}</td>
    <td class="num">${r.outages == null ? '（无明细）' : (r.outagePartial ? r.outages + ' *' : r.outages)}</td>
    <td class="num">${r.downtimeMs == null ? '（无明细）' : slaFmtDur(r.downtimeMs)}</td>
    <td class="num">${r.mttrMs == null ? '—' : slaFmtDur(r.mttrMs)}</td>
    <td class="num">${r.longestMs == null ? '—' : slaFmtDur(r.longestMs)}</td>
    <td class="num">${(r.coveragePct || 0).toFixed(1)}%</td></tr>`).join('');
  return `<!DOCTYPE html>
<html lang="zh-CN"><head><meta charset="utf-8"/><title>可用性（SLA）报表 ${esc(meta.rangeText)}</title>
<style>
 body{font:13px/1.6 "Microsoft YaHei",system-ui,sans-serif;color:#111;margin:28px}
 h1{font-size:19px;margin:0 0 4px} .meta{color:#555;font-size:12px;margin-bottom:14px}
 table{border-collapse:collapse;width:100%;font-size:12px}
 th,td{border:1px solid #bbb;padding:5px 7px;text-align:left} th{background:#f2f4f7}
 td.num{text-align:right;font-variant-numeric:tabular-nums}
 tr.bad td{background:#fff3f3} tr.bad td:nth-child(3){color:#c00;font-weight:600}
 tfoot td{background:#fafafa;font-weight:600}
 .note{color:#666;font-size:11.5px;margin-top:12px;line-height:1.7}
</style></head><body>
<h1>网络可用性（SLA）报表</h1>
<div class="meta">统计区间：${esc(meta.rangeText)}（${esc(meta.fromText)} ~ ${esc(meta.toText)}）　目标线：${meta.minUptime}%　生成时间：${esc(meta.genText)}　工具：${esc(meta.appVersion)}</div>
<table><thead><tr><th>设备</th><th>管理地址</th><th>可用率</th><th>在线采样</th><th>离线采样</th><th>中断次数</th><th>累计中断</th><th>平均恢复</th><th>最长中断</th><th>采样覆盖</th></tr></thead>
<tbody>${body || '<tr><td colspan="10">区间内没有采样数据</td></tr>'}</tbody>
<tfoot><tr><td>合计</td><td>${rep.summary.devices} 台（有采样 ${rep.summary.sampled} 台）</td><td class="num">${slaFmtPct(rep.summary.uptimePct, rep.summary.down)}</td><td class="num">${rep.summary.up}</td><td class="num">${rep.summary.down}</td><td class="num">${rep.summary.outages}</td><td class="num">${slaFmtDur(rep.summary.downtimeMs)}</td><td colspan="3"></td></tr></tfoot></table>
<div class="note">口径说明：可用率 = 在线采样桶 ÷ 有效采样桶（按 10 分钟桶计数，非秒级探针统计）；中断时长 = 连续离线桶数 × 桶宽，最后一次中断按「至今」截断；同一桶内先失败后恢复只记该桶最后一次结果（桶内闪断不可见，这是探针采样粒度的固有限制）。${rep.summary.detailLimited ? '<br><b>注意：</b>本区间超出 10 分钟明细保留范围，可用率来自按天汇总。' : ''}${rep.summary.outageLimited ? '<br><b>注意：</b>标 * 的中断明细仅覆盖 10 分钟明细保留期内的部分（约近 ' + rep.detailKeepDays + ' 天），不等同于整段区间。' : ''}</div>
</body></html>`;
}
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

async function openSlaReport() {
  if (!(window.topoMonitor && window.topoMonitor.sla)) { toast('可用性报表需要桌面版（Electron）环境'); return; }
  const root = $('#modalRoot');
  const ov = document.createElement('div');
  ov.className = 'overlay';
  ov.innerHTML = `
    <div class="modal" role="dialog" style="width:1080px;height:84vh;display:flex;flex-direction:column">
      <h3>可用性报表（SLA）</h3>
      <div class="m-sub">监控在线探测每次结果都按 10 分钟落桶（明细保留 7 天，按天汇总保留 400 天）。这里按区间汇总成可交付的可用率报表：可用率 / 中断次数 / 累计中断 / 平均恢复（MTTR）/ 最长单次中断。</div>
      <div class="frow" style="display:flex;gap:10px;align-items:flex-end;flex-wrap:wrap">
        <div class="frow" style="margin:0"><label>统计区间</label>
          <select id="slaRange">
            <option value="last7" selected>近 7 天</option>
            <option value="last30">近 30 天</option>
            <option value="thisMonth">本月（至今）</option>
            <option value="lastMonth">上月</option>
            <option value="custom">自定义…</option>
          </select>
        </div>
        <div class="frow" style="margin:0" id="slaFromWrap" hidden><label>起（含）</label><input id="slaFrom" type="date"/></div>
        <div class="frow" style="margin:0" id="slaToWrap" hidden><label>止（含）</label><input id="slaTo" type="date"/></div>
        <div class="frow" style="margin:0"><label>目标线 %</label><input id="slaMin" type="number" step="0.01" min="0" max="100" value="99.9" style="width:90px"/></div>
        <button type="button" class="tb primary" id="slaGo"><i class="ic" data-ic="pulse"></i>统计</button>
        <span id="slaHint" class="m-sub" style="margin:0;flex:1"></span>
      </div>
      <div id="slaBody" style="flex:1;overflow:auto;border-top:1px solid var(--border);padding-top:8px"><div class="bk-empty">选好区间后点「统计」。</div></div>
      <div class="m-actions">
        <button type="button" class="tb" id="slaCsv" disabled>导出 CSV</button>
        <button type="button" class="tb" id="slaXlsx" disabled>导出 Excel</button>
        <button type="button" class="tb" id="slaHtml" disabled title="自包含、可直接打印为 PDF 的 HTML 报表（发给同事/附在验收材料里）">导出报表 HTML</button>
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
  const bodyEl = ov.querySelector('#slaBody'), hintEl = ov.querySelector('#slaHint');
  const rangeEl = ov.querySelector('#slaRange'), minEl = ov.querySelector('#slaMin');
  const fromWrap = ov.querySelector('#slaFromWrap'), toWrap = ov.querySelector('#slaToWrap');
  const csvBtn = ov.querySelector('#slaCsv'), xlsxBtn = ov.querySelector('#slaXlsx'), htmlBtn = ov.querySelector('#slaHtml');
  let last = null;
  const setDisabled = (v) => { csvBtn.disabled = v; xlsxBtn.disabled = v; htmlBtn.disabled = v; };
  rangeEl.onchange = () => {
    const custom = rangeEl.value === 'custom';
    fromWrap.hidden = !custom; toWrap.hidden = !custom;
    if (custom) {
      const t = new Date();
      const iso = (d) => d.getFullYear() + '-' + String(d.getMonth() + 1).padStart(2, '0') + '-' + String(d.getDate()).padStart(2, '0');
      if (!ov.querySelector('#slaTo').value) ov.querySelector('#slaTo').value = iso(t);
      if (!ov.querySelector('#slaFrom').value) ov.querySelector('#slaFrom').value = iso(new Date(t.getTime() - 6 * 86400000));
    }
  };
  const dayStart = (s) => { const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(String(s || '')); return m ? new Date(Number(m[1]), Number(m[2]) - 1, Number(m[3])).getTime() : NaN; };
  let slaSeq = 0; // 竞态防护：切换区间/连点统计时，只采纳最后一次查询的结果
  const load = async () => {
    const my = ++slaSeq;
    const p = { range: rangeEl.value, minUptime: Number(minEl.value) || 99.9 };
    if (rangeEl.value === 'custom') {
      const f = dayStart(ov.querySelector('#slaFrom').value), t = dayStart(ov.querySelector('#slaTo').value);
      if (!isFinite(f) || !isFinite(t)) { toast('请填写自定义区间的起止日期'); return; }
      p.from = f; p.to = t + 86400000;   // 「止」当天含在内
    }
    setDisabled(true);
    bodyEl.innerHTML = '<div class="bk-empty">统计中…</div>';
    let rep = null;
    try { rep = await window.topoMonitor.sla(p); } catch (e) { rep = null; }
    if (my !== slaSeq) return; // 过期响应：界面上已是新区间
    if (!rep || !rep.ok) { bodyEl.innerHTML = '<div class="ipam-conflict">统计失败：' + U.escHtml((rep && rep.error) || '未知错误') + '</div>'; return; }
    last = rep;
    if (!rep.rows.length || !rep.summary.total) {
      bodyEl.innerHTML = '<div class="bk-empty">该区间没有在线探测采样：设备需开启「在线探测」并运行一段时间后才有数据。</div>';
      hintEl.textContent = rep.label + '：无采样';
      return;
    }
    const fdate = (ts) => { const d = new Date(ts); return d.getFullYear() + '-' + String(d.getMonth() + 1).padStart(2, '0') + '-' + String(d.getDate()).padStart(2, '0') + ' ' + String(d.getHours()).padStart(2, '0') + ':' + String(d.getMinutes()).padStart(2, '0'); };
    const rows = rep.rows.map(r => `<tr${r.meetsSla === false ? ' style="background:rgba(220,38,38,.08)"' : ''}>
      <td>${U.escHtml(r.name)}</td><td>${U.escHtml(r.host || '—')}</td>
      <td><b${r.meetsSla === false ? ' style="color:var(--danger)"' : ''}>${slaFmtPct(r.uptimePct, r.down)}</b></td>
      <td style="text-align:right">${r.up}</td><td style="text-align:right">${r.down}</td>
      <td style="text-align:right">${r.outages == null ? '<span style="opacity:.6">无明细</span>' : (r.outagePartial ? r.outages + ' <span style="opacity:.6" title="中断明细仅覆盖 10 分钟明细保留期内的部分">*</span>' : r.outages)}</td>
      <td style="text-align:right">${r.downtimeMs == null ? '<span style="opacity:.6">无明细</span>' : slaFmtDur(r.downtimeMs)}</td>
      <td style="text-align:right">${r.mttrMs == null ? '—' : slaFmtDur(r.mttrMs)}</td>
      <td style="text-align:right">${r.longestMs == null ? '—' : slaFmtDur(r.longestMs)}</td>
      <td style="text-align:right">${(r.coveragePct || 0).toFixed(1)}%</td></tr>`).join('');
    bodyEl.innerHTML = `<table class="nb-table"><tr><th>设备</th><th>管理地址</th><th>可用率</th><th>在线采样</th><th>离线采样</th><th>中断次数</th><th>累计中断</th><th>平均恢复</th><th>最长中断</th><th>采样覆盖</th></tr>${rows}
      <tr style="font-weight:600"><td>合计</td><td>${rep.summary.devices} 台（有采样 ${rep.summary.sampled} 台）</td><td>${slaFmtPct(rep.summary.uptimePct, rep.summary.down)}</td>
      <td style="text-align:right">${rep.summary.up}</td><td style="text-align:right">${rep.summary.down}</td><td style="text-align:right">${rep.summary.outages}</td>
      <td style="text-align:right">${slaFmtDur(rep.summary.downtimeMs)}</td><td colspan="3"></td></tr></table>
      <div class="m-sub" style="margin-top:8px">区间 ${U.escHtml(fdate(rep.range.from))} ~ ${U.escHtml(fdate(rep.range.to))}；低于目标线 ${rep.summary.minUptime}% 的共 <b>${rep.summary.below}</b> 台。
      ${rep.summary.detailLimited ? '<br><b style="color:#f59e0b">本区间超出 10 分钟明细保留范围（' + rep.detailKeepDays + ' 天）：可用率取自按天汇总（保留 ' + rep.dailyKeepDays + ' 天）。</b>' : ''}
      ${rep.summary.outageLimited && !rep.summary.detailLimited ? '<br>标 <b>*</b> 的中断明细仅覆盖 10 分钟明细保留期（近 ' + rep.detailKeepDays + ' 天）内的部分，不等同于整段区间。' : ''}
      ${rep.summary.detailLimited && rep.summary.outageLimited ? '<br>中断次数 / MTTR / 最长中断只覆盖 10 分钟明细保留期（近 ' + rep.detailKeepDays + ' 天）内的部分，标 <b>*</b> 者尤其注意。' : ''}
      <br>口径：按 ' + Math.round(rep.bucketMs / 60000) + ' 分钟采样桶计（非秒级探针统计）；中断时长 = 连续离线桶数 × 桶宽，最后一次按「至今」截断；桶内闪断不可见。</div>`;
    hintEl.textContent = rep.label + '：' + rep.summaryText + '（' + rep.summary.sampled + ' 台有采样）';
    setDisabled(false);
  };
  ov.querySelector('#slaGo').onclick = load;
  const metaOf = () => {
    const d = new Date(last.range.from), t2 = new Date(last.range.to - 1);
    const f = (x) => x.getFullYear() + '-' + String(x.getMonth() + 1).padStart(2, '0') + '-' + String(x.getDate()).padStart(2, '0');
    return { rangeText: last.label, fromText: f(d), toText: f(t2), genText: U.fmtDateTime(new Date()), appVersion: U.APP_VERSION, minUptime: last.summary.minUptime };
  };
  csvBtn.onclick = () => { if (!last) return; U.download('可用性报表_' + U.fmtDate() + '.csv', new Blob([U.buildCSV(slaRowsForExport(last))], { type: 'text/csv;charset=utf-8' })); toast('已导出可用性报表 CSV'); };
  xlsxBtn.onclick = () => {
    if (!last) return;
    const rows = slaRowsForExport(last);
    if (!window.XLSX) { U.download('可用性报表_' + U.fmtDate() + '.csv', new Blob([U.buildCSV(rows)], { type: 'text/csv;charset=utf-8' })); toast('本机无 Excel 库，已回退导出 CSV'); return; }
    const ws = window.XLSX.utils.aoa_to_sheet(rows.map(r => r.map(U.sanitizeCell)));
    const wb = window.XLSX.utils.book_new();
    window.XLSX.utils.book_append_sheet(wb, ws, '可用性报表');
    const buf = window.XLSX.write(wb, { type: 'array', bookType: 'xlsx' });
    U.download('可用性报表_' + U.fmtDate() + '.xlsx', new Blob([buf], { type: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet' }));
    toast('已导出可用性报表 Excel');
  };
  htmlBtn.onclick = () => {
    if (!last) return;
    U.download('可用性报表_' + U.fmtDate() + '.html', new Blob([buildSlaHtml(last, metaOf())], { type: 'text/html;charset=utf-8' }));
    toast('已导出报表 HTML（浏览器打开后可直接打印为 PDF）');
  };
  rangeEl.dispatchEvent(new Event('change'));
  load();
}

TopoApp.features.reports = { slaFmtPct, slaFmtDur, slaRowsForExport, buildSlaHtml, openInspectionReport,
  openWorkbench, openPlanCheck, openPortLedger, openEvidenceCenter, openCapacityReport, openSlaReport };
Object.assign(TopoApp.fns, TopoApp.features.reports);
})();
