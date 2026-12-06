import type { EngineInterface } from 'claude-code'
import { describe, expect, mock, test } from 'claude-code/testing'
import { memoryFs, ran, stubEngine } from '../testing'
import { addedLines } from '../shell/added-lines'
import { commitsUnstaged } from '../shell/commit-scope'
import { checkCommit, chosenNumbers, parseRebuttals, pendingDenial, rememberChecked } from './run'

const HOME = '/home/u'
const RULES_SKILL = '---\nname: rules-common\ndescription: コードを書く・レビューするときに当てる規約\n---\n経緯をコメントに書くな'
const DIFF = 'diff --git a/app/A.ts b/app/A.ts\n--- a/app/A.ts\n+++ b/app/A.ts\n@@ -1,0 +2,2 @@\n+// 以前は B を使っていた\n+const a = 1\n'
const VIOLATION = { file: 'app/A.ts', line: 2, rule: 'rules-common: 経緯をコメントに書くな', text: '// 以前は B を使っていた', fix: '消す: 経緯は PR 本文に書く' }
const NO_VIOLATION = JSON.stringify({ violations: [], out_of_scope: [] })
const ONE_VIOLATION = JSON.stringify({ violations: [VIOLATION], out_of_scope: [] })

type Options = { rulesSkill?: boolean; merging?: boolean; answers?: string[]; agentStatus?: string; head?: string; env?: Record<string, string>; attended?: boolean; ask?: string }

/**
 * /repo のワークツリー（ブランチは feature）で、git・fs・state・担当の起動・質問に答える偽のエンジン。
 *
 * テストのエンジンは hook が起動した担当の ID を返さないので、担当を走らせる流れはこれで確かめる。担当は answers を起動した順に返す。
 */
function fakeEngine(o: Options = {}) {
  const prompts: string[] = []
  const asked: string[] = []
  const written: string[] = []
  const answers = [...(o.answers ?? [])]
  const replies = new Map<string, string>()
  const state = new Map<string, unknown>([['attended', o.attended ?? true]])
  const files = new Map<string, string>([
    ['/repo/CLAUDE.md', '# ルール'],
    ['/plugin/hooks/rules-check/prompt.md', '指示'],
  ])
  if (o.rulesSkill !== false) files.set('/repo/.claude/skills/rules-common/SKILL.md', RULES_SKILL)
  const children = (dir: string) => [...new Set([...files.keys()].filter(p => p.startsWith(`${dir}/`)).map(p => p.slice(dir.length + 1).split('/')[0] ?? ''))]
  const git = (argv: string) => {
    if (argv.includes('--show-toplevel')) return ran('/repo\n').value
    if (argv.includes('symbolic-ref')) return ran('feature\n').value
    if (argv.includes('MERGE_HEAD')) return (o.merging ? ran('abc\n') : ran('', 1)).value
    if (argv.includes('diff --cached')) return ran(DIFF).value
    if (argv.includes('show HEAD:app/A.ts')) return ran(o.head ?? '\n// 以前は B を使っていた\nconst a = 1\n').value
    if (argv.startsWith('rm ')) for (const path of [...files.keys()]) if (argv.endsWith(path) || path.startsWith(`${argv.split(' ').at(-1)}/`)) files.delete(path)

    return ran('').value
  }

  const $ = {
    plugin: { root: '/plugin', name: 'nt-developer' },
    session: {
      cwd: async () => '/repo',
      id: async () => 's1',
      messages: async ({ agentId }: { agentId: string }) => [{ role: 'assistant', text: replies.get(agentId) ?? '' }],
    },
    env: { get: async (name: string) => (name === 'HOME' ? HOME : o.env?.[name]) },
    clock: { now: async () => 0 },
    http: { fetch: async () => Promise.reject(new Error('offline')) },
    process: { run: async (argv: readonly string[]) => git(argv.join(' ')) },
    fs: {
      read: async (path: string) => {
        const text = files.get(path)
        if (text === undefined) throw new Error(`ENOENT: ${path}`)

        return text
      },
      write: async (path: string, text: string) => {
        written.push(text)
        files.set(path, text)
      },
      exists: async (path: string) => files.has(path) || children(path).length > 0,
      list: async (path: string) => children(path).map(name => ({ name, kind: files.has(`${path}/${name}`) ? 'file' : 'dir' })),
      stat: async (path: string) => (children(path).length > 0 ? { kind: 'dir' } : undefined),
    },
    state: {
      get: async ({ key }: { key: string }) => ({ value: state.get(key) }),
      set: async ({ key }: { key: string }, value: unknown) => void state.set(key, value),
    },
    tool: { list: async () => [] },
    agent: {
      register: async ({ name }: { name: string }) => ({ agent: `nt-developer:${name}` }),
      spawn: async ({ prompt }: { prompt: string }) => {
        const agentId = `agent-${prompts.length}`
        prompts.push(prompt)
        replies.set(agentId, answers.shift() ?? '')

        return { model: 'opus', agentId }
      },
      list: async () => [...replies.keys()].map(id => ({ id, description: '', status: o.agentStatus ?? 'completed' })),
    },
    ui: {
      status: () => undefined,
      ask: async (question: string) => {
        asked.push(question)

        return o.ask ?? ''
      },
    },
  } as unknown as EngineInterface

  return { $, prompts, asked, written, files, state }
}

