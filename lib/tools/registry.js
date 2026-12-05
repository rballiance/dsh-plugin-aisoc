/**
 * Agent 工具面（P2 读工具 + 摄取/检索）——薄壳模式（架构文档 §5）
 * 只做：参数校验 → 调 ctx.aisoc.* → 结果裁剪 → 统一 {ok, data|error} 包装。
 * 宿主 ctx.tools.define 存在则注册到宿主；否则进程内注册表（ aisoc.tools.name.execute）。
 * 工具描述必须写「何时用/何时不用」——模型选型依据。
 */

import { AisocError } from '../errors.js'
import { AUDIT } from '../audit-actions.js'
import { newId } from '../services/db.js'
import { DEMO_ASSETS, DEMO_TENANT, allAttackEvents, BENIGN_EVENTS } from '../../data/demo-fixtures.js'

function define(name, description, parameters, execute) {
  return { name, description, parameters, execute }
}

/** 统一包装：任何异常 → {ok:false, error:{code,message,hint}}；绝不向模型抛原始栈 */
async function safe(execute, args) {
  try {
    return { ok: true, data: await execute(args ?? {}) }
  } catch (err) {
    return {
      ok: false,
      error: {
        code: err instanceof AisocError ? err.code : 'AISOC_SERVER_ERROR',
        message: err.message,
        hint: err.hint,
      },
    }
  }
}

/** 结果裁剪：列表类工具统一 shape，防止大结果进模型上下文 */
function page(rows, limit) {
  return { total: rows.length, items: rows.slice(0, limit) }
}

/** 宿主工具的统一 output 声明（所有工具经 safe() 返回 {ok,data|error}，共用一份） */
const TOOL_OUTPUT = {
  schema: {
    type: 'object',
    properties: {
      ok: { type: 'boolean' },
      data: { type: 'object' },
      error: { type: 'object', properties: { code: { type: 'string' }, message: { type: 'string' }, hint: { type: 'string' } } },
    },
    // 标准 JSON Schema：required 是对象级的字符串数组（写在属性内的 required: true 会被
    // dsh-tools 的严格校验拒绝："required is not supported on type boolean"）
    required: ['ok'],
  },
  render: (_args, value) => [{ type: 'text', text: JSON.stringify(value ?? null) }],
}

const P_STR = (desc) => ({ type: 'string', description: desc })
const P_INT = (desc) => ({ type: 'integer', description: desc })

/**
 * @param {{db: object, ingest?: object, detect?: object, corr?: object, intel?: object}} aisoc
 * @param {object} config
 */
