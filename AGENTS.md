# AGENTS.md — NetTopo 工作区指引

## 项目定位
纯本地、零后端的网络拓扑设计与管理软件：Electron 桌面版为主，同一套前端代码可直接用浏览器打开 `index.html` 运行。功能包括 CSV/Excel 导入导出、PDF/PNG/Visio(VSDX) 导出、拓扑编辑校验、Web Shell（SSH/Telnet 多标签）、设备静默监控与配置备份、托盘常驻。
UI 文案、代码注释、commit 信息均为中文，请保持一致。

## 常用命令
```bash
npm start                          # 开发运行（Electron）
node test/run-tests.js             # 单元测试（纯 Node，当前约 2900 项；改动后必跑且须全绿）
npm run typecheck                  # JSDoc/tsc 类型检查（web + node 双配置，纯开发期）
cd test && npm i && node e2e.js    # 无头 Chrome e2e 集成测试（需本机 Chrome）
node test/gen-e2e.js               # 从 index.html 再生 e2e 挂具（index.html 结构变化后重跑，再跑 e2e.js 验证）
NETTOPO_LAB_HOST=<实验机IP> node test/live.js   # 真机集成测试：自动在实验机部署多台 FRR 设备后跑全链路（未设变量则打印说明并跳过）
NETTOPO_LAB_HOST=<实验机IP> node test/gui-live.js  # 真机 GUI 集成测试：同一实验环境上驱动 Electron 界面（未设变量则跳过；测试机与实验机同网段时加 --client-net <网段>）
NETTOPO_REAL_PASS=<设备口令> node test/gui-real.js  # 华为真机 GUI 全量用例（菜单/44 弹窗 + 真机链路；默认 10.210.85.101/102，可用 NETTOPO_REAL_HOST/HOST2/USER 覆盖）
node test/gui-real-menus.js        # 仅菜单/弹窗/本地功能（无需设备）
NETTOPO_REAL_PASS=<设备口令> node test/gui-real-lab-setup.js  # 真机协议准备（sysname/SNMPv3/OSPF，幂等，save 持久化）
node test/smoke-shell.js           # Electron 冒烟（需桌面环境，**本机脚本**：smoke-*.js 被 .gitignore 排除、CI 不跑）：另有 smoke-backup / smoke-center / smoke-monitor / smoke-cred（统一凭据库）/ smoke-alertdeps（告警依赖抑制）/ smoke-backupignore（配置变更忽略规则）/ smoke-teampack（团队基线包）/ smoke-sla（可用性报表）/ smoke-l2（二层推断）/ smoke-underlay（平面图底图）/ smoke-eventack（事件确认）/ smoke-alertsound（告警等级与分级提示音）/ smoke-linkmon（链路连通性监测）/ smoke-noderesize（节点方框手动缩放）/ smoke-crossdiff（跨设备配置漂移对比）/ smoke-opsreport（运维报告四件套：巡检报告/备份恢复/环境温度/流量报表降级）/ smoke-features6（工作台/配置检索/容量报表/取证复盘/端口台账/规划核对）
npm run build                      # bump-version.js 自动升版本 + electron-builder 便携版打包（dist/portable）
node bump-version.js --dry-run     # 预览版本变更不写入
```
Linux 包由 `build/electron-builder-linux.yml` 交叉打包（配置入库，产物不入库）。

## 架构边界
- **渲染层**（浏览器兼容）：`index.html` 用普通 `<script>` 顺序加载，实际顺序为
  util → util-types → util-device → util-config → util-net → util-discover → util-deploy → util-ipam
  → util-proto → util-plan → util-analysis → i18n → model → layout → vsdx → pdf → l2-topo → port-ledger → alert-level → link-path → render
  → app-core → app-history → app-selection → app-panel → app-persist → app-theme → app-ui
  → app-diag-tools → app-net-services → app-misc → app-reports → app-monitor-views → app-config-ops
  → app-alerting → app-proto → app-monitor-core → app-ai → app-project → app-edit → app-analysis
  → app-ip-tools → app-search → app-credentials → app-wire → app。**无 ES modules、无打包器**，
  模块间靠全局对象（`js/util.js` 的 `U`）与 `js/app-core.js` 的 `TopoApp` 命名空间
  （`core`/`fns`/`features`/`late`）通信；各 app-*.js 都是独立 IIFE，**不得裸引用其它文件的 IIFE 私有
  const/Map/Set**——需要共享的符号必须经 `TopoApp.features.*` 导出后解构（历史缺陷：区域 id 撞号、
  监控中心弹窗关不掉、工程保存静默失败，均源于此）。数据转换/校验在 `model.js`，画布/交互在 `render.js`，
  `app.js` 只是启动入口与公共函数注册表。
