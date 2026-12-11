// @ts-check
/* IPC 合约测试：主进程 handle/on 通道与 preload invoke/send 通道一一对应，防漏挂/改名/重复。 */
'use strict';
const fs = require('fs');
const path = require('path');
const H = require('./_harness');
const { ok, eq } = H;

const root = path.join(__dirname, '..', '..');
const read = (p) => fs.readFileSync(path.join(root, p), 'utf8');

module.exports = async function run() {
  console.log('== IPC / preload 合约 ==');
  const main = read('electron-main.js');
  const preload = read('preload.js') + '\n' + read('preload-shell.js') + '\n' + read('preload-webview.js');

  const handlers = [...main.matchAll(/ipcMain\.(handle|on)\(\s*'([^']+)'/g)].map((m) => ({ type: m[1], ch: m[2] }));
  const invokeCalls = [...preload.matchAll(/ipcRenderer\.invoke\(\s*'([^']+)'/g)].map((m) => m[1]);
  const sendCalls = [...preload.matchAll(/ipcRenderer\.send\(\s*'([^']+)'/g)].map((m) => m[1]);
  const handleSet = new Set(handlers.filter((h) => h.type === 'handle').map((h) => h.ch));
  const onSet = new Set(handlers.filter((h) => h.type === 'on').map((h) => h.ch));
  const invokeSet = new Set(invokeCalls);
  const sendSet = new Set(sendCalls);

  ok(handleSet.size >= 100 && onSet.size >= 3, 'IPC 通道规模符合预期（handle ' + handleSet.size + ' / on ' + onSet.size + '）');
  eq(handleSet.size, invokeSet.size, 'handle 通道数 = preload invoke 通道数');
  eq(onSet.size, sendSet.size, 'on 通道数 = preload send 通道数');
  const missingInvoke = [...handleSet].filter((ch) => !invokeSet.has(ch));
  const missingHandle = [...invokeSet].filter((ch) => !handleSet.has(ch));
  ok(missingInvoke.length === 0, '每个 handle 都有 preload invoke 暴露' + (missingInvoke.length ? '：' + missingInvoke.join(',') : ''));
  ok(missingHandle.length === 0, '每个 preload invoke 都有主进程 handle' + (missingHandle.length ? '：' + missingHandle.join(',') : ''));
  const missingSend = [...onSet].filter((ch) => !sendSet.has(ch));
  const missingOn = [...sendSet].filter((ch) => !onSet.has(ch));
  ok(missingSend.length === 0, '每个 ipcMain.on 都有 preload send' + (missingSend.length ? '：' + missingSend.join(',') : ''));
  ok(missingOn.length === 0, '每个 preload send 都有 ipcMain.on' + (missingOn.length ? '：' + missingOn.join(',') : ''));

  const all = [...handleSet, ...onSet];
  const badName = all.filter((ch) => !/^[a-z][a-z0-9-]*:[A-Za-z][A-Za-z0-9-]*$/.test(ch));
  ok(badName.length === 0, '通道命名统一为 domain:action' + (badName.length ? '：' + badName.join(',') : ''));
  const dupHandle = handlers.filter((h) => h.type === 'handle').map((h) => h.ch).filter((ch, i, a) => a.indexOf(ch) !== i);
  const dupOn = handlers.filter((h) => h.type === 'on').map((h) => h.ch).filter((ch, i, a) => a.indexOf(ch) !== i);
  ok(dupHandle.length === 0 && dupOn.length === 0, 'handle/on 均无重复注册' + (dupHandle.concat(dupOn).length ? '：' + dupHandle.concat(dupOn).join(',') : ''));

  // 防止动态通道绕过：字面量注册数必须等于调用点数（新增动态注册时本测试会提醒改为显式契约）
  eq((main.match(/ipcMain\.handle\(/g) || []).length, handleSet.size, 'ipcMain.handle 全部为字面量通道');
  eq((main.match(/ipcMain\.on\(/g) || []).length, onSet.size, 'ipcMain.on 全部为字面量通道');
  eq((preload.match(/ipcRenderer\.invoke\(/g) || []).length, invokeCalls.length, 'preload invoke 全部为字面量通道');
  eq((preload.match(/ipcRenderer\.send\(/g) || []).length, sendCalls.length, 'preload send 全部为字面量通道');

  // 窗口最小权限：webview 宿主不应拿到 shell/监控/备份桥；Web Shell 不应拿到监控/备份桥
  const preWeb = read('preload-webview.js');
  const preShell = read('preload-shell.js');
  ok(/topoWeb/.test(preWeb) && !/topoMonitor|topoBackup|topoShell/.test(preWeb), 'webview preload 仅暴露 topoWeb');
  ok(/topoShell/.test(preShell) && !/topoMonitor|topoBackup/.test(preShell), 'shell preload 不暴露监控/备份桥');

  // 渲染层禁直连 ipcRenderer（只能经 preload 桥）；主进程与测试脚本除外
  const jsFiles = fs.readdirSync(path.join(root, 'js')).filter((f) => f.endsWith('.js'));
  const leak = jsFiles.filter((f) => {
    const s = fs.readFileSync(path.join(root, 'js', f), 'utf8')
      .replace(/\/\*[\s\S]*?\*\//g, '')
      .replace(/^\s*\/\/.*$/gm, '');
    return /ipcRenderer|require\(['"]electron['"]\)/.test(s);
  });
  ok(leak.length === 0, '渲染层无 ipcRenderer/electron 直连' + (leak.length ? '：' + leak.join(',') : ''));
};