// @ts-check
'use strict';
const { ok, eq, root, path } = /** @type {any} */ (require('./_harness'));
const { spawnSync } = require('child_process');
const { checkSelection, exitCode, routeMatches, servicesReady, inspectPassed, inspectOutput } = require('../lab-checks');

module.exports = async function run() {
  console.log('== 真机脚本判定和失败退出回归 ==');
  eq(exitCode(1, 0, 0), 0, '完整通过返回成功');
  eq(exitCode(0, 0, 0), 2, '零断言不得通过');
  eq(exitCode(3, 0, 1), 2, '存在跳过时标记未完成');
  eq(exitCode(3, 1, 1), 1, '失败优先于跳过');
  ok(checkSelection('mon,svc', ['mon', 'svc'], []), '合法组合可以选跑');
  ok(!checkSelection('g5,', ['g5'], []), '空分组被拒绝');
  ok(!checkSelection('g5', ['g5'], ['--only','g4','--only','g5']), '重复参数不能覆盖前一组');
  // 用子进程检验入口，清除全部实验环境变量，任何分支都不应连接设备。
  const env = { ...process.env };
  for (const key of Object.keys(env)) if (/^NETTOPO_/.test(key)) delete env[key];
  for (const file of ['live.js', 'gui-live.js', 'gui-real.js', 'gui-real-devices.js']) {
    const args = file.startsWith('gui-real') ? [[]] : [['--only'], ['--only', 'unknown'], ['--only=bad']];
    for (const params of args) {
      const res = spawnSync(process.execPath, [path.join(root, 'test', file), ...params], { env, encoding: 'utf8', timeout: 5000 });
      ok(res.status === 2 && /--only|口令|NETTOPO_REAL_PASS/.test(res.stderr), file + ' 在部署前拒绝无效输入 ' + params.join(' '));
    }
  }
  const devs = [65001, 65002, 65003].map(as => ({ as }));
  const route = (path, a = 0, b = 2) => routeMatches({ path, valid: true, bestpath: true }, devs, a, b);
  ok(route('65002  65003') && route('65002 65001', 2, 0), '正确的双向 AS 路径通过');
  ok(!route('65003') && !route('65004 65003'), '起源正确但少一跳或中间 AS 错误时失败');
  ok(route('', 1, 1) && !route('65001', 1, 1), '本地宣告路径必须为空');
  ok(!routeMatches({ valid: true, bestpath: false, path: '65002' }, devs, 0, 1), '非最佳路径不算收敛');
  const ports = { syslog: 15514, tftp: 15069, trap: 15162 };
  const states = { syslog: '运行中 :15514（UDP）', trap: '运行中 :15162', tftp: '运行中 :15069' };
  ok(servicesReady(states, ports), '三个服务同时运行且端口正确');
  for (const trap of ['', '未运行 :15162', '端口占用', '运行中 :151620', states.tftp]) {
    ok(!servicesReady({ ...states, trap }, ports), 'Trap 缺失或端口异常不能通过 ' + trap);
  }
  const row = ['✓ 成功', 'R1', '192.0.2.1', 'SSH', '5 条'];
  ok(inspectPassed([row], row[2], 1), '精确核对成功行');
  ok(!inspectPassed([], row[2], 0) && !inspectPassed([row], row[2], 2), '空结果或部分完成不能通过');
  ok(!inspectPassed([row, ['✕ 失败', 'R2', row[2], 'SSH', '0 条']], row[2], 2), '单行成功不能掩盖其他失败');
  ok(!inspectPassed([row], '192.0.2.10', 1), '相似地址不能替代目标地址');
  const output = { 'uname -a': 'Linux router 6.8.0', uptime: '12:30:01 up 1 day, load average: 0.1',
    'free -m': 'Mem: 1024 512', 'df -h': '/dev/root 10G 1G 9G 10% /' };
  ok(inspectOutput(output), '四条实际输出与各自命令对应');
  for (const key of Object.keys(output)) {
    ok(!inspectOutput({ ...output, [key]: key }), key + ' 只有回显时不能通过');
  }
};
