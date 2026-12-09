// @ts-check
/* NetTopo 架构约束测试
 *
 * 静态检查拆分后仍必须守住的边界：主进程纯 Node 模块不依赖 Electron、
 * 渲染层不出现 require、CSP 无 unsafe-eval、跨模块只走 TopoApp 命名空间。
 */
'use strict';
const H = /** @type {any} */ (require('./_harness'));
const { fs, path, root, ok, eq } = H;

/** 头部注明「不依赖 Electron」的纯 Node 模块（新增时同步维护） */
const PURE_NODE_MODULES = [
  'js/shell.js', 'js/shell-utils.js', 'js/shell-sftp-methods.js', 'js/shell-transports.js', 'js/shell-one-shot.js', 'js/shell-deploy-run.js', 'js/monitor.js', 'js/monitor-parse.js', 'js/monitor-snmp.js',
  'js/monitor-manager-core.js', 'js/monitor-manager-validate.js', 'js/monitor-manager-lifecycle.js', 'js/monitor-manager-metrics.js',
  'js/monitor-manager-cycle.js', 'js/monitor-manager-backup.js',
  'js/backup-store.js', 'js/config-backup.js',
  'js/config-search.js', 'js/config-search-worker.js', 'js/capacity-store.js',
  'js/evidence-store.js', 'js/port-ledger.js', 'js/credential-store.js',
  'js/alert-deps.js', 'js/alert-level.js', 'js/webhook-notify.js', 'js/link-path.js',
  'js/link-monitor.js', 'js/event-ack.js', 'js/event-archive.js', 'js/notify-merge.js',
  'js/disk-quota.js', 'js/sla-report.js', 'js/l2-topo.js', 'js/diag.js', 'js/snmp-v3.js',
  'js/config-deploy.js', 'js/updater.js', 'js/ai-llm.js', 'js/ai-llm-wire.js', 'js/maintenance.js',
  'js/log-search.js', 'js/log-search-worker.js', 'js/regex-lab.js', 'js/regex-lab-worker.js',
  'js/svc-tftp.js', 'js/svc-ftp.js', 'js/svc-syslog.js', 'js/svc-trap.js',
  'js/svc-netflow.js', 'js/net-services.js'
];

const RENDERER_SCRIPTS = [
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
  'js/app-wire-overlays.js', 'js/app-wire-monitor.js', 'js/app-wire.js', 'js/app.js', 'js/shell-ui.js', 'js/webview-ui.js',
  'js/shell-pure.js', 'js/shell-sftp.js', 'js/shell-replay.js', 'js/shell-connect.js', 'js/shell-bookmarks.js', 'js/shell-buttons.js', 'js/shell-cast.js', 'js/shell-palette.js', 'js/shell-ai.js'
];

const read = (f) => fs.readFileSync(path.join(root, f), 'utf8');

module.exports = async function run() {
  console.log('== 架构约束：主进程/渲染层边界 ==');

  const electronPeers = PURE_NODE_MODULES.filter(f => /require\(\s*['"]electron['"]\s*\)/.test(read(f)));
  ok(electronPeers.length === 0, '纯 Node 模块不依赖 Electron' + (electronPeers.length ? '（' + electronPeers.join('、') + '）' : ''));

  const requireUsers = RENDERER_SCRIPTS.filter(f => /\brequire\s*\(/.test(read(f)));
  ok(requireUsers.length === 0, '渲染层脚本不使用 require' + (requireUsers.length ? '（' + requireUsers.join('、') + '）' : ''));

  // 跨模块调用只经 TopoApp 命名空间：late 是过渡形态（历史迁移遗留的解构点只减不增），
  // 直接属性访问 `TopoApp.late.fn()` 一律禁止；新模块必须显式依赖 features。
  const jsFiles = fs.readdirSync(path.join(root, 'js')).filter(f => f.endsWith('.js'));
  let lateDirect = 0, lateDestructure = 0;
  for (const f of jsFiles) {
    const src = read('js/' + f);
    lateDirect += (src.match(/TopoApp\.late\./g) || []).length;
    lateDestructure += (src.match(/=\s*TopoApp\.late\b/g) || []).length;
  }
  eq(lateDirect, 0, 'TopoApp.late 直接属性访问为 0（新模块必须显式依赖 features）');
  // 棘轮基线：2026-12 全量拆分后的 47 处解构（只减不增，迁移完成前防继续扩张）
  ok(lateDestructure <= 47, 'TopoApp.late 解构点不超过基线 47（当前 ' + lateDestructure + '）');

  // fns 聚合只允许两种形态：app.js 一次聚合，或功能模块 Object.assign(TopoApp.fns, TopoApp.features.X)；
  // 禁止向 TopoApp.fns.X 裸赋值（绕过功能域注册，拆分后容易出现静默覆盖）
  const fnsAssigners = jsFiles.filter(f => /TopoApp\.fns\.[A-Za-z0-9_]+\s*=(?!=)/.test(read('js/' + f)));
  ok(fnsAssigners.length === 0, '没有模块向 TopoApp.fns 裸赋值' + (fnsAssigners.length ? '（' + fnsAssigners.join('、') + '）' : ''));
  ok((read('js/app.js').match(/Object\.assign\(\s*TopoApp\.fns/g) || []).length === 1, 'app.js 只做一次 TopoApp.fns 聚合');

  // CSP 硬约束：三页 script-src 恰好只有 'self'（不能追加 unsafe-inline/外域），且无 unsafe-eval
  for (const page of ['index.html', 'shell.html', 'webview.html']) {
    const html = read(page);
    const csp = (html.match(/Content-Security-Policy" content="([^"]+)"/) || [])[1] || '';
    const scriptSrc = ((csp.match(/(?:^|;\s*)script-src\s+([^;]+)/) || [])[1] || '').trim();
    eq(scriptSrc, "'self'", page + ' script-src 仅 self');
    ok(!/unsafe-eval/.test(csp), page + ' CSP 禁止 eval');
    ok(/object-src\s+'none'/.test(csp) && /base-uri\s+'none'/.test(csp), page + ' CSP 禁止 object/base-uri');
  }

  // 凭据库跨主机闸门：会建立远程连接且接受 credId 的 IPC 入口必须先过 ensureCredHost
  const mainSrc = read('electron-main.js');
  for (const channel of ['monitor:start', 'shell:oneshot', 'deploy:run', 'link:start']) {
    const re = new RegExp("ipcMain\\.handle\\('" + channel + "', async[\\s\\S]{0,1200}?ensureCredHost\\(");
    ok(re.test(mainSrc), channel + ' 入口先过凭据库跨主机确认闸门');
  }
};

if (require.main === module) {
  module.exports()
    .then(() => process.exit(H.finish() ? 1 : 0))
    .catch((err) => { console.error(err); process.exit(1); });
}
