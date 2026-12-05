# dsh-plugin-aisoc 设计文档（dsh/Cordis 原生重构版）

> 版本：v0.2.1（v0.2 框架重构 + 全能力对照核查，新增 escalate/notifier/成本/报告/自观测等缺口补齐，见 §12）
> 编写日期：2026-11-13
> 需求来源：AiSOC 23.4.0 设计文档（`D:\ai-soc-project\AiSOC-23.4.0-设计文档.md`，及仓库 `docs/architecture/README.md`）
> 框架依据：dsh（Cordis 插件体系）——`apply(ctx, config)`、`inject`、`ctx.tools`、事件总线、Client 页面、Schemastery 配置
> 配套文档：`docs/development-plan.md`（工程流程继续有效）、`docs/tool-spec.md`

---

## 0. 设计立场的变化（v0.1 → v0.2）

| | v0.1 | v0.2（本版） |
|---|---|---|
| 组织方式 | 按 AiSOC 微服务逐个"翻译"成插件模块 | 按 **Cordis 原生概念**（Service / 子插件 / inject / 生命周期 / 事件总线）划分模块 |
| 模块边界 | 引擎层大目录 `lib/engine/*` 内部互相 import | 每个领域是一个 **独立 Service**，声明自己的 `inject`，通过 `ctx.aisoc.*` 互相访问，不直接 import 对方内部 |
| 生命周期 | 靠入口 `apply()` 手工编排启停 | 每个 Service 自己管理 `ready`/`dispose`，宿主卸载即整体有序停机 |
| 解耦机制 | 内存队列常量模拟 Kafka | **dsh 事件总线是唯一解耦点**（对应 Kafka 脊柱地位），Service 之间只通过事件和 ctx 服务接口通信 |
| 复刻验证 | 引擎黑盒测试 | 每个 Service 独立可测、可单独禁用（对应 AiSOC CORE profile 的"可裁剪部署"思想） |

**本版确定为 Embedded 单模式**（v0.1 设计中并行的 Remote/远端客户端形态已裁剪）：插件不连接外部 AiSOC 实例，全部引擎内嵌。不变项：诚实降级清单、存储表设计、工具语义、安全设计（见 v0.1 与本文第 7~9 节）。

---

## 1. 顶层结构：一个根插件 + N 个子 Service

Cordis 的正确用法不是把所有逻辑塞进一个 `apply()`，而是**根插件只做装配**，每个领域注册为子 Service。这与 AiSOC 的微服务拆分形成同构：AiSOC 用进程边界解耦，dsh 插件用 Service 边界解耦。

### 1.1 插件包结构

```
dsh-plugin-aisoc/
├── index.js                    # 根插件：声明 name/inject/Config，按依赖序 ctx.plugin() 装配
├── cordis.patch.yml            # profile 挂载
├── lib/
│   ├── config.js               # Schemastery schema（按服务分节聚合，见 §6）
│   ├── adapter.js              # dsh 契约隔离层：llm/scheduler/server/notifier 差异收口（§2.4）
│   ├── services/               # 每个 Service 一个文件，自包含
│   │   ├── db.js               # aisoc.db       存储与迁移
│   │   ├── ingest.js           # aisoc.ingest   摄取/归一化/投影
│   │   ├── detection.js        # aisoc.detect   单事件 + 窗口规则 + overlay
│   │   ├── correlation.js      # aisoc.corr     关联成 incident
│   │   ├── ledger.js           # aisoc.ledger   调查台账（只追加）
│   │   ├── triage.js           # aisoc.triage   LLM 分诊 + 多步调查
│   │   ├── playbook.js         # aisoc.playbook 步骤引擎 + 审批暂停
│   │   ├── actions.js          # aisoc.actions  动作执行 + 能力契约
│   │   ├── intel.js            # aisoc.intel    KEV 情报 + retro 扫描
│   │   ├── ueba.js             # aisoc.ueba     实体风险
│   │   ├── escalate.js         # aisoc.escalate 告警认领时钟 + 升级阶梯
│   │   └── console.js          # aisoc.console  Client 页面 + HTTP 路由
│   ├── tools/                  # 工具定义薄壳：schema + 调 ctx.aisoc.* + 结果裁剪
│   │   ├── alerts.js  assets.js  tickets.js  intel.js      # MVP 既有（实现改为指向内嵌引擎本地表）
│   │   └── engine.js  cases.js  playbook.js  ledger.js     # 引擎新增
│   └── storage/
│       ├── driver.js           # 驱动接口：sqlite / json 双实现
│       └── migrations/001_init.sql ...
├── rules/                      # starter 检测规则（AiSOC YAML 子集）
├── playbooks/                  # 开箱 Playbook（YAML）
├── hunts/                      # 封闭 schema 狩猎模板
├── data/                       # connector-profiles、mitre 映射、demo fixtures
└── test/                       # 每个 Service 一个 .unit.js（离线，mock db/llm）
```

### 1.2 根插件入口（装配序 = 依赖序）

```js
// index.js
import { config } from './lib/config.js'
import { load } from './lib/services/index.js'

export const name = 'aisoc'
export const inject = ['tools', 'logger', 'scheduler', 'server']   // llm 可选，见 §2.4
export const Config = config                                       // Schemastery

export function apply(ctx, config) {
  // 装配顺序即依赖序；每个子 Service 自声明 inject，缺失时 Cordis 自行报错
  for (const service of load(ctx)) ctx.plugin(service)
}
```

