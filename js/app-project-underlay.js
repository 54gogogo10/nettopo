// @ts-check
/* ============================================================
 * NetTopo app-project-underlay.js —— 机房平面图底图（导入/对齐/尺寸/锁定）
 * 阶段 4 从 app-project.js 拆出；依赖 app-core.js 的共享状态与晚绑定桥。
 * ============================================================ */
(function () {
'use strict';
const { U, M, Layout, $, $$, T, lsGet, lsSet, state, sheetUndoStore } = TopoApp.core;
// 仍留在 app.js 的公共函数：晚绑定，调用时再解析（见 app-core.js 的 late 代理）
const { autoLayout, setMode, abortNudgeMerge, pushUndo, updateUndoBtns, normView, saveGraph,
        refreshAll, renderSelCard, saveMonitorCfg, reconcileMonitors, stopMonitorForNode,
        normalizeMonitorHosts, encryptSecretValue, decryptSecretValue, secureBridge,
        transformHostSecrets, bindCredPicker, credPickerHtml, hydrateCredPickers, confirmBox,
        openModal, toast, getCredCache, setLayoutCancel, showProjectDiff } = TopoApp.late;

/* ================= 机房平面图底图 =================
 * 把机房/楼层的平面图垫在画布最底层当参照，设备按真实位置摆放。每张图纸一张底图，
 * 图片以 dataURL 存进工程文件（所以体积有 6MB 硬上限——否则一张扫描图会让每次自动备份都变成几十 MB）。
 * 「调整底图」模式下可直接拖动移动、右下角手柄缩放；锁定后不再响应拖动（防误移动）。 */
let underlaySaveTimer = null;
/** 内容包围盒（设备 + 文字）：底图初始尺寸与「对齐内容」用 */
function contentBox() {
  let minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity;
  for (const n of state.nodes) { minX = Math.min(minX, n.x); minY = Math.min(minY, n.y); maxX = Math.max(maxX, n.x + n.w); maxY = Math.max(maxY, n.y + n.h); }
  for (const t of state.texts) { minX = Math.min(minX, t.x); minY = Math.min(minY, t.y); maxX = Math.max(maxX, t.x + (t.w || 160)); maxY = Math.max(maxY, t.y + (t.h || 40)); }
  if (!isFinite(minX)) return { x: 0, y: 0, w: 0, h: 0 };
  return { x: minX, y: minY, w: maxX - minX, h: maxY - minY };
}
/** 把当前底图交给渲染层（拖动/缩放改动回写 state；落盘 600ms 防抖——拖动中不断序列化几 MB 图片会卡） */
function applyUnderlay() {
  const renderer = TopoApp.core.renderer;
  if (!renderer || typeof renderer.setUnderlay !== 'function') return;
  renderer.setUnderlay(state.underlay, (patch) => {
    if (!state.underlay) return;
    for (const [k, v] of Object.entries(patch || {})) if (Number.isFinite(v)) state.underlay[k] = v;
    if (state.sheets[state.sheetIdx]) state.sheets[state.sheetIdx].underlay = state.underlay;
    renderer.setUnderlay(state.underlay);   // 立即重绘（拖动要跟手）
    renderer.update();                      // 拖动路径必须显式重绘：setUnderlay 只清重建标记，不触发帧
    if (underlaySaveTimer) clearTimeout(underlaySaveTimer);
    underlaySaveTimer = setTimeout(() => { underlaySaveTimer = null; try { saveGraph(); } catch (e) { /* ignore */ } }, 600);
  });
  // setUnderlay 只清「重建标记」，真正的 DOM 重建在 update() 里（_renderUnderlay）：
  // 不下发这一帧，调用方拿到的仍是上一张底图（切页/打开工程/撤销恢复都会表现为「底图没出现」）。
  renderer.update();
}
function openUnderlayPanel() {
  const renderer = TopoApp.core.renderer;
  const root = $('#modalRoot');
  const ov = document.createElement('div');
  ov.className = 'overlay';
  const u = state.underlay;
  ov.innerHTML = `
    <div class="modal" role="dialog" style="width:740px;max-height:84vh;display:flex;flex-direction:column">
      <h3>机房平面图底图</h3>
      <div class="m-sub">导入机房/楼层平面图作为画布底图（<b>每张图纸一张</b>，随工程保存）。勾选「调整底图」后可直接在画布上<b>拖动移动</b>、<b>右下角手柄缩放</b>；锁定后不再响应拖动。导出 PDF / 图片 / SVG <b>会带上底图</b>（与屏幕所见一致），Visio 导出不含底图。</div>
      <div class="frow"><label>图片（PNG / JPG / GIF / WebP / SVG，建议 2MB 以内）</label>
        <input id="ulFile" type="file" accept="image/png,image/jpeg,image/gif,image/webp,image/svg+xml"/></div>
      <div id="ulInfo" class="m-sub" style="margin:2px 0 8px"></div>
      <div class="frow" style="display:flex;gap:14px;align-items:center;flex-wrap:wrap">
        <label style="display:flex;align-items:center;gap:5px;margin:0"><input id="ulVisible" type="checkbox"/> 显示底图</label>
        <label style="display:flex;align-items:center;gap:5px;margin:0"><input id="ulAdjust" type="checkbox"/> 调整底图（拖动/缩放）</label>
        <label style="display:flex;align-items:center;gap:5px;margin:0"><input id="ulLocked" type="checkbox"/> 锁定位置</label>
        <label style="display:flex;align-items:center;gap:5px;margin:0">不透明度 <input id="ulOpacity" type="range" min="5" max="100" step="5" style="width:110px"/><span id="ulOpacityVal" style="width:40px;text-align:right"></span></label>
      </div>
      <div class="frow" style="display:flex;gap:8px;align-items:flex-end;flex-wrap:wrap">
        <div class="frow" style="margin:0"><label>X</label><input id="ulX" type="number" style="width:88px"/></div>
        <div class="frow" style="margin:0"><label>Y</label><input id="ulY" type="number" style="width:88px"/></div>
        <div class="frow" style="margin:0"><label>宽</label><input id="ulW" type="number" style="width:88px"/></div>
        <div class="frow" style="margin:0"><label>高</label><input id="ulH" type="number" style="width:88px"/></div>
        <button type="button" class="tb" id="ulFit">对齐内容（设备范围）</button>
        <button type="button" class="tb" id="ulReset">按原始比例</button>
      </div>
      <div class="m-actions">
        <button type="button" class="tb" id="ulRemove"${u ? '' : ' disabled'}>移除底图</button>
        <span style="flex:1"></span>
        <button type="button" class="tb" data-act="close">关闭</button>
      </div>
    </div>`;
  root.appendChild(ov);
  ov.tabIndex = -1; ov.focus();
  const close = () => ov.remove();
  ov.addEventListener('pointerdown', (e) => { if (e.target === ov) close(); });
  ov.addEventListener('keydown', (e) => { if (e.key === 'Escape') { e.stopPropagation(); close(); } });
  ov.querySelector('[data-act=close]').onclick = close;
  const infoEl = ov.querySelector('#ulInfo');
  const ids = ['#ulVisible', '#ulAdjust', '#ulLocked', '#ulOpacity', '#ulX', '#ulY', '#ulW', '#ulH', '#ulFit', '#ulReset'];
  const sync = () => {
    const c = state.underlay;
    ov.querySelector('#ulVisible').checked = !!(c && c.visible !== false);
    ov.querySelector('#ulAdjust').checked = !!(c && c.adjust);
    ov.querySelector('#ulLocked').checked = !!(c && c.locked);
    const op = c ? Math.round((c.opacity == null ? 0.85 : c.opacity) * 100) : 85;
    ov.querySelector('#ulOpacity').value = String(op);
    ov.querySelector('#ulOpacityVal').textContent = op + '%';
    ov.querySelector('#ulX').value = c ? Math.round(c.x) : '';
    ov.querySelector('#ulY').value = c ? Math.round(c.y) : '';
    ov.querySelector('#ulW').value = c ? Math.round(c.w) : '';
    ov.querySelector('#ulH').value = c ? Math.round(c.h) : '';
    ov.querySelector('#ulRemove').disabled = !c;
    for (const id of ids) ov.querySelector(id).disabled = !c;
    infoEl.innerHTML = c
      ? ('当前：<b>' + U.escHtml(c.name || '未命名') + '</b>　' + Math.round(c.w) + '×' + Math.round(c.h) + ' @ (' + Math.round(c.x) + ', ' + Math.round(c.y) + ')'
        + '　图片约 <b>' + (c.dataUrl.length / 1024 / 1024).toFixed(2) + ' MB</b>（base64，随工程保存）'
        + (c.dataUrl.length > 2 * 1024 * 1024 ? ' <span style="color:#f59e0b">偏大：会明显增加工程与自动备份体积</span>' : ''))
      : '尚未导入底图。';
    if (typeof renderer.syncUnderlayMode === 'function') renderer.syncUnderlayMode(!!(c && c.adjust && !c.locked));
  };
  const commit = (patch) => {
    if (!state.underlay) return;
    Object.assign(state.underlay, patch);
    state.underlay = U.sanitizeUnderlay(state.underlay);
    if (state.sheets[state.sheetIdx]) state.sheets[state.sheetIdx].underlay = state.underlay;
    applyUnderlay(); renderer.update(); sync();
    if (underlaySaveTimer) clearTimeout(underlaySaveTimer);
    underlaySaveTimer = setTimeout(() => { underlaySaveTimer = null; try { saveGraph(); } catch (e) { /* ignore */ } }, 600);
  };
  ov.querySelector('#ulFile').onchange = async (e) => {
    const f = (e.target.files || [])[0];
    if (!f) return;
    if (f.size > 4.5 * 1024 * 1024) { toast('图片过大（' + (f.size / 1024 / 1024).toFixed(1) + ' MB）：请压到 4MB 以内再导入（base64 后受 6MB 上限约束）'); e.target.value = ''; return; }
    const dataUrl = await new Promise((res) => { const fr = new FileReader(); fr.onload = () => res(String(fr.result || '')); fr.onerror = () => res(''); fr.readAsDataURL(f); });
    if (!U.sanitizeUnderlay({ dataUrl })) { toast('图片格式不受支持（PNG / JPG / GIF / WebP / SVG）或体积超限'); e.target.value = ''; return; }
    const size = await new Promise((res) => {
      const im = new Image();
      im.onload = () => res({ w: im.naturalWidth || 1200, h: im.naturalHeight || 800 });
      im.onerror = () => res({ w: 1200, h: 800 });
      im.src = dataUrl;
    });
    const box = contentBox();
    const targetW = Math.max(400, Math.min(4000, box.w || 1200));
    const scale = targetW / (size.w || 1200);
    state.underlay = U.sanitizeUnderlay({
      dataUrl, name: f.name, x: Math.round(box.x || 0), y: Math.round(box.y || 0),
      w: Math.round(size.w * scale), h: Math.round(size.h * scale), opacity: 0.85, visible: true, locked: false, adjust: true
    });
    if (state.sheets[state.sheetIdx]) state.sheets[state.sheetIdx].underlay = state.underlay;
    applyUnderlay(); renderer.update(); sync(); saveGraph();
    toast('已导入底图：' + f.name + '（' + Math.round(size.w * scale) + '×' + Math.round(size.h * scale) + '；勾选「调整底图」后可拖动摆放）');
    e.target.value = '';
  };
  ov.querySelector('#ulVisible').onchange = (e) => commit({ visible: e.target.checked });
  ov.querySelector('#ulAdjust').onchange = (e) => commit({ adjust: e.target.checked });
  ov.querySelector('#ulLocked').onchange = (e) => commit({ locked: e.target.checked });
  ov.querySelector('#ulOpacity').oninput = (e) => commit({ opacity: Number(e.target.value) / 100 });
  for (const [id, key] of [['#ulX', 'x'], ['#ulY', 'y'], ['#ulW', 'w'], ['#ulH', 'h']]) {
    ov.querySelector(id).onchange = (e) => { const v = Number(e.target.value); if (Number.isFinite(v)) commit({ [key]: v }); };
  }
  ov.querySelector('#ulFit').onclick = () => {
    const box = contentBox();
    if (!box.w || !box.h) { toast('画布暂无内容（设备/文字），无法对齐'); return; }
    const ratio = (state.underlay && state.underlay.w) ? state.underlay.h / state.underlay.w : 0.75;
    commit({ x: Math.round(box.x), y: Math.round(box.y), w: Math.round(box.w), h: Math.round(box.w * ratio) });
    toast('底图已对齐到设备范围（' + Math.round(box.w) + '×' + Math.round(box.w * ratio) + '）');
  };
  ov.querySelector('#ulReset').onclick = () => {
    if (!state.underlay) return;
    const box = contentBox();
    const targetW = Math.max(400, Math.min(4000, box.w || 1200));
    const ratio = state.underlay.h / state.underlay.w;
    commit({ w: Math.round(targetW), h: Math.round(targetW * ratio) });
    toast('已按原始宽高比重新设定尺寸');
  };
  ov.querySelector('#ulRemove').onclick = async () => {
    if (!state.underlay) return;
    if (!(await confirmBox('移除当前图纸的底图？（设备位置不受影响）'))) return;
    state.underlay = null;
    if (state.sheets[state.sheetIdx]) state.sheets[state.sheetIdx].underlay = null;
    applyUnderlay(); renderer.update(); sync(); saveGraph();
    toast('已移除底图');
  };
  sync();
}

TopoApp.features.projectUnderlay = { contentBox, applyUnderlay, openUnderlayPanel };
Object.assign(TopoApp.fns, TopoApp.features.projectUnderlay);
})();
