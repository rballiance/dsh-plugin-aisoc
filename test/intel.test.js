import assert from 'node:assert/strict'
import { test } from 'node:test'
import { createServer } from 'node:http'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { apply } from '../index.js'
import { RETRO_RULE } from '../lib/services/intel.js'

function rmSafe(dir) {
  try { rmSync(dir, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 }) } catch { /* 回收 */ }
}
function quietCtx() {
  return { logger: { info() {}, warn() {}, error() {} } }
}
function tempConfig(dir, extra = {}) {
  return { storage: { driver: 'json', path: join(dir, 'db') }, ...extra }
}

test('IOC：upsert 去重、CSV 导入、enrich 未命中明确 NOT_FOUND', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'aisoc-intel-'))
  try {
    const { aisoc } = await apply(quietCtx(), tempConfig(dir))
    aisoc.intel.upsertIoc({ ioc_type: 'ip', ioc_value: '203.0.113.9', confidence: 0.6 })
    aisoc.intel.upsertIoc({ ioc_type: 'ip', ioc_value: '203.0.113.9', confidence: 0.9 }) // 更新置信度
    const list = aisoc.intel.listIocs()
    assert.equal(list.length, 1)
    assert.equal(list[0].confidence, 0.9)

    const csv = '# 注释行\nip,198.51.100.7,0.95\ndomain,bad.example\n坏行\n'
    const res = aisoc.intel.importCsv(csv)
    assert.equal(res.accepted, 2)
    assert.equal(res.rejected.length, 1)
    assert.equal(aisoc.intel.listIocs({ limit: 100 }).length, 3)

    const hit = aisoc.intel.enrich('198.51.100.7')
    assert.equal(hit.found, true)
    assert.throws(() => aisoc.intel.enrich('10.0.0.1'), (e) => e.code === 'AISOC_NOT_FOUND')
  } finally {
    rmSafe(dir)
  }
})

test('KEV 轮询：解析 vulnerabilities 并入库（本地 HTTP 模拟）', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'aisoc-kev-'))
  const server = createServer((req, res) => {
    res.setHeader('content-type', 'application/json')
    res.end(JSON.stringify({ vulnerabilities: [{ cveID: 'CVE-2026-1234' }, { cveID: 'CVE-2026-5678' }, {}] }))
  })
  await new Promise((r) => server.listen(0, '127.0.0.1', r))
  try {
    const { aisoc } = await apply(quietCtx(), tempConfig(dir))
    const out = await aisoc.intel.pollKev(`http://127.0.0.1:${server.address().port}/kev.json`)
    assert.equal(out.accepted, 2) // 空 cveID 跳过
    assert.ok(aisoc.intel.listIocs().every((i) => i.source === 'cisa-kev'))
    server.closeAllConnections?.()
    server.close()
  } finally {
    rmSafe(dir)
  }
})

test('retro 扫描：历史事件命中 IOC 产 retro 告警并去重', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'aisoc-retro-'))
  try {
    const { aisoc } = await apply(quietCtx(), tempConfig(dir, { detect: { enabled: false } })) // 排除规则干扰
    // 先落一条历史事件（低严重度，不满足提升条件）
    aisoc.ingest.ingest([
      { action: 'http.request', severity: 'low', actor: { kind: 'user', id: 'mallory' }, raw: { actor: { id: 'mallory' }, dst: '203.0.113.9' } },
      { action: 'http.request', severity: 'low', actor: { kind: 'user', id: 'alice' }, raw: { actor: { id: 'alice' }, dst: '10.1.1.1' } },
    ])
    aisoc.intel.upsertIoc({ ioc_type: 'ip', ioc_value: '203.0.113.9' })

    const sweep = aisoc.intel.retroSweep()
    assert.equal(sweep.scanned, 2)
    assert.equal(sweep.retro_alerts, 1)
    const alert = aisoc.db.get('alerts', sweep.alert_ids[0])
    assert.equal(alert.rule_id, RETRO_RULE.id)
    assert.equal(alert.entity, 'mallory')

    // 再扫一次：dedup 不重复产告警
    const again = aisoc.intel.retroSweep()
    assert.equal(again.retro_alerts, 0)
  } finally {
    rmSafe(dir)
  }
})
