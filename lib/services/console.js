/**
 * aisoc.console — 页面/路由 Service（FEAT-113）
 *
 * 契约（社区 create-dsh-plugin panel 模板 + skin-center/preset-center 实践核实）：
 * - HTTP 路由正道：ctx.webServer.register({ kind: 'exact'|'prefix', path, handler(req, res) })
 *   返回 disposer（放入 ctx.effect）；handler 为 Node http 风格（req 流式读体，res.writeHead/end）。
 * - 降级链：webServer（社区核实）→ connection.fetch（DS-Bot 用法）→ ctx.server（非 cordis 兜底）
 *   → tools-only（诚实标注）。
 * - 只读边界：写操作（ACK/审批/动作）只走 Agent 工具+审批链，页面永不旁路。
 */

import { healthSnapshot } from '../health.js'
import { AUDIT } from '../audit-actions.js'
import { AisocError } from '../errors.js'
import { newId } from './db.js'
import { MITRE_TACTICS as ATTACK_TACTICS } from '../attack.js'
import { snapshot as circuitSnapshot } from '../circuit.js'

/**
 * @param {object} ctx 宿主上下文
 * @param {{console: {enabled: boolean}}} config
 * @param {object} aisoc
 */
export function createService(ctx, config, aisoc) {
  /**
   * 扩展点：registerEndpoint（跨插件数据面，架构文档 §15.2）
   * 其他 cordis 插件经 aisoc.extend.registerEndpoint 注册端点，自动进入 dispatch（含写鉴权、审计出口）。
   * write=true 时纳入 WRITE_ENDPOINTS（Bearer ingest_token 或同源才可调）；重名拒绝——内置端点不可覆盖。
   * 返回 disposer（ctx.effect 可接管注销）。
   */
  const registerEndpoint = (name, handler, { write = false, description = '' } = {}) => {
    if (typeof name !== 'string' || !/^[a-z][a-z0-9_]*$/.test(name)) throw new AisocError('AISOC_BAD_REQUEST', `非法 endpoint 名: ${name}（需小写字母开头的 snake_case）`)
    if (typeof handler !== 'function') throw new AisocError('AISOC_BAD_REQUEST', 'handler 必须是 (aisoc, payload) => result')
    if (ENDPOINTS[name]) throw new AisocError('AISOC_CONFLICT', `endpoint 已存在: ${name}（内置/已注册端点不可覆盖）`)
    ENDPOINTS[name] = handler
    if (write) WRITE_ENDPOINTS.add(name)
    try { aisoc.db.appendAudit({ action: AUDIT.ENDPOINT_REGISTER, resource: 'console', resource_id: name, changes: { write, description } }) } catch { /* console 装配早于 db 时忽略（罕见） */ }
    return () => {
      delete ENDPOINTS[name]
      WRITE_ENDPOINTS.delete(name)
    }
  }

  // —— 1. 社区核实契约：ctx.webServer.register（Node http 风格） ——
  // 注意：register 是类方法，必须 bind 实例后才能抽出使用——直接方法抽取会丢 this，
  // 宿主 register 内部访问 this.exact 会抛 "Cannot read properties of undefined (reading 'exact')"
  let ws = null
  try { ws = ctx?.webServer ?? null } catch { ws = null }
  const wsRegister = typeof ws?.register === 'function' ? ws.register.bind(ws) : null
  if (typeof wsRegister === 'function') {
    const sendJson = (res, status, payload) => {
      const buf = Buffer.from(JSON.stringify(payload), 'utf8')
      res.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'content-length': buf.length })
      res.end(buf)
    }
    const sendHtml = (res, status, html) => {
      const buf = Buffer.from(html, 'utf8')
      res.writeHead(status, { 'content-type': 'text/html; charset=utf-8', 'content-length': buf.length })
      res.end(buf)
    }
    const readBody = (req) => new Promise((resolve, reject) => {
      const chunks = []
      req.on('data', (c) => chunks.push(c))
      req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')))
      req.on('error', reject)
    })

    const register2 = (spec, label) => {
      if (typeof ctx.effect === 'function') ctx.effect(() => wsRegister(spec), label)
      else wsRegister(spec)
    }

    // POST /api/aisoc — JSON-RPC 风格单端点分发 {endpoint, payload}
    register2({
      kind: 'exact',
      path: '/api/aisoc',
      handler: async (req, res) => {
        try {
          const raw = await readBody(req)
          const out = await dispatch(aisoc, JSON.parse(raw || '{}'), { token: req.headers.authorization, origin: req.headers.origin, host: req.headers.host })
          sendJson(res, out.status, out.payload)
        } catch {
          sendJson(res, 400, { ok: false, error: { code: 'AISOC_BAD_REQUEST', message: '请求体必须是 JSON {endpoint, payload}' } })
        }
      },
    }, 'aisoc: webServer api route')

    // GET /api/aisoc/panel — 只读 HTML 总览
    register2({
      kind: 'exact',
      path: '/api/aisoc/panel',
      handler: (_req, res) => sendHtml(res, 200, renderHtml(aisoc)),
    }, 'aisoc: webServer panel route')

    return { mode: 'webServer', routes: ['POST /api/aisoc', 'GET /api/aisoc/panel'], registerEndpoint }
  }

  // —— 2. DS-Bot 用法：connection.fetch.register ——
  let conn = null
  try { conn = ctx?.connection ?? ctx?.get?.('connection') ?? null } catch { conn = null }
  const cfRegister = conn?.fetch?.register
  if (typeof cfRegister === 'function') {
    const reg = () => cfRegister.call(conn.fetch, {
      path: '/api/aisoc',
      methods: ['POST'],
      requestBody: 'buffered',
      fetch: (request) => {
        const json = (obj, status = 200) => new Response(JSON.stringify(obj), { status, headers: { 'content-type': 'application/json' } })
        return request.json()
          .then((body) => dispatch(aisoc, body, {
            token: request.headers?.get?.('authorization') ?? undefined,
            origin: request.headers?.get?.('origin') ?? undefined,
            host: request.headers?.get?.('host') ?? undefined,
          }).then((out) => json(out.payload, out.status)))
          .catch(() => json({ ok: false, error: { code: 'AISOC_BAD_REQUEST', message: '请求体必须是 JSON {endpoint, payload}' } }, 400))
      },
    })
    if (typeof ctx.effect === 'function') ctx.effect(reg, 'aisoc: api route')
    else reg()

    const regPanel = () => cfRegister.call(conn.fetch, {
      path: '/api/aisoc/panel',
      methods: ['GET'],
      fetch: () => new Response(renderHtml(aisoc), { headers: { 'content-type': 'text/html; charset=utf-8' } }),
    })
    if (typeof ctx.effect === 'function') ctx.effect(regPanel, 'aisoc: panel route')
    else regPanel()

    return { mode: 'connection', routes: ['POST /api/aisoc', 'GET /api/aisoc/panel'], registerEndpoint }
  }

  // —— 3. 非 cordis 宿主兜底探测 ——
  let server = null
  try { server = ctx?.server ?? null } catch { server = null }
  const route = typeof server?.route === 'function'
    ? (method, path, handler) => server.route(method, path, handler)
    : typeof server?.get === 'function'
      ? (method, path, handler) => { if (method === 'GET') server.get(path, handler) }
      : null

  if (!route) {
    return { mode: 'tools-only', routes: [], registerEndpoint, note: '宿主未提供 webServer/connection/server 能力，降级为工具面访问' }
  }

  const routes = []
  const reg3 = (method, path, handler) => { route(method, path, handler); routes.push(`${method} ${path}`) }
  reg3('GET', '/aisoc/api/health', () => healthSnapshot(aisoc, aisoc.config))
  reg3('GET', '/aisoc/api/alerts', () => openAlerts(aisoc))
  reg3('GET', '/aisoc/', () => renderHtml(aisoc))
  return { mode: 'routes', routes, registerEndpoint }
}

