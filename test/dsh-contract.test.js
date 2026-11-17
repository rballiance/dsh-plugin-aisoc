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
function quietCtx(extra = {}) {
  return { logger: { info() {}, warn() {}, error() {} }, ...extra }
}

function seedAlert(aisoc) {
  const r = aisoc.ingest.ingest([
    { action: 'audit.log.clear', outcome: 'success', severity: 'critical', actor: { kind: 'user', id: 'ghost@corp' }, raw: { actor: { id: 'ghost@corp' } } },
  ])
  return aisoc.db.get('alerts', aisoc.detect.onPromotable({ id: r.ids[0] })[0].alertId)
}

test('connection.fetch：POST /api/aisoc 单端点分发（dsh 真实契约）', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'aisoc-conn-'))
  try {
    const routes = []
    const ctx = quietCtx({ connection: { fetch: { register: (def) => { routes.push(def) } } } })
    const { aisoc } = await apply(ctx, tempConfig(dir))
    assert.equal(aisoc.console.mode, 'connection')
    assert.deepEqual(routes.map((r) => `${r.methods[0]} ${r.path}`), ['POST /api/aisoc', 'GET /api/aisoc/panel'])
    assert.equal(routes[0].requestBody, 'buffered')

    // health 分发
    const req = new Request('http://dsh/api/aisoc', { method: 'POST', body: JSON.stringify({ endpoint: 'health' }) })
    const res = await routes[0].fetch(req)
    assert.equal(res.status, 200)
    const body = await res.json()
    assert.equal(body.ok, true)
    assert.equal(body.data.audit_chain_ok, true)

    // alerts 分发 + 未知 endpoint
    const req2 = new Request('http://dsh/api/aisoc', { method: 'POST', body: JSON.stringify({ endpoint: 'alerts' }) })
    assert.equal((await routes[0].fetch(req2).then((r) => r.json())).ok, true)
    const bad = new Request('http://dsh/api/aisoc', { method: 'POST', body: JSON.stringify({ endpoint: 'free-sql' }) })
    const badRes = await routes[0].fetch(bad)
    assert.equal(badRes.status, 404)
    assert.equal((await badRes.json()).error.code, 'AISOC_NOT_FOUND')

    // 非 JSON body → 400
    const raw = new Request('http://dsh/api/aisoc', { method: 'POST', body: 'not json' })
    assert.equal((await routes[0].fetch(raw)).status, 400)

    // HTML 面板路由
    const panel = await routes[1].fetch(new Request('http://dsh/api/aisoc/panel'))
    assert.ok((await panel.text()).includes('<html'))
  } finally {
    rmSafe(dir)
  }
})

test('ctx.effect：生命周期 disposer（dsh 真实契约，无 dispose 事件）', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'aisoc-eff-'))
  try {
    const effects = []
    const ctx = quietCtx({ effect: (fn, label) => { effects.push([fn, label]) } })
    await apply(ctx, tempConfig(dir))
    const labels = effects.map(([, l]) => l)
    assert.ok(labels.includes('aisoc: dispose'), `应注册 effect，实际: ${labels.join(',')}`)

    // cordis 语义：effect(fn) 立即执行 fn（setup），其返回值才是 disposer。
    // 插件注册的是 () => dispose——执行 setup 得到 dispose，调用它完成清理。
    const [setup] = effects.find(([fn, l]) => l === 'aisoc: dispose')
    assert.equal(typeof setup, 'function')
    const disposer = setup()
    assert.equal(typeof disposer, 'function', 'setup 应返回 disposer')
    const { aisoc } = { aisoc: ctx.aisoc }
    disposer()
    assert.equal(aisoc.db.driver.closed, true, 'effect disposer 触发后存储关闭')
  } finally {
    rmSafe(dir)
  }
})

test('ctx.tools.register：宿主工具注册 + {ok,data|error} 统一包装', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'aisoc-toolhost-'))
  try {
    const registered = []
    const ctx = quietCtx({ tools: { register: (def) => { registered.push(def) } } })
    const { aisoc } = await apply(ctx, tempConfig(dir, { triage: { enabled: false } }))
    assert.equal(aisoc.toolsMeta.mode, 'host')
    assert.equal(registered.length, aisoc.toolsMeta.count)
    assert.ok(registered.every((d) => typeof d.execute === 'function' && d.name && d.description))

    // 宿主侧调用也走统一包装：禁用 Service → ok:false + AISOC_DISABLED
    const triage = registered.find((d) => d.name === 'aisoc_triage_alert')
    const out = await triage.execute({ alert_id: 'x' })
    assert.equal(out.ok, false)
    assert.equal(out.error.code, 'AISOC_DISABLED')
  } finally {
    rmSafe(dir)
  }
})

