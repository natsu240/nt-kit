import { findPlanSection, planScreenCapture, planTouchedFiles } from '../shell/plan-section'

/** 計画の本文に当てる変更。Claude は変える箇所だけを渡し、ツールが最新の本文に当てる。 */
export type PlanEdit = {
  /** この文字列を含むチェックボックスの行を `- [x]` にする。 */
  check?: string[]
  /** この文字列を含むチェックボックスの行を `- [ ]` に戻す。 */
  uncheck?: string[]
  /** 見出しの名前で節を探し、見出しの下の本文を差し替える。 */
  sections?: { heading: string; body: string }[]
  /** 節の末尾に足す。 */
  append?: { heading: string; text: string }[]
  /** 見出しの名前を変える。 */
  rename?: { from: string; to: string }[]
}

/** 見出しの名前が heading と一致する節。 */
const findSection = (lines: readonly string[], heading: string) => findPlanSection(lines, name => name === heading)

const STEPS_HEADING = '実装ステップ'
const DONE_HEADING = '対応内容（実施済み）'

/** 変更を当てた本文と、当てられなかった変更。check で実装ステップが全部埋まったら、見出しを実施済みに変える。 */
export function applyPlanEdit(body: string, edit: PlanEdit): { body: string; missing: string[] } {
  let lines = body.split('\n')
  const missing: string[] = []
  const toggle = (needles: readonly string[] | undefined, from: string, to: string) => {
    for (const needle of needles ?? []) {
      const i = lines.findIndex(l => l.includes(needle) && /^[ \t]*- \[[ x]\]/.test(l))
      if (i === -1) missing.push(`チェックボックス: ${needle}`)
      else lines[i] = (lines[i] ?? '').replace(from, to)
    }
  }

  toggle(edit.check, '- [ ]', '- [x]')
  toggle(edit.uncheck, '- [x]', '- [ ]')
  const steps = edit.check === undefined ? undefined : findSection(lines, STEPS_HEADING)
  const boxes = steps === undefined ? [] : lines.slice(steps.start, steps.end).filter(l => /^[ \t]*- \[[ x]\]/.test(l))
  if (steps !== undefined && boxes.length > 0 && boxes.every(l => l.includes('- [x]'))) lines[steps.headingLine] = `${'#'.repeat(steps.level)} ${DONE_HEADING}`
  for (const { from, to } of edit.rename ?? []) {
    const s = findSection(lines, from)
    if (s === undefined && findSection(lines, to) !== undefined) continue
    if (s === undefined) missing.push(`見出し: ${from}`)
    else lines[s.headingLine] = `${'#'.repeat(s.level)} ${to}`
  }

  for (const { heading, body: text } of edit.sections ?? []) {
    const s = findSection(lines, heading)
    if (s === undefined) missing.push(`節: ${heading}`)
    else lines = [...lines.slice(0, s.start), '', ...text.trim().split('\n'), ...lines.slice(s.end)]
  }

  for (const { heading, text } of edit.append ?? []) {
    const s = findSection(lines, heading)
    if (s === undefined) missing.push(`節: ${heading}`)
    else lines = [...lines.slice(0, s.end), ...text.trim().split('\n'), ...lines.slice(s.end)]
  }

  return { body: lines.join('\n'), missing }
}

/** 計画の中で、人が読まなくてよい記録をまとめる見出し。 */
export const RECORD_HEADING = 'Claude の作業記録'

/** Issue 用に、Claude の作業記録を画面から隠す HTML コメントの始まりの行。 */
export const RECORD_OPEN = `<!-- ${RECORD_HEADING}（GitHub の画面には出ない）`

