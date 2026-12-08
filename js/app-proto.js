// @ts-check
/* ============================================================
 * NetTopo app-proto.js —— MAC/ARP、批量巡检、纳管、自动发现、三层邻居、IPAM 与二层推断
 * 阶段 2 从 app.js 抽出；依赖 app-core.js 的共享状态与晚绑定桥。
 * ============================================================ */
(function () {
'use strict';
const { U, $, state, Layout } = TopoApp.core;
const L2 = globalThis.TopoL2;   // 二层推断纯逻辑（js/l2-topo.js，双形态导出）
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

/* ================= 批量巡检（设备清单并发执行只读命令，结果汇总/查看/导出） ================= */
function openBatchInspect() {
  if (!(window.topoShell && window.topoShell.runOneShot)) { toast('批量巡检需要桌面版（Electron）环境'); return; }
  const cands = state.nodes
    .filter(n => U.nodeMgmts(n).length || normalizeMonitorHosts(state.monitorCfg[n.id]).length)
    .map(n => ({ node: n, cred: monitorCredOf(n.id) }));
  if (!cands.length) { toast('当前没有配置管理地址或监控凭据的设备：先为设备填写管理地址'); return; }
  const BI_VENDOR_LB = { auto: '自动尝试', huawei: '华为 VRP', h3c: 'H3C Comware', cisco: '思科 IOS', ruijie: '锐捷', juniper: 'Juniper Junos', fortinet: '飞塔 FortiGate', linux: 'Linux' };
  const biVendorOpts = Object.keys(U.INSPECT_PRESETS)
    .map(k => `<option value="${k}">${BI_VENDOR_LB[k] || k}（${U.INSPECT_PRESETS[k].length} 条）</option>`).join('');
  const root = $('#modalRoot');
  const ov = document.createElement('div');
  ov.className = 'overlay';
  ov.innerHTML = `
    <div class="modal" role="dialog" style="width:920px;height:82vh;display:flex;flex-direction:column">
      <h3>批量巡检（只读命令）</h3>
      <div class="m-sub">并发登录勾选的设备执行<b>只读白名单命令</b>（版本 / 时钟 / CPU / 内存 / 接口概览等），汇总各设备输出，可查看与导出 CSV。凭据优先取各设备「设备监控」里保存的账号；未保存的设备用下方备用账号（留空则跳过）。不会修改设备配置。</div>
      <div class="frow" style="display:flex;gap:8px;align-items:flex-end;flex-wrap:wrap">
        <div class="frow" style="margin:0"><label>厂家命令集</label>
          <select id="biVendor">${biVendorOpts}</select>
        </div>
        ${credPickerHtml('bi', getCredCache() || [])}
        <button type="button" class="tb primary" id="biRun"><i class="ic" data-ic="search"></i>开始巡检</button>
        <span id="biHint" class="m-sub" style="margin:0;flex:1">巡检范围（默认勾选已保存凭据的设备）：</span>
        <label style="display:flex;align-items:center;gap:4px;margin:0"><input id="biAll" type="checkbox"/>全选</label>
      </div>
      <div id="biDevs" style="max-height:130px;overflow:auto;border:1px solid var(--border);border-radius:8px;padding:6px 10px;font-size:12.5px;display:flex;flex-wrap:wrap;gap:4px 14px"></div>
      <div id="biResult" style="flex:1;overflow:auto;border-top:1px solid var(--border);padding-top:8px;min-height:120px;margin-top:8px"><div class="bk-empty">点「开始巡检」后结果汇总在这里。</div></div>
      <div class="m-actions">
        <button type="button" class="tb" id="biCsv" disabled>导出 CSV</button>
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
  const devsEl = ov.querySelector('#biDevs');
  devsEl.innerHTML = cands.map((c, i) => {
    const host = c.cred ? c.cred.host : U.nodeMgmts(c.node)[0] || '';
    const mark = c.cred ? '<span style="color:var(--ok,#22c55e)" title="使用监控配置里保存的凭据">●</span>'
      : (host ? '<span style="color:#f59e0b" title="无保存凭据，将使用备用账号">●</span>' : '<span style="color:var(--danger)" title="无管理地址，不可查询">✕</span>');
    return `<label style="display:flex;align-items:center;gap:4px"><input type="checkbox" data-idx="${i}" ${c.cred && host ? 'checked' : ''}/> ${mark} ${U.escHtml(c.node.name)}<span style="opacity:.6">（${U.escHtml(host || '无地址')}）</span></label>`;
  }).join('');
  ov.querySelector('#biAll').addEventListener('change', (e) => {
    devsEl.querySelectorAll('input[type=checkbox]').forEach(cb => { cb.checked = e.target.checked; });
  });
  const resultEl = ov.querySelector('#biResult');
  const hintEl = ov.querySelector('#biHint');
  const runBtn = ov.querySelector('#biRun');
  const csvBtn = ov.querySelector('#biCsv');
  const biCred = bindCredPicker(ov, 'bi');
  hydrateCredPickers(ov);
  const results = [];   // {node, host, proto, ok, cmds:[{cmd, text}], error, ms}
  /** 查看单设备输出：按命令分节，可复制全文 */
  const viewOutput = (r) => {
    const v = document.createElement('div');
    v.className = 'overlay';
    const body = (r.cmds || []).map(o => '<h4 style="margin:10px 0 4px;font-size:12.5px">' + U.escHtml(o.cmd) + '</h4>' +
      '<pre class="nsv-view" spellcheck="false">' + (o.text ? U.escHtml(o.text) : '（无输出）') + '</pre>').join('')
      || '<div class="bk-empty">（无输出' + (r.error ? '：' + U.escHtml(r.error) : '') + '）</div>';
    v.innerHTML = '<div class="modal" role="dialog" style="width:860px;height:80vh;display:flex;flex-direction:column">' +
      '<h3>' + U.escHtml(r.node.name) + '（' + U.escHtml(r.host || '—') + '）巡检输出</h3>' +
      '<div class="m-sub">' + (r.ok ? '巡检成功' : '巡检失败：' + U.escHtml(r.error || '未知错误')) + ' · ' + r.ms + ' ms · ' + (r.cmds || []).length + ' 条命令</div>' +
      '<div style="flex:1;overflow:auto;border-top:1px solid var(--border);padding-top:4px">' + body + '</div>' +
      '<div class="m-actions"><button type="button" class="tb" id="biCopy">复制全部输出</button><button type="button" class="tb" data-act="close">关闭</button></div></div>';
    $('#modalRoot').appendChild(v);
    v.tabIndex = -1; v.focus();
    const vc = () => v.remove();
    v.addEventListener('pointerdown', (e) => { if (e.target === v) vc(); });
    v.addEventListener('keydown', (e) => { if (e.key === 'Escape') { e.stopPropagation(); vc(); } });
    v.querySelector('[data-act=close]').onclick = vc;
    v.querySelector('#biCopy').onclick = () => {
      const text = (r.cmds || []).map(o => '<' + r.node.name + '> ' + o.cmd + '\n' + o.text).join('\n\n');
      if (navigator.clipboard && navigator.clipboard.writeText) navigator.clipboard.writeText(text).then(() => toast('已复制全部输出')).catch(() => toast('复制失败'));
    };
  };
  const renderResults = () => {
    if (!results.length) { resultEl.innerHTML = '<div class="bk-empty">无结果。</div>'; return; }
    const rows = results.map((r, i) => `<tr>` +
      `<td>${r.ok ? '<b style="color:var(--ok,#22c55e)">✓ 成功</b>' : '<b style="color:var(--danger)">✕ 失败</b>'}</td>` +
      `<td>${U.escHtml(r.node.name)}</td><td>${U.escHtml(r.host || '—')}</td><td>${U.escHtml(r.proto.toUpperCase())}</td>` +
      `<td>${(r.cmds || []).length} 条</td><td>${r.ms} ms</td>` +
      `<td>${r.error ? '<span title="' + U.escHtml(r.error) + '" style="color:var(--danger)">' + U.escHtml(r.error.slice(0, 40)) + (r.error.length > 40 ? '…' : '') + '</span> ' : ''}` +
      `<button type="button" class="tb nsv-mini-btn" data-i="${i}">查看</button></td></tr>`).join('');
    resultEl.innerHTML = '<table class="nb-table"><tr><th>状态</th><th>设备</th><th>地址</th><th>协议</th><th>命令</th><th>耗时</th><th>明细</th></tr>' + rows + '</table>';
    resultEl.querySelectorAll('button[data-i]').forEach(btn => {
      btn.onclick = () => viewOutput(results[parseInt(btn.dataset.i, 10)]);
    });
  };
  csvBtn.onclick = () => {
    if (!results.length) { toast('还没有巡检结果'); return; }
    const rows = [['设备', '地址', '协议', '命令', '状态', '输出']];
    for (const r of results) {
      if (r.ok && (r.cmds || []).length) {
        for (const o of r.cmds) rows.push([r.node.name, r.host || '', r.proto, o.cmd, '成功', o.text || '']);
      } else {
        rows.push([r.node.name, r.host || '', r.proto, '', '失败', r.error || '（无输出）']);
      }
    }
    U.download('批量巡检_' + U.fmtDate() + '.csv', new Blob([U.buildCSV(rows)], { type: 'text/csv;charset=utf-8' }));
    toast('已导出巡检结果 CSV（' + (rows.length - 1) + ' 行）');
  };
  runBtn.onclick = async () => {
    const vendor = ov.querySelector('#biVendor').value;
    const chosen = [...devsEl.querySelectorAll('input[type=checkbox]')].filter(cb => cb.checked).map(cb => cands[+cb.dataset.idx]).filter(Boolean);
    if (!chosen.length) { toast('请勾选至少一台要巡检的设备'); return; }
    const cmds = U.INSPECT_PRESETS[vendor] || U.INSPECT_PRESETS.auto;
    const guard = U.checkInspectCommands(cmds);
    if (!guard.ok) { toast('命令集未通过只读白名单校验：' + guard.error); return; }
    results.length = 0;
    runBtn.disabled = true; csvBtn.disabled = true;
    resultEl.innerHTML = '<div class="bk-empty">巡检中…（并发 2 台，每台 ' + cmds.length + ' 条只读命令）</div>';
    const CONC = 2;
    for (let i = 0; i < chosen.length; i += CONC) {
      await Promise.all(chosen.slice(i, i + CONC).map(async (c) => {
        const host = c.cred ? c.cred.host : (U.nodeMgmts(c.node)[0] || '');
        if (!host || (!c.cred && !biCred.any())) {
          results.push({ node: c.node, host, proto: c.cred ? c.cred.protocol : 'ssh', ok: false, cmds: [], error: '无凭据，已跳过', ms: 0 });
          renderResults();
          return;
        }
        const proto = c.cred ? c.cred.protocol : 'ssh';
        const t0 = Date.now();
        hintEl.textContent = '巡检中：' + c.node.name + '（' + host + '）…';
        try {
          const p = { host, commands: cmds };
          if (c.cred) {
            p.protocol = proto;
            p.port = c.cred.port ? c.cred.port : (proto === 'telnet' ? 23 : 22);
            p.username = c.cred.username;
            p.password = c.cred.password;
          } else {
            Object.assign(p, biCred.patch());
          }
          p.expectFp = trustedFpOf(host, p.port || (proto === 'telnet' ? 23 : 22));
          const r = await window.topoShell.runOneShot(p);
          if (r.fingerprint && r.fingerprint.fp) rememberTrustedFp(r.fingerprint.host || host, r.fingerprint.port, r.fingerprint.fp);
          const textOf = (o) => { const t = String((o && o.text) || '').replace(/\u001b\[[0-9;?]*[ -/]*[@-~]/g, ''); return t.trim(); };
          const got = (r.outputs || []).map(o => ({ cmd: o.cmd, text: textOf(o) })).filter(o => o.text);
          const okDev = r.ok && got.length > 0;
          results.push({ node: c.node, host, proto, ok: okDev, cmds: got, error: okDev ? '' : (r.error || '未取得有效输出'), ms: Date.now() - t0 });
        } catch (e) {
          results.push({ node: c.node, host, proto, ok: false, cmds: [], error: String((e && e.message) || e), ms: Date.now() - t0 });
        }
        renderResults();
      }));
    }
    hintEl.textContent = '巡检完成：成功 ' + results.filter(r => r.ok).length + ' / ' + results.length + ' 台';
    runBtn.disabled = false; csvBtn.disabled = false;
  };
  setTimeout(() => { if (document.body.contains(ov)) ov.querySelector('#biVendor').focus(); }, 250);
}

/* ================= 设备纳管预配向导（生成管理开通清单 → 控制台手工行 / 经变更单下发自动行） =================
 * 回答「新设备怎么才能被纳管」：按厂家生成 SNMP v3（只读采集账号）/ Stelnet / LLDP 的开通命令，
 * 分「非交互行（可走变更单安全闸门下发）」与「交互行（usm-user 建号弹口令提示，需控制台手工）」。
 * 命令口径来自真机验证（U.onboardPlan，含华为禁 v2c/SHA-1、usm-user 单独挂组等固件口径）。 */
function openOnboardWizard() {
  const cands = state.nodes.filter(n => (U.nodeMgmts(n)[0] || ''));
  if (!cands.length) { toast('拓扑中还没有带管理地址的设备'); return; }
  const rootNode = $('#modalRoot');
  const ov = document.createElement('div');
  ov.className = 'overlay';
  ov.innerHTML = `
    <div class="modal ws-dialog" role="dialog" style="width:760px;max-height:88vh;display:flex;flex-direction:column">
      <h3>设备纳管预配</h3>
      <div class="m-sub">按厂家生成开通 SNMP v3 采集 / Stelnet / LLDP 所需的命令清单。<b>非交互行</b>可经「配置变更下发」安全下发；<b>控制台交互行</b>（usm-user 建号弹口令提示）请在设备控制台手工执行。命令口径来自真机验证。</div>
      <div class="frow" style="display:flex;gap:12px;flex-wrap:wrap">
        <label>目标设备 <select id="obDev">${cands.map(n => '<option value="' + U.escHtml(n.id) + '">' + U.escHtml(n.name + '（' + (U.nodeMgmts(n)[0] || '') + '）') + '</option>').join('')}</select></label>
        <label>厂家 <select id="obVendor">
          <option value="huawei">华为 VRP / YunShan</option>
          <option value="h3c">H3C Comware</option>
          <option value="cisco">思科 IOS</option>
        </select></label>
      </div>
      <div class="frow" style="display:flex;gap:12px;flex-wrap:wrap">
        <label>SNMP v3 组名 <input id="obGrp" type="text" value="NetTopoGrp" style="width:120px"/></label>
        <label>用户名 <input id="obUser" type="text" value="nettopov3" style="width:110px"/></label>
        <label>认证口令 <input id="obAuth" type="text" value="NetTopoAuth1" style="width:130px"/></label>
        <label>加密口令 <input id="obPriv" type="text" value="NetTopoPriv1" style="width:130px"/></label>
      </div>
      <div class="frow" style="display:flex;gap:14px;flex-wrap:wrap">
        <label class="ck-field"><input id="obSnmp" type="checkbox" checked/><span>SNMP v3 采集账号</span></label>
        <label class="ck-field"><input id="obSsh" type="checkbox" checked/><span>Stelnet/SSH 服务</span></label>
        <label class="ck-field"><input id="obLldp" type="checkbox" checked/><span>LLDP（拓扑发现）</span></label>
        <button type="button" class="tb" id="obGen">重新生成</button>
      </div>
      <div class="as-sect">非交互行（经「配置变更下发」安全闸门下发）</div>
      <textarea id="obAuto" readonly spellcheck="false" style="width:100%;height:130px;font-family:ui-monospace,Consolas,monospace;font-size:12px"></textarea>
      <div class="as-sect">控制台交互行（在设备控制台 system-view 下逐条手工执行）</div>
      <textarea id="obManual" readonly spellcheck="false" style="width:100%;height:110px;font-family:ui-monospace,Consolas,monospace;font-size:12px"></textarea>
      <div id="obNotes" class="m-sub" style="margin:6px 0 0"></div>
      <div class="m-actions">
        <button type="button" class="tb" id="obCopyM">复制控制台清单</button>
        <button type="button" class="tb primary" id="obDeploy">经变更单下发自动行…</button>
        <button type="button" class="tb" data-act="cancel">关闭</button>
      </div>
    </div>`;
  rootNode.appendChild(ov);
  ov.tabIndex = -1; ov.focus();
  const close = () => ov.remove();
  ov.addEventListener('pointerdown', (e) => { if (e.target === ov) close(); });
  ov.addEventListener('keydown', (e) => { if (e.key === 'Escape') { e.stopPropagation(); close(); } });
  ov.querySelector('[data-act=cancel]').onclick = close;
  const regen = () => {
    const node = state.nodes.find(n => n.id === ov.querySelector('#obDev').value);
    const plan = U.onboardPlan({
      vendor: ov.querySelector('#obVendor').value,
      v3Group: ov.querySelector('#obGrp').value,
      v3User: ov.querySelector('#obUser').value,
      v3AuthPass: ov.querySelector('#obAuth').value,
      v3PrivPass: ov.querySelector('#obPriv').value,
      snmp: ov.querySelector('#obSnmp').checked,
      ssh: ov.querySelector('#obSsh').checked,
      lldp: ov.querySelector('#obLldp').checked
    });
    ov.querySelector('#obAuto').value = plan.auto.join('\n');
    ov.querySelector('#obManual').value = plan.manual.map(m => m.cmd + '\n    ↳ ' + m.note).join('\n');
    ov.querySelector('#obNotes').textContent = plan.notes.join(' ');
    ov.querySelector('#obDeploy').disabled = !plan.auto.length;
    return { node, plan };
  };
  ov.querySelector('#obVendor').addEventListener('change', () => {
    const node = state.nodes.find(n => n.id === ov.querySelector('#obDev').value);
    if (node && node.vendor && ['huawei', 'h3c', 'cisco'].includes(node.vendor)) ov.querySelector('#obVendor').value = node.vendor;
    regen();
  });
  ['obDev', 'obGrp', 'obUser', 'obAuth', 'obPriv', 'obSnmp', 'obSsh', 'obLldp'].forEach(id => {
    ov.querySelector('#' + id).addEventListener('change', regen);
  });
  const copyText = (txt, done) => {
    if (navigator.clipboard && navigator.clipboard.writeText) {
      navigator.clipboard.writeText(txt).then(done).catch(() => toast('复制失败'));
    } else {
      const ta = document.createElement('textarea');
      ta.value = txt; document.body.appendChild(ta); ta.select();
      try { document.execCommand('copy'); done(); } catch (e) { toast('复制失败'); }
      ta.remove();
    }
  };
  ov.querySelector('#obCopyM').onclick = () => {
    const { plan } = regen();
    const txt = plan.manual.map(m => m.cmd + '\n! ' + m.note).join('\n') || '（该厂家无需控制台交互行）';
    copyText(txt, () => toast('已复制控制台清单'));
  };
  ov.querySelector('#obDeploy').onclick = () => {
    const { node, plan } = regen();
    if (!plan.auto.length) { toast('没有可自动下发的行'); return; }
    close();
    openConfigDeploy(node ? node.id : '', { plan: plan.auto.join('\n') });
  };
  regen();
  setTimeout(() => { if (document.body.contains(ov)) ov.querySelector('#obDev').focus(); }, 250);
}

// 已抽出到 js/app-config-ops.js（阶段 2）：配置变更下发 / 下发记录


/* ================= 拓扑自动发现（种子设备 + 凭据池 → 递归爬 LLDP/CDP 邻居 → 合并进拓扑） =================
 * 与「从邻居表导入」的关系：那个是**单台**设备手工/自动采集一次；这里是**多台递归**测绘——
 * 从种子出发按 LLDP/CDP 的「对端管理地址」下钻 N 层，最后一并合并进当前拓扑。
 * 关键前提：邻居表必须带对端管理地址（verbose 形态）才能继续下钻；只有名称的邻居会进结果但不再展开。
 * 爬取状态机（层数/去重/升格/上限）在 U.createDiscovery（纯逻辑，单测覆盖）；这里只负责 I/O 与界面。 */
const DISCO_CMDS = {
  auto: ['display lldp neighbor', 'display lldp neighbor-information verbose', 'show lldp neighbors detail', 'show cdp neighbors detail'],
  huawei: ['screen-length 0 temporary', 'display lldp neighbor'],
  h3c: ['screen-length disable', 'display lldp neighbor-information verbose'],
  cisco: ['terminal length 0', 'show lldp neighbors detail', 'show cdp neighbors detail'],
  ruijie: ['terminal length 0', 'show lldp neighbors detail', 'show cdp neighbors detail']
};
const DISCO_VERSION_CMD = { huawei: 'display version', h3c: 'display version', cisco: 'show version', ruijie: 'show version', auto: 'display version' };
/** 凭据池解析：每行「账号 密码」（空格/逗号/制表符分隔），最多 5 组 */
function parseCredPool(text) {
  const out = [];
  for (const raw of String(text == null ? '' : text).replace(/\r\n?/g, '\n').split('\n')) {
    const t = raw.trim();
    if (!t || /^#/.test(t)) continue;
    const parts = t.split(/[\s,;|]+/).filter(Boolean);
    if (!parts.length) continue;
    out.push({ username: parts[0].slice(0, 128), password: parts.slice(1).join(' ').slice(0, 256) });
    if (out.length >= 5) break;
  }
  return out;
}
function openTopoDiscovery() {
  const renderer = TopoApp.core.renderer;
  if (!(window.topoShell && window.topoShell.runOneShot)) { toast('拓扑自动发现需要桌面版（Electron）环境'); return; }
  const seedCands = state.nodes.filter(n => U.nodeMgmts(n).length).map(n => ({ node: n, host: U.nodeMgmts(n)[0], cred: monitorCredOf(n.id) }));
  const root = $('#modalRoot');
  const ov = document.createElement('div');
  ov.className = 'overlay';
  const vOpts = Object.keys(DISCO_CMDS).map(k => `<option value="${k}">${{ auto: '自动尝试', huawei: '华为 VRP', h3c: 'H3C Comware', cisco: '思科 IOS', ruijie: '锐捷' }[k] || k}</option>`).join('');
  ov.innerHTML = `
    <div class="modal" role="dialog" style="width:1040px;height:88vh;display:flex;flex-direction:column">
      <h3>拓扑自动发现</h3>
      <div class="m-sub">从<b>种子设备</b>出发，自动登录并读取 LLDP / CDP 邻居表，沿邻居的<b>管理地址</b>递归下钻 N 层，最后把发现的设备与链路合并进当前拓扑（同名/同地址设备复用，已有节点回填管理地址与厂家）。纯本机操作，不上传任何数据。</div>
      <div class="frow" style="display:flex;gap:8px;align-items:flex-end;flex-wrap:wrap">
        <div class="frow" style="margin:0"><label>厂家命令集</label><select id="dcVendor">${vOpts}</select></div>
        <div class="frow" style="margin:0"><label>最大层数</label><select id="dcDepth">${[1, 2, 3, 4, 5].map(d => `<option value="${d}"${d === 2 ? ' selected' : ''}>${d} 层</option>`).join('')}</select></div>
        <div class="frow" style="margin:0"><label>并发</label><select id="dcConc">${[1, 2, 3, 4].map(c => `<option value="${c}"${c === 2 ? ' selected' : ''}>${c} 台</option>`).join('')}</select></div>
        <label style="display:flex;align-items:center;gap:4px;margin:0" title="同一会话内附带执行 show/display version，识别厂家与型号并回填到设备（更慢但结果更完整）"><input id="dcVer" type="checkbox" checked/>识别厂家/型号</label>
        <label style="display:flex;align-items:center;gap:4px;margin:0" title="只发现不合并：仅生成预览与 CSV，不动当前画布"><input id="dcDry" type="checkbox"/>仅预览（不改画布）</label>
      </div>
      <div style="display:flex;gap:10px;margin-top:4px">
        <div style="flex:1.2;min-width:0">
          <div class="m-sub" style="margin:0 0 2px">种子设备（勾选拓扑中已有管理地址的设备）</div>
          <div id="dcSeeds" style="max-height:92px;overflow:auto;border:1px solid var(--border);border-radius:8px;padding:6px 10px;font-size:12.5px;display:flex;flex-wrap:wrap;gap:4px 14px"></div>
        </div>
        <div style="flex:1;min-width:0">
          <div class="m-sub" style="margin:0 0 2px">手工种子（每行一台：<code>IP</code> 或 <code>IP 名称</code>）</div>
          <textarea id="dcManual" spellcheck="false" style="width:100%;height:92px;font-family:ui-monospace,Consolas,monospace;font-size:12px" placeholder="10.0.0.1 CORE&#10;10.0.0.2"></textarea>
        </div>
        <div style="flex:1;min-width:0">
          ${credPoolHtml('dc', getCredCache() || [], { linesHeight: 44 })}
        </div>
      </div>
      <div id="dcProg" class="m-sub" style="margin:6px 0 2px;min-height:18px">待开始。</div>
      <div id="dcRes" style="flex:1;overflow:auto;border-top:1px solid var(--border);padding-top:6px;min-height:150px"><div class="bk-empty">点「开始发现」后，发现的设备与链路汇总在这里。</div></div>
      <div class="m-actions">
        <span id="dcHint" class="m-sub" style="margin:0;flex:1"></span>
        <button type="button" class="tb" id="dcCsv" disabled>导出发现结果 CSV</button>
        <button type="button" class="tb" id="dcStop" disabled>停止</button>
        <button type="button" class="tb primary" id="dcGo">开始发现</button>
        <button type="button" class="tb" id="dcMerge" disabled>合并进拓扑</button>
        <button type="button" class="tb" data-act="close">关闭</button>
      </div>
    </div>`;
  root.appendChild(ov);
  ov.tabIndex = -1; ov.focus();
  let busy = false; // 兼容旧引用：真正的运行标志是下方 running（此前守卫误判 busy 恒 false，运行中可关窗导致采集失控）
  const close = () => { if (busy || running) { toast('发现进行中：请先点「停止」'); return; } ov.remove(); };
  ov.addEventListener('pointerdown', (e) => { if (e.target === ov) close(); });
  ov.addEventListener('keydown', (e) => { if (e.key === 'Escape') { e.stopPropagation(); close(); } });
  ov.querySelector('[data-act=close]').onclick = close;

  const seedsEl = ov.querySelector('#dcSeeds'), manualEl = ov.querySelector('#dcManual');
  const dcPool = bindCredPool(ov, 'dc');
  hydrateCredPickers(ov);
  const vEl = ov.querySelector('#dcVendor'), depthEl = ov.querySelector('#dcDepth'), concEl = ov.querySelector('#dcConc');
  const verEl = ov.querySelector('#dcVer'), dryEl = ov.querySelector('#dcDry');
  const progEl = ov.querySelector('#dcProg'), resEl = ov.querySelector('#dcRes'), hintEl = ov.querySelector('#dcHint');
  const goBtn = ov.querySelector('#dcGo'), stopBtn = ov.querySelector('#dcStop'), csvBtn = ov.querySelector('#dcCsv'), mergeBtn = ov.querySelector('#dcMerge');
  seedsEl.innerHTML = seedCands.length
    ? seedCands.map((c, i) => `<label style="display:flex;align-items:center;gap:4px"><input type="checkbox" data-idx="${i}"${c.cred ? ' checked' : ''}/> ${U.escHtml(c.node.name)}<span style="opacity:.6">（${U.escHtml(c.host)}${c.cred ? ' · 有凭据' : ''}）</span></label>`).join('')
    : '<span class="bk-empty">拓扑中没有带管理地址的设备：可直接在右侧手工填写种子地址。</span>';
  let disco = null, running = false, stopFlag = false, merged = false;
  // 本次发现使用的凭据库档案顺序（开始发现时定：指定档案 + 按厂家命令集自动匹配的档案）
  let libCredIds = [];

  /** 该设备的候选凭据：监控配置优先，其次凭据库档案（只传 credId，主进程解析），最后手填池（按顺序） */
  const credsFor = (host, name) => {
    const node = state.nodes.find(n => String(n.name) === String(name));
    const mc = node ? monitorCredOf(node.id) : null;
    const out = [];
    if (mc && mc.host === host && (mc.username || mc.password)) out.push({ username: mc.username, password: mc.password, protocol: mc.protocol, port: mc.port, privateKey: mc.authMode === 'key' ? mc.privateKey : '', keyPassphrase: mc.keyPass });
    for (const id of libCredIds) out.push({ credId: id });
    for (const c of parseCredPool(dcPool.lines())) out.push({ username: c.username, password: c.password });
    if (!out.length) out.push({ username: 'admin', password: '' });
    return out;
  };
  const renderProgress = () => {
    if (!disco) return;
    const st = disco.stats();
    progEl.innerHTML = '已查询 <b>' + st.queried + '</b> / 共发现 <b>' + st.devices + '</b> 台（成功 ' + st.ok + ' · 失败 ' + st.failed + '）· 待查 ' + st.pending + ' · 链路 <b>' + st.links + '</b>'
      + (st.truncated ? ' · <b style="color:#f59e0b">已达设备数上限（60），未继续展开</b>' : '');
    hintEl.textContent = running ? '发现中…' : (st.queried ? '发现结束。' : '');
  };
  const renderResult = () => {
    if (!disco) return;
    const devs = disco.devices(), links = disco.links();
    if (!devs.length) { resEl.innerHTML = '<div class="bk-empty">尚未开始发现。</div>'; return; }
    const dRows = devs.map((d, i) => '<tr>'
      + '<td>' + (d.queried ? (d.ok ? '<span style="color:var(--ok,#22c55e)">✓</span>' : '<span style="color:var(--danger)">✕</span>') : (d.claimed ? '…' : '待查')) + '</td>'
      + '<td>' + U.escHtml(d.name || '（未知）') + (d.source === 'seed' ? ' <span style="opacity:.6">种子</span>' : '') + '</td>'
      + '<td>' + U.escHtml(d.host || '—') + '</td>'
      + '<td>' + d.depth + '</td>'
      + '<td>' + U.escHtml(d.discoveredFrom || '—') + '</td>'
      + '<td>' + d.neighborCount + '</td>'
      + '<td>' + U.escHtml([d.vendor, d.model].filter(Boolean).join(' / ') || '—') + '</td>'
      + '<td style="color:var(--danger);font-size:12px">' + U.escHtml(d.error || '') + '</td></tr>').join('');
    const lRows = links.map((l, i) => '<tr><td style="text-align:right;opacity:.6">' + (i + 1) + '</td>'
      + '<td>' + U.escHtml(l.aName || l.aHost || '?') + '</td><td><code style="font-size:12px">' + U.escHtml(l.aIf) + '</code></td>'
      + '<td>' + U.escHtml(l.bName || l.bHost || '?') + '</td><td><code style="font-size:12px">' + U.escHtml(l.bIf) + '</code></td>'
      + '<td>' + l.depth + '</td></tr>').join('');
    resEl.innerHTML = '<b style="font-size:12.5px">发现的设备（' + devs.length + '）</b>'
      + '<table class="nb-table" id="dcDevTable"><tr><th>状态</th><th>设备名</th><th>管理地址</th><th>层</th><th>发现自</th><th>邻居</th><th>厂家/型号</th><th>错误</th></tr>' + dRows + '</table>'
      + '<b style="font-size:12.5px;display:block;margin-top:8px">发现的链路（' + links.length + '）</b>'
      + '<table class="nb-table" id="dcLinkTable"><tr><th style="width:36px">#</th><th>本端</th><th>本端接口</th><th>对端</th><th>对端接口</th><th>层</th></tr>' + lRows + '</table>';
    csvBtn.disabled = !devs.length;
    const usable = links.length > 0;
    mergeBtn.disabled = !usable || running || merged || dryEl.checked;
    mergeBtn.title = dryEl.checked ? '已勾选「仅预览」：不会改动画布' : (!usable ? '没有可合并的链路' : '');
  };

  goBtn.onclick = async () => {
    const seeds = [];
    seedsEl.querySelectorAll('input[type=checkbox]').forEach(cb => { if (cb.checked) seeds.push({ host: seedCands[+cb.dataset.idx].host, name: seedCands[+cb.dataset.idx].node.name }); });
    for (const raw of manualEl.value.replace(/\r\n?/g, '\n').split('\n')) {
      const t = raw.trim();
      if (!t) continue;
      const parts = t.split(/[\s,;]+/).filter(Boolean);
      if (!/^\d{1,3}(?:\.\d{1,3}){3}$/.test(parts[0])) { toast('手工种子地址不合法：' + parts[0]); return; }
      seeds.push({ host: parts[0], name: parts[1] || '' });
    }
    if (!seeds.length) { toast('请至少选择或填写一台种子设备'); return; }
    const vendor = vEl.value, cmds = (DISCO_CMDS[vendor] || DISCO_CMDS.auto).slice(0, 15);
    const withVer = verEl.checked;
    const vcmd = DISCO_VERSION_CMD[vendor] || DISCO_VERSION_CMD.auto;
    // 一次会话内：关分页 + 邻居命令若干 + （可选）版本命令；runOneShot 上限 16 条
    const allCmds = withVer ? cmds.concat([vcmd]).slice(0, 16) : cmds;
    // 凭据顺序：显式勾选的档案优先；若厂家命令集不是「自动尝试」，再按该厂家自动匹配档案补齐（默认项兜底）
    const selIds = dcPool.ids();
    libCredIds = selIds.slice();
    if (vendor && vendor !== 'auto' && window.topoCred && window.topoCred.pick) {
      try {
        const pr = await window.topoCred.pick({ ids: selIds, vendor: vendor });
        if (pr && pr.ok && Array.isArray(pr.ids) && pr.ids.length) libCredIds = pr.ids;
      } catch (e) { /* 自动匹配失败就用手工勾选的 */ }
    }
    disco = U.createDiscovery({ maxDepth: parseInt(depthEl.value, 10), maxDevices: 60 });
    for (const s of seeds) disco.addSeed(s);
    running = true; stopFlag = false; merged = false;
    goBtn.disabled = true; stopBtn.disabled = false; csvBtn.disabled = true; mergeBtn.disabled = true;
    renderResult(); renderProgress();
    const CONC = parseInt(concEl.value, 10) || 2;
    const worker = async () => {
      for (;;) {
        if (stopFlag) return;
        const t = disco.claim();
        if (!t) return;
        const cands = credsFor(t.host, t.name);
        let lastErr = '未取得可用输出';
        let done = false;
        for (const c of cands) {
          if (stopFlag) return;
          const proto = c.protocol || 'ssh';
          const port = c.port ? String(c.port) : (proto === 'telnet' ? '23' : '22');
          try {
            const p = { host: t.host, commands: allCmds, waitMs: 800, cmdTimeoutMs: 8000 };
            if (c.credId) {
              p.credId = c.credId;   // 凭据库档案：账号/口令/协议/端口/前置命令由主进程补齐
            } else {
              p.protocol = proto; p.port = port;
              p.username = c.username || 'admin'; p.password = c.password || '';
              p.privateKey = c.privateKey || ''; p.keyPassphrase = c.keyPassphrase || '';
            }
            p.expectFp = trustedFpOf(t.host, p.port || port);
            const r = await window.topoShell.runOneShot(p);
            if (r.fingerprint && r.fingerprint.fp) rememberTrustedFp(r.fingerprint.host || t.host, r.fingerprint.port || port, r.fingerprint.fp);
            // 逐条命令解析邻居表：取命中邻居最多的一条（auto 命令集会同时下发多家命令）
            let best = null;
            for (const o of (r.outputs || [])) {
              const p = U.parseNeighbors(o && o.text);
              if (p.ok && p.entries.length && (!best || p.entries.length > best.entries.length)) best = p;
            }
            if (best) {
              let ver = null;
              if (withVer) {
                const vt = (r.outputs || []).find(o => o && String(o.cmd || '').trim().toLowerCase() === vcmd);
                ver = U.parseDeviceVersion(vt && vt.text);
              }
              disco.submit(t.id, {
                ok: true, entries: best.entries,
                vendor: (ver && ver.vendor) || (DISCO_CMDS[vendor] ? vendor : ''), model: ver && ver.model, version: ver && ver.version
              });
              done = true;
              break;
            }
            lastErr = r.ok ? '未识别到邻居表输出（设备可能未启用 LLDP/CDP 或需 verbose 命令）' : (r.error || '连接失败');
          } catch (e) {
            lastErr = String((e && e.message) || e);
          }
        }
        if (!done) disco.submit(t.id, { ok: false, error: lastErr });
        renderResult(); renderProgress();
      }
    };
    await Promise.all(Array.from({ length: CONC }, () => worker()));
    running = false; stopFlag = false;
    goBtn.disabled = false; stopBtn.disabled = true;
    renderResult(); renderProgress();
    const st = disco.stats();
    toast('发现结束：' + st.devices + ' 台设备 / ' + st.links + ' 条链路（成功 ' + st.ok + '，失败 ' + st.failed + '）');
    if (st.ok && !dryEl.checked && st.links) toast('点「合并进拓扑」把发现的设备与链路写入当前画布');
  };
  stopBtn.onclick = () => { stopFlag = true; toast('已请求停止：正在进行的设备查询完成后结束'); };
  dryEl.onchange = renderResult;
  csvBtn.onclick = () => {
    if (!disco) return;
    const devs = disco.devices(), links = disco.links();
    const rows = [['类型', '名称', '管理地址', '层', '发现自', '邻居数', '厂家', '型号', '状态', '本端接口', '对端', '对端接口']];
    for (const d of devs) rows.push(['设备', d.name || '', d.host || '', String(d.depth), d.discoveredFrom || '', String(d.neighborCount), d.vendor || '', d.model || '',
      d.queried ? (d.ok ? '成功' : ('失败：' + (d.error || ''))) : (d.claimed ? '查询中' : '待查'), '', '', '']);
    for (const l of links) rows.push(['链路', l.aName || l.aHost || '', l.aHost || '', String(l.depth), '', '', '', '', '', l.aIf, l.bName || l.bHost || '', l.bIf]);
    U.download('拓扑自动发现_' + U.fmtDate() + '.csv', new Blob([U.buildCSV(rows)], { type: 'text/csv;charset=utf-8' }));
    toast('已导出发现结果 CSV（' + devs.length + ' 台设备 / ' + links.length + ' 条链路）');
  };
  mergeBtn.onclick = () => {
    if (!disco || dryEl.checked) { toast('没有可合并的结果'); return; }
    const st = disco.stats();
    if (!st.links) { toast('没有发现任何链路，无可合并'); return; }
    pushUndo();
    const r = U.applyDiscovery(state.nodes, state.links, disco, {});
    if (!r.ok) { toast(r.error || '合并失败'); return; }
    const cleaned = U.sanitizeGraph(state.nodes, state.links, state.texts);
    state.nodes = cleaned.nodes; state.links = cleaned.links; state.texts = cleaned.texts;
    Layout.separateOverlaps(state.nodes);
    renderer.setData(state.nodes, state.links, state.texts, state.regions);
    refreshAll();
    saveGraph();
    merged = true;
    renderResult();
    const parts = [];
    if (r.addedNodes) parts.push('新建 ' + r.addedNodes + ' 台设备');
    if (r.filledMgmt) parts.push('回填 ' + r.filledMgmt + ' 个管理地址');
    if (r.filledVendor) parts.push('回填 ' + r.filledVendor + ' 个厂家');
    if (r.addedLinks) parts.push('新增 ' + r.addedLinks + ' 条连线');
    if (r.updatedLinks) parts.push('补全 ' + r.updatedLinks + ' 条连线接口');
    toast('已合并进拓扑：' + (parts.length ? parts.join('，') : '无变化'));
  };
  setTimeout(() => { if (document.body.contains(ov)) manualEl.focus(); }, 200);
}

/* ================= 三层邻居（BGP / OSPF）与协议视图 =================
 * 并发登录设备执行只读命令（display bgp peer / display ospf peer / show ip bgp summary /
 * show ip ospf neighbor），解析邻接关系与状态，匹配到拓扑后在画布上叠加徽标（连线中点）+ 高亮；
 * 同时产出异常清单：状态非 Full/Established（邻居异常）、拓扑外邻居、规划外邻接。
 * 解析与匹配都在 util.js 的纯函数里（U.parseProtoNeighbors / U.buildProtoTopology，单测覆盖）。 */

/** 一轮三层邻居采集（手动面板与持续监控共用）：chosen 为 deployTargetsOf 勾选项，
 *  protos ['ospf','bgp']、vendor 厂家命令集、fbPatch 备用凭据（{credId} 或手填）。
 *  stopFn 可选提前停止；onDone 每台回调（进度展示）。返回 {obs, errs}。 */
async function protoRunCollect(chosen, protos, vendor, fbPatch, stopFn, onDone) {
  // 一条会话内跑完所选协议的命令（去重关分页命令；runOneShot 上限 16 条）
  const cmds = [];
  for (const p of protos) for (const c of (U.PROTO_PRESETS[p][vendor] || U.PROTO_PRESETS[p].auto)) if (cmds.indexOf(c) < 0) cmds.push(c);
  const obs = [];
  const errs = [];
  const CONC = 2;
  for (let i = 0; i < chosen.length; i += CONC) {
    if (stopFn && stopFn()) break;
    await Promise.all(chosen.slice(i, i + CONC).map(async (c) => {
      const host = c.cred ? c.cred.host : c.host;
      if (!host) return;
      const proto2 = c.cred ? c.cred.protocol : c.protocol;
      const port = c.cred && c.cred.port ? c.cred.port : (proto2 === 'telnet' ? 23 : 22);
      try {
        const p = {
          host, commands: cmds.slice(0, 16), waitMs: 800, cmdTimeoutMs: 8000
        };
        if (c.cred) {
          p.protocol = proto2; p.port = port;
          p.username = c.cred.username; p.password = c.cred.password;
          p.privateKey = c.cred.authMode === 'key' ? c.cred.privateKey : '';
          p.keyPassphrase = c.cred.keyPass || '';
        } else if (fbPatch) {
          Object.assign(p, fbPatch);
        } else return;
        p.expectFp = trustedFpOf(host, p.port || port);
        const r = await window.topoShell.runOneShot(p);
        if (r.fingerprint && r.fingerprint.fp) rememberTrustedFp(r.fingerprint.host || host, r.fingerprint.port || port, r.fingerprint.fp);
        for (const p of protos) {
          let best = null;
          for (const o of (r.outputs || [])) {
            const parsed = U.parseProtoNeighbors(o && o.text, p);
            if (parsed.ok && parsed.entries.length && (!best || parsed.entries.length > best.entries.length)) best = parsed;
          }
          if (best) obs.push({ devId: c.node.id, devName: String(c.node.name || c.node.id), protocol: p, entries: best.entries, host });
          else if (!r.ok) errs.push(c.node.name + '：' + (r.error || '连接失败'));
        }
      } catch (e) { errs.push(c.node.name + '：' + String((e && e.message) || e)); }
      if (onDone) onDone();
    }));
  }
  return { obs, errs };
}

/* ---- 协议邻居持续监控运行时（面板关闭后由主窗口定时器继续；托盘常驻时后台不中断） ---- */
const PROTO_WATCH_KEY = 'nettopo.protoWatch';
const protoWatch = { timer: null, running: false, st: null, cfg: null, lastAt: 0, lastSummary: '', lastErrs: 0 };
/** 面板刷新回调（面板打开时注册，关闭时注销） */
const protoWatchRefreshers = new Set();
function protoWatchLoad() {
  try { protoWatch.cfg = U.normalizeProtoWatch(JSON.parse(localStorage.getItem(PROTO_WATCH_KEY) || 'null')); }
  catch (e) { protoWatch.cfg = U.normalizeProtoWatch(null); }
  return protoWatch.cfg;
}
function protoWatchSave(cfg) {
  protoWatch.cfg = U.normalizeProtoWatch(cfg);
  try { localStorage.setItem(PROTO_WATCH_KEY, JSON.stringify(protoWatch.cfg)); } catch (e) { /* ignore */ }
  return protoWatch.cfg;
}
/** 持续监控的目标设备（按存的 deviceId 映射回当前拓扑，设备被删的自然消失） */
function protoWatchChosen() {
  const ids = new Set(protoWatch.cfg.deviceIds);
  return deployTargetsOf().filter(c => ids.has(c.node.id));
}
function protoWatchSchedule(delayMin) {
  clearTimeout(protoWatch.timer);
  protoWatch.timer = null;
  if (!protoWatch.cfg || !protoWatch.cfg.enabled) return;
  const min = delayMin != null ? delayMin : protoWatch.cfg.intervalMin;
  protoWatch.timer = setTimeout(protoWatchTick, Math.max(0.25, min) * 60000);
}
/** 启动/重启持续监控（配置变更后调用）；浏览器版（无 runOneShot）不启动 */
function protoWatchStart(firstDelayMin) {
  clearTimeout(protoWatch.timer);
  protoWatch.timer = null;
  if (!protoWatch.cfg) protoWatchLoad();
  if (!protoWatch.cfg.enabled) return;
  if (!(window.topoShell && window.topoShell.runOneShot)) { protoWatch.cfg.enabled = false; protoWatchSave(protoWatch.cfg); return; }
  protoWatchSchedule(firstDelayMin != null ? firstDelayMin : protoWatch.cfg.intervalMin);
}
function protoWatchStop() {
  if (protoWatch.cfg) { protoWatch.cfg.enabled = false; protoWatchSave(protoWatch.cfg); }
  clearTimeout(protoWatch.timer);
  protoWatch.timer = null;
  protoWatch.st = null; // 停止即复位去抖状态：重启后重新建立基线（首轮不告警）
}
async function protoWatchTick() {
  protoWatch.timer = null;
  if (!protoWatch.cfg || !protoWatch.cfg.enabled) return;
  if (protoWatch.running) { protoWatchSchedule(1); return; }
  const chosen = protoWatchChosen();
  if (!chosen.length) { protoWatchSchedule(); return; }
  protoWatch.running = true;
  try {
    const protos = protoWatch.cfg.protoMode === 'both' ? ['ospf', 'bgp'] : [protoWatch.cfg.protoMode];
    const fbPatch = protoWatch.cfg.credId ? { credId: protoWatch.cfg.credId } : null;
    const r = await protoRunCollect(chosen, protos, protoWatch.cfg.vendor, fbPatch, null, null);
    const topo = U.buildProtoTopology(state.nodes, state.links, r.obs);
    topo.hosts = r.obs.reduce((m, o) => { m[o.devId] = o.host || m[o.devId] || ''; return m; }, {});
    // 只对状态类异常做告警判定：unmatched/unplanned 是规划口径问题（面板与 CSV 里仍可见），不该每轮响
    const bad = topo.anomalies.filter(a => a.kind === 'state');
    protoWatch.st = U.protoWatchStep(protoWatch.st, bad.length > 0);
    protoWatch.lastAt = Date.now();
    protoWatch.lastErrs = r.errs.length;
    protoWatch.lastSummary = '邻接 ' + topo.stats.sessions + ' 条（正常 ' + topo.stats.ok + ' / 异常 ' + topo.stats.bad + '）'
      + (r.errs.length ? ' · 采集失败 ' + r.errs.length + ' 台' : '');
    if (protoWatch.st.edge === 'alert' && window.topoProto && window.topoProto.record) {
      try {
        await window.topoProto.record({
          items: bad.map(a => ({ deviceId: a.devId, device: a.devName, host: topo.hosts[a.devId] || '', detail: a.detail }))
        });
      } catch (e) { /* 记录失败不阻断下一轮 */ }
    } else if (protoWatch.st.edge === 'clear' && window.topoProto && window.topoProto.record) {
      try {
        await window.topoProto.record({
          items: [{ deviceId: '', device: '持续监控', host: '', detail: '三层邻居状态类异常已全部恢复（连续 2 轮采集无异常）' }],
          clear: true
        });
      } catch (e) { /* ignore */ }
    }
    for (const fn of protoWatchRefreshers) { try { fn(); } catch (e) { /* ignore */ } }
  } finally {
    protoWatch.running = false;
    if (protoWatch.cfg && protoWatch.cfg.enabled) protoWatchSchedule();
  }
}

function openProtoNeighbors() {
  if (!(window.topoShell && window.topoShell.runOneShot)) { toast('三层邻居采集需要桌面版（Electron）环境'); return; }
  const cands = deployTargetsOf();
  if (!cands.length) { toast('当前没有配置管理地址的设备：先为设备填写管理地址'); return; }
  const root = $('#modalRoot');
  const ov = document.createElement('div');
  ov.className = 'overlay';
  ov.innerHTML = `
    <div class="modal" role="dialog" style="width:1060px;height:86vh;display:flex;flex-direction:column">
      <h3>三层邻居与协议视图（BGP / OSPF）</h3>
      <div class="m-sub">并发登录设备执行<b>只读</b>命令读取三层邻居（华为 <code>display ospf peer brief</code> / <code>display bgp peer</code>、思科 <code>show ip ospf neighbor</code> / <code>show ip bgp summary</code>），把邻接关系匹配到拓扑后在画布连线上叠加徽标并高亮。异常清单包含：<b>邻居未建立/未达 Full</b>、<b>拓扑外邻居</b>（认不出是哪台设备）、<b>规划外邻接</b>（两台设备有邻接但拓扑里没有这条链路）。凭据优先取各设备监控配置，可填备用账号。</div>
      <div class="frow" style="display:flex;gap:8px;align-items:flex-end;flex-wrap:wrap">
        <div class="frow" style="margin:0"><label>协议</label>
          <select id="pnProto"><option value="both">OSPF + BGP</option><option value="ospf">仅 OSPF</option><option value="bgp">仅 BGP</option></select>
        </div>
        <div class="frow" style="margin:0"><label>厂家命令集</label>
          <select id="pnVendor"><option value="auto">自动尝试</option><option value="huawei">华为 VRP</option><option value="h3c">H3C Comware</option><option value="cisco">思科 IOS</option><option value="ruijie">锐捷</option></select>
        </div>
        ${credPickerHtml('pn', getCredCache() || [])}
        <label style="display:flex;align-items:center;gap:4px;margin:0"><input id="pnAll" type="checkbox" checked/>全选设备</label>
        <span id="pnHint" class="m-sub" style="margin:0;flex:1">采集范围：</span>
      </div>
      <div id="pnDevs" style="max-height:104px;overflow:auto;border:1px solid var(--border);border-radius:8px;padding:6px 10px;font-size:12.5px;display:flex;flex-wrap:wrap;gap:4px 14px"></div>
      <div class="frow" style="display:flex;gap:8px;align-items:center;flex-wrap:wrap;margin:6px 0 0;padding:6px 10px;border:1px dashed var(--border);border-radius:8px">
        <b style="font-size:12.5px">持续监控</b>
        <label style="display:flex;align-items:center;gap:4px;font-size:12.5px" title="按间隔自动轮询上面勾选的设备：状态类异常（邻居未建立/未达 Full）连续 2 轮才告警、连续 2 轮正常才恢复（记入事件时间线并弹通知）；面板关闭后继续，随本机保存恢复">间隔
          <input id="pwInt" type="number" min="1" max="1440" style="width:58px" value="5"/> 分钟</label>
        <button type="button" class="tb" id="pwGo">开启持续监控（按当前勾选）</button>
        <button type="button" class="tb" id="pwStop" hidden>停止持续监控</button>
        <span id="pwState" class="m-sub" style="margin:0;flex:1"></span>
      </div>
      <div id="pnProg" class="m-sub" style="margin:6px 0 2px;min-height:18px">待开始。</div>
      <div id="pnRes" style="flex:1;overflow:auto;border-top:1px solid var(--border);padding-top:6px;min-height:140px"><div class="bk-empty">点「开始采集」后，邻接关系与异常清单汇总在这里。</div></div>
      <div class="m-actions">
        <input id="pnFilter" type="text" placeholder="筛选：设备 / 邻居 / 状态 / 接口…" style="flex:1"/>
        <button type="button" class="tb" id="pnCsv" disabled>导出 CSV</button>
        <button type="button" class="tb" id="pnClearView" disabled>清除协议视图</button>
        <button type="button" class="tb" id="pnView" disabled>高亮协议视图</button>
        <button type="button" class="tb" id="pnRecord" disabled>异常记入事件时间线</button>
        <button type="button" class="tb" id="pnStop" disabled>停止</button>
        <button type="button" class="tb primary" id="pnGo">开始采集</button>
        <button type="button" class="tb" data-act="close">关闭</button>
      </div>
    </div>`;
  root.appendChild(ov);
  ov.tabIndex = -1; ov.focus();
  let busy = false; // 兼容旧引用：真正的运行标志是下方 running（守卫口径同拓扑发现）
  const close = () => { if (busy || running) { toast('采集进行中：请先点「停止」'); return; } protoWatchRefreshers.delete(refreshPw); ov.remove(); };
  ov.addEventListener('pointerdown', (e) => { if (e.target === ov) close(); });
  ov.addEventListener('keydown', (e) => { if (e.key === 'Escape') { e.stopPropagation(); close(); } });
  ov.querySelector('[data-act=close]').onclick = close;

  // 持续监控：按当前勾选设备/协议/厂家/凭据开启定时轮询（面板关闭后继续，随本机保存恢复）
  const pwGo = ov.querySelector('#pwGo'), pwStopBtn = ov.querySelector('#pwStop'), pwStateEl = ov.querySelector('#pwState'), pwIntEl = ov.querySelector('#pwInt');
  protoWatchLoad();
  pwIntEl.value = String(protoWatch.cfg.intervalMin);
  function refreshPw() {
    const cfg = protoWatch.cfg || U.normalizeProtoWatch(null);
    pwGo.hidden = !!cfg.enabled;
    pwStopBtn.hidden = !cfg.enabled;
    if (!cfg.enabled) { pwStateEl.textContent = '未开启'; return; }
    const alive = protoWatchChosen().length;
    pwStateEl.textContent = '运行中：' + alive + ' 台设备 · ' + (cfg.protoMode === 'both' ? 'OSPF+BGP' : cfg.protoMode.toUpperCase())
      + ' · 每 ' + cfg.intervalMin + ' 分钟'
      + (protoWatch.lastAt ? ' · 最近一轮：' + protoWatch.lastSummary + '（' + new Date(protoWatch.lastAt).toLocaleTimeString() + '）' : ' · 等待首轮采集')
      + (protoWatch.st && protoWatch.st.alerting ? ' · 【告警中】' : '');
  }
  protoWatchRefreshers.add(refreshPw);
  refreshPw();
  pwGo.onclick = () => {
    const chosen = [...devsEl.querySelectorAll('input[type=checkbox]')].filter(cb => cb.checked).map(cb => cands[+cb.dataset.idx]).filter(Boolean);
    if (!chosen.length) { toast('持续监控需要先勾选至少一台设备'); return; }
    const credId = (pnCred.patch() && pnCred.patch().credId) || '';
    protoWatchSave({
      enabled: true,
      intervalMin: Math.max(1, Math.min(1440, parseInt(pwIntEl.value, 10) || 5)),
      protoMode: protoEl.value,
      vendor: vEl.value,
      deviceIds: chosen.map(c => c.node.id),
      credId: credId
    });
    protoWatch.st = null;
    protoWatchStart(0.05); // 约 3 秒后首轮（建立基线，首轮不告警）
    refreshPw();
    toast('已开启三层邻居持续监控：' + chosen.length + ' 台设备，每 ' + protoWatch.cfg.intervalMin + ' 分钟一轮（面板关闭后继续）');
  };
  pwStopBtn.onclick = () => { protoWatchStop(); refreshPw(); toast('已停止三层邻居持续监控'); };

  const devsEl = ov.querySelector('#pnDevs'), protoEl = ov.querySelector('#pnProto'), vEl = ov.querySelector('#pnVendor');
  const allEl = ov.querySelector('#pnAll');
  const pnCred = bindCredPicker(ov, 'pn');
  hydrateCredPickers(ov);
  const progEl = ov.querySelector('#pnProg'), resEl = ov.querySelector('#pnRes'), filterEl = ov.querySelector('#pnFilter');
  const goBtn = ov.querySelector('#pnGo'), stopBtn = ov.querySelector('#pnStop'), csvBtn = ov.querySelector('#pnCsv');
  const viewBtn = ov.querySelector('#pnView'), clearViewBtn = ov.querySelector('#pnClearView'), recBtn = ov.querySelector('#pnRecord');
  devsEl.innerHTML = cands.map((c, i) => {
    const mark = c.cred ? '<span style="color:var(--ok,#22c55e)" title="使用监控配置里保存的凭据">●</span>' : '<span style="color:#f59e0b" title="无保存凭据，将使用备用账号">●</span>';
    return `<label style="display:flex;align-items:center;gap:4px"><input type="checkbox" data-idx="${i}" checked/> ${mark} ${U.escHtml(c.node.name)}<span style="opacity:.6">（${U.escHtml(c.host)}）</span></label>`;
  }).join('');
  allEl.onchange = () => devsEl.querySelectorAll('input[type=checkbox]').forEach(cb => { cb.checked = allEl.checked; });
  let proto = null, running = false, stopFlag = false;

  const renderProto = () => {
    if (!proto) return;
    const st = proto.stats;
    const chip = (label, n, color) => `<span style="display:inline-block;margin-right:12px;color:${color || 'inherit'}"><b>${label}</b> ${n}</span>`;
    const head = '<div style="margin:0 0 6px">' + chip('邻接会话', st.sessions)
      + chip('状态正常', st.ok, 'var(--ok,#22c55e)') + chip('状态异常', st.bad, st.bad ? 'var(--danger)' : 'inherit')
      + chip('覆盖连线', st.onLinks) + chip('拓扑外邻居', st.unmatched, st.unmatched ? '#f59e0b' : 'inherit')
      + chip('规划外邻接', st.unplanned, st.unplanned ? '#f59e0b' : 'inherit') + '</div>';
    const kw = (filterEl.value || '').trim().toLowerCase();
    const keep = (s) => !kw || String(s).toLowerCase().includes(kw);
    const adjRows = proto.adj.filter(a => keep([a.devName, a.peer, a.peerId, a.state, a.ifn, a.peerDevName, a.protocol].join(' '))).map(a => '<tr>'
      + '<td>' + (a.protocol === 'bgp' ? 'BGP' : 'OSPF') + '</td>'
      + '<td>' + U.escHtml(a.devName) + '</td>'
      + '<td><code>' + U.escHtml(a.peer || a.peerId || '—') + '</code></td>'
      + '<td>' + U.escHtml(a.as ? 'AS' + a.as : '—') + '</td>'
      + '<td>' + (a.stateOk ? '<span style="color:var(--ok,#22c55e)">' + U.escHtml(a.state || '?') + '</span>' : '<b style="color:var(--danger)">' + U.escHtml(a.state || '未知') + '</b>') + '</td>'
      + '<td><code style="font-size:11.5px">' + U.escHtml(a.ifn || '—') + '</code></td>'
      + '<td>' + U.escHtml(a.peerDevName || '（未匹配）') + (a.matchedBy ? '<span style="opacity:.55"> · ' + U.escHtml({ ip: '地址', id: 'Router ID', iface: '接口' }[a.matchedBy] || a.matchedBy) + '</span>' : '') + '</td>'
      + '<td>' + (a.linkId ? '<span style="color:var(--ok,#22c55e)">✓ 已标记</span>' : '<span style="opacity:.6">—</span>') + '</td></tr>').join('');
    const anomRows = proto.anomalies.filter(a => keep([a.devName, a.peer, a.detail].join(' '))).map(a => '<tr>'
      + '<td>' + ({ state: '<b style="color:var(--danger)">邻居异常</b>', unmatched: '<b style="color:#f59e0b">拓扑外邻居</b>', unplanned: '<b style="color:#f59e0b">规划外邻接</b>' }[a.kind] || a.kind) + '</td>'
      + '<td>' + U.escHtml(a.devName) + '</td><td><code>' + U.escHtml(a.peer || '—') + '</code></td>'
      + '<td>' + (a.protocol === 'bgp' ? 'BGP' : 'OSPF') + '</td><td style="font-size:12px">' + U.escHtml(a.detail) + '</td></tr>').join('');
    resEl.innerHTML = head
      + '<table class="nb-table" id="pnAdjTable"><tr><th>协议</th><th>本端设备</th><th>邻居</th><th>AS</th><th>状态</th><th>接口</th><th>匹配到</th><th>画布</th></tr>' + adjRows + '</table>'
      + '<b style="font-size:12.5px;display:block;margin-top:8px">异常清单（' + proto.anomalies.length + '）</b>'
      + (proto.anomalies.length
        ? '<table class="nb-table" id="pnAnomTable"><tr><th style="width:92px">类型</th><th>本端设备</th><th>邻居</th><th>协议</th><th>说明</th></tr>' + anomRows + '</table>'
        : '<div class="bk-empty">没有异常：所有已采集的邻接都建立且都能匹配到拓扑链路。</div>');
    csvBtn.disabled = !proto.adj.length;
    viewBtn.disabled = !proto.linkIds.length;
    clearViewBtn.disabled = !proto.linkIds.length;
    recBtn.disabled = !proto.anomalies.length;
  };
  filterEl.addEventListener('input', renderProto);

  goBtn.onclick = async () => {
    const chosen = [...devsEl.querySelectorAll('input[type=checkbox]')].filter(cb => cb.checked).map(cb => cands[+cb.dataset.idx]).filter(Boolean);
    if (!chosen.length) { toast('请勾选至少一台设备'); return; }
    const mode = protoEl.value;
    const protos = mode === 'both' ? ['ospf', 'bgp'] : [mode];
    const vendor = vEl.value;
    const fbPatch = pnCred.any() ? pnCred.patch() : null;
    running = true; stopFlag = false;
    goBtn.disabled = true; stopBtn.disabled = false; csvBtn.disabled = true; viewBtn.disabled = true; clearViewBtn.disabled = true; recBtn.disabled = true;
    proto = null;
    let done = 0;
    resEl.innerHTML = '<div class="bk-empty">采集中：' + chosen.length + ' 台设备（并发 2）…</div>';
    const r = await protoRunCollect(chosen, protos, vendor, fbPatch, () => stopFlag, () => {
      done++;
      progEl.textContent = '采集进度 ' + done + ' / ' + chosen.length + ' 台…';
    });
    const obs = r.obs, errs = r.errs;
    proto = U.buildProtoTopology(state.nodes, state.links, obs);
    proto.hosts = obs.reduce((m, o) => { m[o.devId] = o.host || m[o.devId] || ''; return m; }, {});
    running = false; stopFlag = false;
    goBtn.disabled = false; stopBtn.disabled = true;
    const st = proto.stats;
    progEl.innerHTML = '采集完成：' + obs.length + ' 组协议输出 · 邻接 ' + st.sessions + ' 条（正常 ' + st.ok + ' / 异常 ' + st.bad + '）· 覆盖连线 ' + st.onLinks + ' 条'
      + (st.unmatched ? ' · <b style="color:#f59e0b">拓扑外邻居 ' + st.unmatched + '</b>' : '')
      + (st.unplanned ? ' · <b style="color:#f59e0b">规划外邻接 ' + st.unplanned + '</b>' : '')
      + (errs.length ? ' · <span style="color:var(--danger)">失败 ' + errs.length + ' 台（' + U.escHtml(errs.slice(0, 3).join('；')) + '）</span>' : '');
    renderProto();
    if (st.onLinks) { window.__protoView.set(proto); toast('已按协议视图高亮 ' + st.onLinks + ' 条连线（徽标显示邻接状态）'); }
  };
  stopBtn.onclick = () => { stopFlag = true; toast('已请求停止'); };
  viewBtn.onclick = () => { if (proto) { window.__protoView.set(proto); toast('已高亮 ' + proto.linkIds.length + ' 条连线'); } };
  clearViewBtn.onclick = () => { window.__protoView.clear(); toast('已清除协议视图叠加'); };
  recBtn.onclick = async () => {
    if (!proto) { toast('还没有采集结果'); return; }
    if (!(window.topoProto && window.topoProto.record)) { toast('记入事件时间线需要桌面版（Electron）环境'); return; }
    const items = proto.anomalies.map(a => ({
      deviceId: a.devId, device: a.devName, host: (proto.hosts && proto.hosts[a.devId]) || '', detail: a.detail
    }));
    if (!items.length) { toast('没有异常可记录'); return; }
    try {
      const r = await window.topoProto.record({ items });
      toast(r && r.ok ? ('已记入事件时间线 ' + r.recorded + ' 条（监控 ▾ 监控中心 → 事件时间线）') : ('记录失败：' + ((r && r.error) || '未知')));
    } catch (e) { toast('记录失败：' + String((e && e.message) || e)); }
  };
  csvBtn.onclick = () => {
    if (!proto) { toast('还没有采集结果'); return; }
    const rows = [['类型', '协议', '本端设备', '邻居', 'Router ID', 'AS', '状态', '接口', '匹配到设备', '匹配依据', '画布连线', '说明']];
    for (const a of proto.adj) {
      rows.push(['邻接', a.protocol === 'bgp' ? 'BGP' : 'OSPF', a.devName, a.peer, a.peerId, a.as, a.state, a.ifn, a.peerDevName, a.matchedBy, a.linkId, a.stateOk ? '正常' : '异常']);
    }
    for (const a of proto.anomalies) rows.push(['异常', a.protocol === 'bgp' ? 'BGP' : 'OSPF', a.devName, a.peer, '', '', a.kind, '', '', '', '', a.detail]);
    U.download('三层邻居_' + U.fmtDate() + '.csv', new Blob([U.buildCSV(rows)], { type: 'text/csv;charset=utf-8' }));
    toast('已导出 CSV（邻接 ' + proto.adj.length + ' 条 / 异常 ' + proto.anomalies.length + ' 条）');
  };
  setTimeout(() => { if (document.body.contains(ov)) goBtn.focus(); }, 200);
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

function openL2Infer() {
  const renderer = TopoApp.core.renderer;
  if (!(window.topoDiag && window.topoDiag.snmpWalk)) { toast('二层拓扑推断需要桌面版（Electron）环境'); return; }
  const cands = state.nodes
    .map(n => {
      const mc = normalizeMonitorHosts(state.monitorCfg[n.id]) || [];
      const row = mc.find(r => r && r.host && r.snmpEnabled) || mc.find(r => r && r.host) || null;
      const host = row ? row.host : (U.nodeMgmts(n)[0] || '');
      return { node: n, host, snmp: row && row.snmpEnabled ? row : null };
    })
    .filter(c => c.host);
  if (!cands.length) { toast('当前没有带管理地址的设备：先为设备填写管理地址'); return; }
  const root = $('#modalRoot');
  const ov = document.createElement('div');
  ov.className = 'overlay';
  ov.innerHTML = `
    <div class="modal" role="dialog" style="width:1080px;height:86vh;display:flex;flex-direction:column">
      <h3>二层拓扑推断（SNMP 转发表）</h3>
      <div class="m-sub">读各交换机的网桥转发表（<code>dot1dTpFdbTable</code> + <code>dot1dBasePortIfIndex</code>），按「<b>同一批 MAC 只出现在这一对端口上</b>」反推交换机之间的链路——适用于<b>不开 LLDP/CDP 的老设备</b>。判据从强到弱：① 双方各自在唯一端口上看到<b>对方的桥 MAC</b>（最强）；② 转发表在两端都独占的交集。交集里的 MAC 在任一方<b>其他端口</b>也出现时不判链路（那多半是共享网段/环路）；双方认定的端口不一致时只报「疑似」。<b>推断结果与实测（LLDP/CDP）是两回事</b>，合并进拓扑后画布用虚线与图例区分。凭据取各设备「设备监控」里的 SNMP 配置（v2c 团体字 / v3 用户）。</div>
      <div class="frow" style="display:flex;gap:10px;align-items:flex-end;flex-wrap:wrap">
        <div class="frow" style="margin:0"><label>团体字（未配 SNMP 的设备用这个）</label><input id="l2Comm" type="text" value="public" style="width:110px" spellcheck="false"/></div>
        <div class="frow" style="margin:0"><label>单表行数上限</label><select id="l2Max"><option value="512">512</option><option value="2048" selected>2048</option><option value="8192">8192（大表）</option></select></div>
        <div class="frow" style="margin:0"><label>并发</label><select id="l2Conc"><option value="1">1 台</option><option value="2" selected>2 台</option><option value="4">4 台</option></select></div>
        <label style="display:flex;align-items:center;gap:4px;margin:0 0 4px"><input id="l2All" type="checkbox" checked/>全选设备</label>
        <span id="l2Hint" class="m-sub" style="margin:0;flex:1"></span>
      </div>
      <div id="l2Devs" style="max-height:120px;overflow:auto;border:1px solid var(--border);border-radius:8px;padding:6px 10px;font-size:12.5px;display:flex;flex-wrap:wrap;gap:4px 14px"></div>
      <div id="l2Res" style="flex:1;overflow:auto;border-top:1px solid var(--border);padding-top:8px;min-height:140px;margin-top:8px"><div class="bk-empty">点「采集并推断」后结果汇总在这里。</div></div>
      <div class="m-actions">
        <button type="button" class="tb" id="l2Csv" disabled>导出推断结果 CSV</button>
        <span style="flex:1"></span>
        <button type="button" class="tb" id="l2Stop" disabled>停止</button>
        <button type="button" class="tb primary" id="l2Go"><i class="ic" data-ic="search"></i>采集并推断</button>
        <button type="button" class="tb" id="l2Merge" disabled>合并进拓扑（标注推断）</button>
        <button type="button" class="tb" data-act="close">关闭</button>
      </div>
    </div>`;
  root.appendChild(ov);
  ov.tabIndex = -1; ov.focus();
  const close = () => ov.remove();
  ov.addEventListener('pointerdown', (e) => { if (e.target === ov) close(); });
  ov.addEventListener('keydown', (e) => { if (e.key === 'Escape') { e.stopPropagation(); close(); } });
  ov.querySelector('[data-act=close]').onclick = close;
  const devsEl = ov.querySelector('#l2Devs'), resEl = ov.querySelector('#l2Res'), hintEl = ov.querySelector('#l2Hint');
  const goBtn = ov.querySelector('#l2Go'), stopBtn = ov.querySelector('#l2Stop'), csvBtn = ov.querySelector('#l2Csv'), mergeBtn = ov.querySelector('#l2Merge');
  devsEl.innerHTML = cands.map((c, i) => `<label style="display:flex;align-items:center;gap:4px" title="${c.snmp ? '使用设备监控里的 SNMP 配置' : '用上方团体字'}"><input type="checkbox" data-idx="${i}" checked/> ${c.snmp ? '<span style="color:var(--ok,#22c55e)">●</span>' : '<span style="color:#f59e0b">●</span>'} ${U.escHtml(c.node.name)}<span style="opacity:.6">（${U.escHtml(c.host)}）</span></label>`).join('');
  ov.querySelector('#l2All').addEventListener('change', (e) => {
    devsEl.querySelectorAll('input[type=checkbox]').forEach(cb => { cb.checked = e.target.checked; });
  });
  let result = null, stopFlag = false;

  /** 采集一台交换机：桥地址 / 端口→ifIndex / 转发表三张 + 接口名 */
  const collectOne = async (c) => {
    const base = { host: c.host, port: 161, timeoutMs: 2500, max: parseInt(ov.querySelector('#l2Max').value, 10) || 2048 };
    if (c.snmp) {
      const v3 = String(c.snmp.snmpVersion || 'v2c') === 'v3';
      Object.assign(base, {
        version: v3 ? 'v3' : 'v2c',
        community: c.snmp.snmpCommunity || 'public',
        v3User: c.snmp.snmpV3User || '', v3AuthProto: c.snmp.snmpV3AuthProto || 'sha', v3AuthPass: c.snmp.snmpV3AuthPass || '',
        v3PrivProto: c.snmp.snmpV3PrivProto || 'aes', v3PrivPass: c.snmp.snmpV3PrivPass || ''
      });
      if (c.snmp.snmpPort) base.port = parseInt(c.snmp.snmpPort, 10) || 161;
    } else {
      base.community = ov.querySelector('#l2Comm').value.trim() || 'public';
    }
    const walk = (oid) => window.topoDiag.snmpWalk(Object.assign({}, base, { oid }));
    const addr = await walk(L2.OIDS.bridgeAddr);
    const p2i = await walk(L2.OIDS.portIfIndex);
    const fdbAddr = await walk(L2.OIDS.fdbAddress);
    const fdbPort = await walk(L2.OIDS.fdbPort);
    const fdbStat = await walk(L2.OIDS.fdbStatus);
    const ifName = await walk(L2.OIDS.ifName);
    let ifDesc = { varbinds: [] };
    if (!(ifName.varbinds || []).length) ifDesc = await walk(L2.OIDS.ifDescr);
    const maxRows = base.max;
    const truncated = [fdbAddr, fdbPort, fdbStat].some(r => (r.varbinds || []).length >= maxRows);
    const err = [addr, p2i, fdbAddr, fdbPort].map(r => r && r.error).filter(Boolean)[0] || '';
    const fdb = L2.parseFdb(fdbAddr.varbinds, fdbPort.varbinds, fdbStat.varbinds);
    return {
      id: c.node.id, name: c.node.name, host: c.host,
      bridgeAddr: L2.parseBridgeAddr(addr.varbinds),
      portIfIndex: L2.parsePortIfIndex(p2i.varbinds),
      ifNames: Object.assign({}, L2.parseIfNames(ifDesc.varbinds), L2.parseIfNames(ifName.varbinds)),
      fdb, truncated, error: fdb.length ? '' : (err || '未读到转发表（设备可能不是交换机 / 未启用 BRIDGE-MIB / 团体字无权限）')
    };
  };

  const run = async () => {
    const chosen = [...devsEl.querySelectorAll('input[type=checkbox]')].filter(cb => cb.checked).map(cb => cands[+cb.dataset.idx]).filter(Boolean);
    if (chosen.length < 2) { toast('至少勾选两台交换机（链路是两台之间的事）'); return; }
    result = null; mergeBtn.disabled = true; csvBtn.disabled = true;
    goBtn.disabled = true; stopBtn.disabled = false; stopFlag = false;
    const tables = [], fails = [];
    const CONC = parseInt(ov.querySelector('#l2Conc').value, 10) || 2;
    const t0 = Date.now();
    for (let i = 0; i < chosen.length; i += CONC) {
      if (stopFlag) break;
      await Promise.all(chosen.slice(i, i + CONC).map(async (c) => {
        hintEl.textContent = '采集中：' + c.node.name + '（' + c.host + '）…';
        try {
          const t = await collectOne(c);
          tables.push(t);
          if (!t.fdb.length) fails.push(c.node.name + '（' + (t.error || '无转发表') + '）');
        } catch (e) { fails.push(c.node.name + '（' + String((e && e.message) || e) + '）'); }
      }));
    }
    hintEl.textContent = '';
    goBtn.disabled = false; stopBtn.disabled = true;
    if (!tables.filter(t => t.fdb.length).length) {
      resEl.innerHTML = '<div class="ipam-conflict">没有采到任何转发表：' + U.escHtml(fails.join('、') || '请核对 SNMP 配置') + '</div>';
      return;
    }
    result = L2.inferLinks(tables);
    result.tables = tables;
    result.fails = fails;
    result.ms = Date.now() - t0;
    renderResult();
  };

  const renderResult = () => {
    if (!result) return;
    const st = result.stats;
    const conf = { high: '<b style="color:#22c55e">强</b>（桥地址命中）', medium: '<b style="color:#0ea5e9">中</b>（独占交集）', low: '<span style="color:#f59e0b">弱</span>（仅 1 个独占 MAC）' };
    const rows = result.links.map(l => `<tr>
      <td>${U.escHtml(l.aName)}</td><td><code style="font-size:12px">${U.escHtml(l.aIf)}</code></td>
      <td>${U.escHtml(l.bName)}</td><td><code style="font-size:12px">${U.escHtml(l.bIf)}</code></td>
      <td style="text-align:right">${l.unique}</td><td style="text-align:right">${l.shared}</td>
      <td>${conf[l.confidence] || l.confidence}${l.truncated ? ' <span style="color:#f59e0b" title="采集被上限截断，置信度已下调">截断</span>' : ''}</td>
      <td style="font-size:12px;opacity:.8">${U.escHtml((l.evidence || []).join('、'))}</td></tr>`).join('');
    const amb = (result.ambiguous || []).map(a => `<tr><td>${U.escHtml(a.aName)}</td><td><code style="font-size:12px">${U.escHtml(a.aIf)}</code></td>
      <td>${U.escHtml(a.bName)}</td><td><code style="font-size:12px">${U.escHtml(a.bIf)}</code></td><td colspan="4" style="color:#f59e0b">${U.escHtml(a.reason)}（共有 MAC ${a.shared}，不判链路）</td></tr>`).join('');
    const tbl = result.tables.map(t => `<tr><td>${U.escHtml(t.name)}</td><td>${U.escHtml(t.host)}</td>
      <td style="text-align:right">${t.fdb.length}</td><td style="font-size:12px">${t.bridgeAddr ? U.escHtml(t.bridgeAddr.replace(/(..)(?=.)/g, '$1:')) : '—'}</td>
      <td style="text-align:right">${Object.keys(t.portIfIndex).length}</td>
      <td style="font-size:12px">${t.fdb.length ? (t.error ? '' : '正常') : '<span style="color:var(--danger)">' + U.escHtml(t.error || '无数据') + '</span>'}${t.truncated ? ' <span style="color:#f59e0b">（表已截断）</span>' : ''}</td></tr>`).join('');
    resEl.innerHTML = `
      <div class="comp-total">采集 ${result.tables.filter(t => t.fdb.length).length} 台（转发表合计 <b>${st.macs}</b> 条 MAC）· 比较 <b>${st.pairs}</b> 对设备 · 推断出 <b>${result.links.length}</b> 条链路 · 疑似（不判）<b>${result.ambiguous.length}</b> 条 · 耗时 ${result.ms} ms${failsText(result)}</div>
      ${result.links.length ? `<table class="nb-table"><tr><th>设备 A</th><th>端口 A</th><th>设备 B</th><th>端口 B</th><th>独占 MAC</th><th>共有 MAC</th><th>置信度</th><th>证据</th></tr>${rows}</table>` : '<div class="bk-empty">没有推断出链路：两台设备之间没有转发表交集，或交集 MAC 在双方的其他端口上也出现（共享网段不判链路）。</div>'}
      ${result.ambiguous.length ? `<div class="m-sub" style="margin:8px 0 2px">疑似但<b>不判</b>（歧义：多个端口并列最优或双方认定不一致，通常是共享网段/环路）</div>
        <table class="nb-table"><tr><th>设备 A</th><th>端口 A</th><th>设备 B</th><th>端口 B</th><th colspan="4">原因</th></tr>${amb}</table>` : ''}
      <div class="m-sub" style="margin-top:8px">采集明细</div>
      <table class="nb-table"><tr><th>设备</th><th>管理地址</th><th>转发表条数</th><th>桥 MAC</th><th>端口映射</th><th>状态</th></tr>${tbl}</table>
      <div class="m-sub" style="margin-top:8px">判据：独占交集 = 该批 MAC 在这两台设备上都只挂这一对端口；桥地址命中 = 双方各自在唯一端口上看到对方的桥 MAC（最强证据）。转发表是<b>学到的</b>，会随流量变化；合并进拓扑后以虚线与实测链路区分，建议核对后再据此施工。</div>`;
    csvBtn.disabled = !result.links.length;
    mergeBtn.disabled = !result.links.length;
  };
  const failsText = (r) => (r.fails && r.fails.length) ? ` · <span style="color:#f59e0b">失败 ${r.fails.length} 台：${U.escHtml(r.fails.join('、'))}</span>` : '';

  csvBtn.onclick = () => {
    if (!result) return;
    const rows = [['设备A', '端口A', '设备B', '端口B', '独占MAC', '共有MAC', '置信度', '证据', '备注']];
    for (const l of result.links) rows.push([l.aName, l.aIf, l.bName, l.bIf, String(l.unique), String(l.shared), l.confidence, (l.evidence || []).join('、'), l.note || '']);
    for (const a of (result.ambiguous || [])) rows.push([a.aName, a.aIf, a.bName, a.bIf, '', String(a.shared), '疑似（不判）', a.reason, '']);
    U.download('二层拓扑推断_' + U.fmtDate() + '.csv', new Blob([U.buildCSV(rows)], { type: 'text/csv;charset=utf-8' }));
    toast('已导出推断结果 CSV（' + result.links.length + ' 条链路，' + (result.ambiguous || []).length + ' 条疑似）');
  };
  mergeBtn.onclick = () => {
    if (!result || !result.links.length) return;
    const exist = new Set(state.links.map(l => [l.a, l.b].sort().join('|')));
    const add = [];
    for (const l of result.links) {
      const k = [l.aId, l.bId].sort().join('|');
      if (exist.has(k)) continue;      // 已有这条链路（无论实测还是先前推断）：不重复添加
      exist.add(k);
      add.push(l);
    }
    if (!add.length) { toast('推断出的链路在拓扑里都已存在，无需合并'); return; }
    pushUndo();
    for (const l of L2.toGraphLinks(add, { uid: () => U.uid('l') })) state.links.push(l);
    renderer.setData(state.nodes, state.links, state.texts, state.regions);
    refreshAll();
    saveGraph();
    toast('已合并 ' + add.length + ' 条链路（标注为 SNMP 推断，画布上以虚线显示）' + (add.some(l => l.confidence === 'low') ? '；其中含低置信项，建议核对' : ''));
  };
  stopBtn.onclick = () => { stopFlag = true; toast('已请求停止：正在进行的采集完成后结束'); };
  goBtn.onclick = run;
  // 测试挂具：注入采集结果，直接验证推断与界面渲染（不依赖真实 SNMP 设备）
  /** @type {any} */ (ov).__l2inject = (tables) => { result = L2.inferLinks(tables); result.tables = tables; result.fails = []; result.ms = 0; renderResult(); return result; };
  globalThis.__l2Panel = ov;
  setTimeout(() => { if (document.body.contains(ov)) ov.querySelector('#l2Go').focus(); }, 250);
}

// 已抽出到 js/app-reports.js（阶段 2）：SLA / 巡检报告 / 工作台 / 规划核对 / 端口台账 / 取证 / 容量


// 已抽出到 js/app-config-ops.js（阶段 2）：团队基线包 / 合规检查

TopoApp.features.proto = { openMacTrace, openBatchInspect, openOnboardWizard, parseCredPool, openTopoDiscovery, protoRunCollect, protoWatchLoad, protoWatchSave, protoWatchChosen, protoWatchSchedule, protoWatchStart, protoWatchStop, protoWatchTick, openProtoNeighbors, openIpam, openIpamAudit, openL2Infer };
Object.assign(TopoApp.fns, TopoApp.features.proto);
})();
