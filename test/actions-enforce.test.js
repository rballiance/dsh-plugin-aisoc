/**
 * v8 动词本地真实化（gap 分析 P0）：enforced_state 落库 + 本地检测闭环（R-ENF-*）
 * + 解除闭环 + simulated 动词诚实标注。
 */
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { apply } from '../index.js'

function rmSafe(dir) {
  try { rmSync(dir, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 }) } catch { /* 回收 */ }
}
function quietCtx() {
  const lines = []
  return { logger: { info: (...a) => lines.push(a), warn() {}, error() {} }, lines }
}
function tempConfig(dir, extra = {}) {
  return { storage: { driver: 'json', path: join(dir, 'db') }, ...extra }
}
// 自治全开：跳过审批门，直接验证本地执行语义
const AUTONOMY = { actions: { autonomy: { notify: true, write: true, destructive: true } } }

const NET_EV = (srcIp, actor) => ({
  action: 'net.connect', outcome: 'success', severity: 'low',
  actor: { kind: 'user', id: actor }, raw: { actor: { id: actor }, src_ip: srcIp },
})

test('block_ip 本地真实：enforced_state 落库 + 同 IP 事件触发 R-ENF-BLOCKED-IP', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'aisoc-enf1-'))
  try {
    const { aisoc, dispose } = await apply(quietCtx(), tempConfig(dir, AUTONOMY))
    const r = await aisoc.actions.execute({ verb: 'block_ip', params: { ip: '203.0.113.66' }, idempotency_key: 'k1' })
    assert.equal(r.status, 'executed')
    assert.equal(r.verification.simulated, false, '本地真实（不再标 simulated）')
    assert.equal(r.verification.local, true)
    assert.ok(r.verification.enforced_id)

    const rows = aisoc.actions.enforcedList({ kind: 'ip' })
    assert.equal(rows.length, 1)
    assert.equal(rows[0].value, '203.0.113.66')
    assert.equal(rows[0].state, 'blocked')
    assert.equal(rows[0].source, 'block_ip')

    // 封锁后该 IP 的事件 → 闭环告警
    aisoc.ingest.ingest([NET_EV('203.0.113.66', 'alice@corp')], { tenant: 'acme' })
    const hit = aisoc.db.where('alerts', (a) => a.rule_id === 'R-ENF-BLOCKED-IP')
    assert.equal(hit.length, 1, '被封锁 IP 通信触发闭环告警')
    assert.equal(hit[0].entity, 'alice@corp', '告警实体 = 事件 actor')
    assert.equal(hit[0].tactic_source, 'unknown', 'IP 通信语义诚实标注 unknown')

    // 同 IP 事件再推：dedup（实体|日）
    aisoc.ingest.ingest([NET_EV('203.0.113.66', 'alice@corp')], { tenant: 'acme' })
    assert.equal(aisoc.db.where('alerts', (a) => a.rule_id === 'R-ENF-BLOCKED-IP').length, 1, '同实体同日去重')

    // 解除 → 不再告警
    await aisoc.actions.execute({ verb: 'unblock_ip', params: { ip: '203.0.113.66' }, idempotency_key: 'k2' })
    assert.equal(aisoc.actions.enforcedList({ kind: 'ip' }).length, 0, '解除后无活跃执行状态')
    aisoc.ingest.ingest([NET_EV('203.0.113.66', 'alice@corp')], { tenant: 'acme' })
    assert.equal(aisoc.db.where('alerts', (a) => a.rule_id === 'R-ENF-BLOCKED-IP').length, 1, '解除后不再新增（dedup 外的新实体也静默）')
    dispose()
  } finally { rmSafe(dir) }
})

test('disable_account 本地真实：被禁账号活动触发 R-ENF-DISABLED-ACCOUNT-USED；reenable 解除', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'aisoc-enf2-'))
  try {
    const { aisoc, dispose } = await apply(quietCtx(), tempConfig(dir, AUTONOMY))
    await aisoc.actions.execute({ verb: 'disable_account', params: { account: 'bob@corp' }, idempotency_key: 'd1' })
    aisoc.ingest.ingest([NET_EV('198.51.100.9', 'bob@corp')], { tenant: 'acme' })
    const hit = aisoc.db.where('alerts', (a) => a.rule_id === 'R-ENF-DISABLED-ACCOUNT-USED')
    assert.equal(hit.length, 1, '被禁账号活动触发告警')
    assert.equal(hit[0].tactic, 'persistence', 'T1078 valid accounts 语义')

    await aisoc.actions.execute({ verb: 'reenable_account', params: { account: 'bob@corp' }, idempotency_key: 'd2' })
    assert.equal(aisoc.actions.enforcedList({ kind: 'account' }).length, 0, 'reenable 解除执行状态')
    assert.equal(aisoc.db.where('audit_log', (a) => a.action === 'enforce.release').length, 1, '解除进审计')
    dispose()
  } finally { rmSafe(dir) }
})

test('revoke_sessions/force_mfa：TTL 自动失效边界；重复执行幂等不刷屏', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'aisoc-enf3-'))
  try {
    const { aisoc, dispose } = await apply(quietCtx(), tempConfig(dir, AUTONOMY))
    const r1 = await aisoc.actions.execute({ verb: 'revoke_sessions', params: { account: 'eve@corp' }, idempotency_key: 's1' })
    const r2 = await aisoc.actions.execute({ verb: 'revoke_sessions', params: { account: 'eve@corp' }, idempotency_key: 's2' })
    assert.equal(r2.verification.deduped, true, '同 kind+value+state 活跃行幂等（不重复落执行状态）')
    assert.equal(aisoc.actions.enforcedList({ kind: 'account' }).length, 1)

    const row = aisoc.actions.enforcedList({ kind: 'account' })[0]
    assert.ok(row.expires_at, 'revoke_sessions 带 TTL')
    assert.ok(row.released_at === null)

    // 手动解除（console 端点同款 API）
    const rel = aisoc.actions.release('account', 'eve@corp', 'sessions_revoked', { by: 'tester', reason: 'manual' })
    assert.equal(rel.released, 1)
    await aisoc.actions.execute({ verb: 'force_mfa', params: { account: 'eve@corp' }, idempotency_key: 's3' })
    const kinds = aisoc.actions.enforcedList({ kind: 'account' }).map((r) => r.state)
    assert.deepEqual(kinds, ['mfa_required'])
    dispose()
  } finally { rmSafe(dir) }
})

test('simulated 动词诚实标注：isolate_host 仍标 simulated；vendor 字段区分 local/simulated', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'aisoc-enf4-'))
  try {
    const { aisoc, dispose } = await apply(quietCtx(), tempConfig(dir, AUTONOMY))
    const r = await aisoc.actions.execute({ verb: 'isolate_host', params: { host: 'WIN-01' }, idempotency_key: 'i1' })
    assert.equal(r.verification.simulated, true, '无本地作用对象 → 诚实 simulated')
    const row = aisoc.db.where('action_log', (l) => l.verb === 'isolate_host')[0]
    assert.equal(row.vendor, 'builtin:simulated')
    const localRow = aisoc.db.where('action_log', (l) => l.verb === 'revoke_sessions' || l.verb === 'block_ip')
    assert.equal(localRow.length, 0)
    dispose()
  } finally { rmSafe(dir) }
})
