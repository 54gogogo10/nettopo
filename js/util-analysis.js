// @ts-check
/* ============================================================
 * NetTopo util-analysis.js —— 报表 HTML、路径分析、单点故障与故障影响
 * 阶段 2 从 util.js 拆出：与 util.js 共享同一 TopoUtil 命名空间，
 * 由 index.html 按顺序加载（Node 侧由调用方按同一顺序 require）。
 * ============================================================ */
(function (global) {
'use strict';

const U = global.TopoUtil;
if (!U) throw new Error('util-analysis.js 必须在 util.js 之后加载');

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


})(typeof globalThis !== 'undefined' ? globalThis : this);
