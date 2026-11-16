/**
 * 演示数据：五个攻击场景 + 良性负例（复刻 AiSOC demo-data：
 * 走真实摄取管道，全部标注 is_synthetic=1）。
 * 回放门（FEAT-107）断言：五个场景必须各自触发对应 starter 规则，良性事件零告警。
 */

export const DEMO_TENANT = 'demo'

export const SCENARIOS = {
  'credential-impossible-travel': {
    rule: 'R-AUTH-IMPOSSIBLE-TRAVEL',
    events: [
      {
        action: 'auth.login', outcome: 'success', severity: 'high',
        actor: { kind: 'user', id: 'alice@corp' },
        raw: { anomaly: 'impossible_travel', actor: { id: 'alice@corp' } },
        source_format: 'vendor',
      },
    ],
  },
  'c2-dns': {
    rule: 'R-NET-KNOWN-C2',
    events: [
      {
        action: 'dns.resolve', outcome: 'success', severity: 'high',
        actor: { kind: 'device', id: 'workstation-42' },
        raw: { domain: 'malware-c2.example', actor: { id: 'workstation-42' } },
      },
    ],
  },
  'priv-esc': {
    rule: 'R-IAM-PRIV-ROLE',
    events: [
      {
        action: 'iam.role.assume', outcome: 'success', severity: 'high',
        actor: { kind: 'user', id: 'carol@corp' }, resource: 'role/admin',
        raw: { actor: { id: 'carol@corp' } },
      },
    ],
  },
  'hacktool-exec': {
    rule: 'R-PROC-KNOWN-HACKTOOL',
    events: [
      {
        action: 'process.create', outcome: 'success', severity: 'critical',
        actor: { kind: 'process', id: 'workstation-42' },
        raw: { 'process': { name: 'mimikatz.exe' }, actor: { id: 'workstation-42' } },
      },
    ],
  },
  'bulk-exfil': {
    rule: 'R-EXFIL-BULK-DOWNLOAD',
    events: [
      {
        action: 'storage.object.download', outcome: 'success', severity: 'high',
        actor: { kind: 'service', id: 'sync-bot' }, resource: 'bucket/finance',
        raw: { bytes: 2147483648, actor: { id: 'sync-bot' } },
      },
    ],
  },
  'anti-forensics': {
    rule: 'R-AUDIT-LOG-CLEAR',
    events: [
      {
        action: 'audit.log.clear', outcome: 'success', severity: 'critical',
        actor: { kind: 'user', id: 'erin@corp' },
        raw: { actor: { id: 'erin@corp' } },
      },
    ],
  },
}

/** 负例：任何 starter 规则都不应触发 */
export const BENIGN_EVENTS = [
  { action: 'file.read', outcome: 'success', severity: 'low', actor: { kind: 'user', id: 'bob@corp' }, raw: { actor: { id: 'bob@corp' } } },
  { action: 'auth.login', outcome: 'success', severity: 'low', actor: { kind: 'user', id: 'bob@corp' }, raw: { actor: { id: 'bob@corp' } } },
]

export const DEMO_ASSETS = [
  { id: 'ast_workstation-42', name: 'workstation-42', type: 'workstation', owner: 'alice@corp', criticality: 3, tags: ['finance'] },
  { id: 'ast_srv-db-01', name: 'srv-db-01', type: 'server', owner: 'infra@corp', criticality: 5, tags: ['production'] },
  { id: 'ast_sync-bot', name: 'sync-bot', type: 'service-account', owner: 'app-team', criticality: 4, tags: ['automation'] },
]

export function allAttackEvents() {
  return Object.values(SCENARIOS).flatMap((s) => s.events)
}
