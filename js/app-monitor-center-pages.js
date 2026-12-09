// @ts-check
/* ============================================================
 * NetTopo app-monitor-center-pages.js —— 监控中心各页渲染与采样推送
 * 阶段 4 从原 app-monitor-core.js 保留：配置/单设备弹窗已拆到 app-monitor-config.js。
 * ============================================================ */
(function () {
'use strict';
const { U, $, state, lsGet } = TopoApp.core;
// 仍留在 app.js 的公共函数：晚绑定，调用时再解析（见 app-core.js 的 late 代理）
const { toast, confirmBox, openModal, refreshPanel, pushAlertTopology,
        aggregateMonitorState, aggregateMonitorText, deviceIdFromMonitorKey,
        alertLevelName, alertLevelRank, linkSegsHtml, linkStateText, linkStatusOf,
        linkTaskOf, linkTasks, syncLinkStatus, openConfigBackups, openMonitorLogs,
        allSheetNodes, bindCredPicker, credOptionsHtml, credPickerHtml, trustedFpOf,
        rememberTrustedFp, monitorCredOf, loadCreds, currentComplianceRules,
        openAiAnalysis, getCredCache } = TopoApp.late;
const { linkViewRefreshers, LINK_MODE_CN } = TopoApp.features.alerting;
const { monitorBridge } = TopoApp.features.monitorCfg;
  const evTypeLabel = {
    offline: '离线', recovery: '恢复', alert: '告警', 'alert-clear': '解除',
    backup: '备份', 'backup-change': '配置变化', 'backup-error': '备份失败', compliance: '合规',
    'if-down': '接口离线', 'if-up': '接口恢复', 'if-error': '接口错包', 'if-error-clear': '错包恢复', reboot: '设备重启',
    metric: '指标告警', 'metric-clear': '指标恢复', 'http-fail': 'HTTP 失败', 'http-ok': 'HTTP 恢复', cert: '证书告警', 'cert-clear': '证书恢复',
    trap: 'SNMP Trap', 'syslog-alert': 'Syslog 告警', deploy: '配置下发', 'deploy-error': '下发失败', proto: '三层邻居', 'proto-clear': '三层邻居恢复',
    'link-down': '链路中断', 'link-up': '链路恢复'
  };

/** 创建监控中心的页渲染器：共享弹窗节点、监控桥与「重载」回调 */
function createMonitorCenterPages(ctx) {
  const { ov, bridge, renderer, reload } = ctx;
  const buildDailySnapshot = async () => {
    const o = await bridge.overview();
    if (!o || !o.ok) throw new Error((o && o.error) || '获取监控数据失败');
    const jobs = o.jobs || [];
    const evs = o.events || [];
    const lines = [];
    const statOk = jobs.filter(j => !j.alert && j.probeOk !== false && j.state === 'monitoring').length;
    const off = jobs.filter(j => j.probeOk === false);
    const alerting = jobs.filter(j => !!j.alert);
    lines.push('【概览】巡检时间：' + U.fmtDateTime(new Date()));
    lines.push('监控任务 ' + jobs.length + ' 台：在线 ' + statOk + '，离线 ' + off.length + '，告警中 ' + alerting.length
      + '，配置备份覆盖 ' + jobs.filter(j => j.backupEnabled).length + ' 台，启用自动合规 ' + jobs.filter(j => j.compliance).length + ' 台。');
    lines.push('');
    lines.push('【设备明细】');
    if (!jobs.length) lines.push('（无监控任务）');
    for (const j of jobs) {
      const bits = [];
      bits.push(j.probeOk === false ? '离线' : (j.alert ? '告警中' : (j.state === 'monitoring' ? '在线' : (j.state || '未知'))));
      if (j.probeLatency != null) bits.push('探测时延 ' + j.probeLatency + 'ms');
      if (j.alert) bits.push('命中告警关键字「' + j.alert + '」');
      if (j.backupEnabled) {
        bits.push('最近备份 ' + (j.backup && j.backup.at ? U.fmtDateTime(new Date(j.backup.at)) : '无')
          + (j.backup && j.backup.error ? '（失败：' + j.backup.error + '）' : (j.backup && j.backup.changed ? '（有变化）' : '')));
      } else bits.push('未启用自动备份');
      if (j.compliance) bits.push('合规 ' + (j.compliance.total - j.compliance.failed) + '/' + j.compliance.total + ' 项通过');
      if (j.lastPerf && (j.lastPerf.cpu != null || j.lastPerf.mem != null)) {
        bits.push('CPU ' + (j.lastPerf.cpu == null ? '—' : j.lastPerf.cpu + '%') + ' / 内存 ' + (j.lastPerf.mem == null ? '—' : j.lastPerf.mem + '%'));
      }
      if (j.lastPerf && j.lastPerf.temp != null) bits.push('温度 ' + j.lastPerf.temp + '℃' + (j.lastPerf.fanMin != null ? ' / 风扇 ' + j.lastPerf.fanMin + ' RPM' : ''));
      // SSH 指标与 HTTP 探测 / 证书（服务器管理采集项）
      if (j.metrics && j.lastMetric) {
        const lm = j.lastMetric;
        if (Array.isArray(lm.disks) && lm.disks.length) {
          bits.push('磁盘 ' + lm.disks.map(d => (d.mount || '?') + ' ' + d.pct + '%').join('，'));
        }
        if (lm.mem != null) bits.push('内存(SSH) ' + lm.mem + '%');
        if (lm.load && lm.load.l1 != null) bits.push('负载 ' + lm.load.l1 + '/' + lm.load.l5 + '/' + lm.load.l15);
      }
      if (j.httpProbe) {
        bits.push('HTTP ' + (j.httpOk ? '正常' : '失败') + (j.certDays != null ? '，证书剩余 ' + j.certDays + ' 天' : ''));
      }
      lines.push('- ' + (j.name || j.deviceId || '?') + '（' + j.host + '）：' + bits.join('；'));
    }
    lines.push('');
    const byType = {};
    for (const e of evs) byType[e.type] = (byType[e.type] || 0) + 1;
    lines.push('【近期事件】共 ' + evs.length + ' 条，按类型：' + (Object.entries(byType).map(([t, n]) => (evTypeLabel[t] || t) + ' ' + n).join('、') || '无'));
    for (const e of evs.slice(0, 20)) {
      lines.push('- ' + U.fmtDateTime(new Date(e.ts)) + ' [' + (e.name || e.deviceId || '?') + '] ' + (evTypeLabel[e.type] || e.type || '事件') + '：' + (e.detail || ''));
    }
    lines.push('');
    lines.push('【近 7 天在线率】');
    try {
      const up = await bridge.uptime();
      const series = (up && up.ok && up.series) || {};
      const keys = Object.keys(series);
      if (!keys.length) { lines.push('-（暂无在线率采样数据）'); }
      else {
        const jobByKey = {};
        for (const j of jobs) jobByKey[j.key] = j;
        for (const key of keys) {
          const arr = series[key] || [];
          if (!arr.length) continue;
          const okPts = arr.filter(p => p[1] === 1).length;
          const j = jobByKey[key];
          lines.push('- ' + ((j && (j.name || j.host)) || key) + '：' + Math.round(okPts / arr.length * 100) + '%（' + arr.length + ' 个采样）');
        }
      }
    } catch (e) { lines.push('-（在线率数据不可用）'); }
    return lines.join('\n');
  };
  // 已信任主机指纹管理：列出 TOFU 信任库（host → SHA256 指纹），支持撤销
  if (bridge.trustList) {
    ov.querySelector('[data-act=trust]').onclick = async () => {
      let r = null;
      try { r = await bridge.trustList(); } catch (e) { r = null; }
      const items = (r && r.ok && Array.isArray(r.items)) ? r.items : [];
      const tRoot = $('#modalRoot');
      const tOv = document.createElement('div');
      tOv.className = 'overlay';
      tOv.innerHTML = `
        <div class="modal" role="dialog" style="width:640px">
          <h3>已信任的主机指纹</h3>
          <div class="m-sub">SSH 首次连接时自动信任并钉扎的主机指纹（TOFU）。设备更换硬件或重装系统导致指纹变化被拒连时，可在此撤销后重新连接确认。</div>
          <div class="lb-files" id="trustList" style="max-height:50vh;overflow:auto">${items.length ? '' : '<div class="lb-empty">暂无已信任的主机</div>'}</div>
          <div class="m-actions">
            <button type="button" class="tb" data-act="tclose">关闭</button>
          </div>
        </div>`;
      tRoot.appendChild(tOv);
      const tClose = () => tOv.remove();
      tOv.addEventListener('pointerdown', (e2) => { if (e2.target === tOv) tClose(); });
      tOv.addEventListener('keydown', (e2) => { if (e2.key === 'Escape') { e2.stopPropagation(); tClose(); } });
      tOv.querySelector('[data-act=tclose]').onclick = tClose;
      const listEl = tOv.querySelector('#trustList');
      if (items.length) {
        listEl.innerHTML = items.map(it => `
          <div class="lb-file" style="cursor:default">
            <span class="nm">${U.escHtml(it.host)}</span>
            <span class="sub" style="font:11px/1.4 Consolas,monospace;word-break:break-all;max-width:360px">${U.escHtml(it.fp || '')}</span>
            <button type="button" class="tb trust-del" data-host="${U.escHtml(it.host)}" title="撤销该主机的信任指纹">撤销</button>
          </div>`).join('');
        listEl.querySelectorAll('.trust-del').forEach(btn => {
          btn.onclick = async () => {
            const host = btn.dataset.host;
            btn.disabled = true;
            try {
              await bridge.trustRevoke(host);
              // 主进程信任库与渲染层指纹记忆是两份存储：撤销时必须一并清掉渲染层那份，
              // 否则旧指纹仍会作为 expectFp 把连接挡在客户端（用户会觉得「撤销没用」）
              let purged = 0;
              try { purged = U.purgeFingerprintKeys(host, localStorage).length; } catch (e) { purged = 0; }
              btn.closest('.lb-file').remove();
              if (!listEl.querySelector('.lb-file')) listEl.innerHTML = '<div class="lb-empty">暂无已信任的主机</div>';
              toast('已撤销 ' + host + ' 的信任，下次连接将重新确认指纹' + (purged ? '（同时清理 ' + purged + ' 条本机指纹记忆）' : ''));
            } catch (e) { toast('撤销失败'); btn.disabled = false; }
          };
        });
      }
    };
  }
  /** 近 7 天在线率（探测采样 10 分钟桶聚合；任一管理口在线即视为该设备在线） */
  function renderUptime() {
    if (!bridge.uptime) return;
    const upEl = ov.querySelector('#mcUptime');
    bridge.uptime().then((ur) => {
      if (!ur || !ur.ok || !ov.isConnected) return;
      const series = ur.series || {};
      const perDev = {}; // deviceId -> { bucketTs: 0|1 }
      for (const [key, arr] of Object.entries(series)) {
        const at = key.indexOf('@');
        const did = at > 0 ? key.slice(0, at) : key;
        const map = perDev[did] || (perDev[did] = {});
        for (const e of (Array.isArray(arr) ? arr : [])) {
          if (!Array.isArray(e) || !Number.isFinite(e[0])) continue;
          if (e[1]) map[e[0]] = 1;
          else if (map[e[0]] == null) map[e[0]] = 0;
        }
      }
      const day0 = (d) => { const x = new Date(d); x.setHours(0, 0, 0, 0); return x.getTime(); };
      const today = day0(Date.now());
      const rowsHtml = Object.entries(perDev).map(([did, map]) => {
        const node = state.nodes.find(n => n.id === did);
        const name = (node && node.name) || did;
        const cells = [];
        let okAll = 0, knownAll = 0;
        for (let i = 6; i >= 0; i--) {
          const dStart = today - i * 86400000;
          let ok = 0, known = 0;
          for (const [t, okv] of Object.entries(map)) {
            const tt = Number(t);
            if (tt >= dStart && tt < dStart + 86400000) { known++; if (okv) ok++; }
          }
          okAll += ok; knownAll += known;
          const pct = known ? Math.round(ok / known * 100) : null;
          const cls = pct == null ? 'nodata' : pct >= 99 ? 'good' : pct >= 90 ? 'warn' : 'bad';
          cells.push(`<span class="up-day ${cls}" title="${new Date(dStart).toLocaleDateString()}：${pct == null ? '无数据' : '在线率 ' + pct + '%'}">${pct == null ? '—' : pct + '%'}</span>`);
        }
        const allPct = knownAll ? Math.round(okAll / knownAll * 100) : null;
        return `<div class="up-row"><b class="up-dev" title="${U.escHtml(name)}">${U.escHtml(name)}</b><span class="up-days">${cells.join('')}</span><span class="up-all">${allPct == null ? '' : '合计 ' + allPct + '%'}</span></div>`;
      }).join('');
      upEl.innerHTML = '<div class="up-title">近 7 天在线率（探测采样，10 分钟粒度，悬停查看单日）</div>' +
        (rowsHtml || '<div class="up-empty">暂无探测数据：为监控地址勾选「在线探测」后自动累积</div>');
    }).catch(() => {});
  }

  /* ---------- 接口流量页（SNMP ifTable 采集：最新采样表 + 采样历史趋势线） ---------- */
  let curIfDev = null;                       // 当前查看的任务 key（deviceId@host）
  const ifCache = new Map();                 // key -> 采样历史数组
  // 直接复用 U.fmtBps / U.fmtSpeed（js/util.js，纯函数已单测）：旧实现在此处直除，
  // 标称 4.29Gbps 的哨兵值会显示成「4.294967295 G」
  const fmtBps = U.fmtBps, fmtSpeed = U.fmtSpeed;
  const spark = (vals, color) => {
    const w = 108, h = 20;
    const max = Math.max(1, ...vals.filter(v => v != null));
    const pts = vals.map((v, i) =>
      ((i / Math.max(1, vals.length - 1)) * w).toFixed(1) + ',' +
      (h - 1 - (v == null ? 0 : (v / max) * (h - 2))).toFixed(1)).join(' ');
    return '<svg class="mc-spark" width="' + w + '" height="' + h + '" viewBox="0 0 ' + w + ' ' + h + '"><polyline points="' + pts + '" fill="none" stroke="' + color + '" stroke-width="1.4"/></svg>';
  };
  function renderIfaces(jobs) {
    const el = ov.querySelector('#mcIfaces');
    if (!el) return;
    // 候选：勾选了「接口流量」的任务（按设备取第一个管理口）
    const cands = [];
    const seen = new Set();
    for (const j of jobs) {
      if (!j.ifTable || seen.has(j.deviceId)) continue;
      seen.add(j.deviceId);
      cands.push(j);
    }
    if (!cands.length) {
      el.innerHTML = '<div class="mc-empty">暂无接口流量采集：在「设备监控（静默采集）」弹窗勾选「接口流量」并填写 SNMP 团体字</div>';
      return;
    }
    if (!curIfDev || !cands.some(c => c.key === curIfDev)) curIfDev = cands[0].key;
    const cur = cands.find(c => c.key === curIfDev) || cands[0];
    const chips = cands.map(c =>
      '<span class="mc-ifdev' + (c.key === cur.key ? ' on' : '') + '" data-key="' + U.escHtml(c.key) + '" title="' + U.escHtml(c.host) + '">' + U.escHtml(c.name || c.deviceId) + '</span>').join('');
    const hist = ifCache.get(cur.key) || [];
    const last = hist[hist.length - 1];
    let rowsHtml = '';
    const hasErr = !!cur.ifErrors; // 任务开启了错包监控才显示错包列（否则整列都是「—」纯占位）
    if (!last || !last.ifs || !last.ifs.length) {
      rowsHtml = '<div class="mc-empty">正在等待第一次采样（SNMP 轮询约每 60 秒一次）…</div>';
    } else {
      // 只有 ≥2 次采样才有趋势可看：否则趋势列会白占最宽的 flex 并把接口名挤成「e...」
      const showSpark = hist.length >= 2;
      // 排序：down 接口置顶，其次错包非零（劣化链路最需要被看到），其余按当前收发流量降序
      const rows = last.ifs.map(s => {
        const series = hist.map(sm => {
          const f = (sm.ifs || []).find(x => x.i === s.i);
          return f || null;
        });
        return { s, series };
      }).sort((a, b) => {
        const ad = a.s.oper === 'down' ? 0 : 1, bd = b.s.oper === 'down' ? 0 : 1;
        if (ad !== bd) return ad - bd;
        const ae = ((a.s.eIn || 0) + (a.s.eOut || 0)) > 0 ? 0 : 1, be = ((b.s.eIn || 0) + (b.s.eOut || 0)) > 0 ? 0 : 1;
        if (ae !== be) return ae - be;
        const at = (a.s.out || 0) + (a.s.in || 0), bt = (b.s.out || 0) + (b.s.in || 0);
        return bt - at;
      });
      rowsHtml = rows.map(({ s, series }) => {
        const oper = s.oper === 'up'
          ? '<b class="t-ok">UP</b>'
          : (s.oper === 'down' ? '<b class="t-off">DOWN</b>' : '<span class="t-mut">其他</span>');
        const util = s.speed && s.out != null ? ' (' + Math.min(100, Math.round(s.out / s.speed * 100)) + '%)' : '';
        // 速率缺失（首采样尚无计数器差值）用弱化样式 + 悬停说明，别只丢一个「↓ —」让人猜
        const rate = (arrow, v) => '<span class="mc-if-rate' + (v == null ? ' mc-none' : '') + '"'
          + (v == null ? ' title="首次采样只建立计数器基线，收发速率需第二次采样后才有值"' : '') + '>'
          + arrow + ' ' + fmtBps(v) + '</span>';
        // 错包速率（个/秒）：非零标红置顶提示；两向都缺数据（设备不实现 ifErrors 列）弱化显示
        const errCell = (s.eIn == null && s.eOut == null)
          ? '<span class="mc-if-rate mc-none" title="设备未返回 ifInErrors/ifOutErrors（或首采样无差值）">— </span>'
          : '<span class="mc-if-rate' + ((s.eIn || 0) + (s.eOut || 0) > 0 ? ' t-off' : '') + '"'
            + ' title="错包速率（个/秒，入/出）：非零提示链路质量劣化（CRC 校验失败 / 光模块 / 线缆接触）">↓' + (s.eIn || 0) + ' ↑' + (s.eOut || 0) + '</span>';
        return '<div class="mc-if-row">'
          + '<span class="mc-if-nm" title="' + U.escHtml(s.n) + '">' + U.escHtml(s.n) + '</span>'
          + '<span class="mc-if-op">' + oper + '</span>'
          + rate('↓', s.in) + rate('↑', s.out)
          + (hasErr ? errCell : '')
          + '<span class="mc-if-spd" title="标称带宽（ifSpeed；≥4.29Gbps 链路按 ifHighSpeed 换算）">' + fmtSpeed(s.speed) + util + '</span>'
          + (showSpark ? '<span class="mc-if-spark">' + spark(series.map(f => f && f.in), '#0ea5e9') + spark(series.map(f => f && f.out), '#f59e0b') + '</span>' : '')
          + '</div>';
      }).join('');
      rowsHtml = '<div class="mc-if-head"><span>接口</span><span>状态</span><span>入流量</span><span>出流量</span>' + (hasErr ? '<span>错包/秒</span>' : '') + '<span>带宽</span>'
        + (showSpark ? '<span>近 ' + hist.length + ' 次采样</span>' : '') + '</div>' + rowsHtml;
    }
    el.innerHTML = '<div class="mc-if-devs">' + chips + '</div>'
      + '<div class="mc-if-sub">主机 ' + U.escHtml(cur.host) + ' · 采样间隔约 60 秒 · ↓入 ↑出（设备视角），接口 DOWN 记入事件时间线'
      + (hasErr ? ' · 错包列为入/出方向速率（个/秒），非零接口置顶标红' : '')
      + (hist.length < 2 ? ' · 首次采样已就绪：收发速率与趋势线需第二次采样后显示' : '')
      + '</div><div style="margin:4px 0"><button type="button" class="tb" id="mcIfReport" title="按窗口聚合各接口收发均值/峰值与在线率，TopN 排序，可导出 CSV（数据取本机保留的采样历史）">流量报表…</button></div>'
      + '<div class="mc-if-body">' + rowsHtml + '</div>';
    el.querySelectorAll('.mc-ifdev').forEach(ch => {
      ch.onclick = () => { curIfDev = ch.dataset.key; ifCache.delete(curIfDev); reload(); };
    });
    const repBtn = el.querySelector('#mcIfReport');
    if (repBtn) repBtn.onclick = () => openIfTrafficReport(lastJobs, curIfDev);
  }

  /** 先按需拉取各采集设备的历史（IPC，缓存后复用），再渲染接口流量页 */
  let lastJobs = [];
  async function renderIfacesAsync(jobs) {
    lastJobs = jobs || [];
    const seen = new Set();
    for (const j of (jobs || [])) {
      if (!j.ifTable || seen.has(j.deviceId)) continue;
      seen.add(j.deviceId);
      if (ifCache.has(j.key)) continue;
      try {
        const r = await bridge.ifHistory(j.key);
        ifCache.set(j.key, (r && r.ok) ? (r.hist || []) : []);
      } catch (e) { ifCache.set(j.key, []); }
    }
    if (document.body.contains(ov)) renderIfaces(lastJobs);
  }

  /* ---------- 接口流量周期报表（TopN 接口 + CSV 导出；聚合口径在 U.ifTrafficReport 纯函数） ---------- */
  function openIfTrafficReport(jobs, presetKey) {
    if (!(window.topoMonitor && window.topoMonitor.ifHistory)) { toast('接口流量报表需要桌面版（Electron）环境'); return; }
    const cands = (jobs || []).filter(j => j.ifTable);
    if (!cands.length) { toast('暂无接口流量采集：先在「设备监控」里勾选「接口流量」'); return; }
    const root = $('#modalRoot');
    const ov = document.createElement('div');
    ov.className = 'overlay';
    ov.innerHTML = `
      <div class="modal" role="dialog" style="width:980px;height:78vh;display:flex;flex-direction:column">
        <h3>接口流量周期报表</h3>
        <div class="m-sub">按窗口聚合每接口收发均值 / 峰值与在线率，按峰值流量 TopN 排序。数据取本机保留的采样历史（约 120 点），窗口超出保留范围的部分自动按实际数据统计。</div>
        <div class="frow" style="display:flex;gap:8px;align-items:flex-end;flex-wrap:wrap;margin:6px 0">
          <div class="frow" style="margin:0"><label>设备</label><select id="trDev">${cands.map(c => '<option value="' + U.escHtml(c.key) + '"' + (c.key === presetKey ? ' selected' : '') + '>' + U.escHtml(c.name || c.deviceId) + '（' + U.escHtml(c.host) + '）</option>').join('')}</select></div>
          <div class="frow" style="margin:0"><label>统计窗口</label>
            <select id="trWin">
              <option value="0">全部保留数据</option>
              <option value="1">近 1 小时</option>
              <option value="24" selected>近 24 小时</option>
              <option value="168">近 7 天</option>
            </select>
          </div>
          <div class="frow" style="margin:0"><label>TopN</label>
            <select id="trTop"><option value="10" selected>10</option><option value="20">20</option><option value="50">50</option></select>
          </div>
          <button type="button" class="tb primary" id="trGo">生成</button>
          <button type="button" class="tb" id="trCsv" disabled>导出 CSV</button>
          <span class="m-sub" id="trHint" style="margin:0;flex:1"></span>
        </div>
        <div id="trBody" style="flex:1;overflow:auto;border-top:1px solid var(--border);padding-top:6px"><div class="mc-empty">选择设备与窗口后点「生成」。</div></div>
        <div class="m-actions"><span class="m-sub" style="margin:0;flex:1">口径：均值只计有效速率采样（首采样无差值不计入）；利用率峰值 = max(收,发) ÷ 标称带宽。</span><button type="button" class="tb" data-act="close">关闭</button></div>
      </div>`;
    root.appendChild(ov);
    ov.tabIndex = -1; ov.focus();
    const close = () => ov.remove();
    ov.addEventListener('pointerdown', (e) => { if (e.target === ov) close(); });
    ov.addEventListener('keydown', (e) => { if (e.key === 'Escape') { e.stopPropagation(); close(); } });
    ov.querySelector('[data-act=close]').onclick = close;
    const devEl = ov.querySelector('#trDev'), winEl = ov.querySelector('#trWin'), topEl = ov.querySelector('#trTop');
    const bodyEl = ov.querySelector('#trBody'), hintEl = ov.querySelector('#trHint'), csvBtn = ov.querySelector('#trCsv');
    let lastRows = null;
    const fmtPct = (v) => v == null ? '—' : v + '%';
    const run = async () => {
      const key = devEl.value;
      const hours = parseInt(winEl.value, 10) || 0;
      bodyEl.innerHTML = '<div class="mc-empty">统计中…</div>';
      let hist = [];
      try {
        const r = await window.topoMonitor.ifHistory(key);
        hist = (r && r.ok) ? (r.hist || []) : [];
      } catch (e) { /* 桥异常按空数据处理 */ }
      const sinceTs = hours ? Date.now() - hours * 3600 * 1000 : 0;
      const rep = U.ifTrafficReport(hist, { topN: parseInt(topEl.value, 10) || 10, sinceTs });
      if (!rep.sampleCount) {
        bodyEl.innerHTML = '<div class="mc-empty">窗口内没有采样数据（接口流量刚开启或窗口内设备未监控）。</div>';
        hintEl.textContent = ''; csvBtn.disabled = true; lastRows = null;
        return;
      }
      hintEl.textContent = '采样 ' + rep.sampleCount + ' 点（' + (rep.from ? U.fmtDateTime(new Date(rep.from)) : '—') + ' ～ ' + (rep.to ? U.fmtDateTime(new Date(rep.to)) : '—') + '）'
        + (hours ? ' · 窗口近 ' + (hours >= 24 ? (hours / 24) + ' 天' : hours + ' 小时') : '');
      const rows = rep.ifaces.map(f => [
        f.n, f.samples + '/' + (f.upPct == null ? '—' : f.upPct + '%'),
        U.fmtBps(f.inAvg), U.fmtBps(f.inMax), U.fmtBps(f.outAvg), U.fmtBps(f.outMax),
        U.fmtSpeed(f.speed), fmtPct(f.utilMax)
      ]);
      lastRows = rep.ifaces.map(f => [f.n, f.samples, f.upPct, f.inAvg, f.inMax, f.outAvg, f.outMax, f.speed, f.utilMax]);
      bodyEl.innerHTML = '<div class="mc-if-head"><span>接口</span><span>采样/在线率</span><span>收均</span><span>收峰</span><span>发均</span><span>发峰</span><span>带宽</span><span>利用率峰值</span></div>'
        + rows.map(r => '<div class="mc-if-row" style="display:grid;grid-template-columns:2fr 1fr 1fr 1fr 1fr 1fr .8fr .9fr;gap:6px">'
          + r.map((c, i) => '<span style="' + (i >= 2 && i <= 5 ? 'font-family:ui-monospace,Consolas,monospace' : '') + '">' + U.escHtml(c) + '</span>').join('') + '</div>').join('');
      csvBtn.disabled = false;
    };
    ov.querySelector('#trGo').onclick = run;
    csvBtn.onclick = () => {
      if (!lastRows) return;
      const head = ['接口', '采样数', '在线率%', '收均bps', '收峰bps', '发均bps', '发峰bps', '标称带宽bps', '利用率峰值%'];
      U.download('接口流量报表_' + U.fmtDate() + '.csv', new Blob([U.buildCSV([head].concat(lastRows))], { type: 'text/csv;charset=utf-8' }));
      toast('已导出接口流量报表 CSV（' + lastRows.length + ' 行）');
    };
    run();
  }

  /* ---------- 链路页（端到端链路连通性监测：任务状态 + 断点 + 逐段明细） ---------- */
  const linksEl = ov.querySelector('#mcLinks');
  /** 渲染链路页：数据取渲染层的任务表 + 主进程回推的实时状态（比 overview 快照更新） */
  function renderLinks() {
    if (!linksEl || !document.body.contains(ov)) return;
    const tasks = linkTasks();
    let up = 0, down = 0, unknown = 0, off = 0;
    for (const t of tasks) {
      if (t.enabled === false) { off++; continue; }
      const s = linkStatusOf(t.id);
      if (!s || !s.baselined) { unknown++; continue; }
      if (s.state === 'down') down++;
      else if (s.state === 'up') up++;
      else unknown++;
    }
    const badge = ov.querySelector('#mcLinkBad');
    if (badge) { badge.hidden = !down; badge.textContent = down ? String(down) : ''; }
    if (!tasks.length) {
      linksEl.innerHTML = '<div class="mc-empty">暂无链路监测任务：在「监控 ▾ 采集与告警 ▸ 链路连通性监测…」里为全部连线批量生成，或建立端到端路径监测</div>';
      return;
    }
    linksEl.innerHTML = '<div class="mc-lk-sum">任务 <b>' + tasks.length + '</b> · 连通 <b class="t-ok">' + up
      + '</b> · 中断 <b class="t-off">' + down + '</b> · 未知 <b>' + unknown + '</b> · 未启用 <b>' + off + '</b></div>'
      + tasks.map(t => {
        const s = linkStatusOf(t.id);
        const state = t.enabled === false ? 'off' : (s && s.baselined ? s.state : 'unknown');
        const lat = (s && Number.isFinite(s.latencyMs)) ? s.latencyMs + 'ms' : '—';
        const at = (s && s.lastProbeAt) ? U.fmtDateTime(new Date(s.lastProbeAt)).slice(5, 16) : '—';
        return '<div class="lm-row mc-lk-row" data-key="' + U.escHtml(t.id) + '">'
          + '<span class="lm-dot ' + U.escHtml(state) + '"></span>'
          + '<span class="lm-name" title="' + U.escHtml(t.name) + '">' + U.escHtml(t.name)
            + '<span class="lm-kind">' + (t.kind === 'path' ? '端到端 ' + t.segments.length + ' 跳' : '连线')
            + '</span><span class="lm-kind">' + (LINK_MODE_CN[t.mode] || t.mode) + '·' + (t.protocol === 'tcp' ? 'TCP ' + t.port : 'ICMP') + '</span></span>'
          + '<span class="lm-state ' + U.escHtml(state) + '">' + linkStateText(t, s) + '</span>'
          + '<span class="lm-lat">' + lat + '</span>'
          + '<span class="lm-time">' + U.escHtml(at) + '</span>'
          + '</div>'
          + '<div class="lm-detail" hidden>' + linkSegsHtml(t, s) + '</div>';
      }).join('');
    linksEl.querySelectorAll('.mc-lk-row .lm-name').forEach(el => {
      el.onclick = () => {
        const row = el.parentElement;
        const t = linkTaskOf(row.dataset.key);
        const detail = row.nextElementSibling;
        if (!detail) return;
        detail.hidden = !detail.hidden;
        if (!detail.hidden && t) { try { renderer.highlightPath(t.nodeIds || [], t.linkIds || []); } catch (e) { /* ignore */ } }
      };
    });
  }
  const linkCenterRefresh = () => { try { renderLinks(); } catch (e) { /* ignore */ } };
  linkViewRefreshers.add(linkCenterRefresh);
  /* ---------- 性能页（SNMP CPU/内存/sysUpTime + SSH 磁盘/内存/负载 + HTTP 探测/证书：当前值 + 采样趋势线） ---------- */
  let curPerfDev = null;
  const perfCache = new Map();               // key -> SNMP 采样历史 [{ts, up, cpu, mem}]
  const metricCache = new Map();             // key -> SSH 指标历史 [{ts, disks, mem, swap, load}]
  const httpCache = new Map();               // key -> HTTP 探测历史 {enabled, url, hist, alertDays}
  const fmtUpTicks = (ticks) => {
    const s = Math.floor(Number(ticks) / 100);
    if (!Number.isFinite(s) || s < 0) return '—';
    const d = Math.floor(s / 86400), h = Math.floor((s % 86400) / 3600), m = Math.floor((s % 3600) / 60);
    if (d > 0) return d + '天' + h + '小时';
    if (h > 0) return h + '小时' + m + '分';
    return m + '分' + (s % 60) + '秒';
  };
  const gauge = (v) => {
    if (v == null || !Number.isFinite(Number(v))) return '<span class="t-mut">—</span>';
    const n = Number(v);
    const cls = n >= 90 ? 't-off' : n >= 75 ? 't-alert' : 't-ok';
    return '<b class="' + cls + '">' + n + '%</b>';
  };
  const certGauge = (days, alertDays) => {
    if (days == null || !Number.isFinite(Number(days))) return '<span class="t-mut">—</span>';
    const n = Number(days);
    const cls = n < 0 ? 't-off' : n <= alertDays ? 't-off' : n <= 30 ? 't-alert' : 't-ok';
    return '<b class="' + cls + '">' + (n < 0 ? '已过期' + (-n) + '天' : n + ' 天') + '</b>';
  };
  function renderPerf(jobs) {
    const el = ov.querySelector('#mcPerfs');
    if (!el) return;
    const cands = [];
    const seen = new Set();
    for (const j of (jobs || [])) {
      if ((!j.perf && !j.upCheck && !j.metrics && !j.httpProbe && !j.env) || seen.has(j.deviceId)) continue;
      seen.add(j.deviceId);
      cands.push(j);
    }
    if (!cands.length) {
      el.innerHTML = '<div class="mc-empty">暂无性能采集：在「设备监控（静默采集）」弹窗勾选「CPU/内存」或「重启检测」并填写 SNMP 团体字（可用「OID 预设」一键填充厂家 OID）；服务器可勾选「磁盘/内存（SSH）」或「HTTP 探测 / 证书」</div>';
      return;
    }
    if (!curPerfDev || !cands.some(c => c.key === curPerfDev)) curPerfDev = cands[0].key;
    const cur = cands.find(c => c.key === curPerfDev) || cands[0];
    const chips = cands.map(c =>
      '<span class="mc-ifdev' + (c.key === cur.key ? ' on' : '') + '" data-pkey="' + U.escHtml(c.key) + '" title="' + U.escHtml(c.host) + '">' + U.escHtml(c.name || c.deviceId) + '</span>').join('');
    const hist = perfCache.get(cur.key) || [];
    const mhist = metricCache.get(cur.key) || [];
    const hrec = httpCache.get(cur.key) || null;
    const lastJob = (jobs || []).find(j => j.key === cur.key) || {};
    const last = hist[hist.length - 1] || (lastJob.lastPerf ? { cpu: lastJob.lastPerf.cpu, mem: lastJob.lastPerf.mem, up: lastJob.lastPerf.up } : null);
    const mlast = mhist.length ? mhist[mhist.length - 1] : null;
    // 趋势列只在真有 ≥2 次采样时渲染：否则它白占最宽的 flex，行里也只剩一个空格子
    const maxSamples = Math.max(hist.length, mhist.length, (hrec && hrec.hist || []).length);
    const showSpark = maxSamples >= 2;
    const perfRow = (name, value, sparkHtml) => '<div class="mc-if-row">'
      + '<span class="mc-if-nm">' + name + '</span>'
      + '<span class="mc-if-rate">' + value + '</span>'
      + (showSpark ? '<span class="mc-if-spark">' + (sparkHtml || '') + '</span>' : '')
      + '</div>';
    let rowsHtml = '';
    if (!hist.length && !last && !mlast && !(hrec && hrec.hist && hrec.hist.length)) {
      rowsHtml = '<div class="mc-empty">正在等待第一次采样（SNMP 轮询间隔约 ' + (lastJob.lastPerf ? '' : '60') + ' 秒）…</div>';
    } else {
      const showCpuMem = !!(lastJob.perf || (last && (last.cpu != null || last.mem != null)));
      const showUp = !!(lastJob.upCheck || (last && last.up != null));
      const showEnv = !!(lastJob.env || (last && (last.temp != null || last.fanMin != null || last.watts != null)));
      if (showCpuMem) {
        rowsHtml += perfRow('CPU 利用率', gauge(last ? last.cpu : null), spark(hist.map(s => s.cpu), '#ef4444'));
        rowsHtml += perfRow('内存占用', gauge(last ? last.mem : null), spark(hist.map(s => s.mem), '#0ea5e9'));
      }
      if (showEnv) {
        const tempV = last ? last.temp : null;
        rowsHtml += perfRow('环境温度', tempV == null ? '<span class="t-mut">—</span>'
          : '<b class="' + (tempV >= 65 ? 't-off' : tempV >= 55 ? 't-alert' : 't-ok') + '">' + U.escHtml(tempV) + '℃</b>', spark(hist.map(s => s.temp), '#f97316'));
        if (last && last.fanMin != null) rowsHtml += perfRow('风扇转速（最低）', '<b class="t-ok">' + U.escHtml(last.fanMin) + ' RPM</b>' + (last.fanCount ? ' ×' + U.escHtml(last.fanCount) : ''), spark(hist.map(s => s.fanMin), '#64748b'));
        if (last && last.watts != null) rowsHtml += perfRow('整机功率', '<b class="t-ok">' + U.escHtml(last.watts) + ' W</b>', spark(hist.map(s => s.watts), '#8b5cf6'));
      }
      if (showUp) {
        // 开机时长也给趋势：单调上升，重启会归零——一眼能看出「最近有没有重启过」
        rowsHtml += perfRow('本次开机时长', '<b class="t-ok">' + U.escHtml(fmtUpTicks(last ? last.up : null)) + '</b>', spark(hist.map(s => s.up), '#22c55e'));
      }
      if (lastJob.metrics || mlast) {
        if (mlast && Array.isArray(mlast.disks) && mlast.disks.length) {
          for (const d of mlast.disks) {
            const vals = mhist.map(s => { const x = (s.disks || []).find(v => v.mount === d.mount); return x ? x.pct : null; });
            rowsHtml += perfRow('磁盘 ' + U.escHtml(d.mount), gauge(d.pct), spark(vals, '#f59e0b'));
          }
        }
        if (mlast && mlast.mem != null) {
          rowsHtml += perfRow('内存占用（SSH）', gauge(mlast.mem), spark(mhist.map(s => s.mem), '#0ea5e9'));
        }
        if (mlast && mlast.load && mlast.load.l1 != null) {
          const l = mlast.load;
          rowsHtml += perfRow('系统负载', '<b class="' + (l.l1 >= 4 ? 't-off' : l.l1 >= 2 ? 't-alert' : 't-ok') + '">' + U.escHtml(l.l1 + ' / ' + l.l5 + ' / ' + l.l15) + '</b>', spark(mhist.map(s => (s.load && s.load.l1 != null) ? s.load.l1 : null), '#8b5cf6'));
        }
      }
      if ((lastJob.httpProbe || (hrec && hrec.enabled)) && hrec) {
        const h = hrec.hist || [];
        const hLast = h.length ? h[h.length - 1] : null;
        const stBits = hLast
          ? (hLast.ok ? '<b class="t-ok">HTTP ' + U.escHtml(hLast.status == null ? '—' : hLast.status) + '</b>（' + U.escHtml(hLast.latency == null ? '—' : hLast.latency) + 'ms）' : '<b class="t-off">失败</b>')
          : '<span class="t-mut">—</span>';
        rowsHtml += perfRow('HTTP 探测' + (hrec.url ? '<br/><span class="t-mut" style="font-size:10.5px">' + U.escHtml(hrec.url.slice(0, 48)) + '</span>' : ''),
          stBits + (hLast && hLast.certDays != null ? ' · 证书 ' + certGauge(hLast.certDays, hrec.alertDays || 14) : ''),
          spark(h.map(s => s.ok === false ? 0 : 1), hLast && hLast.ok === false ? '#ef4444' : '#22c55e'));
      }
      rowsHtml = '<div class="mc-if-head"><span>指标</span><span>当前值</span>'
        + (showSpark ? '<span>近 ' + maxSamples + ' 次采样</span>' : '') + '</div>' + rowsHtml;
    }
    el.innerHTML = '<div class="mc-if-devs">' + chips + '</div>'
      + '<div class="mc-if-sub">主机 ' + U.escHtml(cur.host) + ' · CPU/内存为设备视角（≥75% 橙 / ≥90% 红），sysUpTime 骤减判定为设备重启并记入事件时间线；SSH 指标与 HTTP 探测来自「设备监控」勾选项，证书剩余天数低于阈值时告警'
      + (lastJob.perf || (last && (last.cpu != null || last.mem != null)) ? '' : (lastJob.env ? ' · 未启用 CPU/内存采集（环境温度已启用）' : ' · <b>该设备未启用 CPU/内存采集</b>：在「监控 ▾ 采集与告警 ▸ 设备监控（静默采集）」里勾选「CPU/内存」并填 OID（可选厂家预设）')) + '</div>'
      + '<div class="mc-if-body">' + rowsHtml + '</div>';
    el.querySelectorAll('.mc-ifdev').forEach(ch => {
      ch.onclick = () => { curPerfDev = ch.dataset.pkey; perfCache.delete(curPerfDev); metricCache.delete(curPerfDev); httpCache.delete(curPerfDev); reload(); };
    });
  }
  async function renderPerfAsync(jobs) {
    const seen = new Set();
    for (const j of (jobs || [])) {
      if ((!j.perf && !j.upCheck && !j.metrics && !j.httpProbe && !j.env) || seen.has(j.deviceId)) continue;
      seen.add(j.deviceId);
      if (!perfCache.has(j.key)) {
        try { const r = await bridge.perfHistory(j.key); perfCache.set(j.key, (r && r.ok) ? (r.hist || []) : []); }
        catch (e) { perfCache.set(j.key, []); }
      }
      if (!metricCache.has(j.key) && bridge.metricHistory) {
        try { const r = await bridge.metricHistory(j.key); metricCache.set(j.key, (r && r.ok) ? (r.hist || []) : []); }
        catch (e) { metricCache.set(j.key, []); }
      }
      if (!httpCache.has(j.key) && bridge.httpHistory) {
        try { const r = await bridge.httpHistory(j.key); httpCache.set(j.key, (r && r.ok) ? r : { hist: [] }); }
        catch (e) { httpCache.set(j.key, { hist: [] }); }
      }
    }
    if (document.body.contains(ov)) renderPerf(lastJobs);
  }
  /** 接口流量 / 性能采样实时推送：只更新缓存与当前设备，返回退订函数数组 */
  function installStreams() {
    const offs = [];
    // 接口流量实时推送：只更新缓存与当前设备详情，不整页刷新（避免其他页签闪烁）
    if (window.topoMonitor && window.topoMonitor.onIfTraffic) {
      offs.push(window.topoMonitor.onIfTraffic((info) => {
        if (!info || !info.key || !document.body.contains(ov)) return;
        const hist = ifCache.get(info.key) || [];
        hist.push({ ts: info.ts, ifs: info.ifs });
        while (hist.length > 120) hist.shift();
        ifCache.set(info.key, hist);
        if (curIfDev === info.key) renderIfaces(lastJobs);
      }));
    }
    // 性能采样实时推送（同接口流量：只更新缓存与当前设备）
    if (window.topoMonitor && window.topoMonitor.onPerf) {
      offs.push(window.topoMonitor.onPerf((info) => {
        if (!info || !info.key || !document.body.contains(ov)) return;
        const hist = perfCache.get(info.key) || [];
        hist.push({ ts: info.ts, cpu: info.cpu, mem: info.mem, up: info.up, temp: info.temp, fanMin: info.fanMin, fanCount: info.fanCount, watts: info.watts });
        while (hist.length > 120) hist.shift();
        perfCache.set(info.key, hist);
        if (curPerfDev === info.key) renderPerf(lastJobs);
      }));
    }
    return offs;
  }
  return { buildDailySnapshot, renderUptime, renderIfaces, renderIfacesAsync, renderLinks,
    linkCenterRefresh, renderPerf, renderPerfAsync, installStreams };
}
TopoApp.features.monitorCenterPages = { create: createMonitorCenterPages, evTypeLabel };
})();
