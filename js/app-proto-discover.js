// @ts-check
/* ============================================================
 * NetTopo app-proto-discover.js —— 批量巡检、设备纳管预配向导与拓扑自动发现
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

TopoApp.features.protoDiscover = { openBatchInspect, openOnboardWizard, parseCredPool, openTopoDiscovery };
Object.assign(TopoApp.fns, TopoApp.features.protoDiscover);
})();