- **主进程纯 Node 模块**（头部注明「不依赖 Electron」，可在 Node 测试中直接调用）：`js/shell.js`（SSH/Telnet ShellManager）、`js/monitor.js`（定时采集/日志归档）、`js/backup-store.js`（工程备份库）、`js/config-backup.js`（设备配置备份库）、`js/config-search.js`（配置全文检索工作线程调度）、`js/capacity-store.js`（容量趋势日聚合/95th）、`js/evidence-store.js`（故障取证库）、`js/port-ledger.js`（端口台账/VLAN/规划一致性，双形态导出）、`js/credential-store.js`（统一凭据库：口令经宿主注入的 safeStorage 适配器密文落盘，明文不回渲染层）、`js/alert-deps.js`（告警依赖抑制：按拓扑邻接与探测状态裁决根因，归并下游离线通知）、`js/alert-level.js`（告警等级与分级提示音：四级等级表、事件默认等级、音型规格与设置归一化，双形态导出，渲染层经 globalThis.TopoAlertLevel 使用）、`js/webhook-notify.js`（告警外发 Webhook：企业微信/钉钉/飞书消息构造与 HMAC 加签、等级过滤与冷却调度）、`js/link-path.js`（端到端链路连通性监测：拓扑选路与逐段目标、厂家 ping 命令与回显判定、基线/去抖状态机，双形态导出，渲染层经 globalThis.TopoLinkPath 使用）、`js/link-monitor.js`（链路监测调度器：按间隔探测、本机 ICMP/TCP 探测实现、任务与历史表）、`js/event-ack.js`（事件时间线确认：确认留痕/备注清洗/未确认计数）、`js/event-archive.js`（事件时间线归档：重启不丢，加载清洗/防抖落盘/tmp+rename 原子写）、`js/notify-merge.js`（设备级告警通知聚合：同设备告警 60 秒窗口合并摘要的攒取纯逻辑）、`js/disk-quota.js`（全库字节配额：记账/实扫校准/写前检查）、`js/sla-report.js`（可用性 SLA 报表：区间统计、中断切分、日汇总降级口径）、`js/l2-topo.js`（二层拓扑推断：BRIDGE-MIB varbind 解析与转发表交集推断，双形态导出，渲染层经 globalThis.TopoL2 使用）、`js/diag.js`（诊断工具箱：ping/trace/端口扫描/DNS/SNMP Walk，主机白名单 + 参数列表 spawn）、`js/snmp-v3.js`（SNMP USM v3：引擎发现、认证/加密、重放保护）、`js/config-deploy.js`（配置下发审计库与危险命令清单）、`js/updater.js`（在线升级：https 下载 + SHA256 校验）、`js/ai-llm.js`（大模型调用：Key 脱敏、超时/取消、输出上限）、`js/maintenance.js`（告警静默/维护窗口）、`js/log-search.js` + `js/regex-lab.js` 及三个 `*-worker.js`（检索/正则工作线程）、`js/svc-tftp.js` / `js/svc-ftp.js` / `js/svc-syslog.js` / `js/svc-trap.js` / `js/svc-netflow.js`（内置 TFTP/FTP/Syslog/Trap/NetFlow 服务器）、`js/net-services.js`（网络服务管理器）。这些模块不得 `require('electron')`，仅由 `electron-main.js` 经 IPC 桥接给渲染层。
- contextBridge 安全桥按窗口最小化拆分：`preload.js`（主窗，全量 API）、`preload-shell.js`（Web Shell 窗：topoShell/topoSecure/topoAI 子集）、
  `preload-webview.js`（设备管理页宿主窗：只有 topoWeb）。新增 IPC 时先想清楚哪个窗口真的需要它，不要一律挂到主 preload。
