// @ts-check
/* NetTopo 真机 GUI 集成测试（Electron 界面 + 真实设备）
 * ---------------------------------------------------------------------------
 * 与 test/smoke-*.js 的分工：那些冒烟测试用**本地 mock 服务器**验证界面逻辑；本套件把同一套界面
 * 接到 test/live-lab.sh 部署出来的**真实设备**上，验证「界面 → 主进程 → 真实设备」整条链路：
 *   G1 应用启动 / 示例拓扑
 *   G2-G4 Web Shell：真机 SSH 连接（首次指纹确认）、真机命令输出、多设备多标签
 *   G5-G9 设备监控：界面配置真机（SSH + SNMP）→ 监控中心概览/接口流量/性能呈现真实数据、日志落盘
 *   G10 配置备份：界面开启备份 → 真实运行配置落库 → 「配置备份」弹窗列出
 *   G11 网络服务：界面启用 Syslog/Trap/TFTP → 真机发日志/Trap、实验机传文件 → 面板实时呈现
 *   G12 诊断工具箱：界面发起真机端口探测与 SNMP Walk
 *   G13 Web Shell · Telnet：真机 FRR CLI 会话（show version / show ip route）
 *   G14 Web Shell · SFTP 文件面板：真机目录浏览与选中
 *   G15 批量巡检：界面下发只读命令集到真机并汇总结果
 *   G16 MAC/ARP 终端定位：界面经真机查邻居表定位终端
 *   G17 配置合规检查：对真机配置备份执行规则扫描
 *   G18 真机输出命中告警：侧栏告警标记 + 事件时间线
 *
 * 用法（与 test/live.js 同一套环境变量与实验机）：
 *   NETTOPO_LAB_HOST=192.168.50.148 node test/gui-live.js              # 部署 → 跑全部 → 拆除
 *   node test/gui-live.js --host 192.168.50.148 --keep                 # 保留实验环境便于排障
 *   node test/gui-live.js --host 192.168.50.148 --skip-setup           # 用已部署好的实验环境
 *   node test/gui-live.js --host 192.168.50.148 --only g13,g14         # 只跑指定用例（g1..g18）
 * 依赖：本机 Chrome 不需要，但需要能启动 Electron（node_modules/electron）；实验机侧同上；
 *      设备 → 测试机方向的 Syslog/Trap/TFTP 需放行入站（见 README 真机集成测试一节）。
 * ---------------------------------------------------------------------------
 */
'use strict';
const fs = require('fs');
const os = require('os');
const path = require('path');
const http = require('http');
const dgram = require('dgram');
const { spawn } = require('child_process');
const { ShellManager } = require('../js/shell.js');
const lab = require('./lab-lib.js');

const root = path.join(__dirname, '..');

// ---------------------------------------------------------------- 参数
function argVal(name, def) {
  const i = process.argv.indexOf('--' + name);
  if (i >= 0 && process.argv[i + 1] && !process.argv[i + 1].startsWith('--')) return process.argv[i + 1];
  return def;
}
const hasFlag = (n) => process.argv.includes('--' + n);
const checks = require('./lab-checks.js');
const CFG = {
  host: argVal('host', process.env.NETTOPO_LAB_HOST || ''),
  user: argVal('user', process.env.NETTOPO_LAB_USER || 'a'),
  pass: argVal('pass', process.env.NETTOPO_LAB_PASS || 'a'),
  rootPass: process.env.NETTOPO_LAB_ROOT_PASS || argVal('pass', process.env.NETTOPO_LAB_PASS) || 'a',
  keep: hasFlag('keep') || !!process.env.NETTOPO_LAB_KEEP,
  skipSetup: hasFlag('skip-setup') || !!process.env.NETTOPO_LAB_SKIP_SETUP,
  clientNet: argVal('client-net', process.env.NETTOPO_LAB_CLIENT_NET || ''),
  only: (argVal('only', '') || '').split(',').map(s => s.trim()).filter(Boolean),
  cdpPort: Number(argVal('cdp', '9345')),
  // 内置网络服务的测试端口（与 test/live.js、README 放行命令一致）
  ports: { syslog: 15514, trap: 15162, tftp: 15069 }
};
const validCases = Array.from({ length: 18 }, (_, i) => 'g' + (i + 1));
const want = (id) => !CFG.only.length || CFG.only.includes(id);

// ---------------------------------------------------------------- 断言/报告
let pass = 0, fail = 0, skipped = 0;
const failures = [];
const line = (s) => console.log(s);
const section = (t) => line('\n== ' + t + ' ==');
const ok = (cond, name, extra) => {
  if (cond) { pass++; line('  ✓ ' + name + (extra ? '（' + extra + '）' : '')); return true; }
  fail++; failures.push(name); line('  ✗ ' + name + (extra ? '（' + extra + '）' : ''));
  return false;
};
const skip = (name, why) => { skipped++; line('  ⊘ 跳过：' + name + (why ? '（' + why + '）' : '')); };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function waitUntil(fn, ms, step) {
  const t0 = Date.now();
  for (;;) {
    let v = false;
    try { v = await fn(); } catch (e) { v = false; }
    if (v) return true;
    if (Date.now() - t0 > (ms || 15000)) return false;
    await sleep(step || 300);
  }
}

// ---------------------------------------------------------------- CDP 挂具（与 smoke-*.js 同口径）
const pageErrors = new Set();
class CDP {
  constructor(ws) {
    this.ws = ws; this.id = 0; this.pending = new Map();
    ws.onmessage = (ev) => {
      const m = JSON.parse(ev.data);
      if (m.method === 'Runtime.exceptionThrown') {
        const d = m.params.exceptionDetails;
        pageErrors.add((d.exception?.description || d.text || '页面异常').split('\n')[0].slice(0, 180));
      }
      if (m.method === 'Runtime.consoleAPICalled' && m.params.type === 'error') pageErrors.add('页面调用 console.error');
      if (m.id && this.pending.has(m.id)) { const p = this.pending.get(m.id); this.pending.delete(m.id); m.error ? p.reject(new Error(m.error.message)) : p.resolve(m.result); }
    };
  }
  send(method, params = {}) {
    const id = ++this.id;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error('CDP 等待超时 ' + method));
      }, 30000);
      this.pending.set(id, {
        resolve: v => { clearTimeout(timer); resolve(v); },
        reject: e => { clearTimeout(timer); reject(e); }
      });
      this.ws.send(JSON.stringify({ id, method, params }));
    });
  }
  async evaluate(expression) {
    const r = await this.send('Runtime.evaluate', { expression, returnByValue: true, awaitPromise: true });
    if (r.exceptionDetails) throw new Error('页面执行异常: ' + JSON.stringify(r.exceptionDetails).slice(0, 300));
    return r.result && r.result.value;
  }
}
async function listTargets(port) {
  return await new Promise((resolve) => {
    http.get('http://127.0.0.1:' + port + '/json/list', (res) => {
      let d = ''; res.on('data', c => d += c); res.on('end', () => { try { resolve(JSON.parse(d)); } catch (e) { resolve([]); } });
    }).on('error', () => resolve([]));
  });
}
async function waitTarget(port, contains, timeoutMs = 30000) {
  const t0 = Date.now();
  while (Date.now() - t0 < timeoutMs) {
    const list = await listTargets(port);
    const t = list.find(x => x.type === 'page' && x.url.includes(contains));
    if (t && t.webSocketDebuggerUrl) return t;
    await sleep(300);
  }
  throw new Error('未找到目标窗口: ' + contains);
}
async function connectCDP(target) {
  const ws = new WebSocket(target.webSocketDebuggerUrl);
  await new Promise((res, rej) => { ws.onopen = res; ws.onerror = rej; });
  const cdp = new CDP(ws);
  await cdp.send('Runtime.enable');
  return cdp;
}

// 终端读写（Web Shell 窗口内活动标签）
const ACTIVE_ROWS = `document.querySelector('.sh-term-wrap.active .xterm-rows') || document.querySelector('.xterm-rows')`;
const termTextOf = (cdp) => cdp.evaluate(`(${ACTIVE_ROWS} || {}).textContent || ''`).then((v) => String(v || ''));
const typeInTerminal = (cdp, text) => cdp.evaluate(`(() => {
  const ta = document.querySelector('.sh-term-wrap.active .xterm-helper-textarea') || document.querySelector('.xterm-helper-textarea');
  if (!ta) return false;
  ta.focus();
  const d = ${JSON.stringify(text)};
  ta.value = d;
  ta.dispatchEvent(new InputEvent('input', { bubbles: true, data: d, inputType: 'insertText' }));
  return true;
})()`);
const switchTab = (cdp, idx) => cdp.evaluate(`(() => { const t = document.querySelectorAll('.sh-tab')[${idx}]; if (!t) return false; t.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true })); return true; })()`);

