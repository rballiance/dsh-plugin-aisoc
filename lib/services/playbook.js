/**
 * aisoc.playbook — Playbook 引擎 Service（FEAT-110）
 * 复刻自：AiSOC services/playbooks——
 * 三开关（enabled/auto/tenant_enabled 默认关）、approve 步骤持久暂停（审批落库，
 * dispose/崩溃/重载后由启动补偿恢复）、审批 TTL 过期、动作幂等、步骤上下文模板替换。
 */

import { newId } from './db.js'
import { AUDIT } from '../audit-actions.js'
import { AisocError } from '../errors.js'
import { STARTER_PLAYBOOKS } from '../../data/starter-playbooks.js'

/**
 * @param {object} ctx
 * @param {{playbook: {enabled: boolean, auto: boolean, tenant_enabled: boolean, approval_ttl_ms: number}}} config
 * @param {{db: object, bus: object, actions?: object, intel?: object, notify: Function, scheduler: object}} aisoc
 */
export function createService(ctx, config, aisoc) {
  const { db, bus } = aisoc
  /** @type {Map<string, object>} playbook_id → 定义 */
  const defs = new Map()

  function deploy(list) {
    const results = []
    for (const p of list) {
      if (!p?.id || !Array.isArray(p?.steps) || p.steps.length === 0) {
        results.push({ id: p?.id ?? '(unnamed)', accepted: false, reason: '需要 id 与非空 steps' })
        continue
      }
      const prev = db.get('playbooks', p.id)
      // upsert（幂等播种）：持久存储下重启会重播 starter 集，已存在时 update 保留 overlay 开关
      const row = {
        id: p.id, name: p.name ?? p.id, version: p.version ?? '0.0.0',
        trigger: p.trigger ?? {}, steps: p.steps,
        auto_trigger: prev?.auto_trigger ?? (p.auto_trigger ? 1 : 0),
        tenant_enabled: prev?.tenant_enabled ?? (config.playbook.tenant_enabled ? 1 : 0),
        deployed: 1,
      }
      if (prev) db.update('playbooks', p.id, row)
      else db.insert('playbooks', row)
      results.push({ id: p.id, accepted: true })
    }
    refresh()
    return results
  }

  function refresh() {
    defs.clear()
    for (const row of db.all('playbooks').filter((p) => p.deployed)) defs.set(row.id, row)
  }

  /** 上下文模板替换：{{alert_id}} {{entity}} {{ioc_value}} 等 */
  function render(tpl, context) {
    if (typeof tpl !== 'string') return tpl
    return tpl.replace(/\{\{(\w+)\}\}/g, (_, k) => String(context[k] ?? ''))
  }

  function resolveParams(params, context) {
    const out = {}
    for (const [k, v] of Object.entries(params ?? {})) out[k] = render(v, context)
    return out
  }

  function startRun(playbookId, alertId, { trigger = 'manual' } = {}) {
    const pb = defs.get(playbookId)
    if (!pb) throw new AisocError('AISOC_NOT_FOUND', `Playbook 不存在或未部署: ${playbookId}`)
    const alert = db.get('alerts', alertId)
    if (!alert) throw new AisocError('AISOC_NOT_FOUND', `告警不存在: ${alertId}`)
    if (trigger === 'auto' && (!pb.auto_trigger || !config.playbook.auto || !config.playbook.tenant_enabled)) {
      throw new AisocError('AISOC_DISABLED', '自动触发未满足：playbook.auto_trigger / config.playbook.auto / tenant_enabled 需同时成立')
    }
    // 同一告警同一 playbook 单活 run（防重复链）
    const dup = db.where('playbook_runs', (r) => r.playbook_id === playbookId && r.alert_id === alertId && ['running', 'waiting_approval'].includes(r.status))[0]
    if (dup) return { runId: dup.id, deduped: true }

    const run = db.insert('playbook_runs', {
      id: newId('pbr'),
      playbook_id: playbookId,
      alert_id: alertId,
      status: 'running',
      current_step: 0,
      context: { alert_id: alertId, entity: alert.entity, tactic: alert.tactic, ioc_value: null, approvals: {} },
      pause_deadline: null,
      started_at: new Date().toISOString(),
      updated_at: new Date().toISOString(),
    })
    return { run_id: run.id, deduped: false }
  }

  /** 执行一步；approve 步骤 → 持久暂停 */
  async function execStep(run, step, stepIndex) {
    const context = run.context
    switch (step.type) {
      case 'notify': {
        const r = await aisoc.notify({ idempotency_key: `${run.id}:${stepIndex}:notify`, subject: render(step.subject, context), body: render(step.body, context) })
        return { notify: { channel: r.channel, delivered: r.delivered } }
      }
      case 'enrich': {
        if (!aisoc.intel) return { enrich: 'skipped:intel-disabled' }
        // 从告警关联事件里找第一个 IOC 形态的值做富化尝试
        const ev = db.where('events', (e) => e.raw?.actor?.id === context.entity)[0]
        const cand = ev?.raw?.domain ?? ev?.raw?.dst ?? null
        const hit = cand ? (() => { try { return aisoc.intel.enrich(cand) } catch { return { found: false } } })() : { found: false }
        if (hit.found) context.ioc_value = hit.matches[0].ioc_value
        return { enrich: hit.found ? { ioc: context.ioc_value } : { found: false } }
      }
      case 'ticket': {
        const row = {
          id: `tkt_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 8)}`,
          title: render(step.title, context), description: render(step.description ?? '', context),
          status: 'open', alert_id: context.alert_id,
          created_at: new Date().toISOString(), updated_at: new Date().toISOString(),
        }
        db.insert('tickets', row)
        return { ticket_id: row.id }
      }
      case 'approve': {
        const ap = db.insert('approvals', {
          id: newId('apr'),
          run_id: run.id,
          step_index: stepIndex,
          status: 'pending',
          requested_by: 'playbook',
          decided_by: null,
          decided_at: null,
          outcome_note: render(step.prompt ?? '', context),
          created_at: new Date().toISOString(),
        })
        context.approvals[stepIndex] = ap.id
        return { approval_id: ap.id }
      }
      case 'action': {
        const approvalId = context.approvals[stepIndex - 1] ?? null // approve 后紧跟 action：携带批准凭据
        const r = await aisoc.actions.execute({
          verb: step.verb,
          params: resolveParams(step.params, context),
          idempotency_key: `${run.id}:${stepIndex}`,
          approval_id: approvalId,
          run_id: run.id,
        })
        return { action: r }
      }
      default:
        throw new AisocError('AISOC_SCHEMA_REFUSED', `不支持的步骤类型 ${step.type}（12 步骤子集之外）`)
    }
  }

  /** 驱动 run：逐步执行直到 approve 暂停或完成 */
  async function processRun(runId) {
    let run = db.get('playbook_runs', runId)
    if (!run) throw new AisocError('AISOC_NOT_FOUND', `run 不存在: ${runId}`)
    const pb = defs.get(run.playbook_id)
    const steps = pb.steps
    const context = run.context
    while (run.current_step < steps.length) {
      const idx = run.current_step
      const step = steps[idx]
      if (step.type === 'approve') {
        const out = await execStep(run, step, idx)
        db.update('playbook_runs', runId, {
          status: 'waiting_approval',
          current_step: idx + 1, // 暂停在 approve 之后，批准后继续
          context,
          pause_deadline: new Date(Date.now() + config.playbook.approval_ttl_ms).toISOString(),
          updated_at: new Date().toISOString(),
        })
        bus.emit('aisoc/approval-requested', { run_id: runId, approval_id: out.approval_id, prompt: step.prompt })
        return { run_id: runId, status: 'waiting_approval', approval_id: out.approval_id }
      }
      const out = await execStep(run, step, idx)
      context.last_output = out
      run = db.update('playbook_runs', runId, { current_step: idx + 1, context, updated_at: new Date().toISOString() })
    }
    db.update('playbook_runs', runId, { status: 'completed', updated_at: new Date().toISOString(), pause_deadline: null })
    bus.emit('aisoc/playbook-completed', { run_id: runId })
    return { run_id: runId, status: 'completed' }
  }

  /** 审批决议：approved → 恢复执行；rejected → 终止 */
  async function decideApproval(approvalId, decision, { decided_by = 'user', outcome_note = '' } = {}) {
    const ap = db.get('approvals', approvalId)
    if (!ap) throw new AisocError('AISOC_NOT_FOUND', `审批不存在: ${approvalId}`)
    if (ap.status !== 'pending') throw new AisocError('AISOC_BAD_REQUEST', `审批已决议（${ap.status}），不可重复决议`)
    if (!['approved', 'rejected'].includes(decision)) throw new AisocError('AISOC_BAD_REQUEST', 'decision 必须是 approved|rejected')
    db.update('approvals', approvalId, { status: decision, decided_by, decided_at: new Date().toISOString(), outcome_note })
    db.appendAudit({ action: AUDIT.APPROVAL_DECIDED, resource: 'approvals', resource_id: approvalId, changes: { decision, decided_by } })

    const run = db.get('playbook_runs', ap.run_id)
    if (decision === 'rejected') {
      db.update('playbook_runs', run.id, { status: 'rejected', updated_at: new Date().toISOString(), pause_deadline: null })
      return { run_id: run.id, status: 'rejected' }
    }
    db.update('playbook_runs', run.id, { status: 'running', updated_at: new Date().toISOString(), pause_deadline: null })
    return processRun(run.id)
  }

  /** 审批 TTL 过期（调度 + 启动补偿都走这里） */
  function expireApprovals() {
    const now = Date.now()
    let expired = 0
    for (const run of db.where('playbook_runs', (r) => r.status === 'waiting_approval')) {
      if (run.pause_deadline && Date.parse(run.pause_deadline) < now) {
        for (const ap of db.where('approvals', (a) => a.run_id === run.id && a.status === 'pending')) {
          db.update('approvals', ap.id, { status: 'expired', decided_at: new Date().toISOString(), outcome_note: '审批超时自动过期' })
        }
        db.update('playbook_runs', run.id, { status: 'expired', updated_at: new Date().toISOString(), pause_deadline: null })
        expired++
      }
    }
    return { expired }
  }

  // 审批时钟：60s 周期 + 启动补偿（崩溃/重载后立刻清一次）
  expireApprovals()
  aisoc.scheduler.every(60000, () => {
    try { expireApprovals() } catch { /* 落库层异常由下一次补偿兜底 */ }
  }, 'playbook-approval-clock')

  const listPlaybooks = () => [...defs.values()].map(({ steps, ...rest }) => ({ ...rest, step_count: steps.length }))
  const listRuns = ({ status, limit = 50 } = {}) =>
    db.all('playbook_runs').filter((r) => !status || r.status === status).slice(0, limit)
  const listPendingApprovals = () => db.where('approvals', (a) => a.status === 'pending')

  // 部署 starter 集（保留既有 overlay 状态）
  deploy(STARTER_PLAYBOOKS)

  // auto 门全开时订阅告警自动启动
  if (config.playbook.auto && config.playbook.tenant_enabled) {
    bus.on('aisoc/alert-fused', (payload) => {
      const alert = db.get('alerts', payload.alert_id)
      if (!alert) return
      for (const pb of defs.values()) {
        if (pb.trigger?.tactic && pb.trigger.tactic === alert.tactic && pb.auto_trigger) {
          Promise.resolve(startRun(pb.id, alert.id, { trigger: 'auto' }).then((r) => (r.deduped ? r : processRun(r.runId)))).catch(() => { /* 不阻塞主链 */ })
        }
      }
    })
  }

  return { startRun, processRun, decideApproval, expireApprovals, listPlaybooks, listRuns, listPendingApprovals, deploy }
}
