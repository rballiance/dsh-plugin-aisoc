# dsh-plugin-aisoc 开发规划

> 版本：v0.1（规划基线）
> 编写日期：2026-11-13
> 适用范围：本仓库 `dsh-plugin-aisoc`，DSH（Cordis 插件体系）侧插件，封装 AiSOC OpenAPI。
> 配套文档：`docs/architecture.md`（待补）、`CONTRIBUTING.md`（本规划同步落地）

---

## 0. 仓库基线（规划时点的真实状态）

| 项 | 现状 |
|---|---|
| 仓库路径 | `D:\dsh-plugin-aisoc` |
| 远端 | `https://github.com/rballiance/dsh-plugin-aisoc.git` |
| 分支 | 仅 `main`（与 `origin/main` 同步） |
| 提交 | `53cd7c1 first commit` |
| 内容 | 仅 `README.md`（19 字节，只有标题） |
| 协议 | Apache-2.0（LICENSE 尚未落盘） |

结论：**处于「零代码 + 已建仓」状态**，本规划要做的事就是把「方案」变成「可并行开分支的功能项 + 可验收的迭代」。

---

## 1. 分支模型

### 1.1 选型结论

采用 **Trunk-based + 短生命周期功能分支**，不引入常驻 `develop`。

理由：

1. 当前是**单人主导 + 少量外部贡献者**的开源插件仓库，常驻 `develop` 会带来「双主线同步」的维护成本，收益为零。
2. 插件交付物小（纯 JS、无构建），单次功能分支生命周期设计在 **1–3 天**，天然适合直接合 `main`。
3. `main` 始终可安装、可 `dsh plugin add`，符合开源插件「随时可被用户拉取」的预期。
4. 需要「多版本并行」时，用 **release 分支** 兜底（见 1.7），而不是长期 `develop`。

不采用 Git Flow 的原因写在这里，避免后续反复讨论：`develop` 在我们这个规模下只会增加一次多余的合并，没有并行发布诉求。

### 1.2 分支类型规范

| 类型 | 前缀 | 从谁切出 | 合入目标 | 生命周期 | 命名示例 |
|---|---|---|---|---|---|
| 功能 | `feat/` | `main` | `main` | ≤3 天 | `feat/FEAT-007-list-alerts` |
| 修复 | `fix/` | `main` | `main` | ≤1 天 | `fix/FIX-012-token-mask-leak` |
| 文档 | `docs/` | `main` | `main` | ≤1 天 | `docs/readme-quickstart` |
| 重构 | `refactor/` | `main` | `main` | ≤2 天 | `refactor/client-error-mapping` |
| 测试 | `test/` | `main` | `main` | ≤1 天 | `test/tools-schema-contract` |
| 杂务 | `chore/` | `main` | `main` | ≤1 天 | `chore/ci-node-matrix` |
| 发布 | `release/` | `main` | `main` | 仅修复期 | `release/v0.3` |
| 紧急修复 | `hotfix/` | `main` 或 `release/*` | 对应分支 + `main` | ≤4 小时 | `hotfix/v0.3.1-ssl-verify` |

硬规则：

- 分支名 = `<前缀>/<FEAT|FIX 编号>-<英文短横线 slug>`，编号必须能在 issue / 本规划表里查到，**不允许出现无编号分支**。
- 禁止 `feature/xxx`、`dev`、`test`、`temp`、`my-branch` 这类无前缀或无编号命名。
- 一个分支只做一件功能项。跨模块改动（例如「客户端 + 工具层」）必须拆两个 PR，用依赖关系串起来。
- 长期分支只允许 `release/*` 和 `main`，其余超过 5 天未合入的分支一律周会清理。

### 1.3 功能 → 分支映射（可直接照此开分支）

依赖顺序按「先骨架后能力、先只读后写入、先功能后稳定性」排列。`⇐` 表示前置依赖。

