// @ts-check
/* ============================================================
 * NetTopo shell-pure.js —— Web Shell 纯函数（录像解析 / 群发对比 / 书签清洗 /
 * 模糊匹配 / 命令历史合并 / 恢复列表 / 破坏性命令判定）
 * 阶段 4 从 shell-ui.js 拆出：浏览器经 globalThis.TopoShellPure 使用，Node 测试直接 require。
 * ============================================================ */
'use strict';
(function (/** @type {any} */ global) {
/** 会话录像解析（纯函数，Node 测试可 require）：JSONL 每行 {t, dir, d}；
 *  只保留 dir='out' 条目并按 t 升序，meta 行解析为对象；返回 { meta, entries, duration } */
function parseRecording(content) {
  const entries = [];
  let meta = null;
  for (const line of String(content == null ? '' : content).split(/\r?\n/)) {
    const s = line.trim();
    if (!s) continue;
    let j;
    try { j = JSON.parse(s); } catch (e) { continue; } // 坏行宽容跳过
    if (!j || typeof j !== 'object' || !Number.isFinite(j.t) || typeof j.d !== 'string') continue;
    if (j.dir === 'meta') { try { meta = JSON.parse(j.d); } catch (e2) { meta = null; } continue; }
    if (j.dir !== 'out') continue; // 回放只呈现终端输出（用户输入的回显已包含在输出流中）
    entries.push({ t: Math.max(0, Math.floor(j.t)), d: j.d });
  }
  entries.sort((a, b) => a.t - b.t);
  return { meta, entries, duration: entries.length ? entries[entries.length - 1].t : 0 };
}
/** 群发结果对比（纯函数，Node 测试可 require）：行在全部输出中都存在视为共有，否则标记差异 */
function diffSessionOutputs(outputs) {
  const arr = (Array.isArray(outputs) ? outputs : []).map(o => ({
    name: String((o && o.name) || ''),
    lines: (Array.isArray(o && o.lines) ? o.lines : []).map(s => String(s == null ? '' : s).replace(/\s+$/, ''))
  }));
  const sets = arr.map(o => new Set(o.lines));
  const common = (t) => sets.length > 0 && sets.every(s => s.has(t));
  return {
    names: arr.map(o => o.name),
    perOut: arr.map(o => o.lines.map(t => ({ text: t, diff: !common(t) })))
  };
}
/* ---- 连接书签（纯函数，Node 测试可 require）：白名单清洗 / 去重键 / 列表解析 ---- */
/** 书签字段清洗：宿主必填，协议/端口/编码白名单化，凭据密文限长；密码不落明文字段。 */
function sanitizeBookmark(b) {
  if (!b || typeof b !== 'object') return null;
  const host = String(b.host == null ? '' : b.host).replace(/[\u0000-\u001f\u007f]/g, '').trim().slice(0, 256);
  if (!host) return null;
  const protocol = b.protocol === 'telnet' ? 'telnet' : 'ssh';
  let port = String(b.port == null ? '' : b.port).replace(/\D/g, '').slice(0, 5);
  if (!(parseInt(port, 10) > 0)) port = protocol === 'telnet' ? '23' : '22';
  const out = {
    name: String(b.name == null ? '' : b.name).replace(/[\u0000-\u001f\u007f\r\n]/g, '').trim().slice(0, 64),
    protocol, host, port,
    username: String(b.username == null ? '' : b.username).replace(/[\u0000-\u001f\u007f\r\n]/g, '').trim().slice(0, 128) || 'admin',
    encoding: b.encoding === 'gbk' ? 'gbk' : 'utf8',
    passwordEnc: (typeof b.passwordEnc === 'string' && b.passwordEnc && b.passwordEnc.length <= 8192) ? b.passwordEnc : ''
  };
  if (b.jump && typeof b.jump === 'object' && String(b.jump.host || '').trim()) {
    out.jump = {
      host: String(b.jump.host).replace(/[\u0000-\u001f\u007f]/g, '').trim().slice(0, 256),
      port: String(b.jump.port == null ? '' : b.jump.port).replace(/\D/g, '').slice(0, 5),
      username: String(b.jump.username == null ? '' : b.jump.username).replace(/[\u0000-\u001f\u007f\r\n]/g, '').trim().slice(0, 128),
      passwordEnc: (typeof b.jump.passwordEnc === 'string' && b.jump.passwordEnc && b.jump.passwordEnc.length <= 8192) ? b.jump.passwordEnc : ''
    };
  }
  return out;
}
/** 书签去重键：协议|宿主|端口|用户名（同键覆盖更新） */
function bookmarkKey(b) {
  if (!b || typeof b !== 'object') return '';
  return (b.protocol || 'ssh') + '|' + String(b.host || '').trim() + '|' + String(b.port || '') + '|' + String(b.username || '').trim();
}
/** 解析书签列表存储（JSON 数组）：坏项清洗丢弃，上限 100 条 */
function parseBookmarkList(json) {
  let arr = null;
  try { arr = JSON.parse(String(json == null ? '' : json)); } catch (e) { return []; }
  if (!Array.isArray(arr)) return [];
  return arr.map(sanitizeBookmark).filter(Boolean).slice(0, 100);
}
/** 模糊匹配评分（快速命令面板用，纯函数）：不区分大小写。
 *  前缀 > 词首 > 连续子串 > 子序列（按跳跃扣分）；不匹配返回 null。 */
function fuzzyScore(query, text) {
  const q = String(query == null ? '' : query).trim().toLowerCase();
  const s = String(text == null ? '' : text).toLowerCase();
  if (!q) return 0;
  if (!s) return null;
  const idx = s.indexOf(q);
  if (idx === 0) return 160;                       // 前缀
  if (idx > 0) {
    const boundary = /[\s:：/\\\][(_\-@|]/.test(s[idx - 1]);
    return (boundary ? 140 : 100) - Math.min(idx, 30); // 词首优先于普通子串，越靠前越好
  }
  // 子序列：逐字符跳跃匹配，累计跳跃距离扣分
  let si = 0, gaps = 0, matched = 0;
  for (let qi = 0; qi < q.length; qi++) {
    const found = s.indexOf(q[qi], si);
    if (found < 0) return null;
    gaps += found - si;
    si = found + 1;
    matched++;
  }
  return Math.max(1, 60 - gaps - (q.length - matched));
}
/** 命令历史合并（纯函数）：同文本频次 +1 并刷新时间，按频次/新近排序，超容量淘汰末尾。
 *  并列决胜用随条目持久化的单调 seq（数组下标每轮裁剪后语义反转，不可用）：
 *  同频且同时刻（同毫秒批量下发的命令）时后写入者靠前，保证淘汰的永远是最旧项。 */
function mergeCmdHistory(list, text, cap) {
  const t = String(text == null ? '' : text).replace(/\r|\n/g, ' ').trim();
  const src = Array.isArray(list) ? list : [];
  if (!t) return src.slice();
  const prev = src.find(x => x && typeof x.text === 'string' && x.text === t);
  const merged = src.filter(x => x && typeof x.text === 'string' && x.text !== t)
    .map(x => ({ text: x.text, n: Math.max(1, Math.floor(Number(x.n) || 1)), at: Number(x.at) || 0, seq: Math.floor(Number(x.seq) || 0) }));
  mergeCmdHistory._seq = (mergeCmdHistory._seq || 0) + 1;
  merged.push({ text: t.slice(0, 512), n: (prev ? Math.floor(Number(prev.n) || 1) : 0) + 1, at: Date.now(), seq: mergeCmdHistory._seq });
  merged.sort((a, b) => (b.n - a.n) || (b.at - a.at) || (b.seq - a.seq));
  return merged.slice(0, Math.max(1, Math.floor(cap) || 60)).map(x => ({ text: x.text, n: x.n, at: x.at, seq: x.seq }));
}
/** 恢复条目去重合并（纯函数，标签恢复列表用）：同键（协议|宿主|端口|用户）移到末尾；
 *  新条目密文为空时保留原密文（重连未带密码不得抹掉已存凭据）；超容量淘汰最旧。 */
function upsertRestoreEntry(list, entry, cap) {
  const clean = sanitizeBookmark(entry);
  if (!clean) return Array.isArray(list) ? list.slice() : [];
  const rest = (Array.isArray(list) ? list : []).filter(x => bookmarkKey(x) !== bookmarkKey(clean));
  const prev = (Array.isArray(list) ? list : []).find(x => bookmarkKey(x) === bookmarkKey(clean));
  if (prev) {
    if (!clean.passwordEnc && prev.passwordEnc) clean.passwordEnc = prev.passwordEnc;
    if (clean.jump && prev.jump && prev.jump.passwordEnc && !clean.jump.passwordEnc) clean.jump.passwordEnc = prev.jump.passwordEnc;
    if (!clean.name && prev.name) clean.name = prev.name;
  }
  rest.push(clean);
  return rest.slice(Math.max(0, rest.length - (Math.floor(cap) || 24)));
}
/** 破坏性命令（删配置/清盘/重启/格式化）：auto 模式命中时降级为人工确认。
 *  启发式宁可多拦（多一次确认无损失）。前缀类除空白/引号/管道外还覆盖「命令替换与转义」写法：
 *  `$(reboot)`、`` `reboot` ``、`\reboot`、`x;reload`（旧版漏这些，AI 生成的命令可绕过降级），
 *  动词里补 Linux 侧的 rm/mkfs/dd 与关机类（poweroff/halt/init 0）。
 *  定义在模块级以便单测直接验证（见 test/run-tests.js 的「破坏性命令」用例）。 */
const DESTRUCTIVE_CMD_RE = /(?:^|[^\w])(?:erase|format|delete|reset|undo\s+all|reload|reboot|shutdown|poweroff|halt|init\s+0|factory-?reset|write\s+erase|diskpart|mkfs(?:\.\w+)?|rm|rmdir|dd|fdisk|parted|mkswap|no\s+(?:interface|vlan|ip\s+route|router\s+\w+))(?:\s|$|\)|`)/i;
function isDestructiveCmd(text) { return DESTRUCTIVE_CMD_RE.test(String(text == null ? '' : text)); }

global.TopoShellPure = { diffSessionOutputs, parseRecording, sanitizeBookmark, bookmarkKey, parseBookmarkList, fuzzyScore, mergeCmdHistory, upsertRestoreEntry, isDestructiveCmd, DESTRUCTIVE_CMD_RE };
if (typeof module !== 'undefined' && module.exports) module.exports = { diffSessionOutputs, parseRecording, sanitizeBookmark, bookmarkKey, parseBookmarkList, fuzzyScore, mergeCmdHistory, upsertRestoreEntry, isDestructiveCmd, DESTRUCTIVE_CMD_RE };
})(typeof globalThis !== 'undefined' ? globalThis : this);
