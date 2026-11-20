/**
 * aisoc.db — 存储与迁移 Service（FEAT-101）
 * 复刻自：AiSOC services/api/migrations 的表语义 + 043 审计哈希链 + 008 台账只追加。
 * RLS 语义在单租户插件中退化为统一 tenant_id 字段（架构文档 §0.1）。
 */

import { createHash, randomBytes } from 'node:crypto'
import { AUDIT } from '../audit-actions.js'
import { openDriver } from '../storage/driver.js'
import { APPEND_ONLY, SCHEMA_VERSION, TABLES } from '../storage/schema.js'

let seq = 0
export function newId(prefix) {
  seq = (seq + 1) % 0xffff
  return `${prefix}_${Date.now().toString(36)}_${seq.toString(36)}_${randomBytes(4).toString('hex')}`
}

/** 审计链排序：seq 单调优先（写入顺序），created_at/id 仅兜底历史行。
 *  created_at 只有毫秒精度——同毫秒多条时按 id（含随机字节）排序会与写入时的串链顺序不一致，
 *  导致 verify 误报"prev_hash 不连续"。seq 是根因修复。 */
function auditOrder(rows) {
  return rows.sort((a, b) => (a.seq ?? 0) - (b.seq ?? 0) || (a.created_at ?? '').localeCompare(b.created_at ?? '') || (a.id ?? '').localeCompare(b.id ?? ''))
}

/** 确定性 JSON 序列化（键排序）——哈希与证据包共用 */
export function stableStringify(value) {
  if (value === null || typeof value !== 'object') return JSON.stringify(value)
  if (Array.isArray(value)) return `[${value.map(stableStringify).join(',')}]`
  const keys = Object.keys(value).sort()
  return `{${keys.map((k) => `${JSON.stringify(k)}:${stableStringify(value[k])}`).join(',')}}`
}

function hashOf(obj) {
  return createHash('sha256').update(stableStringify(obj)).digest('hex')
}

export const inject = ['logger']

/**
 * @param {object} ctx 宿主上下文（经 adapter 注入 aisoc 命名空间与配置）
 * @param {{storage: {driver: string, path: string}}} config
 */