| 序 | 分支名 | 覆盖功能 | 依赖 | 目标版本 |
|---|---|---|---|---|
| 1 | `chore/repo-scaffold` | 仓库骨架、LICENSE、.gitignore、editorconfig、lint 基线 | 无 | v0.1.0 |
| 2 | `feat/FEAT-001-plugin-skeleton` | 插件生命周期 `apply` / `inject` / patch 挂载 | 1 | v0.1.0 |
| 3 | `feat/FEAT-002-config-schema` | Schemastery 配置校验、非法配置拒绝加载 | 2 | v0.1.0 |
| 4 | `feat/FEAT-003-secret-masking` | 凭据脱敏、日志掩码、审计字段裁剪 | 3 | v0.1.0 |
| 5 | `feat/FEAT-004-http-client` | fetch 封装、鉴权头、超时、URL 拼装 | 3 | v0.1.0 |
| 6 | `feat/FEAT-005-error-mapping` | 错误分类与面向 LLM 的友好错误文案 | 5 | v0.1.0 |
| 7 | `feat/FEAT-007-list-alerts` | `aisoc_list_alerts` | 6 | v0.1.0 |
| 8 | `feat/FEAT-008-alert-detail` | `aisoc_get_alert_detail` | 6 | v0.1.0 |
| 9 | `feat/FEAT-009-list-assets` | `aisoc_list_assets` | 6 | v0.1.0 |
| 10 | `test/FEAT-018-mock-and-unit` | AiSOC mock 服务、单测基线 | 5 | v0.1.0 |
| 11 | `feat/FEAT-019-smoke-cli` | 连通性冒烟脚本 | 10 | v0.1.0 |
| 12 | `docs/FEAT-021-quickstart` | README、配置示例、Agent prompt 示例 | 11 | v0.1.0 |
| 13 | `feat/FEAT-010-asset-detail` | `aisoc_get_asset_detail` | 9 | v0.2.0 |
| 14 | `feat/FEAT-011-create-ticket` | `aisoc_create_ticket` | 8 | v0.2.0 |
| 15 | `feat/FEAT-012-update-ticket` | `aisoc_update_ticket` | 14 | v0.2.0 |
| 16 | `feat/FEAT-013-judge-note` | `aisoc_add_judge_note` | 8 | v0.2.0 |
| 17 | `feat/FEAT-014-enrich-ioc` | `aisoc_enrich_ioc` | 6 | v0.2.0 |
| 18 | `feat/FEAT-006-retry-timeout` | 重试策略、退避、幂等约束 | 5 | v0.2.0 |
| 19 | `feat/FEAT-015-cache-layer` | LRU 缓存、TTL 分域 | 7,9 | v0.3.0 |
| 20 | `feat/FEAT-016-ratelimit-breaker` | 令牌桶 + 熔断 + 冷却恢复 | 18 | v0.3.0 |
| 21 | `feat/FEAT-017-audit-metrics` | 审计日志、耗时/错误计数 | 19 | v0.3.0 |
| 22 | `chore/FEAT-020-ci-pipeline` | GitHub Actions、门禁、release 打包 | 全部 | v0.3.0 |
| 23 | `fix/*`（持续） | 内测反馈修复 | — | v0.3.x |
| 24 | `feat/FEAT-022-alert-webhook` | AiSOC 告警推送 → DSH 事件总线 | 16 | v1.1.0（二期） |
| 25 | `feat/FEAT-023-settings-panel` | Client 侧可视化配置面板 | 3 | v1.1.0（二期） |
| 26 | `feat/FEAT-024-multi-instance` | 多 AiSOC 实例 profile | 3 | v1.1.0（二期） |
| 27 | `feat/FEAT-025-report-export` | 告警/资产报表导出 | 15 | v1.2.0（二期） |
| 28 | `feat/FEAT-026-attck-mapping` | 告警 → ATT&CK 战术映射 | 14 | v1.2.0（二期） |

### 1.4 分支推进节奏（合入顺序）

```mermaid
flowchart TD
    M0["main: first commit"] --> S0["chore/repo-scaffold"]
    S0 --> S0m["合入 main"]
    S0m --> A["feat/FEAT-001 骨架"]
    A --> B["feat/FEAT-002 配置Schema"]
    B --> C["feat/FEAT-003 脱敏"]
    B --> D["feat/FEAT-004 HTTP Client"]
    D --> E["feat/FEAT-005 错误映射"]
    E --> F1["FEAT-007 告警查询"]
    E --> F2["FEAT-008 告警详情"]
    E --> F3["FEAT-009 资产检索"]
    F1 --> T["test/FEAT-018 mock+单测"]
    F2 --> T
    F3 --> T
    T --> V01["打 tag v0.1.0（MVP）"]
    V01 --> G["FEAT-010 资产详情"]
    V01 --> H["FEAT-011 建工单"]
    H --> I["FEAT-012 更新工单"]
    V01 --> J["FEAT-013 研判备注"]
    V01 --> K["FEAT-014 IOC富集"]
    D --> L["FEAT-006 重试超时"]
    G --> V02["打 tag v0.2.0（能力完整）"]
    I --> V02
    J --> V02
    K --> V02
    L --> V02
    V02 --> N["FEAT-015 缓存"]
    N --> O["FEAT-016 限流熔断"]
    O --> P["FEAT-017 审计指标"]
    P --> Q["chore/FEAT-020 CI"]
    Q --> V03["打 tag v0.3.0（可发布）"]
    V03 --> V10["v1.0.0 上架 + 反馈修复"]
```

并行说明：`FEAT-007 / 008 / 009` 三个只读工具互不依赖，可同一天开三条分支并行；`FEAT-010~014` 同理。单人开发时按表内序号串行，**串行时不要保留未合入分支超过一天**。

### 1.5 保护规则与合并策略

