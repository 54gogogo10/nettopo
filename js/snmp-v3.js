// @ts-check
/* NetTopo SNMP v3 —— USM 安全模型纯函数实现（主进程纯 Node，不依赖 Electron）
 * 实现 RFC 3414（USM）与 RFC 3826（AES-128）的核心密码学原语与消息编解码：
 *   - passwordToKey：口令 → 本地化密钥 Kul（MD5 / SHA-1，RFC 3414 A.1/A.2）
 *   - authDigest / verifyAuth：HMAC-MD5-96 / HMAC-SHA-96 整包签名与校验（authParams 置零后计算）
 *   - encryptDES / decryptDES（CBC-DES，IV = salt ⊕ boots‖time）、encryptAES / decryptAES（AES-128-CFB，IV = boots‖time‖salt）
 *   - buildV3Message / parseV3Message：SNMPv3 消息编解码（USM 安全参数 + scopedPDU）
 *   - Client：引擎 ID 发现 + 时间同步 + 按用户缓存（供 monitor.js 的 GET/GETNEXT/Walk 复用）
 * 兼容性：auth 支持 MD5 / SHA；priv 支持 DES / AES-128（noAuthNoPriv / authNoPriv / authPriv 三档）。
 * 可在 Node 测试中直接使用（含 RFC 3414 A.2.1 官方向量）。
 */
'use strict';
const crypto = require('crypto');

/* RFC 3414 §5 usmStats 各计数器 OID（真机 net-snmp 实测核对：
 * 未知用户回 .3.0、认证口令错误回 .5.0、解密失败 .6.0 静默丢包不回 Report） */
const OID_USM_UNSUPPORTED_SEC_LEVELS = '1.3.6.1.6.3.15.1.1.1.0';
const OID_USM_NOT_IN_TIME_WINDOWS = '1.3.6.1.6.3.15.1.1.2.0';
const OID_USM_UNKNOWN_USER_NAMES = '1.3.6.1.6.3.15.1.1.3.0';
const OID_USM_UNKNOWN_ENGINE_IDS = '1.3.6.1.6.3.15.1.1.4.0';
const OID_USM_WRONG_DIGESTS = '1.3.6.1.6.3.15.1.1.5.0';
const OID_USM_DECRYPTION_ERRORS = '1.3.6.1.6.3.15.1.1.6.0';

const MAX_TEXT = 300;      // 单值文本上限（与 svc-trap.js 同口径：防超长字符串放大内存/日志）
const MAX_OID_LEN = 256;   // OID 文本上限（正常 OID 远小于此；超长 body 不得放大为巨串）
const MAX_OID_ARCS = 128;  // OID 子标识符个数上限

/** 控制字符剔除 + 换行折叠 + 截断（与 svc-trap.js cleanText 同口径）。
 *  v3 的 OCTET STRING 同为设备可控数据：不折行可伪造归档审计行，不限长可放大内存。 */
function cleanText(s) {
  let t = String(s == null ? '' : s)
    .replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g, ' ')
    .replace(/[\r\n]+/g, ' ')
    .trim();
  if (t.length > MAX_TEXT) t = t.slice(0, MAX_TEXT) + '…';
  return t;
}

