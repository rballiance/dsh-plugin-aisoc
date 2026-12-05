/**
 * v8 剧本控制流（gap 分析 P0）：wait 定时暂停/唤醒、condition 结构化比较（无 eval）、
 * parallel 并发合流、loop 有界迭代、嵌套 approve 部署拒绝。
 */
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { apply } from '../index.js'
import { validateStepTree, CONDITION_OPS, LOOP_MAX_ITEMS } from '../lib/services/playbook.js'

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

async function mkAlert(aisoc, id, entity) {
  aisoc.db.insert('alerts', {
    id, tenant_id: 't', rule_id: 'R-X', title: 't', severity: 'high', status: 'open',
    dedup_hash: id, entity, tactic: 'test', technique: null, tactic_source: 'unknown',
    incident_id: null, case_id: null, ai_score: null, ai_summary: null, verdict: null, confidence: null,
    created_at: new Date().toISOString(),
  })
}

test('CONDITION_OPS 封闭算子：无 eval 的结构化比较', () => {
  assert.equal(CONDITION_OPS.eq('executed', 'executed'), true)
  assert.equal(CONDITION_OPS.ne('', 'x'), true)
  assert.equal(CONDITION_OPS.ne('x', 'x'), false)
  assert.equal(CONDITION_OPS.contains('block executed ok', 'executed'), true)
  assert.equal(CONDITION_OPS.gt('10', 5), true, '字符串数字可比较')
  assert.equal(CONDITION_OPS.gt('abc', 5), false, '非数值不可比 → false')
  assert.equal(CONDITION_OPS.gte(5, 5), true)
  assert.equal(CONDITION_OPS.lt(1, 2), true)
  assert.equal(CONDITION_OPS.le(2, 2), true)
})

test('嵌套校验：parallel/loop 内 approve 拒绝；双层嵌套拒绝', () => {
  assert.equal(validateStepTree([
    { type: 'parallel', steps: [{ type: 'approve', prompt: 'x' }] },
  ]), 'approve 不允许出现在 parallel/loop 子步骤内（审批必须顶层可恢复）')
  assert.equal(validateStepTree([
    { type: 'loop', items: [1], body: [{ type: 'parallel', steps: [{ type: 'notify' }] }] },
  ]), '嵌套深度限 1：parallel/loop 子步骤内不允许再嵌 parallel/loop')
  assert.equal(validateStepTree([{ type: 'approve', prompt: '顶层允许' }]), null)
})

test('condition：真分支继续 / 假分支 skip_next 跳过 / on_false=stop 终止', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'aisoc-pbc1-'))
  try {
    const { aisoc, dispose } = await apply(quietCtx(), tempConfig(dir))
    // 真：entity 非空 → notify 执行
    await mkAlert(aisoc, 'al_cond1', 'e1')
    const dep1 = aisoc.playbook.deploy([{
      id: 'PB-COND-TRUE', name: 't', version: '1', trigger: {}, steps: [
        { type: 'condition', left: '{{entity}}', op: 'ne', right: '' },
        { type: 'notify', subject: 'should run' },
      ],
    }])[0]
    assert.equal(dep1.accepted, true)
    const r1 = await aisoc.playbook.processRun(aisoc.playbook.startRun('PB-COND-TRUE', 'al_cond1', {}).run_id)
    assert.equal(r1.status, 'completed')

    // 假 + stop：ioc_value 为空 → on_false stop
    await mkAlert(aisoc, 'al_cond2', 'e2')
    aisoc.playbook.deploy([{
      id: 'PB-COND-STOP', name: 't', version: '1', trigger: {}, steps: [
        { type: 'condition', left: '{{ioc_value}}', op: 'eq', right: 'hit', on_false: 'stop' },
        { type: 'notify', subject: 'never' },
      ],
    }])
    const r2 = await aisoc.playbook.processRun(aisoc.playbook.startRun('PB-COND-STOP', 'al_cond2', {}).run_id)
    assert.equal(r2.status, 'stopped', 'on_false=stop 终止 run')

    // 假 + skip_next：跳过紧随 notify，最终 completed 且未发通知
    await mkAlert(aisoc, 'al_cond3', 'e3')
    aisoc.playbook.deploy([{
      id: 'PB-COND-SKIP', name: 't', version: '1', trigger: {}, steps: [
        { type: 'condition', left: '{{ioc_value}}', op: 'eq', right: 'hit', on_false: 'skip_next' },
        { type: 'notify', subject: 'skipped', body: 'x' },
        { type: 'ticket', title: 'reached end' },
      ],
    }])
    const r3 = await aisoc.playbook.processRun(aisoc.playbook.startRun('PB-COND-SKIP', 'al_cond3', {}).run_id)
    assert.equal(r3.status, 'completed')
    assert.equal(aisoc.db.count('tickets'), 1, '跳过 notify 后仍到达末尾 ticket')
    const notifyAudits = aisoc.db.where('audit_log', (a) => a.action === 'notify.inbox')
    const bodies = notifyAudits.map((n) => JSON.stringify(n.changes ?? {}))
    assert.ok(bodies.some((b) => b.includes('should run')), '真分支 notify 落审计')
    assert.ok(!bodies.some((b) => b.includes('skipped')), 'skip_next 的 notify 未执行')
    dispose()
  } finally { rmSafe(dir) }
})

