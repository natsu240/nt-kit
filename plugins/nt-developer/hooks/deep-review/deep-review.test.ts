import { describe, expect, mock, test } from 'claude-code/testing'
import { cancelledAgents, cancelledStep, isReadOnlySpecTool, ReviewCancelled, waitFor } from './agents'
import { askAboutCarriedOver, blocksApproval, CARRIED_OVER_REASON, classify, normalizeFinding, OUT_OF_SCOPE_NOTE, rulesFindings, deferDetails, MACRO_ENGINE, SECOND_LIMIT_WARNING, sortFindings, fingerprint, isBotLogin, isDocsOrLockOnly, mergeByFingerprint, parseReviewerOutput, parseVerifierOutput, type ClassifiedFinding, type Finding, type RawFinding } from './findings'
import { collectHistory, historyKeywords, relatedPrNumbers } from './history'
import { collectOpenPrs, overlappingPrs, type OpenPr } from './open-prs'
import { changedFilesOf, librariesInDiff, personalRulePaths, type Prepared } from './prepare'
import { applyDecisions, previousOpenFindings, RESURFACED_REASON, resurfaceDeferred, type ReviewRecord, type RunRecord } from './record'
import { decideResultText, decisionOf, deliveryText, parseCommandArgs } from './register'
import { legacySourceText, loadRepoConfig, specSourcesText } from './repo-config'
import { DEFERRED_SECTION, renderGuide, renderReport } from './report'
import { anchorExistedAt, anchorOf, applyRuntime, designReviewer, designSection, INCREMENTAL_SECTION, parseAgentFile, reviewerRequest, specSections, touchedByDiff, verifierRequest } from './run'
import { OPEN_PRS_RULE, RULES_FINDINGS_SECTION, URGENCY_SECTION } from './sections'
import { composeUrls, envFileFor, isLocalAppUrl, runsSomething, settleBrowserChecks, settleRequestChecks, type RuntimeCheck } from './runtime'
import { callWhenConnected } from '../shell/mcp'

const base: RawFinding = { file: 'app/A.php', line: 10, category: 'bug', trigger: 'app/A.php:10', depends_on_intent: false, description: '空のときに落ちる', evidence: 'A.php:10', impact: '画面を開いた利用者が毎回エラーを見る' }

function finding(id: string, over: Partial<Finding> = {}): Finding {
  return { ...base, id, engines: ['claude'], ...over }
}

describe('振り分け', () => {
  test('security の指摘は検証役が却下しても「ユーザーに聞く」に残る', async () => {
    const [f] = classify([finding('a', { category: 'security' })], [{ id: 'a', decision: 'reject', reason: '誤り' }], false)
    expect(f?.decision).toBe('ask')
  })

  test('検証役が approve を止めないと判定した security の却下は、「ユーザーに聞く」に回しても止めない判定が残る', async () => {
    const [f] = classify([finding('a', { category: 'security' })], [{ id: 'a', decision: 'reject', reason: '誤り', blocks_approval: false }], false)
    expect([f?.decision, f && blocksApproval(f)]).toEqual(['ask', false])
  })

  test('前提・設計の指摘は検証役が却下しても「ユーザーに聞く」に残る', async () => {
    const [f] = classify([finding('a', { category: 'design' })], [{ id: 'a', decision: 'reject', reason: 'PR の範囲外' }], false)
    expect(f?.decision).toBe('ask')
  })

  test('前提・設計の指摘は検証役が採用にしても「ユーザーに聞く」に回る', async () => {
    const [f] = classify([finding('a', { category: 'design' })], [{ id: 'a', decision: 'adopt', reason: '' }], false)
    expect(f?.decision).toBe('ask')
  })

  test('検証役が分類を前提・設計に変えた指摘は、その分類で「ユーザーに聞く」に回る', async () => {
    const [f] = classify([finding('a')], [{ id: 'a', decision: 'ask', reason: '目的がぶつかる', category: 'design' }], false)
    expect([f?.category, f?.decision]).toEqual(['design', 'ask'])
  })

  test('security と前提・設計以外の却下はそのまま却下になる', async () => {
    const [f] = classify([finding('a')], [{ id: 'a', decision: 'reject', reason: '誤り' }], false)
    expect(f?.decision).toBe('reject')
  })

  test('検証役の判定が無い指摘は「ユーザーに聞く」に回る', async () => {
    const [f] = classify([finding('a')], [], false)
    expect(f?.decision).toBe('ask')
  })

  test('軽いレビューでは採用の判定があっても全件「ユーザーに聞く」になる', async () => {
    const [f] = classify([finding('a')], [{ id: 'a', decision: 'adopt', reason: '' }], true)
    expect(f?.decision).toBe('ask')
  })

  test('approve を止めないのは検証役が止めないと判定したものだけで、直させる指摘も止めない判定に従い、判定の無いものは止める', async () => {
    const verdicts = [
      { id: 'q', decision: 'confirm' as const, reason: '', blocks_approval: false },
      { id: 'a', decision: 'adopt' as const, reason: '', blocks_approval: false },
      { id: 'm', decision: 'ask' as const, reason: '', blocks_approval: false },
      { id: 'd', decision: 'ask' as const, reason: '', blocks_approval: false },
      { id: 'n', decision: 'confirm' as const, reason: '' },
    ]
    const findings = [finding('q'), finding('a'), finding('m', { category: 'design', engines: [MACRO_ENGINE] }), finding('d', { category: 'design' }), finding('n'), finding('x')]
    expect(classify(findings, verdicts, false).map(blocksApproval)).toEqual([false, false, false, false, true, true])
  })

  test('動かして再現した確認は、approve を止めるものだけ直させる指摘に上げる', async () => {
    const check: RuntimeCheck = { id: 'a', result: 'reproduced', procedure: '', observation: '' }
    expect(applyRuntime({ ...finding('a'), decision: 'confirm', reason: 'r' }, check).decision).toBe('adopt')
    expect(applyRuntime({ ...finding('a'), decision: 'confirm', reason: 'r', blocks_approval: false }, check).decision).toBe('confirm')
  })

  test('前提・設計の担当の指摘が approve を止めない回は、細部を後回しにしない', async () => {
    const macro = { ...finding('m', { category: 'design', engines: [MACRO_ENGINE] }), decision: 'confirm' as const, reason: '', blocks_approval: false as const }
    const detail = { ...finding('d'), decision: 'adopt' as const, reason: '' }
    expect(deferDetails<ClassifiedFinding>([macro, detail]).some(f => f.deferred)).toBe(false)
  })

  test('前回からあった行への指摘は、採用・聞く・作者に確認のどれでも「ユーザーに聞く」になり、作者に選ばせる一文が付く', async () => {
    const classified = [finding('a'), finding('b'), finding('c')].map((f, i) => ({ ...f, decision: (['adopt', 'ask', 'confirm'] as const)[i]!, reason: '根拠' }))
    const result = askAboutCarriedOver(classified, new Set(['a', 'b', 'c']))
    expect(result.map(f => f.decision)).toEqual(['ask', 'ask', 'ask'])
    expect(result.map(f => f.reason)).toEqual(Array(3).fill(`根拠／${CARRIED_OVER_REASON}`))
  })

  test('前回からあった行への指摘でも、却下は却下のまま残る', async () => {
    const [f] = askAboutCarriedOver([{ ...finding('a'), decision: 'reject' as const, reason: '誤り' }], new Set(['a']))
    expect([f?.decision, f?.reason]).toEqual(['reject', '誤り'])
  })

  test('前回からあった行でない指摘は判定も理由も変わらない', async () => {
    const [f] = askAboutCarriedOver([{ ...finding('a'), decision: 'adopt' as const, reason: '根拠' }], new Set(['b']))
    expect([f?.decision, f?.reason]).toEqual(['adopt', '根拠'])
  })

  test('起点行の場所は trigger の場所を優先し、無ければ file と line を使う', async () => {
    expect(anchorOf({ ...base, trigger: './app/B.php:L20 で呼ぶ' })).toEqual({ file: 'app/B.php', line: 20 })
    expect(anchorOf({ ...base, trigger: '' })).toEqual({ file: 'app/A.php', line: 10 })
    expect(anchorOf({ ...base, trigger: '', line: 0 })).toBeUndefined()
  })

  test('前回からの差分で変わった行と、行を消した位置の直前・直後の行は差分に触れた行になる', async () => {
    const diff = '@@ -3,2 +3,3 @@\n-a\n+b\n@@ -10,2 +11,0 @@\n-c\n'
    expect([2, 3, 5, 6, 10, 11, 12, 13].map(line => touchedByDiff(diff, line))).toEqual([false, true, true, false, false, true, true, false])
    expect(touchedByDiff('@@ -7 +7 @@\n-a\n+b\n', 7)).toBe(true)
  })

  test('起点行が前回からあったかは、差分に触れず、書いたコミットが前回のコミットの祖先のときだけ真になる', async () => {
    const reply = (stdout: string, exitCode = 0) => ({ exitCode, stdout, stderr: '' })
    const engine = (o: { diff?: string; blame?: ReturnType<typeof reply>; ancestor?: boolean }) =>
      ({
        process: {
          run: async (argv: string[]) => {
            const command = argv[3]
            if (command === 'diff') return reply(o.diff ?? '')
            if (command === 'blame') return o.blame ?? reply('abc123 10 10 1\nauthor x\n')
            if (command === 'merge-base') return reply('', o.ancestor === false ? 1 : 0)
            return reply('', 1)
          },
        },
      }) as never
    const f = { ...base, trigger: 'app/A.php:10' }
    expect(await anchorExistedAt(engine({}), '/wt', 'last', f)).toBe(true)
    expect(await anchorExistedAt(engine({ diff: '@@ -11,1 +10,0 @@\n-x\n' }), '/wt', 'last', f)).toBe(false)
    expect(await anchorExistedAt(engine({ blame: reply('', 128) }), '/wt', 'last', f)).toBe(false)
    expect(await anchorExistedAt(engine({ blame: reply('0000000000000000000000000000000000000000 10 10 1\n') }), '/wt', 'last', f)).toBe(false)
    expect(await anchorExistedAt(engine({ ancestor: false }), '/wt', 'last', f)).toBe(false)
  })
})