/* ---------------- 基础 BER 编解码（与 monitor.js 同款风格） ---------------- */
function berLenOf(n) {
  if (n < 128) return Buffer.from([n]);
  if (n < 256) return Buffer.from([0x81, n]);
  if (n < 65536) return Buffer.from([0x82, (n >> 8) & 0xff, n & 0xff]);
  if (n < 16777216) return Buffer.from([0x83, (n >> 16) & 0xff, (n >> 8) & 0xff, n & 0xff]);
  return Buffer.from([0x84, (n >>> 24) & 0xff, (n >> 16) & 0xff, (n >> 8) & 0xff, n & 0xff]);
}
function berTlv(tag, body) { return Buffer.concat([Buffer.from([tag]), berLenOf(body.length), body]); }
function berInt(n) {
  // 无符号视值编码为最小长度补码整数：正数首字节高位为 1 时必须补前导 0x00
  // （否则 65507 会被编码成 02 02 ff e3，按补码解读为 -29，真实设备直接丢包）
  const bytes = [];
  let v = n >>> 0;
  do { bytes.unshift(v & 0xff); v = v >>> 8; } while (v);
  if (bytes[0] & 0x80) bytes.unshift(0);
  return berTlv(0x02, Buffer.from(bytes));
}
function berOct(b) { return berTlv(0x04, Buffer.isBuffer(b) ? b : Buffer.from(String(b || ''), 'utf8')); }
function berOid(oid) {
  // 容忍常见输入形态：前导点（.1.3.6.1）/多余空白/末尾点——strip 后再编码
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
  return { tag, body: buf.subarray(start + hs, start + hs + len), next: start + hs + len, start, hs };
}
function decodeOid(b) {
  if (!b || !b.length) return '';
  const arr = [Math.floor(b[0] / 40), b[0] % 40];
  let v = 0;
  for (let i = 1; i < b.length; i++) {
    v = (v << 7) | (b[i] & 0x7f);
    if (!(b[i] & 0x80)) { arr.push(v); v = 0; if (arr.length >= MAX_OID_ARCS) break; }
  }
  let s = arr.join('.');
  if (s.length > MAX_OID_LEN) s = s.slice(0, MAX_OID_LEN) + '…';
  return s;
}
function readUInt(b) {
  if (!b || !b.length || b.length > 8) return null;
  return [...b].reduce((a, x) => a * 256 + x, 0);
}
function decodeValue(tag, body) {
  switch (tag) {
    case 0x02: { const n = readUInt(body); return n == null ? '' : String(n); }
    case 0x04: return cleanText(body.toString('utf8'));
    case 0x05: return '';
    case 0x06: return decodeOid(body);
    case 0x40: return body && body.length === 4 ? [...body].join('.') : '';
    case 0x41: case 0x42: case 0x43: { const n = readUInt(body); return n == null ? '' : String(n); }
    case 0x46: { const n = readUInt(body); return n == null ? '' : String(n); }
    default: return body ? body.toString('hex').slice(0, 64) : '';
  }
}

/* ---------------- RFC 3414 密码学原语 ---------------- */
/* ---- 本地化密钥派生（Kul）——**两段缓存**，这是抗远程放大的关键 ----
 *  RFC 3414 A.2 的 1MB 口令扩展与 engineID **无关**，只有末尾的 Kul = H(x‖engineID‖x) 才用到它。
 *  旧实现把 engineID 一并放进唯一的缓存键，于是 Trap 侧只要每包换一个 engineID（该字段完全由发送
 *  方自报）就必然缓存未命中，每包重做 1MB 分配 + 两次哈希（实测 3.2ms/包，100pps 限速下约 32% 单核，
 *  且发生在 HMAC 比对**之前**、无需任何凭据）。现拆成两段：
 *    _kdfBaseCache：(算法, 口令) → 1MB 扩展结果 h1     ← 昂贵，与 engineID 无关，可长期复用
 *    _kulCache    ：(算法, h1, engineID) → Kul          ← 只有一次小哈希，engineID 变化也不贵
 *  两处都是有界 FIFO，防内存无界增长；键用 h1/sha256 摘要而非口令原文，避免明文口令在键里多存一份。 */
const _kulCache = new Map();
const _KUL_CACHE_MAX = 64;
const _kdfBaseCache = new Map();
const _KDF_BASE_CACHE_MAX = 16;
const MAX_ENGINE_ID_LEN = 64;   // engineID 上限：超限直接拒（防超长密钥与缓存键膨胀；RFC 3414 建议 5..32，取更宽松的 64 保互操作）

/** 口令 → 本地化密钥 Kul（RFC 3414 A.1；SHA-2 档同样按 RFC 7860 §7.1 用该哈希做本地化）：
 *  口令按 UTF-8 反复填充至恰好 1MB 后做**一次连续哈希** H(1MB 缓冲)——这与 RFC 的
 *  「16384 次 × 64 字节块 update 到同一哈希上下文」等价（分块 update 与一次 update 结果相同），
 *  不是「逐块迭代 x = H(x‖chunk)」的链式结构，实现与 RFC 官方向量一致（勿按链式「修正」，
 *  那会得到完全不同的密钥、全线断认证）。Kul = H(x‖engineID‖x)。algo 取 AUTH_ALGOS 的键
 *  （md5 / sha / sha2-224/256/384/512）。 */
