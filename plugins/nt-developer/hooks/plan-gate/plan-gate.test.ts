import type { On } from 'claude-code'
import { describe, expect, mock, test, type Engine } from 'claude-code/testing'
import { isFrontendFile } from '../shell/frontend-files'
import { ran, stubEngine } from '../testing'
import { decisionDenial, isIssuePlanWriteOnly, laravelMigrationDenial } from './rules'

const PLAN_OK = '## 決めたこと\n\n| 何 | 案 |\n|---|---|\n| a | b |\n\n確認テスト: 合格（2026-10-19）\n\n計画書レビュー: 合格（2026-10-19）\n'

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

describe('計画の「決めたこと」', () => {
  test('節・未確定の行・確認テスト・計画書レビューの欠けを止める', () => {
    expect(decisionDenial('# 計画')).toContain('「決めたこと」節が無い')
    expect(decisionDenial(PLAN_OK.replace('| a | b |', '| a | 未確定 |'))).toContain('未確定の行')
    expect(decisionDenial(PLAN_OK.replace('確認テスト: 合格', ''))).toContain('確認テスト: 合格')
    expect(decisionDenial(PLAN_OK.replace('計画書レビュー: 合格', ''))).toContain('計画書レビュー')
    expect(decisionDenial(PLAN_OK)).toBeUndefined()
  })

  test('計画の書き込みだけの gh issue edit を見分ける', () => {
    expect(isIssuePlanWriteOnly('gh issue edit 1 --body-file /t/a.md')).toBe(true)
    expect(isIssuePlanWriteOnly('gh issue edit 1 --add-label x --type Task')).toBe(true)
    expect(isIssuePlanWriteOnly('gh issue edit 1 --title x')).toBe(false)
    expect(isIssuePlanWriteOnly('gh issue edit 1 --body x && git push')).toBe(false)
  })

  test('新しい Issue の作成とサブ Issue の紐付けだけの gh を見分ける', () => {
    expect(isIssuePlanWriteOnly('gh issue create --title x --body y --parent 1')).toBe(true)
    expect(isIssuePlanWriteOnly('gh issue edit 1 --add-sub-issue 2,3')).toBe(true)
    expect(isIssuePlanWriteOnly('gh issue edit 2 --parent 1')).toBe(true)
    expect(isIssuePlanWriteOnly('gh issue create --title x && git push')).toBe(false)
    expect(isIssuePlanWriteOnly('gh issue create --title x > src/a.ts')).toBe(false)
    expect(isIssuePlanWriteOnly('gh issue edit 1 --add-sub-issue 2 --title x')).toBe(false)
    expect(isIssuePlanWriteOnly('gh issue edit 2 --parent 1 -t renamed')).toBe(false)
  })

  test('Issue のブランチで計画が欠けていれば、計画の書き込み以外の書き換えを止める', async ($, on) => {
    editEngine(on, {
      git: a => (a.includes('--show-toplevel') ? '/repo\n' : a === 'symbolic-ref --short HEAD' ? 'issue-7\n' : undefined),
      gh: a => (a.startsWith('issue view 7') ? '# 計画だけ' : undefined),
    })
    await skill($, 'implement')
    expect(await write($, '/repo/src/a.md', 'x')).toContain('「決めたこと」節が無い')
    expect((await $.tool.call({ tool: 'Bash', command: 'gh issue edit 7 --body-file /tmp/a.md' } as never)).deny).toBeUndefined()
    expect((await $.tool.call({ tool: 'Bash', command: 'gh issue create --title x --body y' } as never)).deny).toBeUndefined()
    expect((await $.tool.call({ tool: 'Bash', command: 'gh issue edit 7 --add-sub-issue 8' } as never)).deny).toBeUndefined()
    expect((await $.tool.call({ tool: 'Bash', command: 'gh issue create --title x && gh issue edit 7 --title x' } as never)).deny).toContain('「決めたこと」節が無い')
  })
})

