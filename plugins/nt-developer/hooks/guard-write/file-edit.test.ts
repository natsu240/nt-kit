import type { On } from 'claude-code'
import { describe, expect, test, type Engine } from 'claude-code/testing'
import { isFrontendFile } from '../shell/frontend-files'
import { ran, stubEngine } from '../testing'
import { laravelMigrationDenial } from './place'

type Answers = {
  files?: Record<string, string>
  dirs?: Record<string, string[]>
  git?: (args: string) => string | undefined
  gh?: (args: string) => string | undefined
  agents?: { id: string; type: string }[]
  env?: Record<string, string>
  ask?: { answer: string | undefined; asked: string[] }
}

/** ファイル・git・gh・ツールの実行に答える。git・gh は引数をつないだ文字列で答え、undefined なら失敗にする。ask を渡すと確認画面の質問を積み、answer で答える（undefined なら閉じる）。 */
function editEngine(on: On, answers: Answers = {}) {
  stubEngine(on)
  on('env.get', ($, e) => ({ value: e.name === 'HOME' ? '/home/u' : answers.env?.[e.name] }))
  on('session.cwd', () => ({ value: '/repo' }))
  on('fs.stat', ($, e) => (e.path === '/repo' || e.path.startsWith('/repo/src') ? { value: { kind: 'dir', size: 0, mtimeMs: 0, isLink: false } } : { deny: 'ENOENT' }))
  on('fs.exists', ($, e) => ({ value: Object.keys(answers.files ?? {}).some(suffix => e.path.endsWith(suffix)) }))
  on('fs.read', ($, e) => {
    const text = Object.entries(answers.files ?? {}).find(([suffix]) => e.path.endsWith(suffix))?.[1]
    return text === undefined ? { deny: 'ENOENT' } : { value: text }
  })
  on('fs.list', ($, e) => {
    const names = answers.dirs?.[e.path]
    return names === undefined ? { deny: 'ENOENT' } : { value: names.map(name => ({ name, kind: 'dir' })) as never }
  })
  on('agent.list', () => ({ value: (answers.agents ?? []) as never }))
  on('process.run', ($, e) => {
    const [cmd, ...rest] = e.argv
    const args = cmd === 'git' ? rest.slice(2).join(' ') : rest.join(' ')
    const out = cmd === 'git' ? answers.git?.(args) : cmd === 'gh' ? answers.gh?.(args) : undefined
    return out === undefined ? ran('', 1) : ran(out)
  })
  on('tool.call', ($, e) => {
    const call = e as { tool: string; questions?: { question: string }[] }
    if (call.tool !== 'AskUserQuestion' || answers.ask === undefined) return { result: '' } as never
    const question = call.questions?.[0]?.question ?? ''
    answers.ask.asked.push(question)
    if (answers.ask.answer === undefined) return { deny: '閉じた' } as never

    return { result: { questions: call.questions, answers: { [question]: answers.ask.answer } } } as never
  })
}

async function write($: Engine, file_path: string, content: string, extra: Record<string, unknown> = {}): Promise<string | undefined> {
  return (await $.tool.call({ tool: 'Write', file_path, content, ...extra } as never)).deny
}

async function edit($: Engine, file_path: string, old_string: string, new_string: string): Promise<string | undefined> {
  return (await $.tool.call({ tool: 'Edit', file_path, old_string, new_string } as never)).deny
}

const skill = ($: Engine, name: string) => $.tool.call({ tool: 'Skill', skill: name } as never)

describe('書き込み先', () => {
  test('作業ディレクトリの下のドット始まりのファイルへの書き込みは止めない', async ($, on) => {
    editEngine(on)
    for (const skillName of ['code-style', 'code-style-baseline']) await skill($, skillName)
    expect(await write($, '/repo/.dump.ts', 'x')).toBeUndefined()
    expect((await $.tool.call({ tool: 'Bash', command: 'git diff > .tmp.diff' } as never)).deny).toBeUndefined()
  })

  test('Laravel の migration は fixtures 以外で止める', () => {
    expect(laravelMigrationDenial('app/database/migrations/2026_01_01_000001_x.php')).toContain('make:migration')
    expect(laravelMigrationDenial('tests/fixtures/database/migrations/x.php')).toBeUndefined()
  })

  const mainCheckout = (a: string) => (a.includes('--git-common-dir') || a.includes('--git-dir') ? '/code/x/.git\n' : a.includes('symbolic-ref') ? 'main\n' : undefined)

  test('本体のチェックアウトでの書き換えは claude.local.json の worktree.enforce が true のリポジトリだけ止める', async ($, on) => {
    editEngine(on, { git: mainCheckout, files: { '/code/x/claude.local.json': '{"worktree":{"enforce":true}}' } })
    expect(await write($, '/repo/src/a.md', 'x')).toContain('x はファイルを変更する作業を必ずワークツリーで行う運用')
  })

  test('本体のチェックアウトでも、リモートのブランチを消すだけの push は止めず、ほかの push は止める', async ($, on) => {
    editEngine(on, { git: mainCheckout, files: { '/code/x/claude.local.json': '{"worktree":{"enforce":true}}' } })
    const deny = async (command: string) => (await $.tool.call({ tool: 'Bash', command } as never)).deny
    for (const command of ['git push origin --delete x', 'git push -d origin x', 'git push origin :x']) expect(await deny(command)).toBeUndefined()
    for (const command of ['git push', 'git push origin main', 'git push origin --delete x && git commit -m y']) {
      expect(await deny(command)).toContain('x はファイルを変更する作業を必ずワークツリーで行う運用')
    }
  })

  test('worktree.enforce を書いていない本体のチェックアウトでの書き換えは止めない', async ($, on) => {
    editEngine(on, { git: mainCheckout, files: { '/code/x/claude.local.json': '{"worktree":{"baseBranch":"main"}}' } })
    expect(await write($, '/repo/src/a.md', 'x')).toBeUndefined()
  })

  test('別リポジトリを --repo・-R で指定した gh の書き込みは、確認画面も出さずに通す', async ($, on) => {
    const ask = { answer: undefined, asked: [] as string[] }
    editEngine(on, {
      git: a => (a.includes('--git-common-dir') ? (a.startsWith('rev-parse') ? '/repo/.git\n' : undefined) : a.includes('get-url') ? 'git@github.com:me/self.git\n' : undefined),
      ask,
    })
    for (const command of ['gh issue comment 1 --repo other/x --body y', 'gh issue edit 1 -R other/x --title t', 'gh issue create -R other/x --title t --body y', 'gh pr close 1 -R other/x']) {
      expect((await $.tool.call({ tool: 'Bash', command } as never)).deny).toBeUndefined()
    }

    expect(ask.asked).toEqual([])
  })
})

