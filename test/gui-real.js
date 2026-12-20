// @ts-check
/* NetTopo GUI 真机测试总入口
 * ---------------------------------------------------------------------------
 * 串行运行两套用例并汇总退出码：
 *   1) gui-real-menus.js   主菜单/44 个功能弹窗/本地编辑布局（无需设备）
 *   2) gui-real-devices.js 华为真机链路（SSH/Telnet、监控、备份、下发、诊断等）
 *
 * 用法：
 *   NETTOPO_REAL_PASS='设备口令' node test/gui-real.js
 *   NETTOPO_REAL_HOST=192.168.50.101 NETTOPO_REAL_HOST2=192.168.50.102 \
 *     NETTOPO_REAL_USER=netadmin NETTOPO_REAL_PASS='…' node test/gui-real.js
 *
 * 需要本机能启动 Electron（桌面会话），设备已开启 SSH/Telnet。
 * 原生文件对话框（打开/保存/导入/导出）不可用 CDP 驱动，不在套件内。
 * ---------------------------------------------------------------------------
 */
'use strict';
const { spawnSync } = require('child_process');
const path = require('path');
const suites = [
  ['菜单 / 弹窗 / 本地功能', 'gui-real-menus.js'],
  ['真机链路（SSH/Telnet/监控/备份/下发/报表）', 'gui-real-devices.js']
];
if (!process.env.NETTOPO_REAL_PASS && !process.env.NETTOPO_PW) {
  console.error('未配置设备口令，无法执行全套真机测试。如仅验证菜单请使用 gui-real-menus.js');
  process.exit(2);
}
let failed = 0;
for (const [name, file] of suites) {
  console.log('\n########## ' + name + ' → ' + file + ' ##########');
  const r = spawnSync(process.execPath, [path.join(__dirname, file)], { stdio: 'inherit', env: process.env });
  if (r.status !== 0) { failed++; console.log('  [套件失败] ' + file + ' 退出码=' + r.status); }
}
console.log('\n########## 总结果：' + (suites.length - failed) + '/' + suites.length + ' 套件通过 ##########');
process.exit(failed ? 1 : 0);