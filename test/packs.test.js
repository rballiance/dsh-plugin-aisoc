/**
 * v8 内容包（gap 分析 P1）：内置规则包/假设包装载、溯源字段、overlay 保留、坏文件不阻塞启动、假设包执行。
 */
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { apply } from '../index.js'

function rmSafe(dir) {
  try { rmSync(dir, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 }) } catch { /* 回收 */ }
}
function quietCtx() {
  const lines = []
  return { logger: { info: (...a) => lines.push(a), warn() {}, error() {} }, lines }
}
function tempConfig(dir, extra = {}) {
  return { storage: { driver: 'json', path: join(dir, 'db') }, ...extra }
}

test('内置内容包：3 包 44 规则装载、pack/ref 溯源入库、假设包 12 个', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'aisoc-packs-'))
  try {
    const { aisoc, dispose } = await apply(quietCtx(), tempConfig(dir))
    // 8 starter + 44 pack 规则（ransomware-core 14 + credential-access 15 + cloud-exfiltration 15）
    assert.equal(aisoc.db.count('detection_rules'), 52)
    const packed = aisoc.db.where('detection_rules', (r) => r.pack)
    assert.ok(packed.length >= 44, `包规则 ≥44（实际 ${packed.length}）`)
    assert.ok(packed.every((r) => r.ref && r.ref.startsWith('AiSOC-23.6.0/')), 'ref 指向原版规则路径')
    const packNames = new Set(packed.map((r) => r.pack))
    assert.deepEqual([...packNames].sort(), ['cloud-exfiltration', 'credential-access', 'ransomware-core'])
    // 序列规则可从包导入
    const seq = packed.find((r) => r.id === 'R-EXFIL-ARCHIVE-THEN-EGRESS')
    assert.ok(seq.match.sequence, '包内序列规则结构完整')

    const packs = aisoc.hunt.listHuntPacks()
    assert.equal(packs.length, 12, '内置假设包 12 个')
    assert.ok(packs.every((p) => p.hypothesis), '每个假设包带假设')
    const packAudit = aisoc.db.where('audit_log', (a) => a.action === 'rules.pack_load')
    assert.equal(packAudit.length, 3, '每包一条装载审计')
    dispose()
  } finally { rmSafe(dir) }
})

test('假设包执行：runHuntPack 按包声明运行并留痕；未知包诚实 NOT_FOUND', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'aisoc-packs2-'))
  try {
    const { aisoc, dispose } = await apply(quietCtx(), tempConfig(dir))
    const r = aisoc.hunt.runHuntPack('HNT-CRED-STUFFING-WAVE')
    assert.equal(r.pack.id, 'HNT-CRED-STUFFING-WAVE')
    assert.ok(r.pack.hypothesis.includes('撞库'))
    assert.ok(Array.isArray(r.sample))
    const huntRow = aisoc.db.all('hunts').find((h) => h.trigger === 'pack:HNT-CRED-STUFFING-WAVE')
    assert.ok(huntRow, '按包执行留痕 hunts 表')
    assert.throws(() => aisoc.hunt.runHuntPack('HNT-NOPE'), /假设包不存在/)
    dispose()
  } finally { rmSafe(dir) }
})

test('坏文件不阻塞启动：rules_dir 与 packs_dir 中坏 JSON 被跳过', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'aisoc-packs3-'))
  const userDir = join(dir, 'user-rules')
  const userHunts = join(dir, 'user-hunts')
  mkdirSync(userDir, { recursive: true })
  mkdirSync(userHunts, { recursive: true })
  writeFileSync(join(userDir, 'bad.json'), '{ not json', 'utf8')
  writeFileSync(join(userDir, 'good.json'), JSON.stringify({
    rules: [{ id: 'R-USER-CUSTOM', name: '自定义', description: '', severity: 'low', tactic: 'discovery', technique: null, match: { action: 'user.list' } }],
  }), 'utf8')
  writeFileSync(join(userHunts, 'bad.json'), '[[[')
  try {
    const { aisoc, dispose } = await apply(quietCtx(), tempConfig(dir, {
      detect: { rules_dir: userDir },
      hunt: { packs_dir: userHunts },
    }))
    assert.ok(aisoc.detect.listRules().some((r) => r.id === 'R-USER-CUSTOM'), '好规则照常装载')
    assert.equal(aisoc.hunt.listHuntPacks().length, 12, '坏假设包文件跳过，内置 12 包不受影响')
    dispose()
  } finally { rmSafe(dir) }
})

test('builtin_packs=false：仅 starter 集；重启 overlay 保留', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'aisoc-packs4-'))
  try {
    const ctx = quietCtx()
    // rules_dir 指向不存在的目录：排除「CWD=插件根目录时 rules_dir 恰好又扫到内置包」的干扰
    const cfg = tempConfig(dir, { detect: { builtin_packs: false, rules_dir: join(dir, 'no-user-rules') } })
    const first = await apply(ctx, cfg)
    assert.equal(first.aisoc.db.count('detection_rules'), 8, '关闭内置包：只有 starter')
    // 关闭一条 starter 后重启（新 apply）→ overlay 保留
    first.aisoc.detect.toggleRule('R-NET-KNOWN-C2', false, '噪音测试')
    first.dispose()
    const second = await apply(quietCtx(), cfg)
    const rule = second.aisoc.detect.listRules().find((r) => r.id === 'R-NET-KNOWN-C2')
    assert.equal(rule.enabled, 0, '重启后 overlay 保留（幂等播种不覆盖禁用状态）')
    second.dispose()
  } finally { rmSafe(dir) }
})
