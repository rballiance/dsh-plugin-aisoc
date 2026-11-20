import assert from 'node:assert/strict'
import { test } from 'node:test'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { apply } from '../index.js'
import { SCHEMA_VERSION } from '../lib/storage/schema.js'

function rmSafe(dir) {
  try { rmSync(dir, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 }) } catch { /* 回收 */ }
}
function tempConfig(dir, extra = {}) {
  return { storage: { driver: 'json', path: join(dir, 'db') }, ...extra }
}
function quietCtx(extra = {}) {
  return { logger: { info() {}, warn() {}, error() {} }, ...extra }
}

test('窗口规则：count+within 聚合低严重度事件，第 N 条触发且去重', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'aisoc-win-'))
  try {
    const { aisoc } = await apply(quietCtx(), tempConfig(dir))
    const res = aisoc.detect.loadRules([{
      id: 'R-WIN-FAILED-LOGINS', name: '连续登录失败', severity: 'medium', tactic: 'credential-access', technique: 'T1110',
      author: 'test', match: { action: 'auth.login', outcome: 'failure', window: { count: 3, within_ms: 3600000 } },
    }])
    assert.equal(res[0].accepted, true)

    // 非法窗口声明拒绝
    const bad = aisoc.detect.loadRules([{
      id: 'R-WIN-BAD', name: 'x', severity: 'low', tactic: 't', technique: 'x',
      match: { action: 'a', window: { count: 1, within_ms: 10 } },
    }])
    assert.equal(bad[0].accepted, false)

    for (let i = 0; i < 3; i++) {
      aisoc.ingest.ingest([{ action: 'auth.login', outcome: 'failure', severity: 'low', actor: { kind: 'user', id: 'bruteforce@corp' }, raw: { actor: { id: 'bruteforce@corp' } } }], { tenant: 'w' })
    }
    const alerts = aisoc.db.where('alerts', (a) => a.rule_id === 'R-WIN-FAILED-LOGINS')
    assert.equal(alerts.length, 1, '第 3 条触发（count=3），同键当日去重')
    // starter 亦含一条 auth.login failure 窗口规则——按本规则过滤计数
    assert.equal(aisoc.db.where('window_state', (w) => w.rule_id === 'R-WIN-FAILED-LOGINS').length, 1, '窗口状态持久化')
  } finally {
    rmSafe(dir)
  }
})

test('escalate 认领时钟：超时升级 L1/L2、ack 停止、通知留痕', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'aisoc-esc-'))
  try {
    const { aisoc } = await apply(quietCtx(), tempConfig(dir, {
      escalate: { ladder_ms: [60000, 120000] },
    }))
    const r = aisoc.ingest.ingest([{ action: 'audit.log.clear', outcome: 'success', severity: 'critical', actor: { kind: 'user', id: 'ghost@corp' }, raw: { actor: { id: 'ghost@corp' } } }], { tenant: 'esc' })
    const alertId = aisoc.detect.onPromotable({ id: r.ids[0] })[0].alertId
    // 启动补偿扫描时告警刚创建，不应升级
    assert.equal(aisoc.escalate.listEscalations().length, 0)

    // 拨回 70s 前 → L1
    aisoc.db.update('alerts', alertId, { created_at: new Date(Date.now() - 70000).toISOString() })
    assert.equal(aisoc.escalate.sweep().escalated, 1)
    const esc1 = aisoc.escalate.listEscalations()[0]
    assert.equal(esc1.ladder_index, 0)
    assert.equal(aisoc.db.count('audit_log') > 0, true)

    // 再扫：未到 L2 门槛，不重复升级
    assert.equal(aisoc.escalate.sweep().escalated, 0)

    // 拨回 130s 前 → L2
    aisoc.db.update('alerts', alertId, { created_at: new Date(Date.now() - 130000).toISOString() })
    assert.equal(aisoc.escalate.sweep().escalated, 1)
    assert.equal(aisoc.escalate.listEscalations()[0].ladder_index, 1)

    // 认领 → 停止升级
    aisoc.escalate.ack(alertId, 'soc-lead')
    aisoc.db.update('alerts', alertId, { created_at: new Date(Date.now() - 999000).toISOString() })
    assert.equal(aisoc.escalate.sweep().escalated, 0)
    assert.equal(aisoc.escalate.listEscalations({ status: 'acknowledged' }).length, 1)

    // 工具面
    const acked = await aisoc.tools.aisoc_ack_alert.execute({ alert_id: alertId, by: 'soc-lead' })
    assert.equal(acked.ok, true)
  } finally {
    rmSafe(dir)
  }
})