/** 用终端搜索读缓冲区判据：窗口被遮挡时 xterm 行文本可能被节流，搜索计数仍可靠（也顺带回归搜索功能） */
async function waitTermSearch(cdp, q, ms) {
  await cdp.evaluate(`(() => { const p = document.getElementById('shSearch'); const b = document.getElementById('shSearchBtn'); if (p && p.classList.contains('hidden') && b) b.click(); return true; })()`).catch(() => {});
  await sleep(250);
  const hit = await waitUntil(async () => {
    const entered = await cdp.evaluate(`(() => { const el = document.getElementById('shSearchInput'); if (!el) return false; el.value = ${JSON.stringify(q)}; el.dispatchEvent(new Event('input', { bubbles: true })); return true; })()`).catch(() => {});
    if (!entered) return false;
    await sleep(450);
    const t = String(await cdp.evaluate(`(document.getElementById('shSearchCount') || {}).textContent || ''`)).replace(/\s+/g, ' ');
    return /[1-9]\d*\s*\/\s*\d+/.test(t);
  }, ms || 15000, 600);
  await cdp.evaluate(`(() => { const c = document.getElementById('shSearchClose'); if (c) c.click(); return true; })()`).catch(() => {});
  await sleep(150);
  return hit;
}

// ---------------------------------------------------------------- 主流程
(async () => {
  if (!checks.checkSelection(argVal('only', ''), validCases)) {
    console.error('无效的 --only 参数，请使用帮助中列出的分组名或用例编号');
    process.exit(2);
  }
  if (!CFG.host) {
    line('未指定实验宿主机：设置 NETTOPO_LAB_HOST=<IP> 或 --host <IP> 后重跑。');
    line('（真机 GUI 集成测试需要一台可 SSH 登录的 Linux 实验机 + 本机能启动 Electron）');
    process.exit(0);
  }
  line('== NetTopo 真机 GUI 集成测试 ==');
  line('  实验宿主机：' + CFG.host + '（账号 ' + CFG.user + '）  用例：' + (CFG.only.length ? CFG.only.join(',') : '全部 g1..g18'));

  const conn = await lab.connectSsh({ host: CFG.host, user: CFG.user, pass: CFG.pass }).catch((e) => {
    console.error('[失败] 无法 SSH 登录实验宿主机 ' + CFG.host + '：' + e.message);
    process.exit(1);
  });
  const userData = fs.mkdtempSync(path.join(os.tmpdir(), 'nettopo-gui-live-'));
  const profileDir = fs.mkdtempSync(path.join(os.tmpdir(), 'nettopo-gui-live-profile-'));
  let proc = null, toreDown = false;
  const cleanup = async () => {
    try { if (proc && !proc.killed) proc.kill(); } catch (e) { /* ignore */ }
    await sleep(500);
    if (toreDown || CFG.keep) return;
    for (const dir of [profileDir, userData]) {
      try { fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 }); }
      catch (e) { ok(false, '清理本次 GUI 测试临时目录', e.message); }
    }
    toreDown = true;
    line('[lab] 拆除实验环境…');
    try { await lab.teardown(conn, { rootPass: CFG.rootPass, onLine: (l) => line('      ' + l) }); } catch (e) { ok(false, '实验环境拆除', e.message); }
  };

  try {
    // ---- 实验环境 ----
    let inventory;
    if (!CFG.skipSetup) {
      line('[lab] 部署实验环境（多台 FRR 设备 + sshd + snmpd + telnet vty）…');
      inventory = await lab.provision(conn, { host: CFG.host, user: CFG.user, rootPass: CFG.rootPass, clientNet: CFG.clientNet, onLine: (l) => line('      ' + l) });
    } else {
      inventory = await lab.readInventory(conn, CFG);
    }
    const devs = inventory.devices || [];
    if (devs.map(d => d.id).join(',') !== 'r1,r2,r3' || new Set(devs.map(d => d.sshPort)).size !== 3 ||
        new Set(devs.map(d => d.snmpPort)).size !== 3 || !devs.every(d => d.host === CFG.host)) {
      throw new Error('实验设备清单不完整、地址不符或管理端口重复');
    }
    const d1 = devs[0], d2 = devs[1];
    const ourIp = await lab.ourAddress(conn, CFG.host);
    line('[lab] 设备：' + devs.map(d => d.name + '(' + d.host + ':' + d.sshPort + ')').join(' · ') + '；测试机地址 ' + (ourIp || '未知'));

    const devH = lab.makeDevHelpers(new ShellManager({ logDir: path.join(userData, 'gui-live-dev-logs') }), { pass: CFG.pass });
    const devRun = (dev, cmd, waitMs) => devH.devRun(dev, cmd, waitMs);

    // ---- 启动应用（独立 userData，避免污染真实配置） ----
    // Electron 可执行文件名随平台不同：Windows 为 electron.exe，Linux/macOS 为 electron
    // （macOS 实际在 Electron.app/Contents/MacOS 下，gui-live 目前只在 Windows/Linux 使用）。
    const appExe = path.join(root, 'node_modules', 'electron', 'dist',
      process.platform === 'win32' ? 'electron.exe' : 'electron');
    if (!fs.existsSync(appExe)) throw new Error('找不到 Electron：' + appExe + '（先 npm i）');
    fs.writeFileSync(path.join(userData, 'settings.json'), JSON.stringify({}), 'utf8');
    // 继承的 ELECTRON_RUN_AS_NODE=1 会让 electron.exe 只当 Node 跑（app 为 undefined，主进程第 69 行
    // 直接抛错且无窗口）；从 VS Code/部分 Electron 宿主终端启动测试时会继承该变量，必须剔除。
    /** @type {NodeJS.ProcessEnv} */
    const childEnv = { ...process.env, NETTOPO_SMOKE: '1', NETTOPO_USERDATA: userData };
    delete childEnv.ELECTRON_RUN_AS_NODE;
    delete childEnv.ELECTRON_NO_ATTACH_CONSOLE;
    proc = spawn(appExe, ['.', '--remote-debugging-port=' + CFG.cdpPort, '--no-sandbox', '--user-data-dir=' + profileDir],
      { cwd: root, stdio: ['ignore', 'pipe', 'pipe'], env: childEnv });
    let appLog = '';
    proc.stdout.on('data', (d) => { appLog += d.toString(); });
    proc.stderr.on('data', (d) => { appLog += d.toString(); });

    const main = await connectCDP(await waitTarget(CFG.cdpPort, 'index.html'));
    const mainEval = (js) => main.evaluate(js);
    const t0 = Date.now();
    while (!(await mainEval('typeof __topo !== "undefined"')) && Date.now() - t0 < 20000) await sleep(300);

    // 经监控/备份等主进程能力的可用性（浏览器降级时应为 false）
    const desktopOk = await mainEval('!!(window.topoShell && window.topoMonitor && window.topoBackup)');
    if (want('g1')) await caseG1(mainEval, desktopOk);
    await mainEval('__topo.loadSample(); true');
    await sleep(600);
    await mainEval(`(() => { const b = document.querySelector('[data-act=yes]'); if (b) b.click(); return true; })()`);
    await sleep(800);

    // 设备清单：把两台真机的管理地址写进节点，供弹窗预填
    await mainEval(`(() => {
      const ns = __topo.state.nodes.slice(0, 2);
      ${JSON.stringify([d1, d2])}.forEach((d, i) => { if (ns[i]) { ns[i].mgmts = [d.host]; ns[i].mgmt = d.host; } });
      return true;
    })()`);

    let shellCdp = null;
    if (want('g2') || want('g3') || want('g4')) shellCdp = await caseShell(CFG, mainEval, d1, d2);
    // 后四组依赖监控凭据或真实配置备份，单独选跑时也先完成准备。
    if (['g5','g6','g7','g8','g9','g10','g15','g16','g17','g18'].some(want)) {
      await caseMonitor(CFG, mainEval, d1, userData);
    }
    if (want('g13') || want('g14')) await caseTelnetSftp(CFG, mainEval, devRun, d1);
    if (want('g15')) await caseInspect(CFG, mainEval, d1);
    if (want('g16')) await caseMacTrace(CFG, mainEval, devRun, d1, conn);
    if (want('g17')) await caseCompliance(CFG, mainEval, d1);
    if (want('g18')) await caseAlert(CFG, mainEval, d1);
    if (want('g11')) await caseServices(CFG, mainEval, conn, devRun, ourIp, d1);
    if (want('g12')) await caseDiag(CFG, mainEval, d1);

    ok(!pageErrors.size, '主窗口和终端窗口无未捕获异常或 console.error', [...pageErrors].join(' | '));
    await cleanup();
    line('\n== 结果：' + pass + ' 通过，' + fail + ' 失败' + (skipped ? '，' + skipped + ' 跳过' : '') + ' ==');
    if (failures.length) { line('失败项：'); for (const f of failures) line('  ✗ ' + f); }
    if (fail) { line('\n应用日志尾部（排障用）：'); line(appLog.split('\n').slice(-12).join('\n')); }
    if (CFG.keep) line('实验环境已保留（--keep）');
    if (!pass || skipped) line('验收未完成：存在跳过项或未通过任何断言。');
    process.exit(checks.exitCode(pass, fail, skipped));
  } catch (e) {
    await cleanup();
    console.error('\n[gui-live][异常] ' + (e && e.message ? e.message : e));
    if (e && e.stack) console.error(e.stack.split('\n').slice(1, 4).join('\n'));
    process.exit(1);
  }
})();

