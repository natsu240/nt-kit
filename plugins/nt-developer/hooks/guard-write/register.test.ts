import { describe, expect, test } from 'claude-code/testing'
import { stubEngine } from '../testing'
import { rewriteNumberRefs } from './number-ref'
import { backupCommandDenial, backupFileDenial, isHarnessMarkdown, projectsCommandDenial, projectsWriteDenial, tempFileDenial } from './rules'

const HOME = '/home/u'

describe('一時的な名前のファイル', () => {
  test('一時的な名前を止める', () => {
    for (const path of ['/r/tmp-x.sh', '/r/test_foo.ts', '/r/scratch.md', '/r/_notes.md', '/r/debug-log.txt']) {
      expect([path, tempFileDenial(path) !== undefined]).toEqual([path, true])
    }
  })

  test('テストの置き場・言語が名前を決めるファイル・普通の名前は止めない', () => {
    for (const path of ['/r/tests/tmp-x.sh', '/r/spec/fixtures/sample.json', '/r/pkg/__init__.py', '/r/test_foo.py', '/r/pages/_app.tsx', '/r/css/_vars.scss', '/r/src/latest.ts']) {
      expect([path, tempFileDenial(path)]).toEqual([path, undefined])
    }
  })

  test('Write ツールで止める', async ($, on) => {
    stubEngine(on)
    on('env.get', () => ({ value: HOME }))
    on('tool.call', () => ({ result: {} }) as never)
    const result = await $.tool.call({ tool: 'Write', file_path: '/r/tmp-x.sh', content: 'x' })
    expect(result.deny).toContain('一時的')
  })
})

describe('~/.claude/projects/ への書き込み', () => {
  test('配下のパスを止める', () => {
    for (const path of [`${HOME}/.claude/projects/x/memory/a.md`, '~/.claude/projects/x/a.md', '$HOME/.claude/projects/a.md']) {
      expect([path, projectsWriteDenial(path, HOME) !== undefined]).toEqual([path, true])
    }
  })

  test('配下でないパスは止めない', () => {
    for (const path of [`${HOME}/.claude/CLAUDE.md`, `${HOME}/.claude/projects`, '/r/.claude/projects/a.md', `${HOME}/code/projects/a.md`]) {
      expect([path, projectsWriteDenial(path, HOME)]).toEqual([path, undefined])
    }
  })

  test('Bash で書き込むものを止める', () => {
    for (const command of ['echo x > ~/.claude/projects/x/a.md', 'cp a.md ~/.claude/projects/x/', `mv a ${HOME}/.claude/projects/x/b`, 'echo x | tee -a ~/.claude/projects/x/a.md', 'echo x > $HOME/.claude/projects/x/a.md']) {
      expect([command, projectsCommandDenial(command, HOME) !== undefined]).toEqual([command, true])
    }
  })

  test('Bash で読むだけのものは止めない', () => {
    for (const command of ['ls ~/.claude/projects/x', 'cat ~/.claude/projects/x/a.jsonl > /tmp/a', 'cp ~/.claude/projects/x/a.jsonl /tmp/a', 'find ~/.claude/projects -name "*.jsonl"']) {
      expect([command, projectsCommandDenial(command, HOME)]).toEqual([command, undefined])
    }
  })

  test('Edit ツールで止める', async ($, on) => {
    stubEngine(on)
    on('env.get', () => ({ value: HOME }))
    on('tool.call', () => ({ result: {} }) as never)
    const result = await $.tool.call({ tool: 'Edit', file_path: `${HOME}/.claude/projects/x/a.md`, old_string: 'a', new_string: 'b' })
    expect(result.deny).toContain('projects')
  })
})

describe('バックアップファイル', () => {
  test('バックアップの名前を止める', () => {
    for (const path of ['/r/a.php.bak', '/r/a.bak.20261019', '/r/config.backup', '/r/a.ts.orig', '/r/notes.md~']) {
      expect([path, backupFileDenial(path) !== undefined]).toEqual([path, true])
    }
  })

  test('似ているだけの名前は止めない', () => {
    for (const path of ['/r/bakery.ts', '/r/backup-policy.md', '/r/origin.ts', '/r/orig/a.ts', '/r/src/Backup.php']) {
      expect([path, backupFileDenial(path)]).toEqual([path, undefined])
    }
  })

  test('Bash で作るものを止める', () => {
    for (const command of ['cp a.php a.php.bak', 'mv config.json config.json.orig', 'sed -i.bak s/a/b/ f.txt', 'cat a > a.bak', 'git add . && cp -r src src.backup']) {
      expect([command, backupCommandDenial(command) !== undefined]).toEqual([command, true])
    }
  })

  test('Bash の普通の操作は止めない', () => {
    for (const command of ['cp a.php b.php', 'mv a.bak.php.txt.d/ x', 'sed -i s/a/b/ f.txt', "sed -i '' s/a/b/ f.txt", 'cp a ~', 'ls *.bak', 'rm a.bak', 'cat a.bak > b.txt']) {
      expect([command, backupCommandDenial(command)]).toEqual([command, undefined])
    }
  })

  test('Write ツールで止める', async ($, on) => {
    stubEngine(on)
    on('env.get', () => ({ value: HOME }))
    on('tool.call', () => ({ result: {} }) as never)
    const result = await $.tool.call({ tool: 'Write', file_path: '/r/a.php.bak', content: 'x' })
    expect(result.deny).toContain('バックアップ')
  })
})

