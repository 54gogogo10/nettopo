// @ts-check
/* NetTopo 正则安全执行器 —— 主进程纯 Node 模块（不依赖 Electron）
 * 背景：告警关键字/合规规则是用户可配置的正则，文本来自不可信的设备输出。V8 正则引擎无
 * 内置超时，灾难性回溯（如 (a?)+x 对长 aa… 串）会在主进程同步执行中永久挂起事件循环。
 * 方案：把正则执行放进工作线程（js/regex-lab-worker.js），主进程以超时兜底：
 *   - 超时 → 终止工作线程（主进程事件循环无感）、拉黑该模式（本轮及之后一律不命中）、
 *     按每个 item 的 begin 报号定位元凶后重启线程续跑剩余项；
 *   - 静态启发式（monitor.js 编译期）只是第一道过滤，本模块是运行时兜底，二者缺一不可。
 * 每次执行拉起独立线程、用完即弃：无并发状态机，失败路径简单可控。
 * 可在 Node 测试中直接使用。
 */
'use strict';
const path = require('path');
const { Worker } = require('worker_threads');

const DEFAULT_TIMEOUT_MS = 5000;

class RegexLab {
  constructor(opts) {
    opts = opts || {};
    this.timeoutMs = Math.max(200, Math.floor(opts.timeoutMs || DEFAULT_TIMEOUT_MS));
    // 被超时处决的模式（带过期自愈）：超时处决存在 begin 消息竞态——第 i+1 项已卡死但其
    // begin 尚未送达主进程时，被处决的是刚执行完的第 i 项。永久拉黑会让无辜的告警/合规
    // 模式从此静默；10 分钟后允许重试，误杀可自愈（真凶重试会再次超时并续期拉黑）
    this.blocked = new Map(); // pattern -> 拉黑时刻
  }

  isBlocked(pattern) {
    const t = this.blocked.get(String(pattern));
    if (t == null) return false;
    if (Date.now() - t >= 10 * 60 * 1000) { this.blocked.delete(String(pattern)); return false; }
    return true;
  }

  /**
   * 执行一批正则。items: [{ pattern, flags?, op:'test'|'scan', text?, lines?, maxHits? }]
   * 返回与 items 等长的结果数组：
   *   test → { ok, hit:boolean, line:string|null }
   *   scan → { ok, hits:number[] }
   *   规则非法/执行失败 → { ok:false, error:string }（与「跑了但没命中」区分开，调用方据此按无法评估处理）
   *   被拉黑/线程失败 → { ok:false, blocked:true, hit:false, hits:[] }
   * 单个模式超时只拉黑该模式，其余结果仍然返回。
   */
  async run(items, timeoutMs) {
    const list = Array.isArray(items) ? items : [];
    /** @type {Array<{ok:boolean, blocked:boolean, hit:boolean, line:any, hits:any[], error?:string|null}>} */
    const out = list.map(() => ({ ok: false, blocked: false, hit: false, line: null, hits: [] }));
    // 已拉黑模式直接标记，不进线程
    let remaining = [];
    list.forEach((it, i) => {
      if (it && this.isBlocked(it.pattern)) out[i].blocked = true;
      else remaining.push(i);
    });
    const budget = Math.max(200, Math.floor(timeoutMs || this.timeoutMs));
    // 超时会逐个淘汰元凶；最多淘汰 remaining.length 轮
    for (let guard = 0; guard <= remaining.length && remaining.length; guard++) {
      const res = await this._runOnce(remaining.map(i => list[i]), budget);
      if (!res) {
        // 线程启动失败/异常退出：剩余项必须标记为「无法评估」（blocked），不能留成默认的
        // {ok:false, blocked:false, hit:false}——那与「跑了但没命中」不可区分，监控会把
        // 线程故障当成「告警解除」发出假恢复通知。
        for (const outIdx of remaining) {
          out[outIdx] = { ok: false, blocked: true, hit: false, line: null, hits: [], error: '正则执行线程不可用（资源不足或异常退出）' };
        }
        remaining = [];
        break;
      }
      const nextRemaining = [];
      for (let k = 0; k < remaining.length; k++) {
        const outIdx = remaining[k];
        const r = res.results[k];
        if (r) {
          // worker 对非法/执行失败的正则返回 { ok:false, error }：必须原样透出，否则调用方无法区分
          // 「跑了没命中」与「规则坏了」（monitor.js 的「无法评估」分支会成死代码）
          out[outIdx] = { ok: r.ok !== false, blocked: false, hit: !!r.hit, line: r.line || null, hits: r.hits || [], error: r.error || null };
        } else if (k === res.badIndex) {
          // 该项执行超时被处决：拉黑（带过期）并标记
          this.blocked.set(String(list[outIdx].pattern), Date.now());
          out[outIdx] = { ok: false, blocked: true, hit: false, line: null, hits: [] };
        } else {
          nextRemaining.push(outIdx); // 元凶之前的项没跑到：重试
        }
      }
      remaining = nextRemaining;
      if (!res.timedOut) {
        // 正常完成但可能仍有失败项（如正则构造失败）：不再重试，按失败标记
        for (const outIdx of remaining) out[outIdx] = { ok: false, blocked: false, hit: false, line: null, hits: [] };
        remaining = [];
      }
    }
    return out;
  }

  /** 拉起一个工作线程跑一批 items；返回 { results, badIndex, timedOut } 或 null（线程启动失败）。
   *  results 与入参等长，未执行到的项为 undefined；badIndex 为超时时正在执行的下标。 */
  _runOnce(items, budget) {
    return new Promise((resolve) => {
      let worker = null;
      let settled = false;
      // 当前项下标必须闭包局部：RegexLab 实例在 MonitorManager 内被多任务共享，并发 run 时
      // 实例级状态会被后启动批次的 begin 覆盖——超时处决会拉黑无辜模式（永久静默其告警）
      let curIndex = 0;
      const finish = (val) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        if (worker) { try { worker.terminate(); } catch (e) { /* ignore */ } }
        resolve(val);
      };
      // 超时处决存在 begin 消息竞态（被处决的可能是刚执行完的前一项）——拉黑带过期自愈，
      // 见构造器注释；真凶重试会再次超时并续期拉黑，误杀项 10 分钟后自动恢复
      const timer = setTimeout(() => finish({ results: [], badIndex: curIndex, timedOut: true }), budget);
      try {
        worker = new Worker(path.join(__dirname, 'regex-lab-worker.js'));
      } catch (e) { finish(null); return; }
      let id = 0;
      worker.on('message', (msg) => {
        if (!msg || typeof msg !== 'object') return;
        if (msg.type === 'begin' && msg.id === id) curIndex = msg.index;
        else if (msg.type === 'done' && msg.id === id) {
          const results = Array.isArray(msg.results) ? msg.results : [];
          finish({ results, badIndex: -1, timedOut: false });
        }
      });
      worker.on('error', () => finish(null));
      // 线程异常退出（OOM/内部崩溃）不保证触发 error 事件：不处理就会等到超时才收尾，
      // 调用方在此期间一直悬挂。正常完成/被 terminate 时 settled 已置位，这里不会误报。
      worker.on('exit', () => { if (!settled) finish(null); });
      worker.on('exit', () => { /* terminate/正常退出都经由 finish 收尾 */ });
      id++;
      worker.postMessage({ id, items });
    });
  }

  dispose() { /* 每次执行线程即弃，无需清理 */ }
}

module.exports = { RegexLab };
