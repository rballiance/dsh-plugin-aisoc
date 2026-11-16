import assert from 'node:assert/strict'
import { test } from 'node:test'
import { validateConfig, secretPaths } from '../lib/schema.js'

test('默认值填充：空配置得到合法默认', () => {
  const r = validateConfig(undefined)
  assert.equal(r.ok, true, r.errors?.join(';'))
  assert.equal(r.config.timeout, 10000)
  assert.equal(r.config.rate_limit.max, 10)
  assert.equal(r.config.playbook.auto, false) // 三开关默认关（安全语义）
  assert.equal(r.config.actions.autonomy.destructive, false)
  assert.deepEqual(r.config.escalate.ladder_ms, [1800000, 3600000, 14400000])
})

test('非法配置拒绝：timeout 越界', () => {
  const r = validateConfig({ timeout: 10 })
  assert.equal(r.ok, false)
  assert.ok(r.errors.some((e) => e.includes('timeout')))
})

test('非法配置拒绝：未知配置项', () => {
  const r = validateConfig({ noSuchKey: 1 })
  assert.equal(r.ok, false)
  assert.ok(r.errors.some((e) => e.includes('noSuchKey')))
})

test('非法配置拒绝：类型错误与越界数组元素', () => {
  assert.equal(validateConfig({ rate_limit: { max: 'x' } }).ok, false)
  const r = validateConfig({ escalate: { ladder_ms: [-1] } })
  assert.equal(r.ok, false)
  assert.ok(r.errors.some((e) => e.includes('ladder_ms')))
})

test('敏感字段已登记（供脱敏与测试）', () => {
  const paths = secretPaths()
  assert.ok(paths.includes('ingest.ingest_token'))
  assert.ok(paths.includes('triage.fallback_api_key'))
})
