import assert from 'node:assert/strict'
import { test } from 'node:test'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { apply } from '../index.js'
import { dispatch } from '../lib/services/console.js'

function rmSafe(dir) {
  try { rmSync(dir, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 }) } catch { /* 回收 */ }
}

test('ATT&CK 覆盖快照：当日幂等 upsert + 历史/漂移结构 + 规则级 FP 率', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'aisoc-cov-'))
  try {
    const { aisoc } = await apply({ logger: { info() {}, warn() {}, error() {} } }, { storage: { driver: 'json', path: join(dir, 'db') }, detect: { enabled: true } })
    const first = await dispatch(aisoc, { endpoint: 'coverage' })
    assert.equal(first.status, 200)
    const d1 = first.payload.data
    assert.ok(Array.isArray(d1.coverage_history) && d1.coverage_history.length === 1, '首次调用建当日快照')
    assert.equal(d1.coverage_history[0].coverage_pct, d1.coverage_pct)
    // 幂等：再调不新增快照
    const second = await dispatch(aisoc, { endpoint: 'coverage' })
    assert.equal(second.payload.data.coverage_history.length, 1, '当日幂等 upsert')

    // 规则级 FP 率：构造 4 条同规则告警（3 fp + 1 tp）
    const ruleId = d1.tuning[0].id
    for (let i = 0; i < 3; i++) {
      aisoc.db.insert('alerts', { id: `al-fp-${i}`, tenant_id: 'default', rule_id: ruleId, title: 't', severity: 'low', status: 'closed', verdict: 'fp', created_at: new Date().toISOString() })
    }
    aisoc.db.insert('alerts', { id: 'al-tp-0', tenant_id: 'default', rule_id: ruleId, title: 't', severity: 'low', status: 'resolved', verdict: 'tp', created_at: new Date().toISOString() })
    const third = await dispatch(aisoc, { endpoint: 'coverage' })
    const d3 = third.payload.data
    const health = d3.rule_health.find((h) => h.id === ruleId)
    assert.ok(health, '有足够样本的规则进 rule_health')
    assert.equal(health.fp_rate, 75, '3/4 fp → 75%')
    assert.equal(health.triaged, 4)
    // tuning 行同步带 fp_rate
    assert.equal(d3.tuning.find((t) => t.id === ruleId).fp_rate, 75)
    // 样本 <3 的规则不给率
    const few = d3.rule_health.every((h) => h.triaged >= 3)
    assert.ok(few, '样本不足不下结论')
  } finally { rmSafe(dir) }
})
