// @ts-check
/* NetTopo 类型棘轮（ratchet）测试
 *
 * 已纳入 // @ts-check 的文件必须保持纳入，且不得用 @ts-nocheck / @ts-ignore
 * 把错误静默掉。新增纯 Node 模块时同步加入 PURE_NODE_REQUIRED。
 */
'use strict';
const H = /** @type {any} */ (require('./_harness'));
const { fs, path, root, ok, eq } = H;

/** 已纳入类型检查的文件（阶段 7 第一批：纯函数/主进程层；第二批：渲染层 UI） */
const TYPED_FILES = [
  'bump-version.js', 'cli.js', 'electron-main.js', 'gen-checksums.js',
  'preload.js', 'preload-shell.js', 'preload-webview.js',
  'js/ai-llm.js', 'js/ai-llm-wire.js', 'js/alert-deps.js', 'js/alert-level.js', 'js/app-core.js',
  'js/backup-store.js', 'js/capacity-store.js', 'js/config-backup.js',
  'js/config-deploy.js', 'js/config-search.js', 'js/config-search-worker.js',
  'js/credential-store.js', 'js/diag.js', 'js/disk-quota.js',
  'js/event-ack.js', 'js/event-archive.js', 'js/evidence-store.js',
  'js/i18n.js', 'js/l2-topo.js', 'js/layout.js', 'js/link-monitor.js',
  'js/link-path.js', 'js/log-search.js', 'js/log-search-worker.js',
  'js/maintenance.js', 'js/model.js', 'js/monitor.js', 'js/net-services.js',
  'js/monitor-parse.js', 'js/monitor-snmp.js', 'js/monitor-manager-core.js', 'js/monitor-manager-validate.js', 'js/monitor-manager-lifecycle.js',
  'js/monitor-manager-metrics.js', 'js/monitor-manager-cycle.js', 'js/monitor-manager-backup.js',
  'js/notify-merge.js', 'js/pdf.js', 'js/port-ledger.js',
  'js/regex-lab.js', 'js/regex-lab-worker.js', 'js/shell.js', 'js/shell-utils.js', 'js/shell-one-shot.js', 'js/shell-deploy-run.js',
  'js/shell-sftp-methods.js', 'js/shell-transports.js', 'js/sla-report.js',  'js/snmp-v3.js', 'js/svc-ftp.js', 'js/svc-netflow.js', 'js/svc-syslog.js',
  'js/svc-tftp.js', 'js/svc-trap.js', 'js/updater.js', 'js/util.js',
  'js/util-types.js', 'js/util-device.js', 'js/util-config.js', 'js/util-net.js',
  'js/util-discover.js', 'js/util-deploy.js', 'js/util-ipam.js', 'js/util-proto.js',
  'js/util-plan.js', 'js/util-analysis.js',
  'js/vsdx.js', 'js/webhook-notify.js',
  // 第二批：渲染层 UI（app-* 功能模块与画布渲染）
  'js/app.js', 'js/render.js', 'js/render-view.js', 'js/render-interact.js', 'js/shell-ui.js', 'js/webview-ui.js',
  'js/shell-bookmarks.js', 'js/shell-buttons.js', 'js/shell-cast.js', 'js/shell-palette.js',
  'js/app-ai.js', 'js/app-alerting.js', 'js/app-alerting-deps.js', 'js/app-alerting-sound.js', 'js/app-alerting-webhook.js', 'js/app-alerting-link-core.js', 'js/app-alerting-link-ui.js', 'js/app-analysis.js',
  'js/app-config-deploy.js', 'js/app-config-gen.js', 'js/app-config-ops.js', 'js/app-credentials.js', 'js/app-diag-tools.js',
  'js/app-edit.js', 'js/app-edit-tools.js', 'js/app-edit-nodes.js', 'js/app-history.js', 'js/app-ip-tools.js',
  'js/app-misc.js', 'js/app-monitor-core.js', 'js/app-monitor-evidence.js', 'js/app-monitor-center-pages.js', 'js/app-monitor-cfg-base.js', 'js/app-monitor-dialogs.js', 'js/app-monitor-config.js', 'js/app-monitor-views.js',
  'js/app-net-services.js', 'js/app-panel.js', 'js/app-persist.js',
  'js/app-project.js', 'js/app-project-io.js', 'js/app-project-underlay.js', 'js/app-project-core.js',
  'js/app-proto.js', 'js/app-proto-trace.js', 'js/app-proto-discover.js',
  'js/app-proto-neighbors.js', 'js/app-reports.js',
  'js/app-reports-sla.js', 'js/app-reports-ops.js', 'js/app-reports-plan.js', 'js/app-reports-evidence.js',
  'js/app-search.js', 'js/app-selection.js', 'js/app-theme.js',
  'js/app-ui.js', 'js/app-wire.js', 'js/app-wire-overlays.js', 'js/app-wire-monitor.js',
  // 第三批：单元测试与集成测试脚本
  'test/run-tests.js',
  'test/unit/_harness.js', 'test/unit/ai.test.js', 'test/unit/analysis.test.js',
  'test/unit/architecture.test.js', 'test/unit/contracts.test.js',
  'test/unit/core-model.test.js', 'test/unit/export-config.test.js',
  'test/unit/features-ops.test.js', 'test/unit/features-review.test.js',
  'test/unit/features-runtime.test.js', 'test/unit/layout.test.js',
  'test/unit/misc.test.js', 'test/unit/monitor-core.test.js',
  'test/unit/monitor-deploy.test.js', 'test/unit/monitor-regression.test.js',
  'test/unit/monitor-snmp.test.js', 'test/unit/monitor-ssh-ops.test.js',
  'test/unit/neighbor.test.js', 'test/unit/security.test.js',
  'test/unit/services.test.js', 'test/unit/shell.test.js',
  'test/unit/typing.test.js',
  'test/e2e.js', 'test/gen-e2e.js', 'test/lab-lib.js', 'test/live.js',
  'test/gui-live.js', 'test/gui-real.js', 'test/gui-real-menus.js',
  'test/gui-real-devices.js', 'test/gui-real-lab-setup.js',
  'test/gen-bigtopo.js', 'test/export_pdf_sample.js',
  'test/debug_canvas.js', 'test/debug2.js', 'test/debug3.js',
  'test/open_and_operate.js', 'test/real_chrome_test.js',
  'test/test_exe.js', 'test/test_portable.js',
  'js/shell-pure.js', 'js/shell-sftp.js', 'js/shell-replay.js', 'js/shell-connect.js', 'js/shell-ai.js'
];

