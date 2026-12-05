/**
 * FEAT-002 — 配置 Schema 与校验
 *
 * 输出一份 Schemastery 风格的描述符（dsh 契约核实后由 adapter 翻译为宿主 schema），
 * 并提供 validateConfig()：非法配置必须「拒绝加载」，绝不静默兜底。
 * 每个顶层节对应一个 Service（架构文档 §6）；禁用某节即禁用该 Service。
 */

export const configSchema = {
  type: 'object',
  role: 'aisoc-config',
  fields: {
    timeout: { type: 'number', default: 10000, min: 1000, max: 60000, desc: '单次外呼超时 ms' },
    rate_limit: {
      type: 'object',
      fields: {
        max: { type: 'number', default: 10, min: 1, max: 100 },
        interval: { type: 'number', default: 1000, min: 100 },
      },
    },
    storage: {
      type: 'object',
      fields: {
        driver: { type: 'string', default: 'auto', enum: ['auto', 'sqlite', 'json'] },
        path: { type: 'string', default: './data/aisoc' },
      },
    },
    ingest: {
      type: 'object',
      fields: {
        enabled: { type: 'boolean', default: true },
        ingest_token: { type: 'string', default: '', role: 'secret' },
        connectors: { type: 'array', default: [] },
      },
    },
    detect: {
      type: 'object',
      fields: {
        enabled: { type: 'boolean', default: true },
        rules_dir: { type: 'string', default: 'rules' },
        builtin_packs: { type: 'boolean', default: true, desc: '装载内置检测内容包（rules/pack-*.json，v8）' },
      },
    },
    triage: {
      type: 'object',
      fields: {
        enabled: { type: 'boolean', default: true },
        auto: { type: 'boolean', default: true },
        fallback_endpoint: { type: 'string', default: '' },
        fallback_api_key: { type: 'string', default: '', role: 'secret' },
      },
    },
    cases: {
      type: 'object',
      fields: {
        auto_create: { type: 'boolean', default: true },
        sla_hours: { type: 'number', default: 24, min: 1 },
      },
    },
    playbook: {
      type: 'object',
      fields: {
        enabled: { type: 'boolean', default: true },
        auto: { type: 'boolean', default: false },
        tenant_enabled: { type: 'boolean', default: false },
        approval_ttl_ms: { type: 'number', default: 86400000, min: 60000 },
      },
    },
    actions: {
      type: 'object',
      fields: {
        enabled: { type: 'boolean', default: true },
        autonomy: {
          type: 'object',
          fields: {
            notify: { type: 'boolean', default: false },
            write: { type: 'boolean', default: false },
            destructive: { type: 'boolean', default: false },
          },
        },
      },
    },
    intel: {
      type: 'object',
      fields: {
        enabled: { type: 'boolean', default: true },
        retro_enabled: { type: 'boolean', default: false },
        kev: {
          type: 'object',
          fields: {
            enabled: { type: 'boolean', default: true },
            interval_ms: { type: 'number', default: 21600000, min: 600000 },
          },
        },
        feeds: { type: 'array', default: [] },
        // 外部富集 fan-out（gap A②）：本地库未命中时查询外部源；opt-in——填 key 即启用
        abuseipdb_api_key: { type: 'string', default: '', role: 'secret', desc: 'AbuseIPDB API key（IP 信誉富集，免费档可用）' },
        virustotal_api_key: { type: 'string', default: '', role: 'secret', desc: 'VirusTotal API key（IP/域名/hash 富集，免费档可用）' },
      },
    },
    escalate: {
      type: 'object',
      fields: {
        enabled: { type: 'boolean', default: true },
        ack_timeout_ms: { type: 'number', default: 1800000, min: 60000 },
        ladder_ms: {
          type: 'array',
          default: [1800000, 3600000, 14400000],
          item: { type: 'number', min: 1000 },
        },
      },
    },
    notifier: {
      type: 'object',
      fields: {
        kind: { type: 'string', default: 'inbox', enum: ['host', 'webhook', 'smtp', 'inbox'] },
        url: { type: 'string', default: '' },
        smtp: {
          type: 'object',
          fields: {
            host: { type: 'string', default: '' },
            port: { type: 'number', default: 0, min: 0, max: 65535, desc: '0=按 secure 自动（465/25）' },
            secure: { type: 'boolean', default: false, desc: 'true=smtps 直连 TLS；false+starttls=升级加密' },
            starttls: { type: 'boolean', default: false },
            username: { type: 'string', default: '' },
            password: { type: 'string', default: '', role: 'secret' },
            from: { type: 'string', default: '' },
            to: { type: 'string', default: '', desc: '逗号分隔多收件人' },
          },
        },
        webhooks: { type: 'array', default: [], desc: '签名事件订阅（FEAT-022）：[{name?, url, secret, events?}]——HMAC-SHA256 签名推送总线事件；secret 必填（无签名不装载）；events 缺省 alert-detected/alert-fused' },
      },
    },
    hunt: {
      type: 'object',
      fields: {
        enabled: { type: 'boolean', default: true },
        schedules: { type: 'array', default: [] },
        packs_dir: { type: 'string', default: 'hunts', desc: '狩猎假设包目录（JSON；启动时幂等装载，v8）' },
      },
    },
    ueba: {
      type: 'object',
      fields: {
        baseline_enabled: { type: 'boolean', default: true, desc: '行为基线（Welford+z-score，v8）' },
        anomaly_alerts: { type: 'boolean', default: false, desc: '异常经伪规则回流为告警（opt-in，语义同 intel retro 双开关）' },
        zscore_threshold: { type: 'number', default: 3.5, min: 1, max: 10, desc: '异常记录阈值（|z|）' },
      },
    },
    console: { type: 'object', fields: { enabled: { type: 'boolean', default: true } } },
    infra: {
      type: 'object',
      fields: {
        enabled: { type: 'boolean', default: false },
        data_dir: { type: 'string', default: '', desc: '空=插件目录内 data/aisoc-infra（默认）；设为绝对路径可放宿主侧持久目录' },
        clickhouse_http_port: { type: 'number', default: 18123, min: 1024, max: 65535 },
        neo4j_http_port: { type: 'number', default: 17474, min: 1024, max: 65535 },
        opensearch_port: { type: 'number', default: 19200, min: 1024, max: 65535 },
      },
    },
    reports: {
      type: 'object',
      fields: {
        enabled: { type: 'boolean', default: false },
        digest_interval_ms: { type: 'number', default: 86400000, min: 600000 },
      },
    },
    retention: {
      type: 'object',
      fields: {
        events_days: { type: 'number', default: 90, min: 1, max: 3650 },
        alerts_days: { type: 'number', default: 365, min: 1, max: 3650 },
        audit_days: { type: 'number', default: 730, min: 1, max: 3650 },
        legal_holds: { type: 'array', default: [] },
      },
    },
    budget: {
      type: 'object',
      fields: {
        max_steps: { type: 'number', default: 12, min: 1, max: 100 },
        max_tokens: { type: 'number', default: 50000, min: 1000 },
      },
    },
    evidence: {
      type: 'object',
      fields: {
        signing_key: { type: 'string', default: '', role: 'secret' },
      },
    },
    demo_mode: { type: 'boolean', default: false },
  },
}

