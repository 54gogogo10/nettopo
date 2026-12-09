// @ts-check
/* ============================================================
 * NetTopo shell-cast.js —— 多标签命令广播（SecureCRT Chat Window 模式）
 * 阶段 4 从 shell-ui.js 拆出：以工厂形式注入会话、发送与提示能力。
 * ============================================================ */
'use strict';
(function (global) {
'use strict';
global.TopoShellCast = (ctx) => {
  const { $, sessions, toast, writeToSession, activeSession, substituteVars, parseSendText, sleepMs, recordCmd, tabsEl, escAttr } = ctx;
  const { diffSessionOutputs } = TopoShellPure;
  /* ---- 多标签命令广播（SecureCRT Chat Window 模式）：勾选标签，一条命令同时下发 ---- */
  const castBtnEl = $('#shCastBtn'), castEl = $('#shCast'), castInputEl = $('#shCastInput'),
        castSendEl = $('#shCastSend'), castCountEl = $('#shCastCount'), castEnterEl = $('#shCastEnter'),
        castDiffEl = $('#shCastDiff');
  let castMode = false;
  const castSel = new Set(); // 参与群发的 sid（结束的会话自动移出）
  const refreshCastCount = () => {
    if (!castCountEl) return;
    const live = liveCount();
    let n = 0;
    for (const id of castSel) { const s = sessions.get(id); if (s && !s.ended) n++; }
    castCountEl.textContent = '已选 ' + n + ' / ' + live;
    for (const [id, s] of sessions) {
      if (s.castEl) s.castEl.classList.toggle('on', castSel.has(id) && !s.ended);
    }
  };
  const liveCount = () => { let n = 0; for (const [, s] of sessions) if (!s.ended) n++; return n; };
  /** 底部条展开/收起改变终端可用高度：主动重算 fit，防 xterm 画布溢出压住条（群发条/AI 条/AI 结果条共用） */
  const refitActive = () => {
    const a = activeSession();
    if (!a) return;
    requestAnimationFrame(() => {
      try { a.s.fit.fit(); } catch (e) { /* ignore */ }
      try { window.topoShell.resize(a.id, a.s.term.cols, a.s.term.rows); } catch (e) { /* ignore */ }
    });
  };
  const setCastMode = (on) => {
    castMode = on;
    if (castBtnEl) castBtnEl.classList.toggle('on', on);
    if (castEl) castEl.classList.toggle('hidden', !on);
    if (tabsEl) tabsEl.classList.toggle('cast-on', on);
    if (on) {
      if (![...castSel].some((id) => { const s = sessions.get(id); return s && !s.ended; })) {
        for (const [id, s] of sessions) if (!s.ended) castSel.add(id);
      }
      refreshCastCount();
      if (castInputEl) castInputEl.focus();
    }
    // 群发条是 in-flow 子元素，显隐直接改变终端可用高度：与 setAiBar 同口径重算 fit，否则底部行被裁
    refitActive();
  };
  const toggleCastSel = (sid) => {
    const s = sessions.get(sid);
    if (!s || s.ended) { toast('该会话已结束，不能参与群发'); return; }
    if (castSel.has(sid)) castSel.delete(sid); else castSel.add(sid);
    refreshCastCount();
  };
  /** 变量替换：{ip}/{hostname}/{port}/{user}/{protocol} 按会话元数据替换（hostname 缺省回落 ip）。
   *  群发按各标签实际值替换；快捷按钮按当前会话替换。 */
  const sendCast = () => {
    const targets = [...castSel].filter((id) => { const s = sessions.get(id); return s && !s.ended; });
    if (!targets.length) { toast('请先勾选要群发的标签'); return; }
    const text = castInputEl ? castInputEl.value : '';
    if (!text.trim()) { toast('请输入要群发的内容'); return; }
    recordCmd(text); // 历史命令：群发内容进入命令面板候选
    for (const id of targets) {
      (async () => {
        const s = sessions.get(id);
        const parts = parseSendText(substituteVars(text, s && s.meta)); // 按各标签设备变量替换
        if (castEnterEl && castEnterEl.checked) parts.push({ type: 'text', data: '\r' });
        for (const p of parts) {
          const s2 = sessions.get(id);
          if (!s2 || s2.ended) return;
          if (p.type === 'pause') await new Promise((r) => setTimeout(r, p.ms));
          else writeToSession(id, p.data);
        }
      })();
    }
    toast('已群发到 ' + targets.length + ' 个标签');
  };
  /* ---- 群发结果对比：汇总勾选标签的终端缓冲区，共有行之外标记差异 ---- */
  const readTermLines = (s, maxLines) => {
    try {
      const buf = s.term.buffer.active;
      const total = buf.length;
      const lines = [];
      for (let i = Math.max(0, total - maxLines); i < total; i++) {
        const ln = buf.getLine(i);
        if (ln) lines.push(ln.translateToString(true));
      }
      while (lines.length && !lines[lines.length - 1]) lines.pop();
      return lines;
    } catch (e) { return []; }
  };
  const openCastDiff = () => {
    const targets = [...castSel].filter((id) => { const s = sessions.get(id); return s && !s.ended; });
    if (targets.length < 2) { toast('请先勾选至少两个要对比的标签'); return; }
    const outputs = targets.map((id) => {
      const s = sessions.get(id);
      return { name: (s.tabEl.querySelector('.tt') || {}).textContent || id, lines: readTermLines(s, 200) };
    });
    const d = diffSessionOutputs(outputs);
    const root = $('#modalRoot');
    const ov = document.createElement('div');
    ov.className = 'overlay';
    ov.innerHTML = `
      <div class="modal sh-dialog cast-diff-dialog" role="dialog" aria-modal="true" style="width:92vw;max-width:1400px;height:84vh;display:flex;flex-direction:column">
        <h3>群发结果对比</h3>
        <div class="m-sub">${d.names.length} 个标签的终端输出（各取最近 200 行）；<span class="cd-hl">高亮行</span>为未在全部标签中同时出现的差异行。</div>
        <div class="cd-grid">${d.perOut.map((out, i) => `
          <div class="cd-col">
            <div class="cd-name">${escAttr(d.names[i])}</div>
            <pre class="cd-body">${out.map(l => l.diff && l.text ? `<span class="cd-hl">${escAttr(l.text)}</span>` : escAttr(l.text)).join('\n')}</pre>
          </div>`).join('')}
        </div>
        <div class="m-actions"><button type="button" class="tb primary" data-act="close">关闭</button></div>
      </div>`;
    root.appendChild(ov);
    ov.tabIndex = -1; ov.focus();
    const close = () => ov.remove();
    ov.addEventListener('pointerdown', (e) => { if (e.target === ov) close(); });
    ov.querySelector('[data-act=close]').onclick = close;
    ov.addEventListener('keydown', (e) => { if (e.key === 'Escape') { e.stopPropagation(); close(); } });
  };

  /** 绑定群发工具栏（进入/退出群发、发送、结果对比） */
  function wire() {
    if (castBtnEl) castBtnEl.onclick = () => setCastMode(!castMode);
    if (castSendEl) castSendEl.onclick = sendCast;
    if (castDiffEl) castDiffEl.onclick = openCastDiff;
    if (castInputEl) castInputEl.addEventListener('keydown', (e) => {
      if (e.key === 'Enter') { e.preventDefault(); sendCast(); }
    });
  }
  return { wire, setCastMode, isCastMode: () => castMode, onTabAdded: (sid) => { if (castMode) castSel.add(sid); refreshCastCount(); },
    onTabToggle: toggleCastSel, removeSid: (sid) => { castSel.delete(sid); refreshCastCount(); },
    refreshCastCount, sendCast, openCastDiff, readTermLines, refitActive };
};
})(window);
