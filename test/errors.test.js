import assert from 'node:assert/strict'
import { test } from 'node:test'
import { mapError, AisocError, timeoutError, unreachableError } from '../lib/errors.js'

test('状态码映射：401/404/429/400/5xx', () => {
  assert.equal(mapError(401).code, 'AISOC_AUTH_FAILED')
  assert.equal(mapError(403).code, 'AISOC_AUTH_FAILED')
  assert.equal(mapError(404).code, 'AISOC_NOT_FOUND')
  assert.equal(mapError(429).retryable, true)
  assert.equal(mapError(400).code, 'AISOC_BAD_REQUEST')
  assert.equal(mapError(500).code, 'AISOC_SERVER_ERROR')
  assert.equal(mapError(503).code, 'AISOC_SERVER_ERROR')
})

test('未知状态归入 SERVER_ERROR 而不是崩', () => {
  assert.equal(mapError(599).code, 'AISOC_SERVER_ERROR')
})

test('detail 透出为 message，hint 来自码表', () => {
  const e = mapError(404, { detail: 'no such alert' })
  assert.equal(e.message, 'no such alert')
  assert.match(e.hint, /list/)
})

test('超时/不可达错误可构造且 retryable', () => {
  assert.equal(timeoutError(50).retryable, true)
  const e = unreachableError({ code: 'ECONNREFUSED' })
  assert.equal(e.code, 'AISOC_UNREACHABLE')
  assert.match(e.message, /ECONNREFUSED/)
})

test('未知 code 兜底为 SERVER_ERROR', () => {
  const e = new AisocError('NOPE', 'x')
  assert.equal(e.code, 'AISOC_SERVER_ERROR')
})