/** 收集所有标记 role:'secret' 的字段路径（供 mask.js 与测试断言） */
export function secretPaths(schema = configSchema, prefix = '') {
  const out = []
  for (const [key, def] of Object.entries(schema.fields ?? {})) {
    const path = prefix ? `${prefix}.${key}` : key
    if (def.role === 'secret') out.push(path)
    if (def.type === 'object' && def.fields) out.push(...secretPaths(def, path))
  }
  return out
}

function isPlainObject(v) {
  return v !== null && typeof v === 'object' && !Array.isArray(v)
}

function applyDefaults(def, input, errors, path) {
  if (def.type === 'object' && def.fields) {
    if (input !== undefined && !isPlainObject(input)) {
      errors.push(`${path}: 期望 object`)
      return
    }
    const out = {}
    for (const [key, sub] of Object.entries(def.fields)) {
      const raw = input?.[key]
      out[key] = applyDefaults(sub, raw, errors, path ? `${path}.${key}` : key)
    }
    // 严格模式：未知字段拒绝（工具入参/配置同规）
    if (input) {
      for (const key of Object.keys(input)) {
        if (!(key in def.fields)) errors.push(`${path}.${key}: 未知配置项`)
      }
    }
    return out
  }
  if (input === undefined || input === null || input === '') {
    return def.default !== undefined ? structuredClone(def.default) : input
  }
  switch (def.type) {
    case 'number': {
      const n = Number(input)
      if (!Number.isFinite(n)) {
        errors.push(`${path}: 期望 number`)
        return def.default
      }
      if (def.min !== undefined && n < def.min) errors.push(`${path}: 不能小于 ${def.min}`)
      if (def.max !== undefined && n > def.max) errors.push(`${path}: 不能大于 ${def.max}`)
      return n
    }
    case 'boolean':
      if (typeof input !== 'boolean') errors.push(`${path}: 期望 boolean`)
      return input
    case 'string':
      if (typeof input !== 'string') errors.push(`${path}: 期望 string`)
      return input
    case 'array':
      if (!Array.isArray(input)) {
        errors.push(`${path}: 期望 array`)
        return structuredClone(def.default ?? [])
      }
      if (def.item && def.item.min !== undefined) {
        for (const it of input) {
          const n = Number(it)
          if (!Number.isFinite(n) || n < def.item.min) errors.push(`${path}: 存在小于 ${def.item.min} 的元素`)
        }
      }
      return input
    default:
      return input
  }
}

/**
 * 校验并填充默认值。
 * @returns {{ok: boolean, config: object, errors: string[]}}
 */
export function validateConfig(input) {
  const errors = []
  const config = applyDefaults(configSchema, input ?? {}, errors, '')
  return { ok: errors.length === 0, config, errors }
}
