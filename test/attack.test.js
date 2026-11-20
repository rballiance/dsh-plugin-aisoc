import assert from 'node:assert/strict'
import { test } from 'node:test'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { apply } from '../index.js'
import { inferTactic, MITRE_TACTICS } from '../lib/attack.js'
import { SCHEMA_VERSION } from '../lib/storage/schema.js'

function rmSafe(dir) {
  try { rmSync(dir, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 }) } catch { /* 回收 */ }
}
function quietCtx() {
  return { logger: { info() {}, warn() {}, error() {} } }
}
function tempConfig(dir, extra = {}) {
  return { storage: { driver: 'json', path: join(dir, 'db') }, ...extra }
}
function baseEvent(over = {}) {
  return { tenant_id: 't1', action: 'x', severity: 'high', occurred_at: '2026-01-01T00:00:00Z', raw: {}, ...over }
}

test('ATT&CK 推断：信号表各桶命中（与 starter-rules 语义镜像）', () => {
  // 精确信号（starter-rules 镜像语义）
  assert.deepEqual(inferTactic(baseEvent({ action: 'audit.log.clear', outcome: 'success' })), { tactic: 'defense-evasion', technique: 'T1070.001', signal: 'audit.log.clear' })
  assert.equal(inferTactic(baseEvent({ action: 'auth.login', outcome: 'failure' })).tactic, 'credential-access') // T1110
  assert.equal(inferTactic(baseEvent({ action: 'iam.role.assume', outcome: 'success' })).technique, 'T1078.004')
  assert.equal(inferTactic(baseEvent({ action: 'storage.object.download', raw: { bytes: 2147483648 } })).tactic, 'exfiltration') // >1GB
  assert.equal(inferTactic(baseEvent({ action: 'dns.resolve', raw: { domain: 'x.example' } })).tactic, 'command-and-control')
  assert.equal(inferTactic(baseEvent({ action: 'process.create', raw: { process: { name: 'mimikatz.exe' } } })).technique, 'T1059')
  // 行为组
  assert.equal(inferTactic(baseEvent({ action: 'auth.login', outcome: 'success', location: 'external' })).tactic, 'initial-access') // T1078
  assert.equal(inferTactic(baseEvent({ action: 'user.create' })).tactic, 'persistence') // T1136
  assert.equal(inferTactic(baseEvent({ action: 'iam.policy.update' })).tactic, 'privilege-escalation') // 前缀 iam.
  assert.equal(inferTactic(baseEvent({ action: 'remote.exec' })).tactic, 'lateral-movement') // T1021
  assert.equal(inferTactic(baseEvent({ action: 'file.encrypt' })).tactic, 'impact') // T1486（勒索）
  assert.equal(inferTactic(baseEvent({ action: 'secret.read' })).tactic, 'credential-access') // T1552
  assert.equal(inferTactic(baseEvent({ action: 'user.list' })).tactic, 'discovery') // T1087
  assert.equal(inferTactic(baseEvent({ action: 'web.probe' })).tactic, 'reconnaissance')
  // 特异性优先：小流量下载不推断 exfiltration（未过 1GB 阈值），落到前缀桶也是 exfiltration 但走 T1567——语义一致
  const small = inferTactic(baseEvent({ action: 'storage.object.download', raw: { bytes: 100 } }))
  assert.equal(small.tactic, 'exfiltration')
  // 未命中：未知 action 且无组匹配
  assert.equal(inferTactic(baseEvent({ action: 'calendar.read' })), null)
  // auth.login success + internal 不落 initial-access（location 条件不满足）
  assert.notEqual(inferTactic(baseEvent({ action: 'auth.login', outcome: 'success' }))?.tactic, 'initial-access')
})

test('告警侧推断链路：规则声明优先 / 未声明动态推断 / tactic_source 诚实标注 / SCHEMA_VERSION 迁移', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'aisoc-atk-'))
  try {
    assert.ok(SCHEMA_VERSION >= 6, 'schema >=v6（alerts.tactic_source 轻迁移；v7 蜜罐+覆盖快照新表）')
    const { aisoc } = await apply(quietCtx(), tempConfig(dir, {}))

    // ① 声明了 mitre 的规则（starter 集）→ tactic_source=rule，推断不覆盖
    const seed = aisoc.ingest.ingest([
      { action: 'audit.log.clear', outcome: 'success', severity: 'critical', actor: { kind: 'user', id: 'ghost@corp' }, raw: { actor: { id: 'ghost@corp' } } },
    ])
    const a1 = aisoc.db.get('alerts', aisoc.detect.onPromotable({ id: seed.ids[0] })[0].alertId)
    assert.equal(a1.tactic, 'defense-evasion')
    assert.equal(a1.tactic_source, 'rule')

    // ② 未声明 mitre 的规则 → 行为推断落桶 + tactic_source=inferred
    const res = aisoc.detect.loadRules([{ id: 'R-NO-MITRE', name: '无标注规则', severity: 'high', author: 'test', match: { action: 'auth.login', outcome: 'failure' } }])
    assert.equal(res[0].accepted, true, 'tactic/technique 可选（loadRules 放宽）')
    const seed2 = aisoc.ingest.ingest([
      { action: 'auth.login', outcome: 'failure', severity: 'medium', actor: { kind: 'user', id: 'brute@corp' }, raw: { actor: { id: 'brute@corp' } } },
    ])
    const a2 = aisoc.db.get('alerts', aisoc.detect.onPromotable({ id: seed2.ids[0] }).find((x) => x.alertId !== a1.id)?.alertId ?? aisoc.detect.onPromotable({ id: seed2.ids[0] })[0].alertId)
    assert.equal(a2.tactic, 'credential-access', '行为推断：auth.login failure → credential-access')
    assert.equal(a2.technique, 'T1110')
    assert.equal(a2.tactic_source, 'inferred')

    // ③ 完全无信号的事件 → unknown（诚实缺失而非猜）
    aisoc.detect.loadRules([{ id: 'R-NO-SIGNAL', name: '无信号规则', severity: 'low', author: 'test', match: { action: 'calendar.read' } }])
    const seed3 = aisoc.ingest.ingest([
      { action: 'calendar.read', severity: 'low', actor: { kind: 'user', id: 'calm@corp' }, raw: { actor: { id: 'calm@corp' } } },
    ])
    const r3 = aisoc.detect.onPromotable({ id: seed3.ids[0] })
    const a3 = aisoc.db.get('alerts', r3[0]?.alertId)
    if (a3) {
      assert.equal(a3.tactic, 'unknown')
      assert.equal(a3.tactic_source, 'unknown')
    }

    // ④ 覆盖率语义不变：coverage 统计的是规则声明（未标注规则计入 other_tactics 而非虚构覆盖）
    const { dispatch } = await import('../lib/services/console.js')
    const covRes = await dispatch(aisoc, { endpoint: 'coverage' })
    assert.equal(covRes.status, 200)
    const cov = covRes.payload.data
    assert.ok(cov.tactics.find((t) => t.tactic === 'credential-access').rules >= 1)
    assert.ok(cov.coverage_pct > 0)
    // 审计链完整性（推断不破坏哈希链）
    assert.equal(aisoc.db.verifyAuditChain().ok, true)
  } finally {
    rmSafe(dir)
  }
})
