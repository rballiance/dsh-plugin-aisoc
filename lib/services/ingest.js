/**
 * aisoc.ingest — 摄取/归一化/投影 Service（FEAT-102）
 * 复刻自：AiSOC services/ingest（OCSF-lite 归一化 + 提升判定 + 摄取鉴权）。
 * 事件流：校验 → 落库 → 发 aisoc/event-raw → 满足提升条件再发 aisoc/event-promotable。
 */

import { newId } from './db.js'
import { projectEvent } from '../projection.js'
import { AisocError } from '../errors.js'

export const SEVERITIES = ['informational', 'low', 'medium', 'high', 'critical']
const PROMOTABLE = new Set(['high', 'critical'])
const MAX_BATCH = 1000

function toIsoTime(v) {
  if (v === undefined || v === null || v === '') return new Date().toISOString()
  if (typeof v === 'number') return new Date(v < 1e12 ? v * 1000 : v).toISOString()
  const d = new Date(v)
  if (Number.isNaN(d.getTime())) throw new Error(`occurred_at 不是合法时间: ${v}`)
  return d.toISOString()
}

/**
 * @param {object} ctx
 * @param {{ingest: {enabled: boolean, ingest_token: string}}} config
 * @param {{db: object, bus: object}} aisoc
 */
export function createService(ctx, config, aisoc) {
  const { db, bus } = aisoc

  /** 摄取鉴权：HTTP 入口必须携带 token，无配置即拒绝——绝不 dev bypass（复刻 AiSOC） */
  function verifyIngestAuth(meta) {
    if (meta?.via !== 'http') return
    const expected = config.ingest.ingest_token
    if (!expected) throw new AisocError('AISOC_AUTH_FAILED', '未配置 ingest_token，拒绝 HTTP 摄取')
    const provided = meta.token ?? String(meta.authorization ?? '').replace(/^Bearer\s+/i, '')
    if (!provided || provided !== expected) {
      throw new AisocError('AISOC_AUTH_FAILED', 'ingest token 缺失或不匹配')
    }
  }

  /** 归一化：缺失必填字段拒绝（错误进 rejected，不中断整批） */
  function normalize(e, meta) {
    if (!e || typeof e !== 'object' || Array.isArray(e)) throw new Error('事件必须是对象')
    const projected = projectEvent(e)
    if (!projected.action) throw new Error('缺少 action（必填）')
    if (e.severity !== undefined && !SEVERITIES.includes(e.severity)) {
      throw new Error(`severity 必须是 ${SEVERITIES.join('/')} 之一`)
    }
    const severity = e.severity ?? 'low'
    return {
      id: newId('ev'),
      tenant_id: meta?.tenant ?? 'default',
      connector_type: e.connector_type ?? meta?.connector_type ?? 'manual',
      source_format: e.source_format ?? 'custom',
      severity,
      title: e.title ?? `${projected.action} by ${e.actor?.id ?? projected.actor_kind}`,
      occurred_at: toIsoTime(e.occurred_at ?? e.time ?? e.ts),
      ocsf_class: e.ocsf_class ?? 'unknown',
      raw: e.raw ?? { ...e },
      ...projected,
      is_synthetic: (meta?.synthetic || e.is_synthetic) ? 1 : 0,
    }
  }

  /**
   * 批量摄取（payload 同形于 AiSOC POST /v1/ingest/batch）
   * @returns {{accepted: number, rejected: {index: number, reason: string}[], ids: string[]}}
   */
  function ingest(events, meta = {}) {
    verifyIngestAuth(meta)
    if (!Array.isArray(events) || events.length === 0) {
      throw new AisocError('AISOC_BAD_REQUEST', 'events 必须为非空数组')
    }
    if (events.length > MAX_BATCH) {
      throw new AisocError('AISOC_BAD_REQUEST', `单批最多 ${MAX_BATCH} 条，请分批`)
    }
    const accepted = []
    const rejected = []
    for (const [i, e] of events.entries()) {
      try {
        const ev = normalize(e, meta)
        db.insert('events', ev)
        accepted.push(ev)
        // 湖写入镜像（fire-and-forget；事件湖是分析副本，主链路不依赖它）
        aisoc.infra?.writeEvents?.([ev])
        // 先落库、后发事件（outbox 语义）；payload 只带投影与 id，不带原始大对象
        bus.emit('aisoc/event-raw', {
          id: ev.id,
          tenant: ev.tenant_id,
          projection: Object.fromEntries(['actor_kind', 'action', 'resource', 'location', 'outcome'].map((k) => [k, ev[k]])),
        })
        if (PROMOTABLE.has(ev.severity) || ev.source_format === 'vendor') {
          bus.emit('aisoc/event-promotable', { id: ev.id, tenant: ev.tenant_id })
        }
      } catch (err) {
        rejected.push({ index: i, reason: err.message })
      }
    }
    return { accepted: accepted.length, rejected, ids: accepted.map((e) => e.id) }
  }

  /** 注册连接器 profile（P2 仅记录，轮询拉取随 FEAT-105/连接器扩展落地） */
  function registerConnector(profile) {
    if (!profile?.name || !profile?.kind) {
      throw new AisocError('AISOC_BAD_REQUEST', 'connector profile 需要 name 与 kind')
    }
    db.insert('intel_feeds', {
      id: newId('feed'),
      name: profile.name,
      url: profile.url ?? '',
      kind: profile.kind,
      last_polled: null,
      cursor: null,
    })
    return profile.name
  }

  return { ingest, registerConnector, verifyIngestAuth }
}
