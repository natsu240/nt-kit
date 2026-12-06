import { atCommandHead, GH_SUB, shellWords, simpleCommands, SP } from './command'
import { stripQuoted } from './strip'

export type IssueComment = { target: string; repo?: string; body?: string; bodyFile?: string; attach: string[] }

const VALUE_FLAGS: Record<string, 'repo' | 'body' | 'bodyFile' | 'attach'> = {
  '-R': 'repo',
  '--repo': 'repo',
  '-b': 'body',
  '--body': 'body',
  '-F': 'bodyFile',
  '--body-file': 'bodyFile',
  '--attach': 'attach',
}
const ISSUE_COMMENT = atCommandHead(`${GH_SUB}issue${SP}+comment(${SP}|$)`)
// 既存のコメントの編集・削除と、ブラウザ・エディタで書くもの。新しいコメントの本文をコマンドから読めない。
const OTHER_MODES = /(^|[ \t])(--edit-last|--delete-last|--web|--editor|-w|-e)([ \t=]|$)/m

/** 1つだけの `gh issue comment <番号> --body|--body-file [--attach]` を読む。ほかのコマンドとつないだもの・本文を静的に読めないもの・ほかのフラグがあるものは undefined。 */
export function parseIssueComment(command: string): IssueComment | undefined {
  if (/[;&|\n`<]|\$\(/.test(stripQuoted(command))) return undefined
  const [head, ...rest] = shellWords(command)
  if (head !== 'gh') return undefined
  const parsed: Omit<IssueComment, 'target'> = { attach: [] }
  const positional: string[] = []
  for (let i = 0; i < rest.length; i++) {
    const word = rest[i] ?? ''
    const eq = word.indexOf('=')
    const flag = word.startsWith('--') && eq > 0 ? word.slice(0, eq) : word
    const key = VALUE_FLAGS[flag]
    if (key === undefined) {
      if (word.startsWith('-')) return undefined
      positional.push(word)
      continue
    }
    const value = flag === word ? rest[++i] : word.slice(eq + 1)
    if (value === undefined) return undefined
    if (key === 'attach') parsed.attach.push(value)
    else parsed[key] = value
  }
  const [sub, action, target, ...extra] = positional
  if (sub !== 'issue' || action !== 'comment' || target === undefined || extra.length > 0) return undefined
  if (parsed.body === undefined && (parsed.bodyFile === undefined || parsed.bodyFile === '-')) return undefined
  return { ...parsed, target }
}

/** 新しいコメントを投稿する `gh issue comment` なのに、本文を静的に読めない形（コマンド置換・ヒアドキュメント・標準入力・ほかのコマンドとのつなぎ）か。 */
export function isUnreadableIssueComment(command: string): boolean {
  const stripped = stripQuoted(command)
  return ISSUE_COMMENT.test(stripped) && !OTHER_MODES.test(stripped) && parseIssueComment(command) === undefined
}

/** `gh issue close` に `--comment` / `-c` を付けているか。クォートの中身を落とした文字列を渡せ。 */
export function isIssueCloseWithComment(stripped: string): boolean {
  return simpleCommands(stripped).some(ws => {
    if ((ws[0] ?? '').replace(/^.*\//, '') !== 'gh') return false

    const close = ws.findIndex((w, i) => w === 'issue' && ws[i + 1] === 'close')

    return close > 0 && ws.slice(close + 2).some(w => /^(--comment|-c)(=|$)/.test(w))
  })
}

/** 本文に GitHub のユーザー・チームへのメンション（`@login`）があるか。コードの中は数えない。 */
export function mentionsSomeone(body: string): boolean {
  const prose = body.replace(/```[\s\S]*?```/g, '').replace(/`[^`\n]*`/g, '')
  return /(^|[^A-Za-z0-9_./-])@[A-Za-z0-9][A-Za-z0-9-]*/.test(prose)
}

/** `gh issue view --json body,url,author` の出力を読む。読めなければ undefined。 */
export function parseIssueView(stdout: string): { body: string; url: string; author: string } | undefined {
  try {
    const value = JSON.parse(stdout) as { body?: unknown; url?: unknown; author?: { login?: unknown } }
    const author = value.author?.login
    if (typeof value.body !== 'string' || typeof value.url !== 'string' || typeof author !== 'string') return undefined
    return { body: value.body, url: value.url, author }
  } catch {
    return undefined
  }
}

/** description の末尾に、日時（JST）の見出しを付けて本文を足す。 */
export function appendToDescription(description: string, body: string, now: Date): string {
  const stamp = new Date(now.getTime() + 9 * 3600_000).toISOString().slice(0, 16).replace('T', ' ')
  return `${description.trimEnd()}\n\n## 追記（${stamp}）\n\n${body.trim()}\n`
}
