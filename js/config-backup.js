// @ts-check
/* NetTopo 设备配置备份库 —— 定时抓取的设备 running-config 本地存储（主进程，纯 Node，不依赖 Electron）
 * 由 electron-main.js 通过 IPC 桥接给渲染层；也可在 Node 测试中直接使用。
 *
 * 设计：
 * - 目录结构：<baseDir>/<设备名>/<主机>/cfg_YYYYMMDD_HHMMSS.cfg
 * - 每台设备(主机)保留最近 MAX_KEEP 份，超限滚动清理。
 * - 文件名/路径全部严格白名单校验，杜绝路径穿越。
 * - 提供行级 diff（公共前后缀 + LCS），供界面对比两次备份。
 */
'use strict';
const fs = require('fs');
const path = require('path');
const { DiskQuota } = require('./disk-quota.js');

const MAX_KEEP = 50;                          // 每台设备保留份数上限
const MAX_BYTES = 8 * 1024 * 1024;            // 单份配置上限 8MB
const DEFAULT_QUOTA_BYTES = 2 * 1024 * 1024 * 1024; // 全库字节配额默认 2GB（此前只按份数滚动，百台设备理论上限可写满磁盘）
const NAME_RE = /^cfg_\d{8}_\d{6}(?:_\d+)?\.cfg$/;

/* ---------- 配置变更漂移：易变行忽略规则 ----------
 * 设备配置里有一批**天天都不一样、却不代表有人改过配置**的行（时钟、运行时长、构建时间戳、
 * 会话/计数器、最近登录时间……）。不过滤它们，「配置有变化」告警每天必然误报，上线三天就会被关掉。
 * 规则是正则（大小写不敏感、逐行匹配），命中即视为噪声行：既不参与 diff 判定，也不产生新备份。 */
const DEFAULT_IGNORE_RULES = [
  '^\\s*!\\s*Last configuration change',
  // 华为 YunShan OS（S 系列新版本，真机 S6700 V600R025C10SPC500 实测）用这两行记录配置变更/保存时刻：
  //   !Last configuration was updated at 2026-10-06 05:56:41+00:00 by _OPS_
  //   !Last configuration was saved at 2026-10-06 01:08:28+00:00
  // 旧口径只认思科的 "! Last configuration change at" / "! NVRAM config last updated"，
  // 于是**两台配置完全相同的交换机被跨设备漂移对比报成 2 处差异**（实测），同设备每次保存后
  // 也会误报「配置有变化」。这两行不代表有人改配置，属易变行。
  '^\\s*!\\s*Last configuration was (updated|saved)',
  '^\\s*!\\s*Configuration last modified',
  '^\\s*!\\s*NVRAM config last updated',
  '^\\s*!\\s*Startup-config last updated',
  '^\\s*#?\\s*(Current|Building)\\s+configuration',
  '^\\s*!\\s*(Time|Clock)\\s*:',
  '^\\s*(ntp\\s+clock-period|clock\\s+timezone)',
  '^\\s*!\\s*\\d+\\s+(days?|weeks?|hours?|minutes?|seconds?)\\s+ago',
  '^\\s*!\\s*(Last|Previous)\\s+(login|reboot)',
  '^\\s*#\\s*(System|Boot|Config)\\s+(time|uptime)',
  'uptime\\s+is\\s+',
  '(total\\s+)?(input|output)\\s+(rate|packets|bytes)\\s*[:=]'
];
const MAX_IGNORE_RULES = 30;
const MAX_IGNORE_RULE_LEN = 200;

/** 校验/规范化忽略规则列表：返回 {ok, rules} 或 {ok:false, error}。
 *  规则来自用户输入，逐条编译校验——一条写坏的正则会让整套变更判定失效，宁可整批拒绝并说明是第几条。 */
