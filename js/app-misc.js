// @ts-check
/* ============================================================
 * NetTopo app-misc.js —— 机柜视图、设备类型管理、帮助/关于与在线升级
 * 阶段 2 从 app.js 抽出；依赖 app-core.js 的共享状态与晚绑定桥。
 * ============================================================ */
(function () {
'use strict';
const { U, $, $$, T, state } = TopoApp.core;
// 仍留在 app.js 的公共函数：晚绑定，调用时再解析（见 app-core.js 的 late 代理）
const { allSheetNodes, confirmBox, pushUndo, refreshAll, saveGraph, snapshot, toast, openModal } = TopoApp.late;

/** 「编辑 ▾ 机柜视图…」：按「机柜」字段分组的 U 位立面图 + 占用表导出 */
function openRackView() {
  const UH_KEY = 'nettopo.rackU';
  const uH = (function () { const n = parseInt(localStorage.getItem(UH_KEY), 10); return (n >= 1 && n <= 60) ? n : 42; })();
  const root = $('#modalRoot');
  const ov = /** @type {any} */ (document.createElement('div'));
  ov.className = 'overlay';
  ov.innerHTML = `
    <div class="modal" role="dialog" style="width:1080px;height:86vh;display:flex;flex-direction:column">
      <h3>机柜 U 位视图</h3>
      <div class="m-sub">按设备自定义字段「<b>机柜</b>」分组、按「<b>U 位</b>」摆放（U 位支持 <code>12</code> 或 <code>12-14</code>；U1 在最下方）。U 位重叠时该位置只画先声明的那台并标 <b style="color:var(--danger)">⚠</b>（悬浮看与谁重叠），顶部摘要给出重叠处数；缺机柜或 U 位的设备列在下方「未上架」。字段值在「编辑 ▾ 自定义字段…」里定义、在「编辑设备」里填写。</div>
      <div class="frow" style="display:flex;gap:8px;align-items:center;margin:0 0 4px">
        <div class="frow" style="margin:0"><label>机柜高度</label>
          <select id="rvU">${[12, 18, 22, 24, 27, 32, 36, 42, 45, 47].map(n => `<option value="${n}"${n === uH ? ' selected' : ''}>${n}U</option>`).join('')}</select>
        </div>
        <div class="frow" style="margin:0"><label>机柜字段</label><input id="rvRackKey" type="text" value="rack" style="width:80px" spellcheck="false"/></div>
        <div class="frow" style="margin:0"><label>U 位字段</label><input id="rvUKey" type="text" value="uPos" style="width:80px" spellcheck="false"/></div>
        <button type="button" class="tb" id="rvCsv">导出占用表 CSV</button>
        <button type="button" class="tb" id="rvSvg">导出全部机柜 SVG</button>
        <span id="rvHint" class="m-sub" style="margin:0;flex:1"></span>
      </div>
      <div id="rvBody" style="flex:1;overflow:auto;border-top:1px solid var(--border);padding-top:6px"></div>
      <div class="m-actions"><span class="m-sub" style="margin:0;flex:1">提示：SVG 为矢量图，可直接插入交付文档或打印张贴。</span><button type="button" class="tb" data-act="close">关闭</button></div>
    </div>`;
  root.appendChild(ov);
  ov.tabIndex = -1; ov.focus();
  const close = () => ov.remove();
  ov.addEventListener('pointerdown', (e) => { if (e.target === ov) close(); });
  ov.addEventListener('keydown', (e) => { if (e.key === 'Escape') { e.stopPropagation(); close(); } });
  ov.querySelector('[data-act=close]').onclick = close;
  const bodyEl = ov.querySelector('#rvBody'), hintEl = ov.querySelector('#rvHint');
  const uEl = ov.querySelector('#rvU'), rackKeyEl = ov.querySelector('#rvRackKey'), uKeyEl = ov.querySelector('#rvUKey');
  let data = null;
  const build = () => {
    const height = parseInt(uEl.value, 10) || 42;
    try { localStorage.setItem(UH_KEY, String(height)); } catch (e) { /* ignore */ }
    data = U.buildRackView(state.nodes, { uHeight: height, rackField: rackKeyEl.value.trim() || 'rack', uField: uKeyEl.value.trim() || 'uPos' });
    render();
  };
  const render = () => {
    if (!data) return;
    const rv = data;
    hintEl.innerHTML = rv.racks.length
      ? ('机柜 <b>' + rv.racks.length + '</b> 个 · 上架设备 <b>' + rv.racks.reduce((a, r) => a + r.devices, 0) + '</b> 台'
        + (rv.conflicts ? ' · <b style="color:var(--danger)">' + rv.conflicts + ' 处 U 位重叠</b>' : '')
        + (rv.unplaced.length ? ' · <b style="color:#f59e0b">' + rv.unplaced.length + ' 台未上架</b>' : ''))
      : '没有设备填写了「机柜」+「U 位」：先在「编辑设备」里填写这两个字段。';
    if (!rv.racks.length) {
      bodyEl.innerHTML = '<div class="bk-empty">没有可展示的机柜。已填字段的设备：'
        + U.escHtml(state.nodes.filter(n => U.getNodeField(n, rackKeyEl.value.trim() || 'rack') || U.getNodeField(n, uKeyEl.value.trim() || 'uPos')).map(n => n.name).join('、') || '无')
        + '</div>';
      return;
    }
    const cols = rv.racks.map(r => {
      const cells = [];
      const byU = new Map();     // u → 声明该 U 的槽位（升序：U 位小的先）
      for (const s of r.slots) for (let u = s.u; u < s.u + s.span && u <= r.uHeight; u++) {
        if (!byU.has(u)) byU.set(u, []);
        byU.get(u).push(s);
      }
      const claimed = new Set();  // 已由上面的多 U 设备块覆盖的 U，避免同一设备被重复渲染
      for (let u = r.uHeight; u >= 1; u--) {
        if (claimed.has(u)) continue;
        const arr = byU.get(u) || [];
        if (!arr.length) { cells.push('<div class="rv-u"><span class="rv-n">' + u + 'U</span></div>'); continue; }
        const s = arr[0];
        // 重叠判据：该 U 被多个槽位声明，或该槽位自身被算出冲突（两种都要标红）
        const others = arr.slice(1).map(x => x.node.name).concat(s.conflicts || []);
        const bad = others.length > 0;
        const n = s.node;
        const color = (U.getType(n.type) || {}).c1 || '#8fa0b8'; // getType 返回 c1/c2/stroke，没有 color 字段
        for (let k = u; k > u - s.span && k >= 1; k--) claimed.add(k);
        cells.push('<div class="rv-u rv-filled' + (bad ? ' rv-bad' : '') + '" style="height:' + (22 * s.span) + 'px" title="' + U.escHtml(n.name + '（' + ((U.getType(n.type) || {}).label || '') + '）' + (n.model ? ' · ' + n.model : '') + (bad ? ' · U 位与 ' + [...new Set(others)].join('、') + ' 重叠' : '')) + '">'
          + '<span class="rv-n">' + (s.span > 1 ? (s.u + '-' + (s.u + s.span - 1)) + 'U' : s.u + 'U') + '</span>'
          + '<span class="rv-dev" style="border-left-color:' + U.escHtml(color) + '">' + U.escHtml(n.name) + (bad ? ' ⚠' : '') + '</span>'
          + '</div>');
      }
      return '<div class="rv-rack"><div class="rv-hd"><b>' + U.escHtml(r.name) + '</b><span class="m-sub">' + r.devices + ' 台 · 已用 ' + r.used + 'U / 空 ' + r.free + 'U（' + r.occupancy + '%）</span></div><div class="rv-body">' + cells.join('') + '</div></div>';
    }).join('');
    const un = rv.unplaced.length
      ? '<div class="bk-empty" style="color:#f59e0b">未上架（缺机柜或 U 位）：' + U.escHtml(rv.unplaced.map(n => n.name).join('、')) + '</div>'
      : '';
    bodyEl.innerHTML = '<div class="rv-wrap">' + cols + '</div>' + un;
  };
  uEl.onchange = build;
  rackKeyEl.onchange = build;
  uKeyEl.onchange = build;
  ov.querySelector('#rvCsv').onclick = () => {
    if (!data) return;
    const rows = [['机柜', 'U 位', '跨度', '设备', '类型', '型号', '软件版本', '管理地址', '责任人', '资产编号', '重叠']];
    const owner = U.deviceFields().some(f => f.key === 'owner') ? 'owner' : '';
    const asset = U.deviceFields().some(f => f.key === 'asset') ? 'asset' : '';
    for (const r of data.racks) {
      for (const s of r.slots) {
        const n = s.node;
        rows.push([r.name, String(s.u), String(s.span), String(n.name || ''), (U.getType(n.type) || {}).label || '',
          String(n.model || ''), String(n.osver || ''), U.nodeMgmts(n).join(' / '),
          owner ? U.getNodeField(n, owner) : '', asset ? U.getNodeField(n, asset) : '', (s.conflicts || []).join('、')]);
      }
    }
    for (const n of data.unplaced) rows.push(['（未上架）', '', '', String(n.name || ''), (U.getType(n.type) || {}).label || '', String(n.model || ''), String(n.osver || ''), U.nodeMgmts(n).join(' / '), '', '', '']);
    U.download('机柜占用_' + U.fmtDate() + '.csv', new Blob([U.buildCSV(rows)], { type: 'text/csv;charset=utf-8' }));
    toast('已导出机柜占用表 CSV（' + (rows.length - 1) + ' 行）');
  };
  ov.querySelector('#rvSvg').onclick = () => {
    if (!data || !data.racks.length) { toast('没有可导出的机柜'); return; }
    if (data.racks.length === 1) {
      U.download('机柜_' + String(data.racks[0].name).replace(/[\\/:*?"<>|]/g, '_') + '_' + U.fmtDate() + '.svg',
        new Blob([U.buildRackSvg(data.racks[0], { title: '机柜立面' })], { type: 'image/svg+xml;charset=utf-8' }));
      toast('已导出机柜立面 SVG');
      return;
    }
    // 多机柜：横向拼接为一个 SVG（每柜一列）
    const parts = data.racks.map((r, i) => {
      const one = U.buildRackSvg(r, { title: '机柜立面', width: 380 });
      const inner = one.replace(/^<svg[^>]*>/, '').replace(/<\/svg>$/, '');
      const w = 380, h = (parseInt(/height="(\d+)"/.exec(one)[1], 10) || 600);
      return { inner, w, h, x: i * w, y: 0 };
    });
    const totalW = parts.reduce((a, p) => a + p.w, 0);
    const maxH = Math.max.apply(null, parts.map(p => p.h));
    const svg = '<svg xmlns="http://www.w3.org/2000/svg" width="' + totalW + '" height="' + maxH + '" viewBox="0 0 ' + totalW + ' ' + maxH + '">'
      + '<rect width="' + totalW + '" height="' + maxH + '" fill="#ffffff"/>'
      + parts.map(p => '<g transform="translate(' + p.x + ' ' + p.y + ')">' + p.inner + '</g>').join('')
      + '</svg>';
    U.download('机柜立面_' + U.fmtDate() + '.svg', new Blob([svg], { type: 'image/svg+xml;charset=utf-8' }));
    toast('已导出 ' + data.racks.length + ' 个机柜的立面 SVG');
  };
  build();
}

/* ================= 设备 / 连线 增删改 ================= */

/* ================= 设备类型管理 ================= */
function openTypeManager() {
  const renderer = TopoApp.core.renderer;
  const root = $('#modalRoot');
  const ov = /** @type {any} */ (document.createElement('div'));
  ov.className = 'overlay';
  ov.innerHTML = `
    <div class="modal" style="width:540px">
      <h3>设备类型管理</h3>
      <div class="m-sub">内置与自定义类型均可<b>修改颜色</b>、<b>上传设备图片</b>（拓扑中以图片显示）；数据保存在本机浏览器中</div>
      <div class="help-body">
        <h4>内置类型</h4>
        <div id="tmBuiltin"></div>
        <h4>自定义类型</h4>
        <div id="tmCustom"></div>
        <h4>添加自定义类型</h4>
        <div class="frow"><label>类型名称 <span class="req">*</span></label><input id="tmName" placeholder="例如：出口防火墙、核心存储…"/></div>
        <div class="frow"><label>设备图片（可选）</label>
          <input type="file" id="tmFile" accept="image/*"/>
          <div class="hint2">上传后自动压缩为 96×96，用于拓扑中的设备图标；也可在下方列表中为任意类型单独上传</div>
        </div>
      </div>
      <div class="m-actions">
        <button class="tb" data-act="close">关闭</button>
        <button class="tb primary" id="tmAdd">添加类型</button>
      </div>
    </div>`;
  root.appendChild(ov);

  const builtinEl = ov.querySelector('#tmBuiltin');
  const customEl = ov.querySelector('#tmCustom');
  // 行内图片上传：共享一个隐藏 file input
  const rowFile = /** @type {any} */ (document.createElement('input'));
  rowFile.type = 'file';
  rowFile.accept = 'image/*';
  rowFile.style.display = 'none';
  ov.appendChild(rowFile);
  let rowFileKey = null;

  const afterChange = () => {
    renderer.setData(state.nodes, state.links, state.texts, state.regions);
    refreshAll();
    render();
    saveGraph(); // 删除类型会把使用该类型的节点改为 other，属图数据变更须落盘
  };

  const rowHtml = (t, isCustom) => {
    const c = U.getType(t.key);
    const thumb = c.img
      ? `<img class="tm-thumb" src="${U.escHtml(c.img)}" alt=""/>`
      : `<span class="dot" style="background:${c.c1};width:26px;height:26px;border-radius:7px"></span>`;
    return `
      <div class="tm-row" data-key="${t.key}">
        ${thumb}
        <span class="tm-label">${U.escHtml(t.label)}${isCustom ? '' : '<span class="tm-tag">内置</span>'}</span>
        <input type="color" class="tm-color" value="${c.c1}" title="修改颜色"/>
        <button class="tb" data-act="img" title="上传设备图片">图片</button>
        ${c.img ? '<button class="tb" data-act="clr-img" title="清除图片">清除图</button>' : ''}
        ${isCustom ? `<button class="tb danger" data-act="del" title="删除该类型（已使用该类型的设备将变为「其他」）">删除</button>` : ''}
      </div>`;
  };

  const render = () => {
    builtinEl.innerHTML = U.TYPE_ORDER.map(k => rowHtml({ key: k, label: U.TYPES[k].label }, false)).join('');
    customEl.innerHTML = U.customTypes.length
      ? U.customTypes.map(t => rowHtml(t, true)).join('')
      : '<div class="list-empty">尚未添加自定义类型</div>';
    $$('.tm-row', builtinEl).concat($$('.tm-row', customEl)).forEach(row => {
      const key = row.getAttribute('data-key');
      row.querySelector('[data-act=img]').addEventListener('click', () => {
        rowFileKey = key;
        rowFile.click();
      });
      const clr = row.querySelector('[data-act=clr-img]');
      if (clr) clr.addEventListener('click', () => {
        U.setTypeImage(key, '');
        afterChange();
      });
      // 取色器拖动：数据即时生效（写覆盖表，导出 SVG/后续视图读到新色），但不触发 afterChange
      // 全量重建——大拓扑上每拖一像素 setData + 刷新面板会明显卡顿；画布视觉只改 defs 渐变 stop，
      // 松手（change）统一走 afterChange 重建（修正描边色、持久化、刷新面板）
      const colorInp = row.querySelector('.tm-color');
      colorInp.addEventListener('input', (e) => {
        const c = String(e.target.value || '');
        if (!/^#[0-9a-fA-F]{6}$/.test(c)) return;
        U.setTypeColor(key, c);
        for (const st of document.querySelectorAll('#g-' + key + ' stop')) st.setAttribute('stop-color', c);
      });
      colorInp.addEventListener('change', (e) => {
        U.setTypeColor(key, e.target.value);
        afterChange();
      });
      const del = row.querySelector('[data-act=del]');
      if (del) del.addEventListener('click', () => {
        confirmBox(`删除类型「${U.customTypes.find(t => t.key === key).label}」？`).then(ok => {
          if (!ok) return;
          // 节点 type 重写是图数据变更，必须可撤销；类型定义本身存本机（改色/改图同不入栈），
          // 但撤销若只回节点 type 会指向已删类型（悬空 key）——快照额外携带类型定义副本一并还原
          const snap = snapshot();
          snap.customTypesUndo = { customTypes: U.clone(U.customTypes), overrides: U.clone(U.typeOverrides) };
          pushUndo(snap);
          U.removeCustomType(key);
          // 跨全部页重写：只改当前页会让其他页节点的 type 悬空，切页后渐变引用失效
          // （_buildDefs 只为现存类型生成渐变）节点卡片无底色，且悬空 key 随 saveGraph 持久化
          for (const n of allSheetNodes()) {
            if (n.type === key) { n.type = 'other'; }
          }
          afterChange();
        });
      });
    });
  };

  rowFile.addEventListener('change', async () => {
    const f = rowFile.files[0];
    rowFile.value = '';
    if (!f || !rowFileKey) return;
    try {
      const img = await U.imageToDataURL(f);
      U.setTypeImage(rowFileKey, img);
      toast(`已为类型设置图片`);
      afterChange();
    } catch (e) { toast('图片读取失败：' + e.message); }
  });

  ov.querySelector('#tmAdd').addEventListener('click', async () => {
    const name = ov.querySelector('#tmName').value.trim();
    if (!name) { toast('请输入类型名称'); return; }
    if (U.typeList().some(t => t.label === name)) { toast('该类型名称已存在'); return; }
    const file = ov.querySelector('#tmFile').files[0];
    let img = '';
    if (file) {
      try { img = await U.imageToDataURL(file); }
      catch (e) { toast('图片读取失败：' + e.message); return; }
    }
    U.addCustomType(name, img);
    afterChange();
    ov.querySelector('#tmName').value = '';
    ov.querySelector('#tmFile').value = '';
    toast(`已添加类型「${name}」`);
  });

  ov.querySelector('[data-act=close]').addEventListener('click', () => ov.remove());
  ov.addEventListener('pointerdown', (e) => { if (e.target === ov) ov.remove(); });
  ov.addEventListener('keydown', (e) => {
    if (e.key === 'Escape') { e.stopPropagation(); ov.remove(); }
  });
  render();
  setTimeout(() => ov.querySelector('#tmName').focus(), 30);
}

/* ================= 帮助 ================= */
function openHelp() {
  openModal({
    title: '使用帮助',
    submit: '知道了',
    onSubmit: () => {},
    fields: []
  });
  const ov = $('#modalRoot').lastElementChild;
  const modal = ov.querySelector('.modal');
  modal.style.width = '700px';
  // 插到 m-actions 之前而不是替换 form 内容：整体替换会把「知道了/取消」按钮连同监听一起抹掉
  const form = ov.querySelector('form');
  const body = /** @type {any} */ (document.createElement('div'));
  body.innerHTML = `
  <div class="help-body">
    <h4>① 快速开始</h4>
    <ul>
      <li><b>「文件 ▾ 导入表格…」</b>——选择连线关系表（CSV / Excel / TXT），自动生成拓扑</li>
      <li><b>「文件 ▾ 从邻居表导入（LLDP/CDP）…」</b>——粘贴或自动采集设备邻居表，自动生成拓扑（见③）</li>
      <li><b>「文件 ▾ 拓扑自动发现…」</b>——从种子设备递归下钻测绘整片网络（见③b）</li>
      <li><b>「文件 ▾ 载入示例拓扑」</b>——体验内置数据；<b>「文件 ▾ 新建空白画布」</b>——直接手动画</li>
      <li>导入后自动布局：拖拽调整位置、双击编辑、右键更多操作，<kbd>Ctrl+Z</kbd> / <kbd>Ctrl+Y</kbd> 撤销重做</li>
    </ul>
    <h4>② 表格格式（导入）</h4>
    <table>
      <tr><th>中文表头</th><th>英文表头</th><th>说明</th></tr>
      <tr><td>源设备 / 设备A / 设备1</td><td>source / device_a</td><td>必填</td></tr>
      <tr><td>源接口 / 接口A</td><td>source_interface</td><td>可选</td></tr>
      <tr><td>源IP / IP地址A</td><td>source_ip</td><td>可选</td></tr>
      <tr><td>目标设备 / 设备B / 设备2</td><td>target / device_b</td><td>必填</td></tr>
      <tr><td>目标接口 / 接口B</td><td>target_interface</td><td>可选</td></tr>
      <tr><td>目标IP / IP地址B</td><td>target_ip</td><td>可选</td></tr>
      <tr><td>带宽 / 备注 / 管理地址</td><td>bandwidth / note / mgmt</td><td>可选</td></tr>
      <tr><td>聚合组</td><td>eth-trunk / lag / aggregate</td><td>可选（链路聚合，见⑥）</td></tr>
    </table>
    <p>无表头按「设备A, 设备B, 接口A, IP A, 接口B, IP B, 带宽, 备注」顺序识别；自动识别 UTF-8 / GBK 编码，兼容 .csv / .txt / .xlsx / .xls。</p>
    <h4>③ 从邻居表导入（LLDP / CDP）</h4>
    <ul>
      <li><b>粘贴解析</b>：在设备上执行 <b>display lldp neighbor</b>（华为/H3C，支持 brief 简表、详细键值块、「接口 has N neighbor(s)」段头、H3C verbose）或 <b>show cdp neighbors</b> / <b>show lldp neighbors</b>（思科表格 / detail 块），输出原样粘贴后点「解析预览」，确认后合并进拓扑</li>
      <li><b>从设备采集（桌面版）</b>：弹窗内直接自动登录取回邻居表——连接参数预填自该设备的监控配置（也可手填），厂家命令预设可选（自动尝试 / 华为 / H3C / 思科 / 锐捷），分页提示自动空格翻页，Telnet 自动应答登录</li>
      <li><b>合并规则</b>：同名对端复用画布设备、新设备按名称推断类型自动创建、已有链路回填空缺接口、重复导入幂等</li>
      <li>SSH 首次连接自动信任主机指纹（TOFU）并记忆，指纹变化即拒连；纯本机解析，不上传</li>
    </ul>
    <h4>③b 拓扑自动发现（递归测绘）</h4>
    <ul>
      <li><b>文件 ▾ 拓扑自动发现…</b>：从<b>种子设备</b>出发自动登录读取 LLDP / CDP 邻居表，沿邻居的<b>管理地址</b>递归下钻 N 层（默认 2 层，可选 1~5 层），把整片网络一次性测绘出来</li>
      <li><b>种子</b>：勾选拓扑中已有管理地址的设备，或手工填写（每行 <code>IP</code> 或 <code>IP 名称</code>）；<b>凭据</b>优先取该设备的监控配置，其次按「备用凭据池」（每行 <code>账号 密码</code>，最多 5 组、按顺序尝试）</li>
      <li><b>前提</b>：邻居表需带对端管理地址（verbose 形态，如华为 <code>display lldp neighbor</code> 的 <code>Management address</code>）才能继续下钻；只有名称的邻居仍会进结果但不再展开</li>
      <li><b>结果</b>：设备表（状态 / 名称 / 地址 / 层 / 发现自 / 邻居数 / 厂家型号）与链路表（两端设备与接口），可导出 CSV；「合并进拓扑」按<b>管理地址优先、名称次之</b>复用已有设备（同名大小写、域名后缀视为同一台），回填缺失的管理地址与厂家，重复执行幂等</li>
      <li><b>仅预览</b>：勾选后只生成预览与 CSV，不改动画布。设备数上限 60 台、并发 1~4，可随时停止</li>
    </ul>
    <h4>④ 画布操作与编辑</h4>
    <ul>
      <li><b>视图</b>：滚轮缩放（以光标为中心）、拖拽空白或中键平移、<kbd>L</kbd> 自动布局 / <kbd>F</kbd> 适应视图</li>
      <li><b>节点缩放</b>：单选设备后拖动右下角金色手柄自由调整宽高（<kbd>Shift</kbd> 等比），框内图标与文字同步缩放并随工程保存；手动尺寸不会被改名/管理地址的自动加宽加高覆盖，右键「恢复自适应尺寸」随时回到自动宽高（中心保持）</li>
      <li><b>多选</b>：Ctrl 点选、Shift 拖拽框选；多选后可整体拖动、批量编辑、对齐 / 分布、批量删除</li>
      <li><b>快速搜索</b>：<kbd>Ctrl+F</kbd> 按设备名 / 类型 / 管理地址 / 接口 / IP / VLAN 即输即搜，Enter / ↑ / ↓ 循环定位</li>
      <li><b>多图纸</b>：一个工程多张拓扑页（按机房 / 楼层拆分），页签切换 / 重命名 / 删除，各页独立视图</li>
      <li><b>监控大屏</b>：<b>显示 ▾ 监控大屏模式</b>全屏值班投屏——拓扑适应视图（多图纸每 15 秒轮播）、大字时钟、离线 / 告警 / 链路中断 / 未确认事件统计、底部最近事件滚动（悬停暂停），<kbd>Esc</kbd> 退出</li>
      <li><b>区域分组</b>：「编辑 ▾ 添加区域」画背景分组框，设备拖入框内即归入该区域，拖动区域整体移动</li>
      <li><b>设备类型与模板</b>：内置类型 + 自定义类型可上传图片；「从模板添加设备」一键放置；「IP 子网计算器」即时算网段</li>
      <li><b>自定义字段</b>（编辑 ▾）：给设备加自有属性（内置责任人 / 部门 / 资产编号 / 维保到期 / <b>机柜</b> / <b>U 位</b>，可增删改）；值在「编辑设备」里填写、随工程持久化，并进入<b>资产清单导出</b>的附加列</li>
      <li><b>机柜视图（U 位）</b>（编辑 ▾）：按「机柜」分组画 <b>U 位立面图</b>（高度 12~47U；U 位支持 <code>12</code> / <code>12-14</code>），U 位重叠标 ⚠、缺机柜或 U 位的设备列「未上架」；可导出占用表 CSV 与矢量立面 SVG（多机柜拼一张）</li>
      <li><b>IP 地址管理</b>（编辑 ▾）：全部地址清单、网段汇总利用率、跨设备同 IP 冲突检测，可导出 CSV</li>
      <li><b>实网核对</b>（IP 地址管理面板内）：把<b>规划清单</b>与实网事实比对——本机网段存活扫描（ICMP，附本机 ARP 的 MAC、可选 PTR）＋ 并发登录设备采集 <b>ARP / MAC 地址表</b>（只读）。结论：<b>IP 冲突/私接</b>（同一 IP 出现多个不同 MAC，附每个 MAC 的设备与端口）、<b>规划冲突</b>、<b>未登记在用（黑户）</b>、<b>登记未在线</b>、登记在用；按网段给出容量/空闲与各类计数，可筛选、定位到画布设备、导出 CSV</li>
    </ul>
    <h4>⑤ 工具栏菜单速览</h4>
    <ul>
      <li><b>文件</b>：新建 / 导入表格 / 从邻居表导入 / 示例 / 保存·打开工程(.nettopo) / 对比工程 / 自动备份 / 备份管理</li>
      <li><b>编辑</b>：添加设备·连线·文本框·区域 / 从模板添加 / 对齐分布 / 批量重命名 / IP 批量改段 / IP 子网计算器 / <b>接口总表</b> / IP 地址管理 / 自定义字段 / 机柜视图 / 类型管理</li>
      <li><b>布局</b>：力导向 / 环形 / 分层 / 三层架构 / 拓扑分层 / 网格、适应视图、路径分析、网段分析、拓扑校验、单点故障分析</li>
      <li><b>显示</b>：链路标注、子网分组、界面缩放（90%~150%）、清除故障标记、清除路径高亮</li>
      <li><b>导出</b>：CSV / Excel / 资产清单 / PDF / 图片(PNG/SVG) / 复制图片 / Visio / 设计报告 / 生成设备配置 / IP 规划清单（见⑧）</li>
      <li><b>监控 / AI</b>（桌面版）：监控 ▾ 一级是监控中心，其余按「监控视图 / 采集与告警 / 配置与日志 / 巡检与报表 / 诊断与协议 / 服务与凭据」分二级菜单（设备监控、诊断工具箱、MAC/ARP 终端定位、网络服务、合规检查等）；AI 助手见⑯</li>
      <li><b>命令面板（Ctrl+K）</b>：工具栏 🔍 或 Ctrl+K 打开，输入功能名 / 设备名 / 接口 / IP 即可筛选并回车执行，不用背菜单路径</li>
      <li><b>窗口与键盘</b>：1024 宽度自动收起右侧设备栏、品牌收为图标；弹窗 Tab 在窗内循环、Esc 关闭并把焦点还给打开它的按钮；必填项错误直接显示在字段下方；界面缩放随本机记住（桌面版）</li>
    </ul>
    <h4>⑥ 设备、连线与接口总表</h4>
    <ul>
      <li><b>设备</b>：可配置多个管理口地址（编辑设备点「＋ 增加管理口」）、管理 Web 页 URL、型号 / 软件版本 / 厂家 / 设备级图标与备注；「编辑 ▾ 类型管理」自定义类型并上传图片</li>
      <li><b>连线</b>：接口 / IP / 掩码 / VLAN / 带宽 / 备注；带宽按 Mbps 存色（100M 灰 / 1G 蓝 / 10G 紫 / 40G 橙 / 100G 红）；右键连线可<b>标记故障</b>（模拟断链，路径分析自动绕行）</li>
      <li><b>链路聚合</b>：编辑连线填「聚合组」（如 Eth-Trunk1 / Port-Channel1）或多选连线批量设置；同一对设备间同名聚合组的平行链路视为一条聚合链路——校验不再提示平行链路、路径分析按<b>成员带宽之和</b>计算、标注第三行显示聚合名并同步导出</li>
      <li><b>接口总表</b>（编辑 ▾）：全部链路两端接口集中成一张可筛选表格，修改接口 / IP / 掩码 / VLAN / 聚合组 / 二层后「应用修改」一次写入（一个撤销步骤），支持导出 CSV——批量改 IP 不用逐台双击</li>
    </ul>
    <h4>⑦ 分析与校验</h4>
    <ul>
      <li><b>路径分析</b>：选两台设备按带宽优选最宽路径并高亮（显示瓶颈带宽），故障链路自动绕行</li>
      <li><b>网段分析</b>（布局 ▾）：全部接口 IP / VLAN 接口 / 管理地址按网段汇总利用率与 VLAN，自动检测<b>网段重叠 / 网段·广播地址误用 / 超容量</b>，点击行定位并高亮成员，可导出 CSV</li>
      <li><b>拓扑校验</b>：一键检查重复 IP / 接口 / 管理地址、孤立设备、环路、平行链路、跨网段等，报告内点击定位到画布</li>
      <li><b>单点故障分析</b>（布局 ▾）：找出单点设备与无冗余关键链路，红色高亮受影响设备；右键设备 / 连线「故障影响分析…」模拟任一单点故障，查看失联区域或最短绕行路径</li>
      <li><b>对比工程</b>（文件 ▾）：另一份工程 / 表格与当前拓扑做差异对比（新增 / 删除 / 变更）</li>
    </ul>
    <h4>⑧ 保存与导出</h4>
    <ul>
      <li><b>工程文件 .nettopo</b>：保存 / 打开含位置、视图、自定义类型、多管理口、监控配置的完整工程，可选<b>口令加密</b>（PBKDF2 + AES-GCM）</li>
      <li><b>CSV / Excel</b>：把拓扑保存回连线关系表（多管理口、聚合组列，可再导入回环）</li>
      <li><b>PDF 矢量</b>高清交付；<b>PNG / SVG</b> 图片导出与一键复制到剪贴板；<b>Visio .vsdx</b> 原生格式可在 Visio 中继续编辑</li>
      <li><b>资产清单（Excel）</b>：设备台账含监控状态与备份概况；<b>IP 规划清单</b>：全部管理口与接口 IP 附对端信息；<b>设计报告</b>：自包含 HTML</li>
      <li><b>生成设备配置</b>：华为 / H3C / 思科 / 锐捷及自定义模板（{name} {mgmt} {iface} {ip} {peer} {vlan}…），生成前自动<b>冲突检查</b>，可下载 ZIP 按厂家分目录；掩码变量三种写法：{mask}（255.255.255.0）/ {maskCidr}（/24）/ {wildcard}（0.0.0.255）</li>
    </ul>
    <h4>⑨ Web Shell（桌面版）</h4>
    <ul>
      <li><b>连接</b>：右键设备「Web Shell（SSH/Telnet）…」，<b>独立窗口多标签</b>管理，主界面不锁定；SSH 支持密码 / 公钥 / keyboard-interactive 与<b>跳板机（堡垒机）</b>转发，主机指纹 SHA256 展示、首连信任变化拒连（已钉扎一致自动连接）；协议另有<b>串口 Console</b>（USB 调试线，点「连接」后选口，「端口」框填波特率默认 9600）——开箱初始化、口令恢复等带外场景</li>
      <li><b>编码与书签</b>：输出编码可选 UTF-8 / GBK（老设备中文不乱码）；连接可「保存为书签」（密码经系统级加密），顶栏「☆ 书签」双击即连；关窗重开自动<b>恢复上次的标签连接</b>，断连后原地重建不丢终端历史</li>
      <li><b>终端效率</b>：选中即复制、Ctrl+Shift+C/V、字号调节；底部<b>快捷按钮条</b>（支持 \n 回车、\t 制表、\p 暂停，可插 {ip}/{hostname} 等设备变量）；<kbd>Ctrl+F</kbd> 终端内即输即搜；<kbd>Ctrl+P</kbd> 快速命令面板（按钮 / 书签 / 历史命令模糊搜索）</li>
      <li><b>群发</b>：顶栏「⇉ 群发」向多标签广播命令（支持 {ip} 等变量模板），并可<b>对比</b>各标签输出、高亮差异行</li>
      <li><b>SFTP 文件面板</b>（顶栏「⇅ 文件」）：浏览当前 SSH 会话远程目录，上传 / 下载 / 新建目录 / 重命名 / 删除，本地保存路径走系统对话框（Telnet 不支持）</li>
      <li><b>录制 / 回放</b>：顶栏「⏺ 录制」把终端输出录成 JSONL 录像，「▶ 回放」在只读终端按 0.5~8 倍速回放（键入不回放，避免敏感信息二次显示）</li>
      <li><b>AI 助手</b>（顶栏「✦ AI 助手」）：自然语言生成命令，设备类型下拉注入提示词，执行权限三档（确认后执行 / 仅填入不执行 / 直接执行），详见⑯</li>
    </ul>
    <h4>⑩ 设备管理 Web 页（桌面版）</h4>
    <p>设备编辑中配置「管理Web页URL」，右键设备「打开设备管理页面」在<b>独立窗口</b>以<b>多标签</b>打开；支持地址栏 / 后退 / 前进 / 刷新与页面缩放记忆；HTTPS 自签名 / 无效证书会弹出<b>安全告警</b>，手动确认后可继续访问并记住该站点。</p>
    <h4>⑪ 后台监控（桌面版）</h4>
    <ul>
      <li><b>入口</b>：右键设备「设备监控（静默采集）…」配置协议 / 管理口 / 账号 / 命令与循环间隔，后台静默经 SSH/Telnet 定时采集；全部输出带时间戳写入本地日志（<code>userData/monitor-logs/设备名/日期/</code>，按天归档，同日重连只追加同一文件）</li>
      <li><b>连接时执行命令</b>：每行一条可多条，每次连接成功仅执行一次、先于周期循环（会话初始化用）</li>
      <li><b>在线探测</b>：TCP / ICMP，离线变红并弹通知</li>
      <li><b>输出关键字告警</b>：逐行正则匹配即告警（周期 / 连接时 / 仅读取输出均参与）；多关键字全部命中才显示、全部不再命中才解除，事件携带具体匹配行</li>
      <li><b>配置自动备份</b>：命令可多条、输出合并保存，连接方式可选复用监控连接或独立连接；首份显示「首次」；勾选<b>自动合规</b>后每次备份按合规模板自动扫描，违规进事件时间线并弹通知</li>
      <li><b>跨设备配置对比</b>：配置备份中心「跨设备对比…」选两台设备各一份备份做行级 diff——双机/堆叠成员、同批次接入交换机找配置漂移；与同设备对比同口径先过滤易变行，看到的差异即真实漂移</li>
      <li><b>SNMP 采集组</b>：SNMP 识别（sysDescr 自动回填软件版本）、重启检测（sysUpTime 骤减判定）、CPU / 内存采集（OID 可配置，华为 / 思科厂家预设一键填充，GET 失败自动 GETNEXT）、<b>环境温度</b>（standard 走标准 ENTITY-SENSOR-MIB：温度 / 风扇 / 功率三类传感器全表；设备不支持时选 custom 填单个温度 OID；温度 warn/crit 双阈值与风扇转速下限告警，监控中心「性能」页看趋势）、接口流量（ifTable 每接口 UP/DOWN 与收发速率）、<b>错包监控</b>（随接口流量采集 ifInErrors/ifOutErrors 并算速率：光模块老化 / 线缆接触不良在收发速率上不可见，错包速率是唯一早期信号；超阈值记入事件时间线，监控中心「接口流量」页错包列非零标红置顶）；SNMP 安全模式可选 <b>v2c 团体字或 v3（USM）</b>——无认证无加密 / 仅认证（SHA-1 / MD5）/ 认证加密（AES-128 / DES）三档，引擎发现与时间窗自动同步，v3 口令经系统级加密保存</li>
      <li><b>服务器管理组</b>：磁盘 / 内存（SSH）——复用监控会话执行 df/free 等并解析数值，超告警 / 严重双阈值记事件并弹通知；HTTP 探测 / 证书——本机按间隔探测 HTTP(S)（2xx/3xx 且可选关键字判定），HTTPS 同时读证书剩余天数，低于阈值告警、续期自动解除</li>
      <li><b>轻量模式</b>：仅读取（不执行周期命令，其余能力保留）/ 仅探测（不填命令，只做在线探测保持连接）</li>
      <li>断线自动重连；正在监控的设备在<b>右侧设备列表显示状态标记</b>（绿在线 / 琥珀红异常）</li>
    </ul>
    <h4>⑫ 监控中心与告警（桌面版）</h4>
    <ul>
      <li><b>监控中心…</b>（监控 ▾ 或右键设备）：聚合全部设备状态与统计、<b>近 7 天在线率</b>；「事件时间线 / 配置备份 / 接口流量 / 性能」标签页切换，点击设备名或管理地址可筛选时间线，事件带设备徽标、告警显示匹配内容；接口流量页「<b>流量报表…</b>」按窗口聚合每接口收发均值 / 峰值与在线率（TopN 排序，可导出 CSV）；「导出巡检数据」一键导出指标与 HTTP / 证书历史 CSV</li>
      <li><b>巡检报告（一键生成）…</b>（监控 ▾ 巡检与报表）：把拓扑概况、设备监控状态（含温度）、近 7 天可用性、配置备份概况、机柜占用与最近事件汇总成<b>自包含、可打印</b>的 HTML 报告——弹窗预览、系统打印（可另存 PDF）或下载 HTML；全部数据取自本机，不发往任何服务器</li>
      <li><b>监控日志…</b>：按设备 / 日期浏览，支持<b>全局跨文件搜索</b>，点击结果定位到对应行</li>
      <li><b>告警静默</b>：右键设备「告警静默 1 小时」快速静默；或在监控配置弹窗设每日<b>维护窗口</b>（支持跨午夜）——静默期内通知不弹、<b>事件时间线照常记录</b>，计划内重启不再刷屏</li>
      <li><b>告警等级与提示音…</b>（监控 ▾ 采集与告警）：告警分<b>提示 / 警告 / 严重 / 紧急</b>四级，不同等级发出不同音型（本机合成，无需音频文件）；可设<b>最低发声等级</b>与<b>音量</b>，也可<b>整体关闭提示音</b>（关闭后系统通知一并静音，事件照常记录）；每种事件的等级可逐项改写，事件时间线按等级标注</li>
      <li><b>告警升级</b>：「告警等级与提示音…」可设<b>未确认升级重发</b>分钟数（默认 0 关闭）——未确认的警告及以上告警超时后自动升一级并重发通知（系统通知 + 提示音 + Webhook 同源），时间线入账「升级重发」条目；每条只升级一次，单轮封顶 5 条</li>
      <li><b>监控历史回放…</b>（监控 ▾ 监控视图）：拖时间轴看过去 7 天任意时刻的<b>设备在线状态</b>——开启「监控状态叠加」后节点角标随回放着色（在线率 10 分钟采样，30 分钟回看窗口），故障复盘不用翻日志；进入前保存原状态，退出即还原实时监控</li>
      <li><b>告警外发（Webhook）…</b>（监控 ▾ 采集与告警）：把告警转发到<b>企业微信 / 钉钉 / 飞书群机器人</b>或自建接收端（通用 JSON），人不在电脑前手机也能收到；与系统通知同源同等级，可设<b>最低外发等级</b>与冷却间隔；钉钉/飞书加签密钥经系统加密落盘、界面只见「已设置」，弹窗内可「发送测试」验证连通</li>
      <li><b>链路连通性监测…</b>（监控 ▾ 采集与告警）：把<b>链路本身</b>当监测对象——「为全部连线生成」给每条连线建「两端接口 IP 互探」任务；「＋ 端到端路径监测」指定起止设备后<b>沿拓扑自动选路并逐段探测</b>，断在哪一段是测出来的。探测可选<b>本机</b>（零配置，本机逐跳 ICMP/TCP）或<b>设备侧</b>（从每段起点设备执行 ping，复用监控/凭据库凭据，各厂家语法已内置）；结论连通/中断/未知，中断与恢复记入事件时间线并按<b>分级告警</b>通知。画布连线按结论着色（连通绿 / 中断红虚线闪烁 / 未知灰，可关），侧栏设备带链路标记（方形小点），监控中心新增「<b>链路</b>」页签看逐段明细与断点。解析不出结论时保持原状态不误报；默认「首轮探测只建基线」，避免本机天生不可达的地址刷屏</li>
      <li><b>拓扑状态叠加</b>（监控 ▾ 监控视图）：节点右上角状态圆点实时刷新（绿=在线 / 红=离线·告警 / 橙=连接中）</li>
      <li><b>链路流量叠加</b>（监控 ▾ 监控视图）：连线中点徽标显示实时利用率（绿 &lt;50% / 橙 &lt;80% / 红 ≥80%，接口 DOWN 灰显）——数据取各设备「接口流量」SNMP 采集的收发速率，按跨厂家规范化接口名对齐连线两端，悬浮查看收发速率与采样时间</li>
      <li><b>托盘常驻</b>：开启后关闭主窗口仅最小化到托盘，后台监控继续运行</li>
    </ul>
    <h4>⑬ 诊断与终端定位（桌面版）</h4>
    <ul>
      <li><b>设备纳管预配…</b>（监控 ▾ 服务与凭据）：按厂家生成开通 SNMP v3 / Stelnet / LLDP 的命令清单——<b>非交互行</b>一键进「配置变更下发」安全闸门下发，<b>控制台交互行</b>（usm-user 建号弹口令提示）带口令说明复制到设备控制台执行；新设备上线第一天即可纳管</li>
      <li><b>诊断工具箱…</b>（监控 ▾ 诊断与协议）：从本机发起 <b>Ping</b>（丢包 / 延迟统计，中英文输出通吃）、<b>路由跟踪</b>（tracert / traceroute / tracepath 自动回退）、<b>TCP 端口批量探测</b>（区间 + 常用预设）、<b>DNS 查询</b>（A 记录 + PTR 反查）、<b>网段存活扫描</b>（CIDR / 区间 / 单 IP 展开逐主机并发 Ping，附本机 ARP 解析的 MAC 与可选 PTR 反查）、<b>SNMP Walk</b>（v2c 团体字或 v3 USM 用户遍历任意 OID 子树，内置 system / ifDescr / ARP 表等常用前缀；<b>失败诊断</b>：采集失败时自动附 ICMP 可达性判定与中文处置建议（区分超时 / 授权错误 / 视图权限））</li>
      <li><b>三层邻居与协议视图…</b>（监控 ▾ 诊断与协议）：并发登录设备执行只读命令采集 <b>BGP / OSPF 邻接</b>（华为 <code>display ospf peer</code> / <code>display bgp peer</code>、思科 <code>show ip ospf neighbor</code> / <code>show ip bgp summary</code>），匹配到拓扑后在连线中点叠加状态徽标；异常清单区分<b>邻居状态异常</b>（未建立 / 未达 Full）、<b>拓扑外邻居</b>与<b>规划外邻接</b>，可导出 CSV、一键记入事件时间线。<b>持续监控</b>：按间隔自动轮询勾选设备，状态类异常<b>连续 2 轮才告警、连续 2 轮正常才恢复</b>（防邻接翻动刷屏），记入事件时间线并走分级通知；面板关闭后继续、随本机保存自动恢复，凭据走监控配置或凭据库档案</li>
      <li><b>MAC/ARP 终端定位…</b>（监控 ▾ 诊断与协议）：输入终端的 IP 或 MAC，并发登录范围内设备采集 ARP / MAC 地址表（凭据取自各设备监控配置，可填备用账号），<b>沿拓扑逐跳追踪到接入端口</b>并画布高亮；接口名跨厂家规范化匹配（GE / Gi / GigabitEthernet 视为同一接口），下游未查询设备可一键续查</li>
      <li><b>批量巡检…</b>（监控 ▾ 巡检与报表）：勾选设备并发执行<b>只读白名单命令</b>（自动尝试 / 华为 / H3C / 思科 / 锐捷 / Linux 命令集：版本 / 时钟 / CPU / 内存 / 接口概览等），凭据取自各设备监控配置、可填备用账号；结果汇总可按设备查看输出、一键复制、<b>导出 CSV</b>——白名单拦截配置类命令，不会修改设备</li>
      <li><b>配置变更下发…</b>（监控 ▾ 配置与日志）：把「生成设备配置」的产物或手写配置片段<b>安全地下发到设备</b>——整条链路「先看后做」：① 变更集解析 + 安全闸门（<b>重启 / 擦除 / 格式化 / 恢复出厂 / 删文件类命令一律拒绝且不可覆盖</b>；删除与关闭类命令、可能中断管理连接的变更需分别勾选确认）② dry-run 预判（与最近一次配置备份逐行比对：新增 / 覆盖 / 删除 / 幂等，并提示「管理地址被改写」「关闭管理通道」等自断风险）③ 主进程在<b>一条会话内</b>完成：（可选）<b>前置命令</b>（部分设备如思科用户模式需先 <code>enable</code>）→ 强制前置备份（拿不到基线即中止）→ 逐行下发（设备报错即停，兼容 FRR 的 <code>% [ZEBRA] Unknown command</code> 形式）→ 退出配置模式 → 可选保存配置 → 可选回采校验 ④ 失败时依前置备份<b>生成回滚变更单</b>（逐行求逆、逆序下发，回滚同样走 ①②③；<code>vtysh -c "…"</code> 这类外壳包装行列人工项）⑤ 每次下发落审计记录（<code>password</code>/<code>community</code> 等口令类内容<b>打码</b>后落盘），可回看 / 载入 / 导出 CSV</li>
      <li><b>配置备份一键恢复</b>（备份中心「恢复此备份…」）：勾选一份历史备份，与最近一份备份自动生成<b>恢复变更单</b>——消失的配置行取反删除（<code>undo</code>/<code>no</code>）、缺失的行回填、同键不同值直接覆盖，块上下文自动补齐；思科 interface、banner 自由文本这类无法可靠求逆的行列「需人工」。确认后进入「配置变更下发」走同一套 dry-run → 强制前置备份 → 逐行下发的安全闸门，失败同样可生成回滚</li>
    </ul>
    <h4>⑭ 网络服务：TFTP / FTP / Syslog / Trap / NetFlow（桌面版）</h4>
    <p>「监控 ▾ 服务与凭据 ▸ 网络服务…」把本机变成一台内网运维服务器：</p>
    <ul>
      <li><b>TFTP / FTP 服务器</b>：接收设备主动推送的配置文件（思科 <b>copy running-config tftp://本机地址/文件名</b>、华为/H3C <b>tftp 本机地址 put vrpcfg.zip</b>；FTP 需在面板配置账号），文件<b>按来源 IP 分目录</b>落盘、收到弹通知，可查看 / 删除并<b>一键导入配置备份库</b>（按来源 IP 自动匹配拓扑设备，进入备份 / 对比 / 合规体系）</li>
      <li><b>Syslog 服务器</b>（UDP 可选 TCP）：收集设备日志（<b>info-center loghost</b> / <b>logging host</b> 指向本机），按来源主机 / 日期归档，实时滚动、级别与来源过滤、关键字检索历史；可配置<b>日志告警</b>（级别阈值如 err 及以上、或自定义关键字），命中弹系统通知并记入事件时间线（受设备静默 / 维护窗口约束，同主机同规则 5 分钟冷却防刷屏），命中的日志行实时视图红色高亮</li>
      <li><b>SNMP Trap 接收</b>（UDP）：设备把 trap 目标指向本机（<b>snmp-agent target-host trap address …</b> / <b>snmp-server host …</b>）后接收主动告警——支持 SNMP v1 / v2c / <b>v3</b>（v3 按面板配置的 USM 用户验签并解密），标准 Trap 识别（接口 Down/Up、冷/热启动、认证失败等，中文名显示）、企业自定义 Trap 保留完整 OID、InformRequest 按协议回应答；来源 IP 匹配到拓扑设备的标准 Trap <b>弹系统通知</b>（受该设备静默 / 维护窗口约束）并记入事件时间线，全部按来源 / 日期归档可回查</li>
      <li><b>NetFlow / IPFIX 收集</b>（UDP，默认 9995）：设备把流量记录导出到本机（华为/H3C <b>ip netstream export host</b>、思科 <b>ip flow-export destination</b>、Linux softflowd）后，在「NetFlow 流量」页看<b>会话 TopN</b>（五元组聚合按流量降序）与<b>明细流记录</b>——回答「这条链路上的流量是谁发给谁」（接口流量采集只有接口级速率，这里是会话级）；支持 v5 / v9 / IPFIX 三种格式、关键字过滤与 CSV 导出；数据在内存保留（不落盘、重启即清），超限限速丢弃并计数</li>
      <li>端口默认 69 / 21 / 514 / 162 / 9995（可改，Linux 特权端口需 root）；面板展示本机地址与各厂家命令示例（点击复制），服务随设置自动启停</li>
    </ul>
    <h4>⑮ 配置合规基线检查（桌面版）</h4>
    <ul>
      <li><b>入口</b>：「监控 ▾ 配置与日志 ▸ 配置合规检查…」对配置备份库各地址的<b>最新配置</b>执行本地规则扫描（纯本机，不上传）</li>
      <li><b>模板</b>：内置 5 套基线——等保通用（11 条，推荐）/ 最小基线 / 华为 VRP / 思科 IOS / 接入层交换机；当前规则可<b>另存为模板</b>多套自定义（同名覆盖、可删除）</li>
      <li><b>规则</b>：按「时间同步 / 日志审计 / 认证与授权 / 服务与协议 / 路由与网关」五组，逐行正则（必须存在 / 禁止出现）；禁止类自动排除 undo / no 关闭命令与 stelnet 误命中</li>
      <li><b>结果</b>：违规定位到具体配置行，一键导出报告（Excel / CSV）；监控「自动合规」在每次备份后按当前规则集自动扫描</li>
    </ul>
    <h4>⑯ AI 助手（桌面版）</h4>
    <ul>
      <li><b>AI 设置…</b>（AI ▾）：接入 OpenAI 兼容接口与 Anthropic Claude 协议，内置知名供应商预设（DeepSeek / 智谱 GLM / 通义千问 / Kimi / Ollama 本地等，选中自动填充地址），可一键拉取服务端<b>模型列表</b>下拉选择；API Key 经系统加密仅存本机</li>
      <li><b>解析设备配置 / 日志</b>：LLM 解读配置备份与监控 / Syslog 日志，流式输出、可附加要求（如「重点检查 ACL」），结果自动存入<b>分析记录</b>可回看导出</li>
      <li><b>Shell 命令助手</b>：Web Shell 内自然语言生成命令（设备类型下拉注入语法提示词，可附带终端输出作上下文），执行权限三档：<b>确认后执行</b>（默认）/ 仅填入不执行 / 直接执行；支持生成<b>配置段</b>（完整变更序列含进入 / 退出配置模式）</li>
      <li><b>合规修复建议</b>：合规报告一键汇总违规清单，生成分设备修复命令序列（无法自动修复的标注需人工评估）</li>
      <li><b>巡检日报</b>：监控中心一键汇总快照生成中文日报；「AI ▾ 巡检日报定时…」可设每日自动生成并存入分析记录</li>
      <li><b>隐私边界</b>：AI 为唯一需外网调用的功能——发送内容为所选配置 / 日志（分隔符包裹声明为不可信数据，防提示注入）；不配置 AI 服务则完全无外网流量</li>
    </ul>
    <h4>⑰ 工作台、取证与容量（桌面版）</h4>
    <ul>
      <li><b>运维工作台（今日待办）…</b>（监控 ▾）：把离线 / 告警 / 链路中断 / 未确认事件 / 证书与维保到期 / 备份异常聚到一屏，按紧急度排序，一键定位或确认</li>
      <li><b>配置全文检索…</b>（配置备份中心 / 监控 ▾ 配置与日志）：跨设备、跨时间按关键字或正则查配置行，默认对口令类内容打码；扫描在工作线程内完成</li>
      <li><b>故障取证与复盘…</b>（监控 ▾ 巡检与报表）：告警后自动执行只读命令留存现场（同设备 10 分钟一次、全局每小时 6 次），选定窗口生成可打印的复盘 HTML；设备不可达时如实记「取证失败」</li>
      <li><b>容量趋势与 95th 报表…</b>（监控 ▾ 巡检与报表）：接口流量按日聚合跨重启保留，看均值 / 峰值 / P95 / 可用率 / 峰值利用率与日趋势，可导出 CSV；P95 桶宽与覆盖率如实标注</li>
      <li><b>端口与线缆台账…</b>（监控 ▾ 诊断与协议）：配置备份 + SNMP 采样 + 拓扑连线合成端口表，检查 access VLAN 未创建、trunk 两端不一致、拓扑与配置不一致</li>
      <li><b>规划态</b>：「显示 ▾ 规划态视图」切换全部 / 仅看规划 / 仅看现状；右键设备 / 连线「标记为规划中」；「布局 ▾ 规划核对」按配置备份逐项核对规划是否落地</li>
    </ul>
    <h4>快捷键</h4>
    <table>
      <tr><td>滚轮</td><td>缩放</td></tr>
      <tr><td>拖拽空白 / 中键</td><td>平移</td></tr>
      <tr><td>Ctrl+Z / Ctrl+Y</td><td>撤销 / 重做</td></tr>
      <tr><td>Delete / Backspace</td><td>删除选中</td></tr>
      <tr><td>L / F</td><td>自动布局 / 适应视图</td></tr>
      <tr><td>+ / -</td><td>放大 / 缩小</td></tr>
      <tr><td>Ctrl+S</td><td>保存工程</td></tr>
      <tr><td>Ctrl+K</td><td>聚焦搜索</td></tr>
      <tr><td>Ctrl+F</td><td>画布快速搜索（Enter 定位下一个）</td></tr>
      <tr><td>Ctrl+E</td><td>打开导出菜单</td></tr>
      <tr><td>Ctrl+Shift+L</td><td>切换链路标注</td></tr>
    </table>
    <h4>说明</h4>
    <p>浏览器打开 index.html 亦可编辑与导出（画布、导入导出等核心功能通用）；<b>Web Shell、设备管理 Web 页、后台监控、诊断 / 终端定位、网络服务、合规检查与 AI 助手为桌面版专属</b>（需 Electron 环境）。全部数据仅保存在本机，建议用「保存工程」定期备份；桌面版支持在线升级（帮助 → 关于 → 检查更新）。<b>界面语言</b>：工具栏「Language / 语言」按钮可在中文 / English 间切换（覆盖菜单 / 右键菜单 / 常用按钮与提示，选择随本机记住），支持<b>导出 / 导入语言包</b>（JSON 词典，可修正译文或贡献新语言，「恢复内建词典」一键还原）。更多信息见右上角「关于」。仓库另提供 <code>cli.js</code> 无头模式：不开界面批量巡检 / 配置备份 / 合规扫描（合规违规退出码 2，可接 cron 与 CI），用法见项目 README。</p>
    <h4>许可证</h4>
    <p>本软件遵循 <b>GNU AGPL-3.0</b> 许可证并附带附加条款发布（全文见项目根目录 <code>LICENSE</code> 文件）：个人和非营利组织可按 AGPL-3.0 条款自由使用；<b>公司、组织和营利性实体在使用、分发或修改本软件之前必须获得商业许可</b>（商业用途需单独授权）。商业许可查询：<code>gogogo10@163.com</code>。所集成的第三方组件许可见项目 <code>THIRD-PARTY-NOTICES.md</code> 与 <code>lib/</code> 内声明文件。</p>
  </div>`;
  const bodyHost = form.querySelector('.mf-body');
  if (bodyHost) bodyHost.appendChild(body);
  else form.insertBefore(body, form.querySelector('.m-actions'));
}

function openAbout() {
  openModal({
    title: '关于',
    submit: '关闭',
    onSubmit: () => {},
    fields: []
  });
  const ov = $('#modalRoot').lastElementChild;
  const modal = ov.querySelector('.modal');
  modal.style.width = '480px';
  const form = ov.querySelector('form');
  const body = /** @type {any} */ (document.createElement('div'));
  body.innerHTML = `
  <div class="about-body">
    <div class="about-logo">
      <svg viewBox="0 0 32 32" width="52" height="52"><rect width="32" height="32" rx="7" fill="#4f46e5"/><circle cx="16" cy="16" r="4.5" fill="#fff"/><circle cx="8" cy="8" r="2.6" fill="#a5b4fc"/><circle cx="24" cy="8" r="2.6" fill="#a5b4fc"/><circle cx="8" cy="24" r="2.6" fill="#a5b4fc"/><circle cx="24" cy="24" r="2.6" fill="#a5b4fc"/><path d="M8 8h6.2M24 8h-6.2M8 24h6.2M24 24h-6.2M16 11.5v4.5M13 20l3-4 3 4" stroke="#a5b4fc" stroke-width="1.6" fill="none"/></svg>
    </div>
    <div class="about-title">网络拓扑管理软件</div>
    <div class="about-row"><b>版本</b><span>${U.APP_VERSION}</span></div>
    <div class="about-row"><b>用途</b><span>网络拓扑可视化设计、后台监控与配置管理工具</span></div>
    <div class="about-row"><b>运行环境</b><span>Windows 桌面版（Electron）/ 现代浏览器</span></div>
    <div class="about-row"><b>版权</b><span>© 2026 NetTopo 项目，保留所有权利</span></div>
    <div class="about-row"><b>许可</b><span>GNU AGPL-3.0（附附加条款，商业用途需商业许可）</span></div>
    <div class="about-row"><b>项目主页</b><span class="about-url">https://github.com/54gogogo10/nettopo</span></div>
    <div class="about-actions">
      <button type="button" class="tb" id="aboutUpdate" hidden>检查更新</button>
      <button type="button" class="tb" id="aboutCopy">复制链接</button>
      <button type="button" class="tb primary" id="aboutOpen">在浏览器打开</button>
    </div>
    <div class="about-license">本软件遵循 <b>GNU AGPL-3.0</b> 许可证并附带附加条款发布：个人和非营利组织可按 AGPL-3.0 条款自由使用；公司、组织和营利性实体在使用、分发或修改前须获得商业许可，商业用途需单独授权。商业许可查询：<span class="about-url">gogogo10@163.com</span>。全文见项目 LICENSE 文件；第三方组件许可见 THIRD-PARTY-NOTICES.md 与 lib/ 内声明。</div>
    <div class="about-note">数据仅保存在本机；Web Shell 与设备管理 Web 页为桌面版功能。</div>
  </div>`;
  const aboutHost = form.querySelector('.mf-body');
  if (aboutHost) aboutHost.appendChild(body);
  else form.insertBefore(body, form.querySelector('.m-actions'));
  const ABOUT_URL = 'https://github.com/54gogogo10/nettopo';
  const aboutCopy = ov.querySelector('#aboutCopy');
  if (aboutCopy) aboutCopy.onclick = () => {
    if (window.topoShell && window.topoShell.copyText) window.topoShell.copyText(ABOUT_URL);
    toast('已复制项目地址：' + ABOUT_URL);
  };
  const aboutOpen = ov.querySelector('#aboutOpen');
  if (aboutOpen) aboutOpen.onclick = () => {
    if (window.topoShell && window.topoShell.openExternal) window.topoShell.openExternal(ABOUT_URL);
    else window.open(ABOUT_URL, '_blank');
  };
  const aboutUpdate = ov.querySelector('#aboutUpdate');
  if (aboutUpdate && updateBridge()) {
    aboutUpdate.hidden = false;
    aboutUpdate.onclick = () => runUpdateCheck(aboutUpdate, ov);
  }
}

/* ================= 在线升级（桌面版；源：GitHub Releases 54gogogo10/nettopo） =================
 * 检查/下载/SHA256 校验/换入全部在主进程完成，渲染层只发起与展示进度。
 * 发布约定见 README「在线升级」节：tag 与 package.json 版本同为 1.0.0-<YYYYMMDD><字母>。 */
const updateBridge = () => window.topoUpdate || null;
let updateBarEl = null, updateTextEl = null; // 下载进度条当前引用（升级弹窗存活时非空）

/** 检查更新（关于弹窗按钮入口） */
async function runUpdateCheck(btn, aboutOv) {
  const bridge = updateBridge();
  if (!bridge) { toast('在线升级需要桌面版（Electron）环境'); return; }
  if (btn) { btn.disabled = true; btn.textContent = '检查中…'; }
  let r = null;
  try { r = await bridge.check(); } catch (e) { r = null; }
  if (btn) { btn.disabled = false; btn.textContent = '检查更新'; }
  if (!r || !r.ok) { toast((r && r.error) || '检查更新失败'); return; }
  if (r.update) {
    // 只关闭发起检查的那个「关于」弹窗：等待网络期间用户可能已关掉它并打开了别的弹窗，
    // 按 lastElementChild 盲删会误关「使用帮助」等无关对话框
    if (aboutOv && aboutOv.parentNode) aboutOv.remove();
    showUpdateDialog(r);
    return;
  }
  if (r.reason === 'version-format') {
    // 版本号无法解析（如发布改用其它命名）：不自动升级，引导到发布页人工确认
    confirmBox('无法自动比对版本号（发布页最新：' + ((r.latest && r.latest.version) || '?') + '）。是否打开发布页确认？').then((ok) => { if (ok) openReleasePage(r.latest && r.latest.url); });
  } else {
    toast('已是最新版本（' + (r.current || '') + '）');
  }
}

function openReleasePage(url) {
  // 发布页地址来自升级检查响应（外部数据）：限定 GitHub 发布/仓库域 + https，防响应被篡改后
  // 触发 file:/ms-msdt: 等危险协议处理器（openExternal 由系统协议分发）
  let u = String(url || '').trim();
  if (!/^https:\/\/github\.com\/[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+(?:[/?#].*)?$/i.test(u)) {
    u = 'https://github.com/54gogogo10/nettopo/releases';
  }
  if (window.topoShell && window.topoShell.openExternal) window.topoShell.openExternal(u);
  else window.open(u, '_blank');
}

/** 「发现新版本」弹窗：展示版本与发布说明，一键下载校验后重启升级 */
function showUpdateDialog(res) {
  const latest = res.latest || {};
  openModal({
    title: '发现新版本',
    submit: '稍后再说',
    onSubmit: () => {},
    fields: []
  });
  const ov = $('#modalRoot').lastElementChild;
  const modal = ov.querySelector('.modal');
  modal.style.width = '560px';
  const form = ov.querySelector('form');
  const body = /** @type {any} */ (document.createElement('div'));
  body.innerHTML = `
  <div class="about-body">
    <div class="about-title">新版本 ${U.escHtml(latest.version || '')} 可用（当前 ${U.escHtml(res.current || '')}）</div>
    <pre class="about-license" style="max-height:180px;overflow:auto;white-space:pre-wrap;word-break:break-word">${U.escHtml(String(latest.notes || '').slice(0, 2000)) || '（发布说明见发布页）'}</pre>
    <div class="about-actions" id="updActions">
      <button type="button" class="tb primary" id="updGo">立即升级</button>
      <button type="button" class="tb" id="updCancel" hidden>取消下载</button>
      <button type="button" class="tb" id="updPage">去发布页</button>
    </div>
    <div class="about-actions" id="updDone" hidden>
      <button type="button" class="tb primary" id="updRestart">立即重启升级</button>
      <button type="button" class="tb" id="updLater">稍后手动升级</button>
    </div>
    <div id="updProgressWrap" hidden style="margin-top:8px">
      <div style="height:8px;border-radius:4px;background:var(--panel2,#e2e8f0);overflow:hidden"><div id="updBar" style="height:100%;width:0;background:#4f46e5;transition:width .2s"></div></div>
      <div id="updText" style="font-size:12px;color:var(--muted,#64748b);margin-top:4px">准备下载…</div>
    </div>
    <div class="about-note">升级包经 SHA256 校验后才会安装；安装时程序会自动重启。</div>
  </div>`;
  const updHost = form.querySelector('.mf-body');
  if (updHost) updHost.appendChild(body);
  else form.insertBefore(body, form.querySelector('.m-actions'));
  updateBarEl = ov.querySelector('#updBar');
  updateTextEl = ov.querySelector('#updText');
  const bridge = updateBridge();
  const actions = ov.querySelector('#updActions'), done = ov.querySelector('#updDone'), wrap = ov.querySelector('#updProgressWrap');
  const goBtn = ov.querySelector('#updGo');
  const cancelBtn = ov.querySelector('#updCancel');
  if (cancelBtn) cancelBtn.onclick = async () => {
    cancelBtn.disabled = true;
    cancelBtn.textContent = '正在取消…';
    try { await bridge.cancel(); } catch (e) { /* 取消请求失败由下载结果兜底 */ }
  };
  if (goBtn) goBtn.onclick = async () => {
    if (!bridge) return;
    goBtn.disabled = true;
    goBtn.textContent = '下载中…';
    if (cancelBtn) { cancelBtn.hidden = false; cancelBtn.disabled = false; cancelBtn.textContent = '取消下载'; }
    wrap.hidden = false;
    let r = null;
    try { r = await bridge.download(res.assets || null); } catch (e) { r = null; }
    if (cancelBtn) cancelBtn.hidden = true;
    if (r && r.ok) {
      actions.hidden = true;
      done.hidden = false;
      if (updateTextEl) updateTextEl.textContent = '升级包校验通过，可以重启升级';
    } else {
      goBtn.disabled = false;
      goBtn.textContent = '重试升级';
      if (updateTextEl) updateTextEl.textContent = (r && r.error) || '下载失败';
      if (r && r.manual && bridge.reveal) { try { await bridge.reveal(); } catch (e) { /* ignore */ } }
    }
  };
  const restartBtn = ov.querySelector('#updRestart');
  if (restartBtn) restartBtn.onclick = async () => {
    restartBtn.disabled = true;
    let ar = null;
    try { ar = await bridge.apply(); } catch (e) { ar = null; }
    if (ar && ar.ok) {
      toast(ar.warn || '即将重启完成升级…');
      if (restartBtn) restartBtn.textContent = '正在重启…';
    } else {
      restartBtn.disabled = false;
      toast((ar && ar.error) || '升级失败');
      if (ar && ar.manual && bridge.reveal) { try { await bridge.reveal(); } catch (e) { /* ignore */ } }
    }
  };
  const pageBtn = ov.querySelector('#updPage');
  if (pageBtn) pageBtn.onclick = () => openReleasePage(latest.url);
  const laterBtn = ov.querySelector('#updLater');
  if (laterBtn) laterBtn.onclick = () => { if (bridge && bridge.reveal) { try { bridge.reveal(); } catch (e) { /* ignore */ } } toast('升级包已保留，可随时手动安装'); };
}

/* 下载进度推送（主进程 → 进度条）；弹窗关闭后引用失效自动静默 */
if (window.topoUpdate && window.topoUpdate.onProgress) {
  window.topoUpdate.onProgress((p) => {
    if (!updateBarEl || !updateBarEl.isConnected) return;
    const total = Math.max(0, (p && p.total) || 0), got = Math.max(0, (p && p.received) || 0);
    const pct = total > 0 ? Math.min(100, Math.round(got / total * 100)) : 0;
    updateBarEl.style.width = pct + '%';
    if (updateTextEl && updateTextEl.isConnected) {
      updateTextEl.textContent = total > 0
        ? ('下载中 ' + pct + '%（' + U.fmtSize(got) + ' / ' + U.fmtSize(total) + '）')
        : ('已下载 ' + U.fmtSize(got));
    }
  });
}
/* 启动静默检查发现新版本：轻提示（主进程启动 30s 后检查一次） */
if (window.topoUpdate && window.topoUpdate.onAvailable) {
  window.topoUpdate.onAvailable((info) => {
    if (info && info.version) toast('发现新版本 ' + info.version + '，可在「帮助 → 关于」中升级');
  });
}

TopoApp.features.misc = { openRackView, openTypeManager, openHelp, openAbout, runUpdateCheck, openReleasePage, showUpdateDialog };
Object.assign(TopoApp.fns, { openRackView, openTypeManager, openHelp, openAbout, runUpdateCheck, openReleasePage, showUpdateDialog });
})();
