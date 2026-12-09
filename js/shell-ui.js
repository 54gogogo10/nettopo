// @ts-check
/* NetTopo Web Shell 窗口 —— 多标签 SSH/Telnet 终端管理
 * 阶段 4 拆分：纯函数见 js/shell-pure.js；SFTP 面板见 js/shell-sftp.js；AI 助手见 js/shell-ai.js。
 */
'use strict';
(function () {
  if (typeof module !== 'undefined' && module.exports) return; // Node 测试请直接 require js/shell-pure.js
  const { diffSessionOutputs, parseRecording, sanitizeBookmark, bookmarkKey, parseBookmarkList, fuzzyScore, mergeCmdHistory, upsertRestoreEntry, isDestructiveCmd, DESTRUCTIVE_CMD_RE } = TopoShellPure;
  if (!window.topoShell) {
    // 浏览器直接打开本页：给出明确提示（否则空状态不显示、按钮无响应，整页死白）
    const e = document.getElementById('shEmpty');
    if (e) {
      e.classList.remove('hidden');
      const p = e.querySelector('p'), s = e.querySelector('small'), b = e.querySelector('#shEmptyNew');
      if (p) p.textContent = 'Web Shell 需要桌面版';
      if (s) s.textContent = '请在 Electron 桌面版中从拓扑右键设备打开 Web Shell；浏览器直接打开本页无法建立 SSH/Telnet 连接。';
      if (b) b.style.display = 'none';
    }
    return;
  }
  const $ = (s, r) => (r || document).querySelector(s);
  // 主题跟随主窗口（同一 file:// 源共享 localStorage）：否则主窗切暗色后本页仍固定浅色
  const applyThemeFromStore = () => {
    try { document.documentElement.setAttribute('data-theme', localStorage.getItem('nettopo.theme') === 'dark' ? 'dark' : 'light'); } catch (e) { /* ignore */ }
  };
  applyThemeFromStore();
  try { window.addEventListener('storage', (e) => { if (!e || e.key === 'nettopo.theme') applyThemeFromStore(); }); } catch (e) { /* ignore */ }
  const escAttr = (s) => String(s == null ? '' : s)
    .replace(/&/g, '&amp;').replace(/"/g, '&quot;').replace(/'/g, '&#39;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
  // 终端横幅文本净化：标题/host/原因可源自恶意 CSV/工程或设备错误消息，字面 ESC(0x1b) 会被
  // xterm 解释为 ANSI 序列（改色/改标题/伪造横幅文案）——插值内容剔除转义与控制符
  const bannerText = (s) => String(s == null ? '' : s).replace(/\x1b/g, '*').replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g, ' ');
  const tabsEl = $('#shTabs'), termsEl = $('#shTerms'), emptyEl = $('#shEmpty');
  const ctxEl = $('#shCtx'), fontValEl = $('#shFontVal');
  const sessions = new Map(); // sid -> { tabEl, wrapEl, term, fit, dotEl, ended, buf }

  /** @type {any} SFTP 面板 API（js/shell-sftp.js 在下方注入；init 前完成装配） */
  let sftpApi = null;

  /** @type {any} 录像/回放 API（js/shell-replay.js 在下方注入） */
  let recApi = null;
  /** @type {any} 连接对话框 API（js/shell-connect.js 在下方注入） */
  let connectApi = null;
  /** @type {any} 快捷按钮条（js/shell-buttons.js） */
  let buttonsApi = null;
  /** @type {any} 多标签命令广播（js/shell-cast.js） */
  let castApi = null;
  /** @type {any} 快速命令面板（js/shell-palette.js） */
  let paletteApi = null;
  /** @type {any} 连接书签/指纹/恢复（js/shell-bookmarks.js） */
  let bookmarksApi = null;

  /** 统一的「向会话写入」出口：串口 Console 会话没有主进程管道（sendData 会被静默丢弃），
   *  必须走渲染层本地的 rec.serialWrite。群发/快捷按钮/命令面板/AI 下发全部经此函数，
   *  避免某些入口"看起来发了、设备实际没收到"。 */
  function writeToSession(id, data) {
    const rec = sessions.get(id);
    if (!rec || rec.ended) return false;
    if (rec.meta && rec.meta.protocol === 'serial' && rec.serialWrite) {
      try { rec.serialWrite(data); return true; } catch (e) { return false; }
    }
    try { window.topoShell.sendData(id, data); return true; } catch (e) { return false; }
  }

  /* ---- 终端字号（本地记忆，9~28px） ---- */
  const FONT_KEY = 'topoShellFontSize';
  let fontSize = (() => {
    try { const v = parseInt(localStorage.getItem(FONT_KEY), 10); return Number.isFinite(v) ? Math.max(9, Math.min(28, v)) : 13; }
    catch (e) { return 13; }
  })();
  const setFontSize = (delta) => {
    fontSize = Math.max(9, Math.min(28, fontSize + delta));
    try { localStorage.setItem(FONT_KEY, String(fontSize)); } catch (e) { /* ignore */ }
    if (fontValEl) fontValEl.textContent = fontSize;
    for (const s of sessions.values()) {
      try { s.term.options.fontSize = fontSize; } catch (e) { /* ignore */ }
    }
    const a = activeSession();
    if (a) {
      try { a.s.fit.fit(); } catch (e) { /* ignore */ }
      window.topoShell.resize(a.id, a.s.term.cols, a.s.term.rows);
    }
  };
  const activeSession = () => {
    for (const [id, s] of sessions) if (s.wrapEl.classList.contains('active')) return { id, s };
    return null;
  };

  /* ---- 右侧工具栏收起 / 展开（本地记忆；宽度变化后活动终端需重新排版并上报尺寸） ---- */
  const SIDE_KEY = 'topoShellSideOff';
  const applySideOff = (off, remember) => {
    document.body.classList.toggle('sh-side-off', !!off);
    const toggleEl = $('#shSideToggle');
    if (toggleEl) {
      toggleEl.textContent = off ? '«' : '»';
      toggleEl.title = off ? '展开工具栏' : '收起工具栏';
    }
    if (remember) { try { localStorage.setItem(SIDE_KEY, off ? '1' : '0'); } catch (e) { /* ignore */ } }
    const a = activeSession();
    if (a) {
      try { a.s.fit.fit(); } catch (e) { /* ignore */ }
      window.topoShell.resize(a.id, a.s.term.cols, a.s.term.rows);
    }
  };

  function applyStatus(s, info) {
    const state = info && info.state;
    s.dotEl.className = 'dot' + (state === 'error' ? ' err' : state === 'connected' ? ' ok' : '');
    s.tabEl.title = (info && info.text) || s.tabEl.title;
    // info 类状态（如 SSH 主机密钥指纹）写入终端，便于人工核对
    if (state === 'info' && info.text && s.term && !s._fpShown) {
      s._fpShown = true;
      s.term.write('\r\n\x1b[90m' + bannerText(info.text) + '\x1b[0m\r\n');
    }
    // 首次连接：弹出指纹确认（TOFU），用户确认后由主进程放行握手
    if (state === 'fingerprint' && info.host) showFingerprintConfirm(info, sid0(s));
    // 会话在确认框还开着时已失败（握手超时/连接中断）：关掉该会话的确认框，避免用户对着一个已死会话点「信任」。
    // 连接错误事件本身不带 host，必须用会话 meta 的 host:port/sid 归属判断——否则任一会话报错
    // 都会误关另一台正在等待确认的主机（它的 trustFingerprint 永远不会被调用，只能等握手超时）。
    if (state === 'error') {
      const m = $('#fpModal');
      const host = String((s.meta && s.meta.host) || info.host || '');
      const modalSid = m ? String(m.dataset.sid || '') : '';
      const sameSession = !!m && (modalSid && sid0(s) ? modalSid === String(sid0(s)) : (!host || m.dataset.host === host));
      if (sameSession) {
        const next = fpQueue.shift();
        m.remove();
        if (next) showFingerprintConfirm(next);
      }
    }
  }
  // 并发首连（对多台新设备同时发起连接）时，第二个指纹事件到达时确认框还在——直接丢弃会让
  // 该会话在主进程侧永远等不到 trustFingerprint，直到 12s 握手超时失败。排队依次展示。
  const fpQueue = [];
  function showFingerprintConfirm(info, sid) {
    if (sid) info.__sid = sid; // 排队后仍能记住归属会话（错误事件关闭确认框时用）
    if ($('#fpModal')) { fpQueue.push(info); return; } // 已有确认框：排队，关闭后依次展示
    const root = $('#modalRoot');
    const ov = document.createElement('div');
    ov.id = 'fpModal';
    ov.className = 'overlay';
    ov.dataset.host = String(info.host || '');
    ov.dataset.sid = String(info.__sid || '');
    ov.innerHTML = `
      <div class="modal sh-dialog" role="dialog" aria-modal="true">
        <h3>首次连接 · 确认主机指纹</h3>
        <div class="m-sub">首次连接 ${escAttr(info.host || '')}，请核对 SSH 主机密钥指纹（可用 <b>ssh-keygen -l -E sha256</b> 比对）：</div>
        <div class="frow"><code style="font:12px/1.7 Consolas,monospace;color:var(--text);background:var(--panel2);padding:6px 10px;border-radius:8px;word-break:break-all">${escAttr(info.fp || '')}</code></div>
        <div class="m-sub" style="color:var(--muted)">确认无误后信任并连接；若与已知指纹不一致，可能遭遇中间人攻击，请取消。</div>
        <div class="m-actions">
          <button type="button" class="tb" data-act="cancel">取消</button>
          <button type="button" class="tb primary" data-act="trust">信任并连接</button>
        </div>
      </div>`;
    root.appendChild(ov);
    ov.tabIndex = -1; ov.focus();
    const close = () => ov.remove();
    ov.addEventListener('pointerdown', (e) => { if (e.target === ov) { decide(false); } });
    ov.addEventListener('keydown', (e) => { if (e.key === 'Escape') { e.stopPropagation(); decide(false); } });
    ov.querySelector('[data-act=cancel]').onclick = () => decide(false);
    ov.querySelector('[data-act=trust]').onclick = () => decide(true);
    function decide(trust) {
      if (trust) { try { localStorage.setItem(bookmarksApi.fpKeyOf(info.host, info.port), info.fp); } catch (e) { /* ignore */ } }
      // 按端口放行：主进程待确认队列以 host:port 为键，同主机其它端口的排队握手保持等待各自确认
      window.topoShell.trustFingerprint(info.host, trust, info.port);
      close();
      // 同主机同端口的排队确认一并出队（键口径与 localStorage 记忆一致）；其它端口的排队
      // 事件保留，等各自的确认框依次展示
      for (let i = fpQueue.length - 1; i >= 0; i--) {
        if (bookmarksApi.fpKeyOf(fpQueue[i].host, fpQueue[i].port) === bookmarksApi.fpKeyOf(info.host, info.port)) fpQueue.splice(i, 1);
      }
      if (fpQueue.length) { const next = fpQueue.shift(); showFingerprintConfirm(next, next.__sid); }
    }
  }
  function applyEnd(s, reason) {
    s.ended = true;
    s.dotEl.className = 'dot err';
    s.tabEl.title = reason || '连接已关闭';
    if (s.term) s.term.write('\r\n\x1b[33m[会话已结束] ' + bannerText(reason || '连接已关闭') + '\x1b[0m\r\n');
    castApi.removeSid(sid0(s));
    showReconnectBar(s, reason);
    // SFTP 面板正浏览该会话：刷新为断开提示（重新连接成功后切回标签会自动重新浏览）
    if (sftpApi && sftpApi.panelEl && !sftpApi.panelEl.classList.contains('hidden') && sid0(s) === sftpApi.sid) sftpApi.syncToActive();
  }
  const sid0 = (s) => { for (const [id, v] of sessions) if (v === s) return id; return null; };
  function bindListeners() {
    window.topoShell.onOutput((sid, data) => {
      const s = sessions.get(sid);
      if (!s) return;
      recApi.push(data); // 会话录制：输出进入录像缓冲
      if (s.term) s.term.write(data); else s.buf.push(['out', data]);
    });
    window.topoShell.onStatus((sid, info) => {
      const s = sessions.get(sid);
      if (!s) return;
      if (s.term) applyStatus(s, info); else s.buf.push(['status', info]);
    });
    window.topoShell.onEnd((sid, reason) => {
      const s = sessions.get(sid);
      if (!s) return;
      if (s.term) applyEnd(s, reason); else s.buf.push(['end', reason]);
    });
    window.topoShell.onNewTab((info) => addTab(info));
  }

  /* ---- 断线重连横幅：会话结束后在终端顶部显示「重新连接」按钮，原地重建同一标签 ---- */
  function showReconnectBar(s, reason) {
    if (!s.rcBar) return;
    // 串口会话是渲染层 Web Serial 本地会话，主进程无对应记录——重连横幅点了必然失败，
    // 不弹（断开原因已打印在终端里，重新选口请关标签重连）
    if (s.meta && s.meta.protocol === 'serial') return;
    s.rcReason.textContent = reason || '连接已关闭';
    s.rcBar.classList.remove('hide');
  }
  function hideReconnectBar(s) {
    if (s.rcBar) s.rcBar.classList.add('hide');
  }
  async function reconnectNow(s) {
    if (s._reconnecting) return;
    const id = sid0(s);
    if (!id) { toast('会话已关闭，无法重连'); return; }
    s._reconnecting = true;
    if (s.rcBtn) { s.rcBtn.disabled = true; s.rcBtn.textContent = '重连中…'; }
    let res;
    try { res = await window.topoShell.reconnect(id); } catch (err) { res = { ok: false, error: String(err && err.message || err) }; }
    s._reconnecting = false;
    if (s.rcBtn) { s.rcBtn.disabled = false; s.rcBtn.textContent = '重新连接'; }
    if (!res || !res.ok) { toast((res && res.error) || '重连失败'); return; }
    // 复用同一 sid：终端与闭包无需改动；重置会话态，恢复可输入
    s.ended = false;
    s._fpShown = false; // 新连接可能重新触发 SSH 指纹确认
    if (s.term) s.term.write('\r\n\x1b[33m[正在重新连接 ' + bannerText((s.tabEl.querySelector('.tt') || {}).textContent || '') + ' …]\x1b[0m\r\n');
    castApi.onTabAdded(id);
    hideReconnectBar(s);
    if (s.dotEl) s.dotEl.className = 'dot';
  }
  function addTab(info) {
    info = info || {};
    if (sessions.has(info.sid)) { activate(info.sid); return; }
    const sid = info.sid;
    emptyEl.classList.add('hidden');
    const tabEl = document.createElement('div');
    tabEl.className = 'sh-tab';
    // 标签栏为 role=tablist（shell.html）：子项补齐 tab 角色与键盘可达性
    tabEl.setAttribute('role', 'tab');
    tabEl.setAttribute('aria-selected', 'false');
    tabEl.tabIndex = 0;
    tabEl.innerHTML = '<span class="dot"></span><span class="tt"></span><span class="cast" title="勾选参与群发（多标签命令广播）"></span><span class="x" title="关闭连接">×</span>';
    tabEl.querySelector('.tt').textContent = info.title || sid;
    tabEl.title = info.title || sid;
    const wrapEl = document.createElement('div');
    wrapEl.className = 'sh-term-wrap';
    const termEl = document.createElement('div');
    termEl.className = 'sh-term'; // 配套 CSS .sh-term-wrap > .sh-term（勿用 > div：会误伤重连横幅）
    wrapEl.appendChild(termEl);
    // 断线重连横幅（会话结束后显示；点击原地重建，不新开标签、不清空历史）
    const rcBar = document.createElement('div');
    rcBar.className = 'sh-rc hide';
    const rcReason = document.createElement('span');
    rcReason.className = 'sh-rc-reason';
    const rcBtn = document.createElement('button');
    rcBtn.className = 'tb primary sh-rc-btn';
    rcBtn.textContent = '重新连接';
    rcBar.appendChild(rcReason);
    rcBar.appendChild(rcBtn);
    wrapEl.appendChild(rcBar);
    termsEl.appendChild(wrapEl);
    tabsEl.appendChild(tabEl);
    const term = new Terminal({
      cursorBlink: true, fontSize,
      fontFamily: 'Consolas, "Cascadia Mono", "Microsoft YaHei", monospace',
      theme: { background: '#0b1220', foreground: '#e2e8f0' },
      // SearchAddon 的匹配高亮走 xterm 的 decorations（registerDecoration），
      // 该 API 被标记为 proposed：不开这个开关时 findNext 直接抛
      // 「You must set the allowProposedApi option to true」，搜索框恒显示「搜索失败」。
      allowProposedApi: true,
      scrollback: 3000
    });
    const fit = new FitAddon.FitAddon();
    term.loadAddon(fit);
    const search = new SearchAddon.SearchAddon();
    term.loadAddon(search);
    term.open(termEl);
    const rec = { tabEl, wrapEl, term, fit, search, dotEl: tabEl.querySelector('.dot'), castEl: tabEl.querySelector('.cast'), ended: false, buf: [], rcBar, rcReason, rcBtn,
      meta: { host: info.host || '', port: info.port || '', username: info.username || '', deviceName: info.deviceName || '', protocol: info.protocol || '', encoding: info.encoding || 'utf8' } };
    rcBtn.addEventListener('click', (e) => { e.stopPropagation(); reconnectNow(rec); });
    sessions.set(sid, rec);
    // 标签恢复登记：保存连接元数据 + DPAPI 密文凭据（同名书签已存密文自动回填）。
    // Console 串口会话不参与恢复（本地 Web Serial 无法按元数据静默重连，恢复成 SSH 会连错）
    if (rec.meta.protocol !== 'serial') {
      bookmarksApi.upsertRestore({ protocol: info.protocol, host: info.host, port: info.port, username: info.username, encoding: info.encoding, name: info.deviceName, pwdEnc: info.pwdEnc, jumpPwdEnc: info.jumpPwdEnc, jump: info.jump });
    }
    term.write('\x1b[33m正在连接 ' + bannerText(info.title || sid) + ' …\r\n\x1b[0m');
    for (const item of rec.buf.splice(0)) {
      if (item[0] === 'out') term.write(item[1]);
      else if (item[0] === 'status') applyStatus(rec, item[1]);
      else if (item[0] === 'end') applyEnd(rec, item[1]);
    }
    term.onData((d) => {
      if (rec.ended) return;
      // Console 串口会话：数据走渲染层本地 Web Serial（rec.serialWrite），不经主进程管道
      if (rec.meta.protocol === 'serial' && rec.serialWrite) { rec.serialWrite(d); return; }
      // 主进程 shell:data 单次限长 1MB：粘贴整段大配置时 onData 一次性携带全部文本，超限被
      // 静默丢弃（内容完全不发送且无提示）——按 512KB 分片下发
      if (d.length <= 512 * 1024) { window.topoShell.sendData(sid, d); return; }
      for (let off = 0; off < d.length; off += 512 * 1024) window.topoShell.sendData(sid, d.slice(off, off + 512 * 1024));
    });
    // 选中即复制（PuTTY 风格）
    term.onSelectionChange(() => {
      try {
        const sel = term.getSelection();
        if (sel && window.topoShell.copyText) window.topoShell.copyText(sel);
      } catch (e) { /* ignore */ }
    });
    const fitResize = () => {
      try { fit.fit(); } catch (e) { /* 容器不可见时忽略 */ }
      window.topoShell.resize(sid, term.cols, term.rows);
    };
    tabEl.addEventListener('pointerdown', (e) => {
      e.stopPropagation();
      if (e.target.classList.contains('x')) { closeTab(sid); return; }
      if (e.target.classList.contains('cast')) { if (castApi.isCastMode()) castApi.onTabToggle(sid); return; }
      activate(sid);
    });
    tabEl.addEventListener('keydown', (e) => {
      if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); activate(sid); }
      else if (e.key === 'Delete' || (e.key === 'w' && (e.ctrlKey || e.metaKey))) { e.preventDefault(); closeTab(sid); }
    });
    activate(sid);
    if (!rec.ended) castApi.onTabAdded(sid); // 群发模式下新建的标签默认参与
    // 搜索结果计数：仅当搜索条打开且本标签为活动标签时更新
    if (search && search.onDidChangeResults) {
      search.onDidChangeResults((res) => {
        if (!shSearchEl || shSearchEl.classList.contains('hidden')) return;
        const a = activeSession();
        if (!a || a.id !== sid) return;
        shSearchCountEl.textContent = !res.resultCount ? '无匹配'
          : (res.resultIndex < 0 ? '?' : (res.resultIndex + 1)) + ' / ' + res.resultCount;
      });
    }
    requestAnimationFrame(fitResize);
    return rec;
  }

  function activate(sid) {
    for (const [id, s] of sessions) {
      const on = id === sid;
      s.tabEl.classList.toggle('active', on);
      s.tabEl.setAttribute('aria-selected', on ? 'true' : 'false');
      s.wrapEl.classList.toggle('active', on);
      if (on) {
        requestAnimationFrame(() => {
          try { s.fit.fit(); } catch (e) { /* ignore */ }
          window.topoShell.resize(id, s.term.cols, s.term.rows);
          s.term.focus();
        });
        // 搜索条打开时切换标签：对新的活动标签重新执行当前搜索
        if (shSearchEl && !shSearchEl.classList.contains('hidden') && shSearchInputEl.value) {
          try { doSearch('next'); } catch (e) { /* ignore */ }
        }
      }
    }
    if (sftpApi && sftpApi.panelEl && !sftpApi.panelEl.classList.contains('hidden')) sftpApi.syncToActive();
  }

  function closeTab(sid) {
    const s = sessions.get(sid);
    if (!s) return;
    // Console 串口会话：先释放串口（Web Serial 本地会话，主进程无对应会话可关）
    if (s.meta.protocol === 'serial' && s.serialClose) { try { s.serialClose(); } catch (e) { /* ignore */ } }
    // 始终通知主进程关闭：活动会话关闭连接；已结束会话清理其建连参数（防内存留凭据副本）
    window.topoShell.close(sid);
    bookmarksApi.removeRestoreEntry(s.meta); // 显式关闭标签：从恢复列表移除，下次开窗不再重连
    s.tabEl.remove();
    s.wrapEl.remove();
    try { if (s.fit && s.fit.dispose) s.fit.dispose(); } catch (e) { /* ignore */ }
    try { s.term && s.term.dispose(); } catch (e) { /* ignore */ }
    sessions.delete(sid);
    castApi.removeSid(sid);
    if (sftpApi) sftpApi.paths.delete(sid); // 会话级目录记忆随标签关闭释放（窗口长开频繁连断不再累积）
    if (sessions.size === 0) { if (castApi.isCastMode()) castApi.setCastMode(false); emptyEl.classList.remove('hidden'); }
    else activate([...sessions.keys()][0]);
  }

  const substituteVars = (text, meta) => String(text == null ? '' : text).replace(/\{(ip|hostname|port|user|protocol)\}/gi, (m, k) => {
    if (!meta) return m;
    const key = String(k).toLowerCase();
    if (key === 'ip') return meta.host || m;
    if (key === 'hostname') return meta.deviceName || meta.host || m;
    if (key === 'port') return meta.port || m;
    if (key === 'user') return meta.username || m;
    if (key === 'protocol') return meta.protocol || m;
    return m;
  });

  /* ---- 会话录制 / 回放（阶段 4 拆出：js/shell-replay.js） ---- */
  recApi = TopoShellReplay({ $, escAttr, toast });

  /* ---- SFTP 文件面板（阶段 4 拆出：js/shell-sftp.js） ---- */
  sftpApi = TopoShellSftp({ $, sessions, activeSession, escAttr, toast });

  /* ---- 终端搜索（Ctrl+F 呼出：即输即搜、Enter/Shift+Enter 上下导航、结果计数） ---- */
  const shSearchEl = $('#shSearch'), shSearchBtnEl = $('#shSearchBtn'),
        shSearchInputEl = $('#shSearchInput'), shSearchCountEl = $('#shSearchCount');
  const SEARCH_DECO = { // 高亮配色按终端深色主题定值（SearchAddon 要求 #RRGGBB）
    matchBackground: '#31456b', matchBorder: '#5a7ab5', matchOverviewRuler: '#5a7ab5',
    activeMatchBackground: '#8a5a2b', activeMatchBorder: '#e8a04b', activeMatchColorOverviewRuler: '#e8a04b'
  };
  const activeSearchAddon = () => {
    const a = activeSession();
    return (a && a.s.search) ? a.s.search : null;
  };
  const setSearchOpen = (on) => {
    if (!shSearchEl) return;
    shSearchEl.classList.toggle('hidden', !on);
    if (on) {
      shSearchInputEl.focus();
      shSearchInputEl.select();
      if (shSearchInputEl.value) doSearch('next');
      else if (shSearchCountEl) shSearchCountEl.textContent = '';
    } else {
      const addon = activeSearchAddon();
      if (addon) { try { addon.clearDecorations(); } catch (e) { /* ignore */ } }
      if (shSearchCountEl) shSearchCountEl.textContent = '';
      const a = activeSession();
      if (a && a.s.term) { try { a.s.term.focus(); } catch (e) { /* ignore */ } }
    }
  };
  const doSearch = (dir) => {
    if (!shSearchEl || shSearchEl.classList.contains('hidden')) return;
    const addon = activeSearchAddon();
    if (!addon) { if (shSearchCountEl) shSearchCountEl.textContent = '无活动会话'; return; }
    const q = shSearchInputEl.value;
    if (!q) {
      try { addon.clearDecorations(); } catch (e) { /* ignore */ }
      if (shSearchCountEl) shSearchCountEl.textContent = '';
      return;
    }
    try {
      if (dir === 'prev') addon.findPrevious(q, { decorations: SEARCH_DECO });
      else addon.findNext(q, { decorations: SEARCH_DECO });
    } catch (e) { if (shSearchCountEl) shSearchCountEl.textContent = '搜索失败'; }
  };
  function wireSearch() {
    if (!shSearchEl) return;
    if (shSearchBtnEl) shSearchBtnEl.onclick = () => setSearchOpen(shSearchEl.classList.contains('hidden'));
    shSearchInputEl.addEventListener('input', () => doSearch('next')); // 即输即搜（增量高亮由 addon 处理）
    shSearchInputEl.addEventListener('keydown', (e) => {
      if (e.key === 'Enter') { e.preventDefault(); doSearch(e.shiftKey ? 'prev' : 'next'); }
      else if (e.key === 'Escape') { e.stopPropagation(); setSearchOpen(false); }
    });
    $('#shSearchPrev').onclick = () => doSearch('prev');
    $('#shSearchNext').onclick = () => doSearch('next');
    $('#shSearchClose').onclick = () => setSearchOpen(false);
  }

  /* ---- 复制 / 粘贴 ---- */
  const copySelection = (s) => {
    try { const sel = s.term.getSelection(); if (sel) window.topoShell.copyText(sel); } catch (e) { /* ignore */ }
  };
  const pasteTo = async (s) => {
    try {
      const txt = await window.topoShell.pasteText();
      if (txt && !s.ended) s.term.paste(txt);
    } catch (e) { /* ignore */ }
  };

  /* ---- AI 命令助手（阶段 4 拆出：js/shell-ai.js） ---- */
  const aiApi = TopoShellAi({ $, sessions, activeSession, writeToSession, readTermLines: (s, n) => castApi.readTermLines(s, n), refitActive: () => castApi.refitActive(), recordCmd: (t) => recordCmd(t), toast, isDestructiveCmd });

  /* ---- 通用右键菜单（items 缺省时显示终端菜单） ---- */
  function showCtx(x, y, items) {
    if (!items) {
      const a = activeSession();
      const s = a && a.s;
      const sel = s && s.term.getSelection();
      items = [
        { label: '重新连接', disabled: !s || !s.ended, act: () => reconnectNow(s) },
        { label: '复制选中', disabled: !sel, act: () => copySelection(s) },
        { label: '粘贴', disabled: !s || s.ended, act: () => pasteTo(s) },
        { label: '全选', disabled: !s, act: () => { try { s.term.selectAll(); } catch (e) { /* ignore */ } } },
        { sep: true },
        { label: '减小字号（Ctrl+-）', act: () => setFontSize(-1) },
        { label: '增大字号（Ctrl+=）', act: () => setFontSize(1) }
      ];
    }
    ctxEl.innerHTML = items.map(it => it.sep
      ? '<div class="d-sep"></div>'
      : `<button class="ci" ${it.disabled ? 'disabled' : ''}>${escAttr(it.label)}</button>`).join('');
    ctxEl.classList.remove('hidden');
    const r = ctxEl.getBoundingClientRect();
    ctxEl.style.left = Math.max(4, Math.min(x, innerWidth - r.width - 6)) + 'px';
    ctxEl.style.top = Math.max(4, Math.min(y, innerHeight - r.height - 6)) + 'px';
    let bi = 0;
    for (const it of items) {
      if (it.sep) continue;
      const b = ctxEl.querySelectorAll('.ci')[bi++];
      b.onclick = () => { hideCtx(); it.act && it.act(); };
    }
  }
  function hideCtx() { ctxEl.classList.add('hidden'); }

  /* ---- 快速命令面板（Ctrl+P）：快捷按钮 / 连接书签 / 历史命令，模糊搜索回车执行 ---- */
  const CMDH_KEY = 'topoShellCmdHistory';
  const CMDH_CAP = 60;
  // 凭据类命令不持久化：命令历史明文写 shell 窗 localStorage（Electron 下为 userData 明文 leveldb），
  // 群发/AI/快捷按钮下发的 `password xxx` / `snmp-server community xxx` / `tacacs key xxx` 等会以明文长期驻留磁盘。
  // 关键字表与 js/config-deploy.js 的 SECRET_RE 同口径（含 password-cipher 的 '-' 分隔、服务器 key/共享密钥形态）
  const SENSITIVE_CMD_RE = /(?:^|[\s;"'])(?:password-cipher|password|passwd|secret|community|passphrase|psk|token|api-?key|private-key|encryption-key|auth-key|authentication-key|shared-key|(?:tacacs-server|radius-server)\s+(?:host\s+\S+\s+)?key|crypto\s+isakmp\s+key)\b[\s:=]+\S/i;
  const isSensitiveCmd = (text) => SENSITIVE_CMD_RE.test(String(text == null ? '' : text));
  // 破坏性命令判定：定义见模块级 DESTRUCTIVE_CMD_RE / isDestructiveCmd（可单测）
  let cmdHistory = (() => {
    try {
      const a = JSON.parse(localStorage.getItem(CMDH_KEY) || '[]');
      return Array.isArray(a) ? a.filter(x => x && typeof x.text === 'string' && x.text && !isSensitiveCmd(x.text)).slice(0, CMDH_CAP) : [];
    } catch (e) { return []; }
  })();
  const saveCmdHistory = () => { try { localStorage.setItem(CMDH_KEY, JSON.stringify(cmdHistory)); } catch (e) { /* ignore */ } };
  const recordCmd = (text) => { if (isSensitiveCmd(text)) return; cmdHistory = mergeCmdHistory(cmdHistory, text, CMDH_CAP); saveCmdHistory(); };

  /* ---- 子域装配（阶段 4 拆出：按钮条 / 群发 / 书签 / 命令面板） ---- */
  bookmarksApi = TopoShellBookmarks({ $, sessions, toast, escAttr, getConnectApi: () => connectApi });
  connectApi = TopoShellConnect({ $, sessions, addTab, applyEnd, closeTab, toast,
    healFpFailure: bookmarksApi.healFpFailure, upsertBookmark: bookmarksApi.upsertBookmark, escAttr });

  function toast(msg) {
    let t = $('#shToast');
    if (!t) {
      t = document.createElement('div');
      t.id = 'shToast';
      t.style.cssText = 'position:fixed;left:50%;bottom:40px;transform:translateX(-50%);z-index:200;background:var(--tooltip-bg);color:var(--tooltip-tx);padding:9px 18px;border-radius:10px;font-size:12.5px;box-shadow:0 10px 30px rgba(0,0,0,.3);transition:opacity .3s;max-width:70vw;pointer-events:none';
      document.body.appendChild(t);
    }
    t.textContent = msg;
    t.style.opacity = '1';
    clearTimeout(t._h);
    t._h = setTimeout(() => { t.style.opacity = '0'; }, 2600);
  }
  function init() {
    bindListeners();
    // 子域工厂（依赖本文件已定义的状态与发送通道）
    buttonsApi = TopoShellButtons({ $, activeSession, writeToSession, substituteVars, recordCmd, toast, escAttr, showCtx, hideCtx });
    castApi = TopoShellCast({ $, sessions, toast, writeToSession, activeSession, substituteVars,
      parseSendText: buttonsApi.parseSendText, sleepMs: bookmarksApi.sleepMs, recordCmd, tabsEl, escAttr });
    paletteApi = TopoShellPalette({ $, getButtons: () => buttonsApi.getButtons(), sendBtn: (b) => buttonsApi.sendBtn(b),
      loadBookmarks: bookmarksApi.loadBookmarks, connectBookmark: bookmarksApi.connectBookmark,
      getCmdHistory: () => cmdHistory, substituteVars, parseSendText: buttonsApi.parseSendText,
      sleepMs: bookmarksApi.sleepMs, activeSession, writeToSession, toast, escAttr });
    $('#shNew').onclick = (e) => connectApi.open(e);
    $('#shEmptyNew').onclick = (e) => connectApi.open(e);
    if ($('#shFontDec')) $('#shFontDec').onclick = () => setFontSize(-1);
    if ($('#shFontInc')) $('#shFontInc').onclick = () => setFontSize(1);
    if (fontValEl) fontValEl.textContent = fontSize;

    // 右侧工具栏收起 / 展开（记忆上次状态）
    const sideToggleEl = $('#shSideToggle');
    if (sideToggleEl) sideToggleEl.onclick = () => applySideOff(!document.body.classList.contains('sh-side-off'), true);
    let sideOffSaved = false;
    try { sideOffSaved = localStorage.getItem(SIDE_KEY) === '1'; } catch (e) { /* ignore */ }
    applySideOff(sideOffSaved, false);

    // 快捷按钮条
    buttonsApi.wire();

    // 多标签命令广播
    castApi.wire();

    // SFTP 文件面板（面板内部监听统一由 js/shell-sftp.js 绑定）
    if (sftpApi) sftpApi.wire();

    // 终端搜索
    wireSearch();

    // 快速命令面板
    paletteApi.wire();

    // 连接书签
    bookmarksApi.wireButton();

    // AI 命令助手（控件监听统一由 js/shell-ai.js 绑定）
    aiApi.wire();

    // 终端区域右键菜单（不拦截弹窗内输入）
    termsEl.addEventListener('contextmenu', (e) => {
      e.preventDefault();
      if (!sessions.size) return;
      hideCtx();
      showCtx(e.clientX, e.clientY);
    });
    document.addEventListener('pointerdown', (e) => { if (!e.target.closest('#shCtx')) hideCtx(); });
    document.addEventListener('keydown', (e) => {
      if (e.key === 'Escape') { hideCtx(); return; }
      // 弹窗输入框内不拦截快捷键
      if (document.activeElement && document.activeElement.closest && document.activeElement.closest('#modalRoot')) return;
      const k = (e.key || '').toLowerCase();
      if ((e.ctrlKey || e.metaKey) && k === 'f') { e.preventDefault(); setSearchOpen(true); return; } // 终端搜索
      if ((e.ctrlKey || e.metaKey) && k === 'p') { e.preventDefault(); paletteApi.toggle(); return; } // 快速命令面板
      if ((e.ctrlKey || e.metaKey) && e.shiftKey && k === 'c') { e.preventDefault(); const a = activeSession(); if (a) copySelection(a.s); return; }
      if ((e.ctrlKey || e.metaKey) && e.shiftKey && k === 'v') { e.preventDefault(); const a = activeSession(); if (a) pasteTo(a.s); return; }
      if ((e.ctrlKey || e.metaKey) && (e.key === '-' || e.key === '_')) { e.preventDefault(); setFontSize(-1); return; }
      if ((e.ctrlKey || e.metaKey) && (e.key === '+' || e.key === '=')) { e.preventDefault(); setFontSize(1); return; }
    });

    window.addEventListener('resize', () => {
      for (const [id, s] of sessions) {
        if (!s.wrapEl.classList.contains('active')) continue;
        try { s.fit.fit(); } catch (e) { /* ignore */ }
        window.topoShell.resize(id, s.term.cols, s.term.rows);
      }
    });
    if (sessions.size === 0) emptyEl.classList.remove('hidden');
    // 标签恢复：窗口打开后自动重连上次的连接（错峰发起）
    bookmarksApi.restoreAtStartup();
  }
  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', init);
  else init();
})();
