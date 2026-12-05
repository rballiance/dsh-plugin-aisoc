/**
 * dsh 契约隔离层（development-plan R1：所有"宿主能力可能不存在"的差异收口于此）
 *
 * 契约已按 DS-Bot 0.3.6 源码核实（dsh = @deepseek-ai/cordis fork）：
 * - 插件入口：export const name/inject + apply(ctx, config)；配置为 plain object（cordis.patch.yml）
 * - 工具面：ctx.tools.register({name, description, parameters, execute})（探测序 register→define→进程内）
 * - 模型面：ctx.llm.stream(request) 流式（chunk: text-delta/usage/finish），无 complete，插件侧聚合
 * - Web 路由：ctx.connection.fetch.register({path, methods, requestBody, fetch})，同源 cookie 认证
 * - 生命周期：ctx.effect(fn, label) 立即执行 fn、返回值作 disposer（无 dispose 事件，保留兜底）
 * - 命名空间：ctx.aisoc.*（如宿主要求其他暴露方式，只改本文件）
 */

import { EventEmitter } from 'node:events'
import { join } from 'node:path'
import { mask, logSummary } from './mask.js'
import { AUDIT } from './audit-actions.js'

/**
 * 事件总线：宿主能力优先，进程内兜底（接口一致）
 * @param {object} ctx
 */
export function createBus(ctx) {
  if (typeof ctx?.emit === 'function' && typeof ctx?.on === 'function') {
    return {
      kind: 'host',
      emit: (event, payload) => ctx.emit(event, payload),
      on: (event, fn) => { ctx.on(event, fn) },
    }
  }
  const ee = new EventEmitter()
  ee.setMaxListeners(64)
  return {
    kind: 'fallback',
    emit: (event, payload) => ee.emit(event, { event, payload }),
    on: (event, fn) => ee.on(event, (m) => fn(m.payload, m)),
  }
}

/**
 * 调度器：可枚举、可全停；dispose 时逐个取消
 * @param {object} ctx
 */
export function createScheduler(ctx) {
  const timers = new Set()
  // 只用全局 setInterval：cordis 的 ctx.setInterval/ctx.scheduler 内部读取 'timer' service，
  // 未 inject 时属性访问会被 cordis 拒绝（"cannot get property timer without inject"）。
  // 清理由 stopAll() 统一负责（dispose 链会调用），生命周期语义不打折。
  const cancelOne = (t) => {
    try { clearInterval(t) } catch { /* 已清除 */ }
  }
  return {
    every(ms, fn, label = 'task') {
      const t = setInterval(() => safe(fn), ms)
      const handle = { cancel() { timers.delete(t); cancelOne(t) } }
      timers.add(t)
      return handle
    },
    stopAll() {
      for (const t of timers) { cancelOne(t) }
      timers.clear()
    },
    size() { return timers.size },
  }
  function safe(fn) {
    try { fn() } catch (err) {
      // 不访问 ctx.logger：该 service 在 dsh web 组合中未注入（访问会挂起插件）
      console.error('[aisoc] scheduled task failed', logSummary(mask(err)))
    }
  }
}

/**
 * Service 装配表（技术债：adapter if 链 → 元数据循环装配——加新 service 只在表尾追加一项）
 *
 * 每项：key=挂载槽位（aisoc.<key>）；enabled(config, aisoc)=门控（config 开关与
 * 依赖 service 存在性显式声明）；mount=多实例槽位映射（模块命名导出 → 槽位）；
 * after(aisoc, config, logger)=装配后钩子（scheduler/种子数据等装配期动作）。
 * 表序即依赖序（db → ingest → detect → ... → infra），禁止乱序插入。
 */
