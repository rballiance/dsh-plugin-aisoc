import assert from 'node:assert/strict'
import { test } from 'node:test'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { apply } from '../index.js'

function rmSafe(dir) {
  try { rmSync(dir, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 }) } catch { /* 回收 */ }
}
function quietCtx() {
  return { logger: { info() {}, warn() {}, error() {} } }
}
function tempConfig(dir, extra = {}) {
  return { storage: { driver: 'json', path: join(dir, 'db') }, ...extra }
}

test('设置面板（FEAT-023）：覆盖层持久化 + 白名单校验 + 热生效 + 审计 + secret 掩码', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'aisoc-set-'))
  try {
    const { aisoc } = await apply(quietCtx(), tempConfig(dir, {}))
    assert.ok(aisoc.settings, 'settings service 已装配')

    // —— 快照形态：字段白名单 + secret 掩码 + 锁定标注
    const s = aisoc.settings.snapshot()
    assert.ok(s.fields.length > 40, `白名单覆盖 schema 叶子（实际 ${s.fields.length}）`)
    const tokenField = s.fields.find((f) => f.path === 'ingest.ingest_token')
    assert.equal(tokenField.secret, true)
    const slaField = s.fields.find((f) => f.path === 'cases.sla_hours')
    assert.equal(slaField.locked, false)
    assert.equal(slaField.restart_hint, false)
    const drvField = s.fields.find((f) => f.path === 'storage.driver')
    assert.equal(drvField.locked, true, 'storage 锁定（装配期语义）')
    const conField = s.fields.find((f) => f.path === 'console.enabled')
    assert.equal(conField.locked, true, 'console 自锁')

    // —— 白名单/类型/枚举/范围校验：5 类非法输入全部拒绝且不落库
    const bad = aisoc.settings.update({ changes: {
      'not_in_schema': 1,            // 未知项
      'storage.path': '/x',          // 锁定
      'cases.sla_hours': 0,          // 超范围 min=1
      'notifier.kind': 'fax',        // 枚举外
      'cases.auto_create': 'yes',    // 期望 boolean
    } })
    assert.equal(bad.data.rejected.length, 5, `5 项全部拒绝（实际 ${JSON.stringify(bad.data.rejected)}）`)
    assert.equal(bad.data.applied.length, 0)
    assert.equal(aisoc.config.cases.sla_hours, 24, '拒绝项不触碰 config')

    // —— 热生效 + 持久化 + 审计
    const up = aisoc.settings.update({ changes: { 'cases.sla_hours': 48, 'cases.auto_create': false } })
    assert.deepEqual(up.data.applied.sort(), ['cases.auto_create', 'cases.sla_hours'])
    assert.equal(aisoc.config.cases.sla_hours, 48, '热生效：config 对象立即更新')
    assert.equal(aisoc.config.cases.auto_create, false)
    assert.ok(aisoc.db.get('meta', 'config_overrides'), '覆盖写 meta 表')
    const auditHit = aisoc.db.all('audit_log').find((r) => r.action === 'config.update')
    assert.ok(auditHit, '变更进审计哈希链')

    // —— 重启持久：同一路径重开，覆盖在装配期生效（而非 schema 默认）
    aisoc.db.close()
    const { aisoc: aisoc2 } = await apply(quietCtx(), tempConfig(dir, {}))
    assert.equal(aisoc2.config.cases.sla_hours, 48, '重启后 override 在装配期生效（默认应为 24）')
    const s2 = aisoc2.settings.snapshot()
    assert.ok(s2.fields.find((f) => f.path === 'cases.sla_hours').overridden, '覆盖标记持久')

    // —— reset 恢复默认
    const rst = aisoc2.settings.update({ reset: ['cases.sla_hours'] })
    assert.deepEqual(rst.data.reset, ['cases.sla_hours'])
    assert.equal(aisoc2.config.cases.sla_hours, 24, 'reset 回落 schema 默认')

    // —— secret 写入生效但不回显明文
    aisoc2.settings.update({ changes: { 'ingest.ingest_token': 'panel-secret-123' } })
    assert.equal(aisoc2.config.ingest.ingest_token, 'panel-secret-123', 'secret 热生效')
    const s3 = aisoc2.settings.snapshot()
    assert.equal(s3.fields.find((f) => f.path === 'ingest.ingest_token').current, '***', 'secret 读侧掩码，不回显明文')

    // —— Agent 工具面：aisoc_config_get 暴露生效配置（52→53）
    const toolOut = await aisoc2.tools.aisoc_config_get.execute({})
    assert.equal(toolOut.ok, true)
    assert.ok(toolOut.data.effective['cases.sla_hours'], '工具返回生效值')
    assert.equal(toolOut.data.effective['ingest.ingest_token'].value, '***', '工具侧 secret 同样掩码')
  } finally {
    rmSafe(dir)
  }
})
