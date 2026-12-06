import { normalizeLine } from '../shell/added-lines'
import { sha256Hex } from '../shell/hash'
import type { Media } from './media'

export const CATEGORIES = ['design', 'security', 'spec', 'bug', 'maintainability', 'test', 'other'] as const
export type Category = (typeof CATEGORIES)[number]

export const CATEGORY_LABELS: Record<Category, string> = {
  design: '前提・設計',
  security: 'セキュリティ',
  spec: '仕様との食い違い',
  bug: '誤動作',
  maintainability: '後から読む人・AI が迷う原因',
  test: 'テストの不足',
  other: 'その他',
}

export const DECISIONS = ['adopt', 'ask', 'confirm', 'reject'] as const
export type Decision = (typeof DECISIONS)[number]

export const DECISION_LABELS: Record<Decision, string> = {
  adopt: '自動で採用',
  ask: 'ユーザーに聞く',
  confirm: '作者に確認',
  reject: '却下',
}

export type RawFinding = {
  file: string
  line: number
  category: Category
  trigger: string
  depends_on_intent: boolean
  description: string
  evidence: string
  /** 直さなかったら誰がどれくらい困るか。前回までの記録には無いことがある。 */
  impact: string
  /** approve を止めないと判定した指摘だけ false。前回までの記録には無いことがある。 */
  blocks_approval?: boolean
}

export type Finding = RawFinding & {
  id: string
  engines: string[]
}

export type Verdict = {
  id: string
  decision: Decision
  reason: string
  /** 検証役が指摘を前提・設計に上げるときだけ入る。下げる向きは受け取らない。 */
  category?: 'design'
  /** false のときだけ approve して聞く。無ければ approve を止める。 */
  blocks_approval?: boolean
}

export type ClassifiedFinding = Finding & {
  decision: Decision
  reason: string
  media?: Media[]
  /** 前提・設計の指摘が出た回の、前提が決まってから見る細部の指摘。 */
  deferred?: true
}

export type PreviousStatus = {
  id: string
  fixed: boolean
  /** 作者の反論に筋が通っていたので取り下げた。 */
  withdrawn: boolean
  note: string
}

export type ReviewerOutput = {
  findings: RawFinding[]
  previous_status: PreviousStatus[]
}

/** PR が急ぎかと、そう決めた根拠。 */
export type Urgency = {
  urgent: boolean
  reason: string
}

export type VerifierOutput = {
  verdicts: Verdict[]
  new_findings: RawFinding[]
  urgency?: Urgency
}

/** 文字列の中から JSON の値を探し、最も長く読めたものを返す。 */
export function parseJsonLoose(text: string): unknown {
  const trimmed = text.trim()
  const candidates: string[] = []
  for (const m of trimmed.matchAll(/```(?:json)?\s*([\s\S]*?)```/gi)) candidates.push((m[1] ?? '').trim())
  candidates.push(...balancedBlocks(trimmed, '{', '}'))
  candidates.push(trimmed)
  candidates.sort((a, b) => b.length - a.length)
  for (const c of candidates) {
    try {
      return JSON.parse(c)
    } catch {
      continue
    }
  }

  return undefined
}

function balancedBlocks(text: string, open: string, close: string): string[] {
  const blocks: string[] = []
  let start = text.indexOf(open)
  while (start !== -1) {
    const end = findClose(text, start, open, close)
    if (end === -1) break
    blocks.push(text.slice(start, end + 1))
    start = text.indexOf(open, end + 1)
  }

  return blocks
}

function findClose(text: string, start: number, open: string, close: string): number {
  let depth = 0
  let inString = false
  let escaped = false
  for (let i = start; i < text.length; i++) {
    const ch = text[i]
    if (escaped) {
      escaped = false
      continue
    }

    if (inString) {
      if (ch === '\\') escaped = true
      else if (ch === '"') inString = false
      continue
    }

    if (ch === '"') inString = true
    else if (ch === open) depth++
    else if (ch === close && --depth === 0) return i
  }

  return -1
}

export function asRecord(value: unknown): Record<string, unknown> | undefined {
  return typeof value === 'object' && value !== null && !Array.isArray(value) ? (value as Record<string, unknown>) : undefined
}

function toCategory(value: unknown): Category {
  return (CATEGORIES as readonly unknown[]).includes(value) ? (value as Category) : 'other'
}

