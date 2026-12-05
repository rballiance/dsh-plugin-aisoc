# dsh-plugin-aisoc

[![Release](https://img.shields.io/badge/release-v0.2.0-blue)](https://github.com/rballiance/dsh-plugin-aisoc/releases/tag/v0.2.0)
[![Storage schema](https://img.shields.io/badge/SCHEMA_VERSION-8-orange)](docs/architecture.md)

**AiSOC —— 运行在 [dsh](https://www.codebuddy.ai) 插件框架上的 AI 安全运营中心（SOC）**：事件摄取 → 规则检测 → 关联聚簇 → AI 分诊 → 案件闭环 → 剧本响应，全部语义（不可变台账、哈希链审计、默认关闭的自治）内建于单个插件。

## 特性

- **完整检测响应链路**：OCSF-lite 摄取（HTTP/定时连接器/Agent 工具/演示数据四入口）→ 规则检测（MITRE 映射 + window 聚合 + 有序序列，v8 内置内容包 44 条）→ 关联引擎聚簇 → AI 分诊（grounding 反幻觉 + UEBA 行为基线）→ `needs_human` 自动立案 → 调查/剧本/工单 → 结案
- **15 个页面 Tab**：总览 / 工作队列 / 告警 / 案件 / 覆盖率 / 检测目录 / Playbook / 情报 / 实体图 / 运营健康 / 审计 / 合规 / 数据探索（只读 SQL 湖查询）
- **65 个 Agent 工具**：分诊、调查、富化、狩猎、剧本、CRUD、审计验证等——每个工具描述写明"何时用/何时不用"
- **页面操作按钮**：ACK/关闭/立案/结案/工单流转/规则启停/IOC 增删等单步状态流转，全部进审计链
- **威胁情报**：CISA KEV 定时轮询、CSV 导入、IOC 富化、回溯狩猎（opt-in）、OpenSearch 加速（不可达自动回退进程内）
- **外部基础设施（opt-in）**：ClickHouse 事件湖（只读 SQL 门）/ Neo4j 实体图 / OpenSearch，docker compose 一键编排，不可达不阻断主链路
- **可扩展**（§15）：其他 dsh 插件可注入新 Tab、注册端点/工具，不改 AiSOC 一行代码
- **审计哈希链**：所有写操作 append-only + SHA-256 链式哈希，篡改可检出；存储层驱动级拒绝改删

## 快速开始

### 安装

```powershell
# 方式一：GitHub Release tgz（推荐）
npm install ./dsh-plugin-aisoc-0.2.0.tgz

# 方式二：git tag
npm install github:rballiance/dsh-plugin-aisoc#v0.2.0

# 方式三：npm registry（若已发布）
npm install dsh-plugin-aisoc
```

安装后重启 dsh web：服务端经 `cordis.patch.yml` 自动挂载，浏览器端经 `dsh.client` manifest 自动加载侧栏入口。

### 升级注意

- 存储 schema（v4→v5 及以后）**自动轻迁移**，无需手工操作；升级前建议备份 `data` 目录（回滚保险）
- 默认配置由插件 `validateConfig` 自动补全，宿主无需改 patch.yml；若宿主 patch.yml 写了 `config:` 块（整体替换语义），新增配置项需宿主同步——详见 [docs/release.md](docs/release.md) §5

### 体验

向 Agent 说「加载演示数据」（`aisoc_load_demo_data`），即刻获得告警/案件/情报/狩猎全量演示场景；或配置连接器接入真实事件源。

## 架构速览

```
事件来源（HTTP摄取/连接器/Agent/演示）
  → ingest 归一化 →(outbox 总线)→ detect 规则检测 →(总线)→ corr 聚簇 incidents
  →(总线)→ triage AI 分诊 ─┬─ tp/fp/benign → 状态终结（审计留痕）
                           └─ needs_human → 自动立案 cases → investigate/playbook/工单 → 结案
```

- 11+ Cordis Service，事件总线（outbox 先落库后发事件）驱动解耦，单 Service 可配置裁剪
- 分诊判决 `needs_human` 自动立案（`cases.auto_create` 可关），同告警去重，SLA 按 `cases.sla_hours`
- 完整流程图与 CRUD 矩阵见 [docs/architecture.md](docs/architecture.md) §14

## Agent 工具（52 个）

| 域 | 工具（`aisoc_` 前缀省略） |
|---|---|
| 列表 | list_alerts / list_assets / list_incidents / list_rules / list_iocs / list_runs / list_pending_approvals / list_playbooks / list_escalations / list_hunts / list_connectors |
| 详情 | get_alert_detail / get_asset_detail / get_incident / get_rule / get_run / get_costs / get_entity_risk / get_entity_graph |
| 响应 | triage_alert / investigate_alert / ack_alert / close_alert / close_case / create_case / create_ticket / update_ticket / execute_action / verify_action / approve_step / start_playbook / add_judge_note |
| 情报 | enrich_ioc / search_intel / delete_ioc |
| 检测 | import_rules / rule_stats / delete_rule |
| 搜索/狩猎 | search_events / run_hunt / lake_query |
| 摄取 | ingest_events / load_demo_data / poll_connectors |
| 审计/证据 | verify_audit_chain / reseal_audit_chain / export_evidence / export_report |
| 运维 | plugin_health / infra_status / infra_up / infra_down |

## HTTP API（`POST /api/aisoc`，JSON-RPC 风格）

36 个端点 = **25 只读**（免鉴权）+ **11 写**（`Authorization: Bearer <ingest_token>` 或浏览器同源）。

写端点：`rule_upsert` / `rule_delete` / `rule_toggle` / `ioc_upsert` / `ioc_delete` / `alert_update` / `ticket_create` / `ticket_update` / `case_create` / `case_update` / `audit_reseal`（另有 `ingest` 摄取独立路由，token 门）。

```powershell
# 写端点示例：立案（同告警自动去重）
Invoke-WebRequest "http://127.0.0.1:3080/api/aisoc" -Method POST -ContentType "application/json" `
  -Headers @{ Authorization = "Bearer <ingest_token>" } `
  -Body '{"endpoint":"case_create","payload":{"title":"疑似横向移动","alert_ids":["alert_xxx"],"priority":"high"}}'
```

## 扩展点（跨插件）

其他 dsh 插件可向 AiSOC 挂能力，不改其源码：

```js
// client：注入一个新 Tab（list 型子 slot）
ctx.slots.inject('aisoc.tab', () => ctx.slots.register(
  { name: 'aisoc.tab', id: 'soc-report', title: '外部报表', order: 135 }, MyTabComp));

// 服务端：注册端点 / 工具 / 订阅事件（inject 'dsh-plugin-aisoc' 后）
ctx.aisoc.extend.registerEndpoint('ext_probe', handler, { write: false })
ctx.aisoc.extend.registerTool({ name: 'aisoc_ext_x', description: '…', parameters: {...}, execute })
ctx.aisoc.extend.bus.on('aisoc/alert-detected', handler)
```

契约与权利边界见 [docs/architecture.md](docs/architecture.md) §15；注入端点与内置同权同责（同一写鉴权门、同一审计出口）。

## 安全语义

- **审计哈希链**：append-only + seq 单调排序 + SHA-256 链式哈希；篡改精确检出（`entry_hash 校验失败`），历史毫秒碰撞误报可用「重密封」按写入顺序修复（仅重写链接字段，内容不可触碰，操作留痕）
- **告警/案件/事件不提供物理删除**——它们是攻击链与审计链的引用锚点，用状态终结（closed/rejected）替代；物理删除仅对规则/IOC 开放且全部留痕
- **默认关闭的自治**：剧本自动触发三重门控（`playbook.auto` + `tenant_enabled` + 剧本级 `auto_trigger`）；动作执行需审批（TTL 超时回退）；UP/retro/infra 均显式 opt-in

## 文档

| 文档 | 内容 |
|---|---|
| [docs/architecture.md](docs/architecture.md) | 完整架构：Service 契约、总线事件、业务流程图（§14）、扩展点契约（§15） |
| [docs/release.md](docs/release.md) | 标准发布方案：检查清单、发布步骤、升级/回滚 |
| [docs/roadmap.md](docs/roadmap.md) | 待办清单：功能缺口、技术债、执行顺序 |
| [docs/gap-analysis.md](docs/gap-analysis.md) | 与 AiSOC-23.6.0 的能力对照 / gap 分析（2026-11-21） |
| [CHANGELOG.md](CHANGELOG.md) | 版本变更记录 |

## 版本

- 发布版本遵循 SemVer（`CHANGELOG.md`）；存储 `SCHEMA_VERSION` 独立单调递增，每 bump 配自动迁移
- 当前 **v0.3.0**（2026-11-22，未发布至 npm）：v8 能力补齐——UEBA 行为基线 / 剧本控制流（wait/condition/parallel/loop）/ 动词本地真实化（enforced_state + 反查闭环）/ 有序序列规则 / 内置内容包 44 条 / 狩猎假设包 12 个。上一版 v0.2.2（2026-11-20）：蜜罐、IOC 富集 fan-out、覆盖漂移、FP 统计
