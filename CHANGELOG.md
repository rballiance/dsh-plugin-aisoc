# Changelog

所有显著变更记录于此。格式遵循 [Keep a Changelog](https://keepachangelog.com/zh-CN/1.1.0/)，版本号遵循 [SemVer](https://semver.org/lang/zh-CN/)。

存储版本 `SCHEMA_VERSION` 独立单调递增（见 `lib/storage/schema.js`），每 bump 配自动迁移路径，不随 SemVer 走。

## [Unreleased]

### Fixed

- **检测目录页空白（用户报告）**：RulesTab 试运行结果块为无条件 const 求值，`dr=null`（未跑过试运行）时 `dr.scanned` 抛 TypeError 崩掉整页——改为条件求值（守卫内调用）；同时 Panel 新增 TabBoundary（ErrorBoundary），任何 Tab 崩溃显示具体错误 + 重试而非空白
- **UI 冒烟假阴性**：stub 的 `inject` 被调用两次（main + sidebar），第二次用 PanelIcon 覆盖了 PanelComp——冒烟从未真正渲染过 AisocPanel；限定只捕获 main slot 并断言组件名

### Added

- **AI 分诊审计留痕**：判决/调查完成写进防篡改审计链（`triage.execute` / `triage.investigate`——verdict/置信度/判决路径/触发方式/报告全文 + 台账 run 指针，预算超限路径同样留痕）；台账 `llm-call`/`conclude` 步骤的 input 补全为**完整 prompt 输入**（证据 + 案例记忆）——AI「当时看到什么、答了什么」可复现。审计页可查、哈希链可验
- **分诊案例记忆**（FEAT-126）：`similarVerdicts` 轻量匹配（同规则 +2 / 同实体 +1 加权排序，不上 embedding）——同规则/同实体历史判决分布注入 triage 与 investigate 的 LLM payload（紧凑形态省 token），分诊一致性从事后 FP 统计真正反馈到事前判决；历史是参考不是结论，判决仍走 grounding 门。Agent 工具 `aisoc_similar_verdicts`（查询 + NOT_FOUND）
- **规则试运行 dry-run**（FEAT-125）：草稿规则对近 N 小时事件流回放（1h–720h 窗口），报告扫描/条件命中/预计新告警（按线上去重语义合并）+ 命中样本 + 来源分布——不落告警、不写 window_state、不进规则库；窗口规则内存模拟聚合语义；试运行进审计（`rule.dry_run`）。Agent 工具 `aisoc_dry_run_rule` + 面板规则页「试运行」卡（Ctrl+Enter 执行、预计告警 ≥20/≥100 分级噪声提示）
- **响应动作解除闭环**：新增恢复性动词 `unisolate_host`/`unblock_ip`/`reenable_account`/`release_file`（write 级，受 autonomy 开关/审批门管控）——与执行动词一一配对，审计链可证「执行 → 已解除」；`aisoc_execute_action` 描述同步
- **面板自动刷新开关**：标题区「⟳ 自动刷新」toggle（30s 心跳驱动全部 useEndpoint 重载，选择 localStorage 记忆）；关闭时仅相对时间保鲜，不打 API；内置 Tab 与外部注入 Tab 零改造受益

### Changed

- **UI/UX 系统化优化**：可访问性（可点击行/开关键盘可达 + ARIA tablist + 图标按钮标签 + reduced-motion）/ 操作反馈（Toast 替代 alert + loading spinner + 错误重试按钮）/ 信息架构（15 Tab 三组分隔）/ 细节（相对时间保鲜、SQL Ctrl+Enter、设置保存结果自动消退）

## [0.2.2] - 2026-11-20

### Added

- **蜜罐 honeytokens**（gap A④）：`honeytokens` 表四类（api_key/account/file/endpoint）+ event-raw 全文比对 → first-touch 直通 critical 告警（不依赖规则命中、每蜜罐每日去重、kind→tactic 映射）；Agent 工具 3 个 + console 只读端点 + 独立"蜜罐"面板 Tab（schema v7）
- **IOC 富集 fan-out**（gap A②）：`intel.enrichIoc` 本地优先→未命中按类型查询 AbuseIPDB（IP 信誉）/VirusTotal（IP/域名/hash 多引擎）并行；opt-in `intel.abuseipdb_api_key`/`intel.virustotal_api_key`；外呼走熔断器 + 1h TTL 缓存 + 审计留痕
- **ATT&CK 覆盖漂移**（gap A⑥）：`attack_coverage_snapshots` 按日快照 + 近 30 天历史 + 与上一快照 diff（pct_delta/新增/丢失战术）；覆盖页"覆盖漂移"卡片
- **规则级 FP 统计**（gap A⑦）：verdict 按规则聚合（样本 ≥3 才给率）→ `rule_health` + tuning fp_rate；覆盖页"规则健康"卡片（≥40% 红）
- **预置内容扩充**（gap A③部分）：starter 剧本 2→4（凭据攻击响应/横向移动遏制）+ starter 窗口规则示例（5 分钟 5 次登录失败，FEAT-115 引擎能力示范）

## [0.2.1] - 2026-11-20

### Added

- **对外签名 webhook 事件推送（FEAT-022 收口）**：`notifier.webhooks` 订阅总线事件出站 HMAC-SHA256 签名 POST（GitHub webhook 同构签名串 `ts.body`）；至少一次投递 + 终态失败审计留痕；secret 缺失 fail-fast；secret 不回显
- **外部依赖熔断（FEAT-016 对齐）**：`lib/circuit.js` 零依赖三态熔断器——OpenSearch/Neo4j/ClickHouse lake/连接器四个接入点；不可达时 OPEN 零探测直接回退进程内引擎（根治每次调用白等连接超时）；SQL 业务错误不进熔断计数（只有网络/超时故障计）；连接器调度轮询熔断跳过、手动拉取为半开恢复入口；`health.circuits` + 运营页"⚡熔断中"徽标
- **实体图数据生产者**：修复 entity_nodes/edges 无写入方导致的图 Tab 恒空——ueba 事件驱动（alert-detected→节点+风险、alert-fused→边）+ 装配时存量幂等补建；节点 kind 从事件 actor 推断；图 = 实体+风险+资产
- **告警侧 ATT&CK 动态推断（FEAT-026 收口）**：规则未声明 mitre 时按事件行为特征推断战术/技术（`lib/attack.js` 信号表与 starter-rules 语义镜像），`alert.tactic_source=rule|inferred|unknown` 诚实标注；`SCHEMA_VERSION` 5→6 轻迁移；规则导入 tactic/technique 转为可选；MITRE 战术清单单点化；页面告警"推断"角标
- **装配表驱动**：adapter 装配从 17 个 if 块重构为 `SERVICES` 元数据表循环（key/enabled 门控/mount 多实例/after 钩子）——新增 service 成本降为表尾一项
- **设置面板（FEAT-023）**：控制台新增「设置」Tab——运行时配置覆盖层：白名单从 configSchema 单点派生（45+ 项），覆盖存 meta 表（重启持久，装配期 merge），页面写时热生效；锁定域（storage/console/infra/结构数组）仅展示；装配期快照字段标「重启生效」；secret 写入生效不回显（读侧掩码）；变更进审计哈希链；Agent 工具 `aisoc_config_get`（53 个）；写端点 `settings_update` 纳入写鉴权
- **SMTP 通知通道**：notifier 四级收口第三级真实落地——`lib/smtp.js` 最小 SMTP 客户端（零依赖，不引 nodemailer）：明文/STARTTLS 升级/smtps 直连、AUTH PLAIN、多收件人、头值 CRLF 注入过滤、DATA 行首点透明化、超时贯穿；`notifier.smtp` 配置节（host/port/secure/starttls/username/password/from/to，password 为 secret）；配置不完整或发送失败显式降级 inbox 并留痕；协议级测试用真实 TCP server 断言完整命令序列

## [0.2.0] - 2026-11-16

### Added

- **CRUD 补齐（FEAT-123）**：Agent 工具 `aisoc_delete_rule` / `aisoc_delete_ioc` / `aisoc_close_alert` / `aisoc_close_case`；HTTP 写端点 `rule_delete` / `rule_toggle` / `ioc_delete` / `alert_update` / `ticket_update` / `case_update`，写操作需 `Authorization: Bearer <ingest_token>` 或浏览器同源（只读端点不受影响）
- **页面操作按钮**：告警 ACK/关闭/建工单/**立案**；案件结案/重开/建工单；工单状态流转（open→in_progress→resolved→closed）+ 新建；规则滑块启停（停用必填原因）/详情删除；IOC 行删除 + 卡片头添加。统一 `mutate` 助手：confirm → 同源调用 → 失败弹窗显示后端错误 → 成功自动刷新
- **案件闭环（此前唯一断链）**：`corr.createCase` 统一立案入口——同告警已有未结案件自动去重、SLA 按 `cases.sla_hours`（默认 24h）；triage `needs_human` 判决自动立案（`cases.auto_create` 默认开，可关）；Agent 工具 `aisoc_create_case`；HTTP `case_create`；新总线事件 `aisoc/case-created`；全部入口审计留痕
- **三级扩展点（架构文档 §15）**：① 跨插件页面扩展——`aisoc.tab` list 型子 slot，其他 dsh 插件注入 entry 即成新 Tab（组件 props `{t, api}` 复用数据层）；② 服务端扩展——`aisoc.extend.registerEndpoint`（重名拒绝、write 标记纳入写鉴权、注册进审计链）/ `registerTool`（宿主/进程内双模式）/ `bus`
- **审计链重密封**：`aisoc_reseal_audit_chain` 工具 + HTTP `audit_reseal` + 页面一键修复按钮；走新增 `adminUpdate` 受限通道（白名单仅 `seq/prev_hash/entry_hash` 链接字段，内容字段不可触碰）；操作自身进新链留痕
- **发布可见性**：`health` 端点新增 `plugin_version` 字段
- **文档**：`docs/architecture.md` §14 业务流程图（代码核对修正版）+ §15 扩展点契约；`docs/release.md` 标准发布方案
- Agent 工具 52 个（0.1.0 为 48）

### Fixed

- **审计链同毫秒写入误报断链**（根因修复）：`created_at` 仅毫秒精度，同毫秒多条时按随机 id 排序导致重放顺序与串链顺序不一致 → `prev_hash 不连续` 误报。改为单调 `seq` 排序（`SCHEMA_VERSION` 4→5，老库启动自动轻迁移），同毫秒高频写 60 条实测链连续
- **低版本库自动轻迁移**：sqlite `ALTER TABLE ADD COLUMN` 幂等补列 + meta 版本更新，不再要求手工迁移；高版本库仍拒绝降级打开（防损坏）

### Breaking

- 无（工具名/端点名/总线事件/配置项全部向后兼容）

## [0.1.0] - 2026-11-14

### Added

- 初始发布：11 个 Cordis Service（ingest/detect/corr/triage/escalate/intel/hunt/playbook/ueba/infra/reports + ledger/audit/console/evidence/connectors），OCSF-lite 摄取、规则检测、关联聚簇、AI 分诊（grounding 反幻觉）、升级阶梯、威胁情报（KEV/CSV/回溯狩猎 opt-in）、剧本响应（审批暂停）、UEBA 基线、ClickHouse 事件湖（只读 SQL 门）、Neo4j 实体图、审计哈希链
- dsh 前端 13 Tab + HTTP `/api/aisoc` JSON-RPC（只读面）+ 48 个 Agent 工具
- 存储双驱动（sqlite/json）+ `SCHEMA_VERSION` 迁移契约（v4）
