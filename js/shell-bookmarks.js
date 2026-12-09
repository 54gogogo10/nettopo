// @ts-check
/* ============================================================
 * NetTopo shell-bookmarks.js —— 连接书签、主机指纹记忆与标签恢复
 * 阶段 4 从 shell-ui.js 拆出：以工厂形式注入会话、发送与提示能力。
 * ============================================================ */
'use strict';
(function (global) {
'use strict';
global.TopoShellBookmarks = (ctx) => {
  const { $, sessions, toast, escAttr, getConnectApi } = ctx;
  const { parseBookmarkList, sanitizeBookmark, bookmarkKey, upsertRestoreEntry } = TopoShellPure;
  /* ---- 连接书签（保存常用连接；密码经 topoSecure(DPAPI) 加密后存本机 localStorage） ---- */
  const bmBtnEl = $('#shBmBtn');
  const BM_KEY = 'topoShellBookmarks';
  const loadBookmarks = () => { try { return parseBookmarkList(localStorage.getItem(BM_KEY)); } catch (e) { return []; } };
  const saveBookmarks = (list) => { try { localStorage.setItem(BM_KEY, JSON.stringify(list)); } catch (e) { /* ignore */ } };
  const upsertBookmark = (b) => {
    const clean = sanitizeBookmark(b);
    if (!clean) return;
    const list = loadBookmarks();
    const i = list.findIndex(x => bookmarkKey(x) === bookmarkKey(clean));
    if (i >= 0) {
      // 覆盖更新：新密文为空时保留原密文（重连未勾「记住密码」不得抹掉已存密码），名称同理
      if (!clean.passwordEnc && list[i].passwordEnc) clean.passwordEnc = list[i].passwordEnc;
      if (clean.jump && list[i].jump && list[i].jump.passwordEnc && !clean.jump.passwordEnc) clean.jump.passwordEnc = list[i].jump.passwordEnc;
      if (!clean.name && list[i].name) clean.name = list[i].name;
      list[i] = clean;
    } else list.push(clean);
    saveBookmarks(list);
  };
  /* 指纹记忆键：非默认端口（≠22）含端口后缀（与 ssh known_hosts 口径一致——同 IP 不同端口
   * 是 NAT 映射多设备的常见形态，只按 host 存储会互相挤掉）；读取兼容旧版 host-only 键 */
  const fpKeyOf = (host, port) => 'topoShellFp:' + host + (port && Number(port) !== 22 ? ':' + Number(port) : '');
  /** 清除本机记住的指纹（键口径与 js/util.js 的 U.fpKeyOf 一致；shell.html 不引入 util.js，此处为最小镜像） */
  const fpForget = (host, port) => {
    try {
      localStorage.removeItem(fpKeyOf(host, port));
      localStorage.removeItem('topoShellFp:' + host);
      localStorage.removeItem('topoShellFp:' + host + ':' + (port || 22)); // 兼容带端口写法
    } catch (e) { /* ignore */ }
  };
  /** 连接失败若源于**本机记住的旧指纹**（ssh2 在客户端就拒：Host denied (verification failed)），
   *  就地清掉本机记忆并提示重试。否则「重新连接」会一直复用同一份旧指纹，成为走不到指纹确认弹窗的死循环
   *  ——真机排障实例：设备换过主机钥匙后，Web Shell 永远连不上，撤销主进程信任也没用。
   *  交互式连接的指纹裁决归**主进程信任门**（权威库 + 首连确认弹窗 + 变化即拒的中文原因），
   *  故下面不再把本机记住的指纹当 expectFp 传给客户端。 */
  const healFpFailure = (res, host, port) => {
    const err = String((res && res.error) || '');
    if (!/Host denied|host denied|verification failed|指纹/i.test(err)) return false;
    fpForget(host, port);
    toast('已清除本机记住的 ' + host + ' 旧指纹：请重新连接（将按首次连接重新核对主机指纹）');
    return true;
  };
  async function connectBookmark(b) {
    const cfg = { protocol: b.protocol, host: b.host, port: b.port, username: b.username, encoding: b.encoding, title: b.name || b.host };
    // 不传本机记住的 expectFp：交互式连接的指纹裁决交给主进程信任门（见 healFpFailure 注释）
    if (b.passwordEnc && window.topoSecure && window.topoSecure.decryptSecret) {
      try { const r = await window.topoSecure.decryptSecret(b.passwordEnc); if (r && r.ok && r.text) cfg.password = r.text; } catch (e) { /* 解密失败按无密码连接 */ }
    }
    if (b.jump) {
      cfg.jump = { host: b.jump.host, port: b.jump.port, username: b.jump.username };
      if (b.jump.passwordEnc && window.topoSecure && window.topoSecure.decryptSecret) {
        try { const r = await window.topoSecure.decryptSecret(b.jump.passwordEnc); if (r && r.ok && r.text) cfg.jump.password = r.text; } catch (e) { /* ignore */ }
      }
    }
    let res;
    try { res = await window.topoShell.connect(cfg); } catch (err) { res = { ok: false, error: String((err && err.message) || err) }; }
    if (!res || !res.ok) { if (!healFpFailure(res, cfg.host, cfg.port)) toast('连接失败：' + ((res && res.error) || '未知错误')); return false; }
    return true;
  }
  async function openBookmarks() {
    const items = loadBookmarks();
    const root = $('#modalRoot');
    const ov = document.createElement('div');
    ov.className = 'overlay';
    ov.innerHTML = `
      <div class="modal sh-dialog" role="dialog" aria-modal="true" style="width:600px">
        <h3>连接书签</h3>
        <div class="m-sub">双击条目或点「连接」直接建立连接；记住的密码经系统级加密保存、使用时自动解密。</div>
        <div id="bmList" style="max-height:52vh;overflow:auto">${items.length ? '' : '<div class="bk-empty">暂无书签：新建连接时勾选「保存为书签」即可收藏常用连接</div>'}</div>
        <div class="m-actions"><button type="button" class="tb primary" data-act="close">关闭</button></div>
      </div>`;
    root.appendChild(ov);
    ov.tabIndex = -1; ov.focus();
    const close = () => ov.remove();
    ov.addEventListener('pointerdown', (e) => { if (e.target === ov) close(); });
    ov.addEventListener('keydown', (e) => { if (e.key === 'Escape') { e.stopPropagation(); close(); } });
    ov.querySelector('[data-act=close]').onclick = close;
    const listEl = ov.querySelector('#bmList');
    const emptyHtml = listEl.innerHTML;
    items.forEach((b) => {
      const row = document.createElement('div');
      row.className = 'lb-file';
      row.style.cursor = 'pointer';
      row.innerHTML = `<span class="nm">${escAttr(b.name || (b.host + ':' + b.port))}</span>
        <span class="sub">${escAttr(b.protocol.toUpperCase() + ' ' + b.host + ':' + b.port + ' · ' + b.username + (b.encoding === 'gbk' ? ' · GBK' : '') + (b.jump ? ' · 经跳板' : '') + (b.passwordEnc ? ' · 已存密码' : ''))}</span>
        <button type="button" class="tb sh-bm-edit" title="在连接对话框中编辑">编辑</button>
        <button type="button" class="tb trust-del sh-bm-del" title="删除书签">删除</button>`;
      row.onclick = (e) => {
        if (e.target.closest('.sh-bm-del') || e.target.closest('.sh-bm-edit')) return;
        close();
        connectBookmark(b);
      };
      row.querySelector('.sh-bm-edit').onclick = (e) => { e.stopPropagation(); close(); getConnectApi().open(b); };
      row.querySelector('.sh-bm-del').onclick = (e) => {
        e.stopPropagation();
        const list = loadBookmarks();
        const idx = list.findIndex(x => bookmarkKey(x) === bookmarkKey(b));
        if (idx >= 0) {
          list.splice(idx, 1);
          saveBookmarks(list);
          row.remove();
          if (!listEl.querySelector('.lb-file')) listEl.innerHTML = emptyHtml;
          toast('已删除书签');
        }
      };
      listEl.appendChild(row);
    });
  }

  /* ---- 标签恢复（窗口重开后自动重连上次的连接；凭据为 DPAPI 密文，仅本机当前用户可解密） ---- */
  const RESTORE_KEY = 'topoShellRestore';
  const RESTORE_CAP = 24;
  const loadRestoreList = () => { try { return parseBookmarkList(localStorage.getItem(RESTORE_KEY)).slice(0, RESTORE_CAP); } catch (e) { return []; } };
  const saveRestoreList = (list) => { try { localStorage.setItem(RESTORE_KEY, JSON.stringify(list.slice(0, RESTORE_CAP))); } catch (e) { /* ignore */ } };
  const removeRestoreEntry = (meta) => {
    saveRestoreList(loadRestoreList().filter(x => bookmarkKey(x) !== bookmarkKey(meta)));
  };
  /** 连接建立时登记恢复条目：密文优先取连接透传的 pwdEnc，其次回填同名书签已存的密文 */
  const upsertRestore = (info) => {
    if (!info || !info.host) return;
    const keyProbe = { protocol: info.protocol, host: info.host, port: info.port, username: info.username };
    const bm = loadBookmarks().find(x => bookmarkKey(x) === bookmarkKey(keyProbe));
    const jumpMeta = (info.jump && info.jump.host) ? { host: info.jump.host, port: info.jump.port, username: info.jump.username } : (bm && bm.jump && bm.jump.host ? { host: bm.jump.host, port: bm.jump.port, username: bm.jump.username } : null);
    saveRestoreList(upsertRestoreEntry(loadRestoreList(), {
      protocol: info.protocol, host: info.host, port: info.port, username: info.username,
      encoding: info.encoding || 'utf8',
      name: info.deviceName || '',
      passwordEnc: info.pwdEnc || (bm ? bm.passwordEnc : ''),
      jump: jumpMeta ? Object.assign(jumpMeta, { passwordEnc: info.jumpPwdEnc || (bm && bm.jump ? bm.jump.passwordEnc : '') }) : null
    }, RESTORE_CAP));
  };
  const sleepMs = (ms) => new Promise((r) => setTimeout(r, ms));
  /** 窗口打开时恢复上次的连接：逐个错峰发起（300ms），避免多台设备同时握手 */
  async function restoreAtStartup() {
    const list = loadRestoreList();
    if (!list.length) return;
    toast('正在恢复上次的 ' + list.length + ' 个连接…');
    let okc = 0;
    for (const entry of list) {
      try { if (await connectBookmark(entry)) okc++; } catch (e) { /* 单个失败不影响其余 */ }
      await sleepMs(300);
    }
    if (sessions.size) toast('已恢复 ' + okc + '/' + list.length + ' 个连接（关闭标签即不再恢复）');
  }
  /** 绑定工具栏「连接书签」按钮 */
  function wireButton() { if (bmBtnEl) bmBtnEl.onclick = openBookmarks; }
  return { loadBookmarks, saveBookmarks, upsertBookmark, fpKeyOf, fpForget, healFpFailure, openBookmarks,
    connectBookmark, loadRestoreList, saveRestoreList, removeRestoreEntry, upsertRestore, restoreAtStartup,
    sleepMs, wireButton };
};
})(window);
