// @ts-check
/* ============================================================
 * NetTopo app-theme.js —— 主题、侧栏收起与界面缩放
 * 阶段 1 从 app.js 抽出；依赖 app-core.js 的共享状态与晚绑定桥。
 * ============================================================ */
(function () {
'use strict';
const { U, $, T, state, lsGet, lsSet } = TopoApp.core;
// 仍留在 app.js 的公共函数：晚绑定，调用时再解析（见 app-core.js 的 late 代理）
const { toast } = TopoApp.late;

function setPanelOff(off, persist, fit) {
  const renderer = TopoApp.core.renderer;
  const was = document.body.classList.contains('panel-off');
  document.body.classList.toggle('panel-off', !!off);
  const el = $('#btnPanel');
  if (el) el.title = off ? '展开面板' : '收起面板';
  if (persist) { try { localStorage.setItem('nettopo.panelUser', '1'); } catch (e) { /* ignore */ } }
  if (fit && was !== !!off && !off) renderer.fit(); // 手动展开后画布宽度变化，重新适应视图
}
function togglePanel() { setPanelOff(!document.body.classList.contains('panel-off'), true, true); }
/* 最小窗口（1024~1099）默认收起侧栏，把宽度让给画布；用户手动切换过则尊重用户选择 */
function initResponsivePanel() {
  const mq = window.matchMedia('(max-width: 1099px)');
  const apply = () => {
    if (lsGet('nettopo.panelUser', '')) return;
    setPanelOff(mq.matches, false, false);
  };
  apply();
  if (mq.addEventListener) mq.addEventListener('change', apply);
}
function applyTheme() {
  const renderer = TopoApp.core.renderer;
  document.documentElement.setAttribute('data-theme', state.theme);
  $('#btnTheme').innerHTML = `<i class="ic" data-ic="${state.theme === 'dark' ? 'sun' : 'moon'}"></i>`;
  U.fillIcons();
  renderer.update();
}
function toggleTheme() {
  state.theme = state.theme === 'dark' ? 'light' : 'dark';
  lsSet('nettopo.theme', state.theme);
  applyTheme();
}

/* 界面缩放：桌面版走 Electron 的 webContents zoom（原生缩放，弹窗/坐标都正确）。
 * 浏览器路径不启用：CSS zoom 会让 fixed 遮罩与 vh 尺寸失真，宁可明确提示桌面版专属。 */
function applyUiZoom(z, persist) {
  const v = Math.min(1.5, Math.max(0.8, Number(z) || 1));
  if (!(window.topoUI && window.topoUI.setZoom)) {
    state.uiZoom = 1;
    if (persist) toast('界面缩放需要桌面版（Electron）环境', 'warn');
    return false;
  }
  state.uiZoom = v;
  try {
    const p = window.topoUI.setZoom(v);
    if (p && p.catch) p.catch(() => {});
  } catch (e) { /* ignore */ }
  if (persist) { try { localStorage.setItem('nettopo.uiZoom', String(v)); } catch (e) { /* ignore */ } }
  return true;
}
function setUiZoom(z) {
  if (!applyUiZoom(z, true)) return;
  toast(T('界面缩放已设为') + ' ' + Math.round(state.uiZoom * 100) + '%', 'info');
}

TopoApp.features.theme = { setPanelOff, togglePanel, initResponsivePanel, applyTheme, toggleTheme, applyUiZoom, setUiZoom };
// 同时登记到晚绑定公共表：供其他已抽出模块调用
Object.assign(TopoApp.fns, { setPanelOff, togglePanel, initResponsivePanel, applyTheme, toggleTheme, applyUiZoom, setUiZoom });
})();