| 规则 | 取值 |
|---|---|
| `main` 直接 push | 禁止（GitHub branch protection） |
| 合并方式 | **Squash merge only**（保持 `main` 线性、一功能一提交） |
| PR 审批 | solo 阶段 0 人，有协作者后 ≥1 人 |
| CI 必过 | lint / test / verify-plugin 三项全绿才允许合并 |
| 要求分支最新 | 开启 "Require branches to be up to date" |
| 合并后 | 自动删除 head 分支 |
| 历史改写 | `main` 禁止 force push（保护规则里勾选） |
| 签名 | 可选，solo 阶段不强制 |

### 1.6 提交信息规范

Conventional Commits，type 限 `feat|fix|docs|refactor|test|chore|perf|build|ci`。
scope 用模块名：`plugin|config|client|tools|alerts|assets|tickets|intel|cache|resilience|obs|ci|docs`。

```
feat(tools): add aisoc_list_alerts with severity/status filters

- 支持 period/severity/status/owner 过滤
- 返回结果裁剪为 LLM 友好的精简结构
- 关联 FEAT-007
```

约定：

- 标题 ≤ 72 字符，英文小写祈使句；正文可中文。
- 正文最后一行写关联项：`Refs: FEAT-007` / `Fixes: FIX-012`。
- **一个 commit 只做一件事**，squash 前的分支内提交允许随意，合入信息以 PR 标题为准。

### 1.7 版本与 tag 策略

SemVer，tag 形如 `v0.1.0`，打在 `main` 上，**不使用 release 分支做常规发布**。

| 版本 | 含义 | 触发条件 |
|---|---|---|
| `0.1.0` | MVP，只读能力可用 | 告警/资产查询 + 冒烟通过 |
| `0.2.0` | 能力完整，含写入 | 工单闭环可跑通 |
| `0.3.0` | 稳定，可对外 | 缓存/限流/CI 全绿 |
| `1.0.0` | 正式上架 | 市场安装验证 + 文档完备 |
| `1.x.y` | 二期能力 | Webhook / 面板 / 多实例 |

`release/*` 分支只在「已发布版本需要并行维护」时创建，例如 v0.3 已发布而 v1.x 在开发中需要打补丁：从 tag `v0.3.0` 切 `release/v0.3`，修完合回该分支并 tag `v0.3.1`，同时 cherry-pick 到 `main`。

---

## 2. 里程碑与迭代计划

### 2.1 版本目标

| 版本 | 一句话目标 | 用户可感知的变化 |
|---|---|---|
| v0.1.0 | Agent 能「看」AiSOC | 自然语言问告警/资产，返回结构化摘要，不再编数据 |
| v0.2.0 | Agent 能「写」AiSOC | 建工单、回填研判、标记状态，闭环一条告警 |
| v0.3.0 | Agent 用得「稳」 | 不击穿后端、不泄露 token、有审计、有 CI |
| v1.0.0 | 别人也能用 | 一条命令安装、文档齐、示例可复制 |
| v1.1.0+ | 双向与可视化 | 告警主动推入 DSH、设置面板、多实例切换 |

### 2.2 迭代排期（按 2026-11-13 起算）

> 单人节奏，每个 Sprint 出口必须满足 2.3 的 DoD，**不允许带着未通过项进入下一 Sprint**。

| Sprint | 日期 | 目标 | 范围（分支/功能） | 出口标准 |
|---|---|---|---|---|
| S0 | 11-13 ~ 11-16（4d） | 仓库可用、规范落地 | `chore/repo-scaffold`、FEAT-001、FEAT-002、FEAT-003 | 插件能被 DSH 加载（空工具集）、错误配置被拒、日志无明文 token、CI lint 可跑 |
| S1 | 11-17 ~ 11-23（7d） | MVP 只读闭环 | FEAT-004、005、007、008、009、018、019 | `dsh plugin add` 本地加载成功；三工具可查真实 AiSOC；冒烟脚本 1 条命令出结果；单测覆盖 client+tools |
| S2 | 11-24 ~ 11-30（7d） | 写入能力完整 | FEAT-010、011、012、013、014、006 | 跑通「查告警→查资产→建工单→写结论→改状态」全链路；写操作有幂等保护；重试不重复建单 |
| S3 | 12-01 ~ 12-07（7d） | 稳定性与可观测 | FEAT-015、016、017、020 | 缓存命中率可观测；限流触发时可解释；熔断冷却可恢复；CI 三阶段全绿；单测覆盖率 ≥70% |
| S4 | 12-08 ~ 12-14（7d） | 发布与打磨 | FEAT-021、`fix/*`、release 流程演练 | v1.0.0 tag 打好；市场安装验证；README 复制即可跑；已知问题全部登记 |
| S5（二期） | 12-15 ~ 12-28 | 双向集成与体验 | FEAT-022、023、024 | AiSOC 告警可推入 DSH 会话；面板可改配置并热重载；两套实例可切换 |
| S6（二期） | 12-29 ~ 01-11 | 增强 | FEAT-025、026 | 报表可导出；告警带 ATT&CK 战术标注 |

