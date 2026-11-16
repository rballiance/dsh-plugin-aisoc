/**
 * starter Playbook 集（12 步骤子集：notify/enrich/ticket/approve/action；wait/parallel/loop 为 P4）
 * approve 步骤持久暂停（dispose/重载可恢复——状态全在 playbook_runs/approvals 表）。
 * action 步骤的幂等键 = run:stepIndex；approve 之后的 action 自动携带批准凭据。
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
]
