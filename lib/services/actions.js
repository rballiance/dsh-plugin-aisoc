/**
 * aisoc.actions — 响应动作 Service（FEAT-111）
 * 复刻自：AiSOC services/actions——能力契约分级（notify/write/destructive）、
 * 幂等键（重试不重复生效）、执行后回查验证、动作台账。
 *
 * v8 动词本地真实化（gap 分析 P0）：插件无账号目录/OS 通道，真实效应落在**插件自有状态**
 * （enforced_state 表）：disable_account/block_ip/revoke_sessions/force_mfa 对实体/IP 写入
 * 插件域内真实生效的执行状态，并订阅事件流反查——被禁账号活动/被封锁 IP 通信触发 R-ENF-* 告警
 * （本地检测闭环）。无本地作用对象的动词（isolate_host/quarantine_file 等主机/文件面）保持
 * simulated 并如实标注——真实厂商对接为 P4 扩展点，绝不把模拟标注成已执行生效。
 */

import { createHash } from 'node:crypto'
import { newId } from './db.js'
import { AUDIT } from '../audit-actions.js'
import { AisocError } from '../errors.js'

/** 封闭动词表：tier ∈ notify|write|destructive（config.actions.autonomy 三开关）。
 *  local: true = 插件域内真实生效（enforced_state + 事件反查闭环）；否则 simulated。
 *  解除动词与执行动词一一配对——恢复性操作归 write 级（业务中断风险低，但仍受开关/审批门管控），
 *  保证「执行 → 解除」闭环。 */
export const VERBS = {
  send_notification: { tier: 'notify', desc: '发送通知' },
  // —— 本地真实（enforced_state）——
  disable_account: { tier: 'write', desc: '停用账号（本地真实：实体标记 disabled，后续活动触发 R-ENF 告警）', local: true },
  reenable_account: { tier: 'write', desc: '恢复账号——解除 disable_account', local: true, release_of: 'disable_account' },
  revoke_sessions: { tier: 'write', desc: '强制下线会话（本地真实：实体标记 sessions_revoked，默认 1h 自动失效）', local: true },
  force_mfa: { tier: 'write', desc: '要求 MFA 重认证（本地真实：实体标记 mfa_required，默认 24h 自动失效）', local: true },
  block_ip: { tier: 'destructive', desc: '封锁 IP（本地真实：封锁名单，后续该 IP 通信触发 R-ENF 告警）', local: true },
  unblock_ip: { tier: 'write', desc: '解除 IP 封锁——对应 block_ip', local: true, release_of: 'block_ip' },
  // —— 保持模拟（无本地作用对象）——
  quarantine_file: { tier: 'write', desc: '隔离文件（模拟：无本地文件系统执行通道）' },
  release_file: { tier: 'write', desc: '解除文件隔离——对应 quarantine_file（模拟）' },
  isolate_host: { tier: 'destructive', desc: '隔离主机（模拟：无 EDR 通道，业务中断类操作不装真）' },
  unisolate_host: { tier: 'write', desc: '解除主机隔离——对应 isolate_host（模拟）' },
}

/** 本地执行语义：kind/value/state + 会话类动词的默认 TTL */
const LOCAL_ENFORCE = {
  disable_account: { kind: 'account', state: 'disabled', valueOf: (p) => p.account ?? p.entity ?? null, default_ttl_ms: null },
  reenable_account: { kind: 'account', release_state: 'disabled', valueOf: (p) => p.account ?? p.entity ?? null },
  revoke_sessions: { kind: 'account', state: 'sessions_revoked', valueOf: (p) => p.account ?? p.entity ?? null, default_ttl_ms: 3600000 },
  force_mfa: { kind: 'account', state: 'mfa_required', valueOf: (p) => p.account ?? p.entity ?? null, default_ttl_ms: 86400000 },
  block_ip: { kind: 'ip', state: 'blocked', valueOf: (p) => p.ip ?? null, default_ttl_ms: null },
  unblock_ip: { kind: 'ip', release_state: 'blocked', valueOf: (p) => p.ip ?? null },
}

