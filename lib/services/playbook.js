/**
 * aisoc.playbook — Playbook 引擎 Service（FEAT-110）
 * 复刻自：AiSOC services/playbooks——
 * 三开关（enabled/auto/tenant_enabled 默认关）、approve 步骤持久暂停（审批落库，
 * dispose/崩溃/重载后由启动补偿恢复）、审批 TTL 过期、动作幂等、步骤上下文模板替换。
 * v8 控制流（gap 分析 P0）：wait（定时暂停恢复）/ condition（结构化比较，无 eval）/
 * parallel（子步骤并发合流）/ loop（items 迭代，上限 50）——嵌套内禁止 approve（审批必须顶层可恢复）。
 */

import { newId } from './db.js'
import { AUDIT } from '../audit-actions.js'
import { AisocError } from '../errors.js'
import { STARTER_PLAYBOOKS } from '../../data/starter-playbooks.js'

/** loop 迭代上限（防爆炸；超出部分截断并诚实返回） */
export const LOOP_MAX_ITEMS = 50
/** wait 最小暂停时长 ms */
export const WAIT_MIN_MS = 1000

/** 条件比较封闭算子表（无 eval/无 Function——拒绝近似） */
export const CONDITION_OPS = {
  eq: (a, b) => norm(a) === norm(b),
  ne: (a, b) => norm(a) !== norm(b),
  contains: (a, b) => norm(a).includes(norm(b)),
  gt: (a, b) => numPair(a, b) !== null && numPair(a, b)[0] > numPair(a, b)[1],
  gte: (a, b) => numPair(a, b) !== null && numPair(a, b)[0] >= numPair(a, b)[1],
  lt: (a, b) => numPair(a, b) !== null && numPair(a, b)[0] < numPair(a, b)[1],
  le: (a, b) => numPair(a, b) !== null && numPair(a, b)[0] <= numPair(a, b)[1],
}

function norm(v) {
  if (v === undefined || v === null) return ''
  if (typeof v === 'object') return JSON.stringify(v)
  return String(v)
}

function numPair(a, b) {
  const na = Number(a)
  const nb = Number(b)
  return Number.isFinite(na) && Number.isFinite(nb) ? [na, nb] : null
}

