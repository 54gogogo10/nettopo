// @ts-check
/* ============================================================
 * NetTopo app-ai.js —— AI 解析、设置、巡检日报与历史记录
 * 阶段 2 从 app.js 抽出；依赖 app-core.js 的共享状态与晚绑定桥。
 * ============================================================ */
(function () {
'use strict';
const { U, $, state } = TopoApp.core;
// 仍留在 app.js 的公共函数：晚绑定，调用时再解析（见 app-core.js 的 late 代理）
const { toast, confirmBox, openModal } = TopoApp.late;

/* ================= AI 解析（LLM 解析设备配置 / 日志） ================= */
/** 桌面桥探测：AI 调用全部经主进程发起（渲染层 CSP 禁止直连外网），浏览器环境降级提示 */
function aiBridge() {
  if (!window.topoAI || !window.topoAI.analyze) { toast('AI 功能需要桌面版（Electron）环境'); return null; }
  return window.topoAI;
}
const AI_KIND_LB = { config: '配置解析', syslog: 'Syslog 日志', monlog: '监控采集日志' };

/** 知名 AI 供应商预设：下拉选择后自动填充 API 地址与模型名（均可再手改） */
const AI_PROVIDERS = [
  { id: 'openai', label: 'OpenAI', baseUrl: 'https://api.openai.com/v1', model: 'gpt-4o', protocol: 'openai' },
  { id: 'claude', label: 'Anthropic Claude', baseUrl: 'https://api.anthropic.com', model: 'claude-sonnet-4-5', protocol: 'claude' },
  { id: 'deepseek', label: 'DeepSeek（深度求索）', baseUrl: 'https://api.deepseek.com/v1', model: 'deepseek-chat', protocol: 'openai' },
  { id: 'zhipu', label: '智谱 GLM（bigmodel.cn）', baseUrl: 'https://open.bigmodel.cn/api/paas/v4', model: 'glm-4.6', protocol: 'openai' },
  { id: 'qwen', label: '通义千问（阿里云百炼）', baseUrl: 'https://dashscope.aliyuncs.com/compatible-mode/v1', model: 'qwen-plus', protocol: 'openai' },
  { id: 'kimi', label: 'Kimi（月之暗面）', baseUrl: 'https://api.moonshot.cn/v1', model: 'kimi-k2', protocol: 'openai' },
  { id: 'siliconflow', label: '硅基流动 SiliconFlow', baseUrl: 'https://api.siliconflow.cn/v1', model: 'deepseek-ai/DeepSeek-V3', protocol: 'openai' },
  { id: 'openrouter', label: 'OpenRouter', baseUrl: 'https://openrouter.ai/api/v1', model: 'anthropic/claude-sonnet-4.5', protocol: 'openai' },
  { id: 'ollama', label: 'Ollama（本机）', baseUrl: 'http://127.0.0.1:11434/v1', model: 'llama3', protocol: 'openai' },
  { id: 'custom', label: '自定义（OpenAI 兼容）', baseUrl: '', model: '', protocol: 'openai' },
  { id: 'custom-claude', label: '自定义（Claude 协议）', baseUrl: '', model: '', protocol: 'claude' }
];

async function saveAiSettings(ai, v) {
  const maxKb = Math.floor(Number(v.maxInputKB));
  try {
    return await ai.setConfig({
      baseUrl: String(v.baseUrl || '').trim(),
      model: String(v.model || '').trim(),
      apiKey: String(v.apiKey || ''),
      maxInputKB: Number.isFinite(maxKb) && maxKb > 0 ? maxKb : 100,
      protocol: v.protocol
    });
  } catch (e) { return { ok: false, error: String((e && e.message) || e) }; }
}

/** AI 设置：供应商预设下拉 / API 地址 / API Key（只填不读，回显脱敏）/ 模型名 / 输入上限 + 连通性测试 */
async function openAiSettings() {
  const ai = aiBridge(); if (!ai) return;
  let cfg = { baseUrl: '', model: '', maxInputKB: 100, protocol: 'openai', apiKeySet: false, apiKeyMasked: '' };
  try { const r = await ai.getConfig(); if (r && r.ok) cfg = r; } catch (e) { /* 首次使用无配置 */ }
  // 预设匹配：API 地址与某预设一致 → 选中该预设；否则按协议落到自定义项
  const normBase = (s) => String(s || '').trim().replace(/\/+$/, '').toLowerCase();
  let matched = AI_PROVIDERS.find(p => p.baseUrl && normBase(p.baseUrl) === normBase(cfg.baseUrl))
    || AI_PROVIDERS.find(p => p.id === (cfg.protocol === 'claude' ? 'custom-claude' : 'custom'));
  let protocol = matched.protocol; // 协议由选中的预设决定（选择后可自由改地址/模型，协议保持）
  openModal({
    title: 'AI 设置',
    sub: '支持 OpenAI 兼容接口与 Anthropic Claude 协议的大模型服务：下拉选择知名供应商自动填充地址与模型名（均可手改），'
      + '也可选「自定义」接入任意兼容服务或本机 Ollama。API Key 经系统加密保存在本机 settings.json，界面只显示脱敏形式；使用 http:// 地址时数据明文传输，请注意。',
    width: 560,
    fields: [
      { name: 'provider', label: '服务商预设', type: 'select', options: AI_PROVIDERS.map(p => [p.id, p.label]), value: matched.id },
      { name: 'baseUrl', label: 'API 地址', type: 'text', required: true, value: cfg.baseUrl, ph: '例如 https://api.deepseek.com/v1 或 http://127.0.0.1:11434/v1' },
      { name: 'apiKey', label: 'API Key', type: 'password', value: '', ph: cfg.apiKeySet ? (cfg.apiKeyHttpBlocked ? '已保存但当前为 http 地址，不会自动发送；如需使用请在此重新填写' : '已保存（' + cfg.apiKeyMasked + '），留空表示保持不变') : 'sk-…（本地服务可留空）' },
      { name: 'model', label: '模型名', type: 'text', required: true, value: cfg.model, ph: '例如 deepseek-chat / claude-sonnet-4-5 / glm-4.6' },
      { name: 'maxInputKB', label: '单次发送上限（KB，超出部分自动截断）', type: 'text', value: String(cfg.maxInputKB || 100) }
    ],
    submit: '保存',
    onSubmit: async (v) => {
      const r = await saveAiSettings(ai, Object.assign(v, { protocol }));
      toast(r && r.ok ? 'AI 设置已保存' : '保存失败：' + ((r && r.error) || '未知错误'));
    }
  });
  // 预设联动：切换供应商自动填充地址与模型（自定义项不覆盖已填内容，仅切换协议）
  const ov = $('#modalRoot').lastElementChild;
  const form = ov && ov.querySelector('form');
  if (!form) return;
  const provSel = form.elements.provider;
  provSel.addEventListener('change', () => {
    const p = AI_PROVIDERS.find(x => x.id === provSel.value);
    if (!p) return;
    protocol = p.protocol;
    if (p.baseUrl) form.elements.baseUrl.value = p.baseUrl;
    if (p.model) form.elements.model.value = p.model;
    if (!p.baseUrl && !p.model) {
      form.elements.baseUrl.value = '';
      form.elements.baseUrl.placeholder = p.protocol === 'claude'
        ? 'Claude 协议服务地址，例如 https://api.anthropic.com'
        : 'OpenAI 兼容服务地址，例如 https://api.deepseek.com/v1';
    }
  });
  // 模型名旁追加「拉取模型」：按当前表单的地址/Key/协议取服务端模型列表，
  // 结果显示在下方显式 <select> 下拉中（datalist 原生弹层在深色弹窗下不可靠），点选即填入，输入框保留手填
  const modelInput = form.elements.model;
  const modelWrap = document.createElement('div');
  modelWrap.style.cssText = 'display:flex;gap:6px;width:100%;flex-wrap:wrap;align-items:center';
  modelInput.replaceWith(modelWrap);
  modelInput.style.flex = '1';
  modelInput.style.minWidth = '0';
  modelInput.style.width = 'auto';
  modelWrap.appendChild(modelInput);
  const fetchBtn = document.createElement('button');
  fetchBtn.type = 'button'; fetchBtn.className = 'tb'; fetchBtn.textContent = '拉取模型';
  fetchBtn.title = '按当前 API 地址与 Key 拉取该服务支持的模型列表';
  modelWrap.appendChild(fetchBtn);
  let modelSel = null;
  fetchBtn.onclick = async () => {
    fetchBtn.disabled = true; fetchBtn.textContent = '拉取中…';
    const r = await ai.listModels({
      baseUrl: form.elements.baseUrl.value.trim(),
      apiKey: form.elements.apiKey.value,
      protocol
    }).catch((err) => ({ ok: false, error: String((err && err.message) || err) }));
    fetchBtn.disabled = false; fetchBtn.textContent = '拉取模型';
    if (!(r && r.ok && Array.isArray(r.models) && r.models.length)) {
      toast('拉取失败：' + ((r && r.error) || '服务未返回模型列表，请手动填写'));
      return;
    }
    if (!modelSel) {
      modelSel = document.createElement('select');
      modelSel.style.width = '100%';
      modelSel.addEventListener('change', () => { if (modelSel.value) modelInput.value = modelSel.value; });
      modelWrap.appendChild(modelSel); // flex-wrap 自动换行到输入框下方
    }
    modelSel.innerHTML = '<option value="">— 从服务返回的 ' + r.models.length + ' 个模型中选择 —</option>'
      + r.models.map(m => `<option value="${U.escHtml(m)}">${U.escHtml(m)}</option>`).join('');
    if (r.models.length === 1) modelInput.value = r.models[0];
    toast('已获取 ' + r.models.length + ' 个模型：在下方下拉中选择，或直接手填');
  };
  // 在操作区追加「保存并测试连接」：先保存当前表单值再发连通性测试请求
  const actions = ov.querySelector('.m-actions');
  if (!actions) return;
  // 已保存 Key 的清除通路（此前界面只能"留空保持"，Key 泄露/换服务商时无法从界面移除）
  if (cfg.apiKeySet) {
    const clearBtn = document.createElement('button');
    clearBtn.type = 'button'; clearBtn.className = 'tb'; clearBtn.textContent = '移除已保存的 Key';
    clearBtn.title = '删除本机经系统加密保存的 API Key（其它设置不受影响）';
    clearBtn.onclick = async () => {
      if (!(await confirmBox('移除本机保存的 API Key？移除后需重新填写才能使用 AI 解析。'))) return;
      let r = null;
      try { r = await ai.setConfig({ clearApiKey: true }); } catch (e) { r = null; }
      toast(r && r.ok ? '已移除保存的 API Key' : ('移除失败：' + ((r && r.error) || '未知错误')));
      if (r && r.ok) { form.elements.apiKey.value = ''; form.elements.apiKey.placeholder = 'sk-…（本地服务可留空）'; }
    };
    actions.insertBefore(clearBtn, actions.firstChild);
  }
  const btn = document.createElement('button');
  btn.type = 'button'; btn.className = 'tb'; btn.textContent = '保存并测试连接';
  btn.onclick = async () => {
    const v = {
      baseUrl: form.elements.baseUrl.value,
      apiKey: form.elements.apiKey.value,
      model: form.elements.model.value,
      maxInputKB: form.elements.maxInputKB.value,
      protocol
    };
    btn.disabled = true; btn.textContent = '测试中…';
    const saved = await saveAiSettings(ai, v);
    if (!saved || !saved.ok) {
      btn.disabled = false; btn.textContent = '保存并测试连接';
      toast('保存失败：' + ((saved && saved.error) || '未知错误'));
      return;
    }
    const r = await ai.test().catch((err) => ({ ok: false, error: String((err && err.message) || err) }));
    btn.disabled = false; btn.textContent = '保存并测试连接';
    if (r && r.ok) toast('连接成功（' + r.ms + 'ms）· 模型 ' + (r.model || '') + ' · 回复：' + (r.reply || 'OK'));
    else toast('连接失败：' + ((r && r.error) || '未知错误'));
  };
  actions.insertBefore(btn, actions.firstChild);
}

/** AI 巡检日报定时生成配置（默认关闭）：到点由主进程自动组装快照、调用 AI、存入「分析记录」并弹通知 */
async function openAiDailySchedule() {
  if (!window.topoAI || !window.topoAI.dailyGet) { toast('巡检日报定时需要桌面版（Electron）环境'); return; }
  let cur = null;
  try { cur = await window.topoAI.dailyGet(); } catch (e) { cur = null; }
  if (!cur || !cur.ok) { toast('读取定时配置失败'); return; }
  const root = $('#modalRoot');
  const ov = document.createElement('div');
  ov.className = 'overlay';
  ov.innerHTML = `
    <div class="modal" role="dialog" style="width:480px">
      <h3>AI 巡检日报 · 定时生成</h3>
      <div class="m-sub">每天到点自动汇总监控状态、磁盘/内存/负载指标、HTTP 探测与证书剩余天数、近期事件与近 7 天在线率，交 AI 生成中文巡检日报。生成结果保存到「AI ▾ 分析记录」，成功 / 失败均弹系统通知。</div>
      <div class="frow" style="display:flex;align-items:center;gap:12px;flex-wrap:wrap">
        <label style="display:flex;align-items:center;gap:6px;margin:0"><input id="adOn" type="checkbox"${cur.enabled ? ' checked' : ''}/>启用定时生成</label>
        <label style="display:flex;align-items:center;gap:6px;margin:0">每天 <input id="adTime" type="time" style="width:104px" value="${U.escHtml(cur.time || '08:00')}"/> 生成</label>
      </div>
      <div id="adHint" class="m-sub" style="margin:4px 0 0"></div>
      <div class="m-actions">
        <button type="button" class="tb" data-act="cancel">取消</button>
        <button type="button" class="tb primary" data-act="save">保存</button>
      </div>
    </div>`;
  root.appendChild(ov);
  ov.tabIndex = -1; ov.focus();
  const close = () => ov.remove();
  ov.addEventListener('pointerdown', (e) => { if (e.target === ov) close(); });
  ov.addEventListener('keydown', (e) => { if (e.key === 'Escape') { e.stopPropagation(); close(); } });
  const hint = ov.querySelector('#adHint');
  const renderHint = (r) => {
    const bits = [];
    if (!r.aiReady) bits.push('<span style="color:var(--danger)">尚未配置 AI 服务：请先在「AI ▾ AI 设置」中填写地址与模型名，否则到点会跳过生成</span>');
    else bits.push('AI 服务已配置。');
    if (r.enabled && r.nextRun) bits.push('下次生成：' + U.fmtDateTime(new Date(r.nextRun)));
    hint.innerHTML = bits.join('<br/>');
  };
  renderHint(cur);
  ov.querySelector('[data-act=cancel]').onclick = close;
  ov.querySelector('[data-act=save]').onclick = async () => {
    const enabled = ov.querySelector('#adOn').checked;
    const time = ov.querySelector('#adTime').value;
    if (enabled && !time) { toast('请选择每天的生成时间'); return; }
    let r;
    try { r = await window.topoAI.dailySet({ enabled, time }); } catch (e) { r = { ok: false, error: String((e && e.message) || e) }; }
    if (!r || !r.ok) { toast((r && r.error) || '保存失败'); return; }
    close();
    toast(r.enabled ? ('已启用：每天 ' + r.time + ' 自动生成 AI 巡检日报') : '已关闭巡检日报定时生成');
  };
}

/** AI 解析主弹窗。kind: 'config'（配置备份）| 'logs'（设备日志）| 'compliance'（合规修复建议）| 'daily'（巡检日报）。
 *  compliance/daily 仅支持 preset 直开。preset: { title, load }——从备份/日志浏览器/合规报告/监控中心带入内容。 */
async function openAiAnalysis(kind, preset) {
  const ai = aiBridge(); if (!ai) return;
  if (kind !== 'config' && kind !== 'logs' && kind !== 'compliance' && kind !== 'daily') kind = 'config';
  if ((kind === 'compliance' || kind === 'daily') && !(preset && typeof preset.load === 'function')) return;
  const isCfg = kind === 'config';
  const isComp = kind === 'compliance';
  const isDaily = kind === 'daily';
  const headTitle = isCfg ? 'AI 解析设备配置' : isComp ? 'AI 合规修复建议' : isDaily ? 'AI 巡检日报' : 'AI 解析设备日志';
  const headSub = isCfg
    ? '调用大模型解读设备配置备份，输出中文分析报告（设备概况 / 接口与 IP / 路由交换 / 安全配置 / 风险 / 优化建议）。分析内容会发送到「AI 设置」中配置的服务。'
    : isComp
    ? '调用大模型为合规违规项生成修复命令序列（含进入/退出配置模式命令，无法自动修复的项会标注需人工评估）。违规清单会发送到「AI 设置」中配置的服务；修复命令执行前请人工核对。'
    : isDaily
    ? '调用大模型解读监控巡检数据快照（设备状态 / 近期事件 / 在线率），输出中文巡检日报（总体状况 / 需重点关注设备 / 事件分析 / 运维建议）。巡检数据会发送到「AI 设置」中配置的服务。'
    : '调用大模型解读设备日志（监控采集日志 / Syslog 服务日志），输出中文分析报告（概况 / 级别统计 / 关键事件 / 异常迹象 / 根因推测）。分析内容会发送到「AI 设置」中配置的服务。';
  const root = $('#modalRoot');
  const ov = document.createElement('div');
  ov.className = 'overlay';
  ov.innerHTML = `
    <div class="modal ai-dialog" role="dialog" style="width:1080px;height:82vh">
      <h3>${headTitle}</h3>
      <div class="m-sub">${headSub}</div>
      <div class="ai-main">
        <div class="ai-side" id="aiSide">
          ${isCfg ? `
          <div class="ai-nav"><label>设备（配置备份）</label><select id="aiDevice"></select></div>
          <div class="ai-list" id="aiFiles"></div>
          ` : `
          <div class="ai-nav"><label>日志来源</label><select id="aiSource">
            <option value="monlog">监控采集日志（SSH / Telnet）</option>
            <option value="syslog">Syslog 服务日志</option>
          </select></div>
          <div class="ai-nav"><label>主机</label><select id="aiHost"></select></div>
          <div class="ai-nav"><label>日期</label><select id="aiDate"></select></div>
          <div class="ai-list" id="aiFiles"></div>
          `}
          <div class="ai-extra"><label>附加要求（可选）</label><textarea id="aiExtra" placeholder="例如：重点检查 ACL 与口令加密 / 关注凌晨的异常登录"></textarea></div>
        </div>
        <div class="ai-body">
          <div class="ai-toolbar">
            <span id="aiStatus" class="ai-status">请选择内容后点击「开始解析」</span>
            <button type="button" class="tb primary" id="aiRun">开始解析</button>
            <button type="button" class="tb" id="aiStop" disabled>停止</button>
            <button type="button" class="tb" id="aiCopy" disabled>复制结果</button>
            <button type="button" class="tb" id="aiExport" disabled>导出 Markdown</button>
            <button type="button" class="tb" data-act="close">关闭</button>
          </div>
          <pre class="ai-result" id="aiResult" spellcheck="false">（尚未解析）</pre>
          <div class="ai-meta" id="aiMeta"></div>
        </div>
      </div>
    </div>`;
  root.appendChild(ov);
  ov.tabIndex = -1; ov.focus();
  const statusEl = ov.querySelector('#aiStatus');
  const resultEl = ov.querySelector('#aiResult');
  const metaEl = ov.querySelector('#aiMeta');
  const runBtn = ov.querySelector('#aiRun');
  const stopBtn = ov.querySelector('#aiStop');
  const copyBtn = ov.querySelector('#aiCopy');
  const exportBtn = ov.querySelector('#aiExport');
  const filesEl = ov.querySelector('#aiFiles');
  let running = false;
  let unsub = null;
  let lastResult = null;  // { text, ms, usage, model }
  let source = null;      // { kind:'config'|'syslog'|'monlog', title, load(): Promise<string> }
  const setStatus = (msg, isRun) => { statusEl.textContent = msg; statusEl.classList.toggle('run', !!isRun); };
  const updateBtns = () => {
    runBtn.disabled = running || !source;
    stopBtn.disabled = !running;
    copyBtn.disabled = running || !lastResult;
    exportBtn.disabled = running || !lastResult;
  };
  const copyText = (text) => {
    if (window.topoShell && window.topoShell.copyText) { window.topoShell.copyText(text); toast('已复制到剪贴板'); return; }
    navigator.clipboard.writeText(text).then(() => toast('已复制到剪贴板'), () => toast('复制失败'));
  };
  const exportMd = () => {
    if (!lastResult) return;
    const name = 'AI解析-' + String(source ? source.title : '结果').replace(/[\\/:*?"<>|]/g, '_') + '.md';
    const a = document.createElement('a');
    a.href = URL.createObjectURL(new Blob([lastResult.text], { type: 'text/markdown' }));
    a.download = name;
    a.click();
    setTimeout(() => { try { URL.revokeObjectURL(a.href); } catch (e) { /* ignore */ } }, 5000);
  };
  const close = () => {
    if (running && ai.cancel) ai.cancel().catch(() => {});
    if (unsub) { unsub(); unsub = null; }
    ov.remove();
  };
  ov.addEventListener('pointerdown', (e) => { if (e.target === ov) close(); });
  ov.addEventListener('keydown', (e) => { if (e.key === 'Escape') { e.stopPropagation(); close(); } });
  ov.querySelector('[data-act=close]').onclick = close;
  copyBtn.onclick = () => { if (lastResult) copyText(lastResult.text); };
  exportBtn.onclick = exportMd;

  /* ---- 开始解析：读内容 → 检查配置 → 流式接收 ---- */
  const runAnalyze = async () => {
    if (running || !source) return;
    // 先占位再 await：两次异步读取（getConfig / load）期间按钮仍可点，连点会覆盖 unsub
    // 造成 ai:chunk 监听器泄漏，且第二次请求被主进程单飞拒绝后按钮状态错乱
    running = true;
    updateBtns();
    let cfg = null;
    try { cfg = await ai.getConfig(); } catch (e) { /* ignore */ }
    if (!cfg || !cfg.ok || !cfg.baseUrl || !cfg.model) {
      running = false; updateBtns();
      toast('请先在「AI 设置」中配置 API 地址与模型名');
      openAiSettings();
      return;
    }
    let content = '';
    setStatus('正在读取内容…', true);
    try { content = source.load ? await source.load() : String(source.content || ''); }
    catch (e) { running = false; setStatus('读取内容失败：' + String((e && e.message) || e)); updateBtns(); return; }
    if (!String(content).trim()) { running = false; setStatus('内容为空，无法解析'); updateBtns(); return; }
    lastResult = null;
    resultEl.textContent = '';
    metaEl.textContent = '';
    setStatus('解析中…（长文本可能需要数十秒，可随时「停止」）', true);
    unsub = ai.onChunk((d) => {
      if (d && d.text) {
        resultEl.textContent += d.text;
        resultEl.scrollTop = resultEl.scrollHeight;
      }
    });
    const extraEl = ov.querySelector('#aiExtra');
    const extra = extraEl ? extraEl.value.trim() : '';
    const r = await ai.analyze({ kind: source.kind, title: source.title, content, extra })
      .catch((err) => ({ ok: false, error: String((err && err.message) || err) }));
    if (unsub) { unsub(); unsub = null; }
    running = false;
    if (r && r.ok) {
      lastResult = r;
      resultEl.textContent = r.text;
      setStatus('解析完成');
      metaEl.textContent = '用时 ' + Math.round((r.ms || 0) / 1000) + ' 秒 · 模型 ' + (r.model || '')
        + (r.usage ? ' · 输入 ' + (r.usage.prompt_tokens || 0) + ' / 输出 ' + (r.usage.completion_tokens || 0) + ' tokens' : '')
        + ' · 结果已保存到「分析记录」';
    } else if (r && r.cancelled) {
      setStatus('已取消');
      resultEl.textContent = (resultEl.textContent ? resultEl.textContent + '\n\n' : '') + '（已取消）';
    } else {
      setStatus('解析失败');
      resultEl.textContent = '解析失败：' + ((r && r.error) || '未知错误') + '\n\n请检查「AI 设置」中的 API 地址 / Key / 模型名，以及服务是否可用。';
    }
    updateBtns();
  };
  runBtn.onclick = runAnalyze;
  stopBtn.onclick = () => { if (running) { setStatus('正在停止…', true); ai.cancel().catch(() => {}); } };

  /* ---- 内容选择（preset 直开 / 配置备份 / 设备日志） ---- */
  const setSource = (src, tip) => {
    source = src;
    setStatus(tip);
    updateBtns();
  };
  if (preset && typeof preset.load === 'function') {
    // 快捷入口：从备份中心 / 日志浏览器 / 合规报告带入当前内容，隐藏左侧选择区
    ov.querySelector('#aiSide').style.display = 'none';
    ov.querySelector('h3').textContent = headTitle + ' · ' + (preset.title || '');
    setSource({ kind: isCfg ? 'config' : isComp ? 'compliance' : isDaily ? 'daily' : 'monlog', title: preset.title || '当前内容', load: preset.load },
      '已选择：' + (preset.title || '当前内容') + '，点击「开始解析」');
    return;
  }

  if (isCfg) {
    // 配置备份：设备(主机)下拉 + 备份文件列表（数据口 topoConfigBackup，与备份中心一致）
    const devSel = ov.querySelector('#aiDevice');
    let hostsItems = [];
    let curCfg = { device: '', host: '' };
    const loadFiles = async () => {
      if (!curCfg.device) { filesEl.innerHTML = '<div class="ai-empty">暂无配置备份（在监控中开启「自动备份」后生成）</div>'; setSource(null, '暂无可用配置备份'); return; }
      let items = [];
      try { const r = await window.topoConfigBackup.list(curCfg.device, curCfg.host); items = (r && r.ok && r.items) || []; } catch (e) { /* ignore */ }
      filesEl.innerHTML = items.map(f =>
        `<div class="ai-item" data-name="${U.escHtml(f.name)}"><span class="nm">${U.escHtml(f.name)}</span><span class="sub">${U.fmtDateTime(new Date(f.time))} · ${U.fmtSize(f.size)}</span></div>`
      ).join('') || '<div class="ai-empty">该地址暂无备份</div>';
      filesEl.querySelectorAll('.ai-item').forEach(el => {
        el.onclick = () => {
          filesEl.querySelectorAll('.ai-item').forEach(x => x.classList.remove('sel'));
          el.classList.add('sel');
          const device = curCfg.device, host = curCfg.host, name = el.dataset.name;
          setSource({
            kind: 'config', title: device + '/' + host + '/' + name,
            load: async () => {
              const r = await window.topoConfigBackup.read(device, host, name);
              if (!r || !r.ok) throw new Error((r && r.error) || '读取备份失败');
              return r.content;
            }
          }, '已选择：' + name + '，点击「开始解析」');
        };
      });
      if (!items.length) setSource(null, '该地址暂无配置备份');
    };
    try {
      const r = await window.topoConfigBackup.hosts();
      hostsItems = (r && r.ok && Array.isArray(r.items)) ? r.items : [];
    } catch (e) { /* ignore */ }
    if (hostsItems.length) curCfg = { device: hostsItems[0].device, host: hostsItems[0].host };
    devSel.innerHTML = hostsItems.map(h =>
      `<option value="${U.escHtml(h.device + '@' + h.host)}"${h.device === curCfg.device && h.host === curCfg.host ? ' selected' : ''}>${U.escHtml(h.device)}（${U.escHtml(h.host)}）</option>`
    ).join('') || '<option value="">（暂无配置备份）</option>';
    devSel.onchange = () => {
      const it = hostsItems.find(h => h.device + '@' + h.host === devSel.value);
      if (it) { curCfg = { device: it.device, host: it.host }; loadFiles(); }
    };
    loadFiles();
  } else {
    // 设备日志：来源（监控采集 / Syslog）+ 主机 + 日期 + 文件列表
    const srcSel = ov.querySelector('#aiSource');
    const hostSel = ov.querySelector('#aiHost');
    const dateSel = ov.querySelector('#aiDate');
    let tree = []; // [{ host, dates: [{ date, files: [{name,size}] }] }]
    const curLog = { kind: 'monlog', host: '', date: '', file: '' };
    const loadTree = async () => {
      curLog.kind = srcSel.value;
      curLog.host = ''; curLog.date = ''; curLog.file = '';
      try {
        if (curLog.kind === 'monlog') {
          if (!window.topoMonitor || !window.topoMonitor.logsTree) throw new Error('监控日志不可用');
          const r = await window.topoMonitor.logsTree();
          tree = (r && r.ok && Array.isArray(r.devices) ? r.devices : []).map(d => ({ host: d.device, dates: d.dates || [] }));
        } else {
          if (!window.topoNetSvc || !window.topoNetSvc.syslogFiles) throw new Error('Syslog 日志不可用');
          const r = await window.topoNetSvc.syslogFiles();
          tree = (r && r.ok && Array.isArray(r.hosts) ? r.hosts : []).map(h => ({
            host: h.host,
            dates: (h.dates || []).map(x => ({ date: x.date, files: [{ name: x.name, size: x.size }] }))
          }));
        }
      } catch (e) { tree = []; }
      if (tree.length) { curLog.host = tree[0].host; curLog.date = tree[0].dates[0] ? tree[0].dates[0].date : ''; }
      renderLogNav();
    };
    const renderLogNav = () => {
      const curTree = tree.find(t => t.host === curLog.host);
      hostSel.innerHTML = tree.map(t => `<option value="${U.escHtml(t.host)}"${t.host === curLog.host ? ' selected' : ''}>${U.escHtml(t.host)}</option>`).join('') || '<option value="">（无日志）</option>';
      dateSel.innerHTML = (curTree ? curTree.dates : []).map(d => `<option value="${U.escHtml(d.date)}"${d.date === curLog.date ? ' selected' : ''}>${U.escHtml(d.date)}</option>`).join('') || '<option value="">（无日期）</option>';
      const dt = curTree && curTree.dates.find(x => x.date === curLog.date);
      const files = dt ? dt.files : [];
      filesEl.innerHTML = files.map(f =>
        `<div class="ai-item" data-name="${U.escHtml(f.name)}"><span class="nm">${U.escHtml(f.name)}</span><span class="sub">${U.fmtSize(f.size)}</span></div>`
      ).join('') || '<div class="ai-empty">该日期暂无日志文件</div>';
      filesEl.querySelectorAll('.ai-item').forEach(el => {
        el.onclick = () => {
          filesEl.querySelectorAll('.ai-item').forEach(x => x.classList.remove('sel'));
          el.classList.add('sel');
          const kind = curLog.kind, host = curLog.host, date = curLog.date, file = el.dataset.name;
          const load = kind === 'monlog'
            ? async () => {
              const r = await window.topoMonitor.logsRead(host, date, file);
              if (!r || !r.ok) throw new Error((r && r.error) || '读取日志失败');
              return r.content;
            }
            : async () => {
              const r = await window.topoNetSvc.syslogRead(host, date);
              if (!r || !r.ok) throw new Error((r && r.error) || '读取日志失败');
              return r.content;
            };
          setSource({ kind, title: host + '/' + date + '/' + file, load }, '已选择：' + host + '/' + date + '/' + file + '，点击「开始解析」');
        };
      });
      if (!files.length) setSource(null, '该日期暂无日志文件');
    };
    srcSel.onchange = loadTree;
    hostSel.onchange = () => {
      curLog.host = hostSel.value;
      const t = tree.find(x => x.host === curLog.host);
      curLog.date = t && t.dates[0] ? t.dates[0].date : '';
      renderLogNav();
    };
    dateSel.onchange = () => { curLog.date = dateSel.value; renderLogNav(); };
    loadTree();
  }
}

/** AI 分析记录：历史结果列表 + 查看 / 导出 / 删除 / 清空 */
async function openAiHistory() {
  const ai = aiBridge(); if (!ai) return;
  const root = $('#modalRoot');
  const ov = document.createElement('div');
  ov.className = 'overlay';
  ov.innerHTML = `
    <div class="modal ai-dialog" role="dialog" style="width:1080px;height:80vh">
      <h3>AI 分析记录</h3>
      <div class="m-sub">历次 AI 解析结果（存于本机 &lt;userData&gt;\\ai-analysis，最多保留 200 条），可回看、导出或删除。</div>
      <div class="ai-main">
        <div class="ai-side">
          <div class="ai-list" id="ahList"></div>
          <div class="ai-toolbar" style="margin:0">
            <button type="button" class="tb" id="ahRefresh">刷新</button>
            <button type="button" class="tb" id="ahClear">清空全部</button>
          </div>
        </div>
        <div class="ai-body">
          <div class="ai-toolbar">
            <span id="ahStatus" class="ai-status"></span>
            <button type="button" class="tb" id="ahCopy" disabled>复制</button>
            <button type="button" class="tb" id="ahExport" disabled>导出 Markdown</button>
            <button type="button" class="tb" id="ahDelete" disabled>删除此条</button>
            <button type="button" class="tb" data-act="close">关闭</button>
          </div>
          <pre class="ai-result" id="ahResult" spellcheck="false">（选择左侧记录查看）</pre>
          <div class="ai-meta" id="ahMeta"></div>
        </div>
      </div>
    </div>`;
  root.appendChild(ov);
  ov.tabIndex = -1; ov.focus();
  const listEl = ov.querySelector('#ahList');
  const resultEl = ov.querySelector('#ahResult');
  const metaEl = ov.querySelector('#ahMeta');
  const statusEl = ov.querySelector('#ahStatus');
  const copyBtn = ov.querySelector('#ahCopy');
  const exportBtn = ov.querySelector('#ahExport');
  const delBtn = ov.querySelector('#ahDelete');
  let items = [];
  let curName = '';
  let curText = '';
  const close = () => ov.remove();
  ov.addEventListener('pointerdown', (e) => { if (e.target === ov) close(); });
  ov.addEventListener('keydown', (e) => { if (e.key === 'Escape') { e.stopPropagation(); close(); } });
  ov.querySelector('[data-act=close]').onclick = close;
  ov.querySelector('#ahRefresh').onclick = load;
  ov.querySelector('#ahClear').onclick = async () => {
    if (!items.length) { toast('暂无记录'); return; }
    if (!(await confirmBox('确定清空全部 ' + items.length + ' 条分析记录？此操作不可恢复。'))) return;
    const r = await ai.historyClear().catch(() => null);
    if (r && r.ok) { curName = ''; curText = ''; resultEl.textContent = '（选择左侧记录查看）'; metaEl.textContent = ''; statusEl.textContent = ''; copyBtn.disabled = exportBtn.disabled = delBtn.disabled = true; toast('已清空'); }
    else toast('清空失败：' + ((r && r.error) || '未知错误'));
    load();
  };
  const copyText = (text) => {
    if (window.topoShell && window.topoShell.copyText) { window.topoShell.copyText(text); toast('已复制到剪贴板'); return; }
    navigator.clipboard.writeText(text).then(() => toast('已复制到剪贴板'), () => toast('复制失败'));
  };
  copyBtn.onclick = () => { if (curText) copyText(curText); };
  exportBtn.onclick = () => {
    if (!curText) return;
    const meta = items.find(i => i.name === curName);
    const label = meta ? (meta.title || meta.name) : curName;
    const a = document.createElement('a');
    a.href = URL.createObjectURL(new Blob([curText], { type: 'text/markdown' }));
    a.download = 'AI解析-' + String(label).replace(/[\\/:*?"<>|]/g, '_') + '.md';
    a.click();
    setTimeout(() => { try { URL.revokeObjectURL(a.href); } catch (e) { /* ignore */ } }, 5000);
  };
  delBtn.onclick = async () => {
    if (!curName) return;
    const r = await ai.historyRemove(curName).catch(() => null);
    if (r && r.ok) {
      curName = ''; curText = '';
      resultEl.textContent = '（选择左侧记录查看）';
      metaEl.textContent = ''; statusEl.textContent = '';
      copyBtn.disabled = exportBtn.disabled = delBtn.disabled = true;
      toast('已删除');
    } else toast('删除失败：' + ((r && r.error) || '未知错误'));
    load();
  };
  const view = async (name) => {
    curName = name;
    const r = await ai.historyRead(name).catch(() => null);
    if (r && r.ok) {
      curText = r.content;
      resultEl.textContent = r.content;
      copyBtn.disabled = exportBtn.disabled = delBtn.disabled = false;
    } else {
      curText = '';
      resultEl.textContent = '（读取失败：' + ((r && r.error) || '未知错误') + '）';
      copyBtn.disabled = exportBtn.disabled = delBtn.disabled = true;
    }
    const meta = items.find(i => i.name === name);
    statusEl.textContent = name;
    metaEl.textContent = meta
      ? [AI_KIND_LB[meta.kind] || meta.kind || '解析', meta.title, meta.model, meta.ms ? Math.round(meta.ms / 1000) + ' 秒' : '',
        (meta.inTokens || meta.outTokens) ? 'tokens ' + meta.inTokens + '/' + meta.outTokens : '', U.fmtSize(meta.bytes || 0)].filter(Boolean).join(' · ')
      : '';
    renderList();
  };
  const renderList = () => {
    listEl.innerHTML = items.map(it =>
      `<div class="ai-item${it.name === curName ? ' sel' : ''}" data-name="${U.escHtml(it.name)}"><span class="nm">${U.fmtDateTime(new Date(it.at))} · ${U.escHtml(AI_KIND_LB[it.kind] || it.kind || '解析')}</span><span class="sub">${U.escHtml(it.title || '（无标题）')}${it.model ? ' · ' + U.escHtml(it.model) : ''}</span></div>`
    ).join('') || '<div class="ai-empty">暂无分析记录（完成一次 AI 解析后自动保存）</div>';
    listEl.querySelectorAll('.ai-item').forEach(el => { el.onclick = () => view(el.dataset.name); });
  };
  async function load() {
    const r = await ai.historyList().catch(() => null);
    items = (r && r.ok && Array.isArray(r.items)) ? r.items : [];
    if (curName && !items.some(i => i.name === curName)) { curName = ''; curText = ''; resultEl.textContent = '（选择左侧记录查看）'; }
    renderList();
  }
  load();
}

TopoApp.features.ai = { aiBridge, saveAiSettings, openAiSettings, openAiDailySchedule, openAiAnalysis, openAiHistory };
Object.assign(TopoApp.fns, TopoApp.features.ai);
})();
