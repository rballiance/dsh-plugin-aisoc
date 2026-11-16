/**
 * FEAT-004 — HTTP 客户端基础
 * 零运行时依赖：原生 fetch + AbortController 超时；非 JSON 响应不崩；
 * 错误经 mapError 归一，且错误对象绝不携带原始请求头。
 * 用途：KEV 情报拉取、连接器 HTTP 轮询（P2+）。
 */

import { AisocError, mapError, timeoutError, unreachableError } from './errors.js'
import { mask } from './mask.js'

/** 拼装 URL（query 值做 encodeURIComponent） */
export function buildUrl(base, path, query) {
  const b = String(base ?? '').replace(/\/+$/, '')
  const p = String(path ?? '').replace(/^\/+/, '')
  let url = `${b}/${p}`
  if (query && Object.keys(query).length > 0) {
    const qs = new URLSearchParams()
    for (const [k, v] of Object.entries(query)) {
      if (v === undefined || v === null) continue
      qs.set(k, String(v))
    }
    url += `?${qs.toString()}`
  }
  return url
}

/** JSON 解析容错：非 JSON 返回 { ok:false, text } 而不是抛错 */
export function parseJsonSafe(text) {
  try {
    return { ok: true, value: JSON.parse(text) }
  } catch {
    return { ok: false, text }
  }
}

/**
 * 单次请求。
 * @param {{url: string, method?: string, headers?: object, body?: unknown, timeoutMs?: number, verifySsl?: boolean}} opts
 * @returns {Promise<{status: number, data: unknown, text: string}>}
 */
export async function request(opts) {
  const { url, method = 'GET', headers = {}, body, timeoutMs = 10000 } = opts
  const ac = new AbortController()
  const timer = setTimeout(() => ac.abort(), timeoutMs)
  let res
  try {
    res = await fetch(url, {
      method,
      headers: {
        Accept: 'application/json',
        ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}),
        ...headers,
      },
      body: body !== undefined ? JSON.stringify(body) : undefined,
      signal: ac.signal,
      // verifySsl=false 的自签场景由宿主 fetch/undici 能力决定，P2 在 adapter 收口
      redirect: 'follow',
    })
  } catch (err) {
    clearTimeout(timer)
    if (err?.name === 'AbortError') throw timeoutError(timeoutMs)
    throw unreachableError(err)
  }
  clearTimeout(timer)

  const text = await res.text()
  const parsed = parseJsonSafe(text)
  if (!res.ok) {
    throw mapError(res.status, parsed.ok ? parsed.value : undefined)
  }
  return { status: res.status, data: parsed.ok ? parsed.value : undefined, text }
}

/**
 * @param {{endpoint: string, token?: string, timeout?: number}} config
 */
export function createClient(config) {
  if (!/^https?:\/\//.test(config.endpoint)) {
    throw new AisocError('AISOC_CONFIG_INVALID', 'endpoint 必须以 http(s):// 开头')
  }
  const headers = () => {
    const h = {}
    if (config.token) h.Authorization = `Bearer ${config.token}`
    return h
  }
  return {
    async get(path, query) {
      return request({ url: buildUrl(config.endpoint, path, query), headers: headers(), timeoutMs: config.timeout })
    },
    async post(path, body) {
      return request({ url: buildUrl(config.endpoint, path), method: 'POST', headers: headers(), body, timeoutMs: config.timeout })
    },
    /** 供需要原始响应的调用方（结果仍走掩码） */
    async raw(opts) {
      const out = await request({ timeoutMs: config.timeout, ...opts, headers: { ...headers(), ...opts.headers } })
      return { ...out, headers: mask(out.headers) }
    },
  }
}
