/**
 * aisoc.ueba — 实体风险 + 实体图 Service（FEAT-114；图生产者修复）
 * 风险画像（加权告警分）+ 邻接图（同 incident 共现）；同伴组/内鬼指标为二期。
 *
 * 图数据生产（修复：entity_nodes/edges 此前无写入方——图 Tab 与 Neo4j graphSync 永远空）：
 * - 增量：订阅 aisoc/alert-detected（节点+风险）与 aisoc/alert-fused（同 incident 实体两两连边）
 * - 存量：装配时 rebuildFromHistory 幂等补建（升级后已有数据的环境无需重放事件）
 * Neo4j 是查询加速层（infra.graphSync 消费 entity_* 表）；不可达时页面图查询自动回退进程内。
 */

import { newId } from './db.js'

const SEV_WEIGHT = { critical: 40, high: 25, medium: 10, low: 2, informational: 1 }

/**
 * @param {object} ctx
 * @param {object} config
 * @param {{db: object, bus: object}} aisoc
 */
export function createService(ctx, config, aisoc) {
  const { db, bus } = aisoc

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

  // 增量：订阅告警/融合事件（失败不阻塞告警主链）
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
  }

  // 存量补建（升级后已有告警的环境；幂等可重复）
  try { rebuildFromHistory() } catch { /* 装配不被历史数据问题阻塞 */ }

  return { riskOf, graphOf, rebuildFromHistory }
}
