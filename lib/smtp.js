/**
 * 最小 SMTP 客户端（通知闭环；零依赖——不引 nodemailer）
 *
 * 支持面（SOC 告警通知够用）：
 * - smtp 明文（net）+ STARTTLS 升级 + smtps 直连 TLS（tls）
 * - AUTH PLAIN（用户名/密码）
 * - 多收件人（to 逗号分隔逐个 RCPT）
 * - 超时贯穿（连接/握手/响应统一 timeout）
 *
 * 不支持（显式声明，需要时再扩）：8bitMIME 协商、管道化、DSN、
 * 附件 MIME 构造（text/plain + 基本 Subject/From/To 头已够告警通知）。
 */

import net from 'node:net'
import tls from 'node:tls'

/** 逐行读 SMTP 响应：返回响应组末行 {code, lines}；超时/连接断开抛错 */
function readResponse(socket, timeoutMs) {
  return new Promise((resolve, reject) => {
    let buf = ''
    const lines = []
    const cleanup = () => {
      clearTimeout(timer)
      socket.removeListener('data', ondata)
      socket.removeListener('error', onerr)
      socket.removeListener('close', onclose)
    }
    const timer = setTimeout(() => { cleanup(); reject(new Error(`SMTP 响应超时（${timeoutMs}ms）`)) }, timeoutMs)
    const ondata = (chunk) => {
      buf += chunk.toString('utf8')
      let idx
      while ((idx = buf.indexOf('\r\n')) !== -1) {
        const line = buf.slice(0, idx)
        buf = buf.slice(idx + 2)
        if (!/^\d{3}(-| )/.test(line)) continue // 忽略非响应行
        lines.push(line)
        if (line[3] === ' ') { // 第 4 字符空格 = 响应组结束
          cleanup()
          resolve({ code: Number(line.slice(0, 3)), lines })
          return
        }
      }
    }
    const onerr = (err) => { cleanup(); reject(err) }
    const onclose = () => { cleanup(); reject(new Error('SMTP 连接被对端关闭')) }
    socket.on('data', ondata)
    socket.on('error', onerr)
    socket.on('close', onclose)
  })
}

/** 发送命令并断言状态码 ∈ allowed */
async function cmd(socket, line, allowed, timeoutMs) {
  if (line !== undefined) socket.write(`${line}\r\n`)
  const res = await readResponse(socket, timeoutMs)
  if (!allowed.includes(res.code)) {
    throw new Error(`SMTP ${line?.split(' ')[0] ?? 'greeting'} 被拒：${res.lines.join(' | ')}`)
  }
  return res
}

const ehloFeatures = (res) => res.lines.map((l) => l.slice(4).toUpperCase())

/**
 * 发送一封纯文本邮件；成功 resolve 服务器 DATA 应答原文（含队列 id）。
 * @param {{host: string, port?: number, secure?: boolean, starttls?: boolean,
 *          username?: string, password?: string, from: string, to: string,
 *          subject: string, body: string}} opts
 * @param {number} [timeoutMs=10000]
 */
export async function sendMail(opts, timeoutMs = 10000) {
  const port = opts.port ?? (opts.secure ? 465 : 25)
  let socket = await new Promise((resolve, reject) => {
    const s = opts.secure
      ? tls.connect({ host: opts.host, port, servername: opts.host })
      : net.connect({ host: opts.host, port })
    s.once(opts.secure ? 'secureConnect' : 'connect', () => resolve(s))
    s.once('error', reject)
    setTimeout(() => { try { s.destroy() } catch { /* ignore */ } reject(new Error(`SMTP 连接超时（${timeoutMs}ms）`)) }, timeoutMs)
  })
  socket.setTimeout(timeoutMs)
  try {
    await cmd(socket, undefined, [220], timeoutMs)
    let features = ehloFeatures(await cmd(socket, 'EHLO aisoc', [250], timeoutMs))
    if (!opts.secure && opts.starttls) {
      if (!features.some((f) => f.startsWith('STARTTLS'))) {
        throw new Error('SMTP 服务器不支持 STARTTLS，而配置要求加密')
      }
      await cmd(socket, 'STARTTLS', [220], timeoutMs)
      socket = await new Promise((resolve, reject) => {
        const s = tls.connect({ socket, servername: opts.host }, () => resolve(s))
        s.once('error', reject)
        setTimeout(() => reject(new Error('STARTTLS 升级超时')), timeoutMs)
      })
      features = ehloFeatures(await cmd(socket, 'EHLO aisoc', [250], timeoutMs)) // RFC 3207：升级后必须重新 EHLO
    }
    if (opts.username) {
      const blob = Buffer.from(`\0${opts.username}\0${opts.password ?? ''}`, 'utf8').toString('base64')
      await cmd(socket, `AUTH PLAIN ${blob}`, [235], timeoutMs)
    }
    const rcpts = String(opts.to).split(',').map((s) => s.trim()).filter(Boolean)
    await cmd(socket, `MAIL FROM:<${opts.from}>`, [250], timeoutMs)
    for (const r of rcpts) await cmd(socket, `RCPT TO:<${r}>`, [250, 251], timeoutMs)
    await cmd(socket, 'DATA', [354], timeoutMs)
    // DATA 内容按 RFC 5321：行首点透明化；头值过滤 CRLF 注入
    const safe = (v) => String(v).replace(/[\r\n]+/g, ' ')
    const mail =
      `From: ${safe(opts.from)}\r\n` +
      `To: ${safe(rcpts.join(', '))}\r\n` +
      `Subject: ${safe(opts.subject)}\r\n` +
      `Content-Type: text/plain; charset=utf-8\r\n` +
      `Date: ${new Date().toUTCString()}\r\n` +
      `\r\n` +
      String(opts.body).replace(/(^|\r\n)\./g, '$1..')
    socket.write(`${mail}\r\n.\r\n`)
    const done = await readResponse(socket, timeoutMs)
    if (done.code !== 250) throw new Error(`SMTP DATA 被拒：${done.lines.join(' | ')}`)
    await cmd(socket, 'QUIT', [221], timeoutMs).catch(() => { /* 服务器先关也视为投递成功 */ })
    return done.lines.join(' ')
  } finally {
    try { socket.end() } catch { /* ignore */ }
  }
}