describe('指紋', () => {
  test('行番号がずれても起点行の文字列が同じなら同じ指紋になる', async () => {
    const a = await fingerprint({ ...base, line: 10 }, '  if ($x)   {')
    const b = await fingerprint({ ...base, line: 42 }, 'if ($x) {')
    expect(a).toBe(b)
  })

  test('category が違えば別の指紋になる', async () => {
    const a = await fingerprint(base, 'if ($x) {')
    const b = await fingerprint({ ...base, category: 'spec' }, 'if ($x) {')
    expect(a === b).toBe(false)
  })

  test('同じ指紋は1件にまとめ、見つけたエンジンを集める', async () => {
    const merged = mergeByFingerprint([
      { finding: base, engine: 'claude', fingerprint: 'f'.repeat(64) },
      { finding: base, engine: 'codex', fingerprint: 'f'.repeat(64) },
    ])
    expect(merged.length).toBe(1)
    expect(merged[0]?.engines).toEqual(['claude', 'codex'])
  })
})

describe('答えの読み取り', () => {
  test('前置きとコードフェンスが付いていてもレビュアーの JSON を読める', async () => {
    const out = parseReviewerOutput('結果です\n```json\n{"findings": [{"file": "a.ts", "line": 1, "category": "spec", "description": "x", "impact": "y"}], "previous_status": []}\n```')
    expect(out?.findings[0]?.category).toBe('spec')
  })

  test('知らない category は other になる', async () => {
    const out = parseReviewerOutput('{"findings": [{"file": "a.ts", "line": 1, "category": "style", "description": "x", "impact": "y"}]}')
    expect(out?.findings[0]?.category).toBe('other')
  })

  test('困る人（impact）が空・無い指摘は捨てる', async () => {
    const out = parseReviewerOutput('{"findings": [{"file": "a.ts", "description": "x", "impact": " "}, {"file": "b.ts", "description": "x"}, {"file": "c.ts", "description": "x", "impact": "利用者が困る"}]}')
    expect(out?.findings.map(f => f.file)).toEqual(['c.ts'])
    const verified = parseVerifierOutput('{"verdicts": [], "new_findings": [{"file": "a.ts", "description": "x"}]}')
    expect(verified?.new_findings).toEqual([])
  })

  test('前回の指摘の取り下げを読み、直った指摘は取り下げにしない', async () => {
    const out = parseReviewerOutput('{"findings": [], "previous_status": [{"id": "a", "fixed": false, "withdrawn": true, "note": "反論に筋が通る"}, {"id": "b", "fixed": true, "withdrawn": true, "note": ""}]}')
    expect(out?.previous_status.map(p => [p.id, p.fixed, p.withdrawn])).toEqual([['a', false, true], ['b', true, false]])
  })

  test('findings が無い答えは読めないものとして扱う', async () => {
    expect(parseReviewerOutput('指摘はありません')).toBe(undefined)
  })

  test('検証役の「作者に確認」の判定をそのまま読む', async () => {
    const out = parseVerifierOutput('{"verdicts": [{"id": "a", "decision": "confirm", "reason": ""}], "new_findings": []}')
    expect(out?.verdicts[0]?.decision).toBe('confirm')
  })

  test('検証役の approve を止めない判定は false のときだけ読む', async () => {
    const out = parseVerifierOutput('{"verdicts": [{"id": "a", "decision": "confirm", "reason": "", "blocks_approval": false}, {"id": "b", "decision": "confirm", "reason": "", "blocks_approval": "no"}], "new_findings": []}')
    expect(out?.verdicts.map(v => v.blocks_approval)).toEqual([false, undefined])
  })

  test('検証役が足した指摘の approve を止めない判定も false のときだけ読む', async () => {
    const out = parseVerifierOutput('{"verdicts": [], "new_findings": [{"file": "a.ts", "description": "x", "impact": "y", "blocks_approval": false}, {"file": "b.ts", "description": "x", "impact": "y", "blocks_approval": true}]}')
    expect(out?.new_findings.map(f => f.blocks_approval)).toEqual([false, undefined])
  })

  test('検証役の判定の category は design のときだけ読む', async () => {
    const out = parseVerifierOutput('{"verdicts": [{"id": "a", "decision": "ask", "reason": "", "category": "design"}, {"id": "b", "decision": "ask", "reason": "", "category": "bug"}], "new_findings": []}')
    expect(out?.verdicts.map(v => v.category)).toEqual(['design', undefined])
  })

  test('検証役が分類を下げても、前提・設計と security の指摘は「ユーザーに聞く」に残る', async () => {
    const out = parseVerifierOutput('{"verdicts": [{"id": "a", "decision": "adopt", "reason": "", "category": "bug"}, {"id": "b", "decision": "reject", "reason": "", "category": "other"}], "new_findings": []}')
    const classified = classify([finding('a', { category: 'design' }), finding('b', { category: 'security' })], out?.verdicts ?? [], false)
    expect(classified.map(f => [f.category, f.decision])).toEqual([['design', 'ask'], ['security', 'ask']])
  })

  test('検証役の知らない判定は「ユーザーに聞く」として読む', async () => {
    const out = parseVerifierOutput('{"verdicts": [{"id": "a", "decision": "maybe", "reason": ""}], "new_findings": []}')
    expect(out?.verdicts[0]?.decision).toBe('ask')
  })

  test('検証役の急ぎの判定は urgent が真偽値のときだけ読む', async () => {
    const urgencyOf = (json: string) => parseVerifierOutput(`{"verdicts": [], "new_findings": [], ${json}}`)?.urgency
    expect(urgencyOf('"urgency": {"urgent": true, "reason": "r"}')).toEqual({ urgent: true, reason: 'r' })
    expect(urgencyOf('"urgency": {"urgent": "yes", "reason": "r"}')).toBe(undefined)
    expect(urgencyOf('"x": 1')).toBe(undefined)
  })

})

