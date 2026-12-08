// @ts-check
/* ============================================================
 * NetTopo app-net-services.js —— 内置网络服务 UI（TFTP / FTP / Syslog / Trap / NetFlow）
 * 阶段 2 从 app.js 抽出；依赖 app-core.js 的共享状态与晚绑定桥。
 * ============================================================ */
(function () {
'use strict';
const { U, $, state } = TopoApp.core;
// 仍留在 app.js 的公共函数：晚绑定，调用时再解析（见 app-core.js 的 late 代理）
const { toast } = TopoApp.late;

/* ================= 内置网络服务（TFTP / FTP / Syslog） ================= */
/** 按 IP 找设备：管理地址或任一接口 IP 命中即返回（网络服务收到的文件按来源 IP 归目录） */
function nodeBySvcIp(ip) {
  if (!ip) return null;
  for (const n of state.nodes) {
    try { if ((U.nodeMgmts(n) || []).some(m => m === ip)) return n; } catch (e) { /* ignore */ }
  }
  // 接口 IP 匹配：连线端点是节点 id 字符串，接口 IP 存于 aIp/bIp（l.a.node 并不存在）
  for (const l of state.links) {
    if (!l) continue;
    if (l.aIp === ip) return state.nodes.find(n => n.id === l.a) || null;
    if (l.bIp === ip) return state.nodes.find(n => n.id === l.b) || null;
  }
  return null;
}

const NSV_SEV = [
  { v: 'all', t: '全部级别' }, { v: 0, t: 'emerg 及以上' }, { v: 1, t: 'alert 及以上' }, { v: 2, t: 'crit 及以上' },
  { v: 3, t: 'err 及以上' }, { v: 4, t: 'warning 及以上' }, { v: 5, t: 'notice 及以上' }, { v: 6, t: 'info 及以上' }, { v: 7, t: 'debug（全部）' }
];
const NSV_SEV_NAME = ['emerg', 'alert', 'crit', 'err', 'warning', 'notice', 'info', 'debug'];
const NSV_SEV_CLS = ['s-emerg', 's-alert', 's-crit', 's-err', 's-warn', 's-note', 's-info', 's-dbg'];

function openNetServices() {
  if (!window.topoNetSvc || !window.topoNetSvc.getConfig) { toast('网络服务需要桌面版（Electron）环境'); return; }
  const root = $('#modalRoot');
  const ov = document.createElement('div');
  ov.className = 'overlay';
  ov.innerHTML = `
    <div class="modal nsv-dialog" role="dialog" style="width:1100px;height:86vh">
      <h3>网络服务（TFTP / FTP / Syslog / Trap / NetFlow）</h3>
      <div class="m-sub">在本机开启服务后，局域网设备可把<b>配置文件推送到本机</b>（TFTP / FTP）、<b>向本机发送 syslog 日志</b>、<b>把 SNMP Trap 告警上报到本机</b>、<b>把 NetFlow / IPFIX 流量记录导出到本机</b>；收到的文件可一键导入「配置备份库」（进入备份中心 / 合规检查体系）。全部数据仅保存在本机。</div>
      <div class="nsv-bindbar">
        <label>监听地址</label>
        <div class="nsv-binddd" id="nsvBindDd">
          <button type="button" class="tb nsv-bindbtn" id="nsvBindBtn" title="点击选择监听地址（可多选）">全部网卡</button>
          <div class="nsv-bindpanel hidden" id="nsvBindPanel"></div>
        </div>
        <span class="nsv-hint">五个服务共用，可多选（「全部网卡」与其余互斥，一个不选等同全部网卡）。TFTP / Syslog / Trap / NetFlow 无认证——多宿主机（同时连内网与 Wi-Fi/热点）建议只勾选受信网络的地址</span>
      </div>
      <div class="nsv-top">
        <div class="nsv-cards">
          <div class="nsv-card">
            <div class="nsv-card-h"><label class="nsv-sw"><input type="checkbox" id="nsvTftpOn"/>启用</label><b>TFTP 服务器</b><span class="nsv-dot" id="nsvTftpDot"></span></div>
            <div class="nsv-st" id="nsvTftpSt"></div>
            <div class="nsv-row"><label>端口</label><input type="number" id="nsvTftpPort" min="1" max="65535"/><span class="nsv-hint">标准 69</span></div>
            <div class="nsv-note">设备推配置最常用。同名文件直接覆盖（先落 .part 临时文件，失败不残留）。</div>
          </div>
          <div class="nsv-card">
            <div class="nsv-card-h"><label class="nsv-sw"><input type="checkbox" id="nsvFtpOn"/>启用</label><b>FTP 服务器</b><span class="nsv-dot" id="nsvFtpDot"></span></div>
            <div class="nsv-st" id="nsvFtpSt"></div>
            <div class="nsv-row"><label>端口</label><input type="number" id="nsvFtpPort" min="1" max="65535"/><span class="nsv-hint">标准 21</span></div>
            <div class="nsv-row"><label>用户名</label><input type="text" id="nsvFtpUser" maxlength="64" autocomplete="off"/></div>
            <div class="nsv-row"><label>密码</label><input type="text" id="nsvFtpPass" maxlength="64" autocomplete="off"/><span class="nsv-hint">设备侧 copy 命令使用；FTP 为明文协议，勿复用高权限口令</span></div>
            <div class="nsv-row"><label>被动端口</label><input type="text" id="nsvFtpPasv" placeholder="如 50000-50100，留空随机"/><label class="nsv-mini"><input type="checkbox" id="nsvFtpOverwrite"/>允许覆盖同名文件</label></div>
          </div>
          <div class="nsv-card">
            <div class="nsv-card-h"><label class="nsv-sw"><input type="checkbox" id="nsvSysOn"/>启用</label><b>Syslog 服务器</b><span class="nsv-dot" id="nsvSysDot"></span></div>
            <div class="nsv-st" id="nsvSysSt"></div>
            <div class="nsv-row"><label>端口</label><input type="number" id="nsvSysPort" min="1" max="65535"/><span class="nsv-hint">标准 514（UDP）</span></div>
            <div class="nsv-row"><label class="nsv-mini"><input type="checkbox" id="nsvSysTcp"/>同时监听 TCP（RFC 6587）</label></div>
            <div class="nsv-note">按来源主机 / 日期归档，支持级别过滤与关键字检索；超限自动限速丢弃并计数。</div>
            <div style="border-top:1px dashed var(--border);padding-top:6px;margin-top:auto">
              <div style="font-size:11px;color:var(--muted);margin-bottom:3px">日志告警（命中弹通知并记入事件时间线，受设备静默策略约束；同主机同规则 5 分钟冷却）</div>
              <div class="nsv-row"><label class="nsv-mini"><input type="checkbox" id="nsvSysAlertOn"/>启用</label>
                <select id="nsvSysAlertSev" style="flex:1;min-width:0">
                  <option value="off">不按级别（仅关键字）</option>
                  <option value="2">crit 及以上告警</option>
                  <option value="3" selected>err 及以上告警</option>
                  <option value="4">warning 及以上告警</option>
                  <option value="5">notice 及以上告警</option>
                </select></div>
              <div class="nsv-row"><label>关键字</label><input type="text" id="nsvSysAlertKw" placeholder="逗号分隔，如 down,attack（至多 16 个）" style="flex:1;min-width:0" spellcheck="false"/></div>
            </div>
          </div>
          <div class="nsv-card">
            <div class="nsv-card-h"><label class="nsv-sw"><input type="checkbox" id="nsvTrapOn"/>启用</label><b>SNMP Trap 接收</b><span class="nsv-dot" id="nsvTrapDot"></span></div>
            <div class="nsv-st" id="nsvTrapSt"></div>
            <div class="nsv-row"><label>端口</label><input type="number" id="nsvTrapPort" min="1" max="65535"/><span class="nsv-hint">标准 162（UDP）</span></div>
            <div class="nsv-row"><label>团体字</label><input type="text" id="nsvTrapCommunity" maxlength="128" placeholder="留空接收全部（如 public）" autocomplete="off" spellcheck="false"/></div>
            <div class="nsv-note">接收设备主动上报的告警（v1 / v2c / v3）：接口 Down/Up、重启、认证失败等；标准 Trap 弹通知（受静默策略约束），按来源 / 日期归档。填写团体字后仅接收匹配的 v1/v2c Trap（多个用逗号分隔）——v1/v2c 无源认证，建议填写以防伪造告警。</div>
            <div style="border-top:1px dashed var(--border);padding-top:6px;margin-top:auto">
              <div style="font-size:11px;color:var(--muted);margin-bottom:3px">SNMP v3 接收用户（USM，可选：v3 Trap 按此验签并解密）</div>
              <div class="nsv-row"><label>用户名</label><input type="text" id="nsvTrapV3User" maxlength="32" autocomplete="off" spellcheck="false"/></div>
              <div class="nsv-row"><label>认证</label>
                <select id="nsvTrapV3AP">${U.V3_AUTH_OPTIONS.map(o => '<option value="' + o.v + '">' + o.label + '</option>').join('')}</select>
                <input type="password" id="nsvTrapV3AK" placeholder="认证口令" autocomplete="new-password" style="flex:1;min-width:90px"/>
              </div>
              <div class="nsv-row"><label>加密</label>
                <select id="nsvTrapV3PP"><option value="aes">AES-128</option><option value="des">DES</option></select>
                <input type="password" id="nsvTrapV3PK" placeholder="加密口令" autocomplete="new-password" style="flex:1;min-width:90px"/>
              </div>
            </div>
          </div>
          <div class="nsv-card">
            <div class="nsv-card-h"><label class="nsv-sw"><input type="checkbox" id="nsvNfOn"/>启用</label><b>NetFlow / IPFIX 收集</b><span class="nsv-dot" id="nsvNfDot"></span></div>
            <div class="nsv-st" id="nsvNfSt"></div>
            <div class="nsv-row"><label>端口</label><input type="number" id="nsvNfPort" min="1" max="65535"/><span class="nsv-hint">常用 9995（UDP）</span></div>
            <div class="nsv-row"><label>限速</label><input type="number" id="nsvNfPps" min="1" max="100000"/><span class="nsv-hint">包/秒，超出丢弃</span></div>
            <div class="nsv-note">接收设备导出的流量记录（v5 / v9 / IPFIX）：回答「这条链路上的流量是谁发给谁」——接口流量采集只有接口级速率，这里是会话级视图。流数据在内存保留（明细 5000 条 + 会话聚合），重启即清；不落盘。</div>
          </div>
        </div>
        <div class="nsv-aside">
          <div class="nsv-h">本机地址（设备侧指向）</div>
          <div class="nsv-ips" id="nsvIps"></div>
          <div class="nsv-h">设备侧命令示例</div>
          <pre class="nsv-cmd" id="nsvCmd"></pre>
          <div class="nsv-note">如设备连不通：检查本机防火墙是否放行对应端口；Linux 特权端口（69/21/514）需 root 或改用高位端口。</div>
        </div>
      </div>
      <div class="nsv-tabs">
        <button type="button" class="mc-tab on" data-pane="files">接收文件（TFTP / FTP）</button>
        <button type="button" class="mc-tab" data-pane="syslog">Syslog 日志</button>
        <button type="button" class="mc-tab" data-pane="trap">SNMP Trap</button>
        <button type="button" class="mc-tab" data-pane="netflow">NetFlow 流量</button>
        <span class="nsv-tabs-sp"></span>
        <button type="button" class="tb nsv-mini-btn" data-act="openfiles">打开文件目录</button>
        <button type="button" class="tb nsv-mini-btn" data-act="opensys">打开日志目录</button>
        <button type="button" class="tb nsv-mini-btn" data-act="opentrap">打开 Trap 目录</button>
        <button type="button" class="tb nsv-mini-btn" data-act="refresh">刷新</button>
      </div>
      <div class="nsv-pane" data-pane="files">
        <div class="nsv-files" id="nsvFiles"></div>
      </div>
      <div class="nsv-pane" data-pane="syslog" hidden>
        <div class="nsv-logbar">
          <select id="nsvLogSev">${NSV_SEV.map(s => '<option value="' + s.v + '">' + s.t + '</option>').join('')}</select>
          <input type="text" id="nsvLogHost" placeholder="按来源主机过滤…"/>
          <label class="nsv-mini"><input type="checkbox" id="nsvLogPause"/>暂停滚动</label>
          <span class="nsv-tabs-sp"></span>
          <input type="text" id="nsvLogKw" placeholder="检索历史日志关键字…"/>
          <button type="button" class="tb nsv-mini-btn" id="nsvLogSearch">检索</button>
          <span class="nsv-logcnt" id="nsvLogCnt"></span>
        </div>
        <div class="nsv-log" id="nsvLog"></div>
      </div>
      <div class="nsv-pane" data-pane="trap" hidden>
        <div class="nsv-logbar">
          <input type="text" id="nsvTrapHost" placeholder="按来源地址过滤…"/>
          <label class="nsv-mini"><input type="checkbox" id="nsvTrapPause"/>暂停滚动</label>
          <span class="nsv-tabs-sp"></span>
          <span class="nsv-logcnt" id="nsvTrapCnt"></span>
        </div>
        <div class="nsv-log" id="nsvTrapList"></div>
      </div>
      <div class="nsv-pane" data-pane="netflow" hidden>
        <div class="nsv-logbar">
          <label class="nsv-mini"><input type="checkbox" id="nsvNfModeSess" checked/>会话 TopN（按流量排序）</label>
          <input type="text" id="nsvNfKw" placeholder="过滤：地址 / 端口 / 协议 / 来源…" style="min-width:180px"/>
          <label class="nsv-mini"><input type="checkbox" id="nsvNfPause"/>暂停刷新</label>
          <span class="nsv-tabs-sp"></span>
          <button type="button" class="tb nsv-mini-btn" id="nsvNfHourly" title="跨重启的小时级会话快照（每小时把会话 TopN 落盘一行，保留 30 天）——回答「昨天的大流量会话是谁」；内存明细重启即清，快照不丢">小时快照</button>
          <button type="button" class="tb nsv-mini-btn" id="nsvNfCsv">导出 CSV</button>
          <button type="button" class="tb nsv-mini-btn" id="nsvNfClear">清空</button>
          <span class="nsv-logcnt" id="nsvNfCnt"></span>
        </div>
        <div class="nsv-log" id="nsvNfList"></div>
      </div>
      <div class="m-actions">
        <button type="button" class="tb" data-act="defaults">恢复默认</button>
        <button type="button" class="tb primary" data-act="apply">保存并应用</button>
        <button type="button" class="tb" data-act="close">关闭</button>
      </div>
    </div>`;
  root.appendChild(ov);
  ov.tabIndex = -1; ov.focus();
  const close = () => {
    clearInterval(pollTimer);
    while (nsvOffs.length) { try { nsvOffs.pop()(); } catch (e) { /* ignore */ } } // 注销 ipc 订阅
    ov.remove();
  };
  ov.addEventListener('pointerdown', (e) => { if (e.target === ov) close(); });
  ov.addEventListener('keydown', (e) => {
    if (e.key === 'Escape') {
      e.stopPropagation();
      // 下拉面板先收起：Escape 只关面板，再按一次才关弹窗
      if (bindPanelOpen()) { closeBindPanel(); return; }
      close();
    }
  });
  ov.querySelector('[data-act=close]').onclick = close;
  ov.querySelector('[data-act=refresh]').onclick = () => { loadFiles(); refreshTail(true); };
  // 监听地址下拉多选：「全部网卡」与具体地址互斥（勾全部即清其余，勾任一具体地址即取消全部）
  const bindDd = ov.querySelector('#nsvBindDd'), bindBtn = ov.querySelector('#nsvBindBtn'), bindPanel = ov.querySelector('#nsvBindPanel');
  const bindPanelOpen = () => !bindPanel.classList.contains('hidden');
  const closeBindPanel = () => { bindPanel.classList.add('hidden'); bindDd.classList.remove('open'); };
  bindBtn.onclick = () => {
    if (bindPanelOpen()) { closeBindPanel(); return; }
    bindPanel.classList.remove('hidden');
    bindDd.classList.add('open');
    // 面板绝对定位在按钮正下方（.nsv-binddd 为定位上下文，offsetTop 即按钮在其中的纵偏移）
    bindPanel.style.left = '0';
    bindPanel.style.top = (bindBtn.offsetTop + bindBtn.offsetHeight + 4) + 'px';
  };
  // 面板外点击即收起（弹窗内其它区域/其它控件）；注销监听在 nsvOffs 声明处统一登记（声明在后，此处只挂监听）
  // closest 需判存在：合成事件的 target 可能是 document（真实点击恒为元素）
  const bindOutside = (e) => { if (bindPanelOpen() && e.target.closest && !e.target.closest('#nsvBindDd')) closeBindPanel(); };
  document.addEventListener('pointerdown', bindOutside, true);
  bindPanel.addEventListener('change', (e) => {
    const cb = e.target;
    if (!cb || cb.type !== 'checkbox') return;
    const boxes = [...bindPanel.querySelectorAll('input[type=checkbox]')];
    const allCb = boxes.find((b) => b.value === '0.0.0.0');
    if (cb === allCb && cb.checked) {
      for (const b of boxes) { if (b !== allCb) b.checked = false; }
    } else if (cb !== allCb && cb.checked && allCb) {
      allCb.checked = false;
    }
    for (const b of boxes) { const lab = b.closest('.nsv-opt'); if (lab) lab.classList.toggle('on', b.checked); }
    updateBindBtnLabel();
  });

  /* ---------- 服务状态与配置回填 ---------- */
  let st = null;   // netsvc status
  let ips = [];
  let secretSet = {}; // 主进程回的「机密是否已设置」（已存口令不回显，留空=保持原值）
  const dotFor = (el, s) => {
    el.className = 'nsv-dot ' + (s.error ? 'err' : (s.running ? 'ok' : ''));
    el.title = s.error || '';
  };
  const stText = (s) => s.error ? ('错误：' + s.error)
    : (s.running ? '运行中 :' + s.port + (s.cfgPort !== s.port ? '（配置 ' + s.cfgPort + '）' : '')
      + ((Array.isArray(st.listen) && st.listen.length && !(st.listen.length === 1 && st.listen[0] === '0.0.0.0')) ? ' @' + st.listen.join('、') : '') : '已停止');
  function renderStatus() {
    if (!st) return;
    const lst = Array.isArray(st.listen) ? st.listen : [];
    const bindTag = (lst.length && !(lst.length === 1 && lst[0] === '0.0.0.0')) ? ' @' + lst.join('、') : '';
    dotFor(ov.querySelector('#nsvTftpDot'), st.tftp); ov.querySelector('#nsvTftpSt').textContent = stText(st.tftp);
    dotFor(ov.querySelector('#nsvFtpDot'), st.ftp); ov.querySelector('#nsvFtpSt').textContent = stText(st.ftp);
    dotFor(ov.querySelector('#nsvSysDot'), st.syslog); ov.querySelector('#nsvSysSt').textContent = st.syslog.running
      ? ('运行中 :' + st.syslog.port + (st.syslog.tcp ? '（UDP+TCP）' : '（UDP）') + bindTag) : (st.syslog.error ? '错误：' + st.syslog.error : '已停止');
    dotFor(ov.querySelector('#nsvTrapDot'), st.trap); ov.querySelector('#nsvTrapSt').textContent = st.trap.running
      ? ('运行中 :' + st.trap.port + '（UDP）' + bindTag + (st.trap.rxPackets ? ' · 已收 ' + st.trap.rxPackets + ' 包' : '')
        + (st.trap.communityGuard ? ' · 团体字白名单' + (st.trap.communityReject ? '（已拒 ' + st.trap.communityReject + '）' : '') : ''))
      : (st.trap.error ? '错误：' + st.trap.error : '已停止');
    if (st.netflow) {
      dotFor(ov.querySelector('#nsvNfDot'), st.netflow);
      const nfs = st.netflow.stats || {};
      ov.querySelector('#nsvNfSt').textContent = st.netflow.running
        ? ('运行中 :' + st.netflow.port + '（UDP）' + bindTag + (nfs.flows ? ' · 已收 ' + nfs.flows + ' 条流记录' : '') + (nfs.badPkts ? ' · 畸形包 ' + nfs.badPkts : ''))
        : (st.netflow.error ? '错误：' + st.netflow.error : '已停止');
    }
    ov.querySelector('#nsvLogCnt').textContent = (st.syslog.rxMsgs
      ? ('已收 ' + st.syslog.rxMsgs + ' 条' + (st.syslog.dropped ? ' · 限速丢弃 ' + st.syslog.dropped : ''))
      : '') + (st.syslog.alerts ? (st.syslog.rxMsgs ? ' · ' : '') + '告警 ' + st.syslog.alerts + ' 条' : '');
  }
  /** 渲染监听地址下拉多选面板：候选 = 全部网卡 + 本机各 IPv4（含回环）；
   *  已保存但当前不在本机的地址仍列出（标「已不在本机」），接口恢复后重新应用即生效。
   *  按钮文案反映当前选择：全部网卡 / 仅 <IP> / 已选 N 个地址（明细进 title） */
  function updateBindBtnLabel() {
    const boxes = [...bindPanel.querySelectorAll('input[type=checkbox]')];
    const checked = boxes.filter((b) => b.checked).map((b) => b.value);
    const all = !checked.length || checked.indexOf('0.0.0.0') >= 0;
    bindBtn.textContent = all ? '全部网卡' : (checked.length === 1 ? ('仅 ' + checked[0]) : ('已选 ' + checked.length + ' 个地址'));
    bindBtn.title = all ? '点击选择监听地址（可多选）' : ('当前监听：' + checked.join('、'));
  }
  function renderBindChips(saved) {
    const savedSet = new Set((Array.isArray(saved) ? saved : []).map(String));
    const all = savedSet.has('0.0.0.0') || !savedSet.size;
    const seen = new Set(['127.0.0.1']);
    /** @type {any[]} 监听地址候选（含「全部网卡」与已失效地址） */
    const items = [
      { ip: '0.0.0.0', label: '全部网卡', sub: '默认，局域网设备可达', isAll: true },
      { ip: '127.0.0.1', label: '127.0.0.1', sub: '本机回环（仅本机可连）' }
    ];
    for (const ip of (ips || [])) {
      if (!ip || ip === '127.0.0.1' || ip === '0.0.0.0' || seen.has(ip)) continue;
      seen.add(ip);
      items.push({ ip, label: ip, sub: '本机地址' });
    }
    for (const ip of savedSet) {
      if (ip === '0.0.0.0' || seen.has(ip)) continue;
      seen.add(ip);
      items.push({ ip, label: ip, sub: '已不在本机（接口恢复后重新应用生效）', dead: true });
    }
    bindPanel.innerHTML = items.map((it) => {
      const on = it.isAll ? all : (!all && savedSet.has(it.ip));
      return '<label class="nsv-opt' + (on ? ' on' : '') + (it.dead ? ' dead' : '') + '">'
        + '<input type="checkbox" value="' + U.escHtml(it.ip) + '"' + (on ? ' checked' : '') + '/>'
        + '<span class="nsv-opt-tx"><b>' + U.escHtml(it.label) + '</b><i>' + U.escHtml(it.sub || '') + '</i></span></label>';
    }).join('');
    updateBindBtnLabel();
  }
  function fillForm(cfg) {
    // 监听地址（五服务共用，可多选本机地址）：先渲染下拉面板再回填表单（依赖 loadCfg 已更新的 ips）
    renderBindChips(Array.isArray(cfg && cfg.listen) ? cfg.listen : ['0.0.0.0']);
    ov.querySelector('#nsvTftpOn').checked = !!cfg.tftp.enabled;
    ov.querySelector('#nsvTftpPort').value = cfg.tftp.port;
    ov.querySelector('#nsvFtpOn').checked = !!cfg.ftp.enabled;
    ov.querySelector('#nsvFtpPort').value = cfg.ftp.port;
    ov.querySelector('#nsvFtpUser').value = cfg.ftp.username;
    // 已存口令不回显（主进程只回「是否已设置」）：留空保存 = 保持原值
    const ss = (cfg && cfg._secretSet) || {};
    secretSet = ss;
    const fpEl = ov.querySelector('#nsvFtpPass');
    fpEl.value = cfg.ftp.password || '';
    fpEl.placeholder = ss.ftpPassword ? '已设置（留空保持不变）' : '设备侧 copy 口令';
    ov.querySelector('#nsvFtpPasv').value = cfg.ftp.pasvMax ? (cfg.ftp.pasvMin + '-' + cfg.ftp.pasvMax) : '';
    ov.querySelector('#nsvFtpOverwrite').checked = cfg.ftp.overwrite !== false;
    ov.querySelector('#nsvSysOn').checked = !!cfg.syslog.enabled;
    ov.querySelector('#nsvSysPort').value = cfg.syslog.port;
    ov.querySelector('#nsvSysTcp').checked = !!cfg.syslog.tcp;
    const sa = cfg.syslog.alert || {};
    ov.querySelector('#nsvSysAlertOn').checked = !!sa.enabled;
    ov.querySelector('#nsvSysAlertSev').value = (sa.severity == null ? 'off' : String(sa.severity));
    if (ov.querySelector('#nsvSysAlertSev').selectedIndex < 0) ov.querySelector('#nsvSysAlertSev').value = '3';
    ov.querySelector('#nsvSysAlertKw').value = (sa.keywords || []).join(',');
    ov.querySelector('#nsvTrapOn').checked = !!cfg.trap.enabled;
    ov.querySelector('#nsvTrapPort').value = cfg.trap.port;
    ov.querySelector('#nsvTrapCommunity').value = cfg.trap.community || '';
    const tv3 = (cfg.trap && cfg.trap.v3) || {};
    ov.querySelector('#nsvTrapV3User').value = tv3.user || '';
    ov.querySelector('#nsvTrapV3AP').value = U.V3_AUTH_PROTOS.indexOf(tv3.authProto) >= 0 ? tv3.authProto : 'sha';
    const akEl = ov.querySelector('#nsvTrapV3AK');
    akEl.value = tv3.authPass || '';
    akEl.placeholder = ss.v3AuthPass ? '已设置（留空保持不变）' : '认证口令';
    ov.querySelector('#nsvTrapV3PP').value = tv3.privProto === 'des' ? 'des' : 'aes';
    const pkEl = ov.querySelector('#nsvTrapV3PK');
    pkEl.value = tv3.privPass || '';
    pkEl.placeholder = ss.v3PrivPass ? '已设置（留空保持不变）' : '加密口令';
    const nf = cfg.netflow || {};
    ov.querySelector('#nsvNfOn').checked = !!nf.enabled;
    ov.querySelector('#nsvNfPort').value = nf.port || 9995;
    ov.querySelector('#nsvNfPps').value = nf.maxPps || 500;
  }
  function readForm() {
    const pasv = String(ov.querySelector('#nsvFtpPasv').value || '').match(/^(\d+)\s*-\s*(\d+)$/);
    // 监听地址多选（下拉面板）：勾了任一具体地址即按勾选集合保存；「全部网卡」或一个未勾都等同全部网卡
    const bindSel = [...ov.querySelectorAll('#nsvBindPanel input[type=checkbox]:checked')].map((b) => b.value)
      .filter((v) => v !== '0.0.0.0');
    return {
      listen: bindSel.length ? bindSel : ['0.0.0.0'],
      tftp: { enabled: ov.querySelector('#nsvTftpOn').checked, port: parseInt(ov.querySelector('#nsvTftpPort').value, 10) || 69 },
      ftp: {
        enabled: ov.querySelector('#nsvFtpOn').checked,
        port: parseInt(ov.querySelector('#nsvFtpPort').value, 10) || 21,
        username: ov.querySelector('#nsvFtpUser').value.trim() || 'nettopo',
        password: ov.querySelector('#nsvFtpPass').value,
        pasvMin: pasv ? parseInt(pasv[1], 10) : 0,
        pasvMax: pasv ? parseInt(pasv[2], 10) : 0,
        overwrite: ov.querySelector('#nsvFtpOverwrite').checked
      },
      syslog: {
        enabled: ov.querySelector('#nsvSysOn').checked,
        port: parseInt(ov.querySelector('#nsvSysPort').value, 10) || 514,
        tcp: ov.querySelector('#nsvSysTcp').checked,
        alert: {
          enabled: ov.querySelector('#nsvSysAlertOn').checked,
          severity: ov.querySelector('#nsvSysAlertSev').value === 'off' ? null : parseInt(ov.querySelector('#nsvSysAlertSev').value, 10),
          keywords: String(ov.querySelector('#nsvSysAlertKw').value || '').split(/[,，;；\n]+/).map(s => s.trim()).filter(Boolean),
          cooldownSec: 300
        }
      },
      trap: {
        enabled: ov.querySelector('#nsvTrapOn').checked,
        port: parseInt(ov.querySelector('#nsvTrapPort').value, 10) || 162,
        community: ov.querySelector('#nsvTrapCommunity').value.trim(),
        v3: {
          user: ov.querySelector('#nsvTrapV3User').value.trim(),
          authProto: ov.querySelector('#nsvTrapV3AP').value,
          authPass: ov.querySelector('#nsvTrapV3AK').value,
          privProto: ov.querySelector('#nsvTrapV3PP').value,
          privPass: ov.querySelector('#nsvTrapV3PK').value
        }
      },
      netflow: {
        enabled: ov.querySelector('#nsvNfOn').checked,
        port: parseInt(ov.querySelector('#nsvNfPort').value, 10) || 9995,
        maxPps: Math.max(1, Math.min(100000, parseInt(ov.querySelector('#nsvNfPps').value, 10) || 500))
      }
    };
  }
  async function loadCfg() {
    try {
      const r = await window.topoNetSvc.getConfig();
      if (!r || !r.ok || !ov.isConnected) return;
      st = r.status;
      ips = r.ips || [];
      fillForm(r.cfg);   // 依赖 ips（监听地址 chips 的候选来自本机地址列表）
      renderStatus();
      ov.querySelector('#nsvIps').innerHTML = ips.length
        ? ips.map(i => '<span class="nsv-ip" data-ip="' + U.escHtml(i) + '" title="点击复制">' + U.escHtml(i) + '</span>').join('')
        : '<span class="nsv-ip none">未检测到（未联网亦可使用本机回环地址 127.0.0.1 调试）</span>';
      ov.querySelector('#nsvCmd').textContent = buildCmdExample(ips[0] || '192.168.1.10');
      ov.querySelectorAll('.nsv-ip[data-ip]').forEach(el => {
        el.onclick = () => {
          const ip = el.dataset.ip;
          ov.querySelector('#nsvCmd').textContent = buildCmdExample(ip);
          // writeText 返回 Promise：权限被拒/非安全上下文是异步 reject，同步 try/catch 捕不到
          if (navigator.clipboard && navigator.clipboard.writeText) {
            navigator.clipboard.writeText(ip)
              .then(() => toast('已复制 ' + ip + '，命令示例已同步'))
              .catch(() => toast('命令示例已切换为 ' + ip));
          } else toast('命令示例已切换为 ' + ip);
        };
      });
    } catch (e) { /* ignore */ }
  }
  /** 随机 FTP 口令（16 位无易混淆字符）：优先 crypto.getRandomValues */
  function randomFtpPassword() {
    const chars = 'ABCDEFGHJKLMNPQRSTUVWXYZabcdefghjkmnpqrstuvwxyz23456789';
    const rnd = new Uint32Array(16);
    if (window.crypto && crypto.getRandomValues) crypto.getRandomValues(rnd);
    else for (let i = 0; i < rnd.length; i++) rnd[i] = Math.floor(Math.random() * 0x100000000);
    let s = '';
    for (const v of rnd) s += chars[v % chars.length];
    return s;
  }
  function buildCmdExample(ip) {
    const comm = ov.querySelector('#nsvTrapCommunity').value.trim().split(/[,，;；\n]+/)[0] || 'public';
    return [
      '# 思科：推送配置到 TFTP / FTP',
      'copy running-config tftp://' + ip + '/r1.cfg',
      'copy running-config ftp://' + (ov.querySelector('#nsvFtpUser').value.trim() || 'nettopo') + '@' + ip + '/r1.cfg',
      '',
      '# 华为 / H3C：推送配置到 TFTP',
      'tftp ' + ip + ' put vrpcfg.zip',
      '',
      '# 日志发送到本机 Syslog（华为/H3C：info-center；思科：logging）',
      'info-center loghost ' + ip,
      'logging host ' + ip,
      '',
      '# Trap 上报到本机（华为，需开启 snmp-agent）',
      'snmp-agent target-host trap address udp-domain ' + ip + ' params securityname ' + comm,
      'snmp-agent trap enable',
      '# H3C 同华为；思科：',
      'snmp-server host ' + ip + ' ' + comm,
      'snmp-server enable traps',
      '',
      '# NetFlow / IPFIX 导出到本机（端口 ' + (parseInt(ov.querySelector('#nsvNfPort').value, 10) || 9995) + '）',
      '# 华为 / H3C（NetStream，接口视图下采样）：',
      'ip netstream export host ' + ip + ' ' + (parseInt(ov.querySelector('#nsvNfPort').value, 10) || 9995),
      'ip netstream export version 9',
      '# 思科（接口视图 ip flow ingress / egress）：',
      'ip flow-export destination ' + ip + ' ' + (parseInt(ov.querySelector('#nsvNfPort').value, 10) || 9995),
      'ip flow-export version 9',
      '# Linux 主机可用 softflowd / fprobe 导出'
    ].join('\n');
  }
  ov.querySelector('[data-act=apply]').onclick = async () => {
    const btn = ov.querySelector('[data-act=apply]');
    btn.disabled = true;
    try {
      const form = readForm();
      // 默认口令防线：FTP 面向全网段监听，开启服务仍用默认口令 nettopo（或空）时自动生成随机口令并回填表单。
      // 已存口令（面板留空）不能当默认口令处理，否则每次保存都会换一个随机口令，设备侧 copy 随即失效
      if (form.ftp.enabled && !secretSet.ftpPassword && (!form.ftp.password || form.ftp.password === 'nettopo')) {
        form.ftp.password = randomFtpPassword();
        ov.querySelector('#nsvFtpPass').value = form.ftp.password;
        toast('FTP 已自动生成随机口令，请在设备侧 copy 命令中使用新口令');
      }
      // SNMP v3 用户名必须与认证口令成对：只填用户名会被解析层静默降级为 noAuth，
      // 同网段任意主机即可伪造（含空用户名的）明文 Trap 进系统通知与事件时间线（主进程也会校验）
      if (form.trap.v3.user && !form.trap.v3.authPass && !secretSet.v3AuthPass) {
        toast('SNMP v3 已填用户名但未填认证口令：请补全认证口令，或清空用户名');
        btn.disabled = false;   // 提前返回必须自己复位按钮，否则「保存并应用」会永久置灰
        return;
      }
      const r = await window.topoNetSvc.setConfig(form);
      if (r && r.ok) {
        st = r.status;
        renderStatus();
        // 服务端兜底可能把默认/空口令替换为随机口令（旧版本带弱口令运行、或前端未拦住的路径）：
        // 回填表单并提示，避免面板显示与实际生效口令不一致。已存口令不回显，只有新生成的随机口令
        // 经 _generatedFtpPassword 一次性下发（设备侧 copy 命令必须用到）
        if (r.ftpPasswordChanged && r.cfg && r.cfg._generatedFtpPassword) {
          ov.querySelector('#nsvFtpPass').value = r.cfg._generatedFtpPassword;
          toast('FTP 默认口令已由服务端替换为随机口令，请更新设备侧的 copy 命令');
        }
        const parts = [];
        for (const [k, nm] of [['tftp', 'TFTP'], ['ftp', 'FTP'], ['syslog', 'Syslog'], ['trap', 'Trap'], ['netflow', 'NetFlow']]) {
          const s = r.status[k];
          parts.push(nm + (s.error ? '错误' : (s.running ? ':' + s.port : '已停止')));
        }
        toast('已保存并应用：' + parts.join(' · '));
      } else toast((r && r.error) || '应用失败');
    } catch (e) { toast('应用失败'); }
    btn.disabled = false;
  };
  ov.querySelector('[data-act=defaults]').onclick = async () => {
    fillForm({ listen: ['0.0.0.0'], tftp: { enabled: false, port: 69 }, ftp: { enabled: false, port: 21, username: 'nettopo', password: 'nettopo', pasvMin: 0, pasvMax: 0, overwrite: true }, syslog: { enabled: false, port: 514, tcp: false, alert: { enabled: false, severity: 3, keywords: [], cooldownSec: 300 } }, trap: { enabled: false, port: 162, community: '', v3: { user: '', authProto: 'sha', authPass: '', privProto: 'aes', privPass: '' } }, netflow: { enabled: false, port: 9995, maxPps: 500 } });
    ov.querySelector('#nsvCmd').textContent = buildCmdExample(ips[0] || '192.168.1.10');
    toast('已恢复默认值（尚未保存，请点「保存并应用」）');
  };
  ov.querySelector('[data-act=openfiles]').onclick = () => { window.topoNetSvc.openFolder('tftp').catch(() => {}); };
  ov.querySelector('[data-act=opensys]').onclick = () => { window.topoNetSvc.openFolder('syslog').catch(() => {}); };
  ov.querySelector('[data-act=opentrap]').onclick = () => { window.topoNetSvc.openFolder('trap').catch(() => {}); };

  /* ---------- 接收文件表 ---------- */
  async function loadFiles() {
    const el = ov.querySelector('#nsvFiles');
    let items = [];
    try {
      const r = await window.topoNetSvc.files();
      items = (r && r.ok && Array.isArray(r.items)) ? r.items : [];
    } catch (e) { /* ignore */ }
    if (!items.length) {
      el.innerHTML = '<div class="nsv-empty">尚未收到文件：在设备上执行 copy running-config tftp://<本机地址>/<文件名> 后，文件会出现在这里（按来源 IP 分目录）</div>';
      return;
    }
    el.innerHTML = '<div class="nsv-fh"><span>时间</span><span>服务</span><span>来源</span><span>文件名</span><span>大小</span><span></span></div>' +
      items.map((f, i) => {
        const dev = nodeBySvcIp(f.ip);
        return '<div class="nsv-fr" data-i="' + i + '">' +
          '<span>' + U.fmtDateTime(new Date(f.time)) + '</span>' +
          '<span><b class="nsv-badge ' + U.escHtml(f.svc) + '">' + (f.svc === 'tftp' ? 'TFTP' : 'FTP') + '</b></span>' +
          '<span title="' + U.escHtml(dev ? '已匹配设备：' + dev.name : '未匹配到拓扑设备') + '">' + U.escHtml(f.ip || '—') + (dev ? ' ⇢ ' + U.escHtml(dev.name) : '') + '</span>' +
          '<span class="nm" title="' + U.escHtml(f.name) + '">' + U.escHtml(f.name) + '</span>' +
          '<span>' + U.fmtSize(f.size) + '</span>' +
          '<span class="ops"><button type="button" class="tb nsv-mini-btn" data-op="view">查看</button><button type="button" class="tb nsv-mini-btn" data-op="imp">导入备份</button><button type="button" class="tb nsv-mini-btn" data-op="del">删除</button></span>' +
          '</div>';
      }).join('');
    el.querySelectorAll('.nsv-fr .ops button').forEach(btn => {
      btn.onclick = () => {
        const f = items[parseInt(btn.closest('.nsv-fr').dataset.i, 10)];
        const op = btn.dataset.op;
        if (op === 'view') viewSvcFile(f);
        else if (op === 'imp') importSvcFile(f);
        else if (op === 'del') delSvcFile(f);
      };
    });
  }
  function viewSvcFile(f) {
    window.topoNetSvc.fileRead(f).then((r) => {
      const v = document.createElement('div');
      v.className = 'overlay';
      v.innerHTML = '<div class="modal" role="dialog" style="width:820px;height:76vh">' +
        '<h3>' + U.escHtml(f.name) + '</h3>' +
        '<div class="m-sub">' + (f.svc === 'tftp' ? 'TFTP' : 'FTP') + ' 收到 · 来源 ' + U.escHtml(f.ip || '—') + ' · ' + U.fmtSize(f.size) + '</div>' +
        '<pre class="nsv-view" spellcheck="false">' + (r && r.ok ? U.escHtml(r.content) : '（读取失败：' + U.escHtml((r && r.error) || '未知错误') + '）') + '</pre>' +
        '<div class="m-actions"><button type="button" class="tb" data-act="close">关闭</button></div></div>';
      $('#modalRoot').appendChild(v);
      v.tabIndex = -1; v.focus();
      const vc = () => v.remove();
      v.addEventListener('pointerdown', (e) => { if (e.target === v) vc(); });
      v.addEventListener('keydown', (e) => { if (e.key === 'Escape') { e.stopPropagation(); vc(); } });
      v.querySelector('[data-act=close]').onclick = vc;
    }).catch(() => toast('读取失败'));
  }
  function importSvcFile(f) {
    const hit = nodeBySvcIp(f.ip);
    const v = document.createElement('div');
    v.className = 'overlay';
    const opts = state.nodes.map(n => {
      const mg = U.nodeMgmts(n);
      const selIp = (n === hit) ? (f.ip || mg[0] || '') : (mg[0] || '');
      return '<option value="' + U.escHtml(n.id) + '"' + (n === hit ? ' selected' : '') + (selIp ? ' data-ip="' + U.escHtml(selIp) + '"' : '') + '>' + U.escHtml(n.name) + (mg.length ? '（' + U.escHtml(mg[0]) + '）' : '（无管理地址）') + '</option>';
    }).join('');
    v.innerHTML = '<div class="modal" role="dialog" style="width:460px">' +
      '<h3>导入配置备份库</h3>' +
      '<div class="m-sub">把 ' + U.escHtml(f.name) + '（来源 ' + U.escHtml(f.ip || '—') + '）保存为设备的配置备份：可在「监控 ▾ 配置与日志 ▸ 配置备份…」浏览 / 对比 / 合规检查。</div>' +
      '<div class="frow"><label>设备</label><select id="nsvImpDev">' + (opts || '<option value="">（画布中没有设备）</option>') + '</select></div>' +
      '<div class="frow"><label>归属地址</label><input type="text" id="nsvImpHost" value="' + U.escHtml(f.ip || '') + '"/></div>' +
      '<div class="m-actions"><button type="button" class="tb" data-act="cancel">取消</button><button type="button" class="tb primary" data-act="ok">导入</button></div></div>';
    $('#modalRoot').appendChild(v);
    v.tabIndex = -1; v.focus();
    const vc = () => v.remove();
    v.addEventListener('pointerdown', (e) => { if (e.target === v) vc(); });
    v.addEventListener('keydown', (e) => { if (e.key === 'Escape') { e.stopPropagation(); vc(); } });
    v.querySelector('[data-act=cancel]').onclick = vc;
    const devSel = v.querySelector('#nsvImpDev');
    const hostIn = v.querySelector('#nsvImpHost');
    devSel.onchange = () => {
      const o = devSel.selectedOptions[0];
      if (o && o.dataset.ip && !hostIn.value.trim()) hostIn.value = o.dataset.ip;
    };
    v.querySelector('[data-act=ok]').onclick = async () => {
      const node = state.nodes.find(n => n.id === devSel.value);
      if (!node) { toast('请选择设备'); return; }
      const r = await window.topoNetSvc.importBackup({ svc: f.svc, ip: f.ip, name: f.name, device: node.name, host: hostIn.value.trim() || f.ip || '' });
      if (r && r.ok) { toast('已导入备份库：' + node.name + ' @ ' + (hostIn.value.trim() || f.ip) + ' → ' + (r.name || '')); vc(); }
      else toast((r && r.error) || '导入失败');
    };
    setTimeout(() => { if (document.body.contains(v)) devSel.focus(); }, 150);
  }
  async function delSvcFile(f) {
    const r = await window.topoNetSvc.fileDelete(f);
    if (r && r.ok) { toast('已删除 ' + f.name); loadFiles(); }
    else toast((r && r.error) || '删除失败');
  }

  /* ---------- Syslog 实时视图 / 检索 ---------- */
  let lastSeq = 0, paused = false, searchMode = false;
  const logEl = ov.querySelector('#nsvLog');
  ov.querySelector('#nsvLogPause').addEventListener('change', (e) => { paused = e.target.checked; });
  async function refreshTail(reset) {
    if (reset) searchMode = false;
    if (searchMode && !reset) return;
    if (paused && !reset) return;
    try {
      const r = await window.topoNetSvc.syslogTail(reset ? 0 : lastSeq);
      if (!r || !ov.isConnected) return;
      lastSeq = r.last;
      if (reset) { logEl.innerHTML = ''; appendLog(r.msgs || [], true); return; }
      appendLog(r.msgs || [], false);
    } catch (e) { /* ignore */ }
  }
  function appendLog(msgs, replaceAll) {
    if (replaceAll) logEl.innerHTML = '';
    if (!msgs.length && !replaceAll) return;
    const sevSel = ov.querySelector('#nsvLogSev').value;
    const sevMax = sevSel === 'all' ? 7 : parseInt(sevSel, 10);
    const hostF = String(ov.querySelector('#nsvLogHost').value || '').trim().toLowerCase();
    const html = [];
    for (const m of msgs) {
      // severity 是 3 位字段（合法 0-7）：畸形包越界值按不显示处理，防查表出 undefined 样式
      if (m.severity != null && !(m.severity >= 0 && m.severity <= 7 && m.severity <= sevMax)) continue;
      if (hostF && String(m.host || '').toLowerCase().indexOf(hostF) < 0) continue;
      const d = new Date(m.ts);
      const hitTitle = m.alert ? (' title="日志告警：命中「' + U.escHtml((m.alert.matched || []).join('、') || '级别阈值') + '」"') : '';
      html.push('<div class="nsv-lg ' + (m.alert ? 's-hit ' : '') + (m.severity != null ? (NSV_SEV_CLS[m.severity] || '') : '') + '"' + hitTitle + '>' +
        '<span class="t">' + pad2s(d.getHours()) + ':' + pad2s(d.getMinutes()) + ':' + pad2s(d.getSeconds()) + '</span>' +
        '<span class="sev">' + (m.severity != null ? (NSV_SEV_NAME[m.severity] || '-') : '-') + '</span>' +
        '<span class="h" title="' + U.escHtml(m.host || '') + '">' + U.escHtml(m.host || '-') + '</span>' +
        '<span class="m">' + U.escHtml(m.msg || '') + '</span></div>');
    }
    if (!html.length && !replaceAll) return;
    const stick = logEl.scrollHeight - logEl.scrollTop - logEl.clientHeight < 40;
    logEl.insertAdjacentHTML('beforeend', html.join(''));
    while (logEl.childElementCount > 600) logEl.firstElementChild.remove();
    if (stick || replaceAll) logEl.scrollTop = logEl.scrollHeight;
  }
  const pad2s = (n) => String(n).padStart(2, '0');
  ov.querySelector('#nsvLogSearch').onclick = async () => {
    const kw = String(ov.querySelector('#nsvLogKw').value || '').trim();
    if (!kw) { toast('请输入检索关键字'); return; }
    const r = await window.topoNetSvc.syslogSearch({ keyword: kw });
    if (!r || !r.ok) { toast((r && r.error) || '检索失败'); return; }
    searchMode = true;
    const rows = [];
    for (const it of (r.items || [])) {
      for (const ln of it.matches) rows.push('<div class="nsv-lg s-found"><span class="h">' + U.escHtml(it.host) + '</span><span class="dt">' + U.escHtml(it.date) + '</span><span class="m">' + U.escHtml(ln) + '</span></div>');
    }
    logEl.innerHTML = '<div class="nsv-lg s-srchhead">检索「' + U.escHtml(kw) + '」命中 ' + (r.total || 0) + ' 条（最多显示 500）—— <button type="button" class="tb nsv-mini-btn" id="nsvBackLive">返回实时视图</button></div>' + (rows.join('') || '<div class="nsv-lg">无命中</div>');
    logEl.querySelector('#nsvBackLive').onclick = () => { searchMode = false; refreshTail(true); };
  };
  ov.querySelector('#nsvLogKw').addEventListener('keydown', (e) => { if (e.key === 'Enter') { e.stopPropagation(); ov.querySelector('#nsvLogSearch').click(); } });

  /* ---------- SNMP Trap 实时视图 ---------- */
  let trapSeq = 0, trapPaused = false;
  const trapEl = ov.querySelector('#nsvTrapList');
  ov.querySelector('#nsvTrapPause').addEventListener('change', (e) => { trapPaused = e.target.checked; });
  async function refreshTrapTail(reset) {
    if (trapPaused && !reset) return;
    try {
      const r = await window.topoNetSvc.trapTail(reset ? 0 : trapSeq);
      if (!r || !ov.isConnected) return;
      trapSeq = r.last;
      const cnt = ov.querySelector('#nsvTrapCnt');
      if (cnt) cnt.textContent = ((r.last ? '已收 ' + r.last + ' 包' : '') + (r.dropped ? ' · 限速丢弃 ' + r.dropped : '') + (r.malformed ? ' · 畸形 ' + r.malformed : '')).trim();
      appendTraps(r.msgs || [], reset);
    } catch (e) { /* ignore */ }
  }
  function appendTraps(msgs, replaceAll) {
    if (replaceAll) trapEl.innerHTML = '';
    if (!msgs.length && !replaceAll) return;
    const hostF = String(ov.querySelector('#nsvTrapHost').value || '').trim().toLowerCase();
    const html = [];
    for (const m of msgs) {
      if (hostF && String(m.host || '').toLowerCase().indexOf(hostF) < 0) continue;
      const d = new Date(m.ts);
      html.push('<div class="nsv-lg ' + (m.standard ? 's-note' : 's-info') + '">' +
        '<span class="t">' + pad2s(d.getHours()) + ':' + pad2s(d.getMinutes()) + ':' + pad2s(d.getSeconds()) + '</span>' +
        '<span class="sev">' + U.escHtml(m.version || '-') + '</span>' +
        '<span class="h" title="' + U.escHtml(m.host || '') + '">' + U.escHtml(m.host || '-') + '</span>' +
        '<span class="m"><b>' + U.escHtml(m.trap || 'unknown') + '</b>' + (m.uptime ? '（运行 ' + U.escHtml(m.uptime) + '）' : '') + (m.msg ? '：' + U.escHtml(m.msg) : '') + '</span></div>');
    }
    if (!html.length && !replaceAll) return;
    const stick = trapEl.scrollHeight - trapEl.scrollTop - trapEl.clientHeight < 40;
    trapEl.insertAdjacentHTML('beforeend', html.join(''));
    while (trapEl.childElementCount > 600) trapEl.firstElementChild.remove();
    if (stick || replaceAll) trapEl.scrollTop = trapEl.scrollHeight;
  }

  /* ---------- NetFlow / IPFIX 流量视图（会话 TopN ⇄ 明细流记录） ---------- */
  const nfEl = ov.querySelector('#nsvNfList');
  const nfProtoName = (p) => ({ 1: 'ICMP', 6: 'TCP', 17: 'UDP', 47: 'GRE', 89: 'OSPF' }[p] || String(p));
  function nfRender(rows, isSess) {
    if (!rows.length) {
      nfEl.innerHTML = '<div class="nsv-empty">尚未收到流记录：在设备上配置 NetStream / NetFlow 导出指向本机（命令示例见右侧），流量记录会出现在这里</div>';
      return;
    }
    if (isSess) {
      nfEl.innerHTML = '<div class="nsv-lg s-srchhead">会话聚合（' + rows.length + ' 条，按流量降序；持续累计中，清空后重新统计）</div>' +
        rows.map(s => '<div class="nsv-lg">' +
          '<span class="m"><b>' + U.escHtml(s.src) + '</b> ⇢ <b>' + U.escHtml(s.dst) + '</b> · ' + U.escHtml(s.proto)
            + (s.proto === 'TCP' || s.proto === 'UDP' || s.proto === 'SCTP' ? ' ' + (s.sport || '?') + '→' + (s.dport || '?') : '')
            + ' · ' + U.fmtSize(s.bytes) + ' / ' + s.pkts + ' 包 ×' + s.flows + ' 批</span>' +
          '<span class="h" title="来源设备（exporter）">' + U.escHtml(s.exporter || '-') + '</span></div>').join('');
    } else {
      nfEl.innerHTML = '<div class="nsv-lg s-srchhead">最近流记录（明细，最多显示 300 条）</div>' +
        rows.map(f => '<div class="nsv-lg">' +
          '<span class="t">' + pad2s(new Date(f.ts).getHours()) + ':' + pad2s(new Date(f.ts).getMinutes()) + ':' + pad2s(new Date(f.ts).getSeconds()) + '</span>' +
          '<span class="sev">v' + U.escHtml(f.version) + '</span>' +
          '<span class="m"><b>' + U.escHtml(f.src || '?') + '</b> ⇢ <b>' + U.escHtml(f.dst || '?') + '</b> · ' + nfProtoName(f.proto)
            + ' ' + (f.sport || '?') + '→' + (f.dport || '?') + ' · ' + U.fmtSize(f.bytes) + ' / ' + (f.pkts != null ? f.pkts + ' 包' : '?')
            + (f.durMs != null ? ' · ' + (f.durMs / 1000).toFixed(1) + 's' : '') + '</span>' +
          '<span class="h" title="来源设备（exporter）">' + U.escHtml(f.exporter || '-') + '</span></div>').join('');
    }
    nfEl.scrollTop = 0;
  }
  let nfPaused = false;
  let nfHourlyView = false; // 小时快照视图：暂停实时刷新覆写，再次点击回实时视图
  ov.querySelector('#nsvNfPause').addEventListener('change', (e) => { nfPaused = e.target.checked; });
  ov.querySelector('#nsvNfHourly').addEventListener('click', async () => {
    if (nfHourlyView) { nfHourlyView = false; refreshNetflow(); return; }
    if (!(window.topoNetSvc && window.topoNetSvc.netflowHourly)) { toast('当前版本不支持小时快照'); return; }
    let r;
    try { r = await window.topoNetSvc.netflowHourly(72); } catch (e) { r = null; }
    if (!r || !r.ok || !ov.isConnected) return;
    nfHourlyView = true;
    const items = r.items || [];
    if (!items.length) {
      nfEl.innerHTML = '<div class="nsv-empty">尚无小时快照：NetFlow 服务启用并收到流量后，每小时自动落一份会话 TopN 快照（保留 30 天，重启不丢）。再点「小时快照」回到实时视图。</div>';
      return;
    }
    nfEl.innerHTML = '<div class="nsv-lg s-srchhead">小时快照（最近 ' + items.length + ' 份，时间倒序；会话为快照时刻的累计口径。再点「小时快照」回到实时视图）</div>' +
      items.map(s => '<div class="nsv-lg">' +
        '<span class="t">' + U.fmtDateTime(new Date(s.at)) + '</span>' +
        '<span class="m"><b>' + s.total + '</b> 个会话 · Top：' + (s.top.slice(0, 3).map(t =>
          U.escHtml(t.src) + ' ⇢ ' + U.escHtml(t.dst) + (t.dport ? ':' + t.dport : '') + '（' + U.fmtSize(t.bytes) + ')').join('；') || '-') + '</span>' +
        '</div>').join('');
    nfEl.scrollTop = 0;
  });
  async function refreshNetflow() {
    if (nfPaused || nfHourlyView) return;
    const kw = String(ov.querySelector('#nsvNfKw').value || '').trim().toLowerCase();
    const sessMode = ov.querySelector('#nsvNfModeSess').checked;
    try {
      const cnt = ov.querySelector('#nsvNfCnt');
      let rows = [];
      if (sessMode) {
        const r = await window.topoNetSvc.netflowSessions(50);
        if (!r || !r.ok || !ov.isConnected) return;
        rows = (r.items || []).filter(s => !kw || (s.src + ' ' + s.dst + ' ' + s.proto + ' ' + s.sport + ' ' + s.dport + ' ' + s.exporter).toLowerCase().includes(kw));
        if (cnt) cnt.textContent = '会话 ' + r.total + ' 个';
      } else {
        const r = await window.topoNetSvc.netflowFlows({ kw });
        if (!r || !r.ok || !ov.isConnected) return;
        rows = r.items || [];
        if (cnt) cnt.textContent = '显示 ' + rows.length + ' 条';
      }
      nfRender(rows, sessMode);
    } catch (e) { /* ignore */ }
  }
  ov.querySelector('#nsvNfKw').addEventListener('input', () => refreshNetflow());
  ov.querySelector('#nsvNfModeSess').addEventListener('change', () => refreshNetflow());
  ov.querySelector('#nsvNfClear').onclick = async () => {
    try {
      const r = await window.topoNetSvc.netflowClear();
      if (r && r.ok) { refreshNetflow(); toast('已清空流记录与会话统计'); }
    } catch (e) { toast('清空失败'); }
  };
  ov.querySelector('#nsvNfCsv').onclick = async () => {
    const sessMode = ov.querySelector('#nsvNfModeSess').checked;
    try {
      if (sessMode) {
        const r = await window.topoNetSvc.netflowSessions(200);
        const rows = [['源地址', '目的地址', '协议', '源端口', '目的端口', '字节数', '包数', '流批次', '首见', '末见', '来源设备']];
        for (const s of (r && r.items) || []) rows.push([s.src, s.dst, s.proto, s.sport, s.dport, s.bytes, s.pkts, s.flows, new Date(s.first).toLocaleString(), new Date(s.last).toLocaleString(), s.exporter]);
        U.download('NetFlow会话_' + U.fmtDate() + '.csv', new Blob([U.buildCSV(rows)], { type: 'text/csv;charset=utf-8' }));
      } else {
        const r = await window.topoNetSvc.netflowFlows({});
        const rows = [['时间', '版本', '源地址', '目的地址', '协议', '源端口', '目的端口', '字节数', '包数', '持续秒', '入接口', '出接口', '来源设备']];
        for (const f of (r && r.items) || []) rows.push([new Date(f.ts).toLocaleString(), 'v' + f.version, f.src, f.dst, nfProtoName(f.proto), f.sport, f.dport, f.bytes, f.pkts, f.durMs != null ? (f.durMs / 1000).toFixed(1) : '', f.inIf != null ? f.inIf : '', f.outIf != null ? f.outIf : '', f.exporter]);
        U.download('NetFlow流记录_' + U.fmtDate() + '.csv', new Blob([U.buildCSV(rows)], { type: 'text/csv;charset=utf-8' }));
      }
      toast('已导出 CSV');
    } catch (e) { toast('导出失败'); }
  };

  /* ---------- 标签切换 / 轮询 / 实时事件 ---------- */
  ov.querySelectorAll('.nsv-tabs .mc-tab').forEach(tab => {
    tab.onclick = () => {
      ov.querySelectorAll('.nsv-tabs .mc-tab').forEach(t => t.classList.toggle('on', t === tab));
      ov.querySelectorAll('.nsv-pane').forEach(p => { p.hidden = p.dataset.pane !== tab.dataset.pane; });
      if (tab.dataset.pane === 'syslog') refreshTail(true);
      else if (tab.dataset.pane === 'trap') refreshTrapTail(true);
      else if (tab.dataset.pane === 'netflow') refreshNetflow();
      else loadFiles();
    };
  });
  const onFileEvt = () => { if (ov.isConnected && ov.querySelector('.nsv-pane[data-pane=files]').hidden === false) loadFiles(); };
  const onStEvt = (s) => { st = s; renderStatus(); };
  // onX 每次调用都会新增 ipcRenderer 监听器：退订函数随弹窗关闭注销，防反复开合累积
  const nsvOffs = [];
  // 监听地址下拉的外点收起监听（bindOutside 声明见上方 bind 块）随弹窗关闭注销
  nsvOffs.push(() => document.removeEventListener('pointerdown', bindOutside, true));
  const offFile = window.topoNetSvc.onFile(onFileEvt);
  if (typeof offFile === 'function') nsvOffs.push(offFile);
  const offSt = window.topoNetSvc.onStatus(onStEvt);
  if (typeof offSt === 'function') nsvOffs.push(offSt);
  const pollTimer = setInterval(() => {
    if (!ov.isConnected) { clearInterval(pollTimer); return; }
    window.topoNetSvc.getConfig().then((r) => { if (r && r.ok && ov.isConnected) { st = r.status; renderStatus(); } }).catch(() => {});
    refreshTail(false);
    refreshTrapTail(false);
    if (!ov.querySelector('.nsv-pane[data-pane=netflow]').hidden) refreshNetflow();
  }, 2500);

  loadCfg();
  loadFiles();
  refreshTail(true);
  refreshTrapTail(true);
}

TopoApp.features.netServices = { openNetServices, nodeBySvcIp };
Object.assign(TopoApp.fns, { openNetServices, nodeBySvcIp });
})();