const SERVICES = [
  { key: 'db', import: () => import('./services/db.js'), enabled: () => true },
  {
    key: 'settings', import: () => import('./services/settings.js'), create: 'createSettings', enabled: () => true,
    after: (aisoc, config, logger) => {
      // 设置面板覆盖层（FEAT-023）：应用持久化覆盖（重启持久；db 装配后、其余 service 前）
      const n = aisoc.settings.applyAtBoot()
      if (n > 0) logger.info?.('[aisoc] settings overrides applied', { count: n })
    },
  },
  { key: 'ingest', import: () => import('./services/ingest.js'), enabled: (c) => c.ingest.enabled },
  { key: 'connectors', import: () => import('./services/connectors.js'), enabled: (c) => c.ingest.enabled && (c.ingest.connectors ?? []).length > 0 }, // FEAT-121 定时连接器
  {
    key: 'detect', import: () => import('./services/detection.js'), enabled: (c) => c.detect.enabled,
    after: async (aisoc, config, logger) => {
      const { STARTER_RULES } = await import('../data/starter-rules.js')
      aisoc.detect.loadRules(STARTER_RULES) // 已存在的规则保留 overlay 状态（enabled/reason）
      // 内置检测内容包（v8）：插件目录 rules/pack-*.json——幂等 upsert，pack/ref 溯源入库
      if (config.detect.builtin_packs !== false) {
        try {
          const { readdirSync, readFileSync } = await import('node:fs')
          const { fileURLToPath } = await import('node:url')
          const packDir = fileURLToPath(new URL('../rules/', import.meta.url))
          const packFiles = readdirSync(packDir).filter((f) => f.endsWith('.json'))
          for (const f of packFiles) {
            try {
              const parsed = JSON.parse(readFileSync(`${packDir}/${f}`, 'utf8'))
              const list = Array.isArray(parsed) ? parsed : (parsed.rules ?? [parsed])
              const results = aisoc.detect.loadRules(list)
              const refused = results.filter((r) => !r.accepted)
              aisoc.db.appendAudit({
                action: AUDIT.RULES_PACK_LOAD, resource: 'detection_rules', resource_id: f,
                changes: { loaded: results.length - refused.length, refused: refused.length, file: f },
              })
            } catch (err) {
              logger.error?.('[aisoc.detect] 内置内容包导入失败', { file: f, reason: logSummary(mask(err)) })
            }
          }
          if (packFiles.length > 0) logger.info?.('[aisoc.detect] 内置内容包装载完成', { files: packFiles.length })
        } catch { /* 插件目录不可读：只有 starter 集 */ }
      }
      // 批量规则导入（FEAT-122）：rules_dir 下 *.json（单个规则对象 / 数组 / {rules:[]}），
      // 导入失败单文件跳过——启动不被坏文件阻塞
      try {
        const { readdirSync, readFileSync } = await import('node:fs')
        const ruleFiles = readdirSync(config.detect.rules_dir).filter((f) => f.endsWith('.json'))
        for (const f of ruleFiles) {
          try {
            const parsed = JSON.parse(readFileSync(join(config.detect.rules_dir, f), 'utf8'))
            const list = Array.isArray(parsed) ? parsed : (parsed.rules ?? [parsed])
            aisoc.detect.loadRules(list)
          } catch (err) {
            logger.error?.('[aisoc.detect] rules_dir 导入失败', { file: f, reason: logSummary(mask(err)) })
          }
        }
        if (ruleFiles.length > 0) logger.info?.('[aisoc.detect] rules_dir 导入完成', { files: ruleFiles.length })
      } catch { /* rules_dir 不存在/不可读：只有 starter 集 */ }
    },
  },
  { key: 'corr', import: () => import('./services/correlation.js'), enabled: (c, a) => c.detect.enabled && !!a.ingest },
  {
    key: 'intel', import: () => import('./services/intel.js'), enabled: (c) => c.intel.enabled,
    after: (aisoc, config, logger) => {
      if (!config.intel.kev.enabled) return
      // 定时拉取 KEV；不立即执行（离线/无网环境启动不外呼）
      aisoc.scheduler.every(config.intel.kev.interval_ms, () => {
        Promise.resolve(aisoc.intel.pollKev()).catch((err) => {
          logger.error?.('[aisoc.intel] KEV poll failed', logSummary(mask(err)))
        })
      }, 'intel-kev-poll')
    },
  },
  { key: 'ledger', import: () => import('./services/ledger.js'), enabled: () => true }, // P3 依赖序：ledger → triage → actions → playbook → evidence
  { key: 'triage', import: () => import('./services/triage.js'), enabled: (c, a) => c.triage.enabled && !!a.corr },
  { key: 'actions', import: () => import('./services/actions.js'), enabled: (c) => c.actions.enabled },
  { key: 'playbook', import: () => import('./services/playbook.js'), enabled: (c, a) => c.playbook.enabled && c.actions.enabled && !!a.corr },
  { key: 'evidence', import: () => import('./services/evidence.js'), enabled: () => true },
  { key: 'escalate', import: () => import('./services/escalate.js'), enabled: (c) => c.escalate.enabled }, // P4：认领时钟
  {
    key: 'hunt', import: () => import('./services/hunt.js'), enabled: (c) => c.hunt.enabled,
    mount: { hunt: 'createService', retention: 'createRetentionService' }, // 狩猎 + 保留期清扫一并挂载
  },
  { key: 'ueba', import: () => import('./services/ueba.js'), enabled: (c, a) => !!a.detect },
  { key: 'honeytokens', import: () => import('./services/honeytokens.js'), enabled: (c, a) => !!a.detect }, // 蜜罐 first-touch（gap A④；表空即零行为）
  { key: 'webhooks', import: () => import('../lib/webhooks.js'), enabled: (c) => (c.notifier?.webhooks ?? []).length > 0 }, // FEAT-022 签名事件订阅推送（secret 缺失装载期抛错）
  { key: 'reports', import: () => import('./services/reports.js'), enabled: () => true },
  { key: 'console', import: () => import('./services/console.js'), enabled: (c) => c.console.enabled },
  {
    key: 'infra', import: () => import('./services/infra.js'), enabled: () => true, // Service 常驻（status/lake 只读查询随时可用）
    after: (aisoc, config, logger) => {
      if (!config.infra.enabled) return
      // enabled=true 时后台自动初始化（compose 生成 → 拉镜像 → 启动 → 健康等待 → 建库表），不阻塞 bootstrap
      void Promise.resolve(aisoc.infra.up()).then(
        (st) => logger.info?.('[aisoc.infra] auto-init ready', { lake_up: st.lake_up, services: st.services.map((s) => `${s.key}:${s.state}`).join(',') }),
        (err) => logger.error?.('[aisoc.infra] auto-init failed', logSummary(mask(err))),
      )
      // 实体图定时双写（Neo4j 加速层；不可达时静默，查询自动回退进程内）
      aisoc.scheduler.every(60000, () => {
        Promise.resolve(aisoc.infra.graphSync(aisoc)).catch(() => {})
      }, 'infra-graph-sync')
    },
  },
]

