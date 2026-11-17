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
function quietCtx() {
  return { logger: { info() {}, warn() {}, error() {} } }
}
function tempConfig(dir, extra = {}) {
  return { storage: { driver: 'json', path: join(dir, 'db') }, ...extra }
}
// R-AUDIT-LOG-CLEAR（starter 必中）事件：不同 actor id
function clearEvent(actorId) {
  return { action: 'audit.log.clear', outcome: 'success', severity: 'critical', occurred_at: new Date().toISOString(), actor: { kind: 'user', id: actorId }, raw: { actor: { id: actorId } } }
}

test('实体图生产链：告警→节点/风险、融合链路真实贯通、console graph 端点非空、rebuild 幂等', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'aisoc-graph-'))
  try {
    const { aisoc } = await apply(quietCtx(), tempConfig(dir, { detect: { enabled: true } }))
    aisoc.db.insert('assets', { id: 'srv-db-01', kind: 'asset', hostname: 'srv-db-01', owner: 'alice@corp', criticality: 5, tags: [], last_seen: new Date().toISOString() })

    // ① 两条告警（alice/bob）——事件驱动：ingest emit → detect 自动评估建告警 → corr 自动融合
    //    （手动 onPromotable 是同事件重放，走 dedup 幂等——管道语义：事件只评估一次）
    const e1 = aisoc.ingest.ingest([clearEvent('alice@corp')])
    const e2 = aisoc.ingest.ingest([clearEvent('bob@corp')])
    const a1 = aisoc.db.get('alerts', e1.alertIds?.[0]) ?? aisoc.db.all('alerts').find((a) => a.entity === 'alice@corp')
    assert.ok(a1, '事件驱动链路产生告警')
    const a2 = aisoc.db.all('alerts').find((a) => a.entity === 'bob@corp')
    assert.ok(a2, '第二条告警产生')

    // ② alert-detected 事件驱动生产者：节点 + 风险落库
    assert.ok(aisoc.db.get('entity_nodes', a1.entity), 'alert-detected → entity_nodes 落库')
    assert.equal(aisoc.db.get('entity_nodes', a1.entity).kind, 'user', 'kind 从事件 actor_kind 推断')
    assert.ok(aisoc.db.where('entity_risk', (r) => r.entity_key === a1.entity).length > 0, 'alert-detected → entity_risk 落库')

    // ③ 存量补建幂等：再跑 rebuild 不翻倍（结构上 same-incident 跨实体边待关联规则扩展——
    //    关联键含 entity，同簇必然同实体；边生产代码保留，当前语义下图为节点+风险+资产）
    const rb = aisoc.ueba.rebuildFromHistory()
    const rb2 = aisoc.ueba.rebuildFromHistory()
    assert.equal(rb2.nodes, rb.nodes, 'rebuild 节点幂等')
    assert.equal(rb2.edges, rb.edges, 'rebuild 边幂等')

    // ④ console graph 端点非空（风险 Top 节点 + 实体/资产）
    const g = await dispatch(aisoc, { endpoint: 'graph' })
    assert.equal(g.status, 200)
    assert.ok(g.payload.data.nodes.length > 0, '图端点节点非空（实体+资产）')
    assert.ok(g.payload.data.totals.nodes > 0)
    assert.ok(g.payload.data.assets.some((x) => x.id === 'srv-db-01'), '资产进图')

    // ⑤ UEBA 工具面同源
    const risk = aisoc.ueba.riskOf(a1.entity)
    assert.ok(risk.score > 0 && risk.factors.length > 0)
    const g2 = aisoc.ueba.graphOf(a1.entity)
    assert.equal(g2.root, a1.entity)
    assert.ok(g2.nodes.some((n) => n.id === a1.entity))
  } finally {
    rmSafe(dir)
  }
})