describe('軽いレビューの判定', () => {
  test('docs 配下・README・ロックファイルだけなら軽いレビューにする', async () => {
    expect(isDocsOrLockOnly(['docs/a.md', 'README.md', 'composer.lock', 'web/package-lock.json'])).toBe(true)
  })

  test('SKILL.md など docs 配下でない .md を含めば通常のレビューにする', async () => {
    expect(isDocsOrLockOnly(['docs/a.md', 'plugins/x/skills/y/SKILL.md'])).toBe(false)
  })

  test('gh が返す GitHub App の作者名を bot として扱う', async () => {
    expect(isBotLogin('app/dependabot')).toBe(true)
    expect(isBotLogin('me')).toBe(false)
  })

  test('変更が無ければ軽いレビューにしない', async () => {
    expect(isDocsOrLockOnly([])).toBe(false)
  })
})

describe('準備', () => {
  test('差分から変更後のパスと削除したファイルを拾う', async () => {
    const diff = ['diff --git a/a.ts b/a.ts', '--- a/a.ts', '+++ b/a.ts', 'diff --git a/old.ts b/old.ts', '--- a/old.ts', '+++ /dev/null'].join('\n')
    expect(changedFilesOf(diff)).toEqual(['a.ts', 'old.ts'])
  })

  test('他人の変更には判断軸だけを渡し、書き方の個人ルールは自分の変更にだけ渡す', async () => {
    const o = { hasRulesSkill: false, hasCdk: true, changedFiles: ['a.tsx', '.github/workflows/ci.yml'] }
    expect(personalRulePaths('/p', { ...o, isOwnChange: false })).toEqual(['/p/references/quality-axes.md'])
    expect(personalRulePaths('/p', { ...o, isOwnChange: true })).toEqual([
      '/p/references/quality-axes.md',
      '/p/skills/code-style/SKILL.md',
      '/p/skills/code-style-baseline/SKILL.md',
      '/p/skills/code-style-frontend/SKILL.md',
      '/p/skills/code-style-cicd/SKILL.md',
      '/p/skills/code-style-cdk/SKILL.md',
    ])
  })

  test('差分で使うライブラリだけを版つきで拾う', async () => {
    const diff = ['+use Illuminate\\Support\\Str;', "+import { ref } from 'vue'", "+import x from '@scope/pkg/sub'", " import y from 'unused'"].join('\n')
    const libs = librariesInDiff(
      diff,
      { packages: [{ name: 'laravel/framework', version: 'v11.0.0', autoload: { 'psr-4': { 'Illuminate\\': '' } } }, { name: 'other/pkg', version: '1.0.0', autoload: { 'psr-4': { 'Other\\': '' } } }] },
      { packages: { 'node_modules/vue': { version: '3.5.0' }, 'node_modules/@scope/pkg': { version: '2.0.0' }, 'node_modules/unused': { version: '1.0.0' } } },
    )
    expect(libs).toEqual(['@scope/pkg 2.0.0（npm）', 'laravel/framework v11.0.0（composer）', 'vue 3.5.0（npm）'])
  })
})

describe('仕様の URL', () => {
  test('依頼文では取得済みの仕様に元の URL を添え、置き場所の一覧は検索が要る仕様と別の節にする', async () => {
    const parts = specSections([{ url: 'https://docs.google.com/spreadsheets/d/A', path: '/out/a.txt' }], [], '## 仕様書\n- QA')
    expect(parts).toEqual(['## 仕様（取得済み）\n\n- /out/a.txt（https://docs.google.com/spreadsheets/d/A）', '## 仕様の置き場所と位置づけ（「仕様（取得済み）」に無い資料は MCP で探して読め。どれも位置づけに従って使え）\n\n## 仕様書\n- QA'])
  })

  test('取得した仕様が無くても置き場所の一覧は MCP で探す対象として渡す', async () => {
    const parts = specSections([], [], '## 仕様書\n- QA')
    expect(parts).toEqual(['## 仕様の置き場所と位置づけ（「仕様（取得済み）」に無い資料は MCP で探して読め。どれも位置づけに従って使え）\n\n## 仕様書\n- QA'])
  })
})

describe('MCP の呼び出し', () => {
  const REQUEST = { servers: ['claude.ai Notion', 'notion'], tool: 'notion-fetch', args: { id: 'x' } }

  /** 名前が connected のサーバーだけが答え、ほかはつながっていないと投げる MCP と、すぐ終わる sleep を持つ偽物。 */
  const fakeMcp = (connected: string, called: string[] = []) =>
    ({
      mcp: {
        call: async (server: string) => {
          called.push(server)
          if (server !== connected) throw new Error(`no connected MCP tool for ${server}`)
          return { content: [{ type: 'text', text: 'ok' }] }
        },
      },
      process: { run: async () => ({ exitCode: 0, stdout: '', stderr: '' }) },
    }) as never

  test('claude.ai のコネクタが無ければ --mcp-config で読ませた同じサービスの MCP を呼ぶ', async () => {
    const called: string[] = []
    const result = await callWhenConnected(fakeMcp('notion', called), REQUEST)
    expect(called).toEqual(['claude.ai Notion', 'notion'])
    expect(result.content).toEqual([{ type: 'text', text: 'ok' }])
  })

  test('どのサーバーにもつながらないまま中止の合図が来たら、待つのをやめて中止として投げる', async () => {
    const control = new AbortController()
    control.abort('新しいコミットの自動レビューが始まった')
    await expect(callWhenConnected(fakeMcp('none'), REQUEST, control.signal)).rejects.toBeInstanceOf(ReviewCancelled)
  })

  test('どのサーバーにもつながらないまま待ち時間を過ぎたら、つながらなかったエラーを投げる', async () => {
    await expect(callWhenConnected(fakeMcp('none'), REQUEST, undefined, 0)).rejects.toThrow('no connected MCP tool')
  })
})

