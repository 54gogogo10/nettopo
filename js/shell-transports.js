// @ts-check
/* ============================================================
 * NetTopo shell-transports.js —— ShellManager 的 SSH（ssh2）与 Telnet（RFC854/NAWS）传输
 * 阶段 4 从 shell.js 的类体拆出：以原型方法混入，this 语义不变。
 * 使用方式：require('./shell-transports.js')(ShellManager)
 * ============================================================ */
'use strict';
const { EventEmitter } = require('events');
const net = require('net');
const { Client } = require('ssh2');
const { makeDecoder, fpQueueKeyOf } = require('./shell-utils.js');

const IAC = 255, DONT = 254, DO = 253, WONT = 252, WILL = 251, SB = 250, SE = 240;
const OPT_ECHO = 1, OPT_SGA = 3, OPT_NAWS = 31;

/** @param {any} ShellManager */
module.exports = (ShellManager) => {
  const P = ShellManager.prototype;

  /** @this {any} */
  P._ssh = function (o) {
    /** @type {any} */
    const em = new EventEmitter();
    const decoder = makeDecoder(o.encoding); // 缓存跨包多字节半字符（gbk 会话按 gbk 解码）
    const client = new Client();
    let stream = null;
    let closed = false;
    const recOwner = o.owner === 'monitor' ? 'monitor' : 'ui';
    const pendingRec = { verify: null, owner: recOwner }; // 目标主机的指纹确认记录（结束时只移除自己的，不影响同主机其它会话）
    const jumpRec = { verify: null, owner: recOwner };    // 跳板主机的指纹确认记录（独立排队）
    let jumpClient = null;
    let targetStarted = false; // 跳板通道建立后置位：此后跳板断开由目标会话收尾，避免双重 end
    const removeFromPending = (host, port, rec) => {
      // 队列键与排队时同口径（host:port）：跳板与目标各自按自己的 host:port 移除
      const arr = this._pendingVerify.get(fpQueueKeyOf(host, port));
      if (arr) {
        const i = arr.indexOf(rec);
        if (i >= 0) arr.splice(i, 1);
        if (!arr.length) this._pendingVerify.delete(fpQueueKeyOf(host, port));
      }
    };
    const finish = (reason) => {
      if (closed) return;
      closed = true;
      removeFromPending(o.host, o.port, pendingRec); // 会话结束即移除本会话的指纹等待
      if (o.jump && o.jump.host) removeFromPending(o.jump.host, o.jump.port || 22, jumpRec);
      try { if (stream && !stream.destroyed) stream.end(); } catch (e) { /* ignore */ }
      try { client.end(); } catch (e) { /* ignore */ }
      try { if (jumpClient) jumpClient.end(); } catch (e) { /* ignore */ }
      try { const rest = decoder.end(); if (rest) em.emit('output', rest); } catch (e) { /* ignore */ } // 冲洗残留半字符
      em.emit('end', reason || '连接已关闭');
    };

    client.on('ready', () => {
      em.emit('status', { state: 'connected', text: `已连接 ${o.host}:${o.port}（SSH）` });
      client.shell({ term: 'xterm-256color', cols: o.cols, rows: o.rows }, (err, s) => {
        if (err) { finish('无法打开远程 Shell：' + err.message); return; }
        stream = s;
        s.on('data', (d) => em.emit('output', decoder.write(d)));
        s.on('close', () => finish('连接已关闭'));
        s.on('error', (e) => em.emit('status', { state: 'error', text: e.message }));
      });
    });
    // keyboard-interactive 应答（RFC 4256 数量契约）：密码只回填到首个「口令类」提示，其余位与后续轮次空串
    const makeKi = (pwd) => {
      let n = 0;
      return (name, instructions, lang, prompts, respond) => {
        n++;
        if (n > 4) { finish('keyboard-interactive 认证轮次过多，已中止'); return; }
        let used = false;
        respond(prompts.map((p) => {
          const t = String((p && p.prompt) || '');
          // 无文案的单提示兼容旧行为（部分设备不下发提示文本但期待密码），其余非口令位一律空
          const secretish = /pass\s?(word|code)|口令|密码/i.test(t)
            || (!t && !used && prompts.length === 1);
          if (!used && secretish) { used = true; return pwd; }
          return '';
        }));
      };
    };
    // 主机密钥校验（TOFU）：目标与跳板各自独立排队确认；带 expectFp 的端（目标或跳板）严格比对
    const makeVerifier = (host, port, rec, expectFp) => (key, verify) => {
      try {
        const hex = String(key).toLowerCase();
        // ssh2 传入的是 SHA256 的 hex 摘要，转成 OpenSSH 标准 SHA256:<base64> 格式，便于与 ssh-keygen 输出核对
        const fp = 'SHA256:' + Buffer.from(hex, 'hex').toString('base64').replace(/=+$/, '');
        if (expectFp) {
          if (expectFp !== fp) {
            em.emit('status', { state: 'error', text: (host === o.host ? '主机' : '跳板') + '密钥指纹不匹配：' + fp + '（期望 ' + expectFp + '），可能存在中间人攻击' });
            return false;
          }
          em.emit('status', { state: 'info', host, fp, text: '主机密钥指纹: ' + fp });
          return true;
        }
        // 首次连接：暂停握手，等用户/监控确认信任该指纹（同主机多会话各自排队）。
        // 交互式连接先问主进程权威信任库（只读）：已钉扎且一致 → 静默放行（不再每次弹窗）；
        // 已钉扎但不一致 → 直接拒绝（中间人）；未知 → 走下面的人工确认。
        if (!expectFp && typeof this._trustGate === 'function') {
          let peek = null;
          try { peek = this._trustGate(host, port); } catch (e) { peek = null; }
          if (peek && peek.ok && !peek.first && peek.fp) {
            if (peek.fp !== fp) {
              em.emit('status', { state: 'error', text: (host === o.host ? '主机' : '跳板') + '密钥指纹不匹配：' + fp + '（钉扎 ' + peek.fp + '），可能存在中间人攻击' });
              return false;
            }
            em.emit('status', { state: 'info', host, fp, text: '主机密钥指纹与已钉扎一致，自动连接: ' + fp });
            return true;
          }
        }
        rec.verify = verify;
        rec.fp = fp;
        rec.port = port;
        // 注意不能命名为 key：本函数参数即 key，同作用域 const 遮蔽会让上方 String(key) 落入
        // TDZ 抛 ReferenceError（被 catch 吞成 return false，表现为首连即「指纹校验失败」拒连）
        const qKey = fpQueueKeyOf(host, port); // host:port 粒度排队：放行只作用于同一 host:port
        const arr = this._pendingVerify.get(qKey);
        if (arr) arr.push(rec);
        else this._pendingVerify.set(qKey, [rec]);
        em.emit('status', { state: 'fingerprint', host, port, fp, text: '首次连接，请核对主机指纹: ' + fp });
        return undefined; // 异步确认，不立即 verify
      } catch (e) {
        return false;
      }
    };
    client.on('keyboard-interactive', makeKi(o.password));
    client.on('error', (err) => {
      em.emit('status', { state: 'error', text: err.message });
      finish('连接失败：' + err.message);
    });
    client.on('close', () => finish('连接已关闭'));

    const cfg = {
      host: o.host,
      port: o.port,
      username: o.username,
      readyTimeout: 12000,
      // 周期 keepalive 探活：NAT/防火墙静默掐断空闲 TCP 后本地 socket 仍是 ESTABLISHED，
      // 无探活时命令写进黑洞要等内核级重传超时（十几分钟）才报错，监控/备份长时间假死
      keepaliveInterval: 15000,
      keepaliveCountMax: 4,
      hostHash: 'sha256',
      hostVerifier: makeVerifier(o.host, o.port, pendingRec, o.expectFp || '')
    };
    // 交互式首连要等人工核对指纹（见上方 readyTimeout 注释）：无人值守路径保持 12 秒快速失败
    cfg.readyTimeout = o.unattended ? 12000 : 120000;
    if (o.privateKey) {
      cfg.privateKey = o.privateKey;
      if (o.keyPassphrase) cfg.passphrase = o.keyPassphrase; // 私钥口令错误时 ssh2 报 decrypt 错误走 error 状态
    }
    if (o.password) { cfg.password = o.password; cfg.tryKeyboard = true; }

    if (o.jump && o.jump.host) {
      // 跳板：先与跳板机建立 SSH（独立指纹确认），ready 后 forwardOut 开「目标:端口」直达通道，
      // 目标 Client 以该通道为 sock 完成真正的目标握手与会话
      jumpClient = new Client();
      jumpClient.on('keyboard-interactive', makeKi(o.jump.password));
      jumpClient.on('error', (err) => {
        em.emit('status', { state: 'error', text: '跳板：' + err.message });
        finish('跳板连接失败：' + err.message);
      });
      jumpClient.on('close', () => { if (!targetStarted) finish('跳板连接已关闭'); });
      jumpClient.on('ready', () => {
        jumpClient.forwardOut('127.0.0.1', 0, o.host, o.port, (err, chan) => {
          if (err) { finish('无法建立跳板通道：' + err.message); return; }
          targetStarted = true;
          cfg.sock = chan;
          client.connect(cfg);
        });
      });
      const jumpCfg = {
        host: o.jump.host,
        port: o.jump.port || 22,
        username: o.jump.username || o.username,
        readyTimeout: 12000,
        keepaliveInterval: 15000,
        keepaliveCountMax: 4,
        hostHash: 'sha256',
        hostVerifier: makeVerifier(o.jump.host, o.jump.port || 22, jumpRec, o.jump.expectFp || '')
      };
      jumpCfg.readyTimeout = o.unattended ? 12000 : 120000; // 跳板同样可能等待人工核对指纹
      if (o.jump.privateKey) {
        jumpCfg.privateKey = o.jump.privateKey;
        if (o.jump.keyPassphrase) jumpCfg.passphrase = o.jump.keyPassphrase;
      }
      if (o.jump.password) { jumpCfg.password = o.jump.password; jumpCfg.tryKeyboard = true; }
      jumpClient.connect(jumpCfg);
    } else {
      client.connect(cfg);
    }

    em.write = (data) => { if (stream && !closed) stream.write(data); };
    // 回写 o.cols/o.rows（与 _telnet 同口径）：reconnect 按首次 connect 的 base 尺寸开新 shell 通道，
    // 不回写则重连后 pty 停留在最初的 80x24，与本地 xterm 尺寸错位（折行错乱、全屏程序花屏）
    em.resize = (cols, rows) => { o.cols = cols; o.rows = rows; if (stream && !closed) stream.setWindow(rows, cols); };
    em._close = () => finish('closed');
    em._client = client; // SFTP 复用同一 SSH 连接按需开通道（会话关闭时随 client.end() 一并失效）
    return em;
  };
  /** @this {any} */
  P._telnet = function (o) {
    /** @type {any} */
    const em = new EventEmitter();
    const sock = net.createConnection({ host: o.host, port: o.port });
    const decoder = makeDecoder(o.encoding); // 处理跨包的多字节（gbk 会话按 gbk 解码）
    let buf = Buffer.alloc(0);
    let closed = false;
    // 连接超时（默认 12s，测试可传 opts.timeout 缩短）；连接建立后关闭空闲超时
    sock.setTimeout(o.timeout || 12000);
    const send = (b) => { if (!sock.destroyed) sock.write(b); };
    const finish = (reason) => {
      if (loginTimer) { clearTimeout(loginTimer); loginTimer = null; }
      if (closed) return;
      closed = true;
      try { sock.destroy(); } catch (e) { /* ignore */ }
      try { decoder.end(); } catch (e) { /* ignore */ }
      em.emit('end', reason || '连接已关闭');
    };

    // Telnet 明文登录自动应答（可选，o.autoLogin）。Telnet 协议无传输层认证（SSH 的认证在 _ssh
    // 握手期完成），登录靠设备弹出 Username:/Password: 提示由人工输入——后台监控无人工介入，
    // 不应答则永远等不到提示符，命令全部被吞。状态机：0 等用户名提示 → 1 已发用户名 →
    // 2 已发密码 → 3 终止（完成/失败/超窗）。仅在 password 非空时启用。
    const autoLogin = !!o.autoLogin && String(o.password || '').length > 0;
    let loginPhase = autoLogin ? 0 : 3;
    let loginBuf = '';
    let loginPwdRetry = false;
    // 登录窗口 30s：超窗后不再应答——防登录完成很久后，设备输出恰好以 "Password:" 字样结尾
    // （chunk 边界落在提示冒号处）时把凭据误发进命令行
    let loginTimer = autoLogin ? setTimeout(() => { loginPhase = 3; }, 30000) : null;
    const loginFail = (text) => {
      loginPhase = 3;
      em.emit('status', { state: 'error', text });
      finish(text);
    };
    const loginFeed = (plain) => {
      if (loginPhase >= 3) return;
      loginBuf = (loginBuf + plain).slice(-160); // 提示符可能跨包拆分（"Usernam"+"e: "），滑窗匹配尾部
      // 登录后设备弹出「需要人工决定」的对话框——典型是华为 VRP 强制改初始口令：
      //   `Warning: The initial password poses security risks. The password needs to be changed, Continue? [Y/N]:`
      // 一旦出现，**必须立刻停止登录自动化**：后续的 `Please enter old/new password:` 会被登录状态机
      // 当成登录提示而重发登录口令，最后以「Telnet 认证失败：密码被设备拒绝」误报并断开会话——
      // 真机实测（192.168.50.102）：交互式应答 y 之后正是被自家状态机打断，人工根本无法完成改密。
      // 注意**只停止接管、不擅自断链**：`Continue? [Y/N]` 这个通用形态在登录后 30s 窗口内也可能来自
      // 普通确认提示（真机实测：`snmp-agent sys-info version v2c` 回显 "This protocol is insecure…
      // Continue? [Y/N]"、save 的保存确认等），那时该由上层（下发管道的 CONFIRM_RE / 保存自动应答）
      // 或人处理——只有**明确是"初始口令必须改"**这种无人值守办不到的事才中止并如实报原因。
      const pwdDialog = /(?:initial\s+password|password\s+needs?\s+to\s+be\s+changed|must\s+be\s+changed)/i.test(loginBuf);
      if (pwdDialog || /Continue\?\s*\[Y\/N\]/i.test(loginBuf)) {
        loginPhase = 3;
        if (pwdDialog && o.unattended) {
          loginFail('设备要求先修改初始口令（' + String(o.host) + '）：请在设备本地/SSH/Web 首次登录改密后再采集（无人值守不代改口令）');
        }
        return;
      }
      // **登录成功判据**：口令已提交（phase 2）后出现命令行提示符即可认定登录完成，立刻停止接管。
      // 没有这条判据时状态机会一直盯到 30s 超窗，期间登录后任何以 `…Password:` 结尾的交互提示
      // （真机实测：`snmp-agent usm-user v3 X authentication-mode sha2-256` 会弹
      //  `Enter Password:` / `Confirm Password:`）都被当成登录提示重发登录口令，最后以
      // 「Telnet 认证失败：密码被设备拒绝」断链——Web Shell 里人工配置口令同样会被打断。
      // 只取最后一行判定，避免 banner 里的 `>`/`]` 之类误判（提示符形态与 monitor/runOneShot 同口径）。
      if (loginPhase === 2) {
        const lastLine = (loginBuf.split(/\r?\n/).filter(x => x.trim()).pop() || '').trim();
        if (lastLine && /^[A-Za-z0-9_.\-\[\]()/:<> +]{0,80}[>#\]]/.test(lastLine)) { loginPhase = 3; return; }
      }
      // 提示符后的尾随空白只认空格/制表符：登录提示总是行内等待输入，永不被 \r\n 收尾。
      // 华为 VRP 真机会在收下口令后单独回包一个 \r\n 换行，若尾随 \s 也匹配，滑窗尾串
      // "Password: \r\n" 仍命中重发逻辑，口令被二次发送并落在命令行提示符上明文回显。
      if (/(?:user\s*name|username|login)[ \t]*[:：][ \t]*$/i.test(loginBuf)) {
        if (loginPhase === 2) { loginFail('Telnet 认证失败：用户名或密码被设备拒绝'); return; } // 密码已提交仍要用户名＝凭据被拒
        if (loginPhase === 0) { loginPhase = 1; send(String(o.username) + '\r\n'); }
        // phase 1 的重复 Username:（重印提示）不重复发送，等 Password:
      } else if (/password[ \t]*[:：][ \t]*$/i.test(loginBuf)) {
        // 口令发送前剔除 C0 控制字符：真实终端上口令本就无法输入 \r\n 等控制符；
        // 恶意工程/表格把口令字段填成「x\r\n<命令>」时，不剔除会在自动登录阶段注入额外命令行
        const pw = String(o.password || '').replace(/[\u0000-\u001f\u007f]/g, '');
        if (loginPhase === 2) {
          if (loginPwdRetry) { loginFail('Telnet 认证失败：密码被设备拒绝'); return; }
          loginPwdRetry = true; // 密码提示重印（探测空行落在提示上）：容忍一次重发
          send(pw + '\r\n');
          return;
        }
        loginPhase = 2; // phase 0/1：有些设备只要密码不要用户名
        send(pw + '\r\n');
      }
    };
    const sendNaws = () => {
      // RFC1073：NAWS 载荷为 16 位大端（65535 表示「未知」），载荷内出现 0xFF 必须双写 IAC 转义，否则被服务端当作 IAC 误读
      const enc = (v) => {
        v = Math.min(Math.max(v, 10), 65535);
        return [(v >> 8) & 0xff, v & 0xff].flatMap((b) => (b === IAC ? [IAC, IAC] : [b]));
      };
      send(Buffer.from([IAC, SB, OPT_NAWS, ...enc(o.cols), ...enc(o.rows), IAC, SE]));
    };

    sock.on('connect', () => {
      em.emit('status', { state: 'connected', text: `已连接 ${o.host}:${o.port}（Telnet）` });
      // 请求服务器回显 + 双方启用 SGA + NAWS 窗口尺寸
      send(Buffer.from([IAC, DO, OPT_ECHO, IAC, WILL, OPT_SGA, IAC, DO, OPT_SGA, IAC, DO, OPT_NAWS]));
      sendNaws();
    });
    let firstData = false;
    sock.on('data', (chunk) => {
      if (!firstData) { firstData = true; sock.setTimeout(0); } // 收到首包后关闭空闲超时
      buf = Buffer.concat([buf, chunk]);
      const out = [];
      while (buf.length) {
        const i = buf.indexOf(IAC);
        if (i < 0) { out.push(buf); buf = Buffer.alloc(0); break; }
        if (i > 0) { out.push(buf.slice(0, i)); buf = buf.slice(i); }
        if (buf.length < 2) break;
        const cmd = buf[1];
        if (cmd === IAC) { out.push(Buffer.from([IAC])); buf = buf.slice(2); continue; }
        if (cmd === SB) {
          const j = buf.indexOf(Buffer.from([IAC, SE]), 2);
          if (j < 0) {
            // 畸形/恶意对端持续发 IAC SB 不收尾：滞留缓冲设上限，超限断链防内存无界增长
            if (buf.length > 64 * 1024) { finish('协议数据异常：子协商无结束符'); return; }
            break;
          }
          buf = buf.slice(j + 2);
          continue;
        }
        if (cmd === WILL || cmd === WONT || cmd === DO || cmd === DONT) {
          if (buf.length < 3) break;
          const opt = buf[2];
          if (cmd === WILL) {
            if (opt === OPT_ECHO) send(Buffer.from([IAC, DO, OPT_ECHO]));       // 服务器回显
            else if (opt === OPT_SGA) send(Buffer.from([IAC, DO, OPT_SGA]));
            else send(Buffer.from([IAC, DONT, opt]));
          } else if (cmd === DO) {
            if (opt === OPT_SGA) send(Buffer.from([IAC, WILL, OPT_SGA]));
            else send(Buffer.from([IAC, WONT, opt]));
          }
          buf = buf.slice(3);
          continue;
        }
        buf = buf.slice(2); // 其它命令（NOP 等）丢弃
      }
      if (out.length) {
        const plain = decoder.write(Buffer.concat(out));
        loginFeed(plain); // 自动登录应答先于 output 事件（monitor 侧无人值守，靠这里回填凭据）
        em.emit('output', plain);
      }
    });
    sock.on('timeout', () => {
      em.emit('status', { state: 'error', text: '连接超时' });
      finish('连接超时：请检查主机地址和端口是否可达');
    });
    sock.on('error', (err) => {
      em.emit('status', { state: 'error', text: err.message });
      finish('连接失败：' + err.message);
    });
    sock.on('close', () => finish('连接已关闭'));

    em.write = (data) => { if (!closed) send(Buffer.from(String(data), 'utf8')); };
    em.resize = (cols, rows) => {
      o.cols = cols; o.rows = rows;
      if (!closed && sock.readyState === 'open') sendNaws();
    };
    em._close = () => finish('closed');
    return em;
  };

};