- `shell.html`+`shell-ui.js` = Web Shell 独立窗口；`webview.html`+`webview-ui.js` = 设备管理页窗口（三页面各有 CSP）。
- `lib/` 为内置离线第三方库（xlsx/xterm），勿修改。

## 硬性约束
- **CSP 无 'unsafe-eval'**：三个页面的 script-src 仅 'self'——任何代码禁用 eval / new Function，禁止引入外网 CDN 资源（一律本地化进 lib/）。
- **版本号唯一来源**是 `js/util.js` 的 `U.APP_VERSION = 'v<YYYYMMDD><字母>'`。不要手改其他文件里的版本令牌：`bump-version.js` 会全局替换 index/shell/webview 三份 HTML 中的日期字母戳（含 `?v=` 缓存参数）并同步 package.json/package-lock.json；因此勿把该日期戳写进这三份 HTML 作他用。
- 渲染层代码保持浏览器降级可用：Web Shell/监控/备份等属桌面专属能力，须经 preload 暴露的 API 探测判断，不可在浏览器路径直接调用。
- 所有本地文件/日志/备份路径必须走白名单式文件名清洗（见 `monitor.js` 的 sanitizeFilename），杜绝路径穿越；正则字符类必须独立匹配。
- 密码经 safeStorage(DPAPI) 加密落盘；SSH 主机指纹首连展示 SHA256 并记忆、变化即拒连——改动监控/备份逻辑时不得破坏这些语义。
- Linux 下 root 运行自动追加 `--no-sandbox`（electron-main.js 兜底），勿移除。

## 测试与提交惯例
- 交付前跑 `node test/run-tests.js` 全绿；UI 改动截图走查。
- 改动涉及真实设备互操作（SSH/SNMP/Syslog/Trap/TFTP/FTP/配置备份）时，另跑 `test/live.js` 真机集成测试：
  它会在 `NETTOPO_LAB_HOST` 指定的实验机上自动部署多台 FRR 设备（netns + sshd + snmpd + telnet vty，见
  `test/live-lab.sh` 头部注释）并跑 A–E 五组全链路；实验环境自建自拆，不动系统策略（AppArmor 用 aa-exec 局部绕过）。
- 改动涉及**界面**与真实设备的联动（Web Shell/设备监控/监控中心/配置备份/网络服务/诊断工具箱）时，再跑
  `test/gui-live.js`：同一实验环境上启动 Electron 并用 CDP 驱动界面，验证「界面 → 主进程 → 真实设备」整条链路（G1–G18）。
  两者共用 `test/lab-lib.js`（环境部署与控制通道）；界面逻辑本身的回归仍由 `test/smoke-*.js`（mock 服务器）覆盖。
- 华为真机环境（192.168.50.101-104，SSH/Telnet 已开）用 `test/gui-real.js`：`gui-real-menus.js` 覆盖 7 个主菜单/44 个弹窗/本地编辑布局，
  `gui-real-devices.js` 覆盖 Web Shell、监控、备份、检索、合规、下发回滚、诊断、MAC/ARP、三层邻居、链路监测、凭据库、网络服务、报表、LLDP 邻居表导入、拓扑自动发现、OSPF 邻居与 SNMPv3 Walk 等真机链路；
  口令走 `NETTOPO_REAL_PASS`（不在仓库落明文），设备地址可用 `NETTOPO_REAL_HOST/HOST2/USER` 覆盖。
- commit 用中文一句话描述行为变化；一次修复/功能收尾时运行 `npm run build` 升版本，并单独提交「版本升级 vA → vB …」。
- `test/_*.js` 及 debug/repro 脚本为临时调试产物（多已 gitignore），不是正式测试用例。

## 参考
`README.md` 是完整的功能清单、表格格式与项目结构说明，改敏感区域前先读对应章节。