/** 必须保持类型检查的纯 Node 模块（新增模块时同步维护） */
const PURE_NODE_REQUIRED = [
  'js/shell.js', 'js/shell-utils.js', 'js/shell-sftp-methods.js', 'js/shell-transports.js', 'js/shell-one-shot.js', 'js/shell-deploy-run.js', 'js/monitor.js', 'js/monitor-parse.js', 'js/monitor-snmp.js',
  'js/monitor-manager-core.js', 'js/monitor-manager-validate.js', 'js/monitor-manager-lifecycle.js', 'js/monitor-manager-metrics.js',
  'js/monitor-manager-cycle.js', 'js/monitor-manager-backup.js',
  'js/backup-store.js', 'js/config-backup.js',
  'js/config-search.js', 'js/config-search-worker.js', 'js/capacity-store.js',
  'js/evidence-store.js', 'js/port-ledger.js', 'js/credential-store.js',
  'js/alert-deps.js', 'js/alert-level.js', 'js/webhook-notify.js',
  'js/link-path.js', 'js/link-monitor.js', 'js/event-ack.js',
  'js/event-archive.js', 'js/notify-merge.js', 'js/disk-quota.js',
  'js/sla-report.js', 'js/l2-topo.js', 'js/diag.js', 'js/snmp-v3.js',
  'js/config-deploy.js', 'js/updater.js', 'js/ai-llm.js', 'js/ai-llm-wire.js', 'js/maintenance.js',
  'js/log-search.js', 'js/log-search-worker.js', 'js/regex-lab.js',
  'js/regex-lab-worker.js', 'js/svc-tftp.js', 'js/svc-ftp.js',
  'js/svc-syslog.js', 'js/svc-trap.js', 'js/svc-netflow.js', 'js/net-services.js'
];

