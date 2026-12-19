import type { EngineInterface } from 'claude-code'
import { Cache } from './cache'
import { run } from './repo'

/** Orca の Chat UI のセッションの居場所。`workspaceId` は Orca のワークツリーの ID、`title` は Chat のタブ名。 */
export type OrcaChat = { workspaceId?: string; title?: string }

type AgentShow = { result?: { places?: { worktreeId?: unknown; title?: unknown }[] } }

const chatCache = new Cache<OrcaChat>(60_000)

/** `orca agent show --json` の出力から、最初の居場所のワークツリーの ID とタブ名を取る。 */
export function parseAgentShow(stdout: string): OrcaChat {
  try {
    const place = (JSON.parse(stdout) as AgentShow).result?.places?.[0]

    return {
      ...(typeof place?.worktreeId === 'string' && place.worktreeId ? { workspaceId: place.worktreeId } : {}),
      ...(typeof place?.title === 'string' && place.title ? { title: place.title } : {}),
    }
  } catch {
    return {}
  }
}

/** Orca のセッション ID から Chat の居場所を1分ごとに取り直し、待たずに前の値を返す。Chat のタブ名は最初の発言の後に付け直されるため。居場所を取れなかったときは前の値を残す。パネルがセッションを出すワークスペースを入れ替えないため。 */
export function orcaChat($: EngineInterface, orcaSessionId: string, cwd: string, now: number): OrcaChat | undefined {
  return chatCache.peek(now, async () => {
    const chat = parseAgentShow((await run($, ['orca', 'agent', 'show', orcaSessionId, '--json'], cwd)) ?? '')
    if (!chat.workspaceId) throw new Error('Chat の居場所を取れなかった')
    return chat
  })
}