describe('計画の無い作業と後片付け', () => {
  test('plan 系の skill が未起動でも、計画が特定できなければ書き換えを止めない', async ($, on) => {
    editEngine(on)
    expect(await write($, '/repo/src/a.md', 'x')).toBeUndefined()
    expect(await write($, '/tmp/a.md', 'x')).toBeUndefined()
  })

  test('後片付け（--help 付き・ワークツリーの削除・Issue と PR へのコメント）だけなら、計画が欠けていても止めない', async ($, on) => {
    editEngine(on, {
      git: a => (a.includes('--show-toplevel') ? '/repo\n' : a === 'symbolic-ref --short HEAD' ? 'issue-7\n' : undefined),
      gh: a => (a.startsWith('issue view 7') ? '# 計画だけ' : undefined),
    })
    const bash = async (command: string) => (await $.tool.call({ tool: 'Bash', command } as never)).deny
    const cleanup = ['orca worktree rm --help', 'orca worktree rm --worktree path:/w/issue-7 --force', 'gh issue comment 7 --body x', 'gh issue comment 7 --edit-last --body x && orca worktree rm --worktree path:/w/x']
    for (const command of cleanup) expect(await bash(command)).toBeUndefined()
    expect(await bash('gh issue edit 7 --title x')).toContain('「決めたこと」節が無い')
  })

  test('Issue を閉じる・消すだけなら、計画が欠けていても止めない', async ($, on) => {
    editEngine(on, {
      git: a => (a.includes('--show-toplevel') ? '/repo\n' : a === 'symbolic-ref --short HEAD' ? 'issue-7\n' : undefined),
      gh: a => (a.startsWith('issue view 7') ? '# 計画だけ' : undefined),
    })
    const bash = async (command: string) => (await $.tool.call({ tool: 'Bash', command } as never)).deny
    for (const command of ['gh issue close 7', 'gh issue close 7 --reason "not planned"', 'gh issue delete 7 --yes', 'gh issue comment 7 --edit-last --body x && gh issue close 7']) {
      expect(await bash(command)).toBeUndefined()
    }
    expect(await bash('gh issue close 7 && gh issue edit 7 --title x')).toContain('「決めたこと」節が無い')
    expect(await bash('gh issue close 7 > src/a.ts')).toContain('「決めたこと」節が無い')
    expect(await bash('gh pr close 7')).toContain('「決めたこと」節が無い')
  })
})

describe('確認テストの節', () => {
  test('該当した観点を AskUserQuestion で見せていなくても書き込める', async ($, on) => {
    editEngine(on)
    await skill($, 'plan')
    const body = '### 確認テスト\n\n該当した観点:\n\n- 観点A: 断定文アルファ\n\n確認テスト: 合格（2026-10-19）\n'
    expect(await write($, '/repo/docs/plan.md', body)).toBeUndefined()
  })
})

