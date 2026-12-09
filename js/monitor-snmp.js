// @ts-check
/* ============================================================
 * NetTopo monitor-snmp.js —— SNMP 最小客户端与指标纯函数
 * （OID 常量 / BER 编解码 / v2c 与 v3 传输 / GET·Walk / 接口速率与环境量 / 失败建议）
 * 阶段 3 从 monitor.js 拆出（主进程纯 Node，不依赖 Electron）。
 * ============================================================ */
'use strict';
const dgram = require('dgram');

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


module.exports = { OID_SYSDESCR, OID_SYSOBJECT, OID_SYSUPTIME, OID_IF_DESCR, OID_IF_SPEED, OID_IF_HIGHSPEED, IF_SPEED_SENTINEL, OID_IF_OPER, OID_IF_IN32, OID_IF_OUT32, OID_IF_HCIN, OID_IF_HCOUT, OID_IF_INERR, OID_IF_OUTERR, MEM_MODES, pct1, cpuPctOf, memPctOf, OID_ENV_TYPE, OID_ENV_SCALE, OID_ENV_PREC, OID_ENV_VALUE, SENSOR_SCALE_EXP, parseEnvSensors, envLevels, IF_HIST_MAX, rateBps, errRatePps, ifErrOver, snmpGet, snmpGetNext, snmpGetValue, snmpWalk, parseSnmpResponse, snmpResponseMeta, snmpTargetOf, snmpAdviceText };
