# dsh-plugin-aisoc vs AiSOC-23.6.0 能力 Gap 分析

> **状态更新（2026-11-22，v0.3.0）**：§4.7 六项新发现中五项已收口（序列规则/剧本执行步骤/UEBA 行为基线/调查预算外的控制流面/入站回调前置——详见 CHANGELOG 0.3.0），仅「Copilot per-claim 引用标注」仍开放；§4.4/§4.5 中 UEBA 与调查深度的差距按 v8 范围部分收敛（行为基线✓、异常回流✓、多步编排仍为单调用形态）。本文其余部分保留盘点时原貌，作为 v0.3.0 之前的基线记录。

> 基线：**AiSOC-23.6.0**（`D:\ai-soc-project\AiSOC-23.6.0`，2026-11-20 发布，设计文档见 `D:\ai-soc-project\AiSOC-23.6.0-设计文档.md`）对比 **dsh-plugin-aisoc v0.2.2**（`package.json`）。
> 方法：对插件全部 19 个 service（`lib/services/`）、tools/registry、schema、starter 数据逐文件核实，与原版 20 个服务树、编译产物（`detection_ruleset*.json`、`windowed_ruleset.json`）、`docs/openapi.yaml` 逐项对照；**所有数字均为代码实测**，附路径证据。
> 与 `roadmap.md` §6 自查的关系：§6 是插件自己的 gap 清单（2026-11-20）；本文独立复核后**确认其大部分结论，修正 2 处高估**（§5），并补充 6 项其未列出的缺口（§4.7）。
> 日期：2026-11-21。

---

## 1. 总体结论

插件是**语义对齐、规模缩小约两个数量级**的嵌入式 mini-SOC：

- **链路形状一致**：摄取 → 规则检测 → 关联聚簇 → AI 分诊（grounding 门）→ needs_human 自动立案 → 调查/剧本/工单 → 结案，全程审计哈希链 + 台账 + 证据包，默认关闭的自治——这些"内建语义"与原版逐条对齐。
- **五个维度存在结构性缺口**：①规则/剧本/狩猎等**内容资产规模**（7 vs 7,408 条规则）；②**接入面**（0 个厂商连接器 vs 97 个 + 4 类采集器 + 5 类情报 feed）；③**响应执行真实性**（动作是模拟效应 vs 真实触达厂商 + 回查验证）；④**AI 调查深度**（单次调用 vs LangGraph 多节点 DAG + 调查 swarm）；⑤**企业治理**（无 RBAC/SSO/SCIM/MFA/多租户）。
- 其中第②③⑤在 `roadmap.md` §6.3 已被**明确排除**（定位为宿主平台职责 / 形态不适配）；第①④部分在 §6 有列出，**部分被高估为"已对齐"**。

---

## 2. 已对齐能力（代码核实，逐条确认）

