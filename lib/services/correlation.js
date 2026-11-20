/**
 * aisoc.corr — 关联引擎 Service（FEAT-104）
 * 复刻自：AiSOC fusion Correlator——关联键 {tenant}:{entity}:{tactic}，
 * 命中同一键的告警簇为 incident，产出 aisoc/alert-fused（下游 triage/playbook 消费）。
 */

import { newId } from './db.js'
import { AUDIT } from '../audit-actions.js'
import { AisocError } from '../errors.js'

export function correlationKey(alert) {
  return `${alert.tenant_id}:${alert.entity}:${alert.tactic}`
}

/**
 * @param {object} ctx
 * @param {object} config
 * @param {{db: object, bus: object}} aisoc
 */
export function createService(ctx, config, aisoc) {
  const { db, bus } = aisoc

  function link(alertId, incidentId) {
    db.update('alerts', alertId, { incident_id: incidentId })
  }

  /** 单条告警入簇 */
  function fuse(alertOrPayload) {
    const alert = typeof alertOrPayload?.id === 'string' && alertOrPayload?.rule_id === undefined
      ? db.get('alerts', alertOrPayload.id)
      : alertOrPayload
    if (!alert) return undefined

    const key = correlationKey(alert)
    const open = db.where('incidents', (i) => i.correlation_key === key && i.status === 'open')[0]
    let incident
    if (open) {
      const alertIds = [...new Set([...(open.alert_ids ?? []), alert.id])]
      incident = db.update('incidents', open.id, { alert_ids: alertIds })
    } else {
      incident = db.insert('incidents', {
        id: newId('inc'),
        correlation_key: key,
        alert_ids: [alert.id],
        status: 'open',
        opened_at: new Date().toISOString(),
        closed_at: null,
      })
    }
    link(alert.id, incident.id)
    bus.emit('aisoc/alert-fused', { alert_id: alert.id, incident_id: incident.id, correlation_key: key })
    return incident
  }

  /** 立案：关联告警/事件簇 → cases。同告警已有未结案件时去重返回既有；SLA 按 config.cases.sla_hours；
   * 产出 aisoc/case-created（下游可订阅）+ 审计留痕。分诊自动升级与人工/Agent/HTTP 立案共用此入口。 */
  function createCase({ title, priority = 'medium', alert_ids = [], incident_id = null, source = 'manual' } = {}) {
    if (!title) throw new AisocError('AISOC_BAD_REQUEST', '案件需要 title')
    const ids = [...new Set(alert_ids)]
    const dup = db.where('cases', (c) =>
      !['closed', 'resolved'].includes(c.status ?? 'open') && (c.alert_ids ?? []).some((a) => ids.includes(a)))[0]
    if (dup) return { case: dup, deduped: true }
    const now = new Date().toISOString()
    const slaHours = Number(config.cases?.sla_hours) || 24
    const row = db.insert('cases', {
      id: newId('CASE'),
      title,
      status: 'open',
      priority,
      severity: priority,
      alert_ids: ids,
      incident_id,
      source,
      created_at: now,
      sla_due_at: new Date(Date.parse(now) + slaHours * 3600000).toISOString(),
    })
    db.appendAudit({ action: AUDIT.CASE_CREATED, resource: 'cases', resource_id: row.id, changes: { title, alert_ids: ids, source } })
    bus.emit('aisoc/case-created', { case_id: row.id, alert_ids: ids, source })
    return { case: row, deduped: false }
  }

  bus.on('aisoc/alert-detected', (payload) => fuse(payload))

  return { fuse, createCase, correlationKey }
}
