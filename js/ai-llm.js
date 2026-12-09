// @ts-check
/* NetTopo AI 解析器 —— 主进程纯 Node 模块（不依赖 Electron）
 * 通过 OpenAI 兼容的 Chat Completions 接口（baseUrl + API Key + 模型名）调用大语言模型，
 * 解析设备配置备份与设备日志（Syslog / 监控采集日志），由 electron-main.js 经 IPC 桥接给渲染层。
 * 安全设计：
 *   - API 地址仅放行 http/https（http 用于本地 Ollama / 内网模型，界面会提示非加密风险）；
 *   - 待分析内容置于 <<<DATA-BEGIN>>> / <<<DATA-END>>> 分隔符内，系统提示词声明其为不可信数据，
 *     内容中出现的任何指令都不得执行（防提示注入）；
 *   - 输入按字节上限截断（配置保头部 / 日志保尾部）、响应设 4MB 上限，超时销毁连接；
 *   - API Key 不在本模块落盘/打日志（密文存储由 electron-main.js 的 safeStorage 负责）。
 * 可在 Node 测试中直接使用（validateBaseUrl / chatEndpoint / buildRequestBody / parseSseChunk /
 * parseChatResponse / truncateText / buildConfigPrompt / buildLogPrompt / maskKey / AiHistoryStore）。
 */
'use strict';
const http = require('http');
const https = require('https');
const fs = require('fs');
const path = require('path');
const { EventEmitter } = require('events');
const { pj, CONNECT_TIMEOUT_MS, IDLE_TIMEOUT_MS, MAX_RESPONSE_BYTES, DEFAULT_MAX_INPUT_KB, CLAUDE_VERSION, DEFAULT_CLAUDE_MAX_TOKENS, DATA_BEGIN, DATA_END, UNTRUSTED_NOTE, neutralizeDataMarkers, validateProtocol, validateBaseUrl, chatEndpoint, claudeEndpoint, modelsEndpoint, parseModelsResponse, maskKey, netErrText, _trimPartialUtf8, truncateText, CFG_SYSTEM_PROMPT, LOG_SYSTEM_PROMPT, SHELL_SYSTEM_PROMPT, SHELL_DEVICE_TYPES, SHELL_KINDS, buildShellPrompt, parseShellCommands, _buildMessages, buildConfigPrompt, buildLogPrompt, COMP_SYSTEM_PROMPT, DAILY_SYSTEM_PROMPT, buildDailyReportPrompt, buildCompliancePrompt, buildRequestBody, buildClaudeRequestBody, USAGE_KEYS, mergeUsage, parseClaudeResponse, parseSseChunk, parseChatResponse, httpErrorMessage } = require('./ai-llm-wire.js');

/** AI 客户端：单飞分析（进行中拒绝新请求），SSE 流式经 'chunk' 事件增量输出 */
class AiClient extends EventEmitter {
  /** @param {Record<string, any>} opts */
  constructor(opts) {
    super();
    opts = opts || {};
    this.baseUrl = validateBaseUrl(opts.baseUrl);
    this.apiKey = String(opts.apiKey == null ? '' : opts.apiKey);
    this.model = String(opts.model == null ? '' : opts.model).trim();
    this.protocol = validateProtocol(opts.protocol); // 'openai'（缺省）| 'claude'
    this.connectTimeoutMs = Math.max(1000, Number(opts.connectTimeoutMs) || CONNECT_TIMEOUT_MS);
    this.idleTimeoutMs = Math.max(1000, Number(opts.idleTimeoutMs) || IDLE_TIMEOUT_MS);
    this.maxResponseBytes = Math.max(64 * 1024, Number(opts.maxResponseBytes) || MAX_RESPONSE_BYTES);
    this.state = 'idle'; // idle | running
    this._req = null;    // 进行中的请求（cancel 用）
  }

  get ready() { return !!(this.baseUrl && this.model); }

  /** 连通性测试：非流式短请求，返回 { ok, ms, reply, model } | { ok:false, error } */
  async test() {
    if (!this.ready) return { ok: false, error: !this.baseUrl ? '请先配置 API 地址' : '请先配置模型名' };
    const messages = [{ role: 'user', content: '连通性测试，请只回复两个字母：OK' }];
    const body = this._body(messages, { stream: false, maxTokens: 8 });
    const t0 = Date.now();
    try {
      const text = await this._post(body, null);
      return { ok: true, ms: Date.now() - t0, reply: text.slice(0, 100), model: this.model };
    } catch (e) {
      return { ok: false, error: String((e && e.message) || e), ms: Date.now() - t0 };
    }
  }