test('hunt：封闭模板执行留痕；未知模板/缺参明确报错', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'aisoc-hunt-'))
  try {
    const { aisoc } = await apply(quietCtx(), tempConfig(dir))
    aisoc.ingest.ingest([
      { action: 'auth.login', outcome: 'failure', severity: 'low', actor: { kind: 'user', id: 'x@corp' }, raw: { actor: { id: 'x@corp' } } },
      { action: 'file.read', outcome: 'success', severity: 'low', actor: { kind: 'user', id: 'y@corp' }, raw: { actor: { id: 'y@corp' } } },
    ], { tenant: 'h' })

    const byAction = await aisoc.tools.aisoc_run_hunt.execute({ template: 'events-by-action', params: { action: 'auth.login' } })
    assert.equal(byAction.data.count, 1)
    assert.ok(byAction.data.hunt_id)

    const fails = await aisoc.tools.aisoc_run_hunt.execute({ template: 'auth-failures' })
    assert.equal(fails.data.count, 1)

    await aisoc.tools.aisoc_run_hunt.execute({ template: 'no-such' }).then((r) => {
      assert.equal(r.ok, false)
    })
    await aisoc.tools.aisoc_run_hunt.execute({ template: 'events-by-action' }).then((r) => {
      assert.equal(r.ok, false) // 缺 action 参数
    })

    const hist = await aisoc.tools.aisoc_list_hunts.execute({})
    assert.equal(hist.data.total, 2)
  } finally {
    rmSafe(dir)
  }
})

test('retention + legal hold：过期清理、被保全的跳过、audit 链不清理', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'aisoc-ret-'))
  try {
    const { aisoc } = await apply(quietCtx(), tempConfig(dir, {
      retention: { events_days: 1, alerts_days: 1, legal_holds: ['held-tenant'] },
      detect: { enabled: false }, // 排除告警干扰
    }))
    const old = new Date(Date.now() - 3 * 86400000).toISOString()
    const e1 = aisoc.ingest.ingest([{ action: 'file.read', severity: 'low', actor: { kind: 'user', id: 'a' }, raw: { actor: { id: 'a' } }, occurred_at: old }], { tenant: 'free-tenant' })
    const e2 = aisoc.ingest.ingest([{ action: 'file.read', severity: 'low', actor: { kind: 'user', id: 'b' }, raw: { actor: { id: 'b' } }, occurred_at: old }], { tenant: 'held-tenant' })
    aisoc.db.update('events', e1.ids[0], { occurred_at: old })
    aisoc.db.update('events', e2.ids[0], { occurred_at: old })

    const out = aisoc.retention.sweep()
    assert.equal(out.events, 1, '自由租户过期事件被清理')
    assert.equal(out.audit, 'retained')
    assert.ok(aisoc.db.get('events', e2.ids[0]), 'legal hold 保全生效')
    assert.equal(aisoc.db.verifyAuditChain().ok, true)
  } finally {
    rmSafe(dir)
  }
})

