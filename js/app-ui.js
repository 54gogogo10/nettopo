// @ts-check
/* ============================================================
 * NetTopo app-ui.js —— 下拉菜单、弹窗、toast、确认框、右键菜单与悬停提示
 * 阶段 1 从 app.js 抽出；依赖 app-core.js 的共享状态与晚绑定桥。
 * ============================================================ */
(function () {
'use strict';
const { U, $, T, state } = TopoApp.core;
// 仍留在 app.js 的公共函数：晚绑定，调用时再解析（见 app-core.js 的 late 代理）
const { pushUndo, refreshAll, saveGraph, select, centerOn,
        editNode, openWebShell, openNeighborImport, openMonitorConfig, muteAlertsFor,
        openDeviceWeb, openImpactAnalysis, togglePlan, deleteNode, editLink,
        toggleLinkDown, batchLinkAgg, deleteLink, editText, deleteText,
        setMode, addNodeAt, addTextAt, editRegion, addRegionAt, autoLayout } = TopoApp.late;

/* ================= 工具栏下拉菜单 =================
 * 条目形态：
 *   { sep: true }                              分隔线
 *   { head: '文案' }                           分组标题（仅展示，不可点）
 *   { ic, label, act, active, danger }         叶子项：点击关闭菜单并执行
 *   { ic, label, sub: [...] }                  分组项：悬停/点击展开二级面板（可继续嵌套）
 * 二级面板在 #drop 内绝对定位（右展，空间不足自动左展/上移），主菜单关闭时一并收起。 */
function dropItemHtml(it) {
  if (it.sep) return '<div class="d-sep"></div>';
  if (it.head) return '<div class="d-head">' + U.escHtml(T(it.head)) + '</div>';
  const cls = 'ci' + (it.danger ? ' danger' : '') + (it.active ? ' mode-on' : '') + (it.sub ? ' d-sub-btn' : '');
  const icon = '<i class="ic" data-ic="' + U.escHtml(it.ic || '') + '"></i>';
  if (!it.sub) return '<button type="button" class="' + cls + '">' + icon + '<span class="d-lb">' + U.escHtml(T(it.label)) + '</span></button>';
  return '<div class="d-item has-sub"><button type="button" class="' + cls + '" aria-haspopup="true" aria-expanded="false">' +
    icon + '<span class="d-lb">' + U.escHtml(T(it.label)) + '</span><i class="ic d-caret" data-ic="caret"></i></button>' +
    '<div class="d-sub hidden">' + it.sub.map(dropItemHtml).join('') + '</div></div>';
}
/* 收起单个分组（含它自己的嵌套） */
function closeDropSub(item) {
  item.classList.remove('open');
  const btn = item.querySelector(':scope > .ci');
  const panel = item.querySelector(':scope > .d-sub');
  if (btn) btn.setAttribute('aria-expanded', 'false');
  if (panel) {
    panel.classList.add('hidden');
    panel.querySelectorAll('.d-item.has-sub.open').forEach(closeDropSub);
  }
}
/* 展开分组：同级只留一个展开，右侧/下方空间不足时翻转 */
function openDropSub(item) {
  const box = item.parentElement;
  if (!box) return;
  for (const el of box.children) {
    if (el !== item && el.classList.contains('has-sub')) closeDropSub(el);
  }
  const panel = item.querySelector(':scope > .d-sub');
  const btn = item.querySelector(':scope > .ci');
  if (!panel) return;
  if (!item.classList.contains('open')) {
    panel.classList.remove('hidden');
    item.classList.add('open');
    if (btn) btn.setAttribute('aria-expanded', 'true');
  }
  panel.classList.remove('left');
  if (panel.getBoundingClientRect().right > innerWidth - 4) panel.classList.add('left');
  const ir = item.getBoundingClientRect();
  const top = Math.max(4, Math.min(ir.top - 6, innerHeight - 4 - panel.offsetHeight));
  panel.style.top = (top - ir.top) + 'px';
}
/* 点击分组：只负责展开（悬停已经展开时不再收起——鼠标点击前必然先悬停，
 * 若做成开关会出现「刚移上去已展开、一点就收起」的反直觉行为）；收起走 Esc / 点外部。 */
function showDropSub(item) {
  if (item.querySelector(':scope > .d-sub')) openDropSub(item);
}
/* 收起整个下拉里所有展开的分组（保留主菜单） */
function closeDropSubs(drop) {
  drop.querySelectorAll('.d-item.has-sub.open').forEach(closeDropSub);
}
/* 按条目结构递归绑定：容器子元素与 items 一一对应（sep/head 也占一个元素） */
function bindDropItems(container, items) {
  const kids = Array.from(container.children);
  items.forEach((it, i) => {
    const el = kids[i];
    if (!el) return;
    if (it.sep || it.head) return;
    if (it.sub) {
      const btn = el.querySelector(':scope > .ci');
      const panel = el.querySelector(':scope > .d-sub');
      if (!btn || !panel) return;
      btn.onclick = (e) => { e.stopPropagation(); showDropSub(el); };
      el.addEventListener('mouseenter', () => openDropSub(el));
      bindDropItems(panel, it.sub);
    } else {
      el.onclick = () => { closeDrop(); it.act && it.act(); };
      // 悬停叶子项时收起同级已展开的其它分组（自身所属分组保持展开）
      el.addEventListener('mouseenter', () => {
        const drop = $('#drop');
        for (const open of drop.querySelectorAll('.d-item.has-sub.open')) {
          if (!open.contains(el)) closeDropSub(open);
        }
      });
    }
  });
}
function openDrop(anchor, items) {
  const drop = $('#drop');
  drop._anchor = anchor;
  drop.innerHTML = items.map(dropItemHtml).join('');
  U.fillIcons();
  drop.classList.remove('hidden');
  const r = anchor.getBoundingClientRect();
  const mw = drop.offsetWidth, mh = drop.offsetHeight;
  drop.style.left = Math.max(4, Math.min(r.left, innerWidth - mw - 4)) + 'px';
  drop.style.top = (r.bottom + 4) + 'px';
  if (r.bottom + 4 + mh > innerHeight - 4) drop.style.top = Math.max(4, r.top - mh - 4) + 'px';
  bindDropItems(drop, items);
  // 指针离开整个下拉（含二级面板）时收起分组，主菜单仍等点击外部/Esc 关闭
  drop.onmouseleave = () => closeDropSubs(drop);
  anchor.classList.add('mode-on');
}
function closeDrop() {
  const drop = $('#drop');
  if (!drop.classList.contains('hidden')) {
    drop.classList.add('hidden');
    closeDropSubs(drop);
    if (drop._anchor) drop._anchor.classList.remove('mode-on');
    drop._anchor = null;
  }
}

/* ================= 弹窗可访问性壳 =================
 * 对 #modalRoot 下所有现有/将来创建的 .overlay 统一补齐：
 *   role=dialog / aria-modal / aria-labelledby、焦点陷阱、初始焦点、背景 inert、
 *   关闭后焦点回到打开它的元素。Esc 仍交给各弹窗既有处理器（保留各自的清理语义）。 */
function installDialogA11y() {
  const root = $('#modalRoot');
  if (!root) return;
  const FOCUSABLE = 'a[href],button:not([disabled]),input:not([disabled]):not([type="hidden"]),select:not([disabled]),textarea:not([disabled]),[tabindex]:not([tabindex="-1"])';
  const stack = [];
  let seq = 0;
  // 焦点历史：弹窗创建时可能在观察者回调前就把焦点移到输入框，导致 activeElement 已不是触发元素。
  // 记录最近获得焦点的元素，创建弹窗时回溯到第一个不在该弹窗内的可见元素作为“返回焦点”。
  const focusHist = [];
  document.addEventListener('focusin', (e) => {
    const el = e.target;
    if (!el || el === document.body || el === document.documentElement) return;
    focusHist.push(el);
    if (focusHist.length > 24) focusHist.shift();
  }, true);
  const prevFocusFor = (ov) => {
    for (let i = focusHist.length - 1; i >= 0; i--) {
      const el = focusHist[i];
      if (!ov.contains(el) && document.body.contains(el) && el.getClientRects().length) return el;
    }
    return null;
  };
  const syncInert = () => {
    const on = stack.length > 0;
    for (const id of ['toolbar', 'main', 'status', 'sheetBar']) {
      const el = document.getElementById(id);
      if (!el) continue;
      if (on) el.setAttribute('inert', '');
      else el.removeAttribute('inert');
    }
  };
  const visible = (el) => !!(el.getClientRects && el.getClientRects().length);
  const focusables = (dlg) => [...dlg.querySelectorAll(FOCUSABLE)].filter(visible);
  const setup = (ov) => {
    if (ov._a11y) return;
    ov._a11y = true;
    const dlg = ov.querySelector('.modal, .cmd-palette, [role="dialog"]') || ov.firstElementChild;
    if (!dlg) return;
    if (!dlg.hasAttribute('role')) dlg.setAttribute('role', 'dialog');
    dlg.setAttribute('aria-modal', 'true');
    const title = dlg.querySelector('h3, .cp-title');
    if (title) {
      if (!title.id) title.id = 'dlgTitle' + (++seq);
      dlg.setAttribute('aria-labelledby', title.id);
    } else if (!dlg.getAttribute('aria-label') && !dlg.getAttribute('aria-labelledby')) {
      dlg.setAttribute('aria-label', '对话框');
    }
    dlg.setAttribute('tabindex', '-1');
    ov._prevFocus = prevFocusFor(ov);
    stack.push(ov);
    syncInert();
    // 初始焦点：优先第一个输入控件，其次主按钮，最后弹窗本身（保证 Esc/键盘可达）
    setTimeout(() => {
      if (!document.body.contains(ov)) return;
      const first = [...dlg.querySelectorAll('input:not([type="hidden"]):not([disabled]),textarea:not([disabled]),select:not([disabled])')].find(visible);
      const primary = [...dlg.querySelectorAll('.tb.primary, [data-act="yes"], [data-act="ok"]')].find(visible);
      const btn = primary || [...dlg.querySelectorAll('button:not([disabled])')].find(visible);
      (first || btn || dlg).focus({ preventScroll: true });
    }, 40);
    ov.addEventListener('keydown', (e) => {
      if (e.key !== 'Tab') return;
      if (stack[stack.length - 1] !== ov) return; // 只约束最上层弹窗
      const items = focusables(dlg);
      if (!items.length) { e.preventDefault(); dlg.focus(); return; }
      const first = items[0], last = items[items.length - 1];
      const cur = document.activeElement;
      if (!ov.contains(cur)) { e.preventDefault(); first.focus(); return; }
      if (e.shiftKey && (cur === first || cur === dlg || cur === ov)) { e.preventDefault(); last.focus(); }
      else if (!e.shiftKey && cur === last) { e.preventDefault(); first.focus(); }
    }, true);
  };
  const observer = new MutationObserver((muts) => {
    for (const m of muts) {
      for (const n of m.addedNodes) {
        if (n.nodeType === 1 && n.classList && n.classList.contains('overlay')) setup(n);
      }
      for (const n of m.removedNodes) {
        if (!(n.nodeType === 1 && n.classList && n.classList.contains('overlay'))) continue;
        const at = stack.indexOf(n);
        if (at >= 0) stack.splice(at, 1);
        syncInert();
        const p = n._prevFocus;
        if (p && document.body.contains(p) && !p.closest('[inert]')) {
          try { p.focus({ preventScroll: true }); } catch (e) { /* ignore */ }
        }
      }
    }
  });
  observer.observe(root, { childList: true });
  root.querySelectorAll('.overlay').forEach(setup);
}

function openModal(opts) {
  closeDrop();
  const root = $('#modalRoot');
  const ov = document.createElement('div');
  ov.className = 'overlay';
  const fields = opts.fields || [];
  const rowsHtml = fields.map((f, i) => {
    const req = f.required ? ' <span class="req">*</span>' : '';
    // 字段名进属性统一转义（当前调用方均为代码内字面量/白名单键，此处为防御纵深）
    const fn = U.escHtml(f.name);
    let ctrl = '';
    if (f.type === 'select') {
      ctrl = `<select name="${fn}">${f.options.map(([v, lb]) =>
        `<option value="${U.escHtml(v)}" ${String(f.value) === String(v) ? 'selected' : ''}>${U.escHtml(lb)}</option>`).join('')}</select>`;
    } else if (f.type === 'checkbox') {
      ctrl = `<label class="ck-field"><input name="${fn}" type="checkbox"${f.value ? ' checked' : ''}/><span>${U.escHtml(f.tip || '')}</span></label>`;
    } else if (f.type === 'mgmts') {
      const vals = Array.isArray(f.value) ? f.value : [];
      const rows = (vals.length ? vals : ['']).map(v =>
        `<div class="mgmt-row"><input type="text" value="${U.escHtml(v)}" placeholder="例如 10.255.0.1（第一个为默认）"/><button type="button" class="tb icon mgmt-del" title="删除该管理口">✕</button></div>`).join('');
      ctrl = `<div class="mgmt-list" data-field="${fn}">${rows}<button type="button" class="tb mgmt-add" title="再增加一个管理口">＋ 增加管理口</button></div>`;
    } else if (f.type === 'vlans') {
      const rows = Array.isArray(f.value) && f.value.length ? f.value : [{ id: '', ip: '' }];
      const vrows = rows.map(v =>
        `<div class="vlan-row"><input class="vlan-id" type="text" value="${U.escHtml(String(v.id || ''))}" placeholder="VLAN 编号 如 10"/><input class="vlan-ip" type="text" value="${U.escHtml(String(v.ip || ''))}" placeholder="IP 如 192.168.10.1"/><button type="button" class="tb icon vlan-del" title="删除该 VLAN 接口">✕</button></div>`).join('');
      ctrl = `<div class="vlan-ctrl" data-vlan-ctrl="${fn}"><div class="vlan-list" data-field="${fn}">${vrows}<button type="button" class="tb vlan-add" title="再增加一个 VLAN 接口">＋ 增加 VLAN 接口</button></div></div>`;
    } else if (f.type === 'icon') {
      const curKey = f.value && U.NODE_ICON_KEYS.includes(f.value) ? f.value : '';
      const curImg = f.value && !U.NODE_ICON_KEYS.includes(f.value) ? f.value : '';
      const optRows = [['', '跟随类型（使用设备类型默认图标）']]
        .concat((U.NODE_ICON_KEYS || []).map(k => [k, (U.NODE_ICON_LABELS[k] || k) + ' 图标']));
      ctrl = `<div class="icon-ctrl" data-icon-ctrl="${fn}">
        <input type="hidden" name="${fn}" value="${U.escHtml(curKey)}"/>
        <input type="hidden" name="${fn}Data" value="${U.escHtml(curImg)}"/>
        <div class="icon-line">
          <select name="${fn}Sel">${optRows.map(([v, lb]) => `<option value="${U.escHtml(v)}"${String(curKey) === String(v) && !curImg ? ' selected' : ''}>${U.escHtml(lb)}</option>`).join('')}<option value="__upload">＋ 上传图片…（按正方形裁切显示）</option></select>
          <button type="button" class="tb icon-clr" title="清除自定义图标">清除</button>
        </div>
        <div class="icon-prev-row">
          <span class="icon-prev" data-icon-prev>${curImg ? `<img src="${U.escHtml(curImg)}" alt=""/>` : (curKey ? `<span class="ic" data-ic="${curKey}"></span>` : '<span class="tip">跟随类型</span>')}</span>
          <span class="icon-prev-info">${curImg ? '已上传自定义图片（画布上按正方形显示）' : (curKey ? (U.NODE_ICON_LABELS[curKey] || curKey) + ' 图标' : '未设置：使用设备类型默认图标')}</span>
        </div>
      </div>`;
      setTimeout(() => U.fillIcons(), 0);
    } else if (f.type === 'textarea') {
      ctrl = `<textarea name="${fn}" placeholder="${U.escHtml(f.ph || '')}">${U.escHtml(f.value || '')}</textarea>`;
    } else if (f.type === 'password') {
      ctrl = `<input name="${fn}" type="password" value="${U.escHtml(f.value || '')}" placeholder="${U.escHtml(f.ph || '')}" autocomplete="off"/>`;
    } else {
      ctrl = `<input name="${fn}" type="text" value="${U.escHtml(f.value || '')}" placeholder="${U.escHtml(f.ph || '')}"/>`;
    }
    return `<div class="frow"><label>${U.escHtml(T(f.label))}${req}</label>${ctrl}${f.required ? `<div class="frow-err" data-err="${fn}"></div>` : ''}</div>`;
  }).join('');

  ov.innerHTML = `
    <div class="modal modal-form" role="dialog">
      <div class="mf-head">
        <h3>${U.escHtml(T(opts.title))}</h3>
        ${opts.sub ? `<div class="m-sub">${U.escHtml(opts.sub)}</div>` : ''}
        <button type="button" class="mf-x" data-act="cancel" title="${U.escHtml(T('关闭'))}" aria-label="${U.escHtml(T('关闭'))}">✕</button>
      </div>
      <form>
        <div class="mf-body">${rowsHtml}</div>
        <div class="m-actions">
          <button type="button" class="tb" data-act="cancel">${U.escHtml(T('取消'))}</button>
          <button type="submit" class="tb primary">${U.escHtml(T(opts.submit || '确定'))}</button>
        </div>
      </form>
    </div>`;
  root.appendChild(ov);
  // 弹窗宽度：JS 赋值（模板内联 style 在部分环境解析异常，改用属性赋值）
  if (opts.width) { const md = ov.querySelector('.modal'); if (md) md.style.width = String(opts.width) + 'px'; }
  try { window.focus(); } catch (e) {} // 确保窗口有键盘焦点（原生 confirm/对话框后可能失焦）

  const close = () => ov.remove();
  const form = ov.querySelector('form');
  // 管理口列表：增加 / 删除行
  U.$$('.mgmt-list', form).forEach(list => {
    const addRow = () => {
      const d = document.createElement('div');
      d.className = 'mgmt-row';
      d.innerHTML = '<input type="text" placeholder="例如 10.255.0.1（第一个为默认）"/><button type="button" class="tb icon mgmt-del" title="删除该管理口">✕</button>';
      d.querySelector('.mgmt-del').onclick = () => d.remove();
      list.insertBefore(d, list.querySelector('.mgmt-add'));
      d.querySelector('input').focus();
    };
    list.querySelector('.mgmt-add').onclick = addRow;
    list.querySelectorAll('.mgmt-del').forEach(b => { b.onclick = () => b.closest('.mgmt-row').remove(); });
  });
  // VLAN 接口列表（三层 SVI）：增加 / 删除行
  U.$$('.vlan-list', form).forEach(list => {
    const addRow = () => {
      const d = document.createElement('div');
      d.className = 'vlan-row';
      d.innerHTML = '<input class="vlan-id" type="text" placeholder="VLAN 编号 如 10"/><input class="vlan-ip" type="text" placeholder="IP 如 192.168.10.1"/><button type="button" class="tb icon vlan-del" title="删除该 VLAN 接口">✕</button>';
      d.querySelector('.vlan-del').onclick = () => d.remove();
      list.insertBefore(d, list.querySelector('.vlan-add'));
      d.querySelector('.vlan-id').focus();
    };
    list.querySelector('.vlan-add').onclick = addRow;
    list.querySelectorAll('.vlan-del').forEach(b => { b.onclick = () => b.closest('.vlan-row').remove(); });
  });
  // 图标字段：下拉列表选择 / 上传图片（正方形预览）/ 清除
  U.$$('.icon-ctrl', form).forEach(ctrl => {
    const keyEl = ctrl.querySelector('input[name="' + ctrl.dataset.iconCtrl + '"]');
    const dataEl = ctrl.querySelector('input[name="' + ctrl.dataset.iconCtrl + 'Data"]');
    const sel = ctrl.querySelector('select[name="' + ctrl.dataset.iconCtrl + 'Sel"]');
    const prev = ctrl.querySelector('[data-icon-prev]');
    const info = ctrl.querySelector('.icon-prev-info');
    const renderPrev = () => {
      const img = dataEl.value;
      const key = keyEl.value;
      if (img) { prev.innerHTML = `<img src="${U.escHtml(img)}" alt=""/>`; info.textContent = '已上传自定义图片（画布上按正方形显示）'; }
      else if (key) { prev.innerHTML = `<span class="ic" data-ic="${key}"></span>`; info.textContent = (U.NODE_ICON_LABELS[key] || key) + ' 图标'; }
      else { prev.innerHTML = '<span class="tip">跟随类型</span>'; info.textContent = '未设置：使用设备类型默认图标'; }
      U.fillIcons();
    };
    const pickFile = () => {
      const inp = document.createElement('input');
      inp.type = 'file';
      inp.accept = 'image/png,image/jpeg,image/gif,image/webp,image/svg+xml';
      inp.onchange = () => {
        const f = inp.files && inp.files[0];
        if (!f) return;
        if (f.size > 1024 * 1024) { toast('图片不能超过 1MB'); return; }
        const rd = new FileReader();
        rd.onload = () => {
          keyEl.value = '';
          dataEl.value = String(rd.result);
          renderPrev();
        };
        rd.readAsDataURL(f);
      };
      inp.click();
    };
    sel.addEventListener('change', () => {
      const v = sel.value;
      if (v === '__upload') { pickFile(); sel.value = keyEl.value || ''; return; }
      keyEl.value = v;
      dataEl.value = '';
      renderPrev();
    });
    ctrl.querySelector('.icon-clr').onclick = () => { keyEl.value = ''; dataEl.value = ''; sel.value = ''; renderPrev(); };
    renderPrev();
  });
  // 复选框联动：勾选时显示关联的字段（如「有VLAN接口」→ VLAN 接口列表）
  fields.forEach(f => {
    if (f.type === 'checkbox' && f.toggles) {
      const cb = form.elements[f.name];
      const ctrl = form.querySelector('[data-vlan-ctrl="' + f.toggles + '"]') || form.querySelector('[data-field="' + f.toggles + '"]')?.closest('.frow');
      const apply = () => { if (ctrl) ctrl.style.display = cb.checked ? '' : 'none'; };
      cb.addEventListener('change', apply);
      apply();
    }
  });
  const grab = () => {
    const o = {};
    fields.forEach(f => {
      if (f.type === 'mgmts') {
        const list = form.querySelector('.mgmt-list[data-field="' + f.name + '"]');
        o[f.name] = list ? [...list.querySelectorAll('.mgmt-row input')].map(i => i.value.trim()).filter(Boolean) : [];
        return;
      }
      if (f.type === 'vlans') {
        const list = form.querySelector('.vlan-list[data-field="' + f.name + '"]');
        o[f.name] = list ? [...list.querySelectorAll('.vlan-row')].map(r => ({ id: r.querySelector('.vlan-id').value.trim(), ip: r.querySelector('.vlan-ip').value.trim() })).filter(v => v.id && v.ip) : [];
        return;
      }
      if (f.type === 'checkbox') {
        const el2 = form.elements[f.name];
        if (el2) o[f.name] = el2.checked;
        return;
      }
      if (f.type === 'icon') {
        const sel = form.elements[f.name];
        const dataEl = form.elements[f.name + 'Data'];
        const img = dataEl ? dataEl.value : '';
        o[f.name] = img || (sel ? sel.value : '');
        return;
      }
      const el2 = form.elements[f.name];
      if (el2) o[f.name] = el2.value;
    });
    return o;
  };
  const submit = () => {
    const v = grab();
    let firstBad = null;
    for (const f of fields) {
      const bad = !!(f.required && f.type !== 'mgmts' && !String(v[f.name] == null ? '' : v[f.name]).trim());
      const errEl = form.querySelector('.frow-err[data-err="' + f.name + '"]');
      if (errEl) {
        errEl.textContent = bad ? '此项为必填' : '';
        errEl.classList.toggle('show', bad);
      }
      const el2 = form.elements[f.name];
      if (el2 && el2.classList) {
        el2.classList.toggle('invalid', bad);
        el2.setAttribute('aria-invalid', bad ? 'true' : 'false');
      }
      if (bad && !firstBad) firstBad = el2;
    }
    if (firstBad) { firstBad.focus(); return; }
    close();
    opts.onSubmit && opts.onSubmit(v);
  };

  // 输入即清掉该行的错误标记：避免用户改完后红框/错误文案还挂着
  form.addEventListener('input', (e) => {
    const row = e.target.closest && e.target.closest('.frow');
    if (!row) return;
    const err = row.querySelector('.frow-err');
    if (err) { err.textContent = ''; err.classList.remove('show'); }
    if (e.target.classList) { e.target.classList.remove('invalid'); e.target.removeAttribute('aria-invalid'); }
  });

  // ---- dirty 保护：误点遮罩 / Esc / 取消时，已有修改的表单先确认再丢弃 ----
  // 判定用 grab() 快照对比（打开时 vs 关闭请求时），天然覆盖管理口/VLAN/图标等动态行的增删
  const initialGrab = JSON.stringify(grab());
  const isDirty = () => { try { return JSON.stringify(grab()) !== initialGrab; } catch (e) { return false; } };
  const closeGuarded = () => {
    if (!isDirty()) { ov.remove(); return; }
    confirmBox('表单已有修改，关闭后将丢失。仍要关闭？').then(ok => { if (ok && document.body.contains(ov)) ov.remove(); });
  };

  ov.addEventListener('pointerdown', (e) => { if (e.target === ov) closeGuarded(); });
  // 头部 ✕ 与底部「取消」同 data-act：querySelectorAll 全量绑定（单取第一个会让底部按钮失效）
  ov.querySelectorAll('[data-act=cancel]').forEach(b => b.addEventListener('click', closeGuarded));
  form.addEventListener('submit', (e) => { e.preventDefault(); submit(); });
  ov.addEventListener('keydown', (e) => {
    if (e.key === 'Escape') { e.stopPropagation(); closeGuarded(); }
  });
  const first = [...form.querySelectorAll('input:not([type=hidden]), select, textarea')].find(el => el.getClientRects().length);
  // 弹窗动画（rise .2s）完成后再聚焦，避免个别环境下动画期间聚焦被重置
  if (first) setTimeout(() => { if (document.body.contains(ov)) first.focus(); }, 250);
}

function toast(msg, type) {
  // 堆叠队列（最多 3 条同时显示、各自计时淡出）：此前单元素复用，第二条提示直接覆盖第一条，
  // 批量操作后只看得到最后一条。最新一条携带 id=toastTmp（兼容既有锚点/断言语义）
  const KIND = { ok: 'ok', success: 'ok', warn: 'warn', warning: 'warn', error: 'error', danger: 'error', info: 'info' };
  const ICON = { ok: 'ok', success: 'ok', warn: 'warn', warning: 'warn', error: 'close', danger: 'warn', info: 'info' };
  const kind = type && KIND[type] ? KIND[type] : '';
  let stack = document.getElementById('toastStack');
  if (!stack) {
    stack = document.createElement('div');
    stack.id = 'toastStack';
    stack.setAttribute('role', 'status');
    stack.setAttribute('aria-live', 'polite');
    document.body.appendChild(stack);
  }
  if (stack.children.length >= 3) { const oldest = stack.firstElementChild; if (oldest) oldest.remove(); } // 超限丢最旧
  const t = document.createElement('div');
  t.className = 'toast-item' + (kind ? ' toast-' + kind : '');
  t.innerHTML = (kind ? '<i class="ic" data-ic="' + ICON[type] + '"></i>' : '') + '<span>' + U.escHtml(T(msg)) + '</span>';
  const prev = document.getElementById('toastTmp');
  if (prev) prev.removeAttribute('id');
  t.id = 'toastTmp';
  stack.appendChild(t);
  U.fillIcons();
  requestAnimationFrame(() => { t.classList.add('show'); });
  t._h = setTimeout(() => {
    t.classList.remove('show');
    setTimeout(() => { if (t.parentNode) t.remove(); }, 350);
  }, 3200);
}

/* ================= 应用内确认框（替代原生 confirm，避免 Electron 原生对话框后的焦点问题） ================= */
function confirmBox(message) {
  return new Promise((resolve) => {
    const root = $('#modalRoot');
    const ov = document.createElement('div');
    ov.className = 'overlay';
    ov.innerHTML = `
      <div class="modal" role="dialog" style="width:380px">
        <h3>请确认</h3>
        <div class="m-sub">${U.escHtml(message)}</div>
        <div class="m-actions">
          <button type="button" class="tb" data-act="no">取消</button>
          <button type="button" class="tb primary" data-act="yes">确定</button>
        </div>
      </div>`;
    root.appendChild(ov);
    ov.tabIndex = -1; ov.focus();
    const close = (val) => { ov.remove(); resolve(val); };
    ov.addEventListener('pointerdown', (e) => { if (e.target === ov) close(false); });
    ov.querySelector('[data-act=no]').onclick = () => close(false);
    ov.querySelector('[data-act=yes]').onclick = () => close(true);
    ov.addEventListener('keydown', (e) => { if (e.key === 'Escape') { e.stopPropagation(); close(false); } });
  });
}

/* ================= 右键菜单 ================= */
/* 恢复自适应尺寸：清除手动缩放标志，按名称/管理地址重算宽高（中心保持不变） */
function resetNodeSize(id) {
  const renderer = TopoApp.core.renderer;
  const n = state.nodes.find(x => x.id === id);
  if (!n) return;
  pushUndo();
  const nw = U.nodeWidthForName(n.name), nh = U.nodeHeightFor(n);
  n.x -= (nw - n.w) / 2; n.y -= (nh - n.h) / 2;
  n.w = nw; n.h = nh; n.sized = false;
  renderer.setData(state.nodes, state.links, state.texts, state.regions);
  // setData 清空选中：恢复选中（与批量编辑同口径），否则后续 Delete/详情卡片作用于错误目标
  renderer.selIds = new Set([id]);
  renderer.sel = { kind: 'node', id };
  renderer._syncSelClass();
  state.sel = { kind: 'node', id };
  refreshAll(); saveGraph();
  toast(`已恢复「${n.name}」自适应尺寸`);
}

function openCtx(e, kind, id) {
  const renderer = TopoApp.core.renderer;
  closeDrop();
  const menu = $('#ctx');
  /** @type {any[]} 右键菜单项（普通项 / 分隔符 / 分组标题） */
  let items = [];
  if (kind === 'node') {
    const n = state.nodes.find(x => x.id === id);
    items = [
      { ic: 'edit', label: '编辑设备…', act: () => editNode(id) },
      { ic: 'locate', label: '定位到视图', act: () => { select('node', id); centerOn('node', id); } },
      { ic: 'terminal', label: 'Web Shell（SSH/Telnet）…', act: () => openWebShell(id) },
      { ic: 'search', label: '采集邻居表（SSH）…', act: () => openNeighborImport('', id) },
      { ic: 'pulse', label: '设备监控（静默采集）…', act: () => openMonitorConfig(id) },
      { ic: 'clock', label: '告警静默 1 小时', act: () => muteAlertsFor(id) },
      { ic: 'web', label: '打开设备管理页面', act: () => openDeviceWeb(id) },
      { ic: 'shield', label: '故障影响分析…', act: () => openImpactAnalysis('node', id) },
      { ic: 'layers', label: n && n.plan ? '取消规划标记' : '标记为规划中', act: () => togglePlan('node', id) },
      { sep: true },
      { ic: 'trash', label: '删除设备及连线', danger: true, act: () => deleteNode(id) }
    ];
    // 手动缩放过的节点提供退出途径：清标志并按名称/管理地址重算宽高
    if (n && n.sized) items.splice(2, 0, { ic: 'fit', label: '恢复自适应尺寸', act: () => resetNodeSize(id) });
    if (n) items.unshift({ head: `${n.name}（${U.getType(n.type).label}）` });
  } else if (kind === 'link') {
    const l = state.links.find(x => x.id === id);
    const na = l ? state.nodes.find(n => n.id === l.a) : null;
    const nb = l ? state.nodes.find(n => n.id === l.b) : null;
    const isDown = state.downLinks.has(id);
    items = [
      { ic: 'edit', label: '编辑连线…', act: () => editLink(id) },
      { ic: isDown ? 'undo' : 'shield', label: isDown ? '恢复链路（解除故障）' : '标记链路故障（模拟断链）', act: () => toggleLinkDown(id) },
      { ic: 'shield', label: '故障影响分析…', act: () => openImpactAnalysis('link', id) },
      { ic: 'layers', label: l && l.plan ? '取消规划标记' : '标记为规划中', act: () => togglePlan('link', id) },
      { ic: 'link', label: l && l.agg ? '取消聚合标记' : '与平行链路组成聚合组…', act: () => {
        if (l && l.agg) { batchLinkAgg([id]); return; }
        const keyOf = (x) => x.a < x.b ? x.a + '|' + x.b : x.b + '|' + x.a;
        const peers = state.links.filter(x => keyOf(x) === keyOf(l));
        batchLinkAgg(peers.map(x => x.id));
      } },
      { sep: true },
      { ic: 'trash', label: '删除连线', danger: true, act: () => deleteLink(id) }
    ];
    if (na && nb) items.unshift({ head: `${na.name} ⇄ ${nb.name}${isDown ? '（故障）' : ''}` });
  } else if (kind === 'text') {
    const t = state.texts.find(x => x.id === id);
    items = [
      { ic: 'edit', label: '编辑文本框…', act: () => editText(id) },
      { sep: true },
      { ic: 'trash', label: '删除文本框', danger: true, act: () => deleteText(id) }
    ];
    if (t) items.unshift({ head: (t.text || '').split('\n')[0].slice(0, 20) || '文本框' });
  } else if (kind === 'region') {
    const r = state.regions.find(x => x.id === id);
    const w = renderer.toWorld(e.clientX, e.clientY);
    items = [
      { ic: 'node', label: '在此添加设备', act: () => { setMode('normal'); addNodeAt(w.x, w.y); } },
      { ic: 'edit', label: '在此添加文本框', act: () => { setMode('normal'); addTextAt(w.x, w.y); } },
      { sep: true },
      { ic: 'edit', label: '编辑区域…', act: () => editRegion(id) },
      { ic: 'trash', label: '删除区域（框内设备保留）', danger: true, act: () => {
        pushUndo();
        state.regions = state.regions.filter(x => x.id !== id);
        renderer.setData(state.nodes, state.links, state.texts, state.regions);
        refreshAll(); saveGraph();
        toast('已删除区域「' + (r ? r.name : '') + '」（框内设备保留在画布）');
      } }
    ];
    if (r) items.unshift({ head: `区域：${r.name}` });
  } else {
    items = [
      { ic: 'node', label: '在此添加设备', act: () => { const w = renderer.toWorld(e.clientX, e.clientY); setMode('normal'); addNodeAt(w.x, w.y); } },
      { ic: 'edit', label: '在此添加文本框', act: () => { const w = renderer.toWorld(e.clientX, e.clientY); setMode('normal'); addTextAt(w.x, w.y); } },
      { ic: 'layers', label: '在此添加区域…', act: () => { const w = renderer.toWorld(e.clientX, e.clientY); setMode('normal'); addRegionAt(w.x, w.y); } },
      { ic: 'link', label: '添加连线…', act: () => setMode('link') },
      { sep: true },
      { ic: 'layout', label: '自动布局', act: () => autoLayout() },
      { ic: 'fit', label: '适应视图', act: () => renderer.fit() },
      { sep: true },
      { ic: 'upload', label: '导入表格…', act: () => $('#fileInput').click() }
    ];
  }
  menu.innerHTML = items.map(it => {
    if (it.sep) return '<div style="height:1px;background:var(--border);margin:4px 8px" role="separator"></div>';
    if (it.head) return `<div style="padding:5px 10px 3px;font-size:11px;color:var(--muted);font-weight:600">${U.escHtml(it.head)}</div>`;
    return `<button class="ci ${it.danger ? 'danger' : ''}" role="menuitem"><i class="ic" data-ic="${it.ic}"></i>${U.escHtml(T(it.label))}</button>`;
  }).join('');
  U.fillIcons();
  menu.classList.remove('hidden');
  menu.setAttribute('role', 'menu');
  const mw = menu.offsetWidth, mh = menu.offsetHeight;
  menu.style.left = Math.min(e.clientX, innerWidth - mw - 8) + 'px';
  menu.style.top = Math.min(e.clientY, innerHeight - mh - 8) + 'px';
  // 按钮与 items 一一绑定（items 含 head/分隔符占位项，不能用索引对应）
  const btns = menu.querySelectorAll('.ci');
  let bi = 0;
  for (const it of items) {
    if (it.sep || it.head) continue;
    btns[bi].addEventListener('click', () => { closeCtx(); it.act && it.act(); });
    bi++;
  }
  // 键盘可达：打开后首项聚焦，↑/↓ 在菜单项间移动（Enter/空格触发由按钮原生聚焦行为完成）。
  // stopPropagation 必须有：否则 ↑/↓ 冒泡到 document 的画布快捷键，菜单导航与节点微调同时发生
  if (btns.length) btns[0].focus();
  menu.onkeydown = (ev) => {
    if (ev.key !== 'ArrowDown' && ev.key !== 'ArrowUp') return;
    ev.preventDefault();
    ev.stopPropagation();
    const cur = menu.querySelector('.ci:focus');
    let idx = cur ? [...btns].indexOf(cur) : -1;
    idx = ev.key === 'ArrowDown' ? (idx + 1) % btns.length : (idx - 1 + btns.length) % btns.length;
    btns[idx].focus();
  };
}
function closeCtx() { $('#ctx').classList.add('hidden'); }

/* ================= 悬停提示 ================= */
let tooltipTimer = null;
function showTooltip(e, kind, id) {
  clearTimeout(tooltipTimer);
  if (kind === 'node') {
    const n = state.nodes.find(x => x.id === id);
    if (!n) return;
    const t = U.getType(n.type);
    const links = state.links.filter(l => l.a === id || l.b === id);
    const html = `<div class="tt-t">${U.escHtml(n.name)}</div>
      <div class="tt-r">类型：${U.escHtml(t.label)} · 连线 ${links.length} 条</div>
      ${U.nodeMgmts(n).length ? `<div class="tt-r">管理地址：${U.escHtml(U.nodeMgmts(n).join('、'))}</div>` : ''}
      ${n.web ? `<div class="tt-r">管理Web页：${U.escHtml(n.web)}</div>` : ''}
      ${n.note ? `<div class="tt-r">备注：${U.escHtml(n.note)}</div>` : ''}
      ${state.monitorStatus[id] ? `<div class="tt-r">后台监控：${U.escHtml(state.monitorStatus[id].text || state.monitorStatus[id].state)}</div>` : ''}`;
    posTooltip(e, html);
  } else if (kind === 'link') {
    const l = state.links.find(x => x.id === id);
    if (!l) return;
    const na = state.nodes.find(n => n.id === l.a), nb = state.nodes.find(n => n.id === l.b);
    const row = (ifn, ip) => `<div class="tt-r">${U.escHtml(ifn || '—')} ${U.escHtml(ip || '')}</div>`;
    const html = `<div class="tt-t">${U.escHtml(na ? na.name : '?')} ⇄ ${U.escHtml(nb ? nb.name : '?')}</div>
      ${row(l.aIf, l.aIp)}${row(l.bIf, l.bIp)}
      ${l.agg ? `<div class="tt-r">链路聚合：${U.escHtml(l.agg)}</div>` : ''}
      ${l.bw ? `<div class="tt-r">带宽：${U.escHtml(U.formatBw(l.bw))}</div>` : ''}
      ${l.note ? `<div class="tt-r">备注：${U.escHtml(l.note)}</div>` : ''}
      ${state.downLinks.has(l.id) ? '<div class="tt-r" style="color:var(--danger)">故障：已标记断链（路径分析将绕行）</div>' : ''}`;
    posTooltip(e, html);
  }
}
function posTooltip(e, html) {
  const t = $('#tooltip');
  t.innerHTML = html;
  t.classList.remove('hidden');
  const r = t.getBoundingClientRect();
  let x = e.clientX + 14, y = e.clientY + 14;
  if (x + r.width > innerWidth - 8) x = e.clientX - r.width - 10;
  if (y + r.height > innerHeight - 8) y = e.clientY - r.height - 10;
  t.style.left = x + 'px';
  t.style.top = y + 'px';
}
function hideTooltip() {
  clearTimeout(tooltipTimer);
  tooltipTimer = setTimeout(() => $('#tooltip').classList.add('hidden'), 120);
}

TopoApp.features.ui = { dropItemHtml, closeDropSub, openDropSub, showDropSub, closeDropSubs, bindDropItems,
  openDrop, closeDrop, installDialogA11y, openModal, toast, confirmBox, resetNodeSize,
  openCtx, closeCtx, showTooltip, posTooltip, hideTooltip };
// 同时登记到晚绑定公共表：供其他已抽出模块调用
Object.assign(TopoApp.fns, { dropItemHtml, closeDropSub, openDropSub, showDropSub, closeDropSubs,
  bindDropItems, openDrop, closeDrop, installDialogA11y, openModal, toast, confirmBox,
  resetNodeSize, openCtx, closeCtx, showTooltip, posTooltip, hideTooltip });
})();
