import type { EngineInterface, On } from 'claude-code'
import { describe, expect, test } from 'claude-code/testing'
import { handoffPrompt } from '../handoff/run'
import { nextSkill } from './register'
import { memoryFs, ran, recordState, stubEngine, stubRepo } from '../testing'
import { applyPlanEdit, lintPlan, NO_SCREEN_CAPTURE, normalizeIssueBody, planStatus, renderIssueBody, screenTableFindings, touchedPaths, withNoScreenCapture } from './body'
import { CONFIRM_QUESTION, confirmBody, RELAY_REQUEST } from './confirm'

const PLAN = [
  '要約',
  '',
  '## ゴール',
  '',
  '- 目的: x',
  '',
  '## 実装ステップ',
  '',
  '- [ ] Step 1: 土台',
  '- [ ] Step 2: 本命',
  '',
  '<details>',
  '<summary>決めたこと</summary>',
  '',
  '## 決めたこと',
  '',
  '| 何 | 案 |',
  '|---|---|',
  '| a | b |',
  '',
  '</details>',
  '',
  '<details>',
  '<summary>検証・完了条件</summary>',
  '',
  '## 検証・完了条件',
  '',
  '- [ ] `claude plugin test` が通る',
  '',
  '</details>',
].join('\n')

describe('計画の本文の変更', () => {
  test('チェックを付け、節を差し替え、見出しを変え、末尾に足す', () => {
    const { body, missing } = applyPlanEdit(PLAN, {
      check: ['Step 1'],
      sections: [{ heading: '検証・完了条件', body: '- [x] `claude plugin test` が通る（250件）' }],
      rename: [{ from: '実装ステップ', to: '対応内容（実施済み）' }],
      append: [{ heading: '決めたこと', text: '| c | d |' }],
    })

    expect(missing).toEqual([])
    expect(body).toContain('- [x] Step 1: 土台')
    expect(body).toContain('- [ ] Step 2: 本命')
    expect(body).toContain('## 対応内容（実施済み）')
    expect(body).toContain('（250件）\n\n</details>')
    expect(body).toContain('| a | b |\n| c | d |')
  })

  test('畳みの外の節を差し替えても、次の節の <details> を消さない', () => {
    const { body } = applyPlanEdit(PLAN, { sections: [{ heading: '実装ステップ', body: '- [x] Step 1: 土台' }] })
    expect(body).toContain('- [x] Step 1: 土台\n\n<details>\n<summary>決めたこと</summary>')
  })

  test('check で実装ステップが全部埋まったら、見出しを実施済みに変える', () => {
    expect(applyPlanEdit(PLAN, { check: ['Step 1'] }).body).toContain('## 実装ステップ')
    const { body, missing } = applyPlanEdit(PLAN, { check: ['Step 1', 'Step 2'], rename: [{ from: '実装ステップ', to: '対応内容（実施済み）' }] })
    expect(missing).toEqual([])
    expect(body).toContain('## 対応内容（実施済み）\n\n- [x] Step 1')
  })

  test('画面テスト結果の表は、画像1枚だけのセルと空欄の違いを通し、それ以外を指摘する', () => {
    const table = (row: string) => `## 画面テスト結果\n\n| 場所と操作 | 変更前 | 変更後 | 違い |\n|---|---|---|---|\n${row}\n`
    expect(screenTableFindings(table('| 一覧 | ![前](a.png) | ![後](b.png) |  |'))).toEqual([])
    expect(screenTableFindings(table('| 動画 | a.mp4 | b.mp4 | **速い**<br><br>遅い<br>↓<br>速い |'))).toEqual([])
    expect(screenTableFindings(table('| 一覧 | 変更前<br>![前](a.png) | ![後](b.png)![後](c.png) | なし |'))).toEqual([
      '画面テスト結果の「一覧」の変更前: 画像の他に文字を書くな',
      '画面テスト結果の「一覧」の変更後: 画像は1枚だけにしろ',
      '画面テスト結果の「一覧」の違い: 差が無い行は空欄にしろ',
    ])
  })

  test('当てる場所が無い変更を返す', () => {
    expect(applyPlanEdit(PLAN, { check: ['Step 9'], sections: [{ heading: '無い節', body: 'x' }] }).missing).toEqual(['チェックボックス: Step 9', '節: 無い節'])
  })

  const NEW_PLAN = [
    '# タイトル 実装計画（X-1）',
    '',
    '<!-- 書き方の注記 -->',
    '',
    '## ゴール',
    '',
    'x',
    '',
    '## 実装ステップ',
    '',
    '- [ ] a',
    '',
    '## 触るファイル',
    '',
    '- `plugins/x/`',
    '  - [ ] `a.ts`',
    '  - [ ] `b.ts`',
    '- [ ] `c.md`',
    '',
    '## 参照',
    '',
    '- **チケット（other）**: [X-1 タイトル](https://example.com)',
    '',
    '## Claude の作業記録',
    '',
    '### 決めたこと',
    '',
    '| a | b <!-- c --> |',
    '',
    '### 検証・完了条件',
    '',
    '- [x] `claude plugin test` が通る',
    '',
    '#### マージ後に確かめること',
    '',
    '- [ ] 本番で確かめる',
  ].join('\n')

  test('Issue 用に、表題とチケット行を落とし、触るファイルをディレクトリごとに畳み、Claude の作業記録を HTML コメントにする', () => {
    const rendered = renderIssueBody(NEW_PLAN)
    expect(rendered).not.toContain('# タイトル')
    expect(rendered).not.toContain('書き方の注記')
    expect(rendered).not.toContain('チケット（')
    expect(rendered).toContain('## ゴール\n\nx')
    expect(rendered).toContain('<details><summary><code>plugins/x/</code>（2件）</summary>\n\n- [ ] `a.ts`\n- [ ] `b.ts`\n\n</details>\n\n- [ ] `c.md`')
    expect(rendered).toContain('<!-- Claude の作業記録（GitHub の画面には出ない）\n\n### 決めたこと')
    expect(rendered).toContain('| a | b <!-- c -- > |')
    expect(rendered.trim().endsWith('- [ ] 本番で確かめる\n\n-->')).toBe(true)
  })

  test('Issue に差し替えた後も、触るファイルの畳んでいない段を畳み、作業記録の中の --> を崩す', () => {
    const rendered = renderIssueBody(NEW_PLAN)
    const { body } = applyPlanEdit(rendered, {
      sections: [{ heading: '触るファイル', body: '- `plugins/y/`\n  - [x] `d.ts`' }],
      append: [{ heading: '決めたこと', text: '| A --> B |' }],
    })

    const normalized = normalizeIssueBody(body)
    expect(normalized).toContain('## 触るファイル\n\n<details><summary><code>plugins/y/</code>（1件）</summary>\n\n- [x] `d.ts`\n\n</details>')
    expect(normalized).toContain('| A -- > B |')
    expect(normalized.trim().endsWith('\n-->')).toBe(true)
    expect(normalizeIssueBody(rendered)).toBe(rendered)
  })

  test('昔の畳んだ形の Issue でも、畳んだ節の中の小見出しの差し替え・追記で </details> を残す', () => {
    const old = '## 実装ステップ\n\n- [ ] a\n\n<details>\n<summary>決めたこと</summary>\n\n## 決めたこと\n\n| a |\n\n### 承認記録\n\n- x\n\n</details>\n\n<details>\n<summary>検証・完了条件</summary>\n\n## 検証・完了条件\n\n- y\n\n### マージ前に Claude が実行する作業\n\n- [ ] d\n\n</details>\n'
    const { body } = applyPlanEdit(old, { sections: [{ heading: '承認記録', body: '- z' }], append: [{ heading: 'マージ前に Claude が実行する作業', text: '- [ ] e' }] })
    expect(body).toContain('### 承認記録\n\n- z\n\n</details>')
    expect(body).toContain('- [ ] d\n- [ ] e\n\n</details>')
    expect(planStatus(body).beforeMerge).toEqual({ done: 0, open: 2 })
  })

  test('作業記録の中の触るファイルは、Issue 用にしても差し替え後も畳まず、状態とパスは読める', () => {
    const plan = '## 変わること\n\n- x\n\n## Claude の作業記録\n\n### 触るファイル\n\n- `plugins/x/`\n  - [ ] `a.ts`\n'
    const rendered = renderIssueBody(plan)
    expect(rendered).toContain('### 触るファイル\n\n- `plugins/x/`\n  - [ ] `a.ts`')
    expect(rendered).not.toContain('<details>')
    const { body } = applyPlanEdit(rendered, { sections: [{ heading: '触るファイル', body: '- `plugins/y/`\n  - [x] `d.ts`' }] })
    expect(normalizeIssueBody(body)).not.toContain('<details>')
    expect(planStatus(rendered).touchedFiles).toEqual({ done: 0, open: 1 })
    expect(touchedPaths(rendered)).toEqual(['plugins/x/a.ts'])
  })

  test('Issue 用にした本文でも、節の差し替え・状態・触るファイルを読める', () => {
    const rendered = renderIssueBody(NEW_PLAN)
    const s = planStatus(rendered)
    expect(s.touchedFiles).toEqual({ done: 0, open: 3 })
    expect(s.verification).toEqual({ done: 1, open: 1 })
    expect(s.afterMerge).toEqual({ done: 0, open: 1 })
    expect(touchedPaths(rendered)).toEqual(['plugins/x/a.ts', 'plugins/x/b.ts', 'c.md'])
    const { body, missing } = applyPlanEdit(rendered, { sections: [{ heading: '決めたこと', body: '| d |' }], check: ['本番で確かめる'] })
    expect(missing).toEqual([])
    expect(body).toContain('### 決めたこと\n\n| d |\n\n### 検証・完了条件')
    expect(body.trim().endsWith('- [x] 本番で確かめる\n\n-->')).toBe(true)
  })
})