| 能力域 | 插件实现 | 证据 |
|---|---|---|
| 摄取归一化 | OCSF-lite 归一化 + 活动投影（actor/action/resource/location/outcome）+ connector_type 通道标注 | `lib/services/ingest.js`、`lib/projection.js` |
| 计数窗口规则 | `window:{count,within_ms}` 声明 + `window_state` 持久化 + 按实体分桶；非法声明拒绝导入 | `lib/services/detection.js`（`validWindow`/`windowReached`） |
| 关联聚簇 | 关联键（含 entity:tactic）→ incidents；同 incident 去重 | `lib/services/correlation.js` |
| AI 分诊 + grounding 门 | 三级降级 LLM（宿主 `ctx.llm`/`stream` → BYOK OpenAI 兼容 → 确定性规则），判决路径标注（llm/byok/deterministic）；grounding 门：verdict 封闭枚举、confidence ∈[0,1]、rationale 必须引用证据内实体/规则、推荐动作封闭动词表；失败诚实降级 needs_human | `lib/llm.js`、`lib/services/triage.js`（`groundVerdict`/`AISOC_GROUNDING_FAILED`） |
| Investigation Ledger | 分诊/调查全程留痕（`runs` + 事件），判决路径可追溯 | `lib/services/ledger.js` |
| 证据包 | sha256 内容哈希 + 可选 HMAC-SHA256 签名（`config.evidence.signing_key`），同输入→同字节可复验 | `lib/services/evidence.js` |
| 审计哈希链 | append-only + seq 单调 + SHA-256 链式哈希 + 篡改精确检出 + 重密封（只重写链接字段）；告警/案件/事件无物理删除 | `lib/storage/*.js`、`lib/audit-actions.js` |
| 案件闭环 | needs_human 自动立案（可关）+ 同告警去重 + SLA（`cases.sla_hours`）+ 工单台账 + judge note + 结案 | `lib/services/console.js`、starter 配置 |
| 升级通知 | escalate service（对应原版 escalations） | `lib/services/escalate.js` |
| 通知 | 四级通道（inbox/notifier/webhook/SMTP），SMTP 零依赖客户端（明文/STARTTLS/smtps + AUTH PLAIN + CRLF 注入过滤） | `lib/notifier.js`、`lib/smtp.js` |
| 外发签名 webhook | HMAC-SHA256 出站订阅分发（`X-Aisoc-Signature`，GitHub 同构），至少一次投递 + 失败审计留痕 | `lib/webhooks.js` |
| 蜜罐 | api_key/account/file/endpoint 四类，first-touch 直通 critical、每蜜罐每日去重 | `lib/services/honeytokens.js`（schema v7） |
| 威胁情报（入站基础面） | CISA KEV 定时轮询 + CSV 导入 + IOC 富化 fan-out（AbuseIPDB/VirusTotal，opt-in key，熔断 + 1h TTL 缓存）+ retro 回扫（opt-in） | `lib/services/intel.js` |
| 狩猎 | 封闭模板 + 参数白名单（无自由 SQL）+ 定时执行 + `retro-ioc-sweep` | `lib/services/hunt.js`（20 个模板） |
| 剧本治理 | 三重门控（playbook.auto + tenant_enabled + 剧本级 auto_trigger）、approve 步、TTL 超时回退 | `lib/services/playbook.js` |
| 响应动作语义 | 能力契约三级（notify/write/destructive）+ autonomy 三开关 + 审批门 + 幂等键 + 执行验证；解除动词与执行动词一一配对 | `lib/services/actions.js` |
| ATT&CK 映射 | 规则声明 > 行为推断（22 条信号表）> unknown，`tactic_source` 诚实标注；覆盖漂移按日快照 + 30 天历史 + diff；规则级 FP 统计（样本 ≥3 才给率） | `lib/attack.js`、console coverage 端点 |
| 合规框架 | SOC 2 / ISO 27001 / NIST CSF 控制项映射展示 | `lib/services/console.js` |
| 报表 | 定时 digest + SMTP 投递 + export_report/export_evidence | `lib/services/reports.js` |
| 设置面板 | 运行时配置覆盖层（白名单单点派生、secret 不回显、变更进审计、锁定域只读） | `lib/services/settings.js` |
| 熔断器 | 零依赖三态熔断（intel/infra/lake/connectors 四接入点），OPEN 零探测直回进程内 | `lib/circuit.js` |
| 外部基础设施 | ClickHouse（只读 SQL 门）/ Neo4j（图加速）/ OpenSearch，opt-in，不可达自动回退进程内，不阻断主链路 | `lib/services/infra.js` |
| 演示数据 | `aisoc_load_demo_data` 全量演示场景 | `lib/data/demo-fixtures.js` |

---

## 3. 规模级差距一览（同一能力的量级差）

