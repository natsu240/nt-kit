import type { EngineInterface, TurnUsage } from 'claude-code'
import type { NkDeveloperSpecs } from '../../types'
import { registerAgent, ReviewCancelled, ROLE_TOOLS, runAgent, throwIfCancelled, type AgentAnswer } from './agents'
import {
  askAboutCarriedOver,
  CATEGORIES,
  type ClassifiedFinding,
  classify,
  deferDetails,
  type Finding,
  fingerprint,
  MACRO_ENGINE,
  mergeByFingerprint,
  notBlocking,
  parseReviewerOutput,
  parseVerifierOutput,
  type PreviousStatus,
  type RawFinding,
  type ReviewerOutput,
  RULES_ENGINE,
  rulesFindings,
  SECOND_LIMIT_WARNING,
  type Urgency,
  type Verdict,
} from './findings'
import { markOrcaReview } from './inputs'
import { mediaDir as mediaDirOf } from './media'
import { prepare, type Prepared, type ReviewRequest } from './prepare'
import { INCREMENTAL_SECTION, INTERNAL_SEARCH_RULE, LEGACY_RULE, OPEN_PRS_RULE, RULES_FINDINGS_SECTION, URGENCY_SECTION } from './sections'
import { appendRun, previousFingerprints, previousOpenFindings, resurfaceDeferred, type RunRecord, type StageRecord } from './record'
import { renderGuide, renderReport } from './report'
import { explore, prepareBaseApp, probeApp, runChecks, startApp, type BaseApp, type RuntimeCheck } from './runtime'
import { checkRequest, rememberChecked, runCheck, targetsText } from '../rules-check/run'
import { addedLines } from '../shell/added-lines'
import { git, run } from '../shell/process'
import { status } from '../shell/chat-ui'

export type ReviewOutcome = { text: string; guide: string; done: boolean }

type Stages = {
  list: StageRecord[]
  add: (name: string, startedAt: number, answers: (AgentAnswer | undefined)[]) => Promise<void>
}

function makeStages($: EngineInterface): Stages {
  const list: StageRecord[] = []
  return {
    list,
    async add(name, startedAt, answers) {
      const usages = answers.map(a => a?.usage).filter((u): u is TurnUsage => u !== undefined)
      list.push({
        name,
        ms: (await $.clock.now()) - startedAt,
        input_tokens: usages.reduce((s, u) => s + u.input_tokens, 0),
        output_tokens: usages.reduce((s, u) => s + u.output_tokens, 0),
        cache_read_tokens: usages.reduce((s, u) => s + (u.cache_read_input_tokens ?? 0), 0),
        note: '',
      })
    },
  }
}

async function readPrompt($: EngineInterface, name: string): Promise<string> {
  return $.fs.read(`${$.plugin.root}/hooks/deep-review/prompts/${name}.md`)
}

export type AgentFile = { prompt: string; model: string; effort: string; tools: string[] }

/** agent ファイルを frontmatter の model・effort・tools と本文に分ける。frontmatter に無い値は空にする。 */
export function parseAgentFile(text: string): AgentFile {
  const m = text.match(/^---\n([\s\S]*?)\n---\n/)
  const field = (key: string) => (m?.[1] ?? '').match(new RegExp(`^${key}:[ \\t]*(.*)$`, 'm'))?.[1]?.trim() ?? ''

  return {
    prompt: text.slice(m?.[0].length ?? 0).trim(),
    model: field('model'),
    effort: field('effort'),
    tools: field('tools').split(',').map(t => t.trim()).filter(Boolean),
  }
}

/** plugin の agent ファイル（browser-operator・design-reviewer）を、deep-review の agent に使う。 */
async function agentFile($: EngineInterface, name: string): Promise<AgentFile | undefined> {
  const path = `${$.plugin.root}/agents/${name}.md`
  if (!(await $.fs.exists(path))) return undefined

  return parseAgentFile(await $.fs.read(path))
}

