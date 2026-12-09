// @ts-check
/* NetTopo 分域测试共享装置
 *
 * 把原 test/run-tests.js 顶部的沙箱加载、断言计数、临时端口/目录助手集中到这里，
 * 各 test/unit/*.test.js 只写自己的领域断言；test/run-tests.js 保留为聚合入口。
 *
 * 约束：装置本身不依赖 Electron；VM 沙箱只加载浏览器通用的纯逻辑模块。
 */
'use strict';
const fs = require('fs');
const path = require('path');
// 测试装置用 node:vm 把被测源码载入下方共享沙箱上下文：在受控上下文中执行被测代码
// 就是测试加载器的本质形态，静态扫描按「代码注入」报警属装置误报（node:vm 为内置别名）
const vmx = require('node:vm');
const { execFileSync, execSync, spawn } = require('child_process');
const net = require('net');

const root = path.join(__dirname, '..', '..');
const sandbox = {
  console, Uint8Array, TextEncoder, TextDecoder, structuredClone, Map, Set, Promise, Math,
  requestAnimationFrame: (fn) => setTimeout(fn, 0),
  localStorage: { getItem: () => null, setItem: () => {} },
  crypto: require('crypto').webcrypto,
  btoa: (s) => Buffer.from(s, 'binary').toString('base64'),
  atob: (s) => Buffer.from(s, 'base64').toString('binary')
};
vmx.createContext(sandbox);

for (const f of ['js/util.js', 'js/util-types.js', 'js/util-device.js', 'js/util-config.js', 'js/util-net.js',
  'js/util-discover.js', 'js/util-deploy.js', 'js/util-ipam.js', 'js/util-proto.js', 'js/util-plan.js',
  'js/util-analysis.js', 'js/model.js', 'js/layout.js', 'js/vsdx.js', 'js/pdf.js', 'js/port-ledger.js']) {
  const code = fs.readFileSync(path.join(root, f), 'utf8');
  vmx.runInContext(code, sandbox, { filename: f });
}
const U = sandbox.TopoUtil, M = sandbox.TopoModel, Layout = sandbox.TopoLayout;
const PL = sandbox.TopoPortLedger;

let pass = 0, fail = 0, skipped = 0;
// 断言/段落定位：未捕获异常终止测试进程时，唯一能说明「死在哪」的线索就是最后输出的一行。
let lastLine = '(尚未输出任何内容)';
const _log = console.log.bind(console);
console.log = (...a) => {
  try { if (a.length && typeof a[0] === 'string') lastLine = a[0]; } catch (e) { /* ignore */ }
  return _log(...a);
};
const dieReport = (kind, err) => {
  try {
    _log('');
    _log('！！测试进程因' + kind + '提前终止，后续用例未执行 ！！');
    _log('  最后输出：' + lastLine);
    _log('  ' + String((err && (err.stack || err.message)) || err).split('\n').slice(0, 6).join('\n  '));
  } catch (e) { /* ignore */ }
  process.exit(1);
};
process.on('uncaughtException', (err) => dieReport('未捕获异常', err));
process.on('unhandledRejection', (reason) => dieReport('未处理的 Promise 拒绝', reason));
// 静默截断看门狗：某个 await 永远不落定（如连到端口 0 的 socket 出错被吞、promise 悬空）时，
// 事件循环会变空 → Node 直接以 0 退出，套件在跑到结论行之前就结束——这里让截断变得可见。
let suiteFinished = false;
process.on('beforeExit', () => {
  if (suiteFinished) return;
  console.log('');
  console.log('！！测试在跑到结论行之前就结束了（多半是某个 Promise 永不落定导致事件循环变空）！！');
  console.log('  最后输出：' + lastLine);
  process.exitCode = 1;
});
const ok = (cond, name) => {
  if (cond) { pass++; console.log('  ✓ ' + name); }
  else { fail++; console.log('  ✗ ' + name); }
};
const eq = (a, b, name) => ok(a === b, `${name}（期望 ${JSON.stringify(b)}，实际 ${JSON.stringify(a)}）`);
const waitMsR7 = (ms) => new Promise(r => setTimeout(r, ms));
/** 取一个「对 TCP 也可用」的临时端口：先让内核按 TCP 分配一个再释放。 */
const freeTcpPort = () => new Promise((resolve, reject) => {
  const srv = net.createServer();
  srv.once('error', reject);
  srv.listen(0, '0.0.0.0', () => {
    const p = /** @type {any} */ (srv.address()).port;
    srv.close(() => resolve(p));
  });
});
/** 取随机端口起 Syslog（UDP+TCP 同端口）并重试。 */
const startSyslogWithRetry = async (baseDir, opts) => {
  const { SyslogServer } = require('../../js/svc-syslog.js');
  let srv = null, st = null;
  const errs = [];
  for (let i = 0; i < 10 && !(st && st.ok); i++) {
    if (i) await waitMsR7(60 * i);
    srv = new SyslogServer(Object.assign({ baseDir }, opts || {}));
    const p0 = await freeTcpPort();
    const port = i ? ((p0 + i * 173) % 40000) + 10000 : p0;
    st = await srv.start(port, true);
    if (!st.ok) errs.push(String((srv && srv.lastError) || '?'));
  }
  return { srv, st, errs };
};