describe('書き込み先', () => {
  test('ドット始まりのコード系の一時 dump は止め、ツールの設定ファイルは止めない', async ($, on) => {
    editEngine(on)
    await skill($, 'implement')
    for (const skillName of ['code-style', 'code-style-baseline']) await skill($, skillName)
    expect(await write($, '/repo/.dump.ts', 'x')).toContain('作業ディレクトリ汚染防止')
    expect(await write($, '/repo/.eslintrc.js', 'x')).toBeUndefined()
    expect((await $.tool.call({ tool: 'Bash', command: 'git diff > .tmp.diff' } as never)).deny).toContain('作業ディレクトリ汚染防止')
  })

  test('Laravel の migration は fixtures 以外で止める', () => {
    expect(laravelMigrationDenial('app/database/migrations/2026_01_01_000001_x.php')).toContain('make:migration')
    expect(laravelMigrationDenial('tests/fixtures/database/migrations/x.php')).toBeUndefined()
  })

  const mainCheckout = (a: string) => (a.includes('--git-common-dir') || a.includes('--git-dir') ? '/code/x/.git\n' : a.includes('symbolic-ref') ? 'main\n' : undefined)

  test('本体のチェックアウトでの書き換えは claude.local.json の worktree.enforce が true のリポジトリだけ止める', async ($, on) => {
    editEngine(on, { git: mainCheckout, files: { '/code/x/claude.local.json': '{"worktree":{"enforce":true}}' } })
    await skill($, 'implement')
    expect(await write($, '/repo/src/a.md', 'x')).toContain('x はファイルを変更する作業を必ずワークツリーで行う運用')
  })

  test('worktree.enforce を書いていない本体のチェックアウトでの書き換えは止めない', async ($, on) => {
    editEngine(on, { git: mainCheckout, files: { '/code/x/claude.local.json': '{"worktree":{"baseBranch":"main"}}' } })
    await skill($, 'implement')
    expect(await write($, '/repo/src/a.md', 'x')).toBeUndefined()
  })

  test('別のリポジトリのファイルと --repo 付きの gh の書き込みは止め、読み取りは止めない', async ($, on) => {
    editEngine(on, {
      git: a => (a.includes('--git-common-dir') ? (a.startsWith('rev-parse') ? '/repo/.git\n' : undefined) : a.includes('get-url') ? 'git@github.com:me/self.git\n' : undefined),
    })
    await skill($, 'implement')
    expect((await $.tool.call({ tool: 'Bash', command: 'gh issue comment 1 --repo other/x --body y' } as never)).deny).toContain('別リポジトリ')
    expect((await $.tool.call({ tool: 'Bash', command: 'gh issue view 1 --repo other/x' } as never)).deny).toBeUndefined()
    expect((await $.tool.call({ tool: 'Bash', command: 'gh issue comment 1 --repo me/self --body y' } as never)).deny).toBeUndefined()
    expect((await $.tool.call({ tool: 'Bash', command: `gh issue comment 1 --repo 'other/x' --body y` } as never)).deny).toContain('別リポジトリ')
    expect((await $.tool.call({ tool: 'Bash', command: `gh issue comment 1 --body 'use -R other/x'` } as never)).deny).toBeUndefined()
  })

  const otherRepoGit = (a: string) => (a.includes('--git-common-dir') ? (a.startsWith('rev-parse') ? '/repo/.git\n' : undefined) : a.includes('get-url') ? 'git@github.com:me/self.git\n' : undefined)
  const bash = async ($: Engine, command: string) => (await $.tool.call({ tool: 'Bash', command } as never)).deny

  test('別リポジトリへの単独の gh issue create は、宛先と本文ファイルの中身を確認画面に出し、起票すると答えたら通す', async ($, on) => {
    mock.store(on)
    const ask = { answer: '起票する', asked: [] as string[] }
    editEngine(on, { git: otherRepoGit, files: { '/repo/body.md': '## 再現手順\n落ちる' }, ask })
    await skill($, 'implement')
    expect(await bash($, 'gh issue create --repo other/x --title t --body-file body.md')).toBeUndefined()
    expect(ask.asked[0]).toContain('別リポジトリ（other/x）')
    expect(ask.asked[0]).toContain('落ちる')
  })

  test('やめると答えたら、やめたと返して止める', async ($, on) => {
    mock.store(on)
    editEngine(on, { git: otherRepoGit, ask: { answer: 'やめる', asked: [] } })
    await skill($, 'implement')
    expect(await bash($, 'gh issue create -R other/x --title t --body y')).toContain('起票をやめた')
  })

  test('確認画面を閉じたら、別リポジトリとして止める', async ($, on) => {
    mock.store(on)
    const ask = { answer: undefined, asked: [] as string[] }
    editEngine(on, { git: otherRepoGit, ask })
    await skill($, 'implement')
    expect(await bash($, 'gh issue create -R other/x --title t --body y')).toContain('別リポジトリ（other/x）')
    expect(ask.asked).toHaveLength(1)
  })

  test('無人実行では聞かずに止める', async ($, on) => {
    mock.store(on)
    const ask = { answer: '起票する', asked: [] as string[] }
    editEngine(on, { git: otherRepoGit, env: { NT_UNATTENDED: '1' }, ask })
    await skill($, 'implement')
    expect(await bash($, 'gh issue create -R other/x --title t --body y')).toContain('別リポジトリ（other/x）')
    expect(ask.asked).toEqual([])
  })

  test('起票以外・つないだコマンドは聞かずに別リポジトリとして止める', async ($, on) => {
    mock.store(on)
    const ask = { answer: '起票する', asked: [] as string[] }
    editEngine(on, { git: otherRepoGit, ask })
    await skill($, 'implement')
    for (const command of ['gh issue comment 1 -R other/x --body y', 'gh pr close 1 -R other/x', 'gh issue create -R other/x --title t --body y && echo done']) {
      expect(await bash($, command)).toContain('別リポジトリ（other/x）')
    }

    expect(ask.asked).toEqual([])
  })

  test('つないだ起票は、単独で打ち直せば確認画面で聞くと案内し、起票以外には案内しない', async ($, on) => {
    mock.store(on)
    editEngine(on, { git: otherRepoGit, ask: { answer: '起票する', asked: [] } })
    await skill($, 'implement')
    expect(await bash($, 'gh issue create -R other/x --title t --body "$(cat a.md)"')).toContain('単独で打ち直せ')
    expect(await bash($, 'gh issue comment 1 -R other/x --body y')).not.toContain('単独で打ち直せ')
  })
})