export async function createService(ctx, config) {
  const driver = await openDriver(config.storage)
  // 自有 logger：不碰 ctx.logger（dsh web 未提供该 service，访问会让插件挂起等待）
  const logger = console

  // 迁移：meta.schema_version——低版本自动轻迁移（driver.open 已幂等补列），高版本拒绝降级打开
  const current = driver.get('meta', 'schema_version')
  if (!current) {
    driver.insert('meta', { key: 'schema_version', value: SCHEMA_VERSION })
    logger.info?.('[aisoc.db] schema initialized', { version: SCHEMA_VERSION })
  } else if (Number(current.value) < SCHEMA_VERSION) {
    driver.update('meta', 'schema_version', { value: SCHEMA_VERSION })
    logger.info?.('[aisoc.db] schema migrated', { from: current.value, to: SCHEMA_VERSION })
  } else if (Number(current.value) > SCHEMA_VERSION) {
    throw new Error(
      `[aisoc.db] 存储版本高于代码：库=${current.value} 代码=${SCHEMA_VERSION}；` +
        '请先备份 data 目录并查看 docs/architecture.md §4 迁移说明',
    )
  }

  const assertTable = (table) => {
    if (!TABLES[table]) throw new Error(`unknown table: ${table}`)
  }

  // —— 审计链运行时状态：启动恢复一次，append O(1) ——
  // 历史行 seq 空 → 排序兜底 0；链头哈希随 append 内存推进，不再每次全量拉取+排序取链尾。
  // 注意：verifyAuditChain 不做结果缓存——审计语义宁可慢不可错（绕过 API 的篡改必须每次重放可见）；
  // 页面轮询的 O(n) 由消费层（console.buildAudit / healthSnapshot）按 count 门控缓存。
  const _tail = auditOrder(driver.all('audit_log'))[driver.count('audit_log') - 1]
  let auditSeq = Number(_tail?.seq ?? 0)
  let chainHead = _tail?.entry_hash ?? ''

  /** 审计哈希链追加（复刻 043/074：prev_hash 串链，追加-only）。O(1)：链尾状态内存维护 */
  function appendAudit(entry) {
    const row = {
      id: newId('aud'),
      seq: ++auditSeq,
      action: entry.action,
      resource: entry.resource ?? '',
      resource_id: entry.resource_id ?? '',
      changes: entry.changes ?? {},
      prev_hash: chainHead,
      created_at: new Date().toISOString(),
    }
    row.entry_hash = hashOf({ ...row, prev_hash: chainHead })
    driver.insert('audit_log', row)
    chainHead = row.entry_hash
    return row
  }

  /** 重放哈希链：任一行被篡改或链接断裂即失败。全量重放——显式验证请求付全价，语义诚实 */
  function verifyAuditChain() {
    const rows = auditOrder(driver.all('audit_log'))
    let prevHash = ''
    for (const row of rows) {
      if ((row.prev_hash ?? '') !== prevHash) {
        return { ok: false, brokenAt: row.id, reason: 'prev_hash 不连续', seq_misorder: !(row.seq > 0) }
      }
      const expect = hashOf({
        id: row.id, seq: row.seq, action: row.action, resource: row.resource, resource_id: row.resource_id,
        changes: row.changes, prev_hash: row.prev_hash, created_at: row.created_at,
      })
      if (expect !== row.entry_hash) {
        return { ok: false, brokenAt: row.id, reason: 'entry_hash 校验失败（内容被篡改）' }
      }
      prevHash = row.entry_hash
    }
    return { ok: true, entries: rows.length, head: prevHash }
  }

  /**
   * 重密封（reseal）：按当前确定性排序重算全链 prev_hash/entry_hash——内容不动，只修链接。
   * 用途：历史行由毫秒碰撞排序缺陷造成的断链修复（哈希输入含 seq 变更 / 旧行哈希口径变更）。
   * 这是显式授权的修复操作，不是常规路径；操作本身进新链留痕。
   */
  function resealAuditChain() {
    const rows = auditOrder(driver.all('audit_log'))
    let prevHash = ''
    for (const row of rows) {
      if (row.seq === undefined) row.seq = ++auditSeq
      row.prev_hash = prevHash
      row.entry_hash = hashOf({
        id: row.id, seq: row.seq, action: row.action, resource: row.resource, resource_id: row.resource_id,
        changes: row.changes, prev_hash: row.prev_hash, created_at: row.created_at,
      })
      driver.adminUpdate('audit_log', row.id, { seq: row.seq, prev_hash: row.prev_hash, entry_hash: row.entry_hash })
      prevHash = row.entry_hash
    }
    const audit = appendAudit({ action: AUDIT.AUDIT_RESEAL, resource: 'audit_log', resource_id: 'chain', changes: { resealed: rows.length, reason: '毫秒碰撞排序缺陷修复（显式授权）' } })
    return { resealed: rows.length, audit_id: audit.id, head: audit.entry_hash }
  }

  function appendInvestigationEvent(row) {
    return driver.insert('investigation_events', {
      id: newId('iev'),
      run_id: row.run_id,
      seq: row.seq ?? 0,
      kind: row.kind,
      input_hash: row.input_hash ?? '',
      output_hash: row.output_hash ?? '',
      payload: row.payload ?? {},
      created_at: new Date().toISOString(),
    })
  }

  function close() {
    driver.close()
  }

  const api = {
    /** @private 暴露给测试与上层 Service */
    driver,
    appendOnly: [...APPEND_ONLY],
    insert: (table, row) => {
      assertTable(table)
      return driver.insert(table, { id: row.id ?? newId(table.slice(0, 3)), ...row })
    },
    get: (table, id) => driver.get(table, id),
    update: (table, id, patch) => driver.update(table, id, patch),
    remove: (table, id) => driver.remove(table, id),
    all: (table) => driver.all(table),
    where: (table, pred) => driver.all(table).filter(pred),
    count: (table) => driver.count(table),
    appendAudit,
    verifyAuditChain,
    resealAuditChain,
    appendInvestigationEvent,
    close,
  }
  return api
}