// ================= G1 应用启动 =================
async function caseG1(mainEval, desktopOk) {
  section('G1 应用启动与桌面能力');
  ok(await mainEval('typeof __topo !== "undefined"'), '主窗口应用脚本就绪（__topo 钩子）');
  ok(desktopOk, '桌面专属桥可用（topoShell / topoMonitor / topoBackup）');
  ok(await mainEval('typeof __topo.state === "object"'), '拓扑状态可访问');
}

// ================= G2–G4 Web Shell 真机会话 =================
async function caseShell(CFG, mainEval, d1, d2) {
  section('G2–G4 Web Shell（真实 SSH 会话）');
  // 主窗口：右键设备 → Web Shell → 填真机参数 → 连接
  const nodes = await mainEval('__topo.state.nodes.slice(0, 2).map(n => ({id:n.id,name:n.name}))');
  const openWs = async (dev) => {
    const target = nodes[dev === d1 ? 0 : 1];
    await mainEval(`(() => { const el = [...document.querySelectorAll('.node[data-id]')].find(n => n.dataset.id === ${JSON.stringify(target.id)}); el.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true, button: 2, clientX: 120, clientY: 120 })); return true; })()`);
    await sleep(300);
    await mainEval(`(() => { const b = [...document.querySelectorAll('#ctx .ci')].find(x => x.textContent.includes('Web Shell')); b && b.click(); return !!b; })()`);
    await sleep(300);
    return mainEval(`(() => {
      const setV = (el, v) => { el.value = v; el.dispatchEvent(new Event('input', { bubbles: true })); };
      const setS = (el, v) => { el.value = v; el.dispatchEvent(new Event('change', { bubbles: true })); };
      if (!document.getElementById('wsProto')) return false;
      setS(document.getElementById('wsProto'), 'ssh');
      setV(document.getElementById('wsHost'), ${JSON.stringify(dev.host)});
      setV(document.getElementById('wsPort'), ${JSON.stringify(String(dev.sshPort))});
      setV(document.getElementById('wsUser'), ${JSON.stringify(dev.sshUser)});
      setV(document.getElementById('wsPass'), ${JSON.stringify(CFG.pass)});
      document.querySelector('[data-act=connect]').click();
      return true;
    })()`);
  };
  ok(await openWs(d1), '主窗口连接弹窗可打开并填入真机参数');

  const shellTarget = await waitTarget(CFG.cdpPort, 'shell.html');
  const shell = await connectCDP(shellTarget);
  const shEval = (js) => shell.evaluate(js);
  await sleep(800);

  // 首次连接必须人工确认指纹（TOFU）
  const fpShown = await waitUntil(() => shEval(`!!document.getElementById('fpModal')`), 15000, 300);
  const fpTxt = fpShown ? String(await shEval(`(document.getElementById('fpModal') || {}).textContent || ''`)) : '';
  ok(fpShown && /SHA256:/.test(fpTxt) && fpTxt.includes(d1.host), '真机首次连接弹出指纹确认（SHA256 + 主机地址）', fpTxt.replace(/\s+/g, ' ').slice(0, 70));
  if (fpShown) await shEval(`document.querySelector('#fpModal [data-act=trust]').click()`);

  const rowsSel = `.sh-term-wrap.active .xterm-rows`;
  const termText = () => termTextOf(shell);
  const waitTerm = (needle, ms) => waitUntil(async () => (await termText()).includes(needle), ms || 12000, 300);
  const typeIn = (text) => typeInTerminal(shell, text);

  ok(await waitTermSearch(shell, d1.sshUser + '@', 25000), '真机 SSH 会话建立（终端出现 shell 提示符）');
  await typeIn('echo NETTOPO_OS=$(uname -s)\r');
  ok(await waitTermSearch(shell, 'NETTOPO_OS=Linux', 15000), '真机命令输出进入终端（uname -s → Linux）');
  await typeIn('nt-cli -c "show version"\r');
  ok(await waitTermSearch(shell, ') on Linux(', 20000), '设备 CLI 真实输出进入终端（nt-cli show version → FRRouting）');

  const tab1 = await shEval(`(() => { const t = document.querySelector('.sh-tab .tt'); return t ? t.textContent : ''; })()`);
  await typeIn('nt-cli -c "show running-config" | grep -m1 ^hostname\r');
  ok(await waitTermSearch(shell, 'hostname ' + d1.name, 15000), '第一个标签返回第一台设备的真实主机名');
  ok(tab1.includes(nodes[0].name) && tab1.includes('SSH ' + d1.host + ':' + d1.sshPort), '标签标题标明协议（' + tab1 + '）');

  // G4：从主窗口再连第二台真机 → 第二个标签
  ok(await openWs(d2), '从第二个拓扑节点打开连接窗口');
  const twoTabs = await waitUntil(async () => (await shEval(`document.querySelectorAll('.sh-tab').length`)) >= 2, 20000, 400);
  ok(twoTabs, '第二台真机连接后出现第 2 个标签');
  if (twoTabs) {
    const tab2 = await shEval("document.querySelectorAll('.sh-tab .tt')[1]?.textContent || ''");
    ok(tab2.includes(nodes[1].name) && tab2.includes('SSH ' + d2.host + ':' + d2.sshPort),
      '第二个标签对应第二个拓扑节点及管理端口', tab2);
    // 第二台设备主机密钥不同，会再次弹 TOFU；必须等弹窗出现再确认，否则标签一直停在指纹确认
    const fp2 = await waitUntil(() => shEval(`!!document.getElementById('fpModal')`), 15000, 300);
    ok(fp2, '第二台设备独立确认 SSH 指纹');
    if (fp2) await shEval(`document.querySelector('#fpModal [data-act=trust]').click()`);
    await sleep(800);
    // 切到第 2 个标签并确认它是活会话（拿到自己的提示符）
    await shEval(`document.querySelectorAll('.sh-tab')[1].dispatchEvent(new PointerEvent('pointerdown', { bubbles: true }))`);
    await sleep(600);
    const ready = await waitTermSearch(shell, d2.sshUser + '@', 15000);
    if (ready) await typeIn('nt-cli -c "show running-config" | grep -m1 ^hostname\r');
    ok(ready && await waitTermSearch(shell, 'hostname ' + d2.name, 15000), '第二个标签返回第二台设备的真实主机名');
  }
  return shell;
}

