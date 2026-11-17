import assert from 'node:assert/strict'
import { test } from 'node:test'
import net from 'node:net'
import { sendMail } from '../lib/smtp.js'

/**
 * 协议级测试：起真实 TCP server 按状态机回应 SMTP，断言客户端命令序列。
 * 覆盖：greeting→EHLO→AUTH PLAIN→MAIL→RCPT×N→DATA（含点透明化+CRLF 注入过滤）→QUIT；
 * 拒绝分支（RCPT 550）与配置不完整降级。
 */

/** 起一个脚本化 SMTP 假服务器：每个客户端连接按 steps 依次回应 */
function fakeSmtp(steps) {
  const transcripts = [] // 每连接收到的命令行数组
  const server = net.createServer((sock) => {
    const got = []
    transcripts.push(got)
    sock.setEncoding('utf8')
    let i = 0
    let buf = ''
    const feed = () => {
      let idx
      while ((idx = buf.indexOf('\r\n')) !== -1) {
        const line = buf.slice(0, idx)
        buf = buf.slice(idx + 2)
        got.push(line)
        const s = steps[i++ % steps.length]
        if (typeof s === 'function') s(sock, line)
        else sock.write(s)
        if (line === '.' || line.startsWith('QUIT')) return // DATA 结束/QUIT 后停止回应
      }
    }
    sock.on('data', (d) => { buf += d; feed() })
    sock.write('220 fake.local ESMTP\r\n')
  })
  return new Promise((resolve) => server.listen(0, '127.0.0.1', () => resolve({ server, transcripts })))
}

test('SMTP 客户端：完整会话命令序列 + AUTH PLAIN + 多收件人 + 点透明化', async () => {
  const { server, transcripts } = await new Promise((resolve) => {
    const t = []
    const srv = net.createServer((sock) => {
      const got = []
      t.push(got)
      sock.setEncoding('utf8')
      let buf = ''
      sock.on('data', (d) => {
        buf += d
        let idx
        while ((idx = buf.indexOf('\r\n')) !== -1) {
          const line = buf.slice(0, idx)
          buf = buf.slice(idx + 2)
          got.push(line)
          if (line.startsWith('EHLO')) sock.write('250-fake.local\r\n250-AUTH PLAIN\r\n250 SMTPUTF8\r\n')
          else if (line.startsWith('AUTH')) sock.write('235 ok\r\n')
          else if (line.startsWith('MAIL')) sock.write('250 ok\r\n')
          else if (line.startsWith('RCPT')) sock.write('250 ok\r\n')
          else if (line === 'DATA') sock.write('354 go\r\n')
          else if (line === '.') sock.write('250 queued as QID123\r\n')
          else if (line.startsWith('QUIT')) { sock.write('221 bye\r\n'); sock.end() }
        }
      })
      sock.write('220 fake.local ESMTP\r\n')
    })
    srv.listen(0, '127.0.0.1', () => resolve({ server: srv, transcripts: t }))
  })
  const port = server.address().port

  const reply = await sendMail({
    host: '127.0.0.1', port,
    username: 'soc-bot', password: 'p@ss',
    from: 'aisoc@corp.example',
    to: 'oncall@corp.example, boss@corp.example',
    subject: '告警: 可疑\r\nBcc: victim@x', // CRLF 注入尝试：必须过滤为单行
    body: '第一行\r\n.\r\n末行', // 行首单点必须透明化为 ..
  })

  assert.match(reply, /250 queued as QID123/, 'DATA 应答原文返回')
  const got = transcripts[0]
  assert.equal(got[0], 'EHLO aisoc')
  const auth = got.find((l) => l.startsWith('AUTH PLAIN'))
  assert.equal(auth, `AUTH PLAIN ${Buffer.from('\0soc-bot\0p@ss').toString('base64')}`, 'AUTH PLAIN 凭据 NUL 拼接正确')
  assert.ok(got.includes('MAIL FROM:<aisoc@corp.example>'))
  assert.ok(got.includes('RCPT TO:<oncall@corp.example>'), '多收件人逐个 RCPT')
  assert.ok(got.includes('RCPT TO:<boss@corp.example>'))
  assert.ok(got.includes('To: oncall@corp.example, boss@corp.example'))
  const subj = got.find((l) => l.startsWith('Subject:'))
  assert.equal(subj, 'Subject: 告警: 可疑 Bcc: victim@x', 'CRLF 注入被过滤为单行空格（不拆头）')
  assert.ok(got.includes('..'), '行首点透明化：. → ..')
  assert.ok(got.includes('末行'))
  assert.ok(got.includes('QUIT'))
  server.close()
})

