// @ts-check
/* ============================================================
 * NetTopo app-config-deploy.js —— 配置变更下发、dry-run 预判、前置备份、回滚与下发历史
 * 阶段 4 从 app-config-ops.js 拆出；依赖 app-core.js 的共享状态与晚绑定桥。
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

TopoApp.features.configDeployOps = { openConfigIgnoreRules, deployTargetsOf, deployBaselineOf, openConfigDeploy, openDeployHistory };
Object.assign(TopoApp.fns, TopoApp.features.configDeployOps);
})();
