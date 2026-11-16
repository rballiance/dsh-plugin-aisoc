import assert from 'node:assert/strict'
import { test } from 'node:test'
import { mask, logSummary } from '../lib/mask.js'

test('嵌套对象中的 token/authorization 被掩码', () => {
  const out = mask({
    headers: { Authorization: 'Bearer abc', 'X-Ok': '1' },
    ingest: { ingest_token: 's3cret-value', note: 'plain' },
  })
  assert.equal(out.headers.Authorization, '***')
  assert.equal(out.headers['X-Ok'], '1')
  assert.equal(out.ingest.ingest_token, '***')
  assert.equal(out.ingest.note, 'plain')
})

test('数组形态同样被掩码', () => {
  const out = mask([{ api_key: 'k1' }, { b: 2 }])
  assert.equal(out[0].api_key, '***')
  assert.equal(out[1].b, 2)
})

test('Error 对象被掩码且不带栈', () => {
  const err = new Error('request failed')
  err.headers = { Authorization: 'Bearer x' }
  const out = mask(err)
  assert.equal(out.name, 'Error')
  assert.equal(out.stack, '[stack]')
  assert.equal(out.headers.Authorization, '***')
})

test('长随机串按值掩码（防换名绕过）', () => {
  const out = mask({ looksInnocent: 'a'.repeat(48) })
  assert.equal(out.looksInnocent, '***')
})

test('logSummary 截断超长内容', () => {
  // 含空格的普通文本不会被“长随机串”规则掩码，才会触发长度截断分支
  const s = logSummary({ blob: 'lorem ipsum '.repeat(200) }, 64)
  assert.ok(s.endsWith('[truncated]'))
})