describe('レビュアーに渡す MCP ツール', () => {
  test('仕様の検索・取得に使う読み取りのツールは渡す', async () => {
    for (const tool of ['mcp__claude_ai_Notion__notion-fetch', 'mcp__notion__notion-fetch', 'mcp__linear__get_issue', 'mcp__claude_ai_Notion__notion-search', 'mcp__claude_ai_Slack__slack_read_thread', 'mcp__claude_ai_Linear__list_issues', 'mcp__claude_ai_Figma__get_design_context']) {
      expect(isReadOnlySpecTool(tool)).toBe(true)
    }
  })

  test('書き込み・送信のツールは渡さない', async () => {
    for (const tool of ['mcp__claude_ai_Slack__slack_send_message', 'mcp__slack__slack_send_message', 'mcp__claude_ai_Notion__notion-update-view', 'mcp__claude_ai_Notion__notion-create-pages', 'mcp__claude_ai_Linear__save_issue', 'mcp__claude_ai_Figma__use_figma']) {
      expect(isReadOnlySpecTool(tool)).toBe(false)
    }
  })

  test('仕様に関係しないサーバーのツールは渡さない', async () => {
    expect(isReadOnlySpecTool('mcp__plugin_nt-developer_sample-db__search_mansions')).toBe(false)
  })
})

describe('実行確認の跡', () => {
  const check = (over: Partial<RuntimeCheck> = {}): RuntimeCheck => ({ id: 'a', result: 'reproduced', procedure: '', observation: '', commands: [], ...over })
  const bash = (command: string) => ({ tool: 'Bash', input: { command } })

  test('ファイルを読んだだけのやり取りで reproduced と答えたら unverified に直す', async () => {
    const uses = [{ tool: 'Read', input: { file_path: '/r/A.vue' } }, bash('grep -rl PageTopLink /r/html | wc -l')]
    const [c] = settleRequestChecks([check({ commands: ['grep -rl PageTopLink /r/html | wc -l'] })], uses)
    expect(c?.result).toBe('unverified')
  })

  test('リクエストを実行し、その文字列を commands に写した判定はそのまま残す', async () => {
    const command = "curl -s -o /dev/null -w '%{http_code}' http://127.0.0.1:30080/property"
    const [c] = settleRequestChecks([check({ result: 'not_reproduced', commands: [command] })], [bash(command)])
    expect(c?.result).toBe('not_reproduced')
  })

  test('やり取りに無いコマンドを commands に書いた判定は unverified に直す', async () => {
    const [c] = settleRequestChecks([check({ commands: ['docker compose exec web php artisan test'] })], [bash('ls /r')])
    expect(c?.result).toBe('unverified')
  })

  test('包むコマンドの中で読むだけのコマンドは、動かしたことにしない', async () => {
    for (const command of ['docker compose exec web cat html/resources/js/Editor.vue', 'bash -c "grep -r PageTopLink html"', 'docker compose --project-directory /r exec -T -w /var/www/html web grep -r x .', 'timeout 10 cat a.txt']) {
      expect(runsSomething(command)).toBe(false)
    }
  })

  test('包むコマンドの中で動かしたコマンドは、動かしたことにする', async () => {
    for (const command of ['docker compose exec web php artisan test --filter=EditorTest', 'ls routes | xargs -I {} curl -s http://127.0.0.1:30080/{}', 'docker compose run --rm web npm test', 'env APP_ENV=testing php artisan test']) {
      expect(runsSomething(command)).toBe(true)
    }
  })

  test('画面を開いていない画面担当の判定は unverified に直し、開いていれば残す', async () => {
    expect(settleBrowserChecks([check()], [bash('orca snapshot')])[0]?.result).toBe('unverified')
    expect(settleBrowserChecks([check()], [{ tool: 'mcp__nt-developer__browser_open', input: {} }])[0]?.result).toBe('reproduced')
  })
})

describe('アプリの状態', () => {
  test('.env の見本から置くべき .env を決め、見本でないファイルは外す', async () => {
    expect(envFileFor('html/.env.example')).toBe('html/.env')
    expect(envFileFor('.env.testing.example')).toBe('.env.testing')
    expect(envFileFor('html/env.php')).toBe(undefined)
  })

  test('compose の公開ポートを URL にし、公開していないポートは外す', async () => {
    const ps = [
      JSON.stringify({ Service: 'nginx', Publishers: [{ URL: '127.0.0.1', TargetPort: 443, PublishedPort: 30443 }, { URL: '', TargetPort: 9000, PublishedPort: 0 }] }),
      JSON.stringify({ Service: 'web', Publishers: [] }),
    ].join('\n')
    expect(composeUrls(ps)).toEqual({ services: ['nginx', 'web'], ports: [30443], urls: ['https://127.0.0.1:30443'] })
  })

  test('APP_URL は手元のホストか compose が公開したポートを指すときだけ確かめる', async () => {
    expect(isLocalAppUrl('https://ws.local-app.example.jp:30443', [30443])).toBe(true)
    expect(isLocalAppUrl('http://localhost/', [])).toBe(true)
    expect(isLocalAppUrl('https://app.example.jp', [30443])).toBe(false)
    expect(isLocalAppUrl('https://app.example.jp:8443', [30443])).toBe(false)
  })
})

describe('記録', () => {
  const run = (findings: RunRecord['findings'], previous_status: RunRecord['previous_status'] = []): RunRecord => ({
    started_at: '', target: '', mode: 'full', head: '', diff_from: '', is_own_change: true, unattended: false, aborted: '', warnings: [], stages: [], previous_status, findings,
  })

  const recorded = (id: string, over: Partial<RunRecord['findings'][number]> = {}) => ({ ...finding(id), decision: 'ask' as const, reason: '', fingerprint: id, ...over })

  test('直っていない指摘は、出た実行より後の実行が何回あっても追い続ける', async () => {
    const record: ReviewRecord = { repo: 'o/r', key: 'k', last_reviewed_commit: '', runs: [run([recorded('a')]), run([]), run([])] }
    expect(previousOpenFindings(record).map(f => f.id)).toEqual(['a'])
  })

  test('採否は、その指摘が出た一番新しい実行に書き込み、記録に無い id は返す', async () => {
    const record: ReviewRecord = { repo: 'o/r', key: 'k', last_reviewed_commit: '', runs: [run([recorded('a')]), run([recorded('b')])] }
    const result = applyDecisions(record, [{ id: 'a', decision: 'withdrawn' }, { id: 'z', decision: 'adopted' }])
    expect(result).toEqual({ updated: 1, missing: ['z'] })
    expect(record.runs[0]?.findings[0]?.user_decision).toBe('withdrawn')
  })

  test('採否と一緒に渡した理由を記録する', async () => {
    const record: ReviewRecord = { repo: 'o/r', key: 'k', last_reviewed_commit: '', runs: [run([recorded('a')])] }
    applyDecisions(record, [{ id: 'a', decision: 'adopted', reason: '計画のゴールに合う' }])
    expect(record.runs[0]?.findings[0]?.decision_reason).toBe('計画のゴールに合う')
  })

  test('後回しにした指摘は、次の回で直った・取り下げたと返らなければ印を外して今回の指摘に戻し、次の次の回で二重に戻さない', async () => {
    const deferredA = recorded('a', { deferred: true, reason: 'r' })
    const record: ReviewRecord = { repo: 'o/r', key: 'k', last_reviewed_commit: '', runs: [run([deferredA, recorded('b', { deferred: true })])] }
    const previous = previousOpenFindings(record)
    const statuses = [{ id: 'b', fixed: true, withdrawn: false, note: '' }]
    const back = resurfaceDeferred(previous, statuses)
    expect(back.map(f => [f.id, f.deferred, f.reason])).toEqual([['a', undefined, `r／${RESURFACED_REASON}`]])
    record.runs.push(run(back, statuses))
    expect(resurfaceDeferred(previousOpenFindings(record), [])).toEqual([])
  })

  test('再レビューで取り下げた指摘は追わない', async () => {
    const record: ReviewRecord = { repo: 'o/r', key: 'k', last_reviewed_commit: '', runs: [run([recorded('a'), recorded('b')]), run([], [{ id: 'a', fixed: false, withdrawn: true, note: '' }])] }
    expect(previousOpenFindings(record).map(f => f.id)).toEqual(['b'])
  })

  test('直ったと確かめた指摘・取り下げた指摘・却下した指摘は追わない', async () => {
    const record: ReviewRecord = {
      repo: 'o/r', key: 'k', last_reviewed_commit: '',
      runs: [run([recorded('a'), recorded('b', { user_decision: 'withdrawn' }), recorded('c', { decision: 'reject' })]), run([], [{ id: 'a', fixed: true, withdrawn: false, note: '' }])],
    }

    expect(previousOpenFindings(record)).toEqual([])
  })

})

