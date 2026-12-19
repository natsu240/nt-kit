import type { EngineInterface } from 'claude-code'
import type { PrTarget } from './command'
import { gh } from './process'

/** 依存更新の bot の app の login。人の依頼で PR を作る bot と分けるため、名前で絞る。 */
const DEPENDABOT = /^(app\/dependabot|dependabot\[bot\])$/i
const RENOVATE = /^app\/[\w-]*renovate[\w-]*$|^[\w-]*renovate[\w-]*\[bot\]$/i

/** PR を表示用に呼ぶ名前。 */
export function prLabel(target: PrTarget): string {
  return target.pr === undefined ? 'カレントブランチの PR' : `PR #${target.pr}`
}

const viewArgs = (target: PrTarget) => [...(target.pr === undefined ? [] : [String(target.pr)]), ...(target.repo === undefined ? [] : ['-R', target.repo])]

/** PR の作成者の login。引けなければ空文字。 */
export async function prAuthor($: EngineInterface, cwd: string, target: PrTarget): Promise<string> {
  return (await gh($, cwd, ['pr', 'view', ...viewArgs(target), '--json', 'author', '--jq', '.author.login'], 30_000)).stdout.trim()
}

/** 自分の GitHub の login。引けなければ空文字。 */
export async function myLogin($: EngineInterface, cwd: string): Promise<string> {
  return (await gh($, cwd, ['api', 'user', '--jq', '.login'], 30_000)).stdout.trim()
}

/**
 * PR をマージしてよくない理由を返す。作成者が自分・dependabot・自分が Approve した Renovate・窓口の author が mergeable と答えた作成者のどれかなら undefined。
 *
 * 作成者・自分のどちらかを引けなければ、マージしてよいと判断できないので理由を返す。
 */
export async function mergeRefusal($: EngineInterface, cwd: string, target: PrTarget): Promise<string | undefined> {
  const author = await prAuthor($, cwd, target)
  if (author === '') return `${prLabel(target)} の作成者を取得できなかった`
  if (DEPENDABOT.test(author)) return undefined
  const me = await myLogin($, cwd)
  if (me === '') return '自分の GitHub の login を取得できなかった'
  if (RENOVATE.test(author)) return renovateRefusal($, cwd, target, me)
  if (author.toLowerCase() === me.toLowerCase()) return undefined
  if ((await $.nkDeveloper.author({ login: author })).mergeable) return undefined

  return `${prLabel(target)} の作成者 ${author} は、自分（${me}）でも依存更新の bot（dependabot・Renovate）でもなく、マージしてよい作成者にも登録されていない`
}

/** Renovate の PR に自分の最新のレビューが Approve で付いていなければ理由を返す。`--admin` のマージは必須の承認を飛ばすので、本文の注意書きを読んだ証拠を承認で確かめる。 */
async function renovateRefusal($: EngineInterface, cwd: string, target: PrTarget, me: string): Promise<string | undefined> {
  const view = await fetchReviewView($, cwd, target)
  if (view === undefined) return `${prLabel(target)} のレビューの状態を取得できなかった`
  const mine = (view.latestReviews ?? []).find(review => review.author?.login?.toLowerCase() === me.toLowerCase())
  if (mine?.state === 'APPROVED') return undefined

  return `${prLabel(target)} は Renovate の PR だが、自分（${me}）が Approve していない。PR の本文の注意書きを読んで Approve してからマージしろ`
}

export type ReviewView = {
  author?: { login?: string }
  reviewDecision?: string | null
  reviewRequests?: { login?: string }[]
  latestReviews?: { author?: { login?: string }; state?: string }[]
  reviews?: { author?: { login?: string }; state?: string }[]
}

/** PR のレビューの状態。引けなければ undefined。 */
export async function fetchReviewView($: EngineInterface, cwd: string, target: PrTarget): Promise<ReviewView | undefined> {
  const r = await gh($, cwd, ['pr', 'view', ...viewArgs(target), '--json', 'author,reviewDecision,reviewRequests,latestReviews,reviews'], 30_000)
  if (!r.ok) return undefined
  try {
    return JSON.parse(r.stdout) as ReviewView
  } catch {
    return undefined
  }
}
