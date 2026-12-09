// @ts-check
/* ============================================================
 * NetTopo util-config.js —— 合规基线、团队基线包、配置模板与生成
 * 阶段 2 从 util.js 拆出：与 util.js 共享同一 TopoUtil 命名空间，
 * 由 index.html 按顺序加载（Node 侧由调用方按同一顺序 require）。
 * ============================================================ */
(function (global) {
'use strict';

const U = global.TopoUtil;
if (!U) throw new Error('util-config.js 必须在 util.js 之后加载');

/* ---------- 配置合规基线检查（对备份库 running-config 的本地规则扫描；纯函数可测） ----------
 * 规则带 group 分组（界面按组显示分割线）；禁止类规则用 (?!undo\b|no\b) 负向前瞻排除
 * 「undo telnet server enable / no ip http server」这类【已关闭】的好配置行，避免误报。 */
U.COMPLIANCE_DEFAULT_RULES = [
  { id: 'ntp',      name: '必须配置 NTP',              group: '时间同步',    pattern: 'ntp', negate: false, enabled: true, note: '存在 NTP 相关配置行' },
  { id: 'syslog',   name: '必须配置日志主机',          group: '日志审计',    pattern: 'info-center loghost|logging (?:host\\s+)?\\d', negate: false, enabled: true, note: '华为 info-center loghost / 思科 logging <主机>' },
  { id: 'aaa',      name: '必须启用 AAA',              group: '认证与授权',  pattern: 'aaa', negate: false, enabled: true, note: '存在 AAA 配置段' },
  { id: 'timeout',  name: '必须配置登录超时',          group: '认证与授权',  pattern: 'idle-timeout|exec-timeout', negate: false, enabled: true, note: 'VTY/Console 空闲超时（华为 idle-timeout / 思科 exec-timeout）' },
  { id: 'pwdpolicy',name: '必须启用密码复杂度策略',    group: '认证与授权',  pattern: 'password policy|password-complexity|security passwords min-length', negate: false, enabled: true, note: '华为 password-policy / 思科 security passwords min-length' },
  { id: 'vtyacl',   name: '必须配置 VTY 访问控制',     group: '认证与授权',  pattern: 'access-class|acl\\s+\\d+', negate: false, enabled: true, note: 'VTY 绑定 ACL（思科 access-class / 华为 user-interface 下 acl 编号）' },
  { id: 'banner',   name: '必须配置登录警示 banner',   group: '认证与授权',  pattern: 'banner|header login|login block', negate: false, enabled: true, note: '存在登录提示/警示信息（华为 header login / 思科 banner）' },
  { id: 'telnet',   name: '禁止启用 Telnet 服务',      group: '服务与协议',  pattern: '^(?!\\s*(?:undo|no)\\b).*(?:\\btelnet server enable|transport input\\s+(?:ssh\\s+)?(?:telnet|all)|protocol inbound (?:telnet|all))', negate: true, enabled: true, note: 'VTY/服务层不应放行 Telnet（仅 SSH）；undo/no 前缀的关闭命令不算违规' },
  { id: 'http',     name: '禁止启用 HTTP 管理服务',    group: '服务与协议',  pattern: '^(?!\\s*(?:undo|no)\\b).*(?:http server enable|ip http server(?!\\s*secure))', negate: true, enabled: true, note: '明文 HTTP 管理面应关闭（HTTPS 的 ip http secure-server 不算）；undo/no 前缀不算违规' },
  { id: 'snmpv2',   name: '禁止 SNMP v1/v2c community', group: '服务与协议', pattern: '^(?!\\s*(?:undo|no)\\b).*(?:snmp(?:-agent)? community|snmp-server community)', negate: true, enabled: true, note: '应仅使用 SNMPv3（usm-user / snmp-server user）；undo/no 前缀的删除命令不算违规' },
  { id: 'gw',       name: '必须配置默认路由',          group: '路由与网关',  pattern: 'ip\\s+route(?:-static)?\\s+0\\.0\\.0\\.0', negate: false, enabled: true, note: '存在静态默认路由（华为 ip route-static 0.0.0.0 / 思科 ip route 0.0.0.0）' }
];
const COMPLIANCE_KEY = 'nettopo.complianceRules';
const COMPLIANCE_TPL_KEY = 'nettopo.complianceTemplates';

/* ---------- 合规模板包 ----------
 * 内置多套基线模板（U.COMPLIANCE_PACKS），用户也可把当前规则另存为多套自定义模板
 * （localStorage nettopo.complianceTemplates），检查时按需选择加载。
 * 内置模板按设备厂家 / 场景分化：pattern 采用对应厂家的命令风格，降低误报/漏报。 */
U.COMPLIANCE_PACKS = [
  {
    key: 'default', name: '等保通用基线（推荐）', desc: '11 条全量基线，与「恢复默认规则」一致',
    rules: U.COMPLIANCE_DEFAULT_RULES
  },
  {
    key: 'minimal', name: '最小基线（快速检查）', desc: '5 条核心项：NTP/AAA/默认路由/禁 Telnet/禁 SNMP v1v2c',
    rules: [
      { id: 'ntp',    name: '必须配置 NTP',    group: '时间同步',   pattern: 'ntp', negate: false, enabled: true, note: '存在 NTP 相关配置行' },
      { id: 'aaa',    name: '必须启用 AAA',    group: '认证与授权', pattern: 'aaa', negate: false, enabled: true, note: '存在 AAA 配置段' },
      { id: 'gw',     name: '必须配置默认路由', group: '路由与网关', pattern: 'ip\\s+route(?:-static)?\\s+0\\.0\\.0\\.0', negate: false, enabled: true, note: '存在静态默认路由' },
      { id: 'telnet', name: '禁止启用 Telnet 服务', group: '服务与协议', pattern: '^(?!\\s*(?:undo|no)\\b).*(?:\\btelnet server enable|transport input\\s+(?:ssh\\s+)?(?:telnet|all)|protocol inbound (?:telnet|all))', negate: true, enabled: true, note: 'undo/no 前缀的关闭命令不算违规' },
      { id: 'snmpv2', name: '禁止 SNMP v1/v2c community', group: '服务与协议', pattern: '^(?!\\s*(?:undo|no)\\b).*(?:snmp(?:-agent)? community|snmp-server community)', negate: true, enabled: true, note: 'undo/no 前缀的删除命令不算违规' }
    ]
  },
  {
    key: 'huawei', name: '华为 VRP 设备基线', desc: '按华为命令风格：stelnet/info-center/password-policy 等',
    rules: [
      { id: 'hw-ntp',    name: '必须配置 NTP',             group: '时间同步',   pattern: 'ntp', negate: false, enabled: true, note: '存在 ntp-service 配置' },
      { id: 'hw-log',    name: '必须配置日志主机',         group: '日志审计',   pattern: 'info-center loghost', negate: false, enabled: true, note: 'info-center loghost <主机>' },
      { id: 'hw-aaa',    name: '必须启用 AAA',             group: '认证与授权', pattern: 'aaa', negate: false, enabled: true, note: '存在 aaa 配置段' },
      { id: 'hw-idle',   name: '必须配置登录超时',         group: '认证与授权', pattern: 'idle-timeout', negate: false, enabled: true, note: 'VTY/Console 下 idle-timeout' },
      { id: 'hw-pwd',    name: '必须启用密码复杂度策略',   group: '认证与授权', pattern: 'password-policy|password-complexity', negate: false, enabled: true, note: 'aaa 下的 password-policy' },
      { id: 'hw-vtyacl', name: '必须配置 VTY 访问控制',    group: '认证与授权', pattern: 'acl\\s+\\d+', negate: false, enabled: true, note: 'user-interface vty 下 acl 编号' },
      { id: 'hw-ssh',    name: '必须启用 SSH（stelnet）',  group: '服务与协议', pattern: 'stelnet server enable|ssh server enable', negate: false, enabled: true, note: 'stelnet server enable' },
      { id: 'hw-telnet', name: '禁止启用 Telnet 服务',     group: '服务与协议', pattern: '^(?!\\s*undo\\b).*\\btelnet server enable', negate: true, enabled: true, note: 'undo 前缀与 stelnet server enable（SSH）不算违规' },
      { id: 'hw-http',   name: '禁止启用 HTTP 管理服务',   group: '服务与协议', pattern: '^(?!\\s*undo\\b).*http server enable', negate: true, enabled: true, note: 'undo http server enable 不算违规' },
      { id: 'hw-snmpv2', name: '禁止 SNMP v1/v2c community', group: '服务与协议', pattern: '^(?!\\s*undo\\b).*snmp-agent community', negate: true, enabled: true, note: 'undo snmp-agent community 不算违规' },
      { id: 'hw-gw',     name: '必须配置默认路由',         group: '路由与网关', pattern: 'ip route-static 0\\.0\\.0\\.0', negate: false, enabled: true, note: 'ip route-static 0.0.0.0' }
    ]
  },
  {
    key: 'cisco', name: '思科 IOS 设备基线', desc: '按思科命令风格：aaa new-model/exec-timeout/access-class 等',
    rules: [
      { id: 'ci-ntp',    name: '必须配置 NTP',             group: '时间同步',   pattern: 'ntp server', negate: false, enabled: true, note: 'ntp server <主机>' },
      { id: 'ci-log',    name: '必须配置日志主机',         group: '日志审计',   pattern: 'logging (?:host\\s+)?\\d', negate: false, enabled: true, note: 'logging <主机>' },
      { id: 'ci-aaa',    name: '必须启用 AAA',             group: '认证与授权', pattern: 'aaa new-model', negate: false, enabled: true, note: 'aaa new-model' },
      { id: 'ci-exec',   name: '必须配置登录超时',         group: '认证与授权', pattern: 'exec-timeout', negate: false, enabled: true, note: 'line vty 下 exec-timeout' },
      { id: 'ci-pwd',    name: '必须启用密码复杂度策略',   group: '认证与授权', pattern: 'security passwords min-length', negate: false, enabled: true, note: 'security passwords min-length' },
      { id: 'ci-acl',    name: '必须配置 VTY 访问控制',    group: '认证与授权', pattern: 'access-class', negate: false, enabled: true, note: 'line vty 下 access-class' },
      { id: 'ci-banner', name: '必须配置登录警示 banner',  group: '认证与授权', pattern: 'banner', negate: false, enabled: true, note: 'banner motd/login' },
      { id: 'ci-ssh',    name: '必须启用 SSH（VTY 仅 SSH）', group: '服务与协议', pattern: 'transport input ssh', negate: false, enabled: true, note: 'transport input ssh' },
      { id: 'ci-telnet', name: '禁止 VTY 放行 Telnet',     group: '服务与协议', pattern: '^(?!\\s*no\\b).*(?:transport input\\s+(?:ssh\\s+)?(?:telnet|all))', negate: true, enabled: true, note: 'no 前缀的关闭命令不算违规' },
      { id: 'ci-http',   name: '禁止启用 HTTP 管理服务',   group: '服务与协议', pattern: '^(?!\\s*no\\b).*ip http server(?!\\s*secure)', negate: true, enabled: true, note: 'ip http secure-server（HTTPS）不算违规' },
      { id: 'ci-snmpv2', name: '禁止 SNMP v1/v2c community', group: '服务与协议', pattern: '^(?!\\s*no\\b).*snmp-server community', negate: true, enabled: true, note: 'no 前缀的删除命令不算违规' },
      { id: 'ci-gw',     name: '必须配置默认路由',         group: '路由与网关', pattern: 'ip route 0\\.0\\.0\\.0', negate: false, enabled: true, note: 'ip route 0.0.0.0' }
    ]
  },
  {
    key: 'access', name: '接入层交换机基线', desc: '无默认路由/VTY ACL 要求（接入层常缺省），保留安全底线',
    rules: [
      { id: 'ac-ntp',    name: '必须配置 NTP',             group: '时间同步',   pattern: 'ntp', negate: false, enabled: true, note: '存在 NTP 相关配置行' },
      { id: 'ac-log',    name: '必须配置日志主机',         group: '日志审计',   pattern: 'info-center loghost|logging (?:host\\s+)?\\d', negate: false, enabled: true, note: '华为 info-center loghost / 思科 logging <主机>' },
      { id: 'ac-aaa',    name: '必须启用 AAA',             group: '认证与授权', pattern: 'aaa', negate: false, enabled: true, note: '存在 AAA 配置段' },
      { id: 'ac-idle',   name: '必须配置登录超时',         group: '认证与授权', pattern: 'idle-timeout|exec-timeout', negate: false, enabled: true, note: 'VTY/Console 空闲超时' },
      { id: 'ac-pwd',    name: '必须启用密码复杂度策略',   group: '认证与授权', pattern: 'password policy|password-policy|password-complexity|security passwords min-length', negate: false, enabled: true, note: '密码复杂度/最小长度策略' },
      { id: 'ac-telnet', name: '禁止启用 Telnet 服务',     group: '服务与协议', pattern: '^(?!\\s*(?:undo|no)\\b).*(?:\\btelnet server enable|transport input\\s+(?:ssh\\s+)?(?:telnet|all)|protocol inbound (?:telnet|all))', negate: true, enabled: true, note: 'undo/no 前缀的关闭命令不算违规' },
      { id: 'ac-http',   name: '禁止启用 HTTP 管理服务',   group: '服务与协议', pattern: '^(?!\\s*(?:undo|no)\\b).*(?:http server enable|ip http server(?!\\s*secure))', negate: true, enabled: true, note: 'undo/no 前缀不算违规；HTTPS 不算' },
      { id: 'ac-snmpv2', name: '禁止 SNMP v1/v2c community', group: '服务与协议', pattern: '^(?!\\s*(?:undo|no)\\b).*(?:snmp(?:-agent)? community|snmp-server community)', negate: true, enabled: true, note: 'undo/no 前缀不算违规' }
    ]
  }
];

/* 规则对象 → 可持久化字段（剔除编译后的 re） */
const complianceStorableRule = (r) => ({
  id: r.id, name: r.name, pattern: r.pattern, negate: !!r.negate,
  enabled: r.enabled !== false, group: typeof r.group === 'string' ? r.group.slice(0, 24) : '',
  note: typeof r.note === 'string' ? r.note.slice(0, 128) : ''
});

/* ---------- 自定义合规模板（多套保存、按需加载；localStorage 持久化） ---------- */
U.complianceTemplates = []; // [{name, rules:[{id,name,pattern,negate,enabled,group,note}]}]

U.loadComplianceTemplates = () => {
  let arr = [];
  try {
    const raw = JSON.parse(localStorage.getItem(COMPLIANCE_TPL_KEY) || 'null');
    if (Array.isArray(raw)) arr = raw;
  } catch (e) { arr = []; }
  const seen = new Set();
  U.complianceTemplates = (Array.isArray(arr) ? arr : []).map(t => {
    if (!t || typeof t !== 'object') return null;
    const name = typeof t.name === 'string' ? t.name.trim().slice(0, 32) : '';
    if (!name || seen.has(name)) return null;
    seen.add(name);
    const rules = U.cleanComplianceRules(t.rules).map(complianceStorableRule);
    return { name, rules };
  }).filter(Boolean);
  return U.complianceTemplates;
};

U.saveComplianceTemplates = () => {
  try {
    localStorage.setItem(COMPLIANCE_TPL_KEY, JSON.stringify(
      U.complianceTemplates.map(t => ({ name: t.name, rules: t.rules.map(complianceStorableRule) }))
    ));
  } catch (e) { /* 存储超限忽略 */ }
};

/** 保存（或覆盖同名）一套自定义模板；规则经白名单清洗（最多 32 条），清洗后为空则不保存；返回模板数组 */
U.saveComplianceTemplate = (name, rules) => {
  name = String(name == null ? '' : name).trim().slice(0, 32);
  if (!name) return U.complianceTemplates;
  const clean = U.cleanComplianceRules(rules).map(complianceStorableRule);
  if (!clean.length) return U.complianceTemplates; // 无有效规则（如正则全部非法）不落模板
  U.loadComplianceTemplates();
  const exist = U.complianceTemplates.find(t => t.name === name);
  if (exist) exist.rules = clean;
  else U.complianceTemplates.push({ name, rules: clean });
  U.saveComplianceTemplates();
  return U.complianceTemplates;
};

U.deleteComplianceTemplate = (name) => {
  name = String(name == null ? '' : name).trim().slice(0, 32);
  U.loadComplianceTemplates();
  U.complianceTemplates = U.complianceTemplates.filter(t => t.name !== name);
  U.saveComplianceTemplates();
  return U.complianceTemplates;
};

/* ---------- 团队基线包：合规规则集 / 自定义合规模板 / 自定义配置模板 的导入导出 ----------
 * 这些东西此前只活在本机 localStorage 里：三个人的网络组各配一套基线，改一条要挨个通知，
 * 于是干脆没人维护。基线包是一个 JSON 文件（带 format 与 formatVersion），导出即可发同事，
 * 导入前**逐项白名单清洗**——包里全是正则与模板文本，是不可信输入：
 * 正则逐条编译（写坏的那条会被丢弃并计数，不会让整包失效），模板键沿用既有的原型污染白名单。 */
U.TEAM_PACK_FORMAT = 'nettopo-team-pack';
U.TEAM_PACK_VERSION = 1;
const TEAM_PACK_MAX_BYTES = 512 * 1024;

/** 打包当前本机的规则集与模板（不传参即取当前内存态） */
U.buildTeamPack = (opts) => {
  const o = opts || {};
  if (!U.complianceRules) { try { U.loadComplianceRules(); } catch (e) { U.complianceRules = []; } }
  if (!U.complianceTemplates) { try { U.loadComplianceTemplates(); } catch (e) { U.complianceTemplates = []; } }
  if (!U.customCfgTemplates) { try { U.loadCustomCfgTemplates(); } catch (e) { U.customCfgTemplates = {}; } }
  const rules = (o.rules || U.complianceRules || []).map(complianceStorableRule);
  const templates = (U.complianceTemplates || []).map(t => ({ name: t.name, rules: (t.rules || []).map(complianceStorableRule) }));
  const cfgTemplates = cleanCfgTemplates(U.customCfgTemplates || {});
  return {
    format: U.TEAM_PACK_FORMAT,
    formatVersion: U.TEAM_PACK_VERSION,
    app: 'NetTopo',
    appVersion: U.APP_VERSION || '',
    exportedAt: new Date().toISOString(),
    compliance: { rules, templates },
    cfgTemplates
  };
};

/** 解析并清洗基线包文本。返回 {ok, pack, stats, error}；stats 里如实给出丢弃项（不静默） */
U.parseTeamPack = (text) => {
  const raw = String(text == null ? '' : text);
  if (!raw.trim()) return { ok: false, error: '内容为空：请粘贴基线包 JSON 或选择文件' };
  if (raw.length > TEAM_PACK_MAX_BYTES) return { ok: false, error: '基线包过大（超过 ' + Math.round(TEAM_PACK_MAX_BYTES / 1024) + 'KB）' };
  let data;
  try { data = JSON.parse(raw); } catch (e) { return { ok: false, error: 'JSON 解析失败：' + ((e && e.message) || e) }; }
  if (!data || typeof data !== 'object' || Array.isArray(data)) return { ok: false, error: '基线包格式不对：顶层应为对象' };
  if (data.format !== U.TEAM_PACK_FORMAT) return { ok: false, error: '不是 NetTopo 基线包（format 应为 ' + U.TEAM_PACK_FORMAT + '）' };
  const ver = Number(data.formatVersion);
  if (!Number.isFinite(ver) || ver < 1) return { ok: false, error: '基线包缺少有效的 formatVersion' };
  if (ver > U.TEAM_PACK_VERSION) return { ok: false, error: '基线包版本（v' + ver + '）高于本软件支持的 v' + U.TEAM_PACK_VERSION + '，请升级软件后再导入' };
  const stats = { rules: 0, rulesDropped: 0, templates: 0, templatesDropped: 0, cfgTemplates: 0, cfgTemplatesDropped: 0 };
  const comp = (data.compliance && typeof data.compliance === 'object') ? data.compliance : {};
  const rawRules = Array.isArray(comp.rules) ? comp.rules : [];
  const rules = U.cleanComplianceRules(rawRules).map(complianceStorableRule);
  stats.rules = rules.length;
  stats.rulesDropped = Math.max(0, rawRules.length - rules.length);
  const seenTpl = new Set();
  const templates = [];
  for (const t of (Array.isArray(comp.templates) ? comp.templates : [])) {
    if (!t || typeof t !== 'object') { stats.templatesDropped++; continue; }
    const name = typeof t.name === 'string' ? t.name.trim().slice(0, 32) : '';
    if (!name || seenTpl.has(name)) { stats.templatesDropped++; continue; }
    const rawT = Array.isArray(t.rules) ? t.rules : [];
    const clean = U.cleanComplianceRules(rawT).map(complianceStorableRule);
    if (!clean.length) { stats.templatesDropped++; continue; }   // 清洗后无有效规则的模板不导入（与另存为模板同口径）
    seenTpl.add(name);
    templates.push({ name, rules: clean });
    if (clean.length < rawT.length) stats.rulesDropped += (rawT.length - clean.length);
  }
  stats.templates = templates.length;
  const rawCfg = (data.cfgTemplates && typeof data.cfgTemplates === 'object' && !Array.isArray(data.cfgTemplates)) ? data.cfgTemplates : {};
  const cfgTemplates = cleanCfgTemplates(rawCfg);
  stats.cfgTemplates = Object.keys(cfgTemplates).length;
  stats.cfgTemplatesDropped = Math.max(0, Object.keys(rawCfg).length - stats.cfgTemplates);
  return {
    ok: true,
    pack: { format: U.TEAM_PACK_FORMAT, formatVersion: ver, appVersion: typeof data.appVersion === 'string' ? data.appVersion.slice(0, 32) : '', exportedAt: typeof data.exportedAt === 'string' ? data.exportedAt.slice(0, 40) : '', compliance: { rules, templates }, cfgTemplates },
    stats
  };
};

/** 应用基线包：mode='merge' 合并（同名模板/同名键覆盖）| 'replace' 整体替换。返回 {ok, applied, stats} */
U.applyTeamPack = (pack, mode) => {
  if (!pack || typeof pack !== 'object') return { ok: false, error: '基线包为空' };
  const replace = String(mode || 'merge') === 'replace';
  const applied = { rules: 0, templates: 0, cfgTemplates: 0 };
  const comp = pack.compliance || {};
  const rules = Array.isArray(comp.rules) ? comp.rules : [];
  // 规则集：合并时按 id 覆盖、新 id 追加（顺序保持：先原有、后新增）
  U.loadComplianceRules();
  if (replace) {
    U.complianceRules = rules.slice();
  } else {
    const byId = new Map((U.complianceRules || []).map(r => [r.id, r]));
    for (const r of rules) byId.set(r.id, r);
    U.complianceRules = [...byId.values()];
  }
  U.saveComplianceRules(U.complianceRules);
  applied.rules = rules.length;
  // 自定义合规模板：合并时同名覆盖
  U.loadComplianceTemplates();
  const tpls = Array.isArray(comp.templates) ? comp.templates : [];
  if (replace) U.complianceTemplates = tpls.slice();
  else {
    for (const t of tpls) {
      const i = U.complianceTemplates.findIndex(x => x.name === t.name);
      if (i >= 0) U.complianceTemplates[i] = t; else U.complianceTemplates.push(t);
    }
  }
  U.saveComplianceTemplates();
  applied.templates = tpls.length;
  // 自定义配置模板：合并时同名键覆盖
  U.loadCustomCfgTemplates();
  const cfgs = cleanCfgTemplates(pack.cfgTemplates || {});
  U.customCfgTemplates = replace ? cfgs : Object.assign({}, U.customCfgTemplates || {}, cfgs);
  U.saveCustomCfgTemplates();
  applied.cfgTemplates = Object.keys(cfgs).length;
  return { ok: true, applied, mode: replace ? 'replace' : 'merge' };
};

/** 规则白名单清洗：id/名称/可编译正则/长度与数量上限；返回带编译后 re 的规则数组 */
U.cleanComplianceRules = (raw) => {
  const out = [];
  const seen = new Set();
  for (const r of (Array.isArray(raw) ? raw : [])) {
    if (!r || typeof r !== 'object' || out.length >= 32) break;
    const id = (typeof r.id === 'string' && /^[A-Za-z0-9_-]{1,32}$/.test(r.id) && !seen.has(r.id)) ? r.id : '';
    const name = typeof r.name === 'string' ? r.name.trim().slice(0, 64) : '';
    const pattern = typeof r.pattern === 'string' ? r.pattern.trim().slice(0, 256) : '';
    if (!id || !name || !pattern) continue;
    // 启发式拒绝灾难性回溯：逐行同步扫描，尽力避免卡死界面（与主进程 compileComplianceRules 同口径，非完备防线）
    // ① 嵌套量词（如 (a+)+ / (a?)+ / (a|aa)*）
    if (/\([^()]*[+*?{|][^()]*\)[+*{]/.test(pattern)) continue;
    // ② 链式贪婪通配（.*.*.*x / .+.+.+x）：无括号也会指数回溯，实测 800 字符行可达 20s+
    if ((pattern.match(/\.\s*[+*]/g) || []).length >= 3) continue;
    let re = null;
    try { re = new RegExp(pattern, 'i'); } catch (e) { continue; } // 非法正则整条丢弃
    seen.add(id);
    out.push({ id, name, pattern, negate: !!r.negate, enabled: r.enabled !== false, group: typeof r.group === 'string' ? r.group.trim().slice(0, 24) : '', note: typeof r.note === 'string' ? r.note.slice(0, 128) : '', re });
  }
  return out;
};
U.loadComplianceRules = () => {
  let rules = [];
  try { rules = U.cleanComplianceRules(JSON.parse(localStorage.getItem(COMPLIANCE_KEY) || 'null')); }
  catch (e) { rules = []; }
  if (!rules.length) rules = U.cleanComplianceRules(U.COMPLIANCE_DEFAULT_RULES);
  U.complianceRules = rules;
  return rules;
};
U.saveComplianceRules = (rules) => {
  U.complianceRules = U.cleanComplianceRules(rules);
  try {
    localStorage.setItem(COMPLIANCE_KEY, JSON.stringify(
      U.complianceRules.map(r => ({ id: r.id, name: r.name, pattern: r.pattern, negate: r.negate, enabled: r.enabled, group: r.group || '', note: r.note }))
    ));
  } catch (e) { /* 存储超限忽略 */ }
  return U.complianceRules;
};

/* ================= 设备纳管预配生成器（onboarding plan） =================
 * 按厂家生成让设备可被纳管（SSH / SNMP v3 / LLDP / Trap）所需的命令清单，分两类：
 *   auto   —— 非交互行：可经「配置变更下发」的安全闸门直接下发；
 *   manual —— 交互行：命令中途弹口令提示（华为/H3C 的 usm-user 建号），需在设备控制台手工执行。
 * 命令口径来自真机验证（华为 YunShan 禁 v2c 与 SHA-1；usm-user 建号不带组名需单独挂组等）。 */
U.onboardPlan = (opts) => {
  const o = opts || {};
  const vendor = ['huawei', 'h3c', 'cisco'].indexOf(o.vendor) >= 0 ? o.vendor : 'huawei';
  const u = {
    group: String(o.v3Group || 'NetTopoGrp').replace(/[^\w.-]/g, '').slice(0, 32) || 'NetTopoGrp',
    user: String(o.v3User || 'nettopov3').replace(/[^\w.-]/g, '').slice(0, 32) || 'nettopov3',
    auth: String(o.v3AuthPass || 'NetTopoAuth1').slice(0, 128),
    priv: String(o.v3PrivPass || 'NetTopoPriv1').slice(0, 128)
  };
  const want = { ssh: o.ssh !== false, snmp: o.snmp !== false, lldp: o.lldp !== false };
  const auto = [], manual = [], notes = [];
  if (vendor === 'huawei') {
    if (want.ssh) auto.push('stelnet server enable');
    if (want.snmp) {
      auto.push('snmp-agent',
        'snmp-agent protocol source-status all-interface',
        'snmp-agent sys-info version v3',
        'snmp-agent group v3 ' + u.group + ' privacy read-view ViewDefault');
      manual.push(
        { cmd: 'snmp-agent usm-user v3 ' + u.user + ' authentication-mode sha2-256', note: '回车后按提示输入认证口令两次：' + u.auth },
        { cmd: 'snmp-agent usm-user v3 ' + u.user + ' privacy-mode aes128', note: '回车后按提示输入加密口令两次：' + u.priv },
        { cmd: 'snmp-agent usm-user v3 ' + u.user + ' ' + u.group, note: '把用户挂入组（该固件 usm-user 建号不带组名，需单独执行）' });
      auto.push('snmp-agent trap enable');
    }
    if (want.lldp) auto.push('lldp enable');
    notes.push('华为 YunShan/新固件：SNMP 仅 v3（禁 v2c），认证仅 SHA-2 系（禁 SHA-1/MD5）——采集侧认证档位选 sha2-256、加密选 aes128。');
  } else if (vendor === 'h3c') {
    if (want.ssh) auto.push('ssh server enable');
    if (want.snmp) {
      auto.push('snmp-agent',
        'snmp-agent sys-info version v3',
        'snmp-agent group v3 ' + u.group + ' privacy',
        'snmp-agent trap enable');
      manual.push(
        { cmd: 'snmp-agent usm-user v3 ' + u.user + ' ' + u.group + ' authentication-mode sha-256', note: '回车后按提示输入认证口令两次：' + u.auth },
        { cmd: 'snmp-agent usm-user v3 ' + u.user + ' ' + u.group + ' privacy-mode aes128', note: '回车后按提示输入加密口令两次：' + u.priv });
    }
    if (want.lldp) auto.push('lldp enable');
    notes.push('H3C Comware：SNMP v3 组需 privacy 档；usm-user 建号即交互输入口令，经控制台完成。');
  } else {
    if (want.snmp) {
      auto.push('snmp-server group ' + u.group + ' v3 priv',
        'snmp-server user ' + u.user + ' ' + u.group + ' v3 auth sha ' + u.auth + ' priv aes 128 ' + u.priv,
        'snmp-server enable traps');
    }
    if (want.lldp) auto.push('lldp run');
    notes.push('思科 IOS：snmp-server user 的明文口令在配置中即时散列为本地化密文，下发后回读不可比对原文；SSH 开通另依赖域名与 RSA 密钥（crypto key generate rsa），不在本向导内。');
  }
  notes.push('账号口令策略（首次登录改密、复杂度）不在本向导范围，请按现场规范在设备侧维护。');
  return { vendor: vendor, auto: auto, manual: manual, notes: notes };
};

/** 对一份配置文本执行检查：每条启用规则返回 {pass, lines}（禁止类为命中行，必须类为已匹配行） */
U.checkCompliance = (text, rules) => {
  // 单行限长：防超大行（压缩/粘贴异常）拖慢逐行正则扫描
  const lines = String(text == null ? '' : text).replace(/\r\n/g, '\n').split('\n')
    .map(l => l.length > 10000 ? l.slice(0, 10000) : l);
  const results = [];
  let passed = 0, failed = 0;
  for (const r of (Array.isArray(rules) ? rules : [])) {
    if (!r || !r.re || r.enabled === false) continue;
    const hit = [];
    for (const ln of lines) {
      if (hit.length >= 20) break;
      if (r.re.test(ln)) hit.push(ln.trim().slice(0, 200));
    }
    const pass = r.negate ? hit.length === 0 : hit.length > 0;
    if (pass) passed++; else failed++;
    results.push({ id: r.id, name: r.name, negate: !!r.negate, note: r.note || '', pass, lines: hit });
  }
  return { results, passed, failed };
};

/** 合规扫描结果 → 报告行（导出 Excel/CSV 用；scanRows: [{device, host, time, rep}]，time 已格式化） */
U.buildComplianceReportRows = (scanRows) => {
  const rows = [['设备', '管理地址', '规则', '类型', '结果', '命中行/说明', '备份时间']];
  for (const r of (Array.isArray(scanRows) ? scanRows : [])) {
    if (!r || !r.rep || !Array.isArray(r.rep.results)) continue;
    for (const res of r.rep.results) {
      rows.push([
        String(r.device || ''), String(r.host || ''),
        String(res.name || ''),
        res.negate ? '禁止出现' : '必须存在',
        res.pass ? '通过' : '违规',
        res.lines && res.lines.length ? res.lines[0] : (res.negate ? '（无命中）' : '（未找到匹配行）'),
        String(r.time || '')
      ]);
    }
  }
  return rows;
};

/* ---------- 设备配置生成（模板驱动，支持自定义厂家风格） ---------- */
/* 内置模板：huawei / cisco；占位符（模板中未提供的占位符原样保留）：
   设备级（设备头/无接口行/接口行可用）：
     {name}    设备名称
     {mgmt}    管理地址（无则显示 —）
     {type}    设备类型中文名（如 路由器）
     {comment} 注释符（如 # / !）
   接口级（接口块/接入端口行可用）：
     {iface}    本端接口名（如 GE0/0/1）
     {ip}       本端接口 IP
     {mask}     子网掩码，点分形式（255.255.255.0）
     {maskCidr} 子网掩码，CIDR 形式（/24）
     {wildcard} 子网掩码的反掩码/通配掩码（0.0.0.255，Cisco ACL/OSPF 常用）
     {peer}     对端设备名
     {peerIf}   对端接口名（如 GE1/0/1）
     {peerSuffix} 对端接口前缀（:GE1/0/1，无对端接口则为空，兼容旧模板）
     {bw}       链路带宽（如 1G）
     {vlan}     自动分配的 VLAN 号
   路由级（路由行可用）：
     {subnet}   远端网段 CIDR（如 192.168.1.0/24）
     {net}      远端网段地址（无前缀，如 192.168.1.0）
     {mask}     远端网段点分掩码（255.255.255.0）
     {maskCidr} 远端网段 CIDR（/24）
     {wildcard} 远端网段反掩码（0.0.0.255）
     {nextHop}  下一跳 IP（对端接口 IP） */
U.CONFIG_TEMPLATES = {
  huawei: {
    key: 'huawei', label: '华为', builtin: true, comment: '#',
    deviceHeader: '{comment} {name}  管理: {mgmt}  [{type}]',
    noIface: '{comment} （无接口配置）',
    interface: [
      'interface {iface}',
      ' ip address {ip} {mask}',
      ' description -> {peer}{peerSuffix}'
    ],
    switchAccess: [
      ' port link-type access',
      ' port default vlan {vlan}'
    ],
    vlanTrunk: [
      ' port link-type trunk',
      ' port trunk allow-pass vlan {vlanList}'
    ],
    vlanHybrid: [
      ' port link-type hybrid',
      ' port hybrid tagged vlan {vlanList}'
    ],
    svi: [
      'interface vlan {vid}',
      ' ip address {ip} {mask}'
    ],
    route: 'ip route-static {net} {mask} {nextHop}',
    vlanLine: 'vlan {vlan}'
  },
  h3c: {
    key: 'h3c', label: 'H3C（华三）', builtin: true, comment: '#',
    deviceHeader: '{comment} {name}  管理: {mgmt}  [{type}]',
    noIface: '{comment} （无接口配置）',
    interface: [
      'interface {iface}',
      ' ip address {ip} {mask}',
      ' description -> {peer}{peerSuffix}'
    ],
    switchAccess: [
      ' port link-type access',
      ' port default vlan {vlan}'
    ],
    vlanTrunk: [
      ' port link-type trunk',
      ' port trunk permit vlan {vlanList}'
    ],
    vlanHybrid: [
      ' port link-type hybrid',
      ' port hybrid vlan {vlanList} tagged'
    ],
    svi: [
      'interface Vlan-interface{vid}',
      ' ip address {ip} {mask}'
    ],
    route: 'ip route-static {net} {mask} {nextHop}',
    vlanLine: 'vlan {vlan}'
  },
  ruijie: {
    key: 'ruijie', label: '锐捷', builtin: true, comment: '!',
    deviceHeader: '{comment} {name}  管理: {mgmt}  [{type}]',
    noIface: '{comment} （无接口配置）',
    interface: [
      'interface {iface}',
      ' ip address {ip} {mask}',
      ' description -> {peer}{peerSuffix}',
      ' no shutdown'
    ],
    switchAccess: [
      ' switchport mode access',
      ' switchport access vlan {vlan}'
    ],
    vlanTrunk: [
      ' switchport mode trunk',
      ' switchport trunk allowed vlan {vlanCsv}'
    ],
    vlanHybrid: [
      ' switchport mode hybrid',
      ' switchport hybrid vlan {vlanCsv} tagged'
    ],
    svi: [
      'interface vlan {vid}',
      ' ip address {ip} {mask}',
      ' no shutdown'
    ],
    route: 'ip route {net} {mask} {nextHop}',
    vlanLine: 'vlan {vlan}'
  },
  cisco: {
    key: 'cisco', label: '思科', builtin: true, comment: '!',
    deviceHeader: '{comment} {name}  管理: {mgmt}  [{type}]',
    noIface: '{comment} （无接口配置）',
    interface: [
      'interface {iface}',
      ' ip address {ip} {mask}',
      ' description -> {peer}{peerSuffix}',
      ' no shutdown'
    ],
    switchAccess: [
      ' switchport mode access',
      ' switchport access vlan {vlan}'
    ],
    vlanTrunk: [
      ' switchport mode trunk',
      ' switchport trunk allowed vlan {vlanCsv}'
    ],
    // 思科无原生 hybrid，近似为 trunk（可手动调整）
    vlanHybrid: [
      ' switchport mode trunk',
      ' switchport trunk allowed vlan {vlanCsv}'
    ],
    svi: [
      'interface vlan {vid}',
      ' ip address {ip} {mask}',
      ' no shutdown'
    ],
    route: 'ip route {net} {mask} {nextHop}',
    vlanLine: 'vlan {vlan}'
  }
};
// 原型置空（Object.create(null)）：n.vendor 来自工程文件，'constructor'/'toString' 之类的键
// 在普通对象上会取到原型成员（Object 构造函数 → 「生成配置」整体退化成字符串 "undefined"），
// 置空后这类键一律取不到，自动回落到全局模板
U.cfgTemplates = () => Object.assign(Object.create(null), U.CONFIG_TEMPLATES, U.customCfgTemplates || {});
U.getCfgTemplate = (key) => U.cfgTemplates()[key] || U.cfgTemplates().huawei;
U.saveCustomCfgTemplates = () => {
  try { localStorage.setItem('nettopo.cfgTemplates', JSON.stringify(U.customCfgTemplates || {})); } catch (e) {}
};
/* 自定义配置模板键白名单重建：丢弃 __proto__/constructor/prototype 等危险键，
 * 防 Object.assign 合并时原型污染（CWE-1321）。localStorage 与本机/工程文件数据均走此清洗。 */
function cleanCfgTemplates(raw) {
  const SAFE_KEY = /^[A-Za-z0-9_-]{1,64}$/;
  const DANGEROUS = new Set(['__proto__', 'constructor', 'prototype']);
  const out = {};
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return out;
  for (const [k, v] of Object.entries(raw)) {
    if (!SAFE_KEY.test(k) || DANGEROUS.has(k)) continue;
    if (!v || typeof v !== 'object' || Array.isArray(v)) continue;
    out[k] = v;
  }
  return out;
}
U.loadCustomCfgTemplates = () => {
  try { U.customCfgTemplates = cleanCfgTemplates(JSON.parse(localStorage.getItem('nettopo.cfgTemplates') || '{}')); }
  catch (e) { U.customCfgTemplates = {}; }
};
/** 合并工程文件携带的自定义配置模板（白名单过滤；工程覆盖本机同名；返回新增/覆盖数量） */
U.mergeCustomCfgTemplates = (raw) => {
  const fromProj = cleanCfgTemplates(raw);
  const merged = Object.assign({}, U.customCfgTemplates || {});
  for (const [k, v] of Object.entries(fromProj)) merged[k] = v;
  U.customCfgTemplates = merged;
  U.saveCustomCfgTemplates();
  return Object.keys(fromProj).length;
};
U.generateConfigs = (nodes, links, vendor, opts) => {
  vendor = vendor || 'huawei';
  opts = opts || {};
  const baseTpl = typeof vendor === 'object' ? vendor : U.getCfgTemplate(vendor);
  if (!baseTpl) return '';
  // only: 只生成这些设备的配置（Set<id>，空集合则不生成任何设备）；nodes 仍传全量，用于对端名称解析
  const only = opts.only instanceof Set ? opts.only : null;
  const targets = only ? nodes.filter(n => only.has(n.id)) : nodes;
  // 设备级图标：内置 key 或图片 dataURL
  const tplOf = (n) => {
    if (typeof vendor === 'object') return baseTpl; // 直接传模板对象时统一使用
    if (n && typeof n.vendor === 'string' && n.vendor) {
      const t = U.cfgTemplates()[n.vendor];
      if (t) return t;
    }
    return baseTpl;
  };
  const byId = new Map(nodes.map(n => [n.id, n]));
  const fill = (s, map) => String(s).replace(/\{(\w+)\}/g, (m, k) => map[k] != null ? map[k] : m);
  // 直连子网 / 邻居子网（用于静态路由）
  const linkOf = new Map();
  for (const n of nodes) linkOf.set(n.id, []);
  // 手工编辑的工程 JSON 可能出现悬空链路引用（shortestPath/validateTopology 均有防御，此处同口径）：
  // 按端各自入表——只有一端悬空时，有效端仍要生成接口/路由候选（对端名显示 ?），自环只入一次
  for (const l of links) {
    if (linkOf.has(l.a)) linkOf.get(l.a).push(l);
    if (linkOf.has(l.b) && l.b !== l.a) linkOf.get(l.b).push(l);
  }
  const out = [];
  // 已知非路由设备类型不生成静态路由（与注释语义一致；自定义类型保留推导能力）
  const NON_ROUTE_TYPES = new Set(['switch', 'server', 'pc', 'other']);
  for (const n of targets) {
    const tpl = tplOf(n);
    if (!tpl) continue;
    const sec = [];
    sec.push(fill(tpl.deviceHeader, { comment: tpl.comment, name: n.name || '', mgmt: U.nodeMgmts(n).join(', ') || '—', type: U.getType(n.type).label }));
    const intfs = [];
    // 走 linkOf 邻接表（上面已为静态路由建好）：全量扫 links 是 O(节点×链路)，千节点工程秒级卡顿
    for (const l of linkOf.get(n.id) || []) {
      let ifn, ip, peerId, peerIf, bw, l2, vlan, vlanMode, maskBits;
      if (l.a === n.id) { ifn = l.aIf; ip = l.aIp; peerId = l.b; peerIf = l.bIf; bw = l.bw; l2 = !!l.aL2; vlan = String(l.aVlan || '').trim(); vlanMode = l.aVlanMode || 'access'; maskBits = l.aMask; }
      else { ifn = l.bIf; ip = l.bIp; peerId = l.a; peerIf = l.aIf; bw = l.bw; l2 = !!l.bL2; vlan = String(l.bVlan || '').trim(); vlanMode = l.bVlanMode || 'access'; maskBits = l.bMask; }
      if (!ifn) continue;
      const peer = byId.get(peerId);
      // 掩码位：按链路配置生成（缺省 24），二层接口不使用
      const bits = l2 ? 0 : (parseInt(maskBits, 10) > 0 && parseInt(maskBits, 10) <= 32 ? parseInt(maskBits, 10) : 24);
      intfs.push({ ifn, ip, peer: peer ? peer.name : '?', peerIf, bw, l2, vlan, vlanMode, maskBits: bits, subnet: U.subnetOf(ip, bits) });
    }
    const vlanDefs = new Set(); // 需要生成 vlan 定义的编号（显式 L2 VLAN + 自动接入 VLAN + SVI）
    const addVlanDefs = (expr) => { for (const vn of U.parseVlans(expr)) vlanDefs.add(vn); };
    if (!intfs.length) {
      sec.push(fill(tpl.noIface, { comment: tpl.comment, name: n.name || '', mgmt: U.nodeMgmts(n).join(', ') || '—', type: U.getType(n.type).label }));
    } else {
      for (const it of intfs) {
        sec.push('');
        // VLAN 只来自接口显式配置（连线弹窗勾选二层并填写 VLAN）；不做自动分配
        const effVlan = it.vlan;
        // 展开接口上的 VLAN 表达式（支持 10、10,20、10-20、10 to 20）
        const vlanNums = U.parseVlans(effVlan);
        const vlanSingle = vlanNums.length ? String(vlanNums[0]) : effVlan;
        const map = {
          iface: it.ifn, ip: it.ip || '未配置', mask: U.maskBitsToDotted(it.maskBits), maskCidr: U.maskBitsToCidr(it.maskBits), wildcard: U.maskBitsToWildcard(it.maskBits), peer: it.peer,
          peerIf: it.peerIf || '', peerSuffix: it.peerIf ? ':' + it.peerIf : '',
          bw: U.formatBw(it.bw) || '', vlan: vlanSingle,
          vlanList: vlanNums.join(' '), vlanCsv: vlanNums.join(','),
          comment: tpl.comment, name: n.name || '', mgmt: U.nodeMgmts(n).join(', ') || '—', type: U.getType(n.type).label
        };
        // 二层接口：不配置 IP 地址；三层接口照常配置
        const ifaceLines = (tpl.interface || []).filter(ln => !(it.l2 && /ip\s+address/i.test(ln)));
        for (const line of ifaceLines) sec.push(fill(line, map));
        // 二层接口 VLAN 配置（按模式：access / trunk / hybrid，仅显式配置）；与 VLAN 定义区一致，受 opts.vlan 开关控制
        if (opts.vlan !== false && it.l2 && effVlan) {
          addVlanDefs(effVlan); // 展开的每个 VLAN 编号都生成 vlan 定义
          const vlanTpl = it.vlanMode === 'trunk' ? tpl.vlanTrunk : (it.vlanMode === 'hybrid' ? tpl.vlanHybrid : tpl.switchAccess || tpl.vlanTrunk);
          for (const line of (vlanTpl || [])) sec.push(fill(line, map));
        }
      }
    }
    // 三层 VLAN 接口（SVI）：interface vlan + ip address（受 opts.vlan 开关控制，与 VLAN 定义一致）
    if (opts.vlan !== false && Array.isArray(n.vlans) && n.vlans.length) {
      for (const v of n.vlans) {
        const vid = String(v.id || '').trim(), vip = String(v.ip || '').trim();
        if (!vid || !vip) continue;
        addVlanDefs(vid); // 设备配置（三层 VLAN 接口）的 VLAN 编号也生成 vlan 定义
        sec.push('');
        const sviMaskD = U.maskBitsToDotted(v.mask); // 设备 VLAN 接口可带掩码位，缺省 24
        for (const line of (tpl.svi || ['interface vlan {vid}', ' ip address {ip} {mask}'])) {
          sec.push(fill(line, { vid, ip: vip, mask: sviMaskD, maskCidr: U.maskBitsToCidr(v.mask), wildcard: U.maskBitsToWildcard(v.mask), comment: tpl.comment, name: n.name || '', mgmt: U.nodeMgmts(n).join(', ') || '—', type: U.getType(n.type).label }));
        }
      }
    }
    // VLAN 定义
    if (opts.vlan !== false && tpl.vlanLine && vlanDefs.size) {
      for (const v of [...vlanDefs].sort((a, b) => String(a).localeCompare(String(b), 'zh', { numeric: true }))) {
        sec.push('', fill(tpl.vlanLine, { vlan: v, comment: tpl.comment }));
      }
    }
    // 静态路由（路由器/防火墙/云）：经直连邻居到达其直连网段
    if (opts.routes && tpl.route && !NON_ROUTE_TYPES.has(n.type)) {
      const mine = new Set(intfs.filter(i => i.subnet).map(i => i.subnet));
      const routes = [];
      for (const l of linkOf.get(n.id) || []) {
        const otherId = l.a === n.id ? l.b : l.a;
        const other = byId.get(otherId);
        const peerIp = l.a === n.id ? l.bIp : l.aIp; // 下一跳 = 对端接口 IP
        if (!other || !peerIp) continue;
        for (const ol of linkOf.get(otherId) || []) {
          let oBits = (ol.a === otherId ? ol.aMask : ol.bMask);
          oBits = parseInt(oBits, 10) > 0 && parseInt(oBits, 10) <= 32 ? parseInt(oBits, 10) : 24;
          const oIp = ol.a === otherId ? ol.aIp : ol.bIp;
          const oSub = U.subnetOf(oIp, oBits);
          if (oSub && !mine.has(oSub)) {
            const netInt = U.ipv4ToInt(oSub.split('/')[0]);
            const oBits2 = parseInt((oSub.match(/\/(\d+)$/) || ['', '24'])[1], 10) || 24;
            const ROUTE_FILL = {
              subnet: oSub,
              net: netInt == null ? oSub.split('/')[0] : U.intToIpv4(netInt),
              mask: U.cidrMask(oSub),
              maskCidr: U.maskBitsToCidr(oBits2),
              wildcard: U.maskBitsToWildcard(oBits2),
              nextHop: peerIp,
              comment: tpl.comment
            };
            routes.push(fill(tpl.route, ROUTE_FILL));
          }
        }
      }
      const uniq = [...new Set(routes)];
      if (uniq.length) { sec.push('', tpl.comment + ' 静态路由（自动推导）'); for (const r of uniq) sec.push(r); }
    }
    out.push(sec.join('\n'));
  }
  return out.join('\n\n');
};

/* ---------- 生成前冲突检查 ---------- */
/* 检查项：
 *  error 设备名重复 / 接口 IP 重复 / 链路两端网段矛盾（三层对三层不在同网段）/ 无效 VLAN 表达式
 *  warn  管理地址重复 / 同网段地址掩码不一致 / 链路两端掩码或 VLAN 不一致 / 一端二层一端三层（正常桥接场景，仅提示） /
 *        接口重复使用 / 管理地址与接口 IP 相同
 * 返回 { ok, issues: [{level:'error'|'warn', device, msg}] } */
U.checkConfigs = (nodes, links) => {
  nodes = nodes || [];
  links = links || [];
  const issues = [];
  const add = (level, device, msg) => issues.push({ level, device, msg });
  const byId = new Map(nodes.map(n => [n.id, n]));
  const devName = (id) => { const n = byId.get(id); return n ? (String(n.name || '').trim() || String(n.id)) : String(id); };

  // 1. 设备名重复
  const nameCnt = new Map();
  for (const n of nodes) {
    const k = String(n.name || '').trim();
    if (k) nameCnt.set(k, (nameCnt.get(k) || 0) + 1);
  }
  for (const [k, c] of nameCnt) {
    if (c > 1) add('error', k, '设备名「' + k + '」重复（' + c + ' 台），生成的 hostname 会相互冲突');
  }

  // 2. 管理地址重复 / 与接口 IP 相同
  const mgmtSeen = new Map(); // ip -> [设备名]
  const ifaceIps = new Map(); // ip -> [{device, iface, link}]
  const regIfaceIp = (device, iface, ip, link) => {
    if (!U.ipv4ToInt(ip)) return;
    if (!ifaceIps.has(ip)) ifaceIps.set(ip, []);
    ifaceIps.get(ip).push({ device, iface, link });
  };
  for (const n of nodes) {
    for (const ip of U.nodeMgmts(n)) {
      if (!U.ipv4ToInt(ip)) continue;
      if (!mgmtSeen.has(ip)) mgmtSeen.set(ip, []);
      mgmtSeen.get(ip).push(devName(n.id));
    }
    for (const v of (Array.isArray(n.vlans) ? n.vlans : [])) {
      regIfaceIp(devName(n.id), 'VLAN' + String(v.id || ''), v.ip);
    }
  }
  for (const [ip, names] of mgmtSeen) {
    if (names.length > 1) add('warn', names[0], '管理地址 ' + ip + ' 被多台设备同时使用：' + names.join('、'));
  }
  // 3. 接口 IP 重复
  for (const l of links) {
    if (l.aIp) regIfaceIp(devName(l.a), l.aIf || '', l.aIp, l);
    if (l.bIp) regIfaceIp(devName(l.b), l.bIf || '', l.bIp, l);
  }
  for (const [ip, owners] of ifaceIps) {
    if (owners.length > 1) {
      // 同一链路两端填写相同 IP（终端直连等场景）：提示确认，不按错误处理
      const sameLink = owners.length === 2 && owners[0].link != null && owners[0].link === owners[1].link;
      const msg = 'IP ' + ip + ' 被多个接口使用：' + owners.map(o => o.device + (o.iface ? '/' + o.iface : '')).join('、');
      if (sameLink) add('warn', owners[0].device, msg + '（同一链路两端，请确认是否为终端直连场景）');
      else add('error', owners[0].device, msg);
    }
  }
  for (const [ip, names] of mgmtSeen) {
    if (ifaceIps.has(ip)) add('warn', names[0], '管理地址 ' + ip + ' 同时被用作接口 IP（' + ifaceIps.get(ip).map(o => o.device + (o.iface ? '/' + o.iface : '')).join('、') + '）');
  }

  // 4. 链路两端一致性 + 网段/掩码 + VLAN 有效性
  const ifaceUse = new Map(); // device|iface -> 次数
  const useIface = (device, iface) => {
    if (!iface) return;
    const k = device + '|' + iface;
    ifaceUse.set(k, (ifaceUse.get(k) || 0) + 1);
  };
  for (const l of links) {
    useIface(devName(l.a), l.aIf);
    useIface(devName(l.b), l.bIf);
    const aName = devName(l.a), bName = devName(l.b);
    const l2a = !!l.aL2, l2b = !!l.bL2;
    if (l2a !== l2b) {
      // 一端二层（交换机二层口接入）一端三层（路由器/防火墙三层口）属正常桥接场景，非矛盾：仅提示并存档为警告
      add('warn', aName, '链路 ' + aName + '(' + (l.aIf || '?') + ') ⇄ ' + bName + '(' + (l.bIf || '?') + ') 两端分别为二层/三层接口（正常桥接场景；生成配置时二层端不配 IP、三层端配 IP）');
    }
    if (!l2a && l.aIp && l.bIp) {
      const aBits = parseInt(l.aMask, 10) > 0 && parseInt(l.aMask, 10) <= 32 ? parseInt(l.aMask, 10) : 24;
      const bBits = parseInt(l.bMask, 10) > 0 && parseInt(l.bMask, 10) <= 32 ? parseInt(l.bMask, 10) : 24;
      const sa = U.subnetOf(l.aIp, aBits), sb = U.subnetOf(l.bIp, bBits);
      if (sa !== sb) add('error', aName, '链路 ' + aName + '(' + (l.aIf || '?') + ') ⇄ ' + bName + '(' + (l.bIf || '?') + ') 两端不在同一网段（' + sa + ' vs ' + sb + '）');
      else if (aBits !== bBits) add('warn', aName, '链路 ' + aName + '(' + (l.aIf || '?') + ') ⇄ ' + bName + '(' + (l.bIf || '?') + ') 两端掩码位不一致（/' + aBits + ' vs /' + bBits + '）');
    }
    for (const side of ['a', 'b']) {
      const vlan = String(l[side + 'Vlan'] || '').trim();
      if (l[side + 'L2'] && vlan && !U.parseVlans(vlan).length) {
        add('warn', side === 'a' ? aName : bName, '二层接口 VLAN「' + vlan + '」无效（需为 1-4094 的数字或范围）');
      }
      if (l[side + 'L2'] && l[side + 'VlanMode'] === 'access' && /[-,;，；\s]/.test(vlan)) {
        const first = U.parseVlans(vlan)[0];
        add('warn', side === 'a' ? aName : bName, 'access 模式 VLAN「' + vlan + '」含多个编号，生成时只取第一个' + (first ? '（' + first + '）' : ''));
      }
    }
    if (l2a && l2b && String(l.aVlan || '').trim() && String(l.bVlan || '').trim() && String(l.aVlan).trim() !== String(l.bVlan).trim()) {
      add('warn', aName, '二层链路 ' + aName + ' ⇄ ' + bName + ' 两端 VLAN 不一致（' + l.aVlan + ' vs ' + l.bVlan + '）');
    }
  }
  for (const [k, c] of ifaceUse) {
    if (c > 1) {
      const sep = k.indexOf('|');
      add('warn', k.slice(0, sep), '接口 ' + k.slice(sep + 1) + ' 被 ' + c + ' 条链路同时使用（同一接口只能接一条链路）');
    }
  }

  // 5. 同网段地址掩码不一致
  const netMask = new Map(); // 网络地址 -> Set(位数)
  const regNet = (ip, bits) => {
    const n = U.ipv4ToInt(ip);
    if (n == null) return;
    bits = parseInt(bits, 10);
    if (!(bits > 0 && bits <= 32)) bits = 24;
    const net = U.intToIpv4((n & ((~0 << (32 - bits)) >>> 0)) >>> 0);
    if (!netMask.has(net)) netMask.set(net, new Set());
    netMask.get(net).add(bits);
  };
  for (const n of nodes) {
    for (const v of (Array.isArray(n.vlans) ? n.vlans : [])) {
      if (v.ip) regNet(v.ip, v.mask);
    }
  }
  for (const l of links) {
    if (!l.aL2 && l.aIp) regNet(l.aIp, l.aMask);
    if (!l.bL2 && l.bIp) regNet(l.bIp, l.bMask);
  }
  for (const [net, bitsSet] of netMask) {
    if (bitsSet.size > 1) {
      const first = (nodes[0] && nodes[0].name) || '';
      add('warn', first, '网段 ' + net + ' 上存在不同掩码位：/' + [...bitsSet].sort((x, y) => x - y).join('、/'));
    }
  }

  // 6. SVI（三层 VLAN 接口）无对应二层端口
  for (const n of nodes) {
    for (const v of (Array.isArray(n.vlans) ? n.vlans : [])) {
      const vid = String(v.id || '').trim();
      if (!vid) continue;
      const used = links.some(l =>
        (l.a === n.id && !!l.aL2 && U.parseVlans(l.aVlan).includes(parseInt(vid, 10))) ||
        (l.b === n.id && !!l.bL2 && U.parseVlans(l.bVlan).includes(parseInt(vid, 10))));
      if (!used && v.ip) add('warn', devName(n.id), '三层 VLAN 接口 VLAN' + vid + ' 在本设备上没有任何二层端口放通该 VLAN');
    }
  }

  return { ok: issues.every(i => i.level !== 'error'), issues };
};


})(typeof globalThis !== 'undefined' ? globalThis : this);
