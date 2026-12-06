import type { EngineInterface, ProcessSpawnChunk, Register } from 'claude-code'
import { buildFile, extractFile } from '../artifact-build/build'
import { toast } from '../shell/chat-ui'

const TOOL_NAME = 'mcp__nt-developer__artifact_preview'
const PORT = 8931

type PreviewInput = { data?: string; html?: string; out?: string; path?: string; stop?: boolean }

/** 動いている確認用サーバー。止めるとき return() で子プロセスを終わらせる。 */
let server: { stop: () => void } | undefined

/** 確認用サーバーを止める。動いていなければ何もしない。 */
export function stopPreview(): boolean {
  if (server === undefined) return false
  server.stop()
  server = undefined
  return true
}

/** HTML のあるフォルダを配る確認用サーバーを起動し、その HTML の URL を返す。前のサーバーは止める。dataPath を渡すとページで動かした座標をその JSON に書き戻せる。 */
function startPreview($: EngineInterface, path: string, dataPath?: string): string {
  stopPreview()
  const cut = path.lastIndexOf('/')
  const argv = ['node', `${$.plugin.root}/hooks/artifact-preview/server.mjs`, String(PORT), path.slice(0, cut), ...(dataPath === undefined ? [] : [dataPath])]
  const iterator = $.process.spawn({ argv })[Symbol.asyncIterator]()
  server = { stop: () => void iterator.return?.(undefined as never) }
  void serve($, iterator, dataPath)
  return `http://localhost:${PORT}/${path.slice(cut + 1)}`
}

/** 子プロセスはこのループの間だけ生きる。server.mjs が stdout に出す saved の行を受けて組み立て直し、結果を POST /__built で返す。 */
async function serve($: EngineInterface, iterator: AsyncIterator<ProcessSpawnChunk>, dataPath: string | undefined): Promise<void> {
  try {
    for (let piece = await iterator.next(); !piece.done; piece = await iterator.next()) {
      if (dataPath === undefined || piece.value.stream !== 'stdout') continue
      for (const line of piece.value.text.split('\n')) {
        if (line === 'saved') await rebuild($, dataPath)
      }
    }
  } catch (error) {
    void toast($, `確認用サーバーが止まった: ${String(error)}`)
  }
}

async function rebuild($: EngineInterface, dataPath: string): Promise<void> {
  const built = await buildFile($, dataPath)
  const result = built.ok ? { ok: true } : { ok: false, reason: `動かした構成図を組み立て直せなかった: ${built.reason}` }
  await $.http.fetch(`http://127.0.0.1:${PORT}/__built`, { method: 'POST', body: JSON.stringify(result) }).catch(error => void toast($, `確認用サーバーに組み立て直しの結果を返せなかった: ${String(error)}`))
}

export async function startArtifactPreview($: EngineInterface): Promise<void> {
  await $.tool.register({
    name: TOOL_NAME.split('__').at(-1) ?? TOOL_NAME,
    description: `Artifact のページを JSON から組み立て、そのフォルダを配る確認用サーバー（localhost:${PORT}）で開ける URL を返す。data で同じフォルダの同じ名前の .html に組み立てる。構成図はそのページで箱・枠・曲がり角をドラッグすると JSON に書き戻して組み立て直す（層の箱は層の中の順番を入れ替える）。html と out で公開済みの HTML に埋めた JSON を取り出す。path で HTML をそのまま配る。stop: true で止める。止め忘れはセッションの終わりに止まる。`,
    inputSchema: {
      type: 'object',
      properties: {
        data: { type: 'string', description: '組み立てる JSON の絶対パス' },
        html: { type: 'string', description: 'JSON を取り出す公開済みの HTML の絶対パス' },
        out: { type: 'string', description: '取り出した JSON の書き出し先の絶対パス' },
        path: { type: 'string', description: 'そのまま配る HTML の絶対パス' },
        stop: { type: 'boolean' },
      },
    },
  })
}

async function preview($: EngineInterface, input: PreviewInput): Promise<string> {
  if (input.stop === true) return stopPreview() ? '確認用サーバーを止めた' : '動いている確認用サーバーは無い'
  if (input.html !== undefined) return input.html.startsWith('/') && input.out?.startsWith('/') ? extractFile($, input.html, input.out) : 'html と out に絶対パスを渡せ'
  if (input.data !== undefined) {
    if (!input.data.startsWith('/')) return 'data に JSON の絶対パスを渡せ'
    const built = await buildFile($, input.data)
    return built.ok ? `${built.path} に組み立てた。確認用の URL: ${startPreview($, built.path, input.data)}` : built.reason
  }
  if (!input.path?.startsWith('/')) return 'data に JSON の絶対パスか、path に HTML の絶対パスを渡せ'
  return `確認用の URL: ${startPreview($, input.path)}`
}

export const register: Register = on => {
  on('tool.call', { tool: TOOL_NAME }, async ($, e) => ({ result: await preview($, e as unknown as PreviewInput) }))
}
