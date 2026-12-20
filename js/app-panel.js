// @ts-check
/* ============================================================
 * NetTopo app-panel.js —— 侧栏面板、统计与图例
 * 阶段 1 从 app.js 抽出；依赖 app-core.js 的共享状态与晚绑定桥。
 * ============================================================ */
(function () {
'use strict';
const { U, $, $$, T, state } = TopoApp.core;
// 仍留在 app.js 的公共函数：晚绑定，调用时再解析（见 app-core.js 的 late 代理）
const { syncLinkMonOverlay, linkTasks, scheduleAlertTopology, monitorBadgeHtml,
        linkBadgeHtml, select, openCtx, editNode, editLink } = TopoApp.late;

function refreshAll() {
  updateStats();
  refreshPanel();
  updateLegend();
  // 拓扑重建（setData）会重建连线元素，这里按监测结论重新上色（状态未变时渲染层内部跳过重绘）
  syncLinkMonOverlay();
  const populated = TopoApp.core.hasPageContent();
  $('#empty').classList.toggle('hidden', state.blank || populated);
  $('#zoomCtl').classList.toggle('hidden', !populated);
}

function updateStats() {
  $('#statGraph').innerHTML = `${U.escHtml(T('设备'))} <b>${state.nodes.length}</b> · ${U.escHtml(T('连线'))} <b>${state.links.length}</b>`;
  $('#cntNodes').textContent = state.nodes.length;
  $('#cntLinks').textContent = state.links.length;
}

/* 侧栏列表内容签名：点选/拖拽结束等高频 refreshPanel 调用里，签名没变说明列表内容相同
 * （含监控/链路徽标状态），此时只同步选中态 class、不重建 DOM——数千设备时点一下画布
 * 不再触发整个侧栏重排。签名是 O(节点/链路) 的字符串拼接，远轻于重建列表。 */
let _panelSig = '';
/** 类型外观签名：类型管理改色/换图/改标签后侧栏色点与名称也要刷新（只含长度与颜色，不搬运图片本体） */
function typeSigOf() {
  const ov = U.typeOverrides || {};
  const parts = Object.keys(ov).sort().map(k => k + ':' + (ov[k] && ov[k].c1 || '') + ':' + (ov[k] && ov[k].c2 || '') + ':' + ((ov[k] && ov[k].img || '').length));
  const ct = (U.customTypes || []).map(t => t && (t.key + ':' + (t.label || '') + ':' + (t.c1 || '') + ':' + (t.c2 || '')));
  return parts.join(',') + '|' + ct.join(',');
}
function panelSigOf(q) {
  const tp = 'T\x01' + typeSigOf() + '\x02';
  const mon = Object.keys(state.monitorStatus).map(k => k + '\x03' + (state.monitorStatus[k] && state.monitorStatus[k].state || '')).join('\x04');
  // 链路徽标依赖 state.linkStatus：状态翻转必须进签名，否则 refreshPanel 提前返回、角标长期停在旧状态
  const linkStateOf = (id) => { const s = state.linkStatus && state.linkStatus[id]; return s ? (s.state || '') : ''; };
  const lnk = linkTasks().filter(t => t.enabled).map(t => t.id + ':' + linkStateOf(t.id)).join(',');
  if (state.tab === 'nodes') {
    return tp + 'N\x01' + q + '\x02' + state.nodes.map(n => n.id + '\x03' + n.name + '\x03' + (n.note || '') + '\x03' + (n.type || '')).join('\x04') + '\x05' + mon + '\x06' + lnk;
  }
  return tp + 'L\x01' + q + '\x02' + state.links.map(l => l.id + '\x03' + (l.aIf || '') + '\x03' + (l.bIf || '') + '\x03' + (l.aIp || '') + '\x03' + (l.bIp || '') + '\x03' + (l.bw || '')).join('\x04') + '\x05' + mon + '\x06' + lnk;
}
function refreshPanel() {
  scheduleAlertTopology();   // 拓扑/监控配置变化后重推邻接表（防抖 + 去重，供主进程归并上游失联告警）
  const wrap = $('#listWrap');
  const q = state.search.trim().toLowerCase();
  const sig = panelSigOf(q);
  if (sig === _panelSig) {
    // 内容未变：只同步选中态（select/拖拽结束路径），不重建列表 DOM
    const selKey = (state.sel.kind === 'node' || state.sel.kind === 'link') ? state.sel.kind + ':' + state.sel.id : '';
    $$('.pitem', wrap).forEach(it => {
      it.classList.toggle('sel', !!selKey && it.getAttribute('data-kind') + ':' + it.getAttribute('data-id') === selKey);
    });
    return;
  }
  _panelSig = sig;
  if (state.tab === 'nodes') {
    // 度数索引一次建好：逐节点对全量链路 filter 是 O(节点×链路)，数千节点大图上一次刷新即数千万次比较
    const linkCnt = new Map();
    for (const l of state.links) {
      linkCnt.set(l.a, (linkCnt.get(l.a) || 0) + 1);
      linkCnt.set(l.b, (linkCnt.get(l.b) || 0) + 1);
    }
    const list = state.nodes
      .filter(n => !q || String(n.name || '').toLowerCase().includes(q) || String(n.note || '').toLowerCase().includes(q))
      .sort((a, b) => String(a.name || '').localeCompare(String(b.name || ''), 'zh'));
    if (!list.length) {
      wrap.innerHTML = `<div class="list-empty">${state.nodes.length ? '无匹配设备' : '暂无设备，可新建空白画布或添加设备'}</div>`;
      return;
    }
    wrap.innerHTML = list.map(n => {
      const t = U.getType(n.type);
      const cnt = linkCnt.get(n.id) || 0;
      return `<div class="pitem ${state.sel.kind === 'node' && state.sel.id === n.id ? 'sel' : ''}" data-kind="node" data-id="${n.id}">
        <span class="dot" style="background:${t.c1}"></span>
        <span class="nm">${U.escHtml(n.name)}<span class="sub">${U.escHtml(t.label)}${n.note ? ' · ' + U.escHtml(n.note) : ''}</span></span>
        ${monitorBadgeHtml(n.id)}
        ${linkBadgeHtml(n.id)}
        <span class="cnt2">${cnt} 线</span>
      </div>`;
    }).join('');
  } else {
    // 端点索引一次建好：逐链路两次 find 是 O(链路×节点)
    const nodeById = new Map(state.nodes.map(n => [n.id, n]));
    const list = state.links
      .map(l => {
        const a = nodeById.get(l.a), b = nodeById.get(l.b);
        return { l, a, b };
      })
      .filter(({ l, a, b }) => {
        if (!q) return true;
        return [a && a.name, b && b.name, l.aIf, l.bIf, l.aIp, l.bIp].some(v => v && v.toLowerCase().includes(q));
      });
    if (!list.length) {
      wrap.innerHTML = `<div class="list-empty">${state.links.length ? '无匹配连线' : '暂无连线'}</div>`;
      return;
    }
    wrap.innerHTML = list.map(({ l, a, b }) => `
      <div class="pitem ${state.sel.kind === 'link' && state.sel.id === l.id ? 'sel' : ''}" data-kind="link" data-id="${l.id}">
        <span class="dot" style="background:#64748b"></span>
        <span class="nm">${U.escHtml(a ? a.name : '?')} ⇄ ${U.escHtml(b ? b.name : '?')}
          <span class="sub">${U.escHtml(l.aIf || '')} ${U.escHtml(l.aIp || '')} ⇄ ${U.escHtml(l.bIf || '')} ${U.escHtml(l.bIp || '')}</span>
        </span>
        ${l.bw ? `<span class="ifc">${U.escHtml(U.formatBw(l.bw))}</span>` : ''}
      </div>`).join('');
  }
  $$('.pitem', wrap).forEach(it => {
    it.addEventListener('click', () => {
      const kind = it.getAttribute('data-kind'), id = it.getAttribute('data-id');
      select(kind, id, { center: true });
    });
    // 右键：在面板项上直接打开与画布一致的编辑菜单（设备/连线）
    it.addEventListener('contextmenu', (e) => {
      e.preventDefault();
      e.stopPropagation();
      const kind = it.getAttribute('data-kind'), id = it.getAttribute('data-id');
      select(kind, id);
      openCtx(e, kind, id);
    });
    // 双击：直接编辑设备 / 连线
    it.addEventListener('dblclick', () => {
      const kind = it.getAttribute('data-kind'), id = it.getAttribute('data-id');
      if (kind === 'node') editNode(id);
      else if (kind === 'link') editLink(id);
    });
  });
}

function updateLegend() {
  const typeHtml = U.typeList().map(t => {
    const c = U.getType(t.key);
    return `<span class="lg" title="${U.escHtml(t.label)}"><i style="background:${c.c1}"></i>${U.escHtml(t.label)}</span>`;
  }).join('');
  // 带宽图例：颜色标识带宽大小（图上不显示带宽文字）
  const bwSet = new Map();
  for (const l of state.links) { const n = U.normalizeBw(l.bw); if (n && !bwSet.has(n)) bwSet.set(n, U.bwColor(n)); }
  const bwHtml = bwSet.size ? [...bwSet.entries()].sort((a, b) => b[0] - a[0])
    .map(([n, c]) => `<span class="lg bw" title="带宽 ${U.formatBw(n)}"><i style="background:${c}"></i>${U.formatBw(n)}</span>`).join('') : '';
  // 故障图例
  const faults = TopoApp.core.pageDownLinks().length;
  const faultHtml = faults
    ? `<span class="lg fault" title="已标记故障的链路（模拟断链）"><i></i>故障 ${faults}</span>` : '';
  // 推断链路图例：SNMP 转发表推断出来的链路（虚线），与实测 LLDP/CDP 链路区分
  const infCount = state.links.filter(l => l && l.inferred).length;
  const inferredHtml = infCount
    ? `<span class="lg" title="由 SNMP 网桥转发表推断出来的链路（非实测 LLDP/CDP），画布上以虚线显示"><i style="border-top:2px dashed var(--link-c);height:0"></i>推断 ${infCount}</span>` : '';
  // 子网分组图例（显示子网分组时展示配色）
  let subnetHtml = '';
  if (state.showSubnets) {
    const groups = U.subnetGroups(state.nodes, state.links, state.subnetNames);
    subnetHtml = groups.map(g =>
      `<span class="lg subnet" title="${U.escHtml(g.cidr)}"><i style="border-color:${g.color};color:${g.color}"></i>${U.escHtml(g.name)}</span>`
    ).join('');
  }
  // 规划态图例：标记为「规划中」的设备/链路（琥珀色虚线）
  const planCount = state.nodes.filter(n => n && n.plan).length + state.links.filter(l => l && l.plan).length;
  const planHtml = planCount
    ? '<span class="lg" title="标记为规划中（尚未实施 / 待核对），画布以琥珀色虚线显示"><i style="border-top:2px dashed #f59e0b;height:0"></i>规划 ' + planCount + '</span>' : '';
  const parts = [typeHtml, bwHtml, faultHtml, inferredHtml, planHtml, subnetHtml].filter(Boolean);
  $('#legend').innerHTML = parts.map((p, i) => i ? '<span class="lg-sep"></span>' + p : p).join('');
}

TopoApp.features.panel = { refreshAll, updateStats, panelSigOf, refreshPanel, updateLegend };
// 同时登记到晚绑定公共表：供其他已抽出模块（app-history / app-selection）调用
Object.assign(TopoApp.fns, { refreshAll, updateStats, panelSigOf, refreshPanel, updateLegend });
})();
