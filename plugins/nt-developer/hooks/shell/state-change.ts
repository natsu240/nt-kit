import type { EngineInterface } from 'claude-code'

// /dev/null への書き捨てとファイル記述子の複製はファイルを作らない。
export const REDIRECT_NOOP = /([0-9]*>>?[ \t]*&[0-9-]+|&?[0-9]*>>?[ \t]*\/dev\/null)/g

// クライアントはコマンドとして呼ばれる位置の語だけを拾う。パスの一部（database/mysql/）は拾わない。
export const DB_CLIENT = /(^|[ \t\n;&|(])(\/[^ \t\n]*\/)?(mysql|mariadb|psql|mysqldump|sqlite3)([ \t]|$)|artisan[ \t]+db([ \t]|$)/m
export const TEST_DB = /(--database[= ]|-D[ \t]*)test_db([ \t]|$)|(mysql|mariadb|psql)[^;&|]*[ \t]test_db([ \t]|$)/m

const HTTP_WRITE_METHOD = /^(POST|PUT|PATCH|DELETE)$/i
const GH_API_BODY = /^(-f|-F|--field|--raw-field|--input)$/

/** gh api で書き込みのリクエストを送るか。GraphQL は mutation のときだけ。 */
export function isGhApiWrite(ws: readonly string[]): boolean {
  if (ws[0] !== 'gh' || ws[1] !== 'api') return false
  const args = ws.slice(2)
  const method = args.find((a, i) => /^(-X|--method)$/.test(args[i - 1] ?? ''))
  if (method !== undefined) return HTTP_WRITE_METHOD.test(method)
  if (args.find(a => !a.startsWith('-')) === 'graphql') return args.some(a => /^query=\s*mutation\b/.test(a) || /^mutation\b/.test(a))

  return args.some(a => GH_API_BODY.test(a))
}

/** クォートの中身を落としたコマンドに、ファイルへ書き出すリダイレクトがあるか。 */
export function hasFileRedirect(stripped: string): boolean {
  return stripped.replace(REDIRECT_NOOP, '').includes('>')
}

/** 一時フォルダの下のパスか。 */
export async function isScratchPath($: EngineInterface, path: string): Promise<boolean> {
  if (/^(\/tmp\/|\/private\/tmp\/)/.test(path)) return true
  const tmpdir = ((await $.env.get('TMPDIR')) ?? '').replace(/\/$/, '')

  return tmpdir !== '' && path.startsWith(`${tmpdir}/`)
}