/** 嵌套步骤校验：parallel/loop 子步骤内禁止 approve（审批必须顶层可恢复）；嵌套深度限 1 */
export function validateStepTree(steps) {
  for (const step of steps ?? []) {
    if (step?.type === 'approve') continue
    const nested = step?.type === 'parallel' ? step.steps : (step?.type === 'loop' ? step.body : null)
    if (!nested) continue
    if (!Array.isArray(nested)) return `步骤 ${step.type} 的子步骤必须是数组`
    for (const sub of nested) {
      if (sub?.type === 'approve') return 'approve 不允许出现在 parallel/loop 子步骤内（审批必须顶层可恢复）'
      if (sub?.type === 'parallel' || sub?.type === 'loop') return '嵌套深度限 1：parallel/loop 子步骤内不允许再嵌 parallel/loop'
    }
  }
  return null
}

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
      const invalid = validateStepTree(p.steps)
      if (invalid) {
        results.push({ id: p.id, accepted: false, reason: invalid })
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

  /** 上下文模板替换：{{alert_id}} {{entity}} {{ioc_value}} 等；支持点路径 {{raw.actor.id}} */
  function render(tpl, context) {
    if (typeof tpl !== 'string') return tpl
    return tpl.replace(/\{\{([\w.]+)\}\}/g, (_, path) => {
      let cur = context
      for (const part of path.split('.')) {
        if (cur === null || typeof cur !== 'object') return ''
        cur = cur[part]
      }
      return cur === undefined || cur === null ? '' : String(cur)
    })
  }

  /** 取模板的原始值（非字符串化）：整个模板恰为 {{path}} 时返回解析值本体（数组/对象保留）——loop items 用 */
  function resolveValue(tpl, context) {
    if (typeof tpl === 'string') {
      const m = /^\{\{([\w.]+)\}\}$/.exec(tpl.trim())
      if (m) {
        let cur = context
        for (const part of m[1].split('.')) {
          if (cur === null || typeof cur !== 'object') return undefined
          cur = cur[part]
        }
        return cur
      }
    }
    return tpl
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
    // 同一告警同一 playbook 单活 run（防重复链；waiting_timer 也是活态）
    const dup = db.where('playbook_runs', (r) => r.playbook_id === playbookId && r.alert_id === alertId && ['running', 'waiting_approval', 'waiting_timer'].includes(r.status))[0]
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

  /**
   * 执行一步；approve 步骤 → 持久暂停（processRun 特判）。
   * stepKey：幂等键的步骤唯一标识——顶层步骤 = 索引字符串；嵌套步骤 = "父索引:子索引" 或 "父索引#迭代:子索引"。
   */
  async function execStep(run, step, stepIndex, stepKey = String(stepIndex)) {
    const context = run.context
    switch (step.type) {
      case 'notify': {
        const r = await aisoc.notify({ idempotency_key: `${run.id}:${stepKey}:notify`, subject: render(step.subject, context), body: render(step.body, context) })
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
        context.last_approval = ap.id // 子步骤（parallel/loop）内的 action 也可引用最近一次顶层批准
        return { approval_id: ap.id }
      }
      case 'action': {
        // approve 后紧跟 action：携带批准凭据；嵌套步骤回退到最近一次顶层批准
        const approvalId = context.approvals[stepIndex - 1] ?? context.last_approval ?? null
        const r = await aisoc.actions.execute({
          verb: step.verb,
          params: resolveParams(step.params, context),
          idempotency_key: `${run.id}:${stepKey}`,
          approval_id: approvalId,
          run_id: run.id,
        })
        return { action: r }
      }
      // —— v8 控制流 ——
      case 'wait': {
        // 暂停语义在 processRun 特判（同 approve）；这里只做声明校验
        const ms = Number(step.duration_ms)
        if (!Number.isFinite(ms) || ms < WAIT_MIN_MS) {
          throw new AisocError('AISOC_SCHEMA_REFUSED', `wait 需要 duration_ms >= ${WAIT_MIN_MS}`)
        }
        return { wait: { duration_ms: ms } }
      }
      case 'condition': {
        const op = CONDITION_OPS[step.op]
        if (!op) throw new AisocError('AISOC_SCHEMA_REFUSED', `condition.op 必须是 ${Object.keys(CONDITION_OPS).join('/')}`)
        const left = resolveValue(step.left, context)
        const right = resolveValue(step.right, context)
        const passed = op(left, right)
        return { condition: { passed, on_false: step.on_false ?? 'skip_next' } }
      }
      case 'parallel': {
        const subSteps = Array.isArray(step.steps) ? step.steps : []
        const outputs = await Promise.all(subSteps.map((sub, i) => execStep(run, sub, stepIndex, `${stepIndex}:${i}`).then((out) => {
          context.last_output = out
          return out
        })))
        context.parallel ??= {}
        context.parallel[stepIndex] = outputs
        return { parallel: { branches: outputs.length, outputs } }
      }
      case 'loop': {
        const raw = resolveValue(step.items, context)
        const items = Array.isArray(raw) ? raw : (raw === undefined || raw === null || raw === '' ? [] : [raw])
        if (items.length > LOOP_MAX_ITEMS) {
          throw new AisocError('AISOC_SCHEMA_REFUSED', `loop items 超上限 ${LOOP_MAX_ITEMS}（实际 ${items.length}）——拒绝近似截断`)
        }
        const itemKey = typeof step.item_key === 'string' && step.item_key ? step.item_key : 'item'
        const body = Array.isArray(step.body) ? step.body : []
        const outputs = []
        const prevItem = context[itemKey]
        try {
          for (const [itemIdx, it] of items.entries()) {
            context[itemKey] = it
            for (const [i, sub] of body.entries()) {
              const out = await execStep(run, sub, stepIndex, `${stepIndex}#${itemIdx}:${i}`)
              outputs.push(out)
              context.last_output = out
            }
          }
        } finally {
          context[itemKey] = prevItem // 迭代变量用后还原（不污染后续步骤模板）
        }
        return { loop: { iterations: items.length, outputs } }
      }
      default:
        throw new AisocError('AISOC_SCHEMA_REFUSED', `不支持的步骤类型 ${step.type}（支持：notify/enrich/ticket/approve/action/wait/condition/parallel/loop）`)
    }
  }

  /** 驱动 run：逐步执行直到 approve/wait 暂停、condition 停止或完成 */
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
      if (step.type === 'wait') {
        const ms = Math.max(WAIT_MIN_MS, Number(step.duration_ms) || 60000)
        db.update('playbook_runs', runId, {
          status: 'waiting_timer',
          current_step: idx + 1, // 暂停在 wait 之后，到点续跑
          context,
          pause_deadline: new Date(Date.now() + ms).toISOString(),
          updated_at: new Date().toISOString(),
        })
        return { run_id: runId, status: 'waiting_timer', resume_at: new Date(Date.now() + ms).toISOString() }
      }
      const out = await execStep(run, step, idx)
      context.last_output = out
      if (step.type === 'condition' && out.condition) {
        if (!out.condition.passed && out.condition.on_false === 'stop') {
          db.update('playbook_runs', runId, { status: 'stopped', updated_at: new Date().toISOString(), pause_deadline: null })
          return { run_id: runId, status: 'stopped', at_step: idx }
        }
        if (!out.condition.passed) {
          // skip_next：跳过紧随的 else 步骤（current_step 前进 2）
          run = db.update('playbook_runs', runId, { current_step: idx + 2, context, updated_at: new Date().toISOString() })
          continue
        }
      }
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

  /** wait 到点唤醒（与审批过期共用 60s 时钟；wait 到点是恢复不是过期） */
  function resumeWaits() {
    const now = Date.now()
    let resumed = 0
    for (const run of db.where('playbook_runs', (r) => r.status === 'waiting_timer')) {
      if (!run.pause_deadline || Date.parse(run.pause_deadline) > now) continue
      db.update('playbook_runs', run.id, { status: 'running', pause_deadline: null, updated_at: new Date().toISOString() })
      resumed++
      Promise.resolve(processRun(run.id)).catch(() => { /* 续跑失败由下一次补偿兜底 */ })
    }
    return { resumed }
  }

  // 治理时钟：60s 周期 + 启动补偿（崩溃/重载后立刻清一次审批过期、唤醒到期 wait）
  expireApprovals()
  resumeWaits()
  aisoc.scheduler.every(60000, () => {
    try { expireApprovals() } catch { /* 落库层异常由下一次补偿兜底 */ }
    try { resumeWaits() } catch { /* 同上 */ }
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

  return { startRun, processRun, decideApproval, expireApprovals, resumeWaits, listPlaybooks, listRuns, listPendingApprovals, deploy }
}
