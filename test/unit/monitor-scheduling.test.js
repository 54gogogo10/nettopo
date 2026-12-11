// @ts-check
/* 监控管理器调度与指标采集测试：覆盖首采撞车 5s 重试、间隔、停止、备份调度/互斥、周期循环、连接命令。 */
'use strict';
const fs = require('fs');
const os = require('os');
const path = require('path');
const http = require('http');
const { EventEmitter } = require('events');
const H = require('./_harness');
const { ok, eq, waitFor, rmTmp } = H;
const { MonitorManager } = /** @type {any} */ (require('../../js/monitor.js'));

function fakeTimers() {
  const st = global.setTimeout, ct = global.clearTimeout;
  const list = []; let id = 1;
  // @ts-ignore
  global.setTimeout = (fn, ms) => { const t = { id: id++, fn, ms, cleared: false }; list.push(t); return t; };
  // @ts-ignore
  global.clearTimeout = (t) => { if (t && typeof t === 'object') t.cleared = true; };
  return {
    list,
    last() { return list[list.length - 1]; },
    clear() { for (const t of list) t.cleared = true; list.length = 0; },
    restore() { global.setTimeout = st; global.clearTimeout = ct; }
  };
}

function makeMM() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'nt-mon-sched-'));
  const shell = /** @type {any} */ (new EventEmitter());
  shell.writes = [];
  shell.write = (sid, data) => { shell.writes.push([sid, data]); };
  const mm = new MonitorManager(shell, dir, path.join(dir, 'trust.json'), { deferHousekeeping: true });
  clearInterval(mm._logKeepTimer);
  return { mm, shell, dir };
}

function mkJob(over) {
  return Object.assign({
    key: 'k1', deviceId: 'd1', name: 'D1', host: '10.0.0.1', state: 'monitoring', sid: 'sid1',
    enabled: true, stopping: false, fatal: false, gen: 1, protocol: 'ssh', readOnly: false,
    _cycleActive: false, backupRunning: false, _metricBusy: false, _snmpBusy: false,
    metricTimer: null, backupTimer: null, httpTimer: null, loopTimer: null,
    metrics: { enabled: true, intervalSec: 60, commands: ['free -m'] },
    sysinfo: {}, backup: { enabled: false, mode: 'shared', intervalSec: 3600, commands: [] },
    commands: [], onConnect: [], cmdDelayMs: 0, metricHist: [], httpHist: [], perfHist: [], ifHist: [],
    metricAlert: { disk: null, mem: null }, lineBuf: ''
  }, over || {});
}

