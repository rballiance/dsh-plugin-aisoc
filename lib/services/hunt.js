/**
 * aisoc.hunt — 狩猎 Service（FEAT-116）
 * 复刻自：AiSOC hunts——封闭模板 + 参数绑定（无自由查询），执行留痕 hunts 表，
 * 支持定时执行（config.hunt.schedules）。retention/legal hold 同文件实现（FEAT-116 扩展）。
 * v8 假设包（gap 分析 P1）：hunts/ 目录 JSON 包——每包 = 假设 + 封闭模板 + 参数（+可选定时），
 * 文件即真相（启动幂等装载，重启重读），对齐原版 68 条假设包的「带假设的狩猎」语义。
 */

import { readdirSync, readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { newId } from './db.js'
import { AUDIT } from '../audit-actions.js'
import { AisocError } from '../errors.js'

/** 封闭狩猎模板：参数白名单，杜绝自由 SQL（对齐原版 68 条 YAML 库的能力语义，按插件事件字段覆盖） */
export const HUNT_TEMPLATES = {
  'events-by-action': { params: ['action'], run: (db, p) => db.where('events', (e) => e.action === p.action) },
  'events-by-actor-kind': { params: ['actor_kind'], run: (db, p) => db.where('events', (e) => e.actor_kind === p.actor_kind) },
  'events-by-resource': { params: ['resource'], run: (db, p) => db.where('events', (e) => e.resource === p.resource) },
  'events-by-location': { params: ['location'], run: (db, p) => db.where('events', (e) => e.location === p.location) },
  'events-by-severity': { params: ['severity'], run: (db, p) => db.where('events', (e) => e.severity === p.severity) },
  'events-by-connector': { params: ['connector_type'], run: (db, p) => db.where('events', (e) => e.connector_type === p.connector_type) },
  'events-by-ocsf-class': { params: ['ocsf_class'], run: (db, p) => db.where('events', (e) => e.ocsf_class === p.ocsf_class) },
  'events-by-outcome': { params: ['outcome'], run: (db, p) => db.where('events', (e) => e.outcome === p.outcome) },
  'auth-failures': { params: [], run: (db) => db.where('events', (e) => (e.action ?? '').startsWith('auth.') && e.outcome === 'failure') },
  'auth-failures-by-user': { params: ['actor_id'], run: (db, p) => db.where('events', (e) => (e.action ?? '').startsWith('auth.') && e.outcome === 'failure' && (e.raw?.actor?.id ?? '') === p.actor_id) },
  'high-severity-events': { params: [], run: (db) => db.where('events', (e) => ['high', 'critical'].includes(e.severity)) },
  'synthetic-events': { params: [], run: (db) => db.where('events', (e) => !!e.is_synthetic) },
  'failed-resource-writes': { params: [], run: (db) => db.where('events', (e) => (e.action ?? '').includes('write') && e.outcome === 'failure') },
  'audit-log-clear': { params: [], run: (db) => db.where('events', (e) => (e.action ?? '').includes('log.clear')) },
  'service-account-activity': { params: [], run: (db) => db.where('events', (e) => e.actor_kind === 'service' || (e.raw?.actor?.id ?? '').includes('svc')) },
  'admin-action-sweep': { params: [], run: (db) => db.where('events', (e) => (e.action ?? '').startsWith('admin.') || (e.action ?? '').includes('role.')) },
  'network-outbound': { params: [], run: (db) => db.where('events', (e) => (e.action ?? '').includes('network') && (e.action ?? '').includes('outbound')) },
  'data-export-sweep': { params: [], run: (db) => db.where('events', (e) => (e.action ?? '').includes('export') || (e.action ?? '').includes('download')) },
  'rare-locations': { params: ['locations'], run: (db, p) => db.where('events', (e) => e.location && !p.locations.includes(e.location)) },
  'retro-ioc-sweep': {
    params: [],
    run: (db, _p, aisoc) => {
      const r = aisoc?.intel?.retroSweep?.()
      if (!r) throw new Error('intel service 未装配，retro 扫描不可用')
      return r.alert_ids.map((id) => db.get('alerts', id)).filter(Boolean)
    },
  },
}

/** 假设包声明校验（封闭模板 + 参数白名单语义不因包装载放松） */
export function validHuntPack(p) {
  if (!p || typeof p !== 'object') return false
  if (!p.id || typeof p.id !== 'string') return false
  if (!p.template || !(p.template in HUNT_TEMPLATES)) return false
  const required = HUNT_TEMPLATES[p.template].params
  const params = p.params ?? {}
  return required.every((k) => params[k] !== undefined)
}

/**
 * @param {object} ctx
 * @param {{hunt: {enabled: boolean, schedules: Array<{template: string, params: object, interval_ms: number}>, packs_dir?: string}, retention: object}} config
 * @param {{db: object, scheduler: object}} aisoc
 */
export function createService(ctx, config, aisoc) {
  const { db, scheduler } = aisoc
  /** @type {Map<string, object>} 假设包注册表（文件即真相：启动时装载，重启重读） */
  const packs = new Map()

  function runHunt(template, params = {}, { trigger = 'manual' } = {}) {
    const def = HUNT_TEMPLATES[template]
    if (!def) throw new Error(`未知狩猎模板 ${template}，可用：${Object.keys(HUNT_TEMPLATES).join('/')}`)
    const missing = def.params.filter((k) => params?.[k] === undefined)
    if (missing.length > 0) throw new Error(`模板 ${template} 缺少参数: ${missing.join(',')}`)
    const started = Date.now()
    const rows = def.run(db, params, aisoc)
    const hunt = db.insert('hunts', {
      id: newId('hnt'),
      template,
      params,
      status: 'completed',
      findings_count: rows.length,
      trigger,
      created_at: new Date().toISOString(),
      executed_at: new Date().toISOString(),
    })
    db.appendAudit({ action: AUDIT.HUNT_EXECUTED, resource: 'hunts', resource_id: hunt.id, changes: { template, findings: rows.length } })
    return {
      hunt_id: hunt.id, template, count: rows.length, duration_ms: Date.now() - started, trigger,
      sample: rows.slice(0, 50).map(({ id, action, actor_kind, resource, outcome, severity, occurred_at, tenant_id }) =>
        ({ id, action, actor_kind, resource, outcome, severity, occurred_at, tenant_id })),
    }
  }

  /** 运行假设包（按包声明的模板 + 参数执行；假设上下文随结果返回） */
  function runHuntPack(packId) {
    const p = packs.get(packId)
    if (!p) throw new AisocError('AISOC_NOT_FOUND', `假设包不存在: ${packId}（可用：${[...packs.keys()].join('/')}）`)
    const r = runHunt(p.template, { ...(p.params ?? {}) }, { trigger: `pack:${packId}` })
    return { ...r, pack: { id: p.id, name: p.name, hypothesis: p.hypothesis ?? null, category: p.category ?? null, mitre: p.mitre ?? null } }
  }

  const listHunts = ({ limit = 50 } = {}) =>
    db.all('hunts').sort((a, b) => (b.executed_at ?? '').localeCompare(a.executed_at ?? '')).slice(0, limit)

  const listHuntPacks = () => [...packs.values()].map(({ id, name, hypothesis, template, params, severity, category, mitre, schedule_ms, source }) =>
    ({ id, name, hypothesis, template, params, severity, category, mitre, schedule_ms: schedule_ms ?? null, source }))

  /**
   * 从目录装载假设包（幂等：同 id 后到者覆盖；坏文件跳过不阻塞启动）。
   * 包信封：单个对象 / 数组 / {packs: []}；包字段 id/name/hypothesis/template/params/severity/category/mitre/schedule_ms。
   */
  function loadHuntPacks(dir, { source = dir } = {}) {
    const entries = readdirSync(dir).filter((f) => f.endsWith('.json'))
    let loaded = 0
    for (const f of entries) {
      try {
        const parsed = JSON.parse(readFileSync(`${dir}/${f}`, 'utf8'))
        const list = Array.isArray(parsed) ? parsed : (parsed.packs ?? [parsed])
        for (const p of list) {
          if (!validHuntPack(p)) continue
          packs.set(p.id, { ...p, source })
          loaded++
        }
      } catch { /* 坏文件跳过——启动不被阻塞（与 rules_dir 导入同策略） */ }
    }
    if (loaded > 0) db.appendAudit({ action: AUDIT.HUNT_PACK_LOAD, resource: 'hunt_packs', resource_id: source, changes: { loaded, file: source } })
    return { loaded }
  }

  // 装配：内置假设包（插件目录 hunts/）→ 用户目录（config.hunt.packs_dir，同 id 覆盖内置）
  for (const dir of [fileURLToPath(new URL('../../hunts/', import.meta.url)), config.hunt.packs_dir]) {
    if (!dir) continue
    try { loadHuntPacks(dir) } catch { /* 目录不存在：跳过 */ }
  }

  // 带定时的假设包注册定时（不立即执行）
  let i = 0
  for (const p of packs.values()) {
    if (!p.schedule_ms) continue
    const packId = p.id
    scheduler.every(Math.max(60000, p.schedule_ms), () => {
      try { runHuntPack(packId) } catch { /* 留痕靠下一轮 */ }
    }, `hunt-pack:${packId}:${i++}`)
  }

  // 定时狩猎（不立即执行）
  for (const [j, s] of (config.hunt.schedules ?? []).entries()) {
    if (!HUNT_TEMPLATES[s.template]) continue
    scheduler.every(s.interval_ms ?? 3600000, () => {
      try { runHunt(s.template, s.params ?? {}, { trigger: 'scheduled' }) } catch { /* 留痕靠下一轮 */ }
    }, `hunt:${s.template}:${j}`)
  }

  return { runHunt, runHuntPack, listHuntPacks, loadHuntPacks, listHunts, HUNT_TEMPLATES }
}

/**
 * retention + legal hold（FEAT-116 扩展）：保全优先于清理。
 * 诚实边界：audit_log 是 append-only 审计链，不做截断（链完整性优先于保留期）。
 */
export function createRetentionService(ctx, config, aisoc) {
  const { db, scheduler } = aisoc

  function sweep() {
    const holds = config.retention.legal_holds ?? []
    const isHeld = (tenant, entity) => holds.includes(tenant) || (entity && holds.includes(entity))
    const now = Date.now()
    const cut = (days) => new Date(now - days * 86400000).toISOString()
    const evCutoff = cut(config.retention.events_days)
    const alCutoff = cut(config.retention.alerts_days)
    const purged = { events: 0, alerts: 0 }
    for (const ev of db.where('events', (e) => e.occurred_at < evCutoff)) {
      if (isHeld(ev.tenant_id)) continue
      db.remove('events', ev.id)
      purged.events++
    }
    for (const a of db.where('alerts', (a) => a.created_at < alCutoff)) {
      if (isHeld(a.tenant_id, a.entity)) continue
      db.remove('alerts', a.id)
      purged.alerts++
    }
    return { ...purged, audit: 'retained', audit_note: '审计链 append-only，不参与保留期清理' }
  }

  sweep() // 启动补偿
  scheduler.every(86400000, () => {
    try { sweep() } catch { /* 下一轮兜底 */ }
  }, 'retention-sweep')

  return { sweep }
}
