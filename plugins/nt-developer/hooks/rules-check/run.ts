import type { EngineInterface } from 'claude-code'
import type { PendingViolation, RulesViolation } from '../../types'
import { registerAgent, runAgent } from '../deep-review/agents'
import { asRecord, parseJsonLoose, type RuleHit } from '../deep-review/findings'
import { collectRules } from '../deep-review/prepare'
import { recordNote, type DenialDetail } from '../otel/denials'
import { addedLines, lineKey, normalizeLine, type AddedLine } from '../shell/added-lines'
import { isAttendedSession } from '../shell/attended'
import { status } from '../shell/chat-ui'
import { atCommandHead, GH_SUB, GIT_SUB, SP } from '../shell/command'
import { commitsUnstaged } from '../shell/commit-scope'
import { effectiveCwd } from '../shell/effective-cwd'
import { sha256Hex } from '../shell/hash'
import { askOwn } from '../shell/own-ask'
import { git, run } from '../shell/process'
import { currentBranch, worktreeRoot } from '../shell/repo'
import { rulesSkills } from '../shell/rules-skills'

export const MOD = 'rules-check'

const DENIED = { plugin: 'nt-developer', key: 'rulesCheckDenied' } as const
const PENDING = { plugin: 'nt-developer', key: 'rulesCheckPending' } as const
const CHECKED = { plugin: 'nt-developer', key: 'rulesChecked' } as const
const COMMIT_TIMEOUT_MINUTES = 10
const PR_CREATE = atCommandHead(`${GH_SUB}pr${SP}+create(${SP}|$)`)
const PUSH = atCommandHead(`${GIT_SUB}push(${SP}|$)`)
const UNSTAGED_COMMIT = '🚫 このリポジトリではコミットのときにステージした差分をルールと照らすので、ステージに無い変更をコミットに入れる形（同じコマンドの git add・-a・--include・--only・パスの指定）では照らせない。git add と git commit を別の Bash に分け、パスを付けずに git commit し直せ。'
const ALL_VIOLATION = '全部違反として直させる'
const ALL_FALSE_POSITIVE = '全部誤検知として通す'
const REBUTTAL_HEAD = '<!-- 誤検知の違反だけ、見出しの下に反論（ルールの原文・コードの事実）を書け。 -->'

export type CheckOutput = { violations: RulesViolation[]; outOfScope: RuleHit[] }
export type CheckResult = ({ ok: true } & CheckOutput) | { ok: false; reason: string }
export type CommitCheck = { deny?: string; note?: string; detail?: DenialDetail }

/** 違反の id。ルールの引用は答えるたびに揺れるので、ファイルと行の中身だけで作る。 */
export async function violationId(v: Pick<RulesViolation, 'file' | 'text'>): Promise<string> {
  return (await sha256Hex(`${v.file}\n${normalizeLine(v.text)}`)).slice(0, 8)
}

