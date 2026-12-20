// @ts-check
/* NetTopo 真机测试共用底座：实验环境部署 + SSH 控制通道 + 设备侧命令执行
 * ---------------------------------------------------------------------------
 * test/live.js（真机集成测试）与 test/gui-live.js（真机 GUI 集成测试）共用：
 *   - connectSsh / exec：到实验机的控制通道（sudo 口令走 stdin，不进 argv）
 *   - provision / teardown / readInventory：通过控制通道执行 test/live-lab.sh（up/down/inv）
 *   - ourAddress：测试机在实验机侧看到的来源地址（设备 → 测试机方向的回连目标）
 *   - makeDevHelpers：经设备自身管理口执行命令（runOneShot 包装）
 * 说明：本模块只做「怎么连上实验环境」，不含任何用例与断言；断言留在各自的入口脚本里。
 */
'use strict';
const os = require('os');
const net = require('net');
const path = require('path');
const { Client } = require('ssh2');
const { createHash } = require('crypto');

/** 建立到实验机的控制通道（返回 ssh2 Client） */
function connectSsh(opts) {
  const o = opts || {};
  const expected = String(o.hostFingerprint || process.env.NETTOPO_LAB_FINGERPRINT || '').trim();
  return new Promise((resolve, reject) => {
    const c = new Client();
    c.on('ready', () => resolve(c)).on('error', (e) => reject(e))
      .connect({
        host: o.host, port: o.port || 22, username: o.user, password: o.pass,
        hostVerifier: (key) => {
          const fp = 'SHA256:' + createHash('sha256').update(key).digest('base64').replace(/=+$/, '');
          console.log('[lab] 实验机 SSH 指纹 ' + fp);
          if (!expected || expected === fp) return true;
          reject(new Error('实验机 SSH 指纹与指定值不一致，已拒绝连接'));
          return false;
        },
        readyTimeout: o.timeoutMs || 20000
      });
  });
}

