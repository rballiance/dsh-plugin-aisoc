# Roadmap 与待办清单

> 快照基线：v0.3.0（2026-11-22，v8 能力补齐：UEBA 行为基线 / 剧本控制流 / 动词本地真实化 / 有序序列规则 / 内容包与假设包）。
> 本文档是**唯一活着的待办清单**——`docs/development-plan.md` 是 v0.1 规划基线（当时定位"封装 AiSOC OpenAPI"），实际演进为本地嵌入式引擎，两者差异见 §1。
> 机制：做完一项勾一项 + CHANGELOG 记录；新想法先落这里再动手。缺口对照见 `docs/gap-analysis.md`（2026-11-21 全库盘点，§4.8 六项新发现已于 v8 收口五项+回归门修正）。

## 1. 原规划（FEAT-001~026）对照实态

| 原规划项 | 实态 |
|---|---|
| FEAT-001~005（骨架/配置/脱敏/HTTP client/错误映射） | ✅ 已实现（演化为本地引擎形态） |
| FEAT-007~014（查询/详情/工单/备注/富化工具） | ✅ 已实现（52 工具） |
| FEAT-018 mock 单测 / FEAT-020 CI / FEAT-021 文档 | ✅ 已实现（71 测试 + 三矩阵 CI + 4 份文档） |
| FEAT-015 缓存层（分域 TTL） | ⬇️ 降级不适用——本地引擎无 HTTP 往返，收益小（进程内图/lake 查询已有回退） |
| FEAT-016 限流熔断 | 🔶 部分——仅 ingest 入口有 rate_limit；外部依赖（OpenSearch/Neo4j/连接器）无熔断 |
| FEAT-019 冒烟 CLI | 🔶 部分——`aisoc_plugin_health` 工具覆盖四段检查；独立 CLI 未做 |
| FEAT-022 告警 webhook | 🔶 部分——总线事件已有；对外签名 webhook 推送未落地 |
| FEAT-023 设置面板 | ❌ 未实现（**高优先**） |
| FEAT-024 多实例 profile | ❌ 未实现（低优先） |
| FEAT-025 报表导出 | ✅ 已实现（`export_report` / `export_evidence`） |
| FEAT-026 ATT&CK 映射 | ✅ 已实现（2026-11-17 补齐告警侧：规则声明优先，未声明按行为特征动态推断 + tactic_source 诚实标注；SCHEMA_VERSION 5→6） |

## 2. 功能缺口（用户可感知）

- [x] **设置面板**（原 FEAT-023，2026-11-17 落地）：运行时配置覆盖层——白名单从 configSchema 单点派生，覆盖存 meta 表（重启持久，装配期 merge），页面热生效；secret 写入生效不回显；变更进审计哈希链；锁定域（storage/console/infra/结构数组）仅展示；Agent 工具 `aisoc_config_get` 同步暴露（52→53）
- [x] **SMTP 通知通道**（2026-11-17）：`lib/smtp.js` 零依赖最小客户端（明文/STARTTLS/smtps + AUTH PLAIN + 多收件人 + CRLF 注入过滤 + 点透明化）；`notifier.smtp` 配置节（password 为 secret，设置面板自动跟上）；失败显式降级 inbox 留痕；协议级测试（真实 TCP server 断言命令序列）。未覆盖：附件 MIME、8bitMIME 协商（需要时再扩）
- [x] **实体图生产者**（2026-11-17）：修复 entity_nodes/edges 无写入方——图 Tab 恒空、Neo4j graphSync 永远"无实体图数据"。ueba 订阅 alert-detected（节点+风险，kind 从事件 actor 推断）/alert-fused（边）事件驱动 + 装配时存量幂等补建；图数据=实体节点+风险分+资产。诚实注记：same-incident 跨实体边在当前关联键（含 entity）语义下结构上不可产生，边生产代码保留待关联规则扩展
- [x] **外部依赖熔断**（2026-11-20，对齐原 FEAT-016）：`lib/circuit.js` 零依赖三态熔断器（CLOSED → 连续 3 失败 OPEN 冷却 30s → 半开单探测恢复）——四个接入点：intel/OpenSearch 检索（OPEN 零探测直回进程内）、infra Neo4j 图查询+graphSync 定时双写（OPEN 跳过省空跑）、lakeQuery（OPEN 快速失败替代连接超时，SQL 业务错误不进计数）、connectors 调度轮询（OPEN 跳过轮次；手动 `aisoc_poll_connectors` manual 强制探测=半开恢复入口）；health.circuits 暴露 + 运营页 infra 卡片"⚡熔断中"徽标（82 tests）
- [x] **对外签名 webhook 推送**（2026-11-20，FEAT-022 收口）：`lib/webhooks.js` 事件订阅分发器——`notifier.webhooks=[{name?,url,secret,events?}]` 订阅总线事件（默认 alert-detected/alert-fused）出站 HMAC-SHA256 签名 POST（`X-Aisoc-Signature: sha256=HMAC(secret, ts.body)`，GitHub webhook 同构）；至少一次投递（失败退避重试 1 次，终态失败进审计留痕不进 DLQ）；secret 缺失装载期 fail-fast；secret 永不回显；与 notifier.webhook（单 URL 通知）职责区分（86 tests）
- [x] **告警侧 ATT&CK 动态推断**（2026-11-17）：`lib/attack.js` 行为信号表（22 条信号，与 starter-rules 语义镜像——audit.log.clear→defense-evasion/T1070.001、storage.object.download>1GB→exfiltration/T1567 等）；优先级 规则声明 > 行为推断 > unknown，`alert.tactic_source=rule|inferred|unknown` 诚实标注；loadRules 放宽 tactic/technique 可选；下游全链路受益（关联键 {entity}:{tactic}、playbook trigger.tactic、triage LLM 提示、top_tactics）；MITRE 战术清单单点化（console/attack 共享）；页面告警行"推断"角标；SCHEMA_VERSION 6（alerts.tactic_source 轻迁移）
- [ ] 多实例 profile（原 FEAT-024，低优先）
- [ ] 冒烟 CLI（原 FEAT-019，被 plugin_health 部分替代，看需求）