describe('番号による参照', () => {
  const DOC = '# 手順\n\n## 手順1: 準備する\n\n## 手順2: **ビルドする**。成果物を作る\n\n1. 入口を読む\n2. 出口を書く\n'

  test('同じ文書の見出し・番号付き項目の名前に置き換える', () => {
    expect(rewriteNumberRefs('手順2で作ったものを使う', DOC).text).toBe('「ビルドする」で作ったものを使う')
    expect(rewriteNumberRefs('Step 1 の結果を見る', DOC).text).toBe('「準備する」の結果を見る')
    expect(rewriteNumberRefs('2番目の項目を飛ばす', '1. 入口を読む\n2. 出口を書く\n').text).toBe('「出口を書く」を飛ばす')
  })

  test('手順10 の見出しを手順1 と取り違えず、行頭の太字だけの文は参照として扱う', () => {
    const doc = '## 手順1: 準備\n\n## 手順10: 片付け\n'
    expect(rewriteNumberRefs('手順1で作る', doc).text).toBe('「準備」で作る')
    expect(rewriteNumberRefs('手順1で作る', '## 手順10: 片付け\n').unresolved).toEqual(['手順1'])
    expect(rewriteNumberRefs('**手順1で作ったものを使う**', doc).text).toBe('**「準備」で作ったものを使う**')
  })

  test('コードブロック・インラインコードの中は触らない', () => {
    for (const text of ['`手順6で` のように書くな', '```\nStep 2 の結果\n```', '```md\n手順9で止まる']) {
      expect([text, rewriteNumberRefs(text, DOC)]).toEqual([text, { text, fixes: [], unresolved: [] }])
    }
  })

  test('指す先が無い・複数あるなら置き換えずに残す', () => {
    expect(rewriteNumberRefs('手順6で止まる', DOC).unresolved).toEqual(['手順6'])
    expect(rewriteNumberRefs('2番目の項目を見る', '1. a\n2. b\n\n1. c\n2. d\n').unresolved).toEqual(['2番目の項目'])
  })

  test('項目自身のラベル・助詞の続かない数字・順番の数字は参照とみなさない', () => {
    for (const text of ['## 手順1 で準備する', '- [ ] Step 1: 準備する', '### Step 2: 書く', '配列の2番目の要素', 'ステップ数は 3', '手順3つ']) {
      expect([text, rewriteNumberRefs(text, DOC)]).toEqual([text, { text, fixes: [], unresolved: [] }])
    }
  })

  test('.md の Write は置き換えて書き、置き換えられなければ止め、.md 以外は見ない', async ($, on) => {
    stubEngine(on)
    on('env.get', () => ({ value: HOME }))
    on('session.cwd', () => ({ value: '/tmp' }))
    const written: string[] = []
    on('tool.call', ($, e) => {
      written.push(String((e as { content?: unknown }).content))
      return { result: {} } as never
    })
    await $.tool.call({ tool: 'Skill', skill: 'implement' } as never)
    await $.tool.call({ tool: 'Write', file_path: '/tmp/a.md', content: `${DOC}\n手順1の後に進め\n` })
    expect(written.at(-1)).toContain('「準備する」の後に進め')
    expect((await $.tool.call({ tool: 'Write', file_path: '/tmp/b.md', content: '手順9の後に進め\n' })).deny).toContain('手順9')
    expect((await $.tool.call({ tool: 'Write', file_path: '/tmp/c.ts', content: '// 手順9の後に進め\n' })).deny).toBeUndefined()
  })

  test('.md の Edit は書き込んだ後のファイルから指す先を探す', async ($, on) => {
    stubEngine(on)
    on('env.get', () => ({ value: HOME }))
    on('fs.read', () => ({ value: DOC }))
    const edits: string[] = []
    on('tool.call', ($, e) => {
      edits.push(String((e as { new_string?: unknown }).new_string))
      return { result: {} } as never
    })
    await $.tool.call({ tool: 'Edit', file_path: '/tmp/a.md', old_string: '1. 入口を読む', new_string: '1. 入口を読む（手順2の前）' })
    expect(edits.at(-1)).toBe('1. 入口を読む（「ビルドする」の前）。')
  })
})

