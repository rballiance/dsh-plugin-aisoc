/**
 * FEAT-005 — 错误分类与面向 LLM 的友好文案
 * 对外稳定契约见 docs/development-plan.md §6.2；绝不向模型抛原始异常/内部栈。
 */

export const ERROR_CODES = /** @type {const} */ ({
  AISOC_AUTH_FAILED: { http: [401, 403], retryable: false, hint: '检查 token 与权限范围，勿重试' },
  AISOC_NOT_FOUND: { http: [404], retryable: false, hint: '确认 id 是否存在，可先 list 再取' },
  AISOC_RATE_LIMITED: { http: [429], retryable: true, hint: '降低查询频率，或等冷却后重试' },
  AISOC_BAD_REQUEST: { http: [400, 422], retryable: false, hint: '修正参数枚举/必填项' },
  AISOC_SERVER_ERROR: { http: [500], retryable: true, hint: '后端异常，可稍后重试' },
  AISOC_TIMEOUT: { http: [], retryable: true, hint: '可重试，或调大 timeout' },
  AISOC_UNREACHABLE: { http: [], retryable: true, hint: '检查 endpoint/网络/代理' },
  AISOC_CIRCUIT_OPEN: { http: [], retryable: false, hint: '熔断中，等待冷却恢复' },
  AISOC_DUPLICATE: { http: [409], retryable: false, hint: '幂等键命中，已存在同类对象' },
  AISOC_CONFLICT: { http: [409], retryable: false, hint: '对象已存在（重名/重复注册），先查再建' },
  AISOC_APPROVAL_REQUIRED: { http: [], retryable: false, hint: '动作未过审批门，先走审批流程' },
  AISOC_GROUNDING_FAILED: { http: [], retryable: false, hint: '判决引用了证据外指标，已转人工' },
  AISOC_BUDGET_EXCEEDED: { http: [], retryable: false, hint: '调查步数/token 预算耗尽' },
  AISOC_SCHEMA_REFUSED: { http: [], retryable: false, hint: '规则/Playbook 语法不支持，见 refusal reason' },
  AISOC_DISABLED: { http: [], retryable: false, hint: '对应 Service 已在配置中禁用，可在插件设置中开启' },
  AISOC_CONFIG_INVALID: { http: [], retryable: false, hint: '修正配置后重新加载插件' },
})

export class AisocError extends Error {
  /**
   * @param {keyof typeof ERROR_CODES} code
   * @param {string} message
   * @param {{hint?: string, retryable?: boolean, status?: number, details?: unknown}} [opts]
   */
  constructor(code, message, opts = {}) {
    const meta = ERROR_CODES[code] ?? ERROR_CODES.AISOC_SERVER_ERROR
    super(message)
    this.name = 'AisocError'
    this.code = ERROR_CODES[code] ? code : 'AISOC_SERVER_ERROR'
    this.hint = opts.hint ?? meta.hint
    this.retryable = opts.retryable ?? meta.retryable
    this.status = opts.status
    if (opts.details !== undefined) this.details = opts.details
  }
}

/** HTTP 状态 → 稳定错误码（development-plan §6.2） */
export function mapError(status, body) {
  for (const [code, meta] of Object.entries(ERROR_CODES)) {
    if (meta.http.includes(status)) {
      const detail = typeof body?.detail === 'string' ? body.detail : undefined
      return new AisocError(code, detail ?? `${code} (HTTP ${status})`, { status })
    }
  }
  return new AisocError('AISOC_SERVER_ERROR', `未预期的 HTTP 状态 ${status}`, { status })
}

export function timeoutError(ms) {
  return new AisocError('AISOC_TIMEOUT', `请求超过 ${ms}ms 未完成`)
}

export function unreachableError(cause) {
  return new AisocError('AISOC_UNREACHABLE', `目标不可达：${cause?.code ?? cause?.message ?? 'unknown'}`)
}
