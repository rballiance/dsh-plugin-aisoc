/**
 * 审计 action 常量（audit_log.action 单点登记）
 *
 * 动机：审计查询按 action 字符串精确匹配（console 待办列表、合规导出、哈希链复核），
 * 字面量散落多处时一次拼写漂移 = 该类记录永久漏查。写入点与查询点都从本表取值。
 */

export const AUDIT = {
  // 通知/推送
  NOTIFY_INBOX: 'notify.inbox',
  WEBHOOK_DELIVERY_FAILED: 'webhooks.delivery.failed',
  // 响应动作/剧本
  ACTION_EXECUTED: 'action.executed',
  APPROVAL_DECIDED: 'approval.decided',
  // 规则生命周期
  RULES_UPSERT: 'rules.upsert',
  RULES_IMPORT: 'rules.import',
  RULE_DELETE: 'rule.delete',
  RULE_TOGGLE: 'rule.toggle',
  RULE_SUPPRESS: 'rule.suppress',
  RULE_DRY_RUN: 'rule.dry_run',
  // 工单/案件
  TICKET_CREATE: 'ticket.create',
  TICKET_UPDATE: 'ticket.update',
  CASE_CREATED: 'case.created',
  CASE_CLOSED: 'case.closed',
  CASE_REOPENED: 'case.reopened',
  // 告警处置
  ALERT_ESCALATED: 'alert.escalated',
  ALERT_ACKNOWLEDGED: 'alert.acknowledged',
  ALERT_CLOSED: 'alert.closed',
  // AI 分诊/调查（判决结果 + 台账 run 指针进防篡改审计链；完整输入/输出在台账 investigation_events）
  TRIAGE_EXECUTE: 'triage.execute',
  TRIAGE_INVESTIGATE: 'triage.investigate',
  // 情报
  IOC_UPSERT: 'ioc.upsert',
  IOC_DELETE: 'ioc.delete',
  // UEBA 行为基线（v8：异常确认进审计）
  UEBA_ANOMALY_ACK: 'ueba.anomaly_ack',
  // 本地执行状态（v8：手动解除 enforced_state 进审计）
  ENFORCE_RELEASE: 'enforce.release',
  // 内容包导入（v8：规则包/狩猎假设包）
  RULES_PACK_LOAD: 'rules.pack_load',
  HUNT_PACK_LOAD: 'hunt.pack_load',
  // 狩猎/配置/系统
  HUNT_EXECUTED: 'hunt.executed',
  IOC_ENRICH: 'ioc.enrich',
  HONEYTOKEN_TRIGGERED: 'honeytoken.triggered',
  HONEYTOKEN_UPSERTED: 'honeytoken.upserted',
  HONEYTOKEN_DELETED: 'honeytoken.deleted',
  CONFIG_UPDATE: 'config.update',
  ENDPOINT_REGISTER: 'endpoint.register',
  AUDIT_RESEAL: 'audit.reseal',
}