function fileList(label: string, paths: string[], rule = ''): string {
  if (paths.length === 0) return ''

  return `## ${label}\n\n${paths.map(p => `- ${p}`).join('\n')}${rule ? `\n\n${rule}` : ''}`
}

/** 依頼文の仕様の節。取得済みのファイルに元の URL を添え、置き場所の一覧の位置づけと突き合わせられるようにする。 */
export function specSections(specs: NkDeveloperSpecs['files'], searchOnlyUrls: readonly string[], specSources: string): string[] {
  const parts: string[] = []
  if (specs.length > 0) parts.push(`## 仕様（取得済み）\n\n${specs.map(s => `- ${s.path}（${s.url}）`).join('\n')}`)
  if (searchOnlyUrls.length > 0) parts.push(`## 検索しないと中身が決まらない仕様\n\n${searchOnlyUrls.map(u => `- ${u}`).join('\n')}`)
  if (specSources) parts.push(`## 仕様の置き場所と位置づけ（「仕様（取得済み）」に無い資料は MCP で探して読め。どれも位置づけに従って使え）\n\n${specSources}`)

  return parts
}

export { INCREMENTAL_SECTION }

/** 前提・設計をレビュアーに一緒に見させる回だけ依頼文に足す節。レビュアーの指示文はこの見出しで見るものを広げる。 */
export function designSection(designReviewerPath: string): string {
  return `## 前提・設計\n\n前提・設計を見る別の担当は走らない。照合に加えて、${designReviewerPath} の「やること」の観点と「調べ方」で前提・設計も疑え。`
}

/**
 * レビュアーへの依頼文。中身はファイルで渡し、Read で全文読ませる。別のモデルには資料の検索結果を渡さない（docSearch を false）。
 * @param designReviewerPath 前提・設計もレビュアーに見させる回だけ、観点を書いた agent ファイルのパスを渡す
 */
export function reviewerRequest(p: Prepared, previous: RunRecord['findings'], docSearch = true, designReviewerPath = ''): string {
  const parts = [
    `作業フォルダ（PROJECT_ROOT）: ${p.projectRoot}`,
    `差分は${p.diffFrom}からのものだ。`,
    fileList('差分', [p.diffPath]),
    fileList('リポジトリのルール', [p.rulesPath]),
    fileList('個人・リポジトリ固有のレビュールール', p.personalRuleFiles),
    fileList('PR 本文とコメント', p.prContextPath ? [p.prContextPath] : []),
    fileList('実装計画', p.planPath ? [p.planPath] : []),
    ...specSections(p.specs, p.searchOnlySpecUrls, p.repoConfig.specSources),
    fileList('過去の計画と関連 PR（差分のファイル・チケットに関係するものを全文読め）', p.historyPath ? [p.historyPath, ...p.historyPrPaths] : []),
    fileList('変更ファイルが重なるオープン PR（参考情報。全文読め）', p.openPrsPath ? [p.openPrsPath, ...p.openPrPaths] : [], OPEN_PRS_RULE),
    fileList('資料の検索結果（全文読み、差分の前提に関わる資料は開いて読め）', docSearch && p.docSearchPath ? [p.docSearchPath] : [], INTERNAL_SEARCH_RULE),
  ]
  if (p.repoConfig.legacySource) parts.push(`## 移行元\n\n${p.repoConfig.legacySource}\n\n${LEGACY_RULE}`)
  if (p.libraries.length > 0) parts.push(`## 差分で使うライブラリと版\n\n${p.libraries.map(l => `- ${l}`).join('\n')}`)
  if (p.docFiles.length > 0) parts.push(`## リポジトリ内の文書（差分に関係するものだけ読め）\n\n${p.docFiles.map(d => `- ${d}`).join('\n')}`)
  if (previous.length > 0) {
    parts.push(`## 前回の指摘（直ったかを確かめろ）\n\n${previous.map(f => `- id: ${f.id} / ${f.file}:${f.line} / ${f.description}`).join('\n')}`)
  }

  if (p.isIncremental) parts.push(INCREMENTAL_SECTION)
  if (designReviewerPath) parts.push(designSection(designReviewerPath))

  return parts.filter(Boolean).join('\n\n')
}

