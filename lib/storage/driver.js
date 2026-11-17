/**
 * 存储驱动选择（架构文档 D4）
 * sqlite 优先（node:sqlite，Node ≥ 22.5）；不可用或显式指定时回退 JSON 驱动。
 * 两驱动接口一致：open/close/insert/get/update/remove/all/count。
 */

import { JsonDriver } from './json.js'

let sqliteModule = undefined // undefined=未探测, null=不可用, object=已加载

async function loadSqlite() {
  if (sqliteModule !== undefined) return sqliteModule
  try {
    await import('node:sqlite') // 可用性探测（Node ≥ 22.5 内置；缺失则整体回退 JSON）
    sqliteModule = await import('./sqlite.js') // 本地封装（导出 SqliteDriver，内用 DatabaseSync）
  } catch {
    sqliteModule = null
  }
  return sqliteModule
}

/**
 * @param {{driver?: 'auto'|'sqlite'|'json', path: string}} opts
 */
export async function openDriver(opts) {
  const want = opts.driver ?? 'auto'
  if (want === 'sqlite' || want === 'auto') {
    const mod = await loadSqlite()
    if (mod) {
      const { SqliteDriver } = mod
      try {
        return new SqliteDriver(`${opts.path}.db`).open()
      } catch (err) {
        if (want === 'sqlite') throw err
        // auto 模式下 SQLite 打开失败 → 回退 JSON
      }
    } else if (want === 'sqlite') {
      throw new Error('node:sqlite 不可用（需要 Node ≥ 22.5）；请改用 storage.driver=json')
    }
  }
  return new JsonDriver(`${opts.path}.json`).open()
}