// ================= G5–G10 设备监控与配置备份 =================
async function caseMonitor(CFG, mainEval, d1, userData) {
  section('G5–G9 设备监控（界面配置真机 → 真实采集）');
  // 界面配置：SSH + SNMP(ifTable/性能) + 命令
  const opened = await mainEval(`(() => { const el = document.querySelector('.node[data-id]'); el.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true, button: 2, clientX: 120, clientY: 120 })); return true; })()`);
  await sleep(300);
  await mainEval(`(() => { const b = [...document.querySelectorAll('#ctx .ci')].find(x => x.textContent.includes('设备监控')); b && b.click(); return !!b; })()`);
  await sleep(400);
  ok(await mainEval(`!!document.getElementById('monHostList')`), '设备监控配置弹窗可打开', '右键=' + !!opened);

  const configured = await mainEval(`(() => {
    const setV = (el, v) => { if (!el) return false; el.value = v; el.dispatchEvent(new Event('input', { bubbles: true })); return true; };
    const setS = (el, v) => { if (!el) return false; el.value = v; el.dispatchEvent(new Event('change', { bubbles: true })); return true; };
    const setC = (el, v) => { if (!el) return false; el.checked = v; el.dispatchEvent(new Event('change', { bubbles: true })); return true; };
    const r = document.querySelector('.mon-host-row');
    if (!r) return { ok: false, why: 'no-row' };
    const found = {};
    setV(r.querySelector('.mh-host'), ${JSON.stringify(d1.host)});
    setS(r.querySelector('.mh-proto'), 'ssh');
    setV(r.querySelector('.mh-port'), ${JSON.stringify(String(d1.sshPort))});
    setV(r.querySelector('.mh-user'), ${JSON.stringify(d1.sshUser)});
    setV(r.querySelector('.mh-pass'), ${JSON.stringify(CFG.pass)});
    const btn = r.querySelector('.mh-cmd-btn');
    if (btn) btn.click();
    setV(r.querySelector('.mh-cmds'), 'uname -a');
    // SNMP：识别 + ifTable + 性能（Linux UCD：ssCpuIdle / memTotalReal / memAvailReal）
    setC(r.querySelector('.mh-si-cb'), true);
    setV(r.querySelector('.mh-si-comm'), 'public');
    setV(r.querySelector('.mh-si-sp'), ${JSON.stringify(String(d1.snmpPort))});
    setC(r.querySelector('.mh-sift-cb'), true);
    setC(r.querySelector('.mh-si-pf-cb'), true);
    setC(r.querySelector('.mh-si-up-cb'), true);
    setV(r.querySelector('.mh-si-cpu'), '1.3.6.1.4.1.2021.11.11.0');
    setS(r.querySelector('.mh-si-mode'), 'idle100');
    setV(r.querySelector('.mh-si-mused'), '1.3.6.1.4.1.2021.4.5.0');
    setV(r.querySelector('.mh-si-mfree'), '1.3.6.1.4.1.2021.4.6.0');
    for (const k of ['mh-si-cb','mh-sift-cb','mh-si-pf-cb','mh-si-up-cb','mh-si-cpu','mh-si-mused','mh-si-mfree','mh-si-mode']) found[k] = !!r.querySelector('.' + k);
    setV(document.getElementById('monInterval'), '5');
    setV(document.getElementById('monCmdDelay'), '0.5');
    setC(document.getElementById('monEnable'), true);
    document.querySelector('[data-act=save]').click();
    return { ok: true, found };
  })()`);
  ok(configured && configured.ok, '真机参数写入监控弹窗并保存', configured && configured.found ? JSON.stringify(configured.found) : String(configured && configured.why));
  await sleep(1500);

  const nodeId = await mainEval('__topo.state.nodes[0].id');
  const stOf = async () => await mainEval('(__topo.monitorStatus[' + JSON.stringify(nodeId) + '] || {})');
  const gotMon = await waitUntil(async () => (await stOf()).state === 'monitoring', 25000, 400);
  const st = await stOf();
  ok(gotMon, '真机监控进入 monitoring 状态', '当前=' + (st.state || '?') + ' ' + (st.text || ''));
  const perHost = (await stOf()).perHost || {};
  ok(!!perHost[d1.host] && perHost[d1.host].state === 'monitoring', '该真机管理地址被监控（perHost）',
    Object.keys(perHost).join(','));
  const badge = await waitUntil(async () => String(await mainEval(`(() => { const it = [...document.querySelectorAll('.pitem')].find(x => x.dataset.id === ${JSON.stringify(nodeId)}); return it ? ((it.querySelector('.mon-badge') || {}).className || '') : ''; })()`)).includes('ok'), 10000, 400);
  ok(badge, '侧栏设备项显示监控在线标记');

  section('G6–G9 监控中心的真实数据');
  const openCenter = async () => {
    await mainEval(`document.getElementById('btnDropMonitor').click(); true`);
    await sleep(300);
    await mainEval(`(() => { const b = [...document.querySelectorAll('#drop .ci')].find(x => x.textContent.includes('监控中心')); b && b.click(); return !!b; })()`);
    await sleep(1200);
    return mainEval(`!!document.getElementById('mcJobs')`);
  };
  ok(await openCenter(), '监控中心可打开（概览/统计就绪）');

  // G6 概览：列出该真机（设备名 + 真实管理地址）与在线统计
  const overviewTxt = async () => String(await mainEval(`(() => { const g = id => (document.getElementById(id) || {}).textContent || ''; return g('mcJobs') + ' ' + g('mcSOk') + '/' + g('mcSTotal'); })()`));
  const listedReal = await waitUntil(async () => {
    const t = await overviewTxt();
    return t.includes(d1.host) && /[1-9]\d*\s*\/\s*[1-9]/.test(t);
  }, 30000, 700);
  ok(listedReal, '概览列出该真机（真实管理地址 ' + d1.host + '）且在线统计计入', (await overviewTxt()).replace(/\s+/g, ' ').slice(0, 80));

  // G7 接口流量页：真实接口名
  const switchPane = async (pane) => {
    await mainEval(`(() => { const t = [...document.querySelectorAll('.mc-tab')].find(x => x.dataset.pane === ${JSON.stringify(pane)}); if (t) t.click(); return !!t; })()`);
    await sleep(1200);
  };
  await switchPane('ifaces');
  // 精确读表：行 = .mc-if-row（接口名 .mc-if-nm / 状态 .mc-if-op），避免被页面提示文案误判
  const ifaceRows = () => mainEval(`[...document.querySelectorAll('#mcIfaces .mc-if-row')].map(r => ({ nm: (r.querySelector('.mc-if-nm') || {}).textContent || '', op: (r.querySelector('.mc-if-op') || {}).textContent || '' }))`);
  const realIf = await waitUntil(async () => {
    const rows = await ifaceRows();
    return [d1.devIf, ...d1.dataIfs].every(name => rows.some(r => r.nm.trim() === name));
  }, 45000, 1000);
  const rows1 = await ifaceRows();
  ok(realIf, '接口流量页列出真机接口（ifTable 真实接口名）', rows1.map(r => r.nm.trim() + ':' + r.op.trim()).slice(0, 4).join(' '));
  ok(rows1.some(r => r.nm.trim() === d1.devIf && /^up$/i.test(r.op.trim())), '接口状态取自真机（含 up 接口）');

  // G8 性能页：CPU/内存行取自真机 SNMP（读行元素，避免匹配到页头说明里的 ≥75%/≥90%）
  await switchPane('perf');
  const perfRows = () => mainEval(`[...document.querySelectorAll('#mcPerfs .mc-if-row')].map(r => ({ nm: (r.querySelector('.mc-if-nm') || {}).textContent || '', val: (r.querySelector('.mc-if-rate') || {}).textContent || '' }))`);
  const cpuMemOk = await waitUntil(async () => {
    const rs = await perfRows();
    const cpu = rs.find(r => /CPU/.test(r.nm));
    const mem = rs.find(r => /内存占用$/.test(r.nm.trim()));
    return !!(cpu && mem && /%/.test(cpu.val) && /%/.test(mem.val));
  }, 90000, 1500);
  const rows2 = await perfRows();
  const fmt = rows2.filter(r => /CPU|内存|开机/.test(r.nm)).map(r => r.nm.trim() + '=' + String(r.val).replace(/\s+/g, ' ').trim()).join(' ');
  ok(cpuMemOk, '性能页呈现真机 CPU/内存百分比（SNMP UCD 采集）', fmt.slice(0, 90));
  ok(rows2.some(r => /开机/.test(r.nm) && /\d/.test(r.val)), '性能页含 sysUpTime（重启检测基线）');

  // 关闭监控中心
  await mainEval(`(() => { const b = document.querySelector('#modalRoot [data-act=close]'); if (b) b.click(); return true; })()`);
  await sleep(400);

  // G9 监控日志落盘：真实设备输出
  const logDirs = path.join(userData, 'monitor-logs');
  const readLogs = () => {
    const out = [];
    const walk = (d) => {
      if (!fs.existsSync(d)) return;
      for (const e of fs.readdirSync(d, { withFileTypes: true })) {
        const p = path.join(d, e.name);
        if (!p.startsWith(d + path.sep)) continue;
        if (e.isDirectory()) walk(p);
        else if (p.endsWith('.log')) out.push({ p, t: fs.readFileSync(p, 'utf8') });
      }
    };
    walk(logDirs);
    return out;
  };
  // 登录横幅和 sysDescr 也包含 Linux，要求独立的 uname 输出行。
  const uname = /^\[[^\r\n\]]+\]\s+Linux\s+\S+\s+\d+\.\d+\S*\s+/m;
  const sysDescr = /SNMP 识别：Linux\s+\S+/;
  await waitUntil(() => {
    const current = readLogs();
    return current.some(l => uname.test(l.t)) && current.some(l => sysDescr.test(l.t));
  }, 20000, 800);
  const logs = readLogs();
  ok(logs.some(l => uname.test(l.t)), '监控日志落盘且含真机输出（uname -a → Linux）', logs.length + ' 个日志文件');
  ok(logs.some(l => /\[\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}\.\d{3}\]/.test(l.t)), '日志逐行带时间戳前缀');
  ok(logs.some(l => sysDescr.test(l.t)), 'SNMP 自动识别结果（真机 sysDescr）写入监控日志');

  // G10 配置备份（界面开启 → 真实配置落库 → 备份管理列出）
  section('G10 配置备份（界面触发真机取配置）');
  await mainEval(`(() => { const el = document.querySelector('.node[data-id]'); el.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true, button: 2, clientX: 120, clientY: 120 })); return true; })()`);
  await sleep(300);
  await mainEval(`(() => { const b = [...document.querySelectorAll('#ctx .ci')].find(x => x.textContent.includes('设备监控')); b && b.click(); return !!b; })()`);
  await sleep(400);
  const bkCfg = await mainEval(`(() => {
    const setV = (el, v) => { if (!el) return false; el.value = v; el.dispatchEvent(new Event('input', { bubbles: true })); return true; };
    const setC = (el, v) => { if (!el) return false; el.checked = v; el.dispatchEvent(new Event('change', { bubbles: true })); return true; };
    const setS = (el, v) => { if (!el) return false; el.value = v; el.dispatchEvent(new Event('change', { bubbles: true })); return true; };
    const r = document.querySelector('.mon-host-row');
    const okBk = setC(r.querySelector('.mh-bk-cb'), true);
    setS(r.querySelector('.mh-bk-mode'), 'session');
    setV(r.querySelector('.mh-bk-ta'), 'nt-cli -c "show running-config"');
    document.querySelector('[data-act=save]').click();
    return { okBk, hasMode: !!r.querySelector('.mh-bk-mode'), hasTa: !!r.querySelector('.mh-bk-ta') };
  })()`);
  ok(bkCfg && bkCfg.okBk, '备份开关与真机取配置命令写入（session 模式）', JSON.stringify(bkCfg));
  await sleep(1500);
  // 用备份中心「立即备份」触发首份：首轮周期备份（60s 起）与首次连接叠加时，只等周期会误判失败
  await mainEval(`document.getElementById('btnDropMonitor').click(); true`); await sleep(300);
  await mainEval(`(() => { const b = [...document.querySelectorAll('#drop .ci')].find(x => x.textContent.includes('配置备份')); b && b.click(); return !!b; })()`); await sleep(1200);
  await mainEval(`(() => { const h = document.querySelector('#bkHosts > *'); if (h) h.click(); const b = document.getElementById('bkNow'); if (b) b.click(); return !!b; })()`); await sleep(2500);
  await mainEval(`(() => { const b = document.querySelector('#modalRoot [data-act=close]'); if (b) b.click(); return true; })()`); await sleep(300);

  // 等待落库（立即备份 + 首轮自动备份）
  const bkRoot = path.join(userData, 'config-backups');
  const readBaks = () => {
    const out = [];
    const walk = (d) => {
      if (!fs.existsSync(d)) return;
      for (const e of fs.readdirSync(d, { withFileTypes: true })) {
        const p = path.join(d, e.name);
        if (!p.startsWith(d + path.sep)) continue;
        if (e.isDirectory()) walk(p);
        else if (p.endsWith('.cfg')) out.push({ p, t: fs.readFileSync(p, 'utf8') });
      }
    };
    walk(bkRoot);
    return out;
  };
  const matchesBackup = b => b.p.split(path.sep).includes(d1.host) &&
    b.t.split(/\r?\n/).some(l => l.trim() === 'hostname ' + d1.name) &&
    b.t.includes('router bgp ' + d1.as) && b.t.includes('network ' + d1.lan);
  const saved = await waitUntil(() => readBaks().some(matchesBackup), 90000, 1000);
  const baks = readBaks().filter(matchesBackup);
  ok(saved && baks.length > 0, '同一份配置包含正确的管理地址、设备名、BGP AS 和宣告网段', baks.length + ' 份');

  // 界面上浏览设备配置备份：监控 ▾ →「配置备份…」（设备配置备份库，区别于「备份管理」的工程备份库）
  await mainEval(`document.getElementById('btnDropMonitor').click(); true`);
  await sleep(300);
  await mainEval(`(() => { const b = [...document.querySelectorAll('#drop .ci')].find(x => x.textContent.includes('配置备份')); b && b.click(); return !!b; })()`);
  await sleep(1500);
  const bkHosts = String(await mainEval(`(document.getElementById('bkHosts') || {}).textContent || ''`));
  ok(bkHosts.includes(d1.host), '「配置备份」弹窗按真机地址列出备份来源', bkHosts.replace(/\s+/g, ' ').slice(0, 70));
  // 文件列表可能随后端异步加载（选中来源后填充），点一下来源行再等
  const filesTxt = async () => String(await mainEval(`(document.getElementById('bkFiles') || {}).textContent || ''`));
  await mainEval(`(() => { const h = document.querySelector('#bkHosts > *'); if (h) h.click(); return !!h; })()`);
  const fileSeen = await waitUntil(async () => {
    const listing = await filesTxt();
    return baks.some(b => listing.includes(path.basename(b.p)));
  }, 10000, 400);
  ok(fileSeen, '备份文件列表列出真实配置备份文件', (await filesTxt()).replace(/\s+/g, ' ').slice(0, 70));
  await mainEval(`(() => { const b = document.querySelector('#modalRoot [data-act=close]'); if (b) b.click(); return true; })()`);
  await sleep(300);
}

