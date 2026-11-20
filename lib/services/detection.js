/**
 * aisoc.detect — 检测引擎 Service（FEAT-103）
 * 复刻自：AiSOC services/fusion 检测侧——单事件规则执行 + 去重 + 租户 overlay（禁用/抑制必填 reason）。
 * 消费 aisoc/event-promotable，产出 alert（落库）+ aisoc/alert-detected（事件总线）。
 */

import { createHash } from 'node:crypto'
import { AUDIT } from '../audit-actions.js'
import { newId } from './db.js'
import { PROJECT_FIELDS } from '../projection.js'
import { inferTactic } from '../attack.js'

/** 取规则 match 需要的字段值：投影五元组 + severity + raw.* 点路径 */
export function fieldValue(ev, field) {
  if (field === 'severity') return ev.severity
  if (PROJECT_FIELDS.includes(field)) return ev[field]
  if (field.startsWith('raw.')) {
    let cur = ev.raw
    for (const part of field.slice(4).split('.')) {
      if (cur === null || typeof cur !== 'object') return undefined
      cur = cur[part]
    }
    return cur
  }
  return undefined
}

/** 声明式条件匹配（封闭子集，拒绝近似） */
export function matchesCondition(value, cond) {
  if (Array.isArray(cond)) return cond.includes(value)
  if (cond && typeof cond === 'object') {
    if ('in' in cond) return cond.in.includes(value)
    if ('gt' in cond) return typeof value === 'number' && value > cond.gt
    if ('gte' in cond) return typeof value === 'number' && value >= cond.gte
    return false
  }
  if (typeof cond === 'string' && cond.startsWith('!')) return value !== cond.slice(1)
  return value === cond
}

export function matchRule(rule, ev) {
  for (const [field, cond] of Object.entries(rule.match ?? {})) {
    if (field === 'window') continue // window 是聚合声明，不参与字段匹配
    if (!matchesCondition(fieldValue(ev, field), cond)) return false
  }
  return true
}

/** 窗口规则声明校验：count>=2、within_ms>=1000；非法声明拒绝导入 */
export function validWindow(w) {
  return !!w && Number.isInteger(w.count) && w.count >= 2
    && Number.isFinite(w.within_ms) && w.within_ms >= 1000
}

/**
 * @param {object} ctx
 * @param {{detect: {enabled: boolean}}} config
 * @param {{db: object, bus: object}} aisoc
 */
