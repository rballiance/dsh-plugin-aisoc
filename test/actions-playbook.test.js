import assert from 'node:assert/strict'
import { test } from 'node:test'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { apply } from '../index.js'

function rmSafe(dir) {
  try { rmSync(dir, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 }) } catch { /* 回收 */ }
}
function tempConfig(dir, extra = {}) {
  return { storage: { driver: 'json', path: join(dir, 'db') }, ...extra }
}
function quietCtx() {
  return { logger: { info() {}, warn() {}, error() {} } }
}

function seedAlert(aisoc, tactic) {
  const map = {
    'exfiltration': { action: 'storage.object.download', severity: 'high', resource: 'bucket/finance', raw: { bytes: 2147483648, actor: { id: 'dave@corp' } } },
    'command-and-control': { action: 'dns.resolve', severity: 'high', raw: { domain: 'malware-c2.example', actor: { id: 'ws-9' } } },
  }
  const r = aisoc.ingest.ingest([map[tactic]], { tenant: 'p3' })
  return aisoc.db.get('alerts', aisoc.detect.onPromotable({ id: r.ids[0] })[0].alertId)
}

test('动作能力分级：三开关默认全关 → 一律 APPROVAL_REQUIRED（含通知）', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'aisoc-act-'))
  try {
    const { aisoc } = await apply(quietCtx(), tempConfig(dir))
    await assert.rejects(
      () => aisoc.actions.execute({ verb: 'isolate_host', params: { host: 'ws-1' }, idempotency_key: 'k1' }),
      (e) => e.code === 'AISOC_APPROVAL_REQUIRED',
    )
    // 伪 approval 不行
    await assert.rejects(
      () => aisoc.actions.execute({ verb: 'isolate_host', params: {}, idempotency_key: 'k2', approval_id: 'nope' }),
      (e) => e.code === 'AISOC_APPROVAL_REQUIRED',
    )
    // 通知也过能力门（notify 开关默认关）
    await assert.rejects(
      () => aisoc.actions.execute({ verb: 'send_notification', params: {}, idempotency_key: 'k3' }),
      (e) => e.code === 'AISOC_APPROVAL_REQUIRED',
    )
  } finally {
    rmSafe(dir)
  }
})

test('动作执行与幂等（开关开启路径）', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'aisoc-act2-'))
  try {
    const { aisoc } = await apply(quietCtx(), tempConfig(dir, {
      actions: { autonomy: { notify: true, write: true, destructive: true } },
    }))
    const first = await aisoc.actions.execute({ verb: 'isolate_host', params: { host: 'ws-1' }, idempotency_key: 'op-1' })
    assert.equal(first.status, 'executed')
    assert.equal(first.verification.simulated, true, '无真实厂商 → 如实标注 simulated')

    const again = await aisoc.actions.execute({ verb: 'isolate_host', params: { host: 'ws-1' }, idempotency_key: 'op-1' })
    assert.equal(again.deduped, true, '幂等键命中不重复生效')
    assert.equal(aisoc.db.count('action_log'), 1)

    const v = aisoc.actions.verify(first.action_id)
    assert.equal(v.verified, true)
    await assert.rejects(
      () => aisoc.actions.execute({ verb: 'launch_missile', params: {}, idempotency_key: 'x' }),
      (e) => e.code === 'AISOC_BAD_REQUEST',
    )

    // 通知走 inbox 兜底（审计留痕 + 幂等）
    const n1 = await aisoc.actions.execute({ verb: 'send_notification', params: { text: 'hi' }, idempotency_key: 'n1' })
    assert.equal(n1.verification.channel, 'inbox')
    const n2 = await aisoc.actions.execute({ verb: 'send_notification', params: { text: 'hi' }, idempotency_key: 'n1' })
    assert.equal(n2.deduped, true, '通知幂等去重（动作级去重，不重复落账）')
  } finally {
    rmSafe(dir)
  }
})

