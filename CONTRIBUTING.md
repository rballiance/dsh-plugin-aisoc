# 贡献指南（CONTRIBUTING）

本文档与本仓库 `docs/development-plan.md` 配套。开发计划、分支映射、功能清单以那份文档为准，本文只讲「怎么动手」。

## 1. 环境要求

- Node.js ≥ 20（CI 覆盖 20 / 22）
- git ≥ 2.30
- DSH 可用的本地 profile（用于加载验证）

## 2. 首次准备

```bash
git clone https://github.com/rballiance/dsh-plugin-aisoc.git
cd dsh-plugin-aisoc
npm install
npm test
```

## 3. 分支规范

从最新 `main` 切出，分支名 = `<前缀>/<编号>-<slug>`：

| 前缀 | 用途 | 示例 |
|---|---|---|
| `feat/` | 新功能 | `feat/FEAT-007-list-alerts` |
| `fix/` | 缺陷修复 | `fix/FIX-012-token-mask-leak` |
| `docs/` | 文档 | `docs/readme-quickstart` |
| `refactor/` | 不改变行为的重构 | `refactor/client-error-mapping` |
| `test/` | 测试补充 | `test/tools-schema-contract` |
| `chore/` | 构建、CI、依赖 | `chore/FEAT-020-ci-pipeline` |
| `hotfix/` | 线上紧急修复 | `hotfix/v0.3.1-ssl-verify` |

硬规则：

1. 一个分支只做一件事，生命周期 ≤ 3 天。
2. 不允许无编号分支，不允许 `dev` / `test` / `temp` 这类命名。
3. 禁止在 `main` 上直接提交，全部走 PR + Squash merge。

## 4. 提交信息

Conventional Commits，scope 用模块名（`plugin|config|client|tools|alerts|assets|tickets|intel|cache|resilience|obs|ci|docs`）。

```
feat(tools): add aisoc_list_alerts with severity/status filters

- 支持 period/severity/status/owner 过滤
- 返回结果裁剪为 LLM 友好的精简结构

Refs: FEAT-007
```

- 标题 ≤ 72 字符，英文小写祈使句；正文可用中文。
- 一个 commit 只做一件事。

## 5. 代码约定

- 纯 ESM，无构建步骤，不使用 TypeScript 源码（如需类型，用 JSDoc）。
- 不引入运行时依赖，网络一律用原生 `fetch`。
- 新增工具必须放在 `lib/tools/<域>.js` 并导出为数组，供统一注册。
- 所有对外错误走统一错误码（见 development-plan 第 6 节），不得抛原始异常。
- 日志中禁止出现 token、Authorization 头、完整原始 payload。
- 新增配置项必须同步 `lib/schema.js`、README 配置表、`docs/tool-spec.md`。

## 6. 测试

```bash
npm test                    # 全部离线单测
node test/smoke.js --endpoint=http://127.0.0.1:8080/api/v1 --token=xxx
```

要求：

- 单测必须能离线跑通（mock 服务本地启动，不依赖真实 AiSOC）。
- 新增工具有正常路径 + 至少 2 条异常路径用例。
- 覆盖率：`lib/client.js` `lib/cache.js` `lib/resilience.js` ≥ 70%，`lib/tools` ≥ 60%。

## 7. PR 流程

1. 推送分支，开 PR，标题同提交规范并带编号。
2. 填写 PR 模板：变更说明 / 验证步骤 / 影响面 / 关联项。
3. CI 三阶段（lint、test、verify）全绿。
4. Squash merge 到 `main`，合并后删除 head 分支。
5. `main` 保持线性历史，禁止 force push。

## 8. 发布（维护者）

1. `package.json` bump + `CHANGELOG.md` 增条目。
2. `git tag -a v0.3.0 -m "..."` 并推送 tag。
3. 三种安装方式各验证一次：本地路径、`github:rballiance/dsh-plugin-aisoc#v0.3.0`、市场。
4. Release Notes 写明破坏性变更与新增配置项。
