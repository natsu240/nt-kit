import type { EngineInterface } from 'claude-code'
import { bashDenial } from '../guard-bash/register'
import { shellQuote } from '../shell/command'
import { git } from '../shell/process'

export type FixupInput = { target?: string; paths?: string[] }

const lines = (text: string) => text.split('\n').filter(l => l !== '')

/** 直しを target のコミットへ入れられない理由。入れられれば undefined。 */
async function refusal($: EngineInterface, root: string, target: string, paths: readonly string[]): Promise<string | undefined> {
  if (!(await git($, root, ['merge-base', '--is-ancestor', target, 'HEAD'])).ok) return `${target} は HEAD の祖先でない`
  if (lines((await git($, root, ['branch', '-r', '--contains', target])).stdout).length > 0) return `${target} は push 済み`
  if (lines((await git($, root, ['rev-list', '--merges', `${target}..HEAD`])).stdout).length > 0) return `${target} から HEAD までにマージコミットがある`
  const later = lines((await git($, root, ['diff', '--name-only', target, 'HEAD'])).stdout)
  const overlap = paths.filter(p => later.includes(p))
  if (overlap.length > 0) return `${target} より後のコミットも触っている: ${overlap.join('、')}`

  return undefined
}

/** 渡したパスの直しを、未 push の target のコミットへ畳む。入れられない条件に当たれば何もせず理由を返す。 */
export async function commitFixup($: EngineInterface, root: string, input: FixupInput, agentId: string | undefined): Promise<string> {
  const paths = input.paths ?? []
  if (!input.target || paths.length === 0) return 'target と paths を渡せ'
  const target = (await git($, root, ['rev-parse', '--verify', `${input.target}^{commit}`])).stdout.trim()
  if (target === '') return `${input.target} というコミットが無い`
  const refused = await refusal($, root, target, paths)
  if (refused !== undefined) return `入れずに止めた: ${refused}。新しいコミットにしろ`

  const head = (await git($, root, ['rev-parse', 'HEAD'])).stdout.trim()
  const commit = target === head ? ['commit', '--amend', '--no-edit'] : ['commit', `--fixup=${target}`]
  const denied = await bashDenial($, { command: `git ${commit.join(' ')}`, ...(agentId === undefined ? {} : { agentId }) })
  if (denied !== undefined) return denied
  const added = await git($, root, ['add', '--', ...paths])
  if (!added.ok) return `git add ${paths.map(shellQuote).join(' ')} に失敗した:\n${added.stderr}`
  const committed = await git($, root, commit)
  if (!committed.ok) return `git ${commit.join(' ')} に失敗した:\n${committed.stderr || committed.stdout}`
  if (target === head) return `HEAD（${target.slice(0, 7)}）へ入れた`

  const rebased = await git($, root, ['-c', 'sequence.editor=:', 'rebase', '-i', '--autostash', '--autosquash', `${target}~1`])
  if (!rebased.ok) return `fixup のコミットは作ったが畳めなかった。\`git rebase --abort\` で戻し、衝突箇所を示して止まれ:\n${rebased.stderr || rebased.stdout}`

  return `${target.slice(0, 7)} へ入れた`
}