const COMMIT = 'git commit -m x'
const PR_CREATE = { stripped: 'gh pr create --title t', cwd: '/repo' }

/** 1回目で止められ、反論を書いて同じ差分で打ち直す。2回目の結果と反論のファイルを返す。 */
async function rebut($: EngineInterface, files: Map<string, string>) {
  const first = await checkCommit($, COMMIT)
  const path = /、(\S+\.md) の見出しの下に/.exec(first.deny ?? '')?.[1] ?? ''
  files.set(path, `${files.get(path) ?? ''}\nコメントは技術根拠だ`)

  return { second: await checkCommit($, COMMIT), path }
}

describe('コミットのときの照合', () => {
  test('rules skill のあるリポジトリで違反があれば、ルールの原文・直し方・反論の置き場所を添えて止める', async () => {
    const { $, prompts } = fakeEngine({ answers: [ONE_VIOLATION] })
    const result = await checkCommit($, COMMIT)
    expect(prompts).toHaveLength(1)
    expect(result.deny).toContain('rules-common: 経緯をコメントに書くな')
    expect(result.deny).toContain('消す: 経緯は PR 本文に書く')
    expect(result.deny).toContain(`${HOME}/.claude/state/rules-check/rebuttal-`)
    expect(result.detail).toEqual({ violation_count: 1 })
  })

  test('照らす行には、空行を除いて足した・変えた行だけを渡す', async () => {
    const { $, prompts, written } = fakeEngine({ answers: [NO_VIOLATION] })
    await checkCommit($, COMMIT)
    expect(prompts[0]).toContain('## 照らす行')
    expect(written).toContain('app/A.ts:2: // 以前は B を使っていた\napp/A.ts:3: const a = 1')
  })

  test('rules skill が無いリポジトリでは担当を走らせない', async () => {
    const { $, prompts } = fakeEngine({ rulesSkill: false, answers: [ONE_VIOLATION] })
    expect(await checkCommit($, COMMIT)).toEqual({})
    expect(prompts).toEqual([])
  })

  test('違反が無ければ通す', async () => {
    const { $ } = fakeEngine({ answers: [NO_VIOLATION] })
    expect(await checkCommit($, COMMIT)).toEqual({})
  })

  test('反論を書かずに同じ差分で打ち直したら、担当を走らせずに同じ違反で止める', async () => {
    const { $, prompts } = fakeEngine({ answers: [ONE_VIOLATION] })
    await checkCommit($, COMMIT)
    const again = await checkCommit($, COMMIT)
    expect(prompts).toHaveLength(1)
    expect(again.deny).toContain('差分も反論も変わっていない')
  })

  test('反論を書いた2回目は担当に反論を渡し、違反が残ればコミットを通して判定待ちに貯める', async () => {
    const { $, prompts, files, state } = fakeEngine({ answers: [ONE_VIOLATION, ONE_VIOLATION] })
    const { second, path } = await rebut($, files)
    expect(prompts[1]).toContain(`## 前回の違反と反論\n\n- ${path}`)
    expect(second.deny).toBeUndefined()
    expect(second.note).toContain('判定待ちにして、コミットを通した')
    expect(files.has(path)).toBe(false)
    expect(JSON.stringify(state.get('rulesCheckPending'))).toContain('コメントは技術根拠だ')
  })

  test('反論で違反が消えれば、判定待ちにせず通す', async () => {
    const { $, files, state } = fakeEngine({ answers: [ONE_VIOLATION, NO_VIOLATION] })
    expect((await rebut($, files)).second).toEqual({})
    expect(state.get('rulesCheckPending')).toBeUndefined()
  })

  test('担当が失敗したら、照らさずに通したことを添えて通す', async () => {
    const { $ } = fakeEngine({ answers: [ONE_VIOLATION], agentStatus: 'failed' })
    const result = await checkCommit($, COMMIT)
    expect(result.deny).toBeUndefined()
    expect(result.note).toContain('照らさずにコミットを通した')
  })

  test('答えが読めなければ、照らさずに通したことを添えて通す', async () => {
    const { $ } = fakeEngine({ answers: ['読めない答え'] })
    expect((await checkCommit($, COMMIT)).note).toContain('照らさずにコミットを通した')
  })

  test('マージのコミットは照らさない', async () => {
    const { $, prompts } = fakeEngine({ merging: true, answers: [ONE_VIOLATION] })
    expect(await checkCommit($, COMMIT)).toEqual({})
    expect(prompts).toEqual([])
  })

  test('ステージに無い変更もコミットに入れる形は、照らさずに分けろと止める', async () => {
    for (const command of ['git add app/A.ts && git commit -m x', 'git commit -am x', 'git commit -a -m x', 'git commit app/A.ts -m x', 'git commit -m x -- app/A.ts', 'git commit --only app/A.ts -m x']) {
      const { $, prompts } = fakeEngine({ answers: [ONE_VIOLATION] })
      expect([command, (await checkCommit($, command)).deny?.includes('別の Bash に分け')]).toEqual([command, true])
      expect(prompts).toEqual([])
    }
  })

  test('担当が行を一部だけ・差分の + を付けて引用しても、実際の行に寄せて判定待ちにし、ルールの引用が揺れても反論を対応づける', async () => {
    const partial = JSON.stringify({ violations: [{ ...VIOLATION, line: 9, text: '+// 以前は B を' }] })
    const reworded = JSON.stringify({ violations: [{ ...VIOLATION, rule: 'rules-common の経緯の規則' }] })
    const { $, files, asked } = fakeEngine({ answers: [partial, reworded] })
    await rebut($, files)
    await pendingDenial($, PR_CREATE)
    expect(asked[0]).toContain('行: // 以前は B を使っていた')
    expect(asked[0]).toContain('反論: コメントは技術根拠だ')
  })

  test('照らす行に寄せられない違反は捨てる', async () => {
    const { $ } = fakeEngine({ answers: [JSON.stringify({ violations: [{ ...VIOLATION, file: 'other.ts' }] })] })
    expect(await checkCommit($, COMMIT)).toEqual({})
  })

  test('deep-review で照らした行は照らさない', async () => {
    const { $, prompts } = fakeEngine({ answers: [ONE_VIOLATION] })
    await rememberChecked($, '/repo', DIFF)
    expect(await checkCommit($, COMMIT)).toEqual({})
    expect(prompts).toEqual([])
  })
})

