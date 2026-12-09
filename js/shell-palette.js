// @ts-check
/* ============================================================
 * NetTopo shell-palette.js —— 快速命令面板（Ctrl+P）
 * 阶段 4 从 shell-ui.js 拆出：以工厂形式注入会话、发送与提示能力。
 * ============================================================ */
'use strict';
(function (global) {
'use strict';
global.TopoShellPalette = (ctx) => {
  const { $, getButtons, sendBtn, loadBookmarks, connectBookmark, getCmdHistory, substituteVars,
    parseSendText, sleepMs, activeSession, writeToSession, toast, escAttr } = ctx;
  const { fuzzyScore } = TopoShellPure;
  const palEl = $('#shPal'), palInputEl = $('#shPalInput'), palListEl = $('#shPalList');
  let palItems = [], palSel = 0;
  /** 发送原始文本到当前会话（面板「命令」项执行入口，与快捷按钮同通道） */
  const sendTextToActive = async (text) => {
    const a = activeSession();
    if (!a) { toast('当前没有活动会话'); return; }
    if (a.s.ended) { toast('会话已结束'); return; }
    const parts = parseSendText(substituteVars(text, a.s.meta));
    parts.push({ type: 'text', data: '\r' });
    for (const p of parts) {
      if (a.s.ended) return;
      if (p.type === 'pause') await sleepMs(p.ms);
      else writeToSession(a.id, p.data);
    }
  };
  const buildPaletteItems = () => {
    /** @type {any[]} */
    const btns = getButtons().map(b => ({ cat: '按钮', label: b.label || String(b.text).split(/\r?\n/)[0].slice(0, 32), sub: b.text, act: () => sendBtn(b) }));
    const bms = loadBookmarks().map(b => ({ cat: '书签', label: b.name || (b.host + ':' + b.port), sub: b.protocol.toUpperCase() + ' ' + b.host + ':' + b.port + ' · ' + b.username + (b.encoding === 'gbk' ? ' · GBK' : ''), act: () => connectBookmark(b) }));
    const cmds = getCmdHistory().slice(0, 20).map(h => ({ cat: '命令', label: h.text, sub: '已用 ' + h.n + ' 次', act: () => sendTextToActive(h.text) }));
    return btns.concat(bms, cmds);
  };
  const renderPalList = () => {
    if (!palListEl) return;
    if (!palItems.length) {
      palListEl.innerHTML = '<div class="sh-pal-empty">无匹配项：输入关键字搜索快捷按钮 / 书签 / 历史命令</div>';
      return;
    }
    palSel = Math.max(0, Math.min(palSel, palItems.length - 1));
    palListEl.innerHTML = palItems.map((it, i) => `
      <div class="sh-pal-item${i === palSel ? ' sel' : ''}" data-i="${i}">
        <span class="sh-pal-cat c-${it.cat === '按钮' ? 'btn' : it.cat === '书签' ? 'bm' : 'cmd'}">${it.cat}</span>
        <span class="sh-pal-label">${escAttr(it.label)}</span>
        <span class="sh-pal-sub">${escAttr(it.sub || '')}</span>
      </div>`).join('');
    const sel = palListEl.querySelector('.sel');
    if (sel) sel.scrollIntoView({ block: 'nearest' });
    palListEl.querySelectorAll('.sh-pal-item').forEach(el => {
      el.onclick = () => { palSel = parseInt(el.dataset.i, 10) || 0; executePal(); };
      el.onpointerenter = () => { palSel = parseInt(el.dataset.i, 10) || 0; palListEl.querySelectorAll('.sh-pal-item.sel').forEach(x => x.classList.remove('sel')); el.classList.add('sel'); };
    });
  };
  const renderPal = () => {
    const all = buildPaletteItems();
    const q = palInputEl ? palInputEl.value.trim() : '';
    if (!q) { palItems = all.slice(0, 30); }
    else {
      palItems = all.map(it => {
        const s1 = fuzzyScore(q, it.label), s2 = fuzzyScore(q, it.sub || '');
        const sc = (s1 != null ? s1 : (s2 != null ? s2 - 40 : null));
        return { it, sc };
      }).filter(x => x.sc != null).sort((a, b) => b.sc - a.sc).slice(0, 30).map(x => x.it);
    }
    palSel = 0;
    renderPalList();
  };
  const openPal = () => {
    if (!palEl) return;
    palEl.classList.remove('hidden');
    if (palInputEl) { palInputEl.value = ''; renderPal(); setTimeout(() => { if (palInputEl) palInputEl.focus(); }, 30); }
  };
  const closePal = () => {
    if (!palEl) return;
    palEl.classList.add('hidden');
    const a = activeSession();
    if (a && a.s.term) { try { a.s.term.focus(); } catch (e) { /* ignore */ } }
  };
  const executePal = () => {
    const it = palItems[palSel];
    closePal();
    if (it && it.act) setTimeout(() => { it.act(); }, 60);
  };
  function wirePalette() {
    if (!palEl) return;
    palEl.addEventListener('pointerdown', (e) => { if (e.target === palEl) closePal(); });
    if (palInputEl) {
      palInputEl.addEventListener('input', renderPal);
      palInputEl.addEventListener('keydown', (e) => {
        if (e.key === 'ArrowDown') { e.preventDefault(); palSel = Math.min(palSel + 1, palItems.length - 1); renderPalList(); }
        else if (e.key === 'ArrowUp') { e.preventDefault(); palSel = Math.max(palSel - 1, 0); renderPalList(); }
        else if (e.key === 'Enter') { e.preventDefault(); executePal(); }
        else if (e.key === 'Escape') { e.stopPropagation(); closePal(); }
      });
    }
  }
  /** 显隐切换（快捷键入口） */
  function toggle() { if (palEl && !palEl.classList.contains('hidden')) closePal(); else openPal(); }
  return { wire: wirePalette, open: openPal, close: closePal, toggle };
};
})(window);