export function buildToolDefs(aisoc) {
  const need = (svc, feature) => {
    if (!aisoc[svc]) throw new AisocError('AISOC_DISABLED', `功能「${feature}」需要 ${svc} Service（当前配置已禁用）`)
    return aisoc[svc]
  }

  return [
    // —— 告警（FEAT-007/008 语义，指向本地表）——
    define('aisoc_list_alerts',
      '列出告警。何时用：排查当前威胁面。何时不用：已知告警 id 时直接用 aisoc_get_alert_detail。',
      { type: 'object', properties: { status: P_STR('open|closed|suppressed'), severity: P_STR('informational|low|medium|high|critical'), limit: P_INT('默认 50，上限 200') }, required: [] },
      async ({ status = 'open', severity, limit = 50 }) => {
        const rows = need('db', '告警').where('alerts', (a) => a.status === status && (!severity || a.severity === severity))
        return page(rows.sort((a, b) => (b.created_at ?? '').localeCompare(a.created_at ?? '')), Math.min(limit, 200))
      }),
    define('aisoc_get_alert_detail',
      '取单条告警详情（含分诊结论与关联事件簇）。何时用：分析特定告警。',
      { type: 'object', properties: { id: P_STR('告警 id') }, required: ['id'] },
      async ({ id }) => {
        const alert = need('db', '告警').get('alerts', id)
        if (!alert) throw new AisocError('AISOC_NOT_FOUND', `告警不存在: ${id}`)
        const incident = alert.incident_id ? aisoc.db.get('incidents', alert.incident_id) : null
        return { alert, related_alert_ids: incident?.alert_ids ?? [], correlation_key: incident?.correlation_key ?? null }
      }),

    // —— 资产（FEAT-009/010 语义）——
    define('aisoc_list_assets', '列出资产清单。', { type: 'object', properties: { limit: P_INT('默认 100') }, required: [] },
      async ({ limit = 100 }) => page(need('db', '资产').all('assets'), limit)),
    define('aisoc_get_asset_detail', '取单个资产详情。', { type: 'object', properties: { id: P_STR('资产 id') }, required: ['id'] },
      async ({ id }) => {
        const asset = need('db', '资产').get('assets', id)
        if (!asset) throw new AisocError('AISOC_NOT_FOUND', `资产不存在: ${id}`)
        return asset
      }),

    // —— 工单（FEAT-011/012 语义，本地 tickets 表）——
    define('aisoc_create_ticket', '为告警创建工单跟进。', { type: 'object', properties: { title: P_STR('标题'), description: P_STR('描述'), alert_id: P_STR('可选：关联告警') }, required: ['title'] },
      async ({ title, description = '', alert_id = null }) => {
        const db = need('db', '工单')
        if (alert_id && !db.get('alerts', alert_id)) throw new AisocError('AISOC_NOT_FOUND', `告警不存在: ${alert_id}`)
        const row = { id: `tkt_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 8)}`, title, description, status: 'open', alert_id, created_at: new Date().toISOString(), updated_at: new Date().toISOString() }
        db.insert('tickets', row)
        db.appendAudit({ action: AUDIT.TICKET_CREATE, resource: 'tickets', resource_id: row.id, changes: { title } })
        return row
      }),
    define('aisoc_update_ticket', '更新工单状态。status 取值 open|in_progress|resolved|closed|rejected|duplicated。',
      { type: 'object', properties: { id: P_STR('工单 id'), status: P_STR('新状态'), note: P_STR('可选备注') }, required: ['id', 'status'] },
      async ({ id, status, note }) => {
        const db = need('db', '工单')
        const allowed = ['open', 'in_progress', 'resolved', 'closed', 'rejected', 'duplicated']
        if (!allowed.includes(status)) throw new AisocError('AISOC_BAD_REQUEST', `status 必须是 ${allowed.join('|')}`)
        const cur = db.get('tickets', id)
        if (!cur) throw new AisocError('AISOC_NOT_FOUND', `工单不存在: ${id}`)
        const row = db.update('tickets', id, { status, updated_at: new Date().toISOString() })
        if (note) db.insert('case_notes', { id: newId('note'), case_id: id, author: 'agent', body: note, created_at: new Date().toISOString() })
        db.appendAudit({ action: AUDIT.TICKET_UPDATE, resource: 'tickets', resource_id: id, changes: { status, note } })
        return row
      }),
    define('aisoc_add_judge_note', '给告警追加人工/Agent 判读备注。', { type: 'object', properties: { alert_id: P_STR('告警 id'), note: P_STR('备注内容') }, required: ['alert_id', 'note'] },
      async ({ alert_id, note }) => {
        const db = need('db', '告警')
        if (!db.get('alerts', alert_id)) throw new AisocError('AISOC_NOT_FOUND', `告警不存在: ${alert_id}`)
        db.insert('case_notes', { id: newId('note'), case_id: alert_id, author: 'agent', body: note, created_at: new Date().toISOString() })
        return { alert_id, noted: true }
      }),

    // —— 摄取与检索（封闭过滤，无自由查询——架构文档 §5.1）——
    define('aisoc_ingest_events', '批量摄取事件（同形于 POST /v1/ingest/batch）。何时用：接入遥测或回放。', {
      type: 'object',
      properties: { events: { type: 'array', description: '事件数组' }, tenant: P_STR('租户，默认 default'), synthetic: { type: 'boolean', description: '演示数据标记' } },
      required: ['events'],
    },
      async ({ events, tenant = 'default', synthetic = false }) => need('ingest', '摄取').ingest(events, { tenant, synthetic })),
    define('aisoc_search_events', '按封闭字段检索事件（投影五元组/severity/时间窗）。不支持自由文本查询。',
      {
        type: 'object',
        properties: {
          action: P_STR('精确匹配'), actor_kind: P_STR('user|service|device|process|unknown'),
          resource: P_STR('精确匹配'), outcome: P_STR('success|failure|attempt'),
          severity: P_STR('精确匹配'), since: P_STR('ISO 时间下界'), until: P_STR('ISO 时间上界'), limit: P_INT('默认 50'),
        }, required: [],
      },
      async (f) => {
        const rows = need('db', '检索').where('events', (e) =>
          (!f.action || e.action === f.action) &&
          (!f.actor_kind || e.actor_kind === f.actor_kind) &&
          (!f.resource || e.resource === f.resource) &&
          (!f.outcome || e.outcome === f.outcome) &&
          (!f.severity || e.severity === f.severity) &&
          (!f.since || e.occurred_at >= f.since) &&
          (!f.until || e.occurred_at <= f.until))
        return page(rows.sort((a, b) => (b.occurred_at ?? '').localeCompare(a.occurred_at ?? '')), Math.min(f.limit ?? 50, 200))
      }),

    // —— 关联与规则 ——
    define('aisoc_list_incidents', '列出事件簇（关联成组的告警）。', { type: 'object', properties: { limit: P_INT('默认 50') }, required: [] },
      async ({ limit = 50 }) => page(need('db', '关联').all('incidents').reverse(), limit)),
    define('aisoc_get_incident', '取单个事件簇及其告警明细。', { type: 'object', properties: { id: P_STR('incident id') }, required: ['id'] },
      async ({ id }) => {
        const db = need('db', '关联')
        const inc = db.get('incidents', id)
        if (!inc) throw new AisocError('AISOC_NOT_FOUND', `incident 不存在: ${id}`)
        return { incident: inc, alerts: (inc.alert_ids ?? []).map((aid) => db.get('alerts', aid)).filter(Boolean) }
      }),
    define('aisoc_list_rules', '列出检测规则目录。', { type: 'object', properties: {}, required: [] },
      async () => ({ total: 0, items: need('detect', '检测').listRules().map(({ match, ...rest }) => rest) })),
    define('aisoc_get_rule', '取单条规则详情（含 match 声明）。', { type: 'object', properties: { id: P_STR('规则 id') }, required: ['id'] },
      async ({ id }) => {
        const rule = need('detect', '检测').listRules().find((r) => r.id === id)
        if (!rule) throw new AisocError('AISOC_NOT_FOUND', `规则不存在: ${id}`)
        return rule
      }),
    define('aisoc_rule_stats', '规则启用/抑制状态。', { type: 'object', properties: {}, required: [] },
      async () => need('detect', '检测').ruleStats()),

    // —— 情报（FEAT-014 语义）——
    define('aisoc_list_iocs', '列出本地 IOC 库。', { type: 'object', properties: { limit: P_INT('默认 100') }, required: [] },
      async ({ limit = 100 }) => page(need('intel', '情报').listIocs({ limit }), limit)),
    define('aisoc_enrich_ioc', '富化 IOC：本地情报库优先；未命中且配置了外部源（intel.abuseipdb_api_key / intel.virustotal_api_key）时自动查询 AbuseIPDB（IP 信誉）/VirusTotal（IP/域名/hash 多引擎）。何时用：分析中遇到可疑 IP/域名/hash。返回 source 诚实标注数据源；未命中且无外部源会明确报 NOT_FOUND（不编造）。',
      { type: 'object', properties: { value: P_STR('IOC 值，如 185.220.101.1 / evil.example.com / sha256') }, required: ['value'] },
      async ({ value }) => need('intel', '情报').enrichIoc(value)),

    // —— 演示数据 ——
    define('aisoc_load_demo_data', '加载六场景演示数据（走真实管道，is_synthetic=1）。何时用：空环境快速体验。',
      { type: 'object', properties: {}, required: [] },
      async () => {
        const db = need('db', '演示')
        const ingest = need('ingest', '演示')
        for (const a of DEMO_ASSETS) {
          if (!db.get('assets', a.id)) db.insert('assets', { ...a, last_seen: new Date().toISOString() })
        }
        const res = ingest.ingest(allAttackEvents(), { tenant: DEMO_TENANT, synthetic: true })
        const benign = ingest.ingest(BENIGN_EVENTS, { tenant: DEMO_TENANT, synthetic: true })
        return { attack_accepted: res.accepted, benign_accepted: benign.accepted, tenant: DEMO_TENANT }
      }),

    // —— AI 分诊与调查（FEAT-108/109）——
    define('aisoc_triage_alert', '对告警做 AI 分诊（verdict/confidence/rationale + grounding 校验）。何时用：需要初步定性。结果如实标注判决路径（llm/byok/deterministic/failed）。',
      { type: 'object', properties: { alert_id: P_STR('告警 id') }, required: ['alert_id'] },
      async ({ alert_id }) => need('triage', '分诊').triageAlert(alert_id, { trigger: 'manual' })),
    define('aisoc_investigate_alert', '对告警做多步调查（收集证据→关联→结论，全程入台账）。何时用：分诊为 tp/needs_human 后需要更多上下文。',
      { type: 'object', properties: { alert_id: P_STR('告警 id') }, required: ['alert_id'] },
      async ({ alert_id }) => need('triage', '分诊').investigateAlert(alert_id)),
    define('aisoc_similar_verdicts', '案例记忆：列出与某告警同规则/同实体的历史判决（verdict 分布 + 最近条目，同规则优先）。何时用：分诊/调查前查同类告警的历史定性，保持判决一致性（例：同规则历史上多为 fp）。',
      { type: 'object', properties: { alert_id: P_STR('告警 id'), limit: P_INT('默认 5，上限 10') }, required: ['alert_id'] },
      async ({ alert_id, limit }) => {
        const alert = aisoc.db.get('alerts', alert_id)
        if (!alert) throw new AisocError('AISOC_NOT_FOUND', `告警不存在: ${alert_id}`)
        return need('triage', '分诊').similarVerdicts(alert, { limit })
      }),
    define('aisoc_list_runs', '列出调查/分诊 run（台账）。', { type: 'object', properties: { alert_id: P_STR('可选过滤'), limit: P_INT('默认 50') }, required: [] },
      async ({ alert_id, limit }) => page(need('ledger', '台账').listRuns({ alert_id, limit }), limit ?? 50)),
    define('aisoc_get_run', '取单次调查 run 及其全部台账步骤（含哈希）。', { type: 'object', properties: { id: P_STR('run id') }, required: ['id'] },
      async ({ id }) => {
        const ledger = need('ledger', '台账')
        const run = ledger.getRun(id)
        if (!run) throw new AisocError('AISOC_NOT_FOUND', `run 不存在: ${id}`)
        return { run, events: ledger.events(id) }
      }),
    define('aisoc_get_costs', '按模型聚合 token 与成本。', { type: 'object', properties: {}, required: [] },
      async () => need('ledger', '台账').costs()),

    // —— 动作与审批（FEAT-110/111；v8 动词本地真实化）——
    define('aisoc_execute_action', '执行响应动作（封闭动词表 + 能力分级门）。本地真实生效（enforced_state + 事件反查闭环）：disable_account/reenable_account/block_ip/unblock_ip/revoke_sessions/force_mfa；模拟（无本地作用对象）：isolate_host/unisolate_host/quarantine_file/release_file；通知：send_notification。解除与执行动词一一配对构成闭环。开关未开时返回 APPROVAL_REQUIRED；重复幂等键不重复生效。',
      { type: 'object', properties: { verb: P_STR('send_notification|disable_account|reenable_account|revoke_sessions|force_mfa|block_ip|unblock_ip|isolate_host|unisolate_host|quarantine_file|release_file'), params: { type: 'object', description: '动作参数' }, idempotency_key: P_STR('幂等键（必填）'), approval_id: P_STR('可选：已批准的审批 id') }, required: ['verb', 'idempotency_key'] },
      async ({ verb, params, idempotency_key, approval_id }) => need('actions', '动作').execute({ verb, params, idempotency_key, approval_id })),
    define('aisoc_verify_action', '动作执行后回查验证。', { type: 'object', properties: { action_id: P_STR('动作 id') }, required: ['action_id'] },
      async ({ action_id }) => need('actions', '动作').verify(action_id)),
    define('aisoc_list_pending_approvals', '列出待审批项。', { type: 'object', properties: {}, required: [] },
      async () => {
        const items = need('playbook', 'Playbook').listPendingApprovals()
        return { total: items.length, items }
      }),
    define('aisoc_approve_step', '决议审批（approved/rejected）。approved 后 Playbook 从暂停点恢复。',
      { type: 'object', properties: { approval_id: P_STR('审批 id'), decision: P_STR('approved|rejected'), note: P_STR('决议备注'), decided_by: P_STR('决议人，默认 user') }, required: ['approval_id', 'decision'] },
      async ({ approval_id, decision, note, decided_by }) => need('playbook', 'Playbook').decideApproval(approval_id, decision, { decided_by: decided_by ?? 'user', outcome_note: note ?? '' })),
    define('aisoc_start_playbook', '对告警手动启动 Playbook。', { type: 'object', properties: { playbook_id: P_STR('Playbook id'), alert_id: P_STR('告警 id') }, required: ['playbook_id', 'alert_id'] },
      async ({ playbook_id, alert_id }) => {
        const pb = need('playbook', 'Playbook')
        const r = pb.startRun(playbook_id, alert_id, { trigger: 'manual' })
        return r.deduped ? r : pb.processRun(r.run_id)
      }),
    define('aisoc_list_playbooks', '列出已部署 Playbook。', { type: 'object', properties: {}, required: [] },
      async () => ({ total: 0, items: need('playbook', 'Playbook').listPlaybooks() })),

    // —— 治理（FEAT-112）——
    define('aisoc_export_evidence', '导出签名证据包（确定性 JSON + 哈希/签名）。何时用：事件闭环、取证、复盘。',
      { type: 'object', properties: { alert_id: P_STR('告警 id') }, required: ['alert_id'] },
      async ({ alert_id }) => need('evidence', '证据').exportEvidence({ alert_id })),
    define('aisoc_reseal_audit_chain', '重密封审计哈希链：按写入顺序（seq）重算全链 prev_hash/entry_hash——内容不动，只修链接。何时用：链校验因「毫秒碰撞排序缺陷」历史数据误报断链时的一次性修复；操作自身进新链留痕。真篡改（内容被改）应先查 brokenAt 行定位，不要盲目 reseal。',
      { type: 'object', properties: {}, required: [] },
      async () => db.resealAuditChain()),
    define('aisoc_verify_audit_chain', '重放审计哈希链验证完整性。', { type: 'object', properties: {}, required: [] },
      async () => need('db', '审计').verifyAuditChain()),

    // —— P4：认领时钟 / 狩猎 / UEBA / 报告 / 自观测 ——
    define('aisoc_ack_alert', '认领告警（ack-clock 归零，停止升级）。', { type: 'object', properties: { alert_id: P_STR('告警 id'), by: P_STR('认领人') }, required: ['alert_id', 'by'] },
      async ({ alert_id, by }) => need('escalate', '认领时钟').ack(alert_id, by)),
    define('aisoc_list_escalations', '列出升级记录（active=未认领）。', { type: 'object', properties: { status: P_STR('active|acknowledged，默认 active') }, required: [] },
      async ({ status }) => page(need('escalate', '认领时钟').listEscalations({ status: status ?? 'active' }), 100)),
    define('aisoc_run_hunt', '执行狩猎（封闭模板+参数绑定，无自由查询）。何时用：主动排查某类行为。',
      { type: 'object', properties: { template: P_STR('events-by-action|events-by-actor-kind|auth-failures|high-severity-events|synthetic-events'), params: { type: 'object', description: '模板参数' } }, required: ['template'] },
      async ({ template, params }) => need('hunt', '狩猎').runHunt(template, params ?? {})),
    define('aisoc_list_hunts', '列出狩猎执行历史。', { type: 'object', properties: { limit: P_INT('默认 50') }, required: [] },
      async ({ limit }) => page(need('hunt', '狩猎').listHunts({ limit }), limit ?? 50)),
    define('aisoc_get_entity_risk', '实体风险评分（加权告警+高频事件+retro 命中）。', { type: 'object', properties: { entity: P_STR('实体标识（如 actor id）') }, required: ['entity'] },
      async ({ entity }) => need('ueba', 'UEBA').riskOf(entity)),
    define('aisoc_get_entity_graph', '实体邻接图（同 incident 共现，JSON）。', { type: 'object', properties: { entity: P_STR('实体标识') }, required: ['entity'] },
      async ({ entity }) => need('ueba', 'UEBA').graphOf(entity)),
    // —— v8：UEBA 行为基线 / 本地执行状态 / 假设包（gap 分析 P0/P1）——
    define('aisoc_get_ueba_baseline', '实体行为基线（Welford 均值/标准差；特征 hourly_event_count/auth_failure_rate）。何时用：判断某实体当前活动是否偏离常态。何时不用：n<8 的特征缺基线，不下结论。',
      { type: 'object', properties: { entity: P_STR('实体标识（如 actor id）'), tenant_id: P_STR('可选，默认 default') }, required: ['entity'] },
      async ({ entity, tenant_id }) => ({ entity, baselines: need('ueba', 'UEBA').baselineOf(entity, { tenantId: tenant_id ?? 'default' }) })),
    define('aisoc_list_ueba_anomalies', '列出 UEBA 行为异常（z-score 超阈值）。何时用：巡检行为面，或核查 R-UEBA-* 告警的依据。',
      { type: 'object', properties: { status: P_STR('open|acknowledged，默认 open'), limit: P_INT('默认 50，上限 200') }, required: [] },
      async ({ status, limit }) => page(need('ueba', 'UEBA').anomaliesList({ status: status ?? 'open', limit }), limit ?? 50)),
    define('aisoc_ack_ueba_anomaly', '确认 UEBA 异常（已审阅归档；进审计哈希链）。何时用：复核后归档，异常行当日不复活。',
      { type: 'object', properties: { id: P_STR('异常 id'), by: P_STR('确认人，默认 user') }, required: ['id'] },
      async ({ id, by }) => need('ueba', 'UEBA').ackAnomaly(id, { by: by ?? 'user' })),
    define('aisoc_list_enforced', '列出活跃本地执行状态（封锁 IP/停用账号/下线会话/MFA 要求）。何时用：响应动作落地核查——这些在插件域内真实生效，不只是台账记录。',
      { type: 'object', properties: { kind: P_STR('account|ip，可选'), limit: P_INT('默认 100') }, required: [] },
      async ({ kind, limit }) => page(need('actions', '动作').enforcedList({ kind, limit }), limit ?? 100)),
    define('aisoc_release_enforced', '手动解除本地执行状态（block_ip/disable_account 等的解除面；进审计哈希链）。何时用：误伤恢复或事件闭环。',
      { type: 'object', properties: { kind: P_STR('account|ip'), value: P_STR('账号或 IP'), state: P_STR('disabled|sessions_revoked|mfa_required|blocked'), by: P_STR('解除人'), reason: P_STR('解除原因') }, required: ['kind', 'value', 'state'] },
      async ({ kind, value, state, by, reason }) => need('actions', '动作').release(kind, value, state, { by: by ?? 'user', reason: reason ?? '' })),
    define('aisoc_list_hunt_packs', '列出狩猎假设包（假设+封闭模板+参数+MITRE）。何时用：主动狩猎前选包——每个包是一段可复核的假设。',
      { type: 'object', properties: {}, required: [] },
      async () => ({ total: need('hunt', '狩猎').listHuntPacks().length, items: need('hunt', '狩猎').listHuntPacks() })),
    define('aisoc_run_hunt_pack', '按假设包执行狩猎（模板+参数由包声明，触发留痕 pack:<id>）。何时用：验证或例行执行某条假设；结果 sample 50 行。',
      { type: 'object', properties: { id: P_STR('假设包 id（如 HNT-CRED-STUFFING-WAVE）') }, required: ['id'] },
      async ({ id }) => need('hunt', '狩猎').runHuntPack(id)),
    define('aisoc_export_report', '导出日报/周报（markdown|json）。', { type: 'object', properties: { kind: P_STR('daily|weekly，默认 daily'), format: P_STR('markdown|json，默认 markdown') }, required: [] },
      async ({ kind, format }) => need('reports', '报告').exportReport({ kind: kind ?? 'daily', format: format ?? 'markdown' })),
    define('aisoc_plugin_health', '插件自观测：Service 状态/队列/计数/审计链。', { type: 'object', properties: {}, required: [] },
      async () => {
        const { healthSnapshot } = await import('../health.js')
        return healthSnapshot(aisoc, aisoc.config)
      }),
    define('aisoc_config_get', '查看当前生效配置（含面板覆盖标记；secret 字段掩码）。何时用：排障前确认运行参数（自治开关/SLA/保留期等），或回答"某配置现在是什么值"。', { type: 'object', properties: {}, required: [] },
      async () => {
        if (!aisoc.settings) return { error: 'settings service 未装配' }
        const s = aisoc.settings.snapshot()
        const effective = {}
        for (const f of s.fields) effective[f.path] = { value: f.current, overridden: f.overridden, locked: f.locked, default: f.default }
        return { effective, overridden_paths: s.overridden_paths, restart_hints: s.restart_hints }
      }),

    // —— 外部基础设施（FEAT-120；参考 aisoc-23.4.0 compose 初始化，端口偏移避免冲突）——
    define('aisoc_infra_status', '查看外部基础设施（ClickHouse/Neo4j/OpenSearch 容器）状态与事件湖可达性。何时用：数据探索/狩猎前先看湖是否就绪。', { type: 'object', properties: {}, required: [] },
      async () => need('infra', '外部基础设施').status()),
    define('aisoc_infra_up', '初始化并启动外部基础设施：生成 compose → docker compose up -d（自动拉取镜像，首次可能数 GB）→ 等待健康 → 建事件湖库表。需配置 aisoc.infra.enabled=true。何时用：首次启用数据探索/狩猎、或容器被停掉后重启。',
      { type: 'object', properties: {}, required: [] },
      async () => need('infra', '外部基础设施').up()),
    define('aisoc_infra_down', '停止并移除外部基础设施容器（数据卷保留，aisoc_infra_up 可恢复）。', { type: 'object', properties: {}, required: [] },
      async () => need('infra', '外部基础设施').down()),
    define('aisoc_lake_query', '对事件湖（ClickHouse aisoc.raw_events）执行只读 SQL（仅 SELECT/SHOW/DESCRIBE/WITH，单语句）。何时用：狩猎/数据探索/统计；湖未就绪会返回 AISOC_LAKE_UNAVAILABLE。',
      { type: 'object', properties: { sql: P_STR('只读 SQL，如 SELECT severity, count() FROM aisoc.raw_events GROUP BY severity') }, required: ['sql'] },
      async ({ sql }) => need('infra', '事件湖').lakeQuery(sql)),

    // —— FEAT-121/122：连接器轮询 / 情报检索 / 规则批量导入 ——
    define('aisoc_list_connectors', '列出定时连接器 profile 与拉取状态（url/间隔/last_polled/cursor）。何时用：确认遥测源接线情况。',
      { type: 'object', properties: {}, required: [] },
      async () => (aisoc.connectors ? aisoc.connectors.listConnectors() : [])),
    define('aisoc_poll_connectors', '立即手动拉取全部已声明连接器（normally 按调度自动拉）。显式请求绕过熔断（manual 探测），作为半开探测/手动恢复入口。何时用：配置了新连接器想立刻验证、排查拉取失败、熔断恢复后手动验证。',
      { type: 'object', properties: {}, required: [] },
      async () => {
        const c = need('connectors', '定时连接器')
        const results = []
        for (const p of (c.listConnectors() ?? [])) {
          try { results.push(await c.pollOne(p.name, { manual: true })) } catch (err) { results.push({ name: p.name, error: err.message }) }
        }
        return { results, stats: c.stats }
      }),
    define('aisoc_search_intel', '威胁情报全文检索（大小写不敏感；OpenSearch 可达走检索引擎，否则进程内模糊）。覆盖 ioc_value/type/threat_actor/campaign/source。何时用：查某个 IP/域名/CVE/威胁组织是否在情报库、按前缀找同类 IOC。',
      { type: 'object', properties: { query: P_STR('检索词，如 185.220、CVE-2024、APT'), limit: P_INT('返回上限，默认 50') }, required: ['query'] },
      async ({ query, limit }) => need('intel', '威胁情报').searchIntel(query, { limit })),
    define('aisoc_import_rules', '批量导入/更新检测规则（upsert，已存在保留 overlay 状态；逐条 accept/refuse 明细回传）。规则形如 starter-rules：{id,name,severity,match,description?,author?,tactic?,technique?}——tactic/technique 可选，缺省时告警按行为特征动态推断并标注 tactic_source=inferred。何时用：覆盖率顾问补盲、把 Agent 归纳的检测逻辑落地。注意：这是规则库变更，导入后进审计。',
      {
        type: 'object',
        properties: { rules: { type: 'array', description: '规则定义数组', items: { type: 'object' } } },
        required: ['rules'],
      },
      async ({ rules }) => {
        const out = need('detect', '检测引擎').loadRules(rules ?? [])
        db.appendAudit({ action: AUDIT.RULES_IMPORT, resource: 'detection_rules', resource_id: `${out.filter((r) => r.accepted).length} 条`, changes: { total: out.length, accepted: out.filter((r) => r.accepted).length } })
        return { accepted: out.filter((r) => r.accepted).length, refused: out.filter((r) => !r.accepted), results: out }
      }),

    // —— CRUD 补全（FEAT-123）：删规则 / 删 IOC / 关告警 / 结案 ——
    define('aisoc_dry_run_rule', '规则试运行（dry-run）：草稿规则对近 N 小时事件流回放，报告会命中多少/命中什么——不落告警、不进规则库。窗口规则用内存模拟聚合。何时用：新规则上线前评估噪声（matched 大而 would_alert 小 = 实体重复命中）；覆盖率顾问建议的补盲规则验证。',
      {
        type: 'object',
        properties: { rule: { type: 'object', description: '规则定义，形如 starter-rules：{id,name,severity,match,...}' }, hours: P_INT('回放时间窗（小时，默认 24，上限 720）'), limit: P_INT('命中样本条数（默认 10，上限 50）') },
        required: ['rule'],
      },
      async ({ rule, hours, limit }) => need('detect', '检测引擎').dryRun(rule, { hours, limit })),
    define('aisoc_delete_rule', '删除检测规则（upsert 覆盖不到的真删除，audit 留痕）。何时用：规则误建、被导入规则替代。删除进审计链，可追溯。',
      { type: 'object', properties: { id: P_STR('规则 id') }, required: ['id'] },
      async ({ id }) => need('detect', '检测引擎').deleteRule(id)),
    define('aisoc_delete_ioc', '从情报库删除 IOC（按 value，同 value 多类型全删）。何时用：误报 IOC 清理、过期指标下架。删除进审计链。',
      { type: 'object', properties: { value: P_STR('IOC 值，如 185.220.101.1') }, required: ['value'] },
      async ({ value }) => need('intel', '威胁情报').removeIoc(value)),
    define('aisoc_list_honeytokens', '列出蜜罐（假凭据/账号/文件/端点）及触发计数。何时用：查看已投放蜜罐、检查哪些被触碰过（triggered_count>0 = 有攻击者踩过）。', {},
      async () => ({ honeytokens: need('honeytokens', '蜜罐').listHoneytokens() })),
    define('aisoc_upsert_honeytoken', '部署/更新蜜罐：投放正常业务永不触碰的假凭据/假账号/假文件路径/假端点标识（identifier >=8 字符且足够独特）。任何事件出现该值即 critical 告警（零误报）。何时用：用户要求"放一个蜜罐/假 key/诱饵账号"或蜜罐清单管理。', {
      type: 'object',
      properties: {
        id: P_STR('可选：更新既有蜜罐'),
        kind: { type: 'string', enum: ['api_key', 'account', 'file', 'endpoint'], description: '蜜罐类型' },
        identifier: P_STR('唯一标识值（>=8 字符），如假 AWS key AKIAIOSFODNN7FAKEKEY'),
        label: P_STR('显示名，如 "假生产 AWS key"'),
        placed_at: P_STR('部署位置备注，如 "dev 仓库 .env.example"'),
        enabled: { type: 'boolean', description: '默认启用' },
      },
      required: ['kind', 'identifier'],
    }, async (args) => need('honeytokens', '蜜罐').upsertHoneytoken(args)),
    define('aisoc_delete_honeytoken', '删除蜜罐（回收投放）。删除进审计链。', { type: 'object', properties: { id: P_STR('蜜罐 id') }, required: ['id'] },
      async ({ id }) => need('honeytokens', '蜜罐').deleteHoneytoken(id)),
    define('aisoc_close_alert', '关闭告警（status=closed + closed_by/closed_at，audit 留痕）。何时用：确认为误报/已处置后收尾。告警不物理删除——是审计与案件关联的引用锚点。',
      { type: 'object', properties: { id: P_STR('告警 id'), by: P_STR('操作人'), reason: P_STR('关闭原因') }, required: ['id'] },
      async ({ id, by, reason }) => need('escalate', '升级时钟').close(id, by ?? 'agent', reason)),
    define('aisoc_create_case', '立案：新建案件并关联告警/事件簇（同一告警已在未结案件中时去重返回既有案件）。何时用：分诊升级需跟踪、或用户要求立案调查。SLA 按 cases.sla_hours（默认 24h）。',
      { type: 'object', properties: { title: P_STR('案件标题'), priority: P_STR('low|medium|high|critical，默认 medium'), alert_ids: { type: 'array', items: { type: 'string' }, description: '关联告警 id 数组' }, incident_id: P_STR('可选：关联事件簇') }, required: ['title'] },
      async ({ title, priority, alert_ids = [], incident_id = null }) => {
        for (const aid of alert_ids) if (!db.get('alerts', aid)) throw new AisocError('AISOC_NOT_FOUND', `告警不存在: ${aid}`)
        const out = need('corr', '关联引擎').createCase({ title, priority, alert_ids, incident_id, source: 'agent' })
        return out
      }),
    define('aisoc_close_case', '结案（case status=closed + 结案备注进 case_notes）。何时用：调查完成、处置落地后收尾。不物理删除，可重开（aisoc_reopen_case 语义走 HTTP case_update 或说明）。',
      { type: 'object', properties: { id: P_STR('案件 id'), note: P_STR('结案备注') }, required: ['id'] },
      async ({ id, note }) => {
        const cur = db.get('cases', id)
        if (!cur) throw new AisocError('AISOC_NOT_FOUND', `案件不存在: ${id}`)
        const row = db.update('cases', id, { status: 'closed', closed_at: new Date().toISOString() })
        if (note) db.insert('case_notes', { id: newId('note'), case_id: id, author: 'agent', body: note, created_at: new Date().toISOString() })
        db.appendAudit({ action: AUDIT.CASE_CLOSED, resource: 'cases', resource_id: id, changes: { note } })
        return row
      }),
  ]
}