describe('PR を作る前の判定', () => {
  test('判定待ちがあれば1回でまとめて聞き、誤検知と答えれば通し、2回目は聞かない', async () => {
    const { $, files, asked } = fakeEngine({ answers: [ONE_VIOLATION, ONE_VIOLATION], ask: '' })
    await rebut($, files)
    expect(await pendingDenial($, PR_CREATE)).toBeUndefined()
    expect(asked).toHaveLength(1)
    expect(asked[0]).toContain('反論: コメントは技術根拠だ')
    expect(await pendingDenial($, PR_CREATE)).toBeUndefined()
    expect(asked).toHaveLength(1)
  })

  test('人が違反とした項目が残れば、聞き直さずに直すまで PR 作成を止める', async () => {
    const { $, files, asked } = fakeEngine({ answers: [ONE_VIOLATION, ONE_VIOLATION], ask: '1. app/A.ts:2' })
    await rebut($, files)
    expect(await pendingDenial($, PR_CREATE)).toContain('違反として直すことになった')
    expect(await pendingDenial($, PR_CREATE)).toContain('違反として直すことになった')
    expect(asked).toHaveLength(1)
  })

  test('違反の行が HEAD から消えていれば、直したものとして聞かずに通す', async () => {
    const { $, files, asked } = fakeEngine({ answers: [ONE_VIOLATION, ONE_VIOLATION], head: 'const a = 1\n' })
    await rebut($, files)
    expect(await pendingDenial($, PR_CREATE)).toBeUndefined()
    expect(asked).toEqual([])
  })

  test('人が見ていない実行では、聞かずに判定待ちを全部違反として止める', async () => {
    for (const o of [{ env: { NT_UNATTENDED: '1' } }, { attended: false }]) {
      const { $, files, asked } = fakeEngine({ answers: [ONE_VIOLATION, ONE_VIOLATION], ...o })
      await rebut($, files)
      expect(await pendingDenial($, PR_CREATE)).toContain('違反として直すことになった')
      expect(asked).toEqual([])
    }
  })

  test('PR を作った後の修正でも、push の前に判定待ちを聞く', async () => {
    const { $, files, asked } = fakeEngine({ answers: [ONE_VIOLATION, ONE_VIOLATION], ask: '1. app/A.ts:2' })
    await rebut($, files)
    expect(await pendingDenial($, { ...PR_CREATE, stripped: 'git push' })).toContain('違反として直すことになった')
    expect(asked).toHaveLength(1)
  })

  test('判定待ちが無い・PR の作成でないコマンドは聞かずに通す', async () => {
    const { $, files, asked } = fakeEngine({ answers: [ONE_VIOLATION, ONE_VIOLATION] })
    expect(await pendingDenial($, PR_CREATE)).toBeUndefined()
    await rebut($, files)
    expect(await pendingDenial($, { ...PR_CREATE, stripped: 'gh pr edit 1 --title t' })).toBeUndefined()
    expect(asked).toEqual([])
  })
})