test('ctx.llm.stream：宿主流式模型 → 聚合为 complete（判决+usage）', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'aisoc-stream-'))
  try {
    const seenRequests = []
    const ctx = quietCtx({
      llm: {
        async *stream(request) {
          seenRequests.push(request)
          yield { type: 'block-start', index: 0, blockType: 'text' }
          yield { type: 'text-delta', index: 0, text: '{"verdict":"tp","confidence":0.9,' }
          yield { type: 'text-delta', index: 0, text: '"rationale":"ghost@corp 清空审计日志，命中 R-AUDIT-LOG-CLEAR",' }
          yield { type: 'text-delta', index: 0, text: '"recommended_actions":["send_notification"]}' }
          yield { type: 'usage', usage: { totalTokens: 321 } }
          yield { type: 'finish', reason: { kind: 'stop' } }
        },
      },
    })
    const { aisoc } = await apply(ctx, tempConfig(dir, { triage: { auto: false } }))
    assert.equal(aisoc.llm.kind, 'llm')

    const alert = seedAlert(aisoc)
    const out = await aisoc.triage.triageAlert(alert.id, { trigger: 'manual' })
    assert.equal(out.path, 'llm', '判决路径标注为宿主 llm')
    assert.equal(out.verdict, 'tp')
    assert.equal(out.case, null, 'tp 判决不自动立案')

    // 请求形状符合 dsh 契约：messages 数组、maxTokens
    assert.equal(seenRequests.length, 1)
    assert.ok(Array.isArray(seenRequests[0].messages))
    assert.ok(seenRequests[0].maxTokens > 0)

    const run = aisoc.ledger.getRun(out.runId)
    assert.equal(run.total_tokens, 321, 'usage chunk 归因到台账')
  } finally {
    rmSafe(dir)
  }
})

test('console 分发：A/B 级核心端点（queue/case_detail/coverage/insights/graph）', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'aisoc-ab-'))
  try {
    const routes = []
    const ctx = quietCtx({ connection: { fetch: { register: (def) => { routes.push(def) } } } })
    const { aisoc } = await apply(ctx, tempConfig(dir))
    const call = (endpoint, payload) =>
      routes[0].fetch(new Request('http://dsh/api/aisoc', {
        method: 'POST',
        body: JSON.stringify({ endpoint, payload: payload ?? null }),
      })).then((r) => r.json())

    seedAlert(aisoc)
    // 告警升级到案件（escalate + case 服务），保证 queue/case_detail 有数据
    aisoc.escalate.ack(aisoc.db.all('alerts')[0].id, 'soc-lead')

    // queue：aging 分桶 + sla 汇总 + 四类待办
    const q = await call('queue')
    assert.equal(q.ok, true)
    assert.ok(q.data.alerts.aging, 'aging 分桶存在')
    assert.ok(typeof q.data.sla.overdue === 'number')
    assert.ok(Array.isArray(q.data.approvals))

    // coverage：14 战术矩阵 + tuning 明细
    const cov = await call('coverage')
    assert.equal(cov.ok, true)
    assert.equal(cov.data.tactics.length, 14, 'MITRE 14 战术')
    assert.ok(typeof cov.data.coverage_pct === 'number')
    assert.ok(Array.isArray(cov.data.tuning) && cov.data.tuning.length > 0)

    // insights：MTTA（上一步 ack 产生样本）/7 日趋势/成本
    const ins = await call('insights')
    assert.equal(ins.ok, true)
    assert.equal(ins.data.trend7.length, 7)
    assert.ok(ins.data.mtta_minutes !== null, 'ack 样本存在时 MTTA 可计算')

    // graph：totals + nodes/edges
    const g = await call('graph')
    assert.equal(g.ok, true)
    assert.ok(typeof g.data.totals.nodes === 'number')
    assert.ok(Array.isArray(g.data.nodes) && Array.isArray(g.data.edges))

    // case_detail：未知 id → 500（案件不存在）
    const bad = await call('case_detail', { id: 'CASE-NOT-EXIST' })
    assert.equal(bad.ok, false)
    assert.match(bad.error.message, /案件不存在/)

    // operations：health 快照 + 管道漏斗 + 分诊质量
    const ops = await call('operations')
    assert.equal(ops.ok, true)
    assert.ok(typeof ops.data.health.services === 'object')
    assert.ok(typeof ops.data.pipeline.events_total === 'number')
    assert.ok(typeof ops.data.triage_quality.covered_pct === 'number')

    // audit：链验证 + 条目列表
    const aud = await call('audit')
    assert.equal(aud.ok, true)
    assert.equal(aud.data.chain.ok, true)
    assert.ok(Array.isArray(aud.data.items))

    // compliance：三个框架的控制项映射
    const comp = await call('compliance')
    assert.equal(comp.ok, true)
    assert.equal(comp.data.frameworks.length, 3)
    assert.ok(comp.data.frameworks.every((f) => f.controls.length > 0))

    // coverage.advisor：未覆盖战术的补盲建议
    const cov2 = await call('coverage')
    assert.ok(Array.isArray(cov2.data.advisor))
  } finally {
    rmSafe(dir)
  }
})

