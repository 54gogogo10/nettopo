// @ts-check
/* ============================================================
 * NetTopo app-alerting-link-ui.js —— 链路监测对话框与监测面板
 * 阶段 2 从 app.js 抽出；依赖 app-core.js 的共享状态与晚绑定桥。
 * ============================================================ */
(function () {
'use strict';
const { U, $, state } = TopoApp.core;
// 仍留在 app.js 的公共函数：晚绑定，调用时再解析（见 app-core.js 的 late 代理）
const { monitorKey, normalizeMonitorHosts, monitorBridge, confirmBox, trustedFpOf, toast } = TopoApp.late;

const { linkBridge, linkTasks, linkTaskOf, linkStatusOf, stripLinkTask, nextLinkTaskId,
  linkOverlayOn, syncLinkStatus, reconcileLinkMon, commitLinkTasks, removeLinkTask,
  addLinkTasksForAllLinks, linkSegsHtml, linkStateText, LINK_STATE_CN, LINK_MODE_CN,
  linkViewRefreshers, LP } = TopoApp.features.alertLinkCore;

/** 新建端到端路径监测：选起点/终点 + 探测方式（本机逐跳 / 从源设备侧） */
function openLinkPathDialog() {
  if (!LP) { toast('链路监测逻辑未加载'); return; }
  if (state.nodes.length < 2) { toast('至少需要两台设备才能建立端到端路径监测'); return; }
  const nodeOpts = (selId) => state.nodes.map(n => '<option value="' + U.escHtml(n.id) + '"' + (n.id === selId ? ' selected' : '') + '>' + U.escHtml(n.name) + '</option>').join('');
  const optsFrom = nodeOpts(state.nodes[0].id);
  const optsTo = nodeOpts((state.nodes[1] || state.nodes[0]).id);   // 终点默认第二台：默认两端同一台会让「建立监测」直接被拒
  const byId = new Map(state.nodes.map(n => [n.id, n]));
  const rootNode = $('#modalRoot');
  const ov = document.createElement('div');
  ov.className = 'overlay';
  ov.innerHTML = `
    <div class="modal ws-dialog" role="dialog" style="width:560px">
      <h3>新建端到端路径监测</h3>
      <div class="m-sub">沿拓扑自动选路（最宽路径），逐段探测并定位断点。<b>本机</b>模式从本机逐跳探测目标接口 IP（零配置，要求本机能到达这些地址）；<b>设备侧</b>模式从每段起点设备执行 ping（设备视角最准，需该设备有可用凭据）。</div>
      <div class="frow"><div class="frow-inline">
        <div class="frow"><label>起点设备</label><select id="lkFrom">${optsFrom}</select></div>
        <div class="frow"><label>终点设备</label><select id="lkTo">${optsTo}</select></div>
      </div></div>
      <div class="frow"><div class="frow-inline">
        <div class="frow"><label>探测方式</label><select id="lkMode">
          <option value="local">本机逐跳探测</option>
          <option value="device">从段起点设备探测</option>
        </select></div>
        <div class="frow"><label>协议</label><select id="lkProto"><option value="icmp">ICMP（ping）</option><option value="tcp">TCP 端口</option></select></div>
        <div class="frow" id="lkPortRow" hidden><label>TCP 端口</label><input id="lkPort" type="number" min="1" max="65535" value="80"/></div>
      </div></div>
      <div class="frow"><div class="frow-inline">
        <div class="frow"><label>探测间隔（秒）</label><input id="lkInterval" type="number" min="10" max="3600" value="60"/></div>
        <div class="frow"><label>连续失败判中断</label><input id="lkFail" type="number" min="1" max="5" value="2"/></div>
        <div class="frow"><label>超时（毫秒）</label><input id="lkTimeout" type="number" min="500" max="30000" step="500" value="3000"/></div>
      </div></div>
      <div class="frow" id="lkDevRow" hidden><label>设备厂家（设备侧模式的 ping 语法）</label><select id="lkVendor">
        <option value="generic">通用 / Linux（ping -c N -W S）</option>
        <option value="huawei">华为（ping -c N，经典 VRP / 云路由通用）</option>
        <option value="h3c">H3C Comware（ping -c N）</option>
        <option value="cisco">思科 IOS（ping ip repeat N timeout S）</option>
        <option value="ruijie">锐捷（ping -c N）</option>
        <option value="juniper">Juniper Junos（ping ip count N rapid）</option>
        <option value="fortinet">飞塔 FortiGate（execute ping）</option>
      </select></div>
      <div class="frow" id="lkCredRow" hidden><label>探测凭据</label>
        <select id="lkCred">
          <option value="monitor">跟随各段起点设备的「设备监控」凭据</option>
          <option value="cred">统一凭据库条目</option>
        </select>
        <select id="lkCredId" hidden title="统一凭据库条目"></select>
      </div>
      <div class="frow"><label class="ck-field"><input id="lkBaseline" type="checkbox" checked/><span>首轮探测只建立基线（不报警），此后仅状态翻转时告警——避免「本机天生到不了该地址」刷屏</span></label></div>
      <div class="m-actions">
        <button type="button" class="tb" data-act="cancel">取消</button>
        <button type="button" class="tb primary" data-act="ok">建立监测</button>
      </div>
    </div>`;
  rootNode.appendChild(ov);
  ov.tabIndex = -1; ov.focus();
  const close = () => ov.remove();
  ov.addEventListener('pointerdown', (e) => { if (e.target === ov) close(); });
  ov.addEventListener('keydown', (e) => { if (e.key === 'Escape') { e.stopPropagation(); close(); } });
  const syncRows = () => {
    const dev = ov.querySelector('#lkMode').value === 'device';
    ov.querySelector('#lkDevRow').hidden = !dev;
    ov.querySelector('#lkCredRow').hidden = !dev;
    ov.querySelector('#lkPortRow').hidden = ov.querySelector('#lkProto').value !== 'tcp';
    const byCred = ov.querySelector('#lkCred').value === 'cred';
    ov.querySelector('#lkCredId').hidden = !dev || !byCred;
    if (dev && byCred) loadCredOptions();
  };
  ov.querySelector('#lkMode').onchange = syncRows;
  ov.querySelector('#lkProto').onchange = syncRows;
  ov.querySelector('#lkCred').onchange = syncRows;
  /** 统一凭据库条目按需拉取（只回 id 与展示名，不含口令） */
  const loadCredOptions = async () => {
    const sel = ov.querySelector('#lkCredId');
    if (sel.dataset.loaded === '1') return;
    sel.dataset.loaded = '1';
    try {
      const r = await window.topoCred.list();
      const items = (r && r.ok && Array.isArray(r.items)) ? r.items : [];
      sel.innerHTML = items.length
        ? items.map(c => '<option value="' + U.escHtml(c.id) + '">' + U.escHtml(c.name || c.username || c.id) + '</option>').join('')
        : '<option value="">（凭据库为空）</option>';
    } catch (e) { sel.innerHTML = '<option value="">（读取失败）</option>'; }
  };
  syncRows();
  ov.querySelector('[data-act=cancel]').onclick = close;
  ov.querySelector('[data-act=ok]').onclick = () => {
    const from = ov.querySelector('#lkFrom').value, to = ov.querySelector('#lkTo').value;
    if (from === to) { toast('起点与终点不能相同'); return; }
    const id = nextLinkTaskId('p');
    // 渲染层传 U.bestPath：选路语义（聚合组求和、最宽路径）与「路径分析」完全一致
    const r = LP.buildPathTask({ nodes: state.nodes, links: state.links }, from, to, {
      id: id, bestPath: U.bestPath,
      mode: ov.querySelector('#lkMode').value,
      protocol: ov.querySelector('#lkProto').value,
      port: parseInt(ov.querySelector('#lkPort').value, 10) || 80,
      intervalSec: parseInt(ov.querySelector('#lkInterval').value, 10) || 60,
      timeoutMs: parseInt(ov.querySelector('#lkTimeout').value, 10) || 3000,
      failThreshold: parseInt(ov.querySelector('#lkFail').value, 10) || 2,
      vendor: ov.querySelector('#lkVendor').value,
      baselineFirst: ov.querySelector('#lkBaseline').checked,
      fromExtra: (deviceId) => {
        const n = byId.get(deviceId);
        const row = normalizeMonitorHosts(state.monitorCfg[deviceId])[0];
        return {
          deviceId: deviceId, name: String((n && n.name) || ''),
          host: (row && row.host) || U.nodeMgmts(n)[0] || '',
          port: row ? row.port : '', protocol: row ? row.protocol : '',
          expectFp: trustedFpOf((row && row.host) || U.nodeMgmts(n)[0] || '', row && row.port)
        };
      }
    });
    if (!r.ok) { toast(r.error); return; }
    const t = stripLinkTask(r.task);
    t.credMode = ov.querySelector('#lkCred') && ov.querySelector('#lkCred').value === 'cred' ? 'cred' : 'monitor';
    if (t.mode === 'device' && t.credMode === 'cred') {
      const cid = String(ov.querySelector('#lkCredId').value || '');
      if (!cid) { toast('请先选择统一凭据库条目（或在「监控 ▾ 服务与凭据 ▸ 凭据库…」中新增）'); return; }
      t.credId = cid;
    }
    linkTasks().push(t);
    close();
    commitLinkTasks('已建立' + t.name + '（' + (t.mode === 'device' ? '设备侧' : '本机') + '探测）'
      + (r.skipped && r.skipped.length ? '；' + r.skipped.length + ' 段跳过' : ''));
  };
}
/** 编辑任务：间隔 / 阈值 / 探测方式 / 启停（不改段结构——段由拓扑决定，拓扑变了请重建） */
function openLinkTaskEdit(key) {
  const t = linkTaskOf(key);
  if (!t) { toast('任务不存在'); return; }
  const rootNode = $('#modalRoot');
  const ov = document.createElement('div');
  ov.className = 'overlay';
  ov.innerHTML = `
    <div class="modal ws-dialog" role="dialog" style="width:520px">
      <h3>链路监测设置</h3>
      <div class="m-sub">${U.escHtml(t.name)}<br/>共 ${t.segments.length} 段：${U.escHtml(t.segments.map(s => s.from.name + ' → ' + s.target).join('；'))}</div>
      <div class="frow"><label>任务名称</label><input id="leName" type="text" maxlength="120" value="${U.escHtml(t.name)}"/></div>
      <div class="frow"><div class="frow-inline">
        <div class="frow"><label>探测方式</label><select id="leMode">
          <option value="local"${t.mode !== 'device' ? ' selected' : ''}>本机逐跳探测</option>
          <option value="device"${t.mode === 'device' ? ' selected' : ''}>从段起点设备探测</option>
        </select></div>
        <div class="frow"><label>协议</label><select id="leProto">
          <option value="icmp"${t.protocol !== 'tcp' ? ' selected' : ''}>ICMP（ping）</option>
          <option value="tcp"${t.protocol === 'tcp' ? ' selected' : ''}>TCP 端口</option>
        </select></div>
        <div class="frow"><label>TCP 端口</label><input id="lePort" type="number" min="1" max="65535" value="${U.escHtml(t.port)}"/></div>
      </div></div>
      <div class="frow"><div class="frow-inline">
        <div class="frow"><label>探测间隔（秒）</label><input id="leInterval" type="number" min="10" max="3600" value="${U.escHtml(t.intervalSec)}"/></div>
        <div class="frow"><label>连续失败判中断</label><input id="leFail" type="number" min="1" max="5" value="${U.escHtml(t.failThreshold)}"/></div>
        <div class="frow"><label>连续成功判恢复</label><input id="leOk" type="number" min="1" max="5" value="${U.escHtml(t.okThreshold)}"/></div>
      </div></div>
      <div class="frow"><div class="frow-inline">
        <div class="frow"><label>厂家（设备侧 ping 语法）</label><select id="leVendor">
          <option value="generic"${t.vendor === 'generic' ? ' selected' : ''}>通用 / Linux</option>
          <option value="huawei"${t.vendor === 'huawei' ? ' selected' : ''}>华为 VRP</option>
          <option value="h3c"${t.vendor === 'h3c' ? ' selected' : ''}>H3C Comware</option>
          <option value="cisco"${t.vendor === 'cisco' ? ' selected' : ''}>思科 IOS</option>
          <option value="ruijie"${t.vendor === 'ruijie' ? ' selected' : ''}>锐捷</option>
          <option value="juniper"${t.vendor === 'juniper' ? ' selected' : ''}>Juniper Junos</option>
          <option value="fortinet"${t.vendor === 'fortinet' ? ' selected' : ''}>飞塔 FortiGate</option>
        </select></div>
        <div class="frow"><label>凭据来源</label><select id="leCred">
          <option value="monitor"${t.credMode !== 'cred' ? ' selected' : ''}>跟随设备监控配置</option>
          <option value="cred"${t.credMode === 'cred' ? ' selected' : ''}>统一凭据库</option>
        </select></div>
      </div></div>
      <div class="frow"><label class="ck-field"><input id="leBaseline" type="checkbox"${t.baselineFirst !== false ? ' checked' : ''}/><span>首轮探测只建立基线（不报警）</span></label></div>
      <div class="frow"><label class="ck-field"><input id="leEnabled" type="checkbox"${t.enabled !== false ? ' checked' : ''}/><span>启用该监测任务</span></label></div>
      <div class="m-actions">
        <button type="button" class="tb" data-act="del">删除</button>
        <button type="button" class="tb" data-act="cancel">取消</button>
        <button type="button" class="tb primary" data-act="save">保存</button>
      </div>
    </div>`;
  rootNode.appendChild(ov);
  ov.tabIndex = -1; ov.focus();
  const close = () => ov.remove();
  ov.addEventListener('pointerdown', (e) => { if (e.target === ov) close(); });
  ov.addEventListener('keydown', (e) => { if (e.key === 'Escape') { e.stopPropagation(); close(); } });
  ov.querySelector('[data-act=cancel]').onclick = close;
  ov.querySelector('[data-act=del]').onclick = () => { close(); removeLinkTask(key); };
  ov.querySelector('[data-act=save]').onclick = () => {
    t.name = ov.querySelector('#leName').value.trim().slice(0, 120) || t.name;
    t.mode = ov.querySelector('#leMode').value === 'device' ? 'device' : 'local';
    t.protocol = ov.querySelector('#leProto').value === 'tcp' ? 'tcp' : 'icmp';
    t.port = parseInt(ov.querySelector('#lePort').value, 10) || 80;
    t.intervalSec = Math.max(10, Math.min(3600, parseInt(ov.querySelector('#leInterval').value, 10) || 60));
    t.timeoutMs = t.timeoutMs || 3000;
    t.failThreshold = Math.max(1, Math.min(5, parseInt(ov.querySelector('#leFail').value, 10) || 2));
    t.okThreshold = Math.max(1, Math.min(5, parseInt(ov.querySelector('#leOk').value, 10) || 1));
    t.vendor = ov.querySelector('#leVendor').value;
    t.credMode = ov.querySelector('#leCred').value === 'cred' ? 'cred' : 'monitor';
    t.baselineFirst = ov.querySelector('#leBaseline').checked;
    t.enabled = ov.querySelector('#leEnabled').checked;
    close();
    commitLinkTasks('已保存链路监测设置');
  };
}

/** 链路连通性监测面板：任务列表 + 逐段明细 + 一键生成/启停/探测 */
function openLinkMonitor() {
  const renderer = TopoApp.core.renderer;
  const bridge = linkBridge();
  if (!bridge) return;
  if (!LP) { toast('链路监测逻辑未加载'); return; }
  const rootNode = $('#modalRoot');
  const ov = document.createElement('div');
  ov.className = 'overlay';
  ov.innerHTML = `
    <div class="modal ws-dialog lm-dialog" role="dialog" style="width:900px">
      <h3>链路连通性监测</h3>
      <div class="m-sub">把<b>链路本身</b>当作监测对象：连线级任务两端接口 IP 互探；端到端路径任务沿拓扑选路后<b>逐段探测</b>，断在哪一段是测出来的。<b>本机</b>探测零配置（要求本机能到达目标接口 IP）；<b>设备侧</b>从每段起点设备执行 ping（设备视角最准，需凭据）。解析不出结论时保持原状态不误报；「首轮只建基线」可避免本机天生不可达地址刷屏。</div>
      <div class="lm-stats" id="lmStats"></div>
      <div class="lm-actions">
        <button type="button" class="tb" data-act="addPath">＋ 端到端路径监测…</button>
        <button type="button" class="tb" data-act="addLinks" title="为当前图纸的每条连线建立「两端接口 IP 互探」任务">为全部连线生成</button>
        <button type="button" class="tb" data-act="probeAll">立即探测全部</button>
        <button type="button" class="tb" data-act="startAll">全部启动</button>
        <button type="button" class="tb" data-act="stopAll">全部停止</button>
        <span class="lm-hint" id="lmHint"></span>
      </div>
      <div class="lm-list" id="lmList"></div>
      <div class="m-actions">
        <button type="button" class="tb" data-act="close">关闭</button>
      </div>
    </div>`;
  rootNode.appendChild(ov);
  ov.tabIndex = -1; ov.focus();
  const close = () => { linkViewRefreshers.delete(render); ov.remove(); };
  ov.addEventListener('pointerdown', (e) => { if (e.target === ov) close(); });
  ov.addEventListener('keydown', (e) => { if (e.key === 'Escape') { e.stopPropagation(); close(); } });
  ov.querySelector('[data-act=close]').onclick = close;
  const listEl = ov.querySelector('#lmList');

  /** 段明细 / 状态文案统一走公用实现（与监控中心「链路」页签同口径） */
  const segsHtml = (t, st) => linkSegsHtml(t, st);
  const render = () => {
    const tasks = linkTasks();
    const st = { up: 0, down: 0, unknown: 0, off: 0 };
    for (const t of tasks) {
      if (!t.enabled) { st.off++; continue; }
      const s = linkStatusOf(t.id);
      if (!s || !s.baselined) { st.unknown++; continue; }
      if (s.state === 'down') st.down++;
      else if (s.state === 'up') st.up++;
      else st.unknown++;
    }
    ov.querySelector('#lmStats').innerHTML =
      '<span class="lm-st">任务 <b>' + tasks.length + '</b></span>'
      + '<span class="lm-st ok">连通 <b>' + st.up + '</b></span>'
      + '<span class="lm-st bad">中断 <b>' + st.down + '</b></span>'
      + '<span class="lm-st unk">未知/未探测 <b>' + st.unknown + '</b></span>'
      + '<span class="lm-st off">未启用 <b>' + st.off + '</b></span>';
    ov.querySelector('#lmHint').textContent = linkOverlayOn() ? '画布连线已按监测结论着色' : '（画布着色已关闭：监控 ▾ 监控视图 ▸ 链路状态叠加）';
    if (!tasks.length) {
      listEl.innerHTML = '<div class="lm-empty">暂无链路监测任务：点「为全部连线生成」批量建立，或用「＋ 端到端路径监测」指定起止设备。</div>';
      return;
    }
    listEl.innerHTML = tasks.map(t => {
      const s = linkStatusOf(t.id);
      const state = !t.enabled ? 'off' : (s && s.baselined ? s.state : 'unknown');
      const stateTxt = linkStateText(t, s);
      const latency = (s && Number.isFinite(s.latencyMs)) ? s.latencyMs + 'ms' : '—';
      const lastAt = (s && s.lastProbeAt) ? U.fmtDateTime(new Date(s.lastProbeAt)).slice(11) : '—';
      const probeTxt = !s ? ''
        : (s.probeState === s.state ? '' : '（本轮探测：' + (LINK_STATE_CN[s.probeState] || s.probeState || '—') + '）');
      const err = (s && s.lastError) ? '<span class="lm-err" title="' + U.escHtml(s.lastError) + '">!</span>' : '';
      return '<div class="lm-row" data-key="' + U.escHtml(t.id) + '">'
        + '<span class="lm-dot ' + U.escHtml(state) + '" title="' + U.escHtml(LINK_STATE_CN[state] || state) + '"></span>'
        + '<span class="lm-name" title="' + U.escHtml(t.name) + '">' + U.escHtml(t.name)
          + '<span class="lm-kind">' + (t.kind === 'path' ? '端到端 ' + t.segments.length + ' 跳' : '连线') + '</span>'
          + '<span class="lm-kind">' + (LINK_MODE_CN[t.mode] || t.mode) + '·' + (t.protocol === 'tcp' ? 'TCP ' + t.port : 'ICMP') + '·' + t.intervalSec + 's</span></span>'
        + '<span class="lm-state ' + U.escHtml(state) + '">' + stateTxt + probeTxt + err + '</span>'
        + '<span class="lm-lat">' + latency + '</span>'
        + '<span class="lm-time">' + U.escHtml(lastAt) + '</span>'
        + '<span class="lm-ops">'
          + '<button type="button" class="tb icon" data-op="probe" title="立即探测一轮">⟳</button>'
          + '<button type="button" class="tb icon" data-op="toggle" title="' + (t.enabled ? '停用' : '启用') + '">' + (t.enabled ? '⏸' : '▶') + '</button>'
          + '<button type="button" class="tb icon" data-op="edit" title="设置">⚙</button>'
          + '<button type="button" class="tb icon" data-op="del" title="删除">✕</button>'
        + '</span>'
        + '</div>'
        + '<div class="lm-detail" hidden>' + segsHtml(t, s) + '</div>';
    }).join('');
    listEl.querySelectorAll('.lm-row').forEach(row => {
      const key = row.dataset.key;
      const t = linkTaskOf(key);
      row.querySelector('.lm-name').onclick = () => {
        const detail = row.nextElementSibling;
        if (!detail) return;
        detail.hidden = !detail.hidden;
        if (!detail.hidden) { try { renderer.highlightPath(t.nodeIds || [], t.linkIds || []); } catch (e) { /* 无路径高亮能力时忽略 */ } }
      };
      row.querySelector('[data-op=probe]').onclick = async (e) => {
        e.stopPropagation();
        const r = await bridge.probeNow(key);
        if (!r || !r.ok) toast('探测失败：' + ((r && r.error) || '未知错误'));
        await syncLinkStatus();
      };
      row.querySelector('[data-op=toggle]').onclick = (e) => {
        e.stopPropagation();
        t.enabled = !t.enabled;
        commitLinkTasks(t.enabled ? '已启用该链路监测' : '已停用该链路监测');
        render();
      };
      row.querySelector('[data-op=edit]').onclick = (e) => { e.stopPropagation(); openLinkTaskEdit(key); };
      row.querySelector('[data-op=del]').onclick = (e) => {
        e.stopPropagation();
        confirmBox('删除链路监测任务「' + t.name + '」？').then((yes) => { if (yes) removeLinkTask(key); });
      };
    });
  };
  ov.querySelector('[data-act=addPath]').onclick = () => { openLinkPathDialog(); };
  ov.querySelector('[data-act=addLinks]').onclick = () => { addLinkTasksForAllLinks(); render(); };
  ov.querySelector('[data-act=probeAll]').onclick = async () => { await bridge.probeAll(); await syncLinkStatus(); };
  ov.querySelector('[data-act=startAll]').onclick = () => {
    for (const t of linkTasks()) t.enabled = true;
    commitLinkTasks('已启动全部链路监测');
    render();
  };
  ov.querySelector('[data-act=stopAll]').onclick = () => {
    for (const t of linkTasks()) t.enabled = false;
    commitLinkTasks('已停止全部链路监测');
    render();
  };
  linkViewRefreshers.add(render);
  render();
  syncLinkStatus();
  reconcileLinkMon();
}

TopoApp.features.alertLinkUI = { openLinkPathDialog, openLinkTaskEdit, openLinkMonitor };
Object.assign(TopoApp.fns, TopoApp.features.alertLinkUI);
})();
