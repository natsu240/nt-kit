import type { On } from 'claude-code'
import { describe, expect, test } from 'claude-code/testing'
import { memoryFs, ran, stubEngine } from '../testing'
import { isSpacingTarget, spacingNotice } from './spacing'

const AFTER_BLOCK = 'function f(x) {\n  if (x) {\n    g()\n  }\n  h()\n}\n'
const SPACED = AFTER_BLOCK.replace('  }\n', '  }\n\n')
const BEFORE_RETURN = 'function f() {\n  const a = 1\n  const b = 2\n  return a + b\n}\n'
const CLOSE_GAP = { old_string: '  }\n\n  h()', new_string: '  }\n  h()' }

/** 新しいファイルに全文を書いたときの知らせ。 */
const written = (path: string, text: string) => spacingNotice(path, '', [{ old_string: '', new_string: text }])

describe('空行が無い境目の判定', () => {
  test('ブロックが閉じた直後に文が続く行を知らせる', () => {
    const notice = written('/repo/src/a.ts', AFTER_BLOCK)
    expect(notice).toContain('a.ts に、空行が無い境目が 1 箇所ある')
    expect(notice).toContain('- 5行目: ブロックが閉じた直後に次の文が続く')
  })

  test('2文以上の後の return を知らせ、直前がコメントならその上の行で判定する', () => {
    expect(written('/repo/src/a.php', BEFORE_RETURN)).toContain('- 4行目: return の前に空行が無い')
    expect(written('/repo/src/a.ts', BEFORE_RETURN.replace('  return', '  // 合計\n  return'))).toContain('- 5行目: return の前に空行が無い')
    expect(written('/repo/src/a.ts', BEFORE_RETURN.replace('  return', '\n  // 合計\n  return'))).toBeUndefined()
  })

  test('ブロックの直後の return は1件として知らせる', () => {
    const notice = written('/repo/src/a.ts', 'function f(x) {\n  const a = 1\n  if (x) {\n    g()\n  }\n  return a\n}\n')
    expect(notice).toContain('1 箇所ある')
    expect(notice).toContain('- 6行目: ブロックが閉じた直後に次の文が続く')
  })

  test('前の行から続く行・空行で区切った行は知らせない', () => {
    for (const text of [
      'if (x) {\n  a()\n} else {\n  b()\n}\n',
      'if (x) {\n  a()\n}\nelse {\n  b()\n}\n',
      'try {\n  a()\n}\ncatch (e) {\n  b()\n}\n',
      'foo(() => {\n  a()\n})\n',
      'foo(\n  {\n    a: 1,\n  }\n)\n',
      'const p = x\n  .then(() => {\n    a()\n  }\n  )\n  .catch(b)\n',
      'switch (x) {\n  case 1: {\n    a()\n  }\n  default:\n    b()\n}\n',
      SPACED,
    ]) {
      expect([text, written('/repo/src/a.ts', text)]).toEqual([text, undefined])
    }
  })

  test('ブロックの最初の return・1文だけの後の return・空行の後の return は知らせない', () => {
    for (const text of [
      'function f() {\n  return 1\n}\n',
      'function f() {\n  const a = 1\n  return a\n}\n',
      'function f() {\n  const a = g(\n    1,\n  )\n  return a\n}\n',
      'function f(x) {\n  const a = 1\n  const b = 2\n  if (x) return a\n\n  return b\n}\n',
      BEFORE_RETURN.replace('  return', '\n  return'),
    ]) {
      expect([text, written('/repo/src/a.ts', text)]).toEqual([text, undefined])
    }
  })

  test('境目の2行とも書いたときだけ知らせ、置き換える前の本文にあった境目は知らせない', () => {
    expect(spacingNotice('/repo/src/a.ts', AFTER_BLOCK.replace('h()', 'i()'), [{ old_string: '  i()', new_string: '  h()' }])).toBeUndefined()
    expect(spacingNotice('/repo/src/a.ts', AFTER_BLOCK.replace('g()', 'i()'), [{ old_string: '    i()\n  }\n  h()', new_string: '    g()\n  }\n  h()' }])).toBeUndefined()
    expect(spacingNotice('/repo/src/a.ts', SPACED, [CLOSE_GAP])).toContain('- 5行目')
  })

  test('置き換えた範囲の外に同じ2行が前からあっても、書いた行の境目だけを知らせる', () => {
    const notice = spacingNotice('/repo/src/a.ts', `${AFTER_BLOCK}\nfunction k() {\n}\n`, [{ old_string: 'function k() {\n}', new_string: 'function k(x) {\n  if (x) {\n    g()\n  }\n  h()\n}' }])
    expect(notice).toContain('1 箇所ある')
    expect(notice).toContain('- 12行目')
    expect(notice).not.toContain('- 5行目')
  })

  test('ファイル全体を書き直したときは、元の本文より増えた境目を知らせる', () => {
    const twice = `${AFTER_BLOCK}\n${AFTER_BLOCK.replace('f(x)', 'k(x)')}`
    expect(spacingNotice('/repo/src/a.ts', AFTER_BLOCK, [{ old_string: AFTER_BLOCK, new_string: twice }])).toContain('1 箇所ある')
    expect(spacingNotice('/repo/src/a.ts', AFTER_BLOCK, [{ old_string: AFTER_BLOCK, new_string: AFTER_BLOCK }])).toBeUndefined()
  })

  test('続けて当てた置き換えと replace_all を当てた後の行番号で知らせる', () => {
    expect(spacingNotice('/repo/src/a.ts', `a()\n\n${SPACED}`, [CLOSE_GAP, { old_string: 'a()', new_string: 'a()\nb()\nc()' }])).toContain('- 9行目')
    const all = spacingNotice('/repo/src/a.ts', `${SPACED}\n${SPACED}`, [{ ...CLOSE_GAP, replace_all: true }])
    expect(all).toContain('2 箇所ある')
    expect(all).toContain('- 5行目')
    expect(all).toContain('- 12行目')
  })

  test('.vue は <script> の中だけを見る', () => {
    const vue = `<template>\n  <p>x</p>\n</template>\n<script setup lang="ts">\n${AFTER_BLOCK}</script>\n<style>\n.a {\n  color: red;\n}\n.b {\n  color: blue;\n}\n</style>\n`
    const notice = written('/repo/src/A.vue', vue)
    expect(notice).toContain('1 箇所ある')
    expect(notice).toContain('- 9行目: ブロックが閉じた直後に次の文が続く')
  })

  test('Rust の match・Kotlin の when の分岐が続く行は知らせない', () => {
    const rust = 'match x {\n    A => {\n        a();\n    }\n    B => {\n        b();\n    }\n}\n'
    const kotlin = 'when (x) {\n    is A -> {\n        a()\n    }\n    else -> {\n        b()\n    }\n}\n'
    expect(written('/repo/src/a.rs', rust)).toBeUndefined()
    expect(written('/repo/src/a.kt', kotlin)).toBeUndefined()
    expect(written('/repo/src/a.rs', 'fn f() {\n    if x {\n        a();\n    }\n    b();\n}\n')).toContain('- 5行目')
  })

  test('対象の拡張子だけを見る', () => {
    for (const path of ['/r/a.php', '/r/a.tsx', '/r/a.mjs', '/r/a.go', '/r/a.java', '/r/a.swift', '/r/A.vue']) expect([path, isSpacingTarget(path)]).toEqual([path, true])
    for (const path of ['/r/a.py', '/r/a.css', '/r/a.json', '/r/a.md', '/r/a.sh']) {
      expect([path, isSpacingTarget(path)]).toEqual([path, false])
      expect([path, written(path, AFTER_BLOCK)]).toEqual([path, undefined])
    }
  })

  test('10件までを並べ、超えた分は件数だけ出す', () => {
    const notice = written('/repo/src/a.ts', Array.from({ length: 12 }, (_, i) => `if (x${i}) {\n  a()\n}\nb${i}()\n`).join('\n')) ?? ''
    expect(notice).toContain('12 箇所ある')
    expect(notice.split('\n').filter(line => line.startsWith('- '))).toHaveLength(10)
    expect(notice).toContain('ほか 2 箇所')
    expect(written('/repo/src/a.ts', AFTER_BLOCK)).not.toContain('ほか')
  })
})

