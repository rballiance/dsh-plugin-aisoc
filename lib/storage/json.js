/**
 * JSON 存储驱动（零依赖兜底，≤1 万事件规模）
 * 接口与 sqlite.js 完全一致（lib/storage/driver.js）；同步 API，写穿 + 原子落盘。
 */

import { mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { dirname } from 'node:path'
import { APPEND_ONLY, TABLES } from './schema.js'

export class JsonDriver {
  /** @param {string} filePath 存储文件路径 */
  constructor(filePath) {
    this.filePath = filePath
    /** @type {Record<string, Map<string, object>>} */
    this.tables = {}
    this.closed = false
  }

  open() {
    mkdirSync(dirname(this.filePath), { recursive: true })
    this.tables = {}
    try {
      const raw = JSON.parse(readFileSync(this.filePath, 'utf8'))
      for (const [name, rows] of Object.entries(raw.tables ?? {})) {
        this.tables[name] = new Map(Object.entries(rows))
      }
    } catch {
      // 首次打开：空库
    }
    for (const name of Object.keys(TABLES)) {
      if (!this.tables[name]) this.tables[name] = new Map()
    }
    return this
  }

  close() {
    this.flush()
    this.closed = true
  }

  flush() {
    const tables = {}
    for (const [name, map] of Object.entries(this.tables)) {
      tables[name] = Object.fromEntries(map)
    }
    const tmp = `${this.filePath}.tmp`
    writeFileSync(tmp, JSON.stringify({ tables }, null, 0))
    renameSync(tmp, this.filePath)
  }

  #assertMutable(table) {
    if (APPEND_ONLY.includes(table)) {
      throw new Error(`append-only table: ${table} 不允许 update/delete`)
    }
  }

  #assertTable(table) {
    if (!TABLES[table]) throw new Error(`unknown table: ${table}`)
  }

  #keyOf(table, row) {
    const pk = TABLES[table].pk ?? 'id'
    const key = row[pk]
    if (key === undefined || key === null) throw new Error(`missing primary key ${pk} in ${table}`)
    return String(key)
  }

  insert(table, row) {
    this.#assertTable(table)
    const map = this.tables[table]
    const key = this.#keyOf(table, row)
    if (map.has(key)) throw new Error(`duplicate key in ${table}: ${key}`)
    map.set(key, structuredClone(row))
    this.flush()
    return row
  }

  get(table, id) {
    this.#assertTable(table)
    const row = this.tables[table].get(id)
    return row ? structuredClone(row) : undefined
  }

  update(table, id, patch) {
    this.#assertTable(table)
    this.#assertMutable(table)
    const row = this.tables[table].get(id)
    if (!row) return undefined
    const next = structuredClone(row)
    const pk = TABLES[table].pk ?? 'id'
    for (const [k, v] of Object.entries(patch)) {
      if (k === pk) continue
      next[k] = v === undefined ? null : v
    }
    this.tables[table].set(id, next)
    this.flush()
    return structuredClone(next)
  }

  remove(table, id) {
    this.#assertTable(table)
    this.#assertMutable(table)
    const existed = this.tables[table].delete(id)
    this.flush()
    return existed
  }

  all(table) {
    this.#assertTable(table)
    return [...this.tables[table].values()].map((r) => structuredClone(r))
  }

  count(table) {
    this.#assertTable(table)
    return this.tables[table].size
  }

  /** 受限管理通道：与 SqliteDriver.adminUpdate 同语义（仅审计链 reseal 重写链接字段） */
  adminUpdate(table, id, patch) {
    this.#assertTable(table)
    if (table !== 'audit_log') throw new Error('adminUpdate 仅限 audit_log')
    const allowed = new Set(['seq', 'prev_hash', 'entry_hash'])
    for (const k of Object.keys(patch)) {
      if (!allowed.has(k)) throw new Error(`adminUpdate 不允许改 ${k}——审计内容字段不可触碰`)
    }
    const row = this.tables[table].get(id)
    if (!row) return undefined
    const next = structuredClone(row)
    for (const [k, v] of Object.entries(patch)) next[k] = v === undefined ? null : v
    this.tables[table].set(id, next)
    this.flush()
    return structuredClone(next)
  }

  /** 测试专用：模拟落库后篡改（验证哈希链校验能发现） */
  _debugRows(table) {
    return this.tables[table]
  }
}
