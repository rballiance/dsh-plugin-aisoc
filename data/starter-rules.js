/**
 * starter 检测规则集（AiSOC YAML 子集的 JS 形态；YAML 导入属 P3 aisoc_import_rules）
 *
 * 规则格式（声明式封闭子集，拒绝近似）：
 *   id/name/severity/tactic/technique 必填
 *   match: { 字段: 条件 }，条件支持：
 *     - 标量（等于）        'auth.login'
 *     - 数组（in）          ['a','b']
 *     - '!值'（不等于）     '!admin'
 *     - { in: [...] } / { gt: n } / { gte: n }
 *   匹配字段范围：活动投影五元组 + severity + raw.* 任意路径。
 */

export const STARTER_RULES = [
  {
    id: 'R-AUTH-IMPOSSIBLE-TRAVEL',
    name: 'Impossible travel login',
    description: '登录成功且 vendor 标注不可能旅行异常',
    severity: 'high',
    tactic: 'credential-access',
    technique: 'T1078',
    match: { action: 'auth.login', outcome: 'success', 'raw.anomaly': 'impossible_travel' },
    author: 'starter',
  },
  {
    id: 'R-NET-KNOWN-C2',
    name: 'DNS resolution of known C2 domain',
    description: '解析已知 C2 域名（本地 IOC 名单）',
    severity: 'critical',
    tactic: 'command-and-control',
    technique: 'T1071',
    match: { action: 'dns.resolve', 'raw.domain': { in: ['malware-c2.example', 'steal-example.top'] } },
    author: 'starter',
  },
  {
    id: 'R-IAM-PRIV-ROLE',
    name: 'Assume sensitive IAM role',
    description: ' Assume 高敏角色成功',
    severity: 'high',
    tactic: 'privilege-escalation',
    technique: 'T1078.004',
    match: { action: 'iam.role.assume', outcome: 'success', resource: { in: ['role/admin', 'role/billing-admin'] } },
    author: 'starter',
  },
  {
    id: 'R-EXFIL-BULK-DOWNLOAD',
    name: 'Bulk download from object storage',
    description: '单次从存储桶拉取超过 1GB',
    severity: 'high',
    tactic: 'exfiltration',
    technique: 'T1567',
    match: { action: 'storage.object.download', 'raw.bytes': { gt: 1073741824 } },
    author: 'starter',
  },
  {
    id: 'R-PROC-KNOWN-HACKTOOL',
    name: 'Execution of known hack tool',
    description: '进程创建命中已知黑客工具名',
    severity: 'critical',
    tactic: 'execution',
    technique: 'T1059',
    match: { action: 'process.create', 'raw.process.name': { in: ['mimikatz.exe', 'cobaltstrike.exe'] } },
    author: 'starter',
  },
  {
    id: 'R-AUDIT-LOG-CLEAR',
    name: 'Audit log cleared',
    description: '审计日志被清空（反取证）',
    severity: 'critical',
    tactic: 'defense-evasion',
    technique: 'T1070.001',
    match: { action: 'audit.log.clear', outcome: 'success' },
    author: 'starter',
  },
  {
    // 滑动窗口规则（FEAT-115）：单事件条件 + window 聚合——同实体 within_ms 内出现 count 次即告警
    id: 'R-AUTH-BRUTE-FORCE-WINDOW',
    name: 'Brute force login burst (windowed)',
    description: '5 分钟内同一实体连续 5 次登录失败（凭据爆破）',
    severity: 'high',
    tactic: 'credential-access',
    technique: 'T1110',
    match: { action: 'auth.login', outcome: 'failure', window: { count: 5, within_ms: 300000 } },
    author: 'starter',
  },
  {
    // 有序序列规则（v8）：A 后 B（对齐原版 3 条 temporal_ordered 语义）——同实体 within_ms 内按序出现
    id: 'R-IAM-SUSPICIOUS-ESCALATION',
    name: 'Privilege escalation right after sign-in (ordered sequence)',
    description: '同一实体登录成功后 10 分钟内授予高敏角色（有序序列：auth.login → iam.role.grant）',
    severity: 'high',
    tactic: 'privilege-escalation',
    technique: 'T1078.004',
    match: {
      sequence: {
        steps: [
          { field: 'action', value: 'auth.login' },
          { field: 'action', value: 'iam.role.grant' },
        ],
        within_ms: 600000,
      },
    },
    author: 'starter',
  },
]
