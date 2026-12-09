// @ts-check
/* ============================================================
 * NetTopo shell-deploy-run.js —— 配置变更下发（runDeploy）
 * 阶段 4 从 shell.js 拆出：以原型混入注入 ShellManager（主进程纯 Node，不依赖 Electron）。
 * ============================================================ */
'use strict';
const { maskSecrets: maskSecretLine, maskExactSecrets, stripAnsiOsc } = require('./config-deploy.js');
const utils = require('./shell-utils.js');
const { SHELL_LOG_MAX_BYTES, WEBLOG_KEEP_DAYS, MAX_UI_SESSIONS, MAX_LINEBUF_CHARS, forbiddenHit, warnHit, selfLockHit,
        sanitizeLogName, fpQueueKeyOf, logStamp, logDateDir } = utils;

module.exports = (ShellManager) => {
  /* ---------- 配置变更下发（监控 ▾ 配置变更下发） ---------- */
  /** 在**一条会话内**完成「前置备份 → 逐行下发（失败即停）→ 退出配置模式 → 可选保存 → 可选回采校验」。
   *  与 runOneShot 的差别（配置段不是几条只读命令）：
   *  - 行数上限 200、逐行等提示符并用**设备报错模式**判定该行失败（失败即停，不再往下灌）；
   *  - 进出配置模式由管道显式下发；中段视图切换（quit/exit）照常下发；
   *  - 下发途中若设备要求交互确认（[Y/N]）**立即中止**——变更工具不该替人确认未知影响
   *    （保存配置的提示是唯一的例外，见 doSave）；
   *  - 主进程独立硬守卫：控制字符/超长/超行数/**自己的禁止清单**一律拒绝（不依赖渲染层校验）。
   *  opts: {protocol, host, port, username, password, privateKey, keyPassphrase, jump, encoding, expectFp,
   *         vendor, lines:[...], showCmd, screenCmd, enterCmd, exitCmd, saveCmd, doSave, verify,
   *         waitMs, cmdTimeoutMs, readyTimeoutMs}
   *  返回 {ok, error, applied:[{line, ok, out, error}], appliedCount, failedAt, remaining,
   *        backup:{ok, content, error}, post:{ok, content, error}, saved:{ok, error, out}, fingerprint, errors} */
  ShellManager.prototype.runDeploy = function runDeploy(opts) {
    return new Promise((resolve) => {
      opts = opts || {};
      const cleanLog = (s) => String(s == null ? '' : s).replace(/[\u0000-\u001f\u007f]/g, '');
      const protocol = String(opts.protocol || 'ssh').toLowerCase() === 'telnet' ? 'telnet' : 'ssh';
      const host = cleanLog(opts.host).trim();
      const errors = [];
      const empty = {
        ok: false, error: null, applied: [], appliedCount: 0, failedAt: -1, remaining: 0,
        backup: { ok: false, content: '', error: null }, post: { ok: false, content: '', error: null },
        saved: { ok: false, error: null, out: '' }, fingerprint: null, errors
      };
      const bail = (error) => resolve(Object.assign({}, empty, { error }));
      if (!host) { bail('未填写主机地址'); return; }
      let port = parseInt(opts.port, 10);
      if (!(port >= 1 && port <= 65535)) port = protocol === 'telnet' ? 23 : 22;
      // ---- 主进程独立硬守卫（与渲染层 U.checkChangeSet 口径一致但互不依赖）----
      const lines = [];
      for (const c of (Array.isArray(opts.lines) ? opts.lines : [])) {
        const raw = String(c == null ? '' : c);
        if (/[\u0000-\u001f\u007f]/.test(raw)) { bail('配置行含控制字符，已拒绝执行'); return; }
        const t = raw.replace(/[ ]+$/, '');
        if (!t.trim()) continue;
        if (t.length > 256) { bail('配置行超过 256 字符，已拒绝执行'); return; }
        const hit = forbiddenHit(t);
        if (hit) { bail('配置行命中禁止下发清单，已拒绝执行：' + t.trim().slice(0, 80) + '（命中片段 ' + hit + '）'); return; }
        lines.push(t);
        if (lines.length > 200) { bail('配置行超过 200 行上限，已拒绝执行'); return; }
      }
      if (!lines.length) { bail('未提供要下发的配置行'); return; }
      // ---- 告警类命令的**主进程侧确认校验**（纵深：渲染层的勾选框只是 UI，绕过它就等于没确认）----
      // 删除/关闭/清除类与「可能自断管理通道」的变更必须带调用方的显式确认标记；
      // 编辑过变更集后渲染层会清掉勾选，因此确认始终对应**本次这批行**。
      const warnReasons = [];
      for (const t of lines) { const w = warnHit(t); if (w && warnReasons.indexOf(w) < 0) warnReasons.push(w); }
      if (warnReasons.length && !opts.ackWarn) {
        bail('变更集含需显式确认的危险动作，未收到确认：' + warnReasons.join('；'));
        return;
      }
      const lockLine = lines.map(selfLockHit).find(Boolean) || '';
      if (lockLine && !opts.ackSelfLock) {
        bail('变更可能关闭本机管理通道（SSH/Telnet/SNMP/HTTP），未收到确认：' + lockLine);
        return;
      }
      const clamp = (v, lo, hi, d) => { const n = parseInt(v, 10); return (n >= lo && n <= hi) ? n : d; };
      const waitMs = clamp(opts.waitMs, 200, 20000, 1200);
      const cmdTimeoutMs = clamp(opts.cmdTimeoutMs, 1000, 60000, 10000);
      const readyTimeoutMs = clamp(opts.readyTimeoutMs, 3000, 60000, 15000);
      const showCmd = cleanLog(opts.showCmd).trim().slice(0, 256);
      const screenCmd = cleanLog(opts.screenCmd).trim().slice(0, 256);
      // 前置命令（如 FRR/vtysh 设备需先 `enable` 进特权模式才能读配置与进配置模式）：
      // 在关分页与前置备份之前发送，失败即中止——后面每一步都依赖它。
      // 与变更行**同一套闸门**：前置命令同样会发到设备上，此前的实现漏检，一条 `reload`
      // 填在「前置命令」里就能绕过整批禁止清单（凭据档案里的 preCmd 也会被自动注入）。
      const preCmd = cleanLog(opts.preCmd).trim().slice(0, 256);
      if (preCmd) {
        const ph = forbiddenHit(preCmd);
        if (ph) { bail('前置命令命中禁止下发清单，已拒绝执行：' + preCmd.slice(0, 80) + '（命中片段 ' + ph + '）'); return; }
      }
      const enterCmd = cleanLog(opts.enterCmd).trim().slice(0, 256);
      const exitCmd = cleanLog(opts.exitCmd).trim().slice(0, 256);
      const saveCmd = cleanLog(opts.saveCmd).trim().slice(0, 256);
      const doSave = !!opts.doSave && !!saveCmd;
      const verify = !!opts.verify && !!showCmd;
      // 上限：逐行等待按 4s 估（实际多为提示符就绪即返回）；最多 30 分钟兜底
      const overallMs = Math.min(30 * 60 * 1000, readyTimeoutMs + 60000 + lines.length * 4000);

      const r = this.connect({
        protocol, host, port,
        username: cleanLog(opts.username).trim().slice(0, 128) || 'admin',
        password: String(opts.password || ''),
        privateKey: typeof opts.privateKey === 'string' ? opts.privateKey.trim().slice(0, 65536) : '',
        keyPassphrase: typeof opts.keyPassphrase === 'string' ? opts.keyPassphrase.slice(0, 1024) : '',
        jump: opts.jump && typeof opts.jump === 'object' ? opts.jump : null,
        cols: 200, rows: 50,
        autoLogin: protocol === 'telnet',
        unattended: true,   // 无人值守：要求人工决定的交互提示（如强制改初始口令）一律中止并如实报原因
        encoding: opts.encoding === 'gbk' ? 'gbk' : 'utf8',
        expectFp: String(opts.expectFp || '').trim(),
        owner: 'monitor' // 后台语义：Web Shell 窗口关闭的 closeAll('monitor') 不误杀
      });
      if (!r.ok) { bail(r.error || '连接失败'); return; }
      const sid = r.id;
      // 凭据打码（与 runOneShot/审计日志同口径）：前置备份/下发回显/保存输出都源于捕获行，
      // 打码后明文口令不随 backup.content 落盘、不随结果回渲染层
      const pwMasks = [String(opts.password || ''),
        typeof opts.keyPassphrase === 'string' ? opts.keyPassphrase : '',
        opts.jump && typeof opts.jump.password === 'string' ? opts.jump.password : '',
        opts.jump && typeof opts.jump.keyPassphrase === 'string' ? opts.jump.keyPassphrase : '']
        .filter(s => typeof s === 'string' && s.length > 0); // 非空即打码：1~2 字符口令同样不该明文回显/落盘
      const sleep = (ms) => new Promise(x => setTimeout(x, ms));
      const eol = protocol === 'telnet' ? '\r\n' : '\n';
      const PROMPT_RE = /^[A-Za-z0-9_.\-\[\]()/:<> +]{0,80}[>#\]]/;
      const MORE_RE = /--+\s*more\s*--+\s*$/i;
      // 设备报错模式（逐行判定，避免多行噪声误伤）：只在被判定行的输出里找。
      // 注意 FRR 会在 `%` 后带**守护进程标签**（真机实测：`% [ZEBRA] Unknown command: ip route ...`），
      // 不接受该标签会漏判——配置下发就成了「以为下发成功、其实一条没生效」。
      const ERR_RES = [
        /^%\s*(?:\[[A-Za-z0-9_-]{1,16}\]\s*)?(invalid|incomplete|ambiguous|unrecognized|unknown|error|wrong|too many)/i,
        // error/failure 起头必须带冒号：华为云路由配置里有形如「error-down auto-recovery cause …」的合法配置行，
        // 冒号可选时 ^error 会把它误判成设备报错，前置备份被拦、下发整体中止
        /^(error|failure)[:：]/i,
        /^(wrong parameter|invalid input|incomplete command|ambiguous command|unrecognized command|unknown command|too many parameters)(\s|[:：]|$)/i,
        /(^|\s)(invalid input|incomplete command|ambiguous command|unrecognized command|unknown command|wrong parameter|too many parameters)(\s|$)/i,
        /^failed to\b/i
      ];
      const CONFIRM_RE = /(\[Y\/N\]|\[y\/n\]|\(y\/n\)|\[yes\/no\]|are you sure|continue\?)/i;
      const FILENAME_RE = /(destination filename|startup-config\]|\[flash:)/i;

      let settled = false;
      let curCap = null;
      let lineBuf = '';
      let promptSeen = false;
      let connectedOnce = false;
      let lastMoreAt = 0;
      const fpOut = { v: null };
      const applied = [];
      let failedAt = -1;
      const backup = { ok: false, content: '', error: null };
      const post = { ok: false, content: '', error: null };
      const saved = { ok: false, error: null, out: '' };

      const finish = (ok, error) => {
        if (settled) return;
        settled = true;
        clearTimeout(overallTimer);
        this.removeListener('output', onOutput);
        this.removeListener('status', onStatus);
        this.removeListener('end', onEnd);
        try { this.close(sid); } catch (e) { /* ignore */ }
        resolve({
          ok: !!ok, error: error || null, applied, appliedCount: applied.filter(a => a.ok).length,
          failedAt, remaining: failedAt >= 0 ? lines.length - failedAt - 1 : 0,
          backup, post, saved, fingerprint: fpOut.v, errors
        });
      };
      const overallTimer = setTimeout(() => { finish(false, '下发超时（已下发的行照常返回，请核对设备当前配置）'); }, overallMs);

      const maybeMore = () => {
        const now = Date.now();
        if (now - lastMoreAt < 150) return;
        const tail = (lineBuf || '').trimEnd();
        if (MORE_RE.test(tail)) { lastMoreAt = now; try { this.write(sid, ' '); } catch (e) { /* ignore */ } }
      };
      /** 一行输出入捕获窗（打码 + 4MB 上限标记）；超长半行也走同一口径 */
      const consumeLine = (ln) => {
        let t = ln.replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g, '');
        if (!t) return;
        if (!promptSeen && PROMPT_RE.test(t.trim())) promptSeen = true;
        t = maskExactSecrets(t, pwMasks);
        if (curCap) {
          if (curCap.chars + t.length + 1 <= 4 * 1024 * 1024) { curCap.lines.push(t); curCap.chars += t.length + 1; }
          else curCap.truncated = true; // 超 4MB：标记输出被截断（备份基线不完整，不得当成功）
        }
      };
      const onOutput = (sid2, data) => {
        if (sid2 !== sid) return;
        let text = stripAnsiOsc(data).replace(/\u001b\[[0-9;?]*[ -/]*[@-~]/g, '').replace(/\u001b[()][0-9A-B]/g, '');
        text = text.replace(/\r\n/g, '\n').replace(/\r/g, '\n');
        lineBuf += text;
        // 设备长时间不输出换行（异常/恶意回显）时半行缓冲会无界增长：按上限强制断行，
        // 与监控采集同口径（MAX_LINEBUF_CHARS）。
        while (lineBuf.length > MAX_LINEBUF_CHARS) {
          consumeLine(lineBuf.slice(0, MAX_LINEBUF_CHARS));
          lineBuf = lineBuf.slice(MAX_LINEBUF_CHARS);
        }
        const parts = lineBuf.split('\n');
        lineBuf = parts.pop();
        for (const ln of parts) consumeLine(ln);
        maybeMore();
      };
      const onStatus = (sid2, info) => {
        if (sid2 !== sid || !info) return;
        if (info.state === 'connected') { connectedOnce = true; return; }
        if (info.state === 'fingerprint') {
          // 指纹语义与监控/一次性采集一致：首连 TOFU 自动信任、**变化即拒**（问主进程权威信任库）
          const fh = String((info && info.host) || host);
          const fpv = String(info.fp || '');
          fpOut.v = { host: fh, port: info.port, fp: fpv };
          let verdict = null;
          if (typeof this._trustGate === 'function') {
            try { verdict = this._trustGate(fh, info.port, fpv); } catch (e) { verdict = null; }
          }
          if (verdict && verdict.ok === false) {
            finish(false, verdict.error || '主机指纹变化，已拒绝连接');
            try { this.trustFingerprint(fh, false, 'monitor', info.port); } catch (e) { /* ignore */ }
            return;
          }
          try { this.trustFingerprint(fh, true, 'monitor', info.port); } catch (e) { /* ignore */ }
          return;
        }
        if (info.state === 'error') {
          if (!connectedOnce) { finish(false, info.text || '连接失败'); return; }
          errors.push(String(info.text || '会话错误'));
        }
      };
      const onEnd = (sid2, reason) => {
        if (sid2 !== sid) return;
        finish(false, '连接已断开：' + String(reason || '').slice(0, 120) + (applied.length ? '（已下发的行见结果）' : ''));
      };
      this.on('output', onOutput);
      this.on('status', onStatus);
      this.on('end', onEnd);

      const waitReady = async () => {
        if (!(protocol === 'telnet' && String(opts.password || ''))) { try { this.write(sid, '\r\n'); } catch (e) { /* ignore */ } }
        const t0 = Date.now();
        while (!settled && (Date.now() - t0) < readyTimeoutMs) {
          if (promptSeen) return true;
          const tail = (lineBuf || '').trim();
          if (tail && PROMPT_RE.test(tail)) { promptSeen = true; return true; }
          await sleep(150);
        }
        return !!promptSeen;
      };
      const waitCmdDone = async () => {
        const t0 = Date.now();
        let lastLen = -1, quietMs = 0;
        while (!settled && (Date.now() - t0) < cmdTimeoutMs) {
          maybeMore();
          const len = curCap ? curCap.lines.length : 0;
          quietMs = (len === lastLen) ? quietMs + 100 : 0;
          lastLen = len;
          const tail = (lineBuf || '').trimEnd();
          if (quietMs >= 350 && tail && PROMPT_RE.test(tail)) break;
          if (quietMs >= 3000) break;
          await sleep(100);
        }
      };
      /** 下发一条命令并收集其输出（剥命令回显）。返回 {text, err} */
      const sendOne = async (cmd) => {
        if (settled) return { text: '', err: '会话已结束' };
        curCap = { lines: [], chars: 0, truncated: false };
        try { this.write(sid, cmd + eol); } catch (e) { curCap = null; return { text: '', err: '命令写入失败' }; }
        await sleep(Math.min(waitMs, 800));
        await waitCmdDone();
        await sleep(150);
        const tail = (lineBuf || '').replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g, '');
        if (tail.trim() && curCap) { curCap.lines.push(tail); curCap.chars += tail.length + 1; }
        lineBuf = '';
        const cap = curCap;
        curCap = null;
        const ls = cap ? cap.lines : [];
        if (ls.length && (ls[0].trim() === cmd || (cmd && ls[0].trim().endsWith(cmd)))) ls.shift();
        return { text: ls.join('\n'), err: null, truncated: !!(cap && cap.truncated) };
      };
      /** 设备报错行提取（无则空串） */
      const errOf = (text) => {
        for (const ln of String(text || '').split('\n')) {
          const t = ln.trim();
          if (!t) continue;
          if (ERR_RES.some(re => re.test(t))) return t.slice(0, 200);
        }
        return '';
      };

      (async () => {
        const ready = await waitReady();
        if (!ready) errors.push('未识别到命令提示符（会话可能未就绪），已按超时继续');
        lineBuf = '';
        // 0) 前置命令（best-effort 不成立：失败即中止，见上）
        if (preCmd) {
          const rp = await sendOne(preCmd);
          const pe = errOf(rp.text);
          // 交互确认同样是"不该继续"的信号：设备要求 [Y/N] / "Proceed?" 时若照常往下发
          // 关分页与取配置命令，那些命令会被当成对确认提示的应答（语义完全失控）
          if (CONFIRM_RE.test(rp.text)) { finish(false, '前置命令触发设备交互确认，已中止（请确认影响后手工执行）：' + preCmd); return; }
          if (rp.err || pe) { finish(false, '前置命令失败（' + preCmd + '）：' + (rp.err || pe)); return; }
          if (settled) return;
        }
        // 1) 关分页（best-effort：部分平台无此命令，报错忽略）
        if (screenCmd) await sendOne(screenCmd);
        // 2) 前置备份：抓当前运行配置（这是回滚的唯一依据，拿不到就不该继续）
        if (showCmd) {
          const rb = await sendOne(showCmd);
          backup.content = rb.text;
          const be = errOf(rb.text);
          if (rb.err) backup.error = rb.err;
          else if (!backup.content.trim()) backup.error = '取当前运行配置为空（' + showCmd + '）';
          else if (rb.truncated) backup.error = '当前运行配置输出超过 4MB 上限被截断，回滚基线不完整';
          // 设备未关分页且 More 应答没走完：内容停在分页提示处，不能当完整基线入库
          else if (MORE_RE.test(backup.content.trimEnd())) backup.error = '当前运行配置仍在分页（More）未取完，回滚基线不完整';
          else if (be) backup.error = '取当前运行配置时设备报错：' + be;
          else backup.ok = true;
          if (settled) return;
          if (!backup.ok) { finish(false, '前置备份失败，已中止下发：' + backup.error); return; }
        }
        // 3) 进入配置模式
        if (enterCmd) {
          const re = await sendOne(enterCmd);
          const ee = errOf(re.text);
          if (re.err || ee) { finish(false, '进入配置模式失败：' + (re.err || ee)); return; }
          if (settled) return;
        }
        // 4) 逐行下发：失败即停
        for (let i = 0; i < lines.length; i++) {
          if (settled) return;
          const res = await sendOne(lines[i]);
          if (settled) return;
          const e = errOf(res.text);
          if (res.err) { applied.push({ line: lines[i], ok: false, out: res.text, error: res.err }); failedAt = i; break; }
          if (CONFIRM_RE.test(res.text)) {
            applied.push({ line: lines[i], ok: false, out: res.text, error: '设备要求交互确认，已中止（请确认影响后手工执行）' });
            failedAt = i; break;
          }
          if (e) { applied.push({ line: lines[i], ok: false, out: res.text, error: '设备报错：' + e }); failedAt = i; break; }
          applied.push({ line: lines[i], ok: true, out: res.text, error: null });
        }
        // 5) 退出配置模式（无论成败都要退，避免会话停在配置视图）
        if (!settled && exitCmd) await sendOne(exitCmd);
        // 6) 保存（可选）：仅此处的交互提示自动应答
        if (!settled && doSave) {
          const rs = await sendOne(saveCmd);
          let out = rs.text;
          let resp = rs.text;   // 只看**最新一次**应答：累积文本里的旧提示会导致重复应答
          for (let k = 0; k < 2 && !settled; k++) {
            if (CONFIRM_RE.test(resp)) { resp = (await sendOne('y')).text; out += '\n' + resp; }
            else if (FILENAME_RE.test(resp)) { resp = (await sendOne('')).text; out += '\n' + resp; }
            else break;
          }
          saved.out = out;
          const se = errOf(out);
          saved.ok = !rs.err && !se;
          saved.error = rs.err || se || null;
        }
        // 7) 回采校验（可选）：再抓一次运行配置，供界面与变更前做 diff
        if (!settled && verify) {
          const rp = await sendOne(showCmd);
          post.content = rp.text;
          const pe = errOf(rp.text);
          if (rp.err) post.error = rp.err;
          else if (!post.content.trim()) post.error = '回采为空';
          else if (pe) post.error = '回采时设备报错：' + pe;
          else post.ok = true;
        }
        if (settled) return;
        finish(failedAt < 0, failedAt < 0 ? null : ('第 ' + (failedAt + 1) + ' 行下发失败，已停止后续下发'));
      })().catch((e) => finish(false, '下发异常：' + String((e && e.message) || e)));
    });
  };
};