## 3. 已知技术债（有实测数据，测试护栏齐全）

- [x] **appendAudit O(1) 化**（2026-11-17）：链尾状态内存恢复，append 不再全量拉取+排序；sqlite 驱动（生产默认）收益完全兑现。附注：json 驱动下瓶颈移至其 flush 全量序列化（驱动固有，量大用 sqlite）
- [x] **verify 结果缓存**（2026-11-17）：方案修正——db 层**不做**缓存（绕过 API 的篡改必须每次重放可见，宁可慢不可错），消费层落地：console.buildAudit / healthSnapshot 按 audit_log count 门控缓存，页面轮询免 O(n) 重放；显式验证工具保持全价
- [x] **错误类型统一**（2026-11-17）：escalate.js 3 处裸 `Error` → `AisocError`（NOT_FOUND/BAD_REQUEST，404/500 语义区分）
- [x] **装配表驱动**（2026-11-17）：adapter 17 个装配块 → `SERVICES` 元数据表（key/enabled/mount/after）循环装配——门控条件（config 开关 + 依赖 service 存在性）显式化，加新 service 只在表尾追加一项；hunt 双挂载（hunt/retention）、detect 种子规则/rules_dir 导入、intel KEV 调度、infra 自动初始化以 after 钩子保留；行为 100% 等价（76 测试全绿）
- [x] 小重复（2026-11-20）：note id 5 处 → `newId('note')`；审计 action 字面量 25 个调用点 → `lib/audit-actions.js` 常量表（18 唯一值单点登记——审计查询按字符串精确匹配，拼写漂移=漏查）
- [x] 文档：architecture.md §14 端点计数修正（38 = 26 只读 + 12 写，2026-11-20 复核）

## 4. 发布链尾巴

- [ ] **npm publish**：tag/Release/tgz 已就绪（v0.2.1，2026-11-20）；**仅剩 registry 发布**——等你终端 npm login 后执行 npm publish（release.md §4 ③）
- [x] **Node 20 engines 诚实化**（2026-11-20）：engines `>=20` → `>=22`（Node 20 已于 2026-04 EOL；test script glob 需 Node 21+，声明与真实要求一致）
- [x] **GitHub Release**（2026-11-20）：v0.2.1 定版 + tag + Release（tgz 附件）

## 5. 建议执行顺序

1. P0 技术债三项（§3 前 3 条，约 20 分钟，性能保险 + 行为改善立现）——✅ 已完成
2. 设置面板（§2 首项，最大体验缺口）——✅ 已完成
3. SMTP 通道（§2 次项）——✅ 已完成
4. 装配表驱动（加第 12 个服务之前）——✅ 已完成
5. patch bump v0.2.1 + npm publish（发布链收口）——定版/tag/Release ✅，npm publish 待登录

## 6. 原版 AiSOC-23.6.0 能力对照 / gap 分析（2026-11-20 全库盘点）

> 基线：原版 20 个业务服务（compose 30+ 容器）、97 连接器、7408 检测规则（2966 可执行）、62 剧本、68 狩猎假设包、marketplace 7588 项。
> 插件定位是本地嵌入式引擎——以下按"对单进程形态的适配性"过滤后的差距，**已对齐的不列**（检测引擎/关联/AI triage/UEBA/狩猎/剧本+审批/证据包/案件 SLA/KEV/报表导出/审计哈希链/事件湖·图·全文三服务/通知四级+签名 webhook/设置面板/ATT&CK 映射/演示数据）。

### 6.1 A 类——引擎内可承载，价值高（2026-11-20 全部收口）

