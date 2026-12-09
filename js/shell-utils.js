// @ts-check
/* ============================================================
 * NetTopo shell-utils.js —— Web Shell 纯工具
 * （配置下发危险命令闸门 / 日志命名与时间戳 / SFTP 远端路径 / 编码解码器）
 * 阶段 4 从 shell.js 拆出（主进程纯 Node，不依赖 Electron）。
 * ============================================================ */
'use strict';
const { StringDecoder } = require('string_decoder');

/** 单个会话审计日志文件大小上限（超出滚动新文件，防高输出会话占满磁盘） */
const SHELL_LOG_MAX_BYTES = 32 * 1024 * 1024;
/** WebShell 审计日志保留天数（跨天清理，与监控日志/内置 syslog 服务同口径）：此前只有单文件
 *  滚动、无总量回收，长期运行会把 userData 所在盘无界写满 */
const WEBLOG_KEEP_DAYS = 90;
/** 交互式 Web Shell 会话数上限（后台监控/采集不占名额）：防群发或注入的渲染层无上限建连 */
const MAX_UI_SESSIONS = 32;
/** 半行缓冲上限（与 monitor-parse 同口径）：设备长时间不输出换行时强制断行，防主进程内存被撑爆 */
const MAX_LINEBUF_CHARS = 256 * 1024;

/* ---------- 配置下发：危险命令闸门（主进程独立实现） ---------- */
/** 危险命令分段归一化：与渲染层 U.deploySegments **同口径、互不依赖**（两侧各有一份，
 *  渲染层被绕过时主进程仍拦得住）。原先两侧都按整行行首锚定，`do reload`（配置模式里的
 *  exec 命令）、`sudo reboot`（FRR/Linux 设备是产品自身支持的写法）、`x; reload`、
 *  `/sbin/reboot` 都能绕过——现在先拆片段（去引号、按分隔符切段、剥 do/sudo/vtysh/nt-cli
 *  包装与 -c 选项、纯路径取末段），再逐片段比对清单。 */
