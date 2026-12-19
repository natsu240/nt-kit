import { quotedSimpleCommands } from '../shell/command'
import { stripQuoted } from '../shell/strip'

// コマンドの前に置ける予約語・前置きのコマンド。
const PREFIX = new Set(['if', 'then', 'else', 'elif', 'while', 'until', 'do', 'time', '!', '{', 'sudo', 'command'])
// 値を取る短いオプション（macOS と Linux の pgrep）。
const VALUE_OPTION = /^-[A-Za-z]*[FGPUdgtus]$/
const VALUE_LONG_OPTION = /^--(signal|parent|pgroup|session|terminal|euid|uid|group|pidfile|ns|nslist|delimiter|runstates|cgroup|env)$/

type ProcessMatch = { full: boolean; exact: boolean; pattern: string | undefined }

/** pgrep の引数から、-f・-x の有無とパターンを取り出す。 */
function parseArgs(args: readonly string[]): ProcessMatch {
  let full = false
  let exact = false
  for (let i = 0; i < args.length; i++) {
    const arg = args[i] ?? ''
    if (arg === '--') return { full, exact, pattern: args[i + 1] }
    if (!arg.startsWith('-') || arg === '-') return { full, exact, pattern: arg }
    if (arg === '--full') full = true
    else if (arg === '--exact') exact = true
    else if (VALUE_LONG_OPTION.test(arg)) i++
    else if (!arg.startsWith('--') && !/^-([0-9]+|[A-Z]+)$/.test(arg)) {
      full ||= arg.includes('f')
      exact ||= arg.includes('x')
      if (VALUE_OPTION.test(arg)) i++
    }
  }

  return { full, exact, pattern: undefined }
}

/** パターンを正規表現として text に当てる。正規表現として読めなければ当たらないとみなす。 */
function matches(pattern: string, text: string): boolean {
  try {
    return new RegExp(pattern).test(text)
  } catch {
    return false
  }
}

/**
 * until / while の条件の `pgrep -f` のパターンがコマンドの文字列に当たるなら拒否文を返す。
 *
 * コマンドを実行するシェル（`zsh -c <コマンド>`）のコマンド行にはコマンドの全文が入る。
 * 同じ字で待つ別のシェル（並べた待ち・`&` の子・別の会話）が互いに当たり、待つ相手が終わってもループが終わらない。
 */
export function pgrepWaitDenial(command: string): string | undefined {
  if (!/\bpgrep\b/.test(command)) return undefined
  for (const ws of quotedSimpleCommands(stripQuoted(command, true))) {
    let i = 0
    while (i < ws.length && PREFIX.has(ws[i] ?? '')) i++
    const name = ws[i] ?? ''
    const loop = ws.slice(0, i).some(w => w === 'until' || w === 'while')
    if (!loop || name.slice(name.lastIndexOf('/') + 1) !== 'pgrep') continue
    const { full, exact, pattern } = parseArgs(ws.slice(i + 1))
    if (!full || exact || pattern === undefined || !matches(pattern, command)) continue

    return `🚫 待つループの \`pgrep -f\` のパターン（${pattern}）はこのコマンドの文字列に当たる。同じ字で待つ別のシェルにも当たるので、待つ相手が終わってもループが終わらない。背景のタスクは終われば知らせが届くので待つな。プロセスを待つなら \`while kill -0 <PID>\` を使え。`
  }

  return undefined
}