| 维度 | AiSOC-23.6.0 | 插件 v0.2.2 | 倍率 |
|---|---|---|---|
| 检测规则 | 7,408 条磁盘 / 2,966 条可执行（native 1,172 + Sigma 1,770 + threat-anomaly 24）+ curated 精选 601 条 | **7 条** starter 规则 | ~1,000× |
| Sigma 导入管线 | `compile_sigma_ruleset.py`（3,132 条考虑、1,362 条拒绝并记录原因） | 无 | — |
| 窗口规则 | 76 条（73 计数 + 3 序列） | 计数窗口机制已实现；**有序序列未做**；starter 仅 1 条窗口规则 | — |
| 厂商连接器 | 97 个 + 14 个厂商专属归一化 profile + 4 类采集器（S3+SQS / GCP Pub/Sub / Azure Event Hubs / syslog-CEF）+ 44 事件类型 × 10 源目录 | **0 个厂商**——仅通用 URL 轮询 profile（name/url/headers，数组/envelope/NDJSON 解析） | — |
| 威胁情报 feed | KEV + TAXII 2.1 + MISP + OpenCTI + OTX（+ 出站 MISP/TAXII server） | KEV + CSV + AbuseIPDB/VirusTotal 富化 | 5 类 → 1 类 |
| 狩猎库 | 68 个假设 YAML（每个必带一正一负验证场景）+ 114 字段编译校验 | **20 个**内置封闭模板，无假设包种子基建 | ~3.4× |
| 剧本库 | 25 场景 YAML + 64 个 pack 场景（89 项） | **4 个** starter 剧本 | ~22× |
| 剧本步骤类型 | **27 种**（`packages/types/src/playbook.ts`） | **5 种**（enrich/notify/ticket/approve/action） | ~5× |
| MCP 工具（服务侧） | 19 个（authorize/complete 门控） | 无 MCP 服务（53 个 agent 工具面向宿主，形态不同） | — |
| REST API | 536 path / 663 operation | 38 端点（26 免鉴权读 + 12 token 写） | ~14× |

---

## 4. 缺口明细（按主题分组）

### 4.1 检测与规则资产

- **规则库规模**：7 条 starter（`data/starter-rules.js`：impossible-travel / known-C2 / priv-role / bulk-download / hacktool / log-clear / brute-force-window）vs 7,408 条。无 Sigma/pySigma 导入、无 marketplace 分层（stable/imported/beta/community）、无编译拒绝审计（原版 1,362 条拒绝原因可查）。
- **有序序列规则**：原版 3 条 sequence（`windowed_ruleset.json`）；插件窗口引擎只有 count 语义（`detection.js` 注释自认"序列语义与计数窗口是两套引擎"）。roadmap §6.4 已知未做。
- **规则质量体系**：无 curated 家族精选（原版 ransomware 87 条等）、无 fixtures 正负样本对（原版 1,339+1,339）、无 `rule-ids.lock.json` 防冲突、无 truth-table CI 门。

### 4.2 接入面

- **厂商连接器**：0/97。无 vendor 专属归一化（原版 ingest 14 个 profile：crowdstrike_falcon、okta_system_log、aws_cloudtrail、kubernetes_audit、ai_runtime 等）、无 actor.kind 8 家厂商文档化字段推导（插件 actor_kind 为本地推断）。
- **采集器**：无 S3+SQS CloudTrail（组织 trail + 数据事件 + VPC flow log、resumable cursor）、无 GCP Pub/Sub、无 Azure Event Hubs、无 syslog/CEF 监听。
- **事件目录**：无 `schemas/event_catalog/`（44 事件类型 × 10 源、五级敏感度、启动时 vendored 副本字节比对）。
- **情报互操作**：无 TAXII 2.1 客户端/TAXII server、无 MISP 客户端/MISP 出站推送、无 OpenCTI/OTX。roadmap §6.2 B 类已列（"按真实需求触发"）。

### 4.3 响应执行与生态对接

