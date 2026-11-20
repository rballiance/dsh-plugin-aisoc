/**
 * honeytokens — 蜜罐检测 Service（gap 分析 A 类④，对齐原版 services/honeytokens 语义）
 *
 * 原理：部署"正常业务永远不会触碰"的假凭据/假账号/假文件/假端点（identifier 唯一值），
 * 任何事件中出现该值 = 几乎必然是攻击者（first-touch）——零误报的高信噪比检测源，
 * 覆盖"攻击者已在内网但未触发任何规则"的潜伏期。
 *
 * 实现：订阅 aisoc/event-raw（全部摄取事件），事件内容包含任一启用蜜罐的 identifier（子串，
 * >=8 字符防误配）即直通 critical 告警（不依赖规则命中）；每蜜罐每日去重防告警风暴；
 * triggered_count/last_triggered_at 留痕。表空即零行为（无需配置开关）。
 */

import { createHash } from 'node:crypto'
import { AisocError } from '../errors.js'
import { AUDIT } from '../audit-actions.js'
import { newId } from './db.js'

/** 蜜罐类型 → 告警战术映射（诚实定性：触碰行为对应的 ATT&CK 战术） */
const KIND_TACTIC = {
  api_key: 'credential-access', // 凭据窃取后验证使用（T1552 Unsecured Credentials）
  account: 'credential-access', // 诱饵账号被登录
  file: 'collection', // 假敏感文件被读取（T1074 Data Staged）
  endpoint: 'discovery', // 假服务端点被探测（T1046 Network Service Discovery）
}
const KINDS = Object.keys(KIND_TACTIC)

function validToken(t) {
  return t && KINDS.includes(t.kind) && typeof t.identifier === 'string' && t.identifier.length >= 8
}

/**
 * @param {object} ctx
 * @param {object} config
 * @param {{db: object, bus: object}} aisoc
 */
export function createService(ctx, config, aisoc) {
  const { db, bus } = aisoc

  /** 事件全文比对：蜜罐值唯一性高，子串命中即可判定 first-touch */
  function scan(ev) {
    const tokens = db.where('honeytokens', (t) => t.enabled === 1 || t.enabled === true)
    if (tokens.length === 0) return []
    const blob = JSON.stringify(ev)
    const hits = []
    for (const tok of tokens) {
      if (!blob.includes(tok.identifier)) continue
      // 每蜜罐每日去重（防告警风暴；同日重复触碰合并进既有告警）
      const day = (ev.occurred_at ?? new Date().toISOString()).slice(0, 10)
      const dedup_hash = createHash('sha256').update(['honeytoken', ev.tenant_id, tok.id, day].join('|')).digest('hex')
      const existing = db.where('alerts', (a) => a.dedup_hash === dedup_hash && a.status === 'open')[0]
      if (existing) { hits.push({ token: tok.label, alert_id: existing.id, deduped: true }); continue }
      const alert = {
        id: newId('al'),
        tenant_id: ev.tenant_id,
        rule_id: 'HT-TOUCH',
        title: `蜜罐触碰：${tok.label}`,
        severity: 'critical',
        status: 'open',
        dedup_hash,
        entity: tok.identifier,
        tactic: KIND_TACTIC[tok.kind] ?? 'unknown',
        technique: null,
        tactic_source: 'rule', // 蜜罐机制直接定性（非推断）
        incident_id: null,
        case_id: null,
        ai_score: null,
        ai_summary: null,
        verdict: null,
        confidence: null,
        created_at: new Date().toISOString(),
      }
      db.insert('alerts', alert)
      db.update('honeytokens', tok.id, { triggered_count: (tok.triggered_count ?? 0) + 1, last_triggered_at: alert.created_at })
      db.appendAudit({ action: AUDIT.HONEYTOKEN_TRIGGERED, resource: 'honeytokens', resource_id: tok.id, changes: { event: ev.id, alert: alert.id, kind: tok.kind } })
      bus.emit('aisoc/alert-detected', { id: alert.id }) // corr/playbook/ueba 全链路自动受益
      hits.push({ token: tok.label, alert_id: alert.id, deduped: false })
    }
    return hits
  }

  bus.on('aisoc/event-raw', (payload) => {
    const ev = db.get('events', payload.id)
    if (!ev) return
    try { scan(ev) } catch { /* 蜜罐检测失败不阻塞摄取链路（审计缺失可接受，告警链路有兜底） */ }
  })

  /** upsert：蜜罐管理（Agent 工具/console 共用；identifier 必须 >=8 字符防误配） */
  function upsertHoneytoken(input) {
    const t = input ?? {}
    if (!validToken(t)) throw new AisocError('AISOC_BAD_REQUEST', `蜜罐声明非法：kind 必须是 ${KINDS.join('/')}，identifier 必须 >=8 字符（值要足够独特）`)
    const prev = t.id ? db.get('honeytokens', t.id) : null
    const row = {
      id: prev?.id ?? newId('ht'),
      kind: t.kind,
      identifier: t.identifier,
      label: t.label ?? `${t.kind} 蜜罐`,
      placed_at: t.placed_at ?? prev?.placed_at ?? '', // 部署位置备注（仓库/桌面/云密钥管理…）
      enabled: t.enabled === false ? 0 : 1,
      triggered_count: prev?.triggered_count ?? 0,
      last_triggered_at: prev?.last_triggered_at ?? null,
      created_at: prev?.created_at ?? new Date().toISOString(),
    }
    if (prev) db.update('honeytokens', row.id, row)
    else db.insert('honeytokens', row)
    db.appendAudit({ action: AUDIT.HONEYTOKEN_UPSERTED, resource: 'honeytokens', resource_id: row.id, changes: { kind: row.kind, label: row.label } })
    return row
  }

  function deleteHoneytoken(id) {
    const tok = db.get('honeytokens', id)
    if (!tok) throw new AisocError('AISOC_NOT_FOUND', `蜜罐不存在: ${id}`)
    db.remove('honeytokens', id)
    db.appendAudit({ action: AUDIT.HONEYTOKEN_DELETED, resource: 'honeytokens', resource_id: id, changes: { label: tok.label } })
    return { deleted: id, label: tok.label }
  }

  function listHoneytokens() {
    return db.all('honeytokens').sort((a, b) => (b.triggered_count ?? 0) - (a.triggered_count ?? 0))
  }

  return { scan, upsertHoneytoken, deleteHoneytoken, listHoneytokens }
}