`lib/services/index.js` 按序导出：`db → ingest → detection → correlation → ueba → ledger → triage → actions → playbook → intel → escalate → console`。每个 Service 都是 `inject: [...], apply(ctx, cfg)` 的标准 Cordis 子插件——**AiSOC 的"服务编排"被 Cordis 的依赖注入取代**。

---

## 2. 框架契约：dsh 概念 ↔ AiSOC 概念的对应

### 2.1 概念映射总表

| dsh / Cordis 概念 | 承担的 AiSOC 职责 | 复刻要点 |
|---|---|---|
| 根插件 `apply()` + 子 Service 装配 | docker-compose 服务编排 | 装配序=依赖序；单 Service 可通过配置整体禁用（CORE profile 可裁剪思想） |
| `inject` 声明 | 服务发现 / 服务间调用 | 声明式依赖，缺依赖=拒绝加载（对应 AiSOC 配置非法拒绝启动） |
| **事件总线 `ctx.emit/on`** | **Kafka 脊柱** | 见 §3 事件契约表；生产者不关心消费者，消费者不关心生产者 |
| `ctx.tools.define` | REST API + MCP | Agent 工具面（§5），全部直调内嵌引擎 |
| `scheduler`（或 ctx 定时任务） | 后台 worker × 12 | 分诊消费、KEV 轮询、retention、审批超时、retro 扫描 |
| `dispose` 生命周期 | 审批持久暂停 / 优雅停机 | 卸载时暂停 run 落库、abort pending、flush 队列（§4） |
| Schemastery `Config` | `.env` + 各服务 config | 单 schema 分节，敏感字段掩码标记 |
| Client 页面 / server 路由 | Next.js 控制台 + realtime WS | §8：六页面 + 事件推送 |
| DSH workflow | Playbook 编排能力（部分） | 见 §7 决策：自有步骤引擎，不外推给 workflow |

### 2.2 Service 一览（对应 AiSOC 服务）

| dsh Service | 复刻自 | 自身 inject | 对外接口（ctx.aisoc.*） |
|---|---|---|---|
| `aisoc.db` | Postgres + migrations + RLS 语义 | logger | `query/exec/tx/migrate/verifyAuditChain` |
| `aisoc.ingest` | services/ingest | db, logger, scheduler | `ingest(events, meta)`, `registerConnector(profile)` |
| `aisoc.detect` | services/fusion（检测+overlay） | db, logger | `onRawEvent(ev)`（事件驱动）, `loadRules()`, `toggleRule()` |
| `aisoc.corr` | fusion Correlator | db, logger | `onAlert(alert)` |
| `aisoc.ueba` | services/ueba（v8 含行为基线） | db, scheduler | `riskOf(entity)`, `graphOf(entity)`, `baselineOf(entity)`, `anomaliesList()`, `ackAnomaly(id)`, `observeEvent/ sweep` |
| `aisoc.ledger` | 008 迁移三表 | db, logger | `startRun/appendEvent/finishRun/getRun`（只追加） |
| `aisoc.triage` | services/agents | db, ledger, logger, adapter(llm), scheduler | `onFusedAlert(alert)`, `investigate(alertId)` |
| `aisoc.actions` | services/actions（v8 本地真实化） | db, logger, adapter | `execute(verb, ctx)`, `verify(actionId)`, `enforcedList()`, `release(kind, value, state)` |
| `aisoc.playbook` | agents/playbook | db, actions, ledger, logger, scheduler | `onAlert(alert)`, `run(pbId, alertId)`, `approve(approvalId, by)` |
| `aisoc.intel` | services/threatintel | db, logger, scheduler, detect | `onSchedule()`, `enrich(ioc)`, `retroSweep()` |
| `aisoc.escalate` | services/escalations | db, logger, scheduler, adapter(notifier) | `onAlert(alert)`, `ack(alertId, by)`, `dueEscalations()` |
| `aisoc.console` | apps/web 精简 + realtime | server, db, logger | 注册路由/页面；转发事件总线为页面推送；`/aisoc/api/health` 自观测 |

### 2.3 Service 间只走两条路

1. **事件总线**（异步、跨领域）：`ingest → detect → corr → triage → playbook` 的主链路全走事件，任何一个 Service 禁用后链路自动截断而非报错——这是对 AiSOC "Kafka 是解耦边界" 的直接翻译。
2. **ctx 服务接口**（同步、查询型）：如 `playbook → actions.execute()`、`tools → ctx.aisoc.*`。禁止反向依赖与循环依赖（Cordis inject 图天然保证）。

### 2.4 adapter：dsh 契约唯一收口

`lib/adapter.js` 包住三处"宿主能力可能不存在"的差异，全插件其他代码不得直接触碰宿主 API：

- **llm**：优先 `inject: ['llm']` 的宿主模型；无则用配置的 OpenAI 兼容 endpoint（BYOK）；再无 → 确定性降级（verdict 由 severity/ATT&CK 规则表给出，标注 `path: 'deterministic'`）。复刻 AiSOC "rail 标注回答路径"。
- **scheduler**：统一封装为可取消的任务句柄，`dispose` 时全部停止；审批超时等"必须最终执行"的任务改为**落库时间戳 + 启动时补偿扫描**，不依赖进程存活。
- **server/pages**：Client 页面能力探测，不可用则降级只读 HTML 路由。
- **notifier**：notify 步骤 / 审批请求 / 升级通知的**送达收口**。优先级：dsh 宿主通知能力 → 配置的签名 webhook → SMTP → 仅落库（console 待办列表兜底）。每次送达记录结果，失败重试不重复（幂等键），对应 AiSOC 的 slack-bot/teams-bot/web-push 通道。

