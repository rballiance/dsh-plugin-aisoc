import assert from 'node:assert/strict'
import { test } from 'node:test'
import { createServer } from 'node:http'
import { buildUrl, parseJsonSafe, createClient } from '../lib/client.js'

function startServer() {
  return new Promise((resolve) => {
    const server = createServer((req, res) => {
      const url = new URL(req.url, 'http://x')
      if (url.pathname === '/json') {
        res.setHeader('content-type', 'application/json')
        res.end(JSON.stringify({ ok: 1 }))
      } else if (url.pathname === '/text') {
        res.setHeader('content-type', 'text/plain')
        res.end('hello, not json')
      } else if (url.pathname === '/err') {
        res.statusCode = 500
        res.setHeader('content-type', 'application/json')
        res.end(JSON.stringify({ detail: 'boom' }))
      } else if (url.pathname === '/slow') {
        setTimeout(() => res.end('{}'), 500)
      } else if (url.pathname === '/echo-auth') {
        res.end(JSON.stringify({ auth: req.headers.authorization ?? null }))
      } else {
        res.statusCode = 404
        res.end('{}')
      }
    })
    server.listen(0, '127.0.0.1', () => resolve(server))
  })
}

test('buildUrl 拼装与 query 编码', () => {
  assert.equal(buildUrl('http://x/api/', '/v1/list', { a: 1, b: 'x y' }), 'http://x/api/v1/list?a=1&b=x+y')
  assert.equal(buildUrl('http://x', 'p'), 'http://x/p')
})

test('parseJsonSafe 非_json 不崩', () => {
  assert.deepEqual(parseJsonSafe('{"a":1}'), { ok: true, value: { a: 1 } })
  assert.equal(parseJsonSafe('<html>').ok, false)
})

test('createClient：JSON/错误/超时/非JSON 四类响应', async () => {
  const server = await startServer()
  const base = `http://127.0.0.1:${server.address().port}`
  const client = createClient({ endpoint: base, token: 'tok-123', timeout: 2000 })
  // 超时用例用短超时客户端（服务端 500ms 才响应）
  const impatient = createClient({ endpoint: base, timeout: 100 })

  const okRes = await client.get('/json')
  assert.equal(okRes.data.ok, 1)

  await assert.rejects(client.get('/err'), (e) => e.code === 'AISOC_SERVER_ERROR' && /boom/.test(e.message))
  await assert.rejects(client.get('/missing'), (e) => e.code === 'AISOC_NOT_FOUND')
  await assert.rejects(impatient.get('/slow'), (e) => e.code === 'AISOC_TIMEOUT')
  // 非 JSON 的 200 响应不抛错（KEV CSV 下载依赖此行为），data 为 undefined
  const textRes = await client.get('/text')
  assert.equal(textRes.data, undefined)
  assert.equal(textRes.text, 'hello, not json')

  server.closeAllConnections?.()
  server.close()
})

test('createClient：携带 Bearer；错误对象不携带请求头', async () => {
  const server = await startServer()
  const base = `http://127.0.0.1:${server.address().port}`
  const client = createClient({ endpoint: base, token: 'tok-123', timeout: 2000 })
  const { data } = await client.get('/echo-auth')
  assert.equal(data.auth, 'Bearer tok-123')

  let caught
  try { await client.get('/err') } catch (e) { caught = JSON.stringify(e) }
  assert.ok(!caught.includes('tok-123'), '错误序列化不得包含 token')

  assert.throws(() => createClient({ endpoint: 'not-a-url' }), /endpoint/)
  server.closeAllConnections?.()
  server.close()
})