function passwordToKey(password, engineID, algo) {
  const hashName = authAlgoInfo(algo).hash;
  const pwd = Buffer.from(String(password == null ? '' : password), 'utf8');
  if (!pwd.length) throw new Error('SNMP v3 口令为空');
  const eid = Buffer.isBuffer(engineID) ? engineID : Buffer.from(String(engineID || ''), 'hex');
  if (!eid.length) throw new Error('SNMP v3 引擎 ID 为空，无法本地化密钥');
  if (eid.length > MAX_ENGINE_ID_LEN) throw new Error('SNMP v3 引擎 ID 过长');
  // 第一段：与 engineID 无关的 1MB 扩展（键用口令摘要，不把口令原文放进缓存键）
  const baseKey = hashName + '\u0000' + crypto.createHash('sha256').update(pwd).digest('base64');
  let h1 = _kdfBaseCache.get(baseKey);
  if (!h1) {
    const LIMIT = 1024 * 1024;
    const ext = Buffer.alloc(LIMIT);
    for (let off = 0; off < LIMIT; off += pwd.length) {
      pwd.copy(ext, off, 0, Math.min(pwd.length, LIMIT - off));
    }
    h1 = crypto.createHash(hashName).update(ext).digest();
    if (_kdfBaseCache.size >= _KDF_BASE_CACHE_MAX) _kdfBaseCache.delete(_kdfBaseCache.keys().next().value);
    _kdfBaseCache.set(baseKey, h1);
  }
  // 第二段：Kul = H(h1‖engineID‖h1)，一次小哈希；engineID 每包变化也只付这一份代价
  const ck = baseKey + '\u0000' + h1.toString('hex') + '\u0000' + eid.toString('hex');
  const cached = _kulCache.get(ck);
  if (cached) return cached;
  const kul = crypto.createHash(hashName).update(Buffer.concat([h1, eid, h1])).digest();
  if (_kulCache.size >= _KUL_CACHE_MAX) _kulCache.delete(_kulCache.keys().next().value);
  _kulCache.set(ck, kul);
  return kul;
}

/** 整包 HMAC 签名：msg 中 authParams 置零后计算，按 RFC 3414 / RFC 7860 截断
 *  （MD5/SHA-1 → 12 字节；SHA-224 → 16、SHA-256 → 24、SHA-384 → 32、SHA-512 → 48） */
function authDigest(msg, authKey, algo) {
  const info = authAlgoInfo(algo);
  const mac = crypto.createHmac(info.hash, authKey).update(msg).digest();
  return mac.subarray(0, info.mac);
}

/** CBC-DES 加密（RFC 3414 8.1.1.1）：key = Kul 前 8 字节，IV = salt ⊕ boots‖time，数据补齐 8 字节倍数 */
function desAvailable() {
  try { crypto.createCipheriv('des-cbc', Buffer.alloc(8), Buffer.alloc(8)); return true; } catch (e) { return false; }
}
function encryptDES(kul, iv8, data) {
  const key = kul.subarray(0, 8);
  if (!desAvailable()) throw new Error('本环境不支持 DES 加密（Node/OpenSSL 3 默认禁用），请改用 AES-128 隐私协议');
  const pad = (8 - (data.length % 8)) % 8;
  const plain = Buffer.concat([data, Buffer.alloc(pad)]);
  const cipher = crypto.createCipheriv('des-cbc', key, iv8);
  return Buffer.concat([cipher.update(plain), cipher.final()]);
}
function decryptDES(kul, iv8, data) {
  if (!desAvailable()) throw new Error('本环境不支持 DES 解密（Node/OpenSSL 3 默认禁用），请改用 AES-128 隐私协议');
  const key = kul.subarray(0, 8);
  const decipher = crypto.createDecipheriv('des-cbc', key, iv8);
  decipher.setAutoPadding(false);
  return Buffer.concat([decipher.update(data), decipher.final()]);
}
/** AES-128-CFB 加密（RFC 3826）：key = Kul 前 16 字节，IV = boots‖time‖salt（16 字节） */
function encryptAES(kul, iv16, data) {
  const cipher = crypto.createCipheriv('aes-128-cfb', kul.subarray(0, 16), iv16);
  return Buffer.concat([cipher.update(data), cipher.final()]);
}
function decryptAES(kul, iv16, data) {
  const decipher = crypto.createDecipheriv('aes-128-cfb', kul.subarray(0, 16), iv16);
  return Buffer.concat([decipher.update(data), decipher.final()]);
}

/* ---------------- v3 用户归一化 ---------------- */
/** USM 认证算法表（RFC 3414 + RFC 7860）：key → { hash: Node 哈希名, mac: HMAC 摘要截断字节数 }。
 *  RFC 7860 §7.3 的截断长度：SHA-224→16、SHA-256→24、SHA-384→32、SHA-512→48 字节；
 *  弱算法 MD5/SHA-1 仍保留（老设备只认它们），但**新固件普遍禁用弱算法**——
 *  真机实测：华为 S6700（YunShan OS V600R025C10SPC500）对 v2c 与 SHA-1 都回
 *  `Error: This algorithm is insecure. To use it, please execute "install feature-software WEAKEA"`，
 *  只有 SHA-2 档免装弱加密特性；此前应用只支持 MD5/SHA-1，等于在这类设备上 SNMP 完全不可用。 */
