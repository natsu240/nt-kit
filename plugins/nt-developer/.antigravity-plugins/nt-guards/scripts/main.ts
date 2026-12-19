import type { EngineInterface } from 'claude-code'
import { awsProfileDenial } from '../../../hooks/guard-bash/aws'
import { branchCreateInMainDenial, branchOpDenial, gitWorktreeAddDenial, mergeAuthorDenial, secretStagingDenial, type BashCall } from '../../../hooks/guard-bash/git-rules'
import { crossRepoMentionDenial, privateLinkDenial } from '../../../hooks/guard-bash/pr-rules'
import { hardDenial } from '../../../hooks/guard-bash/risky'
import { ruleOnlyApproval } from '../../../hooks/pr-tools/ci'
import { effectiveCwd } from '../../../hooks/shell/effective-cwd'
import { fetchReviewView } from '../../../hooks/shell/pr-author'
import { localConfig } from '../../../hooks/shell/repo'
import { stripQuoted } from '../../../hooks/shell/strip'
import { withRepoParent } from '../../../hooks/shell/worktree-args'
import { nodeEngine } from './engine.ts'
import { redact } from './redact.ts'

export type HookInput = {
  hookEventName?: string
  cwd?: string
  lastUserInput?: string
  toolCall?: { name?: string; args?: Record<string, unknown> }
  result?: string
}

export type HookOutput = {
  decision?: 'allow' | 'deny'
  reason?: string
  overwrite?: Record<string, unknown>
  overwriteResult?: string
}

/** シェルのコマンドを止める理由。 */
export async function commandDenial($: EngineInterface, command: string, cwd: string): Promise<string | undefined> {
  const stripped = stripQuoted(command)
  const sync = hardDenial(stripped) ?? awsProfileDenial(command) ?? gitWorktreeAddDenial(stripped)
  if (sync !== undefined) return sync
  const call: BashCall = { command, stripped, cwd: await effectiveCwd($, command, cwd) }

  return (
    (await secretStagingDenial($, call)) ??
    (await branchCreateInMainDenial($, call)) ??
    (await branchOpDenial($, call)) ??
    (await mergeAuthorDenial($, call)) ??
    (await crossRepoMentionDenial($, call)) ??
    (await privateLinkDenial($, call))
  )
}

const MAIL_REASON = 'メールは送るな。下書き（draft_gmail_message）を作れ。送信はユーザーがする'
const CHAT_REASON = 'Google Chat には送るな。送る文面を会話に出し、送信はユーザーに任せろ'
const GOOGLE_SERVER = /google|workspace/i

/** google-workspace の MCP の、人へ送るツールを止める理由。`call_mcp_tool` 経由と `mcp_<サーバー>_<ツール>` の直の名前の両方を見る。 */
export function googleSendDenial(tool: string, args: Record<string, unknown>): string | undefined {
  const [server, name] = tool === 'call_mcp_tool' ? [String(args.ServerName ?? ''), String(args.ToolName ?? '')] : [tool, tool]
  if (/(^|_)send_gmail_message$/.test(name)) return `🚫 ${MAIL_REASON}`
  if (/(^|_)send_message$/.test(name) && GOOGLE_SERVER.test(server) && (tool === 'call_mcp_tool' || tool.startsWith('mcp_'))) return `🚫 ${CHAT_REASON}`

  return undefined
}

type ShellToken = { text: string; start: number; end: number; quoted: boolean }

const HEREDOC_WORD = /[A-Za-z0-9_.-]/
const SHELL_PREFIX = new Set(['if', 'then', 'else', 'elif', 'while', 'until', 'do', 'time', '!', '{', 'command'])
const PR_CREATE_VALUE_FLAGS = new Set([
  '-a',
  '--assignee',
  '--attach',
  '-B',
  '--base',
  '-b',
  '--body',
  '-F',
  '--body-file',
  '-H',
  '--head',
  '-l',
  '--label',
  '-m',
  '--milestone',
  '-p',
  '--project',
  '--recover',
  '-r',
  '--reviewer',
  '-T',
  '--template',
  '-t',
  '--title',
  '-R',
  '--repo',
])