const RULES_REPO = {
  files: { '/repo/.claude/skills/rules-common/SKILL.md': '---\nname: rules-common\ndescription: 編集・レビューする前に起動する。\n---\n# 共通ルール\n' },
  dirs: { '/repo/.claude/skills': ['rules-common'] },
}

describe('code-style', () => {
  test('未起動なら規約の本文を載せて止め、起動済みとして積むので2回目は通す', async ($, on) => {
    editEngine(on, { files: { '/skills/code-style/SKILL.md': '---\nname: code-style\n---\n# コード共通の規約\n' } })
    await skill($, 'implement')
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
    await skill($, 'implement')
    await skill($, 'code-style')
    expect(await write($, '/repo/src/a.ts', 'x')).toContain('# コードの書き方の最低限')
  })

  test('rules skill のあるリポジトリでは code-style だけで書ける', async ($, on) => {
    editEngine(on, { git: a => (a.includes('--show-toplevel') ? '/repo\n' : undefined), ...RULES_REPO })
    await skill($, 'implement')
    await skill($, 'code-style')
    expect(await write($, '/repo/src/a.ts', 'x')).toBeUndefined()
  })

  test('Vue・React・CSS の編集では code-style-frontend を求め、ただの .ts では求めない', async ($, on) => {
    editEngine(on, {
      git: a => (a.includes('--show-toplevel') ? '/repo\n' : undefined),
      files: { ...RULES_REPO.files, '/skills/code-style-frontend/SKILL.md': '---\nname: code-style-frontend\n---\n# フロントエンドの規約\n' },
      dirs: RULES_REPO.dirs,
    })
    await skill($, 'implement')
    await skill($, 'code-style')
    expect(await write($, '/repo/src/a.ts', 'x')).toBeUndefined()
    expect(await write($, '/repo/src/A.tsx', 'x')).toContain('# フロントエンドの規約')
    expect(await write($, '/repo/src/A.tsx', 'x')).toBeUndefined()
    expect(['A.vue', 'A.tsx', 'A.jsx', 'a.css', 'a.scss', 'a.ts', 'a.js'].filter(isFrontendFile)).toEqual(['A.vue', 'A.tsx', 'A.jsx', 'a.css', 'a.scss'])
  })
})

