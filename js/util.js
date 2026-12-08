// @ts-check
/* ============================================================
 * NetTopo util.js —— 通用工具（纯函数为主，可被 Node 测试）
 * ============================================================ */
(function (global) {
'use strict';

const U = {};

/* 数组极值：Math.min/max(...arr) 的 spread 受引擎实参栈上限约束，超大节点数组会抛 RangeError。
 * 返回 [min, max]；空数组返回 [Infinity, -Infinity]（调用方均保证非空）。 */
U.spreadMinMax = (arr) => {
  let mn = Infinity, mx = -Infinity;
  for (const v of arr) { if (v < mn) mn = v; if (v > mx) mx = v; }
  return [mn, mx];
};

/* 应用发布版本（唯一版本来源；index.html 中的静态版本仅作加载兜底） */
U.APP_VERSION = 'v20261204a';

/* ---------- DOM 快捷 ---------- */
U.$ = (s, el) => (el || document).querySelector(s);
U.$$ = (s, el) => Array.from((el || document).querySelectorAll(s));

/* ---------- ID 生成 ---------- */
const counters = {};
U.uid = (prefix) => {
  counters[prefix] = (counters[prefix] || 0) + 1;
  return prefix + counters[prefix];
};

/* 从已有图中恢复 ID 计数器（页面刷新后避免新 ID 与恢复节点冲突）。
 * 只升不降：漏传某类列表时不能把已有计数清零，否则新 id 会与现存对象撞号
 * （例如打开工程时漏传 regions → 新建区域拿到 r1 与已有区域重复，删除时一并删掉）。 */
U.seedCounters = (nodes, links, texts, regions) => {
  const scan = (prefix, lists) => {
    let max = 0;
    for (const list of lists) {
      for (const o of (list || [])) {
        const id = o && o.id;
        if (typeof id === 'string' && id.startsWith(prefix)) {
          const n = parseInt(id.slice(prefix.length), 10);
          if (Number.isFinite(n) && n > max) max = n;
        }
      }
    }
    counters[prefix] = Math.max(counters[prefix] || 0, max);
  };
  scan('n', [nodes, links]);
  scan('l', [nodes, links]);
  scan('t', [texts]);
  scan('r', [regions]);
};

/* ---------- 字符串 ---------- */
U.escHtml = (s) => String(s == null ? '' : s)
  .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
  .replace(/"/g, '&quot;').replace(/'/g, '&#39;');

U.escXml = (s) => String(s == null ? '' : s)
  .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
  .replace(/"/g, '&quot;').replace(/'/g, '&#39;').replace(/\n/g, '&#10;').replace(/\r/g, '')
  // XML 1.0 非法字符剔除，防导出文件被 Visio / lxml 判非良构而拒开整包：
  // 控制字符 + U+FFFE/U+FFFF（CSV 里塞一个 \uFFFF 就能让 .vsdx 报废）。
  // 注意：**不能**整段剔除 \uD800-\uDFFF——那会把正常 emoji 的代理对两半都删掉；
  // 落单代理项已由下游 TextEncoder / Buffer 的 UTF-8 编码替换为 U+FFFD，无需在此处理。
  .replace(/[\x00-\x08\x0B\x0C\x0E-\x1F\uFFFE\uFFFF]/g, '');

U.truncate = (s, n) => {
  s = String(s == null ? '' : s).trim();
  if (!s) return '';
  if (s.length <= n) return s;
  // 尽量按字符截断
  const cut = s.slice(0, n - 1);
  return cut + '…';
};

U.clamp = (v, a, b) => Math.max(a, Math.min(b, v));

/* ---------- 带宽 / 速率显示（监控中心「接口流量」与「性能」页共用；纯函数可单测） ---------- */
/** 小数位收敛并去掉无意义的尾随 0：4.294967295 → 4.29，10.0 → 10 */
const fmtNum = (n, d) => String(Number(Number(n).toFixed(d)));
/** 标称带宽 → 紧凑字符串。RFC 3635/2863：ifSpeed 上限 4294967295，≥4.29Gbps 的链路一律报该哨兵值
 *  （直除会显示成「4.294967295 G」，既难看也不准确）；采集侧已尽量换成 ifHighSpeed，这里再兜一层。 */
U.fmtSpeed = (bps) => {
  const v = Number(bps);
  if (!Number.isFinite(v) || v <= 0) return '—';
  if (Math.round(v) === 4294967295) return '≥4.29 G'; // 精确等哨兵（32 位 gauge 上限）；10Gbps=1e10 不该命中
  if (v >= 1e9) return fmtNum(v / 1e9, 2) + ' G';
  if (v >= 1e6) return fmtNum(v / 1e6, 1) + ' M';
  if (v >= 1e3) return fmtNum(v / 1e3, 1) + ' K';
  return Math.round(v) + ' bps';
};
/** 实时速率（bps） → 紧凑字符串；无数据返回「—」（首采样尚未有差值时即为此） */
U.fmtBps = (v) => {
  const n = Number(v);
  if (v == null || !Number.isFinite(n) || n < 0) return '—';
  if (n >= 1e9) return fmtNum(n / 1e9, 2) + ' Gbps';
  if (n >= 1e6) return fmtNum(n / 1e6, 1) + ' Mbps';
  if (n >= 1e3) return fmtNum(n / 1e3, 1) + ' Kbps';
  return Math.round(n) + ' bps';
};

U.fmtSize = (n) => {
  n = Number(n) || 0;
  if (n < 1024) return n + ' B';
  if (n < 1024 * 1024) return (n / 1024).toFixed(1) + ' KB';
  if (n < 1024 * 1024 * 1024) return (n / 1024 / 1024).toFixed(1) + ' MB';
  return (n / 1024 / 1024 / 1024).toFixed(1) + ' GB';
};
const fmtDateValid = (d) => d instanceof Date && Number.isFinite(d.getTime());
U.fmtDateTime = (d) => {
  if (d == null) d = new Date();
  else if (!fmtDateValid(d)) return '—'; // Invalid Date 会输出 NaN-NaN-NaN…（并进入文件名/界面）
  const p2 = (n) => String(n).padStart(2, '0');
  return d.getFullYear() + '-' + p2(d.getMonth() + 1) + '-' + p2(d.getDate())
    + ' ' + p2(d.getHours()) + ':' + p2(d.getMinutes()) + ':' + p2(d.getSeconds());
};
U.fmtDate = (d) => {
  if (d == null) d = new Date();
  else if (!fmtDateValid(d)) return '—';
  const p = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}_${p(d.getHours())}${p(d.getMinutes())}`;
};

/* ---------- 接口流量周期报表（纯函数，Node 测试可调用） ---------- */
/** 接口流量采样历史 → 周期报表（TopN 接口）。
 *  hist: [{ts, ifs:[{i, n, oper, in, out, speed}]}]（in/out 为 bps 速率，null = 首采样尚无差值）
 *  opts: {topN(默认 10, 1~100), sinceTs(只统计该时刻之后的采样，默认 0 = 全部)}
 *  返回 {ok, sampleCount, from, to, ifaces:[{i, n, samples, upSamples, upPct, inAvg, inMax, outAvg, outMax, utilMax, speed}]}
 *  排序按峰值总流量（max(inMax,outMax)）降序；utilMax 为收发方向带宽利用率峰值百分比
 *  （speed 取该接口最近一次非空标称值，无标称带宽则 null——不拿 1G 假设冒充）。 */
U.ifTrafficReport = (hist, opts) => {
  opts = opts || {};
  const topNRaw = parseInt(opts.topN, 10);
  const topN = (topNRaw >= 1 && topNRaw <= 100) ? topNRaw : 10;
  const sinceTs = Number(opts.sinceTs) > 0 ? Number(opts.sinceTs) : 0;
  const arr = (Array.isArray(hist) ? hist : []).filter(s => s && Number(s.ts) > 0 && (!sinceTs || Number(s.ts) >= sinceTs));
  const byIf = new Map();
  let from = 0, to = 0;
  for (const sm of arr) {
    const ts = Number(sm.ts);
    if (!from || ts < from) from = ts;
    if (ts > to) to = ts;
    for (const f of (sm.ifs || [])) {
      if (!f || !Number.isFinite(Number(f.i))) continue;
      const k = Number(f.i);
      let it = byIf.get(k);
      if (!it) { it = { i: k, n: '', samples: 0, upSamples: 0, inSum: 0, inN: 0, inMax: null, outSum: 0, outN: 0, outMax: null, speed: 0 }; byIf.set(k, it); }
      it.samples++;
      if (f.oper === 'up') it.upSamples++;
      if (f.n) it.n = String(f.n);                     // 接口名取最近一次非空（改名跟最新）
      const spd = Number(f.speed);
      if (Number.isFinite(spd) && spd > 0) it.speed = spd;
      for (const dir of ['in', 'out']) {
        if (f[dir] == null) continue;                  // 首采样无差值（null）：不计入均值/峰值，也不当 0
        const v = Number(f[dir]);
        if (!Number.isFinite(v) || v < 0) continue;
        it[dir + 'Sum'] += v; it[dir + 'N']++;
        if (it[dir + 'Max'] == null || v > it[dir + 'Max']) it[dir + 'Max'] = v;
      }
    }
  }
  const avg = (sum, n) => (n > 0 ? Math.round(sum / n) : null);
  const ifaces = [...byIf.values()].map(it => ({
    i: it.i, n: it.n || ('if' + it.i), samples: it.samples, upSamples: it.upSamples,
    upPct: it.samples ? Math.round(it.upSamples / it.samples * 1000) / 10 : null,
    inAvg: avg(it.inSum, it.inN), inMax: it.inMax,
    outAvg: avg(it.outSum, it.outN), outMax: it.outMax,
    speed: it.speed || null,
    utilMax: (it.speed > 0) ? Math.round(Math.max(it.inMax || 0, it.outMax || 0) / it.speed * 1000) / 10 : null
  })).sort((a, b) => Math.max(b.inMax || 0, b.outMax || 0) - Math.max(a.inMax || 0, a.outMax || 0)
    || String(a.n).localeCompare(String(b.n), 'zh', { numeric: true }));
  return { ok: true, sampleCount: arr.length, from, to, ifaces: ifaces.slice(0, topN) };
};

/* ---------- ZIP 打包（无压缩 STORE，UTF-8 文件名，供批量导出配置） ---------- */
U.zipFiles = (files) => {
  files = (Array.isArray(files) ? files : []).filter(f => f && typeof f.name === 'string' && f.name.length > 0);
  // 条目名安全校验（zip-slip 生成面防护）：拒绝路径穿越（..）、反斜杠、绝对路径、盘符、NUL
  files = files.filter(f => {
    const n = f.name;
    if (n.indexOf('..') >= 0) return false;
    if (n.indexOf('\\') >= 0) return false;
    if (n.indexOf('\u0000') >= 0) return false;
    if (n.startsWith('/')) return false;
    if (/^[a-zA-Z]:/.test(n)) return false;
    return true;
  });
  const crcTable = (() => {
    const t = new Uint32Array(256);
    for (let i = 0; i < 256; i++) {
      let c = i;
      for (let k = 0; k < 8; k++) c = (c & 1) ? (0xEDB88320 ^ (c >>> 1)) : (c >>> 1);
      t[i] = c >>> 0;
    }
    return t;
  })();
  const crc32 = (buf) => {
    let c = 0xFFFFFFFF;
    for (let i = 0; i < buf.length; i++) c = crcTable[(c ^ buf[i]) & 0xFF] ^ (c >>> 8);
    return (c ^ 0xFFFFFFFF) >>> 0;
  };
  const enc = (s) => new TextEncoder().encode(s);
  const parts = [];
  const central = [];
  let offset = 0;
  for (const f of files) {
    const nameBuf = enc(f.name);
    const dataBuf = enc(String(f.content == null ? '' : f.content));
    const crc = crc32(dataBuf);
    const lh = new Uint8Array(30);
    const dv = new DataView(lh.buffer);
    dv.setUint32(0, 0x04034b50, true);
    dv.setUint16(4, 20, true);
    dv.setUint16(6, 0x0800, true);  // UTF-8 文件名
    dv.setUint16(8, 0, true);       // STORE
    dv.setUint32(14, crc, true);
    dv.setUint32(18, dataBuf.length, true);
    dv.setUint32(22, dataBuf.length, true);
    dv.setUint16(26, nameBuf.length, true);
    parts.push(lh, nameBuf, dataBuf);
    const ch = new Uint8Array(46);
    const cdv = new DataView(ch.buffer);
    cdv.setUint32(0, 0x02014b50, true);
    cdv.setUint16(4, 20, true);     // version made by
    cdv.setUint16(6, 20, true);     // version needed（旧实现误写成 0x0800）
    cdv.setUint16(8, 0x0800, true); // UTF-8 文件名标志位（中央目录缺它，部分解压工具按 OEM 代码页读成乱码）
    cdv.setUint16(10, 0, true);     // STORE
    cdv.setUint32(16, crc, true);
    cdv.setUint32(20, dataBuf.length, true);
    cdv.setUint32(24, dataBuf.length, true);
    cdv.setUint16(28, nameBuf.length, true);
    cdv.setUint32(42, offset, true);
    central.push(ch, nameBuf);
    offset += 30 + nameBuf.length + dataBuf.length;
  }
  const cdStart = offset;
  let cdSize = 0;
  for (const c of central) cdSize += c.length;
  const eocd = new Uint8Array(22);
  const edv = new DataView(eocd.buffer);
  edv.setUint32(0, 0x06054b50, true);
  edv.setUint16(8, files.length, true);
  edv.setUint16(10, files.length, true);
  edv.setUint32(12, cdSize, true);
  edv.setUint32(16, cdStart, true);
  const total = offset + cdSize + 22;
  const all = new Uint8Array(total);
  let pos = 0;
  for (const part of [...parts, ...central, eocd]) { all.set(part, pos); pos += part.length; }
  return all;
};

/* ---------- 下载 ---------- */
U.download = (filename, blob) => {
  const a = document.createElement('a');
  a.href = URL.createObjectURL(blob);
  a.download = filename;
  document.body.appendChild(a);
  a.click();
  setTimeout(() => { URL.revokeObjectURL(a.href); a.remove(); }, 800);
};

/* ---------- 文件读取：自动识别 UTF-8 / GBK ---------- */
U.decodeBytes = (buf) => {
  const bytes = new Uint8Array(buf);
  try {
    return new TextDecoder('utf-8', { fatal: true }).decode(bytes);
  } catch (e) {
    try { return new TextDecoder('gbk').decode(bytes); }
    catch (e2) { return new TextDecoder('utf-8').decode(bytes); }
  }
};

U.readFile = (file) => new Promise((resolve, reject) => {
  const fr = new FileReader();
  fr.onload = () => resolve({ name: file.name, buffer: fr.result });
  fr.onerror = () => reject(fr.error);
  fr.readAsArrayBuffer(file);
});

/* ---------- CSV 解析（RFC4180 子集，支持引号/换行） ---------- */
U.detectDelim = (text) => {
  const first = text.slice(0, 4000);
  let best = ','; let bestScore = 0;
  for (const d of [',', '\t', ';']) {
    // 按出现总次数计票（而非「含该分隔符的行数」）：100 行各 1 个逗号不应压过 99 行各 10 个分号
    let score = 0;
    for (const line of first.split(/[\n\r]+/)) {
      for (const ch of line) if (ch === d) score++;
    }
    if (score > bestScore) { bestScore = score; best = d; }
  }
  return best;
};

U.parseCSV = (text) => {
  text = text.replace(/^\uFEFF/, '');
  if (!text.trim()) return [];
  const delim = U.detectDelim(text);
  const rows = [];
  let row = [], field = '', q = false;
  const pushF = () => { row.push(field); field = ''; };
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (q) {
      if (c === '"') {
        if (text[i + 1] === '"') { field += '"'; i++; }
        else q = false;
      } else field += c;
    } else if (c === '"' && field === '') {
      q = true;
    } else if (c === delim) {
      pushF();
    } else if (c === '\n' || c === '\r') {
      if (c === '\r' && text[i + 1] === '\n') i++;
      pushF();
      rows.push(row); row = [];
    } else field += c;
  }
  if (field !== '' || row.length) { pushF(); rows.push(row); }
  return rows;
};

/* ---------- 单元格公式注入防护（Excel/CSV 打开时以 = + - @ 开头会被当公式执行） ---------- */
U.sanitizeCell = (v) => {
  v = v == null ? '' : String(v);
  // 先剔除前导空白/零宽不换行空格/零宽空格再判定：Excel 打开时先 trim 再判定公式，
  // 故 " =1+1"、"\u200B=1+1"（\s 不含 \u200B）都能绕过前缀防护
  const t = v.replace(/^[\s\uFEFF\u200B\u200C\u200D\u2060]+/, '');
  return /^[=+\-@]/.test(t) ? "'" + v : v;
};

/* ---------- CSV 构建（Excel 兼容：带 BOM + 引号转义 + 公式注入防护） ---------- */
U.buildCSV = (rows, opts) => {
  opts = opts || {};
  const delim = opts.delim || ',';
  // 判定加引号的条件必须包含实际分隔符：按 ; / \t 分隔导出时，字段值本身含该字符
  // 却不加引号，导出文件再解析会列错位
  const escRe = new RegExp('["\\r\\n' + String(delim).replace(/[.*+?^${}()|[\]\\]/g, '\\$&') + ']');
  const esc = (v) => {
    v = U.sanitizeCell(v);
    return escRe.test(v) ? '"' + v.replace(/"/g, '""') + '"' : v;
  };
  return '\uFEFF' + rows.map(r => r.map(esc).join(delim)).join('\r\n');
};

/* ---------- 几何 ---------- */
// 从节点中心 (cx,cy) 指向 (ox,oy)，与矩形边框的交点
U.anchorPoint = (cx, cy, hw, hh, ox, oy) => {
  const dx = ox - cx, dy = oy - cy;
  if (dx === 0 && dy === 0) return { x: cx, y: cy };
  let t = Infinity;
  if (dx !== 0) t = Math.min(t, hw / Math.abs(dx));
  if (dy !== 0) t = Math.min(t, hh / Math.abs(dy));
  t = Math.min(t, 1);
  return { x: cx + dx * t, y: cy + dy * t };
};

U.dist = (x1, y1, x2, y2) => Math.hypot(x2 - x1, y2 - y1);

U.pointSegDist = (px, py, x1, y1, x2, y2) => {
  const dx = x2 - x1, dy = y2 - y1;
  const l2 = dx * dx + dy * dy;
  if (l2 === 0) return U.dist(px, py, x1, y1);
  let t = ((px - x1) * dx + (py - y1) * dy) / l2;
  t = U.clamp(t, 0, 1);
  return U.dist(px, py, x1 + dx * t, y1 + dy * t);
};

// 平行链路偏移 + 两端标签定位。返回每个 link 的完整几何：
// { x1,y1,x2,y2, labelA:{x,y,text}, labelB:{x,y,text}, mid:{x,y,text}, side }
U.linkGeom = (nodes, links, opts) => {
  const byId = {};
  for (const n of nodes) byId[n.id] = n;
  // 按无向设备对分组，同一对设备的多条链路做垂直偏移
  const groups = new Map();
  const keyOf = (a, b) => (a < b ? a + '|' + b : b + '|' + a);
  for (const l of links) {
    const k = keyOf(l.a, l.b);
    if (!groups.has(k)) groups.set(k, []);
    groups.get(k).push(l);
  }
  const out = {};
  for (const [k, g] of groups) {
    const [ia, ib] = k.split('|');
    const na = byId[ia], nb = byId[ib];
    if (!na || !nb) continue;
    const cxa = na.x + na.w / 2, cya = na.y + na.h / 2;
    const cxb = nb.x + nb.w / 2, cyb = nb.y + nb.h / 2;
    let dx = cxb - cxa, dy = cyb - cya;
    const len = Math.hypot(dx, dy) || 1;
    const ux = dx / len, uy = dy / len;
    const px = -uy, py = ux; // 垂直单位向量
    const kk = g.length;
    g.forEach((l, i) => {
      const off = (i - (kk - 1) / 2) * 16;
      const p1 = U.anchorPoint(cxa, cya, na.w / 2, na.h / 2, cxb, cyb);
      const p2 = U.anchorPoint(cxb, cyb, nb.w / 2, nb.h / 2, cxa, cya);
      const x1 = p1.x + px * off, y1 = p1.y + py * off;
      const x2 = p2.x + px * off, y2 = p2.y + py * off;
      const labA = (l.aIf || '').trim(), labB = (l.bIf || '').trim();
      const ipA = (l.aIp || '').trim(), ipB = (l.bIp || '').trim();
      const t1 = 0.16, t2 = 0.84;
      // 正交（直角）走线：经中转竖直段连接两锚点；平行链路的中转段随序号偏移。
      // 两锚点近等高时退化为直线（pts=null）。x1/y1/x2/y2 始终为端点（消费方兼容）。
      let pts = null;
      if (opts && opts.ortho) {
        const mx = (p1.x + p2.x) / 2 + px * off;
        if (Math.abs(p1.y - p2.y) >= 2) pts = [[x1, y1], [mx, y1], [mx, y2], [x2, y2]];
      }
      out[l.id] = {
        x1, y1, x2, y2, pts,
        labelA: {
          x: x1 + (x2 - x1) * t1 + px * 12,
          y: y1 + (y2 - y1) * t1 + py * 12,
          text: U.truncate([labA, ipA].filter(Boolean).join('  '), 30),
          anchor: 'start'
        },
        labelB: {
          x: x1 + (x2 - x1) * t2 - px * 12,
          y: y1 + (y2 - y1) * t2 - py * 12,
          text: U.truncate([labB, ipB].filter(Boolean).join('  '), 30),
          anchor: 'end'
        },
        mid: {
          x: (x1 + x2) / 2 + px * 8,
          y: (y1 + y2) / 2 + py * 8,
          text: String(l.bw || '').trim() ? U.truncate(String(l.bw), 16) : '',
          anchor: 'middle'
        }
      };
    });
  }
  return out;
};

/* ---------- 设备类型配色与图标 ---------- */
U.TYPES = {
  router:   { key: 'router',   label: '路由器', c1: '#4338ca', c2: '#6366f1', stroke: '#3730a3' },
  switch:   { key: 'switch',   label: '交换机', c1: '#0f766e', c2: '#14b8a6', stroke: '#115e59' },
  firewall: { key: 'firewall', label: '防火墙', c1: '#c2410c', c2: '#f97316', stroke: '#9a3412' },
  server:   { key: 'server',   label: '服务器', c1: '#6d28d9', c2: '#8b5cf6', stroke: '#5b21b6' },
  pc:       { key: 'pc',       label: '终端',   c1: '#0369a1', c2: '#0ea5e9', stroke: '#075985' },
  cloud:    { key: 'cloud',    label: '云/外网', c1: '#334155', c2: '#64748b', stroke: '#1e293b' },
  other:    { key: 'other',    label: '其他',   c1: '#4b5563', c2: '#6b7280', stroke: '#374151' }
};
U.TYPE_ORDER = ['router', 'switch', 'firewall', 'server', 'pc', 'cloud', 'other'];

U.typeOf = (name) => {
  const s = String(name || '').toLowerCase();
  if (/云|internet|互联网|cloud/.test(s)) return 'cloud';
  // 裸缩写一律加边界约束（前后不能是英文字母）：rt/sw/srv/pc/fw 会把 PortChannel1、answer、
  // support、rpc、nfwd-gw 这类普通词误判类型（rt 已修，此处同口径补齐 fw/sw/srv/pc）
  if (/防火|(?:^|[^a-z])fw(?![a-z])|firewall/.test(s)) return 'firewall';
  if (/路由|router|rtr|(?:^|[^a-z])rt(?![a-z])/.test(s)) return 'router';
  if (/交换|switch|(?:^|[^a-z])sw(?![a-z])/.test(s)) return 'switch';
  if (/服务|server|(?:^|[^a-z])srv(?![a-z])/.test(s)) return 'server';
  if (/(?:^|[^a-z])pc(?![a-z])|终端|主机|电脑|计算机|办公|client|host|打印机|print/.test(s)) return 'pc';
  return 'other';
};

/* ============ 自定义设备类型 ============ */
U.CUSTOM_KEY = 'nettopo.customTypes';
U.OVERRIDE_KEY = 'nettopo.typeOverrides';
U.PALETTE = ['#0ea5e9', '#10b981', '#e11d48', '#f59e0b', '#8b5cf6', '#14b8a6', '#ec4899', '#84cc16', '#f97316', '#06b6d4'];
U.customTypes = []; // {key, label, c1, c2, stroke, img}
U.typeOverrides = {}; // { key: { c1?, c2?, img? } }  —— 内置/自定义类型均可覆盖颜色与图片

U.loadCustomTypes = () => {
  try {
    const raw = localStorage.getItem(U.CUSTOM_KEY);
    if (raw) U.customTypes = JSON.parse(raw);
    const ov = localStorage.getItem(U.OVERRIDE_KEY);
    if (ov) U.typeOverrides = JSON.parse(ov);
    const cleaned = U.sanitizeTypeData(U.typeOverrides, U.customTypes);
    U.typeOverrides = cleaned.overrides;
    U.customTypes = cleaned.customTypes;
  } catch (e) {
    // localStorage 损坏/配额异常：不留痕地清空会让用户多年自定义类型无提示归零，
    // 且下次保存还会把空值写回（不可恢复）。至少留下可排查的痕迹
    console.warn('自定义类型数据加载失败，已重置为空：', e);
    U.customTypes = []; U.typeOverrides = {};
  }
};
U.saveCustomTypes = () => {
  try { localStorage.setItem(U.CUSTOM_KEY, JSON.stringify(U.customTypes)); } catch (e) { /* 超限时忽略 */ }
};
U.saveTypeOverrides = () => {
  try { localStorage.setItem(U.OVERRIDE_KEY, JSON.stringify(U.typeOverrides)); } catch (e) { /* 超限时忽略 */ }
};

/* ---------- 类型数据安全校验（防止恶意工程/本地存储注入 HTML/SVG） ---------- */
U.isValidColor = (v) => typeof v === 'string' && /^#[0-9a-fA-F]{6}$/.test(v);
/* 图片 dataURL 白名单：data:image MIME + 纯 base64 字符载荷 + 总长上限。
 * 前缀正则之外必须限定载荷字符集——否则 '……base64,QUFB" onerror="x' 会穿透前缀校验（R4/F-2）。
 * opts.svg=true 用于节点级图标（编辑器允许上传 SVG，渲染面为 image/href 安全上下文）。 */
U.MAX_IMG_CHARS = 1500 * 1024;
// 两种 MIME 白名单预编译：sanitizeGraph 逐节点清洗都会调到这里，现场 new RegExp 是纯浪费
U._IMG_RE = /^data:image\/(?:png|jpe?g|gif|webp);base64,[A-Za-z0-9+/=\s]*$/i;
U._IMG_RE_SVG = /^data:image\/(?:png|jpe?g|gif|webp|svg\+xml);base64,[A-Za-z0-9+/=\s]*$/i;
U.isValidImg = (v, opts) => {
  if (v === '') return true;
  if (typeof v !== 'string' || v.length > U.MAX_IMG_CHARS) return false;
  return ((opts && opts.svg) ? U._IMG_RE_SVG : U._IMG_RE).test(v);
};

/* ---------- 机房平面图底图 ----------
 * 与设备图标同一套校验口径（data:image + 纯 base64 载荷），但上限放宽到 6MB：平面图普遍比图标大。
 * 图片以 base64 存进工程文件，所以体积必须有硬上限——否则一张几 MB 的扫描图能让每个自动备份
 * 都变成几十 MB。超限时导入直接拒绝并给出明确提示（不静默压缩、不静默截断）。 */
U.MAX_UNDERLAY_CHARS = 6 * 1024 * 1024;
U.sanitizeUnderlay = (u) => {
  if (!u || typeof u !== 'object') return null;
  const url = typeof u.dataUrl === 'string' ? u.dataUrl : '';
  if (!url || url.length > U.MAX_UNDERLAY_CHARS) return null;
  if (!/^data:image\/(?:png|jpe?g|gif|webp|svg\+xml);base64,[A-Za-z0-9+/=\s]*$/i.test(url)) return null;
  const num = (v, d) => { const n = Number(v); return Number.isFinite(n) ? n : d; };
  const clamp = (v, lo, hi) => Math.max(lo, Math.min(hi, v));
  return {
    dataUrl: url,
    name: String(u.name == null ? '' : u.name).slice(0, 60),
    x: clamp(num(u.x, 0), -1e6, 1e6),
    y: clamp(num(u.y, 0), -1e6, 1e6),
    w: clamp(num(u.w, 1200), 40, 1e6),
    h: clamp(num(u.h, 800), 40, 1e6),
    opacity: clamp(num(u.opacity, 0.85), 0.05, 1),
    locked: !!u.locked,
    visible: u.visible !== false,
    adjust: !!u.adjust
  };
};
/* ---------- 交互式拓扑 HTML 导出 ----------
 * 把当前拓扑导成一个**自包含单文件 HTML**：内嵌 SVG + 点击设备/连线看详情（类型/管理地址/型号/版本/
 * 接口/备注/监控状态）。发给同事不用装软件、离线可看，是唯一能扩大用户面的导出形式。
 * 全部内容本地内联（无外链、无 CDN、无 eval），所有文本转义后再拼——导出件同样要防注入。 */
U.buildInteractiveHtml = (opt) => {
  const o = opt || {};
  const nodes = Array.isArray(o.nodes) ? o.nodes : [];
  const links = Array.isArray(o.links) ? o.links : [];
  const regions = Array.isArray(o.regions) ? o.regions : [];
  const status = o.monitorStatus || {};
  const esc = U.escHtml;
  const M = 40;
  let minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity;
  for (const r of regions) { minX = Math.min(minX, r.x); minY = Math.min(minY, r.y); maxX = Math.max(maxX, r.x + r.w); maxY = Math.max(maxY, r.y + r.h); }
  for (const n of nodes) { minX = Math.min(minX, n.x); minY = Math.min(minY, n.y); maxX = Math.max(maxX, n.x + n.w); maxY = Math.max(maxY, n.y + n.h); }
  if (!isFinite(minX)) { minX = 0; minY = 0; maxX = 800; maxY = 600; }
  const W = Math.ceil(maxX - minX + M * 2), H = Math.ceil(maxY - minY + M * 2);
  const X = (v) => Math.round(v - minX + M), Y = (v) => Math.round(v - minY + M);
  const byId = new Map(nodes.map(n => [n.id, n]));
  // 节点→链路邻接表：每节点全量 filter(links) 是 O(N×L)，大拓扑导出明显变慢
  const linksOf = new Map();
  for (const n of nodes) linksOf.set(n.id, []);
  for (const l of links) {
    if (linksOf.has(l.a)) linksOf.get(l.a).push(l);
    if (linksOf.has(l.b) && l.b !== l.a) linksOf.get(l.b).push(l);
  }
  /** @type {Record<string, any>} */
  const T = U.TYPES || {};
  const statusOf = (id) => {
    const s = status[id];
    if (!s) return null;
    const st = s.state || '';
    const color = st === 'monitoring' ? '#22c55e' : ((st === 'offline' || st === 'error' || st === 'alert') ? '#ef4444' : '#f59e0b');
    return { text: String(s.text || st).slice(0, 200), color };
  };
  const regionSvg = regions.map(r => `<g><rect x="${X(r.x)}" y="${Y(r.y)}" width="${Math.round(r.w)}" height="${Math.round(r.h)}" rx="14" fill="${esc(r.color || '#6366f1')}" fill-opacity="0.06" stroke="${esc(r.color || '#6366f1')}" stroke-opacity="0.5" stroke-dasharray="6 5"/><text x="${X(r.x) + 10}" y="${Y(r.y) + 18}" font-size="13" fill="${esc(r.color || '#6366f1')}">${esc(r.name || '区域')}</text></g>`).join('');
  const linkSvg = links.map(l => {
    const a = byId.get(l.a), b = byId.get(l.b);
    if (!a || !b) return '';
    const x1 = X(a.x + a.w / 2), y1 = Y(a.y + a.h / 2), x2 = X(b.x + b.w / 2), y2 = Y(b.y + b.h / 2);
    const bw = U.normalizeBw(l.bw);
    const color = bw ? U.bwColor(bw) : '#94a3b8';
    const label = [l.aIf, l.bIf].filter(Boolean).join(' ⇄ ');
    return `<g class="lk" data-a="${esc(a.name)}" data-b="${esc(b.name)}" data-if="${esc(label)}" data-bw="${bw ? esc(U.formatBw(bw)) : ''}" data-note="${esc(l.note || '')}">`
      + `<line x1="${x1}" y1="${y1}" x2="${x2}" y2="${y2}" stroke="${color}" stroke-width="2"${l.inferred ? ' stroke-dasharray="5 5"' : ''}/>`
      + `<text x="${(x1 + x2) / 2}" y="${(y1 + y2) / 2 - 4}" font-size="11" fill="#64748b" text-anchor="middle">${esc(label)}</text></g>`;
  }).join('');
  const nodeSvg = nodes.map(n => {
    const tp = T[n.type] || T.other || { c1: '#4b5563', stroke: '#374151', label: '其他' };
    const st = statusOf(n.id);
    const ifs = (linksOf.get(n.id) || []).map(l => {
      const other = byId.get(l.a === n.id ? l.b : l.a);
      const mine = l.a === n.id ? l.aIf : l.bIf;
      const ip = l.a === n.id ? l.aIp : l.bIp;
      return (mine || '') + (ip ? ' ' + ip : '') + ' → ' + ((other && other.name) || '?');
    });
    return `<g class="nd" data-name="${esc(n.name)}" data-type="${esc(tp.label || n.type || '其他')}"`
      + ` data-mgmt="${esc(U.nodeMgmts(n).join('、') || n.mgmt || '')}" data-model="${esc(n.model || '')}" data-os="${esc(n.osver || '')}"`
      + ` data-note="${esc(n.note || '')}" data-status="${esc(st ? st.text : '')}" data-status-color="${esc(st ? st.color : '')}"`
      + ` data-ifs="${esc(ifs.join('；'))}">`
      + `<rect x="${X(n.x)}" y="${Y(n.y)}" width="${Math.round(n.w)}" height="${Math.round(n.h)}" rx="12" fill="${esc(tp.c1)}" stroke="${esc(tp.stroke || tp.c1)}" stroke-width="1.5"/>`
      + `<text x="${X(n.x + n.w / 2)}" y="${Y(n.y + n.h / 2) + 5}" font-size="13" fill="#fff" text-anchor="middle">${esc(n.name)}</text>`
      + (st ? `<circle cx="${X(n.x + n.w) - 9}" cy="${Y(n.y) + 9}" r="5" fill="${esc(st.color)}"/>` : '')
      + `</g>`;
  }).join('');
  const title = String(o.title || '网络拓扑图').slice(0, 80);
  const ver = String(o.appVersion || '').slice(0, 24);
  return `<!DOCTYPE html>
<html lang="zh-CN"><head><meta charset="utf-8"/><meta name="viewport" content="width=device-width,initial-scale=1"/>
<title>${esc(title)}</title>
<style>
 body{margin:0;font:14px/1.6 "Microsoft YaHei",system-ui,sans-serif;color:#0f172a;background:#f8fafc}
 header{padding:12px 18px;border-bottom:1px solid #e2e8f0;background:#fff}
 h1{font-size:17px;margin:0 0 2px} .meta{color:#64748b;font-size:12px}
 main{display:flex;height:calc(100vh - 62px)} #cv{flex:1;overflow:auto;background:#fff}
 #side{width:320px;border-left:1px solid #e2e8f0;padding:14px 16px;overflow:auto;background:#fff}
 .nd{cursor:pointer} .nd:hover rect{filter:brightness(1.12)}
 .lk{cursor:pointer} .lk:hover line{stroke-width:4}
 #side h2{font-size:14px;margin:0 0 8px} #side dl{margin:0;font-size:12.5px} #side dt{color:#64748b;margin-top:8px} #side dd{margin:2px 0 0;word-break:break-all}
 .dot{display:inline-block;width:8px;height:8px;border-radius:50%;margin-right:6px}
 .hint{color:#94a3b8;font-size:12.5px}
</style></head><body>
<header><h1>${esc(title)}</h1><div class="meta">生成时间 ${esc(new Date().toLocaleString('zh-CN'))}　设备 ${nodes.length} 台 · 链路 ${links.length} 条${ver ? '　由 NetTopo ' + esc(ver) + ' 导出' : ''}　（自包含单文件，离线可看；点击设备或连线查看详情）</div></header>
<main><div id="cv"><svg xmlns="http://www.w3.org/2000/svg" width="${W}" height="${H}" viewBox="0 0 ${W} ${H}"><rect width="${W}" height="${H}" fill="#ffffff"/>${regionSvg}${linkSvg}${nodeSvg}</svg></div>
<aside id="side"><h2>详情</h2><div id="info" class="hint">点击画布上的设备或连线查看详情。</div></aside></main>
<script>
(function(){
  var info = document.getElementById('info');
  function esc(s){ return String(s == null ? '' : s).replace(/[&<>"']/g, function(c){ return ({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'})[c]; }); }
  function row(k, v){ return v ? '<dt>' + k + '</dt><dd>' + v + '</dd>' : ''; }
  function show(el){
    var d = el.dataset, html = '';
    if (el.classList.contains('nd')) {
      html = '<h2>' + esc(d.name) + '</h2><dl>'
        + row('类型', esc(d.type)) + row('管理地址', esc(d.mgmt)) + row('型号', esc(d.model)) + row('软件版本', esc(d.os))
        + (d.status ? '<dt>监控状态</dt><dd><span class="dot" style="background:' + esc(d.statusColor) + '"></span>' + esc(d.status) + '</dd>' : '')
        + row('接口', esc(d.ifs)) + row('备注', esc(d.note)) + '</dl>';
    } else {
      html = '<h2>' + esc(d.a) + ' ⇄ ' + esc(d.b) + '</h2><dl>' + row('接口', esc(d.if)) + row('带宽', esc(d.bw)) + row('备注', esc(d.note)) + '</dl>';
    }
    info.innerHTML = html;
  }
  var all = document.querySelectorAll('.nd,.lk');
  for (var i = 0; i < all.length; i++) all[i].addEventListener('click', function(){ show(this); });
})();
</script>
</body></html>`;
};

/* 清洗 typeOverrides / customTypes：剔除非法颜色与图片，避免拼入 innerHTML/SVG 时注入 */
U.sanitizeTypeData = (overrides, customTypes) => {
  const SAFE_KEY = /^[A-Za-z0-9_-]{1,64}$/;
  // 原型键名能通过「普通字符串」正则但会命中原型 setter（__proto__ 赋值改写对象原型而非自有属性）；
  // Object.prototype 的方法名一并拒绝：自定义类型 key='toString' 之类会撞图标查表的继承键
  const DANGEROUS_KEYS = new Set(['__proto__', 'constructor', 'prototype', 'toString', 'valueOf', 'hasOwnProperty', 'isPrototypeOf']);
  const ov = {};
  for (const [key, o] of Object.entries(overrides || {})) {
    if (!SAFE_KEY.test(key)) continue; // 非法 key 直接丢弃，避免拼入 HTML/SVG 属性
    if (DANGEROUS_KEYS.has(key)) continue;
    if (!o || typeof o !== 'object') continue;
    const clean = {};
    if (U.isValidColor(o.c1)) { clean.c1 = o.c1; clean.c2 = U.isValidColor(o.c2) ? o.c2 : o.c1; clean.stroke = U.isValidColor(o.stroke) ? o.stroke : o.c1; }
    if (U.isValidImg(o.img)) clean.img = o.img;
    if (Object.keys(clean).length) ov[key] = clean;
  }
  const arr = Array.isArray(customTypes) ? customTypes.filter(t => t && typeof t === 'object') : [];
  const known = new Set(U.TYPE_ORDER);
  for (const t of arr) {
    const k = typeof t.key === 'string' ? t.key : '';
    if (SAFE_KEY.test(k) && !DANGEROUS_KEYS.has(k)) known.add(k);
  }
  let seq = 1;
  const ct = arr.map(t => {
    if (typeof t.label !== 'string') return null;
    let key = (typeof t.key === 'string' && SAFE_KEY.test(t.key) && !DANGEROUS_KEYS.has(t.key) && !U.TYPE_ORDER.includes(t.key)) ? t.key : null;
    if (!key) { do { key = 'ct' + (seq++); } while (known.has(key)); known.add(key); }
    const clean = { key, label: t.label.slice(0, 64), c1: t.c1, c2: t.c2 || t.c1, stroke: t.stroke || t.c1, img: '' };
    if (!U.isValidColor(clean.c1)) clean.c1 = U.PALETTE[0];
    if (!U.isValidColor(clean.c2)) clean.c2 = clean.c1;
    if (!U.isValidColor(clean.stroke)) clean.stroke = clean.c1;
    if (U.isValidImg(t.img)) clean.img = t.img; else clean.img = '';
    return clean;
  }).filter(Boolean);
  return { overrides: ov, customTypes: ct };
};

/* ---------- 厂商 SNMP 参数预设（CPU / 内存采集） ----------
 * 语义（monitor.js 的 _collectPerf 按此换算，纯函数 cpuPctOf/memPctOf）：
 *   cpuMode 'direct'    → OID 值即利用率百分比（华为/华三/思科/Juniper/飞塔…）
 *   cpuMode 'idle100'   → OID 值是无负载占比（Linux UCD ssCpuIdle）→ CPU% = 100 − 值
 *   memMode 'percent'   → memUsed 值即占用百分比（华为/华三 entity-ext、Juniper、飞塔）
 *   memMode 'usedfree'  → 已用/(已用+空闲)×100（思科字节型）
 *   memMode 'totalavail'→ (总量−可用)/总量×100（Linux UCD memTotalReal/memAvailReal）
 * 表型 OID 一律填**基础前缀**（不带实例号）：monitor 的 snmpGetValue 在 GET 未命中时自动
 * GETNEXT 取子树首个实例，因此前缀形式对「标量 .0」与「表列 .idx」两种设备都成立。
 * verified 标注置信度：lab = 已在本仓 FRR 真机实验室实测取到有效值（含换算结果）；
 * doc = 按厂商公开 MIB 填写，不同型号/固件版本可能不同，面板已提示先 snmpwalk 核对。
 * 只填企业号的厂商仅用于「按 sysObjectID 识别厂商」，不给出未经核实的 OID。 */
U.SNMP_VENDORS = [
  { key: 'huawei', label: '华为 VRP / CE 系列（百分比型）', enterprise: 2011, verified: 'lab',
    cpu: { oid: '1.3.6.1.4.1.2011.5.25.31.1.1.1.1.5', mode: 'direct' },
    mem: { oid: '1.3.6.1.4.1.2011.5.25.31.1.1.1.1.7', mode: 'percent' } },
  { key: 'h3c', label: '华三 H3C Comware V7（百分比型）', enterprise: 25506, verified: 'doc',
    cpu: { oid: '1.3.6.1.4.1.25506.2.6.1.1.1.1.8', mode: 'direct' },
    mem: { oid: '1.3.6.1.4.1.25506.2.6.1.1.1.1.9', mode: 'percent' } },
  { key: 'cisco', label: '思科 IOS / IOS-XE（内存为字节型 used+free）', enterprise: 9, verified: 'lab',
    cpu: { oid: '1.3.6.1.4.1.9.2.1.58', mode: 'direct' },
    mem: { oid: '1.3.6.1.4.1.9.9.48.1.1.1.5', freeOid: '1.3.6.1.4.1.9.9.48.1.1.1.6', mode: 'usedfree' } },
  { key: 'ucd', label: 'Linux / net-snmp UCD（总量+可用）', enterprise: 2021, verified: 'lab',
    cpu: { oid: '1.3.6.1.4.1.2021.11.11.0', mode: 'idle100' },
    mem: { oid: '1.3.6.1.4.1.2021.4.5.0', freeOid: '1.3.6.1.4.1.2021.4.6.0', mode: 'totalavail' } },
  { key: 'juniper', label: 'Juniper Junos（百分比型）', enterprise: 2636, verified: 'doc',
    cpu: { oid: '1.3.6.1.4.1.2636.3.1.13.1.8', mode: 'direct' },
    mem: { oid: '1.3.6.1.4.1.2636.3.1.13.1.11', mode: 'percent' } },
  { key: 'fortinet', label: '飞塔 FortiGate（百分比型）', enterprise: 12356, verified: 'doc',
    cpu: { oid: '1.3.6.1.4.1.12356.101.4.1.3.0', mode: 'direct' },
    mem: { oid: '1.3.6.1.4.1.12356.101.4.1.4.0', mode: 'percent' } },
  /* 锐捷按公开 RG-PLATFORMCOMMON-MIB 预填（未经真机逐一核验，面板提示先用 snmpwalk 核对）；
   * 其余厂商仅按企业号识别（不给 OID 预设，避免给出未经核实的值）：面板会提示按设备手册填写 */
  { key: 'ruijie', label: '锐捷 Ruijie RGOS（RG-PLATFORMCOMMON-MIB，百分比型）', enterprise: 4881, verified: 'doc',
    cpu: { oid: '1.3.6.1.4.1.4881.1.1.1.1.1.4.0', mode: 'direct' },
    mem: { oid: '1.3.6.1.4.1.4881.1.1.1.1.1.7.0', mode: 'percent' } },
  { key: 'zte', label: '中兴 ZTE ZXR（需按手册填 OID）', enterprise: 3902, verified: 'none' },
  { key: 'arista', label: 'Arista EOS（需按手册填 OID）', enterprise: 30065, verified: 'none' },
  { key: 'hpe', label: 'HPE / Aruba（需按手册填 OID）', enterprise: 11, verified: 'none' },
  { key: 'extreme', label: 'Extreme（需按手册填 OID）', enterprise: 1916, verified: 'none' },
  { key: 'paloalto', label: 'Palo Alto PAN-OS（需按手册填 OID）', enterprise: 25461, verified: 'none' },
  { key: 'mikrotik', label: 'MikroTik RouterOS（需按手册填 OID）', enterprise: 14988, verified: 'none' },
  { key: 'f5', label: 'F5 BIG-IP（需按手册填 OID）', enterprise: 3375, verified: 'none' }
];

/** 按企业号取该条厂商定义；找不到返回 null */
U.snmpVendorByEnterprise = (n) => U.SNMP_VENDORS.find(v => v.enterprise === Number(n)) || null;
/** SNMP v3 认证协议选项（与 js/snmp-v3.js 的 AUTH_ALGOS 同集合）：
 *  新固件普遍禁用弱算法——真机实测华为 S6700（YunShan OS V600R025C10SPC500）对 v2c 与 SHA-1 都回
 *  `Error: This algorithm is insecure … install feature-software WEAKEA`，只有 SHA-2 档免装弱加密特性。
 *  故 SHA-2 放前面并按「推荐」标注；弱算法保留（兼容老设备）但注明新固件可能需要放开。 */
U.V3_AUTH_OPTIONS = [
  { v: 'sha2-256', label: 'SHA-2 256（推荐，新固件默认档）' },
  { v: 'sha2-512', label: 'SHA-2 512' },
  { v: 'sha2-384', label: 'SHA-2 384' },
  { v: 'sha2-224', label: 'SHA-2 224' },
  { v: 'sha', label: 'SHA-1（弱，新固件可能要求装 WEAKEA）' },
  { v: 'md5', label: 'MD5（弱，新固件可能要求装 WEAKEA）' }
];
U.V3_AUTH_PROTOS = U.V3_AUTH_OPTIONS.map(o => o.v);
/** 按 key 取厂商定义 */
U.snmpVendorByKey = (k) => U.SNMP_VENDORS.find(v => v.key === String(k || '')) || null;

/** 从 sysObjectID / sysDescr 识别厂商（SNMP 识别结果回填面板用）。
 *  先用标准 sysObjectID 的企业号（最可靠）；缺失或非标准时按 sysDescr 关键词兜底
 *  （同一厂商不同型号未必带标准企业号，如各类「Linux 服务器」） */
U.snmpVendorOf = (objectId, descr) => {
  const m = String(objectId == null ? '' : objectId).match(/^\.?1\.3\.6\.1\.4\.1\.(\d+)/);
  if (m) { const v = U.snmpVendorByEnterprise(m[1]); if (v) return v; }
  const d = String(descr == null ? '' : descr).toLowerCase();
  /** @type {Array<[string, RegExp]>} */
  const KW = [
    ['huawei', /huawei|versatile routing|\bvrp\b/],
    ['h3c', /h3c|comware|hp comware/],
    ['cisco', /cisco|ios[ -]?xe|ios software|cat9k|nexus/],
    ['juniper', /juniper|junos/],
    ['fortinet', /fortigate|fortinet/],
    ['ruijie', /ruijie|\brgos\b/],
    ['zte', /\bzte\b|zxr|zxros/],
    ['arista', /arista|\beos\b/],
    ['ucd', /linux|net-snmp|ubuntu|debian|centos|red hat/]
  ];
  for (const [key, re] of KW) if (re.test(d)) return U.snmpVendorByKey(key);
  return null;
};

/* 文本框可用字体白名单（防止工程文件注入任意字体名/样式串） */
U.TEXT_FONTS = ['Microsoft YaHei', 'SimSun', 'SimHei', 'DengXian', 'KaiTi', 'Arial', 'Consolas', 'Georgia', 'Times New Roman'];

/* id 白名单与危险键（sanitizeGraph / sanitizeRegions 共用）：
 * 原型键名（__proto__ 等）可通过 SAFE_ID 但会命中原型 setter（赋值改写原型而非自有属性，干扰下游 byId 映射） */
const SAFE_ID = /^[A-Za-z0-9_-]{1,64}$/;
const BAD_ID = new Set(['__proto__', 'constructor', 'prototype']);
const idOk = (s, used) => SAFE_ID.test(s) && !BAD_ID.has(s) && !used.has(s);

/* 清洗工程图数据：保证节点/连线/文本框字段类型正确（防缺失字段、NaN 坐标、畸形数据） */
U.sanitizeGraph = (nodes, links, texts) => {
  const num = (v, d) => { const n = Number(v); return Number.isFinite(n) ? n : d; };
  const coord = (v, d) => Math.max(-1e6, Math.min(1e6, num(v, d))); // 坐标钳制，防超大坐标几何 DoS
  const str = (v) => typeof v === 'string' ? v : String(v == null ? '' : v);
  // 掩码位清洗：0-32 整数，否则回退 24（与 vlans.mask 口径一致）
  const maskBitsOf = (v) => { const n = parseInt(v, 10); return Number.isFinite(n) && n >= 0 && n <= 32 ? n : 24; };
  const usedN = new Set(), usedL = new Set(), usedT = new Set();
  const fresh = (prefix, used) => { let id; do { id = U.uid(prefix); } while (used.has(id)); used.add(id); return id; };
  const idMap = new Map(); // 旧 id -> 新 id（仅在不合法/重复时记录）
  const cleanNodes = (Array.isArray(nodes) ? nodes : []).map(n => {
    if (!n || typeof n !== 'object') return null;
    const oldId = str(n.id);
    const id = idOk(oldId, usedN) ? oldId : fresh('n', usedN);
    usedN.add(id);
    // 记录旧 id → 新 id；重复 id 以首个为准（后续重复的旧 id 不再覆盖）
    if (!idMap.has(oldId)) idMap.set(oldId, id);
    const rawType = typeof n.type === 'string' ? n.type : '';
    return {
      id, name: str(n.name).slice(0, 200),
      // 原型键（constructor/toString…）能过 SAFE_ID 但会命中原型链，与 id 的 BAD_ID 口径对齐
      type: (SAFE_ID.test(rawType) && !BAD_ID.has(rawType)) ? rawType : 'other',
      vendor: str(n.vendor).slice(0, 64), // 设备级图标：内置 key 或图片 dataURL
      icon: (typeof n.icon === 'string' && U.NODE_ICON_KEYS.includes(n.icon)) ? n.icon
        : (U.isValidImg(n.icon, { svg: true }) ? n.icon : ''), // 设备级图标：内置 key 或白名单 dataURL（与 isValidImg 同口径）
      x: coord(n.x, 0), y: coord(n.y, 0),
      // 宽高与坐标同口径双向钳制：只钳下限时 w:1e300 之类的畸形数据能通过清洗，画布/导出几何异常
      w: Math.max(Math.min(num(n.w, U.NODE_W), 1e5), 40), h: Math.max(Math.min(num(n.h, U.NODE_H), 1e5), 24),
      // 手动缩放标志：置位后改名/管理地址变化不再自动改写宽高（右键「恢复自适应尺寸」可清除）
      sized: n.sized === true,
      // 规划态标记（规划中 / 尚未实施）：随工程保存；画布用琥珀色虚线区分，规划核对据此列出待核对项
      plan: n.plan === true,
      mgmt: str(n.mgmt).slice(0, 200), note: str(n.note).slice(0, 2000), web: U.normalizeWebUrl(n.web) || '',
      model: str(n.model).slice(0, 64), osver: str(n.osver).slice(0, 64), // 设备型号 / 软件版本（资产清单；SNMP 识别可自动回填版本）
      fields: U.cleanNodeFields(n.fields), // 自定义字段值（责任人/部门/资产编号/维保到期/机柜/U 位…）
      mgmts: (Array.isArray(n.mgmts) ? n.mgmts : []).map(str).filter(Boolean).slice(0, 20).map(s => s.slice(0, 200)),
      // 三层 VLAN 接口（interface vlan）：[{id, ip}]，最多 32 个
      vlans: (Array.isArray(n.vlans) ? n.vlans : []).map(v => {
        if (!v || typeof v !== 'object') return null;
        const id = str(v.id).trim().slice(0, 16);
        const ip = str(v.ip).trim().slice(0, 64);
        const m = parseInt(v.mask, 10);
        return (id && ip) ? { id, ip, mask: Number.isFinite(m) && m >= 0 && m <= 32 ? m : 24 } : null;
      }).filter(Boolean).slice(0, 32)
    };
  }).filter(Boolean);
  const nodeIds = new Set(cleanNodes.map(n => n.id));
  const cleanLinks = (Array.isArray(links) ? links : []).map(l => {
    if (!l || typeof l !== 'object') return null;
    const oldId = str(l.id);
    const id = idOk(oldId, usedL) ? oldId : fresh('l', usedL);
    usedL.add(id);
    const a = idMap.get(str(l.a)) || str(l.a);
    const b = idMap.get(str(l.b)) || str(l.b);
    if (!nodeIds.has(a) || !nodeIds.has(b)) return null; // 引用不存在/非法的节点则丢弃
    const vlanModeOf = (v) => (v === 'access' || v === 'trunk' || v === 'hybrid') ? v : '';
    // 字符串字段统一限长：20MB 恶意工程可携超长文本拖慢渲染/存储（转义正确，无 XSS，纯 DoS 面）
    return {
      id, a, b, aIf: str(l.aIf).slice(0, 64), aIp: str(l.aIp).slice(0, 64), bIf: str(l.bIf).slice(0, 64), bIp: str(l.bIp).slice(0, 64), bw: str(l.bw).slice(0, 32), note: str(l.note).slice(0, 500),
      // 链路聚合组（同名 = 同一聚合组，如 Eth-Trunk1；空 = 普通链路）
      agg: str(l.agg).trim().slice(0, 32),
      // 二层接口 / VLAN 配置 / 掩码位（生成配置时使用）
      aL2: !!l.aL2, bL2: !!l.bL2,
      aVlan: str(l.aVlan).trim().slice(0, 16), bVlan: str(l.bVlan).trim().slice(0, 16),
      aVlanMode: vlanModeOf(l.aVlanMode), bVlanMode: vlanModeOf(l.bVlanMode),
      // 掩码位与 vlans.mask 同口径钳制 0-32：越界值导出回读会被对端钳成 24，掩码静默漂移
      aMask: maskBitsOf(l.aMask), bMask: maskBitsOf(l.bMask),
      // SNMP 二层推断出来的链路：inferred 标记随工程保存，画布以虚线与实测（LLDP/CDP）链路区分。
      // 不做进白名单的话，清洗（合并/导入/打开工程都会走）会把标记静默抹掉——推断结果就冒充实测结果了
      plan: l.plan === true,
      inferred: !!l.inferred,
      inferredBy: str(l.inferredBy).slice(0, 32),
      evidence: str(l.evidence).slice(0, 200)
    };
  }).filter(Boolean);
  const cleanTexts = (Array.isArray(texts) ? texts : []).map(t => {
    if (!t || typeof t !== 'object') return null;
    const oldId = str(t.id);
    const id = idOk(oldId, usedT) ? oldId : fresh('t', usedT);
    usedT.add(id);
    return {
      id, x: coord(t.x, 0), y: coord(t.y, 0),
      w: Math.max(Math.min(num(t.w, 220), 1e5), 40), h: Math.max(Math.min(num(t.h, 56), 1e5), 24),
      text: str(t.text).slice(0, 10000), font: U.TEXT_FONTS.includes(str(t.font)) ? str(t.font) : 'Microsoft YaHei',
      size: Math.max(Math.min(num(t.size, 16), 200), 8),
      color: U.isValidColor(t.color) ? t.color : '#1e293b',
      bold: !!t.bold, italic: !!t.italic,
      align: ['left', 'center', 'right'].includes(t.align) ? t.align : 'left',
      bg: U.isValidColor(t.bg) ? t.bg : ''
    };
  }).filter(Boolean);
  return { nodes: cleanNodes, links: cleanLinks, texts: cleanTexts };
};

/* 区域分组容器清洗（工程/备份回读）：id 白名单、名称限长、坐标钳制、颜色白名单。
 * 区域为几何容器（设备是否属于某区域由设备中心点是否落在框内决定，不存成员表）。 */
U.sanitizeRegions = (regions) => {
  const num = (v, d) => { const n = Number(v); return Number.isFinite(n) ? n : d; };
  const SAFE_ID = /^[A-Za-z0-9_-]{1,64}$/;
  const used = new Set();
  return (Array.isArray(regions) ? regions : []).map(r => {
    if (!r || typeof r !== 'object') return null;
    const oldId = typeof r.id === 'string' ? r.id : '';
    let id = idOk(oldId, used) ? oldId : null;
    if (!id) { do { id = U.uid('r'); } while (used.has(id)); }
    used.add(id);
    return {
      id,
      name: String(r.name == null ? '' : r.name).trim().slice(0, 64) || '区域',
      x: Math.max(-1e6, Math.min(1e6, num(r.x, 0))),
      y: Math.max(-1e6, Math.min(1e6, num(r.y, 0))),
      w: Math.min(Math.max(num(r.w, 480), 60), 1e6),
      h: Math.min(Math.max(num(r.h, 320), 60), 1e6),
      color: U.isValidColor(r.color) ? r.color : '#6366f1'
    };
  }).filter(Boolean);
};

/* 修改类型颜色（内置/自定义均可） */
U.setTypeColor = (key, c1, c2) => {
  if (!/^#[0-9a-fA-F]{6}$/.test(String(c1 || ''))) return; // 仅接受 #rrggbb
  const o = U.typeOverrides[key] || (U.typeOverrides[key] = {});
  if (c1) { o.c1 = c1; o.c2 = c2 || c1; o.stroke = shade(c1, -0.18); }
  U.saveTypeOverrides();
};

/* 设置 / 清除类型图片（内置/自定义均可） */
U.setTypeImage = (key, img) => {
  const o = U.typeOverrides[key] || (U.typeOverrides[key] = {});
  if (img) o.img = img;
  else delete o.img;
  U.saveTypeOverrides();
};

/* 简单颜色加深（用于描边） */
function shade(hex, f) {
  const v = parseInt(hex.slice(1), 16);
  const c = (x) => Math.round(U.clamp(x + x * f, 0, 255));
  return '#' + [c(v >> 16 & 255), c(v >> 8 & 255), c(v & 255)]
    .map(x => x.toString(16).padStart(2, '0')).join('');
}

U.addCustomType = (label, img) => {
  // 删除中间类型后 length+1 可能与已有 key 冲突，循环找不冲突的序号
  const keys = new Set(U.customTypes.map(t => t.key));
  let seq = U.customTypes.length + 1;
  let key = 'ct' + seq;
  while (keys.has(key)) { seq++; key = 'ct' + seq; }
  const c = U.PALETTE[U.customTypes.length % U.PALETTE.length];
  const t = { key, label: String(label || '').trim(), c1: c, c2: c, stroke: c, img: img || '' };
  U.customTypes.push(t);
  U.saveCustomTypes();
  return t;
};

U.removeCustomType = (key) => {
  U.customTypes = U.customTypes.filter(t => t.key !== key);
  delete U.typeOverrides[key];
  U.saveCustomTypes();
  U.saveTypeOverrides();
};

/* 取类型（内置或自定义 + 用户覆盖），未知回退 other。
 *  取值必须查**自有属性**：U.TYPES['constructor'] 会返回 Object 构造函数（truthy），
 *  U.typeOverrides['constructor'] 同理——工程文件里的 type:"constructor" 会让节点类型退化成
 *  {label:undefined}（画布文字变 "undefined"、渐变引用失效），与 BAD_ID 只拦 id 的口径不一致。 */
const hasOwn = (o, k) => Object.prototype.hasOwnProperty.call(o || {}, k);
U.getType = (key) => {
  const base = (hasOwn(U.TYPES, key) ? U.TYPES[key] : null) || U.customTypes.find(t => t.key === key) || U.TYPES.other;
  const ov = hasOwn(U.typeOverrides, key) ? U.typeOverrides[key] : null;
  if (!ov) return base;
  return {
    key: base.key,
    label: base.label,
    c1: ov.c1 || base.c1,
    c2: ov.c2 || base.c2,
    stroke: ov.stroke || base.stroke,
    img: ov.img != null ? ov.img : (base.img || '')
  };
};

/* 全部类型选项 [{key,label}]：内置 + 自定义 */
U.typeList = () => U.TYPE_ORDER.map(k => ({ key: k, label: U.TYPES[k].label }))
  .concat(U.customTypes.map(t => ({ key: t.key, label: t.label })));

/* 图片文件 → 96×96 cover 裁切的 PNG dataURL（控制 localStorage 体积） */
U.imageToDataURL = (file) => new Promise((resolve, reject) => {
  const fr = new FileReader();
  fr.onload = () => {
    const img = new Image();
    img.onload = () => {
      // onload 内同步异常（如无固有尺寸的 SVG 让 scale=Infinity 后 drawImage 抛错）
      // 必须接住并 reject：否则 Promise 永远挂起，调用方（图标上传）无任何反馈
      try {
        const S = 96;
        const c = document.createElement('canvas');
        c.width = S; c.height = S;
        const ctx = c.getContext('2d');
        // 无固有尺寸（img.width=0）时回退 1：与 svgDataUrlToPng 同口径
        const scale = Math.max(S / (img.width || S), S / (img.height || S)) || 1;
        const w = (img.width || S) * scale, h = (img.height || S) * scale;
        ctx.drawImage(img, (S - w) / 2, (S - h) / 2, w, h);
        resolve(c.toDataURL('image/png'));
      } catch (e) { reject(e); }
    };
    img.onerror = () => reject(new Error('图片解析失败'));
    img.src = /** @type {string} */ (fr.result);
  };
  fr.onerror = () => reject(fr.error);
  fr.readAsDataURL(file);
});

/* SVG dataURL → PNG dataURL（96×96，供 VSDX 等只接受位图的导出链路光栅化）。
 * 画布渲染 SVG 原样可用，但 VSDX 的 Foreign 图片形状仅支持位图格式，否则图标在导出中被静默丢弃。
 * 解析失败返回 null（调用方回退为不带图标导出）。 */
U.svgDataUrlToPng = (dataUrl) => new Promise((resolve) => {
  try {
    const img = new Image();
    img.onload = () => {
      try {
        const S = 96;
        const c = document.createElement('canvas');
        c.width = S; c.height = S;
        const ctx = c.getContext('2d');
        const scale = Math.max(S / img.width, S / img.height) || 1;
        const w = (img.width || S) * scale, h = (img.height || S) * scale;
        ctx.drawImage(img, (S - w) / 2, (S - h) / 2, w, h);
        resolve(c.toDataURL('image/png'));
      } catch (e) { resolve(null); }
    };
    img.onerror = () => resolve(null);
    img.src = String(dataUrl);
  } catch (e) { resolve(null); }
});

/* ---------- SVG 图标（24×24，stroke 风格） ---------- */
const I = {
  upload: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round"><path d="M12 16V4m0 0l-4.5 4.5M12 4l4.5 4.5"/><path d="M4 15v3.5A1.5 1.5 0 0 0 5.5 20h13a1.5 1.5 0 0 0 1.5-1.5V15"/></svg>',
  wand: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round"><path d="M4 20L15.5 8.5M13 5l2-2 3 3-2 2"/><path d="M6 8l-1.5 1.5L6 11l1.5-1.5L6 8zM16 15l-1.5 1.5L16 18l1.5-1.5L16 15zM20 6l-1 1 1 1 1-1-1-1z"/></svg>',
  node: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round"><rect x="5" y="7" width="14" height="10" rx="2.5"/><circle cx="9" cy="12" r="1.1" fill="currentColor" stroke="none"/><circle cx="13" cy="12" r="1.1" fill="currentColor" stroke="none"/><path d="M16.5 12h2M2 12h1.5M20.5 12H22"/></svg>',
  link: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round"><path d="M10 13a5 5 0 0 0 7.5.5l2-2a5 5 0 0 0-7-7l-1.1 1.1"/><path d="M14 11a5 5 0 0 0-7.5-.5l-2 2a5 5 0 0 0 7 7l1.1-1.1"/></svg>',
  trash: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round"><path d="M4 7h16M10 4h4M6.5 7l1 13h9l1-13M10 11v5M14 11v5"/></svg>',
  layout: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round"><circle cx="5" cy="6" r="2.2"/><circle cx="19" cy="6" r="2.2"/><circle cx="12" cy="18" r="2.2"/><path d="M6.8 7.4l3.6 8.8M17.2 7.4l-3.6 8.8M7.2 6h9.6"/></svg>',
  fit: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round"><path d="M9 3H4v5M15 3h5v5M9 21H4v-5M15 21h5v-5"/><path d="M8.5 12h7" stroke-dasharray="1.5 2.5"/></svg>',
  undo: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round"><path d="M9 7L4 12l5 5"/><path d="M4 12h10a6 6 0 0 1 6 6v1"/></svg>',
  redo: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round"><path d="M15 7l5 5-5 5"/><path d="M20 12H10a6 6 0 0 0-6 6v1"/></svg>',
  csv: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round"><path d="M13 3H6a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V9l-7-6z"/><path d="M13 3v6h6"/><path d="M8 14h2.5M8 17h2.5M14 14.5l3 4.5M17 14.5l-3 4.5"/></svg>',
  xlsx: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round"><path d="M13 3H6a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V9l-7-6z"/><path d="M13 3v6h6"/><path d="M8.5 14l3 3.5M11.5 14l-3 3.5"/></svg>',
  visio: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round"><path d="M14 3H6a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V9l-6-6z"/><path d="M14 3v6h6"/><path d="M9.5 14l2.5 4M14.5 14l-2.5 4M8 14h1.5M12 18h.5M16.5 14h-1.5"/></svg>',
  moon: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round"><path d="M20.5 14.5A8.5 8.5 0 0 1 9.5 3.5a8.5 8.5 0 1 0 11 11z"/></svg>',
  sun: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round"><circle cx="12" cy="12" r="4.2"/><path d="M12 2.5v2.2M12 19.3v2.2M4.9 4.9l1.6 1.6M17.5 17.5l1.6 1.6M2.5 12h2.2M19.3 12h2.2M4.9 19.1l1.6-1.6M17.5 6.5l1.6-1.6"/></svg>',
  help: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round"><circle cx="12" cy="12" r="9"/><path d="M9.3 9a2.8 2.8 0 0 1 5.4 1c0 1.8-2.7 2.2-2.7 3.7"/><circle cx="12" cy="17.2" r=".4" fill="currentColor" stroke="none"/></svg>',
  search: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round"><circle cx="11" cy="11" r="6.5"/><path d="M20.5 20.5L16 16"/></svg>',
  panel: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round"><path d="M3 6h18M3 12h12M3 18h18M18 9v6M21 12h-3"/></svg>',
  edit: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round"><path d="M4 20l4.5-1L20 7.5a2.1 2.1 0 0 0-3-3L5.5 16 4 20z"/><path d="M14.5 6l3 3"/></svg>',
  locate: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round"><circle cx="12" cy="12" r="3"/><path d="M12 2.5v4M12 17.5v4M2.5 12h4M17.5 12h4"/></svg>',
  close: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round"><path d="M6 6l12 12M18 6L6 18"/></svg>',
  pdf: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round"><path d="M14 3H6a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V9l-6-6z"/><path d="M14 3v6h6"/><path d="M9 13l1.5 4 1.5-4M8 17h5"/></svg>',
  fileplus: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round"><path d="M14 3H6a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V9l-6-6z"/><path d="M14 3v6h6"/><path d="M12 13v5M9.5 15.5h5"/></svg>',
  tag: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round"><path d="M3 12V5a2 2 0 0 1 2-2h7l9 9-9 9-9-9z"/><circle cx="8.5" cy="8.5" r="1.4" fill="currentColor" stroke="none"/></svg>',
  image: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round"><rect x="3.5" y="4.5" width="17" height="15" rx="2.5"/><circle cx="9" cy="10" r="1.6"/><path d="M4 18l5-5 3.5 3.5L16 13l4 4"/></svg>',
  save: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round"><path d="M5 4h11l3 3v13H5z"/><path d="M8 4v5h8V4M8 20v-6h8v6"/></svg>',
  folder: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round"><path d="M3 6.5A1.5 1.5 0 0 1 4.5 5h4l2 2.5h9A1.5 1.5 0 0 1 21 9v8.5a1.5 1.5 0 0 1-1.5 1.5h-15A1.5 1.5 0 0 1 3 17.5v-11z"/></svg>',
  shield: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round"><path d="M12 3l7 3v5c0 4.6-2.9 7.6-7 9-4.1-1.4-7-4.4-7-9V6l7-3z"/><path d="M9 12l2.2 2.2L15.5 9.5"/></svg>',
  caret: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round" stroke-linejoin="round"><path d="M6 9l6 6 6-6"/></svg>',
  download: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round"><path d="M12 4v11m0 0l-4.5-4.5M12 15l4.5-4.5"/><path d="M4 19h16"/></svg>',
  copy: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round"><rect x="9" y="9" width="11" height="11" rx="2.5"/><path d="M5 15H4.5A1.5 1.5 0 0 1 3 13.5v-9A1.5 1.5 0 0 1 4.5 3h9A1.5 1.5 0 0 1 15 4.5V5"/></svg>',
  eye: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round"><path d="M2.5 12S6 5.5 12 5.5 21.5 12 21.5 12 18 18.5 12 18.5 2.5 12 2.5 12z"/><circle cx="12" cy="12" r="3"/></svg>',
  layers: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round"><path d="M12 3l9 5-9 5-9-5 9-5z"/><path d="M3 13l9 5 9-5"/></svg>',
  code: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round"><path d="M8.5 7L4 12l4.5 5M15.5 7L20 12l-4.5 5M13.5 4l-3 16"/></svg>',
  list: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round"><path d="M9 6h11M9 12h11M9 18h11"/><circle cx="4.5" cy="6" r="1.2" fill="currentColor" stroke="none"/><circle cx="4.5" cy="12" r="1.2" fill="currentColor" stroke="none"/><circle cx="4.5" cy="18" r="1.2" fill="currentColor" stroke="none"/></svg>',
  git: '<svg viewBox=\"0 0 24 24\" fill=\"none\" stroke=\"currentColor\" stroke-width=\"1.9\" stroke-linecap=\"round\" stroke-linejoin=\"round\"><circle cx=\"6\" cy=\"6\" r=\"2.4\"/><circle cx=\"18\" cy=\"6\" r=\"2.4\"/><circle cx=\"6\" cy=\"18\" r=\"2.4\"/><path d=\"M8.2 7.4v9.2M15.8 7.4v9.2M8.4 6h7.2M6 8.4v7.2M18 8.4v7.2\"/></svg>',
  clock: '<svg viewBox=\"0 0 24 24\" fill=\"none\" stroke=\"currentColor\" stroke-width=\"1.9\" stroke-linecap=\"round\" stroke-linejoin=\"round\"><circle cx=\"12\" cy=\"12\" r=\"9\"/><path d=\"M12 7v5l3.5 2\"/></svg>',
  archive: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round"><rect x="3.5" y="7.5" width="17" height="11" rx="2"/><path d="M3.5 7.5v-2h17v2M9.5 12h5"/></svg>',
  terminal: '<svg viewBox=\"0 0 24 24\" fill=\"none\" stroke=\"currentColor\" stroke-width=\"1.9\" stroke-linecap=\"round\" stroke-linejoin=\"round\"><rect x=\"3\" y=\"4.5\" width=\"18\" height=\"15\" rx=\"2.5\"/><path d=\"M6.5 9.5l3 2.5-3 2.5\"/><path d=\"M12 14.5h5.5\"/></svg>',
  web: '<svg viewBox=\"0 0 24 24\" fill=\"none\" stroke=\"currentColor\" stroke-width=\"1.9\" stroke-linecap=\"round\" stroke-linejoin=\"round\"><circle cx=\"12\" cy=\"12\" r=\"9\"/><path d=\"M3 12h18M12 3c2.5 2.5 3.8 5.6 3.8 9s-1.3 6.5-3.8 9c-2.5-2.5-3.8-5.6-3.8-9S9.5 5.5 12 3z\"/></svg>',
  about: '<svg viewBox=\"0 0 24 24\" fill=\"none\" stroke=\"currentColor\" stroke-width=\"1.9\" stroke-linecap=\"round\" stroke-linejoin=\"round\"><circle cx=\"12\" cy=\"12\" r=\"9\"/><path d=\"M12 11v5.5\"/><circle cx=\"12\" cy=\"7.8\" r=\"1.1\" fill=\"currentColor\" stroke=\"none\"/></svg>',
  pulse: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round"><path d="M3 12h4l2.5-6 4 12 2.5-6h5"/></svg>'
};
I.grid = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round"><rect x="3.5" y="3.5" width="7" height="7" rx="1.5"/><rect x="13.5" y="3.5" width="7" height="7" rx="1.5"/><rect x="3.5" y="13.5" width="7" height="7" rx="1.5"/><rect x="13.5" y="13.5" width="7" height="7" rx="1.5"/></svg>';
I.tray = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round"><path d="M4 14.5V5.5A1.5 1.5 0 0 1 5.5 4h13A1.5 1.5 0 0 1 20 5.5v9"/><path d="M4 14.5a3.5 3.5 0 0 0 3.5 3.5h9a3.5 3.5 0 0 0 3.5-3.5"/><path d="M9 14.5h6"/></svg>';
I.doc = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round"><path d="M6 3.5h8L18.5 8v12a1.5 1.5 0 0 1-1.5 1.5h-11A1.5 1.5 0 0 1 4.5 20v-15A1.5 1.5 0 0 1 6 3.5z"/><path d="M14 3.5V8h4.5"/><path d="M8.5 13h7M8.5 16.5h7"/></svg>';
I.router = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round"><rect x="3.5" y="10" width="17" height="6" rx="3"/><path d="M8.5 10V7.5h7V10"/><path d="M12 7.5V4.5"/><circle cx="7" cy="13" r=".9" fill="currentColor" stroke="none"/><circle cx="10.5" cy="13" r=".9" fill="currentColor" stroke="none"/><circle cx="14" cy="13" r=".9" fill="currentColor" stroke="none"/><path d="M17.5 13h1.5"/></svg>';
I.switch = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round"><rect x="3.5" y="7.5" width="17" height="9" rx="2"/><circle cx="7" cy="12" r=".9" fill="currentColor" stroke="none"/><circle cx="10.5" cy="12" r=".9" fill="currentColor" stroke="none"/><circle cx="14" cy="12" r=".9" fill="currentColor" stroke="none"/><path d="M17.5 12h1.5"/><path d="M7 7.5V4.5M12 7.5V4.5M17 7.5V4.5"/></svg>';
I.firewall = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round"><path d="M12 3.5l6.5 2.6v4.8c0 4.3-2.6 7.6-6.5 9.1-3.9-1.5-6.5-4.8-6.5-9.1V6.1z"/><path d="M9.5 11.5l1.8 1.8 3.4-3.6"/></svg>';
I.server = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round"><rect x="4" y="3.5" width="16" height="5.5" rx="1.5"/><rect x="4" y="10.5" width="16" height="5.5" rx="1.5"/><rect x="4" y="17.5" width="16" height="3.5" rx="1.5"/><circle cx="7.5" cy="6.2" r=".8" fill="currentColor" stroke="none"/><circle cx="7.5" cy="13.2" r=".8" fill="currentColor" stroke="none"/><circle cx="7.5" cy="19.2" r=".8" fill="currentColor" stroke="none"/><path d="M16.5 5.5h2M16.5 12.5h2M16.5 18.5h2"/></svg>';
I.pc = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round"><rect x="3.5" y="4.5" width="17" height="11" rx="1.5"/><path d="M9 19.5h6M12 15.5v4"/><path d="M6.5 8h11"/></svg>';
I.cloud = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round"><path d="M7.2 17.5a4.3 4.3 0 0 1-.7-8.55 5.6 5.6 0 0 1 10.7-1.25 4.1 4.1 0 0 1-.5 8.16z"/><path d="M9 13.5l2.2 2.2L16 10.5"/></svg>';
I.other = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round"><circle cx="12" cy="12" r="8.5"/><path d="M9.8 9.3a2.4 2.4 0 0 1 4.5 1.1c0 1.6-2.3 2.1-2.3 3.6"/><path d="M12 17.2h.01"/></svg>';
/* 告警铃铛（告警等级与提示音菜单项）：等级越高声音越急，图标只做入口标识 */
I.bell = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round"><path d="M6.5 10a5.5 5.5 0 0 1 11 0c0 4 1.5 5.5 1.5 5.5H5S6.5 14 6.5 10z"/><path d="M10 18.2a2.2 2.2 0 0 0 4 0"/></svg>';
/* 状态反馈图标（toast / 校验用）：圆勾、警告三角、信息圆 */
I.ok = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round"><circle cx="12" cy="12" r="9"/><path d="M8 12.2l2.6 2.6L16.2 9"/></svg>';
I.warn = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round"><path d="M12 3.6L22 20H2z"/><path d="M12 9.2v4.8"/><circle cx="12" cy="17.2" r=".7" fill="currentColor" stroke="none"/></svg>';
I.info = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round"><circle cx="12" cy="12" r="9"/><path d="M12 11v5.2"/><circle cx="12" cy="7.8" r=".9" fill="currentColor" stroke="none"/></svg>';
U.ICONS = I;

/* 节点可用图标 key（设备级自定义图标选择器） */
U.NODE_ICON_KEYS = ['router', 'switch', 'firewall', 'server', 'pc', 'cloud', 'other', 'ap', 'camera', 'printer', 'nas'];
U.NODE_ICON_LABELS = {
  router: '路由器', switch: '交换机', firewall: '防火墙', server: '服务器',
  pc: '终端', cloud: '云/外网', other: '其他', ap: '无线AP', camera: '摄像头', printer: '打印机', nas: '存储NAS'
};
/* 补充的节点图标（与 U.ICONS 同一集合，供渲染器取用） */
U.ICONS.ap = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round"><path d="M12 18.5v.01"/><path d="M7.5 15a6.4 6.4 0 0 1 9 0"/><path d="M4.9 11.6a10.9 10.9 0 0 1 14.2 0"/><path d="M2.4 8a15.4 15.4 0 0 1 19.2 0"/></svg>';
U.ICONS.camera = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round"><path d="M3 8.5A1.5 1.5 0 0 1 4.5 7H7l1.4-2.2A1.5 1.5 0 0 1 9.6 4h4.8a1.5 1.5 0 0 1 1.2.8L17 7h2.5A1.5 1.5 0 0 1 21 8.5v9A1.5 1.5 0 0 1 19.5 19h-15A1.5 1.5 0 0 1 3 17.5z"/><circle cx="12" cy="13" r="3.2"/></svg>';
U.ICONS.printer = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round"><path d="M7 8V4.5A1.5 1.5 0 0 1 8.5 3h7A1.5 1.5 0 0 1 17 4.5V8"/><rect x="3.5" y="8" width="17" height="8" rx="2"/><path d="M7 15.5h10v4.5a1.5 1.5 0 0 1-1.5 1.5h-7A1.5 1.5 0 0 1 7 20z"/><circle cx="17.5" cy="12" r=".9" fill="currentColor" stroke="none"/></svg>';
U.ICONS.nas = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round"><rect x="3" y="4" width="18" height="10" rx="2"/><path d="M3 15h18v4a1.5 1.5 0 0 1-1.5 1.5h-15A1.5 1.5 0 0 1 3 19z"/><circle cx="7" cy="9" r="1.1" fill="currentColor" stroke="none"/><circle cx="11" cy="9" r="1.1" fill="currentColor" stroke="none"/><path d="M16.5 8.5h2M16.5 11.5h2M6.5 18h2.5"/></svg>';

/* 填充所有 .ic 元素 */
U.fillIcons = () => {
  if (typeof document === 'undefined') return;
  U.$$('.ic[data-ic]').forEach(el => {
    const n = el.getAttribute('data-ic');
    // 限自有属性：继承键（toString 等）truthy 但不是 SVG，会往 DOM 写入函数串
    if (Object.prototype.hasOwnProperty.call(I, n)) el.innerHTML = I[n];
  });
};

/* 标注防碰撞：迭代推开重叠的标签框（布局无关）。
 * labels：矩形中心坐标 {x,y,w,h}（x/y 为中心）
 * obstacles：不可压过的矩形，与 DOM 一致用左上角坐标 {x,y,w,h}（x/y 为左上角）
 * opts.bounds：可选 {x,y,w,h}（左上角坐标）页面/画布边界——推开后钳制回边界内，
 * 密集拓扑的标注不再被推出可见区（导出图标注丢失）
 */
U.resolveLabelCollisions = (labels, opts) => {
  opts = opts || {};
  const pad = opts.pad != null ? opts.pad : 4;
  // 障碍物统一换算为中心坐标，与标签同坐标系再参与碰撞
  const obstacles = (opts.obstacles || []).map(o => ({
    x: o.x + o.w / 2, y: o.y + o.h / 2, w: o.w, h: o.h
  }));
  // 边界钳制（中心坐标口径）：每次推开后执行，重叠消解与边界约束共同收敛
  const b = opts.bounds;
  const clampBounds = (lb) => {
    if (!b) return;
    const hw = lb.w / 2, hh = lb.h / 2;
    const x0 = b.x + hw, x1 = b.x + b.w - hw, y0 = b.y + hh, y1 = b.y + b.h - hh;
    if (x1 < x0) lb.x = b.x + b.w / 2; else lb.x = Math.max(x0, Math.min(x1, lb.x));
    if (y1 < y0) lb.y = b.y + b.h / 2; else lb.y = Math.max(y0, Math.min(y1, lb.y));
  };
  const MAX_STEP = 200; // 单次最大推开距离，防止振荡
  const push = (a, b, lockB) => {
    const ox = (a.w + b.w) / 2 + pad - Math.abs(a.x - b.x);
    const oy = (a.h + b.h) / 2 + pad - Math.abs(a.y - b.y);
    if (ox <= 0 || oy <= 0) return false;
    let sx = 0, sy = 0;
    if (ox < oy) {
      sx = (a.x <= b.x ? -1 : 1) * Math.min(ox, MAX_STEP) / (lockB ? 1 : 2);
    } else {
      sy = (a.y <= b.y ? -1 : 1) * Math.min(oy, MAX_STEP) / (lockB ? 1 : 2);
    }
    // a 始终远离 b 移动；lockB 时 b（障碍物）保持不动
    a.x += sx; a.y += sy;
    if (!lockB) { b.x -= sx; b.y -= sy; }
    return true;
  };
  // 大输入（大量标注/节点）使用空间哈希只检查邻近对，避免 O(n²×迭代)；小输入保持原逻辑（行为不变）
  const maxDim = (() => {
    let m = 0;
    for (const lb of labels) m = Math.max(m, lb.w, lb.h);
    for (const ob of obstacles) m = Math.max(m, ob.w, ob.h);
    return m;
  })();
  const big = labels.length * (labels.length + obstacles.length) > 60000;
  // 大规模时收敛轮数封顶：千标注级每轮都是全量扫描，200 轮上限最坏可达数百毫秒；
  // 60 轮后残余的轻微重叠远好过把交互卡死（调用方已把求解挪出交互帧，这里是求解本身的保险）
  const MAX_ITER = labels.length > 500 ? 60 : 200;
  if (!big) {
    for (let iter = 0; iter < MAX_ITER; iter++) {
      let moved = false;
      for (let i = 0; i < labels.length; i++) {
        for (let j = i + 1; j < labels.length; j++) {
          if (push(labels[i], labels[j], false)) moved = true;
        }
      }
      for (const lb of labels) {
        for (const ob of obstacles) {
          if (push(lb, ob, true)) moved = true;
        }
        clampBounds(lb);
      }
      if (!moved) break;
    }
    return labels;
  }
  const CELL = Math.max(1, Math.ceil(maxDim + pad + 1));
  const cellKey = (x, y) => Math.floor(x / CELL) + ',' + Math.floor(y / CELL);
  const items = labels.map((lb, idx) => ({ lb, idx, kind: 0 }));
  for (const ob of obstacles) items.push({ lb: ob, idx: -1, kind: 1 });
  // 网格每轮重建：静态快照下被推开的标签可跨出原 3×3 邻域（MAX_STEP=200），
  // 初始不相邻、迭代中被挤到一起的标签对将永远漏检——与小输入分支的全对扫描行为不一致。
  // 重建成本 O(n)，相对轮内的 9 格邻域扫描可忽略
  for (let iter = 0; iter < MAX_ITER; iter++) {
    const grid = new Map();
    for (const it of items) {
      const k = cellKey(it.lb.x, it.lb.y);
      if (!grid.has(k)) grid.set(k, []);
      grid.get(k).push(it);
    }
    const near = (it) => {
      const kx = Math.floor(it.lb.x / CELL), ky = Math.floor(it.lb.y / CELL);
      const out = [];
      for (let dx = -1; dx <= 1; dx++) {
        for (let dy = -1; dy <= 1; dy++) {
          const arr = grid.get((kx + dx) + ',' + (ky + dy));
          if (arr) for (const o of arr) if (o !== it) out.push(o);
        }
      }
      return out;
    };
    let moved = false;
    for (let i = 0; i < labels.length; i++) {
      const it = { lb: labels[i] };
      for (const o of near(it)) {
        if (o.kind === 1) { if (push(labels[i], o.lb, true)) moved = true; }
        else if (o.idx > i) { if (push(labels[i], o.lb, false)) moved = true; }
      }
      clampBounds(labels[i]);
    }
    if (!moved) break;
  }
  return labels;
};

/* ---------- 带宽：统一为 Mbps 数值，图上用颜色标识 ---------- */
U.BW_LEVELS = [
  { min: 100000, label: '100G', color: '#dc2626' },
  { min: 40000,  label: '40G',  color: '#f59e0b' },
  { min: 10000,  label: '10G',  color: '#8b5cf6' },
  { min: 1000,   label: '1G',   color: '#0ea5e9' },
  { min: 100,    label: '100M', color: '#64748b' },
  { min: 10,     label: '10M',  color: '#94a3b8' }
];
/* 把文字/数字带宽归一化为 Mbps 数值；无法识别返回 '' */
U.normalizeBw = (v) => {
  if (v == null) return '';
  const s = String(v).trim().toLowerCase();
  if (!s) return '';
  // 每个分支都必须 ^ 锚定：否则 "21gbps" 会被 "1gbps" 分支、 "x100gbps" 会被 "100gbps" 分支误命中
  /** @type {Array<[RegExp, number]>} */
  const table = [
    [/^(?:100g|100gbps|100000m)/, 100000],
    [/^(?:40g|40gbps|40000m)/, 40000],
    [/^(?:10g|10gbps|10000m|万兆)/, 10000],
    [/^(?:1g|1gbps|1000m|千兆)/, 1000],
    [/^(?:100m|100mbps|百兆)/, 100],
    [/^(?:10m|10mbps)/, 10]
  ];
  for (const [re, val] of table) if (re.test(s)) return val;
  // 通用单位：2g / 2.5g / 200m / 800mbps 等（表内未列出的取值）
  const un = /^(\d+(?:\.\d+)?)\s*(g|gbps|m|mbps)$/.exec(s);
  if (un) {
    const n = parseFloat(un[1]);
    if (Number.isFinite(n) && n > 0) return Math.round(un[2][0] === 'g' ? n * 1000 : n);
  }
  const n = parseFloat(s);
  if (Number.isFinite(n) && n > 0) return Math.round(n);
  return '';
};
U.formatBw = (v) => {
  const n = Number(U.normalizeBw(v));
  if (!n) return '';
  if (n >= 1000) return (n / 1000).toFixed(n % 1000 ? 1 : 0) + 'G';
  return n + 'M';
};
U.bwColor = (v) => {
  const n = Number(U.normalizeBw(v));
  if (!n) return '#8fa0b8';
  for (const lv of U.BW_LEVELS) if (n >= lv.min) return lv.color;
  return '#94a3b8';
};

/* 标注两行文本（接口IP / 对端接口IP）；带宽用线色+图例标识，不再显示文字。
 * 链路聚合组（l.agg 非空）追加第三行「聚合: 组名」，画布/PDF/VSDX 导出同步携带。 */
U.labelLines = (l) => {
  const out = [
    [l.aIf, l.aIp].filter(Boolean).join('  '),
    [l.bIf, l.bIp].filter(Boolean).join('  ')
  ].filter(Boolean);
  const agg = String((l && l.agg) || '').trim();
  if (agg) out.push('聚合: ' + U.truncate(agg, 20));
  return out;
};

/* 链路标注两行按设备在画布上的上下方位排序（交互画布显示用）：
 * 下方设备的行排在下、上方设备的行排在上。lines 约定 [a端行, b端行]（渲染时 index0 在下、index1 在上）。
 * 设备水平等高（y 相同）时不交换，保持默认顺序；单行/缺节点原样返回。 */
U.orderLabelLines = (lines, na, nb) => {
  if (!lines || lines.length !== 2 || !na || !nb) return lines;
  return (na.y + na.h / 2) < (nb.y + nb.h / 2) ? [lines[1], lines[0]] : lines;
};

/* ---------- 设备自定义字段（责任人 / 部门 / 资产编号 / 维保到期 / 机柜 / U 位 + 用户自定义） ----------
 * 字段定义（有哪些字段）存 localStorage；字段值存节点 n.fields = {key: value}，随工程/图纸持久化。
 * 用途：资产清单导出附加列、机柜 U 位视图（按「机柜」分组、按「U 位」摆放）。 */
U.DEFAULT_DEVICE_FIELDS = [
  { key: 'owner', label: '责任人', type: 'text' },
  { key: 'dept', label: '部门', type: 'text' },
  { key: 'asset', label: '资产编号', type: 'text' },
  { key: 'warranty', label: '维保到期', type: 'date' },
  { key: 'rack', label: '机柜', type: 'text' },
  { key: 'uPos', label: 'U 位', type: 'text' }
];
const DF_KEY_RE = /^[A-Za-z][A-Za-z0-9_-]{0,31}$/;
const DF_TYPES = ['text', 'date'];
/** 字段定义白名单重建：丢弃危险键（__proto__/constructor…）、非法键与重复键，最多 24 个 */
U.cleanDeviceFields = (raw) => {
  if (!Array.isArray(raw)) return [];
  const out = [], seen = new Set();
  for (const f of raw) {
    if (!f || typeof f !== 'object') continue;
    const key = String(f.key == null ? '' : f.key).trim();
    if (!DF_KEY_RE.test(key) || seen.has(key)) continue;
    if (key === '__proto__' || key === 'constructor' || key === 'prototype') continue;
    seen.add(key);
    out.push({
      key,
      label: String(f.label == null ? key : f.label).trim().slice(0, 24) || key,
      type: DF_TYPES.includes(f.type) ? f.type : 'text'
    });
    if (out.length >= 24) break;
  }
  return out;
};
/** 读字段定义（localStorage；无/非法时回落内置 6 项） */
U.loadDeviceFields = () => {
  let list = [];
  try { list = U.cleanDeviceFields(JSON.parse(localStorage.getItem('nettopo.deviceFields') || 'null')); }
  catch (e) { list = []; }
  U.deviceFieldsCache = list.length ? list : U.DEFAULT_DEVICE_FIELDS.map(x => Object.assign({}, x));
  return U.deviceFieldsCache;
};
U.deviceFields = () => (Array.isArray(U.deviceFieldsCache) && U.deviceFieldsCache.length) ? U.deviceFieldsCache : U.loadDeviceFields();
/** 保存字段定义；返回清洗后的列表 */
U.saveDeviceFields = (list) => {
  const clean = U.cleanDeviceFields(list);
  U.deviceFieldsCache = clean.length ? clean : U.DEFAULT_DEVICE_FIELDS.map(x => Object.assign({}, x));
  try { localStorage.setItem('nettopo.deviceFields', JSON.stringify(U.deviceFieldsCache)); } catch (e) { /* ignore */ }
  return U.deviceFieldsCache;
};
/** 节点自定义字段值清洗：键走同一白名单，值一律字符串 ≤200，空值不落盘（工程文件里的脏数据入口） */
U.cleanNodeFields = (raw) => {
  const out = {};
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return out;
  for (const [k, v] of Object.entries(raw)) {
    if (!DF_KEY_RE.test(k) || k === '__proto__' || k === 'constructor' || k === 'prototype') continue;
    const s = String(v == null ? '' : v).trim().slice(0, 200);
    if (s) out[k] = s;
  }
  return out;
};
U.getNodeField = (n, key) => (n && n.fields && typeof n.fields === 'object') ? String(n.fields[key] == null ? '' : n.fields[key]) : '';

/* ---------- 机柜 U 位视图（纯函数，Node 测试可调用） ---------- */
/** U 位解析：'12' → {u:12,span:1}；'12-14' / '12~14' / 'U12-14' → {u:12,span:3}；非法或越界返回 null */
U.parseUPos = (v, uHeight) => {
  const s = String(v == null ? '' : v).trim().toUpperCase().replace(/\s+/g, '');
  const m = /^U?(\d{1,3})(?:[-~至]U?(\d{1,3}))?$/.exec(s);
  if (!m) return null;
  const a = parseInt(m[1], 10), b = m[2] ? parseInt(m[2], 10) : a;
  if (!(a >= 1) || !(b >= a)) return null;
  const h = (parseInt(uHeight, 10) >= 1 && parseInt(uHeight, 10) <= 60) ? parseInt(uHeight, 10) : 42;
  if (a > h) return null;
  return { u: a, span: Math.min(b - a + 1, h - a + 1) };
};
/** 机柜视图数据：按「机柜」字段分组、按「U 位」摆放；缺机柜或 U 位的设备进 unplaced。
 *  opts: {uHeight(默认 42), rackField, uField}
 *  返回 {racks:[{name,uHeight,slots:[{u,span,node,conflicts}],used,free,devices,occupancy}], unplaced, conflicts, uHeight} */
U.buildRackView = (nodes, opts) => {
  opts = opts || {};
  const hIn = parseInt(opts.uHeight, 10);
  const uHeight = (hIn >= 1 && hIn <= 60) ? hIn : 42;
  const rackKey = opts.rackField || 'rack', uKey = opts.uField || 'uPos';
  const byRack = new Map();
  const unplaced = [];
  for (const n of (Array.isArray(nodes) ? nodes : [])) {
    if (!n) continue;
    const rack = U.getNodeField(n, rackKey).trim();
    const pos = U.parseUPos(U.getNodeField(n, uKey), uHeight);
    if (!rack || !pos) { unplaced.push(n); continue; }
    if (!byRack.has(rack)) byRack.set(rack, []);
    byRack.get(rack).push({ u: pos.u, span: pos.span, node: n, conflicts: [] });
  }
  const racks = [];
  let conflicts = 0;
  for (const [name, items] of byRack) {
    items.sort((a, b) => (a.u - b.u) || String(a.node.name).localeCompare(String(b.node.name), 'zh'));
    const occ = new Array(uHeight + 1).fill(null);
    for (const it of items) {
      const hit = [];
      for (let u = it.u; u < it.u + it.span && u <= uHeight; u++) if (occ[u]) hit.push(String(occ[u].node.name));
      it.conflicts = [...new Set(hit)];
      if (hit.length) conflicts++;
      for (let u = it.u; u < it.u + it.span && u <= uHeight; u++) if (!occ[u]) occ[u] = it;
    }
    const used = occ.filter(Boolean).length;
    racks.push({ name, uHeight, slots: items, used, free: uHeight - used, devices: items.length, occupancy: Math.round(used / uHeight * 100) });
  }
  racks.sort((a, b) => a.name.localeCompare(b.name, 'zh', { numeric: true }));
  return { racks, unplaced, conflicts, uHeight };
};

/* ---------- 巡检报告（纯函数，Node 测试可调用） ---------- */
/** 巡检数据 → 自包含可打印 HTML。data 各段可选（对应桥不可用时传 null，报告显示降级文案）：
 *  {genAt, appVersion, project, sheets, topo:{nodes,links},
 *   monitor:{total,online,offline,alerting,unacked,linksDown,jobs:[{name,host,state,probeOk,alert,cpu,mem,temp,fanMin,watts,backupAt}]},
 *   sla:{summaryText,devices,sampled,uptimePct,rows:[{name,host,uptimePct,outages,downtimeMs}]},
 *   backups:{items:[{device,host,count,lastAt}]},
 *   racks:{racks:[{name,uHeight,used,free,devices,occupancy}],unplaced:[names],conflicts},
 *   events:[{ts,name,type,level,detail}]}
 *  返回 {title, css, cssDark, body, html}：html 为完整文档；css/cssDark/body 供弹窗预览复用
 *  （样式以 .ir-doc 文档类 + .ir-wrap/.ir- 前缀全量作用域化，注入不污染主界面；cssDark 仅暗色主题生效） */
U.buildInspectionReport = (data) => {
  const d = data && typeof data === 'object' ? data : {};
  const esc = U.escHtml;
  const p2 = (n) => String(n).padStart(2, '0');
  const fmtTs = (t) => { const x = new Date(t); return Number.isFinite(x.getTime()) ? x.getFullYear() + '-' + p2(x.getMonth() + 1) + '-' + p2(x.getDate()) + ' ' + p2(x.getHours()) + ':' + p2(x.getMinutes()) : '—'; };
  const table = (head, rows, cls) => '<table' + (cls ? ' class="' + cls + '"' : '') + '><thead><tr>' + head.map(h => '<th>' + h + '</th>').join('') + '</tr></thead><tbody>'
    + (rows.length ? rows.map(r => '<tr>' + r.map(c => '<td>' + c + '</td>').join('') + '</tr>').join('') : '<tr><td colspan="' + head.length + '" class="ir-mut">（无数据）</td></tr>') + '</tbody></table>';
  const sec = (t, inner) => '<h2>' + t + '</h2>' + inner;
  const parts = [];
  // 1. 拓扑概况
  parts.push(sec('一、拓扑概况', '<div class="ir-cards">'
    + '<div class="ir-card"><b>' + esc(d.topo ? d.topo.nodes : '—') + '</b><span>设备</span></div>'
    + '<div class="ir-card"><b>' + esc(d.topo ? d.topo.links : '—') + '</b><span>连线</span></div>'
    + '<div class="ir-card"><b>' + esc(d.sheets != null ? d.sheets : '—') + '</b><span>图纸</span></div>'
    + '</div>'));
  // 2. 设备监控状态
  const mon = d.monitor;
  parts.push(sec('二、设备监控状态', mon
    ? '<div class="ir-cards">'
      + '<div class="ir-card"><b>' + esc(mon.total) + '</b><span>监控任务</span></div>'
      + '<div class="ir-card ok"><b>' + esc(mon.online) + '</b><span>在线</span></div>'
      + '<div class="ir-card bad"><b>' + esc(mon.offline) + '</b><span>离线</span></div>'
      + '<div class="ir-card warn"><b>' + esc(mon.alerting) + '</b><span>告警中</span></div>'
      + '<div class="ir-card"><b>' + esc(mon.linksDown) + '</b><span>链路中断</span></div>'
      + '<div class="ir-card"><b>' + esc(mon.unacked) + '</b><span>未确认事件</span></div>'
      + '</div>'
      + table(['设备', '主机', '状态', '在线', '告警', 'CPU', '内存', '温度', '最近备份'],
        (mon.jobs || []).map(j => [
          esc(j.name || j.deviceId || '—'), esc(j.host || '—'),
          esc(j.state === 'monitoring' ? '监控中' : j.state === 'error' ? '连接失败' : j.state || '—'),
          j.probeOk === false ? '<b class="ir-bad">离线</b>' : j.probeOk === true ? '<b class="ir-ok">在线</b>' : '—',
          j.alert ? '<b class="ir-bad">命中</b>' : '—',
          j.cpu != null ? esc(j.cpu) + '%' : '—',
          j.mem != null ? esc(j.mem) + '%' : '—',
          j.temp != null ? esc(j.temp) + '℃' : '—',
          j.backupAt ? esc(fmtTs(j.backupAt)) : '—'
        ]))
    : '<div class="ir-mut">监控数据需桌面版（Electron）环境。</div>'));
  // 3. 可用性（近 7 天）
  const sla = d.sla;
  parts.push(sec('三、可用性（近 7 天）', sla
    ? '<div class="ir-mut">汇总可用率 <b>' + esc(sla.summaryText || '（区间内无采样）') + '</b>（有采样 ' + esc(sla.sampled) + '/' + esc(sla.devices) + ' 台）</div>'
      + table(['设备', '管理地址', '可用率', '中断次数', '累计中断'],
        (sla.rows || []).map(r => [
          esc(r.name || '—'), esc(r.host || '—'),
          r.uptimePct == null ? '（无采样）' : esc(r.uptimePct) + '%',
          r.outages == null ? '（无明细）' : esc(r.outages),
          r.downtimeMs == null ? '（无明细）' : esc(Math.round(r.downtimeMs / 60000)) + ' 分钟'
        ]))
    : '<div class="ir-mut">可用性数据需桌面版（Electron）环境。</div>'));
  // 4. 配置备份概况
  const bks = d.backups;
  parts.push(sec('四、配置备份概况', bks
    ? table(['设备', '管理地址', '备份数', '最近备份'],
      (bks.items || []).map(b => [esc(b.device), esc(b.host), esc(b.count), b.lastAt ? esc(fmtTs(b.lastAt)) : '—']))
    : '<div class="ir-mut">配置备份需桌面版（Electron）环境。</div>'));
  // 5. 机柜占用
  const rk = d.racks;
  parts.push(sec('五、机柜占用', rk && rk.racks && rk.racks.length
    ? (rk.conflicts ? '<div class="ir-bad">存在 ' + esc(rk.conflicts) + ' 处 U 位重叠，请到「编辑 ▾ 机柜视图」核对。</div>' : '')
      + table(['机柜', '高度', '已用 U', '空闲 U', '设备数', '占用率'],
        rk.racks.map(r => [esc(r.name), r.uHeight + 'U', r.used, r.free, r.devices, r.occupancy + '%']))
      + (rk.unplaced && rk.unplaced.length ? '<div class="ir-mut">未上架（缺机柜或 U 位）：' + esc(rk.unplaced.join('、')) + '</div>' : '')
    : '<div class="ir-mut">没有设备填写「机柜」+「U 位」自定义字段。</div>'));
  // 6. 最近事件
  parts.push(sec('六、最近事件（最新 20 条）', (d.events && d.events.length)
    ? table(['时间', '设备', '类型', '等级', '详情'],
      d.events.slice(0, 20).map(e => [esc(fmtTs(e.ts)), esc(e.name || e.deviceId || '—'), esc(e.type || '—'), esc(e.level || '—'), esc(String(e.detail || '').slice(0, 120))]))
    : '<div class="ir-mut">暂无事件。</div>'));
  const title = '网络巡检报告';
  // 样式全部作用域化：文档级 .ir-doc（独立 HTML 挂在 <body>、弹窗预览挂在纸张容器）+ 内容级 .ir-wrap/.ir- 前缀——
  // 预览把 css 原样注入主文档，裸 body/table/th 选择器会污染主界面。
  // cssDark 仅供弹窗预览：html[data-theme=dark] 前缀限定，暗色主题下报告渲染暗色版、且主题切换即时生效；
  // 独立 HTML/打印产物不含它，保持浅色纸面（交付文档口径固定）。
  const css = [
    '.ir-doc{font:13px/1.7 "Microsoft YaHei",system-ui,sans-serif;color:#111;margin:26px;background:#fff}',
    '.ir-wrap h1{font-size:20px;margin:0 0 4px}',
    '.ir-wrap h2{font-size:15px;margin:22px 0 8px;border-bottom:2px solid #2563eb;padding-bottom:4px}',
    '.ir-meta{color:#555;font-size:12px;margin-bottom:14px}',
    '.ir-wrap table{border-collapse:collapse;width:100%;font-size:12px;margin-top:6px}',
    '.ir-wrap th,.ir-wrap td{border:1px solid #bbb;padding:5px 7px;text-align:left}',
    '.ir-wrap th{background:#f2f4f7} .ir-wrap td.num,.ir-wrap th.num{text-align:right;font-variant-numeric:tabular-nums}',
    '.ir-cards{display:flex;gap:10px;flex-wrap:wrap}',
    '.ir-card{border:1px solid #d5dbe3;border-radius:6px;padding:8px 14px;min-width:86px;text-align:center}',
    '.ir-card b{display:block;font-size:19px}',
    '.ir-card span{color:#666;font-size:11px}',
    '.ir-card.ok b{color:#15803d}.ir-card.bad b{color:#c00}.ir-card.warn b{color:#b45309}',
    '.ir-ok{color:#15803d}.ir-bad{color:#c00}.ir-mut{color:#666;font-size:12px;margin-top:6px}',
    '.ir-note{color:#666;font-size:11.5px;margin-top:16px;line-height:1.8;border-top:1px solid #ddd;padding-top:8px}'
  ].join('\n');
  const cssDark = [
    'html[data-theme="dark"] .ir-doc{background:var(--panel2);color:var(--text)}',
    'html[data-theme="dark"] .ir-wrap h2{border-bottom-color:var(--accent)}',
    'html[data-theme="dark"] .ir-meta,html[data-theme="dark"] .ir-wrap .ir-mut,html[data-theme="dark"] .ir-wrap .ir-note{color:var(--muted)}',
    'html[data-theme="dark"] .ir-wrap .ir-note{border-top-color:var(--border)}',
    'html[data-theme="dark"] .ir-wrap th,html[data-theme="dark"] .ir-wrap td{border-color:#334155}',
    'html[data-theme="dark"] .ir-wrap th{background:#1e293b}',
    'html[data-theme="dark"] .ir-card{border-color:#334155}',
    'html[data-theme="dark"] .ir-card span{color:var(--muted)}',
    'html[data-theme="dark"] .ir-card.ok b,html[data-theme="dark"] .ir-wrap .ir-ok{color:#4ade80}',
    'html[data-theme="dark"] .ir-card.bad b,html[data-theme="dark"] .ir-wrap .ir-bad{color:#f87171}',
    'html[data-theme="dark"] .ir-card.warn b{color:#fbbf24}'
  ].join('\n');
  const meta = '<div class="ir-meta">工程：' + esc(d.project || 'NetTopo 拓扑工程') + '　生成时间：' + esc(fmtTs(d.genAt)) + '　工具：' + esc(d.appVersion || '') + '</div>';
  const body = '<div class="ir-wrap"><h1>' + title + '</h1>' + meta + parts.join('') + '<div class="ir-note">口径说明：在线/离线来自「设备监控」在线探测最近一次结果；CPU/内存/温度为 SNMP 采集最近一次采样（未启用采集显示 —）；可用率按在线探测 10 分钟桶统计（近 7 天），中断明细超出保留期时如实标注；机柜占用来自设备自定义字段「机柜」「U 位」。本报告由 NetTopo 一键生成，数据取自本机。</div></div>';
  const html = '<!DOCTYPE html>\n<html lang="zh-CN"><head><meta charset="utf-8"/><title>' + title + ' ' + esc(fmtTs(d.genAt)) + '</title><style>\n' + css + '\n</style></head><body class="ir-doc">\n' + body + '\n</body></html>';
  return { title, css, cssDark, body, html };
};
/** 机柜立面 SVG（自包含字符串，可直接保存/打印）：U1 在底部、按 U 位向上堆叠。
 *  opts: {uH(每 U 像素高，默认 22), width(默认 420), title} */
/** 故障复盘报告（自包含 HTML，无脚本、无外链）：把一次故障的事件时间线、自动取证输出、
 *  受影响设备/链路、配置变化汇总成可交付的复盘材料，并留出根因/处置/改进项供值班人填写。
 *  data: {title,from,to,genAt,appVersion,events,evidence,impacts,links,configChanges,notes}
 *  返回 {title,css,cssDark,body,html}（与 U.buildInspectionReport 同口径，预览注入 css/cssDark）。 */
U.buildIncidentReport = (data) => {
  const d = data && typeof data === 'object' ? data : {};
  const esc = U.escHtml;
  const p2 = (n) => String(n).padStart(2, '0');
  const fmtTs = (t) => { const x = new Date(t); return Number.isFinite(x.getTime()) ? x.getFullYear() + '-' + p2(x.getMonth() + 1) + '-' + p2(x.getDate()) + ' ' + p2(x.getHours()) + ':' + p2(x.getMinutes()) + ':' + p2(x.getSeconds()) : '—'; };
  const levelName = { info: '提示', warning: '警告', critical: '严重', emergency: '紧急' };
  const typeName = {
    offline: '设备离线', recovery: '设备恢复', alert: '关键字告警', 'alert-clear': '告警解除',
    backup: '配置备份', 'backup-change': '配置有变化', 'backup-error': '备份失败', compliance: '合规违规',
    'if-down': '接口离线', 'if-up': '接口恢复', 'if-error': '接口错包', 'if-error-clear': '错包恢复', reboot: '设备重启',
    metric: '指标告警', 'metric-clear': '指标恢复', 'http-fail': 'HTTP 失败', 'http-ok': 'HTTP 恢复', cert: '证书告警', 'cert-clear': '证书恢复',
    trap: 'SNMP Trap', 'syslog-alert': 'Syslog 告警', deploy: '配置下发', 'deploy-error': '下发失败', proto: '三层邻居', 'proto-clear': '三层邻居恢复',
    'link-down': '链路中断', 'link-up': '链路恢复', 'alert-escalate': '告警升级'
  };
  const events = (Array.isArray(d.events) ? d.events : []).slice().sort((a, b) => (a.ts - b.ts));
  const evidence = Array.isArray(d.evidence) ? d.evidence : [];
  const impacts = Array.isArray(d.impacts) ? d.impacts : [];
  const links = Array.isArray(d.links) ? d.links : [];
  const configChanges = Array.isArray(d.configChanges) ? d.configChanges : [];
  const from = Number(d.from) || (events.length ? events[0].ts : Date.now());
  const to = Number(d.to) || (events.length ? events[events.length - 1].ts : Date.now());
  const durMin = Math.max(0, Math.round((to - from) / 60000));
  const durText = durMin >= 1440 ? Math.round(durMin / 144) / 10 + ' 天' : durMin >= 60 ? Math.round(durMin / 6) / 10 + ' 小时' : durMin + ' 分钟';
  let topLevel = 'info';
  const rank = { info: 0, warning: 1, critical: 2, emergency: 3 };
  for (const e of events) if (rank[e.level] != null && rank[e.level] > rank[topLevel]) topLevel = e.level;
  const devices = new Set();
  for (const e of events) { if (e.name || e.host) devices.add(e.name || e.host); }
  for (const x of impacts) { if (x.name || x.host) devices.add(x.name || x.host); }

  const table = (head, rows, cls) => '<table' + (cls ? ' class="' + cls + '"' : '') + '><thead><tr>' + head.map(h => '<th>' + h + '</th>').join('') + '</tr></thead><tbody>'
    + (rows.length ? rows.map(r => '<tr>' + r.map(c => '<td>' + c + '</td>').join('') + '</tr>').join('') : '<tr><td colspan="' + head.length + '" class="inc-mut">（无数据）</td></tr>') + '</tbody></table>';
  const sec = (t, inner) => '<h2>' + t + '</h2>' + inner;
  const parts = [];

  parts.push(sec('一、事件概要', '<div class="inc-cards">'
    + '<div class="inc-card"><b>' + esc(events.length) + '</b><span>事件</span></div>'
    + '<div class="inc-card"><b>' + esc(devices.size) + '</b><span>涉及设备</span></div>'
    + '<div class="inc-card"><b>' + esc(evidence.length) + '</b><span>取证份数</span></div>'
    + '<div class="inc-card ' + (topLevel === 'emergency' || topLevel === 'critical' ? 'bad' : (topLevel === 'warning' ? 'warn' : 'ok')) + '"><b>' + esc(levelName[topLevel] || topLevel) + '</b><span>最高等级</span></div>'
    + '<div class="inc-card"><b>' + esc(durText) + '</b><span>时间跨度</span></div>'
    + '</div>'
    + '<div class="inc-meta-line">统计窗口：' + esc(fmtTs(from)) + ' ~ ' + esc(fmtTs(to)) + '</div>'));

  parts.push(sec('二、事件时间线', events.length
    ? table(['时间', '等级', '设备', '类型', '详情', '确认'],
      events.map(e => [
        esc(fmtTs(e.ts)),
        '<span class="inc-lv ' + esc(e.level || 'info') + '">' + esc(levelName[e.level] || e.level || '—') + '</span>',
        esc(e.name || e.host || '—'),
        esc(typeName[e.type] || e.type || '—'),
        esc(String(e.detail || '').slice(0, 300)),
        e.ackAt ? '已确认 ' + esc(fmtTs(e.ackAt)) + (e.ackNote ? '（' + esc(e.ackNote) + '）' : '') : '未确认'
      ]))
    : '<div class="inc-mut">窗口内没有事件。</div>'));

  parts.push(sec('三、告警时刻取证', evidence.length
    ? evidence.map(ev => '<div class="inc-ev">'
      + '<div class="inc-ev-head"><b>' + esc(ev.name || ev.deviceId || '设备') + '</b>'
      + '<span>' + esc(ev.host || '') + ' · 事件 ' + esc(fmtTs(ev.eventTs)) + ' · ' + esc(typeName[ev.eventType] || ev.eventType || '事件') + '</span>'
      + '<span class="' + (ev.ok ? 'inc-ok' : 'inc-bad') + '">' + (ev.ok ? '取证成功' : '取证失败' + (ev.error ? '：' + esc(ev.error) : '')) + '</span></div>'
      + (ev.commands || []).map(c => '<div class="inc-cmd">' + esc(c.cmd || '（未记录命令）') + '</div>'
        + '<pre class="inc-pre">' + esc(String(c.text || '').slice(0, 20000)) + (String(c.text || '').length > 20000 ? '\n…（报告内截断，完整内容见取证库）' : '') + '</pre>').join('')
      + '</div>').join('')
    : '<div class="inc-mut">本次故障没有自动取证记录。可在「告警等级与提示音 / 取证设置」确认自动取证已开启，或手动在事件上补采。</div>'));

  parts.push(sec('四、受影响设备与链路', (impacts.length || links.length)
    ? (impacts.length ? table(['设备', '管理地址', '类型', '影响说明'],
      impacts.map(x => [esc(x.name || '—'), esc(x.host || '—'), esc(x.type || '—'), esc(x.reason || '—')])) : '')
      + (links.length ? table(['链路任务', '状态', '断点', '最近错误'],
        links.map(l => [esc(l.name || l.key || '—'), esc(l.state || '—'), esc((l.brokenFrom || '—') + ' → ' + (l.brokenTarget || '—')), esc(String(l.lastError || '').slice(0, 200))])) : '')
    : '<div class="inc-mut">窗口内没有持续中的受影响设备或链路（或未配置监控）。</div>'));

  parts.push(sec('五、期间配置变化', configChanges.length
    ? table(['时间', '设备', '变化'], configChanges.map(c => [esc(fmtTs(c.ts)), esc(c.name || '—'), esc(String(c.detail || '').slice(0, 300))]))
    : '<div class="inc-mut">窗口内没有配置变化事件。</div>'));

  parts.push(sec('六、根因与处置（由值班人填写）', ''
    + '<div class="inc-field"><b>根因判断</b><div class="inc-lines"></div></div>'
    + '<div class="inc-field"><b>处置过程</b><div class="inc-lines"></div></div>'
    + '<div class="inc-field"><b>改进项 / 待办</b><div class="inc-lines"></div></div>'
    + '<div class="inc-mut">打印后手写，或在 Word / 文档工具中补齐。</div>'));

  const title = String(d.title || '网络故障复盘报告').slice(0, 120);
  const css = [
    '.inc-doc{font:13px/1.7 "Microsoft YaHei",system-ui,sans-serif;color:#111;margin:26px;background:#fff}',
    '.inc-wrap h1{font-size:20px;margin:0 0 4px}',
    '.inc-wrap h2{font-size:15px;margin:22px 0 8px;border-bottom:2px solid #dc2626;padding-bottom:4px}',
    '.inc-meta{color:#555;font-size:12px;margin-bottom:14px}',
    '.inc-meta-line{color:#555;font-size:12px;margin-top:6px}',
    '.inc-wrap table{border-collapse:collapse;width:100%;font-size:12px;margin-top:6px}',
    '.inc-wrap th,.inc-wrap td{border:1px solid #bbb;padding:5px 7px;text-align:left;vertical-align:top}',
    '.inc-wrap th{background:#f2f4f7}',
    '.inc-cards{display:flex;gap:10px;flex-wrap:wrap}',
    '.inc-card{border:1px solid #d5dbe3;border-radius:6px;padding:8px 14px;min-width:86px;text-align:center}',
    '.inc-card b{display:block;font-size:19px}',
    '.inc-card span{color:#666;font-size:11px}',
    '.inc-card.ok b{color:#15803d}.inc-card.bad b{color:#c00}.inc-card.warn b{color:#b45309}',
    '.inc-ok{color:#15803d}.inc-bad{color:#c00}.inc-mut{color:#666;font-size:12px;margin-top:6px}',
    '.inc-lv{font-weight:600}.inc-lv.emergency{color:#c00}.inc-lv.critical{color:#d9480f}.inc-lv.warning{color:#b45309}.inc-lv.info{color:#555}',
    '.inc-ev{border:1px solid #d5dbe3;border-radius:6px;padding:8px 10px;margin:10px 0}',
    '.inc-ev-head{display:flex;gap:12px;align-items:baseline;flex-wrap:wrap;margin-bottom:4px}',
    '.inc-ev-head span{color:#555;font-size:12px}',
    '.inc-cmd{font-family:Consolas,monospace;font-size:11.5px;color:#334155;margin:8px 0 2px}',
    '.inc-pre{background:#f8fafc;border:1px solid #d5dbe3;border-radius:4px;padding:8px;font:11.5px/1.5 Consolas,monospace;white-space:pre-wrap;word-break:break-all;margin:0;max-height:420px;overflow:auto}',
    '.inc-field{border:1px solid #d5dbe3;border-radius:6px;padding:8px 10px;margin:8px 0}',
    '.inc-field b{font-size:12.5px}',
    '.inc-lines{height:62px;margin-top:6px;background:repeating-linear-gradient(to bottom,transparent 0,transparent 27px,#e5e7eb 27px,#e5e7eb 28px)}',
    '.inc-note{color:#666;font-size:11.5px;margin-top:16px;line-height:1.8;border-top:1px solid #ddd;padding-top:8px}'
  ].join('\n');
  const cssDark = [
    'html[data-theme="dark"] .inc-doc{background:var(--panel2);color:var(--text)}',
    'html[data-theme="dark"] .inc-wrap h2{border-bottom-color:#f87171}',
    'html[data-theme="dark"] .inc-meta,html[data-theme="dark"] .inc-wrap .inc-mut,html[data-theme="dark"] .inc-wrap .inc-note,html[data-theme="dark"] .inc-meta-line{color:var(--muted)}',
    'html[data-theme="dark"] .inc-wrap .inc-note{border-top-color:var(--border)}',
    'html[data-theme="dark"] .inc-wrap th,html[data-theme="dark"] .inc-wrap td,html[data-theme="dark"] .inc-card,html[data-theme="dark"] .inc-ev,html[data-theme="dark"] .inc-field{border-color:#334155}',
    'html[data-theme="dark"] .inc-wrap th{background:#1e293b}',
    'html[data-theme="dark"] .inc-pre{background:#0f172a;border-color:#334155;color:#e2e8f0}',
    'html[data-theme="dark"] .inc-lines{background:repeating-linear-gradient(to bottom,transparent 0,transparent 27px,#334155 27px,#334155 28px)}'
  ].join('\n');
  const meta = '<div class="inc-meta">窗口：' + esc(fmtTs(from)) + ' ~ ' + esc(fmtTs(to)) + '　生成时间：' + esc(fmtTs(Number(d.genAt) || Date.now())) + '　工具：' + esc(d.appVersion || '') + '</div>';
  const body = '<div class="inc-wrap"><h1>' + esc(title) + '</h1>' + meta + parts.join('')
    + '<div class="inc-note">口径说明：时间线来自本机事件记录（受时间线容量上限滚动淘汰）；取证为告警触发时自动执行的<b>只读</b>命令输出，设备不可达或未开启自动取证时如实为空；取证文本与配置变化均可能含敏感信息，外发前请复核。本报告由 NetTopo 生成，数据取自本机。</div></div>';
  const html = '<!DOCTYPE html>\n<html lang="zh-CN"><head><meta charset="utf-8"/><title>' + esc(title) + ' ' + esc(fmtTs(Number(d.genAt) || Date.now())) + '</title><style>\n' + css + '\n</style></head><body class="inc-doc">\n' + body + '\n</body></html>';
  return { title, css, cssDark, body, html };
};

U.buildRackSvg = (rack, opts) => {
  opts = opts || {};
  const esc = (s) => U.escHtml(String(s == null ? '' : s));
  const uH = (parseInt(opts.uH, 10) >= 8 && parseInt(opts.uH, 10) <= 60) ? parseInt(opts.uH, 10) : 22;
  const W = (parseInt(opts.width, 10) >= 200 && parseInt(opts.width, 10) <= 1200) ? parseInt(opts.width, 10) : 420;
  const H = (rack && rack.uHeight) || 42;
  const padT = 34, padB = 10;
  const bodyH = H * uH;
  const totalH = padT + bodyH + padB;
  const left = 46, right = 12;
  const bw = W - left - right;
  const parts = [];
  parts.push('<svg xmlns="http://www.w3.org/2000/svg" width="' + W + '" height="' + totalH + '" viewBox="0 0 ' + W + ' ' + totalH + '">');
  parts.push('<rect x="0" y="0" width="' + W + '" height="' + totalH + '" fill="#ffffff"/>');
  parts.push('<text x="' + (left) + '" y="20" font-family="sans-serif" font-size="14" font-weight="700" fill="#0f172a">' + esc((opts.title || '机柜') + ' · ' + ((rack && rack.name) || '')) + '</text>');
  parts.push('<text x="' + (W - right) + '" y="20" text-anchor="end" font-family="sans-serif" font-size="11" fill="#64748b">' + H + 'U · 已用 ' + ((rack && rack.used) || 0) + 'U / 空闲 ' + ((rack && rack.free) || 0) + 'U</text>');
  parts.push('<rect x="' + left + '" y="' + padT + '" width="' + bw + '" height="' + bodyH + '" fill="#f8fafc" stroke="#94a3b8" stroke-width="1.5" rx="4"/>');
  // U 刻度线（每 U 一条，U 号标在左侧）
  for (let u = 1; u <= H; u++) {
    const y = padT + (H - u) * uH;
    parts.push('<line x1="' + left + '" y1="' + y + '" x2="' + (left + bw) + '" y2="' + y + '" stroke="#e2e8f0" stroke-width="1"/>');
    parts.push('<text x="' + (left - 6) + '" y="' + (y + uH / 2 + 4) + '" text-anchor="end" font-family="sans-serif" font-size="9" fill="#94a3b8">' + u + 'U</text>');
  }
  for (const it of ((rack && rack.slots) || [])) {
    const n = it.node || {};
    const yTop = padT + (H - (it.u + it.span - 1)) * uH;
    const hgt = it.span * uH;
    const color = (U.getType(n.type) || {}).c1 || '#8fa0b8'; // getType 返回 c1/c2/stroke，没有 color 字段
    const bad = (it.conflicts || []).length > 0;
    parts.push('<rect x="' + (left + 3) + '" y="' + (yTop + 2) + '" width="' + (bw - 6) + '" height="' + (hgt - 4) + '" rx="3" fill="' + esc(color) + '" fill-opacity="0.18" stroke="' + (bad ? '#dc2626' : esc(color)) + '" stroke-width="' + (bad ? 2 : 1) + '"/>');
    const label = String(n.name || '') + (n.model ? ' · ' + n.model : '');
    parts.push('<text x="' + (left + 10) + '" y="' + (yTop + Math.min(hgt / 2 + 4, hgt - 6)) + '" font-family="sans-serif" font-size="11.5" font-weight="600" fill="#0f172a">' + esc(label.slice(0, 42)) + '</text>');
    const sub = (U.getType(n.type) || {}).label || '';
    if (sub && hgt >= 26) parts.push('<text x="' + (left + 10) + '" y="' + (yTop + Math.min(hgt / 2 + 19, hgt - 6)) + '" font-family="sans-serif" font-size="10" fill="#475569">' + esc(sub) + '</text>');
    parts.push('<text x="' + (left + bw - 8) + '" y="' + (yTop + 15) + '" text-anchor="end" font-family="sans-serif" font-size="10" fill="#475569">' + it.u + 'U' + (it.span > 1 ? '-' + (it.u + it.span - 1) + 'U' : '') + '</text>');
    if (bad) parts.push('<text x="' + (left + bw - 8) + '" y="' + (yTop + hgt - 6) + '" text-anchor="end" font-family="sans-serif" font-size="9.5" fill="#dc2626">与 ' + esc((it.conflicts || []).join('、').slice(0, 24)) + ' 位置重叠</text>');
  }
  parts.push('</svg>');
  return parts.join('\n');
};

/* ---------- 资产清单行构建（导出 Excel/CSV 用；纯函数，Node 测试可调用） ---------- */
U.buildInventoryRows = (nodes, monStatus, backupInfo) => {
  nodes = Array.isArray(nodes) ? nodes : [];
  monStatus = monStatus || {};
  backupInfo = backupInfo || {}; // 设备名 -> { lastAt, count }
  const label = (t) => {
    const def = U.TYPES[t] || U.TYPES.other;
    const ct = (Array.isArray(U.customTypes) ? U.customTypes : []).find(x => x && x.key === t);
    return (ct && ct.label) || def.label || String(t || 'other');
  };
  const rows = [['设备名', '类型', '管理地址', '设备型号', '软件版本', '备注', '监控状态', '最近配置备份', '备份份数']
    .concat(U.deviceFields().map(f => f.label))];
  for (const n of nodes) {
    if (!n) continue;
    const st = monStatus[n.id] || {};
    const bi = backupInfo[n.name] || backupInfo[n.id] || {};
    const mgmts = U.nodeMgmts(n);
    rows.push([
      String(n.name || ''),
      label(n.type),
      (mgmts.length ? mgmts : [n.mgmt]).filter(Boolean).join(' / '),
      String(n.model || ''),
      String(n.osver || ''),
      String(n.note || ''),
      String(st.text || st.state || '未监控'),
      bi.lastAt ? U.fmtDate(new Date(bi.lastAt)) : '',
      bi.count != null ? String(bi.count) : ''
    ].concat(U.deviceFields().map(f => U.getNodeField(n, f.key))));
  }
  return rows;
};

/* ---------- 配置合规基线检查（对备份库 running-config 的本地规则扫描；纯函数可测） ----------
 * 规则带 group 分组（界面按组显示分割线）；禁止类规则用 (?!undo\b|no\b) 负向前瞻排除
 * 「undo telnet server enable / no ip http server」这类【已关闭】的好配置行，避免误报。 */
U.COMPLIANCE_DEFAULT_RULES = [
  { id: 'ntp',      name: '必须配置 NTP',              group: '时间同步',    pattern: 'ntp', negate: false, enabled: true, note: '存在 NTP 相关配置行' },
  { id: 'syslog',   name: '必须配置日志主机',          group: '日志审计',    pattern: 'info-center loghost|logging (?:host\\s+)?\\d', negate: false, enabled: true, note: '华为 info-center loghost / 思科 logging <主机>' },
  { id: 'aaa',      name: '必须启用 AAA',              group: '认证与授权',  pattern: 'aaa', negate: false, enabled: true, note: '存在 AAA 配置段' },
  { id: 'timeout',  name: '必须配置登录超时',          group: '认证与授权',  pattern: 'idle-timeout|exec-timeout', negate: false, enabled: true, note: 'VTY/Console 空闲超时（华为 idle-timeout / 思科 exec-timeout）' },
  { id: 'pwdpolicy',name: '必须启用密码复杂度策略',    group: '认证与授权',  pattern: 'password policy|password-complexity|security passwords min-length', negate: false, enabled: true, note: '华为 password-policy / 思科 security passwords min-length' },
  { id: 'vtyacl',   name: '必须配置 VTY 访问控制',     group: '认证与授权',  pattern: 'access-class|acl\\s+\\d+', negate: false, enabled: true, note: 'VTY 绑定 ACL（思科 access-class / 华为 user-interface 下 acl 编号）' },
  { id: 'banner',   name: '必须配置登录警示 banner',   group: '认证与授权',  pattern: 'banner|header login|login block', negate: false, enabled: true, note: '存在登录提示/警示信息（华为 header login / 思科 banner）' },
  { id: 'telnet',   name: '禁止启用 Telnet 服务',      group: '服务与协议',  pattern: '^(?!\\s*(?:undo|no)\\b).*(?:\\btelnet server enable|transport input\\s+(?:ssh\\s+)?(?:telnet|all)|protocol inbound (?:telnet|all))', negate: true, enabled: true, note: 'VTY/服务层不应放行 Telnet（仅 SSH）；undo/no 前缀的关闭命令不算违规' },
  { id: 'http',     name: '禁止启用 HTTP 管理服务',    group: '服务与协议',  pattern: '^(?!\\s*(?:undo|no)\\b).*(?:http server enable|ip http server(?!\\s*secure))', negate: true, enabled: true, note: '明文 HTTP 管理面应关闭（HTTPS 的 ip http secure-server 不算）；undo/no 前缀不算违规' },
  { id: 'snmpv2',   name: '禁止 SNMP v1/v2c community', group: '服务与协议', pattern: '^(?!\\s*(?:undo|no)\\b).*(?:snmp(?:-agent)? community|snmp-server community)', negate: true, enabled: true, note: '应仅使用 SNMPv3（usm-user / snmp-server user）；undo/no 前缀的删除命令不算违规' },
  { id: 'gw',       name: '必须配置默认路由',          group: '路由与网关',  pattern: 'ip\\s+route(?:-static)?\\s+0\\.0\\.0\\.0', negate: false, enabled: true, note: '存在静态默认路由（华为 ip route-static 0.0.0.0 / 思科 ip route 0.0.0.0）' }
];
const COMPLIANCE_KEY = 'nettopo.complianceRules';
const COMPLIANCE_TPL_KEY = 'nettopo.complianceTemplates';

/* ---------- 合规模板包 ----------
 * 内置多套基线模板（U.COMPLIANCE_PACKS），用户也可把当前规则另存为多套自定义模板
 * （localStorage nettopo.complianceTemplates），检查时按需选择加载。
 * 内置模板按设备厂家 / 场景分化：pattern 采用对应厂家的命令风格，降低误报/漏报。 */
U.COMPLIANCE_PACKS = [
  {
    key: 'default', name: '等保通用基线（推荐）', desc: '11 条全量基线，与「恢复默认规则」一致',
    rules: U.COMPLIANCE_DEFAULT_RULES
  },
  {
    key: 'minimal', name: '最小基线（快速检查）', desc: '5 条核心项：NTP/AAA/默认路由/禁 Telnet/禁 SNMP v1v2c',
    rules: [
      { id: 'ntp',    name: '必须配置 NTP',    group: '时间同步',   pattern: 'ntp', negate: false, enabled: true, note: '存在 NTP 相关配置行' },
      { id: 'aaa',    name: '必须启用 AAA',    group: '认证与授权', pattern: 'aaa', negate: false, enabled: true, note: '存在 AAA 配置段' },
      { id: 'gw',     name: '必须配置默认路由', group: '路由与网关', pattern: 'ip\\s+route(?:-static)?\\s+0\\.0\\.0\\.0', negate: false, enabled: true, note: '存在静态默认路由' },
      { id: 'telnet', name: '禁止启用 Telnet 服务', group: '服务与协议', pattern: '^(?!\\s*(?:undo|no)\\b).*(?:\\btelnet server enable|transport input\\s+(?:ssh\\s+)?(?:telnet|all)|protocol inbound (?:telnet|all))', negate: true, enabled: true, note: 'undo/no 前缀的关闭命令不算违规' },
      { id: 'snmpv2', name: '禁止 SNMP v1/v2c community', group: '服务与协议', pattern: '^(?!\\s*(?:undo|no)\\b).*(?:snmp(?:-agent)? community|snmp-server community)', negate: true, enabled: true, note: 'undo/no 前缀的删除命令不算违规' }
    ]
  },
  {
    key: 'huawei', name: '华为 VRP 设备基线', desc: '按华为命令风格：stelnet/info-center/password-policy 等',
    rules: [
      { id: 'hw-ntp',    name: '必须配置 NTP',             group: '时间同步',   pattern: 'ntp', negate: false, enabled: true, note: '存在 ntp-service 配置' },
      { id: 'hw-log',    name: '必须配置日志主机',         group: '日志审计',   pattern: 'info-center loghost', negate: false, enabled: true, note: 'info-center loghost <主机>' },
      { id: 'hw-aaa',    name: '必须启用 AAA',             group: '认证与授权', pattern: 'aaa', negate: false, enabled: true, note: '存在 aaa 配置段' },
      { id: 'hw-idle',   name: '必须配置登录超时',         group: '认证与授权', pattern: 'idle-timeout', negate: false, enabled: true, note: 'VTY/Console 下 idle-timeout' },
      { id: 'hw-pwd',    name: '必须启用密码复杂度策略',   group: '认证与授权', pattern: 'password-policy|password-complexity', negate: false, enabled: true, note: 'aaa 下的 password-policy' },
      { id: 'hw-vtyacl', name: '必须配置 VTY 访问控制',    group: '认证与授权', pattern: 'acl\\s+\\d+', negate: false, enabled: true, note: 'user-interface vty 下 acl 编号' },
      { id: 'hw-ssh',    name: '必须启用 SSH（stelnet）',  group: '服务与协议', pattern: 'stelnet server enable|ssh server enable', negate: false, enabled: true, note: 'stelnet server enable' },
      { id: 'hw-telnet', name: '禁止启用 Telnet 服务',     group: '服务与协议', pattern: '^(?!\\s*undo\\b).*\\btelnet server enable', negate: true, enabled: true, note: 'undo 前缀与 stelnet server enable（SSH）不算违规' },
      { id: 'hw-http',   name: '禁止启用 HTTP 管理服务',   group: '服务与协议', pattern: '^(?!\\s*undo\\b).*http server enable', negate: true, enabled: true, note: 'undo http server enable 不算违规' },
      { id: 'hw-snmpv2', name: '禁止 SNMP v1/v2c community', group: '服务与协议', pattern: '^(?!\\s*undo\\b).*snmp-agent community', negate: true, enabled: true, note: 'undo snmp-agent community 不算违规' },
      { id: 'hw-gw',     name: '必须配置默认路由',         group: '路由与网关', pattern: 'ip route-static 0\\.0\\.0\\.0', negate: false, enabled: true, note: 'ip route-static 0.0.0.0' }
    ]
  },
  {
    key: 'cisco', name: '思科 IOS 设备基线', desc: '按思科命令风格：aaa new-model/exec-timeout/access-class 等',
    rules: [
      { id: 'ci-ntp',    name: '必须配置 NTP',             group: '时间同步',   pattern: 'ntp server', negate: false, enabled: true, note: 'ntp server <主机>' },
      { id: 'ci-log',    name: '必须配置日志主机',         group: '日志审计',   pattern: 'logging (?:host\\s+)?\\d', negate: false, enabled: true, note: 'logging <主机>' },
      { id: 'ci-aaa',    name: '必须启用 AAA',             group: '认证与授权', pattern: 'aaa new-model', negate: false, enabled: true, note: 'aaa new-model' },
      { id: 'ci-exec',   name: '必须配置登录超时',         group: '认证与授权', pattern: 'exec-timeout', negate: false, enabled: true, note: 'line vty 下 exec-timeout' },
      { id: 'ci-pwd',    name: '必须启用密码复杂度策略',   group: '认证与授权', pattern: 'security passwords min-length', negate: false, enabled: true, note: 'security passwords min-length' },
      { id: 'ci-acl',    name: '必须配置 VTY 访问控制',    group: '认证与授权', pattern: 'access-class', negate: false, enabled: true, note: 'line vty 下 access-class' },
      { id: 'ci-banner', name: '必须配置登录警示 banner',  group: '认证与授权', pattern: 'banner', negate: false, enabled: true, note: 'banner motd/login' },
      { id: 'ci-ssh',    name: '必须启用 SSH（VTY 仅 SSH）', group: '服务与协议', pattern: 'transport input ssh', negate: false, enabled: true, note: 'transport input ssh' },
      { id: 'ci-telnet', name: '禁止 VTY 放行 Telnet',     group: '服务与协议', pattern: '^(?!\\s*no\\b).*(?:transport input\\s+(?:ssh\\s+)?(?:telnet|all))', negate: true, enabled: true, note: 'no 前缀的关闭命令不算违规' },
      { id: 'ci-http',   name: '禁止启用 HTTP 管理服务',   group: '服务与协议', pattern: '^(?!\\s*no\\b).*ip http server(?!\\s*secure)', negate: true, enabled: true, note: 'ip http secure-server（HTTPS）不算违规' },
      { id: 'ci-snmpv2', name: '禁止 SNMP v1/v2c community', group: '服务与协议', pattern: '^(?!\\s*no\\b).*snmp-server community', negate: true, enabled: true, note: 'no 前缀的删除命令不算违规' },
      { id: 'ci-gw',     name: '必须配置默认路由',         group: '路由与网关', pattern: 'ip route 0\\.0\\.0\\.0', negate: false, enabled: true, note: 'ip route 0.0.0.0' }
    ]
  },
  {
    key: 'access', name: '接入层交换机基线', desc: '无默认路由/VTY ACL 要求（接入层常缺省），保留安全底线',
    rules: [
      { id: 'ac-ntp',    name: '必须配置 NTP',             group: '时间同步',   pattern: 'ntp', negate: false, enabled: true, note: '存在 NTP 相关配置行' },
      { id: 'ac-log',    name: '必须配置日志主机',         group: '日志审计',   pattern: 'info-center loghost|logging (?:host\\s+)?\\d', negate: false, enabled: true, note: '华为 info-center loghost / 思科 logging <主机>' },
      { id: 'ac-aaa',    name: '必须启用 AAA',             group: '认证与授权', pattern: 'aaa', negate: false, enabled: true, note: '存在 AAA 配置段' },
      { id: 'ac-idle',   name: '必须配置登录超时',         group: '认证与授权', pattern: 'idle-timeout|exec-timeout', negate: false, enabled: true, note: 'VTY/Console 空闲超时' },
      { id: 'ac-pwd',    name: '必须启用密码复杂度策略',   group: '认证与授权', pattern: 'password policy|password-policy|password-complexity|security passwords min-length', negate: false, enabled: true, note: '密码复杂度/最小长度策略' },
      { id: 'ac-telnet', name: '禁止启用 Telnet 服务',     group: '服务与协议', pattern: '^(?!\\s*(?:undo|no)\\b).*(?:\\btelnet server enable|transport input\\s+(?:ssh\\s+)?(?:telnet|all)|protocol inbound (?:telnet|all))', negate: true, enabled: true, note: 'undo/no 前缀的关闭命令不算违规' },
      { id: 'ac-http',   name: '禁止启用 HTTP 管理服务',   group: '服务与协议', pattern: '^(?!\\s*(?:undo|no)\\b).*(?:http server enable|ip http server(?!\\s*secure))', negate: true, enabled: true, note: 'undo/no 前缀不算违规；HTTPS 不算' },
      { id: 'ac-snmpv2', name: '禁止 SNMP v1/v2c community', group: '服务与协议', pattern: '^(?!\\s*(?:undo|no)\\b).*(?:snmp(?:-agent)? community|snmp-server community)', negate: true, enabled: true, note: 'undo/no 前缀不算违规' }
    ]
  }
];

/* 规则对象 → 可持久化字段（剔除编译后的 re） */
const complianceStorableRule = (r) => ({
  id: r.id, name: r.name, pattern: r.pattern, negate: !!r.negate,
  enabled: r.enabled !== false, group: typeof r.group === 'string' ? r.group.slice(0, 24) : '',
  note: typeof r.note === 'string' ? r.note.slice(0, 128) : ''
});

/* ---------- 自定义合规模板（多套保存、按需加载；localStorage 持久化） ---------- */
U.complianceTemplates = []; // [{name, rules:[{id,name,pattern,negate,enabled,group,note}]}]

U.loadComplianceTemplates = () => {
  let arr = [];
  try {
    const raw = JSON.parse(localStorage.getItem(COMPLIANCE_TPL_KEY) || 'null');
    if (Array.isArray(raw)) arr = raw;
  } catch (e) { arr = []; }
  const seen = new Set();
  U.complianceTemplates = (Array.isArray(arr) ? arr : []).map(t => {
    if (!t || typeof t !== 'object') return null;
    const name = typeof t.name === 'string' ? t.name.trim().slice(0, 32) : '';
    if (!name || seen.has(name)) return null;
    seen.add(name);
    const rules = U.cleanComplianceRules(t.rules).map(complianceStorableRule);
    return { name, rules };
  }).filter(Boolean);
  return U.complianceTemplates;
};

U.saveComplianceTemplates = () => {
  try {
    localStorage.setItem(COMPLIANCE_TPL_KEY, JSON.stringify(
      U.complianceTemplates.map(t => ({ name: t.name, rules: t.rules.map(complianceStorableRule) }))
    ));
  } catch (e) { /* 存储超限忽略 */ }
};

/** 保存（或覆盖同名）一套自定义模板；规则经白名单清洗（最多 32 条），清洗后为空则不保存；返回模板数组 */
U.saveComplianceTemplate = (name, rules) => {
  name = String(name == null ? '' : name).trim().slice(0, 32);
  if (!name) return U.complianceTemplates;
  const clean = U.cleanComplianceRules(rules).map(complianceStorableRule);
  if (!clean.length) return U.complianceTemplates; // 无有效规则（如正则全部非法）不落模板
  U.loadComplianceTemplates();
  const exist = U.complianceTemplates.find(t => t.name === name);
  if (exist) exist.rules = clean;
  else U.complianceTemplates.push({ name, rules: clean });
  U.saveComplianceTemplates();
  return U.complianceTemplates;
};

U.deleteComplianceTemplate = (name) => {
  name = String(name == null ? '' : name).trim().slice(0, 32);
  U.loadComplianceTemplates();
  U.complianceTemplates = U.complianceTemplates.filter(t => t.name !== name);
  U.saveComplianceTemplates();
  return U.complianceTemplates;
};

/* ---------- 团队基线包：合规规则集 / 自定义合规模板 / 自定义配置模板 的导入导出 ----------
 * 这些东西此前只活在本机 localStorage 里：三个人的网络组各配一套基线，改一条要挨个通知，
 * 于是干脆没人维护。基线包是一个 JSON 文件（带 format 与 formatVersion），导出即可发同事，
 * 导入前**逐项白名单清洗**——包里全是正则与模板文本，是不可信输入：
 * 正则逐条编译（写坏的那条会被丢弃并计数，不会让整包失效），模板键沿用既有的原型污染白名单。 */
U.TEAM_PACK_FORMAT = 'nettopo-team-pack';
U.TEAM_PACK_VERSION = 1;
const TEAM_PACK_MAX_BYTES = 512 * 1024;

/** 打包当前本机的规则集与模板（不传参即取当前内存态） */
U.buildTeamPack = (opts) => {
  const o = opts || {};
  if (!U.complianceRules) { try { U.loadComplianceRules(); } catch (e) { U.complianceRules = []; } }
  if (!U.complianceTemplates) { try { U.loadComplianceTemplates(); } catch (e) { U.complianceTemplates = []; } }
  if (!U.customCfgTemplates) { try { U.loadCustomCfgTemplates(); } catch (e) { U.customCfgTemplates = {}; } }
  const rules = (o.rules || U.complianceRules || []).map(complianceStorableRule);
  const templates = (U.complianceTemplates || []).map(t => ({ name: t.name, rules: (t.rules || []).map(complianceStorableRule) }));
  const cfgTemplates = cleanCfgTemplates(U.customCfgTemplates || {});
  return {
    format: U.TEAM_PACK_FORMAT,
    formatVersion: U.TEAM_PACK_VERSION,
    app: 'NetTopo',
    appVersion: U.APP_VERSION || '',
    exportedAt: new Date().toISOString(),
    compliance: { rules, templates },
    cfgTemplates
  };
};

/** 解析并清洗基线包文本。返回 {ok, pack, stats, error}；stats 里如实给出丢弃项（不静默） */
U.parseTeamPack = (text) => {
  const raw = String(text == null ? '' : text);
  if (!raw.trim()) return { ok: false, error: '内容为空：请粘贴基线包 JSON 或选择文件' };
  if (raw.length > TEAM_PACK_MAX_BYTES) return { ok: false, error: '基线包过大（超过 ' + Math.round(TEAM_PACK_MAX_BYTES / 1024) + 'KB）' };
  let data;
  try { data = JSON.parse(raw); } catch (e) { return { ok: false, error: 'JSON 解析失败：' + ((e && e.message) || e) }; }
  if (!data || typeof data !== 'object' || Array.isArray(data)) return { ok: false, error: '基线包格式不对：顶层应为对象' };
  if (data.format !== U.TEAM_PACK_FORMAT) return { ok: false, error: '不是 NetTopo 基线包（format 应为 ' + U.TEAM_PACK_FORMAT + '）' };
  const ver = Number(data.formatVersion);
  if (!Number.isFinite(ver) || ver < 1) return { ok: false, error: '基线包缺少有效的 formatVersion' };
  if (ver > U.TEAM_PACK_VERSION) return { ok: false, error: '基线包版本（v' + ver + '）高于本软件支持的 v' + U.TEAM_PACK_VERSION + '，请升级软件后再导入' };
  const stats = { rules: 0, rulesDropped: 0, templates: 0, templatesDropped: 0, cfgTemplates: 0, cfgTemplatesDropped: 0 };
  const comp = (data.compliance && typeof data.compliance === 'object') ? data.compliance : {};
  const rawRules = Array.isArray(comp.rules) ? comp.rules : [];
  const rules = U.cleanComplianceRules(rawRules).map(complianceStorableRule);
  stats.rules = rules.length;
  stats.rulesDropped = Math.max(0, rawRules.length - rules.length);
  const seenTpl = new Set();
  const templates = [];
  for (const t of (Array.isArray(comp.templates) ? comp.templates : [])) {
    if (!t || typeof t !== 'object') { stats.templatesDropped++; continue; }
    const name = typeof t.name === 'string' ? t.name.trim().slice(0, 32) : '';
    if (!name || seenTpl.has(name)) { stats.templatesDropped++; continue; }
    const rawT = Array.isArray(t.rules) ? t.rules : [];
    const clean = U.cleanComplianceRules(rawT).map(complianceStorableRule);
    if (!clean.length) { stats.templatesDropped++; continue; }   // 清洗后无有效规则的模板不导入（与另存为模板同口径）
    seenTpl.add(name);
    templates.push({ name, rules: clean });
    if (clean.length < rawT.length) stats.rulesDropped += (rawT.length - clean.length);
  }
  stats.templates = templates.length;
  const rawCfg = (data.cfgTemplates && typeof data.cfgTemplates === 'object' && !Array.isArray(data.cfgTemplates)) ? data.cfgTemplates : {};
  const cfgTemplates = cleanCfgTemplates(rawCfg);
  stats.cfgTemplates = Object.keys(cfgTemplates).length;
  stats.cfgTemplatesDropped = Math.max(0, Object.keys(rawCfg).length - stats.cfgTemplates);
  return {
    ok: true,
    pack: { format: U.TEAM_PACK_FORMAT, formatVersion: ver, appVersion: typeof data.appVersion === 'string' ? data.appVersion.slice(0, 32) : '', exportedAt: typeof data.exportedAt === 'string' ? data.exportedAt.slice(0, 40) : '', compliance: { rules, templates }, cfgTemplates },
    stats
  };
};

/** 应用基线包：mode='merge' 合并（同名模板/同名键覆盖）| 'replace' 整体替换。返回 {ok, applied, stats} */
U.applyTeamPack = (pack, mode) => {
  if (!pack || typeof pack !== 'object') return { ok: false, error: '基线包为空' };
  const replace = String(mode || 'merge') === 'replace';
  const applied = { rules: 0, templates: 0, cfgTemplates: 0 };
  const comp = pack.compliance || {};
  const rules = Array.isArray(comp.rules) ? comp.rules : [];
  // 规则集：合并时按 id 覆盖、新 id 追加（顺序保持：先原有、后新增）
  U.loadComplianceRules();
  if (replace) {
    U.complianceRules = rules.slice();
  } else {
    const byId = new Map((U.complianceRules || []).map(r => [r.id, r]));
    for (const r of rules) byId.set(r.id, r);
    U.complianceRules = [...byId.values()];
  }
  U.saveComplianceRules(U.complianceRules);
  applied.rules = rules.length;
  // 自定义合规模板：合并时同名覆盖
  U.loadComplianceTemplates();
  const tpls = Array.isArray(comp.templates) ? comp.templates : [];
  if (replace) U.complianceTemplates = tpls.slice();
  else {
    for (const t of tpls) {
      const i = U.complianceTemplates.findIndex(x => x.name === t.name);
      if (i >= 0) U.complianceTemplates[i] = t; else U.complianceTemplates.push(t);
    }
  }
  U.saveComplianceTemplates();
  applied.templates = tpls.length;
  // 自定义配置模板：合并时同名键覆盖
  U.loadCustomCfgTemplates();
  const cfgs = cleanCfgTemplates(pack.cfgTemplates || {});
  U.customCfgTemplates = replace ? cfgs : Object.assign({}, U.customCfgTemplates || {}, cfgs);
  U.saveCustomCfgTemplates();
  applied.cfgTemplates = Object.keys(cfgs).length;
  return { ok: true, applied, mode: replace ? 'replace' : 'merge' };
};

/** 规则白名单清洗：id/名称/可编译正则/长度与数量上限；返回带编译后 re 的规则数组 */
U.cleanComplianceRules = (raw) => {
  const out = [];
  const seen = new Set();
  for (const r of (Array.isArray(raw) ? raw : [])) {
    if (!r || typeof r !== 'object' || out.length >= 32) break;
    const id = (typeof r.id === 'string' && /^[A-Za-z0-9_-]{1,32}$/.test(r.id) && !seen.has(r.id)) ? r.id : '';
    const name = typeof r.name === 'string' ? r.name.trim().slice(0, 64) : '';
    const pattern = typeof r.pattern === 'string' ? r.pattern.trim().slice(0, 256) : '';
    if (!id || !name || !pattern) continue;
    // 启发式拒绝灾难性回溯：逐行同步扫描，尽力避免卡死界面（与主进程 compileComplianceRules 同口径，非完备防线）
    // ① 嵌套量词（如 (a+)+ / (a?)+ / (a|aa)*）
    if (/\([^()]*[+*?{|][^()]*\)[+*{]/.test(pattern)) continue;
    // ② 链式贪婪通配（.*.*.*x / .+.+.+x）：无括号也会指数回溯，实测 800 字符行可达 20s+
    if ((pattern.match(/\.\s*[+*]/g) || []).length >= 3) continue;
    let re = null;
    try { re = new RegExp(pattern, 'i'); } catch (e) { continue; } // 非法正则整条丢弃
    seen.add(id);
    out.push({ id, name, pattern, negate: !!r.negate, enabled: r.enabled !== false, group: typeof r.group === 'string' ? r.group.trim().slice(0, 24) : '', note: typeof r.note === 'string' ? r.note.slice(0, 128) : '', re });
  }
  return out;
};
U.loadComplianceRules = () => {
  let rules = [];
  try { rules = U.cleanComplianceRules(JSON.parse(localStorage.getItem(COMPLIANCE_KEY) || 'null')); }
  catch (e) { rules = []; }
  if (!rules.length) rules = U.cleanComplianceRules(U.COMPLIANCE_DEFAULT_RULES);
  U.complianceRules = rules;
  return rules;
};
U.saveComplianceRules = (rules) => {
  U.complianceRules = U.cleanComplianceRules(rules);
  try {
    localStorage.setItem(COMPLIANCE_KEY, JSON.stringify(
      U.complianceRules.map(r => ({ id: r.id, name: r.name, pattern: r.pattern, negate: r.negate, enabled: r.enabled, group: r.group || '', note: r.note }))
    ));
  } catch (e) { /* 存储超限忽略 */ }
  return U.complianceRules;
};

/* ================= 设备纳管预配生成器（onboarding plan） =================
 * 按厂家生成让设备可被纳管（SSH / SNMP v3 / LLDP / Trap）所需的命令清单，分两类：
 *   auto   —— 非交互行：可经「配置变更下发」的安全闸门直接下发；
 *   manual —— 交互行：命令中途弹口令提示（华为/H3C 的 usm-user 建号），需在设备控制台手工执行。
 * 命令口径来自真机验证（华为 YunShan 禁 v2c 与 SHA-1；usm-user 建号不带组名需单独挂组等）。 */
U.onboardPlan = (opts) => {
  const o = opts || {};
  const vendor = ['huawei', 'h3c', 'cisco'].indexOf(o.vendor) >= 0 ? o.vendor : 'huawei';
  const u = {
    group: String(o.v3Group || 'NetTopoGrp').replace(/[^\w.-]/g, '').slice(0, 32) || 'NetTopoGrp',
    user: String(o.v3User || 'nettopov3').replace(/[^\w.-]/g, '').slice(0, 32) || 'nettopov3',
    auth: String(o.v3AuthPass || 'NetTopoAuth1').slice(0, 128),
    priv: String(o.v3PrivPass || 'NetTopoPriv1').slice(0, 128)
  };
  const want = { ssh: o.ssh !== false, snmp: o.snmp !== false, lldp: o.lldp !== false };
  const auto = [], manual = [], notes = [];
  if (vendor === 'huawei') {
    if (want.ssh) auto.push('stelnet server enable');
    if (want.snmp) {
      auto.push('snmp-agent',
        'snmp-agent protocol source-status all-interface',
        'snmp-agent sys-info version v3',
        'snmp-agent group v3 ' + u.group + ' privacy read-view ViewDefault');
      manual.push(
        { cmd: 'snmp-agent usm-user v3 ' + u.user + ' authentication-mode sha2-256', note: '回车后按提示输入认证口令两次：' + u.auth },
        { cmd: 'snmp-agent usm-user v3 ' + u.user + ' privacy-mode aes128', note: '回车后按提示输入加密口令两次：' + u.priv },
        { cmd: 'snmp-agent usm-user v3 ' + u.user + ' ' + u.group, note: '把用户挂入组（该固件 usm-user 建号不带组名，需单独执行）' });
      auto.push('snmp-agent trap enable');
    }
    if (want.lldp) auto.push('lldp enable');
    notes.push('华为 YunShan/新固件：SNMP 仅 v3（禁 v2c），认证仅 SHA-2 系（禁 SHA-1/MD5）——采集侧认证档位选 sha2-256、加密选 aes128。');
  } else if (vendor === 'h3c') {
    if (want.ssh) auto.push('ssh server enable');
    if (want.snmp) {
      auto.push('snmp-agent',
        'snmp-agent sys-info version v3',
        'snmp-agent group v3 ' + u.group + ' privacy',
        'snmp-agent trap enable');
      manual.push(
        { cmd: 'snmp-agent usm-user v3 ' + u.user + ' ' + u.group + ' authentication-mode sha-256', note: '回车后按提示输入认证口令两次：' + u.auth },
        { cmd: 'snmp-agent usm-user v3 ' + u.user + ' ' + u.group + ' privacy-mode aes128', note: '回车后按提示输入加密口令两次：' + u.priv });
    }
    if (want.lldp) auto.push('lldp enable');
    notes.push('H3C Comware：SNMP v3 组需 privacy 档；usm-user 建号即交互输入口令，经控制台完成。');
  } else {
    if (want.snmp) {
      auto.push('snmp-server group ' + u.group + ' v3 priv',
        'snmp-server user ' + u.user + ' ' + u.group + ' v3 auth sha ' + u.auth + ' priv aes 128 ' + u.priv,
        'snmp-server enable traps');
    }
    if (want.lldp) auto.push('lldp run');
    notes.push('思科 IOS：snmp-server user 的明文口令在配置中即时散列为本地化密文，下发后回读不可比对原文；SSH 开通另依赖域名与 RSA 密钥（crypto key generate rsa），不在本向导内。');
  }
  notes.push('账号口令策略（首次登录改密、复杂度）不在本向导范围，请按现场规范在设备侧维护。');
  return { vendor: vendor, auto: auto, manual: manual, notes: notes };
};

/** 对一份配置文本执行检查：每条启用规则返回 {pass, lines}（禁止类为命中行，必须类为已匹配行） */
U.checkCompliance = (text, rules) => {
  // 单行限长：防超大行（压缩/粘贴异常）拖慢逐行正则扫描
  const lines = String(text == null ? '' : text).replace(/\r\n/g, '\n').split('\n')
    .map(l => l.length > 10000 ? l.slice(0, 10000) : l);
  const results = [];
  let passed = 0, failed = 0;
  for (const r of (Array.isArray(rules) ? rules : [])) {
    if (!r || !r.re || r.enabled === false) continue;
    const hit = [];
    for (const ln of lines) {
      if (hit.length >= 20) break;
      if (r.re.test(ln)) hit.push(ln.trim().slice(0, 200));
    }
    const pass = r.negate ? hit.length === 0 : hit.length > 0;
    if (pass) passed++; else failed++;
    results.push({ id: r.id, name: r.name, negate: !!r.negate, note: r.note || '', pass, lines: hit });
  }
  return { results, passed, failed };
};

/** 合规扫描结果 → 报告行（导出 Excel/CSV 用；scanRows: [{device, host, time, rep}]，time 已格式化） */
U.buildComplianceReportRows = (scanRows) => {
  const rows = [['设备', '管理地址', '规则', '类型', '结果', '命中行/说明', '备份时间']];
  for (const r of (Array.isArray(scanRows) ? scanRows : [])) {
    if (!r || !r.rep || !Array.isArray(r.rep.results)) continue;
    for (const res of r.rep.results) {
      rows.push([
        String(r.device || ''), String(r.host || ''),
        String(res.name || ''),
        res.negate ? '禁止出现' : '必须存在',
        res.pass ? '通过' : '违规',
        res.lines && res.lines.length ? res.lines[0] : (res.negate ? '（无命中）' : '（未找到匹配行）'),
        String(r.time || '')
      ]);
    }
  }
  return rows;
};

/* ---------- 工程文件口令加密（PBKDF2-SHA256 + AES-GCM，浏览器/Node 通用 WebCrypto） ---------- */
const _subtle = () => ((typeof globalThis !== 'undefined' && globalThis.crypto && globalThis.crypto.subtle) ? globalThis.crypto.subtle : null);
U.isProjectCryptoAvailable = () => !!_subtle();
const _b64enc = (u8) => { let s = ''; for (let i = 0; i < u8.length; i += 0x8000) s += String.fromCharCode.apply(null, u8.subarray(i, i + 0x8000)); return btoa(s); };
const _b64dec = (s) => { const bin = atob(String(s || '')); const u8 = new Uint8Array(bin.length); for (let i = 0; i < bin.length; i++) u8[i] = bin.charCodeAt(i); return u8; };
/** 加密工程文本 → 信封 JSON（{"app":"NetTopo-Enc",salt,iv,ct}） */
U.encryptProjectText = async (text, pass) => {
  const subtle = _subtle();
  if (!subtle) throw new Error('当前环境不支持 WebCrypto');
  pass = String(pass == null ? '' : pass);
  if (!pass) throw new Error('口令为空');
  const te = new TextEncoder();
  const salt = globalThis.crypto.getRandomValues(new Uint8Array(16));
  const iv = globalThis.crypto.getRandomValues(new Uint8Array(12));
  const key = await subtle.importKey('raw', te.encode(pass), 'PBKDF2', false, ['deriveKey']);
  const dk = await subtle.deriveKey({ name: 'PBKDF2', salt, iterations: 120000, hash: 'SHA-256' }, key, { name: 'AES-GCM', length: 256 }, false, ['encrypt']);
  const ct = new Uint8Array(await subtle.encrypt({ name: 'AES-GCM', iv }, dk, te.encode(String(text))));
  return JSON.stringify({ app: 'NetTopo-Enc', v: 1, kdf: 'PBKDF2-SHA256-120000', salt: _b64enc(salt), iv: _b64enc(iv), ct: _b64enc(ct) });
};
/** 解密信封 JSON → 原文本；口令错误/损坏时抛错 */
U.decryptProjectText = async (envText, pass) => {
  const subtle = _subtle();
  if (!subtle) throw new Error('当前环境不支持 WebCrypto');
  let env;
  try { env = JSON.parse(String(envText)); } catch (e) { throw new Error('信封格式损坏'); }
  if (!env || env.app !== 'NetTopo-Enc' || !env.salt || !env.iv || !env.ct) throw new Error('不是加密工程文件');
  const te = new TextEncoder();
  const key = await subtle.importKey('raw', te.encode(String(pass == null ? '' : pass)), 'PBKDF2', false, ['deriveKey']);
  const dk = await subtle.deriveKey({ name: 'PBKDF2', salt: _b64dec(env.salt), iterations: 120000, hash: 'SHA-256' }, key, { name: 'AES-GCM', length: 256 }, false, ['decrypt']);
  const pt = await subtle.decrypt({ name: 'AES-GCM', iv: _b64dec(env.iv) }, dk, _b64dec(env.ct));
  return new TextDecoder().decode(pt);
};

/* ---------- 子网分组（按 /24 网段归类设备） ---------- */
U.ipv4ToInt = (ip) => {
  const m = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(String(ip || '').trim());
  if (!m) return null;
  const p = m.slice(1).map(Number);
  if (p.some(v => v > 255)) return null;
  return ((p[0] << 24) | (p[1] << 16) | (p[2] << 8) | p[3]) >>> 0;
};
U.intToIpv4 = (n) => [n >>> 24, (n >>> 16) & 255, (n >>> 8) & 255, n & 255].join('.');
U.subnetOf = (ip, bits) => {
  bits = bits == null ? 24 : bits;
  if (!Number.isInteger(bits) || bits < 0 || bits > 32) return null; // 越界位宽不产出非法 CIDR（如 /64 实际按 /32 移位）
  const n = U.ipv4ToInt(ip);
  if (n == null) return null;
  const mask = bits === 0 ? 0 : (~0 << (32 - bits)) >>> 0;
  return U.intToIpv4((n & mask) >>> 0) + '/' + bits;
};

/* 掩码位 → 点分十进制：24 → 255.255.255.0；非法/缺省回退 24 */
U.maskBitsToDotted = (bits) => {
  let n = parseInt(bits, 10);
  if (!Number.isFinite(n) || n < 0 || n > 32) n = 24;
  const mask = n === 0 ? 0 : (~0 << (32 - n)) >>> 0;
  return [(mask >>> 24) & 255, (mask >>> 16) & 255, (mask >>> 8) & 255, mask & 255].join('.');
};

/* 掩码位 → 反掩码（通配掩码，点分）：24 → 0.0.0.255；非法/缺省回退 24 位 */
U.maskBitsToWildcard = (bits) => {
  let n = parseInt(bits, 10);
  if (!Number.isFinite(n) || n < 0 || n > 32) n = 24;
  const w = n === 0 ? 0xffffffff : (~(~0 << (32 - n))) >>> 0;
  return [(w >>> 24) & 255, (w >>> 16) & 255, (w >>> 8) & 255, w & 255].join('.');
};

/* 掩码位 → CIDR 前缀：24 → '/24'；非法/缺省回退 24 位 */
U.maskBitsToCidr = (bits) => {
  let n = parseInt(bits, 10);
  if (!Number.isFinite(n) || n < 0 || n > 32) n = 24;
  return '/' + n;
};

/* CIDR 网段 → 点分掩码：192.168.1.0/24 → 255.255.255.0；非法回退 24 位 */
U.cidrMask = (cidr) => {
  const m = /^\d{1,3}(?:\.\d{1,3}){3}\/(\d{1,2})$/.exec(String(cidr || '').trim());
  return m ? U.maskBitsToDotted(parseInt(m[1], 10)) : '255.255.255.0';
};

/* ---------- IP 子网计算器 ---------- */
/* 掩码文本 → 掩码位：支持 '/24'、整数、点分掩码（255.255.255.192）、反掩码（0.0.0.63）。
 * 按「连续 1 前缀」识别正掩码，按「连续 0 前缀」识别反掩码；混合型（如 0.1.0.0）非法返回 null。 */
U.maskTextToBits = (v) => {
  if (v == null) return null;
  const s = String(v).trim();
  if (!s) return null;
  if (/^\/?(\d{1,2})$/.test(s)) {
    const b = parseInt(s.replace(/^\//, ''), 10);
    return (b >= 0 && b <= 32) ? b : null;
  }
  const m = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(s);
  if (!m) return null;
  const parts = m.slice(1).map(Number);
  if (parts.some(x => x > 255)) return null;
  const n = ((parts[0] << 24) | (parts[1] << 16) | (parts[2] << 8) | parts[3]) >>> 0;
  const ones = (c) => { let k = 0; while (c) { c &= c - 1; k++; } return k; };
  const prefixMask = (bits) => (bits === 0 ? 0 : (~0 << (32 - bits)) >>> 0);
  const onesN = ones(n);
  if ((((n & prefixMask(onesN)) >>> 0) === n) || onesN === 0) return onesN; // 正掩码（前缀连续 1；& 结果转回无符号再比较）
  const wc = (~n) >>> 0;
  const onesW = ones(wc);
  if ((((wc & prefixMask(onesW)) >>> 0) === wc)) return onesW; // 反掩码（wc 为前缀连续 1，前缀位 = ones(wc)）
  return null;
};

/* 「IP[/掩码| 空格 掩码]」输入解析 → {ip, bits}；bits 可能为 null（未给掩码），整体非法返回 null */
U.parseIpMaskText = (text) => {
  const s = String(text == null ? '' : text).trim();
  if (!s) return null;
  const m = /^([0-9.]+)(?:[\s/]+(\S+))?$/.exec(s);
  if (!m) return null;
  if (U.ipv4ToInt(m[1]) == null) return null;
  let bits = null;
  if (m[2] != null && String(m[2]).trim()) {
    bits = U.maskTextToBits(m[2]);
    if (bits == null) return null;
  }
  return { ip: m[1], bits };
};

/* 子网计算：返回 {ip, bits, network, broadcast, mask, wildcard, first, last, total, usable, kind}；
 * kind = 'network'|'broadcast'|'host'；/31 按 RFC 3021 两个可用地址；/32 视为单主机。非法返回 null。 */
U.subnetCalc = (ip, bits) => {
  let b = (typeof bits === 'string' || bits == null) ? U.maskTextToBits(bits == null ? '' : bits) : parseInt(bits, 10);
  if (!Number.isFinite(b)) b = 24; // 缺省 /24
  const n = U.ipv4ToInt(ip);
  if (n == null || b < 0 || b > 32) return null;
  const mask = b === 0 ? 0 : (~0 << (32 - b)) >>> 0;
  const net = (n & mask) >>> 0;
  const bc = (net | ((~mask) >>> 0)) >>> 0;
  const total = b === 0 ? 4294967296 : Math.pow(2, 32 - b);
  let first, last, usable;
  if (b >= 32) { first = net; last = net; usable = 1; }
  else if (b === 31) { first = net; last = bc; usable = 2; }
  else { first = net + 1; last = bc - 1; usable = total - 2; }
  return {
    ip: U.intToIpv4(n), bits: b,
    network: U.intToIpv4(net), broadcast: U.intToIpv4(bc),
    mask: U.maskBitsToDotted(b), wildcard: U.maskBitsToWildcard(b),
    first: U.intToIpv4(first), last: U.intToIpv4(last),
    total, usable,
    kind: b >= 31 ? 'host' : (n === net ? 'network' : (n === bc ? 'broadcast' : 'host'))
  };
};

/* ---------- 拓扑快速搜索（Ctrl+F，画布定位） ----------
 * 设备匹配：名称 / 类型标签 / 管理地址 / 备注 / 型号 / 软件版本 / VLAN 编号与 IP；
 * 连线匹配：两端接口 / 两端 IP / 备注。名称命中优先，其次其他设备字段，最后连线。
 * 返回 [{kind:'node'|'link', id, title, sub}]，最多 limit 条（默认 20）。 */
U.searchTopology = (nodes, links, query, limit) => {
  const q = String(query == null ? '' : query).trim().toLowerCase();
  if (!q) return [];
  limit = Math.max(1, Math.min(100, parseInt(limit, 10) || 20));
  const has = (s) => String(s == null ? '' : s).toLowerCase().indexOf(q) >= 0;
  const nameHits = [], nodeHits = [];
  for (const n of nodes || []) {
    if (!n) continue;
    const t = U.getType(n.type);
    if (has(n.name)) {
      nameHits.push({ kind: 'node', id: n.id, title: n.name, sub: (t && t.label) || '' });
      continue;
    }
    const mg = U.nodeMgmts(n).find(ip => has(ip));
    const vlan = (n.vlans || []).find(v => has(v.id) || has(v.ip));
    if (mg) nodeHits.push({ kind: 'node', id: n.id, title: n.name, sub: '管理地址 ' + mg });
    else if (vlan) nodeHits.push({ kind: 'node', id: n.id, title: n.name, sub: 'VLAN ' + vlan.id + ' ' + vlan.ip });
    else if (has(n.note)) nodeHits.push({ kind: 'node', id: n.id, title: n.name, sub: '备注' });
    else if (has(n.model)) nodeHits.push({ kind: 'node', id: n.id, title: n.name, sub: '型号 ' + n.model });
    else if (has(n.osver)) nodeHits.push({ kind: 'node', id: n.id, title: n.name, sub: '版本 ' + n.osver });
    else if (t && has(t.label)) nodeHits.push({ kind: 'node', id: n.id, title: n.name, sub: '类型 ' + t.label });
  }
  const byId = new Map((nodes || []).map(n => [n.id, n]));
  const linkHits = [];
  for (const l of links || []) {
    if (!l) continue;
    const na = byId.get(l.a), nb = byId.get(l.b);
    if (!na || !nb) continue;
    let field = null;
    if (has(l.aIf) || has(l.bIf)) field = '接口';
    else if (has(l.aIp)) field = 'IP ' + l.aIp;
    else if (has(l.bIp)) field = 'IP ' + l.bIp;
    else if (has(l.note)) field = '备注';
    if (!field) continue;
    linkHits.push({ kind: 'link', id: l.id, title: na.name + ' ⇄ ' + nb.name, sub: field === '接口' ? ('接口 ' + (has(l.aIf) ? l.aIf : l.bIf)) : field });
  }
  return nameHits.concat(nodeHits).slice(0, limit).concat(linkHits).slice(0, limit);
};

/* 解析 VLAN 表达式为编号列表：支持单个（10）、逗号/分号（10,20;30）、
 * 空格（10 20）、范围（10-20、10 to 20）。返回升序去重的数字数组。 */
U.parseVlans = (v) => {
  const s = String(v == null ? '' : v).trim();
  if (!s) return [];
  const out = new Set();
  const norm = s.replace(/\s*to\s*/gi, '-').replace(/\s*-\s*/g, '-');
  for (const seg of norm.split(/[,，;；\s]+/).filter(Boolean)) {
    const m = /^(\d{1,4})(?:-(\d{1,4}))?$/.exec(seg);
    if (!m) continue;
    const a = parseInt(m[1], 10), b = m[2] ? parseInt(m[2], 10) : a;
    if (a < 1 || a > 4094 || b < 1 || b > 4094) continue;
    const lo = Math.min(a, b), hi = Math.max(a, b);
    for (let i = lo; i <= hi; i++) out.add(i);
  }
  return [...out].sort((x, y) => x - y);
};
/* 子网分组配色（按组序号循环取色） */
U.SUBNET_COLORS = ['#6366f1', '#0ea5e9', '#10b981', '#f59e0b', '#ef4444', '#8b5cf6', '#14b8a6', '#f97316', '#84cc16', '#ec4899', '#06b6d4', '#a3e635'];
/* 按接口 IP 网段（优先）/ 管理 IP 网段（兜底）把设备归组，返回可绘制区域 */
U.subnetGroups = (nodes, links, names) => U.subnetGroupsFrom(U.subnetPartition(nodes, links), nodes, names);

/* 网段归组（纯数据段，与节点坐标无关）：[{key, nodeIds[]}]，key 升序。
 * 独立导出供渲染层缓存——拖拽/缩放只改坐标，归组结果不必每帧重算；
 * subnetGroupsFrom 的几何段是 O(组成员) 的轻量计算，随坐标照算。 */
U.subnetPartition = (nodes, links) => {
  const linkIps = new Map(); // nodeId -> [ip...]
  for (const l of links || []) {
    if (!linkIps.has(l.a)) linkIps.set(l.a, []);
    if (!linkIps.has(l.b)) linkIps.set(l.b, []);
    if (l.aIp) linkIps.get(l.a).push(l.aIp);
    if (l.bIp) linkIps.get(l.b).push(l.bIp);
  }
  const primaryOf = (n) => {
    // 优先接口 IP：出现次数最多的网段；其次管理 IP 网段
    const ips = linkIps.get(n.id) || [];
    const cnt = new Map();
    for (const ip of ips) { const s = U.subnetOf(ip); if (s) cnt.set(s, (cnt.get(s) || 0) + 1); }
    let best = null, bestC = 0;
    for (const [s, c] of cnt) {
      if (c > bestC || (c === bestC && (best == null || s < best))) { best = s; bestC = c; }
    }
    if (best) return best;
    const m0 = U.nodeMgmts(n)[0];
    return m0 ? U.subnetOf(m0) : null;
  };
  const groups = new Map();
  for (const n of nodes || []) {
    const s = primaryOf(n);
    if (!s) continue;
    if (!groups.has(s)) groups.set(s, { key: s, nodeIds: [] });
    groups.get(s).nodeIds.push(n.id);
  }
  return [...groups.values()]
    .sort((a, b) => (a.key < b.key ? -1 : a.key > b.key ? 1 : 0))
    .map(g => ({ key: g.key, nodeIds: g.nodeIds }));
};

/** 由归组结果 + 节点当前坐标生成分组框（subnetGroups 的几何段；names 为自定义分组名） */
U.subnetGroupsFrom = (parts, nodes, names) => {
  names = names || {};
  const byId = new Map((nodes || []).map(n => [n.id, n])); // id -> 节点：组内成员解析用
  const pad = 26;
  return (parts || [])
    .map((g, i) => {
      const rects = g.nodeIds.map(id => byId.get(id)).filter(Boolean);
      const [rx0] = U.spreadMinMax(rects.map(r => r.x));
      const [ry0] = U.spreadMinMax(rects.map(r => r.y));
      const [, rx2] = U.spreadMinMax(rects.map(r => r.x + r.w));
      const [, ry2] = U.spreadMinMax(rects.map(r => r.y + r.h));
      const x0 = (rects.length ? rx0 : 0) - pad;
      const y0 = (rects.length ? ry0 : 0) - pad;
      const x1 = (rects.length ? rx2 : 0) + pad;
      const y1 = (rects.length ? ry2 : 0) + pad;
      const custom = names[g.key];
      const n = g.nodeIds.length;
      return {
        key: g.key,
        cidr: g.key,
        name: custom ? custom + '（' + g.key + '·' + n + '台）' : g.key + ' · ' + n + '台',
        color: U.SUBNET_COLORS[i % U.SUBNET_COLORS.length],
        nodeIds: g.nodeIds,
        x: x0, y: y0, w: x1 - x0, h: y1 - y0
      };
    });
};

/* ---------- 设备配置生成（模板驱动，支持自定义厂家风格） ---------- */
/* 内置模板：huawei / cisco；占位符（模板中未提供的占位符原样保留）：
   设备级（设备头/无接口行/接口行可用）：
     {name}    设备名称
     {mgmt}    管理地址（无则显示 —）
     {type}    设备类型中文名（如 路由器）
     {comment} 注释符（如 # / !）
   接口级（接口块/接入端口行可用）：
     {iface}    本端接口名（如 GE0/0/1）
     {ip}       本端接口 IP
     {mask}     子网掩码，点分形式（255.255.255.0）
     {maskCidr} 子网掩码，CIDR 形式（/24）
     {wildcard} 子网掩码的反掩码/通配掩码（0.0.0.255，Cisco ACL/OSPF 常用）
     {peer}     对端设备名
     {peerIf}   对端接口名（如 GE1/0/1）
     {peerSuffix} 对端接口前缀（:GE1/0/1，无对端接口则为空，兼容旧模板）
     {bw}       链路带宽（如 1G）
     {vlan}     自动分配的 VLAN 号
   路由级（路由行可用）：
     {subnet}   远端网段 CIDR（如 192.168.1.0/24）
     {net}      远端网段地址（无前缀，如 192.168.1.0）
     {mask}     远端网段点分掩码（255.255.255.0）
     {maskCidr} 远端网段 CIDR（/24）
     {wildcard} 远端网段反掩码（0.0.0.255）
     {nextHop}  下一跳 IP（对端接口 IP） */
U.CONFIG_TEMPLATES = {
  huawei: {
    key: 'huawei', label: '华为', builtin: true, comment: '#',
    deviceHeader: '{comment} {name}  管理: {mgmt}  [{type}]',
    noIface: '{comment} （无接口配置）',
    interface: [
      'interface {iface}',
      ' ip address {ip} {mask}',
      ' description -> {peer}{peerSuffix}'
    ],
    switchAccess: [
      ' port link-type access',
      ' port default vlan {vlan}'
    ],
    vlanTrunk: [
      ' port link-type trunk',
      ' port trunk allow-pass vlan {vlanList}'
    ],
    vlanHybrid: [
      ' port link-type hybrid',
      ' port hybrid tagged vlan {vlanList}'
    ],
    svi: [
      'interface vlan {vid}',
      ' ip address {ip} {mask}'
    ],
    route: 'ip route-static {net} {mask} {nextHop}',
    vlanLine: 'vlan {vlan}'
  },
  h3c: {
    key: 'h3c', label: 'H3C（华三）', builtin: true, comment: '#',
    deviceHeader: '{comment} {name}  管理: {mgmt}  [{type}]',
    noIface: '{comment} （无接口配置）',
    interface: [
      'interface {iface}',
      ' ip address {ip} {mask}',
      ' description -> {peer}{peerSuffix}'
    ],
    switchAccess: [
      ' port link-type access',
      ' port default vlan {vlan}'
    ],
    vlanTrunk: [
      ' port link-type trunk',
      ' port trunk permit vlan {vlanList}'
    ],
    vlanHybrid: [
      ' port link-type hybrid',
      ' port hybrid vlan {vlanList} tagged'
    ],
    svi: [
      'interface Vlan-interface{vid}',
      ' ip address {ip} {mask}'
    ],
    route: 'ip route-static {net} {mask} {nextHop}',
    vlanLine: 'vlan {vlan}'
  },
  ruijie: {
    key: 'ruijie', label: '锐捷', builtin: true, comment: '!',
    deviceHeader: '{comment} {name}  管理: {mgmt}  [{type}]',
    noIface: '{comment} （无接口配置）',
    interface: [
      'interface {iface}',
      ' ip address {ip} {mask}',
      ' description -> {peer}{peerSuffix}',
      ' no shutdown'
    ],
    switchAccess: [
      ' switchport mode access',
      ' switchport access vlan {vlan}'
    ],
    vlanTrunk: [
      ' switchport mode trunk',
      ' switchport trunk allowed vlan {vlanCsv}'
    ],
    vlanHybrid: [
      ' switchport mode hybrid',
      ' switchport hybrid vlan {vlanCsv} tagged'
    ],
    svi: [
      'interface vlan {vid}',
      ' ip address {ip} {mask}',
      ' no shutdown'
    ],
    route: 'ip route {net} {mask} {nextHop}',
    vlanLine: 'vlan {vlan}'
  },
  cisco: {
    key: 'cisco', label: '思科', builtin: true, comment: '!',
    deviceHeader: '{comment} {name}  管理: {mgmt}  [{type}]',
    noIface: '{comment} （无接口配置）',
    interface: [
      'interface {iface}',
      ' ip address {ip} {mask}',
      ' description -> {peer}{peerSuffix}',
      ' no shutdown'
    ],
    switchAccess: [
      ' switchport mode access',
      ' switchport access vlan {vlan}'
    ],
    vlanTrunk: [
      ' switchport mode trunk',
      ' switchport trunk allowed vlan {vlanCsv}'
    ],
    // 思科无原生 hybrid，近似为 trunk（可手动调整）
    vlanHybrid: [
      ' switchport mode trunk',
      ' switchport trunk allowed vlan {vlanCsv}'
    ],
    svi: [
      'interface vlan {vid}',
      ' ip address {ip} {mask}',
      ' no shutdown'
    ],
    route: 'ip route {net} {mask} {nextHop}',
    vlanLine: 'vlan {vlan}'
  }
};
// 原型置空（Object.create(null)）：n.vendor 来自工程文件，'constructor'/'toString' 之类的键
// 在普通对象上会取到原型成员（Object 构造函数 → 「生成配置」整体退化成字符串 "undefined"），
// 置空后这类键一律取不到，自动回落到全局模板
U.cfgTemplates = () => Object.assign(Object.create(null), U.CONFIG_TEMPLATES, U.customCfgTemplates || {});
U.getCfgTemplate = (key) => U.cfgTemplates()[key] || U.cfgTemplates().huawei;
U.saveCustomCfgTemplates = () => {
  try { localStorage.setItem('nettopo.cfgTemplates', JSON.stringify(U.customCfgTemplates || {})); } catch (e) {}
};
/* 自定义配置模板键白名单重建：丢弃 __proto__/constructor/prototype 等危险键，
 * 防 Object.assign 合并时原型污染（CWE-1321）。localStorage 与本机/工程文件数据均走此清洗。 */
function cleanCfgTemplates(raw) {
  const SAFE_KEY = /^[A-Za-z0-9_-]{1,64}$/;
  const DANGEROUS = new Set(['__proto__', 'constructor', 'prototype']);
  const out = {};
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return out;
  for (const [k, v] of Object.entries(raw)) {
    if (!SAFE_KEY.test(k) || DANGEROUS.has(k)) continue;
    if (!v || typeof v !== 'object' || Array.isArray(v)) continue;
    out[k] = v;
  }
  return out;
}
U.loadCustomCfgTemplates = () => {
  try { U.customCfgTemplates = cleanCfgTemplates(JSON.parse(localStorage.getItem('nettopo.cfgTemplates') || '{}')); }
  catch (e) { U.customCfgTemplates = {}; }
};
/** 合并工程文件携带的自定义配置模板（白名单过滤；工程覆盖本机同名；返回新增/覆盖数量） */
U.mergeCustomCfgTemplates = (raw) => {
  const fromProj = cleanCfgTemplates(raw);
  const merged = Object.assign({}, U.customCfgTemplates || {});
  for (const [k, v] of Object.entries(fromProj)) merged[k] = v;
  U.customCfgTemplates = merged;
  U.saveCustomCfgTemplates();
  return Object.keys(fromProj).length;
};
U.generateConfigs = (nodes, links, vendor, opts) => {
  vendor = vendor || 'huawei';
  opts = opts || {};
  const baseTpl = typeof vendor === 'object' ? vendor : U.getCfgTemplate(vendor);
  if (!baseTpl) return '';
  // only: 只生成这些设备的配置（Set<id>，空集合则不生成任何设备）；nodes 仍传全量，用于对端名称解析
  const only = opts.only instanceof Set ? opts.only : null;
  const targets = only ? nodes.filter(n => only.has(n.id)) : nodes;
  // 设备级图标：内置 key 或图片 dataURL
  const tplOf = (n) => {
    if (typeof vendor === 'object') return baseTpl; // 直接传模板对象时统一使用
    if (n && typeof n.vendor === 'string' && n.vendor) {
      const t = U.cfgTemplates()[n.vendor];
      if (t) return t;
    }
    return baseTpl;
  };
  const byId = new Map(nodes.map(n => [n.id, n]));
  const fill = (s, map) => String(s).replace(/\{(\w+)\}/g, (m, k) => map[k] != null ? map[k] : m);
  // 直连子网 / 邻居子网（用于静态路由）
  const linkOf = new Map();
  for (const n of nodes) linkOf.set(n.id, []);
  // 手工编辑的工程 JSON 可能出现悬空链路引用（shortestPath/validateTopology 均有防御，此处同口径）：
  // 按端各自入表——只有一端悬空时，有效端仍要生成接口/路由候选（对端名显示 ?），自环只入一次
  for (const l of links) {
    if (linkOf.has(l.a)) linkOf.get(l.a).push(l);
    if (linkOf.has(l.b) && l.b !== l.a) linkOf.get(l.b).push(l);
  }
  const out = [];
  // 已知非路由设备类型不生成静态路由（与注释语义一致；自定义类型保留推导能力）
  const NON_ROUTE_TYPES = new Set(['switch', 'server', 'pc', 'other']);
  for (const n of targets) {
    const tpl = tplOf(n);
    if (!tpl) continue;
    const sec = [];
    sec.push(fill(tpl.deviceHeader, { comment: tpl.comment, name: n.name || '', mgmt: U.nodeMgmts(n).join(', ') || '—', type: U.getType(n.type).label }));
    const intfs = [];
    // 走 linkOf 邻接表（上面已为静态路由建好）：全量扫 links 是 O(节点×链路)，千节点工程秒级卡顿
    for (const l of linkOf.get(n.id) || []) {
      let ifn, ip, peerId, peerIf, bw, l2, vlan, vlanMode, maskBits;
      if (l.a === n.id) { ifn = l.aIf; ip = l.aIp; peerId = l.b; peerIf = l.bIf; bw = l.bw; l2 = !!l.aL2; vlan = String(l.aVlan || '').trim(); vlanMode = l.aVlanMode || 'access'; maskBits = l.aMask; }
      else { ifn = l.bIf; ip = l.bIp; peerId = l.a; peerIf = l.aIf; bw = l.bw; l2 = !!l.bL2; vlan = String(l.bVlan || '').trim(); vlanMode = l.bVlanMode || 'access'; maskBits = l.bMask; }
      if (!ifn) continue;
      const peer = byId.get(peerId);
      // 掩码位：按链路配置生成（缺省 24），二层接口不使用
      const bits = l2 ? 0 : (parseInt(maskBits, 10) > 0 && parseInt(maskBits, 10) <= 32 ? parseInt(maskBits, 10) : 24);
      intfs.push({ ifn, ip, peer: peer ? peer.name : '?', peerIf, bw, l2, vlan, vlanMode, maskBits: bits, subnet: U.subnetOf(ip, bits) });
    }
    const vlanDefs = new Set(); // 需要生成 vlan 定义的编号（显式 L2 VLAN + 自动接入 VLAN + SVI）
    const addVlanDefs = (expr) => { for (const vn of U.parseVlans(expr)) vlanDefs.add(vn); };
    if (!intfs.length) {
      sec.push(fill(tpl.noIface, { comment: tpl.comment, name: n.name || '', mgmt: U.nodeMgmts(n).join(', ') || '—', type: U.getType(n.type).label }));
    } else {
      for (const it of intfs) {
        sec.push('');
        // VLAN 只来自接口显式配置（连线弹窗勾选二层并填写 VLAN）；不做自动分配
        const effVlan = it.vlan;
        // 展开接口上的 VLAN 表达式（支持 10、10,20、10-20、10 to 20）
        const vlanNums = U.parseVlans(effVlan);
        const vlanSingle = vlanNums.length ? String(vlanNums[0]) : effVlan;
        const map = {
          iface: it.ifn, ip: it.ip || '未配置', mask: U.maskBitsToDotted(it.maskBits), maskCidr: U.maskBitsToCidr(it.maskBits), wildcard: U.maskBitsToWildcard(it.maskBits), peer: it.peer,
          peerIf: it.peerIf || '', peerSuffix: it.peerIf ? ':' + it.peerIf : '',
          bw: U.formatBw(it.bw) || '', vlan: vlanSingle,
          vlanList: vlanNums.join(' '), vlanCsv: vlanNums.join(','),
          comment: tpl.comment, name: n.name || '', mgmt: U.nodeMgmts(n).join(', ') || '—', type: U.getType(n.type).label
        };
        // 二层接口：不配置 IP 地址；三层接口照常配置
        const ifaceLines = (tpl.interface || []).filter(ln => !(it.l2 && /ip\s+address/i.test(ln)));
        for (const line of ifaceLines) sec.push(fill(line, map));
        // 二层接口 VLAN 配置（按模式：access / trunk / hybrid，仅显式配置）；与 VLAN 定义区一致，受 opts.vlan 开关控制
        if (opts.vlan !== false && it.l2 && effVlan) {
          addVlanDefs(effVlan); // 展开的每个 VLAN 编号都生成 vlan 定义
          const vlanTpl = it.vlanMode === 'trunk' ? tpl.vlanTrunk : (it.vlanMode === 'hybrid' ? tpl.vlanHybrid : tpl.switchAccess || tpl.vlanTrunk);
          for (const line of (vlanTpl || [])) sec.push(fill(line, map));
        }
      }
    }
    // 三层 VLAN 接口（SVI）：interface vlan + ip address（受 opts.vlan 开关控制，与 VLAN 定义一致）
    if (opts.vlan !== false && Array.isArray(n.vlans) && n.vlans.length) {
      for (const v of n.vlans) {
        const vid = String(v.id || '').trim(), vip = String(v.ip || '').trim();
        if (!vid || !vip) continue;
        addVlanDefs(vid); // 设备配置（三层 VLAN 接口）的 VLAN 编号也生成 vlan 定义
        sec.push('');
        const sviMaskD = U.maskBitsToDotted(v.mask); // 设备 VLAN 接口可带掩码位，缺省 24
        for (const line of (tpl.svi || ['interface vlan {vid}', ' ip address {ip} {mask}'])) {
          sec.push(fill(line, { vid, ip: vip, mask: sviMaskD, maskCidr: U.maskBitsToCidr(v.mask), wildcard: U.maskBitsToWildcard(v.mask), comment: tpl.comment, name: n.name || '', mgmt: U.nodeMgmts(n).join(', ') || '—', type: U.getType(n.type).label }));
        }
      }
    }
    // VLAN 定义
    if (opts.vlan !== false && tpl.vlanLine && vlanDefs.size) {
      for (const v of [...vlanDefs].sort((a, b) => String(a).localeCompare(String(b), 'zh', { numeric: true }))) {
        sec.push('', fill(tpl.vlanLine, { vlan: v, comment: tpl.comment }));
      }
    }
    // 静态路由（路由器/防火墙/云）：经直连邻居到达其直连网段
    if (opts.routes && tpl.route && !NON_ROUTE_TYPES.has(n.type)) {
      const mine = new Set(intfs.filter(i => i.subnet).map(i => i.subnet));
      const routes = [];
      for (const l of linkOf.get(n.id) || []) {
        const otherId = l.a === n.id ? l.b : l.a;
        const other = byId.get(otherId);
        const peerIp = l.a === n.id ? l.bIp : l.aIp; // 下一跳 = 对端接口 IP
        if (!other || !peerIp) continue;
        for (const ol of linkOf.get(otherId) || []) {
          let oBits = (ol.a === otherId ? ol.aMask : ol.bMask);
          oBits = parseInt(oBits, 10) > 0 && parseInt(oBits, 10) <= 32 ? parseInt(oBits, 10) : 24;
          const oIp = ol.a === otherId ? ol.aIp : ol.bIp;
          const oSub = U.subnetOf(oIp, oBits);
          if (oSub && !mine.has(oSub)) {
            const netInt = U.ipv4ToInt(oSub.split('/')[0]);
            const oBits2 = parseInt((oSub.match(/\/(\d+)$/) || ['', '24'])[1], 10) || 24;
            const ROUTE_FILL = {
              subnet: oSub,
              net: netInt == null ? oSub.split('/')[0] : U.intToIpv4(netInt),
              mask: U.cidrMask(oSub),
              maskCidr: U.maskBitsToCidr(oBits2),
              wildcard: U.maskBitsToWildcard(oBits2),
              nextHop: peerIp,
              comment: tpl.comment
            };
            routes.push(fill(tpl.route, ROUTE_FILL));
          }
        }
      }
      const uniq = [...new Set(routes)];
      if (uniq.length) { sec.push('', tpl.comment + ' 静态路由（自动推导）'); for (const r of uniq) sec.push(r); }
    }
    out.push(sec.join('\n'));
  }
  return out.join('\n\n');
};

/* ---------- 生成前冲突检查 ---------- */
/* 检查项：
 *  error 设备名重复 / 接口 IP 重复 / 链路两端网段矛盾（三层对三层不在同网段）/ 无效 VLAN 表达式
 *  warn  管理地址重复 / 同网段地址掩码不一致 / 链路两端掩码或 VLAN 不一致 / 一端二层一端三层（正常桥接场景，仅提示） /
 *        接口重复使用 / 管理地址与接口 IP 相同
 * 返回 { ok, issues: [{level:'error'|'warn', device, msg}] } */
U.checkConfigs = (nodes, links) => {
  nodes = nodes || [];
  links = links || [];
  const issues = [];
  const add = (level, device, msg) => issues.push({ level, device, msg });
  const byId = new Map(nodes.map(n => [n.id, n]));
  const devName = (id) => { const n = byId.get(id); return n ? (String(n.name || '').trim() || String(n.id)) : String(id); };

  // 1. 设备名重复
  const nameCnt = new Map();
  for (const n of nodes) {
    const k = String(n.name || '').trim();
    if (k) nameCnt.set(k, (nameCnt.get(k) || 0) + 1);
  }
  for (const [k, c] of nameCnt) {
    if (c > 1) add('error', k, '设备名「' + k + '」重复（' + c + ' 台），生成的 hostname 会相互冲突');
  }

  // 2. 管理地址重复 / 与接口 IP 相同
  const mgmtSeen = new Map(); // ip -> [设备名]
  const ifaceIps = new Map(); // ip -> [{device, iface, link}]
  const regIfaceIp = (device, iface, ip, link) => {
    if (!U.ipv4ToInt(ip)) return;
    if (!ifaceIps.has(ip)) ifaceIps.set(ip, []);
    ifaceIps.get(ip).push({ device, iface, link });
  };
  for (const n of nodes) {
    for (const ip of U.nodeMgmts(n)) {
      if (!U.ipv4ToInt(ip)) continue;
      if (!mgmtSeen.has(ip)) mgmtSeen.set(ip, []);
      mgmtSeen.get(ip).push(devName(n.id));
    }
    for (const v of (Array.isArray(n.vlans) ? n.vlans : [])) {
      regIfaceIp(devName(n.id), 'VLAN' + String(v.id || ''), v.ip);
    }
  }
  for (const [ip, names] of mgmtSeen) {
    if (names.length > 1) add('warn', names[0], '管理地址 ' + ip + ' 被多台设备同时使用：' + names.join('、'));
  }
  // 3. 接口 IP 重复
  for (const l of links) {
    if (l.aIp) regIfaceIp(devName(l.a), l.aIf || '', l.aIp, l);
    if (l.bIp) regIfaceIp(devName(l.b), l.bIf || '', l.bIp, l);
  }
  for (const [ip, owners] of ifaceIps) {
    if (owners.length > 1) {
      // 同一链路两端填写相同 IP（终端直连等场景）：提示确认，不按错误处理
      const sameLink = owners.length === 2 && owners[0].link != null && owners[0].link === owners[1].link;
      const msg = 'IP ' + ip + ' 被多个接口使用：' + owners.map(o => o.device + (o.iface ? '/' + o.iface : '')).join('、');
      if (sameLink) add('warn', owners[0].device, msg + '（同一链路两端，请确认是否为终端直连场景）');
      else add('error', owners[0].device, msg);
    }
  }
  for (const [ip, names] of mgmtSeen) {
    if (ifaceIps.has(ip)) add('warn', names[0], '管理地址 ' + ip + ' 同时被用作接口 IP（' + ifaceIps.get(ip).map(o => o.device + (o.iface ? '/' + o.iface : '')).join('、') + '）');
  }

  // 4. 链路两端一致性 + 网段/掩码 + VLAN 有效性
  const ifaceUse = new Map(); // device|iface -> 次数
  const useIface = (device, iface) => {
    if (!iface) return;
    const k = device + '|' + iface;
    ifaceUse.set(k, (ifaceUse.get(k) || 0) + 1);
  };
  for (const l of links) {
    useIface(devName(l.a), l.aIf);
    useIface(devName(l.b), l.bIf);
    const aName = devName(l.a), bName = devName(l.b);
    const l2a = !!l.aL2, l2b = !!l.bL2;
    if (l2a !== l2b) {
      // 一端二层（交换机二层口接入）一端三层（路由器/防火墙三层口）属正常桥接场景，非矛盾：仅提示并存档为警告
      add('warn', aName, '链路 ' + aName + '(' + (l.aIf || '?') + ') ⇄ ' + bName + '(' + (l.bIf || '?') + ') 两端分别为二层/三层接口（正常桥接场景；生成配置时二层端不配 IP、三层端配 IP）');
    }
    if (!l2a && l.aIp && l.bIp) {
      const aBits = parseInt(l.aMask, 10) > 0 && parseInt(l.aMask, 10) <= 32 ? parseInt(l.aMask, 10) : 24;
      const bBits = parseInt(l.bMask, 10) > 0 && parseInt(l.bMask, 10) <= 32 ? parseInt(l.bMask, 10) : 24;
      const sa = U.subnetOf(l.aIp, aBits), sb = U.subnetOf(l.bIp, bBits);
      if (sa !== sb) add('error', aName, '链路 ' + aName + '(' + (l.aIf || '?') + ') ⇄ ' + bName + '(' + (l.bIf || '?') + ') 两端不在同一网段（' + sa + ' vs ' + sb + '）');
      else if (aBits !== bBits) add('warn', aName, '链路 ' + aName + '(' + (l.aIf || '?') + ') ⇄ ' + bName + '(' + (l.bIf || '?') + ') 两端掩码位不一致（/' + aBits + ' vs /' + bBits + '）');
    }
    for (const side of ['a', 'b']) {
      const vlan = String(l[side + 'Vlan'] || '').trim();
      if (l[side + 'L2'] && vlan && !U.parseVlans(vlan).length) {
        add('warn', side === 'a' ? aName : bName, '二层接口 VLAN「' + vlan + '」无效（需为 1-4094 的数字或范围）');
      }
      if (l[side + 'L2'] && l[side + 'VlanMode'] === 'access' && /[-,;，；\s]/.test(vlan)) {
        const first = U.parseVlans(vlan)[0];
        add('warn', side === 'a' ? aName : bName, 'access 模式 VLAN「' + vlan + '」含多个编号，生成时只取第一个' + (first ? '（' + first + '）' : ''));
      }
    }
    if (l2a && l2b && String(l.aVlan || '').trim() && String(l.bVlan || '').trim() && String(l.aVlan).trim() !== String(l.bVlan).trim()) {
      add('warn', aName, '二层链路 ' + aName + ' ⇄ ' + bName + ' 两端 VLAN 不一致（' + l.aVlan + ' vs ' + l.bVlan + '）');
    }
  }
  for (const [k, c] of ifaceUse) {
    if (c > 1) {
      const sep = k.indexOf('|');
      add('warn', k.slice(0, sep), '接口 ' + k.slice(sep + 1) + ' 被 ' + c + ' 条链路同时使用（同一接口只能接一条链路）');
    }
  }

  // 5. 同网段地址掩码不一致
  const netMask = new Map(); // 网络地址 -> Set(位数)
  const regNet = (ip, bits) => {
    const n = U.ipv4ToInt(ip);
    if (n == null) return;
    bits = parseInt(bits, 10);
    if (!(bits > 0 && bits <= 32)) bits = 24;
    const net = U.intToIpv4((n & ((~0 << (32 - bits)) >>> 0)) >>> 0);
    if (!netMask.has(net)) netMask.set(net, new Set());
    netMask.get(net).add(bits);
  };
  for (const n of nodes) {
    for (const v of (Array.isArray(n.vlans) ? n.vlans : [])) {
      if (v.ip) regNet(v.ip, v.mask);
    }
  }
  for (const l of links) {
    if (!l.aL2 && l.aIp) regNet(l.aIp, l.aMask);
    if (!l.bL2 && l.bIp) regNet(l.bIp, l.bMask);
  }
  for (const [net, bitsSet] of netMask) {
    if (bitsSet.size > 1) {
      const first = (nodes[0] && nodes[0].name) || '';
      add('warn', first, '网段 ' + net + ' 上存在不同掩码位：/' + [...bitsSet].sort((x, y) => x - y).join('、/'));
    }
  }

  // 6. SVI（三层 VLAN 接口）无对应二层端口
  for (const n of nodes) {
    for (const v of (Array.isArray(n.vlans) ? n.vlans : [])) {
      const vid = String(v.id || '').trim();
      if (!vid) continue;
      const used = links.some(l =>
        (l.a === n.id && !!l.aL2 && U.parseVlans(l.aVlan).includes(parseInt(vid, 10))) ||
        (l.b === n.id && !!l.bL2 && U.parseVlans(l.bVlan).includes(parseInt(vid, 10))));
      if (!used && v.ip) add('warn', devName(n.id), '三层 VLAN 接口 VLAN' + vid + ' 在本设备上没有任何二层端口放通该 VLAN');
    }
  }

  return { ok: issues.every(i => i.level !== 'error'), issues };
};

/* ---------- 拓扑对比（工程 diff） ---------- */
U.diffProjects = (a, b) => {
  const keyOf = (n) => n.name || '';
  const linkKey = (l, byName) => {
    const an = byName.get(l.a) || '', bn = byName.get(l.b) || '';
    // 接口名天然含 '/'（GE0/0/1）、设备名可含 '|'：用不可见控制符做分隔，展示时再拆回
    const k = [an, bn].sort().join('\u0001');
    const ifs = [l.aIf || '', l.aIp || '', l.bIf || '', l.bIp || '', String(l.bw || '')].join('\u0001');
    return k + '\u0002' + ifs;
  };
  const byNameA = new Map(a.nodes.map(n => [n.id, n.name]));
  const byNameB = new Map(b.nodes.map(n => [n.id, n.name]));
  const nameA = new Map(a.nodes.map(n => [n.name, n]));
  const nameB = new Map(b.nodes.map(n => [n.name, n]));
  const addedNodes = [], removedNodes = [], changedNodes = [];
  for (const n of a.nodes) {
    const m = nameB.get(n.name);
    if (!m) removedNodes.push(n.name);
    else if (U.nodeMgmts(n).join('|') !== U.nodeMgmts(m).join('|') || n.type !== m.type || (n.note || '') !== (m.note || '')) changedNodes.push({ name: n.name, from: { mgmt: U.nodeMgmts(n).join(', '), type: n.type, note: n.note }, to: { mgmt: U.nodeMgmts(m).join(', '), type: m.type, note: m.note } });
  }
  for (const n of b.nodes) if (!nameA.has(n.name)) addedNodes.push(n.name);
  const linkSetA = new Set(a.links.map(l => linkKey(l, byNameA)));
  const linkSetB = new Set(b.links.map(l => linkKey(l, byNameB)));
  const addedLinks = [], removedLinks = [];
  const keyToText = (k) => { const [pair, rest] = k.split('\u0002'); const [x, y] = pair.split('\u0001'); const [aIf, aIp, bIf, bIp, bw] = rest.split('\u0001'); return x + ' ⇄ ' + y + (aIf ? ' ' + aIf + ' ' + aIp + ' / ' + bIf + ' ' + bIp : '') + (bw ? ' ' + bw : ''); };
  for (const k of linkSetB) if (!linkSetA.has(k)) addedLinks.push(keyToText(k));
  for (const k of linkSetA) if (!linkSetB.has(k)) removedLinks.push(keyToText(k));
  return { addedNodes, removedNodes, changedNodes, addedLinks, removedLinks };
};

/* ---------- LLDP/CDP 邻居表解析（纯函数，Node 测试可调用） ----------
 * 支持：思科 show cdp neighbors 表格 / show cdp neighbors detail 块、
 * 华为 display lldp neighbor(-brief) 与 H3C display lldp neighbor-information 等键值块、
 * 以及中英文表头的 LLDP 简表。自动尝试三种格式并取命中最多者。
 * 返回 { ok, format, entries:[{localIf, peer, peerIf}], lines } */
const NB_IFACE_CLEAN = (s) => String(s || '').replace(/\s+/g, '');
const nbIsIface = (s) => {
  const t = NB_IFACE_CLEAN(s);
  return /^[A-Za-z][A-Za-z0-9.\/:\-]{0,31}$/.test(t) && /\d/.test(t);
};
const nbFirstToken = (v) => String(v == null ? '' : v).trim().split(/[,\s，、（(]/)[0].slice(0, 64);
/** 从一段文本里取首个合法 IPv4（跳 0.0.0.0 / 255.255.255.255 / 掩码形态）：用于抽取「对端管理地址」。
 *  「IP: 10.0.0.2」「Management address : 10.0.0.2」「IP address: 10.0.0.2 (interface ...)」都能命中。 */
const nbFirstIp = (v) => {
  const m = /(?:^|[^\d.])(\d{1,3}(?:\.\d{1,3}){3})(?![\d.])/.exec(String(v == null ? '' : v));
  if (!m) return '';
  const ip = m[1];
  if (ip.split('.').some(o => +o > 255)) return '';
  if (ip === '0.0.0.0' || ip === '255.255.255.255') return '';
  return ip;
};
const nbIsPeerName = (s) => {
  const t = String(s || '').trim();
  if (!t || t.length > 64) return false;
  if (/^\d+$/.test(t)) return false;                      // 纯数字多为过期时间/序号列
  if (/^[0-9a-fA-F]{2}([-:][0-9a-fA-F]{2}){5}$/.test(t)) return false; // 纯 MAC（ChassisId）
  return /[A-Za-z]/.test(t) || /[\u4e00-\u9fff]/.test(t);
};

U.parseNeighbors = (text) => {
  const clean = String(text == null ? '' : text)
    .replace(/\u001b\[[0-9;?]*[ -/]*[@-~]/g, '')            // 去 ANSI 转义
    .replace(/\u001b[()][0-9A-B]/g, '')
    .slice(0, 200 * 1024);                                  // 误粘贴超大文本兜底
  const lines = clean.replace(/\r\n?/g, '\n').split('\n').slice(0, 5000);

  const mk = (localIf, peer, peerIf, mgmt) => ({ localIf: NB_IFACE_CLEAN(localIf), peer: String(peer || '').trim(), peerIf: peerIf ? NB_IFACE_CLEAN(peerIf) : '', mgmt: String(mgmt || '').trim() });

  /* A. 思科 CDP 表格：Device ID / Local Intrfce / Holdtme / Capability / Platform / Port ID */
  const parseCdpTable = () => {
    const out = [];
    for (let i = 0; i < lines.length; i++) {
      if (!/Device\s+ID\s+.*Local\s+Intrf/i.test(lines[i])) continue;
      for (let j = i + 1; j < lines.length; j++) {
        const ln = lines[j];
        if (!ln.trim()) break;
        if (/Device\s+ID\s+.*Local\s+Intrf/i.test(ln)) continue; // 换页重复表头
        let cells = ln.trim().split(/\s{2,}/);
        if (cells.length < 3 && j + 1 < lines.length) {
          // 超长 Device ID 换行（独占一行，下一行才是接口/保持时间列）：拼接一次续行（防误并后续行）
          const nc = lines[j + 1].trim().split(/\s{2,}/);
          if (nc.length && cells.length + nc.length >= 3) { cells = cells.concat(nc); j++; }
        }
        if (cells.length < 3) break;
        const holdIdx = cells.findIndex((c, x) => x > 0 && /^\d+$/.test(c));
        if (holdIdx < 2) break; // 列结构异常：本表结束
        const peer = cells[0].trim();
        const localIf = cells.slice(1, holdIdx).join(' ').trim();
        const peerIf = cells[cells.length - 1].trim();
        if (!nbIsPeerName(peer) || !nbIsIface(localIf) || !nbIsIface(peerIf)) continue;
        out.push(mk(localIf, peer, peerIf));
        if (out.length >= 2000) return out;
      }
      if (out.length) break;
    }
    return out;
  };

  /* B. LLDP 简表（含中英文表头）：按表头单元格定位 本地接口 / 对端设备 / 对端接口 列 */
  const parseLldpTable = () => {
    const out = [];
    for (let i = 0; i < lines.length; i++) {
      const h = lines[i];
      // 思科标准表头（Device ID / Local Intf / Hold-time / Capability / Port ID）不含 neighbor 字样，
      // 放宽为「local + (port|接口列) + (neighbor|device id)」组合识别
      if (!/local|本地/i.test(h) || !/(intf|port|interface|接口|端口)/i.test(h) || !/(neighbor|对端|邻居|device\s*id)/i.test(h)) continue;
      if (!/\s{2,}/.test(h)) continue;
      const headCells = h.trim().split(/\s{2,}/);
      const idxLocal = headCells.findIndex(c => /local|本地/i.test(c));
      const idxPeer = headCells.findIndex(c => (/(neighbor|对端|邻居)/i.test(c) || /device\s*id/i.test(c)) && !/(intf|port|interface|接口|端口)/i.test(c));
      const idxPeerIf = headCells.findIndex(c => /(intf|port|interface|接口|端口)/i.test(c) && !/local|本地/i.test(c));
      if (idxLocal < 0 || idxPeer < 0) continue;
      for (let j = i + 1; j < lines.length; j++) {
        const ln = lines[j];
        if (!ln.trim() || /Local\s*Intf|Device\s+ID/i.test(ln)) { if (out.length) break; continue; }
        const cells = ln.trim().split(/\s{2,}/);
        if (cells.length <= Math.max(idxPeer, idxPeerIf)) { if (out.length) break; continue; }
        const peer = nbFirstToken(cells[idxPeer]);
        if (!nbIsPeerName(peer)) { if (out.length) break; continue; }
        const localIf = cells[idxLocal] || '';
        const peerIf = idxPeerIf >= 0 ? cells[idxPeerIf] : '';
        if (!nbIsIface(localIf)) { if (out.length) break; continue; }
        out.push(mk(localIf, peer, peerIf));
        if (out.length >= 2000) return out;
      }
      if (out.length) break;
    }
    return out;
  };

  /* C. 键值块（华为/H3C display lldp neighbor、思科 show cdp neighbors detail、H3C verbose）
   * 记录起始三种形态：Local Intf : GE0/0/1（或 Local Interface / 本地接口）、
   * 「GigabitEthernet0/0/1 has 1 neighbor(s):」（华为/H3C verbose 段头）、
   * 「LLDP neighbor-information of port 1[GigabitEthernet1/0/1]:」（H3C verbose 段头，接口在方括号内） */
  const parseBlocks = () => {
    const out = [];
    const REC_START = /^\s*(?:(?:Local\s*Intf(?:\s*ace)?|Local\s*Interface|本地接口)\s*[:：]|[A-Za-z][A-Za-z0-9.\-/]*\d[A-Za-z0-9.\-/]*\s+has\s+\d+\s+neighbors?\s*[(:：])/i;
    const REC_HAS = /^\s*([A-Za-z][A-Za-z0-9.\-/]*\d[A-Za-z0-9.\-/]*)\s+has\s+\d+\s+neighbors?/i;
    const REC_H3C = /^\s*LLDP\s+neighbor-information\s+of\s+port\s*\d*\s*\[([^\]]+)\]/i;
    const DEV_START = /^\s*Device\s*ID\s*[:：]/i;
    const KV = /^\s*([^:：]{1,48}?)\s*[:：]\s*(.+?)\s*$/;
    /** @type {any} */
    let cur = null;
    let segLocal = ''; // 「has N neighbor(s)」/H3C 段头所在端口：段内多个 Device ID 共用
    const flush = () => {
      if (cur && cur.localIf && cur.peer && nbIsIface(cur.localIf) && nbIsPeerName(cur.peer) && out.length < 2000) {
        out.push(mk(cur.localIf, cur.peer, cur.peerIf, cur.mgmt));
      }
      cur = null;
    };
    for (const ln of lines) {
      const h3m = REC_H3C.exec(ln);
      if (REC_START.test(ln) || h3m) {
        flush();
        const hm = REC_HAS.exec(ln);
        segLocal = hm ? NB_IFACE_CLEAN(hm[1]) : (h3m ? NB_IFACE_CLEAN(h3m[1]) : '');
        cur = hm ? { localIf: hm[1], peer: '', peerIf: '' }
                 : { localIf: h3m ? h3m[1] : nbFirstToken(ln.replace(/^[^:：]*[:：]/, '')), peer: '', peerIf: '' };
        continue;
      }
      if (DEV_START.test(ln)) {
        const v = nbFirstToken(ln.replace(/^[^:：]*[:：]/, ''));
        if (cur && cur.localIf && !cur.peer) { cur.peer = v; continue; } // 华为块内的对端 Device ID 行
        // 段头（has N neighbors / H3C verbose）下第 2 个及以后的邻居：继承本段 localIf（此前被静默丢弃）；
        // CDP detail 等无段头场景 segLocal 为空，localIf 由各块自身的 Interface 行回填，不受影响
        flush(); cur = { localIf: segLocal, peer: v, peerIf: '' };
        continue;
      }
      if (!cur) continue;
      const m = KV.exec(ln);
      if (!m) continue;
      const k = m[1].replace(/\s+/g, ' ').toLowerCase();
      const v = m[2].trim();
      if (!cur.peer && /^(?:neighbor\s*(?:s?'\s*)?(?:device|system\s*name)|system\s*name|sysname|对端设备|邻居系统名)$/.test(k)) cur.peer = nbFirstToken(v);
      // 结尾锚定必不可少：华为/H3C verbose 的「Port ID type : Interface name」先于「Port ID : X」出现，
      // 不锚定会把对端接口取成「Interface」（真实设备上必然发生的错配）
      else if (!cur.peerIf && /^(?:neighbors?'\s*port\s*id|neighbor\s*port\s*id|port\s*id(?:\s*\(outgoing\s*port\))?|neighbor\s*intf(?:\s*ace)?|outgoing\s*port|对端接口)$/.test(k)) cur.peerIf = nbFirstToken(v);
      // 对端管理地址（拓扑自动发现靠它递归下钻）：华为/H3C「Management address : 1.2.3.4」、
      // 思科 LLDP detail「Management Addresses:」下的「IP: 1.2.3.4」、CDP detail「IP address: 1.2.3.4」
      else if (!cur.mgmt && /^(?:management\s+address(?:es)?|ip(?:\s+address)?|ipv4(?:\s+address)?|管理地址)$/.test(k)) {
        const ip = nbFirstIp(v);
        if (ip) cur.mgmt = ip;
      }
      else if (!cur.localIf && /^interface\s*[:：]?/.test(k)) { // CDP detail 的 Interface 行
        // 思科 detail 的 Interface 与 Port ID (outgoing port) 同行：
        // 「Interface: Gi0/1,  Port ID (outgoing port): Gi0/24」——逗号后是对端接口，需二次提取
        const pm = /[,，]\s*port\s*id(?:\s*\(outgoing\s*port\))?\s*[:：]\s*(.+)$/i.exec(v);
        if (pm) {
          cur.localIf = nbFirstToken(v.slice(0, pm.index));
          if (!cur.peerIf) cur.peerIf = nbFirstToken(pm[1]);
        } else {
          cur.localIf = nbFirstToken(v);
        }
      }
    }
    flush();
    return out;
  };

  const cdpT = parseCdpTable(), lldpT = parseLldpTable(), blocks = parseBlocks();
  const cands = [
    { format: 'cdp-table', entries: cdpT },
    { format: 'lldp-table', entries: lldpT },
    { format: 'key-value', entries: blocks }
  ].sort((a, b) => b.entries.length - a.entries.length);
  const best = cands[0];
  if (!best.entries.length) {
    return { ok: false, format: '', entries: [], lines: lines.length,
      error: '未识别到邻居表：支持思科 show cdp neighbors、华为/H3C display lldp neighbor 等输出' };
  }
  // 同一本地接口多条记录（如聚合口/重复粘贴）按首条去重
  const seen = new Set();
  const entries = best.entries.filter(e => {
    const k = e.localIf + '→' + e.peer;
    if (seen.has(k)) return false;
    seen.add(k);
    return true;
  });
  return { ok: true, format: best.format, entries, lines: lines.length };
};

/* ---------- 拓扑自动发现（文件 ▾ 拓扑自动发现…）：爬取状态机（**无 I/O，可 Node 测试**） ----------
 * 调用方循环 next() 取设备去查、查到结果后 submit()，直到 next() 返回 null。
 * 状态机只负责「该查谁 / 查到的东西怎么归并」，网络访问由调用方（渲染层 runOneShot）完成。
 * - 设备身份归一：有管理地址按地址认（同 IP 即同一台）；只有名字时按名称认（大小写、末尾域名归一），
 *   后续拿到地址时**原地升格**为地址键并继承已有链路（避免同一台设备被算成两台）
 * - 只有拿到管理地址的邻居才能继续下钻（LLDP/CDP verbose 的 Management address / IP address）；
 *   拿不到地址的邻居仍会进入结果（作为待补地址的节点），但不会被排入查询队列
 * - 深度上限、设备数上限在此强制（超限标记 truncated）；同名自环、两端接口不齐、重复链路全部剔除 */
U.createDiscovery = (opts) => {
  opts = opts || {};
  const clampInt = (v, lo, hi, d) => { const n = parseInt(v, 10); return (n >= lo && n <= hi) ? n : d; };
  const maxDepth = clampInt(opts.maxDepth, 1, 5, 2);
  const maxDevices = clampInt(opts.maxDevices, 1, 200, 60);
  // 名称归一：去首尾空白、小写、去末尾点号与常见域名后缀（SW1 / sw1.corp.local 视为同一台）
  const normName = (s) => String(s == null ? '' : s).trim().toLowerCase().replace(/\.+$/, '').replace(/\.(?:local|lan|corp|domain|com|cn|net|org)$/, '');
  const list = [];
  const byIp = new Map();
  const byName = new Map();
  const links = [];
  const linkSeen = new Set();
  let seq = 0;

  const register = (host, name, depth, source) => {
    host = String(host || '').trim();
    name = String(name || '').trim();
    let d = host ? byIp.get(host) : null;
    if (!d && name) d = byName.get(normName(name));
    if (!d) {
      d = {
        id: 'd' + (++seq), host, name, depth, source: source || 'neighbor',
        queried: false, claimed: false, ok: false, error: '', vendor: '', model: '', version: '', sysName: '',
        neighborCount: 0, discoveredFrom: ''
      };
      list.push(d);
    } else {
      if (host && !d.host) d.host = host;                       // 名字键 → 地址键升格
      if (name && !d.name) d.name = name;
      if (depth < d.depth) d.depth = depth;                     // 更短路径发现时收敛深度
      if (source === 'seed') d.source = 'seed';
    }
    if (d.host) byIp.set(d.host, d);
    if (d.name) byName.set(normName(d.name), d);
    return d;
  };

  /** 加入种子设备（必须有管理地址才会被查询）。返回设备 id */
  const addSeed = (seed) => {
    const d = register(String(seed && seed.host || '').trim(), String(seed && seed.name || '').trim(), 0, 'seed');
    return d.id;
  };
  /** 取下一台待查询设备（有地址、未查过、深度未超限），无则 null */
  const next = () => {
    const d = list.find(x => !x.queried && x.host && x.depth <= maxDepth);
    return d ? { id: d.id, host: d.host, name: d.name, depth: d.depth } : null;
  };
  /** 并发安全取件：取一台并立刻标记「查询中」，供多个 worker 并行爬取（next() 不标记，仅单线程用） */
  const claim = () => {
    const d = list.find(x => !x.queried && !x.claimed && x.host && x.depth <= maxDepth);
    if (!d) return null;
    d.claimed = true;
    return { id: d.id, host: d.host, name: d.name, depth: d.depth };
  };
  const pendingCount = () => list.filter(x => !x.queried && x.host && x.depth <= maxDepth).length;
  /** 提交一台设备的查询结果：entries 形态与 U.parseNeighbors 一致（额外带 mgmt = 对端管理地址） */
  const submit = (id, res) => {
    const d = list.find(x => x.id === id);
    if (!d) return { ok: false, error: '未知设备' };
    res = res || {};
    d.claimed = true;
    d.queried = true;
    d.ok = !!res.ok;
    if (res.error) d.error = String(res.error).slice(0, 200);
    if (res.vendor) d.vendor = String(res.vendor).slice(0, 32);
    if (res.model) d.model = String(res.model).slice(0, 64);
    if (res.version) d.version = String(res.version).slice(0, 64);
    if (res.sysName) { if (!d.name) d.name = String(res.sysName).slice(0, 64); byName.set(normName(d.name), d); }
    const entries = Array.isArray(res.entries) ? res.entries : [];
    d.neighborCount = entries.length;
    const childDepth = d.depth + 1;
    let addedDevices = 0, addedLinks = 0, skipped = 0;
    for (const e of entries) {
      if (!e || !e.peer) { skipped++; continue; }
      const eName = String(e.peer).trim();
      const eHost = String(e.mgmt || '').trim();
      // 自环：对端名/地址与自身相同
      if ((eHost && d.host && eHost === d.host) || (eName && d.name && normName(eName) === normName(d.name))) { skipped++; continue; }
      const aIf = String(e.localIf || '').trim();
      const bIf = String(e.peerIf || '').trim();
      if (!aIf || !bIf) { skipped++; continue; }                 // 两端接口不齐：对建图没用
      const known = (eHost ? byIp.get(eHost) : null) || (eName ? byName.get(normName(eName)) : null);
      const before = list.length;
      let peer = known || null;
      if (peer) {
        // 已知设备也走 register：把「仅有名字」的条目升格为带管理地址，或补全缺失的名字
        peer = register(eHost, eName, childDepth, peer.source || 'neighbor');
      } else if (childDepth <= maxDepth) {
        if (list.length >= maxDevices) { skipped++; continue; }   // 设备数上限：不再新增，只连已知
        peer = register(eHost, eName, childDepth, 'neighbor');
        peer.discoveredFrom = d.host || d.name;
      }
      if (!peer) { skipped++; continue; }                        // 超出深度且未知：不画无地址孤点
      if (list.length > before) addedDevices++;
      const pairKey = [peer.id, d.id].sort().join('|');
      const key = pairKey + '|' + [aIf, bIf].sort().join('→');
      if (linkSeen.has(key)) { skipped++; continue; }
      linkSeen.add(key);
      links.push({
        aId: d.id, bId: peer.id, aIf, bIf, depth: childDepth,
        aHost: d.host, bHost: peer.host, aName: d.name, bName: peer.name
      });
      addedLinks++;
    }
    return { ok: true, addedDevices, addedLinks, skipped };
  };
  const devices = () => list.map(x => ({
    id: x.id, host: x.host, name: x.name, depth: x.depth, source: x.source, queried: x.queried, claimed: x.claimed,
    ok: x.ok, error: x.error, vendor: x.vendor, model: x.model, version: x.version,
    neighborCount: x.neighborCount, discoveredFrom: x.discoveredFrom,
    queryable: !!x.host && x.depth <= maxDepth
  }));
  const linkList = () => links.slice();
  const stats = () => ({
    devices: list.length, queried: list.filter(x => x.queried).length, ok: list.filter(x => x.ok).length,
    failed: list.filter(x => x.queried && !x.ok).length, pending: pendingCount(), links: links.length,
    maxDepth, maxDevices, truncated: list.length >= maxDevices
  });
  return { addSeed, next, claim, submit, devices, links: linkList, stats, maxDepth, maxDevices };
};

/** 从「display version / show version」输出识别厂家（高置信关键词）、型号与版本（尽力而为）。
 *  只填能认出来的字段；认不出就留空（不猜）。用于拓扑自动发现顺带登记厂商/型号。 */
U.parseDeviceVersion = (text) => {
  const s = String(text == null ? '' : text).replace(/\u001b\[[0-9;?]*[ -/]*[@-~]/g, '');
  const out = { vendor: '', model: '', version: '' };
  if (!s.trim()) return out;
  if (/H3C|Comware/i.test(s)) out.vendor = 'h3c';
  else if (/Huawei|Versatile Routing Platform|\bVRP\b/i.test(s)) out.vendor = 'huawei';
  else if (/Ruijie|RGOS|锐捷/i.test(s)) out.vendor = 'ruijie';
  else if (/Cisco IOS|IOS-XE|Cisco Systems|Cisco Nexus/i.test(s)) out.vendor = 'cisco';
  const ver = /VRP\s*\(R\)\s*software,\s*Version\s+([^\r\n]{1,40})/i.exec(s)
    || /\bVersion\s+([0-9][^\s,);]{1,30})/i.exec(s);
  if (ver) out.version = ver[1].trim();
  const model = /HUAWEI\s+([A-Za-z0-9\-\/]{3,24})\s+[^\r\n]{0,24}?uptime is/i.exec(s)
    || /^cisco\s+(\S{3,24})\s*\(/im.exec(s)
    || /^\s*H3C\s+(\S{3,24})\s+/im.exec(s);
  if (model) out.model = model[1].trim();
  return out;
};

/** 把拓扑自动发现的结果合并进图（原地修改 nodes/links）。
 *  与 U.applyNeighbors 同一套匹配语义，但入参是整张发现结果（多设备 + 多链路）：
 *  - 设备：先按管理地址、再按名称（归一：大小写/域名后缀）匹配已有节点；匹配不到才新建
 *    （位置摆在「发现它的那台设备」右侧，同批新节点按 8 行铺开）
 *  - 回填：已有节点缺管理地址时补上发现的地址，缺厂家时补厂家（不覆盖用户已填的值）
 *  - 链路：同设备对且接口一致则复用并回填空缺接口；两端接口不齐的候选在状态机里已被剔除
 *  返回 {ok, addedNodes, addedLinks, updatedLinks, filledMgmt, filledVendor, skipped} */
U.applyDiscovery = (nodes, links, disco, opts) => {
  opts = opts || {};
  if (!disco || typeof disco.devices !== 'function') return { ok: false, error: '发现结果不可用' };
  const normName = (s) => String(s == null ? '' : s).trim().toLowerCase().replace(/\.+$/, '').replace(/\.(?:local|lan|corp|domain|com|cn|net|org)$/, '');
  const devs = disco.devices();
  const dlinks = disco.links();
  const byName = new Map();
  const byIp = new Map();
  const mgmtsOf = (n) => U.nodeMgmts(n).map(x => String(x).trim()).filter(Boolean);
  for (const n of (nodes || [])) {
    byName.set(normName(n.name), n);
    for (const ip of mgmtsOf(n)) byIp.set(ip, n);
  }
  const findNode = (host, name) => (host ? byIp.get(host) : null) || (name ? byName.get(normName(name)) : null) || null;
  const idMap = new Map();
  let addedNodes = 0, filledMgmt = 0, filledVendor = 0;
  for (const d of devs) {
    let node = findNode(d.host, d.name);
    if (!node) {
      const src = findNode('', d.discoveredFrom) || byIp.get(d.discoveredFrom) || null;
      const yOff = (addedNodes % 8) * 70 - 140;
      const nm = d.name || d.host || '未知设备';
      node = {
        id: U.uid('n'), name: nm, type: U.typeOf(nm),
        x: (Number(src && src.x) || 0) + 260, y: (Number(src && src.y) || 0) + yOff,
        w: U.nodeWidthForName(nm), h: U.NODE_H, note: '', mgmt: d.host || ''
      };
      nodes.push(node);
      byName.set(normName(node.name), node);
      if (d.host) byIp.set(d.host, node);
      addedNodes++;
    } else {
      if (d.host && !mgmtsOf(node).length) { node.mgmt = d.host; filledMgmt++; }
      if (d.vendor && !node.vendor && U.cfgTemplates()[d.vendor]) { node.vendor = d.vendor; filledVendor++; }
      if (d.model && !node.note) { node.note = '型号 ' + d.model + (d.version ? ' · ' + d.version : ''); }
    }
    idMap.set(d.id, node);
  }
  let addedLinks = 0, updatedLinks = 0, skipped = 0;
  for (const l of dlinks) {
    const A = idMap.get(l.aId), B = idMap.get(l.bId);
    if (!A || !B || A === B) { skipped++; continue; }
    const la = String(l.aIf || '').trim(), lb = String(l.bIf || '').trim();
    if (!la || !lb) { skipped++; continue; }
    const found = (links || []).find(x => {
      const ab = x.a === A.id && x.b === B.id;
      const ba = x.a === B.id && x.b === A.id;
      if (!ab && !ba) return false;
      const lIf = ab ? (x.aIf || '') : (x.bIf || '');
      const pIf = ab ? (x.bIf || '') : (x.aIf || '');
      if (lIf && pIf) return lIf === la && pIf === lb;
      return !lIf || lIf === la;
    });
    if (found) {
      const ab = found.a === A.id && found.b === B.id;
      let changed = false;
      const fill = (slot, val) => { if (!found[slot] && val) { found[slot] = val; changed = true; } };
      if (ab) { fill('aIf', la); fill('bIf', lb); }
      else { fill('bIf', la); fill('aIf', lb); }
      if (changed) updatedLinks++; else skipped++;
      continue;
    }
    links.push({
      id: U.uid('l'), a: A.id, b: B.id, aIf: la, aIp: '', bIf: lb, bIp: '', bw: '',
      note: String(opts.note || ''), agg: ''
    });
    addedLinks++;
  }
  return { ok: true, addedNodes, addedLinks, updatedLinks, filledMgmt, filledVendor, skipped };
};

/** 邻居表解析结果合并进图（原地修改 nodes/links；返回 {addedNodes, addedLinks, updatedLinks, skipped}）。
 *  - 对端设备按名称匹配：已存在则复用，不存在则新建（类型按名称推断，位置摆在本端设备右侧）
 *  - 已有链路（同设备对、任一端接口名匹配）回填空缺的接口名；两接口齐备但不匹配则跳过 */
U.applyNeighbors = (nodes, links, localId, entries, opts) => {
  opts = opts || {};
  const local = (nodes || []).find(n => n.id === localId);
  if (!local) return { ok: false, error: '本端设备不存在' };
  const byName = new Map((nodes || []).map(n => [String(n.name || '').trim(), n]));
  let addedNodes = 0, addedLinks = 0, updatedLinks = 0, skipped = 0;
  for (const e of (Array.isArray(entries) ? entries : [])) {
    if (!e || !e.localIf || !e.peer) { skipped++; continue; }
    const peerName = String(e.peer).trim();
    let peer = byName.get(peerName);
    if (peer && peer.id === local.id) { skipped++; continue; } // 自环
    if (!peer) {
      const yOff = (addedNodes % 8) * 70 - 140;
      peer = {
        id: U.uid('n'), name: peerName, type: U.typeOf(peerName),
        x: (Number(local.x) || 0) + 260, y: (Number(local.y) || 0) + yOff,
        w: U.nodeWidthForName(peerName), h: U.NODE_H, note: '', mgmt: ''
      };
      nodes.push(peer);
      byName.set(peerName, peer);
      addedNodes++;
    }
    const la = (e.localIf || '').trim(), lb = (e.peerIf || '').trim();
    // 匹配已有链路：同设备对，且（接口齐备并一致）或（对端接口未识别时按本端接口匹配）
    const found = (links || []).find(l => {
      const ab = l.a === local.id && l.b === peer.id;
      const ba = l.a === peer.id && l.b === local.id;
      if (!ab && !ba) return false;
      const lIf = ab ? (l.aIf || '') : (l.bIf || '');
      const pIf = ab ? (l.bIf || '') : (l.aIf || '');
      if (!lb) return !lIf || lIf === la;
      if (lIf && pIf) return lIf === la && pIf === lb;
      return !lIf || lIf === la;
    });
    if (found) {
      const ab = found.a === local.id && found.b === peer.id;
      let changed = false;
      const fill = (slot, val) => { if (!found[slot] && val) { found[slot] = val; changed = true; } };
      if (ab) { fill('aIf', la); fill('bIf', lb); }
      else { fill('bIf', la); fill('aIf', lb); }
      if (changed) updatedLinks++; else skipped++;
      continue;
    }
    if (!lb && !opts.allowMissingPeerIf) { skipped++; continue; }
    links.push({
      id: U.uid('l'), a: local.id, b: peer.id,
      aIf: la, aIp: '', bIf: lb, bIp: '', bw: '',
      note: String(opts.note || ''), agg: ''
    });
    addedLinks++;
  }
  return { ok: true, addedNodes, addedLinks, updatedLinks, skipped };
};

/* ---------- MAC/ARP 表解析与终端定位（纯函数，Node 测试可调用） ----------
 * 支持华为/H3C display arp / display mac-address、思科 show ip arp / show mac address-table、
 * Linux ip neigh / arp -n 的表格输出；接口名跨厂家规范化后与拓扑连线接口匹配，
 * 供「MAC/IP 终端定位」沿拓扑逐跳追踪接入端口。 */

/** MAC 地址规范化：冒号/连字符/思科点分/华为连分/裸 12 位十六进制 → 小写冒号形式；非法返回空串 */
U.normMac = (s) => {
  const t = String(s == null ? '' : s).trim().toLowerCase();
  if (!t) return '';
  if (!/^[0-9a-f]{2}(?:[:-][0-9a-f]{2}){5}$/.test(t)
    && !/^[0-9a-f]{4}[.-][0-9a-f]{4}[.-][0-9a-f]{4}$/.test(t)
    && !/^[0-9a-f]{12}$/.test(t)) return '';
  const hex = t.replace(/[^0-9a-f]/g, '');
  return hex.match(/.{2}/g).join(':');
};

/** 接口名跨厂家规范化：GigabitEthernet1/0/1、GE1/0/1、Gi1/0/1 → ge1/0/1；
 *  Ten-GigabitEthernet/TE/XGE → xge，Eth-Trunk/Port-channel/Po → lag，Vlan-if/Vlanif → vlanif 等。
 *  未识别前缀按小写原样返回（仍支持同写法精确匹配）。用于连线两端接口与设备表内接口的对齐。 */
U.canonIfname = (s) => {
  const t = String(s == null ? '' : s).trim().toLowerCase().replace(/[\s_]/g, '');
  if (!t) return '';
  /** @type {Array<[RegExp, string]>} */
  const MAP = [
    [/^tengigabitethernet/, 'xge'], [/^ten-gigabitethernet/, 'xge'], [/^xgigabitethernet/, 'xge'],
    [/^10gigabitethernet/, 'xge'], [/^tengig/, 'xge'], [/^xge/, 'xge'], [/^10ge(?=\d)/, 'xge'], [/^te(?=\d)/, 'xge'],
    [/^fortygigabitethernet/, 'fge'], [/^40ge(?=\d)/, 'fge'], [/^fo(?=\d)/, 'fge'],
    [/^hundredgigabitethernet/, 'hge'], [/^hundredgige/, 'hge'], [/^100ge(?=\d)/, 'hge'], [/^hu(?=\d)/, 'hge'],
    [/^twentyfivegige/, 'tge'], [/^25ge(?=\d)/, 'tge'],
    [/^gigabitethernet/, 'ge'], [/^gigabiteth/, 'ge'], [/^gi(?=\d)/, 'ge'], [/^ge(?=\d)/, 'ge'],
    [/^eth-trunk/, 'lag'], [/^port-channel/, 'lag'], [/^portchannel/, 'lag'], [/^po(?=\d)/, 'lag'], [/^lag/, 'lag'],
    [/^managementethernet/, 'meth'], [/^management(?=\d)/, 'meth'], [/^meth(?=\d)/, 'meth'], [/^ma(?=\d)/, 'meth'],
    [/^vlan-interface/, 'vlanif'], [/^vlanif(?=\d)/, 'vlanif'], [/^vlan(?=\d)/, 'vlan'],
    [/^loopback/, 'lo'], [/^lo(?=\d)/, 'lo'],
    [/^tunnel/, 'tun'], [/^tu(?=\d)/, 'tun'],
    [/^null(?=\d)/, 'null'], [/^register(?=\d)/, 'reg'],
    [/^fastethernet/, 'fe'], [/^fa(?=\d)/, 'fe'],
    [/^ethernet/, 'eth'], [/^eth(?=\d)/, 'eth'], [/^et(?=\d)/, 'eth'], [/^e(?=\d)/, 'eth'],
    [/^serial/, 'ser'], [/^se(?=\d)/, 'ser'],
    [/^posix/, 'pos'], [/^pos(?=\d)/, 'pos'],
    [/^virtual-ethernet/, 've'], [/^ve(?=\d)/, 've'],
    [/^nve(?=\d)/, 'nve'], [/^mtunnel/, 'mtun'],
    [/^console/, 'con'], [/^aux/, 'aux']
  ];
  for (const [re, pre] of MAP) {
    const m = re.exec(t);
    if (m) return pre + t.slice(m[0].length);
  }
  return t;
};

/** 链路实时流量叠加（监控 ▾ 链路流量叠加）：把各设备最新 ifTable 采样按「设备 + 跨厂家规范化接口名」
 *  对齐到连线两端，计算链路利用率。traffic: { deviceId: { ts, ifs: [{n, oper, speed, in, out}] } }，
 *  in/out 为 bps 速率（首次采样前为 null）。返回 { linkId: { util, inBps, outBps, speedBps, oper, ts, stale } }：
 *  util 为 0~1（可为 >1：配置带宽低于接口速率时），无速率基准为 null；两端都有采样取峰值方向更大的一端；
 *  接口速率缺失回退连线带宽（Mbps）；无匹配采样的连线不出现在结果中；采样超过 maxAgeMs（默认 10 分钟）标 stale。 */
U.buildLinkFlow = (nodes, links, traffic, opts) => {
  const out = {};
  if (!traffic) return out;
  const maxAgeMs = (opts && opts.maxAgeMs) || 10 * 60 * 1000;
  const now = (opts && opts.now) || 0;
  // 设备 -> 规范化接口名 -> 采样行（同名取首行）
  const ifMaps = new Map();
  for (const [devId, t] of Object.entries(traffic)) {
    if (!t || !Array.isArray(t.ifs)) continue;
    const m = new Map();
    for (const f of t.ifs) {
      const key = U.canonIfname(f && f.n);
      if (key && !m.has(key)) m.set(key, f);
    }
    ifMaps.set(devId, { ts: Number(t.ts) || 0, m });
  }
  for (const l of links || []) {
    if (!l || !l.id) continue;
    const ea = ifMaps.get(l.a), eb = ifMaps.get(l.b);
    const ka = U.canonIfname(l.aIf), kb = U.canonIfname(l.bIf);
    const sa = ea && ka ? ea.m.get(ka) : null;
    const sb = eb && kb ? eb.m.get(kb) : null;
    const cands = [];
    for (const [s, ts] of [[sa, ea && ea.ts], [sb, eb && eb.ts]]) {
      if (!s) continue;
      cands.push({ s, ts: ts || 0 });
    }
    if (!cands.length) continue;
    // 速率样本（首采前 in/out 为 null 的行不参与速率比较，但 DOWN 状态仍透出）
    const withRate = cands.filter(c => (c.s.in != null && c.s.in >= 0) || (c.s.out != null && c.s.out >= 0));
    // 取峰值方向更大的一端（链路利用率以重端为准；同一链路两端计数互为收发）
    let best = null;
    for (const c of withRate) {
      const peak = Math.max(c.s.in || 0, c.s.out || 0);
      if (!best || peak > Math.max(best.s.in || 0, best.s.out || 0)) best = c;
    }
    if (!best) continue;
    const anyDown = cands.some(c => c.s.oper === 'down');
    // 速率基准：接口 ifSpeed 优先（bps），缺失回退连线带宽（Mbps 换算）——经 normalizeBw
    // 解析（'1G'/'100M' 等形态），裸 Number('1G')=NaN 会让利用率恒为 null
    const bwMbps = Number(U.normalizeBw(l.bw)) || 0;
    const speedBps = best.s.speed > 0 ? best.s.speed : (bwMbps > 0 ? bwMbps * 1e6 : 0);
    out[l.id] = {
      util: speedBps > 0 ? Math.max(best.s.in || 0, best.s.out || 0) / speedBps : null,
      inBps: best.s.in == null ? null : best.s.in,
      outBps: best.s.out == null ? null : best.s.out,
      speedBps: speedBps || null,
      oper: anyDown ? 'down' : (best.s.oper || ''),
      ts: best.ts,
      stale: best.ts > 0 && now - best.ts > maxAgeMs
    };
  }
  return out;
};

/* ---------- 批量只读巡检（监控 ▾ 批量巡检）：厂家命令预设与只读白名单 ---------- */
/** 各厂家巡检命令预设（全部只读；首条为关分页命令；auto 双厂家 flavor 逐条尝试，与邻居表采集同思路） */
U.INSPECT_PRESETS = {
  auto: ['display version', 'show version', 'get system status', 'display clock', 'show clock', 'display cpu-usage', 'show processes cpu',
    'display memory-usage', 'show memory summary', 'display interface brief', 'show ip interface brief'],
  huawei: ['screen-length 0 temporary', 'display version', 'display clock', 'display cpu-usage', 'display memory-usage',
    'display interface brief', 'display ip routing-table statistics', 'display device'],
  h3c: ['screen-length disable', 'display version', 'display clock', 'display cpu-usage summary', 'display memory',
    'display interface brief', 'display ip routing-table statistics', 'display device'],
  cisco: ['terminal length 0', 'show version', 'show clock', 'show processes cpu', 'show memory summary', 'show ip interface brief'],
  ruijie: ['terminal length 0', 'show version', 'show clock', 'show cpu', 'show memory', 'show ip interface brief'],
  juniper: ['show version', 'show system uptime', 'show chassis environment', 'show system storage', 'show interfaces terse'],
  fortinet: ['get system status', 'get system performance status', 'get router info routing-table summary', 'get system interface physical'],
  linux: ['uname -a', 'uptime', 'free -m', 'df -h']
};

/** 告警自动取证命令集（只读，必须全部通过 U.checkInspectCommands 白名单）：
 *  目标是「告警时刻的现场」——接口状态、路由/邻居、日志尾部；不抓全量配置，避免把口令类内容带进证据。 */
U.EVIDENCE_PRESETS = {
  auto: ['display interface brief', 'show ip interface brief', 'get system interface physical', 'display version', 'show version'],
  huawei: ['screen-length 0 temporary', 'display interface brief', 'display ip routing-table', 'display logbuffer level 6', 'display lldp neighbor'],
  h3c: ['screen-length disable', 'display interface brief', 'display ip routing-table', 'display logbuffer level 6', 'display lldp neighbor-information'],
  cisco: ['terminal length 0', 'show ip interface brief', 'show ip route', 'show logging', 'show lldp neighbors'],
  ruijie: ['terminal length 0', 'show ip interface brief', 'show ip route', 'show logging', 'show lldp neighbors'],
  juniper: ['show interfaces terse', 'show system alarms', 'show lldp neighbors', 'show version'],
  fortinet: ['get system interface physical', 'get system performance status', 'get system status'],
  linux: ['uname -a', 'uptime', 'free -m', 'df -h', 'ip -br a', 'ip neigh']
};

/** 终端输出去 ANSI 转义（取证/巡检结果落盘前统一清洗：颜色码会污染证据文本与 HTML 报告） */
U.stripAnsi = (s) => String(s == null ? '' : s).replace(/\u001b\[[0-9;?]*[ -/]*[@-~]/g, '');

/** 批量巡检只读白名单校验：每条命令必须命中只读前缀（display/show/关分页/Linux 只读），防止配置类命令混入。
 *  非数组输入一律拒绝（防误用）。返回 {ok:true} 或 {ok:false, error}（首条不合规命令）。 */
U.checkInspectCommands = (cmds) => {
  if (!Array.isArray(cmds)) return { ok: false, error: '命令集必须是数组' };
  const ALLOW = [
    /^display\b/, /^show\b/,
    /^get\b/,   // FortiGate 的 get 系列为只读查询（get system status 等）；其写/执行类前缀 config/execute/set 一律不放行
    /^screen-length 0 temporary$/, /^screen-length disable$/, /^terminal length 0$/, /^terminal monitor$/,
    /^uname\b/, /^uptime$/, /^free\b/, /^df\b/, /^ip neigh\b/, /^ip -br\b/
  ];
  for (const c of cmds) {
    const t = String(c == null ? '' : c).trim().toLowerCase();
    if (!t) continue;
    if (t.length > 256) return { ok: false, error: '命令超长：' + t.slice(0, 40) + '…' };
    if (!ALLOW.some(re => re.test(t))) return { ok: false, error: '非只读白名单命令：' + t };
  }
  return { ok: true };
};

/* ================= 配置变更下发（监控 ▾ 配置变更下发） =================
 * 把「生成设备配置」的产物或手工编写的配置片段安全地下发到设备：
 *   变更集解析 → 安全闸门 → 与变更前配置的 dry-run 预判（新增/覆盖/删除、自断管理面）
 *   → 逐行下发（失败即停，前置强制备份）→ 依据变更前配置生成回滚变更单。
 * 全部是纯字符串处理（无网络、无 DOM 依赖），可在 Node 测试中直接调用。
 * 分工：这里是**渲染层的友好校验与预览**；真正兜底的硬守卫在 shell.runDeploy（主进程），
 * 两侧口径保持一致但互不依赖（与批量巡检只读白名单的分工相同，纵深防御）。 */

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
        seg = seg.replace(/^(?:sudo|do|vtysh|nt-cli)\b\s*/i, '')        // 包装命令（可能叠加）
          .replace(/^(?:-[A-Za-z]|--[A-Za-z][A-Za-z-]*)\s*/, '')      // -c / --command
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

/** 解析 ARP / MAC 地址表输出（多厂家混合文本，可一次粘贴多张表）：
 *  返回 { arp:[{ip, mac, ifn, vlan}], mac:[{mac, vlan, ifn}] }。
 *  行判定：同时含 IPv4 与合法 MAC → ARP 行；仅含合法 MAC → MAC 表行（vlan 取行内首个 1~4094 整数，
 *  接口取最后一个形如接口的 token）。提示符行/表头/分隔线/无 MAC 行自动跳过。 */
U.parseArpMacTables = (text) => {
  const clean = String(text == null ? '' : text)
    .replace(/\u001b\[[0-9;?]*[ -/]*[@-~]/g, '')
    .replace(/\u001b[()][0-9A-B]/g, '')
    .slice(0, 400 * 1024);
  const arp = [], mac = [];
  const seen = new Set();
  const IPv4_RE = /(?:^|[\s(])(\d{1,3}(?:\.\d{1,3}){3})(?=[\s):]|$)/;
  for (const raw of clean.replace(/\r\n?/g, '\n').split('\n')) {
    const t = raw.replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g, '').trim();
    if (!t) continue;
    const tokens = t.split(/\s+/);
    // MAC token：任一 token 能规范化为 MAC（表头/分隔线/无 MAC 行自动落空）
    let macTok = '';
    for (const tok of tokens) { const m = U.normMac(tok); if (m) { macTok = m; break; } }
    if (!macTok) continue;
    const ipm = IPv4_RE.exec(t);
    const ip = ipm ? ipm[1] : '';
    // 接口 token：含字母与数字、形如接口（复用邻居解析的 nbIsIface 判据），取最后一个
    let ifn = '';
    for (const tok of tokens) { if (nbIsIface(tok)) ifn = NB_IFACE_CLEAN(tok); }
    // vlan：行内首个 1~4094 的整数 token（不含点分数字）
    let vlan = '';
    for (const tok of tokens) {
      if (/^\d{1,4}$/.test(tok) && +tok >= 1 && +tok <= 4094) { vlan = tok; break; }
    }
    if (ip && IPv4_RE.test(ip) && ip.split('.').every(o => +o <= 255)) {
      const k = ip + '|' + macTok;
      if (!seen.has(k)) { seen.add(k); arp.push({ ip, mac: macTok, ifn, vlan }); }
    } else {
      const k = macTok + '|' + (ifn || '') + '|' + vlan;
      if (!seen.has(k)) { seen.add(k); mac.push({ mac: macTok, vlan, ifn }); }
    }
  }
  return { arp, mac };
};

/** MAC/IP 终端定位（纯函数）：在多设备 ARP/MAC 表采集结果中逐跳追踪目标 MAC 的接入端口。
 *  @param nodes/links 拓扑数据；@param queryResults deviceId → U.parseArpMacTables 的结果
 *  @param {{ip?: string, mac?: string}} target （至少其一；mac 缺省时先从 ARP 命中行解析出 MAC）
 *  返回 {ok, mac, ip, selfHits, sightings, terminals, unqueried, error}
 *  - sightings：某设备某接口看到目标（arp 命中 IP / mac 表命中 MAC），附沿拓扑推导的下一跳；
 *  - terminals：无拓扑下游连接的 sighting —— 即接入端口候选（金色高亮/定位目标）；
 *  - unqueried：拓扑下游存在但尚未采集的设备（界面可继续查询扩链）。 */
U.traceMacHops = (nodes, links, queryResults, target) => {
  target = target || {};
  queryResults = queryResults || {};
  const nodeList = Array.isArray(nodes) ? nodes : [];
  const linkList = Array.isArray(links) ? links : [];
  const tgtIp = String(target.ip || '').trim();
  const tgtMacIn = U.normMac(target.mac);
  // 目标 IP 即某设备管理地址：直接命中设备本身
  const selfHits = tgtIp ? nodeList.filter(n => U.nodeMgmts(n).includes(tgtIp)).map(n => n.id) : [];
  // 解析目标 MAC：显式给定优先，否则从 ARP 表命中行收集
  const macs = new Set();
  if (tgtMacIn) macs.add(tgtMacIn);
  for (const r of Object.values(queryResults)) {
    for (const row of ((r && r.arp) || [])) {
      if (tgtIp && row.ip === tgtIp && U.normMac(row.mac)) macs.add(U.normMac(row.mac));
    }
  }
  if (!macs.size && !selfHits.length) {
    return { ok: false, mac: '', ip: tgtIp, selfHits: [], sightings: [], terminals: [], unqueried: [], error: '未在已采集设备的 ARP 表中找到该 IP（也未提供 MAC），请扩大采集范围或直接填写 MAC' };
  }
  const macList = [...macs];
  // 连线索引：nodeId → [{linkId, localIf, peerId}]
  const byNode = new Map();
  for (const l of linkList) {
    if (!l || !l.a || !l.b || l.a === l.b) continue;
    if (!byNode.has(l.a)) byNode.set(l.a, []);
    if (!byNode.has(l.b)) byNode.set(l.b, []);
    byNode.get(l.a).push({ linkId: l.id, localIf: l.aIf || '', peerId: l.b });
    byNode.get(l.b).push({ linkId: l.id, localIf: l.bIf || '', peerId: l.a });
  }
  const sightings = [];
  const terminals = [];
  const unqueriedSet = new Set();
  const examined = new Set();
  const queue = [];
  const pushSighting = (nodeId, ifn, vlan, source) => {
    const rec = { nodeId, ifn: String(ifn || ''), vlan: String(vlan || ''), source, next: [], terminal: false };
    // 沿拓扑推导下一跳：连线本端接口与 sighting 接口规范化后一致
    for (const e of (byNode.get(nodeId) || [])) {
      if (!e.localIf || !rec.ifn) continue;
      if (U.canonIfname(e.localIf) === U.canonIfname(rec.ifn)) rec.next.push({ linkId: e.linkId, nodeId: e.peerId });
    }
    if (rec.next.length) {
      for (const nx of rec.next) {
        if (queryResults[nx.nodeId]) { if (!examined.has(nx.nodeId) && !queue.includes(nx.nodeId)) queue.push(nx.nodeId); }
        else unqueriedSet.add(nx.nodeId);
      }
    } else {
      rec.terminal = true;
      terminals.push({ nodeId: rec.nodeId, ifn: rec.ifn, vlan: rec.vlan });
    }
    sightings.push(rec);
  };
  // 种子：有直接命中（ARP 命中 IP / MAC 表或 ARP 行命中 MAC）的设备；随后按 sighting 的拓扑下一跳 BFS 扩散
  for (const devId of Object.keys(queryResults)) {
    const r = queryResults[devId];
    const direct = (r.arp || []).some(row => (tgtIp && row.ip === tgtIp) || macList.includes(row.mac))
      || (r.mac || []).some(row => macList.includes(row.mac));
    if (direct && !queue.includes(devId)) queue.push(devId);
  }
  let guard = 0;
  while (queue.length && guard++ < 512) {
    const devId = queue.shift();
    if (examined.has(devId)) continue;
    examined.add(devId);
    const r = queryResults[devId];
    if (!r) continue;
    for (const row of (r.arp || [])) {
      if (tgtIp && row.ip === tgtIp) pushSighting(devId, row.ifn, row.vlan, 'arp');
      else if (macList.includes(U.normMac(row.mac))) pushSighting(devId, row.ifn, row.vlan, 'arp-mac');
    }
    for (const row of (r.mac || [])) {
      if (macList.includes(U.normMac(row.mac))) pushSighting(devId, row.ifn, row.vlan, 'mac');
    }
  }
  return { ok: true, mac: macList.join('、'), ip: tgtIp, selfHits, sightings, terminals, unqueried: [...unqueriedSet], error: null };
};

/* ---------- 接口总表（全部链路两端接口集中编辑用；纯函数，Node 测试可调用） ----------
 * 每条链路的 a/b 两端各一行（接口名为空的行不生成），按设备名（中文序）+ 接口名排序。 */
U.buildIfTableRows = (nodes, links) => {
  const byId = new Map((Array.isArray(nodes) ? nodes : []).map(n => [n.id, n]));
  const rows = [];
  for (const l of (Array.isArray(links) ? links : [])) {
    const na = byId.get(l.a), nb = byId.get(l.b);
    for (const side of ['a', 'b']) {
      const ifn = String(l[side + 'If'] || '').trim();
      if (!ifn) continue;
      const self = side === 'a' ? na : nb;
      const peer = side === 'a' ? nb : na;
      rows.push({
        key: l.id + '|' + side,
        linkId: l.id, side,
        nodeId: self ? self.id : '', nodeName: self ? self.name : '?',
        ifn,
        ip: String(l[side + 'Ip'] || ''),
        mask: parseInt(l[side + 'Mask'], 10) > 0 && parseInt(l[side + 'Mask'], 10) <= 32 ? parseInt(l[side + 'Mask'], 10) : 24,
        l2: !!l[side + 'L2'],
        vlan: String(l[side + 'Vlan'] || ''),
        vlanMode: l[side + 'VlanMode'] || '',
        agg: String(l.agg || ''),
        peerName: peer ? peer.name : '?', peerIf: String(side === 'a' ? (l.bIf || '') : (l.aIf || '')).trim(),
        note: String(l.note || ''),
        bw: String(l.bw || '')
      });
    }
  }
  rows.sort((x, y) => x.nodeName.localeCompare(y.nodeName, 'zh') || x.ifn.localeCompare(y.ifn, 'zh', { numeric: true }));
  return rows;
};

/* ---------- IP 地址管理（地址清单 / 网段汇总 / 冲突检测） ----------
 * 数据源：设备管理口 + 接口总表（跳过二层接口）。同设备同 IP 去重（管理口与接口重合为同一条目）；
 * 跨设备同 IP 记入冲突。网段按「网络地址/掩码位」聚合，利用率 = 已用 / 可用（subnetCalc 口径）。 */
U.buildIpamData = (nodes, links) => {
  const addrs = [];
  const seen = new Map();   // ip → [{device, source, iface}]
  const dedupe = new Set(); // device|ip 去重（管理口与接口重合）
  const subMap = new Map(); // netKey → 聚合
  const pushAddr = (device, source, iface, ip, maskBits) => {
    const n = U.ipv4ToInt(ip);
    if (n == null) return;
    device = String(device || '?');
    const dk = device + '|' + ip;
    if (dedupe.has(dk)) return;
    dedupe.add(dk);
    let bits = parseInt(maskBits, 10);
    if (!(bits >= 0 && bits <= 32)) bits = 24;
    const calc = U.subnetCalc(ip, bits);
    if (!calc) return;
    const network = calc.network;
    addrs.push({ device, source, iface: String(iface || ''), ip, bits, network });
    const arr = seen.get(ip) || [];
    arr.push({ device, source, iface: String(iface || '') });
    seen.set(ip, arr);
    const sk = network + '/' + bits;
    let sm = subMap.get(sk);
    if (!sm) { sm = { network, bits, usable: calc.usable, ips: [], devices: new Set() }; subMap.set(sk, sm); }
    sm.ips.push(ip);
    sm.devices.add(device);
  };
  for (const n of (Array.isArray(nodes) ? nodes : [])) {
    U.nodeMgmts(n).forEach((ip, i) => pushAddr(n.name, '管理', i === 0 ? '管理口' : '管理口' + (i + 1), ip, 24));
  }
  for (const r of U.buildIfTableRows(nodes, links)) {
    if (r.l2) continue;
    pushAddr(r.nodeName, '接口', r.ifn, r.ip, r.mask);
  }
  const conflicts = [];
  for (const [ip, arr] of seen) {
    if (arr.length > 1) {
      const devs = new Set(arr.map(a => a.device));
      conflicts.push({ ip, entries: arr, crossDevice: devs.size > 1 });
    }
  }
  conflicts.sort((a, b) => (Number(b.crossDevice) - Number(a.crossDevice)) || a.ip.localeCompare(b.ip, 'zh', { numeric: true }));
  const subnets = [...subMap.values()].map(sm => ({
    network: sm.network, bits: sm.bits,
    usable: sm.usable, used: sm.ips.length,
    utilization: sm.usable > 0 ? Math.min(100, Math.round(sm.ips.length / sm.usable * 100)) : 100,
    deviceCount: sm.devices.size
  })).sort((a, b) => b.utilization - a.utilization || a.network.localeCompare(b.network, 'zh', { numeric: true }));
  addrs.sort((a, b) => a.device.localeCompare(b.device, 'zh') || a.network.localeCompare(b.network, 'zh', { numeric: true }) || a.ip.localeCompare(b.ip, 'zh', { numeric: true }));
  return { addrs, subnets, conflicts };
};

/* ---------- IPAM 闭环比对（规划 vs 实网；纯函数，Node 测试可调用） ----------
 * 把「规划清单」（U.buildIpamData：管理口 + 接口 IP）与「实网观测」比对：
 *   实网观测 = 本机存活扫描（ICMP + 本机 ARP 的 MAC） ∪ 设备侧 ARP/MAC 表采集（U.parseArpMacTables）
 * 产出五类结论：私接嫌疑 / 规划冲突 / 未登记在用（黑户）/ 登记未在线 / 登记在用（+ 仅规划、空闲）。
 * 「私接嫌疑」的判据：某登记 IP 的 MAC 出现在**登记设备之外**的设备端口上（设备侧 ARP/MAC 表能定位到端口）。 */
U.IPAM_AUDIT_STATUS = {
  hijack: { label: 'IP 冲突/私接', color: 'var(--danger)', order: 0 },
  conflict: { label: '规划冲突', color: 'var(--danger)', order: 1 },
  intruder: { label: '未登记在用', color: '#f59e0b', order: 2 },
  missing: { label: '登记未在线', color: '#f59e0b', order: 3 },
  ok: { label: '登记在用', color: 'var(--ok, #22c55e)', order: 4 },
  planned: { label: '仅规划', color: 'var(--muted)', order: 5 }
};
/** 规划清单 × 实网观测 → 分类结论。
 *  opts: { alive:[{ip, mac?, ptr?}],            // 本机存活扫描（U.diag.subnetScan 口径）
 *          ipMac:[{ip, mac, devId, devName, ifn, vlan, source}], // 设备侧 ARP/MAC 表采集（已带设备归属）
 *          scanned: 是否做过实测（false 时只输出规划侧，未在线/黑户/私接都不判定） }
 *  返回 { rows, summary, subnetAudit, scanned }
 *  rows 每行：{ip, status, network, bits, plannedBy:[设备名], plannedRows, macs, observedOn, conflict, note} */
U.buildIpamAudit = (data, opts) => {
  opts = opts || {};
  data = (data && typeof data === 'object') ? data : { addrs: [], subnets: [], conflicts: [] };
  const scanned = !!opts.scanned;
  const planned = new Map();   // ip → {ip, network, bits, devices:Set, rows:[]}
  for (const a of (Array.isArray(data.addrs) ? data.addrs : [])) {
    if (!a || !a.ip) continue;
    let p = planned.get(a.ip);
    if (!p) { p = { ip: a.ip, network: a.network, bits: a.bits, devices: new Set(), rows: [] }; planned.set(a.ip, p); }
    p.devices.add(String(a.device || '?'));
    p.rows.push({ device: String(a.device || '?'), source: a.source, iface: String(a.iface || '') });
  }
  const conflictOf = new Map();
  for (const c of (Array.isArray(data.conflicts) ? data.conflicts : [])) if (c && c.ip) conflictOf.set(c.ip, c);
  const obs = new Map();       // ip → {ip, alive, macs:Set, on:[{devId,devName,ifn,vlan,source}]}
  const touch = (ip) => { let o = obs.get(ip); if (!o) { o = { ip, alive: false, macs: new Set(), on: [] }; obs.set(ip, o); } return o; };
  for (const a of (Array.isArray(opts.alive) ? opts.alive : [])) {
    if (!a || !a.ip) continue;
    const o = touch(String(a.ip));
    o.alive = true;
    const m = U.normMac(a.mac);
    if (m) o.macs.add(m);
  }
  for (const r of (Array.isArray(opts.ipMac) ? opts.ipMac : [])) {
    if (!r || !r.ip) continue;
    const o = touch(String(r.ip));
    const m = U.normMac(r.mac);
    if (m) o.macs.add(m);
    const devName = String(r.devName || r.devId || '');
    const k = String(r.devId || '') + '|' + String(r.ifn || '') + '|' + m;
    if (o._seen && o._seen.has(k)) continue;
    (o._seen || (o._seen = new Set())).add(k);
    o.on.push({ devId: String(r.devId || ''), devName, ifn: String(r.ifn || ''), vlan: String(r.vlan || ''), source: String(r.source || ''), mac: m });
  }
  const where = (o) => o.on.filter(x => x.devName).map(x => x.devName + (x.ifn ? '/' + x.ifn : '')).join('、');
  const rows = [];
  const summary = { planned: planned.size, observed: obs.size, ok: 0, missing: 0, intruder: 0, hijack: 0, conflict: 0, plannedOnly: 0, alive: 0 };
  for (const [ip, p] of planned) {
    const o = obs.get(ip);
    const cf = conflictOf.get(ip) || null;
    const owners = [...p.devices];
    let status, note = '';
    if (cf && cf.crossDevice) {
      status = 'conflict';
      note = '规划内 ' + owners.length + ' 台设备使用同一地址：' + owners.join('、');
      summary.conflict++;
    } else if (!o) {
      status = scanned ? 'missing' : 'planned';
      note = scanned ? '实测未发现该地址在线（设备可能未启用或已改址）' : '未做实测（仅规划侧）';
      if (scanned) summary.missing++; else summary.plannedOnly++;
    } else {
      if (o.alive) summary.alive++;
      // 私接/冲突判据必须可证伪：同一 IP 被观测到**多个不同 MAC** 才是硬证据。
      // 不能拿「MAC 出现在非登记设备上」当判据——真实网络里下游设备经上联口可见邻居 MAC，这是常态。
      const macOwners = new Map(o.macs.size ? [...o.macs].map(m => [m, new Set()]) : []);
      for (const x of o.on) {
        if (!x.devName || !macOwners.has(x.mac)) continue;
        macOwners.get(x.mac).add(x.devName + (x.ifn ? '/' + x.ifn : ''));
      }
      if (o.macs.size >= 2) {
        status = 'hijack';
        note = '同一 IP 实测出现 ' + o.macs.size + ' 个不同 MAC：' + [...macOwners.entries()]
          .map(([m, devs]) => m + '（' + ([...devs].join('、') || '本机扫描') + '）').join('；') + ' —— IP 冲突或地址被他人占用';
        summary.hijack++;
      } else {
        status = 'ok';
        note = o.on.length ? ('实测命中：' + where(o)) : (o.alive ? '本机扫描存活' : '设备表中有记录');
        const others = o.on.filter(x => x.devName && !owners.includes(x.devName));
        if (others.length) note += '（该 MAC 亦在 ' + others.map(x => x.devName).filter((v, i, a) => a.indexOf(v) === i).join('、') + ' 上可见，属正常转发路径）';
        summary.ok++;
      }
    }
    rows.push({ ip, status, network: p.network, bits: p.bits, plannedBy: owners, plannedRows: p.rows, macs: o ? [...o.macs] : [], observedOn: o ? o.on : [], conflict: cf, note });
  }
  for (const [ip, o] of obs) {
    if (planned.has(ip)) continue;
    const net = U.subnetOf(ip, 24) || '';
    summary.intruder++;
    rows.push({
      ip, status: 'intruder', network: net, bits: 24, plannedBy: [], plannedRows: [],
      macs: [...o.macs], observedOn: o.on, conflict: null,
      note: (o.on.length ? ('未登记却出现在：' + where(o)) : (o.alive ? '本机扫描存活，规划清单中无此地址' : '设备表中存在该地址，规划清单中无此地址'))
        + (o.macs.size >= 2 ? '（且出现 ' + o.macs.size + ' 个不同 MAC，IP 冲突）' : '')
    });
  }
  const orderOf = (s) => (U.IPAM_AUDIT_STATUS[s] ? U.IPAM_AUDIT_STATUS[s].order : 9);
  const ipNum = (ip) => { const n = U.ipv4ToInt(ip); return n == null ? 0 : n; };
  rows.sort((a, b) => (orderOf(a.status) - orderOf(b.status)) || (a.network === b.network ? ipNum(a.ip) - ipNum(b.ip) : String(a.network).localeCompare(String(b.network), 'zh', { numeric: true })));
  // 网段级汇总：规划容量与实测命中对比（黑户/私接按就近网段归属）
  const subnetAudit = (Array.isArray(data.subnets) ? data.subnets : []).map(s => {
    const mask = s.bits === 0 ? 0 : (0xFFFFFFFF << (32 - s.bits)) >>> 0;
    const base = U.ipv4ToInt(s.network);
    const inNet = (ip) => {
      const n = U.ipv4ToInt(ip);
      return n != null && base != null && ((n & mask) >>> 0) === ((base & mask) >>> 0);
    };
    const mine = rows.filter(r => inNet(r.ip));
    const cnt = (st) => mine.filter(r => r.status === st).length;
    return {
      network: s.network, bits: s.bits, usable: s.usable, used: s.used, deviceCount: s.deviceCount, utilization: s.utilization,
      ok: cnt('ok'), missing: cnt('missing'), intruder: cnt('intruder'), hijack: cnt('hijack'), conflict: cnt('conflict'),
      free: Math.max(0, (s.usable || 0) - (s.used || 0))
    };
  }).sort((a, b) => (b.hijack + b.intruder + b.conflict) - (a.hijack + a.intruder + a.conflict) || b.utilization - a.utilization);
  const unrouted = rows.filter(r => r.status === 'intruder' && !subnetAudit.some(s => {
    const mask = s.bits === 0 ? 0 : (0xFFFFFFFF << (32 - s.bits)) >>> 0;
    const base = U.ipv4ToInt(s.network);
    const n = U.ipv4ToInt(r.ip);
    return n != null && base != null && ((n & mask) >>> 0) === ((base & mask) >>> 0);
  })).length;
  summary.free = subnetAudit.reduce((a, s) => a + s.free, 0);
  summary.unplannedSubnet = unrouted;   // 黑户落在规划网段之外的数量
  return { rows, summary, subnetAudit, scanned };
};

/** 把各设备的 ARP/MAC 采集结果展开成「IP → 观测点」列表，供 IPAM 闭环比对使用。
 *  关键：MAC 地址表行本身只有 MAC 没有 IP，必须把「同一 MAC 在别处 ARP 表里对应的 IP」串起来，
 *  才能发现「这个 IP 的 MAC 出现在另一台设备的接入端口上」——这正是私接判据的来源。
 *  入参 collected: [{devId, devName, arp:[{ip,mac,ifn,vlan}], mac:[{mac,vlan,ifn}]}]
 *  返回 {ipMac:[{ip,mac,devId,devName,ifn,vlan,source}], macCount, ipCount, orphanMac} */
U.resolveIpMacObservations = (collected) => {
  const macToIps = new Map();
  const top = (v) => v == null ? '' : String(v);
  for (const c of (Array.isArray(collected) ? collected : [])) {
    for (const a of ((c && c.arp) || [])) {
      const m = U.normMac(a && a.mac);
      const ip = top(a && a.ip).trim();
      if (!m || U.ipv4ToInt(ip) == null) continue;
      if (!macToIps.has(m)) macToIps.set(m, new Set());
      macToIps.get(m).add(ip);
    }
  }
  const ipMac = [];
  const seen = new Set();
  let macCount = 0, orphanMac = 0;
  const key = (dev, a, b, c, d) => dev + '|' + a + '|' + b + '|' + c + '|' + d;
  for (const c of (Array.isArray(collected) ? collected : [])) {
    if (!c) continue;
    const devId = top(c.devId);
    const base = { devId, devName: top(c.devName) };
    for (const a of (c.arp || [])) {
      const m = U.normMac(a && a.mac);
      const ip = top(a && a.ip).trim();
      if (!m || U.ipv4ToInt(ip) == null) continue;
      // auto 命令集会同时下发多家方言命令，同一张表可能被解析两次：按「设备+IP+MAC+接口」去重
      const k = key(devId, 'arp', ip, m, top(a.ifn));
      if (seen.has(k)) continue;
      seen.add(k);
      ipMac.push(Object.assign({ ip, mac: m, ifn: top(a.ifn), vlan: top(a.vlan), source: 'arp' }, base));
    }
    for (const r of (c.mac || [])) {
      const m = U.normMac(r && r.mac);
      if (!m) continue;
      macCount++;
      const ips = macToIps.get(m);
      if (!ips || !ips.size) { orphanMac++; continue; }   // 没有 IP 佐证的 MAC（纯二层表项）不参与比对
      for (const ip of ips) {
        const k = key(devId, 'mac', ip, m, top(r.ifn));
        if (seen.has(k)) continue;
        seen.add(k);
        ipMac.push(Object.assign({ ip, mac: m, ifn: top(r.ifn), vlan: top(r.vlan), source: 'mac' }, base));
      }
    }
  }
  return { ipMac, macCount, ipCount: new Set(ipMac.map(x => x.ip)).size, orphanMac };
};

/* ---------- 三层邻居（BGP / OSPF）解析与协议视图（纯函数，Node 测试可调用） ----------
 * 支持：华为/H3C `display bgp peer`、思科/锐捷 `show ip bgp summary`（BGP 汇总表）；
 * 华为/H3C `display ospf peer brief`、`display ospf peer`（表 + 键值块）、思科 `show ip ospf neighbor`。
 * 只取「谁和谁建立了/没建立邻接、什么状态、哪个接口」——不做路由计算。 */
const PROTO_IPV4 = (t) => {
  const s = String(t == null ? '' : t).trim();
  if (!/^\d{1,3}(?:\.\d{1,3}){3}$/.test(s)) return '';
  return s.split('.').every(o => +o <= 255) ? s : '';
};
const PROTO_IFACE = /^[A-Za-z][A-Za-z0-9.\/:\-]{1,31}$/;
const PROTO_BGP_STATE = /^(established|idle|active|connect|opensent|openconfirm|administratively[-_ ]?shut|no\s+neighbor|clearing)$/i;
const PROTO_OSPF_STATE = /^(full|2-?way|init|exstart|exchange|loading|down|attempt)(\/(dr|bdr|drother))?$/i;
const PROTO_UPTIME = /^(?:\d{1,3}d)?(?:\d{1,2}h)?(?:\d{1,3}m)?(?:\d{1,3}s)?$|^\d{1,2}:\d{2}:\d{2}$/i;

/** 三层邻居状态是否正常：BGP 仅 Established；OSPF 需 Full（FULL/BDR 等也算正常） */
U.protoStateOk = (protocol, state) => {
  const s = String(state == null ? '' : state).trim();
  if (!s) return false;
  return protocol === 'bgp' ? /^established$/i.test(s) : /^full(\/|$)/i.test(s);
};

/** 解析三层邻居输出。protocol: 'bgp' | 'ospf'。
 *  返回 {ok, protocol, entries:[{peer, peerId, ifn, state, as, uptime, pfx, area}], lines, error}
 *  - BGP：逐行取行首 IPv4 为邻居；AS 取版本列后的数字（无版本列则取首个数字）；
 *    状态列缺失但末列为纯数字时按思科惯例判为 Established（State/PfxRcd 列给前缀数即已建立）
 *  - OSPF：表行（area / 接口 / Router ID / 状态，思科表另含 Address）与
 *    键值块（华为 display ospf peer 的 Router ID / Address / State + 段头接口）两种形态，
 *    同一邻居的两种形态按 Router ID+接口 合并（优先保留带邻居地址的一条） */
U.parseProtoNeighbors = (text, protocol) => {
  protocol = protocol === 'bgp' ? 'bgp' : 'ospf';
  const clean = String(text == null ? '' : text)
    .replace(/\u001b\[[0-9;?]*[ -/]*[@-~]/g, '')
    .replace(/\u001b[()][0-9A-B]/g, '')
    .slice(0, 400 * 1024);
  const lines = clean.replace(/\r\n?/g, '\n').split('\n');
  const entries = [];
  if (protocol === 'bgp') {
    for (const raw of lines) {
      const t = raw.trim();
      const m = /^((?:\d{1,3}\.){3}\d{1,3})\b\s*(.*)$/.exec(t);
      if (!m) continue;
      const peer = PROTO_IPV4(m[1]);
      if (!peer) continue;
      const toks = m[2].split(/\s+/).filter(Boolean);
      if (!toks.length) continue;
      let state = '', as = '', uptime = '', pfx = '';
      let stateIdx = -1, upIdx = -1;
      for (let i = 0; i < toks.length; i++) {
        const tk = toks[i];
        if (!state && PROTO_BGP_STATE.test(tk)) { state = tk; stateIdx = i; continue; }
        if (upIdx < 0 && (/^\d{1,2}:\d{2}:\d{2}$/.test(tk) || /^\d{1,3}[dhm](\d{1,2}[dhm]){0,2}$/i.test(tk))) { uptime = tk; upIdx = i; continue; }
      }
      // AS 与 PrefRcv/PfxRcd：华为/H3C 首列是版本（4 / 4+），思科/锐捷无版本列。
      // 前缀数取「AS 列之后的最后一个纯数字」——不能取第一个数字（那是版本列）
      /** @type {any[][]} */
      const nums = toks.map((t, i) => [t, i]).filter(x => /^\d+$/.test(String(x[0])));
      const verFirst = /^\d{1,2}\+?$/.test(toks[0]) && +toks[0] <= 4;
      const asIdx = verFirst ? 1 : 0;
      as = nums[asIdx] ? nums[asIdx][0] : '';
      const afterAs = nums.filter(x => x[1] > (nums[asIdx] ? nums[asIdx][1] : -1));
      pfx = afterAs.length ? afterAs[afterAs.length - 1][0] : '';
      if (!state) {
        // 无状态关键字时的「已建立」判定：State/PfxRcd 列紧跟 Up/Down 列，取 Up/Down 之后的
        // **首个**数字。真机 FRR 的该列之后还有 PfxSnt 与 Desc 描述列（末列是字符串），
        // 因此「末列为数字」的启发式在真机上必然失效；思科 IOS 该列即行尾，两种口径都命中。
        if (upIdx >= 0) {
          const afterUp = nums.filter(x => x[1] > upIdx);
          if (afterUp.length) { state = 'Established'; pfx = afterUp[0][0]; }
        }
        if (!state) continue;                            // 认不出状态的噪声行（统计表尾/无 Up-Down 列）跳过
      }
      if (stateIdx >= 0) {
        const afterState = nums.filter(x => x[1] > stateIdx);
        pfx = afterState.length ? afterState[afterState.length - 1][0] : '';
      }
      entries.push({ peer, peerId: peer, ifn: '', state, as, uptime, pfx, area: '' });
    }
  } else {
    // ① 表行：area? + 接口 + Router ID + 状态 (+ Address)
    for (const raw of lines) {
      const t = raw.trim();
      if (!t || /^-+$/.test(t)) continue;
      const toks = t.split(/\s+/).filter(Boolean);
      if (toks.length < 3) continue;
      const iState = toks.findIndex(x => PROTO_OSPF_STATE.test(x));
      if (iState < 0) continue;
      /** @type {any[][]} */
      const ips = toks.map((x, i) => [PROTO_IPV4(x), i]).filter(x => x[0]);
      if (!ips.length) continue;
      const ifn = toks.find(x => PROTO_IFACE.test(x) && /\d/.test(x)) || '';
      if (!ifn) continue;                              // 接口是「下钻到哪条链路」的关键，缺了就放弃该行
      const ifnIdx = toks.indexOf(ifn);
      const afterIf = ips.filter(x => x[1] > ifnIdx);
      const peerId = (afterIf[0] || ips[ips.length - 1])[0];
      // Area 列只在该行首列是 IPv4 且**不是**邻居 ID 时才算（思科表无 Area 列，首列就是 Neighbor ID）
      const area = (ips[0][1] === 0 && ips[0][0] !== peerId) ? ips[0][0] : '';
      // 思科表的 Address 列在状态列之后；华为 brief 表只有 Router ID
      const afterState = ips.filter(x => x[1] > iState).map(x => x[0]);
      const addr = afterState.find(x => x !== peerId) || '';
      entries.push({ peer: addr || peerId, peerId, ifn, state: toks[iState], as: '', uptime: '', pfx: '', area });
    }
    // ② 键值块：华为/H3C display ospf peer（详细）
    let cur = null, secIf = '';
    const flush = () => { if (cur && (cur.peerId || cur.peer)) entries.push(cur); cur = null; };
    for (const raw of lines) {
      const t = raw.trim();
      const sec = /interface\s+([A-Za-z][A-Za-z0-9.\/:\-]{1,31})\b/i.exec(t);
      if (sec && /neighbor/i.test(t)) secIf = sec[1];
      // Router ID 必须带冒号才是邻居块的开头——「OSPF Process 1 with Router ID 10.0.0.1」
      // 这类表头同样含该字样，无冒号约束会把本机 Router ID 当成一条邻居
      const rid = /Router\s*ID\s*[:：]\s*((?:\d{1,3}\.){3}\d{1,3})/i.exec(t);
      const addr = /Address\s*[:：]\s*((?:\d{1,3}\.){3}\d{1,3})/i.exec(t);
      if (rid) { flush(); cur = { peer: addr ? PROTO_IPV4(addr[1]) : '', peerId: PROTO_IPV4(rid[1]), ifn: secIf, state: '', as: '', uptime: '', pfx: '', area: '' }; continue; }
      if (!cur) continue;
      if (addr && !cur.peer && PROTO_IPV4(addr[1])) { cur.peer = PROTO_IPV4(addr[1]); continue; }
      const st = /State\s*[:：]\s*([A-Za-z0-9\/\-]+)/i.exec(t);
      if (st && !cur.state && PROTO_OSPF_STATE.test(st[1])) cur.state = st[1];
    }
    flush();
  }
  // 合并同一邻居的多形态记录（Router ID + 接口 为键）：优先保留带邻居地址 / 带状态的一条
  const merged = new Map();
  for (const e of entries) {
    const k = (e.peerId || e.peer) + '|' + (e.ifn || '');
    const prev = merged.get(k);
    if (!prev) { merged.set(k, e); continue; }
    prev.peer = prev.peer && prev.peer !== prev.peerId ? prev.peer : (e.peer || prev.peer);
    prev.state = prev.state || e.state;
    prev.area = prev.area || e.area;
  }
  const out = [...merged.values()].filter(e => e.peer || e.peerId);
  const protoName = protocol === 'bgp' ? 'BGP' : 'OSPF';
  if (!out.length) return { ok: false, protocol, entries: [], lines: lines.length, error: '未识别到' + protoName + '邻居输出（可换厂家命令集或确认设备已配置该协议）' };
  return { ok: true, protocol, entries: out, lines: lines.length, error: null };
};

/** 厂家三层邻居采集命令预设（首条为关分页命令；auto 逐条尝试直到解析命中） */
U.PROTO_PRESETS = {
  bgp: {
    auto: ['display bgp peer', 'show ip bgp summary', 'show bgp summary'],
    huawei: ['screen-length 0 temporary', 'display bgp peer'],
    h3c: ['screen-length disable', 'display bgp peer'],
    cisco: ['terminal length 0', 'show ip bgp summary'],
    ruijie: ['terminal length 0', 'show ip bgp summary']
  },
  ospf: {
    auto: ['display ospf peer brief', 'display ospf peer', 'show ip ospf neighbor'],
    huawei: ['screen-length 0 temporary', 'display ospf peer brief', 'display ospf peer'],
    h3c: ['screen-length disable', 'display ospf peer'],
    cisco: ['terminal length 0', 'show ip ospf neighbor'],
    ruijie: ['terminal length 0', 'show ip ospf neighbor']
  }
};

/** 把三层邻居观测匹配到拓扑：邻接关系、异常清单与画布叠加数据。
 *  obs: [{devId, devName, protocol, entries}]（直接来自 U.parseProtoNeighbors.entries）
 *  匹配顺序：① 邻居地址命中某设备的任意 IP（管理口/接口）② Router ID 命中某设备地址
 *            ③ 兜底：本端接口名命中连线一端接口 → 取该连线另一端设备（OSPF 最常用的判据）
 *  返回 {adj, anomalies, byLink, stats}
 *  - anomalies.kind：'state'（状态非 Full/Established——邻居异常）、'unmatched'（认不出邻居是哪台设备
 *    ——拓扑外邻居）、'unplanned'（认得出设备但拓扑里没有这条链路——规划外邻接） */
U.buildProtoTopology = (nodes, links, obs) => {
  const byId = new Map((Array.isArray(nodes) ? nodes : []).map(n => [n.id, n]));
  const ipToNode = new Map();
  const addIp = (ip, n) => { const s = String(ip || '').trim(); if (s && !ipToNode.has(s)) ipToNode.set(s, n); };
  for (const n of (Array.isArray(nodes) ? nodes : [])) for (const ip of U.nodeMgmts(n)) addIp(ip, n);
  for (const r of U.buildIfTableRows(nodes, links)) { const n = byId.get(r.nodeId); if (n && !r.l2) addIp(r.ip, n); }
  const adj = [], anomalies = [], byLink = new Map();
  let okCount = 0, badCount = 0;
  for (const o of (Array.isArray(obs) ? obs : [])) {
    const local = byId.get(o && o.devId);
    if (!local) continue;
    const protocol = o.protocol === 'bgp' ? 'bgp' : 'ospf';
    for (const e of (o.entries || [])) {
      let peerNode = ipToNode.get(String(e.peer || '').trim()) || ipToNode.get(String(e.peerId || '').trim()) || null;
      if (peerNode && peerNode.id === local.id) peerNode = null;   // 自己认成自己的邻居：判定为无法匹配（防自邻接噪声）
      let viaLink = null, matchedBy = peerNode ? (ipToNode.get(String(e.peer || '').trim()) ? 'ip' : 'id') : '';
      // 兜底：按本端接口找连线，再取另一端
      if (!peerNode && e.ifn) {
        const sameIf = (a, b) => U.canonIfname(a) === U.canonIfname(b);
        const l = (Array.isArray(links) ? links : []).find(x => (x.a === local.id && sameIf(x.aIf, e.ifn)) || (x.b === local.id && sameIf(x.bIf, e.ifn)));
        if (l) { viaLink = l; const other = byId.get(l.a === local.id ? l.b : l.a); if (other) { peerNode = other; matchedBy = 'iface'; } }
      }
      if (peerNode && !viaLink) {
        viaLink = (Array.isArray(links) ? links : []).find(x => (x.a === local.id && x.b === peerNode.id) || (x.b === local.id && x.a === peerNode.id)) || null;
      }
      const stateOk = U.protoStateOk(protocol, e.state);
      const label = protocol === 'bgp' ? ('BGP ' + (e.as ? 'AS' + e.as + ' ' : '') + (e.state || '?')) : ('OSPF ' + (e.state || '?'));
      const item = {
        devId: local.id, devName: String(local.name || local.id), protocol,
        peer: e.peer || '', peerId: e.peerId || '', as: e.as || '', state: e.state || '', ifn: e.ifn || '',
        peerDevId: peerNode ? peerNode.id : '', peerDevName: peerNode ? String(peerNode.name || peerNode.id) : '',
        linkId: viaLink ? viaLink.id : '', matchedBy, stateOk, label
      };
      adj.push(item);
      if (stateOk) okCount++; else badCount++;
      if (viaLink) {
        const cur = byLink.get(viaLink.id) || { linkId: viaLink.id, labels: [], stateOk: true, count: 0, protocols: new Set() };
        cur.count++;
        cur.protocols.add(protocol);
        cur.labels.push(label);
        if (!stateOk) cur.stateOk = false;
        byLink.set(viaLink.id, cur);
      }
      if (!stateOk && e.state) {                              // 状态为空（未采到 State 行）不算「异常」，只标未知
        anomalies.push({
          kind: 'state', devId: local.id, devName: item.devName, peer: item.peer || item.peerId, protocol,
          detail: (protocol === 'bgp' ? 'BGP 邻居未建立' : 'OSPF 邻居未达 Full') + '：状态 ' + e.state + (e.ifn ? '（' + e.ifn + '）' : '')
        });
      }
      if (!peerNode) {
        anomalies.push({ kind: 'unmatched', devId: local.id, devName: item.devName, peer: item.peer || item.peerId, protocol, detail: '邻居 ' + (item.peer || item.peerId) + ' 未匹配到拓扑中的任何设备（可能未纳入拓扑或地址未登记）' });
      } else if (!viaLink) {
        anomalies.push({ kind: 'unplanned', devId: local.id, devName: item.devName, peer: item.peer || item.peerId, protocol, detail: '与 ' + item.peerDevName + ' 存在 ' + protocol.toUpperCase() + ' 邻接，但拓扑中没有这条链路（规划外邻接）' });
      }
    }
  }
  const linkBadges = {};
  for (const [lid, v] of byLink) linkBadges[lid] = { label: v.labels.join(' / '), stateOk: v.stateOk, count: v.count, protocols: [...v.protocols] };
  const linkIds = Object.keys(linkBadges);
  const nodeIds = [...new Set(adj.filter(a => a.linkId || a.peerDevId).flatMap(a => [a.devId, a.peerDevId]).filter(Boolean))];
  return {
    adj, anomalies, linkBadges, linkIds, nodeIds,
    stats: { sessions: adj.length, ok: okCount, bad: badCount, onLinks: linkIds.length, state: anomalies.filter(a => a.kind === 'state').length, unmatched: anomalies.filter(a => a.kind === 'unmatched').length, unplanned: anomalies.filter(a => a.kind === 'unplanned').length }
  };
};

/* ---------- 协议邻居持续监控（去抖状态机与配置清洗，纯函数；采集在渲染层经 runOneShot） ----------
 * 与手动「三层邻居」面板同一套解析与匹配：面板是一次性采集，持续监控按间隔轮询并只在
 * 状态类异常（邻居未建立 / 未达 Full）的 空↔非空 沿变化时记录事件时间线——unmatched/unplanned
 * 是规划口径问题不是运行故障，不参与告警判定（面板里仍可见）。 */
/** 去抖状态机：连续 2 轮异常才告警、连续 2 轮正常才恢复（与链路连通性监测默认阈值同惯例），
 *  瞬时翻动（OSPF 邻接抖动一轮就恢复）不产生事件。st 为 null 时从零开始。
 *  返回新状态 {alerting, failN, okN, edge}，edge ∈ null | 'alert' | 'clear'。 */
U.protoWatchStep = (st, hasAnomaly) => {
  const s = st && typeof st === 'object' ? st : {};
  let alerting = !!s.alerting;
  let failN = Number.isFinite(s.failN) ? Math.max(0, Math.min(999, Math.floor(s.failN))) : 0;
  let okN = Number.isFinite(s.okN) ? Math.max(0, Math.min(999, Math.floor(s.okN))) : 0;
  if (hasAnomaly) { failN++; okN = 0; } else { okN++; failN = 0; }
  let edge = null;
  if (!alerting && failN >= 2) { alerting = true; edge = 'alert'; }
  else if (alerting && okN >= 2) { alerting = false; edge = 'clear'; }
  return { alerting, failN, okN, edge };
};
/** 持续监控配置清洗（localStorage 持久化后再读回，坏数据逐字段回默认） */
U.normalizeProtoWatch = (raw) => {
  raw = (raw && typeof raw === 'object' && !Array.isArray(raw)) ? raw : {};
  let intervalMin = parseInt(raw.intervalMin, 10);
  if (!Number.isFinite(intervalMin)) intervalMin = 5;
  return {
    enabled: !!raw.enabled,
    intervalMin: Math.max(1, Math.min(1440, intervalMin)),
    protoMode: raw.protoMode === 'ospf' || raw.protoMode === 'bgp' ? raw.protoMode : 'both',
    vendor: ['auto', 'huawei', 'h3c', 'cisco', 'ruijie'].indexOf(raw.vendor) >= 0 ? raw.vendor : 'auto',
    deviceIds: (Array.isArray(raw.deviceIds) ? raw.deviceIds : []).map(String).slice(0, 200),
    credId: raw.credId != null ? String(raw.credId).slice(0, 64) : ''
  };
};

/* ---------- 指纹记忆（TOFU）键与撤销连带清理 ---------- */
/** 指纹记忆键：非默认端口带端口后缀（与 ssh known_hosts 口径一致，同 IP 不同端口互不挤掉） */
U.fpKeyOf = (host, port) => 'topoShellFp:' + String(host == null ? '' : host)
  + (port && Number(port) !== 22 ? ':' + Number(port) : '');

/** 撤销某主机的信任时，**连带清掉渲染层的指纹记忆**（Web Shell / 一次性采集用的 expectFp）。
 *  指纹存在两处：主进程信任库（monitor-trust.json，权威裁决）与渲染层 localStorage
 *  （'topoShellFp:<host>[:<port>]'，连接时作为 expectFp 交客户端严格比对）。
 *  只清主进程那份时，渲染层残留的旧指纹仍会把连接挡在客户端——界面提示「撤销后重新连接确认」
 *  却依然连不上，用户只会以为撤销没生效。返回被清掉的键名（便于测试与提示）。 */
U.purgeFingerprintKeys = (host, ls) => {
  const removed = [];
  const h = String(host == null ? '' : host).trim();
  if (!h || !ls || typeof ls.removeItem !== 'function') return removed;
  const keys = [];
  try {
    const n = parseInt(ls.length, 10) || 0;
    for (let i = 0; i < n; i++) { const k = ls.key ? ls.key(i) : null; if (k) keys.push(k); }
  } catch (e) { return removed; }
  const exact = 'topoShellFp:' + h;
  for (const k of keys) {
    if (k !== exact && k.indexOf(exact + ':') !== 0) continue;
    try { ls.removeItem(k); removed.push(k); } catch (e) { /* ignore */ }
  }
  return removed;
};

/* ---------- 设备批量重命名 ---------- */
U.renameNodes = (nodes, opts) => {
  opts = opts || {};
  const prefix = opts.prefix || '', suffix = opts.suffix || '';
  const mode = opts.mode || 'keep'; // keep | number
  const start = opts.start != null ? Number(opts.start) : 1;
  const pad = opts.pad || 0;
  const sep = opts.sep || '';
  const sorted = [...nodes].sort((a, b) => (a.name || '').localeCompare(b.name || '', 'zh'));
  sorted.forEach((n, i) => {
    const base = mode === 'number' ? '' : (n.name || '').trim();
    const num = mode === 'number' ? String(start + i).padStart(pad, '0') : '';
    n.name = (prefix + (base || num) + (num && base ? sep : '') + suffix).trim() || n.name;
  });
};

/* ---------- 巡检数据导出（监控中心 CSV） ---------- */
/** SSH 指标采样 + HTTP 探测/证书历史合并为一张扁平表（按「类别」列区分指标行与 HTTP 行），
 *  配合 U.buildCSV 导出。指标行的磁盘按挂载点展开（每采样每挂载点一行）。
 *  @param jobs 监控任务数组（monitor.status()，用 key/name/deviceId/host 标识）
 *  @param histByJob key -> {metric:{hist:[{ts,disks,mem,swap,load}]}, http:{hist:[{ts,ok,status,latency,certDays}]}}
 *  @returns {{header: string[], rows: string[][]}} */
U.buildInspectionExport = (jobs, histByJob) => {
  const header = ['类别', '时间', '设备', '管理地址', '挂载点', '磁盘使用率%', '内存%', '交换区%', '负载1', '负载5', '负载15', 'HTTP状态码', 'HTTP延迟ms', 'HTTP结果', '证书剩余天'];
  /** @type {string[][]} */
  const rows = [];
  const fmtTs = (ts) => (Number.isFinite(Number(ts)) ? U.fmtDateTime(new Date(Number(ts))) : '');
  const num = (v) => (v == null || !Number.isFinite(Number(v))) ? '' : String(v);
  for (const j of (Array.isArray(jobs) ? jobs : [])) {
    if (!j || !j.key) continue;
    const d = (histByJob && typeof histByJob === 'object' ? histByJob[j.key] : null) || {};
    const dev = String(j.name || j.deviceId || '');
    const host = String(j.host || '');
    const metric = (d.metric && Array.isArray(d.metric.hist)) ? d.metric.hist : [];
    for (const s of metric) {
      if (!s || !Number.isFinite(Number(s.ts))) continue;
      const disks = (Array.isArray(s.disks) && s.disks.length) ? s.disks : [{ mount: '', pct: null }];
      for (const dk of disks) {
        rows.push([
          '指标', fmtTs(s.ts), dev, host,
          String((dk && dk.mount) || ''), num(dk && dk.pct), num(s.mem), num(s.swap),
          num(s.load && s.load.l1), num(s.load && s.load.l5), num(s.load && s.load.l15),
          '', '', '', ''
        ]);
      }
    }
    const http = (d.http && Array.isArray(d.http.hist)) ? d.http.hist : [];
    for (const s of http) {
      if (!s || !Number.isFinite(Number(s.ts))) continue;
      rows.push([
        'HTTP', fmtTs(s.ts), dev, host,
        '', '', '', '', '', '', '',
        num(s.status), num(s.latency), s.ok ? '成功' : '失败', num(s.certDays)
      ]);
    }
  }
  return { header, rows };
};

/* ---------- IP 规划清单（设备/接口/网段） ---------- */
U.ipPlan = (nodes, links) => {
  const byId = new Map(nodes.map(n => [n.id, n]));
  const rows = [];
  const subnetMap = new Map(); // 网段 -> Set(设备名)
  const addSubnet = (ip, devName) => {
    const s = U.subnetOf(ip);
    if (!s) return;
    if (!subnetMap.has(s)) subnetMap.set(s, new Set());
    subnetMap.get(s).add(devName);
  };
  const typeLabel = (id) => { const nd = byId.get(id); return nd ? U.getType(nd.type).label : ''; };
  // 按设备聚合：同一台设备的“管理地址 + 全部接口”连续排列，便于 Excel 合并设备名列
  const sorted = [...nodes].sort((a, b) => (a.name || '').localeCompare(b.name || '', 'zh'));
  // 设备→链路邻接表：内层全量扫 links 是 O(节点×链路)，大拓扑生成报表明显变慢
  const linksOf = new Map();
  for (const n of nodes) linksOf.set(n.id, []);
  for (const l of links) {
    if (linksOf.has(l.a)) linksOf.get(l.a).push(l);
    if (linksOf.has(l.b) && l.b !== l.a) linksOf.get(l.b).push(l);
  }
  for (const n of sorted) {
    const mgmts = U.nodeMgmts(n);
    mgmts.forEach((ip, mi) => {
      rows.push({ 设备: n.name, 类型: typeLabel(n.id), 接口: mi === 0 ? '管理' : '管理' + (mi + 1), IP: ip, 对端设备: '', 对端接口: '', 对端IP: '', 带宽: '', 网段: U.subnetOf(ip) || '', 备注: n.note || '' });
      addSubnet(ip, n.name);
    });
    for (const l of linksOf.get(n.id) || []) {
      const other = l.a === n.id ? byId.get(l.b) : byId.get(l.a);
      if (!other) continue;
      const myIf = l.a === n.id ? l.aIf : l.bIf;
      const myIp = l.a === n.id ? l.aIp : l.bIp;
      const otIf = l.a === n.id ? l.bIf : l.aIf;
      const otIp = l.a === n.id ? l.bIp : l.aIp; // 对端接口 IP
      // 接口行按链路掩码归组（/30 互联不应按默认 /24 统计；管理地址保留 /24 默认）
      const ifMask = l.a === n.id ? l.aMask : l.bMask;
      if (myIp) {
        rows.push({ 设备: n.name, 类型: typeLabel(n.id), 接口: myIf || '', IP: myIp, 对端设备: other.name, 对端接口: otIf || '', 对端IP: otIp || '', 带宽: U.formatBw(l.bw), 网段: U.subnetOf(myIp, ifMask) || '', 备注: l.note || '' });
        const s = U.subnetOf(myIp, ifMask);
        if (s) { if (!subnetMap.has(s)) subnetMap.set(s, new Set()); subnetMap.get(s).add(n.name); }
      }
    }
  }
  const subnets = [...subnetMap.entries()]
    .map(([cidr, names]) => ({ cidr, devices: [...names].sort((a, b) => a.localeCompare(b, 'zh')) }))
    .sort((a, b) => (a.cidr < b.cidr ? -1 : a.cidr > b.cidr ? 1 : 0));
  return { rows, subnets };
};

/* ---------- 网段分析（网段视角的 IP 总览；纯函数，Node 测试可调用） ----------
 * 地址来源：链路两端接口 IP（各按其掩码位，缺省 /24；二层接口无 IP 不参与）、
 * 设备三层 VLAN 接口（n.vlans：{id, ip, mask?}）、设备管理地址（无掩码信息，按 /24 归组）。
 * 按 CIDR 精确分组，每组：成员设备/链路、已用 IP（去重）/可用容量、VLAN、来源构成；
 * 异常 flags：overlap 与其他网段区间相交（不同掩码规划冲突）、netbc 误用网段/广播地址（/30 及以下）、
 * overcap 已用 IP 数超过可用容量。返回 { rows, stats }，rows 按网段地址数值升序。 */
U.buildSubnetTable = (nodes, links) => {
  nodes = Array.isArray(nodes) ? nodes : [];
  links = Array.isArray(links) ? links : [];
  const groups = new Map(); // cidr -> 组
  const bitsOf = (v) => {
    const b = parseInt(v, 10);
    return Number.isFinite(b) && b >= 0 && b <= 32 ? b : 24;
  };
  const add = (rawIp, bits, ent, vlans) => {
    const ip = String(rawIp || '').trim();
    const b = bitsOf(bits);
    const cidr = U.subnetOf(ip, b);
    if (!cidr) return null;
    let g = groups.get(cidr);
    if (!g) {
      const calc = U.subnetCalc(ip, b);
      g = {
        cidr, bits: b, netInt: U.ipv4ToInt(calc.network), bcInt: U.ipv4ToInt(calc.broadcast),
        mask: calc.mask, usable: calc.usable,
        entries: [], nodeIds: new Set(), linkIds: new Set(), vlanIds: new Set(),
        ipSet: new Set(), srcIf: 0, srcSvi: 0, srcMgmt: 0
      };
      groups.set(cidr, g);
    }
    g.entries.push(Object.assign({ ip }, ent));
    g.ipSet.add(U.ipv4ToInt(ip));
    if (ent.nodeId) g.nodeIds.add(ent.nodeId);
    if (ent.linkId) g.linkIds.add(ent.linkId);
    if (ent.source === 'svi') g.srcSvi++;
    else if (ent.source === 'mgmt') g.srcMgmt++;
    else g.srcIf++;
    for (const v of vlans || []) g.vlanIds.add(v);
    return g;
  };

  for (const l of links) {
    if (!l) continue;
    for (const side of ['a', 'b']) {
      const ip = String(l[side + 'Ip'] || '').trim();
      if (!ip) continue;
      add(ip, l[side + 'Mask'], {
        source: 'if', nodeId: l[side],
        ifn: String(l[side + 'If'] || '').trim() || '?', linkId: l.id
      }, U.parseVlans(l[side + 'Vlan']));
    }
  }
  for (const n of nodes) {
    if (!n) continue;
    for (const v of (Array.isArray(n.vlans) ? n.vlans : [])) {
      if (!v || !v.ip) continue;
      add(v.ip, v.mask, { source: 'svi', nodeId: n.id, ifn: 'VLAN' + (v.id || '?'), linkId: '' }, U.parseVlans(v.id));
    }
    for (const ip of U.nodeMgmts(n)) {
      add(ip, 24, { source: 'mgmt', nodeId: n.id, ifn: '管理', linkId: '' }, []);
    }
  }

  const rows = [...groups.values()].map((g) => {
    const flags = [];
    if (g.ipSet.size > g.usable) flags.push('overcap');
    if (g.bits <= 30) {
      for (const e of g.entries) {
        const t = U.ipv4ToInt(e.ip);
        if (t === g.netInt || t === g.bcInt) { flags.push('netbc'); break; }
      }
    }
    return {
      cidr: g.cidr, bits: g.bits, mask: g.mask,
      netInt: g.netInt, bcInt: g.bcInt, usable: g.usable,
      used: g.ipSet.size, util: g.usable > 0 ? g.ipSet.size / g.usable : 0,
      vlanIds: [...g.vlanIds].sort((x, y) => x - y),
      nodeIds: [...g.nodeIds], linkIds: [...g.linkIds],
      srcIf: g.srcIf, srcSvi: g.srcSvi, srcMgmt: g.srcMgmt,
      entries: g.entries, flags, overlaps: []
    };
  });
  rows.sort((x, y) => x.netInt - y.netInt || y.bits - x.bits);

  // 网段重叠：已按网段地址升序，右侧网段起点不超过左侧广播地址即区间相交（相同 CIDR 已合并为一组）
  for (let i = 0; i < rows.length; i++) {
    for (let j = i + 1; j < rows.length; j++) {
      if (rows[j].netInt > rows[i].bcInt) break;
      rows[i].overlaps.push(rows[j].cidr);
      rows[j].overlaps.push(rows[i].cidr);
      if (!rows[i].flags.includes('overlap')) rows[i].flags.push('overlap');
      if (!rows[j].flags.includes('overlap')) rows[j].flags.push('overlap');
    }
  }

  const stats = {
    subnetCount: rows.length,
    ipCount: rows.reduce((s, r) => s + r.entries.length, 0),
    overlap: rows.filter(r => r.flags.includes('overlap')).length,
    netbc: rows.filter(r => r.flags.includes('netbc')).length,
    overcap: rows.filter(r => r.flags.includes('overcap')).length
  };
  return { rows, stats };
};

/* Excel 设备名合并区间：同一台设备的连续行合并（数据行从第 1 行起，设备名列 = 0） */
U.deviceMergeRanges = (rows) => {
  const merges = [];
  let excelRow = 1;
  let idx = 0;
  while (idx < rows.length) {
    const name = rows[idx].设备;
    let j = idx;
    while (j < rows.length && rows[j].设备 === name) j++;
    if (j - idx > 1) merges.push({ s: { r: excelRow, c: 0 }, e: { r: excelRow + (j - idx) - 1, c: 0 } });
    excelRow += (j - idx);
    idx = j;
  }
  return merges;
};

/* ---------- IP 批量改段 ---------- */
U.cidrInfo = (cidr) => {
  const m = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})\/(\d{1,2})$/.exec(String(cidr || '').trim());
  if (!m) return null;
  const p = m.slice(1, 5).map(Number);
  const prefix = Number(m[5]);
  if (p.some(v => v > 255) || prefix < 0 || prefix > 32) return null;
  const ip = ((p[0] << 24) | (p[1] << 16) | (p[2] << 8) | p[3]) >>> 0;
  const mask = prefix === 0 ? 0 : (~0 << (32 - prefix)) >>> 0;
  return { ip, mask, prefix, base: (ip & mask) >>> 0 };
};
/* 把 ip 从 oldCidr 段改到 newCidr 段（保留主机位）；不在段内返回原值 */
U.renumberIp = (ip, oldCidr, newCidr) => {
  const a = U.cidrInfo(oldCidr), b = U.cidrInfo(newCidr);
  const n = U.ipv4ToInt(ip);
  if (!a || !b || n == null) return ip;
  if (((n & a.mask) >>> 0) !== a.base) return ip; // 不在原网段
  const host = (n & (~a.mask >>> 0)) >>> 0;
  // 新网段主机位不足时保留可用部分
  const newHost = (host & (~b.mask >>> 0)) >>> 0;
  return U.intToIpv4((b.base | newHost) >>> 0);
};

/* ---------- 多选对齐 / 分布 ---------- */
U.alignNodes = (nodes, mode) => {
  if (!nodes || nodes.length < 2) return;
  const xs = nodes.map(n => n.x), ys = nodes.map(n => n.y);
  const [minX] = U.spreadMinMax(xs);
  const maxX = U.spreadMinMax(xs.map((x, i) => x + nodes[i].w))[1];
  const [minY] = U.spreadMinMax(ys);
  const maxY = U.spreadMinMax(ys.map((y, i) => y + nodes[i].h))[1];
  const cx = (minX + maxX) / 2, cy = (minY + maxY) / 2;
  if (mode === 'left') nodes.forEach(n => { n.x = minX; });
  else if (mode === 'right') nodes.forEach(n => { n.x = maxX - n.w; });
  else if (mode === 'hcenter') nodes.forEach(n => { n.x = cx - n.w / 2; });
  else if (mode === 'top') nodes.forEach(n => { n.y = minY; });
  else if (mode === 'bottom') nodes.forEach(n => { n.y = maxY - n.h; });
  else if (mode === 'vcenter') nodes.forEach(n => { n.y = cy - n.h / 2; });
  else if (mode === 'hdist' || mode === 'vdist') {
    const sorted = [...nodes].sort((a, b) => mode === 'hdist' ? a.x - b.x : a.y - b.y);
    const first = sorted[0], last = sorted[sorted.length - 1];
    const dims = sorted.map(n => mode === 'hdist' ? n.w : n.h);
    const firstEdge = mode === 'hdist' ? first.x : first.y;
    const lastEdge = mode === 'hdist' ? last.x + last.w : last.y + last.h;
    const gaps = sorted.length - 1;
    const gap = (lastEdge - firstEdge - dims.reduce((s, w) => s + w, 0)) / gaps;
    let cur = firstEdge;
    for (let i = 0; i < sorted.length; i++) {
      if (mode === 'hdist') sorted[i].x = cur; else sorted[i].y = cur;
      cur += dims[i] + gap;
    }
  }
};

/* ---------- 拓扑设计报告（自包含 HTML） ---------- */
U.buildReportHtml = (nodes, links) => {
  const { rows, subnets } = U.ipPlan(nodes, links);
  const esc = U.escHtml;
  const bwMap = new Map();
  for (const l of links) { const n = U.normalizeBw(l.bw); if (n) bwMap.set(n, (bwMap.get(n) || 0) + 1); }
  const bwRows = [...bwMap.entries()].sort((a, b) => b[0] - a[0])
    .map(([n, c]) => `<tr><td>${esc(U.formatBw(n))}</td><td>${c}</td></tr>`).join('');
  // IP 规划表：设备名列按设备合并（rowspan）
  const ipRows = [];
  let i = 0;
  while (i < rows.length) {
    const name = rows[i].设备;
    let j = i;
    while (j < rows.length && rows[j].设备 === name) j++;
    const span = j - i;
    for (let k = i; k < j; k++) {
      const r = rows[k];
      ipRows.push(`<tr>${k === i ? `<td rowspan="${span}"><b>${esc(name)}</b></td>` : ''}
        <td>${esc(r.类型)}</td><td>${esc(r.接口)}</td><td>${esc(r.IP)}</td>
        <td>${esc(r.对端设备)}</td><td>${esc(r.对端接口)}</td><td>${esc(r.对端IP)}</td><td>${esc(r.带宽)}</td><td>${esc(r.网段)}</td><td>${esc(r.备注)}</td></tr>`);
    }
    i = j;
  }
  // O(N×L) 降为 O(N+L)：byId 索引替代每链路两次 nodes.find，接口计数用邻接表替代每节点全量 filter
  const byId = new Map(nodes.map(n => [n.id, n]));
  const ifCnt = new Map();
  for (const n of nodes) ifCnt.set(n.id, 0);
  for (const l of links) {
    if (ifCnt.has(l.a)) ifCnt.set(l.a, ifCnt.get(l.a) + 1);
    if (ifCnt.has(l.b) && l.b !== l.a) ifCnt.set(l.b, ifCnt.get(l.b) + 1);
  }
  const linkRows = links.map(l => {
    const a = byId.get(l.a), b = byId.get(l.b);
    return `<tr><td>${esc(a ? a.name : '?')}</td><td>${esc(l.aIf || '')}</td><td>${esc(l.aIp || '')}</td>
      <td>${esc(b ? b.name : '?')}</td><td>${esc(l.bIf || '')}</td><td>${esc(l.bIp || '')}</td>
      <td>${esc(l.bw ? U.formatBw(l.bw) : '')}</td><td>${esc(l.note || '')}</td></tr>`;
  }).join('');
  const devRows = nodes.map(n => {
    const t = U.getType(n.type);
    return `<tr><td><b>${esc(n.name)}</b></td><td>${esc(t.label)}</td><td>${esc(U.nodeMgmts(n).join(', '))}</td><td>${ifCnt.get(n.id) || 0}</td><td>${esc(n.note || '')}</td></tr>`;
  }).join('');
  const subRows = subnets.map(s => `<tr><td><b>${esc(s.cidr)}</b></td><td>${s.devices.length}</td><td>${esc(s.devices.join('、'))}</td></tr>`).join('');
  return `<!DOCTYPE html><html lang="zh-CN"><head><meta charset="utf-8"><title>网络拓扑设计报告</title>
<style>
body{font:13px/1.6 system-ui,"Microsoft YaHei",sans-serif;color:#1e293b;margin:32px auto;max-width:980px;padding:0 16px}
h1{font-size:22px;margin:0 0 4px}h2{font-size:16px;margin:28px 0 8px;border-left:4px solid #4f46e5;padding-left:8px}
.meta{color:#64748b;font-size:12px;margin-bottom:20px}
table{border-collapse:collapse;width:100%;margin:6px 0 10px;font-size:12.5px}
th,td{border:1px solid #dbe2ec;padding:5px 8px;text-align:left;vertical-align:top}
th{background:#f1f5f9;font-weight:600}tr:nth-child(even) td{background:#f8fafc}
.stats{display:flex;gap:24px;flex-wrap:wrap;margin:14px 0}
.stat{background:#f1f5f9;border-radius:10px;padding:10px 18px;text-align:center}
.stat b{display:block;font-size:20px;color:#4f46e5}
pre{background:#0f172a;color:#e2e8f0;padding:12px 14px;border-radius:10px;font:12px/1.55 Consolas,monospace;overflow:auto;white-space:pre}
</style></head><body>
<h1>网络拓扑设计报告</h1>
<div class="meta">生成时间：${esc(new Date().toLocaleString('zh-CN'))} · 设备 ${nodes.length} 台 · 连线 ${links.length} 条 · 网段 ${subnets.length} 个</div>
<div class="stats">
  <div class="stat"><b>${nodes.length}</b>设备</div>
  <div class="stat"><b>${links.length}</b>链路</div>
  <div class="stat"><b>${subnets.length}</b>网段</div>
  <div class="stat"><b>${rows.length}</b>接口/IP</div>
</div>
<h2>设备清单</h2>
<table><tr><th>设备名</th><th>类型</th><th>管理地址</th><th>接口数</th><th>备注</th></tr>${devRows}</table>
<h2>IP 规划</h2>
<table><tr><th>设备名</th><th>类型</th><th>接口</th><th>IP</th><th>对端设备</th><th>对端接口</th><th>对端IP</th><th>带宽</th><th>网段</th><th>备注</th></tr>${ipRows}</table>
<h2>子网统计</h2>
<table><tr><th>网段</th><th>设备数</th><th>设备</th></tr>${subRows}</table>
<h2>链路明细</h2>
<table><tr><th>A设备</th><th>A接口</th><th>A IP</th><th>B设备</th><th>B接口</th><th>B IP</th><th>带宽</th><th>备注</th></tr>${linkRows}</table>
${bwRows ? `<h2>带宽汇总</h2><table><tr><th>带宽</th><th>链路数</th></tr>${bwRows}</table>` : ''}
</body></html>`;
};

/* ---------- 最短路径（BFS，无向） ---------- */
U.shortestPath = (nodes, links, fromId, toId) => {
  const adj = new Map();
  for (const n of nodes) adj.set(n.id, []);
  const linkOf = new Map(); // "a|b" -> link
  for (const l of links) {
    // 悬空链路引用（手工编辑的工程数据可能出现）跳过：adj.get(undefined).push 会直接抛错
    if (!adj.has(l.a) || !adj.has(l.b)) continue;
    adj.get(l.a).push(l.b); adj.get(l.b).push(l.a);
    const k1 = l.a + '|' + l.b, k2 = l.b + '|' + l.a;
    if (!linkOf.has(k1)) linkOf.set(k1, l.id);
    if (!linkOf.has(k2)) linkOf.set(k2, l.id);
  }
  if (!adj.has(fromId) || !adj.has(toId)) return null;
  if (fromId === toId) return { nodeIds: [fromId], linkIds: [] };
  const prev = new Map(); // node -> {node, link}
  const seen = new Set([fromId]);
  const q = [fromId];
  for (let h = 0; h < q.length; h++) { // 读指针队列：shift() 头删 O(n)，大图路径计算退化 O(V²)
    const u = q[h];
    if (u === toId) break;
    for (const v of adj.get(u) || []) {
      if (seen.has(v)) continue;
      seen.add(v);
      prev.set(v, { node: u, link: linkOf.get(u + '|' + v) });
      q.push(v);
    }
  }
  if (!prev.has(toId)) return null; // 不可达
  const nodeIds = [];
  const linkIds = [];
  let cur = toId;
  while (cur !== fromId) {
    nodeIds.unshift(cur);
    const p = prev.get(cur);
    linkIds.unshift(p.link);
    cur = p.node;
  }
  nodeIds.unshift(fromId);
  return { nodeIds, linkIds };
};

/* ---------- 最宽路径（Dijkstra 最大瓶颈带宽） ----------
 * 链路聚合：同一对设备间「同名聚合组」（l.agg 非空且相同）的多条链路合并为一条逻辑链路，
 * 容量 = 成员带宽之和；成员被标记故障时不计入容量（全部成员故障则该聚合链路不可用）。
 * 未标记聚合的平行链路仍按独立链路参与计算（旧行为不变）。 */
U.bestPath = (nodes, links, fromId, toId, opts) => {
  opts = opts || {};
  const exclude = opts.exclude || null; // 故障链路 id 集合（Set）
  const edges = [];
  const edgeOf = new Map(); // pair|agg 组 -> {cap, lids}
  for (const l of links) {
    if (exclude && exclude.has(l.id)) continue; // 故障链路（或聚合故障成员）不参与
    const agg = String(l.agg || '').trim();
    const cap = U.normalizeBw(l.bw) || 1; // 未设置带宽视为最低
    if (agg) {
      const pk = l.a < l.b ? l.a + '|' + l.b : l.b + '|' + l.a;
      const ek = pk + '#' + agg;
      let e = edgeOf.get(ek);
      if (!e) { e = { a: l.a, b: l.b, cap: 0, lids: [] }; edgeOf.set(ek, e); }
      e.cap += cap;
      e.lids.push(l.id);
    } else {
      edges.push({ a: l.a, b: l.b, cap, lids: [l.id] });
    }
  }
  for (const e of edgeOf.values()) edges.push(e);
  const adj = new Map();
  for (const n of nodes) adj.set(n.id, []);
  for (const e of edges) {
    adj.get(e.a).push({ to: e.b, cap: e.cap, lids: e.lids });
    adj.get(e.b).push({ to: e.a, cap: e.cap, lids: e.lids });
  }
  if (!adj.has(fromId) || !adj.has(toId)) return null;
  if (fromId === toId) return { nodeIds: [fromId], linkIds: [], bottleneck: Infinity };
  const best = new Map([[fromId, Infinity]]);
  const prev = new Map();
  const done = new Set();
  for (;;) {
    let u = null, ub = -1;
    for (const [id, b] of best) if (!done.has(id) && b > ub) { ub = b; u = id; }
    if (u == null) break;
    done.add(u);
    if (u === toId) break;
    for (const e of adj.get(u) || []) {
      if (done.has(e.to)) continue;
      const nb = Math.min(ub, e.cap);
      if (nb > (best.get(e.to) || 0)) {
        best.set(e.to, nb);
        prev.set(e.to, { node: u, lids: e.lids });
      }
    }
  }
  if (!prev.has(toId)) return null;
  const nodeIds = [];
  const linkIds = [];
  let cur = toId;
  while (cur !== fromId) {
    nodeIds.unshift(cur);
    const p = prev.get(cur);
    linkIds.unshift(...p.lids);
    cur = p.node;
  }
  nodeIds.unshift(fromId);
  return { nodeIds, linkIds, bottleneck: best.get(toId) };
};

/* ---------- 连线交叉计数（直线边，用于评估布局质量） ---------- */
U.countCrossings = (nodes, links) => {
  const byId = new Map(nodes.map(n => [n.id, n]));
  const segs = [];
  for (const l of links) {
    const a = byId.get(l.a), b = byId.get(l.b);
    if (!a || !b) continue;
    segs.push({ x1: a.x + a.w / 2, y1: a.y + a.h / 2, x2: b.x + b.w / 2, y2: b.y + b.h / 2 });
  }
  const cross = (s, x, y, x2, y2) => (x - s.x1) * (y2 - s.y2) - (y - s.y1) * (x2 - s.x2);
  let c = 0;
  for (let i = 0; i < segs.length; i++) {
    for (let j = i + 1; j < segs.length; j++) {
      const p = segs[i], q = segs[j];
      const d1 = cross(q, p.x1, p.y1, p.x2, p.y2);
      const d2 = cross(q, p.x2, p.y2, p.x1, p.y1);
      const d3 = cross(p, q.x1, q.y1, q.x2, q.y2);
      const d4 = cross(p, q.x2, q.y2, q.x1, q.y1);
      if (d1 * d2 < 0 && d3 * d4 < 0) c++;
    }
  }
  return c;
};

/* ================= 单点故障 / 故障影响分析（纯图算法，无向连通性） =================
 *  - 单点设备（割点）：该设备故障后，原本与它连通的设备被拆分成多个区域
 *  - 关键链路（割边 / 无冗余链路）：该链路故障后两端失联；同一对设备间的平行链路
 *    （含链路聚合成员）视为互为冗余，单条成员故障不构成关键链路
 * opts.exclude：已标记故障的链路 id 集合（Set），分析时视为已断开
 */

/* 连通分量：返回节点 id 分组列表（每个节点恰好归属一组） */
U.graphComponents = (nodes, links, opts) => {
  opts = opts || {};
  const exclude = opts.exclude || null;
  const adj = new Map(nodes.map(n => [n.id, []]));
  for (const l of (links || [])) {
    if (exclude && exclude.has(l.id)) continue;
    if (!adj.has(l.a) || !adj.has(l.b) || l.a === l.b) continue;
    adj.get(l.a).push(l.b);
    adj.get(l.b).push(l.a);
  }
  const seen = new Set();
  const comps = [];
  for (const n of nodes) {
    if (seen.has(n.id)) continue;
    const comp = [];
    const q = [n.id];
    seen.add(n.id);
    while (q.length) {
      const u = q.pop();
      comp.push(u);
      for (const v of adj.get(u) || []) {
        if (seen.has(v)) continue;
        seen.add(v);
        q.push(v);
      }
    }
    comps.push(comp);
  }
  return comps;
};

/* 割点 + 割边（Tarjan，迭代 DFS 防大图递归栈溢出；平行链路折叠为一组）
 * 返回 { points: [nodeId…], bridges: [{ linkId, a, b }…] }（顺序按输入确定，不去重排序） */
U.spofAnalysis = (nodes, links, opts) => {
  opts = opts || {};
  const exclude = opts.exclude || null;
  const ids = new Set(nodes.map(n => n.id));
  const pairKey = (a, b) => a < b ? a + '|' + b : b + '|' + a;
  const groups = new Map(); // pairKey -> { a, b, lids[] }：同一对设备的全部有效链路
  for (const l of (links || [])) {
    if (exclude && exclude.has(l.id)) continue;
    if (!ids.has(l.a) || !ids.has(l.b) || l.a === l.b) continue;
    const k = pairKey(l.a, l.b);
    let g = groups.get(k);
    if (!g) { g = { a: l.a, b: l.b, lids: [] }; groups.set(k, g); }
    g.lids.push(l.id);
  }
  const adj = new Map(nodes.map(n => [n.id, []]));
  for (const g of groups.values()) {
    adj.get(g.a).push({ to: g.b, g });
    adj.get(g.b).push({ to: g.a, g });
  }
  const disc = new Map(), low = new Map();
  const isPoint = new Set();
  const bridges = [];
  let timer = 0;
  for (const root of ids) {
    if (disc.has(root)) continue;
    let rootChildren = 0;
    disc.set(root, timer); low.set(root, timer); timer++;
    // 帧结构 [节点, 进入边所属链路组, 邻接下标]：进入边组用于识别来边（其全部平行链路一并跳过）
    const stack = [[root, null, 0]];
    while (stack.length) {
      const fr = stack[stack.length - 1];
      const u = fr[0], via = fr[1];
      const list = adj.get(u) || [];
      if (fr[2] < list.length) {
        const e = list[fr[2]++];
        if (e.g === via) continue; // 来边不算回边（平行链路已折叠，天然整组跳过）
        if (!disc.has(e.to)) {
          if (u === root) rootChildren++;
          disc.set(e.to, timer); low.set(e.to, timer); timer++;
          stack.push([e.to, e.g, 0]);
        } else if (disc.get(e.to) < low.get(u)) {
          low.set(u, disc.get(e.to)); // 回边更新
        }
      } else {
        stack.pop();
        if (!stack.length) continue;
        const parent = stack[stack.length - 1][0];
        if (low.get(u) < low.get(parent)) low.set(parent, low.get(u));
        if (parent !== root && low.get(u) >= disc.get(parent)) isPoint.add(parent);
        if (low.get(u) > disc.get(parent) && via.lids.length === 1) {
          bridges.push({ linkId: via.lids[0], a: via.a, b: via.b });
        }
      }
    }
    if (rootChildren >= 2) isPoint.add(root);
  }
  return { points: [...isPoint], bridges };
};

/* 单设备 / 单链路故障影响分析
 * kind='node'：{ kind, id, isSPOF, groups: [{ nodeIds, size }], isolatedCount, survivorCount }
 *   先取该设备故障前所在的连通区域，删除该设备后区域重新分组：
 *   最大区域视为「存续主网络」，其余为失联区域；最大区域并列时无主网络
 *   可言（survivorCount=0），全部区域计为失联；isSPOF = 存在失联区域
 * kind='link'：{ kind, id, a, b, redundant, reroute, isolated, isolatedCount }
 *   redundant=true：断开后两端仍连通，reroute 为最短绕行路径（{ nodeIds, linkIds }，无则 null）
 *   redundant=false：两端失联，isolated 为两侧中较少的一侧（受影响设备） */
U.failureImpact = (nodes, links, kind, id, opts) => {
  opts = opts || {};
  const exclude = opts.exclude || null;
  const ids = new Set(nodes.map(n => n.id));
  const keep = (l) => !!l && ids.has(l.a) && ids.has(l.b) && l.a !== l.b && !(exclude && exclude.has(l.id));

  /* nodeIds 子图的连通分量（忽略 dropLinkId 这条链路） */
  const compsOf = (nodeIds, dropLinkId) => {
    const set = new Set(nodeIds);
    const adj = new Map(nodeIds.map(x => [x, []]));
    for (const l of (links || [])) {
      if (l.id === dropLinkId || !keep(l) || !set.has(l.a) || !set.has(l.b)) continue;
      adj.get(l.a).push(l.b);
      adj.get(l.b).push(l.a);
    }
    const seen = new Set();
    const comps = [];
    for (const s of nodeIds) {
      if (seen.has(s)) continue;
      const comp = [];
      const q = [s];
      seen.add(s);
      while (q.length) {
        const u = q.pop();
        comp.push(u);
        for (const v of adj.get(u) || []) {
          if (!seen.has(v)) { seen.add(v); q.push(v); }
        }
      }
      comps.push(comp);
    }
    return comps;
  };

  if (kind === 'node') {
    if (!ids.has(id)) return { kind, id, isSPOF: false, groups: [], isolatedCount: 0, survivorCount: 0 };
    const comp = compsOf(nodes.map(n => n.id)).find(c => c.includes(id)) || [id];
    const rest = comp.filter(x => x !== id);
    if (!rest.length) return { kind, id, isSPOF: false, groups: [], isolatedCount: 0, survivorCount: 0 };
    const comps = compsOf(rest).slice().sort((x, y) => y.length - x.length);
    // 最大区域视为「存续主网络」，其余为失联区域；最大区域并列时无主网络可言，全部计为失联
    const tie = comps.length > 1 && comps[0].length === comps[1].length;
    const groups = (tie ? comps : comps.slice(1)).map(c => ({ nodeIds: c, size: c.length }));
    return {
      kind, id,
      isSPOF: groups.length > 0,
      groups,
      isolatedCount: groups.reduce((s, g) => s + g.size, 0),
      survivorCount: tie ? 0 : comps[0].length
    };
  }

  const l = (links || []).find(x => x.id === id);
  if (!l || !ids.has(l.a) || !ids.has(l.b)) {
    return { kind, id, a: '', b: '', redundant: null, reroute: null, isolated: [], isolatedCount: 0 };
  }
  const comps = compsOf(nodes.map(n => n.id), l.id);
  const ca = comps.find(c => c.includes(l.a));
  const cb = comps.find(c => c.includes(l.b));
  if (ca && cb && ca !== cb) {
    const isolated = ca.length <= cb.length ? ca : cb;
    return { kind, id, a: l.a, b: l.b, redundant: false, reroute: null, isolated, isolatedCount: isolated.length };
  }
  // 两端仍连通：存在冗余路径，给出最短绕行（排除该链路与故障链路）
  const reroute = U.shortestPath(nodes, (links || []).filter(x => keep(x) && x.id !== l.id), l.a, l.b);
  return { kind, id, a: l.a, b: l.b, redundant: true, reroute, isolated: [], isolatedCount: 0 };
};

/* ---------- 节点默认尺寸 ---------- */
U.NODE_W = 160;
U.NODE_H = 56;

/* 节点全部管理地址（主地址 n.mgmt + 附加 n.mgmts，去重保序） */
U.nodeMgmts = (n) => {
  const arr = [];
  const push = (v) => {
    const s = String(v == null ? '' : v).trim();
    if (s && !arr.includes(s)) arr.push(s);
  };
  if (n) { push(n.mgmt); for (const m of (Array.isArray(n.mgmts) ? n.mgmts : [])) push(m); }
  return arr;
};
/* 把文本（逗号/分号/换行分隔）拆成管理地址列表 */
U.splitMgmts = (v) => String(v == null ? '' : v).split(/[,，;；\n\r]+/).map(s => s.trim()).filter(Boolean);
/* 设置设备管理地址列表：第一个为主地址 n.mgmt，其余放入 n.mgmts */
U.setNodeMgmts = (n, arr) => {
  const list = (Array.isArray(arr) ? arr : []).map(s => String(s == null ? '' : s).trim()).filter(Boolean);
  const uniq = [];
  for (const s of list) if (!uniq.includes(s)) uniq.push(s);
  n.mgmt = uniq[0] || '';
  n.mgmts = uniq.slice(1);
  return uniq;
};

/* 节点高度：无管理地址 56；每多一个管理口加高 16px（最多 3 行显示） */
U.nodeHeightFor = (n) => {
  const c = U.nodeMgmts(n).length;
  return c ? U.NODE_H + Math.min(c, 3) * 16 : U.NODE_H;
};

/* 节点内容缩放系数：手动缩放（sized）后，框内图标/文字同步放大。
 * 取宽、高两个方向缩放比的较小者（而非面积比）：内容需求随 k 线性增长，
 * 框在两个方向的实际增长分别为 w/w0、h/h0，k ≤ 两者才能保证手动放大
 * 绝不比自适应布局引入更多截断/溢出；钳制 [0.5, 4] 防极端框寸失真。
 * 非 sized 恒为 1（默认外观不变）。画布渲染与 PNG/SVG/PDF/VSDX 导出共用本口径 */
U.nodeContentScale = (n) => {
  if (!n || n.sized !== true) return 1;
  const w0 = U.nodeWidthForName(n.name), h0 = U.nodeHeightFor(n);
  const w = Number(n.w) > 0 ? Number(n.w) : w0;
  const h = Number(n.h) > 0 ? Number(n.h) : h0;
  if (w0 <= 0 || h0 <= 0) return 1;
  return U.clamp(Math.min(w / w0, h / h0), 0.5, 4);
};

/* 文本宽度估算（CJK ≈ 字号，ASCII ≈ 0.56×字号）。
 * 逐字符码点范围比较而非正则：update 每帧每链路标注都要调，正则对象分配是纯浪费 */
U.measureText = (text, size) => {
  let w = 0;
  const s = String(text == null ? '' : text);
  for (let i = 0; i < s.length; i++) {
    const c = s.codePointAt(i);
    if (c > 0xffff) i++; // 代理对按一个码点计（与原 for...of 语义一致）
    w += ((c >= 0x4e00 && c <= 0x9fff) || (c >= 0xff00 && c <= 0xffef)) ? size : size * 0.56;
  }
  return w;
};

/* 按设备名称自适应节点宽度（图标区 60px + 边距，含截断余量） */
U.nodeWidthForName = (name) => {
  const w = 60 + U.measureText(name, 13.5) + 22;
  return Math.round(U.clamp(w, U.NODE_W, 320));
};

/* Web 地址规范化：无协议自动补 http://；非 http(s) 协议（javascript:/file: 等）返回 null */
U.normalizeWebUrl = (v) => {
  const s = String(v == null ? '' : v).trim();
  if (!s) return null;
  if (/^https?:\/\//i.test(s)) return s;
  // scheme:// 但非 http(s)（file://、ftp:// 等）拒绝
  if (/^[a-zA-Z][a-zA-Z0-9+.-]*:\/\//.test(s)) return null;
  // 无 // 形式的危险协议（javascript:/data:/vbscript: 等）拒绝
  if (/^(?:javascript|data|file|vbscript|about):/i.test(s)) return null;
  // 其余视为 主机[:端口][/路径]（如 example.com:8080、10.0.0.1:8080），补 http://
  return 'http://' + s;
};

/* 子网自定义名称安全化：仅保留 CIDR 键 + 字符串值，防 __proto__ 键经原型链混淆子网名（渲染为文本，防混淆） */
U.sanitizeSubnetNames = (o) => {
  const out = {};
  if (!o || typeof o !== 'object' || Array.isArray(o)) return out;
  for (const [k, v] of Object.entries(o)) {
    if (!/^\d{1,3}(?:\.\d{1,3}){3}\/\d{1,2}$/.test(k)) continue;
    if (typeof v !== 'string' || v.length > 64) continue;
    out[k] = v;
  }
  return out;
};

/* ---------- 结构克隆（撤销栈用） ---------- */
U.clone = (o) => {
  if (typeof structuredClone === 'function') return structuredClone(o);
  return JSON.parse(JSON.stringify(o));
};

global.TopoUtil = U;
})(typeof globalThis !== 'undefined' ? globalThis : this);
