// @ts-check
/* ============================================================
 * NetTopo shell-buttons.js —— 快捷按钮条（SecureCRT Button Bar 风格）
 * 阶段 4 从 shell-ui.js 拆出：以工厂形式注入会话、发送与提示能力。
 * ============================================================ */
'use strict';
(function (global) {
'use strict';
global.TopoShellButtons = (ctx) => {
  const { $, activeSession, writeToSession, substituteVars, recordCmd, toast, escAttr, showCtx, hideCtx } = ctx;
  /* ---- 快捷按钮条（SecureCRT Button Bar 风格） ---- */
  const BTN_KEY = 'topoShellButtons';
  let buttons = [];
  try { buttons = JSON.parse(localStorage.getItem(BTN_KEY) || '[]') || []; } catch (e) { buttons = []; }
  const btnWrapEl = $('#shBBtnWrap'), bbarEl = $('#shBbar'), btnAddEl = $('#shBAdd');
  const saveButtons = () => { try { localStorage.setItem(BTN_KEY, JSON.stringify(buttons)); } catch (e) { /* ignore */ } };
  /**
   * 解析发送内容：\n / \r → 回车(\r)，\t → 制表，\p → 暂停 1 秒，\\ → 字面反斜杠
   * @returns {{ type: string; data?: string; ms?: number }[]}
   */
  const parseSendText = (t) => {
    const out = [];
    let cur = '';
    const flush = () => { if (cur) { out.push({ type: 'text', data: cur }); cur = ''; } };
    const s = String(t);
    for (let i = 0; i < s.length; i++) {
      if (s[i] === '\\' && i + 1 < s.length) {
        const c = s[i + 1];
        if (c === 'p' || c === 'P') { flush(); out.push({ type: 'pause', ms: 1000 }); i++; continue; }
        if (c === 'r' || c === 'n') { cur += '\r'; i++; continue; }
        if (c === 't') { cur += '\t'; i++; continue; }
        if (c === '\\') { cur += '\\'; i++; continue; }
      }
      cur += s[i];
    }
    flush();
    return out;
  };
  const sendBtn = async (b) => {
    const a = activeSession();
    if (!a) { toast('当前没有活动会话'); return; }
    if (a.s.ended) { toast('会话已结束'); return; }
    recordCmd(b.text); // 历史命令：快捷按钮内容进入命令面板候选
    const parts = parseSendText(substituteVars(b.text, a.s.meta)); // 按当前会话设备变量替换
    if (b.enter) parts.push({ type: 'text', data: '\r' });
    for (const p of parts) {
      if (a.s.ended) return;
      if (p.type === 'pause') await new Promise((r) => setTimeout(r, p.ms));
      else writeToSession(a.id, p.data);
    }
  };
  function renderBar() {
    if (!btnWrapEl) return;
    btnWrapEl.innerHTML = '';
    if (!buttons.length) {
      const h = document.createElement('span');
      h.className = 'sh-bbar-empty';
      h.textContent = '右键或点 ＋ 新建快捷按钮（发送到当前会话）';
      btnWrapEl.appendChild(h);
      return;
    }
    buttons.forEach((b, i) => {
      const el = document.createElement('button');
      el.className = 'sh-bbtn';
      el.textContent = b.label || b.text || ('按钮 ' + (i + 1));
      el.title = (b.label ? b.label + '：' : '') + b.text + (b.enter ? ' ⏎' : '');
      el.onclick = () => sendBtn(b);
      btnWrapEl.appendChild(el);
    });
  }
  function openButtonDialog(idx) {
    const editing = idx >= 0 && idx < buttons.length;
    const b = editing ? buttons[idx] : { label: '', text: '', enter: true };
    const root = $('#modalRoot');
    const ov = document.createElement('div');
    ov.className = 'overlay';
    ov.innerHTML = `
      <div class="modal sh-dialog" role="dialog" aria-modal="true">
        <h3>${editing ? '编辑快捷按钮' : '新建快捷按钮'}</h3>
        <div class="m-sub">点击按钮把内容发送到当前会话；内容支持 \\n 回车、\\t 制表、\\p 暂停 1 秒；变量 {ip} {hostname} {port} {user} 按当前会话实际值替换。</div>
        <div class="frow"><label>按钮名称</label><input id="bbLabel" type="text" value="${escAttr(b.label)}" placeholder="例如：查看版本"/></div>
        <div class="frow"><label>发送内容</label><textarea id="bbText" style="height:80px" placeholder="例如：show version\\n">${escAttr(b.text)}</textarea></div>
        <div class="frow"><label style="display:flex;align-items:center;gap:6px"><input id="bbEnter" type="checkbox" ${b.enter ? 'checked' : ''}/> 发送后追加回车（Enter）</label></div>
        <div class="m-actions">
          <button type="button" class="tb" data-act="cancel">取消</button>
          <button type="button" class="tb primary" data-act="save">保存</button>
        </div>
      </div>`;
    root.appendChild(ov);
    ov.tabIndex = -1; ov.focus();
    const close = () => ov.remove();
    ov.addEventListener('pointerdown', (e) => { if (e.target === ov) close(); });
    ov.querySelector('[data-act=cancel]').onclick = close;
    ov.addEventListener('keydown', (e) => { if (e.key === 'Escape') { e.stopPropagation(); close(); } });
    ov.querySelector('[data-act=save]').onclick = () => {
      const label = ov.querySelector('#bbLabel').value.trim();
      const text = ov.querySelector('#bbText').value;
      if (!text.trim()) { toast('请输入发送内容'); return; }
      const item = { label: label || text.split(/\n|\r/)[0].trim().slice(0, 24), text, enter: ov.querySelector('#bbEnter').checked };
      if (editing) buttons[idx] = item; else buttons.push(item);
      saveButtons();
      renderBar();
      close();
    };
    setTimeout(() => { if (document.body.contains(ov)) ov.querySelector('#bbLabel').focus(); }, 250);
  }
  function openBarCtx(e, idx) {
    e.preventDefault();
    hideCtx();
    /** @type {any[]} */
    const items = [
      { label: '新建按钮…', act: () => openButtonDialog(-1) }
    ];
    if (idx >= 0) {
      items.push(
        { label: '编辑按钮…', act: () => openButtonDialog(idx) },
        { label: '删除按钮', act: () => { buttons.splice(idx, 1); saveButtons(); renderBar(); } }
      );
      if (buttons.length > 1) {
        items.push(
          { sep: true },
          { label: '左移', disabled: idx === 0, act: () => { const [it] = buttons.splice(idx, 1); buttons.splice(idx - 1, 0, it); saveButtons(); renderBar(); } },
          { label: '右移', disabled: idx === buttons.length - 1, act: () => { const [it] = buttons.splice(idx, 1); buttons.splice(idx + 1, 0, it); saveButtons(); renderBar(); } }
        );
      }
    } else {
      items.push({ sep: true }, { label: '清空全部按钮', disabled: !buttons.length, act: () => { buttons = []; saveButtons(); renderBar(); } });
    }
    showCtx(e.clientX, e.clientY, items);
  }

  /** 绑定按钮条容器（新增按钮、右键菜单） */
  function wire() {
    renderBar();
    if (btnAddEl) btnAddEl.onclick = () => openButtonDialog(-1);
    if (bbarEl) bbarEl.addEventListener('contextmenu', (e) => {
      const btn = e.target.closest('.sh-bbtn');
      openBarCtx(e, btn ? [...btnWrapEl.querySelectorAll('.sh-bbtn')].indexOf(btn) : -1);
    });
  }
  return { wire, renderBar, openButtonDialog, openBarCtx, getButtons: () => buttons, sendBtn, parseSendText };
};
})(window);