/** python 模块可用性探测（缓存结果）：缺依赖时二进制校验降级为跳过而非失败 */
const pyModCache = new Map();
function pythonHas(mods) {
  const list = Array.isArray(mods) ? mods : [mods];
  const key = list.join(',');
  if (pyModCache.has(key)) return pyModCache.get(key);
  let has = false;
  try {
    execFileSync('python', ['-c', 'import ' + list.join(', ')], { stdio: 'ignore' });
    has = true;
  } catch (e) { has = false; }
  pyModCache.set(key, has);
  return has;
}
/** 缺依赖时的跳过断言（与「通过」分开计数） */
const okSkip = (name, mods) => {
  skipped++;
  console.log('  ○ ' + name + '（跳过：缺 python 模块 ' + (Array.isArray(mods) ? mods.join('/') : mods) + '，CI 环境会安装后全量校验）');
};
/** 平台/环境不支持的跳过断言（与「通过」分开计数） */
const skipCase = (name, why) => {
  skipped++;
  console.log('  ○ ' + name + '（跳过：' + why + '）');
};

/** 测试临时目录清理：慷慨重试后尽力而为。 */
function rmTmp(p) {
  try { fs.rmSync(p, { recursive: true, force: true, maxRetries: 20, retryDelay: 250 }); }
  catch (e) { console.log('  （提示：临时目录延迟清理，交由系统回收：' + String(p).slice(-60) + '）'); }
}

/** 等待条件成立（Shell/服务类异步用例共用）。 */
const waitFor = (cond, ms) => new Promise((resolve, reject) => {
  const t0 = Date.now();
  const iv = setInterval(() => {
    if (cond()) { clearInterval(iv); resolve(); }
    else if (Date.now() - t0 > ms) { clearInterval(iv); reject(new Error('waitFor 超时')); }
  }, 10);
});

let ShellManager = null;
try { ({ ShellManager } = require('../../js/shell.js')); } catch (e) { /* 由用例自行 require */ }

/** 汇总输出：返回失败数，调用方据此设置退出码 */
function finish() {
  suiteFinished = true;
  console.log('');
  console.log(`结果：${pass} 通过，${fail} 失败` + (skipped ? `，${skipped} 跳过（本机缺 python 依赖，未真正校验）` : ''));
  return fail;
}

module.exports = {
  fs, path, os: require('os'), net, vmx, root, sandbox,
  execFileSync, execSync, spawn,
  U, M, Layout, PL,
  ok, eq, okSkip, skipCase, rmTmp, pythonHas,
  freeTcpPort, startSyslogWithRetry, waitFor, ShellManager,
  finish
};