/** JSON-RPC 风格分发：{endpoint, payload} → {status, payload}；只读端点白名单（架构文档 §8 六页面） */
const ENDPOINTS = {
  health: (aisoc) => healthSnapshot(aisoc, aisoc.config),
  alerts: (aisoc, payload) => openAlerts(aisoc, payload?.status),
  incidents: (aisoc) => ({ items: aisoc.db.where('incidents', (i) => !i.closed_at) }),
  tickets: (aisoc) => ({ items: aisoc.db.where('tickets', (t) => ['open', 'in_progress'].includes(t.status)).slice(0, 100) }),
  escalations: (aisoc, payload) => ({ items: aisoc.escalate?.listEscalations({ status: payload?.status ?? 'active' }) ?? [] }),
  hunts: (aisoc) => ({ items: aisoc.hunt?.listHunts({ limit: 20 }) ?? [] }),
  report: (aisoc, payload) => aisoc.reports?.exportReport({ kind: payload?.kind ?? 'daily', format: payload?.format ?? 'json' }),
  // —— 六页面数据（架构文档 §8；全部只读，轻操作/重操作引导到 Agent 工具）——
  // 总览：计数 + 图表数据（24h 趋势/严重度分布/战术 Top/实时流）+ 空状态引导
  dashboard: (aisoc) => {
    const alerts = aisoc.db.all('alerts')
    const now = Date.now()
    const HOUR = 3600000
    // 24h 逐小时告警趋势（dashboard 面积图数据源）
    const trend = Array.from({ length: 24 }, (_, i) => {
      const from = now - (23 - i) * HOUR
      return {
        hour: new Date(from).toISOString().slice(11, 13) + ':00',
        count: alerts.filter((a) => { const t = Date.parse(a.created_at ?? ''); return t >= from - HOUR && t < from }).length,
      }
    })
    const bySeverity = {}
    const tactics = {}
    for (const a of alerts) {
      bySeverity[a.severity] = (bySeverity[a.severity] ?? 0) + 1
      if (a.tactic) tactics[a.tactic] = (tactics[a.tactic] ?? 0) + 1
    }
    return {
      counts: {
        events: aisoc.db.count('events'),
        alerts: alerts.length,
        alerts_open: alerts.filter((a) => a.status === 'open').length,
        alerts_critical: alerts.filter((a) => a.status !== 'closed' && a.severity === 'critical').length,
        incidents_open: aisoc.db.where('incidents', (i) => !i.closed_at).length,
        cases_open: aisoc.db.where('cases', (c) => !['closed', 'resolved'].includes(c.status)).length,
        tickets_open: aisoc.db.where('tickets', (t) => ['open', 'in_progress'].includes(t.status)).length,
        rules: aisoc.db.count('detection_rules'),
        playbooks: aisoc.db.count('playbooks'),
        playbook_runs: aisoc.db.count('playbook_runs'),
        approvals_pending: aisoc.db.where('approvals', (a) => a.status === 'pending').length,
        iocs: aisoc.db.count('iocs'),
        intel_feeds: aisoc.db.count('intel_feeds'),
        hunts: aisoc.db.count('hunts'),
        dlq: aisoc.db.count('dlq'),
      },
      audit_chain_ok: aisoc.db.verifyAuditChain().ok === true,
      trend,
      by_severity: bySeverity,
      top_tactics: Object.entries(tactics).sort((x, y) => y[1] - x[1]).slice(0, 5).map(([tactic, count]) => ({ tactic, count })),
      live: alerts.slice().sort((a, b) => (b.created_at ?? '').localeCompare(a.created_at ?? '')).slice(0, 8),
    }
  },
  // 案件：cases + 时间线（case_notes）——告警行展开（Investigation Rail ◐）共用
  cases: (aisoc) => ({
    items: aisoc.db.all('cases').slice(-100).reverse(),
    notes: aisoc.db.all('case_notes').slice(-300),
  }),
  // 检测目录：规则（含 overlay 标注）
  rules: (aisoc) => ({
    items: aisoc.db.all('detection_rules'),
    window_state: aisoc.db.count('window_state'),
  }),
  // Playbook：三开关 + run 历史 + 待审批队列
  playbooks: (aisoc) => ({
    items: aisoc.db.all('playbooks'),
    runs: aisoc.db.all('playbook_runs').slice(-50).reverse(),
    approvals_pending: aisoc.db.where('approvals', (a) => a.status === 'pending'),
  }),
  // 情报：IOC + feed 状态
  intel: (aisoc) => ({
    feeds: aisoc.db.all('intel_feeds'),
    iocs: aisoc.db.all('iocs').slice(-200).reverse(),
  }),

  // —— A/B 级生产核心（清单 §二/§三；平台管理组按用户要求暂不实现）——
  // 工作队列：待办四类（待办告警 aging 分桶/待审批/调查中案件/工单）+ SLA 汇总
  queue: (aisoc) => buildQueue(aisoc),
  // 案件详情：notes + 关联告警 + 攻击链 BFS（entity_edges，深度≤3、≤60 边）
  case_detail: (aisoc, payload) => caseDetail(aisoc, payload),
  // 检测覆盖率：MITRE 14 战术矩阵 + 覆盖率% + 调优视图（overlay 状态 + 命中统计）
  coverage: (aisoc) => buildCoverage(aisoc),
  // 规则试运行（FEAT-125）：草稿规则回放近 N 小时事件——只读模拟，不落告警/规则库
  dry_run_rule: (aisoc, payload) => aisoc.detect.dryRun(payload?.rule, { hours: payload?.hours, limit: payload?.limit }),
  // SOC 洞察：MTTA/MTTC/7 日趋势/top 规则与实体/调查成本/SLA 逾期
  insights: (aisoc) => buildInsights(aisoc),
  // 实体图：Neo4j reachable 走 Cypher 查询（graphSync 双写），否则进程内等价（数据同源 entity_*）
  graph: async (aisoc) => {
    const local = buildGraph(aisoc)
    if (!aisoc.infra) return local
    const remote = await aisoc.infra.neo4jGraph(aisoc)
    if (!remote) return local
    return { ...remote, totals: local.totals, assets: local.assets }
  },
  // 运营健康：管道漏斗 + 服务状态 + 来源分布 + 分诊质量（/dashboards/operations 对应）
  operations: (aisoc) => buildOperations(aisoc),
  // 审计：防篡改链验证 + 最近条目（/audit 对应；导出走 aisoc_export_evidence）
  audit: (aisoc) => buildAudit(aisoc),
  // 合规：框架控制项 → 插件能力/工具映射（/compliance 对应，内置静态映射）
  compliance: (aisoc) => ({ frameworks: FRAMEWORKS }),

  // —— 设置面板（FEAT-023；运行时覆盖层，服务在 settings service）——
  // 读：字段清单 + 生效值（secret 掩码）+ 覆盖标记
  settings: (aisoc) => (aisoc.settings ? aisoc.settings.snapshot() : { fields: [], overridden_paths: [], restart_hints: [] }),

  // —— 外部基础设施（FEAT-120；参考 aisoc-23.4.0 compose 初始化）——
  // 基础设施状态（容器/健康/事件湖）
  infra: (aisoc) => (aisoc.infra ? aisoc.infra.status() : Promise.resolve({ docker_available: false, services: [], lake_up: false })),
  // 事件湖只读查询（explore/hunt 的 SQL 面；仅 SELECT/SHOW/DESCRIBE/WITH）
  lake_query: (aisoc, payload) => (aisoc.infra ? aisoc.infra.lakeQuery(payload?.sql) : Promise.reject(new Error('infra service 未装配'))),
  // 事件湖 schema（表清单 + raw_events 列）
  lake_schema: (aisoc) => (aisoc.infra ? aisoc.infra.lakeSchema() : Promise.reject(new Error('infra service 未装配'))),

  // —— FEAT-121/122：连接器 + 情报全文检索 ——

  // 连接器状态（声明 profile + feeds 拉取游标）
  connectors: (aisoc) => (aisoc.connectors ? aisoc.connectors.listConnectors() : []),
  // 情报全文检索（OpenSearch 可达走引擎，否则进程内模糊；source 标注诚实声明路径）
  intel_search: async (aisoc, payload) => (aisoc.intel ? aisoc.intel.searchIntel(payload?.query ?? '', { limit: Math.min(payload?.limit ?? 50, 200) }) : { query: '', total: 0, items: [], source: 'in-process' }),

  // —— CRUD 写端点（FEAT-123；HTTP 需 ingest_token Bearer 或同源 Origin——写保护见 dispatch）——
  // 审计链重密封（毫秒碰撞历史断链的一次性修复；内容不动只修链接，操作进新链）
  audit_reseal: (aisoc) => aisoc.db.resealAuditChain(),
  // 设置更新（FEAT-023）：{ changes: {path: value}, reset?: [path] }——白名单校验/持久化/热生效/审计
  settings_update: (aisoc, payload) => {
    if (!aisoc.settings) throw new AisocError('AISOC_UNAVAILABLE', 'settings service 未装配')
    if (payload !== null && typeof payload !== 'object') throw new AisocError('AISOC_BAD_REQUEST', '期望 { changes, reset }')
    return aisoc.settings.update(payload ?? {})
  },
  // 检测规则：增/改（upsert，逐条 accept/refuse）
  rule_upsert: (aisoc, payload) => {
    const list = Array.isArray(payload?.rules) ? payload.rules : [payload?.rule ?? payload]
    const out = aisoc.detect.loadRules(list)
    aisoc.db.appendAudit({ action: AUDIT.RULES_UPSERT, resource: 'detection_rules', resource_id: `${out.filter((r) => r.accepted).length} 条`, changes: { total: out.length } })
    return { accepted: out.filter((r) => r.accepted).length, refused: out.filter((r) => !r.accepted) }
  },
  // 检测规则：删
  rule_delete: (aisoc, payload) => aisoc.detect.deleteRule(payload?.id),
  // 检测规则：启/停 overlay（reason 必填——复刻 suppress 语义）
  rule_toggle: (aisoc, payload) => {
    const { id, enabled, reason } = payload ?? {}
    aisoc.detect.toggleRule(id, enabled === true, reason ?? (enabled === true ? 'console 启用' : 'console 停用'))
    return { id, enabled: enabled === true }
  },
  // IOC：增/改
  ioc_upsert: (aisoc, payload) => {
    const row = aisoc.intel.upsertIoc(payload ?? {})
    aisoc.db.appendAudit({ action: AUDIT.IOC_UPSERT, resource: 'iocs', resource_id: row.ioc_value, changes: { ioc_type: row.ioc_type } })
    return row
  },
  // IOC：删
  ioc_delete: (aisoc, payload) => aisoc.intel.removeIoc(payload?.value),
  // 蜜罐：列表 + 增改 + 删（first-touch 检测在 honeytokens service 订阅 event-raw）
  honeytokens: (aisoc) => ({ honeytokens: aisoc.honeytokens?.listHoneytokens() ?? [], total: aisoc.honeytokens?.listHoneytokens().length ?? 0 }),
  honeytoken_upsert: (aisoc, payload) => aisoc.honeytokens.upsertHoneytoken(payload ?? {}),
  honeytoken_delete: (aisoc, payload) => aisoc.honeytokens.deleteHoneytoken(payload?.id),
  // 告警：改（ack 认领 / close 关闭；告警不物理删除——审计与关联的引用锚点）
  alert_update: (aisoc, payload) => {
    const { id, action, by, reason } = payload ?? {}
    if (action === 'ack') return aisoc.escalate?.ack(id, by ?? 'console')
    if (action === 'close') return aisoc.escalate?.close(id, by ?? 'console', reason)
    throw new AisocError('AISOC_BAD_REQUEST', 'action 必须是 ack|close')
  },
  // 工单：增
  ticket_create: (aisoc, payload) => {
    const { title, description = '', alert_id = null } = payload ?? {}
    if (!title) throw new AisocError('AISOC_BAD_REQUEST', '工单需要 title')
    if (alert_id && !aisoc.db.get('alerts', alert_id)) throw new AisocError('AISOC_NOT_FOUND', `告警不存在: ${alert_id}`)
    const row = { id: `tkt_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 8)}`, title, description, status: 'open', alert_id, created_at: new Date().toISOString(), updated_at: new Date().toISOString() }
    aisoc.db.insert('tickets', row)
    aisoc.db.appendAudit({ action: AUDIT.TICKET_CREATE, resource: 'tickets', resource_id: row.id, changes: { title } })
    return row
  },
  // 工单：改（状态机 open|in_progress|resolved|closed|rejected|duplicated）
  ticket_update: (aisoc, payload) => {
    const { id, status, note } = payload ?? {}
    const allowed = ['open', 'in_progress', 'resolved', 'closed', 'rejected', 'duplicated']
    if (!allowed.includes(status)) throw new AisocError('AISOC_BAD_REQUEST', `status 必须是 ${allowed.join('|')}`)
    const cur = aisoc.db.get('tickets', id)
    if (!cur) throw new AisocError('AISOC_NOT_FOUND', `工单不存在: ${id}`)
    const row = aisoc.db.update('tickets', id, { status, updated_at: new Date().toISOString() })
    if (note) aisoc.db.insert('case_notes', { id: newId('note'), case_id: id, author: 'console', body: note, created_at: new Date().toISOString() })
    aisoc.db.appendAudit({ action: AUDIT.TICKET_UPDATE, resource: 'tickets', resource_id: id, changes: { status, note } })
    return row
  },
  // 案件：增（分诊自动立案之外的显式路径；同告警去重返回既有案件）
  case_create: (aisoc, payload) => {
    const alertIds = payload?.alert_ids ?? []
    for (const aid of alertIds) {
      if (!aisoc.db.get('alerts', aid)) throw new AisocError('AISOC_NOT_FOUND', `告警不存在: ${aid}`)
    }
    const out = aisoc.corr.createCase({
      title: payload?.title,
      priority: payload?.priority ?? 'medium',
      alert_ids: alertIds,
      incident_id: payload?.incident_id ?? null,
      source: 'console',
    })
    return { case: out.case, deduped: out.deduped }
  },
  // 案件：改（close 结案 / reopen 重开；不物理删除）
  case_update: (aisoc, payload) => {
    const { id, action, note } = payload ?? {}
    const cur = aisoc.db.get('cases', id)
    if (!cur) throw new AisocError('AISOC_NOT_FOUND', `案件不存在: ${id}`)
    if (action === 'close') {
      const row = aisoc.db.update('cases', id, { status: 'closed', closed_at: new Date().toISOString() })
      if (note) aisoc.db.insert('case_notes', { id: newId('note'), case_id: id, author: 'console', body: note, created_at: new Date().toISOString() })
      aisoc.db.appendAudit({ action: AUDIT.CASE_CLOSED, resource: 'cases', resource_id: id, changes: { note } })
      return row
    }
    if (action === 'reopen') {
      const row = aisoc.db.update('cases', id, { status: 'open', closed_at: null })
      aisoc.db.appendAudit({ action: AUDIT.CASE_REOPENED, resource: 'cases', resource_id: id, changes: {} })
      return row
    }
    throw new AisocError('AISOC_BAD_REQUEST', 'action 必须是 close|reopen')
  },
  // —— v8 能力补齐（gap 分析 P0/P1）——
  // UEBA：行为基线 + 异常列表（服务未装配时诚实空态）
  ueba: (aisoc, payload) => {
    const entity = payload?.entity ?? null
    return {
      baselines: entity ? (aisoc.ueba?.baselineOf(entity, { tenantId: payload?.tenant_id }) ?? []) : [],
      anomalies: aisoc.ueba?.anomaliesList({ status: payload?.status ?? 'open', limit: payload?.limit ?? 50 }) ?? [],
      config: aisoc.ueba?.baselineConfig ?? null,
    }
  },
  // UEBA：异常确认（进审计哈希链）
  ueba_ack: (aisoc, payload) => aisoc.ueba.ackAnomaly(payload?.id, { by: payload?.by ?? 'console' }),
  // 本地执行状态：活跃清单（kind 过滤：account|ip）
  enforced: (aisoc, payload) => {
    const items = aisoc.actions?.enforcedList({ kind: payload?.kind, limit: payload?.limit }) ?? []
    return { items, total: items.length }
  },
  // 本地执行状态：手动解除（执行动词的解除面；进审计哈希链）
  enforced_release: (aisoc, payload) => {
    const { kind, value, state, by, reason } = payload ?? {}
    if (!kind || !value || !state) throw new AisocError('AISOC_BAD_REQUEST', '需要 kind/value/state')
    return aisoc.actions.release(kind, value, state, { by: by ?? 'console', reason: reason ?? 'console manual release' })
  },
  // 狩猎假设包：清单（hypothesis/template/params/mitre）
  hunt_packs: (aisoc) => {
    const packs = aisoc.hunt?.listHuntPacks() ?? []
    return { packs, total: packs.length }
  },
  // 狩猎假设包：按包执行（创建 hunts 记录 + 审计）
  hunt_pack_run: (aisoc, payload) => aisoc.hunt.runHuntPack(payload?.id),
}

