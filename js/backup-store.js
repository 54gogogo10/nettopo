// @ts-check
/* NetTopo 备份库 —— 工程 .nettopo 备份的本地存储管理（主进程，纯 Node，不依赖 Electron）
 * 由 electron-main.js 通过 IPC 桥接给渲染层；也可在 Node 测试中直接使用。
 *
 * 设计：
 * - 所有备份保存在单一目录（桌面版为用户数据目录 backups/），文件名 自动备份_YYYYMMDD_HHMMSS.nettopo
 *   或 备份_YYYYMMDD_HHMMSS.nettopo（手动备份）。
 * - 每次保存后按「保留最近 N 份」滚动清理最旧的备份；按字节配额预选旧文件，新备份落盘后才清理。
 * - 所有读取/删除操作都严格校验文件名，杜绝路径穿越。
 */
'use strict';
const fs = require('fs');
const path = require('path');
const { DiskQuota } = require('./disk-quota.js');

const MAX_CONTENT_BYTES = 64 * 1024 * 1024;   // 单份备份内容上限 64MB（含自定义设备图片）
const MAX_KEEP = 200;                          // 保留份数上限
const DEFAULT_QUOTA_BYTES = 2 * 1024 * 1024 * 1024; // 全库字节配额默认 2GB（此前只按份数滚动：200 份 × 64MB
                                              // 理论上限 12.8GB，磁盘可被写满；2GB ≈ 30 余份满额工程备份，
                                              // 常规拓扑工程远小于 64MB，历史深度充足，与 config-backup 同口径）
const SAFE_NAME = /^[\u4e00-\u9fa5A-Za-z0-9_.-]+\.nettopo$/;

class BackupStore {
  constructor(dir, opts) {
    opts = opts || {};
    // 统一绝对路径：read/remove 的边界终判按 resolve 比较，dir 为相对路径时
    // 「相对拼接 vs 绝对前缀」恒不匹配会被全拒（save 却能写），行为分裂
    this.dir = path.resolve(dir);
    this.maxBytes = opts.maxBytes || MAX_CONTENT_BYTES; // 单份内容上限（测试可调小）
    // 全库字节配额（与 config-backup 同款三件套）：启动实扫校准，此后 save/remove/trim 增量记账
    this.quota = new DiskQuota({ maxBytes: opts.maxTotalBytes > 0 ? opts.maxTotalBytes : DEFAULT_QUOTA_BYTES });
    // 启动实扫校准可能遍历上万文件（主进程同步 IO 会挡住窗口首帧与全部 IPC）；
    // 生产入口传 deferScan=true 推迟到下一个事件循环，测试/CLI 保持构造即校准的确定性语义。
    if (opts.deferScan) setImmediate(() => { try { this.quota.scan(this.dir); } catch (e) { /* ignore */ } });
    else this.quota.scan(this.dir);
  }

  /** 文件名白名单校验：格式合法、不含路径成分、非 Windows 保留设备名 */
  static validName(name) {
    name = String(name || '');
    if (!SAFE_NAME.test(name)) return false;
    if (name.includes('..')) return false;
    const base = name.replace(/\.nettopo$/i, '');
    if (/^(CON|PRN|AUX|NUL|CLOCK\$|COM[1-9]|LPT[1-9])$/i.test(base)) return false; // Windows 设备名
    return path.basename(name) === name;
  }

  _ts() {
    const d = new Date();
    const p = (n) => String(n).padStart(2, '0');
    return `${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}_${p(d.getHours())}${p(d.getMinutes())}${p(d.getSeconds())}`;
  }