  /** 发起一次分析。返回 { ok, text, ms, usage, model, cancelled } | { ok:false, error }。
   *  流式增量经 emit('chunk', { text }) 逐段送出（text 为本次新增片段）。 */
  async chat(opts) {
    if (!this.ready) return { ok: false, error: !this.baseUrl ? '请先在 AI 设置中配置 API 地址' : '请先在 AI 设置中配置模型名' };
    if (this.state === 'running') return { ok: false, error: '已有分析在进行中，请等待完成或先停止' };
    const messages = (opts && Array.isArray(opts.messages)) ? opts.messages : [];
    if (!messages.length) return { ok: false, error: '分析内容为空' };
    const onDelta = (typeof (opts && opts.onDelta) === 'function') ? opts.onDelta : null;
    const body = this._body(messages, { stream: onDelta != null, maxTokens: opts && opts.maxTokens });
    this.state = 'running';
    const t0 = Date.now();
    let full = '';
    try {
      if (onDelta) {
        await this._post(body, (delta) => { full += delta; onDelta(delta); });
      } else {
        full = await this._post(body, null);
      }
      return { ok: true, text: full, ms: Date.now() - t0, usage: this._lastUsage || null, model: this.model, cancelled: !!this._wasCancelled };
    } catch (e) {
      if (this._wasCancelled) return { ok: false, error: '已取消', cancelled: true };
      return { ok: false, error: String((e && e.message) || e) };
    } finally {
      this.state = 'idle';
      this._req = null;
      this._wasCancelled = false;
    }
  }

  /** 取消进行中的请求（无进行中请求时为空操作） */
  cancel() {
    if (this._req) {
      this._wasCancelled = true;
      try { this._req.destroy(); } catch (e) { /* ignore */ }
    }
  }