describe('リポジトリ固有の設定', () => {
  test('specSources のオブジェクトを「仕様書」「チケット」の見出しつきの文章にする', async () => {
    const text = specSourcesText({ documents: [{ name: 'QA', url: 'https://example.com/a', role: '受入条件' }], ticket: { idPattern: '[A-Z]+-\\d+', location: 'Notion「課題」' } })
    expect(text).toBe('## 仕様書\n- QA\n  - URL: https://example.com/a\n  - 位置づけ: 受入条件\n\n## チケット\n- ID の形: `[A-Z]+-\\d+`\n- 置き場所: Notion「課題」')
  })

  test('legacySource のオブジェクトを移行元の説明にする', async () => {
    expect(legacySourceText({ path: '/src/old', structure: '構成' })).toBe('移行元は `/src/old` にある。参照専用なので書き込むな。\n\n構成')
  })

  test('画面操作の決まりには browser.login.form.fields の値を入れない', async () => {
    const local = { browser: { url: 'https://x', login: { form: { url: 'https://x/login', fields: { '#password': 'secret' }, submit: 'button' } } } }
    const fs = { exists: async (path: string) => path === '/main/claude.local.json', read: async () => JSON.stringify(local), list: async () => [] }
    const { browserRules } = await loadRepoConfig({ fs } as never, '/wt', '/main')
    expect(browserRules).toContain('https://x/login')
    expect(browserRules).not.toContain('secret')
    expect(browserRules).not.toContain('fields')
  })

})

describe('引数と報告', () => {
  test('/deep-review の引数から対象・比較元・無人実行を読む', async () => {
    expect(parseCommandArgs('123 --base develop --unattended')).toEqual({ target: '123', base_branch: 'develop', unattended: true })
  })

  test('/deep-review の引数から止める指定を読む', async () => {
    expect(parseCommandArgs('--stop')).toEqual({ stop: true })
  })

  test('会話に届ける本文は結果のあとに指示を続ける', async () => {
    expect(deliveryText({ text: '結果', guide: '指示', done: true })).toBe('結果\n\n---\n\n指示')
    expect(deliveryText({ text: '中止した', guide: '', done: false })).toBe('中止した')
  })

  test('画面の答えを採否にし、「その他」の自由記述は本文を残す', async () => {
    expect(decisionOf('a', '採用する')).toEqual({ id: 'a', decision: 'adopted' })
    expect(decisionOf('a', '取り下げる')).toEqual({ id: 'a', decision: 'withdrawn' })
    expect(decisionOf('a', 'テストだけ足して')).toEqual({ id: 'a', decision: 'other', answer: 'テストだけ足して' })
  })

  test('「その他」以外の未決には答えを載せない', async () => {
    expect(decideResultText('/p', 0, [], [{ id: 'a', decision: '' }]).endsWith('\n- a: 未決')).toBe(true)
  })

  test('採否の結果に「その他」で答えた本文を載せる', async () => {
    const text = decideResultText('/p', 1, [], [{ id: 'a', decision: 'adopted' }, { id: 'b', decision: 'other', answer: 'テストだけ足して' }])
    expect(text.includes('- a: 採用')).toBe(true)
    expect(text.includes('- b: 未決（ユーザーの答え: テストだけ足して）')).toBe(true)
  })

  test('他人の PR では「自動で採用」を PR コメントの材料として出す', async () => {
    const text = renderReport({
      target: '1', recordKey: 'pr-1', isOwnChange: false, isLight: false, lightReason: '', diffFrom: 'base', warnings: [], statusLines: [], previousStatus: [],
      findings: [{ ...finding('a'), decision: 'adopt', reason: 'r' }],
    })

    expect(text.includes('自動で採用（PR コメントの材料）（1 件）')).toBe(true)
  })

  test('急ぎの判定があれば結果の冒頭に根拠つきで出す', async () => {
    const render = (urgency?: { urgent: boolean; reason: string }) =>
      renderReport({ target: '1', recordKey: 'pr-1', isOwnChange: false, isLight: false, lightReason: '', diffFrom: 'base', warnings: [], statusLines: [], previousStatus: [], findings: [], ...(urgency ? { urgency } : {}) })
    expect(render({ urgent: true, reason: '決済が全件落ちている' }).includes('- 急ぎ: 急ぎ（決済が全件落ちている）\n')).toBe(true)
    expect(render({ urgent: false, reason: '次のリリースで足りる' }).includes('- 急ぎ: 急ぎでない（次のリリースで足りる）\n')).toBe(true)
    expect(render().includes('- 急ぎ:')).toBe(false)
  })

  test('他人の PR では、窓口が作成者に返した注記を変更の持ち主に添える', async () => {
    const render = (isOwnChange: boolean, authorNote?: string) =>
      renderReport({ target: '1', recordKey: 'pr-1', isOwnChange, ...(authorNote === undefined ? {} : { authorNote }), isLight: false, lightReason: '', diffFrom: 'base', warnings: [], statusLines: [], previousStatus: [], findings: [] })
    expect(render(false, '注記').includes('- 変更の持ち主: 他人（注記）\n')).toBe(true)
    expect(render(false, '').includes('- 変更の持ち主: 他人\n')).toBe(true)
    expect(render(true, '注記').includes('- 変更の持ち主: 自分\n')).toBe(true)
  })

  test('他人の PR の手動レビューでは、却下以外の指摘に approve を止めるかを添える', async () => {
    const text = renderReport({
      target: '1', recordKey: 'pr-1', isOwnChange: false, isLight: false, lightReason: '', diffFrom: 'base', warnings: [], statusLines: [], previousStatus: [],
      findings: [{ ...finding('q'), decision: 'ask', reason: 'r', blocks_approval: false }, { ...finding('a'), decision: 'adopt', reason: 'r' }, { ...finding('j'), decision: 'reject', reason: 'r' }],
    })

    expect(text.includes('- [q] app/A.php:10（誤動作）空のときに落ちる\n  - 困る人: 画面を開いた利用者が毎回エラーを見る\n  - 根拠: A.php:10\n  - 判断: r\n  - approve: 止めずに聞く')).toBe(true)
    expect(text.includes('  - approve: 止める')).toBe(true)
    expect(text.split('  - approve:').length).toBe(3)
  })

  test('自分の変更では「ユーザーに聞く」を出さず、計画を根拠に Claude に採否を決めさせる', async () => {
    const text = renderReport({
      target: '1', recordKey: 'k', isOwnChange: true, isLight: false, lightReason: '', diffFrom: 'base', warnings: [], statusLines: [], previousStatus: [],
      findings: [{ ...finding('a'), decision: 'ask', reason: 'r' }],
    })

    expect(text.includes('ユーザーに聞く')).toBe(false)
    expect(text.includes('## 計画を根拠に採否を決める（1 件）')).toBe(true)
    const guide = renderGuide({ recordKey: 'k', isOwnChange: true }, 'decide')
    expect(guide.includes('ユーザーに聞かず')).toBe(true)
    expect(guide.includes('decisions')).toBe(true)
  })

  test('前提・設計の担当が前提・設計の指摘を出した回だけ、ほかの指摘を security を除いて後回しにする', async () => {
    const macro = { ...finding('m', { category: 'design', engines: [MACRO_ENGINE] }), decision: 'ask' as const, reason: '' }
    const detail = { ...finding('d'), decision: 'adopt' as const, reason: '' }
    const security = { ...finding('s', { category: 'security' }), decision: 'confirm' as const, reason: '' }
    const microDesign = { ...finding('x', { category: 'design' }), decision: 'ask' as const, reason: '' }
    expect(deferDetails<ClassifiedFinding>([macro, detail, security, microDesign]).map(f => [f.id, f.deferred ?? false])).toEqual([['m', false], ['d', true], ['s', false], ['x', false]])
    const macroBug = { ...finding('b', { engines: [MACRO_ENGINE] }), decision: 'adopt' as const, reason: '' }
    expect(deferDetails<ClassifiedFinding>([macroBug, detail]).some(f => f.deferred)).toBe(false)
  })

  test('後回しにした指摘は別の節に出す', async () => {
    const findings = [{ ...finding('d'), decision: 'adopt' as const, reason: 'r', deferred: true as const }, { ...finding('a'), decision: 'confirm' as const, reason: 'r' }]
    const text = renderReport({ target: '1', recordKey: 'pr-1', isOwnChange: false, isLight: false, lightReason: '', diffFrom: 'base', warnings: [], statusLines: [], previousStatus: [], findings })
    expect(text.includes(`## ${DEFERRED_SECTION}（1 件）\n\n- [d]`)).toBe(true)
    expect(text.includes('## 自動で採用（PR コメントの材料）（0 件）')).toBe(true)
    expect(text.includes('  - 困る人: 画面を開いた利用者が毎回エラーを見る')).toBe(true)
  })

  test('前回の指摘の状況に取り下げを出し、困る人の無い過去の記録も空欄で出す', async () => {
    const old = { ...finding('o'), decision: 'reject' as const, reason: 'r' } as Record<string, unknown>
    delete old.impact
    const text = renderReport({
      target: '1', recordKey: 'pr-1', isOwnChange: false, isLight: false, lightReason: '', diffFrom: 'base', warnings: [], statusLines: [],
      previousStatus: [{ id: 'a', fixed: false, withdrawn: true, note: 'n' }], findings: [old as never],
    })

    expect(text.includes('- [a] 取り下げた: n')).toBe(true)
    expect(text.includes('  - 困る人: \n')).toBe(true)
  })

  test('前提・設計の指摘は security より前に並べる', async () => {
    const sorted = sortFindings([finding('a', { category: 'security' }), finding('b', { category: 'bug' }), finding('c', { category: 'design' })])
    expect(sorted.map(f => f.category)).toEqual(['design', 'security', 'bug'])
  })

  test('自分の変更でも、前提・設計の指摘は「ユーザーに聞く」に出し、採否を聞くツールで聞かせる', async () => {
    const r = { target: '', recordKey: 'k', isOwnChange: true }
    const text = renderReport({ ...r, isLight: false, lightReason: '', diffFrom: 'base', warnings: [], statusLines: [], previousStatus: [], findings: [{ ...finding('a', { category: 'design' }), decision: 'ask', reason: 'r' }] })
    expect(text.includes('## ユーザーに聞く（1 件）\n\n- [a]')).toBe(true)
    expect(renderGuide(r, 'decide').includes('questions')).toBe(true)
  })

  test('直し方が複数ある指摘を直し方を選ぶ軸で推させる', async () => {
    const line = '`quality-axes.md` の直し方を選ぶ軸'
    expect(renderGuide({ recordKey: 'k', isOwnChange: true }, 'decide')).toContain(line)
    expect(renderGuide({ recordKey: 'pr-1', isOwnChange: false }, 'decide')).toContain(line)
  })

})

