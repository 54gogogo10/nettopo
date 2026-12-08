// @ts-check
/* ============================================================
 * NetTopo util-device.js —— 设备自定义字段、机柜视图、资产与巡检报表
 * 阶段 2 从 util.js 拆出：与 util.js 共享同一 TopoUtil 命名空间，
 * 由 index.html 按顺序加载（Node 侧由调用方按同一顺序 require）。
 * ============================================================ */
(function (global) {
'use strict';

const U = global.TopoUtil;
if (!U) throw new Error('util-device.js 必须在 util.js 之后加载');


/* ---------- 设备自定义字段（责任人 / 部门 / 资产编号 / 维保到期 / 机柜 / U 位 + 用户自定义） ----------
 * 字段定义（有哪些字段）存 localStorage；字段值存节点 n.fields = {key: value}，随工程/图纸持久化。
 * 用途：资产清单导出附加列、机柜 U 位视图（按「机柜」分组、按「U 位」摆放）。 */
U.DEFAULT_DEVICE_FIELDS = [
  { key: 'owner', label: '责任人', type: 'text' },
  { key: 'dept', label: '部门', type: 'text' },
  { key: 'asset', label: '资产编号', type: 'text' },
  { key: 'warranty', label: '维保到期', type: 'date' },
  { key: 'rack', label: '机柜', type: 'text' },
  { key: 'uPos', label: 'U 位', type: 'text' }
];
const DF_KEY_RE = /^[A-Za-z][A-Za-z0-9_-]{0,31}$/;
const DF_TYPES = ['text', 'date'];
/** 字段定义白名单重建：丢弃危险键（__proto__/constructor…）、非法键与重复键，最多 24 个 */
U.cleanDeviceFields = (raw) => {
  if (!Array.isArray(raw)) return [];
  const out = [], seen = new Set();
  for (const f of raw) {
    if (!f || typeof f !== 'object') continue;
    const key = String(f.key == null ? '' : f.key).trim();
    if (!DF_KEY_RE.test(key) || seen.has(key)) continue;
    if (key === '__proto__' || key === 'constructor' || key === 'prototype') continue;
    seen.add(key);
    out.push({
      key,
      label: String(f.label == null ? key : f.label).trim().slice(0, 24) || key,
      type: DF_TYPES.includes(f.type) ? f.type : 'text'
    });
    if (out.length >= 24) break;
  }
  return out;
};
/** 读字段定义（localStorage；无/非法时回落内置 6 项） */
U.loadDeviceFields = () => {
  let list = [];
  try { list = U.cleanDeviceFields(JSON.parse(localStorage.getItem('nettopo.deviceFields') || 'null')); }
  catch (e) { list = []; }
  U.deviceFieldsCache = list.length ? list : U.DEFAULT_DEVICE_FIELDS.map(x => Object.assign({}, x));
  return U.deviceFieldsCache;
};
U.deviceFields = () => (Array.isArray(U.deviceFieldsCache) && U.deviceFieldsCache.length) ? U.deviceFieldsCache : U.loadDeviceFields();
/** 保存字段定义；返回清洗后的列表 */
U.saveDeviceFields = (list) => {
  const clean = U.cleanDeviceFields(list);
  U.deviceFieldsCache = clean.length ? clean : U.DEFAULT_DEVICE_FIELDS.map(x => Object.assign({}, x));
  try { localStorage.setItem('nettopo.deviceFields', JSON.stringify(U.deviceFieldsCache)); } catch (e) { /* ignore */ }
  return U.deviceFieldsCache;
};
/** 节点自定义字段值清洗：键走同一白名单，值一律字符串 ≤200，空值不落盘（工程文件里的脏数据入口） */
U.cleanNodeFields = (raw) => {
  const out = {};
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return out;
  for (const [k, v] of Object.entries(raw)) {
    if (!DF_KEY_RE.test(k) || k === '__proto__' || k === 'constructor' || k === 'prototype') continue;
    const s = String(v == null ? '' : v).trim().slice(0, 200);
    if (s) out[k] = s;
  }
  return out;
};
U.getNodeField = (n, key) => (n && n.fields && typeof n.fields === 'object') ? String(n.fields[key] == null ? '' : n.fields[key]) : '';

/* ---------- 机柜 U 位视图（纯函数，Node 测试可调用） ---------- */
/** U 位解析：'12' → {u:12,span:1}；'12-14' / '12~14' / 'U12-14' → {u:12,span:3}；非法或越界返回 null */
U.parseUPos = (v, uHeight) => {
  const s = String(v == null ? '' : v).trim().toUpperCase().replace(/\s+/g, '');
  const m = /^U?(\d{1,3})(?:[-~至]U?(\d{1,3}))?$/.exec(s);
  if (!m) return null;
  const a = parseInt(m[1], 10), b = m[2] ? parseInt(m[2], 10) : a;
  if (!(a >= 1) || !(b >= a)) return null;
  const h = (parseInt(uHeight, 10) >= 1 && parseInt(uHeight, 10) <= 60) ? parseInt(uHeight, 10) : 42;
  if (a > h) return null;
  return { u: a, span: Math.min(b - a + 1, h - a + 1) };
};
/** 机柜视图数据：按「机柜」字段分组、按「U 位」摆放；缺机柜或 U 位的设备进 unplaced。
 *  opts: {uHeight(默认 42), rackField, uField}
 *  返回 {racks:[{name,uHeight,slots:[{u,span,node,conflicts}],used,free,devices,occupancy}], unplaced, conflicts, uHeight} */
U.buildRackView = (nodes, opts) => {
  opts = opts || {};
  const hIn = parseInt(opts.uHeight, 10);
  const uHeight = (hIn >= 1 && hIn <= 60) ? hIn : 42;
  const rackKey = opts.rackField || 'rack', uKey = opts.uField || 'uPos';
  const byRack = new Map();
  const unplaced = [];
  for (const n of (Array.isArray(nodes) ? nodes : [])) {
    if (!n) continue;
    const rack = U.getNodeField(n, rackKey).trim();
    const pos = U.parseUPos(U.getNodeField(n, uKey), uHeight);
    if (!rack || !pos) { unplaced.push(n); continue; }
    if (!byRack.has(rack)) byRack.set(rack, []);
    byRack.get(rack).push({ u: pos.u, span: pos.span, node: n, conflicts: [] });
  }
  const racks = [];
  let conflicts = 0;
  for (const [name, items] of byRack) {
    items.sort((a, b) => (a.u - b.u) || String(a.node.name).localeCompare(String(b.node.name), 'zh'));
    const occ = new Array(uHeight + 1).fill(null);
    for (const it of items) {
      const hit = [];
      for (let u = it.u; u < it.u + it.span && u <= uHeight; u++) if (occ[u]) hit.push(String(occ[u].node.name));
      it.conflicts = [...new Set(hit)];
      if (hit.length) conflicts++;
      for (let u = it.u; u < it.u + it.span && u <= uHeight; u++) if (!occ[u]) occ[u] = it;
    }
    const used = occ.filter(Boolean).length;
    racks.push({ name, uHeight, slots: items, used, free: uHeight - used, devices: items.length, occupancy: Math.round(used / uHeight * 100) });
  }
  racks.sort((a, b) => a.name.localeCompare(b.name, 'zh', { numeric: true }));
  return { racks, unplaced, conflicts, uHeight };
};

/* ---------- 巡检报告（纯函数，Node 测试可调用） ---------- */
/** 巡检数据 → 自包含可打印 HTML。data 各段可选（对应桥不可用时传 null，报告显示降级文案）：
 *  {genAt, appVersion, project, sheets, topo:{nodes,links},
 *   monitor:{total,online,offline,alerting,unacked,linksDown,jobs:[{name,host,state,probeOk,alert,cpu,mem,temp,fanMin,watts,backupAt}]},
 *   sla:{summaryText,devices,sampled,uptimePct,rows:[{name,host,uptimePct,outages,downtimeMs}]},
 *   backups:{items:[{device,host,count,lastAt}]},
 *   racks:{racks:[{name,uHeight,used,free,devices,occupancy}],unplaced:[names],conflicts},
 *   events:[{ts,name,type,level,detail}]}
 *  返回 {title, css, cssDark, body, html}：html 为完整文档；css/cssDark/body 供弹窗预览复用
 *  （样式以 .ir-doc 文档类 + .ir-wrap/.ir- 前缀全量作用域化，注入不污染主界面；cssDark 仅暗色主题生效） */
U.buildInspectionReport = (data) => {
  const d = data && typeof data === 'object' ? data : {};
  const esc = U.escHtml;
  const p2 = (n) => String(n).padStart(2, '0');
  const fmtTs = (t) => { const x = new Date(t); return Number.isFinite(x.getTime()) ? x.getFullYear() + '-' + p2(x.getMonth() + 1) + '-' + p2(x.getDate()) + ' ' + p2(x.getHours()) + ':' + p2(x.getMinutes()) : '—'; };
  const table = (head, rows, cls) => '<table' + (cls ? ' class="' + cls + '"' : '') + '><thead><tr>' + head.map(h => '<th>' + h + '</th>').join('') + '</tr></thead><tbody>'
    + (rows.length ? rows.map(r => '<tr>' + r.map(c => '<td>' + c + '</td>').join('') + '</tr>').join('') : '<tr><td colspan="' + head.length + '" class="ir-mut">（无数据）</td></tr>') + '</tbody></table>';
  const sec = (t, inner) => '<h2>' + t + '</h2>' + inner;
  const parts = [];
  // 1. 拓扑概况
  parts.push(sec('一、拓扑概况', '<div class="ir-cards">'
    + '<div class="ir-card"><b>' + esc(d.topo ? d.topo.nodes : '—') + '</b><span>设备</span></div>'
    + '<div class="ir-card"><b>' + esc(d.topo ? d.topo.links : '—') + '</b><span>连线</span></div>'
    + '<div class="ir-card"><b>' + esc(d.sheets != null ? d.sheets : '—') + '</b><span>图纸</span></div>'
    + '</div>'));
  // 2. 设备监控状态
  const mon = d.monitor;
  parts.push(sec('二、设备监控状态', mon
    ? '<div class="ir-cards">'
      + '<div class="ir-card"><b>' + esc(mon.total) + '</b><span>监控任务</span></div>'
      + '<div class="ir-card ok"><b>' + esc(mon.online) + '</b><span>在线</span></div>'
      + '<div class="ir-card bad"><b>' + esc(mon.offline) + '</b><span>离线</span></div>'
      + '<div class="ir-card warn"><b>' + esc(mon.alerting) + '</b><span>告警中</span></div>'
      + '<div class="ir-card"><b>' + esc(mon.linksDown) + '</b><span>链路中断</span></div>'
      + '<div class="ir-card"><b>' + esc(mon.unacked) + '</b><span>未确认事件</span></div>'
      + '</div>'
      + table(['设备', '主机', '状态', '在线', '告警', 'CPU', '内存', '温度', '最近备份'],
        (mon.jobs || []).map(j => [
          esc(j.name || j.deviceId || '—'), esc(j.host || '—'),
          esc(j.state === 'monitoring' ? '监控中' : j.state === 'error' ? '连接失败' : j.state || '—'),
          j.probeOk === false ? '<b class="ir-bad">离线</b>' : j.probeOk === true ? '<b class="ir-ok">在线</b>' : '—',
          j.alert ? '<b class="ir-bad">命中</b>' : '—',
          j.cpu != null ? esc(j.cpu) + '%' : '—',
          j.mem != null ? esc(j.mem) + '%' : '—',
          j.temp != null ? esc(j.temp) + '℃' : '—',
          j.backupAt ? esc(fmtTs(j.backupAt)) : '—'
        ]))
    : '<div class="ir-mut">监控数据需桌面版（Electron）环境。</div>'));
  // 3. 可用性（近 7 天）
  const sla = d.sla;
  parts.push(sec('三、可用性（近 7 天）', sla
    ? '<div class="ir-mut">汇总可用率 <b>' + esc(sla.summaryText || '（区间内无采样）') + '</b>（有采样 ' + esc(sla.sampled) + '/' + esc(sla.devices) + ' 台）</div>'
      + table(['设备', '管理地址', '可用率', '中断次数', '累计中断'],
        (sla.rows || []).map(r => [
          esc(r.name || '—'), esc(r.host || '—'),
          r.uptimePct == null ? '（无采样）' : esc(r.uptimePct) + '%',
          r.outages == null ? '（无明细）' : esc(r.outages),
          r.downtimeMs == null ? '（无明细）' : esc(Math.round(r.downtimeMs / 60000)) + ' 分钟'
        ]))
    : '<div class="ir-mut">可用性数据需桌面版（Electron）环境。</div>'));
  // 4. 配置备份概况
  const bks = d.backups;
  parts.push(sec('四、配置备份概况', bks
    ? table(['设备', '管理地址', '备份数', '最近备份'],
      (bks.items || []).map(b => [esc(b.device), esc(b.host), esc(b.count), b.lastAt ? esc(fmtTs(b.lastAt)) : '—']))
    : '<div class="ir-mut">配置备份需桌面版（Electron）环境。</div>'));
  // 5. 机柜占用
  const rk = d.racks;
  parts.push(sec('五、机柜占用', rk && rk.racks && rk.racks.length
    ? (rk.conflicts ? '<div class="ir-bad">存在 ' + esc(rk.conflicts) + ' 处 U 位重叠，请到「编辑 ▾ 机柜视图」核对。</div>' : '')
      + table(['机柜', '高度', '已用 U', '空闲 U', '设备数', '占用率'],
        rk.racks.map(r => [esc(r.name), r.uHeight + 'U', r.used, r.free, r.devices, r.occupancy + '%']))
      + (rk.unplaced && rk.unplaced.length ? '<div class="ir-mut">未上架（缺机柜或 U 位）：' + esc(rk.unplaced.join('、')) + '</div>' : '')
    : '<div class="ir-mut">没有设备填写「机柜」+「U 位」自定义字段。</div>'));
  // 6. 最近事件
  parts.push(sec('六、最近事件（最新 20 条）', (d.events && d.events.length)
    ? table(['时间', '设备', '类型', '等级', '详情'],
      d.events.slice(0, 20).map(e => [esc(fmtTs(e.ts)), esc(e.name || e.deviceId || '—'), esc(e.type || '—'), esc(e.level || '—'), esc(String(e.detail || '').slice(0, 120))]))
    : '<div class="ir-mut">暂无事件。</div>'));
  const title = '网络巡检报告';
  // 样式全部作用域化：文档级 .ir-doc（独立 HTML 挂在 <body>、弹窗预览挂在纸张容器）+ 内容级 .ir-wrap/.ir- 前缀——
  // 预览把 css 原样注入主文档，裸 body/table/th 选择器会污染主界面。
  // cssDark 仅供弹窗预览：html[data-theme=dark] 前缀限定，暗色主题下报告渲染暗色版、且主题切换即时生效；
  // 独立 HTML/打印产物不含它，保持浅色纸面（交付文档口径固定）。
  const css = [
    '.ir-doc{font:13px/1.7 "Microsoft YaHei",system-ui,sans-serif;color:#111;margin:26px;background:#fff}',
    '.ir-wrap h1{font-size:20px;margin:0 0 4px}',
    '.ir-wrap h2{font-size:15px;margin:22px 0 8px;border-bottom:2px solid #2563eb;padding-bottom:4px}',
    '.ir-meta{color:#555;font-size:12px;margin-bottom:14px}',
    '.ir-wrap table{border-collapse:collapse;width:100%;font-size:12px;margin-top:6px}',
    '.ir-wrap th,.ir-wrap td{border:1px solid #bbb;padding:5px 7px;text-align:left}',
    '.ir-wrap th{background:#f2f4f7} .ir-wrap td.num,.ir-wrap th.num{text-align:right;font-variant-numeric:tabular-nums}',
    '.ir-cards{display:flex;gap:10px;flex-wrap:wrap}',
    '.ir-card{border:1px solid #d5dbe3;border-radius:6px;padding:8px 14px;min-width:86px;text-align:center}',
    '.ir-card b{display:block;font-size:19px}',
    '.ir-card span{color:#666;font-size:11px}',
    '.ir-card.ok b{color:#15803d}.ir-card.bad b{color:#c00}.ir-card.warn b{color:#b45309}',
    '.ir-ok{color:#15803d}.ir-bad{color:#c00}.ir-mut{color:#666;font-size:12px;margin-top:6px}',
    '.ir-note{color:#666;font-size:11.5px;margin-top:16px;line-height:1.8;border-top:1px solid #ddd;padding-top:8px}'
  ].join('\n');
  const cssDark = [
    'html[data-theme="dark"] .ir-doc{background:var(--panel2);color:var(--text)}',
    'html[data-theme="dark"] .ir-wrap h2{border-bottom-color:var(--accent)}',
    'html[data-theme="dark"] .ir-meta,html[data-theme="dark"] .ir-wrap .ir-mut,html[data-theme="dark"] .ir-wrap .ir-note{color:var(--muted)}',
    'html[data-theme="dark"] .ir-wrap .ir-note{border-top-color:var(--border)}',
    'html[data-theme="dark"] .ir-wrap th,html[data-theme="dark"] .ir-wrap td{border-color:#334155}',
    'html[data-theme="dark"] .ir-wrap th{background:#1e293b}',
    'html[data-theme="dark"] .ir-card{border-color:#334155}',
    'html[data-theme="dark"] .ir-card span{color:var(--muted)}',
    'html[data-theme="dark"] .ir-card.ok b,html[data-theme="dark"] .ir-wrap .ir-ok{color:#4ade80}',
    'html[data-theme="dark"] .ir-card.bad b,html[data-theme="dark"] .ir-wrap .ir-bad{color:#f87171}',
    'html[data-theme="dark"] .ir-card.warn b{color:#fbbf24}'
  ].join('\n');
  const meta = '<div class="ir-meta">工程：' + esc(d.project || 'NetTopo 拓扑工程') + '　生成时间：' + esc(fmtTs(d.genAt)) + '　工具：' + esc(d.appVersion || '') + '</div>';
  const body = '<div class="ir-wrap"><h1>' + title + '</h1>' + meta + parts.join('') + '<div class="ir-note">口径说明：在线/离线来自「设备监控」在线探测最近一次结果；CPU/内存/温度为 SNMP 采集最近一次采样（未启用采集显示 —）；可用率按在线探测 10 分钟桶统计（近 7 天），中断明细超出保留期时如实标注；机柜占用来自设备自定义字段「机柜」「U 位」。本报告由 NetTopo 一键生成，数据取自本机。</div></div>';
  const html = '<!DOCTYPE html>\n<html lang="zh-CN"><head><meta charset="utf-8"/><title>' + title + ' ' + esc(fmtTs(d.genAt)) + '</title><style>\n' + css + '\n</style></head><body class="ir-doc">\n' + body + '\n</body></html>';
  return { title, css, cssDark, body, html };
};
/** 机柜立面 SVG（自包含字符串，可直接保存/打印）：U1 在底部、按 U 位向上堆叠。
 *  opts: {uH(每 U 像素高，默认 22), width(默认 420), title} */
/** 故障复盘报告（自包含 HTML，无脚本、无外链）：把一次故障的事件时间线、自动取证输出、
 *  受影响设备/链路、配置变化汇总成可交付的复盘材料，并留出根因/处置/改进项供值班人填写。
 *  data: {title,from,to,genAt,appVersion,events,evidence,impacts,links,configChanges,notes}
 *  返回 {title,css,cssDark,body,html}（与 U.buildInspectionReport 同口径，预览注入 css/cssDark）。 */
U.buildIncidentReport = (data) => {
  const d = data && typeof data === 'object' ? data : {};
  const esc = U.escHtml;
  const p2 = (n) => String(n).padStart(2, '0');
  const fmtTs = (t) => { const x = new Date(t); return Number.isFinite(x.getTime()) ? x.getFullYear() + '-' + p2(x.getMonth() + 1) + '-' + p2(x.getDate()) + ' ' + p2(x.getHours()) + ':' + p2(x.getMinutes()) + ':' + p2(x.getSeconds()) : '—'; };
  const levelName = { info: '提示', warning: '警告', critical: '严重', emergency: '紧急' };
  const typeName = {
    offline: '设备离线', recovery: '设备恢复', alert: '关键字告警', 'alert-clear': '告警解除',
    backup: '配置备份', 'backup-change': '配置有变化', 'backup-error': '备份失败', compliance: '合规违规',
    'if-down': '接口离线', 'if-up': '接口恢复', 'if-error': '接口错包', 'if-error-clear': '错包恢复', reboot: '设备重启',
    metric: '指标告警', 'metric-clear': '指标恢复', 'http-fail': 'HTTP 失败', 'http-ok': 'HTTP 恢复', cert: '证书告警', 'cert-clear': '证书恢复',
    trap: 'SNMP Trap', 'syslog-alert': 'Syslog 告警', deploy: '配置下发', 'deploy-error': '下发失败', proto: '三层邻居', 'proto-clear': '三层邻居恢复',
    'link-down': '链路中断', 'link-up': '链路恢复', 'alert-escalate': '告警升级'
  };
  const events = (Array.isArray(d.events) ? d.events : []).slice().sort((a, b) => (a.ts - b.ts));
  const evidence = Array.isArray(d.evidence) ? d.evidence : [];
  const impacts = Array.isArray(d.impacts) ? d.impacts : [];
  const links = Array.isArray(d.links) ? d.links : [];
  const configChanges = Array.isArray(d.configChanges) ? d.configChanges : [];
  const from = Number(d.from) || (events.length ? events[0].ts : Date.now());
  const to = Number(d.to) || (events.length ? events[events.length - 1].ts : Date.now());
  const durMin = Math.max(0, Math.round((to - from) / 60000));
  const durText = durMin >= 1440 ? Math.round(durMin / 144) / 10 + ' 天' : durMin >= 60 ? Math.round(durMin / 6) / 10 + ' 小时' : durMin + ' 分钟';
  let topLevel = 'info';
  const rank = { info: 0, warning: 1, critical: 2, emergency: 3 };
  for (const e of events) if (rank[e.level] != null && rank[e.level] > rank[topLevel]) topLevel = e.level;
  const devices = new Set();
  for (const e of events) { if (e.name || e.host) devices.add(e.name || e.host); }
  for (const x of impacts) { if (x.name || x.host) devices.add(x.name || x.host); }

  const table = (head, rows, cls) => '<table' + (cls ? ' class="' + cls + '"' : '') + '><thead><tr>' + head.map(h => '<th>' + h + '</th>').join('') + '</tr></thead><tbody>'
    + (rows.length ? rows.map(r => '<tr>' + r.map(c => '<td>' + c + '</td>').join('') + '</tr>').join('') : '<tr><td colspan="' + head.length + '" class="inc-mut">（无数据）</td></tr>') + '</tbody></table>';
  const sec = (t, inner) => '<h2>' + t + '</h2>' + inner;
  const parts = [];

  parts.push(sec('一、事件概要', '<div class="inc-cards">'
    + '<div class="inc-card"><b>' + esc(events.length) + '</b><span>事件</span></div>'
    + '<div class="inc-card"><b>' + esc(devices.size) + '</b><span>涉及设备</span></div>'
    + '<div class="inc-card"><b>' + esc(evidence.length) + '</b><span>取证份数</span></div>'
    + '<div class="inc-card ' + (topLevel === 'emergency' || topLevel === 'critical' ? 'bad' : (topLevel === 'warning' ? 'warn' : 'ok')) + '"><b>' + esc(levelName[topLevel] || topLevel) + '</b><span>最高等级</span></div>'
    + '<div class="inc-card"><b>' + esc(durText) + '</b><span>时间跨度</span></div>'
    + '</div>'
    + '<div class="inc-meta-line">统计窗口：' + esc(fmtTs(from)) + ' ~ ' + esc(fmtTs(to)) + '</div>'));

  parts.push(sec('二、事件时间线', events.length
    ? table(['时间', '等级', '设备', '类型', '详情', '确认'],
      events.map(e => [
        esc(fmtTs(e.ts)),
        '<span class="inc-lv ' + esc(e.level || 'info') + '">' + esc(levelName[e.level] || e.level || '—') + '</span>',
        esc(e.name || e.host || '—'),
        esc(typeName[e.type] || e.type || '—'),
        esc(String(e.detail || '').slice(0, 300)),
        e.ackAt ? '已确认 ' + esc(fmtTs(e.ackAt)) + (e.ackNote ? '（' + esc(e.ackNote) + '）' : '') : '未确认'
      ]))
    : '<div class="inc-mut">窗口内没有事件。</div>'));

  parts.push(sec('三、告警时刻取证', evidence.length
    ? evidence.map(ev => '<div class="inc-ev">'
      + '<div class="inc-ev-head"><b>' + esc(ev.name || ev.deviceId || '设备') + '</b>'
      + '<span>' + esc(ev.host || '') + ' · 事件 ' + esc(fmtTs(ev.eventTs)) + ' · ' + esc(typeName[ev.eventType] || ev.eventType || '事件') + '</span>'
      + '<span class="' + (ev.ok ? 'inc-ok' : 'inc-bad') + '">' + (ev.ok ? '取证成功' : '取证失败' + (ev.error ? '：' + esc(ev.error) : '')) + '</span></div>'
      + (ev.commands || []).map(c => '<div class="inc-cmd">' + esc(c.cmd || '（未记录命令）') + '</div>'
        + '<pre class="inc-pre">' + esc(String(c.text || '').slice(0, 20000)) + (String(c.text || '').length > 20000 ? '\n…（报告内截断，完整内容见取证库）' : '') + '</pre>').join('')
      + '</div>').join('')
    : '<div class="inc-mut">本次故障没有自动取证记录。可在「告警等级与提示音 / 取证设置」确认自动取证已开启，或手动在事件上补采。</div>'));

  parts.push(sec('四、受影响设备与链路', (impacts.length || links.length)
    ? (impacts.length ? table(['设备', '管理地址', '类型', '影响说明'],
      impacts.map(x => [esc(x.name || '—'), esc(x.host || '—'), esc(x.type || '—'), esc(x.reason || '—')])) : '')
      + (links.length ? table(['链路任务', '状态', '断点', '最近错误'],
        links.map(l => [esc(l.name || l.key || '—'), esc(l.state || '—'), esc((l.brokenFrom || '—') + ' → ' + (l.brokenTarget || '—')), esc(String(l.lastError || '').slice(0, 200))])) : '')
    : '<div class="inc-mut">窗口内没有持续中的受影响设备或链路（或未配置监控）。</div>'));

  parts.push(sec('五、期间配置变化', configChanges.length
    ? table(['时间', '设备', '变化'], configChanges.map(c => [esc(fmtTs(c.ts)), esc(c.name || '—'), esc(String(c.detail || '').slice(0, 300))]))
    : '<div class="inc-mut">窗口内没有配置变化事件。</div>'));

  parts.push(sec('六、根因与处置（由值班人填写）', ''
    + '<div class="inc-field"><b>根因判断</b><div class="inc-lines"></div></div>'
    + '<div class="inc-field"><b>处置过程</b><div class="inc-lines"></div></div>'
    + '<div class="inc-field"><b>改进项 / 待办</b><div class="inc-lines"></div></div>'
    + '<div class="inc-mut">打印后手写，或在 Word / 文档工具中补齐。</div>'));

  const title = String(d.title || '网络故障复盘报告').slice(0, 120);
  const css = [
    '.inc-doc{font:13px/1.7 "Microsoft YaHei",system-ui,sans-serif;color:#111;margin:26px;background:#fff}',
    '.inc-wrap h1{font-size:20px;margin:0 0 4px}',
    '.inc-wrap h2{font-size:15px;margin:22px 0 8px;border-bottom:2px solid #dc2626;padding-bottom:4px}',
    '.inc-meta{color:#555;font-size:12px;margin-bottom:14px}',
    '.inc-meta-line{color:#555;font-size:12px;margin-top:6px}',
    '.inc-wrap table{border-collapse:collapse;width:100%;font-size:12px;margin-top:6px}',
    '.inc-wrap th,.inc-wrap td{border:1px solid #bbb;padding:5px 7px;text-align:left;vertical-align:top}',
    '.inc-wrap th{background:#f2f4f7}',
    '.inc-cards{display:flex;gap:10px;flex-wrap:wrap}',
    '.inc-card{border:1px solid #d5dbe3;border-radius:6px;padding:8px 14px;min-width:86px;text-align:center}',
    '.inc-card b{display:block;font-size:19px}',
    '.inc-card span{color:#666;font-size:11px}',
    '.inc-card.ok b{color:#15803d}.inc-card.bad b{color:#c00}.inc-card.warn b{color:#b45309}',
    '.inc-ok{color:#15803d}.inc-bad{color:#c00}.inc-mut{color:#666;font-size:12px;margin-top:6px}',
    '.inc-lv{font-weight:600}.inc-lv.emergency{color:#c00}.inc-lv.critical{color:#d9480f}.inc-lv.warning{color:#b45309}.inc-lv.info{color:#555}',
    '.inc-ev{border:1px solid #d5dbe3;border-radius:6px;padding:8px 10px;margin:10px 0}',
    '.inc-ev-head{display:flex;gap:12px;align-items:baseline;flex-wrap:wrap;margin-bottom:4px}',
    '.inc-ev-head span{color:#555;font-size:12px}',
    '.inc-cmd{font-family:Consolas,monospace;font-size:11.5px;color:#334155;margin:8px 0 2px}',
    '.inc-pre{background:#f8fafc;border:1px solid #d5dbe3;border-radius:4px;padding:8px;font:11.5px/1.5 Consolas,monospace;white-space:pre-wrap;word-break:break-all;margin:0;max-height:420px;overflow:auto}',
    '.inc-field{border:1px solid #d5dbe3;border-radius:6px;padding:8px 10px;margin:8px 0}',
    '.inc-field b{font-size:12.5px}',
    '.inc-lines{height:62px;margin-top:6px;background:repeating-linear-gradient(to bottom,transparent 0,transparent 27px,#e5e7eb 27px,#e5e7eb 28px)}',
    '.inc-note{color:#666;font-size:11.5px;margin-top:16px;line-height:1.8;border-top:1px solid #ddd;padding-top:8px}'
  ].join('\n');
  const cssDark = [
    'html[data-theme="dark"] .inc-doc{background:var(--panel2);color:var(--text)}',
    'html[data-theme="dark"] .inc-wrap h2{border-bottom-color:#f87171}',
    'html[data-theme="dark"] .inc-meta,html[data-theme="dark"] .inc-wrap .inc-mut,html[data-theme="dark"] .inc-wrap .inc-note,html[data-theme="dark"] .inc-meta-line{color:var(--muted)}',
    'html[data-theme="dark"] .inc-wrap .inc-note{border-top-color:var(--border)}',
    'html[data-theme="dark"] .inc-wrap th,html[data-theme="dark"] .inc-wrap td,html[data-theme="dark"] .inc-card,html[data-theme="dark"] .inc-ev,html[data-theme="dark"] .inc-field{border-color:#334155}',
    'html[data-theme="dark"] .inc-wrap th{background:#1e293b}',
    'html[data-theme="dark"] .inc-pre{background:#0f172a;border-color:#334155;color:#e2e8f0}',
    'html[data-theme="dark"] .inc-lines{background:repeating-linear-gradient(to bottom,transparent 0,transparent 27px,#334155 27px,#334155 28px)}'
  ].join('\n');
  const meta = '<div class="inc-meta">窗口：' + esc(fmtTs(from)) + ' ~ ' + esc(fmtTs(to)) + '　生成时间：' + esc(fmtTs(Number(d.genAt) || Date.now())) + '　工具：' + esc(d.appVersion || '') + '</div>';
  const body = '<div class="inc-wrap"><h1>' + esc(title) + '</h1>' + meta + parts.join('')
    + '<div class="inc-note">口径说明：时间线来自本机事件记录（受时间线容量上限滚动淘汰）；取证为告警触发时自动执行的<b>只读</b>命令输出，设备不可达或未开启自动取证时如实为空；取证文本与配置变化均可能含敏感信息，外发前请复核。本报告由 NetTopo 生成，数据取自本机。</div></div>';
  const html = '<!DOCTYPE html>\n<html lang="zh-CN"><head><meta charset="utf-8"/><title>' + esc(title) + ' ' + esc(fmtTs(Number(d.genAt) || Date.now())) + '</title><style>\n' + css + '\n</style></head><body class="inc-doc">\n' + body + '\n</body></html>';
  return { title, css, cssDark, body, html };
};

U.buildRackSvg = (rack, opts) => {
  opts = opts || {};
  const esc = (s) => U.escHtml(String(s == null ? '' : s));
  const uH = (parseInt(opts.uH, 10) >= 8 && parseInt(opts.uH, 10) <= 60) ? parseInt(opts.uH, 10) : 22;
  const W = (parseInt(opts.width, 10) >= 200 && parseInt(opts.width, 10) <= 1200) ? parseInt(opts.width, 10) : 420;
  const H = (rack && rack.uHeight) || 42;
  const padT = 34, padB = 10;
  const bodyH = H * uH;
  const totalH = padT + bodyH + padB;
  const left = 46, right = 12;
  const bw = W - left - right;
  const parts = [];
  parts.push('<svg xmlns="http://www.w3.org/2000/svg" width="' + W + '" height="' + totalH + '" viewBox="0 0 ' + W + ' ' + totalH + '">');
  parts.push('<rect x="0" y="0" width="' + W + '" height="' + totalH + '" fill="#ffffff"/>');
  parts.push('<text x="' + (left) + '" y="20" font-family="sans-serif" font-size="14" font-weight="700" fill="#0f172a">' + esc((opts.title || '机柜') + ' · ' + ((rack && rack.name) || '')) + '</text>');
  parts.push('<text x="' + (W - right) + '" y="20" text-anchor="end" font-family="sans-serif" font-size="11" fill="#64748b">' + H + 'U · 已用 ' + ((rack && rack.used) || 0) + 'U / 空闲 ' + ((rack && rack.free) || 0) + 'U</text>');
  parts.push('<rect x="' + left + '" y="' + padT + '" width="' + bw + '" height="' + bodyH + '" fill="#f8fafc" stroke="#94a3b8" stroke-width="1.5" rx="4"/>');
  // U 刻度线（每 U 一条，U 号标在左侧）
  for (let u = 1; u <= H; u++) {
    const y = padT + (H - u) * uH;
    parts.push('<line x1="' + left + '" y1="' + y + '" x2="' + (left + bw) + '" y2="' + y + '" stroke="#e2e8f0" stroke-width="1"/>');
    parts.push('<text x="' + (left - 6) + '" y="' + (y + uH / 2 + 4) + '" text-anchor="end" font-family="sans-serif" font-size="9" fill="#94a3b8">' + u + 'U</text>');
  }
  for (const it of ((rack && rack.slots) || [])) {
    const n = it.node || {};
    const yTop = padT + (H - (it.u + it.span - 1)) * uH;
    const hgt = it.span * uH;
    const color = (U.getType(n.type) || {}).c1 || '#8fa0b8'; // getType 返回 c1/c2/stroke，没有 color 字段
    const bad = (it.conflicts || []).length > 0;
    parts.push('<rect x="' + (left + 3) + '" y="' + (yTop + 2) + '" width="' + (bw - 6) + '" height="' + (hgt - 4) + '" rx="3" fill="' + esc(color) + '" fill-opacity="0.18" stroke="' + (bad ? '#dc2626' : esc(color)) + '" stroke-width="' + (bad ? 2 : 1) + '"/>');
    const label = String(n.name || '') + (n.model ? ' · ' + n.model : '');
    parts.push('<text x="' + (left + 10) + '" y="' + (yTop + Math.min(hgt / 2 + 4, hgt - 6)) + '" font-family="sans-serif" font-size="11.5" font-weight="600" fill="#0f172a">' + esc(label.slice(0, 42)) + '</text>');
    const sub = (U.getType(n.type) || {}).label || '';
    if (sub && hgt >= 26) parts.push('<text x="' + (left + 10) + '" y="' + (yTop + Math.min(hgt / 2 + 19, hgt - 6)) + '" font-family="sans-serif" font-size="10" fill="#475569">' + esc(sub) + '</text>');
    parts.push('<text x="' + (left + bw - 8) + '" y="' + (yTop + 15) + '" text-anchor="end" font-family="sans-serif" font-size="10" fill="#475569">' + it.u + 'U' + (it.span > 1 ? '-' + (it.u + it.span - 1) + 'U' : '') + '</text>');
    if (bad) parts.push('<text x="' + (left + bw - 8) + '" y="' + (yTop + hgt - 6) + '" text-anchor="end" font-family="sans-serif" font-size="9.5" fill="#dc2626">与 ' + esc((it.conflicts || []).join('、').slice(0, 24)) + ' 位置重叠</text>');
  }
  parts.push('</svg>');
  return parts.join('\n');
};

/* ---------- 资产清单行构建（导出 Excel/CSV 用；纯函数，Node 测试可调用） ---------- */
U.buildInventoryRows = (nodes, monStatus, backupInfo) => {
  nodes = Array.isArray(nodes) ? nodes : [];
  monStatus = monStatus || {};
  backupInfo = backupInfo || {}; // 设备名 -> { lastAt, count }
  const label = (t) => {
    const def = U.TYPES[t] || U.TYPES.other;
    const ct = (Array.isArray(U.customTypes) ? U.customTypes : []).find(x => x && x.key === t);
    return (ct && ct.label) || def.label || String(t || 'other');
  };
  const rows = [['设备名', '类型', '管理地址', '设备型号', '软件版本', '备注', '监控状态', '最近配置备份', '备份份数']
    .concat(U.deviceFields().map(f => f.label))];
  for (const n of nodes) {
    if (!n) continue;
    const st = monStatus[n.id] || {};
    const bi = backupInfo[n.name] || backupInfo[n.id] || {};
    const mgmts = U.nodeMgmts(n);
    rows.push([
      String(n.name || ''),
      label(n.type),
      (mgmts.length ? mgmts : [n.mgmt]).filter(Boolean).join(' / '),
      String(n.model || ''),
      String(n.osver || ''),
      String(n.note || ''),
      String(st.text || st.state || '未监控'),
      bi.lastAt ? U.fmtDate(new Date(bi.lastAt)) : '',
      bi.count != null ? String(bi.count) : ''
    ].concat(U.deviceFields().map(f => U.getNodeField(n, f.key))));
  }
  return rows;
};


})(typeof globalThis !== 'undefined' ? globalThis : this);