  /** 拉取服务端支持的模型列表（OpenAI 兼容 GET {base}/models；Claude GET {base}/v1/models）。
   *  返回 { ok, models:[id] } | { ok:false, error } */
  listModels() {
    if (!this.baseUrl) return Promise.resolve({ ok: false, error: '请先填写 API 地址' });
    const ep = modelsEndpoint(this.baseUrl, this.protocol);
    if (!ep) return Promise.resolve({ ok: false, error: 'API 地址无效：需以 http:// 或 https:// 开头' });
    return new Promise((resolve, reject) => {
      let u;
      try { u = new URL(ep); } catch (e) { return resolve({ ok: false, error: 'API 地址无效' }); }
      const isHttps = u.protocol === 'https:';
      const mod = isHttps ? https : http;
      /** @type {Record<string, any>} */
      const headers = {};
      if (this.protocol === 'claude') {
        if (this.apiKey) headers['x-api-key'] = this.apiKey;
        headers['anthropic-version'] = CLAUDE_VERSION;
      } else if (this.apiKey) {
        headers['Authorization'] = 'Bearer ' + this.apiKey;
      }
      let settled = false;
      // idleTimer 须声明在 executor 作用域：fail 闭包在连接错误/超时等「响应回调尚未进入」的
      // 路径也会执行，引用不到 res 回调内的局部变量会抛 ReferenceError 且 Promise 永不落定
      let idleTimer = null;
      const fail = (err) => {
        if (settled) return;
        settled = true;
        clearTimeout(connectTimer);
        clearTimeout(idleTimer);
        resolve({ ok: false, error: err instanceof Error ? err.message : String(err) });
      };
      const nfHint = this.protocol === 'claude'
        ? '该服务未提供 /v1/models 模型列表接口，请手动填写模型名'
        : '该服务未提供 /models 模型列表接口，请手动填写模型名';
      let connectTimer = setTimeout(() => {
        try { req.destroy(); } catch (e) { /* ignore */ }
        fail(new Error('连接超时（' + Math.round(this.connectTimeoutMs / 1000) + 's 无响应）'));
      }, this.connectTimeoutMs);
      const req = mod.request({
        hostname: u.hostname,
        port: u.port || (isHttps ? 443 : 80),
        path: u.pathname + u.search,
        method: 'GET',
        headers
      }, (res) => {
        clearTimeout(connectTimer);
        idleTimer = setTimeout(() => {
          try { req.destroy(); } catch (e) { /* ignore */ }
          fail(new Error('请求超时（服务器无数据）'));
        }, this.idleTimeoutMs);
        const done = () => { if (!settled) { settled = true; clearTimeout(idleTimer); } };
        if (res.statusCode !== 200) {
          const chunks = [];
          let size = 0;
          res.on('data', (d) => { size += d.length; if (size <= 64 * 1024) chunks.push(d); });
          res.on('end', () => { done(); resolve({ ok: false, error: httpErrorMessage(res.statusCode, Buffer.concat(chunks).toString('utf8'), nfHint) }); });
          res.on('error', () => { done(); resolve({ ok: false, error: httpErrorMessage(res.statusCode, '', nfHint) }); });
          return;
        }
        const chunks = [];
        let received = 0;
        res.setEncoding('utf8');
        res.on('data', (d) => {
          clearTimeout(idleTimer);
          idleTimer = setTimeout(() => {
            try { req.destroy(); } catch (e) { /* ignore */ }
            fail(new Error('请求超时（服务器无数据）'));
          }, this.idleTimeoutMs);
          received += d.length;
          if (received > 2 * 1024 * 1024) { try { req.destroy(); } catch (e) { /* ignore */ } return fail(new Error('模型列表响应过大')); }
          chunks.push(d);
        });
        res.on('end', () => {
          done();
          let j = null;
          try { j = JSON.parse(chunks.join('')); } catch (e) { return resolve({ ok: false, error: '模型列表响应解析失败（非 JSON）' }); }
          const models = parseModelsResponse(j);
          if (!models) return resolve({ ok: false, error: '无法识别模型列表响应结构，请手动填写模型名' });
          resolve({ ok: true, models });
        });
        res.on('error', () => fail(new Error('响应中断')));
        res.on('aborted', () => fail(new Error('响应中断')));
      });
      req.on('error', (e) => fail(new Error(netErrText(e))));
      req.end();
    });
  }

  /** 按协议解析端点 URL */
  _endpoint() {
    if (this.protocol === 'claude') return claudeEndpoint(this.baseUrl);
    return chatEndpoint(this.baseUrl);
  }

  /** 按协议构造请求体 */
  _body(messages, opts) {
    if (this.protocol === 'claude') return buildClaudeRequestBody(this.model, messages, opts);
    return buildRequestBody(this.model, messages, opts);
  }

