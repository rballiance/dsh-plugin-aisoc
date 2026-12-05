/**
 * starter Playbook 集（9 种步骤：notify/enrich/ticket/approve/action + v8 控制流 wait/condition/parallel/loop）
 * approve 步骤持久暂停（dispose/重载可恢复——状态全在 playbook_runs/approvals 表）。
 * action 步骤的幂等键 = run:stepKey；approve 之后的 action 自动携带批准凭据（嵌套内回退最近顶层批准）。
 * 嵌套（parallel/loop 子步骤）内禁止 approve——部署期拒绝（validateStepTree）。
 */

export const STARTER_PLAYBOOKS = [
  {
    id: 'PB-EXFIL-RESPOND',
    name: '数据外泄响应',
    version: '1.0.0',
    trigger: { tactic: 'exfiltration' },
    auto_trigger: false, // 由 config.playbook.auto 全局门控
    steps: [
      { type: 'notify', subject: '检测到数据外泄告警', body: '告警 {{alert_id}} 触发外泄响应 Playbook' },
      { type: 'enrich', fields: ['ioc'] },
      { type: 'ticket', title: '外泄事件处置', description: '由 PB-EXFIL-RESPOND 自动创建' },
      { type: 'approve', prompt: '是否隔离涉事主机？（业务中断操作）' },
      { type: 'action', verb: 'isolate_host', params: { host: '{{entity}}' } },
      { type: 'ticket', title: '外泄事件复盘', description: '隔离完成后的复盘工单' },
    ],
  },
  {
    id: 'PB-C2-CONTAIN',
    name: 'C2 通信遏制',
    version: '1.0.0',
    trigger: { tactic: 'command-and-control' },
    auto_trigger: false,
    steps: [
      { type: 'enrich', fields: ['ioc'] },
      { type: 'notify', subject: '检测到 C2 通信', body: '告警 {{alert_id}} 命中已知 C2' },
      { type: 'approve', prompt: '是否封锁 C2 IP？（可能影响共享出口）' },
      { type: 'action', verb: 'block_ip', params: { ip: '{{ioc_value}}' } },
    ],
  },
  {
    // gap A③：凭据窃取响应——凭据爆破/凭据访问类告警
    id: 'PB-CRED-RESPOND',
    name: '凭据攻击响应',
    version: '1.0.0',
    trigger: { tactic: 'credential-access' },
    auto_trigger: false,
    steps: [
      { type: 'notify', subject: '凭据攻击告警', body: '告警 {{alert_id}} 命中凭据访问类检测（实体：{{entity}}）' },
      { type: 'enrich', fields: ['ioc', 'entity'] },
      { type: 'ticket', title: '[cred] 凭据攻击处置：{{alert_id}}', priority: 'high' },
      { type: 'approve', prompt: '是否强制下线实体会话并重置凭据？（影响该账号当前登录）' },
      { type: 'action', verb: 'isolate_host', params: { entity: '{{entity}}' } },
    ],
  },
  {
    // gap A③：横向移动遏制——内网横向探测/远程服务滥用
    id: 'PB-LATERAL-CONTAIN',
    name: '横向移动遏制',
    version: '1.0.0',
    trigger: { tactic: 'lateral-movement' },
    auto_trigger: false,
    steps: [
      { type: 'notify', subject: '横向移动告警', body: '告警 {{alert_id}} 疑似横向移动（源实体：{{entity}}）' },
      { type: 'enrich', fields: ['entity'] },
      { type: 'approve', prompt: '是否隔离源主机 {{entity}}？（会切断其全部网络连接）' },
      { type: 'action', verb: 'isolate_host', params: { entity: '{{entity}}' } },
      { type: 'ticket', title: '[lateral] 隔离后追踪：{{alert_id}}', priority: 'high' },
    ],
  },
  {
    // v8 控制流演示：condition → 本地真实动词 → wait → 再 condition；_credentials 类告警的 containment 链
    id: 'PB-CRED-CONTAIN',
    name: '凭据遏制（控制流演示）',
    version: '1.0.0',
    trigger: { tactic: 'credential-access' },
    auto_trigger: false,
    steps: [
      { type: 'notify', subject: '凭据遏制启动', body: '告警 {{alert_id}}（实体 {{entity}}）进入遏制链' },
      { type: 'enrich', fields: ['ioc', 'entity'] },
      // 条件：富化命中 IOC 才封锁（结构化比较，无 eval）；未命中跳过紧随的封锁步
      { type: 'condition', left: '{{ioc_value}}', op: 'ne', right: '', on_false: 'skip_next' },
      { type: 'approve', prompt: '富化命中 IOC {{ioc_value}}，是否封锁该 IP？（可能影响共享出口）' },
      { type: 'action', verb: 'block_ip', params: { ip: '{{ioc_value}}' } },
      // 并行分支：强制下线会话 + 要求 MFA 重认证（均为插件域内真实生效）
      { type: 'approve', prompt: '是否对实体 {{entity}} 强制下线全部会话并要求 MFA 重认证？（影响该账号当前登录）' },
      {
        type: 'parallel',
        steps: [
          { type: 'action', verb: 'revoke_sessions', params: { account: '{{entity}}' } },
          { type: 'action', verb: 'force_mfa', params: { account: '{{entity}}' } },
        ],
      },
      // 观察期：等 2 分钟再确认（wait 定时暂停，到点自动续跑）
      { type: 'wait', duration_ms: 120000 },
      { type: 'condition', left: '{{entity}}', op: 'ne', right: '', on_false: 'stop' },
      { type: 'ticket', title: '[cred-contain] 遏制完成待复核：{{alert_id}}', priority: 'high' },
    ],
  },
]