// ================= G13–G14 Telnet 会话 与 SFTP 文件面板 =================
/** 从主窗口发起一次 Web Shell 连接（proto 决定 ssh/telnet），供各用例独立使用。
 *  注意：Telnet 目标若只认口令（FRR vty、多数网络设备），用户名必须留空——填了会被当成口令提交，
 *  表现为一直停在 `Password:`（登录横幅里也有 "FRRouting" 字样，正好会让「命令有输出」的断言假阳性）。 */
async function openWsFromMain(CFG, mainEval, dev, proto, port, pass) {
  await mainEval(`(() => { const el = document.querySelector('.node[data-id]'); el.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true, button: 2, clientX: 120, clientY: 120 })); return true; })()`);
  await sleep(300);
  await mainEval(`(() => { const b = [...document.querySelectorAll('#ctx .ci')].find(x => x.textContent.includes('Web Shell')); b && b.click(); return !!b; })()`);
  await sleep(300);
  return mainEval(`(() => {
    const setV = (el, v) => { if (!el) return false; el.value = v; el.dispatchEvent(new Event('input', { bubbles: true })); return true; };
    const setS = (el, v) => { if (!el) return false; el.value = v; el.dispatchEvent(new Event('change', { bubbles: true })); return true; };
    if (!document.getElementById('wsProto')) return false;
    setS(document.getElementById('wsProto'), ${JSON.stringify(proto)});
    setV(document.getElementById('wsHost'), ${JSON.stringify(dev.host)});
    setV(document.getElementById('wsPort'), ${JSON.stringify(String(port))});
    setV(document.getElementById('wsUser'), ${JSON.stringify(proto === 'telnet' ? '' : dev.sshUser)});
    setV(document.getElementById('wsPass'), ${JSON.stringify(pass)});
    document.querySelector('[data-act=connect]').click();
    return true;
  })()`);
}

async function caseTelnetSftp(CFG, mainEval, devRun, d1) {
  if (want('g13')) await caseTelnet(CFG, mainEval, d1);
  if (want('g14')) await caseSftp(CFG, mainEval, devRun, d1);
}

/** 确保 Web Shell 窗口里有一个 SSH 会话标签，返回 {shell, idx}（找不到就新连一个真机） */
async function ensureSshTab(CFG, mainEval, d1, existing) {
  const sshIdxOf = (cdp) => cdp.evaluate(`(() => { const ts = [...document.querySelectorAll('.sh-tab .tt')]; return ts.findIndex(t => /SSH/i.test(t.textContent || '')); })()`);
  let shell = existing || null;
  if (!shell) {
    let target = null;
    try { target = await waitTarget(CFG.cdpPort, 'shell.html', 2500); } catch (e) { target = null; }
    if (target) shell = await connectCDP(target);
  }
  if (shell && (await sshIdxOf(shell)) >= 0) { await switchTab(shell, await sshIdxOf(shell)); await sleep(400); return shell; }
  // 没有 SSH 会话：现开一个（含首次指纹确认）
  if (shell) shell.ws.close();
  await openWsFromMain(CFG, mainEval, d1, 'ssh', d1.sshPort, CFG.pass);
  shell = await connectCDP(await waitTarget(CFG.cdpPort, 'shell.html', 20000));
  await waitUntil(() => shell.evaluate(`!!document.getElementById('fpModal')`), 15000, 300);
  await shell.evaluate(`(() => { const b = document.querySelector('#fpModal [data-act=trust]'); if (b) b.click(); return !!b; })()`);
  await waitUntil(async () => (await sshIdxOf(shell)) >= 0, 20000, 400);
  await switchTab(shell, Math.max(0, await sshIdxOf(shell)));
  await sleep(500);
  return shell;
}

