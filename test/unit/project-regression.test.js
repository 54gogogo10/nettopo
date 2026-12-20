// @ts-check
'use strict';
const { fs, os, path, ok, eq, rmTmp } = /** @type {any} */ (require('./_harness'));
const { BackupStore } = require('../../js/backup-store');
const { ConfigBackupStore } = require('../../js/config-backup');
const { CapacityStore, dayKey } = require('../../js/capacity-store');
const sla = require('../../js/sla-report');
const { pickPack } = require('../../cli');
const { PROMPT_RE, cleanBackupLines } = require('../../js/monitor-parse');

module.exports = async function run() {
  console.log('== 备份失败保护、旧报表升级及真机提示符 ==');
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'nt-regression-'));
  try {
    const opts = { maxTotalBytes: 1024 * 1024 };
    const bk = new BackupStore(path.join(tmp, 'project'), opts);
    const cfg = new ConfigBackupStore(path.join(tmp, 'configs'), opts);
    const content = 'a'.repeat(600 * 1024);
    const prev = bk.save(content, 'auto', 1);
    const base = cfg.save('路由器甲', 'R1', content);
    ok(prev.ok && base.ok, '备份库已建立两个独立的恢复点');
    const rename = fs.renameSync;
    try {
      fs.renameSync = (from, to) => {
        if (String(from).startsWith(tmp + path.sep)) throw new Error('模拟改名失败');
        return rename(from, to);
      };
      ok(!bk.save(content, 'auto', 1).ok, '配额不足触发轮换时报告工程写入失败');
      ok(!cfg.save('路由器乙', 'R2', content).ok, '跨设备轮换时报告配置写入失败');
    } finally { fs.renameSync = rename; }
    eq(bk.list().items?.[0]?.name, prev.name, '改名失败保留旧工程');
    eq(cfg.latest('路由器甲', 'R1'), base.name, '改名失败保留另一台设备的旧配置');
    ok(bk.quota.usedBytes === content.length && cfg.quota.usedBytes === content.length, '两库记账与原副本一致');
    ok(!cfg.save('路由器甲', 'R1', content).ok && cfg.latest('路由器甲', 'R1') === base.name, '无法保留差异对比基线时拒写且不删除');
    ok(cfg.save('路由器乙', 'R2', content).ok && !cfg.latest('路由器甲', 'R1'), '成功落盘后按配额清理');

    const dir = path.join(tmp, 'capacity');
    fs.mkdirSync(dir);
    const old = new CapacityStore(dir);
    const now = Date.now(), yesterday = now - 86400000;
    const row = { n: 'eth1', oper: 'up', speed: 1e9, in: 1e7, out: 1e7 };
    old.record(yesterday, 'k', 'SW', 'h', [row]);
    old.flush();
    const file = path.join(dir, fs.readdirSync(dir).find(f => f.endsWith('.json')));
    const data = JSON.parse(fs.readFileSync(file, 'utf8'));
    data.ifs.eth1.d[dayKey(yesterday)].length = 8;
    fs.writeFileSync(file, JSON.stringify(data));
    const fresh = new CapacityStore(dir);
    fresh.record(now, 'k', 'SW', 'h', [row]);
    const avg = fresh.report({ now }).rows[0];
    ok(avg.inAvgKbps > 0 && avg.inAvgKbps === avg.inMaxKbps && avg.outAvgKbps === avg.outMaxKbps, '八列旧汇总与新数据混合时双向均值正确');
    fresh.flush();
  } finally { rmTmp(tmp); }

  const now = new Date(2026, 5, 17, 12).getTime(), bucketMs = 600000;
  const range = sla.rangeOf('last30', now), daily = {}, samples = [];
  for (let t = range.from; t < now; t += bucketMs) {
    const dk = sla.dayKey(t), up = t < now - 3600000;
    daily[dk] ??= { up: 0, down: 0 };
    daily[dk][up ? 'up' : 'down']++;
    if (t >= now - 7 * 86400000) samples.push([t, +up]);
  }
  const report = sla.buildReport({ ...range, now, bucketMs, targets: [{ key: 'k' }], series: { k: samples }, daily: { k: daily } });
  const r = report.rows[0];
  ok(!r.meetsSla && r.downtimeMs === 3600000 && r.uptimePct < 99.9, '混合日汇总与明细时计入当日一小时中断');
  ok(pickPack('') && !pickPack('VRPP'), '只有未指定合规包时才取默认包');
  ok(PROMPT_RE.test('user@router:~$') && !PROMPT_RE.test('price 10$'), '识别 Linux 普通用户提示符并排除金额');
  eq(cleanBackupLines(['user@router:~$', 'hostname R1'], []).join(''), 'hostname R1', '配置备份剔除终端提示符');
};