test('infra 编排：compose 生成 / 只读门 / 状态探测 / 异步端点', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'aisoc-infra-'))
  try {
    const routes = []
    const ctx = quietCtx({ connection: { fetch: { register: (def) => { routes.push(def) } } } })
    const { aisoc } = await apply(ctx, tempConfig(dir))
    const call = (endpoint, payload) =>
      routes[0].fetch(new Request('http://dsh/api/aisoc', {
        method: 'POST',
        body: JSON.stringify({ endpoint, payload: payload ?? null }),
      })).then((r) => r.json())
    const infra = aisoc.infra

    // composeYaml：镜像 + 偏移端口 + bind mount（纯函数）
    const { composeYaml } = await import('../lib/services/infra.js')
    const yaml = composeYaml(aisoc.config.infra, 'D:/tmp/infra')
    assert.match(yaml, /clickhouse\/clickhouse-server:23\.8/)
    assert.match(yaml, /neo4j:5\.15-community/)
    assert.match(yaml, /opensearchproject\/opensearch:2\.11\.0/)
    assert.match(yaml, /127\.0\.0\.1:18123:8123/)
    assert.match(yaml, /D:\/tmp\/infra\/clickhouse/)

    // up()：默认 enabled=false → 明确拒绝（不偷偷拉镜像）
    await assert.rejects(() => infra.up(), /AISOC_INFRA_DISABLED|未启用/)

    // lakeQuery 只读门：写操作/多语句拒绝（不触网）
    await assert.rejects(() => infra.lakeQuery('DROP TABLE aisoc.raw_events'), /只读/)
    await assert.rejects(() => infra.lakeQuery('INSERT INTO aisoc.raw_events FORMAT JSONEachRow {}'), /只读|INSERT/)
    await assert.rejects(() => infra.lakeQuery('SELECT 1; SELECT 2'), /单条/)

    // 状态探测：形状稳定（本机 docker 可用则三项服务全列出；不可用也不抛）
    const st = await infra.status()
    assert.equal(st.services.length, 3)
    assert.ok(typeof st.lake_up === 'boolean')
    assert.ok(['clickhouse', 'neo4j', 'opensearch'].every((k) => st.services.some((s) => s.key === k)))

    // console 异步端点：infra 状态 + lake_query 只读拒绝经 HTTP 语义返回
    const viaHttp = await call('infra')
    assert.equal(viaHttp.ok, true)
    assert.equal(viaHttp.data.services.length, 3)
    const bad = await call('lake_query', { sql: 'DELETE FROM aisoc.raw_events' })
    assert.equal(bad.ok, false)
    assert.match(bad.error.message, /只读/)

    // ingest 湖写入钩子：不阻断主链路（湖未就绪时静默）
    aisoc.ingest.ingest([{ action: 'login', actor: { id: 'u1' }, severity: 'low' }])
  } finally {
    rmSafe(dir)
  }
})