describe('裏で走らせる・止める', () => {
  const REVIEW_TOOL = 'mcp__nt-developer__deep_review'

  /** waitFor が使う $ の呼び出しだけを持つ偽物。 */
  const fakeEngine = (status: string) =>
    ({
      clock: { now: async () => 0 },
      agent: { list: async () => [{ id: 'agent-1', description: 'deep-review: レビュー', status }] },
      session: { messages: async () => [] },
      process: { run: async () => ({ exitCode: 0, stdout: '', stderr: '' }) },
    }) as never

  test('対話中のツール呼び出しは agent を起動せずにすぐ返り、レビューの結果をプロンプトとして届ける', async ($, on) => {
    const clock = mock.clock(on)
    const submitted: string[] = []
    const spawned: string[] = []
    const toasts: string[] = []
    on('ui.toast', ($, e) => (toasts.push(JSON.stringify(e)), { value: {} }) as never)
    on('prompt.submit', ($, e) => {
      submitted.push(e.text)
      return { text: e.text }
    })
    on('agent.spawn', ($, e) => {
      spawned.push(e.prompt)
      return { model: 'haiku' }
    })

    const result = await $.tool.call({ tool: REVIEW_TOOL, target: '1' } as never)
    expect(JSON.stringify(result)).toContain('裏で始めた')
    expect(submitted).toEqual([])

    await clock.advance(1)
    await clock.settle()
    expect(spawned).toEqual([])
    expect(toasts).toEqual([])
    expect(submitted.length).toBe(1)
  })

  test('裏で始めた直後に止めると、レビューを始めず、結果も届けない', async ($, on) => {
    const clock = mock.clock(on)
    const submitted: string[] = []
    on('prompt.submit', ($, e) => {
      submitted.push(e.text)
      return { text: e.text }
    })

    await $.tool.call({ tool: REVIEW_TOOL, target: '1' } as never)
    const stopped = await $.tool.call({ tool: REVIEW_TOOL, stop: true } as never)
    expect(JSON.stringify(stopped)).toContain('1 件止めた')

    await clock.advance(1)
    await clock.settle()
    expect(submitted).toEqual([])
    const after = await $.tool.call({ tool: REVIEW_TOOL, stop: true } as never)
    expect(JSON.stringify(after)).toContain('走っている deep-review は無い')
  })

  test('走っているレビューが無いときに止めると、その旨を返す', async $ => {
    const result = await $.tool.call({ tool: REVIEW_TOOL, stop: true } as never)
    expect(JSON.stringify(result).includes('走っている deep-review は無い')).toBe(true)
  })

  test('中止の合図が来たら agent を待つのをやめ、中止した agent として覚える', async () => {
    const control = new AbortController()
    control.abort('ユーザーが止めた')
    await expect(waitFor(fakeEngine('running'), 'agent-1', 60, control.signal)).rejects.toBeInstanceOf(ReviewCancelled)
    expect(cancelledAgents.has('agent-1')).toBe(true)
    cancelledAgents.delete('agent-1')
  })

  test('タスク一覧などで止められた agent を待っていたら、レビュー全体の中止として投げる', async () => {
    await expect(waitFor(fakeEngine('killed'), 'agent-1', 60)).rejects.toBeInstanceOf(ReviewCancelled)
  })

  test('中止した agent のモデルへのリクエストだけを、送らずにツールを呼ばない答えで終わらせる', async () => {
    cancelledAgents.add('agent-9')
    expect(cancelledStep({ turnId: 't', index: 2, agentId: 'agent-9' })).toEqual({ turnId: 't', index: 2, answer: '', toolUses: [], stopReason: 'end_turn', usage: null })
    expect(cancelledStep({ turnId: 't', index: 0, agentId: 'agent-other' })).toBeUndefined()
    expect(cancelledStep({ turnId: 't', index: 0 })).toBeUndefined()
    cancelledAgents.delete('agent-9')
  })

  test('止められていない agent が失敗したら、中止にせず理由を返す', async () => {
    expect((await waitFor(fakeEngine('failed'), 'agent-1', 60)).reason).toBe('agent が failed で終わった')
  })
})