关键路径（决定整体工期）：`FEAT-001 → 002 → 004 → 005 → 007/009 → 011 → 015/016 → 020 → 021`。其余均为可插拔旁路，任何一项延期应直接砍范围、不延里程碑。

### 2.3 Definition of Done（每个 Sprint 通用）

功能项完成需同时满足 8 条：

1. 代码已合入 `main`（squash，无遗留分支）。
2. 工具有 JSON Schema 定义，非法入参返回结构化错误而不是抛栈。
3. mock 单测覆盖正常路径 + 至少 2 条异常路径（鉴权失败 / 超时 / 4xx / 5xx 任选二）。
4. 日志中不出现明文 token、Authorization 头、完整原始 payload。
5. README / 函数内注释说明了新增的配置项（若有）。
6. 枚举新增的配置项、工具名、错误码已同步到本文档与 `docs/tool-spec.md`。
7. `npm test` 与 `verify-plugin`（若可用）本地通过。
8. PR 描述里写清「如何手工验证」的三步操作。

---

## 3. 功能清单（Feature Backlog）

优先级：`P0` = MVP 必须，`P1` = 本版必须，`P2` = 二期，`P3` = 观察池。
估算单位：人日（d）。

### 3.1 全景

| 模块 | 代号 | 职责 | 主要文件 |
|---|---|---|---|
| 插件骨架 | PLG | 生命周期、依赖注入、patch 挂载 | `index.js`、`cordis.patch.yml` |
| 配置 | CFG | schema 校验、默认值、敏感项标记 | `lib/schema.js` |
| 客户端 | CLI | fetch、鉴权、超时、重试、错误映射、脱敏 | `lib/client.js` |
| 工具层 | TOL | defineTool 定义、参数校验、结果裁剪 | `lib/tools/*.js` |
| 数据面 | DAT | LRU 缓存、令牌桶、熔断器 | `lib/cache.js`、`lib/resilience.js` |
| 可观测 | OBS | 审计日志、计数器、耗时 | `lib/observability.js` |
| 测试 | TST | mock 服务、单测、冒烟 | `test/*` |

### 3.2 详细功能表

| ID | 功能 | 模块 | 优先级 | 估(d) | 依赖 | 验收要点 |
|---|---|---|---|---|---|---|
| FEAT-001 | 插件生命周期与注入 | PLG | P0 | 0.5 | — | `apply(ctx, config)` 可加载；`inject: ['tools','logger']` 生效；卸载时 pending 请求被 abort |
| FEAT-002 | 配置 Schema 与非法配置拒绝 | CFG | P0 | 0.5 | FEAT-001 | `endpoint` 非 URL、`token` 缺失、`timeout<1000` 均报错并**拒绝加载**，不静默兜底 |
| FEAT-003 | 凭据脱敏与日志安全 | CFG/OBS | P0 | 0.5 | FEAT-002 | 全链路日志掩码 `token`、`Authorization`；错误对象不回传原始 headers |
| FEAT-004 | HTTP 客户端基础 | CLI | P0 | 1.0 | FEAT-002 | 统一 baseURL 拼装、`fetch` + AbortController 超时、JSON 解析容错、非 JSON 响应不崩 |
| FEAT-005 | 错误分类与 LLM 友好文案 | CLI | P0 | 0.5 | FEAT-004 | 401/403/404/429/5xx/超时/网络不可达 七类映射为可读建议，不向模型泄露内部栈 |
| FEAT-006 | 重试、退避与写操作幂等 | CLI | P1 | 1.0 | FEAT-004 | 只对幂等方法重试；429 尊重 `Retry-After`；写操作默认不重试或带幂等键 |
| FEAT-007 | `aisoc_list_alerts` | TOL | P0 | 1.0 | FEAT-005 | 支持 period/severity/status/owner/page/limit；结果裁剪；空结果返回「无匹配」而非报错 |
| FEAT-008 | `aisoc_get_alert_detail` | TOL | P0 | 0.5 | FEAT-005 | 不存在时返回明确 404 语义；原始日志超长截断并标注截断 |
| FEAT-009 | `aisoc_list_assets` | TOL | P0 | 0.5 | FEAT-005 | keyword 空值校验；asset_type 枚举校验；分页透传 |
| FEAT-010 | `aisoc_get_asset_detail` | TOL | P1 | 0.5 | FEAT-009 | 返回关联漏洞/历史告警摘要，不返回全量原始结构 |
| FEAT-011 | `aisoc_create_ticket` | TOL | P0 | 1.0 | FEAT-008 | 必填校验；重复建单可被幂等键拦截；返回 ticket_id 供后续工具引用 |
| FEAT-012 | `aisoc_update_ticket` | TOL | P0 | 0.5 | FEAT-011 | status 枚举校验（待处理/研判中/已闭环/误报）；状态非法被拒 |
| FEAT-013 | `aisoc_add_judge_note` | TOL | P1 | 0.5 | FEAT-008 | 空备注拒绝；超长备注截断提示；备注落库可回读 |
| FEAT-014 | `aisoc_enrich_ioc` | TOL | P1 | 1.0 | FEAT-004 | ioc_type 枚举（ip/domain/url/hash）；hash 长度校验；无情报时返回「未知」而非空 |
| FEAT-015 | 缓存层（分域 TTL） | DAT | P1 | 0.5 | FEAT-007/009 | 资产 10min、告警 30s 可配；写操作主动失效相关键；命中不影响审计 |
| FEAT-016 | 限流与熔断 | DAT | P1 | 1.0 | FEAT-006 | 令牌桶 10次/1s 可配；连续失败熔断并给出冷却剩余时间；恢复后自动半开探测 |
| FEAT-017 | 审计与指标 | OBS | P1 | 0.5 | FEAT-015 | 每次调用记录 tool/参数摘要/耗时/状态码；计数可导出到会话日志 |
| FEAT-018 | AiSOC mock 与单测 | TST | P0 | 1.5 | FEAT-004 | mock 覆盖 openapi 全部被用接口；`node --test` 可离线全跑；覆盖率 ≥70% |
| FEAT-019 | 连通性冒烟 CLI | TST | P0 | 0.5 | FEAT-018 | 一条命令输出「配置/鉴权/查询/写入」四段结果；失败给修复建议 |
| FEAT-020 | CI 流水线 | PLG | P1 | 0.5 | 全部 | lint → test → verify-plugin 三阶段；node 20/22 矩阵；失败阻断合并 |
| FEAT-021 | 文档与示例 | PLG | P0 | 1.0 | FEAT-019 | README 三步可跑；含 Agent 系统提示词示例；含配置表与错误码表 |
| FEAT-022 | 告警 Webhook 监听 | PLG | P2 | 2.0 | FEAT-016 | 校验签名；去重；推入 DSH 事件总线；断连重试 |
| FEAT-023 | Client 设置面板 | PLG | P2 | 2.0 | FEAT-002 | 可视化填 endpoint/token；保存后热重载；token 不明文回显 |
| FEAT-024 | 多实例 profile | CFG | P2 | 1.5 | FEAT-002 | 多套后端命名切换；工具可选 instance；切换不污染缓存 |
| FEAT-025 | 报表导出 | TOL | P2 | 1.0 | FEAT-012 | 导出 CSV/JSON；字段可裁剪；大结果分页 |
| FEAT-026 | ATT&CK 映射 | TOL | P3 | 2.0 | FEAT-011 | 告警带战术/技术 ID；映射表可本地增补 |