/** 在控制通道上执行命令；opts.sudo 时以 root 执行（口令从 stdin 读，避免出现在进程参数里） */
function exec(conn, cmd, opts) {
  const o = opts || {};
  return new Promise((resolve) => {
    // 保留命令中的变量和命令替换，交给目标 bash 执行，避免登录 shell 提前展开。
    const quoted = "'" + cmd.replace(/'/g, "'\\''") + "'";
    conn.exec((o.sudo ? "sudo -S -p '' bash -c " + quoted : cmd), { pty: false }, (err, stream) => {
      if (err) { resolve({ code: -1, out: '', err: err.message }); return; }
      let out = '', errOut = '', code = 0;
      if (o.sudo) stream.write(String(o.rootPass == null ? '' : o.rootPass) + '\n');
      stream.on('close', (c) => { code = c == null ? -1 : c; resolve({ code, out, err: errOut }); });
      stream.on('data', (d) => { out += d.toString('utf8'); if (o.echo) process.stdout.write(d); });
      stream.stderr.on('data', (d) => { errOut += d.toString('utf8'); if (o.echo) process.stderr.write(d); });
    });
  });
}

/** 供外部测试机同步项目文件，部署脚本本身无需落地。 */
function upload(conn, local, remote) {
  return new Promise((resolve, reject) => {
    conn.sftp((e, sftp) => {
      if (e) { reject(e); return; }
      sftp.fastPut(local, remote, (err) => {
        sftp.end();
        if (err) reject(err);
        else resolve(remote);
      });
    });
  });
}

// 每次执行本地同一份脚本，统一 CRLF，避免依赖或覆盖实验机的共享临时文件。
function runLab(conn, o, action, envPrefix = '') {
  const script = require('fs').readFileSync(o.script || path.join(__dirname, 'live-lab.sh'), 'utf8').replace(/\r\n/g, '\n');
  const cmd = envPrefix + " bash -s -- " + action + " <<'NETTOPO_SCRIPT_END'\n" + script + "\nNETTOPO_SCRIPT_END";
  return exec(conn, cmd, { sudo: true, rootPass: o.rootPass });
}

/** 执行 test/live-lab.sh up；返回设备清单（inventory）。
 *  opts: { host, rootPass, script, onLine } —— onLine 用于把 [live-lab] 行转发到测试输出 */
async function provision(conn, opts) {
  const o = opts || {};
  // 默认仅向 SSH 控制通道的测试机发布管理面，显式网段用于多客户端实验。
  const clientNet = o.clientNet || process.env.NETTOPO_LAB_CLIENT_NET || (await ourAddress(conn, o.host)) + '/32';
  const [address, bits, extra] = clientNet.split('/');
  if (!net.isIPv4(o.host) || !net.isIPv4(address) || extra !== undefined || !/^(?:[0-9]|[12]\d|3[0-2])$/.test(bits)) {
    throw new Error('请指定实验机 IPv4 和有效的测试网段（--client-net）');
  }
  const user = o.user || 'a';
  if (!/^[a-zA-Z_][a-zA-Z0-9_.-]*$/.test(user)) throw new Error('实验机账户名格式不支持');
  const r = await runLab(conn, o, 'up', `LAB_PUBLIC_IP=${o.host} CLIENT_NET=${clientNet} LAB_USER=${user}`);
  const lines = r.out.split('\n');
  if (o.onLine) for (const l of lines) if (/^\[live-lab\]/.test(l)) o.onLine(l);
  const m = r.out.match(/^NETTOPO_LAB_INVENTORY=(.+)$/m);
  if (r.code !== 0 || !m) throw new Error('未拿到设备清单（部署失败）：\n' + r.out.slice(-1500) + r.err.slice(-500));
  return JSON.parse(m[1]);
}

/** 读已部署环境的设备清单（不重新部署） */
async function readInventory(conn, opts) {
  const o = opts || {};
  if (!net.isIPv4(o.host) || !/^[a-zA-Z_][a-zA-Z0-9_.-]*$/.test(o.user)) throw new Error('未指定有效的实验机 IPv4 和账户名');
  const r = await runLab(conn, o, 'inv', `LAB_PUBLIC_IP=${o.host} LAB_USER=${o.user}`);
  const m = r.out.match(/^NETTOPO_LAB_INVENTORY=(.+)$/m);
  if (r.code !== 0 || !m) throw new Error('拿不到设备清单：先跑一次不带 --skip-setup 的完整流程');
  return JSON.parse(m[1]);
}

async function teardown(conn, opts) {
  const o = opts || {};
  const r = await runLab(conn, o, 'down');
  if (o.onLine) for (const l of r.out.split('\n')) if (/^\[live-lab\]/.test(l)) o.onLine(l);
  if (r.code !== 0) throw new Error('拆除失败：' + r.err.slice(-500));
  return r;
}

/** 测试机在实验机侧看到的来源地址（$SSH_CLIENT 首字段）；退路：与实验机同网段的本机地址 */
function ourAddress(conn, labHost) {
  return exec(conn, 'echo "$SSH_CLIENT"').then((r) => {
    const ip = String(r.out || '').trim().split(/\s+/)[0];
    // 回环地址不能作为设备回连目标（在实验机本机跑测试时 SSH_CLIENT 可能是 127.0.0.1）
    if (net.isIPv4(ip) && !/^127\./.test(ip)) return ip;
    const lab = String(labHost || '').split('.').slice(0, 3).join('.') + '.';
    for (const list of Object.values(os.networkInterfaces())) {
      for (const a of list || []) if (a.family === 'IPv4' && !a.internal && a.address.startsWith(lab)) return a.address;
    }
    return '';
  });
}

/** 经设备自身管理口执行命令的助手（复用 runOneShot，输出合并为一个文本） */
function makeDevHelpers(shell, opts) {
  const o = opts || {};
  const joined = (r) => ((r && r.outputs) || []).map(x => x.text || '').join('\n');
  const devRun = (dev, cmd, waitMs) => shell.runOneShot({
    protocol: 'ssh', host: dev.host, port: dev.sshPort, username: dev.sshUser, password: o.pass,
    commands: Array.isArray(cmd) ? cmd : [cmd], waitMs: waitMs || 900
  });
  return {
    joined,
    devRun,
    devCli: async (dev, cmd, waitMs) => {
      const r = await devRun(dev, 'nt-cli -c ' + JSON.stringify(cmd), waitMs);
      return { ok: r.ok, text: joined(r), raw: r };
    }
  };
}

module.exports = { connectSsh, exec, upload, provision, readInventory, teardown, ourAddress, makeDevHelpers };
