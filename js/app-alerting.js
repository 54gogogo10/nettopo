// @ts-check
/* ============================================================
 * NetTopo app-alerting.js —— 告警依赖/等级/提示音与端到端链路连通性监测
 * 阶段 2 从 app.js 抽出；依赖 app-core.js 的共享状态与晚绑定桥。
 * ============================================================ */
(function () {
'use strict';
const { U, $, state } = TopoApp.core;
// 仍留在 app.js 的公共函数：晚绑定，调用时再解析（见 app-core.js 的 late 代理）
const { monitorKey, normalizeMonitorHosts, monitorBridge, confirmBox, trustedFpOf, toast } = TopoApp.late;

/* ================= 告警依赖抑制：向主进程推送拓扑邻接表 =================
 * 主进程按「设备间连线 + 哪些设备装了在线探测」判定上游失联，从而归并下游的离线通知。
 * 邻接表键与监控任务一致（deviceId@host）；拓扑/监控配置变化时重推（800ms 防抖 + 内容去重）。
 * ranks 为「上游度」（设备类型序）：只在同一轮齐掉、失败时刻分不出先后时用于裁决根因。 */
const ALERT_RANK = { cloud: 4, firewall: 3, router: 3, switch: 2, other: 1, server: 1, pc: 0 };
function alertRankOf(node) {
  const k = String((node && node.type) || '');
  return Object.prototype.hasOwnProperty.call(ALERT_RANK, k) ? ALERT_RANK[k] : 1;
}
let alertTopoPushed = '';
let alertTopoTimer = null;
function alertTopologySnapshot() {
  const keysOf = new Map();   // nodeId -> [监控任务 key…]
  for (const n of state.nodes) {
    const cfg = state.monitorCfg[n.id];
    if (!cfg || cfg.enabled === false) continue;
    const hosts = normalizeMonitorHosts(cfg);
    if (!hosts.length) continue;
    keysOf.set(n.id, hosts.map(r => monitorKey(n.id, r.host)));
  }
  const names = {}, ranks = {};
  for (const n of state.nodes) {
    const ks = keysOf.get(n.id);
    if (!ks) continue;
    for (const k of ks) { names[k] = String(n.name || ''); ranks[k] = alertRankOf(n); }
  }
  const edges = [];
  for (const l of (state.links || [])) {
    const a = keysOf.get(l.a), b = keysOf.get(l.b);
    if (!a || !b) continue;
    for (const ka of a) for (const kb of b) edges.push([ka, kb]);
  }
  return { edges, names, ranks };
}
function pushAlertTopology() {
  const bridge = window.topoMonitor;
  if (!bridge || !bridge.setTopology) return;
  try {
    const snap = alertTopologySnapshot();
    const json = JSON.stringify(snap);
    if (json === alertTopoPushed) return;      // 内容没变不重复过桥（拓扑不变时不产生 IPC 流量）
    alertTopoPushed = json;
    const r = bridge.setTopology(snap);
    if (r && typeof r.catch === 'function') r.catch(() => { alertTopoPushed = ''; });
  } catch (e) { alertTopoPushed = ''; }
}
/** 防抖推送：画布刷新（refreshPanel）频繁调用，这里合并成一次 */
function scheduleAlertTopology() {
  if (alertTopoTimer) return;
  alertTopoTimer = setTimeout(() => { alertTopoTimer = null; pushAlertTopology(); }, 800);
}

/** 从 hostKey 解析设备 id */
function deviceIdFromMonitorKey(key) {
  const i = String(key || '').lastIndexOf('@');
  return i > 0 ? key.slice(0, i) : String(key || '');
}

/** 聚合同一设备多个管理口的监控状态：任一错误→error；否则任一重连/连接中→对应态；全部监控中→monitoring */
function aggregateMonitorState(perHost) {
  const states = Object.values(perHost || {});
  if (!states.length) return null;
  if (states.some(s => s && s.alert)) return 'alert';
  if (states.some(s => s && s.probeOk === false)) return 'offline';
  if (states.some(s => s && s.state === 'error')) return 'error';
  if (states.some(s => s && s.state === 'reconnecting')) return 'reconnecting';
  if (states.some(s => s && s.state === 'connecting')) return 'connecting';
  if (states.every(s => s && s.state === 'monitoring')) return 'monitoring';
  return 'connecting';
}
/** 聚合文本：各管理口状态摘要 */
function aggregateMonitorText(perHost) {
  const arr = Object.entries(perHost || {});
  if (!arr.length) return '';
  return arr.map(([h, s]) => {
    let t = h + '：' + (s ? (s.text || s.state) : '未启动');
    if (s && s.alert) t += '【告警:' + s.alert + '】';
    else if (s && s.probeOk === false) t += '【探测离线】';
    if (s && s.backup && s.backup.error) t += '【备份失败】';
    else if (s && s.backup && s.backup.name) t += '【备份:' + (s.backup.first ? '首次' : (s.backup.changed ? '有变化' : '一致')) + '】';
    return t;
  }).join('；');
}

/** 命令字段统一为数组（兼容旧版单字符串配置） */

/* ================= 告警等级与分级提示音 =================
 * 等级定义、事件默认等级、音型规格都在 js/alert-level.js（与主进程同一份，避免两处口径漂移）；
 * 这里负责三件事：① 用 WebAudio 现场合成各等级音型（无音频文件、无外链，CSP 下可用）；
 * ② 「告警等级与提示音…」设置界面；③ 事件时间线上的等级徽标。 */
const ALV = globalThis.TopoAlertLevel || null;
const ALERT_LEVEL_FALLBACK = ['info', 'warning', 'critical', 'emergency'];
const ALERT_LEVEL_CN = { info: '提示', warning: '警告', critical: '严重', emergency: '紧急' };
/** 事件等级取值数组（alert-level.js 缺失时的兜底，保证界面不至于整块空白） */
function alertLevelList() { return (ALV && ALV.LEVELS) || ALERT_LEVEL_FALLBACK; }
function alertLevelName(lv) { return (ALV && ALV.levelName(lv)) || ALERT_LEVEL_CN[lv] || String(lv == null ? '' : lv); }
function alertLevelRank(lv) { return ALV ? ALV.rankOf(lv) : alertLevelList().indexOf(lv); }
/** 事件默认等级（渲染层只用于界面提示，权威判定在主进程） */
function alertLevelOf(type) { return ALV ? ALV.levelFor(type, null) : 'warning'; }

/* ---- 发声：WebAudio 合成。多台设备同时掉线时按最高等级合并 + 固定间隔，避免糊成一片长鸣 ---- */
const alertAudio = { ctx: null, pending: null, timer: null, busyUntil: 0, volume: 0.6 };
function alertAudioCtx() {
  if (alertAudio.ctx) return alertAudio.ctx;
  const Ctx = window.AudioContext || window.webkitAudioContext;
  if (!Ctx) return null;
  try { alertAudio.ctx = new Ctx(); } catch (e) { alertAudio.ctx = null; }
  return alertAudio.ctx;
}
/** 播放一个等级的音型：返回是否真的发声（无 WebAudio 环境返回 false） */
function playAlertTone(level, volume) {
  const spec = ALV && ALV.soundSpec ? ALV.soundSpec(level) : null;
  const ac = alertAudioCtx();
  if (!spec || !ac) return false;
  // 自动播放策略：首个用户手势前 AudioContext 可能处于 suspended；这里顺手 resume，
  // 恢复不了就这一次静默（值班场景下用户总有交互，不会一直哑）
  if (ac.state === 'suspended') { try { ac.resume(); } catch (e) { /* ignore */ } }
  const v = Math.max(0, Math.min(1, Number(volume))) * (Number(spec.gain) || 0.7) * 0.3;
  let at = ac.currentTime + 0.02;
  try {
    for (const w of (spec.waves || [])) {
      const dur = Number(w.d) || 0.1;
      const osc = ac.createOscillator();
      const g = ac.createGain();
      osc.type = w.type || 'sine';
      osc.frequency.value = Number(w.f) || 800;
      // 梯形包络（起落各 8ms）：直接开关增益会有咔哒爆音
      g.gain.setValueAtTime(0, at);
      g.gain.linearRampToValueAtTime(v, at + 0.008);
      g.gain.setValueAtTime(v, at + Math.max(0.008, dur - 0.008));
      g.gain.linearRampToValueAtTime(0, at + dur);
      osc.connect(g); g.connect(ac.destination);
      osc.start(at); osc.stop(at + dur + 0.01);
      at += dur + (Number(w.after) || 0);
    }
  } catch (e) { return false; }
  return true;
}
/** 主进程告警音入口：冷却期内的多次告警只保留最高等级（一条紧急不会淹没在十条提示里） */
function playAlertSound(level, volume) {
  if (!ALV || !ALV.isLevel(level)) return;
  if (Number.isFinite(Number(volume))) alertAudio.volume = Math.max(0, Math.min(1, Number(volume)));
  if (!alertAudio.pending || alertLevelRank(level) > alertLevelRank(alertAudio.pending)) alertAudio.pending = level;
  pumpAlertSound();
}
function pumpAlertSound() {
  if (alertAudio.timer) return;
  const now = Date.now();
  if (now < alertAudio.busyUntil) {
    alertAudio.timer = setTimeout(() => { alertAudio.timer = null; pumpAlertSound(); }, alertAudio.busyUntil - now);
    return;
  }
  const lv = alertAudio.pending;
  if (!lv) return;
  alertAudio.pending = null;
  const dur = (ALV && ALV.soundDurationMs) ? ALV.soundDurationMs(lv) : 600;
  alertAudio.busyUntil = Date.now() + dur + ((ALV && ALV.MIN_GAP_MS) || 900);
  playAlertTone(lv, alertAudio.volume);
}
/** 试听：无视冷却与最低等级门槛（用户显式点的），但会占用冷却窗口避免与真实告警叠音 */
function previewAlertSound(level, volume) {
  if (Number.isFinite(Number(volume))) alertAudio.volume = Math.max(0, Math.min(1, Number(volume)));
  const dur = (ALV && ALV.soundDurationMs) ? ALV.soundDurationMs(level) : 600;
  alertAudio.pending = null;
  if (alertAudio.timer) { clearTimeout(alertAudio.timer); alertAudio.timer = null; }
  alertAudio.busyUntil = Date.now() + dur + 300;
  if (!playAlertTone(level, alertAudio.volume)) toast('当前环境不支持提示音（需桌面版 / 支持 WebAudio 的浏览器）');
}
/** 音型摘要（设置界面展示：几声、最高频率），让「等级不同声音不同」看得见 */
function alertToneText(level) {
  const spec = ALV && ALV.soundSpec ? ALV.soundSpec(level) : null;
  if (!spec || !spec.waves || !spec.waves.length) return '';
  const freqs = spec.waves.map(w => Number(w.f) || 0);
  return spec.waves.length + ' 声 · ' + Math.min.apply(null, freqs) + '~' + Math.max.apply(null, freqs) + ' Hz';
}

/** 「告警等级与提示音…」：声音开关 / 最低发声等级 / 音量 / 逐事件等级改写（存主进程 settings.json） */
function openAlertSoundConfig() {
  const bridge = monitorBridge();
  if (!bridge || !bridge.getSettings) { toast('告警等级与提示音需要桌面版（Electron）环境'); return; }
  const rootNode = $('#modalRoot');
  const ov = document.createElement('div');
  ov.className = 'overlay';
  const levels = alertLevelList();
  const lvOptions = (cur) => levels.map(lv => '<option value="' + U.escHtml(lv) + '"' + (lv === cur ? ' selected' : '') + '>' + U.escHtml(alertLevelName(lv)) + '</option>').join('');
  const evTypes = (ALV && ALV.EVENT_TYPES) || [];
  const evRows = evTypes.map(e => {
    const dft = alertLevelOf(e.type);
    return '<div class="as-ev" data-type="' + U.escHtml(e.type) + '"><span class="as-ev-nm">' + U.escHtml(e.label)
      + ' <span class="as-ev-dft" title="默认等级（本项已被改写）" hidden>默认 ' + U.escHtml(alertLevelName(dft)) + '</span></span>'
      + '<select class="as-ev-sel" title="该事件的告警等级">' + lvOptions(dft) + '</select></div>';
  }).join('');
  ov.innerHTML = `
    <div class="modal ws-dialog as-dialog" role="dialog" style="width:660px">
      <h3>告警等级与提示音</h3>
      <div class="m-sub">告警按 <b>提示 &lt; 警告 &lt; 严重 &lt; 紧急</b> 四级提醒，不同等级发出不同音型（现场合成，不依赖音频文件）。等级决定两件事：<b>是否发声</b>（低于「最低发声等级」的告警只记事件、不出声）与<b>怎么响</b>。事件时间线同样按等级标注，便于值班时快速分辨轻重缓急。</div>
      <div class="frow" style="display:flex;align-items:center;gap:18px;flex-wrap:wrap">
        <label class="as-ck" title="关闭后所有告警都不再发声，系统通知也一并静音（事件时间线照常记录）"><input id="asEnabled" type="checkbox" checked/>告警时按等级发出提示音</label>
        <label class="as-ck">最低发声等级 <select id="asMin">${lvOptions('warning')}</select></label>
        <label class="as-ck">音量 <input id="asVol" type="range" min="0" max="100" step="1" value="60" style="width:110px"/>
          <span id="asVolTxt" class="as-vol">60%</span></label>
        <label class="as-ck" title="未确认的告警（警告及以上）超过该时长后，升一级并重发通知（系统通知 + 提示音 + Webhook 同源）；每条只升级一次，0 = 关闭">未确认升级重发 <input id="asEsc" type="number" min="0" max="1440" step="5" value="0" style="width:66px"/> 分钟（0 关闭）</label>
        <button type="button" class="tb as-tryall" id="asTryAll" title="依次试听四个等级的音型">依次试听</button>
      </div>
      <div class="as-sect">各等级音型</div>
      <div class="as-tone-list">${levels.map(lv => '<div class="as-tone"><span class="as-lv lvl-' + U.escHtml(lv) + '">' + U.escHtml(alertLevelName(lv)) + '</span><span class="as-tone-t">' + U.escHtml(alertToneText(lv)) + '</span><button type="button" class="tb as-try" data-lv="' + U.escHtml(lv) + '">试听</button></div>').join('')}</div>
      <div class="as-sect">事件等级（逐项可改；「设备离线」等已有合理默认）</div>
      <div class="as-ev-list">${evRows || '<div class="m-sub">等级表不可用</div>'}</div>
      <div class="m-actions">
        <button type="button" class="tb" data-act="reset" title="恢复全部默认等级与提示音设置">恢复默认</button>
        <button type="button" class="tb" data-act="cancel">取消</button>
        <button type="button" class="tb primary" data-act="save">保存</button>
      </div>
    </div>`;
  rootNode.appendChild(ov);
  ov.tabIndex = -1; ov.focus();
  const close = () => ov.remove();
  ov.addEventListener('pointerdown', (e) => { if (e.target === ov) close(); });
  ov.addEventListener('keydown', (e) => { if (e.key === 'Escape') { e.stopPropagation(); close(); } });
  const volEl = ov.querySelector('#asVol');
  const volTxt = ov.querySelector('#asVolTxt');
  const curVolume = () => Math.max(0, Math.min(100, parseInt(volEl.value, 10) || 0)) / 100;
  // 「默认 X」小标只在等级被改写后出现：与下拉同值时是冗余信息，一堆重复标签只会让人看不清哪几项被改过
  const syncDftChip = (row) => {
    const dft = alertLevelOf(row.dataset.type);
    const chip = row.querySelector('.as-ev-dft');
    if (!chip) return;
    chip.hidden = (row.querySelector('.as-ev-sel').value === dft);
    chip.textContent = '默认 ' + alertLevelName(dft);
  };
  ov.querySelectorAll('.as-ev').forEach(row => {
    row.querySelector('.as-ev-sel').onchange = () => syncDftChip(row);
    syncDftChip(row);
  });
  volEl.oninput = () => { volTxt.textContent = volEl.value + '%'; };
  // 音量滑条即点即听：拖动时能直接听出音量大小（不试听就不知道该设多少）
  volEl.onchange = () => previewAlertSound('warning', curVolume());
  ov.querySelectorAll('.as-try').forEach(btn => { btn.onclick = () => previewAlertSound(btn.dataset.lv, curVolume()); });
  ov.querySelector('#asTryAll').onclick = () => {
    // 依次试听：靠合成器排程错开，不阻塞界面（点一次听全，不用逐个点）
    let i = 0;
    const next = () => {
      if (!document.body.contains(ov) || i >= levels.length) return;
      previewAlertSound(levels[i], curVolume());
      const ms = ((ALV && ALV.soundDurationMs) ? ALV.soundDurationMs(levels[i]) : 600) + 250;
      i++;
      setTimeout(next, ms);
    };
    next();
  };
  // 读当前设置（含用户已改写的等级表）
  bridge.getSettings().then((r) => {
    if (!r || !r.ok || !document.body.contains(ov)) return;
    const snd = r.sound || {};
    ov.querySelector('#asEnabled').checked = snd.enabled !== false;
    ov.querySelector('#asMin').value = snd.minLevel || 'warning';
    ov.querySelector('#asEsc').value = snd.escalateMin || 0;
    const pct = Math.round((snd.volume != null ? snd.volume : 0.6) * 100);
    volEl.value = String(pct);
    volTxt.textContent = pct + '%';
    const lvMap = r.levels || {};
    ov.querySelectorAll('.as-ev').forEach(row => {
      const v = lvMap[row.dataset.type];
      if (v) row.querySelector('.as-ev-sel').value = v;
      syncDftChip(row);
    });
  }).catch(() => { /* 读取失败按默认展示，保存时会覆盖 */ });
  ov.querySelector('[data-act=cancel]').onclick = close;
  ov.querySelector('[data-act=reset]').onclick = () => {
    ov.querySelector('#asEnabled').checked = true;
    ov.querySelector('#asMin').value = (ALV && ALV.DEFAULT_MIN_LEVEL) || 'warning';
    ov.querySelector('#asEsc').value = 0;
    volEl.value = String(Math.round(((ALV && ALV.DEFAULT_VOLUME) || 0.6) * 100));
    volTxt.textContent = volEl.value + '%';
    ov.querySelectorAll('.as-ev').forEach(row => { row.querySelector('.as-ev-sel').value = alertLevelOf(row.dataset.type); syncDftChip(row); });
    toast('已恢复默认等级与提示音设置，点「保存」生效');
  };
  ov.querySelector('[data-act=save]').onclick = async () => {
    const levels2 = {};
    ov.querySelectorAll('.as-ev').forEach(row => {
      const v = row.querySelector('.as-ev-sel').value;
      // 只提交与默认不同的项：默认表升级后未被用户改写的类型自动跟随新默认
      if (v && v !== alertLevelOf(row.dataset.type)) levels2[row.dataset.type] = v;
    });
    const sound = { enabled: ov.querySelector('#asEnabled').checked, minLevel: ov.querySelector('#asMin').value, volume: curVolume(), escalateMin: Math.max(0, Math.min(1440, parseInt(ov.querySelector('#asEsc').value, 10) || 0)) };
    alertAudio.volume = sound.volume;
    try {
      if (bridge.setSound) await bridge.setSound(sound);
      if (bridge.setAlertLevels) await bridge.setAlertLevels(levels2);
    } catch (e) { toast('保存失败：' + String((e && e.message) || e)); return; }
    close();
    toast(sound.enabled
      ? '已保存：' + alertLevelName(sound.minLevel) + '及以上告警发声，音量 ' + Math.round(sound.volume * 100) + '%'
      : '已保存：告警提示音已关闭（事件与系统通知照常，通知本身也静音）');
  };
}

/** 「告警外发（Webhook）…」：把告警转发到企业微信/钉钉/飞书群机器人或自建接收端——人离开电脑也能收到。
 *  与系统通知同源同等级（挂在 notifyUser 出口），受「最低外发等级」与冷却约束；secret 密文落盘、
 *  界面只见「已设置」；发送失败尽力而为（事件时间线仍有全量记录）。 */
function openWebhookConfig() {
  const bridge = monitorBridge();
  if (!bridge || !bridge.getSettings || !bridge.setWebhook) { toast('告警外发需要桌面版（Electron）环境'); return; }
  const rootNode = $('#modalRoot');
  const ov = document.createElement('div');
  ov.className = 'overlay';
  const levels = alertLevelList();
  const lvOptions = (cur) => levels.map(lv => '<option value="' + U.escHtml(lv) + '"' + (lv === cur ? ' selected' : '') + '>' + U.escHtml(alertLevelName(lv)) + '</option>').join('');
  const fmtOptions = (cur) => ['generic', 'wecom', 'dingtalk', 'feishu'].map(f =>
    '<option value="' + f + '"' + (f === cur ? ' selected' : '') + '>'
    + ({ generic: '通用 JSON（自建接收端）', wecom: '企业微信群机器人', dingtalk: '钉钉群机器人（可选加签）', feishu: '飞书群机器人（可选签名）' }[f]) + '</option>').join('');
  ov.innerHTML = `
    <div class="modal ws-dialog" role="dialog" style="width:600px">
      <h3>告警外发（Webhook）</h3>
      <div class="m-sub">把告警转发到 <b>企业微信 / 钉钉 / 飞书群机器人</b>或自建接收端——手机上即可收到，人不在电脑前也不漏。与系统通知<b>同源同等级</b>：低于最低外发等级的告警不外发；冷却期内的新告警不重复外发（事件时间线均有全量记录）。地址与密钥仅保存在本机（密钥加密落盘）。</div>
      <div class="frow" style="display:flex;align-items:center;gap:16px;flex-wrap:wrap">
        <label class="as-ck" title="开启后按最低外发等级转发告警"><input id="whEnabled" type="checkbox"/>启用告警外发</label>
        <label class="as-ck">最低外发等级 <select id="whMin">${lvOptions('critical')}</select></label>
        <label class="as-ck" title="两次外发的最小间隔：防极端刷屏（依赖抑制已归并下游离线，通常无需调大）">冷却 <input id="whCd" type="number" min="0" max="3600" style="width:64px" value="10"/> 秒</label>
      </div>
      <div class="frow"><label>消息格式</label><select id="whFmt" style="flex:1">${fmtOptions('generic')}</select></div>
      <div class="frow"><label>Webhook 地址</label><input id="whUrl" type="text" placeholder="https://qyapi.weixin.qq.com/cgi-bin/webhook/send?key=…" style="flex:1" autocomplete="off" spellcheck="false"/></div>
      <div class="frow"><label>加签密钥</label><input id="whSecret" type="password" placeholder="（钉钉/飞书加签密钥，可选）" style="flex:1" autocomplete="new-password"/>
        <button type="button" class="tb" id="whSecretClear" hidden style="padding:2px 8px;font-size:11px" title="移除已保存的加签密钥">移除</button>
        <span id="whSecretState" class="t-mut" style="white-space:nowrap"></span></div>
      <div class="m-sub">钉钉机器人安全设置选「加签」、飞书选「签名校验」时填密钥；企业微信与通用 JSON 留空。密钥经系统加密保存在本机，界面上不再回显。</div>
      <div class="m-actions">
        <button type="button" class="tb" id="whTest" title="按当前弹窗里填写的地址/格式/密钥立即发一条测试消息（无需先保存）">发送测试</button>
        <button type="button" class="tb" data-act="cancel">取消</button>
        <button type="button" class="tb primary" data-act="save">保存</button>
      </div>
    </div>`;
  rootNode.appendChild(ov);
  ov.tabIndex = -1; ov.focus();
  const close = () => ov.remove();
  ov.addEventListener('pointerdown', (e) => { if (e.target === ov) close(); });
  ov.addEventListener('keydown', (e) => { if (e.key === 'Escape') { e.stopPropagation(); close(); } });
  let savedHasSecret = false, clearSecret = false;
  bridge.getSettings().then((r) => {
    if (!r || !r.ok || !document.body.contains(ov)) return;
    const w = r.webhook || {};
    ov.querySelector('#whEnabled').checked = !!w.enabled;
    ov.querySelector('#whMin').value = w.minLevel || 'critical';
    ov.querySelector('#whCd').value = String(w.cooldownSec != null ? w.cooldownSec : 10);
    ov.querySelector('#whFmt').value = w.format || 'generic';
    ov.querySelector('#whUrl').value = w.url || '';
    savedHasSecret = !!w.hasSecret;
    ov.querySelector('#whSecretState').textContent = savedHasSecret ? '已设置（输入框留空保存则保持不变）' : '';
    ov.querySelector('#whSecretClear').hidden = !savedHasSecret;
  }).catch(() => { /* 读取失败按默认展示 */ });
  ov.querySelector('#whSecretClear').onclick = () => {
    clearSecret = true;
    ov.querySelector('#whSecretClear').hidden = true;
    ov.querySelector('#whSecretState').textContent = '保存后将移除已设置的密钥';
  };
  ov.querySelector('#whTest').onclick = async () => {
    if (!bridge.webhookTest) { toast('当前版本主进程不支持测试发送'); return; }
    const btn = ov.querySelector('#whTest');
    btn.disabled = true; btn.textContent = '发送中…';
    try {
      const r = await bridge.webhookTest({
        url: ov.querySelector('#whUrl').value.trim(),
        format: ov.querySelector('#whFmt').value,
        secret: ov.querySelector('#whSecret').value
      });
      toast(r && r.ok ? '测试消息已发出：接收端返回成功（2xx）' : '测试失败：' + ((r && r.error) || '未知错误'));
    } catch (e) { toast('测试失败：' + String((e && e.message) || e)); }
    btn.disabled = false; btn.textContent = '发送测试';
  };
  ov.querySelector('[data-act=cancel]').onclick = close;
  ov.querySelector('[data-act=save]').onclick = async () => {
    const url = ov.querySelector('#whUrl').value.trim();
    if (ov.querySelector('#whEnabled').checked && !/^https?:\/\/./i.test(url)) { toast('启用外发需填写有效的 http(s) Webhook 地址'); return; }
    const secretInput = ov.querySelector('#whSecret').value;
    const webhook = {
      enabled: ov.querySelector('#whEnabled').checked,
      url: url,
      format: ov.querySelector('#whFmt').value,
      minLevel: ov.querySelector('#whMin').value,
      cooldownSec: Math.max(0, Math.min(3600, parseInt(ov.querySelector('#whCd').value, 10) || 10))
    };
    // secret 三态：有输入 → 提交明文（落盘前主进程加密）；留空且已设置 → 不提交（保持不变）；点过「移除」→ 提交空串
    if (secretInput) webhook.secret = secretInput;
    else if (clearSecret) webhook.secret = '';
    try { await bridge.setWebhook(webhook); } catch (e) { toast('保存失败：' + String((e && e.message) || e)); return; }
    close();
    toast(webhook.enabled ? '已保存：' + alertLevelName(webhook.minLevel) + '及以上告警将外发到 Webhook' : '已保存：告警外发已关闭');
  };
}

/* ================= 端到端链路连通性监测（监控 ▾ 采集与告警 ▸ 链路连通性监测…） =================
 * 拓扑 → 任务（逐段与目标地址）由 js/link-path.js 的公用逻辑算好，下发主进程后按间隔探测
 * （本机 ICMP/TCP，或从段起点设备执行 ping），结果经 link:result / link:state 回推，
 * 逐段明细与状态翻转事件都在面板与监控中心「链路」页签里呈现。
 * 持久化只存「拓扑与策略」：探测凭据要么是统一凭据库的 credId，要么在**发送前**从该设备的
 * 监控配置现取——明文只经 IPC 进主进程内存，不落 localStorage（与监控任务同一条安全口径）。 */
const LP = globalThis.TopoLinkPath || null;
const LINK_TASKS_KEY = 'nettopo.linkTasks';
const LINK_OVERLAY_KEY = 'nettopo.linkOverlay';
const LINK_STATE_CN = { up: '连通', down: '中断', unknown: '未知' };
const LINK_MODE_CN = { local: '本机', device: '设备侧' };
/** 视图刷新回调（面板与监控中心「链路」页签各自注册，探测结果到达时统一刷新） */
const linkViewRefreshers = new Set();

function linkBridge(silent) {
  if (window.topoLink && window.topoLink.start) return window.topoLink;
  if (!silent) toast('链路连通性监测需要桌面版（Electron）环境');
  return null;
}
function linkTasks() { if (!Array.isArray(state.linkTasks)) state.linkTasks = []; return state.linkTasks; }
function linkTaskOf(key) { return linkTasks().find(t => t && t.id === key) || null; }
function linkStatusOf(key) { return (state.linkStatus && state.linkStatus[key]) || null; }
/** 链路任务 → 可持久化形态（剥离凭据：只留 credId / 跟随监控配置的标记） */
function stripLinkTask(t) {
  if (!t || !t.id) return null;
  return {
    id: String(t.id), kind: t.kind === 'path' ? 'path' : 'link', name: String(t.name || ''),
    enabled: t.enabled !== false, mode: t.mode === 'device' ? 'device' : 'local',
    protocol: t.protocol === 'tcp' ? 'tcp' : 'icmp', port: parseInt(t.port, 10) || 80,
    intervalSec: parseInt(t.intervalSec, 10) || 60, timeoutMs: parseInt(t.timeoutMs, 10) || 3000,
    vendor: String(t.vendor || 'generic'), failThreshold: parseInt(t.failThreshold, 10) || 2,
    okThreshold: parseInt(t.okThreshold, 10) || 1, baselineFirst: t.baselineFirst !== false,
    credMode: t.credMode === 'cred' ? 'cred' : 'monitor', credId: String(t.credId || ''),
    linkIds: (Array.isArray(t.linkIds) ? t.linkIds : []).map(String).slice(0, 24),
    nodeIds: (Array.isArray(t.nodeIds) ? t.nodeIds : []).map(String).slice(0, 13),
    segments: (Array.isArray(t.segments) ? t.segments : []).slice(0, 12).map(s => ({
      index: s.index, linkId: String(s.linkId || ''), aId: String(s.aId || ''), bId: String(s.bId || ''),
      aName: String(s.aName || ''), bName: String(s.bName || ''), target: String(s.target || ''),
      targetKind: s.targetKind === 'mgmt' ? 'mgmt' : 'ifip', aIf: String(s.aIf || ''), bIf: String(s.bIf || ''),
      from: { deviceId: String((s.from && s.from.deviceId) || ''), name: String((s.from && s.from.name) || ''), host: String((s.from && s.from.host) || '') }
    }))
  };
}
function saveLinkTasks() {
  try { localStorage.setItem(LINK_TASKS_KEY, JSON.stringify(linkTasks().map(stripLinkTask).filter(Boolean))); } catch (e) { /* 存储超限忽略 */ }
}
function loadLinkTasks() {
  try {
    const raw = localStorage.getItem(LINK_TASKS_KEY);
    const arr = raw ? JSON.parse(raw) : [];
    return Array.isArray(arr) ? arr.map(stripLinkTask).filter(Boolean) : [];
  } catch (e) { return []; }
}
/** 发送给主进程的载荷：补上探测凭据（设备模式）。凭据只在这一次 IPC 里出现，不写 state、不落盘 */
function linkPayloadOf(t) {
  const out = stripLinkTask(t);
  if (!out || out.mode !== 'device') return out;
  for (const s of out.segments) {
    const f = s.from;
    if (out.credMode === 'cred' && out.credId) { f.credId = out.credId; continue; }
    // 跟随该设备「设备监控」配置的凭据：优先匹配同一个管理地址，其次该设备的第一行
    const rows = normalizeMonitorHosts(state.monitorCfg[f.deviceId]);
    const row = rows.find(r => String(r.host) === String(f.host)) || rows[0];
    if (!row) continue;                       // 无凭据：主进程会以「缺少管理地址」如实拒绝启动
    f.host = f.host || String(row.host || '');
    // 该管理口的监控配置走凭据库档案：渲染层没有明文可取，直接转交 credId 由主进程补齐
    if (row.credId) { f.credId = row.credId; continue; }
    f.port = row.port || ''; f.protocol = row.protocol || 'ssh';
    f.username = row.username || ''; f.password = row.password || '';
    f.privateKey = row.privateKey || ''; f.keyPassphrase = row.keyPass || '';
    f.expectFp = f.expectFp || trustedFpOf(f.host, row.port);
  }
  return out;
}
/** 配置签名：内容变了才重启任务（主进程不比对配置，重下发即生效） */
function linkTaskSignature(t) {
  const c = stripLinkTask(t);
  if (!c) return '';
  return JSON.stringify(c);
}
function nextLinkTaskId(prefix) {
  const used = new Set(linkTasks().map(t => t.id));
  for (let i = 1; i < 9999; i++) { const id = (prefix || 'lk') + i; if (!used.has(id)) return id; }
  return (prefix || 'lk') + Date.now();
}
/** 链路状态叠加开关（默认开）：连线按监测结论着色 */
function linkOverlayOn() { try { return localStorage.getItem(LINK_OVERLAY_KEY) !== '0'; } catch (e) { return true; } }
/** 取最坏状态：中断 > 未知 > 连通（一条连线被多个任务覆盖时以最差者告警） */
function worstLinkState(a, b) {
  const rank = { '': 0, up: 1, unknown: 2, down: 3 };
  return (rank[b] || 0) > (rank[a] || 0) ? b : a;
}
/** 把监测结论画到连线上（结果按间隔高频到达，渲染层内部做状态比较，未变不重绘） */
function syncLinkMonOverlay() {
  const renderer = TopoApp.core.renderer;
  const map = new Map();
  if (linkOverlayOn()) {
    for (const t of linkTasks()) {
      const st = linkStatusOf(t.id);
      if (!st || !st.baselined || !st.state) continue;
      for (const lid of (t.linkIds || [])) map.set(lid, worstLinkState(map.get(lid), st.state));
    }
  }
  renderer.setLinkStates(map);
}
/** 侧栏设备的链路监测标记（方形小点，与圆形「监控」标记区分）：有中断标红，全部连通标绿 */
function linkBadgeHtml(nodeId) {
  let total = 0, down = 0;
  for (const t of linkTasks()) {
    if (!t.enabled) continue;
    const hit = (t.nodeIds || []).indexOf(nodeId) >= 0
      || (t.segments || []).some(s => s.aId === nodeId || s.bId === nodeId || (s.from && s.from.deviceId === nodeId));
    if (!hit) continue;
    total++;
    const st = linkStatusOf(t.id);
    if (st && st.state === 'down') down++;
  }
  if (!total) return '';
  return down
    ? '<span class="lk-badge down" title="端到端链路监测：' + down + '/' + total + ' 条中断（监控 ▾ 采集与告警 ▸ 链路连通性监测…）"></span>'
    : '<span class="lk-badge ok" title="端到端链路监测：' + total + ' 条全部连通"></span>';
}
/** 拉取主进程运行态并刷新画布着色 / 面板 / 监控中心 */
async function syncLinkStatus() {
  const bridge = linkBridge(true);
  if (!bridge || !bridge.status) return;
  try {
    const r = await bridge.status();
    const items = (r && r.ok && Array.isArray(r.items)) ? r.items : [];
    const map = {};
    for (const it of items) map[it.key] = it;
    state.linkStatus = map;
  } catch (e) { /* 拉取失败保留上次状态 */ }
  syncLinkMonOverlay();
  for (const fn of linkViewRefreshers) { try { fn(); } catch (e) { /* 单个视图刷新失败不影响其余 */ } }
}
/** 与主进程运行态对齐：停掉多余任务、启动缺失或配置已变的任务（与 reconcileMonitors 同口径的置脏重跑） */
async function reconcileLinkMon() {
  const bridge = linkBridge(true);
  if (!bridge) return;
  if (reconcileLinkMon._busy) { reconcileLinkMon._dirty = true; return; }
  reconcileLinkMon._busy = true;
  try {
    let items = [];
    try { const r = await bridge.status(); items = (r && r.ok && Array.isArray(r.items)) ? r.items : []; } catch (e) { /* 视为无运行任务 */ }
    const running = new Map(items.map(i => [i.key, i]));
    const sent = (state.linkSentSig && typeof state.linkSentSig === 'object') ? state.linkSentSig : (state.linkSentSig = {});
    const desired = new Map();
    for (const t of linkTasks()) if (t.enabled) desired.set(t.id, t);
    for (const key of running.keys()) {
      if (!desired.has(key)) { try { await bridge.stop(key); } catch (e) { /* ignore */ } delete sent[key]; }
    }
    for (const [key, t] of desired) {
      const sig = linkTaskSignature(t);
      if (running.has(key) && sent[key] === sig) continue;   // 在跑且配置没变：不动它
      if (running.has(key)) { try { await bridge.stop(key); } catch (e) { /* ignore */ } }
      const res = await bridge.start(linkPayloadOf(t));
      if (res && res.ok) sent[key] = sig;
      else { delete sent[key]; toast('链路监测「' + t.name + '」启动失败：' + ((res && res.error) || '未知错误')); }
    }
    await syncLinkStatus();
  } catch (e) {
    // 桥断/主进程异常：如实提示，不再以 unhandled rejection 形式漏出（置脏重跑语义由 finally 保留）
    toast('链路监测与后台对齐失败：' + String((e && e.message) || e), 'error');
  } finally {
    reconcileLinkMon._busy = false;
    if (reconcileLinkMon._dirty) { reconcileLinkMon._dirty = false; reconcileLinkMon(); }
  }
}
/** 任务增删改的统一出口：落盘 + 与主进程对齐 */
function commitLinkTasks(msg) {
  saveLinkTasks();
  reconcileLinkMon();
  for (const fn of linkViewRefreshers) { try { fn(); } catch (e) { /* ignore */ } }
  if (msg) toast(msg);
}
function removeLinkTask(key) {
  const arr = linkTasks();
  const i = arr.findIndex(t => t.id === key);
  if (i < 0) return;
  arr.splice(i, 1);
  if (state.linkStatus) delete state.linkStatus[key];
  const bridge = linkBridge(true);
  if (bridge && bridge.stop) { try { bridge.stop(key); } catch (e) { /* ignore */ } }
  if (state.linkSentSig) delete state.linkSentSig[key];
  commitLinkTasks('已删除链路监测任务');
}
/** 为当前图纸的全部连线生成监测任务（已有任务覆盖的连线跳过；无可用地址的连线如实计数） */
function addLinkTasksForAllLinks() {
  if (!LP) { toast('链路监测逻辑未加载'); return; }
  if (!state.links.length) { toast('当前图纸没有连线'); return; }
  const covered = new Set();
  for (const t of linkTasks()) for (const lid of (t.linkIds || [])) covered.add(lid);
  const todo = state.links.filter(l => !covered.has(l.id));
  if (!todo.length) { toast('当前图纸的连线都已建立监测任务'); return; }
  const built = LP.buildLinkTasks({ nodes: state.nodes, links: todo });
  if (!built.tasks.length) {
    toast('没有可监测的连线：' + (built.skipped[0] ? built.skipped[0].reason : '缺少地址'));
    return;
  }
  for (const t of built.tasks) {
    t.id = nextLinkTaskId('lk');
    t.mode = 'local';
    linkTasks().push(stripLinkTask(t));
  }
  commitLinkTasks('已为 ' + built.tasks.length + ' 条连线建立监测'
    + (built.skipped.length ? '；' + built.skipped.length + ' 条跳过（' + built.skipped[0].reason + '）' : ''));
}
/** 新建端到端路径监测：选起点/终点 + 探测方式（本机逐跳 / 从源设备侧） */
function openLinkPathDialog() {
  if (!LP) { toast('链路监测逻辑未加载'); return; }
  if (state.nodes.length < 2) { toast('至少需要两台设备才能建立端到端路径监测'); return; }
  const nodeOpts = (selId) => state.nodes.map(n => '<option value="' + U.escHtml(n.id) + '"' + (n.id === selId ? ' selected' : '') + '>' + U.escHtml(n.name) + '</option>').join('');
  const optsFrom = nodeOpts(state.nodes[0].id);
  const optsTo = nodeOpts((state.nodes[1] || state.nodes[0]).id);   // 终点默认第二台：默认两端同一台会让「建立监测」直接被拒
  const byId = new Map(state.nodes.map(n => [n.id, n]));
  const rootNode = $('#modalRoot');
  const ov = document.createElement('div');
  ov.className = 'overlay';
  ov.innerHTML = `
    <div class="modal ws-dialog" role="dialog" style="width:560px">
      <h3>新建端到端路径监测</h3>
      <div class="m-sub">沿拓扑自动选路（最宽路径），逐段探测并定位断点。<b>本机</b>模式从本机逐跳探测目标接口 IP（零配置，要求本机能到达这些地址）；<b>设备侧</b>模式从每段起点设备执行 ping（设备视角最准，需该设备有可用凭据）。</div>
      <div class="frow"><div class="frow-inline">
        <div class="frow"><label>起点设备</label><select id="lkFrom">${optsFrom}</select></div>
        <div class="frow"><label>终点设备</label><select id="lkTo">${optsTo}</select></div>
      </div></div>
      <div class="frow"><div class="frow-inline">
        <div class="frow"><label>探测方式</label><select id="lkMode">
          <option value="local">本机逐跳探测</option>
          <option value="device">从段起点设备探测</option>
        </select></div>
        <div class="frow"><label>协议</label><select id="lkProto"><option value="icmp">ICMP（ping）</option><option value="tcp">TCP 端口</option></select></div>
        <div class="frow" id="lkPortRow" hidden><label>TCP 端口</label><input id="lkPort" type="number" min="1" max="65535" value="80"/></div>
      </div></div>
      <div class="frow"><div class="frow-inline">
        <div class="frow"><label>探测间隔（秒）</label><input id="lkInterval" type="number" min="10" max="3600" value="60"/></div>
        <div class="frow"><label>连续失败判中断</label><input id="lkFail" type="number" min="1" max="5" value="2"/></div>
        <div class="frow"><label>超时（毫秒）</label><input id="lkTimeout" type="number" min="500" max="30000" step="500" value="3000"/></div>
      </div></div>
      <div class="frow" id="lkDevRow" hidden><label>设备厂家（设备侧模式的 ping 语法）</label><select id="lkVendor">
        <option value="generic">通用 / Linux（ping -c N -W S）</option>
        <option value="huawei">华为（ping -c N，经典 VRP / 云路由通用）</option>
        <option value="h3c">H3C Comware（ping -c N）</option>
        <option value="cisco">思科 IOS（ping ip repeat N timeout S）</option>
        <option value="ruijie">锐捷（ping -c N）</option>
        <option value="juniper">Juniper Junos（ping ip count N rapid）</option>
        <option value="fortinet">飞塔 FortiGate（execute ping）</option>
      </select></div>
      <div class="frow" id="lkCredRow" hidden><label>探测凭据</label>
        <select id="lkCred">
          <option value="monitor">跟随各段起点设备的「设备监控」凭据</option>
          <option value="cred">统一凭据库条目</option>
        </select>
        <select id="lkCredId" hidden title="统一凭据库条目"></select>
      </div>
      <div class="frow"><label class="ck-field"><input id="lkBaseline" type="checkbox" checked/><span>首轮探测只建立基线（不报警），此后仅状态翻转时告警——避免「本机天生到不了该地址」刷屏</span></label></div>
      <div class="m-actions">
        <button type="button" class="tb" data-act="cancel">取消</button>
        <button type="button" class="tb primary" data-act="ok">建立监测</button>
      </div>
    </div>`;
  rootNode.appendChild(ov);
  ov.tabIndex = -1; ov.focus();
  const close = () => ov.remove();
  ov.addEventListener('pointerdown', (e) => { if (e.target === ov) close(); });
  ov.addEventListener('keydown', (e) => { if (e.key === 'Escape') { e.stopPropagation(); close(); } });
  const syncRows = () => {
    const dev = ov.querySelector('#lkMode').value === 'device';
    ov.querySelector('#lkDevRow').hidden = !dev;
    ov.querySelector('#lkCredRow').hidden = !dev;
    ov.querySelector('#lkPortRow').hidden = ov.querySelector('#lkProto').value !== 'tcp';
    const byCred = ov.querySelector('#lkCred').value === 'cred';
    ov.querySelector('#lkCredId').hidden = !dev || !byCred;
    if (dev && byCred) loadCredOptions();
  };
  ov.querySelector('#lkMode').onchange = syncRows;
  ov.querySelector('#lkProto').onchange = syncRows;
  ov.querySelector('#lkCred').onchange = syncRows;
  /** 统一凭据库条目按需拉取（只回 id 与展示名，不含口令） */
  const loadCredOptions = async () => {
    const sel = ov.querySelector('#lkCredId');
    if (sel.dataset.loaded === '1') return;
    sel.dataset.loaded = '1';
    try {
      const r = await window.topoCred.list();
      const items = (r && r.ok && Array.isArray(r.items)) ? r.items : [];
      sel.innerHTML = items.length
        ? items.map(c => '<option value="' + U.escHtml(c.id) + '">' + U.escHtml(c.name || c.username || c.id) + '</option>').join('')
        : '<option value="">（凭据库为空）</option>';
    } catch (e) { sel.innerHTML = '<option value="">（读取失败）</option>'; }
  };
  syncRows();
  ov.querySelector('[data-act=cancel]').onclick = close;
  ov.querySelector('[data-act=ok]').onclick = () => {
    const from = ov.querySelector('#lkFrom').value, to = ov.querySelector('#lkTo').value;
    if (from === to) { toast('起点与终点不能相同'); return; }
    const id = nextLinkTaskId('p');
    // 渲染层传 U.bestPath：选路语义（聚合组求和、最宽路径）与「路径分析」完全一致
    const r = LP.buildPathTask({ nodes: state.nodes, links: state.links }, from, to, {
      id: id, bestPath: U.bestPath,
      mode: ov.querySelector('#lkMode').value,
      protocol: ov.querySelector('#lkProto').value,
      port: parseInt(ov.querySelector('#lkPort').value, 10) || 80,
      intervalSec: parseInt(ov.querySelector('#lkInterval').value, 10) || 60,
      timeoutMs: parseInt(ov.querySelector('#lkTimeout').value, 10) || 3000,
      failThreshold: parseInt(ov.querySelector('#lkFail').value, 10) || 2,
      vendor: ov.querySelector('#lkVendor').value,
      baselineFirst: ov.querySelector('#lkBaseline').checked,
      fromExtra: (deviceId) => {
        const n = byId.get(deviceId);
        const row = normalizeMonitorHosts(state.monitorCfg[deviceId])[0];
        return {
          deviceId: deviceId, name: String((n && n.name) || ''),
          host: (row && row.host) || U.nodeMgmts(n)[0] || '',
          port: row ? row.port : '', protocol: row ? row.protocol : '',
          expectFp: trustedFpOf((row && row.host) || U.nodeMgmts(n)[0] || '', row && row.port)
        };
      }
    });
    if (!r.ok) { toast(r.error); return; }
    const t = stripLinkTask(r.task);
    t.credMode = ov.querySelector('#lkCred') && ov.querySelector('#lkCred').value === 'cred' ? 'cred' : 'monitor';
    if (t.mode === 'device' && t.credMode === 'cred') {
      const cid = String(ov.querySelector('#lkCredId').value || '');
      if (!cid) { toast('请先选择统一凭据库条目（或在「监控 ▾ 服务与凭据 ▸ 凭据库…」中新增）'); return; }
      t.credId = cid;
    }
    linkTasks().push(t);
    close();
    commitLinkTasks('已建立' + t.name + '（' + (t.mode === 'device' ? '设备侧' : '本机') + '探测）'
      + (r.skipped && r.skipped.length ? '；' + r.skipped.length + ' 段跳过' : ''));
  };
}
/** 编辑任务：间隔 / 阈值 / 探测方式 / 启停（不改段结构——段由拓扑决定，拓扑变了请重建） */
function openLinkTaskEdit(key) {
  const t = linkTaskOf(key);
  if (!t) { toast('任务不存在'); return; }
  const rootNode = $('#modalRoot');
  const ov = document.createElement('div');
  ov.className = 'overlay';
  ov.innerHTML = `
    <div class="modal ws-dialog" role="dialog" style="width:520px">
      <h3>链路监测设置</h3>
      <div class="m-sub">${U.escHtml(t.name)}<br/>共 ${t.segments.length} 段：${U.escHtml(t.segments.map(s => s.from.name + ' → ' + s.target).join('；'))}</div>
      <div class="frow"><label>任务名称</label><input id="leName" type="text" maxlength="120" value="${U.escHtml(t.name)}"/></div>
      <div class="frow"><div class="frow-inline">
        <div class="frow"><label>探测方式</label><select id="leMode">
          <option value="local"${t.mode !== 'device' ? ' selected' : ''}>本机逐跳探测</option>
          <option value="device"${t.mode === 'device' ? ' selected' : ''}>从段起点设备探测</option>
        </select></div>
        <div class="frow"><label>协议</label><select id="leProto">
          <option value="icmp"${t.protocol !== 'tcp' ? ' selected' : ''}>ICMP（ping）</option>
          <option value="tcp"${t.protocol === 'tcp' ? ' selected' : ''}>TCP 端口</option>
        </select></div>
        <div class="frow"><label>TCP 端口</label><input id="lePort" type="number" min="1" max="65535" value="${U.escHtml(t.port)}"/></div>
      </div></div>
      <div class="frow"><div class="frow-inline">
        <div class="frow"><label>探测间隔（秒）</label><input id="leInterval" type="number" min="10" max="3600" value="${U.escHtml(t.intervalSec)}"/></div>
        <div class="frow"><label>连续失败判中断</label><input id="leFail" type="number" min="1" max="5" value="${U.escHtml(t.failThreshold)}"/></div>
        <div class="frow"><label>连续成功判恢复</label><input id="leOk" type="number" min="1" max="5" value="${U.escHtml(t.okThreshold)}"/></div>
      </div></div>
      <div class="frow"><div class="frow-inline">
        <div class="frow"><label>厂家（设备侧 ping 语法）</label><select id="leVendor">
          <option value="generic"${t.vendor === 'generic' ? ' selected' : ''}>通用 / Linux</option>
          <option value="huawei"${t.vendor === 'huawei' ? ' selected' : ''}>华为 VRP</option>
          <option value="h3c"${t.vendor === 'h3c' ? ' selected' : ''}>H3C Comware</option>
          <option value="cisco"${t.vendor === 'cisco' ? ' selected' : ''}>思科 IOS</option>
          <option value="ruijie"${t.vendor === 'ruijie' ? ' selected' : ''}>锐捷</option>
          <option value="juniper"${t.vendor === 'juniper' ? ' selected' : ''}>Juniper Junos</option>
          <option value="fortinet"${t.vendor === 'fortinet' ? ' selected' : ''}>飞塔 FortiGate</option>
        </select></div>
        <div class="frow"><label>凭据来源</label><select id="leCred">
          <option value="monitor"${t.credMode !== 'cred' ? ' selected' : ''}>跟随设备监控配置</option>
          <option value="cred"${t.credMode === 'cred' ? ' selected' : ''}>统一凭据库</option>
        </select></div>
      </div></div>
      <div class="frow"><label class="ck-field"><input id="leBaseline" type="checkbox"${t.baselineFirst !== false ? ' checked' : ''}/><span>首轮探测只建立基线（不报警）</span></label></div>
      <div class="frow"><label class="ck-field"><input id="leEnabled" type="checkbox"${t.enabled !== false ? ' checked' : ''}/><span>启用该监测任务</span></label></div>
      <div class="m-actions">
        <button type="button" class="tb" data-act="del">删除</button>
        <button type="button" class="tb" data-act="cancel">取消</button>
        <button type="button" class="tb primary" data-act="save">保存</button>
      </div>
    </div>`;
  rootNode.appendChild(ov);
  ov.tabIndex = -1; ov.focus();
  const close = () => ov.remove();
  ov.addEventListener('pointerdown', (e) => { if (e.target === ov) close(); });
  ov.addEventListener('keydown', (e) => { if (e.key === 'Escape') { e.stopPropagation(); close(); } });
  ov.querySelector('[data-act=cancel]').onclick = close;
  ov.querySelector('[data-act=del]').onclick = () => { close(); removeLinkTask(key); };
  ov.querySelector('[data-act=save]').onclick = () => {
    t.name = ov.querySelector('#leName').value.trim().slice(0, 120) || t.name;
    t.mode = ov.querySelector('#leMode').value === 'device' ? 'device' : 'local';
    t.protocol = ov.querySelector('#leProto').value === 'tcp' ? 'tcp' : 'icmp';
    t.port = parseInt(ov.querySelector('#lePort').value, 10) || 80;
    t.intervalSec = Math.max(10, Math.min(3600, parseInt(ov.querySelector('#leInterval').value, 10) || 60));
    t.timeoutMs = t.timeoutMs || 3000;
    t.failThreshold = Math.max(1, Math.min(5, parseInt(ov.querySelector('#leFail').value, 10) || 2));
    t.okThreshold = Math.max(1, Math.min(5, parseInt(ov.querySelector('#leOk').value, 10) || 1));
    t.vendor = ov.querySelector('#leVendor').value;
    t.credMode = ov.querySelector('#leCred').value === 'cred' ? 'cred' : 'monitor';
    t.baselineFirst = ov.querySelector('#leBaseline').checked;
    t.enabled = ov.querySelector('#leEnabled').checked;
    close();
    commitLinkTasks('已保存链路监测设置');
  };
}
/** 段明细 HTML（面板与监控中心共用）：逐段给出目标地址与结论，断点高亮——「定位断在哪一段」的证据面 */
function linkSegsHtml(t, st) {
  const rows = (t.segments || []).map((s, i) => {
    const r = st && st.segments ? st.segments.find(x => x.index === i) : null;
    const cls = r ? (r.ok === true ? 'ok' : r.ok === false ? 'bad' : 'unk') : 'none';
    const txt = r ? (r.ok === true ? '通' : r.ok === false ? '不通' : '无法判定') : '未探测';
    const isBroken = !!(st && st.brokenAt === i);
    return '<div class="lm-seg' + (isBroken ? ' broken' : '') + '">'
      + '<span class="lm-seg-i">' + (i + 1) + '</span>'
      + '<span class="lm-seg-from">' + U.escHtml((s.from && s.from.name) || '') + '</span>'
      + '<span class="lm-seg-arrow">→</span>'
      + '<span class="lm-seg-t">' + U.escHtml(s.target) + (s.targetKind === 'mgmt' ? '（管理地址）' : '') + '</span>'
      + '<span class="lm-seg-v ' + cls + '">' + txt + (r && Number.isFinite(r.latencyMs) ? ' · ' + r.latencyMs + 'ms' : '') + '</span>'
      + (r && r.error ? '<span class="lm-seg-e">' + U.escHtml(r.error) + '</span>' : '')
      + '</div>';
  }).join('');
  return '<div class="lm-segs">' + (rows || '<div class="lm-empty">无探测段</div>') + '</div>';
}
/** 任务行的状态文案（面板与监控中心共用口径） */
function linkStateText(t, s) {
  if (t.enabled === false) return '未启用';
  if (!s || !s.baselined) return '等待首轮探测';
  if (s.state === 'down') {
    const seg = (s.brokenAt != null && s.segments && s.segments[s.brokenAt]) ? s.segments[s.brokenAt] : null;
    return '中断' + (seg ? '（第 ' + (s.brokenAt + 1) + ' 段 ' + U.escHtml((seg.fromName || '') + ' → ' + seg.target) + '）' : '');
  }
  return s.state === 'up' ? '连通' : '未知';
}

/** 链路连通性监测面板：任务列表 + 逐段明细 + 一键生成/启停/探测 */
function openLinkMonitor() {
  const renderer = TopoApp.core.renderer;
  const bridge = linkBridge();
  if (!bridge) return;
  if (!LP) { toast('链路监测逻辑未加载'); return; }
  const rootNode = $('#modalRoot');
  const ov = document.createElement('div');
  ov.className = 'overlay';
  ov.innerHTML = `
    <div class="modal ws-dialog lm-dialog" role="dialog" style="width:900px">
      <h3>链路连通性监测</h3>
      <div class="m-sub">把<b>链路本身</b>当作监测对象：连线级任务两端接口 IP 互探；端到端路径任务沿拓扑选路后<b>逐段探测</b>，断在哪一段是测出来的。<b>本机</b>探测零配置（要求本机能到达目标接口 IP）；<b>设备侧</b>从每段起点设备执行 ping（设备视角最准，需凭据）。解析不出结论时保持原状态不误报；「首轮只建基线」可避免本机天生不可达地址刷屏。</div>
      <div class="lm-stats" id="lmStats"></div>
      <div class="lm-actions">
        <button type="button" class="tb" data-act="addPath">＋ 端到端路径监测…</button>
        <button type="button" class="tb" data-act="addLinks" title="为当前图纸的每条连线建立「两端接口 IP 互探」任务">为全部连线生成</button>
        <button type="button" class="tb" data-act="probeAll">立即探测全部</button>
        <button type="button" class="tb" data-act="startAll">全部启动</button>
        <button type="button" class="tb" data-act="stopAll">全部停止</button>
        <span class="lm-hint" id="lmHint"></span>
      </div>
      <div class="lm-list" id="lmList"></div>
      <div class="m-actions">
        <button type="button" class="tb" data-act="close">关闭</button>
      </div>
    </div>`;
  rootNode.appendChild(ov);
  ov.tabIndex = -1; ov.focus();
  const close = () => { linkViewRefreshers.delete(render); ov.remove(); };
  ov.addEventListener('pointerdown', (e) => { if (e.target === ov) close(); });
  ov.addEventListener('keydown', (e) => { if (e.key === 'Escape') { e.stopPropagation(); close(); } });
  ov.querySelector('[data-act=close]').onclick = close;
  const listEl = ov.querySelector('#lmList');

  /** 段明细 / 状态文案统一走公用实现（与监控中心「链路」页签同口径） */
  const segsHtml = (t, st) => linkSegsHtml(t, st);
  const render = () => {
    const tasks = linkTasks();
    const st = { up: 0, down: 0, unknown: 0, off: 0 };
    for (const t of tasks) {
      if (!t.enabled) { st.off++; continue; }
      const s = linkStatusOf(t.id);
      if (!s || !s.baselined) { st.unknown++; continue; }
      if (s.state === 'down') st.down++;
      else if (s.state === 'up') st.up++;
      else st.unknown++;
    }
    ov.querySelector('#lmStats').innerHTML =
      '<span class="lm-st">任务 <b>' + tasks.length + '</b></span>'
      + '<span class="lm-st ok">连通 <b>' + st.up + '</b></span>'
      + '<span class="lm-st bad">中断 <b>' + st.down + '</b></span>'
      + '<span class="lm-st unk">未知/未探测 <b>' + st.unknown + '</b></span>'
      + '<span class="lm-st off">未启用 <b>' + st.off + '</b></span>';
    ov.querySelector('#lmHint').textContent = linkOverlayOn() ? '画布连线已按监测结论着色' : '（画布着色已关闭：监控 ▾ 监控视图 ▸ 链路状态叠加）';
    if (!tasks.length) {
      listEl.innerHTML = '<div class="lm-empty">暂无链路监测任务：点「为全部连线生成」批量建立，或用「＋ 端到端路径监测」指定起止设备。</div>';
      return;
    }
    listEl.innerHTML = tasks.map(t => {
      const s = linkStatusOf(t.id);
      const state = !t.enabled ? 'off' : (s && s.baselined ? s.state : 'unknown');
      const stateTxt = linkStateText(t, s);
      const latency = (s && Number.isFinite(s.latencyMs)) ? s.latencyMs + 'ms' : '—';
      const lastAt = (s && s.lastProbeAt) ? U.fmtDateTime(new Date(s.lastProbeAt)).slice(11) : '—';
      const probeTxt = !s ? ''
        : (s.probeState === s.state ? '' : '（本轮探测：' + (LINK_STATE_CN[s.probeState] || s.probeState || '—') + '）');
      const err = (s && s.lastError) ? '<span class="lm-err" title="' + U.escHtml(s.lastError) + '">!</span>' : '';
      return '<div class="lm-row" data-key="' + U.escHtml(t.id) + '">'
        + '<span class="lm-dot ' + U.escHtml(state) + '" title="' + U.escHtml(LINK_STATE_CN[state] || state) + '"></span>'
        + '<span class="lm-name" title="' + U.escHtml(t.name) + '">' + U.escHtml(t.name)
          + '<span class="lm-kind">' + (t.kind === 'path' ? '端到端 ' + t.segments.length + ' 跳' : '连线') + '</span>'
          + '<span class="lm-kind">' + (LINK_MODE_CN[t.mode] || t.mode) + '·' + (t.protocol === 'tcp' ? 'TCP ' + t.port : 'ICMP') + '·' + t.intervalSec + 's</span></span>'
        + '<span class="lm-state ' + U.escHtml(state) + '">' + stateTxt + probeTxt + err + '</span>'
        + '<span class="lm-lat">' + latency + '</span>'
        + '<span class="lm-time">' + U.escHtml(lastAt) + '</span>'
        + '<span class="lm-ops">'
          + '<button type="button" class="tb icon" data-op="probe" title="立即探测一轮">⟳</button>'
          + '<button type="button" class="tb icon" data-op="toggle" title="' + (t.enabled ? '停用' : '启用') + '">' + (t.enabled ? '⏸' : '▶') + '</button>'
          + '<button type="button" class="tb icon" data-op="edit" title="设置">⚙</button>'
          + '<button type="button" class="tb icon" data-op="del" title="删除">✕</button>'
        + '</span>'
        + '</div>'
        + '<div class="lm-detail" hidden>' + segsHtml(t, s) + '</div>';
    }).join('');
    listEl.querySelectorAll('.lm-row').forEach(row => {
      const key = row.dataset.key;
      const t = linkTaskOf(key);
      row.querySelector('.lm-name').onclick = () => {
        const detail = row.nextElementSibling;
        if (!detail) return;
        detail.hidden = !detail.hidden;
        if (!detail.hidden) { try { renderer.highlightPath(t.nodeIds || [], t.linkIds || []); } catch (e) { /* 无路径高亮能力时忽略 */ } }
      };
      row.querySelector('[data-op=probe]').onclick = async (e) => {
        e.stopPropagation();
        const r = await bridge.probeNow(key);
        if (!r || !r.ok) toast('探测失败：' + ((r && r.error) || '未知错误'));
        await syncLinkStatus();
      };
      row.querySelector('[data-op=toggle]').onclick = (e) => {
        e.stopPropagation();
        t.enabled = !t.enabled;
        commitLinkTasks(t.enabled ? '已启用该链路监测' : '已停用该链路监测');
        render();
      };
      row.querySelector('[data-op=edit]').onclick = (e) => { e.stopPropagation(); openLinkTaskEdit(key); };
      row.querySelector('[data-op=del]').onclick = (e) => {
        e.stopPropagation();
        confirmBox('删除链路监测任务「' + t.name + '」？').then((yes) => { if (yes) removeLinkTask(key); });
      };
    });
  };
  ov.querySelector('[data-act=addPath]').onclick = () => { openLinkPathDialog(); };
  ov.querySelector('[data-act=addLinks]').onclick = () => { addLinkTasksForAllLinks(); render(); };
  ov.querySelector('[data-act=probeAll]').onclick = async () => { await bridge.probeAll(); await syncLinkStatus(); };
  ov.querySelector('[data-act=startAll]').onclick = () => {
    for (const t of linkTasks()) t.enabled = true;
    commitLinkTasks('已启动全部链路监测');
    render();
  };
  ov.querySelector('[data-act=stopAll]').onclick = () => {
    for (const t of linkTasks()) t.enabled = false;
    commitLinkTasks('已停止全部链路监测');
    render();
  };
  linkViewRefreshers.add(render);
  render();
  syncLinkStatus();
  reconcileLinkMon();
}

/** 让启用了监控的设备与主进程运行状态对齐：期望集合 = deviceId@host，停止多余任务、启动缺失任务 */

TopoApp.features.alerting = { alertRankOf, alertTopologySnapshot, pushAlertTopology, scheduleAlertTopology, deviceIdFromMonitorKey, aggregateMonitorState, aggregateMonitorText, alertLevelList, alertLevelName, alertLevelRank, alertLevelOf, alertAudioCtx, playAlertTone, playAlertSound, pumpAlertSound, previewAlertSound, alertToneText, openAlertSoundConfig, openWebhookConfig, linkBridge, linkTasks, linkTaskOf, linkStatusOf, stripLinkTask, saveLinkTasks, loadLinkTasks, linkPayloadOf, linkTaskSignature, nextLinkTaskId, linkOverlayOn, worstLinkState, syncLinkMonOverlay, linkBadgeHtml, syncLinkStatus, reconcileLinkMon, commitLinkTasks, removeLinkTask, addLinkTasksForAllLinks, openLinkPathDialog, openLinkTaskEdit, linkSegsHtml, linkStateText, openLinkMonitor,
  // 跨模块共享的常量/集合（app-monitor-core.js、app-wire.js 会解构使用，勿在本地重复声明）
  LINK_OVERLAY_KEY, LINK_MODE_CN, linkViewRefreshers };
Object.assign(TopoApp.fns, TopoApp.features.alerting);
})();
