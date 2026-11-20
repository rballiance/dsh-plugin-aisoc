// 规则试运行（FEAT-125）测试：dryRun 是纯只读回放——不落告警、不写窗口状态、不进规则库，
// 窗口规则用内存桶模拟线上聚合语义。断言一律相对化（starter 规则会在摄取链真实触发，
// 其告警/窗口状态与本测试的 DRAFT 规则无关）。
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { apply } from '../index.js'

function rmSafe(dir) {
  try { rmSync(dir, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 }) } catch { /* 回收 */ }
}
function tempConfig(dir) {
  return { storage: { driver: 'json', path: join(dir, 'db') } }
}
function quietCtx() {
  return { logger: { info() {}, warn() {}, error() {} } }
}
const mkEv = (actor, action, severity, ts, extra = {}) => ({
  action, severity, occurred_at: new Date(ts).toISOString(),
  raw: { actor: { id: actor }, ...extra.raw }, connector_type: 'test', ...extra,
})

test('dry-run：单事件规则回放——计数/样本/去重语义/时间窗过滤/零副作用', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'aisoc-dry1-'))
  try {
    const { aisoc } = await apply(quietCtx(), tempConfig(dir))
    const now = Date.now()
    const r = aisoc.ingest.ingest([
      mkEv('alice', 'storage.object.download', 'high', now - 3600e3),
      mkEv('alice', 'storage.object.download', 'high', now - 1800e3),
      mkEv('bob', 'storage.object.download', 'high', now - 900e3),
      mkEv('alice', 'vm.instance.start', 'high', now - 600e3),        // 不匹配规则
      mkEv('alice', 'storage.object.download', 'high', now - 48 * 3600e3), // 48h 前：24h 回放窗之外
    ], { tenant: 't1' })
    assert.equal(r.accepted, 5)

    const out = aisoc.detect.dryRun(
      { id: 'DRAFT-X', name: '草稿规则', severity: 'high', match: { action: 'storage.object.download' } },
      { hours: 24, limit: 10 },
    )
    assert.equal(out.scanned, 4, '48h 前事件不计入 24h 窗')
    assert.equal(out.matched, 3, '三条下载事件命中')
    assert.equal(out.would_alert, 2, 'alice/bob 两实体各一条（同实体同天去重）')
    assert.equal(out.samples.length, 3)
    assert.ok(out.samples.every((s) => s.action === 'storage.object.download' && s.entity))
    assert.equal(out.by_source[0].source, 'test')
    assert.equal(out.top_entities[0].count, 2)
    assert.equal(out.note, null, '单事件规则无窗口备注')

    // 零副作用：不落告警、不进规则库；试运行自身留痕审计
    assert.equal(aisoc.db.where('alerts', (a) => a.rule_id === 'DRAFT-X').length, 0)
    assert.equal(aisoc.detect.listRules().some((x) => x.id === 'DRAFT-X'), false)
    assert.ok(aisoc.db.all('audit_log').some((a) => a.action === 'rule.dry_run' && a.resource_id === 'DRAFT-X'
      && a.changes.matched === 3 && a.changes.would_alert === 2))
  } finally {
    rmSafe(dir)
  }
})

test('dry-run：窗口规则内存模拟——达阈值才命中、不写 window_state', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'aisoc-dry2-'))
  try {
    const { aisoc } = await apply(quietCtx(), tempConfig(dir))
    const now = Date.now()
    // 最早一条窗口外（-60min），随后 5 分钟内连续 5 条（升序回放后第 5 条达阈值）
    const events = [mkEv('bruter', 'auth.login', 'low', now - 3600e3, { outcome: 'failure' })]
    for (let i = 1; i <= 5; i++) events.push(mkEv('bruter', 'auth.login', 'low', now - (6 - i) * 30e3, { outcome: 'failure' }))
    aisoc.ingest.ingest(events, { tenant: 't2' })

    const out = aisoc.detect.dryRun({
      id: 'DRAFT-W', name: '窗口草稿', severity: 'high',
      match: { action: 'auth.login', window: { count: 5, within_ms: 300000 } },
    }, { hours: 24 })
    assert.equal(out.matched, 1, '窗口内第 5 条事件才命中')
    assert.equal(out.would_alert, 1)
    assert.ok(out.note.includes('窗口'), '窗口规则附模拟语义备注')
    assert.equal(aisoc.db.all('window_state').every((w) => w.rule_id !== 'DRAFT-W'), true,
      '内存模拟不落聚合状态（starter 窗口规则的键与草稿无关）')
  } finally {
    rmSafe(dir)
  }
})

test('dry-run：非法草稿拒绝（缺字段 / window 声明非法 / hours 边界钳制）', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'aisoc-dry3-'))
  try {
    const { aisoc } = await apply(quietCtx(), tempConfig(dir))
    assert.throws(() => aisoc.detect.dryRun({ id: 'X', name: 'x', severity: 'high' }), /缺少字段/)
    assert.throws(() => aisoc.detect.dryRun({ id: 'X', name: 'x', severity: 'high', match: { window: { count: 1, within_ms: 0 } } }), /window/)
    // hours=0 → 钳到 1h（不抛）；hours=99999 → 钳到 720h
    const out = aisoc.detect.dryRun({ id: 'X', name: 'x', severity: 'high', match: { action: 'never.matches' } }, { hours: 0 })
    assert.equal(out.hours, 1)
    assert.equal(aisoc.detect.dryRun({ id: 'X', name: 'x', severity: 'high', match: {} }, { hours: 99999 }).hours, 720)
  } finally {
    rmSafe(dir)
  }
})
