/**
 * aisoc 熔断器（FEAT-016 对齐）——外部依赖三态熔断（零依赖，进程内注册表）
 *
 * 语义：CLOSED（正常放行）→ 连续 threshold 次失败 → OPEN（冷却 cooldownMs 内直接回退，
 * 不再付出探测超时代价——Neo4j 残留 pid/Overset Search 不可达时每次调用白等 5-21s 的根治）
 * → 冷却到 → HALF-OPEN（放行单个探测请求）→ 成功回 CLOSED / 失败重回 OPEN（重新计冷却）。
 *
 * 回退语义在调用点（进程内引擎等价路径：intel 模糊检索 / buildGraph / inbox 落库）；
 * 本模块只管状态机与计数。状态经 health.circuits 对外暴露。
 */

const BREAKERS = new Map()
const DEFAULTS = { threshold: 3, cooldownMs: 30000 }

/** 取/建熔断器状态（首次以 opts 固化参数；后续 opts 仅忽略——参数注册期一次成型） */
function state(name, opts = {}) {
  let b = BREAKERS.get(name)
  if (!b) {
    b = { name, ...DEFAULTS, ...opts, st: 'closed', failures: 0, opened_at: null, probed: false }
    BREAKERS.set(name, b)
  }
  return b
}

/** 是否放行主路径：closed=true；open 且冷却到 → 转 half-open 并放行首个探测；探测在途期其余请求回退 */
export function allow(name, opts = {}) {
  const b = state(name, opts)
  if (b.st === 'closed') return true
  if (b.cooldownMs - (Date.now() - b.opened_at) > 0) return false
  if (b.st === 'open') {
    b.st = 'half-open'
    b.probed = false
  }
  if (b.probed) return false // 半开探测在途：并发请求全部回退
  b.probed = true
  return true
}

/** 结果回填：成功清零回 closed；失败计数，达阈值或半开探测失败 → open（重新计冷却） */
export function record(name, ok) {
  const b = state(name)
  if (ok) {
    b.failures = 0
    b.st = 'closed'
    b.opened_at = null
    return b
  }
  b.failures++
  if (b.st === 'half-open' || b.failures >= b.threshold) {
    b.st = 'open'
    b.opened_at = Date.now()
  }
  return b
}

/**
 * 熔断包裹：放行时执行主路径 fn（成功/失败都进计数）；拒绝或失败时走 fallback（调用点回退语义）。
 * @returns Promise<fn 结果 | fallback 结果>
 */
export async function viaBreaker(name, fn, fallback, opts = {}) {
  if (!allow(name, opts)) return fallback()
  try {
    const r = await fn()
    record(name, true)
    return r
  } catch (err) {
    record(name, false)
    return fallback(err)
  }
}

/** 只读视图（health.circuits / 页面徽标） */
export function snapshot() {
  return [...BREAKERS.values()].map((b) => ({
    name: b.name,
    state: b.st,
    failures: b.failures,
    threshold: b.threshold,
    cooldown_remaining_ms: b.st === 'open' ? Math.max(0, b.cooldownMs - (Date.now() - b.opened_at)) : 0,
  }))
}

/** 测试隔离：清空注册表 */
export function _reset() {
  BREAKERS.clear()
}
