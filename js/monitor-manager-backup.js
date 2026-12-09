// @ts-check
/* ============================================================
 * NetTopo monitor-manager-backup.js —— MonitorManager 配置备份：调度 / 共享与独占抓取 / 落库 / 合规检查 / 收尾
 * 阶段 3 从 monitor.js 的 MonitorManager 类体拆出：以原型方法混入，this 语义不变。
 * 使用方式：require('./monitor-manager-backup.js')(MonitorManager)
 * ============================================================ */
'use strict';
const { RegexLab } = require('./regex-lab.js');
const { ConfigBackupStore, sameAfterIgnore } = require('./config-backup.js');
const { maskSecrets: maskSecretLine, maskExactSecrets, stripAnsiOsc } = require('./config-deploy.js');
const { EventEmitter } = require('events');
const { fpKeyOf, cleanBackupLines, PROMPT_RE, READY_TIMEOUT_MS, RE_MORE, sleep, MAX_LINEBUF_CHARS, MAX_BACKUP_CAPTURE_CHARS } = require('./monitor-parse.js');

/** @param {any} MonitorManager */
module.exports = (MonitorManager) => {
  const P = MonitorManager.prototype;

  /** @this {any} */
  P._scheduleBackup = function (job) {
    if (!job.backup.enabled) return;
    clearTimeout(job.backupTimer);
    job.backupTimer = setTimeout(() => this._runBackup(job, job.gen), job.backup.intervalSec * 1000);
  };
  /** @this {any} */
  P._runBackup = async function (job, gen) {
    if (!job.enabled || !job.backup.enabled || gen !== job.gen || !this.backupStore) {
      job._bkResult = { saved: false, skipped: false, error: '任务未在运行' };
      return job._bkResult;
    }
    if (job.stopping || job.fatal) {
      job._bkResult = { saved: false, skipped: false, error: '任务已停止' };
      return job._bkResult;
    }
    // 复用监控会话必须在线；独立连接模式可自建会话（监控断线重连时也能立即备份）
    if (job.backup.mode !== 'own' && job.state !== 'monitoring') {
      job._bkResult = { saved: false, skipped: false, error: '监控会话未在线（当前：' + (job.statusText || job.state) + '）' };
      return job._bkResult;
    }
    if (job.backupRunning || job._cycleActive) {
      // 与命令循环撞车：等待其结束再执行（至多 40 秒），不让本轮被甩掉
      const t0 = Date.now();
      while ((job.backupRunning || job._cycleActive) && !job.stopping && !job.fatal) {
        if (Date.now() - t0 > 40000) {
          job._bkResult = { saved: false, skipped: false, error: '备份/命令循环持续进行中，已放弃本轮' };
          return job._bkResult;
        }
        await sleep(200);
      }
      if (job.stopping || job.fatal || gen !== job.gen) {
        job._bkResult = { saved: false, skipped: false, error: '任务已停止' };
        return job._bkResult;
      }
    }
    job._bkResult = null;
    job.backupRunning = true;
    job._cycleActive = true; // 备份期间暂停命令循环（独立连接模式同样占用该互斥位）
    try {
      if (job.backup.mode === 'own') await this._runBackupOwn(job, gen);
      else await this._runBackupShared(job, gen);
    } catch (err) {
      this._finishBackup(job, gen, { ok: false, error: String((err && err.message) || err) });
    } finally {
      job.backupRunning = false;
      job._cycleActive = false;
      if (job.enabled && !job.stopping && gen === job.gen) this._scheduleBackup(job);
    }
    return job._bkResult || { saved: false, skipped: false, error: '未产生备份结果' };
  };

  /** 备份方式 A：复用监控会话执行备份命令（输出经 _backupCap 捕获） */
  /** @this {any} */
  P._runBackupShared = async function (job, gen) {
    this._rollLogIfNeeded(job);
    this._logCmd(job, job.backup.commands.join('；') + '（配置备份）');
    await this._waitReady(job, gen, READY_TIMEOUT_MS); // 复用监控会话：等会话就绪再下发首条备份命令
    await this._drainForBackup(job, gen, 2000);        // 排空上一条监控命令的输出尾部，防混入备份
    // 过滤名单并入监控/连接时命令：排空超时的退化场景下，迟到的监控命令回显行同样不得混入备份
    job._backupCap = { commands: job.backup.commands.concat(job.commands || [], job.onConnect || []), lines: [], chars: 0, truncated: false, startedAt: Date.now() };
    const eol = job.protocol === 'telnet' ? '\r\n' : '\n';
    for (const cmd of job.backup.commands) {
      if (!job.enabled || job.stopping || gen !== job.gen || !job.sid) { job._backupCap = null; return; }
      try { this.shell.write(job.sid, cmd + eol); } catch (e) { job._backupCap = null; this._finishBackup(job, gen, { ok: false, error: '写入失败' }); return; }
      await sleep(job.backup.waitMs);
    }
    // 分页仍在进行（半行缓冲尾部是 More 标记，_onOutput 已自动补空格翻页）：逐屏延长等待，
    // 否则未关分页设备的多屏配置会被固定等待窗口拦腰截断（真机实测：云路由 running-config 约 8 屏）。
    // 上限放宽到 40 屏 × 500ms；到上限仍在分页则**不入库**——半份配置当完整基线会污染 diff 与回滚。
    for (let i = 0; i < 40 && RE_MORE.test(String(job.lineBuf || '').trim()); i++) {
      await sleep(500);
    }
    await sleep(300); // 尾部输出缓冲
    const cap = job._backupCap;
    job._backupCap = null;
    if (!job.enabled || job.stopping || gen !== job.gen || !cap) return;
    const stillPaging = RE_MORE.test(String(job.lineBuf || '').trim());
    if (stillPaging || cap.truncated) {
      this._finishBackup(job, gen, {
        ok: false,
        error: stillPaging ? '设备输出仍在分页（More），配置采集不完整，本次不入库（请在设备上关闭分页或调大等待）'
          : '备份输出超出 ' + Math.floor(MAX_BACKUP_CAPTURE_CHARS / 1024 / 1024) + 'MB 上限被截断，本次不入库'
      });
      return;
    }
    this._saveBackup(job, gen, cap.lines.join('\n'));
  };

  /** 备份方式 B：每次备份单独建立连接执行命令（不干扰监控会话，输出独立收集）。
   *  Promise 在【命令执行 + 备份保存完成】后才 resolve——runBackupNow 需在其后读到真实 _bkResult，
   *  否则会在连接刚建立时误读为「未产生新文件」（文件稍后才落盘）。 */
  /** @this {any} */
  P._runBackupOwn = function (job, gen) {
    return new Promise((resolve) => {
      const r = this.shell.connect({
        protocol: job.protocol, host: job.host, port: job.port,
        username: job.username, password: job.password,
        privateKey: job.privateKey || '', keyPassphrase: job.keyPassphrase || '',
        jump: job.jump || null,
        cols: 120, rows: 40,
        autoLogin: job.protocol === 'telnet', // 与监控会话同口径：独立备份会话也要过 Telnet 登录提示
        unattended: true,                     // 无人值守：同上（强制改初始口令不代答）
        expectFp: job.expectFp || '',
        owner: 'monitor'
      });
      if (!r.ok) { this._finishBackup(job, gen, { ok: false, error: r.error || '备份连接失败' }); resolve(); return; }
      const sid = r.id;
      let settled = false;
      const settle = (res) => { if (settled) return; settled = true; resolve(res); };
      const fail = (err) => {
        // 连接超时/出错/指纹拒连时连接可能仍在建：主动关闭，防慢设备稍后连上时留下无人认领的会话
        try { this.shell.close(sid); } catch (e) { /* ignore */ }
        // 必须清掉连接超时定时器：失败路径此前不清，15s 后定时器必然再调一次 fail，
        // 于是同一轮失败被上报两次（弹两次通知），并把 backupLast.error 覆盖成与实际原因
        // 无关的「备份连接超时」，排障方向被带偏
        clearTimeout(connTimer);
        if (settled) return;
        settle();
        this._finishBackup(job, gen, { ok: false, error: err });
      };
      // 独立会话指纹处理（与监控会话相同的信任语义）
      const onStatus = (sid2, info) => {
        if (sid2 !== sid) return;
        if (info.state === 'connected') {
          clearTimeout(connTimer);
          this.shell.removeListener('status', onStatus);
          // 命令执行与保存全部完成后才 resolve（含 _bkResult 就绪）
          this._runBackupOwnCmds(job, gen, sid).then(settle, settle);
        } else if (info.state === 'fingerprint') {
          // 经跳板连接时跳板与目标各自独立确认：host 取指纹事件自带的目标（info.host），
          // 否则跳板先到时其指纹会被记到目标主机名下，后续连接全部「指纹变化」误拒
          const host = String((info && info.host) || job.host);
          const fp = String(info.fp || '');
          const key = fpKeyOf(host, info && info.port); // 与监控会话同一份信任库、同一套键口径
          const known = this.trusted.get(key);
          // 指纹拒连路径须先摘除 status 监听：shell 是共享 EventEmitter，直接 return 会让
          // 持有 job/sid 闭包的监听器残留累积（每次拒连泄漏一个）
          if (known && known !== fp) { this.shell.removeListener('status', onStatus); fail('备份连接：主机指纹变化，已拒绝连接'); return; }
          if (!known) {
            this.trusted.set(key, fp);
            this._saveTrust();
            this.emit('trust', { key: job.key, deviceId: job.deviceId, name: job.name, host, fp });
          }
          try { this.shell.trustFingerprint(host, true, 'monitor', (info && info.port) || job.port); } catch (e) { /* ignore */ } // 按 host:port 精确放行（与监控会话同口径）
        } else if (info.state === 'error') {
          this.shell.removeListener('status', onStatus);
          fail(info.text || '备份连接失败');
        }
      };
      this.shell.on('status', onStatus);
      // 连接超时保护（15s 未连上即失败）
      const connTimer = setTimeout(() => { this.shell.removeListener('status', onStatus); fail('备份连接超时'); }, 15000);
    });
  };

  /** 独立备份会话：写命令序列并收集输出（不进监控日志）。
   *  输出按行缓冲组包（与 _onOutput 同口径）：Telnet 的回显/输出会被 TCP 分包与协商字节
   *  任意切碎，按事件直接拆行会把一条命令回显炸成多段残片漏进备份文件。
   *  只采集首条命令下发之后的输出：连接横幅、登录提示、用户名回显不属于配置内容。
   *  返回 Promise：命令执行 + 过滤 + 保存全部完成后 resolve。 */
  /** @this {any} */
  P._runBackupOwnCmds = function (job, gen, sid) {
    return new Promise((resolveCmds) => {
      const lines = [];
      let lineBuf = '';
      let lineChars = 0; // 独立备份输出字节上限：恶意服务端灌输出时按字节丢后续行（与 8MB 单份上限对齐）
      let ownReady = false; // 独立新会话的就绪标志（与监控会话 _ready 互不干扰）
      // 备份会话中途断开检测：shell.write 对已断会话是静默 no-op，若无此检测，命令序列在设备
      // 掉线后继续空转并把截断的输出当正常备份入库（对照复用会话路径的 !job.sid 存活检查）
      let dead = false;
      let lastMoreAt = 0;
      let moreRetry = null;
      // 分页自动翻页：独立会话不经过 _onOutput，若不在此处理 More，设备会停在首屏干等，
      // 备份被截断后仍当成功入库（这是回滚基线被污染的直接原因之一）。
      const pumpMore = () => {
        if (!ownReady || dead || !job.enabled || job.stopping || gen !== job.gen) return;
        if (!RE_MORE.test(String(lineBuf || '').trim())) return;
        const now = Date.now();
        if (now - lastMoreAt > 150) {
          lastMoreAt = now;
          try { this.shell.write(sid, ' '); } catch (e) { /* ignore */ }
        } else if (!moreRetry) {
          moreRetry = setTimeout(() => {
            moreRetry = null;
            if (RE_MORE.test(String(lineBuf || '').trim())) { lastMoreAt = Date.now(); try { this.shell.write(sid, ' '); } catch (e) { /* ignore */ } }
          }, 160);
        }
      };
      const onEnd = (sid2, reason) => {
        if (sid2 !== sid) return;
        dead = true;
        this._finishBackup(job, gen, { ok: false, error: '备份连接中断：' + (reason || '连接已关闭') });
      };
      const eol = job.protocol === 'telnet' ? '\r\n' : '\n';
      const onOut = (sid2, data) => {
        if (sid2 !== sid) return;
        let text = stripAnsiOsc(String(data || '')).replace(/\u001b\[[0-9;?]*[ -/]*[@-~]/g, '').replace(/\u001b[()][0-9A-B]/g, '').replace(/\r\n/g, '\n').replace(/\r/g, '\n');
        lineBuf += text;
        // 恶意服务端持续灌不含换行的输出时行缓冲无界增长（就绪等待窗最长 15s + 命令执行窗）：
        // 与 _onOutput 同口径按 256K 强制断行，断行段同样走凭据打码与字节上限
        if (lineBuf.length > MAX_LINEBUF_CHARS) {
          const cut = lineBuf.slice(0, MAX_LINEBUF_CHARS).replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g, '');
          if (cut && ownReady && lineChars + cut.length + 1 <= MAX_BACKUP_CAPTURE_CHARS) { lines.push(maskSecretLine(cut).text); lineChars += cut.length + 1; }
          lineBuf = lineBuf.slice(MAX_LINEBUF_CHARS);
        }
        const parts = lineBuf.split('\n');
        lineBuf = parts.pop(); // 半行留缓冲，等下个事件续拼成整行
        for (const ln of parts) {
          let t = ln.replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g, '');
          if (!ownReady && PROMPT_RE.test(t.trim())) ownReady = true; // 独立会话就绪判据
          if (t) t = maskSecretLine(t).text; // 只做关键字打码：口令精确串替换会破坏配置正文（见 _onOutput 同处注释）
          if (t && lineChars + t.length + 1 <= MAX_BACKUP_CAPTURE_CHARS) { lines.push(t); lineChars += t.length + 1; }
        }
        pumpMore();
      };
      this.shell.on('output', onOut);
      this.shell.on('end', onEnd);
      (async () => {
        // 空行探测提示符（Telnet 自动登录中跳过，防空行落在登录提示上引发重印干扰应答）
        if (!(job.protocol === 'telnet' && job.password)) { try { this.shell.write(sid, '\r\n'); } catch (e) { /* ignore */ } }
        const t0 = Date.now();
        // 提示符常不带换行结尾（…\r\n> 截止于提示符）：半行残段同样参与就绪判定，否则白等满超时
        while (!ownReady && !dead && !job.stopping && gen === job.gen && (Date.now() - t0) < READY_TIMEOUT_MS) {
          if (lineBuf && PROMPT_RE.test(lineBuf.trim())) { ownReady = true; break; }
          await sleep(200);
        }
        // 命令下发前的输出（登录横幅/提示/用户名回显）不属于配置内容：丢弃并重置组包缓冲，
        // 让首条命令回显从新行开始（残留在缓冲里的尾部提示符不会拼进回显行）
        lines.length = 0;
        lineChars = 0;
        lineBuf = '';
        for (const cmd of job.backup.commands) {
          if (dead || !job.enabled || job.stopping || gen !== job.gen) break;
          try { this.shell.write(sid, cmd + eol); } catch (e) { /* ignore */ }
          await sleep(job.backup.waitMs);
        }
        // 分页仍在进行（pumpMore 已自动补空格翻页）：逐屏等待剩余配置收完（上限 40 屏 × 500ms）
        for (let i = 0; i < 40 && !dead && RE_MORE.test(String(lineBuf || '').trim()); i++) await sleep(500);
        await sleep(400); // 尾部输出缓冲
        // 尾部半行（末行无换行/收尾提示符）冲进结果（提示符行由 cleanBackupLines 剔除）：
        // 同样过凭据打码——恶意设备把密码回显留在无换行结尾的尾段时不得明文落入备份文件
        const tail = maskSecretLine(lineBuf.replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g, '')).text;
        if (tail.trim()) lines.push(tail);
        this.shell.removeListener('output', onOut);
        this.shell.removeListener('end', onEnd);
        if (moreRetry) { clearTimeout(moreRetry); moreRetry = null; }
        try { this.shell.close(sid); } catch (e) { /* ignore */ }
        // 会话已断：已收内容是截断的半份配置，不得当正常备份入库（_finishBackup 已带失败结果）
        if (dead || !job.enabled || job.stopping || gen !== job.gen) { resolveCmds(); return; }
        // 仍在分页：剩余配置未收完，半份配置不得当完整基线入库
        if (RE_MORE.test(String(lineBuf || '').trim())) {
          this._finishBackup(job, gen, { ok: false, error: '设备输出仍在分页（More），配置采集不完整，本次不入库（请在设备上关闭分页）' });
          resolveCmds();
          return;
        }
        // 过滤命令回显（含提示符前缀整行/残片）与提示符行：只保留命令执行后的输出内容
        this._saveBackup(job, gen, cleanBackupLines(lines, job.backup.commands).join('\n'));
        resolveCmds();
      })().catch(() => {
        this.shell.removeListener('output', onOut);
        this.shell.removeListener('end', onEnd);
        if (moreRetry) { clearTimeout(moreRetry); moreRetry = null; }
        // 兜底关会话：正常路径末尾已 close，异常 reject 路径若不关，连接会残留到设备侧超时
        try { this.shell.close(sid); } catch (e) { /* ignore */ }
        resolveCmds();
      });
    });
  };

  /** 保存备份内容并广播结果（含 first 标记：首份不算“有变化”）
   *  可选「无变化不新增」（job.backup.skipIfSame）：与最近一份完全一致时跳过保存 */
  /** @this {any} */
  P._saveBackup = function (job, gen, content) {
    if (!this.backupStore) return;
    if (!content.trim()) {
      job._bkResult = { saved: false, skipped: false, error: '命令无输出' };
      job.backupLast = { at: Date.now(), error: '无输出' };
      this._logLine(job, '配置备份：命令无输出，已跳过');
      return;
    }
    const deviceKey = job.name || job.deviceId;
    // 易变行忽略规则（时钟/运行时长/时间戳等）：由宿主注入的提供者给出，缺省不过滤
    const ignoreRules = (() => { try { return typeof this._ignoreRules === 'function' ? (this._ignoreRules() || []) : []; } catch (e) { return []; } })();
    if (job.backup.skipIfSame) {
      const prevName = this.backupStore.latest(deviceKey, job.host);
      if (prevName) {
        const prev = this.backupStore.read(deviceKey, job.host, prevName);
        // 过滤后等价即视为无变化：否则时钟/运行时长这类噪声行会让「无变化不新增」彻底失效
        if (prev.ok && sameAfterIgnore(prev.content, content, ignoreRules)) {
          // 与上一份（忽略噪声行后）一致：不新增备份文件，仅刷新状态与广播
          job._bkResult = { saved: false, skipped: true, name: prevName };
          job.backupLast = { name: prevName, at: Date.now(), changed: false, same: true };
          this._logLine(job, '配置备份：与上次一致（已忽略 ' + ignoreRules.length + ' 条易变行规则），未新增备份文件（' + prevName + '）');
          this.emit('backup', { key: job.key, deviceId: job.deviceId, name: job.name, host: job.host, ok: true, skipped: true, changed: false, fileName: prevName, first: false, ignoredRules: ignoreRules.length });
          this._emit(job);
          return;
        }
      }
    }
    const r = this.backupStore.save(deviceKey, job.host, content);
    if (!r.ok) {
      job._bkResult = { saved: false, skipped: false, error: r.error };
      job.backupLast = { at: Date.now(), error: r.error };
      this._logLine(job, '配置备份失败：' + r.error);
      this.emit('backup', { key: job.key, deviceId: job.deviceId, name: job.name, host: job.host, ok: false, error: r.error });
      return;
    }
    let diffInfo = null;
    if (r.prev) {
      // 变更判定走「过滤噪声行后」的 diff，并顺带产出摘要（事件与通知里能直接看到变了什么）
      const prevRead = this.backupStore.read(deviceKey, job.host, r.prev);
      const d = prevRead.ok
        ? ConfigBackupStore.diffConfigText(prevRead.content, content, ignoreRules)
        : this.backupStore.diff(deviceKey, job.host, r.prev, r.name);
      if (d.ok) diffInfo = { added: d.added, removed: d.removed, changed: d.changed, summary: d.summary || '' };
    }
    const changed = diffInfo ? diffInfo.changed : true;
    job._bkResult = { saved: true, skipped: false, name: r.name, first: !!r.first, changed };
    job.backupLast = { name: r.name, at: Date.now(), changed, added: diffInfo ? diffInfo.added : null, removed: diffInfo ? diffInfo.removed : null, first: !!r.first };
    this._logLine(job, '配置备份已保存：' + r.name + '（' + content.split('\n').length + ' 行）' + (r.first ? '（首份）' : (diffInfo ? (changed ? '，与上次差异 +' + diffInfo.added + '/-' + diffInfo.removed + ' 行' + (diffInfo.summary ? '：' + diffInfo.summary : '') : '，与上次一致') : '')));
    this.emit('backup', { key: job.key, deviceId: job.deviceId, name: job.name, host: job.host, ok: true, fileName: r.name, first: !!r.first, prev: r.prev, changed, added: diffInfo ? diffInfo.added : null, removed: diffInfo ? diffInfo.removed : null, summary: (diffInfo && diffInfo.summary) || '', ignoredRules: ignoreRules.length });
    this._runCompliance(job, gen, content).catch(() => { /* 合规巡检失败不中断备份 */ });
  };
  /** 备份内容自动合规巡检（job.backup.compliance.enabled 时）：违规写入事件时间线并广播。
   *  规则在 RegexLab 工作线程内逐行扫描（8MB 备份 × 用户正则，超时处决防回溯挂死主进程）。 */
  /** @this {any} */
  P._runCompliance = async function (job, gen, content) {
    const c = job.backup && job.backup.compliance;
    if (!c || !c.enabled || job.stopping || !job.enabled) return;
    const lines = String(content == null ? '' : content).replace(/\r\n/g, '\n').split('\n')
      .map(l => l.length > 10000 ? l.slice(0, 10000) : l);
    const rules = (c.rules || []).filter(r => r && r.enabled);
    const results = await this.regexLab.run(rules.map(r => ({ pattern: r.pattern, flags: 'i', op: 'scan', lines, maxHits: 20 })), 15000);
    if (job.stopping || !job.enabled || gen !== job.gen) return;
    const rep = { results: [], passed: 0, failed: 0 };
    let blockedWarned = false;
    rules.forEach((r, i) => {
      const res = results[i];
      if (!res || !res.ok) {
        // 被超时拉黑/执行失败的规则按「无法评估」处理：不误报违规，仅告警提示修改
        if (res && res.blocked && !blockedWarned) {
          blockedWarned = true;
          this._logLine(job, '警告：合规规则「' + r.name + '」执行超时已禁用（疑似灾难性回溯），请修改为无嵌套量词的线性模式');
        }
        rep.passed++;
        rep.results.push({ id: r.id, name: r.name, negate: r.negate, pass: true, lines: [] });
        return;
      }
      const hitLines = (res.hits || []).map(l => String(lines[l] || '').trim().slice(0, 200));
      const pass = r.negate ? hitLines.length === 0 : hitLines.length > 0;
      if (pass) rep.passed++; else rep.failed++;
      rep.results.push({ id: r.id, name: r.name, negate: r.negate, pass, lines: hitLines });
    });
    job.complianceLast = { at: Date.now(), failed: rep.failed, total: rep.passed + rep.failed };
    const items = rep.results.filter(r => !r.pass).slice(0, 8)
      .map(r => ({ name: r.name, negate: r.negate, line: (r.lines && r.lines[0]) || (r.negate ? '' : '未找到匹配行') }));
    this.emit('compliance', {
      key: job.key, deviceId: job.deviceId, name: job.name, host: job.host,
      ok: rep.failed === 0, failed: rep.failed, total: rep.passed + rep.failed, items
    });
  };
  /** 备份失败收尾（仅记录与广播；下次调度由 _runBackup 的 finally 负责） */
  /** @this {any} */
  P._finishBackup = function (job, gen, res) {
    if (res && !res.ok) {
      job._bkResult = { saved: false, skipped: false, error: res.error };
      job.backupLast = { at: Date.now(), error: res.error };
      this._logLine(job, '配置备份失败：' + res.error);
      this.emit('backup', { key: job.key, deviceId: job.deviceId, name: job.name, host: job.host, ok: false, error: res.error });
    }
  };

  /* ---------------- 状态广播 ---------------- */

};
