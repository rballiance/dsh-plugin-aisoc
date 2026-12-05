import assert from 'node:assert/strict'
import { test } from 'node:test'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { apply } from '../index.js'
import { createBus, createScheduler } from '../lib/adapter.js'

function mockCtx() {
  const handlers = {}
  return {
    logger: { info() {}, warn() {}, error() {} },
    on(event, fn) { (handlers[event] ??= []).push(fn) },
    emit(event, payload) { (handlers[`emit:${event}`] ??= []).push(payload) },
    handlers,
  }
}

test('apply：非法配置拒绝加载', async () => {
  await assert.rejects(apply(mockCtx(), { timeout: 1 }), /配置校验失败/)
})

test('apply：合法配置装配 db 并挂 ctx.aisoc；dispose 关闭', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'aisoc-apply-'))
  try {
    const ctx = mockCtx()
    const config = { storage: { driver: 'json', path: join(dir, 'db') } }
    const { aisoc, dispose } = await apply(ctx, config)

    assert.ok(ctx.aisoc === aisoc)
    assert.ok(aisoc.db, 'db Service 已装配')
    assert.equal(aisoc.db.count('events'), 0)
    assert.equal(aisoc.bus.kind, 'host') // mock ctx 有 emit/on → 走宿主事件总线

    // dispose 经 ctx.on('dispose') 注册；手动触发验证全停
    aisoc.db.insert('alerts', { id: 'a1', title: 'x' })
    // KEV 轮询 + playbook 审批时钟 + escalate 认领时钟 + retention 清扫 + UEBA 基线清扫（v8）
    // + 2 个带定时的假设包（HNT-LOGIN-CADENCE-DRIFT / HNT-SVC-ACCOUNT-DRIFT，v8）
    assert.equal(aisoc.scheduler.size(), 7)
    for (const fn of ctx.handlers.dispose ?? []) fn()
    assert.equal(aisoc.db.driver.closed, true, 'dispose 后存储已关闭')
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('apply：cordis 契约——resolve 值必须是 disposer 函数（对象会抛 Invalid effect）', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'aisoc-apply-contract-'))
  try {
    const ctx = mockCtx()
    const config = { storage: { driver: 'json', path: join(dir, 'db') } }
    const returned = await apply(ctx, config)

    // cordis _execute 只接受：函数（收集为 disposer）/ null / undefined；
    // 对象会被 safeCollect 拒绝（"Invalid effect"）
    assert.equal(typeof returned, 'function', 'resolve 值必须是函数')
    // 函数属性保持测试与内部消费形态 {aisoc, dispose} 兼容
    assert.ok(returned.aisoc?.db, 'aisoc 挂在函数属性上')
    assert.equal(typeof returned.dispose, 'function', 'dispose 挂在函数属性上')

    returned.aisoc.db.insert('alerts', { id: 'c1', title: 'x' })
    returned() // cordis 收集的 disposer 直接调用 → 全停清理
    assert.equal(returned.aisoc.db.driver.closed, true, '调用返回的 disposer 后存储已关闭')
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('事件总线兜底实现：emit/on 互通', () => {
  const bus = createBus({})
  const got = []
  bus.on('aisoc/alert-fused', (p) => got.push(p))
  bus.emit('aisoc/alert-fused', { alert: 'a1' })
  assert.deepEqual(got, [{ alert: 'a1' }])
})

test('调度器兜底实现：stopAll 全停', (t) => {
  const bus = createBus({})
  let n = 0
  const sched = createScheduler({ bus })
  const handle = sched.every(10, () => n++)
  assert.equal(sched.size(), 1)
  handle.cancel()
  assert.equal(sched.size(), 0)
  const before = n
  return new Promise((r) => setTimeout(() => { assert.equal(n, before); r() }, 30))
})
