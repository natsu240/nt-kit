import { describe, expect, test } from 'claude-code/testing'
import { mediaDir, settleMedia } from './media'
import { renderGuide, renderReport } from './report'

const DIR = '/h/.claude/state/deep-review/o_r/media/pr-1-100'

/** 実在するパスと process.run の答えを決めたエンジン。実行したコマンドを積む。 */
function mediaEngine(exists: (path: string) => boolean, answer: (argv: string[]) => { exitCode: number; stdout: string; stderr: string } = () => ({ exitCode: 0, stdout: '', stderr: '' })) {
  const calls: string[][] = []
  const engine = {
    fs: { exists: async (path: string) => exists(path) },
    process: {
      run: async (argv: string[]) => {
        calls.push(argv)
        return answer(argv)
      },
    },
  } as never
  return { engine, calls }
}

describe('画面確認の画像・動画', () => {
  test('保存先は記録と同じフォルダの media の下に、キーと開始時刻で分ける', async () => {
    expect(mediaDir('/h/.claude/state/deep-review/o_r/pr-1.json', 'pr-1', 100)).toBe(DIR)
  })

  test('保存先の中に実在する画像だけを残す', async () => {
    const { engine } = mediaEngine(path => path === `${DIR}/a-after.png` || path === '/tmp/other.png' || path === `${DIR}/a.txt`)
    const media = await settleMedia(
      engine,
      [
        { path: `${DIR}/a-after.png`, label: '変更後' },
        { path: `${DIR}/missing.png`, label: '無い' },
        { path: '/tmp/other.png', label: '保存先の外' },
        { path: `${DIR}/../x.png`, label: '抜け出す' },
        { path: `${DIR}/a.txt`, label: '画像でない' },
      ],
      DIR,
    )
    expect(media).toEqual([{ path: `${DIR}/a-after.png`, label: '変更後', frames: [] }])
  })

  test('動画には長さを等分した位置のコマを抜いて添える', async () => {
    const { engine, calls } = mediaEngine(() => true, argv => ({ exitCode: 0, stdout: argv[0] === 'ffprobe' ? '8.0\n' : '', stderr: '' }))
    const [video] = await settleMedia(engine, [{ path: `${DIR}/a.mp4`, label: '連打' }], DIR)
    expect(video?.frames).toEqual([1, 2, 3, 4].map(i => `${DIR}/a-frame-${i}.png`))
    expect(calls.filter(c => c[0] === 'ffmpeg').map(c => c[c.indexOf('-ss') + 1])).toEqual(['1.00', '3.00', '5.00', '7.00'])
  })

  test('ffmpeg が無ければコマを抜かずに動画だけ残す', async () => {
    const { engine } = mediaEngine(() => true, () => ({ exitCode: 127, stdout: '', stderr: 'ffprobe: command not found' }))
    expect(await settleMedia(engine, [{ path: `${DIR}/a.mp4`, label: '' }], DIR)).toEqual([{ path: `${DIR}/a.mp4`, label: '', frames: [] }])
  })

  test('結果の本文に指摘ごとの画像・動画と抜いたコマを載せ、案内で添えさせる', async () => {
    const text = renderReport({
      target: '1', recordKey: 'pr-1', isOwnChange: false, isLight: false, lightReason: '', diffFrom: 'base', warnings: [], statusLines: [], previousStatus: [],
      findings: [{ id: 'a', file: 'x.ts', line: 1, category: 'bug', trigger: '', depends_on_intent: false, description: 'd', evidence: 'e', impact: 'i', engines: ['claude'], decision: 'confirm', reason: 'r', media: [{ path: `${DIR}/a.mp4`, label: '連打', frames: [`${DIR}/a-frame-1.png`] }] }],
    })
    expect(text).toContain(`  - 画像・動画: ${DIR}/a.mp4（連打） 抜いたコマ: ${DIR}/a-frame-1.png`)
    expect(renderGuide({ recordKey: 'pr-1', isOwnChange: false }, 'decide')).toContain('gh pr comment <番号> --attach')
    expect(renderGuide({ recordKey: 'pr-1', isOwnChange: true }, 'decide')).not.toContain('gh pr comment <番号> --attach')
  })
})