describe('計画の状態と検査', () => {
  test('ステップ・完了条件の残りと承認の記録を読む', () => {
    const s = planStatus(PLAN)
    expect(s.steps).toEqual({ done: 0, open: 2, heading: '実装ステップ' })
    expect(s.verification).toEqual({ done: 0, open: 1 })
    expect(s.confirmTest).toBe(false)
    expect(s.unresolvedDecisions).toBe(0)
  })

  test('取り残された注記・コマンドの無い完了条件・実在しないパスを拾う', () => {
    const findings = lintPlan(`${PLAN.replace('`claude plugin test` が通る', 'テストが通ること')}\n要確認: どちらにするか\n`, ['hooks/missing.ts'])
    expect(findings.some(f => f.includes('要確認'))).toBe(true)
    expect(findings.some(f => f.includes('テストが通ること'))).toBe(true)
    expect(findings).toContain('実在しないパス: hooks/missing.ts')
    expect(lintPlan(PLAN, [])).toEqual([])
  })

  test('子の見出しがすぐ続く節は拾わず、同じか上の階層の見出しがすぐ続く節と末尾の空の節は拾う', () => {
    const plan = `${PLAN}\n\n### 設計\n\n#### 照合\n\n- a\n\n#### 保存先\n\n- b\n`
    expect(lintPlan(plan, [])).toEqual([])
    expect(lintPlan(`${plan}\n### 空1\n\n## 空2\n\n## 空3\n`, [])).toEqual(['中身の無い節（見出しごと消せ）: 空1', '中身の無い節（見出しごと消せ）: 空2', '中身の無い節（見出しごと消せ）: 空3'])
  })

  test('「マージ後に確かめること」のチェックボックスの無い行は、コマンドか数字が無くても拾わない', () => {
    const plan = PLAN.replace('が通る\n\n</details>', 'が通る\n\n### マージ後に確かめること\n\n- 次の定期実行の後に通知を見る\n- [ ] 本番で確かめる\n\n</details>')
    expect(lintPlan(plan, [])).toEqual(['確かめるコマンドか数字の無い完了条件: - [ ] 本番で確かめる'])
  })

  test('「変わること」節も昔の「ゴール」節も無ければ拾い、どちらかがあれば拾わない', () => {
    expect(lintPlan(PLAN.replace('## ゴール\n\n- 目的: x\n\n', ''), [])).toEqual(['「変わること」節が無い'])
    expect(lintPlan(PLAN.replace('## ゴール', '## 変わること'), [])).toEqual([])
  })

  test('「決めたこと」表の Claude（ゴールから選択）の行より「Claude が決めたこと」節の項目が少なければ拾う', () => {
    const plan = (listed: string) => `## 変わること\n\n- x\n\n${listed}## Claude の作業記録\n\n### 決めたこと\n\n| 何 | 決め方 | 案 |\n|---|---|---|\n| a | Claude（ゴールから選択） | b |\n| c | ユーザー回答 | d |\n| e | Claude（ゴールから選択） | f |\n\n### 検証・完了条件\n\n- \`t\` が通る\n`
    expect(lintPlan(plan('## Claude が決めたこと\n\n- b。理由\n\n'), [])).toEqual(['「決めたこと」表の Claude（ゴールから選択）の行が 2 行あるのに「Claude が決めたこと」節は 1 項目しか無い'])
    expect(lintPlan(plan('## Claude が決めたこと\n\n- b。理由\n- f。理由\n\n'), [])).toEqual([])
    expect(lintPlan(PLAN, [])).toEqual([])
  })
})