describe('過去の計画と関連 PR', () => {
  test('チケット ID と変更ファイルのファイル名を重複なく検索語にする', async () => {
    const text = 'update: 編集画面を直す (M-MISC-34 / M-MISC-18)\nPPTC-386 と M-MISC-34'
    expect(historyKeywords(text, ['js/modals/ParkingItemModal.vue', 'js/Components/MessageDialog.vue'])).toEqual(['M-MISC-34', 'M-MISC-18', 'PPTC-386', 'ParkingItemModal.vue', 'MessageDialog.vue'])
  })

  test('チケット ID の無い文章ではファイル名だけを検索語にする', async () => {
    expect(historyKeywords('余白を直す', ['a/b.ts'])).toEqual(['b.ts'])
  })

  test('マージコミットと squash の件名から PR 番号を新しい順に拾い、対象の PR を除く', async () => {
    const subjects = ['Merge pull request #455 from x/y', 'fix: 何か', 'Merge pull request #397 from x/z', 'feat: 追加 (#120)', 'Merge pull request #397 from x/z'].join('\n')
    expect(relatedPrNumbers(subjects, '455', 10)).toEqual(['397', '120'])
  })

  /** git log はファイルごとに subjects を返し、gh pr view は failing の番号だけ失敗させる偽物。 */
  const historyEngine = (subjects: Record<string, string>, failing: string[], calls: string[][], written: Record<string, string>) =>
    ({
      env: { get: async () => '/home' },
      session: { cwd: async () => '/r' },
      fs: { write: async (path: string, text: string) => void (written[path] = text) },
      process: {
        run: async (argv: string[]) => {
          calls.push(argv)
          if (argv[0] === 'git' && argv[3] === 'log') return { exitCode: 0, stdout: subjects[argv[argv.length - 1] ?? ''] ?? '', stderr: '' }
          if (argv[0] === 'gh' && argv[1] === 'issue') return { exitCode: 0, stdout: '[]', stderr: '' }
          if (argv[0] === 'gh' && argv[1] === 'pr') {
            const n = argv[3] ?? ''
            return failing.includes(n) ? { exitCode: 1, stdout: '', stderr: 'not found' } : { exitCode: 0, stdout: JSON.stringify({ title: `t${n}`, body: `b${n}`, url: `u${n}` }), stderr: '' }
          }

          return { exitCode: 0, stdout: '', stderr: '' }
        },
      },
    }) as never

  test('関連 PR はファイルごとに直近3件を first-parent で拾い、重なりと対象の PR と取れなかった PR を除いて一覧に書く', async () => {
    const merge = (ns: number[]) => ns.map(n => `Merge pull request #${n} from x/y`).join('\n')
    const calls: string[][] = []
    const written: Record<string, string> = {}
    const result = await collectHistory(historyEngine({ 'a.ts': merge([9, 8, 7, 6]), 'b.ts': merge([8, 5, 4]) }, ['4'], calls, written), '/r', 'o/r', 'origin/main', '/run', '', ['a.ts', 'b.ts'], '9')
    expect(calls.filter(c => c[3] === 'log').every(c => c.includes('--first-parent'))).toBe(true)
    expect(result.prBodyPaths).toEqual(['/run/history/pr-8.md', '/run/history/pr-7.md', '/run/history/pr-6.md', '/run/history/pr-5.md'])
    expect(written['/run/history/history.md']?.includes('- #8 t8（u8）: /run/history/pr-8.md')).toBe(true)
    expect(written['/run/history/pr-5.md']).toBe('# #5 t5\n\nu5\n\nb5')
  })

  test('関連 PR は合わせて20件で切る', async () => {
    const files = Array.from({ length: 8 }, (_, i) => `f${i}.ts`)
    const subjects = Object.fromEntries(files.map((f, i) => [f, [1, 2, 3].map(k => `x (#${i * 10 + k})`).join('\n')]))
    const result = await collectHistory(historyEngine(subjects, [], [], {}), '/r', 'o/r', 'origin/main', '/run', '', files, '')
    expect(result.prBodyPaths.length).toBe(20)
  })

  test('拾う PR は上限の件数までにする', async () => {
    expect(relatedPrNumbers(['(#1)', '(#2)', '(#3)'].map(s => `x ${s}`).join('\n'), '', 2)).toEqual(['1', '2'])
  })
})