const SIMULATED_EFFECTS = {
  quarantine_file: (p) => ({ affected: p.file_path ?? null, state: 'quarantined' }),
  release_file: (p) => ({ affected: p.file_path ?? null, state: 'released' }),
  isolate_host: (p) => ({ affected: p.host ?? p.entity ?? null, state: 'isolated' }),
  unisolate_host: (p) => ({ affected: p.host ?? p.entity ?? null, state: 'connected' }),
}

/** 本地检测闭环伪规则（复刻 intel.retroSweep 直插模式；dedup = 规则|租户|实体|日） */
export const ENF_RULES = {
  ip: { id: 'R-ENF-BLOCKED-IP', name: 'Enforced blocklist: 被封锁 IP 通信', severity: 'high', tactic: 'unknown', technique: null },
  account: { id: 'R-ENF-DISABLED-ACCOUNT-USED', name: 'Enforced account: 被禁账号/已下线会话活动', severity: 'high', tactic: 'persistence', technique: 'T1078' },
}

/** 事件源 IP 的封闭候选路径（raw.* 点路径；不猜语义——命中其一即视为该事件的通信 IP） */
const SRC_IP_PATHS = ['src_ip', 'ip', 'src.ip', 'dst_ip', 'dst', 'remote_ip', 'source_ip']

function rawPath(raw, path) {
  let cur = raw
  for (const part of path.split('.')) {
    if (cur === null || typeof cur !== 'object') return undefined
    cur = cur[part]
  }
  return cur
}

/** 执行状态是否活跃（未解除且未过期） */
export function isEnforcedActive(row, now = Date.now()) {
  if (row.released_at) return false
  if (row.expires_at && Date.parse(row.expires_at) <= now) return false
  return true
}

/**
 * @param {object} ctx
 * @param {{actions: {enabled: boolean, autonomy: {notify: boolean, write: boolean, destructive: boolean}}}} config
 * @param {{db: object, bus: object, notify: Function}} aisoc
 */