/** 1件分の値を指摘の形に揃える。file・description・impact が無いものは捨てる（困る人を書けない指摘は出さない）。 */
export function normalizeFinding(value: unknown): RawFinding | undefined {
  const r = asRecord(value)
  if (!r || typeof r.file !== 'string' || typeof r.description !== 'string' || typeof r.impact !== 'string' || r.impact.trim() === '') return undefined

  return {
    file: r.file.replace(/^\.\//, ''),
    line: Number.isInteger(r.line) ? (r.line as number) : 0,
    category: toCategory(r.category),
    trigger: typeof r.trigger === 'string' ? r.trigger : '',
    depends_on_intent: r.depends_on_intent === true,
    description: r.description,
    evidence: typeof r.evidence === 'string' ? r.evidence : '',
    impact: r.impact,
  }
}

/** レビュアーの答えを読む。形が違えば undefined を返す。 */
export function parseReviewerOutput(text: string): ReviewerOutput | undefined {
  const r = asRecord(parseJsonLoose(text))
  if (!r || !Array.isArray(r.findings)) return undefined
  const previous = Array.isArray(r.previous_status) ? r.previous_status : []

  return {
    findings: r.findings.map(normalizeFinding).filter((f): f is RawFinding => f !== undefined),
    previous_status: previous
      .map(asRecord)
      .filter((p): p is Record<string, unknown> => p !== undefined && typeof p.id === 'string')
      .map(p => ({ id: p.id as string, fixed: p.fixed === true, withdrawn: p.fixed !== true && p.withdrawn === true, note: typeof p.note === 'string' ? p.note : '' })),
  }
}

/** approve を止めない判定は false のときだけ受け取る。 */
export function notBlocking(value: { blocks_approval?: unknown }): { blocks_approval?: false } {
  return value.blocks_approval === false ? { blocks_approval: false } : {}
}

/** 検証役の答えを読む。形が違えば undefined を返す。 */
export function parseVerifierOutput(text: string): VerifierOutput | undefined {
  const r = asRecord(parseJsonLoose(text))
  if (!r || !Array.isArray(r.verdicts)) return undefined
  const verdicts = r.verdicts
    .map(asRecord)
    .filter((v): v is Record<string, unknown> => v !== undefined && typeof v.id === 'string')
    .map(v => ({
      id: v.id as string,
      decision: (DECISIONS as readonly unknown[]).includes(v.decision) ? (v.decision as Decision) : 'ask',
      reason: typeof v.reason === 'string' ? v.reason : '',
      ...(v.category === 'design' ? { category: 'design' as const } : {}),
      ...notBlocking(v),
    }))
  const added = Array.isArray(r.new_findings) ? r.new_findings : []
  const newFindings = added.flatMap(value => {
    const f = normalizeFinding(value)
    return f ? [{ ...f, ...notBlocking(asRecord(value) ?? {}) }] : []
  })
  const u = asRecord(r.urgency)
  const urgency = u && typeof u.urgent === 'boolean' ? { urgency: { urgent: u.urgent, reason: typeof u.reason === 'string' ? u.reason : '' } } : {}

  return { verdicts, new_findings: newFindings, ...urgency }
}

/** ルールとの照合の担当の指摘。 */
export const RULES_ENGINE = 'rules'

export const OUT_OF_SCOPE_NOTE = 'この PR では直さなくてよい。チケットにするかを決める'

/** ルールとの照合の担当が答えた、違反した行1つ。 */
export type RuleHit = { file: string; line: number; rule: string; text: string }

/** ルールとの照合の答えを指摘にする。範囲の中の違反は1件ずつ、範囲の外の違反はチケット候補1件にまとめる。impact にはルールの原文を入れる。 */
export function rulesFindings(violations: readonly (RuleHit & { fix: string })[], outOfScope: readonly RuleHit[]): RawFinding[] {
  const findings: RawFinding[] = violations.map(v => ({
    file: v.file,
    line: v.line,
    category: 'maintainability',
    trigger: `${v.file}:${v.line}`,
    depends_on_intent: false,
    description: `ルールに反している: ${v.text.trim()}／直し方: ${v.fix}`,
    evidence: v.text.trim(),
    impact: v.rule,
  }))
  if (outOfScope.length === 0) return findings

  const sorted = [...outOfScope].sort((a, b) => a.file.localeCompare(b.file) || a.line - b.line)
  const first = sorted[0] as RuleHit
  findings.push({
    file: first.file,
    line: first.line,
    category: 'maintainability',
    trigger: `${first.file}:${first.line}`,
    depends_on_intent: false,
    description: `${OUT_OF_SCOPE_NOTE}。範囲の外のルール違反:\n${sorted.map(v => `- ${v.file}:${v.line} ${v.text.trim()}`).join('\n')}`,
    evidence: sorted.map(v => `${v.file}:${v.line}`).join(', '),
    impact: [...new Set(sorted.map(v => v.rule))].join('\n'),
  })

  return findings
}

/**
 * 行番号ではなく起点行の文字列から指摘の指紋を作る。
 * @param anchorText 起点行の文字列。読めなかったときは説明文の先頭を使う
 */
export async function fingerprint(f: RawFinding, anchorText: string | undefined): Promise<string> {
  const anchor = anchorText !== undefined ? normalizeLine(anchorText) : normalizeLine(f.description).slice(0, 80)
  return sha256Hex(`${f.file}|${f.category}|${anchor}`)
}

/** 指紋が同じ指摘を1件にまとめ、見つけたエンジンを集める。先に並んだものを代表にする。 */
export function mergeByFingerprint(items: { finding: RawFinding; engine: string; fingerprint: string }[]): Finding[] {
  const byId = new Map<string, Finding>()
  for (const { finding, engine, fingerprint: fp } of items) {
    const id = fp.slice(0, 12)
    const existing = byId.get(id)
    if (existing) {
      if (!existing.engines.includes(engine)) existing.engines.push(engine)
      continue
    }

    byId.set(id, { ...finding, id, engines: [engine] })
  }

  return [...byId.values()]
}

/**
 * 検証役の判定を当てる。判定が無い指摘・前提・設計の指摘・却下された security の指摘は「ユーザーに聞く」に回す。
 * @param isLight 軽いレビューでは検証をしないので全件を「ユーザーに聞く」にする
 */
export function classify(findings: Finding[], verdicts: Verdict[], isLight: boolean): ClassifiedFinding[] {
  const byId = new Map(verdicts.map(v => [v.id, v]))
  return findings.map(original => {
    if (isLight) return { ...original, decision: 'ask', reason: '軽いレビューのため検証していない' }
    const v = byId.get(original.id)
    if (!v) return { ...original, decision: 'ask', reason: '検証役が判定を返さなかった' }
    const f = v.category ? { ...original, category: v.category } : original
    if (f.category === 'design' && v.decision !== 'ask') {
      return { ...f, decision: 'ask', reason: `前提・設計の指摘は方式を変えるかを人が決める（検証役の判断: ${v.reason}）`, ...notBlocking(v) }
    }

    if (f.category === 'security' && v.decision === 'reject') {
      return { ...f, decision: 'ask', reason: `security の指摘は自動で却下しない（検証役の判断: ${v.reason}）`, ...notBlocking(v) }
    }

    return { ...f, decision: v.decision, reason: v.reason, ...notBlocking(v) }
  })
}

/** approve を止める指摘か。却下と、検証役が止めないと判定したものだけ止めない。 */
export function blocksApproval(f: ClassifiedFinding): boolean {
  if (f.decision === 'reject') return false

  return f.blocks_approval !== false
}

export const DEFERRED_REASON = '前提・設計の指摘が出たため、前提が決まってから見る'

/** 前提・設計を見る担当の指摘。 */
export const MACRO_ENGINE = 'macro'

function isBlockingMacroDesign(f: ClassifiedFinding): boolean {
  return f.engines.includes(MACRO_ENGINE) && f.category === 'design' && blocksApproval(f)
}

/** 前提・設計を見る担当が approve を止める前提・設計の指摘を出した回は、その担当以外の細部の指摘（前提・設計と security を除く）を「前提が決まってから見る」に回す。 */
export function deferDetails<T extends ClassifiedFinding>(findings: T[]): T[] {
  if (!findings.some(isBlockingMacroDesign)) return findings
  return findings.map(f =>
    f.engines.includes(MACRO_ENGINE) || f.category === 'design' || f.category === 'security' ? f : { ...f, deferred: true, reason: f.reason ? `${f.reason}／${DEFERRED_REASON}` : DEFERRED_REASON },
  )
}

export const CARRIED_OVER_REASON = '前回レビューしたコミットの時点からあった行への指摘。この PR で直すか別課題にするかを作者が決める'

/** 前回レビューしたコミットの時点からあった行への指摘を、却下を除いて「ユーザーに聞く」に回す。 */
export function askAboutCarriedOver<T extends ClassifiedFinding>(findings: T[], carriedOver: ReadonlySet<string>): T[] {
  return findings.map(f => (carriedOver.has(f.id) && f.decision !== 'reject' ? { ...f, decision: 'ask', reason: f.reason ? `${f.reason}／${CARRIED_OVER_REASON}` : CARRIED_OVER_REASON } : f))
}

export function sortFindings<T extends RawFinding>(findings: T[]): T[] {
  return [...findings].sort((a, b) => CATEGORIES.indexOf(a.category) - CATEGORIES.indexOf(b.category))
}

const DOC_PATH = /^(docs\/|(.*\/)?(README|CHANGELOG|LICENSE)(\.[A-Za-z0-9]+)?$)/i
const LOCK_FILE = /(^|\/)(composer\.lock|package-lock\.json|yarn\.lock|pnpm-lock\.yaml)$/

/** 変更がドキュメントとロックファイルだけなら true。 */
export function isDocsOrLockOnly(changedFiles: string[]): boolean {
  return changedFiles.length > 0 && changedFiles.every(f => DOC_PATH.test(f) || LOCK_FILE.test(f))
}

/** gh pr view は GitHub App の作者を `app/<名前>` で返す。 */
export function isBotLogin(login: string | undefined): boolean {
  return login !== undefined && /\[bot\]$|^app\/|^dependabot|^renovate/i.test(login)
}

/** 別のモデルのレビューが利用上限で止まったときの警告の書き出し。 */
export const SECOND_LIMIT_WARNING = '別のモデルの利用制限に当たったため Claude 側だけで見た'