module.exports = async function run() {
  console.log('== 监控管理器调度（首采重试 / 备份 / 周期） ==');
  const { mm, shell, dir } = makeMM();

  // 1) 首采调度：initDelay + 2s + 相位错峰
  {
    const f = fakeTimers(); const job = mkJob({ initDelayMs: 3000 }); const old = {}; job.metricTimer = old;
    try { mm._startMetrics(job); ok(!!f.last() && f.last().ms >= 5000 && f.last().ms <= 13000, '首采延迟 = initDelay + 2s + 相位（' + (f.last() && f.last().ms) + 'ms）'); ok(old.cleared === true, '首采重排在清掉旧定时器'); }
    finally { f.restore(); }
  }

  // 2) 空闲采集：执行采集并按配置间隔重排
  {
    const f = fakeTimers(); const job = mkJob(); let n = 0; mm._collectMetrics = async () => { n++; };
    try { await mm._runMetrics(job); eq(n, 1, '空闲时执行指标采集'); eq(f.last() && f.last().ms, 60000, '空闲时按 intervalSec 重排'); }
    finally { f.restore(); }
  }

  // 3) 首轮命令循环占用：跳过采集，5s 后重试（真机首样本不必等 5 分钟）
  {
    const f = fakeTimers(); const job = mkJob({ _cycleActive: true }); let n = 0; mm._collectMetrics = async () => { n++; };
    try { await mm._runMetrics(job); eq(n, 0, '命令循环占用时本轮跳过采集'); eq(f.last() && f.last().ms, 5000, '忙时 5s 重试而非完整间隔'); }
    finally { f.restore(); }
  }

  // 4) _metricBusy / 备份占用 同样短重试
  {
    const f = fakeTimers(); const job = mkJob({ _metricBusy: true }); let n = 0; mm._collectMetrics = async () => { n++; };
    try { await mm._runMetrics(job); eq(n, 0, '采集互斥位占用时跳过'); eq(f.last() && f.last().ms, 5000, '_metricBusy 时 5s 重试'); }
    finally { f.restore(); }
  }

  // 5) 禁用/停止/代际变化：不再重排
  {
    const f = fakeTimers(); const job = mkJob({ metrics: { enabled: false, intervalSec: 60, commands: [] } });
    try { await mm._runMetrics(job); eq(job.metricTimer, null, '指标禁用时不重排'); } finally { f.restore(); }
    const f2 = fakeTimers(); const job2 = mkJob(); let n = 0; mm._collectMetrics = async () => { n++; job2.gen++; };
    try { await mm._runMetrics(job2); eq(n, 1, '采集中代际变化仍完成本次'); eq(job2.metricTimer, null, '代际变化后不再重排'); } finally { f2.restore(); }
  }

  // 6) _collectMetrics：free 输出解析入库、阈值告警、历史可读
  {
    mm._collectMetrics = MonitorManager.prototype._collectMetrics; // 恢复真实实现（前序用例用桩替换过）
    const job = mkJob({ metrics: { enabled: true, intervalSec: 60, commands: ['free -m'], memWarn: 50, memCrit: 90 } });
    mm._rollLogIfNeeded = () => {};
    mm._drainForBackup = async () => {};
    mm._logCmd = () => {};
    mm._logLine = () => {};
    shell.write = (sid, cmd) => {
      if (!job._backupCap) return;
      job._backupCap.lines.push('               total        used        free      shared  buff/cache   available');
      job._backupCap.lines.push('Mem:          15948       8204        1244         412        6500        7244');
      job._backupCap.lines.push('Swap:          2047           0        2047');
    };
    const events = []; mm.on('metric', (e) => events.push(e));
    await mm._collectMetrics(job, job.gen);
    eq(job.metricHist.length, 1, '指标命令执行后入历史');
    eq(job.metricHist[0] && job.metricHist[0].mem, 54.6, 'free output 解析出真实内存百分比');
    eq(job.metricAlert.mem, 'warn', '内存超 warn 阈值标记 warn');
    ok(events.length === 1 && events[0].levels && events[0].levels.mem === 'warn', 'metric 事件携带阈值级别');
    mm.jobs.set(job.key, job);
    const hi = mm.metricHistory(job.key); ok(hi.ok && hi.hist.length === 1 && hi.metrics === true, 'metricHistory 可读取样本与间隔');
  }

  // 7) HTTP 探测：本机 200 → 样本入库并按间隔重排；历史可读
  {
    const srv = http.createServer((req, res) => { res.writeHead(200, { 'Content-Type': 'text/plain' }); res.end('ok'); });
    await new Promise((resolve) => srv.listen(0, '127.0.0.1', () => resolve(undefined)));
    const port = /** @type {any} */ (srv.address()).port;
    const job = mkJob({ key: 'http1', httpProbe: { enabled: true, url: 'http://127.0.0.1:' + port + '/', intervalSec: 60, alertDays: 14 }, httpOk: null, certAlerted: false });
    const f = fakeTimers();
    try {
      mm._logLine = () => {};
      mm._httpProbeOnce(job);
      await waitFor(() => job.httpHist.length === 1, 4000);
      ok(job.httpHist.length === 1, 'HTTP 探测样本入库');
      eq(job.httpHist[0] && job.httpHist[0].status, 200, 'HTTP 探测记录真实状态码');
      eq(job.httpHist[0] && job.httpHist[0].ok, true, 'HTTP 200 判定在线');
      eq(f.last() && f.last().ms, 60000, 'HTTP 探测按 intervalSec 重排');
      mm.jobs.set(job.key, job);
      const hh = mm.httpHistory(job.key); ok(hh.ok && hh.hist.length === 1 && hh.enabled === true, 'httpHistory 可读取探测历史');
    } finally { f.restore(); srv.close(); }
  }

  // 8) 备份调度：启用才排；间隔正确
  {
    const f = fakeTimers(); const job = mkJob({ backup: { enabled: true, mode: 'shared', intervalSec: 3600, commands: [] } });
    try { mm._scheduleBackup(job); eq(f.last() && f.last().ms, 3600000, '备份按 intervalSec 调度'); } finally { f.restore(); }
    const f2 = fakeTimers(); const off = mkJob();
    try { mm._scheduleBackup(off); eq(off.backupTimer, null, '备份禁用时不调度'); } finally { f2.restore(); }
  }

  // 9) 备份执行：own 模式（监控断线也可跑）、异常收尾、共享模式未在线早退
  {
    mm.backupStore = {};
    let scheduled = 0; mm._scheduleBackup = () => { scheduled++; };
    const own = mkJob({ state: 'disconnected', backup: { enabled: true, mode: 'own', intervalSec: 3600, commands: [] } });
    mm._runBackupOwn = async () => { own._bkResult = { saved: true, skipped: false }; };
    const r1 = await mm._runBackup(own, own.gen);
    eq(r1 && r1.saved, true, 'own 模式断线时仍完成备份');
    ok(own.backupRunning === false && own._cycleActive === false, '备份结束释放互斥位');
    eq(scheduled, 1, '备份成功后重新调度');
    const bad = mkJob({ backup: { enabled: true, mode: 'own', intervalSec: 3600, commands: [] } });
    /** @type {any} */ let fin = null; mm._finishBackup = (job, gen, r) => { fin = r; };
    mm._runBackupOwn = async () => { throw new Error('boom'); };
    const r2 = await mm._runBackup(bad, bad.gen);
    ok(fin && fin.ok === false && /boom/.test(fin.error), '备份异常走 _finishBackup 如实报错');
    ok(bad.backupRunning === false && bad._cycleActive === false, '备份异常也释放互斥位');
    const shared = mkJob({ state: 'disconnected', backup: { enabled: true, mode: 'shared', intervalSec: 3600, commands: [] } });
    const r3 = await mm._runBackup(shared, shared.gen);
    ok(r3 && !r3.saved && /未在线/.test(r3.error), '共享模式监控未在线时早退（不误跑）');
  }

  // 10) 周期循环：正常下发命令并按本轮起点重排；占用时 1s 重试
  {
    const f = fakeTimers();
    mm._rollLogIfNeeded = () => {}; mm._logLine = () => {}; mm._logCmd = () => {};
    mm._waitReady = async () => true; mm._checkAlerts = async () => {};
    const job = mkJob({ commands: ['show version'], intervalSec: 60 });
    shell.writes = []; shell.write = (sid, data) => { shell.writes.push([sid, data]); };
    try {
      await mm._runCycle(job, job.gen);
      eq(shell.writes.length, 1, '周期循环下发命令');
      ok(shell.writes[0][1].indexOf('show version') === 0, '命令带换行写出');
      ok(job._cycleActive === false, '周期结束释放互斥位');
      const d = f.last().ms; ok(d >= 59000 && d <= 60000, '按本轮起点重排（' + d + 'ms）');
    } finally { f.restore(); }
    const f2 = fakeTimers(); const busy = mkJob({ _cycleActive: true }); shell.writes = [];
    try { await mm._runCycle(busy, busy.gen); eq(shell.writes.length, 0, '互斥位占用时不抢发命令'); eq(f2.last() && f2.last().ms, 1000, '占用时 1s 重试'); } finally { f2.restore(); }
  }

  // 11) 连接时命令：只执行一次、结束后释放互斥位
  {
    mm._waitReady = async () => true; mm._logCmd = () => {};
    const job = mkJob({ onConnect: ['screen-length 0 temporary'], cmdDelayMs: 0 });
    shell.writes = []; shell.write = (sid, data) => { shell.writes.push([sid, data]); };
    mm._runOnConnect(job, job.gen);
    await waitFor(() => shell.writes.length === 1, 1000);
    ok(shell.writes.length === 1, '连接时命令下发');
    await waitFor(() => job._cycleActive === false, 1000);
    ok(job._cycleActive === false, '连接时命令结束释放互斥位');
  }

  rmTmp(dir);
};