const AUTH_ALGOS = {
  md5: { hash: 'md5', mac: 12 },
  sha: { hash: 'sha1', mac: 12 },
  'sha2-224': { hash: 'sha224', mac: 16 },
  'sha2-256': { hash: 'sha256', mac: 24 },
  'sha2-384': { hash: 'sha384', mac: 32 },
  'sha2-512': { hash: 'sha512', mac: 48 }
};
/** 取认证算法信息（未知一律回落 SHA-1，与旧口径一致） */
function authAlgoInfo(algo) {
  return AUTH_ALGOS[String(algo || '').toLowerCase()] || AUTH_ALGOS.sha;
}
/** 归一化 v3 用户配置：{user, authProto:'md5'|'sha'|'sha2-256'…, authPass, privProto:'des'|'aes', privPass}
 *  → { user, level: noAuth|auth|authPriv, authProto, authPass, privProto, privPass } 或 null */
function normalizeV3User(v) {
  v = v && typeof v === 'object' ? v : {};
  const user = String(v.user || '').trim().slice(0, 32);
  if (!user) return null;
  const ap = String(v.authProto || '').toLowerCase();
  const authProto = Object.prototype.hasOwnProperty.call(AUTH_ALGOS, ap) ? ap : '';
  const authPass = String(v.authPass || '');
  const privProto = String(v.privProto).toLowerCase() === 'aes' ? 'aes' : (String(v.privProto).toLowerCase() === 'des' ? 'des' : '');
  const privPass = String(v.privPass || '');
  if (!authProto || !authPass) return { user, level: 'noAuth', authProto: '', authPass: '', privProto: '', privPass: '' };
  if (!privProto || !privPass) return { user, level: 'auth', authProto, authPass, privProto: '', privPass: '' };
  return { user, level: 'authPriv', authProto, authPass, privProto, privPass };
}

