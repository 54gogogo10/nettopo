// @ts-check
/* NetTopo 纯逻辑测试聚合入口
 *
 * 断言已按领域拆到 test/unit/*.test.js，本文件只负责按原执行顺序串联，
 * 并在结束时汇总通过/失败/跳过计数。单个领域也可直接运行：
 *   node test/unit/core-model.test.js
 *
 * 共享沙箱、断言计数与助手见 test/unit/_harness.js。
 */
'use strict';
const fs = require('fs');
const path = require('path');
const H = require('./unit/_harness');

// 顺序与原 test/run-tests.js 的段落顺序保持一致（异步用例依赖前序模块状态）
const DOMAINS = [
  './unit/contracts.test.js',
  './unit/architecture.test.js',
  './unit/typing.test.js',
  './unit/core-model.test.js',
  './unit/analysis.test.js',
  './unit/neighbor.test.js',
  './unit/layout.test.js',
  './unit/export-config.test.js',
  './unit/shell.test.js',
  './unit/monitor-core.test.js',
  './unit/monitor-regression.test.js',
  './unit/monitor-deploy.test.js',
  './unit/monitor-ssh-ops.test.js',
  './unit/monitor-snmp.test.js',
  './unit/services.test.js',
  './unit/security.test.js',
  './unit/ai.test.js',
  './unit/features-review.test.js',
  './unit/features-ops.test.js',
  './unit/project-regression.test.js',
  './unit/lab-checks.test.js',
  './unit/features-runtime.test.js',
  './unit/misc.test.js',
  './unit/monitor-scheduling.test.js',
  './unit/monitor-coverage.test.js',
  './unit/util-config-cov.test.js',
  './unit/updater-network.test.js',
  './unit/ipc-contract.test.js'
];

(async () => {
  // 守卫：unit 目录下新增的 *.test.js 必须登记到 DOMAINS，否则该域从未执行却仍全绿
  const listed = new Set(DOMAINS.map(d => d.replace('./unit/', '')));
  const onDisk = fs.readdirSync(path.join(__dirname, 'unit')).filter(f => f.endsWith('.test.js'));
  const unlisted = onDisk.filter(f => !listed.has(f));
  if (unlisted.length) {
    console.error('！！以下测试域未登记到 test/run-tests.js 的 DOMAINS：' + unlisted.join('、') + ' ！！');
    process.exit(1);
  }
  for (const f of DOMAINS) {
    try {
      await require(f)();
    } catch (err) {
      console.error('！！测试域执行失败：' + f + ' ！！');
      throw err;
    }
  }
  process.exit(H.finish() ? 1 : 0);
})().catch((err) => {
  console.error(err);
  process.exit(1);
});