/** 写端点鉴权：Bearer ingest_token 精确匹配，或浏览器同源（Origin === Host）。
 * 无 token 且无合法同源 Origin 的跨源写一律拒绝——只读端点不受影响。 */
const WRITE_ENDPOINTS = new Set(['ingest', 'rule_upsert', 'rule_delete', 'rule_toggle', 'ioc_upsert', 'ioc_delete', 'alert_update', 'ticket_create', 'ticket_update', 'case_create', 'case_update', 'audit_reseal', 'settings_update', 'honeytoken_upsert', 'honeytoken_delete', 'ueba_ack', 'enforced_release', 'hunt_pack_run'])

function writeAuthed(aisoc, auth = {}) {
  const expected = aisoc.config?.ingest?.ingest_token ?? ''
  const provided = String(auth.token ?? '').replace(/^Bearer\s+/i, '')
  if (expected && provided && provided === expected) return true
  const origin = String(auth.origin ?? '')
  const host = String(auth.host ?? '')
  if (origin && host) {
    try {
      if (new URL(origin).host === host) return true
    } catch { /* 非法 Origin 视为跨源 */ }
  }
  return false
}

function openAlerts(aisoc, status) {
  const rows = status === 'all'
    ? aisoc.db.all('alerts')
    : aisoc.db.where('alerts', (a) => a.status === 'open')
  const sorted = rows.sort((a, b) => (b.created_at ?? '').localeCompare(a.created_at ?? ''))
  return {
    total: aisoc.db.count('alerts'),
    items: sorted.slice(0, 100),
  }
}

