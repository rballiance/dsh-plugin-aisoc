/**
 * FEAT-026（告警侧）— MITRE ATT&CK 动态战术推断（纯函数库，非 Service）
 *
 * 现状：告警 tactic/technique 完全来自规则声明（loadRules 强制）。
 * 本模块补齐告警侧：规则未声明 mitre 时，按**事件行为特征**（投影五元组 + raw.*）
 * 推断战术/技术，并经 alert.tactic_source = 'inferred' 诚实标注推断来源。
 *
 * 语义对齐：信号表与 data/starter-rules.js 的既有标注互为镜像
 * （audit.log.clear→defense-evasion/T1070.001、storage.object.download→exfiltration/T1567 等），
 * 推断结果与规则库口径一致，关联键 {tenant}:{entity}:{tactic} 与 playbook trigger.tactic 直接受益。
 *
 * 优先级：规则声明 > 行为推断 > 'unknown'——推断永不覆盖显式标注。
 */

/** MITRE ATT&CK Enterprise 战术（enterprise 矩阵 14 项，覆盖页/仪表盘共用） */
export const MITRE_TACTICS = [
  'reconnaissance', 'resource-development', 'initial-access', 'execution', 'persistence',
  'privilege-escalation', 'defense-evasion', 'credential-access', 'discovery', 'lateral-movement',
  'collection', 'command-and-control', 'exfiltration', 'impact',
]

/**
 * 行为信号表：按序扫描，首条命中即返回（精确 action 排在语义组前，特异性优先）。
 * when 字段全部可选，命中 = 所有声明条件满足（AND）。
 */
const SIGNALS = [
  // —— 精确事件语义（与 starter-rules 镜像）——
  { tactic: 'defense-evasion', technique: 'T1070.001', when: { action: 'audit.log.clear', outcome: 'success' } },
  { tactic: 'credential-access', technique: 'T1110', when: { action: 'auth.login', outcome: 'failure' } },
  { tactic: 'privilege-escalation', technique: 'T1078.004', when: { action: 'iam.role.assume' } },
  { tactic: 'exfiltration', technique: 'T1567', when: { action: 'storage.object.download', raw_bytes_gt: 1073741824 } },
  { tactic: 'command-and-control', technique: 'T1071', when: { action: 'dns.resolve' } },
  { tactic: 'execution', technique: 'T1059', when: { action: 'process.create' } },
  // —— 行为组（前缀/组合）——
  { tactic: 'initial-access', technique: 'T1078', when: { action: 'auth.login', outcome: 'success', location: 'external' } },
  { tactic: 'persistence', technique: 'T1136', when: { action_prefix: 'user.create' } },
  { tactic: 'privilege-escalation', technique: 'T1098', when: { action_prefix: 'iam.' } },
  { tactic: 'privilege-escalation', technique: 'T1548', when: { action_prefix: 'sudo.' } },
  { tactic: 'defense-evasion', technique: 'T1562', when: { action_prefix: 'av.' } },
  { tactic: 'defense-evasion', technique: 'T1070', when: { action_prefix: 'log.delete' } },
  { tactic: 'discovery', technique: 'T1087', when: { action_prefix: 'user.list' } },
  { tactic: 'discovery', technique: 'T1083', when: { action_prefix: 'file.list' } },
  { tactic: 'discovery', technique: 'T1046', when: { action_prefix: 'net.scan' } },
  { tactic: 'lateral-movement', technique: 'T1021', when: { action_prefix: 'remote.' } },
  { tactic: 'collection', technique: 'T1114', when: { action_prefix: 'mail.forward' } },
  { tactic: 'exfiltration', technique: 'T1567', when: { action_prefix: 'storage.object.download' } },
  { tactic: 'exfiltration', technique: 'T1041', when: { action_prefix: 'net.upload' } },
  { tactic: 'impact', technique: 'T1486', when: { action_prefix: 'file.encrypt' } },
  { tactic: 'impact', technique: 'T1485', when: { action_prefix: 'storage.bulk.delete' } },
  { tactic: 'credential-access', technique: 'T1552', when: { action_prefix: 'secret.read' } },
  { tactic: 'reconnaissance', technique: 'T1595', when: { action_prefix: 'web.probe' } },
]

function pick(ev, field) {
  if (field === 'action') return ev.action
  if (field === 'outcome') return ev.outcome
  if (field === 'location') return ev.location
  if (field === 'actor_kind') return ev.actor_kind
  if (field === 'raw_bytes') return ev.raw?.bytes
  return undefined
}

/**
 * 按行为特征推断战术/技术。
 * @returns {{tactic: string, technique: string, signal: string}|null} 未命中返回 null（调用方落 'unknown'）
 */
export function inferTactic(ev) {
  for (const s of SIGNALS) {
    const w = s.when
    if (w.action !== undefined && pick(ev, 'action') !== w.action) continue
    if (w.action_prefix !== undefined && !String(pick(ev, 'action') ?? '').startsWith(w.action_prefix)) continue
    if (w.outcome !== undefined && pick(ev, 'outcome') !== w.outcome) continue
    if (w.location !== undefined && pick(ev, 'location') !== w.location) continue
    if (w.raw_bytes_gt !== undefined && !(Number(pick(ev, 'raw_bytes')) > w.raw_bytes_gt)) continue
    return { tactic: s.tactic, technique: s.technique, signal: w.action ?? w.action_prefix }
  }
  return null
}