---

## 3. 事件总线契约（对应 Kafka topic）

事件名以 `aisoc/` 前缀占命名空间。payload 一律 `{ tenant, ...data }`，与 AiSOC topic 常量同名对齐：

| 事件名 | 对应 AiSOC topic | 生产者 | 消费者 |
|---|---|---|---|
| `aisoc/event-raw` | `aisoc.raw_events` | ingest | detect（窗口/序列）、ueba（行为基线）、honeytokens、actions（enforced 反查）、console(计数) |
| `aisoc/event-promotable` | （fusion 提升判定） | ingest | detect（vendor finding / severity≥high 才产告警） |
| `aisoc/alert-detected` | （fusion 单告警） | detect、intel(retro)、ueba(v8 回流)、honeytokens、actions(R-ENF) | correlation、ueba（图+风险）、webhooks |
| `aisoc/alert-fused` | `aisoc.alerts.fused` | correlation | triage、playbook、console、ueba |
| `aisoc/case-created` | （cases） | correlation | console |
| `aisoc/triage-completed` | （agents 输出） | triage | console、playbook（条件读 verdict）。⚠️ 旧文档写 `triage-done`，以代码为准 |
| `aisoc/approval-requested` | （081 审批） | playbook | console（待审批队列）、DSH 侧通知 |
| `aisoc/playbook-completed` | （剧本完成） | playbook | console |
| `aisoc/action-executed` | （actions 结果） | actions | console、audit |
| `aisoc/alert-escalated` | （escalations 升级） | escalate | console、adapter.notifier |
| `aisoc/intel-updated` | `aisoc.threat_intel` | intel | intel 自身触发 retroSweep、console |

约束：
- 事件 payload 必须可 JSON 序列化且 ≤ 64KB（大对象传 id，消费者按 id 查库——对应"Kafka 不传 blob"）。
- **先落库、后发事件**：崩溃恢复时以库为准补扫，不丢不重（对应 AiSOC outbox 语义）。
- 主链路消费失败进 `dlq` 表 + 计数器，提供 `aisoc_replay_dlq` 管理工具。

---

## 4. 生命周期设计（对应 AiSOC 的"暂停可恢复"）

| 阶段 | 根插件 / 各 Service 行为 |
|---|---|
| `apply` | db：开库 + 迁移 → ingest：加载 connector profiles → detect：编译规则集 + overlay → playbook：加载 YAML + 扫描 `paused/expired` run 补偿 → intel/triage：注册定时任务 → console/tools：对外暴露 |
| 运行中 | 定时任务句柄全部登记在 adapter，可枚举可取消 |
| `dispose` | ① scheduler 停新任务；② running 中调查/Playbook run → 状态置 `paused` 全量落库；③ abort 全部 pending 外呼；④ 事件队列 flush（落库未发事件标记 `pending_emit`）；⑤ 关库。**重载后从"暂停"语义恢复**，与 AiSOC 审批暂停同构 |
| 崩溃恢复 | 启动补偿：扫 `paused` run、`pending_emit` 事件、过期审批（标 `expired` 并记 outcome）——"expired 是一种决策" |

---

## 5. Agent 工具面（ctx.tools 注册）

工具按**所属 Service** 分文件注册，薄壳模式：`lib/tools/*.js` 只做 JSON Schema 校验 + 调 `ctx.aisoc.*` + 结果裁剪（`slimAlert()` 等）+ 统一 `{ok, data|error}` 包装。工具描述必须写"何时用/何时不用"（模型选型依据）。

### 5.1 分期清单（编号承接 development-plan 与 v0.1 文档）

**既有 MVP 工具（FEAT-007~014，实现统一改为指向内嵌引擎本地表，不再走 OpenAPI 转发）**：`aisoc_list_alerts / get_alert_detail / list_assets / get_asset_detail / create_ticket / update_ticket / add_judge_note / enrich_ioc`。其参数/返回契约不变（见 `docs/development-plan.md` §5 与 `docs/tool-spec.md`），只是 Gateway 从"HTTP 转发"换成"本地 Service 调用"。

**P2 引擎只读**：

| 工具 | 调用 | 说明 |
|---|---|---|
| `aisoc_ingest_events` | ingest.ingest | payload 同形于 `POST /v1/ingest/batch` |
| `aisoc_search_events` | db | 封闭过滤字段（投影五元组/时间/来源/connector），**无自由查询** |
| `aisoc_list_incidents` / `aisoc_get_incident` | corr | 事件簇 |
| `aisoc_list_rules` / `aisoc_get_rule` / `aisoc_rule_stats` | detect | 规则目录与命中率 |
| `aisoc_list_iocs` / `aisoc_enrich_ioc` | intel | 本地库 + 可选远端富化 |
| `aisoc_get_entity_risk` / `aisoc_get_entity_graph` | ueba | 风险 / 邻接图 |
| `aisoc_get_ledger` / `aisoc_get_run` | ledger | 台账回读（含引用链） |

**P3 引擎写入与治理**：

