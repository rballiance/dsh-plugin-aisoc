/**
 * aisoc.actions — 响应动作 Service（FEAT-111）
 * 复刻自：AiSOC services/actions——能力契约分级（notify/write/destructive）、
 * 幂等键（重试不重复生效）、执行后回查验证、动作台账。
 * 内置动词在无真实厂商对接时对本地子系统生效并在 verification 中如实标注 simulated。
 */

import { newId } from './db.js'
import { AUDIT } from '../audit-actions.js'
import { AisocError } from '../errors.js'

/** 封闭动词表：tier ∈ notify|write|destructive（config.actions.autonomy 三开关）。
 *  解除动词（unisolate_host/unblock_ip/reenable_account/release_file）与执行动词一一配对——
 *  恢复性操作归 write 级（业务中断风险低，但仍受开关/审批门管控），保证「执行 → 解除」闭环。 */
export const VERBS = {
  send_notification: { tier: 'notify', desc: '发送通知' },
  disable_account: { tier: 'write', desc: '停用账号（模拟）' },
  reenable_account: { tier: 'write', desc: '恢复账号——解除 disable_account（模拟）' },
  quarantine_file: { tier: 'write', desc: '隔离文件（模拟）' },
  release_file: { tier: 'write', desc: '解除文件隔离——对应 quarantine_file（模拟）' },
  isolate_host: { tier: 'destructive', desc: '隔离主机（模拟，业务中断）' },
  unisolate_host: { tier: 'write', desc: '解除主机隔离——恢复业务，对应 isolate_host（模拟）' },
  block_ip: { tier: 'destructive', desc: '封锁 IP（模拟，可能误伤）' },
  unblock_ip: { tier: 'write', desc: '解除 IP 封锁——对应 block_ip（模拟）' },
}

/**
 * @param {object} ctx
 * @param {{actions: {enabled: boolean, autonomy: {notify: boolean, write: boolean, destructive: boolean}}}} config
 * @param {{db: object, bus: object, notify: Function}} aisoc
 */
export function createService(ctx, config, aisoc) {
  const { db, bus, notify } = aisoc

  const SIMULATED_EFFECTS = {
    disable_account: (p) => ({ affected: p.account ?? null, state: 'disabled' }),
    reenable_account: (p) => ({ affected: p.account ?? null, state: 'active' }),
    quarantine_file: (p) => ({ affected: p.file_path ?? null, state: 'quarantined' }),
    release_file: (p) => ({ affected: p.file_path ?? null, state: 'released' }),
    isolate_host: (p) => ({ affected: p.host ?? null, state: 'isolated' }),
    unisolate_host: (p) => ({ affected: p.host ?? null, state: 'connected' }),
    block_ip: (p) => ({ affected: p.ip ?? null, state: 'blocked' }),
    unblock_ip: (p) => ({ affected: p.ip ?? null, state: 'allowed' }),
  }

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

    // 内置实现：notify 走 notifier；其余为模拟效应（真实厂商对接为 P4 扩展点）
    let status = 'executed'
    let verification
    if (verb === 'send_notification') {
      const r = await notify({ idempotency_key: `act:${idempotency_key}`, subject: `AiSOC 动作通知`, body: JSON.stringify(params) })
      verification = { channel: r.channel, delivered: r.delivered, deduped: r.deduped ?? false }
      status = r.delivered ? 'executed' : 'degraded'
    } else {
      verification = { simulated: true, effect: SIMULATED_EFFECTS[verb]?.(params) ?? null }
    }

    const row = {
      id: newId('act'),
      run_id,
      verb,
      vendor: 'builtin',
      capability_tier: def.tier,
      params_hash: JSON.stringify(params).length.toString(36), // 参数指纹（明文参数不进台账）
      idempotency_key,
      status,
      verification,
      created_at: new Date().toISOString(),
    }
    db.insert('action_log', row)
    if (approval) db.update('approvals', approval.id, { outcome_note: `${approval.outcome_note ?? ''} → ${row.id}`.trim() })
    db.appendAudit({ action: AUDIT.ACTION_EXECUTED, resource: 'action_log', resource_id: row.id, changes: { verb, tier: def.tier, status } })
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

  return { execute, verify, listActions, VERBS }
}
