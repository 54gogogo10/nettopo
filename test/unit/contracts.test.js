// @ts-check
/* NetTopo 导出契约测试
 *
 * 只做静态检查（不启动浏览器）：确认 index.html 的脚本清单、TopoApp.features
 * 的注册名与引用一致，防止拆分/改名后出现静默漏注册或拼写错误。
 */
'use strict';
const H = /** @type {any} */ (require('./_harness'));
const { fs, path, root, ok, eq } = H;

/** index.html 中渲染层脚本的期望顺序（新增模块时同步维护） */
const EXPECTED_SCRIPTS = [
  'js/util.js', 'js/util-types.js', 'js/util-device.js', 'js/util-config.js', 'js/util-net.js',
  'js/util-discover.js', 'js/util-deploy.js', 'js/util-ipam.js', 'js/util-proto.js',
  'js/util-plan.js', 'js/util-analysis.js',
  'js/i18n.js', 'js/model.js', 'js/layout.js', 'js/vsdx.js', 'js/pdf.js',
  'js/l2-topo.js', 'js/port-ledger.js', 'js/alert-level.js', 'js/link-path.js',
  'js/render-view.js', 'js/render-interact.js', 'js/render.js', 'js/app-core.js', 'js/app-history.js', 'js/app-selection.js',
  'js/app-panel.js', 'js/app-persist.js', 'js/app-theme.js', 'js/app-ui.js',
  'js/app-diag-tools.js', 'js/app-net-services.js', 'js/app-misc.js',
  'js/app-reports-sla.js', 'js/app-reports-ops.js', 'js/app-reports-plan.js', 'js/app-reports-evidence.js', 'js/app-reports.js',
  'js/app-monitor-views.js', 'js/app-config-deploy.js', 'js/app-config-gen.js', 'js/app-config-ops.js',
  'js/app-alerting-deps.js', 'js/app-alerting-sound.js', 'js/app-alerting-webhook.js', 'js/app-alerting-link-core.js', 'js/app-alerting-link-ui.js', 'js/app-alerting.js',
  'js/app-proto-trace.js', 'js/app-proto-discover.js', 'js/app-proto-neighbors.js', 'js/app-proto.js',
  'js/app-monitor-cfg-base.js', 'js/app-monitor-dialogs.js', 'js/app-monitor-config.js', 'js/app-monitor-evidence.js', 'js/app-monitor-center-pages.js', 'js/app-monitor-core.js', 'js/app-ai.js',
  'js/app-project-io.js', 'js/app-project-underlay.js', 'js/app-project-core.js', 'js/app-project.js',
  'js/app-edit-tools.js', 'js/app-edit-nodes.js', 'js/app-edit.js',
  'js/app-analysis.js', 'js/app-ip-tools.js', 'js/app-search.js', 'js/app-credentials.js',
  'js/app-wire-overlays.js', 'js/app-wire-monitor.js', 'js/app-wire.js', 'js/app.js'
];

/** 功能域公开 API 的期望注册名（新增/删除域时同步维护） */
const EXPECTED_FEATURES = [
  'ai', 'alertDeps', 'alertLinkCore', 'alertLinkUI', 'alertSound', 'alertWebhook', 'alerting', 'analysis', 'configDeployOps', 'configGen', 'configOps', 'credentials', 'diagTools', 'edit', 'editNodes', 'editTools', 'history',
  'ipTools', 'misc', 'monitorCenterPages', 'monitorCfg', 'monitorCfgBase', 'monitorCore', 'monitorDialogs', 'monitorEvidence', 'monitorViews', 'netServices', 'panel', 'persist',
  'project', 'projectCore', 'projectIO', 'projectUnderlay', 'proto', 'protoDiscover', 'protoNeighbors', 'protoTrace', 'reportEvidence', 'reportOps', 'reportPlan', 'reportSla', 'reports', 'search', 'selection', 'theme', 'ui', 'wire', 'wireMonitorEvents', 'wireOverlays'
];

