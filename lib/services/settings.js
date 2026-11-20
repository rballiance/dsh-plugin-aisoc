/**
 * 设置面板服务端（FEAT-023 — 运行时配置覆盖层）
 *
 * 定位：宿主 config（patch.yml/Schemastery）仍是配置的唯一真源；本层在其上提供
 * 「面板运行时覆盖」——存 meta 表，重启持久，装配期 merge，页面写时热生效。
 * 与宿主 config 的整体替换语义（release.md §5）互补：宿主管理员管结构，操作员管运行参数。
 *
 * 安全语义：
 * - 可编辑字段白名单从 configSchema 单点派生（无 schema 条目 = 不可改）
 * - 锁定域（storage/console/infra/结构数组）只展示不可写——装配期语义，改了也不生效
 * - secret 字段可写不回显（读侧掩码 '***'；写入立即生效但响应不含明文）
 * - 全部变更进审计哈希链（config.update / config.reset）
 */

import { configSchema } from '../schema.js'
import { AUDIT } from '../audit-actions.js'

const OVERRIDES_KEY = 'config_overrides'

/** 装配期/进程级语义：面板只展示，不可编辑 */
const LOCKED_PREFIXES = ['storage', 'console', 'infra']
/** 复杂结构数组（对象数组）编辑成本高，v1 仅展示 */
const DISPLAY_ONLY = ['ingest.connectors', 'intel.feeds', 'hunt.schedules', 'retention.legal_holds']
/** 装配期快照字段：写入已持久化，但需重启 dsh 才被 scheduler/闭包读走（诚实标注） */
const RESTART_HINTS = [
  'escalate.ack_timeout_ms', 'escalate.ladder_ms', 'intel.kev.interval_ms',
  'notifier.kind', 'notifier.url', 'reports.digest_interval_ms',
  'triage.fallback_endpoint', 'triage.fallback_api_key', 'ingest.enabled', 'ingest.ingest_token',
]

/** 从 configSchema 派生可编辑字段清单（单点真源，schema 改动自动跟上） */
export function deriveFields() {
  const out = []
  const walk = (fields, prefix) => {
    for (const [key, def] of Object.entries(fields)) {
      const path = prefix ? `${prefix}.${key}` : key
      if (def.type === 'object' && def.fields) {
        walk(def.fields, path)
        continue
      }
      const locked =
        LOCKED_PREFIXES.some((p) => path === p || path.startsWith(p + '.')) ||
        DISPLAY_ONLY.includes(path)
      out.push({
        path,
        type: def.type ?? 'string',
        default: def.default !== undefined ? structuredClone(def.default) : null,
        enum: def.enum ?? null,
        min: def.min ?? def.item?.min ?? null,
        max: def.max ?? def.item?.max ?? null,
        secret: def.role === 'secret',
        item_type: def.item?.type ?? null,
        locked,
        restart_hint: RESTART_HINTS.includes(path),
      })
    }
  }
  walk(configSchema.fields, '')
  return out
}

function getDeep(obj, path) {
  let cur = obj
  for (const k of path.split('.')) {
    if (cur === null || cur === undefined) return undefined
    cur = cur[k]
  }
  return cur
}

function setDeep(obj, path, value) {
  const keys = path.split('.')
  let cur = obj
  for (let i = 0; i < keys.length - 1; i++) {
    if (cur[keys[i]] === null || typeof cur[keys[i]] !== 'object') cur[keys[i]] = {}
    cur = cur[keys[i]]
  }
  cur[keys[keys.length - 1]] = value
}

function delDeep(obj, path) {
  const keys = path.split('.')
  let cur = obj
  for (let i = 0; i < keys.length - 1; i++) {
    cur = cur?.[keys[i]]
    if (cur === null || typeof cur !== 'object') return
  }
  delete cur[keys[keys.length - 1]]
}