describe('人が読む節の検査', () => {
  const readable = (body: string) => lintPlan(body, []).filter(f => /作業記録へ|文ある|個ある|項目ある/.test(f))

  test('80 字を超える行・ディレクトリ付きのパス・コード・行番号を含む行を拾い、URL・CI/CD・名前だけのファイルやコマンドは拾わない', () => {
    const plan = [
      '## 背景',
      '',
      `${'あ'.repeat(81)}`,
      '',
      '## 変わること',
      '',
      '- plugins/nt-developer/hooks の検査が止める。',
      '- plan-tools/body.ts の検査が止める。',
      '- `lintPlan` が止める。',
      '- 検査の 226-253行目 を直す。',
      '- CI/CD・SOUL.md・Node.js・/gripe は変わらない。https://github.com/o/r/issues/1 を見る',
    ].join('\n')
    expect(readable(plan)).toEqual([
      `80 字を超える行（一言にし、詳細は作業記録へ）「背景」: ${'あ'.repeat(81)}`,
      'ファイルパスを書いた行（作業記録へ移せ）「変わること」: plugins/nt-developer/hooks の検査が止める。',
      'ファイルパスを書いた行（作業記録へ移せ）「変わること」: plan-tools/body.ts の検査が止める。',
      'コードを書いた行（作業記録へ移せ）「変わること」: `lintPlan` が止める。',
      '行番号を書いた行（作業記録へ移せ）「変わること」: 検査の 226-253行目 を直す。',
    ])
  })

  test('背景は3文から、実装ステップは6個から拾い、変わること・未確認のことは6項目からサブ Issue に分けるかを聞かせる', () => {
    const items = (n: number, box = '') => Array.from({ length: n }, (_, i) => `- ${box}項目${i}`).join('\n')
    const plan = (n: number) => `## 背景\n\n${'文。'.repeat(n)}\n\n## 変わること\n\n${items(n + 3)}\n\n## 未確認のこと\n\n${items(n + 3)}\n\n## 実装ステップ\n\n${items(n + 3, '[ ] ')}\n  - 補足\n`
    expect(readable(plan(2))).toEqual([])
    expect(readable(plan(3))).toEqual([
      '「背景」が 3 文ある（2 文までにしろ）',
      '「変わること」が 6 項目ある。サブ Issue に分けるかをユーザーに聞け',
      '「未確認のこと」が 6 項目ある。サブ Issue に分けるかをユーザーに聞け',
      '「実装ステップ」が 6 個ある（5 個までにし、超えるならサブ Issue に分けるかをユーザーに聞け）',
    ])
  })

  test('作業記録の節と昔の形のゴール節は見ない', () => {
    expect(readable(`## ゴール\n\n- ${'あ'.repeat(81)} \`x\`\n\n## Claude の作業記録\n\n### 現状の詳細\n\n- \`body.ts:226-253\` の \`lintPlan\`\n`)).toEqual([])
  })

  test('既に書いた計画の人が読む節では拾わない', () => {
    const issue1623 = [
      '## 背景',
      '',
      'Claude が浅い調査のまま判断・質問し、承認なしに実装を始めた。ルールの追記では直らなかった。',
      '',
      '## 変わること',
      '',
      '- 資料をまとめて検索するツールができる。',
      '- 読んでいない資料が残ったまま質問すると止まる（決まった手順の質問は除く）。',
      '- 承認なしに実装を始めると止まる。',
      '- deep-review も同じ検索結果を見て判定する。',
      '',
      '## Claude が決めたこと',
      '',
      '- 自分で検索した結果も、読み残しがあれば止める。抜け道を塞ぐため',
      '- deep-review にも同じ検索と読み取りツールを渡す。開けないと判定できないため',
      '- 私的な資料のリンクが入った PR・Issue への投稿を止める。根拠に書かないを仕組みで守るため',
      '- 会議の文字起こしを手元に保存しない。社外の発言が溜まるため',
      '- Figma のコメントは検索に入れない。ファイルを指定しないと検索できないため',
      '- 版は nt-developer を minor、nt-setup を patch で上げる。',
      '',
      '## 未確認のこと',
      '',
      '- mod から claude.ai の各サービスを呼べるか。最初に試す。',
      '- Drive の検索で議事録の文字起こしまで当たるか。最初に試す。',
      '- 無人の自動レビューで claude.ai の接続が使えるか。使えなければ検索を飛ばす。',
      '',
      '## 実装ステップ',
      '',
      '- [ ] 触るファイルのルール違反を直すリファクタ',
      '- [ ] 資料の横断検索ツールを足す。',
      '- [ ] 質問の hook を足す。',
      '- [ ] 着手の hook を足す。',
      '- [ ] deep-review に組み込む。',
    ].join('\n')
    const issue1626 = [
      '## 背景',
      '',
      'Claude の応答と計画が長く、ユーザーが読まなくなって見落とす。長すぎるのを止める検査が無い。',
      '',
      '## 変わること',
      '',
      '- 計画の人が読む節に、長い行やファイル名・コードがあると検査で止まる。',
      '- エージェントの報告と、Claude の確認の質問が短くなる。',
      '- 週1回、長さの不満と応答の長さの集計が Slack の DM に届く。',
      '- 悪くなった週は、その週の会話が添えられる。直すかはユーザーが決める。',
      '',
      '## Claude が決めたこと',
      '',
      '- 人が読む節の各行は80字までにする。一言で書かせるため',
      '- explorer の報告は形だけ決める。上限を付けると出典が削られるため',
      '- 確認の質問の前置きを各一言にする。長文の元だったため',
      '- 測る元は OTel にする。新しく記録しなくて済むため',
      '- 長さは発言ごとの応答の合計で測る。人が読む量に近いため',
      '- 集計は決まったクエリにする。週ごとに比べられるようにするため',
      '- 週次ジョブは Orca の定期実行で動かす。既存のジョブと同じ仕組みのため',
      '- 悪化は2週続けて過去4週の平均を超えたとき。偶然の振れを拾わないため',
      '- 版は nt-developer・nt-setup とも minor で上げる。',
      '',
      '## 未確認のこと',
      '',
      '- 長さに触れた言い回しで、長さの不満を拾えるか。過去4週の実測で漏れを見て決める。',
      '',
      '## 実装ステップ',
      '',
      '- [ ] 触るファイルのルール違反を直すリファクタ',
      '- [ ] 計画の検査に、人が読む節の長さと書いてはいけないものの検査を足す。',
      '- [ ] 確認の質問と explorer の報告を短くする指示に直す。',
      '- [ ] 長さの集計を足し、週1回の通知ジョブを足す。',
    ].join('\n')
    expect(readable(issue1623)).toEqual([])
    expect(readable(issue1626)).toEqual([])
  })
})