function htmlScripts(file) {
  const html = fs.readFileSync(path.join(root, file), 'utf8');
  return [...html.matchAll(/<script\s+src="([^"]+)"/g)]
    .map(m => m[1].split('?')[0])
    .filter(src => !src.startsWith('lib/'));
}

module.exports = async function run() {
  console.log('== 导出契约：脚本清单与功能域 ==');

  const actual = htmlScripts('index.html');
  eq(actual.join(','), EXPECTED_SCRIPTS.join(','), 'index.html 脚本清单与顺序符合契约');
  ok(actual.every(f => fs.existsSync(path.join(root, f))), 'index.html 引用的脚本文件都存在');

  // 功能域注册：只允许 app-*.js 注册，注册名必须在清单内
  const appFiles = fs.readdirSync(path.join(root, 'js')).filter(f => /^app-.*\.js$/.test(f));
  const assigned = new Set();
  const offenders = [];
  for (const f of appFiles) {
    const src = fs.readFileSync(path.join(root, 'js', f), 'utf8');
    for (const m of src.matchAll(/(?:TopoApp\.features\.([A-Za-z0-9_]+)\s*=(?!=)|defineFeature\(\s*['"]([A-Za-z0-9_]+)['"])/g)) {
      const name = m[1] || m[2];
      assigned.add(name);
      if (!EXPECTED_FEATURES.includes(name)) offenders.push(f + ':' + name);
    }
  }
  eq([...assigned].sort().join(','), [...EXPECTED_FEATURES].sort().join(','), 'TopoApp.features 注册名与契约一致');
  ok(offenders.length === 0, '不存在契约外的功能域注册' + (offenders.length ? '（' + offenders.join('、') + '）' : ''));

  // 引用检查：任何 TopoApp.features.X 引用都必须能在注册清单中找到
  const allJs = fs.readdirSync(path.join(root, 'js')).filter(f => f.endsWith('.js'));
  const missing = new Set();
  for (const f of allJs) {
    const src = fs.readFileSync(path.join(root, 'js', f), 'utf8');
    for (const m of src.matchAll(/TopoApp\.features\.([A-Za-z0-9_]+)/g)) {
      if (!assigned.has(m[1])) missing.add(f + ':' + m[1]);
    }
  }
  ok(missing.size === 0, '不存在引用未注册功能域' + (missing.size ? '（' + [...missing].join('、') + '）' : ''));

  // 显式注册器就位（新模块用它替代裸赋值）
  const coreSrc = fs.readFileSync(path.join(root, 'js/app-core.js'), 'utf8');
  ok(/defineFeature\s*\(/.test(coreSrc) && /features,\s*\n\s*defineFeature/.test(coreSrc), 'app-core 暴露 TopoApp.defineFeature');

  // 另外两个页面的脚本清单同样不能丢文件，且顺序固定（拆分脚本被误删时运行时才会缺模块）
  const EXPECTED_SHELL_SCRIPTS = [
    'js/shell-pure.js', 'js/shell-sftp.js', 'js/shell-replay.js', 'js/shell-connect.js',
    'js/shell-bookmarks.js', 'js/shell-buttons.js', 'js/shell-cast.js', 'js/shell-palette.js',
    'js/shell-ai.js', 'js/shell-ui.js'
  ];
  eq(htmlScripts('shell.html').join(','), EXPECTED_SHELL_SCRIPTS.join(','), 'shell.html 脚本清单与顺序符合契约');
  eq(htmlScripts('webview.html').join(','), 'js/util.js,js/webview-ui.js', 'webview.html 脚本清单符合契约');
  for (const page of ['shell.html', 'webview.html']) {
    const scripts = htmlScripts(page);
    ok(scripts.length > 0 && scripts.every(f => fs.existsSync(path.join(root, f))), page + ' 脚本清单完整');
  }
};

if (require.main === module) {
  module.exports()
    .then(() => process.exit(H.finish() ? 1 : 0))
    .catch((err) => { console.error(err); process.exit(1); });
}
