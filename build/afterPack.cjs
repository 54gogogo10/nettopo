/* NetTopo electron-builder afterPack 钩子：给打包产物烧录 Electron fuses（安全加固）。
 *  - RunAsNode / EnableNodeOptionsEnvironmentVariable / EnableNodeCliInspectArguments 关闭：
 *    便携版 exe 不再能被 ELECTRON_RUN_AS_NODE=1 / NODE_OPTIONS / --inspect 当纯 Node 运行，
 *    杜绝同机用户借环境变量注入绕过渲染层全部防线（CSP / contextIsolation / IPC 校验）；
 *  - OnlyLoadAppFromAsar + EnableEmbeddedAsarIntegrityValidation：应用只能从 app.asar 加载，
 *    且校验 electron-builder 写入 exe 资源段的 asar 完整性（防篡改应用代码）；
 *  - GrantFileProtocolExtraPrivileges 保持开启（Electron 默认）：file 协议读取 asar 内资源
 *    （loadFile 加载渲染页）依赖该特权，关闭会让打包版渲染页 ERR_FILE_NOT_FOUND 白屏。
 * Linux 交叉打包（electron-builder-linux.yml）复用同一钩子（ELF 同样支持烧录）。 */
const path = require('path');
const { flipFuses, FuseV1Options, FuseVersion } = require('@electron/fuses');

exports.default = async function afterPack(context) {
  // 可执行文件名按平台不同：Windows 用 productFilename（中文产品名 + .exe）；
  // Linux 的 LinuxPackager 实际命名为 appInfo.sanitizedName.toLowerCase()（即 package.json 的 name「nettopo」），
  // 用 productFilename 拼路径会指向不存在的文件，flipFuses 直接 ENOENT，Linux 包根本产不出来。
  // 优先用 packager 自报的 executableName（跨平台语义由 builder 维护），缺失再按平台规则回落。
  let exeName;
  if (context.electronPlatformName === 'win32') {
    exeName = context.packager.appInfo.productFilename + '.exe';
  } else {
    const pkg = context.packager;
    exeName = pkg.executableName || (pkg.appInfo && pkg.appInfo.sanitizedName ? String(pkg.appInfo.sanitizedName).toLowerCase() : context.packager.appInfo.productFilename);
  }
  const exePath = path.join(context.appOutDir, exeName);
  if (!require('fs').existsSync(exePath)) {
    throw new Error('[afterPack] 未找到打包产物可执行文件：' + exePath);
  }
  console.log('  • afterPack: 烧录 Electron fuses →', exeName);
  await flipFuses(exePath, {
    version: FuseVersion.V1,
    [FuseV1Options.RunAsNode]: false,
    [FuseV1Options.EnableCookieEncryption]: true,
    [FuseV1Options.EnableNodeOptionsEnvironmentVariable]: false,
    [FuseV1Options.EnableNodeCliInspectArguments]: false,
    [FuseV1Options.EnableEmbeddedAsarIntegrityValidation]: true,
    [FuseV1Options.OnlyLoadAppFromAsar]: true,
    [FuseV1Options.LoadBrowserProcessSpecificV8Snapshot]: false,
    [FuseV1Options.GrantFileProtocolExtraPrivileges]: true
  });
};