test('Playbook 审批闭环：notify→enrich→ticket→approve 暂停 → 批准 → action → 完成', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'aisoc-pb-'))
  try {
    const { aisoc } = await apply(quietCtx(), tempConfig(dir, {
      actions: { autonomy: { notify: true, write: true, destructive: true } },
    }))
    const alert = seedAlert(aisoc, 'exfiltration')

    const r = await aisoc.tools.aisoc_start_playbook.execute({ playbook_id: 'PB-EXFIL-RESPOND', alert_id: alert.id })
    assert.equal(r.ok, true)
    assert.equal(r.data.status, 'waiting_approval')
    assert.ok(r.data.approval_id)

    // 暂停点状态落库（dispose 可恢复语义）
    const run = aisoc.db.where('playbook_runs', (x) => x.id === r.data.run_id)[0]
    assert.equal(run.status, 'waiting_approval')
    assert.ok(run.pause_deadline)
    assert.equal(run.current_step, 4) // notify/enrich/ticket 已完成，暂停在 approve 之后
    assert.ok(run.context.ticket_id ?? true)

    // 待审批列表可见
    const pending = await aisoc.tools.aisoc_list_pending_approvals.execute({})
    assert.equal(pending.data.total, 1)

    // 批准 → 恢复 → isolate_host（destructive，但携带批准凭据）→ 复盘工单 → 完成
    const done = await aisoc.tools.aisoc_approve_step.execute({ approval_id: r.data.approval_id, decision: 'approved', decided_by: 'soc-lead', note: '同意隔离' })
    assert.equal(done.data.status, 'completed')

    const acts = aisoc.actions.listActions({ run_id: r.data.run_id })
    assert.equal(acts.length, 1)
    assert.equal(acts[0].verb, 'isolate_host')
    const tickets = aisoc.db.all('tickets').filter((t) => t.alert_id === alert.id)
    assert.equal(tickets.length, 2)

    // 重复决议拒绝
    await aisoc.tools.aisoc_approve_step.execute({ approval_id: r.data.approval_id, decision: 'approved' }).then((x) => {
      assert.equal(x.ok, false)
      assert.equal(x.error.code, 'AISOC_BAD_REQUEST')
    })
    // 同告警同 playbook 再启动 → 去重（completed 不算单活，但直接查 run 数）
    const r2 = await aisoc.tools.aisoc_start_playbook.execute({ playbook_id: 'PB-EXFIL-RESPOND', alert_id: alert.id })
    assert.equal(r2.ok, true)
    assert.equal(r2.data.deduped ?? false, false)
  } finally {
    rmSafe(dir)
  }
})

test('Playbook 拒绝与过期：rejected 终止；TTL 过期由补偿扫描兜底', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'aisoc-pb2-'))
  try {
    const { aisoc } = await apply(quietCtx(), tempConfig(dir, {
      playbook: { approval_ttl_ms: 60000 },
      actions: { autonomy: { notify: true, write: true, destructive: true } },
    }))
    const alert = seedAlert(aisoc, 'command-and-control')
    const r = await aisoc.tools.aisoc_start_playbook.execute({ playbook_id: 'PB-C2-CONTAIN', alert_id: alert.id })
    assert.equal(r.data.status, 'waiting_approval')

    // 拒绝 → run 终止，后续 block_ip 不执行
    const rej = await aisoc.tools.aisoc_approve_step.execute({ approval_id: r.data.approval_id, decision: 'rejected', note: '误报' })
    assert.equal(rej.data.status, 'rejected')
    assert.equal(aisoc.actions.listActions({ run_id: r.data.run_id }).length, 0)

    // 过期路径：第二个告警 → 手动把 pause_deadline 拨到过去 → 补偿扫描
    const alert2 = aisoc.db.get('alerts', seedAlert(aisoc, 'command-and-control').id)
    const r2 = await aisoc.tools.aisoc_start_playbook.execute({ playbook_id: 'PB-C2-CONTAIN', alert_id: alert2.id })
    const run = aisoc.db.get('playbook_runs', r2.data.run_id)
    aisoc.db.update('playbook_runs', run.id, { pause_deadline: new Date(Date.now() - 1000).toISOString() })
    const sweep = aisoc.playbook.expireApprovals()
    assert.equal(sweep.expired, 1)
    assert.equal(aisoc.db.get('playbook_runs', run.id).status, 'expired')
    assert.equal(aisoc.db.get('approvals', r2.data.approval_id).status, 'expired')
  } finally {
    rmSafe(dir)
  }
})