/** 「触るファイル」の本文の最上段のディレクトリを、件数を添えた `<details>` で畳む。畳んである段はそのまま残す。 */
function foldTouchedFiles(section: readonly string[]): string[] {
  const out: string[] = []
  let folded = false
  for (let i = 0; i < section.length; i++) {
    const line = section[i] ?? ''
    if (/^<details>/.test(line)) folded = true
    if (/^<\/details>/.test(line)) folded = false
    const dir = folded ? null : /^- `?([^`\[\]]+\/)`?[ \t]*$/.exec(line)
    if (dir === null) {
      out.push(line)
      continue
    }

    let j = i + 1
    while (j < section.length && (/^[ \t]+/.test(section[j] ?? '') || ((section[j] ?? '').trim() === '' && /^[ \t]+/.test(section[j + 1] ?? '')))) j++
    const children = section.slice(i + 1, j)
    const count = children.filter(l => /^[ \t]*- \[[ x]\]/.test(l)).length
    const indent = Math.min(...children.filter(l => l.trim() !== '').map(l => (/^[ \t]*/.exec(l)?.[0] ?? '').length))
    out.push(`<details><summary><code>${dir[1]}</code>（${count}件）</summary>`, '', ...children.map(l => l.slice(indent)), '', '</details>', '')
    i = j - 1
  }

  return out
}

/** HTML コメントの中に置く行の `-->` を崩す（GitHub は行の途中の `-->` でもコメントを閉じる）。 */
const escapeCommentEnd = (line: string) => line.replace(/-->/g, '-- >')

/** 変更を当てた後の Issue の本文を整える。画面に出る「触るファイル」の畳んでいない段を畳み、Claude の作業記録の中の `-->` を崩す。 */
export function normalizeIssueBody(body: string): string {
  let lines = body.split('\n')
  const recordAt = lines.findIndex(l => l.startsWith(RECORD_OPEN))
  const touched = findSection(lines, '触るファイル')
  if (touched !== undefined && (recordAt === -1 || touched.headingLine < recordAt)) lines = [...lines.slice(0, touched.start), ...foldTouchedFiles(lines.slice(touched.start, touched.end)), ...lines.slice(touched.end)]
  const open = lines.findIndex(l => l.startsWith(RECORD_OPEN))
  const close = lines.findLastIndex(l => /^-->[ \t]*$/.test(l))
  if (open !== -1 && close > open) lines = lines.map((l, i) => (i > open && i < close ? escapeCommentEnd(l) : l))
  return lines.join('\n').replace(/\n{3,}/g, '\n\n')
}

/** plan-template の形の計画を、Issue の description 用にする。表題・チケット行・1行の HTML コメントを落とし、作業記録の外の「触るファイル」をディレクトリごとに畳み、Claude の作業記録を HTML コメントで画面から隠す。 */
export function renderIssueBody(plan: string): string {
  const out: string[] = []
  let touched: string[] | undefined
  let inRecord = false
  const flushTouched = () => {
    if (touched !== undefined) out.push(...foldTouchedFiles(touched))
    touched = undefined
  }
  for (const line of plan.split('\n')) {
    if (/^<!--.*-->$/.test(line) || /^# /.test(line) || /^- \*\*チケット（/.test(line)) continue
    if (!inRecord && line.startsWith('## ')) {
      flushTouched()
      if (line.slice(3).trim() === RECORD_HEADING) {
        out.push(RECORD_OPEN)
        inRecord = true
        continue
      }
      out.push(line)
      if (line.slice(3).trim() === '触るファイル') touched = []
      continue
    }
    if (inRecord) out.push(escapeCommentEnd(line))
    else if (touched !== undefined) touched.push(line)
    else out.push(line)
  }

  flushTouched()
  if (inRecord) out.push('', '-->')
  return `${out.join('\n').replace(/\n{3,}/g, '\n\n').trim()}\n`
}

const checks = (text: string) => ({ done: (text.match(/^[ \t]*- \[x\]/gm) ?? []).length, open: (text.match(/^[ \t]*- \[ \]/gm) ?? []).length })

function sectionText(body: string, heading: string | RegExp): string | undefined {
  const lines = body.split('\n')
  const name = typeof heading === 'string' ? heading : lines.map(l => /^#{1,6}[ \t]+(.*)$/.exec(l)?.[1] ?? '').find(h => heading.test(h))
  if (name === undefined) return undefined
  const s = findSection(lines, name)

  return s === undefined ? undefined : lines.slice(s.start, s.end).join('\n')
}

export type PlanStatus = {
  steps: { done: number; open: number; heading: string } | undefined
  touchedFiles: { done: number; open: number } | undefined
  verification: { done: number; open: number } | undefined
  beforeMerge: { done: number; open: number } | undefined
  afterMerge: { done: number; open: number } | undefined
  confirmTest: boolean
  planReview: boolean
  screenCapture: '撮る' | '不要' | undefined
  screenTestApproved: boolean
  unresolvedDecisions: number
}

/** 計画の本文から、進み具合と承認の記録を読む。 */
export function planStatus(body: string): PlanStatus {
  const stepsHeading = /^#{1,6}[ \t]+(実装ステップ|対応内容（実施済み）)/m.exec(body)?.[1]
  const steps = stepsHeading === undefined ? undefined : sectionText(body, stepsHeading)
  const count = (heading: string | RegExp) => {
    const text = sectionText(body, heading)
    return text === undefined ? undefined : checks(text)
  }
  const decisions = sectionText(body, '決めたこと') ?? ''
  let separator = false
  let unresolved = 0
  for (const line of decisions.split('\n')) {
    if (/^\|[-: |]+\|$/.test(line)) separator = true
    else if (separator && /^\|.*\|/.test(line)) {
      const last = line.replace(/^\|/, '').replace(/\|[ \t]*$/, '').split('|').pop()?.trim() ?? ''
      if (last === '' || last === '未確定') unresolved++
    }
  }

  return {
    steps: steps === undefined || stepsHeading === undefined ? undefined : { ...checks(steps), heading: stepsHeading },
    touchedFiles: count('触るファイル'),
    verification: count('検証・完了条件'),
    beforeMerge: count(/^マージ前に Claude が実行する作業/),
    afterMerge: count('マージ後に確かめること'),
    confirmTest: body.includes('確認テスト: 合格'),
    planReview: body.includes('計画書レビュー: 合格'),
    screenCapture: planScreenCapture(body),
    screenTestApproved: /^画面テスト: ユーザー承認済み/m.test(body),
    unresolvedDecisions: unresolved,
  }
}

export const NO_SCREEN_CAPTURE = '画面キャプチャ: 不要（画面を持たないリポジトリ）'

/** 画面キャプチャの記載が無い本文に「不要」を書いた本文。Claude の作業記録の「画面テストの記録」節の先頭に入れ、節が無ければ作業記録の末尾に節を足す。作業記録が無い昔の形の計画は「画面テスト結果」節の先頭に入れる。記載があれば undefined。 */
export function withNoScreenCapture(body: string): string | undefined {
  if (planStatus(body).screenCapture !== undefined) return undefined
  const lines = body.split('\n')
  const insert = (at: number, added: string[]) => [...lines.slice(0, at), ...added, ...lines.slice(at)].join('\n')

  const record = findSection(lines, '画面テストの記録')
  if (record !== undefined) return insert(record.start, ['', NO_SCREEN_CAPTURE])
  const section = ['', '### 画面テストの記録', '', NO_SCREEN_CAPTURE]
  const open = lines.findIndex(l => l.startsWith(RECORD_OPEN))
  const close = open === -1 ? -1 : lines.findIndex((l, i) => i > open && /^-->/.test(l))
  if (close !== -1) {
    let at = close
    while (at > open + 1 && (lines[at - 1] ?? '').trim() === '') at--

    return insert(at, section)
  }

  const md = findSection(lines, RECORD_HEADING)
  if (md !== undefined) return insert(md.end, section)
  const old = findSection(lines, '画面テスト結果')
  if (old !== undefined) return insert(old.start, ['', NO_SCREEN_CAPTURE])

  const added = `## ${RECORD_HEADING}\n\n### 画面テストの記録\n\n${NO_SCREEN_CAPTURE}\n`
  return `${body.trimEnd()}\n\n${renderIssueBody(added).trim()}\n`
}