test('FEAT-121/122：连接器解析 / retro 自动触发 / 情报检索 / 规则导入 / 模板扩充', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'aisoc-f121-'))
  try {
    const routes = []
    const ctx = quietCtx({ connection: { fetch: { register: (def) => { routes.push(def) } } } })
    const { aisoc } = await apply(ctx, tempConfig(dir, {
      intel: { enabled: true, retro_enabled: true, kev: { enabled: false } },
    }))
    const call = (endpoint, payload) =>
      routes[0].fetch(new Request('http://dsh/api/aisoc', {
        method: 'POST',
        body: JSON.stringify({ endpoint, payload: payload ?? null }),
      })).then((r) => r.json())

    // parseFeedPayload：三种格式（纯函数）
    const { parseFeedPayload } = await import('../lib/services/connectors.js')
    assert.equal(parseFeedPayload([{ action: 'a' }]).format, 'array')
    assert.equal(parseFeedPayload({ events: [{ action: 'a' }] }).format, 'envelope')
    assert.equal(parseFeedPayload('{"action":"a"}\n{"action":"b"}\n').format, 'ndjson')
    assert.throws(() => parseFeedPayload({ nope: 1 }), /无法解析/)

    // retro 自动触发（opt-in）：新 IOC 入库 → 扫历史事件 → retro 告警 + hunts 留痕
    aisoc.ingest.ingest([{ action: 'file.download', outcome: 'success', severity: 'low', raw: { url: 'http://evil.example/x' } }])
    const imp = aisoc.intel.importCsv('domain,evil.example', 'test-feed')
    assert.ok(imp.retro, 'retro_enabled=true 时返回 retro 结果')
    assert.ok(imp.retro.retro_alerts >= 1, '历史事件命中 IOC 产 retro 告警')
    const retroHunt = aisoc.db.where('hunts', (h) => h.template === 'retro-ioc-sweep')[0]
    assert.ok(retroHunt, 'retro 触发留痕 hunts 表')

    // hunt 模板扩充：retro-ioc-sweep 可经 runHunt 手动触发
    const manual = aisoc.hunt.runHunt('retro-ioc-sweep', {}, { trigger: 'manual' })
    assert.ok(manual.count >= 0)
    assert.ok(Object.keys(aisoc.hunt.HUNT_TEMPLATES).length >= 20, '模板库 ≥20')

    // 情报全文检索：进程内模糊（OpenSearch 不可达自动兜底 + source 标注）
    const sr = await aisoc.intel.searchIntel('evil')
    assert.ok(sr.total >= 1)
    assert.ok(['in-process', 'opensearch', 'opensearch+local'].includes(sr.source))
    const sr2 = await aisoc.intel.searchIntel('EVIL.EXAMPLE')
    assert.ok(sr2.items[0].ioc_value === 'evil.example', '大小写不敏感精确命中')

    // 规则批量导入：合法入库 + 非法逐条 refuse
    const imported = aisoc.detect.loadRules([
      { id: 'R-TEST-001', name: '测试规则', severity: 'high', tactic: 'execution', technique: 'T1059', match: { action: 'script.run' } },
      { id: 'R-TEST-002', name: '缺 match', severity: 'low', tactic: 'discovery', technique: 'T1018' },
    ])
    assert.equal(imported.filter((r) => r.accepted).length, 1)
    assert.equal(imported.filter((r) => !r.accepted)[0].reason, '缺少字段: match')
    assert.ok(aisoc.detect.listRules().some((r) => r.id === 'R-TEST-001'))

    // console 端点：connectors（空声明）/ intel_search
    const conn = await call('connectors')
    assert.equal(conn.ok, true)
    assert.deepEqual(conn.data, [])
    const viaHttp = await call('intel_search', { query: 'evil' })
    assert.equal(viaHttp.ok, true)
    assert.ok(viaHttp.data.total >= 1)
  } finally {
    rmSafe(dir)
  }
})