describe('書き込みの結果への知らせ', () => {
  type Input = { tool: string; file_path?: string; content?: string; old_string?: string; new_string?: string }

  /** files の中身でファイルと git に答え、Write・Edit が書いた本文を files に反映する。 */
  function writeEngine(on: On, cwd: string, files: Map<string, string>) {
    stubEngine(on)
    on('env.get', ($, e) => ({ value: e.name === 'HOME' ? '/home/u' : undefined }))
    on('session.cwd', () => ({ value: cwd }))
    memoryFs(on, files)
    on('agent.list', () => ({ value: [] as never }))
    on('process.run', ($, e) => (e.argv.includes('--show-toplevel') ? ran('/repo\n') : ran('', 1)))
    on('tool.call', ($, e) => {
      const input = e as unknown as Input
      const path = input.file_path ?? ''
      if (input.tool === 'Write') files.set(path, input.content ?? '')
      if (input.tool === 'Edit') files.set(path, (files.get(path) ?? '').replace(input.old_string ?? '', input.new_string ?? ''))

      return { result: {} } as never
    })
  }

  const RULES_SKILL = ['/repo/.claude/skills/rules-common/SKILL.md', '---\nname: rules-common\ndescription: 編集・レビューする前に起動する。\n---\n# 共通ルール\n'] as const

  test('Write・Edit は拒否せず、今回書いた境目だけを結果に足す', async ($, on) => {
    writeEngine(on, '/repo', new Map([RULES_SKILL, ['/repo/src/b.ts', BEFORE_RETURN]]))
    for (const name of ['implement', 'code-style']) await $.tool.call({ tool: 'Skill', skill: name } as never)

    const created = await $.tool.call({ tool: 'Write', file_path: '/repo/src/a.ts', content: AFTER_BLOCK })
    expect(created.deny).toBeUndefined()
    expect(created.context?.join('\n')).toContain('- 5行目: ブロックが閉じた直後に次の文が続く')

    const edited = await $.tool.call({ tool: 'Edit', file_path: '/repo/src/b.ts', old_string: 'function f() {', new_string: 'function g(x) {\n  if (x) {\n    h()\n  }\n  i()\n}\n\nfunction f() {' })
    expect(edited.deny).toBeUndefined()
    expect(edited.context?.join('\n')).toContain('b.ts に、空行が無い境目が 1 箇所ある')
    expect(edited.context?.join('\n')).toContain('- 5行目: ブロックが閉じた直後に次の文が続く')

    const clean = await $.tool.call({ tool: 'Write', file_path: '/repo/src/c.ts', content: SPACED })
    expect([clean.deny, clean.context]).toEqual([undefined, undefined])
  })

  test('スクラッチパッドへの書き込みには足さない', async ($, on) => {
    writeEngine(on, '/tmp', new Map())
    await $.tool.call({ tool: 'Skill', skill: 'implement' } as never)
    const result = await $.tool.call({ tool: 'Write', file_path: '/tmp/a.ts', content: AFTER_BLOCK })
    expect([result.deny, result.context]).toEqual([undefined, undefined])
  })
})
