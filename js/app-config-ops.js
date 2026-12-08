// @ts-check
/* ============================================================
 * NetTopo app-config-ops.js —— 配置下发、合规检查、基线包与配置生成
 * 阶段 2 从 app.js 抽出；依赖 app-core.js 的共享状态与晚绑定桥。
 * ============================================================ */
(function () {
'use strict';
const { U, $, state } = TopoApp.core;
// 仍留在 app.js 的公共函数：晚绑定，调用时再解析（见 app-core.js 的 late 代理）
const { toast, confirmBox, openModal, bindCredPicker, credPickerHtml, hydrateCredPickers,
        trustedFpOf, rememberTrustedFp, fallbackCopy, monitorCredOf, normalizeMonitorHosts,
        openAiAnalysis, getCredCache } = TopoApp.late;

/* ================= 配置变更的「易变行」忽略规则 =================
 * 设备配置里天天变却不代表有人改配置的行（时钟、运行时长、构建时间戳、会话计数器……）——
 * 不忽略它们，「配置有变化」告警每天必然误报。规则为正则（大小写不敏感、逐行匹配），
 * 命中即视为噪声行：既不参与变更判定，也不产生新备份文件。规则存本机设置、全局生效。 */
async function openConfigIgnoreRules() {
  if (!(window.topoConfigBackup && window.topoConfigBackup.ignoreGet)) { toast('该功能需要桌面版（Electron）环境'); return; }
  const cur = await window.topoConfigBackup.ignoreGet();
  if (!cur || !cur.ok) { toast('读取规则失败：' + ((cur && cur.error) || '未知错误')); return; }
  const root = $('#modalRoot');
  const ov = document.createElement('div');
  ov.className = 'overlay';
  ov.innerHTML = `
    <div class="modal" role="dialog" style="width:760px;height:74vh;display:flex;flex-direction:column">
      <h3>配置变更忽略规则（易变行）</h3>
      <div class="m-sub">每行一条<b>正则</b>（大小写不敏感、逐行匹配）：命中的行视为噪声，<b>不参与「配置有变化」判定</b>，也不会因此新增备份文件。用于时钟、运行时长、构建时间戳、会话/计数器这类天天变但不代表有人改配置的行。最多 30 条。</div>
      <div class="frow" style="flex:1;min-height:0;display:flex;flex-direction:column">
        <label>规则列表（一行一条，留空行忽略）</label>
        <textarea id="igText" spellcheck="false" style="flex:1;min-height:120px;font-family:ui-monospace,Consolas,monospace;font-size:12px"></textarea>
      </div>
      <div id="igHint" class="m-sub" style="margin:2px 0"></div>
      <div class="m-actions">
        <button type="button" class="tb" id="igDefaults">恢复默认规则</button>
        <span style="flex:1"></span>
        <button type="button" class="tb" data-act="close">关闭</button>
        <button type="button" class="tb primary" id="igSave">保存</button>
      </div>
    </div>`;
  root.appendChild(ov);
  ov.tabIndex = -1; ov.focus();
  const close = () => ov.remove();
  ov.addEventListener('pointerdown', (e) => { if (e.target === ov) close(); });
  ov.addEventListener('keydown', (e) => { if (e.key === 'Escape') { e.stopPropagation(); close(); } });
  ov.querySelector('[data-act=close]').onclick = close;
  const ta = ov.querySelector('#igText'), hintEl = ov.querySelector('#igHint');
  ta.value = (cur.rules || []).join('\n');
  hintEl.textContent = '当前 ' + (cur.rules || []).length + ' 条' + (cur.isDefault ? '（内置默认）' : '（自定义）');
  ov.querySelector('#igDefaults').onclick = () => {
    ta.value = (cur.defaults || []).join('\n');
    hintEl.textContent = '已填入内置默认规则（' + (cur.defaults || []).length + ' 条），点「保存」生效';
  };
  ov.querySelector('#igSave').onclick = async () => {
    const rules = ta.value.split('\n').map(s => s.trim()).filter(Boolean);
    // 先本地编译一遍，把「第几条写坏了」直接指出来（主进程也会再校验一次）
    for (let i = 0; i < rules.length; i++) {
      try { new RegExp(rules[i], 'i'); } catch (e) { toast('第 ' + (i + 1) + ' 条正则无法编译：' + ((e && e.message) || e)); return; }
    }
    const r = await window.topoConfigBackup.ignoreSet(rules);
    if (!r || !r.ok) { toast('保存失败：' + ((r && r.error) || '未知错误')); return; }
    toast('已保存 ' + (r.rules || []).length + ' 条忽略规则（对后续备份变更判定立即生效）');
    close();
  };
  setTimeout(() => { if (document.body.contains(ov)) ta.focus(); }, 200);
}

/* ================= 配置变更下发（变更单 → dry-run → 强制前置备份 → 逐行下发 → 回滚/审计） =================
 * 这是**会改动设备**的功能，整条链路按「先看后做」设计：
 *  ① 变更集解析 + 安全闸门：重启 / 擦除 / 格式化 / 恢复出厂 / 删文件类命令一律拒绝（不可覆盖）；
 *     删除与关闭类命令（undo / no / clear / reset / shutdown）必须显式勾选确认才放行
 *  ② dry-run 预判：与最近一次配置备份逐行比对（新增 / 覆盖 / 删除 / 幂等）+ 自断管理面风险提示
 *  ③ 主进程在**一条会话内**：强制前置备份（拿不到基线即中止）→ 逐行下发（设备报错即停）
 *     → 退出配置模式 → 可选保存 → 可选回采校验（厂家模式命令由主进程按厂家表决定）
 *  ④ 依前置备份生成回滚变更单（逆序 + 逆操作求逆），回滚同样走 ①②③，不是旁路
 *  ⑤ 每次下发落审计记录（口令类关键字打码），可回看 / 载入 / 导出 */
function deployTargetsOf() {
  return state.nodes
    .filter(n => U.nodeMgmts(n).length || normalizeMonitorHosts(state.monitorCfg[n.id]).length)
    .map(n => {
      const cred = monitorCredOf(n.id);
      const host = cred ? cred.host : (U.nodeMgmts(n)[0] || '');
      return { node: n, cred, host, protocol: cred ? cred.protocol : 'ssh', port: cred && cred.port ? cred.port : (cred && cred.protocol === 'telnet' ? 23 : 22) };
    });
}
/** 该设备在配置备份库里的最近一份备份正文（dry-run 与回滚生成的基线）；无则返回 '' */
async function deployBaselineOf(device, host) {
  if (!(window.topoConfigBackup && window.topoConfigBackup.list)) return { text: '', name: '', error: '配置备份库不可用' };
  try {
    const ls = await window.topoConfigBackup.list(device, host);
    if (!ls.ok || !(ls.items || []).length) return { text: '', name: '', error: '' };
    const rd = await window.topoConfigBackup.read(device, host, ls.items[0].name);
    if (!rd.ok) return { text: '', name: '', error: rd.error || '读取备份失败' };
    return { text: String(rd.content || ''), name: ls.items[0].name, error: '' };
  } catch (e) { return { text: '', name: '', error: String((e && e.message) || e) }; }
}
function openConfigDeploy(presetNodeId, preset) {
  preset = preset || {};
  if (!(window.topoDeploy && window.topoDeploy.run)) { toast('配置变更下发需要桌面版（Electron）环境'); return; }
  const cands = deployTargetsOf();
  if (!cands.length) { toast('当前没有配置管理地址的设备：先为设备填写管理地址'); return; }
  const VK = Object.keys(U.DEPLOY_VENDORS);
  const vOpts = VK.map(k => `<option value="${k}">${U.DEPLOY_VENDORS[k].label}</option>`).join('');
  const selIdx = Math.max(0, cands.findIndex(c => c.node.id === (presetNodeId || (state.sel && state.sel.kind === 'node' ? state.sel.id : ''))));
  const root = $('#modalRoot');
  const ov = document.createElement('div');
  ov.className = 'overlay';
  ov.innerHTML = `
    <div class="modal" role="dialog" style="width:1020px;height:88vh;display:flex;flex-direction:column">
      <h3>配置变更下发</h3>
      <div class="m-sub">把「生成设备配置」的产物或手写配置片段下发到设备：<b>先 dry-run 预判</b> → <b>强制前置备份</b> → 逐行下发（设备报错即停）→ 可选保存 / 回采。失败时依前置备份生成<b>回滚变更单</b>。下发记录经口令打码后落本机审计。</div>
      <div class="frow" style="display:flex;gap:8px;align-items:flex-end;flex-wrap:wrap">
        <div class="frow" style="margin:0"><label>目标设备</label>
          <select id="cdDev">${cands.map((c, i) => `<option value="${i}"${i === selIdx ? ' selected' : ''}>${U.escHtml(c.node.name)}（${U.escHtml(c.host || '无地址')}）</option>`).join('')}</select>
        </div>
        <div class="frow" style="margin:0"><label>厂家口径</label><select id="cdVendor">${vOpts}</select></div>
        <div class="frow" style="margin:0"><label>前置命令</label><input id="cdPre" type="text" style="width:110px" spellcheck="false" autocomplete="off" placeholder="如 enable（可空）" title="连接后、读配置前先执行的一条命令：部分设备（如思科用户模式、直连 vty 的 FRR）需要先 enable 才能读配置与进配置模式。留空则不发。"/></div>
        ${credPickerHtml('cd', getCredCache() || [], { userDefault: '' })}
        <label style="display:flex;align-items:center;gap:4px;margin:0" title="把当前运行配置写入启动配置（华为 save / 思科 write memory）。多数平台会二次确认，工具会自动应答"><input id="cdSave" type="checkbox"/>下发后保存配置</label>
        <label style="display:flex;align-items:center;gap:4px;margin:0" title="下发完成后再次抓取运行配置作为结果记录（便于与变更前对比）"><input id="cdVerify" type="checkbox" checked/>回采校验</label>
      </div>
      <div class="m-sub" id="cdBase" style="margin:4px 0">基线：读取中…</div>
      <div style="display:flex;gap:6px;align-items:center;margin:2px 0">
        <b style="font-size:12.5px">变更集</b>
        <button type="button" class="tb nsv-mini-btn" id="cdGen">从「生成设备配置」填充</button>
        <button type="button" class="tb nsv-mini-btn" id="cdHist">下发记录…</button>
        <button type="button" class="tb nsv-mini-btn" id="cdWipe">清空变更集</button>
        <span id="cdSkip" class="m-sub" style="margin:0;flex:1"></span>
      </div>
      <textarea id="cdPlan" spellcheck="false" style="height:22vh;font-family:ui-monospace,Consolas,monospace;font-size:12.5px;white-space:pre" placeholder="每行一条配置命令，子命令请保留缩进（与设备回显一致）：&#10;&#10;# 变更单：新增 VLAN 30 与 SVI（注释行与空行会被忽略）&#10;vlan 30&#10;interface Vlanif30&#10; ip address 10.0.30.1 255.255.255.0&#10; description TO-CORE&#10;&#10;也可直接粘贴「生成设备配置」的输出，或点上方按钮填充。"></textarea>
      <div id="cdPrev" style="flex:1;overflow:auto;border-top:1px solid var(--border);margin-top:6px;padding-top:6px;min-height:140px"><div class="bk-empty">粘贴或填充变更集后自动预判（不连接设备）。</div></div>
      <div class="m-actions">
        <label id="cdAckWrap" class="m-sub" style="display:flex;align-items:center;gap:4px;margin:0"><input type="checkbox" id="cdAck"/>我已核对预览与风险</label>
        <label id="cdWarnWrap" class="m-sub" style="display:none;align-items:center;gap:4px;margin:0;color:#f59e0b"><input type="checkbox" id="cdWarnAck"/>确认包含删除/关闭类命令</label>
        <label id="cdLockWrap" class="m-sub" style="display:none;align-items:center;gap:4px;margin:0;color:var(--danger)"><input type="checkbox" id="cdLockAck"/>确认可能中断管理连接</label>
        <span style="flex:1"></span>
        <button type="button" class="tb" id="cdCsv" disabled>导出结果 CSV</button>
        <button type="button" class="tb" id="cdRoll" disabled>生成回滚变更单</button>
        <button type="button" class="tb primary" id="cdRun" disabled><i class="ic" data-ic="terminal"></i>执行下发</button>
        <button type="button" class="tb" data-act="close">关闭</button>
      </div>
    </div>`;
  root.appendChild(ov);
  ov.tabIndex = -1; ov.focus();
  // 下发进行中禁止关窗（遮罩/Esc/关闭按钮同口径）：误关会丢掉结果视图与「生成回滚变更单」唯一入口
  // 用独立 running 标志判定：runBtn.disabled 同时被「未勾选确认」等状态复用，不能作为下发闸门
  let running = false;
  const close = () => { if (running) { toast('下发进行中：请等待完成后再关闭'); return; } ov.remove(); };
  ov.addEventListener('pointerdown', (e) => { if (e.target === ov) close(); });
  ov.addEventListener('keydown', (e) => { if (e.key === 'Escape') { e.stopPropagation(); close(); } });
  ov.querySelector('[data-act=close]').onclick = close;

  const devEl = ov.querySelector('#cdDev'), vEl = ov.querySelector('#cdVendor');
  const userEl = ov.querySelector('#cdUser'), passEl = ov.querySelector('#cdPass');
  const cdCred = bindCredPicker(ov, 'cd');
  hydrateCredPickers(ov);
  const saveEl = ov.querySelector('#cdSave'), verifyEl = ov.querySelector('#cdVerify');
  const planEl = ov.querySelector('#cdPlan'), prevEl = ov.querySelector('#cdPrev');
  const baseEl = ov.querySelector('#cdBase'), skipEl = ov.querySelector('#cdSkip');
  const ackEl = ov.querySelector('#cdAck'), warnAckEl = ov.querySelector('#cdWarnAck'), lockAckEl = ov.querySelector('#cdLockAck');
  const warnWrap = ov.querySelector('#cdWarnWrap'), lockWrap = ov.querySelector('#cdLockWrap');
  const runBtn = ov.querySelector('#cdRun'), csvBtn = ov.querySelector('#cdCsv'), rollBtn = ov.querySelector('#cdRoll');
  const preEl = ov.querySelector('#cdPre');            // 前置命令：与变更行同一套禁止清单
  let baseline = { text: '', name: '', error: '' };   // 当前设备的基线（最近一次配置备份）
  let preview = null;                                  // 最近一次 dry-run 结果
  /** @type {any} 最近一次解析结果（U.parseChangeSet 的返回形状） */
  let parsed = { ok: true, lines: [], skipped: { comment: 0, blank: 0, dup: 0, mode: 0, save: 0 } };
  let lastResult = null;                               // 最近一次下发结果（含 backupFile）
  let baseToken = 0;

  const cur = () => cands[parseInt(devEl.value, 10)] || cands[0];
  const curDevice = () => { const c = cur(); return { device: String(c.node.name || c.node.id), ...c }; };
  /** 目标设备变化：预填凭据与厂家、重新拉基线 */
  const syncDevice = async () => {
    const c = cur();
    vEl.value = VK.indexOf(c.node.vendor) >= 0 ? c.node.vendor : 'huawei';
    userEl.value = c.cred ? c.cred.username : (userEl.value || 'admin');
    passEl.value = c.cred ? (c.cred.password || '') : passEl.value;
    const tok = ++baseToken;
    baseline = { text: '', name: '', error: '' };
    if (!c.host) { baseEl.innerHTML = '<span style="color:var(--danger)">该设备没有管理地址，无法下发。</span>'; return; }
    baseEl.textContent = '基线：读取最近一次配置备份…';
    const b = await deployBaselineOf(String(c.node.name || c.node.id), c.host);
    if (tok !== baseToken) return;                     // 设备已切换：丢弃过期结果
    baseline = b;
    baseEl.innerHTML = baseline.text
      ? '基线：<b>' + U.escHtml(baseline.name) + '</b>（' + U.cfgSplit(baseline.text).length + ' 行，用于 dry-run 预判与回滚生成）'
      : (baseline.error
        ? '<span style="color:#f59e0b">基线：读取失败（' + U.escHtml(baseline.error) + '）——仍可下发，但 dry-run 无法预判、失败后也无法自动生成回滚</span>'
        : '<span style="color:#f59e0b">基线：该设备还没有配置备份——下发时会先强制备份一次（拿不到基线即中止）；dry-run 暂无对比基准</span>');
    refreshPreview();
  };
  /** 变更集与基线 → dry-run 预览 + 可执行性判定 */
  const refreshPreview = () => {
    if (lastResult) return;                            // 结果视图展示中：不覆盖（点「返回预览」才刷新）
    parsed = U.parseChangeSet(planEl.value);
    const sk = parsed.skipped || {};
    const skTxt = [];
    if (sk.comment) skTxt.push('注释 ' + sk.comment);
    if (sk.blank) skTxt.push('空行 ' + sk.blank);
    if (sk.dup) skTxt.push('重复 ' + sk.dup);
    if (sk.mode) skTxt.push('模式控制 ' + sk.mode);
    if (sk.save) skTxt.push('保存命令 ' + sk.save);
    skipEl.textContent = skTxt.length ? '（已忽略：' + skTxt.join('、') + '）' : '';
    if (!parsed.ok) {
      preview = null;
      prevEl.innerHTML = '<div class="bk-empty" style="color:var(--danger)">变更集解析失败：' + U.escHtml(parsed.error) + '</div>';
      updateRunState();
      return;
    }
    if (!parsed.lines.length) {
      preview = null;
      prevEl.innerHTML = '<div class="bk-empty">' + (planEl.value.trim() ? '没有可下发的配置行（整份内容都是注释 / 空行 / 模式控制命令）。' : '粘贴或填充变更集后自动预判（不连接设备）。') + '</div>';
      updateRunState();
      return;
    }
    const c = cur();
    preview = U.deployPreview(parsed.lines, baseline.text, vEl.value, c.host);
    const risk = preview.risk;
    const KIND = { add: ['新增', 'var(--ok,#22c55e)'], modify: ['覆盖', '#f59e0b'], remove: ['删除', 'var(--danger)'], same: ['幂等', 'var(--muted)'], context: ['上下文', 'var(--muted)'] };
    const head = '<div class="m-sub" style="margin:0 0 4px">将下发 <b>' + preview.count + '</b> 行'
      + '（新增 <b>' + preview.add + '</b> · 覆盖 <b>' + preview.modify + '</b> · 删除/关闭 <b style="color:' + (preview.remove ? 'var(--danger)' : 'inherit') + '">' + preview.remove + '</b> · 幂等 ' + preview.same + '）'
      + (preview.noBaseline ? ' · <b style="color:#f59e0b">无基线，无法预判差异</b>' : '')
      + (preview.persist ? ' · 含保存命令' : '') + '</div>';
    const issues = [];
    if ((parsed.hard || []).length) { /* 硬禁止已在 check 阶段拦截，这里不会到 */ }
    for (const h of (parsed.hard || [])) issues.push('<div style="color:var(--danger)">⛔ 禁止下发：' + U.escHtml(h.line) + '（' + U.escHtml(h.why) + '）</div>');
    for (const w of (preview.risk.selfLock ? risk.why : [])) issues.push('<div style="color:var(--danger)">⚠ ' + U.escHtml(w) + '</div>');
    const rows = preview.rows.slice(0, 60).map((r, i) => {
      const k = KIND[r.kind] || ['', ''];
      return '<tr><td style="text-align:right;opacity:.6">' + (i + 1) + '</td>'
        + '<td><code style="font-size:12px">' + U.escHtml(r.text) + '</code></td>'
        + '<td style="color:' + k[1] + '">' + k[0] + '</td>'
        + '<td style="opacity:.75">' + U.escHtml(r.note || '') + '</td></tr>';
    }).join('');
    prevEl.innerHTML = head + issues.join('')
      + '<table class="nb-table" style="margin-top:4px"><tr><th style="width:36px">#</th><th>配置行</th><th style="width:60px">性质</th><th>说明</th></tr>' + rows + '</table>'
      + (preview.rows.length > 60 ? '<div class="bk-empty">（仅显示前 60 行，共 ' + preview.rows.length + ' 行）</div>' : '');
    updateRunState();
  };
  /** 执行按钮可用性：解析通过 + 无硬禁止（变更行与前置命令同口径）+ 必勾选项齐备 */
  const updateRunState = () => {
    const gate = parsed.ok ? U.checkChangeSet(parsed.lines || []) : { ok: false, warn: [] };
    const hasLines = !!(parsed.ok && parsed.lines && parsed.lines.length);
    // 前置命令与变更行同属"要发到设备上的东西"：一并过闸门（主进程还有一遍独立校验）
    const pre = preEl ? String(preEl.value || '').trim() : '';
    const preHit = pre ? U.checkChangeSet([pre]) : null;
    const preBad = !!(preHit && preHit.ok === false);
    const needWarn = hasLines && (gate.warn || []).length > 0;
    const needLock = hasLines && !!(preview && preview.risk.selfLock);
    warnWrap.style.display = needWarn ? 'flex' : 'none';
    lockWrap.style.display = needLock ? 'flex' : 'none';
    if (!needWarn) warnAckEl.checked = false;
    if (!needLock) lockAckEl.checked = false;
    const gateOk = hasLines && gate.ok !== false && !preBad && (!needWarn || warnAckEl.checked) && (!needLock || lockAckEl.checked);
    runBtn.disabled = !(gateOk && ackEl.checked);
    runBtn.title = !hasLines ? '请先填写变更集'
      : (preBad ? ('禁止下发：前置命令 ' + preHit.error)
        : (gate.ok === false ? ('禁止下发：' + gate.error)
          : (!ackEl.checked ? '请先勾选「我已核对预览与风险」' : '')));
  };

  ov.querySelector('#cdGen').onclick = () => {
    const c = cur();
    const text = U.generateConfigs(state.nodes, state.links, vEl.value, { only: new Set([c.node.id]) });
    if (!text || !text.trim()) { toast('该设备没有可生成的配置（缺少接口/地址等信息）'); return; }
    planEl.value = text;
    lastResult = null;
    ackEl.checked = false; // 变更集被整体替换：原「已核对」确认作废（与编辑输入的语义一致）
    refreshPreview();
    toast('已按当前拓扑生成该设备的配置片段，请核对后再下发');
  };
  ov.querySelector('#cdWipe').onclick = () => { planEl.value = ''; lastResult = null; rollBtn.disabled = true; ackEl.checked = false; refreshPreview(); };
  ackEl.onchange = updateRunState;
  warnAckEl.onchange = updateRunState;
  lockAckEl.onchange = updateRunState;
  // 输入防抖：变更集较大时避免每次按键都全量预判；**编辑后原确认作废**（必须重新核对预览）
  let deb = 0;
  planEl.addEventListener('input', () => {
    lastResult = null; rollBtn.disabled = true;
    ackEl.checked = false;
    clearTimeout(deb);
    // 定时器 id 归零：点击「执行」时据此判断"是否还在防抖窗口内"（见 runBtn.onclick）
    deb = setTimeout(() => { deb = 0; refreshPreview(); }, 250);
  });
  devEl.onchange = () => { lastResult = null; rollBtn.disabled = true; ackEl.checked = false; syncDevice(); };
  vEl.onchange = () => { ackEl.checked = false; refreshPreview(); };
  // 前置命令改动即时复查（禁止下发时按钮直接置灰并给出原因，避免走到连接设备才发现）
  if (preEl) preEl.addEventListener('input', updateRunState);

  /** 结果视图：逐行成功/失败 + 设备回显 */
  const renderResult = (r) => {
    const head = r.ok
      ? '<div style="color:var(--ok,#22c55e);margin-bottom:4px"><b>✓ 下发成功</b>：' + r.appliedCount + ' 行 · 前置备份 ' + U.escHtml(r.backupFile || '未入库') + ' · 保存配置 ' + (saveEl.checked ? (r.saved.ok ? '成功' : '失败') : '未执行') + ' · 回采 ' + (r.post && r.post.ok ? '成功' : (verifyEl.checked ? '失败' : '未执行')) + (r.maskedCount ? ' · 记录已打码 ' + r.maskedCount + ' 行' : '') + '</div>'
      : '<div style="color:var(--danger);margin-bottom:4px"><b>✕ 下发未完成</b>：' + U.escHtml(r.error || '未知错误') + '（剩余 ' + (r.remaining || 0) + ' 行未下发）· 前置备份 ' + U.escHtml(r.backupFile || (r.backup && r.backup.ok ? '未入库' : '未取得')) + (r.backup && r.backup.error ? '（' + U.escHtml(r.backup.error) + '）' : '') + '</div>';
    const rows = (r.applied || []).map((a, i) => '<tr>'
      + '<td style="text-align:right;opacity:.6">' + (i + 1) + '</td>'
      + '<td><code style="font-size:12px">' + U.escHtml(a.line) + '</code></td>'
      + '<td>' + (a.ok ? '<span style="color:var(--ok,#22c55e)">✓</span>' : '<span style="color:var(--danger)">✕</span>') + '</td>'
      + '<td style="color:var(--danger);font-size:12px">' + U.escHtml(a.error || '') + '</td>'
      + '<td>' + (a.out ? '<button type="button" class="tb nsv-mini-btn" data-out="' + i + '">回显</button>' : '') + '</td></tr>').join('');
    const extra = [];
    if (r.saved && saveEl.checked) extra.push('<div class="m-sub" style="margin:4px 0">保存配置：' + (r.saved.ok ? '成功' : '<span style="color:var(--danger)">失败：' + U.escHtml(r.saved.error || '') + '</span>') + '</div>');
    if (r.post && verifyEl.checked) extra.push('<div class="m-sub" style="margin:2px 0">回采校验：' + (r.post.ok ? '已取回 ' + r.post.content.split('\n').length + ' 行运行配置' : '<span style="color:var(--danger)">失败：' + U.escHtml(r.post.error || '') + '</span>') + '</div>');
    if (r.recordError) extra.push('<div class="m-sub" style="margin:2px 0;color:#f59e0b">审计记录写入失败：' + U.escHtml(r.recordError) + '（本次下发未留痕，请检查磁盘）</div>');
    prevEl.innerHTML = head + extra.join('')
      + '<table class="nb-table"><tr><th style="width:36px">#</th><th>配置行</th><th style="width:40px">结果</th><th>失败原因</th><th style="width:56px">设备</th></tr>' + rows + '</table>'
      + '<div style="margin-top:6px"><button type="button" class="tb nsv-mini-btn" id="cdBack">← 返回预览</button></div>';
    const back = prevEl.querySelector('#cdBack');
    if (back) back.onclick = () => { lastResult = null; refreshPreview(); };
    prevEl.querySelectorAll('button[data-out]').forEach(b => {
      b.onclick = () => {
        const a = (r.applied || [])[parseInt(b.dataset.out, 10)];
        if (a) deployShowOutput(a);
      };
    });
  };
  const deployShowOutput = (a) => {
    const v = document.createElement('div');
    v.className = 'overlay';
    v.innerHTML = '<div class="modal" role="dialog" style="width:820px;height:70vh;display:flex;flex-direction:column">'
      + '<h3>命令回显</h3><div class="m-sub"><code>' + U.escHtml(a.line) + '</code></div>'
      + '<pre class="nsv-view" style="flex:1;overflow:auto" spellcheck="false">' + (a.out ? U.escHtml(a.out) : '（无回显）') + '</pre>'
      + '<div class="m-actions"><button type="button" class="tb" data-act="close">关闭</button></div></div>';
    $('#modalRoot').appendChild(v);
    v.tabIndex = -1; v.focus();
    const vc = () => v.remove();
    v.addEventListener('pointerdown', (e) => { if (e.target === v) vc(); });
    v.addEventListener('keydown', (e) => { if (e.key === 'Escape') { e.stopPropagation(); vc(); } });
    v.querySelector('[data-act=close]').onclick = vc;
  };

  runBtn.onclick = async () => {
    const c = cur();
    if (!c.host) { toast('该设备没有管理地址'); return; }
    if (!parsed.ok || !parsed.lines.length) { toast('变更集为空或解析失败'); return; }
    // 输入防抖窗口（250ms）内点击：parsed/preview 还是编辑前的内容，照此下发等于**静默下发旧变更集**。
    // 先把预览刷新到最新，并要求用户重新核对（与「编辑后原确认作废」的语义一致）。
    if (deb) { clearTimeout(deb); deb = 0; refreshPreview(); toast('变更集刚编辑过，已刷新预览——请重新核对后再执行'); return; }
    const gate = U.checkChangeSet(parsed.lines);
    if (!gate.ok) { toast('已拦截：' + gate.error); return; }
    const preTxt = preEl ? String(preEl.value || '').trim() : '';
    const preGate = preTxt ? U.checkChangeSet([preTxt]) : null;
    if (preGate && preGate.ok === false) { toast('已拦截：' + preGate.error); return; }
    const port = c.port;
    const proto = c.protocol;
    // 账号来源：手填 / 设备监控配置（预填在上方字段里）优先；字段为空时才回落到凭据库档案
    const cdPatch = (!userEl.value.trim() && !passEl.value && cdCred.any()) ? cdCred.patch() : {};
    const user = userEl.value.trim() || (c.cred ? c.cred.username : '');
    const pass = passEl.value || (c.cred ? c.cred.password : '');
    if (!user && !cdPatch.credId) { toast('请填写账号，或在「凭据库」里选一条档案'); return; }
    runBtn.disabled = true; csvBtn.disabled = true; rollBtn.disabled = true;
    running = true;
    lastResult = null;
    prevEl.innerHTML = '<div class="bk-empty">下发中：' + U.escHtml(c.node.name) + '（' + U.escHtml(c.host) + '）——先强制备份当前运行配置，再逐行下发 ' + parsed.lines.length + ' 行…</div>';
    let r;
    try {
      r = await window.topoDeploy.run(Object.assign({
        device: String(c.node.name || c.node.id), deviceId: c.node.id, host: c.host, port, protocol: proto,
        username: user, password: pass,
        privateKey: c.cred && c.cred.authMode === 'key' ? c.cred.privateKey : '',
        keyPassphrase: c.cred ? c.cred.keyPass : '',
        encoding: c.cred ? c.cred.encoding : '',
        vendor: vEl.value,
        preCmd: preTxt,
        lines: parsed.lines.map(l => l.text),
        plan: planEl.value,
        kind: 'change',
        // 主进程会按收到的行自行判定是否需要告警类确认，并核对这些标记（UI 勾选只是第一道）
        ackWarn: warnAckEl.checked, ackSelfLock: lockAckEl.checked,
        doSave: saveEl.checked, verify: verifyEl.checked,
        expectFp: trustedFpOf(c.host, port)
      }, cdPatch));
    } catch (e) {
      r = { ok: false, error: String((e && e.message) || e), applied: [], appliedCount: 0, remaining: parsed.lines.length, backup: {}, saved: {}, post: {} };
    }
    if (r && r.fingerprint && r.fingerprint.fp) rememberTrustedFp(r.fingerprint.host || c.host, r.fingerprint.port, r.fingerprint.fp);
    lastResult = r;
    renderResult(r);
    ackEl.checked = false;
    updateRunState();
    csvBtn.disabled = false;
    rollBtn.disabled = !(r && r.backupFile);          // 有前置备份才谈得上回滚
    toast(r.ok ? '下发完成：' + r.appliedCount + ' 行' : ('下发未完成：' + (r.error || '未知错误')));
    running = false;
  };

  csvBtn.onclick = () => {
    if (!lastResult) { toast('还没有下发结果'); return; }
    const r = lastResult, c = cur();
    const rows = [['设备', '地址', '厂家', '序号', '配置行', '结果', '失败原因', '设备回显', '下发时间']];
    const ts = new Date().toLocaleString();
    (r.applied || []).forEach((a, i) => {
      rows.push([String(c.node.name || c.node.id), c.host || '', (U.DEPLOY_VENDORS[vEl.value] || {}).label || '', String(i + 1), a.line, a.ok ? '成功' : '失败', a.error || '', a.out || '', ts]);
    });
    if (!(r.applied || []).length) rows.push([String(c.node.name || c.node.id), c.host || '', '', '', '', '未下发', r.error || '', '', ts]);
    U.download('配置变更下发_' + U.fmtDate() + '.csv', new Blob([U.buildCSV(rows)], { type: 'text/csv;charset=utf-8' }));
    toast('已导出下发结果 CSV（' + (rows.length - 1) + ' 行）');
  };

  rollBtn.onclick = async () => {
    const r = lastResult, c = cur();
    if (!r || !r.backupFile) { toast('没有可用的前置备份，无法生成回滚变更单'); return; }
    const bd = await window.topoConfigBackup.read(String(c.node.name || c.node.id), c.host, r.backupFile);
    if (!bd.ok) { toast('读取前置备份失败：' + (bd.error || '')); return; }
    const rb = U.buildRollback(parsed.lines, bd.content, vEl.value);
    if (!rb.ok) { toast(rb.error); return; }
    deployShowRollback(rb, r, c);
  };
  /** 回滚变更单预览：确认后载入变更集（回滚同样走 dry-run → 备份 → 下发，不是旁路） */
  const deployShowRollback = (rb, r, c) => {
    const v = document.createElement('div');
    v.className = 'overlay';
    v.innerHTML = '<div class="modal" role="dialog" style="width:860px;height:80vh;display:flex;flex-direction:column">'
      + '<h3>回滚变更单（依 ' + U.escHtml(r.backupFile) + ' 生成）</h3>'
      + '<div class="m-sub">对本次已下发的 ' + (r.appliedCount || 0) + ' 行逐行求逆、逆序下发：可自动回滚 <b>' + rb.reversible + '</b> 行' + (rb.manual.length ? '，<b style="color:#f59e0b">' + rb.manual.length + ' 行无法自动求逆</b>（已作为注释列在下方，不会下发）' : '') + '。载入后<b>不会立即下发</b>，仍需核对预览并点「执行下发」。</div>'
      + '<pre style="flex:1;overflow:auto;font-family:ui-monospace,Consolas,monospace;font-size:12.5px;border:1px solid var(--border);border-radius:8px;padding:8px" spellcheck="false">' + U.escHtml(rb.text) + '</pre>'
      + (rb.manual.length ? '<div class="m-sub" style="color:#f59e0b">需人工处理：' + rb.manual.map(m => U.escHtml(m.line) + '（' + U.escHtml(m.why) + '）').join('；') + '</div>' : '')
      + '<div class="m-actions"><span class="m-sub" style="margin:0;flex:1">提示：部分平台不接受带参数的 undo/no 形式，个别行下发失败时按结果报告手工处理。</span>'
      + '<button type="button" class="tb primary" id="rbLoad">载入到变更集</button><button type="button" class="tb" data-act="close">关闭</button></div></div>';
    $('#modalRoot').appendChild(v);
    v.tabIndex = -1; v.focus();
    const vc = () => v.remove();
    v.addEventListener('pointerdown', (e) => { if (e.target === v) vc(); });
    v.addEventListener('keydown', (e) => { if (e.key === 'Escape') { e.stopPropagation(); vc(); } });
    v.querySelector('[data-act=close]').onclick = vc;
    v.querySelector('#rbLoad').onclick = () => {
      planEl.value = rb.text;
      lastResult = null;
      rollBtn.disabled = true;
      ackEl.checked = false; // 载入新变更单：原「已核对」确认作废
      vc();
      refreshPreview();
      toast('回滚变更单已载入：请核对预览后执行（记为回滚下发）');
    };
  };

  ov.querySelector('#cdHist').onclick = () => openDeployHistory({
    onLoad: (plan) => { planEl.value = plan; lastResult = null; rollBtn.disabled = true; ackEl.checked = false; refreshPreview(); }
  });

  // 预填变更集（备份中心「恢复此备份」入口）：先于首次 syncDevice，拉到基线后 refreshPreview 即用该内容预判
  if (preset.plan) planEl.value = String(preset.plan);
  setTimeout(async () => { await syncDevice(); planEl.focus(); }, 60);
}

/** 下发记录（审计）浏览器：列表 / 详情 / 载入变更集 / 导出 / 删除 / 打开目录 */
function openDeployHistory(opts) {
  opts = opts || {};
  if (!(window.topoDeploy && window.topoDeploy.history)) { toast('下发记录需要桌面版（Electron）环境'); return; }
  const root = $('#modalRoot');
  const ov = document.createElement('div');
  ov.className = 'overlay';
  ov.innerHTML = `
    <div class="modal" role="dialog" style="width:1000px;height:82vh;display:flex;flex-direction:column">
      <h3>配置变更下发记录</h3>
      <div class="m-sub">每次下发（含回滚）一条记录：设备 / 厂家 / 逐行结果 / 前置备份文件名 / 保存与回采结论。记录在落盘前对 <code>password</code>、<code>community</code> 等口令类内容打码（打码行数见「打码」列）。</div>
      <div id="dhList" style="flex:1;overflow:auto;border-top:1px solid var(--border);padding-top:6px"><div class="bk-empty">读取中…</div></div>
      <div class="m-actions">
        <button type="button" class="tb" id="dhFolder">打开记录目录</button>
        <button type="button" class="tb" id="dhCsv" disabled>导出记录清单 CSV</button>
        <button type="button" class="tb" id="dhClear">清空记录</button>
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
  const listEl = ov.querySelector('#dhList'), csvBtn = ov.querySelector('#dhCsv');
  let items = [];
  const fmtT = (ts) => { try { return new Date(ts).toLocaleString(); } catch (e) { return String(ts || ''); } };
  const render = () => {
    if (!items.length) { listEl.innerHTML = '<div class="bk-empty">还没有下发记录。</div>'; csvBtn.disabled = true; return; }
    csvBtn.disabled = false;
    const rows = items.map((it, i) => '<tr>'
      + '<td>' + (it.ok ? '<b style="color:var(--ok,#22c55e)">✓ 成功</b>' : '<b style="color:var(--danger)">✕ 失败</b>') + '</td>'
      + '<td>' + U.escHtml(it.device || '') + '<div style="opacity:.6;font-size:11.5px">' + U.escHtml(it.host || '') + '</div></td>'
      + '<td>' + U.escHtml(it.vendorLabel || '') + '</td>'
      + '<td>' + (it.kind === 'rollback' ? '<span style="color:#f59e0b">回滚</span>' : '变更') + '</td>'
      + '<td>' + it.appliedCount + '/' + it.lineCount + (it.failedAt ? '（第 ' + (it.failedAt + 1) + ' 行失败）' : '') + '</td>'
      + '<td>' + (it.backupFile ? '<code style="font-size:11.5px">' + U.escHtml(it.backupFile) + '</code>' : '<span style="color:#f59e0b">无</span>') + '</td>'
      + '<td>' + (it.saved ? '✓' : '—') + '</td>'
      + '<td>' + (it.maskedCount ? it.maskedCount : '—') + '</td>'
      + '<td>' + U.escHtml(fmtT(it.ts)) + '</td>'
      + '<td><button type="button" class="tb nsv-mini-btn" data-view="' + i + '">详情</button>'
      + '<button type="button" class="tb nsv-mini-btn" data-load="' + i + '">载入</button>'
      + '<button type="button" class="tb nsv-mini-btn" data-del="' + i + '">删除</button></td></tr>').join('');
    listEl.innerHTML = '<table class="nb-table"><tr><th>结果</th><th>设备</th><th>厂家</th><th>类型</th><th>行数</th><th>前置备份</th><th>已保存</th><th>打码</th><th>时间</th><th>操作</th></tr>' + rows + '</table>'
      + (items.length >= 200 ? '<div class="bk-empty">（仅显示最近 200 条）</div>' : '');
    listEl.querySelectorAll('button[data-view]').forEach(b => { b.onclick = () => viewRec(items[parseInt(b.dataset.view, 10)]); });
    listEl.querySelectorAll('button[data-load]').forEach(b => {
      b.onclick = async () => {
        const it = items[parseInt(b.dataset.load, 10)];
        let rd;
        try { rd = await window.topoDeploy.record(it.name); } catch (e) { toast('读取记录失败：' + String((e && e.message) || e), 'error'); return; }
        if (!rd.ok) { toast('读取记录失败：' + (rd.error || '')); return; }
        if (typeof opts.onLoad === 'function') { opts.onLoad(String(rd.rec.plan || rd.rec.lines.join('\n'))); close(); toast('已载入该次变更集：请核对后重新下发'); }
        else toast('请从「配置变更下发…」面板打开记录后再载入');
      };
    });
    listEl.querySelectorAll('button[data-del]').forEach(b => {
      b.onclick = async () => {
        const it = items[parseInt(b.dataset.del, 10)];
        let r;
        try { r = await window.topoDeploy.recordRemove(it.name); } catch (e) { toast('删除失败：' + String((e && e.message) || e), 'error'); return; }
        if (!r.ok) { toast('删除失败：' + (r.error || '')); return; }
        items = items.filter(x => x.name !== it.name);
        render();
      };
    });
  };
  const viewRec = async (it) => {
    let rd;
    try { rd = await window.topoDeploy.record(it.name); } catch (e) { toast('读取记录失败：' + String((e && e.message) || e), 'error'); return; }
    if (!rd.ok) { toast('读取记录失败：' + (rd.error || '')); return; }
    const rec = rd.rec;
    const v = document.createElement('div');
    v.className = 'overlay';
    const lines = (rec.applied || []).map((a, i) => '<tr><td style="text-align:right;opacity:.6">' + (i + 1) + '</td><td><code style="font-size:12px">' + U.escHtml(a.line) + '</code></td><td>' + (a.ok ? '<span style="color:var(--ok,#22c55e)">✓</span>' : '<span style="color:var(--danger)">✕</span>') + '</td><td style="color:var(--danger);font-size:12px">' + U.escHtml(a.error || '') + '</td></tr>').join('');
    v.innerHTML = '<div class="modal" role="dialog" style="width:900px;height:82vh;display:flex;flex-direction:column">'
      + '<h3>' + U.escHtml(rec.device) + '（' + U.escHtml(rec.host) + '）' + (rec.kind === 'rollback' ? ' · 回滚下发' : ' · 配置变更') + '</h3>'
      + '<div class="m-sub">' + U.escHtml(rec.at || '') + ' · ' + U.escHtml(rec.vendorLabel || '') + ' · ' + U.escHtml(rec.protocol) + ':' + rec.port + ' · 账号 ' + U.escHtml(rec.user || '') + ' · ' + (rec.result.ok ? '成功 ' + rec.result.appliedCount + '/' + rec.lineCount + ' 行' : '失败：' + U.escHtml(rec.result.error || '')) + (rec.maskedCount ? ' · 已打码 ' + rec.maskedCount + ' 行' : '') + '</div>'
      + '<div class="m-sub">前置备份：' + (rec.backup.file ? '<code>' + U.escHtml(rec.backup.file) + '</code>' : '<span style="color:#f59e0b">未入库</span>' + (rec.backup.error ? '（' + U.escHtml(rec.backup.error) + '）' : '')) + ' · 保存配置：' + (rec.saved.ok ? '成功' : (rec.saved.error ? '失败' : '未执行')) + ' · 回采：' + (rec.verify.ok ? '成功' : (rec.verify.error ? '失败' : '未执行')) + '</div>'
      + '<div style="flex:1;overflow:auto;border-top:1px solid var(--border);padding-top:4px"><table class="nb-table"><tr><th style="width:36px">#</th><th>配置行</th><th style="width:40px">结果</th><th>失败原因</th></tr>' + lines + '</table></div>'
      + '<div class="m-actions"><button type="button" class="tb" id="dhPlan">查看变更集原文</button><span style="flex:1"></span><button type="button" class="tb" data-act="close">关闭</button></div></div>';
    $('#modalRoot').appendChild(v);
    v.tabIndex = -1; v.focus();
    const vc = () => v.remove();
    v.addEventListener('pointerdown', (e) => { if (e.target === v) vc(); });
    v.addEventListener('keydown', (e) => { if (e.key === 'Escape') { e.stopPropagation(); vc(); } });
    v.querySelector('[data-act=close]').onclick = vc;
    v.querySelector('#dhPlan').onclick = () => {
      const w = document.createElement('div');
      w.className = 'overlay';
      w.innerHTML = '<div class="modal" role="dialog" style="width:820px;height:70vh;display:flex;flex-direction:column">'
        + '<h3>变更集原文（已打码）</h3><pre style="flex:1;overflow:auto;font-family:ui-monospace,Consolas,monospace;font-size:12.5px;border:1px solid var(--border);border-radius:8px;padding:8px" spellcheck="false">' + U.escHtml(rec.plan || '') + '</pre>'
        + '<div class="m-actions"><button type="button" class="tb" data-act="close">关闭</button></div></div>';
      $('#modalRoot').appendChild(w);
      w.tabIndex = -1; w.focus();
      const wc = () => w.remove();
      w.addEventListener('pointerdown', (e) => { if (e.target === w) wc(); });
      w.addEventListener('keydown', (e) => { if (e.key === 'Escape') { e.stopPropagation(); wc(); } });
      w.querySelector('[data-act=close]').onclick = wc;
    };
  };
  const load = async () => {
    try {
      const r = await window.topoDeploy.history(200);
      items = (r && r.items) || [];
    } catch (e) { items = []; }
    render();
  };
  ov.querySelector('#dhFolder').onclick = () => { if (window.topoDeploy.openFolder) window.topoDeploy.openFolder().catch(() => {}); };
  ov.querySelector('#dhClear').onclick = async () => {
    if (!items.length) { toast('没有记录可清空'); return; }
    let r;
    try { r = await window.topoDeploy.clear(); } catch (e) { toast('清空失败：' + String((e && e.message) || e), 'error'); return; }
    if (!r.ok) { toast('清空失败：' + (r.error || '')); return; }
    items = []; render(); toast('已清空下发记录');
  };
  csvBtn.onclick = () => {
    if (!items.length) return;
    const rows = [['时间', '设备', '地址', '厂家', '类型', '结果', '成功行', '总行数', '失败行', '前置备份', '已保存', '打码行', '错误']];
    for (const it of items) {
      rows.push([fmtT(it.ts), it.device || '', it.host || '', it.vendorLabel || '', it.kind === 'rollback' ? '回滚' : '变更',
        it.ok ? '成功' : '失败', String(it.appliedCount), String(it.lineCount), it.failedAt ? String(it.failedAt + 1) : '',
        it.backupFile || '', it.saved ? '是' : '否', String(it.maskedCount || 0), it.error || '']);
    }
    U.download('下发记录_' + U.fmtDate() + '.csv', new Blob([U.buildCSV(rows)], { type: 'text/csv;charset=utf-8' }));
    toast('已导出 ' + items.length + ' 条记录');
  };
  load();
}

/* ================= 设备配置生成（自定义厂家风格） ================= */
function cfgVendorOptions() {
  const tpls = U.cfgTemplates();
  const builtin = [], custom = [];
  for (const k in tpls) {
    const t = tpls[k];
    (t.builtin ? builtin : custom).push(`<option value="${k}">${U.escHtml(t.label)}${t.builtin ? '' : '（自定义）'}</option>`);
  }
  return builtin.join('') + (custom.length ? '<optgroup label="自定义厂家">' + custom.join('') + '</optgroup>' : '');
}
/* 厂家选项（数组格式，供 openModal 的 select 字段使用） */
function cfgVendorOptionList() {
  const tpls = U.cfgTemplates();
  const out = [];
  for (const k in tpls) out.push([k, tpls[k].label + (tpls[k].builtin ? '' : '（自定义）')]);
  return out;
}
function openConfigGen() {
  const renderer = TopoApp.core.renderer;
  if (!state.nodes.length) { toast('画布为空，请先导入或添加设备'); return; }
  const root = $('#modalRoot');
  const selIds = renderer.selIds;
  // 默认选中：画布有选中则取画布选中设备，否则全部
  const selDev = new Set(selIds.size ? selIds : state.nodes.map(n => n.id));
  const ov = document.createElement('div');
  ov.className = 'overlay';
  ov.innerHTML = `
    <div class="modal" role="dialog" style="width:700px">
      <h3>生成设备配置</h3>
      <div class="m-sub">按拓扑接口/IP 生成配置片段；可选 <b>静态路由</b>（自动推导）与 <b>VLAN</b>（连线/设备上显式配置的 VLAN 相关配置）；设备可在「编辑设备」中单独指定厂家（默认跟随此处全局选择）</div>
      <div class="m-row">
        <label>厂家风格</label>
        <select id="cfgVendor">${cfgVendorOptions()}</select>
        <button type="button" class="tb" id="cfgPick" title="勾选要生成配置的设备">选择设备</button>
        <span class="dp-count" id="cfgPickCnt" style="color:var(--muted);font-size:12px"></span>
        <label style="margin-left:16px;display:flex;align-items:center;gap:5px"><input id="cfgRoutes" type="checkbox" checked/> 静态路由</label>
        <label style="display:flex;align-items:center;gap:5px"><input id="cfgVlan" type="checkbox" checked/> VLAN</label>
        <button type="button" class="tb" id="cfgTplMgr" style="margin-left:auto">管理模板…</button>
      </div>
      <div id="cfgIssues" class="cfg-issues" style="display:none"></div>
      <textarea id="cfgOut" class="cfg-box" readonly spellcheck="false"></textarea>
      <div class="m-actions">
        <button type="button" class="tb" data-act="copy">复制配置</button>
        <button type="button" class="tb" data-act="dl">下载 .txt</button>
        <button type="button" class="tb" data-act="zip" title="全部选中设备各导出一个 .txt，按厂家分目录打包">下载 ZIP</button>
        <button type="button" class="tb" data-act="close">关闭</button>
      </div>
    </div>`;
  root.appendChild(ov);
  ov.tabIndex = -1; ov.focus();
  const close = () => ov.remove();
  const total = state.nodes.length;
  const refreshCount = () => {
    const n = selDev.size;
    ov.querySelector('#cfgPickCnt').textContent = n === total ? `（全部 ${total} 台）` : `（${n} / ${total} 台）`;
  };
  const issuesEl = ov.querySelector('#cfgIssues');
  const renderIssues = () => {
    const r = U.checkConfigs(state.nodes, state.links);
    if (!r.issues.length) { issuesEl.style.display = 'none'; issuesEl.innerHTML = ''; return; }
    issuesEl.style.display = '';
    const errs = r.issues.filter(i => i.level === 'error');
    const warns = r.issues.filter(i => i.level === 'warn');
    issuesEl.innerHTML = '<div class="ci-head">生成前冲突检查：' + (errs.length ? '<b class="ci-err">' + errs.length + ' 处错误</b>' : '<b class="ci-ok">无错误</b>') + '，' + (warns.length ? '<b class="ci-warn">' + warns.length + ' 处警告</b>' : '无警告') + '</div>'
      + [...errs, ...warns].map(i => '<div class="ci-item ' + (i.level === 'error' ? 'ci-err' : 'ci-warn') + '">' + U.escHtml(i.device) + '：' + U.escHtml(i.msg) + '</div>').join('');
  };
  const gen = () => {
    renderIssues();
    const vendor = ov.querySelector('#cfgVendor').value;
    ov.querySelector('#cfgOut').value = selDev.size
      ? U.generateConfigs(state.nodes, state.links, vendor, {
          routes: ov.querySelector('#cfgRoutes').checked,
          vlan: ov.querySelector('#cfgVlan').checked,
          only: selDev
        })
      : '（未选择任何设备，请点击「选择设备」勾选）';
  };
  ov.querySelector('#cfgVendor').addEventListener('change', gen);
  ov.querySelector('#cfgRoutes').addEventListener('change', gen);
  ov.querySelector('#cfgVlan').addEventListener('change', gen);
  ov.querySelector('#cfgPick').onclick = () => openCfgDevicePicker(selDev, () => { refreshCount(); gen(); });
  ov.querySelector('#cfgTplMgr').onclick = () => openConfigTemplateManager(() => {
    ov.querySelector('#cfgVendor').innerHTML = cfgVendorOptions();
    gen();
  });
  refreshCount();
  gen();
  ov.addEventListener('pointerdown', (e) => { if (e.target === ov) close(); });
  ov.querySelector('[data-act=close]').onclick = close;
  ov.querySelector('[data-act=copy]').onclick = () => {
    const txt = ov.querySelector('#cfgOut').value;
    const done = () => toast('配置已复制到剪贴板');
    if (navigator.clipboard && navigator.clipboard.writeText) {
      navigator.clipboard.writeText(txt).then(done).catch(() => fallbackCopy(txt, done));
    } else fallbackCopy(txt, done);
  };
  ov.querySelector('[data-act=dl]').onclick = () => {
    U.download(`设备配置_${U.fmtDate()}.txt`, new Blob([ov.querySelector('#cfgOut').value], { type: 'text/plain;charset=utf-8' }));
    toast('已下载设备配置文本');
  };
  ov.querySelector('[data-act=zip]').onclick = () => {
    const vendor = ov.querySelector('#cfgVendor').value;
    const tplOf = (n) => (n.vendor && U.cfgTemplates()[n.vendor]) ? n.vendor : vendor;
    const targets = selDev.size ? state.nodes.filter(n => selDev.has(n.id)) : state.nodes;
    const files = targets.map(n => {
      const v = tplOf(n);
      // 设备名做条目名消毒：剔除路径分隔符/保留字符/..，防 ZIP 条目名穿越（zip-slip 生成面）
      const safeName = String(n.name || n.id)
        .replace(/[\\/:*?"<>|\u0000-\u001f\u007f]/g, '_').replace(/\.\./g, '_')
        .replace(/^\.+/, '').replace(/[. ]+$/, '').trim().slice(0, 60) || n.id;
      return { name: (v || 'huawei') + '/' + safeName + '.txt', content: U.generateConfigs(state.nodes, state.links, v, { routes: ov.querySelector('#cfgRoutes').checked, vlan: ov.querySelector('#cfgVlan').checked, only: new Set([n.id]) }) };
    });
    if (!files.length) { toast('没有可导出的设备'); return; }
    U.download(`设备配置_${U.fmtDate()}.zip`, new Blob([U.zipFiles(files)], { type: 'application/zip' }));
    toast('已下载配置 ZIP（' + files.length + ' 个设备，按厂家分目录）');
  };
  ov.addEventListener('keydown', (e) => { if (e.key === 'Escape') { e.stopPropagation(); close(); } });
}

/* 设备多选选择器：从 state.nodes 勾选子集（供配置生成/其它批量功能复用） */
function openCfgDevicePicker(selSet, onDone) {
  const root = $('#modalRoot');
  const ov = document.createElement('div');
  ov.className = 'overlay';
  ov.innerHTML = `
    <div class="modal" role="dialog" style="width:520px">
      <h3>选择设备</h3>
      <div class="m-sub">勾选要生成配置的设备，仅输出所选设备。</div>
      <div class="search" style="margin:2px 0 8px"><i class="ic" data-ic="search"></i><input id="dpSearch" type="text" placeholder="搜索设备 / 类型 / 管理地址…"/></div>
      <div class="dp-list" id="dpList"></div>
      <div class="m-row" style="margin-top:8px">
        <button type="button" class="tb" data-act="all">全选</button>
        <button type="button" class="tb" data-act="none">清空</button>
        <button type="button" class="tb" data-act="inv">反选</button>
        <span class="dp-count" style="margin-left:auto">已选 <b id="dpCount">0</b> 台</span>
      </div>
      <div class="m-actions">
        <button type="button" class="tb" data-act="cancel">取消</button>
        <button type="button" class="tb primary" data-act="confirm">确定</button>
      </div>
    </div>`;
  root.appendChild(ov);
  ov.tabIndex = -1; ov.focus();
  const close = () => ov.remove();
  const check = {}; // id -> bool（工作副本，取消时丢弃）
  for (const n of state.nodes) check[n.id] = selSet.has(n.id);
  const dpList = ov.querySelector('#dpList');
  const dpCount = ov.querySelector('#dpCount');
  const q = () => (ov.querySelector('#dpSearch').value || '').trim().toLowerCase();
  const updateCount = () => { dpCount.textContent = String(Object.values(check).filter(Boolean).length); };
  const render = () => {
    const list = state.nodes.filter(n => {
      if (q()) {
        const name = String(n.name).toLowerCase(), mgmt = String(n.mgmt || '').toLowerCase(), type = U.getType(n.type).label.toLowerCase();
        if (!(name.includes(q()) || mgmt.includes(q()) || type.includes(q()))) return false;
      }
      return true;
    });
    dpList.innerHTML = list.map(n => {
      const t = U.getType(n.type);
      return `<label class="dp-item"><input type="checkbox" data-id="${n.id}" ${check[n.id] ? 'checked' : ''}/><span class="nm">${U.escHtml(n.name)}<span class="sub">${U.escHtml(t.label)}${n.mgmt ? ' · ' + U.escHtml(n.mgmt) : ''}</span></span></label>`;
    }).join('');
    dpList.querySelectorAll('input[type=checkbox]').forEach(i => {
      i.addEventListener('change', () => { check[i.dataset.id] = i.checked; updateCount(); });
    });
    if (!list.length) dpList.innerHTML = '<div style="color:var(--muted);font-size:12px;padding:14px 6px">无匹配设备</div>';
  };
  const setAll = (val) => { for (const n of state.nodes) check[n.id] = val; render(); updateCount(); };
  ov.querySelector('#dpSearch').addEventListener('input', render);
  ov.querySelector('[data-act=all]').onclick = () => setAll(true);
  ov.querySelector('[data-act=none]').onclick = () => setAll(false);
  ov.querySelector('[data-act=inv]').onclick = () => { for (const n of state.nodes) check[n.id] = !check[n.id]; render(); updateCount(); };
  ov.querySelector('[data-act=cancel]').onclick = close;
  ov.querySelector('[data-act=confirm]').onclick = () => {
    selSet.clear();
    for (const n of state.nodes) if (check[n.id]) selSet.add(n.id);
    close();
    onDone && onDone();
  };
  ov.addEventListener('pointerdown', (e) => { if (e.target === ov) close(); });
  ov.addEventListener('keydown', (e) => { if (e.key === 'Escape') { e.stopPropagation(); close(); } });
  render();
  updateCount();
  setTimeout(() => { if (document.body.contains(ov)) ov.querySelector('#dpSearch').focus(); }, 200);
}

/* 配置模板管理：内置模板只读，自定义模板可增删改（占位符 {name}{mgmt}{type}{iface}{ip}{peer}{peerIf}{vlan}{subnet}{nextHop}） */
function openConfigTemplateManager(done) {
  const root = $('#modalRoot');
  const ov = document.createElement('div');
  ov.className = 'overlay';
  ov.innerHTML = `
    <div class="modal" role="dialog" style="width:720px">
      <h3>配置模板管理</h3>
      <div class="m-sub" style="line-height:1.7">占位符（模板里直接写，生成时替换）：
        设备级 <b>{name}</b> 设备名 · <b>{mgmt}</b> 管理地址 · <b>{type}</b> 类型 · <b>{comment}</b> 注释符
        接口级 <b>{iface}</b> 本端接口 · <b>{ip}</b> 接口 IP · <b>{mask}</b> 掩码(255.255.255.0) · <b>{maskCidr}</b>(/24) · <b>{wildcard}</b>(0.0.0.255) · <b>{peer}</b> 对端设备 · <b>{peerIf}</b> 对端接口 · <b>{bw}</b> 带宽 · <b>{vlan}</b> VLAN · <b>{vlanList}</b>/<b>{vlanCsv}</b> VLAN列表 · <b>{vid}</b> SVI编号
        路由级 <b>{subnet}</b> 远端网段 · <b>{nextHop}</b> 下一跳</div>
      <div id="tplList" style="max-height:46vh;overflow:auto"></div>
      <div class="m-actions">
        <button type="button" class="tb" data-act="add">新增模板</button>
        <button type="button" class="tb" data-act="close">关闭</button>
      </div>
    </div>`;
  root.appendChild(ov);
  ov.tabIndex = -1; ov.focus();
  const close = () => { ov.remove(); done && done(); };
  const render = () => {
    const list = ov.querySelector('#tplList');
    const tpls = U.cfgTemplates();
    list.innerHTML = Object.keys(tpls).map(k => {
      const t = tpls[k];
      return `<div class="tpl-item" data-k="${k}">
        <div class="tpl-head"><b>${U.escHtml(t.label)}</b>${t.builtin ? '<span class="tpl-badge">内置</span>' : '<span class="tpl-badge custom">自定义</span>'}</div>
        <div class="tpl-actions">
          <button type="button" class="tb" data-act="edit">编辑</button>
          ${t.builtin ? '' : '<button type="button" class="tb danger" data-act="del">删除</button>'}
        </div>
      </div>`;
    }).join('');
    list.querySelectorAll('.tpl-item').forEach(item => {
      const k = item.dataset.k;
      item.querySelector('[data-act=edit]').onclick = () => editCfgTemplate(k);
      const del = item.querySelector('[data-act=del]');
      if (del) del.onclick = () => {
        confirmBox('删除自定义模板「' + (U.cfgTemplates()[k] || {}).label + '」？').then(ok => {
          if (!ok) return;
          delete (U.customCfgTemplates || {})[k];
          U.saveCustomCfgTemplates();
          render();
        });
      };
    });
  };
  const editCfgTemplate = (k) => {
    const t = U.cfgTemplates()[k];
    if (!t) return;
    const edit = document.createElement('div');
    edit.className = 'overlay';
    edit.innerHTML = `
      <div class="modal" role="dialog" style="width:680px">
        <h3>${t.builtin ? '查看模板' : '编辑模板'}：${U.escHtml(t.label)}</h3>
        <div class="m-row"><label>名称</label><input id="tplLabel" type="text" value="${U.escHtml(t.label)}" ${t.builtin ? 'disabled' : ''}/></div>
        <div class="m-row"><label>注释符</label><input id="tplComment" type="text" value="${U.escHtml(t.comment || '')}" style="width:70px" ${t.builtin ? 'disabled' : ''}/></div>
        <div class="m-sub" style="line-height:1.6">可用占位符：<b>{name}</b>设备名 <b>{mgmt}</b>管理 <b>{type}</b>类型 <b>{comment}</b>注释符 <b>{iface}</b>接口 <b>{ip}</b>IP <b>{mask}</b>掩码(255.255.255.0) <b>{maskCidr}</b>/24 <b>{wildcard}</b>反掩码 <b>{peer}</b>对端设备 <b>{peerIf}</b>对端接口 <b>{bw}</b>带宽 <b>{vlan}</b>VLAN <b>{vid}</b>SVI编号 <b>{vlanList}</b>VLAN列表(空格) <b>{vlanCsv}</b>VLAN列表(逗号) <b>{net}</b>远端网段 <b>{subnet}</b>网段CIDR <b>{nextHop}</b>下一跳</div>
        <div class="m-row" style="align-items:flex-start"><label>设备头</label><textarea id="tplHeader" style="height:54px">${U.escHtml(t.deviceHeader || '')}</textarea></div>
        <div class="m-row" style="align-items:flex-start"><label>无接口行<br/><small>无接口时显示</small></label><textarea id="tplNoIface" style="height:40px">${U.escHtml(t.noIface || '')}</textarea></div>
        <div class="m-row" style="align-items:flex-start"><label>接口块<br/><small>每行一条，三层口</small></label><textarea id="tplIface" style="height:110px">${U.escHtml((t.interface || []).join('\n'))}</textarea></div>
        <div class="m-row" style="align-items:flex-start"><label>接入端口<br/><small>access 模式</small></label><textarea id="tplAccess" style="height:48px">${U.escHtml((t.switchAccess || []).join('\n'))}</textarea></div>
        <div class="m-row" style="align-items:flex-start"><label>Trunk 口<br/><small>trunk 模式</small></label><textarea id="tplTrunk" style="height:48px">${U.escHtml((t.vlanTrunk || []).join('\n'))}</textarea></div>
        <div class="m-row" style="align-items:flex-start"><label>Hybrid 口<br/><small>hybrid 模式</small></label><textarea id="tplHybrid" style="height:48px">${U.escHtml((t.vlanHybrid || []).join('\n'))}</textarea></div>
        <div class="m-row" style="align-items:flex-start"><label>三层VLAN接口<br/><small>SVI，每行一条</small></label><textarea id="tplSvi" style="height:66px">${U.escHtml((t.svi || []).join('\n'))}</textarea></div>
        <div class="m-row" style="align-items:flex-start"><label>VLAN定义行<br/><small>单个</small></label><input id="tplVlanLine" type="text" value="${U.escHtml(t.vlanLine || '')}" style="flex:1" placeholder="如 vlan {vlan}"/></div>
        <div class="m-row" style="align-items:flex-start"><label>路由行<br/><small>可选</small></label><input id="tplRoute" type="text" value="${U.escHtml(t.route || '')}" style="flex:1"/></div>
        <div class="m-actions">
          <button type="button" class="tb" data-act="cancel">取消</button>
          <button type="button" class="tb primary" data-act="save">${t.builtin ? '关闭' : '保存'}</button>
        </div>
      </div>`;
    root.appendChild(edit);
    edit.tabIndex = -1; edit.focus();
    const c2 = () => edit.remove();
    edit.addEventListener('pointerdown', (e) => { if (e.target === edit) c2(); });
    edit.querySelector('[data-act=cancel]').onclick = c2;
    edit.querySelector('[data-act=save]').onclick = () => {
      if (t.builtin) { c2(); return; }
      const label = edit.querySelector('#tplLabel').value.trim();
      if (!label) { toast('模板名称不能为空'); return; }
      U.customCfgTemplates = U.customCfgTemplates || {};
      U.customCfgTemplates[k] = {
        key: k, label,
        comment: edit.querySelector('#tplComment').value.trim() || '#',
        deviceHeader: edit.querySelector('#tplHeader').value,
        noIface: edit.querySelector('#tplNoIface').value,
        interface: edit.querySelector('#tplIface').value.split('\n').map(s => s.trim()).filter(Boolean),
        switchAccess: edit.querySelector('#tplAccess').value.split('\n').map(s => s.trim()).filter(Boolean),
        vlanTrunk: edit.querySelector('#tplTrunk').value.split('\n').map(s => s.trim()).filter(Boolean),
        vlanHybrid: edit.querySelector('#tplHybrid').value.split('\n').map(s => s.trim()).filter(Boolean),
        svi: edit.querySelector('#tplSvi').value.split('\n').map(s => s.trim()).filter(Boolean),
        vlanLine: edit.querySelector('#tplVlanLine').value.trim(),
        route: edit.querySelector('#tplRoute').value.trim() || null
      };
      U.saveCustomCfgTemplates();
      c2(); render();
    };
    edit.addEventListener('keydown', (e) => { if (e.key === 'Escape') { e.stopPropagation(); c2(); } });
  };
  ov.querySelector('[data-act=add]').onclick = () => {
    let k = 'custom' + (Date.now() % 100000);
    while ((U.cfgTemplates())[k]) k = 'custom' + (Date.now() % 100000);
    U.customCfgTemplates = U.customCfgTemplates || {};
    U.customCfgTemplates[k] = {
      key: k, label: '自定义厂家',
      comment: '#',
      deviceHeader: '{comment} {name}  管理: {mgmt}  [{type}]',
      noIface: '{comment} （无接口配置）',
      interface: ['interface {iface}', ' ip address {ip} 255.255.255.0', ' description -> {peer}{peerIf}'],
      switchAccess: [],
      vlanTrunk: [], vlanHybrid: [], svi: [], vlanLine: '',
      route: null
    };
    U.saveCustomCfgTemplates();
    render();
    editCfgTemplate(k);
  };
  ov.addEventListener('pointerdown', (e) => { if (e.target === ov) close(); });
  ov.querySelector('[data-act=close]').onclick = close;
  ov.addEventListener('keydown', (e) => { if (e.key === 'Escape') { e.stopPropagation(); close(); } });
  render();
}

/* ================= 团队基线包（合规规则集 + 自定义模板 的导入导出） =================
 * 规则集与模板此前只活在本机：三个人的网络组各配一套基线，改一条要挨个通知，最后没人维护。
 * 基线包是一个 JSON 文件（含格式版本号），导出即发同事；导入前逐项白名单清洗：
 * 正则逐条编译（写坏的那条丢弃并计数），配置模板键走原型污染白名单。 */
function openTeamPackImport() {
  const root = $('#modalRoot');
  const ov = document.createElement('div');
  ov.className = 'overlay';
  ov.innerHTML = `
    <div class="modal" role="dialog" style="width:760px;height:76vh;display:flex;flex-direction:column">
      <h3>导入团队基线包</h3>
      <div class="m-sub">粘贴同事发来的基线包 JSON（「配置合规检查 ▾ 导出基线包…」生成）。导入前会逐项清洗：<b>写坏的正则会被丢弃并如实计数</b>，配置模板键走安全白名单，不会污染本机数据。</div>
      <div class="frow" style="flex:1;min-height:0;display:flex;flex-direction:column">
        <label>基线包 JSON</label>
        <textarea id="tpText" spellcheck="false" style="flex:1;min-height:140px;font-family:ui-monospace,Consolas,monospace;font-size:12px" placeholder='{"format":"nettopo-team-pack","formatVersion":1,…}'></textarea>
      </div>
      <div class="frow" style="display:flex;gap:14px;align-items:center;margin:6px 0">
        <label style="display:flex;align-items:center;gap:5px;margin:0"><input type="radio" name="tpMode" value="merge" checked/> 合并（同名覆盖，其余保留）</label>
        <label style="display:flex;align-items:center;gap:5px;margin:0"><input type="radio" name="tpMode" value="replace"/> 整体替换本机规则集与模板</label>
      </div>
      <div id="tpPrev" class="m-sub" style="min-height:38px;margin:2px 0"></div>
      <div class="m-actions">
        <button type="button" class="tb" id="tpCheck">解析预览</button>
        <span style="flex:1"></span>
        <button type="button" class="tb" data-act="close">关闭</button>
        <button type="button" class="tb primary" id="tpApply" disabled>导入</button>
      </div>
    </div>`;
  root.appendChild(ov);
  ov.tabIndex = -1; ov.focus();
  const close = () => ov.remove();
  ov.addEventListener('pointerdown', (e) => { if (e.target === ov) close(); });
  ov.addEventListener('keydown', (e) => { if (e.key === 'Escape') { e.stopPropagation(); close(); } });
  ov.querySelector('[data-act=close]').onclick = close;
  const ta = ov.querySelector('#tpText'), prevEl = ov.querySelector('#tpPrev'), applyBtn = ov.querySelector('#tpApply');
  let parsed = null;
  const doParse = () => {
    const r = U.parseTeamPack(ta.value);
    parsed = r.ok ? r : null;
    applyBtn.disabled = !r.ok;
    if (!r.ok) { prevEl.innerHTML = '<span style="color:var(--danger)">' + U.escHtml(r.error) + '</span>'; return; }
    const st = r.stats, pk = r.pack;
    const drops = [];
    if (st.rulesDropped) drops.push('规则丢弃 ' + st.rulesDropped);
    if (st.templatesDropped) drops.push('模板丢弃 ' + st.templatesDropped);
    if (st.cfgTemplatesDropped) drops.push('配置模板丢弃 ' + st.cfgTemplatesDropped);
    prevEl.innerHTML = '格式版本 v' + pk.formatVersion + (pk.appVersion ? '（导出自 ' + U.escHtml(pk.appVersion) + '）' : '') + '：合规规则 <b>' + st.rules + '</b> 条'
      + '、自定义合规模板 <b>' + st.templates + '</b> 套' + (pk.compliance.templates.length ? '（' + U.escHtml(pk.compliance.templates.map(t => t.name).join('、')) + '）' : '')
      + '、自定义配置模板 <b>' + st.cfgTemplates + '</b> 个'
      + (drops.length ? '<br><span style="color:#f59e0b">清洗丢弃：' + U.escHtml(drops.join('，')) + '（格式不合法或正则无法编译）</span>' : '');
  };
  ov.querySelector('#tpCheck').onclick = doParse;
  ta.addEventListener('paste', () => setTimeout(doParse, 0));
  applyBtn.onclick = () => {
    if (!parsed) return;
    const mode = (ov.querySelector('input[name=tpMode]:checked') || {}).value || 'merge';
    if (mode === 'replace' && !confirm('整体替换会清空本机现有的合规规则与自定义模板（建议先「导出基线包」备份）。继续？')) return;
    const r = U.applyTeamPack(parsed.pack, mode);
    if (!r || !r.ok) { toast('导入失败：' + ((r && r.error) || '未知错误')); return; }
    toast('已导入：规则 ' + r.applied.rules + ' 条、合规模板 ' + r.applied.templates + ' 套、配置模板 ' + r.applied.cfgTemplates + ' 个（'
      + (r.mode === 'replace' ? '整体替换' : '合并') + '）');
    close();
    try { openComplianceCheck(); } catch (e) { /* 打开失败不影响导入结果 */ }
  };
  setTimeout(() => { if (document.body.contains(ov)) ta.focus(); }, 200);
}

/* ================= 配置合规基线检查（本地规则扫描备份库） ================= */
function openComplianceCheck() {
  if (!window.topoConfigBackup) { toast('配置合规检查需要桌面版（Electron）环境'); return; }
  if (!U.complianceRules) U.loadComplianceRules();
  const root = $('#modalRoot');
  const ov = document.createElement('div');
  ov.className = 'overlay';
  ov.innerHTML = `
    <div class="modal" role="dialog" style="width:880px;height:82vh;display:flex;flex-direction:column">
      <h3>配置合规基线检查</h3>
      <div class="m-sub">对配置备份库中各地址的<b>最新备份</b>执行本地规则扫描（纯本机，不上传）。内置多套基线模板（等保通用 / 最小快速 / 华为 / 思科 / 接入层），也可把当前规则<b>另存为模板</b>，按需加载后扫描；监控「自动合规」同样使用下方当前规则集。规则为逐行正则（不区分大小写）：「必须存在」无命中即违规，「禁止出现」命中即违规。</div>
      <div class="comp-tpl">
        <span class="comp-tpl-label">模板</span>
        <select id="compTpl"></select>
        <button type="button" class="tb" data-act="tplload" title="把选中模板加载到下方规则编辑器（并设为当前规则集）">加载</button>
        <button type="button" class="tb" data-act="tplsave" title="把下方当前规则保存为一套自定义模板（可保存多套，同名覆盖）">另存为模板…</button>
        <button type="button" class="tb" data-act="tpldel" title="删除选中的自定义模板（内置模板不可删）">删除模板</button>
        <span style="flex:1"></span>
        <button type="button" class="tb" data-act="packexport" title="把当前规则集 + 自定义合规模板 + 自定义配置模板打包成 JSON 基线包，发给同事导入即可对齐">导出基线包…</button>
        <button type="button" class="tb" data-act="packimport" title="导入同事发来的基线包 JSON（导入前逐项清洗：坏正则丢弃并计数）">导入基线包…</button>
      </div>
      <div class="comp-rules" id="compRules"></div>
      <div class="m-actions" style="justify-content:flex-start;margin:8px 0">
        <button type="button" class="tb" data-act="addrule">＋ 添加规则</button>
        <button type="button" class="tb" data-act="reset">恢复默认规则</button>
        <span style="flex:1"></span>
        <button type="button" class="tb" data-act="aifix" title="调用大模型为违规项生成修复命令序列（发送到「AI 设置」中配置的服务；执行前请人工核对）">AI 修复建议</button>
        <button type="button" class="tb" data-act="export" disabled title="将最近一次扫描结果导出为 Excel/CSV">导出报告</button>
        <button type="button" class="tb primary" data-act="run">保存规则并扫描备份库</button>
        <button type="button" class="tb" data-act="close">关闭</button>
      </div>
      <div id="compResults" style="flex:1;overflow:auto;border-top:1px solid var(--border);padding-top:8px"><div class="bk-empty">点击「保存规则并扫描备份库」开始检查。</div></div>
    </div>`;
  root.appendChild(ov);
  ov.tabIndex = -1; ov.focus();
  const close = () => ov.remove();
  ov.addEventListener('pointerdown', (e) => { if (e.target === ov) close(); });
  ov.addEventListener('keydown', (e) => { if (e.key === 'Escape') { e.stopPropagation(); close(); } });

  const rulesEl = ov.querySelector('#compRules');
  const resEl = ov.querySelector('#compResults');
  const ruleRow = (r) => `
    <div class="comp-rule">
      <input type="checkbox" class="cr-on"${r.enabled !== false ? ' checked' : ''} title="启用该规则"/>
      <input class="cr-name" type="text" value="${U.escHtml(r.name || '')}" placeholder="规则名称"/>
      <select class="cr-negate" title="规则类型">
        <option value="0"${!r.negate ? ' selected' : ''}>必须存在</option>
        <option value="1"${r.negate ? ' selected' : ''}>禁止出现</option>
      </select>
      <input class="cr-pat" type="text" value="${U.escHtml(r.pattern || '')}" placeholder="逐行正则，如 ntp|telnet server enable" spellcheck="false"/>
      <button type="button" class="tb icon cr-del" title="删除规则">✕</button>
    </div>`;
  const renderRules = () => {
    // 规则按 group 顺序分组显示（相邻同名组只插一条分割线；无组名的规则不分组）
    let lastGroup = null;
    let html = '<div class="comp-head"><span>启用</span><span>名称</span><span>类型</span><span>逐行正则</span><span></span></div>';
    for (const r of U.complianceRules) {
      const g = (r && r.group) || '';
      if (g && g !== lastGroup) html += `<div class="comp-grp">${U.escHtml(g)}</div>`;
      lastGroup = g;
      html += ruleRow(r);
    }
    rulesEl.innerHTML = html;
    rulesEl.querySelectorAll('.comp-rule').forEach((el, i) => {
      el.querySelector('.cr-del').onclick = () => { U.complianceRules.splice(i, 1); renderRules(); };
    });
  };
  renderRules();
  const collectRules = () => {
    const rows = [...rulesEl.querySelectorAll('.comp-rule')].map((el, i) => ({
      id: (U.complianceRules[i] && U.complianceRules[i].id) || ('cr' + (i + 1)),
      name: el.querySelector('.cr-name').value.trim(),
      pattern: el.querySelector('.cr-pat').value.trim(),
      negate: el.querySelector('.cr-negate').value === '1',
      enabled: el.querySelector('.cr-on').checked,
      group: (U.complianceRules[i] && U.complianceRules[i].group) || '',
      note: (U.complianceRules[i] && U.complianceRules[i].note) || ''
    }));
    return U.saveComplianceRules(rows);
  };
  // ---- 模板：内置基线包 + 自定义模板（多套保存、按需加载；加载即设为当前规则集并持久化） ----
  U.loadComplianceTemplates();
  const tplSel = ov.querySelector('#compTpl');
  const renderTplSel = () => {
    const cur = tplSel.value;
    const builtins = U.COMPLIANCE_PACKS.map(p =>
      `<option value="builtin:${U.escHtml(p.key)}" title="${U.escHtml(p.desc || '')}">${U.escHtml(p.name)}（${p.rules.length} 条）</option>`).join('');
    const users = U.complianceTemplates.map(t =>
      `<option value="user:${U.escHtml(t.name)}">${U.escHtml(t.name)}（${t.rules.length} 条）</option>`).join('');
    tplSel.innerHTML = (builtins ? `<optgroup label="内置模板">${builtins}</optgroup>` : '')
      + (users ? `<optgroup label="我的模板">${users}</optgroup>` : '');
    if (cur && [...tplSel.options].some(o => o.value === cur)) tplSel.value = cur;
  };
  renderTplSel();
  ov.querySelector('[data-act=tplload]').onclick = () => {
    const v = tplSel.value || '';
    let rules = null, label = '';
    if (v.startsWith('builtin:')) {
      const p = U.COMPLIANCE_PACKS.find(x => x.key === v.slice(8));
      if (!p) return;
      rules = p.rules; label = p.name;
    } else if (v.startsWith('user:')) {
      const t = U.complianceTemplates.find(x => x.name === v.slice(5));
      if (!t) return;
      rules = t.rules; label = t.name;
    }
    if (!rules) return;
    U.saveComplianceRules(rules); // 加载即设为当前规则集（自动合规与扫描共用）
    renderRules();
    toast('已加载模板「' + label + '」（' + U.complianceRules.length + ' 条规则），点「保存规则并扫描备份库」开始检查');
  };
  // 团队基线包：导出当前规则集 + 自定义模板；导入见 openTeamPackImport
  ov.querySelector('[data-act=packexport]').onclick = () => {
    const pack = U.buildTeamPack({ rules: collectRules() });   // 用编辑器里的当前规则（含未保存的改动）
    U.download('NetTopo基线包_' + U.fmtDate() + '.json', new Blob([JSON.stringify(pack, null, 2)], { type: 'application/json' }));
    toast('已导出基线包：规则 ' + pack.compliance.rules.length + ' 条、合规模板 ' + pack.compliance.templates.length + ' 套、配置模板 ' + Object.keys(pack.cfgTemplates).length + ' 个');
  };
  ov.querySelector('[data-act=packimport]').onclick = () => openTeamPackImport();
  ov.querySelector('[data-act=tplsave]').onclick = () => {
    const cur = collectRules();
    if (!cur.length) { toast('当前规则为空，无法保存为模板'); return; }
    openModal({
      title: '把当前规则保存为模板',
      sub: '同名模板会被覆盖；模板保存后不影响当前规则集，可随时在「模板」下拉中加载',
      fields: [{ name: 'name', label: '模板名称', value: '', ph: '如：等保三级-2026 / 核心层基线' }],
      submit: '保存模板',
      onSubmit: (v2) => {
        const name = String(v2.name || '').trim().slice(0, 32);
        if (!name) { toast('模板名称不能为空'); return; }
        U.saveComplianceTemplate(name, cur);
        renderTplSel();
        const v3 = 'user:' + name;
        if ([...tplSel.options].some(o => o.value === v3)) tplSel.value = v3;
        toast('已保存模板「' + name + '」（' + cur.length + ' 条规则）');
      }
    });
  };
  ov.querySelector('[data-act=tpldel]').onclick = async () => {
    const v = tplSel.value || '';
    if (!v.startsWith('user:')) { toast('请先在下拉中选择一套自定义模板（内置模板不可删除）'); return; }
    const name = v.slice(5);
    if (!(await confirmBox('删除自定义模板「' + name + '」？当前规则集不受影响。'))) return;
    U.deleteComplianceTemplate(name);
    renderTplSel();
    toast('已删除模板「' + name + '」');
  };
  ov.querySelector('[data-act=addrule]').onclick = () => {
    U.complianceRules.push({ id: 'cr' + Date.now(), name: '', pattern: '', negate: false, enabled: true, note: '' });
    renderRules();
    const els = rulesEl.querySelectorAll('.comp-rule');
    if (els.length) els[els.length - 1].querySelector('.cr-name').focus();
  };
  ov.querySelector('[data-act=reset]').onclick = () => {
    U.saveComplianceRules(U.COMPLIANCE_DEFAULT_RULES);
    renderRules();
    toast('已恢复默认规则');
  };
  ov.querySelector('[data-act=close]').onclick = close;
  const exportBtn = ov.querySelector('[data-act=export]');
  const aiFixBtn = ov.querySelector('[data-act=aifix]');
  let lastScan = null; // 最近一次扫描结果（[{device, host, time, rep}]），供导出
  /** 汇总违规清单文本（AI 修复建议用）：按设备列出违规规则与定位行 */
  const buildViolationsText = () => {
    if (!lastScan || !lastScan.length) return null;
    const parts = [];
    let count = 0;
    for (const { device, host, time, rep } of lastScan) {
      if (!rep || !rep.failed) continue;
      const fails = (rep.results || []).filter(r => !r.pass);
      if (!fails.length) continue;
      parts.push('【设备】' + device + '（' + host + '） 备份时间：' + time);
      for (const f of fails) {
        count++;
        parts.push('- 违规规则「' + f.name + '」（' + (f.negate ? '禁止出现' : '必须存在') + '）：'
          + (f.negate ? ('违规行：' + (f.lines[0] || '')) : ('未找到匹配行' + (f.note ? '；' + f.note : ''))));
      }
    }
    return count ? { text: parts.join('\n'), count } : null;
  };
  aiFixBtn.onclick = () => {
    const v = buildViolationsText();
    if (!v) { toast('请先执行扫描，且需存在违规项'); return; }
    if (!window.topoAI || !window.topoAI.analyze) { toast('AI 功能需要桌面版（Electron）环境'); return; }
    openAiAnalysis('compliance', { title: v.count + ' 条违规 · ' + U.fmtDate(), load: async () => v.text });
  };
  exportBtn.onclick = () => {
    if (!lastScan || !lastScan.length) { toast('请先执行一次扫描'); return; }
    const rows = U.buildComplianceReportRows(lastScan).map(r => r.map(U.sanitizeCell));
    if (window.XLSX) {
      const ws = window.XLSX.utils.aoa_to_sheet(rows);
      const wb = window.XLSX.utils.book_new();
      window.XLSX.utils.book_append_sheet(wb, ws, '合规检查');
      const buf = window.XLSX.write(wb, { type: 'array', bookType: 'xlsx' });
      U.download(`合规检查报告_${U.fmtDate()}.xlsx`, new Blob([buf], { type: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet' }));
    } else {
      U.download(`合规检查报告_${U.fmtDate()}.csv`, new Blob([U.buildCSV(rows)], { type: 'text/csv;charset=utf-8' }));
    }
    toast('已导出合规检查报告');
  };
  ov.querySelector('[data-act=run]').onclick = async () => {
    const rules = collectRules();
    if (!rules.length) { toast('请至少配置一条启用的规则（名称与正则需填写，正则需合法）'); return; }
    renderRules();
    resEl.innerHTML = '<div class="bk-empty">正在扫描备份库…</div>';
    let hosts = [];
    try { const r = await window.topoConfigBackup.hosts(); hosts = (r && r.items) || []; } catch (e) { hosts = []; }
    if (!hosts.length) { resEl.innerHTML = '<div class="bk-empty">备份库为空：先在「设备监控」中开启「自动备份」生成配置备份</div>'; return; }
    const rows = [];
    for (const h of hosts) {
      let rep = null;
      try {
        const rd = await window.topoConfigBackup.read(h.device, h.host, h.last);
        if (rd && rd.ok) rep = U.checkCompliance(rd.content, rules);
      } catch (e) { rep = null; }
      rows.push({ h, rep });
    }
    const bad = rows.filter(r => r.rep && r.rep.failed > 0).length;
    lastScan = rows.map(({ h, rep }) => ({ device: h.device, host: h.host, time: h.lastAt ? U.fmtDateTime(new Date(h.lastAt)) : '', rep }));
    exportBtn.disabled = false;
    resEl.innerHTML = `<div class="comp-total">共 ${rows.length} 个地址，<b style="color:${bad ? 'var(--danger)' : 'var(--text)'}">${bad} 个存在违规项</b>（鼠标悬停规则可查看命中行）</div>` +
      rows.map(({ h, rep }) => {
        if (!rep) return `<div class="comp-dev"><div class="comp-dev-h"><b>${U.escHtml(h.device)}</b> <span class="comp-host">${U.escHtml(h.host)}</span><span class="comp-chip fail">读取备份失败</span></div></div>`;
        const chips = rep.results.map(r => {
          const tip = r.pass ? (r.lines[0] || r.note || '') : (r.negate ? ('违规行：' + (r.lines[0] || '')) : ('未找到匹配行。' + (r.note || '')));
          return `<span class="comp-chip ${r.pass ? 'pass' : 'fail'}" title="${U.escHtml(tip)}">${r.pass ? '✓' : '✗'} ${U.escHtml(r.name)}</span>`;
        }).join('');
        return `<div class="comp-dev"><div class="comp-dev-h"><b>${U.escHtml(h.device)}</b> <span class="comp-host">${U.escHtml(h.host)}</span><span class="comp-sum">${rep.passed}/${rep.passed + rep.failed} 项通过 · ${U.fmtDateTime(new Date(h.lastAt))}</span></div><div class="comp-chips">${chips}</div></div>`;
      }).join('');
  };
}

TopoApp.features.configOps = { openConfigIgnoreRules, deployTargetsOf, deployBaselineOf, openConfigDeploy,
  openDeployHistory, cfgVendorOptions, cfgVendorOptionList, openConfigGen, openCfgDevicePicker,
  openConfigTemplateManager, openTeamPackImport, openComplianceCheck };
Object.assign(TopoApp.fns, TopoApp.features.configOps);
})();