test('审计链：同毫秒高频写入不误报断链（seq 单调排序）+ 篡改仍可检出 + reseal 修复', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'aisoc-audit-'))
  try {
    const routes = []
    const ctx = quietCtx({ connection: { fetch: { register: (def) => { routes.push(def) } } } })
    const { aisoc } = await apply(ctx, tempConfig(dir))
    const db = aisoc.db

    // 高频写 60 条（远超毫秒精度，必产生同毫秒碰撞）
    for (let i = 0; i < 60; i++) db.appendAudit({ action: `bulk.${i}`, resource: 'events', resource_id: String(i) })
    const v1 = db.verifyAuditChain()
    assert.equal(v1.ok, true, `同毫秒高频写入后链必须连续（实际: ${v1.reason ?? 'ok'} @ ${v1.brokenAt ?? ''}）`)

    // O(1) append 后链仍连续（链尾状态内存推进的正确性）
    db.appendAudit({ action: 'chain.tail.probe', resource: 'events', resource_id: '0' })
    const v1b = db.verifyAuditChain()
    assert.equal(v1b.ok, true, '内存链尾推进后新行串链正确')
    assert.equal(v1b.entries, v1.entries + 1)

    // 篡改检测仍然有效：破坏一条已入链的 entry_hash → 重放失败
    const rows = db.driver.all('audit_log')
    db.driver.adminUpdate('audit_log', rows[10].id, { entry_hash: 'deadbeef' })
    const v2 = db.verifyAuditChain()
    assert.equal(v2.ok, false)
    assert.match(v2.reason, /篡改/)

    // reseal：按确定性排序重算哈希修复（显式授权操作，留痕）
    const re = db.resealAuditChain()
    assert.equal(re.resealed, v1b.entries, 'reseal 覆盖全部既有行')
    const v3 = db.verifyAuditChain()
    assert.equal(v3.ok, true)
    const sealed = db.driver.get('audit_log', re.audit_id)
    assert.ok(sealed, 'reseal 自身进审计链')
  } finally {
    rmSafe(dir)
  }
})

test('扩展点（§15）：registerEndpoint（含写鉴权/冲突/注销）+ registerTool（冲突/注销）+ aisoc.extend 装配', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'aisoc-ext-'))
  try {
    const routes = []
    const ctx = quietCtx({ connection: { fetch: { register: (def) => { routes.push(def) } } } })
    const { aisoc } = await apply(ctx, tempConfig(dir, { ingest: { enabled: true, ingest_token: 'ext-token' } }))

    // —— aisoc.extend 装配形态
    assert.ok(aisoc.extend, 'extend 命名空间存在')
    assert.equal(typeof aisoc.extend.registerEndpoint, 'function', 'registerEndpoint 可用（console 已启用）')
    assert.equal(typeof aisoc.extend.registerTool, 'function')
    assert.ok(aisoc.extend.bus, 'bus 暴露给扩展方')

    // —— 数据面：只读端点注册 + 调用 + 冲突拒绝 + 注销
    const disposer = aisoc.extend.registerEndpoint('ext_probe', (a, p) => ({ echo: p?.x ?? null }), { description: '测试端点' })
    const call = (endpoint, payload, headers = {}) =>
      routes[0].fetch(new Request('http://dsh/api/aisoc', { method: 'POST', headers, body: JSON.stringify({ endpoint, payload: payload ?? null }) })).then((r) => r.json())
    const probe = await call('ext_probe', { x: 42 })
    assert.equal(probe.ok, true)
    assert.equal(probe.data.echo, 42)
    assert.throws(() => aisoc.extend.registerEndpoint('ext_probe', () => ({})), /已存在/, '重名拒绝')
    assert.throws(() => aisoc.extend.registerEndpoint('health', () => ({})), /已存在/, '内置端点不可覆盖')
    assert.throws(() => aisoc.extend.registerEndpoint('Bad-Name', () => ({})), /非法 endpoint/)
    disposer()
    const gone = await call('ext_probe')
    assert.equal(gone.ok, false)
    assert.match(gone.error.message, /未知 endpoint/)

    // —— 写端点：write=true 自动纳入写鉴权（无凭证 403 / Bearer 200）
    aisoc.extend.registerEndpoint('ext_write', (a, p) => ({ wrote: p?.v ?? null }), { write: true })
    const denied = await call('ext_write', { v: 1 })
    assert.equal(denied.error.code, 'AISOC_AUTH_FAILED', '扩展写端点受写鉴权保护')
    const allowed = await call('ext_write', { v: 1 }, { Authorization: 'Bearer ext-token' })
    assert.equal(allowed.ok, true)
    assert.equal(allowed.data.wrote, 1)

    // —— 工具面：注册 + 冲突 + 注销
    const toolDisposer = aisoc.extend.registerTool({
      name: 'aisoc_ext_probe',
      description: '扩展工具：回显输入',
      parameters: { type: 'object', properties: { x: { type: 'number' } }, required: [] },
      execute: async ({ x }) => ({ echo: x ?? null }),
    })
    assert.ok(aisoc.tools.aisoc_ext_probe, 'fallback 模式下进 aisoc.tools 注册表')
    const toolOut = await aisoc.tools.aisoc_ext_probe.execute({ x: 7 })
    assert.equal(toolOut.ok, true)
    assert.equal(toolOut.data.echo, 7)
    assert.throws(() => aisoc.extend.registerTool({ name: 'aisoc_ext_probe', execute: async () => ({}) }), /已存在/)
    toolDisposer()
    assert.ok(!aisoc.tools.aisoc_ext_probe, '注销后从注册表移除')
  } finally {
    rmSafe(dir)
  }
})

