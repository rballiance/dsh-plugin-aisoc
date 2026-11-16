/**
 * aisoc.ueba — 实体风险 Service（FEAT-114，简化覆盖）
 * 风险画像（加权告警分）+ 邻接图（同 incident 共现）；同伴组/内鬼指标为二期。
 */

import { newId } from './db.js'

const SEV_WEIGHT = { critical: 40, high: 25, medium: 10, low: 2, informational: 1 }

/**
 * @param {object} ctx
 * @param {object} config
 * @param {{db: object}} aisoc
 */
export function createService(ctx, config, aisoc) {
  const { db } = aisoc

  /** 风险评分：加权告警 + 高频事件 + retro 命中加成，封顶 100；结果持久化 entity_risk */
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

  return { riskOf, graphOf }
}