/**
 * 注册：宿主能力优先，否则进程内注册表。
 * 宿主契约（DS-Bot 0.3.6 核实）：ctx.tools.register(def)，def={name,description,parameters,execute}。
 * @returns {{mode: 'host'|'fallback', count: number}}
 */
export function registerTools(ctx, aisoc) {
  const defs = buildToolDefs(aisoc)
  // dsh 工具契约（DS-Bot 0.3.6 核实，src/host/browser/mount.js / groups.js）：
  // 每个 def 必须声明 output: { schema, render }——render(args, value) => 内容块数组。
  // 我们所有工具经 safe() 统一返回 {ok, data|error} 对象，故共用一个通用 output 声明。
  const output = TOOL_OUTPUT
  const hostRegister = typeof ctx?.tools?.register === 'function'
    ? (d) => ctx.tools.register(d)
    : typeof ctx?.tools?.define === 'function'
      ? (d) => ctx.tools.define(d)
      : null
  if (hostRegister) {
    for (const d of defs) {
      // 宿主工具统一 {ok,data|error} 包装——模型永远看不到原始栈
      hostRegister({ ...d, output, execute: (args) => safe(d.execute, args) })
    }
    return { mode: 'host', count: defs.length }
  }
  aisoc.tools = Object.fromEntries(defs.map((d) => [d.name, { ...d, execute: (args) => safe(d.execute, args) }]))
  return { mode: 'fallback', count: defs.length }
}

