/**
 * webhooks — 对外签名事件订阅推送（FEAT-022 收口，与 notifier 的"通知"通道互补）
 *
 * notifier.webhook 是单 URL 的**通知**（subject/body 人工消息）；本模块是**事件订阅**：
 * 总线事件（alert-detected / alert-fused / event-raw…）出站 POST 到订阅端点，HMAC-SHA256 签名。
 *
 * 签名语义（对齐 GitHub webhook 惯例，校验方可直接套用）：
 *   X-Aisoc-Signature: sha256=<hex(HMAC(secret, `${timestamp}.${rawBody}`))>
 *   X-Aisoc-Timestamp: <unix 秒>（校验窗口建议 ±5 分钟，超窗视为重放）
 *   X-Aisoc-Event: <事件名>
 *
 * 投递语义：至少一次（失败退避重试 1 次）；仍失败进审计留痕（audit_log webhooks.delivery.failed），
 * 不阻塞主链路、不进 DLQ（订阅端点是旁路消费者）。secret 缺失的订阅拒绝装载——签名是本功能的底线。
 */

import { createHmac, randomUUID } from 'node:crypto'
import { AUDIT } from './audit-actions.js'
import { AisocError } from './errors.js'

const DELIVER_TIMEOUT_MS = 10000
const RETRY_DELAYS_MS = [2000] // 1 次退避重试（至少一次语义靠重试 + 审计留痕兜底）

/** 签名计算（导出供测试与校验端复用同一算法） */
export function sign(secret, timestamp, rawBody) {
  return `sha256=${createHmac('sha256', secret).update(`${timestamp}.${rawBody}`).digest('hex')}`
}

const DEFAULT_EVENTS = ['alert-detected', 'alert-fused']

/**
 * @param {object} ctx
 * @param {{notifier: {webhooks: Array<{name?: string, url: string, secret: string, events?: string[]}>}}} config
 * @param {{db: object, bus: {on: Function}}} aisoc
 */
export function createService(ctx, config, aisoc) {
  const subs = config.notifier?.webhooks ?? []
  const { bus, db } = aisoc
  const stats = { sent: 0, delivered: 0, failed: 0 }

  // 装载期校验：坏订阅整体拒绝（fail fast——静默丢弃一个订阅等于丢事件）
  for (const [i, sub] of subs.entries()) {
    if (!sub?.url || typeof sub.url !== 'string') throw new AisocError('AISOC_BAD_REQUEST', `notifier.webhooks[${i}] 缺 url`)
    if (!sub?.secret) throw new AisocError('AISOC_BAD_REQUEST', `notifier.webhooks[${i}] 缺 secret（无签名的 webhook 不装载——防伪造）`)
  }

  async function deliver(sub, event, payload) {
    const body = JSON.stringify({ event, timestamp: new Date().toISOString(), data: payload, idempotency_key: `wh_${randomUUID()}` })
    const ts = Math.floor(Date.now() / 1000)
    const headers = {
      'content-type': 'application/json',
      'x-aisoc-event': event,
      'x-aisoc-timestamp': String(ts),
      'x-aisoc-signature': sign(sub.secret, ts, body),
    }
    stats.sent++
    for (let attempt = 0; attempt <= RETRY_DELAYS_MS.length; attempt++) {
      try {
        const res = await fetch(sub.url, { method: 'POST', headers, body, signal: AbortSignal.timeout(DELIVER_TIMEOUT_MS) })
        if (!res.ok) throw new Error(`HTTP ${res.status}`)
        stats.delivered++
        return { ok: true }
      } catch (err) {
        if (attempt < RETRY_DELAYS_MS.length) {
          await new Promise((r) => setTimeout(r, RETRY_DELAYS_MS[attempt]))
          continue
        }
        // 终态失败：审计留痕（console 待办列表从审计读；不进 DLQ——旁路消费者不阻塞主链路）
        stats.failed++
        db.appendAudit({
          action: AUDIT.WEBHOOK_DELIVERY_FAILED,
          resource: 'webhook',
          resource_id: sub.name ?? sub.url,
          changes: { event, error: String(err.message).slice(0, 200), attempts: attempt + 1 },
        })
        return { ok: false, error: err.message }
      }
    }
  }

  // 订阅挂载：每个订阅 × 每个事件（同一端点多事件 = 多个独立投递）
  const active = []
  for (const sub of subs) {
    const events = sub.events?.length ? sub.events : DEFAULT_EVENTS
    for (const ev of events) {
      bus.on(`aisoc/${ev}`, (payload) => {
        void deliver(sub, ev, payload).catch(() => { /* deliver 内部已兜底，此处防御 */ })
      })
      active.push({ name: sub.name ?? sub.url, url: sub.url, events: [...events] })
    }
  }

  return {
    stats,
    /** 订阅清单（secret 永不回显） */
    listSubscriptions: () => active.map((a) => ({ ...a, secret: '***' })),
  }
}