// —— A/B 级核心构建函数（全部纯内存计算，只读） ——

const SEV_ORDER = { critical: 0, high: 1, medium: 2, low: 3, info: 4 }
const HOUR_MS = 3600000
// MITRE 战术清单单点化（FEAT-026）：与推断库共享，避免双份漂移
const MITRE_TACTICS = ATTACK_TACTICS

/** 工作队列：待办四类 + SLA 汇总（aging 分桶：告警未 ACK 时长） */
function buildQueue(aisoc) {
  const now = Date.now()
  const acked = new Set(
    aisoc.db.all('escalation_state').filter((e) => e.acknowledged_by).map((e) => e.alert_id),
  )
  const alerts = aisoc.db.where('alerts', (a) => a.status === 'open')
    .sort((a, b) => (SEV_ORDER[a.severity] ?? 9) - (SEV_ORDER[b.severity] ?? 9) ||
      (b.created_at ?? '').localeCompare(a.created_at ?? ''))
  const aging = { lt2h: 0, h2to24: 0, gt24h: 0 }
  for (const a of alerts) {
    const t = Date.parse(a.created_at ?? '')
    const age = Number.isFinite(t) ? now - t : 0
    if (age < 2 * HOUR_MS) aging.lt2h++
    else if (age < 24 * HOUR_MS) aging.h2to24++
    else aging.gt24h++
  }
  const cases = aisoc.db.all('cases')
  const slaCases = cases.filter((c) => !['closed', 'resolved'].includes(c.status) && c.sla_due_at)
  const approvals = aisoc.db.where('approvals', (a) => a.status === 'pending')
  const runsById = new Map(aisoc.db.all('playbook_runs').map((r) => [r.id, r]))
  return {
    alerts: { aging, unacked: alerts.filter((a) => !acked.has(a.id)).length, items: alerts.slice(0, 30) },
    approvals: approvals.map((a) => ({ ...a, playbook_id: runsById.get(a.run_id)?.playbook_id ?? null })),
    cases_investigating: cases.filter((c) => c.status === 'investigating'),
    tickets: aisoc.db.where('tickets', (t) => ['open', 'in_progress'].includes(t.status)).slice(0, 30),
    sla: {
      overdue: slaCases.filter((c) => Date.parse(c.sla_due_at) < now).length,
      due_soon: slaCases.filter((c) => {
        const t = Date.parse(c.sla_due_at)
        return Number.isFinite(t) && t >= now && t - now < 4 * HOUR_MS
      }).length,
    },
  }
}

