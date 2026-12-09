// @ts-check
/* ============================================================
 * NetTopo app-proto-trace.js —— MAC/ARP 终端定位与 IP 地址管理（IPAM / 实网核对）
 * 阶段 4 从 app-proto.js 拆出；依赖 app-core.js 的共享状态与晚绑定桥。
 * ============================================================ */
(function () {
'use strict';
const { U, $, state, Layout } = TopoApp.core;
// 仍留在 app.js 的公共函数：晚绑定，调用时再解析（见 app-core.js 的 late 代理）
const { toast, bindCredPicker, bindCredPool, centerOn, credOptionsHtml, credPickerHtml, credPoolHtml,
        deployTargetsOf, hydrateCredPickers, monitorCredOf, normalizeMonitorHosts, openConfigDeploy,
        pushUndo, refreshAll, refreshPanel, rememberTrustedFp, saveGraph, select, trustedFpOf,
        getCredCache } = TopoApp.late;

/* ================= MAC/ARP 终端定位 =================
 * 输入 IP 或 MAC，并发 SSH/Telnet 采集范围内设备的 ARP / MAC 地址表（凭据取自各设备监控配置，
 * 无则用弹窗内的备用账号），U.traceMacHops 沿拓扑逐跳追踪到接入端口并高亮。 */
const MAC_TRACE_CMDS = {
  auto: ['display arp', 'display mac-address', 'show ip arp', 'show mac address-table', 'show mac-address-table', 'ip neigh'],
  huawei: ['screen-length 0 temporary', 'display arp', 'display mac-address'],
  h3c: ['screen-length disable', 'display arp', 'display mac-address'],
  cisco: ['terminal length 0', 'show ip arp', 'show mac address-table'],
  linux: ['ip neigh']
};
function openMacTrace(prefill) {
  const renderer = TopoApp.core.renderer;
  if (!(window.topoShell && window.topoShell.runOneShot)) { toast('MAC/ARP 定位需要桌面版（Electron）环境'); return; }
  const cands = state.nodes
    .filter(n => U.nodeMgmts(n).length || normalizeMonitorHosts(state.monitorCfg[n.id]).length)
    .map(n => ({ node: n, cred: monitorCredOf(n.id) }));
  if (!cands.length) { toast('当前没有配置管理地址或监控凭据的设备：先为设备填写管理地址'); return; }
  const root = $('#modalRoot');
  const ov = document.createElement('div');
  ov.className = 'overlay';
  ov.innerHTML = `
    <div class="modal" role="dialog" style="width:860px;height:80vh;display:flex;flex-direction:column">
      <h3>MAC / ARP 终端定位</h3>
      <div class="m-sub">输入终端的 <b>IP 或 MAC 地址</b>，软件并发登录范围内设备采集 ARP / MAC 地址表，沿拓扑逐跳追踪到<b>接入端口</b>并高亮。凭据优先取各设备「设备监控」里保存的账号；未保存的设备用下方备用账号（留空则跳过）。只读查询，不修改设备。</div>
      <div class="frow" style="display:flex;gap:8px;align-items:flex-end;flex-wrap:wrap">
        <div class="frow" style="flex:1;margin-bottom:0"><label>目标 IP / MAC</label>
          <input id="mtTarget" type="text" placeholder="如 192.168.1.87 或 a4bb-6d11-2233" value="${U.escHtml(String(prefill || ''))}" spellcheck="false" autocomplete="off"/>
        </div>
        <div class="frow" style="margin:0"><label>厂家</label>
          <select id="mtVendor"><option value="auto">自动尝试</option><option value="huawei">华为 VRP</option><option value="h3c">H3C Comware</option><option value="cisco">思科 IOS</option><option value="linux">Linux</option></select>
        </div>
        ${credPickerHtml('mt', getCredCache() || [])}
        <button type="button" class="tb primary" id="mtRun"><i class="ic" data-ic="search"></i>开始定位</button>
      </div>
      <div class="frow" style="display:flex;gap:8px;align-items:center">
        <span id="mtHint" class="m-sub" style="margin:0;flex:1">采集范围（勾选要登录查询的设备，默认勾选已保存凭据的）：</span>
        <label style="display:flex;align-items:center;gap:4px;margin:0"><input id="mtAll" type="checkbox"/>全选</label>
      </div>
      <div id="mtDevs" style="max-height:140px;overflow:auto;border:1px solid var(--border);border-radius:8px;padding:6px 10px;font-size:12.5px;display:flex;flex-wrap:wrap;gap:4px 14px"></div>
      <div id="mtResult" style="flex:1;overflow:auto;border-top:1px solid var(--border);padding-top:8px;min-height:120px;margin-top:8px"><div class="bk-empty">填写目标后点「开始定位」。</div></div>
      <div class="m-actions">
        <button type="button" class="tb" data-act="close">关闭</button>
      </div>
    </div>`;
  root.appendChild(ov);
  ov.tabIndex = -1; ov.focus();
  const close = () => ov.remove();
  ov.addEventListener('pointerdown', (e) => { if (e.target === ov) close(); });
  ov.addEventListener('keydown', (e) => { if (e.key === 'Escape') { e.stopPropagation(); close(); } });
  ov.querySelector('[data-act=close]').onclick = close;
  const devsEl = ov.querySelector('#mtDevs');
  devsEl.innerHTML = cands.map((c, i) => {
    const host = c.cred ? c.cred.host : U.nodeMgmts(c.node)[0] || '';
    const mark = c.cred ? '<span style="color:var(--ok,#22c55e)" title="使用监控配置里保存的凭据">●</span>'
      : (host ? '<span style="color:#f59e0b" title="无保存凭据，将使用备用账号">●</span>' : '<span style="color:var(--danger)" title="无管理地址，不可查询">✕</span>');
    return `<label style="display:flex;align-items:center;gap:4px"><input type="checkbox" data-idx="${i}" ${c.cred && host ? 'checked' : ''}/> ${mark} ${U.escHtml(c.node.name)}<span style="opacity:.6">（${U.escHtml(host || '无地址')}）</span></label>`;
  }).join('');
  ov.querySelector('#mtAll').addEventListener('change', (e) => {
    devsEl.querySelectorAll('input[type=checkbox]').forEach(cb => { cb.checked = e.target.checked; });
  });
  const resultEl = ov.querySelector('#mtResult');
  const hintEl = ov.querySelector('#mtHint');
  const runBtn = ov.querySelector('#mtRun');
  const mtCred = bindCredPicker(ov, 'mt');
  hydrateCredPickers(ov);
  const queryResults = {};   // nodeId → parseArpMacTables 结果（跨「继续查询」轮次累积）
  let lastUnqueried = [];    // 上一轮定位中「拓扑下游存在但未采集」的设备，供「继续查询下游」增量采集
  const nameOf = (id) => { const n = state.nodes.find(x => x.id === id); return n ? n.name : id; };
  /** 采集一组设备（并发 2）：返回 {got, fails}；fb 为凭据选择器（档案 → credId / 手填账号口令） */
  const collectDevices = async (items, vendor, fb) => {
    const got = [], fails = [];
    const CONC = 2;
    for (let i = 0; i < items.length; i += CONC) {
      const batch = items.slice(i, i + CONC);
      await Promise.all(batch.map(async (c) => {
        const host = c.cred ? c.cred.host : (U.nodeMgmts(c.node)[0] || '');
        if (!host || (!c.cred && !fb.any())) { fails.push(c.node.name + '（无凭据，跳过）'); return; }
        const proto = c.cred ? c.cred.protocol : 'ssh';
        try {
          hintEl.textContent = '采集中：' + c.node.name + '（' + host + '）…';
          const p = { host, commands: MAC_TRACE_CMDS[vendor] || MAC_TRACE_CMDS.auto };
          if (c.cred) {
            // 设备自身「设备监控」里的凭据优先（原有语义不变）
            p.protocol = proto;
            p.port = c.cred.port ? c.cred.port : (proto === 'telnet' ? 23 : 22);
            p.username = c.cred.username;
            p.password = c.cred.password;
          } else {
            // 回退到凭据选择器：选中档案时只给 credId，协议/端口由主进程按档案补齐
            Object.assign(p, fb.patch());
          }
          p.expectFp = trustedFpOf(host, p.port || (proto === 'telnet' ? 23 : 22));
          const r = await window.topoShell.runOneShot(p);
          if (r.fingerprint && r.fingerprint.fp) rememberTrustedFp(r.fingerprint.host || host, r.fingerprint.port, r.fingerprint.fp);
          const text = (r.outputs || []).map(o => o.text).join('\n');
          const t = U.parseArpMacTables(text);
          if (t.arp.length || t.mac.length) { queryResults[c.node.id] = t; got.push(c.node.name); }
          else fails.push(c.node.name + '（未解析到 ARP/MAC 表' + (r.ok ? '' : '：' + (r.error || '')) + '）');
        } catch (e) { fails.push(c.node.name + '（' + String((e && e.message) || e) + '）'); }
      }));
    }
    return { got, fails };
  };
  /** 执行定位：目标解析 → trace → 渲染结果 + 画布高亮（terminal 金色/脉冲） */
  const runTrace = () => {
    const raw = ov.querySelector('#mtTarget').value.trim();
    if (!raw) { toast('请填写目标 IP 或 MAC'); return false; }
    const isMacLike = U.normMac(raw);
    const target = isMacLike ? { mac: raw } : { ip: raw };
    const t = U.traceMacHops(state.nodes, state.links, queryResults, target);
    if (!t.ok) { resultEl.innerHTML = '<div class="ipam-conflict">' + U.escHtml(t.error || '定位失败') + '</div>'; return false; }
    lastUnqueried = t.unqueried.slice();
    // 画布高亮：全部 sighting 设备 + 经过的连线；接入端口候选定位脉冲
    const nodeIds = [...new Set(t.sightings.map(s => s.nodeId).concat(t.selfHits))];
    const linkIds = [...new Set(t.sightings.flatMap(s => s.next.map(n => n.linkId)))];
    renderer.highlightPath(nodeIds, linkIds);
    const srcName = { arp: 'ARP', mac: 'MAC表', 'arp-mac': 'ARP' };
    const rows = t.sightings.map(s => {
      const nx = s.next.map(n => U.escHtml(nameOf(n.nodeId))).join('、');
      return `<tr><td>${U.escHtml(nameOf(s.nodeId))}</td><td>${U.escHtml(s.ifn || '（未识别）')}</td><td>${U.escHtml(s.vlan || '—')}</td><td>${srcName[s.source] || s.source}</td><td>${s.terminal ? '<b style="color:#f59e0b">接入端口</b>' : U.escHtml(nx || '—')}</td></tr>`;
    }).join('');
    let html = '';
    if (t.selfHits.length) html += '<div class="comp-total">目标 IP 是设备 <b>' + U.escHtml(t.selfHits.map(nameOf).join('、')) + '</b> 自身的管理地址</div>';
    html += `<div class="comp-total">目标 <b>${U.escHtml(raw)}</b>${t.mac && !isMacLike ? '（MAC ' + U.escHtml(t.mac) + '）' : ''}：共 <b>${t.sightings.length}</b> 处命中</div>`;
    if (rows) html += `<table class="nb-table"><tr><th>设备</th><th>接口</th><th>VLAN</th><th>来源</th><th>下一跳</th></tr>${rows}</table>`;
    if (t.terminals.length) {
      html += '<div class="comp-total">接入端口候选：<b style="color:#f59e0b">' + t.terminals.map(x => U.escHtml(nameOf(x.nodeId) + ' ' + (x.ifn || '?'))).join('；') + '</b></div>';
      const first = t.terminals[0];
      renderer.flash('node', first.nodeId);
      centerOn('node', first.nodeId);
    } else if (t.unqueried.length) {
      html += '<div class="ipam-conflict">下游还有未查询的设备：' + U.escHtml(t.unqueried.map(nameOf).join('、')) +
        ' <button type="button" class="tb" id="mtMore">继续查询下游</button></div>';
    } else if (t.sightings.length) {
      html += '<div class="bk-empty">命中的接口均未连到其他已查询设备：若下游设备不在采集范围，请勾选后重新定位。</div>';
    }
    html += '<div class="bk-empty">已画布高亮全部命中设备与链路。</div>';
    resultEl.innerHTML = html;
    const moreBtn = resultEl.querySelector('#mtMore');
    if (moreBtn) moreBtn.onclick = async () => {
      const vendor = ov.querySelector('#mtVendor').value;
      const items = lastUnqueried.map(id => cands.find(c => c.node.id === id)).filter(Boolean);
      if (!items.length) { toast('没有可继续查询的下游设备'); return; }
      runBtn.disabled = true;
      resultEl.innerHTML = '<div class="bk-empty">继续采集下游设备…</div>';
      await collectDevices(items, vendor, mtCred);
      runBtn.disabled = false;
      runTrace();
    };
    refreshPanel();
    return true;
  };
  runBtn.onclick = async () => {
    const vendor = ov.querySelector('#mtVendor').value;
    const items = devsEl.querySelectorAll('input[type=checkbox]');
    const chosen = [...items].filter(cb => cb.checked).map(cb => cands[+cb.dataset.idx]).filter(Boolean);
    if (!chosen.length) { toast('请勾选至少一台要查询的设备'); return; }
    runBtn.disabled = true;
    resultEl.innerHTML = '<div class="bk-empty">采集中…（并发 2 台，每台执行 ' + (MAC_TRACE_CMDS[vendor] || MAC_TRACE_CMDS.auto).length + ' 条只读命令）</div>';
    const { got, fails } = await collectDevices(chosen, vendor, mtCred);
    hintEl.textContent = '采集完成：成功 ' + got.length + ' 台' + (fails.length ? '，失败 ' + fails.length + ' 台' : '');
    runTrace();
    runBtn.disabled = false;
  };
  setTimeout(() => { if (document.body.contains(ov)) ov.querySelector('#mtTarget').focus(); }, 250);
}

/* ================= IP 地址管理（地址清单 / 网段汇总 / 冲突检测） =================
 * 从管理口与接口总表聚合全部 IPv4 地址：按网段汇总容量与利用率，检测跨设备同 IP 冲突。
 * 只读视图 + CSV 导出，不修改拓扑数据。 */
function openIpam() {
  const data = U.buildIpamData(state.nodes, state.links);
  if (!data.addrs.length) { toast('当前没有可管理的 IP 地址：先为设备配置管理口或接口 IP'); return; }
  const root = $('#modalRoot');
  const ov = document.createElement('div');
  ov.className = 'overlay';
  const conflictN = data.conflicts.length;
  ov.innerHTML = `
    <div class="modal" role="dialog" style="width:1040px;height:82vh;display:flex;flex-direction:column">
      <h3>IP 地址管理</h3>
      <div class="m-sub">共 <b>${data.addrs.length}</b> 个地址（管理口 + 接口，去重后）、<b>${data.subnets.length}</b> 个网段；<b style="color:${conflictN ? 'var(--danger)' : 'inherit'}">${conflictN} 个 IP 存在多处使用</b>（同设备同 IP 已自动去重）。利用率 = 已用地址 / 网段可用容量。</div>
      <div id="ipamConflicts" style="margin:4px 0">${conflictN ? `
        <div class="ipam-conflict"><b>⚠ IP 冲突：</b>${data.conflicts.map(c =>
          `<span class="ipam-cip" title="${U.escHtml(c.entries.map(e => e.device + '（' + e.source + ' ' + (e.iface || '—') + '）').join('，'))}">${U.escHtml(c.ip)}${c.crossDevice ? '（跨设备）' : ''}</span>`).join(' ')}</div>` : ''}
      </div>
      <div class="frow" style="display:flex;gap:10px;align-items:center;margin-bottom:6px">
        <div class="mc-tabs" style="margin:0">
          <button type="button" class="mc-tab on" data-pane="subnets">网段汇总</button>
          <button type="button" class="mc-tab" data-pane="addrs">地址清单</button>
        </div>
        <input id="ipamFilter" type="text" placeholder="筛选：网段 / 设备 / IP / 接口…" style="flex:1"/>
      </div>
      <div id="ipamBody" style="flex:1;overflow:auto;border-top:1px solid var(--border);padding-top:6px"></div>
      <div class="m-actions">
        <button type="button" class="tb" data-act="audit">实网核对（存活扫描 + ARP/MAC 比对）…</button>
        <button type="button" class="tb" data-act="csv">导出 CSV</button>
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
  const bodyEl = ov.querySelector('#ipamBody');
  const filterEl = ov.querySelector('#ipamFilter');
  let pane = 'subnets';
  const bar = (pct) => {
    const color = pct >= 90 ? 'var(--danger)' : pct >= 75 ? '#f59e0b' : 'var(--ok, #22c55e)';
    return `<span class="ipam-bar" title="利用率 ${pct}%"><span style="width:${pct}%;background:${color}"></span></span> ${pct}%`;
  };
  const render = () => {
    const kw = (filterEl.value || '').trim().toLowerCase();
    const hit = (s) => !kw || String(s).toLowerCase().includes(kw);
    if (pane === 'subnets') {
      const rows = data.subnets.filter(s => hit(s.network + '/' + s.bits));
      bodyEl.innerHTML = rows.length ? `<table class="ipam-t"><thead><tr><th>网段</th><th>可用容量</th><th>已用</th><th>设备数</th><th style="width:180px">利用率</th></tr></thead><tbody>`
        + rows.map(s => `<tr><td><code>${U.escHtml(s.network)}/${s.bits}</code></td><td>${s.usable}</td><td>${s.used}</td><td>${s.deviceCount}</td><td>${bar(s.utilization)}</td></tr>`).join('')
        + '</tbody></table>' : '<div class="bk-empty">无匹配网段</div>';
    } else {
      const conflictMap = new Map(data.conflicts.map(c => [c.ip, c]));
      const rows = data.addrs.filter(a => hit(a.device + ' ' + a.ip + ' ' + a.iface + ' ' + a.network + '/' + a.bits + ' ' + a.source));
      bodyEl.innerHTML = rows.length ? `<table class="ipam-t"><thead><tr><th>设备</th><th>来源</th><th>接口</th><th>IP</th><th>掩码</th><th>网段</th></tr></thead><tbody>`
        + rows.map(a => {
          const cf = conflictMap.get(a.ip);
          return `<tr${cf ? ' style="background:rgba(220,38,38,.08)"' : ''}><td>${U.escHtml(a.device)}</td><td>${U.escHtml(a.source)}</td><td>${U.escHtml(a.iface || '—')}</td><td><code>${U.escHtml(a.ip)}</code>${cf ? ' ⚠' : ''}</td><td>/${a.bits}</td><td><code>${U.escHtml(a.network)}</code></td></tr>`;
        }).join('')
        + '</tbody></table>' : '<div class="bk-empty">无匹配地址</div>';
    }
  };
  ov.querySelectorAll('.mc-tab').forEach(tab => {
    tab.onclick = () => {
      ov.querySelectorAll('.mc-tab').forEach(x => x.classList.remove('on'));
      tab.classList.add('on');
      pane = tab.dataset.pane;
      render();
    };
  });
  filterEl.addEventListener('input', render);
  ov.querySelector('[data-act=csv]').onclick = () => {
    const rows = [['类型', '网段', '掩码位', '可用容量', '已用', '设备数', '设备', '来源', '接口', 'IP', '冲突']];
    for (const s of data.subnets) rows.push(['网段汇总', s.network, '/' + s.bits, s.usable, s.used, s.deviceCount, '', '', '', '', '']);
    for (const a of data.addrs) rows.push(['地址清单', a.network, '/' + a.bits, '', '', '', a.device, a.source, a.iface, a.ip, conflictMapOf(data).has(a.ip) ? '是' : '']);
    U.download(`IP地址管理_${U.fmtDate()}.csv`, new Blob([U.buildCSV(rows)], { type: 'text/csv;charset=utf-8' }));
    toast('已导出 IP 地址管理 CSV');
  };
  const conflictMapOf = (d) => new Map(d.conflicts.map(c => [c.ip, c]));
  ov.querySelector('[data-act=audit]').onclick = () => openIpamAudit(data);
  render();
}

/* ================= IPAM 实网核对（规划清单 × 存活扫描 × 设备 ARP/MAC 表） =================
 * 三块既有能力在这里打通：
 *   ① 规划清单（U.buildIpamData：管理口 + 接口 IP，含跨设备冲突）
 *   ② 实网存活（诊断工具箱的网段 ICMP 扫描 + 本机 ARP 的 MAC）
 *   ③ 设备侧事实（MAC/ARP 定位那套并发采集：ARP 表给出 IP→MAC，MAC 表给出 MAC→端口）
 * 比对结论：私接嫌疑（某登记 IP 的 MAC 出现在非登记设备端口）/ 规划冲突 / 未登记在用（黑户）/
 * 登记未在线 / 登记在用；按网段给出容量与命中统计。纯本地：扫描从本机发出、采集只读。 */
function openIpamAudit(data) {
  if (!(window.topoDiag && window.topoDiag.subnetScan)) { toast('实网核对需要桌面版（Electron）环境'); return; }
  const subnets = (data && data.subnets) || [];
  if (!subnets.length) { toast('当前没有可核对的网段'); return; }
  const cands = deployTargetsOf();
  const root = $('#modalRoot');
  const ov = document.createElement('div');
  ov.className = 'overlay';
  ov.innerHTML = `
    <div class="modal" role="dialog" style="width:1080px;height:86vh;display:flex;flex-direction:column">
      <h3>IPAM 实网核对</h3>
      <div class="m-sub">把<b>规划清单</b>与实网事实比对：从本机做<b>网段存活扫描</b>（ICMP + 本机 ARP 的 MAC），并可并发登录设备采集 <b>ARP / MAC 地址表</b>（只读命令）。结论分五类：<b style="color:var(--danger)">私接嫌疑</b>（某登记 IP 的 MAC 出现在非登记设备的端口上）、<b style="color:var(--danger)">规划冲突</b>、<b style="color:#f59e0b">未登记在用</b>（黑户）、<b style="color:#f59e0b">登记未在线</b>、登记在用。</div>
      <div style="display:flex;gap:10px">
        <div style="flex:1;min-width:0">
          <div class="m-sub" style="margin:0 0 2px">核对网段（<span id="iaPick"></span>）</div>
          <div id="iaSubnets" style="max-height:104px;overflow:auto;border:1px solid var(--border);border-radius:8px;padding:6px 10px;font-size:12.5px"></div>
        </div>
        <div style="flex:1.1;min-width:0">
          <div class="m-sub" style="margin:0 0 2px">采集选项</div>
          <div style="border:1px solid var(--border);border-radius:8px;padding:6px 10px;font-size:12.5px;display:flex;flex-direction:column;gap:3px;height:104px;box-sizing:border-box;overflow:auto">
            <label style="display:flex;align-items:center;gap:5px"><input id="iaScan" type="checkbox" checked/>本机存活扫描（ICMP）</label>
            <label style="display:flex;align-items:center;gap:5px" title="对本机 ARP 表中的存活主机取 MAC；也是「私接」判据在无设备凭据时的退路"><input id="iaMac" type="checkbox" checked/>取本机 ARP 的 MAC</label>
            <label style="display:flex;align-items:center;gap:5px" title="对存活主机做 PTR 反查（较慢）"><input id="iaPtr" type="checkbox"/>PTR 反查主机名</label>
            <label style="display:flex;align-items:center;gap:5px" title="并发登录设备采集 ARP/MAC 地址表（只读命令）：ARP 给出 IP→MAC，MAC 表给出 MAC→接入端口，二者串起来才能定位私接端口"><input id="iaDev" type="checkbox" checked/>设备侧 ARP/MAC 采集</label>
          </div>
        </div>
        <div style="flex:0.9;min-width:0">
          <div class="m-sub" style="margin:0 0 2px">设备采集凭据（优先取各设备监控配置，其次下方凭据库档案 / 手填账号）</div>
          <div style="border:1px solid var(--border);border-radius:8px;padding:6px 10px;height:128px;box-sizing:border-box;font-size:12.5px;display:flex;flex-direction:column;gap:4px;overflow:auto">
            <div style="display:flex;gap:6px;align-items:center"><label style="width:44px">厂家</label>
              <select id="iaVendor" style="flex:1"><option value="auto">自动尝试</option><option value="huawei">华为 VRP</option><option value="h3c">H3C Comware</option><option value="cisco">思科 IOS</option><option value="linux">Linux</option></select>
            </div>
            <div style="display:flex;gap:6px;align-items:center"><label style="width:44px">凭据库</label><select id="iaCred" style="flex:1">${credOptionsHtml(getCredCache() || [])}</select></div>
            <div style="display:flex;gap:6px;align-items:center" data-cred-manual="ia"><label style="width:44px">账号</label><input id="iaUser" type="text" style="flex:1" value="admin" spellcheck="false" autocomplete="off"/></div>
            <div style="display:flex;gap:6px;align-items:center" data-cred-manual="ia"><label style="width:44px">密码</label><input id="iaPass" type="password" style="flex:1" autocomplete="new-password"/></div>
          </div>
        </div>
      </div>
      <div id="iaProg" class="m-sub" style="margin:6px 0 2px;min-height:18px">待开始。</div>
      <div id="iaRes" style="flex:1;overflow:auto;border-top:1px solid var(--border);padding-top:6px;min-height:140px"><div class="bk-empty">点「开始核对」后，比对结果按结论分类汇总在这里。</div></div>
      <div class="m-actions">
        <input id="iaFilter" type="text" placeholder="筛选：IP / 状态 / 网段 / 设备…" style="flex:1"/>
        <button type="button" class="tb" id="iaCsv" disabled>导出核对 CSV</button>
        <button type="button" class="tb" id="iaStop" disabled>停止</button>
        <button type="button" class="tb primary" id="iaGo">开始核对</button>
        <button type="button" class="tb" data-act="close">关闭</button>
      </div>
    </div>`;
  root.appendChild(ov);
  ov.tabIndex = -1; ov.focus();
  let busy = false; // 兼容旧引用：真正的运行标志是下方 running（守卫口径同拓扑发现）
  const close = () => { if (busy || running) { toast('核对进行中：请先点「停止」'); return; } ov.remove(); };
  ov.addEventListener('pointerdown', (e) => { if (e.target === ov) close(); });
  ov.addEventListener('keydown', (e) => { if (e.key === 'Escape') { e.stopPropagation(); close(); } });
  ov.querySelector('[data-act=close]').onclick = close;

  const subsEl = ov.querySelector('#iaSubnets'), pickEl = ov.querySelector('#iaPick');
  const scanEl = ov.querySelector('#iaScan'), macEl = ov.querySelector('#iaMac'), ptrEl = ov.querySelector('#iaPtr'), devEl = ov.querySelector('#iaDev');
  const vEl = ov.querySelector('#iaVendor'), userEl = ov.querySelector('#iaUser'), passEl = ov.querySelector('#iaPass');
  const iaCred = bindCredPicker(ov, 'ia');
  hydrateCredPickers(ov);
  const progEl = ov.querySelector('#iaProg'), resEl = ov.querySelector('#iaRes'), filterEl = ov.querySelector('#iaFilter');
  const goBtn = ov.querySelector('#iaGo'), stopBtn = ov.querySelector('#iaStop'), csvBtn = ov.querySelector('#iaCsv');
  subsEl.innerHTML = subnets.map((s, i) => `<label style="display:block"><input type="checkbox" data-idx="${i}" checked/> <code>${U.escHtml(s.network)}/${s.bits}</code> · 已用 ${s.used}/${s.usable} · ${s.deviceCount} 台</label>`).join('');
  const selSubnets = () => {
    const out = [];
    subsEl.querySelectorAll('input[type=checkbox]').forEach(cb => { if (cb.checked) out.push(subnets[+cb.dataset.idx]); });
    return out;
  };
  const syncPick = () => { pickEl.textContent = '已选 ' + selSubnets().length + ' / ' + subnets.length + ' 个'; };
  subsEl.addEventListener('change', syncPick);
  syncPick();
  let audit = null, running = false, stopFlag = false;

  const ST = U.IPAM_AUDIT_STATUS;
  const renderAudit = () => {
    if (!audit) return;
    const s = audit.summary;
    const chip = (k, n) => `<span style="display:inline-block;margin-right:10px;color:${(ST[k] || {}).color || 'inherit'}"><b>${(ST[k] || {}).label || k}</b> ${n}</span>`;
    const head = '<div class="m-sub" style="margin:0 0 4px">规划 <b>' + s.planned + '</b> 个地址 · 实测观测 <b>' + s.observed + '</b> 个'
      + (s.unplannedSubnet ? ' · <b style="color:#f59e0b">' + s.unplannedSubnet + ' 个黑户落在规划网段之外</b>' : '')
      + ' · 网段空闲合计 ' + s.free + '</div>'
      + '<div style="margin:0 0 6px">' + chip('hijack', s.hijack) + chip('conflict', s.conflict) + chip('intruder', s.intruder) + chip('missing', s.missing) + chip('ok', s.ok) + (s.plannedOnly ? chip('planned', s.plannedOnly) : '') + '</div>';
    const subRows = audit.subnetAudit.map(x => '<tr><td><code>' + U.escHtml(x.network) + '/' + x.bits + '</code></td><td>' + x.used + '/' + x.usable + '</td>'
      + '<td>' + x.free + '</td><td>' + x.ok + '</td><td>' + (x.hijack ? '<b style="color:var(--danger)">' + x.hijack + '</b>' : '0') + '</td>'
      + '<td>' + (x.intruder ? '<b style="color:#f59e0b">' + x.intruder + '</b>' : '0') + '</td><td>' + x.missing + '</td><td>' + x.conflict + '</td></tr>').join('');
    const kw = (filterEl.value || '').trim().toLowerCase();
    const rows = audit.rows.filter(r => {
      if (!kw) return true;
      return (r.ip + ' ' + r.status + ' ' + (ST[r.status] || {}).label + ' ' + r.network + ' ' + (r.plannedBy || []).join(' ') + ' ' + (r.note || '')).toLowerCase().includes(kw);
    }).slice(0, 800);
    const rowHtml = rows.map(r => {
      const st = ST[r.status] || { label: r.status, color: 'inherit' };
      const node = (r.plannedBy || []).map(nm => state.nodes.find(n => String(n.name) === String(nm))).filter(Boolean)[0];
      return '<tr>'
        + '<td><code>' + U.escHtml(r.ip) + '</code></td>'
        + '<td style="color:' + st.color + '"><b>' + U.escHtml(st.label) + '</b></td>'
        + '<td><code style="font-size:11.5px">' + U.escHtml(r.network) + '/' + r.bits + '</code></td>'
        + '<td>' + U.escHtml((r.plannedBy || []).join('、') || '—') + '</td>'
        + '<td style="font-size:11.5px">' + U.escHtml((r.macs || []).join(' ') || '—') + '</td>'
        + '<td style="font-size:11.5px">' + U.escHtml((r.observedOn || []).map(x => x.devName + (x.ifn ? '/' + x.ifn : '') + (x.vlan ? '(V' + x.vlan + ')' : '')).join('、') || '—') + '</td>'
        + '<td style="font-size:11.5px">' + U.escHtml(r.note || '') + '</td>'
        + '<td>' + (node ? '<button type="button" class="tb nsv-mini-btn" data-loc="' + U.escHtml(node.id) + '">定位</button>' : '') + '</td></tr>';
    }).join('');
    resEl.innerHTML = head
      + '<table class="nb-table" id="iaSubTable"><tr><th>网段</th><th>已用/容量</th><th>空闲</th><th>登记在用</th><th>私接</th><th>黑户</th><th>未在线</th><th>冲突</th></tr>' + subRows + '</table>'
      + '<table class="nb-table" id="iaRowTable" style="margin-top:8px"><tr><th>IP</th><th>结论</th><th>网段</th><th>登记设备</th><th>MAC</th><th>观测点（设备/接口）</th><th>说明</th><th></th></tr>' + rowHtml + '</table>'
      + (audit.rows.length > rows.length ? '<div class="bk-empty">（仅显示前 800 行，共 ' + audit.rows.length + ' 行；可用筛选缩小范围）</div>' : '');
    resEl.querySelectorAll('button[data-loc]').forEach(b => { b.onclick = () => { select('node', b.dataset.loc); centerOn('node', b.dataset.loc); }; });
  };
  filterEl.addEventListener('input', renderAudit);

  goBtn.onclick = async () => {
    const picked = selSubnets();
    if (!picked.length) { toast('请至少勾选一个核对网段'); return; }
    const doScan = scanEl.checked, doDev = devEl.checked;
    if (!doScan && !doDev) { toast('至少选择一种采集方式（本机扫描 / 设备侧 ARP·MAC）'); return; }
    const deviceCands = devEl.checked ? cands : [];
    running = true; stopFlag = false;
    goBtn.disabled = true; stopBtn.disabled = false; csvBtn.disabled = true;
    audit = null;
    const alive = [];
    const ipMac = [];
    const log = [];
    const targets = picked.map(s => s.network + '/' + s.bits).join('\n');
    try {
      // ① 本机存活扫描（ICMP + 本机 ARP 的 MAC）
      if (doScan) {
        progEl.textContent = '本机存活扫描中（' + picked.length + ' 个网段，最多 4096 个地址）…';
        const r = await window.topoDiag.subnetScan({ targets, resolvePtr: ptrEl.checked });
        if (r && r.ok !== false && Array.isArray(r.alive)) {
          const macOn = macEl.checked;
          for (const a of r.alive) alive.push({ ip: a.ip, mac: macOn ? (a.mac || '') : '', ptr: a.ptr || '' });
          log.push('本机扫描：存活 ' + r.alive.length + '，未响应 ' + (r.dead || 0) + (macEl.checked ? '' : '（未取 MAC）'));
        } else {
          log.push('本机扫描失败：' + ((r && r.error) || '未知错误'));
        }
      }
      // ② 设备侧 ARP / MAC 表采集（只读；ARP 给 IP→MAC，MAC 表给 MAC→端口）
      if (doDev && !stopFlag) {
        const cmds = MAC_TRACE_CMDS[vEl.value] || MAC_TRACE_CMDS.auto;
        const fbPatch = iaCred.any() ? iaCred.patch() : null;
        let done = 0;
        const collected = [];
        const CONC = 2;
        for (let i = 0; i < deviceCands.length; i += CONC) {
          if (stopFlag) break;
          await Promise.all(deviceCands.slice(i, i + CONC).map(async (c) => {
            const host = c.cred ? c.cred.host : c.host;
            if (!host) return;
            const proto = c.cred ? c.cred.protocol : c.protocol;
            const port = c.cred && c.cred.port ? c.cred.port : (proto === 'telnet' ? 23 : 22);
            if (!c.cred && !fbPatch) return;
            try {
              const p = { host, commands: cmds, waitMs: 800, cmdTimeoutMs: 8000 };
              if (c.cred) {
                p.protocol = proto; p.port = port;
                p.username = c.cred.username; p.password = c.cred.password;
                p.privateKey = c.cred.authMode === 'key' ? c.cred.privateKey : '';
                p.keyPassphrase = c.cred.keyPass || '';
              } else {
                Object.assign(p, fbPatch);
              }
              p.expectFp = trustedFpOf(host, p.port || port);
              const r = await window.topoShell.runOneShot(p);
              if (r.fingerprint && r.fingerprint.fp) rememberTrustedFp(r.fingerprint.host || host, r.fingerprint.port || port, r.fingerprint.fp);
              const arp = [], mac = [];
              for (const o of (r.outputs || [])) {
                const p = U.parseArpMacTables(o && o.text);
                for (const x of p.arp) arp.push(x);
                for (const x of p.mac) mac.push(x);
              }
              if (arp.length || mac.length) {
                collected.push({ devId: c.node.id, devName: String(c.node.name || c.node.id), arp, mac });
              }
            } catch (e) { /* 单台失败不影响整体核对 */ }
            done++;
            progEl.textContent = '设备采集：' + done + ' / ' + deviceCands.length + ' 台（已采到 ' + collected.length + ' 台有 ARP/MAC 记录）…';
          }));
        }
        const rs = U.resolveIpMacObservations(collected);
        for (const x of rs.ipMac) ipMac.push(x);
        log.push('设备采集：' + collected.length + '/' + deviceCands.length + ' 台有记录，ARP/MAC 观测点 ' + rs.ipMac.length + ' 条'
          + (rs.orphanMac ? '（' + rs.orphanMac + ' 条纯二层 MAC 无 IP 佐证，未参与比对）' : ''));
      }
      audit = U.buildIpamAudit(data, { alive, ipMac, scanned: doScan });
      csvBtn.disabled = false;
      progEl.innerHTML = '核对完成。' + U.escHtml(log.join('；'));
    } catch (e) {
      progEl.innerHTML = '<span style="color:var(--danger)">核对异常：' + U.escHtml(String((e && e.message) || e)) + '</span>';
    }
    running = false; stopFlag = false;
    goBtn.disabled = false; stopBtn.disabled = true;
    renderAudit();
  };
  stopBtn.onclick = () => { stopFlag = true; toast('已请求停止'); };
  csvBtn.onclick = () => {
    if (!audit) { toast('还没有核对结果'); return; }
    const rows = [['IP', '结论', '网段', '掩码位', '登记设备', 'MAC', '观测点', '说明']];
    for (const r of audit.rows) {
      rows.push([r.ip, (ST[r.status] || {}).label || r.status, r.network, '/' + r.bits,
        (r.plannedBy || []).join('、'), (r.macs || []).join(' '),
        (r.observedOn || []).map(x => x.devName + (x.ifn ? '/' + x.ifn : '')).join('、'), r.note || '']);
    }
    rows.push([]);
    rows.push(['网段', '已用', '容量', '空闲', '登记在用', '私接', '黑户', '未在线', '冲突']);
    for (const x of audit.subnetAudit) rows.push([x.network + '/' + x.bits, String(x.used), String(x.usable), String(x.free), String(x.ok), String(x.hijack), String(x.intruder), String(x.missing), String(x.conflict)]);
    U.download('IPAM实网核对_' + U.fmtDate() + '.csv', new Blob([U.buildCSV(rows)], { type: 'text/csv;charset=utf-8' }));
    toast('已导出核对结果 CSV（' + audit.rows.length + ' 行）');
  };
  setTimeout(() => { if (document.body.contains(ov)) goBtn.focus(); }, 200);
}

TopoApp.features.protoTrace = { openMacTrace, openIpam, openIpamAudit };
Object.assign(TopoApp.fns, TopoApp.features.protoTrace);
})();