function deploySegments(line) {
  const out = [];
  const src = String(line == null ? '' : line).trim();
  if (!src) return out;
  for (let seg of src.replace(/["']/g, ' ').split(/;|&&|\|\||\|/)) {
    // 多个 -c 的包装行（`vtysh -c "conf t" -c "reload"`）：每个 -c 后的参数都是独立命令，
    // 必须各自参与比对，否则第二个 -c 之后的 reload 等危险命令会漏检（与渲染层同口径）
    for (const part of String(seg).split(/\s+(?:-c|--command)(?:\s+|=)/)) {
      seg = String(part).trim();
      if (!seg) continue;
      let prev = '', guard = 0;
      while (prev !== seg && guard++ < 8) {
        prev = seg;
        // 先剥包装命令，再剥选项：sudo 的带参选项（-u root / -g wheel / --user=root / -uroot）
        // 必须连同参数一起剥掉，否则 `sudo -u root reboot` 会被归一成 `root reboot`，
        // 禁止/告警清单按片段行首锚定就漏检了（选项表见 sudo(8)）。
        seg = seg.replace(/^(?:sudo|do|vtysh|nt-cli)\b\s*/i, '')
          .replace(/^--(?:user|group|prompt|close-from|login-class|role|type|other-user|chdir|chroot)(?:=\S+|\s+\S+)\s*/, '')
          .replace(/^--[A-Za-z][A-Za-z0-9-]*(?:=\S+)?\s*/, '')
          .replace(/^-[ugpChtrUTDR](?:#\S+|\s*\S+)\s*/, '')
          .replace(/^(?:-[A-Za-z]|--[A-Za-z][A-Za-z-]*)\s*/, '')
          .replace(/^[^A-Za-z0-9/._-]+/, '')
          .replace(/[^A-Za-z0-9/._-]+$/, '')
          .trim();
      }
      if (!seg) continue;
      out.push(seg);
      // 纯路径（无空格）额外取末段：/sbin/reboot → reboot（含空格的说明文字不取，防误判）
      if (!/\s/.test(seg) && /\//.test(seg)) {
        const base = seg.replace(/^.*\//, '');
        if (base && base !== seg) out.push(base);
      }
    }
  }
  return out;
}
/** 不可逆动作清单（与渲染层 U.DEPLOY_FORBIDDEN 同口径）：重启 / 擦除 / 格式化 / 恢复出厂 / 删文件 */
const DEPLOY_FORBIDDEN = [
  /^reload\b/i, /^reboot\b/i, /^erase\b/i, /^format\b/i, /^factory-reset\b/i,
  /^reset\s+saved-configuration\b/i, /^write\s+erase\b/i, /^undo\s+startup\s+saved-configuration\b/i,
  /^startup\s+saved-configuration\b/i, /^delete\b/i, /^undelete\b/i,
  /^(rm|rmdir|mkfs|dd|fdisk|parted|mkswap)\b/i, /^shutdown\s+[-/]/, /^boot\b/i, /^patch\b/i
];
/** 命中禁止清单时返回命中的**片段**（便于错误信息定位），否则 null */
function forbiddenHit(line) {
  for (const s of deploySegments(line)) {
    if (DEPLOY_FORBIDDEN.some(re => re.test(s))) return s;
  }
  return null;
}
/** 需调用方**显式确认**才放行的告警类命令（与渲染层 U.DEPLOY_WARN 同口径）：
 *  删除/关闭/清除/复位类——不可逆性弱于禁止清单，但同样不该「顺手就下发」。 */
const DEPLOY_WARN = [
  { re: /^(undo|no)\s+/i, why: '删除或关闭类命令' },
  { re: /^(clear|reset|default)\b/i, why: '清除/复位类命令' },
  { re: /^shutdown\s*$/i, why: '关闭接口（业务中断）' }
];
/** 管理面通道关键字：变更里对它们的删除/关闭可能自断管理连接 */
const DEPLOY_MGMT_RE = /\b(ssh|stelnet|telnet|snmp-agent|snmp-server|ip\s+http|http\s+server|https|web-manager|netconf|restconf|management)\b/i;
/** 告警类命中判定（返回原因文本，未命中返回 null） */
function warnHit(line) {
  for (const s of deploySegments(line)) {
    const w = DEPLOY_WARN.find(x => x.re.test(s));
    if (w) return w.why + '（' + s + '）';
  }
  return null;
}
/** 是否可能自断管理通道（对管理协议对象执行 undo/no） */
function selfLockHit(line) {
  for (const s of deploySegments(line)) {
    if (/^(undo|no)\s+/i.test(s) && DEPLOY_MGMT_RE.test(s)) return s;
  }
  return null;
}
/** AI 命令助手 auto 模式专用的「降级人工确认」类：账号/口令/AAA/SNMP 凭据/ACL/远程拷贝等
 *  安全敏感变更。这些动作不在禁止清单（业务上合法），但经提示注入的 LLM 输出静默落到设备上
 *  等于开了后门——auto 直执行前必须转人工确认。仅 AI 路径使用，不影响配置变更下发的清单语义。 */
const AI_CONFIRM_RES = [
  { re: /^(local-user|username|user|useradd|adduser|passwd)\b/i, why: '创建/修改设备账号' },
  { re: /^(aaa)\b/i, why: '修改 AAA 认证' },
  { re: /\b(password|passphrase|community)\b/i, why: '口令/团体字类变更' },
  { re: /^(snmp-agent|snmp-server)\b/i, why: '修改 SNMP 配置' },
  { re: /^(copy|put|get)\b.*\b(tftp|ftp|scp|sftp)\b/i, why: '与远程文件服务器互拷（配置外传风险）' },
  { re: /^(ip\s+acl|acl\s+number|firewall)\b/i, why: 'ACL/防火墙规则变更' },
  { re: /^(ssh|telnet)\s+[^\s]+@/i, why: '从设备外连其它主机' }
];
/** 命中 AI 确认类返回原因文本，未命中返回 null */
function aiConfirmHit(line) {
  for (const s of deploySegments(line)) {
    for (const x of AI_CONFIRM_RES) { if (x.re.test(s)) return x.why; }
  }
  return null;
}

/** 文件名/目录名安全化（与 monitor.js 同款）：白名单外字符替换 + 剔除穿越成分与首尾点号 */
function sanitizeLogName(s) {
  let out = String(s == null ? '' : s);
  out = out.replace(/[\\/:*?"<>|\u0000-\u001f\u007f]/g, '_').trim();
  out = out.replace(/\.\./g, '_').replace(/^\.+/, '').replace(/[. ]+$/, '');
  if (!out) out = 'unknown';
  // Windows 保留设备名（CON/NUL/COM1…）：判定看首个圆点前的词干（con.a.b 同样保留），
  // 写入会静默失败，前缀下划线规避（与 monitor.js/backup-store 口径一致）
  if (/^(con|prn|aux|nul|clock\$|com[1-9]|lpt[1-9])(?:\.|$)/i.test(out)) out = '_' + out;
  if (out.length > 60) out = out.slice(0, 60);
  return out;
}
const p2 = (n) => String(n).padStart(2, '0');
/** 指纹待确认队列的键：host[:port]（与 monitor.js fpKeyOf 权威信任库、渲染层 fpKeyOf 同口径：
 *  默认 22 端口省略后缀，非 22 端口带 :port 后缀）。SSH 主机密钥本就按「主机 + 端口」隔离——
 *  同一 host 经不同端口可能是两台完全不同的设备，只按 host 排队/放行会把 A 端口的确认
 *  误放行 B 端口的握手（用户核对的是 A 的指纹，B 的握手却被放行）。 */
function fpQueueKeyOf(host, port) {
  const h = String(host == null ? '' : host).trim();
  const p = parseInt(port, 10);
  return (p && p !== 22) ? h + ':' + p : h;
}
function logStamp(d) {
  d = d || new Date();
  return d.getFullYear() + p2(d.getMonth() + 1) + p2(d.getDate()) + '_' + p2(d.getHours()) + p2(d.getMinutes()) + p2(d.getSeconds());
}
function logDateDir(d) {
  d = d || new Date();
  return d.getFullYear() + '-' + p2(d.getMonth() + 1) + '-' + p2(d.getDate());
}

/* ---------- SFTP 辅助 ---------- */
/** 远程路径白名单校验：非空、无 NUL、限长 4096（SFTP 服务端自带权限体系，本地只挡明显异常）。
 *  空串按当前目录（'.'）处理由调用方决定；返回规范化后的字符串或空串（表示无效）。 */
function cleanSftpRemotePath(p, allowEmpty) {
  let s = String(p == null ? '' : p);
  if (!s.trim() && allowEmpty) s = '.';
  if (!s || s.length > 4096 || s.indexOf('\0') >= 0) return '';
  return s;
}
/** 远程 POSIX 路径拼接（浏览面板导航 / 上传目标文件名用）：
 *  SFTP 服务端几乎都为 POSIX 路径语义（Windows OpenSSH 同样接受 /），统一按 / 拼接。 */
function sftpRemoteJoin(dir, name) {
  dir = String(dir == null ? '.' : dir).trim() || '.';
  name = String(name == null ? '' : name).trim().replace(/[\r\n\0]/g, '');
  if (!name || name === '.' || name === '..' || name.indexOf('/') >= 0) return '';
  if (dir === '.' || dir === '' || dir === '~') return name;
  return (dir.endsWith('/') ? dir : dir + '/') + name;
}
/** 字节数人性化（1 位小数 KB/MB/GB；B 原样） */
function fmtSftpSize(n) {
  if (!Number.isFinite(Number(n)) || n < 0) return '';
  if (n < 1024) return n + ' B';
  const units = ['KB', 'MB', 'GB', 'TB'];
  let v = n;
  for (const u of units) { v /= 1024; if (v < 1024 || u === 'TB') return v.toFixed(v >= 100 ? 0 : 1) + ' ' + u; }
  return '';
}

/* ---------- 终端输出解码（编码可选：utf8 / gbk） ---------- */
/** 流式解码器：缓存跨包的多字节半字符。utf8 用 StringDecoder（零依赖）；
 *  gbk 用 TextDecoder（Node/Electron 均为全量 ICU，small-icu 环境不支持 gbk 时回落 utf8）。
 *  仅输出方向解码：输入（键入）方向统一 UTF-8 写入，老设备中文输入请用 ASCII 命令名。 */
function makeDecoder(encoding) {
  if (encoding === 'gbk') {
    try {
      const dec = new TextDecoder('gbk');
      return {
        encoding: 'gbk',
        write: (buf) => dec.decode(buf, { stream: true }),
        end: () => { try { return dec.decode(); } catch (e) { return ''; } }
      };
    } catch (e) { /* small-icu 构建：无 gbk 支持回落 utf8 */ }
  }
  const dec = new StringDecoder('utf8');
  return { encoding: 'utf8', write: (buf) => dec.write(buf), end: () => dec.end() };
}

module.exports = { SHELL_LOG_MAX_BYTES, WEBLOG_KEEP_DAYS, MAX_UI_SESSIONS, MAX_LINEBUF_CHARS, deploySegments, forbiddenHit, warnHit, selfLockHit, aiConfirmHit, sanitizeLogName, fpQueueKeyOf, logStamp, logDateDir, cleanSftpRemotePath, sftpRemoteJoin, fmtSftpSize, makeDecoder };