/** 案件详情：notes + 关联告警 + 攻击链 BFS（entity_edges 单向邻接，防环防爆炸） */
function caseDetail(aisoc, payload) {
  const id = payload?.id
  const cs = id ? aisoc.db.get('cases', id) : null
  if (!cs) throw new Error('案件不存在')
  const notes = aisoc.db.all('case_notes').filter((n) => n.case_id === id)
  const alertIds = Array.isArray(cs.alert_ids) ? cs.alert_ids : []
  const alerts = alertIds.map((aid) => aisoc.db.get('alerts', aid)).filter(Boolean)
  const seeds = [...new Set(alerts.map((a) => a.entity).filter(Boolean))]
  const adj = new Map()
  for (const e of aisoc.db.all('entity_edges')) {
    if (!adj.has(e.src)) adj.set(e.src, [])
    adj.get(e.src).push(e)
  }
  const chain = []
  const seen = new Set(seeds)
  let frontier = seeds
  for (let depth = 0; depth < 3 && frontier.length > 0 && chain.length < 60; depth++) {
    const next = []
    for (const node of frontier) {
      for (const e of adj.get(node) ?? []) {
        if (chain.length >= 60) break
        chain.push({ from: e.src, relation: e.relation, to: e.dst, depth: depth + 1 })
        if (!seen.has(e.dst)) { seen.add(e.dst); next.push(e.dst) }
      }
    }
    frontier = next
  }
  return { case: cs, notes, alerts, attack_chain: chain, entities: [...seen] }
}

