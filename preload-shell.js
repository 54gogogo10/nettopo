// @ts-check
/* NetTopo Web Shell 窗口专用 preload。
 *
 * 该窗口只需要三类能力：Shell 会话（topoShell）、连接书签的机密加解密（topoSecure）、命令助手（topoAI.shellChat/cancel）。
 * 与主窗共用 preload.js 会把监控/备份/升级/网络服务/凭据库等 100+ 通道全部挂到该窗口的 window 上，
 * 这里按最小暴露面裁剪：即使 Shell 窗渲染层被注入，也拿不到其它主进程能力。
 * 通道级发送方校验仍在主进程（monitorGuard/shellWinSender 等），本文件只减少暴露面，不是唯一防线。
 */
'use strict';
const { contextBridge, ipcRenderer } = require('electron');

function sub(channel) {
  return (cb) => {
    const h = (_e, ...args) => { try { cb(...args); } catch (e) { /* 回调异常不中断广播 */ } };
    ipcRenderer.on(channel, h);
    return () => { try { ipcRenderer.removeListener(channel, h); } catch (e) { /* ignore */ } };
  };
}

contextBridge.exposeInMainWorld('topoShell', {
  connect: (opts) => ipcRenderer.invoke('shell:connect', opts),
  reconnect: (id) => ipcRenderer.invoke('shell:reconnect', { id }),
  sendData: (id, data) => ipcRenderer.send('shell:data', id, data),
  resize: (id, cols, rows) => ipcRenderer.send('shell:resize', id, cols, rows),
  close: (id) => ipcRenderer.send('shell:close', id),
  trustFingerprint: (host, trust, port) => ipcRenderer.invoke('shell:trust', { host, trust, port: Number(port) || undefined }),
  runOneShot: (p) => ipcRenderer.invoke('shell:oneshot', p),
  cmdGate: (lines) => ipcRenderer.invoke('shell:cmd-gate', { lines }),
  copyText: (text) => ipcRenderer.invoke('shell:clipboard-write', text),
  openExternal: (url) => ipcRenderer.invoke('shell:open-external', url),
  pasteText: () => ipcRenderer.invoke('shell:clipboard-read'),
  onOutput: sub('shell:output'),
  onStatus: sub('shell:status'),
  onEnd: sub('shell:end'),
  onNewTab: sub('shell:newtab'),
  recordStart: () => ipcRenderer.invoke('shell:record-start'),
  recordAppend: (p) => ipcRenderer.invoke('shell:record-append', p),
  recordStop: () => ipcRenderer.invoke('shell:record-stop'),
  recordList: () => ipcRenderer.invoke('shell:record-list'),
  recordRead: (p) => ipcRenderer.invoke('shell:record-read', p),
  recordDelete: (p) => ipcRenderer.invoke('shell:record-delete', p),
  sftpList: (p) => ipcRenderer.invoke('shell:sftp-list', p),
  sftpMkdir: (p) => ipcRenderer.invoke('shell:sftp-mkdir', p),
  sftpRemove: (p) => ipcRenderer.invoke('shell:sftp-remove', p),
  sftpRename: (p) => ipcRenderer.invoke('shell:sftp-rename', p),
  sftpUpload: (p) => ipcRenderer.invoke('shell:sftp-upload', p),
  sftpDownload: (p) => ipcRenderer.invoke('shell:sftp-download', p),
  onSftpProgress: sub('shell:sftp-progress')
});

contextBridge.exposeInMainWorld('topoSecure', {
  encryptSecret: (text) => ipcRenderer.invoke('secure:encrypt', text),
  decryptSecret: (cipher) => ipcRenderer.invoke('secure:decrypt', cipher)
});

contextBridge.exposeInMainWorld('topoAI', {
  shellChat: (p) => ipcRenderer.invoke('ai:shell-chat', p),
  cancel: () => ipcRenderer.invoke('ai:cancel')
});