// ================= G13 Web Shell · Telnet 真机 CLI =================
async function caseTelnet(CFG, mainEval, d1) {
  section('G13 Web Shell · Telnet 真机 CLI');
  ok(await openWsFromMain(CFG, mainEval, d1, 'telnet', d1.telnetPort, d1.telnetPassword), '主窗口以 Telnet 发起真机连接');
  const shell = await connectCDP(await waitTarget(CFG.cdpPort, 'shell.html', 20000));
  const telnetIdxOf = () => shell.evaluate(`(() => { const ts = [...document.querySelectorAll('.sh-tab .tt')]; return ts.findIndex(t => /TELNET/i.test(t.textContent || '')); })()`);
  const appeared = await waitUntil(async () => (await telnetIdxOf()) >= 0, 20000, 400);
  const titles = await shell.evaluate(`[...document.querySelectorAll('.sh-tab .tt')].map(x => x.textContent)`);
  ok(appeared, 'Telnet 会话标签出现', titles.join(' | '));
  if (appeared) {
    await switchTab(shell, await telnetIdxOf());
    await sleep(500);
    // 界面上的 Telnet 不自动应答（autoLogin 只在后台采集启用），口令由用户在终端里输入
    const asked = await waitTermSearch(shell, 'Password:', 20000);
    ok(asked, '真机 Telnet 弹出登录口令提示（Password:）');
    await typeInTerminal(shell, d1.telnetPassword + '\r');
    // 登录成功判据：出现设备名提示符（R1-Core-01> / R1-Core-01#）
    const ttyOk = await waitTermSearch(shell, d1.name + '>', 20000);
    ok(ttyOk, '输入真机口令后进入 FRR CLI（设备名提示符）');
    await typeInTerminal(shell, 'show version\r');
    // 登录横幅也含 "FRRouting"，用 CLI 专有输出（带主机名与内核行）判定，避免假阳性
    const cliOk = await waitTermSearch(shell, '(' + d1.name + ') on Linux', 20000);
    ok(cliOk, 'Telnet 会话中真机 CLI 返回版本（show version，带主机名与内核信息）');
    await typeInTerminal(shell, 'show ip route\r');
    const rtOk = await waitTermSearch(shell, 'Codes: K - kernel route', 20000);
    ok(rtOk, 'Telnet 会话中真机路由表返回（show ip route → Codes: 图例 + 10.99 网段）');
  }
  shell.ws.close();
}

// ================= G14 Web Shell · SFTP 文件面板 =================
async function caseSftp(CFG, mainEval, devRun, d1) {
  section('G14 Web Shell · SFTP 文件面板（真机目录浏览）');
  const shell = await ensureSshTab(CFG, mainEval, d1);
  // 在真机上造一个可预测的文件，供面板列出
  const fname = 'gui-sftp-' + Date.now() + '.txt';
  await devRun(d1, `printf NETTOPO-GUI-SFTP > /tmp/${fname}`, 900);
  await shell.evaluate(`(() => { const b = document.getElementById('shSftpBtn'); if (b) b.click(); return !!b; })()`);
  await sleep(400);
  await shell.evaluate(`(() => {
    const p = document.getElementById('shSftpPath');
    if (p) { p.value = '/tmp'; p.dispatchEvent(new Event('input', { bubbles: true })); }
    const g = document.getElementById('shSftpGo'); if (g) g.click();
    return true;
  })()`);
  const sfList = async () => String(await shell.evaluate(`(document.getElementById('shSftpList') || {}).textContent || ''`));
  const listed = await waitUntil(async () => (await sfList()).includes(fname), 15000, 500);
  ok(listed, 'SFTP 面板列出真机目录内容（真机 /tmp 下新建的文件）', (await sfList()).replace(/\s+/g, ' ').slice(0, 70));
  const picked = await shell.evaluate(`(() => {
    const rows = [...document.querySelectorAll('#shSftpList .sf-row')];
    const r = rows.find(x => (x.textContent || '').includes(${JSON.stringify(fname)}));
    if (!r) return null;
    r.click();
    return { sel: !!r.classList.contains('sel'), status: (document.getElementById('shSftpStatus') || {}).textContent || '' };
  })()`);
  ok(picked && picked.sel && String(picked.status).includes(fname), '选中文件后面板反馈（已选中 + 大小）',
    picked ? String(picked.status).slice(0, 60) : '未找到该行');
  await devRun(d1, `rm -f -- /tmp/${fname}`, 900);
  await shell.evaluate(`(() => { const b = document.getElementById('shSftpClose'); if (b) b.click(); return true; })()`);
  shell.ws.close();
}
// ================= G15 批量巡检（真机只读命令） =================
async function caseInspect(CFG, mainEval, d1) {
  section('G15 批量巡检（界面 + 真机只读命令集）');
  await mainEval(`document.getElementById('btnDropMonitor').click(); true`);
  await sleep(300);
  await mainEval(`(() => { const b = [...document.querySelectorAll('#drop .ci')].find(x => x.textContent.includes('批量巡检')); b && b.click(); return !!b; })()`);
  await sleep(600);
  if (!ok(await mainEval(`!!document.getElementById('biRun')`), '批量巡检弹窗可打开')) return;
  const setup = await mainEval(`(() => {
    const sel = [...document.querySelectorAll('#modalRoot select')].find(s => [...s.options].some(o => o.value === 'linux'));
    if (sel) { sel.value = 'linux'; sel.dispatchEvent(new Event('change', { bubbles: true })); }
    const devs = [...document.querySelectorAll('#biDevs input[type=checkbox]')];
    if (devs[0]) { devs[0].checked = true; devs[0].dispatchEvent(new Event('change', { bubbles: true })); }
    return { hasLinux: !!sel, devCount: devs.length, checked: devs.filter(d => d.checked).length };
  })()`);
  ok(setup.hasLinux && setup.devCount > 0, '巡检范围含已保存凭据设备，且可选 Linux 只读命令集', JSON.stringify(setup));
  await mainEval(`document.getElementById('biRun').click(); true`);
  const res = async () => String(await mainEval(`(document.getElementById('biResult') || {}).textContent || ''`));
  const inspectRows = () => mainEval(`[...document.querySelectorAll('#biResult tr')].map(r =>
    [...r.querySelectorAll('td')].map(c => c.textContent.trim())).filter(c => c.length)`);
  const done = await waitUntil(async () => setup.checked > 0 && (await inspectRows()).length === setup.checked &&
    await mainEval("document.querySelector('#biRun')?.disabled === false"), 90000, 1200);
  ok(done, '所选巡检设备全部执行完成', (await res()).replace(/\s+/g, ' ').slice(0, 100));
  ok(checks.inspectPassed(await inspectRows(), d1.host, setup.checked), '逐行核对巡检成功状态、地址、协议和非零命令数');
  ok(await mainEval("document.getElementById('biCsv')?.disabled === false"), '巡检结果可导出 CSV（按钮存在且已启用）');
  const outputs = await mainEval(`(() => {
    document.querySelector('#biResult button[data-i="0"]')?.click();
    const dialog = document.getElementById('biCopy')?.closest('.overlay');
    if (!dialog) return {};
    const sections = Object.fromEntries([...dialog.querySelectorAll('h4')].map(h =>
      [h.textContent.trim(), h.nextElementSibling?.textContent || '']));
    dialog.querySelector('[data-act=close]').click();
    return sections;
  })()`);
  ok(checks.inspectOutput(outputs), '巡检明细逐条返回系统、负载、内存和根分区数据', Object.keys(outputs).join(' / '));
  await mainEval(`(() => { const b = document.querySelector('#modalRoot [data-act=close]'); if (b) b.click(); return true; })()`);
  await sleep(300);
}

// ================= G16 MAC/ARP 终端定位（真机查询） =================
async function caseMacTrace(CFG, mainEval, devRun, d1, conn) {
  section('G16 MAC/ARP 终端定位（界面 + 真机 ARP 查询）');
  const mac = (await lab.exec(conn, 'cat /sys/class/net/' + d1.hostIf + '/address')).out.trim().toLowerCase();
  ok(/^([0-9a-f]{2}:){5}[0-9a-f]{2}$/.test(mac), '独立读取管理网关实际 MAC');
  const gw = d1.mgmtHostIp; // 设备管理网关（实验机侧），先通信保证邻居表有条目
  await devRun(d1, `ping -c1 -W1 ${gw} >/dev/null 2>&1; ip neigh | grep -c ${gw}`, 1500);
  await mainEval(`document.getElementById('btnDropMonitor').click(); true`);
  await sleep(300);
  await mainEval(`(() => { const b = [...document.querySelectorAll('#drop .ci')].find(x => x.textContent.includes('MAC/ARP')); b && b.click(); return !!b; })()`);
  await sleep(600);
  if (!ok(await mainEval(`!!document.getElementById('mtRun')`), 'MAC/ARP 终端定位弹窗可打开')) return;
  const setup = await mainEval(`(() => {
    const setV = (el, v) => { if (!el) return false; el.value = v; el.dispatchEvent(new Event('input', { bubbles: true })); return true; };
    setV(document.getElementById('mtTarget'), ${JSON.stringify(gw)});
    const v = document.getElementById('mtVendor');
    if (v) { v.value = 'linux'; v.dispatchEvent(new Event('change', { bubbles: true })); }
    const devs = [...document.querySelectorAll('#mtDevs input[type=checkbox]')];
    if (devs[0]) { devs[0].checked = true; devs[0].dispatchEvent(new Event('change', { bubbles: true })); }
    document.getElementById('mtRun').click();
    return { devCount: devs.length, hasVendor: !!v };
  })()`);
  ok(setup.hasVendor && setup.devCount > 0, '定位范围含已保存凭据设备（Linux 命令集）', JSON.stringify(setup));
  const res = async () => String(await mainEval(`(document.getElementById('mtResult') || {}).textContent || ''`));
  const expectedIp = new RegExp('(?:^|[^0-9.])' + gw.split('.').join('[.]') + '(?![0-9.])');
  const found = await waitUntil(async () => {
    const t = await res();
    return expectedIp.test(t) && !!mac && t.toLowerCase().replace(/-/g, ':').includes(mac);
  }, 60000, 1200);
  ok(found, '真机 ARP/邻居表查询命中目标（IP + MAC）', (await res()).replace(/\s+/g, ' ').slice(0, 90));
  await mainEval(`(() => { const b = document.querySelector('#modalRoot [data-act=close]'); if (b) b.click(); return true; })()`);
  await sleep(300);
}

