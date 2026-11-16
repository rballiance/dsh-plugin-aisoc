/**
 * FEAT-102 — 活动投影：五元组单点定义（复刻 AiSOC activity projection）
 * 规则匹配、UEBA、UEBA 邻接图、狩猎模板都只读这五个字段——
 * 改字段名/语义必须只改本文件（架构文档 §2.1 "活动投影一处定义多方引用"）。
 */

export const PROJECT_FIELDS = ['actor_kind', 'action', 'resource', 'location', 'outcome']

export const ACTOR_KINDS = ['user', 'service', 'device', 'process', 'unknown']
export const OUTCOMES = ['success', 'failure', 'attempt']

/**
 * 从原始事件投影五元组。允许的输入别名在此收口，缺失值给确定性默认，
 * 不做任何"猜测式"推断（对应 AiSOC 拒绝近似原则）。
 * @param {object} e 原始事件
 */
export function projectEvent(e) {
  const actor = e.actor && typeof e.actor === 'object' ? e.actor : {}
  const actorKind = e.actor_kind ?? actor.kind ?? 'unknown'
  if (!ACTOR_KINDS.includes(actorKind)) {
    throw new Error(`actor_kind 必须是 ${ACTOR_KINDS.join('/')} 之一`)
  }
  const outcome = e.outcome ?? 'success'
  if (!OUTCOMES.includes(outcome)) {
    throw new Error(`outcome 必须是 ${OUTCOMES.join('/')} 之一`)
  }
  return {
    actor_kind: actorKind,
    action: String(e.action ?? e.activity_name ?? ''),
    resource: String(e.resource ?? e.resource_name ?? ''),
    location: String(e.location ?? actor.location ?? ''),
    outcome,
  }
}
