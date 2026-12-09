// @ts-check
/* ============================================================
 * NetTopo app-monitor-views.js —— 监控日志、配置备份中心、跨设备对比与配置检索
 * 阶段 2 从 app.js 抽出；依赖 app-core.js 的共享状态与晚绑定桥。
 * ============================================================ */
(function () {
'use strict';
const { U, $, state } = TopoApp.core;
// 仍留在 app.js 的公共函数：晚绑定，调用时再解析（见 app-core.js 的 late 代理）
const { toast, confirmBox, monitorBridge, monitorKey, openAiAnalysis,
        openComplianceCheck, openConfigDeploy, openConfigIgnoreRules } = TopoApp.late;

/* 设备预设定位：调用方可能传节点 id（监控配置弹窗、菜单），而日志/备份目录以「清洗后的设备名」为键。
 * 先按 id 解析出设备名，再按主进程 sanitizeFilename 同口径清洗；纯设备名传入时原样清洗。
 * 注意：必须与 js/monitor.js 的 sanitizeFilename 保持一致，否则预设定位会落空。 */
function presetDeviceKey(preset) {
  const raw = String(preset == null ? '' : preset);
  if (!raw) return '';
  const n = state.nodes.find(x => x.id === raw);
  let out = String((n && n.name) || raw);
  out = out.replace(/[\\/:*?"<>|\u0000-\u001f\u007f]/g, '_').trim();
  out = out.replace(/\.\./g, '_').replace(/^\.+/, '').replace(/[. ]+$/, '');
  if (!out) out = 'device';
  if (/^(con|prn|aux|nul|clock\$|com[1-9]|lpt[1-9])(?:\.|$)/i.test(out)) out = '_' + out;
  if (out.length > 60) out = out.slice(0, 60);
  return out;
}

/* ================= 监控日志浏览器（按设备/日期浏览、搜索） ================= */
function openMonitorLogs(devicePreset) {
  const bridge = monitorBridge();
  if (!bridge || !bridge.logsTree) { toast('日志浏览器需要桌面版（Electron）环境'); return; }
  const root = $('#modalRoot');
  const ov = document.createElement('div');
  ov.className = 'overlay';
  ov.innerHTML = `
    <div class="modal lb-dialog" role="dialog" style="width:900px;height:78vh">
      <h3>监控日志浏览器</h3>
      <div class="m-sub">按设备 / 日期 / 文件浏览后台监控日志（<userData>\monitor-logs），可搜索关键字并高亮定位。</div>
      <div class="lb-main">
        <div class="lb-side">
          <div class="lb-nav">
            <label>设备</label><select id="lbDevice"></select>
            <label>日期</label><select id="lbDate"></select>
          </div>
          <div class="lb-files" id="lbFiles"></div>
        </div>
        <div class="lb-body">
          <div class="lb-toolbar">
            <input id="lbSearch" type="text" placeholder="搜索关键字…" autocomplete="off"/>
            <span id="lbCount" class="lb-count"></span>
            <button type="button" class="tb" id="lbPrev" title="上一个匹配">↑</button>
            <button type="button" class="tb" id="lbNext" title="下一个匹配">↓</button>
            <button type="button" class="tb" data-act="ai">AI 解析</button>
            <button type="button" class="tb" data-act="openfolder">打开目录</button>
            <button type="button" class="tb" data-act="close">关闭</button>
          </div>
          <pre class="lb-content" id="lbContent" spellcheck="false"></pre>
        </div>
      </div>
    </div>`;
  root.appendChild(ov);
  ov.tabIndex = -1; ov.focus();
  const close = () => ov.remove();
  ov.addEventListener('pointerdown', (e) => { if (e.target === ov) close(); });
  ov.addEventListener('keydown', (e) => { if (e.key === 'Escape') { e.stopPropagation(); close(); } });
  let tree = { devices: [] };
  let cur = { device: '', date: '', file: '' };
  const devSel = ov.querySelector('#lbDevice');
  const dateSel = ov.querySelector('#lbDate');
  const filesEl = ov.querySelector('#lbFiles');
  const contentEl = ov.querySelector('#lbContent');
  const searchEl = ov.querySelector('#lbSearch');
  let rawContent = '';
  let rawTruncated = false; // 主进程只回传尾部 4MB 时为 true（渲染提示）
  let matches = [];   // {line, idx}
  let matchPos = -1;
  let globalHits = []; // 全局跨文件搜索扁平命中：{device,date,file,line,text}
  let hitPos = -1;
  let searchJob = 0;   // 竞态防护：只展示最后一次搜索的结果
  let readJob = 0;     // 竞态防护：快速连点两个日志文件时，先发后至的旧响应不得覆盖当前文件内容

  const renderFiles = () => {
    const dev = tree.devices.find(d => d.device === cur.device);
    const dt = dev && dev.dates.find(x => x.date === cur.date);
    const files = dt ? dt.files : [];
    filesEl.innerHTML = files.map(f => `<div class="lb-file${f.name === cur.file ? ' sel' : ''}" data-name="${U.escHtml(f.name)}"><span class="nm">${U.escHtml(f.name)}</span><span class="sub">${U.fmtSize(f.size)}</span></div>`).join('') || '<div class="lb-empty">该日期无日志文件</div>';
    filesEl.querySelectorAll('.lb-file').forEach(el => {
      el.onclick = async () => {
        cur.file = el.dataset.name;
        renderFiles();
        rawContent = '';
        rawTruncated = false;
        const my = ++readJob;
        try {
          const r = await bridge.logsRead(cur.device, cur.date, cur.file);
          if (my !== readJob) return; // 期间已切到别的文件：丢弃过期响应
          if (r && r.ok) { rawContent = r.content; rawTruncated = !!r.truncated; }
          else rawContent = '（读取失败：' + ((r && r.error) || '未知错误') + '）';
        } catch (e) { if (my !== readJob) return; rawContent = '（读取失败）'; }
        // 点击具体文件：退出全局搜索态，直接浏览该文件
        if (searchEl.value.trim()) { searchEl.value = ''; globalHits = []; hitPos = -1; }
        renderFileWithTarget(-1);
      };
    });
  };
  const renderNav = () => {
    const devs = tree.devices.map(d => `<option value="${U.escHtml(d.device)}"${d.device === cur.device ? ' selected' : ''}>${U.escHtml(d.device)}</option>`).join('');
    devSel.innerHTML = devs || '<option value="">（无日志）</option>';
    const dev = tree.devices.find(d => d.device === cur.device);
    const dates = dev ? dev.dates.map(x => `<option value="${U.escHtml(x.date)}"${x.date === cur.date ? ' selected' : ''}>${U.escHtml(x.date)}</option>`).join('') : '';
    dateSel.innerHTML = dates || '<option value="">（无日期）</option>';
    renderFiles();
  };
  const applySearch = () => {
    const kw = searchEl.value.trim();
    if (!kw) { renderFileWithTarget(-1); return; }   // 无关键字：浏览当前文件
    doGlobalSearch(kw);                               // 有关键字：跨全部文件搜索
  };
  // 当前文件浏览渲染（targetLine >= 0 时定位高亮该行）
  const renderFileWithTarget = (targetLine) => {
    matches = [];
    matchPos = -1;
    const kw = searchEl.value.trim();
    const allLines = rawContent ? rawContent.split('\n') : [];
    const lower = kw.toLowerCase();
    if (kw) {
      for (let i = 0; i < allLines.length; i++) {
        if (allLines[i].toLowerCase().indexOf(lower) >= 0) matches.push(i);
      }
    }
    // 行号命中集合：4MB 日志数万行时数组 includes 是二次方扫描，Set 判定 O(1)
    const matchSet = kw ? new Set(matches) : null;
    const targetIdx = targetLine >= 0 ? targetLine : (matches.length ? matches[0] : -1);
    // 渲染行数上限：4MB 短行日志可达数十万行，一次性插入同样多的 <div> 会让渲染线程冻结数秒到数十秒；
    // 只渲染末尾 MAX_RENDER_LINES 行（命中定位/跳转仍按全文行号计算），并如实标注。
    const MAX_RENDER_LINES = 5000;
    const renderTruncated = allLines.length > MAX_RENDER_LINES;
    const startIdx = renderTruncated ? allLines.length - MAX_RENDER_LINES : 0;
    const lines = renderTruncated ? allLines.slice(startIdx) : allLines;
    const notes = [];
    if (rawTruncated) notes.push('文件超过 4MB，仅显示末尾 4MB；完整内容请用「打开目录」查看');
    if (renderTruncated) notes.push('本次仅渲染末尾 ' + MAX_RENDER_LINES + ' 行（全文共 ' + allLines.length + ' 行）；跳转命中行会自动定位');
    const headNote = notes.length ? '<div class="lb-note" style="color:var(--muted,#64748b)">（' + notes.join('；') + '）</div>' : '';
    // 目标行不在渲染窗口内时，把窗口平移到目标行附近（否则 scrollIntoView 找不到节点）
    let winStart = startIdx;
    if (renderTruncated && targetIdx >= 0 && (targetIdx < startIdx || targetIdx >= startIdx + MAX_RENDER_LINES)) {
      winStart = Math.max(0, Math.min(allLines.length - MAX_RENDER_LINES, targetIdx - Math.floor(MAX_RENDER_LINES / 2)));
    }
    const view = winStart === startIdx ? lines : allLines.slice(winStart, winStart + MAX_RENDER_LINES);
    contentEl.innerHTML = headNote + view.map((ln, i) => {
      const gi = winStart + i;
      let html = U.escHtml(ln);
      if (kw) {
        const idx = ln.toLowerCase().indexOf(lower);
        if (idx >= 0) html = U.escHtml(ln.slice(0, idx)) + '<mark>' + U.escHtml(ln.slice(idx, idx + kw.length)) + '</mark>' + U.escHtml(ln.slice(idx + kw.length));
      }
      return '<div class="lb-line' + (matchSet && matchSet.has(gi) ? ' hit' : '') + (gi === targetIdx ? ' cur' : '') + '">' + html + '</div>';
    }).join('');
    ov.querySelector('#lbCount').textContent = rawContent ? (matches.length ? matches.length + ' 处匹配' : allLines.length + ' 行') : '';
    if (targetIdx >= 0) {
      // 目标行号是全文绝对行号，渲染节点是窗口内相对序号
      const el = contentEl.querySelectorAll('.lb-line')[targetIdx - winStart];
      if (el) el.scrollIntoView({ block: 'center' });
    }
  };
  // 全局跨文件搜索：主进程扫全部日志文件，结果列表展示每个文件里的匹配行，点击跳转定位
  const doGlobalSearch = (kw) => {
    const my = ++searchJob;
    globalHits = [];
    hitPos = -1;
    clearTimeout(doGlobalSearch._t);
    doGlobalSearch._t = setTimeout(async () => {
      if (my !== searchJob) return; // 输入已变化，丢弃过期结果
      if (!bridge.logsSearch) { contentEl.innerHTML = '<div class="lb-empty">当前环境不支持全局搜索</div>'; ov.querySelector('#lbCount').textContent = ''; return; }
      let r = null;
      try { r = await bridge.logsSearch(kw); } catch (e) { r = null; }
      if (my !== searchJob) return;
      if (!r || !r.ok) {
        contentEl.innerHTML = '<div class="lb-empty">搜索失败：' + U.escHtml((r && r.error) || '未知错误') + '</div>';
        ov.querySelector('#lbCount').textContent = '';
        return;
      }
      for (const it of (r.items || [])) {
        for (const mt of (it.matches || [])) globalHits.push({ device: it.device, date: it.date, file: it.file, line: mt.line, text: mt.text });
      }
      ov.querySelector('#lbCount').textContent = r.total + ' 处匹配（' + (r.items || []).length + ' 个文件）';
      if (!globalHits.length) { contentEl.innerHTML = '<div class="lb-empty">未找到匹配内容</div>'; return; }
      const kv = kw.toLowerCase();
      contentEl.innerHTML = globalHits.map((h, i) => {
        const idx = h.text.toLowerCase().indexOf(kv);
        let html = U.escHtml(h.text);
        if (idx >= 0) html = U.escHtml(h.text.slice(0, idx)) + '<mark>' + U.escHtml(h.text.slice(idx, idx + kw.length)) + '</mark>' + U.escHtml(h.text.slice(idx + kw.length));
        return '<div class="lb-sres" data-i="' + i + '">'
          + '<span class="fr">' + U.escHtml(h.device) + ' / ' + U.escHtml(h.date) + ' / ' + U.escHtml(h.file) + ' · 第 ' + (h.line + 1) + ' 行</span>'
          + '<span class="mt">' + html + '</span></div>';
      }).join('');
      contentEl.querySelectorAll('.lb-sres').forEach(el => {
        el.onclick = () => loadHit(parseInt(el.dataset.i, 10));
      });
    }, 300);
  };
  // 加载命中文件并定位到匹配行（同步侧栏/日期选择器）
  const loadHit = async (i) => {
    if (!globalHits.length) return;
    const h = globalHits[i];
    hitPos = i;
    cur.device = h.device; cur.date = h.date; cur.file = h.file;
    devSel.value = h.device;
    dateSel.value = h.date;
    renderNav();
    rawContent = '';
    // 与文件点击同口径的竞态守卫：搜索命中读取期间用户又点了左侧文件时，旧响应不得覆盖新文件内容
    const my = ++readJob;
    try {
      const r = await bridge.logsRead(h.device, h.date, h.file);
      if (my !== readJob) return;
      if (r && r.ok) { rawContent = r.content; rawTruncated = !!r.truncated; }
    } catch (e) { if (my !== readJob) return; rawContent = ''; }
    renderFileWithTarget(h.line);
  };
  const jumpTo = (pos) => {
    if (!matches.length) return;
    matchPos = (pos + matches.length) % matches.length;
    const lineEls = contentEl.querySelectorAll('.lb-line');
    lineEls.forEach((el, i) => el.classList.toggle('cur', i === matches[matchPos]));
    const el = lineEls[matches[matchPos]];
    if (el) el.scrollIntoView({ block: 'center' });
  };
  devSel.addEventListener('change', () => {
    cur.device = devSel.value;
    const dev = tree.devices.find(d => d.device === cur.device);
    cur.date = dev && dev.dates.length ? dev.dates[0].date : '';
    cur.file = '';
    rawContent = '';
    renderNav();
    applySearch();
  });
  dateSel.addEventListener('change', () => {
    cur.date = dateSel.value;
    cur.file = '';
    rawContent = '';
    renderNav();
    applySearch();
  });
  searchEl.addEventListener('input', applySearch);
  const stepHit = (dir) => {
    // 全局搜索态：跨文件遍历全部命中；否则当前文件内跳转
    if (globalHits.length && searchEl.value.trim()) {
      const i = (hitPos + dir + globalHits.length) % globalHits.length;
      loadHit(i);
    } else jumpTo(matchPos + dir);
  };
  ov.querySelector('#lbPrev').onclick = () => stepHit(-1);
  ov.querySelector('#lbNext').onclick = () => stepHit(1);
  ov.querySelector('[data-act=openfolder]').onclick = async () => { try { await bridge.openLogs(cur.device || ''); } catch (e) {} };
  ov.querySelector('[data-act=ai]').onclick = () => {
    if (!cur.device || !cur.date || !cur.file) { toast('请先在左侧选择一个日志文件再进行 AI 解析'); return; }
    const device = cur.device, date = cur.date, file = cur.file;
    openAiAnalysis('logs', {
      title: device + '/' + date + '/' + file,
      load: async () => {
        const r = await bridge.logsRead(device, date, file);
        if (!r || !r.ok) throw new Error((r && r.error) || '读取日志失败');
        return r.content;
      }
    });
  };
  ov.querySelector('[data-act=close]').onclick = close;

  bridge.logsTree().then((r) => {
    if (r && r.ok) tree = r;
    if (devicePreset) {
      const want = presetDeviceKey(devicePreset);
      const hit = tree.devices.find(d => d.device === want) || tree.devices.find(d => d.device === String(devicePreset));
      if (hit) { cur.device = hit.device; cur.date = hit.dates[0] ? hit.dates[0].date : ''; if (cur.date && hit.dates[0].files.length) cur.file = hit.dates[0].files[0].name; }
    }
    if (!cur.device && tree.devices.length) {
      cur.device = tree.devices[0].device;
      cur.date = tree.devices[0].dates[0] ? tree.devices[0].dates[0].date : '';
      if (cur.date && tree.devices[0].dates[0].files.length) cur.file = tree.devices[0].dates[0].files[0].name;
    }
    renderNav();
    if (cur.file) {
      bridge.logsRead(cur.device, cur.date, cur.file).then((r2) => {
        if (r2 && r2.ok) { rawContent = r2.content; rawTruncated = !!r2.truncated; }
        applySearch();
      }).catch(() => applySearch());
    } else applySearch();
  }).catch(() => renderNav());
}

/* ================= 配置备份中心（自动备份的历史 + 对比差异） ================= */
/* 配置 diff 行渲染（同设备两份备份对比与跨设备漂移对比共用；d 为主进程 diffConfigText/diffLines 结构） */
function fmtBackupDiff(d) {
  if (!d.ok) return '（对比失败：' + U.escHtml(d.error || '') + '）'; // 返回值可能经 innerHTML 渲染，内部也转义
  if (!d.changed) return '两份备份内容一致';
  const html = [];
  for (const h of d.hunks) {
    if (h.type === 'ctx') {
      for (const ln of h.lines) html.push('<div class="dl-ctx"><span class="no">' + (ln.aNo || '') + '</span>' + U.escHtml(ln.text) + '</div>');
    } else {
      for (const ln of h.lines) {
        const cls = ln.type === 'add' ? 'dl-add' : (ln.type === 'del' ? 'dl-del' : 'dl-ctx');
        const no = ln.type === 'add' ? ln.bNo : (ln.type === 'del' ? ln.aNo : (ln.aNo || ''));
        const mark = ln.type === 'add' ? '+' : (ln.type === 'del' ? '-' : ' ');
        html.push('<div class="' + cls + '"><span class="no">' + (no || '') + '</span>' + mark + ' ' + U.escHtml(ln.text) + '</div>');
      }
    }
  }
  return html.join('');
}

/* ================= 跨设备配置对比（配置漂移检测） ================= */
/* 两台设备各选一份备份做行级 diff（双机/堆叠成员、同批次接入交换机找配置漂移）。
 *  与同设备对比同口径：主进程先按「易变行忽略规则」过滤噪声行再 diff（备份中心叠开） */
function openConfigCrossDiff() {
  if (!(window.topoConfigBackup && window.topoConfigBackup.diffCross)) { toast('跨设备对比需要桌面版（Electron）环境'); return; }
  const ov = document.createElement('div');
  ov.className = 'overlay';
  ov.innerHTML = `
    <div class="modal bk-dialog" role="dialog" style="width:960px;height:78vh">
      <h3>跨设备配置对比（配置漂移）</h3>
      <div class="m-sub">两台设备各选一份备份对比差异；已按「易变行忽略规则」过滤时钟/时间戳这类噪声行，界面看到的差异即真实配置差异</div>
      <div style="display:flex;gap:10px;align-items:flex-end;flex-wrap:wrap;margin:10px 0">
        <label style="flex:1;min-width:230px">设备 A<br><select id="cdDevA" style="width:100%"></select></label>
        <label style="flex:1;min-width:230px">备份 A<br><select id="cdFileA" style="width:100%"></select></label>
        <span style="padding:0 2px 20px;font-size:16px">⇄</span>
        <label style="flex:1;min-width:230px">设备 B<br><select id="cdDevB" style="width:100%"></select></label>
        <label style="flex:1;min-width:230px">备份 B<br><select id="cdFileB" style="width:100%"></select></label>
        <button type="button" class="tb primary" id="cdGo" style="margin-bottom:2px">对比</button>
      </div>
      <div id="cdInfo" class="bk-diffinfo" style="margin:0 0 6px"></div>
      <pre class="bk-content" id="cdOut" spellcheck="false">在上方选择两台设备（默认各取最近一份备份）后点「对比」。</pre>
      <div style="text-align:right;margin-top:10px"><button type="button" class="tb" data-act="close">关闭</button></div>
    </div>`;
  const rootEl = $('#modalRoot');
  rootEl.appendChild(ov);
  ov.tabIndex = -1; ov.focus();
  const close = () => ov.remove();
  ov.addEventListener('pointerdown', (e) => { if (e.target === ov) close(); });
  ov.addEventListener('keydown', (e) => { if (e.key === 'Escape') { e.stopPropagation(); close(); } });
  const devA = ov.querySelector('#cdDevA'), devB = ov.querySelector('#cdDevB');
  const fileA = ov.querySelector('#cdFileA'), fileB = ov.querySelector('#cdFileB');
  const info = ov.querySelector('#cdInfo'), out = ov.querySelector('#cdOut');
  // 设备列表项：device@host 作为一个选项（同一设备名多管理口会各自成项）；value 用索引，
  // 设备名是用户自由文本、可能含 '@'，不能拿字符串拼拆当键
  let hosts = [];
  const opt = (v, label) => `<option value="${U.escHtml(v)}">${U.escHtml(label)}</option>`;
  const hostOf = (devSel) => (devSel.value !== '' && hosts[+devSel.value]) || null;
  const fillFiles = async (devSel, fileSel) => {
    const my = (fileSel._seq = (fileSel._seq || 0) + 1); // 快速切换设备时，晚到的旧响应作废
    fileSel.innerHTML = '<option value="">（无备份）</option>';
    const h = hostOf(devSel);
    if (!h) return;
    try {
      const r = await window.topoConfigBackup.list(h.device, h.host);
      if (my !== fileSel._seq) return;
      const items = (r && r.ok && Array.isArray(r.items)) ? r.items.slice().sort((x, y) => y.time - x.time) : [];
      fileSel.innerHTML = items.length
        ? items.map(i => opt(i.name, i.name + (i.first ? '（首次）' : ''))).join('')
        : '<option value="">（无备份）</option>';
    } catch (e) { /* 网络桥异常时保留下拉占位 */ }
  };
  const loadHosts = async () => {
    try {
      const r = await window.topoConfigBackup.hosts();
      hosts = (r && r.ok && Array.isArray(r.items)) ? r.items.filter(h => h.count > 0) : [];
    } catch (e) { hosts = []; }
    const html = hosts.length
      ? hosts.map((h, i) => opt(String(i), h.device + '（' + h.host + ' · ' + h.count + ' 份）')).join('')
      : '<option value="">（暂无有备份的设备）</option>';
    devA.innerHTML = html; devB.innerHTML = html;
    if (hosts.length >= 2) devB.selectedIndex = 1; // 默认选两台不同设备
    await fillFiles(devA, fileA);
    await fillFiles(devB, fileB);
  };
  devA.onchange = () => fillFiles(devA, fileA);
  devB.onchange = () => fillFiles(devB, fileB);
  ov.querySelector('#cdGo').onclick = async () => {
    const ha = hostOf(devA), hb = hostOf(devB);
    if (!ha || !hb) { toast('请选择两台有备份的设备'); return; }
    if (ha === hb) { toast('请选择两台不同的设备'); return; }
    if (!fileA.value || !fileB.value) { toast('所选设备没有可对比的备份'); return; }
    out.textContent = '对比中…';
    info.textContent = '';
    try {
      const d = await window.topoConfigBackup.diffCross(
        { device: ha.device, host: ha.host, name: fileA.value },
        { device: hb.device, host: hb.host, name: fileB.value });
      if (!d || !d.ok) { out.textContent = '（对比失败：' + ((d && d.error) || '未知错误') + '）'; return; }
      info.textContent = `${ha.device} / ${fileA.value}  ⇄  ${hb.device} / ${fileB.value}（+${d.added || 0}/-${d.removed || 0} 行`
        + (d.ignoredRules ? '，已按 ' + d.ignoredRules + ' 条规则忽略易变行' : '') + '）'
        + (d.summary ? '　变更摘要：' + d.summary : '');
      out.innerHTML = d.changed ? fmtBackupDiff(d) : '<div class="bk-empty">两台设备在忽略易变行后配置完全一致（无漂移）。</div>';
    } catch (e) { out.textContent = '（对比失败）'; }
  };
  loadHosts();
}

/* ================= 配置备份全文检索（跨设备 / 跨时间找一行配置） =================
 * 备份库本身只提供「按设备看列表 / 两份 diff」，回答不了「10.1.1.0/24 配在哪」「谁还开着 telnet」。
 * 检索在主进程工作线程内完成；这里只做查询与结果渲染，口令打码由主进程按查询参数处理。 */
function openConfigSearch(presetDevice) {
  if (!(window.topoConfigBackup && window.topoConfigBackup.search)) { toast('配置检索需要桌面版（Electron）环境'); return; }
  const ov = document.createElement('div');
  ov.className = 'overlay';
  ov.innerHTML =
    '<div class="modal cs-dialog" role="dialog" style="width:1100px;height:84vh;display:flex;flex-direction:column">' +
      '<h3>配置备份全文检索</h3>' +
      '<div class="m-sub">跨设备、跨时间在所有配置备份里找一行配置：谁还开着 telnet、某网段配在哪、某条 ACL 从哪台设备抄来。扫描在本机工作线程内完成，不上传任何数据。</div>' +
      '<div class="cs-bar">' +
        '<input id="csKw" type="text" placeholder="关键字或正则，如 10.1.1.0 / telnet / snmp-server community" style="flex:1;min-width:260px"/>' +
        '<select id="csDev"><option value="">全部设备</option></select>' +
        '<select id="csRange"><option value="0">全部时间</option><option value="7">近 7 天</option><option value="30">近 30 天</option><option value="90">近 90 天</option></select>' +
        '<label class="ck-inline"><input id="csRegex" type="checkbox"/>正则</label>' +
        '<label class="ck-inline"><input id="csCase" type="checkbox"/>区分大小写</label>' +
        '<label class="ck-inline" title="从 password / secret / community 等关键字起打码，避免截图与导出泄密"><input id="csMask" type="checkbox" checked/>口令打码</label>' +
        '<button type="button" class="tb primary" id="csGo">检索</button>' +
      '</div>' +
      '<div id="csInfo" class="bk-diffinfo" style="margin:6px 0"></div>' +
      '<div id="csBody" class="cs-body"><div class="bk-empty">输入关键字后回车或点「检索」。</div></div>' +
      '<div class="m-actions"><button type="button" class="tb" id="csCsv" disabled>导出 CSV</button><span style="flex:1"></span><button type="button" class="tb" data-act="close">关闭</button></div>' +
    '</div>';
  $('#modalRoot').appendChild(ov);
  ov.tabIndex = -1; ov.focus();
  const close = () => ov.remove();
  ov.addEventListener('pointerdown', (e) => { if (e.target === ov) close(); });
  ov.addEventListener('keydown', (e) => { if (e.key === 'Escape') { e.stopPropagation(); close(); } });
  ov.querySelector('[data-act=close]').onclick = close;
  const kwEl = ov.querySelector('#csKw'), devEl = ov.querySelector('#csDev'), rangeEl = ov.querySelector('#csRange');
  const regexEl = ov.querySelector('#csRegex'), caseEl = ov.querySelector('#csCase'), maskEl = ov.querySelector('#csMask');
  const infoEl = ov.querySelector('#csInfo'), bodyEl = ov.querySelector('#csBody'), csvBtn = ov.querySelector('#csCsv');
  let last = null;

  // 正则元字符转义（不用正则字面量，避免与构建/拼接脚本的转义层级纠缠）：逐个字符判断，反斜杠用码位构造
  const escRe = (s) => {
    const SPECIAL = '^$.*+?()[]{}|';
    let out = '';
    for (const ch of String(s)) out += SPECIAL.indexOf(ch) >= 0 ? String.fromCharCode(92) + ch : ch;
    return out;
  };
  const markHtml = (raw) => {
    if (!last) return U.escHtml(raw);
    const kw = String(last.query.keyword || '');
    if (!kw) return U.escHtml(raw);
    // 正则模式：复用合规规则同款嵌套量词启发式——高亮在主线程逐行 exec，
    // 用户自输入的灾难性正则会卡死主窗口界面（用户自伤型 ReDoS，尽力拦截）
    if (last.query.regex && /\([^()]*[+*?{|][^()]*\)[+*{]/.test(kw)) return U.escHtml(raw);
    let re = null;
    try {
      re = new RegExp(last.query.regex ? kw : escRe(kw), 'g' + (last.query.caseSensitive ? '' : 'i'));
    } catch (e) { return U.escHtml(raw); }
    let out = '', pos = 0, m, n = 0;
    while (n++ < 50 && (m = re.exec(raw))) {
      if (!m[0]) { re.lastIndex++; continue; }
      out += U.escHtml(raw.slice(pos, m.index)) + '<mark>' + U.escHtml(m[0]) + '</mark>';
      pos = m.index + m[0].length;
    }
    return out + U.escHtml(raw.slice(pos));
  };

  const render = (rep) => {
    last = rep;
    if (!rep.items.length) {
      bodyEl.innerHTML = '<div class="bk-empty">没有命中：换个关键字，或放宽设备 / 时间范围。</div>';
      csvBtn.disabled = true;
      return;
    }
    const html = rep.items.map((it) => {
      const hits = it.matches.map((m) => {
        let rows = '<div class="cs-hit"><div class="cs-ln">' + m.line + '</div><div class="cs-code">';
        for (const b of m.before) rows += '<div class="cs-ctx">' + U.escHtml(b) + '</div>';
        rows += '<div class="cs-main">' + markHtml(m.text) + '</div>';
        for (const a of m.after) rows += '<div class="cs-ctx">' + U.escHtml(a) + '</div>';
        return rows + '</div></div>';
      }).join('');
      return '<div class="cs-file">' +
        '<div class="cs-file-head"><b>' + U.escHtml(it.device) + '</b>' +
        '<span class="sub">' + U.escHtml(it.host) + ' · ' + U.escHtml(U.fmtDateTime(new Date(it.ts))) + ' · ' + U.escHtml(it.name) + '</span>' +
        '<span class="cs-count">' + it.matches.length + ' 处</span>' +
        '</div>' + hits + '</div>';
    }).join('');
    bodyEl.innerHTML = html;
    csvBtn.disabled = false;
  };

  let runSeq = 0;      // 竞态防护：连点「检索」时只采纳最后一次请求的结果
  const run = async () => {
    const keyword = kwEl.value.trim();
    if (!keyword) { toast('请输入检索关键字'); kwEl.focus(); return; }
    const days = Number(rangeEl.value) || 0;
    const p = {
      keyword, regex: regexEl.checked, caseSensitive: caseEl.checked,
      device: devEl.value || '', maskSecrets: maskEl.checked, context: 2,
      from: days ? Date.now() - days * 86400000 : 0
    };
    const my = ++runSeq;
    bodyEl.innerHTML = '<div class="bk-empty">检索中…（备份多时需要几秒）</div>';
    infoEl.textContent = '';
    csvBtn.disabled = true;
    let rep = null;
    try { rep = await window.topoConfigBackup.search(p); } catch (e) { rep = null; }
    if (my !== runSeq) return; // 已有更新的检索：丢弃本次过期结果
    if (!rep || !rep.ok) {
      bodyEl.innerHTML = '<div class="bk-empty">检索失败：' + U.escHtml((rep && rep.error) || '未知错误') + '</div>';
      return;
    }
    render(rep);
    infoEl.textContent = '扫描 ' + rep.scanned + ' 份备份，' + rep.files + ' 份命中 ' + rep.total + ' 处，用时 ' + rep.elapsedMs + 'ms'
      + (rep.truncated ? '；已达上限，结果被截断（请缩小范围或加关键字）' : '')
      + (rep.masked ? '；口令类内容已打码' : '；未打码');
  };

  const loadDevices = async () => {
    let hosts = [];
    try { const r = await window.topoConfigBackup.hosts(); hosts = (r && r.ok && Array.isArray(r.items)) ? r.items : []; } catch (e) { hosts = []; }
    const names = [];
    for (const h of hosts) if (h.device && names.indexOf(h.device) < 0) names.push(h.device);
    names.sort();
    devEl.innerHTML = '<option value="">全部设备</option>' + names.map(n => '<option value="' + U.escHtml(n) + '">' + U.escHtml(n) + '</option>').join('');
    if (presetDevice && names.indexOf(presetDevice) >= 0) devEl.value = presetDevice;
  };
  ov.querySelector('#csGo').onclick = run;
  kwEl.addEventListener('keydown', (e) => { if (e.key === 'Enter') { e.preventDefault(); run(); } });
  csvBtn.onclick = () => {
    if (!last) return;
    const rows = [['设备', '管理地址', '备份', '时间', '行号', '命中行', '已打码']];
    for (const it of last.items) for (const m of it.matches) {
      rows.push([it.device, it.host, it.name, U.fmtDateTime(new Date(it.ts)), String(m.line), m.text, last.masked ? '是' : '否']);
    }
    U.download('配置检索_' + U.fmtDate() + '.csv', new Blob([U.buildCSV(rows)], { type: 'text/csv;charset=utf-8' }));
    toast('已导出检索结果 CSV');
  };
  loadDevices();
  setTimeout(() => { if (document.body.contains(ov)) kwEl.focus(); }, 200);
}

function openConfigBackups(devicePreset) {
  if (!window.topoConfigBackup) { toast('配置备份需要桌面版（Electron）环境'); return; }
  const root = $('#modalRoot');
  const ov = document.createElement('div');
  ov.className = 'overlay';
  ov.innerHTML = `
    <div class="modal bk-dialog" role="dialog" style="width:980px;height:80vh">
      <h3>配置备份中心</h3>
      <div class="m-sub">监控中开启「自动备份」后，设备配置会按间隔抓取归档（<userData>\config-backups）。勾选两份备份可对比差异（旧 → 新）。</div>
      <div class="bk-main">
        <div class="bk-side">
          <div class="bk-hosts" id="bkHosts"></div>
          <div class="bk-files" id="bkFiles"></div>
        </div>
        <div class="bk-body">
          <div class="bk-toolbar">
            <span id="bkDiffInfo" class="bk-diffinfo"></span>
            <button type="button" class="tb" id="bkDiff" disabled>对比选中（旧 → 新）</button>
            <button type="button" class="tb" id="bkCross" title="两台设备各选一份备份对比差异（双机/堆叠成员、同批次接入交换机找配置漂移）">跨设备对比…</button>
            <button type="button" class="tb" id="bkSearch" title="跨设备、跨时间检索配置行：谁还开着 telnet、某网段配在哪、某条 ACL 从哪台设备抄来">全文检索…</button>
            <button type="button" class="tb" id="bkRestore" title="勾选一份备份，与最近一份备份生成恢复变更单，进入「配置变更下发」走 dry-run → 强制前置备份 → 逐行下发">恢复此备份…</button>
            <button type="button" class="tb" id="bkDelete" disabled>删除选中</button>
            <button type="button" class="tb" id="bkComp">合规检查…</button>
            <button type="button" class="tb" id="bkAi">AI 解析…</button>
            <button type="button" class="tb" id="bkIgnores" title="配置里时钟/运行时长/时间戳这类天天变却不代表有人改配置的行，在此按正则忽略，避免「配置有变化」天天误报">变更忽略规则…</button>
            <button type="button" class="tb" id="bkNow">立即备份当前地址</button>
            <button type="button" class="tb" data-act="openfolder">打开目录</button>
            <button type="button" class="tb" data-act="close">关闭</button>
          </div>
          <pre class="bk-content" id="bkContent" spellcheck="false"></pre>
        </div>
      </div>
    </div>`;
  root.appendChild(ov);
  ov.tabIndex = -1; ov.focus();
  const close = () => ov.remove();
  ov.addEventListener('pointerdown', (e) => { if (e.target === ov) close(); });
  ov.addEventListener('keydown', (e) => { if (e.key === 'Escape') { e.stopPropagation(); close(); } });
  let cur = { device: '', host: '' };
  let items = [];
  let sel = new Set();
  let presetApplied = false; // 预设只应用一次：用户随后点其它主机不应被反复拉回预设设备

  const hostEl = ov.querySelector('#bkHosts');
  const filesEl = ov.querySelector('#bkFiles');
  const contentEl = ov.querySelector('#bkContent');
  const diffBtn = ov.querySelector('#bkDiff');
  const delBtn = ov.querySelector('#bkDelete');
  const restoreBtn = ov.querySelector('#bkRestore');
  const diffInfoEl = ov.querySelector('#bkDiffInfo');

  const renderFiles = () => {
    filesEl.innerHTML = items.map(f => `<label class="bk-file${sel.has(f.name) ? ' sel' : ''}" data-name="${U.escHtml(f.name)}"><input type="checkbox" class="bk-chk" data-name="${U.escHtml(f.name)}"${sel.has(f.name) ? ' checked' : ''}/><span class="nm">${U.escHtml(f.name)}</span><span class="sub">${U.fmtDateTime(new Date(f.time))} · ${U.fmtSize(f.size)}</span></label>`).join('') || '<div class="bk-empty">该地址暂无备份（开启监控的「自动备份」后自动生成）</div>';
    filesEl.querySelectorAll('.bk-file').forEach(el => {
      el.querySelector('input').addEventListener('change', () => {
        const name = el.dataset.name;
        if (sel.has(name)) sel.delete(name); else sel.add(name);
        if (sel.size > 2) { const first = sel.values().next().value; sel.delete(first); }
        renderFiles();
        updateBtns();
      });
      el.addEventListener('dblclick', () => viewFile(el.dataset.name));
    });
  };
  const updateBtns = () => {
    diffBtn.disabled = sel.size !== 2;
    delBtn.disabled = sel.size !== 1;
    restoreBtn.disabled = sel.size !== 1;
  };
  const viewFile = async (name) => {
    try {
      const r = await window.topoConfigBackup.read(cur.device, cur.host, name);
      contentEl.textContent = r && r.ok ? r.content : ('（读取失败：' + ((r && r.error) || '未知错误') + '）');
      diffInfoEl.textContent = '查看 ' + name;
    } catch (e) { contentEl.textContent = '（读取失败）'; }
  };
  let filesSeq = 0; // 计数器放 loadHosts 外层：重绘重置会让连点主机的旧响应守卫失效
  const loadFiles = async () => {
    const my = ++filesSeq; // 快速连点两台主机时，晚到的旧 list 响应作废（否则 items 与 cur 各指一台，双击读文件必失败）
    const r2 = await window.topoConfigBackup.list(cur.device, cur.host);
    if (my !== filesSeq) return;
    items = (r2 && r2.ok && r2.items) || [];
    renderFiles();
    updateBtns();
    contentEl.textContent = '';
    diffInfoEl.textContent = '';
  };
  const loadHosts = async () => {
    try {
      const r = await window.topoConfigBackup.hosts();
      const items2 = (r && r.ok && Array.isArray(r.items)) ? r.items.slice() : [];
      // 合并「正在监控且已开启自动备份、但尚未产生备份」的地址，让首份备份也能用「立即备份」触发
      try {
        const st = await window.topoMonitor.status();
        const mon = (st && st.ok && Array.isArray(st.items)) ? st.items : [];
        const known = new Set(items2.map(h => h.device + '@' + h.host));
        for (const it of mon) {
          if (!it.backupEnabled || !it.host) continue;
          const dev = it.name || it.deviceId || '';
          if (!dev || known.has(dev + '@' + it.host)) continue;
          known.add(dev + '@' + it.host);
          items2.push({ device: dev, host: it.host, count: 0, lastAt: 0, last: null, pending: true });
        }
      } catch (e) { /* 忽略：监控桥不可用时仅展示已有备份 */ }
      // 预设定位在渲染前完成（原实现命中后递归调用 loadHosts 重绘选中态，会无限异步递归）
      if (devicePreset && !presetApplied) {
        presetApplied = true;
        const want = presetDeviceKey(devicePreset);
        const hit = items2.find(h => h.device === want) || items2.find(h => h.device === String(devicePreset));
        if (hit) { cur.device = hit.device; cur.host = hit.host; }
      }
      hostEl.innerHTML = items2.map(h => `<div class="bk-host${h.device === cur.device && h.host === cur.host ? ' sel' : ''}" data-d="${U.escHtml(h.device)}" data-h="${U.escHtml(h.host)}"><span class="nm">${U.escHtml(h.device)}</span><span class="sub">${U.escHtml(h.host)} · ${h.pending ? '监控中' : h.count + ' 份'} · ${h.pending ? '尚未产生备份' : '最近 ' + U.fmtDateTime(new Date(h.lastAt))}</span></div>`).join('') || '<div class="bk-empty">暂无配置备份（开启监控的「自动备份」后自动生成）</div>';
      hostEl.querySelectorAll('.bk-host').forEach(el => {
        el.onclick = () => {
          cur.device = el.dataset.d;
          cur.host = el.dataset.h;
          sel.clear();
          loadHosts();
          loadFiles();
        };
      });
      if (cur.device && cur.host) loadFiles(); // 预设命中的地址：直接载入其备份列表
    } catch (e) { hostEl.innerHTML = '<div class="bk-empty">加载失败</div>'; }
  };
  diffBtn.onclick = async () => {
    if (sel.size !== 2) return;
    const [a, b] = [...sel];
    // 时间早的作为旧版本
    const fa = items.find(i => i.name === a), fb = items.find(i => i.name === b);
    const [oldN, newN] = (fa && fb && fa.time <= fb.time) ? [a, b] : [b, a];
    try {
      const d = await window.topoConfigBackup.diff(cur.device, cur.host, oldN, newN);
      if (!d || !d.ok) { diffInfoEl.textContent = ''; contentEl.textContent = '（对比失败：' + ((d && d.error) || '') + '）'; return; }
      diffInfoEl.textContent = '对比 ' + oldN + ' → ' + newN + '（+' + (d.added || 0) + '/-' + (d.removed || 0) + ' 行'
        + (d.ignoredRules ? '，已按 ' + d.ignoredRules + ' 条规则忽略易变行' : '') + '）';
      contentEl.innerHTML = d.changed
        ? fmtBackupDiff(d)
        : '<div class="bk-empty">两份备份在忽略易变行后完全一致（时钟 / 运行时长这类噪声行不算变更）。</div>';
    } catch (e) { contentEl.textContent = '（对比失败）'; }
  };
  ov.querySelector('#bkComp').onclick = () => { close(); openComplianceCheck(); };
  ov.querySelector('#bkCross').onclick = () => openConfigCrossDiff();
  ov.querySelector('#bkSearch').onclick = () => openConfigSearch(cur.device || '');
  // 恢复此备份：与最近一份备份（当前配置的近似）生成恢复变更单 → 进入「配置变更下发」走既有安全闸门
  restoreBtn.onclick = async () => {
    if (sel.size !== 1) return;
    const name = [...sel][0];
    const device = cur.device, host = cur.host;
    if (!device || !host) { toast('请先在左侧选择一台设备'); return; }
    try {
      const ls = await window.topoConfigBackup.list(device, host);
      const items = (ls && ls.ok && Array.isArray(ls.items)) ? ls.items : [];
      if (!items.length) { toast('该设备没有配置备份'); return; }
      if (name === items[0].name) { toast('所选备份已是最新一份（即当前配置记录）：无需恢复'); return; }
      const [rd, rc] = await Promise.all([
        window.topoConfigBackup.read(device, host, name),
        window.topoConfigBackup.read(device, host, items[0].name)
      ]);
      if (!rd || !rd.ok || !rc || !rc.ok) { toast('读取备份失败：' + ((rd && rd.error) || (rc && rc.error) || '')); return; }
      const node = state.nodes.find(n => String(n.name || n.id) === device && U.nodeMgmts(n).includes(host));
      const vendor = (node && U.DEPLOY_VENDORS[node.vendor]) ? node.vendor : 'huawei';
      const plan = U.buildRestoreChangeSet(String(rd.content || ''), String(rc.content || ''), vendor);
      if (!plan.ok) { toast(plan.error || '生成恢复变更单失败'); return; }
      if (!plan.text) { toast('与所选备份对比无差异，无需恢复'); return; }
      const summary = '将为 ' + device + '（' + host + '）生成恢复变更单：删除 ' + plan.del + ' 行 / 恢复+覆盖 ' + plan.add + ' 行'
        + (plan.manual.length ? ' / 需人工 ' + plan.manual.length + ' 行' : '')
        + '。以最近一份备份（' + items[0].name + '）为当前配置的近似；进入「配置变更下发」后仍会先 dry-run 预判、强制前置备份，逐行失败即停。';
      if (!(await confirmBox(summary))) return;
      close();
      openConfigDeploy(node ? node.id : '', { plan: plan.text });
    } catch (e) { toast('生成恢复变更单失败'); }
  };
  ov.querySelector('#bkIgnores').onclick = () => openConfigIgnoreRules();
  ov.querySelector('#bkAi').onclick = () => {
    if (sel.size !== 1) { toast('请先勾选一份备份再进行 AI 解析'); return; }
    const name = [...sel][0];
    const device = cur.device, host = cur.host;
    openAiAnalysis('config', {
      title: device + '/' + host + '/' + name,
      load: async () => {
        const r = await window.topoConfigBackup.read(device, host, name);
        if (!r || !r.ok) throw new Error((r && r.error) || '读取备份失败');
        return r.content;
      }
    });
  };
  ov.querySelector('#bkNow').onclick = async () => {
    if (!cur.host) { toast('请先选择一个管理地址'); return; }
    if (!window.topoMonitor || !window.topoMonitor.runBackup) { toast('立即备份需要监控任务在运行'); return; }
    const key = monitorKey(cur.device, cur.host);
    const r = await window.topoMonitor.runBackup(key);
    if (r && r.ok) {
      if (r.saved) { toast('已保存新备份：' + (r.name || '')); loadHosts(); }
      else if (r.skipped) toast('已备份：内容与上次一致，未新增文件（「无变化不新增」已开启）');
      else toast('备份未产生新文件：' + (r.error || '命令无输出'));
    } else {
      toast((r && r.error) || '触发备份失败');
    }
  };
  delBtn.onclick = async () => {
    if (sel.size !== 1) return;
    const name = [...sel][0];
    const r = await window.topoConfigBackup.remove(cur.device, cur.host, name);
    if (r && r.ok) { sel.clear(); const r2 = await window.topoConfigBackup.list(cur.device, cur.host); items = (r2 && r2.ok && r2.items) || []; renderFiles(); updateBtns(); toast('已删除备份 ' + name); }
    else toast('删除失败');
  };
  ov.querySelector('[data-act=openfolder]').onclick = () => { window.topoConfigBackup.openFolder().catch(() => {}); };
  ov.querySelector('[data-act=close]').onclick = close;
  loadHosts();
}

// 已抽出到 js/app-net-services.js（阶段 2）：nodeBySvcIp / NSV_SEV / openNetServices

TopoApp.features.monitorViews = { openMonitorLogs, fmtBackupDiff, openConfigCrossDiff, openConfigSearch, openConfigBackups };
Object.assign(TopoApp.fns, TopoApp.features.monitorViews);
})();