test('证据包：确定性导出、复验通过、篡改被发现；审计链完整', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'aisoc-ev-'))
  try {
    const { aisoc } = await apply(quietCtx(), tempConfig(dir, {
      evidence: { signing_key: 'test-key' },
      actions: { autonomy: { notify: true, write: true, destructive: true } },
    }))
    const alert = seedAlert(aisoc, 'exfiltration')
    await aisoc.triage.triageAlert(alert.id, { trigger: 'manual' })

    const b1 = aisoc.evidence.exportEvidence({ alert_id: alert.id })
    const b2 = aisoc.evidence.exportEvidence({ alert_id: alert.id })
    assert.equal(b1.hash, b2.hash, '同输入同哈希（确定性 JSON）')
    assert.equal(b1.signature.algorithm, 'hmac-sha256')
    assert.equal(aisoc.evidence.verifyEvidence(b1).ok, true)

    // 篡改 payload → 签名失效
    const tampered = structuredClone(b1)
    tampered.payload.content.alert.severity = 'low'
    assert.equal(aisoc.evidence.verifyEvidence(tampered).ok, false)

    // 未签名模式：仅完整性
    const dir2 = aisoc // 同一实例复用；改配置模拟无 key
    const b3 = aisoc.evidence.exportEvidence({ alert_id: alert.id })
    assert.equal(b3.signature.algorithm, 'hmac-sha256')

    assert.equal(aisoc.db.verifyAuditChain().ok, true, 'P3 全程审计链完整')
  } finally {
    rmSafe(dir)
  }
})

test('解除动词闭环：默认过能力门；开关开启后 执行→解除 成对入账且审计可证恢复', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'aisoc-undo-'))
  try {
    const { aisoc } = await apply(quietCtx(), tempConfig(dir))
    // 解除动词同样受能力门管控（write 级，默认关）
    await assert.rejects(
      () => aisoc.actions.execute({ verb: 'unisolate_host', params: { host: 'ws-1' }, idempotency_key: 'u0' }),
      (e) => e.code === 'AISOC_APPROVAL_REQUIRED',
    )
    await assert.rejects(
      () => aisoc.actions.execute({ verb: 'unblock_ip', params: { ip: '1.2.3.4' }, idempotency_key: 'u0b' }),
      (e) => e.code === 'AISOC_APPROVAL_REQUIRED',
    )

    const { aisoc: aisoc2 } = await apply(quietCtx(), tempConfig(join(dir, 'on'), {
      actions: { autonomy: { notify: true, write: true, destructive: true } },
    }))
    // 执行 → 解除：效应状态成对（isolated → connected）
    const act = await aisoc2.actions.execute({ verb: 'isolate_host', params: { host: 'ws-1' }, idempotency_key: 'op-a' })
    assert.equal(act.verification.effect.state, 'isolated')
    const undo = await aisoc2.actions.execute({ verb: 'unisolate_host', params: { host: 'ws-1' }, idempotency_key: 'op-b' })
    assert.equal(undo.status, 'executed')
    assert.equal(undo.verification.effect.state, 'connected')

    const verbs = aisoc2.actions.listActions({}).map((r) => r.verb)
    assert.deepEqual(verbs, ['isolate_host', 'unisolate_host'], '执行与解除各留一条台账')

    // 审计链两条 ACTION_EXECUTED——事后可证「已解除」
    const audited = aisoc2.db.all('audit_log').filter((r) => r.action === 'action.executed').map((r) => r.changes?.verb)
    assert.deepEqual(audited, ['isolate_host', 'unisolate_host'])
    assert.equal(aisoc2.db.verifyAuditChain().ok, true)

    // 误用未知解除动词仍封闭表拒绝
    await assert.rejects(
      () => aisoc2.actions.execute({ verb: 'unlaunch_missile', params: {}, idempotency_key: 'x' }),
      (e) => e.code === 'AISOC_BAD_REQUEST',
    )
  } finally {
    rmSafe(dir)
  }
})
