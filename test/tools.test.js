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
  return { logger: { info() {}, warn() {}, error() {} } }
}
function tempConfig(dir, extra = {}) {
  return { storage: { driver: 'json', path: join(dir, 'db') }, ...extra }
}

test('工具注册：fallback 模式挂 aisoc.tools，统一 {ok,data|error} 包装', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'aisoc-tools-'))
  try {
    const { aisoc } = await apply(quietCtx(), tempConfig(dir))
    assert.equal(aisoc.toolsMeta.mode, 'fallback')
    assert.ok(aisoc.toolsMeta.count >= 15, 'P2 工具面 >= 15 个')
    assert.ok(aisoc.tools.aisoc_list_alerts.execute)

    const good = await aisoc.tools.aisoc_list_alerts.execute({ status: 'open' })
    assert.equal(good.ok, true)
    assert.ok('items' in good.data)

    const bad = await aisoc.tools.aisoc_get_alert_detail.execute({ id: 'nope' })
    assert.equal(bad.ok, false)
    assert.equal(bad.error.code, 'AISOC_NOT_FOUND')
    assert.ok(bad.error.hint, '错误必须带 hint')
    assert.equal(JSON.stringify(bad).includes('stack'), false, '不泄漏栈')
  } finally {
    rmSafe(dir)
  }
})

test('工具全流程：演示数据 → 告警/事件簇/工单/备注/检索/富化', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'aisoc-flow-'))
  try {
    const { aisoc } = await apply(quietCtx(), tempConfig(dir))
    const t = aisoc.tools

    const demo = await t.aisoc_load_demo_data.execute({})
    assert.equal(demo.ok, true)
    assert.equal(demo.data.attack_accepted, 6)
    assert.equal(demo.data.benign_accepted, 2)

    const alerts = await t.aisoc_list_alerts.execute({ status: 'open' })
    // 6 场景各一条 + R-CRED-DUMP-LSASS（v8 内容包在 hacktool 场景上的重叠触发，tactic 不同独立成簇）
    assert.equal(alerts.data.total, 7, '告警数与 replay.test.js 黄金集口径一致')

    const detail = await t.aisoc_get_alert_detail.execute({ id: alerts.data.items[0].id })
    assert.equal(detail.ok, true)
    assert.ok(detail.data.correlation_key)

    const incs = await t.aisoc_list_incidents.execute({})
    assert.equal(incs.data.total, 7)

    const ticket = await t.aisoc_create_ticket.execute({ title: '跟进', alert_id: alerts.data.items[0].id })
    assert.equal(ticket.data.status, 'open')
    const upd = await t.aisoc_update_ticket.execute({ id: ticket.data.id, status: 'resolved', note: '已处置' })
    assert.equal(upd.data.status, 'resolved')
    await assert.doesNotReject(() => t.aisoc_update_ticket.execute({ id: ticket.data.id, status: 'bogus' }).then((r) => {
      assert.equal(r.ok, false)
      assert.equal(r.error.code, 'AISOC_BAD_REQUEST')
    }))

    const note = await t.aisoc_add_judge_note.execute({ alert_id: alerts.data.items[0].id, note: '确认为演练' })
    assert.equal(note.data.noted, true)

    const found = await t.aisoc_search_events.execute({ action: 'dns.resolve', tenant: undefined })
    assert.equal(found.data.total, 1)

    const ioc = await t.aisoc_enrich_ioc.execute({ value: 'no-such-ioc' })
    assert.equal(ioc.ok, false)
    assert.equal(ioc.error.code, 'AISOC_NOT_FOUND')
  } finally {
    rmSafe(dir)
  }
})

test('禁用 Service：工具诚实返回 AISOC_DISABLED，不伪装成功', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'aisoc-dis-'))
  try {
    const { aisoc } = await apply(quietCtx(), tempConfig(dir, {
      ingest: { enabled: false }, detect: { enabled: false }, intel: { enabled: false },
    }))
    const r = await aisoc.tools.aisoc_ingest_events.execute({ events: [{ action: 'x' }] })
    assert.equal(r.ok, false)
    assert.equal(r.error.code, 'AISOC_DISABLED')
    const q = await aisoc.tools.aisoc_list_iocs.execute({})
    assert.equal(q.error.code, 'AISOC_DISABLED')
  } finally {
    rmSafe(dir)
  }
})

test('宿主 ctx.tools.define 存在时走 host 注册', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'aisoc-host-'))
  try {
    const registered = []
    const ctx = quietCtx()
    ctx.tools = { define: (d) => registered.push(d.name) }
    const { aisoc } = await apply(ctx, tempConfig(dir))
    assert.equal(aisoc.toolsMeta.mode, 'host')
    assert.ok(registered.includes('aisoc_list_alerts'))
  } finally {
    rmSafe(dir)
  }
})