export function createService(ctx, config, aisoc) {
  const { db, bus, notify } = aisoc

  /** 能力契约门：三开关未开时，必须出示已批准的 approval_id */
  function checkGate(verb, approvalId) {
    const def = VERBS[verb]
    if (!def) throw new AisocError('AISOC_BAD_REQUEST', `未知动词 ${verb}，可用：${Object.keys(VERBS).join('/')}`)
    if (config.actions.autonomy[def.tier]) return null
    if (!approvalId) {
      throw new AisocError('AISOC_APPROVAL_REQUIRED', `动作 ${verb} 属 ${def.tier} 级，开关未开启，需要审批`)
    }
    const ap = db.get('approvals', approvalId)
    if (!ap || ap.status !== 'approved') {
      throw new AisocError('AISOC_APPROVAL_REQUIRED', `approval ${approvalId} 不存在或未批准`)
    }
    return ap
  }

  /** 写入本地执行状态（enforced_state；同 kind+value+state 活跃行幂等——重复执行不刷屏） */
  function enforce(verb, params, { approvalId = null, runId = null } = {}) {
    const spec = LOCAL_ENFORCE[verb]
    const value = spec.valueOf(params)
    if (!value) throw new AisocError('AISOC_BAD_REQUEST', `动词 ${verb} 需要 ${spec.kind === 'ip' ? 'params.ip' : 'params.account（或 entity）'}`)
    const now = new Date()
    const active = db.where('enforced_state', (r) =>
      r.kind === spec.kind && r.value === String(value) && r.state === spec.state && isEnforcedActive(r, now.getTime()))[0]
    if (active) return { enforced_id: active.id, deduped: true }

    const ttl = spec.default_ttl_ms
      ? Math.max(60000, Math.min(604800000, Number(params.expires_in_ms) || spec.default_ttl_ms))
      : (Number.isFinite(Number(params.expires_in_ms)) && Number(params.expires_in_ms) > 0
        ? Math.max(60000, Math.min(604800000, Number(params.expires_in_ms))) : null)
    const row = {
      id: newId('ens'),
      kind: spec.kind,
      value: String(value),
      state: spec.state,
      source: verb,
      approval_id: approvalId,
      run_id: runId,
      alert_id: null,
      expires_at: ttl ? new Date(now.getTime() + ttl).toISOString() : null,
      created_at: now.toISOString(),
      released_at: null,
    }
    db.insert('enforced_state', row)
    return { enforced_id: row.id, deduped: false }
  }

  /** 解除本地执行状态（解除动词与手动解除共用；audit 留痕） */
  function release(kind, value, state, { by = null, reason = null } = {}) {
    const now = new Date().toISOString()
    const rows = db.where('enforced_state', (r) =>
      r.kind === kind && r.value === String(value) && r.state === state && isEnforcedActive(r))
    for (const r of rows) db.update('enforced_state', r.id, { released_at: now })
    if (rows.length > 0) {
      db.appendAudit({
        action: AUDIT.ENFORCE_RELEASE,
        resource: 'enforced_state',
        resource_id: rows[0].id,
        changes: { kind, value, state, count: rows.length, by, reason },
      })
    }
    return { released: rows.length, ids: rows.map((r) => r.id) }
  }

  /** 当前活跃执行状态清单 */
  function enforcedList({ kind, limit = 100 } = {}) {
    const now = Date.now()
    return db.all('enforced_state')
      .filter((r) => isEnforcedActive(r, now) && (!kind || r.kind === kind))
      .slice(0, Math.max(1, Math.min(500, Number(limit) || 100)))
  }

  /**
   * 执行动作。幂等：同 idempotency_key 重复调用返回首次结果（deduped: true）。
   * @returns {Promise<{action_id, verb, status, verification, deduped?}>}
   */
  async function execute({ verb, params = {}, idempotency_key, approval_id = null, run_id = null }) {
    const def = VERBS[verb]
    if (!def) throw new AisocError('AISOC_BAD_REQUEST', `未知动词 ${verb}`)
    if (!idempotency_key) throw new AisocError('AISOC_BAD_REQUEST', 'execute 需要 idempotency_key')

    const existing = db.where('action_log', (r) => r.idempotency_key === idempotency_key)[0]
    if (existing) {
      return { action_id: existing.id, verb, status: existing.status, verification: existing.verification, deduped: true }
    }

    const approval = checkGate(verb, approval_id)

    let status = 'executed'
    let verification
    let vendor = 'builtin:simulated'
    if (verb === 'send_notification') {
      const r = await notify({ idempotency_key: `act:${idempotency_key}`, subject: `AiSOC 动作通知`, body: JSON.stringify(params) })
      verification = { channel: r.channel, delivered: r.delivered, deduped: r.deduped ?? false }
      status = r.delivered ? 'executed' : 'degraded'
      vendor = 'builtin:notify'
    } else if (def.local && LOCAL_ENFORCE[verb].state) {
      // 本地真实：写入 enforced_state（插件域内真实生效；解除动词走 release 分支）
      const eff = enforce(verb, params, { approvalId: approval?.id ?? null, runId: run_id })
      const spec = LOCAL_ENFORCE[verb]
      verification = {
        simulated: false,
        local: true,
        enforced_id: eff.enforced_id,
        deduped: eff.deduped,
        effect: { kind: spec.kind, value: spec.valueOf(params), state: spec.state },
      }
      vendor = 'local'
    } else if (def.local && LOCAL_ENFORCE[verb].release_state) {
      // 解除动词：释放对应执行状态
      const spec = LOCAL_ENFORCE[verb]
      const r = release(spec.kind, spec.valueOf(params), spec.release_state, { by: approval?.decided_by ?? null, reason: `verb:${verb}` })
      verification = { simulated: false, local: true, released: r.released, ids: r.ids }
      status = r.released > 0 ? 'executed' : 'executed' // 无活跃行也算执行成功（幂等解除）
      vendor = 'local'
    } else {
      verification = { simulated: true, effect: SIMULATED_EFFECTS[verb]?.(params) ?? null }
    }

    const row = {
      id: newId('act'),
      run_id,
      verb,
      vendor,
      capability_tier: def.tier,
      params_hash: JSON.stringify(params).length.toString(36), // 参数指纹（明文参数不进台账）
      idempotency_key,
      status,
      verification,
      created_at: new Date().toISOString(),
    }
    db.insert('action_log', row)
    if (approval) db.update('approvals', approval.id, { outcome_note: `${approval.outcome_note ?? ''} → ${row.id}`.trim() })
    db.appendAudit({ action: AUDIT.ACTION_EXECUTED, resource: 'action_log', resource_id: row.id, changes: { verb, tier: def.tier, status, vendor } })
    bus.emit('aisoc/action-executed', { id: row.id, verb, status })
    return { action_id: row.id, verb, status, verification }
  }

  /** 执行后回查验证 */
  function verify(actionId) {
    const row = db.get('action_log', actionId)
    if (!row) throw new AisocError('AISOC_NOT_FOUND', `动作不存在: ${actionId}`)
    const ok = row.status === 'executed'
    const verification = { ...row.verification, verified: ok, verified_at: new Date().toISOString() }
    db.update('action_log', actionId, { verification })
    return verification
  }

  const listActions = ({ run_id, limit = 100 } = {}) =>
    db.all('action_log').filter((r) => !run_id || r.run_id === run_id).slice(0, limit)

  // —— 本地检测闭环：订阅事件流，反查活跃执行状态 → R-ENF-* 告警（复刻 retroSweep 直插模式）——
  if (typeof bus?.on === 'function') {
    bus.on('aisoc/event-raw', ({ id }) => {
      try {
        const ev = db.get('events', id)
        if (!ev) return
        enforceCheck(ev)
      } catch { /* 闭环失败不阻塞摄取链路 */ }
    })
  }

  /** R-ENF-* 告警直插（dedup = 规则|租户|实体|日） */
  function enfAlert(rule, ev, entity, detail) {
    const day = ev.occurred_at.slice(0, 10)
    const hash = createHash('sha256').update([rule.id, ev.tenant_id, entity, day].join('|')).digest('hex')
    const existing = db.where('alerts', (a) => a.dedup_hash === hash && a.status === 'open')[0]
    if (existing) return { alertId: existing.id, deduped: true }
    const alert = {
      id: newId('al'),
      tenant_id: ev.tenant_id,
      rule_id: rule.id,
      title: `${rule.name}: ${detail}`,
      severity: rule.severity,
      status: 'open',
      dedup_hash: hash,
      entity,
      tactic: rule.tactic,
      technique: rule.technique,
      tactic_source: rule.tactic === 'unknown' ? 'unknown' : 'rule',
      incident_id: null,
      case_id: null,
      ai_score: null,
      ai_summary: null,
      verdict: null,
      confidence: null,
      created_at: new Date().toISOString(),
    }
    db.insert('alerts', alert)
    bus.emit('aisoc/alert-detected', { id: alert.id, enforced: true })
    return { alertId: alert.id, deduped: false }
  }

  /** 反查：事件源 IP 命中封锁名单 / 事件 actor 命中被禁账号或已下线会话 → R-ENF-* 告警 */
  function enforceCheck(ev) {
    const now = Date.now()
    const actor = ev.raw?.actor?.id ?? null
    const hits = []

    // 1) 事件源 IP ∈ 封锁名单
    const srcIp = SRC_IP_PATHS.map((p) => rawPath(ev.raw ?? {}, p)).find((v) => v !== undefined && v !== null && v !== '')
    if (srcIp) {
      const blocked = db.where('enforced_state', (r) => r.kind === 'ip' && r.value === String(srcIp) && r.state === 'blocked' && isEnforcedActive(r, now))[0]
      if (blocked) hits.push({ rule: ENF_RULES.ip, detail: `ip ${srcIp}（enforced ${blocked.id}）` })
    }

    // 2) 事件 actor ∈ 被禁账号 / 已下线会话
    if (actor) {
      const enforced = db.where('enforced_state', (r) =>
        r.kind === 'account' && r.value === String(actor) && ['disabled', 'sessions_revoked'].includes(r.state) && isEnforcedActive(r, now))[0]
      if (enforced) hits.push({ rule: ENF_RULES.account, detail: `account ${actor}（${enforced.state}，enforced ${enforced.id}）` })
    }

    const entity = actor ?? ev.resource ?? `actor:${ev.actor_kind}`
    const out = []
    for (const hit of hits) out.push(enfAlert(hit.rule, ev, entity, hit.detail))
    return out
  }

  return { execute, verify, listActions, enforcedList, release, enforceCheck, VERBS }
}
