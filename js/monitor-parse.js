// @ts-check
/* ============================================================
 * NetTopo monitor-parse.js —— 监控纯函数（文件名清洗 / 备份行过滤 / 时间格式 /
 * 运行时长与版本解析 / Linux 指标解析 / 阈值 / HTTP 探测 / 合规扫描 / 默认限制）
 * 阶段 3 从 monitor.js 拆出（主进程纯 Node，不依赖 Electron）。
 * ============================================================ */
'use strict';

/** 文件名/目录名安全化：去掉 Windows 与常见控制字符，去空白、限长。
 *  注意：正则必须独立匹配字符类（不得写成 "/字符类"——那要求字面 / 前缀，永不匹配），
 *  并额外剔除路径穿越成分（..）与首尾点号/空白（防日志目录逃逸 + Windows 命名限制）。 */
function sanitizeFilename(s) {
  let out = String(s == null ? '' : s);
  out = out.replace(/[\\/:*?"<>|\u0000-\u001f\u007f]/g, '_').trim();
  out = out.replace(/\.\./g, '_').replace(/^\.+/, '').replace(/[. ]+$/, '');
  if (!out) out = 'device';
  // Windows 保留设备名（CON/NUL/COM1…）：判定看首个圆点前的词干（con.a.b 同样保留），
  // 写入会静默失败，前缀下划线规避（与 backup-store 口径一致）
  if (/^(con|prn|aux|nul|clock\$|com[1-9]|lpt[1-9])(?:\.|$)/i.test(out)) out = '_' + out;
  if (out.length > 60) out = out.slice(0, 60);
  return out;
}

/** 指纹信任库的键：host[:port]（默认 22 端口省略后缀，兼容既有 monitor-trust.json）。
 *  SSH 主机密钥本就按「主机 + 端口」隔离——同一 IP 经 NAT 转发到 10.0.0.1:22 与 :2222 可能是两台
 *  完全不同的设备，只按 host 记会让第二台被误判为「指纹变化 = 中间人」，并把监控任务永久置 fatal。
 *  渲染层早已按 host:port 记忆（app.js fpKeyOf），主进程侧此前不一致。 */
function fpKeyOf(host, port) {
  const h = String(host == null ? '' : host).trim();
  const p = parseInt(port, 10);
  return (p && p !== 22) ? h + ':' + p : h;
}

/** 清理备份捕获行：只保留命令执行后的输出内容。
 *  - 输入的命令行（或其终端回显，可能带「提示符+命令」前缀，如 Switch#display current-configuration）一律不保留
 *  - 命令回显被折行/分片（TCP 分包、Telnet 协商字节穿插、终端重打）的残片不保留：
 *    匹配前先剥行首提示符（R1#displ… → displ…，Cisco 形态提示符无 <>/[] 包裹，旧版漏剔）
 *    与行尾残渣（空白/控制符/UTF-8 误码 U+FFFD——Telnet 协商字节混入回显的产物，会让整行尾部匹配失配）；
 *    残片锚定命令首/尾时最短 2 字符、居中片段 4 字符，避免误杀短的真实输出行（如状态值）
 *  - 提示符行（Switch# / R1> / [SW1] 等含系统视图形态）不保留
 *  - 分页提示行（华为/H3C「  ---- More ----」/思科「--More--」：未关分页时插在输出流中）不保留
 *  返回：过滤后的行数组（保留原始行文本） */
function cleanBackupLines(lines, cmds) {
  const out = [];
  const list = (Array.isArray(cmds) ? cmds : []).map(c => String(c == null ? '' : c).trim()).filter(Boolean);
  for (const raw of (Array.isArray(lines) ? lines : [])) {
    const t = String(raw == null ? '' : raw).replace(/[\s\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f\uFFFD]+$/, '');
    if (!t || LINUX_PROMPT_RE.test(t)) continue;
    if (/^[A-Za-z0-9_.\-\[\]()/:<> +]{0,80}[>#\]]$/.test(t)) continue; // 提示符行（含 [SW1] 系统视图形态）
    // 提示符与 Telnet 协商残渣粘连的行（如 <SW1>\uFFFD..x(）：行首即提示符形态、后随噪声、非命令输出，剔除
    if (t.length <= 160 && /^[<\[][A-Za-z0-9_.\-\[\]()/:<> +]{0,80}[>#\]]/.test(t)) continue;
    // 分页提示行（仅由连字符/空白组成 + More 字样）
    if (/^[\s-]*more[\s-]*$/i.test(t)) continue;
    // 分页续行：真机翻页时设备以「ESC[nD + 空格串」擦除标记，ANSI 剥除后标记与下一行合并成一行
    //（「  ---- More ----        cipher-suite …」）——剥掉行首标记段，保住被截断在页尾的真实配置行
    const pg = t.replace(/^[\s-]*more[\s-]+/i, '');
    if (pg !== t && !pg) continue;
    // 行首提示符剥除后的行内容：残片匹配对「提示符+残片」「残片+残渣」两种粘连形态生效
    const m = t.match(/^[A-Za-z0-9_.\-\[\]()/:<> +]{0,80}[>#\]][ :]?/);
    const body = (m && m[0].length < t.length) ? t.slice(m[0].length) : t;
    if (list.some(c => t.endsWith(c) || body.endsWith(c) // 整条命令回显（可能带提示符/杂前缀）
      || (c.length >= 8 && (
        (body.length >= 2 && (c.startsWith(body) || c.endsWith(body)))  // 锚定命令首/尾的残片（≥2 字符）
        || (body.length >= 4 && c.includes(body)))))) continue;          // 居中片段（≥4 字符）
    out.push(pg !== t ? pg : raw);
  }
  return out;
}

/** 命令提示符形态（会话就绪判据）：<SW1> / [SW1] / R1> / R1# / Huawei> / 裸 > 等常见形态。
 *  不锚定行尾：真实设备的首包提示符常与 Telnet 协商残渣/回显粘连成一行（如 "R1> <FFFD>..x("），
 *  整行匹配会漏判、导致每轮等满就绪超时（15s）。就绪判定只看行首形态：
 *  误提前只会让命令早发（等价于超时兜底的旧行为），无副作用。 */
// Ubuntu 普通用户提示符含 @、~ 和 $，仅匹配完整的用户与主机前缀，避免把金额当提示符。
const LINUX_PROMPT_RE = /^[\w.-]{1,64}@[\w.-]{1,128}:[^\r\n]{0,256}[$#]$/;
const PROMPT_RE = /^[A-Za-z0-9_.\-\[\]()/:<> +]{0,80}[>#\]]|^[\w.-]{1,64}@[\w.-]{1,128}:[^\r\n]{0,256}[$#]$/;
/** 会话就绪等待上限：设备登录/初始化（banner）通常数秒内完成，超时兜底照常执行不阻塞 */
const READY_TIMEOUT_MS = 15000;
/* _onOutput 热路径正则（所有监控会话的每个输出 chunk 都执行，提升为模块常量避免逐 chunk 分配新 RegExp；
 * 带 /g 的只用于 String.replace——replace 从 0 起匹配且完成后复位 lastIndex，共享无状态污染） */
const RE_ANSI_CSI = /\u001b\[[0-9;?]*[ -/]*[@-~]/g;
const RE_ANSI_CHARSET = /\u001b[()][0-9A-B]/g;
const RE_CRLF = /\r\n/g;
const RE_CR = /\r/g;
const RE_CTRL = /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g;
const RE_MORE = /^[\s-]*more[\s-]*$/i;

const pad2 = (n) => String(n).padStart(2, '0');
function fmtDateTime(d) {
  d = d || new Date();
  return d.getFullYear() + pad2(d.getMonth() + 1) + pad2(d.getDate())
      + '_' + pad2(d.getHours()) + pad2(d.getMinutes()) + pad2(d.getSeconds());
}
function fmtDateDir(d) {
  d = d || new Date();
  return d.getFullYear() + '-' + pad2(d.getMonth() + 1) + '-' + pad2(d.getDate());
}
function fmtTimestamp(d) {
  d = d || new Date();
  return d.getFullYear() + '-' + pad2(d.getMonth() + 1) + '-' + pad2(d.getDate())
    + ' ' + pad2(d.getHours()) + ':' + pad2(d.getMinutes()) + ':' + pad2(d.getSeconds())
    + '.' + String(d.getMilliseconds()).padStart(3, '0');
}

const sleep = (ms) => new Promise(r => setTimeout(r, ms));
/** TimeTicks（1/100 秒）→ 运行时长文本：如 12天3小时 / 5小时20分 */
function fmtUptimeTicks(ticks) {
  const s = Math.floor(Number(ticks) / 100);
  if (!Number.isFinite(s) || s < 0) return '';
  const d = Math.floor(s / 86400), h = Math.floor((s % 86400) / 3600), m = Math.floor((s % 3600) / 60);
  if (d > 0) return d + '天' + h + '小时';
  if (h > 0) return h + '小时' + m + '分';
  return m + '分' + (s % 60) + '秒';
}

/** 从 sysDescr 启发式提取软件版本（华为 VRP / 思科 IOS / 通用 version 串） */
function extractVersion(descr) {
  const d = String(descr || '');
  const m = d.match(/Version\s+([^\s,，;；]+)/i)
    || d.match(/VRP[^,，]*software\s+([^\s,，;；]+)/i)
    || d.match(/\bV(\d{3}[Rr]\d+[A-Za-z0-9]*)\b/)
    || d.match(/version\s+([0-9][0-9.]*)/i);
  return m ? String(m[1]).slice(0, 48) : '';
}

/* ---------------- SSH 指标采集解析（Linux 服务器 df / free / loadavg，纯函数可测） ---------------- */
/** 解析 df 输出（df -P / df -h 通用，均为 6 列）：返回 [{mount, pct}]。
 *  排除无容量的伪文件系统（tmpfs/udev/cgroup 系等，第一列命中名单即跳过；/dev/* 真实设备全保留，
 *  overlay 保留——容器根分区）。表头行、列数不足、Use% 解析失败的行跳过。 */
function parseLinuxDf(text) {
  const skipFs = /^(tmpfs|devtmpfs|udev|shm|none|cgroup2?|proc|sysfs|devpts|securityfs|pstore|bpf|debugfs|tracefs|configfs|fusectl|hugetlbfs|mqueue|nsfs|squashfs|iso9660)/i;
  const out = [];
  for (const raw of String(text == null ? '' : text).split('\n')) {
    const t = raw.trim();
    if (!t || /^Filesystem/i.test(t)) continue;
    const cols = t.split(/\s+/);
    if (cols.length < 6) continue;
    if (skipFs.test(cols[0])) continue;
    const pm = String(cols[4]).match(/^(\d+)%$/);
    if (!pm) continue;
    const blocks = Number(cols[1]);
    if (Number.isFinite(blocks) && blocks <= 0) continue; // 0 容量的伪挂载点不进指标
    out.push({ mount: cols.slice(5).join(' ').slice(0, 64), pct: Math.min(100, Math.max(0, parseInt(pm[1], 10))) });
  }
  return out;
}
/** 解析 free 输出（free -m / -g / -k 通用）：返回 {mem, swap}（百分比，1 位小数）。
 *  新版 procps 有 available 列（按 (total-available)/total，含 buff/cache 归还）；旧版无 available
 *  按 (total-free-buffers-cached)/total 估算。Mem 行的上一行为表头，据此区分。 */
function parseLinuxFree(text) {
  const lines = String(text == null ? '' : text).split('\n');
  const nums = (l) => (String(l).match(/\d+/g) || []).map(Number);
  const r1 = (v) => Math.max(0, Math.min(100, Math.round(v * 10) / 10));
  let memIdx = -1;
  for (let i = 0; i < lines.length; i++) { if (/^\s*Mem[:\s]/.test(lines[i])) { memIdx = i; break; } }
  if (memIdx < 0) return { mem: null, swap: null };
  const m = nums(lines[memIdx]);
  const hasAvail = memIdx > 0 && /available/i.test(lines[memIdx - 1]);
  let mem = null;
  if (m.length >= 6 && m[0] > 0) {
    mem = hasAvail ? r1((m[0] - m[5]) / m[0] * 100)
                   : r1((m[0] - m[2] - (m[4] || 0) - (m[5] || 0)) / m[0] * 100);
  } else if (m.length >= 3 && m[0] > 0) {
    mem = r1((m[0] - m[2]) / m[0] * 100);
  }
  let swap = null;
  for (const l of lines) {
    if (!/^\s*Swap[:\s]/.test(l)) continue;
    const s = nums(l);
    if (s.length >= 3) swap = s[0] > 0 ? r1(s[1] / s[0] * 100) : 0;
    break;
  }
  return { mem, swap };
}
/** 解析负载：/proc/loadavg（0.52 0.58 0.59 1/234 12345）或 uptime（load average: 0.52, 0.58, 0.59）→ {l1, l5, l15} */
function parseLinuxLoadavg(text) {
  const t = String(text == null ? '' : text);
  let m = t.match(/^\s*([\d.]+)\s+([\d.]+)\s+([\d.]+)\s+\d+\/\d+\s+\d+\s*$/m);
  if (!m) m = t.match(/load average[s]?:\s*([\d.]+),?\s+([\d.]+),?\s+([\d.]+)/i);
  if (!m) return { l1: null, l5: null, l15: null };
  return { l1: Number(m[1]), l5: Number(m[2]), l15: Number(m[3]) };
}
/** 指标阈值级别判定（纯函数）：pct ≥ crit → 'crit'，≥ warn → 'warn'，否则 null。
 *  磁盘多挂载点取最高级别，detail 列出超阈值的「挂载点 百分比」清单。 */
function metricLevels(sample, th) {
  th = th || {};
  const lv = (pct, warn, crit) => (pct == null || !Number.isFinite(Number(pct))) ? null
    : (pct >= crit ? 'crit' : pct >= warn ? 'warn' : null);
  let disk = null;
  const bad = [];
  for (const d of ((sample && sample.disks) || [])) {
    const l = lv(d.pct, th.diskWarn, th.diskCrit);
    if (l) { bad.push((d.mount || '?') + ' ' + d.pct + '%'); if (l === 'crit') disk = 'crit'; else if (!disk) disk = 'warn'; }
  }
  return { disk, mem: lv(sample && sample.mem, th.memWarn, th.memCrit), detail: bad.join('、') };
}

/* ---------------- HTTP 健康探测 / SSL 证书到期（独立于 SSH 会话，纯函数可测） ---------------- */
/** 证书剩余整天数：validTo 为证书 valid_to 文本（如 'Dec 31 23:59:59 2027 GMT'，Date 可解析即可）；
 *  已过期返回负数；不可解析返回 null。 */
function certDaysLeft(validTo, now) {
  const t = Date.parse(String(validTo == null ? '' : validTo));
  if (!Number.isFinite(t)) return null;
  const ref = Number.isFinite(now) ? now : Date.now();
  return Math.floor((t - ref) / 86400000);
}
/** 单次 HTTP/HTTPS 健康探测：状态码 2xx/3xx 且（可选）包含关键字判定在线；
 *  HTTPS 附带证书剩余天数（rejectUnauthorized=false——内网自签名同样可测，不校验链只取有效期）。
 *  响应体仅缓存前 256KB（关键字判定够用，防大响应撑内存）。 */
function httpCheck(probe, cb) {
  let u = null;
  try { u = new URL(String((probe && probe.url) || '')); } catch (e) { cb({ ok: false, error: 'URL 无效' }); return; }
  if (u.protocol !== 'http:' && u.protocol !== 'https:') { cb({ ok: false, error: 'URL 仅支持 http/https' }); return; }
  const mod = u.protocol === 'https:' ? require('https') : require('http');
  const t0 = Date.now();
  let settled = false;
  let req = null;
  const finish = (res) => {
    if (settled) return;
    settled = true;
    clearTimeout(timeout);
    try { if (req) req.destroy(); } catch (e) { /* ignore */ }
    cb(res);
  };
  const timeout = setTimeout(() => finish({ ok: false, error: '请求超时' }), Math.max(2000, Math.min(30000, (probe && probe.timeoutMs) || 8000)));
  try {
    req = mod.get(u, { rejectUnauthorized: false }, (res) => {
      const chunks = [];
      let size = 0;
      res.on('data', (c) => { size += c.length; if (size <= 256 * 1024) chunks.push(c); });
      res.on('end', () => {
        const body = Buffer.concat(chunks).toString('utf8');
        const status = res.statusCode || 0;
        const kw = String((probe && probe.keyword) || '');
        const kwHit = kw ? body.indexOf(kw) >= 0 : null;
        let certDays = null, certExpire = '';
        if (u.protocol === 'https:') {
          try {
            const sockAny = /** @type {any} */ (res.socket);
            const cert = sockAny && sockAny.getPeerCertificate && sockAny.getPeerCertificate();
            if (cert && cert.valid_to) { certExpire = String(cert.valid_to); certDays = certDaysLeft(certExpire); }
          } catch (e) { /* 证书信息缺失不阻断探测 */ }
        }
        const ok = status >= 200 && status < 400 && (kw ? kwHit : true);
        finish({
          ok, status, latencyMs: Date.now() - t0, certDays, certExpire,
          keywordHit: kw ? kwHit : null,
          error: ok ? null : (kw && !kwHit ? '响应未包含关键字「' + kw + '」' : (status ? 'HTTP ' + status : '连接失败'))
        });
      });
      res.on('error', () => finish({ ok: false, error: '响应读取失败' }));
    });
    req.on('error', (e) => finish({ ok: false, error: '连接失败：' + ((e && e.message) || e) }));
    req.on('timeout', () => finish({ ok: false, error: '请求超时' }));
  } catch (e) { finish({ ok: false, error: '请求构造失败：' + ((e && e.message) || e) }); }
}

/** 合规规则编译（与 util.js cleanComplianceRules 同口径：白名单 + 不区分大小写正则，主进程侧使用） */function compileComplianceRules(raw) {
  const out = [];
  const seen = new Set();
  for (const r of (Array.isArray(raw) ? raw : [])) {
    if (!r || typeof r !== 'object' || out.length >= 32) break;
    const id = (typeof r.id === 'string' && /^[A-Za-z0-9_-]{1,32}$/.test(r.id) && !seen.has(r.id)) ? r.id : '';
    const name = typeof r.name === 'string' ? r.name.trim().slice(0, 64) : '';
    const pattern = typeof r.pattern === 'string' ? r.pattern.trim().slice(0, 256) : '';
    if (!id || !name || !pattern) continue;
    // 启发式拒绝灾难性回溯：主进程侧另有 RegexLab 工作线程超时兜底，此处静态过滤是第一道廉价防线
    // ① 组内含量词/分支的「被量词化的组」是指数回溯的高发形态（(a+)+ / (a|aa)*）
    if (/\([^()]*[+*?{|][^()]*\)[+*{]/.test(pattern)) continue;
    // ② 链式贪婪通配（.*.*.*x）：无括号同样会指数回溯（与 util.js cleanComplianceRules 同口径）
    if ((pattern.match(/\.\s*[+*]/g) || []).length >= 3) continue;
    let re = null;
    try { re = new RegExp(pattern, 'i'); } catch (e) { continue; }
    seen.add(id);
    out.push({ id, name, pattern, negate: !!r.negate, enabled: r.enabled !== false, re });
  }
  return out;
}
/** 配置文本逐行合规检查（与 util.js checkCompliance 同口径） */
function runCompliance(text, rules) {
  // 单行限长：防超大行（压缩/粘贴异常）拖慢逐行正则扫描
  const lines = String(text == null ? '' : text).replace(/\r\n/g, '\n').split('\n')
    .map(l => l.length > 10000 ? l.slice(0, 10000) : l);
  const results = [];
  let passed = 0, failed = 0;
  for (const r of rules) {
    if (!r.enabled) continue;
    const hit = [];
    for (const ln of lines) { if (hit.length >= 20) break; if (r.re.test(ln)) hit.push(ln.trim().slice(0, 200)); }
    const pass = r.negate ? hit.length === 0 : hit.length > 0;
    if (pass) passed++; else failed++;
    results.push({ id: r.id, name: r.name, negate: r.negate, pass, lines: hit });
  }
  return { results, passed, failed };
}

/** 在线率采样库（纯 Node 可测）：按任务 key 记录探测结果的 10 分钟桶，保留 7 天，可落盘恢复。
 *  桶内同刻多次探测以后到为准；供监控中心渲染可用率趋势。 */
const DEFAULTS = {
  protocol: 'ssh',
  port: 22, telnetPort: 23,
  username: 'admin',
  intervalSec: 300,
  cmdDelayMs: 1000,
  initDelayMs: 1500,
  retrySec: 30
};

/** FNV-1a 32 位哈希 → [0, winMs) 相位：按任务 key 稳定散列（同一任务每次启动相位一致） */
function phaseOf(key, winMs) {
  const s = String(key == null ? '' : key);
  let h = 2166136261;
  for (let i = 0; i < s.length; i++) { h ^= s.charCodeAt(i); h = Math.imul(h, 16777619); }
  return (h >>> 0) % Math.max(1, Math.floor(winMs));
}
/* 启动相位错峰窗口：批量启动（应用启动恢复全部任务）时，几十台设备的 SNMP 多列 walk /
 * HTTP 探测 / own 备份独立连接此前全部落在同一 2~3 秒窗口。窗口 8 秒——错峰够用，
 * 又不让单台配置的用户等太久；命令循环首轮与在线探测首轮不加相位（交互响应优先、负载轻） */
const START_JITTER_MS = 8000;

/** 连续失败退避倍数：第 n 次失败 → 2^(n-1)，封顶 8。首次失败 1× = 原间隔
 *  （单次失败行为与旧版完全一致，只有持续失败才逐步拉长——设备关机/不可达时
 *  反复重试对双方都是无谓负载）；成功后由调用方清零计数。 */
function backoffFactor(fails) {
  const n = Math.min(Math.max(1, Math.floor(Number(fails) || 1)), 4);
  return Math.pow(2, n - 1);
}

/** 单个日志文件大小上限（超出即滚动新文件，防高输出设备占满磁盘） */
const MAX_LOG_BYTES = 32 * 1024 * 1024;
/** 无换行输出的强制断行阈值（防行缓冲无界增长） */
const MAX_LINEBUF_CHARS = 256 * 1024;
/** 告警检查的累计输出文本上限（限制正则最坏耗时） */
const MAX_ALERT_TEXT_CHARS = 64 * 1024;
/** 告警待检缓冲字节上限：恶意设备高速灌输出时按字节丢最旧行，防 join/内存被撑爆
 *  （行数 20000 上限挡不住「行数少但单行极长」的组合） */
const MAX_ALERT_PENDING_CHARS = 1024 * 1024;
/** 备份捕获内容字节上限（与 config-backup 的 8MB 单份上限对齐，超出丢弃后续行并标记截断） */
const MAX_BACKUP_CAPTURE_CHARS = 8 * 1024 * 1024;
/** 单设备单日日志滚动文件数上限：高输出设备按 32MB 滚动一天可写数百个文件，超限删最旧 */
const MAX_LOG_FILES_PER_DAY = 24;
/** 监控日志保留天数（跨天清理，与内置 syslog/trap 服务同口径）：此前只有单文件滚动与单日文件数
 *  封顶，历史日期目录从不回收——多设备 7×24 长期运行会把 userData 所在盘无界写满 */
const LOG_KEEP_DAYS = 90;
const LOG_MAX_TOTAL_BYTES = 1024 * 1024 * 1024; // 监控日志全库字节配额（1GB，与 Syslog/Trap 同口径；超限删最旧日期目录）


module.exports = { sanitizeFilename, fpKeyOf, cleanBackupLines, PROMPT_RE, READY_TIMEOUT_MS, RE_ANSI_CSI, RE_ANSI_CHARSET, RE_CRLF, RE_CR, RE_CTRL, RE_MORE, pad2, fmtDateTime, fmtDateDir, fmtTimestamp, sleep, fmtUptimeTicks, extractVersion, parseLinuxDf, parseLinuxFree, parseLinuxLoadavg, metricLevels, certDaysLeft, httpCheck, compileComplianceRules, runCompliance, DEFAULTS, phaseOf, START_JITTER_MS, backoffFactor, MAX_LOG_BYTES, MAX_LINEBUF_CHARS, MAX_ALERT_TEXT_CHARS, MAX_ALERT_PENDING_CHARS, MAX_BACKUP_CAPTURE_CHARS, MAX_LOG_FILES_PER_DAY, LOG_KEEP_DAYS, LOG_MAX_TOTAL_BYTES };