function located(value: unknown): RuleHit | undefined {
  const r = asRecord(value)
  if (!r || typeof r.file !== 'string' || typeof r.rule !== 'string' || typeof r.text !== 'string' || r.rule.trim() === '') return undefined

  return { file: r.file.replace(/^\.\//, ''), line: Number.isInteger(r.line) ? (r.line as number) : 0, rule: r.rule, text: r.text }
}

/** 担当の答えを読む。形が違えば undefined を返す。ルールの原文が無い違反は捨てる。 */
export async function parseCheckOutput(text: string): Promise<CheckOutput | undefined> {
  const r = asRecord(parseJsonLoose(text))
  if (!r || !Array.isArray(r.violations)) return undefined
  const violations: RulesViolation[] = []
  for (const value of r.violations) {
    const v = located(value)
    if (!v) continue
    const fix = asRecord(value)?.fix
    violations.push({ ...v, fix: typeof fix === 'string' ? fix : '', id: await violationId(v) })
  }

  const outOfScope = (Array.isArray(r.out_of_scope) ? r.out_of_scope : []).map(located).filter((v): v is RuleHit => v !== undefined)

  return { violations, outOfScope }
}

export type CheckRequest = { root: string; diffPath: string; rulesPath: string; targetsPath: string; personalRuleFiles?: string[]; rebuttalPath?: string; outOfScope?: boolean }

/** 担当への依頼文。中身はファイルで渡し、Read で全文読ませる。 */
export function checkRequest(r: CheckRequest): string {
  const parts = [
    `作業フォルダ: ${r.root}`,
    `## 差分\n\n- ${r.diffPath}`,
    `## リポジトリのルール\n\n- ${r.rulesPath}`,
    ...(r.personalRuleFiles?.length ? [`## 個人・リポジトリ固有のルール\n\n${r.personalRuleFiles.map(f => `- ${f}`).join('\n')}`] : []),
    `## 照らす行\n\n- ${r.targetsPath}`,
    ...(r.rebuttalPath ? [`## 前回の違反と反論\n\n- ${r.rebuttalPath}`] : []),
    ...(r.outOfScope ? ['## 範囲の外も見る\n\n指示文の「範囲の外」節に従え。'] : []),
  ]
  return parts.join('\n\n')
}

export function targetsText(targets: readonly AddedLine[]): string {
  return targets.map(t => `${t.file}:${t.line}: ${t.text}`).join('\n')
}

async function readPrompt($: EngineInterface): Promise<string> {
  return $.fs.read(`${$.plugin.root}/hooks/rules-check/prompt.md`)
}

/** 担当を登録し、依頼文を渡して答えを待つ。起動できない・答えが読めない・時間切れは ok: false で返す。 */
export async function runCheck($: EngineInterface, request: string, description: string, timeoutMinutes: number, signal?: AbortSignal): Promise<CheckResult> {
  const agent = await registerAgent($, 'rules-check', await readPrompt($), 'medium')
  const answer = await runAgent($, agent, request, description, signal, timeoutMinutes)
  const parsed = await parseCheckOutput(answer.answer)
  if (!parsed) return { ok: false, reason: answer.reason || `答えが読めなかった: ${answer.answer.slice(0, 200)}` }

  return { ok: true, ...parsed }
}

async function scopeOf($: EngineInterface, root: string): Promise<string> {
  return `${root}\n${(await currentBranch($, root)) ?? ''}`
}

/** deep-review でルールと照らした差分の行を、コミットの照合から除くために残す。 */
export async function rememberChecked($: EngineInterface, root: string, diff: string): Promise<void> {
  const scope = await scopeOf($, root)
  const keys: string[] = []
  for (const l of addedLines(diff)) keys.push(await lineKey(l))
  const all = (await $.state.get(CHECKED)).value ?? {}
  await $.state.set(CHECKED, { ...all, [scope]: [...new Set([...(all[scope] ?? []), ...keys])] })
}

function violationLines(violations: readonly RulesViolation[]): string {
  return violations.map(v => `- [${v.id}] ${v.file}:${v.line}\n  ルール: ${v.rule}\n  行: ${v.text.trim()}\n  直し方: ${v.fix}`).join('\n')
}

export function denialText(violations: readonly RulesViolation[], rebuttalPath: string, repeated: boolean): string {
  return [
    `🚫 ${repeated ? '差分も反論も変わっていない。' : ''}ステージした差分がリポジトリのルールに反している（${violations.length} 件）。直してからコミットし直せ。`,
    violationLines(violations),
    `誤検知だと示せる違反は、${rebuttalPath} の見出しの下に反論を書き、差分を変えずにコミットし直せ。もう一度照らし、それでも違反なら判定待ちにしてコミットを通し、push・PR の作成の前に人に聞く。`,
  ].join('\n')
}

function rebuttalTemplate(violations: readonly RulesViolation[]): string {
  return [REBUTTAL_HEAD, ...violations.map(v => `## ${v.id} ${v.file}:${v.line}\n`)].join('\n\n')
}

/** 反論のファイルから、本文を書いた見出しごとの反論を読む。 */
export function parseRebuttals(text: string): Map<string, string> {
  const out = new Map<string, string>()
  for (const section of text.replace(REBUTTAL_HEAD, '').split(/^## /m).slice(1)) {
    const [head = '', ...body] = section.split('\n')
    const id = head.split(' ')[0] ?? ''
    const rebuttal = body.join('\n').trim()
    if (id && rebuttal) out.set(id, rebuttal)
  }

  return out
}

async function workDir($: EngineInterface): Promise<string> {
  return `${(await $.env.get('HOME')) ?? ''}/.claude/state/rules-check`
}

async function rebuttalPathOf($: EngineInterface, scope: string): Promise<string> {
  return `${await workDir($)}/rebuttal-${(await sha256Hex(scope)).slice(0, 12)}.md`
}

async function setDenied($: EngineInterface, scope: string, value: { diffKey: string; violations: RulesViolation[] } | undefined): Promise<void> {
  const { [scope]: _, ...rest } = (await $.state.get(DENIED)).value ?? {}
  await $.state.set(DENIED, value === undefined ? rest : { ...rest, [scope]: value })
}

function overlaps(a: string, b: string): boolean {
  return a !== '' && b !== '' && (a.includes(b) || b.includes(a))
}

/**
 * 担当が答えた違反を、照らす行の実際の中身に寄せる。同じファイル・行番号の行、無ければ同じファイルで中身が重なる行に寄せ、どれにも寄せられない違反は捨てる。
 *
 * 担当は行を一部だけ・複数行をまとめて・差分の `+` を付けて引用することがあり、そのままでは直したかの判定と反論の対応づけが外れる。
 */
export async function anchorToTargets(violations: readonly RulesViolation[], targets: readonly AddedLine[]): Promise<RulesViolation[]> {
  const anchored: RulesViolation[] = []
  for (const v of violations) {
    const quoted = normalizeLine(v.text.replace(/^\+/, ''))
    const sameFile = targets.filter(t => t.file === v.file)
    const hit = sameFile.find(t => t.line === v.line) ?? sameFile.find(t => overlaps(normalizeLine(t.text), quoted))
    if (hit && !anchored.some(a => a.file === hit.file && a.line === hit.line)) anchored.push({ ...v, line: hit.line, text: hit.text, id: await violationId(hit) })
  }

  return anchored
}

/** 照らす行を書き出して担当を走らせる。 */
async function checkStaged($: EngineInterface, root: string, diff: string, targets: AddedLine[], rebuttalPath?: string): Promise<CheckResult> {
  const dir = `${await workDir($)}/run-${await $.clock.now()}`
  const diffPath = `${dir}/diff.txt`
  const rulesPath = `${dir}/rules.md`
  const targetsPath = `${dir}/targets.txt`
  await $.fs.write(diffPath, diff)
  await $.fs.write(rulesPath, (await collectRules($, root, '', [...new Set(targets.map(t => t.file))])) || '(なし)')
  await $.fs.write(targetsPath, targetsText(targets))
  void status($, 'rules-check: ステージした差分をルールと照らしている')
  try {
    const result = await runCheck($, checkRequest({ root, diffPath, rulesPath, targetsPath, ...(rebuttalPath ? { rebuttalPath } : {}) }), 'rules-check: コミットの差分をルールと照らす', COMMIT_TIMEOUT_MINUTES)

    return result.ok ? { ...result, violations: await anchorToTargets(result.violations, targets) } : result
  } catch (error) {
    return { ok: false, reason: String(error) }
  } finally {
    void status($, undefined)
    await run($, ['rm', '-rf', dir])
  }
}

/** ステージした差分で足した・変えた行のうち、空行と deep-review で照らした行を除いたもの。 */
async function stagedTargets($: EngineInterface, scope: string, diff: string): Promise<AddedLine[]> {
  const checked = new Set(((await $.state.get(CHECKED)).value ?? {})[scope] ?? [])
  const targets: AddedLine[] = []
  for (const l of addedLines(diff)) {
    if (l.text.trim() !== '' && !checked.has(await lineKey(l))) targets.push(l)
  }

  return targets
}

/**
 * rules skill のあるリポジトリの git commit で、ステージした差分をルールと照らす。違反があれば止める。
 *
 * 止めたのと同じ差分で反論を書いて打ち直したら、反論を添えてもう一度照らし、残った違反は判定待ちに貯めて通す。照らせなかったときは通し、そのことを note で返す。
 */
export async function checkCommit($: EngineInterface, command: string): Promise<CommitCheck> {
  const root = await worktreeRoot($, await effectiveCwd($, command, await $.session.cwd()))
  if (root === undefined || (await rulesSkills($, root)).length === 0) return {}
  if ((await git($, root, ['rev-parse', '-q', '--verify', 'MERGE_HEAD'])).ok) return {}
  if (commitsUnstaged(command)) return { deny: UNSTAGED_COMMIT }

  const diff = (await git($, root, ['diff', '--cached', '--no-color'])).stdout
  const scope = await scopeOf($, root)
  const targets = await stagedTargets($, scope, diff)
  if (targets.length === 0) return {}

  const diffKey = await sha256Hex(targets.map(t => `${t.file}\n${t.text}`).join('\n'))
  const rebuttalPath = await rebuttalPathOf($, scope)
  const last = ((await $.state.get(DENIED)).value ?? {})[scope]
  if (last?.diffKey === diffKey) return recheck($, root, scope, diff, targets, last.violations, rebuttalPath)

  const result = await checkStaged($, root, diff, targets)
  if (!result.ok) return { note: `ルールとの照合が失敗したので、照らさずにコミットを通した（${result.reason}）。` }
  if (result.violations.length === 0) {
    await setDenied($, scope, undefined)
    return {}
  }

  await setDenied($, scope, { diffKey, violations: result.violations })
  await $.fs.write(rebuttalPath, rebuttalTemplate(result.violations))

  return { deny: denialText(result.violations, rebuttalPath, false), detail: { violation_count: result.violations.length } }
}

/** 止めたのと同じ差分の2回目。反論が無ければ同じ違反で止め、あれば反論を添えて照らし直す。 */
async function recheck($: EngineInterface, root: string, scope: string, diff: string, targets: AddedLine[], violations: RulesViolation[], rebuttalPath: string): Promise<CommitCheck> {
  const rebuttals = parseRebuttals((await $.fs.read(rebuttalPath).catch(() => '')) || '')
  if (rebuttals.size === 0) return { deny: denialText(violations, rebuttalPath, true), detail: { violation_count: violations.length } }

  const result = await checkStaged($, root, diff, targets, rebuttalPath)
  await setDenied($, scope, undefined)
  await run($, ['rm', '-f', rebuttalPath])
  if (!result.ok) return { note: `反論を添えたルールとの照合が失敗したので、照らさずにコミットを通した（${result.reason}）。` }
  if (result.violations.length === 0) return {}

  const pending = result.violations.map(v => ({ ...v, rebuttal: rebuttals.get(v.id) ?? '' }))
  const all = (await $.state.get(PENDING)).value ?? {}
  await $.state.set(PENDING, { ...all, [scope]: [...(all[scope] ?? []).filter(p => !pending.some(n => n.id === p.id)), ...pending] })
  await recordNote($, { tool: 'Bash' }, MOD, 'pending', { pending_count: pending.length })

  return { note: `反論しても違反とされた ${pending.length} 件を判定待ちにして、コミットを通した。push・PR の作成の前に mod が人に聞く。\n${violationLines(pending)}` }
}

/** HEAD のファイルに違反の行がもう無ければ、直したものとする。 */
async function stillThere($: EngineInterface, root: string, v: RulesViolation): Promise<boolean> {
  const shown = await git($, root, ['show', `HEAD:${v.file}`])
  return shown.ok && shown.stdout.split('\n').some(l => normalizeLine(l) === normalizeLine(v.text))
}

async function isUnattended($: EngineInterface): Promise<boolean> {
  return Boolean(await $.env.get('NT_UNATTENDED')) || !(await isAttendedSession($))
}

/** 人の答えから、違反とした項目の番号（1始まり）を読む。 */
export function chosenNumbers(answer: string, labels: readonly string[], count: number): number[] {
  if (answer === ALL_VIOLATION) return Array.from({ length: count }, (_, i) => i + 1)
  if (answer === ALL_FALSE_POSITIVE) return []
  const picked = labels.flatMap((label, i) => (answer.includes(label) ? [i + 1] : []))
  if (picked.length > 0) return picked

  return [...answer.matchAll(/\d+/g)].map(m => Number(m[0])).filter(n => n >= 1 && n <= count)
}

export function verdictQuestion(items: readonly PendingViolation[]): { question: string; labels: string[]; options: string[] } {
  const labels = items.map((v, i) => `${i + 1}. ${v.file}:${v.line}`)
  const list = items.map((v, i) => `${i + 1}. ${v.file}:${v.line}\n   ルール: ${v.rule}\n   行: ${v.text.trim()}\n   反論: ${v.rebuttal || '（無し）'}`).join('\n')
  const question = `コミットのときに反論しても違反とされた ${items.length} 件がある。違反として直させる項目を選べ（選ばなかった項目は誤検知として通す）。\n${list}`

  return { question, labels, options: items.length <= 4 ? labels : [ALL_VIOLATION, ALL_FALSE_POSITIVE] }
}

/** 判定待ちを人に1回で聞く。聞けなければ undefined を返す。 */
async function askVerdicts($: EngineInterface, items: readonly PendingViolation[]): Promise<Set<string> | undefined> {
  const q = verdictQuestion(items)
  const answer = await askOwn($, q.question, { options: q.options, header: 'ルール違反', ...(items.length <= 4 ? { multiSelect: true as const } : {}) }, MOD).catch(() => undefined)
  if (answer === undefined) return undefined

  return new Set(chosenNumbers(answer, q.labels, items.length).map(n => items[n - 1]?.id ?? ''))
}

/** 判定待ちの違反に人の判定を付ける。人が見ていない・聞けないときは全部違反にする。 */
async function judge($: EngineInterface, open: PendingViolation[]): Promise<PendingViolation[]> {
  const undecided = open.filter(v => v.verdict === undefined)
  if (undecided.length === 0) return open

  const chosen = (await isUnattended($)) ? undefined : await askVerdicts($, undecided)
  const violations = chosen ?? new Set(undecided.map(v => v.id))
  const judged = open.flatMap(v => (v.verdict !== undefined || violations.has(v.id) ? [{ ...v, verdict: 'violation' as const }] : []))
  await recordNote($, { tool: 'Bash' }, MOD, chosen ? 'judged' : 'judged-unattended', { judged_violation_count: undecided.filter(v => violations.has(v.id)).length, judged_false_positive_count: undecided.filter(v => !violations.has(v.id)).length })

  return judged
}

/** gh pr create・git push の前に、判定待ちを人に聞き、違反と判定された項目が残っていれば止める。PR を作った後の修正コミットの判定待ちも push の前に聞く。 */
export async function pendingDenial($: EngineInterface, call: { stripped: string; cwd: string }): Promise<string | undefined> {
  if (!PR_CREATE.test(call.stripped) && !PUSH.test(call.stripped)) return undefined
  const root = await worktreeRoot($, await effectiveCwd($, call.stripped, call.cwd))
  if (root === undefined) return undefined
  const scope = await scopeOf($, root)
  const items = ((await $.state.get(PENDING)).value ?? {})[scope] ?? []
  if (items.length === 0) return undefined

  const open: PendingViolation[] = []
  for (const v of items) if (await stillThere($, root, v)) open.push(v)
  const judged = await judge($, open)
  await $.state.set(PENDING, { ...((await $.state.get(PENDING)).value ?? {}), [scope]: judged })
  if (judged.length === 0) return undefined

  return `🚫 コミットのときに判定待ちにした違反のうち ${judged.length} 件を、違反として直すことになった。直してコミットしてから push・PR の作成をやり直せ。\n${violationLines(judged)}`
}
