import type { EngineInterface } from 'claude-code'
import { worktreeRoot } from './repo'

/** worktree_start で作ったワークツリーのパスごとに、作った会話（親）の ID を `$.store` に置くキーの接頭辞。会話をまたいで読むので `$.state` に置かない。 */
const PREFIX = 'worktreeParent:'

type Question = { question?: unknown; multiSelect?: unknown; options?: { label?: unknown; description?: unknown }[] }

/** ワークツリーを作った会話を残す。フォルダが無くなったワークツリーの記録も一緒に消す。 */
export async function rememberParent($: EngineInterface, path: string, sessionId: string): Promise<void> {
  for (const key of await $.store.keys()) {
    if (key.startsWith(PREFIX) && !(await $.fs.exists(key.slice(PREFIX.length)))) await $.store.delete(key)
  }

  await $.store.set(`${PREFIX}${path}`, sessionId)
}

/** 畳んだワークツリーの親の記録を消す。 */
export async function forgetParent($: EngineInterface, path: string): Promise<void> {
  await $.store.delete(`${PREFIX}${path}`)
}

/** 質問を、親が読んで答えられる文にする。 */
export function questionText(root: string, questions: readonly Question[]): string {
  const body = questions.map((q, i) => {
    const options = (q.options ?? []).map(o => `  - ${String(o.label ?? '')}${o.description ? `：${String(o.description)}` : ''}`)
    const kind = q.multiSelect === true ? '（複数選べる）' : ''

    return [`${i + 1}. ${String(q.question ?? '')}${kind}`, ...options].join('\n')
  })

  return [
    `あなたが worktree_start で作ったワークツリー ${root} の会話が、ユーザーに聞く代わりにこの質問を送った。`,
    ...body,
    'このメッセージの送り主へ SendMessage で答えを返せ。お金・取り消せない操作など、あなたにも決められないことだけユーザーに聞き、その答えを返せ。',
  ].join('\n')
}

/** worktree_start で作ったワークツリーの会話の質問を親の会話へ送り、届いたら子に返す断りの文を返す。親が無い・届かなければ undefined にし、ユーザーに聞かせる。 */
export async function askParent($: EngineInterface, questions: readonly Question[]): Promise<string | undefined> {
  const root = await worktreeRoot($, await $.session.cwd())
  if (root === undefined) return undefined

  const parent = await $.store.get(`${PREFIX}${root}`)
  if (typeof parent !== 'string' || parent === (await $.session.id())) return undefined

  const sent = await $.session.send({ to: { sessionId: parent }, text: questionText(root, questions) })
  if (!sent.isDelivered) return undefined

  return 'この質問はユーザーでなく、このワークツリーを作った会話へ送った。ターンを終え、SendMessage で届く答えを待て。'
}
