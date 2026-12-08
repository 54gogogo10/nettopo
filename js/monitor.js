// @ts-check
/* NetTopo 设备后台静默监控 —— 主进程纯 Node 模块（不依赖 Electron）
 * 复用 js/shell.js 的 ShellManager 建立 SSH/Telnet 会话；本模块负责：
 *   - 按循环周期定时发送命令
 *   - 把全部输出（含命令回显）逐行带时间戳写入日志文件
 *   - 日志按日期归档到带日期的目录，跨天自动切换
 *   - 会话异常断开自动重连，直到手动停止
 *   - SSH 首连主机指纹静默信任并记录（后续指纹变化视为中间人拒绝）
 * 可在 Node 测试中直接使用。
 */
'use strict';
const fs = require('fs');
const net = require('net');
const dgram = require('dgram');
const { spawn } = require('child_process');
const path = require('path');
const { EventEmitter } = require('events');
const { RegexLab } = require('./regex-lab.js');
const { ConfigBackupStore, sameAfterIgnore } = require('./config-backup.js');
const { maskSecrets: maskSecretLine, maskExactSecrets, stripAnsiOsc } = require('./config-deploy.js');
const { DiskQuota } = require('./disk-quota.js');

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
    if (!t) continue;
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
const PROMPT_RE = /^[A-Za-z0-9_.\-\[\]()/:<> +]{0,80}[>#\]]/;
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

/* ---------------- SNMP v2c 最小客户端（仅 GET，零依赖 dgram + 手写 BER） ---------------- */
const OID_SYSDESCR = '1.3.6.1.2.1.1.1.0';
const OID_SYSOBJECT = '1.3.6.1.2.1.1.2.0';
const OID_SYSUPTIME = '1.3.6.1.2.1.1.3.0'; // TimeTicks（1/100 秒），骤减即设备重启
/* ifTable（MIB-2 interfaces）：接口名/速率/状态/收发字节计数（64 位优先，32 位兜底） */
const OID_IF_DESCR = '1.3.6.1.2.1.2.2.1.2';
const OID_IF_SPEED = '1.3.6.1.2.1.2.2.1.5'; // ifSpeed（bps）；.7 是 ifAdminStatus（1/2/3 枚举），勿混用
// ifHighSpeed（Mbps）：RFC 3635/2863 规定 ifSpeed 上限 4294967295，标称速率 ≥4.29Gbps 的链路一律
// 报该哨兵值（界面上就成了「4.294967295 G」这种既不好看也不准确的显示），真实速率在 ifHighSpeed
const OID_IF_HIGHSPEED = '1.3.6.1.2.1.31.1.1.1.15';
const IF_SPEED_SENTINEL = 4294967295;
const OID_IF_OPER = '1.3.6.1.2.1.2.2.1.8';
const OID_IF_IN32 = '1.3.6.1.2.1.2.2.1.10';
const OID_IF_OUT32 = '1.3.6.1.2.1.2.2.1.16';
const OID_IF_HCIN = '1.3.6.1.2.1.31.1.1.1.6';
const OID_IF_HCOUT = '1.3.6.1.2.1.31.1.1.1.7';
/* 错包计数器（32 位 Counter，MIB-2 无 64 位 HC 版本）：ifInErrors 含 CRC 校验失败等收方向错包，
 * ifOutErrors 为发方向。累计值须做差值速率才能反映「正在劣化」——光模块老化/线缆接触不良在
 * 收发速率上完全不可见，错包速率是唯一早期信号 */
const OID_IF_INERR = '1.3.6.1.2.1.2.2.1.14';
const OID_IF_OUTERR = '1.3.6.1.2.1.2.2.1.20';
/* 接口流量历史容量（每次采样一条；默认 60s 间隔约覆盖 2 小时） */
/* ---- CPU/内存利用率换算（纯函数，按厂商预设的 mode 选择语义；可单测） ----
 * 各厂商 SNMP 给出的量纲并不一致，这里把差异收敛到 mode 上（预设表见 js/util.js 的 U.SNMP_VENDORS）：
 *   cpuMode 'direct'   值即百分比（华为/华三/思科/Juniper/飞塔…）
 *   cpuMode 'idle100'  值是无负载占比（Linux UCD ssCpuIdle）→ 100 − 值
 *   memMode 'percent'  值即占用百分比（华为/华三 entity-ext、Juniper、飞塔）
 *   memMode 'usedfree' 已用/(已用+空闲)（思科字节型）
 *   memMode 'totalavail' (总量−可用)/总量（Linux UCD memTotalReal/memAvailReal）
 * 解析不出数值一律返回 null（不产出 0 这种误导性的「正常」值）。 */
const MEM_MODES = ['percent', 'usedfree', 'totalavail'];
const pct1 = (v) => Math.max(0, Math.min(100, Math.round(v * 10) / 10));
function cpuPctOf(mode, value) {
  const v = Number(value);
  if (!Number.isFinite(v)) return null;
  return pct1(String(mode) === 'idle100' ? 100 - v : v);
}
function memPctOf(mode, used, free) {
  const u = Number(used);
  if (!Number.isFinite(u)) return null;
  const f = Number(free);
  if (String(mode) === 'usedfree') {
    if (!Number.isFinite(f) || u + f <= 0) return null;
    return Math.round(u / (u + f) * 1000) / 10;
  }
  if (String(mode) === 'totalavail') {
    if (!Number.isFinite(f) || u <= 0) return null; // u 在此语义下是「总量」
    return pct1((u - f) / u * 100);
  }
  return pct1(u);
}

/* ---- 环境传感器采集（ENTITY-SENSOR-MIB / RFC 3433，纯函数可单测） ----
 * entPhySensorTable（1.3.6.1.2.1.99.1.1）一行一个传感器，类型/量纲/精度/读数分列：
 *   .1 entPhySensorType（celsius=8 / watts=6 / rpm=10 / truthvalue=12 …）
 *   .2 entPhySensorScale（units=9，milli=8 → ×10⁻³，kilo=12 → ×10³ …）
 *   .3 entPhySensorPrecision（小数位数：值 462 + 精度 1 = 46.2）
 *   .4 entPhySensorValue（实际值 = 读数 × 10^scale ÷ 10^precision）
 * 走标准 MIB 而非厂家私有 OID：华为/华三/思科等实现程度不一，但 ENTITY-SENSOR 是
 * RFC 标准，覆盖到就能同时拿到温度/风扇/功率三类读数；不支持的设备走自定义 OID。 */
const OID_ENV_TYPE = '1.3.6.1.2.1.99.1.1.1.1';
const OID_ENV_SCALE = '1.3.6.1.2.1.99.1.1.1.2';
const OID_ENV_PREC = '1.3.6.1.2.1.99.1.1.1.3';
const OID_ENV_VALUE = '1.3.6.1.2.1.99.1.1.1.4';
const SENSOR_SCALE_EXP = { 1: -24, 2: -21, 3: -18, 4: -15, 5: -12, 6: -9, 7: -6, 8: -3, 9: 0, 10: 1, 11: 2, 12: 3, 13: 6, 14: 9, 15: 12, 16: 15, 17: 18, 18: 21, 19: 24 };
/** 四列 walk 结果 → {temps:[{i,v}], fans:[…], watts:[…]}：按 OID 末段（entPhysicalIndex）对齐，
 *  缺类型或读数非数值的行忽略；实际值 = 读数 × 10^scale ÷ 10^precision，温度保留 1 位小数 */
function parseEnvSensors(typeCol, scaleCol, precCol, valueCol) {
  const idxOf = (col, root) => {
    const m = new Map();
    for (const vb of ((col && col.ok && col.varbinds) || [])) {
      if (typeof vb.oid !== 'string' || !vb.oid.startsWith(root + '.')) continue;
      const idx = vb.oid.slice(root.length + 1);
      if (!/^\d+$/.test(idx)) continue;
      m.set(idx, vb.value);
    }
    return m;
  };
  const types = idxOf(typeCol, OID_ENV_TYPE);
  const scales = idxOf(scaleCol, OID_ENV_SCALE);
  const precs = idxOf(precCol, OID_ENV_PREC);
  const values = idxOf(valueCol, OID_ENV_VALUE);
  const out = { temps: [], fans: [], watts: [] };
  const bucketOf = (t) => (t === 8 ? 'temps' : t === 10 ? 'fans' : t === 6 ? 'watts' : '');
  for (const [idx, raw] of values) {
    const t = Number(types.get(idx));
    const bucket = bucketOf(t);
    if (!bucket) continue;
    const v = Number(raw);
    if (!Number.isFinite(v)) continue;
    const exp = SENSOR_SCALE_EXP[Number(scales.get(idx))] || 0;
    const prec = Number(precs.get(idx));
    const div = (Number.isFinite(prec) && prec > 0 && prec <= 18) ? Math.pow(10, prec) : 1;
    const real = v * Math.pow(10, exp) / div;
    out[bucket].push({ i: parseInt(idx, 10), v: bucket === 'temps' ? Math.round(real * 10) / 10 : Math.round(real) });
  }
  for (const k of ['temps', 'fans', 'watts']) out[k].sort((a, b) => a.i - b.i);
  return out;
}
/** 环境阈值级别：温度取全部传感器最高值（warn/crit），风扇取最低转速低于下限（有转速传感器才算）。
 *  返回 {temp:null|'warn'|'crit', fan:null|'warn', tempV, fanMinV} */
function envLevels(sample, envCfg) {
  const cfg = envCfg || {};
  const temps = (sample && sample.temps) || [];
  const fans = (sample && sample.fans) || [];
  const tempV = temps.length ? Math.max.apply(null, temps.map(s => s.v)) : null;
  const fanMinV = fans.length ? Math.min.apply(null, fans.map(s => s.v)) : null;
  const lv = (pct, warn, crit) => (pct == null || !Number.isFinite(Number(pct))) ? null
    : (pct >= crit ? 'crit' : pct >= warn ? 'warn' : null);
  const fanMin = Number(cfg.fanMinRpm);
  return {
    temp: lv(tempV, cfg.tempWarn, cfg.tempCrit),
    fan: (fanMin > 0 && fanMinV != null && fanMinV < fanMin) ? 'warn' : null,
    tempV, fanMinV
  };
}

const IF_HIST_MAX = 120;
/** 计算速率（bps）：计数器差值 × 8 / 秒；计数器回绕/重置（负差）返回 null */
function rateBps(curC, prevC, dtSec) {
  if (!Number.isFinite(curC) || !Number.isFinite(prevC) || !(dtSec > 0)) return null;
  const delta = curC - prevC;
  if (delta < 0) return null; // 32 位计数器回绕或设备重启
  return Math.round(delta * 8 / dtSec);
}
/** 错包速率（个/秒）：计数器差值 / 秒（与 rateBps 同口径，不乘 8）；回绕/重置（负差）返回 null */
function errRatePps(curC, prevC, dtSec) {
  if (!Number.isFinite(curC) || !Number.isFinite(prevC) || !(dtSec > 0)) return null;
  const delta = curC - prevC;
  if (delta < 0) return null;
  return Math.round(delta / dtSec);
}
/** 采样中错包速率超阈值的接口列表：[{n, eIn, eOut}]。
 *  判据刻意保守：入/出任一方向速率 ≥ max(阈值,1) 才算——阈值填 0 表示「出现任何错包即告警」，
 *  但速率为 0（计数器不再增长的历史错包）一律不判；两个方向都无数据（设备不实现 ifErrors 列）
 *  的接口不判，宁可不报也不把「没有数据」当「没有错包」。 */
function ifErrOver(ifs, threshold) {
  const th = Math.max(1, Math.round(Number(threshold) || 0));
  const out = [];
  for (const s of (Array.isArray(ifs) ? ifs : [])) {
    if (!s || typeof s.n !== 'string') continue;
    const eIn = Number(s.eIn), eOut = Number(s.eOut);
    const hIn = Number.isFinite(eIn) && eIn > 0 && eIn >= th;
    const hOut = Number.isFinite(eOut) && eOut > 0 && eOut >= th;
    if (hIn || hOut) out.push({ n: s.n, eIn: hIn ? eIn : 0, eOut: hOut ? eOut : 0 });
  }
  return out;
}
function berLen(n) {
  if (n < 128) return Buffer.from([n]);
  if (n < 256) return Buffer.from([0x81, n]);
  if (n < 65536) return Buffer.from([0x82, (n >> 8) & 0xff, n & 0xff]);
  if (n < 16777216) return Buffer.from([0x83, (n >> 16) & 0xff, (n >> 8) & 0xff, n & 0xff]);
  return Buffer.from([0x84, (n >>> 24) & 0xff, (n >> 16) & 0xff, (n >> 8) & 0xff, n & 0xff]);
}
function berTlv(tag, body) { return Buffer.concat([Buffer.from([tag]), berLen(body.length), body]); }
function berInt(n) {
  // 正数首字节高位为 1 时补前导 0x00，否则按补码解读为负数（与 snmp-v3.js 同款修复；
  // v2c request-id 落在 0x8000~0xFFFF / 0x800000~0xFFFFFF 区间时会被编码成负值）
  const bytes = [];
  let v = n;
  do { bytes.unshift(v & 0xff); v = v >>> 8; } while (v);
  if (bytes[0] & 0x80) bytes.unshift(0);
  return berTlv(0x02, Buffer.from(bytes));
}
function berOid(oid) {
  // 容忍常见输入形态：前导点（.1.3.6.1）/多余空白/末尾点——strip 后再编码，避免 NaN 静默产出坏包
  const parts = String(oid).trim().replace(/^\.+/, '').replace(/\.+$/, '').split('.').map(Number);
  const body = [parts[0] * 40 + (parts[1] || 0)];
  for (let i = 2; i < parts.length; i++) {
    let v = parts[i];
    const tmp = [v & 0x7f];
    v >>>= 7;
    while (v) { tmp.unshift((v & 0x7f) | 0x80); v >>>= 7; }
    body.push(...tmp);
  }
  return berTlv(0x06, Buffer.from(body));
}
function decodeOidBody(b) {
  if (!b || !b.length) return '';
  // 解析上限（与 snmp-v3.js 的 MAX_OID_LEN/MAX_OID_ARCS 同口径）：恶意 agent 可用超长 OID
  // 放大内存与字符串拼接成本
  if (b.length > 128) b = b.slice(0, 128);
  const arr = [Math.floor(b[0] / 40), b[0] % 40];
  let v = 0;
  for (let i = 1; i < b.length && arr.length < 64; i++) {
    v = (v << 7) | (b[i] & 0x7f);
    if (!(b[i] & 0x80)) { arr.push(v); v = 0; }
  }
  return arr.join('.');
}
/** 解析 SNMP 响应的 message/PDU 字段结构（version, community, PDU{request-id, errStatus, errIndex, varbinds}） */
function snmpPduFields(buf) {
  const root = tlvWalk(buf, 0);
  if (!root || root.tag !== 0x30) throw new Error('响应格式错误');
  let cur = 0;
  const fields = [];
  while (cur < root.body.length) {
    const t = tlvWalk(root.body, cur);
    if (!t) break;
    fields.push(t);
    cur = t.next;
  }
  const pdu = fields[2];
  if (!pdu || pdu.tag !== 0xa2) throw new Error('非 GET 响应');
  let c = 0;
  const pf = [];
  while (c < pdu.body.length) {
    const t = tlvWalk(pdu.body, c);
    if (!t) break;
    pf.push(t);
    c = t.next;
  }
  return { fields, pf };
}

/** 提取响应的 request-id 与 community：与请求不符的响应包一律丢弃（防同网段伪造抢答污染监控数据） */
function snmpResponseMeta(buf) {
  try {
    const { fields, pf } = snmpPduFields(buf);
    const commT = fields[1], ridT = pf[0];
    if (!commT || commT.tag !== 0x04 || !ridT || ridT.tag !== 0x02 || !ridT.body.length || ridT.body.length > 6) return null;
    return { community: commT.body.toString('utf8'), rid: ridT.body.readUIntBE(0, ridT.body.length) };
  } catch (e) { return null; }
}

/** 解析 SNMP GET 响应 → [{oid, value}]（OCTET STRING → 文本；OID 值 → 点分串） */
function parseSnmpResponse(buf) {
  const { pf } = snmpPduFields(buf);
  const vbs = pf[3];
  if (!vbs || vbs.tag !== 0x30) throw new Error('varbind 列表缺失');
  const out = [];
  let k = 0;
  while (k < vbs.body.length) {
    const vb = tlvWalk(vbs.body, k);
    if (!vb) break;
    k = vb.next;
    let j = 0;
    const parts = [];
    while (j < vb.body.length) {
      const t = tlvWalk(vb.body, j);
      if (!t) break;
      parts.push(t);
      j = t.next;
    }
    const oidT = parts[0], valT = parts[1];
    const oid = (oidT && oidT.tag === 0x06) ? decodeOidBody(oidT.body) : '';
    let value = null;
    // 单值长度上限（与 snmp-v3.js 的 MAX_TEXT 同口径）：单包 UDP 可达 64KB，walk 每列攒 2048 条时
    // 无上限会把单列内存放大到上百 MB
    if (valT && valT.tag === 0x04) value = valT.body.slice(0, 65536).toString('utf8');
    else if (valT && valT.tag === 0x06) value = decodeOidBody(valT.body);
    // 数值类型：Integer / Counter / Gauge / TimeTicks / Counter64（ifTable 64 位计数器）
    else if (valT && [0x02, 0x41, 0x42, 0x43, 0x46].includes(valT.tag) && valT.body.length) {
      value = valT.body.length <= 6
        ? valT.body.readUIntBE(0, valT.body.length)
        : [...valT.body].reduce((a, b) => a * 256 + b, 0); // Counter64 最多 8 字节，reduce 到 2^53 内精确
    }
    out.push({ oid, value });
  }
  return out;
}
function tlvWalk(buf, start) {
  if (start + 2 > buf.length) return null;
  const tag = buf[start];
  let len = buf[start + 1];
  let hs = 2;
  if (len & 0x80) {
    const n = len & 0x7f;
    if (n > 4 || start + 2 + n > buf.length) return null;
    len = 0;
    for (let i = 0; i < n; i++) len = len * 256 + buf[start + 2 + i];
    hs = 2 + n;
  }
  if (start + hs + len > buf.length) return null;
  return { tag, body: buf.subarray(start + hs, start + hs + len), next: start + hs + len };
}
/** SNMP 请求：target 为字符串时按 v2c 团体字；为对象（{user,authProto,authPass,privProto,privPass}）时走 SNMP v3（USM）通道。
 *  返回 {ok, varbinds:[{oid,value}]} 或 {ok:false, error}；port 供测试注入 mock agent（默认 161）。
 *  v2c rid 混入进程级随机盐（纯顺序递增可被同网段盲猜抢答）；响应校验来源地址（IP 直连目标时）。 */
function snmpRequest(pduTag, host, target, oids, timeoutMs, port) {
  if (target && typeof target === 'object') return v3Request(pduTag, host, target, oids, timeoutMs, port);
  return new Promise((resolve) => {
    try {
      const community = String(target == null ? 'public' : target);
      const sg = /** @type {any} */ (snmpGet);
      const seq = (sg._rid = (sg._rid || 0) + 1) & 0x7fff;
      // 高 16 位每请求随机：固定进程级盐时，嗅探到一个 rid 即可推出盐并预测后续全部 rid
      // （配合 community 抢答污染监控数据）；随机后不可预测，仍保留 rid 回显校验。
      // snmpGet._salt 仅测试注入固定 rid 用（生产恒为 null → 每请求随机）
      const hi16 = sg._salt != null ? sg._salt : Math.floor(Math.random() * 0x10000);
      const rid = ((hi16 << 15) | seq) & 0x7fffffff;
      const varb = oids.map(oid => berTlv(0x30, Buffer.concat([berOid(oid), Buffer.from([0x05, 0x00])])));
      const pdu = Buffer.concat([berInt(rid), berInt(0), berInt(0), berTlv(0x30, Buffer.concat(varb))]);
      const msg = berTlv(0x30, Buffer.concat([berInt(1) /* v2c */, berTlv(0x04, Buffer.from(community, 'utf8')), berTlv(pduTag, pdu)]));
      const sock = dgram.createSocket('udp4');
      // host 为点分 IPv4 时校验响应来源：伪造抢答包必须来自目标 IP 才可能通过后续 rid/community 校验
      const isIpLiteral = /^\d{1,3}(?:\.\d{1,3}){3}$/.test(String(host || ''));
      const done = (res) => { clearTimeout(t); try { sock.close(); } catch (e) { /* ignore */ } resolve(res); };
      const t = setTimeout(() => done({ ok: false, error: 'SNMP 响应超时' }), timeoutMs || 3000);
      sock.on('message', (buf, rinfo) => {
        try {
          // 来源不符的响应包直接丢弃（继续等待真实响应直至超时）
          if (isIpLiteral && rinfo && rinfo.address !== host) return;
          // 再校验 request-id 与 community：不匹配的抢答包同样丢弃
          const meta = snmpResponseMeta(buf);
          if (!meta || meta.rid !== rid || meta.community !== community) return;
          done({ ok: true, varbinds: parseSnmpResponse(buf) });
        }
        catch (e) { done({ ok: false, error: 'SNMP 响应解析失败' }); }
      });
      sock.on('error', (e) => done({ ok: false, error: 'SNMP 网络错误' }));
      sock.send(msg, port || 161, host, (err) => { if (err) done({ ok: false, error: 'SNMP 发送失败' }); });
    } catch (e) { resolve({ ok: false, error: 'SNMP 构造失败' }); }
  });
}

/* ---------------- SNMP v3（USM）请求通道：引擎发现 + 时间同步 + 认证/加密（RFC 3414/3826） ---------------- */
const V3 = require('./snmp-v3.js');
let v3Rid = 0;
const nextV3Rid = () => (((v3Rid = ((v3Rid || 0) + 1) & 0x7fff) + (Math.floor(Math.random() * 0xffff) << 15)) & 0x7fffffff) || 1;
/** 发送并等待单个 v3 包（来源不符的包被忽略直至超时；解析与认证校验交给 snmp-v3） */
function v3Transmit(msg, host, port, timeoutMs) {
  return new Promise((resolve) => {
    const sock = dgram.createSocket('udp4');
    const isIpLiteral = /^\d{1,3}(?:\.\d{1,3}){3}$/.test(String(host || ''));
    const done = (res) => { clearTimeout(t); try { sock.close(); } catch (e) { /* ignore */ } resolve(res); };
    const t = setTimeout(() => done({ ok: false, error: 'SNMP v3 响应超时' }), timeoutMs || 3000);
    sock.on('message', (buf, rinfo) => {
      if (isIpLiteral && rinfo && rinfo.address !== host) return;
      done({ ok: true, buf });
    });
    sock.on('error', () => done({ ok: false, error: 'SNMP v3 网络错误' }));
    sock.send(msg, port, host, (err) => { if (err) done({ ok: false, error: 'SNMP v3 发送失败' }); });
  });
}
/** v3 请求：引擎发现（Report 回带权威 engineID/boots/time）→ 认证/加密请求；时间窗不同步/引擎变更各重试一次 */
async function v3Request(pduTag, host, v3cfg, oids, timeoutMs, port) {
  const user = V3.normalizeV3User(v3cfg);
  if (!user) return { ok: false, error: 'SNMP v3 用户配置无效（需用户名；认证需协议与口令）' };
  const p = (port > 0 && port <= 65535) ? port : 161;
  let eng = V3.v3EngineGet(host, p, user.user);
  let retries = 0;
  for (;;) {
    if (!eng) {
      // 引擎发现：noAuthNoPriv、空引擎 ID 的 GET（reportable），设备回 Report 携带权威引擎三元组
      const d = V3.buildV3Message({ pduTag: 0xa0, oids: [V3.OID_USM_UNKNOWN_ENGINE_IDS], engineID: Buffer.alloc(0), boots: 0, time: 0, user: { user: '', level: 'noAuth' }, reportable: true, msgID: nextV3Rid(), rid: nextV3Rid() });
      const r = await v3Transmit(d.msg, host, p, timeoutMs);
      if (!r.ok) return r;
      const pr = V3.parseV3Message(r.buf, { user: null });
      if (!pr.ok) return { ok: false, error: 'SNMP v3 引擎发现失败：' + pr.reason };
      if (!pr.engineID) return { ok: false, error: 'SNMP v3 引擎发现失败：设备未返回引擎 ID' };
      eng = { engineID: pr.engineID, boots: pr.boots, time: pr.time };
      V3.v3EngineSet(host, p, user.user, eng);
    }
    // RFC 3414 §2.2.3：本地引擎时间估计随墙钟推进（发现值 + 流逝秒数），避免每 150s 后
    // 必吃一次 notInTimeWindow Report 重同步
    const engNow = V3.v3EngineTime(eng);
    const ridv = nextV3Rid();
    const msgIdv = nextV3Rid();
    const built = V3.buildV3Message({ pduTag, oids, engineID: Buffer.from(eng.engineID, 'hex'), boots: engNow.boots, time: engNow.time, user, reportable: true, msgID: msgIdv, rid: ridv });
    const r = await v3Transmit(built.msg, host, p, timeoutMs);
    if (!r.ok) return r;
    const pr = V3.parseV3Message(r.buf, { user });
    if (!pr.ok) {
      // 设备重启（引擎 boots/time 重置）会让签名校验失败：强制重新发现一次
      if (retries < 2 && /认证失败/.test(pr.reason || '')) { V3.v3EngineReset(host, p, user.user); eng = null; retries++; continue; }
      return { ok: false, error: 'SNMP v3：' + (pr.reason || '请求失败') };
    }
    if (pr.engineID !== eng.engineID) return { ok: false, error: 'SNMP v3 引擎 ID 与发现结果不匹配' };
    if (pr.pduTag === 0xa8 && pr.report) {
      // Report 与本请求的绑定：按 header msgID（每请求随机，可防伪造 Report 污染引擎缓存）。
      // 不能按 PDU request-id 严格校验——net-snmp 等 USM 层失败（无法解密 PDU）时 Report 的
      // request-id 恒为 0（RFC 3412 §6.7 允许，真机 net-snmp 实测：authPriv + 未知用户即此形态），
      // 严格校验会让所有 USM 错误（含 notInTimeWindow 重同步）对真实设备永远失败
      const bound = (pr.msgID != null) ? pr.msgID === msgIdv : (pr.rid == null || pr.rid === ridv);
      if (!bound) return { ok: false, error: 'SNMP v3 Report 与请求不匹配（msgID/request-id 不符）' };
      if (pr.report.oid === V3.OID_USM_NOT_IN_TIME_WINDOWS && retries < 2) {
        eng.boots = pr.boots; eng.time = pr.time; eng.at = Date.now(); V3.v3EngineSet(host, p, user.user, eng); retries++; continue; // 时间窗重同步
      }
      if (retries < 2) { V3.v3EngineReset(host, p, user.user); eng = null; retries++; continue; } // 其余 USM 错误：重发现一次再定论
      return { ok: false, error: 'SNMP v3：' + V3.reportReason(pr.report) };
    }
    if (pr.pduTag !== 0xa2) return { ok: false, error: 'SNMP v3 响应类型异常' };
    // 安全级别以本端配置为准，不信包内自报 flags：parseV3Message 的 wantAuth 由包内 flags 决定，
    // 攻击者嗅探 rid/engineID 后抢答 flags=0 的明文响应即可伪造监控值（假接口 Down/假 CPU/假重启）。
    // 与 Trap 接收侧同口径：本端用户要求认证时未验签包一律拒收，authPriv 时未解密包一律拒收。
    if (user.level !== 'noAuth' && !pr.authenticated) return { ok: false, error: 'SNMP v3 响应未认证（安全级别不符）' };
    if (user.level === 'authPriv' && !pr.decrypted) return { ok: false, error: 'SNMP v3 响应未加密（安全级别不符）' };
    if (pr.rid != null && pr.rid !== ridv) return { ok: false, error: 'SNMP v3 响应 request-id 不匹配' };
    return { ok: true, varbinds: pr.varbinds };
  }
}

/** SNMP 请求目标：sysinfo 配 v3 时返回 v3 用户对象，否则返回 v2c 团体字（透传给 snmpGet/snmpWalk 系列的 target 形参）。
 *  选了 v3 却缺用户名/口令时**不得**回落到 v2c 明文团体字轮询：那会让用户以为已启用 USM，
 *  实际把 community 明文发到网络上。此处返回 v3 目标，由 snmpRequest 如实报错。 */
function snmpTargetOf(job) {
  const si = job.sysinfo || {};
  if (si.version === 'v3') {
    return { user: si.v3User, authProto: si.v3AuthProto, authPass: si.v3AuthPass, privProto: si.v3PrivProto, privPass: si.v3PrivPass };
  }
  return si.community || 'public';
}
function snmpGet(host, community, oids, timeoutMs, port) { return snmpRequest(0xa0, host, community, oids, timeoutMs, port); }
function snmpGetNext(host, community, oid, timeoutMs, port) { return snmpRequest(0xa1, host, community, [oid], timeoutMs, port); }

/** SNMP 取单个 OID 的值：先 GET；未命中（表型 OID 无实例）回退 GETNEXT 取子树内第一个实例。
 *  返回 {ok, value, oid} 或 {ok:false, error} */
async function snmpGetValue(host, community, oid, timeoutMs, port) {
  const r = await snmpGet(host, community, [oid], timeoutMs, port);
  if (r.ok) {
    const vb = (r.varbinds || [])[0];
    if (vb && vb.oid === oid && vb.value != null) return { ok: true, value: vb.value, oid: vb.oid };
  }
  const n = await snmpGetNext(host, community, oid, timeoutMs, port);
  if (n.ok) {
    const vb = (n.varbinds || [])[0];
    if (vb && vb.oid && (vb.oid === oid || vb.oid.startsWith(oid + '.')) && vb.value != null) {
      return { ok: true, value: vb.value, oid: vb.oid };
    }
  }
  return { ok: false, error: (r && r.error) || (n && n.error) || 'SNMP 无数据' };
}

/** TimeTicks（1/100 秒）→ 运行时长文本：如 12天3小时 / 5小时20分 */
function fmtUptimeTicks(ticks) {
  const s = Math.floor(Number(ticks) / 100);
  if (!Number.isFinite(s) || s < 0) return '';
  const d = Math.floor(s / 86400), h = Math.floor((s % 86400) / 3600), m = Math.floor((s % 3600) / 60);
  if (d > 0) return d + '天' + h + '小时';
  if (h > 0) return h + '小时' + m + '分';
  return m + '分' + (s % 60) + '秒';
}

/** SNMP GETNEXT 子树遍历（GETNEXT 逐个推进，零依赖实现 ifTable 采集）：
 *  返回 {ok, varbinds:[{oid,value}]}；离开 rootOid 子树（表结束）即停止；maxRows 防御超大表。 */
async function snmpWalk(rootOid, host, community, timeoutMs, port, maxRows) {
  maxRows = maxRows || 2048;
  const out = [];
  const prefix = rootOid + '.';
  let next = rootOid;
  while (out.length < maxRows) {
    const r = await snmpGetNext(host, community, next, timeoutMs, port);
    if (!r.ok) return { ok: false, error: r.error, varbinds: out };
    const vb = (r.varbinds || [])[0];
    if (!vb || !vb.oid || (vb.oid !== rootOid && !vb.oid.startsWith(prefix))) break; // 下一跳已离开子树
    out.push(vb);
    next = vb.oid;
  }
  return { ok: true, varbinds: out };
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
class UptimeStore {
  /** @param {string} filePath 落盘 JSON 路径（空串则不落盘，仅内存）
   *  @param {object} [opts] {bucketMs=600000, keepMs=7天, maxKeys=200, keepDays=400}
   *  两级保留：10 分钟明细桶（keepMs，默认 7 天，供中断次数/MTTR 这类需要逐桶切分的指标）
   *  + 按天汇总（keepDays，默认 400 天，供月度可用率这类长期 SLA 口径，体积可忽略）。 */
  constructor(filePath, opts) {
    opts = opts || {};
    this.file = typeof filePath === 'string' ? filePath : '';
    this.bucketMs = opts.bucketMs || 10 * 60 * 1000;
    this.keepMs = opts.keepMs || 7 * 24 * 60 * 60 * 1000;
    this.keepDays = opts.keepDays || 400;
    this.maxKeys = opts.maxKeys || 200;
    this.map = new Map();   // key -> [[bucketTs, 0|1], ...]（按时间升序）
    this.daily = new Map(); // key -> { 'YYYYMMDD': {up, down} }（按天汇总，长期保留）
    this._last = new Map(); // key -> {bucket, ok}：同桶覆盖时同步修正当天汇总（否则日汇总会重复计数）
    this._dirty = false;
    this._load();
  }
  static dayKeyOf(ts) {
    const d = new Date(ts);
    const p = (n) => String(n).padStart(2, '0');
    return d.getFullYear() + p(d.getMonth() + 1) + p(d.getDate());
  }
  _load() {
    if (!this.file) return;
    try {
      const raw = JSON.parse(fs.readFileSync(this.file, 'utf8'));
      const series = (raw && typeof raw === 'object' && raw.v === 2 && raw.series && typeof raw.series === 'object') ? raw.series : raw;
      const daily = (raw && typeof raw === 'object' && raw.v === 2 && raw.daily && typeof raw.daily === 'object') ? raw.daily : null;
      if (series && typeof series === 'object' && !Array.isArray(series)) {
        for (const [k, arr] of Object.entries(series)) {
          if (!Array.isArray(arr)) continue;
          const clean = arr.filter(e => Array.isArray(e) && e.length === 2 && Number.isFinite(e[0]))
            .map(e => [e[0], e[1] ? 1 : 0]).slice(-1024);
          if (clean.length) this.map.set(String(k).slice(0, 128), clean);
        }
      }
      if (daily && !Array.isArray(daily)) {
        for (const [k, days] of Object.entries(daily)) {
          if (!days || typeof days !== 'object') continue;
          const clean = {};
          for (const [dk, v] of Object.entries(days)) {
            if (!/^\d{8}$/.test(dk) || !v || typeof v !== 'object') continue;
            const up = Math.max(0, parseInt(v.up, 10) || 0), down = Math.max(0, parseInt(v.down, 10) || 0);
            if (up || down) clean[dk] = { up, down };
          }
          if (Object.keys(clean).length) this.daily.set(String(k).slice(0, 128), clean);
        }
      }
      // 恢复各键「最近一次采样」记录：没有它，重启后首个 record 落进重启前已计过的同桶时，
      // 日汇总会把同一桶再计一次（SLA 高估）。旧格式文件无 last 字段则跳过（保持原行为）
      const last = (raw && typeof raw === 'object' && raw.last && typeof raw.last === 'object' && !Array.isArray(raw.last)) ? raw.last : null;
      if (last) {
        for (const [k, v] of Object.entries(last)) {
          if (!v || typeof v !== 'object') continue;
          const bucket = Number(v.bucket);
          if (!Number.isFinite(bucket) || bucket <= 0) continue;
          this._last.set(String(k).slice(0, 128), { bucket, ok: v.ok ? 1 : 0 });
        }
      }
    } catch (e) { /* 无记录/损坏则从空开始 */ }
  }
  record(key, ok, t) {
    key = String(key == null ? '' : key).slice(0, 128);
    if (!key) return;
    const ts = Number.isFinite(t) ? t : Date.now();
    const bucket = Math.floor(ts / this.bucketMs) * this.bucketMs;
    const arr = this.map.get(key) || [];
    const val = ok ? 1 : 0;
    const last = arr[arr.length - 1];
    if (last && last[0] === bucket) last[1] = val; // 同桶覆盖：保留该时段最后一次探测结果
    else {
      arr.push([bucket, val]);
      if (arr.length > 1100) arr.splice(0, arr.length - 1024); // 单键上限兜底（7 天 ≈ 1008 桶）
    }
    this.map.set(key, arr);
    // 按天汇总：与明细桶同一套「同桶覆盖」语义，覆盖时先减旧值再加新值（否则日汇总重复计数）
    const day = UptimeStore.dayKeyOf(bucket);
    const days = this.daily.get(key) || {};
    const cell = days[day] || { up: 0, down: 0 };
    const prev = this._last.get(key);
    if (prev && prev.bucket === bucket) {
      if (prev.ok !== val) {
        if (prev.ok) cell.up = Math.max(0, cell.up - 1); else cell.down = Math.max(0, cell.down - 1);
        if (val) cell.up++; else cell.down++;
      }
    } else if (val) cell.up++;
    else cell.down++;
    days[day] = cell;
    this.daily.set(key, days);
    this._last.set(key, { bucket, ok: val });
    this._dirty = true;
    this._prune();
  }
  series(key) { return (this.map.get(String(key)) || []).slice(); }
  /** 某键的按天汇总（key 省略则返回全部） */
  dailyOf(key) {
    if (key == null) {
      const out = {};
      for (const [k, days] of this.daily) out[k] = Object.assign({}, days);
      return out;
    }
    return Object.assign({}, this.daily.get(String(key)) || {});
  }
  snapshot() {
    const out = {};
    for (const [k, arr] of this.map) out[k] = arr;
    return out;
  }
  /** 落盘（tmp+rename 原子写）。有变更才写；返回是否实际写入。
   *  文件格式 v2：{v:2, series:{}, daily:{}, last:{}}；last 为 v2 增补字段（重启恢复同桶去重依据，
   *  旧版代码读到多出的 last 不受影响）；读取兼容旧版扁平格式与无 last 的旧 v2（累积后自然补齐）。 */
  flush() {
    if (!this.file || !this._dirty) return false;
    const tmp = this.file + '.tmp-' + process.pid;
    const lastObj = {};
    for (const [k, v] of this._last) lastObj[k] = v;
    try {
      fs.writeFileSync(tmp, JSON.stringify({ v: 2, series: this.snapshot(), daily: this.dailyOf(), last: lastObj }), 'utf8');
      fs.renameSync(tmp, this.file);
      this._dirty = false;
      return true;
    } catch (e) { try { fs.unlinkSync(tmp); } catch (e2) { /* ignore */ } return false; }
  }
  _prune() {
    const cutoff = Date.now() - this.keepMs;
    for (const [k, arr] of this.map) {
      while (arr.length && arr[0][0] < cutoff) arr.shift();
      if (!arr.length) this.map.delete(k);
    }
    // 日汇总按天保留（长期 SLA 口径）：超期整日丢弃
    const minDay = UptimeStore.dayKeyOf(Date.now() - this.keepDays * 24 * 60 * 60 * 1000);
    for (const [k, days] of this.daily) {
      for (const dk of Object.keys(days)) if (dk < minDay) delete days[dk];
      if (!Object.keys(days).length) { this.daily.delete(k); this._last.delete(k); }
    }
    // 键数超限：淘汰最近活动最旧的键
    while (this.map.size > this.maxKeys) {
      let oldestKey = null, oldestTs = Infinity;
      for (const [k, arr] of this.map) {
        const ts = arr.length ? arr[arr.length - 1][0] : 0;
        if (ts < oldestTs) { oldestTs = ts; oldestKey = k; }
      }
      if (oldestKey === null) break;
      this.map.delete(oldestKey);
      this.daily.delete(oldestKey);
      this._last.delete(oldestKey);
    }
  }
}

/** 默认值 / 限制（与渲染层保持一致） */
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

class MonitorManager extends EventEmitter {
  /** @param {import('./shell').ShellManager} shell 共享的会话管理器
   *  @param {string} logBaseDir 日志根目录（如 userData/monitor-logs）
   *  @param {string} trustFile  指纹记录文件（如 userData/monitor-trust.json） */
  constructor(shell, logBaseDir, trustFile, opts) {
    super();
    opts = opts || {};
    this.shell = shell;
    this.logBaseDir = logBaseDir;
    this.trustFile = trustFile;
    this.backupStore = opts.backupStore || null;
    // 配置变更判定的易变行忽略规则提供者（宿主注入：返回规则字符串数组）。缺省不过滤。
    this._ignoreRules = typeof opts.ignoreRules === 'function' ? opts.ignoreRules : null;
    // 统一凭据库解析器（宿主注入：credId → {ok, patch:{username,password,privateKey,keyPassphrase,protocol,port}}）。
    // 明文只在主进程内存里补齐，不落盘、不回渲染层；monitor.js 保持纯 Node 不依赖凭据存储实现
    this._resolveCredential = typeof opts.resolveCredential === 'function' ? opts.resolveCredential : null;
    this.regexLab = new RegexLab({ timeoutMs: 5000 }); // 用户正则的工作线程超时执行器（防灾难性回溯挂死主进程）
    this.jobs = new Map();       // key -> job
    this._bySid = new Map();     // sid -> key
    this.trusted = new Map();    // host -> fp
    this._loadTrust();
    // 日志保留清理：构造时一次 + 每日一次（unref，不阻塞退出）。删除只针对超期日期目录，
    // 活跃任务的当日目录不可能命中 cutoff（纵深：logDate 与任务比对再跳过）
    // 生产入口（electron-main）传 deferHousekeeping：启动即可见首帧，清理放到下一个事件循环；
    // 测试/CLI 保持构造即清理，便于断言。
    if (opts.deferHousekeeping) setImmediate(() => { try { this._cleanupOldLogs(); } catch (e) { /* ignore */ } });
    else this._cleanupOldLogs();
    this._logKeepTimer = setInterval(() => { try { this._cleanupOldLogs(); } catch (e) { /* ignore */ } }, 24 * 3600 * 1000);
    if (this._logKeepTimer.unref) this._logKeepTimer.unref();
    // 一次性订阅底层会话事件，按 sid 路由到任务
    shell.on('output', (sid, data) => this._onOutput(sid, data));
    shell.on('status', (sid, info) => this._onStatus(sid, info));
    shell.on('end', (sid, reason) => this._onEnd(sid, reason));
  }

  /** 跨天日志保留清理：删除超过 LOG_KEEP_DAYS 的日期目录（<设备>/<YYYY-MM-DD>），空设备目录回收。
   *  与 svc-syslog 的 _cleanupOld 同口径：近 1 小时内有写入的不清（设备时钟错误场景），
   *  lstat 拒符号链接，全程 try/catch——清理失败不影响监控主流程。 */
  _cleanupOldLogs() {
    try {
      const cutoff = Date.now() - LOG_KEEP_DAYS * 86400000;
      for (const dev of fs.readdirSync(this.logBaseDir)) {
        const devDir = path.join(this.logBaseDir, dev);
        let st;
        try { st = fs.lstatSync(devDir); } catch (e) { continue; }
        if (!st.isDirectory() || st.isSymbolicLink()) continue;
        for (const d of fs.readdirSync(devDir)) {
          if (!/^\d{4}-\d{2}-\d{2}$/.test(d)) continue;
          const dd = path.join(devDir, d);
          let dst;
          try { dst = fs.lstatSync(dd); } catch (e) { continue; }
          if (dst.isSymbolicLink()) continue;
          if (dst.mtimeMs > Date.now() - 3600000) continue; // 近 1 小时有写入不清
          const t = new Date(+d.slice(0, 4), +d.slice(5, 7) - 1, +d.slice(8, 10)).getTime();
          if (!(Number.isFinite(t) && t < cutoff)) continue;
          // 有任务正在往该日期写（理论上当日目录才可能，纵深再挡一次）
          let active = false;
          for (const j of this.jobs.values()) { if (j && j.logDate === d) { active = true; break; } }
          if (active) continue;
          try { fs.rmSync(dd, { recursive: true, force: true }); } catch (e) { /* 句柄占用等：跳过 */ }
        }
        try { fs.rmdirSync(devDir); } catch (e) { /* 非空：保留 */ }
      }
      this._enforceLogQuota();
    } catch (e) { /* 目录不存在等：忽略 */ }
  }

  /** 监控日志全库字节配额（默认 1GB，与 Syslog/Trap 同口径）：此前只按 90 天日期删，
   *  7×24 高输出设备（含 Web Shell 审计日志）可把磁盘写满且毫无防线。
   *  过期清理后仍超限时按日期目录从最旧开始整目录删除（跳过近 1 小时有写入与活跃任务正在写的目录），
   *  直到回到配额内；删除量写一条日志说明。 */
  _enforceLogQuota() {
    const quota = new DiskQuota({ maxBytes: LOG_MAX_TOTAL_BYTES });
    quota.scan(this.logBaseDir);
    if (quota.ok()) return;
    // 收集全部「设备/日期」目录按日期从旧到新排序，逐个整目录删除直到回配额
    const dirs = [];
    for (const dev of fs.readdirSync(this.logBaseDir)) {
      const devDir = path.join(this.logBaseDir, dev);
      let st;
      try { st = fs.lstatSync(devDir); } catch (e) { continue; }
      if (!st.isDirectory() || st.isSymbolicLink()) continue;
      for (const d of fs.readdirSync(devDir)) {
        if (!/^\d{4}-\d{2}-\d{2}$/.test(d)) continue;
        const dd = path.join(devDir, d);
        let dst;
        try { dst = fs.lstatSync(dd); } catch (e) { continue; }
        if (dst.isSymbolicLink() || dst.mtimeMs > Date.now() - 3600000) continue; // 近 1 小时有写入不动
        let active = false;
        for (const j of this.jobs.values()) { if (j && j.logDate === d) { active = true; break; } }
        if (active) continue;
        dirs.push({ dir: dd, date: d });
      }
    }
    dirs.sort((a, b) => (a.date < b.date ? -1 : 1));
    let removed = 0;
    for (const it of dirs) {
      if (quota.ok()) break;
      // 整目录字节合计（删前求和用于配额记账）
      let size = 0;
      const walk = (d) => {
        let names = [];
        try { names = fs.readdirSync(d); } catch (e) { return; }
        for (const nm of names) {
          const p = path.join(d, nm);
          try {
            const s2 = fs.lstatSync(p);
            if (s2.isFile()) size += s2.size; else if (s2.isDirectory()) walk(p);
          } catch (e) { /* ignore */ }
        }
      };
      walk(it.dir);
      try {
        fs.rmSync(it.dir, { recursive: true, force: true });
        quota.release(size);
        removed++;
      } catch (e) { /* 句柄占用等：跳过该目录 */ }
    }
    try { console.warn('[monitor] 监控日志超过 ' + Math.round(LOG_MAX_TOTAL_BYTES / 1024 / 1024) + 'MB 配额：已删除最旧日期目录 ' + removed + ' 个（保留期内日志优先，配额是更硬的约束）'); } catch (e) { /* ignore */ }
  }

  /* ---------------- 指标历史归档（跨重启：磁盘/内存/负载、HTTP、CPU/内存/温度） ----------------
   * 这些采样此前只活在内存环（IF_HIST_MAX 120 条），重启即丢——监控中心「性能」页只剩约 2 小时。
   * 接口流量不在此列：capacity-store 已做跨重启日聚合。宿主定时调 saveHistories + 退出兜底。 */
  /** 全部任务的指标历史快照（纯收集：每类截尾 120 条，键数封顶，条目仅做 ts 数值校验） */
  historiesSnapshot() {
    const out = [];
    for (const job of this.jobs.values()) {
      if (!job || !job.key) continue;
      const clip = (arr) => (Array.isArray(arr) ? arr : [])
        .filter(e => e && typeof e === 'object' && Number.isFinite(Number(e.ts)))
        .slice(-IF_HIST_MAX);
      const metric = clip(job.metricHist), http = clip(job.httpHist), perf = clip(job.perfHist);
      if (!metric.length && !http.length && !perf.length) continue;
      out.push({
        key: String(job.key).slice(0, 128),
        deviceId: String(job.deviceId || '').slice(0, 128),
        name: String(job.name || '').slice(0, 128),
        host: String(job.host || '').slice(0, 128),
        metric: metric, http: http, perf: perf
      });
      if (out.length >= 1000) break; // 键数封顶：异常规模的任务集不让归档文件无界
    }
    return out;
  }

  /** 归档落盘（tmp+rename 原子写）。返回是否实际写入。 */
  saveHistories(filePath) {
    if (!filePath) return false;
    const items = this.historiesSnapshot();
    // 运行中的任务之外，_teardown 转存的最近历史（改配置重启任务的空窗）也一并带走
    const extra = [];
    if (this._histArch) {
      const seen = new Set(items.map(i => i.key));
      for (const [key, h] of this._histArch.entries()) {
        if (seen.has(key) || extra.length >= 200) continue;
        extra.push({ key: String(key).slice(0, 128), deviceId: '', name: '', host: '', metric: (h.metric || []).slice(-IF_HIST_MAX), http: (h.http || []).slice(-IF_HIST_MAX), perf: (h.perf || []).slice(-IF_HIST_MAX) });
      }
    }
    const tmp = filePath + '.tmp-' + process.pid;
    try {
      fs.writeFileSync(tmp, JSON.stringify({ v: 1, at: Date.now(), items: items.concat(extra) }), 'utf8');
      fs.renameSync(tmp, filePath);
      return true;
    } catch (e) {
      try { fs.unlinkSync(tmp); } catch (e2) { /* ignore */ }
      return false;
    }
  }

  /** 启动加载归档：按 key 建索引供 start() 回填（文件缺失/损坏一律从空开始，不覆盖原文件） */
  loadHistories(filePath) {
    this._histArch = new Map();
    if (!filePath) return { ok: true, items: 0 };
    let raw;
    try { raw = JSON.parse(fs.readFileSync(filePath, 'utf8')); } catch (e) { return { ok: false, items: 0, error: String((e && e.message) || e) }; }
    const items = (raw && Array.isArray(raw.items)) ? raw.items : [];
    const clean = (arr) => (Array.isArray(arr) ? arr.filter(e => e && typeof e === 'object' && Number.isFinite(Number(e.ts))).slice(-IF_HIST_MAX) : []);
    for (const it of items) {
      if (!it || typeof it.key !== 'string' || !it.key || this._histArch.size >= 1000) continue;
      this._histArch.set(it.key.slice(0, 128), { metric: clean(it.metric), http: clean(it.http), perf: clean(it.perf) });
    }
    return { ok: true, items: this._histArch.size };
  }

  /** 更新易变行忽略规则提供者（宿主在设置变更后调用；规则用于「无变化不新增」与变更 diff） */
  setIgnoreRules(fn) {
    this._ignoreRules = typeof fn === 'function' ? fn : null;
  }

  /* ---------------- 指纹记录 ---------------- */
  _loadTrust() {
    try {
      if (!this.trustFile || !fs.existsSync(this.trustFile)) return;
      const raw = JSON.parse(fs.readFileSync(this.trustFile, 'utf8'));
      if (raw && typeof raw === 'object') {
        for (const [h, fp] of Object.entries(raw)) {
          if (typeof h === 'string' && typeof fp === 'string' && fp) this.trusted.set(h, fp);
        }
      }
    } catch (e) { /* 读取失败忽略，当作无记录 */ }
  }
  _saveTrust() {
    if (!this.trustFile) return;
    try {
      const obj = {};
      for (const [h, fp] of this.trusted) obj[h] = fp;
      // tmp+rename 原子写（与 UptimeStore.flush/backup-store 同口径）：直接覆写在中途崩溃时产生
      // 截断 JSON，重启后 _loadTrust 当「无记录」吞掉——整个 TOFU 指纹库被静默清空，指纹变化
      // 拒连保护退化为重新首连，恰是攻击者可利用的窗口
      const tmp = this.trustFile + '.tmp';
      fs.writeFileSync(tmp, JSON.stringify(obj, null, 2), 'utf8');
      fs.renameSync(tmp, this.trustFile);
    } catch (e) { /* 失败不中断监控 */ }
  }

  /* ---------------- 入参校验 ---------------- */
  _validate(opts) {
    opts = opts || {};
    const key = String(opts.key || '').trim();
    if (!key || key.length > 64) return { ok: false, error: '监控标识（key）缺失或过长' };
    // 统一凭据库档案（credId）：账号/口令/私钥/协议端口由宿主注入的解析器补齐——此前设备监控弹窗
    // 只能逐台手填账号密码，给几十台设备开监控要开几十次弹窗。调用方显式给过的字段优先
    // （与 credPatchOf 同语义）；档案不可用如实报错，绝不静默回退成默认/匿名账号
    if (String(opts.credId || '').trim()) {
      const credId = String(opts.credId).trim().slice(0, 128);
      if (typeof this._resolveCredential !== 'function') return { ok: false, error: '当前环境不支持凭据库档案（监控凭据解析器未注入）' };
      const rc = this._resolveCredential(credId);
      if (!rc || !rc.ok) return { ok: false, error: '凭据不可用：' + ((rc && rc.error) || '未知错误') };
      const p = (rc.patch && typeof rc.patch === 'object') ? rc.patch : {};
      if (!String(opts.username || '').trim() && p.username) opts.username = p.username;
      if (!opts.password && p.password) opts.password = p.password;
      if (!opts.privateKey && p.privateKey) opts.privateKey = p.privateKey;
      if (!opts.keyPassphrase && p.keyPassphrase) opts.keyPassphrase = p.keyPassphrase;
      if (!opts.protocol && p.protocol) opts.protocol = p.protocol;
      if (!(parseInt(opts.port, 10) > 0) && p.port) opts.port = p.port;
    }
    // 期望的 SSH 主机指纹（SHA256:<base64>）：渲染层复用 Web Shell 已信任指纹时传入，非空则严格比对
    const expectFp = String(opts.expectFp || '').trim().slice(0, 256);
    // key 形如 <deviceId>@<host>：同一设备多个管理口对应多个任务，按 deviceId 聚合
    const keyHost = key.lastIndexOf('@');
    const explicitDeviceId = String(opts.deviceId || '').trim();
    const deviceId = explicitDeviceId || (keyHost > 0 ? key.slice(0, keyHost) : key);
    const name = String(opts.name == null ? '' : opts.name).slice(0, 200);
    const protocol = String(opts.protocol || 'ssh').toLowerCase();
    if (protocol !== 'ssh' && protocol !== 'telnet') return { ok: false, error: '不支持的协议：' + protocol };
    // host/username 会写进日志头与审计日志（shell.js）：剔除控制字符，防内嵌换行注入伪造审计行
    // 另拒绝 '-' 开头：ICMP 探测把 host 作为 ping 最后一个参数直传 spawn，'-t' 等会被当作选项
    const host = String(opts.host || '').replace(/[\u0000-\u001f\u007f]/g, '').trim();
    if (!host || host.length > 256 || host[0] === '-') return { ok: false, error: '请填写主机地址' };
    let port = parseInt(opts.port, 10);
    if (!(port > 0)) port = protocol === 'telnet' ? DEFAULTS.telnetPort : DEFAULTS.port;
    if (port < 1 || port > 65535) return { ok: false, error: '端口无效' };
    const username = String(opts.username || '').replace(/[\u0000-\u001f\u007f]/g, '').trim().slice(0, 128) || DEFAULTS.username;
    const password = String(opts.password || '').slice(0, 1024);
    // SSH 公钥认证（可选）：私钥 PEM/OpenSSH 文本 + 私钥口令；两者均可为空（回退密码认证）
    const privateKey = typeof opts.privateKey === 'string' ? opts.privateKey.trim().slice(0, 65536) : '';
    const keyPassphrase = typeof opts.keyPassphrase === 'string' ? opts.keyPassphrase.slice(0, 1024) : '';
    // SSH 跳板机（可选）：经堡垒机转发到目标（仅 SSH 目标生效）
    let jump = null;
    if (opts.jump && typeof opts.jump === 'object' && String(opts.jump.host || '').trim()) {
      let jPort = parseInt(opts.jump.port, 10);
      if (!(jPort > 0)) jPort = 22;
      if (!(jPort <= 65535)) jPort = 22;
      jump = {
        host: String(opts.jump.host).replace(/[\u0000-\u001f\u007f]/g, '').trim().slice(0, 256),
        port: jPort,
        username: String(opts.jump.username || '').replace(/[\u0000-\u001f\u007f]/g, '').trim().slice(0, 128) || username,
        password: String(opts.jump.password || '').slice(0, 1024),
        privateKey: typeof opts.jump.privateKey === 'string' ? opts.jump.privateKey.trim().slice(0, 65536) : '',
        keyPassphrase: typeof opts.jump.keyPassphrase === 'string' ? opts.jump.keyPassphrase.slice(0, 1024) : ''
      };
    }
    const readOnly = !!opts.readOnly; // 仅读取模式：不执行周期循环命令，只记录设备主动输出（连接时执行命令仍会执行一次）
    const cmds = Array.isArray(opts.commands) ? opts.commands : [];
    const commands = [];
    for (const c of cmds) {
      // 与 host/username 同口径剔除控制字符：命令会写进监控审计日志（_logCmd），中段换行能在
      // 日志里插出一行可自带时间戳的伪造记录（该注入口此前只堵了 host/username）
      const s = String(c == null ? '' : c).replace(/[\u0000-\u001f\u007f]/g, '').trim();
      if (!s) continue;
      if (commands.length >= 64) break;
      commands.push(s.length > 512 ? s.slice(0, 512) : s);
    }
    // 连接时执行命令：每次连接建立成功时仅执行一次（先于周期循环；重连后的新会话也会再执行一次）；支持多条（数组或按行分割）
    const onConnectCmds = [];
    {
      const ocRaw = Array.isArray(opts.onConnect) ? opts.onConnect : String(opts.onConnect == null ? '' : opts.onConnect).split(/\r?\n/);
      for (const c of ocRaw) {
        const s = String(c == null ? '' : c).replace(/[\u0000-\u001f\u007f]/g, '').trim(); // 同口径：防日志行注入
        if (!s) continue;
        if (onConnectCmds.length >= 16) break;
        onConnectCmds.push(s.length > 512 ? s.slice(0, 512) : s);
      }
    }
    let intervalSec = parseFloat(opts.intervalSec);
    if (!Number.isFinite(intervalSec)) intervalSec = DEFAULTS.intervalSec;
    intervalSec = Math.max(1, Math.min(86400, intervalSec));
    let cmdDelayMs = parseFloat(opts.cmdDelayMs);
    if (!Number.isFinite(cmdDelayMs)) cmdDelayMs = DEFAULTS.cmdDelayMs;
    cmdDelayMs = Math.max(0, Math.min(60000, cmdDelayMs));
    let retrySec = parseFloat(opts.retrySec);
    if (!Number.isFinite(retrySec)) retrySec = DEFAULTS.retrySec;
    retrySec = Math.max(5, Math.min(3600, retrySec));
    let initDelayMs = parseFloat(opts.initDelayMs);
    if (!Number.isFinite(initDelayMs)) initDelayMs = DEFAULTS.initDelayMs;
    initDelayMs = Math.max(0, Math.min(30000, initDelayMs));
    // ---- 在线状态探测（TCP/ICMP） ----
    const probe = {};
    const pOpt = opts.probe && typeof opts.probe === 'object' ? opts.probe : {};
    probe.enabled = !!pOpt.enabled;
    probe.type = String(pOpt.type || 'tcp').toLowerCase() === 'icmp' ? 'icmp' : 'tcp';
    let probePort = parseInt(pOpt.port, 10);
    probe.port = (probePort > 0 && probePort <= 65535) ? probePort : 0; // 0 = 探测管理端口
    let probeIntervalSec = parseFloat(pOpt.intervalSec);
    if (!Number.isFinite(probeIntervalSec)) probeIntervalSec = 30;
    probe.intervalSec = Math.max(5, Math.min(3600, probeIntervalSec));
    // 命令与模式校验：非仅读取须有周期命令，或勾选在线探测使用「仅探测」模式（保持连接、不执行周期命令）
    if (!commands.length && !readOnly && !probe.enabled) return { ok: false, error: '未配置要执行的命令，或勾选「在线探测」使用仅探测模式' };
    // ---- 输出关键字告警（每行一个正则，可带 # 备注） ----
    const alerts = [];
    const aRaw = Array.isArray(opts.alerts) ? opts.alerts : [];
    for (const a of aRaw) {
      let pattern = '', note = '';
      if (a && typeof a === 'object') { pattern = String(a.pattern || ''); note = String(a.note || ''); }
      else pattern = String(a == null ? '' : a);
      pattern = pattern.trim();
      if (!pattern) continue;
      if (pattern.indexOf('#') >= 0) { const i = pattern.indexOf('#'); note = pattern.slice(i + 1).trim(); pattern = pattern.slice(0, i).trim(); }
      if (!pattern) continue;
      // 命中告警时 pattern 会被拼进监控日志与系统通知，中段换行同样能伪造日志行：先剔控制字符
      pattern = pattern.replace(/[\u0000-\u001f\u007f]/g, '');
      if (!pattern) continue;
      if (pattern.length > 256) pattern = pattern.slice(0, 256);
      // 启发式拒绝嵌套量词（如 (a+)+ / (a?)+ / (a|aa)*）：执行期另有 RegexLab 工作线程超时兜底（非完备防线）
      if (/\([^()]*[+*?{|][^()]*\)[+*{]/.test(pattern)) continue;
      let re = null;
      try { re = new RegExp(pattern, 'i'); } catch (e) { re = null; }
      if (!re) continue;
      if (alerts.length >= 32) break;
      alerts.push({ pattern, note: note || pattern, re });
    }
    // ---- 配置自动备份（定时抓取 running-config 类命令输出；命令可多条） ----
    const backup = {};
    const bOpt = opts.backup && typeof opts.backup === 'object' ? opts.backup : {};
    backup.enabled = !!bOpt.enabled;
    const backupCmds = [];
    {
      const bRaw = Array.isArray(bOpt.command) ? bOpt.command : String(bOpt.command == null ? '' : bOpt.command).split(/\r?\n/);
      for (const c of bRaw) {
        // 与 commands / onConnect 同口径剔除控制字符：命令原样发往设备，中段的单个 \r
        // 既不被 /\r?\n/ 拆分也去不掉（pty 的 ICRNL 会把它当回车），等于在「仅读取」模式下
        // 也能执行第二条写命令（如 `display current-configuration\rreload`）。
        const s = String(c == null ? '' : c).replace(/[\u0000-\u001f\u007f]/g, '').trim();
        if (!s) continue;
        if (backupCmds.length >= 16) break;
        backupCmds.push(s.length > 256 ? s.slice(0, 256) : s);
      }
    }
    backup.commands = backupCmds.length ? backupCmds : ['display current-configuration'];
    // 备份连接方式：session = 复用监控会话；own = 每次备份单独建立连接
    backup.mode = String(bOpt.mode || 'session').toLowerCase() === 'own' ? 'own' : 'session';
    // 无变化不新增：内容与上一份完全一致时跳过保存（不生成新文件），仅更新状态
    backup.skipIfSame = !!bOpt.skipIfSame;
    let backupIntervalSec = parseFloat(bOpt.intervalSec);
    if (!Number.isFinite(backupIntervalSec)) backupIntervalSec = 3600;
    backup.intervalSec = Math.max(60, Math.min(86400, backupIntervalSec));
    let backupWaitMs = parseFloat(bOpt.waitMs);
    if (!Number.isFinite(backupWaitMs)) backupWaitMs = 1000; // 备份命令每条间隔默认 1 秒
    backup.waitMs = Math.max(500, Math.min(60000, backupWaitMs));
    // 备份后自动合规巡检（可选）：规则快照来自渲染层合规检查（localStorage 单一来源），随任务保存
    const cOpt = bOpt.compliance && typeof bOpt.compliance === 'object' ? bOpt.compliance : {};
    backup.compliance = { enabled: !!cOpt.enabled, rules: compileComplianceRules(cOpt.rules) };
    // ---- SNMP 自动识别（v2c GET sysDescr/sysObjectID，可选；每次会话建立后执行一次） ----
    // ---- SNMP 接口流量采集（ifTable walk）/ 重启检测（sysUpTime 骤减）/ CPU·内存采集（可配置 OID），独立于连接的 UDP 定时轮询 ----
    const sOpt = opts.sysinfo && typeof opts.sysinfo === 'object' ? opts.sysinfo : {};
    const sysinfo = { enabled: !!sOpt.enabled, community: (String(sOpt.community || 'public').trim().slice(0, 64)) || 'public', ifTable: !!sOpt.ifTable };
    // 错包监控（ifInErrors/ifOutErrors 速率阈值告警）：依赖「接口流量」采集（共享 ifIndex/接口名表），
    // 未开 ifTable 时静默不启用——单独开错包没有意义，差值基线也建立在同一轮 walk 上
    sysinfo.ifErrors = !!sOpt.ifErrors && !!sOpt.ifTable;
    let ifErrRate = parseFloat(sOpt.ifErrRate);
    sysinfo.ifErrRate = Number.isFinite(ifErrRate) ? Math.max(0, Math.min(1000000, Math.round(ifErrRate))) : 10;
    // SNMP v3（USM）：version 'v3' 时启用；认证/隐私协议白名单，口令长度钳制（密钥本地化输入）
    sysinfo.version = String(sOpt.version) === 'v3' ? 'v3' : 'v2c';
    sysinfo.v3User = String(sOpt.v3User || '').trim().slice(0, 32);
    sysinfo.v3AuthProto = String(sOpt.v3AuthProto).toLowerCase() === 'md5' ? 'md5'
      : (/^sha2-(224|256|384|512)$/.test(String(sOpt.v3AuthProto).toLowerCase()) ? String(sOpt.v3AuthProto).toLowerCase() : 'sha');
    sysinfo.v3AuthPass = String(sOpt.v3AuthPass || '').slice(0, 128);
    sysinfo.v3PrivProto = String(sOpt.v3PrivProto).toLowerCase() === 'des' ? 'des' : 'aes';
    sysinfo.v3PrivPass = String(sOpt.v3PrivPass || '').slice(0, 128);
    // 选了 v3 但用户名/认证口令为空：拒绝启动监控并如实报错，不静默降级为 v2c 明文团体字
    // （snmpTargetOf 旧实现会回落 community；noAuth 用户也会让 v3 报文不认证不加密，
    //  与界面「v3 用户名（USM 认证/加密）」的语义不符）
    if (sysinfo.version === 'v3' && (!sysinfo.v3User || !sysinfo.v3AuthPass)) {
      return { ok: false, error: 'SNMP v3 需要填写 v3 用户名与认证口令（在「v3 口令设置」中配置）；如需 v2c 请把安全模式改回 v2c' };
    }
    let snmpIntervalSec = parseFloat(sOpt.intervalSec);
    if (!Number.isFinite(snmpIntervalSec)) snmpIntervalSec = 60;
    sysinfo.intervalSec = Math.max(30, Math.min(3600, snmpIntervalSec));
    // SNMP UDP 端口（默认 161；测试可注入 mock agent 端口）
    let snmpPort = parseInt(sOpt.snmpPort, 10);
    sysinfo.snmpPort = (snmpPort > 0 && snmpPort <= 65535) ? snmpPort : 161;
    sysinfo.sysUpTime = !!sOpt.sysUpTime; // 重启检测：定时 GET sysUpTime，数值骤减 → reboot 事件
    // CPU/内存采集 OID（点分十进制白名单；GET 失败自动 GETNEXT 兜底表型 OID）。
    // 换算语义由 cpuMode/memMode 决定（见 cpuPctOf/memPctOf）：
    //   cpuMode  direct  = OID 值即百分比；idle100 = 值是无负载占比（Linux UCD ssCpuIdle）
    //   memMode  percent = memUsedOid 值即百分比；usedfree = used/(used+free)（思科字节型）；
    //            totalavail = (总量−可用)/总量（Linux UCD memTotalReal/memAvailReal）
    // 未显式给 mode 时按旧口径推导：有 memFreeOid 即 usedfree，否则 percent——老配置行为完全不变。
    const pfOpt = sOpt.perf && typeof sOpt.perf === 'object' ? sOpt.perf : {};
    const cleanOid = (v) => {
      // OID 白名单：点分十进制（最多 20 段——企业 MIB 常见 12~15 段），总长 64 上限；
      // 容忍厂商文档常见的 .1.3.6.1 前导点/末尾点形态（此前会被静默清空导致 CPU/内存不采集）。
      // 每段 ≤ 2^32-1：berOid 按 32 位位运算编码，超出段的值会被 ToUint32 静默截断成错误 OID
      const s = String(v == null ? '' : v).trim().replace(/^\.+/, '').replace(/\.+$/, '');
      return (/^\d{1,10}(?:\.\d{1,10}){1,19}$/.test(s) && s.length <= 64 && s.split('.').every(x => Number(x) <= 4294967295)) ? s : '';
    };
    const cpuOid = cleanOid(pfOpt.cpuOid);
    const memUsedOid = cleanOid(pfOpt.memUsedOid);
    const memFreeOid = cleanOid(pfOpt.memFreeOid);
    const cpuMode = String(pfOpt.cpuMode) === 'idle100' ? 'idle100' : 'direct';
    let memMode = String(pfOpt.memMode || '');
    if (MEM_MODES.indexOf(memMode) < 0) memMode = memFreeOid ? 'usedfree' : 'percent'; // 旧配置兼容
    // 需要 free 的两种模式缺 freeOid 时退回 percent（否则永远算不出内存占用，静默空值）
    if (memMode !== 'percent' && !memFreeOid) memMode = 'percent';
    sysinfo.perf = {
      enabled: !!pfOpt.enabled,
      cpuOid, memUsedOid, memFreeOid, cpuMode, memMode,
      env: (function () {
        // 环境传感器采集（温度/风扇/功率）：standard 走 ENTITY-SENSOR-MIB 全表，custom GET 单个温度 OID
        const e = pfOpt.env && typeof pfOpt.env === 'object' ? pfOpt.env : {};
        const num = (v, d, lo, hi) => { const n = Number(v); return Number.isFinite(n) ? Math.min(hi, Math.max(lo, Math.round(n))) : d; };
        return {
          enabled: !!e.enabled,
          mode: e.mode === 'custom' ? 'custom' : 'standard',
          tempOid: cleanOid(e.tempOid),
          tempWarn: num(e.tempWarn, 55, 1, 120),
          tempCrit: num(e.tempCrit, 65, 1, 150),
          fanMinRpm: num(e.fanMinRpm, 0, 0, 1000000)
        };
      })()
    };
    // ---- 服务器指标采集（SSH，可选）：复用监控会话执行 df/free 等命令并解析数值，
    //      磁盘/内存超阈值告警（仅读取模式下禁用——与「只记录不写命令」语义冲突） ----
    const mtOpt = opts.metrics && typeof opts.metrics === 'object' ? opts.metrics : {};
    const metrics = { enabled: false, commands: [], intervalSec: 300, diskWarn: 80, diskCrit: 90, memWarn: 80, memCrit: 90 };
    metrics.enabled = !!mtOpt.enabled && !readOnly;
    {
      const mtRaw = Array.isArray(mtOpt.command) ? mtOpt.command : String(mtOpt.command == null ? '' : mtOpt.command).split(/\r?\n/);
      for (const c of mtRaw) {
        // 同 backup.commands：命令直发设备，中段控制字符可注入第二条命令（口径与 commands 一致）
        const s = String(c == null ? '' : c).replace(/[\u0000-\u001f\u007f]/g, '').trim();
        if (!s) continue;
        if (metrics.commands.length >= 8) break;
        metrics.commands.push(s.length > 256 ? s.slice(0, 256) : s);
      }
      // 默认命令固定 C locale：真机实测（Ubuntu 中文 locale）下 `free -m` 表头是「内存：/交换：」，
      // 解析器只认 Mem:/Swap:，内存指标恒为空值——同一个命令在不同 locale 设备上结果不一致。
      // LC_ALL=C 是 POSIX 通用写法，设备侧输出因此稳定（用户自定义命令不干预）
      if (metrics.enabled && !metrics.commands.length) metrics.commands = ['LC_ALL=C df -P', 'LC_ALL=C free -m', 'cat /proc/loadavg'];
    }
    let mtInt = parseFloat(mtOpt.intervalSec);
    if (!Number.isFinite(mtInt)) mtInt = 300;
    metrics.intervalSec = Math.max(60, Math.min(86400, mtInt));
    const clampTh = (v, def) => {
      const n = parseFloat(v);
      const x = Number.isFinite(n) ? Math.round(n) : def;
      return Math.max(1, Math.min(100, x));
    };
    metrics.diskWarn = clampTh(mtOpt.diskWarn, 80);
    metrics.diskCrit = Math.max(metrics.diskWarn, clampTh(mtOpt.diskCrit, 90));
    metrics.memWarn = clampTh(mtOpt.memWarn, 80);
    metrics.memCrit = Math.max(metrics.memWarn, clampTh(mtOpt.memCrit, 90));
    // ---- HTTP 健康探测 / 证书到期（可选，独立于 SSH/Telnet 连接，从本机直接发起） ----
    const hpOpt = opts.httpProbe && typeof opts.httpProbe === 'object' ? opts.httpProbe : {};
    const httpProbe = { enabled: false, url: '', intervalSec: 300, alertDays: 14, keyword: '', timeoutMs: 8000 };
    const hUrl = String(hpOpt.url || '').trim().slice(0, 2048);
    if (/^https?:\/\//i.test(hUrl)) httpProbe.url = hUrl;
    let hpInt = parseFloat(hpOpt.intervalSec);
    if (!Number.isFinite(hpInt)) hpInt = 300;
    httpProbe.intervalSec = Math.max(30, Math.min(86400, hpInt));
    let hDays = parseFloat(hpOpt.alertDays);
    if (!Number.isFinite(hDays)) hDays = 14;
    httpProbe.alertDays = Math.max(0, Math.min(365, Math.round(hDays)));
    httpProbe.keyword = String(hpOpt.keyword == null ? '' : hpOpt.keyword).trim().slice(0, 256);
    httpProbe.enabled = !!hpOpt.enabled && !!httpProbe.url;
    return {
      ok: true,
      cfg: { key, deviceId, name, protocol, host, port, username, password, privateKey, keyPassphrase, jump, expectFp, commands, onConnect: onConnectCmds, readOnly, intervalSec, cmdDelayMs, retrySec, initDelayMs, probe, alerts, backup, sysinfo, metrics, httpProbe, cfgSig: String((opts && opts.cfgSig) || '') }
    };
  }

  _newJob(cfg) {
    return {
      key: cfg.key, deviceId: cfg.deviceId, name: cfg.name,
      cfgSig: String(cfg.cfgSig || ''),
      protocol: cfg.protocol, host: cfg.host, port: cfg.port,
      username: cfg.username, password: cfg.password,
      privateKey: cfg.privateKey || '', keyPassphrase: cfg.keyPassphrase || '',
      jump: cfg.jump || null,
      expectFp: cfg.expectFp || '',
      commands: cfg.commands.slice(),
      onConnect: (cfg.onConnect || []).slice(),
      readOnly: !!cfg.readOnly,
      intervalSec: cfg.intervalSec, cmdDelayMs: cfg.cmdDelayMs, retrySec: cfg.retrySec,
      initDelayMs: cfg.initDelayMs,
      probe: Object.assign({ enabled: false, type: 'tcp', intervalSec: 30 }, cfg.probe || {}),
      alerts: (cfg.alerts || []).map(a => ({ pattern: a.pattern, note: a.note, re: a.re })),
      backup: Object.assign({ enabled: false, commands: ['display current-configuration'], mode: 'session', skipIfSame: false, intervalSec: 3600, waitMs: 1000 }, cfg.backup || {}),
      sysinfo: Object.assign({ enabled: false, community: 'public', ifTable: false, ifErrors: false, ifErrRate: 10, intervalSec: 60, sysUpTime: false, version: 'v2c', v3User: '', v3AuthProto: 'sha', v3AuthPass: '', v3PrivProto: 'aes', v3PrivPass: '', perf: { enabled: false, cpuOid: '', memUsedOid: '', memFreeOid: '' } }, cfg.sysinfo || {}),
      metrics: Object.assign({ enabled: false, commands: [], intervalSec: 300, diskWarn: 80, diskCrit: 90, memWarn: 80, memCrit: 90 }, cfg.metrics || {}),
      metricHist: [],   // SSH 指标采样历史（[{ts, disks:[{mount,pct}], mem, swap, load}]，容量 IF_HIST_MAX）
      metricAlert: { disk: null, mem: null }, // 上次阈值级别（变化沿产生告警事件）
      envAlert: { temp: null, fan: null },    // 上次环境阈值级别（温度/风扇，变化沿产生告警事件）
      metricTimer: null, _metricBusy: false,
      httpProbe: Object.assign({ enabled: false, url: '', intervalSec: 300, alertDays: 14, keyword: '', timeoutMs: 8000 }, cfg.httpProbe || {}),
      httpHist: [],     // HTTP 探测历史（[{ts, ok, status, latency, certDays}]，容量 IF_HIST_MAX）
      httpOk: null,     // 上次探测结果（在线状态沿判定在 electron-main）
      certAlerted: null, // 上次证书到期告警状态（变化沿产生事件）
      httpTimer: null,
      ifHist: [],       // 接口流量采样历史（[{ts, ifs:[{i,n,oper,in,out,eIn,eOut,speed}]}]，容量 IF_HIST_MAX）
      ifPrev: null,     // 上次采样的计数器（算速率用）{ts, map: ifIndex -> {inC, outC, eInC, eOutC}}
      ifOperPrev: {},   // 上次采样的接口状态（ifIndex -> up/down/other），状态变化时发事件
      ifErrAlert: false, // 上次错包告警状态（超阈值接口集合 空↔非空 变化沿产生事件）
      upPrev: null,     // 上次 sysUpTime 采样（TimeTicks，1/100 秒；骤减 → 重启事件）
      perfHist: [],     // CPU/内存/sysUpTime 采样历史（[{ts, up, cpu, mem}]，容量 IF_HIST_MAX）
      snmpTimer: null, _snmpBusy: false,
      probeOk: null, probeLatency: null, probeFailSince: null, probeTimer: null, _probeBusy: false,
      alerting: false, alertInfo: null, _cycleActive: false, _alertPending: [], _alertPendingChars: 0, _alertChecking: false,
      // 凭据掩码（日志防回显泄密）：密码/私钥口令/跳板密码出现在设备输出时写日志前打码
      pwMasks: [cfg.password, cfg.keyPassphrase, cfg.jump && cfg.jump.password, cfg.jump && cfg.jump.keyPassphrase]
        .filter(s => typeof s === 'string' && s.length > 0),
      backupTimer: null, backupRunning: false, backupLast: null, _backupCap: null,
      sid: null, state: 'connecting', statusText: '连接中…',
      enabled: true, stopping: false, fatal: false,
      since: Date.now(), gen: 1, _ready: false,
      logStream: null, logPath: '', logDate: '',
      lineBuf: '', loopTimer: null, retryTimer: null
    };
  }

  /* ---------------- 对外 API ---------------- */
  start(opts) {
    const v = this._validate(opts);
    if (!v.ok) return v;
    const cfg = v.cfg;
    // 同 key 已存在先拆除旧任务（会造成短暂断连，但保证一致）
    const old = this.jobs.get(cfg.key);
    if (old) this._teardown(old, true);
    const job = this._newJob(cfg);
    // 历史归档回填：上次运行的指标采样（磁盘/内存/负载、HTTP、CPU/内存/温度）重启不丢——
    // 监控中心「性能」页此前重启后只剩内存环里的 2 小时；用后即删，长任务运行期不再重复贴档
    if (this._histArch) {
      const arch = this._histArch.get(cfg.key);
      if (arch) {
        job.metricHist = arch.metric || [];
        job.httpHist = arch.http || [];
        job.perfHist = arch.perf || [];
        this._histArch.delete(cfg.key);
      }
    }
    this.jobs.set(cfg.key, job);
    this._emit(job);
    // SNMP 轮询（接口流量 / 重启检测 / CPU·内存 / 环境传感器）：独立于 SSH/Telnet 连接的 UDP 定时轮询（任务级，重连不重启）
    /** @type {any} */
    const si = cfg.sysinfo || {};
    if (si.ifTable || si.sysUpTime || (si.perf && (si.perf.enabled || (si.perf.env && si.perf.env.enabled)))) this._startSnmpPoll(job);
    // HTTP 健康探测 / 证书到期：独立于 SSH/Telnet 会话的本机定时探测（任务级，重连不重启）
    if (cfg.httpProbe && cfg.httpProbe.enabled) {
      clearTimeout(job.httpTimer);
      job.httpTimer = setTimeout(() => this._httpProbeOnce(job), 2000 + phaseOf(job.key, START_JITTER_MS));
    }
    this._startConnect(job);
    return { ok: true, id: cfg.key };
  }

  stop(key) {
    key = String(key || '').trim();
    if (!key) return { ok: true };
    // key 可为完整任务 key（deviceId@host）：停止该任务；也可为 deviceId：停止该设备全部管理口的任务。
    // 返回 stoppedKeys：宿主据此逐个清理按任务键记账的告警状态/归并定时器（只清 deviceId 会漏）。
    const stoppedKeys = [];
    for (const job of [...this.jobs.values()]) {
      if (job.key === key || (key.indexOf('@') < 0 && job.deviceId === key)) {
        const k = job.key;
        this._teardown(job, false);
        stoppedKeys.push(k);
      }
    }
    return { ok: true, stopped: stoppedKeys.length > 0, stoppedKeys };
  }

  stopAll() {
    for (const k of [...this.jobs.keys()]) this.stop(k);
    return { ok: true };
  }

  /** 返回活跃任务状态快照（供渲染层启动同步；同一设备的多个管理口各占一条） */
  status() {
    const out = [];
    for (const job of this.jobs.values()) {
      out.push({
        key: job.key, deviceId: job.deviceId, host: job.host, name: job.name,
        cfgSig: job.cfgSig || '',
        state: job.state, text: job.statusText, since: job.since, readOnly: !!job.readOnly,
        probeOk: job.probeOk, probeLatency: job.probeLatency, probeFailSince: job.probeFailSince,
        alert: job.alertInfo ? job.alertInfo.pattern : null,
        backup: job.backupLast ? { name: job.backupLast.name, at: job.backupLast.at, changed: !!job.backupLast.changed, first: !!job.backupLast.first, error: job.backupLast.error || null } : null,
        backupEnabled: !!job.backup.enabled, backupMode: job.backup.mode,
        compliance: job.complianceLast ? { failed: job.complianceLast.failed, total: job.complianceLast.total, at: job.complianceLast.at } : null,
        ifTable: !!(job.sysinfo && job.sysinfo.ifTable),
        ifErrors: !!(job.sysinfo && job.sysinfo.ifErrors),
        perf: !!(job.sysinfo && job.sysinfo.perf && job.sysinfo.perf.enabled),
        env: !!(job.sysinfo && job.sysinfo.perf && job.sysinfo.perf.env && job.sysinfo.perf.env.enabled),
        upCheck: !!(job.sysinfo && job.sysinfo.sysUpTime),
        metrics: !!(job.metrics && job.metrics.enabled),
        lastMetric: job.metricHist.length ? job.metricHist[job.metricHist.length - 1] : null,
        httpProbe: !!(job.httpProbe && job.httpProbe.enabled),
        httpOk: job.httpOk,
        certDays: job.httpHist.length ? job.httpHist[job.httpHist.length - 1].certDays : null,
        lastPerf: job.perfHist.length ? { ts: job.perfHist[job.perfHist.length - 1].ts, cpu: job.perfHist[job.perfHist.length - 1].cpu, mem: job.perfHist[job.perfHist.length - 1].mem, up: job.perfHist[job.perfHist.length - 1].up, temp: job.perfHist[job.perfHist.length - 1].temp, fanMin: job.perfHist[job.perfHist.length - 1].fanMin, watts: job.perfHist[job.perfHist.length - 1].watts } : null
      });
    }
    return out;
  }

  /** 立即触发一次配置备份（用于界面「立即备份」按钮）；key 可为 deviceId@host 或 设备名@主机。
   *  返回 {ok, saved, skipped, name, error}，界面据此给出明确反馈（保存 / 无变化跳过 / 失败原因）。 */
  async runBackupNow(key) {
    key = String(key || '');
    let job = this.jobs.get(key);
    // 兼容用设备名@主机（备份中心目录名）触发：按 name+host 匹配
    if (!job && key.indexOf('@') >= 0) {
      const sp = key.indexOf('@');
      const nm = key.slice(0, sp), hst = key.slice(sp + 1);
      job = [...this.jobs.values()].find(j => (j.name || j.deviceId) === nm && j.host === hst) || null;
      // 兼容备份目录名被安全化（含特殊字符）后的设备名/主机名
      if (!job) {
        job = [...this.jobs.values()].find(j => sanitizeFilename(j.name || j.deviceId) === nm && sanitizeFilename(j.host) === hst) || null;
      }
    }
    if (!job) return { ok: false, error: '该地址没有正在运行的监控任务（请先在「设备监控」中启动）' };
    if (!job.backup.enabled) return { ok: false, error: '该任务未开启自动备份' };
    if (job.stopping || !job.enabled) return { ok: false, error: '任务已停止' };
    // 复用监控会话的备份要求会话在线；独立连接模式内部自建会话，断线重连时也能立即备份
    if (job.backup.mode !== 'own' && job.state !== 'monitoring') return { ok: false, error: '监控会话未在线（当前：' + (job.statusText || job.state) + '）' };
    // 取 _runBackup 的返回值（各中止路径会带 error 的结果对象只放进返回值不写 _bkResult），
    // 否则会话恰好断开时返回 {ok:true, saved:false, error:null}——UI 误报「命令无输出」
    const r = (await this._runBackup(job, job.gen)) || job._bkResult || {};
    return { ok: true, saved: !!r.saved, skipped: !!r.skipped, name: r.name || null, error: r.error || null };
  }

  /** 返回某设备日志目录（不存在则返回日志根目录）；key 可为 deviceId 或 deviceId@host */
  openLogs(key) {
    key = String(key || '').trim();
    let job = this.jobs.get(key);
    if (!job && key.indexOf('@') < 0) {
      job = [...this.jobs.values()].find(j => j.deviceId === key) || null;
    }
    return job ? path.join(this.logBaseDir, sanitizeFilename(job.name || job.deviceId)) : this.logBaseDir;
  }

  /** 已信任主机指纹列表（TOFU 信任库，供界面查看/撤销） */
  trustList() {
    const items = [];
    for (const [host, fp] of this.trusted) items.push({ host, fp });
    items.sort((a, b) => (a.host < b.host ? -1 : 1));
    return { ok: true, items };
  }

  /** 撤销某主机的信任指纹：后续连接按「首次连接」重新走 TOFU 信任流程 */
  trustRevoke(host) {
    host = String(host || '');
    let removed = this.trusted.delete(host);
    // 键可能带端口后缀（host:2222）：界面上「撤销某主机」未带端口时，连同该主机的各端口记录一并撤销
    if (host.indexOf(':') < 0) {
      for (const k of [...this.trusted.keys()]) {
        if (k.startsWith(host + ':')) { this.trusted.delete(k); removed = true; }
      }
    }
    if (removed) this._saveTrust();
    return { ok: true, removed };
  }

  /** 无人值守采集（shell.runOneShot）的指纹裁决：与监控会话共用同一份信任库与同一套语义。
   *  有记录且不一致 → 拒绝；无记录 → TOFU 记录后放行。返回 { ok, first }。
   *  旧实现在 shell 侧无条件放行，等于「已钉扎主机的指纹变化被静默接受」，且攻击者指纹会被
   *  渲染层反写成长期钉扎值——此后真实设备反而被拒。 */
  verifyFingerprint(host, port, fp) {
    const h = String(host == null ? '' : host).trim();
    const f = String(fp == null ? '' : fp);
    if (!h) return { ok: false, error: '指纹信息不完整，已拒绝连接' };
    const key = fpKeyOf(h, port);
    const known = this.trusted.get(key);
    // 只读查询（fp 省略）：交互式首连的「静默放行判定」用——已钉扎返回钉扎值不写库，未知返回 first
    if (!f) {
      if (known) return { ok: true, first: false, fp: known };
      return { ok: true, first: true, unknown: true };
    }
    if (known) {
      // 指纹一致：放行（不重复写库）；变化：拒绝并回明确原因（由调用方转成会话失败）
      if (known === f) return { ok: true, first: false };
      return { ok: false, error: '主机指纹变化，可能遭到中间人攻击，已拒绝连接' };
    }
    this.trusted.set(key, f);
    this._saveTrust();
    return { ok: true, first: true };
  }

  /** 该 host:port 是否已钉扎（未传指纹的只读判定）。凭据库跨主机闸门用：
   *  未钉扎主机不得在无人值守场景静默使用已存口令（见 electron-main.js ensureCredHost）。 */
  isTrustedHost(host, port) {
    const h = String(host == null ? '' : host).trim();
    if (!h) return false;
    return this.trusted.has(fpKeyOf(h, port));
  }

  /* ---------------- 拆除 ---------------- */
  _teardown(job, mayReconnect) {
    job.enabled = false;
    job.stopping = true;
    job.gen++;
    this.jobs.delete(job.key);
    // 任务停止（用户改配置重启任务 / 应用退出）时把指标历史转存：重启后 start 回填，性能页不清零
    if (job.metricHist && (job.metricHist.length || job.httpHist.length || job.perfHist.length)) {
      if (!this._histArch) this._histArch = new Map();
      this._histArch.set(job.key, { metric: job.metricHist.slice(), http: job.httpHist.slice(), perf: job.perfHist.slice() });
    }
    if (job.sid) this._bySid.delete(job.sid);
    if (job.loopTimer) { clearTimeout(job.loopTimer); job.loopTimer = null; }
    if (job.retryTimer) { clearTimeout(job.retryTimer); job.retryTimer = null; }
    if (job.probeTimer) { clearTimeout(job.probeTimer); job.probeTimer = null; }
    if (job.backupTimer) { clearTimeout(job.backupTimer); job.backupTimer = null; }
    if (job._alertTimer) { clearTimeout(job._alertTimer); job._alertTimer = null; }
    if (job._moreRetry) { clearTimeout(job._moreRetry); job._moreRetry = null; }
    if (job._sysInfoTimer) { clearTimeout(job._sysInfoTimer); job._sysInfoTimer = null; }
    if (job.snmpTimer) { clearTimeout(job.snmpTimer); job.snmpTimer = null; }
    if (job.metricTimer) { clearTimeout(job.metricTimer); job.metricTimer = null; }
    if (job.httpTimer) { clearTimeout(job.httpTimer); job.httpTimer = null; }
    job._backupCap = null;
    job._cycleActive = false;
    job._alertPending = [];
    job._alertPendingChars = 0;
    this._closeLog(job);
    if (job.sid) { try { this.shell.close(job.sid); } catch (e) { /* ignore */ } }
    job.sid = null;
    if (!mayReconnect) this._emit(job, 'stopped', '已停止');
  }

  /* ---------------- 连接 / 重连 ---------------- */
  _startConnect(job) {
    if (!job.enabled || job.stopping) return;
    job.state = 'connecting';
    job.statusText = '连接中…';
    job.gen++;
    const gen = job.gen;
    this._emit(job);
    const r = this.shell.connect({
      protocol: job.protocol,
      host: job.host,
      port: job.port,
      username: job.username,
      password: job.password,
      privateKey: job.privateKey || '',
      keyPassphrase: job.keyPassphrase || '',
      jump: job.jump || null,
      cols: 120, rows: 40,
      autoLogin: job.protocol === 'telnet', // Telnet 无传输层认证：由 shell 层自动应答 Username:/Password: 登录提示（SSH 不受影响）
      unattended: true,                     // 无人值守：强制改初始口令这类要人决定的提示一律中止并如实报原因
      expectFp: job.expectFp || '',
      owner: 'monitor' // 标记归属：Web Shell 窗口关闭时 closeAll('monitor') 不会误杀监控连接
    });
    if (!r.ok) {
      if (gen !== job.gen || !job.enabled) return;
      job.statusText = '连接失败：' + (r.error || '未知错误');
      this._scheduleReconnect(job, gen);
      return;
    }
    job.sid = r.id;
    this._bySid.set(r.id, job.key);
    // 注意：这里只是拿到了会话 id，SSH/Telnet 握手尚未完成——失败会经 _onEnd 走 _scheduleReconnect。
    // 因此**不能**在此清零 connFails（否则设备关机/认证失败时每轮都从 0 起算，退避恒为 30 秒）。
    // 真正的清零点见 _onStatus 的 state==='connected' 分支。
  }

  _scheduleReconnect(job, gen) {
    if (!job.enabled || job.stopping || gen !== job.gen) return;
    job.state = 'reconnecting';
    this._emit(job);
    clearTimeout(job.retryTimer);
    // 连续失败指数退避（1×→2×→4×→8× 封顶）：设备关机/不可达时每次重连都是完整的
    // TCP+SSH 握手开销，固定 30 秒重试对设备和本机都是无谓负载；连接成功即清零
    job.connFails = Math.min(8, (job.connFails || 0) + 1);
    const delayMs = job.retrySec * 1000 * backoffFactor(job.connFails);
    job.retryTimer = setTimeout(() => {
      if (job.enabled && !job.stopping && gen === job.gen) this._startConnect(job);
    }, delayMs);
  }

  /* ---------------- 日志 ---------------- */
  _deviceDir(job) {
    return path.join(this.logBaseDir, sanitizeFilename(job.name || job.deviceId));
  }
  _openLog(job, forceNew) {
    const date = fmtDateDir();
    // 按天归档：同日内的连接/重连/滚动后复用同一文件继续追加，不重复生成
    if (!forceNew && job.logStream && job.logDate === date) return;
    this._closeLog(job);
    const devDir = this._deviceDir(job);
    // 纵深：设备目录若已被同机攻击者替换为符号链接，跟随写入会把日志写到任意位置——拒绝写日志
    try { if (fs.lstatSync(devDir).isSymbolicLink()) { job.logStream = null; return; } } catch (e) { /* 不存在则照常创建 */ }
    const dir = path.join(devDir, date);
    try { fs.mkdirSync(dir, { recursive: true }); } catch (e) { /* ignore */ }
    // 日期目录与既有文件同样拒符号链接（与 config-backup 两级检查同口径：mkdir recursive 对
    // 已存在的链接目录不会失败，append 打开会跟随链接把日志引到任意位置）
    try { if (fs.lstatSync(dir).isSymbolicLink()) { job.logStream = null; return; } } catch (e) { /* ignore */ }
    // 文件名含主机地址：同一设备多个管理口各自独立日志，互不覆盖
    const safe = sanitizeFilename(job.name || job.deviceId);
    const safeHost = sanitizeFilename(job.host || 'unknown');
    let fname;
    if (!forceNew) {
      // 每日一个固定文件：<设备名>_<管理口>.log（同日重连/重启只追加，不新建）
      fname = safe + '_' + safeHost + '.log';
    } else {
      // 单文件超过大小上限滚动：追加时间戳序号，生成独立文件（罕见，防高输出占满磁盘）
      let seq = 0;
      do {
        seq++;
        fname = safe + '_' + safeHost + '_' + fmtDateTime() + '_' + seq + '.log';
      } while (fs.existsSync(path.join(dir, fname)));
      // 滚动文件数封顶：恶意设备持续触发滚动时一天可产生数百个 32MB 文件，超限删最旧
      this._pruneLogFiles(dir, MAX_LOG_FILES_PER_DAY);
    }
    job.logDate = date;
    job.logPath = path.join(dir, fname);
    try { if (fs.lstatSync(job.logPath).isSymbolicLink()) { job.logStream = null; job.logPath = ''; return; } } catch (e) { /* 不存在则照常创建 */ }
    try { job.logStream = fs.createWriteStream(job.logPath, { flags: 'a', encoding: 'utf8' }); }
    catch (e) { job.logStream = null; }
    if (job.logStream) {
      // 打开/写入异步失败（目录被清理、磁盘满、权限等）静默降级：日志尽力而为，不影响监控主流程
      job.logStream.on('error', () => {
        if (job.logStream) { try { job.logStream.destroy(); } catch (e2) { /* ignore */ } }
        job.logStream = null;
      });
    }
  }
  /** 滚动文件数封顶：目录内 .log 按 mtime 保留最新 keep 个，其余删除（lstat 拒符号链接） */
  _pruneLogFiles(dir, keep) {
    try {
      // 目录 <设备>/<日期> 由同设备多管理口任务共享：删除命中另一任务正持有写流的文件时，
      // Windows unlink 失败尚可（静默跳过），Linux 会删成功但句柄继续写已 unlink 的 inode，磁盘不释放
      const active = new Set();
      for (const j of this.jobs.values()) {
        if (j.logPath && path.dirname(j.logPath) === dir) active.add(path.basename(j.logPath));
      }
      const files = fs.readdirSync(dir)
        .map(n => {
          let st = null;
          try { st = fs.lstatSync(path.join(dir, n)); } catch (e) { return null; }
          return (st && st.isFile() && !st.isSymbolicLink() && n.endsWith('.log')) ? { n, t: st.mtimeMs } : null;
        })
        .filter(Boolean)
        .sort((a, b) => b.t - a.t);
      for (const f of files.slice(keep)) { if (active.has(f.n)) continue; try { fs.unlinkSync(path.join(dir, f.n)); } catch (e) { /* ignore */ } }
    } catch (e) { /* ignore */ }
  }
  _closeLog(job) {
    if (job.logStream) { try { job.logStream.end(); } catch (e) { /* ignore */ } job.logStream = null; }
  }
  _rollLogIfNeeded(job) {
    if (fmtDateDir() !== job.logDate) this._openLog(job);
  }
  /** 凭据打码：设备回显密码/私钥口令时（恶意服务端可故意回显），写日志前替换，防凭据落入日志文件 */
  _maskSecrets(job, text) {
    let out = String(text == null ? '' : text);
    const masks = job && job.pwMasks;
    // 短口令（<4 字符）不替换：会破坏 hostname、MAC 十六进制与普通单词（a/a 实验环境实测）
    out = maskExactSecrets(out, masks);
    // 关键字打码（与 DeployStore/WebShell 审计日志同源口径）：精确串只覆盖连接口令本身，
    // `enable <密码>`、配置行内的 community/password 值同样不该明文落监控日志
    return out.split('\n').map((l) => maskSecretLine(l).text).join('\n');
  }
  _logLine(job, text, preMasked) {
    // 已拆除任务不再写日志：teardown 已关流并移出 jobs，迟到路径（采集/备份 await 期间恰好停止）
    // 若放行会重开写流——句柄永不关闭泄漏，且已停任务仍写日志/发事件（对照 _fetchSysInfo/_probeOnce 均有守卫）
    if (!job.enabled || job.stopping) return;
    // 写入前自查跨天滚动：仅读取/仅探测任务没有命令轮次（_runCycle/_runBackupShared 才调
    // _rollLogIfNeeded），不自查会一直往昨天的日期目录里追加
    if (!job.logStream || fmtDateDir() !== job.logDate) this._openLog(job);
    if (!job.logStream) return;
    // 单文件超过大小上限即滚动新文件（防高输出设备占满磁盘）
    if (job.logStream.bytesWritten > MAX_LOG_BYTES) this._openLog(job, true);
    if (!job.logStream) return;
    try { job.logStream.write('[' + fmtTimestamp() + '] ' + (preMasked ? text : this._maskSecrets(job, text)) + '\n'); } catch (e) { /* ignore */ }
  }
  _logCmd(job, cmd) {
    this._logLine(job, '>> ' + cmd);
  }

  /* ---------------- 命令循环 ---------------- */
  _bootstrap(job) {
    job.state = 'monitoring';
    // 会话就绪门槛：TCP/认证完成 ≠ 设备命令行就绪（banner/初始化期间下发的首条命令会被吞）。
    // 发送空行探测，收到设备提示符行后 _ready=true，命令才正式下发；超时兜底照常执行。
    job._ready = false;
    // Telnet 自动登录进行中不发空行探测：空行落在 Username:/Password: 提示上会引发提示重印，干扰登录应答
    if (job.sid && !(job.protocol === 'telnet' && job.password)) { try { this.shell.write(job.sid, '\r\n'); } catch (e) { /* ignore */ } }
    // 状态文本三态：监控中（有周期命令）/ 仅读取中 / 仅探测中（无命令无仅读取，只做在线探测）
    const modeText = job.readOnly ? '仅读取中：' : (job.commands.length ? '监控中：' : '仅探测中：');
    job.statusText = modeText + job.host + ':' + job.port + '（' + job.protocol.toUpperCase() + '）';
    this._openLog(job);
    this._logLine(job, '===== 开始后台监控 =====');
    this._logLine(job, '主机: ' + job.host + ':' + job.port + ' 协议: ' + job.protocol.toUpperCase() + ' 用户名: ' + job.username);
    if (job.readOnly) this._logLine(job, '模式: 仅读取（不执行命令，持续记录设备输出）');
    else if (!job.commands.length) this._logLine(job, '模式: 仅探测（不执行命令，只做在线状态探测）');
    this._emit(job);
    // 在线探测：连接建立后立即探测一次，并按间隔调度
    if (job.probe.enabled) {
      this._probeOnce(job);
      this._scheduleProbe(job);
    }
    if (job.readOnly && !(job.onConnect && job.onConnect.length)) {
      // 仅读取且无连接时命令：不执行周期循环，只保持连接并记录输出；自动备份仍按间隔抓取（备份命令为只读操作）
      if (job.backup.enabled) {
        job.gen++;
        const gen = job.gen;
        clearTimeout(job.backupTimer);
        job.backupTimer = setTimeout(() => this._runBackup(job, gen), Math.max(job.initDelayMs, 1000) + 1500 + phaseOf(job.key, START_JITTER_MS));
      }
      return;
    }
    job.gen++;
    const gen = job.gen;
    clearTimeout(job.loopTimer);
    if (job.onConnect && job.onConnect.length) {
      // 连接时执行命令：每次连接建立成功仅执行一次，先于周期循环（仅读取/仅探测模式同样执行，用于会话初始化）
      this._logLine(job, '连接时执行命令（每次连接成功仅执行一次）: ' + job.onConnect.join('；'));
      job.loopTimer = setTimeout(() => {
        this._runOnConnect(job, gen);
        if (job.readOnly || !job.commands.length) return; // 仅读取/仅探测模式：不进入周期循环
        if (!job.enabled || job.stopping || gen !== job.gen) return;
        job.loopTimer = setTimeout(() => { Promise.resolve(this._runCycle(job, gen)).catch(() => { /* 周期循环异常不中断监控 */ }); }, job.initDelayMs + 800);
      }, job.initDelayMs);
    } else if (job.commands.length) {
      job.loopTimer = setTimeout(() => { Promise.resolve(this._runCycle(job, gen)).catch(() => { /* 周期循环异常不中断监控 */ }); }, job.initDelayMs);
    }
    // 无命令且无连接时命令（仅探测模式）：不调度周期循环
    // 配置自动备份：先于命令循环执行一次，之后按备份间隔调度（用当前 gen，避免快照过期）
    if (job.backup.enabled) {
      clearTimeout(job.backupTimer);
      job.backupTimer = setTimeout(() => this._runBackup(job, gen), Math.max(job.initDelayMs, 1000) + 1500 + phaseOf(job.key, START_JITTER_MS));
    }
    // SNMP 自动识别：每次会话建立后执行一次（延迟 2s 等设备就绪），结果经 sysinfo 事件回填
    if (job.sysinfo && job.sysinfo.enabled) {
      clearTimeout(job._sysInfoTimer);
      job._sysInfoTimer = setTimeout(() => { job._sysInfoTimer = null; this._fetchSysInfo(job, gen); }, 2000);
    }
    // SSH 指标采集：会话建立后启动定时轮询（复用监控会话执行指标命令）
    if (job.metrics && job.metrics.enabled && !job.readOnly) {
      this._startMetrics(job);
    }
  }

  /** SNMP v2c 识别：GET sysDescr/sysObjectID，启发式提取软件版本后广播 sysinfo 事件 */
  _fetchSysInfo(job, gen) {
    if (!job.enabled || job.stopping || gen !== job.gen || !job.sysinfo || !job.sysinfo.enabled) return;
    snmpGet(job.host, snmpTargetOf(job), [OID_SYSDESCR, OID_SYSOBJECT], 3000, job.sysinfo.snmpPort || 161).then((r) => {
      if (!job.enabled || job.stopping || gen !== job.gen || !r.ok) return;
      const map = {};
      for (const vb of (r.varbinds || [])) if (vb.oid) map[vb.oid] = vb.value;
      const descr = String(map[OID_SYSDESCR] || '');
      const objectId = String(map[OID_SYSOBJECT] || '');
      if (!descr && !objectId) return;
      this._logLine(job, 'SNMP 识别：' + (descr || objectId).slice(0, 160));
      this.emit('sysinfo', {
        key: job.key, deviceId: job.deviceId, name: job.name, host: job.host,
        descr: descr.slice(0, 300), objectId, version: extractVersion(descr)
      });
    }).catch(() => { /* 识别失败静默：不影响监控 */ });
  }

  /* ---------------- SSH 指标采集（复用监控会话执行 df/free/loadavg，超阈值告警） ---------------- */
  _startMetrics(job) {
    clearTimeout(job.metricTimer);
    job.metricTimer = setTimeout(() => { Promise.resolve(this._runMetrics(job)).catch(() => { /* 指标采集异常不中断监控 */ }); }, Math.max(job.initDelayMs, 1000) + 2000 + phaseOf(job.key, START_JITTER_MS));
  }
  async _runMetrics(job) {
    if (!job.enabled || job.stopping || !job.metrics || !job.metrics.enabled || job.readOnly) return;
    const gen = job.gen;
    // 会话在线且命令循环/备份空闲时采集；忙则跳过本轮（下个间隔再试），不与备份/命令循环抢会话
    if (job.state === 'monitoring' && job.sid && !job._cycleActive && !job.backupRunning && !job._metricBusy) {
      job._metricBusy = true;
      try { await this._collectMetrics(job, gen); } catch (e) { /* 采集失败静默：下轮再试 */ }
      job._metricBusy = false;
    }
    if (!job.enabled || job.stopping || gen !== job.gen) return;
    clearTimeout(job.metricTimer);
    job.metricTimer = setTimeout(() => { Promise.resolve(this._runMetrics(job)).catch(() => { /* 指标采集异常不中断监控 */ }); }, (job.metrics.intervalSec || 300) * 1000);
  }
  /** 逐条执行指标命令（捕获窗口复用备份通道：与备份/命令循环已互斥，cleanBackupLines 过滤命令回显），
   *  按命令内容匹配解析器（df → 磁盘，free → 内存，loadavg/uptime → 负载），样本入历史并评估阈值。 */
  async _collectMetrics(job, gen) {
    const m = job.metrics || {};
    const cmds = (m.commands || []).slice();
    if (!cmds.length || !job.sid) return;
    this._rollLogIfNeeded(job);
    const disks = [];
    let mem = null, swap = null, load = null;
    // 占用命令循环互斥位：指标命令与周期命令/备份共享同一会话，交叉写入会互相污染捕获窗口
    job._cycleActive = true;
    try {
      for (const cmd of cmds) {
        if (!job.enabled || job.stopping || gen !== job.gen || !job.sid) return;
        await this._drainForBackup(job, gen, 2000); // 排空上一条命令的输出尾部，防混入指标解析
        this._logCmd(job, cmd + '（指标采集）');
        job._backupCap = { commands: cmds.concat(job.commands || [], job.onConnect || []), lines: [], chars: 0, truncated: false, startedAt: Date.now() };
        const eol = job.protocol === 'telnet' ? '\r\n' : '\n';
        try { this.shell.write(job.sid, cmd + eol); } catch (e) { job._backupCap = null; return; }
        await sleep(1200);      // 命令输出等待（磁盘/内存类命令输出快，固定短窗口）
        await sleep(300);       // 尾部缓冲
        const cap = job._backupCap;
        job._backupCap = null;
        if (!cap) return;
        const text = cleanBackupLines(cap.lines, cap.commands).join('\n');
        if (/\bdf\b/.test(cmd)) { for (const d of parseLinuxDf(text)) disks.push(d); }
        else if (/\bfree\b/.test(cmd)) { const r = parseLinuxFree(text); if (r.mem != null) mem = r.mem; if (r.swap != null) swap = r.swap; }
        else if (/loadavg|uptime/.test(cmd)) { const r = parseLinuxLoadavg(text); if (r.l1 != null) load = r; }
      }
    } finally {
      job._cycleActive = false; // 中途退出（会话断开/停止）也必须释放，避免命令循环/备份永久等待
    }
    if (!job.enabled || job.stopping || gen !== job.gen) return; // 命令序列期间任务拆除：迟到样本丢弃
    if (!disks.length && mem == null && load == null) return;
    const sample = { ts: Date.now(), disks: disks.slice(0, 32), mem, swap, load: load || null };
    job.metricHist.push(sample);
    if (job.metricHist.length > IF_HIST_MAX) job.metricHist.shift();
    const lv = metricLevels(sample, m);
    const prev = job.metricAlert || { disk: null, mem: null };
    const changed = lv.disk !== prev.disk || lv.mem !== prev.mem;
    job.metricAlert = { disk: lv.disk, mem: lv.mem };
    this._logLine(job, '指标采集：' + [
      disks.length ? '磁盘 ' + sample.disks.map(d => d.mount + ' ' + d.pct + '%').join('，') : '',
      mem != null ? '内存 ' + mem + '%' : '',
      load ? '负载 ' + load.l1 + '/' + load.l5 + '/' + load.l15 : ''
    ].filter(Boolean).join('，'));
    this.emit('metric', { key: job.key, deviceId: job.deviceId, name: job.name, host: job.host, ts: sample.ts, sample, levels: { disk: lv.disk, mem: lv.mem } });
    if (changed) {
      const parts = [];
      if (lv.disk !== prev.disk) parts.push('磁盘' + (lv.disk ? '超阈值（' + lv.disk + '）：' + lv.detail : '告警解除'));
      if (lv.mem !== prev.mem) parts.push('内存' + (lv.mem ? '超阈值（' + lv.mem + '）：' + sample.mem + '%' : '告警解除'));
      this._logLine(job, '【指标' + ((lv.disk || lv.mem) ? '告警】' : '解除】') + parts.join('；'));
      this.emit('metric-alert', { key: job.key, deviceId: job.deviceId, name: job.name, host: job.host, ts: sample.ts, alerting: !!(lv.disk || lv.mem), disk: lv.disk, mem: lv.mem, detail: parts.join('；') });
    }
  }

  /** SSH 指标采样历史（监控中心「性能」页按需拉取） */
  metricHistory(key) {
    const job = this.jobs.get(String(key || '').trim());
    if (!job) return { ok: false, error: '任务不存在或已停止' };
    return { ok: true, hist: job.metricHist, intervalSec: job.metrics ? job.metrics.intervalSec : 300, metrics: !!(job.metrics && job.metrics.enabled) };
  }

  /* ---------------- HTTP 健康探测 / SSL 证书到期（本机直连目标 URL，独立于 SSH 会话） ---------------- */
  _httpProbeOnce(job) {
    if (!job.enabled || job.stopping || !job.httpProbe || !job.httpProbe.enabled) return;
    const gen = job.gen;
    const done = () => {
      if (!job.enabled || job.stopping || gen !== job.gen) return;
      clearTimeout(job.httpTimer);
      job.httpTimer = setTimeout(() => this._httpProbeOnce(job), (job.httpProbe.intervalSec || 300) * 1000);
    };
    httpCheck(job.httpProbe, (res) => {
      if (!job.enabled || job.stopping || gen !== job.gen) return;
      const sample = { ts: Date.now(), ok: !!res.ok, status: res.status == null ? null : res.status, latency: res.latencyMs == null ? null : res.latencyMs, certDays: res.certDays == null ? null : res.certDays, error: res.ok ? null : (res.error || '失败') };
      job.httpHist.push(sample);
      if (job.httpHist.length > IF_HIST_MAX) job.httpHist.shift();
      const changed = job.httpOk !== sample.ok;
      job.httpOk = sample.ok;
      this._logLine(job, 'HTTP 探测：' + job.httpProbe.url + ' → ' + (sample.ok
        ? 'HTTP ' + sample.status + '（' + sample.latency + 'ms）' + (sample.certDays != null ? '，证书剩余 ' + sample.certDays + ' 天' : '')
        : '失败：' + (sample.error || '未知')));
      this.emit('http', { key: job.key, deviceId: job.deviceId, name: job.name, host: job.host, url: job.httpProbe.url, ts: sample.ts, ok: sample.ok, status: sample.status, latency: sample.latency, certDays: sample.certDays, error: sample.error });
      // 证书到期阈值（变化沿：首次低于阈值或续期恢复时各产生一次事件）
      const alerted = sample.certDays != null && sample.certDays <= job.httpProbe.alertDays;
      if (alerted !== job.certAlerted) {
        job.certAlerted = alerted;
        this._logLine(job, alerted
          ? '【证书告警】' + job.httpProbe.url + ' 证书剩余 ' + sample.certDays + ' 天（阈值 ' + job.httpProbe.alertDays + ' 天），到期时间 ' + (res.certExpire || '未知')
          : '【证书恢复】' + job.httpProbe.url + ' 证书剩余 ' + sample.certDays + ' 天，已高于告警阈值');
        this.emit('cert-alert', { key: job.key, deviceId: job.deviceId, name: job.name, host: job.host, url: job.httpProbe.url, alerting: alerted, days: sample.certDays, expire: res.certExpire || '', threshold: job.httpProbe.alertDays });
      }
      done();
    });
  }

  /** HTTP 探测 / 证书到期历史（监控中心「性能」页按需拉取） */
  httpHistory(key) {
    const job = this.jobs.get(String(key || '').trim());
    if (!job) return { ok: false, error: '任务不存在或已停止' };
    return { ok: true, hist: job.httpHist, intervalSec: job.httpProbe ? job.httpProbe.intervalSec : 300, enabled: !!(job.httpProbe && job.httpProbe.enabled), url: job.httpProbe ? job.httpProbe.url : '', alertDays: job.httpProbe ? job.httpProbe.alertDays : 14 };
  }

  /* ---------------- SNMP 轮询（接口流量 ifTable / 重启检测 sysUpTime / CPU·内存，独立于连接的 UDP 采集） ---------------- */
  _startSnmpPoll(job) {
    clearTimeout(job.snmpTimer);
    // 首轮带相位错峰：批量启动时各设备的 walk 不同刻开始（见 START_JITTER_MS 注释）
    job.snmpTimer = setTimeout(() => { Promise.resolve(this._pollSnmp(job)).catch(() => { /* SNMP 轮询异常不中断监控 */ }); }, 3000 + phaseOf(job.key, START_JITTER_MS));
  }

  async _pollSnmp(job) {
    if (!job.enabled || job.stopping || !job.sysinfo) return;
    const wantIf = !!job.sysinfo.ifTable;
    const perf = job.sysinfo.perf || {};
    const wantPerf = !!job.sysinfo.sysUpTime || !!perf.enabled || !!(perf.env && perf.env.enabled);
    job._snmpPollFailed = false; // _collectIfTable 首列 walk 失败时置位（设备不可达的明确信号）
    if (wantIf || wantPerf) {
      if (!job._snmpBusy) {
        job._snmpBusy = true;
        try {
          if (wantIf) await this._collectIfTable(job);
          if (wantPerf) await this._collectPerf(job);
        } catch (e) {
          if (process.env.NETTOPO_SMOKE) console.error('[snmp-poll] 采集异常', job.host, String((e && e.message) || e)); // 真机排障观测点
        }
        job._snmpBusy = false;
      }
    } else {
      return; // 未开启任何 SNMP 轮询项：停止调度
    }
    if (!job.enabled || job.stopping) return;
    clearTimeout(job.snmpTimer);
    // 连续失败指数退避（首次失败 1×，之后 2×→4×→8× 封顶，成功即清零）：设备不可达时
    // 每轮 ifTable 是 7 列 × 3 秒超时的白等；设备恢复后第一轮成功即回到正常间隔
    const baseMs = (job.sysinfo.intervalSec || 60) * 1000;
    if (job._snmpPollFailed) {
      job._snmpFails = Math.min(8, (job._snmpFails || 0) + 1);
      job.snmpTimer = setTimeout(() => { Promise.resolve(this._pollSnmp(job)).catch(() => { /* SNMP 轮询异常不中断监控 */ }); }, baseMs * backoffFactor(job._snmpFails));
    } else {
      job._snmpFails = 0;
      job.snmpTimer = setTimeout(() => { Promise.resolve(this._pollSnmp(job)).catch(() => { /* SNMP 轮询异常不中断监控 */ }); }, baseMs);
    }
  }

  async _collectIfTable(job) {
    const host = job.host, target = snmpTargetOf(job);
    const port = job.sysinfo.snmpPort || 161;
    // 1. 接口名表（ifDescr walk 拿到全部 ifIndex）
    const descr = await snmpWalk(OID_IF_DESCR, host, target, 3000, port);
    if (!descr.ok || !descr.varbinds.length) {
      job._snmpPollFailed = true; // 轮询失败信号：_pollSnmp 据此做指数退避
      if (process.env.NETTOPO_SMOKE) console.error('[snmp-if] ifDescr walk 失败', host, descr.error || ('0 行 · target=' + (target && target.user ? 'v3:' + target.user : 'v2c')));
      return;
    }
    const ifs = new Map(); // ifIndex -> {i, n, oper, speed, inC, outC}
    for (const vb of descr.varbinds) {
      const idx = vb.oid.slice(OID_IF_DESCR.length + 1);
      if (!/^\d+$/.test(idx)) continue;
      // ifDescr 为设备返回的 OCTET STRING（设备可控）：剔控制字符，防内嵌换行污染事件时间线与 AI 日报
      ifs.set(idx, { i: parseInt(idx, 10), n: String(vb.value == null ? '' : vb.value).replace(/[\u0000-\u001f\u007f]/g, ' ').slice(0, 64) });
    }
    if (!ifs.size) return;
    // 2. 状态 / 速率 / 计数器（各列独立 walk，ifIndex 不在_descr 表的行忽略）
    const merge = async (root, fn) => {
      const w = await snmpWalk(root, host, target, 3000, port);
      if (!w.ok) return;
      for (const vb of w.varbinds) {
        const idx = vb.oid.slice(root.length + 1);
        const o = ifs.get(idx);
        if (o) fn(o, vb.value);
      }
    };
    // decodeValue 对 INTEGER 一律回字符串（真机实测：华为/思科 ifOper 均为 "1"/"2"）：
    // 数值化后再判定，否则恒落 other，接口状态在所有设备上都显示「其他」
    await merge(OID_IF_OPER, (o, v) => { const n = Number(v); o.oper = n === 1 ? 'up' : (n === 2 ? 'down' : 'other'); });
    await merge(OID_IF_HIGHSPEED, (o, v) => { o.high = Number(v) || 0; }); // Mbps，先取以备哨兵换算
    await merge(OID_IF_SPEED, (o, v) => { o.speed = Number(v) || 0; });
    // 标称速率换算：ifSpeed 为 0 或哨兵 4294967295 时改用 ifHighSpeed×1e6。
    // 注意 lo 之类接口可能只报 ifSpeed=10M 而 ifHighSpeed=0，故只在「不可用」时替换，不做无条件覆盖
    for (const o of ifs.values()) {
      // 哨兵判等、不可用判 >=：换算后的 10Gbps 是 1e10，比哨兵还大，不能再用「>= 哨兵」当不可用
      const unusable = !(o.speed > 0) || o.speed >= IF_SPEED_SENTINEL;
      if (unusable) o.speed = o.high > 0 ? o.high * 1e6 : 0; // 两个都取不到：宁可不显示，也不把哨兵当 4.29G
    }
    // 64 位计数器优先（ifHCIn/OutOctets），设备不支持（走完无数据）时回退 32 位
    let inCol = await snmpWalk(OID_IF_HCIN, host, target, 3000, port);
    let inRoot = OID_IF_HCIN;
    if (!inCol.ok || !inCol.varbinds.length) { inCol = await snmpWalk(OID_IF_IN32, host, target, 3000, port); inRoot = OID_IF_IN32; }
    if (inCol.ok) for (const vb of inCol.varbinds) { const o = ifs.get(vb.oid.slice(inRoot.length + 1)); if (o) o.inC = Number(vb.value); }
    let outCol = await snmpWalk(OID_IF_HCOUT, host, target, 3000, port);
    let outRoot = OID_IF_HCOUT;
    if (!outCol.ok || !outCol.varbinds.length) { outCol = await snmpWalk(OID_IF_OUT32, host, target, 3000, port); outRoot = OID_IF_OUT32; }
    if (outCol.ok) for (const vb of outCol.varbinds) { const o = ifs.get(vb.oid.slice(outRoot.length + 1)); if (o) o.outC = Number(vb.value); }
    // 错包计数器（可选，依赖「接口流量」开关）：两列独立 walk，缺列的接口错包速率为 null（不告警）
    if (job.sysinfo.ifErrors) {
      await merge(OID_IF_INERR, (o, v) => { o.eInC = Number(v); });
      await merge(OID_IF_OUTERR, (o, v) => { o.eOutC = Number(v); });
    }
    // 多列 walk 期间任务可能已被拆除：迟到样本不入历史、不写日志、不发事件（句柄/状态一致性）
    if (!job.enabled || job.stopping) return;

    // 3. 组装采样并计算速率（与上次计数器差值）
    const now = Date.now();
    const sample = { ts: now, ifs: [] };
    for (const o of ifs.values()) {
      if (!o.n) continue; // 无接口名的行（如内部索引）不进采样
      const s = { i: o.i, n: o.n, oper: o.oper || 'other', speed: o.speed || 0, in: null, out: null };
      if (job.ifPrev) {
        const p = job.ifPrev.map.get(o.i);
        if (p) {
          const dt = (now - job.ifPrev.ts) / 1000;
          s.in = rateBps(o.inC, p.inC, dt);
          s.out = rateBps(o.outC, p.outC, dt);
          if (job.sysinfo.ifErrors) { s.eIn = errRatePps(o.eInC, p.eInC, dt); s.eOut = errRatePps(o.eOutC, p.eOutC, dt); }
        }
      }
      sample.ifs.push(s);
    }
    sample.ifs.sort((a, b) => a.i - b.i);
    job.ifPrev = {
      ts: now,
      map: new Map([...ifs.values()].filter(o => o.inC != null || o.outC != null || o.eInC != null || o.eOutC != null).map(o => [o.i, { inC: o.inC, outC: o.outC, eInC: o.eInC, eOutC: o.eOutC }]))
    };
    job.ifHist.push(sample);
    if (job.ifHist.length > IF_HIST_MAX) job.ifHist.shift();
    // 4. 接口状态变化事件（up/down 跳变；首次采样只记录基线不报事件）
    const changes = [];
    for (const s of sample.ifs) {
      if (s.oper !== 'up' && s.oper !== 'down') continue;
      const po = job.ifOperPrev[s.i];
      if (po && po !== s.oper) changes.push({ name: s.n, from: po, to: s.oper });
      job.ifOperPrev[s.i] = s.oper;
    }
    this._logLine(job, 'SNMP 接口采集：' + sample.ifs.length + ' 个接口' + (changes.length ? '，状态变化 ' + changes.length + ' 个' : ''));
    this.emit('iftraffic', {
      key: job.key, deviceId: job.deviceId, name: job.name, host: job.host,
      ts: sample.ts, ifs: sample.ifs.slice(0, 512)
    });
    if (changes.length) {
      this.emit('ifstatus', { key: job.key, deviceId: job.deviceId, name: job.name, host: job.host, changes });
    }
    // 5. 错包阈值告警（变化沿）：超阈值接口集合 空↔非空 翻转时告警/解除；集合内容变化但状态未
    //    翻转不重复报（新增劣化接口在恢复后的下一轮告警里可见）。首采样无速率（null）不判。
    if (job.sysinfo.ifErrors) {
      const over = ifErrOver(sample.ifs, job.sysinfo.ifErrRate);
      const alerting = over.length > 0;
      if (alerting !== job.ifErrAlert) {
        job.ifErrAlert = alerting;
        const detail = alerting
          ? '接口错包超阈值（≥' + job.sysinfo.ifErrRate + ' 个/秒）：' + over.map(x => x.n + '（入 ' + x.eIn + ' / 出 ' + x.eOut + ' 个/秒）').join('、')
          : '接口错包告警解除';
        this._logLine(job, '【错包' + (alerting ? '告警】' : '解除】') + detail);
        this.emit('if-error', { key: job.key, deviceId: job.deviceId, name: job.name, host: job.host, ts: sample.ts, alerting, threshold: job.sysinfo.ifErrRate, ifs: over.slice(0, 16), detail });
      }
    }
  }

  /** 接口流量历史（渲染层监控中心按需拉取）：{ok, hist, intervalSec} 或 {ok:false} */
  ifHistory(key) {
    const job = this.jobs.get(String(key || '').trim());
    if (!job) return { ok: false, error: '任务不存在或已停止' };
    return { ok: true, hist: job.ifHist, intervalSec: job.sysinfo.intervalSec, ifTable: !!job.sysinfo.ifTable };
  }

  /** CPU/内存/sysUpTime 采样历史（监控中心「性能」页按需拉取） */
  perfHistory(key) {
    const job = this.jobs.get(String(key || '').trim());
    if (!job) return { ok: false, error: '任务不存在或已停止' };
    return {
      ok: true, hist: job.perfHist, intervalSec: job.sysinfo.intervalSec,
      perf: !!(job.sysinfo.perf && job.sysinfo.perf.enabled), sysUpTime: !!job.sysinfo.sysUpTime
    };
  }

  /** SNMP 性能采集：sysUpTime（重启检测：数值骤减 5 分钟以上判为重启）+ CPU/内存（可配置 OID）
   *  + 环境传感器（温度/风扇/功率：standard 走 ENTITY-SENSOR-MIB 全表，custom GET 单个温度 OID） */
  async _collectPerf(job) {
    const host = job.host, target = snmpTargetOf(job), port = job.sysinfo.snmpPort || 161;
    const perf = job.sysinfo.perf || {};
    const now = Date.now();
    const sample = { ts: now, up: null, cpu: null, mem: null, temp: null, fanMin: null, fanCount: 0, watts: null };
    // 纯性能任务（未开接口流量）同样需要「全部查询失败 → 置退避信号」：否则设备关机后
    // 每轮照发多个 3 秒超时的 UDP GET，永远进不了 _pollSnmp 的指数退避（与 ifTable 路径口径一致）
    let pq = 0, pqOk = 0;
    const pGet = async (...a) => { pq++; const r = await snmpGetValue(...a); if (r && r.ok) pqOk++; return r; };
    const pWalk = async (...a) => { pq++; const r = await snmpWalk(...a); if (r && r.ok) pqOk++; return r; };
    // sysUpTime（TimeTicks，1/100 秒）：骤减超过 5 分钟刻度视为设备重启（容忍采样抖动）
    if (job.sysinfo.sysUpTime) {
      const r = await pGet(host, target, OID_SYSUPTIME, 3000, port);
      if (!job.enabled || job.stopping) return; // GET 期间任务拆除：迟到结果丢弃
      if (r.ok && Number.isFinite(Number(r.value))) {
        const up = Number(r.value);
        sample.up = up;
        const prev = job.upPrev;
        if (prev != null && up < prev - 5 * 60 * 100) {
          this._logLine(job, '【重启】sysUpTime 骤降：' + fmtUptimeTicks(prev) + ' → ' + fmtUptimeTicks(up) + '，设备可能已重启');
          this.emit('reboot', { key: job.key, deviceId: job.deviceId, name: job.name, host: job.host, prev, cur: up });
        }
        job.upPrev = up;
      }
    }
    // 换算语义就地兜底推导：perf 可能未经 _validate（如直接构造的 job/旧配置），
    // 缺 mode 时按「有 freeOid 即 usedfree，否则 percent」——与旧版本行为逐字一致
    const cpuMode = perf.cpuMode === 'idle100' ? 'idle100' : 'direct';
    const memMode = MEM_MODES.indexOf(perf.memMode) >= 0 ? perf.memMode : (perf.memFreeOid ? 'usedfree' : 'percent');
    // CPU 利用率（%）：换算语义见 cpuPctOf（direct / idle100）
    if (perf.enabled && perf.cpuOid) {
      const r = await pGet(host, target, perf.cpuOid, 3000, port);
      if (r.ok) sample.cpu = cpuPctOf(cpuMode, r.value);
    }
    // 内存占用：换算语义见 memPctOf（percent / usedfree / totalavail）
    if (perf.enabled && perf.memUsedOid) {
      const ru = await pGet(host, target, perf.memUsedOid, 3000, port);
      if (ru.ok) {
        if (memMode === 'percent') {
          sample.mem = memPctOf('percent', ru.value);
        } else if (perf.memFreeOid) {
          const rf = await pGet(host, target, perf.memFreeOid, 3000, port);
          sample.mem = memPctOf(memMode, ru.value, rf.ok ? rf.value : NaN);
        }
      }
    }
    // 环境传感器（温度/风扇/功率）：阈值告警用最高温度与最低风扇转速；功率取瓦数传感器的合计（仅展示）
    let envSensors = null;
    if (perf.env && perf.env.enabled) {
      if (perf.env.mode === 'custom' && perf.env.tempOid) {
        const r = await pGet(host, target, perf.env.tempOid, 3000, port);
        if (r.ok) {
          const v = Number(r.value);
          if (Number.isFinite(v)) {
            sample.temp = Math.round(v * 10) / 10;
            envSensors = { temps: [{ i: 0, v: sample.temp }], fans: [], watts: [] };
          }
        }
      } else {
        const tw = await pWalk(OID_ENV_TYPE, host, target, 3000, port);
        const sw = await pWalk(OID_ENV_SCALE, host, target, 3000, port);
        const pw = await pWalk(OID_ENV_PREC, host, target, 3000, port);
        const vw = await pWalk(OID_ENV_VALUE, host, target, 3000, port);
        if (vw.ok && vw.varbinds.length) {
          envSensors = parseEnvSensors(tw, sw, pw, vw);
          if (envSensors.temps.length) sample.temp = Math.max.apply(null, envSensors.temps.map(s => s.v));
          if (envSensors.fans.length) { sample.fanMin = Math.min.apply(null, envSensors.fans.map(s => s.v)); sample.fanCount = envSensors.fans.length; }
          if (envSensors.watts.length) sample.watts = envSensors.watts.reduce((a, s) => a + s.v, 0);
        }
      }
    }
    if (pq && !pqOk) job._snmpPollFailed = true; // 本轮一个 SNMP 响应都没有：设备不可达，置退避信号
    if (sample.up == null && sample.cpu == null && sample.mem == null && sample.temp == null && sample.fanMin == null && sample.watts == null) return;
    if (!job.enabled || job.stopping) return; // CPU/内存 GET 期间任务拆除：迟到样本丢弃
    job.perfHist.push(sample);
    if (job.perfHist.length > IF_HIST_MAX) job.perfHist.shift();
    // 环境阈值告警（变化沿，与磁盘/内存指标告警同通道）：温度 warn/crit + 风扇低于下限
    const envLv = envLevels(envSensors, perf.env);
    const prevEnv = job.envAlert || { temp: null, fan: null };
    const envChanged = envLv.temp !== prevEnv.temp || envLv.fan !== prevEnv.fan;
    job.envAlert = { temp: envLv.temp, fan: envLv.fan };
    this._logLine(job, 'SNMP 性能采集：' + [
      sample.cpu != null ? 'CPU ' + sample.cpu + '%' : '',
      sample.mem != null ? '内存 ' + sample.mem + '%' : '',
      sample.temp != null ? '温度 ' + sample.temp + '℃' : '',
      sample.fanMin != null ? '风扇 ' + sample.fanMin + ' RPM×' + sample.fanCount : '',
      sample.watts != null ? '功率 ' + sample.watts + 'W' : '',
      sample.up != null ? '运行 ' + fmtUptimeTicks(sample.up) : ''
    ].filter(Boolean).join('，'));
    this.emit('perf', { key: job.key, deviceId: job.deviceId, name: job.name, host: job.host, ts: sample.ts, cpu: sample.cpu, mem: sample.mem, up: sample.up, temp: sample.temp, fanMin: sample.fanMin, fanCount: sample.fanCount, watts: sample.watts });
    if (envChanged) {
      const parts = [];
      if (envLv.temp !== prevEnv.temp) parts.push('温度' + (envLv.temp ? '超阈值（' + envLv.temp + '）：' + envLv.tempV + '℃' : '告警解除'));
      if (envLv.fan !== prevEnv.fan) parts.push('风扇' + (envLv.fan ? '低于下限（' + perf.env.fanMinRpm + ' RPM）：' + envLv.fanMinV + ' RPM' : '告警解除'));
      const detail = parts.join('；');
      this._logLine(job, '【环境' + ((envLv.temp || envLv.fan) ? '告警】' : '解除】') + detail);
      this.emit('metric-alert', { key: job.key, deviceId: job.deviceId, name: job.name, host: job.host, ts: sample.ts, alerting: !!(envLv.temp || envLv.fan), temp: envLv.temp, fan: envLv.fan, detail });
    }
  }

  /** 等待会话就绪（收到设备命令提示符行）。设备登录/初始化未完成时下发的命令会被吞；
   *  超时（READY_TIMEOUT_MS）后照常执行，不让监控/备份被长时间阻塞。
   *  另探测 lineBuf 残段：设备提示符常不带换行结尾（如首包 "…\r\n> " 截止于提示符），
   *  若只等完整行会白等满超时。 */
  async _waitReady(job, gen, timeoutMs) {
    if (job._ready) return true;
    const t0 = Date.now();
    while (job.enabled && !job.stopping && gen === job.gen && !job._ready && (Date.now() - t0) < timeoutMs) {
      if (job.lineBuf && PROMPT_RE.test(job.lineBuf.trim())) { job._ready = true; break; }
      await sleep(200);
    }
    return !!job._ready;
  }

  /** 备份开捕获窗口前排空上一条命令的输出：等输出静默（行缓冲 ≥400ms 无新增）且残段为提示符形态
   *  （提示符重现 = 上一条命令输出完毕），再把残段刷进监控日志并重置组包缓冲。
   *  命令循环只保证命令「已写完」即释放互斥位，慢设备的输出尾部可能仍在流动——不排空则
   *  上一轮监控输出的行/迟到的命令回显会混进备份文件（SSH 与 Telnet 共用此路径）。
   *  超时（2s）后照常执行不阻塞备份；届时迟到的命令回显由捕获过滤名单兜底剔除。 */
  async _drainForBackup(job, gen, timeoutMs) {
    const t0 = Date.now();
    let lastLen = -1, quietMs = 0;
    while (job.enabled && !job.stopping && gen === job.gen && (Date.now() - t0) < timeoutMs) {
      const len = job.lineBuf ? job.lineBuf.length : 0;
      quietMs = (len === lastLen) ? quietMs + 100 : 0;
      lastLen = len;
      if (quietMs >= 400 && PROMPT_RE.test(String(job.lineBuf || '').trim())) break;
      await sleep(100);
    }
    const rest = String(job.lineBuf || '').replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g, '');
    if (rest.trim()) this._logLine(job, rest); // 残段（通常是提示符）如实入监控日志，不凭空丢字
    job.lineBuf = '';
  }

  async _runCycle(job, gen) {
    if (!job.enabled || job.state !== 'monitoring' || gen !== job.gen || job.readOnly) return;
    // 配置备份捕获期间暂停命令循环（避免输出互相污染），1 秒后再试
    if (job._cycleActive) {
      clearTimeout(job.loopTimer);
      job.loopTimer = setTimeout(() => { Promise.resolve(this._runCycle(job, gen)).catch(() => { /* 周期循环异常不中断监控 */ }); }, 1000);
      return;
    }
    const cycleStart = Date.now();
    this._rollLogIfNeeded(job);
    this._logLine(job, '----- 命令轮次 ' + fmtTimestamp() + ' -----');
    // 每轮一个独立的告警评估窗口：本轮输出整体判定，跨轮才允许状态翻转。
    // 此前窗口按「每次检查后清空」消费，同一轮的提示符尾行分片会带着空文本再检一次，
    // 把刚成立的告警立刻判成「解除」（华为 S6700 实测：告警/解除每轮各一次，通知反复横跳）。
    job._alertPending = [];
    job._alertPendingChars = 0;
    job._cycleActive = true;
    try {
      await this._waitReady(job, gen, READY_TIMEOUT_MS); // 会话就绪后再下发首条命令（防被设备初始化期吞掉）
      const eol = job.protocol === 'telnet' ? '\r\n' : '\n';
      for (const cmd of job.commands) {
        if (!job.enabled || job.state !== 'monitoring' || gen !== job.gen) break;
        this._logCmd(job, cmd);
        try { this.shell.write(job.sid, cmd + eol); } catch (e) { /* ignore */ }
        if (job.cmdDelayMs > 0) await sleep(job.cmdDelayMs);
      }
    } finally {
      job._cycleActive = false; // 中途退出（会话断开/停止）也必须释放互斥位，避免永久卡死
    }
    if (!job.enabled || gen !== job.gen) return;
    this._checkAlerts(job).catch(() => { /* 告警检查失败不中断监控 */ });
    // 下一轮按「本轮开始时刻 + 间隔」调度：等命令全部执行完才计时会让实际周期持续
    // 正漂移（周期 = intervalSec + 每轮执行耗时），多命令大延迟任务采集间隔明显变长
    const nextDelay = Math.max(1000, job.intervalSec * 1000 - (Date.now() - cycleStart));
    job.loopTimer = setTimeout(() => { Promise.resolve(this._runCycle(job, job.gen)).catch(() => { /* 周期循环异常不中断监控 */ }); }, nextDelay);
  }

  /* ---------------- 连接时执行命令（每次连接成功仅执行一次，可多条依次执行） ---------------- */
  _runOnConnect(job, gen) {
    if (!job.enabled || job.stopping || gen !== job.gen || job.state !== 'monitoring' || !job.sid) return;
    const eol = job.protocol === 'telnet' ? '\r\n' : '\n';
    // 占用命令互斥位：连接时命令常用于 screen-length 0 disable 等初始化，与周期循环/指标采集/
    // 备份交叉下发会让首轮命令混入分页符或落错视图（对照 _runCycle/_runMetrics/_runBackup 均互斥）
    job._cycleActive = true;
    (async () => {
      try {
        await this._waitReady(job, gen, READY_TIMEOUT_MS); // 连接时命令同样等会话就绪
        for (const cmd of job.onConnect) {
          if (!job.enabled || job.stopping || gen !== job.gen || !job.sid) return;
          this._logCmd(job, cmd + '（连接时执行）');
          try { this.shell.write(job.sid, cmd + eol); } catch (e) { /* ignore */ }
          if (job.cmdDelayMs > 0) await sleep(job.cmdDelayMs);
        }
      } finally {
        job._cycleActive = false;
      }
    })().catch(() => { /* 连接时命令异常不中断监控（finally 已保证互斥位释放） */ });
  }

  /* ---------------- 底层事件路由 ---------------- */
  _onOutput(sid, data) {
    const key = this._bySid.get(sid);
    const job = key && this.jobs.get(key);
    // 不能因 logStream 降级为 null 就整体退出：就绪判定/告警匹配/备份捕获都在本函数里，
    // 日志 I/O 失败只该丢日志（_logLine 内部自愈重开），仅读取任务的输出处理不能跟着停摆
    if (!job) return;
    let text = stripAnsiOsc(String(data || '')).replace(RE_ANSI_CSI, '').replace(RE_ANSI_CHARSET, '');
    // 去掉独立的回车（CRLF / CR 均归一为换行）
    text = text.replace(RE_CRLF, '\n').replace(RE_CR, '\n');
    job.lineBuf += text;
    // 设备长时间不输出换行时强制断行，防行缓冲无界增长（主进程内存）
    if (job.lineBuf.length > MAX_LINEBUF_CHARS) {
      const cut = job.lineBuf.slice(0, MAX_LINEBUF_CHARS).replace(RE_CTRL, '');
      if (cut) this._logLine(job, cut);
      job.lineBuf = job.lineBuf.slice(MAX_LINEBUF_CHARS);
    }
    const parts = job.lineBuf.split('\n');
    job.lineBuf = parts.pop(); // 保留半行
    // 分页提示自动翻页（华为/H3C「  ---- More ----」/思科「--More--」）：未关分页的设备上，
    // 会话内备份与周期命令输出会被截断在第一屏（真机实测：云路由 running-config 首屏即断）。
    // 提示行不带换行、落在半行缓冲里——尾部恰为 More 标记时补一个空格继续（与 runOneShot/runDeploy
    // 同口径）。节流窗口内的标记不能丢：真机整屏输出可短至 ~50ms，节流直接跳过会让设备静默等键而死锁
    // （备份窗口随后关闭、内容拦腰截断）——安排一次性重试，窗口过后标记仍在则补发。
    const sendMoreSpace = () => {
      job._lastMoreAt = Date.now();
      try { this.shell.write(job.sid, ' '); } catch (e) { /* 会话已断 */ }
    };
    if (RE_MORE.test(job.lineBuf.trim())) {
      if (Date.now() - (job._lastMoreAt || 0) > 150) sendMoreSpace();
      else if (!job._moreRetry) {
        job._moreRetry = setTimeout(() => {
          job._moreRetry = null;
          if (job.enabled && !job.stopping && job.sid && RE_MORE.test(String(job.lineBuf || '').trim())) sendMoreSpace();
        }, 160);
      }
    }
    const captured = [];
    for (const ln of parts) {
      let t = ln.replace(RE_CTRL, '');
      if (t) {
        // 凭据打码先行：日志、告警缓冲、备份捕获共用该行文本，恶意设备回显密码不得落到任何一处
        t = this._maskSecrets(job, t);
        this._logLine(job, t, true);
        if (!job._ready && PROMPT_RE.test(t.trim())) job._ready = true; // 会话就绪：收到命令提示符行（banner 期拼接的底层报文不触发）
        // 告警缓冲：周期循环、连接时执行命令、仅读取模式的设备主动输出，全部纳入关键字告警匹配。
        // 字节上限 + 丢最旧：行数上限挡不住「行数少但单行极长」的组合，join 前内存必须有界
        if (job.alerts.length && job._alertPending) {
          job._alertPending.push(t);
          job._alertPendingChars += t.length + 1;
          while ((job._alertPending.length > 20000 || job._alertPendingChars > MAX_ALERT_PENDING_CHARS) && job._alertPending.length > 1) {
            job._alertPendingChars -= job._alertPending[0].length + 1;
            job._alertPending.shift();
          }
          // 仅读取模式没有「轮次」可供重置窗口：改用滚动窗口（最近 500 行），命中滚出后告警才会解除。
          // 周期轮询模式按轮重置窗口（见 _runCycle），不需要这里滚动。
          if (job.readOnly && job._alertPending.length > 500) {
            const removed = job._alertPending.splice(0, job._alertPending.length - 500);
            job._alertPendingChars = Math.max(0, job._alertPendingChars - removed.reduce((n, l) => n + l.length + 1, 0));
          }
        }
        // 备份捕获窗口内的行先入暂存（下面统一过滤命令回显）；字节封顶防撑爆内存。
        // 备份正文只做关键字打码：口令精确串替换会把配置里与口令同名的普通单词（如 admin）
        // 一并换成 ******，破坏入库的基线配置（diff/回滚都基于它）
        if (job._backupCap) captured.push(maskSecretLine(t).text);
      }
    }
    // 输出到达后去抖检查告警（避免高频输出逐行触发正则）。
    // **对所有带告警关键字的任务生效，不只"仅读取"模式**：周期循环的检查点在「命令下发结束」
    // 那一刻，而真机（华为 S6700 实测）输出要 1s 左右才回来——于是首轮永远检不到命中，
    // 命中要等下一个周期，intervalSec 设大（如备份类 3600s）时告警延迟可达一小时。
    if (job.alerts.length && job._alertPending && job._alertPending.length && !job._alertTimer && !job._alertChecking) {
      job._alertTimer = setTimeout(() => {
        job._alertTimer = null;
        if (job.enabled && !job.stopping) this._checkAlerts(job).catch(() => { /* 告警检查失败不中断监控 */ });
      }, 500);
    }
    // 备份捕获：过滤命令回显（多条命令集合，含「提示符+命令」整行）与提示符行
    if (job._backupCap && captured.length) {
      const cap = job._backupCap;
      for (const t of cleanBackupLines(captured, cap.commands)) {
        if (cap.chars + t.length + 1 > MAX_BACKUP_CAPTURE_CHARS) { cap.truncated = true; break; }
        cap.lines.push(t);
        cap.chars += t.length + 1;
      }
    }
  }

  _onStatus(sid, info) {
    const key = this._bySid.get(sid);
    const job = key && this.jobs.get(key);
    if (!job || !info) return;
    const state = info.state;
    if (state === 'connected') {
      // 握手真正成功：重连退避计数清零（失败路径走 _onEnd → _scheduleReconnect，退避才有意义）
      job.connFails = 0;
      this._bootstrap(job);
    } else if (state === 'fingerprint') {
      this._handleFingerprint(job, info);
    } else if (state === 'error') {
      job.statusText = info.text || job.statusText;
    } else if (state === 'info' && info.text) {
      this._logLine(job, info.text);
    }
  }

  _handleFingerprint(job, info) {
    // 事件携带的 host 优先：经跳板连接时目标与跳板各自独立确认，按归属主机放行/记录
    const host = String((info && info.host) || job.host);
    const fp = String(info.fp || '');
    const key = fpKeyOf(host, info && info.port); // 键含端口：同 IP 不同端口是不同设备
    const known = this.trusted.get(key);
    if (known) {
      if (known === fp) {
        this._logLine(job, '主机指纹一致，通过验证。');
      } else {
        job.statusText = '主机指纹变化，可能遭到中间人攻击，已拒绝连接';
        job.fatal = true;
        this._logLine(job, '警告：主机指纹变化（' + fp + '），可能为中间人攻击，已拒绝连接。');
        this._emit(job, 'error', job.statusText);
        this._teardown(job, false);
        return;
      }
    } else {
      this._logLine(job, '首次连接，已自动信任主机指纹 SHA256: ' + fp);
      this.trusted.set(key, fp);
      this._saveTrust();
      // 首连自动信任属安全敏感事件：通知主进程弹出系统通知（后续指纹变化仍会拒连）
      this.emit('trust', { key: job.key, deviceId: job.deviceId, name: job.name, host, fp });
    }
    // 第 4 参 port：只裁决该 host:port 的排队握手（与上面信任库键同粒度），不再全端口放行 monitor 归属的确认
    try { this.shell.trustFingerprint(host, true, 'monitor', (info && info.port) || job.port); } catch (e) { /* ignore */ }
  }

  _onEnd(sid, reason) {
    const key = this._bySid.get(sid);
    if (!key) return; // 已拆除/重启的旧会话，忽略
    this._bySid.delete(sid);
    const job = this.jobs.get(key);
    if (!job) return;
    job.sid = null;
    if (job.stopping || !job.enabled) {
      if (!job.stopping) this._emit(job, 'stopped', reason || '已停止');
      return;
    }
    this._closeLog(job);
    job._backupCap = null;
    job._cycleActive = false;
    const gen = job.gen;
    job.statusText = '连接断开：' + (reason || '连接已关闭') + '，准备重连';
    // 断开重连复用 _scheduleReconnect 的指数退避（1×→8× 封顶）：与连接失败重连同口径——设备
    // 反复闪断时固定间隔重试等于对设备持续握手轰炸。正常断开前连接曾成功、connFails 已在
    // _startConnect 连接成功时清零，退避从 1× 起步；连续断开逐级退避，重连成功即清零。
    // 指纹变化等致命错误（fatal）在 _handleFingerprint 里走 _teardown（置 stopping 并清定时器），此处无需重复判断
    this._scheduleReconnect(job, gen);
  }

  /* ---------------- 在线状态探测（TCP / ICMP） ---------------- */
  _scheduleProbe(job) {
    clearTimeout(job.probeTimer);
    job.probeTimer = setTimeout(() => this._probeOnce(job), job.probe.intervalSec * 1000);
  }
  _probeOnce(job) {
    if (!job.enabled || job.stopping || job.state !== 'monitoring' || job._probeBusy) return;
    job._probeBusy = true;
    const t0 = Date.now();
    const done = (ok) => {
      job._probeBusy = false;
      if (!job.enabled || job.stopping || job.state !== 'monitoring') return;
      const latency = Date.now() - t0;
      const changed = job.probeOk !== ok;
      job.probeOk = ok;
      job.probeLatency = latency;
      if (!ok) { if (!job.probeFailSince) job.probeFailSince = Date.now(); job.statusText = job.statusText.split('（')[0] + '（探测离线，自 ' + fmtTimestamp(new Date(job.probeFailSince)) + '）'; }
      else { job.probeFailSince = null; if (job.statusText.indexOf('探测离线') >= 0) job.statusText = (job.readOnly ? '仅读取中：' : (job.commands.length ? '监控中：' : '仅探测中：')) + job.host + ':' + job.port + '（' + job.protocol.toUpperCase() + '）'; }
      if (changed) {
        this._logLine(job, ok ? '探测恢复：' + job.host + ':' + job.port + '（' + latency + 'ms）' : '警告：探测失败，' + job.host + ':' + job.port + ' 可能离线');
        this._emit(job);
      }
      // 每次探测都上报（不只变化沿）：UptimeStore 在线率按周期采样分桶，只在变化沿发事件时
      // 稳定在线设备整周只落 1 桶、闪断一次的设备算出 50% 在线率；通知/时间线仍由
      // electron-main 的 lastProbeOk 边沿检测去重，渲染层状态更新幂等
      this.emit('probe', { key: job.key, deviceId: job.deviceId, name: job.name, host: job.host, ok, latencyMs: latency, failSince: job.probeFailSince });
      if (job.enabled && !job.stopping && job.state === 'monitoring') this._scheduleProbe(job);
    };
    if (job.probe.type === 'icmp') {
      const args = process.platform === 'win32' ? ['-n', '1', '-w', '2000', job.host] : ['-c', '1', '-W', '2', job.host];
      let child = null;
      try { child = spawn('ping', args, { windowsHide: true, stdio: ['ignore', 'pipe', 'ignore'] }); }
      catch (e) { done(false); return; }
      let out = '';
      let finished = false;
      const fin = (ok) => { if (!finished) { finished = true; try { child.kill(); } catch (e) {} done(ok); } };
      const t2 = setTimeout(() => fin(false), 4000);
      child.stdout.on('data', (d) => { out += d.toString(); if (/TTL=|ttl=|time=|time<|rtt/i.test(out)) fin(true); });
      child.on('error', () => fin(false));
      child.on('close', (code) => { clearTimeout(t2); fin(code === 0); });
      child.stdout.on('end', () => clearTimeout(t2));
      return;
    }
    // TCP 连接探测：默认探测管理端口（可被 probe.port 覆盖，如探测业务服务口）
    const sock = net.connect({ host: job.host, port: job.probe.port || job.port, timeout: 3000 });
    const fin = (ok) => { try { sock.destroy(); } catch (e) {} done(ok); };
    sock.once('connect', () => fin(true));
    sock.once('error', () => fin(false));
    sock.once('timeout', () => fin(false));
  }

  /* ---------------- 输出关键字告警（周期循环 / 连接时命令 / 仅读取输出均参与） ---------------- */
  /** 告警匹配经 RegexLab 工作线程执行：用户可配置正则 + 不可信设备输出，灾难性回溯在线程内
   *  超时处决并拉黑该模式，主进程事件循环永不阻塞。异步执行 + _alertChecking 防重入。 */
  async _checkAlerts(job) {
    if (!job.alerts.length || !Array.isArray(job._alertPending) || job._alertChecking) return;
    // 空窗口不评估：轮次开始/结束时的空调用若继续走判定，会把上一轮已成立的告警误判为「解除」
    if (!job._alertPending.length) return;
    job._alertChecking = true;
    try {
      // 不消费窗口：同一轮内的多次去抖检查都基于整轮已收到的文本判定，
      // 后续分片（提示符/空行）不会单独构成一次「不再命中」的评估。
      const lines = job._alertPending;
      // 字节预算内从尾部保留（新输出更值得关注）：join 结果 ≤ MAX_ALERT_TEXT_CHARS，先算后拼。
      // start 从 0 起步：预算内保留全部；仅当超出预算时才推进起点（丢最旧）——
      // 此前 start 初始为 lines.length，预算未超时会 slice 出空数组导致关键字告警永不触发（实测发现）
      let total = 0, start = 0;
      for (let i = lines.length - 1; i >= 0; i--) {
        total += lines[i].length + 1;
        if (total > MAX_ALERT_TEXT_CHARS) { start = i + 1; break; }
      }
      const kept = lines.slice(start);
      const text = kept.join('\n');
      // 本轮命中的全部关键字（按配置顺序）；告警解除需所有关键字同时不再命中
      const hit = [];
      let firstLineByPattern = [];
      const runGen = job.gen;
      if (text) {
        const items = job.alerts.map(a => ({ pattern: a.pattern, flags: 'i', op: 'test', text, lines: kept }));
        const results = await this.regexLab.run(items);
        // await 期间任务可能被停止/重启/删除（RegexLab 单次预算可达 5 秒）：
        // 迟到的结果不得再改 job.alerting，否则「已停止」的设备还会弹一条告警。
        if (!job.enabled || job.stopping || runGen !== job.gen) return;
        // 正则线程不可用/被拉黑时结果不可信：保持上一轮状态，绝不据此判定「告警解除」
        const unavailable = results.some(r => !r || r.blocked || (r.ok === false && r.error));
        if (unavailable) {
          if (!job._blockedAlertWarned && results.some(r => r && r.blocked)) {
            job._blockedAlertWarned = true;
            this._logLine(job, '警告：告警关键字执行超时已禁用（疑似灾难性回溯），请修改为无嵌套量词的线性模式');
          }
          this._logLine(job, '告警关键字本轮无法评估（正则执行线程异常/超时），保持上一轮告警状态');
          return;
        }
        results.forEach((r, i) => {
          if (!r) return;
          if (r.blocked && !job._blockedAlertWarned) {
            job._blockedAlertWarned = true;
            this._logLine(job, '警告：告警关键字「' + job.alerts[i].pattern + '」执行超时已禁用（疑似灾难性回溯），请修改为无嵌套量词的线性模式');
          }
          if (r.ok && r.hit) { hit.push(job.alerts[i]); firstLineByPattern[i] = r.line || ''; }
        });
      }
      const nowAlerting = hit.length > 0;
      const patternJoined = hit.map(h => h.pattern).join('、');
      // 状态翻转，或命中集合变化（多告警增/减）时更新状态与事件
      const changed = nowAlerting !== job.alerting || (nowAlerting && (!job.alertInfo || job.alertInfo.pattern !== patternJoined));
      if (changed) {
        // 匹配到的具体行内容（首个命中关键字的首个命中行，供事件时间线 / 系统通知展示）
        let matchedText = '';
        if (nowAlerting) {
          for (const h of hit) {
            const i = job.alerts.indexOf(h);
            if (firstLineByPattern[i]) { matchedText = firstLineByPattern[i]; break; }
          }
        }
        job.alerting = nowAlerting;
        job.alertInfo = nowAlerting ? { pattern: patternJoined, note: hit.map(h => h.note).join('、'), at: Date.now(), matchedText, patterns: hit.map(h => h.pattern) } : null;
        this._logLine(job, nowAlerting ? '【告警】输出匹配关键字「' + patternJoined + '」' + (matchedText ? '：' + matchedText : '') : '【告警解除】输出不再匹配任何告警关键字');
        this.emit('alert', { key: job.key, deviceId: job.deviceId, name: job.name, host: job.host, matched: nowAlerting, pattern: nowAlerting ? patternJoined : null, note: nowAlerting ? job.alertInfo.note : null, matchedText: nowAlerting ? matchedText : null, patterns: nowAlerting ? job.alertInfo.patterns : null });
        this._emit(job);
      }
    } finally {
      job._alertChecking = false;
    }
  }

  /* ---------------- 配置自动备份 ---------------- */
  _scheduleBackup(job) {
    if (!job.backup.enabled) return;
    clearTimeout(job.backupTimer);
    job.backupTimer = setTimeout(() => this._runBackup(job, job.gen), job.backup.intervalSec * 1000);
  }
  async _runBackup(job, gen) {
    if (!job.enabled || !job.backup.enabled || gen !== job.gen || !this.backupStore) {
      job._bkResult = { saved: false, skipped: false, error: '任务未在运行' };
      return job._bkResult;
    }
    if (job.stopping || job.fatal) {
      job._bkResult = { saved: false, skipped: false, error: '任务已停止' };
      return job._bkResult;
    }
    // 复用监控会话必须在线；独立连接模式可自建会话（监控断线重连时也能立即备份）
    if (job.backup.mode !== 'own' && job.state !== 'monitoring') {
      job._bkResult = { saved: false, skipped: false, error: '监控会话未在线（当前：' + (job.statusText || job.state) + '）' };
      return job._bkResult;
    }
    if (job.backupRunning || job._cycleActive) {
      // 与命令循环撞车：等待其结束再执行（至多 40 秒），不让本轮被甩掉
      const t0 = Date.now();
      while ((job.backupRunning || job._cycleActive) && !job.stopping && !job.fatal) {
        if (Date.now() - t0 > 40000) {
          job._bkResult = { saved: false, skipped: false, error: '备份/命令循环持续进行中，已放弃本轮' };
          return job._bkResult;
        }
        await sleep(200);
      }
      if (job.stopping || job.fatal || gen !== job.gen) {
        job._bkResult = { saved: false, skipped: false, error: '任务已停止' };
        return job._bkResult;
      }
    }
    job._bkResult = null;
    job.backupRunning = true;
    job._cycleActive = true; // 备份期间暂停命令循环（独立连接模式同样占用该互斥位）
    try {
      if (job.backup.mode === 'own') await this._runBackupOwn(job, gen);
      else await this._runBackupShared(job, gen);
    } catch (err) {
      this._finishBackup(job, gen, { ok: false, error: String((err && err.message) || err) });
    } finally {
      job.backupRunning = false;
      job._cycleActive = false;
      if (job.enabled && !job.stopping && gen === job.gen) this._scheduleBackup(job);
    }
    return job._bkResult || { saved: false, skipped: false, error: '未产生备份结果' };
  }

  /** 备份方式 A：复用监控会话执行备份命令（输出经 _backupCap 捕获） */
  async _runBackupShared(job, gen) {
    this._rollLogIfNeeded(job);
    this._logCmd(job, job.backup.commands.join('；') + '（配置备份）');
    await this._waitReady(job, gen, READY_TIMEOUT_MS); // 复用监控会话：等会话就绪再下发首条备份命令
    await this._drainForBackup(job, gen, 2000);        // 排空上一条监控命令的输出尾部，防混入备份
    // 过滤名单并入监控/连接时命令：排空超时的退化场景下，迟到的监控命令回显行同样不得混入备份
    job._backupCap = { commands: job.backup.commands.concat(job.commands || [], job.onConnect || []), lines: [], chars: 0, truncated: false, startedAt: Date.now() };
    const eol = job.protocol === 'telnet' ? '\r\n' : '\n';
    for (const cmd of job.backup.commands) {
      if (!job.enabled || job.stopping || gen !== job.gen || !job.sid) { job._backupCap = null; return; }
      try { this.shell.write(job.sid, cmd + eol); } catch (e) { job._backupCap = null; this._finishBackup(job, gen, { ok: false, error: '写入失败' }); return; }
      await sleep(job.backup.waitMs);
    }
    // 分页仍在进行（半行缓冲尾部是 More 标记，_onOutput 已自动补空格翻页）：逐屏延长等待，
    // 否则未关分页设备的多屏配置会被固定等待窗口拦腰截断（真机实测：云路由 running-config 约 8 屏）。
    // 上限放宽到 40 屏 × 500ms；到上限仍在分页则**不入库**——半份配置当完整基线会污染 diff 与回滚。
    for (let i = 0; i < 40 && RE_MORE.test(String(job.lineBuf || '').trim()); i++) {
      await sleep(500);
    }
    await sleep(300); // 尾部输出缓冲
    const cap = job._backupCap;
    job._backupCap = null;
    if (!job.enabled || job.stopping || gen !== job.gen || !cap) return;
    const stillPaging = RE_MORE.test(String(job.lineBuf || '').trim());
    if (stillPaging || cap.truncated) {
      this._finishBackup(job, gen, {
        ok: false,
        error: stillPaging ? '设备输出仍在分页（More），配置采集不完整，本次不入库（请在设备上关闭分页或调大等待）'
          : '备份输出超出 ' + Math.floor(MAX_BACKUP_CAPTURE_CHARS / 1024 / 1024) + 'MB 上限被截断，本次不入库'
      });
      return;
    }
    this._saveBackup(job, gen, cap.lines.join('\n'));
  }

  /** 备份方式 B：每次备份单独建立连接执行命令（不干扰监控会话，输出独立收集）。
   *  Promise 在【命令执行 + 备份保存完成】后才 resolve——runBackupNow 需在其后读到真实 _bkResult，
   *  否则会在连接刚建立时误读为「未产生新文件」（文件稍后才落盘）。 */
  _runBackupOwn(job, gen) {
    return new Promise((resolve) => {
      const r = this.shell.connect({
        protocol: job.protocol, host: job.host, port: job.port,
        username: job.username, password: job.password,
        privateKey: job.privateKey || '', keyPassphrase: job.keyPassphrase || '',
        jump: job.jump || null,
        cols: 120, rows: 40,
        autoLogin: job.protocol === 'telnet', // 与监控会话同口径：独立备份会话也要过 Telnet 登录提示
        unattended: true,                     // 无人值守：同上（强制改初始口令不代答）
        expectFp: job.expectFp || '',
        owner: 'monitor'
      });
      if (!r.ok) { this._finishBackup(job, gen, { ok: false, error: r.error || '备份连接失败' }); resolve(); return; }
      const sid = r.id;
      let settled = false;
      const settle = (res) => { if (settled) return; settled = true; resolve(res); };
      const fail = (err) => {
        // 连接超时/出错/指纹拒连时连接可能仍在建：主动关闭，防慢设备稍后连上时留下无人认领的会话
        try { this.shell.close(sid); } catch (e) { /* ignore */ }
        // 必须清掉连接超时定时器：失败路径此前不清，15s 后定时器必然再调一次 fail，
        // 于是同一轮失败被上报两次（弹两次通知），并把 backupLast.error 覆盖成与实际原因
        // 无关的「备份连接超时」，排障方向被带偏
        clearTimeout(connTimer);
        if (settled) return;
        settle();
        this._finishBackup(job, gen, { ok: false, error: err });
      };
      // 独立会话指纹处理（与监控会话相同的信任语义）
      const onStatus = (sid2, info) => {
        if (sid2 !== sid) return;
        if (info.state === 'connected') {
          clearTimeout(connTimer);
          this.shell.removeListener('status', onStatus);
          // 命令执行与保存全部完成后才 resolve（含 _bkResult 就绪）
          this._runBackupOwnCmds(job, gen, sid).then(settle, settle);
        } else if (info.state === 'fingerprint') {
          // 经跳板连接时跳板与目标各自独立确认：host 取指纹事件自带的目标（info.host），
          // 否则跳板先到时其指纹会被记到目标主机名下，后续连接全部「指纹变化」误拒
          const host = String((info && info.host) || job.host);
          const fp = String(info.fp || '');
          const key = fpKeyOf(host, info && info.port); // 与监控会话同一份信任库、同一套键口径
          const known = this.trusted.get(key);
          // 指纹拒连路径须先摘除 status 监听：shell 是共享 EventEmitter，直接 return 会让
          // 持有 job/sid 闭包的监听器残留累积（每次拒连泄漏一个）
          if (known && known !== fp) { this.shell.removeListener('status', onStatus); fail('备份连接：主机指纹变化，已拒绝连接'); return; }
          if (!known) {
            this.trusted.set(key, fp);
            this._saveTrust();
            this.emit('trust', { key: job.key, deviceId: job.deviceId, name: job.name, host, fp });
          }
          try { this.shell.trustFingerprint(host, true, 'monitor', (info && info.port) || job.port); } catch (e) { /* ignore */ } // 按 host:port 精确放行（与监控会话同口径）
        } else if (info.state === 'error') {
          this.shell.removeListener('status', onStatus);
          fail(info.text || '备份连接失败');
        }
      };
      this.shell.on('status', onStatus);
      // 连接超时保护（15s 未连上即失败）
      const connTimer = setTimeout(() => { this.shell.removeListener('status', onStatus); fail('备份连接超时'); }, 15000);
    });
  }

  /** 独立备份会话：写命令序列并收集输出（不进监控日志）。
   *  输出按行缓冲组包（与 _onOutput 同口径）：Telnet 的回显/输出会被 TCP 分包与协商字节
   *  任意切碎，按事件直接拆行会把一条命令回显炸成多段残片漏进备份文件。
   *  只采集首条命令下发之后的输出：连接横幅、登录提示、用户名回显不属于配置内容。
   *  返回 Promise：命令执行 + 过滤 + 保存全部完成后 resolve。 */
  _runBackupOwnCmds(job, gen, sid) {
    return new Promise((resolveCmds) => {
      const lines = [];
      let lineBuf = '';
      let lineChars = 0; // 独立备份输出字节上限：恶意服务端灌输出时按字节丢后续行（与 8MB 单份上限对齐）
      let ownReady = false; // 独立新会话的就绪标志（与监控会话 _ready 互不干扰）
      // 备份会话中途断开检测：shell.write 对已断会话是静默 no-op，若无此检测，命令序列在设备
      // 掉线后继续空转并把截断的输出当正常备份入库（对照复用会话路径的 !job.sid 存活检查）
      let dead = false;
      let lastMoreAt = 0;
      let moreRetry = null;
      // 分页自动翻页：独立会话不经过 _onOutput，若不在此处理 More，设备会停在首屏干等，
      // 备份被截断后仍当成功入库（这是回滚基线被污染的直接原因之一）。
      const pumpMore = () => {
        if (!ownReady || dead || !job.enabled || job.stopping || gen !== job.gen) return;
        if (!RE_MORE.test(String(lineBuf || '').trim())) return;
        const now = Date.now();
        if (now - lastMoreAt > 150) {
          lastMoreAt = now;
          try { this.shell.write(sid, ' '); } catch (e) { /* ignore */ }
        } else if (!moreRetry) {
          moreRetry = setTimeout(() => {
            moreRetry = null;
            if (RE_MORE.test(String(lineBuf || '').trim())) { lastMoreAt = Date.now(); try { this.shell.write(sid, ' '); } catch (e) { /* ignore */ } }
          }, 160);
        }
      };
      const onEnd = (sid2, reason) => {
        if (sid2 !== sid) return;
        dead = true;
        this._finishBackup(job, gen, { ok: false, error: '备份连接中断：' + (reason || '连接已关闭') });
      };
      const eol = job.protocol === 'telnet' ? '\r\n' : '\n';
      const onOut = (sid2, data) => {
        if (sid2 !== sid) return;
        let text = stripAnsiOsc(String(data || '')).replace(/\u001b\[[0-9;?]*[ -/]*[@-~]/g, '').replace(/\u001b[()][0-9A-B]/g, '').replace(/\r\n/g, '\n').replace(/\r/g, '\n');
        lineBuf += text;
        // 恶意服务端持续灌不含换行的输出时行缓冲无界增长（就绪等待窗最长 15s + 命令执行窗）：
        // 与 _onOutput 同口径按 256K 强制断行，断行段同样走凭据打码与字节上限
        if (lineBuf.length > MAX_LINEBUF_CHARS) {
          const cut = lineBuf.slice(0, MAX_LINEBUF_CHARS).replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g, '');
          if (cut && ownReady && lineChars + cut.length + 1 <= MAX_BACKUP_CAPTURE_CHARS) { lines.push(maskSecretLine(cut).text); lineChars += cut.length + 1; }
          lineBuf = lineBuf.slice(MAX_LINEBUF_CHARS);
        }
        const parts = lineBuf.split('\n');
        lineBuf = parts.pop(); // 半行留缓冲，等下个事件续拼成整行
        for (const ln of parts) {
          let t = ln.replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g, '');
          if (!ownReady && PROMPT_RE.test(t.trim())) ownReady = true; // 独立会话就绪判据
          if (t) t = maskSecretLine(t).text; // 只做关键字打码：口令精确串替换会破坏配置正文（见 _onOutput 同处注释）
          if (t && lineChars + t.length + 1 <= MAX_BACKUP_CAPTURE_CHARS) { lines.push(t); lineChars += t.length + 1; }
        }
        pumpMore();
      };
      this.shell.on('output', onOut);
      this.shell.on('end', onEnd);
      (async () => {
        // 空行探测提示符（Telnet 自动登录中跳过，防空行落在登录提示上引发重印干扰应答）
        if (!(job.protocol === 'telnet' && job.password)) { try { this.shell.write(sid, '\r\n'); } catch (e) { /* ignore */ } }
        const t0 = Date.now();
        // 提示符常不带换行结尾（…\r\n> 截止于提示符）：半行残段同样参与就绪判定，否则白等满超时
        while (!ownReady && !dead && !job.stopping && gen === job.gen && (Date.now() - t0) < READY_TIMEOUT_MS) {
          if (lineBuf && PROMPT_RE.test(lineBuf.trim())) { ownReady = true; break; }
          await sleep(200);
        }
        // 命令下发前的输出（登录横幅/提示/用户名回显）不属于配置内容：丢弃并重置组包缓冲，
        // 让首条命令回显从新行开始（残留在缓冲里的尾部提示符不会拼进回显行）
        lines.length = 0;
        lineChars = 0;
        lineBuf = '';
        for (const cmd of job.backup.commands) {
          if (dead || !job.enabled || job.stopping || gen !== job.gen) break;
          try { this.shell.write(sid, cmd + eol); } catch (e) { /* ignore */ }
          await sleep(job.backup.waitMs);
        }
        // 分页仍在进行（pumpMore 已自动补空格翻页）：逐屏等待剩余配置收完（上限 40 屏 × 500ms）
        for (let i = 0; i < 40 && !dead && RE_MORE.test(String(lineBuf || '').trim()); i++) await sleep(500);
        await sleep(400); // 尾部输出缓冲
        // 尾部半行（末行无换行/收尾提示符）冲进结果（提示符行由 cleanBackupLines 剔除）：
        // 同样过凭据打码——恶意设备把密码回显留在无换行结尾的尾段时不得明文落入备份文件
        const tail = maskSecretLine(lineBuf.replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g, '')).text;
        if (tail.trim()) lines.push(tail);
        this.shell.removeListener('output', onOut);
        this.shell.removeListener('end', onEnd);
        if (moreRetry) { clearTimeout(moreRetry); moreRetry = null; }
        try { this.shell.close(sid); } catch (e) { /* ignore */ }
        // 会话已断：已收内容是截断的半份配置，不得当正常备份入库（_finishBackup 已带失败结果）
        if (dead || !job.enabled || job.stopping || gen !== job.gen) { resolveCmds(); return; }
        // 仍在分页：剩余配置未收完，半份配置不得当完整基线入库
        if (RE_MORE.test(String(lineBuf || '').trim())) {
          this._finishBackup(job, gen, { ok: false, error: '设备输出仍在分页（More），配置采集不完整，本次不入库（请在设备上关闭分页）' });
          resolveCmds();
          return;
        }
        // 过滤命令回显（含提示符前缀整行/残片）与提示符行：只保留命令执行后的输出内容
        this._saveBackup(job, gen, cleanBackupLines(lines, job.backup.commands).join('\n'));
        resolveCmds();
      })().catch(() => {
        this.shell.removeListener('output', onOut);
        this.shell.removeListener('end', onEnd);
        if (moreRetry) { clearTimeout(moreRetry); moreRetry = null; }
        // 兜底关会话：正常路径末尾已 close，异常 reject 路径若不关，连接会残留到设备侧超时
        try { this.shell.close(sid); } catch (e) { /* ignore */ }
        resolveCmds();
      });
    });
  }

  /** 保存备份内容并广播结果（含 first 标记：首份不算“有变化”）
   *  可选「无变化不新增」（job.backup.skipIfSame）：与最近一份完全一致时跳过保存 */
  _saveBackup(job, gen, content) {
    if (!this.backupStore) return;
    if (!content.trim()) {
      job._bkResult = { saved: false, skipped: false, error: '命令无输出' };
      job.backupLast = { at: Date.now(), error: '无输出' };
      this._logLine(job, '配置备份：命令无输出，已跳过');
      return;
    }
    const deviceKey = job.name || job.deviceId;
    // 易变行忽略规则（时钟/运行时长/时间戳等）：由宿主注入的提供者给出，缺省不过滤
    const ignoreRules = (() => { try { return typeof this._ignoreRules === 'function' ? (this._ignoreRules() || []) : []; } catch (e) { return []; } })();
    if (job.backup.skipIfSame) {
      const prevName = this.backupStore.latest(deviceKey, job.host);
      if (prevName) {
        const prev = this.backupStore.read(deviceKey, job.host, prevName);
        // 过滤后等价即视为无变化：否则时钟/运行时长这类噪声行会让「无变化不新增」彻底失效
        if (prev.ok && sameAfterIgnore(prev.content, content, ignoreRules)) {
          // 与上一份（忽略噪声行后）一致：不新增备份文件，仅刷新状态与广播
          job._bkResult = { saved: false, skipped: true, name: prevName };
          job.backupLast = { name: prevName, at: Date.now(), changed: false, same: true };
          this._logLine(job, '配置备份：与上次一致（已忽略 ' + ignoreRules.length + ' 条易变行规则），未新增备份文件（' + prevName + '）');
          this.emit('backup', { key: job.key, deviceId: job.deviceId, name: job.name, host: job.host, ok: true, skipped: true, changed: false, fileName: prevName, first: false, ignoredRules: ignoreRules.length });
          this._emit(job);
          return;
        }
      }
    }
    const r = this.backupStore.save(deviceKey, job.host, content);
    if (!r.ok) {
      job._bkResult = { saved: false, skipped: false, error: r.error };
      job.backupLast = { at: Date.now(), error: r.error };
      this._logLine(job, '配置备份失败：' + r.error);
      this.emit('backup', { key: job.key, deviceId: job.deviceId, name: job.name, host: job.host, ok: false, error: r.error });
      return;
    }
    let diffInfo = null;
    if (r.prev) {
      // 变更判定走「过滤噪声行后」的 diff，并顺带产出摘要（事件与通知里能直接看到变了什么）
      const prevRead = this.backupStore.read(deviceKey, job.host, r.prev);
      const d = prevRead.ok
        ? ConfigBackupStore.diffConfigText(prevRead.content, content, ignoreRules)
        : this.backupStore.diff(deviceKey, job.host, r.prev, r.name);
      if (d.ok) diffInfo = { added: d.added, removed: d.removed, changed: d.changed, summary: d.summary || '' };
    }
    const changed = diffInfo ? diffInfo.changed : true;
    job._bkResult = { saved: true, skipped: false, name: r.name, first: !!r.first, changed };
    job.backupLast = { name: r.name, at: Date.now(), changed, added: diffInfo ? diffInfo.added : null, removed: diffInfo ? diffInfo.removed : null, first: !!r.first };
    this._logLine(job, '配置备份已保存：' + r.name + '（' + content.split('\n').length + ' 行）' + (r.first ? '（首份）' : (diffInfo ? (changed ? '，与上次差异 +' + diffInfo.added + '/-' + diffInfo.removed + ' 行' + (diffInfo.summary ? '：' + diffInfo.summary : '') : '，与上次一致') : '')));
    this.emit('backup', { key: job.key, deviceId: job.deviceId, name: job.name, host: job.host, ok: true, fileName: r.name, first: !!r.first, prev: r.prev, changed, added: diffInfo ? diffInfo.added : null, removed: diffInfo ? diffInfo.removed : null, summary: (diffInfo && diffInfo.summary) || '', ignoredRules: ignoreRules.length });
    this._runCompliance(job, gen, content).catch(() => { /* 合规巡检失败不中断备份 */ });
  }
  /** 备份内容自动合规巡检（job.backup.compliance.enabled 时）：违规写入事件时间线并广播。
   *  规则在 RegexLab 工作线程内逐行扫描（8MB 备份 × 用户正则，超时处决防回溯挂死主进程）。 */
  async _runCompliance(job, gen, content) {
    const c = job.backup && job.backup.compliance;
    if (!c || !c.enabled || job.stopping || !job.enabled) return;
    const lines = String(content == null ? '' : content).replace(/\r\n/g, '\n').split('\n')
      .map(l => l.length > 10000 ? l.slice(0, 10000) : l);
    const rules = (c.rules || []).filter(r => r && r.enabled);
    const results = await this.regexLab.run(rules.map(r => ({ pattern: r.pattern, flags: 'i', op: 'scan', lines, maxHits: 20 })), 15000);
    if (job.stopping || !job.enabled || gen !== job.gen) return;
    const rep = { results: [], passed: 0, failed: 0 };
    let blockedWarned = false;
    rules.forEach((r, i) => {
      const res = results[i];
      if (!res || !res.ok) {
        // 被超时拉黑/执行失败的规则按「无法评估」处理：不误报违规，仅告警提示修改
        if (res && res.blocked && !blockedWarned) {
          blockedWarned = true;
          this._logLine(job, '警告：合规规则「' + r.name + '」执行超时已禁用（疑似灾难性回溯），请修改为无嵌套量词的线性模式');
        }
        rep.passed++;
        rep.results.push({ id: r.id, name: r.name, negate: r.negate, pass: true, lines: [] });
        return;
      }
      const hitLines = (res.hits || []).map(l => String(lines[l] || '').trim().slice(0, 200));
      const pass = r.negate ? hitLines.length === 0 : hitLines.length > 0;
      if (pass) rep.passed++; else rep.failed++;
      rep.results.push({ id: r.id, name: r.name, negate: r.negate, pass, lines: hitLines });
    });
    job.complianceLast = { at: Date.now(), failed: rep.failed, total: rep.passed + rep.failed };
    const items = rep.results.filter(r => !r.pass).slice(0, 8)
      .map(r => ({ name: r.name, negate: r.negate, line: (r.lines && r.lines[0]) || (r.negate ? '' : '未找到匹配行') }));
    this.emit('compliance', {
      key: job.key, deviceId: job.deviceId, name: job.name, host: job.host,
      ok: rep.failed === 0, failed: rep.failed, total: rep.passed + rep.failed, items
    });
  }
  /** 备份失败收尾（仅记录与广播；下次调度由 _runBackup 的 finally 负责） */
  _finishBackup(job, gen, res) {
    if (res && !res.ok) {
      job._bkResult = { saved: false, skipped: false, error: res.error };
      job.backupLast = { at: Date.now(), error: res.error };
      this._logLine(job, '配置备份失败：' + res.error);
      this.emit('backup', { key: job.key, deviceId: job.deviceId, name: job.name, host: job.host, ok: false, error: res.error });
    }
  }

  /* ---------------- 状态广播 ---------------- */
  _emit(job, state, text) {
    this.emit('status', {
      key: job.key,
      deviceId: job.deviceId,
      host: job.host,
      name: job.name,
      state: state || job.state,
      text: text || job.statusText,
      since: job.since,
      probeOk: job.probeOk,
      alert: job.alertInfo ? job.alertInfo.pattern : null,
      backup: job.backupLast ? { name: job.backupLast.name, at: job.backupLast.at, changed: !!job.backupLast.changed, first: !!job.backupLast.first, error: job.backupLast.error || null } : null
    });
  }
}

/** SNMP 采集失败分类与中文处置建议（纯函数：诊断工具箱 / 二层推断 / 单测共用）。
 *  判定口径以真实固件行为为准：华为 YunShan 对「v3 用户不存在」直接丢包（表现为超时），
 *  「用户存在但口令/算法不匹配」多数固件回 authorizationError；部分新固件禁用 v2c 与 SHA-1。 */
function snmpAdviceText(opts) {
  const err = String((opts && opts.error) || '');
  const v3 = !!(opts && opts.v3);
  const reachable = opts && typeof opts.reachable === 'boolean' ? opts.reachable : null;
  const reachTxt = reachable == null ? '' : (reachable
    ? 'ICMP 可达——网络通，问题在 SNMP 服务侧。'
    : 'ICMP 不可达——优先排查网络/路由/防火墙，再查 SNMP 配置。');
  if (/authorization/i.test(err)) {
    return reachTxt + 'SNMP v3 授权错误（authorizationError）：用户存在，但认证/隐私口令或算法不匹配——核对认证档位（新固件常仅支持 SHA-2 系、禁用 SHA-1/MD5）与加密协议（AES/DES）。';
  }
  if (/超时|timeout/i.test(err)) {
    return reachTxt + (v3
      ? 'SNMP v3 请求无应答。若设备可达，常见原因按概率：① v3 用户不存在或引擎 ID 已变（设备重启/恢复出厂会丢 usm-user）② 认证/隐私口令不符 ③ 组或视图权限不足 ④ UDP 161 被 ACL 拦截。建议在设备侧执行 display snmp-agent usm-user 核对，并确认算法档位（如 sha2-256 + aes128）。'
      : 'SNMP 请求无应答：团体字不匹配、SNMP 服务未启用或被 ACL 拦截（部分新固件已禁用 v2c）。');
  }
  if (/unreachable|refused/i.test(err)) {
    return '网络不可达或端口拒绝：检查管理路由，确认设备 SNMP 代理已监听（华为需 snmp-agent protocol source-status all-interface）且 UDP 161 已放行。';
  }
  if (/noSuch(Name|Object|Instance)/i.test(err)) {
    return 'OID 不可读（noSuchObject/Instance）：SNMP 组的读视图（read-view）未包含该子树——调整视图或更换 OID。';
  }
  return reachTxt;
}

module.exports = { MonitorManager, UptimeStore, sanitizeFilename, phaseOf, backoffFactor, cpuPctOf, memPctOf, MEM_MODES, snmpV3Reset: () => require('./snmp-v3.js').v3EngineReset(), cleanBackupLines, compileComplianceRules, runCompliance, snmpGet, snmpGetNext, snmpGetValue, snmpWalk, snmpAdviceText, parseSnmpResponse, snmpResponseMeta, extractVersion, rateBps, errRatePps, ifErrOver, fmtUptimeTicks, parseLinuxDf, parseLinuxFree, parseLinuxLoadavg, metricLevels, envLevels, parseEnvSensors, httpCheck, certDaysLeft, OID_SYSDESCR, OID_SYSOBJECT, OID_SYSUPTIME, OID_IF_DESCR, OID_IF_SPEED, OID_IF_OPER, OID_IF_IN32, OID_IF_OUT32, OID_IF_HCIN, OID_IF_HCOUT, OID_IF_INERR, OID_IF_OUTERR, OID_ENV_TYPE, OID_ENV_SCALE, OID_ENV_PREC, OID_ENV_VALUE };