function normalizeIgnoreRules(list) {
  const arr = Array.isArray(list) ? list : [];
  if (arr.length > MAX_IGNORE_RULES) return { ok: false, error: '忽略规则最多 ' + MAX_IGNORE_RULES + ' 条' };
  const rules = [];
  const seen = new Set();
  for (let i = 0; i < arr.length; i++) {
    const raw = String(arr[i] == null ? '' : arr[i]);
    if (!raw.trim()) continue;
    if (raw.length > MAX_IGNORE_RULE_LEN) return { ok: false, error: '第 ' + (i + 1) + ' 条规则超过 ' + MAX_IGNORE_RULE_LEN + ' 字符' };
    if (/[\u0000-\u001f\u007f]/.test(raw)) return { ok: false, error: '第 ' + (i + 1) + ' 条规则含控制字符' };
    // 灾难性回溯静态过滤（与 monitor.compileComplianceRules / util.cleanComplianceRules 同口径）：
    // 忽略规则由 applyIgnoreRules 在主进程**同步逐行**执行，没有任何工作线程/超时兜底——
    // 一条 (a+)+$ 就能在配置备份时挂死主进程（UI/IPC/监控全部停摆）。宁可整批拒绝并指明第几条。
    if (/\([^()]*[+*?{|][^()]*\)[+*{]/.test(raw)) return { ok: false, error: '第 ' + (i + 1) + ' 条规则疑似灾难性回溯（嵌套量词），请改写为线性模式' };
    if ((raw.match(/\.\s*[+*]/g) || []).length >= 3) return { ok: false, error: '第 ' + (i + 1) + ' 条规则疑似灾难性回溯（链式 .* / .+），请改写为线性模式' };
    try { new RegExp(raw, 'i'); } catch (e) { return { ok: false, error: '第 ' + (i + 1) + ' 条正则无法编译：' + ((e && e.message) || e) }; }
    if (seen.has(raw)) continue;   // 重复规则无意义，静默去重（不算错误）
    seen.add(raw);
    rules.push(raw);
  }
  return { ok: true, rules };
}

/** 按忽略规则过滤配置文本（命中规则的行整行丢弃）。rules 为空即原样返回 */
function applyIgnoreRules(text, rules) {
  const src = String(text == null ? '' : text).replace(/\r\n/g, '\n');
  const list = (Array.isArray(rules) ? rules : []).map(r => (r instanceof RegExp ? r : new RegExp(String(r), 'i')));
  if (!list.length) return src;
  // 单行限长：设备 banner/压缩异常可能产生超长行，逐行同步正则的代价随行长非线性上升；
  // 判定只用截断后的行，返回仍是原文（过滤只决定取舍，不改变内容）。
  const cap = (line) => (line.length > 10000 ? line.slice(0, 10000) : line);
  return src.split('\n').filter(line => { const t = cap(line); return !list.some(re => { try { return re.test(t); } catch (e) { return false; } }); }).join('\n');
}

/** 过滤后两份配置是否等价（「无变化不新增备份」必须用过滤后的口径，否则时钟行一变就多一份文件）。
 *  末尾空白需归一：设备把易变注释追加在**最后一行**时，该行被过滤后会留下一个尾部换行，
 *  与上一份（没有该注释）逐字节比较就成了「有变化」→ 每次备份都多存一份，滚动窗被挤掉。 */
function sameAfterIgnore(aText, bText, rules) {
  const norm = (t) => applyIgnoreRules(t, rules).replace(/[\s\uFEFF]+$/, '');
  return norm(aText) === norm(bText);
}

/** 文件名/目录名安全化（与 monitor.js 一致）：白名单外的字符替换外，剔除穿越成分与首尾点号 */
function sanitizeFilename(s) {
  let out = String(s == null ? '' : s);
  out = out.replace(/[\\/:*?"<>|\u0000-\u001f\u007f]/g, '_').trim();
  out = out.replace(/\.\./g, '_').replace(/^\.+/, '').replace(/[. ]+$/, '');
  if (!out) out = 'device';
  // Windows 保留设备名（CON/NUL/COM1…）：判定看首个圆点前的词干（con.a.b 同样保留），
  // 写入会静默失败，前缀下划线规避（与 monitor.js/backup-store 口径一致）
  if (/^(con|prn|aux|nul|clock\$|com[1-9]|lpt[1-9])(?:\.|$)/i.test(out)) out = '_' + out;
  if (out.length > 60) out = out.slice(0, 60);
  return out;
}

const pad2 = (n) => String(n).padStart(2, '0');
function ts(d) {
  d = d || new Date();
  return d.getFullYear() + pad2(d.getMonth() + 1) + pad2(d.getDate())
    + '_' + pad2(d.getHours()) + pad2(d.getMinutes()) + pad2(d.getSeconds());
}

class ConfigBackupStore {
  /** @param {string} baseDir 备份库根目录
   *  @param {object} [opts] { maxTotalBytes } 全库字节配额（默认 2GB；超限时先跨设备淘汰最旧备份，
   *    仍不够则如实拒绝保存——磁盘满是比「每主机保留 N 份」更硬的约束） */
  constructor(baseDir, opts) {
    this.baseDir = baseDir;
    opts = opts || {};
    this.quota = new DiskQuota({ maxBytes: opts.maxTotalBytes > 0 ? opts.maxTotalBytes : DEFAULT_QUOTA_BYTES });
    // 启动实扫校准；此后 save/remove/trim 增量记账。生产入口推迟到下一个事件循环（deferScan），
    // 避免上千份配置的同步遍历卡住窗口首帧；未校准期间记账从 0 起，写满前每个 save 会按需再扫一次。
    if (opts.deferScan) setImmediate(() => { try { this.quota.scan(this.baseDir); } catch (e) { /* ignore */ } });
    else this.quota.scan(baseDir);
  }

  _hostDir(device, host) {
    // 纵深兜底：清洗后的最终路径必须仍落在库内，否则回退库内占位目录，杜绝任何残留穿越面
    const dir = path.resolve(this.baseDir, sanitizeFilename(device), sanitizeFilename(host));
    const base = path.resolve(this.baseDir) + path.sep;
    return dir.startsWith(base) ? dir : path.resolve(this.baseDir, '_', 'device');
  }

  static validName(name) {
    return NAME_RE.test(String(name || ''));
  }

  /** 保存一份配置备份。返回 {ok:true, name, first, prev} 或 {ok:false, error}
   *  first: 是否该设备(主机)的第一份备份；prev: 上一次备份文件名（无则 null） */
  save(device, host, content) {
    content = String(content == null ? '' : content);
    if (!content.trim()) return { ok: false, error: '备份内容为空' };
    if (Buffer.byteLength(content, 'utf8') > MAX_BYTES) return { ok: false, error: '备份内容过大（超过 8MB）' };
    const dir = this._hostDir(device, host);
    // 纵深：设备/主机目录若已被同机攻击者替换为符号链接，写入会跟随链接落到任意位置（读路径已查，写路径补齐）
    const devDir = path.resolve(this.baseDir, sanitizeFilename(device));
    for (const d of [devDir, dir]) {
      try { if (fs.lstatSync(d).isSymbolicLink()) return { ok: false, error: '备份目录异常（符号链接）' }; }
      catch (e) { /* 不存在则照常创建 */ }
    }
    let tmpPath = '';
    try {
      // 全库字节配额：超限时先跨设备淘汰最旧备份腾空间，仍不够则如实拒绝（不静默丢这份备份）
      const bytes = Buffer.byteLength(content, 'utf8');
      if (bytes > this.quota.maxBytes) {
        return { ok: false, error: '单份备份（' + Math.round(bytes / 1024) + 'KB）超过备份库配额上限（' + Math.round(this.quota.maxBytes / 1024 / 1024) + 'MB）：请调大配额' };
      }
      // 写入前的最近一份（用于 diff 与 first 判定）必须在淘汰**之前**取：
      // 淘汰可能把它删掉，之后 latest() 为空，diff 退化成「与上次有变化」误报
      const prevBefore = this.latest(device, host);
      const protect = prevBefore ? path.resolve(dir, prevBefore) : '';
      // 记账可能因用户在资源管理器删备份、或换过备份目录而偏大：拒绝前先实扫校准一次，
      // 避免「明明有空间却一直拒写」且提示无处可循。
      // 注意 quota.check 成功即记账，这里必须用纯比较判断「是否放不下」，不能先调一次 check 再调一次
      if (this.quota.usedBytes + bytes > this.quota.maxBytes) { try { this.quota.scan(this.baseDir); } catch (e) { /* ignore */ } }
      if (!this.quota.check(bytes)) {
        const need = bytes - (this.quota.maxBytes - this.quota.usedBytes);
        const ev = this._evictOldestGlobal(need, protect);
        if (!this.quota.check(bytes)) {
          return { ok: false, error: '备份库字节配额不足（上限 ' + Math.round(this.quota.maxBytes / 1024 / 1024) + 'MB）：已先淘汰最旧 ' + ev.count + ' 份仍不够，请手动清理备份库，或在 settings.json 调整 configBackupQuotaMB' };
        }
      }
      fs.mkdirSync(dir, { recursive: true });
      let name = 'cfg_' + ts() + '.cfg';
      let seq = 0;
      while (fs.existsSync(path.join(dir, name))) {
        seq++;
        name = 'cfg_' + ts() + '_' + seq + '.cfg';
      }
      tmpPath = path.join(dir, name + '.tmp-' + process.pid + '-' + Date.now() + '-' + Math.random().toString(36).slice(2, 8));
      fs.writeFileSync(tmpPath, content, 'utf8');
      fs.renameSync(tmpPath, path.join(dir, name));
      const trimFailed = this._trim(device, host);
      if (trimFailed.length) console.warn('[config-backup] 滚动清理失败 ' + trimFailed.length + ' 份（' + trimFailed.map(f => f.code).join(',') + '）');
      return { ok: true, name, first: !prevBefore, prev: prevBefore };
    } catch (err) {
      if (tmpPath) { try { fs.unlinkSync(tmpPath); } catch (e) { /* ignore */ } }
      try { this.quota.release(Buffer.byteLength(content, 'utf8')); } catch (e) { /* ignore */ } // 写入失败回滚配额记账
      return { ok: false, error: '备份写入失败：' + ((err && err.message) || err) };
    }
  }

  /** 列出某设备(主机)的全部备份（时间倒序） */
  list(device, host) {
    const dir = this._hostDir(device, host);
    const items = [];
    let names = [];
    try { names = fs.readdirSync(dir); } catch (e) { names = []; }
    for (const name of names) {
      if (!ConfigBackupStore.validName(name)) continue;
      const full = path.join(dir, name);
      let st;
      try { st = fs.lstatSync(full); } catch (e) { continue; }
      if (!st.isFile() || st.isSymbolicLink()) continue;
      items.push({ name, time: st.mtimeMs, size: st.size });
    }
    items.sort((a, b) => (b.time - a.time) || (a.name < b.name ? 1 : -1));
    return { ok: true, items };
  }

  /** 读取一份备份内容 */
  read(device, host, name) {
    if (!ConfigBackupStore.validName(name)) return { ok: false, error: '非法的备份文件名' };
    const full = path.join(this._hostDir(device, host), name);
    if (!full.startsWith(this._hostDir(device, host) + path.sep)) return { ok: false, error: '非法的备份文件名' }; // 边界终判（name 已过 NAME_RE 白名单，纵深）
    try {
      const st = fs.lstatSync(full);
      if (!st.isFile() || st.isSymbolicLink()) return { ok: false, error: '备份不存在或读取失败' };
      if (st.size > MAX_BYTES) return { ok: false, error: '备份文件过大' };
      return { ok: true, content: fs.readFileSync(full, 'utf8') };
    } catch (err) {
      return { ok: false, error: '备份不存在或读取失败' };
    }
  }

  /** 删除一份备份 */
  remove(device, host, name) {
    if (!ConfigBackupStore.validName(name)) return { ok: false, error: '非法的备份文件名' };
    try {
      const full = path.join(this._hostDir(device, host), name);
      let size = 0;
      try { size = fs.lstatSync(full).size || 0; } catch (e) { /* 取不到按 0 释放记账 */ }
      fs.unlinkSync(full);
      this.quota.release(size);
      return { ok: true, removed: 1 };
    } catch (err) {
      // 如实区分「不存在」与真实失败（占用/权限等谎报会误导排查）
      if (err && err.code === 'ENOENT') return { ok: false, error: '备份不存在' };
      return { ok: false, error: '删除失败：' + ((err && err.code) || '') + ((err && err.message) || err || '') };
    }
  }

  /** 最近一份备份文件名（无则 null） */
  latest(device, host) {
    const items = this.list(device, host).items || [];
    return items.length ? items[0].name : null;
  }

  /** 汇总全部有备份的设备(主机) */
  hosts() {
    const out = [];
    let devNames = [];
    try { devNames = fs.readdirSync(this.baseDir); } catch (e) { devNames = []; }
    for (const dev of devNames) {
      const devDir = path.join(this.baseDir, dev);
      let st;
      try { st = fs.lstatSync(devDir); } catch (e) { continue; }
      if (!st.isDirectory() || st.isSymbolicLink()) continue;
      let hosts = [];
      try { hosts = fs.readdirSync(devDir); } catch (e) { hosts = []; }
      for (const h of hosts) {
        const hDir = path.join(devDir, h);
        try { st = fs.lstatSync(hDir); } catch (e) { continue; }
        if (!st.isDirectory() || st.isSymbolicLink()) continue;
        const items = this.list(dev, h).items || [];
        if (items.length) out.push({ device: dev, host: h, count: items.length, lastAt: items[0].time, last: items[0].name });
      }
    }
    out.sort((a, b) => (b.lastAt - a.lastAt) || (a.device < b.device ? -1 : 1));
    return { ok: true, items: out };
  }

  /** 对比两份备份，返回 {ok, added, removed, changed, hunks}
   *  hunks: [{type:'ctx'|'change', lines:[{type:'ctx'|'del'|'add', aNo, bNo, text}]}] */
  diff(device, host, nameA, nameB) {
    const ra = this.read(device, host, nameA);
    const rb = this.read(device, host, nameB);
    if (!ra.ok || !rb.ok) return { ok: false, error: '读取备份失败：' + ((ra.error || rb.error) || '') };
    return ConfigBackupStore.diffLines(ra.content, rb.content);
  }

  /** 文本行 diff：a 为旧文本，b 为新文本（a→b：add 为新出现行，del 为被删除行） */
  static diffLines(aText, bText) {
    const a = String(aText == null ? '' : aText).replace(/\r\n/g, '\n').split('\n');
    const b = String(bText == null ? '' : bText).replace(/\r\n/g, '\n').split('\n');
    if (!a.length && !b.length) return { ok: true, added: 0, removed: 0, changed: false, hunks: [] };
    if (!a.length) {
      return { ok: true, added: b.length, removed: 0, changed: true,
        hunks: [{ type: 'change', lines: b.map((t, i) => ({ type: 'add', bNo: i + 1, text: t })) }] };
    }
    if (!b.length) {
      return { ok: true, added: 0, removed: a.length, changed: true,
        hunks: [{ type: 'change', lines: a.map((t, i) => ({ type: 'del', aNo: i + 1, text: t })) }] };
    }
    // 公共前缀/后缀裁剪，中间做 LCS（计算量超限退化为整段删+增）
    let pre = 0;
    while (pre < a.length && pre < b.length && a[pre] === b[pre]) pre++;
    let suf = 0;
    while (suf < a.length - pre && suf < b.length - pre && a[a.length - 1 - suf] === b[b.length - 1 - suf]) suf++;
    const am = a.slice(pre, a.length - suf);
    const bm = b.slice(pre, b.length - suf);
    if (!am.length && !bm.length) {
      return { ok: true, added: 0, removed: 0, changed: false,
        hunks: [{ type: 'ctx', lines: a.map((t, i) => ({ type: 'ctx', aNo: i + 1, bNo: i + 1, text: t })) }] };
    }
    const n = am.length, m = bm.length;
    let delIdx = [], addIdx = [];
    if (n * m <= 4 * 1000 * 1000) {
      const dp = new Uint32Array((n + 1) * (m + 1));
      for (let i = 1; i <= n; i++) {
        for (let j = 1; j <= m; j++) {
          dp[i * (m + 1) + j] = am[i - 1] === bm[j - 1]
            ? dp[(i - 1) * (m + 1) + (j - 1)] + 1
            : Math.max(dp[(i - 1) * (m + 1) + j], dp[i * (m + 1) + (j - 1)]);
        }
      }
      let i = n, j = m;
      const del = [], add = [];
      while (i > 0 && j > 0) {
        if (am[i - 1] === bm[j - 1]) { i--; j--; }
        else if (dp[(i - 1) * (m + 1) + j] >= dp[i * (m + 1) + (j - 1)]) { del.push(i - 1); i--; }
        else { add.push(j - 1); j--; }
      }
      while (i > 0) { del.push(i - 1); i--; }
      while (j > 0) { add.push(j - 1); j--; }
      del.reverse(); add.reverse();
      delIdx = del; addIdx = add;
    } else {
      delIdx = am.map((_, i) => i);
      addIdx = bm.map((_, j) => j);
    }
    const delSet = new Set(delIdx), addSet = new Set(addIdx);
    const hunks = [];
    const emitRun = () => {
      let i = 0, j = 0;
      while (i < n || j < m) {
        const isDel = i < n && delSet.has(i);
        const isAdd = j < m && addSet.has(j);
        if (isDel || isAdd) {
          const grp = [];
          while (i < n && delSet.has(i)) { grp.push({ type: 'del', aNo: pre + i + 1, text: am[i] }); i++; }
          while (j < m && addSet.has(j)) { grp.push({ type: 'add', bNo: pre + j + 1, text: bm[j] }); j++; }
          hunks.push({ type: 'change', lines: grp });
          continue;
        }
        const run = [];
        while (i < n && j < m && !delSet.has(i) && !addSet.has(j)) {
          run.push({ type: 'ctx', aNo: pre + i + 1, bNo: pre + j + 1, text: am[i] });
          i++; j++;
        }
        if (run.length) hunks.push({ type: 'ctx', lines: run });
      }
    };
    emitRun();
    let added = 0, removed = 0;
    for (const h of hunks) for (const ln of h.lines) {
      if (ln.type === 'add') added++;
      else if (ln.type === 'del') removed++;
    }
    return { ok: true, added, removed, changed: added + removed > 0, hunks };
  }

  /** 带忽略规则的配置 diff：先按规则过滤噪声行，再走同一套行级 diff。
   *  返回 {ok, added, removed, changed, hunks, summary, ignoredRules} */
  static diffConfigText(aText, bText, rules) {
    const norm = normalizeIgnoreRules(rules);
    const use = norm.ok ? norm.rules : [];
    const d = ConfigBackupStore.diffLines(applyIgnoreRules(aText, use), applyIgnoreRules(bText, use));
    if (!d.ok) return d;
    d.summary = ConfigBackupStore.summarizeDiff(d);
    d.ignoredRules = use.length;
    return d;
  }

  /** 变更摘要（一行文字，供事件时间线与系统通知）：列出少量具体变更行，便于一眼看出「变了什么」 */
  static summarizeDiff(diff, maxChars) {
    const max = Math.max(60, Math.min(600, parseInt(maxChars, 10) || 220));
    if (!diff || !diff.changed) return '';
    const adds = [], dels = [];
    let more = 0;
    for (const h of (diff.hunks || [])) {
      for (const ln of (h.lines || [])) {
        const t = String(ln.text == null ? '' : ln.text).trim();
        if (!t) continue;
        if (ln.type === 'add') { if (adds.length < 4) adds.push(t); else more++; }
        else if (ln.type === 'del') { if (dels.length < 4) dels.push(t); else more++; }
      }
    }
    const parts = [];
    for (const a of adds) parts.push('+ ' + a);
    for (const d of dels) parts.push('- ' + d);
    let s = parts.join('；');
    if (more > 0) s += '…（另有 ' + more + ' 行变化）';
    if (s.length > max) s = s.slice(0, max - 1) + '…';
    return s;
  }

  /** 滚动清理：每台设备仅保留最新 keep 份。返回删除失败的 [{name, code}]（主线程可据此告警） */
  _trim(device, host, keep) {
    keep = Math.floor(Number(keep));
    if (!(keep >= 1)) keep = MAX_KEEP;
    keep = Math.min(keep, MAX_KEEP);
    const items = this.list(device, host).items || [];
    const failed = [];
    for (const it of items.slice(keep)) {
      try { fs.unlinkSync(path.join(this._hostDir(device, host), it.name)); this.quota.release(it.size || 0); }
      catch (err) { failed.push({ name: it.name, code: (err && err.code) || String(err) }); }
    }
    return failed;
  }

  /** 全库淘汰最旧备份（跨设备/主机，按文件名字典序=时间戳序），直到释放 needBytes 或删完。
   *  protectPath：本次写入设备的上一份备份（绝对路径）——不参与淘汰，否则 diff 基线被删、
   *  变更判定退化为「有变化」。返回 {count, freedBytes}。删除失败跳过该份继续尝试下一份。 */
  _evictOldestGlobal(needBytes, protectPath) {
    const all = [];
    let devs = [];
    try { devs = fs.readdirSync(this.baseDir); } catch (e) { return { count: 0, freedBytes: 0 }; }
    for (const dev of devs) {
      const devDir = path.join(this.baseDir, dev);
      try {
        const ds = fs.lstatSync(devDir);
        if (!ds.isDirectory() || ds.isSymbolicLink()) continue;
      } catch (e) { continue; }
      let hosts = [];
      try { hosts = fs.readdirSync(devDir); } catch (e) { continue; }
      for (const h of hosts) {
        const hd = path.join(devDir, h);
        try {
          const hs = fs.lstatSync(hd);
          if (!hs.isDirectory() || hs.isSymbolicLink()) continue;
        } catch (e) { continue; }
        let names = [];
        try { names = fs.readdirSync(hd); } catch (e) { continue; }
        for (const nm of names) {
          if (!NAME_RE.test(nm)) continue;
          const full = path.join(hd, nm);
          try {
            const st = fs.lstatSync(full);
            if (st.isFile() && !st.isSymbolicLink()) all.push({ full, name: nm, size: st.size });
          } catch (e) { /* 取不到大小的份不参与淘汰 */ }
        }
      }
    }
    all.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
    let freed = 0, count = 0;
    for (const it of all) {
      if (freed >= needBytes) break;
      if (protectPath && path.resolve(it.full) === protectPath) continue;
      try {
        fs.unlinkSync(it.full);
        freed += it.size;
        count++;
        this.quota.release(it.size);
      } catch (e) { /* 单份删除失败继续更旧的下一份 */ }
    }
    return { count, freedBytes: freed };
  }
}

module.exports = {
  ConfigBackupStore, MAX_KEEP, MAX_BYTES, DEFAULT_QUOTA_BYTES,
  DEFAULT_IGNORE_RULES, MAX_IGNORE_RULES,
  normalizeIgnoreRules, applyIgnoreRules, sameAfterIgnore
};