/** 校验 patch：白名单/类型/枚举/范围；返回 {clean, rejected} */
export function validatePatch(fields, patch) {
  const byPath = new Map(fields.map((f) => [f.path, f]))
  const clean = {}
  const rejected = []
  for (const [path, value] of Object.entries(patch ?? {})) {
    const f = byPath.get(path)
    if (!f) { rejected.push({ path, reason: '未知配置项（不在 schema 白名单）' }); continue }
    if (f.locked) { rejected.push({ path, reason: '锁定字段（装配期语义，仅展示）' }); continue }
    if (f.type === 'boolean') {
      if (typeof value !== 'boolean') { rejected.push({ path, reason: '期望 boolean' }); continue }
    } else if (f.type === 'number') {
      const n = Number(value)
      if (!Number.isFinite(n) || typeof value === 'boolean') { rejected.push({ path, reason: '期望 number' }); continue }
      if ((f.min !== null && n < f.min) || (f.max !== null && n > f.max)) {
        rejected.push({ path, reason: `超出范围 [${f.min ?? '-∞'}, ${f.max ?? '+∞'}]` }); continue
      }
    } else if (f.type === 'array') {
      if (!Array.isArray(value)) { rejected.push({ path, reason: '期望数组' }); continue }
      if (f.item_type === 'number') {
        const bad = value.some((v) => !Number.isFinite(Number(v)) || typeof v === 'boolean')
        if (bad) { rejected.push({ path, reason: '数组项期望 number' }); continue }
        if ((f.min !== null && value.some((v) => Number(v) < f.min)) || (f.max !== null && value.some((v) => Number(v) > f.max))) {
          rejected.push({ path, reason: `数组项超出范围 [${f.min ?? '-∞'}, ${f.max ?? '+∞'}]` }); continue
        }
      }
    } else {
      if (typeof value !== 'string') { rejected.push({ path, reason: '期望 string' }); continue }
      if (f.enum && !f.enum.includes(value)) { rejected.push({ path, reason: `枚举外值（允许: ${f.enum.join('/')}）` }); continue }
    }
    clean[path] = f.type === 'number' ? Number(value) : value
  }
  return { clean, rejected }
}

export function createSettings(ctx, config, aisoc) {
  const db = aisoc.db
  const fields = deriveFields()
  const byPath = new Map(fields.map((f) => [f.path, f]))

  const loadOverrides = () => db.get('meta', OVERRIDES_KEY)?.value ?? {}
  const saveOverrides = (overrides) => {
    const row = db.get('meta', OVERRIDES_KEY)
    if (row) db.update('meta', OVERRIDES_KEY, { value: overrides })
    else db.insert('meta', { key: OVERRIDES_KEY, value: overrides })
  }

  /** 装配期调用：把持久化覆盖 merge 进 config（validateConfig 之后、service 装配之前） */
  const applyAtBoot = () => {
    const overrides = loadOverrides()
    for (const [path, value] of Object.entries(overrides)) {
      if (byPath.get(path)?.locked) continue // 防御：锁定项即使残留也不应用
      setDeep(config, path, value)
    }
    return Object.keys(overrides).length
  }

  /** 读侧快照：字段清单 + 当前生效值（secret 掩码）+ 覆盖标记 */
  const snapshot = () => {
    const overrides = loadOverrides()
    return {
      fields: fields.map((f) => {
        const raw = getDeep(config, f.path)
        return {
          ...f,
          current: f.secret ? (raw ? '***' : '') : raw,
          overridden: Object.prototype.hasOwnProperty.call(overrides, f.path),
        }
      }),
      overridden_paths: Object.keys(overrides),
      restart_hints: RESTART_HINTS,
    }
  }

  /** 页面写路径：校验 → 持久化 → 热生效 → 审计。payload = { changes?: {path: value}, reset?: [path] } */
  const update = ({ changes, reset } = {}) => {
    const overrides = loadOverrides()
    const { clean, rejected } = validatePatch(fields, changes)
    const applied = []
    const restart_required = []
    for (const [path, value] of Object.entries(clean)) {
      overrides[path] = value
      setDeep(config, path, value) // 热生效（读 config 的路径立即见效；装配期快照字段标 restart）
      if (RESTART_HINTS.includes(path)) restart_required.push(path)
      applied.push(path)
    }
    const resetDone = []
    for (const path of reset ?? []) {
      if (!byPath.has(path) || byPath.get(path).locked) { rejected.push({ path, reason: '不可重置（未知/锁定）' }); continue }
      delete overrides[path]
      setDeep(config, path, byPath.get(path).default) // 恢复 schema 默认（宿主 patch 值重启后由宿主 merge，此处保守回落默认）
      applied.push(path)
      resetDone.push(path)
    }
    saveOverrides(overrides)
    if (applied.length > 0) {
      db.appendAudit({
        action: AUDIT.CONFIG_UPDATE,
        resource: 'settings',
        resource_id: applied.join(','),
        changes: { applied, reset: resetDone, restart_required },
      })
    }
    return { ok: true, data: { applied, reset: resetDone, restart_required, rejected } }
  }

  return { snapshot, update, applyAtBoot, fields }
}
