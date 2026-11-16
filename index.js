/**
 * dsh-plugin-aisoc — 根插件（dsh/Cordis 形态，契约隔离见 lib/adapter.js）
 *
 * P1（v0.1.0）能力：
 * - 配置校验（FEAT-002）：非法配置拒绝加载，不静默兜底
 * - 凭据脱敏（FEAT-003）：lib/mask.js，全链路日志/错误共用
 * - HTTP 客户端（FEAT-004）+ 错误映射（FEAT-005）：lib/client.js / lib/errors.js
 * - 存储层（FEAT-101）：sqlite/json 双驱动 + 审计哈希链 + 台账只追加
 *
 * P2+（引擎/工具/页面）按 docs/architecture.md §10 分期装配。
 */

import { validateConfig } from './lib/schema.js'
import { AisocError } from './lib/errors.js'
import { bootstrap } from './lib/adapter.js'

export const name = 'aisoc'

// 注意：不导出 Config（dsh 无 schemastery 校验面，DS-Bot 0.3.6 同样不导出）。
// 配置校验由 apply 内的 validateConfig 完成——非法配置拒绝加载（AISOC_CONFIG_INVALID）。

// 可注入 service（cordis 规则：service 不声明 inject 就不能属性访问，直接抛
// "cannot get property X without inject"；访问存在但未启动的 service 则插件挂起等待）。
// 按 dsh web 实测两轮启动日志核实：
// - logger：**不 inject**——dsh web 组合里它永不激活（声明后插件 pending 等 logger），
//   代码中也不访问 ctx.logger，统一走 console（dsh 会把进程输出收进 startup 日志）
// - webServer：HTTP 路由正道（dsh-host-webserver register 源码核实；console 路由依赖）
// - connection：DS-Bot 会话通道（console 降级链次选）
// - llm：宿主模型流式通道（triage 依赖，缺失走 BYOK/确定性兜底）
// - tools：Agent 工具注册（41 个工具面，缺失走进程内注册表兜底）
// scheduler 是插件自研（无宿主探测）。
export const inject = ['webServer', 'connection', 'llm', 'tools']

/**
 * @param {object} ctx 宿主上下文
 * @param {object} config 用户配置（patch.yml，由 validateConfig 校验）
 */
export async function apply(ctx, config) {
  // logger 非必需：adapter 与各 Service 均不访问 ctx.logger（console 兜底）
  const result = validateConfig(config)
  if (!result.ok) {
    // 非法配置拒绝加载——对应 AiSOC「配置错误不静默兜底」原则
    throw new AisocError('AISOC_CONFIG_INVALID', `配置校验失败：${result.errors.join('；')}`, {
      details: result.errors,
    })
  }
  const { aisoc, dispose } = await bootstrap(ctx, result.config)
  // cordis 契约（实测核实）：异步 apply 的 resolve 值必须是 disposer 函数或 null/undefined，
  // 返回 {aisoc, dispose} 对象会被当 effect 收集并抛 "Invalid effect"。
  // 这里返回清理函数本身（cordis 收集为 disposer），aisoc/dispose 挂为函数属性——
  // 测试与本库内部仍可解构 {aisoc, dispose}，两种消费形态兼容。
  const finalize = () => dispose()
  finalize.aisoc = aisoc
  finalize.dispose = dispose
  return finalize
}