export function createService(ctx, config, aisoc) {
  const { db, bus } = aisoc
  /** @type {Map<string, object>} 编译后的规则缓存（id → rule，含 match 声明） */
  let rules = new Map()

  function refreshCache() {
    rules = new Map()
    for (const row of db.all('detection_rules')) rules.set(row.id, row)
  }

  /**
   * 导入/更新规则（逐条，accept/refuse 明细回传——复刻 AiSOC import 语义）。
   * tactic/technique 可选（FEAT-026）：缺省时告警侧按行为特征动态推断（alert.tactic_source='inferred'），
   * 规则声明优先于推断——永不覆盖显式标注。
   */
  function loadRules(list) {
    if (!Array.isArray(list)) throw new Error('rules 必须为数组')
    const results = []
    for (const r of list) {
      const missing = ['id', 'name', 'severity', 'match'].filter((k) => r?.[k] === undefined)
      if (missing.length > 0) {
        results.push({ id: r?.id ?? '(unnamed)', accepted: false, reason: `缺少字段: ${missing.join(',')}` })
        continue
      }
      if (r.match.window && !validWindow(r.match.window)) {
        results.push({ id: r.id, accepted: false, reason: 'window 声明非法：count 必须 >=2 且 within_ms >= 1000' })
        continue
      }
      const prev = db.get('detection_rules', r.id)
      // upsert（幂等播种）：持久存储下插件每次启动都会重播 starter 集，
      // 已存在时 update（保留 enabled/severity_floor/reason 等 overlay 状态），不存在才 insert
      const row = {
        id: r.id,
        name: r.name,
        description: r.description ?? '',
        source: r.author ?? 'imported',
        severity: r.severity,
        tactic: r.tactic,
        technique: r.technique,
        match: r.match,
        enabled: prev?.enabled ?? 1,
        severity_floor: prev?.severity_floor ?? null,
        suppressed_until: prev?.suppressed_until ?? null,
        reason: prev?.reason ?? null,
        author: r.author ?? 'imported',
      }
      if (prev) db.update('detection_rules', r.id, row)
      else db.insert('detection_rules', row)
      results.push({ id: r.id, accepted: true })
    }
    refreshCache()
    return results
  }

  /** 删除规则（CRUD 的 D：upsert 覆盖不到的真删除；audit 留痕） */
  function deleteRule(ruleId) {
    const rule = ruleOrThrow(ruleId)
    db.remove('detection_rules', ruleId)
    db.appendAudit({ action: AUDIT.RULE_DELETE, resource: 'detection_rules', resource_id: ruleId, changes: { name: rule.name } })
    refreshCache()
    return { deleted: ruleId, name: rule.name }
  }

  function ruleOrThrow(ruleId) {
    const rule = rules.get(ruleId)
    if (!rule) throw new Error(`规则不存在: ${ruleId}`)
    return rule
  }

  /** overlay：开关（审计留痕） */
  function toggleRule(ruleId, enabled, reason) {
    ruleOrThrow(ruleId)
    db.update('detection_rules', ruleId, { enabled: enabled ? 1 : 0, reason: reason ?? null })
    db.appendAudit({ action: AUDIT.RULE_TOGGLE, resource: 'detection_rules', resource_id: ruleId, changes: { enabled, reason } })
    refreshCache()
  }

  /** overlay：抑制（必填 reason——复刻 AiSOC suppress 语义；until=null 表示无限期） */
  function suppressRule(ruleId, untilIso, reason) {
    ruleOrThrow(ruleId)
    if (!reason || typeof reason !== 'string') throw new Error('抑制必须填写 reason')
    const until = untilIso ? new Date(untilIso) : new Date('9999-12-31T23:59:59.999Z')
    if (Number.isNaN(until.getTime())) throw new Error('suppressed_until 不是合法时间')
    db.update('detection_rules', ruleId, {
      suppressed_until: until.toISOString(),
      reason,
    })
    db.appendAudit({ action: AUDIT.RULE_SUPPRESS, resource: 'detection_rules', resource_id: ruleId, changes: { until: untilIso, reason } })
    refreshCache()
  }

  function isSuppressed(rule) {
    return rule.suppressed_until && Date.parse(rule.suppressed_until) > Date.now()
  }

  function ruleStats() {
    const out = {}
    for (const rule of rules.values()) {
      out[rule.id] = { enabled: !!rule.enabled, suppressed: isSuppressed(rule) }
    }
    return out
  }

  function dedupHash(rule, ev, entity) {
    const day = ev.occurred_at.slice(0, 10)
    return createHash('sha256').update([rule.id, ev.tenant_id, entity, day].join('|')).digest('hex')
  }

  function createAlert(rule, ev) {
    const entity = ev.raw?.actor?.id ?? ev.resource ?? `actor:${ev.actor_kind}`
    const hash = dedupHash(rule, ev, entity)
    const existing = db.where('alerts', (a) => a.dedup_hash === hash && a.status === 'open')[0]
    if (existing) return { alertId: existing.id, deduped: true }
    // FEAT-026：规则声明优先；未声明时按行为特征动态推断并诚实标注来源
    const inferred = rule.tactic ? null : inferTactic(ev)
    const alert = {
      id: newId('al'),
      tenant_id: ev.tenant_id,
      rule_id: rule.id,
      title: rule.name,
      severity: rule.severity,
      status: 'open',
      dedup_hash: hash,
      entity,
      tactic: rule.tactic ?? inferred?.tactic ?? 'unknown',
      technique: rule.technique ?? inferred?.technique ?? null,
      tactic_source: rule.tactic ? 'rule' : (inferred ? 'inferred' : 'unknown'),
      incident_id: null,
      case_id: null,
      ai_score: null,
      ai_summary: null,
      verdict: null,
      confidence: null,
      created_at: new Date().toISOString(),
    }
    db.insert('alerts', alert)
    bus.emit('aisoc/alert-detected', { id: alert.id })
    return { alertId: alert.id, deduped: false }
  }

  /**
   * 窗口规则（FEAT-115）：count + within_ms 聚合——消费 raw 事件流（低严重度也计数）。
   * 状态持久化 window_state（重启后聚合不丢），键 = sha256(rule|tenant|entity)。
   */
  function windowReached(rule, ev) {
    const { count, within_ms } = rule.match.window
    if (!validWindow(rule.match.window)) return false
    const entity = ev.raw?.actor?.id ?? ev.resource ?? `actor:${ev.actor_kind}`
    const key = createHash('sha256').update([rule.id, ev.tenant_id, entity].join('|')).digest('hex')
    const t = Date.parse(ev.occurred_at)
    let bucket = (db.get('window_state', key)?.bucket ?? []).filter((ts) => t - ts <= within_ms)
    bucket.push(t)
    const row = { rule_id: rule.id, entity_key: `${ev.tenant_id}:${entity}`, window_start: new Date(bucket[0]).toISOString(), bucket }
    // insert 非 upsert：已存在必须走 update，否则重复键异常会污染摄取链路
    if (db.get('window_state', key)) db.update('window_state', key, row)
    else db.insert('window_state', { id: key, ...row })
    return bucket.length >= count
  }

  function evaluate(ev, { windowOnly = false } = {}) {
    const hit = []
    for (const rule of rules.values()) {
      if (!rule.enabled || isSuppressed(rule)) continue
      const isWindow = !!rule.match?.window
      if (windowOnly !== isWindow) continue
      if (!matchRule(rule, ev)) continue
      if (isWindow && !windowReached(rule, ev)) continue
      hit.push(createAlert(rule, ev))
    }
    return hit
  }

  /** 事件驱动入口：promotable 事件 → 逐规则评估（窗口规则除外） */
  const onPromotable = (payload) => {
    const ev = db.get('events', payload.id)
    if (!ev) return
    return evaluate(ev, { windowOnly: false })
  }

  /** raw 事件流：仅窗口规则消费（低严重度序列也聚合） */
  const onRaw = (payload) => {
    const ev = db.get('events', payload.id)
    if (!ev) return
    return evaluate(ev, { windowOnly: true })
  }

  bus.on('aisoc/event-promotable', onPromotable)
  bus.on('aisoc/event-raw', onRaw)

  return { loadRules, deleteRule, toggleRule, suppressRule, ruleStats, listRules: () => [...rules.values()], onPromotable, onRaw }
}
