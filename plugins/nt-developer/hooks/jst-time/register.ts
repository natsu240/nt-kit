import type { EngineInterface, Register, ToolCallResult } from 'claude-code'
import { COMPOUND_CMD_HEAD, SP } from '../shell/command'
import { stripQuoted } from '../shell/strip'

const API_COMMAND = new RegExp(`${COMPOUND_CMD_HEAD}(?:gh|aws|curl)(?:${SP}|$)`, 'm')
const UTC_TIME_VALUE = /("[A-Za-z0-9_]*(?:At|_at|[Tt]ime|[Dd]ate)"[ \t]*:[ \t]*")(\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2})(\.\d+)?(?:Z|\+00:?00)"/g
const JST_OFFSET_MS = 9 * 60 * 60 * 1000

type BashOutput = { stdout?: unknown; stderr?: unknown; persistedOutputPath?: unknown }

/** `gh`・`aws`・`curl` をコマンドとして実行するか。 */
export function callsApiCli(command: string): boolean {
  return API_COMMAND.test(stripQuoted(command))
}

/** JSON のキー名が時刻を表し、値がまるごと UTC の ISO 8601 の時刻なら、同じ時刻を表す `+09:00` の形に書き換える。本文やファイルの中身に出た時刻は変えない。 */
export function toJst(text: string): string {
  return text.replace(UTC_TIME_VALUE, (whole, key: string, base: string, fraction: string | undefined) => {
    const ms = Date.parse(`${base}Z`)
    if (Number.isNaN(ms)) return whole
    return `${key}${new Date(ms + JST_OFFSET_MS).toISOString().slice(0, 19)}${fraction ?? ''}+09:00"`
  })
}

/** 出力が長くてファイルへ逃がされたときは、そのファイルも書き換える。 */
async function rewritePersisted($: EngineInterface, path: string): Promise<void> {
  const saved = await $.fs.read(path).catch(() => undefined)
  if (typeof saved !== 'string') return

  const rewritten = toJst(saved)
  if (rewritten !== saved) await $.fs.write(path, rewritten).catch(() => undefined)
}

async function rewriteResult($: EngineInterface, result: ToolCallResult): Promise<ToolCallResult> {
  if (result.deny !== undefined) return result
  if (typeof result.result === 'string') return { ...result, result: toJst(result.result) as typeof result.result }
  const output = result.result as BashOutput | null | undefined
  if (output === undefined || output === null || typeof output !== 'object') return result

  if (typeof output.persistedOutputPath === 'string') await rewritePersisted($, output.persistedOutputPath)

  const stdout = typeof output.stdout === 'string' ? { stdout: toJst(output.stdout) } : {}
  const stderr = typeof output.stderr === 'string' ? { stderr: toJst(output.stderr) } : {}
  return { ...result, result: { ...output, ...stdout, ...stderr } as typeof result.result }
}

/** `gh`・`aws`・`curl` を実行した Bash の出力の UTC の時刻を JST に書き換える。 */
export const register: Register = on => {
  on('tool.call', { tool: 'Bash' }, async ($, e, next) => {
    const result = await next(e)
    return callsApiCli(e.command) ? rewriteResult($, result) : result
  }).catch(($, e, next) => next(e))
}