/** 前提・設計を誰が見るか。macro は別の担当、reviewer はレビュアーが照合と一緒に見る、none は見ない。 */
export type DesignReviewer = 'macro' | 'reviewer' | 'none'

/** この回の前提・設計を誰が見るかを決める。 */
export function designReviewer(p: Pick<Prepared, 'isIncremental' | 'isLight' | 'isOwnChange' | 'planPath'>): DesignReviewer {
  if (p.isIncremental || p.isLight) return 'none'
  if (p.isOwnChange && p.planPath !== '') return 'reviewer'

  return 'macro'
}

/**
 * レビュアーを起動し、答えが読めなければ理由を添えて1回だけ起動し直す。
 * @param label 状況表示と警告に出す担当の名前
 */
async function runReviewer($: EngineInterface, agent: string, request: string, signal: AbortSignal, label = 'レビュー'): Promise<{ output: ReviewerOutput | undefined; answers: AgentAnswer[]; error: string }> {
  const first = await runAgent($, agent, request, `deep-review: ${label}`, signal)
  const parsed = parseReviewerOutput(first.answer)
  if (parsed) return { output: parsed, answers: [first], error: '' }
  const retry = await runAgent($, agent, `${request}\n\n## 前回の答えが読めなかった\n\n最後の答えを指定の JSON 1つだけにしろ。前回の答えの先頭: ${first.answer.slice(0, 300) || first.reason}`, `deep-review: ${label}（やり直し）`, signal)
  const reparsed = parseReviewerOutput(retry.answer)

  return { output: reparsed, answers: [first, retry], error: reparsed ? '' : `Claude の${label}の答えが2回とも読めなかった（${retry.reason || retry.answer.slice(0, 200)}）` }
}

