import type { EngineInterface, Register } from 'claude-code'
import { worktreeRoot } from '../shell/repo'
import { ciGuide, hasNoCi, isAwaitingApproval, waitForCi } from './ci'
import { postCaptures, type CapturesInput } from './captures'
import { createPr, type CreateInput } from './create'
import { syncBase } from './base-sync'
import { commitFixup, type FixupInput } from './fixup'
import { preparePr, type PrepareInput } from './prepare'
import { toast } from '../shell/chat-ui'
import { submitOrHold } from '../shell/deliver'
import { notifyBot } from '../shell/notify-bot'
import { DOC_RULE } from '../shell/writing-rules'

const TOOL = {
  prepare: 'mcp__nt-developer__pr_prepare',
  create: 'mcp__nt-developer__pr_create',
  captures: 'mcp__nt-developer__pr_captures',
  ciWait: 'mcp__nt-developer__ci_wait',
  baseSync: 'mcp__nt-developer__base_sync',
  commitFixup: 'mcp__nt-developer__commit_fixup',
  ownerNotify: 'mcp__nt-developer__owner_notify',
} as const


const shortName = (full: string) => full.split('__').at(-1) ?? full
const STRINGS = { type: 'array', items: { type: 'string' } } as const

export async function startPrTools($: EngineInterface): Promise<void> {
  await $.tool.register({
    name: shortName(TOOL.prepare),
    description: 'PR を作る・編集する前の判定（mode・base の候補・遅れ・label・環境変数・Issue・統合 PR か）を返す。作るときは base から遅れていれば取り込み、編集するときは無い assignee・label を足す。',
    inputSchema: {
      type: 'object',
      properties: {
        pr: { type: 'number' },
        base: { type: 'string' },
        head: { type: 'string' },
        labels: { ...STRINGS, description: '編集で足す label。省くと推定した label' },
        edit_approved: { type: 'boolean', description: '他人の PR の編集をユーザーが承認した' },
      },
    },
  })
  await $.tool.register({
    name: shortName(TOOL.create),
    description: `push して PR を作り（担当者は自分）、Issue を紐付ける。draft ならコミットが無くても作る。draft でなければ CI を裏で待ち、結果とマージ前の手順を次の入力で届ける。\n\n${DOC_RULE}`,
    inputSchema: {
      type: 'object',
      required: ['title', 'body', 'base'],
      properties: {
        title: { type: 'string' },
        body: { type: 'string', description: 'PR 本文の全文' },
        base: { type: 'string' },
        head: { type: 'string' },
        draft: { type: 'boolean' },
        labels: STRINGS,
        attach: { ...STRINGS, description: "'<パス>#<説明>'。本文の ![説明](<パス>) と同じパスにしろ" },
        issues: { type: 'array', items: { type: 'number' }, description: 'Development 欄へ紐付ける Issue の番号' },
      },
    },
  })
  await $.tool.register({
    name: shortName(TOOL.captures),
    description: 'PR の本文の「## 画面のキャプチャ」節を、確かめたことごとの変更前・変更後の画像の表で入れるか差し替え、画像を GitHub に上げる。',
    inputSchema: {
      type: 'object',
      required: ['pr', 'captures'],
      properties: {
        pr: { type: 'number' },
        captures: {
          type: 'array',
          items: {
            type: 'object',
            required: ['what', 'before', 'after'],
            properties: {
              what: { type: 'string', description: '何を確認したか' },
              before: { type: 'string', description: '変更前の画像のパス' },
              after: { type: 'string', description: '変更後の画像のパス' },
            },
          },
        },
      },
    },
  })
  await $.tool.register({
    name: shortName(TOOL.ciWait),
    description: 'PR の CI を待ち直す。結果とマージ前の手順を返す（すぐ返り、結果は次の入力で届く）。',
    inputSchema: { type: 'object', required: ['pr'], properties: { pr: { type: 'number' } } },
  })
  await $.tool.register({
    name: shortName(TOOL.baseSync),
    description: 'コミット前に origin の base を取り込む。base を決められなければ候補を返す。コンフリクトしたら自動で解決せずに止める。',
    inputSchema: { type: 'object', properties: { base: { type: 'string' } } },
  })
  await $.tool.register({
    name: shortName(TOOL.commitFixup),
    description: '直しを新しいコミットにせず、未 push のコミットへ入れる。push 済み・間にマージコミットがある・後のコミットも同じファイルを触っているときは何もせず理由を返す。',
    inputSchema: {
      type: 'object',
      required: ['target', 'paths'],
      properties: { target: { type: 'string', description: '直す先のコミット' }, paths: { ...STRINGS, description: '直しのファイル' } },
    },
  })
  await $.tool.register({
    name: shortName(TOOL.ownerNotify),
    description: '無人実行で、PR・仕様から決められず人の判断が要る質問を、持ち主へ Orca の bot のチャットで知らせる。ツール・hook・ジョブがうまく動かなかっただけのことは知らせるな。知らせたら返信せずに止まれ。',
    inputSchema: {
      type: 'object',
      required: ['subject', 'body'],
      properties: {
        subject: { type: 'string', description: '持ち主に決めてほしいことを1行で' },
        body: { type: 'string', description: '持ち主が返す選択肢を1〜2行と、PR の URL。経緯・確かめたこと・投稿するつもりの本文は書くな' },
      },
    },
  })
}