const RULES_REPO = {
  files: { '/repo/.claude/skills/rules-common/SKILL.md': '---\nname: rules-common\ndescription: 編集・レビューする前に起動する。\n---\n# 共通ルール\n' },
  dirs: { '/repo/.claude/skills': ['rules-common'] },
}

describe('code-style', () => {
  test('未起動なら規約の本文を載せて止め、起動済みとして積むので2回目は通す', async ($, on) => {
    editEngine(on, { files: { '/skills/code-style/SKILL.md': '---\nname: code-style\n---\n# コード共通の規約\n' } })
    const first = await write($, '/repo/src/a.php', '<?php')
    expect(first).toContain('# コード共通の規約')
    expect(await write($, '/repo/src/a.php', '<?php')).toBeUndefined()
    expect(await write($, '/repo/src/a.md', 'x')).toBeUndefined()
  })

  test('rules skill の無いリポジトリでは code-style-baseline も求める', async ($, on) => {
    editEngine(on, {
      git: a => (a.includes('--show-toplevel') ? '/repo\n' : undefined),
      files: { '/skills/code-style-baseline/SKILL.md': '---\nname: code-style-baseline\n---\n# コードの書き方の最低限\n' },
    })
    await skill($, 'code-style')
    expect(await write($, '/repo/src/a.ts', 'x')).toContain('# コードの書き方の最低限')
  })

  test('rules skill のあるリポジトリでは code-style だけで書ける', async ($, on) => {
    editEngine(on, { git: a => (a.includes('--show-toplevel') ? '/repo\n' : undefined), ...RULES_REPO })
    await skill($, 'code-style')
    expect(await write($, '/repo/src/a.ts', 'x')).toBeUndefined()
  })

  test('Vue・React・CSS の編集では code-style-frontend を求め、ただの .ts では求めない', async ($, on) => {
    editEngine(on, {
      git: a => (a.includes('--show-toplevel') ? '/repo\n' : undefined),
      files: { ...RULES_REPO.files, '/skills/code-style-frontend/SKILL.md': '---\nname: code-style-frontend\n---\n# フロントエンドの規約\n' },
      dirs: RULES_REPO.dirs,
    })
    await skill($, 'code-style')
    expect(await write($, '/repo/src/a.ts', 'x')).toBeUndefined()
    expect(await write($, '/repo/src/A.tsx', 'x')).toContain('# フロントエンドの規約')
    expect(await write($, '/repo/src/A.tsx', 'x')).toBeUndefined()
    expect(['A.vue', 'A.tsx', 'A.jsx', 'a.css', 'a.scss', 'a.ts', 'a.js'].filter(isFrontendFile)).toEqual(['A.vue', 'A.tsx', 'A.jsx', 'a.css', 'a.scss'])
  })
})

describe('コメント', () => {
  async function ready($: Engine) {
    await skill($, 'code-style')
    await skill($, 'code-style-baseline')
  }

  test('claude.local.json の extraPatterns に当たるコメントは止める', async ($, on) => {
    const git = (a: string) => (a.includes('--show-toplevel') ? '/repo\n' : a.includes('--git-common-dir') ? '/repo/.git\n' : undefined)
    editEngine(on, { git, files: { ...RULES_REPO.files, '/repo/claude.local.json': '{"commentGuard":{"extraPatterns":["V-[0-9]+"]}}' }, dirs: RULES_REPO.dirs })
    await ready($)
    expect(await edit($, '/repo/src/a.ts', 'x', '// V-123 の仕様')).toContain('extraPatterns')
    expect(await edit($, '/repo/src/a.ts', 'x', '// ABC-123 の対応\n// 二行目の説明。')).toBeUndefined()
  })

  test('extraPatterns が無ければ、2行のコメントもチケット番号も止めない', async ($, on) => {
    editEngine(on)
    await ready($)
    expect(await edit($, '/repo/src/a.ts', 'x', '// ABC-123 の対応')).toBeUndefined()
    expect(await edit($, '/repo/src/b.ts', 'x', '// 一行目の説明。\n// 二行目の説明。')).toBeUndefined()
  })
})