/** 状態を、skill や Claude が読む数行にする。 */
export function describeStatus(s: PlanStatus): string {
  const n = (c: { done: number; open: number } | undefined) => (c === undefined ? '節なし' : `残り ${c.open}／全 ${c.done + c.open}`)
  return [
    `- ${s.steps?.heading ?? '実装ステップ'}: ${n(s.steps)}`,
    `- 触るファイル: ${n(s.touchedFiles)}`,
    `- 検証・完了条件: ${n(s.verification)}`,
    ...(s.beforeMerge === undefined ? [] : [`- マージ前に Claude が実行する作業: ${n(s.beforeMerge)}`]),
    ...(s.afterMerge === undefined ? [] : [`- マージ後に確かめること: ${n(s.afterMerge)}`]),
    `- 確認テスト: ${s.confirmTest ? '合格の記録あり' : '記録なし'}`,
    `- 計画書レビュー: ${s.planReview ? '合格の記録あり' : '記録なし'}`,
    `- 決めたこと: 未確定 ${s.unresolvedDecisions} 行`,
    `- 画面キャプチャ: ${s.screenCapture ?? '記載なし'}${s.screenCapture === '撮る' ? `（画面テストの承認: ${s.screenTestApproved ? 'あり' : 'なし'}）` : ''}`,
  ].join('\n')
}