合计：P0+P1 ≈ **12.5 人日**，加联调/返工系数 1.5 → 约 **19 人日** ≈ 4 个 Sprint（与第 2 节排期一致）。

### 3.3 明确不做（Out of scope）

以下项写进 README 的「Non-goals」，防止需求漂移：

1. 不重写 / 不复刻 AiSOC 前端界面。
2. 不做独立 Web 服务或代理网关（插件直连 AiSOC）。
3. 不内置编排引擎，编排交给 DSH workflow。
4. 不做通用 SIEM 适配（只对接 AiSOC OpenAPI，不抽象多厂商）。
5. 不做告警自动处置的「无确认执行」——写操作必须由 Agent 在明确指令下触发。
6. 不存储告警原始全文到本地磁盘（只做内存缓存，过期即丢）。

---

## 4. 技术任务分解（WBS，落到文件级）

### 4.1 S0：可加载的空插件

- `chore/repo-scaffold`
  - `LICENSE`（Apache-2.0 全文）
  - `.gitignore`（node_modules、.env、*.log、coverage）
  - `.editorconfig`、`.npmrc`（若需要）
  - `package.json`（name/version 0.1.0/files/engines/license/repository/keywords）
  - `docs/tool-spec.md` 骨架（空表）
- `feat/FEAT-001`
  - `index.js`：`export const name`、`export const inject`、`export function apply(ctx, config)`
  - `cordis.patch.yml`：profile 挂载片段 + 注释说明
- `feat/FEAT-002`
  - `lib/schema.js`：所有配置字段 + 默认值 + 约束 + 敏感标记
- `feat/FEAT-003`
  - `lib/observability.js` 的 `mask()`：递归掩码 token/authorization/password
  - 单测：嵌套对象、数组、错误对象三种形态均被掩码

### 4.2 S1：只读能力

- `feat/FEAT-004` `lib/client.js`
  - `createClient(config)` → `{ get, post, raw }`
  - `buildUrl(path, query)`、`parseJsonSafe(text)`、`withTimeout(fn, ms)`
- `feat/FEAT-005` 同文件
  - `mapError(status, body)` → `{ code, message, hint, retryable }`
  - 错误码表：`AISOC_AUTH_FAILED / AISOC_NOT_FOUND / AISOC_RATE_LIMITED / AISOC_SERVER_ERROR / AISOC_TIMEOUT / AISOC_UNREACHABLE / AISOC_BAD_REQUEST`
