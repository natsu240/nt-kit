import type { EngineInterface } from 'claude-code'
import { bashDenial } from '../guard-bash/register'
import { shellQuote } from '../shell/command'
import { captureSection, withCaptureSection } from '../shell/pr-body'
import { gh } from '../shell/process'

export type CapturesInput = {
  pr?: number
  captures?: { what?: string; before?: string; after?: string }[]
}

/** 画像のパスに使えない文字。markdown の `](<パス>)` が途中で切れ、gh が参照を書き換えられない。 */
const UNSAFE_PATH = /[\s()]/

/** 入力の誤り。無ければ undefined。 */
function inputError(input: CapturesInput): string | undefined {
  if (!Number.isInteger(input.pr)) return 'pr に PR の番号を渡せ'

  const captures = input.captures ?? []
  if (captures.length === 0) return 'captures に1件以上渡せ'
  if (captures.some(c => !c.what?.trim() || !c.before || !c.after)) return 'captures の各項目に what・before・after を渡せ'

  const unsafe = captures.flatMap(c => [c.before ?? '', c.after ?? '']).filter(p => UNSAFE_PATH.test(p))
  if (unsafe.length > 0) return `空白・括弧を含まないパスに画像を置き直して渡せ: ${unsafe.join('、')}`

  return undefined
}

/** PR の本文の「## 画面のキャプチャ」節を、実装前後の画像の表で入れるか差し替え、画像を GitHub に上げる。 */
export async function postCaptures($: EngineInterface, root: string, input: CapturesInput, agentId: string | undefined): Promise<string> {
  const error = inputError(input)
  if (error !== undefined) return error

  const pr = String(input.pr)
  const rows = (input.captures ?? []).map(c => ({ what: c.what ?? '', before: c.before ?? '', after: c.after ?? '' }))
  const view = await gh($, root, ['pr', 'view', pr, '--json', 'body', '-q', '.body'], 30_000)
  if (!view.ok) return `PR #${pr} の本文を読めなかった:\n${view.stderr || view.stdout}`

  const home = (await $.env.get('HOME')) ?? ''
  const bodyFile = `${home}/.claude/state/pr-captures/${await $.clock.now()}.md`
  await $.fs.write(bodyFile, withCaptureSection(view.stdout.replace(/\n$/, ''), captureSection(rows)))

  const images = [...new Set(rows.flatMap(r => [r.before, r.after]))]
  const args = ['pr', 'edit', pr, '--body-file', bodyFile, ...images.flatMap(p => ['--attach', p])]
  const command = `gh ${args.map(a => (/^[A-Za-z0-9@:/._=-]+$/.test(a) ? a : shellQuote(a))).join(' ')}`
  const denied = await bashDenial($, { command, ...(agentId === undefined ? {} : { agentId }) })
  if (denied !== undefined) return denied

  const edited = await gh($, root, args, 120_000)
  if (!edited.ok && !/\/pull\/[0-9]+/.test(edited.stdout)) return `PR #${pr} の本文を書き換えられなかった:\n${edited.stderr || edited.stdout}`
  if (!edited.ok) return `PR #${pr} の本文は書き換えたが、画像の一部を上げられなかった。上がらなかった画像を直して、同じ captures でもう一度呼べ:\n${edited.stderr}`

  return `PR #${pr} の「## 画面のキャプチャ」に ${rows.length} 件を載せた。`
}
