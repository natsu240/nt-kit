import type { EngineInterface, Register } from 'claude-code'
import { handoffToGripe } from '../gripe/register'
import { notifyBot } from '../shell/notify-bot'
import { formatArgs, worktreeArgs, type WorktreeArgsInput } from '../shell/worktree-args'
import { HANDOFF_HEAD, handoffGoalOf, startHandoff, type HandoffArgs, type HandoffSkill } from './run'

export const HANDOFF = 'mcp__nt-developer__handoff'
const WORKTREE_ARGS = 'mcp__nt-developer__worktree_args'

const LABEL = { type: 'string', description: '本体の claude.local.json の worktree.name の <名前> に入る作業内容だけ。<名前> より前の部分はツールが付ける' }

/** 引き継ぎ文で受け取り、メインのループのターンの終わりに /goal で張る完了条件。 */
const PENDING_GOAL = { plugin: 'nt-developer', key: 'handoffGoal' } as const

const shortName = (full: string) => full.split('__').at(-1) ?? full

type HandoffInput = { skill?: HandoffSkill; target?: string; worktree?: string; close_self?: boolean; new_worktree?: boolean; issue?: number; label?: string }

export async function startHandoffTools($: EngineInterface): Promise<void> {
  await $.tool.register({
    name: shortName(HANDOFF),
    description:
      '次の工程（plan・implement）の Claude を新しい Orca のタブで起動する。自分のタブは close_self のときだけ閉じる。new_worktree なら Issue の番号か label でワークツリーを作ってそこで起動する。一気通貫のリポジトリでは起動せず、同じセッションで進めるよう返す。呼んだらそれを最後の操作にしろ。plan・implement 以外の作業を別のワークツリーの新しいセッションにやらせるなら、これを使わず `orca agent launch --agent claude --worktree <selector> --surface chat --prompt "<指示>"` で立てろ。',
    inputSchema: {
      type: 'object',
      required: ['skill', 'target'],
      properties: {
        skill: { type: 'string', enum: ['plan', 'implement'] },
        target: { type: 'string', description: 'Issue の URL。Issue がまだ無い plan はユーザーの依頼の要点' },
        worktree: { type: 'string', description: '起動先のワークツリーの絶対パス。省くと今のワークツリー' },
        close_self: { type: 'boolean', description: '自分のタブを閉じる' },
        new_worktree: { type: 'boolean', description: '新しいワークツリーを作って起動する（計画用の子カード）' },
        issue: { type: 'number' },
        label: LABEL,
      },
    },
  })
  await $.tool.register({
    name: shortName(WORKTREE_ARGS),
    description: 'orca worktree create に渡す --repo・--name・--base-branch・--issue を、本体の claude.local.json の worktree から組み立てる。issue は worktree.name の <番号> を埋め、--issue で Orca のカードを Issue に紐づける。worktree.name に <番号> が無ければ、Issue の無い作業は label だけを渡せ。',
    inputSchema: { type: 'object', properties: { issue: { type: 'number' }, label: LABEL } },
  })
}

async function handoff($: EngineInterface, input: HandoffInput): Promise<{ result: string } | { deny: string }> {
  if (input.skill === undefined || input.target === undefined) return { result: 'skill と target を渡せ' }
  if (input.worktree !== undefined) {
    const gripe = await handoffToGripe($, { skill: input.skill, target: input.target, worktree: input.worktree })
    if (gripe !== undefined) return gripe
  }

  const args: HandoffArgs = {
    skill: input.skill,
    target: input.target,
    cwd: await $.session.cwd(),
    ...(input.worktree === undefined ? {} : { worktree: input.worktree }),
    ...(input.close_self === true ? { closeSelf: true } : {}),
    ...(input.new_worktree === true ? { newWorktree: { ...(input.issue === undefined ? {} : { issue: input.issue }), ...(input.label === undefined ? {} : { label: input.label }) } } : {}),
  }

  return { result: (await startHandoff($, args)).message }
}

async function args($: EngineInterface, input: WorktreeArgsInput): Promise<{ result: string } | { deny: string }> {
  const r = await worktreeArgs($, await $.session.cwd(), input)
  return r.ok ? { result: formatArgs(r.args) } : { deny: r.message }
}

/** /goal を張る。張れなければ、引き継いだ作業が止まっても誰も気づかないので持ち主へ知らせる。 */
async function setGoal($: EngineInterface, goal: string): Promise<void> {
  try {
    await $.command.run({ command: 'goal', args: goal })
  } catch (error) {
    const body = `handoff で引き継いだセッションで /goal を張れなかった。\n\n場所: ${await $.session.cwd()}\n理由: ${String(error)}\n完了条件: ${goal}`
    await notifyBot($, 'handoff の /goal の失敗', body).catch(() => undefined)
  }
}

/** 引き継ぎ文で受け取った完了条件で /goal を張る。中断せずに終わったメインのループの turn.complete から呼べ。 */
export async function setPendingGoal($: EngineInterface): Promise<void> {
  const { value: goal } = await $.state.get(PENDING_GOAL)
  if (goal === undefined || goal === null) return

  await $.state.set(PENDING_GOAL, null)
  // command.run はセッションが空くまで待つので、ターンの終わりの hook の中で待たない。
  void setGoal($, goal)
}

export const register: Register = on => {
  on('tool.call', { tool: HANDOFF }, async ($, e) => handoff($, e as unknown as HandoffInput))
  on('tool.call', { tool: WORKTREE_ARGS }, async ($, e) => args($, e as unknown as WorktreeArgsInput))
  on('prompt.submit', { text: HANDOFF_HEAD }, async ($, e, next) => {
    const goal = e.command === undefined ? handoffGoalOf(e.text) : undefined
    if (goal !== undefined) await $.state.set(PENDING_GOAL, goal)

    return next(e)
  }).catch(($, e, next) => next(e))
}