describe('箇条書きの句点', () => {
  function writeEngine(on: Parameters<typeof stubEngine>[0], doc: string, written: Record<string, unknown>[]) {
    stubEngine(on)
    on('env.get', () => ({ value: HOME }))
    on('fs.read', () => ({ value: doc }))
    on('session.cwd', () => ({ value: '/tmp' }))
    on('tool.call', ($, e) => {
      written.push(e as unknown as Record<string, unknown>)
      return { result: {} } as never
    })
  }

  test('.md の Write は箇条書きの言い切った項目に句点を足す', async ($, on) => {
    const written: Record<string, unknown>[] = []
    writeEngine(on, '', written)
    await $.tool.call({ tool: 'Write', file_path: '/tmp/a.md', content: '- 列幅を直す\n- Notion の本文\n' })
    expect(written.at(-1)?.content).toBe('- 列幅を直す。\n- Notion の本文\n')
  })

  test('Edit の new_string が行の途中で終わるなら、その行には足さない', async ($, on) => {
    const written: Record<string, unknown>[] = []
    writeEngine(on, '- 列幅を直す前に確かめる\n', written)
    await $.tool.call({ tool: 'Edit', file_path: '/tmp/a.md', old_string: '- 列幅を直す', new_string: '- 列幅を広げる' })
    expect(written.at(-1)?.new_string).toBe('- 列幅を広げる')
    await $.tool.call({ tool: 'Edit', file_path: '/tmp/a.md', old_string: '前に確かめる', new_string: '前に確かめる\n- 句点を足す' })
    expect(written.at(-1)?.new_string).toBe('前に確かめる。\n- 句点を足す。')
  })

  test('Edit はファイルの中の位置で判定し、コードブロックの中・続きの行がある行・置き換え箇所で結果が違う replace_all には足さない', async ($, on) => {
    const written: Record<string, unknown>[] = []
    writeEngine(on, '```\n- サンプルを書く\n```\n- 一行目で終わらず\n  続きで言い切る\n- 文を直す\n説明: - 文を直す場合\n', written)
    for (const [oldString, newString, replaceAll] of [
      ['- サンプルを書く', '- サンプルを直す', false],
      ['- 一行目で終わらず', '- 一行目を直して', false],
      ['- 文を直す', '- 文を書く', true],
    ] as const) {
      await $.tool.call({ tool: 'Edit', file_path: '/tmp/a.md', old_string: oldString, new_string: newString, replace_all: replaceAll })
      expect(written.at(-1)?.new_string).toBe(newString)
    }
  })

  test('ハーネスの .md は触らない', () => {
    for (const path of ['/r/plugins/x/skills/plan/SKILL.md', '/r/plugins/x/references/a.md', '/r/.claude/rules/a.md', '/r/CLAUDE.md', '/r/CLAUDE.local.md', '/r/plugins/x/output-styles/ja.md']) {
      expect([path, isHarnessMarkdown(path)]).toEqual([path, true])
    }
    for (const path of ['/r/README.md', '/tmp/a.md', '/r/plans/計画中/x/plan.md']) {
      expect([path, isHarnessMarkdown(path)]).toEqual([path, false])
    }
  })
})

describe('伏せた印の書き戻し', () => {
  function stubWrite(on: Parameters<typeof stubEngine>[0], written: Record<string, unknown>[]) {
    stubEngine(on)
    on('env.get', () => ({ value: HOME }))
    on('fs.read', () => ({ value: 'KEY=old\n' }))
    on('session.cwd', () => ({ value: '/tmp' }))
    on('tool.call', ($, e) => {
      written.push(e as unknown as Record<string, unknown>)
      return { result: {} } as never
    })
  }

  test('印を含む Write・Edit・MultiEdit の1回目を止め、同じ書き込みの2回目は通す', async ($, on) => {
    const written: Record<string, unknown>[] = []
    stubWrite(on, written)
    for (const input of [
      { tool: 'Write', file_path: '/tmp/.env', content: 'KEY=[REDACTED]\n' },
      { tool: 'Edit', file_path: '/tmp/a.ts', old_string: 'old', new_string: '[REDACTED-PAT]' },
      { tool: 'MultiEdit', file_path: '/tmp/b.ts', edits: [{ old_string: 'old', new_string: 'token: [REDACTED:gh-token]' }] },
    ] as const) {
      expect([input.tool, (await $.tool.call(input as never)).deny]).toEqual([input.tool, expect.stringContaining('伏せた印')])
      expect([input.tool, (await $.tool.call(input as never)).deny]).toEqual([input.tool, undefined])
    }

    expect(written.length).toBe(3)
  })

  test('印を含まない書き込みは止めない', async ($, on) => {
    const written: Record<string, unknown>[] = []
    stubWrite(on, written)
    for (const input of [
      { tool: 'Write', file_path: '/tmp/.env', content: 'KEY=value\n' },
      { tool: 'Edit', file_path: '/tmp/a.ts', old_string: 'old', new_string: 'REDACTED' },
    ] as const) {
      expect([input.tool, (await $.tool.call(input as never)).deny]).toEqual([input.tool, undefined])
    }

    expect(written.length).toBe(2)
  })
})
