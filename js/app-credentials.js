// @ts-check
/* ============================================================
 * NetTopo app-credentials.js —— 统一凭据库（档案维护与选择器）
 * 阶段 2 从 app.js 抽出；依赖 app-core.js 的共享状态与晚绑定桥。
 * ============================================================ */
(function () {
'use strict';
const { U, $, state } = TopoApp.core;
const { toast, confirmBox } = TopoApp.late;

/* ================= 统一凭据库（监控 ▾ 服务与凭据 ▸ 凭据库…） =================
 * 设备访问凭据集中在一处维护，各采集/下发面板改为「优先选档案、必要时手填」。
 * 机密语义：选中档案时只把 id（credId）交给主进程解析，口令明文不回渲染层；手填账号仍是渲染层内存态。
 * credCache 只缓存清单元数据（hasPassword / hasKey 布尔，不含任何机密），增删改后 loadCreds(true) 刷新。 */
let credCache = null;
/** 供已抽出模块在调用时读取最新缓存（credCache 会被 loadCreds 整体替换，不能按引用捕获） */
function getCredCache() { return credCache; }
async function loadCreds(force) {
  if (!(window.topoCred && window.topoCred.list)) return [];
  if (credCache && !force) return credCache;
  try {
    const r = await window.topoCred.list();
    credCache = (r && r.ok && Array.isArray(r.items)) ? r.items : [];
  } catch (e) { credCache = []; }
  return credCache;
}
const CRED_VENDORS = [['', '不限（不参与自动匹配）'], ['huawei', '华为 VRP'], ['h3c', 'H3C Comware'], ['cisco', '思科 IOS'], ['ruijie', '锐捷'], ['linux', 'Linux']];
function credVendorLabel(k) { const f = CRED_VENDORS.find(v => v[0] === String(k || '')); return f ? f[1] : String(k || ''); }
/** 下拉里的档案摘要：账号 / 协议端口 / 有无口令 / 有无前置命令——选之前就能确认是哪一条 */
function credOptionLabel(e) {
  const bits = [e.username || '无账号'];
  if (e.protocol === 'telnet') bits.push('Telnet' + (e.port && e.port !== 23 ? ':' + e.port : ''));
  if (!e.hasPassword) bits.push('无口令');
  if (e.preCmd) bits.push('前置命令');
  return e.name + '（' + bits.join(' · ') + '）';
}
/** 下拉选项（含「手工输入」空项）：面板自定义紧凑布局时复用 */
function credOptionsHtml(list, selected) {
  const items = Array.isArray(list) ? list : [];
  const sel = items.some(e => e.id === selected) ? String(selected) : '';
  return ['<option value="">手工输入</option>'].concat(items.map(e =>
    `<option value="${U.escHtml(e.id)}"${e.id === sel ? ' selected' : ''}>${U.escHtml(credOptionLabel(e))}</option>`)).join('');
}
/** 凭据选择器 HTML：档案下拉 + 手填账号/口令（选中档案时手填行自动隐藏）。
 *  pfx 为元素 id 前缀（如 mt → #mtCred/#mtUser/#mtPass），data-cred-manual 按前缀精确归属 */
function credPickerHtml(pfx, list, opts) {
  const o = opts || {};
  const defU = o.userDefault == null ? 'admin' : o.userDefault;
  return `<div class="frow" style="margin:0"><label>凭据库</label><select id="${pfx}Cred" style="max-width:210px" title="凭据库档案（监控 ▾ 服务与凭据 ▸ 凭据库… 维护）：只把档案标识交给主进程解析，口令不回界面">${credOptionsHtml(list, o.selected)}</select></div>`
    + `<div class="frow" style="margin:0" data-cred-manual="${pfx}"><label>${U.escHtml(o.userLabel || '账号')}</label><input id="${pfx}User" type="text" style="width:${o.userWidth || 90}px" value="${U.escHtml(defU)}" spellcheck="false" autocomplete="off"/></div>`
    + `<div class="frow" style="margin:0" data-cred-manual="${pfx}"><label>${U.escHtml(o.passLabel || '密码')}</label><input id="${pfx}Pass" type="password" style="width:${o.passWidth || 100}px" autocomplete="new-password"/></div>`;
}
/** 接线凭据选择器：返回 {patch(), any()}。
 *  patch() 可直接展开进 runOneShot / deploy 参数：选了档案给 {credId}，否则给手填账号口令。 */
function bindCredPicker(ov, pfx) {
  const selEl = ov.querySelector('#' + pfx + 'Cred');
  const userEl = ov.querySelector('#' + pfx + 'User');
  const passEl = ov.querySelector('#' + pfx + 'Pass');
  const manual = Array.prototype.slice.call(ov.querySelectorAll('[data-cred-manual="' + pfx + '"]'));
  const sync = () => { const has = !!(selEl && selEl.value); for (const el of manual) el.style.display = has ? 'none' : ''; };
  if (selEl) selEl.addEventListener('change', sync);
  sync();
  return {
    patch() {
      if (selEl && selEl.value) return { credId: selEl.value };
      return { username: userEl ? userEl.value.trim() : '', password: passEl ? passEl.value : '' };
    },
    /** 是否配置了任何回退凭据（沿用既有「两项都空则跳过该设备」的语义） */
    any() { return !!((selEl && selEl.value) || (userEl && userEl.value.trim()) || (passEl && passEl.value)); }
  };
}
/** 凭据池选择器（拓扑自动发现要多组凭据按顺序试）：多选档案 + 手填行。
 *  返回 {ids(), lines()}：ids 供逐条解析，lines 为手填的「账号 密码」行 */
function credPoolHtml(pfx, list, opts) {
  const o = opts || {};
  const items = Array.isArray(list) ? list : [];
  const selHtml = items.map(e => `<option value="${U.escHtml(e.id)}">${U.escHtml(credOptionLabel(e))}</option>`).join('');
  return `<div class="m-sub" style="margin:0 0 2px">备用凭据池（<b>凭据库档案</b>可多选，按列表顺序尝试；下方手填行排在档案之后）</div>`
    + `<select id="${pfx}Creds" multiple size="4" style="width:100%;font-size:12px" title="Ctrl / Shift 多选；顺序即尝试顺序（档案内部顺序）">${selHtml}</select>`
    + `<textarea id="${pfx}Lines" spellcheck="false" style="width:100%;height:${o.linesHeight || 46}px;margin-top:4px;font-family:ui-monospace,Consolas,monospace;font-size:12px" placeholder="手工补一组：admin Admin@123"></textarea>`;
}
function bindCredPool(ov, pfx) {
  const selEl = ov.querySelector('#' + pfx + 'Creds');
  const linesEl = ov.querySelector('#' + pfx + 'Lines');
  return {
    ids() { return selEl ? Array.prototype.slice.call(selEl.selectedOptions).map(o => o.value).filter(Boolean) : []; },
    lines() { return linesEl ? linesEl.value : ''; }
  };
}
/** 面板打开后异步补全凭据下拉：首帧用缓存渲染，缓存冷（刚启动）时这里再填一次。
 *  选择值由 bindCredPicker 在提交时刻读取，补全不会丢用户已选内容 */
async function hydrateCredPickers(ov) {
  const list = await loadCreds();
  if (!list.length || !document.body.contains(ov)) return;
  const optHtml = (e) => `<option value="${U.escHtml(e.id)}">${U.escHtml(credOptionLabel(e))}</option>`;
  ov.querySelectorAll('select[id$="Creds"]').forEach(sel => {
    if (sel.options.length) return;
    const keep = Array.prototype.slice.call(sel.selectedOptions).map(o => o.value);
    sel.innerHTML = list.map(optHtml).join('');
    Array.prototype.slice.call(sel.options).forEach(o => { if (keep.indexOf(o.value) >= 0) o.selected = true; });
  });
  ov.querySelectorAll('select[id$="Cred"]').forEach(sel => {
    if (sel.options.length > 1) return;
    const keep = sel.value;
    sel.innerHTML = '<option value="">手工输入</option>' + list.map(optHtml).join('');
    sel.value = keep;
  });
}
/** 凭据库管理面板：清单 + 新增/编辑表单（口令只填不回显，留空即保持不变） */
async function openCredManager() {
  if (!(window.topoCred && window.topoCred.list)) { toast('凭据库需要桌面版（Electron）环境'); return; }
  const root = $('#modalRoot');
  const ov = document.createElement('div');
  ov.className = 'overlay';
  ov.innerHTML = `
    <div class="modal" role="dialog" style="width:900px;height:82vh;display:flex;flex-direction:column">
      <h3>凭据库</h3>
      <div class="m-sub">设备访问凭据集中维护：各面板（邻居表采集 / MAC·ARP 定位 / 批量巡检 / 三层邻居 / IPAM 实网核对 / 拓扑发现 / 配置变更下发）可直接选用这里的档案。口令经系统加密（Windows DPAPI）仅存本机、<b>不回显也不回传界面</b>；凭据库文件损坏时进入只读保护并如实报错，不会静默重建。</div>
      <div id="cmBody" style="flex:1;overflow:auto;min-height:160px"></div>
      <div class="m-actions">
        <span id="cmHint" class="m-sub" style="margin:0;flex:1"></span>
        <button type="button" class="tb" id="cmNew"><i class="ic" data-ic="shield"></i>新增凭据</button>
        <button type="button" class="tb" data-act="close">关闭</button>
      </div>
    </div>`;
  root.appendChild(ov);
  ov.tabIndex = -1; ov.focus();
  const bodyEl = ov.querySelector('#cmBody'), hintEl = ov.querySelector('#cmHint');
  const close = () => ov.remove();
  ov.addEventListener('pointerdown', (e) => { if (e.target === ov) close(); });
  ov.addEventListener('keydown', (e) => { if (e.key === 'Escape') { e.stopPropagation(); close(); } });
  ov.querySelector('[data-act=close]').onclick = close;

  const esc = (s) => U.escHtml(String(s == null ? '' : s));
  const renderList = async () => {
    const items = await loadCreds(true);
    hintEl.textContent = window.topoCred ? ('共 ' + items.length + ' 条（上限 50）') : '';
    if (!items.length) { bodyEl.innerHTML = '<div class="bk-empty">凭据库为空：点右下角「新增凭据」录入第一条（如「核心交换机 · netops」）。</div>'; return; }
    const rows = items.map(e => `<tr>
      <td>${e.isDefault ? '<b style="color:var(--accent)">默认</b> ' : ''}${esc(e.name)}</td>
      <td>${esc(e.username || '—')}</td>
      <td>${e.protocol === 'telnet' ? 'Telnet' : 'SSH'}:${e.port}</td>
      <td>${e.vendor ? esc(credVendorLabel(e.vendor)) : '—'}</td>
      <td>${e.preCmd ? esc(e.preCmd) : '—'}</td>
      <td>${e.hasPassword ? '已存' : (e.hasKey ? '密钥' : '<span style="color:#f59e0b">未存</span>')}</td>
      <td style="white-space:nowrap"><button type="button" class="tb" data-edit="${esc(e.id)}">编辑</button> <button type="button" class="tb" data-del="${esc(e.id)}">删除</button></td>
    </tr>`).join('');
    bodyEl.innerHTML = `<table class="nb-table"><tr><th>名称</th><th>账号</th><th>协议</th><th>厂家匹配</th><th>前置命令</th><th>口令</th><th>操作</th></tr>${rows}</table>
      <div class="m-sub" style="margin-top:8px">厂家匹配：拓扑自动发现等「按厂家自动挑凭据」的流程会优先用与目标厂家一致的档案（同厂家多条时按清单顺序）；标为<b>默认</b>的档案兜底。不会把整库口令挨个去试——乱试会锁设备账号。</div>`;
    bodyEl.querySelectorAll('[data-edit]').forEach(b => { b.onclick = () => renderForm(items.find(x => x.id === b.getAttribute('data-edit'))); });
    bodyEl.querySelectorAll('[data-del]').forEach(b => { b.onclick = async () => {
      const id = b.getAttribute('data-del');
      const it = items.find(x => x.id === id);
      if (!(await confirmBox('删除凭据「' + ((it && it.name) || id) + '」？使用该档案的面板会回落到手填账号。'))) return;
      const r = await window.topoCred.remove(id);
      if (!r || !r.ok) { toast('删除失败：' + ((r && r.error) || '未知错误')); return; }
      await loadCreds(true); renderList();
    } });
  };
  const renderForm = (entry) => {
    const e = entry || null;
    const vOpts = CRED_VENDORS.map(v => `<option value="${v[0]}"${e && String(e.vendor || '') === v[0] ? ' selected' : ''}>${U.escHtml(v[1])}</option>`).join('');
    bodyEl.innerHTML = `
      <div class="frow"><label>名称 <span class="req">*</span></label><input id="cfName" type="text" maxlength="40" value="${esc(e && e.name)}" placeholder="如：核心交换机 · netops" spellcheck="false"/></div>
      <div class="frow"><label>账号</label><input id="cfUser" type="text" maxlength="128" value="${esc(e && e.username)}" spellcheck="false" autocomplete="off"/></div>
      <div class="frow"><label>口令${e ? '（留空 = 保持不变）' : ''}</label><input id="cfPass" type="password" autocomplete="new-password" placeholder="${e && e.hasPassword ? '已保存（不回显）：留空即不改动' : '输入口令'}"/></div>
      <div class="frow" style="display:flex;gap:8px">
        <div style="flex:1"><label>协议</label><select id="cfProto"><option value="ssh"${!e || e.protocol === 'ssh' ? ' selected' : ''}>SSH</option><option value="telnet"${e && e.protocol === 'telnet' ? ' selected' : ''}>Telnet</option></select></div>
        <div style="flex:1"><label>端口（留空按协议默认 22 / 23）</label><input id="cfPort" type="number" min="1" max="65535" value="${e ? e.port : ''}"/></div>
      </div>
      <div class="frow"><label>厂家（供「按厂家自动匹配」使用）</label><select id="cfVendor">${vOpts}</select></div>
      <div class="frow"><label>前置命令（可选，如思科用户模式需先 <code>enable</code>）</label><input id="cfPre" type="text" maxlength="256" value="${esc(e && e.preCmd)}" spellcheck="false" autocomplete="off"/></div>
      <div class="frow"><label>私钥（可选，公钥认证用；留空${e ? ' = 保持不变' : ''}）</label><textarea id="cfKey" spellcheck="false" placeholder="-----BEGIN OPENSSH PRIVATE KEY-----"></textarea></div>
      <div class="frow"><label>私钥口令（可选${e ? '，留空 = 保持不变' : ''}）</label><input id="cfKeyPass" type="password" autocomplete="new-password"/></div>
      <div class="frow"><label>备注</label><input id="cfNote" type="text" maxlength="200" value="${esc(e && e.note)}" spellcheck="false"/></div>
      <div class="frow"><label style="display:flex;align-items:center;gap:6px"><input id="cfDefault" type="checkbox"${e && e.isDefault ? ' checked' : ''}/> 设为默认凭据（厂家未匹配时的兜底）</label></div>`;
    hintEl.innerHTML = '<button type="button" class="tb" id="cfCancel">返回清单</button> <button type="button" class="tb primary" id="cfSave">保存</button>';
    ov.querySelector('#cfCancel').onclick = () => { renderList(); };
    ov.querySelector('#cfSave').onclick = async () => {
      const payload = {
        name: ov.querySelector('#cfName').value,
        username: ov.querySelector('#cfUser').value,
        protocol: ov.querySelector('#cfProto').value,
        port: ov.querySelector('#cfPort').value,
        vendor: ov.querySelector('#cfVendor').value,
        preCmd: ov.querySelector('#cfPre').value,
        note: ov.querySelector('#cfNote').value,
        isDefault: ov.querySelector('#cfDefault').checked
      };
      if (e) payload.id = e.id;
      // 机密字段只在填了内容时提交：字段缺席 = 保持不变（口令不回显，空串提交会被当成「清空」）
      const pv = ov.querySelector('#cfPass').value; if (pv) payload.password = pv;
      const kv = ov.querySelector('#cfKey').value.trim(); if (kv) payload.privateKey = kv;
      const kp = ov.querySelector('#cfKeyPass').value; if (kp) payload.keyPassphrase = kp;
      const r = await window.topoCred.save(payload);
      if (!r || !r.ok) { toast('保存失败：' + ((r && r.error) || '未知错误')); return; }
      await loadCreds(true);
      toast(r.warn ? ('已保存，但' + r.warn) : ('已保存凭据「' + payload.name + '」'));
      renderList();
    };
    const f = ov.querySelector('#cfName'); if (f) f.focus();
  };
  ov.querySelector('#cmNew').onclick = () => renderForm(null);
  renderList();
}

// 已抽出到 js/app-config-ops.js（阶段 2）：配置变更易变行忽略规则


// 已抽出到 js/app-proto.js（阶段 2）：openMacTrace（MAC/ARP 终端定位）


// 已抽出到 js/app-monitor-core.js（阶段 2）：告警自动取证



// 已抽出到 js/app-analysis.js（阶段 2）：接口总表


// 已抽出到 js/app-analysis.js（阶段 2）：网段分析

TopoApp.features.credentials = { openCredManager, getCredCache, loadCreds, credVendorLabel, credOptionLabel,
  credOptionsHtml, credPickerHtml, bindCredPicker, credPoolHtml, bindCredPool, hydrateCredPickers };
Object.assign(TopoApp.fns, TopoApp.features.credentials);
})();