| 工具 | 调用 | 关键语义 |
|---|---|---|
| `aisoc_investigate_alert` | triage.investigate | 预算限制 + grounding 门 |
| `aisoc_import_rules` / `aisoc_toggle_rule` / `aisoc_suppress_rule` | detect | import 逐条报 accept/refuse+reason；suppress 必填 reason |
| `aisoc_create_case` / `aisoc_update_case` / `aisoc_add_case_note` | db(cases) | 六态状态机 |
| `aisoc_list_playbooks` / `aisoc_run_playbook` | playbook | 手动触发仍过审批门，默认 preview |
| `aisoc_approve_step` / `aisoc_reject_step` | playbook.approve | 审批者 ≠ 发起人；恢复暂停 run |
| `aisoc_set_autonomy` | actions | 按动词授权，destructive 默认禁止 |
| `aisoc_run_hunt` | db+hunts | 封闭模板，值全参数绑定 |
| `aisoc_export_evidence` | ledger+db | 确定性 JSON + hash + HMAC |
| `aisoc_verify_audit_chain` | db.verifyAuditChain | 重放哈希链 |
| `aisoc_load_demo_data` | ingest | 五场景走真实管道，`is_synthetic=true` |
| `aisoc_replay_dlq` | db | 事件总线 DLQ 管理 |
| `aisoc_ack_alert` / `aisoc_list_escalations` | escalate | 认领时钟：P1/P2 告警超时未认领自动升级并通知（escalate） |
| `aisoc_get_costs` | ledger | 按模型/任务维度聚合 token 与成本（triage 记录 cost_usd） |
| `aisoc_export_report` | db | 告警/案件日报周报（Markdown/CSV），scheduler 可定时经 notifier 送达 |
| `aisoc_plugin_health` | console | 自观测：各 Service 状态、队列深度、DLQ 数、调度器状态 |

### 5.2 新增错误码（并入 development-plan §6.2）

`AISOC_APPROVAL_REQUIRED`（附 pending id）/ `AISOC_GROUNDING_FAILED` / `AISOC_BUDGET_EXCEEDED` / `AISOC_SCHEMA_REFUSED`（附 refusal reason）。

---

## 6. 配置 Schema（Schemastery，按服务分节）

```js
// lib/config.js —— 每节对应一个 Service，禁用某节即禁用该 Service（CORE 可裁剪思想）
{
  timeout: 10000,
  rate_limit: { max: 10, interval: 1000 },   // 既有
  ingest:   { enabled: true, ingest_token: '***', connectors: [...] },
  detect:   { enabled: true, rules_dir: 'rules', overlay: {...} },
  triage:   { enabled: true, auto: true, fallback_endpoint: '', fallback_api_key: '***' },
  playbook: { enabled: true, auto: false, tenant_enabled: false, approval_ttl_ms: 86400000 },
  actions:  { enabled: true, autonomy: { notify: false, write: false, destructive: false } },
  intel:    { enabled: true, kev: { enabled: true, interval_ms: 21600000 },
              feeds: [{ kind: 'csv|stix', url: '' }] },        // 二期：TAXII/MISP
  escalate: { enabled: true, ack_timeout_ms: 1800000, ladder_ms: [1800000, 3600000, 14400000] },
  notifier: { kind: 'host|webhook|smtp|inbox', url: '', smtp: {...} },
  hunt:     { enabled: true, schedules: [{ template: '', cron: '' }] },
  console:  { enabled: true },
  retention:{ events_days: 90, alerts_days: 365, audit_days: 730, legal_holds: [] },
  budget:   { max_steps: 12, max_tokens: 50000 },
  demo_mode: false,
}
```

敏感字段（token/key/ingest_token）标记掩码，全链路日志不得出现明文（沿用 FEAT-003 的 `mask()` 并断言测试）。

---

## 7. 设计决策记录（ADR 式，随实现补充）

| # | 决策 | 理由 |
|---|---|---|
| D1 | Service 间主链路走事件总线，不走直接函数调用 | 复刻 Kafka 解耦边界；Service 可独立禁用/测试 |
| D2 | Playbook 用自有步骤引擎（12 步骤子集），不外推给 DSH workflow | 审批持久暂停、幂等键、能力契约分级是安全语义，必须与引擎同生命周期；workflow 若具备等价保证可在二期替换 |
| D3 | AI 能力走 `adapter.llm` 三级降级（宿主 → BYOK → 确定性） | 复刻"每条回答标注路径"，不让插件因缺模型而不可用 |
| D4 | 存储 driver 接口 + sqlite/json 双实现 | Node 20/22 兼容；`node:sqlite`（22.5+）优先 |
| D5 | 事件"先落库后发事件 + 启动补偿" | 复刻 outbox；进程边界不存在，但崩溃边界存在 |
| D6 | starter 规则集走 CI 回放门（必须被看到触发，只降不升） | 复刻 AiSOC prove-gate / 棘轮 |
| D7 | 工具面薄壳化，全部业务在 Service | 工具层可测试、结果裁剪策略集中；不残留 OpenAPI 转发路径 |

---

## 8. Client 页面（console Service）

| 页面 | 复刻自 | 数据源 |
|---|---|---|
| 告警队列 | `(app)/alerts` | `/aisoc/api/alerts` + `aisoc/alert-fused` 实时推 |
| 案件 | `(app)/cases` | cases 表 + 时间线 |
| 检测目录 | `(app)/detection` | 规则 + overlay 管理 |
| Playbook | `(app)/playbooks` | 三开关 + run 历史 + 待审批队列 |
| 情报 | `(app)/threat-intel` | iocs + feed 状态 |
| 总览 | dashboard | 计数 + 空状态引导（加载示例数据，而非全零） |

页面只读 + 轻操作（开关/审批）；重操作一律引导到 Agent 工具（保持单一写入路径，审批门不被绕过）。

---