const READABLE_LINE_LIMIT = 80
/** ディレクトリ付きのパス。SOUL.md・Node.js のような名前だけのものと /gripe のようなコマンドは話題の名前として拾わない。 */
const FILE_PATH = /[\w.-]+\/[\w.-]+\/|[\w.-]+\/[\w-]+\.[a-z]+\b/
const LINE_NUMBER = /\.\w+:\d+|\d+(?:-\d+)?行目/

/** 人が読む節の1行に書いてはいけないもの。URL の中のスラッシュはパスに数えない。 */
const READABLE_LINE_RULES: readonly { message: string; hit: (text: string) => boolean }[] = [
  { message: `${READABLE_LINE_LIMIT} 字を超える行（一言にし、詳細は作業記録へ）`, hit: text => [...text].length > READABLE_LINE_LIMIT },
  { message: 'コードを書いた行（作業記録へ移せ）', hit: text => /`[^`]+`/.test(text) },
  { message: 'ファイルパスを書いた行（作業記録へ移せ）', hit: text => FILE_PATH.test(text.replace(/https?:\/\/\S+/g, '')) },
  { message: '行番号を書いた行（作業記録へ移せ）', hit: text => LINE_NUMBER.test(text.replace(/https?:\/\/\S+/g, '')) },
]

const itemCount = (lines: readonly string[]) => lines.filter(l => /^(?:- |\d+\. )/.test(l)).length

function splitHint(heading: string, lines: readonly string[]): string | undefined {
  const items = itemCount(lines)
  if (items <= 5) return undefined

  return `「${heading}」が ${items} 項目ある。サブ Issue に分けるかをユーザーに聞け`
}

/** 人が読む節と、節ごとの数の検査。 */
const READABLE_SECTIONS: Record<string, (text: string, lines: readonly string[]) => string | undefined> = {
  背景: text => {
    const sentences = text.split('。').filter(s => s.trim() !== '').length
    if (sentences <= 2) return undefined

    return `「背景」が ${sentences} 文ある（2 文までにしろ）`
  },
  変わること: (text, lines) => splitHint('変わること', lines),
  'Claude が決めたこと': () => undefined,
  未確認のこと: (text, lines) => splitHint('未確認のこと', lines),
  実装ステップ: (text, lines) => {
    const items = itemCount(lines)
    if (items <= 5) return undefined

    return `「実装ステップ」が ${items} 個ある（5 個までにし、超えるならサブ Issue に分けるかをユーザーに聞け）`
  },
}

/** 人が読む節の長さと、書いてはいけないもの（パス・コード・行番号）を拾う。 */
function lintReadable(body: string): string[] {
  const findings: string[] = []
  for (const [heading, countRule] of Object.entries(READABLE_SECTIONS)) {
    const text = sectionText(body, heading)
    if (text === undefined) continue

    const lines = text.split('\n').filter(l => l.trim() !== '')
    for (const line of lines) {
      const plain = line.replace(/^[ \t]*(?:- \[[ x]\] |- |\d+\. )/, '').trim()
      for (const rule of READABLE_LINE_RULES.filter(r => r.hit(plain))) findings.push(`${rule.message}「${heading}」: ${plain}`)
    }

    const counted = countRule(text, lines)
    if (counted !== undefined) findings.push(counted)
  }

  return findings
}

/** 計画書レビューの観点のうち、機械で見られるもの。 */
export function lintPlan(body: string, missingPaths: readonly string[]): string[] {
  const findings: string[] = []
  for (const m of body.matchAll(/^.*(要確認|保留|後で決める|TODO|TBD).*$/gm)) findings.push(`取り残された注記: ${m[0].trim()}`)
  const s = planStatus(body)
  if (s.unresolvedDecisions > 0) findings.push(`「決めたこと」表に未確定の行が ${s.unresolvedDecisions} 行ある`)
  if (sectionText(body, '変わること') === undefined && sectionText(body, 'ゴール') === undefined) findings.push('「変わること」節が無い')
  if (sectionText(body, '変わること') !== undefined) {
    const chosen = (sectionText(body, '決めたこと') ?? '').split('\n').filter(l => /^\|.*Claude（ゴールから選択）.*\|/.test(l)).length
    const listed = ((sectionText(body, 'Claude が決めたこと') ?? '').match(/^- /gm) ?? []).length
    if (listed < chosen) findings.push(`「決めたこと」表の Claude（ゴールから選択）の行が ${chosen} 行あるのに「Claude が決めたこと」節は ${listed} 項目しか無い`)
  }

  const verification = sectionText(body, '検証・完了条件')
  if (verification === undefined) findings.push('「検証・完了条件」節が無い')
  else {
    const afterMerge = new Set((sectionText(body, 'マージ後に確かめること') ?? '').split('\n').filter(l => !/^[ \t]*- \[[ x]\]/.test(l)))
    for (const line of verification.split('\n').filter(l => /^[ \t]*- /.test(l) && !afterMerge.has(l))) {
      if (!/`[^`]+`|[0-9]/.test(line)) findings.push(`確かめるコマンドか数字の無い完了条件: ${line.trim()}`)
    }
  }

  for (const m of body.matchAll(/^(#{2,6})[ \t]+(.+)\n+(?=(#{2,6})[ \t]|$(?![\s\S]))/gm)) {
    if ((m[3] ?? '').length <= (m[1] ?? '').length) findings.push(`中身の無い節（見出しごと消せ）: ${m[2]}`)
  }

  for (const m of body.matchAll(/^#{2,6}[ \t]+(.+)\n+(なし|特になし)[。]?[ \t]*$/gm)) {
    if (!/計画書レビュー/.test(m[1] ?? '')) findings.push(`「なし」とだけ書いた節（見出しごと消せ）: ${m[1]}`)
  }

  findings.push(...screenTableFindings(body))
  for (const p of missingPaths) findings.push(`実在しないパス: ${p}`)
  findings.push(...lintReadable(body))

  return findings
}

/** 「画面テスト結果」の表のセルの書き方の違反。 */
export function screenTableFindings(body: string): string[] {
  const findings: string[] = []
  let header: string[] | undefined
  for (const line of (sectionText(body, '画面テスト結果') ?? '').split('\n')) {
    if (!/^\|.*\|[ \t]*$/.test(line)) {
      header = undefined
      continue
    }

    const cells = line.replace(/^\|/, '').replace(/\|[ \t]*$/, '').split('|').map(c => c.trim())
    if (header === undefined) header = cells
    else if (!/^[-: |]+$/.test(line)) {
      const place = cells[0] ?? ''
      cells.forEach((cell, i) => {
        const name = header?.[i] ?? ''
        if (name === '変更前' || name === '変更後') {
          const images = cell.match(/!\[[^\]]*\]\([^)]*\)/g) ?? []
          if (images.length > 1) findings.push(`画面テスト結果の「${place}」の${name}: 画像は1枚だけにしろ`)
          if (images.length > 0 && cell.replace(/!\[[^\]]*\]\([^)]*\)/g, '').replace(/<br\s*\/?>/g, '').trim() !== '') findings.push(`画面テスト結果の「${place}」の${name}: 画像の他に文字を書くな`)
        }

        if (name === '違い' && /^(なし|同じ|差なし|変化なし)[。]?$/.test(cell)) findings.push(`画面テスト結果の「${place}」の違い: 差が無い行は空欄にしろ`)
      })
    }
  }

  return findings
}

/** 「触るファイル」の行に書いたパス（ディレクトリの段をつないだもの）。新規・削除と書いたものは実在を見ない。 */
export function touchedPaths(body: string): string[] {
  return planTouchedFiles(body)
    .filter(f => !/新規|削除/.test(f.note))
    .map(f => f.path)
    .filter(p => p.includes('/') || p.includes('.'))
}