describe('mod の登録', () => {
  test('担当を起動できなければ、Bash の git commit を通して照らさなかったことを伝え、ほかのコマンドは照らさない', async ($, on) => {
    mock.clock(on)
    stubEngine(on)
    const commands: string[] = []
    memoryFs(on, new Map([['/repo/.claude/skills/rules-common/SKILL.md', RULES_SKILL]]))
    on('env.get', ($, e) => ({ value: e.name === 'HOME' ? HOME : undefined }))
    on('session.cwd', () => ({ value: '/repo' }))
    on('tool.list', () => ({ value: [] }))
    on('agent.register', ($, e) => ({ value: { agent: `nt-developer:${e.name}` } }))
    on('process.run', ($, e) => {
      const argv = e.argv.join(' ')
      commands.push(argv)
      if (argv.includes('--show-toplevel')) return ran('/repo\n')
      if (argv.includes('MERGE_HEAD')) return ran('', 1)

      return argv.includes('diff --cached') ? ran(DIFF) : ran('')
    })
    on('tool.call', () => ({ result: '' }) as never)
    await $.tool.call({ tool: 'Skill', skill: 'commit' } as never)
    const result = await $.tool.call({ tool: 'Bash', command: COMMIT } as never)
    expect(result.deny).toBeUndefined()
    expect((result.context ?? []).join('\n')).toContain('照らさずにコミットを通した')
    const before = commands.length
    await $.tool.call({ tool: 'Bash', command: 'git status' } as never)
    expect(commands.slice(before).some(c => c.includes('diff --cached'))).toBe(false)
  })
})

describe('部品', () => {
  test('ステージした分だけをコミットする形は止めない', () => {
    for (const command of ['git commit -m "a b"', 'git commit -m x --amend --no-edit', 'git commit --fixup=abc', 'git commit -F /tmp/msg.txt', 'git -C /repo commit -m x', 'git status && git commit -m x', 'git commit -mx', 'git commit -S -m x']) {
      expect([command, commitsUnstaged(command)]).toEqual([command, false])
    }
  })

  test('差分から、変更後の側で足した・変えた行を行番号付きで読む', () => {
    const diff = `${DIFF}diff --git a/old.ts b/old.ts\n--- a/old.ts\n+++ /dev/null\n@@ -1 +0,0 @@\n-x\ndiff --git a/b.ts b/b.ts\n--- a/b.ts\n+++ b/b.ts\n@@ -5,2 +5,2 @@\n ctx\n-old\n+++new\n`
    expect(addedLines(diff)).toEqual([
      { file: 'app/A.ts', line: 2, text: '// 以前は B を使っていた' },
      { file: 'app/A.ts', line: 3, text: 'const a = 1' },
      { file: 'b.ts', line: 6, text: '++new' },
    ])
  })

  test('反論は本文を書いた見出しだけを読む', () => {
    const text = '<!-- 誤検知の違反だけ、見出しの下に反論（ルールの原文・コードの事実）を書け。 -->\n\n## aaa app/A.ts:2\n技術根拠だ\n\n## bbb app/B.ts:3\n'
    expect([...parseRebuttals(text)]).toEqual([['aaa', '技術根拠だ']])
  })

  test('人の答えから違反とした項目の番号を読む', () => {
    const labels = ['1. app/v2.ts:12', '2. app/B.ts:3']
    expect(chosenNumbers('1. app/v2.ts:12, 2. app/B.ts:3', labels, 2)).toEqual([1, 2])
    expect(chosenNumbers('2. app/B.ts:3', labels, 2)).toEqual([2])
    expect(chosenNumbers('', labels, 2)).toEqual([])
    expect(chosenNumbers('1と5', ['1', '2', '3', '4', '5'].map(n => `${n}. x`), 5)).toEqual([1, 5])
    expect(chosenNumbers('全部違反として直させる', [], 6)).toEqual([1, 2, 3, 4, 5, 6])
    expect(chosenNumbers('全部誤検知として通す', [], 6)).toEqual([])
  })
})