async function root($: EngineInterface): Promise<string> {
  const cwd = await $.session.cwd()
  return (await worktreeRoot($, cwd)) ?? cwd
}

/** 裏で CI を待っている PR。同じ PR を2本待つと同じ知らせが2回届くので、待っている間は始め直さない。 */
const waitingCi = new Set<number>()

const retryWait = (pr: number) => `マージせず mcp__nt-developer__ci_wait（pr: ${pr}）で待ち直せ。`

/** CI を待ち、マージ前の手順と一緒に Claude へ届ける。CI が無ければ待たずに返し、無人の実行では届け先が無いので待ってから返す。 */
async function waitAndDeliver($: EngineInterface, dir: string, pr: number): Promise<string> {
  if (await hasNoCi($, dir, pr)) return ciGuide(pr, { result: 'NoChecks', pendingStatuses: [] }, await isAwaitingApproval($, dir, pr))
  if (await $.env.get('NT_UNATTENDED')) return ciGuide(pr, await waitForCi($, dir, pr), await isAwaitingApproval($, dir, pr))
  if (waitingCi.has(pr)) return `PR #${pr} の CI はもう裏で待っている。結果は次の入力で届く。届くまでマージするな。`
  waitingCi.add(pr)
  $.clock.after(1, async () => {
    try {
      const guide = ciGuide(pr, await waitForCi($, dir, pr), await isAwaitingApproval($, dir, pr))
      waitingCi.delete(pr)
      await submitOrHold($, guide)
    } catch (error) {
      waitingCi.delete(pr)
      void toast($, `PR #${pr} の CI 待ちの結果を届けられなかった: ${String(error)}`)
      await submitOrHold($, `PR #${pr} の CI 待ちが途中で失敗した（${String(error)}）。${retryWait(pr)}`).catch(() => undefined)
    }
  })

  return `PR #${pr} の CI を裏で待ち始めた。結果は次の入力で届く。届くまでマージするな。結果が届かないまま次の入力が来たら \`gh pr checks ${pr}\` を見て、全部終わっていれば${retryWait(pr)}まだ走っていれば待ち直さずに待て。`
}

/** Draft で作った PR を受け取った Claude がやること。 */
const DRAFT_GUIDE = '本文は pr skill の references/body.md に従って Draft の間も書き足せ。実装が終わったら push し、gh pr ready で Ready にしてから mcp__nt-developer__ci_wait で CI を待て。'

async function create($: EngineInterface, input: CreateInput, agentId: string | undefined): Promise<string> {
  const dir = await root($)
  const { pr, message } = await createPr($, dir, input, agentId)
  if (pr === undefined) return message
  if (input.draft === true) return `${message}\n${DRAFT_GUIDE}`

  return `${message}\n${await waitAndDeliver($, dir, pr)}`
}

export const register: Register = on => {
  on('tool.call', { tool: TOOL.prepare }, async ($, e) => ({ result: JSON.stringify(await preparePr($, await root($), e as unknown as PrepareInput, e.agentId)) }))
  on('tool.call', { tool: TOOL.create }, async ($, e) => ({ result: await create($, e as unknown as CreateInput, e.agentId) }))
  on('tool.call', { tool: TOOL.captures }, async ($, e) => ({ result: await postCaptures($, await root($), e as unknown as CapturesInput, e.agentId) }))
  on('tool.call', { tool: TOOL.ciWait }, async ($, e) => ({ result: await waitAndDeliver($, await root($), Number(e.pr)) }))
  on('tool.call', { tool: TOOL.ownerNotify }, async ($, e) => {
    const { subject = '', body = '' } = e as { subject?: string; body?: string }
    const failed = await notifyBot($, subject, body)

    return failed === '' ? { result: '持ち主に知らせた。返信せずに止まれ' } : { result: failed, isError: true }
  })
  on('tool.call', { tool: TOOL.commitFixup }, async ($, e) => ({ result: await commitFixup($, await root($), e as unknown as FixupInput, e.agentId) }))
  on('tool.call', { tool: TOOL.baseSync }, async ($, e) => ({ result: (await syncBase($, await root($), (e as { base?: string }).base)).message }))
}
