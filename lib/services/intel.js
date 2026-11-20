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

  /** IOC 富化（同步，本地库）：未命中明确报 NOT_FOUND，不编造。playbook enrich 动词用此入口。 */
  function enrich(value) {
    const hits = db.where('iocs', (r) => r.ioc_value === value)
    if (hits.length === 0) {
      throw new AisocError('AISOC_NOT_FOUND', `IOC ${value} 不在本地情报库`)
    }
    return { found: true, matches: hits }
  }

  // ---- 外部富集 fan-out（gap A②，对齐原版 services/enrichment 的最小形态）----
  // 本地库未命中时按 IOC 类型查询外部源（AbuseIPDB / VirusTotal），opt-in（填 key 即启用）；
  // 外呼走熔断器（enrich:<source>）+ 1h TTL 缓存——不可达时快速失败不阻塞 triage。

  const ENRICH_TTL_MS = 3600_000
  const enrichCache = new Map() // `${kind}|${value}` → { at, result }

  /** IOC 类型推断（仅封闭可识别集；识别不了就诚实拒绝） */
  function iocKind(value) {
    if (/^\d{1,3}(\.\d{1,3}){3}$/.test(value)) return 'ip'
    if (/^[a-f0-9]{32}$|^[a-f0-9]{40}$|^[a-f0-9]{64}$/i.test(value)) return 'hash'
    if (/^[a-z0-9-]+(\.[a-z0-9-]+)+$/i.test(value)) return 'domain'
    return null
  }

  async function fetchJson(url, headers) {
    const res = await fetch(url, { headers, signal: AbortSignal.timeout(8000) })
    if (!res.ok) throw new Error(`HTTP ${res.status}`)
    return res.json()
  }

  async function enrichAbuseipdb(value) {
    const key = config.intel?.abuseipdb_api_key
    if (!key) return null
    return viaBreaker('enrich:abuseipdb', async () => {
      const j = await fetchJson(`https://api.abuseipdb.com/api/v2/check?ipAddress=${encodeURIComponent(value)}&maxAgeInDays=90`, { Key: key, Accept: 'application/json' })
      return {
        source: 'abuseipdb',
        abuse_confidence: j.data?.abuseConfidenceScore ?? null,
        total_reports: j.data?.totalReports ?? 0,
        country: j.data?.countryCode ?? null,
        isp: j.data?.isp ?? null,
        last_reported_at: j.data?.lastReportedAt ?? null,
      }
    }, () => null)
  }

  async function enrichVirustotal(value, kind) {
    const key = config.intel?.virustotal_api_key
    if (!key) return null
    const seg = kind === 'ip' ? 'ip_addresses' : kind === 'domain' ? 'domains' : 'files'
    return viaBreaker('enrich:virustotal', async () => {
      const j = await fetchJson(`https://www.virustotal.com/api/v3/${seg}/${encodeURIComponent(value)}`, { 'x-apikey': key })
      const s = j.data?.attributes?.last_analysis_stats ?? {}
      return {
        source: 'virustotal',
        malicious: s.malicious ?? 0,
        suspicious: s.suspicious ?? 0,
        harmless: s.harmless ?? 0,
        undetected: s.undetected ?? 0,
        reputation: j.data?.attributes?.reputation ?? null,
        as_owner: j.data?.attributes?.as_owner ?? null,
      }
    }, () => null)
  }

  /**
   * 富集入口（异步，本地优先 → 外部 fan-out）。
   * 返回 { found, source, matches?, external? }；source 诚实标注实际用到的数据源。
   */
  async function enrichIoc(value) {
    const v = String(value ?? '').trim()
    if (!v) throw new AisocError('AISOC_BAD_REQUEST', '需要 IOC 值')
    const localHits = db.where('iocs', (r) => r.ioc_value === v)
    const kind = iocKind(v)
    const cfg = config.intel ?? {}
    const externalConfigured = !!(cfg.abuseipdb_api_key || cfg.virustotal_api_key)
    if (localHits.length > 0) {
      return { found: true, source: 'local', matches: localHits, note: externalConfigured ? '本地命中（外部富集仅在未命中时调用）' : undefined }
    }
    if (!kind) throw new AisocError('AISOC_NOT_FOUND', `IOC ${v} 不在本地情报库，且无法识别类型（ip/domain/hash）`)
    if (!externalConfigured) {
      throw new AisocError('AISOC_NOT_FOUND', `IOC ${v} 不在本地情报库；未配置外部富集源——设置 intel.abuseipdb_api_key 或 intel.virustotal_api_key 后可用`)
    }
    const cacheKey = `${kind}|${v}`
    const cached = enrichCache.get(cacheKey)
    if (cached && Date.now() - cached.at < ENRICH_TTL_MS) return { ...cached.result, cached: true }
    const tasks = []
    if (kind === 'ip' && cfg.abuseipdb_api_key) tasks.push(enrichAbuseipdb(v))
    if (cfg.virustotal_api_key) tasks.push(enrichVirustotal(v, kind))
    const results = (await Promise.all(tasks)).filter(Boolean)
    if (results.length === 0) {
      throw new AisocError('AISOC_UPSTREAM_FAILED', `IOC ${v} 不在本地库，外部源全部不可用（熔断中或查询失败）——稍后重试`)
    }
    const result = { found: true, value: v, kind, source: results.map((r) => r.source).join('+'), external: results }
    enrichCache.set(cacheKey, { at: Date.now(), result })
    if (enrichCache.size > 500) enrichCache.delete(enrichCache.keys().next().value) // 简单上限，防无界增长
    db.appendAudit({ action: AUDIT.IOC_ENRICH, resource: 'iocs', resource_id: v, changes: { sources: result.source, kind } })
    return result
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

  return { upsertIoc, removeIoc, importCsv, pollKev, retroSweep, enrich, enrichIoc, listIocs, searchIntel, RETRO_RULE }
}
