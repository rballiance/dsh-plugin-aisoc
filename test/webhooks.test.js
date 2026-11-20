import assert from 'node:assert/strict'
import { test } from 'node:test'
import { createHmac } from 'node:crypto'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createServer } from 'node:http'
import { createService, sign } from '../lib/webhooks.js'

function rmSafe(dir) {
  try { rmSync(dir, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 }) } catch { /* 回收 */ }
}

/** 收集请求的 one-shot HTTP server（defaultPort=0 随机端口） */
function collectServer(handler) {
  const hits = []
  const srv = createServer((req, res) => {
    let raw = ''
    req.on('data', (c) => { raw += c })
    req.on('end', () => { hits.push({ headers: req.headers, raw, url: req.url }); handler ? handler(req, res, raw) : res.writeHead(200).end() })
  })
  return new Promise((resolve) => srv.listen(0, '127.0.0.1', () => resolve({ srv, hits, port: srv.address().port })))
}

/** 最小 aisoc 桩：bus.on 收集订阅，db.appendAudit 进数组 */
function stubAisoc() {
  const subs = []
  const audits = []
  return { bus: { on: (ev, fn) => subs.push({ ev, fn }) }, db: { appendAudit: (a) => audits.push(a) }, subs, audits, emit(ev, payload) { for (const s of subs) if (s.ev === ev) s.fn(payload) } }
}

test('签名 webhook：HMAC 签名可校验、事件头/载荷形状、事件过滤、secret 不回显', async () => {
  const SECRET = 'whsec_test_123'
  const { srv, hits, port } = await collectServer()
  const aisoc = stubAisoc()
  const svc = createService({}, { notifier: { webhooks: [{ name: 'soc-sink', url: `http://127.0.0.1:${port}/hook`, secret: SECRET, events: ['alert-detected'] }] } }, aisoc)

  // 订阅清单：url 可见、secret 永不回显
  const subs = svc.listSubscriptions()
  assert.equal(subs.length, 1)
  assert.equal(subs[0].secret, '***')
  assert.ok(subs[0].url.includes('/hook'))

  // 订阅了 alert-detected，未订阅 alert-fused
  aisoc.emit('aisoc/alert-detected', { id: 'al_1', entity: 'alice@corp' })
  aisoc.emit('aisoc/alert-fused', { incident_id: 'inc_1' })
  await new Promise((r) => setTimeout(r, 100))
  assert.equal(hits.length, 1, '未订阅事件不推送')

  // 签名校验：sha256=HMAC(secret, `${ts}.${rawBody}`)——校验端标准算法复算
  const hit = hits[0]
  const ts = hit.headers['x-aisoc-timestamp']
  assert.equal(hit.headers['x-aisoc-event'], 'alert-detected')
  assert.equal(hit.headers['x-aisoc-signature'], sign(SECRET, ts, hit.raw))
  assert.equal(hit.headers['x-aisoc-signature'], `sha256=${createHmac('sha256', SECRET).update(`${ts}.${hit.raw}`).digest('hex')}`, '与 GitHub webhook 同构复算一致')
  const body = JSON.parse(hit.raw)
  assert.equal(body.event, 'alert-detected')
  assert.deepEqual(body.data, { id: 'al_1', entity: 'alice@corp' })
  assert.ok(body.idempotency_key.startsWith('wh_'))
  // 篡改 body → 签名不匹配（防伪造的底线语义）
  assert.notEqual(sign(SECRET, ts, hit.raw + 'x'), hit.headers['x-aisoc-signature'])
  assert.equal(svc.stats.sent, 1)
  assert.equal(svc.stats.delivered, 1)
  srv.close()
})

test('失败重试与审计留痕：5xx 重试 1 次后终态失败 → audit_log webhooks.delivery.failed', async () => {
  const { srv, hits, port } = await collectServer((req, res) => { res.writeHead(500).end('boom') })
  const aisoc = stubAisoc()
  const svc = createService({}, { notifier: { webhooks: [{ url: `http://127.0.0.1:${port}/sink`, secret: 's1' }] } }, aisoc)
  aisoc.emit('aisoc/alert-fused', { incident_id: 'inc_9' })
  await new Promise((r) => setTimeout(r, 2600)) // 退避 2s + 重试窗口
  assert.equal(hits.length, 2, '首投 + 1 次重试')
  assert.equal(svc.stats.failed, 1)
  const a = aisoc.audits.find((x) => x.action === 'webhooks.delivery.failed')
  assert.ok(a, '终态失败进审计留痕')
  assert.equal(a.changes.event, 'alert-fused')
  assert.equal(a.changes.attempts, 2)
  assert.ok(a.changes.error.includes('500'))
  srv.close()
})

test('装载校验：缺 secret / 缺 url 的订阅整体拒绝（fail fast）+ 默认事件集', async () => {
  const aisoc = stubAisoc()
  assert.throws(() => createService({}, { notifier: { webhooks: [{ url: 'http://x', secret: '' }] } }, aisoc), /缺 secret/, '无签名不装载——防伪造底线')
  assert.throws(() => createService({}, { notifier: { webhooks: [{ secret: 's' }] } }, aisoc), /缺 url/)
  // 无 events 字段 → 默认 alert-detected + alert-fused
  createService({}, { notifier: { webhooks: [{ url: 'http://127.0.0.1:9/x', secret: 's' }] } }, aisoc)
  assert.deepEqual(aisoc.subs.map((s) => s.ev).sort(), ['aisoc/alert-detected', 'aisoc/alert-fused'])
})

test('集成：apply 装配链（webhooks 订阅生效 + health.services 含 webhooks）', async () => {
  const { apply } = await import('../index.js')
  const dir = mkdtempSync(join(tmpdir(), 'aisoc-wh-'))
  const { srv, hits, port } = await collectServer()
  try {
    const { aisoc } = await apply({ logger: { info() {}, warn() {}, error() {} } }, {
      storage: { driver: 'json', path: join(dir, 'db') },
      ingest: { enabled: true },
      detect: { enabled: true },
      notifier: { webhooks: [{ url: `http://127.0.0.1:${port}/e`, secret: 'whsec_e2e', events: ['alert-detected'] }] },
    })
    assert.ok(aisoc.webhooks, 'webhooks service 装配')
    // 真实链路：ingest → detect 命中 → alert-detected → webhook 收到签名推送
    aisoc.ingest.ingest([{ action: 'audit.log.clear', outcome: 'success', severity: 'critical', occurred_at: new Date().toISOString(), actor: { kind: 'user', id: 'mallory@corp' }, raw: { actor: { id: 'mallory@corp' } } }])
    await new Promise((r) => setTimeout(r, 150))
    assert.equal(hits.length, 1, '真实事件链路一次签名推送')
    assert.equal(hits[0].headers['x-aisoc-signature'], sign('whsec_e2e', hits[0].headers['x-aisoc-timestamp'], hits[0].raw))
    const { healthSnapshot } = await import('../lib/health.js')
    const h = healthSnapshot(aisoc, {})
    assert.equal(h.services.webhooks, true)
  } finally {
    rmSafe(dir)
    srv.close()
  }
})