describe('変更ファイルが重なるオープン PR', () => {
  const openPr = (number: number, files: string[], over: Partial<OpenPr> = {}): OpenPr => ({
    number,
    title: `t${number}`,
    body: `b${number}`,
    url: `u${number}`,
    headRefName: `h${number}`,
    baseRefName: 'main',
    files: files.map(path => ({ path })),
    closingIssuesReferences: [],
    ...over,
  })

  test('重なるファイルのある PR だけを重なりの多い順に選び、対象の PR と今のブランチの PR を除く', async () => {
    const prs = [openPr(1, ['a.ts']), openPr(2, ['a.ts', 'b.ts']), openPr(3, ['c.ts']), openPr(4, ['a.ts', 'b.ts']), openPr(5, ['a.ts'], { headRefName: 'mine' })]
    expect(overlappingPrs(prs, ['a.ts', 'b.ts'], '4', 'mine', 10).map(x => [x.pr.number, x.overlap])).toEqual([
      [2, ['a.ts', 'b.ts']],
      [1, ['a.ts']],
    ])
  })

  test('上限の件数で切る', async () => {
    const prs = Array.from({ length: 12 }, (_, i) => openPr(i + 1, ['a.ts']))
    expect(overlappingPrs(prs, ['a.ts'], '', 'x', 10).length).toBe(10)
  })

  /** gh pr list は prs を、gh pr diff は failing の番号だけ失敗させ、gh issue view は Issue を返す偽物。 */
  const openPrEngine = (list: { exitCode: number; stdout: string }, failing: string[], written: Record<string, string>) =>
    ({
      fs: { write: async (path: string, text: string) => void (written[path] = text) },
      process: {
        run: async (argv: string[]) => {
          if (argv[0] === 'gh' && argv[1] === 'pr' && argv[2] === 'list') return { ...list, stderr: 'boom' }
          if (argv[0] === 'gh' && argv[1] === 'pr' && argv[2] === 'diff') {
            const n = argv[3] ?? ''
            return failing.includes(n) ? { exitCode: 1, stdout: '', stderr: 'x' } : { exitCode: 0, stdout: `diff --git a/a.ts b/a.ts\n+d${n}`, stderr: '' }
          }

          if (argv[0] === 'gh' && argv[1] === 'issue') return { exitCode: 0, stdout: JSON.stringify({ title: `i${argv[3]}`, body: `ib${argv[3]}` }), stderr: '' }
          return { exitCode: 0, stdout: '', stderr: '' }
        },
      },
    }) as never

  test('重なる PR ごとに本文・紐づく Issue・差分を書き、差分を取れなかった PR を飛ばす', async () => {
    const written: Record<string, string> = {}
    const prs = [openPr(7, ['a.ts'], { closingIssuesReferences: [{ number: 70 }] }), openPr(8, ['a.ts'])]
    const result = await collectOpenPrs(openPrEngine({ exitCode: 0, stdout: JSON.stringify(prs) }, ['8'], written), '/r', '/run', ['a.ts'], '', 'mine')
    expect(result.prPaths).toEqual(['/run/open-prs/pr-7.md'])
    expect(result.listPath).toBe('/run/open-prs/open-prs.md')
    const text = written['/run/open-prs/pr-7.md'] ?? ''
    expect(['b7', '### #70 i70\n\nib70', '+d7'].every(s => text.includes(s))).toBe(true)
  })

  test('重なる PR が無ければ何もファイルを書かない', async () => {
    const written: Record<string, string> = {}
    const result = await collectOpenPrs(openPrEngine({ exitCode: 0, stdout: JSON.stringify([openPr(1, ['z.ts'])]) }, [], written), '/r', '/run', ['a.ts'], '', 'mine')
    expect([result.listPath, result.error, Object.keys(written).length]).toEqual(['', '', 0])
  })

  test('一覧を取れなければ理由を返す', async () => {
    const result = await collectOpenPrs(openPrEngine({ exitCode: 1, stdout: '' }, [], {}), '/r', '/run', ['a.ts'], '', 'mine')
    expect(result.error.startsWith('オープン PR の一覧を取れなかった')).toBe(true)
  })

  const prepared = (over: Partial<Prepared>): Prepared =>
    ({
      projectRoot: '/r',
      diffFrom: 'base',
      diffPath: '/run/diff.txt',
      rulesPath: '/run/rules.md',
      personalRuleFiles: [],
      qualityAxesPath: '',
      prContextPath: '',
      planPath: '',
      specs: [],
      searchOnlySpecUrls: [],
      repoConfig: { specSources: '', legacySource: '' },
      historyPath: '',
      historyPrPaths: [],
      libraries: [],
      docFiles: [],
      openPrsPath: '',
      openPrPaths: [],
      ...over,
    }) as unknown as Prepared

  test('再レビューの回だけ依頼文に再レビューの節を足し、前提・設計の担当は最初の通常のレビューだけで走らせる', async () => {
    expect(reviewerRequest(prepared({ isIncremental: true }), []).includes(INCREMENTAL_SECTION)).toBe(true)
    expect(reviewerRequest(prepared({ isIncremental: false }), []).includes('## 再レビュー')).toBe(false)
    const base = { isIncremental: false, isLight: false, isOwnChange: false, planPath: '' }
    expect([designReviewer(base), designReviewer({ ...base, isIncremental: true }), designReviewer({ ...base, isLight: true })]).toEqual(['macro', 'none', 'none'])
  })

  test('計画のある自分の変更だけ、前提・設計を別の担当でなくレビュアーに見させる', () => {
    const base = { isIncremental: false, isLight: false, isOwnChange: true, planPath: '/run/plan.md' }
    expect([designReviewer(base), designReviewer({ ...base, planPath: '' }), designReviewer({ ...base, isOwnChange: false }), designReviewer({ ...base, isIncremental: true })]).toEqual(['reviewer', 'macro', 'macro', 'none'])
    expect(reviewerRequest(prepared({}), [], true, '/plugin/agents/design-reviewer.md').includes(designSection('/plugin/agents/design-reviewer.md'))).toBe(true)
    expect(reviewerRequest(prepared({}), []).includes('## 前提・設計')).toBe(false)
  })

  test('agent ファイルを frontmatter の model・effort・tools と本文に分ける', async () => {
    const parsed = parseAgentFile('---\nname: x\ntools: Read, WebSearch\nmodel: fable\neffort: high\n---\n\n本文\n')
    expect(parsed).toEqual({ prompt: '本文', model: 'fable', effort: 'high', tools: ['Read', 'WebSearch'] })
    expect(parseAgentFile('本文だけ')).toEqual({ prompt: '本文だけ', model: '', effort: '', tools: [] })
  })

  test('重なる PR があるときだけ依頼文に節を足す', async () => {
    expect(reviewerRequest(prepared({}), []).includes('変更ファイルが重なるオープン PR')).toBe(false)
    const text = reviewerRequest(prepared({ openPrsPath: '/run/open-prs/open-prs.md', openPrPaths: ['/run/open-prs/pr-7.md'] }), [])
    expect(text.includes('- /run/open-prs/open-prs.md\n- /run/open-prs/pr-7.md')).toBe(true)
    expect(text.includes(OPEN_PRS_RULE)).toBe(true)
    expect(reviewerRequest(prepared({}), []).includes(OPEN_PRS_RULE)).toBe(false)
  })

  test('検証役の依頼文には、ルール照合の指摘・他人の PR の急ぎの判定の指示を、当てはまる回だけ足す', () => {
    const rules = { engines: ['rules'] } as never
    const plain = verifierRequest('依頼', { prContextPath: '', isOwnChange: true }, [])
    expect(plain).toBe('依頼')
    const all = verifierRequest('依頼', { prContextPath: '/run/pr.md', isOwnChange: false }, [rules])
    for (const section of [RULES_FINDINGS_SECTION, URGENCY_SECTION]) expect(all.includes(section)).toBe(true)
    expect(verifierRequest('依頼', { prContextPath: '/run/pr.md', isOwnChange: true }, []).includes(URGENCY_SECTION)).toBe(false)
  })
})

describe('ルールとの照合の段', () => {
  const hit = { file: 'app/A.ts', line: 2, rule: 'rules-common: 経緯をコメントに書くな', text: '// 以前は B を使っていた' }

  test('違反は1件ずつ、ルールの原文を impact に入れて、困る人の欄で捨てられずに残る', () => {
    const findings = rulesFindings([{ ...hit, fix: '消す' }], [])
    expect(findings.map(normalizeFinding)).toEqual(findings)
    expect(findings[0]).toMatchObject({ category: 'maintainability', trigger: 'app/A.ts:2', impact: hit.rule })
    expect(findings[0]?.description).toContain('直し方: 消す')
  })

  test('範囲の外の違反は、最初のファイルの行を起点にチケット候補1件にまとめる', () => {
    const findings = rulesFindings([], [{ ...hit, file: 'b.ts', line: 9 }, hit, { ...hit, line: 1 }])
    expect(findings).toHaveLength(1)
    expect(findings[0]?.trigger).toBe('app/A.ts:1')
    expect(findings[0]?.description.startsWith(OUT_OF_SCOPE_NOTE)).toBe(true)
    expect(findings[0]?.description).toContain('- b.ts:9')
    expect(findings.map(normalizeFinding)).toEqual(findings)
  })
})