describe('コメント', () => {
  async function ready($: Engine) {
    await skill($, 'implement')
    await skill($, 'code-style')
    await skill($, 'code-style-baseline')
  }

  test('rules skill のあるリポジトリでは、2行のコメントもチケット番号も止めない', async ($, on) => {
    editEngine(on, { git: a => (a.includes('--show-toplevel') ? '/repo\n' : undefined), ...RULES_REPO })
    await ready($)
    expect(await edit($, '/repo/src/a.ts', 'x', '// 一行目の説明。\n// 二行目の説明。')).toBeUndefined()
    expect(await edit($, '/repo/src/a.ts', 'x', '// ABC-123 の対応')).toBeUndefined()
  })

  test('rules skill のあるリポジトリでも、claude.local.json の extraPatterns に当たるコメントは止める', async ($, on) => {
    const git = (a: string) => (a.includes('--show-toplevel') ? '/repo\n' : a.includes('--git-common-dir') ? '/repo/.git\n' : undefined)
    editEngine(on, { git, files: { ...RULES_REPO.files, '/repo/claude.local.json': '{"commentGuard":{"extraPatterns":["V-[0-9]+"]}}' }, dirs: RULES_REPO.dirs })
    await ready($)
    expect(await edit($, '/repo/src/a.ts', 'x', '// V-123 の仕様')).toContain('extraPatterns')
    expect(await edit($, '/repo/src/a.ts', 'x', '// ABC-123 の対応\n// 二行目の説明。')).toBeUndefined()
  })

  test('出典・チケット番号・経緯は止め、規格名は止めない', async ($, on) => {
    editEngine(on)
    await ready($)
    expect(await edit($, '/repo/src/a.ts', 'x', '// ABC-123 の対応')).toContain('チケット番号')
    expect(await edit($, '/repo/src/a.ts', 'x', '// 以前はこうだった')).toContain('経緯')
    expect(await edit($, '/repo/src/a.ts', 'x', '// UTF-16 と SHA-256 で数える')).toBeUndefined()
    expect(await edit($, '/repo/src/a.ts', '// ABC-123 の対応', '// ABC-123 の対応\nconst a = 1')).toBeUndefined()
  })

  test('1文を途中で折り返したコメントは止める', async ($, on) => {
    editEngine(on)
    await ready($)
    const wrapped = '// これは六十バイトを超えるくらいに長いコメントの一文で、途中で\n// 折り返している。'
    expect(await edit($, '/repo/src/a.ts', 'x', wrapped)).toContain('折り返して')
    expect(await edit($, '/repo/src/a.ts', 'x', '// 一文目で終わる。\n// 二文目。')).toContain('2 行続く')
  })

  test('2行以上のコメントは1回目を止め、同じコメントの2回目は通す', async ($, on) => {
    editEngine(on)
    await ready($)
    const block = '// 一行目の説明。\n// 二行目の説明。'
    expect(await edit($, '/repo/src/b.ts', 'x', block)).toContain('2 行続く')
    expect(await edit($, '/repo/src/b.ts', 'x', block)).toBeUndefined()
    expect(await edit($, '/repo/src/c.ts', 'x', block)).toContain('2 行続く')
  })
})

