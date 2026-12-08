/* NetTopo 依赖安装后置：确保 node_modules/electron/dist 存在。
 *
 * 背景：electron 43 的 npm 包**不再声明 postinstall**（安装脚本改为可执行 bin install-electron），
 * 干净 `npm ci` 后 node_modules/electron/dist 并不存在；而 build/electron-builder.yml 的
 * electronDist 直接指向该目录，electron-builder 会在 selectElectron() 阶段抛
 * "The specified electronDist does not exist" —— 构建不可重现（本机有旧缓存才碰巧能打）。
 *
 * 策略：postinstall 里补一次官方安装脚本；CI 用 ELECTRON_SKIP_BINARY_DOWNLOAD=1 跳过（单测/e2e 不需要二进制）。
 * 下载失败不阻断 npm install（离线开发仍可用），但打印醒目提示，构建前会再次失败并给出同样指引。
 */
'use strict';
const fs = require('fs');
const path = require('path');
const { spawnSync } = require('child_process');

if (process.env.ELECTRON_SKIP_BINARY_DOWNLOAD === '1') {
  console.log('[ensure-electron] 跳过 Electron 二进制下载（ELECTRON_SKIP_BINARY_DOWNLOAD=1）');
  process.exit(0);
}

const root = path.join(__dirname, '..');
const electronDir = path.join(root, 'node_modules', 'electron');
const distDir = path.join(electronDir, 'dist');
const marker = process.platform === 'win32' ? 'electron.exe' : (process.platform === 'darwin' ? 'Electron.app' : 'electron');
if (fs.existsSync(path.join(distDir, marker))) {
  console.log('[ensure-electron] 已就绪：' + path.join('node_modules', 'electron', 'dist'));
  process.exit(0);
}
const installer = path.join(electronDir, 'install.js');
if (!fs.existsSync(installer)) {
  console.warn('[ensure-electron] 未找到 node_modules/electron/install.js（依赖未安装完成？），跳过');
  process.exit(0);
}
console.log('[ensure-electron] 下载 Chromium/Electron 二进制到 node_modules/electron/dist（首次约 100~350MB）…');
const r = spawnSync(process.execPath, [installer], { cwd: root, stdio: 'inherit' });
if (r.status !== 0 || !fs.existsSync(path.join(distDir, marker))) {
  console.warn('[ensure-electron] 下载失败：打包（npm run build）会因 electronDist 缺失而失败。');
  console.warn('  请联网后重试：node node_modules/electron/install.js');
  console.warn('  或设置 ELECTRON_MIRROR 指向内网镜像。');
  process.exit(0); // 不阻断安装；构建阶段会给出明确错误
}
console.log('[ensure-electron] 完成');