/** クォート・ヒアドキュメント・コマンド置換を辿り、実行される各単純コマンドのトークン列と位置を返す。 */
function scanRange(src: string, from: number, stopChar?: ')' | '`'): { commands: ShellToken[][]; next: number } {
  const commands: ShellToken[][] = []
  let current: ShellToken[] = []
  const pending: { word: string; dash: boolean }[] = []
  let i = from
  const n = src.length

  const flushCmd = () => {
    if (current.length > 0) {
      commands.push(current)
      current = []
    }
  }

  const readHeredocMarker = (start: number): number => {
    let j = start
    let dash = false
    if (src[j] === '-') {
      dash = true
      j++
    }
    while (j < n && (src[j] === ' ' || src[j] === '\t')) j++
    const q = src[j]
    let word = ''
    if (q === "'" || q === '"') {
      j++
      while (j < n && src[j] !== q) word += src[j++]
      if (j < n) j++
    } else {
      if (q === '\\') j++
      while (j < n && HEREDOC_WORD.test(src[j] ?? '')) word += src[j++]
    }
    if (word !== '') pending.push({ word, dash })
    return j
  }

  const skipHeredocBodies = (start: number): number => {
    let j = start
    for (const { word, dash } of pending) {
      while (j < n) {
        const e = src.indexOf('\n', j)
        let line = e === -1 ? src.slice(j) : src.slice(j, e)
        j = e === -1 ? n : e + 1
        if (dash) line = line.replace(/^\t+/, '')
        if (line === word) break
      }
    }
    pending.length = 0
    return j
  }

  while (i < n) {
    const c = src[i] ?? ''
    const nx = src[i + 1] ?? ''

    if (stopChar !== undefined && c === stopChar) {
      flushCmd()
      return { commands, next: i + 1 }
    }
    if (c === ' ' || c === '\t') {
      i++
      continue
    }
    if (c === '\\' && nx === '\n') {
      i += 2
      continue
    }
    if (c === '#') {
      while (i < n && src[i] !== '\n') i++
      continue
    }
    if (c === '\n') {
      flushCmd()
      i++
      if (pending.length > 0) i = skipHeredocBodies(i)
      continue
    }
    if (c === ';') {
      flushCmd()
      i++
      continue
    }
    if (c === '|') {
      flushCmd()
      i += nx === '|' || nx === '&' ? 2 : 1
      continue
    }
    if (c === '&') {
      if (nx === '>') {
        i += src[i + 2] === '>' ? 3 : 2
        continue
      }
      flushCmd()
      i += nx === '&' ? 2 : 1
      continue
    }
    if (c === '(') {
      flushCmd()
      const nested = scanRange(src, i + 1, ')')
      commands.push(...nested.commands)
      i = nested.next
      continue
    }
    if (c === '<' && nx === '<' && src[i + 2] === '<') {
      i += 3
      continue
    }
    if (c === '<' && nx === '<') {
      i = readHeredocMarker(i + 2)
      continue
    }
    if ((c === '<' || c === '>') && nx === '(') {
      const nested = scanRange(src, i + 2, ')')
      commands.push(...nested.commands)
      i = nested.next
      continue
    }
    if (c === '>' || c === '<') {
      i += nx === '&' || nx === '>' || nx === '<' || nx === '|' ? 2 : 1
      continue
    }

    const start = i
    let text = ''
    let quoted = false
    while (i < n) {
      const ch = src[i] ?? ''
      const ch2 = src[i + 1] ?? ''
      if (stopChar !== undefined && ch === stopChar) break
      if (ch === ' ' || ch === '\t' || ch === '\n' || ch === ';' || ch === '|' || ch === '&' || ch === '<' || ch === '>') break
      if (ch === '\\') {
        if (ch2 === '\n') {
          i += 2
          continue
        }
        text += ch2
        i += 2
        continue
      }
      if (ch === "'") {
        quoted = true
        i++
        while (i < n && src[i] !== "'") text += src[i++]
        if (i < n) i++
        continue
      }
      if (ch === '"') {
        quoted = true
        i++
        while (i < n && src[i] !== '"') {
          const dc = src[i] ?? ''
          const dc2 = src[i + 1] ?? ''
          if (dc === '\\' && i + 1 < n) {
            text += dc2
            i += 2
            continue
          }
          if (dc === '$' && dc2 === '(') {
            const nested = scanRange(src, i + 2, ')')
            commands.push(...nested.commands)
            text += src.slice(i, nested.next)
            i = nested.next
            continue
          }
          if (dc === '`') {
            const nested = scanRange(src, i + 1, '`')
            commands.push(...nested.commands)
            text += src.slice(i, nested.next)
            i = nested.next
            continue
          }
          text += dc
          i++
        }
        if (i < n) i++
        continue
      }
      if (ch === '$' && ch2 === '(') {
        const nested = scanRange(src, i + 2, ')')
        commands.push(...nested.commands)
        text += src.slice(i, nested.next)
        i = nested.next
        continue
      }
      if (ch === '`') {
        const nested = scanRange(src, i + 1, '`')
        commands.push(...nested.commands)
        text += src.slice(i, nested.next)
        i = nested.next
        continue
      }
      text += ch
      i++
    }
    current.push({ text, start, end: i, quoted })
  }
  flushCmd()
  return { commands, next: i }
}

