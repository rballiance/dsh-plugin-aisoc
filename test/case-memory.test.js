// 案例记忆（FEAT-126）测试：similarVerdicts 轻量匹配（同规则+同实体加权）→
// 注入 triage/investigate prompt → Agent 查询工具。历史判决走真实 detect 生成（不同 actor）+
// 手工判决落库；同实体异规则告警手工 insert（字段对齐 createAlert 结构）。
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { apply } from '../index.js'

function rmSafe(dir) {
  try { rmSync(dir, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 }) } catch { /* 回收 */ }
}
function tempConfig(dir) {
  return { storage: { driver: 'json', path: join(dir, 'db') }, triage: { auto: false } }
}
function quietCtx() {
  return { logger: { info() {}, warn() {}, error() {} } }
}

function seedAlertBy(aisoc, actor, action = 'audit.log.clear') {
  const r = aisoc.ingest.ingest([
    { action, outcome: 'success', severity: 'critical', actor: { kind: 'user', id: actor }, raw: { actor: { id: actor } } },
  ])
  const hits = aisoc.detect.onPromotable({ id: r.ids[0] })
  if (!hits.length) throw new Error(`事件未产生告警: ${action} by ${actor}`)
  return aisoc.db.get('alerts', hits[0].alertId)
}

/** 手工插入一条异规则历史告警（字段对齐 createAlert 结构） */
function insertAlert(aisoc, { rule_id, entity, verdict, confidence = 0.8 }) {
  const row = {
    id: `al-manual-${rule_id}-${entity}`.replace(/[^a-z0-9-]/gi, ''),
    tenant_id: 'default', rule_id, title: `手工历史 ${rule_id}`, severity: 'high', status: 'closed',
    dedup_hash: `hash-${rule_id}-${entity}`, entity, tactic: 'defense-evasion', technique: null,
    tactic_source: 'rule', incident_id: null, case_id: null, ai_score: confidence,
    ai_summary: `历史判决 ${verdict}`, verdict, confidence, created_at: new Date().toISOString(),
  }
  db: aisoc.db.insert('alerts', row)
  return row
}

test('similarVerdicts：同规则/同实体加权排序 + verdict 分布 + 自身排除', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'aisoc-mem1-'))
  try {
    const { aisoc } = await apply(quietCtx(), tempConfig(dir))
    const h1 = seedAlertBy(aisoc, 'evil@corp')   // 同规则 异实体
    const h2 = seedAlertBy(aisoc, 'other@corp')  // 同规则 异实体
    const cur = seedAlertBy(aisoc, 'fresh@corp') // 当前待分诊
    const other = insertAlert(aisoc, { rule_id: 'R-MANUAL-OTHER', entity: 'fresh@corp', verdict: 'tp' }) // 异规则 同实体

    aisoc.db.update('alerts', h1.id, { verdict: 'fp', confidence: 0.9, ai_summary: '误报：变更窗口' })
    aisoc.db.update('alerts', h2.id, { verdict: 'fp', confidence: 0.85, ai_summary: '误报：演练' })

    const out = aisoc.triage.similarVerdicts(cur, { limit: 5 })
    assert.equal(out.total, 3)
    assert.deepEqual(out.verdict_dist, { fp: 2, tp: 1 })
    // 排序：same_rule+same_entity（other，score 1）vs same_rule（h1/h2，score 2）→ 同规则在前
    assert.equal(out.items[0].same_rule, true)
    assert.equal(out.items[0].same_entity, false)
    assert.ok(out.items.every((x) => x.same_rule || x.same_entity))
    assert.ok(out.items[0].score >= out.items[out.items.length - 1].score, '加权降序')
    assert.equal(out.items.find((x) => x.alert_id === cur.id), undefined, '自身排除')
    // 当前告警未判决时也不受影响
    assert.equal(cur.verdict, null)
  } finally {
    rmSafe(dir)
  }
})