/** 覆盖率：MITRE 14 战术矩阵 + 调优视图（overlay 状态 + 命中统计，调整走 Agent 工具） */
function buildCoverage(aisoc) {
  const rules = aisoc.db.all('detection_rules')
  const byTactic = new Map()
  for (const r of rules) {
    const key = r.tactic ?? '(未标注)'
    if (!byTactic.has(key)) byTactic.set(key, new Set())
    byTactic.get(key).add(r.technique)
  }
  const alerts = aisoc.db.all('alerts')
  const alertsByRule = {}
  for (const a of alerts) alertsByRule[a.rule_id] = (alertsByRule[a.rule_id] ?? 0) + 1
  const now = Date.now()
  const covered = MITRE_TACTICS.filter((t) => byTactic.has(t))
  const coveragePct = Math.round((covered.length / MITRE_TACTICS.length) * 100)

  // ⑥ ATT&CK 覆盖漂移（gap A⑥）：当日快照幂等 upsert（data，非 side-effect），返回近 30 天历史 + 与上一快照的 diff
  const snapshots = aisoc.db.all('attack_coverage_snapshots').sort((a, b) => String(a.date).localeCompare(String(b.date))).slice(-30)
  const today = new Date().toISOString().slice(0, 10)
  const prev = [...snapshots].reverse().find((s) => s.date !== today)
  const drift = prev
    ? {
        since: prev.date,
        pct_delta: coveragePct - (prev.coverage_pct ?? 0),
        gained: covered.filter((t) => !(prev.tactics ?? []).includes(t)),
        lost: (prev.tactics ?? []).filter((t) => !covered.includes(t)),
      }
    : null
  const todaySnap = { date: today, coverage_pct: coveragePct, total_rules: rules.length, enabled_rules: rules.filter((r) => r.enabled !== false).length, tactics: covered }
  const exist = aisoc.db.where('attack_coverage_snapshots', (s) => s.date === today)[0]
  if (exist) aisoc.db.update('attack_coverage_snapshots', exist.id, { ...todaySnap, total_rules: rules.length })
  else aisoc.db.insert('attack_coverage_snapshots', { id: `cov_${today}`, ...todaySnap, created_at: new Date().toISOString() })

  // ⑦ 规则级 FP 统计（gap A⑦）：verdict 分布按规则聚合——fp 率高的规则即调优候选（triaged>=3 才给出率，样本太少不下结论）
  const byRuleVerdict = new Map()
  for (const a of alerts) {
    if (!a.verdict) continue
    const cur = byRuleVerdict.get(a.rule_id) ?? { tp: 0, fp: 0, benign: 0, needs_human: 0 }
    if (cur[a.verdict] !== undefined) cur[a.verdict]++
    else cur.needs_human++
    byRuleVerdict.set(a.rule_id, cur)
  }
  const fpRateOf = (ruleId) => {
    const v = byRuleVerdict.get(ruleId)
    if (!v) return null
    const triaged = v.tp + v.fp + v.benign + v.needs_human
    if (triaged < 3) return null
    return { fp_rate: Math.round((v.fp / triaged) * 100), triaged, ...v }
  }
  const ruleHealth = rules.map((r) => ({ id: r.id, name: r.name, ...(fpRateOf(r.id) ?? { fp_rate: null, triaged: 0 }) }))
    .filter((h) => h.fp_rate !== null)
    .sort((a, b) => b.fp_rate - a.fp_rate)

  return {
    tactics: MITRE_TACTICS.map((t) => ({
      tactic: t, rules: (byTactic.get(t) ?? new Set()).size,
      techniques: [...(byTactic.get(t) ?? new Set())],
    })),
    uncovered: MITRE_TACTICS.filter((t) => !byTactic.has(t)),
    other_tactics: [...byTactic.keys()].filter((t) => !MITRE_TACTICS.includes(t)),
    coverage_pct: Math.round((covered.length / MITRE_TACTICS.length) * 100),
    total_rules: rules.length,
    enabled_rules: rules.filter((r) => r.enabled !== false).length,
    // 覆盖率顾问（B 级 /coverage-advisor 对应）：未覆盖战术 → 补盲建议（建议型输出，需人工审核后经配置导入）
    advisor: MITRE_TACTICS.filter((t) => !byTactic.has(t)).map((t) => ({
      tactic: t,
      suggest: ADVISOR_SUGGEST[t] ?? '可用 Agent 分析历史事件归纳规则提案（人工审核后经 starter-rules 配置导入）',
    })),
    tuning: rules.map((r) => ({
      id: r.id, name: r.name, severity: r.severity, enabled: r.enabled !== false,
      severity_floor: r.severity_floor ?? null,
      suppressed: !!(r.suppressed_until && Date.parse(r.suppressed_until) > now),
      suppressed_until: r.suppressed_until ?? null, reason: r.reason ?? null,
      hits: alertsByRule[r.id] ?? 0,
      ...(() => { const v = fpRateOf(r.id); return v ? { fp_rate: v.fp_rate, triaged: v.triaged } : { fp_rate: null, triaged: 0 } })(),
    })),
    // ⑥ 覆盖漂移：近 30 天快照（含当日）+ 与上一快照 diff（gain/lost 战术）
    coverage_history: [...snapshots.filter((s) => s.date !== today), todaySnap]
      .sort((a, b) => String(a.date).localeCompare(String(b.date)))
      .map((s) => ({ date: s.date, coverage_pct: s.coverage_pct, total_rules: s.total_rules })),
    drift,
    // ⑦ 规则健康：有足够分诊样本的规则按 FP 率排序（fp_rate>=40% 建议调优/降级/抑制）
    rule_health: ruleHealth,
  }
}

/** SOC 洞察：MTTA/MTTC/7 日趋势/top 规则与实体/调查成本/SLA 逾期 */
function buildInsights(aisoc) {
  const now = Date.now()
  const alerts = aisoc.db.all('alerts')
  const DAY_MS = 24 * HOUR_MS
  const trend7 = Array.from({ length: 7 }, (_, i) => {
    const from = now - (6 - i) * DAY_MS
    return {
      day: new Date(from).toISOString().slice(5, 10),
      count: alerts.filter((a) => {
        const t = Date.parse(a.created_at ?? '')
        return Number.isFinite(t) && t >= from && t < from + DAY_MS
      }).length,
    }
  })
  const alertById = new Map(alerts.map((a) => [a.id, a]))
  const ackLats = aisoc.db.all('escalation_state')
    .filter((e) => e.acknowledged_by && e.ack_at && alertById.has(e.alert_id))
    .map((e) => (Date.parse(e.ack_at) - Date.parse(alertById.get(e.alert_id).created_at ?? '')) / 60000)
    .filter((m) => Number.isFinite(m) && m >= 0)
  const closeLats = aisoc.db.all('cases')
    .filter((c) => c.closed_at)
    .map((c) => (Date.parse(c.closed_at) - Date.parse(c.created_at ?? '')) / 3600000)
    .filter((h) => Number.isFinite(h) && h >= 0)
  const ruleNames = new Map(aisoc.db.all('detection_rules').map((r) => [r.id, r.name]))
  const byRule = {}
  const byEntity = {}
  for (const a of alerts) {
    byRule[a.rule_id] = (byRule[a.rule_id] ?? 0) + 1
    if (a.entity) byEntity[a.entity] = (byEntity[a.entity] ?? 0) + 1
  }
  const top = (m, n, labelFn) => Object.entries(m)
    .sort((x, y) => y[1] - x[1]).slice(0, n)
    .map(([key, count]) => ({ key, label: labelFn(key), count }))
  const runs = aisoc.db.all('investigation_runs')
  const openSlaCases = aisoc.db.all('cases')
    .filter((c) => !['closed', 'resolved'].includes(c.status) && c.sla_due_at)
  return {
    trend7,
    mtta_minutes: ackLats.length ? Math.round(ackLats.reduce((s, m) => s + m, 0) / ackLats.length) : null,
    mtta_samples: ackLats.length,
    mttc_hours: closeLats.length ? Math.round((closeLats.reduce((s, h) => s + h, 0) / closeLats.length) * 10) / 10 : null,
    mttc_samples: closeLats.length,
    top_rules: top(byRule, 5, (k) => ruleNames.get(k) ?? k),
    top_entities: top(byEntity, 5, (k) => k),
    investigation: {
      runs: runs.length,
      cost_usd: Math.round(runs.reduce((s, r) => s + (Number(r.cost_usd) || 0), 0) * 1000) / 1000,
      tokens: runs.reduce((s, r) => s + (Number(r.total_tokens) || 0), 0),
    },
    sla: { overdue: openSlaCases.filter((c) => Date.parse(c.sla_due_at) < now).length },
  }
}