- **真实厂商动作**：9 个动词（5 对执行/解除 + notify）中除 `send_notification` 外全部 **SIMULATED**（`actions.js` `SIMULATED_EFFECTS`，注释"真实厂商对接为 P4 扩展点"）。原版真实触达 EDR/防火墙/ITSM 并**执行后向厂商回查验证** + 爆炸半径 ≤3 跳门控（`services/actions`）。
- **剧本执行型步骤**：缺 block_ip/block_ioc/isolate_host（作为剧本步骤）、osquery_live_query、disable_user、reset_password、revoke_session、force_mfa、kill_process、quarantine_file、run_av_scan、run_script、search_siem、create_notable_event、investigate、ask_model、verify_user、http、condition、wait、parallel、loop。原版执行语义三分（executed/governed/unimplemented）+ 能力契约 dispatch 分级（"批准剧本 ≠ 授权其步骤包含的一切"）；插件 approve 步 + autonomy 三开关语义对齐，但步骤面窄。
- **ITSM 双向同步**：本地工单台账有（ticket_create/update），无 Jira/ServiceNow/PagerDuty 镜像推送、无 `case_external_refs`、无 HMAC 入站回调。roadmap B 类已列。
- **ChatOps**：无 Slack/Teams 审批卡（原版 slack-bot/teams-bot 两服务 + escalations 的 Teams 卡片升级）。签名 webhook 基础已在，差入站回调路由。roadmap B 类已列。
- **SIEM 回写**：无 create_notable_event（调查结论回推上游 SIEM）。roadmap B 类已列。

### 4.4 AI 调查深度（roadmap §6 将"AI triage"整体列入已对齐——高估）

- **调查编排**：原版 LangGraph StateGraph（auto_triage→triage→enrichment→investigation→attack_path，FP 早退、LLM 失败升级全管道，每节点转移写 ledger、幂等重放、墙钟+token+工具三重预算）；插件为**单次 LLM 调用**出判决/报告（`triage.js`），无多步调查、无预算治理器。
- **调查 swarm**：原版 `app/swarm/` + forensic/recon/responder/report_writer 多 agent 策略体；插件无。
- **攻击路径 agent**：原版基于 Neo4j 图的攻击路径/爆炸半径查询；插件实体图仅 same-incident 邻接（`ueba.js` 自述跨实体边"结构上不可产生"）。
- **ML 融合打分**：原版 Isolation Forest anomaly_score（≥50 告警自训）+ LightGBM LambdaRank priority_score（≥100 条反馈再训，RWLock 热切换，`fusion/app/services/ml_scorer.py`）；插件无 ML，风险分是加权告警和。
- **typed tools 深度**：原版 18 个湖查询/图遍历类深度工具（process_tree、oauth_grants、fleet_ioc_hunt、entity_timeline 等）；插件 53 个工具为扁平 CRUD+查询+治理（面向宿主 agent，覆盖广但无单工具深查）。
- **Copilot 引用层**：原版每条事实声明指向 ledger entry（run+seq），无法引用标 *uncited*；插件分诊 rationale 引用证据实体，但无 per-claim 引用标注。

### 4.5 UEBA 与实体分析（roadmap §6 将 UEBA 整体列入已对齐——高估）

- **行为基线**：原版 Welford 在线统计（增量均值/方差）+ 同群组（peer group）对照 + z-score 平方和评分（封顶 10，critical≥6.0 分级，`ueba/app/services/scoring.py`）+ 异常经 `ueba.anomalies` 回流 fusion 检测管线；插件为**加权告警分**（severity 权重求和 + 高频事件 + retro 命中加成，封顶 100，`ueba.js` `riskOf`）——是风险画像不是行为异常检测。插件代码自述"同伴组/内鬼指标为二期"。
- **实体图 schema**：原版 Neo4j 8 类节点（Host/User/Alert/Case/IOC/Technique/Tactic/ThreatActor）+ 10 类关系 + 攻击路径/爆炸半径（≤3 跳）/MITRE 覆盖查询；插件 entity_nodes/edges（kind: user/service/asset）+ same-incident 边，Neo4j 仅作查询加速双写。

### 4.6 企业安全治理（roadmap §6.3 明确排除——但对单租户自托管仍是缺口）

