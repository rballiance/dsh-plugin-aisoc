import assert from 'node:assert/strict'
import { test } from 'node:test'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { apply } from '../index.js'
import { dispatch } from '../lib/services/console.js'

function rmSafe(dir) {
  try { rmSync(dir, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 }) } catch { /* 回收 */ }
}

test('蜜罐声明校验：kind 枚举/identifier 最短长度 fail-fast', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'aisoc-ht-'))
  try {
    const { aisoc } = await apply({ logger: { info() {}, warn() {}, error() {} } }, { storage: { driver: 'json', path: join(dir, 'db') }, detect: { enabled: true } })
    assert.throws(() => aisoc.honeytokens.upsertHoneytoken({ kind: 'bogus', identifier: 'x'.repeat(10) }), /kind 必须是/, '未知类型拒绝')
    assert.throws(() => aisoc.honeytokens.upsertHoneytoken({ kind: 'api_key', identifier: 'short' }), />=8 字符/, '短值拒绝（防误配）')
    const tok = aisoc.honeytokens.upsertHoneytoken({ kind: 'api_key', identifier: 'AKIAIOSFODNN7FAKEKEY', label: '假生产 AWS key', placed_at: 'dev 仓库 .env.example' })
    assert.equal(tok.enabled, 1)
    // 幂等更新
    const upd = aisoc.honeytokens.upsertHoneytoken({ id: tok.id, kind: 'api_key', identifier: 'AKIAIOSFODNN7FAKEKEY', label: '假生产 AWS key v2' })
    assert.equal(upd.id, tok.id)
    assert.equal(upd.label, '假生产 AWS key v2')
  } finally { rmSafe(dir) }
})

test('first-touch 检测：事件含蜜罐值 → critical 直通告警 + 计数 + 审计；无命中零行为', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'aisoc-ht2-'))
  try {
    const { aisoc } = await apply({ logger: { info() {}, warn() {}, error() {} } }, { storage: { driver: 'json', path: join(dir, 'db') }, detect: { enabled: true } })
    aisoc.honeytokens.upsertHoneytoken({ kind: 'api_key', identifier: 'AKIAIOSFODNN7FAKEKEY', label: '假 AWS key' })
    aisoc.honeytokens.upsertHoneytoken({ kind: 'file', identifier: '/srv/decoy/salary-2026.xlsx', label: '假薪资表' })

    // 无命中：正常事件零告警
    const evNormal = aisoc.ingest.ingest([{ action: 'vm.create', outcome: 'success', occurred_at: new Date().toISOString(), actor: { kind: 'user', id: 'dev@corp' }, raw: {} }])
    aisoc.detect.onPromotable({ id: evNormal.ids[0] })
    assert.equal(aisoc.db.where('alerts', (a) => a.rule_id === 'HT-TOUCH').length, 0)

    // 假 key 出现在 raw（攻击者翻到假 key 并调用云 API）
    const ev1 = aisoc.ingest.ingest([{ action: 'iam.access_key.use', outcome: 'success', occurred_at: new Date().toISOString(), actor: { kind: 'user', id: 'unknown' }, raw: { request: { params: { key: 'AKIAIOSFODNN7FAKEKEY' } } } }])
    const r = aisoc.detect.onPromotable({ id: ev1.ids[0] })
    const ht = aisoc.db.where('alerts', (a) => a.rule_id === 'HT-TOUCH')
    assert.equal(ht.length, 1, 'first-touch 产生一条蜜罐告警（即使无规则命中也直通）')
    assert.equal(ht[0].severity, 'critical')
    assert.equal(ht[0].tactic, 'credential-access')
    assert.equal(ht[0].tactic_source, 'rule')
    assert.ok(ht[0].title.includes('假 AWS key'))
    const tok = aisoc.honeytokens.listHoneytokens()[0]
    assert.ok(tok.triggered_count >= 1, '触发计数留痕')
    assert.ok(aisoc.db.where('audit_log', (a) => a.action === 'honeytoken.triggered').length >= 1, '审计留痕')

    // 同日重复触碰去重（不产生新告警）
    const ev2 = aisoc.ingest.ingest([{ action: 'iam.access_key.use', outcome: 'success', occurred_at: new Date().toISOString(), actor: { kind: 'user', id: 'unknown2' }, raw: { request: { params: { key: 'AKIAIOSFODNN7FAKEKEY' } } } }])
    aisoc.detect.onPromotable({ id: ev2.ids[0] })
    assert.equal(aisoc.db.where('alerts', (a) => a.rule_id === 'HT-TOUCH').length, 1, '同蜜罐同日去重')
    void r
  } finally { rmSafe(dir) }
})

test('蜜罐禁用/删除后不再检测；console 端点 CRUD；file 类映射 collection', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'aisoc-ht3-'))
  try {
    const { aisoc } = await apply({ logger: { info() {}, warn() {}, error() {} } }, { storage: { driver: 'json', path: join(dir, 'db') }, detect: { enabled: true } })
    const tok = aisoc.honeytokens.upsertHoneytoken({ kind: 'file', identifier: '/decoy/path/secret.env', label: '假密钥文件' })
    // console 端点
    const listRes = await dispatch(aisoc, { endpoint: 'honeytokens' })
    assert.equal(listRes.status, 200)
    assert.equal(listRes.payload.data.honeytokens.length, 1)
    // 禁用 → 不再告警
    aisoc.honeytokens.upsertHoneytoken({ id: tok.id, kind: 'file', identifier: '/decoy/path/secret.env', enabled: false })
    const ev = aisoc.ingest.ingest([{ action: 'fs.read', outcome: 'success', occurred_at: new Date().toISOString(), actor: { kind: 'user', id: 'x' }, raw: { file: { path: '/decoy/path/secret.env' } } }])
    aisoc.detect.onPromotable({ id: ev.ids[0] })
    assert.equal(aisoc.db.where('alerts', (a) => a.rule_id === 'HT-TOUCH').length, 0, '禁用蜜罐零检测')
    // 写端点需鉴权（ingest_token 或同源）——测试模拟同源调用；参数走 body.payload
    const delRes = await dispatch(aisoc, { endpoint: 'honeytoken_delete', payload: { id: tok.id } }, { origin: 'http://console.local', host: 'console.local' })
    assert.equal(delRes.status, 200)
    assert.equal(aisoc.honeytokens.listHoneytokens().length, 0)
  } finally { rmSafe(dir) }
})