describe('計画の特定', () => {
  test('ブランチ名が issue-<番号> でなくても、git 設定 branch.<名前>.issue の Issue を計画にする', async ($, on) => {
    stubRepo(on, { issues: { feature: '42' } })
    expect(String((await $.tool.call({ tool: 'mcp__nt-developer__plan_status' } as never)).result)).toContain('Issue #42')
  })

  test('git 設定も記録も無ければ、ブランチの開いている PR が閉じる Issue を計画にする', async ($, on) => {
    stubRepo(on, { prIssue: '9' })
    expect(String((await $.tool.call({ tool: 'mcp__nt-developer__plan_status' } as never)).result)).toContain('Issue #9')
  })


  test('ブランチ名・git 設定・PR のどれからも引けず記録も無ければ、特定できなかったと返す', async ($, on) => {
    stubRepo(on, {})
    expect(String((await $.tool.call({ tool: 'mcp__nt-developer__plan_status' } as never)).result)).toContain('計画を特定できなかった')
  })
})

describe('画面キャプチャの記載', () => {
  test('Claude の作業記録の「画面テストの記録」に「不要」を入れ、記載があれば変えない', () => {
    expect(withNoScreenCapture('要約\n\n### 画面テストの記録\n\n- x\n')).toContain(`### 画面テストの記録\n\n${NO_SCREEN_CAPTURE}\n\n- x`)
    expect(withNoScreenCapture('要約\n\n<!-- Claude の作業記録（GitHub の画面には出ない）\n\n### 決めたこと\n\n| a |\n\n-->\n')).toContain(`| a |\n\n### 画面テストの記録\n\n${NO_SCREEN_CAPTURE}\n\n-->`)
    expect(withNoScreenCapture('要約\n')).toBe(`要約\n\n<!-- Claude の作業記録（GitHub の画面には出ない）\n\n### 画面テストの記録\n\n${NO_SCREEN_CAPTURE}\n\n-->\n`)
    expect(withNoScreenCapture('画面キャプチャ: 撮る\n')).toBeUndefined()
    expect(planStatus(withNoScreenCapture('要約\n') ?? '').screenCapture).toBe('不要')
  })

  test('作業記録の無い昔の形の計画は「画面テスト結果」節の先頭に入れる', () => {
    expect(withNoScreenCapture('要約\n\n<details>\n<summary>画面テスト結果</summary>\n\n## 画面テスト結果\n\n- 一覧\n\n</details>\n')).toContain(`## 画面テスト結果\n\n${NO_SCREEN_CAPTURE}\n\n- 一覧`)
  })

  test('行の頭にない「画面キャプチャ: 撮る」は記載として読まない', () => {
    expect(planStatus('| 画面 | 「画面キャプチャ: 撮る」と承認の記録は作業記録へ |\n').screenCapture).toBeUndefined()
  })

  test('claude.local.json に browser が無いリポジトリだけ、記載の無い Issue の計画へ gh issue edit で書き戻し、記載があれば書かない', async ($, on) => {
    stubEngine(on)
    on('session.cwd', () => ({ value: '/repo' }))
    on('env.get', ($, e) => ({ value: e.name === 'HOME' ? '/home/u' : undefined }))
    on('clock.now', () => ({ value: Date.UTC(2026, 9, 19, 3) }))
    on('agent.list', () => ({ value: [] as never }))
    on('tool.call', () => ({ result: '' }) as never)
    const files = new Map([['/repo/claude.local.json', JSON.stringify({ browser: { url: 'http://localhost' } })]])
    memoryFs(on, files)
    let issueBody = '要約\n'
    const edits: string[] = []
    on('process.run', ($, e) => {
      const args = e.argv.join(' ')
      if (args.includes('--show-toplevel')) return ran('/repo\n')
      if (args.includes('--git-common-dir')) return ran('/repo/.git\n')
      if (args.includes('symbolic-ref')) return ran('issue-1\n')
      if (args.includes('issue view 1')) return ran(issueBody)
      if (args.includes('issue edit 1')) {
        edits.push(files.get(e.argv[e.argv.indexOf('--body-file') + 1] ?? '') ?? '')
        return ran()
      }

      return ran('', 1)
    })

    const launch = async () => (await $.tool.call({ tool: 'Skill', skill: 'review' } as never)).context?.join('\n') ?? ''
    expect(await launch()).toContain('画面キャプチャ: 記載なし')
    expect(edits).toEqual([])
    files.set('/repo/claude.local.json', '{}')
    expect(await launch()).toContain('画面キャプチャ: 不要')
    expect(edits).toHaveLength(1)
    expect(edits[0]).toContain(`### 画面テストの記録\n\n${NO_SCREEN_CAPTURE}`)
    issueBody = edits[0] ?? ''
    await launch()
    expect(edits).toHaveLength(1)
  })
})