  /** 保存一份备份。label: 'auto'|'manual'；keep: 保留最近 N 份（1..MAX_KEEP）。
   *  返回 {ok:true, name, count} 或 {ok:false, error} */
  save(content, label, keep) {
    content = String(content == null ? '' : content);
    if (!content.trim()) return { ok: false, error: '备份内容为空' };
    if (Buffer.byteLength(content, 'utf8') > this.maxBytes) return { ok: false, error: '备份内容过大（超过 64MB）' };
    const prefix = label === 'auto' ? '自动备份_' : '备份_';
    let n = Math.floor(Number(keep));
    if (!(n >= 1)) n = 30;
    n = Math.min(n, MAX_KEEP);
    let tmpPath = '';
    try {
      fs.mkdirSync(this.dir, { recursive: true });
      // 先确认淘汰计划可行，写入和改名失败时不得删除任何旧备份。
      const bytes = Buffer.byteLength(content, 'utf8');
      if (bytes > this.quota.maxBytes) return { ok: false, error: '单份备份超过备份库字节配额，请调整 projectBackupQuotaMB' };
      if (this.quota.usedBytes + bytes > this.quota.maxBytes) this.quota.scan(this.dir);
      const need = this.quota.usedBytes + bytes - this.quota.maxBytes;
      const previous = this.list();
      if (!previous.ok || !previous.items) return { ok: false, error: '无法读取备份列表' };
      const items = previous.items;
      let freed = 0;
      const victims = [];
      for (let i = items.length - 1; i >= 0 && (i >= n - 1 || freed < need); i--) {
        victims.push(items[i]);
        freed += items[i].size;
      }
      if (freed < need) return { ok: false, error: '备份库字节配额不足，请清理目录或调整 projectBackupQuotaMB' };
      // 同秒多次备份时追加序号，避免覆盖
      let name = `${prefix}${this._ts()}.nettopo`;
      let seq = 0;
      while (fs.existsSync(path.join(this.dir, name))) {
        seq++;
        name = `${prefix}${this._ts()}_${seq}.nettopo`;
      }
      tmpPath = path.join(this.dir, name + '.tmp-' + process.pid + '-' + Date.now() + '-' + Math.random().toString(36).slice(2, 8));
      fs.writeFileSync(tmpPath, content, 'utf8');
      fs.renameSync(tmpPath, path.join(this.dir, name));
      this.quota.usedBytes += bytes;
      // 仅清理本次写入前选中的文件，避免同毫秒排序将刚写入的恢复点淘汰。
      const failed = victims.filter(it => !this.remove(it.name).ok);
      if (failed.length) {
        this.quota.scan(this.dir);
        console.warn('[backup-store] 旧备份未能清理', failed.map(it => it.name));
      }
      return { ok: true, name, count: this._countFiles(), cleanupFailed: failed.length };
    } catch (err) {
      if (tmpPath) { try { fs.unlinkSync(tmpPath); } catch (e) { /* ignore */ } }
      return { ok: false, error: '备份写入失败：' + (err && err.message || err) };
    }
  }

  /** 列出全部备份（时间倒序）。返回 {ok:true, items:[{name,time,size}]} */
  list() {
    try {
      const items = [];
      let names = [];
      try { names = fs.readdirSync(this.dir); } catch (e) { names = []; }
      for (const name of names) {
        if (!BackupStore.validName(name)) continue;
        const full = path.join(this.dir, name);
        let st;
        try { st = fs.lstatSync(full); } catch (e) { continue; }
        if (!st.isFile() || st.isSymbolicLink()) continue; // 忽略目录与符号链接（防链接指向任意文件）
        items.push({ name, time: st.mtimeMs, size: st.size });
      }
      items.sort((a, b) => (b.time - a.time) || (a.name < b.name ? 1 : -1));
      return { ok: true, items };
    } catch (err) {
      return { ok: false, error: '读取备份列表失败：' + (err && err.message || err) };
    }
  }

  /** 读取一份备份内容。返回 {ok:true, content} */
  read(name) {
    if (!BackupStore.validName(name)) return { ok: false, error: '非法的备份文件名' };
    const full = this.dir + path.sep + name;
    if (!full.startsWith(path.resolve(this.dir) + path.sep)) return { ok: false, error: '非法的备份文件名' }; // 边界终判（name 已过 validName 白名单，纵深）
    try {
      const st = fs.lstatSync(full);
      if (!st.isFile() || st.isSymbolicLink()) return { ok: false, error: '备份不存在或读取失败' };
      if (st.size > this.maxBytes) return { ok: false, error: '备份文件过大' };
      const content = fs.readFileSync(full, 'utf8');
      return { ok: true, content };
    } catch (err) {
      return { ok: false, error: '备份不存在或读取失败' };
    }
  }

  /** 删除一份备份 */
  remove(name) {
    if (!BackupStore.validName(name)) return { ok: false, error: '非法的备份文件名' };
    const full = this.dir + path.sep + name;
    if (!full.startsWith(path.resolve(this.dir) + path.sep)) return { ok: false, error: '非法的备份文件名' }; // 边界终判（name 已过 validName 白名单，纵深）
    try {
      let size = 0;
      try { size = fs.lstatSync(full).size || 0; } catch (e) { /* 取不到按 0 释放记账 */ }
      fs.unlinkSync(full);
      this.quota.release(size);
      return { ok: true, removed: 1 };
    } catch (err) {
      // 如实区分「不存在」与真实失败（Windows 句柄占用 EBUSY 等谎报会误导排查）
      if (err && err.code === 'ENOENT') return { ok: false, error: '备份不存在' };
      return { ok: false, error: '删除失败：' + ((err && err.code) || '') + ((err && err.message) || err || '') };
    }
  }

  /** 清空全部备份。返回 {ok:true, removed, failed:[{name, code}]}：
   *  部分失败（如文件被占用）仍如实保留 failed 明细，UI 可据此提示残留 */
  removeAll() {
    let removed = 0;
    const failed = [];
    for (const it of (this.list().items || [])) {
      try { fs.unlinkSync(path.join(this.dir, it.name)); removed++; this.quota.release(it.size || 0); }
      catch (err) { failed.push({ name: it.name, code: (err && err.code) || String(err) }); }
    }
    return { ok: true, removed, failed };
  }

  _countFiles() {
    return (this.list().items || []).length;
  }
}

module.exports = { BackupStore, MAX_CONTENT_BYTES, MAX_KEEP, SAFE_NAME, DEFAULT_QUOTA_BYTES };
