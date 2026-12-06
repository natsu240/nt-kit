import type { On } from 'claude-code'
import { describe, expect, test, type Engine } from 'claude-code/testing'
import { ran, stubEngine } from '../testing'
import { agentBashDenial, searchEngineDenial, BROWSER_OPERATOR, DESIGN_REVIEWER, EXPLORER, FULL_SEARCH, OTEL_ANALYST } from './rules'

/** エージェントの一覧・git・grep・Bash の実行に答える。git は引数をつないだ文字列で答え、undefined なら失敗にする。grep は標準入力の行をパタンで絞る。 */
function explorerEngine(on: On, opts: { git?: (args: string) => ReturnType<typeof ran> | undefined } = {}) {
  stubEngine(on)
  on('env.get', ($, e) => ({ value: e.name === 'HOME' ? '/home/u' : undefined }))
  on('session.cwd', () => ({ value: '/repo' }))
  on('fs.stat', () => ({ deny: 'ENOENT' }))
  on('agent.list', () => ({ value: [{ id: 'ex', type: EXPLORER }, { id: 'other', type: 'nt-developer:researcher' }] as never }))
  on('process.run', ($, e) => {
    const [cmd, ...rest] = e.argv
    if (cmd === 'grep') {
      const hits = (e.init?.stdin ?? '').split('\n').filter(l => new RegExp(rest.at(-1) ?? '', 'i').test(l))
      return hits.length > 0 ? ran(`${hits.join('\n')}\n`) : ran('', 1)
    }
    if (cmd !== 'git') return ran()
    return opts.git?.(rest.slice(2).join(' ')) ?? ran('', 128, 'fatal: not a git repository')
  })
  on('tool.call', () => ({ result: { stdout: '', stderr: '', interrupted: false } }) as never)
}

async function bashDenial($: Engine, command: string, agentId?: string): Promise<string | undefined> {
  return (await $.tool.call({ tool: 'Bash', command, ...(agentId === undefined ? {} : { agentId }) } as never)).deny
}

describe('explorer の Bash', () => {
  test('書き込み系は止める', async ($, on) => {
    explorerEngine(on)
    for (const command of [
      "sed -i 's/a/b/' a.txt",
      'rm a.txt',
      'cat a.txt > b.txt',
      'grep foo a.txt >> out.log',
      'git commit -m x',
      'git push',
      'find . -name "*.tmp" -delete',
      'find . -exec rm {} \\;',
      'git log | xargs rm',
      'echo $(touch a)',
      'node -e "1"',
      "sed -n '1w out.txt' a.txt",
      'sort a.txt | uniq - out.txt',
      'git -c core.fsmonitor=touch status',
      'git --config-env=core.pager=X log',
      "git grep -O'touch x' foo",
      'git grep --open-files-in-pager=vi foo',
      'xxd a.bin out.txt',
      'gh api -X POST repos/o/r/issues -f title=x',
      'gh api repos/o/r/labels -f name=x',
      'gh pr merge 1',
      'gh issue comment 1 --body x',
    ])
      expect([command, await bashDenial($, command, 'ex')]).toEqual([command, expect.stringContaining('explorer の Bash')])
  })

  test('読み取り系は通す', async ($, on) => {
    explorerEngine(on)
    for (const command of [
      'git log --oneline -5',
      'git -C /repo blame a.ts',
      'grep -rn "a > b" src',
      'cat a.txt | head -5',
      "sed -n '1,20p' a.txt",
      'find . -name "*.ts" 2>/dev/null | wc -l',
      'ls -la 2>&1',
      'for f in a b; do cat $f; done',
      'if test -f a; then cat a; fi',
      'sort a.txt | uniq -c',
      'gh api repos/o/r/contents/README.md',
      'gh pr view 1 --json body',
      'gh -R o/r issue view 2',
      'gh pr diff 1',
    ])
      expect([command, await bashDenial($, command, 'ex')]).toEqual([command, undefined])
  })

  test('explorer 以外のエージェントとメインは止めない', async ($, on) => {
    explorerEngine(on)
    expect(await bashDenial($, 'node -e "1"', 'other')).toBeUndefined()
    expect(await bashDenial($, 'node -e "1"')).toBeUndefined()
  })
})