describe('計画の書き込みの添付', () => {
  test('本文に無いパスの attach なら gh issue edit を呼ばずに止め、同じパスなら書き込む', async ($, on) => {
    stubEngine(on)
    on('session.cwd', () => ({ value: '/repo' }))
    on('env.get', ($, e) => ({ value: e.name === 'HOME' ? '/home/u' : undefined }))
    on('clock.now', () => ({ value: Date.UTC(2026, 9, 19, 3) }))
    on('agent.list', () => ({ value: [] as never }))
    on('tool.call', () => ({ result: '' }) as never)
    memoryFs(on, new Map([['/repo/claude.local.json', '{}']]))
    const edits: string[] = []
    on('process.run', ($, e) => {
      const args = e.argv.join(' ')
      if (args.includes('--show-toplevel')) return ran('/repo\n')
      if (args.includes('--git-common-dir')) return ran('/repo/.git\n')
      if (args.includes('issue view 1')) return ran('要約\n')
      if (args.includes('issue edit 1')) {
        edits.push(args)
        return ran()
      }

      return ran('', 1)
    })

    const update = async (path: string) =>
      String((await $.tool.call({ tool: 'mcp__nt-developer__plan_update', target: 1, body: `要約\n\n| a | ![前](${path}) |\n`, attach: ['/s/before-01.png#前'] } as never)).result)
    expect(await update('before-01.png')).toContain('何も書いていない')
    expect(edits).toEqual([])
    await update('/s/before-01.png')
    expect(edits).toHaveLength(1)
    expect(edits[0]).toContain('--attach /s/before-01.png#前')
  })

  test('body で書き直すときだけ、書き換える前の description を退避する', async ($, on) => {
    stubEngine(on)
    on('session.cwd', () => ({ value: '/repo' }))
    on('env.get', ($, e) => ({ value: e.name === 'HOME' ? '/home/u' : undefined }))
    on('clock.now', () => ({ value: 5 }))
    on('agent.list', () => ({ value: [] as never }))
    on('tool.call', () => ({ result: '' }) as never)
    const files = new Map([['/repo/claude.local.json', '{}']])
    memoryFs(on, files)
    on('process.run', ($, e) => {
      const args = e.argv.join(' ')
      if (args.includes('--show-toplevel')) return ran('/repo\n')
      if (args.includes('issue view 1')) return ran('古い要約\n\n## 実装ステップ\n\n- [ ] a\n')
      if (args.includes('issue edit 1')) return ran()

      return ran('', 1)
    })

    const result = String((await $.tool.call({ tool: 'mcp__nt-developer__plan_update', target: 1, body: '新しい要約\n' } as never)).result)
    expect(result).toContain('/home/u/.claude/state/plan-update/issue-1-before-5.md')
    expect(files.get('/home/u/.claude/state/plan-update/issue-1-before-5.md')).toContain('古い要約')
    files.delete('/home/u/.claude/state/plan-update/issue-1-before-5.md')
    await $.tool.call({ tool: 'mcp__nt-developer__plan_update', target: 1, check: ['a'] } as never)
    expect(files.has('/home/u/.claude/state/plan-update/issue-1-before-5.md')).toBe(false)
  })
})