/**
 * 根装配（FEAT-101）：校验后的配置 → 打开 db → 挂 ctx.aisoc → 注册 dispose。
 * Service 经 SERVICES 装配表循环装配（依赖序在表中显式维护）。
 * @param {object} ctx 宿主上下文
 * @param {object} config 已校验配置
 * @returns {Promise<{aisoc: object, dispose: () => void}>}
 */
export async function bootstrap(ctx, config) {
  // 自有 logger：不碰 ctx.logger（dsh web 未提供该 service，属性访问会让插件挂起等待）。
  // console 输出由 dsh 收进 startup 日志（实测：插件错误经此可见）。
  const logger = console
  /** @type {object} 插件命名空间：Service 之间经 ctx.aisoc.* 互访 */
  const aisoc = { config, bus: createBus(ctx), scheduler: createScheduler(ctx) }
  // 命名空间暴露：cordis proxy 对未知属性赋值可能拒绝——失败不影响插件运行
  // （Service 之间全部经闭包参数 aisoc 互访，不依赖 ctx.aisoc）
  try { ctx.aisoc = aisoc } catch (err) { logger.info?.('[aisoc] ctx.aisoc 暴露被宿主拒绝（不影响运行）', logSummary(mask(err))) }

  // —— adapter 能力先于 Service 装配（llm/notifier 是 Service 的依赖）——
  const { resolveLlm } = await import('./llm.js')
  aisoc.llm = resolveLlm(ctx, config)
  const { createNotifier } = await import('./notifier.js')
  aisoc.notify = createNotifier(ctx, config, aisoc)

  // —— Service 装配（依赖序在 SERVICES 表中显式维护；禁用/依赖缺失 → 跳过，事件链路自动截断——架构文档 D1）——
  for (const svc of SERVICES) {
    if (!svc.enabled(config, aisoc)) continue
    const mod = await svc.import()
    const slots = svc.mount ?? { [svc.key]: svc.create ?? 'createService' }
    for (const [slot, fnName] of Object.entries(slots)) {
      aisoc[slot] = await mod[fnName](ctx, config, aisoc)
    }
    if (svc.after) await svc.after(aisoc, config, logger)
  }

  // —— 扩展点装配（架构文档 §15）：其他 cordis 插件 inject 'dsh-plugin-aisoc' 后经 aisoc.extend 挂能力 ——
  {
    const { registerTool } = await import('./tools/registry.js')
    aisoc.extend = {
      // 数据面：注册 HTTP/页面端点（console 禁用时不可用——诚实缺失而非静默失败）
      registerEndpoint: aisoc.console?.registerEndpoint ?? null,
      // 工具面：注册 Agent 工具（宿主可用注册宿主，否则进程内注册表）
      registerTool: (def) => registerTool(ctx, aisoc, def),
      // 事件面：bus 为订阅式 pub/sub，事件契约见 docs/architecture.md §3
      bus: aisoc.bus,
    }
  }

  // —— Agent 工具面（宿主 ctx.tools 优先，进程内注册表兜底）——
  const { registerTools } = await import('./tools/registry.js')
  aisoc.toolsMeta = registerTools(ctx, aisoc)

  const disposers = [
    () => aisoc.scheduler.stopAll(),
    () => aisoc.db.close(),
  ]
  const dispose = () => {
    for (const d of disposers.splice(0)) {
      try { d() } catch (err) { logger.error?.('[aisoc] dispose step failed', logSummary(mask(err))) }
    }
  }
  // 生命周期：dsh 真实契约是 ctx.effect(fn, label) 返回 disposer（DS-Bot 0.3.6 核实）；
  // ctx.on('dispose') 仅作非 cordis 宿主的兜底。
  if (typeof ctx.effect === 'function') ctx.effect(() => dispose, 'aisoc: dispose')
  else if (typeof ctx.on === 'function') ctx.on('dispose', dispose)

  logger.info?.('[aisoc] plugin bootstrapped', { storage: config.storage.driver, bus: aisoc.bus.kind })
  return { aisoc, dispose }
}
