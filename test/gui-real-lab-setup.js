// @ts-check
/* NetTopo 真机 GUI 测试 · 协议环境准备（华为 S6700 / YunShan OS）
 * ---------------------------------------------------------------------------
 * 幂等配置：sysname、SNMPv3 用户、OSPF（管理网段）、保存配置。
 * 用法：NETTOPO_REAL_PASS='口令' node test/gui-real-lab-setup.js
 * 说明：设备安全策略禁用 SNMP v1/v2c（WEAKEA），因此 L2 推断的 community 通道无法启用；
 *       本脚本只启用 v3，并在结束时报出检测结果。
 * 回滚：system-view → undo ospf 1 / undo snmp-agent usm-user v3 nettopo nettopogroup /
 *       undo snmp-agent group v3 nettopogroup / undo snmp-agent；sysname 改为原值。
 * ---------------------------------------------------------------------------
 */
'use strict';
const { ShellManager } = require('../js/shell.js');
const HOSTS = (process.env.NETTOPO_REAL_HOSTS || '192.168.50.101,192.168.50.102,192.168.50.103,192.168.50.104').split(',').map(s => s.trim()).filter(Boolean);
const USER = process.env.NETTOPO_REAL_USER || 'netadmin';
const PASS = process.env.NETTOPO_REAL_PASS || process.env.NETTOPO_PW || '';
const AUTH = process.env.NETTOPO_REAL_SNMP_AUTH || 'Auth@12345';
const PRIV = process.env.NETTOPO_REAL_SNMP_PRIV || 'Priv@12345';
const sleep = (ms) => new Promise(r => setTimeout(r, ms));
let buf = '', pos = 0, sid = null;
const sm = new ShellManager({ logDir: null });
sm.on('output', (id, d) => { if (id === sid) buf += String(d); });
sm.on('status', (id, info) => { if (id === sid && info.state === 'fingerprint') sm.trustFingerprint(info.host || '', true); });
async function waitPrompt(ms) {
  const t0 = Date.now();
  for (;;) {
    const seg = buf.slice(pos);
    const yn = /\[Y\/N\]:/i.exec(seg);
    if (yn) { sm.write(sid, 'Y\r\n'); pos += yn.index + yn[0].length; await sleep(450); continue; }
    const m = /[\[<][^\]>]+[\]>]\s*$/.exec(seg);
    if (m) { pos += m.index + m[0].length; return seg.slice(0, m.index); }
    if (Date.now() - t0 > (ms || 15000)) return '[TIMEOUT]' + seg.slice(-160);
    await sleep(150);
  }
}
async function cmd(c, ms) { sm.write(sid, c + '\r\n'); const out = await waitPrompt(ms || 15000); return String(out || ''); }
(async () => {
  if (!PASS) { console.error('缺少口令：设置 NETTOPO_REAL_PASS'); process.exit(1); }
  for (let i = 0; i < HOSTS.length; i++) {
    const host = HOSTS[i]; const idx = String(i + 101);
    console.log('\n===== ' + host + ' =====');
    buf = ''; pos = 0;
    const r = sm.connect({ protocol: 'ssh', host, port: 22, username: USER, password: PASS });
    if (!r.ok) { console.error('连接失败：' + r.error); continue; }
    sid = r.id;
    await waitPrompt(20000);
    await cmd('screen-length 0 temporary');
    await cmd('system-view');
    console.log(await cmd('sysname SW' + idx));
    await cmd('snmp-agent');
    console.log(await cmd('snmp-agent sys-info version v3'));
    console.log(await cmd('snmp-agent group v3 nettopogroup privacy'));
    console.log(await cmd('snmp-agent usm-user v3 nettopo nettopogroup authentication-mode sha2-256 ' + AUTH + ' privacy-mode aes128 ' + PRIV));
    console.log(await cmd('snmp-agent protocol source-status all-interface'));
    console.log(await cmd('ospf 1 router-id 0.0.0.' + idx));
    await cmd('area 0');
    console.log(await cmd('network 192.168.50.0 0.0.0.255'));
    await cmd('quit'); await cmd('quit'); await cmd('quit');
    console.log(await cmd('save', 20000));
    console.log('OSPF 邻居：\n' + (await cmd('display ospf peer brief', 20000)).slice(-500));
    console.log('SNMP 用户：\n' + (await cmd('display snmp-agent usm-user', 15000)).slice(-400));
    sm.close(sid);
  }
  sm.closeAll();
  console.log('\n协议环境准备完成。');
})().catch(e => { console.error('FATAL ' + (e && e.stack || e)); try { sm.closeAll(); } catch (_) {} process.exit(1); });