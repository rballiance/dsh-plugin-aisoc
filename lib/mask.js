/**
 * FEAT-003 — 凭据脱敏与日志安全
 * 全链路日志、错误对象、审计摘要共用本函数；测试断言三种形态均被掩码。
 */

const SENSITIVE_KEY = /(token|secret|password|authorization|api[_-]?key|credential|cookie)/i
const MAX_DEPTH = 8

function maskString(key, value) {
  if (typeof value !== 'string') return value
  // 长随机串（可能是密钥片段）也掩码，防止换名绕过
  if (!SENSITIVE_KEY.test(key ?? '') && value.length >= 40 && /^[A-Za-z0-9_\-.+/=]+$/.test(value)) {
    return '***'
  }
  return SENSITIVE_KEY.test(key ?? '') ? '***' : value
}

function maskDeep(value, depth = 0) {
  if (depth > MAX_DEPTH) return '[depth-exceeded]'
  if (value === null || typeof value !== 'object') return value

  if (value instanceof Error) {
    // stack 是不可枚举属性，Object.entries 拿不到，需显式处理
    const out = { name: value.name, message: value.message, stack: '[stack]' }
    for (const [k, v] of Object.entries(value)) {
      out[k] = k === 'stack' ? '[stack]' : maskDeep(maskString(k, v), depth + 1)
    }
    return out
  }
  if (Array.isArray(value)) return value.map((v) => maskDeep(v, depth + 1))

  const out = {}
  for (const [k, v] of Object.entries(value)) {
    out[k] = SENSITIVE_KEY.test(k) ? '***' : maskDeep(maskString(k, v), depth + 1)
  }
  return out
}

/** 深度掩码：嵌套对象、数组、Error 三种形态 */
export function mask(value) {
  return maskDeep(value)
}

/** 掩码后的单行日志摘要：超长截断并标注 */
export function logSummary(value, maxLen = 512) {
  const text = JSON.stringify(mask(value))
  if (text === undefined) return String(value)
  return text.length <= maxLen ? text : `${text.slice(0, maxLen)}…[truncated]`
}
