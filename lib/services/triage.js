/**
 * aisoc.triage — AI 分诊 Service（FEAT-109）
 * 复刻自：AiSOC services/agents triage agent——
 * 自动分诊（verdict/confidence/rationale/推荐动作）+ Grounding 反幻觉门 + 预算限制 + 判决路径标注。
 * 输出写入告警字段并追加台账；产出 aisoc/triage-completed 事件。
 */

import { AisocError } from '../errors.js'
import { AUDIT } from '../audit-actions.js'
import { parseVerdictText } from '../llm.js'

export const VERDICTS = ['tp', 'fp', 'benign', 'needs_human']
export const KNOWN_VERBS = ['isolate_host', 'block_ip', 'disable_account', 'send_notification', 'create_ticket', 'quarantine_file']

/**
 * Grounding 反幻觉门（复刻 AiSOC grounding：判决只能引用证据内实体）：
 * verdict 枚举 / confidence ∈ [0,1] / rationale 必须引用 alert 实体或规则 id / 动作词封闭。
 * 任一失败 → AISOC_GROUNDING_FAILED。
 */
export function groundVerdict(parsed, alert) {
  if (!parsed || typeof parsed !== 'object') {
    throw new AisocError('AISOC_GROUNDING_FAILED', '判决不是结构化 JSON')
  }
  if (!VERDICTS.includes(parsed.verdict)) {
    throw new AisocError('AISOC_GROUNDING_FAILED', `verdict ${JSON.stringify(parsed.verdict)} 不在封闭枚举 ${VERDICTS.join('/')}`)
  }
  const conf = Number(parsed.confidence)
  if (!Number.isFinite(conf) || conf < 0 || conf > 1) {
    throw new AisocError('AISOC_GROUNDING_FAILED', 'confidence 必须在 [0,1]')
  }
  const rationale = typeof parsed.rationale === 'string' ? parsed.rationale : ''
  const evidenceKeys = [alert.entity, alert.rule_id, alert.technique].filter(Boolean)
  if (!rationale || !evidenceKeys.some((k) => rationale.includes(k))) {
    throw new AisocError('AISOC_GROUNDING_FAILED', 'rationale 必须引用证据内实体/规则，不允许凭空断言')
  }
  const actions = Array.isArray(parsed.recommended_actions) ? parsed.recommended_actions : []
  for (const a of actions) {
    if (!KNOWN_VERBS.includes(a)) {
      throw new AisocError('AISOC_GROUNDING_FAILED', `推荐动作 ${a} 不在封闭动词表`)
    }
  }
  return { verdict: parsed.verdict, confidence: conf, rationale, recommended_actions: actions }
}

/**
 * @param {object} ctx
 * @param {{triage: {enabled: boolean, auto: boolean}, budget: {max_steps: number, max_tokens: number}}} config
 * @param {{db: object, bus: object, llm: object, ledger: object}} aisoc
 */