/* ---------------- v3 消息构建与解析 ---------------- */
/** 构造 SNMPv3 请求消息。
 *  opts: { msgID, pduTag(0xa0 GET/0xa1 GetNext), oids, engineID(Buffer|hex串), boots, time,
 *          user: normalizeV3User 结果, saltCounter(可注入,测试用) }
 *  返回 { msg: Buffer, authParamsOffset（供测试/校验）, scoped } */function buildV3Message(opts) {
  opts = opts || {};
  const user = opts.user || { user: '', level: 'noAuth' };
  const engineID = Buffer.isBuffer(opts.engineID) ? opts.engineID : Buffer.from(String(opts.engineID || ''), 'hex');
  const boots = opts.boots || 0;
  const time = opts.time || 0;
  const varb = (opts.oids || []).map(oid => berTlv(0x30, Buffer.concat([berOid(oid), Buffer.from([0x05, 0x00])])));
  const rid = berInt((opts.rid || 1) & 0x7fffffff);
  const pdu = berTlv(opts.pduTag || 0xa0, Buffer.concat([rid, berInt(0), berInt(0), berTlv(0x30, Buffer.concat(varb))]));
  const contextEngine = engineID.length ? engineID : Buffer.alloc(0);
  const scoped = berTlv(0x30, Buffer.concat([berOct(contextEngine), berOct(Buffer.alloc(0)), pdu]));

  const flags = (user.level === 'authPriv' ? 0x03 : user.level === 'auth' ? 0x01 : 0x00) | (opts.reportable ? 0x04 : 0x00);
  const privSalt = Buffer.alloc(8);
  let saltVal = 0;
  if (user.level === 'authPriv') {
    // RFC 3414 8.1.1.1 / RFC 3826：privParameters salt 每条消息必须唯一（重复即 IV 重用，
    // 两密文异或泄露明文关系）。单调计数器保证唯一；时间戳派生无此保证且同毫秒乘积超 2^53 有偏
    saltVal = (opts.saltCounter != null) ? opts.saltCounter : (v3SaltCounter = ((v3SaltCounter + 1) & 0x7fffffff) || 1);
    privSalt.writeUInt32BE(boots >>> 0, 0);
    privSalt.writeUInt32BE(saltVal >>> 0, 4);
  }
  const usmBody = Buffer.concat([
    berOct(engineID), berInt(boots >>> 0), berInt(time >>> 0),
    berOct(user.user), berOct(Buffer.alloc(user.level === 'noAuth' ? 12 : authAlgoInfo(user.authProto).mac)),
    user.level === 'authPriv' ? berOct(privSalt) : berOct(Buffer.alloc(0))
  ]);
  // RFC 3414：msgSecurityParameters 是 OCTET STRING，内容为 USMSecurityParametersFields
  // （SEQUENCE）的 ASN.1 编码——真实设备（net-snmp 等）要求必须有内层 SEQUENCE 头
  const usm = berOct(berTlv(0x30, usmBody));

  let msgData;
  if (user.level === 'authPriv') {
    // RFC 3414 §1.4.3/§2.6：隐私密钥由「隐私口令」经口令-密钥本地化派生（哈希仍用认证协议的
    // MD5/SHA-1）——此前误用认证口令派生，认证/隐私口令不同的设备（华为/思科最佳实践）必现
    // usmStatsDecryptionErrors（真机 net-snmp 实测复现）
    const privKul = passwordToKey(user.privPass, engineID, user.authProto);
    const iv8 = Buffer.alloc(8);
    iv8.writeUInt32BE(boots >>> 0, 0);
    iv8.writeUInt32BE(time >>> 0, 4);
    let iv16;
    let encrypted;
    if (user.privProto === 'aes') {
      iv16 = Buffer.alloc(16);
      iv16.writeUInt32BE(boots >>> 0, 0);
      iv16.writeUInt32BE(time >>> 0, 4);
      privSalt.copy(iv16, 8);
      encrypted = encryptAES(privKul.subarray(0, 16), iv16, scoped); // AES 用本地化密钥前 16 字节（RFC 3826）
    } else {
      // DES：IV = salt ⊕ boots‖time；密钥 = 本地化密钥前 8 字节（RFC 3414：Kul 前 16 字节中取前 8）
      for (let i = 0; i < 8; i++) iv8[i] = iv8[i] ^ privSalt[i];
      const desKey = privKul.subarray(0, 8);
      encrypted = encryptDES(desKey, iv8, scoped);
    }
    msgData = berOct(encrypted);
  } else {
    msgData = scoped;
  }
  // RFC 3411 SNMPv3Message ::= SEQUENCE { version, msgGlobalData(HeaderData SEQUENCE),
  // msgSecurityParameters OCTET STRING, msgData }——msgID/maxSize/flags/secModel 必须包在
  // HeaderData SEQUENCE 里；缺失时真实设备（net-snmp 等）按坏包丢弃
  const header = berTlv(0x30, Buffer.concat([
    berInt((opts.msgID || 1) & 0x7fffffff),
    berInt(65507),
    berOct(Buffer.from([flags])),
    berInt(3)
  ]));
  const msg = berTlv(0x30, Buffer.concat([
    berInt(3),
    header,
    usm,
    msgData
  ]));
  // 若带认证：计算 HMAC 回填 authParams（usm 内第 5 个 TLV 的 12 字节区）
  let authParamsOffset = -1;
  if (user.level !== 'noAuth') {
    const root = tlvWalk(msg, 0);
    // 顶层字段：version(0) header(1) usm(2) data(3)
    let cur = 0;
    const fields = [];
    while (cur < root.body.length) {
      const t = tlvWalk(root.body, cur);
      if (!t) break;
      fields.push(t);
      cur = t.next;
    }
    const usmT = fields[2];
    const usmInner = tlvWalk(usmT.body, 0);
    const usmScope = (usmInner && usmInner.tag === 0x30) ? usmInner.body : usmT.body;
    const ufields = [];
    let c = 0;
    while (c < usmScope.length) {
      const t = tlvWalk(usmScope, c);
      if (!t) break;
      ufields.push(t);
      c = t.next;
    }
    const authT = ufields[4]; // authParams OCTET STRING
    const macLen = authAlgoInfo(user.authProto).mac;
    if (authT && authT.body.length === macLen) {
      const kul = passwordToKey(user.authPass, engineID, user.authProto);
      const digest = authDigest(msg, kul, user.authProto);
      const off = root.start + root.hs + usmT.start + usmT.hs +
        (usmInner && usmInner.tag === 0x30 ? usmInner.start + usmInner.hs : 0) +
        authT.start + authT.hs;
      digest.copy(msg, off);
      authParamsOffset = off;
    }
  }
  return { msg, authParamsOffset, saltVal }; // saltVal：本轮 priv 盐值（测试断言唯一性用）
}

