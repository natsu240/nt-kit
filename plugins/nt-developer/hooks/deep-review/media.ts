import type { EngineInterface } from 'claude-code'
import { run } from '../shell/process'

/** 画面確認で撮った画像・動画。frames は動画から抜いた要所のコマ（画像なら空）。 */
export type Media = { path: string; label: string; frames: string[] }

const MEDIA_FILE = /\.(png|jpe?g|mp4)$/i
const FRAME_COUNT = 4

/** 1回のレビューの画像・動画の保存先。記録と同じフォルダの media の下に、記録のキーと開始時刻で分ける。 */
export function mediaDir(recordPath: string, key: string, startedAt: number): string {
  const dir = recordPath.slice(0, recordPath.lastIndexOf('/'))
  return `${dir}/media/${key.replace(/[^A-Za-z0-9._-]/g, '_')}-${startedAt}`
}

/** 担当に渡す撮り方の決まり。 */
export function mediaRule(dir: string, scope: string): string {
  return `## 画像・動画\n\n${scope}保存先は ${dir} の直下にし、ファイル名に指摘の id を入れろ。動き（画面の切り替わり・連打・非同期の反映）を見た指摘は browser_record で .mp4 に録れ。撮ったものは答えの media に {"path": "<絶対パス>", "label": "<何の画面か・変更前か後か>"} で全部書け。`
}

/** 動画の長さを等分した位置から要所のコマを画像に抜く。ffmpeg が無い・失敗したら空を返す。 */
export async function extractFrames($: EngineInterface, video: string): Promise<string[]> {
  const probe = await run($, ['ffprobe', '-v', 'error', '-show_entries', 'format=duration', '-of', 'csv=p=0', video])
  const duration = Number(probe.stdout.trim())
  if (!probe.ok || !(duration > 0)) return []
  const frames: string[] = []
  for (let i = 0; i < FRAME_COUNT; i++) {
    const frame = video.replace(/\.mp4$/i, `-frame-${i + 1}.png`)
    const at = ((duration * (i + 0.5)) / FRAME_COUNT).toFixed(2)
    if ((await run($, ['ffmpeg', '-y', '-v', 'error', '-ss', at, '-i', video, '-frames:v', '1', frame], { timeoutMs: 60_000 })).ok) frames.push(frame)
  }
  return frames
}

/** 担当の答えの media から、保存先の中に実在する画像・動画だけを残し、動画にはコマを添える。 */
export async function settleMedia($: EngineInterface, value: unknown, dir: string): Promise<Media[]> {
  if (!Array.isArray(value)) return []
  const out: Media[] = []
  for (const item of value as { path?: unknown; label?: unknown }[]) {
    const path = typeof item?.path === 'string' ? item.path : ''
    if (!path.startsWith(`${dir}/`) || path.includes('/../') || !MEDIA_FILE.test(path) || !(await $.fs.exists(path))) continue
    const label = typeof item.label === 'string' ? item.label : ''
    out.push({ path, label, frames: /\.mp4$/i.test(path) ? await extractFrames($, path) : [] })
  }
  return out
}
