# Roadmap 与待办清单

> 快照基线：v0.2.0（2026-11-16 发布，CI 三矩阵绿）。
> 本文档是**唯一活着的待办清单**——`docs/development-plan.md` 是 v0.1 规划基线（当时定位"封装 AiSOC OpenAPI"），实际演进为本地嵌入式引擎，两者差异见 §1。
> 机制：做完一项勾一项 + CHANGELOG 记录；新想法先落这里再动手。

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
| FEAT-026 ATT&CK 映射 | 🔶 部分——规则侧 mitre 声明 + 覆盖率统计有；告警侧动态战术推断无 |

## 2. 功能缺口（用户可感知）

- [ ] **设置面板**（原 FEAT-023）：页面可视化改配置，替代"编辑 patch.yml/Schemastery"断层——13 Tab 齐了但配置改不了，体验缺口最大
- [ ] **SMTP 通知通道**：notifier.js 显式降级标记（"P4 接入 SMTP"）——通知闭环最薄弱环节
- [ ] **外部依赖熔断**：OpenSearch/Neo4j/连接器拉取加熔断 + 冷却 + 半开探测（对齐原 FEAT-016 语义）
- [ ] **告警侧 ATT&CK 动态推断**：告警产生时按规则 mitre + 行为特征映射战术（对齐原 FEAT-026）
- [ ] 多实例 profile（原 FEAT-024，低优先）
- [ ] 冒烟 CLI（原 FEAT-019，被 plugin_health 部分替代，看需求）

## 3. 已知技术债（有实测数据，测试护栏齐全）

- [ ] **appendAudit O(1) 化**：当前每次全量拉取+排序取链尾，1 万条实测单条 0.3ms 且线性放大——改服务内存 `lastHash/lastSeq`（启动恢复一次），append O(1)
- [ ] **verifyAuditChain 结果缓存**：1 万条实测 21ms/次全量重放，总览/审计页轮询持续付费——count 不变直接返回缓存
- [ ] **错误类型统一**：escalate.js 3 处裸 `Error` → `AisocError`（404/500 语义区分，Agent 工具拿错误码）
- [ ] **装配表驱动**：adapter.js 213 行 if 链 → 每个 service 导出 `{key, deps, enabled, create}` 元数据循环装配（加第 12 个服务前做）
- [ ] 小重复：note id 手写 4+ 处 → `newId('note')`；审计 action 字面量 10+ 处 → 常量表
- [ ] 文档：architecture.md §14 端点计数 34=25+9 已漂移（实际 36=25+11）

## 4. 发布链尾巴

- [ ] **npm publish**：登录未完成，当前仅 GitHub tgz 分发；**publish 前必须先 patch bump**（registry 版本 = git tag = Release 三方一致，见 release.md §4）
- [ ] **Node 20 本地测试体验**：engines 声明 `>=20`，但 test script glob 需 Node 21+（CI 已分支兜底）——要么 scripts 按版本分支，要么 engines 诚实改 `>=22`（Node 20 已于 2026-04 EOL，倾向后者）
- [ ] GitHub Release 附件随下个 patch 版本同步（v0.2.1）

## 5. 建议执行顺序

1. P0 技术债三项（§3 前 3 条，约 20 分钟，性能保险 + 行为改善立现）
2. 设置面板（§2 首项，最大体验缺口）
3. SMTP 通道（§2 次项）
4. 装配表驱动（加第 12 个服务之前）
5. patch bump v0.2.1 + npm publish（发布链收口）
