// @ts-check
/* ============================================================
 * NetTopo app-monitor-core.js —— 监控中心主框架（设备状态 / 事件时间线 / 备份）与功能域聚合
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
const { autoEvidenceEnabled, setAutoEvidence, autoCollectEvidence } = TopoApp.features.monitorEvidence;
const { create: createMonitorCenterPages, evTypeLabel } = TopoApp.features.monitorCenterPages;

/* ================= 监控中心总览（设备状态 + 告警历史 + 备份差异） ================= */
// 已抽出到 js/app-diag-tools.js（阶段 2）：openDiagTools（本机诊断工具箱）


function openMonitorCenter() {
  const renderer = TopoApp.core.renderer;
  const bridge = monitorBridge();
  if (!bridge || !bridge.overview) { toast('监控中心需要桌面版（Electron）环境'); return; }
  const root = $('#modalRoot');
  const ov = document.createElement('div');
  ov.className = 'overlay';
  ov.innerHTML = `
    <div class="modal mc-dialog" role="dialog" style="width:960px;height:82vh">
      <h3>监控中心</h3>
      <div class="m-sub">所有设备的监控状态、告警事件与配置备份差异一览（实时刷新）。</div>
      <div class="mc-stats">
        <div class="mc-stat"><b id="mcSTotal">0</b><span>监控任务</span></div>
        <div class="mc-stat s-ok"><b id="mcSOk">0</b><span>在线</span></div>
        <div class="mc-stat s-off"><b id="mcSOff">0</b><span>离线</span></div>
        <div class="mc-stat s-alert"><b id="mcSAlert">0</b><span>告警中</span></div>
        <div class="mc-stat"><b id="mcSBak">0</b><span>备份设备</span></div>
      </div>
      <div class="mc-uptime" id="mcUptime"></div>
      <div class="mc-main">
        <div class="mc-col">
          <div class="mc-h">设备监控状态</div>
          <div class="mc-jobs" id="mcJobs"></div>
        </div>
        <div class="mc-col">
          <div class="mc-tabs">
            <button type="button" class="mc-tab on" data-pane="events">事件时间线<span id="mcUnack" class="mc-badge" hidden></span></button>
            <button type="button" class="mc-tab" data-pane="baks">配置备份</button>
            <button type="button" class="mc-tab" data-pane="ifaces">接口流量</button>
            <button type="button" class="mc-tab" data-pane="perf">性能</button>
            <button type="button" class="mc-tab" data-pane="links">链路<span id="mcLinkBad" class="mc-badge" hidden></span></button>
            <span id="mcFilter" class="mc-filt" hidden></span>
          </div>
          <div class="mc-pane" data-pane="events">
            <div class="mc-events" id="mcEvents"></div>
          </div>
          <div class="mc-pane" data-pane="baks" hidden>
            <div class="mc-baks" id="mcBaks"></div>
          </div>
          <div class="mc-pane" data-pane="ifaces" hidden>
            <div class="mc-ifaces" id="mcIfaces"></div>
          </div>
          <div class="mc-pane" data-pane="perf" hidden>
            <div class="mc-perfs" id="mcPerfs"></div>
          </div>
          <div class="mc-pane" data-pane="links" hidden>
            <div class="mc-links" id="mcLinks"></div>
          </div>
        </div>
      </div>
      <div class="m-actions">
        <button type="button" class="tb" data-act="daily" title="汇总当前监控状态、近期事件与在线率，交大模型生成中文巡检日报（数据发送到「AI 设置」中配置的服务）；定时自动生成可在「AI ▾ 巡检日报定时…」配置">AI 巡检日报</button>
        <button type="button" class="tb" data-act="export" title="导出全部设备的 SSH 指标采样（磁盘/内存/负载）与 HTTP 探测 / 证书历史为 CSV">导出巡检数据</button>
        <button type="button" class="tb" data-act="trust" title="查看已自动信任的 SSH 主机指纹，可撤销（后续连接按首次连接重新确认）">信任的主机</button>
        <button type="button" class="tb" data-act="refresh">刷新</button>
        <button type="button" class="tb" data-act="close">关闭</button>
      </div>
    </div>`;
  root.appendChild(ov);
  ov.tabIndex = -1; ov.focus();
  const mcSubs = []; // ipc 订阅退订函数：关闭弹窗时全部注销（onX 每次调用都新增监听器，反复打开会累积）
  // 各页渲染器（在线率/接口流量/链路/性能）由子域创建：共享弹窗节点、监控桥与重载回调
  const pages = createMonitorCenterPages({ ov, bridge, renderer, reload: () => load() });
  const linkCenterRefresh = pages.linkCenterRefresh;
  const close = () => { linkViewRefreshers.delete(linkCenterRefresh); while (mcSubs.length) { try { mcSubs.pop()(); } catch (e) { /* ignore */ } } ov.remove(); };
  ov.addEventListener('pointerdown', (e) => { if (e.target === ov) close(); });
  ov.addEventListener('keydown', (e) => { if (e.key === 'Escape') { e.stopPropagation(); close(); } });
  ov.querySelector('[data-act=close]').onclick = close;
  ov.querySelector('[data-act=refresh]').onclick = load;
  // AI 巡检日报：聚合监控快照 → AI 生成中文日报（复用 AI 解析弹窗，结果入「分析记录」）
  ov.querySelector('[data-act=daily]').onclick = async () => {
    if (!window.topoAI || !window.topoAI.analyze) { toast('AI 功能需要桌面版（Electron）环境'); return; }
    let text = '';
    try { text = await pages.buildDailySnapshot(); } catch (e) { toast('采集巡检数据失败：' + String((e && e.message) || e)); return; }
    openAiAnalysis('daily', { title: U.fmtDateTime(new Date()), load: async () => text });
  };
  // 巡检数据导出：全部设备的 SSH 指标采样 + HTTP 探测/证书历史 → CSV
  ov.querySelector('[data-act=export]').onclick = async () => {
    try {
      const o = await bridge.overview();
      const jobs = (o && o.ok && o.jobs) || [];
      if (!jobs.length) { toast('暂无监控任务数据'); return; }
      const histByJob = {};
      for (const j of jobs) {
        const one = {};
        if (j.metrics && bridge.metricHistory) { try { const r = await bridge.metricHistory(j.key); if (r && r.ok) one.metric = r; } catch (e) { /* ignore */ } }
        if (j.httpProbe && bridge.httpHistory) { try { const r = await bridge.httpHistory(j.key); if (r && r.ok) one.http = r; } catch (e) { /* ignore */ } }
        histByJob[j.key] = one;
      }
      const exp = U.buildInspectionExport(jobs, histByJob);
      if (!exp.rows.length) { toast('暂无可导出的采样数据（等待指标 / HTTP 采集产生首批数据）'); return; }
      U.download('巡检数据_' + U.fmtDate() + '.csv', new Blob([U.buildCSV([exp.header].concat(exp.rows))], { type: 'text/csv;charset=utf-8' }));
      toast('已导出巡检数据 CSV（' + exp.rows.length + ' 行）');
    } catch (e) { toast('导出失败：' + String((e && e.message) || e)); }
  };
  /** 组装巡检数据快照文本：概览统计 + 设备明细 + 近期事件 + 近 7 天在线率 */
  const jobsEl = ov.querySelector('#mcJobs');
  const evsEl = ov.querySelector('#mcEvents');
  const baksEl = ov.querySelector('#mcBaks');
  // 事件时间线 / 配置备份 标签切换
  ov.querySelectorAll('.mc-tab').forEach(tab => {
    tab.onclick = () => {
      ov.querySelectorAll('.mc-tab').forEach(t => t.classList.toggle('on', t === tab));
      ov.querySelectorAll('.mc-pane').forEach(p => { p.hidden = p.dataset.pane !== tab.dataset.pane; });
    };
  });

  const stateIcon = (s) => {
    if (s && s.alert) return '<span class="mc-dot alert"></span>';
    if (s && s.probeOk === false) return '<span class="mc-dot off"></span>';
    if (s && s.state === 'monitoring') return '<span class="mc-dot ok"></span>';
    if (s && (s.state === 'connecting' || s.state === 'reconnecting')) return '<span class="mc-dot pending"></span>';
    if (s && s.state === 'error') return '<span class="mc-dot err"></span>';
    return '<span class="mc-dot none"></span>';
  };
  const evIcon = (t) => ({
    offline: '🔴', recovery: '🟢', alert: '🟠', 'alert-clear': '⚪',
    backup: '📦', 'backup-change': '📦', 'backup-error': '❌', compliance: '🛡️',
    'if-down': '🔻', 'if-up': '🔺', 'if-error': '⚠️', 'if-error-clear': '☑️', reboot: '🔄',
    metric: '📈', 'metric-clear': '📉', 'http-fail': '🌐', 'http-ok': '🌐', cert: '🔐', 'cert-clear': '🔓',
    trap: '📨', 'syslog-alert': '📋', deploy: '🚀', 'deploy-error': '💥', proto: '🔗', 'proto-clear': '🔗',
    'link-down': '🔌', 'link-up': '🔗'
  }[t] || '•');
  // 事件时间线筛选：null = 全部；curDev = 设备；curHost = 具体管理地址
  let curDev = null, curHost = null, curDevName = '';
  const filterEl = ov.querySelector('#mcFilter');
  const setFilter = (devId, host, name) => {
    if (curDev === devId && curHost === (host || null)) { curDev = null; curHost = null; curDevName = ''; }
    else { curDev = devId; curHost = host || null; curDevName = name || devId || ''; }
    filterEl.hidden = !curDev;
    filterEl.textContent = curDev ? ('筛选：' + curDevName + (curHost ? '@' + curHost : '') + ' ✕') : '';
    load();
  };
  filterEl.onclick = () => { curDev = null; curHost = null; curDevName = ''; filterEl.hidden = true; filterEl.textContent = ''; load(); };

  async function load() {
    try {
      const r = await bridge.overview();
      if (!r || !r.ok) { jobsEl.innerHTML = '<div class="mc-empty">加载失败</div>'; return; }
      pages.renderUptime(); // 在线率趋势（异步，不阻塞主视图）
      // 设备状态：按 job 展示（同一设备多地址合并为一行明细）
      const jobs = r.jobs || [];
      pages.renderIfacesAsync(jobs); // 接口流量页（异步，不阻塞主视图）
      pages.renderPerfAsync(jobs);   // 性能页（异步，不阻塞主视图）
      pages.renderLinks();           // 链路页（端到端连通性监测）
      const byDev = new Map();
      for (const j of jobs) {
        if (!byDev.has(j.deviceId)) byDev.set(j.deviceId, []);
        byDev.get(j.deviceId).push(j);
      }
      jobsEl.innerHTML = byDev.size
        ? [...byDev.values()].map(arr => {
            const j = arr[0];
            const devSelCls = (curDev === j.deviceId && !curHost) ? ' sel' : '';
            const hosts = arr.map(h => {
              const icon = stateIcon(h);
              const bits = [];
              if (h.probeOk === false) bits.push('<b class="t-off">离线</b>');
              if (h.alert) bits.push('<b class="t-alert">告警:' + U.escHtml(h.alert) + '</b>');
              if (h.probeOk && h.probeLatency != null) bits.push(h.probeLatency + 'ms');
              if (h.backup && h.backup.error) bits.push('<b class="t-off">备份失败</b>');
              else if (h.backup && h.backup.name) bits.push(h.backup.first ? '首次备份' : (h.backup.changed ? '<b class="t-alert">备份有变化</b>' : '备份一致'));
              if (h.compliance && h.compliance.failed > 0) bits.push('<b class="t-alert">合规违规 ' + h.compliance.failed + '/' + h.compliance.total + '</b>');
              const selCls = (curDev === h.deviceId && curHost === h.host) ? ' sel' : '';
              return '<div class="mc-job' + selCls + '" data-dev="' + U.escHtml(h.deviceId) + '" data-name="' + U.escHtml(j.name || j.deviceId) + '" data-host="' + U.escHtml(h.host) + '" title="点击筛选该地址的事件">' + icon + ' <b>' + U.escHtml(h.host) + '</b> ' + (bits.length ? '<span class="mc-bits">' + bits.join(' · ') + '</span>' : '') + '</div>';
            }).join('');
            return '<div class="mc-dev"><div class="mc-dev-nm' + devSelCls + '" data-dev="' + U.escHtml(j.deviceId) + '" data-name="' + U.escHtml(j.name || j.deviceId) + '" title="点击筛选该设备的事件">' + U.escHtml(j.name || j.deviceId) + '</div>' + hosts + '</div>';
          }).join('')
        : '<div class="mc-empty">暂无监控任务（右键设备 → 设备监控 启动）</div>';
      // 设备名 / 管理地址可点击筛选事件时间线
      jobsEl.querySelectorAll('[data-dev]').forEach(el => {
        el.onclick = () => setFilter(el.dataset.dev, el.dataset.host || null, el.dataset.name || '');
      });
      // 事件时间线（按设备 / 地址筛选；跨天处插入带日期标记的分割线）
      const evs = (r.events || []).filter(e => (!curDev || e.deviceId === curDev) && (!curHost || (e.host === curHost && e.deviceId === curDev)));
      const dayKeyOf = (ts) => U.fmtDateTime(new Date(ts)).slice(0, 10);
      const todayKey = dayKeyOf(Date.now());
      const ystKey = dayKeyOf(Date.now() - 86400000);
      const thisYear = new Date().getFullYear();
      const evRows = [];
      let lastDay = '';
      for (const e of evs.slice(0, 120)) {
        const day = dayKeyOf(e.ts);
        if (day !== lastDay) {
          lastDay = day;
          const d = new Date(e.ts);
          const y = d.getFullYear();
          const md = (d.getMonth() + 1) + '月' + d.getDate() + '日';
          const week = '周' + '日一二三四五六'[d.getDay()];
          const label = (day === todayKey ? '今天 · ' : day === ystKey ? '昨天 · ' : (y !== thisYear ? y + '年' : '')) + md + ' ' + week;
          evRows.push('<div class="mc-day-sep"><span>' + U.escHtml(label) + '</span></div>');
        }
        const devTag = '<span class="mc-tag dev" data-dev="' + U.escHtml(e.deviceId || '') + '" data-name="' + U.escHtml(e.name || e.deviceId || '') + '"' + (e.host ? ' data-host="' + U.escHtml(e.host) + '"' : '') + ' title="点击筛选该设备的事件">' + U.escHtml(e.name || e.deviceId || '?') + '</span>';
        const typeTag = '<span class="mc-tag ' + U.escHtml(e.type || '') + '">' + U.escHtml(evTypeLabel[e.type] || e.type || '事件') + '</span>';
        // 告警等级徽标（提示级不标：时间线里绝大多数是提示，标出来只剩噪声）
        const evLv = (e.level && alertLevelRank(e.level) >= 1) ? e.level : '';
        const lvTag = evLv
          ? '<span class="mc-tag as-lv lvl-' + U.escHtml(evLv) + '" title="告警等级：' + U.escHtml(alertLevelName(evLv)) + '（可在「监控 ▾ 采集与告警 ▸ 告警等级与提示音…」中逐项调整）">' + U.escHtml(alertLevelName(evLv)) + '</span>'
          : '';
        // 确认状态：未确认的条目左侧加竖条提示，已确认显示确认时刻 + 备注（值班交接一眼看出谁看过）
        const acked = !!e.ackAt;
        const ackHtml = acked
          ? '<span class="mc-ack" title="已在 ' + U.escHtml(U.fmtDateTime(new Date(e.ackAt))) + ' 确认">✔ ' + U.escHtml(U.fmtDateTime(new Date(e.ackAt)).slice(5, 16)) + (e.ackNote ? '　' + U.escHtml(e.ackNote) : '') + '</span>'
          : '';
        evRows.push('<div class="mc-ev' + (acked ? ' acked' : ' unacked') + '" data-ev="' + Number(e.ts) + '">'
          + '<span class="mc-ev-ic">' + evIcon(e.type) + '</span><span class="mc-ev-t">' + U.escHtml(U.fmtDateTime(new Date(e.ts)).slice(11)) + '</span>'
          + devTag + typeTag + lvTag + '<span class="mc-ev-d">' + U.escHtml(e.detail || '') + ackHtml + '</span>'
          + '<button type="button" class="tb mc-ackbtn" data-ack="' + Number(e.ts) + '" title="' + (acked ? '撤销确认' : '确认该事件（可留备注，便于交接）') + '">' + (acked ? '撤销' : '确认') + '</button>'
          + '</div>');
      }
      evsEl.innerHTML = evs.length
        ? evRows.join('')
        : '<div class="mc-empty">' + (curDev ? '该设备暂无事件' : '暂无事件') + '</div>';
      evsEl.querySelectorAll('.mc-tag.dev').forEach(el => {
        el.onclick = () => setFilter(el.dataset.dev, el.dataset.host || null, el.dataset.name || '');
      });
      // 确认 / 撤销确认：确认时可选填备注（写进事件的 ackNote，随事件一起滚动淘汰）
      evsEl.querySelectorAll('.mc-ackbtn').forEach(btn => {
        btn.onclick = () => {
          const ts = Number(btn.dataset.ack);
          const ev = evs.find(x => Number(x.ts) === ts);
          if (!ev) { toast('事件已滚动淘汰'); return; }
          if (ev.ackAt) {
            confirmBox('撤销该事件的确认？（' + (ev.detail || '').slice(0, 60) + '）').then(async (yes) => {
              if (!yes) return;
              let r;
              try { r = await window.topoMonitor.eventUnack({ ts }); } catch (e) { toast('撤销失败：' + String((e && e.message) || e), 'error'); return; }
              if (!r || !r.ok) { toast('撤销失败：' + ((r && r.error) || '未知错误')); return; }
              toast('已撤销确认（未确认 ' + r.unacked + ' 条）');
              load();
            });
            return;
          }
          openModal({
            title: '确认事件',
            sub: (ev.name || ev.deviceId || '') + '　' + (ev.detail || '').slice(0, 120),
            fields: [{ name: 'note', label: '备注（可留空，便于值班交接）', value: '', ph: '如：已联系机房现场确认，等待备件' }],
            submit: '确认',
            onSubmit: async (v) => {
              let r;
              try { r = await window.topoMonitor.eventAck({ ts, note: v.note || '' }); } catch (e) { toast('确认失败：' + String((e && e.message) || e), 'error'); return false; }
              if (!r || !r.ok) { toast('确认失败：' + ((r && r.error) || '未知错误')); return false; }
              toast('已确认' + (v.note ? '（备注：' + v.note + '）' : '') + '　剩余未确认 ' + r.unacked + ' 条');
              load();
              return true;
            }
          });
        };
      });
      // 备份
      const baks = r.backups || [];
      baksEl.innerHTML = baks.length
        ? baks.map(b => '<div class="mc-bak"><span class="mc-bak-nm">' + U.escHtml(b.device + '@' + b.host) + '</span><span class="mc-bak-sub">' + b.count + ' 份 · 最近 ' + U.escHtml(U.fmtDateTime(new Date(b.lastAt))) + '</span></div>').join('')
        : '<div class="mc-empty">暂无配置备份</div>';
      // 顶部统计（任务总数 / 在线 / 离线 / 告警中 / 备份设备）——与设备列表状态图标口径一致
      const statOk = jobs.filter(j => !j.alert && j.probeOk !== false && j.state === 'monitoring').length;
      const statOff = jobs.filter(j => j.probeOk === false).length;
      const statAlert = jobs.filter(j => !!j.alert).length;
      const unackEl = ov.querySelector('#mcUnack');
      if (unackEl) { const n = Number(r.unacked || 0); unackEl.hidden = !n; unackEl.textContent = n ? String(n) : ''; unackEl.title = n ? (n + ' 条事件未确认（值班交接用：点事件右侧「确认」留痕）') : ''; }
      ov.querySelector('#mcSTotal').textContent = jobs.length;
      ov.querySelector('#mcSOk').textContent = statOk;
      ov.querySelector('#mcSOff').textContent = statOff;
      ov.querySelector('#mcSAlert').textContent = statAlert;
      ov.querySelector('#mcSBak').textContent = baks.length;
    } catch (e) { jobsEl.innerHTML = '<div class="mc-empty">加载失败</div>'; }
  }
  // 实时事件刷新
  const refreshOn = (() => {
    // 五路事件（状态/探测/告警/备份/重启）在同一探测周期内每台设备各发一条，
    // 直接逐条 load() 会造成 N 台设备每 30 秒 N 次整页全量重建（事件时间线滚动位置反复重置）。
    // 600ms 去抖把同批事件合并为一次刷新，语义仍是最终一致
    let t = null;
    return () => {
      if (t) clearTimeout(t);
      t = setTimeout(() => { t = null; if (document.body.contains(ov)) load(); }, 600);
    };
  })();
  // 接口流量 / 性能采样实时推送（回调在页渲染器内，关闭弹窗时统一退订）
  for (const off of pages.installStreams()) if (typeof off === 'function') mcSubs.push(off);
  if (window.topoMonitor) {
    for (const ch of ['onStatus', 'onProbe', 'onAlert', 'onBackup', 'onReboot']) {
      if (typeof window.topoMonitor[ch] === 'function') {
        const off = window.topoMonitor[ch](() => refreshOn());
        if (typeof off === 'function') mcSubs.push(off);
      }
    }
  }
  load();
  syncLinkStatus();   // 链路页首屏：拉一次主进程运行态（link 事件只推变化，历史状态要靠这次拉取）
}

// 对外保持原 monitorCore 的完整 API：配置域全部符号 + 自动取证 + 监控中心（兼容既有解构方）
TopoApp.features.monitorCore = Object.assign({}, TopoApp.features.monitorCfg, {
  autoEvidenceEnabled, setAutoEvidence, autoCollectEvidence, openMonitorCenter
});
Object.assign(TopoApp.fns, TopoApp.features.monitorCore);
})();