/** 解析 varbind 序列（SEQUENCE of {OID, value}）；畸形行跳过，数量封顶 */
function parseVbs(seqT) {
  const out = [];
  if (!seqT || seqT.tag !== 0x30) return out;
  let q = 0;
  while (q < seqT.body.length && out.length < 64) {
    const vb = tlvWalk(seqT.body, q);
    if (!vb) break;
    q = vb.next;
    let j = 0;
    const parts = [];
    while (j < vb.body.length) {
      const t = tlvWalk(vb.body, j);
      if (!t) break;
      parts.push(t);
      j = t.next;
    }
    const oidT = parts[0], valT = parts[1];
    out.push({ oid: oidT && oidT.tag === 0x06 ? decodeOid(oidT.body) : '', value: valT ? decodeValue(valT.tag, valT.body) : '' });
  }
  return out;
}

/** 解析 SNMPv3 消息（响应/Report/Trap）。校验认证（若配置了用户与密钥）并按需解密。
 *  opts: { user(本端配置), expectEngineID(hex串|Buffer|空) }
 *  返回 { ok, engineID(hex), boots, time, userName, pduTag, varbinds:[{oid,value}], rid(PDU request-id),
 *          msgID(header msgID), report: {oid}|null, authenticated, decrypted } 或 { ok:false, reason } */
