/**
 * 插件自观测快照（`aisoc_plugin_health` 工具与 console /aisoc/api/health 共用）
 */

import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { SCHEMA_VERSION } from './storage/schema.js'

const SERVICE_KEYS = ['ingest', 'detect', 'corr', 'intel', 'ledger', 'triage', 'actions', 'playbook', 'evidence', 'escalate', 'hunt', 'ueba', 'reports']

// 发布版本可见性（发布方案 §3 清单第 3 步）：排障时用户直接报 health.plugin_version
let PLUGIN_VERSION = 'unknown'
try {
  PLUGIN_VERSION = JSON.parse(readFileSync(fileURLToPath(new URL('../package.json', import.meta.url)), 'utf8')).version ?? PLUGIN_VERSION
} catch { /* 打包环境 package.json 缺失时保持 unknown（诚实降级） */ }

export function healthSnapshot(aisoc, config) {
  const db = aisoc.db
  return {
    plugin_version: PLUGIN_VERSION,
    schema_version: SCHEMA_VERSION,
    services: Object.fromEntries(SERVICE_KEYS.map((k) => [k, !!aisoc[k]])),
    llm_path: aisoc.llm?.kind ?? 'none',
    notifier: config.notifier?.kind ?? 'inbox',
    scheduler_tasks: aisoc.scheduler.size(),
    tools_registered: aisoc.toolsMeta?.count ?? 0,
    console_mode: aisoc.console?.mode ?? 'absent',
    counts: {
      events: db.count('events'),
      alerts: db.count('alerts'),
      incidents: db.count('incidents'),
      tickets: db.count('tickets'),
      hunts: db.count('hunts'),
      dlq: db.count('dlq'),
      investigation_runs: db.count('investigation_runs'),
    },
    audit_chain_ok: db.verifyAuditChain().ok,
  }
}
