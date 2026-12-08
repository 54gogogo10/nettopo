// @ts-check
/* ============================================================
 * NetTopo shell-sftp.js —— ShellManager 的 SFTP 通道方法
 * 阶段 4 从 shell.js 的类体拆出：以原型方法混入，this 语义不变。
 * 使用方式：require('./shell-sftp.js')(ShellManager)
 * ============================================================ */
'use strict';
const fs = require('fs');
const { cleanSftpRemotePath } = require('./shell-utils.js');

/** @param {any} ShellManager */
module.exports = (ShellManager) => {
  const P = ShellManager.prototype;

  /** @this {any} */
  P._sftpOf = function (id) {
    const s = this.sessions.get(String(id || ''));
    if (!s) return Promise.reject(new Error('会话不存在或已断开'));
    const client = s._client;
    if (!client || typeof client.sftp !== 'function') {
      return Promise.reject(new Error('该会话不支持 SFTP（仅 SSH 会话可用，Telnet 无文件通道）'));
    }
    return new Promise((resolve, reject) => {
      try {
        client.sftp((err, ch) => {
          if (err) reject(new Error('SFTP 通道打开失败：' + (err && err.message || err)));
          else resolve(ch);
        });
      } catch (e) { reject(new Error('SFTP 通道打开失败：' + ((e && e.message) || e))); }
    });
  };
  /** 目录列表：{ok, path(规范绝对路径), items:[{name, dir, size, mtime}], error} */
  /** @this {any} */
  P.sftpList = async function (id, dirPath) {
    const p = cleanSftpRemotePath(dirPath, true);
    if (!p) return { ok: false, error: '远程路径无效' };
    let sftp = null;
    try {
      sftp = await this._sftpOf(id);
      const resolved = await new Promise((resolve, reject) => {
        sftp.realpath(p, (err, rp) => { try { err ? reject(err) : resolve(String(rp || p)); } catch (e) { reject(e); } });
      });
      const list = await new Promise((resolve, reject) => {
        sftp.readdir(resolved, (err, list) => { try { err ? reject(err) : resolve(list || []); } catch (e) { reject(e); } });
      });
      const items = list.map((it) => {
        const a = it.attrs || {};
        const isDir = typeof a.isDirectory === 'function' && a.isDirectory();
        const isLink = typeof a.isSymbolicLink === 'function' && a.isSymbolicLink();
        return {
          name: String(it.filename || ''),
          dir: isDir || isLink, // 符号链接按可进入处理（指向文件时由服务端报错兜底）
          size: Number.isFinite(a.size) ? a.size : null,
          mtime: Number.isFinite(a.mtime) ? a.mtime * 1000 : null
        };
      }).filter(it => it.name && it.name !== '.');
      // 目录在前、隐藏文件其次、名称不分大小写排序（与常见文件管理器口径一致）
      items.sort((a, b) => (a.dir !== b.dir) ? (a.dir ? -1 : 1)
        : (a.name.startsWith('.') !== b.name.startsWith('.')) ? (a.name.startsWith('.') ? -1 : 1)
        : a.name.localeCompare(b.name, undefined, { sensitivity: 'base' }));
      return { ok: true, path: resolved, items };
    } catch (e) {
      return { ok: false, error: String((e && e.message) || e) };
    } finally {
      if (sftp) { try { sftp.end(); } catch (e) { /* ignore */ } }
    }
  };
  /** @this {any} */
  P.sftpMkdir = async function (id, dirPath) {
    const p = cleanSftpRemotePath(dirPath, false);
    if (!p) return { ok: false, error: '目录名无效' };
    let sftp = null;
    try {
      sftp = await this._sftpOf(id);
      await new Promise((resolve, reject) => { sftp.mkdir(p, (err) => { try { err ? reject(err) : resolve(); } catch (e) { reject(e); } }); });
      return { ok: true };
    } catch (e) {
      return { ok: false, error: String((e && e.message) || e) };
    } finally {
      if (sftp) { try { sftp.end(); } catch (e) { /* ignore */ } }
    }
  };
  /** 删除远程文件或空目录（isDir=true 走 rmdir；目录需先清空，防一键误删整树） */
  /** @this {any} */
  P.sftpRemove = async function (id, targetPath, isDir) {
    const p = cleanSftpRemotePath(targetPath, false);
    if (!p) return { ok: false, error: '远程路径无效' };
    let sftp = null;
    try {
      sftp = await this._sftpOf(id);
      await new Promise((resolve, reject) => {
        const done = (err) => { try { err ? reject(err) : resolve(); } catch (e) { reject(e); } };
        if (isDir) sftp.rmdir(p, done); else sftp.unlink(p, done);
      });
      return { ok: true };
    } catch (e) {
      return { ok: false, error: String((e && e.message) || e) };
    } finally {
      if (sftp) { try { sftp.end(); } catch (e) { /* ignore */ } }
    }
  };
  /** @this {any} */
  P.sftpRename = async function (id, fromPath, toPath) {
    const from = cleanSftpRemotePath(fromPath, false);
    const to = cleanSftpRemotePath(toPath, false);
    if (!from || !to) return { ok: false, error: '远程路径无效' };
    if (from === to) return { ok: false, error: '新路径与原路径相同' };
    let sftp = null;
    try {
      sftp = await this._sftpOf(id);
      await new Promise((resolve, reject) => { sftp.rename(from, to, (err) => { try { err ? reject(err) : resolve(); } catch (e) { reject(e); } }); });
      return { ok: true };
    } catch (e) {
      return { ok: false, error: String((e && e.message) || e) };
    } finally {
      if (sftp) { try { sftp.end(); } catch (e) { /* ignore */ } }
    }
  };
  /** 下载远程文件到本地路径（localPath 由主进程「另存为」对话框产生，渲染层不传本地路径）。
   *  onProgress(info: {op:'download', id, name, transferred, total}) 节流 400ms 回调。 */
  /** @this {any} */
  P.sftpDownload = async function (id, remotePath, localPath, onProgress) {
    const p = cleanSftpRemotePath(remotePath, false);
    if (!p) return { ok: false, error: '远程路径无效' };
    const local = String(localPath == null ? '' : localPath).trim();
    if (!local) return { ok: false, error: '本地保存路径无效' };
    let sftp = null;
    // 先写 .part 临时文件再 rename 覆盖：用户在另存为对话框选择覆盖既有文件时，下载中途
    // 失败不得删掉原文件（系统覆盖确认的语义是「成功后才替换」，直接 unlink 会把原文件一并毁掉）
    const part = local + '.nettopo.part';
    try {
      sftp = await this._sftpOf(id);
      const total = await new Promise((resolve) => {
        sftp.stat(p, (err, st) => { try { resolve((!err && st && Number.isFinite(st.size)) ? st.size : null); } catch (e) { resolve(null); } });
      });
      await new Promise((resolve, reject) => {
        let lastEmit = 0;
        sftp.fastGet(p, part, {
          step: (transferred) => {
            if (typeof onProgress !== 'function') return;
            const now = Date.now();
            if (now - lastEmit < 400) return;
            lastEmit = now;
            try { onProgress({ op: 'download', id: String(id), name: p, transferred: transferred, total }); } catch (e) { /* ignore */ }
          }
        }, (err) => { try { err ? reject(err) : resolve(); } catch (e) { reject(e); } });
      });
      fs.renameSync(part, local);
      if (typeof onProgress === 'function') { try { onProgress({ op: 'download', id: String(id), name: p, transferred: total, total }); } catch (e) { /* ignore */ } }
      return { ok: true, path: local, size: total };
    } catch (e) {
      // 失败时只清理 .part 半成品，用户选择覆盖的本地原文件保持原样
      try { fs.unlinkSync(part); } catch (e2) { /* ignore */ }
      return { ok: false, error: String((e && e.message) || e) };
    } finally {
      if (sftp) { try { sftp.end(); } catch (e) { /* ignore */ } }
    }
  };
  /** 上传本地文件到远程路径（localPath 由主进程「打开文件」对话框产生） */
  /** @this {any} */
  P.sftpUpload = async function (id, localPath, remotePath, onProgress) {
    const local = String(localPath == null ? '' : localPath).trim();
    const p = cleanSftpRemotePath(remotePath, false);
    if (!local) return { ok: false, error: '本地文件路径无效' };
    if (!p) return { ok: false, error: '远程路径无效' };
    let sftp = null;
    try {
      let localSize = null;
      try { localSize = fs.statSync(local).size; } catch (e) { return { ok: false, error: '本地文件不可读' }; }
      sftp = await this._sftpOf(id);
      await new Promise((resolve, reject) => {
        let lastEmit = 0;
        sftp.fastPut(local, p, {
          step: (transferred) => {
            if (typeof onProgress !== 'function') return;
            const now = Date.now();
            if (now - lastEmit < 400) return;
            lastEmit = now;
            try { onProgress({ op: 'upload', id: String(id), name: p, transferred, total: localSize }); } catch (e) { /* ignore */ }
          }
        }, (err) => { try { err ? reject(err) : resolve(); } catch (e) { reject(e); } });
      });
      if (typeof onProgress === 'function') { try { onProgress({ op: 'upload', id: String(id), name: p, transferred: localSize, total: localSize }); } catch (e) { /* ignore */ } }
      return { ok: true, path: p, size: localSize };
    } catch (e) {
      return { ok: false, error: String((e && e.message) || e) };
    } finally {
      if (sftp) { try { sftp.end(); } catch (e) { /* ignore */ } }
    }
  };

};
