// @ts-check
/* ============================================================
 * NetTopo util-proto.js —— 三层邻居协议解析、指纹键
 * 阶段 2 从 util.js 拆出：与 util.js 共享同一 TopoUtil 命名空间，
 * 由 index.html 按顺序加载（Node 侧由调用方按同一顺序 require）。
 * ============================================================ */
(function (global) {
'use strict';

const U = global.TopoUtil;
if (!U) throw new Error('util-proto.js 必须在 util.js 之后加载');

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


})(typeof globalThis !== 'undefined' ? globalThis : this);
