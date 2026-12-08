// @ts-check
/* NetTopo 设备管理页宿主窗口专用 preload。
 *
 * 三个窗口里只有这个窗口会内嵌外部设备页面（<webview>），是唯一承载「远程不可信内容」的宿主。
 * 此前它和主窗/Shell 窗共用 preload.js，等于把 100+ 个 IPC 能力（Shell 会话、监控、备份、升级、
 * 网络服务、凭据库、AI Key…）全部挂到这个窗口的 window 上——宿主渲染层一旦被注入就多出攻击面。
 * 这里只暴露设备页真正用到的 topoWeb 消息桥（打开标签、证书错误确认、新标签事件）。
 */
'use strict';
const { contextBridge, ipcRenderer } = require('electron');

/** 订阅主进程广播：返回退订函数（与主 preload 同语义）。 */
function sub(channel) {
  return (cb) => {
    const h = (_e, ...args) => { try { cb(...args); } catch (e) { /* 回调异常不中断广播 */ } };
    ipcRenderer.on(channel, h);
    return () => { try { ipcRenderer.removeListener(channel, h); } catch (e) { /* ignore */ } };
  };
}

contextBridge.exposeInMainWorld('topoWeb', {
  open: (url, title) => ipcRenderer.invoke('web:open', { url, title }),
  onNewTab: sub('web:newtab'),
  onCertError: sub('web:cert-error'),
  allowCert: (payload) => ipcRenderer.invoke('web:cert-allow', payload)
});
