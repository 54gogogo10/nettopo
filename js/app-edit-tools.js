// @ts-check
/* ============================================================
 * NetTopo app-edit-tools.js —— 设备模板、对齐、重命名、自定义字段与工程对比展示
 * 阶段 4 从 app-edit.js 拆出；依赖 app-core.js 的共享状态与晚绑定桥。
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
    const start = Number(ov.querySelector('#rnStart').value || 1), pad = Math.max(0, Math.min(12, Math.floor(Number(ov.querySelector('#rnPad').value || 0))));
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
    // 位数上限 12：超大值会让 padStart 抛 RangeError（Invalid string length）并卡死弹窗
    const pad = Math.max(0, Math.min(12, Math.floor(Number(ov.querySelector('#rnPad').value || 0))));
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

TopoApp.features.editTools = { openTemplatePicker, addTemplateDevice, fallbackCopy, openAlign, showProjectDiff, openRename, customFieldInputs, collectCustomFields, openCustomFields };
Object.assign(TopoApp.fns, TopoApp.features.editTools);
})();
