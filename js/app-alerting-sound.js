// @ts-check
/* ============================================================
 * NetTopo app-alerting-sound.js —— 告警等级表、音型合成与提示音设置
 * 阶段 2 从 app.js 抽出；依赖 app-core.js 的共享状态与晚绑定桥。
 * ============================================================ */
(function () {
'use strict';
const { U, $, state } = TopoApp.core;
// 仍留在 app.js 的公共函数：晚绑定，调用时再解析（见 app-core.js 的 late 代理）
const { monitorKey, normalizeMonitorHosts, monitorBridge, confirmBox, trustedFpOf, toast } = TopoApp.late;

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
    let rs = null, rl = null;
    try {
      if (bridge.setSound) rs = await bridge.setSound(sound);
      if (bridge.setAlertLevels) rl = await bridge.setAlertLevels(levels2);
    } catch (e) { toast('保存失败：' + String((e && e.message) || e)); return; }
    // 主进程写盘失败会返回 {ok:false}：等级/音量未落盘时不能提示“已保存”
    const bad = [rs, rl].find(x => x && x.ok === false);
    if (bad) { toast('保存失败：' + (bad.error || '未知错误')); return; }
    close();
    toast(sound.enabled
      ? '已保存：' + alertLevelName(sound.minLevel) + '及以上告警发声，音量 ' + Math.round(sound.volume * 100) + '%'
      : '已保存：告警提示音已关闭（事件与系统通知照常，通知本身也静音）');
  };
}

/** 「告警外发（Webhook）…」：把告警转发到企业微信/钉钉/飞书群机器人或自建接收端——人离开电脑也能收到。
 *  与系统通知同源同等级（挂在 notifyUser 出口），受「最低外发等级」与冷却约束；secret 密文落盘、
 *  界面只见「已设置」；发送失败尽力而为（事件时间线仍有全量记录）。 */

TopoApp.features.alertSound = { alertLevelList, alertLevelName, alertLevelRank, alertLevelOf, alertAudioCtx, playAlertTone, playAlertSound, pumpAlertSound, previewAlertSound, alertToneText, openAlertSoundConfig };
Object.assign(TopoApp.fns, TopoApp.features.alertSound);
})();
