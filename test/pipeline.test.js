import assert from 'node:assert/strict'
import { test } from 'node:test'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { apply } from '../index.js'

function rmSafe(dir) {
  try {
    rmSync(dir, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 })
  } catch { /* 系统临时目录回收 */ }
}

/** 无 emit/on 的 ctx → 走进程内兜底事件总线（可订阅断言） */
function quietCtx() {
  const lines = []
  return { logger: { info: (...a) => lines.push(a), warn() {}, error() {} }, lines }
}

function tempConfig(dir, extra = {}) {
  return { storage: { driver: 'json', path: join(dir, 'db') }, ...extra }
}

const FUZZY_LOGIN = {
  action: 'auth.login', outcome: 'success', severity: 'high',
  actor: { kind: 'user', id: 'alice@corp' }, location: '另外一个半球',
  raw: { anomaly: 'impossible_travel', actor: { id: 'alice@corp' } },
  source_format: 'vendor',
}

test('主链路：推事件 → 命中 → 告警 → 关联 incident → 事件总线', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'aisoc-pipe-'))
  try {
    const ctx = quietCtx()
    const seen = { raw: [], promotable: [], detected: [], fused: [] }
    // 通过兜底总线订阅，验证端到端事件流
    const { aisoc, dispose } = await apply(ctx, tempConfig(dir))
    aisoc.bus.on('aisoc/event-raw', (p) => seen.raw.push(p))
    aisoc.bus.on('aisoc/event-promotable', (p) => seen.promotable.push(p))
    aisoc.bus.on('aisoc/alert-detected', (p) => seen.detected.push(p))
    aisoc.bus.on('aisoc/alert-fused', (p) => seen.fused.push(p))

    // 1. 推一条 high 事件（会命中 R-AUTH-IMPOSSIBLE-TRAVEL）
    const r1 = aisoc.ingest.ingest([FUZZY_LOGIN], { tenant: 'acme' })
    assert.equal(r1.accepted, 1)
    assert.equal(seen.raw.length, 1)
    assert.equal(seen.promotable.length, 1)
    assert.equal(seen.detected.length, 1, '规则命中产出告警')
    assert.equal(seen.fused.length, 1, '关联产出 incident')

    const alert = aisoc.db.get('alerts', seen.detected[0].id)
    assert.equal(alert.rule_id, 'R-AUTH-IMPOSSIBLE-TRAVEL')
    assert.equal(alert.entity, 'alice@corp')
    assert.equal(alert.status, 'open')
    const incident = aisoc.db.get('incidents', seen.fused[0].incident_id)
    assert.equal(incident.correlation_key, 'acme:alice@corp:credential-access')
    assert.deepEqual(incident.alert_ids, [alert.id])
    assert.equal(aisoc.db.get('alerts', alert.id).incident_id, incident.id, '告警已回链 incident')

    // 2. 同 entity 同 tactic 同日再推一条 → 告警去重 + 进同一 incident
    const r2 = aisoc.ingest.ingest([{ ...FUZZY_LOGIN, raw: { anomaly: 'impossible_travel', actor: { id: 'alice@corp' } } }], { tenant: 'acme' })
    const hits = aisoc.detect.onPromotable({ id: r2.ids[0] })
    assert.equal(hits[0].deduped, true, '同键告警去重')
    assert.equal(aisoc.db.count('alerts'), 1)

    // 3. 不同 tactic 的另一条规则 → 同 entity 新开 incident
    aisoc.ingest.ingest([{ action: 'audit.log.clear', outcome: 'success', severity: 'critical', actor: { kind: 'user', id: 'alice@corp' } }], { tenant: 'acme' })
    const incidents = aisoc.db.all('incidents')
    assert.equal(incidents.length, 2, '不同 tactic 各自成簇')
    assert.ok(incidents.some((i) => i.correlation_key === 'acme:alice@corp:defense-evasion'))

    // 4. low 事件：落库 + raw 事件，但不产告警（不在 PROMOTABLE 也不 vendor）
    const before = aisoc.db.count('alerts')
    aisoc.ingest.ingest([{ action: 'file.read', severity: 'low', actor: { kind: 'user', id: 'bob' } }], { tenant: 'acme' })
    assert.equal(aisoc.db.count('alerts'), before)
    dispose()
  } finally {
    rmSafe(dir)
  }
})

