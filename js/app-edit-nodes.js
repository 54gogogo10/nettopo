// @ts-check
/* ============================================================
 * NetTopo app-edit-nodes.js —— 设备/文本/区域/连线的添加与编辑
 * 阶段 4 从 app-edit.js 拆出；依赖 app-core.js 的共享状态与晚绑定桥。
 * ============================================================ */
(function () {
'use strict';
const { U, $, $$, T, state, lsSet } = TopoApp.core;
// 仍留在 app.js 的公共函数：晚绑定，调用时再解析（见 app-core.js 的 late 代理）
const { toast, confirmBox, openModal, pushUndo, snapshot, select, refreshAll, refreshPanel,
        renderSelCard, saveGraph, updateLegend, saveMonitorCfg, stopMonitorForNode, switchSheet,
        viewCenter, cfgVendorOptionList, alertLevelRank } = TopoApp.late;

// 模板与自定义字段能力（js/app-edit-tools.js 先于本文件加载）
const { customFieldInputs, collectCustomFields } = TopoApp.features.editTools;

function addNodeAt(wx, wy) {
  const renderer = TopoApp.core.renderer;
  openModal({
    title: '添加设备', width: 640,
    fields: [
      { name: 'name', label: '设备名称', required: true, ph: '例如：核心交换机SW1' },
      { name: 'type', label: '设备类型', type: 'select', options: U.typeList().map(t => [t.key, t.label]) },
      { name: 'vendor', label: '配置厂家', type: 'select', options: [['', '跟随全局（生成配置时选择）']].concat(cfgVendorOptionList()) },
      { name: 'icon', label: '设备图标', type: 'icon', value: '' },
      { name: 'mgmts', label: '管理地址', type: 'mgmts', value: [] },
      { name: 'web', label: '管理Web页URL', ph: '例如 http://10.255.0.1（可选）' },
      { name: 'hasVlanIf', label: '三层 VLAN 接口', type: 'checkbox', value: false, tip: '有 VLAN 接口（生成 interface vlan 及 IP 地址）', toggles: 'vlans' },
      { name: 'vlans', label: 'VLAN 接口列表（VLAN 编号 + IP 地址）', type: 'vlans', value: [] },
      { name: 'note', label: '备注', type: 'textarea' }
    ].concat(customFieldInputs(null)),
    submit: '创建',
    onSubmit: (v) => {
      pushUndo(); // 变更前快照
      const ms = Array.isArray(v.mgmts) ? v.mgmts : [];
      const node = {
        id: U.uid('n'), name: v.name.trim(),
        type: v.type || U.typeOf(v.name),
        vendor: v.vendor || '',
        icon: v.icon || '',
        x: wx - U.nodeWidthForName(v.name) / 2, y: wy - U.NODE_H / 2,
        w: U.nodeWidthForName(v.name), h: U.NODE_H,
        note: v.note.trim(), mgmt: ms[0] || '', mgmts: ms.slice(1), web: U.normalizeWebUrl(v.web) || '',
        vlans: (v.hasVlanIf && Array.isArray(v.vlans)) ? v.vlans : [],
        fields: collectCustomFields(v)
      };
      node.h = U.nodeHeightFor(node);
      node.y = wy - node.h / 2;
      state.nodes.push(node);
      renderer.setData(state.nodes, state.links, state.texts, state.regions);
      refreshAll();
      select('node', node.id, { center: true });
      saveGraph(); // pushUndo 里的 saveGraph 保存的是变更前状态，新增设备须显式再落一次（否则仅靠视图节流保存的 500ms 窗口内刷新即丢）
    }
  });
}

const TEXT_FONTS = U.TEXT_FONTS;

/* ================= 文本框（自定义字体样式） ================= */
function addTextAt(wx, wy) {
  const renderer = TopoApp.core.renderer;
  const t = {
    id: U.uid('t'),
    x: wx, y: wy,
    w: 220, h: 56,
    text: '双击编辑文字',
    font: 'Microsoft YaHei', size: 16, color: '#1e293b',
    bold: false, italic: false, align: 'left', bg: ''
  };
  pushUndo();
  state.texts.push(t);
  renderer.setData(state.nodes, state.links, state.texts, state.regions);
  refreshAll(); saveGraph();
  select('text', t.id);
  editText(t.id);
}
function editText(id) {
  const renderer = TopoApp.core.renderer;
  const t = state.texts.find(x => x.id === id);
  if (!t) return;
  const root = $('#modalRoot');
  const ov = document.createElement('div');
  ov.className = 'overlay';
  ov.innerHTML = `
    <div class="modal" role="dialog" style="width:540px">
      <h3>编辑文本框</h3>
      <div class="m-sub">支持多行文字与字体样式；保存后自动按内容调整框大小，Ctrl+Z 可撤销</div>
      <div class="m-row" style="align-items:flex-start"><label>内容</label><textarea id="txText" style="height:90px">${U.escHtml(t.text || '')}</textarea></div>
      <div class="m-row"><label>字体</label><select id="txFont">${TEXT_FONTS.map(f => `<option value="${f}" ${t.font === f ? 'selected' : ''}>${f}</option>`).join('')}</select>
        <label style="margin-left:16px">字号</label><input id="txSize" type="number" min="10" max="72" value="${t.size || 16}" style="width:70px"/></div>
      <div class="m-row"><label>颜色</label><input id="txColor" type="color" value="${t.color || '#1e293b'}"/>
        <label style="margin-left:16px;display:flex;align-items:center;gap:5px"><input id="txBold" type="checkbox" ${t.bold ? 'checked' : ''}/> 粗体</label>
        <label style="display:flex;align-items:center;gap:5px"><input id="txItalic" type="checkbox" ${t.italic ? 'checked' : ''}/> 斜体</label></div>
      <div class="m-row"><label>对齐</label>
        <select id="txAlign"><option value="left" ${t.align === 'left' ? 'selected' : ''}>左对齐</option><option value="center" ${t.align === 'center' ? 'selected' : ''}>居中</option><option value="right" ${t.align === 'right' ? 'selected' : ''}>右对齐</option></select>
        <label style="margin-left:16px;display:flex;align-items:center;gap:5px"><input id="txBgOn" type="checkbox" ${t.bg ? 'checked' : ''}/> 背景色</label>
        <input id="txBg" type="color" value="${t.bg || '#ffffff'}" ${t.bg ? '' : 'disabled'}/></div>
      <div class="m-actions">
        <button type="button" class="tb" data-act="cancel">取消</button>
        <button type="button" class="tb primary" data-act="save">保存</button>
      </div>
    </div>`;
  root.appendChild(ov);
  ov.tabIndex = -1; ov.focus();
  const close = () => ov.remove();
  ov.querySelector('#txBgOn').addEventListener('change', (e) => { ov.querySelector('#txBg').disabled = !e.target.checked; });
  ov.addEventListener('pointerdown', (e) => { if (e.target === ov) close(); });
  ov.querySelector('[data-act=cancel]').onclick = close;
  ov.querySelector('[data-act=save]').onclick = () => {
    const text = ov.querySelector('#txText').value;
    if (!text.trim()) { toast('内容不能为空'); return; }
    pushUndo();
    t.text = text;
    t.font = ov.querySelector('#txFont').value;
    t.size = Math.max(10, Number(ov.querySelector('#txSize').value || 16));
    t.color = ov.querySelector('#txColor').value;
    t.bold = ov.querySelector('#txBold').checked;
    t.italic = ov.querySelector('#txItalic').checked;
    t.align = ov.querySelector('#txAlign').value;
    t.bg = ov.querySelector('#txBgOn').checked ? ov.querySelector('#txBg').value : '';
    const lines = text.split('\n');
    const maxLine = lines.reduce((a, b) => a.length > b.length ? a : b, '');
    t.w = Math.max(120, U.measureText(maxLine, t.size) + 24);
    t.h = Math.max(40, lines.length * t.size * 1.25 + 16);
    close();
    renderer.setData(state.nodes, state.links, state.texts, state.regions);
    refreshAll(); saveGraph();
    select('text', t.id);
  };
  ov.addEventListener('keydown', (e) => { if (e.key === 'Escape') { e.stopPropagation(); close(); } });
}
function deleteText(id) {
  const renderer = TopoApp.core.renderer;
  const t = state.texts.find(x => x.id === id);
  if (!t) return;
  pushUndo();
  state.texts = state.texts.filter(x => x.id !== id);
  renderer.setData(state.nodes, state.links, state.texts, state.regions);
  refreshAll(); saveGraph();
  select(null, null);
  toast('已删除文本框');
}

/* ================= 区域分组容器 ================= */
/* 区域是画在设备「底层」的几何容器：设备是否属于某区域由中心点是否在框内决定，
 * 拖动区域时框内设备/文本框整体跟随；随工程/图纸/自动备份持久化。 */
const REGION_COLORS = ['#6366f1', '#0ea5e9', '#10b981', '#f59e0b', '#ef4444', '#8b5cf6', '#14b8a6', '#f97316'];
function addRegionAt(wx, wy, preset) {
  const renderer = TopoApp.core.renderer;
  const root = $('#modalRoot');
  const ov = document.createElement('div');
  ov.className = 'overlay';
  const color = preset || REGION_COLORS[state.regions.length % REGION_COLORS.length];
  ov.innerHTML = `
    <div class="modal" role="dialog" style="width:440px">
      <h3>添加区域</h3>
      <div class="m-sub">区域为背景分组框（如核心区 / DMZ / 机房 A）：设备拖入框内即归入该区域，拖动区域时框内设备整体移动</div>
      <div class="m-row"><label>名称</label><input id="rgName" type="text" value="新区域" maxlength="64"/></div>
      <div class="m-row"><label>颜色</label><input id="rgColor" type="color" value="${color}"/>
        <label style="margin-left:16px">宽 × 高</label>
        <input id="rgW" type="number" min="60" max="100000" value="480" style="width:80px"/> ×
        <input id="rgH" type="number" min="60" max="100000" value="320" style="width:80px"/></div>
      <div class="m-actions">
        <button type="button" class="tb" data-act="cancel">取消</button>
        <button type="button" class="tb primary" data-act="save">添加</button>
      </div>
    </div>`;
  root.appendChild(ov);
  ov.tabIndex = -1; ov.focus();
  const close = () => ov.remove();
  ov.addEventListener('pointerdown', (e) => { if (e.target === ov) close(); });
  ov.addEventListener('keydown', (e) => { if (e.key === 'Escape') { e.stopPropagation(); close(); } });
  ov.querySelector('[data-act=cancel]').onclick = close;
  ov.querySelector('[data-act=save]').onclick = () => {
    const name = ov.querySelector('#rgName').value.trim() || '区域';
    const w = Math.max(60, parseInt(ov.querySelector('#rgW').value, 10) || 480);
    const h = Math.max(60, parseInt(ov.querySelector('#rgH').value, 10) || 320);
    const c = ov.querySelector('#rgColor').value;
    pushUndo();
    const r = { id: U.uid('r'), name, x: Math.round(wx - w / 2), y: Math.round(wy - h / 2), w, h, color: c };
    state.regions.push(r);
    renderer.setData(state.nodes, state.links, state.texts, state.regions);
    refreshAll(); saveGraph();
    close();
    toast('已添加区域「' + name + '」：双击区域可编辑，拖动区域整体移动');
  };
  setTimeout(() => { if (document.body.contains(ov)) { ov.querySelector('#rgName').focus(); ov.querySelector('#rgName').select(); } }, 250);
}

function editRegion(id) {
  const renderer = TopoApp.core.renderer;
  const r = state.regions.find(x => x.id === id);
  if (!r) return;
  const root = $('#modalRoot');
  const ov = document.createElement('div');
  ov.className = 'overlay';
  ov.innerHTML = `
    <div class="modal" role="dialog" style="width:440px">
      <h3>编辑区域</h3>
      <div class="m-row"><label>名称</label><input id="rgName" type="text" value="${U.escHtml(r.name)}" maxlength="64"/></div>
      <div class="m-row"><label>颜色</label><input id="rgColor" type="color" value="${r.color || '#6366f1'}"/>
        <label style="margin-left:16px">宽 × 高</label>
        <input id="rgW" type="number" min="60" max="100000" value="${Math.round(r.w)}" style="width:80px"/> ×
        <input id="rgH" type="number" min="60" max="100000" value="${Math.round(r.h)}" style="width:80px"/></div>
      <div class="m-actions">
        <button type="button" class="tb" data-act="cancel">取消</button>
        <button type="button" class="tb danger" data-act="del">删除区域</button>
        <button type="button" class="tb primary" data-act="save">保存</button>
      </div>
    </div>`;
  root.appendChild(ov);
  ov.tabIndex = -1; ov.focus();
  const close = () => ov.remove();
  ov.addEventListener('pointerdown', (e) => { if (e.target === ov) close(); });
  ov.addEventListener('keydown', (e) => { if (e.key === 'Escape') { e.stopPropagation(); close(); } });
  ov.querySelector('[data-act=cancel]').onclick = close;
  ov.querySelector('[data-act=del]').onclick = () => {
    pushUndo();
    state.regions = state.regions.filter(x => x.id !== id);
    renderer.setData(state.nodes, state.links, state.texts, state.regions);
    refreshAll(); saveGraph();
    close();
    toast('已删除区域「' + r.name + '」（框内设备保留在画布）');
  };
  ov.querySelector('[data-act=save]').onclick = () => {
    const name = ov.querySelector('#rgName').value.trim() || '区域';
    const w = Math.max(60, parseInt(ov.querySelector('#rgW').value, 10) || r.w);
    const h = Math.max(60, parseInt(ov.querySelector('#rgH').value, 10) || r.h);
    pushUndo();
    r.name = name;
    r.color = ov.querySelector('#rgColor').value;
    // 宽高以区域左上角为锚调整（拖拽手柄语义）
    r.w = w; r.h = h;
    renderer.setData(state.nodes, state.links, state.texts, state.regions);
    refreshAll(); saveGraph();
    close();
  };
}

function editNode(id) {
  const renderer = TopoApp.core.renderer;
  const n = state.nodes.find(n => n.id === id);
  if (!n) return;
  openModal({
    title: '编辑设备', width: 640,
    fields: [
      { name: 'name', label: '设备名称', required: true, value: n.name },
      { name: 'type', label: '设备类型', type: 'select', options: U.typeList().map(t => [t.key, t.label]), value: n.type },
      { name: 'vendor', label: '配置厂家', type: 'select', options: [['', '跟随全局（生成配置时选择）']].concat(cfgVendorOptionList()), value: n.vendor || '' },
      { name: 'icon', label: '设备图标', type: 'icon', value: n.icon || '' },
      { name: 'mgmts', label: '管理地址', type: 'mgmts', value: U.nodeMgmts(n) },
      { name: 'web', label: '管理Web页URL', value: n.web || '', ph: '例如 http://10.255.0.1（可选）' },
      { name: 'model', label: '设备型号', value: n.model || '', ph: '例如 S5735-L48P4X（可由 SNMP 识别辅助）' },
      { name: 'osver', label: '软件版本', value: n.osver || '', ph: '例如 V200R019（开启监控 SNMP 识别可自动回填）' },
      { name: 'hasVlanIf', label: '三层 VLAN 接口', type: 'checkbox', value: !!(Array.isArray(n.vlans) && n.vlans.length), tip: '有 VLAN 接口（生成 interface vlan 及 IP 地址）', toggles: 'vlans' },
      { name: 'vlans', label: 'VLAN 接口列表（VLAN 编号 + IP 地址）', type: 'vlans', value: Array.isArray(n.vlans) ? n.vlans : [] },
      { name: 'note', label: '备注', type: 'textarea', value: n.note }
    ].concat(customFieldInputs(n)),
    submit: '保存',
    onSubmit: (v) => {
      pushUndo(); // 变更前快照
      n.name = v.name.trim() || n.name;
      // 管理地址仍须更新；宽高仅在未手动缩放时自适应（保持中心不变）
      U.setNodeMgmts(n, v.mgmts);
      if (!n.sized) {
        // 名称变化 → 宽度自适应，保持中心不变
        const nw = U.nodeWidthForName(n.name);
        const dw = nw - n.w;
        if (dw) { n.w = nw; n.x -= dw / 2; }
        // 管理地址变化 → 高度自适应（保持中心不变）
        const nh = U.nodeHeightFor(n);
        if (nh !== n.h) { const dh = nh - n.h; n.h = nh; n.y -= dh / 2; }
      }
      n.type = v.type;
      n.vendor = v.vendor || '';
      n.icon = v.icon || '';
      n.web = U.normalizeWebUrl(v.web) || '';
      n.model = (v.model || '').trim();
      n.osver = (v.osver || '').trim();
      n.note = v.note.trim();
      n.vlans = (v.hasVlanIf && Array.isArray(v.vlans)) ? v.vlans : [];
      n.fields = collectCustomFields(v);
      renderer.setData(state.nodes, state.links, state.texts, state.regions);
      refreshAll();
      select('node', n.id);
      saveGraph(); // pushUndo 里的 saveGraph 保存的是变更前状态，变更后须再落一次
    }
  });
}

function deleteNode(id) {
  const renderer = TopoApp.core.renderer;
  const n = state.nodes.find(n => n.id === id);
  if (!n) return;
  pushUndo(); // 变更前快照
  // 监控配置随快照带走：撤销栈不覆盖 monitorCfg，Ctrl+Z 恢复设备时把配置（含加密口令）一并放回，
  // 否则误删后撤销设备回来了、整套监控配置与凭据却永久丢失
  state.undoStack[state.undoStack.length - 1].monitorCfgUndo = { id, cfg: U.clone(state.monitorCfg[id]) };
  stopMonitorForNode(id); // 删除设备时停止其后台监控
  delete state.monitorCfg[id]; saveMonitorCfg().catch(() => {});
  const removed = state.links.filter(l => l.a === id || l.b === id);
  for (const rl of removed) state.downLinks.delete(rl.id); // 故障标记随链路删除，防死 id 残留
  state.links = state.links.filter(l => l.a !== id && l.b !== id);
  state.nodes = state.nodes.filter(x => x.id !== id);
  renderer.setData(state.nodes, state.links, state.texts, state.regions);
  refreshAll();
  select(null, null);
  saveGraph();
  toast(`已删除 ${n.name} 及其 ${removed.length} 条连线`);
}

function addLinkBetween(aId, bId) {
  const a = state.nodes.find(n => n.id === aId);
  const b = state.nodes.find(n => n.id === bId);
  if (!a || !b) return;
  openLinkDialog(a, b, null);
}

function editLink(id) {
  const l = state.links.find(x => x.id === id);
  if (!l) return;
  const a = state.nodes.find(n => n.id === l.a);
  const b = state.nodes.find(n => n.id === l.b);
  if (!a || !b) return;
  openLinkDialog(a, b, l);
}

/** 连线配置弹窗：每端可配置接口名、是否二层接口、VLAN 与 VLAN 模式（access/trunk/hybrid） */
function openLinkDialog(a, b, l) {
  const renderer = TopoApp.core.renderer;
  const rootNode = $('#modalRoot');
  const ov = document.createElement('div');
  ov.className = 'overlay';
  const vlanModeOpts = (v) => `<select class="lk-vlanmode">
    <option value="access"${v === 'access' ? ' selected' : ''}>access（仅一个 VLAN）</option>
    <option value="trunk"${v === 'trunk' ? ' selected' : ''}>trunk（透传）</option>
    <option value="hybrid"${v === 'hybrid' ? ' selected' : ''}>hybrid（混杂）</option>
  </select>`;
  const sideHtml = (nm, p) => `
    <div class="lk-side" data-side="${p}">
      <div class="lk-side-title">${U.escHtml(nm)}</div>
      <div class="frow-inline" style="display:flex;gap:8px">
        <div class="frow" style="flex:1.4;margin-bottom:0"><label>接口</label><input class="lk-if" type="text" placeholder="例如 GE0/0/1" value="${U.escHtml(l ? l[p + 'If'] : '')}"/></div>
        <div class="frow" style="flex:1.2;margin-bottom:0"><label>IP（三层）</label><input class="lk-ip" type="text" placeholder="二层无需填写" value="${U.escHtml(l ? l[p + 'Ip'] : '')}"/></div>
        <div class="frow" style="flex:0.55;margin-bottom:0"><label>掩码位</label><input class="lk-mask" type="number" min="0" max="32" placeholder="24" value="${U.escHtml(l ? (l[p + 'Mask'] || '') : '')}"/></div>
      </div>
      <div class="lk-row2">
        <label class="ck-field"><input class="lk-l2" type="checkbox"${l && l[p + 'L2'] ? ' checked' : ''}/><span>二层接口（不配置 IP）</span></label>
        <label class="ck-field"><input class="lk-hasvlan" type="checkbox"${l && l[p + 'Vlan'] ? ' checked' : ''}/><span>有 VLAN</span></label>
        <input class="lk-vlan" type="text" placeholder="VLAN 编号" value="${U.escHtml(l ? l[p + 'Vlan'] : '')}" style="width:92px"/>
        ${vlanModeOpts(l ? l[p + 'VlanMode'] : 'access')}
      </div>
    </div>`;
  ov.innerHTML = `
    <div class="modal lk-dialog" role="dialog" style="width:600px">
      <h3>${l ? '编辑连线' : '添加连线'}</h3>
      <div class="m-sub">${U.escHtml(a.name)} ⇄ ${U.escHtml(b.name)}。二层接口生成配置时不配置 IP 地址，并按所选 VLAN 模式生成 VLAN 配置；三层接口配置 IP 地址。</div>
      ${sideHtml(a.name, 'a')}
      ${sideHtml(b.name, 'b')}
      <div class="frow" style="margin-top:12px"><div class="frow-inline" style="display:flex;gap:8px">
        <div class="frow" style="flex:0.8;margin-bottom:0"><label>带宽 (Mbps)</label><input class="lk-bw" type="text" placeholder="例如 1000" value="${U.escHtml(l ? U.normalizeBw(l.bw) : '')}"/></div>
        <div class="frow" style="flex:1.2;margin-bottom:0"><label>链路聚合组</label><input class="lk-agg" type="text" placeholder="如 Eth-Trunk1；同名=同一聚合组" value="${U.escHtml(l ? l.agg || '' : '')}" title="同一对设备之间填写相同聚合组名的平行链路视为链路聚合（Eth-Trunk / Port-Channel），路径分析按成员带宽之和计算；留空 = 普通链路"/></div>
        <div class="frow" style="flex:1.6;margin-bottom:0"><label>备注</label><input class="lk-note" type="text" value="${U.escHtml(l ? l.note : '')}"/></div>
      </div></div>
      <div class="m-actions">
        <button type="button" class="tb" data-act="cancel">取消</button>
        <button type="button" class="tb primary" data-act="save">${l ? '保存' : '创建'}</button>
      </div>
    </div>`;
  rootNode.appendChild(ov);
  ov.tabIndex = -1; ov.focus();
  const close = () => ov.remove();
  ov.addEventListener('pointerdown', (e) => { if (e.target === ov) close(); });
  ov.addEventListener('keydown', (e) => { if (e.key === 'Escape') { e.stopPropagation(); close(); } });

  // 联动：二层 → 禁用 IP；有 VLAN → 启用 VLAN 值与模式
  U.$$('.lk-side', ov).forEach(side => {
    const l2 = side.querySelector('.lk-l2');
    const ip = side.querySelector('.lk-ip');
    const mask = side.querySelector('.lk-mask');
    const hv = side.querySelector('.lk-hasvlan');
    const vlan = side.querySelector('.lk-vlan');
    const mode = side.querySelector('.lk-vlanmode');
    const apply = () => {
      ip.disabled = l2.checked;
      ip.style.opacity = l2.checked ? '0.45' : '';
      ip.placeholder = l2.checked ? '二层接口，不配置 IP' : '例如 10.0.0.1';
      mask.disabled = l2.checked;
      mask.style.opacity = l2.checked ? '0.45' : '';
      vlan.disabled = !hv.checked;
      mode.disabled = !hv.checked;
      vlan.style.opacity = hv.checked ? '' : '0.45';
      mode.style.opacity = hv.checked ? '' : '0.45';
      if (!hv.checked) vlan.value = '';
    };
    l2.addEventListener('change', apply);
    hv.addEventListener('change', apply);
    apply();
  });

  const save = () => {
    const side = (p) => {
      const s = ov.querySelector('[data-side="' + p + '"]');
      const ifn = s.querySelector('.lk-if').value.trim();
      const l2 = s.querySelector('.lk-l2').checked;
      const hv = s.querySelector('.lk-hasvlan').checked;
      const mask = parseInt(s.querySelector('.lk-mask').value, 10);
      return {
        ifn, ip: l2 ? '' : s.querySelector('.lk-ip').value.trim(),
        mask: l2 ? 24 : (Number.isFinite(mask) && mask >= 0 && mask <= 32 ? mask : 24),
        l2, vlan: hv ? s.querySelector('.lk-vlan').value.trim() : '',
        vlanMode: hv ? s.querySelector('.lk-vlanmode').value : ''
      };
    };
    const sa = side('a'), sb = side('b');
    if (!sa.ifn || !sb.ifn) { toast('两端接口名不能为空'); return; }
    pushUndo(); // 变更前快照
    const base = {
      aIf: sa.ifn, aIp: sa.ip, aL2: sa.l2, aVlan: sa.vlan, aVlanMode: sa.vlanMode, aMask: sa.mask,
      bIf: sb.ifn, bIp: sb.ip, bL2: sb.l2, bVlan: sb.vlan, bVlanMode: sb.vlanMode, bMask: sb.mask,
      bw: U.normalizeBw(ov.querySelector('.lk-bw').value),
      agg: ov.querySelector('.lk-agg').value.trim().slice(0, 32),
      note: ov.querySelector('.lk-note').value.trim()
    };
    let id;
    if (l) {
      Object.assign(l, base);
      id = l.id;
    } else {
      id = U.uid('l');
      state.links.push(Object.assign({ id, a: a.id, b: b.id }, base));
    }
    close();
    renderer.setData(state.nodes, state.links, state.texts, state.regions);
    refreshAll();
    select('link', id);
    saveGraph();
  };
  ov.querySelector('[data-act=cancel]').onclick = close;
  ov.querySelector('[data-act=save]').onclick = save;
  setTimeout(() => { if (document.body.contains(ov)) ov.querySelector('.lk-if').focus(); }, 250);
}

function deleteLink(id) {
  const renderer = TopoApp.core.renderer;
  const l = state.links.find(l => l.id === id);
  if (!l) return;
  pushUndo(); // 变更前快照
  state.links = state.links.filter(x => x.id !== id);
  state.downLinks.delete(id); // 故障标记随链路删除：死 id 残留会让图例计数/路径分析排除集引用不存在的链路
  renderer.setData(state.nodes, state.links, state.texts, state.regions);
  refreshAll();
  select(null, null);
  saveGraph();
}

TopoApp.features.editNodes = { addNodeAt, addTextAt, editText, deleteText, addRegionAt, editRegion, editNode, deleteNode, addLinkBetween, editLink, openLinkDialog, deleteLink };
Object.assign(TopoApp.fns, TopoApp.features.editNodes);
})();