test('wait：定时暂停 → 到点唤醒续跑完成', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'aisoc-pbc2-'))
  try {
    const { aisoc, dispose } = await apply(quietCtx(), tempConfig(dir))
    aisoc.db.insert('alerts', { id: 'al_wait', tenant_id: 't', rule_id: 'R-X', title: 't', severity: 'high', status: 'open', dedup_hash: 'w', entity: 'e', tactic: 'test', technique: null, tactic_source: 'unknown', incident_id: null, case_id: null, ai_score: null, ai_summary: null, verdict: null, confidence: null, created_at: new Date().toISOString() })
    aisoc.playbook.deploy([{
      id: 'PB-WAIT', name: 't', version: '1', trigger: {}, steps: [
        { type: 'wait', duration_ms: 1000 },
        { type: 'ticket', title: 'after wait' },
      ],
    }])
    const runId = aisoc.playbook.startRun('PB-WAIT', 'al_wait', {}).run_id
    const paused = await aisoc.playbook.processRun(runId)
    assert.equal(paused.status, 'waiting_timer')
    assert.ok(paused.resume_at)
    assert.equal(aisoc.db.get('playbook_runs', runId).current_step, 1, '暂停在 wait 之后')

    // 时钟未到：resumeWaits 不唤醒
    assert.equal(aisoc.playbook.resumeWaits().resumed, 0)
    // 时钟已过：唤醒续跑（把 deadline 拨到过去，模拟时间流逝——不等真实时钟）
    aisoc.db.update('playbook_runs', runId, { pause_deadline: new Date(Date.now() - 1).toISOString() })
    const r = aisoc.playbook.resumeWaits()
    assert.equal(r.resumed, 1)
    await new Promise((res) => setTimeout(res, 30)) // 续跑异步完成
    const done = aisoc.db.get('playbook_runs', runId)
    assert.equal(done.status, 'completed', '唤醒后跑完剩余步骤')
    assert.equal(aisoc.db.count('tickets'), 1, 'wait 之后的 ticket 已创建')
    dispose()
  } finally { rmSafe(dir) }
})

