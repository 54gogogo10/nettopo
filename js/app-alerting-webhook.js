// @ts-check
/* ============================================================
 * NetTopo app-alerting-webhook.js —— 告警外发 Webhook 设置
 * 阶段 2 从 app.js 抽出；依赖 app-core.js 的共享状态与晚绑定桥。
 * ============================================================ */
(function () {
'use strict';
const { U, $, state } = TopoApp.core;
// 仍留在 app.js 的公共函数：晚绑定，调用时再解析（见 app-core.js 的 late 代理）
const { monitorKey, normalizeMonitorHosts, monitorBridge, confirmBox, trustedFpOf, toast } = TopoApp.late;

const { alertLevelList, alertLevelName, alertLevelOf } = TopoApp.features.alertSound;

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
    let saved = null;
    try { saved = await bridge.setWebhook(webhook); } catch (e) { toast('保存失败：' + String((e && e.message) || e)); return; }
    // 主进程在 safeStorage 不可用 / settings.json 写盘失败时返回 {ok:false}：不能提示“已保存”
    if (!saved || saved.ok === false) { toast('保存失败：' + ((saved && saved.error) || '未知错误')); return; }
    close();
    toast(webhook.enabled ? '已保存：' + alertLevelName(webhook.minLevel) + '及以上告警将外发到 Webhook' : '已保存：告警外发已关闭');
  };
}


TopoApp.features.alertWebhook = { openWebhookConfig };
Object.assign(TopoApp.fns, TopoApp.features.alertWebhook);
})();