test('CRUD（FEAT-123）：删规则/删IOC/关告警/结案 + HTTP 写鉴权', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'aisoc-crud-'))
  try {
    const routes = []
    const ctx = quietCtx({ connection: { fetch: { register: (def) => { routes.push(def) } } } })
    const { aisoc } = await apply(ctx, tempConfig(dir, { ingest: { enabled: true, ingest_token: 'crud-token' } }))
    const call = (endpoint, payload, headers = {}) =>
      routes[0].fetch(new Request('http://dsh/api/aisoc', {
        method: 'POST',
        headers,
        body: JSON.stringify({ endpoint, payload: payload ?? null }),
      })).then((r) => r.json())

    // —— D：删规则（audit 留痕 + 缓存刷新）
    const seed = aisoc.detect.loadRules([{ id: 'R-CRUD-1', name: '待删', severity: 'low', tactic: 'discovery', technique: 'T1018', match: { action: 'enum.run' } }])[0]
    assert.ok(seed.accepted)
    const del = aisoc.detect.deleteRule('R-CRUD-1')
    assert.equal(del.deleted, 'R-CRUD-1')
    assert.ok(!aisoc.detect.listRules().some((r) => r.id === 'R-CRUD-1'))
    assert.ok(aisoc.db.where('audit_log', (a) => a.action === 'rule.delete').length >= 1)
    assert.throws(() => aisoc.detect.deleteRule('R-CRUD-1'), /不存在/)

    // —— D：删 IOC（同 value 多 type 全删）+ C：HTTP ioc_upsert
    aisoc.intel.upsertIoc({ ioc_type: 'ip', ioc_value: '9.9.9.9' })
    aisoc.intel.upsertIoc({ ioc_type: 'domain', ioc_value: '9.9.9.9' })
    const removed = aisoc.intel.removeIoc('9.9.9.9')
    assert.equal(removed.removed, 2)
    assert.throws(() => aisoc.intel.removeIoc('9.9.9.9'), /不在库中/)

    // —— U：关告警 + 结案
    aisoc.ingest.ingest([{ action: 'audit.log.clear', outcome: 'success', severity: 'critical', actor: { kind: 'user', id: 'u1' }, raw: { actor: { id: 'u1' } } }])
    const alertId = aisoc.db.where('alerts', (a) => a.status === 'open')[0].id
    const closed = aisoc.escalate.close(alertId, 'tester', '误报')
    assert.equal(closed.status, 'closed')
    assert.equal(closed.closed_by, 'tester')
    const caseRow = aisoc.db.insert('cases', { id: 'CASE-CRUD-1', status: 'open', alert_ids: [alertId], created_at: new Date().toISOString() })
    const closedCase = aisoc.db.update('cases', 'CASE-CRUD-1', { status: 'closed', closed_at: new Date().toISOString() })
    assert.equal(closedCase.status, 'closed')

    // —— HTTP 写鉴权：无凭证跨源写 → 403；Bearer token → 放行；同源 Origin → 放行
    const noAuth = await call('rule_delete', { id: 'R-CRUD-1' })
    assert.equal(noAuth.ok, false)
    assert.equal(noAuth.error.code, 'AISOC_AUTH_FAILED')
    const withToken = await call('rule_upsert', { rule: { id: 'R-CRUD-2', name: 'HTTP 导入', severity: 'low', tactic: 'impact', technique: 'T1485', match: { action: 'wipe' } } }, { Authorization: 'Bearer crud-token' })
    assert.equal(withToken.ok, true)
    assert.equal(withToken.data.accepted, 1)
    const sameOrigin = await call('ioc_delete', { value: 'nope.invalid' }, { Origin: 'http://dsh', Host: 'dsh' })
    assert.equal(sameOrigin.ok, false) // 同源放行但业务 404（不在库中）
    assert.match(sameOrigin.error.message, /不在库中/)
    const iocAdd = await call('ioc_upsert', { ioc_type: 'ip', ioc_value: '8.8.8.8', source: 'crud' }, { Authorization: 'Bearer crud-token' })
    assert.equal(iocAdd.ok, true)
    const alertClose = await call('alert_update', { id: alertId, action: 'close', by: 'http', reason: 'x' }, { Authorization: 'Bearer crud-token' })
    assert.equal(alertClose.ok, true)
    const caseClose = await call('case_update', { id: 'CASE-CRUD-1', action: 'close', note: 'done' }, { Authorization: 'Bearer crud-token' })
    assert.equal(caseClose.ok, true)
    const tkt = await call('ticket_create', { title: 'HTTP 工单' }, { Authorization: 'Bearer crud-token' })
    assert.equal(tkt.ok, true)
    const tktUp = await call('ticket_update', { id: tkt.data.id, status: 'in_progress' }, { Authorization: 'Bearer crud-token' })
    assert.equal(tktUp.data.status, 'in_progress')
    // —— U：规则启停（overlay，reason 必填落审计）
    aisoc.detect.loadRules([{ id: 'R-CRUD-3', name: '启停目标', severity: 'low', tactic: 'impact', technique: 'T1485', match: { action: 'wipe' } }])
    const toggled = await call('rule_toggle', { id: 'R-CRUD-3', enabled: false, reason: '误报观察' }, { Authorization: 'Bearer crud-token' })
    assert.equal(toggled.ok, true)
    assert.equal(aisoc.detect.listRules().find((r) => r.id === 'R-CRUD-3').enabled, 0)
    const backOn = await call('rule_toggle', { id: 'R-CRUD-3', enabled: true, reason: '观察结束' }, { Authorization: 'Bearer crud-token' })
    assert.equal(backOn.data.enabled, true)
    // 只读端点不受写鉴权影响
    const readOk = await call('health')
    assert.equal(readOk.ok, true)

    // —— C：立案（去重 / HTTP / 审计 / SLA）
    aisoc.ingest.ingest([{ action: 'audit.log.clear', outcome: 'success', severity: 'critical', actor: { kind: 'user', id: 'u9' }, raw: { actor: { id: 'u9' } } }])
    const alert2 = aisoc.db.where('alerts', (a) => a.status === 'open')
      .find((a) => !aisoc.db.where('cases', (c) => !['closed', 'resolved'].includes(c.status ?? 'open') && (c.alert_ids ?? []).includes(a.id))[0])
    const c1 = aisoc.corr.createCase({ title: 'HTTP 前立案', priority: 'critical', alert_ids: [alert2.id], source: 'console' })
    assert.equal(c1.deduped, false)
    assert.equal(c1.case.status, 'open')
    assert.ok(c1.case.sla_due_at > c1.case.created_at, 'SLA 到期时间已按 sla_hours 设置')
    const c2 = aisoc.corr.createCase({ title: '重复立案', alert_ids: [alert2.id] })
    assert.equal(c2.deduped, true, '同告警已有未结案件 → 去重返回既有')
    assert.equal(c2.case.id, c1.case.id)
    assert.ok(aisoc.db.where('audit_log', (a) => a.action === 'case.created').length >= 1)
    const viaCaseCreate = await call('case_create', { title: 'HTTP 立案', alert_ids: [alert2.id] }, { Authorization: 'Bearer crud-token' })
    assert.equal(viaCaseCreate.ok, true)
    assert.equal(viaCaseCreate.data.deduped, true)
    const badCase = await call('case_create', { title: 'x', alert_ids: ['alert-nope'] }, { Authorization: 'Bearer crud-token' })
    assert.equal(badCase.ok, false)
    assert.match(badCase.error.message, /告警不存在/)
    const noAuthCase = await call('case_create', { title: 'x' })
    assert.equal(noAuthCase.error.code, 'AISOC_AUTH_FAILED')
  } finally {
    rmSafe(dir)
  }
})