/** 实体图：风险 Top 节点 + 邻接边 + 资产（全只读，图形渲染在客户端） */
const ADVISOR_SUGGEST = {
  reconnaissance: '外部扫描/枚举检测：对高失败率请求、非常规 UA、端口探测建窗口计数规则',
  'resource-development': '新注册域名/证书透明度订阅 + 新域名首次访问规则',
  'initial-access': '钓鱼附件落地与异常登录来源（地理/设备基线偏离）检测',
  execution: '脚本解释器命令行审计（powershell/cmd 编码参数、下载执行链）',
  persistence: '计划任务/服务注册/启动项/定时作业变更检测',
  'privilege-escalation': '提权事件与 sudo/su 异常使用、凭据组变更检测',
  'defense-evasion': '审计日志清除、杀软停用、安全策略修改检测（对应内置 R-AUDIT-LOG-CLEAR 可参考）',
  'credential-access': '凭据转储工具特征与暴力破解窗口计数检测',
  discovery: '账户/网络/进程枚举命令审计（whoami/net view 突发）',
  'lateral-movement': '远端服务创建与横向登录（非常规源主机访问敏感资产）检测',
  collection: '批量敏感文件访问与压缩打包预备行为检测',
  'command-and-control': '非常规端口外联、新域名 C2 心跳（周期性外呼）检测',
  exfiltration: '大流量外传与云盘上传、异常时段批量下载检测',
  impact: '加密勒索行为（批量写+改名+删卷影）与数据销毁检测',
}

/** 运营健康：管道漏斗 + 服务状态 + 来源分布 + 分诊质量（回答"管道本身是否正常"） */
function buildOperations(aisoc) {
  const now = Date.now()
  const events = aisoc.db.all('events')
  const alerts = aisoc.db.all('alerts')
  const dayAgo = now - 24 * HOUR_MS
  const in24 = (iso) => {
    const t = Date.parse(iso ?? '')
    return Number.isFinite(t) && t >= dayAgo
  }
  const bySource = {}
  for (const e of events) bySource[e.connector_type ?? 'unknown'] = (bySource[e.connector_type ?? 'unknown'] ?? 0) + 1
  const verdictDist = {}
  for (const a of alerts) if (a.verdict) verdictDist[a.verdict] = (verdictDist[a.verdict] ?? 0) + 1
  const triagedIds = new Set(alerts.filter((a) => a.verdict).map((a) => a.id))
  let escalatedToCase = 0
  for (const c of aisoc.db.all('cases')) {
    for (const aid of (Array.isArray(c.alert_ids) ? c.alert_ids : [])) if (triagedIds.has(aid)) escalatedToCase++
  }
  const openSlaCases = aisoc.db.all('cases')
    .filter((c) => !['closed', 'resolved'].includes(c.status) && c.sla_due_at)
  return {
    health: healthSnapshot(aisoc, aisoc.config),
    circuits: circuitSnapshot(),
    pipeline: {
      events_24h: events.filter((e) => in24(e.occurred_at)).length,
      events_total: events.length,
      alerts_24h: alerts.filter((a) => in24(a.created_at)).length,
      alerts_total: alerts.length,
      dlq: aisoc.db.count('dlq'),
    },
    by_source: Object.entries(bySource)
      .sort((x, y) => y[1] - x[1])
      .map(([source, count]) => ({ source, count })),
    triage_quality: {
      covered_pct: alerts.length ? Math.round((triagedIds.size / alerts.length) * 100) : 0,
      verdict_dist: verdictDist,
      escalated_to_case: escalatedToCase,
      open_cases: aisoc.db.where('cases', (c) => !['closed', 'resolved'].includes(c.status)).length,
      sla_overdue: openSlaCases.filter((c) => Date.parse(c.sla_due_at) < now).length,
    },
    escalation_queue: aisoc.db.where('escalation_state', (e) => !e.acknowledged_by).length,
  }
}

/** 审计：防篡改链验证 + 最近条目（append-only 表；导出走 aisoc_export_evidence）。
 *  chain 带断链定位（brokenAt/reason）：毫秒碰撞历史数据会误报"prev_hash 不连续"，
 *  内容篡改则报"entry_hash 校验失败"——两类原因页面分别引导（reseal vs 人工排查）。 */
// 审计页快照缓存（count 门控）：audit_log append-only——条数不变则页面快照必然一致，
// 免去每次轮询的全量重放 + 排序。append/reseal 都会改变条数 → 自动失效。展示层缓存；
// 显式验证工具（aisoc_verify_audit_chain）始终全价重放。
const _auditPageCache = new WeakMap()

function buildAudit(aisoc) {
  const n = aisoc.db.count('audit_log')
  const hit = _auditPageCache.get(aisoc.db)
  if (hit && hit.count === n) return hit.result
  const chain = aisoc.db.verifyAuditChain()
  const items = aisoc.db.all('audit_log')
    .sort((a, b) => (b.created_at ?? '').localeCompare(a.created_at ?? ''))
    .slice(0, 200)
  const result = {
    chain: { ok: chain.ok === true, entries: n, broken_at: chain.brokenAt ?? null, reason: chain.reason ?? null, seq_misorder: chain.seq_misorder ?? false },
    items,
  }
  _auditPageCache.set(aisoc.db, { count: n, result })
  return result
}