- [x] **滑动窗口规则**（复核修正：**FEAT-115 早已实现**，§6 初版判断有误）——`window: {count, within_ms}` 声明式聚合 + `window_state` 持久化 + 按实体分桶去重；本次补 starter 示例规则 `R-AUTH-BRUTE-FORCE-WINDOW`（5 分钟 5 次登录失败）。原版的"有序序列"（3 条）仍未做——序列语义（A 后 B）与计数窗口是两套引擎，有真实用例再扩
- [x] **IOC 富集 fan-out**（2026-11-20）：`intel.enrichIoc` 本地优先 → 未命中按类型查询 AbuseIPDB（IP 信誉）/VirusTotal（IP/域名/hash 多引擎）并行 fan-out；opt-in 配置 `intel.abuseipdb_api_key`/`intel.virustotal_api_key`（secret 字段）；外呼走熔断器 + 1h TTL 缓存（上限 500 条）+ 审计留痕；同步 `enrich`（playbook 动词用）保持原语义零破坏
- [x] **蜜罐 honeytokens**（2026-11-20）：`honeytokens` 表（api_key/account/file/endpoint 四类）+ 订阅 event-raw 全文比对（identifier ≥8 字符防误配）→ first-touch 直通 critical 告警（不依赖规则命中）；每蜜罐每日去重；kind→tactic 诚实映射；Agent 工具 3 个 + console 只读端点 + 独立"蜜罐"面板 Tab；schema v7
- [x] **ATT&CK 覆盖漂移时间序列**（2026-11-20）：`attack_coverage_snapshots` 按日快照（coverage 端点幂等 upsert）+ 近 30 天历史 + 与上一快照 diff（pct_delta/gained/lost 战术）；覆盖页"覆盖漂移"卡片
- [x] **规则级 FP 统计**（2026-11-20）：alerts verdict（tp/fp/benign/needs_human）按 rule_id 聚合——样本 ≥3 才给率（诚实：小样本不下结论）；coverage 端点 `rule_health` + tuning 行 fp_rate；覆盖页"规则健康"卡片（≥40% 红/≥20% 橙）+ 抑制引导
- [x] **预置内容包（部分）**（2026-11-20）：starter 剧本 2 → 4（新增凭据攻击响应 PB-CRED-RESPOND、横向移动遏制 PB-LATERAL-CONTAIN）+ 窗口规则示例；狩猎假设包无种子基建（hunt 是 Agent 工具创建式），未做——有需求再立
- [x] **报告定时生成+邮件投递**（复核修正：**已实现**，§6 初版判断有误）——reports scheduler.every(digest_interval_ms) + notify 通道投递

### 6.2 B 类——外部生态对接，opt-in（有真实集成需求再做）

- [ ] **ChatOps 审批卡**（Slack/Teams）：剧本审批出站到 IM 卡片（HMAC 签名按钮，ack/deny/escalate 三选项 + 超时自动升级）——签名 webhook 已有基础，差入站回调路由
- [ ] **工单系统对接**（Jira/ServiceNow/PagerDuty）：本地工单台账已有，外部工单镜像推送（playbook create_ticket 动词出站）
- [ ] **情报互操作**（TAXII server / MISP 推送）：IOC 出站共享协议
- [ ] **SIEM 回写**（create_notable_event）：调查结论回推上游 SIEM

### 6.3 C 类——不适配本地引擎形态，明确不做（记录避免反复讨论）

- 微服务拆分/Kafka 脊柱/Ollama 本地模型容器（triage 走宿主 LLM 通道，语义已对齐）
- 多租户 MSSP / SSO·SCIM·MFA 企业认证 / HA 部署（宿主平台职责）
- osquery TLS 端点管理面 / EASM 主动扫描 / 移动 App（超插件边界）
- 97 连接器矩阵 / 联邦搜索 SPL·KQL·ES|QL 翻译（外部 SIEM 凭据体系，本地引擎无意义）
- marketplace 分发体系 / mesh 社区情报 / eval·benchmark 工程化（生态级，非插件级）

### 6.4 建议节奏

1. ~~滑动窗口规则~~ —— 已实现（FEAT-115 复核）
2. ~~IOC 富集 / 蜜罐 / 覆盖漂移 / FP 统计 / 预置剧本~~ —— 2026-11-20 全部落地
3. ~~有序序列规则~~ —— 已实现（v8，`sequence_state` 游标 + `advanceSequence` 纯函数，dry-run 状态机模拟）
4. ~~狩猎假设包种子~~ —— 已实现（v8，hunts/ 12 个 JSON 包：假设 + 封闭模板 + 可选定时）
5. ~~UEBA 行为基线 / 剧本控制流 / 动词本地真实化 / 检测内容包~~ —— 2026-11-22 v8 全部落地（详见 CHANGELOG 0.3.0；对照 `docs/gap-analysis.md` §4.8 全部收口，其中 UEBA/AI 调查深度两项系 roadmap 初版"已对齐"高估的修正）
6. B 类（ChatOps/工单对接/TAXII/SIEM 回写）按真实集成需求触发，不预做
