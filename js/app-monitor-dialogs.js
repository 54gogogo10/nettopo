// @ts-check
/* ============================================================
 * NetTopo app-monitor-dialogs.js —— 单设备监控配置弹窗与批量监控配置
 * 阶段 4 从 app-monitor-config.js 拆出；依赖 app-core.js 的共享状态与晚绑定桥。
 * ============================================================ */
(function () {
'use strict';
const { U, $, state, lsGet } = TopoApp.core;
// 仍留在 app.js 的公共函数：晚绑定，调用时再解析（见 app-core.js 的 late 代理）
const { toast, confirmBox, openModal, refreshPanel, pushAlertTopology,
        aggregateMonitorState, aggregateMonitorText, deviceIdFromMonitorKey,
        alertLevelName, alertLevelRank, linkSegsHtml, linkStateText, linkStatusOf,
        linkTaskOf, linkTasks, syncLinkStatus, openConfigBackups, openMonitorLogs,
        allSheetNodes, bindCredPicker, credOptionsHtml, credPickerHtml, trustedFpOf,
        rememberTrustedFp, monitorCredOf, loadCreds, currentComplianceRules,
        openAiAnalysis, getCredCache } = TopoApp.late;

// 配置核心能力（js/app-monitor-cfg-base.js 先于本文件加载）
const { monitorBridge, snmpModeLabel, monitorRow, openSnmpV3SecretDialog, monitorHostsForPrefill,
        applyMonitor } = TopoApp.features.monitorCfgBase;

/* ---------------- 批量监控配置（多选设备一键套模板） ----------------
 * 此前设备监控只能逐台打开弹窗手填账号密码，给几十台设备开监控要重复几十次。
 * 选中 N 台后把同一份监控模板应用到每台的全部管理地址（各地址一个任务）：
 * 凭据可走统一凭据库档案（只交 credId，主进程补齐）或手填同一组账号；无管理地址的设备如实跳过。 */
function openBatchMonitor() {
  const renderer = TopoApp.core.renderer;
  const ids = renderer.selectedNodes();
  if (!ids.length) { toast('请先选中要配置监控的设备（Ctrl 点选 / Shift 框选）'); return; }
  const bridge = monitorBridge();
  if (!bridge) { toast('批量监控配置需桌面版'); return; }
  loadCreds().then((list) => {
    const rootNode = $('#modalRoot');
    const ov = document.createElement('div');
    ov.className = 'overlay';
    ov.innerHTML = `
      <div class="modal ws-dialog" role="dialog" style="width:600px">
        <h3>批量配置设备监控 — 已选 ${ids.length} 台</h3>
        <div class="m-sub">把同一份监控模板应用到每台选中设备的<b>全部管理地址</b>（每地址一个任务，协议/账号同模板）；<b>无管理地址的设备自动跳过</b>，已有监控配置的设备会被该模板覆盖。</div>
        <div class="frow">${credPickerHtml('bm', list, { userDefault: '' })}</div>
        <div class="frow-inline" style="display:flex;gap:10px;flex-wrap:wrap;align-items:flex-end">
          <div class="frow" style="margin:0"><label>协议</label><select id="bmProto"><option value="ssh">SSH</option><option value="telnet">Telnet</option></select></div>
          <div class="frow" style="margin:0"><label>端口（空=默认）</label><input id="bmPort" type="number" min="1" max="65535" style="width:90px" placeholder="22 / 23"/></div>
          <div class="frow" style="margin:0"><label>循环间隔（秒）</label><input id="bmInterval" type="number" min="1" value="300" style="width:80px"/></div>
          <div class="frow" style="margin:0"><label>命令间隔（秒）</label><input id="bmDelay" type="number" min="0" step="0.1" value="1" style="width:70px"/></div>
        </div>
        <div class="frow"><label>执行命令（每行一条，全部地址相同；只读巡检类命令）</label>
          <textarea id="bmCmds" rows="3" placeholder="display version&#10;display clock"></textarea></div>
        <div class="frow" style="display:flex;align-items:center;gap:16px;flex-wrap:wrap">
          <label style="display:flex;align-items:center;gap:6px;margin:0" title="按间隔 TCP 探测各管理地址连通性，离线告警（与执行命令二选一即可满足启动校验）"><input id="bmProbe" type="checkbox" checked/>在线探测（TCP，60 秒）</label>
          <label style="display:flex;align-items:center;gap:6px;margin:0"><input id="bmEnable" type="checkbox" checked/>应用后立即启用</label>
        </div>
        <div class="m-actions">
          <button type="button" class="tb" data-act="cancel">取消</button>
          <button type="button" class="tb primary" data-act="apply">应用到 ${ids.length} 台</button>
        </div>
      </div>`;
    rootNode.appendChild(ov);
    ov.tabIndex = -1; ov.focus();
    const close = () => ov.remove();
    ov.addEventListener('pointerdown', (e) => { if (e.target === ov) close(); });
    ov.addEventListener('keydown', (e) => { if (e.key === 'Escape') { e.stopPropagation(); close(); } });
    const bmCred = bindCredPicker(ov, 'bm');
    const applyBtn = ov.querySelector('[data-act=apply]');
    ov.querySelector('[data-act=cancel]').onclick = close;
    applyBtn.onclick = async () => {
      const commands = ov.querySelector('#bmCmds').value.split(/\r?\n/).map(s => s.trim()).filter(Boolean);
      const probeEnabled = ov.querySelector('#bmProbe').checked;
      if (!commands.length && !probeEnabled) { toast('请填写执行命令，或勾选「在线探测」（至少一项）'); return; }
      const patch = bmCred.patch();
      if (!patch.credId && !patch.username && !patch.password) { toast('请选择凭据库档案，或填写账号/密码'); return; }
      const enabled = ov.querySelector('#bmEnable').checked;
      const okGo = await confirmBox(`将把监控模板应用到 ${ids.length} 台设备的全部管理地址，已有监控配置会被覆盖。继续？`);
      if (!okGo) return;
      applyBtn.disabled = true;
      const cfgT = {
        intervalSec: Math.max(1, parseInt(ov.querySelector('#bmInterval').value, 10) || 300),
        cmdDelayMs: Math.round((parseFloat(ov.querySelector('#bmDelay').value) || 0) * 1000)
      };
      const hostT = Object.assign({
        commands: commands.slice(), readOnly: false,
        probeEnabled, probeType: 'tcp', probeIntervalSec: 60
      }, patch.credId
        ? { credId: patch.credId }
        : { protocol: ov.querySelector('#bmProto').value, port: ov.querySelector('#bmPort').value.trim(), username: patch.username, password: patch.password, authMode: 'password' });
      let applied = 0;
      const skipped = [];
      for (const id of ids) {
        const n = state.nodes.find(x => x.id === id);
        const mgmts = n ? U.nodeMgmts(n) : [];
        if (!mgmts.length) { skipped.push(n ? n.name : id); continue; }
        const hosts = mgmts.map(h => Object.assign({ host: h }, hostT));
        const r = await applyMonitor(id, Object.assign({ hosts }, cfgT), enabled);
        if (r !== false) applied++;
      }
      close();
      toast('批量监控：已应用 ' + applied + ' 台' + (skipped.length ? '；跳过 ' + skipped.length + ' 台（无管理地址：' + skipped.slice(0, 3).join('、') + (skipped.length > 3 ? '…' : '') + '）' : ''));
    };
  });
}

/* ---------------- 监控配置弹窗 ---------------- */
function openMonitorConfig(id) {
  const n = state.nodes.find(x => x.id === id);
  if (!n) return;
  const bridge = monitorBridge();
  if (!bridge) return;
  const saved = /** @type {any} */ (state.monitorCfg[id] || {});
  const mgmts = U.nodeMgmts(n);
  const rootNode = $('#modalRoot');
  const ov = document.createElement('div');
  ov.className = 'overlay';
  ov.innerHTML = `
    <div class="modal ws-dialog mon-dialog" role="dialog" style="width:640px">
      <h3>设备后台监控 — ${U.escHtml(n.name)}</h3>
      <div class="m-sub">通过 Telnet 或 SSH 在后台静默连接设备，按循环周期定时执行命令，全部输出连同时间戳保存到本地日志（按日期自动归档）。每个管理地址可单独开启<b>连接时执行命令</b>（每次连接成功仅执行一次，先于周期循环，适用于登录后会话初始化命令）、<b>在线探测</b>（TCP/ICMP，离线告警）、<b>输出关键字告警</b>与<b>配置自动备份</b>（定时抓取配置并保留历史，可对比差异）。</div>
      <div class="frow">
        <label>管理地址与执行配置 <span style="color:var(--muted);font-weight:400">（每个地址可单独设置协议 / 端口 / 账号 / 密码 / 执行命令 / 连接时命令）</span></label>
        <div id="monHostList" class="mon-host-list"></div>
        <button type="button" class="tb mon-host-add" data-act="addHost">＋ 增加管理地址</button>
      </div>
      <div class="frow"><div class="frow-inline">
        <div class="frow"><label>循环间隔（秒，每轮命令之间）</label><input id="monInterval" type="number" min="1" value="${U.escHtml(saved.intervalSec != null ? saved.intervalSec : 300)}"/></div>
        <div class="frow"><label>命令间隔（秒，一轮内命令之间）</label><input id="monCmdDelay" type="number" min="0" step="0.1" value="${U.escHtml(saved.cmdDelayMs != null ? saved.cmdDelayMs / 1000 : 1)}"/></div>
      </div></div>
      <div class="frow" style="display:flex;align-items:center;gap:16px">
        <label style="display:flex;align-items:center;gap:6px;margin:0"><input id="monEnable" type="checkbox"${saved.enabled ? ' checked' : ''}/>启用后台监控</label>
        <label style="display:flex;align-items:center;gap:6px;margin:0" title="设备离线 / 输出匹配告警关键字 / 备份失败时弹出系统通知"><input id="monNotify" type="checkbox" checked/>离线/告警/备份失败时弹系统通知</label>
        <label style="display:flex;align-items:center;gap:6px;margin:0" title="关闭主窗口后应用最小化到系统托盘，后台监控继续运行"><input id="monTray" type="checkbox"/>托盘常驻（关窗后后台继续监控）</label>
      </div>
      <div class="frow" style="display:flex;align-items:center;gap:10px;flex-wrap:wrap">
        <label style="display:flex;align-items:center;gap:6px;margin:0" title="维护窗口（每日）内该设备的全部告警通知（离线 / 关键字 / 指标 / 证书 / 备份等）不再弹出，事件时间线照常记录；支持跨午夜时段（如 22:00~06:00）"><input id="monMwOn" type="checkbox"/>维护窗口（每日静默）</label>
        <input id="monMwFrom" type="time" style="width:96px"/><span style="color:var(--muted)">至</span><input id="monMwTo" type="time" style="width:96px"/>
      </div>
      <div class="m-sub" style="margin:0 0 4px">临时维护可右键设备选「<b>告警静默 1 小时</b>」；「监控中心」支持一键<b>导出巡检数据 CSV</b>（磁盘 / 内存 / 负载 / HTTP / 证书）。</div>
      <div id="monStatus" class="m-sub" style="margin-top:4px"></div>
      <div class="m-actions">
        <button type="button" class="tb" data-act="cancel">取消</button>
        <button type="button" class="tb" data-act="browse" style="display:${bridge.logsTree ? '' : 'none'}">日志浏览器…</button>
        <button type="button" class="tb" data-act="bk" style="display:${window.topoConfigBackup ? '' : 'none'}">配置备份…</button>
        <button type="button" class="tb" data-act="logs" style="display:${bridge.openLogs ? '' : 'none'}">打开日志目录</button>
        <button type="button" class="tb primary" data-act="save">保存</button>
      </div>
    </div>`;
  rootNode.appendChild(ov);
  ov.tabIndex = -1; ov.focus();
  const close = () => ov.remove();
  ov.addEventListener('pointerdown', (e) => { if (e.target === ov) close(); });
  ov.addEventListener('keydown', (e) => { if (e.key === 'Escape') { e.stopPropagation(); close(); } });

  // ---- 管理地址行列表（每行独立协议/端口/账号/密码） ----
  const listEl = ov.querySelector('#monHostList');
  const protoOpts = '<option value="ssh">SSH</option><option value="telnet">Telnet</option>';
  const rowHtml = (r) => `
    <div class="mon-host-row" data-cpu-mode="${r.snmpCpuMode === 'idle100' ? 'idle100' : 'direct'}" data-mem-mode="${U.escHtml(r.snmpMemMode || '')}" data-v3-auth-proto="${U.escHtml(r.snmpV3AuthProto || 'sha')}" data-v3-auth-pass="${U.escHtml(r.snmpV3AuthPass || '')}" data-v3-priv-proto="${U.escHtml(r.snmpV3PrivProto || 'aes')}" data-v3-priv-pass="${U.escHtml(r.snmpV3PrivPass || '')}">
      <input class="mh-host" type="text" placeholder="管理地址" value="${U.escHtml(r.host)}" autocomplete="off"/>
      <select class="mh-proto">${protoOpts.replace('value="ssh"', 'value="ssh"' + (r.protocol === 'ssh' ? ' selected' : '')).replace('value="telnet"', 'value="telnet"' + (r.protocol === 'telnet' ? ' selected' : ''))}</select>
      <input class="mh-port" type="number" min="1" max="65535" placeholder="端口" value="${U.escHtml(r.port)}"/>
      <input class="mh-user" type="text" placeholder="用户名" value="${U.escHtml(r.username)}" autocomplete="off"/>
      <input class="mh-pass" type="password" placeholder="密码" value="${U.escHtml(r.password)}" autocomplete="new-password"/>
      <button type="button" class="tb mh-cmd-btn" title="设置该地址的执行命令">命令${Array.isArray(r.commands) && r.commands.length ? `（${r.commands.length}）` : ''}</button>
      <label class="mh-ro" title="仅读取模式：只记录设备主动输出的内容，不执行周期循环命令（连接时执行命令仍会执行一次，输出同样参与关键字告警匹配）"><input type="checkbox" class="mh-ro-cb"${r.readOnly ? ' checked' : ''}/>仅读取</label>
      <button type="button" class="tb icon mh-del" title="删除该管理地址">✕</button>
      <div class="mh-cmds-wrap" hidden><textarea class="mh-cmds" rows="3" placeholder="该地址的执行命令（每行一条）：&#10;display version&#10;display current-configuration">${U.escHtml(Array.isArray(r.commands) ? r.commands.join('\n') : '')}</textarea></div>
      <div class="mh-ext">
        <div class="mh-sep">连接与认证</div>
        <label class="mh-cred-row" title="统一凭据库档案（监控 ▾ 服务与凭据 ▸ 凭据库… 维护）：选中后账号/口令/私钥/协议端口由主进程按档案补齐（口令不回界面），协议端口输入框随之隐藏；档案不可用时该管理口启动会如实报错">凭据库
          <select class="mh-cred-sel">${credOptionsHtml(getCredCache() || [], r.credId)}</select>
        </label>
        <label class="mh-onc" title="连接时执行命令：每次连接成功（含自动重连）仅执行一次，先于周期循环命令发出；每行一条，依次执行">连接时
          <textarea class="mh-onc-ta" rows="2" placeholder="命令（每行一条，连接成功时依次执行）">${U.escHtml(Array.isArray(r.onConnect) ? r.onConnect.join('\n') : (r.onConnect || ''))}</textarea>
        </label>
        <button type="button" class="tb mh-jump-btn" title="经 SSH 跳板机（堡垒机）连接该地址，仅 SSH 目标生效">跳板${r.jump && r.jump.host ? '（已配）' : ''}</button>
        <label class="mh-auth" title="SSH 认证方式：密码，或公钥（粘贴/导入私钥，Telnet 不适用）">认证
          <select class="mh-auth-sel"><option value="password"${r.authMode !== 'key' ? ' selected' : ''}>密码</option><option value="key"${r.authMode === 'key' ? ' selected' : ''}>私钥</option></select>
        </label>
        <div class="mh-jump-wrap" hidden>
          <input class="mh-jump-host" type="text" placeholder="跳板地址（留空=不使用）" value="${U.escHtml(r.jump && r.jump.host || '')}" autocomplete="off"/>
          <input class="mh-jump-port" type="number" min="1" max="65535" placeholder="端口(22)" value="${U.escHtml(r.jump && r.jump.port || '')}"/>
          <input class="mh-jump-user" type="text" placeholder="跳板用户名" value="${U.escHtml(r.jump && r.jump.username || '')}" autocomplete="off"/>
          <input class="mh-jump-pass" type="password" placeholder="跳板密码" value="${U.escHtml(r.jump && r.jump.password || '')}" autocomplete="new-password"/>
          <span class="mh-unit">跳板认证：密码；仅 SSH 目标生效</span>
        </div>
        <div class="mh-key-wrap" style="display:none;width:100%">
          <textarea class="mh-key" rows="3" placeholder="-----BEGIN OPENSSH PRIVATE KEY-----&#10;粘贴 OpenSSH / PEM / PKCS#8 私钥，或点「导入私钥文件」">${U.escHtml(typeof r.privateKey === 'string' ? r.privateKey : '')}</textarea>
          <div style="display:flex;gap:8px;margin-top:4px;align-items:center">
            <input class="mh-keypass" type="password" placeholder="私钥口令（可空）" value="${U.escHtml(typeof r.keyPass === 'string' ? r.keyPass : '')}" autocomplete="new-password"/>
            <button type="button" class="tb mh-keyfile">导入私钥文件…</button>
          </div>
        </div>
        <div class="mh-sep">在线探测</div>
        <label class="mh-pr" title="按间隔探测该地址连通性，失败时侧栏变红并弹通知（仅读取模式同样适用）"><input type="checkbox" class="mh-pr-cb"${r.probeEnabled ? ' checked' : ''}/>在线探测</label>
        <select class="mh-pr-type" title="探测方式"><option value="tcp"${r.probeType !== 'icmp' ? ' selected' : ''}>TCP</option><option value="icmp"${r.probeType === 'icmp' ? ' selected' : ''}>ICMP</option></select>
        <input class="mh-pr-int" type="number" min="5" max="3600" title="探测间隔（秒）。对 Telnet(23) 等CLI 端口建议 ≥300：每次 TCP 探测设备侧都要挂一个 VTY 会话，间隔过短会触发设备连接防御甚至占满 VTY（真机实测：5 秒间隔数分钟后该设备所有新连接被拒）" value="${U.escHtml(r.probeIntervalSec)}"/><span class="mh-unit">秒</span>
        <input class="mh-pr-port" type="number" min="1" max="65535" placeholder="端口(默认管理口)" title="探测目标端口，留空 = 管理端口" value="${U.escHtml(r.probePort)}"/>
        <div class="mh-sep">输出关键字告警</div>
        <button type="button" class="tb mh-alert-btn" title="输出匹配这些关键字时告警">告警${Array.isArray(r.alerts) && r.alerts.length ? '（' + r.alerts.length + '）' : ''}</button>
        <div class="mh-alerts-wrap" hidden><textarea class="mh-alerts" rows="2" placeholder="每行一个正则表达式，输出匹配即告警；可写：error|down # 接口异常">${U.escHtml(Array.isArray(r.alerts) ? r.alerts.map(a => (a && typeof a === 'object' ? (a.pattern || '') + (a.note && a.note !== (a.pattern || '') ? ' # ' + a.note : '') : String(a))) .join('\n') : '')}</textarea></div>
        <div class="mh-sep">配置自动备份</div>
        <label class="mh-bk" title="定时抓取配置保存为备份，保留历史并可对比差异"><input type="checkbox" class="mh-bk-cb"${r.backupEnabled ? ' checked' : ''}/>自动备份</label>
        <label class="mh-cmp" title="每次配置备份保存后自动按「配置合规检查」的规则扫描；违规写入事件时间线并弹系统通知"><input type="checkbox" class="mh-cmp-cb"${r.complianceEnabled ? ' checked' : ''}/>自动合规</label>
        <label class="mh-bk-skip" title="配置无变化时不新增备份文件，只有配置变化时才新增（开启后备份库只保留发生变化的版本）"><input type="checkbox" class="mh-bk-skip-cb"${r.backupSkipSame ? ' checked' : ''}/>无变化不新增</label>
        <select class="mh-bk-mode" title="备份连接方式：复用监控连接 = 在监控会话内执行备份命令；独立连接 = 每次备份单独建立连接，不干扰监控会话">
          <option value="session"${r.backupMode !== 'own' ? ' selected' : ''}>复用监控连接</option>
          <option value="own"${r.backupMode === 'own' ? ' selected' : ''}>独立连接</option>
        </select>
        <textarea class="mh-bk-ta" rows="2" placeholder="备份命令（每行一条，依次执行并合并保存）" title="抓取配置的命令，可多条">${U.escHtml(Array.isArray(r.backupCommand) ? r.backupCommand.join('\n') : (r.backupCommand || ''))}</textarea>
        <input class="mh-bk-int" type="number" min="1" max="1440" title="备份间隔（分钟）" value="${U.escHtml(Math.round((r.backupIntervalSec || 3600) / 60))}"/><span class="mh-unit">分钟</span>
        <div class="mh-sep">SNMP 采集</div>
        <label class="mh-si" title="每次会话建立后经 SNMP v2c 读取 sysDescr/sysObjectID，自动回填设备「软件版本」（只读操作）"><input type="checkbox" class="mh-si-cb"${r.snmpEnabled ? ' checked' : ''}/>SNMP 识别</label>
        <label class="mh-si" title="按间隔经 SNMP v2c 采集接口状态与收发流量（ifTable，独立于连接的 UDP 轮询）：监控中心「接口流量」页查看趋势，接口 DOWN 记入事件时间线并弹通知"><input type="checkbox" class="mh-sift-cb"${r.snmpIfTable ? ' checked' : ''}/>接口流量</label>
        <label class="mh-si" title="随接口流量一并采集 ifInErrors/ifOutErrors 错包计数器并计算速率：光模块老化、线缆接触不良在收发速率上不可见，错包速率是唯一早期信号；超阈值记入事件时间线并弹通知（需勾选「接口流量」）"><input type="checkbox" class="mh-si-iferr-cb"${(r.snmpIfErrors && r.snmpIfTable) ? ' checked' : ''}/>错包监控</label>
        <label class="mh-si" title="按间隔 GET sysUpTime（TimeTicks），数值骤减判定为设备重启：记入事件时间线并弹通知（独立于 SSH/Telnet 连接）"><input type="checkbox" class="mh-si-up-cb"${r.snmpUpTime ? ' checked' : ''}/>重启检测</label>
        <label class="mh-si" title="按间隔 GET CPU/内存 OID（百分比型或字节型均可），监控中心「性能」页查看趋势"><input type="checkbox" class="mh-si-pf-cb"${r.snmpPerf ? ' checked' : ''}/>CPU/内存</label>
        <label class="mh-si" title="按间隔采集环境传感器：standard 走标准 ENTITY-SENSOR-MIB（RFC 3433，温度/风扇/功率全表）；设备不支持时选 custom 填单个温度 OID。超阈值记入事件时间线并弹通知"><input type="checkbox" class="mh-si-env-cb"${r.snmpEnvEnabled ? ' checked' : ''}/>环境温度</label>
        <select class="mh-si-sec" title="SNMP 安全模式：v2c 团体字，或 v3 用户名（USM 认证/加密，口令在「v3 口令设置」中配置）">
          <option value="v2c"${r.snmpVersion === 'v3' ? '' : ' selected'}>v2c</option>
          <option value="v3"${r.snmpVersion === 'v3' ? ' selected' : ''}>v3</option>
        </select>
        <input class="mh-si-comm" type="text" title="SNMP v2c 团体字（SNMP 识别 / 接口流量 / 重启检测 / CPU·内存共用）" placeholder="团体字(public)" value="${U.escHtml(r.snmpCommunity || '')}" autocomplete="off"/>
        <input class="mh-si-sp" type="number" min="1" max="65535" title="SNMP UDP 端口（默认 161；设备端口映射/非标端口填此，如对接公网网管 1161）" placeholder="端口(161)" value="${U.escHtml(r.snmpPort || '')}" autocomplete="off" style="width:72px"/>
        <input class="mh-si-v3user" type="text" style="display:none" title="SNMP v3 用户名（USM）" placeholder="v3 用户名" value="${U.escHtml(r.snmpV3User || '')}" autocomplete="off" spellcheck="false"/>
        <button type="button" class="tb mh-si-v3btn" style="display:none;padding:2px 8px;font-size:11px">v3 口令…</button>
        <div class="mh-perf-wrap" hidden>
          <select class="mh-si-preset" title="按厂家预填 CPU/内存 OID 与换算方式（可手动修改；同厂商不同型号/固件可能不同，建议先用 snmpwalk 核对）">
            <option value="">OID 预设（选厂家自动填充）…</option>
            ${U.SNMP_VENDORS.map(v => '<option value="' + U.escHtml(v.key) + '">' + U.escHtml(v.label) + (v.verified === 'lab' ? '（已实测）' : '') + '</option>').join('')}
          </select>
          <input class="mh-si-cpu" type="text" placeholder="CPU 利用率 OID" title="表型 OID 填基础前缀即可：GET 未命中会自动 GETNEXT 取该子树首个实例" value="${U.escHtml(r.snmpCpuOid || '')}" autocomplete="off" spellcheck="false"/>
          <input class="mh-si-mused" type="text" placeholder="内存 OID（量纲见右侧提示）" title="量纲由右侧「换算」提示决定：直接百分比 / 已用+空闲 / 总量+可用" value="${U.escHtml(r.snmpMemUsedOid || '')}" autocomplete="off" spellcheck="false"/>
          <input class="mh-si-mfree" type="text" placeholder="空闲/可用 OID（可选）" title="思科字节型填 Free、Linux UCD 填 memAvailReal；华为/华三百分比型留空" value="${U.escHtml(r.snmpMemFreeOid || '')}" autocomplete="off" spellcheck="false"/>
          <span class="mh-si-mode" title="CPU/内存换算方式（选厂家预设会自动带上；手动改 OID 时请确认量纲一致）">${U.escHtml(snmpModeLabel(r.snmpCpuMode, r.snmpMemMode, r.snmpMemFreeOid))}</span>
        </div>
        <div class="mh-env-wrap" hidden>
          <select class="mh-si-env-mode" title="standard：走标准 ENTITY-SENSOR-MIB 全表（同时拿温度/风扇/功率）；custom：GET 单个温度 OID（设备不支持标准 MIB 时用）">
            <option value="standard"${r.snmpEnvMode !== 'custom' ? ' selected' : ''}>标准 MIB（ENTITY-SENSOR）</option>
            <option value="custom"${r.snmpEnvMode === 'custom' ? ' selected' : ''}>自定义温度 OID</option>
          </select>
          <input class="mh-si-env-oid" type="text" placeholder="温度 OID（custom 模式）" title="custom 模式的温度 GET OID（读数即摄氏度）；standard 模式忽略此框" value="${U.escHtml(r.snmpEnvOid || '')}" autocomplete="off" spellcheck="false"/>
          <span class="mh-unit">温度阈值</span>
          <input class="mh-si-env-tw" type="number" min="1" max="120" title="温度告警下限（℃）" value="${U.escHtml(r.snmpEnvTempWarn != null ? r.snmpEnvTempWarn : 55)}"/><span class="mh-unit">/</span>
          <input class="mh-si-env-tc" type="number" min="1" max="150" title="严重告警下限（℃）" value="${U.escHtml(r.snmpEnvTempCrit != null ? r.snmpEnvTempCrit : 65)}"/><span class="mh-unit">℃</span>
          <span class="mh-unit">风扇下限</span>
          <input class="mh-si-env-fan" type="number" min="0" max="1000000" title="风扇转速告警下限（RPM，取最低转速传感器比对；0 = 不检测）" value="${U.escHtml(r.snmpEnvFanMin != null ? r.snmpEnvFanMin : 0)}"/><span class="mh-unit">RPM</span>
        </div>
        <div class="mh-iferr-wrap" hidden>
          <span class="mh-unit">告警阈值</span>
          <input class="mh-si-iferr-th" type="number" min="0" max="1000000" title="接口错包速率告警阈值（个/秒，入/出任一方向超过即告警；0 = 出现任何错包即告警）" value="${U.escHtml(r.snmpIfErrRate != null ? r.snmpIfErrRate : 10)}"/><span class="mh-unit">个/秒（持续增长的错包计数器才计速率；计数器不再增长的历史错包不告警）</span>
        </div>
        <div class="mh-sep">服务器指标采集（SSH）</div>
        <label class="mh-si" title="复用监控会话按间隔执行 df/free 等命令并解析数值：磁盘/内存超阈值时记入事件时间线并弹通知（仅读取模式下不执行）"><input type="checkbox" class="mh-mt-cb"${r.metricsEnabled ? ' checked' : ''}/>磁盘/内存</label>
        <input class="mh-mt-int" type="number" min="1" max="1440" title="指标采集间隔（分钟）" value="${U.escHtml(Math.round((r.metricsIntervalSec || 300) / 60))}"/><span class="mh-unit">分钟</span>
        <div class="mh-mt-wrap" hidden>
          <select class="mh-mt-preset" title="一键填充常用采集命令（解析器按命令内容自动匹配：df→磁盘、free→内存、loadavg/uptime→负载）">
            <option value="">命令预设（选后自动填充）…</option>
            <option value="linux">Linux 服务器（df / free / loadavg）</option>
          </select>
          <textarea class="mh-mt-ta" rows="3" placeholder="指标采集命令（每行一条）：&#10;LC_ALL=C df -P&#10;LC_ALL=C free -m&#10;cat /proc/loadavg">${U.escHtml(Array.isArray(r.metricsCommands) ? r.metricsCommands.join('\n') : '')}</textarea>
          <div style="display:flex;gap:5px;flex-wrap:wrap;align-items:center;margin-top:4px">
            <span class="mh-unit">磁盘</span><input class="mh-mt-dw" type="number" min="1" max="100" style="width:52px" title="磁盘告警阈值（%）" value="${U.escHtml(r.metricsDiskWarn != null ? r.metricsDiskWarn : 80)}"/><span class="mh-unit">% / 严重</span><input class="mh-mt-dc" type="number" min="1" max="100" style="width:52px" title="磁盘严重阈值（%）" value="${U.escHtml(r.metricsDiskCrit != null ? r.metricsDiskCrit : 90)}"/><span class="mh-unit">%</span>
            <span class="mh-unit">内存</span><input class="mh-mt-mw" type="number" min="1" max="100" style="width:52px" title="内存告警阈值（%）" value="${U.escHtml(r.metricsMemWarn != null ? r.metricsMemWarn : 80)}"/><span class="mh-unit">% / 严重</span><input class="mh-mt-mc" type="number" min="1" max="100" style="width:52px" title="内存严重阈值（%）" value="${U.escHtml(r.metricsMemCrit != null ? r.metricsMemCrit : 90)}"/><span class="mh-unit">%</span>
          </div>
        </div>
        <div class="mh-sep">HTTP 探测 / 证书</div>
        <label class="mh-si" title="从本机按间隔探测 HTTP(S) 服务：状态码 2xx/3xx 且（可选）包含关键字判定在线；HTTPS 同时读取证书剩余天数，低于阈值告警（独立于 SSH 会话）"><input type="checkbox" class="mh-hp-cb"${r.httpEnabled ? ' checked' : ''}/>启用</label>
        <input class="mh-hp-url" type="text" placeholder="https://服务器地址/健康检查路径（完整 URL）" title="完整 URL，http/https 均可；不校验证书链，内网自签名同样可用" value="${U.escHtml(r.httpUrl || '')}" autocomplete="off" spellcheck="false"/>
        <input class="mh-hp-int" type="number" min="1" max="1440" title="探测间隔（分钟）" value="${U.escHtml(Math.round((r.httpIntervalSec || 300) / 60))}"/><span class="mh-unit">分钟</span>
        <div class="mh-hp-wrap" hidden>
          <input class="mh-hp-kw" type="text" placeholder="响应须包含的关键字（可空）" title="填写后响应体需包含该关键字才判在线（如 ok / healthy）" value="${U.escHtml(r.httpKeyword || '')}" autocomplete="off" spellcheck="false"/>
          <span class="mh-unit">证书告警</span><input class="mh-hp-days" type="number" min="0" max="365" style="width:56px" title="证书剩余天数低于该值时告警" value="${U.escHtml(r.httpAlertDays != null ? r.httpAlertDays : 14)}"/><span class="mh-unit">天前开始</span>
        </div>
      </div>
    </div>`;
  const autoPort = (proto) => proto === 'telnet' ? '23' : '22';
  const wireRow = (rowEl) => {
    const protoEl2 = rowEl.querySelector('.mh-proto');
    const portEl2 = rowEl.querySelector('.mh-port');
    protoEl2.addEventListener('change', () => {
      const cur = portEl2.value.trim();
      const otherDefault = autoPort(protoEl2.value) === '23' ? '22' : '23';
      if (!cur || cur === otherDefault) portEl2.value = autoPort(protoEl2.value);
    });
    // SNMP 安全模式切换：v2c 显示团体字；v3 显示用户名 + 口令设置按钮
    const secSel = rowEl.querySelector('.mh-si-sec');
    const commEl = rowEl.querySelector('.mh-si-comm');
    const v3UserEl = rowEl.querySelector('.mh-si-v3user');
    const v3Btn = rowEl.querySelector('.mh-si-v3btn');
    const applySec = () => {
      const isV3 = secSel.value === 'v3';
      commEl.style.display = isV3 ? 'none' : '';
      v3UserEl.style.display = isV3 ? '' : 'none';
      v3Btn.style.display = isV3 ? '' : 'none';
    };
    secSel.addEventListener('change', applySec);
    applySec();
    v3Btn.onclick = () => {
      openSnmpV3SecretDialog({
        authProto: U.V3_AUTH_PROTOS.indexOf(rowEl.dataset.v3AuthProto) >= 0 ? rowEl.dataset.v3AuthProto : 'sha',
        authPass: rowEl.dataset.v3AuthPass || '',
        privProto: rowEl.dataset.v3PrivProto === 'des' ? 'des' : 'aes',
        privPass: rowEl.dataset.v3PrivPass || ''
      }, (v) => {
        rowEl.dataset.v3AuthProto = v.authProto;
        rowEl.dataset.v3AuthPass = v.authPass;
        rowEl.dataset.v3PrivProto = v.privProto;
        rowEl.dataset.v3PrivPass = v.privPass;
        v3Btn.textContent = (v.authPass ? 'v3 口令已设' : 'v3 口令…');
        toast('SNMP v3 口令已更新（保存弹窗后生效）');
      });
    };
    const cmdBtn = rowEl.querySelector('.mh-cmd-btn');
    const cmdsWrap = rowEl.querySelector('.mh-cmds-wrap');
    cmdBtn.onclick = () => {
      const hidden = cmdsWrap.hasAttribute('hidden');
      cmdsWrap.toggleAttribute('hidden');
      cmdBtn.classList.toggle('on', hidden);
      if (hidden) cmdsWrap.querySelector('textarea').focus();
    };
    const roCb = rowEl.querySelector('.mh-ro-cb');
    // 仅读取禁用的控件：仅周期命令按钮（连接时命令、在线探测、自动备份在仅读取模式下仍可用）
    const extEls = [];
    const applyRo = () => {
      cmdBtn.disabled = roCb.checked;
      cmdBtn.style.opacity = roCb.checked ? '0.45' : '';
      if (roCb.checked) { cmdsWrap.setAttribute('hidden', ''); cmdBtn.classList.remove('on'); }
      for (const el of extEls) { el.disabled = roCb.checked; el.style.opacity = roCb.checked ? '0.45' : ''; }
    };
    roCb.addEventListener('change', applyRo);
    applyRo();
    const alertBtn = rowEl.querySelector('.mh-alert-btn');
    const alertsWrap = rowEl.querySelector('.mh-alerts-wrap');
    alertBtn.onclick = () => {
      const hidden = alertsWrap.hasAttribute('hidden');
      alertsWrap.toggleAttribute('hidden');
      alertBtn.classList.toggle('on', hidden);
      if (hidden) alertsWrap.querySelector('textarea').focus();
    };
    rowEl.querySelector('.mh-del').onclick = () => rowEl.remove();
    // 凭据库档案：选中后手填协议/端口/账号/密码隐藏（保存时只交 credId，主进程按档案补齐，口令不回界面）；
    // 切回「手工输入」恢复显示，原值不清空
    const credSel = rowEl.querySelector('.mh-cred-sel');
    const applyCredUi = () => {
      const useCred = !!(credSel && credSel.value);
      for (const cls of ['.mh-proto', '.mh-port', '.mh-user', '.mh-pass']) {
        const el = rowEl.querySelector(cls);
        if (el) el.style.display = useCred ? 'none' : '';
      }
    };
    if (credSel) { credSel.addEventListener('change', applyCredUi); applyCredUi(); }
    // 跳板机行内折叠区：填写地址即启用（清空即停用）
    const jumpBtn = rowEl.querySelector('.mh-jump-btn');
    const jumpWrap = rowEl.querySelector('.mh-jump-wrap');
    jumpBtn.onclick = () => {
      const hidden = jumpWrap.hasAttribute('hidden');
      jumpWrap.toggleAttribute('hidden');
      jumpBtn.classList.toggle('on', hidden);
      if (hidden) jumpWrap.querySelector('.mh-jump-host').focus();
    };
    // 认证方式切换：私钥模式展开私钥区（仅 SSH 生效；Telnet 仍走密码）
    const authSel = rowEl.querySelector('.mh-auth-sel');
    const keyWrap = rowEl.querySelector('.mh-key-wrap');
    const applyAuthUi = () => { keyWrap.style.display = (authSel.value === 'key' && rowEl.querySelector('.mh-proto').value === 'ssh') ? '' : 'none'; };
    authSel.addEventListener('change', applyAuthUi);
    rowEl.querySelector('.mh-proto').addEventListener('change', applyAuthUi);
    rowEl.querySelector('.mh-keyfile').onclick = () => {
      const inp = document.createElement('input');
      inp.type = 'file'; inp.accept = '.pem,.key,.txt,.id_rsa,.ed25519,.ecdsa';
      inp.onchange = () => {
        const f = inp.files && inp.files[0];
        if (!f) return;
        const rd = new FileReader();
        rd.onload = () => { rowEl.querySelector('.mh-key').value = String(rd.result || ''); toast('已导入私钥：' + f.name); };
        rd.readAsText(f);
      };
      inp.click();
    };
    // CPU/内存 OID 折叠区：勾选「CPU/内存」展开；厂家预设一键填充
    const pfCb = rowEl.querySelector('.mh-si-pf-cb');
    const pfWrap = rowEl.querySelector('.mh-perf-wrap');
    const applyPfUi = () => { pfWrap.hidden = !pfCb.checked; };
    pfCb.addEventListener('change', applyPfUi);
    applyPfUi();
    // 厂家预设直接来自 U.SNMP_VENDORS（js/util.js）：加厂商/改 OID 只动数据表，不动这里
    const vm = (k) => U.snmpVendorByKey(k);
    const syncModeHint = () => {
      const el = rowEl.querySelector('.mh-si-mode');
      if (el) el.textContent = snmpModeLabel(rowEl.dataset.cpuMode, rowEl.dataset.memMode, rowEl.querySelector('.mh-si-mfree').value.trim());
    };
    rowEl.querySelector('.mh-si-preset').addEventListener('change', (e) => {
      const p = vm(e.target.value);
      if (!p || (!p.cpu && !p.mem)) return;
      if (p.cpu) {
        rowEl.querySelector('.mh-si-cpu').value = p.cpu.oid || '';
        rowEl.dataset.cpuMode = p.cpu.mode || 'direct';
      }
      if (p.mem) {
        rowEl.querySelector('.mh-si-mused').value = p.mem.oid || '';
        rowEl.querySelector('.mh-si-mfree').value = p.mem.freeOid || '';
        rowEl.dataset.memMode = p.mem.mode || 'percent';
      }
      syncModeHint();
      // 未实测过的厂商预设只是按 MIB 文档填的值：明确提示先核对，避免「填了就信」
      if (p.verified !== 'lab') toast('「' + p.label + '」OID 按厂商 MIB 预填，建议先用 snmpwalk 核对再启用');
    });
    // 空闲 OID 会改变换算语义（有 free 才谈得上 used+free / 总量−可用），输入即刷新提示
    rowEl.querySelector('.mh-si-mfree').addEventListener('input', syncModeHint);
    // 环境采集折叠区：勾选展开；custom 模式才显示 OID 输入框
    const envCb = rowEl.querySelector('.mh-si-env-cb');
    const envWrap = rowEl.querySelector('.mh-env-wrap');
    const envOid = rowEl.querySelector('.mh-si-env-oid');
    const applyEnvUi = () => { envWrap.hidden = !envCb.checked; envOid.style.visibility = rowEl.querySelector('.mh-si-env-mode').value === 'custom' ? '' : 'hidden'; };
    envCb.addEventListener('change', applyEnvUi);
    rowEl.querySelector('.mh-si-env-mode').addEventListener('change', applyEnvUi);
    applyEnvUi();
    // 错包监控折叠区：勾选「错包监控」展开阈值；「接口流量」未勾时联动勾上（错包采集依赖 ifTable 轮询）
    const ifErrCb = rowEl.querySelector('.mh-si-iferr-cb');
    const ifErrWrap = rowEl.querySelector('.mh-iferr-wrap');
    const ifTcb = rowEl.querySelector('.mh-sift-cb');
    const applyIfErrUi = (byUser) => {
      ifErrWrap.hidden = !ifErrCb.checked;
      if (byUser && ifErrCb.checked && !ifTcb.checked) { ifTcb.checked = true; toast('已联动勾选「接口流量」：错包监控随接口采集一并 walk（共享接口表）'); }
    };
    ifErrCb.addEventListener('change', () => applyIfErrUi(true));
    applyIfErrUi(false);
    // 服务器指标采集折叠区：勾选展开；Linux 预设一键填充
    const mtCb = rowEl.querySelector('.mh-mt-cb');
    const mtWrap = rowEl.querySelector('.mh-mt-wrap');
    const applyMtUi = () => { mtWrap.hidden = !mtCb.checked; };
    mtCb.addEventListener('change', applyMtUi);
    applyMtUi();
    rowEl.querySelector('.mh-mt-preset').addEventListener('change', (e) => {
      if (e.target.value === 'linux') rowEl.querySelector('.mh-mt-ta').value = 'LC_ALL=C df -P\nLC_ALL=C free -m\ncat /proc/loadavg'; // 固定 locale：设备本地化表头会让解析恒为空值
    });
    // HTTP 探测折叠区：勾选展开
    const hpCb = rowEl.querySelector('.mh-hp-cb');
    const hpWrap = rowEl.querySelector('.mh-hp-wrap');
    const applyHpUi = () => { hpWrap.hidden = !hpCb.checked; };
    hpCb.addEventListener('change', applyHpUi);
    applyHpUi();
    for (const inp of rowEl.querySelectorAll('input, select')) {
      inp.addEventListener('keydown', (e) => { if (e.key === 'Enter') { e.preventDefault(); doSave(); } });
    }
  };
  const addRow = (r) => {
    const d = document.createElement('div');
    d.innerHTML = rowHtml(r || { host: '', protocol: 'ssh', port: '', username: 'admin', password: '', authMode: 'password', privateKey: '', keyPass: '', commands: [] });
    const rowEl = d.firstElementChild;
    listEl.appendChild(rowEl);
    wireRow(rowEl);
    return rowEl;
  };
  const prefillRows = monitorHostsForPrefill(saved, mgmts, id); // id：按 SNMP 识别到的厂商预填 OID
  if (!prefillRows.length) prefillRows.push(monitorRow('', saved));
  for (const r of prefillRows) addRow(r);
  const addBtn = ov.querySelector('[data-act=addHost]');
  addBtn.onclick = () => { const el = addRow(); setTimeout(() => el.querySelector('.mh-host').focus(), 50); };

  const renderStatus = () => {
    const st = state.monitorStatus[id];
    ov.querySelector('#monStatus').textContent = st
      ? '当前状态：' + (st.text || st.state)
      : (saved.enabled ? '当前状态：已配置（未运行）' : '当前状态：未启用');
  };
  renderStatus();
  if (bridge.getSettings) {
    bridge.getSettings().then((r) => {
      if (r && r.ok && document.body.contains(ov)) {
        ov.querySelector('#monNotify').checked = !!r.notify;
        if (bridge.setTray) ov.querySelector('#monTray').checked = !!r.tray;
      }
    }).catch(() => {});
  }
  // 维护窗口：读取该设备已配置的每日静默时段
  if (bridge.maintenanceGet) {
    bridge.maintenanceGet({ deviceId: id }).then((r) => {
      if (r && r.ok && r.window && document.body.contains(ov)) {
        ov.querySelector('#monMwOn').checked = true;
        ov.querySelector('#monMwFrom').value = r.window.from || '';
        ov.querySelector('#monMwTo').value = r.window.to || '';
      }
    }).catch(() => {});
  }

  let saving = false; // 重入守卫：保存按钮与每行输入框的 Enter 都直连 doSave，连点两次会把
  // 刚 applyMonitor 启动的任务整批 teardown 重启（连接闪断、日志重开、定时器全部重置）
  const doSave = async () => {
    if (saving) return;
    saving = true;
    try { await doSaveInner(); } finally { saving = false; }
  };
  const doSaveInner = async () => {
    const rows = [...listEl.querySelectorAll('.mon-host-row')].map(rowEl => {
      const alerts = rowEl.querySelector('.mh-alerts').value.split(/\r?\n/).map(s => s.trim()).filter(Boolean).map(s => {
        const i = s.indexOf('#');
        if (i > 0) return { pattern: s.slice(0, i).trim(), note: s.slice(i + 1).trim() };
        return { pattern: s, note: s };
      }).filter(a => a.pattern);
      return {
        host: rowEl.querySelector('.mh-host').value.trim(),
        credId: String((rowEl.querySelector('.mh-cred-sel') || {}).value || '').trim().slice(0, 128),
        protocol: rowEl.querySelector('.mh-proto').value,
        port: rowEl.querySelector('.mh-port').value.trim(),
        username: rowEl.querySelector('.mh-user').value.trim(),
        password: rowEl.querySelector('.mh-pass').value,
        authMode: rowEl.querySelector('.mh-auth-sel').value === 'key' ? 'key' : 'password',
        privateKey: rowEl.querySelector('.mh-key').value.trim().slice(0, 65536),
        keyPass: rowEl.querySelector('.mh-keypass').value.slice(0, 1024),
        readOnly: rowEl.querySelector('.mh-ro-cb').checked,
        commands: rowEl.querySelector('.mh-cmds').value.split(/\r?\n/).map(s => s.trim()).filter(Boolean),
        onConnect: rowEl.querySelector('.mh-onc-ta').value.split(/\r?\n/).map(s => s.trim()).filter(Boolean),
        probeEnabled: rowEl.querySelector('.mh-pr-cb').checked,
        probeType: rowEl.querySelector('.mh-pr-type').value,
        probeIntervalSec: Math.max(5, Math.min(3600, parseInt(rowEl.querySelector('.mh-pr-int').value, 10) || 30)),
        probePort: parseInt(rowEl.querySelector('.mh-pr-port').value, 10) > 0 ? parseInt(rowEl.querySelector('.mh-pr-port').value, 10) : '',
        alerts,
        backupEnabled: rowEl.querySelector('.mh-bk-cb').checked,
        complianceEnabled: rowEl.querySelector('.mh-cmp-cb').checked,
        snmpEnabled: rowEl.querySelector('.mh-si-cb').checked,
        snmpIfTable: rowEl.querySelector('.mh-sift-cb').checked,
        snmpIfErrors: rowEl.querySelector('.mh-si-iferr-cb').checked && rowEl.querySelector('.mh-sift-cb').checked,
        // 0 是合法阈值（出现任何错包即告警），只有空输入/非数值才回默认 10——不能用 || 兜底
        snmpIfErrRate: (() => { const v = parseInt(rowEl.querySelector('.mh-si-iferr-th').value, 10); return Number.isFinite(v) ? Math.max(0, Math.min(1000000, v)) : 10; })(),
        snmpUpTime: rowEl.querySelector('.mh-si-up-cb').checked,
        snmpPerf: rowEl.querySelector('.mh-si-pf-cb').checked,
        snmpCpuOid: rowEl.querySelector('.mh-si-cpu').value.trim().slice(0, 64),
        snmpMemUsedOid: rowEl.querySelector('.mh-si-mused').value.trim().slice(0, 64),
        snmpMemFreeOid: rowEl.querySelector('.mh-si-mfree').value.trim().slice(0, 64),
        snmpCpuMode: rowEl.dataset.cpuMode === 'idle100' ? 'idle100' : 'direct',
        snmpMemMode: ['percent', 'usedfree', 'totalavail'].indexOf(rowEl.dataset.memMode) >= 0 ? rowEl.dataset.memMode : '',
        snmpEnvEnabled: rowEl.querySelector('.mh-si-env-cb').checked,
        snmpEnvMode: rowEl.querySelector('.mh-si-env-mode').value === 'custom' ? 'custom' : 'standard',
        snmpEnvOid: rowEl.querySelector('.mh-si-env-oid').value.trim().slice(0, 64),
        snmpEnvTempWarn: Math.max(1, Math.min(120, parseInt(rowEl.querySelector('.mh-si-env-tw').value, 10) || 55)),
        snmpEnvTempCrit: Math.max(1, Math.min(150, parseInt(rowEl.querySelector('.mh-si-env-tc').value, 10) || 65)),
        snmpEnvFanMin: Math.max(0, Math.min(1000000, parseInt(rowEl.querySelector('.mh-si-env-fan').value, 10) || 0)),
        snmpCommunity: rowEl.querySelector('.mh-si-comm').value.trim().slice(0, 64),
        snmpPort: (() => { const v = parseInt(rowEl.querySelector('.mh-si-sp').value, 10); return (v > 0 && v <= 65535) ? String(v) : ''; })(),
        snmpVersion: rowEl.querySelector('.mh-si-sec').value === 'v3' ? 'v3' : 'v2c',
        snmpV3User: rowEl.querySelector('.mh-si-v3user').value.trim().slice(0, 32),
        snmpV3AuthProto: U.V3_AUTH_PROTOS.indexOf(rowEl.dataset.v3AuthProto) >= 0 ? rowEl.dataset.v3AuthProto : 'sha',
        snmpV3AuthPass: rowEl.dataset.v3AuthPass || '',
        snmpV3PrivProto: rowEl.dataset.v3PrivProto === 'des' ? 'des' : 'aes',
        snmpV3PrivPass: rowEl.dataset.v3PrivPass || '',
        backupCommand: (() => { const v = rowEl.querySelector('.mh-bk-ta').value.split(/\r?\n/).map(s => s.trim()).filter(Boolean); return v.length ? v : ['display current-configuration']; })(),
        backupMode: rowEl.querySelector('.mh-bk-mode').value,
        backupSkipSame: rowEl.querySelector('.mh-bk-skip-cb').checked,
        backupIntervalSec: Math.max(1, Math.min(1440, parseInt(rowEl.querySelector('.mh-bk-int').value, 10) || 60)) * 60,
        backupWaitSec: 1,
        metricsEnabled: rowEl.querySelector('.mh-mt-cb').checked,
        metricsCommands: rowEl.querySelector('.mh-mt-ta').value.split(/\r?\n/).map(s => s.trim()).filter(Boolean),
        metricsIntervalSec: Math.max(1, Math.min(1440, parseInt(rowEl.querySelector('.mh-mt-int').value, 10) || 5)) * 60,
        metricsDiskWarn: Math.max(1, Math.min(100, parseInt(rowEl.querySelector('.mh-mt-dw').value, 10) || 80)),
        metricsDiskCrit: Math.max(1, Math.min(100, parseInt(rowEl.querySelector('.mh-mt-dc').value, 10) || 90)),
        metricsMemWarn: Math.max(1, Math.min(100, parseInt(rowEl.querySelector('.mh-mt-mw').value, 10) || 80)),
        metricsMemCrit: Math.max(1, Math.min(100, parseInt(rowEl.querySelector('.mh-mt-mc').value, 10) || 90)),
        httpEnabled: rowEl.querySelector('.mh-hp-cb').checked,
        httpUrl: rowEl.querySelector('.mh-hp-url').value.trim(),
        httpIntervalSec: Math.max(1, Math.min(1440, parseInt(rowEl.querySelector('.mh-hp-int').value, 10) || 5)) * 60,
        httpAlertDays: Math.max(0, Math.min(365, parseInt(rowEl.querySelector('.mh-hp-days').value, 10) || 14)),
        httpKeyword: rowEl.querySelector('.mh-hp-kw').value.trim(),
        jump: (() => {
          const jh = rowEl.querySelector('.mh-jump-host').value.trim();
          if (!jh) return null;
          return {
            host: jh,
            port: rowEl.querySelector('.mh-jump-port').value.trim(),
            username: rowEl.querySelector('.mh-jump-user').value.trim(),
            password: rowEl.querySelector('.mh-jump-pass').value
          };
        })()
      };
    }).filter(r => r.host);
    if (!rows.length) { toast('请至少填写一个管理地址'); return; }
    if (rows.some(r => !r.readOnly && !r.commands.length && !r.probeEnabled)) { toast('每个非「仅读取」的管理地址至少填写一条执行命令，或勾选「在线探测」仅探测'); return; }
    if (rows.some(r => r.protocol === 'ssh' && r.authMode === 'key' && !r.privateKey)) { toast('选了「私钥」认证的管理地址需粘贴或导入私钥（或改回密码认证）'); return; }
    const intervalSec = parseFloat(ov.querySelector('#monInterval').value);
    if (!Number.isFinite(intervalSec) || intervalSec < 1) { toast('循环间隔需 ≥ 1 秒'); return; }
    const cfg = {
      hosts: rows,
      intervalSec: Math.round(intervalSec),
      cmdDelayMs: Math.round((parseFloat(ov.querySelector('#monCmdDelay').value) || 0) * 1000)
    };
    const enabled = ov.querySelector('#monEnable').checked;
    const notify = ov.querySelector('#monNotify').checked;
    // 通知/托盘设置写盘失败会返回 {ok:false}：静默忽略会让用户以为已开启，重启后回默认
    if (bridge.setSettings) {
      let r = null;
      try { r = await bridge.setSettings(notify); } catch (e) { r = { ok: false, error: String((e && e.message) || e) }; }
      if (r && r.ok === false) { toast('保存通知设置失败：' + (r.error || '未知错误')); return; }
    }
    if (bridge.setTray) {
      let r = null;
      try { r = await bridge.setTray(ov.querySelector('#monTray').checked); } catch (e) { r = { ok: false, error: String((e && e.message) || e) }; }
      if (r && r.ok === false) { toast('保存托盘设置失败：' + (r.error || '未知错误')); return; }
    }
    // 维护窗口：勾选时校验时段格式后保存（保存失败不阻断监控配置）
    if (bridge.maintenanceSet) {
      const mwOn = ov.querySelector('#monMwOn').checked;
      const mwFrom = ov.querySelector('#monMwFrom').value;
      const mwTo = ov.querySelector('#monMwTo').value;
      if (mwOn && (!mwFrom || !mwTo)) { toast('维护窗口需填写起止时间（HH:MM）'); return; }
      try {
        const r = await bridge.maintenanceSet({ deviceId: id, window: { enabled: mwOn, from: mwFrom, to: mwTo } });
        if (r && r.ok === false) toast('维护窗口未保存：' + (r.error || '未知错误')); // 不阻断监控配置，但必须告知
      } catch (e) { toast('维护窗口未保存：' + String((e && e.message) || e)); }
    }
    close();
    await applyMonitor(id, cfg, enabled);
  };
  ov.querySelector('[data-act=cancel]').onclick = close;
  ov.querySelector('[data-act=save]').onclick = doSave;
  ov.querySelector('[data-act=logs]').onclick = async () => {
    try { await bridge.openLogs(id); }
    catch (e) { toast('无法打开日志目录'); }
  };
  ov.querySelector('[data-act=browse]').onclick = () => { close(); openMonitorLogs(id); };
  ov.querySelector('[data-act=bk]').onclick = () => { close(); openConfigBackups(id); };
  for (const sel of ['#monInterval', '#monCmdDelay']) {
    ov.querySelector(sel).addEventListener('keydown', (e) => { if (e.key === 'Enter') { e.preventDefault(); doSave(); } });
  }
  setTimeout(() => { if (document.body.contains(ov)) { const f = listEl.querySelector('.mh-host'); if (f) f.focus(); } }, 250);
}

TopoApp.features.monitorDialogs = { openBatchMonitor, openMonitorConfig };
Object.assign(TopoApp.fns, TopoApp.features.monitorDialogs);
})();