describe('工程の続け方', () => {
  const files = (n: number) => `## 触るファイル\n\n${Array.from({ length: n }, (_, i) => `- [ ] f${i}`).join('\n')}\n`

  test('触るファイルが5つ以上の計画で plan の後に implement へ進むのは止める', async ($, on) => {
    editEngine(on, {
      git: a => (a.includes('--show-toplevel') ? '/repo\n' : a === 'symbolic-ref --short HEAD' ? 'issue-7\n' : a.includes('--git-common-dir') ? '/repo/.git\n' : undefined),
      gh: a => (a.startsWith('issue view 7') ? PLAN_OK + files(5) : undefined),
    })
    await skill($, 'plan')
    expect((await $.tool.call({ tool: 'Skill', skill: 'nt-developer:implement' } as never)).deny).toContain('既に計画セッション')
  })

  for (const heading of ['実装ステップ', '対応内容（実施済み）']) {
    test(`${heading}が5つ以上の計画は、触るファイルが4つでも plan の後に implement へ進むのを止める`, async ($, on) => {
      const steps = `## ${heading}\n\n${Array.from({ length: 5 }, (_, i) => `- [x] Step ${i}`).join('\n')}\n\n`
      editEngine(on, {
        git: a => (a.includes('--show-toplevel') ? '/repo\n' : a === 'symbolic-ref --short HEAD' ? 'issue-7\n' : a.includes('--git-common-dir') ? '/repo/.git\n' : undefined),
        gh: a => (a.startsWith('issue view 7') ? steps + PLAN_OK + files(4) : undefined),
      })
      await skill($, 'plan')
      expect((await $.tool.call({ tool: 'Skill', skill: 'nt-developer:implement' } as never)).deny).toContain('既に計画セッション')
    })
  }

  test('本体のチェックアウトでは触るファイルが5つ以上の計画でも plan の後に implement へ進むのを止めない', async ($, on) => {
    editEngine(on, {
      git: a => (a.includes('--show-toplevel') ? '/repo\n' : a === 'symbolic-ref --short HEAD' ? 'issue-7\n' : a.includes('--git-common-dir') || a.includes('--git-dir') ? '/repo/.git\n' : undefined),
      gh: a => (a.startsWith('issue view 7') ? PLAN_OK + files(5) : undefined),
    })
    await skill($, 'plan')
    expect((await $.tool.call({ tool: 'Skill', skill: 'nt-developer:implement' } as never)).deny).toBeUndefined()
  })

  test('実装ステップも触るファイルも5つ未満の計画なら plan の後に implement へ進むのを止めない', async ($, on) => {
    editEngine(on, {
      git: a => (a.includes('--show-toplevel') ? '/repo\n' : a === 'symbolic-ref --short HEAD' ? 'issue-7\n' : a.includes('--git-common-dir') ? '/repo/.git\n' : undefined),
      gh: a => (a.startsWith('issue view 7') ? `## 実装ステップ\n\n- [ ] Step 1\n- [ ] Step 2\n\n${PLAN_OK}${files(4)}` : undefined),
    })
    await skill($, 'plan')
    expect((await $.tool.call({ tool: 'Skill', skill: 'nt-developer:implement' } as never)).deny).toBeUndefined()
  })

  test('implement の後に同じセッションで review へ進むのは止めない', async ($, on) => {
    editEngine(on, {
      git: a => (a.includes('--show-toplevel') ? '/repo\n' : a === 'symbolic-ref --short HEAD' ? 'issue-7\n' : a.includes('--git-common-dir') ? '/repo/.git\n' : undefined),
      gh: a => (a.startsWith('issue view 7') ? PLAN_OK : undefined),
    })
    await skill($, 'implement')
    expect((await $.tool.call({ tool: 'Skill', skill: 'nt-developer:review' } as never)).deny).toBeUndefined()
  })

  test('skipConfirm.sessionSplit が true なら止めない', async ($, on) => {
    editEngine(on, {
      files: { '/repo/claude.local.json': '{"skipConfirm":{"sessionSplit":true}}' },
      git: a => (a.includes('--show-toplevel') ? '/repo\n' : a === 'symbolic-ref --short HEAD' ? 'issue-7\n' : a.includes('--git-common-dir') ? '/repo/.git\n' : undefined),
      gh: a => (a.startsWith('issue view 7') ? PLAN_OK : undefined),
    })
    await skill($, 'plan')
    expect((await $.tool.call({ tool: 'Skill', skill: 'implement' } as never)).deny).toBeUndefined()
  })
})
