import assert from 'node:assert/strict'
import { test } from 'node:test'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { apply } from '../index.js'

function rmSafe(dir) {
  try { rmSync(dir, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 }) } catch { /* 回收 */ }
}

function mkApp(dir, intel = {}) {
  return apply({ logger: { info() {}, warn() {}, error() {} } }, { storage: { driver: 'json', path: join(dir, 'db') }, detect: { enabled: true }, intel })
}

test('富集：本地命中优先（不触外部）；无外部源时 NOT_FOUND 带配置指引；类型识别拒绝', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'aisoc-enrich-'))
  try {
    const { aisoc } = await mkApp(dir)
    aisoc.intel.upsertIoc({ ioc_type: 'ip', ioc_value: '185.220.101.1', confidence: 80, source: 'manual', note: 'KEV C2' })
    const local = await aisoc.intel.enrichIoc('185.220.101.1')
    assert.equal(local.found, true)
    assert.equal(local.source, 'local')
    assert.equal(local.matches.length, 1)

    // 未配置外部源：诚实 NOT_FOUND + 配置指引
    await assert.rejects(() => aisoc.intel.enrichIoc('8.8.8.8'), /未配置外部富集源/)
    // 无法识别类型
    await assert.rejects(() => aisoc.intel.enrichIoc('这不是IOC'), /无法识别类型/)
    // 同步 enrich 保持原语义（playbook 依赖）
    assert.throws(() => aisoc.intel.enrich('8.8.8.8'), /不在本地情报库/)
  } finally { rmSafe(dir) }
})

test('富集：外部 fan-out（mock fetch）——AbuseIPDB + VirusTotal 并行、缓存命中、审计留痕', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'aisoc-enrich2-'))
  const { aisoc } = await mkApp(dir, { abuseipdb_api_key: 'test-abuse-key', virustotal_api_key: 'test-vt-key' })
  let abuseCalls = 0
  let vtCalls = 0
  t.mock.method(globalThis, 'fetch', async (url) => {
    const u = String(url)
    if (u.includes('api.abuseipdb.com')) {
      abuseCalls++
      assert.ok(u.includes('ipAddress=1.2.3.4'))
      return new Response(JSON.stringify({ data: { abuseConfidenceScore: 95, totalReports: 42, countryCode: 'RU', isp: 'EvilHost', lastReportedAt: '2026-11-01T00:00:00Z' } }), { status: 200 })
    }
    if (u.includes('www.virustotal.com')) {
      vtCalls++
      if (u.includes('/ip_addresses/')) assert.ok(u.includes('/ip_addresses/1.2.3.4'))
      if (u.includes('/files/')) assert.ok(u.endsWith('/files/' + 'a'.repeat(64)))
      return new Response(JSON.stringify({ data: { attributes: { last_analysis_stats: { malicious: 12, suspicious: 3, harmless: 1, undetected: 20 }, reputation: -80, as_owner: 'EVIL-NET' } } }), { status: 200 })
    }
    throw new Error(`unexpected url ${u}`)
  })
  try {
    const r = await aisoc.intel.enrichIoc('1.2.3.4')
    assert.equal(r.found, true)
    assert.equal(r.kind, 'ip')
    assert.equal(r.source, 'abuseipdb+virustotal')
    assert.equal(r.external.length, 2)
    assert.equal(r.external[0].abuse_confidence, 95)
    assert.equal(r.external[1].malicious, 12)
    assert.equal(abuseCalls, 1)
    assert.equal(vtCalls, 1)
    // 缓存：第二次不再外呼
    const r2 = await aisoc.intel.enrichIoc('1.2.3.4')
    assert.equal(r2.cached, true)
    assert.equal(abuseCalls, 1, 'TTL 缓存命中')
    // 审计留痕
    assert.ok(aisoc.db.where('audit_log', (a) => a.action === 'ioc.enrich').length >= 1)
    // hash 类型只走 VT
    const rh = await aisoc.intel.enrichIoc('a'.repeat(64))
    assert.equal(rh.kind, 'hash')
    assert.equal(rh.source, 'virustotal', 'AbuseIPDB 仅 IP')
  } finally {
    t.mock.restoreAll?.()
    rmSafe(dir)
  }
})

test('富集：外部源失败 → 熔断计数 + AISOC_UPSTREAM_FAILED（不编造结果）', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'aisoc-enrich3-'))
  const { aisoc } = await mkApp(dir, { abuseipdb_api_key: 'k' })
  t.mock.method(globalThis, 'fetch', async () => new Response('boom', { status: 503 }))
  try {
    await assert.rejects(() => aisoc.intel.enrichIoc('9.9.9.9'), /外部源全部不可用/)
  } finally {
    t.mock.restoreAll?.()
    rmSafe(dir)
  }
})
