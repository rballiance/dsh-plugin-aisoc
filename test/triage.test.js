import assert from 'node:assert/strict'
import { test } from 'node:test'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { apply } from '../index.js'

function rmSafe(dir) {
  try { rmSync(dir, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 }) } catch { /* 回收 */ }
}
function tempConfig(dir, extra = {}) {
  return { storage: { driver: 'json', path: join(dir, 'db') }, ...extra }
}

async function setup(dir, extra = {}, ctxExtra = {}) {
  const ctx = { logger: { info() {}, warn() {}, error() {} }, ...ctxExtra }
  // 关掉自动分诊：本组测试全部走 manual 触发，避免 auto 异步竞争
  const { aisoc } = await apply(ctx, tempConfig(dir, { triage: { auto: false }, ...extra }))
  return { aisoc, ctx }
}

function seedAlert(aisoc, severity = 'critical') {
  const r = aisoc.ingest.ingest([
    { action: 'audit.log.clear', outcome: 'success', severity, actor: { kind: 'user', id: 'evil@corp' }, raw: { actor: { id: 'evil@corp' } } },
  ])
  return aisoc.db.get('alerts', aisoc.detect.onPromotable({ id: r.ids[0] })[0].alertId)
}

test('确定性分诊：critical → tp / high → needs_human，判决路径标注 + 台账留痕', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'aisoc-tri-'))
  try {
    const { aisoc } = await setup(dir)
    const alert = seedAlert(aisoc, 'critical')
    const out = await aisoc.triage.triageAlert(alert.id, { trigger: 'manual' })
    assert.equal(out.path, 'deterministic')
    assert.equal(out.verdict, 'tp')

    const updated = aisoc.db.get('alerts', alert.id)
    assert.equal(updated.verdict, 'tp')
    assert.ok(updated.ai_summary.includes(alert.entity), 'rationale 引用实体（grounding）')

    const run = aisoc.ledger.getRun(out.runId)
    assert.equal(run.kind, 'triage')
    assert.equal(run.status, 'completed')
    assert.ok(aisoc.ledger.events(run.id).length >= 1)

    // 审计链留痕：判决结果进防篡改 audit_log，且链完整
    const audited = aisoc.db.all('audit_log').filter((r) => r.action === 'triage.execute')
    assert.equal(audited.length, 1)
    assert.equal(audited[0].changes.verdict, 'tp')
    assert.equal(audited[0].changes.path, 'deterministic')
    assert.equal(audited[0].changes.run_id, out.runId)
    assert.equal(aisoc.db.verifyAuditChain().ok, true)

    // 重复分诊去重
    const again = await aisoc.triage.triageAlert(alert.id, { trigger: 'manual' })
    assert.equal(again.deduped, true)
  } finally {
    rmSafe(dir)
  }
})

test('grounding 反幻觉门：编造实体/非法枚举/超界置信度 → needs_human + failed', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'aisoc-grd-'))
  try {
    const badModel = {
      complete: async () => ({ text: JSON.stringify({ verdict: 'infected', confidence: 0.9, rationale: '主机已被 APT37 攻陷（证据外实体）', recommended_actions: ['nuke_everything'] }) }),
    }
    const { aisoc } = await setup(dir, {}, { llm: badModel })
    const alert = seedAlert(aisoc)
    const out = await aisoc.triage.triageAlert(alert.id, { trigger: 'manual' })
    assert.equal(out.path, 'failed')
    assert.equal(out.verdict, 'needs_human')
    const updated = aisoc.db.get('alerts', alert.id)
    assert.equal(updated.verdict, 'needs_human')
    const run = aisoc.ledger.getRun(out.runId)
    assert.ok(aisoc.ledger.events(run.id).some((e) => e.kind === 'grounding-failed'))
  } finally {
    rmSafe(dir)
  }
})

test('宿主 llm 注入：合法判决走 host 路径并计 token 成本', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'aisoc-llm-'))
  try {
    const model = {
      complete: async () => ({
        text: JSON.stringify({ verdict: 'tp', confidence: 0.87, rationale: 'evil@corp 清空审计日志，命中 R-AUDIT-LOG-CLEAR', recommended_actions: ['send_notification'] }),
        usage: { total_tokens: 1234 },
      }),
    }
    const { aisoc } = await setup(dir, {}, { llm: model })
    const alert = seedAlert(aisoc)
    const out = await aisoc.triage.triageAlert(alert.id, { trigger: 'manual' })
    assert.equal(out.path, 'llm')
    assert.equal(out.verdict, 'tp')

    const run = aisoc.ledger.getRun(out.runId)
    assert.equal(run.total_tokens, 1234)
    assert.ok(run.cost_usd > 0)
    const costs = aisoc.ledger.costs()
    assert.equal(costs.by_model[0].model, 'llm')
  } finally {
    rmSafe(dir)
  }
})

test('多步调查：证据收集 → 关联 → 结论，台账步骤完整', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'aisoc-inv-'))
  try {
    const { aisoc } = await setup(dir)
    const alert = seedAlert(aisoc)
    const out = await aisoc.triage.investigateAlert(alert.id)
    assert.equal(out.steps, 3)
    const run = aisoc.ledger.getRun(out.runId)
    assert.equal(run.kind, 'investigation')
    const kinds = aisoc.ledger.events(run.id).map((e) => e.kind)
    assert.deepEqual(kinds, ['collect-evidence', 'correlate', 'conclude'])

    // 调查完成进审计链（report 全文 + run 指针），台账 conclude 步骤记录完整输入 payload
    const audited = aisoc.db.all('audit_log').filter((r) => r.action === 'triage.investigate')
    assert.equal(audited.length, 1)
    assert.equal(audited[0].resource_id, alert.id)
    assert.equal(audited[0].changes.run_id, out.runId)
    assert.ok(typeof audited[0].changes.report === 'string' && audited[0].changes.report.length > 0)
    const concludeStep = aisoc.ledger.events(run.id).find((e) => e.kind === 'conclude')
    assert.ok(concludeStep.payload.input.payload, 'conclude 台账步骤记录完整输入 payload')
    assert.ok(Array.isArray(concludeStep.payload.input.payload.events))
    assert.equal(aisoc.db.verifyAuditChain().ok, true)
  } finally {
    rmSafe(dir)
  }
})