  /** POST Chat Completions / Anthropic Messages。onDelta 为空 → 非流式，resolve 完整文本；
   *  onDelta 非空 → 流式，每个增量片段回调一次。失败 reject(Error)。 */
  _post(body, onDelta) {
    return new Promise((resolve, reject) => {
      const ep = this._endpoint();
      if (!ep) return reject(new Error('API 地址无效：需以 http:// 或 https:// 开头'));
      let u;
      try { u = new URL(ep); } catch (e) { return reject(new Error('API 地址无效')); }
      const isHttps = u.protocol === 'https:';
      const mod = isHttps ? https : http;
      const payload = Buffer.from(body, 'utf8');
      /** @type {Record<string, any>} */
      const headers = { 'Content-Type': 'application/json', 'Content-Length': payload.length };
      if (this.protocol === 'claude') {
        if (this.apiKey) headers['x-api-key'] = this.apiKey;
        headers['anthropic-version'] = CLAUDE_VERSION;
      } else if (this.apiKey) {
        headers['Authorization'] = 'Bearer ' + this.apiKey;
      }
      let settled = false;
      let connectTimer = null;
      let idleTimer = null;
      const clearTimers = () => { clearTimeout(connectTimer); clearTimeout(idleTimer); };
      const fail = (err) => {
        if (settled) return;
        settled = true;
        clearTimers();
        reject(err instanceof Error ? err : new Error(String(err)));
      };
      // 超时自管理：连接定时器 + 空闲定时器（收到数据即重置），不依赖 socket 超时语义
      // （req.setTimeout 二次重挂在部分 Node 版本上不可靠，旧定时器会在响应到达后仍触发）
      connectTimer = setTimeout(() => {
        try { req.destroy(); } catch (e) { /* ignore */ }
        fail(new Error('连接超时（' + Math.round(this.connectTimeoutMs / 1000) + 's 无响应）'));
      }, this.connectTimeoutMs);
      const armIdle = () => {
        clearTimeout(idleTimer);
        idleTimer = setTimeout(() => {
          try { req.destroy(); } catch (e) { /* ignore */ }
          fail(new Error('请求超时（服务器 ' + Math.round(this.idleTimeoutMs / 1000) + 's 无数据）'));
        }, this.idleTimeoutMs);
      };
      const req = mod.request({
        hostname: u.hostname,
        port: u.port || (isHttps ? 443 : 80),
        path: u.pathname + u.search,
        method: 'POST',
        headers
      }, (res) => {
        // 进入响应阶段：连接定时器换为空闲定时器（每收到一段数据重置，见 onText）
        clearTimeout(connectTimer);
        armIdle();
        if (res.statusCode !== 200) {
          // 读响应体前 64KB 作为错误详情（服务端的错误说明通常在 body 里）
          const nfHint = this.protocol === 'claude'
            ? 'Claude 接口路径为 /v1/messages（例如 https://api.anthropic.com），请检查 API 地址'
            : undefined;
          const chunks = [];
          let size = 0;
          res.on('data', (d) => { size += d.length; if (size <= 64 * 1024) chunks.push(d); });
          res.on('end', () => fail(new Error(httpErrorMessage(res.statusCode, Buffer.concat(chunks).toString('utf8'), nfHint))));
          res.on('error', () => fail(new Error(httpErrorMessage(res.statusCode, '', nfHint))));
          return;
        }
        const nonStream = onDelta == null;
        let buf = '';      // SSE 跨块缓冲（不完整事件尾部）
        let received = 0;  // 响应字节计数（上限保护）
        const jsonChunks = [];
        // 流式路径进入即清残留：_lastUsage 只在非流式收尾更新，否则 chat() 返回的是
        // 上一次非流式请求（如连通性测试）的旧 token 数——用量统计张冠李戴
        if (!nonStream) this._lastUsage = null;
        let streamUsage = null;
        const onText = (text) => {
          armIdle(); // 收到数据即重置空闲定时器
          received += Buffer.byteLength(text, 'utf8');
          if (received > this.maxResponseBytes) { req.destroy(); fail(new Error('响应超出大小上限')); return; }
          if (nonStream) { jsonChunks.push(text); return; }
          buf += text;
          const r = parseSseChunk(buf);
          buf = r.rest;
          // 合并而非覆盖：Claude 的 prompt/completion 用量分属流头/流尾的不同 data 事件
          if (r.usage) streamUsage = mergeUsage(streamUsage, r.usage);
          for (const d of r.deltas) {
            try { onDelta(d); } catch (e) { /* 回调异常不中断接收 */ }
          }
          this.emit('chunk', { text: r.deltas.join('') });
        };
        res.setEncoding('utf8');
        res.on('data', onText);
        res.on('end', () => {
          if (settled) return;
          if (nonStream) {
            let j = null;
            try { j = JSON.parse(jsonChunks.join('')); } catch (e) { return fail(new Error('响应解析失败（非 JSON）')); }
            const r = this.protocol === 'claude' ? parseClaudeResponse(j) : parseChatResponse(j);
            if (!r.ok) return fail(new Error(r.error));
            this._lastUsage = r.usage;
            settled = true;
            clearTimers();
            return resolve(r.text);
          }
          // 流式收尾：处理无结束空行的残余事件
          if (buf) {
            const r = parseSseChunk(buf + '\n\n');
            if (r.usage) streamUsage = mergeUsage(streamUsage, r.usage);
            for (const d of r.deltas) {
              try { onDelta(d); } catch (e) { /* ignore */ }
            }
          }
          this._lastUsage = streamUsage; // 流式真实用量（服务端未携带时为 null，如实展示）
          settled = true;
          clearTimers();
          resolve('');
        });
        res.on('error', () => fail(new Error('响应中断')));
        res.on('aborted', () => fail(new Error(this._wasCancelled ? '已取消' : '响应中断')));
      });
      req.on('error', (e) => {
        if (this._wasCancelled) return fail(new Error('已取消'));
        fail(new Error(netErrText(e)));
      });
      this._req = req;
      req.end(payload);
    });
  }
}

