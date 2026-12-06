import { update } from 'claude-code'
import type { EngineInterface, Register, ToolCallResult } from 'claude-code'
import { fileEditDenial, type FileEdit } from '../plan-gate/write'
import { type Fix, reportFixes } from '../shell/fixes'
import { failedGuard } from '../shell/guard'
import { hasRedactedMark } from '../shell/secrets'
import { numberRefDenial, rewriteNumberRefs } from './number-ref'
import { addPeriods } from '../shell/period'
import { isScratchPath } from '../shell/state-change'
import { backupFileDenial, isHarnessMarkdown, projectsWriteDenial, tempFileDenial } from './rules'
import { isSpacingTarget, spacingNotice } from './spacing'
import { hexNotice, workflowDenial } from './style'
import { denied } from '../otel/denials'

const REDACTED_WRITES = { plugin: 'nt-developer', key: 'redactedWrites' } as const

type Pair = { old_string: string; new_string: string; replace_all?: boolean }
type MarkdownEdit = FileEdit & { replace_all?: boolean; edits?: readonly Pair[] }

/** 書き込みの入力の中の、書き込む本文の組（Write は content を new_string とみなす）。 */
function pairsOf(edit: MarkdownEdit): Pair[] {
  if (edit.tool === 'Write') return [{ old_string: '', new_string: edit.content ?? '' }]
  if (edit.tool === 'Edit') return [{ old_string: edit.old_string ?? '', new_string: edit.new_string ?? '', ...(edit.replace_all ? { replace_all: true } : {}) }]
  return [...(edit.edits ?? [])]
}

/** 書き込む本文を pairs に差し替えた入力。 */
function withPairs(edit: MarkdownEdit, pairs: readonly Pair[]): MarkdownEdit {
  if (edit.tool === 'Write') return { ...edit, content: pairs[0]?.new_string ?? '' }
  if (edit.tool === 'Edit') return { ...edit, new_string: pairs[0]?.new_string ?? '' }
  return { ...edit, edits: pairs }
}

/** doc に1組の置き換えを当てた本文。 */
function applyPair(doc: string, pair: Pair): string {
  return pair.replace_all ? doc.replaceAll(pair.old_string, pair.new_string) : doc.replace(pair.old_string, pair.new_string)
}

/** .md への書き込みの番号参照を名前に置き換えた入力を返す。置き換えられない参照があれば拒否文を返す。 */
async function markdownRefs($: EngineInterface, edit: MarkdownEdit): Promise<{ input: MarkdownEdit; fixes: Fix[] } | { deny: string }> {
  const pairs = pairsOf(edit)
  let doc = edit.tool === 'Write' ? '' : String(await $.fs.read(edit.file_path).catch(() => ''))
  for (const p of pairs) doc = edit.tool === 'Write' ? p.new_string : applyPair(doc, p)
  const results = pairs.map(p => rewriteNumberRefs(p.new_string, doc))
  const unresolved = results.flatMap(r => r.unresolved)
  if (unresolved.length > 0) return { deny: numberRefDenial(unresolved) }
  const fixed = pairs.map((p, i) => ({ ...p, new_string: results[i]?.text ?? p.new_string }))

  return { input: withPairs(edit, fixed), fixes: results.flatMap(r => r.fixes) }
}

/** doc の at から oldLength 文字を text に置き換えたファイル全体で句点を足す行を決め、text の中に入る句点だけを足した text を返す。 */
function periodsInPlace(doc: string, at: number, oldLength: number, text: string): string {
  const replaced = doc.slice(0, at) + text + doc.slice(at + oldLength)
  const lines = replaced.split('\n')
  const fixedLines = addPeriods('content', replaced).text.split('\n')
  const first = doc.slice(0, at).split('\n').length - 1
  const startColumn = at - (doc.lastIndexOf('\n', at - 1) + 1)
  return text
    .split('\n')
    .map((part, k) => {
      const line = lines[first + k] ?? ''
      if (fixedLines[first + k] === line) return part
      const from = k === 0 ? startColumn : 0
      const insertAt = line.trimEnd().length - from
      if (insertAt < 0 || insertAt > part.length) return part
      return `${part.slice(0, insertAt)}。${part.slice(insertAt)}`
    })
    .join('\n')
}

/** old_string を new_string に置き換えたファイルで判定し、new_string に句点を足す。replace_all で置き換える箇所ごとに結果が違えば足さない。 */
function pairPeriods(doc: string, pair: Pair, isWrite: boolean): string {
  if (isWrite) return periodsInPlace('', 0, 0, pair.new_string)
  const positions: number[] = []
  for (let at = doc.indexOf(pair.old_string); at !== -1 && pair.old_string !== ''; at = doc.indexOf(pair.old_string, at + pair.old_string.length)) {
    positions.push(at)
    if (!pair.replace_all) break
  }
  const results = new Set(positions.map(at => periodsInPlace(doc, at, pair.old_string.length, pair.new_string)))
  return results.size === 1 ? [...results][0] ?? pair.new_string : pair.new_string
}

