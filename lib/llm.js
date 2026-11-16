/**
 * adapter.llm — LLM 三级降级（架构文档 §2.4，AiSOC LiteLLM 网关的插件替代）
 * 优先级：dsh 宿主注入 → BYOK（OpenAI 兼容 endpoint）→ 确定性规则。
 * 每次调用结果都带 path 标注（llm/byok/deterministic），判决路径在台账可追溯。
 * 契约：complete({ task, payload, system }) → { text, usage: { total_tokens }, path }
 */

import { createClient } from './client.js'
import { AisocError } from './errors.js'
import { parseJsonSafe } from './client.js'

/** 确定性兜底分诊：不调用任何模型，基于告警属性的保守判定（复刻 AiSOC deterministic path） */
export function deterministicTriage(alert) {
  if (alert.severity === 'critical') {
    return {
      verdict: 'tp', confidence: 0.6,
      rationale: `关键级告警 ${alert.rule_id}（实体 ${alert.entity}）由确定性规则判定为疑似真实威胁`,
      recommended_actions: ['send_notification'],
    }
  }
  if (alert.severity === 'high') {
    return {
      verdict: 'needs_human', confidence: 0.3,
      rationale: `高危告警 ${alert.rule_id}（实体 ${alert.entity}）证据不足，转人工确认`,
      recommended_actions: [],
    }
  }
  return {
    verdict: 'fp', confidence: 0.5,
    rationale: `低危告警 ${alert.rule_id}（实体 ${alert.entity}）由确定性规则判定为低影响事件`,
    recommended_actions: [],
  }
}

function deterministicComplete(req) {
  if (req.task !== 'triage' && req.task !== 'conclude') {
    throw new AisocError('AISOC_DISABLED', `确定性模型只支持 triage/conclude，不支持 ${req.task}`)
  }
  const out = req.task === 'triage' ? deterministicTriage(req.payload.alert) : {
    report: `确定性调查结论：实体 ${req.payload.alert?.entity ?? '未知'} 的证据已归档，无模型可用，建议人工复核。`,
  }
  return { text: JSON.stringify(out), usage: { total_tokens: 0 }, path: 'deterministic' }
}

async function byokComplete(req, config) {
  const endpoint = config.triage.fallback_endpoint.replace(/\/+$/, '')
  const client = createClient({ endpoint, timeout: config.timeout ?? 30000 })
  const { data } = await client.post('/v1/chat/completions', {
    messages: [
      ...(req.system ? [{ role: 'system', content: req.system }] : []),
      { role: 'user', content: JSON.stringify({ task: req.task, payload: req.payload }) },
    ],
  })
  const text = data?.choices?.[0]?.message?.content
  if (typeof text !== 'string') throw new AisocError('AISOC_SERVER_ERROR', 'BYOK 响应缺少 choices[0].message.content')
  return { text, usage: { total_tokens: data?.usage?.total_tokens ?? 0 }, path: 'byok' }
}

/**
 * @param {object} ctx 宿主上下文
 * @param {{triage: {fallback_endpoint: string}, timeout: number}} config
 */
export function resolveLlm(ctx, config) {
  // llm 已 inject（允许属性访问）；chat/models 为别名兜底，探测包 try/catch 防 cordis service 拦截
  let host
  try { host = ctx?.llm ?? ctx?.chat ?? ctx?.models } catch { host = undefined }
  if (host && typeof host.complete === 'function') {
    return {
      kind: 'llm',
      async complete(req) {
        const r = await host.complete(req)
        if (typeof r === 'string') return { text: r, usage: { total_tokens: 0 }, path: 'llm' }
        return { ...r, path: 'llm', usage: r.usage ?? { total_tokens: 0 } }
      },
    }
  }
  // dsh 真实契约（DS-Bot 0.3.6 核实）：ctx.llm.stream(request) 流式，无 complete。
  // request: { messages, maxTokens, signal, ... }；chunk: { type:'text-delta', text } / { type:'usage', usage }
  if (host && typeof host.stream === 'function') {
    return {
      kind: 'llm',
      async complete(req) {
        const messages = []
        if (req.system) messages.push({ role: 'system', content: [{ type: 'text', text: req.system }] })
        messages.push({ role: 'user', content: [{ type: 'text', text: JSON.stringify({ task: req.task, payload: req.payload }) }] })
        const request = { messages, maxTokens: 1024 }
        let text = ''
        let totalTokens = 0
        for await (const chunk of host.stream(request)) {
          if (chunk?.type === 'text-delta' && typeof chunk.text === 'string') text += chunk.text
          if (chunk?.type === 'usage') {
            totalTokens = chunk.usage?.totalTokens ?? chunk.usage?.total_tokens ?? totalTokens
          }
        }
        return { text, usage: { total_tokens: totalTokens }, path: 'llm' }
      },
    }
  }
  if (config.triage.fallback_endpoint) {
    return { kind: 'byok', complete: (req) => byokComplete(req, config) }
  }
  return { kind: 'deterministic', complete: (req) => deterministicComplete(req) }
}

/** 解析模型输出为结构化判决（容错：代码围栏/前后缀文本） */
export function parseVerdictText(text) {
  if (typeof text !== 'string') return parseJsonSafe('')
  const stripped = text.replace(/```(?:json)?/g, '').trim()
  const start = stripped.indexOf('{')
  const end = stripped.lastIndexOf('}')
  return parseJsonSafe(start >= 0 && end > start ? stripped.slice(start, end + 1) : stripped)
}
