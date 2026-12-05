/**
 * aisoc.ueba — 实体风险 + 实体图 + 行为基线 Service（FEAT-114；图生产者修复；v8 行为基线）
 * 风险画像（加权告警分）+ 邻接图（同 incident 共现）+ Welford 行为基线/z-score 异常（v8，对齐原版 UEBA 语义）。
 *
 * 行为基线（gap 分析 P0）：两个按实体特征——hourly_event_count（小时桶翻转时喂入完成值）、
 * auth_failure_rate（auth.* 事件滚动窗口失败率）。Welford 在线统计增量更新（不重读历史）；
 * 样本 n < MIN_SAMPLES 不评分（「缺基线 ≠ 0 分」的诚实语义，对齐原版 _unscoreable_features）。
 * z-score 超阈值 → ueba_anomalies（按 实体|特征|日 去重）→ anomaly_alerts 开启时经伪规则回流为告警
 * （opt-in，语义同 intel retro 双开关；复刻 retroSweep 直插模式）。
 *
 * 图数据生产（修复：entity_nodes/edges 此前无写入方——图 Tab 与 Neo4j graphSync 永远空）：
 * - 增量：订阅 aisoc/alert-detected（节点+风险）与 aisoc/alert-fused（同 incident 实体两两连边）
 * - 存量：装配时 rebuildFromHistory 幂等补建（升级后已有数据的环境无需重放事件）
 * Neo4j 是查询加速层（infra.graphSync 消费 entity_* 表）；不可达时页面图查询自动回退进程内。
 */

import { createHash } from 'node:crypto'
import { AUDIT } from '../audit-actions.js'
import { newId } from './db.js'

const SEV_WEIGHT = { critical: 40, high: 25, medium: 10, low: 2, informational: 1 }

// —— 行为基线常量（v8）——
/** 最小样本数：不足不下结论（诚实语义；对齐原版 UEBA「缺基线 ≠ 0 分」） */
export const MIN_SAMPLES = 8
/** z-score 封顶（方差为 0 的突变直接顶格，不产生 Infinity） */
export const Z_CAP = 10
/** auth_failure_rate 滚动窗口长度 */
export const AUTH_WINDOW = 20
/** 小时桶清扫间隔（喂入滞留的未完成小时桶） */
const BASELINE_SWEEP_MS = 300000

/** 异常回流伪规则（tactic 诚实标注：行为异常 ≠ 已知技术，EVENT-BURST 不虚构 technique） */
export const ANOMALY_RULES = {
  hourly_event_count: { id: 'R-UEBA-EVENT-BURST', name: 'UEBA: 实体事件频率突增', severity: 'high', tactic: 'unknown', technique: null },
  auth_failure_rate: { id: 'R-UEBA-AUTH-FAILURE-SPIKE', name: 'UEBA: 认证失败率异常', severity: 'high', tactic: 'credential-access', technique: 'T1110' },
}

/**
 * Welford 在线统计单步更新（纯函数；增量均值/方差，不重读历史窗口——对齐原版 baseline.py）。
 * @param {{n?: number, mean?: number, m2?: number}} state 现有状态（空对象/缺字段视为初始）
 * @param {number} x 新观测值
 */
export function welfordUpdate(state, x) {
  if (!Number.isFinite(x)) throw new Error('观测值必须是有限数')
  const n = (state?.n ?? 0) + 1
  const delta = x - (state?.mean ?? 0)
  const mean = (state?.mean ?? 0) + delta / n
  const m2 = (state?.m2 ?? 0) + delta * (x - mean)
  return { n, mean, m2 }
}

/**
 * z-score（n < MIN_SAMPLES 返回 null——不评分而非 0 分）。
 * 方差为 0 时：观测与均值一致 → 0；出现偏差 → 顶格（恒定基线下的任何变化都是显著突变）。
 */
export function welfordZ(state, x) {
  const n = state?.n ?? 0
  if (n < MIN_SAMPLES) return null
  const variance = n > 1 ? (state.m2 ?? 0) / (n - 1) : 0
  const std = Math.sqrt(variance)
  if (std === 0) return x === state.mean ? 0 : Z_CAP
  return Math.max(-Z_CAP, Math.min(Z_CAP, (x - state.mean) / std))
}

