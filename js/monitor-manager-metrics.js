// @ts-check
/* ============================================================
 * NetTopo monitor-manager-metrics.js —— MonitorManager 指标采集：CPU 内存负载 / HTTP 探测 / SNMP 轮询 / 接口表与性能历史
 * 阶段 3 从 monitor.js 的 MonitorManager 类体拆出：以原型方法混入，this 语义不变。
 * 使用方式：require('./monitor-manager-metrics.js')(MonitorManager)
 * ============================================================ */
'use strict';
const { cleanBackupLines, READY_TIMEOUT_MS, sleep, fmtUptimeTicks, parseLinuxDf, parseLinuxFree, parseLinuxLoadavg, metricLevels, httpCheck, phaseOf, START_JITTER_MS, backoffFactor } = require('./monitor-parse.js');
const { OID_SYSUPTIME, OID_IF_DESCR, OID_IF_SPEED, OID_IF_HIGHSPEED, IF_SPEED_SENTINEL, OID_IF_OPER, OID_IF_IN32, OID_IF_OUT32, OID_IF_HCIN, OID_IF_HCOUT, OID_IF_INERR, OID_IF_OUTERR, MEM_MODES, cpuPctOf, memPctOf, OID_ENV_TYPE, OID_ENV_SCALE, OID_ENV_PREC, OID_ENV_VALUE, parseEnvSensors, envLevels, IF_HIST_MAX, rateBps, errRatePps, ifErrOver, snmpGetValue, snmpWalk, snmpTargetOf } = require('./monitor-snmp.js');