describe('引き継ぎ', () => {
  test('引き継ぎ文の1行目は skill と対象で決まる', () => {
    const prompt = handoffPrompt('implement', 'https://github.com/o/r/issues/1')
    expect(prompt.split('\n')[0]).toBe('まず Skill ツールで `nt-developer:implement` を起動しろ。対象は https://github.com/o/r/issues/1 だ。')
    expect(prompt).toContain('実装着手は既に承認されている')
  })
})

describe('Issue の設定', () => {
  const NOT_FOUND = '{"message":"Not Found","status":"404"}'

  /** me/r の Issue として gh に答える。api は path を含む引数ごとに答えを選び、無ければ 404 にする。gh issue edit --type は失敗させる。posts は POST の本文を積む。 */
  function stubIssue(on: On, api: Record<string, string>, posts: string[] = []): void {
    stubEngine(on)
    on('session.cwd', () => ({ value: '/repo' }))
    on('clock.now', () => ({ value: 0 }))
    on('process.run', ($, e) => {
      const argv = e.argv.join(' ')
      if (argv.includes('remote get-url')) return ran('git@github.com:me/r.git\n')
      if (argv.includes('repo view')) return ran('me/r\n')
      if (argv.includes('issue view') && argv.includes('--json id')) return ran(`I_${e.argv[3]}\n`)
      if (argv.includes('issue view')) return ran('{"labels":[],"assignees":[{"login":"me"}],"issueType":null}')
      if (argv.includes('--type')) return ran('', 1)
      if (argv.includes('--method POST')) {
        posts.push(e.init?.stdin ?? '')
        return ran()
      }

      if (e.argv[1] !== 'api') return ran()
      const hit = Object.entries(api).find(([path]) => argv.includes(path))
      return hit === undefined ? ran(NOT_FOUND, 1) : ran(hit[1])
    })
  }

  test('持ち主が個人アカウントで組織の API が 404 でも、例外にせず Type とフィールドは設定できないと返す', async ($, on) => {
    stubIssue(on, {})
    const result = String((await $.tool.call({ tool: 'mcp__nt-developer__issue_setup', number: 13 } as never)).result)
    expect(result).toContain('Type: 設定できない')
    expect(result).toContain('フィールド: 設定できない')
    expect(result).not.toContain('組織に無いフィールド')
  })

  test('Type を渡しても付けられなかったら、渡した Type を付けたとは返さない', async ($, on) => {
    stubIssue(on, {})
    const result = String((await $.tool.call({ tool: 'mcp__nt-developer__issue_setup', number: 13, type: 'Bug' } as never)).result)
    expect(result).toContain('Type: 設定できない')
    expect(result).not.toContain('Type: Bug')
  })

  test('Type とまだ決まっていないフィールドには、選ぶ基準を添える', async ($, on) => {
    stubIssue(on, {
      'issue-types': '["Bug","Task"]',
      'issue-fields': '[{"id":1,"name":"Priority","data_type":"single_select","options":[{"name":"High"}]},{"id":2,"name":"Effort","data_type":"single_select","options":[{"name":"Low"}]}]',
      'issue-field-values': '[{"issue_field_name":"Effort","value":"Low"}]',
    })
    const result = String((await $.tool.call({ tool: 'mcp__nt-developer__issue_setup', number: 13 } as never)).result)
    expect(result).toContain('迷ったら Task')
    expect(result).toContain('- Priority: High は外部由来の期限')
    expect(result).not.toContain('- Effort:')
  })

  test('Issue に付いているフィールドの値を読めなければ、Start date を埋めない', async ($, on) => {
    const posts: string[] = []
    stubIssue(on, { 'issue-fields': '[{"id":1,"name":"Start date","data_type":"date"}]' }, posts)
    const result = String((await $.tool.call({ tool: 'mcp__nt-developer__issue_setup', number: 13 } as never)).result)
    expect(posts).toEqual([])
    expect(result).toContain('値を読めなかった')
  })

  test('Issue に付いているフィールドの値を読めて Start date が空なら、今日で埋める', async ($, on) => {
    const posts: string[] = []
    stubIssue(on, { 'issue-fields': '[{"id":1,"name":"Start date","data_type":"date"}]', 'issue-field-values': '[]' }, posts)
    await $.tool.call({ tool: 'mcp__nt-developer__issue_setup', number: 13 } as never)
    expect(posts).toEqual(['{"issue_field_values":[{"field_id":1,"value":"1970-01-01"}]}'])
  })

  test('relates_to の Issue に Relates to を張り、張れたものだけを返す', async ($, on) => {
    stubIssue(on, { 'issue=I_13 -f related=I_5': '{}' })
    on('env.get', ($, e) => ({ value: e.name === 'HOME' ? '/home/u' : undefined }))
    on('agent.list', () => ({ value: [] as never }))
    on('tool.call', () => ({ result: '' }) as never)
    const result = String((await $.tool.call({ tool: 'mcp__nt-developer__issue_setup', number: 13, relates_to: [5, 6] } as never)).result)
    expect(result).toContain('Relates to: #5')
    expect(result).not.toContain('#6')
  })
})

