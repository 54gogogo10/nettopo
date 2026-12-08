/* NetTopo 在线升级器 —— 主进程纯 Node 模块（不依赖 Electron）
 * 升级源：GitHub Releases（54gogogo10/nettopo）。发布约定：
 *   - tag/版本：v1.0.0-<YYYYMMDD><字母>（与 package.json / U.APP_VERSION 同源）
 *   - 资产：便携版 exe（*-portable.exe）+ 同名 .sha256（npm run build 后自动生成）
 * 流程：check（版本比对，仅严格更新才提示）→ download（https 下载 exe 与 .sha256，
 *       字节上限 + 清单大小双重校验）→ verify（SHA256 比对）→ apply（改名-复制-换入：
 *       运行中的 exe 允许改名；PowerShell 辅助进程等本进程退出后启动新版并清理备份）。
 * 安全：仅 https；下载内容必须通过 SHA256 校验才可被 apply；资产文件名白名单清洗后落盘；
 *       版本号解析失败不自动升级（只提供发布页链接）；apply 仅接受本模块下载且已校验的文件。
 * 可在 Node 测试中直接使用（parseVersion / compareVersion / pickAssets / verifySha256File / psQuote）。
 */
'use strict';
const https = require('https');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { spawn } = require('child_process');
const { EventEmitter } = require('events');

// 目录/路径段拼接（平台分隔符；调用点的目录与文件名均来自常量或 sanitizeAssetName 白名单）
const pj = (...segs) => segs.filter(v => v != null && v !== '').join(path.sep);

const MAX_ASSET_BYTES = 400 * 1024 * 1024; // 下载字节数上限（便携版约 90MB，留足余量）
const CHECK_TIMEOUT_MS = 15000;
const DL_IDLE_TIMEOUT_MS = 60 * 1000;

/** 版本字符串 → {major, minor, patch, date, letter}（缺项为 null/空串）。支持
 *  「1.0.0-20260903e」「v1.0.0-20260903e」「1.0.0-20260903」「20260903e」等形态；无法解析返回 null。 */
function parseVersion(v) {
  const s = String(v == null ? '' : v).trim().replace(/^v/i, '');
  const m = s.match(/^(\d+)\.(\d+)\.(\d+)-(\d{8})([a-z])?$/i);
  if (m) return { major: +m[1], minor: +m[2], patch: +m[3], date: +m[4], letter: m[5] ? m[5].toLowerCase() : '' };
  const t = s.match(/^(?:\d+\.\d+\.\d+-)?(\d{8})([a-z])?$/i);
  if (t) return { major: null, minor: null, patch: null, date: +t[1], letter: t[2] ? t[2].toLowerCase() : '' };
  return null;
}

/** 比较版本：a>b 返回 1，a<b 返回 -1，相等 0；任一无法解析返回 null（调用方不得据此自动升级）。
 *  日期优先于字母（字母为发布日内的递增序号）；任一形态缺 semver 段时只比日期+字母。 */
function compareVersion(a, b) {
  const va = parseVersion(a), vb = parseVersion(b);
  if (!va || !vb) return null;
  if (va.major != null && vb.major != null) {
    for (const k of ['major', 'minor', 'patch']) {
      if (va[k] !== vb[k]) return va[k] > vb[k] ? 1 : -1;
    }
  }
  if (va.date !== vb.date) return va.date > vb.date ? 1 : -1;
  if (va.letter !== vb.letter) return va.letter > vb.letter ? 1 : -1;
  return 0;
}

