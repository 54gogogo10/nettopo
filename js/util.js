// @ts-check
/* ============================================================
 * NetTopo util.js —— 通用工具核心（基础工具 / 带宽 / 节点几何）
 * 分域实现见 util-*.js（阶段 2 拆分，按 index.html 顺序扩展同一 TopoUtil）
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