test('parallel：子步骤并发合流，结果记入 context.parallel；子步骤 action 可引用顶层批准', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'aisoc-pbc3-'))
  try {
    const { aisoc, dispose } = await apply(quietCtx(), tempConfig(dir))
    aisoc.db.insert('alerts', { id: 'al_par', tenant_id: 't', rule_id: 'R-X', title: 't', severity: 'high', status: 'open', dedup_hash: 'p', entity: 'victim@corp', tactic: 'test', technique: null, tactic_source: 'unknown', incident_id: null, case_id: null, ai_score: null, ai_summary: null, verdict: null, confidence: null, created_at: new Date().toISOString() })
    aisoc.playbook.deploy([{
      id: 'PB-PAR', name: 't', version: '1', trigger: {}, steps: [
        { type: 'approve', prompt: '同意本地真实化动作' },
        {
          type: 'parallel',
          steps: [
            { type: 'action', verb: 'revoke_sessions', params: { account: '{{entity}}' } },
            { type: 'action', verb: 'force_mfa', params: { account: '{{entity}}' } },
          ],
        },
      ],
    }])
    const runId = aisoc.playbook.startRun('PB-PAR', 'al_par', {}).run_id
    const paused = await aisoc.playbook.processRun(runId)
    assert.equal(paused.status, 'waiting_approval')
    await aisoc.playbook.decideApproval(paused.approval_id, 'approved', { decided_by: 'boss' })
    const done = aisoc.db.get('playbook_runs', runId)
    assert.equal(done.status, 'completed', '批准后并行合流完成')
    const outs = done.context.parallel['1']
    assert.equal(outs.length, 2)
    assert.equal(outs[0].action.verification.simulated, false, 'revoke_sessions 本地真实')
    assert.equal(outs[1].action.verification.simulated, false, 'force_mfa 本地真实')
    assert.equal(aisoc.db.where('enforced_state', (r) => r.kind === 'account' && r.value === 'victim@corp').length, 2, '两条执行状态落库')
    dispose()
  } finally { rmSafe(dir) }
})

test('loop：items 逐项绑定模板变量；超上限运行期拒绝', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'aisoc-pbc4-'))
  try {
    const { aisoc, dispose } = await apply(quietCtx(), tempConfig(dir))
    aisoc.db.insert('alerts', { id: 'al_loop', tenant_id: 't', rule_id: 'R-X', title: 't', severity: 'high', status: 'open', dedup_hash: 'l', entity: 'e', tactic: 'test', technique: null, tactic_source: 'unknown', incident_id: null, case_id: null, ai_score: null, ai_summary: null, verdict: null, confidence: null, created_at: new Date().toISOString() })
    aisoc.playbook.deploy([{
      id: 'PB-LOOP', name: 't', version: '1', trigger: {}, steps: [
        { type: 'loop', items: ['1.2.3.4', '5.6.7.8'], item_key: 'ip', body: [{ type: 'notify', subject: 'block {{ip}}', body: 'x' }] },
      ],
    }])
    const runId = aisoc.playbook.startRun('PB-LOOP', 'al_loop', {}).run_id
    const r = await aisoc.playbook.processRun(runId)
    assert.equal(r.status, 'completed')
    assert.equal(r.status, 'completed')
    const out = aisoc.db.get('playbook_runs', runId).context.last_output
    assert.equal(out.loop.iterations, 2)
    const notes = aisoc.db.where('audit_log', (a) => a.action === 'notify.inbox')
    const bodies = notes.map((n) => JSON.stringify(n.changes ?? {}))
    assert.ok(bodies.some((b) => b.includes('block 1.2.3.4')), '迭代变量渲染进通知')
    assert.ok(bodies.some((b) => b.includes('block 5.6.7.8')))
    // 迭代变量用后还原
    assert.equal(aisoc.db.get('playbook_runs', runId).context.ip, undefined, 'item_key 用后还原')

    // 超上限：运行期拒绝（run 停在原地，异常向调用方抛出）
    aisoc.playbook.deploy([{
      id: 'PB-LOOP-OVER', name: 't', version: '1', trigger: {}, steps: [
        { type: 'loop', items: Array.from({ length: LOOP_MAX_ITEMS + 1 }, (_, i) => String(i)), body: [{ type: 'notify', subject: 'x', body: 'y' }] },
      ],
    }])
    const overId = aisoc.playbook.startRun('PB-LOOP-OVER', 'al_loop', {}).run_id
    await assert.rejects(() => aisoc.playbook.processRun(overId), /超上限/)
    dispose()
  } finally { rmSafe(dir) }
})

test('starter PB-CRED-CONTAIN：控制流剧本部署成功（wait/condition/parallel 组合）', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'aisoc-pbc5-'))
  try {
    const { aisoc, dispose } = await apply(quietCtx(), tempConfig(dir))
    const pb = aisoc.playbook.listPlaybooks().find((p) => p.id === 'PB-CRED-CONTAIN')
    assert.ok(pb, 'starter 控制流剧本已部署')
    assert.equal(pb.step_count, 10)
    dispose()
  } finally { rmSafe(dir) }
})
