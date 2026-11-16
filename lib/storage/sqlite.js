/**
 * SQLite 存储驱动（优先路径；需要 node:sqlite，Node ≥ 22.5）
 * 由 driver.js 动态加载；列 DDL 从 schema.js 单点生成，避免双份迁移漂移。
 */

import { mkdirSync } from 'node:fs'
import { dirname } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { APPEND_ONLY, SCHEMA_VERSION, TABLES } from './schema.js'

function ddlFor(table, def) {
  const cols = Object.entries(def.columns)
    .map(([name, type]) => {
      const sqlType = type === 'JSON' ? 'TEXT' : type
      const pk = def.pk ?? 'id'
      return name === pk ? `${name} ${sqlType} PRIMARY KEY` : `${name} ${sqlType}`
    })
    .join(', ')
  return `CREATE TABLE IF NOT EXISTS ${table} (${cols})`
}

function serialize(def, row) {
  const out = {}
  for (const [name, type] of Object.entries(def.columns)) {
    const v = row[name] ?? null
    out[name] = type === 'JSON' && v !== null ? JSON.stringify(v) : v
  }
  return out
}

function deserialize(def, row) {
  const out = {}
  for (const [name, type] of Object.entries(def.columns)) {
    const v = row[name] ?? null
    out[name] = type === 'JSON' && typeof v === 'string' ? JSON.parse(v) : v
  }
  return out
}

export class SqliteDriver {
  /** @param {string} filePath */
  constructor(filePath) {
    this.filePath = filePath
    /** @type {import('node:sqlite').DatabaseSync|null} */
    this.db = null
  }

  open() {
    mkdirSync(dirname(this.filePath), { recursive: true })
    this.db = new DatabaseSync(this.filePath)
    this.db.exec('PRAGMA journal_mode = WAL;')
    for (const [table, def] of Object.entries(TABLES)) {
      this.db.exec(ddlFor(table, def))
      // 轻列迁移：已存在的表补齐 schema 新增列（幂等；append-only 触发器不拦 ALTER）
      const have = new Set(this.db.prepare(`PRAGMA table_info(${table})`).all().map((c) => c.name))
      for (const [name, type] of Object.entries(def.columns)) {
        if (!have.has(name)) {
          this.db.exec(`ALTER TABLE ${table} ADD COLUMN ${name} ${type === 'JSON' ? 'TEXT' : type}`)
        }
      }
      for (const [idxName, cols] of def.indexes ?? []) {
        this.db.exec(`CREATE INDEX IF NOT EXISTS ${idxName} ON ${table} (${cols.join(', ')})`)
      }
    }
    // 追加-only 表的数据库层强制（对齐 AiSOC 不可变触发器）
    for (const table of APPEND_ONLY) {
      this.db.exec(`CREATE TRIGGER IF NOT EXISTS ${table}_no_update
        BEFORE UPDATE ON ${table} BEGIN SELECT RAISE(ABORT, '${table} is append-only'); END;`)
      this.db.exec(`CREATE TRIGGER IF NOT EXISTS ${table}_no_delete
        BEFORE DELETE ON ${table} BEGIN SELECT RAISE(ABORT, '${table} is append-only'); END;`)
    }
    // SCHEMA_VERSION 由 db.js 在 meta 表中管理；DDL 本身 IF NOT EXISTS 幂等
    void SCHEMA_VERSION
    return this
  }

  close() {
    this.db?.close()
    this.db = null
  }

  #assertTable(table) {
    if (!TABLES[table]) throw new Error(`unknown table: ${table}`)
  }

  insert(table, row) {
    this.#assertTable(table)
    const def = TABLES[table]
    const data = serialize(def, row)
    const cols = Object.keys(data)
    const ph = cols.map(() => '?').join(', ')
    this.db
      .prepare(`INSERT INTO ${table} (${cols.join(', ')}) VALUES (${ph})`)
      .run(...cols.map((c) => data[c]))
    return row
  }

  get(table, id) {
    this.#assertTable(table)
    const def = TABLES[table]
    const pk = def.pk ?? 'id'
    const row = this.db.prepare(`SELECT * FROM ${table} WHERE ${pk} = ?`).get(id)
    return row ? deserialize(def, row) : undefined
  }

  update(table, id, patch) {
    this.#assertTable(table)
    if (APPEND_ONLY.includes(table)) {
      throw new Error(`append-only table: ${table} 不允许 update/delete`)
    }
    const def = TABLES[table]
    const pk = def.pk ?? 'id'
    const entries = Object.entries(patch).filter(([k]) => k !== pk)
    if (entries.length === 0) return this.get(table, id)
    const data = entries.map(([k, v]) => {
      const type = def.columns[k]
      return [k, type === 'JSON' ? JSON.stringify(v ?? null) : (v ?? null)]
    })
    const set = data.map(([k]) => `${k} = ?`).join(', ')
    const info = this.db
      .prepare(`UPDATE ${table} SET ${set} WHERE ${pk} = ?`)
      .run(...data.map(([, v]) => v), id)
    if (info.changes === 0) return undefined
    return this.get(table, id)
  }

  remove(table, id) {
    this.#assertTable(table)
    if (APPEND_ONLY.includes(table)) {
      throw new Error(`append-only table: ${table} 不允许 update/delete`)
    }
    const def = TABLES[table]
    const pk = def.pk ?? 'id'
    const info = this.db.prepare(`DELETE FROM ${table} WHERE ${pk} = ?`).run(id)
    return info.changes > 0
  }

  #adminAssert(table, patch) {
    if (table !== 'audit_log') throw new Error(`adminUpdate 仅限 audit_log`)
    const allowed = new Set(['seq', 'prev_hash', 'entry_hash'])
    for (const k of Object.keys(patch)) {
      if (!allowed.has(k)) throw new Error(`adminUpdate 不允许改 ${k}——审计内容字段不可触碰`)
    }
  }

  /** 受限管理通道：仅用于审计链 reseal——只能重写链接字段（seq/prev_hash/entry_hash），
   *  审计内容字段（action/changes/…）任何情况下不可改。绕过 append-only 触发器的唯一入口。 */
  adminUpdate(table, id, patch) {
    this.#assertTable(table)
    this.#adminAssert(table, patch)
    const def = TABLES[table]
    const entries = Object.entries(patch)
    if (entries.length === 0) return this.get(table, id)
    const set = entries.map(([k]) => `${k} = ?`).join(', ')
    const info = this.db
      .prepare(`UPDATE ${table} SET ${set} WHERE id = ?`)
      .run(...entries.map(([, v]) => v ?? null), id)
    if (info.changes === 0) return undefined
    return this.get(table, id)
  }

  all(table) {
    this.#assertTable(table)
    const def = TABLES[table]
    return this.db
      .prepare(`SELECT * FROM ${table}`)
      .all()
      .map((r) => deserialize(def, r))
  }

  count(table) {
    this.#assertTable(table)
    return Number(this.db.prepare(`SELECT COUNT(*) AS n FROM ${table}`).get().n)
  }
}
