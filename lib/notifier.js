/**
 * adapter.notifier — 通知送达四级收口（架构文档 §2.4）
 * host → webhook → SMTP → inbox（审计落库兜底）。幂等键去重，结果可回查。
 */

import { createClient } from './client.js'
import { AUDIT } from './audit-actions.js'
import { AisocError } from './errors.js'

const seen = new Map() // idempotency_key → 结果（进程内去重）

/**
 * @param {object} ctx
 * @param {{notifier: {kind: string, url: string}}} config
 * @param {{db: object}} aisoc
 */
export function createNotifier(ctx, config, aisoc) {
  const kind = config.notifier?.kind ?? 'inbox'

  return async function notify({ idempotency_key, subject, body }) {
    if (!idempotency_key) throw new AisocError('AISOC_BAD_REQUEST', 'notify 需要 idempotency_key')
    if (seen.has(idempotency_key)) return { ...seen.get(idempotency_key), deduped: true }
    const key = `notif_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 8)}`

    let outcome
    try {
      // 'notifier' 可能是宿主 service：cordis 下未 inject 的 service 属性访问会抛错，
      // 探测必须包 try/catch（缺失则静默走下一级通道）。
      let hostNotifier = null
      try { hostNotifier = ctx?.notifier ?? null } catch { hostNotifier = null }
      if (kind === 'host' && typeof hostNotifier?.send === 'function') {
        await hostNotifier.send({ subject, body })
        outcome = { channel: 'host', delivered: true }
      } else if (kind === 'webhook' && config.notifier.url) {
        const client = createClient({ endpoint: config.notifier.url, timeout: config.timeout ?? 10000 })
        await client.post('', { subject, body, idempotency_key })
        outcome = { channel: 'webhook', delivered: true }
      } else if (kind === 'smtp') {
        // 真实 SMTP 传输（lib/smtp.js 最小客户端，零依赖）；失败显式降级 inbox 并留痕
        const smtp = config.notifier.smtp ?? {}
        if (!smtp.host || !smtp.from || !smtp.to) {
          outcome = { channel: 'inbox', delivered: false, note: 'SMTP 配置不完整（需 host/from/to），降级落库' }
        } else {
          const { sendMail } = await import('./smtp.js')
          const reply = await sendMail({
            host: smtp.host,
            port: smtp.port || undefined,
            secure: !!smtp.secure,
            starttls: !!smtp.starttls,
            username: smtp.username || undefined,
            password: smtp.password || undefined,
            from: smtp.from,
            to: smtp.to,
            subject,
            body,
          }, config.timeout ?? 10000)
          outcome = { channel: 'smtp', delivered: true, reply }
        }
      } else {
        outcome = { channel: 'inbox', delivered: false }
      }
    } catch (err) {
      outcome = { channel: kind, delivered: false, error: err.message }
    }

    // inbox 兜底：审计台账留痕（console 待办列表从审计读）
    aisoc.db.appendAudit({ action: AUDIT.NOTIFY_INBOX, resource: 'notifications', resource_id: key, changes: { subject, delivered: outcome.delivered } })
    const result = { ...outcome, id: key }
    seen.set(idempotency_key, result)
    return result
  }
}