describe('次の skill', () => {
  test('計画の有無・残りのステップ・未コミットの変更から、進むべき skill を決める', () => {
    const open = { open: 1 }
    const done = { open: 0 }
    expect(nextSkill('implement', undefined, false, false)).toBe('plan')
    expect(nextSkill('review', undefined, false, true)).toBe('plan')
    expect(nextSkill('plan', undefined, false, false)).toBeUndefined()
    expect(nextSkill('plan', open, true, false)).toBe('implement')
    expect(nextSkill('review', open, true, false)).toBe('implement')
    expect(nextSkill('review', open, true, true)).toBeUndefined()
    expect(nextSkill('implement', open, true, true)).toBeUndefined()
    expect(nextSkill('implement', done, true, true)).toBe('review')
    expect(nextSkill('plan', done, true, true)).toBe('review')
    expect(nextSkill('implement', done, true, false)).toBeUndefined()
  })
})

describe('deploy-watch の起動時の状態', () => {
  test('本体の claude.local.json の deploy を出し、無ければ無いと出す', async ($, on) => {
    stubEngine(on)
    const files = new Map([['/repo/claude.local.json', '{"deploy":{"kind":"actions"}}']])
    memoryFs(on, files)
    on('session.cwd', () => ({ value: '/wt/a' }))
    on('process.run', ($, e) => {
      const argv = e.argv.join(' ')
      if (argv.includes('--git-common-dir')) return ran('/repo/.git\n')
      if (argv.includes('--git-dir')) return ran('/repo/.git/worktrees/a\n')

      return ran('', 1)
    })
    on('tool.call', () => ({ result: '' }) as never)
    const context = async () => ((await $.tool.call({ tool: 'Skill', skill: 'nt-developer:deploy-watch' } as never)).context ?? []).join('\n')
    expect(await context()).toContain('デプロイの設定（本体の claude.local.json の deploy）: {"kind":"actions"}')
    files.set('/repo/claude.local.json', '{}')
    expect(await context()).toContain('デプロイの設定（本体の claude.local.json の deploy）: 無い')
  })
})

describe('gripe のワークツリー', () => {
  test('gripe のワークツリーでだけ、Issue に gripe の label を付けてカードを揃える', async ($, on) => {
    const calls: string[] = []
    on('session.cwd', () => ({ value: '/wt/gripe-20261205-010203' }))
    on('clock.now', () => ({ value: 0 }))
    stubEngine(on)
    on('process.run', ($, e) => {
      const argv = e.argv.join(' ')
      calls.push(argv)
      if (argv.includes('--show-toplevel')) return ran('/wt/gripe-20261205-010203\n')
      if (argv.includes('repo view')) return ran('me/r\n')
      if (argv.includes('issue view')) return ran('{"labels":[],"assignees":[{"login":"me"}],"issueType":null}')
      if (e.argv[1] === 'api') return ran('{"message":"Not Found","status":"404"}', 1)

      return ran()
    })
    const result = String((await $.tool.call({ tool: 'mcp__nt-developer__issue_setup', number: 13 } as never)).result)
    expect(calls).toContain('gh issue edit 13 --add-label gripe')
    expect(calls).toContain('orca worktree set --worktree path:/wt/gripe-20261205-010203 --issue 13 --display-name issue-13 --json')
    expect(result).toContain('label: gripe')
  })
})

describe('過去の計画の検索', () => {
  /** plans は無いものとし、意味で探す検索の答えを hybrid で返す。undefined なら失敗させる。呼んだ gh を積む。 */
  function stubSearch(on: On, hybrid: string | undefined): string[] {
    stubEngine(on)
    on('session.cwd', () => ({ value: '/repo' }))
    on('env.get', ($, e) => ({ value: e.name === 'HOME' ? '/home/u' : undefined }))
    const calls: string[] = []
    on('process.run', ($, e) => {
      const argv = e.argv.join(' ')
      if (e.argv[0] === 'gh') calls.push(argv)
      if (argv.includes('search_type=hybrid')) return hybrid === undefined ? ran('', 1) : ran(hybrid)
      if (argv.includes('issue list')) return ran('[{"number":2,"title":"キーワード","state":"CLOSED","url":"https://github.com/o/r/issues/2"}]')
      return ran('', 1)
    })

    return calls
  }

  const search = async ($: { tool: Pick<EngineInterface['tool'], 'call'> }) => String((await $.tool.call({ tool: 'mcp__nt-developer__plan_search', keywords: ['進み具合'], repos: ['o/r'] } as never)).result)

  test('Issue はキーワードと意味を合わせた検索で探す', async ($, on) => {
    const calls = stubSearch(on, '{"items":[{"number":1,"title":"状態","state":"open","html_url":"https://github.com/o/r/issues/1","repository_url":"https://api.github.com/repos/o/r"}]}')
    expect(await search($)).toContain('- (issue) o/r#1 状態（open） https://github.com/o/r/issues/1')
    expect(calls.some(c => c.includes('issue list'))).toBe(false)
  })

  test('意味で探す検索が失敗したらキーワードの検索に戻す', async ($, on) => {
    stubSearch(on, undefined)
    expect(await search($)).toContain('- (issue) o/r#2 キーワード（closed）')
  })
})