/** 合规：框架控制项 → 插件能力/Agent 工具映射（内置静态映射，证据可经审计链/台账导出佐证） */
const FRAMEWORKS = [
  {
    id: 'soc2', name: 'SOC 2 Type II',
    controls: [
      { id: 'CC4.1', title: '持续评估与监控', mapped: '分诊质量指标 + MITRE 覆盖率矩阵 + 调优视图', tools: [] },
      { id: 'CC6.1', title: '逻辑访问控制', mapped: '认领/审批人落审计链；写操作经 Agent 工具+审批门', tools: ['aisoc_ack_alert', 'aisoc_approve_step'] },
      { id: 'CC7.2', title: '异常事件监测', mapped: 'Ingest → 检测 → 关联 → 告警全链路', tools: ['aisoc_list_alerts'] },
      { id: 'CC7.3', title: '异常事件评估', mapped: 'AI 分诊 + 多步调查台账（token/成本留痕）', tools: ['aisoc_triage_alert', 'aisoc_investigate_alert'] },
      { id: 'CC7.4', title: '事件响应', mapped: '剧本编排 + 持久审批暂停 + 封闭动词表动作', tools: ['aisoc_start_playbook', 'aisoc_execute_action'] },
      { id: 'CC8.1', title: '变更与配置审计', mapped: '防篡改审计哈希链（append-only）', tools: ['aisoc_verify_audit_chain', 'aisoc_export_evidence'] },
    ],
  },
  {
    id: 'iso27001', name: 'ISO/IEC 27001:2022',
    controls: [
      { id: 'A.5.24', title: '事件管理计划', mapped: '案件工作流（升级阶梯 → 调查 → 结案）+ SLA 时钟', tools: ['aisoc_list_escalations'] },
      { id: 'A.5.25', title: '事件生命周期评估', mapped: '案件结案时长（MTTC）与结论回写', tools: ['aisoc_get_incident'] },
      { id: 'A.8.15', title: '日志记录', mapped: '全量事件落库 + 审计链（谁在何时做了什么）', tools: ['aisoc_search_events'] },
      { id: 'A.8.16', title: '监控活动', mapped: '检测规则引擎 + UEBA + 升级时钟', tools: ['aisoc_list_rules', 'aisoc_rule_stats'] },
      { id: 'A.8.9', title: '配置管理', mapped: '规则 overlay（抑制/降级）经审批与审计', tools: ['aisoc_suppress_rule'] },
    ],
  },
  {
    id: 'nist-csf', name: 'NIST CSF',
    controls: [
      { id: 'DE.AE', title: '异常与事件检测', mapped: '关联引擎事件簇 + 告警去重', tools: ['aisoc_list_incidents'] },
      { id: 'DE.CM', title: '持续监控', mapped: '实体风险评分 + 实体图 + 狩猎任务', tools: ['aisoc_get_entity_risk', 'aisoc_run_hunt'] },
      { id: 'RS.AN', title: '事件分析', mapped: 'AI 分诊 + 调查台账 + IOC 富化', tools: ['aisoc_triage_alert', 'aisoc_enrich_ioc'] },
      { id: 'RS.MI', title: '事件遏制与消除', mapped: '受控响应动作（Human-approved only）', tools: ['aisoc_execute_action'] },
      { id: 'RC.CO', title: '沟通', mapped: '证据包/报告导出 + 审计链佐证', tools: ['aisoc_export_report', 'aisoc_export_evidence'] },
    ],
  },
]

/** 实体图：风险 Top 节点 + 邻接边 + 资产（全只读，图形渲染在客户端） */
function buildGraph(aisoc) {
  const nodes = aisoc.db.all('entity_nodes')
  const edges = aisoc.db.all('entity_edges')
  const riskByKey = new Map(aisoc.db.all('entity_risk').map((r) => [r.entity_key, r.risk_score]))
  const topNodes = nodes
    .map((n) => ({ id: n.id, kind: n.kind, props: n.props ?? {}, risk: riskByKey.get(n.id) ?? null }))
    .sort((a, b) => (b.risk ?? 0) - (a.risk ?? 0))
    .slice(0, 40)
  const ids = new Set(topNodes.map((n) => n.id))
  return {
    totals: { nodes: nodes.length, edges: edges.length, risks: riskByKey.size, assets: aisoc.db.count('assets') },
    nodes: topNodes,
    edges: edges.filter((e) => ids.has(e.src) || ids.has(e.dst)).slice(0, 120),
    assets: aisoc.db.all('assets').slice(0, 50),
  }
}

/** JSON-RPC 风格分发（模块导出：扩展点/测试复用同一入口，与 HTTP 层语义一致） */
export async function dispatch(aisoc, body, auth = {}) {
  const handler = ENDPOINTS[body?.endpoint]
  if (!handler) {
    return { status: 404, payload: { ok: false, error: { code: 'AISOC_NOT_FOUND', message: `未知 endpoint: ${body?.endpoint}，可用：${Object.keys(ENDPOINTS).join('/')}` } } }
  }
  if (WRITE_ENDPOINTS.has(body.endpoint) && !writeAuthed(aisoc, auth)) {
    return { status: 403, payload: { ok: false, error: { code: 'AISOC_AUTH_FAILED', message: '写操作需要 ingest_token Bearer 或同源请求' } } }
  }
  try {
    return { status: 200, payload: { ok: true, data: await handler(aisoc, body?.payload ?? {}) } }
  } catch (err) {
    return { status: 500, payload: { ok: false, error: { code: 'AISOC_SERVER_ERROR', message: err.message } } }
  }
}

/** 只读 HTML 总览（服务端渲染） */
function renderHtml(aisoc) {
  const open = aisoc.db.where('alerts', (a) => a.status === 'open')
    .sort((a, b) => (b.created_at ?? '').localeCompare(a.created_at ?? ''))
    .slice(0, 50)
  const rows = open.length === 0
    ? '<tr><td colspan="4">暂无 open 告警——可用 Agent 工具 aisoc_load_demo_data 加载示例数据</td></tr>'
    : open.map((a) => `<tr><td>${esc(a.id)}</td><td>${esc(a.severity)}</td><td>${esc(a.title)}</td><td>${esc(a.entity)}</td></tr>`).join('')
  return `<!doctype html><html><head><meta charset="utf-8"><title>AiSOC</title></head>
<body><h1>AiSOC Console（只读）</h1>
<p>ACK/审批/动作等写操作请使用 Agent 工具（经审批门）；本页面仅展示 open 告警。</p>
<table border="1" cellpadding="4"><tr><th>id</th><th>severity</th><th>title</th><th>entity</th></tr>${rows}</table>
</body></html>`
}

function esc(s) {
  return String(s ?? '').replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]))
}
