import type { EngineInterface } from 'claude-code'
import { describe, expect, test } from 'claude-code/testing'
import { collectReviewSkills, composeOverlap, markOrcaReview, orcaYamlSetup, trimBulkDataDiffs } from './inputs'

/** ファイルの読み取りだけに答える偽の $。 */
function files(map: Record<string, string>, dirs: Record<string, string[]>): EngineInterface {
  return {
    fs: {
      read: async (path: string) => (map[path] === undefined ? Promise.reject(new Error('ENOENT')) : map[path]),
      list: async (path: string) => (dirs[path] ?? []).map(name => ({ name, kind: 'dir' })),
    },
  } as unknown as EngineInterface
}

describe('レビューの規約の skill', () => {
  const skill = (description: string, body: string) => `---\nname: x\ndescription: ${description}\n---\n${body}\n`

  test('名前が rules- で始まるかルートの指示に名前が出ていて、description に「レビュー」を含む skill だけを出す', async () => {
    const $ = files(
      {
        '/r/CLAUDE.md': 'guideline を使え',
        '/r/.claude/skills/rules-common/SKILL.md': skill('レビューの共通規約', '# rules-common の本文'),
        '/r/.claude/skills/rules-deploy/SKILL.md': skill('デプロイの手順', '# rules-deploy'),
        '/r/.claude/skills/guideline/SKILL.md': skill('レビューの観点', '# guideline'),
        '/r/.claude/skills/guide/SKILL.md': skill('名前の一部だけが指示に出るレビューの観点', '# guide'),
        '/r/.claude/skills/audit/SKILL.md': skill('監査のレビュー', '# audit'),
      },
      { '/r/.claude/skills': ['audit', 'guide', 'guideline', 'rules-common', 'rules-deploy'] },
    )
    const out = await collectReviewSkills($, '/r')
    expect([...out.matchAll(/^### \.claude\/skills\/([^/]+)\//gm)].map(m => m[1])).toEqual(['guideline', 'rules-common'])
    expect(out).toContain('# rules-common の本文')
  })

  test('base を渡すと作業ツリーでなくそのコミットの skill を読む', async () => {
    const shown: Record<string, string> = { 'origin/main:.claude/skills/rules-a/SKILL.md': skill('レビューの規約', '# base の a') }
    const $ = {
      fs: { read: async () => Promise.reject(new Error('ENOENT')), list: async () => [{ name: 'rules-pr', kind: 'dir' }] },
      process: {
        run: async (argv: string[]) => {
          if (argv[3] === 'ls-tree') return { exitCode: 0, stdout: '.claude/skills/rules-a\n', stderr: '' }
          const text = argv[3] === 'show' ? shown[argv[4] ?? ''] : undefined
          return text === undefined ? { exitCode: 128, stdout: '', stderr: 'missing' } : { exitCode: 0, stdout: text, stderr: '' }
        },
      },
    } as unknown as EngineInterface
    const out = await collectReviewSkills($, '/r', 'origin/main')
    expect(out).toContain('# base の a')
    expect(out).not.toContain('rules-pr')
  })

  test('指示のファイルが無くても rules- の skill を出し、skill が無ければ何も出さない', async () => {
    const only = files({ '/r/.claude/skills/rules-a/SKILL.md': skill('レビューの規約', '# a') }, { '/r/.claude/skills': ['rules-a'] })
    expect(await collectReviewSkills(only, '/r')).toContain('# a')
    expect(await collectReviewSkills(files({}, { '/r/.claude/skills': ['a'] }), '/r')).toBe('')
  })
})

/** 実行したコマンドを calls に積む偽の $。 */
function recorder(calls: string[][]): EngineInterface {
  return { process: { run: async (argv: string[]) => (calls.push(argv), { exitCode: 0, stdout: '{}', stderr: '' }) } } as unknown as EngineInterface
}

describe('Orca のカード', () => {
  test('レビューするワークツリーを PR に紐づけて in-review にする', async () => {
    const calls: string[][] = []
    await markOrcaReview(recorder(calls), '/w/pr', '/main', '42')
    expect(calls).toEqual([['orca', 'worktree', 'set', '--worktree', 'path:/w/pr', '--pr', '42', '--workspace-status', 'in-review', '--json']])
  })

  test('PR でないとき・本体のチェックアウトでは orca を呼ばない', async () => {
    const calls: string[][] = []
    await markOrcaReview(recorder(calls), '/w/pr', '/main', '')
    await markOrcaReview(recorder(calls), '/main', '/main', '42')
    expect(calls).toEqual([])
  })

  test('orca が失敗しても例外を投げない', async () => {
    const $ = { process: { run: async () => Promise.reject(new Error('orca not found')) } } as unknown as EngineInterface
    await markOrcaReview($, '/w/pr', '/main', '42')
  })
})

describe('マスタデータの差分', () => {
  const sql = (name: string, body: string) => `diff --git a/${name}.sql b/${name}.sql\n--- a/${name}.sql\n+++ b/${name}.sql\n@@ -0,0 +1 @@\n${body}`
  const hidden = (diff: string) => trimBulkDataDiffs(diff).includes('マスタデータファイルのため内容省略')

  test('.csv・.tsv は最初の hunk の先頭6行を残し、残りを要約1行にする', () => {
    const rows = ['+name,email', ...Array.from({ length: 8 }, (_, i) => `+u${i},u${i}@example.com`)]
    const out = trimBulkDataDiffs(`diff --git a/m.csv b/m.csv\n--- /dev/null\n+++ b/m.csv\n@@ -0,0 +1,9 @@\n${rows.join('\n')}`)
    expect(out.includes(rows.slice(0, 6).join('\n'))).toBe(true)
    expect(out.includes('+u5,')).toBe(false)
    expect(out.endsWith('（以降は内容省略。追加 3 行 / 削除 0 行）')).toBe(true)
    const short = 'diff --git a/m.tsv b/m.tsv\n--- a/m.tsv\n+++ b/m.tsv\n@@ -1 +1 @@\n-a\n+b'
    expect(trimBulkDataDiffs(short)).toBe(short)
  })

  test('INSERT と値の行だけの .sql は隠し、書き換える SQL は残す', () => {
    expect(hidden(sql('seed', '+INSERT INTO t (a) VALUES\n+  (1),\n+  (2);'))).toBe(true)
    expect(hidden(sql('fix', '+UPDATE t SET a = 1 WHERE id = 2;'))).toBe(false)
    expect(hidden(sql('purge', '+INSERT INTO t VALUES (1);\n+DELETE FROM t WHERE a = 0;'))).toBe(false)
    expect(hidden(sql('ddl', '+ALTER TABLE t ADD COLUMN b INT;'))).toBe(false)
  })

  test('ほかのファイルの差分はそのまま流す', () => {
    const diff = 'diff --git a/a.ts b/a.ts\n--- a/a.ts\n+++ b/a.ts\n@@ -1 +1 @@\n-a\n+b'
    expect(trimBulkDataDiffs(diff)).toBe(diff)
  })
})

describe('変更前後のアプリの重なり', () => {
  test('プロジェクト名・コンテナ名・範囲指定に含まれるホスト側ポートの重なりを返す', () => {
    const a = { name: 'app', services: { web: { container_name: 'fixed-web', ports: [{ published: '8080-8081' }] } } }
    expect(composeOverlap(a, { name: 'app', services: { web: { container_name: 'fixed-web', ports: [{ published: 8080 }] } } })).toBe(
      'プロジェクト名 app / コンテナ名 fixed-web / ホスト側ポート 8080/tcp',
    )
    expect(composeOverlap(a, { name: 'base', services: { web: { ports: [{ published: 9090 }] } } })).toBe('')
  })
})

describe('orca.yaml のセットアップスクリプト', () => {
  test('1行の値を読む', () => {
    expect(orcaYamlSetup('scripts:\n  setup: bash "$ORCA_WORKTREE_PATH/scripts/setup-worktree.sh"\n  archive: x\n')).toBe('bash "$ORCA_WORKTREE_PATH/scripts/setup-worktree.sh"')
  })

  test('| のブロックを読む', () => {
    expect(orcaYamlSetup('scripts:\n  setup: |\n    a\n      b\n  archive: |\n    c\n')).toBe('a\n  b')
  })

  test('setup が無ければ空', () => {
    expect(orcaYamlSetup('scripts:\n  archive: c\nsetup: x\n')).toBe('')
  })
})