/** `gh pr create` に `--assignee` / `-a` が無ければ、`--assignee @me` を差し込む位置（`create` の直後）を返す。 */
function ghPrCreateInsertAt(tokens: readonly ShellToken[]): number | undefined {
  let i = 0
  while (i < tokens.length) {
    const tok = tokens[i]!
    if (!tok.quoted && (/^[A-Za-z_][A-Za-z0-9_]*=/.test(tok.text) || SHELL_PREFIX.has(tok.text))) {
      i++
      continue
    }
    break
  }
  const cmd = tokens[i]
  if (cmd === undefined || cmd.text.replace(/^.*\//, '') !== 'gh') return undefined
  i++
  while (i < tokens.length) {
    const w = tokens[i]!.text
    if (w === '-R' || w === '--repo') {
      i += 2
      continue
    }
    if (w.startsWith('--repo=') || (w.startsWith('-R') && w.length > 2)) {
      i++
      continue
    }
    break
  }
  if (tokens[i]?.text !== 'pr' || tokens[i + 1]?.text !== 'create') return undefined
  const createToken = tokens[i + 1]!
  const args = tokens.slice(i + 2)
  for (let j = 0; j < args.length; j++) {
    const w = args[j]!.text
    if (w === '--') break
    if (w === '--help' || w === '-h') return undefined
    if (w === '--assignee' || w.startsWith('--assignee=') || /^-[defw]*a/.test(w)) return undefined
    if (PR_CREATE_VALUE_FLAGS.has(w)) j++
  }

  return createToken.end
}

/** `gh pr create` に `--assignee` / `-a` が無ければ `--assignee @me` を補ったコマンドを返す。書き換え不要なら undefined。 */
export function withSelfAssignee(command: string): string | undefined {
  const insertions: number[] = []
  for (const tokens of scanRange(command, 0).commands) {
    const at = ghPrCreateInsertAt(tokens)
    if (at !== undefined) insertions.push(at)
  }
  if (insertions.length === 0) return undefined
  let out = command
  for (const at of [...new Set(insertions)].sort((a, b) => b - a)) {
    out = `${out.slice(0, at)} --assignee @me${out.slice(at)}`
  }

  return out
}

const PR_MERGE_VALUE_FLAGS = new Set(['-b', '--body', '-F', '--body-file', '--match-head-commit', '-t', '--subject', '-R', '--repo'])

/** `gh pr merge <pr>`（別リポジトリ指定・`--admin`・`--help` を除く）の PR 番号と `--admin` を差し込む位置を返す。 */
function ghPrMergeTarget(tokens: readonly ShellToken[]): { pr: number; insertAt: number } | undefined {
  let i = 0
  while (i < tokens.length) {
    const tok = tokens[i]!
    if (!tok.quoted && (/^[A-Za-z_][A-Za-z0-9_]*=/.test(tok.text) || SHELL_PREFIX.has(tok.text))) {
      i++
      continue
    }
    break
  }
  const cmd = tokens[i]
  if (cmd === undefined || cmd.text.replace(/^.*\//, '') !== 'gh') return undefined
  i++
  while (i < tokens.length) {
    const w = tokens[i]!.text
    if (w === '-R' || w === '--repo' || w.startsWith('--repo=') || (w.startsWith('-R') && w.length > 2)) return undefined
    break
  }
  if (tokens[i]?.text !== 'pr' || tokens[i + 1]?.text !== 'merge') return undefined
  const args = tokens.slice(i + 2)
  let prToken: ShellToken | undefined
  for (let j = 0; j < args.length; j++) {
    const tok = args[j]!
    const w = tok.text
    if (w === '--') break
    if (w === '--help' || w === '-h' || w === '--admin') return undefined
    if (w === '-R' || w === '--repo' || w.startsWith('--repo=') || (w.startsWith('-R') && w.length > 2)) return undefined
    if (PR_MERGE_VALUE_FLAGS.has(w)) {
      j++
      continue
    }
    if (w.startsWith('-')) continue
    if (/^[0-9]+$/.test(w) && prToken === undefined) prToken = tok
  }
  if (prToken === undefined) return undefined

  return { pr: Number(prToken.text), insertAt: prToken.end }
}

/**
 * 本体の `claude.local.json` の `merge.admin` が true で、Approve 必須のルールだけが残る PR（reviewer 未指定かつ他人のレビュー無し）への `gh pr merge <番号>` に `--admin` を補ったコマンドを返す。
 * 書き換え不要なら undefined。
 */
export async function withAdminMerge($: EngineInterface, command: string, cwd: string): Promise<string | undefined> {
  const candidates = scanRange(command, 0)
    .commands.map(ghPrMergeTarget)
    .filter((t): t is { pr: number; insertAt: number } => t !== undefined)
  if (candidates.length === 0) return undefined
  if ((await localConfig($, cwd)).merge?.admin !== true) return undefined

  const cache = new Map<number, boolean>()
  const insertions: number[] = []
  for (const c of candidates) {
    let ok = cache.get(c.pr)
    if (ok === undefined) {
      const view = await fetchReviewView($, cwd, { pr: c.pr })
      ok = view !== undefined && ruleOnlyApproval(view)
      cache.set(c.pr, ok)
    }
    if (ok) insertions.push(c.insertAt)
  }
  if (insertions.length === 0) return undefined

  let out = command
  for (const at of [...new Set(insertions)].sort((a, b) => b - a)) {
    out = `${out.slice(0, at)} --admin${out.slice(at)}`
  }

  return out
}

async function preToolUse($: EngineInterface, input: HookInput): Promise<HookOutput> {
  const tool = input.toolCall?.name ?? ''
  const args = input.toolCall?.args ?? {}
  if (tool === 'run_command') {
    const original = String(args.CommandLine ?? '')
    const baseCwd = String(args.Cwd ?? input.cwd ?? process.cwd())
    // 検査は書き換えた後のコマンドに掛ける。
    const parented = await withRepoParent($, original, await effectiveCwd($, original, baseCwd))
    const command = parented ?? original
    const denial = await commandDenial($, command, baseCwd)
    if (denial !== undefined) return { decision: 'deny', reason: denial }
    const cwd = await effectiveCwd($, command, baseCwd)
    let rewritten = withSelfAssignee(command) ?? parented
    rewritten = (await withAdminMerge($, rewritten ?? command, cwd)) ?? rewritten

    return rewritten === undefined ? {} : { decision: 'allow', overwrite: { CommandLine: rewritten } }
  }
  const denial = googleSendDenial(tool, args)

  return denial === undefined ? {} : { decision: 'deny', reason: denial }
}

function postToolUse(input: HookInput): HookOutput {
  if (typeof input.result !== 'string') return {}
  const masked = redact(input.result)

  return masked === input.result ? {} : { overwriteResult: masked }
}

/** 1回の hook の入力に答える。判定が落ちたら、止めるはずの操作を通さないよう PreToolUse は止める側に倒す。 */
export async function answer(input: HookInput, $: EngineInterface = nodeEngine()): Promise<HookOutput> {
  if (input.hookEventName === 'PostToolUse') return postToolUse(input)
  if (input.hookEventName !== 'PreToolUse') return {}
  try {
    return await preToolUse($, input)
  } catch (error) {
    return { decision: 'deny', reason: `🚫 nt-guards の検査が失敗したので止めた（${String(error)}）。同じ操作を繰り返さず、ユーザーに伝えろ。` }
  }
}

export async function main(): Promise<void> {
  const chunks: Buffer[] = []
  for await (const chunk of process.stdin) chunks.push(chunk as Buffer)
  const input = JSON.parse(Buffer.concat(chunks).toString('utf8')) as HookInput
  process.stdout.write(JSON.stringify(await answer(input)))
}