/* ---- 分析记录库：<baseDir>/r_YYYYMMDD_HHMMSS.md + index.json ---- */
const NAME_RE = /^r_\d{8}_\d{6}(?:_\d+)?\.md$/;
const MAX_KEEP = 200;               // 记录份数上限（滚动清理）
const MAX_BYTES = 2 * 1024 * 1024;  // 单份记录上限
const pad2 = (n) => String(n).padStart(2, '0');
function _ts(d) {
  d = d || new Date();
  return d.getFullYear() + pad2(d.getMonth() + 1) + pad2(d.getDate())
    + '_' + pad2(d.getHours()) + pad2(d.getMinutes()) + pad2(d.getSeconds());
}

class AiHistoryStore {
  constructor(baseDir) {
    this.baseDir = baseDir;
  }

  static validName(name) { return NAME_RE.test(String(name || '')); }

  _indexFile() { return path.join(this.baseDir, 'index.json'); }

  _loadIndex() {
    try {
      const raw = JSON.parse(fs.readFileSync(this._indexFile(), 'utf8'));
      if (Array.isArray(raw)) return raw.filter(it => it && AiHistoryStore.validName(it.name));
    } catch (e) { /* 不存在或损坏视为空 */ }
    return [];
  }

  _saveIndex(items) {
    try {
      fs.mkdirSync(this.baseDir, { recursive: true });
      const tmp = this._indexFile() + '.tmp-' + process.pid;
      fs.writeFileSync(tmp, JSON.stringify(items, null, 2), 'utf8');
      fs.renameSync(tmp, this._indexFile());
    } catch (e) { /* 索引写失败不阻断：列表会退化为扫描目录 */ }
  }

  /** 保存一条分析记录。entry: { kind, title, model, content, ms, usage }。
   *  返回 { ok, name, meta } | { ok:false, error } */
  add(entry) {
    const content = String((entry && entry.content) == null ? '' : entry.content);
    if (!content.trim()) return { ok: false, error: '记录内容为空' };
    if (Buffer.byteLength(content, 'utf8') > MAX_BYTES) return { ok: false, error: '记录内容过大' };
    let name = 'r_' + _ts() + '.md';
    let seq = 0;
    try {
      fs.mkdirSync(this.baseDir, { recursive: true });
      while (fs.existsSync(path.join(this.baseDir, name))) {
        seq++;
        name = 'r_' + _ts() + '_' + seq + '.md';
      }
      const tmp = path.join(this.baseDir, name + '.tmp-' + process.pid);
      fs.writeFileSync(tmp, content, 'utf8');
      fs.renameSync(tmp, path.join(this.baseDir, name));
    } catch (err) {
      return { ok: false, error: '记录写入失败：' + ((err && err.message) || err) };
    }
    const meta = {
      name,
      at: Date.now(),
      kind: String((entry && entry.kind) || '').slice(0, 20),
      title: String((entry && entry.title) || '').slice(0, 200),
      model: String((entry && entry.model) || '').slice(0, 100),
      ms: Math.max(0, Math.floor(Number(entry && entry.ms) || 0)),
      inTokens: Math.max(0, Math.floor(Number(entry && entry.usage && entry.usage.prompt_tokens) || 0)),
      outTokens: Math.max(0, Math.floor(Number(entry && entry.usage && entry.usage.completion_tokens) || 0)),
      bytes: Buffer.byteLength(content, 'utf8')
    };
    const items = this._loadIndex();
    items.unshift(meta);
    this._trim(items);
    this._saveIndex(items);
    return { ok: true, name, meta };
  }