- **RBAC**：读端点免鉴权、写端点单共享 ingest token；无角色/权限目录/自定义角色/条件收窄/time-boxed elevation/workload identity。原版 `api/app/core/security.py` + 迁移 003/092/159。
- **SSO**：无 SAML 2.0 SP / OIDC RP / per-connection 租户组映射 / JIT 供给。
- **SCIM 2.0**：无（原版 RFC 7643/7644 全写操作进审计链）。
- **MFA**：无 TOTP/恢复码/WebAuthn passkeys/verify 节流。
- **多租户隔离**：schema 有 `tenant_enabled` 布尔（playbook 门控用），但无行级隔离/DML-only 角色/租户级审计链/MSSP 视图。
- **完整性扩展**：无白标品牌（报表/邮件携带组织品牌）、无用量计量（ClickHouse 未 scope meter fail 门）、无 legal hold（原版迁移 088 `alerts_under_legal_hold`；插件 hunt.js 注释提及 retention/legal hold "同文件实现"——核实为 retention 调度，legal hold 未见独立表）。

### 4.7 平台面与生态（多数属 roadmap §6.3 明确排除，列全供对照）

| 缺失能力 | 原版位置 | 备注 |
|---|---|---|
| MCP 服务器（19 工具 + authorize/complete 门） | `services/mcp` | 宿主 dsh agent 部分替代该场景 |
| WebSocket 实时推送 | `services/realtime`（WS fan-out + Web Push） | 插件控制台为**轮询**（lib 内无 ws/sse 实现） |
| Responder 移动端 / PWA（9 路由、离线审批队列、passkey） | `apps/web (responder)`、`apps/mobile` | 宿主平台职责 |
| osquery 全套（TLS 端点 + 6 个查询包 + 5 张扩展虚拟表） | `services/osquery-tls`、`osquery-extensions`、`packs/` | 超插件边界 |
| 紫队仿真 + 检测覆盖率评分执行 | `services/purple-team` | — |
| EASM / FIM / AI estate 主动面 | `apps/web /easm /fim /ai-estate` | 插件 assets 为基础清单 |
| 联邦检索（SPL/KQL/ES\|QL 下推翻译） | `/federated-search` | 外部 SIEM 凭据体系，本地引擎无意义（roadmap §6.3） |
| 规则迁移器（SPL/KQL/EQL → AiSOC，拒绝优于近似） | `packages/aisoc-migrate` | — |
| Mesh 联邦情报（k-匿名、Ed25519、±0.10 封顶） | `services/mesh` | 生态级（roadmap §6.3） |
| Marketplace 分发（7,588 项索引 + curated） | `marketplace/`、`plugins/`（91 插件） | — |
| 评测工程（replay-eval / 模型适配矩阵 / self-play / 基准语料） | `scripts/run_replay_eval*`、`packages/aisoc-benchmark` | — |
| 事件湖 TTL/分层/保留策略（400/365/30 天三表 + tiering） | `services/api/clickhouse/001_init.sql` | 插件 lake 为外部 opt-in 透传 |
| 部署矩阵（Terraform/Helm/fly/railway/coolify/airgap overlay + HA） | `infra/` | 宿主平台职责 |
| 篡改证据之外的治理件 | — | 白标 / 用量计量 / legal hold（见 4.6） |

### 4.8 roadmap §6 未列出的缺口汇总（本文新发现）

1. **有序序列规则**（§6.4 知道但未入缺口清单正文）；
2. **剧本执行型步骤 27→5**（roadmap 只提"预置剧本数量"，未提步骤类型面）；
3. **UEBA 行为基线缺失**（roadmap 误标已对齐，见 §5）；
4. **调查多步编排/swarm/预算治理**（roadmap 误标已对齐，见 §5）；
5. **入站 HMAC 回调路由**（ITSM/ChatOps 前置依赖；插件只有出站签名 webhook）；
6. **Copilot per-claim 引用标注**（uncited 诚实标注机制）。

---

