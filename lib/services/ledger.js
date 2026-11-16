/**
 * aisoc.ledger — 调查台账 Service（FEAT-108）
 * 复刻自：AiSOC services/agents 的 Investigation Ledger——
 * 只追加（investigation_events 走 APPEND_ONLY 表）、每步带 input/output 哈希、token 成本归因。
 */

import { newId } from './db.js'

/** 成本估算表（USD / 百万 token）；无模型成本时为 0 */
const COST_PER_MTOK = { default: 3 }

/**
 * @param {object} ctx
 * @param {object} config
 * @param {{db: object}} aisoc
 */
export function createService(ctx, config, aisoc) {
  const { db } = aisoc

  function startRun({ alert_id, model, kind = 'triage' }) {
    return db.insert('investigation_runs', {
      id: newId('run'),
      alert_id,
      model: model ?? 'unknown',
      kind,
      status: 'running',
      iterations: 0,
      total_tokens: 0,
      cost_usd: 0,
      verdict: null,
      started_at: new Date().toISOString(),
      finished_at: null,
    })
  }

  /** 追加一步：input/output 落哈希（原文不入台账的敏感场景可只留哈希），成本累计 */
  function appendStep(runId, { kind, input, output, tokens = 0 }) {
    const run = db.get('investigation_runs', runId)
    if (!run) throw new Error(`run 不存在: ${runId}`)
    const ev = db.appendInvestigationEvent({
      run_id: runId,
      seq: run.iterations,
      kind,
      input_hash: hashOf(input),
      output_hash: hashOf(output),
      payload: { input, output },
    })
    const cost = (tokens / 1_000_000) * (COST_PER_MTOK[run.model] ?? COST_PER_MTOK.default)
    db.update('investigation_runs', runId, {
      iterations: run.iterations + 1,
      total_tokens: run.total_tokens + tokens,
      cost_usd: Number((run.cost_usd + cost).toFixed(6)),
    })
    return ev
  }

  function hashOf(v) {
    // 轻量哈希（台账演示用途；审计链用 db 侧 sha256）
    let h = 0x811c9dc5
    const s = JSON.stringify(v) ?? ''
    for (let i = 0; i < s.length; i++) {
      h ^= s.charCodeAt(i)
      h = Math.imul(h, 0x01000193) >>> 0
    }
    return h.toString(16).padStart(8, '0')
  }

  function finishRun(runId, { verdict = null, status = 'completed' }) {
    return db.update('investigation_runs', runId, { verdict, status, finished_at: new Date().toISOString() })
  }

  const getRun = (id) => db.get('investigation_runs', id)
  const listRuns = ({ alert_id, limit = 50 } = {}) =>
    db.all('investigation_runs')
      .filter((r) => !alert_id || r.alert_id === alert_id)
      .sort((a, b) => (b.started_at ?? '').localeCompare(a.started_at ?? ''))
      .slice(0, limit)
  const events = (runId) => db.where('investigation_events', (e) => e.run_id === runId).sort((a, b) => a.seq - b.seq)

  /** 成本归因：按模型聚合（aisoc_get_costs 数据源） */
  function costs() {
    const byModel = {}
    for (const r of db.all('investigation_runs')) {
      const m = byModel[r.model] ??= { model: r.model, runs: 0, tokens: 0, cost_usd: 0 }
      m.runs++
      m.tokens += r.total_tokens
      m.cost_usd = Number((m.cost_usd + r.cost_usd).toFixed(6))
    }
    return { by_model: Object.values(byModel), currency: 'USD' }
  }

  return { startRun, appendStep, finishRun, getRun, listRuns, events, costs }
}