/** 指摘の起点行の場所。trigger に場所があればそれを、無ければ file と line を使う。行が分からなければ undefined。 */
export function anchorOf(f: RawFinding): { file: string; line: number } | undefined {
  const m = f.trigger.match(/^(.+?):L?(\d+)/)
  const line = Number(m?.[2] ?? f.line)
  if (!line) return undefined

  return { file: (m?.[1] ?? f.file).replace(/^\.\//, ''), line }
}

async function anchorText($: EngineInterface, root: string, f: RawFinding): Promise<string | undefined> {
  const anchor = anchorOf(f)
  if (!anchor) return undefined
  const path = `${root}/${anchor.file}`
  if (!(await $.fs.exists(path))) return undefined

  return (await $.fs.read(path)).split('\n')[anchor.line - 1]
}

/** `git diff -U0` の出力で、line が変更後の側の変わった行か、行を消した位置の直前・直後の行なら true。 */
export function touchedByDiff(diff: string, line: number): boolean {
  for (const m of diff.matchAll(/^@@ -\d+(?:,\d+)? \+(\d+)(?:,(\d+))? @@/gm)) {
    const start = Number(m[1])
    const count = Number(m[2] ?? 1)
    const end = count === 0 ? start + 1 : start + count - 1
    if (line >= start && line <= end) return true
  }

  return false
}

/** 起点行が commit から作業ツリーまでの変更に触れておらず、その行を書いたコミットが commit かその祖先なら true。 */
export async function anchorExistedAt($: EngineInterface, root: string, commit: string, f: RawFinding): Promise<boolean> {
  const anchor = anchorOf(f)
  if (!anchor) return false
  const diff = await git($, root, ['diff', '-U0', commit, '--', anchor.file])
  if (!diff.ok || touchedByDiff(diff.stdout, anchor.line)) return false
  const blamed = await git($, root, ['blame', '--porcelain', '-L', `${anchor.line},${anchor.line}`, '--', anchor.file])
  const lineCommit = blamed.ok ? (blamed.stdout.split(/\s/)[0] ?? '') : ''
  if (!lineCommit || /^0+$/.test(lineCommit)) return false

  return (await git($, root, ['merge-base', '--is-ancestor', lineCommit, commit])).ok
}

async function carriedOverIds($: EngineInterface, root: string, commit: string, findings: ClassifiedFinding[]): Promise<Set<string>> {
  const ids = new Set<string>()
  for (const f of findings) {
    if (f.decision !== 'reject' && (await anchorExistedAt($, root, commit, f))) ids.add(f.id)
  }

  return ids
}

async function withFingerprints($: EngineInterface, root: string, items: { finding: RawFinding; engine: string }[]) {
  const out: { finding: RawFinding; engine: string; fingerprint: string }[] = []
  for (const item of items) out.push({ ...item, fingerprint: await fingerprint(item.finding, await anchorText($, root, item.finding)) })

  return out
}

/** 前提・設計を見る担当を走らせる。細部の指摘を後回しにするかを決めるため、ミクロのレビュアーより先に終わらせる。 */
async function runMacro($: EngineInterface, agent: string, request: string, stages: Stages, signal: AbortSignal): Promise<{ output: ReviewerOutput | undefined; error: string }> {
  void status($, 'deep-review: 前提・設計')
  const started = await $.clock.now()
  const result = await runReviewer($, agent, request, signal, '前提・設計のレビュアー')
  throwIfCancelled(signal)
  await stages.add('前提・設計（Claude）', started, result.answers)

  return { output: result.output, error: result.error }
}

/** 差分で足した・変えた行をルールと照らす。リポジトリのルールも個人ルールも無い回・照らす行が無い回は走らせない。自分の変更なら、照らした行をコミットの照合から除くために残す。 */
async function runRulesStage($: EngineInterface, p: Prepared, stages: Stages, signal: AbortSignal): Promise<{ findings: RawFinding[]; error: string }> {
  const diff = await $.fs.read(p.diffPath)
  const targets = addedLines(diff).filter(l => l.text.trim() !== '')
  const personalRuleFiles = p.personalRuleFiles.filter(f => f !== p.qualityAxesPath)
  const noRules = (await $.fs.read(p.rulesPath)).trim() === '(なし)' && personalRuleFiles.length === 0
  if (noRules || targets.length === 0) return { findings: [], error: '' }

  const started = await $.clock.now()
  const targetsPath = `${p.runDir}/rules-targets.txt`
  await $.fs.write(targetsPath, targetsText(targets))
  const request = checkRequest({ root: p.projectRoot, diffPath: p.diffPath, rulesPath: p.rulesPath, targetsPath, personalRuleFiles, outOfScope: !p.isIncremental })
  const result = await runCheck($, request, 'deep-review: ルールとの照合', 60, signal)
  throwIfCancelled(signal)
  await stages.add('ルールとの照合', started, [])
  if (!result.ok) return { findings: [], error: `ルールとの照合が失敗した（${result.reason}）` }
  if (p.isOwnChange) await rememberChecked($, p.projectRoot, diff)

  return { findings: rulesFindings(result.violations, result.outOfScope), error: '' }
}

/** 検証役の依頼文。条件が当てはまる回だけ、分け方の指示を足す。 */
export function verifierRequest(request: string, p: Pick<Prepared, 'prContextPath' | 'isOwnChange'>, findings: Finding[]): string {
  const parts = [request]
  if (findings.some(f => f.engines.includes(RULES_ENGINE))) parts.push(RULES_FINDINGS_SECTION)
  if (p.prContextPath && !p.isOwnChange) parts.push(URGENCY_SECTION)

  return parts.join('\n\n')
}

async function verify($: EngineInterface, agent: string, p: Prepared, findings: Finding[], request: string, signal: AbortSignal): Promise<{ verdicts: Verdict[]; added: RawFinding[]; urgency?: Urgency; answer: AgentAnswer; error: string }> {
  const path = `${p.runDir}/findings.json`
  await $.fs.write(path, JSON.stringify(findings, null, 2))
  const answer = await runAgent($, agent, `${request}\n\n## 検証する指摘\n\n- ${path}`, 'deep-review: 正誤検証', signal)
  const parsed = parseVerifierOutput(answer.answer)
  if (!parsed) return { verdicts: [], added: [], answer, error: `検証役の答えが読めなかった（${answer.reason || answer.answer.slice(0, 200)}）。全件を「ユーザーに聞く」に回した` }

  return { verdicts: parsed.verdicts, added: parsed.new_findings, ...(parsed.urgency ? { urgency: parsed.urgency } : {}), answer, error: '' }
}

/** 動かした結果で判定を動かす。再現しても、approve を止めない確認は直させる指摘に上げない。 */
export function applyRuntime(f: ClassifiedFinding, check: RuntimeCheck | undefined): ClassifiedFinding & { runtime?: RuntimeCheck } {
  if (!check) return f
  const media = check.media?.length ? { media: check.media } : {}
  if (check.result === 'reproduced' && (f.decision === 'ask' || f.decision === 'confirm') && !f.depends_on_intent && f.blocks_approval !== false) return { ...f, ...media, decision: 'adopt', reason: `${f.reason}／動かして再現した`, runtime: check }
  if (check.result === 'not_reproduced' && f.decision === 'adopt') return { ...f, ...media, decision: 'ask', reason: `${f.reason}／動かしたが再現しなかった`, runtime: check }

  return { ...f, ...media, runtime: check }
}

/** レビューを最後まで進め、モデルに返す本文を作る。signal で中止したとき・レビューの agent が止められたときは、起動した agent と別のモデルのレビューを止めて中止の結果を返す。 */
export async function runReview($: EngineInterface, request: ReviewRequest, decideTool: string, signal?: AbortSignal): Promise<ReviewOutcome> {
  const control = new AbortController()
  const forward = (): void => control.abort(signal?.reason)
  if (signal?.aborted) forward()
  signal?.addEventListener('abort', forward, { once: true })
  try {
    return await reviewUntilDone($, request, decideTool, control.signal)
  } catch (error) {
    if (!(error instanceof ReviewCancelled)) throw error
    control.abort(error.message)
    return { text: `deep-review を中止した: ${error.message}`, guide: '', done: false }
  } finally {
    signal?.removeEventListener('abort', forward)
  }
}

async function reviewUntilDone($: EngineInterface, request: ReviewRequest, decideTool: string, signal: AbortSignal): Promise<ReviewOutcome> {
  const startedAt = await $.clock.now()
  const stages = makeStages($)
  void status($, 'deep-review: 準備')
  const outcome = await prepare($, request, signal)
  if (outcome.kind !== 'ready') void status($, undefined)
  if (outcome.kind === 'abort') return { text: `deep-review を中止した: ${outcome.reason}`, guide: '', done: false }
  if (outcome.kind === 'choose-base') {
    return {
      text: `比較元のブランチの候補が複数ある: ${outcome.candidates.join(' / ')}`,
      guide: `AskUserQuestion で比較元を選ばせ、base_branch を付けて deep-review を呼び直せ。`,
      done: false,
    }
  }

  const p = outcome.prepared
  await markOrcaReview($, p.projectRoot, p.mainRoot, p.prNumber)
  const warnings = [...outcome.warnings]
  await stages.add('準備', startedAt, [])

  const effort = p.isLight ? 'low' : 'medium'
  const design = designReviewer(p)
  const designFile = design === 'none' ? undefined : await agentFile($, 'design-reviewer')
  const macroFile = design === 'macro' ? designFile : undefined
  const macroAgent = macroFile ? await registerAgent($, 'deep-review-macro', macroFile.prompt, macroFile.effort || 'high', macroFile.model || 'opus', macroFile.tools) : undefined
  if (design !== 'none' && !designFile) warnings.push('agents/design-reviewer.md が見つからないため、前提・設計のレビューをしなかった')
  if (designFile?.tools.includes('WebSearch') && !(await $.tool.list()).some(t => t.name === 'WebSearch')) warnings.push('WebSearch が使えないため、前提・設計のレビューは WebFetch だけで調べた')
  const reviewerTools = design === 'reviewer' && designFile ? [...new Set([...ROLE_TOOLS['deep-review-reviewer'], ...designFile.tools])] : undefined
  const reviewerAgent = await registerAgent($, 'deep-review-reviewer', await readPrompt($, 'reviewer'), effort, 'opus', reviewerTools)
  const verifierAgent = await registerAgent($, 'deep-review-verifier', await readPrompt($, 'verifier'), 'medium')
  const runtimeAgent = await registerAgent($, 'deep-review-runtime', await readPrompt($, 'runtime'), 'medium')
  const browserFile = await agentFile($, 'browser-operator')
  const browserAgent = browserFile ? await registerAgent($, 'deep-review-browser', browserFile.prompt, 'medium', 'sonnet') : undefined

  const app = p.isLight ? { enabled: false, startedByUs: false, reason: '軽いレビュー' } : await startApp($, p.projectRoot, p.repoConfig.browserRules)
  const basePromise: Promise<BaseApp> | undefined = app.enabled && browserAgent ? prepareBaseApp($, p.projectRoot, p.prNumber, p.baseBranch) : undefined
  basePromise?.catch(() => undefined)

  try {
    throwIfCancelled(signal)
    const previous = previousOpenFindings(p.record)
    const request_ = reviewerRequest(p, previous)
    const claudeRequest = design === 'reviewer' && designFile ? reviewerRequest(p, previous, true, `${$.plugin.root}/agents/design-reviewer.md`) : request_
    const macro = macroAgent ? await runMacro($, macroAgent, request_, stages, signal) : undefined
    if (macro?.error) warnings.push(macro.error)
    void status($, 'deep-review: レビュー')
    const reviewStarted = await $.clock.now()
    const [claude, second, rules] = await Promise.all([
      runReviewer($, reviewerAgent, claudeRequest, signal),
      p.isLight ? Promise.resolve(null) : readPrompt($, 'reviewer').then(instruction => $.nkDeveloper.secondReview({ projectRoot: p.projectRoot, mainRoot: p.mainRoot, runDir: p.runDir, prompt: `${instruction}\n\n${reviewerRequest(p, previous, false)}`, categories: [...CATEGORIES] }, { signal })),
      runRulesStage($, p, stages, signal),
    ])
    throwIfCancelled(signal)
    await stages.add('レビュー（Claude）', reviewStarted, claude.answers)
    if (second) stages.list.push({ name: `レビュー（${second.name}）`, ms: second.ms, input_tokens: 0, output_tokens: 0, cache_read_tokens: 0, note: second.ok ? '' : second.error.slice(0, 300) })
    if (claude.error) warnings.push(claude.error)
    if (rules.error) warnings.push(rules.error)
    const secondOutput = second?.ok ? parseReviewerOutput(second.text) : undefined
    if (second && !secondOutput) {
      const reason = (second.error || '答えが読めなかった').slice(0, 400)
      warnings.push(second.limited ? `${SECOND_LIMIT_WARNING}: ${second.name}: ${reason}` : `${second.name} 側が失敗したため Claude 側だけで見た: ${reason}`)
    }

    const raw = [
      ...(macro?.output?.findings ?? []).map(finding => ({ finding, engine: MACRO_ENGINE })),
      ...(claude.output?.findings ?? []).map(finding => ({ finding, engine: 'claude' })),
      ...(secondOutput?.findings ?? []).map(finding => ({ finding, engine: (second?.name ?? '').toLowerCase() })),
      ...rules.findings.map(finding => ({ finding, engine: RULES_ENGINE })),
    ]
    const seen = previousFingerprints(p.record)
    const fingerprinted = (await withFingerprints($, p.projectRoot, raw)).filter(x => !seen.has(x.fingerprint))
    const merged = mergeByFingerprint(fingerprinted)
    const fingerprintOf = new Map(fingerprinted.map(x => [x.fingerprint.slice(0, 12), x.fingerprint]))
    const previousStatus: PreviousStatus[] = [...(claude.output?.previous_status ?? []), ...(secondOutput?.previous_status ?? []).filter(s => !claude.output?.previous_status.some(c => c.id === s.id))]

    let verdicts: Verdict[] = []
    let urgency: Urgency | undefined
    const added: RawFinding[] = []
    if (!p.isLight && merged.length > 0) {
      void status($, 'deep-review: 正誤検証')
      const verifyStarted = await $.clock.now()
      const v = await verify($, verifierAgent, p, merged, verifierRequest(request_, p, merged), signal)
      await stages.add('正誤検証', verifyStarted, [v.answer])
      if (v.error) warnings.push(v.error)
      verdicts = v.verdicts
      urgency = v.urgency
      added.push(...v.added)
    }

    const addedFingerprinted = (await withFingerprints($, p.projectRoot, added.map(finding => ({ finding, engine: 'verifier' })))).filter(x => !seen.has(x.fingerprint) && !fingerprintOf.has(x.fingerprint.slice(0, 12)))
    for (const x of addedFingerprinted) fingerprintOf.set(x.fingerprint.slice(0, 12), x.fingerprint)
    let classified: (ClassifiedFinding & { runtime?: RuntimeCheck })[] = [
      ...classify(merged, verdicts, p.isLight),
      ...mergeByFingerprint(addedFingerprinted).map(f => ({ ...f, decision: 'ask' as const, reason: '検証役が追加した指摘' })),
    ]

    const statusLines: string[] = []
    const probe = app.enabled ? await probeApp($, p.projectRoot) : undefined
    const mediaDir = mediaDirOf(p.recordPath, p.record.key, startedAt)
    if (probe?.reachable) await run($, ['mkdir', '-p', mediaDir])
    if (probe) statusLines.push(`アプリの URL: ${probe.reachable ? '届いた' : '届かない'}`)
    if (app.enabled && probe && classified.length > 0) {
      void status($, 'deep-review: 実行確認')
      const checkStarted = await $.clock.now()
      const checked = await runChecks($, runtimeAgent, browserAgent, p.projectRoot, p.diffPath, p.repoConfig.browserRules, probe, classified, mediaDir, signal)
      await stages.add('実行確認', checkStarted, checked.answers)
      classified = classified.map(f => applyRuntime(f, checked.checks.find(c => c.id === f.id)))
      statusLines.push(`実行確認: ${checked.checks.length} 件を確かめた（うち確かめられなかった ${checked.checks.filter(c => c.result === 'unverified').length} 件）`)
      if (checked.note) statusLines.push(checked.note)
    } else {
      statusLines.push(`実行確認: 実施せず（${app.enabled ? '指摘が無い' : app.reason}）`)
    }

    const base = basePromise ? await basePromise : undefined
    throwIfCancelled(signal)
    if (base && 'path' in base && browserAgent && probe?.reachable) {
      void status($, 'deep-review: 画面の探索')
      const exploreStarted = await $.clock.now()
      const contexts = [p.prContextPath, p.planPath, ...p.specs.map(s => s.path), p.historyPath, ...p.historyPrPaths].filter(Boolean)
      const explored = await explore($, browserAgent, p.projectRoot, base.path, p.diffPath, contexts, p.qualityAxesPath, p.repoConfig.browserRules, probe, mediaDir, signal)
      await stages.add('画面の探索', exploreStarted, [explored.answer])
      if (explored.blocked) warnings.push(`画面の探索で変更前後の操作を試せなかった: ${explored.blocked.slice(0, 400)}`)
      else statusLines.push(explored.operations.length > 0 ? `画面の探索: ${explored.operations.length} 件の操作を変更前後で試した` : `画面の探索: 失敗（試した操作の申告が無い。${explored.answer.reason}）`)
      for (const e of explored.findings) {
        const finding: RawFinding = {
          file: e.file,
          line: e.line,
          category: 'bug',
          trigger: '',
          depends_on_intent: true,
          description: e.description,
          evidence: `手順: ${e.procedure}／変更前: ${e.observation_before}／変更後: ${e.observation_after}`,
          impact: `画面を操作する人に見える挙動が変わる（変更前: ${e.observation_before}／変更後: ${e.observation_after}）`,
        }
        const [x] = await withFingerprints($, p.projectRoot, [{ finding, engine: 'explorer' }])
        if (!x || seen.has(x.fingerprint)) continue
        fingerprintOf.set(x.fingerprint.slice(0, 12), x.fingerprint)
        classified.push({ ...finding, id: x.fingerprint.slice(0, 12), engines: ['explorer'], decision: 'ask', reason: '変更前後で挙動が違う。意図した変更かは作者の判断が要る', ...notBlocking(e), ...(e.media.length > 0 ? { media: e.media } : {}) })
      }
    } else if (app.enabled) {
      statusLines.push(`画面の探索: 実施せず（${!browserAgent ? 'browser-operator が見つからない' : !probe?.reachable ? 'アプリの URL に届かない' : base && 'skipped' in base ? base.skipped : '変更前のアプリが無い'}）`)
    }

    if (p.isIncremental) classified = askAboutCarriedOver(classified, await carriedOverIds($, p.projectRoot, p.record.last_reviewed_commit, classified))
    const resurfaced = resurfaceDeferred(previous, previousStatus)
    for (const f of resurfaced) fingerprintOf.set(f.id, f.fingerprint)
    classified = deferDetails([...classified, ...resurfaced.map(({ fingerprint: _, ...f }) => f)])
    const runRecord: RunRecord = {
      started_at: new Date(startedAt).toISOString(),
      target: p.target,
      mode: p.isLight ? 'light' : 'full',
      head: p.head,
      diff_from: p.diffFrom,
      is_own_change: p.isOwnChange,
      unattended: request.unattended,
      aborted: '',
      warnings,
      stages: stages.list,
      previous_status: previousStatus,
      findings: classified.map(f => ({ ...f, fingerprint: fingerprintOf.get(f.id) ?? f.id })),
    }
    await appendRun($, p.recordPath, p.record.repo, p.record.key, runRecord, claude.output ? p.head : '')
    await run($, ['rm', '-rf', p.runDir])
    await run($, ['rmdir', mediaDir])

    const reportInput = {
      target: p.target,
      recordKey: p.record.key,
      isOwnChange: p.isOwnChange,
      authorNote: p.authorNote,
      isLight: p.isLight,
      lightReason: p.lightReason,
      diffFrom: p.diffFrom,
      warnings,
      statusLines: [...statusLines, `記録: ${p.recordPath}`],
      findings: classified,
      previousStatus: previousStatus.filter(s => !resurfaced.some(f => f.id === s.id)),
      ...(urgency && !p.isOwnChange ? { urgency } : {}),
    }
    return { text: renderReport(reportInput), guide: renderGuide(reportInput, decideTool), done: true }
  } finally {
    void status($, undefined)
  }
}
