// @ts-check
/* ============================================================
 * NetTopo shell-sftp.js —— Web Shell 的 SFTP 文件面板（浏览 / 上传 / 下载 / 重命名 / 删除）
 * 阶段 4 从 shell-ui.js 拆出：以工厂形式注入外层会话与工具（$ / sessions / activeSession / escAttr / toast）。
 * ============================================================ */
'use strict';
(function (global) {
'use strict';
/** @param {any} ctx 外层依赖（$、sessions、activeSession、escAttr、toast） */
global.TopoShellSftp = (ctx) => {
  const { $, sessions, activeSession, escAttr, toast } = ctx;

  const sftpBtnEl = $('#shSftpBtn'), sftpPanelEl = $('#shSftp'), sftpListEl = $('#shSftpList'),
        sftpStatusEl = $('#shSftpStatus'), sftpPathEl = $('#shSftpPath'), sftpHostEl = $('#shSftpHost');
  const sftpPaths = new Map(); // sid -> 最近浏览目录（会话级记忆，切标签回来不丢位置）
  let sftpSid = null;          // 面板当前浏览的会话（切标签/断开时刷新）
  let sftpSel = null;          // 当前选中项 {name, dir}
  let sftpBusy = false;        // 单飞：目录浏览请求进行中不再叠加
  const sftpSetStatus = (msg, err) => {
    if (!sftpStatusEl) return;
    sftpStatusEl.textContent = msg || '';
    sftpStatusEl.classList.toggle('err', !!err);
  };
  const sfmtSize = (n) => {
    if (!Number.isFinite(Number(n)) || n < 0) return '';
    if (n < 1024) return n + ' B';
    const units = ['KB', 'MB', 'GB', 'TB'];
    let v = n;
    for (const u of units) { v /= 1024; if (v < 1024 || u === 'TB') return v.toFixed(v >= 100 ? 0 : 1) + ' ' + u; }
    return '';
  };
  const sfmtTime = (ms) => {
    if (!Number.isFinite(Number(ms)) || !ms) return '';
    const d = new Date(ms), p2 = (x) => String(x).padStart(2, '0');
    return p2(d.getMonth() + 1) + '-' + p2(d.getDate()) + ' ' + p2(d.getHours()) + ':' + p2(d.getMinutes());
  };
  /** 远程 POSIX 路径拼接（与主进程 sftpRemoteJoin 同口径，渲染层导航用） */
  const sftpJoin = (dir, name) => {
    dir = String(dir == null ? '.' : dir).trim() || '.';
    name = String(name == null ? '' : name).trim().replace(/[\r\n\0]/g, '');
    if (!name || name === '.' || name === '..' || name.indexOf('/') >= 0) return '';
    if (dir === '.' || dir === '' || dir === '~') return name;
    return (dir.endsWith('/') ? dir : dir + '/') + name;
  };
  const sftpParent = (p) => {
    let cur = String(p == null ? '.' : p).trim() || '.';
    if (cur === '.' || cur === '~') return '.';
    cur = cur.replace(/\/+$/, '') || '/';
    const i = cur.lastIndexOf('/');
    if (i < 0) return '.';
    return i === 0 ? '/' : cur.slice(0, i) || '/';
  };
  function renderSftpEmpty(msg) {
    if (!sftpListEl) return;
    sftpListEl.innerHTML = '';
    const d = document.createElement('div');
    d.className = 'sf-empty';
    d.textContent = msg || '（空目录）';
    sftpListEl.appendChild(d);
  }
  function renderSftpList(items) {
    if (!sftpListEl) return;
    sftpListEl.innerHTML = '';
    if (!items || !items.length) { renderSftpEmpty('（空目录）'); return; }
    for (const it of items) {
      const row = document.createElement('div');
      row.className = 'sf-row';
      const ic = document.createElement('span');
      ic.className = 'sf-ic';
      ic.textContent = it.dir ? '📁' : '📄';
      const nm = document.createElement('span');
      nm.className = 'sf-nm' + (it.dir ? ' is-dir' : '');
      nm.textContent = it.name;
      const sz = document.createElement('span');
      sz.className = 'sf-sz';
      sz.textContent = (it.dir ? '' : sfmtSize(it.size)) + (it.mtime ? '  ' + sfmtTime(it.mtime) : '');
      row.appendChild(ic); row.appendChild(nm); row.appendChild(sz);
      row.onclick = () => {
        sftpSel = { name: it.name, dir: it.dir };
        sftpListEl.querySelectorAll('.sf-row.sel').forEach(el => el.classList.remove('sel'));
        row.classList.add('sel');
        sftpSetStatus('已选中：' + it.name + (it.dir ? '（目录）' : '（' + (sfmtSize(it.size) || '0 B') + '）'));
      };
      row.ondblclick = () => {
        if (it.dir) sftpBrowse(sftpSid, sftpJoin(sftpPaths.get(sftpSid) || '.', it.name));
        else sftpDownloadSel(it.name);
      };
      sftpListEl.appendChild(row);
    }
  }
  let sftpPending = null; // busy 期间被静默拒绝的最新浏览目标（切标签场景补发，防列表停留旧会话）
  const sftpFlushPending = () => {
    const p = sftpPending; sftpPending = null;
    if (p && !sftpBusy && p.sid === sftpSid) sftpBrowse(p.sid, p.path);
  };
  async function sftpBrowse(sid, path, opts) {
    if (!sftpListEl || !sid) return;
    const s = sessions.get(sid);
    if (!s) { renderSftpEmpty('会话不存在'); return; }
    if (s.meta.protocol !== 'ssh') { renderSftpEmpty('Telnet 会话不支持 SFTP 文件浏览'); sftpSetStatus(''); return; }
    if (s.ended) { renderSftpEmpty('会话已断开，重新连接后可浏览远程文件'); sftpSetStatus(''); return; }
    if (sftpBusy) { sftpPending = { sid, path: path || '.' }; return; }
    sftpBusy = true;
    if (!opts || !opts.keepList) sftpSetStatus('加载中…');
    let res;
    try { res = await window.topoShell.sftpList({ id: sid, path: path || '.' }); }
    catch (e) { res = { ok: false, error: String((e && e.message) || e) }; }
    sftpBusy = false;
    if (sftpSid !== sid) { sftpFlushPending(); return; } // 期间已切到其他标签：结果作废，补发切标签时被拒的浏览
    if (!res || !res.ok) {
      if (!opts || !opts.keepList) renderSftpEmpty((res && res.error) || '浏览失败');
      sftpSetStatus((res && res.error) || '浏览失败', true);
      sftpFlushPending();
      return;
    }
    sftpPaths.set(sid, res.path);
    if (sftpPathEl && document.activeElement !== sftpPathEl) sftpPathEl.value = res.path;
    sftpSel = null;
    renderSftpList(res.items);
    sftpSetStatus(res.items.length + ' 项 · ' + res.path);
    sftpFlushPending();
  }
  const sftpCurDir = () => sftpPaths.get(sftpSid) || '.';
  const sftpActiveRow = () => {
    const s = sessions.get(sftpSid);
    if (!s || s.ended) { toast('会话已断开'); return null; }
    if (s.meta.protocol !== 'ssh') { toast('Telnet 会话不支持 SFTP'); return null; }
    return s;
  };
  const sftpRequireSel = (needFile) => {
    if (!sftpSel) { toast('请先在列表中选中一项'); return null; }
    if (needFile && sftpSel.dir) { toast('请选中一个文件（目录不支持该操作）'); return null; }
    return sftpSel;
  };
  async function sftpDownloadSel(name) {
    const sel = name ? { name } : sftpRequireSel(true);
    if (!sel || !sftpActiveRow()) return;
    sftpSetStatus('下载中：' + sel.name);
    let res;
    try { res = await window.topoShell.sftpDownload({ id: sftpSid, remotePath: sftpJoin(sftpCurDir(), sel.name) }); }
    catch (e) { res = { ok: false, error: String((e && e.message) || e) }; }
    if (res && res.ok) sftpSetStatus('已下载：' + sel.name + ' → ' + (res.path || '本地'));
    else if (res && !res.canceled) sftpSetStatus('下载失败：' + ((res && res.error) || '未知错误'), true);
  }
  /** 通用输入小弹窗（新建目录 / 重命名共用） */
  function sftpPrompt(title, hint, defval, cb) {
    const root = $('#modalRoot');
    const ov = document.createElement('div');
    ov.className = 'overlay';
    ov.innerHTML = `
      <div class="modal sh-dialog" role="dialog" aria-modal="true">
        <h3>${escAttr(title)}</h3>
        <div class="m-sub">${escAttr(hint || '')}</div>
        <div class="frow"><input id="spIn" type="text" value="${escAttr(defval || '')}" spellcheck="false" autocomplete="off"/></div>
        <div class="m-actions">
          <button type="button" class="tb" data-act="cancel">取消</button>
          <button type="button" class="tb primary" data-act="ok">确定</button>
        </div>
      </div>`;
    root.appendChild(ov);
    ov.tabIndex = -1; ov.focus();
    const close = () => ov.remove();
    ov.addEventListener('pointerdown', (e) => { if (e.target === ov) close(); });
    ov.addEventListener('keydown', (e) => { if (e.key === 'Escape') { e.stopPropagation(); close(); } });
    const submit = () => {
      const v = ov.querySelector('#spIn').value.trim();
      if (!v) { toast('请输入名称'); return; }
      close();
      cb(v);
    };
    ov.querySelector('[data-act=cancel]').onclick = close;
    ov.querySelector('[data-act=ok]').onclick = submit;
    ov.querySelector('#spIn').addEventListener('keydown', (e) => { if (e.key === 'Enter') { e.preventDefault(); submit(); } });
    setTimeout(() => { if (document.body.contains(ov)) { const i = ov.querySelector('#spIn'); i.focus(); i.select(); } }, 250);
  }
  function sftpConfirm(title, text, cb) {
    const root = $('#modalRoot');
    const ov = document.createElement('div');
    ov.className = 'overlay';
    ov.innerHTML = `
      <div class="modal sh-dialog" role="dialog" aria-modal="true">
        <h3>${escAttr(title)}</h3>
        <div class="m-sub">${escAttr(text || '')}</div>
        <div class="m-actions">
          <button type="button" class="tb" data-act="cancel">取消</button>
          <button type="button" class="tb primary" data-act="ok">删除</button>
        </div>
      </div>`;
    root.appendChild(ov);
    ov.tabIndex = -1; ov.focus();
    const close = () => ov.remove();
    ov.addEventListener('pointerdown', (e) => { if (e.target === ov) close(); });
    ov.addEventListener('keydown', (e) => { if (e.key === 'Escape') { e.stopPropagation(); close(); } });
    ov.querySelector('[data-act=cancel]').onclick = close;
    ov.querySelector('[data-act=ok]').onclick = () => { close(); cb(); };
  }
  function setSftpOpen(on) {
    if (!sftpPanelEl) return;
    sftpPanelEl.classList.toggle('hidden', !on);
    document.body.classList.toggle('sh-sftp-on', on);
    if (sftpBtnEl) sftpBtnEl.classList.toggle('on', on);
    const a = activeSession();
    if (a) requestAnimationFrame(() => {
      try { a.s.fit.fit(); } catch (e) { /* ignore */ }
      try { window.topoShell.resize(a.id, a.s.term.cols, a.s.term.rows); } catch (e) { /* ignore */ }
    });
    if (on) sftpSyncToActive();
  }
  function sftpSyncToActive() {
    if (!sftpPanelEl || sftpPanelEl.classList.contains('hidden')) return;
    const a = activeSession();
    sftpSid = a ? a.id : null;
    sftpSel = null;
    if (!a) {
      if (sftpHostEl) sftpHostEl.textContent = '';
      renderSftpEmpty('没有活动会话：新建 SSH 连接后可浏览远程文件');
      sftpSetStatus('');
      return;
    }
    if (sftpHostEl) sftpHostEl.textContent = (a.s.meta.host || '') + '（' + String(a.s.meta.protocol || '').toUpperCase() + '）';
    sftpBrowse(sftpSid, sftpPaths.get(sftpSid) || '.', { keepList: true });
  }
  function wireSftp() {
    if (!sftpPanelEl) return;
    if (sftpBtnEl) sftpBtnEl.onclick = () => setSftpOpen(sftpPanelEl.classList.contains('hidden'));
    $('#shSftpClose').onclick = () => setSftpOpen(false);
    $('#shSftpUp').onclick = () => sftpBrowse(sftpSid, sftpParent(sftpCurDir()));
    $('#shSftpHome').onclick = () => sftpBrowse(sftpSid, '.');
    $('#shSftpGo').onclick = () => sftpBrowse(sftpSid, sftpPathEl ? sftpPathEl.value : '.');
    if (sftpPathEl) sftpPathEl.addEventListener('keydown', (e) => { if (e.key === 'Enter') { e.preventDefault(); sftpBrowse(sftpSid, sftpPathEl.value); } });
    $('#shSftpRefresh').onclick = () => sftpBrowse(sftpSid, sftpCurDir());
    $('#shSftpMkdir').onclick = () => {
      if (!sftpActiveRow()) return;
      sftpPrompt('新建远程目录', '目录名将创建在 ' + sftpCurDir() + ' 下', '', (name) => {
        (async () => {
          let res;
          try { res = await window.topoShell.sftpMkdir({ id: sftpSid, path: sftpJoin(sftpCurDir(), name) }); }
          catch (e) { res = { ok: false, error: String((e && e.message) || e) }; }
          if (res && res.ok) { toast('目录已创建'); sftpBrowse(sftpSid, sftpCurDir()); }
          else toast('创建失败：' + ((res && res.error) || '未知错误'));
        })();
      });
    };
    $('#shSftpUpload').onclick = async () => {
      if (!sftpActiveRow()) return;
      let res;
      try { res = await window.topoShell.sftpUpload({ id: sftpSid, dir: sftpCurDir() }); }
      catch (e) { res = { ok: false, error: String((e && e.message) || e) }; }
      if (res && res.ok) {
        const fails = res.failed || 0, total = (res.files || []).length;
        sftpSetStatus(fails ? '上传完成：' + (total - fails) + '/' + total + ' 成功' : '已上传 ' + total + ' 个文件到 ' + sftpCurDir(), fails > 0);
        sftpBrowse(sftpSid, sftpCurDir(), { keepList: true });
      } else if (res && !res.canceled) {
        sftpSetStatus('上传失败：' + ((res && res.error) || '未知错误'), true);
      }
    };
    $('#shSftpDownload').onclick = () => sftpDownloadSel();
    $('#shSftpRename').onclick = () => {
      const sel = sftpRequireSel(false);
      if (!sel || !sftpActiveRow()) return;
      sftpPrompt('重命名', sel.name + ' → 新名称（同目录内）', sel.name, (name) => {
        (async () => {
          let res;
          try { res = await window.topoShell.sftpRename({ id: sftpSid, from: sftpJoin(sftpCurDir(), sel.name), to: sftpJoin(sftpCurDir(), name) }); }
          catch (e) { res = { ok: false, error: String((e && e.message) || e) }; }
          if (res && res.ok) { toast('已重命名'); sftpBrowse(sftpSid, sftpCurDir()); }
          else toast('重命名失败：' + ((res && res.error) || '未知错误'));
        })();
      });
    };
    $('#shSftpDelete').onclick = () => {
      const sel = sftpRequireSel(false);
      if (!sel || !sftpActiveRow()) return;
      sftpConfirm('删除远程' + (sel.dir ? '目录' : '文件'), '将删除 ' + sftpJoin(sftpCurDir(), sel.name) + (sel.dir ? '（目录必须为空）' : '') + '，此操作不可恢复。', () => {
        (async () => {
          let res;
          try { res = await window.topoShell.sftpRemove({ id: sftpSid, path: sftpJoin(sftpCurDir(), sel.name), isDir: !!sel.dir }); }
          catch (e) { res = { ok: false, error: String((e && e.message) || e) }; }
          if (res && res.ok) { toast('已删除'); sftpBrowse(sftpSid, sftpCurDir()); }
          else toast('删除失败：' + ((res && res.error) || '未知错误'));
        })();
      });
    };
    // 上传/下载进度（主进程节流 400ms 推送）
    if (window.topoShell.onSftpProgress) {
      window.topoShell.onSftpProgress((info) => {
        if (!info || !sftpPanelEl || sftpPanelEl.classList.contains('hidden')) return;
        const label = info.op === 'upload' ? '上传' : '下载';
        const nm = String(info.name || '').split('/').pop() || '';
        sftpSetStatus(label + '中：' + nm + '（' + sfmtSize(info.transferred) + (info.total ? ' / ' + sfmtSize(info.total) : '') + '）');
      });
    }
  }

  return {
    panelEl: sftpPanelEl,
    paths: sftpPaths,
    /** 面板当前浏览的会话 id（只读） */
    get sid() { return sftpSid; },
    syncToActive: sftpSyncToActive,
    wire: wireSftp
  };
};
})(typeof globalThis !== 'undefined' ? globalThis : this);
