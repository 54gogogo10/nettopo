// @ts-check
/* ============================================================
 * NetTopo util-deploy.js —— 配置变更下发（解析 / 预判 / 回滚）
 * 阶段 2 从 util.js 拆出：与 util.js 共享同一 TopoUtil 命名空间，
 * 由 index.html 按顺序加载（Node 侧由调用方按同一顺序 require）。
 * ============================================================ */
(function (global) {
'use strict';

const U = global.TopoUtil;
if (!U) throw new Error('util-deploy.js 必须在 util.js 之后加载');

/** 厂家配置模式口径（仅网络设备：Linux 无配置模式概念，不参与下发） */
U.DEPLOY_VENDORS = {
  // back = 退出**当前子视图**回到上级视图。删除块的命令必须在上级视图下发：真机实测
  // （华为 S6700）在接口视图里下发 `undo interface LoopBack99` 被设备拒绝，回滚单因此中断、块删不掉。
  huawei: {
    label: '华为 VRP', enter: 'system-view', exit: 'return', save: 'save', negate: 'undo', back: 'quit',
    screen: 'screen-length 0 temporary', showCfg: 'display current-configuration'
  },
  h3c: {
    label: 'H3C Comware', enter: 'system-view', exit: 'return', save: 'save force', negate: 'undo', back: 'quit',
    screen: 'screen-length disable', showCfg: 'display current-configuration'
  },
  cisco: {
    label: '思科 IOS', enter: 'configure terminal', exit: 'end', save: 'write memory', negate: 'no', back: 'exit',
    screen: 'terminal length 0', showCfg: 'show running-config'
  },
  ruijie: {
    label: '锐捷', enter: 'configure terminal', exit: 'end', save: 'write memory', negate: 'no', back: 'exit',
    screen: 'terminal length 0', showCfg: 'show running-config'
  }
};
/** 取厂家口径（未知键回退华为，与「生成配置」的默认口径一致） */
U.deployVendor = (key) => U.DEPLOY_VENDORS[key] || U.DEPLOY_VENDORS.huawei;

U.DEPLOY_MAX_LINES = 200;      // 单次变更集行数上限（与 shell.runDeploy 的硬上限一致）
U.DEPLOY_MAX_LINE_LEN = 256;   // 单行字符上限（同上）

/** 危险命令比对前的**分段归一化**：把一行变更拆成若干「待逐段比对」的命令片段。
 *  背景：禁止清单原先按整行行首锚定（`/^reload\b/`），而变更集是在**配置模式内**逐行下发的，
 *  于是这些写法都能绕过：`do reload`（思科/H3C 在配置模式执行 exec 命令）、`sudo reboot`
 *  （FRR / Linux 设备是产品自己支持的写法，见 README 的 sudo vtysh 包装）、`x; reload`、
 *  `/sbin/reboot`、`` `reboot` ``。
 *  处理：去引号 → 按 ; && || | 切段 → 反复剥离 do/sudo/vtysh/nt-cli 包装与 -c 类选项
 *        → 剥首尾标点 → 纯路径（无空格的 `a/b` 形态）额外取末段文件名。
 *  调用方对**每个**片段逐一比对禁止/告警清单，因此清单里的正则仍按片段行首锚定。
 *  边界：这是「提高绕过门槛」的口径归一，不是 shell 解析器——`busybox reboot` 这类组合仍不拦，
 *  真正的兜底是主进程 shell.js 的同名实现与设备侧权限。 */
U.deploySegments = (line) => {
  const out = [];
  const src = String(line == null ? '' : line).trim();
  if (!src) return out;
  for (let seg of src.replace(/["']/g, ' ').split(/;|&&|\|\||\|/)) {
    // 一条包装行可带多个 -c：`vtysh -c "conf t" -c "reload"` 里每个 -c 之后的参数
    // 都是独立命令，必须各自参与比对（旧实现只剥行首 -c，第二个 -c 之后的 reload 直接漏检）
    for (const part of String(seg).split(/\s+(?:-c|--command)(?:\s+|=)/)) {
      seg = String(part).trim();
      if (!seg) continue;
      let prev = '', guard = 0;
      while (prev !== seg && guard++ < 8) {
        prev = seg;
        // 先剥包装命令，再剥选项：sudo 的带参选项（-u root / -g wheel / --user=root / -uroot）
        // 必须连同参数一起剥掉，否则 `sudo -u root reboot` 会被归一成 `root reboot`，
        // 禁止/告警清单按片段行首锚定就漏检了（选项表见 sudo(8)）。
        seg = seg.replace(/^(?:sudo|do|vtysh|nt-cli)\b\s*/i, '')        // 包装命令（可能叠加）
          .replace(/^--(?:user|group|prompt|close-from|login-class|role|type|other-user|chdir|chroot)(?:=\S+|\s+\S+)\s*/, '') // sudo 带参长选项
          .replace(/^--[A-Za-z][A-Za-z0-9-]*(?:=\S+)?\s*/, '')       // --user=root / --command
          .replace(/^-[ugpChtrUTDR](?:#\S+|\s*\S+)\s*/, '')        // sudo 带参短选项（含 -uroot）
          .replace(/^(?:-[A-Za-z]|--[A-Za-z][A-Za-z-]*)\s*/, '')      // 其它无参短/长选项
          .replace(/^[^A-Za-z0-9/._-]+/, '')                          // $( ` ( { 等前缀
          .replace(/[^A-Za-z0-9/._-]+$/, '')                          // ) ` } 等后缀
          .trim();
      }
      if (!seg) continue;
      out.push(seg);
      // 纯路径（无空格）额外取末段：/sbin/reboot → reboot（含空格的说明文字不取，
      // 否则 `description 见 /etc/format.cfg` 会被误判成 format）
      if (!/\s/.test(seg) && /\//.test(seg)) {
        const base = seg.replace(/^.*\//, '');
        if (base && base !== seg) out.push(base);
      }
    }
  }
  return out;
};

/** 绝对禁止下发的命令：重启 / 擦除 / 格式化 / 恢复出厂 / 删文件等不可逆动作。
 *  命中即整批拒绝且**不可覆盖**——本功能的语义是「配置变更」，不是设备维护或清空。
 *  注：正则按 `U.deploySegments` 拆出的**片段**行首比对（不再按整行行首），故 `do reload`
 *  这类包装写法同样命中。 */
U.DEPLOY_FORBIDDEN = [
  { re: /^reload\b/i, why: '重启设备' },
  { re: /^reboot\b/i, why: '重启设备' },
  { re: /^erase\b/i, why: '擦除存储/配置' },
  { re: /^format\b/i, why: '格式化存储' },
  { re: /^factory-reset\b/i, why: '恢复出厂配置' },
  { re: /^reset\s+saved-configuration\b/i, why: '清空启动配置' },
  { re: /^write\s+erase\b/i, why: '清空启动配置' },
  { re: /^undo\s+startup\s+saved-configuration\b/i, why: '清空启动配置' },
  { re: /^startup\s+saved-configuration\b/i, why: '改写启动配置文件（易自锁）' },
  { re: /^delete\b/i, why: '删除设备文件' },
  { re: /^undelete\b/i, why: '恢复已删文件' },
  { re: /^(rm|rmdir|mkfs|dd|fdisk|parted|mkswap)\b/i, why: '破坏性系统命令' },
  { re: /^shutdown\s+[-/]/, why: '关机指令' },
  { re: /^boot\b/i, why: '更改启动项' },
  { re: /^patch\b/i, why: '打补丁' }
];

/** 需调用方显式确认才放行的告警类命令：删除 / 关闭 / 清除类。 */
U.DEPLOY_WARN = [
  { re: /^(undo|no)\s+/i, why: '删除或关闭类命令' },
  { re: /^(clear|reset|default)\b/i, why: '清除/复位类命令' },
  { re: /^shutdown\s*$/i, why: '关闭接口（业务中断）' }
];

/** 管理面通道关键字：变更里出现对这些对象的删除/关闭时，提示可能自断管理通道 */
U.DEPLOY_MGMT_RE = /\b(ssh|stelnet|telnet|snmp-agent|snmp-server|ip\s+http|http\s+server|https|web-manager|netconf|restconf|management)\b/i;

/** 保存配置命令（变更集里出现则剥离并计数：保存由下发管道的显式选项决定） */
U.DEPLOY_SAVE_RE = /^(save(?:\s+force)?|write(?:\s+memory)?|copy\s+running-config\s+startup-config)$/i;
/** 进入配置模式的命令（由管道显式下发；变更集里出现则剥离，避免重复进入/视图错乱） */
U.DEPLOY_MODE_RE = /^(system-view|configure\s+terminal|conf\s+t)$/i;
/** 退出配置模式的行（仅在变更集**末行**时剥离：中段的 return/quit 是视图切换，必须保留） */
U.DEPLOY_EXIT_RE = /^(return|end|quit|exit)$/i;

/** 单行清洗（两侧共用，避免解析口径分叉）：剔 ANSI 转义与控制字符、Tab → 两空格、去行尾空白 */
U.cleanCfgLine = (raw) => String(raw == null ? '' : raw)
  .replace(/\u001b\[[0-9;?]*[ -/]*[@-~]/g, '')
  .replace(/\u001b[()][0-9A-B]/g, '')
  .replace(/\t/g, '  ')
  .replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g, '')
  .replace(/[ ]+$/, '');

/** 剥离粘贴自终端时的设备提示符前缀（`<SW1>`、`[SW1]`、`SW1#`、`SW1(config-if)#`）：
 *  只剥离「短名字 + 可选 (视图) + # 或 >」或「尖/方括号包裹的短名字」形态，正常配置行不匹配。
 *  前导空白保留（子命令缩进是块归属的判据）。 */
U.stripCfgPrompt = (line) => {
  const s = String(line == null ? '' : line);
  const lead = /^[ ]*/.exec(s)[0];
  let body = s.slice(lead.length);
  const m = /^<[A-Za-z0-9_.\-~]{1,64}>/.exec(body)
    || /^\[[A-Za-z0-9_.\-~]{1,64}\]/.exec(body)
    || /^[A-Za-z0-9_.\-]{1,64}(?:\([A-Za-z0-9_.\-/]{1,32}\))?[#>]/.exec(body);
  if (m) body = body.slice(m[0].length).replace(/^[ ]+/, '');
  return lead + body;
};

/** 把配置文本切成 [{text, indent, ctx}]（ctx = 所属块上下文，即最近的上一个缩进为 0 的行）：
 *  跳过空行与整行注释（# / ! / //），缩进是「块上下文」的判据
 *  （配置生成器与设备回显都用一层缩进表示子命令）。用于 dry-run 预判与回滚求逆。 */
U.cfgSplit = (text) => {
  const out = [];
  let ctx = '';
  for (const raw of String(text == null ? '' : text).replace(/\r\n?/g, '\n').split('\n')) {
    const s = U.cleanCfgLine(raw);
    if (!s.trim()) continue;
    const t = s.trim();
    if (/^(#|!|\/\/)/.test(t)) continue;
    const indent = s.length - s.replace(/^[ ]+/, '').length;
    if (indent === 0) ctx = t;
    out.push({ text: s, indent, ctx: indent === 0 ? '' : ctx });
  }
  return out;
};

/** 两行的公共 token 前缀长度（大小写不敏感） */
function cfgCommonPrefix(a, b) {
  const x = String(a || '').trim().split(/\s+/);
  const y = String(b || '').trim().split(/\s+/);
  let n = 0;
  while (n < x.length && n < y.length && x[n].toLowerCase() === y[n].toLowerCase()) n++;
  return n;
}
/** 同一块的候选旧行里找与 text「同键」的行（公共前缀 ≥2 个 token，或旧行只差最后一个值 token）。
 *  cands 为 [{raw, trim}]（raw 保留缩进：回滚回填原值必须连缩进一起回去，否则非缩进行会被
 *  设备当成顶层命令落进错误的视图）。返回 {raw, trim, prefix} 或 null。
 *  启发式：仅用于 dry-run 提示与回滚取值，不作为安全判据。 */
function cfgBestMatch(cands, text) {
  let best = null;
  for (const c of (cands || [])) {
    if (c.trim === text) continue;
    const n = cfgCommonPrefix(c.trim, text);
    if (n < 1) continue;
    const candTokens = c.trim.split(/\s+/).length;
    if (!(n >= 2 || candTokens === n + 1)) continue;
    if (!best || n > best.prefix) best = { raw: c.raw, trim: c.trim, prefix: n };
  }
  return best;
}

/** 把变更前配置建成检索索引：顶层行集合 + 每块的子命令行。
 *  byCtx 的值是 [{raw, trim}]——raw 留缩进供回滚回填，trim 供比对。 */
function cfgIndex(prevLines) {
  const topSet = new Set();
  const byCtx = new Map();
  for (const o of prevLines) {
    const trim = o.text.trim();
    if (o.indent === 0) { topSet.add(trim); continue; }
    if (!byCtx.has(o.ctx)) byCtx.set(o.ctx, []);
    byCtx.get(o.ctx).push({ raw: o.text, trim });
  }
  return { topSet, byCtx };
}

/** 解析变更集文本为可下发命令行。
 *  opts: {stripPrompt(默认 true), maxLines}
 *  返回 {ok, error, lines:[{text, indent, ctx}], skipped:{comment, blank, dup, mode, save}, count}
 *  - 空行与整行注释不计入（「生成配置」的输出带 {comment} 头，直接粘贴即可）
 *  - 剥离终端提示符、Tab 归一、去行尾空白；残留控制字符或超长的行整批拒绝
 *  - 模式控制行（system-view）、保存命令（save/write memory）与末行的 return/end 剥离并计数：
 *    进出配置模式与保存由下发管道统一处理（中段的 return/quit 属视图切换，必须保留）
 *  - 去重按「块上下文 + 行」：同一子命令落在不同块（如两个接口都 shutdown）是两条独立变更
 *  - ctx 记录子命令的块归属，供 dry-run 预判与回滚求逆使用 */
U.parseChangeSet = (text, opts) => {
  opts = opts || {};
  const rawMax = parseInt(opts.maxLines, 10);
  const maxLines = (rawMax >= 1 && rawMax <= 1000) ? rawMax : U.DEPLOY_MAX_LINES;
  const out = [];
  const skipped = { comment: 0, blank: 0, dup: 0, mode: 0, save: 0 };
  const seen = new Set();
  let ctx = '';
  let idx = 0;
  for (const raw of String(text == null ? '' : text).replace(/\r\n?/g, '\n').split('\n')) {
    // 控制字符在清洗前判定并整批拒绝：静默剔除会把「粘贴已损坏」伪装成「看起来正常的变更单」
    // （Tab 不算控制字符，由 cleanCfgLine 归一为空格）
    if (/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/.test(raw)) {
      return { ok: false, error: '变更集含控制字符（第 ' + (idx + 1) + ' 行），已拒绝', lines: [], skipped, count: 0 };
    }
    let s = U.cleanCfgLine(raw);
    if (opts.stripPrompt !== false) s = U.stripCfgPrompt(s);
    if (!s.trim()) { skipped.blank++; continue; }
    const t = s.trim();
    if (/^(#|!|\/\/)/.test(t)) { skipped.comment++; continue; }
    if (U.DEPLOY_SAVE_RE.test(t)) { skipped.save++; continue; }
    if (U.DEPLOY_MODE_RE.test(t)) { skipped.mode++; continue; }
    idx++;
    if (s.length > U.DEPLOY_MAX_LINE_LEN) return { ok: false, error: '变更集第 ' + idx + ' 行超过 ' + U.DEPLOY_MAX_LINE_LEN + ' 字符，已拒绝', lines: [], skipped, count: 0 };
    const indent = s.length - s.replace(/^[ ]+/, '').length;
    if (indent === 0) ctx = t;
    const key = (indent === 0 ? '' : ctx) + '\u0001' + t;
    if (seen.has(key)) { skipped.dup++; continue; }
    seen.add(key);
    out.push({ text: s, indent, ctx: indent === 0 ? '' : ctx });
    if (out.length > maxLines) return { ok: false, error: '变更集超过 ' + maxLines + ' 行上限（按 1 台设备 1 次变更设计，请拆分）', lines: [], skipped, count: 0 };
  }
  // 末行的退出配置模式命令：由管道显式下发，剥离（仅末行；中段的属视图切换）
  while (out.length && U.DEPLOY_EXIT_RE.test(out[out.length - 1].text.trim())) { out.pop(); skipped.mode++; }
  return { ok: true, error: null, lines: out, skipped, count: out.length };
};

/** 安全闸门：硬禁止命中即拒绝（不可覆盖）；告警类由调用方确认后放行。
 *  逐**片段**比对（U.deploySegments）——`do reload`、`sudo reboot`、`x; reload` 这类包装
 *  不能靠行首形态绕过禁止清单。
 *  返回 {ok, error, hard:[{i,line,why,segment}], warn:[{i,line,why,segment}]} */
U.checkChangeSet = (lines) => {
  const arr = Array.isArray(lines) ? lines : [];
  const hard = [], warn = [];
  arr.forEach((ln, i) => {
    const t = String(ln && ln.text != null ? ln.text : (ln == null ? '' : ln)).trim();
    if (!t) return;
    const segs = U.deploySegments(t);
    let h = null, hs = '';
    for (const s of segs) { const r = U.DEPLOY_FORBIDDEN.find(x => x.re.test(s)); if (r) { h = r; hs = s; break; } }
    if (h) { hard.push({ i, line: t, why: h.why, segment: hs }); return; }
    let w = null, ws = '';
    for (const s of segs) {
      const r = U.DEPLOY_WARN.find(x => x.re.test(s));
      if (r) { w = r; ws = s; break; }
      if (/^(undo|no)\s+/i.test(s) && U.DEPLOY_MGMT_RE.test(s)) { w = { why: '可能关闭本机管理通道（SSH/Telnet/SNMP/HTTP）' }; ws = s; break; }
    }
    if (w) { warn.push({ i, line: t, why: w.why, segment: ws }); return; }
  });
  if (hard.length) {
    const h0 = hard[0];
    const seg = (h0.segment && h0.segment !== h0.line) ? '；命中片段 ' + h0.segment : '';
    return { ok: false, error: '含禁止下发的命令：' + h0.line + '（' + h0.why + seg + '）', hard, warn };
  }
  return { ok: true, error: null, hard, warn };
};

/** dry-run 预判：变更集 × 变更前配置逐行比对，分类为 新增/覆盖/删除/幂等，并预判自断管理面风险。
 *  prevText 为空（无基线）时 noBaseline=true —— 此时无法预判，界面应提示先做一次前置备份。
 *  mgmtIp 为该设备管理地址，用于识别「变更把自己的管理地址/管理协议弄丢」。
 *  返回 {noBaseline, count, add, modify, remove, same, persist, rows:[{text,kind,note}], risk:{selfLock, why:[]}} */
U.deployPreview = (lines, prevText, vendorKey, mgmtIp) => {
  const arr = Array.isArray(lines) ? lines : [];
  const prev = U.cfgSplit(prevText || '');
  const noBaseline = !prev.length;
  const prevTexts = prev.map(o => o.text.trim());
  const { topSet, byCtx } = cfgIndex(prev);
  const ipRe = mgmtIp ? new RegExp('(^|[^0-9.])' + String(mgmtIp).replace(/[.*+?^${}()|[\]\\]/g, '\\$&') + '([^0-9.]|$)') : null;
  const hasIp = (t) => !!(ipRe && ipRe.test(t));
  const newCtx = new Set();
  for (const ln of arr) {
    const t = String(ln && ln.text != null ? ln.text : '').trim();
    if (t && ln && ln.indent === 0 && !topSet.has(t)) newCtx.add(t);
  }
  const rows = [];
  const counts = { add: 0, modify: 0, remove: 0, same: 0 };
  const why = [];
  let persist = false;
  for (const ln of arr) {
    const t = String(ln && ln.text != null ? ln.text : (ln == null ? '' : ln)).trim();
    if (!t) continue;
    const indent = (ln && typeof ln.indent === 'number') ? ln.indent : (String(ln).length - String(ln).trimStart().length);
    const ctx = indent === 0 ? '' : ((ln && ln.ctx) || '');
    if (/^(save|write(?:\s+memory)?|copy\s+running-config\s+startup-config)\b/i.test(t)) persist = true;
    const neg = /^(undo|no)\s+(.+)$/i.exec(t);
    let kind, note = '';
    let riskWhy = '';
    if (neg) {
      kind = 'remove';
      note = '删除/关闭：' + neg[2];
      if (hasIp(neg[2])) riskWhy = '删除含管理地址的行：' + t;
      else if (U.DEPLOY_MGMT_RE.test(neg[2])) riskWhy = '关闭管理通道：' + t;
    } else if (prevTexts.includes(t)) {
      kind = 'same';
      note = '变更前已存在同样一行（幂等重下发）';
    } else if ((indent === 0 && !topSet.has(t)) || newCtx.has(ctx)) {
      kind = 'add';
      if (indent === 0) note = '新建块';
    } else {
      const best = cfgBestMatch(byCtx.get(ctx) || [], t);
      if (best) {
        kind = 'modify';
        note = '覆盖变更前：' + best.trim;
        if (hasIp(best.trim) && !hasIp(t)) why.push('管理地址被改写为不含原地址的取值：' + t);
      } else kind = 'add';
    }
    // 自断管理通道：按**片段**补判，覆盖 do/sudo 等包装写法（`do undo snmp-agent` 在配置模式里
    // 同样真的会关掉管理通道）——与主进程 shell.selfLockHit 保持同口径，否则渲染层不显示勾选框
    // 而主进程要求确认，下发会被挡在「无法确认」的死角
    if (!riskWhy) {
      const rs = U.deploySegments(t).find(s => /^(undo|no)\s+\S/i.test(s) && U.DEPLOY_MGMT_RE.test(s));
      if (rs && !hasIp(rs)) riskWhy = '关闭管理通道：' + t;
    }
    if (riskWhy) why.push(riskWhy);
    counts[kind]++;
    rows.push({ text: t, kind, note });
  }
  return {
    noBaseline, count: arr.length, add: counts.add, modify: counts.modify, remove: counts.remove,
    same: counts.same, persist, rows, risk: { selfLock: why.length > 0, why }
  };
};

/** 生成回滚变更单：以「变更前配置」为基线，对本次变更集逐行求逆、逆序（LIFO）下发。
 *  - 子命令：变更前同块已有同键行 → 回填原行（覆盖式回退）；否则取反删除（undo/no + 行）
 *  - 块上下文行：变更前已存在 → 不动；否则取反删除（思科/锐捷的 interface 无法 no 掉，列人工）
 *  - 变更行本身就是取反（undo/no）→ 逆操作是去掉取反（即重新启用）
 *  - 无法可靠求逆的行不进入可下发部分，以注释形式出现在 text 里并列入 manual
 *  返回 {ok, error, text, lines:[{text,kind,why}], manual:[{line,why}], reversible}
 *  prevText 为空时 ok=false —— 没有基线就谈不上回滚，这正是「强制前置备份」的意义。 */
/** 取反形式**不接参数**的命令前缀（属性型子命令）：生成回滚/恢复变更单时，命中即下发
 *  `<undo|no> <前缀>`，丢掉后面的取值。
 *  真机实测（华为 S6700 / YunShan OS V600R025C10SPC500）：把新增的 `description nettopo-verify`
 *  取反成 `undo description nettopo-verify`，设备回 `Error: Too many parameters found at '^' position.`
 *  ——该命令的 undo 形式不接受参数，正确写法是 `undo description`；结果整条回滚中断、接口删不掉。
 *  华为 VRP 与思科/锐捷在这类「属性型」命令上口径一致（`no description` / `no mtu`），故本表不分厂家。
 *  设备 CLI 帮助实测（华为 S6700 `undo X ?`）：description / port link-type 只有 `<cr>`（只能不带参，
 *  带参必报 Too many parameters）；port default vlan 为 `INTEGER<1-4094> | <cr>`（参数可选，两种都合法）。 */
const UNDO_NO_ARG_PREFIX = [
  'description', 'alias', 'mtu', 'speed', 'duplex', 'negotiation auto', 'bandwidth', 'sysname',
  'clock timezone', 'clock daylight-saving-time',
  'port default vlan', 'port link-type', 'port trunk pvid vlan', 'port trunk allow-pass vlan',
  'port hybrid pvid vlan', 'port hybrid untagged vlan', 'port hybrid tagged vlan',
  'dot1q termination vid', 'qinq termination pe-vid', 'stp edged-port', 'stp root-protection',
  'stp loop-protection', 'stp bpdu-protection', 'dhcp snooping trusted', 'dhcp snooping enable'
];
/** 命中的最长「取反不接参数」前缀（无命中返回空串）。要求前缀后是空白，避免 `descriptionX` 误命中 */
function undoNoArgPrefix(text) {
  const t = String(text == null ? '' : text).trim().toLowerCase();
  let best = '';
  for (const k of UNDO_NO_ARG_PREFIX) {
    if (t.length > k.length && t.slice(0, k.length) === k && /\s/.test(t.charAt(k.length)) && k.length > best.length) best = k;
  }
  return best;
}
/** 生成子命令的取反行：属性型命令去掉取值（`undo description`），其余保持原样（`undo snmp-agent community read X`） */
function negateSub(lead, negate, text) {
  const keep = undoNoArgPrefix(text);
  return keep ? (lead + negate + ' ' + keep) : (lead + negate + ' ' + text);
}

U.buildRollback = (lines, prevText, vendorKey) => {  const v = U.deployVendor(vendorKey);
  const prev = U.cfgSplit(prevText || '');
  if (!prev.length) return { ok: false, error: '没有变更前配置基线，无法生成回滚变更单（请先执行一次前置备份）', text: '', lines: [], manual: [], reversible: 0 };
  const topSet = new Set(prev.filter(o => o.indent === 0).map(o => o.text.trim()));
  const { byCtx } = cfgIndex(prev);
  const arr = (Array.isArray(lines) ? lines : []).map(ln => {
    const raw = String(ln && ln.text != null ? ln.text : (ln == null ? '' : ln));
    return { raw, text: raw.trim(), indent: raw.length - raw.trimStart().length };
  }).filter(o => o.text);
  const out = [];
  const manual = [];
  let inSubView = false;   // 上一条逆操作是在子视图里下发的（块级删除前必须先 back 退出）
  const push = (text, kind, why) => {
    if (!text) return;
    // 只压连续重复（同块上下文重复进入无意义）；不做全局去重——不同块里同样的值行都要下发
    const last = out[out.length - 1];
    if (last && last.text === text) return;
    out.push({ text, kind, why: why || '' });
  };
  const ctxAt = (i) => {
    for (let j = i; j >= 0; j--) if (arr[j].indent === 0) return arr[j].text;
    return '';
  };
  const negRe = /^([ ]*)(undo|no)\s+(.+)$/i;   // 保留前导缩进：逆操作必须与原子命令同缩进（否则会落进错误的视图）
  // 外壳包装行（`sudo vtysh -c "..."` / `nt-cli -c "configure terminal" -c "..."` 等，见真机 FRR 验证）：
  // 其「配置行」在引号内，直接加取反前缀会产出 `no nt-cli -c "..."` 这种非法外壳命令——
  // 这种行不自动求逆，列为人工项（宁可让人处理，也不下发一条必然报错、看着像回滚的命令）
  const shellWrapRe = /^[^"']{0,60}\s-c\s+["'][^"']*["']/;
  for (let i = arr.length - 1; i >= 0; i--) {
    const raw = arr[i].raw;
    const text = arr[i].text;
    const indent = arr[i].indent;
    const lead = raw.slice(0, indent);
    const ctx = indent === 0 ? '' : ctxAt(i);
    const neg = negRe.exec(raw);
    let inv = '', kind = '', why = '';
    if (neg) {
      inv = neg[1] + neg[3].trim(); kind = 'restore'; why = '重新启用（本次为删除/关闭）';
    } else if (U.DEPLOY_EXIT_RE.test(text)) {
      // 中段视图切换行（quit/return/exit/end）：下发时用来退出子视图的位置性行，不是配置状态，
      // 没有也不该有「逆操作」——此前按标识符型生成 `undo quit`，真机必拒（Error: Unrecognized
      // command），回滚第 2 行即中断、后续新建块删不掉（2026-10-08 华为 S6700 真机实测）
      continue;
    } else if (shellWrapRe.test(text)) {
      manual.push({ line: text, why: '外壳包装行（如 vtysh/nt-cli -c "…"）：配置在引号内，无法自动求逆——请按其内部配置行手工生成回滚' });
      continue;
    } else if (indent === 0) {
      if (topSet.has(text)) continue;                       // 变更前已有该块 → 无需撤销
      if (/^interface\b/i.test(text) && v.negate === 'no') {
        manual.push({ line: text, why: '思科/锐捷无法用 no interface 删除接口，需人工处理（可改用 default interface）' });
        continue;
      }
      // 块内子命令的逆操作刚下发过 → 先退出子视图再删块：删块的命令在子视图里会被设备拒绝
      // （真机实测：接口视图里 `undo interface LoopBack99` 报错，整条回滚中断）
      if (inSubView) { push(v.back, 'exit', '退出子视图后删除块'); inSubView = false; }
      inv = negateSub('', v.negate, text); kind = 'undo'; why = '删除本次新建的块';
    } else {
      const cands = byCtx.get(ctx) || [];
      if (cands.some(c => c.trim === text)) continue;        // 变更前同块已有同一行 → 无需撤销
      const best = cfgBestMatch(cands, text);
      if (best) { inv = best.raw; kind = 'restore'; why = '恢复变更前的取值'; }
      else {
        const keep = undoNoArgPrefix(text);
        inv = negateSub(lead, v.negate, text); kind = 'undo';
        why = keep ? ('删除本次新增的子命令（' + v.negate + ' ' + keep + '：该命令的取反形式不接参数）') : '删除本次新增的子命令';
      }
      inSubView = true;   // 本条逆操作在子视图内下发，块级删除前必须先退出
    }
    if (ctx && indent > 0) push(ctx, 'context', '重新进入所在块');   // 逆序下发：先补块上下文再下发逆操作
    push(inv, kind, why);
  }
  const head = [
    '# 回滚变更单（自动生成 · ' + v.label + '）',
    '# 依据：变更前配置基线；可自动回滚 ' + out.filter(o => o.kind !== 'context').length + ' 行、需人工确认 ' + manual.length + ' 行',
    '# 提示：属性型子命令（description/mtu/speed 等）的取反形式不接取值，已自动按 `' + v.negate + ' <命令>` 生成；其余行若下发失败请按结果报告手工处理'
  ].concat(manual.map(m => '#   [需人工] ' + m.line + ' —— ' + m.why));
  const text = head.join('\n') + '\n' + out.map(o => o.text).join('\n') + '\n';
  return { ok: true, error: null, text, lines: out, manual, reversible: out.filter(o => o.kind !== 'context').length };
};

/** 生成恢复变更单：把设备配置从 currentText（当前运行配置的近似，取最近一份备份）
 *  恢复到 targetText（选中的备份内容）。与 buildRollback 同一套块上下文口径（cfgSplit）。
 *  - 添加部分（target 原顺序）：current 缺失的行，子命令自动补块头
 *  - 删除部分（current 顺序，先删后加）：target 没有的行取反（undo/no + 行），子命令自动补块头；
 *    同块同键但值不同 → 归入添加部分做覆盖（不下发冗余 undo）；所在块整体消失 → 跳过子命令
 *  - banner/header 等自由文本块的差异不自动求逆（内容行任意文本，undo 会产出垃圾），列 manual
 *  - 思科/锐捷 interface 块无法 no 掉，列 manual（与 buildRollback 同口径）
 *  返回 {ok, error, text, add, del, manual:[{line,why}]}；diff 超 DEPLOY_MAX_LINES 时 ok=false 提示拆分 */
U.buildRestoreChangeSet = (targetText, currentText, vendorKey) => {
  const v = U.deployVendor(vendorKey);
  const target = U.cfgSplit(targetText || '');
  const current = U.cfgSplit(currentText || '');
  if (!target.length) return { ok: false, error: '所选备份内容为空，无法生成恢复变更单', text: '', add: 0, del: 0, manual: [] };
  const topSet = new Set(current.filter(o => o.indent === 0).map(o => o.text.trim()));
  const targetTop = new Set(target.filter(o => o.indent === 0).map(o => o.text.trim()));
  const idx = (lines) => {
    const topSet2 = new Set(lines.filter(o => o.indent === 0).map(o => o.text.trim()));
    const byCtx = new Map();
    for (const o of lines) {
      if (o.indent === 0) continue;
      if (!byCtx.has(o.ctx)) byCtx.set(o.ctx, []);
      byCtx.get(o.ctx).push(o.text.trim());
    }
    return { topSet: topSet2, byCtx };
  };
  const curIdx = idx(current);
  const tgtIdx = idx(target);
  const out = [];
  const manual = [];
  let inSubView = false;   // 上一条逆操作在子视图内下发（块级删除前必须先 back 退出子视图）
  const push = (text) => {
    const last = out[out.length - 1];
    if (last && last.text === text) return; // 连续重复（同块反复进入）去重
    out.push(text);
  };
  // banner/header 等自由文本块的子命令行不自动求逆
  const freeTextCtx = (ctx) => /^(banner|header)/i.test(String(ctx || '').trim());
  const shellWrapRe = /^[^"']{0,60}\s-c\s+["'][^"']*["']/;
  // ---- 删除部分：current 有而 target 没有的行（先删后加，undo 不依赖新块） ----
  let del = 0;
  for (const o of current) {
    const t = o.text.trim();
    if (U.DEPLOY_EXIT_RE.test(t)) continue;   // 视图切换行不是配置状态（与 buildRollback 同口径）
    const ctx = o.indent === 0 ? '' : o.ctx;
    if (o.indent === 0) {
      if (targetTop.has(t)) continue;
      if (/^interface\b/i.test(t) && v.negate === 'no') {
        manual.push({ line: t, why: '思科/锐捷无法用 no interface 删除接口，需人工处理' });
        continue;
      }
      // 上一条逆操作在子视图内（如 `undo description`）→ 先退出子视图，否则块级删除会被设备拒绝
      if (inSubView) { push(v.back); inSubView = false; }
      push(negateSub('', v.negate, t)); del++;
    } else if (!targetTop.has(ctx)) {
      continue;                            // 所在块整体被删：块级 undo 已覆盖
    } else if (freeTextCtx(ctx)) {
      if (!manual.some(m => m.line === ctx)) manual.push({ line: ctx, why: 'banner/header 自由文本块有差异：内容行无法自动求逆，请人工核对' });
      continue;
    } else if (shellWrapRe.test(t)) {
      manual.push({ line: t, why: '外壳包装行（如 vtysh/nt-cli -c "…"）：无法自动求逆' });
      continue;
    } else {
      const tCands = tgtIdx.byCtx.get(ctx) || [];
      if (tCands.includes(t)) continue;   // target 仍有同样一行
      // 同键不同值 → 添加部分的覆盖行生效。判定与候选 c 无关（旧写法 .some(c => cfgBestMatch(全部候选, t))
      // 是对每个候选重复跑一次完整匹配的 O(k²) 浪费），单次判定即可
      if (tCands.length && cfgBestMatch(tCands.map(x => ({ raw: x, trim: x })), t)) continue;
      push(ctx);
      push(negateSub('', v.negate, t)); del++;
      inSubView = true;   // 该逆操作在子视图内下发
    }
  }
  // ---- 添加部分：target 有而 current 没有的行（按 target 原顺序） ----
  let add = 0;
  for (const o of target) {
    const t = o.text.trim();
    if (U.DEPLOY_EXIT_RE.test(t)) continue;   // 视图切换行不是配置状态（与 buildRollback 同口径）
    const ctx = o.indent === 0 ? '' : o.ctx;
    if (o.indent === 0) {
      if (topSet.has(t)) continue;         // current 已有该块
      push(t); add++;
    } else if (freeTextCtx(ctx)) {
      continue;                            // 自由文本块差异走 manual（删除部分已记）
    } else if ((curIdx.byCtx.get(ctx) || []).includes(t)) {
      continue;                            // current 已有同样一行
    } else {
      push(ctx);
      push(o.text); add++;
    }
  }
  if (out.length > U.DEPLOY_MAX_LINES) {
    return { ok: false, error: '恢复差异达 ' + out.length + ' 行（超过 ' + U.DEPLOY_MAX_LINES + ' 行上限）：两份配置差异过大，请人工核对后按块拆分下发', text: '', add, del, manual };
  }
  const head = [
    '# 恢复变更单（自动生成 · ' + v.label + '）',
    '# 目标：把当前配置恢复到所选备份（删除 ' + del + ' 行 / 恢复+覆盖 ' + add + ' 行' + (manual.length ? ' / 需人工 ' + manual.length + ' 行' : '') + '）',
    '# 注意：以「最近一份备份」为当前配置的近似——若开启自动备份则基本一致；下发时仍会先强制备份真实当前配置，失败可回滚'
  ].concat(manual.map(m => '#   [需人工] ' + m.line + ' —— ' + m.why));
  const text = (out.length || manual.length) ? (head.join('\n') + (out.length ? '\n' + out.join('\n') : '') + '\n') : '';
  return { ok: true, error: null, text, add, del, manual };
};


})(typeof globalThis !== 'undefined' ? globalThis : this);
