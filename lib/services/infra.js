/**
 * aisoc.infra — 外部基础设施编排（FEAT-120）
 * 参考原版 aisoc-23.4.0 的 docker-compose 初始化（ClickHouse 23.8 / Neo4j 5 / OpenSearch 2.13），
 * 但为插件形态做了三个改造：
 * 1. 默认关闭（config.infra.enabled=false）——拉镜像/起容器是重操作，必须显式 opt-in；
 *    开启后 bootstrap 后台自动 up（compose 生成 → 拉镜像 → 启动 → 健康等待 → 建库表）。
 * 2. 端口默认偏移（18123/17474/19200 + 内部 19000/17687），避免与原版 aisoc 实例冲突；
 *    全部绑定 127.0.0.1，不对外暴露。
 * 3. 事件湖只读门：lakeQuery 仅允许 SELECT/SHOW/DESCRIBE/EXISTS/WITH，拒绝写与多语句——
 *    与原版 /lake/sql 的"分析只读"语义一致。
 */

import { execFile } from 'node:child_process'
import { mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { AisocError } from '../errors.js'
import { allow as cbAllow, record as cbRecord, viaBreaker } from '../circuit.js'

const DOCKER_TIMEOUT = 15000
const COMPOSE_PULL_TIMEOUT = 1800000 // 首次拉镜像数 GB（层缓存断点续拉，重试只补缺）
const COMPOSE_UP_TIMEOUT = 120000 // pull 成功后 up 是本地操作，2 分钟足够
const HEALTH_BUDGET_MS = 120000

/** 默认数据目录：插件包自身 data/ 下（不落宿主进程 cwd——那是多插件共享目录，产物应归插件自己） */
const PLUGIN_DATA_DIR = fileURLToPath(new URL('../../data/aisoc-infra/', import.meta.url))

/** docker 输出净化：拉镜像进度行是无信息噪音（几百行），只保留实质错误尾部 */
function summarize(msg) {
  const lines = String(msg).split(/\r?\n/).filter((l) => l.trim() && !/\b(Pulling|Downloading|Extracting|Verifying|Waiting|Pull complete|Download complete|Already exists|fs layer)\b/.test(l))
  return lines.slice(-3).join(' | ').trim().slice(0, 300) || '(无实质错误输出——多为拉取被超时中断，重试续传)'
}

// 防御性默认端口（校验器未注入时兜底；与 schema.js 默认一致，偏移避免与原版 aisoc 冲突）
const DEF_PORTS = { clickhouse_http_port: 18123, neo4j_http_port: 17474, opensearch_port: 19200 }
const portOf = (cfg, key) => Number(cfg?.[key]) || DEF_PORTS[key]

const exec = (cmd, args, timeoutMs) =>
  new Promise((resolve, reject) => {
    execFile(cmd, args, { timeout: timeoutMs ?? 30000, windowsHide: true, maxBuffer: 16 * 1024 * 1024 }, (err, stdout, stderr) => {
      if (err) {
        err.message = `${err.message}${stderr ? ` · ${String(stderr).trim().slice(0, 300)}` : ''}`
        reject(err)
      } else resolve(stdout)
    })
  })

async function fetchOk(url, expect) {
  const res = await fetch(url, { signal: AbortSignal.timeout(2500) })
  const body = await res.text()
  if (!res.ok || (expect && !body.includes(expect))) throw new Error(`probe failed: ${res.status}`)
  return body
}

/** 服务清单（compose 生成 / 状态探测 / 端口元数据单点维护）
 *  镜像版本与原版 aisoc-23.4.0 完全对齐（clickhouse:23.8 / neo4j:5.15-community / opensearch:2.11.0）：
 *  版本可复现（锁定小版本，两次 pull 同一镜像）、与原版部署经验互通；跨大版本升级会破坏 bind mount 数据格式，升级前需清卷 */
const SERVICES = [
  { key: 'clickhouse', image: 'clickhouse/clickhouse-server:23.8', container: 'aisoc-plugin-clickhouse', portKey: 'clickhouse_http_port', extraPort: 19000, internalPort: 8123, probe: (port) => fetchOk(`http://127.0.0.1:${port}/ping`, 'Ok.') },
  { key: 'neo4j', image: 'neo4j:5.15-community', container: 'aisoc-plugin-neo4j', portKey: 'neo4j_http_port', internalPort: 7474, probe: (port) => fetchOk(`http://127.0.0.1:${port}/`) },
  { key: 'opensearch', image: 'opensearchproject/opensearch:2.11.0', container: 'aisoc-plugin-opensearch', portKey: 'opensearch_port', internalPort: 9200, probe: (port) => fetchOk(`http://127.0.0.1:${port}/`) },
]

/** compose 文件生成（纯函数，可测）；卷挂 data_dir 下的子目录（bind mount） */
export function composeYaml(cfg, dataDir) {
  const vol = (sub) => `${dataDir.replace(/\\/g, '/')}/${sub}`
  const line = (s) => SERVICES.find((x) => x.key === s)
  const port = (s) => portOf(cfg, line(s).portKey)
  return [
    'name: aisoc-plugin-infra',
    'services:',
    '  clickhouse:',
    `    image: ${line('clickhouse').image}`,
    `    container_name: ${line('clickhouse').container}`,
    `    ports: ["127.0.0.1:${port('clickhouse')}:8123", "127.0.0.1:19000:9000"]`,
    `    volumes: ["${vol('clickhouse')}:/var/lib/clickhouse"]`,
    '    healthcheck: { test: ["CMD", "wget", "-qO-", "http://localhost:8123/ping"], interval: 10s, timeout: 5s, retries: 12 }',
    '  neo4j:',
    `    image: ${line('neo4j').image}`,
    `    container_name: ${line('neo4j').container}`,
    '    environment: { NEO4J_AUTH: none }',
    `    ports: ["127.0.0.1:${port('neo4j')}:7474", "127.0.0.1:17687:7687"]`,
    `    volumes: ["${vol('neo4j')}:/data"]`,
    '  opensearch:',
    `    image: ${line('opensearch').image}`,
    `    container_name: ${line('opensearch').container}`,
    '    environment: { discovery.type: single-node, DISABLE_SECURITY_PLUGIN: "true", OPENSEARCH_JAVA_OPTS: "-Xms512m -Xmx512m" }',
    `    ports: ["127.0.0.1:${port('opensearch')}:9200"]`,
    `    volumes: ["${vol('opensearch')}:/usr/share/opensearch/data"]`,
  ].join('\n')
}

const RAW_EVENTS_DDL = `CREATE TABLE IF NOT EXISTS aisoc.raw_events (
  id String, tenant_id String, connector_type String, source_format String,
  severity LowCardinality(String), title String, occurred_at String,
  ocsf_class String, actor_kind String, action String, resource String,
  location String, outcome String, is_synthetic UInt8, raw String
) ENGINE = MergeTree ORDER BY (occurred_at, id)`

/**
 * @param {object} ctx 宿主上下文
 * @param {{infra: {enabled: boolean, data_dir: string, clickhouse_http_port: number, neo4j_http_port: number, opensearch_port: number}}} config
 */
export function createService(ctx, config, aisoc) {
  const cfg = config.infra ?? {}
  const dir = cfg.data_dir || PLUGIN_DATA_DIR
  const composePath = join(dir, 'docker-compose.yml')
  let lakeUp = false // 探测缓存：写失败即置 false，下次批量重试

  const dockerVersion = async () => {
    try {
      return (await exec('docker', ['--version'], DOCKER_TIMEOUT)).trim()
    } catch {
      return null
    }
  }

  /** 容器状态（docker ps 精确名过滤，不依赖 docker sdk） */
  async function status() {
    const version = await dockerVersion()
    const containers = {}
    if (version) {
      try {
        const out = await exec('docker', ['ps', '-a', '--format', '{{.Names}}\t{{.State}}\t{{.Status}}'], 20000)
        for (const row of out.split(/\r?\n/)) {
          const [name, state, human] = row.split('\t')
          if (name) containers[name] = { state: state ?? '', status: human ?? '' }
        }
      } catch { /* docker 拒绝访问等：按空处理 */ }
    }
    const services = []
    for (const s of SERVICES) {
      const port = portOf(cfg, s.portKey)
      const c = containers[s.container] ?? null
      let reachable = false
      if (c && c.state === 'running') {
        try {
          await s.probe(port)
          reachable = true
          if (s.key === 'clickhouse') lakeUp = true
        } catch { reachable = false }
      }
      services.push({
        key: s.key, image: s.image, container: s.container, port,
        state: c?.state ?? 'absent', status: c?.status ?? '', reachable,
      })
    }
    return {
      enabled: cfg.enabled,
      docker_available: !!version,
      docker_version: version,
      project_dir: dir,
      services,
      lake_up: services.find((s) => s.key === 'clickhouse')?.reachable ?? false,
    }
  }

  /** 初始化/启动：compose 生成 → up -d（自动拉镜像）→ 健康等待 → ClickHouse 建库表（幂等） */
  async function up() {
    if (!cfg.enabled) {
      throw new AisocError('AISOC_INFRA_DISABLED', '外部基础设施未启用（默认关闭）', 'cordis.patch.yml 配置 aisoc.infra.enabled=true 后重启，或接受镜像拉取与容器运行的开销')
    }
    if (!(await dockerVersion())) {
      throw new AisocError('AISOC_INFRA_NO_DOCKER', 'docker 不可用（未安装或 daemon 未启动）', '安装 Docker Desktop 后重试')
    }
    mkdirSync(dir, { recursive: true })
    for (const s of SERVICES) mkdirSync(join(dir, s.key), { recursive: true })
    writeFileSync(composePath, composeYaml(cfg, dir), 'utf8')
    // 拉镜像与启动分离：pull 失败可重试续传（层缓存），up 只做本地容器创建
    try {
      await exec('docker', ['compose', '-f', composePath, 'pull', '--ignore-pull-failures'], COMPOSE_PULL_TIMEOUT)
    } catch (err) {
      throw new AisocError('AISOC_INFRA_PULL_FAILED', `镜像拉取失败（网络中断/磁盘空间）：${summarize(err.message)}`, '重试 aisoc_infra_up 即续传已拉取的层；网络差可先 docker pull 单个镜像排查')
    }
    try {
      await exec('docker', ['compose', '-f', composePath, 'up', '-d'], COMPOSE_UP_TIMEOUT)
    } catch (err) {
      throw new AisocError('AISOC_INFRA_UP_FAILED', `容器启动失败: ${summarize(err.message)}`)
    }
    // 健康等待：并行探测，单服务预算 HEALTH_BUDGET_MS
    await Promise.all(SERVICES.map(async (s) => {
      const deadline = Date.now() + HEALTH_BUDGET_MS
      while (Date.now() < deadline) {
        try {
          await s.probe(portOf(cfg, s.portKey))
          return
        } catch { await new Promise((r) => setTimeout(r, 3000)) }
      }
      throw new AisocError('AISOC_INFRA_UNHEALTHY', `${s.key} 在 ${HEALTH_BUDGET_MS / 1000}s 内未通过健康探测`, `docker logs ${s.container} 查看启动日志`)
    }))
    await lakeExec('CREATE DATABASE IF NOT EXISTS aisoc')
    await lakeExec(RAW_EVENTS_DDL)
    return status()
  }

  /** 停止并移除容器（bind mount 数据保留在 data_dir） */
  async function down() {
    if (!(await dockerVersion())) {
      throw new AisocError('AISOC_INFRA_NO_DOCKER', 'docker 不可用')
    }
    try {
      await exec('docker', ['compose', '-f', composePath, 'down', '--remove-orphans'], 120000)
    } catch (err) {
      throw new AisocError('AISOC_INFRA_DOWN_FAILED', `compose down 失败: ${err.message}`)
    }
    lakeUp = false
    return status()
  }

  // —— 事件湖（ClickHouse HTTP 接口，只读分析 + 写入镜像） ——

  /** 只读门：单条语句 + 白名单首词 */
  function assertReadOnly(sql) {
    const body = String(sql ?? '').replace(/--[^\n]*/g, '').replace(/\/\*[\s\S]*?\*\//g, '').trim().replace(/;+\s*$/, '')
    if (!body || body.includes(';')) throw new AisocError('AISOC_LAKE_BAD_SQL', '仅允许单条语句（去掉多余分号）')
    if (!/^(select|show|describe|desc|exists|with)\b/i.test(body)) {
      throw new AisocError('AISOC_LAKE_BAD_SQL', '事件湖只读：仅允许 SELECT/SHOW/DESCRIBE/EXISTS/WITH')
    }
    return body
  }

  async function lakeExec(sql) {
    const port = portOf(cfg, 'clickhouse_http_port')
    try {
      const res = await fetch(`http://127.0.0.1:${port}/`, {
        method: 'POST',
        body: sql,
        signal: AbortSignal.timeout(30000),
      })
      const text = await res.text()
      if (!res.ok) throw new AisocError('AISOC_LAKE_QUERY_FAILED', `ClickHouse ${res.status}: ${text.trim().slice(0, 300)}`)
      cbRecord('clickhouse', true)
      return text
    } catch (err) {
      // 非 AisocError（网络/超时）才是依赖故障——业务错误（SQL 语法）不进熔断计数
      if (!(err instanceof AisocError)) cbRecord('clickhouse', false)
      throw err
    }
  }

  /** 只读查询（JSON 输出：meta 列描述 + data 行数组） */
  async function lakeQuery(sql) {
    const body = assertReadOnly(sql)
    // 熔断（FEAT-016）：OPEN 期快速失败——分析查询不再白等连接超时；冷却后半开自动探测恢复
    if (!cbAllow('clickhouse')) {
      throw new AisocError('AISOC_LAKE_UNAVAILABLE', '事件湖熔断中（连续失败，30s 后自动半开探测；期间用进程内查询面）')
    }
    try {
      const text = await lakeExec(`${body} FORMAT JSON`)
      lakeUp = true
      const parsed = JSON.parse(text)
      return { columns: parsed.meta ?? [], rows: parsed.data ?? [], rows_read: parsed.rows ?? 0, elapsed_ms: Math.round((parsed.statistics?.elapsed ?? 0) * 1000) }
    } catch (err) {
      if (err instanceof AisocError) throw err
      lakeUp = false
      throw new AisocError('AISOC_LAKE_UNAVAILABLE', `事件湖不可达（aisoc_infra_up 初始化后再试）: ${err.message}`)
    }
  }

  /** 库 schema：表清单 + raw_events 列（explore 页左侧目录） */
  async function lakeSchema() {
    const tables = (await lakeQuery('SHOW TABLES FROM aisoc')).rows.map((r) => Object.values(r)[0])
    const columns = tables.includes('raw_events') ? (await lakeQuery('DESCRIBE TABLE aisoc.raw_events')).rows : []
    return { tables, columns }
  }

  /**
   * 湖写入镜像（ingest 落库后调用；fire-and-forget，失败静默——主链路不依赖湖）。
   * @param {object[]} rows 归一化事件（events 表同形）
   */
  function writeEvents(rows) {
    if (!Array.isArray(rows) || rows.length === 0) return
    const body = rows.map((e) => JSON.stringify({
      id: e.id, tenant_id: e.tenant_id, connector_type: e.connector_type, source_format: e.source_format,
      severity: e.severity, title: e.title, occurred_at: e.occurred_at, ocsf_class: e.ocsf_class,
      actor_kind: e.actor_kind, action: e.action, resource: e.resource, location: e.location,
      outcome: e.outcome, is_synthetic: e.is_synthetic ?? 0, raw: JSON.stringify(e.raw ?? {}),
    })).join('\n')
    void (async () => {
      if (!lakeUp) return
      try {
        const port = portOf(cfg, 'clickhouse_http_port')
        const res = await fetch(`http://127.0.0.1:${port}/?query=${encodeURIComponent('INSERT INTO aisoc.raw_events FORMAT JSONEachRow')}`, {
          method: 'POST', body, signal: AbortSignal.timeout(10000),
        })
        if (!res.ok) lakeUp = false
      } catch { lakeUp = false }
    })()
  }

  // —— Neo4j 消费面（实体图）：reachable 时 graphSync 双写 + Cypher 查询替代进程内 ——

  let neo4jOk = false

  async function neo4jCypher(statements) {
    const port = portOf(cfg, 'neo4j_http_port')
    const res = await fetch(`http://127.0.0.1:${port}/db/neo4j/tx/commit`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        statements: statements.map((s) => ({ statement: s.statement, parameters: s.parameters ?? {} })),
      }),
      signal: AbortSignal.timeout(15000),
    })
    const body = await res.json().catch(() => ({}))
    if (!res.ok || body.errors?.length) {
      throw new AisocError('AISOC_NEO4J_QUERY_FAILED', `Neo4j ${res.status}: ${JSON.stringify(body.errors ?? '').slice(0, 200)}`)
    }
    return body.results ?? []
  }

  /** 实体图同步（幂等 MERGE；进程内 entity_* 是源，Neo4j 是查询加速层）。批量 ≤500/批。 */
  async function graphSync(aisoc) {
    if (!aisoc?.db) return { synced: false, reason: 'db 未装配' }
    if (!cbAllow('neo4j')) return { synced: false, reason: 'circuit-open' } // 定时双写：OPEN 期零空跑
    const nodes = aisoc.db.all('entity_nodes')
    const edges = aisoc.db.all('entity_edges')
    const riskByKey = new Map(aisoc.db.all('entity_risk').map((r) => [r.entity_key, r.risk_score]))
    if (nodes.length === 0) return { synced: false, reason: '无实体图数据' }
    try {
      const batch = (arr, size) => {
        const out = []
        for (let i = 0; i < arr.length; i += size) out.push(arr.slice(i, i + size))
        return out
      }
      for (const chunk of batch(nodes, 500)) {
        await neo4jCypher([{
          statement: 'UNWIND $rows AS row MERGE (n:Entity {id: row.id}) SET n.kind = row.kind, n.risk = row.risk',
          parameters: { rows: chunk.map((n) => ({ id: n.id, kind: n.kind ?? 'unknown', risk: riskByKey.get(n.id) ?? null })) },
        }])
      }
      for (const chunk of batch(edges, 500)) {
        await neo4jCypher([{
          statement: 'UNWIND $rows AS row MATCH (a:Entity {id: row.src}), (b:Entity {id: row.dst}) MERGE (a)-[r:RELATES {relation: row.relation}]->(b)',
          parameters: { rows: chunk.map((e) => ({ src: e.src, dst: e.dst, relation: e.relation ?? 'related' })) },
        }])
      }
      neo4jOk = true
      cbRecord('neo4j', true)
      return { synced: true, nodes: nodes.length, edges: edges.length }
    } catch (err) {
      neo4jOk = false // 回退进程内查询
      cbRecord('neo4j', false)
      return { synced: false, reason: err.message }
    }
  }

  /** 实体图查询：Neo4j reachable 用 Cypher（同数据语义），否则进程内。返回 source 标注。
   *  熔断（FEAT-016）：连续失败 OPEN 后零探测直接回退进程内——不可达时不再每次付连接超时代价。 */
  async function neo4jGraph(aisoc) {
    return viaBreaker('neo4j', async () => {
      const [nodesRes, edgesRes] = await neo4jCypher([
        { statement: 'MATCH (n:Entity) RETURN n.id AS id, n.kind AS kind, n.risk AS risk ORDER BY coalesce(n.risk, 0) DESC LIMIT 40' },
        { statement: 'MATCH (a:Entity)-[r:RELATES]->(b:Entity) RETURN a.id AS src, r.relation AS relation, b.id AS dst LIMIT 120' },
      ])
      const rowsOf = (r) => r?.data?.values?.map((v) => v[0]) ?? []
      const nodes = rowsOf(nodesRes).map((n) => ({ id: n.id, kind: n.kind, props: {}, risk: n.risk }))
      const edges = rowsOf(edgesRes).map((e) => ({ src: e.src, relation: e.relation, dst: e.dst }))
      if (nodes.length === 0) throw new Error('neo4j 空图')
      neo4jOk = true
      return { source: 'neo4j', nodes, edges }
    }, () => {
      neo4jOk = false
      return null // 调用方回退进程内 buildGraph
    })
  }

  // —— OpenSearch 消费面（情报全文检索加速）：IOC 批量索引 + query_string 检索 ——

  async function searchIocs(iocs, query, limit = 50) {
    const port = portOf(cfg, 'opensearch_port')
    const base = `http://127.0.0.1:${port}`
    // 幂等全量索引（万级 IOC 以内一次 bulk；每次检索前对账数量，不一致才重索引）
    const countRes = await fetch(`${base}/iocs/_count`, { signal: AbortSignal.timeout(5000) })
    const countBody = await countRes.json().catch(() => ({}))
    if (!countRes.ok || countBody.count !== iocs.length) {
      await fetch(`${base}/iocs`, { method: 'PUT', signal: AbortSignal.timeout(10000) }).catch(() => {})
      const bulk = iocs.map((ioc, i) => `${JSON.stringify({ index: { _index: 'iocs', _id: ioc.id ?? i } })}\n${JSON.stringify({ ioc_type: ioc.ioc_type, ioc_value: ioc.ioc_value, threat_actor: ioc.threat_actor ?? '', campaign: ioc.campaign ?? '', source: ioc.source ?? '', confidence: ioc.confidence ?? 0 })}`).join('\n')
      const put = await fetch(`${base}/_bulk`, {
        method: 'POST',
        headers: { 'content-type': 'application/x-ndjson' },
        body: `${bulk}\n`,
        signal: AbortSignal.timeout(30000),
      })
      if (!put.ok) throw new Error(`bulk index ${put.status}`)
    }
    const search = await fetch(`${base}/iocs/_search`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        size: limit,
        query: {
          query_string: {
            query: `${query}*`,
            fields: ['ioc_value^3', 'ioc_type^2', 'threat_actor', 'campaign', 'source'],
            analyze_wildcard: true,
          },
        },
      }),
      signal: AbortSignal.timeout(10000),
    })
    const body = await search.json().catch(() => ({}))
    if (!search.ok) throw new Error(`search ${search.status}`)
    return (body.hits?.hits ?? []).map((h) => h._source)
  }

  return { status, up, down, lakeQuery, lakeSchema, writeEvents, neo4jCypher, graphSync, neo4jGraph, searchIocs }
}
