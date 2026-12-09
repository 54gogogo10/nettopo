// @ts-check
/* ============================================================
 * NetTopo shell-connect.js —— Web Shell 新建连接对话框（SSH/Telnet/串口）
 * 阶段 4 从 shell-ui.js 拆出：以工厂形式注入标签页、状态与凭据处理能力。
 * ============================================================ */
'use strict';
(function (global) {
'use strict';
/** @param {any} ctx 外层依赖（$、sessions、addTab、applyEnd、closeTab、toast、healFpFailure、upsertBookmark、escAttr） */
global.TopoShellConnect = (ctx) => {
  const { $, sessions, addTab, applyEnd, closeTab, toast, healFpFailure, upsertBookmark, escAttr } = ctx;
  const { sanitizeBookmark } = TopoShellPure;

  let saved = null;
  try { saved = JSON.parse(localStorage.getItem('topoShellCfg') || 'null'); } catch (e) { saved = null; }
  saved = saved || {};
  function openConnectDialog(prefill) {
    prefill = (prefill && typeof prefill === 'object') ? sanitizeBookmark(prefill) : null;
    const root = $('#modalRoot');
    const ov = document.createElement('div');
    ov.className = 'overlay';
    ov.innerHTML = `
      <div class="modal sh-dialog" role="dialog" aria-modal="true">
        <h3>新建 Web Shell 连接</h3>
        <div class="m-sub">通过 SSH 或 Telnet 连接设备的管理口地址。</div>
        <div class="frow">
          <label>连接协议</label>
          <select id="wsProto">
            <option value="ssh"${(saved.protocol || 'ssh') === 'ssh' ? ' selected' : ''}>SSH（默认端口 22）</option>
            <option value="telnet"${saved.protocol === 'telnet' ? ' selected' : ''}>Telnet（默认端口 23）</option>
            <option value="serial"${saved.protocol === 'serial' ? ' selected' : ''}>串口 Console（USB-Console 调试线）</option>
          </select>
        </div>
        <div class="frow">
          <label>主机 / 管理口</label>
          <input id="wsHost" type="text" placeholder="例如 10.255.0.1" autocomplete="off"/>
        </div>
        <div class="frow">
          <label>输出编码</label>
          <select id="wsEnc">
            <option value="utf8"${(saved.encoding || 'utf8') === 'utf8' ? ' selected' : ''}>UTF-8（默认）</option>
            <option value="gbk"${saved.encoding === 'gbk' ? ' selected' : ''}>GBK（老设备 / 中文环境）</option>
          </select>
        </div>
        <div class="frow"><div class="frow-inline">
          <div class="frow"><label>端口</label><input id="wsPort" type="number" min="1" max="65535"/></div>
          <div class="frow"><label>用户名</label><input id="wsUser" type="text" placeholder="admin" value="${escAttr(saved.username || 'admin')}" autocomplete="off"/></div>
        </div></div>
        <div class="frow">
          <label>密码</label>
          <input id="wsPass" type="password" placeholder="SSH 密码；Telnet 通常可留空" autocomplete="new-password"/>
        </div>
        <div class="frow"><label style="display:flex;align-items:center;gap:6px"><input id="wsJumpOn" type="checkbox"/> 经跳板机连接（仅 SSH 目标生效）</label></div>
        <div class="frow" id="wsJumpWrap" style="display:none"><div class="frow-inline">
          <div class="frow"><label>跳板地址</label><input id="wsJumpHost" type="text" placeholder="堡垒机/跳板 IP" autocomplete="off"/></div>
          <div class="frow"><label>跳板端口</label><input id="wsJumpPort" type="number" min="1" max="65535" placeholder="22"/></div>
          <div class="frow"><label>跳板用户名</label><input id="wsJumpUser" type="text" placeholder="admin" autocomplete="off"/></div>
          <div class="frow"><label>跳板密码</label><input id="wsJumpPass" type="password" autocomplete="new-password"/></div>
        </div></div>
        <div class="frow"><div class="frow-inline">
          <label style="display:flex;align-items:center;gap:6px"><input id="wsSaveBm" type="checkbox"/> 保存为书签</label>
          <label style="display:flex;align-items:center;gap:6px" title="密码经系统级加密（DPAPI）保存在本机，仅本机当前用户可解密"><input id="wsRememberPwd" type="checkbox"/> 记住密码</label>
        </div></div>
        <div class="m-actions">
          <button type="button" class="tb" data-act="cancel">取消</button>
          <button type="button" class="tb primary" data-act="connect">连接</button>
        </div>
      </div>`;
    root.appendChild(ov);
    ov.tabIndex = -1; ov.focus();
    const close = () => ov.remove();
    ov.addEventListener('pointerdown', (e) => { if (e.target === ov) close(); });
    ov.querySelector('[data-act=cancel]').onclick = close;
    ov.addEventListener('keydown', (e) => { if (e.key === 'Escape') { e.stopPropagation(); close(); } });
    // 书签预填（「编辑书签」入口）：填充连接参数并尝试解密已存密码
    if (prefill) {
      ov.querySelector('#wsProto').value = prefill.protocol;
      ov.querySelector('#wsHost').value = prefill.host;
      ov.querySelector('#wsPort').value = prefill.port;
      ov.querySelector('#wsUser').value = prefill.username;
      ov.querySelector('#wsEnc').value = prefill.encoding;
      if (prefill.jump && prefill.jump.host) {
        ov.querySelector('#wsJumpOn').checked = true;
        ov.querySelector('#wsJumpWrap').style.display = '';
        ov.querySelector('#wsJumpHost').value = prefill.jump.host;
        ov.querySelector('#wsJumpPort').value = prefill.jump.port;
        ov.querySelector('#wsJumpUser').value = prefill.jump.username;
      }
      if (prefill.passwordEnc && window.topoSecure && window.topoSecure.decryptSecret) {
        window.topoSecure.decryptSecret(prefill.passwordEnc).then((r) => {
          if (r && r.ok && r.text && document.body.contains(ov)) ov.querySelector('#wsPass').value = r.text;
        }).catch(() => { /* ignore */ });
      }
    }
    const protoEl = ov.querySelector('#wsProto');
    const portEl = ov.querySelector('#wsPort');
    const jumpOnEl = ov.querySelector('#wsJumpOn');
    const autoPort = () => protoEl.value === 'telnet' ? '23' : protoEl.value === 'serial' ? '9600' : '22';
    const syncSerialUi = () => {
      const isSerial = protoEl.value === 'serial';
      const hostRow = ov.querySelector('#wsHost');
      if (hostRow) hostRow.placeholder = isSerial ? '本机串口（点「连接」后弹出选择）' : '例如 10.255.0.1';
      const portIn = ov.querySelector('#wsPort');
      if (portIn) { portIn.min = isSerial ? '1200' : '1'; portIn.max = isSerial ? '12000000' : '65535'; portIn.title = isSerial ? '波特率（Console 常用 9600，新设备多为 9600/115200）' : ''; }
      if (jumpOnEl) jumpOnEl.disabled = isSerial;
    };
    protoEl.addEventListener('change', () => {
      syncSerialUi();
      const cur = portEl.value.trim();
      const otherDefault = autoPort() === '23' ? '22' : '23';
      if (!cur || cur === otherDefault) portEl.value = autoPort();
    });
    syncSerialUi();
    if (!portEl.value.trim()) portEl.value = autoPort();
    jumpOnEl.addEventListener('change', () => { ov.querySelector('#wsJumpWrap').style.display = jumpOnEl.checked ? '' : 'none'; });
    const doConnect = async () => {
      const cfg = {
        protocol: protoEl.value,
        host: ov.querySelector('#wsHost').value.trim(),
        port: ov.querySelector('#wsPort').value.trim(),
        username: ov.querySelector('#wsUser').value.trim(),
        password: ov.querySelector('#wsPass').value,
        encoding: ov.querySelector('#wsEnc').value === 'gbk' ? 'gbk' : 'utf8',
        title: ov.querySelector('#wsHost').value.trim() || '连接'
      };
      if (cfg.protocol === 'ssh' && jumpOnEl.checked && ov.querySelector('#wsJumpHost').value.trim()) {
        cfg.jump = {
          host: ov.querySelector('#wsJumpHost').value.trim(),
          port: ov.querySelector('#wsJumpPort').value.trim(),
          username: ov.querySelector('#wsJumpUser').value.trim(),
          password: ov.querySelector('#wsJumpPass').value,
          expectFp: undefined           // 同样不传本机记住的指纹（裁决交主进程信任门）
        };
      }
      if (cfg.protocol === 'serial') {
        // Console 串口：渲染层 Web Serial 本地会话（不经主进程 Shell 管道），主机/账号字段不适用
        close();
        connectSerial(cfg);
        return;
      }
      if (!cfg.host) { toast('请填写主机地址（管理口 IP）'); return; }
      // 标签恢复登记用：密码加密为 DPAPI 密文随建连参数透传（明文不落盘）
      try {
        if (cfg.password && window.topoSecure && window.topoSecure.encryptSecret) {
          const r = await window.topoSecure.encryptSecret(cfg.password);
          if (r && r.ok && r.cipher) cfg.pwdEnc = r.cipher;
        }
        if (cfg.jump && cfg.jump.password && window.topoSecure && window.topoSecure.encryptSecret) {
          const rj = await window.topoSecure.encryptSecret(cfg.jump.password);
          if (rj && rj.ok && rj.cipher) cfg.jumpPwdEnc = rj.cipher;
        }
      } catch (e) { /* 加密失败仅影响恢复列表 */ }
      // 加密/书签保存等 await 之后弹窗可能已被 Esc/点背景关闭：用户已取消，中止发起连接
      if (!document.body.contains(ov)) return;
      try { localStorage.setItem('topoShellCfg', JSON.stringify({ protocol: cfg.protocol, port: cfg.port, username: cfg.username, encoding: cfg.encoding })); } catch (e) {}
      // 保存为书签（同键覆盖；勾选「记住密码」时密码经 DPAPI 加密后保存）
      if (ov.querySelector('#wsSaveBm').checked) {
        const bm = { protocol: cfg.protocol, host: cfg.host, port: cfg.port, username: cfg.username, encoding: cfg.encoding, name: prefill ? prefill.name : '' };
        if (cfg.jump) bm.jump = { host: cfg.jump.host, port: cfg.jump.port, username: cfg.jump.username };
        if (ov.querySelector('#wsRememberPwd').checked && cfg.password && window.topoSecure && window.topoSecure.encryptSecret) {
          try {
            const r = await window.topoSecure.encryptSecret(cfg.password);
            if (r && r.ok && r.cipher) bm.passwordEnc = r.cipher;
            else toast('系统加密不可用，书签不保存密码');
            if (cfg.jump && cfg.jump.password && bm.jump) {
              const rj = await window.topoSecure.encryptSecret(cfg.jump.password);
              if (rj && rj.ok && rj.cipher) bm.jump.passwordEnc = rj.cipher;
            }
          } catch (e) { /* ignore */ }
        }
        upsertBookmark(bm);
      }
      const btn = ov.querySelector('[data-act=connect]');
      btn.disabled = true; btn.textContent = '连接中…';
      let res;
      try { res = await window.topoShell.connect(cfg); } catch (err) { res = { ok: false, error: String(err && err.message || err) }; }
      if (!res || !res.ok) {
        btn.disabled = false; btn.textContent = '连接';
        if (!healFpFailure(res, cfg.host, cfg.port)) toast((res && res.error) || '无法发起连接');
        return;
      }
      close();
    };
    ov.querySelector('[data-act=connect]').onclick = doConnect;
    for (const sel of ['#wsHost', '#wsPort', '#wsUser', '#wsPass']) {
      ov.querySelector(sel).addEventListener('keydown', (e) => { if (e.key === 'Enter') { e.preventDefault(); doConnect(); } });
    }
    setTimeout(() => { if (document.body.contains(ov)) ov.querySelector('#wsHost').focus(); }, 250);
  }

  /* Console 串口（Web Serial，渲染层本地会话）：不走主进程 Shell 管道——
   * requestPort 选口 → open（波特率取「端口」输入框）→ readable 泵进 xterm、onData 写回 writer。
   * 拒绝环境/未选口只提示不建标签；标签关闭（closeTab 的 serialClose 钩子）即释放串口。 */
  async function connectSerial(cfg) {
    if (!navigator.serial || !navigator.serial.requestPort) { toast('此环境不支持 Web Serial：请使用桌面版（Electron）的 Web Shell'); return; }
    let port;
    try {
      port = await navigator.serial.requestPort();
    } catch (e) { toast('未选择串口（已取消）'); return; }
    const baud = Math.max(1200, Math.min(12000000, parseInt(cfg.port, 10) || 9600));
    try {
      await port.open({ baudRate: baud, dataBits: 8, stopBits: 1, parity: 'none', flowControl: 'none' });
    } catch (e) {
      toast('串口打开失败：' + String((e && e.message) || e) + '（可能被其他程序占用）');
      return;
    }
    const sid = 'serial-' + Date.now();
    addTab({ sid: sid, title: 'CONSOLE @' + baud, protocol: 'serial', host: '串口', port: String(baud), encoding: cfg.encoding });
    const rec = sessions.get(sid);
    if (!rec) return;
    rec.meta.protocol = 'serial';
    rec.meta.port = String(baud);
    const dec = new TextDecoder(cfg.encoding === 'gbk' ? 'gbk' : 'utf-8');
    const enc = new TextEncoder();
    rec.serialWrite = async (d) => {
      try {
        const w = port.writable.getWriter();
        await w.write(enc.encode(d));
        w.releaseLock();
      } catch (e) { /* 写失败按断开处理（读循环会收尾） */ }
    };
    rec.serialClose = () => { try { port.close(); } catch (e) { /* ignore */ } };
    (async () => {
      try {
        while (port.readable) {
          const reader = port.readable.getReader();
          try {
            for (;;) {
              const { value, done } = await reader.read();
              if (value && value.length) rec.term.write(dec.decode(value, { stream: true }));
              if (done) break;
            }
          } finally { reader.releaseLock(); }
          break;
        }
      } catch (e) { /* 拔线/关闭 */ }
      if (!rec.ended) {
        rec.ended = true;
        applyEnd(rec, '串口已断开');
      }
    })();
    toast('串口已连接（' + baud + ' 波特）');
  }

  return { open: openConnectDialog };
};
})(typeof globalThis !== 'undefined' ? globalThis : this);