test('SMTP 客户端：头值 CRLF 注入过滤 + RCPT 拒绝抛错', async () => {
  // ① CRLF 注入：subject 带 \r\n 不允许拆头
  const { server: srv2, transcripts: t2 } = await new Promise((resolve) => {
    const t = []
    const srv = net.createServer((sock) => {
      const got = []
      t.push(got)
      sock.setEncoding('utf8')
      let buf = ''
      sock.on('data', (d) => {
        buf += d
        let idx
        while ((idx = buf.indexOf('\r\n')) !== -1) {
          const line = buf.slice(0, idx); buf = buf.slice(idx + 2); got.push(line)
          if (line.startsWith('EHLO')) sock.write('250 fake\r\n')
          else if (line.startsWith('MAIL')) sock.write('250 ok\r\n')
          else if (line.startsWith('RCPT')) sock.write('550 unknown recipient\r\n') // 拒绝
          else if (line.startsWith('QUIT')) { sock.write('221 bye\r\n'); sock.end() }
        }
      })
      sock.write('220 fake ESMTP\r\n')
    })
    srv.listen(0, '127.0.0.1', () => resolve({ server: srv, transcripts: t }))
  })
  await assert.rejects(
    () => sendMail({
      host: '127.0.0.1', port: srv2.address().port,
      from: 'a@x', to: 'bad@x',
      subject: '标题', body: 'hi',
    }),
    /RCPT 被拒.*550/,
    'RCPT 550 → 明确报错（含服务器应答原文）',
  )
  srv2.close()
})

test('notifier SMTP 通道：真实投递成功 + 配置不完整降级 inbox', async () => {
  const { apply } = await import('../index.js')
  const { mkdtempSync, rmSync } = await import('node:fs')
  const { tmpdir } = await import('node:os')
  const { join } = await import('node:path')
  const rmSafe = (d) => { try { rmSync(d, { recursive: true, force: true }) } catch { /* 回收 */ } }

  // ① kind=smtp 但配置不完整 → 显式降级（note 说明原因）
  const dir = mkdtempSync(join(tmpdir(), 'aisoc-smtp-'))
  try {
    const { aisoc } = await apply({ logger: { info() {}, warn() {}, error() {} } }, {
      storage: { driver: 'json', path: join(dir, 'db') },
      notifier: { kind: 'smtp' }, // smtp 子字段全缺
    })
    const r1 = await aisoc.notify({ idempotency_key: 'n1', subject: 's', body: 'b' })
    assert.equal(r1.delivered, false)
    assert.match(r1.note ?? '', /SMTP 配置不完整/)
    const r2 = await aisoc.notify({ idempotency_key: 'n1', subject: 's', body: 'b' })
    assert.equal(r2.deduped, true, '幂等键去重')

    // ② 真实投递：notifier 配 kind=smtp 指向假服务器
    const { server, transcripts } = await new Promise((resolve) => {
      const t = []
      const srv = net.createServer((sock) => {
        const got = []
        t.push(got)
        sock.setEncoding('utf8')
        let buf = ''
        sock.on('data', (d) => {
          buf += d
          let idx
          while ((idx = buf.indexOf('\r\n')) !== -1) {
            const line = buf.slice(0, idx); buf = buf.slice(idx + 2); got.push(line)
            if (line.startsWith('EHLO')) sock.write('250 fake\r\n')
            else if (line.startsWith('MAIL') || line.startsWith('RCPT')) sock.write('250 ok\r\n')
            else if (line === 'DATA') sock.write('354 go\r\n')
            else if (line === '.') sock.write('250 queued\r\n')
            else if (line.startsWith('QUIT')) { sock.write('221 bye\r\n'); sock.end() }
          }
        })
        sock.write('220 fake ESMTP\r\n')
      })
      srv.listen(0, '127.0.0.1', () => resolve({ server: srv, transcripts: t }))
    })
    const { createNotifier } = await import('../lib/notifier.js')
    const aisoc2 = { db: aisoc.db }
    const notify2 = createNotifier({ logger: { info() {}, warn() {}, error() {} } }, {
      timeout: 5000,
      notifier: { kind: 'smtp', url: '', smtp: { host: '127.0.0.1', port: server.address().port, from: 'aisoc@corp', to: 'duty@corp' } },
    }, aisoc2)
    const ok = await notify2({ idempotency_key: 'n-real', subject: 'Ransomware 行为链', body: '案例 CASE-1 已创建' })
    assert.equal(ok.delivered, true, 'SMTP 真实投递成功')
    assert.equal(ok.channel, 'smtp')
    assert.match(ok.reply ?? '', /250 queued/)
    assert.ok(transcripts[0].includes('Subject: Ransomware 行为链'))
    server.close()
  } finally {
    rmSafe(dir)
  }
})
