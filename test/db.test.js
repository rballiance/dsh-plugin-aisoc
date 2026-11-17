import assert from 'node:assert/strict'
import { test } from 'node:test'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createService } from '../lib/services/db.js'
import { JsonDriver } from '../lib/storage/json.js'
import { APPEND_ONLY, SCHEMA_VERSION } from '../lib/storage/schema.js'

// Windows 下 SQLite WAL 句柄释放有延迟，清理临时目录容忍 EPERM
function rmSafe(dir) {
  try {
    rmSync(dir, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 })
  } catch { /* 留给系统临时目录回收 */ }
}

function logger() {
  const lines = []
  return { lines, info: (...a) => lines.push(['info', ...a]), warn() {}, error() {} }
}

test('json 驱动：建表/CRUD/重复 id 拒绝', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'aisoc-test-'))
  try {
    const db = await createService({ logger: logger() }, { storage: { driver: 'json', path: join(dir, 'db') } })
    const ev = { id: 'ev_1', tenant_id: 't1', title: 'x', occurred_at: '2026-01-01T00:00:00Z', raw: { a: 1 } }
    db.insert('events', ev)
    assert.equal(db.get('events', 'ev_1').raw.a, 1)
    assert.throws(() => db.insert('events', { id: 'ev_1' }), /duplicate/)
    db.update('events', 'ev_1', { severity: 'high' })
    assert.equal(db.get('events', 'ev_1').severity, 'high')
    assert.equal(db.count('events'), 1)
    assert.equal(db.where('events', (r) => r.severity === 'high').length, 1)
    db.remove('events', 'ev_1')
    assert.equal(db.count('events'), 0)
    db.close()
  } finally {
    rmSafe(dir)
  }
})

test('跨重启持久化：meta/schema 版本 + 数据保留（json + sqlite 双驱动真实落盘）', async () => {
  // node:sqlite 需 Node ≥ 22.5；Node 20 环境仅跑 json 用例（CI 矩阵 20 由 json 覆盖，22/24 双驱动）
  let hasSqlite = true
  try { await import('node:sqlite') } catch { hasSqlite = false }
  const drivers = hasSqlite ? ['json', 'sqlite'] : ['json']
  for (const driver of drivers) {
    const dir = mkdtempSync(join(tmpdir(), 'aisoc-meta-' + driver))
    try {
      const p = join(dir, 'db')
      const db1 = await createService({ logger: logger() }, { storage: { driver, path: p } })
      db1.appendAudit({ action: 'persist.probe', resource: 'events', resource_id: '1' })
      db1.close()
      const db2 = await createService({ logger: logger() }, { storage: { driver, path: p } })
      // meta 表（pk=key）：schema_version 持久化可读，二次启动不重跑"新库"路径
      const ver = db2.get('meta', 'schema_version')
      assert.ok(ver && Number(ver.value) === SCHEMA_VERSION, `${driver}: schema_version 跨重启可读（此前 json 键 undefined 坏数据）`)
      assert.equal(db2.count('audit_log'), 1, `${driver}: 审计数据跨重启保留`)
      assert.equal(db2.verifyAuditChain().ok, true, `${driver}: 跨重启哈希链连续（prev_hash 恢复正确）`)
      db2.close()
    } finally {
      rmSafe(dir)
    }
  }
})

test('追加-only 表：update/remove 双层拒绝', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'aisoc-test-'))
  try {
    const db = await createService({ logger: logger() }, { storage: { driver: 'json', path: join(dir, 'db') } })
    const row = db.appendAudit({ action: 'test.write', resource: 'events' })
    assert.equal(row.entry_hash.length, 64)
    assert.equal(db.verifyAuditChain().ok, true)

    for (const op of ['update', 'remove']) {
      assert.throws(() => db[op]('audit_log', row.id, {}), /append-only/)
    }
    // 台账事件同样只追加
    const iev = db.appendInvestigationEvent({ run_id: 'r1', kind: 'prompt', payload: { q: 1 } })
    assert.throws(() => db.remove('investigation_events', iev.id), /append-only/)
    assert.ok(APPEND_ONLY.includes('investigation_events'))
    db.close()
  } finally {
    rmSafe(dir)
  }
})

test('审计哈希链：篡改被发现', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'aisoc-test-'))
  try {
    const db = await createService({ logger: logger() }, { storage: { driver: 'json', path: join(dir, 'db') } })
    db.appendAudit({ action: 'a1' })
    db.appendAudit({ action: 'a2', changes: { k: 1 } })
    assert.equal(db.verifyAuditChain().ok, true)

    // 模拟绕过 API 直接改库（json 驱动内部 Map）→ 校验必须失败
    const raw = db.driver._debugRows('audit_log')
    const first = [...raw.values()][0]
    first.action = 'tampered'
    const verdict = db.verifyAuditChain()
    assert.equal(verdict.ok, false)
    assert.match(verdict.reason, /篡改|entry_hash/)
    db.close()
  } finally {
    rmSafe(dir)
  }
})

test('持久化：重开数据仍在（json 落盘）', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'aisoc-test-'))
  try {
    const path = join(dir, 'db')
    let db = await createService({ logger: logger() }, { storage: { driver: 'json', path } })
    db.insert('alerts', { id: 'al_1', title: 't', dedup_hash: 'h1' })
    db.appendAudit({ action: 'a' })
    db.close()

    db = await createService({ logger: logger() }, { storage: { driver: 'json', path } })
    assert.equal(db.get('alerts', 'al_1').title, 't')
    assert.equal(db.verifyAuditChain().ok, true, '重开后台账链仍可验证')
    db.close()
  } finally {
    rmSafe(dir)
  }
})

test('sqlite 驱动（可用时）：行为与 json 一致', async (t) => {
  let mod
  try { mod = await import('node:sqlite'); if (!mod?.DatabaseSync) mod = null } catch { mod = null }
  if (!mod) { t.skip('node:sqlite 不可用（Node < 22.5）'); return }
  const dir = mkdtempSync(join(tmpdir(), 'aisoc-test-'))
  try {
    const { SqliteDriver } = await import('../lib/storage/sqlite.js')
    const d = new SqliteDriver(join(dir, 'x.db')).open()
    d.insert('alerts', { id: 'a1', title: 't', raw_json: undefined })
    assert.equal(d.get('alerts', 'a1').title, 't')
    assert.throws(() => d.remove('audit_log', 'x'), /append-only/)
    d.insert('audit_log', { id: 'x', action: 'a', changes: { z: 1 }, prev_hash: '', entry_hash: 'h', created_at: 'now' })
    assert.equal(d.get('audit_log', 'x').changes.z, 1) // JSON 列经驱动反序列化为对象
    d.close()
  } finally {
    rmSafe(dir)
  }
})

test('JsonDriver 独立冒烟', () => {
  const d = new JsonDriver(join(mkdtempSync(join(tmpdir(), 'aisoc-test-')), 'j.json')).open()
  assert.equal(d.count('events'), 0)
  d.close()
})
