/**
 * FEAT-101 — 存储表定义（单点定义，sqlite/json 两驱动共用）
 * 列类型：TEXT / INTEGER / REAL / JSON（JSON 列在 sqlite 落 TEXT，驱动层序列化）。
 * 对应架构文档 §4.1 的表清单；改动需同步文档（DoD 第 6 条）。
 */

export const SCHEMA_VERSION = 7

/** 追加-only 表：驱动层拒绝 update/remove（台账与审计的不可变语义） */
export const APPEND_ONLY = ['audit_log', 'investigation_events']

const T = (cols, indexes = [], pk = 'id') => ({ columns: cols, indexes, pk })

export const TABLES = {
  // meta 以 key 为逻辑主键（schema 版本/迁移状态等键值对）——此前缺 pk 声明，
  // json 驱动按 row.id 键入（undefined 键，读写全坏），sqlite 驱动按 'id' 列查询报错
  meta: T({ key: 'TEXT', value: 'JSON' }, [], 'key'),
  events: T(
    {
      id: 'TEXT', tenant_id: 'TEXT', connector_type: 'TEXT', source_format: 'TEXT',
      severity: 'TEXT', title: 'TEXT', occurred_at: 'TEXT', ocsf_class: 'TEXT',
      raw: 'JSON', actor_kind: 'TEXT', action: 'TEXT', resource: 'TEXT',
      location: 'TEXT', outcome: 'TEXT', is_synthetic: 'INTEGER',
    },
    [['idx_events_tenant_time', ['tenant_id', 'occurred_at']], ['idx_events_actor', ['actor_kind']]],
  ),
  detection_rules: T({
    id: 'TEXT', name: 'TEXT', description: 'TEXT', source: 'TEXT', severity: 'TEXT',
    tactic: 'TEXT', technique: 'TEXT', match: 'JSON', enabled: 'INTEGER',
    severity_floor: 'TEXT', suppressed_until: 'TEXT', reason: 'TEXT', author: 'TEXT',
  }),
  window_state: T({
    id: 'TEXT', rule_id: 'TEXT', entity_key: 'TEXT', window_start: 'TEXT', bucket: 'JSON',
  }),
  alerts: T(
    {
      id: 'TEXT', tenant_id: 'TEXT', rule_id: 'TEXT', title: 'TEXT', severity: 'TEXT',
      status: 'TEXT', dedup_hash: 'TEXT', entity: 'TEXT', tactic: 'TEXT', technique: 'TEXT',
      tactic_source: 'TEXT', // v6：rule|inferred|unknown（FEAT-026 告警侧动态推断诚实标注）
      incident_id: 'TEXT', case_id: 'TEXT', ai_score: 'REAL', ai_summary: 'TEXT',
      verdict: 'TEXT', confidence: 'REAL', created_at: 'TEXT',
    },
    [['idx_alerts_tenant', ['tenant_id', 'severity', 'status']], ['idx_alerts_case', ['case_id']]],
  ),
  incidents: T({
    id: 'TEXT', correlation_key: 'TEXT', alert_ids: 'JSON', status: 'TEXT',
    opened_at: 'TEXT', closed_at: 'TEXT',
  }),
  tickets: T({
    id: 'TEXT', title: 'TEXT', description: 'TEXT', status: 'TEXT',
    alert_id: 'TEXT', created_at: 'TEXT', updated_at: 'TEXT',
  }),
  cases: T({
    id: 'TEXT', case_number: 'TEXT', title: 'TEXT', status: 'TEXT', sla_due_at: 'TEXT',
    alert_ids: 'JSON', evidence_chain: 'JSON', conclusion: 'TEXT', created_at: 'TEXT', closed_at: 'TEXT',
  }),
  case_notes: T({ id: 'TEXT', case_id: 'TEXT', author: 'TEXT', body: 'TEXT', created_at: 'TEXT' }),
  investigation_runs: T({
    id: 'TEXT', alert_id: 'TEXT', model: 'TEXT', status: 'TEXT', iterations: 'INTEGER',
    total_tokens: 'INTEGER', cost_usd: 'REAL', verdict: 'TEXT', started_at: 'TEXT', finished_at: 'TEXT',
  }),
  investigation_events: T({
    id: 'TEXT', run_id: 'TEXT', seq: 'INTEGER', kind: 'TEXT',
    input_hash: 'TEXT', output_hash: 'TEXT', payload: 'JSON', created_at: 'TEXT',
  }),
  playbooks: T({
    id: 'TEXT', name: 'TEXT', version: 'TEXT', trigger: 'JSON', steps: 'JSON',
    auto_trigger: 'INTEGER', tenant_enabled: 'INTEGER', deployed: 'INTEGER',
  }),
  playbook_runs: T({
    id: 'TEXT', playbook_id: 'TEXT', alert_id: 'TEXT', status: 'TEXT',
    current_step: 'INTEGER', context: 'JSON', pause_deadline: 'TEXT',
    started_at: 'TEXT', updated_at: 'TEXT',
  }),
  approvals: T({
    id: 'TEXT', run_id: 'TEXT', step_index: 'INTEGER', status: 'TEXT',
    requested_by: 'TEXT', decided_by: 'TEXT', decided_at: 'TEXT', outcome_note: 'TEXT', created_at: 'TEXT',
  }),
  action_log: T({
    id: 'TEXT', run_id: 'TEXT', verb: 'TEXT', vendor: 'TEXT', capability_tier: 'TEXT',
    params_hash: 'TEXT', idempotency_key: 'TEXT', status: 'TEXT', verification: 'JSON', created_at: 'TEXT',
  }),
  iocs: T({ id: 'TEXT', ioc_type: 'TEXT', ioc_value: 'TEXT', confidence: 'REAL', tlp: 'TEXT', threat_actor: 'TEXT', campaign: 'TEXT', first_seen: 'TEXT', last_seen: 'TEXT', source: 'TEXT' }),
  intel_feeds: T({ id: 'TEXT', name: 'TEXT', url: 'TEXT', kind: 'TEXT', last_polled: 'TEXT', cursor: 'TEXT' }),
  assets: T({ id: 'TEXT', name: 'TEXT', type: 'TEXT', owner: 'TEXT', criticality: 'INTEGER', tags: 'JSON', last_seen: 'TEXT' }),
  entity_nodes: T({ id: 'TEXT', kind: 'TEXT', props: 'JSON', tenant_id: 'TEXT' }),
  entity_edges: T({ id: 'TEXT', src: 'TEXT', dst: 'TEXT', relation: 'TEXT', props: 'JSON' }),
  entity_risk: T({ id: 'TEXT', entity_key: 'TEXT', risk_score: 'REAL', factors: 'JSON', updated_at: 'TEXT' }),
  audit_log: T(
    {
      id: 'TEXT', seq: 'INTEGER', action: 'TEXT', resource: 'TEXT', resource_id: 'TEXT',
      changes: 'JSON', prev_hash: 'TEXT', entry_hash: 'TEXT', created_at: 'TEXT',
    },
    [['idx_audit_time', ['created_at']]],
  ),
  dlq: T({ id: 'TEXT', topic: 'TEXT', payload: 'JSON', error: 'TEXT', created_at: 'TEXT', replayed: 'INTEGER' }),
  escalation_state: T({
    id: 'TEXT', alert_id: 'TEXT', acknowledged_by: 'TEXT', ack_at: 'TEXT',
    ladder_index: 'INTEGER', next_escalate_at: 'TEXT',
  }),
  hunts: T({
    id: 'TEXT', template: 'TEXT', params: 'JSON', status: 'TEXT',
    findings_count: 'INTEGER', trigger: 'TEXT', created_at: 'TEXT', executed_at: 'TEXT',
  }),
  // v7：蜜罐（gap 分析 A 类④）——假凭据/账号/文件/端点，first-touch 即告警
  honeytokens: T({
    id: 'TEXT', kind: 'TEXT', identifier: 'TEXT', label: 'TEXT', placed_at: 'TEXT',
    enabled: 'INTEGER', triggered_count: 'INTEGER', last_triggered_at: 'TEXT', created_at: 'TEXT',
  }),
  // v7：ATT&CK 覆盖漂移（gap 分析 A⑥）——按日快照，coverage 端点幂等 upsert
  attack_coverage_snapshots: T({
    id: 'TEXT', date: 'TEXT', coverage_pct: 'INTEGER', total_rules: 'INTEGER',
    enabled_rules: 'INTEGER', tactics: 'JSON', created_at: 'TEXT',
  }),
}
