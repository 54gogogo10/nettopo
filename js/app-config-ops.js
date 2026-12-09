// @ts-check
/* ============================================================
 * NetTopo app-config-ops.js —— 团队基线包、配置合规检查与功能域聚合入口
 * 阶段 4 从 app-config-ops.js 拆出；依赖 app-core.js 的共享状态与晚绑定桥。
 * ============================================================ */
(function () {
'use strict';
const { U, $, state } = TopoApp.core;
// 仍留在 app.js 的公共函数：晚绑定，调用时再解析（见 app-core.js 的 late 代理）
const { toast, confirmBox, openModal, bindCredPicker, credPickerHtml, hydrateCredPickers,
        trustedFpOf, rememberTrustedFp, fallbackCopy, monitorCredOf, normalizeMonitorHosts,
        openAiAnalysis, getCredCache } = TopoApp.late;

// 下发/历史与配置生成（分别由 app-config-deploy.js / app-config-gen.js 先加载）
const { openConfigIgnoreRules, deployTargetsOf, deployBaselineOf, openConfigDeploy, openDeployHistory } = TopoApp.features.configDeployOps;
const { cfgVendorOptions, cfgVendorOptionList, openConfigGen, openCfgDevicePicker, openConfigTemplateManager } = TopoApp.features.configGen;

/* ================= 团队基线包（合规规则集 + 自定义模板 的导入导出） =================
 * 规则集与模板此前只活在本机：三个人的网络组各配一套基线，改一条要挨个通知，最后没人维护。
 * 基线包是一个 JSON 文件（含格式版本号），导出即发同事；导入前逐项白名单清洗：
 * 正则逐条编译（写坏的那条丢弃并计数），配置模板键走原型污染白名单。 */
function openTeamPackImport() {
  const root = $('#modalRoot');
  const ov = document.createElement('div');
  ov.className = 'overlay';
  ov.innerHTML = `
    <div class="modal" role="dialog" style="width:760px;height:76vh;display:flex;flex-direction:column">
      <h3>导入团队基线包</h3>
      <div class="m-sub">粘贴同事发来的基线包 JSON（「配置合规检查 ▾ 导出基线包…」生成）。导入前会逐项清洗：<b>写坏的正则会被丢弃并如实计数</b>，配置模板键走安全白名单，不会污染本机数据。</div>
      <div class="frow" style="flex:1;min-height:0;display:flex;flex-direction:column">
        <label>基线包 JSON</label>
        <textarea id="tpText" spellcheck="false" style="flex:1;min-height:140px;font-family:ui-monospace,Consolas,monospace;font-size:12px" placeholder='{"format":"nettopo-team-pack","formatVersion":1,…}'></textarea>
      </div>
      <div class="frow" style="display:flex;gap:14px;align-items:center;margin:6px 0">
        <label style="display:flex;align-items:center;gap:5px;margin:0"><input type="radio" name="tpMode" value="merge" checked/> 合并（同名覆盖，其余保留）</label>
        <label style="display:flex;align-items:center;gap:5px;margin:0"><input type="radio" name="tpMode" value="replace"/> 整体替换本机规则集与模板</label>
      </div>
      <div id="tpPrev" class="m-sub" style="min-height:38px;margin:2px 0"></div>
      <div class="m-actions">
        <button type="button" class="tb" id="tpCheck">解析预览</button>
        <span style="flex:1"></span>
        <button type="button" class="tb" data-act="close">关闭</button>
        <button type="button" class="tb primary" id="tpApply" disabled>导入</button>
      </div>
    </div>`;
  root.appendChild(ov);
  ov.tabIndex = -1; ov.focus();
  const close = () => ov.remove();
  ov.addEventListener('pointerdown', (e) => { if (e.target === ov) close(); });
  ov.addEventListener('keydown', (e) => { if (e.key === 'Escape') { e.stopPropagation(); close(); } });
  ov.querySelector('[data-act=close]').onclick = close;
  const ta = ov.querySelector('#tpText'), prevEl = ov.querySelector('#tpPrev'), applyBtn = ov.querySelector('#tpApply');
  let parsed = null;
  const doParse = () => {
    const r = U.parseTeamPack(ta.value);
    parsed = r.ok ? r : null;
    applyBtn.disabled = !r.ok;
    if (!r.ok) { prevEl.innerHTML = '<span style="color:var(--danger)">' + U.escHtml(r.error) + '</span>'; return; }
    const st = r.stats, pk = r.pack;
    const drops = [];
    if (st.rulesDropped) drops.push('规则丢弃 ' + st.rulesDropped);
    if (st.templatesDropped) drops.push('模板丢弃 ' + st.templatesDropped);
    if (st.cfgTemplatesDropped) drops.push('配置模板丢弃 ' + st.cfgTemplatesDropped);
    prevEl.innerHTML = '格式版本 v' + pk.formatVersion + (pk.appVersion ? '（导出自 ' + U.escHtml(pk.appVersion) + '）' : '') + '：合规规则 <b>' + st.rules + '</b> 条'
      + '、自定义合规模板 <b>' + st.templates + '</b> 套' + (pk.compliance.templates.length ? '（' + U.escHtml(pk.compliance.templates.map(t => t.name).join('、')) + '）' : '')
      + '、自定义配置模板 <b>' + st.cfgTemplates + '</b> 个'
      + (drops.length ? '<br><span style="color:#f59e0b">清洗丢弃：' + U.escHtml(drops.join('，')) + '（格式不合法或正则无法编译）</span>' : '');
  };
  ov.querySelector('#tpCheck').onclick = doParse;
  ta.addEventListener('paste', () => setTimeout(doParse, 0));
  applyBtn.onclick = () => {
    if (!parsed) return;
    const mode = (ov.querySelector('input[name=tpMode]:checked') || {}).value || 'merge';
    if (mode === 'replace' && !confirm('整体替换会清空本机现有的合规规则与自定义模板（建议先「导出基线包」备份）。继续？')) return;
    const r = U.applyTeamPack(parsed.pack, mode);
    if (!r || !r.ok) { toast('导入失败：' + ((r && r.error) || '未知错误')); return; }
    toast('已导入：规则 ' + r.applied.rules + ' 条、合规模板 ' + r.applied.templates + ' 套、配置模板 ' + r.applied.cfgTemplates + ' 个（'
      + (r.mode === 'replace' ? '整体替换' : '合并') + '）');
    close();
    try { openComplianceCheck(); } catch (e) { /* 打开失败不影响导入结果 */ }
  };
  setTimeout(() => { if (document.body.contains(ov)) ta.focus(); }, 200);
}

/* ================= 配置合规基线检查（本地规则扫描备份库） ================= */
function openComplianceCheck() {
  if (!window.topoConfigBackup) { toast('配置合规检查需要桌面版（Electron）环境'); return; }
  if (!U.complianceRules) U.loadComplianceRules();
  const root = $('#modalRoot');
  const ov = document.createElement('div');
  ov.className = 'overlay';
  ov.innerHTML = `
    <div class="modal" role="dialog" style="width:880px;height:82vh;display:flex;flex-direction:column">
      <h3>配置合规基线检查</h3>
      <div class="m-sub">对配置备份库中各地址的<b>最新备份</b>执行本地规则扫描（纯本机，不上传）。内置多套基线模板（等保通用 / 最小快速 / 华为 / 思科 / 接入层），也可把当前规则<b>另存为模板</b>，按需加载后扫描；监控「自动合规」同样使用下方当前规则集。规则为逐行正则（不区分大小写）：「必须存在」无命中即违规，「禁止出现」命中即违规。</div>
      <div class="comp-tpl">
        <span class="comp-tpl-label">模板</span>
        <select id="compTpl"></select>
        <button type="button" class="tb" data-act="tplload" title="把选中模板加载到下方规则编辑器（并设为当前规则集）">加载</button>
        <button type="button" class="tb" data-act="tplsave" title="把下方当前规则保存为一套自定义模板（可保存多套，同名覆盖）">另存为模板…</button>
        <button type="button" class="tb" data-act="tpldel" title="删除选中的自定义模板（内置模板不可删）">删除模板</button>
        <span style="flex:1"></span>
        <button type="button" class="tb" data-act="packexport" title="把当前规则集 + 自定义合规模板 + 自定义配置模板打包成 JSON 基线包，发给同事导入即可对齐">导出基线包…</button>
        <button type="button" class="tb" data-act="packimport" title="导入同事发来的基线包 JSON（导入前逐项清洗：坏正则丢弃并计数）">导入基线包…</button>
      </div>
      <div class="comp-rules" id="compRules"></div>
      <div class="m-actions" style="justify-content:flex-start;margin:8px 0">
        <button type="button" class="tb" data-act="addrule">＋ 添加规则</button>
        <button type="button" class="tb" data-act="reset">恢复默认规则</button>
        <span style="flex:1"></span>
        <button type="button" class="tb" data-act="aifix" title="调用大模型为违规项生成修复命令序列（发送到「AI 设置」中配置的服务；执行前请人工核对）">AI 修复建议</button>
        <button type="button" class="tb" data-act="export" disabled title="将最近一次扫描结果导出为 Excel/CSV">导出报告</button>
        <button type="button" class="tb primary" data-act="run">保存规则并扫描备份库</button>
        <button type="button" class="tb" data-act="close">关闭</button>
      </div>
      <div id="compResults" style="flex:1;overflow:auto;border-top:1px solid var(--border);padding-top:8px"><div class="bk-empty">点击「保存规则并扫描备份库」开始检查。</div></div>
    </div>`;
  root.appendChild(ov);
  ov.tabIndex = -1; ov.focus();
  const close = () => ov.remove();
  ov.addEventListener('pointerdown', (e) => { if (e.target === ov) close(); });
  ov.addEventListener('keydown', (e) => { if (e.key === 'Escape') { e.stopPropagation(); close(); } });

  const rulesEl = ov.querySelector('#compRules');
  const resEl = ov.querySelector('#compResults');
  const ruleRow = (r) => `
    <div class="comp-rule">
      <input type="checkbox" class="cr-on"${r.enabled !== false ? ' checked' : ''} title="启用该规则"/>
      <input class="cr-name" type="text" value="${U.escHtml(r.name || '')}" placeholder="规则名称"/>
      <select class="cr-negate" title="规则类型">
        <option value="0"${!r.negate ? ' selected' : ''}>必须存在</option>
        <option value="1"${r.negate ? ' selected' : ''}>禁止出现</option>
      </select>
      <input class="cr-pat" type="text" value="${U.escHtml(r.pattern || '')}" placeholder="逐行正则，如 ntp|telnet server enable" spellcheck="false"/>
      <button type="button" class="tb icon cr-del" title="删除规则">✕</button>
    </div>`;
  const renderRules = () => {
    // 规则按 group 顺序分组显示（相邻同名组只插一条分割线；无组名的规则不分组）
    let lastGroup = null;
    let html = '<div class="comp-head"><span>启用</span><span>名称</span><span>类型</span><span>逐行正则</span><span></span></div>';
    for (const r of U.complianceRules) {
      const g = (r && r.group) || '';
      if (g && g !== lastGroup) html += `<div class="comp-grp">${U.escHtml(g)}</div>`;
      lastGroup = g;
      html += ruleRow(r);
    }
    rulesEl.innerHTML = html;
    rulesEl.querySelectorAll('.comp-rule').forEach((el, i) => {
      el.querySelector('.cr-del').onclick = () => { U.complianceRules.splice(i, 1); renderRules(); };
    });
  };
  renderRules();
  const collectRules = () => {
    const rows = [...rulesEl.querySelectorAll('.comp-rule')].map((el, i) => ({
      id: (U.complianceRules[i] && U.complianceRules[i].id) || ('cr' + (i + 1)),
      name: el.querySelector('.cr-name').value.trim(),
      pattern: el.querySelector('.cr-pat').value.trim(),
      negate: el.querySelector('.cr-negate').value === '1',
      enabled: el.querySelector('.cr-on').checked,
      group: (U.complianceRules[i] && U.complianceRules[i].group) || '',
      note: (U.complianceRules[i] && U.complianceRules[i].note) || ''
    }));
    return U.saveComplianceRules(rows);
  };
  // ---- 模板：内置基线包 + 自定义模板（多套保存、按需加载；加载即设为当前规则集并持久化） ----
  U.loadComplianceTemplates();
  const tplSel = ov.querySelector('#compTpl');
  const renderTplSel = () => {
    const cur = tplSel.value;
    const builtins = U.COMPLIANCE_PACKS.map(p =>
      `<option value="builtin:${U.escHtml(p.key)}" title="${U.escHtml(p.desc || '')}">${U.escHtml(p.name)}（${p.rules.length} 条）</option>`).join('');
    const users = U.complianceTemplates.map(t =>
      `<option value="user:${U.escHtml(t.name)}">${U.escHtml(t.name)}（${t.rules.length} 条）</option>`).join('');
    tplSel.innerHTML = (builtins ? `<optgroup label="内置模板">${builtins}</optgroup>` : '')
      + (users ? `<optgroup label="我的模板">${users}</optgroup>` : '');
    if (cur && [...tplSel.options].some(o => o.value === cur)) tplSel.value = cur;
  };
  renderTplSel();
  ov.querySelector('[data-act=tplload]').onclick = () => {
    const v = tplSel.value || '';
    let rules = null, label = '';
    if (v.startsWith('builtin:')) {
      const p = U.COMPLIANCE_PACKS.find(x => x.key === v.slice(8));
      if (!p) return;
      rules = p.rules; label = p.name;
    } else if (v.startsWith('user:')) {
      const t = U.complianceTemplates.find(x => x.name === v.slice(5));
      if (!t) return;
      rules = t.rules; label = t.name;
    }
    if (!rules) return;
    U.saveComplianceRules(rules); // 加载即设为当前规则集（自动合规与扫描共用）
    renderRules();
    toast('已加载模板「' + label + '」（' + U.complianceRules.length + ' 条规则），点「保存规则并扫描备份库」开始检查');
  };
  // 团队基线包：导出当前规则集 + 自定义模板；导入见 openTeamPackImport
  ov.querySelector('[data-act=packexport]').onclick = () => {
    const pack = U.buildTeamPack({ rules: collectRules() });   // 用编辑器里的当前规则（含未保存的改动）
    U.download('NetTopo基线包_' + U.fmtDate() + '.json', new Blob([JSON.stringify(pack, null, 2)], { type: 'application/json' }));
    toast('已导出基线包：规则 ' + pack.compliance.rules.length + ' 条、合规模板 ' + pack.compliance.templates.length + ' 套、配置模板 ' + Object.keys(pack.cfgTemplates).length + ' 个');
  };
  ov.querySelector('[data-act=packimport]').onclick = () => openTeamPackImport();
  ov.querySelector('[data-act=tplsave]').onclick = () => {
    const cur = collectRules();
    if (!cur.length) { toast('当前规则为空，无法保存为模板'); return; }
    openModal({
      title: '把当前规则保存为模板',
      sub: '同名模板会被覆盖；模板保存后不影响当前规则集，可随时在「模板」下拉中加载',
      fields: [{ name: 'name', label: '模板名称', value: '', ph: '如：等保三级-2026 / 核心层基线' }],
      submit: '保存模板',
      onSubmit: (v2) => {
        const name = String(v2.name || '').trim().slice(0, 32);
        if (!name) { toast('模板名称不能为空'); return; }
        U.saveComplianceTemplate(name, cur);
        renderTplSel();
        const v3 = 'user:' + name;
        if ([...tplSel.options].some(o => o.value === v3)) tplSel.value = v3;
        toast('已保存模板「' + name + '」（' + cur.length + ' 条规则）');
      }
    });
  };
  ov.querySelector('[data-act=tpldel]').onclick = async () => {
    const v = tplSel.value || '';
    if (!v.startsWith('user:')) { toast('请先在下拉中选择一套自定义模板（内置模板不可删除）'); return; }
    const name = v.slice(5);
    if (!(await confirmBox('删除自定义模板「' + name + '」？当前规则集不受影响。'))) return;
    U.deleteComplianceTemplate(name);
    renderTplSel();
    toast('已删除模板「' + name + '」');
  };
  ov.querySelector('[data-act=addrule]').onclick = () => {
    U.complianceRules.push({ id: 'cr' + Date.now(), name: '', pattern: '', negate: false, enabled: true, note: '' });
    renderRules();
    const els = rulesEl.querySelectorAll('.comp-rule');
    if (els.length) els[els.length - 1].querySelector('.cr-name').focus();
  };
  ov.querySelector('[data-act=reset]').onclick = () => {
    U.saveComplianceRules(U.COMPLIANCE_DEFAULT_RULES);
    renderRules();
    toast('已恢复默认规则');
  };
  ov.querySelector('[data-act=close]').onclick = close;
  const exportBtn = ov.querySelector('[data-act=export]');
  const aiFixBtn = ov.querySelector('[data-act=aifix]');
  let lastScan = null; // 最近一次扫描结果（[{device, host, time, rep}]），供导出
  /** 汇总违规清单文本（AI 修复建议用）：按设备列出违规规则与定位行 */
  const buildViolationsText = () => {
    if (!lastScan || !lastScan.length) return null;
    const parts = [];
    let count = 0;
    for (const { device, host, time, rep } of lastScan) {
      if (!rep || !rep.failed) continue;
      const fails = (rep.results || []).filter(r => !r.pass);
      if (!fails.length) continue;
      parts.push('【设备】' + device + '（' + host + '） 备份时间：' + time);
      for (const f of fails) {
        count++;
        parts.push('- 违规规则「' + f.name + '」（' + (f.negate ? '禁止出现' : '必须存在') + '）：'
          + (f.negate ? ('违规行：' + (f.lines[0] || '')) : ('未找到匹配行' + (f.note ? '；' + f.note : ''))));
      }
    }
    return count ? { text: parts.join('\n'), count } : null;
  };
  aiFixBtn.onclick = () => {
    const v = buildViolationsText();
    if (!v) { toast('请先执行扫描，且需存在违规项'); return; }
    if (!window.topoAI || !window.topoAI.analyze) { toast('AI 功能需要桌面版（Electron）环境'); return; }
    openAiAnalysis('compliance', { title: v.count + ' 条违规 · ' + U.fmtDate(), load: async () => v.text });
  };
  exportBtn.onclick = () => {
    if (!lastScan || !lastScan.length) { toast('请先执行一次扫描'); return; }
    const rows = U.buildComplianceReportRows(lastScan).map(r => r.map(U.sanitizeCell));
    if (window.XLSX) {
      const ws = window.XLSX.utils.aoa_to_sheet(rows);
      const wb = window.XLSX.utils.book_new();
      window.XLSX.utils.book_append_sheet(wb, ws, '合规检查');
      const buf = window.XLSX.write(wb, { type: 'array', bookType: 'xlsx' });
      U.download(`合规检查报告_${U.fmtDate()}.xlsx`, new Blob([buf], { type: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet' }));
    } else {
      U.download(`合规检查报告_${U.fmtDate()}.csv`, new Blob([U.buildCSV(rows)], { type: 'text/csv;charset=utf-8' }));
    }
    toast('已导出合规检查报告');
  };
  ov.querySelector('[data-act=run]').onclick = async () => {
    const rules = collectRules();
    if (!rules.length) { toast('请至少配置一条启用的规则（名称与正则需填写，正则需合法）'); return; }
    renderRules();
    resEl.innerHTML = '<div class="bk-empty">正在扫描备份库…</div>';
    let hosts = [];
    try { const r = await window.topoConfigBackup.hosts(); hosts = (r && r.items) || []; } catch (e) { hosts = []; }
    if (!hosts.length) { resEl.innerHTML = '<div class="bk-empty">备份库为空：先在「设备监控」中开启「自动备份」生成配置备份</div>'; return; }
    const rows = [];
    for (const h of hosts) {
      let rep = null;
      try {
        const rd = await window.topoConfigBackup.read(h.device, h.host, h.last);
        if (rd && rd.ok) rep = U.checkCompliance(rd.content, rules);
      } catch (e) { rep = null; }
      rows.push({ h, rep });
    }
    const bad = rows.filter(r => r.rep && r.rep.failed > 0).length;
    lastScan = rows.map(({ h, rep }) => ({ device: h.device, host: h.host, time: h.lastAt ? U.fmtDateTime(new Date(h.lastAt)) : '', rep }));
    exportBtn.disabled = false;
    resEl.innerHTML = `<div class="comp-total">共 ${rows.length} 个地址，<b style="color:${bad ? 'var(--danger)' : 'var(--text)'}">${bad} 个存在违规项</b>（鼠标悬停规则可查看命中行）</div>` +
      rows.map(({ h, rep }) => {
        if (!rep) return `<div class="comp-dev"><div class="comp-dev-h"><b>${U.escHtml(h.device)}</b> <span class="comp-host">${U.escHtml(h.host)}</span><span class="comp-chip fail">读取备份失败</span></div></div>`;
        const chips = rep.results.map(r => {
          const tip = r.pass ? (r.lines[0] || r.note || '') : (r.negate ? ('违规行：' + (r.lines[0] || '')) : ('未找到匹配行。' + (r.note || '')));
          return `<span class="comp-chip ${r.pass ? 'pass' : 'fail'}" title="${U.escHtml(tip)}">${r.pass ? '✓' : '✗'} ${U.escHtml(r.name)}</span>`;
        }).join('');
        return `<div class="comp-dev"><div class="comp-dev-h"><b>${U.escHtml(h.device)}</b> <span class="comp-host">${U.escHtml(h.host)}</span><span class="comp-sum">${rep.passed}/${rep.passed + rep.failed} 项通过 · ${U.fmtDateTime(new Date(h.lastAt))}</span></div><div class="comp-chips">${chips}</div></div>`;
      }).join('');
  };
}

TopoApp.features.configOps = { openConfigIgnoreRules, deployTargetsOf, deployBaselineOf, openConfigDeploy, openDeployHistory, cfgVendorOptions, cfgVendorOptionList, openConfigGen, openCfgDevicePicker, openConfigTemplateManager, openTeamPackImport, openComplianceCheck };
Object.assign(TopoApp.fns, TopoApp.features.configOps);
})();
