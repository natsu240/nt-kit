import { update } from 'claude-code'
import type { EngineInterface, Register } from 'claude-code'
import type { BashRecord, RecordLoop } from '../../types'
import { appendSkills, recordQuestion, succeeded } from '../shell/records'
import { currentTurn, noteCommand } from '../shell/turn'

const BASH_COMMANDS = { plugin: 'nt-developer', key: 'bashCommands' } as const

/** `$.state` の1つの値に入る JSON の文字数。超えると `$.state.set` が拒否される。 */
const STATE_VALUE_LIMIT = 4_194_304

function loopOf(agentId: string | undefined): RecordLoop {
  return agentId === undefined ? {} : { agentId }
}

/** 組み込みのコマンドは skill ではない。 */
async function isSkillCommand($: EngineInterface, command: string): Promise<boolean> {
  const info = (await $.command.list()).find(c => c.name === command)

  return info?.source !== 'builtin'
}

/** JSON にしたときに limit 文字に収まるまで、古い記録から捨てる。最後の1件は残す。 */
export function keepWithinLimit(records: BashRecord[], limit = STATE_VALUE_LIMIT): BashRecord[] {
  const sizes = records.map(r => JSON.stringify(r).length + 1)
  let total = sizes.reduce((sum, size) => sum + size, 1)
  let start = 0
  while (total > limit && start < records.length - 1) total -= sizes[start++] ?? 0

  return start === 0 ? records : records.slice(start)
}

/** ツールの成功（Bash は拒否されず走ったもの全部）とスラッシュコマンドを `$.state` に積む。記録に失敗してもツールの結果は変えない。 */
export const register: Register = on => {
  on('tool.call', { tool: 'Skill' }, async ($, e, next) => {
    const result = await next(e)
    if (succeeded(result)) await appendSkills($, [{ ...loopOf(e.agentId), skill: e.skill }])

    return result
  }).catch(($, e, next) => next(e))

  on('command.run', async ($, e, next) => {
    const result = await next(e)
    if (await isSkillCommand($, e.command)) await appendSkills($, [{ skill: e.command }])
    await noteCommand($, `/${e.command} ${e.args}`.trim(), e.origin)

    return result
  }).catch(($, e, next) => next(e))

  on('tool.call', { tool: 'AskUserQuestion' }, async ($, e, next) => {
    const result = await next(e)
    if (result.deny !== undefined || result.isError === true) return result
    await recordQuestion($, { ...loopOf(e.agentId), questions: e.questions.map(q => q.question), answers: result.result.answers as Record<string, string>, turn: (await currentTurn($)).index })

    return result
  }).catch(($, e, next) => next(e))

  on('tool.call', { tool: 'Bash' }, async ($, e, next) => {
    const result = await next(e)
    if (result.deny !== undefined) return result
    const record: BashRecord = { ...loopOf(e.agentId), command: e.command, ...(result.isError === true ? { failed: true as const } : {}) }
    await update($, BASH_COMMANDS, (list = []) => keepWithinLimit([...list, record]))

    return result
  }).catch(($, e, next) => next(e))
}
