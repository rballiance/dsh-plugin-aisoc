import assert from 'node:assert/strict'
import { test } from 'node:test'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { allow, record, viaBreaker, snapshot, _reset } from '../lib/circuit.js'

function rmSafe(dir) {
  try { rmSync(dir, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 }) } catch { /* 回收 */ }
}
const await0 = (ms) => new Promise((r) => setTimeout(r, ms))

test('熔断器三态：连续失败→OPEN→冷却拒绝→半开探测→成功回 CLOSED/失败重回 OPEN', async () => {
  _reset()
  const name = 'probe-svc'
  // ① CLOSED：放行；2 次失败未达阈值仍放行
  assert.equal(allow(name, { threshold: 3, cooldownMs: 50 }), true)
  record(name, false)
  record(name, false)
  assert.equal(allow(name), true)
  // ② 第 3 次失败 → OPEN：拒绝放行
  record(name, false)
  assert.equal(allow(name), false)
  const s1 = snapshot().find((b) => b.name === name)
  assert.equal(s1.state, 'open')
  assert.equal(s1.failures, 3)
  assert.ok(s1.cooldown_remaining_ms > 0, '冷却倒计时可见')
  // ③ 冷却到 → 半开放行单个探测；探测在途其余请求回退
  await await0(60)
  assert.equal(allow(name), true, '冷却到放行首个探测')
  assert.equal(allow(name), false, '探测在途：其余请求回退')
  // ④ 探测成功 → CLOSED 全清零
  record(name, true)
  const s2 = snapshot().find((b) => b.name === name)
  assert.equal(s2.state, 'closed')
  assert.equal(s2.failures, 0)
  // ⑤ 半开探测失败 → 直接重回 OPEN（不等满阈值）
  record(name, false); record(name, false); record(name, false)
  assert.equal(allow(name), false)
  await await0(60)
  assert.equal(allow(name), true)
  record(name, false) // 半开探测失败
  assert.equal(allow(name), false, '半开失败立即重开')
  assert.equal(snapshot().find((b) => b.name === name).state, 'open')
})

test('viaBreaker：主路径失败走 fallback 且计数，OPEN 期零探测（修复不可达时白等超时）', async () => {
  _reset()
  let mainCalls = 0
  const connFail = () => { mainCalls++; throw new Error('conn refused') }
  // 3 次失败 → OPEN（短冷却便于测试半开）
  for (let i = 0; i < 3; i++) assert.equal(await viaBreaker('svc-a', connFail, () => 'fallback', { cooldownMs: 50 }), 'fallback')
  assert.equal(mainCalls, 3, 'OPEN 前主路径被真实调用')
  // OPEN 期：主路径不再被调用（零探测成本）
  assert.equal(await viaBreaker('svc-a', connFail, () => 'fallback'), 'fallback')
  assert.equal(mainCalls, 3, 'OPEN 期主路径零调用')
  // 冷却到：半开探测放行一次主路径；失败重开
  await await0(60)
  assert.equal(await viaBreaker('svc-a', connFail, () => 'fallback'), 'fallback')
  assert.equal(mainCalls, 4, '半开放行单个探测')
  assert.equal(await viaBreaker('svc-a', connFail, () => 'fallback'), 'fallback')
  assert.equal(mainCalls, 4, '重开后继续零探测')
})

test('集成：searchIntel 回退进程内 + 熔断计数 + health.circuits 暴露（mock 引擎故障）', async () => {
  _reset()
  const { apply } = await import('../index.js')
  const dir = mkdtempSync(join(tmpdir(), 'aisoc-circuit-'))
  try {
    const { aisoc } = await apply({ logger: { info() {}, warn() {}, error() {} } }, {
      storage: { driver: 'json', path: join(dir, 'db') },
      intel: { enabled: true },
    })
    aisoc.db.insert('iocs', { id: 'ioc1', ioc_value: 'evil.example', ioc_type: 'domain', threat_actor: null, campaign: null, source: 'test', created_at: new Date().toISOString() })
    // mock 引擎故障（不依赖真实端口状态）：模拟 OpenSearch 连接失败
    let engineCalls = 0
    aisoc.infra.searchIocs = () => { engineCalls++; throw new Error('conn refused') }

    for (let i = 0; i < 4; i++) {
      const r = await aisoc.intel.searchIntel('evil')
      assert.equal(r.source, 'in-process', `第 ${i + 1} 次回退进程内（source 诚实标注）`)
      assert.equal(r.total, 1)
    }
    assert.equal(engineCalls, 3, '第 4 次 OPEN 零探测')
    const os = snapshot().find((b) => b.name === 'opensearch')
    assert.equal(os.state, 'open', `OpenSearch 熔断开启（${os.failures} 连续失败）`)
    // OPEN 期检索仍正确（进程内兜底，无感）
    const r2 = await aisoc.intel.searchIntel('EVIL.EXAMPLE')
    assert.equal(r2.source, 'in-process')
    assert.equal(r2.items[0].ioc_value, 'evil.example', '大小写不敏感精确命中')

    // health 快照含 circuits
    const { healthSnapshot } = await import('../lib/health.js')
    const h = healthSnapshot(aisoc, {})
    assert.ok(Array.isArray(h.circuits), 'health.circuits 数组')
    assert.ok(h.circuits.some((c) => c.name === 'opensearch' && c.state === 'open'))
  } finally {
    rmSafe(dir)
  }
})
