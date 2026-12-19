import { describe, expect, test } from 'claude-code/testing'
import { REQUIRED_PR_SECTIONS } from '../shell/pr-body'
import { prSectionsDenial } from './pr-rules'

const FULL = REQUIRED_PR_SECTIONS.map(s => `## ${s}\n\nなし（テスト）`).join('\n\n')

/** gh api user は me、gh pr view は author と body を返す偽物。 */
function prEngine(author: string, body: string, viewed: string[] = []) {
  return {
    process: {
      run: async (argv: string[]) => {
        if (argv[0] === 'gh' && argv[1] === 'api') return { exitCode: 0, stdout: 'me\n', stderr: '' }
        if (argv[0] !== 'gh' || argv[2] !== 'view') return { exitCode: 1, stdout: '', stderr: '' }
        viewed.push(argv.join(' '))

        return { exitCode: 0, stdout: JSON.stringify({ author: { login: author }, body }), stderr: '' }
      },
    },
  } as never
}

async function check($: never, command: string): Promise<string | undefined> {
  return prSectionsDenial($, { command, stripped: command, cwd: '/repo' })
}

describe('PR の節の検査', () => {
  test('自分の PR を Ready にする・マージするとき、無い節を挙げて止める', async () => {
    const $ = prEngine('me', FULL.replace('## 動作確認内容', '## 後で'))
    for (const command of ['gh pr ready 12', 'gh pr merge 12 --merge', 'gh pr ready']) {
      expect(await check($, command)).toContain('「## 動作確認内容」')
    }
  })

  test('4つの節が揃っていれば、設計の判断・対象チケット・マージ後にやることが無くても通す', async () => {
    const $ = prEngine('me', FULL)
    expect(await check($, 'gh pr ready 12')).toBeUndefined()
  })

  test('条件付きの節が「なし」だけなら、見出しごと消させて止める', async () => {
    for (const tail of ['## マージ後にやること\n\nなし（main マージで自動デプロイ）', '## 懸念点\n- なし', '## マージ後にやること\nなし\n\n## 懸念点\nなし。']) {
      const denial = await check(prEngine('me', `${FULL}\n\n${tail}`), 'gh pr merge 12 --merge')
      expect(denial).toContain('見出しごと消せ')
    }
    expect(await check(prEngine('me', `${FULL}\n\n## マージ後にやること\nなし\n\n## 懸念点\nなし`), 'gh pr ready 12')).toContain('「## マージ後にやること」・「## 懸念点」')
  })

  test('条件付きの節に「なし」以外の中身があれば・常に書く節の「なし（理由）」は通す', async () => {
    for (const tail of ['## マージ後にやること\n- [ ] 本番で X を開き Y が出る', '## 懸念点\nなしにできない点として Z が残る\n- Z の負荷', '## マージ後にやること\n```\nなし\n```\n- [ ] 本番で確かめる']) {
      expect(await check(prEngine('me', `${FULL}\n\n${tail}`), 'gh pr ready 12')).toBeUndefined()
    }
  })

  test('他人の PR・Draft に戻す操作・関係ないコマンドは通す', async () => {
    const viewed: string[] = []
    const $ = prEngine('other', '', viewed)
    expect(await check($, 'gh pr merge 12 --merge')).toBeUndefined()
    expect(await check($, 'gh pr ready 12 --undo')).toBeUndefined()
    expect(await check($, 'gh pr view 12')).toBeUndefined()
    expect(viewed).toHaveLength(1)
  })

  test('同じコマンドで本文を書き換えて Ready・マージする形は、本文を読まずに分けて打たせる', async () => {
    const viewed: string[] = []
    const $ = prEngine('me', FULL, viewed)
    for (const command of [
      "cat > /tmp/b.md <<'EOF'\n## 変更概要\nEOF\ngh pr edit 12 --body-file /tmp/b.md && gh pr ready 12",
      'gh pr edit --body x && gh pr ready',
      'gh pr edit 12 -F /tmp/b.md && gh pr ready',
      'gh pr edit -b x && gh pr ready 12',
    ]) {
      expect(await check($, command)).toContain('gh pr ready を別の Bash に分けて')
    }
    expect(await check($, 'gh pr edit 12 --body-file /tmp/b.md && gh pr merge 12 --merge')).toContain('マージを別の Bash に分けて')
    expect(viewed).toHaveLength(0)
  })

  test('本文を書き換えない edit・別の PR の Ready・Draft に戻す操作は、分けさせない', async () => {
    const $ = prEngine('me', FULL)
    for (const command of ['gh pr edit 12 --add-label x && gh pr ready 12', 'gh pr edit 13 --body x && gh pr ready 12', 'gh pr edit 12 --body x && gh pr ready 12 --undo']) {
      expect(await check($, command)).toBeUndefined()
    }
    expect(await check(prEngine('me', '## 決めたこと'), 'gh pr edit 13 --body x && gh pr ready 12')).toContain('PR #12')
  })
})
