// @ts-check
'use strict';
// 真机验收的纯判定逻辑。单元测试注入失败样本，防止界面提示、回显或空集合被当成成功。
function checkSelection(raw, allowed, argv = process.argv) {
  const pos = argv.indexOf('--only');
  if (pos >= 0 && (!argv[pos + 1]?.trim() || argv[pos + 1].startsWith('--'))) return false;
  if (argv.some(a => a.startsWith('--only=')) || argv.lastIndexOf('--only') !== pos) return false;
  return !raw || raw.split(',').every(x => allowed.includes(x.trim()));
}

function exitCode(pass, fail, skipped) {
  if (fail) return 1;
  return pass > 0 && !skipped ? 0 : 2;
}

// 固定线形实验拓扑 R1—R2—R3，既要核对来源，也要核对中间 AS。
function routeMatches(route, devices, source, target) {
  if (!route?.valid || !route.bestpath || typeof route.path !== 'string') return false;
  const step = source < target ? 1 : -1;
  const path = [];
  for (let i = source; i !== target; i += step) path.push(devices[i + step].as);
  return route.path.trim().replace(/\s+/g, ' ') === path.join(' ');
}

function servicesReady(states, ports) {
  return ['syslog', 'trap', 'tftp'].every(k =>
    new RegExp('^运行中\\s*:\\s*' + ports[k] + '(?!\\d)').test(String(states[k] || '').trim()));
}

function inspectPassed(rows, host, count) {
  return count > 0 && rows.length === count && rows.every(row =>
    row[0] === '✓ 成功' && row[2] === host && row[3] === 'SSH' && /^[1-9]\d* 条$/.test(row[4]));
}

// 从“查看”弹窗的分节结果验证，不接受只有命令回显或成功标题的空输出。
function inspectOutput(outputs) {
  return /^Linux\s+\S+\s+\d+\.\d+/m.test(outputs['uname -a'] || '') &&
    /\d+:\d+:\d+.*(?:load average|平均负载)/i.test(outputs.uptime || '') &&
    /^(?:Mem|内存)[:：]\s*\d+/m.test(outputs['free -m'] || '') &&
    /\d+%\s+\/(?:\s|$)/m.test(outputs['df -h'] || '');
}

module.exports = { checkSelection, exitCode, routeMatches, servicesReady, inspectPassed, inspectOutput };