/**
 * 扩展点：registerTool（跨插件工具面，架构文档 §15.2）
 * 单个工具注册——宿主可用则注册到宿主，否则进 aisoc.tools 进程内注册表；统一 {ok,data|error} 包装。
 * def: { name, description, parameters, execute }。重名拒绝。返回 disposer（尽力注销）。
 */
export function registerTool(ctx, aisoc, def) {
  if (!def?.name || typeof def.execute !== 'function') throw new AisocError('AISOC_BAD_REQUEST', '工具需要 { name, description, parameters, execute }')
  if (aisoc.tools?.[def.name]) throw new AisocError('AISOC_CONFLICT', `工具已存在: ${def.name}`)
  const wrapped = { ...def, output: TOOL_OUTPUT, execute: (args) => safe(def.execute, args) }
  const hostRegister = typeof ctx?.tools?.register === 'function'
    ? (d) => ctx.tools.register(d)
    : typeof ctx?.tools?.define === 'function'
      ? (d) => ctx.tools.define(d)
      : null
  if (hostRegister) {
    hostRegister(wrapped)
    return () => { try { ctx.tools?.unregister?.(def.name) } catch { /* 宿主无注销能力则尽力 */ } }
  }
  aisoc.tools = { ...(aisoc.tools ?? {}), [def.name]: wrapped }
  return () => { delete aisoc.tools?.[def.name] }
}
