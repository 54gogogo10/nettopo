// @ts-check
/* 更新器网络路径测试：check / _fetchRelease / _download / downloadAndVerify 失败与成功分支。 */
'use strict';
const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const https = require('https');
const { EventEmitter } = require('events');
const { Readable } = require('stream');
const H = require('./_harness');
const { ok, eq, rmTmp } = H;
const { Updater, MAX_ASSET_BYTES } = /** @type {any} */ (require('../../js/updater.js'));

function patchGet(handler) {
  const orig = https.get;
  // @ts-ignore
  https.get = (u, opts, cb) => {
    if (typeof opts === 'function') { cb = opts; opts = {}; }
    const req = /** @type {any} */ (new EventEmitter());
    req.setTimeout = () => req;
    req.destroy = () => { req.emit('error', new Error('aborted')); };
    process.nextTick(() => {
      let res = null;
      try { res = handler(String(u), req); } catch (e) { req.emit('error', e); return; }
      if (res) cb(res);
    });
    return req;
  };
  return () => { https.get = orig; };
}

function patchRequest(handler) {
  const orig = https.request;
  // @ts-ignore
  https.request = (opts, cb) => {
    const req = /** @type {any} */ (new EventEmitter());
    req.setTimeout = (ms, fn) => { return req; };
    req.destroy = () => { req.emit('error', new Error('aborted')); };
    req.end = () => {
      let res = null;
      try { res = handler(opts); } catch (e) { req.emit('error', e); return; }
      if (res) cb(res);
    };
    return req;
  };
  return () => { https.request = orig; };
}

function response(body, status, headers) {
  const r = /** @type {any} */ (Readable.from([Buffer.from(body == null ? '' : body)]));
  r.statusCode = status == null ? 200 : status;
  r.headers = headers || {};
  return r;
}

function tmpDir(tag) { return fs.mkdtempSync(path.join(os.tmpdir(), 'nt-upd-' + (tag || 'x') + '-')); }