test('ueba：风险评分与同 incident 邻接图', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'aisoc-ueba-'))
  try {
    const { aisoc } = await apply(quietCtx(), tempConfig(dir))
    const seed = (id, tactic) => {
      const evMap = {
        'exfiltration': { action: 'storage.object.download', severity: 'high', resource: 'bucket/x', raw: { actor: { id }, bytes: 2147483648 } },
        'impact': { action: 'audit.log.clear', severity: 'critical', raw: { actor: { id } } },
      }
      const r = aisoc.ingest.ingest([evMap[tactic]], { tenant: 'u' })
      return aisoc.detect.onPromotable({ id: r.ids[0] })[0].alertId
    }
    seed('mallory@corp', 'exfiltration')
    seed('mallory@corp', 'impact')

    const risk = await aisoc.tools.aisoc_get_entity_risk.execute({ entity: 'mallory@corp' })
    assert.equal(risk.data.score, 65, 'high=25 + critical=40')
    assert.ok(risk.data.factors.length > 0)

    const graph = await aisoc.tools.aisoc_get_entity_graph.execute({ entity: 'mallory@corp' })
    assert.equal(graph.data.root, 'mallory@corp')
    assert.equal(graph.data.nodes.length, 1, '同实体告警不产生自环边')

    // 另一实体同 incident → 图上出现邻居
    const otherId = seed('accomplice@corp', 'exfiltration') // 同 tactic 同天 → 关联成簇? entity 不同 → 不同 incident
    const risk2 = await aisoc.tools.aisoc_get_entity_risk.execute({ entity: 'accomplice@corp' })
    assert.ok(risk2.data.score >= 25)
  } finally {
    rmSafe(dir)
  }
})

test('reports：日报聚合 markdown/json 双形态', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'aisoc-rep-'))
  try {
    const { aisoc } = await apply(quietCtx(), tempConfig(dir, { detect: { enabled: false } }))
    const md = await aisoc.tools.aisoc_export_report.execute({})
    assert.equal(md.data.format, 'markdown')
    assert.ok(md.data.markdown.includes('AiSOC 日报'))
    assert.ok(md.data.summary.open_alerts === 0)

    const json = await aisoc.tools.aisoc_export_report.execute({ kind: 'weekly', format: 'json' })
    assert.equal(json.data.summary.kind, 'weekly')
    assert.ok('cost_usd' in json.data.summary)
  } finally {
    rmSafe(dir)
  }
})

test('console：宿主 server 能力 → 只读路由；无能力 → 诚实 tools-only', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'aisoc-con-'))
  try {
    // 有 server 能力
    const routes = {}
    const serverCtx = quietCtx({ server: { route: (method, path, handler) => { routes[`${method} ${path}`] = handler } } })
    const { aisoc } = await apply(serverCtx, tempConfig(dir))
    assert.equal(aisoc.console.mode, 'routes')
    assert.ok(routes['GET /aisoc/api/health'])
    const health = routes['GET /aisoc/api/health']()
    assert.equal(health.audit_chain_ok, true)
    const alertsPage = routes['GET /aisoc/api/alerts']()
    assert.ok('items' in alertsPage)
    const html = routes['GET /aisoc/']()
    assert.ok(html.includes('<html'))

    // 无 server 能力
    const dir2 = mkdtempSync(join(tmpdir(), 'aisoc-con2-'))
    try {
      const { aisoc: bare } = await apply(quietCtx(), tempConfig(dir2))
      assert.equal(bare.console.mode, 'tools-only')
    } finally {
      rmSafe(dir2)
    }
  } finally {
    rmSafe(dir)
  }
})

test('plugin_health：自观测快照（Service 状态/计数/审计链）', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'aisoc-hlth-'))
  try {
    const { aisoc } = await apply(quietCtx(), tempConfig(dir))
    const h = await aisoc.tools.aisoc_plugin_health.execute({})
    assert.equal(h.data.schema_version, SCHEMA_VERSION)
    assert.match(h.data.plugin_version, /^\d+\.\d+\.\d+/, 'health 暴露发布版本（排障锚点）')
    assert.equal(h.data.services.ingest, true)
    assert.equal(h.data.services.detect, true)
    assert.equal(h.data.llm_path, 'deterministic')
    assert.equal(h.data.audit_chain_ok, true)
    assert.ok(h.data.tools_registered >= 38, `工具总数 ${h.data.tools_registered}`)
    assert.equal(h.data.counts.dlq, 0)
  } finally {
    rmSafe(dir)
  }
})