- `feat/FEAT-007/008/009` `lib/tools/alerts.js`、`lib/tools/assets.js`
  - `export const alertTools`、`assetTools`（数组，便于统一注册）
  - 参数 Schema + 结果裁剪函数 `slimAlert()`、`slimAsset()`
- `test/FEAT-018` `test/mock-aisoc.js`（内置 http server，按路径返回固定 fixture）、`test/client.unit.js`、`test/tools.unit.js`
- `feat/FEAT-019` `test/smoke.js`（可 `node test/smoke.js --endpoint=... --token=...`）

### 4.3 S2：写入与工单闭环

- `lib/tools/tickets.js`：create / update / addJudgeNote
- `lib/tools/intel.js`：enrichIoc
- `lib/idempotency.js`：本地幂等键（`alert_id + action` 哈希，TTL 10min）
- `docs/examples/workflow-alert-triage.md`：五步 workflow 的可复制示例

### 4.4 S3：稳定性

- `lib/cache.js`：`LruCache(ttl, max)`，`get/set/invalidateByPrefix`
- `lib/resilience.js`：`TokenBucket`、`CircuitBreaker`（closed/open/half-open）
- `lib/observability.js`：`audit(tool, args, code, ms)` + 聚合计数
- `.github/workflows/ci.yml`：lint job → test job（matrix node 20/22）→ verify job
- `.github/workflows/release.yml`：tag 触发，产出可 `dsh plugin add` 的包

### 4.5 S4：发布

- `README.md` 重写：一句话定位 → 三步安装 → 配置表 → 工具表 → 示例 prompt → 错误码 → FAQ
- `.github/ISSUE_TEMPLATE/bug.yml`、`feature.yml`、`config.yml`
- `.github/PULL_REQUEST_TEMPLATE.md`
- `CONTRIBUTING.md`（分支/提交/测试/发布全流程）
- `CHANGELOG.md`（Keep a Changelog 格式，0.1.0 起）

---

## 5. 工具（Tool）规格清单

> 参数与返回结构在此定稿，实现时不得自行增减字段；改动需同步本文档与 `docs/tool-spec.md`。

| Tool | 必填 | 可选 | 返回要点 | 主要错误 |
|---|---|---|---|---|
| `aisoc_list_alerts` | — | `period`(1h/24h/7d/30d)、`severity`(critical/high/medium/low)、`status`、`owner`、`page`、`limit`(≤100) | `total`、`items[]`（id/标题/等级/状态/时间/来源/关联资产数） | `AISOC_AUTH_FAILED`、`AISOC_RATE_LIMITED`、`AISOC_BAD_REQUEST` |
| `aisoc_get_alert_detail` | `alert_id` | `include_raw`(bool，默认 false) | 告警字段 + 触发规则 + 关联资产 id + 原始日志（截断标记） | `AISOC_NOT_FOUND` |
| `aisoc_list_assets` | — | `keyword`、`asset_type`(host/ip/domain/app)、`tags[]`、`page`、`limit` | `total`、`items[]`（id/名称/类型/IP/责任人/风险数） | `AISOC_BAD_REQUEST` |
| `aisoc_get_asset_detail` | `asset_id` | — | 资产字段 + 漏洞摘要 + 最近告警摘要 | `AISOC_NOT_FOUND` |
| `aisoc_create_ticket` | `title` | `alert_id`、`asset_id`、`content`、`severity`、`assignee` | `ticket_id`、`status`、`created_at` | `AISOC_BAD_REQUEST`、`AISOC_DUPLICATE` |
| `aisoc_update_ticket` | `ticket_id`、`status` | `conclusion`、`tags[]` | `ticket_id`、`status`、`updated_at` | `AISOC_NOT_FOUND`、`AISOC_BAD_REQUEST` |
| `aisoc_add_judge_note` | `alert_id`、`note` | — | `alert_id`、`note_id`、`created_at` | `AISOC_NOT_FOUND` |
| `aisoc_enrich_ioc` | `ioc_type`、`ioc_value` | `days`(默认 30) | `verdict`(malicious/suspicious/unknown)、`score`、`tags[]`、`first_seen`、`last_seen` | `AISOC_BAD_REQUEST` |

通用约束：

1. 所有工具入参走 JSON Schema，`additionalProperties: false`。
2. 所有工具描述文本要写「何时该用 / 何时不该用」，供模型选型。
3. 返回体统一 `{ ok, data | error }`，`error` 含 `code/message/hint`，**绝不抛原始异常给模型**。
4. 单次返回序列化后 ≤ 约 8KB，超出截断并在 `truncated: true` 标记。

---

## 6. 配置、错误码与默认值

### 6.1 配置表