describe('plan_confirm', () => {
  /** AskUserQuestion の質問文を asked に残し、answer で答えるか、answer が無ければ閉じる。 */
  function confirmEngine(on: On, answer?: string): string[] {
    const asked: string[] = []
    stubEngine(on)
    on('env.get', () => ({ value: undefined }))
    on('session.cwd', () => ({ value: '/repo' }))
    on('tool.call', ($, e) => {
      const question = (e as { questions?: { question: string }[] }).questions?.[0]?.question ?? ''
      asked.push(question)
      if (answer === undefined) return { deny: '閉じた' } as never

      return { result: { questions: [], answers: { [question]: answer } } } as never
    })

    return asked
  }

  const confirm = async ($: { tool: { call: (e: never) => Promise<{ result?: unknown }> } }, input: Record<string, unknown>) =>
    (await $.tool.call({ tool: 'mcp__nt-developer__plan_confirm', ...input } as never)).result

  test('背景・変わること・確かめてほしいこと・URL を全文で質問文に入れ、最後に確定を聞く', () => {
    const body = confirmBody({ background: '理由だ。', changes: '- 出る。\n- 変わらない。', checks: ['決めたこと', ' '], url: 'https://x/1' })
    expect(body).toBe(`## 背景\n理由だ。\n\n## 変わること\n- 出る。\n- 変わらない。\n\n## 確かめてほしいこと\n- 決めたこと\n\n計画: https://x/1\n\n${CONFIRM_QUESTION}`)
    expect(confirmBody({ background: 'a', changes: 'b', url: 'u' })).not.toContain('確かめてほしいこと')
  })

  test('全文の質問文で聞いて答えを返し、背景・変わること・URL のどれかが空なら聞かずに突き返す', async ($, on) => {
    const asked = confirmEngine(on, '確定する')
    expect(await confirm($, { background: '理由', changes: '- 出る。', url: 'https://x/1' })).toBe('ユーザーの答え: 確定する')
    expect(asked[0]).toContain('## 変わること\n- 出る。')
    expect(await confirm($, { background: '理由', changes: ' ', url: 'https://x/1' })).toContain('changes が空なので聞かなかった')
    expect(asked).toHaveLength(1)
  })

  test('質問を出せなければ確定していないと返す', async ($, on) => {
    confirmEngine(on)
    expect(await confirm($, { background: '理由', changes: '- 出る。', url: 'https://x/1' })).toContain('確定していない')
  })

  /** Orca の端末の handle を渡し、orca orchestration ask に answers の順で答える。ダイアログと ask の argv を返す。 */
  function workerEngine(on: On, handle: string, answers: string[]): { asked: string[]; argvs: string[][] } {
    const asked: string[] = []
    const argvs: string[][] = []
    stubEngine(on)
    on('env.get', ($, e) => ({ value: e.name === 'ORCA_TERMINAL_HANDLE' ? handle : undefined }))
    on('session.cwd', () => ({ value: '/repo' }))
    on('process.run', ($, e) => {
      argvs.push([...e.argv])
      const stdout = answers.shift() ?? ''

      return ran(stdout, stdout.includes('"ok":true') ? 0 : 1, stdout === '' ? 'boom' : '')
    })
    on('tool.call', ($, e) => {
      asked.push((e as { questions?: { question: string }[] }).questions?.[0]?.question ?? '')

      return { result: { questions: [], answers: {} } } as never
    })

    return { asked, argvs }
  }

  const INPUT = { background: '理由', changes: '- 出る。', url: 'https://x/1' }

  test('Orca の worker ではダイアログを出さず、coordinator に全文と頼みを送って待ち、答えを確定の質問として残す', async ($, on) => {
    const state = recordState(on)
    const { asked, argvs } = workerEngine(on, 'structworker_1', ['{"ok":true,"result":{"answer":"確定する","messageId":"m1"}}'])
    expect(await confirm($, INPUT)).toBe('ユーザーの答え: 確定する')
    expect(asked).toHaveLength(0)
    expect(argvs[0]?.slice(0, 4)).toEqual(['orca', 'orchestration', 'ask', '--question'])
    expect(argvs[0]?.[4]).toBe(`${confirmBody(INPUT)}\n\n${RELAY_REQUEST}`)
    expect(argvs[0]).toContain('--wait')
    expect(state.get('questions')).toEqual([{ questions: [confirmBody(INPUT)], answers: { [confirmBody(INPUT)]: '確定する' }, source: 'plan-confirm', turn: expect.any(Number) }])
  })

  test('待ちの上限を過ぎたら同じ質問を resume で待ち直し、直す点をそのまま返す', async ($, on) => {
    const { argvs } = workerEngine(on, 'structworker_1', ['{"ok":false,"result":{"messageId":"m1","timedOut":true}}', '{"ok":true,"result":{"answer":"手順を2つに分けて","messageId":"m1"}}'])
    expect(await confirm($, INPUT)).toBe('ユーザーの答え: 手順を2つに分けて')
    expect(argvs[1]?.slice(3, 5)).toEqual(['--resume', 'm1'])
  })

  test('coordinator に聞けなければ確定していないと返す', async ($, on) => {
    const { asked, argvs } = workerEngine(on, 'structworker_1', [''])
    expect(await confirm($, INPUT)).toContain('coordinator に確定を聞けなかった（Error: boom）。確定していない。')
    expect(asked).toHaveLength(0)
    expect(argvs).toHaveLength(1)
  })

  test('worker でない Orca の端末ではダイアログで聞き、orca を呼ばない', async ($, on) => {
    const { asked, argvs } = workerEngine(on, 'term_1', [])
    await confirm($, INPUT)
    expect(asked[0]).toBe(confirmBody(INPUT))
    expect(argvs).toHaveLength(0)
  })
})
