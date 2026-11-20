/**
 * aisoc.intel — 威胁情报 Service（FEAT-105）
 * 复刻自：AiSOC services/threatintel——CISA KEV 轮询 + IOC 库 + retro 历史扫描（命中标注）+ IOC 富化。
 * 产出 aisoc/intel-updated 事件；retro 命中直接产告警（复刻 retro label → alert）。
 */

import { createHash } from 'node:crypto'
import { AUDIT } from '../audit-actions.js'
import { newId, stableStringify } from './db.js'
import { createClient } from '../client.js'
import { AisocError } from '../errors.js'
import { viaBreaker } from '../circuit.js'

export const KEV_URL = 'https://www.cisa.gov/sites/default/files/feeds/known_exploited_vulnerabilities.json'
/** 无限期抑制/retro 告警共用的伪规则 */
export const RETRO_RULE = {
  id: 'R-RETRO-KEV-IOC',
  name: 'Historical event matches known IOC',
  severity: 'high',
  tactic: 'initial-access',
  technique: 'T1078',
}

function now() {
  return new Date().toISOString()
}

/**
 * @param {object} ctx
 * @param {{timeout: number}} config
 * @param {{db: object, bus: object}} aisoc
 */
export function createService(ctx, config, aisoc) {
  const { db, bus } = aisoc

  /** retro 自动触发（opt-in，对齐原版 RETRO_HUNT_ENABLED=false 默认关）：新情报入库后扫历史事件 */
  function maybeAutoRetro(source) {
    if (!config.intel?.retro_enabled) return null
    try {
      const r = retroSweep()
      if (r.retro_alerts > 0) {
        db.insert('hunts', {
          id: newId('hnt'),
          template: 'retro-ioc-sweep',
          params: { source },
          status: 'completed',
          findings_count: r.retro_alerts,
          trigger: 'intel-retro',
          created_at: now(),
          executed_at: now(),
        })
      }
      return r
    } catch {
      return null // retro 是增值路径，不阻断情报主链路
    }
  }

  /** upsert IOC（type+value 唯一） */
  function upsertIoc({ ioc_type, ioc_value, confidence = 0.8, tlp = 'amber', threat_actor, campaign, source = 'manual' }) {
    if (!ioc_type || !ioc_value) throw new AisocError('AISOC_BAD_REQUEST', 'IOC 需要 ioc_type 与 ioc_value')
    const existing = db.where('iocs', (r) => r.ioc_type === ioc_type && r.ioc_value === ioc_value)[0]
    if (existing) {
      return db.update('iocs', existing.id, {
        confidence: Math.max(existing.confidence ?? 0, confidence),
        last_seen: now(),
        source: existing.source === 'manual' ? 'manual' : source,
      })
    }
    return db.insert('iocs', {
      id: newId('ioc'),
      ioc_type,
      ioc_value,
      confidence,
      tlp,
      threat_actor: threat_actor ?? null,
      campaign: campaign ?? null,
      first_seen: now(),
      last_seen: now(),
      source,
    })
  }

  /** CSV 导入：每行 type,value[,confidence] */
  function importCsv(text, source = 'csv-feed') {
    const results = { accepted: 0, rejected: [] }
    for (const [i, line] of String(text).split(/\r?\n/).entries()) {
      const t = line.trim()
      if (!t || t.startsWith('#')) continue
      const [type, value, conf] = t.split(',').map((s) => s.trim())
      try {
        upsertIoc({ ioc_type: type, ioc_value: value, confidence: conf ? Number(conf) : 0.8, source })
        results.accepted++
      } catch (err) {
        results.rejected.push({ line: i + 1, reason: err.message })
      }
    }
    bus.emit('aisoc/intel-updated', { source, accepted: results.accepted })
    const retro = maybeAutoRetro(source)
    return { ...results, retro }
  }

  /** 拉取 CISA KEV：vulnerabilities[].cveID → ioc_type=cve */
  async function pollKev(url = KEV_URL) {
    const client = createClient({ endpoint: url, timeout: config.timeout ?? 10000 })
    const { data } = await client.raw({ url, method: 'GET' })
    const vulns = data?.vulnerabilities
    if (!Array.isArray(vulns)) throw new AisocError('AISOC_SERVER_ERROR', 'KEV 响应缺少 vulnerabilities 数组')
    let accepted = 0
    for (const v of vulns) {
      if (!v?.cveID) continue
      upsertIoc({
        ioc_type: 'cve',
        ioc_value: v.cveID,
        confidence: 1.0,
        tlp: 'white',
        source: 'cisa-kev',
      })
      accepted++
    }
    bus.emit('aisoc/intel-updated', { source: 'cisa-kev', accepted })
    const retro = maybeAutoRetro('cisa-kev')
    return { source: 'cisa-kev', accepted, retro }
  }

  /**
   * retro 扫描：用 IOC 库扫全部历史事件，raw 命中即产 retro 告警（dedup：ioc+entity+day）。
   * 复刻 AiSOC "retro label 是一等公民"——告警 rule_id 固定为 R-RETRO-KEV-IOC。
   */
  function retroSweep() {
    const iocs = db.all('iocs')
    const events = db.all('events')
    let scanned = 0
    const created = []
    for (const ev of events) {
      scanned++
      const hay = stableStringify(ev.raw ?? {})
      for (const ioc of iocs) {
        if (!ioc.ioc_value || !hay.includes(ioc.ioc_value)) continue
        const entity = ev.raw?.actor?.id ?? ev.resource ?? `actor:${ev.actor_kind}`
        const hashInput = [RETRO_RULE.id, ev.tenant_id, entity, ioc.ioc_value, ev.occurred_at.slice(0, 10)].join('|')
        const dedup_hash = createHash('sha256').update(hashInput).digest('hex')
        const existing = db.where('alerts', (a) => a.dedup_hash === dedup_hash && a.status === 'open')[0]
        if (existing) continue
        const alert = {
          id: newId('al'),
          tenant_id: ev.tenant_id,
          rule_id: RETRO_RULE.id,
          title: `${RETRO_RULE.name}: ${ioc.ioc_value}`,
          severity: RETRO_RULE.severity,
          status: 'open',
          dedup_hash,
          entity,
          tactic: RETRO_RULE.tactic,
          technique: RETRO_RULE.technique,
          incident_id: null,
          case_id: null,
          ai_score: null,
          ai_summary: null,
          verdict: null,
          confidence: null,
          created_at: now(),
        }
        db.insert('alerts', alert)
        created.push(alert.id)
        bus.emit('aisoc/alert-detected', { id: alert.id, retro: true, ioc: ioc.ioc_value })
      }
    }
    return { scanned, retro_alerts: created.length, alert_ids: created }
  }

  /** IOC 富化：本地库优先；未命中明确报 NOT_FOUND，不编造 */
  function enrich(value) {
    const hits = db.where('iocs', (r) => r.ioc_value === value)
    if (hits.length === 0) {
      throw new AisocError('AISOC_NOT_FOUND', `IOC ${value} 不在本地情报库（可用远端富化在 P3 接入）`)
    }
    return { found: true, matches: hits }
  }

  /** 删除 IOC（按 value；CRUD 的 D——库可能同 value 多 type，全删并留痕） */
  function removeIoc(value) {
    if (!value) throw new AisocError('AISOC_BAD_REQUEST', '需要 ioc_value')
    const hits = db.where('iocs', (r) => r.ioc_value === value)
    if (hits.length === 0) throw new AisocError('AISOC_NOT_FOUND', `IOC 不在库中: ${value}`)
    for (const h of hits) db.remove('iocs', h.id)
    db.appendAudit({ action: AUDIT.IOC_DELETE, resource: 'iocs', resource_id: value, changes: { removed: hits.length } })
    bus.emit('aisoc/intel-updated', { source: 'delete', accepted: hits.length })
    return { removed: hits.length }
  }

  function listIocs({ limit = 100 } = {}) {
    return db.all('iocs').slice(0, limit)
  }

  /**
   * 全文检索：OpenSearch 可达时走检索引擎（幂等索引 + query_string），
   * 否则进程内模糊等价（大小写不敏感子串：精确 > 前缀 > 子串，按 confidence 降序）。
   * 返回 source 标注（opensearch / in-process）——诚实声明用了哪条路径。
   */
  async function searchIntel(query, { limit = 50 } = {}) {
    const q = String(query ?? '').trim()
    if (!q) return { query: q, total: 0, items: [], source: 'in-process' }
    if (aisoc.infra?.searchIocs) {
      const items = await viaBreaker('opensearch',
        () => aisoc.infra.searchIocs(db.all('iocs'), q, limit),
        () => null, // 熔断 OPEN/探测失败：零等待回退进程内
      )
      if (items) {
        if (items.length > 0) return { query: q, total: items.length, items, source: 'opensearch' }
        // OpenSearch 可达但 0 命中：可能是索引陈旧，仍回进程内复核一次
        const local = searchLocal(q, limit)
        return { ...local, source: 'opensearch+local' }
      }
    }
    return searchLocal(q, limit)
  }

  /** 进程内模糊检索（万级 IOC 内线性扫，毫秒级） */
  function searchLocal(q, limit) {
    const lq = q.toLowerCase()
    const scored = []
    for (const ioc of db.all('iocs')) {
      const hay = {
        value: (ioc.ioc_value ?? '').toLowerCase(),
        type: (ioc.ioc_type ?? '').toLowerCase(),
        actor: (ioc.threat_actor ?? '').toLowerCase(),
        campaign: (ioc.campaign ?? '').toLowerCase(),
        source: (ioc.source ?? '').toLowerCase(),
      }
      let score = 0
      if (hay.value === lq || hay.type === lq) score = 3
      else if (hay.value.startsWith(lq)) score = 2
      else if (Object.values(hay).some((v) => v.includes(lq))) score = 1
      if (score > 0) scored.push({ score, ioc })
    }
    scored.sort((a, b) => b.score - a.score || (b.ioc.confidence ?? 0) - (a.ioc.confidence ?? 0))
    return { query: q, total: scored.length, items: scored.slice(0, limit).map((x) => x.ioc), source: 'in-process' }
  }

  return { upsertIoc, removeIoc, importCsv, pollKev, retroSweep, enrich, listIocs, searchIntel, RETRO_RULE }
}
