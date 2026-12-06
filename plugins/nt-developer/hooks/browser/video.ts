import type { EngineInterface } from 'claude-code'
import { run } from '../shell/process'
import { runOrca } from './orca-run'
import { savePathDenial } from './tabs'

const MAX_BYTES = 100 * 1024 * 1024

/**
 * 録画の操作の結果。stopped は Orca の録画が止まったか、warning は止めた動画を GitHub に載せられない理由。
 */
export type VideoResult = { ok: boolean; text: string; stopped?: boolean; warning?: string }

/**
 * Orca のタブの録画を始める。保存先は空白を含まない .mp4 で、Orca が H.264 で書き出す。
 */
export async function startVideo($: EngineInterface, agentId: string | undefined, page: string, path: string): Promise<VideoResult> {
  if (!path.endsWith('.mp4')) return { ok: false, text: `保存先は .mp4 にしろ: ${path}` }
  // orca exec --command は1つの文字列を空白で区切って読むので、空白を含むパスを渡せない。
  if (/\s/.test(path)) return { ok: false, text: `保存先に空白を含めるな: ${path}` }
  const denial = await savePathDenial($, path)
  if (denial !== undefined) return { ok: false, text: denial }
  if (!(await run($, ['which', 'ffmpeg'])).ok) return { ok: false, text: '🚫 録画には ffmpeg が要る。`brew install ffmpeg` で入れてから呼び直せ。' }
  await run($, ['mkdir', '-p', path.slice(0, path.lastIndexOf('/'))])
  const r = await runOrca($, agentId, page, ['exec', '--command', `record start ${path}`])
  if ('failure' in r) return { ok: false, text: `録画を始められなかった: ${r.failure}` }
  return { ok: true, text: `録画を始めた: ${path}\n操作が終わったら browser_record の stop で止めろ。` }
}

/**
 * Orca のタブの録画を止め、GitHub で読み込みながら再生できるよう動画の目次を先頭へ移す。100MB を超えたらそう返す。
 */
export async function stopVideo($: EngineInterface, agentId: string | undefined, page: string): Promise<VideoResult> {
  const r = await runOrca($, agentId, page, ['exec', '--command', 'record stop'])
  if ('failure' in r) return { ok: false, text: `録画を止められなかった: ${r.failure}` }
  let path: string | undefined
  try {
    path = (JSON.parse(r.stdout) as { result?: { path?: string } }).result?.path
  } catch {
    path = undefined
  }
  if (path === undefined) return { ok: false, stopped: true, text: `録画は止めたが保存先を読めなかった: ${r.stdout.trim()}` }
  const moved = `${path}.faststart.mp4`
  const remuxed = await run($, ['ffmpeg', '-y', '-v', 'error', '-i', path, '-c', 'copy', '-movflags', '+faststart', moved], { timeoutMs: 300_000 })
  if (!remuxed.ok) return { ok: false, stopped: true, text: `録画は止めたが書き直せなかった: ${path}: ${remuxed.stderr.trim()}` }
  const renamed = await run($, ['mv', moved, path])
  if (!renamed.ok) return { ok: false, stopped: true, text: `録画は止めたが書き直したファイルを置けなかった: ${moved}: ${renamed.stderr.trim()}` }
  const size = (await $.fs.stat(path)).size
  if (size <= MAX_BYTES) return { ok: true, stopped: true, text: `止めた: ${path}` }
  const warning = `🚫 ${path} は ${Math.ceil(size / 1024 / 1024)}MB あり、GitHub に載せられる 100MB を超えた。録る操作を短くして録り直せ。`
  return { ok: true, stopped: true, text: `止めた: ${path}\n${warning}`, warning }
}