/** @param {any} MonitorManager */
module.exports = (MonitorManager) => {
  const P = MonitorManager.prototype;

  /** @this {any} */
  P._startMetrics = function (job) {
    clearTimeout(job.metricTimer);
    job.metricTimer = setTimeout(() => { Promise.resolve(this._runMetrics(job)).catch(() => { /* 指标采集异常不中断监控 */ }); }, Math.max(job.initDelayMs, 1000) + 2000 + phaseOf(job.key, START_JITTER_MS));
  };
  /** @this {any} */
  P._runMetrics = async function (job) {
    if (!job.enabled || job.stopping || !job.metrics || !job.metrics.enabled || job.readOnly) return;
    const gen = job.gen;
    // 会话在线且命令循环/备份空闲时采集；忙则跳过本轮（下个间隔再试），不与备份/命令循环抢会话
    if (job.state === 'monitoring' && job.sid && !job._cycleActive && !job.backupRunning && !job._metricBusy) {
      job._metricBusy = true;
      try { await this._collectMetrics(job, gen); } catch (e) { /* 采集失败静默：下轮再试 */ }
      job._metricBusy = false;
    }
    if (!job.enabled || job.stopping || gen !== job.gen) return;
    clearTimeout(job.metricTimer);
    // 首轮指标采集常与「连接后首轮命令循环」撞车（_cycleActive 占用期间直接跳过）：
    // 若按完整采集间隔（默认 300s）再试，监控中心首个指标样本要等 5 分钟才出现。
    // 忙时改为 5s 短重试，空下来立刻补采；空闲时仍按配置间隔。
    const busy = job.state === 'monitoring' && job.sid && (job._cycleActive || job.backupRunning || job._metricBusy);
    const delayMs = busy ? 5000 : (job.metrics.intervalSec || 300) * 1000;
    job.metricTimer = setTimeout(() => { Promise.resolve(this._runMetrics(job)).catch(() => { /* 指标采集异常不中断监控 */ }); }, delayMs);
  };
  /** 逐条执行指标命令（捕获窗口复用备份通道：与备份/命令循环已互斥，cleanBackupLines 过滤命令回显），
   *  按命令内容匹配解析器（df → 磁盘，free → 内存，loadavg/uptime → 负载），样本入历史并评估阈值。 */
  /** @this {any} */
  P._collectMetrics = async function (job, gen) {
    const m = job.metrics || {};
    const cmds = (m.commands || []).slice();
    if (!cmds.length || !job.sid) return;
    this._rollLogIfNeeded(job);
    const disks = [];
    let mem = null, swap = null, load = null;
    // 占用命令循环互斥位：指标命令与周期命令/备份共享同一会话，交叉写入会互相污染捕获窗口
    job._cycleActive = true;
    try {
      for (const cmd of cmds) {
        if (!job.enabled || job.stopping || gen !== job.gen || !job.sid) return;
        await this._drainForBackup(job, gen, 2000); // 排空上一条命令的输出尾部，防混入指标解析
        this._logCmd(job, cmd + '（指标采集）');
        job._backupCap = { commands: cmds.concat(job.commands || [], job.onConnect || []), lines: [], chars: 0, truncated: false, startedAt: Date.now() };
        const eol = job.protocol === 'telnet' ? '\r\n' : '\n';
        try { this.shell.write(job.sid, cmd + eol); } catch (e) { job._backupCap = null; return; }
        await sleep(1200);      // 命令输出等待（磁盘/内存类命令输出快，固定短窗口）
        await sleep(300);       // 尾部缓冲
        const cap = job._backupCap;
        job._backupCap = null;
        if (!cap) return;
        const text = cleanBackupLines(cap.lines, cap.commands).join('\n');
        if (/\bdf\b/.test(cmd)) { for (const d of parseLinuxDf(text)) disks.push(d); }
        else if (/\bfree\b/.test(cmd)) { const r = parseLinuxFree(text); if (r.mem != null) mem = r.mem; if (r.swap != null) swap = r.swap; }
        else if (/loadavg|uptime/.test(cmd)) { const r = parseLinuxLoadavg(text); if (r.l1 != null) load = r; }
      }
    } finally {
      job._cycleActive = false; // 中途退出（会话断开/停止）也必须释放，避免命令循环/备份永久等待
    }
    if (!job.enabled || job.stopping || gen !== job.gen) return; // 命令序列期间任务拆除：迟到样本丢弃
    if (!disks.length && mem == null && load == null) return;
    const sample = { ts: Date.now(), disks: disks.slice(0, 32), mem, swap, load: load || null };
    job.metricHist.push(sample);
    if (job.metricHist.length > IF_HIST_MAX) job.metricHist.shift();
    const lv = metricLevels(sample, m);
    const prev = job.metricAlert || { disk: null, mem: null };
    const changed = lv.disk !== prev.disk || lv.mem !== prev.mem;
    job.metricAlert = { disk: lv.disk, mem: lv.mem };
    this._logLine(job, '指标采集：' + [
      disks.length ? '磁盘 ' + sample.disks.map(d => d.mount + ' ' + d.pct + '%').join('，') : '',
      mem != null ? '内存 ' + mem + '%' : '',
      load ? '负载 ' + load.l1 + '/' + load.l5 + '/' + load.l15 : ''
    ].filter(Boolean).join('，'));
    this.emit('metric', { key: job.key, deviceId: job.deviceId, name: job.name, host: job.host, ts: sample.ts, sample, levels: { disk: lv.disk, mem: lv.mem } });
    if (changed) {
      const parts = [];
      if (lv.disk !== prev.disk) parts.push('磁盘' + (lv.disk ? '超阈值（' + lv.disk + '）：' + lv.detail : '告警解除'));
      if (lv.mem !== prev.mem) parts.push('内存' + (lv.mem ? '超阈值（' + lv.mem + '）：' + sample.mem + '%' : '告警解除'));
      this._logLine(job, '【指标' + ((lv.disk || lv.mem) ? '告警】' : '解除】') + parts.join('；'));
      this.emit('metric-alert', { key: job.key, deviceId: job.deviceId, name: job.name, host: job.host, ts: sample.ts, alerting: !!(lv.disk || lv.mem), disk: lv.disk, mem: lv.mem, detail: parts.join('；') });
    }
  };

  /** SSH 指标采样历史（监控中心「性能」页按需拉取） */
  /** @this {any} */
  P.metricHistory = function (key) {
    const job = this.jobs.get(String(key || '').trim());
    if (!job) return { ok: false, error: '任务不存在或已停止' };
    return { ok: true, hist: job.metricHist, intervalSec: job.metrics ? job.metrics.intervalSec : 300, metrics: !!(job.metrics && job.metrics.enabled) };
  };

  /* ---------------- HTTP 健康探测 / SSL 证书到期（本机直连目标 URL，独立于 SSH 会话） ---------------- */
  /** @this {any} */
  P._httpProbeOnce = function (job) {
    if (!job.enabled || job.stopping || !job.httpProbe || !job.httpProbe.enabled) return;
    const gen = job.gen;
    const done = () => {
      if (!job.enabled || job.stopping || gen !== job.gen) return;
      clearTimeout(job.httpTimer);
      job.httpTimer = setTimeout(() => this._httpProbeOnce(job), (job.httpProbe.intervalSec || 300) * 1000);
    };
    httpCheck(job.httpProbe, (res) => {
      if (!job.enabled || job.stopping || gen !== job.gen) return;
      const sample = { ts: Date.now(), ok: !!res.ok, status: res.status == null ? null : res.status, latency: res.latencyMs == null ? null : res.latencyMs, certDays: res.certDays == null ? null : res.certDays, error: res.ok ? null : (res.error || '失败') };
      job.httpHist.push(sample);
      if (job.httpHist.length > IF_HIST_MAX) job.httpHist.shift();
      const changed = job.httpOk !== sample.ok;
      job.httpOk = sample.ok;
      this._logLine(job, 'HTTP 探测：' + job.httpProbe.url + ' → ' + (sample.ok
        ? 'HTTP ' + sample.status + '（' + sample.latency + 'ms）' + (sample.certDays != null ? '，证书剩余 ' + sample.certDays + ' 天' : '')
        : '失败：' + (sample.error || '未知')));
      this.emit('http', { key: job.key, deviceId: job.deviceId, name: job.name, host: job.host, url: job.httpProbe.url, ts: sample.ts, ok: sample.ok, status: sample.status, latency: sample.latency, certDays: sample.certDays, error: sample.error });
      // 证书到期阈值（变化沿：首次低于阈值或续期恢复时各产生一次事件）
      const alerted = sample.certDays != null && sample.certDays <= job.httpProbe.alertDays;
      if (alerted !== job.certAlerted) {
        job.certAlerted = alerted;
        this._logLine(job, alerted
          ? '【证书告警】' + job.httpProbe.url + ' 证书剩余 ' + sample.certDays + ' 天（阈值 ' + job.httpProbe.alertDays + ' 天），到期时间 ' + (res.certExpire || '未知')
          : '【证书恢复】' + job.httpProbe.url + ' 证书剩余 ' + sample.certDays + ' 天，已高于告警阈值');
        this.emit('cert-alert', { key: job.key, deviceId: job.deviceId, name: job.name, host: job.host, url: job.httpProbe.url, alerting: alerted, days: sample.certDays, expire: res.certExpire || '', threshold: job.httpProbe.alertDays });
      }
      done();
    });
  };

  /** HTTP 探测 / 证书到期历史（监控中心「性能」页按需拉取） */
  /** @this {any} */
  P.httpHistory = function (key) {
    const job = this.jobs.get(String(key || '').trim());
    if (!job) return { ok: false, error: '任务不存在或已停止' };
    return { ok: true, hist: job.httpHist, intervalSec: job.httpProbe ? job.httpProbe.intervalSec : 300, enabled: !!(job.httpProbe && job.httpProbe.enabled), url: job.httpProbe ? job.httpProbe.url : '', alertDays: job.httpProbe ? job.httpProbe.alertDays : 14 };
  };

  /* ---------------- SNMP 轮询（接口流量 ifTable / 重启检测 sysUpTime / CPU·内存，独立于连接的 UDP 采集） ---------------- */
  /** @this {any} */
  P._startSnmpPoll = function (job) {
    clearTimeout(job.snmpTimer);
    // 首轮带相位错峰：批量启动时各设备的 walk 不同刻开始（见 START_JITTER_MS 注释）
    job.snmpTimer = setTimeout(() => { Promise.resolve(this._pollSnmp(job)).catch(() => { /* SNMP 轮询异常不中断监控 */ }); }, 3000 + phaseOf(job.key, START_JITTER_MS));
  };

  /** @this {any} */
  P._pollSnmp = async function (job) {
    if (!job.enabled || job.stopping || !job.sysinfo) return;
    const wantIf = !!job.sysinfo.ifTable;
    const perf = job.sysinfo.perf || {};
    const wantPerf = !!job.sysinfo.sysUpTime || !!perf.enabled || !!(perf.env && perf.env.enabled);
    job._snmpPollFailed = false; // _collectIfTable 首列 walk 失败时置位（设备不可达的明确信号）
    if (wantIf || wantPerf) {
      if (!job._snmpBusy) {
        job._snmpBusy = true;
        try {
          if (wantIf) await this._collectIfTable(job);
          if (wantPerf) await this._collectPerf(job);
        } catch (e) {
          if (process.env.NETTOPO_SMOKE) console.error('[snmp-poll] 采集异常', job.host, String((e && e.message) || e)); // 真机排障观测点
        }
        job._snmpBusy = false;
      }
    } else {
      return; // 未开启任何 SNMP 轮询项：停止调度
    }
    if (!job.enabled || job.stopping) return;
    clearTimeout(job.snmpTimer);
    // 连续失败指数退避（首次失败 1×，之后 2×→4×→8× 封顶，成功即清零）：设备不可达时
    // 每轮 ifTable 是 7 列 × 3 秒超时的白等；设备恢复后第一轮成功即回到正常间隔
    const baseMs = (job.sysinfo.intervalSec || 60) * 1000;
    if (job._snmpPollFailed) {
      job._snmpFails = Math.min(8, (job._snmpFails || 0) + 1);
      job.snmpTimer = setTimeout(() => { Promise.resolve(this._pollSnmp(job)).catch(() => { /* SNMP 轮询异常不中断监控 */ }); }, baseMs * backoffFactor(job._snmpFails));
    } else {
      job._snmpFails = 0;
      job.snmpTimer = setTimeout(() => { Promise.resolve(this._pollSnmp(job)).catch(() => { /* SNMP 轮询异常不中断监控 */ }); }, baseMs);
    }
  };

  /** @this {any} */
  P._collectIfTable = async function (job) {
    const host = job.host, target = snmpTargetOf(job);
    const port = job.sysinfo.snmpPort || 161;
    // 1. 接口名表（ifDescr walk 拿到全部 ifIndex）
    const descr = await snmpWalk(OID_IF_DESCR, host, target, 3000, port);
    if (!descr.ok || !descr.varbinds.length) {
      job._snmpPollFailed = true; // 轮询失败信号：_pollSnmp 据此做指数退避
      if (process.env.NETTOPO_SMOKE) console.error('[snmp-if] ifDescr walk 失败', host, descr.error || ('0 行 · target=' + (target && target.user ? 'v3:' + target.user : 'v2c')));
      return;
    }
    const ifs = new Map(); // ifIndex -> {i, n, oper, speed, inC, outC}
    for (const vb of descr.varbinds) {
      const idx = vb.oid.slice(OID_IF_DESCR.length + 1);
      if (!/^\d+$/.test(idx)) continue;
      // ifDescr 为设备返回的 OCTET STRING（设备可控）：剔控制字符，防内嵌换行污染事件时间线与 AI 日报
      ifs.set(idx, { i: parseInt(idx, 10), n: String(vb.value == null ? '' : vb.value).replace(/[\u0000-\u001f\u007f]/g, ' ').slice(0, 64) });
    }
    if (!ifs.size) return;
    // 2. 状态 / 速率 / 计数器（各列独立 walk，ifIndex 不在_descr 表的行忽略）
    const merge = async (root, fn) => {
      const w = await snmpWalk(root, host, target, 3000, port);
      if (!w.ok) return;
      for (const vb of w.varbinds) {
        const idx = vb.oid.slice(root.length + 1);
        const o = ifs.get(idx);
        if (o) fn(o, vb.value);
      }
    };
    // decodeValue 对 INTEGER 一律回字符串（真机实测：华为/思科 ifOper 均为 "1"/"2"）：
    // 数值化后再判定，否则恒落 other，接口状态在所有设备上都显示「其他」
    await merge(OID_IF_OPER, (o, v) => { const n = Number(v); o.oper = n === 1 ? 'up' : (n === 2 ? 'down' : 'other'); });
    await merge(OID_IF_HIGHSPEED, (o, v) => { o.high = Number(v) || 0; }); // Mbps，先取以备哨兵换算
    await merge(OID_IF_SPEED, (o, v) => { o.speed = Number(v) || 0; });
    // 标称速率换算：ifSpeed 为 0 或哨兵 4294967295 时改用 ifHighSpeed×1e6。
    // 注意 lo 之类接口可能只报 ifSpeed=10M 而 ifHighSpeed=0，故只在「不可用」时替换，不做无条件覆盖
    for (const o of ifs.values()) {
      // 哨兵判等、不可用判 >=：换算后的 10Gbps 是 1e10，比哨兵还大，不能再用「>= 哨兵」当不可用
      const unusable = !(o.speed > 0) || o.speed >= IF_SPEED_SENTINEL;
      if (unusable) o.speed = o.high > 0 ? o.high * 1e6 : 0; // 两个都取不到：宁可不显示，也不把哨兵当 4.29G
    }
    // 64 位计数器优先（ifHCIn/OutOctets），设备不支持（走完无数据）时回退 32 位
    let inCol = await snmpWalk(OID_IF_HCIN, host, target, 3000, port);
    let inRoot = OID_IF_HCIN;
    if (!inCol.ok || !inCol.varbinds.length) { inCol = await snmpWalk(OID_IF_IN32, host, target, 3000, port); inRoot = OID_IF_IN32; }
    if (inCol.ok) for (const vb of inCol.varbinds) { const o = ifs.get(vb.oid.slice(inRoot.length + 1)); if (o) o.inC = Number(vb.value); }
    let outCol = await snmpWalk(OID_IF_HCOUT, host, target, 3000, port);
    let outRoot = OID_IF_HCOUT;
    if (!outCol.ok || !outCol.varbinds.length) { outCol = await snmpWalk(OID_IF_OUT32, host, target, 3000, port); outRoot = OID_IF_OUT32; }
    if (outCol.ok) for (const vb of outCol.varbinds) { const o = ifs.get(vb.oid.slice(outRoot.length + 1)); if (o) o.outC = Number(vb.value); }
    // 错包计数器（可选，依赖「接口流量」开关）：两列独立 walk，缺列的接口错包速率为 null（不告警）
    if (job.sysinfo.ifErrors) {
      await merge(OID_IF_INERR, (o, v) => { o.eInC = Number(v); });
      await merge(OID_IF_OUTERR, (o, v) => { o.eOutC = Number(v); });
    }
    // 多列 walk 期间任务可能已被拆除：迟到样本不入历史、不写日志、不发事件（句柄/状态一致性）
    if (!job.enabled || job.stopping) return;

    // 3. 组装采样并计算速率（与上次计数器差值）
    const now = Date.now();
    const sample = { ts: now, ifs: [] };
    for (const o of ifs.values()) {
      if (!o.n) continue; // 无接口名的行（如内部索引）不进采样
      const s = { i: o.i, n: o.n, oper: o.oper || 'other', speed: o.speed || 0, in: null, out: null };
      if (job.ifPrev) {
        const p = job.ifPrev.map.get(o.i);
        if (p) {
          const dt = (now - job.ifPrev.ts) / 1000;
          s.in = rateBps(o.inC, p.inC, dt);
          s.out = rateBps(o.outC, p.outC, dt);
          if (job.sysinfo.ifErrors) { s.eIn = errRatePps(o.eInC, p.eInC, dt); s.eOut = errRatePps(o.eOutC, p.eOutC, dt); }
        }
      }
      sample.ifs.push(s);
    }
    sample.ifs.sort((a, b) => a.i - b.i);
    job.ifPrev = {
      ts: now,
      map: new Map([...ifs.values()].filter(o => o.inC != null || o.outC != null || o.eInC != null || o.eOutC != null).map(o => [o.i, { inC: o.inC, outC: o.outC, eInC: o.eInC, eOutC: o.eOutC }]))
    };
    job.ifHist.push(sample);
    if (job.ifHist.length > IF_HIST_MAX) job.ifHist.shift();
    // 4. 接口状态变化事件（up/down 跳变；首次采样只记录基线不报事件）
    const changes = [];
    for (const s of sample.ifs) {
      if (s.oper !== 'up' && s.oper !== 'down') continue;
      const po = job.ifOperPrev[s.i];
      if (po && po !== s.oper) changes.push({ name: s.n, from: po, to: s.oper });
      job.ifOperPrev[s.i] = s.oper;
    }
    this._logLine(job, 'SNMP 接口采集：' + sample.ifs.length + ' 个接口' + (changes.length ? '，状态变化 ' + changes.length + ' 个' : ''));
    this.emit('iftraffic', {
      key: job.key, deviceId: job.deviceId, name: job.name, host: job.host,
      ts: sample.ts, ifs: sample.ifs.slice(0, 512)
    });
    if (changes.length) {
      this.emit('ifstatus', { key: job.key, deviceId: job.deviceId, name: job.name, host: job.host, changes });
    }
    // 5. 错包阈值告警（变化沿）：超阈值接口集合 空↔非空 翻转时告警/解除；集合内容变化但状态未
    //    翻转不重复报（新增劣化接口在恢复后的下一轮告警里可见）。首采样无速率（null）不判。
    if (job.sysinfo.ifErrors) {
      const over = ifErrOver(sample.ifs, job.sysinfo.ifErrRate);
      const alerting = over.length > 0;
      if (alerting !== job.ifErrAlert) {
        job.ifErrAlert = alerting;
        const detail = alerting
          ? '接口错包超阈值（≥' + job.sysinfo.ifErrRate + ' 个/秒）：' + over.map(x => x.n + '（入 ' + x.eIn + ' / 出 ' + x.eOut + ' 个/秒）').join('、')
          : '接口错包告警解除';
        this._logLine(job, '【错包' + (alerting ? '告警】' : '解除】') + detail);
        this.emit('if-error', { key: job.key, deviceId: job.deviceId, name: job.name, host: job.host, ts: sample.ts, alerting, threshold: job.sysinfo.ifErrRate, ifs: over.slice(0, 16), detail });
      }
    }
  };

  /** 接口流量历史（渲染层监控中心按需拉取）：{ok, hist, intervalSec} 或 {ok:false} */
  /** @this {any} */
  P.ifHistory = function (key) {
    const job = this.jobs.get(String(key || '').trim());
    if (!job) return { ok: false, error: '任务不存在或已停止' };
    return { ok: true, hist: job.ifHist, intervalSec: job.sysinfo.intervalSec, ifTable: !!job.sysinfo.ifTable };
  };

  /** CPU/内存/sysUpTime 采样历史（监控中心「性能」页按需拉取） */
  /** @this {any} */
  P.perfHistory = function (key) {
    const job = this.jobs.get(String(key || '').trim());
    if (!job) return { ok: false, error: '任务不存在或已停止' };
    return {
      ok: true, hist: job.perfHist, intervalSec: job.sysinfo.intervalSec,
      perf: !!(job.sysinfo.perf && job.sysinfo.perf.enabled), sysUpTime: !!job.sysinfo.sysUpTime
    };
  };

  /** SNMP 性能采集：sysUpTime（重启检测：数值骤减 5 分钟以上判为重启）+ CPU/内存（可配置 OID）
   *  + 环境传感器（温度/风扇/功率：standard 走 ENTITY-SENSOR-MIB 全表，custom GET 单个温度 OID） */
  /** @this {any} */
  P._collectPerf = async function (job) {
    const host = job.host, target = snmpTargetOf(job), port = job.sysinfo.snmpPort || 161;
    const perf = job.sysinfo.perf || {};
    const now = Date.now();
    const sample = { ts: now, up: null, cpu: null, mem: null, temp: null, fanMin: null, fanCount: 0, watts: null };
    // 纯性能任务（未开接口流量）同样需要「全部查询失败 → 置退避信号」：否则设备关机后
    // 每轮照发多个 3 秒超时的 UDP GET，永远进不了 _pollSnmp 的指数退避（与 ifTable 路径口径一致）
    let pq = 0, pqOk = 0;
    const pGet = async (...a) => { pq++; const r = await snmpGetValue(...a); if (r && r.ok) pqOk++; return r; };
    const pWalk = async (...a) => { pq++; const r = await snmpWalk(...a); if (r && r.ok) pqOk++; return r; };
    // sysUpTime（TimeTicks，1/100 秒）：骤减超过 5 分钟刻度视为设备重启（容忍采样抖动）
    if (job.sysinfo.sysUpTime) {
      const r = await pGet(host, target, OID_SYSUPTIME, 3000, port);
      if (!job.enabled || job.stopping) return; // GET 期间任务拆除：迟到结果丢弃
      if (r.ok && Number.isFinite(Number(r.value))) {
        const up = Number(r.value);
        sample.up = up;
        const prev = job.upPrev;
        if (prev != null && up < prev - 5 * 60 * 100) {
          this._logLine(job, '【重启】sysUpTime 骤降：' + fmtUptimeTicks(prev) + ' → ' + fmtUptimeTicks(up) + '，设备可能已重启');
          this.emit('reboot', { key: job.key, deviceId: job.deviceId, name: job.name, host: job.host, prev, cur: up });
        }
        job.upPrev = up;
      }
    }
    // 换算语义就地兜底推导：perf 可能未经 _validate（如直接构造的 job/旧配置），
    // 缺 mode 时按「有 freeOid 即 usedfree，否则 percent」——与旧版本行为逐字一致
    const cpuMode = perf.cpuMode === 'idle100' ? 'idle100' : 'direct';
    const memMode = MEM_MODES.indexOf(perf.memMode) >= 0 ? perf.memMode : (perf.memFreeOid ? 'usedfree' : 'percent');
    // CPU 利用率（%）：换算语义见 cpuPctOf（direct / idle100）
    if (perf.enabled && perf.cpuOid) {
      const r = await pGet(host, target, perf.cpuOid, 3000, port);
      if (r.ok) sample.cpu = cpuPctOf(cpuMode, r.value);
    }
    // 内存占用：换算语义见 memPctOf（percent / usedfree / totalavail）
    if (perf.enabled && perf.memUsedOid) {
      const ru = await pGet(host, target, perf.memUsedOid, 3000, port);
      if (ru.ok) {
        if (memMode === 'percent') {
          sample.mem = memPctOf('percent', ru.value);
        } else if (perf.memFreeOid) {
          const rf = await pGet(host, target, perf.memFreeOid, 3000, port);
          sample.mem = memPctOf(memMode, ru.value, rf.ok ? rf.value : NaN);
        }
      }
    }
    // 环境传感器（温度/风扇/功率）：阈值告警用最高温度与最低风扇转速；功率取瓦数传感器的合计（仅展示）
    let envSensors = null;
    if (perf.env && perf.env.enabled) {
      if (perf.env.mode === 'custom' && perf.env.tempOid) {
        const r = await pGet(host, target, perf.env.tempOid, 3000, port);
        if (r.ok) {
          const v = Number(r.value);
          if (Number.isFinite(v)) {
            sample.temp = Math.round(v * 10) / 10;
            envSensors = { temps: [{ i: 0, v: sample.temp }], fans: [], watts: [] };
          }
        }
      } else {
        const tw = await pWalk(OID_ENV_TYPE, host, target, 3000, port);
        const sw = await pWalk(OID_ENV_SCALE, host, target, 3000, port);
        const pw = await pWalk(OID_ENV_PREC, host, target, 3000, port);
        const vw = await pWalk(OID_ENV_VALUE, host, target, 3000, port);
        if (vw.ok && vw.varbinds.length) {
          envSensors = parseEnvSensors(tw, sw, pw, vw);
          if (envSensors.temps.length) sample.temp = Math.max.apply(null, envSensors.temps.map(s => s.v));
          if (envSensors.fans.length) { sample.fanMin = Math.min.apply(null, envSensors.fans.map(s => s.v)); sample.fanCount = envSensors.fans.length; }
          if (envSensors.watts.length) sample.watts = envSensors.watts.reduce((a, s) => a + s.v, 0);
        }
      }
    }
    if (pq && !pqOk) job._snmpPollFailed = true; // 本轮一个 SNMP 响应都没有：设备不可达，置退避信号
    if (sample.up == null && sample.cpu == null && sample.mem == null && sample.temp == null && sample.fanMin == null && sample.watts == null) return;
    if (!job.enabled || job.stopping) return; // CPU/内存 GET 期间任务拆除：迟到样本丢弃
    job.perfHist.push(sample);
    if (job.perfHist.length > IF_HIST_MAX) job.perfHist.shift();
    // 环境阈值告警（变化沿，与磁盘/内存指标告警同通道）：温度 warn/crit + 风扇低于下限
    const envLv = envLevels(envSensors, perf.env);
    const prevEnv = job.envAlert || { temp: null, fan: null };
    const envChanged = envLv.temp !== prevEnv.temp || envLv.fan !== prevEnv.fan;
    job.envAlert = { temp: envLv.temp, fan: envLv.fan };
    this._logLine(job, 'SNMP 性能采集：' + [
      sample.cpu != null ? 'CPU ' + sample.cpu + '%' : '',
      sample.mem != null ? '内存 ' + sample.mem + '%' : '',
      sample.temp != null ? '温度 ' + sample.temp + '℃' : '',
      sample.fanMin != null ? '风扇 ' + sample.fanMin + ' RPM×' + sample.fanCount : '',
      sample.watts != null ? '功率 ' + sample.watts + 'W' : '',
      sample.up != null ? '运行 ' + fmtUptimeTicks(sample.up) : ''
    ].filter(Boolean).join('，'));
    this.emit('perf', { key: job.key, deviceId: job.deviceId, name: job.name, host: job.host, ts: sample.ts, cpu: sample.cpu, mem: sample.mem, up: sample.up, temp: sample.temp, fanMin: sample.fanMin, fanCount: sample.fanCount, watts: sample.watts });
    if (envChanged) {
      const parts = [];
      if (envLv.temp !== prevEnv.temp) parts.push('温度' + (envLv.temp ? '超阈值（' + envLv.temp + '）：' + envLv.tempV + '℃' : '告警解除'));
      if (envLv.fan !== prevEnv.fan) parts.push('风扇' + (envLv.fan ? '低于下限（' + perf.env.fanMinRpm + ' RPM）：' + envLv.fanMinV + ' RPM' : '告警解除'));
      const detail = parts.join('；');
      this._logLine(job, '【环境' + ((envLv.temp || envLv.fan) ? '告警】' : '解除】') + detail);
      this.emit('metric-alert', { key: job.key, deviceId: job.deviceId, name: job.name, host: job.host, ts: sample.ts, alerting: !!(envLv.temp || envLv.fan), temp: envLv.temp, fan: envLv.fan, detail });
    }
  };

  /** 等待会话就绪（收到设备命令提示符行）。设备登录/初始化未完成时下发的命令会被吞；
   *  超时（READY_TIMEOUT_MS）后照常执行，不让监控/备份被长时间阻塞。
   *  另探测 lineBuf 残段：设备提示符常不带换行结尾（如首包 "…\r\n> " 截止于提示符），
   *  若只等完整行会白等满超时。 */

};
