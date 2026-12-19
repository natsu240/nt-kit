import { atCommandHead, GH_SUB, shellWords, SP } from './command'
import { stripQuoted } from './strip'

/** `gh pr create` の引数のうち、pr_create へ写せるもの。 */
export type PrCreateCommand = {
  title?: string
  body?: string
  bodyFile?: string
  base?: string
  head?: string
  draft: boolean
  reviewers: string[]
  labels: string[]
  assignees: string[]
  attach: string[]
  repo?: string
}

const PR_CREATE = atCommandHead(`${GH_SUB}pr${SP}+create(${SP}|$)`)
const HELP = /(^|[ \t])(--help|-h)([ \t=]|$)/m

type ListKey = 'reviewers' | 'labels' | 'assignees'
type ValueKey = 'title' | 'body' | 'bodyFile' | 'base' | 'head' | 'repo' | ListKey | 'attach'

const VALUE_FLAGS: Record<string, ValueKey> = {
  '-t': 'title',
  '--title': 'title',
  '-b': 'body',
  '--body': 'body',
  '-F': 'bodyFile',
  '--body-file': 'bodyFile',
  '-B': 'base',
  '--base': 'base',
  '-H': 'head',
  '--head': 'head',
  '-R': 'repo',
  '--repo': 'repo',
  '-r': 'reviewers',
  '--reviewer': 'reviewers',
  '-l': 'labels',
  '--label': 'labels',
  '-a': 'assignees',
  '--assignee': 'assignees',
  '--attach': 'attach',
}


/** 値を1つ足す。gh は reviewer・label・assignee をカンマ区切りでも受け取る。 */
function assign(parsed: PrCreateCommand, key: ValueKey, value: string): void {
  if (key === 'reviewers' || key === 'labels' || key === 'assignees') {
    parsed[key].push(...value.split(',').map(v => v.trim()).filter(v => v !== ''))
    return
  }
  if (key === 'attach') {
    parsed.attach.push(value)
    return
  }

  parsed[key] = value
}

/**
 * 単独の `gh pr create` を読む。`gh pr create` でない・`--help` は undefined、写せない形は `{ unsupported: <理由> }`。
 *
 * ほかのコマンドとのつなぎ・コマンド置換・ヒアドキュメント・リダイレクトがあると、本文や結果の扱いが変わるので写さない。
 */
export function parsePrCreate(command: string): PrCreateCommand | { unsupported: string } | undefined {
  const stripped = stripQuoted(command)
  if (!PR_CREATE.test(stripped) || HELP.test(stripped)) return undefined
  if (/[;&|\n`<>]|\$\(/.test(stripped)) return { unsupported: 'ほかのコマンドとのつなぎ・コマンド置換・ヒアドキュメント・リダイレクトがある' }

  const [head, ...rest] = shellWords(command)
  if (head !== 'gh') return { unsupported: '先頭が gh でない' }

  const parsed: PrCreateCommand = { draft: false, reviewers: [], labels: [], assignees: [], attach: [] }
  const positional: string[] = []
  for (let i = 0; i < rest.length; i++) {
    const word = rest[i] ?? ''
    if (word === '-d' || word === '--draft') {
      parsed.draft = true
      continue
    }

    const eq = word.indexOf('=')
    const flag = word.startsWith('--') && eq > 0 ? word.slice(0, eq) : word
    const key = VALUE_FLAGS[flag]
    if (key === undefined) {
      if (word.startsWith('-')) return { unsupported: `${flag} は写せない` }
      positional.push(word)
      continue
    }

    const value = flag === word ? rest[++i] : word.slice(eq + 1)
    if (value === undefined) return { unsupported: `${flag} に値が無い` }
    assign(parsed, key, value)
  }
  if (positional.join(' ') !== 'pr create') return { unsupported: `pr create のほかに引数がある（${positional.join(' ')}）` }
  if (parsed.bodyFile === '-') return { unsupported: '本文を標準入力から渡している' }

  return parsed
}

/** `-R` の値（`owner/repo`・`HOST/owner/repo`・URL）を `owner/repo` にする。 */
export function ownerRepoOf(repo: string): string {
  return repo.replace(/\.git$/, '').replace(/\/$/, '').split('/').slice(-2).join('/')
}