export function createService(ctx, config, aisoc) {
  const { db, bus, llm, ledger } = aisoc

  /**
   * 案例记忆（FEAT-126）：同规则/同实体的历史判决——分诊一致性的**事前**参考。
   * 轻量匹配（rule_id/entity 完全相等 + 加权排序），不上 embedding：
   * 同规则历史多判 fp 时，新告警分诊应看到这一事实（尤其规则 FP 率高的场景）。
   * 诚实边界：历史判决是参考不是结论——实体行为可能已变化，最终判决仍走 grounding 门。
   */
  function similarVerdicts(alert, { limit = 5 } = {}) {
    const lim = Math.max(1, Math.min(10, Number(limit) || 5))
    const scored = db.where('alerts', (a) => a.verdict && a.id !== alert.id)
      .map((a) => ({ a, score: (a.rule_id === alert.rule_id ? 2 : 0) + (a.entity === alert.entity ? 1 : 0) }))
      .filter((x) => x.score > 0)
      .sort((x, y) => y.score - x.score || String(y.a.created_at).localeCompare(String(x.a.created_at)))
      .slice(0, lim)
    const verdict_dist = {}
    for (const { a } of scored) verdict_dist[a.verdict] = (verdict_dist[a.verdict] ?? 0) + 1
    return {
      total: scored.length,
      verdict_dist,
      items: scored.map(({ a, score }) => ({
        alert_id: a.id,
        rule_id: a.rule_id,
        entity: a.entity,
        verdict: a.verdict,
        confidence: a.confidence ?? null,
        ai_summary: a.ai_summary ?? null,
        created_at: a.created_at,
        same_rule: a.rule_id === alert.rule_id,
        same_entity: a.entity === alert.entity,
        score,
      })),
    }
  }

  /** 分诊/调查 prompt 用紧凑形态（省 token：去 ai_summary 全文） */
  function pastForPrompt(alert, limit) {
    const past = similarVerdicts(alert, { limit })
    if (past.total === 0) return []
    return { verdict_dist: past.verdict_dist, items: past.items.map(({ alert_id, rule_id, entity, verdict, confidence, same_rule, same_entity }) => ({ alert_id, rule_id, entity, verdict, confidence, same_rule, same_entity })) }
  }

  /** 单告警分诊：一次 LLM/确定性调用 → grounding → 落告警 + 台账 */
  async function triageAlert(alertId, { trigger = 'auto' } = {}) {
    const alert = db.get('alerts', alertId)
    if (!alert) throw new AisocError('AISOC_NOT_FOUND', `告警不存在: ${alertId}`)
    if (alert.verdict) return { alertId, verdict: alert.verdict, deduped: true }

    const related = db.where('events', (e) => e.raw?.actor?.id === alert.entity)
      .slice(0, 20)
      .map(({ id, action, actor_kind, resource, location, outcome, severity, occurred_at }) =>
        ({ id, action, actor_kind, resource, location, outcome, severity, occurred_at }))
    const pastVerdicts = pastForPrompt(alert, 5)
    const promptPayload = { alert: { id: alert.id, rule_id: alert.rule_id, severity: alert.severity, entity: alert.entity, tactic: alert.tactic, technique: alert.technique }, related_events: related, past_verdicts: pastVerdicts }
    const run = ledger.startRun({ alert_id: alertId, model: llm.kind, kind: 'triage' })

    let verdict
    let path
    try {
      const res = await llm.complete({
        task: 'triage',
        system: '你是 SOC 分诊员。只依据给出的证据输出 JSON：{verdict: tp|fp|benign|needs_human, confidence: 0..1, rationale: 必须引用证据中的实体或规则id, recommended_actions: 动作词数组}。不得引入证据之外的实体。payload.past_verdicts 是同规则/同实体告警的历史判决，供参考但不盲从（实体行为可能已变化），且不得在 rationale 中引用其之外的实体。',
        payload: promptPayload,
      })
      // 台账记完整输入/输出：AI「当时看到什么、答了什么」可复现（append-only investigation_events + 哈希）
      ledger.appendStep(run.id, { kind: 'llm-call', input: { task: 'triage', alertId, payload: promptPayload }, output: res.text, tokens: res.usage?.total_tokens ?? 0 })
      const spent = ledger.getRun(run.id).total_tokens
      if (spent > config.budget.max_tokens) {
        ledger.finishRun(run.id, { verdict: 'budget_exceeded', status: 'budget_exceeded' })
        throw new AisocError('AISOC_BUDGET_EXCEEDED', `token 预算超限（${spent} > ${config.budget.max_tokens}）`)
      }
      const parsed = parseVerdictText(res.text).value
      verdict = groundVerdict(parsed, alert)
      path = res.path
    } catch (err) {
      // grounding 失败 / LLM 异常 → 诚实降级：needs_human + failed 路径（绝不编造结论）
      verdict = {
        verdict: 'needs_human', confidence: 0,
        rationale: `分诊未通过校验（${err.code ?? err.name}: ${err.message}），转人工`,
        recommended_actions: [],
      }
      path = 'failed'
      ledger.appendStep(run.id, { kind: 'grounding-failed', input: { alertId }, output: err.message })
    }

    if (ledger.getRun(run.id).total_tokens > config.budget.max_tokens) {
      // 预算超限：终止并标注（AiSOC budget 语义）；同样进审计链——谁触发、何时、超限事实
      ledger.finishRun(run.id, { verdict: 'budget_exceeded', status: 'budget_exceeded' })
      db.appendAudit({
        action: AUDIT.TRIAGE_EXECUTE,
        resource: 'alerts',
        resource_id: alertId,
        changes: { run_id: run.id, path: 'budget_exceeded', trigger },
      })
      throw new AisocError('AISOC_BUDGET_EXCEEDED', `token 预算超限`)
    }
    ledger.finishRun(run.id, { verdict: verdict.verdict })

    // 审计链留痕（防篡改 append-only）：判决结果 + 路径 + 台账 run 指针——
    // 审计可证「何时由谁触发、AI 判了什么」；完整输入/输出复现走台账（investigation_events，带哈希）
    db.appendAudit({
      action: AUDIT.TRIAGE_EXECUTE,
      resource: 'alerts',
      resource_id: alertId,
      changes: {
        run_id: run.id,
        verdict: verdict.verdict,
        confidence: verdict.confidence,
        path,
        trigger,
        recommended_actions: verdict.recommended_actions,
        rationale: verdict.rationale,
      },
    })

    db.update('alerts', alertId, {
      verdict: verdict.verdict,
      confidence: verdict.confidence,
      ai_score: verdict.confidence,
      ai_summary: verdict.rationale,
    })

    // needs_human（升级语义）→ 自动立案（cases.auto_create 可关；同告警去重，失败不阻断分诊主链路）
    let caseRef = null
    if (verdict.verdict === 'needs_human' && config.cases?.auto_create !== false) {
      try {
        caseRef = aisoc.corr?.createCase?.({
          title: `[${alert.severity ?? 'medium'}] ${alert.title ?? alertId}`,
          priority: alert.severity ?? 'medium',
          alert_ids: [alertId],
          incident_id: db.where('incidents', (i) => (i.alert_ids ?? []).includes(alertId))[0]?.id ?? null,
          source: 'triage-auto',
        })
      } catch { /* 立案失败仅留台账，主链路继续 */ }
    }

    const out = { alertId, runId: run.id, path, ...verdict, case: caseRef?.case?.id ?? null, case_deduped: caseRef?.deduped ?? null, trigger }
    bus.emit('aisoc/triage-completed', out)
    return out
  }

  /** 多步调查：收集证据 → 关联 → 结论（封闭步骤，预算内） */
  async function investigateAlert(alertId) {
    const alert = db.get('alerts', alertId)
    if (!alert) throw new AisocError('AISOC_NOT_FOUND', `告警不存在: ${alertId}`)
    const run = ledger.startRun({ alert_id: alertId, model: llm.kind, kind: 'investigation' })

    // step1 收集证据（确定性，不耗预算）
    const events = db.where('events', (e) => e.raw?.actor?.id === alert.entity || e.resource === alert.entity)
      .slice(0, 50)
      .map(({ id, action, actor_kind, resource, outcome, severity, occurred_at }) => ({ id, action, actor_kind, resource, outcome, severity, occurred_at }))
    ledger.appendStep(run.id, { kind: 'collect-evidence', input: { alertId }, output: { count: events.length } })

    // step2 关联（同 tactic 的其他告警）
    const related = db.where('alerts', (a) => a.entity === alert.entity && a.id !== alertId)
      .map((a) => ({ id: a.id, rule_id: a.rule_id, tactic: a.tactic }))
    ledger.appendStep(run.id, { kind: 'correlate', input: { entity: alert.entity }, output: { related_alerts: related.length } })

    // step3 结论（LLM 可用则总结，否则确定性；案例记忆一并注入）
    let report
    let tokens = 0
    const concludePayload = { alert: { entity: alert.entity, tactic: alert.tactic, rule_id: alert.rule_id }, events, related_alerts: related, past_verdicts: pastForPrompt(alert, 5) }
    try {
      const res = await llm.complete({
        task: 'conclude',
        system: '基于证据输出 JSON：{report: 简明调查报告，引用实体}',
        payload: concludePayload,
      })
      tokens = res.usage?.total_tokens ?? 0
      const parsed = parseVerdictText(res.text).value
      report = parsed?.report ?? res.text
    } catch {
      report = `调查完成：实体 ${alert.entity} 共 ${events.length} 条事件、${related.length} 条关联告警，建议人工复核。`
    }
    if (tokens > config.budget.max_tokens) {
      ledger.finishRun(run.id, { verdict: 'budget_exceeded', status: 'budget_exceeded' })
      throw new AisocError('AISOC_BUDGET_EXCEEDED', `token 预算超限`)
    }
    ledger.appendStep(run.id, { kind: 'conclude', input: { task: 'conclude', payload: concludePayload }, output: report, tokens })
    ledger.finishRun(run.id, { verdict: 'report' })
    // 调查完成进审计链：报告全文 + run 指针（证据收集/关联/结论全过程在台账可回放）
    db.appendAudit({
      action: AUDIT.TRIAGE_INVESTIGATE,
      resource: 'alerts',
      resource_id: alertId,
      changes: { run_id: run.id, report, events: events.length, related_alerts: related.length },
    })
    return { alertId, runId: run.id, report, steps: ledger.events(run.id).length }
  }

  if (config.triage.auto) {
    bus.on('aisoc/alert-fused', (payload) => {
      Promise.resolve(triageAlert(payload.alert_id, { trigger: 'auto' })).catch(() => { /* 分诊失败不阻塞主链路；台账已留痕 */ })
    })
  }

  return { triageAlert, investigateAlert, similarVerdicts }
}