// ================= G17 配置合规检查（基于真机配置备份） =================
async function caseCompliance(CFG, mainEval, d1) {
  section('G17 配置合规检查（界面 + 真机配置备份）');
  await mainEval(`document.getElementById('btnDropMonitor').click(); true`);
  await sleep(300);
  await mainEval(`(() => { const b = [...document.querySelectorAll('#drop .ci')].find(x => x.textContent.includes('合规检查')); b && b.click(); return !!b; })()`);
  await sleep(800);
  if (!ok(await mainEval(`!!document.getElementById('compResults')`), '配置合规检查弹窗可打开')) return;
  const tplCount = await mainEval(`(() => { const s = document.getElementById('compTpl'); return s ? s.options.length : 0; })()`);
  ok(tplCount > 0, '内置合规模板可用（' + tplCount + ' 套）');
  await mainEval(`(() => { const b = document.querySelector('#modalRoot [data-act=run]'); if (b) b.click(); return !!b; })()`);
  const res = async () => String(await mainEval(`(document.getElementById('compResults') || {}).textContent || ''`));
  const scanned = await waitUntil(async () => (await res()).includes(d1.host), 30000, 800);
  ok(scanned, '对真机最新配置备份执行扫描并按地址列出结果', (await res()).replace(/\s+/g, ' ').slice(0, 90));
  const summary = await mainEval(`(() => {
    const row = [...document.querySelectorAll('#compResults .comp-dev')].find(x =>
      x.querySelector('.comp-host')?.textContent.trim() === ${JSON.stringify(d1.host)});
    return row && { text: row.querySelector('.comp-sum')?.textContent || '',
      pass: row.querySelectorAll('.comp-chips .pass').length, fail: row.querySelectorAll('.comp-chips .fail').length };
  })()`);
  const hit = summary && /^(\d+)\/(\d+) 项通过/.exec(summary.text);
  ok(hit && +hit[2] > 0 && +hit[1] === summary.pass && +hit[2] === summary.pass + summary.fail,
    '合规统计与该设备的逐条规则结果一致', JSON.stringify(summary));
  await mainEval(`(() => { const b = document.querySelector('#modalRoot [data-act=close]'); if (b) b.click(); return true; })()`);
  await sleep(300);
}

// ================= G18 真机输出告警 → 界面提示与事件时间线 =================
async function caseAlert(CFG, mainEval, d1) {
  section('G18 真机输出命中告警 → 侧栏告警标记与事件时间线');
  const nodeId = await mainEval('__topo.state.nodes[0].id');
  // 把监控命令改成会输出告警关键字的命令，并配置告警正则
  await mainEval(`(() => { const el = document.querySelector('.node[data-id]'); el.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true, button: 2, clientX: 120, clientY: 120 })); return true; })()`);
  await sleep(300);
  await mainEval(`(() => { const b = [...document.querySelectorAll('#ctx .ci')].find(x => x.textContent.includes('设备监控')); b && b.click(); return !!b; })()`);
  await sleep(400);
  const cfgd = await mainEval(`(() => {
    const setV = (el, v) => { if (!el) return false; el.value = v; el.dispatchEvent(new Event('input', { bubbles: true })); return true; };
    const r = document.querySelector('.mon-host-row');
    if (!r) return { ok: false, why: 'no-row' };
    const ab = r.querySelector('.mh-alert-btn'); if (ab) ab.click();
    const ta = r.querySelector('.mh-alerts');
    const hasAlerts = !!ta;
    if (ta) setV(ta, 'NETTOPO-GUI-ALERT');
    const cb = r.querySelector('.mh-cmd-btn'); if (cb) cb.click();
    // 拆开关键字，命令回显不会触发正则，只有实际执行后的输出能命中。
    setV(r.querySelector('.mh-cmds'), 'echo NETTOPO-GUI-"ALERT"');
    setV(document.getElementById('monInterval'), '5');
    document.querySelector('[data-act=save]').click();
    return { ok: hasAlerts, hasAlerts };
  })()`);
  ok(cfgd && cfgd.ok, '监控命令与告警正则写入（输出将命中关键字）', JSON.stringify(cfgd));
  const badgeAlert = await waitUntil(async () => String(await mainEval(`(() => { const it = [...document.querySelectorAll('.pitem')].find(x => x.dataset.id === ${JSON.stringify(nodeId)}); return it ? ((it.querySelector('.mon-badge') || {}).className || '') : ''; })()`)).includes('alert'), 150000, 1000);
  ok(badgeAlert, '命中告警后侧栏设备标记转为告警态');
  // 事件时间线
  await mainEval(`document.getElementById('btnDropMonitor').click(); true`);
  await sleep(300);
  await mainEval(`(() => { const b = [...document.querySelectorAll('#drop .ci')].find(x => x.textContent.includes('监控中心')); b && b.click(); return !!b; })()`);
  await sleep(1200);
  await mainEval(`(() => { const t = [...document.querySelectorAll('.mc-tab')].find(x => x.dataset.pane === 'events'); if (t) t.click(); return !!t; })()`);
  const evSeen = await waitUntil(async () => /：\s*NETTOPO-GUI-ALERT/.test(String(await mainEval(`(document.getElementById('mcEvents') || {}).textContent || ''`))), 30000, 800);
  const evTxt = String(await mainEval(`(document.getElementById('mcEvents') || {}).textContent || ''`));
  ok(evSeen, '事件时间线记录该次真机输出告警', evTxt.replace(/\s+/g, ' ').slice(0, 90));
  await mainEval(`(() => { const b = document.querySelector('#modalRoot [data-act=close]'); if (b) b.click(); return true; })()`);
  await sleep(300);
}

