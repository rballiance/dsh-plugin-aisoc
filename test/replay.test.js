/**
 * FEAT-107 — 规则可触发回放门（复刻 AiSOC prove-gate / 棘轮）
 * 黄金集：每条 starter 规则必须被至少一个 fixture 触发（"必须被看到触发"）；
 * 负例控制：良性事件零告警（negative control）。
 * 黄金集为精确集合相等——规则退化（少触发）或膨胀（多触发）都失败，改动规则必须显式更新本文件。
 */
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { apply } from '../index.js'
import { STARTER_RULES } from '../data/starter-rules.js'
import { SCENARIOS, BENIGN_EVENTS } from '../data/demo-fixtures.js'

function rmSafe(dir) {
  try { rmSync(dir, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 }) } catch { /* 回收 */ }
}

/** 黄金集：规则 id → 必须触发它的事件 fixture 数（与 SCENARIOS 一一对应） */
const GOLDEN = Object.fromEntries(Object.values(SCENARIOS).map((s) => [s.rule, 1]))
// v8 内容包（默认装载）与 demo 场景的重叠触发：同一事件命中多条规则是正常语义，显式登记防漂移
Object.assign(GOLDEN, {
  'R-CRED-DUMP-LSASS': 1, // hacktool 场景事件同样命中凭据包 R-CRED-DUMP-LSASS（mimikatz.exe）
})

test('回放门：黄金集精确匹配 + 良性零告警', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'aisoc-gate-'))
  try {
    const { aisoc } = await apply(
      { logger: { info() {}, warn() {}, error() {} } },
      { storage: { driver: 'json', path: join(dir, 'db') }, intel: { enabled: false } },
    )

    // 负例先行：良性事件入库不得触发任何规则
    const benign = aisoc.ingest.ingest(BENIGN_EVENTS, { tenant: 'gate', synthetic: true })
    aisoc.detect.onPromotable({ id: benign.ids[0] }) // low 不提升；显式评估兜底
    assert.equal(aisoc.db.count('alerts'), 0, 'negative control：良性事件零告警')

    // 正例：每个场景入库并评估，统计每条规则的触发数
    const fired = {}
    for (const [name, s] of Object.entries(SCENARIOS)) {
      const r = aisoc.ingest.ingest(s.events, { tenant: `gate-${name}`, synthetic: true })
      assert.equal(r.accepted, 1, `场景 ${name} 事件应被接受`)
      const hits = aisoc.detect.onPromotable({ id: r.ids[0] })
      for (const h of hits) {
        const ruleId = aisoc.db.get('alerts', h.alertId).rule_id
        fired[ruleId] = (fired[ruleId] ?? 0) + 1
      }
    }

    // 棘轮断言：黄金集精确相等（少触发=退化，多触发=需重审黄金集）
    assert.deepEqual(fired, GOLDEN)

    // 覆盖断言：starter 规则集中每条规则都被黄金集覆盖（防止加了规则忘了配 fixture）。
    // 聚合规则例外：窗口（count/within）与有序序列（A 后 B）需同实体多事件流式触发，
    // 单事件回放门不适用——窗口由 p4.test.js、序列由 sequence.test.js 专项覆盖。
    const uncovered = STARTER_RULES.filter((r) => !(r.id in GOLDEN) && !r.match?.window && !r.match?.sequence)
    assert.deepEqual(uncovered.map((r) => r.id), [], '每条非聚合 starter 规则必须有回放 fixture')
  } finally {
    rmSafe(dir)
  }
})