module.exports = async function run() {
  console.log('== 更新器网络与下载校验 ==');
  const dir = tmpDir('net');

  // 1) _download：成功、进度、文件落盘
  {
    const upd = new Updater({ updateDir: dir });
    const payload = Buffer.from('NETTOPO-UPDATE-PAYLOAD');
    const dest = path.join(dir, 'a.exe');
    const restore = patchGet(() => response(payload, 200, { 'content-length': String(payload.length) }));
    const progress = []; upd.on('progress', (p) => progress.push(p));
    try {
      const n = await upd._download('https://example.invalid/a.exe', dest, payload.length);
      eq(n, payload.length, '下载返回实际字节数');
      eq(fs.readFileSync(dest, 'utf8'), payload.toString(), '下载内容完整落盘');
      ok(progress.length >= 1 && progress[0].received === payload.length, '下载发出进度事件');
    } finally { restore(); }
  }

  // 2) _download：HTTP 错误 / 非 HTTPS 重定向 / 网络错误
  {
    const upd = new Updater({ updateDir: dir });
    let restore = patchGet(() => response('', 404, {}));
    let err = null; try { await upd._download('https://x/404', path.join(dir, 'b.exe'), 1); } catch (e) { err = e; } finally { restore(); }
    ok(err && /HTTP 404/.test(err.message), '下载非 200 拒绝（' + (err && err.message) + '）');
    restore = patchGet(() => response('', 302, { location: 'http://x/plain' }));
    err = null; try { await upd._download('https://x/redir', path.join(dir, 'c.exe'), 1); } catch (e) { err = e; } finally { restore(); }
    ok(err && /非 HTTPS/.test(err.message), '重定向到非 HTTPS 拒绝');
    restore = patchGet((u, req) => { process.nextTick(() => req.emit('error', new Error('boom'))); return null; });
    err = null; try { await upd._download('https://x/err', path.join(dir, 'd.exe'), 1); } catch (e) { err = e; } finally { restore(); }
    ok(err && /网络错误/.test(err.message), '网络错误如实拒绝');
  }

  // 3) _download：HTTPS 重定向跟随
  {
    const upd = new Updater({ updateDir: dir });
    const payload = Buffer.from('REDIRECT-OK');
    let calls = 0;
    const restore = patchGet((u) => {
      calls++;
      if (u === 'https://x/start') return response('', 302, { location: 'https://x/final' });
      return response(payload, 200, { 'content-length': String(payload.length) });
    });
    try { const n = await upd._download('https://x/start', path.join(dir, 'redir.exe'), payload.length); eq(n, payload.length, 'HTTPS 重定向后下载完成'); eq(calls, 2, '跟随一次重定向'); } finally { restore(); }
  }

  // 4) _fetchRelease：200 / 404 / 403 / 非法 JSON
  {
    const rel = { tag_name: 'v1.0.0-20260102a', assets: [] };
    let restore = patchRequest(() => response(JSON.stringify(rel), 200, {}));
    const upd = new Updater({});
    try { const j = await upd._fetchRelease(); eq(j.tag_name, rel.tag_name, 'fetchRelease 解析 JSON'); } finally { restore(); }
    for (const [status, re] of /** @type {any} */ ([[404, /暂无正式版本/], [403, /限流/], [500, /HTTP 500/]])) {
      restore = patchRequest(() => response('', status, {}));
      let err = null; try { await upd._fetchRelease(); } catch (e) { err = e; } finally { restore(); }
      ok(err && re.test(err.message), 'fetchRelease HTTP ' + status + ' 如实报错');
    }
    restore = patchRequest(() => response('{bad json', 200, {}));
    let err = null; try { await upd._fetchRelease(); } catch (e) { err = e; } finally { restore(); }
    ok(err && /响应解析失败/.test(err.message), 'fetchRelease 非法 JSON 报错');
  }

  // 5) check：有更新 / 已最新 / 版本格式异常 / 网络失败 / 下载中拒绝
  {
    const upd = new Updater({ currentVersion: '1.0.0-20260101a', platform: 'win32' });
    upd._fetchRelease = async () => ({ tag_name: 'v1.0.0-20260102a', assets: [], html_url: 'https://x/rel' });
    let r = await upd.check(); ok(r.ok && r.update && r.reason === 'no-asset', 'check 有更新但缺资产时如实返回 no-asset');
    upd._fetchRelease = async () => ({ tag_name: 'v1.0.0-20260101a', assets: [] });
    r = await upd.check(); ok(r.ok && !r.update && r.reason === 'up-to-date', 'check 同版本 up-to-date');
    const bad = new Updater({ currentVersion: 'not-a-version' });
    bad._fetchRelease = async () => ({ tag_name: 'v1.0.0-20260102a', assets: [] });
    r = await bad.check(); ok(r.ok && !r.update && r.reason === 'version-format', 'check 版本无法比较时只提示手查');
    const net = new Updater({}); net._fetchRelease = async () => { throw new Error('offline'); };
    r = await net.check(); ok(!r.ok && /检查更新失败/.test(r.error), 'check 网络失败返回错误而非抛异常');
    net.state = 'downloading'; r = await net.check(); ok(!r.ok && /正在下载/.test(r.error), 'check 下载中拒绝并发检查');
  }

  // 6) downloadAndVerify：成功、缺清单、大小不符、SHA 不符、超大、旧包清理
  {
    const d1 = tmpDir('ok'); const upd = new Updater({ updateDir: d1 });
    const payload = Buffer.from('NETTOPO-PKG');
    const sha = crypto.createHash('sha256').update(payload).digest('hex');
    fs.writeFileSync(path.join(d1, 'stale.bin'), 'old');
    upd._download = async (url, dest) => { if (url.endsWith('.sha256')) { fs.writeFileSync(dest, sha + '  a.exe\n'); return sha.length; } fs.writeFileSync(dest, payload); return payload.length; };
    const info = { exe: { name: 'a.exe', browser_download_url: 'https://x/a.exe', size: payload.length }, sha: { name: 'a.exe.sha256', browser_download_url: 'https://x/a.exe.sha256', size: 80 } };
    let r = await upd.downloadAndVerify(info);
    ok(r.ok && r.sha256 === sha, 'downloadAndVerify 下载并 SHA256 校验通过');
    ok(fs.existsSync(upd.pendingFile) && upd.pendingFile.endsWith('a.exe') && upd.state === 'verified', '成功态记录 pendingFile/verified');
    ok(!fs.existsSync(path.join(d1, 'stale.bin')), '下载前清理历史残留包');
    fs.unlinkSync(upd.pendingFile); if (upd.pendingShaFile && fs.existsSync(upd.pendingShaFile)) fs.unlinkSync(upd.pendingShaFile); rmTmp(d1);
  }
  {
    const d2 = tmpDir('nosha'); const upd = new Updater({ updateDir: d2 });
    upd._download = async (url, dest) => { fs.writeFileSync(dest, 'PKG'); return 3; };
    const info = { exe: { name: 'b.exe', browser_download_url: 'https://x/b.exe', size: 3 } };
    const r = await upd.downloadAndVerify(info);
    ok(!r.ok && /缺少 SHA256/.test(r.error) && upd.state === 'idle', '缺 SHA256 清单拒绝且状态回 idle');
    ok(!fs.existsSync(path.join(d2, 'b.exe')), '缺清单失败清理已下载包');
    rmTmp(d2);
  }
  {
    const d3 = tmpDir('short'); const upd = new Updater({ updateDir: d3 });
    upd._download = async (url, dest) => { fs.writeFileSync(dest, 'x'); return 1; };
    const info = { exe: { name: 'c.exe', browser_download_url: 'https://x/c.exe', size: 5 }, sha: { name: 'c.exe.sha256', browser_download_url: 'https://x/c.exe.sha256', size: 80 } };
    const r = await upd.downloadAndVerify(info);
    ok(!r.ok && /下载不完整/.test(r.error) && upd.state === 'idle', '下载字节不符拒绝并回 idle');
    rmTmp(d3);
  }
  {
    const d4 = tmpDir('badsha'); const upd = new Updater({ updateDir: d4 });
    upd._download = async (url, dest) => { if (url.endsWith('.sha256')) { fs.writeFileSync(dest, '0'.repeat(64)); return 64; } fs.writeFileSync(dest, 'PKG'); return 3; };
    const info = { exe: { name: 'd.exe', browser_download_url: 'https://x/d.exe', size: 3 }, sha: { name: 'd.exe.sha256', browser_download_url: 'https://x/d.exe.sha256', size: 64 } };
    const r = await upd.downloadAndVerify(info);
    ok(!r.ok && /校验不符/.test(r.error) && upd.state === 'idle' && !upd.pendingFile, 'SHA256 不符拒绝且作废待应用状态');
    rmTmp(d4);
  }
  {
    const d5 = tmpDir('big'); const upd = new Updater({ updateDir: d5 });
    let called = false; upd._download = async () => { called = true; return 0; };
    const r = await upd.downloadAndVerify({ exe: { name: 'e.exe', browser_download_url: 'https://x/e.exe', size: MAX_ASSET_BYTES + 1 } });
    ok(!r.ok && /超出大小上限/.test(r.error) && called === false, '超大升级包在下载前拒绝');
    rmTmp(d5);
  }

  // 7) cancel：下载中可中止，非下载态明确拒绝
  {
    const upd = new Updater({});
    upd.state = 'downloading'; let aborted = 0; upd._dlAbort = () => { aborted++; };
    const r = upd.cancel(); ok(r.ok && aborted === 1, '下载中 cancel 触发中止');
    upd.state = 'idle'; const r2 = upd.cancel(); ok(!r2.ok && /没有进行中/.test(r2.error), '空闲态 cancel 明确拒绝');
  }

  rmTmp(dir);
};