| 字段 | 类型 | 默认 | 约束 | 说明 |
|---|---|---|---|---|
| `endpoint` | string | 必填 | 必须以 `http(s)://` 开头 | AiSOC API 根，如 `http://127.0.0.1:8080/api/v1` |
| `token` | string | 必填 | 长度 ≥ 8 | 敏感，日志掩码 |
| `timeout` | number | 10000 | 1000–60000 | 单请求超时 ms |
| `verify_ssl` | boolean | true | — | 内网自签可设 false，需在文档标注风险 |
| `rate_limit.max` | number | 10 | 1–100 | 每窗口允许请求数 |
| `rate_limit.interval` | number | 1000 | ≥100 | 窗口 ms |
| `cache_ttl.asset` | number | 600000 | ≥0 | 资产缓存 |
| `cache_ttl.alert` | number | 30000 | ≥0 | 告警缓存（写操作后失效） |
| `retry.max` | number | 2 | 0–5 | 仅幂等方法 |
| `retry.backoff` | string | `exponential` | fixed/exponential | 退避策略 |
| `log.level` | string | `info` | debug/info/warn/error | 会话日志级别 |

### 6.2 错误码表（对外稳定契约）

| code | HTTP | retryable | 给模型的 hint |
|---|---|---|---|
| `AISOC_AUTH_FAILED` | 401/403 | 否 | 检查 token 与权限范围，勿重试 |
| `AISOC_NOT_FOUND` | 404 | 否 | 确认 id 是否存在，可先 list 再取 |
| `AISOC_RATE_LIMITED` | 429 | 是（尊重 Retry-After） | 降低查询频率，或等冷却后重试 |
| `AISOC_BAD_REQUEST` | 400/422 | 否 | 修正参数枚举/必填项 |
| `AISOC_SERVER_ERROR` | 5xx | 是 | 后端异常，可稍后重试并上报 |
| `AISOC_TIMEOUT` | — | 是 | 可重试，或调大 timeout |
| `AISOC_UNREACHABLE` | — | 是 | 检查 endpoint/网络/代理 |
| `AISOC_CIRCUIT_OPEN` | — | 否 | 熔断中，返回剩余冷却秒数 |
| `AISOC_DUPLICATE` | — | 否 | 幂等键命中，已存在同类工单，返回已有 id |

---

## 7. 质量与 CI

### 7.1 流水线

| 阶段 | 内容 | 阻断合并 |
|---|---|---|
| `lint` | ESLint（或 `standard`）+ 格式检查 | 是 |
| `test` | `node --test`，matrix `node 20/22` | 是 |
| `verify` | `dsh` 侧 `verify-plugin` 校验包结构/patch 命名（以实际 CLI 为准） | 是 |
| `secret-scan` | gitleaks，防止 token 误提交 | 是 |
| `package` | tag 触发，产出安装包并附 SHA256 | 否（仅 release） |

### 7.2 门禁指标

- `lib/client.js`、`lib/cache.js`、`lib/resilience.js` 行覆盖率 ≥ **70%**，`lib/tools` ≥ **60%**。
- 单测必须**全离线**可跑（mock 服务本地起，不访问外网）。
- PR 新增工具必须有对应单测，否则 CI 不通过（用自定义检查脚本统计 `tools/*.js` 与 `test/*.unit.js` 配对）。

### 7.3 测试矩阵

| 维度 | 用例 |
|---|---|
| 正常 | 三工具正常返回、分页、空结果 |
| 鉴权 | 错误 token、token 过期、权限不足 |
| 网络 | 超时、连接拒绝、TLS 失败、DNS 失败（用 mock 模拟） |
| 后端 | 400、404、429（带 Retry-After）、500、502、非 JSON 响应 |
| 稳定性 | 连续失败触发熔断、冷却后半开恢复、缓存命中/失效 |
| 安全 | 日志中无明文 token、错误体不透传 headers、超长 payload 截断 |
| 模型侧 | 5 条自然语言 prompt，检查模型是否选对工具、参数是否合法 |

---

## 8. Issue / 标签 / 模板

### 8.1 标签体系

| 维度 | 取值 |
|---|---|
| 类型 | `type:feature` `type:bug` `type:docs` `type:chore` `type:security` |
| 优先级 | `p0` `p1` `p2` `p3` |
| 状态 | `status:blocked` `status:needs-design` `status:ready` `status:in-review` |
| 模块 | `area:plugin` `area:config` `area:client` `area:tools` `area:cache` `area:ci` `area:docs` |
| 版本 | `v0.1.0` `v0.2.0` `v0.3.0` `v1.0.0` `v1.x` |
| 其他 | `good-first-issue` `help-wanted` `breaking-change` `needs-repro` |

### 8.2 Issue 粒度

一功能一 issue，标题格式 `[FEAT-007] aisoc_list_alerts 告警查询工具`。正文固定四段：

1. 背景与用户价值（一句话）
2. 验收标准（勾选列表，对应 3.2 的「验收要点」）
3. 技术备注（文件、接口、错误码）
4. 依赖与分支名

### 8.3 PR 要求