/** 资产文件名安全化（落盘名）：白名单外字符替换 + 剔除穿越成分（与全库清洗口径一致） */
function sanitizeAssetName(name) {
  let out = String(name == null ? '' : name).trim();
  out = out.replace(/[\\/:*?"<>|\u0000-\u001f\u007f]/g, '_');
  out = out.replace(/\.\./g, '_');
  if (out.length > 160) out = out.slice(0, 160);
  return out || 'download.bin';
}

/** 从 release JSON 中挑选升级资产：win32 优先 *-portable.exe（退化唯一 .exe），
 *  linux 取 .AppImage；并找同名 .sha256。返回 { exe, sha|null } 或 null。 */
function pickAssets(release, platform) {
  const assets = (release && Array.isArray(release.assets)) ? release.assets : [];
  const isExe = (n) => /-portable\.exe$/i.test(n) || (platform === 'win32' && /\.exe$/i.test(n));
  const isAppImage = (n) => /\.AppImage$/i.test(n);
  // Release 里可能同时挂有历史版本产物（dist/portable 未清理时整目录上传，见 gen-checksums 的清单生成）：
  // 只按「第一个 -portable.exe」挑会选中旧包，而它的同名 .sha256 天然匹配 → 用户「升级」到旧版本且校验通过。
  // 因此优先挑文件名含 Release tag 版本号的资产（tag 与当前版本已由 check() 做过严格更新比对）。
  const tagVer = String((release && (release.tag_name || release.name)) || '').replace(/^v/i, '');
  let exe = null;
  for (const a of assets) {
    const n = String((a && a.name) || '');
    if (!a || !n || !a.browser_download_url || !a.size) continue;
    if (platform === 'win32' && isExe(n)) {
      const nPortable = /-portable\.exe$/i.test(n);
      const nTag = !!tagVer && n.indexOf(tagVer) >= 0;
      if (!exe) { exe = a; continue; }
      const ePortable = /-portable\.exe$/i.test(exe.name);
      const eTag = !!tagVer && String(exe.name).indexOf(tagVer) >= 0;
      // 优先「版本与 tag 一致」，其次「便携版优先」；两者都相同则保持先到者
      if ((nTag && !eTag) || (nTag === eTag && nPortable && !ePortable)) exe = a;
    } else if (platform === 'linux' && isAppImage(n)) {
      const nTag = !!tagVer && n.indexOf(tagVer) >= 0;
      if (!exe) { exe = a; continue; }
      const eTag = !!tagVer && String(exe.name).indexOf(tagVer) >= 0;
      if (nTag && !eTag) exe = a;
    }
  }
  if (!exe) return null;
  let sha = null;
  for (const a of assets) {
    if (a && String(a.name || '') === String(exe.name) + '.sha256') { sha = a; break; }
  }
  return { exe, sha };
}

/** 校验下载文件与 .sha256 清单（清单取首个 64 位十六进制 token）。任一步失败返回 {ok:false,error} */
function verifySha256File(file, shaFile) {
  return new Promise((resolve) => {
    let expected = '';
    try {
      const raw = fs.readFileSync(shaFile, 'utf8');
      const m = raw.match(/\b([0-9a-fA-F]{64})\b/);
      if (!m) return resolve({ ok: false, error: 'SHA256 清单格式无效' });
      expected = m[1].toLowerCase();
    } catch (e) { return resolve({ ok: false, error: 'SHA256 清单读取失败' }); }
    const hash = crypto.createHash('sha256');
    const stream = fs.createReadStream(file);
    stream.on('data', (d) => hash.update(d));
    stream.on('error', () => resolve({ ok: false, error: '升级包读取失败' }));
    stream.on('end', () => {
      const actual = hash.digest('hex');
      const ok = actual.length === expected.length && crypto.timingSafeEqual(Buffer.from(actual), Buffer.from(expected));
      resolve(ok ? { ok: true, sha256: actual } : { ok: false, error: 'SHA256 校验不符（下载不完整或被篡改）' });
    });
  });
}

/** PowerShell 单引号字面量转义（路径进 PS 命令行用） */
function psQuote(s) {
  return "'" + String(s == null ? '' : s).replace(/'/g, "''") + "'";
}

/** 启动新版的重试段：换入完成即启动可能撞上杀软对新包的实时扫描（创建进程被拒），
 *  首试延后 2s、失败每秒重试，最多 10 次。 */
function _psStartRetry(exePath) {
  return [
    'Start-Sleep -Seconds 2',
    '$started = $false',
    'foreach ($j in 1..10) {',
    '  try { Start-Process -FilePath ' + psQuote(exePath) + ' -ErrorAction Stop; $started = $true; break }',
    '  catch { Start-Sleep -Seconds 1 }',
    '}'
  ];
}

/** 拼装「改名换入」辅助脚本（apply 快路径：运行中 exe 已改名成功，新 exe 已复制回原路径）。
 *  等待方式为轮询旧映像文件锁：不用 Wait-Process——目标进程退出后 PID 可能被系统立即复用，
 *  Wait-Process 会一直等错对象（真机实测挂死）；旧 exe 运行中其映像文件无法以读写独占打开，
 *  退出即解锁，天然覆盖「主进程 + 便携启动器」全部退出时机。 */
function buildRestartScript(exePath, oldPath) {
  return [
    '$ErrorActionPreference = "SilentlyContinue"',
    '$ready = $false',
    'foreach ($i in 1..360) {',
    '  try {',
    '    $fs = [System.IO.File]::Open(' + psQuote(oldPath) + ", 'Open', 'ReadWrite', 'None'); $fs.Close(); $ready = $true; break",
    '  } catch { Start-Sleep -Milliseconds 500 }',
    '}',
    'if ($ready) {',
    ..._psStartRetry(exePath),
    '  Start-Sleep -Seconds 8',
    // 只有新版真的起来了才删旧版备份：杀软/权限/依赖导致启动全失败时，旧 exe 是唯一可回滚资产，
    // 无条件删除会让用户既没有运行中的程序、也没有旧版可恢复（此前正是无条件 Remove-Item）。
    '  if ($started) { Remove-Item -LiteralPath ' + psQuote(oldPath) + ' -Force }',
    '  else { Write-Output ("新版启动失败，已保留旧版本供回滚：" + ' + psQuote(oldPath) + ') }',
    '}'
  ].join('\n');
}

/** 拼装「退出后换入」辅助脚本（apply 慢路径：运行中的便携版启动器锁住自身映像无法改名，
 *  新包已预置为同目录 .new-<ts>）。换入前先轮询**双文件独占预检**（.new 包可能正被杀软
 *  实时扫描长时间锁住；原路径被运行中的应用锁住）：两者都能独占打开才执行两次 Move
 *  （旧版先入 oldPath 保留回退）→ 启动新版 → 清理备份。3 分钟超时则放弃并清理预置包，
 *  旧版原样保留。 */
function buildSwapScript(exePath, newPath, oldPath) {
  return [
    '$ErrorActionPreference = "SilentlyContinue"',
    '$ready = $false',
    'foreach ($i in 1..360) {',
    '  $ok = $false',
    '  try {',
    '    $fs1 = [System.IO.File]::Open(' + psQuote(newPath) + ", 'Open', 'ReadWrite', 'None'); $fs1.Close()",
    '    $fs2 = [System.IO.File]::Open(' + psQuote(exePath) + ", 'Open', 'ReadWrite', 'None'); $fs2.Close()",
    '    $ok = $true',
    '  } catch { Start-Sleep -Milliseconds 500 }',
    '  if ($ok) { $ready = $true; break }',
    '}',
    'if ($ready) {',
    '  Move-Item -LiteralPath ' + psQuote(exePath) + ' -Destination ' + psQuote(oldPath) + ' -Force -ErrorAction Stop',
    '  try {',
    '    Move-Item -LiteralPath ' + psQuote(newPath) + ' -Destination ' + psQuote(exePath) + ' -Force -ErrorAction Stop',
    '  } catch {',
    '    Move-Item -LiteralPath ' + psQuote(oldPath) + ' -Destination ' + psQuote(exePath) + ' -Force -ErrorAction SilentlyContinue',
    '  }',
    ..._psStartRetry(exePath),
    '  Start-Sleep -Seconds 8',
    // 同 restart 脚本：启动失败时保留旧版备份（可人工改名回滚），不静默删除
    '  if ($started) { Remove-Item -LiteralPath ' + psQuote(oldPath) + ' -Force -ErrorAction SilentlyContinue }',
    '  else { Write-Output ("新版启动失败，已保留旧版本供回滚：" + ' + psQuote(oldPath) + ') }',
    '} else {',
    '  Remove-Item -LiteralPath ' + psQuote(newPath) + ' -Force -ErrorAction SilentlyContinue',
    '}'
  ].join('\n');
}

class Updater extends EventEmitter {
  /** @param opts { repo, currentVersion, platform, updateDir, exePath, isPackaged } */
  constructor(opts) {
    super();
    opts = opts || {};
    this.repo = String(opts.repo || '54gogogo10/nettopo');
    this.currentVersion = String(opts.currentVersion || '');
    this.platform = String(opts.platform || process.platform);
    this.updateDir = String(opts.updateDir || pj(require('os').tmpdir(), 'nettopo-updates'));
    this.exePath = opts.exePath || process.execPath;
    this.isPackaged = !!opts.isPackaged;
    this.state = 'idle';
    this.pendingFile = null; // 已下载且通过校验的升级包路径（apply 只接受它）
    this.pendingShaFile = null; // 下载时通过校验的 .sha256 清单路径（apply 换入前复验用）
    this._dlAbort = null;
  }

  _setState(s, extra) {
    this.state = s;
    this.emit('status', Object.assign({ state: s }, extra || {}));
  }

  /** 中止进行中的下载（升级包可达数百 MB）：销毁请求后 _download 落入 catch 分支，
   *  残留文件与状态回 idle 由 downloadAndVerify 统一处理。非下载态调用无害返回。 */
  cancel() {
    if (this.state !== 'downloading') return { ok: false, error: '当前没有进行中的下载' };
    try { if (this._dlAbort) this._dlAbort(); } catch (e) { /* ignore */ }
    return { ok: true };
  }

  /** 检查更新。返回 {ok, update, current, latest?{version,notes,url}, reason?, error?} */
  async check() {
    if (this.state === 'downloading') return { ok: false, error: '正在下载升级包' };
    this._setState('checking');
    try {
      const rel = await this._fetchRelease();
      const tag = String(rel.tag_name || rel.name || '');
      const cmp = compareVersion(this.currentVersion, tag);
      const latest = {
        version: tag.replace(/^v/i, '') || tag,
        tag,
        notes: String(rel.body || '').slice(0, 4000),
        url: String(rel.html_url || ('https://github.com/' + this.repo + '/releases'))
      };
      if (cmp === null) {
        this._setState('idle');
        return { ok: true, update: false, reason: 'version-format', current: this.currentVersion, latest, error: '无法比对版本号，请到发布页手动确认' };
      }
      if (cmp >= 0) {
        this._setState('idle');
        return { ok: true, update: false, reason: 'up-to-date', current: this.currentVersion, latest };
      }
      // 有更新：确认平台资产存在（缺资产只提示去发布页）
      const picked = pickAssets(rel, this.platform);
      this._setState('idle');
      return {
        ok: true, update: true, reason: picked ? 'asset' : 'no-asset',
        current: this.currentVersion, latest,
        assets: picked ? { exe: picked.exe, sha: picked.sha } : null
      };
    } catch (e) {
      this._setState('idle');
      return { ok: false, error: '检查更新失败：' + String((e && e.message) || e) };
    }
  }

  /** GitHub releases/latest（15s 超时；非 200 抛错） */
  _fetchRelease() {
    return new Promise((resolve, reject) => {
      const req = https.request({
        hostname: 'api.github.com',
        path: '/repos/' + this.repo + '/releases/latest',
        method: 'GET',
        headers: {
          'User-Agent': 'NetTopo-Updater',
          'Accept': 'application/vnd.github+json'
        }
      }, (res) => {
        const chunks = [];
        let size = 0;
        res.on('data', (d) => { size += d.length; if (size > 2 * 1024 * 1024) { req.destroy(); reject(new Error('响应过大')); } chunks.push(d); });
        res.on('end', () => {
          if (res.statusCode === 404) return reject(new Error('发布页暂无正式版本（releases/latest 不存在）'));
          if (res.statusCode === 403) return reject(new Error('访问被限流，请稍后再试'));
          if (res.statusCode !== 200) return reject(new Error('HTTP ' + res.statusCode));
          try { resolve(JSON.parse(Buffer.concat(chunks).toString('utf8'))); }
          catch (e) { reject(new Error('响应解析失败')); }
        });
      });
      req.setTimeout(CHECK_TIMEOUT_MS, () => { req.destroy(); reject(new Error('请求超时')); });
      req.on('error', (e) => reject(new Error('网络错误：' + e.message)));
      req.end();
    });
  }

  /** 下载升级包 + .sha256 并校验。成功后 this.pendingFile 就绪，返回 {ok, file, sha256}。
   *  info: { exe, sha|null }（来自 check 的 assets）。 */
  async downloadAndVerify(info) {
    if (!info || !info.exe || !info.exe.browser_download_url) return { ok: false, error: '缺少下载信息' };
    if (this.state === 'downloading') return { ok: false, error: '已在下载中' };
    try { fs.mkdirSync(this.updateDir, { recursive: true }); } catch (e) { /* ignore */ }
    const exeName = sanitizeAssetName(info.exe.name);
    const dest = pj(this.updateDir, exeName);
    // 旧版本升级包清道夫：升级文件名带版本号不互相覆盖，apply 成功/放弃后无人清理，
    // userData/updates 每个历史版本累积 ~90MB。下载新包前清掉本次两份之外的残留
    try {
      const keep = new Set([dest, dest + '.sha256']);
      for (const f of fs.readdirSync(this.updateDir)) {
        if (keep.has(pj(this.updateDir, f))) continue;
        try { fs.unlinkSync(pj(this.updateDir, f)); } catch (e2) { /* 占用中忽略 */ }
      }
    } catch (e) { /* 目录不存在等忽略 */ }
    this._setState('downloading', { name: exeName });
    // 失败/中止统一清理：exe 与 .sha256 清单都不残留（反复失败的升级不再在 updates/ 累积孤儿文件）
    let shaFile = null;
    const cleanup = () => { try { fs.unlinkSync(dest); } catch (e) { /* ignore */ } if (shaFile) { try { fs.unlinkSync(shaFile); } catch (e) { /* ignore */ } } };
    // 状态机收尾统一走 finally：此前各失败分支直接 return，state 永远停在 downloading →
    // check() 恒答「正在下载升级包」、downloadAndVerify 恒答「已在下载中」，升级功能直到重启应用
    // 才恢复；缺少 SHA256 清单那条分支还漏了 cleanup，残留已下载的 exe。
    let done = false;
    try {
      const total = Math.max(0, Math.floor(Number(info.exe.size) || 0));
      if (total > MAX_ASSET_BYTES) return { ok: false, error: '升级包超出大小上限' };
      const got = await this._download(info.exe.browser_download_url, dest, total);
      if (got !== total && total > 0) return { ok: false, error: '下载不完整（' + got + '/' + total + ' 字节）' };
      if (info.sha && info.sha.browser_download_url) {
        shaFile = dest + '.sha256';
        const shaTotal = Math.max(0, Math.floor(Number(info.sha.size) || 0));
        if (shaTotal > 64 * 1024) return { ok: false, error: 'SHA256 清单异常' };
        const shaGot = await this._download(info.sha.browser_download_url, shaFile, shaTotal);
        if (shaGot === 0) return { ok: false, error: 'SHA256 清单下载失败' };
      }
      if (!shaFile) return { ok: false, error: '发布缺少 SHA256 清单，已取消升级（请到发布页手动下载）' };
      const v = await verifySha256File(dest, shaFile);
      if (!v.ok) return { ok: false, error: v.error };
      this.pendingFile = dest;
      this.pendingShaFile = shaFile;
      done = true;                                  // 成功：保留 exe 与清单，交由 apply 使用
      this._setState('verified', { file: dest });
      return { ok: true, file: dest, sha256: v.sha256 };
    } catch (e) {
      return { ok: false, error: '下载失败：' + String((e && e.message) || e) };
    } finally {
      if (!done) { cleanup(); this._setState('idle'); }
    }
  }

  /** https 下载（跟随 ≤5 次重定向）到 dest；返回实际字节数。进度经 emit('progress')。 */
  _download(url, dest, total) {
    return new Promise((resolve, reject) => {
      let redirects = 0;
      const go = (u) => {
        const req = https.get(u, { headers: { 'User-Agent': 'NetTopo-Updater' } }, (res) => {
          if ([301, 302, 307, 308].includes(res.statusCode) && res.headers.location) {
            res.resume();
            if (++redirects > 5) return reject(new Error('重定向次数过多'));
            // 重定向发生在响应回调内：https.get 对非 https 地址会同步抛 ERR_INVALID_PROTOCOL，
            // 此处未捕获会变成 uncaughtException 且 Promise 永不落定——先校验再跟随
            let next;
            try {
              next = new URL(res.headers.location, u);
              if (next.protocol !== 'https:') return reject(new Error('重定向到非 HTTPS 地址，已取消'));
            } catch (e2) { return reject(new Error('重定向地址无效')); }
            return go(next.href);
          }
          if (res.statusCode !== 200) { res.resume(); return reject(new Error('HTTP ' + res.statusCode)); }
          const len = parseInt(res.headers['content-length'], 10);
          if (Number.isFinite(len) && len > MAX_ASSET_BYTES) { res.resume(); return reject(new Error('文件超出大小上限')); }
          const out = fs.createWriteStream(dest, { flags: 'w' });
          let received = 0, lastEmit = 0, failed = false;
          const fail = (err) => { if (failed) return; failed = true; try { out.destroy(); } catch (e) { /* ignore */ } try { fs.unlinkSync(dest); } catch (e2) { /* ignore */ } req.destroy(); reject(err); };
          res.on('data', (d) => {
            received += d.length;
            if (received > MAX_ASSET_BYTES) { fail(new Error('文件超出大小上限')); return; }
            const now = Date.now();
            if (now - lastEmit > 200 || received === len) { lastEmit = now; this.emit('progress', { received, total: Number.isFinite(len) ? len : total }); }
          });
          res.pipe(out);
          res.on('error', () => fail(new Error('下载中断')));
          res.on('aborted', () => fail(new Error('下载中断')));
          out.on('error', () => fail(new Error('写入失败')));
          out.on('finish', () => { if (!failed) resolve(received); });
        });
        req.setTimeout(DL_IDLE_TIMEOUT_MS, () => { req.destroy(); reject(new Error('下载超时')); });
        req.on('error', (e) => reject(new Error('网络错误：' + e.message)));
        this._dlAbort = () => { try { req.destroy(); } catch (e) { /* ignore */ } };
      };
      go(url);
    });
  }

  /** 应用升级（仅限本模块下载且已通过校验的包）。
   *  快路径：运行中 exe 允许改名（win-unpacked 等普通映像）→ 旧 exe 改名 .old-<stamp>，
   *  新 exe 复制回原路径，辅助 PowerShell 等本进程退出后启动新版并清理备份。
   *  慢路径：改名失败（便携版启动器锁住自身映像，EBUSY）→ 新 exe 预置为同目录 .new-<stamp>，
   *  辅助脚本等本进程退出、启动器随之退出后轮询文件锁，旧版移到 .old、新版换入原路径并启动。
   *  返回 {ok, restart:true, warn?} 或 {ok:false, manual:true}（目标目录不可写时降级手动安装）。 */
  apply() {
    if (!this.isPackaged) return { ok: false, error: '开发环境不支持在线升级（npm start）', manual: false };
    if (!this.pendingFile || !fs.existsSync(this.pendingFile)) return { ok: false, error: '尚未下载升级包', manual: false };
    if (this.platform !== 'win32') return { ok: false, error: '当前平台请到发布页手动下载', manual: true };
    const exePath = this.exePath;
    if (!exePath || !fs.existsSync(exePath)) return { ok: false, error: '未找到当前程序文件', manual: true };
    // 重入守卫：两次并发 apply 都会通过 await 复验交错点，各自跑一轮「改名旧 exe → 复制新 exe →
    // 启动辅助脚本」，产生两个新版进程与双份 .old/.new 清理路径的竞态——进行中直接拒绝
    if (this._applying) return { ok: false, error: '升级正在进行中', manual: false };
    this._applying = true;
    const done = (r) => { this._applying = false; return r; };
    // 换入前复验：updates 目录在 userData 下（同用户可写），下载验证与 apply 之间升级包可能被
    // 同权限进程替换（二阶攻击）。此前只查存在性即换入——现在对照下载时通过校验的清单再验一次
    return this._reverifyThenApply(exePath).then(done, (e) => { throw done(e); });
  }

  /** apply 的复验 + 换入（拆出以便 await 校验 Promise，对外语义不变） */
  async _reverifyThenApply(exePath) {
    if (!this.pendingShaFile || !fs.existsSync(this.pendingShaFile)) {
      return { ok: false, error: '升级校验清单缺失，请重新下载升级包', manual: false };
    }
    const rv = await verifySha256File(this.pendingFile, this.pendingShaFile);
    if (!rv.ok) {
      // 复验不符：作废待应用状态并清理两份残留，防止下次 apply 继续使用可疑文件
      const badFile = this.pendingFile;
      this.pendingFile = null; this.pendingShaFile = null;
      try { if (badFile) fs.unlinkSync(badFile); } catch (e) { /* ignore */ }
      this._setState('idle');
      return { ok: false, error: '升级包复验失败（下载后可能已被篡改），请重新下载：' + rv.error, manual: false };
    }
    const stamp = Date.now();
    const oldPath = exePath + '.old-' + stamp;
    const newPath = exePath + '.new-' + stamp;
    // 先把新包完整复制到同目录 .new（不触碰运行中的 exe）：复制中途崩溃/断电最多留下半个 .new，
    // 旧 exe 与安装位置保持完好。旧快路径直接 copyFileSync 覆盖原路径，中途失败会留下无法启动的截断 exe。
    try {
      fs.copyFileSync(this.pendingFile, newPath);
    } catch (e) {
      return { ok: false, error: '程序目录不可写（' + String((e && e.code) || e) + '），请到发布页手动安装', manual: true };
    }
    // 快路径：Windows 允许改名普通运行中映像（句柄随文件名）；便携版启动器会锁自身映像（EBUSY）
    let renamed = false;
    try {
      fs.renameSync(exePath, oldPath);
      renamed = true;
    } catch (e) { /* 转慢路径 */ }
    if (renamed) {
      try {
        // 同卷改名 = 原子替换：新包要么完整就位，要么原样留在 .new，不存在「写了一半」的中间态
        fs.renameSync(newPath, exePath);
      } catch (e) {
        // 换入失败必须回滚改名，否则当前 exe“消失”
        try { fs.renameSync(oldPath, exePath); } catch (e2) { /* ignore */ }
        try { fs.unlinkSync(newPath); } catch (e2) { /* ignore */ }
        return { ok: false, error: '升级包换入失败：' + String((e && e.code) || e), manual: true };
      }
      try {
        // 不用 detached：CREATE_NEW_PROCESS_GROUP 会让 powershell -Command 静默秒退（真机实测）；
        // Windows 上子进程本就不随父退出被杀，windowsHide 防止闪现控制台窗口
        const child = spawn('powershell.exe', ['-NoProfile', '-NonInteractive', '-WindowStyle', 'Hidden', '-Command', buildRestartScript(exePath, oldPath)],
          { windowsHide: true, stdio: 'ignore' });
        child.unref();
      } catch (e) {
        // 辅助进程启动失败：新版已就位，用户手动启动即可；保留 .old 供回退
        return { ok: true, restart: true, warn: '升级包已就位，请手动重新启动程序完成升级' };
      }
      return { ok: true, restart: true };
    }
    // 慢路径：.new 已预置（不触碰运行中的文件），退出后由辅助脚本轮询文件锁再换入
    try {
      // 同快路径：不用 detached（见上），防止辅助脚本静默秒退
      const child = spawn('powershell.exe', ['-NoProfile', '-NonInteractive', '-WindowStyle', 'Hidden', '-Command', buildSwapScript(exePath, newPath, oldPath)],
        { windowsHide: true, stdio: 'ignore' });
      child.unref();
    } catch (e) {
      // 辅助进程启动失败：清理预置文件，旧版未动，降级手动安装
      try { fs.unlinkSync(newPath); } catch (e2) { /* ignore */ }
      return { ok: false, error: '升级辅助进程启动失败，请到发布页手动安装', manual: true };
    }
    return { ok: true, restart: true };
  }
}

module.exports = { Updater, parseVersion, compareVersion, pickAssets, sanitizeAssetName, verifySha256File, psQuote, buildRestartScript, buildSwapScript, MAX_ASSET_BYTES };