## 9. 安全设计（继承 v0.1 §9，框架化重述）

- **摄取**：`ingest_token` 必填；无法校验时拒绝写入，绝无 dev bypass（复刻 AiSOC）。
- **自治默认关闭**：`playbook.auto / tenant_enabled / playbooks[].auto` 三开关默认 false；`actions.autonomy` 三级默认 false——全部经 Schemastery 默认值强制。
- **审批**：`approve` 工具校验 审批人 ≠ 发起人、权限层级（dsh 权限模型映射，契约待核实）。
- **台账不可变**：`investigation_events` / `audit_log` 驱动层只允许 INSERT；audit 逐行 sha256 串链，`aisoc_verify_audit_chain` 重放校验。
- **出站防线**：prompt 出站拒收原始日志/密钥形状值；destructive 动作产出待执行指令而非假装成功，结果回查验证。

---

## 10. 分期路线（分支映射，承接 development-plan §1.3）

| 期 | 版本 | 分支（新增 FEAT-1xx） | 出口标准 |
|---|---|---|---|
| P1 骨架+存储 | v0.1.0 | FEAT-001~006（骨架/配置/脱敏/HTTP client/错误/重试，不变）+ `feat/FEAT-101-service-skeleton`（根插件装配+adapter+db） | 插件可被 dsh 加载（空工具集）；存储迁移就绪；审计链可校验 |
| P2 引擎只读+读工具 | v0.2.0 | `feat/FEAT-102-ingest` → `feat/FEAT-103-detection` → `feat/FEAT-104-correlation` → `feat/FEAT-105-intel-kev` → FEAT-007/008/009/010/014（读工具，实现指向本地表）→ `feat/FEAT-106-event-tools` → `feat/FEAT-107-rules-fireable-gate` | 推一条事件 → 命中 → 落库 → 事件总线 → 工具可查；单 Service 可禁用；回放门全绿 |
| P3 写入+AI+治理 | v0.3.0 | FEAT-011/012/013（工单/备注写工具）→ `feat/FEAT-108-triage-ledger` → `feat/FEAT-109-grounding` → `feat/FEAT-110-playbook-approval` → `feat/FEAT-111-action-contract` → `feat/FEAT-112-audit-evidence` | 查告警→建案→分诊→Playbook preview→审批→动作闭环；dispose 后 paused run 可恢复；台账不可变 |
| P4 可视化+增强 | v0.4.0 | `feat/FEAT-113-console-pages` → `feat/FEAT-114-ueba-graph` → `feat/FEAT-115-windowed-rules` → `feat/FEAT-116-hunt`（含 scheduled hunts + legal hold）→ `feat/FEAT-118-notify-escalate`（notifier + ack 时钟）→ `feat/FEAT-119-costs-reports`（成本归因 + 日报）→ FEAT-015~017/020~021（缓存/限流/审计/CI/文档，不变） | 六页面；窗口规则触发；狩猎定时执行；告警超时可升级可达人；成本与日报可导出；CI 全绿 |

DoD 增补第 9 条：**引擎/Service 行为变更必须带 fixture 回放（正例 + 至少一条拒绝/降级负例）**；新增第 10 条：**Service 必须能在配置禁用后其余链路正常降级**（对应 D1）。

---

## 11. 待核实契约（合并 development-plan §11，dsh 框架相关）

| # | 待核实 | 影响的 Service | 兜底 |
|---|---|---|---|
| 1 | 宿主存储（ctx 数据库/`node:sqlite` 可用性） | db | driver 接口 + JSON 兜底 |
| 2 | 事件总线 emit/on 语义与通配订阅 | 全部 | adapter 收口 |
| 3 | `llm` 注入是否存在及 JSON/流式接口 | triage | BYOK → 确定性降级 |
| 4 | Client 页面/自定义路由边界 | console | 只读 HTML 路由 |
| 5 | dsh 权限/身份模型 | playbook 审批 | 审批人=会话用户并记录 |
| 6 | scheduler 任务在 dispose 的取消保证 | 全部定时 | 落库时间戳 + 启动补偿 |
| 7 | 工具注册 API 具体形态（`ctx.tools.define` 签名） | tools | development-plan R1 的 adapter 策略 |

---

## 12. 能力对照清单（AiSOC 全能力 → 插件落点，2026-11-13 核对）

状态：**✓ 已覆盖** / **◐ 简化覆盖**（语义保留、规模或渠道缩减）/ **→ 二期**（明确排入 backlog）/ **✗ 降级不做**（Non-goal，理由注明）。

### 12.1 数据面

