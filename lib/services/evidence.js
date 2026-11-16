/**
 * aisoc.evidence — 证据包 Service（FEAT-112）
 * 复刻自：AiSOC evidence bundle——确定性 JSON（stableStringify 键排序）、
 * 内容 sha256、可选 HMAC 签名（config.evidence.signing_key，缺省仅完整性）。
 * 内容 = 告警 + 关联簇 + 实体事件 + 判读备注 + 动作台账 + 调查台账。
 */

import { createHash, createHmac } from 'node:crypto'
import { stableStringify } from './db.js'

/**
 * @param {object} ctx
 * @param {{evidence: {signing_key: string}}} config
 * @param {{db: object}} aisoc
 */
export function createService(ctx, config, aisoc) {
  const { db } = aisoc

  function collect(alertId) {
    const alert = db.get('alerts', alertId)
    if (!alert) throw new Error(`告警不存在: ${alertId}`)
    const incident = alert.incident_id ? db.get('incidents', alert.incident_id) : null
    const relatedAlerts = incident ? (incident.alert_ids ?? []).map((id) => db.get('alerts', id)).filter(Boolean) : [alert]
    const events = db.where('events', (e) => e.raw?.actor?.id === alert.entity || e.resource === alert.entity)
      .map(({ id, tenant_id, connector_type, severity, title, occurred_at, actor_kind, action, resource, location, outcome, is_synthetic }) =>
        ({ id, tenant_id, connector_type, severity, title, occurred_at, actor_kind, action, resource, location, outcome, is_synthetic }))
    const notes = db.where('case_notes', (n) => n.case_id === alertId)
    const actions = db.where('action_log', (a) => (a.idempotency_key ?? '').includes(alertId) || true) // v1: 全量动作台账（规模小）
    const runs = db.where('investigation_runs', (r) => r.alert_id === alertId)
    return { alert, incident, related_alerts: relatedAlerts, events, notes, actions, investigation_runs: runs }
  }

  /** 导出：同输入 → 同字节（deterministic），hash/signature 逐字节可复验 */
  function exportEvidence({ alert_id }) {
    const content = collect(alert_id)
    const payload = { kind: 'aisoc-evidence-bundle', version: 1, content }
    const canonical = stableStringify(payload)
    const hash = createHash('sha256').update(canonical).digest('hex')
    const key = config.evidence?.signing_key
    const signature = key
      ? { algorithm: 'hmac-sha256', value: createHmac('sha256', key).update(canonical).digest('hex') }
      : { algorithm: 'sha256', value: hash, note: '未配置 signing_key，仅完整性校验' }
    return { payload, hash, signature }
  }

  /** 复验：内容哈希/签名是否成立 */
  function verifyEvidence(bundle) {
    const canonical = stableStringify(bundle.payload)
    const hash = createHash('sha256').update(canonical).digest('hex')
    if (bundle.signature.algorithm === 'hmac-sha256') {
      const key = config.evidence?.signing_key
      if (!key) return { ok: false, reason: '缺少 signing_key，无法验证 HMAC 签名' }
      const expect = createHmac('sha256', key).update(canonical).digest('hex')
      return { ok: expect === bundle.signature.value, reason: expect === bundle.signature.value ? '签名成立' : '签名不匹配（内容被篡改或密钥不同）' }
    }
    return { ok: hash === bundle.hash, reason: hash === bundle.hash ? '完整性成立' : '内容哈希不匹配（被篡改）' }
  }

  return { exportEvidence, verifyEvidence }
}
