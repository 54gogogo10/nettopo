// @ts-check
/* ============================================================
 * NetTopo monitor-manager-cycle.js —— MonitorManager 会话循环：就绪等待 / 周期命令 / 输出与状态路由 / 指纹变化 / 在线探测与告警
 * 阶段 3 从 monitor.js 的 MonitorManager 类体拆出：以原型方法混入，this 语义不变。
 * 使用方式：require('./monitor-manager-cycle.js')(MonitorManager)
 * ============================================================ */
'use strict';
const net = require('net');
const { spawn } = require('child_process');
const { RegexLab } = require('./regex-lab.js');
const { maskSecrets: maskSecretLine, maskExactSecrets, stripAnsiOsc } = require('./config-deploy.js');
const { fpKeyOf, cleanBackupLines, PROMPT_RE, READY_TIMEOUT_MS, RE_ANSI_CSI, RE_ANSI_CHARSET, RE_CRLF, RE_CR, RE_CTRL, RE_MORE, fmtTimestamp, sleep, MAX_LINEBUF_CHARS, MAX_ALERT_TEXT_CHARS, MAX_ALERT_PENDING_CHARS, MAX_BACKUP_CAPTURE_CHARS } = require('./monitor-parse.js');

/** @param {any} MonitorManager */
module.exports = (MonitorManager) => {
  const P = MonitorManager.prototype;

  /** @this {any} */
  P._waitReady = async function (job, gen, timeoutMs) {
    if (job._ready) return true;
    const t0 = Date.now();
    while (job.enabled && !job.stopping && gen === job.gen && !job._ready && (Date.now() - t0) < timeoutMs) {
      if (job.lineBuf && PROMPT_RE.test(job.lineBuf.trim())) { job._ready = true; break; }
      await sleep(200);
    }
    return !!job._ready;
  };

  /** 备份开捕获窗口前排空上一条命令的输出：等输出静默（行缓冲 ≥400ms 无新增）且残段为提示符形态
   *  （提示符重现 = 上一条命令输出完毕），再把残段刷进监控日志并重置组包缓冲。
   *  命令循环只保证命令「已写完」即释放互斥位，慢设备的输出尾部可能仍在流动——不排空则
   *  上一轮监控输出的行/迟到的命令回显会混进备份文件（SSH 与 Telnet 共用此路径）。
   *  超时（2s）后照常执行不阻塞备份；届时迟到的命令回显由捕获过滤名单兜底剔除。 */
  /** @this {any} */
  P._drainForBackup = async function (job, gen, timeoutMs) {
    const t0 = Date.now();
    let lastLen = -1, quietMs = 0;
    while (job.enabled && !job.stopping && gen === job.gen && (Date.now() - t0) < timeoutMs) {
      const len = job.lineBuf ? job.lineBuf.length : 0;
      quietMs = (len === lastLen) ? quietMs + 100 : 0;
      lastLen = len;
      if (quietMs >= 400 && PROMPT_RE.test(String(job.lineBuf || '').trim())) break;
      await sleep(100);
    }
    const rest = String(job.lineBuf || '').replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g, '');
    if (rest.trim()) this._logLine(job, rest); // 残段（通常是提示符）如实入监控日志，不凭空丢字
    job.lineBuf = '';
  };

  /** @this {any} */
  P._runCycle = async function (job, gen) {
    if (!job.enabled || job.state !== 'monitoring' || gen !== job.gen || job.readOnly) return;
    // 配置备份捕获期间暂停命令循环（避免输出互相污染），1 秒后再试
    if (job._cycleActive) {
      clearTimeout(job.loopTimer);
      job.loopTimer = setTimeout(() => { Promise.resolve(this._runCycle(job, gen)).catch(() => { /* 周期循环异常不中断监控 */ }); }, 1000);
      return;
    }
    const cycleStart = Date.now();
    this._rollLogIfNeeded(job);
    this._logLine(job, '----- 命令轮次 ' + fmtTimestamp() + ' -----');
    // 每轮一个独立的告警评估窗口：本轮输出整体判定，跨轮才允许状态翻转。
    // 此前窗口按「每次检查后清空」消费，同一轮的提示符尾行分片会带着空文本再检一次，
    // 把刚成立的告警立刻判成「解除」（华为 S6700 实测：告警/解除每轮各一次，通知反复横跳）。
    job._alertPending = [];
    job._alertPendingChars = 0;
    job._cycleActive = true;
    try {
      await this._waitReady(job, gen, READY_TIMEOUT_MS); // 会话就绪后再下发首条命令（防被设备初始化期吞掉）
      const eol = job.protocol === 'telnet' ? '\r\n' : '\n';
      for (const cmd of job.commands) {
        if (!job.enabled || job.state !== 'monitoring' || gen !== job.gen) break;
        this._logCmd(job, cmd);
        try { this.shell.write(job.sid, cmd + eol); } catch (e) { /* ignore */ }
        if (job.cmdDelayMs > 0) await sleep(job.cmdDelayMs);
      }
    } finally {
      job._cycleActive = false; // 中途退出（会话断开/停止）也必须释放互斥位，避免永久卡死
    }
    if (!job.enabled || gen !== job.gen) return;
    this._checkAlerts(job).catch(() => { /* 告警检查失败不中断监控 */ });
    // 下一轮按「本轮开始时刻 + 间隔」调度：等命令全部执行完才计时会让实际周期持续
    // 正漂移（周期 = intervalSec + 每轮执行耗时），多命令大延迟任务采集间隔明显变长
    const nextDelay = Math.max(1000, job.intervalSec * 1000 - (Date.now() - cycleStart));
    job.loopTimer = setTimeout(() => { Promise.resolve(this._runCycle(job, job.gen)).catch(() => { /* 周期循环异常不中断监控 */ }); }, nextDelay);
  };

  /* ---------------- 连接时执行命令（每次连接成功仅执行一次，可多条依次执行） ---------------- */
  /** @this {any} */
  P._runOnConnect = function (job, gen) {
    if (!job.enabled || job.stopping || gen !== job.gen || job.state !== 'monitoring' || !job.sid) return;
    const eol = job.protocol === 'telnet' ? '\r\n' : '\n';
    // 占用命令互斥位：连接时命令常用于 screen-length 0 disable 等初始化，与周期循环/指标采集/
    // 备份交叉下发会让首轮命令混入分页符或落错视图（对照 _runCycle/_runMetrics/_runBackup 均互斥）
    job._cycleActive = true;
    (async () => {
      try {
        await this._waitReady(job, gen, READY_TIMEOUT_MS); // 连接时命令同样等会话就绪
        for (const cmd of job.onConnect) {
          if (!job.enabled || job.stopping || gen !== job.gen || !job.sid) return;
          this._logCmd(job, cmd + '（连接时执行）');
          try { this.shell.write(job.sid, cmd + eol); } catch (e) { /* ignore */ }
          if (job.cmdDelayMs > 0) await sleep(job.cmdDelayMs);
        }
      } finally {
        job._cycleActive = false;
      }
    })().catch(() => { /* 连接时命令异常不中断监控（finally 已保证互斥位释放） */ });
  };

  /* ---------------- 底层事件路由 ---------------- */
  /** @this {any} */
  P._onOutput = function (sid, data) {
    const key = this._bySid.get(sid);
    const job = key && this.jobs.get(key);
    // 不能因 logStream 降级为 null 就整体退出：就绪判定/告警匹配/备份捕获都在本函数里，
    // 日志 I/O 失败只该丢日志（_logLine 内部自愈重开），仅读取任务的输出处理不能跟着停摆
    if (!job) return;
    let text = stripAnsiOsc(String(data || '')).replace(RE_ANSI_CSI, '').replace(RE_ANSI_CHARSET, '');
    // 去掉独立的回车（CRLF / CR 均归一为换行）
    text = text.replace(RE_CRLF, '\n').replace(RE_CR, '\n');
    job.lineBuf += text;
    // 设备长时间不输出换行时强制断行，防行缓冲无界增长（主进程内存）
    if (job.lineBuf.length > MAX_LINEBUF_CHARS) {
      const cut = job.lineBuf.slice(0, MAX_LINEBUF_CHARS).replace(RE_CTRL, '');
      if (cut) this._logLine(job, cut);
      job.lineBuf = job.lineBuf.slice(MAX_LINEBUF_CHARS);
    }
    const parts = job.lineBuf.split('\n');
    job.lineBuf = parts.pop(); // 保留半行
    // 分页提示自动翻页（华为/H3C「  ---- More ----」/思科「--More--」）：未关分页的设备上，
    // 会话内备份与周期命令输出会被截断在第一屏（真机实测：云路由 running-config 首屏即断）。
    // 提示行不带换行、落在半行缓冲里——尾部恰为 More 标记时补一个空格继续（与 runOneShot/runDeploy
    // 同口径）。节流窗口内的标记不能丢：真机整屏输出可短至 ~50ms，节流直接跳过会让设备静默等键而死锁
    // （备份窗口随后关闭、内容拦腰截断）——安排一次性重试，窗口过后标记仍在则补发。
    const sendMoreSpace = () => {
      job._lastMoreAt = Date.now();
      try { this.shell.write(job.sid, ' '); } catch (e) { /* 会话已断 */ }
    };
    if (RE_MORE.test(job.lineBuf.trim())) {
      if (Date.now() - (job._lastMoreAt || 0) > 150) sendMoreSpace();
      else if (!job._moreRetry) {
        job._moreRetry = setTimeout(() => {
          job._moreRetry = null;
          if (job.enabled && !job.stopping && job.sid && RE_MORE.test(String(job.lineBuf || '').trim())) sendMoreSpace();
        }, 160);
      }
    }
    const captured = [];
    for (const ln of parts) {
      let t = ln.replace(RE_CTRL, '');
      if (t) {
        // 凭据打码先行：日志、告警缓冲、备份捕获共用该行文本，恶意设备回显密码不得落到任何一处
        t = this._maskSecrets(job, t);
        this._logLine(job, t, true);
        if (!job._ready && PROMPT_RE.test(t.trim())) job._ready = true; // 会话就绪：收到命令提示符行（banner 期拼接的底层报文不触发）
        // 告警缓冲：周期循环、连接时执行命令、仅读取模式的设备主动输出，全部纳入关键字告警匹配。
        // 字节上限 + 丢最旧：行数上限挡不住「行数少但单行极长」的组合，join 前内存必须有界
        if (job.alerts.length && job._alertPending) {
          job._alertPending.push(t);
          job._alertPendingChars += t.length + 1;
          while ((job._alertPending.length > 20000 || job._alertPendingChars > MAX_ALERT_PENDING_CHARS) && job._alertPending.length > 1) {
            job._alertPendingChars -= job._alertPending[0].length + 1;
            job._alertPending.shift();
          }
          // 仅读取模式没有「轮次」可供重置窗口：改用滚动窗口（最近 500 行），命中滚出后告警才会解除。
          // 周期轮询模式按轮重置窗口（见 _runCycle），不需要这里滚动。
          if (job.readOnly && job._alertPending.length > 500) {
            const removed = job._alertPending.splice(0, job._alertPending.length - 500);
            job._alertPendingChars = Math.max(0, job._alertPendingChars - removed.reduce((n, l) => n + l.length + 1, 0));
          }
        }
        // 备份捕获窗口内的行先入暂存（下面统一过滤命令回显）；字节封顶防撑爆内存。
        // 备份正文只做关键字打码：口令精确串替换会把配置里与口令同名的普通单词（如 admin）
        // 一并换成 ******，破坏入库的基线配置（diff/回滚都基于它）
        if (job._backupCap) captured.push(maskSecretLine(t).text);
      }
    }
    // 输出到达后去抖检查告警（避免高频输出逐行触发正则）。
    // **对所有带告警关键字的任务生效，不只"仅读取"模式**：周期循环的检查点在「命令下发结束」
    // 那一刻，而真机（华为 S6700 实测）输出要 1s 左右才回来——于是首轮永远检不到命中，
    // 命中要等下一个周期，intervalSec 设大（如备份类 3600s）时告警延迟可达一小时。
    if (job.alerts.length && job._alertPending && job._alertPending.length && !job._alertTimer && !job._alertChecking) {
      job._alertTimer = setTimeout(() => {
        job._alertTimer = null;
        if (job.enabled && !job.stopping) this._checkAlerts(job).catch(() => { /* 告警检查失败不中断监控 */ });
      }, 500);
    }
    // 备份捕获：过滤命令回显（多条命令集合，含「提示符+命令」整行）与提示符行
    if (job._backupCap && captured.length) {
      const cap = job._backupCap;
      for (const t of cleanBackupLines(captured, cap.commands)) {
        if (cap.chars + t.length + 1 > MAX_BACKUP_CAPTURE_CHARS) { cap.truncated = true; break; }
        cap.lines.push(t);
        cap.chars += t.length + 1;
      }
    }
  };

  /** @this {any} */
  P._onStatus = function (sid, info) {
    const key = this._bySid.get(sid);
    const job = key && this.jobs.get(key);
    if (!job || !info) return;
    const state = info.state;
    if (state === 'connected') {
      // 握手真正成功：重连退避计数清零（失败路径走 _onEnd → _scheduleReconnect，退避才有意义）
      job.connFails = 0;
      this._bootstrap(job);
    } else if (state === 'fingerprint') {
      this._handleFingerprint(job, info);
    } else if (state === 'error') {
      job.statusText = info.text || job.statusText;
    } else if (state === 'info' && info.text) {
      this._logLine(job, info.text);
    }
  };

  /** @this {any} */
  P._handleFingerprint = function (job, info) {
    // 事件携带的 host 优先：经跳板连接时目标与跳板各自独立确认，按归属主机放行/记录
    const host = String((info && info.host) || job.host);
    const fp = String(info.fp || '');
    const key = fpKeyOf(host, info && info.port); // 键含端口：同 IP 不同端口是不同设备
    const known = this.trusted.get(key);
    if (known) {
      if (known === fp) {
        this._logLine(job, '主机指纹一致，通过验证。');
      } else {
        job.statusText = '主机指纹变化，可能遭到中间人攻击，已拒绝连接';
        job.fatal = true;
        this._logLine(job, '警告：主机指纹变化（' + fp + '），可能为中间人攻击，已拒绝连接。');
        this._emit(job, 'error', job.statusText);
        this._teardown(job, false);
        return;
      }
    } else {
      this._logLine(job, '首次连接，已自动信任主机指纹 SHA256: ' + fp);
      this.trusted.set(key, fp);
      this._saveTrust();
      // 首连自动信任属安全敏感事件：通知主进程弹出系统通知（后续指纹变化仍会拒连）
      this.emit('trust', { key: job.key, deviceId: job.deviceId, name: job.name, host, fp });
    }
    // 第 4 参 port：只裁决该 host:port 的排队握手（与上面信任库键同粒度），不再全端口放行 monitor 归属的确认
    try { this.shell.trustFingerprint(host, true, 'monitor', (info && info.port) || job.port); } catch (e) { /* ignore */ }
  };

  /** @this {any} */
  P._onEnd = function (sid, reason) {
    const key = this._bySid.get(sid);
    if (!key) return; // 已拆除/重启的旧会话，忽略
    this._bySid.delete(sid);
    const job = this.jobs.get(key);
    if (!job) return;
    job.sid = null;
    if (job.stopping || !job.enabled) {
      if (!job.stopping) this._emit(job, 'stopped', reason || '已停止');
      return;
    }
    this._closeLog(job);
    job._backupCap = null;
    job._cycleActive = false;
    const gen = job.gen;
    job.statusText = '连接断开：' + (reason || '连接已关闭') + '，准备重连';
    // 断开重连复用 _scheduleReconnect 的指数退避（1×→8× 封顶）：与连接失败重连同口径——设备
    // 反复闪断时固定间隔重试等于对设备持续握手轰炸。正常断开前连接曾成功、connFails 已在
    // _startConnect 连接成功时清零，退避从 1× 起步；连续断开逐级退避，重连成功即清零。
    // 指纹变化等致命错误（fatal）在 _handleFingerprint 里走 _teardown（置 stopping 并清定时器），此处无需重复判断
    this._scheduleReconnect(job, gen);
  };

  /* ---------------- 在线状态探测（TCP / ICMP） ---------------- */
  /** @this {any} */
  P._scheduleProbe = function (job) {
    clearTimeout(job.probeTimer);
    job.probeTimer = setTimeout(() => this._probeOnce(job), job.probe.intervalSec * 1000);
  };
  /** @this {any} */
  P._probeOnce = function (job) {
    if (!job.enabled || job.stopping || job.state !== 'monitoring' || job._probeBusy) return;
    job._probeBusy = true;
    const t0 = Date.now();
    const done = (ok) => {
      job._probeBusy = false;
      if (!job.enabled || job.stopping || job.state !== 'monitoring') return;
      const latency = Date.now() - t0;
      const changed = job.probeOk !== ok;
      job.probeOk = ok;
      job.probeLatency = latency;
      if (!ok) { if (!job.probeFailSince) job.probeFailSince = Date.now(); job.statusText = job.statusText.split('（')[0] + '（探测离线，自 ' + fmtTimestamp(new Date(job.probeFailSince)) + '）'; }
      else { job.probeFailSince = null; if (job.statusText.indexOf('探测离线') >= 0) job.statusText = (job.readOnly ? '仅读取中：' : (job.commands.length ? '监控中：' : '仅探测中：')) + job.host + ':' + job.port + '（' + job.protocol.toUpperCase() + '）'; }
      if (changed) {
        this._logLine(job, ok ? '探测恢复：' + job.host + ':' + job.port + '（' + latency + 'ms）' : '警告：探测失败，' + job.host + ':' + job.port + ' 可能离线');
        this._emit(job);
      }
      // 每次探测都上报（不只变化沿）：UptimeStore 在线率按周期采样分桶，只在变化沿发事件时
      // 稳定在线设备整周只落 1 桶、闪断一次的设备算出 50% 在线率；通知/时间线仍由
      // electron-main 的 lastProbeOk 边沿检测去重，渲染层状态更新幂等
      this.emit('probe', { key: job.key, deviceId: job.deviceId, name: job.name, host: job.host, ok, latencyMs: latency, failSince: job.probeFailSince });
      if (job.enabled && !job.stopping && job.state === 'monitoring') this._scheduleProbe(job);
    };
    if (job.probe.type === 'icmp') {
      const args = process.platform === 'win32' ? ['-n', '1', '-w', '2000', job.host] : ['-c', '1', '-W', '2', job.host];
      let child = null;
      try { child = spawn('ping', args, { windowsHide: true, stdio: ['ignore', 'pipe', 'ignore'] }); }
      catch (e) { done(false); return; }
      let out = '';
      let finished = false;
      const fin = (ok) => { if (!finished) { finished = true; try { child.kill(); } catch (e) {} done(ok); } };
      // Windows 会把路由器的「无法访问目标主机」回包算成收到回复并以 0 退出，只看退出码会误判在线；
      // 与 diag.pingEvidenceAlive 同口径：明确失败文本优先，成功看 TTL/time/rtt 证据。
      const FAIL_RE = /(?:unreachable|无法访问目标主机|目标主机不可达|Request\s+timed\s+out|请求超时|100%\s*(?:packet\s+)?loss|100%\s*丢失)/i;
      const OK_RE = /(?:TTL=|ttl=|time[=<]|rtt)/i;
      const t2 = setTimeout(() => fin(false), 4000);
      child.stdout.on('data', (d) => { out += d.toString(); if (OK_RE.test(out) && !FAIL_RE.test(out)) fin(true); });
      child.on('error', () => fin(false));
      child.on('close', (code) => { clearTimeout(t2); fin(code === 0 && !FAIL_RE.test(out)); });
      child.stdout.on('end', () => clearTimeout(t2));
      return;
    }
    // TCP 连接探测：默认探测管理端口（可被 probe.port 覆盖，如探测业务服务口）
    const sock = net.connect({ host: job.host, port: job.probe.port || job.port, timeout: 3000 });
    const fin = (ok) => { try { sock.destroy(); } catch (e) {} done(ok); };
    sock.once('connect', () => fin(true));
    sock.once('error', () => fin(false));
    sock.once('timeout', () => fin(false));
  };

  /* ---------------- 输出关键字告警（周期循环 / 连接时命令 / 仅读取输出均参与） ---------------- */
  /** 告警匹配经 RegexLab 工作线程执行：用户可配置正则 + 不可信设备输出，灾难性回溯在线程内
   *  超时处决并拉黑该模式，主进程事件循环永不阻塞。异步执行 + _alertChecking 防重入。 */
  /** @this {any} */
  P._checkAlerts = async function (job) {
    if (!job.alerts.length || !Array.isArray(job._alertPending) || job._alertChecking) return;
    // 空窗口不评估：轮次开始/结束时的空调用若继续走判定，会把上一轮已成立的告警误判为「解除」
    if (!job._alertPending.length) return;
    job._alertChecking = true;
    try {
      // 不消费窗口：同一轮内的多次去抖检查都基于整轮已收到的文本判定，
      // 后续分片（提示符/空行）不会单独构成一次「不再命中」的评估。
      const lines = job._alertPending;
      // 字节预算内从尾部保留（新输出更值得关注）：join 结果 ≤ MAX_ALERT_TEXT_CHARS，先算后拼。
      // start 从 0 起步：预算内保留全部；仅当超出预算时才推进起点（丢最旧）——
      // 此前 start 初始为 lines.length，预算未超时会 slice 出空数组导致关键字告警永不触发（实测发现）
      let total = 0, start = 0;
      for (let i = lines.length - 1; i >= 0; i--) {
        total += lines[i].length + 1;
        if (total > MAX_ALERT_TEXT_CHARS) { start = i + 1; break; }
      }
      const kept = lines.slice(start);
      const text = kept.join('\n');
      // 本轮命中的全部关键字（按配置顺序）；告警解除需所有关键字同时不再命中
      const hit = [];
      let firstLineByPattern = [];
      const runGen = job.gen;
      if (text) {
        const items = job.alerts.map(a => ({ pattern: a.pattern, flags: 'i', op: 'test', text, lines: kept }));
        const results = await this.regexLab.run(items);
        // await 期间任务可能被停止/重启/删除（RegexLab 单次预算可达 5 秒）：
        // 迟到的结果不得再改 job.alerting，否则「已停止」的设备还会弹一条告警。
        if (!job.enabled || job.stopping || runGen !== job.gen) return;
        // 正则线程不可用/被拉黑时结果不可信：保持上一轮状态，绝不据此判定「告警解除」
        const unavailable = results.some(r => !r || r.blocked || (r.ok === false && r.error));
        if (unavailable) {
          if (!job._blockedAlertWarned && results.some(r => r && r.blocked)) {
            job._blockedAlertWarned = true;
            this._logLine(job, '警告：告警关键字执行超时已禁用（疑似灾难性回溯），请修改为无嵌套量词的线性模式');
          }
          this._logLine(job, '告警关键字本轮无法评估（正则执行线程异常/超时），保持上一轮告警状态');
          return;
        }
        results.forEach((r, i) => {
          if (!r) return;
          if (r.blocked && !job._blockedAlertWarned) {
            job._blockedAlertWarned = true;
            this._logLine(job, '警告：告警关键字「' + job.alerts[i].pattern + '」执行超时已禁用（疑似灾难性回溯），请修改为无嵌套量词的线性模式');
          }
          if (r.ok && r.hit) { hit.push(job.alerts[i]); firstLineByPattern[i] = r.line || ''; }
        });
      }
      const nowAlerting = hit.length > 0;
      const patternJoined = hit.map(h => h.pattern).join('、');
      // 状态翻转，或命中集合变化（多告警增/减）时更新状态与事件
      const changed = nowAlerting !== job.alerting || (nowAlerting && (!job.alertInfo || job.alertInfo.pattern !== patternJoined));
      if (changed) {
        // 匹配到的具体行内容（首个命中关键字的首个命中行，供事件时间线 / 系统通知展示）
        let matchedText = '';
        if (nowAlerting) {
          for (const h of hit) {
            const i = job.alerts.indexOf(h);
            if (firstLineByPattern[i]) { matchedText = firstLineByPattern[i]; break; }
          }
        }
        job.alerting = nowAlerting;
        job.alertInfo = nowAlerting ? { pattern: patternJoined, note: hit.map(h => h.note).join('、'), at: Date.now(), matchedText, patterns: hit.map(h => h.pattern) } : null;
        this._logLine(job, nowAlerting ? '【告警】输出匹配关键字「' + patternJoined + '」' + (matchedText ? '：' + matchedText : '') : '【告警解除】输出不再匹配任何告警关键字');
        this.emit('alert', { key: job.key, deviceId: job.deviceId, name: job.name, host: job.host, matched: nowAlerting, pattern: nowAlerting ? patternJoined : null, note: nowAlerting ? job.alertInfo.note : null, matchedText: nowAlerting ? matchedText : null, patterns: nowAlerting ? job.alertInfo.patterns : null });
        this._emit(job);
      }
    } finally {
      job._alertChecking = false;
    }
  };

  /* ---------------- 配置自动备份 ---------------- */

};
