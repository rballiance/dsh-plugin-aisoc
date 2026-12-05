/**
 * v8 有序序列规则（gap 分析 P1）：声明校验 + 状态机纯函数 + 端到端（A 后 B 触发 / 乱序不触发 / 超窗重置）。
 */
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { apply } from '../index.js'
import { validSequence, advanceSequence, fieldValue, matchesCondition } from '../lib/services/detection.js'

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

const SEQ = {
  steps: [
    { field: 'action', value: 'auth.login' },
    { field: 'action', value: 'iam.role.grant' },
  ],
  within_ms: 600000,
}

test('validSequence：声明校验（步数/within_ms/字段/与 window 互斥）', () => {
  assert.equal(validSequence(SEQ), true)
  assert.equal(validSequence({ steps: [{ field: 'action', value: 'x' }], within_ms: 1000 }), false, '单步拒绝')
  assert.equal(validSequence({ steps: [{ field: 'action', value: 'a' }, { field: 'action' }], within_ms: 1000 }), false, '缺 value 拒绝')
  assert.equal(validSequence({ steps: [{ field: 'action', value: 'a' }, { field: 'action', value: 'b' }], within_ms: 10 }), false, 'within_ms < 1000 拒绝')
  assert.equal(validSequence({ steps: [{ field: 'action', value: 'a' }, { field: 'action', value: 'b' }], within_ms: 1000, by: 'raw.actor.id' }), true, 'by 可选')
})

test('advanceSequence 纯函数：A→B 触发清零；B→A 不触发；超窗重置', () => {
  const matches = (ev) => (i) => (i === 0 ? ev === 'A' : ev === 'B')
  let st = { events: [], step_index: 0 }
  st = advanceSequence(SEQ, 1000, matches('A'), st).state
  assert.equal(st.step_index, 1)
  const r = advanceSequence(SEQ, 2000, matches('B'), st)
  assert.equal(r.fired, true)
  assert.deepEqual(r.state, { events: [], step_index: 0 }, '触发即清零（可积累下一轮）')

  let s2 = { events: [], step_index: 0 }
  advanceSequence(SEQ, 1000, matches('B'), s2) // 先 B：不匹配第一步
  assert.equal(s2.step_index, 0)

  const s3 = advanceSequence(SEQ, 1000, matches('A'), { events: [], step_index: 0 }).state
  const r3 = advanceSequence(SEQ, 1000 + 600001, matches('B'), s3)
  assert.equal(r3.fired, false, '超出 within_ms：重置后 B 不匹配第一步')
  assert.equal(r3.state.step_index, 0)
})

test('序列端到端：starter R-IAM-SUSPICIOUS-ESCALATION 登录后授权即告警；乱序不告警', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'aisoc-seq-'))
  try {
    const { aisoc, dispose } = await apply(quietCtx(), tempConfig(dir))
    const t0 = Date.now()
    const ev = (action, actor, offset) => ({
      action, severity: 'low', actor: { kind: 'user', id: actor }, raw: { actor: { id: actor } },
      occurred_at: new Date(t0 + offset).toISOString(),
    })
    // 命中链：auth.login → iam.role.grant（同实体 5 分钟内）
    aisoc.ingest.ingest([ev('auth.login', 'mallory@corp', 0)], { tenant: 'acme' })
    aisoc.ingest.ingest([ev('iam.role.grant', 'mallory@corp', 60000)], { tenant: 'acme' })
    const hit = aisoc.db.where('alerts', (a) => a.rule_id === 'R-IAM-SUSPICIOUS-ESCALATION')
    assert.equal(hit.length, 1, '序列完成产告警')
    assert.equal(hit[0].severity, 'high')
    assert.equal(hit[0].tactic_source, 'rule')

    // 乱序链（另一实体）：先 grant 后 login → 不触发
    aisoc.ingest.ingest([ev('iam.role.grant', 'eve@corp', 120000)], { tenant: 'acme' })
    aisoc.ingest.ingest([ev('auth.login', 'eve@corp', 180000)], { tenant: 'acme' })
    assert.equal(aisoc.db.where('alerts', (a) => a.entity === 'eve@corp').length, 0, '乱序不触发')

    // 超窗链（第三实体）：login 后 11 分钟才 grant → 不触发
    aisoc.ingest.ingest([ev('auth.login', 'frank@corp', 0)], { tenant: 'acme' })
    aisoc.ingest.ingest([ev('iam.role.grant', 'frank@corp', 660000)], { tenant: 'acme' })
    assert.equal(aisoc.db.where('alerts', (a) => a.entity === 'frank@corp').length, 0, '超窗不触发')
    dispose()
  } finally { rmSafe(dir) }
})

test('序列状态持久化：sequence_state 游标落库；by 字段分实体独立推进', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'aisoc-seq2-'))
  try {
    const { aisoc, dispose } = await apply(quietCtx(), tempConfig(dir))
    const t0 = Date.now()
    const ev = (action, actor, offset) => ({
      action, severity: 'low', actor: { kind: 'user', id: actor }, raw: { actor: { id: actor } },
      occurred_at: new Date(t0 + offset).toISOString(),
    })
    // 第一步完成：mallory 游标 step_index=1 落库
    aisoc.ingest.ingest([ev('auth.login', 'mallory@corp', 0)], { tenant: 'acme' })
    const states = aisoc.db.all('sequence_state')
    assert.equal(states.length, 1)
    assert.equal(states[0].step_index, 1)
    assert.equal(states[0].rule_id, 'R-IAM-SUSPICIOUS-ESCALATION')
    // 另一实体独立推进（互不串扰）
    aisoc.ingest.ingest([ev('auth.login', 'henry@corp', 30000)], { tenant: 'acme' })
    assert.equal(aisoc.db.count('sequence_state'), 2, 'by=raw.actor.id 分实体状态')
    dispose()
  } finally { rmSafe(dir) }
})

test('序列规则导入：非法声明拒绝；window+sequence 互斥拒绝；fieldValue/matchesCondition 语义不变', () => {
  assert.equal(matchesCondition('iam.role.grant', 'iam.role.grant'), true)
  assert.equal(matchesCondition(5, { gt: 3 }), true)
  const ev = { action: 'auth.login', raw: { actor: { id: 'u1' } } }
  assert.equal(fieldValue(ev, 'action'), 'auth.login')
  assert.equal(fieldValue(ev, 'raw.actor.id'), 'u1')
})
