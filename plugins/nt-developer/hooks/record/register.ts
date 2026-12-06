import { update } from 'claude-code'
import type { EngineInterface, Register } from 'claude-code'
import type { BashRecord, GitOperation, RecordLoop } from '../../types'
import { ownAskSource } from '../shell/own-ask'
import { recordQuestion, succeeded } from '../shell/records'
import { currentTurn } from '../shell/turn'

const SKILLS = { plugin: 'nt-developer', key: 'skills' } as const
const READS = { plugin: 'nt-developer', key: 'reads' } as const
const WRITES = { plugin: 'nt-developer', key: 'writes' } as const
const BASH_COMMANDS = { plugin: 'nt-developer', key: 'bashCommands' } as const

/** `$.state` の1つの値に入る JSON の文字数。超えると `$.state.set` が拒否される。 */
const STATE_VALUE_LIMIT = 4_194_304

function loopOf(agentId: string | undefined): RecordLoop {
  return agentId === undefined ? {} : { agentId }
}

/** 組み込みのコマンドは skill ではない。このプラグインの mod が登録したコマンドは、登録した側の hook が `next` を呼ばずに答えるのでここまで届かない。 */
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
    const turn = (await currentTurn($)).index
    if (succeeded(result)) await update($, SKILLS, (list = []) => [...list, { ...loopOf(e.agentId), skill: e.skill, turn }])

    return result
  }).catch(($, e, next) => next(e))

  on('command.run', async ($, e, next) => {
    const result = await next(e)
    const turn = (await currentTurn($)).index
    if (await isSkillCommand($, e.command)) await update($, SKILLS, (list = []) => [...list, { skill: e.command, typed: true as const, turn }])

    return result
  }).catch(($, e, next) => next(e))

  on('tool.call', { tool: 'Read' }, async ($, e, next) => {
    const result = await next(e)
    if (succeeded(result) && e.offset === undefined && e.limit === undefined && e.pages === undefined) {
      await update($, READS, (list = []) => [...list, { ...loopOf(e.agentId), filePath: e.file_path }])
    }
    return result
  }).catch(($, e, next) => next(e))

  on('tool.call', { tool: /^(Write|Edit|MultiEdit)$/ }, async ($, e, next) => {
    const result = await next(e)
    const filePath = (e as { file_path?: unknown }).file_path
    if (succeeded(result) && typeof filePath === 'string') await update($, WRITES, (list = []) => [...list, { ...loopOf(e.agentId), filePath }])
    return result
  }).catch(($, e, next) => next(e))

  on('tool.call', { tool: 'AskUserQuestion' }, async ($, e, next) => {
    const result = await next(e)
    if (result.deny !== undefined || result.isError === true) return result
    const source = ownAskSource(e)
    const turn = (await currentTurn($)).index
    await recordQuestion($, { ...loopOf(e.agentId), questions: e.questions.map(q => q.question), answers: result.result.answers as Record<string, string>, ...(source === undefined ? {} : { source }), turn })

    return result
  }).catch(($, e, next) => next(e))

  on('tool.call', { tool: 'Bash' }, async ($, e, next) => {
    const result = await next(e)
    if (result.deny !== undefined) return result
    const gitOperation: GitOperation | undefined = result.isError === true ? undefined : result.result.gitOperation
    const record: BashRecord = {
      ...loopOf(e.agentId),
      command: e.command,
      ...(result.isError === true ? { failed: true as const } : {}),
      turn: (await currentTurn($)).index,
      ...(gitOperation === undefined ? {} : { gitOperation }),
    }
    await update($, BASH_COMMANDS, (list = []) => keepWithinLimit([...list, record]))
    return result
  }).catch(($, e, next) => next(e))
}
