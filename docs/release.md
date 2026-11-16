# dsh 插件发布方案（dsh-plugin-aisoc 标准）

> 依据 DS-Bot 0.3.6 / @deepseek-ai/dsh 0.2.2-rc.1 实测契约整理。发布 = npm 包（服务端 Cordis Service + 浏览器 client AMD 模块）+ cordis.patch.yml 挂载声明。

## 1. 发布物形态（不可变更的宿主契约）

| 产物 | 契约 |
|---|---|
| `package.json` | `name` = 包名，**client.js 的 `__ModuleLoader__.load` id 必须等于包名**；`dsh.client`（浏览器半区发现入口）+ `dsh.bundle.patch`（指向 cordis.patch.yml） |
| `client.js` | 单 AMD 模块（宿主不支持多 client 模块），`files` 白名单已含 |
| `cordis.patch.yml` | `insert: [{id, name}]`——服务端 Service 挂载；`config` 为**整体替换语义**，默认不写（由插件 validateConfig 补默认值），写则接管宿主侧配置 |
| `lib/` `rules/` `playbooks/` `hunts/` `data/` | 服务端代码与静态资产 |
| 不进发布物 | `test/` `docs/` `.ext-sim.mjs` 等（files 白名单已排除） |

## 2. 版本策略（双轨，见 §2 详情）

- **发布版本** `package.json.version`（SemVer）：MINOR = 向后兼容增量（新工具/端点/Tab/事件/SCHEMA+1 自动迁移）；MAJOR = 契约破坏（扩展点/总线事件/工具名/config 语义）
- **存储版本** `lib/storage/schema.js SCHEMA_VERSION`：独立单调递增，**每 bump 必须配自动迁移路径**（sqlite 幂等补列 / JSON 首建），无迁移路径禁止 bump
- 0.x 阶段 MINOR 可夹带 breaking 但 CHANGELOG 必须标 `BREAKING:`；1.0 冻结条件：扩展点契约 + 总线事件清单 + 工具名冻结 + 迁移链实测

## 3. 发布前检查清单（全部通过才可发）

```bash
# 1. 语法与全量测试
node --check client.js && node --check index.js
node --test --test-force-exit "test/**/*.test.js"        # 0 fail

# 2. 发布物完整性：包内容 = files 白名单、无缺漏（client id 校验）
npm pack --dry-run                                        # 核对文件清单
node -e "console.log(require('./client.js').match(/load\(\{ id: '([^']+)/)?.[1] === require('./package.json').name ? 'client id OK' : 'FAIL')"

# 3. 版本一致性
node -e "const {SCHEMA_VERSION}=require('./lib/storage/schema.js');console.log('SCHEMA_VERSION =', SCHEMA_VERSION, '（有迁移路径？）')"
node -e "const h=require('./lib/health.js'); console.log('health 含 plugin_version？发布含版本可见性')"

# 4. 迁移演练（有老库升级场景时必做）
#   用 v(n-1) 代码造 data 目录 → v(n) 代码启动 → 验证自动迁移 + verifyAuditChain ok

# 5. 变更记录
#   CHANGELOG.md：本版本段落齐全；breaking 逐条标注；工具/端点/事件增删列出
```

## 4. 发布步骤

```bash
# ① 定版：只在此刻写 version（开发期保持 0.x.0-dev）
npm version 0.2.0            # 自动改 package.json + 建 git commit

# ② 打 tag（版本号永远对齐 tag）
git tag v0.2.0 && git push --tags

# ③ 发布（三选一，按宿主环境）
npm publish                  # 私有 registry（推荐，宿主 npm install 即装）
# 或：打包目录拷贝到宿主插件目录（node_modules/dsh-plugin-aisoc 同构即可）
# 或：离线交付 npm pack 产出的 tgz

# ④ 预发布：npm version 0.2.0-rc.1 → tag v0.2.0-rc.1 → npm publish --tag next
#    宿主验证通过后摘后缀重发正式版（tag latest）
```

## 5. 宿主侧安装 / 升级路径

**安装**：`npm install dsh-plugin-aisoc` → 宿主 bundle 合并 cordis.patch.yml（insert 生效）→ client 经 `dsh.client` manifest 被浏览器发现加载。

**升级关键行为**（发布者要向宿主说明）：
1. **config**：插件默认值来自 `validateConfig`（apply 内自补全）——升级新增配置项有默认值，宿主无需改 patch.yml；若宿主 patch.yml 写了 `config:` 块（整体替换语义），新增项**不会**自动出现，需宿主同步
2. **存储**：老 data 目录启动自动轻迁移（v(n-1)→v(n) 幂等补列 + meta 版本更新）；迁移失败会明确报错而非静默损坏
3. **审计链**：升级不动审计内容；历史断链（毫秒碰撞缺陷）用页面「重密封修复」/ `aisoc_reseal_audit_chain` 一次性修复

## 6. 回滚预案

- 代码回滚：保留上一版本 tgz/目录；**注意 SCHEMA_VERSION 高版本库拒绝被旧代码打开**（防降级损坏）——回滚前必须**先备份 data 目录**
- 数据回滚：恢复 data 目录快照（发布前对 data 目录做一次快照是标准前置动作）
- 审计语义：审计链是 append-only + 哈希链，**不存在"发布回滚把审计抹掉"的路径**——这是特性不是缺陷

## 7. 发布责任边界（谁验证什么）

| 角色 | 验证 |
|---|---|
| 发布者 | §3 清单全绿、CHANGELOG 完整、tgz 内容核对 |
| 宿主管理员 | patch.yml config 块同步、data 备份、升级后 `health` 端点版本/链完整性确认 |
| 使用者 | Agent 工具清单（新工具出现）、页面 Tab 完整、审计 Tab 绿 |