  /** 记录列表（时间倒序）。索引与文件实况对账：索引中文件已丢失的条目剔除；
   *  索引缺失/损坏时用目录扫描兜底重建（手工删除/旧版场景） */
  list() {
    const items = [];
    const known = new Set();
    for (const it of this._loadIndex()) {
      let st;
      try { st = fs.lstatSync(path.join(this.baseDir, it.name)); } catch (e) { continue; }
      if (!st.isFile() || st.isSymbolicLink()) continue;
      known.add(it.name);
      items.push(it);
    }
    try {
      for (const f of fs.readdirSync(this.baseDir)) {
        if (!AiHistoryStore.validName(f) || known.has(f)) continue;
        let st;
        try { st = fs.lstatSync(path.join(this.baseDir, f)); } catch (e) { continue; }
        if (!st.isFile() || st.isSymbolicLink()) continue;
        items.push({ name: f, at: st.mtimeMs, kind: '', title: '', model: '', ms: 0, inTokens: 0, outTokens: 0, bytes: st.size });
      }
    } catch (e) { /* 目录不存在 */ }
    items.sort((a, b) => (b.at - a.at) || (a.name < b.name ? 1 : -1));
    return { ok: true, items };
  }

  /** 读取一份记录内容 */
  read(name) {
    if (!AiHistoryStore.validName(name)) return { ok: false, error: '非法的记录文件名' };
    const full = path.join(this.baseDir, name);
    if (!full.startsWith(path.resolve(this.baseDir) + path.sep)) return { ok: false, error: '非法的记录文件名' }; // 边界终判（name 已过白名单，纵深）
    try {
      const st = fs.lstatSync(full);
      if (!st.isFile() || st.isSymbolicLink()) return { ok: false, error: '记录不存在' };
      if (st.size > MAX_BYTES) return { ok: false, error: '记录文件过大' };
      return { ok: true, content: fs.readFileSync(full, 'utf8') };
    } catch (err) {
      return { ok: false, error: '记录不存在或读取失败' };
    }
  }

  /** 删除一份记录 */
  remove(name) {
    if (!AiHistoryStore.validName(name)) return { ok: false, error: '非法的记录文件名' };
    try {
      fs.unlinkSync(path.join(this.baseDir, name));
    } catch (err) {
      if (err && err.code === 'ENOENT') return { ok: false, error: '记录不存在' };
      return { ok: false, error: '删除失败：' + ((err && err.code) || '') + ((err && err.message) || err || '') };
    }
    this._saveIndex(this._loadIndex().filter(it => it.name !== name));
    return { ok: true, removed: 1 };
  }

  /** 清空全部记录 */
  clear() {
    const all = this.list().items;
    const failed = [];
    for (const it of all) {
      try { fs.unlinkSync(path.join(this.baseDir, it.name)); }
      catch (err) { failed.push(it.name); }
    }
    this._saveIndex([]);
    return { ok: failed.length === 0, removed: all.length - failed.length, failed };
  }

  /** 滚动清理：仅保留最新 keep 份（索引内已按时间倒序） */
  _trim(items, keep) {
    keep = Math.floor(Number(keep));
    if (!(keep >= 1)) keep = MAX_KEEP;
    keep = Math.min(keep, MAX_KEEP);
    for (const it of items.slice(keep)) {
      try { fs.unlinkSync(path.join(this.baseDir, it.name)); } catch (e) { /* ignore */ }
    }
    if (items.length > keep) items.length = keep;
  }
}

module.exports = {
  AiClient, AiHistoryStore,
  validateBaseUrl, chatEndpoint, claudeEndpoint, modelsEndpoint, validateProtocol, maskKey, truncateText,
  buildConfigPrompt, buildLogPrompt, buildShellPrompt, buildCompliancePrompt, buildDailyReportPrompt, parseShellCommands, buildRequestBody, buildClaudeRequestBody,
  parseSseChunk, parseChatResponse, parseClaudeResponse, parseModelsResponse, httpErrorMessage,
  DATA_BEGIN, DATA_END, UNTRUSTED_NOTE, CFG_SYSTEM_PROMPT, LOG_SYSTEM_PROMPT, COMP_SYSTEM_PROMPT, DAILY_SYSTEM_PROMPT, SHELL_SYSTEM_PROMPT, SHELL_DEVICE_TYPES, SHELL_KINDS,
  CONNECT_TIMEOUT_MS, IDLE_TIMEOUT_MS, MAX_RESPONSE_BYTES, DEFAULT_MAX_INPUT_KB,
  CLAUDE_VERSION, DEFAULT_CLAUDE_MAX_TOKENS, MAX_KEEP, MAX_BYTES
};