| AiSOC 能力 | 状态 | 插件落点 |
|---|---|---|
| HTTP 推送摄取（/v1/ingest/batch 同形） | ✓ | `aisoc_ingest_events` + Client 路由 |
| 94 连接器 + vendor 归一化 profile | ◐ | connector-profiles（starter 三类：文件/HTTP feed/syslog），`aisoc_import_rules` 可扩 |
| 云原生采集器（S3+SQS / GCP Pub/Sub / Azure Event Hubs） | → 二期 | 依赖云凭证与长连接，backlog FEAT-1xx |
| OCSF 归一化 + 活动投影五元组 + actor.kind | ✓ | normalizer + 投影常量单点定义 |
| 事件目录（44 类型敏感度分级） | ◐ | `data/event-catalog.js`（精简子集），P2 随 ingest 落地 |
| 检测引擎（单事件规则） | ✓ | detect（8 starter + 44 内置包规则，v8 内容包溯源 pack/ref） |
| 窗口引擎（count 聚合） | ✓ | detect（window_state 持久化，FEAT-115） |
| 有序序列规则（A 后 B） | ✓ | detect（v8：sequence_state 游标 + advanceSequence 纯函数，dry-run 内存状态机模拟） |
| 租户 overlay（禁用/下限/抑制必记原因） | ✓ | detect overlay |
| 规则可执行回放门 / 棘轮 | ✓ | FEAT-107 CI 门 |
| 检测内容包（curated 子集） | ✓ | v8：rules/pack-*.json（ransomware/credential/exfil 三包 44 条，ref 指向原版规则路径） |
| 规则迁移（SPL/KQL/EQL → 本格式） | ✗ | aisoc-migrate 是独立大工程；插件只收 YAML 子集，Non-goal |
| 关联（{entity}:{tactic}） | ✓ | corr |
| 告警富化（fusion AlertEnricher 调 enrichment 服务） | ◐ | 融合时同步调 `intel.enrich`（本地库），无独立富化服务 |
| UEBA 行为基线（Welford/z-score/异常回流） | ✓ | v8：ueba_baselines/ueba_anomalies + 伪规则回流（opt-in `ueba.anomaly_alerts`） |
| UEBA（同伴组/内鬼指标） | ◐ | 二期（v8 已落地行为基线与风险画像） |
| 本地执行状态（enforced_state） | ✓ | v8：动词本地真实化 + 事件反查闭环（R-ENF-*） |
| 事件湖（ClickHouse）+ Explore | ◐ | SQLite events 表 + `aisoc_search_events` 封闭过滤 |
| DLQ / outbox / 重放 | ✓ | dlq 表 + `aisoc_replay_dlq` + 先落库后发事件 |

### 12.2 AI 面

| AiSOC 能力 | 状态 | 插件落点 |
|---|---|---|
| LLM 网关（LiteLLM 多任务别名） | ◐ | adapter.llm：宿主 → BYOK → 确定性；单别名简化为分诊/调查两角色 |
| 自动分诊（verdict/confidence/rationale） | ✓ | triage |
| 多步调查（recon→深挖→报告）+ 封闭工具注册表 | ✓ | triage.investigate + 预算限制 |
| Grounding 反幻觉门 | ✓ | FEAT-109 |
| Prompt 出站校验/脱敏 | ✓ | 出站防线 |
| Investigation Ledger（只追加 + 引用） | ✓ | ledger |
| 判决路径标注（llm/deterministic/failed） | ✓ | adapter.llm |
| Token 成本归因 + 成本视图 | ◐ | ledger 记 cost_usd + `aisoc_get_costs`（P4）；AiSOC 有独立成本仪表盘 |
| BYOK（租户自带模型凭证） | ✓ | triage.fallback_endpoint |

### 12.3 响应与治理面

