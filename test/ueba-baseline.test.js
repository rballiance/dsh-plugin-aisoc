/**
 * v8 UEBA 行为基线（gap 分析 P0）：Welford 纯函数数学 + 基线落库 + z-score 异常 + 回流告警 + ack 不复活。
 */
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { apply } from '../index.js'
import { welfordUpdate, welfordZ, classifyZ, MIN_SAMPLES, ANOMALY_RULES } from '../lib/services/ueba.js'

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

const AUTH_OK = (id) => ({
  action: 'auth.login', outcome: 'success', severity: 'low',
  actor: { kind: 'user', id }, raw: { actor: { id } },
})
const AUTH_FAIL = (id) => ({
  action: 'auth.login', outcome: 'failure', severity: 'low',
  actor: { kind: 'user', id }, raw: { actor: { id } },
})

test('Welford 纯函数：增量均值/方差与手算一致', () => {
  let s = {}
  for (const x of [2, 4, 4, 4, 5, 5, 7, 9]) s = welfordUpdate(s, x)
  assert.equal(s.n, 8)
  assert.equal(s.mean, 5) // 经典教科书序列：均值 5
  assert.equal(s.m2, 32) // 平方和偏差 32（方差 = 32/7 ≈ 4.571）
})

test('Welford 纯函数：n<MIN_SAMPLES 不评分（缺基线≠0 分）；零方差突变顶格', () => {
  let s = {}
  for (let i = 0; i < MIN_SAMPLES - 1; i++) s = welfordUpdate(s, 0)
  assert.equal(welfordZ(s, 5), null, '样本不足返回 null')
  s = welfordUpdate(s, 0)
  assert.equal(welfordZ(s, 0), 0, '零方差且观测=均值 → 0')
  assert.equal(welfordZ(s, 0.5), 10, '零方差且观测偏离 → 顶格')
})

test('classifyZ 分级：≥6 critical / ≥4 high / 其余 medium', () => {
  assert.equal(classifyZ(7), 'critical')
  assert.equal(classifyZ(4.2), 'high')
  assert.equal(classifyZ(3.6), 'medium')
})

test('UEBA 基线：8 次成功登录建立基线，失败率突变落异常（默认不回流告警）', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'aisoc-ueba-'))
  try {
    const { aisoc, dispose } = await apply(quietCtx(), tempConfig(dir, { ueba: { anomaly_alerts: false } }))
    // 8 次成功（滚动失败率 0 → 基线 n=8），第 9 次失败 → 突变 z 顶格 → 异常
    for (let i = 0; i < 8; i++) aisoc.ingest.ingest([AUTH_OK('bob@corp')], { tenant: 'acme' })
    assert.equal(aisoc.db.count('ueba_anomalies'), 0, '样本不足期不产生异常')
    aisoc.ingest.ingest([AUTH_FAIL('bob@corp')], { tenant: 'acme' })

    const baselines = aisoc.ueba.baselineOf('bob@corp', { tenantId: 'acme' })
    const rate = baselines.find((b) => b.feature === 'auth_failure_rate')
    assert.ok(rate, 'auth_failure_rate 基线已建立')
    assert.ok(rate.n >= 9)
    assert.ok(rate.mean < 0.2, '基线均值接近 0（9 次中 1 次失败）')

    const anomalies = aisoc.ueba.anomaliesList({ status: 'open' })
    assert.equal(anomalies.length, 1)
    assert.equal(anomalies[0].feature, 'auth_failure_rate')
    assert.equal(anomalies[0].status, 'open')
    assert.equal(anomalies[0].alert_id, null, 'anomaly_alerts=false 不回流告警')
    assert.equal(aisoc.db.where('alerts', (a) => a.rule_id === ANOMALY_RULES.auth_failure_rate.id).length, 0)
    dispose()
  } finally { rmSafe(dir) }
})

test('UEBA 回流：anomaly_alerts=true 时伪规则告警产生；ack 后当日不复活', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'aisoc-ueba2-'))
  try {
    const { aisoc, dispose } = await apply(quietCtx(), tempConfig(dir, { ueba: { anomaly_alerts: true } }))
    for (let i = 0; i < 8; i++) aisoc.ingest.ingest([AUTH_OK('carol@corp')], { tenant: 'acme' })
    aisoc.ingest.ingest([AUTH_FAIL('carol@corp')], { tenant: 'acme' })

    const ruleId = ANOMALY_RULES.auth_failure_rate.id
    const alerts = aisoc.db.where('alerts', (a) => a.rule_id === ruleId)
    assert.equal(alerts.length, 1, '伪规则告警产生')
    assert.equal(alerts[0].entity, 'carol@corp')
    assert.equal(alerts[0].tactic, ANOMALY_RULES.auth_failure_rate.tactic)
    const anomaly = aisoc.ueba.anomaliesList({ status: 'open' })[0]
    assert.equal(anomaly.alert_id, alerts[0].id, '异常行回填告警 id')

    // ack → acknowledged + 审计留痕；同日再喂失败不复活（status 保持 acknowledged）
    const acked = aisoc.ueba.ackAnomaly(anomaly.id, { by: 'tester' })
    assert.equal(acked.status, 'acknowledged')
    assert.equal(aisoc.db.where('audit_log', (a) => a.action === 'ueba.anomaly_ack').length, 1)
    aisoc.ingest.ingest([AUTH_FAIL('carol@corp')], { tenant: 'acme' })
    assert.equal(aisoc.db.get('ueba_anomalies', anomaly.id).status, 'acknowledged', '已确认不复活')
    dispose()
  } finally { rmSafe(dir) }
})

test('UEBA 小时桶：跨小时翻转喂入 hourly_event_count 基线', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'aisoc-ueba3-'))
  try {
    const { aisoc, dispose } = await apply(quietCtx(), tempConfig(dir, { ueba: { anomaly_alerts: false } }))
    // 10 个不同小时各 1 次（9 次翻转喂入 count=1），最后一次停在本小时桶
    const base = Date.now() - 10 * 3600000
    for (let i = 0; i < 10; i++) {
      aisoc.ingest.ingest([{ ...AUTH_OK('dave@corp'), occurred_at: new Date(base + i * 3600000).toISOString() }], { tenant: 'acme' })
    }
    const baselines = aisoc.ueba.baselineOf('dave@corp', { tenantId: 'acme' })
    const hourly = baselines.find((b) => b.feature === 'hourly_event_count')
    assert.ok(hourly, 'hourly_event_count 基线已建立')
    assert.ok(hourly.n >= 9, `翻转喂入次数 ≥9（实际 ${hourly.n}）`)
    assert.equal(hourly.mean, 1, '每小时 1 次 → 基线均值 1')
    dispose()
  } finally { rmSafe(dir) }
})