function parseV3Message(buf, opts) {
  opts = opts || {};
  try {
    const root = tlvWalk(buf, 0);
    if (!root || root.tag !== 0x30) return { ok: false, reason: '非 SEQUENCE' };
    const fields = [];
    let cur = 0;
    while (cur < root.body.length) {
      const t = tlvWalk(root.body, cur);
      if (!t) return { ok: false, reason: '字段截断' };
      fields.push(t);
      cur = t.next;
    }
    if (fields.length < 4) return { ok: false, reason: 'v3 字段不足' };
    const version = readUInt(fields[0].body);
    if (version !== 3) return { ok: false, reason: '非 v3 版本' };
    // RFC 3411 标准形态：version, header(SEQUENCE{id,max,flags,secModel}), usm(OCTET), msgData；
    // 兼容历史平铺形态：version, msgID, maxSize, flags, secModel, usm, msgData
    const isRfc = fields[1].tag === 0x30;
    let rid, flagsBuf, usmT, msgDataT;
    if (isRfc) {
      if (fields.length < 4) return { ok: false, reason: 'v3 字段不足' };
      const hd = [];
      let h = 0;
      while (h < fields[1].body.length) {
        const t = tlvWalk(fields[1].body, h);
        if (!t) return { ok: false, reason: 'HeaderData 截断' };
        hd.push(t);
        h = t.next;
      }
      if (hd.length < 4) return { ok: false, reason: 'HeaderData 字段不足' };
      rid = readUInt(hd[0].body);
      flagsBuf = hd[2].body;
      usmT = fields[2];
      msgDataT = fields[3];
    } else {
      if (fields.length < 7) return { ok: false, reason: 'v3 字段不足' };
      rid = readUInt(fields[1].body);
      flagsBuf = fields[3].body;
      usmT = fields[5];
      msgDataT = fields[6];
    }
    const flags = flagsBuf && flagsBuf.length ? flagsBuf[0] : 0;
    const wantAuth = !!(flags & 0x01);
    const wantPriv = !!(flags & 0x02);
    // 兼容两种形态：RFC 3414 标准（真实设备）为内层 SEQUENCE 包裹字段；历史形态为直接平铺
    let usmScope = usmT.body;
    const usmInner = tlvWalk(usmT.body, 0);
    if (usmInner && usmInner.tag === 0x30) usmScope = usmInner.body;
    const uf = [];
    let c = 0;
    while (c < usmScope.length) {
      const t = tlvWalk(usmScope, c);
      if (!t) return { ok: false, reason: 'USM 截断' };
      uf.push(t);
      c = t.next;
    }
    if (uf.length < 5) return { ok: false, reason: 'USM 字段不足' };
    const engineID = uf[0].body.toString('hex');
    const boots = readUInt(uf[1].body) || 0;
    const time = readUInt(uf[2].body) || 0;
    const userName = uf[3].body.toString('utf8');
    const authParams = uf[4].body;
    const privParams = uf.length > 5 ? uf[5].body : Buffer.alloc(0);

    // 本端配置了用户时，包内用户名必须一致（明文/noAuth 包同样校验；空用户名视作通配——
    // 个别设备 USM 错误 Report 回空名）：否则按序试解多用户的接收方（TrapServer）会把
    // 别人的明文包错配到 authPriv 用户头上被安全级别检查误杀——真机 net-snmp noAuthNoPriv
    // trap 实测复现（v3noauth 用户的合法包被 v3test 配置吞掉）
    if (opts.user && userName && opts.user.user !== userName) return { ok: false, reason: 'v3 用户不匹配（' + userName + '）' };

    // 认证校验必须先于解密/解析（不可信数据先验签）：包声称已认证但本端无对应密钥 → 拒绝
    let authenticated = false;
    if (wantAuth) {
      const u = opts.user;
      if (!u || !u.authProto) return { ok: false, reason: 'v3 认证包无法校验（用户 ' + userName + ' 未配置认证密钥）' };
      const alg = authAlgoInfo(u.authProto);
      if (authParams.length !== alg.mac) return { ok: false, reason: 'authParams 长度异常（' + authParams.length + ' 字节，' + u.authProto + ' 应为 ' + alg.mac + ' 字节）' };
      const kul = passwordToKey(u.authPass, Buffer.from(engineID, 'hex'), u.authProto);
      const masked = Buffer.from(buf);
      const off = root.start + root.hs + usmT.start + usmT.hs +
        (usmInner && usmInner.tag === 0x30 ? usmInner.start + usmInner.hs : 0) +
        uf[4].start + uf[4].hs;
      masked.fill(0, off, off + alg.mac); // authParams 置零后重算整包 HMAC（RFC 3414 7.2.4）
      const expect = authDigest(masked, kul, u.authProto);
      const got = Buffer.from(authParams);
      if (expect.length !== got.length || !crypto.timingSafeEqual(expect, got)) return { ok: false, reason: 'v3 认证失败（签名不匹配，认证密码或算法不符）' };
      authenticated = true;
    }

    // msgData：authPriv 为 OCTET STRING(密文)，解密后得完整 scopedPDU TLV；明文时 msgDataT 即 scopedPDU TLV
    let scopedBody = null;
    let decrypted = false;
    if (msgDataT.tag === 0x04) {
      // 加密 scopedPDU：需本端配置用户且与包内用户一致
      const u = opts.user;
      if (!u || u.level !== 'authPriv') return { ok: false, reason: '收到加密 v3 包但未配置 v3 用户' };
      if (u.user !== userName) return { ok: false, reason: 'v3 用户不匹配（' + userName + '）' };
      // 隐私密钥由隐私口令派生（与 buildV3Message 同口径，RFC 3414 §2.6）
      const privKul = passwordToKey(u.privPass, Buffer.from(engineID, 'hex'), u.authProto);
      let plain;
      if (u.privProto === 'aes') {
        const iv16 = Buffer.alloc(16);
        iv16.writeUInt32BE(boots >>> 0, 0);
        iv16.writeUInt32BE(time >>> 0, 4);
        privParams.copy(iv16, 8);
        plain = decryptAES(privKul.subarray(0, 16), iv16, msgDataT.body);
      } else {
        const iv8 = Buffer.alloc(8);
        iv8.writeUInt32BE(boots >>> 0, 0);
        iv8.writeUInt32BE(time >>> 0, 4);
        for (let i = 0; i < 8; i++) iv8[i] = iv8[i] ^ privParams[i];
        plain = decryptDES(privKul.subarray(0, 8), iv8, msgDataT.body);
      }
      const scoped = tlvWalk(plain, 0);
      if (!scoped || scoped.tag !== 0x30) return { ok: false, reason: 'scopedPDU 解密后格式异常' };
      scopedBody = scoped.body;
      decrypted = true;
    } else {
      scopedBody = msgDataT.body;
    }
    const sfields = [];
    let s = 0;
    while (s < scopedBody.length) {
      const t = tlvWalk(scopedBody, s);
      if (!t) return { ok: false, reason: 'scopedPDU 截断' };
      sfields.push(t);
      s = t.next;
    }
    if (sfields.length < 3) return { ok: false, reason: 'scopedPDU 字段不足' };
    const pduT = sfields[2];

    // PDU 解析（0xa2 响应 / 0xa8 Report / 0xa7 Trap）
    const pf = [];
    let k = 0;
    while (k < pduT.body.length) {
      const t = tlvWalk(pduT.body, k);
      if (!t) return { ok: false, reason: 'PDU 截断' };
      pf.push(t);
      k = t.next;
    }
    let varbinds = [];
    let report = null;
    let responseRid = null;
    // 响应/Trap/请求包：取 PDU 内 request-id（区别于外层 msgID）与 varbinds
    if (pduT.tag === 0xa2 || pduT.tag === 0xa7 || pduT.tag === 0xa0 || pduT.tag === 0xa1) {
      responseRid = pf.length ? readUInt(pf[0].body) : null;
      varbinds = parseVbs(pf[3]);
    } else if (pduT.tag === 0xa8) {
      // Report：varbind 携带 usmStats 错误计数；request-id 同样回显（RFC 3412 6.3），供调用方防伪造重同步
      responseRid = pf.length ? readUInt(pf[0].body) : null;
      for (const vb of parseVbs(pf[3])) if (vb.oid) report = { oid: vb.oid, value: vb.value };
    }
    return { ok: true, engineID, boots, time, userName, flags, pduTag: pduT.tag, varbinds, rid: responseRid != null ? responseRid : rid, msgID: rid, report, authenticated, decrypted, wantAuth, wantPriv };
  } catch (e) {
    return { ok: false, reason: 'v3 解析异常：' + String((e && e.message) || e) };
  }
}

