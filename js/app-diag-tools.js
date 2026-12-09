// @ts-check
/* ============================================================
 * NetTopo app-diag-tools.js —— 本机诊断工具箱（Ping / 路由跟踪 / 端口 / DNS / 网段 / SNMP）
 * 阶段 2 从 app.js 抽出；依赖 app-core.js 的共享状态与晚绑定桥。
 * ============================================================ */
(function () {
'use strict';
const { U, $, state } = TopoApp.core;
// 仍留在 app.js 的公共函数：晚绑定，调用时再解析（见 app-core.js 的 late 代理）
const { toast, openSnmpV3SecretDialog } = TopoApp.late;

/* ================= 本机诊断工具箱（Ping / 路由跟踪 / TCP 端口 / DNS） ================= */
/** 从本机对目标发起诊断；外部命令与网络探测全部在主进程完成（js/diag.js） */
function openDiagTools(prefillHost) {
  if (!window.topoDiag || !window.topoDiag.ping) { toast('诊断工具箱需要桌面版（Electron）环境'); return; }
  const selNode = state.sel && state.sel.kind === 'node' ? state.nodes.find(x => x.id === state.sel.id) : null;
  const defHost = String(prefillHost || (selNode && (selNode.mgmt || U.nodeMgmts(selNode)[0])) || '').trim();
  const root = $('#modalRoot');
  const ov = document.createElement('div');
  ov.className = 'overlay';
  ov.innerHTML = `
    <div class="modal" role="dialog" style="width:700px">
      <h3>网络诊断工具箱</h3>
      <div class="m-sub">从本机对目标发起诊断：Ping 测速 / 路由跟踪 / TCP 端口批量探测 / DNS 解析 / 网段存活扫描 / SNMP Walk。诊断经本机网络发出（与设备监控的探测相互独立）。</div>
      <div class="frow"><div class="frow-inline">
        <div class="frow" style="flex:2"><label>目标主机</label><input id="dgHost" type="text" placeholder="IP 或主机名" value="${U.escHtml(defHost)}" autocomplete="off" spellcheck="false"/></div>
        <div class="frow"><label>工具</label>
          <select id="dgTool">
            <option value="ping">Ping</option>
            <option value="trace">路由跟踪</option>
            <option value="tcp">端口扫描</option>
            <option value="dns">DNS 查询</option>
            <option value="subnet">网段扫描</option>
            <option value="snmp">SNMP Walk</option>
          </select>
        </div>
        <div class="frow" id="dgCountRow"><label>次数</label><input id="dgCount" type="number" min="1" max="10" value="4" style="width:64px"/></div>
        <div class="frow" id="dgPortsRow" style="display:none"><label>端口</label><input id="dgPorts" type="text" value="22,80,443,3389,8080" style="width:230px" title="逗号分隔，支持区间 8000-8002，最多 256 个" spellcheck="false"/></div>
        <div class="frow" id="dgTargetsRow" style="display:none"><label>网段</label><input id="dgTargets" type="text" value="192.168.1.0/24" style="width:190px" title="支持 CIDR（192.168.1.0/24）、区间（192.168.1.10-20）、单 IP，逗号分隔混合；总量封顶 4096" spellcheck="false"/></div>
        <label id="dgPtrRow" style="display:none;align-items:center;gap:4px;margin-bottom:4px"><input id="dgPtr" type="checkbox"/>PTR 反查</label>
        <div class="frow" id="dgCommRow" style="display:none;gap:6px;align-items:flex-end;flex-wrap:wrap"><label>SNMP</label>
          <select id="dgSnmpSec" style="width:76px"><option value="v2c">v2c</option><option value="v3">v3</option></select>
          <input id="dgComm" type="text" value="public" style="width:90px" spellcheck="false" title="v2c 团体名"/>
          <input id="dgSnmpPort" type="number" min="1" max="65535" value="161" style="width:72px" spellcheck="false" title="SNMP UDP 端口（默认 161；设备端口映射/非标端口填此）"/>
          <input id="dgV3User" type="text" placeholder="v3 用户名" style="width:110px;display:none" spellcheck="false" autocomplete="off"/>
          <button type="button" class="tb" id="dgV3Btn" style="display:none;padding:3px 10px;font-size:11.5px">v3 口令…</button>
        </div>
        <div class="frow" id="dgOidRow" style="display:none"><label>OID 前缀</label><input id="dgOid" type="text" value="1.3.6.1.2.1.1" style="width:150px" spellcheck="false"/></div>
        <div class="frow" id="dgOidPresetRow" style="display:none"><label>常用</label>
          <select id="dgOidPreset">
            <option value="1.3.6.1.2.1.1">系统信息（system）</option>
            <option value="1.3.6.1.2.1.2.2.1.2">接口名（ifDescr）</option>
            <option value="1.3.6.1.2.1.4.22.1.2">ARP 表（ipNetToMedia）</option>
            <option value="1.3.6.1.2.1.2.2.1.8">接口状态（ifOperStatus）</option>
          </select>
        </div>
      </div></div>
      <div class="frow" style="display:flex;gap:8px;align-items:center">
        <button type="button" class="tb primary" id="dgRun">执行</button>
        <span id="dgHint" class="m-sub" style="margin:0"></span>
      </div>
      <pre id="dgOut" style="max-height:40vh;overflow:auto;background:var(--panel2);border:1px solid var(--border);border-radius:8px;padding:10px;font:11.5px/1.7 Consolas,monospace;white-space:pre-wrap;word-break:break-all;margin:8px 0 0"></pre>
      <div class="m-actions">
        <button type="button" class="tb" data-act="clear">清空</button>
        <button type="button" class="tb" data-act="close">关闭</button>
      </div>
    </div>`;
  root.appendChild(ov);
  ov.tabIndex = -1; ov.focus();
  const close = () => ov.remove();
  ov.addEventListener('pointerdown', (e) => { if (e.target === ov) close(); });
  ov.addEventListener('keydown', (e) => { if (e.key === 'Escape') { e.stopPropagation(); close(); } });
  ov.querySelector('[data-act=close]').onclick = close;
  ov.querySelector('[data-act=clear]').onclick = () => { ov.querySelector('#dgOut').textContent = ''; };
  const toolEl = ov.querySelector('#dgTool');
  toolEl.addEventListener('change', () => {
    const v = toolEl.value;
    ov.querySelector('#dgCountRow').style.display = v === 'ping' ? '' : 'none';
    ov.querySelector('#dgPortsRow').style.display = v === 'tcp' ? '' : 'none';
    ov.querySelector('#dgTargetsRow').style.display = v === 'subnet' ? '' : 'none';
    ov.querySelector('#dgPtrRow').style.display = v === 'subnet' ? 'flex' : 'none';
    ov.querySelector('#dgCommRow').style.display = v === 'snmp' ? '' : 'none';
    ov.querySelector('#dgOidRow').style.display = v === 'snmp' ? '' : 'none';
    ov.querySelector('#dgOidPresetRow').style.display = v === 'snmp' ? '' : 'none';
  });
  ov.querySelector('#dgOidPreset').addEventListener('change', (e) => {
    ov.querySelector('#dgOid').value = e.target.value;
  });
  // SNMP 安全模式：v2c 团体名 / v3 用户名 + 口令对话框（口令仅本次会话内存，不落 localStorage）
  const dgV3 = { authProto: 'sha', authPass: '', privProto: 'aes', privPass: '' };
  const dgSecEl = ov.querySelector('#dgSnmpSec');
  const dgApplySec = () => {
    const isV3 = dgSecEl.value === 'v3';
    ov.querySelector('#dgComm').style.display = isV3 ? 'none' : '';
    ov.querySelector('#dgV3User').style.display = isV3 ? '' : 'none';
    ov.querySelector('#dgV3Btn').style.display = isV3 ? '' : 'none';
  };
  dgSecEl.addEventListener('change', dgApplySec);
  dgApplySec();
  ov.querySelector('#dgV3Btn').onclick = () => {
    openSnmpV3SecretDialog(dgV3, (v) => { Object.assign(dgV3, v); ov.querySelector('#dgV3Btn').textContent = v.authPass ? 'v3 口令已设' : 'v3 口令…'; });
  };
  const out = ov.querySelector('#dgOut');
  const hint = ov.querySelector('#dgHint');
  const runBtn = ov.querySelector('#dgRun');
  const append = (s) => {
    out.textContent += (out.textContent ? '\n' : '') + String(s == null ? '' : s);
    out.scrollTop = out.scrollHeight;
  };
  let busy = false;
  const run = async () => {
    if (busy) return;
    const host = ov.querySelector('#dgHost').value.trim();
    const tool = toolEl.value;
    if (!host && tool !== 'subnet') { toast('请填写目标主机（IP 或主机名）'); return; }
    const toolName = { ping: 'Ping', trace: '路由跟踪', tcp: '端口扫描', dns: 'DNS 查询', subnet: '网段扫描', snmp: 'SNMP Walk' }[tool] || tool;
    busy = true; runBtn.disabled = true; hint.textContent = '执行中…';
    append('');
    append('$ ' + toolName + ' ' + (tool === 'subnet' ? ov.querySelector('#dgTargets').value.trim() : host) + '（' + U.fmtDateTime(new Date()).slice(11) + '）');
    try {
      if (tool === 'ping') {
        const r = await window.topoDiag.ping({ host, count: parseInt(ov.querySelector('#dgCount').value, 10) || 4 });
        append((r.output || '（无输出）') + (r.error ? '：' + r.error : ''));
        if (r.stats) {
          const s = r.stats;
          append('—— 统计：发送 ' + s.sent + '，接收 ' + s.received + '，丢包 ' + s.lostPct + '%' + (s.avg != null ? '，平均 ' + s.avg + 'ms' : ''));
        } else if (!r.ok) append('—— 失败：' + (r.error || '未知'));
      } else if (tool === 'trace') {
        append('路由跟踪进行中（最长约 1 分钟）…');
        const r = await window.topoDiag.trace({ host });
        append(r.output || '（无输出）');
        if (!r.ok) append('—— 失败：' + (r.error || '未知'));
      } else if (tool === 'tcp') {
        const r = await window.topoDiag.tcp({ host, ports: ov.querySelector('#dgPorts').value });
        if (!r.ok) append('—— 失败：' + (r.error || '未知'));
        else {
          for (const x of r.results) append('  ' + x.port + (x.open ? '  开放（' + x.ms + 'ms）' : '  关闭'));
          const open = r.results.filter(x => x.open);
          append('—— 共 ' + r.results.length + ' 个端口，开放 ' + open.length + ' 个' + (open.length ? '：' + open.map(x => x.port).join(', ') : ''));
        }
      } else if (tool === 'dns') {
        const r = await window.topoDiag.dns({ host });
        if (r.error) append('—— ' + r.error);
        append(r.addresses.length ? 'A 记录：' + r.addresses.join('，') : (r.error ? '' : '（无 A 记录）'));
        if (r.cname) append('CNAME：' + r.cname);
        if (r.reverse.length) append('PTR 反查：' + r.reverse.join('，'));
      } else if (tool === 'subnet') {
        const r = await window.topoDiag.subnetScan({
          targets: ov.querySelector('#dgTargets').value,
          resolvePtr: ov.querySelector('#dgPtr').checked
        });
        if (!r.ok) append('—— 失败：' + (r.error || '未知'));
        else {
          for (const a of r.alive) append('  ' + a.ip.padEnd(16) + (a.ms != null ? String(a.ms).padStart(5) + 'ms  ' : '          ') + (a.mac ? a.mac + '  ' : '') + (a.ptr || ''));
          append('—— 存活 ' + r.alive.length + '，无响应 ' + r.dead + '（ICMP 被禁ping的主机不会出现）');
        }
      } else if (tool === 'snmp') {
        const walkReq = { host, oid: ov.querySelector('#dgOid').value.trim(), port: (() => { const v = parseInt(ov.querySelector('#dgSnmpPort').value, 10); return (v > 0 && v <= 65535) ? v : 161; })() };
        if (dgSecEl.value === 'v3') {
          walkReq.version = 'v3';
          walkReq.v3User = ov.querySelector('#dgV3User').value.trim();
          Object.assign(walkReq, { v3AuthProto: dgV3.authProto, v3AuthPass: dgV3.authPass, v3PrivProto: dgV3.privProto, v3PrivPass: dgV3.privPass });
        } else {
          walkReq.community = ov.querySelector('#dgComm').value.trim() || 'public';
        }
        const r = await window.topoDiag.snmpWalk(walkReq);
        if (!r.ok && !(r.varbinds || []).length) append('—— 失败：' + (r.error || '未知') + '（请核对设备已启用 SNMP 且团体名正确）');
        for (const vb of (r.varbinds || [])) append('  ' + vb.oid + ' = ' + String(vb.value));
        append('—— 共 ' + (r.varbinds || []).length + ' 个绑定' + ((r.varbinds || []).length >= 512 ? '（已达单次上限）' : ''));
      }
    } catch (e) { append('—— 异常：' + String((e && e.message) || e)); }
    busy = false; runBtn.disabled = false; hint.textContent = '';
  };
  runBtn.onclick = run;
  ov.querySelector('#dgHost').addEventListener('keydown', (e) => { if (e.key === 'Enter') { e.preventDefault(); run(); } });
  setTimeout(() => { if (document.body.contains(ov)) ov.querySelector('#dgHost').focus(); }, 250);
}

TopoApp.features.diagTools = { openDiagTools };
Object.assign(TopoApp.fns, { openDiagTools });
})();