/** 分级（对齐原版 scoring：critical≥6 / high≥4 / 其余 medium——低于 threshold 的观测不会记录） */
export function classifyZ(absZ) {
  if (absZ >= 6) return 'critical'
  if (absZ >= 4) return 'high'
  return 'medium'
}

/**
 * @param {object} ctx
 * @param {{ueba?: {baseline_enabled?: boolean, anomaly_alerts?: boolean, zscore_threshold?: number}}} config
 * @param {{db: object, bus: object, scheduler?: object}} aisoc
 */
export function createService(ctx, config, aisoc) {
  const { db, bus } = aisoc
  const ueConfig = config.ueba ?? {}
  const baselineEnabled = ueConfig.baseline_enabled !== false
  const anomalyAlerts = ueConfig.anomaly_alerts === true
  const zThreshold = Number.isFinite(ueConfig.zscore_threshold) ? ueConfig.zscore_threshold : 3.5

  /** 风险评分：加权告警 + 高频事件 + retro/UEBA 命中加成，封顶 100；结果持久化 entity_risk */
  function riskOf(entity) {
    const alerts = db.where('alerts', (a) => a.entity === entity)
    const events = db.where('events', (e) => e.raw?.actor?.id === entity)
    let score = 0
    const factors = []
    for (const a of alerts) score += SEV_WEIGHT[a.severity] ?? 1
    if (alerts.length > 0) factors.push(`关联告警 ${alerts.length} 条`)
    if (events.length > 50) {
      score += 10
      factors.push(`高频事件（${events.length} 条）`)
    }
    if (alerts.some((a) => (a.rule_id ?? '').startsWith('R-RETRO'))) {
      score += 15
      factors.push('命中已知 IOC（retro）')
    }
    if (alerts.some((a) => (a.rule_id ?? '').startsWith('R-UEBA'))) {
      score += 10
      factors.push('行为异常（UEBA）')
    }
    score = Math.min(100, score)
    const existing = db.where('entity_risk', (r) => r.entity_key === entity)[0]
    const row = { entity_key: entity, risk_score: score, factors, updated_at: new Date().toISOString() }
    if (existing) db.update('entity_risk', existing.id, row)
    else db.insert('entity_risk', { id: newId('er'), ...row })
    return { entity, score, factors, alert_count: alerts.length, event_count: events.length }
  }

  /** 邻接图：根实体 + 同 incident 共现实体（关系：same-incident） */
  function graphOf(entity) {
    const nodes = new Set([entity])
    const edges = []
    for (const a of db.where('alerts', (x) => x.entity === entity)) {
      if (!a.incident_id) continue
      const inc = db.get('incidents', a.incident_id)
      if (!inc) continue
      for (const aid of inc.alert_ids ?? []) {
        const other = db.get('alerts', aid)
        if (other && other.entity !== entity && !nodes.has(other.entity)) {
          nodes.add(other.entity)
          edges.push({ src: entity, dst: other.entity, relation: 'same-incident', via: inc.correlation_key })
        }
      }
    }
    return { root: entity, nodes: [...nodes].map((n) => ({ id: n })), edges }
  }

  // —— 实体图生产者 ——

  /** 节点 kind 推断：actor id 实体 → 事件 actor_kind（user/service）；resource 实体 → asset；无事件 → entity */
  function kindOf(entity) {
    const ev = db.where('events', (e) => e.raw?.actor?.id === entity || e.resource === entity)[0]
    if (!ev) return 'entity'
    if (ev.raw?.actor?.id === entity) return ev.actor_kind === 'service' ? 'service' : 'user'
    return 'asset'
  }

  function upsertNode(entityId, tenantId) {
    if (db.get('entity_nodes', entityId)) return
    db.insert('entity_nodes', { id: entityId, kind: kindOf(entityId), props: {}, tenant_id: tenantId ?? null })
  }

  /** 边按 (src,dst,relation) 幂等；无向语义（same-incident 对称） */
  function upsertEdge(src, dst, relation, props) {
    const fwd = db.where('entity_edges', (e) => e.src === src && e.dst === dst && e.relation === relation)[0]
    const rev = db.where('entity_edges', (e) => e.src === dst && e.dst === src && e.relation === relation)[0]
    if (fwd || rev) return
    db.insert('entity_edges', { id: newId('ee'), src, dst, relation, props: props ?? {} })
  }

  /** 从存量告警/incident 幂等补建（装配时一次；节点按 id、边按无向三元组 Set 去重——空库零开销） */
  function rebuildFromHistory() {
    const seenNodes = new Set(db.all('entity_nodes').map((n) => n.id))
    const seenEdges = new Set(db.all('entity_edges').map((e) => `${e.src}|${e.dst}|${e.relation}`))
    const touched = new Set()
    for (const a of db.all('alerts')) {
      touched.add(a.entity)
      if (!seenNodes.has(a.entity)) {
        db.insert('entity_nodes', { id: a.entity, kind: kindOf(a.entity), props: {}, tenant_id: a.tenant_id ?? null })
        seenNodes.add(a.entity)
      }
    }
    for (const inc of db.all('incidents')) {
      const alerts = (inc.alert_ids ?? []).map((aid) => db.get('alerts', aid)).filter(Boolean)
      for (let i = 0; i < alerts.length; i++) {
        for (let j = i + 1; j < alerts.length; j++) {
          const a = alerts[i].entity
          const b = alerts[j].entity
          if (a === b) continue
          if (seenEdges.has(`${a}|${b}|same-incident`) || seenEdges.has(`${b}|${a}|same-incident`)) continue
          db.insert('entity_edges', { id: newId('ee'), src: a, dst: b, relation: 'same-incident', props: { correlation_key: inc.correlation_key } })
          seenEdges.add(`${a}|${b}|same-incident`)
          seenEdges.add(`${b}|${a}|same-incident`)
        }
      }
    }
    for (const e of touched) riskOf(e)
    return { nodes: db.count('entity_nodes'), edges: db.count('entity_edges') }
  }

  // —— 行为基线（v8；Welford 在线统计 + z-score 异常）——

  const hourBuckets = new Map() // entityKey → { hour: 'YYYY-MM-DDTHH', count }
  const authWindows = new Map() // entityKey → [0|1]（最近 AUTH_WINDOW 次 auth.* 结果）

  const baselineKey = (entityKey, feature) =>
    createHash('sha256').update([entityKey, feature].join('|')).digest('hex')
  const anomalyKey = (entityKey, feature, day) =>
    createHash('sha256').update([entityKey, feature, day].join('|')).digest('hex')

  /** 异常 → 告警回流（opt-in；复刻 intel.retroSweep 直插模式：dedup = 规则|租户|实体|日） */
  function anomalyToAlert(rule, tenantId, entity, day, anomaly) {
    const hash = createHash('sha256').update([rule.id, tenantId, entity, day].join('|')).digest('hex')
    const existing = db.where('alerts', (a) => a.dedup_hash === hash && a.status === 'open')[0]
    if (existing) return existing.id
    const alert = {
      id: newId('al'),
      tenant_id: tenantId,
      rule_id: rule.id,
      title: `${rule.name}: ${entity}`,
      severity: anomaly.severity === 'critical' ? 'critical' : rule.severity,
      status: 'open',
      dedup_hash: hash,
      entity,
      tactic: rule.tactic,
      technique: rule.technique,
      tactic_source: rule.tactic === 'unknown' ? 'unknown' : 'rule',
      incident_id: null,
      case_id: null,
      ai_score: null,
      ai_summary: null,
      verdict: null,
      confidence: null,
      created_at: new Date().toISOString(),
    }
    db.insert('alerts', alert)
    bus.emit('aisoc/alert-detected', { id: alert.id, ueba: true })
    return alert.id
  }

  /**
   * 喂入观测 → 先对**既有基线**评分（异常 = 偏离已建立的常态，而非稀释后的自身）→ 再更新基线。
   * n（更新前）< MIN_SAMPLES 不评分（「缺基线 ≠ 0 分」）；|z|≥threshold 才落异常。
   * 异常按 实体|特征|日 去重（同日多次突变更新既有行，已确认的不复活）。
   */
  function feedObservation(entityKey, feature, x, { tenantId, entity, day }) {
    const key = baselineKey(entityKey, feature)
    const prev = db.get('ueba_baselines', key)
    const z = welfordZ(prev ?? {}, x) // 评分用更新前的基线（pre-update：当前观测尚未稀释常态）
    const state = welfordUpdate(prev ?? {}, x) // 无论是否异常，基线都吸收本观测
    const row = { entity_key: entityKey, feature, n: state.n, mean: state.mean, m2: state.m2, updated_at: new Date().toISOString() }
    if (prev) db.update('ueba_baselines', key, row)
    else db.insert('ueba_baselines', { id: key, ...row })

    if (z === null || Math.abs(z) < zThreshold) return null
    const severity = classifyZ(Math.abs(z))

    const aKey = anomalyKey(entityKey, feature, day)
    const existing = db.get('ueba_anomalies', aKey)
    if (existing?.status === 'acknowledged') return null
    if (existing) {
      db.update('ueba_anomalies', aKey, { value: x, zscore: z, severity, mean: state.mean })
      return { id: aKey, z, severity, updated: true, alert_id: existing.alert_id }
    }
    const anomaly = {
      id: aKey,
      entity_key: entityKey,
      feature,
      value: x,
      mean: state.mean,
      zscore: z,
      severity,
      status: 'open',
      alert_id: null,
      created_at: new Date().toISOString(),
      acknowledged_at: null,
    }
    if (anomalyAlerts) {
      const rule = ANOMALY_RULES[feature]
      if (rule) anomaly.alert_id = anomalyToAlert(rule, tenantId, entity, day, anomaly)
    }
    db.insert('ueba_anomalies', anomaly)
    return { id: aKey, z, severity, updated: false, alert_id: anomaly.alert_id }
  }

  /** 喂入一个事件（订阅体；异常由订阅侧 try/catch 兜底，不阻塞摄取链路） */
  function observeEvent(ev) {
    if (!baselineEnabled) return
    const entity = ev.raw?.actor?.id ?? ev.resource ?? `actor:${ev.actor_kind}`
    const entityKey = `${ev.tenant_id}:${entity}`
    const occurred = Date.parse(ev.occurred_at)
    const hour = Number.isFinite(occurred) ? new Date(occurred).toISOString().slice(0, 13) : new Date().toISOString().slice(0, 13)

    // 特征 1：小时事件计数（桶翻转时喂入完成值并评分）
    const bucket = hourBuckets.get(entityKey)
    if (!bucket || bucket.hour !== hour) {
      if (bucket) {
        feedObservation(entityKey, 'hourly_event_count', bucket.count, {
          tenantId: ev.tenant_id, entity, day: bucket.hour.slice(0, 10),
        })
      }
      hourBuckets.set(entityKey, { hour, count: 1 })
    } else {
      bucket.count++
    }

    // 特征 2：auth.* 滚动失败率（每次 auth 事件喂入当前窗口率）
    if (String(ev.action ?? '').startsWith('auth.')) {
      const win = authWindows.get(entityKey) ?? []
      win.push(ev.outcome === 'failure' ? 1 : 0)
      if (win.length > AUTH_WINDOW) win.shift()
      authWindows.set(entityKey, win)
      const rate = win.reduce((a, b) => a + b, 0) / win.length
      feedObservation(entityKey, 'auth_failure_rate', rate, {
        tenantId: ev.tenant_id, entity, day: ev.occurred_at.slice(0, 10),
      })
    }
  }

  /** 小时桶清扫：事件停止到达后，滞留的未完成小时桶也要喂入（定时补偿） */
  function sweep() {
    if (!baselineEnabled) return { flushed: 0 }
    const currentHour = new Date().toISOString().slice(0, 13)
    let flushed = 0
    for (const [entityKey, bucket] of hourBuckets) {
      if (bucket.hour === currentHour) continue
      const [tenantId, ...rest] = entityKey.split(':')
      const entity = rest.join(':') || entityKey
      feedObservation(entityKey, 'hourly_event_count', bucket.count, {
        tenantId, entity, day: bucket.hour.slice(0, 10),
      })
      hourBuckets.delete(entityKey)
      flushed++
    }
    return { flushed }
  }

  /** 查询实体基线（std = sqrt(m2/(n-1))；n<2 视为 0） */
  function baselineOf(entity, { tenantId = 'default' } = {}) {
    const entityKey = `${tenantId}:${entity}`
    return db.where('ueba_baselines', (b) => b.entity_key === entityKey).map((b) => ({
      feature: b.feature,
      n: b.n,
      mean: b.mean,
      std: b.n > 1 ? Math.sqrt(Math.max(0, b.m2) / (b.n - 1)) : 0,
      updated_at: b.updated_at,
    }))
  }

  /** 异常列表（status 过滤；created_at 倒序；上限 200） */
  function anomaliesList({ status = 'open', limit = 50 } = {}) {
    return db.all('ueba_anomalies')
      .filter((a) => (status ? a.status === status : true))
      .sort((a, b) => String(b.created_at).localeCompare(String(a.created_at)))
      .slice(0, Math.max(1, Math.min(200, Number(limit) || 50)))
  }

  /** 异常确认（审计留痕） */
  function ackAnomaly(id, { by } = {}) {
    const row = db.get('ueba_anomalies', id)
    if (!row) throw new Error(`异常不存在: ${id}`)
    db.update('ueba_anomalies', id, { status: 'acknowledged', acknowledged_at: new Date().toISOString() })
    db.appendAudit({
      action: AUDIT.UEBA_ANOMALY_ACK,
      resource: 'ueba_anomalies',
      resource_id: id,
      changes: { entity_key: row.entity_key, feature: row.feature, zscore: row.zscore, by: by ?? null },
    })
    return { id, status: 'acknowledged' }
  }

  // 增量：订阅告警/融合/事件流（失败不阻塞主链）
  if (typeof bus?.on === 'function') {
    bus.on('aisoc/alert-detected', ({ id }) => {
      try {
        const a = db.get('alerts', id)
        if (!a?.entity) return
        upsertNode(a.entity, a.tenant_id)
        riskOf(a.entity)
      } catch { /* 图构建失败不阻塞告警链路 */ }
    })
    bus.on('aisoc/alert-fused', ({ incident_id }) => {
      try {
        const inc = db.get('incidents', incident_id)
        if (!inc) return
        const alerts = (inc.alert_ids ?? []).map((aid) => db.get('alerts', aid)).filter(Boolean)
        for (const a of alerts) upsertNode(a.entity, a.tenant_id)
        for (let i = 0; i < alerts.length; i++) {
          for (let j = i + 1; j < alerts.length; j++) {
            if (alerts[i].entity !== alerts[j].entity) {
              upsertEdge(alerts[i].entity, alerts[j].entity, 'same-incident', { correlation_key: inc.correlation_key })
            }
          }
        }
        for (const e of new Set(alerts.map((a) => a.entity))) riskOf(e)
      } catch { /* 不阻塞融合链路 */ }
    })
    if (baselineEnabled) {
      // payload 只带投影与 id（outbox 语义）——回读完整事件取 occurred_at/action/outcome/raw
      bus.on('aisoc/event-raw', ({ id }) => {
        try {
          const ev = db.get('events', id)
          if (!ev) return
          observeEvent(ev)
        } catch { /* 基线失败不阻塞摄取链路 */ }
      })
    }
  }

  if (baselineEnabled && aisoc.scheduler) {
    aisoc.scheduler.every(BASELINE_SWEEP_MS, () => { try { sweep() } catch { /* 清扫失败不阻塞 */ } }, 'ueba-baseline-sweep')
  }

  // 存量补建（升级后已有告警的环境；幂等可重复）
  try { rebuildFromHistory() } catch { /* 装配不被历史数据问题阻塞 */ }

  return {
    riskOf,
    graphOf,
    rebuildFromHistory,
    observeEvent,
    sweep,
    baselineOf,
    anomaliesList,
    ackAnomaly,
    baselineConfig: { baselineEnabled, anomalyAlerts, zThreshold },
  }
}