describe('全件検索のツール', () => {
  test('追跡・未追跡の全ファイルの中身とパスを件数付きで返す', async ($, on) => {
    explorerEngine(on, {
      git: args => {
        if (args === 'rev-parse --show-toplevel') return ran('/repo\n')
        if (args.startsWith('ls-files')) return ran('src/FooService.ts\nsrc/bar.ts\nnew.txt\n')
        if (args.startsWith('grep')) return ran('src/bar.ts:3:import { foo } from "./FooService"\n')
        return undefined
      },
    })
    const result = await $.tool.call({ tool: FULL_SEARCH, pattern: 'foo[a-z]*' } as never)
    const text = String(result.result)
    expect(text).toContain('全 3 ファイル')
    expect(text).toContain('パスのヒット: 1 件 / 中身のヒット: 1 行（1 ファイル）')
    expect(text).toContain('path: src/FooService.ts')
    expect(text).toContain('src/bar.ts:3:')
  })

  test('ヒットが無くても件数を返す', async ($, on) => {
    explorerEngine(on, {
      git: args => {
        if (args === 'rev-parse --show-toplevel') return ran('/repo\n')
        if (args.startsWith('ls-files')) return ran('a.ts\n')
        if (args.startsWith('grep')) return ran('', 1)
        return undefined
      },
    })
    expect(String((await $.tool.call({ tool: FULL_SEARCH, pattern: 'zzz' } as never)).result)).toContain('パスのヒット: 0 件 / 中身のヒット: 0 行')
  })

  test('git リポジトリの外ではエラーと理由を返す', async ($, on) => {
    explorerEngine(on)
    expect((await $.tool.call({ tool: FULL_SEARCH, pattern: 'zzz' } as never)).deny).toContain('git リポジトリの外')
  })

  test('ERE で別の意味になる \\d・\\w 等のパタンは探さずに書き直しを求める', async ($, on) => {
    explorerEngine(on)
    for (const pattern of ['foo\\d', '\\w+Service', 'a\\sb', '(?i)foo'])
      expect([pattern, (await $.tool.call({ tool: FULL_SEARCH, pattern } as never)).deny]).toEqual([pattern, expect.stringContaining('[0-9]')])
  })
})

describe('explorer 以外の agent の Bash', () => {
  test('design-reviewer は読み取りだけ通す', () => {
    expect(agentBashDenial(DESIGN_REVIEWER, 'gh issue view 3 --json body')).toBeUndefined()
    expect(agentBashDenial(DESIGN_REVIEWER, 'gh issue edit 3 --body x')).toContain('design-reviewer')
    expect(agentBashDenial(DESIGN_REVIEWER, 'echo x > a.md')).toContain('リダイレクト')
  })

  test('browser-operator は orca・mkdir と読み取りだけ通す', () => {
    expect(agentBashDenial(BROWSER_OPERATOR, 'orca snapshot --page p1 --json')).toBeUndefined()
    expect(agentBashDenial(BROWSER_OPERATOR, 'mkdir -p /s/shots && ls /s/shots')).toBeUndefined()
    expect(agentBashDenial(BROWSER_OPERATOR, 'sed -i s/a/b/ src/app.vue')).toContain('browser-operator')
  })

  test('otel-analyst は会話ログ本体の読み取りと、ログを消す・書き換える操作を止める', () => {
    expect(agentBashDenial(OTEL_ANALYST, 'curl -s localhost:9200/logs-generic.otel-default/_search -d @q.json')).toBeUndefined()
    expect(agentBashDenial(OTEL_ANALYST, 'grep -r foo ~/.claude/projects/x/a.jsonl')).toContain('会話ログ')
    expect(agentBashDenial(OTEL_ANALYST, 'curl -X DELETE localhost:9200/logs-generic.otel-default')).toContain('消す')
    expect(agentBashDenial(OTEL_ANALYST, "curl -XPOST 'localhost:9200/x/_delete_by_query' -d '{}'")).toContain('消す')
  })

  test('nt-developer の agent でなければ止めない', () => {
    expect(agentBashDenial('nt-developer:researcher', 'rm -rf x')).toBeUndefined()
  })
})

describe('検索エンジンのページ', () => {
  test('検索結果のページは止め、検索エンジンの他のページと普通のページは止めない', () => {
    expect(searchEngineDenial('https://www.google.com/search?q=x')).toContain('WebSearch')
    expect(searchEngineDenial('https://www.google.co.jp/search?q=x')).toContain('WebSearch')
    expect(searchEngineDenial('https://duckduckgo.com/?q=x')).toContain('WebSearch')
    expect(searchEngineDenial('https://www.bing.com/search?q=x')).toContain('WebSearch')
    expect(searchEngineDenial('https://developers.google.com/search/docs')).toBeUndefined()
    expect(searchEngineDenial('https://docs.example.com/search?q=x')).toBeUndefined()
  })

  test('WebFetch と browser_open で開こうとしたら止める', async ($, on) => {
    explorerEngine(on)
    expect((await $.tool.call({ tool: 'WebFetch', url: 'https://www.google.com/search?q=x', prompt: 'p' } as never)).deny).toContain('WebSearch')
    expect((await $.tool.call({ tool: 'mcp__nt-developer__browser_open', url: 'https://www.bing.com/search?q=x' } as never)).deny).toContain('WebSearch')
    expect((await $.tool.call({ tool: 'WebFetch', url: 'https://example.com', prompt: 'p' } as never)).deny).toBeUndefined()
  })
})