/** 書き込む本文の箇条書きに句点を足した入力を返す。句点を足すかは書き込んだ後のファイル全体で判定し、本文の外の行は触らない。 */
async function markdownPeriods($: EngineInterface, edit: MarkdownEdit): Promise<{ input: MarkdownEdit; fixes: Fix[] }> {
  let doc = edit.tool === 'Write' ? '' : String(await $.fs.read(edit.file_path).catch(() => ''))
  const fixes: Fix[] = []
  const fixed = pairsOf(edit).map(p => {
    const text = pairPeriods(doc, p, edit.tool === 'Write')
    doc = applyPair(doc, p)
    const afterLines = text.split('\n')
    p.new_string.split('\n').forEach((line, i) => {
      const after = afterLines[i] ?? line
      if (after !== line) fixes.push({ path: 'content', what: '箇条書きの末尾に句点を足した', before: line.trim(), after: after.trim() })
    })

    return { ...p, new_string: text }
  })

  return { input: withPairs(edit, fixed), fixes }
}

/** 伏せた印を含む書き込みの1回目に拒否文を返す。同じファイル・同じ本文の2回目は通す。 */
async function redactedWriteDenial($: EngineInterface, edit: MarkdownEdit): Promise<string | undefined> {
  const texts = pairsOf(edit).map(p => p.new_string)
  if (!texts.some(hasRedactedMark)) return undefined

  const key = `${edit.file_path}\n${texts.join('\n')}`
  const { value: approvals = [] } = await $.state.get(REDACTED_WRITES)
  if (approvals.includes(key)) return undefined

  await update($, REDACTED_WRITES, (list = []) => [...list, key])
  return `🚫 ${edit.file_path} に書く本文に、シークレットを伏せた印（[REDACTED] 等）がある。伏せた値を書き戻すとファイルの本物の値が消える。本物の値が要るなら印を書かずにユーザーに値の扱いを確かめろ。印そのものを書くのが目的なら、同じ書き込みをもう一度実行しろ。`
}

/** 書き込みを通し、今回書いた行に空行が無い境目・直書きした hex の色があれば結果に知らせを足す。 */
async function writeWithNotices($: EngineInterface, edit: MarkdownEdit, run: () => Promise<ToolCallResult>): Promise<ToolCallResult> {
  if (await isScratchPath($, edit.file_path)) return run()

  const before = String(await $.fs.read(edit.file_path).catch(() => ''))
  const result = await run()
  if (result.deny !== undefined || result.isError === true) return result

  const edits = edit.tool === 'Write' ? [{ old_string: before, new_string: edit.content ?? '' }] : pairsOf(edit)
  const notices = [isSpacingTarget(edit.file_path) ? spacingNotice(edit.file_path, before, edits) : undefined, hexNotice(edit.file_path, edits)].filter(
    (n): n is string => n !== undefined,
  )

  return notices.length === 0 ? result : { ...result, context: [...(result.context ?? []), ...notices] }
}

/** 書き込んだ後の本文。 */
function afterWrite(edit: MarkdownEdit, before: string): string {
  if (edit.tool === 'Write') return edit.content ?? ''

  return pairsOf(edit).reduce(applyPair, before)
}

async function styleDenial($: EngineInterface, edit: MarkdownEdit): Promise<string | undefined> {
  if (!/\.ya?ml$/.test(edit.file_path)) return undefined
  const before = String(await $.fs.read(edit.file_path).catch(() => ''))

  return workflowDenial(edit.file_path, before, afterWrite(edit, before))
}

export const register: Register = on => {
  on('tool.call', { tool: /^(Write|Edit|MultiEdit)$/ }, async ($, e, next) => {
    const edit = e as unknown as MarkdownEdit
    const reason =
      projectsWriteDenial(edit.file_path, (await $.env.get('HOME')) ?? '') ??
      (edit.tool === 'Write' ? (tempFileDenial(edit.file_path) ?? backupFileDenial(edit.file_path)) : undefined) ??
      (await fileEditDenial($, edit)) ??
      (await redactedWriteDenial($, edit)) ??
      (await styleDenial($, edit))
    if (reason !== undefined) return denied($, e, 'guard-write', reason)
    if (!edit.file_path.endsWith('.md')) return writeWithNotices($, edit, () => next(e))
    const refs = await markdownRefs($, edit)
    if ('deny' in refs) return denied($, e, 'guard-write', refs.deny)
    const periods = isHarnessMarkdown(edit.file_path) ? { input: refs.input, fixes: [] } : await markdownPeriods($, refs.input)
    const fixes = [...refs.fixes, ...periods.fixes]
    if (fixes.length === 0) return next(e)
    return reportFixes($, edit.file_path.split('/').pop() ?? 'Markdown', fixes, await next(periods.input as unknown as typeof e))
  }).catch(($, e, next) => (next.called ? next(e) : { deny: failedGuard(e.tool, next.error) }))
}