| AiSOC 能力 | 状态 | 插件落点 |
|---|---|---|
| Playbook 引擎（27 步骤） | ◐ | v8：9 种（notify/enrich/ticket/approve/action/wait/condition/parallel/loop）——wait 持久定时暂停、condition 结构化无 eval、parallel 合流、loop 上限 50；嵌套内禁 approve |
| 剧本内容库（64 pack 场景） | ◐ | starter 5 个（含 v8 控制流演示 PB-CRED-CONTAIN） |
| 三开关默认关闭 + preview | ✓ | playbook |
| 审批持久暂停 + 超时过期 | ✓ | FEAT-110（dispose/崩溃恢复同构） |
| 动词本地真实化（enforced_state + 反查闭环） | ✓ | v8：disable_account/block_ip/revoke_sessions/force_mfa 真实生效；isolate/quarantine 保持 simulated 诚实标注 |
| 幂等键（重试不重复生效） | ✓ | FEAT-111 |
| 能力契约分级（受治理动词） | ✓ | actions.autonomy 三级 |
| 动作结果回查验证 | ✓ | actions.verify |
| 通知送达（Slack/Teams/web-push/邮件/签名 webhook） | ✓ | adapter.notifier 四级收口（host/webhook/smtp/inbox 落库兜底） |
| 升级阶梯（ack-clock，无人认领升级） | ✓ | escalate Service + `aisoc_ack_alert`（P4） |
| 狩猎（封闭模板 + 参数绑定） | ✓ | FEAT-116（20 模板） |
| 狩猎假设包（假设 + 模板 + 定时） | ✓ | v8：hunts/*.json 12 包（对齐原版 68 条假设包语义） |
| 定时狩猎 | ✓ | hunt.schedules + 假设包 schedule_ms（v8） |
| 威胁情报（KEV/IOC 库/retro 扫描） | ✓ | intel |
| 情报 feed（TAXII/MISP/STIX/CSV） | → 二期 | 配置位已留（intel.feeds），先支持 CSV/STIX 文件 |
| 蜜标 honeytokens | ✓ | v7 已落地（四类蜜罐 + first-touch 告警） |
| 紫队攻击模拟校验 | → 二期 | backlog |
| 案件（六态/SLA/时间线/备注） | ✓ | cases |
| War room / 协同编辑 | ✗ | 单用户场景，Non-goal |

### 12.4 治理与合规面

| AiSOC 能力 | 状态 | 插件落点 |
|---|---|---|
| 不可变审计 + 哈希链 + 验证 | ✓ | audit_log + `aisoc_verify_audit_chain` |
| 签名证据包（确定性 JSON/hash/签名） | ✓ | `aisoc_export_evidence` |
| 数据保留策略 | ✓ | retention 配置 + 定时清理 |
| Legal hold（保全优先于清理） | ✓ | retention.legal_holds（P4） |
| GDPR 整户擦除 | ✗ | 单租户无整户擦除语义，Non-goal |
| RBAC/ABAC/MFA/SSO/SCIM | ◐ | 依赖 dsh 宿主身份模型（待核实 #5）；插件只做审批人≠发起人与动词授权 |
| API key / ingest token | ✓ | FEAT-002/003 |
| 合规框架证据（SOC2 等） | → 二期 | 证据包 + 审计导出已具备原料，框架映射 backlog |
| 插件自观测（健康/队列/指标） | ✓ | `aisoc_plugin_health` + `/aisoc/api/health`（P4） |
| 报告/日报调度 | ✓ | `aisoc_export_report` + notifier（P4） |

### 12.5 交互面

| AiSOC 能力 | 状态 | 插件落点 |
|---|---|---|
| 告警队列/案件/规则/Playbook/情报/总览 | ✓ | 六页面 |
| Investigation Rail（分诊面板） | ◐ | 告警行展开含 verdict/实体/动作 |
| Copilot 对话 | ✗ | dsh Agent 本身就是 copilot，不重复做 |
| 攻击图可视化 | ◐ | `aisoc_get_entity_graph` 返回 JSON，Client 二期渲染 |
| Setup Wizard / 示例数据（走真实管道 + synthetic 标注） | ✓ | `aisoc_load_demo_data` + 空状态引导 |
| MCP server 对外 | ✗ | dsh 工具面即 Agent 入口；如需外部 AI 客户端接入二期评估 |
| EASM / FIM | ✗ | 独立数据源工程，Non-goal（本期） |
| 覆盖率顾问 / 噪声调优建议 | → 二期 | overlay 已具操作面，建议引擎 backlog |
| 移动端 responder | ✗ | dsh 宿主多端能力覆盖，Non-goal |

**结论**：AiSOC 的四条主线（数据面/AI 面/响应治理/合规交互）在本设计中**无一遗漏**——✓ 完整 30 项、◐ 简化 12 项、→ 二期 8 项、✗ 明确不做 6 项。核对时补入的缺口：**通知送达收口（notifier）、升级阶梯（escalate）、成本归因、报告调度、定时狩猎、legal hold、插件自观测**。

---

## 13. 一句话总结

以 dsh 插件框架为第一性：**根插件只做装配，11 个 Cordis Service 各自声明依赖、各自管生命周期；事件总线顶替 Kafka 脊柱，`ctx.tools` 顶替 REST+MCP，Schemastery 分节顶替服务配置，dispose+落库补偿顶踢审批持久暂停**——AiSOC 的流水线与安全语义（不可变台账、哈希链审计、默认关闭的自治、能力契约）原样保留，只是进程边界换成了 Service 边界，且每一处降级有文档、有负例、可验证。

---

## 14. 业务流程图（2026-11-15 代码核对修正版）

> 修正记录：① 补齐案件创建路径（此前 cases 表无程序化入口）——corr.createCase 统一入口，triage needs_human 自动立案（cases.auto_create 默认开）+ 工具/HTTP/页面手动立案，同告警去重；② 事件总线为订阅式而非顺序管道；③ playbook 自动触发为三重门控（auto && tenant_enabled && tactic 匹配+auto_trigger）；④ 端点计数：38 = 26 只读 + 12 写（2026-11-20 复核；ingest 另路由带 token 门）。

### 14.1 核心检测响应链路（订阅式总线）

```mermaid
flowchart TD
    SRC[事件来源：HTTP 摄取（Bearer token）/ 定时连接器 / Agent 工具 / 演示数据] --> ING[ingest：OCSF-lite 归一化 + 校验]
    ING --> DB[(台账 events 主库)]
    ING -.fire-and-forget.-> LAKE[(ClickHouse raw_events)]
    ING -->|emit event-promotable + event-raw| DET
    DET[detect：规则 matcher + window 聚合<br/>规则库 = starter + rules_dir + 导入<br/>overlay：抑制/降级/启停（reason→审计）] -->|emit alert-detected| CORR
    CORR[corr：关联键 tenant:entity:tactic<br/>聚簇/归并 incidents + createCase 立案入口] -->|emit alert-fused| T1[triage.auto 默认开<br/>grounding 反幻觉门 + 预算]
    CORR -->|alert-fused| PB1[playbook 三重门：auto && tenant_enabled<br/>&& tactic 匹配 + auto_trigger]
    T1 -->|needs_human 且 cases.auto_create| CASE[corr.createCase 立案<br/>同告警去重 + SLA 24h + 审计]
    T1 -->|tp/fp/benign| CLOSE[状态终结（audit 留痕）]
    CASE --> INV[investigate：多步证据收集<br/>台账哈希链逐步留痕]
    CASE --> PB[playbook：封闭动词表<br/>审批暂停 + TTL]
    CASE --> TKT[工单 tickets 六状态机]
    UEBA[ueba 基线评分] -.alert-detected.-> DET
```

### 14.2 情报 / 狩猎 / 基础设施

```mermaid
flowchart LR
    KEV[CISA KEV 定时轮询] --> IOC[(IOC 库 CRUD)]
    CSV[feeds CSV] --> IOC
    IOC -->|retro_enabled opt-in| RETRO[retroSweep 回溯狩猎<br/>hunts 留痕]
    IOC --> SRCH[searchIntel：OpenSearch 引擎<br/>/进程内模糊，source 标注]
    IOC --> ENR[enrich 富化]
    INFRA[infra 服务：compose 生成→拉镜像→<br/>健康等待→幂等建表<br/>端口 18123/17474/19200] --> LAKEQ[lake_query 只读门<br/>SELECT/SHOW/DESCRIBE/WITH 单语句]
    LAKEQ --> HUNT[20 个狩猎模板 + 自由只读 SQL]
    HUNT --> ALERT[告警回流主链路]
    INFRA -.-> GSYNC[graphSync 60s 双写 Neo4j<br/>不可达回退进程内图]
```

### 14.3 消费面与写路径

```mermaid
flowchart TB
    ENG[(引擎层 11 Service)] --> UI[dsh 前端 13 Tab]
    ENG --> AG[Agent 51 工具]
    ENG --> HTTP[HTTP /api/aisoc]
    UI -->|读| RD[25 只读端点]
    UI -->|写按钮：同源免 token| WR[9 写端点 + ingest 另路由]
    HTTP -->|写| AUTH[Bearer ingest_token 或同源 Origin]
    AG -->|服务直调| DIR[不经 HTTP 鉴权]
    WR & AUTH & DIR --> AUD[(审计哈希链 append-only)]
```

### 14.4 CRUD 矩阵

| 资源 | C | D | U | R |
|---|---|---|---|---|
| 规则 | 导入/HTTP rule_upsert | rule_delete（审计） | rule_toggle（reason 必填） | rules 端点/检测目录 |
| IOC | ioc_upsert ×3 入口 | ioc_delete（审计） | upsert 取高置信 | intel/intel_search |
| 案件 | **corr.createCase**（triage 自动 / aisoc_create_case / case_create / 页面立案按钮，同告警去重） | 不允许（审计锚点） | case_update close/reopen | cases/case_detail |
| 告警 | 引擎产出 | 不允许（审计锚点） | alert_update ack/close | alerts/queue |
| 工单 | ticket_create | 不允许（rejected 状态替代） | ticket_update 六状态机 | tickets/queue |
| 事件 | ingest ×4 入口 | 保留期清理 | 不可变（台账/审计锚点） | lake_query/搜索 |

---

## 15. 扩展点契约（2026-11-15 新增：可扩展页面/端点/工具/事件）

> 设计依据：dsh 宿主 slot 权利模型（DS-Bot 0.3.6 `settings-shell.js` 实测）——**持有座位者声明子 slot，其他插件只能向已声明的子 slot 注入内容**。AiSOC 持有 `main` 座位并声明 list 型子 slot `aisoc.tab`。

### 15.1 页面扩展（跨插件加 Tab）

其他 dsh 插件在自己的 client 模块里向子 slot 注入一个 entry：

```js
// your-plugin/client.js
export default {
  inject: ['slots'],
  apply(ctx) {
    ctx.slots.inject('aisoc.tab', () => ctx.slots.register({
      name: 'aisoc.tab',
      id: 'soc-report',            // 必填，全局唯一
      title: '外部报表',            // Tab 标题（直接字符串）
      order: 135,                  // 插入位置（内置 100~220 步进 10）
    }, MyReportTab));
  },
};
```

- 组件 props：`{ t, api }`——`api = { callApi, mutate, useEndpoint }` 与内置页面同一套数据层
- AiSOC 聚合逻辑：内置 TAB_DEFS + `slots.entries('aisoc.tab')`，按 `order` 排序渲染；entry 形状双兼容（meta 包裹 / 直接字段），全程容错，渲染异常显示空态不拖垮主页面
- 插件禁用/卸载 → 宿主注销 entry → AiSOC 下次渲染自动消失（无需 AiSOC 参与）

### 15.2 服务端扩展（跨插件加端点/工具）

其他 cordis 插件在服务端 `inject: ['dsh-plugin-aisoc']` 后：

```js
// 数据面：注册端点（自动进 dispatch + 写鉴权 + 审计出口）
ctx.aisoc.extend.registerEndpoint('ext_probe', (aisoc, payload) => ({ echo: payload?.x }), { description: '…' })
ctx.aisoc.extend.registerEndpoint('ext_write', handler, { write: true })  // write=true 纳入写鉴权（Bearer token 或同源）

// 工具面：注册 Agent 工具（宿主可用注册宿主，否则 aisoc.tools 进程内表；统一 {ok,data|error} 包装）
ctx.aisoc.extend.registerTool({ name: 'aisoc_ext_x', description: '何时用…', parameters: {...}, execute })

// 事件面：订阅既有总线事件（契约见 §3）
ctx.aisoc.extend.bus.on('aisoc/alert-detected', handler)
```

- 端点重名拒绝（`AISOC_CONFLICT`）——**内置端点不可覆盖**；`registerEndpoint` 返回 disposer（`ctx.effect` 可接管注销）
- 注册本身进审计链（`endpoint.register`）；console service 禁用时 `registerEndpoint` 为 null（诚实缺失而非静默失败）
- 工具重名拒绝；注销尽力而为（宿主无 unregister 能力时仅进程内生效）

### 15.3 扩展边界（不变的约束）

- 注入的端点/工具与内置同权同责：写端点过同一鉴权门，异常统一包装，写操作进同一审计哈希链
- 外部 Tab 只能读数据/调写端点，不能触碰 AiSOC 内部组件与状态——页面隔离边界
- `aisoc.tab` 子 slot 仅 AiSOC（main 座位持有者）可渲染；其他插件不能声明 AiSOC 的子子 slot