## 5. 对 roadmap §6 自查结论的修正

| roadmap §6 声明 | 复核结论 |
|---|---|
| §6"已对齐的不列"清单含 **UEBA** | **部分高估**：插件是加权告警风险画像，无 Welford 行为基线 / 同群组 / z-score / 异常回流管线——行为异常检测这一核心语义缺失 |
| §6"已对齐的不列"清单含 **AI triage** | **部分高估**：分诊调用 + grounding 门对齐；但调查编排（LangGraph 多节点）、swarm、攻击路径 agent、预算治理、ML 打分缺失 |
| §6.1"预置内容包（部分）" | 属实且诚实（4 剧本 + 窗口规则示例；狩猎种子未做） |
| §6.1 A 类六项收口（窗口规则/IOC 富化/蜜罐/覆盖漂移/FP 统计/报表定时） | 全部属实（代码逐项核实） |
| §6.2 B 类四项未做 | 属实（ChatOps 卡 / 工单对接 / TAXII·MISP / SIEM 回写） |
| §6.3 C 类明确不做 | 属实；本文 §4.6–4.7 照单收录以保证清单完整性 |
| 其余剩余项（序列规则、狩猎种子） | 与本文 §4.1 一致 |

---

## 6. 插件独有 / 形态差异（非缺口，避免误判）

- **跨插件扩展点**（`aisoc.tab` slot 注入 + registerEndpoint/registerTool/bus 订阅，同权同责）——原版对应形态是 marketplace 插件 SDK，机制不同。
- **面向宿主 agent 的 53 工具 + 38 端点**：原版 536 端点面向自有控制台；插件把交互面让渡给 dsh 宿主（页面 13 Tab + agent 工具），是形态差异不是单纯缺失。
- **三级 LLM 降级（宿主→BYOK→确定性）**：原版捆绑 Ollama 容器；插件借用宿主模型通道，语义对齐（判决路径可追溯）。
- **熔断器**：插件为本地引擎形态补的健壮性件（原版以 cursor/backpressure 表达同类关切）。
- **零外部依赖单进程 + JSON/sqlite 双驱动**：原版 20 服务树 + 6 数据库。

---

## 7. 建议优先级（若继续收敛差距）

1. **P0（引擎内可承载、价值最高）**
   - UEBA 行为基线：Welford 在线统计 + z-score 评分 + 异常回流检测管线（纯本地可实现，修正"已对齐"高估的真实缺口）；
   - 剧本控制流步骤（condition/wait/parallel/loop）+ 本地可生效的执行动词（disable_user/reset_password/revoke_session/force_mfa 等，对本地子系统真实生效而非模拟）；
2. **P1（内容资产）**
   - Sigma 子集导入（建议从 curated ransomware 家族 87 条起步做可行子集 + 拒绝原因留痕，复用原版"拒绝优于近似"语义）；
   - 有序序列规则引擎（A 后 B 语义独立窗口）；
   - 狩猎假设包种子基建（YAML → 封闭模板编译，带正负验证场景）；
3. **P2（入站通道）**
   - 入站 HMAC 回调路由（ITSM/ChatOps 共同前置）→ ChatOps 审批卡 / 工单镜像推送；
   - TAXII 2.1 客户端（MITRE ATT&CK feed 开箱可用）；
   - RBAC 最小版（console 角色 + 写端点按权限分级，读端点保持现状或加可选门）；
4. **P3（按真实需求触发，对齐 roadmap B 类节奏）**
   - MISP 出站推送 / TAXII server / SIEM 回写 / MFA / 多租户。

---

## 附：核对命令备忘

```bash
# 规则/窗口编译产物计数（原版）
python -c "import json;print(json.load(open('services/fusion/app/data/detection_ruleset.json'))['count'])"
# 插件服务/工具清点
ls dsh-plugin-aisoc/lib/services/ && node --test "dsh-plugin-aisoc/test/*.test.js"
# 原版数字自检
cd AiSOC-23.6.0 && make stats
```