- 标题遵循 Conventional Commits，末尾带编号。
- 必填：变更说明、验证步骤（可复制的三条命令）、影响面（配置/工具/错误码是否变）、关联 issue。
- 涉及配置项或工具签名的改动，必须在 PR 里勾选「已更新 docs/tool-spec.md 与 development-plan.md」。

---

## 9. 发布与分发

1. **版本准备**：`package.json` bump + `CHANGELOG.md` 增条目（Added/Changed/Fixed/Security 四节）。
2. **打 tag**：`git tag -a v0.3.0 -m "..." && git push origin v0.3.0`，release workflow 自动产出包。
3. **安装验证**（三种方式都要过一遍，缺一不可）：
   - 本地路径：`dsh plugin add <local-path>`
   - Git：`dsh plugin add github:rballiance/dsh-plugin-aisoc#v0.3.0`
   - 市场/registry（如已上架）：按市场规范提交，附 README 与截图
4. **回滚**：保留上一 tag；发布后 24h 内出现问题直接 `fix` 分支 → 新 patch tag，不回滚 `main` 历史。
5. **发布公告**：README 顶部加版本徽标；Release Notes 注明「破坏性变更」与「配置新增项」。

---

## 10. 风险登记

| ID | 风险 | 概率 | 影响 | 应对 | 触发信号 |
|---|---|---|---|---|---|
| R1 | DSH/Cordis 插件规范与假设不一致（`defineTool`/`inject`/`patch` 字段名） | 高 | 高 | S0 第一件事用最小 demo 验证真实 API；把结论写进 `docs/dsh-plugin-contract.md`；实现层做 `lib/dsh-adapter.js` 隔离差异 | 本地加载失败或工具不出现 |
| R2 | AiSOC OpenAPI 字段与方案假设不符 | 中 | 高 | 先用真实实例拉 openapi.json / 抓一个真实响应，固化 fixture 后再写 tool | mock fixture 与真实返回结构不一致 |
| R3 | AiSOC 无分页或分页参数命名不同 | 中 | 中 | client 层做参数适配，tool 层不感知；缺分页时用 `limit` 截断 + `has_more` 推断 | 大结果集返回超时 |
| R4 | 写操作误触发（模型自行建单/改状态） | 中 | 高 | 写工具描述加「仅在用户明确要求时调用」；幂等键；可选 `dry_run` | 出现非用户指令的建单 |
| R5 | token 泄露到日志/会话 | 中 | 高 | 全链路掩码 + CI gitleaks + 单测断言 | 日志出现 32 位以上随机串 |
| R6 | LLM 循环调用打爆 AiSOC | 中 | 中 | 限流 + 熔断 + 工具描述约束 + 会话级调用预算 | 429 频发 |
| R7 | 单人开发导致分支堆积 | 高 | 低 | 串行短分支、每日合入、周清理 | 存在 >5 天未合入分支 |
| R8 | 二期 Webhook 需公网可达，内网环境不可用 | 中 | 中 | 默认关闭，改用轮询兜底；文档写明网络前提 | 部署环境无入站权限 |

---

## 11. 待核实项（动手前必须确认，避免白写）

| # | 待确认 | 确认方式 | 影响 |
|---|---|---|---|
| 1 | DSH 插件入口的导出形态（`apply` / `Config` / `inject` 具体字段） | 对照官方最小示例或已有插件源码 | 决定 `index.js` 骨架 |
| 2 | 工具注册 API（`ctx.tools.define` / `defineTool` / 其他） | 同上 | 决定 `lib/tools/*` 写法 |
| 3 | `cordis.patch.yml` 的 profile 挂载语法与 id 约束 | `verify-plugin` 或官方文档 | 决定安装是否成功 |
| 4 | 插件包是否需要构建产物、`files` 白名单、`engines` 约束 | 官方模板 `package.json` | 决定发布形态 |
| 5 | 是否支持 HMR / 配置热重载 | 官方文档 | 决定 FEAT-023 实现方式 |
| 6 | 市场（dsh.so 或等价）上架流程与审核要求 | 市场提交页 | 决定 S4 排期 |

> 处理原则：这 6 项在 S0 内一次性查清并写入 `docs/dsh-plugin-contract.md`，**不允许边猜边写**。若某项短期查不到，实现时集中在 `lib/dsh-adapter.js` 一处，替换成本控制在半小时内。

---

## 12. 下一步（本周即可执行）

1. 建 `chore/repo-scaffold` 分支，落 LICENSE / .gitignore / package.json 骨架（0.5d）。
2. 用官方最小示例验证第 11 节的 1–3 项，产出 `docs/dsh-plugin-contract.md`（0.5d）。
3. 拉取真实 AiSOC 的 openapi 与一条告警响应，产出 `docs/aisoc-api-notes.md` + fixture（0.5d）。
4. 批量建 issue：FEAT-001~009 + FEAT-018，套用标签与分支名（0.2d）。

这四件事做完，`main` 上就有了「可加载的空插件 + 已验证的契约 + 真实 fixture」，S1 才能做到 7 天出 MVP。