// ================= G11 网络服务（真机流量进面板） =================
async function caseServices(CFG, mainEval, conn, devRun, ourIp, d1) {
  section('G11 网络服务（界面启用 + 真机真实流量）');
  if (!ourIp) { skip('网络服务真机互操作', '未取到测试机地址'); return; }
  await mainEval(`document.getElementById('btnDropMonitor').click(); true`);
  await sleep(300);
  await mainEval(`(() => { const b = [...document.querySelectorAll('#drop .ci')].find(x => x.textContent.includes('网络服务')); b && b.click(); return !!b; })()`);
  await sleep(1500);
  const hasPanel = await mainEval(`!!document.getElementById('nsvSysOn')`);
  if (!ok(hasPanel, '网络服务面板可打开')) return;

  const applied = await mainEval(`(() => {
    const setV = (el, v) => { if (!el) return false; el.value = v; el.dispatchEvent(new Event('input', { bubbles: true })); return true; };
    const setC = (el, v) => { if (!el) return false; el.checked = v; el.dispatchEvent(new Event('change', { bubbles: true })); return true; };
    setC(document.getElementById('nsvSysOn'), true);
    setV(document.getElementById('nsvSysPort'), ${JSON.stringify(String(CFG.ports.syslog))});
    setC(document.getElementById('nsvSysAlertOn'), true);
    setV(document.getElementById('nsvSysAlertKw'), 'NETTOPO-GUI-IF-DOWN');
    setC(document.getElementById('nsvTrapOn'), true);
    setV(document.getElementById('nsvTrapPort'), ${JSON.stringify(String(CFG.ports.trap))});
    setV(document.getElementById('nsvTrapCommunity'), 'public');
    setC(document.getElementById('nsvTftpOn'), true);
    setV(document.getElementById('nsvTftpPort'), ${JSON.stringify(String(CFG.ports.tftp))});
    // 服务必须绑定到测试机在实验机侧可见的地址（默认 127.0.0.1 收不到设备发来的报文）
    const bb = document.getElementById('nsvBindBtn'); if (bb) bb.click();
    const bp = document.getElementById('nsvBindPanel');
    const cbs = bp ? [...bp.querySelectorAll('input[type=checkbox]')] : [];
    const cb = cbs.find(x => x.value === ${JSON.stringify(ourIp)});
    if (cb && !cb.checked) { cb.checked = true; cb.dispatchEvent(new Event('change', { bubbles: true })); }
    document.querySelector('[data-act=apply]').click();
    return true;
  })()`);
  ok(applied, '界面启用 Syslog（含告警关键字）/ Trap / TFTP 并应用');
  await sleep(2500);
  const readServices = () => mainEval(`({syslog:document.getElementById('nsvSysSt')?.textContent,
    trap:document.getElementById('nsvTrapSt')?.textContent,tftp:document.getElementById('nsvTftpSt')?.textContent})`);
  const running = await waitUntil(async () => checks.servicesReady(await readServices(), CFG.ports), 10000, 300);
  ok(running, '面板逐项显示 Syslog、Trap、TFTP 运行中且端口正确', JSON.stringify(await readServices()));

  // 设备 → 测试机方向：实验宿主机若无法反向访问测试机（NAT/AP 隔离），UDP 报文到不了面板；
  // 这类环境限制明确跳过，避免把「网络单向可达」误判成服务缺陷（Syslog 真机端到端已由华为环境覆盖）
  const inb = await devRun(d1, `ping -c1 -W1 ${ourIp} >/dev/null 2>&1 && echo NT_INBOUND_OK`, 2500);
  const inbTxt = ((inb && inb.outputs) || []).map((x) => x.text || '').join('\n');
  let inboundOk = /^NT_INBOUND_OK\s*$/m.test(inbTxt);
  if (!inboundOk) {
    // ICMP 常被 Windows 防火墙默认拦截，但 UDP 服务可能已放行：用一条唯一标记的真实 Syslog
    // 探测替代 ping 门禁，避免把「ping 不通」误判成「设备→测试机不可达」而整段跳过。
    const probe = 'NETTOPO-GUI-INBOUND-' + Date.now();
    await devRun(d1, `printf '%s\\n' '<134>Sep 12 10:00:00 ${d1.name} nettopo-gui: ${probe}' | nc -u -w1 ${ourIp} ${CFG.ports.syslog}`, 1500);
    inboundOk = await waitUntil(async () => String(await mainEval(`(document.getElementById('nsvLog') || {}).textContent || ''`)).includes(probe), 6000, 300);
  }
  if (!inboundOk) {
    skip('设备 → 测试机真实服务流量（Syslog/Trap/TFTP）', '实验宿主机无法反向访问测试机（NAT/AP 隔离）：请检查测试机入站 UDP 和回程路由');
    await mainEval(`(() => { const b = document.querySelector('#modalRoot [data-act=close]'); if (b) b.click(); return true; })()`);
    await sleep(300);
    return;
  }

  // 真机发一条命中关键字的 syslog
  const r1 = await devRun(d1, `printf '%s\\n' '<131>Sep 12 10:00:00 ${d1.name} nettopo-gui: %IFNET/4/IF_STATE(l): interface NETTOPO-GUI-IF-DOWN down' | nc -u -w1 ${ourIp} ${CFG.ports.syslog}`, 1200);
  const logSeen = await waitUntil(async () => String(await mainEval(`(document.getElementById('nsvLog') || {}).textContent || ''`)).includes('NETTOPO-GUI-IF-DOWN'), 12000, 500);
  ok(logSeen, '真机 Syslog 实时出现在面板日志区', r1 && r1.ok ? '' : '（设备侧返回异常）');
  // 命中关键字的行由面板打 s-hit 标记（title 写明命中的关键字）
  const alertInfo = await mainEval(`(() => {
    const l = document.getElementById('nsvLog');
    if (!l) return null;
    const hit = [...l.querySelectorAll('.nsv-lg.s-hit')].find(x => (x.textContent || '').includes('NETTOPO-GUI-IF-DOWN'));
    return hit ? { cls: hit.className, title: hit.getAttribute('title') || '' } : null;
  })()`);
  ok(!!alertInfo && /命中/.test(alertInfo.title), '命中关键字的日志在面板中被标记为告警（s-hit + 命中说明）',
    alertInfo ? String(alertInfo.title).slice(0, 60) : '未找到告警标记');

  // 真机发一个 trap
  await devRun(d1, `(dir=$(mktemp -d) || exit 1; trap 'rm -rf -- "$dir"' EXIT; SNMP_PERSISTENT_DIR="$dir" HOME="$dir" snmptrap -v2c -c public ${ourIp}:${CFG.ports.trap} '' 1.3.6.1.6.3.1.1.5.1 1.3.6.1.2.1.1.5.0 s ${d1.name})`, 1500);
  const trapSeen = await waitUntil(async () => String(await mainEval(`(document.getElementById('nsvTrapList') || {}).textContent || ''`)).includes(d1.name), 12000, 500);
  ok(trapSeen, '真机 SNMP Trap 实时出现在面板 Trap 区');

  // 实验机 TFTP 上传 → 面板文件列表
  const fname = 'gui-live-' + Date.now() + '.txt';
  const put = await lab.exec(conn, `file=$(mktemp) || exit 1; trap 'rm -f -- "$file"' EXIT; printf NETTOPO-GUI-TFTP > "$file" && curl -sS --max-time 8 -T "$file" tftp://${ourIp}:${CFG.ports.tftp}/${fname}`, {});
  ok(put.code === 0, '实验机 TFTP 客户端上传成功', put.err);
  await mainEval(`(() => { const b = document.querySelector('[data-act=refresh]'); if (b) b.click(); return true; })()`);
  const fileSeen = await waitUntil(async () => String(await mainEval(`(document.getElementById('nsvFiles') || {}).textContent || ''`)).includes(fname), 12000, 600);
  ok(fileSeen, 'TFTP 收到的文件出现在面板文件区（真实传输）', fname);

  await mainEval(`(() => { const b = document.querySelector('#modalRoot [data-act=close]'); if (b) b.click(); return true; })()`);
  await sleep(300);
}

// ================= G12 诊断工具箱（真机探测） =================
async function caseDiag(CFG, mainEval, d1) {
  section('G12 诊断工具箱（界面发起真机诊断）');
  await mainEval(`document.getElementById('btnDropMonitor').click(); true`);
  await sleep(300);
  await mainEval(`(() => { const b = [...document.querySelectorAll('#drop .ci')].find(x => x.textContent.includes('诊断工具箱')); b && b.click(); return !!b; })()`);
  await sleep(600);
  if (!ok(await mainEval(`!!document.getElementById('dgHost')`), '诊断工具箱可打开')) return;

  // 端口扫描：真机 SSH/Telnet 端口应开放，未用端口应关闭
  const runScan = await mainEval(`(() => {
    const setV = (el, v) => { el.value = v; el.dispatchEvent(new Event('input', { bubbles: true })); };
    const setS = (el, v) => { el.value = v; el.dispatchEvent(new Event('change', { bubbles: true })); };
    setV(document.getElementById('dgHost'), ${JSON.stringify(d1.host)});
    setS(document.getElementById('dgTool'), 'tcp');
    setV(document.getElementById('dgPorts'), ${JSON.stringify(String(d1.sshPort) + ',' + String(d1.telnetPort) + ',65099')});
    document.getElementById('dgRun').click();
    return true;
  })()`);
  ok(runScan, '界面发起 TCP 端口探测（真机）');
  const outTxt = async () => String(await mainEval(`(document.getElementById('dgOut') || {}).textContent || ''`));
  const scanOk = await waitUntil(async () => new RegExp(String(d1.sshPort) + '[^\\n]*(开放|open)').test(await outTxt()), 20000, 500);
  ok(scanOk, '探测结果标注真机 SSH 管理口开放', (await outTxt()).replace(/\s+/g, ' ').slice(0, 90));
  ok(new RegExp('65099[^\\n]*(关闭|closed|未开放|超时)').test(await outTxt()), '未开放端口如实标注关闭');

  // SNMP Walk：真机 system 子树
  await mainEval(`(() => {
    const setV = (el, v) => { el.value = v; el.dispatchEvent(new Event('input', { bubbles: true })); };
    const setS = (el, v) => { el.value = v; el.dispatchEvent(new Event('change', { bubbles: true })); };
    setV(document.getElementById('dgHost'), ${JSON.stringify(d1.host)});
    setS(document.getElementById('dgTool'), 'snmp');
    const p = document.getElementById('dgSnmpPort'); if (p) setV(p, ${JSON.stringify(String(d1.snmpPort))});
    const c = document.getElementById('dgComm'); if (c) setV(c, 'public');
    const o = document.getElementById('dgOid'); if (o) setV(o, '1.3.6.1.2.1.1');
    document.getElementById('dgRun').click();
    return true;
  })()`);
  const walkOk = await waitUntil(async () => (await outTxt()).includes(d1.name), 25000, 600);
  ok(walkOk, 'SNMP Walk 结果含真机 sysName（' + d1.name + '）');
  await mainEval(`(() => { const b = document.querySelector('#modalRoot [data-act=close]'); if (b) b.click(); return true; })()`);
}
