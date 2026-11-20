/**
 * aisoc.connectors — 定时连接器 Service（FEAT-121；对应原版 /connectors 定时拉取）
 * 从 config.ingest.connectors 声明拉取 profile：{name, kind, url, interval_ms?, headers?}
 * 轮询 → 解析（数组 / {events:[]} / NDJSON）→ aisoc.ingest.ingest（connector_type=name）→
 * 更新 intel_feeds.last_polled/cursor。失败留痕不中断（下一轮重试）。
 */

import { newId } from './db.js'
import { AisocError } from '../errors.js'
import { allow as cbAllow, record as cbRecord } from '../circuit.js'

const MIN_INTERVAL_MS = 60000

/**
 * 解析拉取结果（纯函数，可测）：数组 / {events:[]} / NDJSON（每行一个 JSON 对象）
 * @returns {{events: object[], format: string}}
 */
export function parseFeedPayload(body) {
  if (Array.isArray(body)) return { events: body, format: 'array' }
  if (body && typeof body === 'object' && Array.isArray(body.events)) return { events: body.events, format: 'envelope' }
  if (typeof body === 'string') {
    const lines = body.split(/\r?\n/).map((l) => l.trim()).filter((l) => l && !l.startsWith('#'))
    const events = []
    for (const line of lines) {
      try {
        events.push(JSON.parse(line))
      } catch {
        throw new AisocError('AISOC_BAD_REQUEST', `NDJSON 行解析失败: ${line.slice(0, 80)}`)
      }
    }
    return { events, format: 'ndjson' }
  }
  throw new AisocError('AISOC_BAD_REQUEST', '拉取结果无法解析：需要事件数组 / {events:[]} / NDJSON')
}

/**
 * @param {object} ctx
 * @param {{ingest: {connectors: Array<{name: string, kind: string, url: string, interval_ms?: number, headers?: object}>}}} config
 * @param {{db: object, scheduler: object, ingest: object}} aisoc
 */
export function createService(ctx, config, aisoc) {
  const { db, scheduler } = aisoc
  const profiles = config.ingest.connectors ?? []
  const stats = { polls: 0, errors: 0, accepted_total: 0 }

  /** 注册 profile（复用 ingest.registerConnector 的 intel_feeds 落库；定时注册在此） */
  function register(profile) {
    if (!profile?.name || !profile?.url) {
      throw new AisocError('AISOC_BAD_REQUEST', 'connector profile 需要 name 与 url')
    }
    aisoc.ingest.registerConnector({ name: profile.name, kind: profile.kind ?? 'poll', url: profile.url })
    const interval = Math.max(MIN_INTERVAL_MS, profile.interval_ms ?? 300000)
    scheduler.every(interval, () => {
      void pollOne(profile.name).catch(() => {})
    }, `connector:${profile.name}`)
    return { name: profile.name, interval_ms: interval }
  }

  /** 单连接器拉取（失败抛错给调用方；不抛则更新 last_polled/cursor）。
   *  熔断（FEAT-016）：调度轮询走熔断——连续失败 OPEN 后跳过（省 15s 超时 × 轮次），冷却后半开探测；
   *  manual=true（Agent 工具显式拉取）绕过跳过逻辑强制探测——显式请求即探测。 */
  async function pollOne(name, { manual = false } = {}) {
    const profile = profiles.find((p) => p.name === name)
    if (!profile) throw new AisocError('AISOC_NOT_FOUND', `未声明的连接器: ${name}`)
    const feed = db.where('intel_feeds', (f) => f.name === name)[0]
    const breakerName = `connector:${name}`
    if (!manual && !cbAllow(breakerName)) {
      return { name, skipped: 'circuit-open' }
    }
    stats.polls++
    try {
      const res = await fetch(profile.url, {
        headers: { accept: 'application/json', ...(profile.headers ?? {}) },
        signal: AbortSignal.timeout(15000),
      })
      if (!res.ok) throw new Error(`HTTP ${res.status}`)
      const text = await res.text()
      let body
      try { body = JSON.parse(text) } catch { body = text } // NDJSON 交给解析器
      const { events, format } = parseFeedPayload(body)
      const out = aisoc.ingest.ingest(events, { connector_type: name, via: 'connector' })
      stats.accepted_total += out.accepted
      cbRecord(breakerName, true)
      if (feed) {
        db.update('intel_feeds', feed.id, { last_polled: new Date().toISOString(), cursor: `accepted:${out.accepted}` })
      }
      return { name, format, accepted: out.accepted, rejected: out.rejected.length }
    } catch (err) {
      stats.errors++
      cbRecord(breakerName, false)
      if (feed) db.update('intel_feeds', feed.id, { last_polled: new Date().toISOString(), cursor: `error:${String(err.message).slice(0, 120)}` })
      throw err
    }
  }

  /** 手动触发全部（工具/测试入口）；聚合结果不抛 */
  async function pollAll() {
    const results = []
    for (const p of profiles) {
      try {
        results.push(await pollOne(p.name))
      } catch (err) {
        results.push({ name: p.name, error: err.message })
      }
    }
    return { results, stats }
  }

  const listConnectors = () => profiles.map((p) => ({
    name: p.name,
    kind: p.kind ?? 'poll',
    url: p.url,
    interval_ms: Math.max(MIN_INTERVAL_MS, p.interval_ms ?? 300000),
    feed: db.where('intel_feeds', (f) => f.name === p.name)[0] ?? null,
  }))

  // 启动即注册定时任务（不立即拉取——离线/无网环境启动不外呼，对齐 KEV 轮询策略）
  for (const p of profiles) {
    try {
      register(p)
    } catch { /* profile 非法：跳过，配置校验错误由显式 pollAll 暴露 */ }
  }

  return { register, pollOne, pollAll, listConnectors, stats }
}
