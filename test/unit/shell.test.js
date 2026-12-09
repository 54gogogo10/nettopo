// @ts-check
/* NetTopo 分域测试：Web Shell 会话
 *
 * 由 test/run-tests.js 原段落机械拆分而来，断言与执行顺序保持不变。
 * 共享沙箱、断言计数与临时端口/目录助手见 _harness.js。
 */
'use strict';
const H = /** @type {any} */ (require('./_harness'));
const {
  fs, path, os, net, vmx, root, sandbox,
  execFileSync, execSync, spawn,
  U, M, Layout, PL,
  ok, eq, okSkip, skipCase, rmTmp, pythonHas,
  freeTcpPort, startSyslogWithRetry, waitFor, ShellManager
} = H;

module.exports = async function run() {
console.log('== Web Shell（SSH/Telnet 会话） ==');

  {
    const mgr = new ShellManager();
    const r0 = mgr.connect({});
    ok(r0 && r0.ok === false, 'Shell 空主机拒绝连接');
    const r1 = mgr.connect({ host: '1.2.3.4', protocol: 'ftp' });
    ok(r1 && r1.ok === false, 'Shell 不支持的协议拒绝连接');
    const r2 = mgr.connect({ host: '127.0.0.1', protocol: 'ssh', port: 1 });
    ok(r2 && r2.ok === true && /^s\d+$/.test(r2.id), 'Shell 发起连接返回会话 ID');
    mgr.close(r2.id);
  }

  // 指纹待确认队列按 host:port 粒度放行（回归：用户只核对了触发弹窗那一个端口的指纹，
  // 同主机其它端口——如 NAT 映射到别的设备——必须等各自的确认，不得一并放行）
  {
    const mgr = new ShellManager();
    const fired = [];
    const rec = (fp, port) => ({ verify: (v) => fired.push(port + ':' + v), fp: fp, port: port, owner: 'ui' });
    mgr._pendingVerify.set('jp1', [rec('AA', 22)]);
    mgr._pendingVerify.set('jp1:2222', [rec('BB', 2222)]);
    ok(mgr.trustFingerprint('jp1', true, null, 22) === true, 'trustFingerprint：带端口命中本端口队列');
    eq(fired.join(','), '22:true', 'trustFingerprint：只放行该 host:port（22 缺省无后缀键）');
    ok(mgr._pendingVerify.has('jp1:2222'), 'trustFingerprint：同主机其它端口队列保持排队');
    ok(mgr.trustFingerprint('jp1', true, null, 2222) === true, 'trustFingerprint：2222 端口随后单独放行');
    eq(fired.join(','), '22:true,2222:true', 'trustFingerprint：两端口先后放行互不代放');
    // 旧口径（不带 port）：裁决该主机全部端口的排队记录（过渡期兼容）
    fired.length = 0;
    mgr._pendingVerify.set('jp2', [rec('CC', 22)]);
    mgr._pendingVerify.set('jp2:2200', [rec('DD', 2200)]);
    mgr.trustFingerprint('jp2', true);
    eq(fired.filter(x => x === '22:true' || x === '2200:true').length, 2, 'trustFingerprint：不带端口时旧口径全端口放行');
  }

  // Telnet：连接超时（服务器接受但无任何响应）
  {
    const idleSocks = new Set();
    const idle = net.createServer((sock) => {
      idleSocks.add(sock);
      sock.on('close', () => idleSocks.delete(sock));
      sock.on('error', () => {});
    });
    await new Promise((res) => idle.listen(0, '127.0.0.1', res));
    const port = idle.address().port;
    const mgr = new ShellManager();
    const statuses = [];
    mgr.on('status', (id, info) => statuses.push(info));
    const r = mgr.connect({ protocol: 'telnet', host: '127.0.0.1', port, timeout: 300 });
    const ended = new Promise((res) => mgr.on('end', (id, reason) => res(reason)));
    const reason = await Promise.race([ended, new Promise((res) => setTimeout(() => res('__NOT_FIRED__'), 3000))]);
    ok(String(reason).includes('连接超时'), 'Telnet 无响应触发连接超时（' + reason + '）');
    ok(statuses.some(s => s.state === 'error' && s.text.includes('连接超时')), 'Telnet 超时上报 error 状态');
    for (const s of idleSocks) s.destroy();
    await Promise.race([
      new Promise((res) => idle.close(res)),
      new Promise((res) => setTimeout(res, 1000))
    ]);
  }

  // Telnet：跨包多字节 UTF-8 不产生乱码
  {
    const unicodeSocks = new Set();
    const unicode = net.createServer((sock) => {
      unicodeSocks.add(sock);
      sock.on('close', () => unicodeSocks.delete(sock));
      sock.on('error', () => {});
      const b = Buffer.from('中文OK\r\n', 'utf8');
      sock.write(b.slice(0, 1)); // 拆开第一个多字节字符
      setTimeout(() => sock.write(b.slice(1)), 60);
    });
    await new Promise((res) => unicode.listen(0, '127.0.0.1', res));
    const port = unicode.address().port;
    const mgr = new ShellManager();
    const outs = [];
    mgr.on('output', (id, d) => outs.push(d));
    const r = mgr.connect({ protocol: 'telnet', host: '127.0.0.1', port, timeout: 3000 });
    await waitFor(() => outs.join('').includes('OK'), 3000);
    ok(outs.join('').includes('中文OK'), 'Telnet 跨包多字节 UTF-8 正常（' + JSON.stringify(outs.join('')) + '）');
    ok(!outs.join('').includes('\uFFFD'), 'Telnet 输出无替换符');
    mgr.close(r.id);
    for (const s of unicodeSocks) s.destroy();
    await Promise.race([
      new Promise((res) => unicode.close(res)),
      new Promise((res) => setTimeout(res, 1000))
    ]);
  }

  // Telnet：本地模拟服务器（RFC854 协商 + NAWS）
  {
    const serverData = [];
    const server = net.createServer((sock) => {
      sock.on('data', (d) => serverData.push(d));
      sock.write(Buffer.from([255, 251, 1, 255, 251, 3])); // WILL ECHO / WILL SGA
      sock.write('\r\nWelcome to mock telnet\r\n> ');
    });
    await new Promise((res) => server.listen(0, '127.0.0.1', res));
    const port = server.address().port;
    const mgr = new ShellManager();
    const outs = [];
    mgr.on('output', (id, d) => outs.push(d));
    const r = mgr.connect({ protocol: 'telnet', host: '127.0.0.1', port, cols: 80, rows: 24 });
    ok(r.ok, 'Telnet 发起连接成功');
    await waitFor(() => outs.join('').includes('Welcome to mock telnet'), 3000);
    const allOut = outs.join('');
    ok(allOut.includes('Welcome to mock telnet'), 'Telnet 输出剔除 IAC 协商字节');
    ok(!/[\uFFFD]/.test(allOut), 'Telnet 输出无乱码替换符');
    await waitFor(() => serverData.some(b => b.includes(Buffer.from([255, 253, 1]))), 3000);
    ok(serverData.some(b => b.includes(Buffer.from([255, 253, 1]))), 'Telnet 客户端请求服务器回显（DO ECHO）');
    ok(serverData.some(b => b.includes(Buffer.from([255, 251, 3]))), 'Telnet 客户端启用 SGA（WILL SGA）');
    mgr.write(r.id, 'show version\r\n');
    await waitFor(() => serverData.some(b => b.toString('latin1').includes('show version')), 3000);
    ok(serverData.some(b => b.toString('latin1').includes('show version')), 'Telnet 输入转发到服务器');
    mgr.resize(r.id, 100, 30);
    await waitFor(() => serverData.some(b => b.includes(Buffer.from([255, 250, 31, 0, 100, 0, 30, 255, 240]))), 3000);
    ok(serverData.some(b => b.includes(Buffer.from([255, 250, 31, 0, 100, 0, 30, 255, 240]))), 'Telnet 发送窗口尺寸 NAWS');
    const endedT = new Promise((res) => mgr.on('end', (id) => res(id)));
    mgr.close(r.id);
    const endedTId = await endedT;
    ok(endedTId === r.id, 'Telnet 关闭会话触发 end（id 一致）');
    await new Promise((res) => server.close(res));
  }

  // Telnet：自动登录（后台监控 autoLogin 路径）——登录成功回填用户名/密码
  {
    const loginSteps = [];
    const loginSocks = new Set();
    const loginServer = net.createServer((sock) => {
      loginSocks.add(sock);
      sock.on('close', () => loginSocks.delete(sock));
      sock.on('error', () => {});
      sock.write('\r\nUser Access Verification\r\n\r\nUsername: ');
      sock.on('data', (d) => {
        const t = d.toString('latin1');
        if (t.includes('admin')) { loginSteps.push('user'); sock.write('\r\nPassword: '); }
        else if (t.includes('secret')) { loginSteps.push('pwd'); sock.write('\r\n<SW1>'); }
      });
    });
    await new Promise((res) => loginServer.listen(0, '127.0.0.1', res));
    const mgr1 = new ShellManager();
    const outs1 = [], statuses1 = [];
    mgr1.on('output', (id, d) => outs1.push(d));
    mgr1.on('status', (id, s) => statuses1.push(s));
    const r1 = mgr1.connect({ protocol: 'telnet', host: '127.0.0.1', port: loginServer.address().port, username: 'admin', password: 'secret', autoLogin: true, timeout: 5000 });
    await waitFor(() => outs1.join('').includes('<SW1>'), 5000);
    ok(loginSteps.join(',') === 'user,pwd', 'Telnet 自动登录依次回填用户名/密码（' + loginSteps.join(',') + '）');
    ok(outs1.join('').includes('<SW1>'), 'Telnet 自动登录后收到命令提示符');
    ok(!statuses1.some(s => s.state === 'error'), 'Telnet 自动登录成功无错误状态');
    const end1 = new Promise((res) => mgr1.on('end', res));
    mgr1.close(r1.id);
    await end1;
    for (const s of loginSocks) s.destroy();
    await Promise.race([new Promise((res) => loginServer.close(res)), new Promise((res) => setTimeout(res, 1000))]);
  }

  // Telnet：自动登录防重发——华为 VRP 真机在收下口令后单独回包一个 \r\n（口令换行），
  // 随后才是登录横幅与提示符；滑窗尾串 "Password: \r\n" 不得被当作提示符重印而重发口令
  // （旧口径 \s*$ 允许 \r\n 收尾：口令被二次发送、落在 <HUAWEI> 提示符上明文回显成命令）
  {
    const vrpRecv = [];
    let pwdCount = 0;
    const vrpSocks = new Set();
    const vrpServer = net.createServer((sock) => {
      vrpSocks.add(sock);
      sock.on('close', () => vrpSocks.delete(sock));
      sock.on('error', () => {});
      sock.write('Warning: Telnet is not a secure protocol.\r\n\r\nUsername: ');
      sock.on('data', (d) => {
        const t = d.toString('latin1');
        vrpRecv.push(t);
        if (t.includes('admin')) sock.write('\r\nPassword: ');
        else if (t.includes('secret')) {
          pwdCount++;
          sock.write('\r\n'); // 单独回包：口令换行（真机实测的分包边界）
          setTimeout(() => sock.write('Info: The max number of VTY users is 21.\r\n<HUAWEI>'), 30);
        }
      });
    });
    await new Promise((res) => vrpServer.listen(0, '127.0.0.1', res));
    const mgrV = new ShellManager();
    const outsV = [];
    mgrV.on('output', (id, d) => outsV.push(d));
    mgrV.connect({ protocol: 'telnet', host: '127.0.0.1', port: vrpServer.address().port, username: 'admin', password: 'secret', autoLogin: true, timeout: 5000 });
    await waitFor(() => outsV.join('').includes('<HUAWEI>'), 5000);
    await new Promise((res) => setTimeout(res, 600)); // 留出可能的重发窗口
    ok(pwdCount === 1, 'VRP 分包边界下口令仅发送一次（实际 ' + pwdCount + ' 次）');
    ok(!outsV.join('').includes('secret'), '口令不回显进会话输出');
    ok(outsV.join('').includes('<HUAWEI>'), '登录横幅后收到命令提示符');
    for (const s of vrpSocks) s.destroy();
    await Promise.race([new Promise((res) => vrpServer.close(res)), new Promise((res) => setTimeout(res, 1000))]);
  }

  // Telnet：华为 VRP「初始口令必须修改」——真机实测（192.168.50.102-104）：
  // 登录后设备弹 `Warning: The initial password poses security risks. The password needs to be changed, Continue? [Y/N]:`，
  // 答 N 直接回 `Error: The initial password of user must be changed.` 并断开会话。
  // 自动化不得代改设备口令，但必须**如实报原因**：旧实现只看到"又要用户名"，报成
  // 「用户名或密码被设备拒绝」，把排障方向误导到凭据上（该场景在新设备首次上线时很常见）
  {
    const initSocks = new Set();
    let gotUser = '', gotPwd = '';
    const initServer = net.createServer((sock) => {
      initSocks.add(sock);
      sock.on('close', () => initSocks.delete(sock));
      sock.on('error', () => {});
      sock.write('Warning: Telnet is not a secure protocol, and it is recommended to use Stelnet.\r\n\r\nUsername:');
      sock.on('data', (d) => {
        const t = d.toString('latin1');
        if (!gotUser) { gotUser = t.trim(); sock.write('\r\nPassword:'); return; }
        gotPwd = t.trim();
        sock.write('\r\nWarning: The initial password poses security risks. The password needs to be changed, Continue? [Y/N]:');
      });
    });
    await new Promise((res) => initServer.listen(0, '127.0.0.1', res));
    const mgrI = new ShellManager();
    const errsI = [];
    mgrI.on('status', (id, s) => { if (s && s.state === 'error') errsI.push(s.text); });
    const endedI = new Promise((res) => mgrI.on('end', (id, reason) => res(reason || '')));
    const rI = mgrI.connect({ protocol: 'telnet', host: '127.0.0.1', port: initServer.address().port, username: 'netadmin', password: 'Abcd!1234+', autoLogin: true, unattended: true, timeout: 5000 });
    ok(rI && rI.ok, '初始口令场景：会话建立并进入自动登录');
    const reasonI = await Promise.race([endedI, new Promise((res) => setTimeout(() => res('（超时未断开）'), 6000))]);
    ok(errsI.some(t => /先修改初始口令/.test(t)), '初始口令场景：无人值守如实报「设备要求先修改初始口令」（实际：' + JSON.stringify(errsI[0] || reasonI) + '）');
    ok(!errsI.some(t => /认证失败/.test(t)), '初始口令场景：不再误报为「用户名或密码被设备拒绝」（排障方向不被带偏）');
    ok(!/\[Y\/N\]/.test(String(gotPwd)) && gotPwd === 'Abcd!1234+', '初始口令场景：只回填口令，不代答 [Y/N]（不替用户改设备口令）');
    await new Promise((res) => setTimeout(res, 200));
    ok(initSocks.size === 0, '初始口令场景：会话已断开（不挂死）');

    // 交互式（Web Shell）不得被中止：人可以直接答 Y/N 完成改密，这里必须把提示留给用户，
    // 且**登录状态机必须停止接管**——否则会把 "Please enter old/new password:" 当成登录提示
    // 重发登录口令并以「密码被设备拒绝」误报（真机实测：应答 y 后即被自家状态机打断）
    {
      let reqAfterBanner = 0;
      const socks2 = new Set();
      let phase2 = 0;
      const srv2 = net.createServer((sock) => {
        socks2.add(sock);
        sock.on('close', () => socks2.delete(sock));
        sock.on('error', () => {});
        sock.write('Warning: Telnet is not a secure protocol.\r\n\r\nUsername:');
        sock.on('data', (d) => {
          const t = d.toString('latin1');
          if (phase2 === 0) { phase2 = 1; sock.write('\r\nPassword:'); return; }
          if (phase2 === 1) {
            phase2 = 2;
            sock.write('\r\nWarning: The initial password poses security risks. The password needs to be changed, Continue? [Y/N]:');
            return;
          }
          reqAfterBanner++;   // 对话框期间设备收到的任何输入（只应来自"人"，不该来自状态机）
        });
      });
      await new Promise((res) => srv2.listen(0, '127.0.0.1', res));
      const mgrX = new ShellManager();
      const errsX = [];
      mgrX.on('status', (id, s) => { if (s && s.state === 'error') errsX.push(s.text); });
      const rX = mgrX.connect({ protocol: 'telnet', host: '127.0.0.1', port: srv2.address().port, username: 'netadmin', password: 'Abcd!1234+', autoLogin: true, timeout: 5000 });
      ok(rX && rX.ok, '初始口令场景（交互式）：会话建立');
      await new Promise((res) => setTimeout(res, 1200));
      ok(!errsX.some(t => /先修改初始口令/.test(t)), '初始口令场景（交互式）：不擅自中止会话（提示留给用户答 Y/N）');
      eq(reqAfterBanner, 0, '初始口令场景（交互式）：登录状态机在该对话框后不再发送任何内容（不重发口令、不误判断连）');
      mgrX.closeAll();
      for (const s of socks2) s.destroy();
      await Promise.race([new Promise((res) => srv2.close(res)), new Promise((res) => setTimeout(res, 1000))]);
    }
    // 无人值守不得被**通用**确认提示误伤（真机回归）：华为回显
    // `Error: This protocol is insecure. To use it, please execute … Continue? [Y/N]` 与 save 的保存
    // 确认都带 [Y/N]，它们该由下发管道的 CONFIRM_RE / 保存自动应答处理，而不是被登录状态机当成
    // 「初始口令必须改」而断链（真机实测：那条 SNMP 命令的提示曾把整次下发误报成初始口令问题）
    {
      const socks3 = new Set();
      let phase3 = 0;
      const srv3 = net.createServer((sock) => {
        socks3.add(sock);
        sock.on('close', () => socks3.delete(sock));
        sock.on('error', () => {});
        sock.write('Warning: Telnet is not a secure protocol.\r\n\r\nUsername:');
        sock.on('data', (d) => {
          const t = d.toString('latin1');
          if (phase3 === 0) { phase3 = 1; sock.write('\r\nPassword:'); return; }
          if (phase3 === 1) { phase3 = 2; sock.write('\r\n<HUAWEI>'); return; }
          // 登录已完成后，普通命令回显里带 [Y/N] 的确认提示
          if (t.includes('snmp-agent')) sock.write('\r\nError: This protocol is insecure. Continue? [Y/N]:');
        });
      });
      await new Promise((res) => srv3.listen(0, '127.0.0.1', res));
      const mgrY = new ShellManager();
      const errsY = [];
      mgrY.on('status', (id, s) => { if (s && s.state === 'error') errsY.push(s.text); });
      const rY = mgrY.connect({ protocol: 'telnet', host: '127.0.0.1', port: srv3.address().port, username: 'netadmin', password: 'pw', autoLogin: true, unattended: true, timeout: 5000 });
      await new Promise((res) => setTimeout(res, 1200));
      mgrY.write(rY.id, 'snmp-agent sys-info version v2c\r\n');
      await new Promise((res) => setTimeout(res, 1200));
      const alive = await new Promise((res) => { mgrY.on('end', () => res(false)); setTimeout(() => res(true), 800); });
      ok(alive, '通用确认提示（[Y/N]）不使无人值守会话断链（交给上层 CONFIRM_RE 处理）');
      ok(!errsY.some(t => /初始口令/.test(t)), '通用确认提示不再被误报为「要求先修改初始口令」：' + JSON.stringify(errsY[0] || ''));
      mgrY.closeAll();
      for (const s of socks3) s.destroy();
      await Promise.race([new Promise((res) => srv3.close(res)), new Promise((res) => setTimeout(res, 1000))]);
    }
    // 登录成功后必须立刻结束登录接管（真机回归）：华为 `snmp-agent usm-user v3 X authentication-mode sha2-256`
    // 会弹 `Enter Password:` / `Confirm Password:`；状态机若还在盯（30s 窗口内），会把它们当成登录提示
    // 重发登录口令并以「Telnet 认证失败：密码被设备拒绝」断链——Web Shell 里人工配置口令同样被打断
    {
      const socks4 = new Set();
      let phase4 = 0, afterPrompt = [];
      const srv4 = net.createServer((sock) => {
        socks4.add(sock);
        sock.on('close', () => socks4.delete(sock));
        sock.on('error', () => {});
        sock.write('Warning: Telnet is not a secure protocol.\r\n\r\nUsername:');
        sock.on('data', (d) => {
          const t = d.toString('latin1');
          if (phase4 === 0) { phase4 = 1; sock.write('\r\nPassword:'); return; }
          if (phase4 === 1) { phase4 = 2; sock.write('\r\n<HUAWEI>'); return; }   // 登录成功：提示符出现
          afterPrompt.push(t.trim());
          if (t.includes('authentication-mode')) sock.write('\r\nPlease configure the authentication password (8-255)\r\nEnter Password:');
          else if (afterPrompt.length && /Auth@x/.test(t)) sock.write('\r\nConfirm Password:');
          else if (/Auth@x/.test(t)) sock.write('\r\n[HUAWEI]');
        });
      });
      await new Promise((res) => srv4.listen(0, '127.0.0.1', res));
      const mgrZ = new ShellManager();
      const errsZ = [];
      mgrZ.on('status', (id, s) => { if (s && s.state === 'error') errsZ.push(s.text); });
      const rZ = mgrZ.connect({ protocol: 'telnet', host: '127.0.0.1', port: srv4.address().port, username: 'netadmin', password: 'loginpw', autoLogin: true, unattended: true, timeout: 5000 });
      await new Promise((res) => setTimeout(res, 600));
      // 登录已完成：命令触发设备的口令对话框；状态机不得插手
      mgrZ.write(rZ.id, 'snmp-agent usm-user v3 x authentication-mode sha2-256\r\n');
      await new Promise((res) => setTimeout(res, 800));
      mgrZ.write(rZ.id, 'Auth@x\r\n');
      await new Promise((res) => setTimeout(res, 800));
      const aliveZ = await new Promise((res) => { mgrZ.on('end', () => res(false)); setTimeout(() => res(true), 600); });
      ok(aliveZ, '登录后设备口令对话框不使会话断链（登录接管已在提示符处结束）');
      ok(!errsZ.some(t => /认证失败|初始口令/.test(t)), '登录后口令对话框不再被误报为认证失败/初始口令：' + JSON.stringify(errsZ[0] || ''));
      ok(!afterPrompt.some(x => x === 'loginpw'), '登录口令不会被重发进命令输出的口令对话框（实际收到：' + JSON.stringify(afterPrompt.slice(0, 3)) + '）');
      mgrZ.closeAll();
      for (const s of socks4) s.destroy();
      await Promise.race([new Promise((res) => srv4.close(res)), new Promise((res) => setTimeout(res, 1000))]);
    }
    for (const s of initSocks) s.destroy();
    await Promise.race([new Promise((res) => initServer.close(res)), new Promise((res) => setTimeout(res, 1000))]);
  }

  // Telnet：自动登录认证失败——密码提交后设备重新索要用户名，应报错断开而非挂死
  {
    const failSocks = new Set();
    const failServer = net.createServer((sock) => {
      failSocks.add(sock);
      sock.on('close', () => failSocks.delete(sock));
      sock.on('error', () => {});
      sock.write('Username: ');
      sock.on('data', (d) => {
        const t = d.toString('latin1');
        if (t.includes('admin')) sock.write('\r\nPassword: ');
        else if (t.includes('badpwd')) sock.write('\r\nUsername: '); // 拒绝凭据并重新索要用户名
      });
    });
    await new Promise((res) => failServer.listen(0, '127.0.0.1', res));
    const mgr2 = new ShellManager();
    const statuses2 = [];
    mgr2.on('status', (id, s) => statuses2.push(s));
    const ended2 = new Promise((res) => mgr2.on('end', (id, reason) => res(reason)));
    mgr2.connect({ protocol: 'telnet', host: '127.0.0.1', port: failServer.address().port, username: 'admin', password: 'badpwd', autoLogin: true, timeout: 5000 });
    const reason2 = await Promise.race([ended2, new Promise((res) => setTimeout(() => res('__TIMEOUT__'), 5000))]);
    ok(String(reason2).includes('认证失败'), 'Telnet 认证失败触发断开（' + reason2 + '）');
    ok(statuses2.some(s => s.state === 'error' && s.text.includes('认证失败')), 'Telnet 认证失败上报 error 状态');
    for (const s of failSocks) s.destroy();
    await Promise.race([new Promise((res) => failServer.close(res)), new Promise((res) => setTimeout(res, 1000))]);
  }

  // Telnet：未启用 autoLogin（Web Shell 人工交互路径回归）——登录提示出现时不自动回填凭据
  {
    const manualRecv = [];
    const manualSocks = new Set();
    const manual = net.createServer((sock) => {
      manualSocks.add(sock);
      sock.on('close', () => manualSocks.delete(sock));
      sock.on('error', () => {});
      sock.on('data', (d) => manualRecv.push(d.toString('latin1')));
      sock.write('Username: ');
    });
    await new Promise((res) => manual.listen(0, '127.0.0.1', res));
    const mgr3 = new ShellManager();
    const r3 = mgr3.connect({ protocol: 'telnet', host: '127.0.0.1', port: manual.address().port, username: 'admin', password: 'secret', timeout: 3000 });
    await new Promise((res) => setTimeout(res, 400));
    ok(!manualRecv.some(t => t.includes('admin') || t.includes('secret')), '未启用 autoLogin 不自动回填凭据（交互式登录不受影响）');
    mgr3.close(r3.id);
    for (const s of manualSocks) s.destroy();
    await Promise.race([new Promise((res) => manual.close(res)), new Promise((res) => setTimeout(res, 1000))]);
  }

  // Telnet：断线重连（reconnect 复用同一 sid 原地重建）
  {
    const rcSocks = new Set();
    const rcGreet = (sock) => { rcSocks.add(sock); sock.on('close', () => rcSocks.delete(sock)); sock.on('error', () => {}); sock.write('\r\nR1>'); };
    const rcServer = net.createServer((sock) => rcGreet(sock));
    await new Promise((res) => rcServer.listen(0, '127.0.0.1', res));
    const port = rcServer.address().port;
    const mgr = new ShellManager();
    const outs = [];
    mgr.on('output', (id, d) => outs.push(d));
    const r = mgr.connect({ protocol: 'telnet', host: '127.0.0.1', port, timeout: 3000 });
    await waitFor(() => outs.join('').includes('R1>'), 3000);
    ok(r.ok, 'Telnet 重连：首次连接成功');
    // 模拟对端断开（自然结束，参数保留）：服务端销毁 socket 触发客户端 end
    const ended1 = new Promise((res) => mgr.on('end', (id) => res(id)));
    for (const s of rcSocks) s.destroy();
    await ended1;
    const rr = mgr.reconnect(r.id); // 重连复用同一 sid（参数仍在）
    ok(rr.ok && rr.id === r.id, 'Telnet 重连：复用同一 sid（' + rr.id + ')');
    await waitFor(() => outs.join('').includes('R1>'), 3000);
    ok(outs.join('').includes('R1>'), 'Telnet 重连：同一 sid 再次收到输出');
    mgr.close(r.id);
    const r2 = mgr.reconnect('s99999'); // 无参数的假 sid
    ok(r2.ok === false && /不存在/.test(r2.error), 'Telnet 重连：无建连参数的 sid 报错（' + r2.error + '）');
    for (const s of rcSocks) s.destroy();
    await Promise.race([new Promise((res) => rcServer.close(res)), new Promise((res) => setTimeout(res, 1000))]);
  }

  // SSH：本地模拟服务器（ssh2 自带测试主机密钥）
  {
    const { Server } = /** @type {any} */ (require('ssh2'));
    const hostKey = fs.readFileSync(path.join(root, 'node_modules', 'ssh2', 'test', 'fixtures', 'ssh_host_rsa_key'));
    const got = [];
    const server = new Server({ hostKeys: [hostKey] }, (client) => {
      client.on('error', () => {}); // 客户端中途断连/握手失败时避免未处理 error
      client.on('authentication', (ctx) => {
        if (ctx.method === 'password' && ctx.username === 'admin' && ctx.password === 'secret') ctx.accept();
        else ctx.reject();
      }).on('ready', () => {
        client.on('session', (accept) => {
          const session = accept();
          session.on('pty', (a, r, info) => a());
          session.on('window-change', (a, r, info) => { if (info) got.push(['resize', info.cols, info.rows]); a && a(); });
          session.on('shell', (accept2) => {
            const stream = accept2();
            stream.write('SSH-READY\r\n');
            stream.on('data', (d) => got.push(['data', d.toString()]));
            stream.on('close', () => stream.end());
          });
        });
      });
    });
    await new Promise((res) => server.listen(0, '127.0.0.1', res));
    const port = server.address().port;
    const mgr = new ShellManager();
    const outs = [];
    const statuses = [];
    mgr.on('output', (id, d) => outs.push(d));
    mgr.on('status', (id, info) => statuses.push(info));
    const r = mgr.connect({ protocol: 'ssh', host: '127.0.0.1', port, username: 'admin', password: 'secret', cols: 80, rows: 24 });
    ok(r.ok, 'SSH 发起连接成功');
    // 首次连接：先上报指纹确认（TOFU），未确认前不建立会话
    await waitFor(() => statuses.some(s => s.state === 'fingerprint'), 5000);
    const fpStatus = statuses.find(s => s.state === 'fingerprint');
    ok(!!fpStatus, 'SSH 首次连接上报指纹确认');
    ok(fpStatus && /^SHA256:[A-Za-z0-9+/]+={0,2}$/.test(fpStatus.fp), 'SSH 指纹为标准 SHA256:base64 格式（' + (fpStatus && fpStatus.fp) + '）');
    ok(!outs.join('').includes('SSH-READY'), '确认前不建立会话');
    ok(mgr.trustFingerprint('127.0.0.1', true), '信任指纹放行握手');
    await waitFor(() => outs.join('').includes('SSH-READY'), 5000);
    ok(outs.join('').includes('SSH-READY'), 'SSH 打开远程 Shell 并收到欢迎信息');
    // 已信任主机再次连接：直接通过并展示指纹（不再弹确认）
    {
      const mgr2 = new ShellManager();
      const outs2 = [];
      const statuses2 = [];
      mgr2.on('output', (id, d) => outs2.push(d));
      mgr2.on('status', (id, info) => statuses2.push(info));
      const r2 = mgr2.connect({ protocol: 'ssh', host: '127.0.0.1', port, username: 'admin', password: 'secret', cols: 80, rows: 24, expectFp: fpStatus.fp });
      await waitFor(() => outs2.join('').includes('SSH-READY'), 5000);
      ok(outs2.join('').includes('SSH-READY'), '已信任指纹直接建立会话');
      ok(!statuses2.some(s => s.state === 'fingerprint'), '已信任主机不再弹指纹确认');
      ok(statuses2.some(s => s.state === 'info' && s.text.includes('指纹')), '已信任主机展示主机密钥指纹');
      mgr2.close(r2.id);
    }
    mgr.write(r.id, 'ping\r\n');
    await waitFor(() => got.some(g => g[0] === 'data' && g[1].includes('ping')), 3000);
    ok(got.some(g => g[0] === 'data' && g[1].includes('ping')), 'SSH 输入转发到服务器');
    mgr.resize(r.id, 120, 40);
    await waitFor(() => got.some(g => g[0] === 'resize' && g[1] === 120 && g[2] === 40), 3000);
    ok(got.some(g => g[0] === 'resize' && g[1] === 120 && g[2] === 40), 'SSH 窗口尺寸同步（resize）');
    // 指纹校验：期望指纹不匹配时拒绝连接
    {
      const mgrBad = new ShellManager();
      const badStatus = [];
      mgrBad.on('status', (id, info) => badStatus.push(info));
      const rb = mgrBad.connect({ protocol: 'ssh', host: '127.0.0.1', port, username: 'admin', password: 'secret', expectFp: '00:11:22:33' });
      await waitFor(() => badStatus.some(s => s.state === 'error' && s.text.includes('不匹配')), 5000);
      ok(badStatus.some(s => s.state === 'error' && s.text.includes('不匹配')), 'SSH 指纹不匹配时拒绝连接');
      mgrBad.close(rb.id);
    }
    const endedS = new Promise((res) => mgr.on('end', (id) => res(id)));
    mgr.close(r.id);
    const endedSId = await endedS;
    ok(endedSId === r.id, 'SSH 关闭会话触发 end（id 一致）');
    await new Promise((res) => server.close(res));
  }

};

if (require.main === module) {
  module.exports()
    .then(() => process.exit(H.finish() ? 1 : 0))
    .catch((err) => { console.error(err); process.exit(1); });
}