/** Report 错误 OID → 中文原因 */
function reportReason(report) {
  if (!report) return '';
  switch (report.oid) {
    case OID_USM_UNKNOWN_ENGINE_IDS: return '引擎 ID 未发现（discovery 未完成）';
    case OID_USM_NOT_IN_TIME_WINDOWS: return '时间窗口不同步（设备时钟与采集机偏差过大）';
    case OID_USM_UNKNOWN_USER_NAMES: return '用户名不存在（设备未配置该 v3 用户）';
    case OID_USM_WRONG_DIGESTS: return '认证失败（认证密码或算法不匹配）';
    case OID_USM_UNSUPPORTED_SEC_LEVELS: return '安全级别不被支持（认证/加密配置与设备不符）';
    case OID_USM_DECRYPTION_ERRORS: return '解密失败（隐私密码或加密算法不匹配）';
    default: return 'USM 错误：' + report.oid;
  }
}

/** v3 会话缓存（引擎发现 + 时间同步），模块级：host|port|user → {engineID, boots, time, at}
 *  at = 本地获得该 boots/time 的墙钟时刻：RFC 3414 §2.2.3 要求按流逝秒数推进对引擎时间的估计，
 *  否则超过 ±150s 窗口后每请求都要吃一次 notInTimeWindow Report 再重同步（多一倍往返） */
const v3Engines = new Map();
/** priv salt 单调计数器（模块级，31 位回绕）：同引擎并发请求的 IV 唯一性来源 */
let v3SaltCounter = 0;
function v3EngineReset(host, port, user) {
  if (host != null) v3Engines.delete(host + '|' + (port || 161) + '|' + (user || ''));
  else v3Engines.clear();
}
function v3EngineGet(host, port, user) {
  return v3Engines.get(host + '|' + (port || 161) + '|' + (user || '')) || null;
}
function v3EngineSet(host, port, user, st) {
  if (!st) return;
  if (st.at == null) st.at = Date.now(); // 记录墙钟锚点，供请求侧随时间推进 time
  v3Engines.set(host + '|' + (port || 161) + '|' + (user || ''), st);
}
/** 推进缓存的引擎时间（本地估计 = 发现值 + 流逝秒数，RFC 3414 §2.2.3；31 位回绕） */
function v3EngineTime(st) {
  if (!st) return { boots: 0, time: 0 };
  const elapsed = Math.max(0, Math.floor((Date.now() - (st.at || Date.now())) / 1000));
  return { boots: st.boots, time: (st.time + elapsed) & 0x7fffffff };
}

module.exports = {
  passwordToKey, authDigest, encryptDES, decryptDES, encryptAES, decryptAES, desAvailable,
  normalizeV3User, buildV3Message, parseV3Message, reportReason, AUTH_ALGOS, authAlgoInfo,
  berTlv, berInt, berOct, berOid, tlvWalk, decodeOid, decodeValue, readUInt,
  v3EngineReset, v3EngineGet, v3EngineSet, v3EngineTime,
  OID_USM_UNKNOWN_ENGINE_IDS, OID_USM_NOT_IN_TIME_WINDOWS, OID_USM_UNKNOWN_USER_NAMES, OID_USM_WRONG_DIGESTS, OID_USM_DECRYPTION_ERRORS
};
