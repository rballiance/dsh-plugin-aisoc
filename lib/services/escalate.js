/**
 * aisoc.escalate — 告警认领时钟（FEAT-118）
 * 复刻自：AiSOC services/escalations——open 告警超时未认领沿阶梯升级并通知。
 * 周期扫描 + 启动补偿（崩溃/重载同构）；ack 即认领，后续升级停止。
 */

import { newId } from './db.js'
import { AUDIT } from '../audit-actions.js'
import { AisocError } from '../errors.js'

/**
 * @param {object} ctx
 * @param {{escalate: {enabled: boolean, ladder_ms: number[]}}} config
 * @param {{db: object, bus: object, notify: Function, scheduler: object}} aisoc
 */
export function createService(ctx, config, aisoc) {
  const { db, bus } = aisoc
  const ladder = config.escalate.ladder_ms.length > 0 ? [...config.escalate.ladder_ms].sort((a, b) => a - b) : [config.escalate.ack_timeout_ms]

  function notifyEscalation(alert, level) {
    db.appendAudit({ action: AUDIT.ALERT_ESCALATED, resource: 'alerts', resource_id: alert.id, changes: { level: level + 1 } })
    bus.emit('aisoc/alert-escalated', { alert_id: alert.id, level: level + 1 })
    Promise.resolve(aisoc.notify({
      idempotency_key: `esc:${alert.id}:${level}`,
      subject: `[L${level + 1}] 告警无人认领: ${alert.title}`,
      body: `实体 ${alert.entity}（severity=${alert.severity}）已第 ${level + 1} 次升级，请认领处理`,
    })).catch(() => { /* 通知失败不阻塞升级记录（已审计留痕） */ })
  }

  /** 扫描一轮：创建首个升级或沿阶梯推进；返回本轮升级数 */
  function sweep() {
    const now = Date.now()
    let escalated = 0
    for (const alert of db.where('alerts', (a) => a.status === 'open')) {
      const created = Date.parse(alert.created_at)
      if (!Number.isFinite(created)) continue
      const age = now - created
      const esc = db.where('escalation_state', (e) => e.alert_id === alert.id)[0]
      if (!esc) {
        if (age >= ladder[0]) {
          db.insert('escalation_state', {
            id: newId('esc'),
            alert_id: alert.id,
            acknowledged_by: null,
            ack_at: null,
            ladder_index: 0,
            next_escalate_at: ladder[1] ? new Date(created + ladder[1]).toISOString() : null,
          })
          notifyEscalation(alert, 0)
          escalated++
        }
        continue
      }
      if (esc.acknowledged_by) continue
      const nextIdx = esc.ladder_index + 1
      if (nextIdx < ladder.length && age >= ladder[nextIdx]) {
        db.update('escalation_state', esc.id, {
          ladder_index: nextIdx,
          next_escalate_at: ladder[nextIdx + 1] ? new Date(created + ladder[nextIdx + 1]).toISOString() : null,
        })
        notifyEscalation(alert, nextIdx)
        escalated++
      }
    }
    return { escalated }
  }

  /** 认领（ack-clock 归零）：无升级记录也允许先认领 */
  function ack(alertId, by) {
    const alert = db.get('alerts', alertId)
    if (!alert) throw new AisocError('AISOC_NOT_FOUND', `告警不存在: ${alertId}`)
    if (!by) throw new AisocError('AISOC_BAD_REQUEST', 'ack 必须带认领人')
    const esc = db.where('escalation_state', (e) => e.alert_id === alertId)[0]
    const now = new Date().toISOString()
    if (esc) {
      db.update('escalation_state', esc.id, { acknowledged_by: by, ack_at: now })
    } else {
      db.insert('escalation_state', { id: newId('esc'), alert_id: alertId, acknowledged_by: by, ack_at: now, ladder_index: 0, next_escalate_at: null })
    }
    db.appendAudit({ action: AUDIT.ALERT_ACKNOWLEDGED, resource: 'alerts', resource_id: alertId, changes: { by } })
    return { alert_id: alertId, acknowledged_by: by, ack_at: now }
  }

  /** 关闭告警（CRUD 的 U：状态终结；不物理删除——告警是审计/关联的引用锚点） */
  function close(alertId, by, reason) {
    const alert = db.get('alerts', alertId)
    if (!alert) throw new AisocError('AISOC_NOT_FOUND', `告警不存在: ${alertId}`)
    const row = db.update('alerts', alertId, { status: 'closed', closed_at: new Date().toISOString(), closed_by: by ?? 'system' })
    db.appendAudit({ action: AUDIT.ALERT_CLOSED, resource: 'alerts', resource_id: alertId, changes: { by, reason } })
    return row
  }

  const listEscalations = ({ status = 'active' } = {}) =>
    db.all('escalation_state').filter((e) => (status === 'active' ? !e.acknowledged_by : !!e.acknowledged_by))

  // 启动补偿 + 周期时钟
  sweep()
  aisoc.scheduler.every(60000, () => {
    try { sweep() } catch { /* 下一轮兜底 */ }
  }, 'escalate-ack-clock')

  return { sweep, ack, close, listEscalations }
}