const read = (f) => fs.readFileSync(path.join(root, f), 'utf8');

module.exports = async function run() {
  console.log('== 类型棘轮：@ts-check 覆盖清单 ==');

  const missing = TYPED_FILES.filter(f => !/^\s*\/\/\s*@ts-check/m.test(read(f).split(/\r?\n/).slice(0, 3).join('\n')));
  ok(missing.length === 0, '已纳入清单的文件都保留 @ts-check' + (missing.length ? '（' + missing.join('、') + '）' : ''));

  const noCheck = TYPED_FILES.filter(f => /^\s*\/\/\s*@ts-nocheck/m.test(read(f)));
  ok(noCheck.length === 0, '已纳入文件不得使用 @ts-nocheck' + (noCheck.length ? '（' + noCheck.join('、') + '）' : ''));

  const ignores = [];
  for (const f of TYPED_FILES) {
    if (/^\s*\/\/\s*@ts-(ignore|expect-error)/m.test(read(f))) ignores.push(f);
  }
  ok(ignores.length === 0, '已纳入文件不靠 @ts-ignore/@ts-expect-error 压制错误' + (ignores.length ? '（' + ignores.join('、') + '）' : ''));

  const untypedNode = PURE_NODE_REQUIRED.filter(f => !TYPED_FILES.includes(f));
  ok(untypedNode.length === 0, '纯 Node 模块全部纳入类型检查' + (untypedNode.length ? '（缺：' + untypedNode.join('、') + '）' : ''));

  // 覆盖数只增不减：… → shell 177 → monitorManager 179 → aiLlm 180
  ok(TYPED_FILES.length >= 180, '类型检查覆盖文件数不低于当前基线（当前 ' + TYPED_FILES.length + '）');
  eq(new Set(TYPED_FILES).size, TYPED_FILES.length, '清单无重复文件');

  // 所有纳入文件必须存在，避免改名后清单变成死条目
  const absent = TYPED_FILES.filter(f => !fs.existsSync(path.join(root, f)));
  ok(absent.length === 0, '清单中的文件都存在' + (absent.length ? '（' + absent.join('、') + '）' : ''));

  // 已纳入文件必须真的落在某个 tsconfig 的 include 内，否则 @ts-check 不会生效
  const includes = ['tsconfig.web.json', 'tsconfig.node.json']
    .flatMap(f => JSON.parse(read(f)).include || []);
  // 简易 glob：**/ 允许零或多级目录，* 不跨目录
  const globRe = (p) => new RegExp('^' + p
    .replace(/[.+?^${}()|[\]\\]/g, '\\$&')
    .replace(/\*\*\//g, '\u0000')
    .replace(/\*/g, '[^/]*')
    .replace(/\u0000/g, '(?:.*/)?') + '$');
  const covered = (f) => includes.some(p => (p === f ? true : (p.includes('*') ? globRe(p).test(f) : false)));
  const uncovered = TYPED_FILES.filter(f => !covered(f));
  ok(uncovered.length === 0, '已纳入文件都在 tsconfig include 范围内' + (uncovered.length ? '（' + uncovered.join('、') + '）' : ''));
};

if (require.main === module) {
  module.exports()
    .then(() => process.exit(H.finish() ? 1 : 0))
    .catch((err) => { console.error(err); process.exit(1); });
}