test('摄取鉴权：HTTP 入口无 token 拒绝，token 匹配放行', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'aisoc-auth-'))
  try {
    const { aisoc } = await apply(quietCtx(), tempConfig(dir, { ingest: { ingest_token: 's3cret' } }))
    assert.throws(() => aisoc.ingest.ingest([{ action: 'x' }], { via: 'http' }), /token/)
    assert.throws(() => aisoc.ingest.ingest([{ action: 'x' }], { via: 'http', token: 'wrong' }), /token/)
    const r = aisoc.ingest.ingest([{ action: 'x' }], { via: 'http', token: 's3cret' })
    assert.equal(r.accepted, 1)
    // 本地（Agent 工具）入口无需 token
    assert.equal(aisoc.ingest.ingest([{ action: 'y' }]).accepted, 1)
  } finally {
    rmSafe(dir)
  }
})

test('overlay：抑制必填 reason；开关写审计；审计链仍完整', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'aisoc-ovl-'))
  try {
    const { aisoc, dispose } = await apply(quietCtx(), tempConfig(dir))
    assert.throws(() => aisoc.detect.suppressRule('R-NET-KNOWN-C2', null, ''), /reason/)

    aisoc.detect.suppressRule('R-AUDIT-LOG-CLEAR', null, '演练窗口，避免噪音')
    const r = aisoc.ingest.ingest([{ action: 'audit.log.clear', outcome: 'success', severity: 'critical', actor: { kind: 'user', id: 'evil' } }])
    const hits = aisoc.detect.onPromotable({ id: r.ids[0] })
    assert.equal(hits.length, 0, '抑制期不产告警')

    aisoc.detect.toggleRule('R-AUDIT-LOG-CLEAR', false, '关闭验证')
    aisoc.detect.suppressRule('R-AUDIT-LOG-CLEAR', null, '解除抑制')
    const stats = aisoc.detect.ruleStats()
    assert.equal(stats['R-AUDIT-LOG-CLEAR'].enabled, false)

    assert.equal(aisoc.db.verifyAuditChain().ok, true, 'overlay 操作全部入审计链')
    assert.ok(aisoc.db.count('audit_log') >= 3)
    dispose()
  } finally {
    rmSafe(dir)
  }
})

test('可裁剪：禁用 detect 后 ingest 正常、链路截断无告警', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'aisoc-cut-'))
  try {
    const { aisoc } = await apply(quietCtx(), tempConfig(dir, { detect: { enabled: false } }))
    assert.ok(!aisoc.detect, 'detect 未装配')
    assert.ok(!aisoc.corr, 'corr 未装配')
    const r = aisoc.ingest.ingest([FUZZY_LOGIN])
    assert.equal(r.accepted, 1)
    assert.equal(aisoc.db.count('alerts'), 0, '无检测引擎 → 无告警')
  } finally {
    rmSafe(dir)
  }
})

test('拒绝近似：缺 action / 非法 severity / 非法 actor_kind 进 rejected 不中断', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'aisoc-rej-'))
  try {
    const { aisoc } = await apply(quietCtx(), tempConfig(dir))
    const r = aisoc.ingest.ingest([
      { severity: 'low' },                       // 缺 action
      { action: 'x', severity: '超危' },          // 非法 severity
      { action: 'x', actor: { kind: 'ufo' } },   // 非法 actor_kind
      { action: 'ok', severity: 'medium' },      // 合法
    ])
    assert.equal(r.accepted, 1)
    assert.equal(r.rejected.length, 3)
    assert.ok(r.rejected.every((x) => x.reason.length > 0))
  } finally {
    rmSafe(dir)
  }
})

test('规则导入：缺字段逐条拒绝并给 reason', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'aisoc-imp-'))
  try {
    const { aisoc } = await apply(quietCtx(), tempConfig(dir))
    const results = aisoc.detect.loadRules([
      { id: 'R-OK', name: 'ok', severity: 'low', tactic: 't', technique: 'T1', match: { action: 'x' } },
      { id: 'R-BAD', name: 'no match' },
    ])
    assert.equal(results[0].accepted, true)
    assert.equal(results[1].accepted, false)
    assert.match(results[1].reason, /match/)
    assert.ok(aisoc.detect.listRules().some((r) => r.id === 'R-OK'))
  } finally {
    rmSafe(dir)
  }
})