test('triage 注入：past_verdicts 进 LLM payload（判决仍走 grounding 门）', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'aisoc-mem2-'))
  try {
    let captured = null
    const model = {
      kind: 'stub',
      complete: async ({ payload }) => {
        captured = payload
        return {
          text: JSON.stringify({ verdict: 'fp', confidence: 0.75, rationale: '同规则历史多为误报，fresh@corp 处于演练窗口（R-AUDIT-LOG-CLEAR）', recommended_actions: [] }),
          usage: { total_tokens: 42 },
        }
      },
    }
    const { aisoc } = await apply({ logger: { info() {}, warn() {}, error() {} }, llm: model }, tempConfig(dir))
    const h1 = seedAlertBy(aisoc, 'evil@corp')
    aisoc.db.update('alerts', h1.id, { verdict: 'fp', confidence: 0.9 })
    const cur = seedAlertBy(aisoc, 'fresh@corp')

    const out = await aisoc.triage.triageAlert(cur.id, { trigger: 'manual' })
    assert.equal(out.path, 'llm')
    assert.equal(out.verdict, 'fp')

    // 审计链 + 台账：判决进 audit_log；llm-call 步骤记录完整输入（含 past_verdicts）
    const audited = aisoc.db.all('audit_log').filter((r) => r.action === 'triage.execute')
    assert.equal(audited.length, 1)
    assert.equal(audited[0].changes.verdict, 'fp')
    assert.equal(audited[0].changes.trigger, 'manual')
    assert.equal(aisoc.db.verifyAuditChain().ok, true)
    const llmStep = aisoc.ledger.events(out.runId).find((e) => e.kind === 'llm-call')
    assert.equal(llmStep.payload.input.payload.past_verdicts.verdict_dist.fp, 1, '台账输入含案例记忆')
    assert.ok(Array.isArray(llmStep.payload.input.payload.related_events))
    assert.ok(captured, 'stub 捕获到 complete 调用')
    assert.ok(!('total' in captured.past_verdicts), 'prompt 形态无 total 字段（紧凑）')
    assert.equal(captured.past_verdicts.verdict_dist.fp, 1)
    assert.equal(captured.past_verdicts.items[0].rule_id, cur.rule_id)
    assert.ok(!captured.past_verdicts.items[0].ai_summary, 'prompt 用紧凑形态（不带 summary 全文）')
    assert.equal(captured.related_events.length >= 0, true)
  } finally {
    rmSafe(dir)
  }
})

test('investigate 注入 + 无历史时 past_verdicts 为空数组', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'aisoc-mem3-'))
  try {
    const calls = []
    const model = {
      kind: 'stub',
      complete: async ({ task, payload }) => {
        calls.push({ task, payload })
        return { text: JSON.stringify({ report: `实体 ${payload.alert.entity} 调查完成` }), usage: { total_tokens: 10 } }
      },
    }
    const { aisoc } = await apply({ logger: { info() {}, warn() {}, error() {} }, llm: model }, tempConfig(dir))
    // 无任何历史判决 → 注入空数组（诚实：不编造）
    const cur = seedAlertBy(aisoc, 'fresh@corp')
    await aisoc.triage.triageAlert(cur.id, { trigger: 'manual' })
    assert.equal(calls[0].payload.past_verdicts.length, 0)

    // 有历史 → conclude payload 注入
    const h1 = seedAlertBy(aisoc, 'evil@corp')
    aisoc.db.update('alerts', h1.id, { verdict: 'tp', confidence: 0.95 })
    const cur2 = seedAlertBy(aisoc, 'fresh2@corp')
    const inv = await aisoc.triage.investigateAlert(cur2.id)
    assert.equal(inv.steps, 3)
    const conclude = calls.find((c) => c.task === 'conclude')
    assert.equal(conclude.payload.past_verdicts.verdict_dist.tp, 1)
  } finally {
    rmSafe(dir)
  }
})

test('工具 aisoc_similar_verdicts：查询 + 不存在告警报 NOT_FOUND', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'aisoc-mem4-'))
  try {
    const { aisoc } = await apply(quietCtx(), tempConfig(dir))
    const h1 = seedAlertBy(aisoc, 'evil@corp')
    aisoc.db.update('alerts', h1.id, { verdict: 'fp', confidence: 0.9 })
    const cur = seedAlertBy(aisoc, 'fresh@corp')

    const out = await aisoc.tools.aisoc_similar_verdicts.execute({ alert_id: cur.id })
    assert.equal(out.ok, true)
    assert.equal(out.data.total, 1)
    assert.equal(out.data.items[0].verdict, 'fp')

    const miss = await aisoc.tools.aisoc_similar_verdicts.execute({ alert_id: 'al-nope' })
    assert.equal(miss.ok, false)
    assert.equal(miss.error.code, 'AISOC_NOT_FOUND')
  } finally {
    rmSafe(dir)
  }
})
