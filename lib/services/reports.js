/**
 * aisoc.reports — 报告 Service（FEAT-119）
 * 日报/周报聚合（Markdown/JSON），可选定时经 notifier 送达。
 */

/**
 * @param {object} ctx
 * @param {{reports: {enabled: boolean, digest_interval_ms: number}}} config
 * @param {{db: object, ledger?: object, notify: Function, scheduler: object}} aisoc
 */
export function createService(ctx, config, aisoc) {
  const { db } = aisoc

  function summary(kind) {
    const windowMs = kind === 'weekly' ? 7 : 1
    const since = new Date(Date.now() - windowMs * 86400000).toISOString()
    const openAlerts = db.where('alerts', (a) => a.status === 'open')
    const bySev = {}
    for (const a of openAlerts) bySev[a.severity] = (bySev[a.severity] ?? 0) + 1
    const costs = aisoc.ledger?.costs() ?? { by_model: [] }
    return {
      kind,
      window_since: since,
      new_alerts: db.where('alerts', (a) => a.created_at >= since).length,
      open_alerts: openAlerts.length,
      open_by_severity: bySev,
      open_incidents: db.where('incidents', (i) => !i.closed_at).length,
      open_tickets: db.where('tickets', (t) => ['open', 'in_progress'].includes(t.status)).length,
      cost_usd: Number(costs.by_model.reduce((s, m) => s + m.cost_usd, 0).toFixed(6)),
    }
  }

  function exportReport({ kind = 'daily', format = 'markdown' } = {}) {
    if (!['daily', 'weekly'].includes(kind)) throw new Error('kind 必须是 daily|weekly')
    const s = summary(kind)
    if (format === 'json') return { format, summary: s }
    const lines = [
      `# AiSOC ${kind === 'weekly' ? '周报' : '日报'}`,
      ``,
      `- 统计窗口自: ${s.window_since}`,
      `- 新增告警: ${s.new_alerts}，当前 open: ${s.open_alerts}`,
      `- open 分布: ${Object.entries(s.open_by_severity).map(([k, v]) => `${k}=${v}`).join(', ') || '无'}`,
      `- open 事件簇: ${s.open_incidents}`,
      `- open 工单: ${s.open_tickets}`,
      `- 调查成本: $${s.cost_usd}`,
    ]
    return { format: 'markdown', summary: s, markdown: lines.join('\n') }
  }

  // 定时摘要（默认关闭；不立即发送）
  if (config.reports?.enabled) {
    aisoc.scheduler.every(config.reports.digest_interval_ms ?? 86400000, () => {
      Promise.resolve(aisoc.notify({
        idempotency_key: `digest:${new Date().toISOString().slice(0, 10)}`,
        subject: 'AiSOC 日报',
        body: exportReport({ kind: 'daily' }).markdown,
      })).catch(() => { /* 落库兜底由 notifier 完成 */ })
    }, 'reports-digest')
  }

  return { exportReport }
}
