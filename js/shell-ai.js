// @ts-check
/* ============================================================
 * NetTopo shell-ai.js —— Web Shell 的 AI 命令助手（自然语言 → 命令 → 按权限模式执行）
 * 阶段 4 从 shell-ui.js 拆出：以工厂形式注入外层会话与工具。
 * ============================================================ */
'use strict';
(function (global) {
'use strict';
/** @param {any} ctx 外层依赖（$、sessions、activeSession、writeToSession、readTermLines、recordCmd、refitActive、toast、isDestructiveCmd） */
global.TopoShellAi = (ctx) => {
  const { $, sessions, activeSession, writeToSession, readTermLines, recordCmd, refitActive, toast, isDestructiveCmd } = ctx;

  const AI_MODE_KEY = 'topoShellAiMode';
  const AI_MODES = ['confirm', 'fill', 'auto'];
  const AI_DEV_KEY = 'topoShellAiDev';
  const AI_KIND_KEY = 'topoShellAiKind';
  const AI_KINDS = ['cmd', 'config'];
  const aiBtnEl = $('#shAiBtn'), aiEl = $('#shAi'), aiModeEl = $('#shAiMode'),
        aiDevEl = $('#shAiDev'), aiKindEl = $('#shAiKind'), aiInputEl = $('#shAiInput'), aiCtxEl = $('#shAiCtx'),
        aiSendEl = $('#shAiSend'), aiResultEl = $('#shAiResult');
  let aiMode = (() => {
    try { const v = localStorage.getItem(AI_MODE_KEY); return AI_MODES.indexOf(v) >= 0 ? v : 'confirm'; }
    catch (e) { return 'confirm'; }
  })();
  if (aiModeEl) aiModeEl.value = aiMode;
  if (aiDevEl) {
    // 设备类型下拉：注入提示词生成对应 CLI 语法的命令；记忆上次选择（非法值回落自动识别）
    let dev = 'auto';
    try { dev = localStorage.getItem(AI_DEV_KEY) || 'auto'; } catch (e) { /* ignore */ }
    // 不能把持久化值直接拼进选择器：值含引号/\] 会抛 DOMException，而这里位于 IIFE 顶层，
    // 异常会中断其后全部初始化（书签/SFTP/命令面板/快捷键）。改按 option 值白名单比对。
    if (!Array.prototype.some.call(aiDevEl.options, (o) => o.value === dev)) dev = 'auto';
    aiDevEl.value = dev;
  }
  if (aiKindEl) {
    // 生成类型：逐条命令 / 配置段（完整配置变更序列）；记忆上次选择
    let kind = 'cmd';
    try { kind = localStorage.getItem(AI_KIND_KEY) || 'cmd'; } catch (e) { /* ignore */ }
    if (AI_KINDS.indexOf(kind) < 0) kind = 'cmd';
    aiKindEl.value = kind;
  }
  let aiBusy = false;   // 命令生成进行中（窗口级单飞，防竞态下发）
  let aiRunSeq = 0;     // 生成轮次：取消/重发后忽略过期响应
  const setAiMode = (m) => {
    if (AI_MODES.indexOf(m) < 0) m = 'confirm';
    aiMode = m;
    try { localStorage.setItem(AI_MODE_KEY, m); } catch (e) { /* ignore */ }
    if (aiModeEl) aiModeEl.value = m;
  };
  const setAiBar = (on) => {
    if (aiBtnEl) aiBtnEl.classList.toggle('on', on);
    if (aiEl) aiEl.classList.toggle('hidden', !on);
    if (!on) hideAiResult();
    if (on && aiInputEl) aiInputEl.focus();
    refitActive();
  };
  const hideAiResult = () => {
    if (!aiResultEl || aiResultEl.classList.contains('hidden')) return;
    aiResultEl.classList.add('hidden');
    aiResultEl.innerHTML = '';
    refitActive();
  };
  /** 结果条渲染：notes 为 {text, err} 段落；cmds 为命令 chips（点击复制）；acts 为 {label, primary, act} 按钮 */
  const showAiResult = (notes, cmds, acts) => {
    if (!aiResultEl) return;
    aiResultEl.innerHTML = '';
    const noteEl = document.createElement('div');
    noteEl.className = 'sh-ai-note';
    for (const n of (notes || [])) {
      const seg = document.createElement('div');
      if (n.err) seg.classList.add('err');
      seg.textContent = n.text;
      noteEl.appendChild(seg);
    }
    aiResultEl.appendChild(noteEl);
    if (cmds && cmds.length) {
      const wrap = document.createElement('div');
      wrap.className = 'sh-ai-cmds';
      for (const c of cmds) {
        const b = document.createElement('button');
        b.type = 'button';
        b.className = 'sh-ai-cmd' + (c.done ? ' done' : '') + (c.err ? ' err' : '');
        b.title = '点击复制：' + c.text;
        b.textContent = c.text;
        b.onclick = () => { try { window.topoShell.copyText(c.text); toast('命令已复制'); } catch (e) { /* ignore */ } };
        wrap.appendChild(b);
      }
      aiResultEl.appendChild(wrap);
    }
    if (acts && acts.length) {
      const bar = document.createElement('div');
      bar.className = 'sh-ai-acts';
      for (const a of acts) {
        const b = document.createElement('button');
        b.type = 'button';
        b.className = 'sh-ai-act' + (a.primary ? ' primary' : '');
        b.textContent = a.label;
        b.onclick = () => { hideAiResult(); a.act && a.act(); };
        bar.appendChild(b);
      }
      aiResultEl.appendChild(bar);
    }
    aiResultEl.classList.remove('hidden');
    refitActive(); // 结果条占高后终端底部行会被裁（.sh-terms overflow:hidden），重算 fit
  };
  /** 逐条下发命令到指定会话：每条追加回车，间隔 400ms 给设备处理时间；中途断开即中止 */
  const sendCommandsToSession = async (sid, cmds) => {
    let sent = 0;
    for (const c of cmds) {
      const s = sessions.get(sid);
      if (!s || s.ended) { toast('会话已断开，剩余命令未下发'); break; }
      writeToSession(sid, c + '\r');
      recordCmd(c); // 历史命令：AI 生成并实际下发的命令进入命令面板候选
      sent++;
      if (sent < cmds.length) await new Promise((r) => setTimeout(r, 400));
    }
    return sent;
  };
  const tabName = (sid) => {
    const s = sessions.get(sid);
    const tt = s && (s.tabEl.querySelector('.tt') || {});
    return (tt.textContent || sid);
  };
  const sendAi = async () => {
    if (aiBusy) { toast('AI 正在生成命令，请等待完成或先停止'); return; }
    if (!window.topoAI || !window.topoAI.shellChat) { toast('AI 助手需要桌面版（Electron）环境'); return; }
    const a = activeSession();
    if (!a) { toast('请先连接并选中一个终端标签'); return; }
    if (a.s.ended) { toast('当前会话已断开，请先重新连接'); return; }
    const req = aiInputEl ? aiInputEl.value.trim() : '';
    if (!req) { toast('请先输入需求描述'); return; }
    const sid = a.id;
    const target = tabName(sid);
    aiBusy = true;
    const seq = ++aiRunSeq;
    if (aiSendEl) { aiSendEl.disabled = true; aiSendEl.textContent = '生成中…'; }
    // busy 结果条：带「停止」按钮（取消主进程进行中的生成请求）
    showAiResult([{ text: 'AI 正在生成命令（目标：' + target + '）…' }], [], [
      { label: '停止', act: () => { try { window.topoAI.cancel(); } catch (e) { /* ignore */ } } }
    ]);
    const ctx = (aiCtxEl && aiCtxEl.checked && a.s.term) ? readTermLines(a.s, 60).join('\n') : '';
    const deviceType = aiDevEl ? aiDevEl.value : 'auto';
    const kind = aiKindEl ? aiKindEl.value : 'cmd';
    let r;
    try { r = await window.topoAI.shellChat({ requirement: req, termContext: ctx, deviceType, kind }); }
    catch (err) { r = { ok: false, error: String((err && err.message) || err) }; }
    if (seq !== aiRunSeq) return; // 已被新一轮生成作废
    aiBusy = false;
    if (aiSendEl) { aiSendEl.disabled = false; aiSendEl.textContent = '生成'; }
    if (r && r.refused) {
      // 拒绝语义先于 !ok 判断：主进程对拒绝返回 ok:false + refused 标记
      showAiResult([{ text: 'AI 拒绝生成：' + (r.reason || '该需求无法安全执行'), err: true }], [], [
        { label: '关闭', act: () => {} }
      ]);
      return;
    }
    if (!r || !r.ok) {
      const cancelled = r && r.cancelled;
      const msg = (r && r.error) || '未知错误';
      showAiResult([{ text: cancelled ? '已取消生成' : '生成失败：' + msg, err: !cancelled }], [], [
        { label: '关闭', act: () => {} }
      ]);
      return;
    }
    const cmds = (r.commands || []).map((c) => ({ text: c }));
    if (!cmds.length) {
      showAiResult([{ text: '未能从回复中提取命令', err: true }], [], [{ label: '关闭', act: () => {} }]);
      return;
    }
    // auto 模式的双重闸门：终端上下文（横幅/MOTD/回显）设备可控，可经提示注入诱导 LLM 生成
    // 删配置/清盘/开后门类命令，直接执行无回旋余地。第一道是渲染层启发式词表；第二道是主进程
    // 权威闸门（shell:cmd-gate，与配置变更下发同一套 forbiddenHit/warnHit/selfLockHit）——渲染层
    // 词表被绕过/过用时仍兜得住。命中禁止清单整批拒发；命中告警/自断管理类降级人工确认
    if (aiMode === 'auto') {
      let gate = null;
      try { gate = (window.topoShell && window.topoShell.cmdGate) ? await window.topoShell.cmdGate(cmds.map((c) => c.text)) : null; } catch (e) { gate = null; }
      const gl = (gate && gate.ok && Array.isArray(gate.lines)) ? gate.lines : [];
      const byText = new Map(gl.map((g) => [g.text, g]));
      const hitForbidden = gl.filter((g) => g.forbidden);
      const hitWarn = gl.filter((g) => !g.forbidden && (g.warn || g.selfLock || g.aiConfirm));
      const heuristicHit = cmds.some((c) => isDestructiveCmd(c.text));
      if (hitForbidden.length) {
        const reasons = [];
        for (const g of hitForbidden) { if (reasons.indexOf(g.forbidden) < 0) reasons.push(g.forbidden); }
        showAiResult(
          [{ text: '主进程闸门拦截：' + hitForbidden.length + ' 条命令命中禁止下发清单（' + reasons.join('；') + '），整批不予执行：', err: true }],
          cmds.map((c) => { const g = byText.get(c.text); return (g && g.forbidden) ? Object.assign({}, c, { err: true }) : c; }),
          [
            { label: '复制全部（自行斟酌）', act: () => { try { window.topoShell.copyText(cmds.map((c) => c.text).join('\n')); toast('命令已复制'); } catch (e) { /* ignore */ } } },
            { label: '放弃', act: () => {} }
          ]
        );
        return;
      }
      if (hitWarn.length || heuristicHit) {
        const wr = [];
        for (const g of hitWarn) { const r = g.warn || g.aiConfirm || '可能关闭本机管理通道'; if (wr.indexOf(r) < 0) wr.push(r); }
        showAiResult(
          [{ text: '检测到需人工确认的命令（共 ' + cmds.length + ' 条，目标：' + target + (wr.length ? '；原因：' + wr.slice(0, 3).join('；') : '') + '），已从「直接执行」降级为人工确认：', err: true }],
          cmds,
          [
            { label: '执行全部', act: async () => {
                const n = await sendCommandsToSession(sid, cmds.map((c) => c.text));
                toast('已下发 ' + n + '/' + cmds.length + ' 条命令到「' + target + '」');
              } },
            { label: '复制全部', act: () => { try { window.topoShell.copyText(cmds.map((c) => c.text).join('\n')); toast('命令已复制'); } catch (e) { /* ignore */ } } },
            { label: '放弃', act: () => {} }
          ]
        );
        return;
      }
      const n = await sendCommandsToSession(sid, cmds.map((c) => c.text));
      showAiResult([{ text: '已直接下发 ' + n + '/' + cmds.length + ' 条命令到「' + target + '」（模式：直接执行）' }], cmds, [{ label: '关闭', act: () => {} }]);
      return;
    }
    if (aiMode === 'fill') {
      // 仅填入：只把第一条粘贴进终端（不回车）；其余命令点击复制，避免多行粘贴直接触发执行
      const s = sessions.get(sid);
      if (!s || s.ended) { toast('会话已断开'); return; }
      try { s.term.paste(cmds[0].text); } catch (e) { /* ignore */ }
      cmds[0].done = true;
      const notes = [{ text: '已把第 1 条命令填入「' + target + '」终端（未回车，检查后手动执行）' }];
      if (cmds.length > 1) notes.push({ text: '其余 ' + (cmds.length - 1) + ' 条点击复制后手动执行（多行粘贴会逐行回车，故不直接填入）：' });
      showAiResult(notes, cmds, [{ label: '复制全部', act: () => { try { window.topoShell.copyText(cmds.map((c) => c.text).join('\n')); toast('命令已复制'); } catch (e) { /* ignore */ } } }]);
      return;
    }
    // confirm（默认）：展示命令人工确认
    showAiResult(
      [{ text: 'AI 生成了 ' + cmds.length + ' 条命令（目标：' + target + '），请确认后执行：' }],
      cmds,
      [
        { label: '执行全部', primary: true, act: async () => {
            const n = await sendCommandsToSession(sid, cmds.map((c) => c.text));
            toast('已下发 ' + n + '/' + cmds.length + ' 条命令到「' + target + '」');
          } },
        { label: '复制全部', act: () => { try { window.topoShell.copyText(cmds.map((c) => c.text).join('\n')); toast('命令已复制'); } catch (e) { /* ignore */ } } },
        { label: '放弃', act: () => {} }
      ]
    );
  };

  /** 绑定 AI 工具条相关控件（由 shell-ui 的 init 调用） */
  function wireAi() {
    if (aiBtnEl) aiBtnEl.onclick = () => setAiBar(aiEl.classList.contains('hidden'));
    if (aiModeEl) aiModeEl.addEventListener('change', () => setAiMode(aiModeEl.value));
    if (aiDevEl) aiDevEl.addEventListener('change', () => { try { localStorage.setItem(AI_DEV_KEY, aiDevEl.value); } catch (e) { /* ignore */ } });
    if (aiKindEl) aiKindEl.addEventListener('change', () => { try { localStorage.setItem(AI_KIND_KEY, aiKindEl.value); } catch (e) { /* ignore */ } });
    if (aiSendEl) aiSendEl.onclick = sendAi;
    if (aiInputEl) aiInputEl.addEventListener('keydown', (e) => {
      if (e.key === 'Enter') { e.preventDefault(); sendAi(); }
    });
  }

  return { wire: wireAi };
};
})(typeof globalThis !== 'undefined' ? globalThis : this);
