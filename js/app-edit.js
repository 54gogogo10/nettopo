// @ts-check
/* ============================================================
 * NetTopo app-edit.js —— 画布编辑、区域/文本、剪贴板、模式、显示与故障模拟
 * 阶段 2 从 app.js 抽出；依赖 app-core.js 的共享状态与晚绑定桥。
 * ============================================================ */
(function () {
'use strict';
const { U, $, $$, T, state, lsSet } = TopoApp.core;
// 仍留在 app.js 的公共函数：晚绑定，调用时再解析（见 app-core.js 的 late 代理）
const { toast, confirmBox, openModal, pushUndo, snapshot, select, refreshAll, refreshPanel,
        renderSelCard, saveGraph, updateLegend, saveMonitorCfg, stopMonitorForNode, switchSheet,
        viewCenter, cfgVendorOptionList, alertLevelRank } = TopoApp.late;

/* ================= 设备模板库 ================= */
const DEVICE_TEMPLATES = [
  { label: '路由器（华为 AR）', type: 'router', name: 'AR-核心路由器', mgmt: '10.255.0.1' },
  { label: '路由器（思科 ISR）', type: 'router', name: 'ISR-边界路由器', mgmt: '10.255.0.1' },
  { label: '核心交换机', type: 'switch', name: '核心交换机', mgmt: '10.255.0.2' },
  { label: '接入交换机', type: 'switch', name: '接入交换机', mgmt: '10.255.0.3' },
  { label: '防火墙', type: 'firewall', name: '防火墙', mgmt: '10.255.0.254' },
  { label: '服务器', type: 'server', name: '服务器', mgmt: '' },
  { label: '终端 PC', type: 'pc', name: '办公PC', mgmt: '' },
  { label: '云 / 外网', type: 'cloud', name: '互联网出口', mgmt: '' }
];

function openTemplatePicker() {
  const root = $('#modalRoot');
  const ov = document.createElement('div');
  ov.className = 'overlay';
  ov.innerHTML = `
    <div class="modal" role="dialog" style="width:560px">
      <h3>从模板添加设备</h3>
      <div class="m-sub">点击模板即在画布中心添加（重名自动加序号），可随后双击编辑</div>
      <div class="tpl-grid">
        ${DEVICE_TEMPLATES.map((t, i) => `
          <button type="button" class="tb tpl" data-i="${i}">
            <i class="ic" data-ic="node"></i>
            <span><b>${U.escHtml(t.label)}</b><small>${U.escHtml(t.mgmt ? '管理 ' + t.mgmt : t.type)}</small></span>
          </button>`).join('')}
      </div>
      <div class="m-actions"><button type="button" class="tb" data-act="close">关闭</button></div>
    </div>`;
  root.appendChild(ov);
  ov.tabIndex = -1; ov.focus();
  const close = () => ov.remove();
  ov.addEventListener('pointerdown', (e) => { if (e.target === ov) close(); });
  ov.querySelector('[data-act=close]').onclick = close;
  ov.addEventListener('keydown', (e) => { if (e.key === 'Escape') { e.stopPropagation(); close(); } });
  ov.querySelectorAll('.tpl').forEach(btn => {
    btn.onclick = () => { const t = DEVICE_TEMPLATES[+btn.dataset.i]; close(); addTemplateDevice(t); };
  });
}

function addTemplateDevice(t) {
  const renderer = TopoApp.core.renderer;
  const c = viewCenter();
  let name = t.name;
  let k = 2;
  while (state.nodes.some(n => n.name === name)) name = `${t.name}-${k++}`;
  pushUndo();
  const node = {
    id: U.uid('n'), name, type: t.type, note: '',
    x: c.x - U.nodeWidthForName(name) / 2, y: c.y - U.NODE_H / 2,
    w: U.nodeWidthForName(name), h: U.NODE_H, mgmt: t.mgmt
  };
  node.h = U.nodeHeightFor(node);
  node.y = c.y - node.h / 2;
  state.nodes.push(node);
  renderer.setData(state.nodes, state.links, state.texts, state.regions);
  refreshAll();
  saveGraph();
  select('node', node.id, { center: true });
  toast(`已添加「${name}」，双击可编辑`);
}

// 已抽出到 js/app-config-ops.js（阶段 2）：配置生成 / 设备选择 / 模板管理


function fallbackCopy(text, done) {
  const ta = document.createElement('textarea');
  ta.value = text; ta.style.position = 'fixed'; ta.style.opacity = '0';
  document.body.appendChild(ta); ta.select();
  try { document.execCommand('copy'); done(); } catch (e) { toast('复制失败，请手动选择复制'); }
  ta.remove();
}

/* ================= 多选对齐 / 分布 ================= */
function openAlign() {
  const renderer = TopoApp.core.renderer;
  const ids = new Set(renderer.selectedNodes()); // selectedNodes() 返回数组，这里转 Set 供 has() 判断
  if (ids.size < 2) { toast('请先多选至少两台设备（Ctrl 点选 / Shift 框选）'); return; }
  const root = $('#modalRoot');
  const ov = document.createElement('div');
  ov.className = 'overlay';
  const acts = [
    ['left', '左对齐'], ['hcenter', '水平居中'], ['right', '右对齐'],
    ['top', '顶部对齐'], ['vcenter', '垂直居中'], ['bottom', '底部对齐'],
    ['hdist', '水平等距'], ['vdist', '垂直等距']
  ];
  ov.innerHTML = `
    <div class="modal" role="dialog" style="width:520px">
      <h3>对齐 / 分布（已选 ${ids.size} 台设备）</h3>
      <div class="m-sub">按当前相对位置对齐或等距分布，Ctrl+Z 可撤销</div>
      <div class="align-grid">
        ${acts.map(([k, lb]) => `<button type="button" class="tb" data-k="${k}">${lb}</button>`).join('')}
      </div>
      <div class="m-actions"><button type="button" class="tb" data-act="close">关闭</button></div>
    </div>`;
  root.appendChild(ov);
  ov.tabIndex = -1; ov.focus();
  const close = () => ov.remove();
  ov.addEventListener('pointerdown', (e) => { if (e.target === ov) close(); });
  ov.querySelector('[data-act=close]').onclick = close;
  ov.querySelectorAll('.align-grid .tb').forEach(btn => {
    btn.onclick = () => {
      const nodes = state.nodes.filter(n => ids.has(n.id));
      pushUndo();
      U.alignNodes(nodes, btn.dataset.k);
      renderer.setData(state.nodes, state.links, state.texts, state.regions);
      refreshAll(); saveGraph();
      toast('已执行「' + btn.textContent + '」');
      close();
    };
  });
  ov.addEventListener('keydown', (e) => { if (e.key === 'Escape') { e.stopPropagation(); close(); } });
}

/** 工程对比结果弹窗（复用：文件对比 / 备份库对比） */
function showProjectDiff(d, vsTitle, vsMeta) {
  const row = (items) => items.length ? items.map(x => `<div class="tt-r">· ${U.escHtml(x)}</div>`).join('') : '<div class="tt-r" style="color:var(--muted)">无</div>';
  const chg = d.changedNodes.length ? d.changedNodes.map(c => `<div class="tt-r">· ${U.escHtml(c.name)}：${U.escHtml(c.from.mgmt || '-')} → ${U.escHtml(c.to.mgmt || '-')}</div>`).join('') : '<div class="tt-r" style="color:var(--muted)">无</div>';
  const root = $('#modalRoot');
  const ov = document.createElement('div');
  ov.className = 'overlay';
  ov.innerHTML = `
    <div class="modal" role="dialog" style="width:560px">
      <h3>工程对比结果</h3>
      <div class="m-sub">当前工程 vs ${U.escHtml(vsTitle)}${vsMeta ? `（${U.escHtml(vsMeta)}）` : ''}</div>
      <div style="display:grid;grid-template-columns:1fr 1fr;gap:4px 18px;max-height:48vh;overflow:auto">
        <div><b style="color:var(--danger)">新增设备 ${d.addedNodes.length}</b>${row(d.addedNodes)}</div>
        <div><b style="color:var(--danger)">删除设备 ${d.removedNodes.length}</b>${row(d.removedNodes)}</div>
        <div><b>变更设备 ${d.changedNodes.length}</b>${chg}</div>
        <div><b style="color:var(--accent)">新增链路 ${d.addedLinks.length}</b>${row(d.addedLinks)}</div>
        <div><b style="color:var(--accent)">删除链路 ${d.removedLinks.length}</b>${row(d.removedLinks)}</div>
      </div>
      <div class="m-actions"><button type="button" class="tb" data-act="close">关闭</button></div>
    </div>`;
  root.appendChild(ov);
  ov.tabIndex = -1; ov.focus();
  const close = () => ov.remove();
  ov.addEventListener('pointerdown', (e) => { if (e.target === ov) close(); });
  ov.querySelector('[data-act=close]').onclick = close;
  ov.addEventListener('keydown', (e) => { if (e.key === 'Escape') { e.stopPropagation(); close(); } });
}

// 已抽出到 js/app-project.js（阶段 2）：工程对比


/* ================= 批量重命名 ================= */
function openRename() {
  const renderer = TopoApp.core.renderer;
  const ids = new Set(renderer.selectedNodes()); // selectedNodes() 返回数组，这里转 Set 供 size/has 判断
  const nodes = ids.size ? state.nodes.filter(n => ids.has(n.id)) : state.nodes;
  if (!nodes.length) { toast('画布为空，请先添加设备'); return; }
  const root = $('#modalRoot');
  const ov = document.createElement('div');
  ov.className = 'overlay';
  ov.innerHTML = `
    <div class="modal" role="dialog" style="width:520px">
      <h3>批量重命名（${nodes.length} 台设备）</h3>
      <div class="m-sub">${ids.size ? '对选中的设备' : '对全部设备'}统一加前缀/后缀，或按序号重命名；Ctrl+Z 可撤销</div>
      <div class="m-row"><label>方式</label>
        <select id="rnMode">
          <option value="keep">保留原名 + 前缀/后缀</option>
          <option value="number">按序号重命名</option>
        </select>
      </div>
      <div class="m-row"><label>前缀</label><input id="rnPrefix" type="text" placeholder="例如 接入-"/></div>
      <div class="m-row"><label>后缀</label><input id="rnSuffix" type="text" placeholder="例如 -主"/></div>
      <div class="m-row" id="rnNumRow" style="display:none">
        <label>起始序号</label><input id="rnStart" type="number" value="1" style="width:90px"/>
        <label>位数</label><input id="rnPad" type="number" value="2" style="width:70px"/>
      </div>
      <div class="m-sub" id="rnPrev"></div>
      <div class="m-actions">
        <button type="button" class="tb" data-act="cancel">取消</button>
        <button type="button" class="tb primary" data-act="apply">应用</button>
      </div>
    </div>`;
  root.appendChild(ov);
  ov.tabIndex = -1; ov.focus();
  const close = () => ov.remove();
  const prev = () => {
    const mode = ov.querySelector('#rnMode').value;
    const p = ov.querySelector('#rnPrefix').value, s = ov.querySelector('#rnSuffix').value;
    const start = Number(ov.querySelector('#rnStart').value || 1), pad = Number(ov.querySelector('#rnPad').value || 0);
    ov.querySelector('#rnNumRow').style.display = mode === 'number' ? '' : 'none';
    const sample = [...nodes].sort((a, b) => a.name.localeCompare(b.name, 'zh')).slice(0, 4);
    const names = [];
    sample.forEach((n, i) => {
      if (mode === 'number') names.push(p + String(start + i).padStart(pad, '0') + s);
      else names.push(p + n.name + s);
    });
    ov.querySelector('#rnPrev').textContent = '示例：' + names.join('、') + (nodes.length > 4 ? ' …' : '');
  };
  ['rnMode','rnPrefix','rnSuffix','rnStart','rnPad'].forEach(id2 => ov.querySelector('#'+id2).addEventListener('input', prev));
  ov.querySelector('#rnMode').addEventListener('change', prev);
  prev();
  ov.addEventListener('pointerdown', (e) => { if (e.target === ov) close(); });
  ov.querySelector('[data-act=cancel]').onclick = close;
  ov.querySelector('[data-act=apply]').onclick = () => {
    const mode = ov.querySelector('#rnMode').value;
    const prefix = ov.querySelector('#rnPrefix').value.trim();
    const suffix = ov.querySelector('#rnSuffix').value.trim();
    const start = Number(ov.querySelector('#rnStart').value || 1);
    const pad = Number(ov.querySelector('#rnPad').value || 0);
    pushUndo();
    U.renameNodes(nodes, { mode, prefix, suffix, start, pad });
    // 名称变化 → 宽度自适应（保持中心不变；手动缩放过的节点保持用户尺寸）
    for (const n of nodes) {
      if (n.sized) continue;
      const nw = U.nodeWidthForName(n.name);
      const dw = nw - n.w;
      if (dw) { n.w = nw; n.x -= dw / 2; }
    }
    close();
    renderer.setData(state.nodes, state.links, state.texts, state.regions);
    refreshAll(); saveGraph();
    toast('已重命名 ' + nodes.length + ' 台设备');
  };
  ov.addEventListener('keydown', (e) => { if (e.key === 'Escape') { e.stopPropagation(); close(); } });
}

// 已抽出到 js/app-project.js（阶段 2）：自动备份工程


// 已抽出到 js/app-project.js（阶段 2）：多图纸


// 已抽出到 js/app-project.js（阶段 2）：导出 / 导出图片


// 已抽出到 js/app-project.js（阶段 2）：工程文件保存/打开


// 已抽出到 js/app-project.js（阶段 2）：备份管理

/* ================= 设备自定义字段（编辑 ▾ 自定义字段…） =================
 * 字段定义（有哪些列）存本机 localStorage；字段值存节点 n.fields，随工程/图纸持久化。
 * 用途：编辑设备弹窗直接填、资产清单导出附加列、机柜 U 位视图按「机柜」分组按「U 位」摆放。 */
/** 生成「编辑/添加设备」弹窗里的自定义字段输入项（name 前缀 cf_ 便于回收集） */
function customFieldInputs(node) {
  return U.deviceFields().map(f => ({
    name: 'cf_' + f.key,
    label: f.label + (f.type === 'date' ? '（日期）' : ''),
    value: node ? U.getNodeField(node, f.key) : '',
    ph: f.key === 'rack' ? '例如 A01（机柜视图按它分组）' : (f.key === 'uPos' ? '例如 12 或 12-14' : '')
  }));
}
/** 从弹窗返回值里回收自定义字段（空值不落盘） */
function collectCustomFields(v) {
  const out = {};
  for (const f of U.deviceFields()) {
    const val = String(v['cf_' + f.key] == null ? '' : v['cf_' + f.key]).trim();
    if (val) out[f.key] = val.slice(0, 200);
  }
  return U.cleanNodeFields(out);
}
/** 「编辑 ▾ 自定义字段…」：增删改字段定义；已有节点的取值按 key 保留（删除定义不会删节点数据） */
function openCustomFields() {
  const root = $('#modalRoot');
  const ov = document.createElement('div');
  ov.className = 'overlay';
  const rowHtml = (f, i) => `<tr data-i="${i}">
      <td><input type="text" data-f="label" value="${U.escHtml(f.label)}" style="width:100%" spellcheck="false"/></td>
      <td><input type="text" data-f="key" value="${U.escHtml(f.key)}" style="width:100%" spellcheck="false"${f.custom ? '' : ' readonly title="内置字段键名不可改（资产清单/机柜视图按它取值）"'}/></td>
      <td><select data-f="type"><option value="text"${f.type !== 'date' ? ' selected' : ''}>文本</option><option value="date"${f.type === 'date' ? ' selected' : ''}>日期</option></select></td>
      <td><button type="button" class="tb nsv-mini-btn" data-del="${i}">删除</button></td>
    </tr>`;
  const builtin = new Set(U.DEFAULT_DEVICE_FIELDS.map(x => x.key));
  let list = U.deviceFields().map(f => ({ key: f.key, label: f.label, type: f.type, custom: !builtin.has(f.key) }));
  const render = () => {
    ov.querySelector('#cfBody').innerHTML = list.length
      ? list.map((f, i) => rowHtml(f, i)).join('')
      : '<tr><td colspan="4" style="color:var(--muted)">已无字段：至少保留一个才能记录设备属性。</td></tr>';
    ov.querySelectorAll('button[data-del]').forEach(b => {
      b.onclick = () => { list.splice(parseInt(b.dataset.del, 10), 1); render(); };
    });
  };
  ov.innerHTML = `
    <div class="modal" role="dialog" style="width:720px;height:74vh;display:flex;flex-direction:column">
      <h3>设备自定义字段</h3>
      <div class="m-sub">给设备加自有属性（内置 6 项：责任人 / 部门 / 资产编号 / 维保到期 / 机柜 / U 位）。字段值保存在工程里，随工程/图纸持久化，并作为<b>资产清单导出</b>的附加列；<b>机柜视图</b>按「机柜」分组、按「U 位」摆放（U 位支持 <code>12</code> 或 <code>12-14</code>）。<b>删除字段定义不会删除设备上已填的值</b>（重新加回同名字段即可恢复显示）。</div>
      <div style="flex:1;overflow:auto;border:1px solid var(--border);border-radius:8px;padding:6px 8px">
        <table class="nb-table" id="cfTable"><tr><th>显示名称</th><th>字段键（英文，导出/机柜视图按它取值）</th><th style="width:90px">类型</th><th style="width:70px"></th></tr><tbody id="cfBody"></tbody></table>
      </div>
      <div class="m-actions">
        <button type="button" class="tb" id="cfAdd">添加字段</button>
        <button type="button" class="tb" id="cfReset">恢复内置 6 项</button>
        <span style="flex:1"></span>
        <button type="button" class="tb primary" id="cfSave">保存</button>
        <button type="button" class="tb" data-act="close">关闭</button>
      </div>
    </div>`;
  root.appendChild(ov);
  ov.tabIndex = -1; ov.focus();
  const close = () => ov.remove();
  ov.addEventListener('pointerdown', (e) => { if (e.target === ov) close(); });
  ov.addEventListener('keydown', (e) => { if (e.key === 'Escape') { e.stopPropagation(); close(); } });
  ov.querySelector('[data-act=close]').onclick = close;
  render();
  ov.querySelector('#cfAdd').onclick = () => {
    if (list.length >= 24) { toast('字段数量上限 24 个'); return; }
    let n = 1;
    while (list.some(f => f.key === 'field' + n)) n++;
    list.push({ key: 'field' + n, label: '自定义字段' + n, type: 'text', custom: true });
    render();
    const inp = ov.querySelector('#cfBody tr:last-child input[data-f=label]');
    if (inp) inp.focus();
  };
  ov.querySelector('#cfReset').onclick = () => {
    list = U.DEFAULT_DEVICE_FIELDS.map(f => ({ key: f.key, label: f.label, type: f.type, custom: false }));
    render();
    toast('已恢复内置 6 项（设备上已填的值未动）');
  };
  ov.querySelector('#cfSave').onclick = () => {
    const rows = [...ov.querySelectorAll('#cfBody tr[data-i]')];
    const next = rows.map(tr => ({
      key: (tr.querySelector('input[data-f=key]').value || '').trim(),
      label: (tr.querySelector('input[data-f=label]').value || '').trim(),
      type: tr.querySelector('select[data-f=type]').value
    }));
    const clean = U.cleanDeviceFields(next);
    if (next.length && !clean.length) { toast('字段定义全部非法：键名只能是字母开头的英文/数字/下划线（≤32 字符）'); return; }
    if (clean.length < next.length) toast('已忽略 ' + (next.length - clean.length) + ' 个非法/重复字段（键名需字母开头、不许重复）');
    U.saveDeviceFields(clean);
    close();
    toast('已保存 ' + U.deviceFields().length + ' 个自定义字段（编辑设备即可填写）');
  };
}

// 已抽出到 js/app-misc.js（阶段 2）：openRackView（机柜 U 位视图）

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

/* ================= 复制 / 粘贴 / 全选 / 方向键微调 ================= */
let _topoCopyBuf = null; // 内部剪贴板：{nodes, links}（选中节点深拷贝 + 两端均在选中的内部连线）
function copySelection() {
  const renderer = TopoApp.core.renderer;
  const ids = renderer.selectedNodes();
  if (!ids.length) { toast('请先选中要复制的设备（可多选）'); return; }
  const idSet = new Set(ids);
  const nodes = state.nodes.filter(n => idSet.has(n.id)).map(n => U.clone(n));
  const links = state.links.filter(l => idSet.has(l.a) && idSet.has(l.b)).map(l => U.clone(l));
  _topoCopyBuf = { nodes, links };
  toast('已复制 ' + nodes.length + ' 台设备' + (links.length ? '（含 ' + links.length + ' 条内部连线）' : '') + '，Ctrl+V 粘贴');
}
function pasteClipboard() {
  const renderer = TopoApp.core.renderer;
  if (!_topoCopyBuf || !_topoCopyBuf.nodes.length) { toast('剪贴板里没有设备（先选中设备按 Ctrl+C）'); return; }
  pushUndo();
  const idMap = new Map();
  const names = new Set(state.nodes.map(n => String(n.name || '').toLowerCase()));
  const newIds = [];
  for (const n of _topoCopyBuf.nodes) {
    const nid = 'n' + Date.now().toString(36) + Math.random().toString(36).slice(2, 7);
    idMap.set(n.id, nid);
    let nm = String(n.name || '');
    if (names.has(nm.toLowerCase())) {
      // 副本、副本2、副本3……顺序递增（i 从 1 起探测，首份不带编号）
      let i = 1;
      while (names.has((nm + ' 副本' + (i > 1 ? i : '')).toLowerCase())) i++;
      nm = nm + ' 副本' + (i > 1 ? i : '');
    }
    names.add(nm.toLowerCase());
    state.nodes.push(Object.assign(U.clone(n), { id: nid, name: nm, x: (Number(n.x) || 0) + 24, y: (Number(n.y) || 0) + 24 }));
    newIds.push(nid);
  }
  for (const l of _topoCopyBuf.links) {
    const a = idMap.get(l.a), b = idMap.get(l.b);
    if (!a || !b) continue;
    state.links.push(Object.assign(U.clone(l), { id: 'l' + Date.now().toString(36) + Math.random().toString(36).slice(2, 7), a, b }));
  }
  renderer.setData(state.nodes, state.links, state.texts, state.regions);
  refreshAll();
  saveGraph();
  // 选中粘贴出来的那批（与多选框选同口径）：selIds 直接赋值不会触发高亮同步，
  // 必须补 _syncSelClass；state.sel 也要同步，否则 Delete 走旧选中删错目标
  renderer.selIds = new Set(newIds);
  renderer.sel = { kind: 'node', id: newIds[newIds.length - 1] };
  state.sel = { kind: 'node', id: newIds[newIds.length - 1] };
  renderer.selLinkIds.clear();
  renderer._syncSelClass();
  renderSelCard();
  refreshPanel();
  toast('已粘贴 ' + newIds.length + ' 台设备（偏移 24px，名称重复已加「副本」）');
}
function selectAllNodes() {
  const renderer = TopoApp.core.renderer;
  if (!state.nodes.length) return;
  // 隐藏的终端不进全选（不可见的选中会成为 Delete/批量编辑的暗目标）
  const vis = state.nodes.filter(n => !renderer.isNodeHidden(n));
  if (!vis.length) return;
  renderer.selIds = new Set(vis.map(n => n.id));
  renderer.sel = { kind: 'node', id: vis[vis.length - 1].id };
  state.sel = { kind: 'node', id: vis[vis.length - 1].id };
  renderer.selLinkIds.clear(); // 清后仍需 _syncSelClass，否则旧连线高亮残留
  renderer._syncSelClass();
  renderSelCard();
  refreshPanel();
}
/** 方向键微调选中设备：Arrow=1px、Shift+Arrow=10px；800ms 内的连续按键合并为一个撤销步骤 */
function nudgeSelection(key, step) {
  const renderer = TopoApp.core.renderer;
  const ids = renderer.selectedNodes();
  if (!ids.length) return;
  const dx = key === 'ArrowLeft' ? -step : key === 'ArrowRight' ? step : 0;
  const dy = key === 'ArrowUp' ? -step : key === 'ArrowDown' ? step : 0;
  const now = Date.now();
  if (!state._nudgePre || now - (state._nudgeAt || 0) > 800) state._nudgePre = snapshot();
  state._nudgeAt = now;
  const idSet = new Set(ids);
  for (const n of state.nodes) if (idSet.has(n.id)) { n.x += dx; n.y += dy; }
  renderer.updateSoon('geom'); // 连按微调走几何档（防碰撞求解不随每次按键跑），结算时全量精排
  saveGraph();
  clearTimeout(state._nudgeT);
  state._nudgeT = setTimeout(() => {
    const pre = state._nudgePre; state._nudgePre = null;
    // 快照页号须与当前页一致才入栈：定时器跨过切页/删页时丢弃，防止旧页快照污染新页撤销栈
    if (pre && pre.sheetIdx === state.sheetIdx) pushUndo(pre);
    renderer.update(); // 全量：连续微调期间的标注位置与区域计数在此一次性精排
  }, 800);
}
/** 结束方向键微调的合并等待（切页/删页/撤销重做前调用）：同页快照立即入栈（微调仍可撤销），跨页丢弃 */
function abortNudgeMerge() {
  clearTimeout(state._nudgeT);
  state._nudgeT = null;
  const pre = state._nudgePre;
  state._nudgePre = null;
  if (pre && pre.sheetIdx === state.sheetIdx) pushUndo(pre);
}

function deleteSelection() {
  const renderer = TopoApp.core.renderer;
  const { kind, id } = state.sel;
  if (kind === 'node' && renderer.selIds.size > 1) {
    deleteNodes(renderer.selectedNodes());
    return;
  }
  if (kind === 'link' && renderer.selLinkIds.size > 1) {
    deleteLinks(renderer.selectedLinks());
    return;
  }
  if (!id) return;
  if (kind === 'node') deleteNode(id);
  else if (kind === 'link') deleteLink(id);
  else if (kind === 'text') deleteText(id);
}

function deleteNodes(ids) {
  const renderer = TopoApp.core.renderer;
  const set = new Set(ids);
  const names = state.nodes.filter(n => set.has(n.id)).map(n => n.name);
  const removedLinks = state.links.filter(l => set.has(l.a) || set.has(l.b)).length;
  pushUndo();
  // 与单删同口径：批量删除也要停止后台监控并清理监控配置（含凭据），
  // 并随快照带走配置供撤销恢复——否则被删设备的采集任务仍在后台运行、继续写监控日志
  const cfgUndo = [];
  for (const id of set) {
    const cfg = state.monitorCfg[id];
    if (cfg) cfgUndo.push({ id, cfg: U.clone(cfg) });
    stopMonitorForNode(id);
    delete state.monitorCfg[id];
  }
  if (cfgUndo.length) state.undoStack[state.undoStack.length - 1].monitorCfgUndoList = cfgUndo;
  saveMonitorCfg().catch(() => {});
  // 连带删除的链路同步清故障标记（死 id 残留会污染图例计数与路径分析排除集）
  for (const l of state.links) if (set.has(l.a) || set.has(l.b)) state.downLinks.delete(l.id);
  state.links = state.links.filter(l => !set.has(l.a) && !set.has(l.b));
  state.nodes = state.nodes.filter(n => !set.has(n.id));
  renderer.setData(state.nodes, state.links, state.texts, state.regions);
  refreshAll();
  select(null, null);
  saveGraph();
  toast(`已删除 ${names.length} 台设备及 ${removedLinks} 条连线`);
}

function batchEditNodes() {
  const renderer = TopoApp.core.renderer;
  const ids = renderer.selectedNodes();
  if (!ids.length) return;
  openModal({
    title: `批量编辑（${ids.length} 台设备）`,
    sub: '留空的字段保持原值不变',
    fields: [
      { name: 'type', label: '设备类型', type: 'select', options: [['', '（保持不变）']].concat(U.typeList().map(t => [t.key, t.label])) },
      { name: 'mgmts', label: '管理地址', type: 'mgmts', value: [] },
      { name: 'model', label: '型号', ph: '留空不修改（如 S5720-28X-SI）' },
      { name: 'osver', label: '软件版本', ph: '留空不修改' },
      { name: 'vendor', label: '配置厂家', type: 'select', options: [['', '（保持不变）']].concat(Object.keys(U.DEPLOY_VENDORS).map(k => [k, U.DEPLOY_VENDORS[k].label])) },
      { name: 'web', label: '管理Web页URL', ph: '留空不修改' },
      { name: 'note', label: '备注', type: 'textarea', ph: '留空不修改' }
    ],
    submit: '应用',
    onSubmit: (v) => {
      pushUndo();
      const ms = Array.isArray(v.mgmts) ? v.mgmts : [];
      for (const id of ids) {
        const n = state.nodes.find(x => x.id === id);
        if (!n) continue;
        if (v.type) n.type = v.type;
        if (ms.length) U.setNodeMgmts(n, ms);
        if (String(v.model).trim()) n.model = String(v.model).trim().slice(0, 120);
        if (String(v.osver).trim()) n.osver = String(v.osver).trim().slice(0, 120);
        if (v.vendor) n.vendor = v.vendor;
        // 与单设备编辑同口径：过 normalizeWebUrl（自动补 http://、拒绝 javascript:/data: 等危险协议与限长）
        if (String(v.web).trim()) n.web = U.normalizeWebUrl(v.web) || '';
        if (String(v.note).trim()) n.note = String(v.note).trim();
        if (n.sized) continue; // 手动缩放过：高度保持用户尺寸
        const nh = U.nodeHeightFor(n);
        if (nh !== n.h) { const dh = nh - n.h; n.h = nh; n.y -= dh / 2; }
      }
      renderer.setData(state.nodes, state.links, state.texts, state.regions);
      refreshAll();
      // 保留多选，便于继续操作
      renderer.selIds = new Set(ids);
      renderer.sel = { kind: 'node', id: ids[ids.length - 1] };
      renderer._syncSelClass();
      state.sel = { kind: 'node', id: ids[ids.length - 1] };
      renderSelCard();
      saveGraph();
      toast(`已批量更新 ${ids.length} 台设备`);
    }
  });
}

function deleteLinks(ids) {
  const renderer = TopoApp.core.renderer;
  const set = new Set(ids);
  const removed = state.links.filter(l => set.has(l.id));
  pushUndo();
  state.links = state.links.filter(l => !set.has(l.id));
  for (const rl of removed) state.downLinks.delete(rl.id); // 故障标记随链路删除，防死 id 残留
  renderer.setData(state.nodes, state.links, state.texts, state.regions);
  refreshAll();
  select(null, null);
  saveGraph();
  toast(`已删除 ${removed.length} 条连线`);
}

function batchEditLinks() {
  const renderer = TopoApp.core.renderer;
  const ids = renderer.selectedLinks();
  if (!ids.length) return;
  openModal({
    title: `批量编辑连线（${ids.length} 条）`,
    sub: '留空的字段保持原值不变',
    fields: [
      { name: 'bw', label: '带宽 (Mbps)', ph: '留空不修改，例如 1000 / 10000' },
      { name: 'note', label: '备注', type: 'textarea', ph: '留空不修改' }
    ],
    submit: '应用',
    onSubmit: (v) => {
      pushUndo();
      for (const id of ids) {
        const l = state.links.find(x => x.id === id);
        if (!l) continue;
        if (String(v.bw).trim()) l.bw = U.normalizeBw(v.bw);
        if (String(v.note).trim()) l.note = String(v.note).trim();
      }
      renderer.setData(state.nodes, state.links, state.texts, state.regions);
      refreshAll();
      // 保留多选
      renderer.selLinkIds = new Set(ids);
      renderer.sel = { kind: 'link', id: ids[ids.length - 1] };
      renderer._syncSelClass();
      state.sel = { kind: 'link', id: ids[ids.length - 1] };
      renderSelCard();
      saveGraph();
      toast(`已批量更新 ${ids.length} 条连线`);
    }
  });
}

/** 批量设置/取消连线聚合组：同名聚合组（如 Eth-Trunk1）的平行链路视为一条逻辑链路，
 *  路径分析按成员带宽之和计算容量，拓扑校验不再提示平行链路；名称留空 = 取消聚合标记。 */
function batchLinkAgg(ids) {
  const renderer = TopoApp.core.renderer;
  const links = ids.map(id2 => state.links.find(x => x.id === id2)).filter(Boolean);
  if (!links.length) return;
  const allAgg = links.every(l => l.agg);
  openModal({
    title: allAgg ? `取消聚合标记（${links.length} 条连线）` : `设为链路聚合组（${links.length} 条连线）`,
    sub: '同一对设备之间同名聚合组的平行链路会合并计算带宽（路径分析），拓扑校验不再提示平行链路',
    fields: allAgg
      ? [{ name: 'confirm', label: '确认取消', type: 'select', options: [['1', '取消这些连线的聚合标记（保留其他字段）']] }]
      : [{ name: 'agg', label: '聚合组名称', ph: '如 Eth-Trunk1 / Port-Channel1（同一对设备间同名 = 同一组）' }],
    submit: allAgg ? '取消聚合' : '应用',
    onSubmit: (v) => {
      pushUndo();
      const name = allAgg ? '' : String(v.agg || '').trim().slice(0, 32);
      for (const l of links) l.agg = name;
      renderer.setData(state.nodes, state.links, state.texts, state.regions);
      refreshAll();
      saveGraph();
      toast(name ? `已把 ${links.length} 条连线加入聚合组「${name}」` : `已取消 ${links.length} 条连线的聚合标记`);
    }
  });
}

/* ================= 模式（添加连线 / 添加设备） ================= */
function setMode(mode, silent) {
  const renderer = TopoApp.core.renderer;
  const prev = state.mode;
  state.mode = mode;
  state.linkPick = null;
  $('#hintBar').classList.toggle('hidden', mode === 'normal');
  // 没有表格时进入放置/连线模式，直接收起空态遮罩，允许在空白画布上操作
  if (mode !== 'normal' && !state.nodes.length) {
    state.blank = true;
    $('#empty').classList.add('hidden');
  }
  renderer.allowDrag = mode === 'normal';
  // 工具栏按钮高亮显示模式状态
  const dEdit = $('#btnDropEdit');
  if (dEdit) dEdit.classList.toggle('mode-on', mode === 'link' || mode === 'place');
  if (mode === 'link') {
    setHint('连线模式：依次点击两台设备；Esc 或右键取消');
  } else if (mode === 'place') {
    setHint('放置模式：点击画布空白处放置设备；Esc 或右键取消');
  } else {
    select(null, null);
    clearTimeout(setHint._t); // 停掉倒计时循环：残留 tick 会在退出模式后继续改写已隐藏的提示条
    if (!silent && prev !== 'normal') toast(`已退出${prev === 'link' ? '连线' : '放置'}模式`);
  }
}

function setHint(msg) {
  const t0 = Date.now();
  const DUR = 3;
  const show = (left) => {
    $('#hintBar').innerHTML = `<span class="hb-txt">${U.escHtml(T(msg))}</span>${left == null ? '' : `<span class="hb-ct">${Math.max(left, 0)}s</span>`}<button class="hb-x" type="button" title="${U.escHtml(T('退出当前模式'))}">✕</button>`;
  };
  const render = () => {
    const left = DUR - Math.floor((Date.now() - t0) / 1000);
    if (left <= 0) {
      // 倒计时结束：模式仍激活则保留提示（去掉计时，模式提示不能自动消失——否则用户无感知
      // 连线/放置仍在生效）；非模式场景（当前无调用方）维持旧的自动隐藏
      if (state.mode !== 'normal') { show(null); return; }
      $('#hintBar').classList.add('hidden');
      return;
    }
    show(left);
    setHint._t = setTimeout(render, 500);
  };
  clearTimeout(setHint._t);
  $('#hintBar').classList.remove('hidden');
  render();
}

function handleModeClick(e, kind, id) {
  const renderer = TopoApp.core.renderer;
  if (kind === 'bg') {
    if (state.mode === 'place') {
      const w = renderer.toWorld(e.clientX, e.clientY);
      setMode('normal');
      addNodeAt(w.x, w.y);
    } else if (state.mode === 'link') {
      if (state.linkPick) {
        // 取消已选源节点，保持连线模式
        state.linkPick = null;
        renderer.clearSelect();
        setHint('连线模式：依次点击两台设备；Esc 或右键取消');
      } else {
        // 未选择任何节点时，点击空白退出连线模式
        setMode('normal');
      }
    }
    return;
  }
  if (kind !== 'node') return;
  if (state.mode === 'link') {
    if (!state.linkPick) {
      state.linkPick = id;
      renderer.flash('node', id);
      // 走 setHint 重新发起：直接改 textContent 会在 ≤500ms 后被倒计时 tick 用旧文案覆盖
      setHint('已选源设备，再点击目标设备（Esc 取消）');
    } else {
      const a = state.linkPick, b = id;
      if (a === b) { toast('不能连接到自身'); return; }
      setMode('normal');
      addLinkBetween(a, b);
    }
  }
}

/* ================= 显示开关 ================= */
function toggleLabels() {
  const renderer = TopoApp.core.renderer;
  state.showLabels = !state.showLabels;
  renderer.setShowLabels(state.showLabels);
  lsSet('nettopo.showLabels', state.showLabels ? '1' : '0');
  saveGraph();
  toast(state.showLabels ? '已显示链路标注' : '已隐藏链路标注');
}
/** 隐藏/显示终端设备（pc 类型叶子及其连线）：只作用于画布显示（不可点选/框选/不进适应视图），
 *  数据、面板列表与导出保持完整拓扑。开启时清掉选中中的终端，防 Delete 作用于不可见节点 */
function toggleHideTerminals() {
  const renderer = TopoApp.core.renderer;
  state.hideTerminals = !state.hideTerminals;
  renderer.setHideTerminals(state.hideTerminals);
  lsSet('nettopo.hideTerminals', state.hideTerminals ? '1' : '0');
  if (state.hideTerminals) {
    let dropped = 0;
    for (const id of [...renderer.selIds]) {
      const n = state.nodes.find(x => x.id === id);
      if (renderer.isNodeHidden(n)) { renderer.selIds.delete(id); dropped++; }
    }
    if (dropped) {
      if (!renderer.selIds.size) { renderer.sel = { kind: null, id: null }; state.sel = { kind: null, id: null }; }
      renderer._syncSelClass();
      renderSelCard();
      refreshPanel();
    }
  }
  saveGraph();
  const cnt = state.nodes.filter(n => n.type === 'pc').length;
  toast(state.hideTerminals ? ('已隐藏终端设备 ' + cnt + ' 台（画布聚焦网络层，数据不受影响）') : '已显示终端设备');
}
function toggleSubnets() {
  const renderer = TopoApp.core.renderer;
  state.showSubnets = !state.showSubnets;
  renderer.setSubnetView(state.showSubnets, state.subnetNames);
  lsSet('nettopo.showSubnets', state.showSubnets ? '1' : '0');
  saveGraph();
  updateLegend();
  toast(state.showSubnets ? '已显示子网分组' : '已隐藏子网分组');
}

/** 规划态视图：all 全部 / plan 仅规划中 / actual 仅现状（不影响工程数据，只影响画布显示） */
function setPlanView(v) {
  const renderer = TopoApp.core.renderer;
  const val = (v === 'plan' || v === 'actual') ? v : 'all';
  state.planView = val;
  renderer.planView = val;
  try { localStorage.setItem('nettopo.planView', val); } catch (e) { /* ignore */ }
  renderer.update();
  toast(val === 'plan' ? '仅显示规划中的设备与链路' : (val === 'actual' ? '仅显示现状设备与链路' : '已显示全部（规划 + 现状）'));
}

/** 标记 / 取消「规划中」：规划态数据随工程保存，规划核对据此列出待核对项 */
function togglePlan(kind, id) {
  const renderer = TopoApp.core.renderer;
  pushUndo();
  const obj = kind === 'node' ? state.nodes.find(x => x.id === id) : state.links.find(x => x.id === id);
  if (!obj) return;
  obj.plan = !obj.plan;
  renderer.setData(state.nodes, state.links, state.texts, state.regions);
  refreshAll();
  saveGraph();
  toast(obj.plan ? '已标记为规划中（画布琥珀色虚线）' : '已取消规划标记');
}

/* ================= 监控大屏模式 ================= */
/* 值班室大屏：全屏隐藏工具界面，拓扑适应视图（多图纸自动轮播）、顶部页名 + 大字时钟 + 在线统计、
 * 底部最近事件横向滚动；链路监测着色与设备状态徽标沿用画布当前状态。Esc 或按钮退出。
 * 浏览器直接打开也可用（全屏 API 通用），监控数据仅桌面版有（无桥时统计与事件条显示降级文案）。 */
let dashState = null;
function openDashboard() {
  const renderer = TopoApp.core.renderer;
  if (dashState) return;
  document.body.classList.add('dashboard');
  const bar = document.createElement('div');
  bar.id = 'dashBar';
  bar.innerHTML = `
    <div class="dash-left"><span class="dash-app">NetTopo 值班大屏</span><span id="dashPage"></span></div>
    <div class="dash-clock" id="dashClock"></div>
    <div class="dash-right">
      <span id="dashStat" class="dash-stat"></span>
      <button type="button" class="tb" id="dashExit" title="退出大屏（Esc）">退出大屏</button>
    </div>`;
  const feed = document.createElement('div');
  feed.id = 'dashFeed';
  feed.innerHTML = '<div class="dash-feed-inner" id="dashFeedInner"><span class="dash-feed-item">事件时间线加载中…</span></div>';
  document.body.appendChild(bar);
  document.body.appendChild(feed);
  const pageEl = $('#dashPage'), clockEl = $('#dashClock'), statEl = $('#dashStat'), feedEl = $('#dashFeedInner');
  const curPageName = () => {
    const s = state.sheets[state.sheetIdx];
    return s && s.name ? s.name : '当前图纸';
  };
  const tick = () => {
    const d = new Date();
    const p2 = (n) => String(n).padStart(2, '0');
    clockEl.textContent = `${d.getFullYear()}-${p2(d.getMonth() + 1)}-${p2(d.getDate())} 周${'日一二三四五六'[d.getDay()]} ${p2(d.getHours())}:${p2(d.getMinutes())}:${p2(d.getSeconds())}`;
    pageEl.textContent = curPageName() + `（${state.nodes.length} 台设备）`;
  };
  const refreshFeed = async () => {
    if (!(window.topoMonitor && window.topoMonitor.overview)) {
      statEl.textContent = '';
      feedEl.innerHTML = '<span class="dash-feed-item">监控数据需桌面版（Electron）环境；拓扑视图照常展示</span>';
      return;
    }
    try {
      const r = await window.topoMonitor.overview();
      if (!r || !r.ok) return;
      const jobs = r.jobs || [];
      const off = jobs.filter(j => j.probeOk === false).length;
      const alert = jobs.filter(j => !!j.alert).length;
      const linksDown = (r.links || []).filter(l => l.state === 'down').length;
      statEl.innerHTML =
        `<span class="${off ? 'ds-bad' : 'ds-ok'}">离线 ${off}</span>` +
        `<span class="${alert ? 'ds-warn' : ''}">告警中 ${alert}</span>` +
        `<span class="${linksDown ? 'ds-bad' : ''}">链路中断 ${linksDown}</span>` +
        `<span>未确认事件 ${(r.unacked || 0)}</span>`;
      const evs = (r.events || []).slice(0, 14);
      const seg = evs.map(e => {
        const lv = (e.level && alertLevelRank(e.level) >= 1) ? e.level : '';
        const t = U.fmtDateTime(new Date(e.ts)).slice(11, 19);
        return `<span class="dash-feed-item${lv ? ' lv-' + U.escHtml(lv) : ''}">${U.escHtml(t)}　${U.escHtml(e.name || e.deviceId || '?')}　${U.escHtml(String(e.detail || '').slice(0, 80))}</span>`;
      }).join('<span class="dash-sep">◆</span>');
      // 内容渲染两遍：单份事件在长屏上稀疏，复制拼接加密滚条；滚动位移取元素自身宽度（两份计），仍无缝循环
      feedEl.innerHTML = evs.length ? seg + '<span class="dash-sep">◆</span>' + seg : '<span class="dash-feed-item">暂无事件</span>';
    } catch (e) { /* 桥异常保持上一次内容 */ }
  };
  tick();
  refreshFeed();
  const clockTimer = setInterval(tick, 1000);
  const feedTimer = setInterval(refreshFeed, 30000);
  // 多图纸轮播：每 15 秒切下一张并适应视图（单页不轮播）；撤销栈按页独立，轮播切页天然不清栈
  const rotTimer = state.sheets.length > 1 ? setInterval(() => {
    switchSheet((state.sheetIdx + 1) % state.sheets.length);
    renderer.fit();
  }, 15000) : null;
  const escHandler = (e) => {
    if (e.key === 'Escape') { e.stopPropagation(); closeDashboard(); }
  };
  document.addEventListener('keydown', escHandler, true);
  const exitBtn = $('#dashExit');
  if (exitBtn) exitBtn.onclick = closeDashboard;
  dashState = { clockTimer, feedTimer, rotTimer, escHandler };
  // 进入全屏 + 布局变化后的重适配（全屏尺寸与窗口不同，svg 需按新视口取景）
  try { document.documentElement.requestFullscreen().catch(() => { /* 浏览器拒绝全屏（如无手势）时仅铺满窗口 */ }); } catch (e) { /* ignore */ }
  setTimeout(() => renderer.fit(), 350);
}
function closeDashboard() {
  const renderer = TopoApp.core.renderer;
  if (!dashState) return;
  document.body.classList.remove('dashboard');
  clearInterval(dashState.clockTimer);
  clearInterval(dashState.feedTimer);
  if (dashState.rotTimer) clearInterval(dashState.rotTimer);
  document.removeEventListener('keydown', dashState.escHandler, true);
  dashState = null;
  const bar = $('#dashBar'), feed = $('#dashFeed');
  if (bar) bar.remove();
  if (feed) feed.remove();
  if (document.fullscreenElement) { try { document.exitFullscreen().catch(() => { /* ignore */ }); } catch (e) { /* ignore */ } }
  setTimeout(() => renderer.fit(), 350);
}

/* ================= 链路故障模拟 ================= */
function toggleLinkDown(id) {
  const renderer = TopoApp.core.renderer;
  pushUndo(); // 故障标记参与撤销（快照包含 downLinks）
  if (state.downLinks.has(id)) state.downLinks.delete(id); else state.downLinks.add(id);
  renderer.setDownLinks(state.downLinks);
  saveGraph();
  updateLegend();
  const down = state.downLinks.has(id);
  toast(down ? '已标记链路故障（红色虚线，路径分析将绕行）' : '已恢复链路');
}
function clearDownLinks() {
  const renderer = TopoApp.core.renderer;
  if (!state.downLinks.size) { toast('当前没有故障标记'); return; }
  pushUndo(); // 故障标记参与撤销
  state.downLinks.clear();
  renderer.setDownLinks(state.downLinks);
  saveGraph();
  updateLegend();
  toast('已清除全部故障标记');
}
function clearPathHl() {
  const renderer = TopoApp.core.renderer;
  if (!renderer.pathHl) { toast('当前没有路径高亮'); return; }
  renderer.clearPath();
  toast('已清除路径高亮');
}

TopoApp.features.edit = { openTemplatePicker, addTemplateDevice, openAlign, showProjectDiff, openRename, customFieldInputs, collectCustomFields, openCustomFields, addTextAt, editText, deleteText, addRegionAt, editRegion, copySelection, pasteClipboard, selectAllNodes, nudgeSelection, abortNudgeMerge, deleteSelection, deleteNodes, batchEditNodes, deleteLinks, batchEditLinks, batchLinkAgg, setMode, handleModeClick, setHint, toggleLabels, toggleHideTerminals, toggleSubnets, setPlanView, togglePlan, openDashboard, closeDashboard, toggleLinkDown, clearDownLinks, clearPathHl, editNode, deleteNode, addNodeAt, addLinkBetween, editLink, openLinkDialog, deleteLink, fallbackCopy };
Object.assign(TopoApp.fns, TopoApp.features.edit);
})();
