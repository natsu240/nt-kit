import type { EngineInterface, Register } from 'claude-code'
import { worktreeRoot } from '../shell/repo'
import { ciGuide, isAwaitingApproval, waitForCi } from './ci'
import { createPr, type CreateInput } from './create'
import { syncBase } from './base-sync'
import { mergePr, type MergeInput } from './merge'
import { commitFixup, type FixupInput } from './fixup'
import { preparePr, type PrepareInput } from './prepare'
import { toast } from '../shell/chat-ui'
import { notifyBot } from '../shell/notify-bot'

const TOOL = {
  prepare: 'mcp__nt-developer__pr_prepare',
  create: 'mcp__nt-developer__pr_create',
  merge: 'mcp__nt-developer__pr_merge',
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
    description: 'PR を作る・編集する前の判定（mode・base の候補・遅れ・label・環境変数・チケット ID・Issue・計画・統合 PR か）を返す。作るときは base から遅れていれば取り込み、編集するときは無い assignee・label を足す。',
    inputSchema: {
      type: 'object',
      properties: {
        pr: { type: 'number' },
        base: { type: 'string' },
        head: { type: 'string' },
        linear_id: { type: 'string' },
        labels: { ...STRINGS, description: '編集で足す label。省くと推定した label' },
        edit_approved: { type: 'boolean', description: '他人の PR の編集をユーザーが承認した' },
      },
    },
  })
  await $.tool.register({
    name: shortName(TOOL.create),
    description:
      'push して PR を作り（担当者は自分）、Issue を紐付け、計画をレビュー中へ移す。draft でなければ CI を裏で待ち、結果とマージ前の手順を次の入力で届ける。',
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
        linear_id: { type: 'string', description: 'タイトルに無ければ先頭に [<ID>] を付ける' },
      },
    },
  })
  await $.tool.register({
    name: shortName(TOOL.merge),
    description: 'PR をマージコミット方式でマージし、計画を完了へ移し、後始末と deploy-watch を起動するか畳むかの判定を裏で進める（結果は次の入力で届く）。',
    inputSchema: {
      type: 'object',
      required: ['pr'],
      properties: {
        pr: { type: 'number', description: '作業中のリポジトリの PR' },
        delete_branch: { type: 'boolean' },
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
    description: '無人実行で、PR・仕様から決められず人の判断が要る質問を、持ち主へ Orca の bot から Slack の DM で知らせる。知らせたら返信せずに止まれ。',
    inputSchema: {
      type: 'object',
      required: ['subject', 'body'],
      properties: { subject: { type: 'string', description: '1行の件名' }, body: { type: 'string', description: 'PR の URL・聞かれたこと・決められない理由' } },
    },
  })
}

async function root($: EngineInterface): Promise<string> {
  const cwd = await $.session.cwd()
  return (await worktreeRoot($, cwd)) ?? cwd
}

const retryWait = (pr: number) => `マージせず mcp__nt-developer__ci_wait（pr: ${pr}）で待ち直せ。`

/** CI を待ち、マージ前の手順と一緒に Claude へ届ける。無人の実行では届け先が無いので、待ってから返す。 */
async function waitAndDeliver($: EngineInterface, dir: string, pr: number): Promise<string> {
  if (await $.env.get('NT_UNATTENDED')) return ciGuide(pr, await waitForCi($, dir, pr), await isAwaitingApproval($, dir, pr))
  $.clock.after(1, async () => {
    try {
      await $.prompt.submit({ text: ciGuide(pr, await waitForCi($, dir, pr), await isAwaitingApproval($, dir, pr)) })
    } catch (error) {
      void toast($, `PR #${pr} の CI 待ちの結果を届けられなかった: ${String(error)}`)
      await $.prompt.submit({ text: `PR #${pr} の CI 待ちが途中で失敗した（${String(error)}）。${retryWait(pr)}` }).catch(() => undefined)
    }
  })
  return `PR #${pr} の CI を裏で待ち始めた。結果は次の入力で届く。届くまでマージするな。結果が届かないまま次の入力が来たら \`gh pr checks ${pr}\` を見て、全部終わっていれば${retryWait(pr)}まだ走っていれば待ち直さずに待て。`
}

async function create($: EngineInterface, input: CreateInput, agentId: string | undefined): Promise<string> {
  const dir = await root($)
  const { pr, message } = await createPr($, dir, input, agentId)
  if (pr === undefined || input.draft === true) return message
  return `${message}\n${await waitAndDeliver($, dir, pr)}`
}

export const register: Register = on => {
  on('tool.call', { tool: TOOL.prepare }, async ($, e) => ({ result: JSON.stringify(await preparePr($, await root($), e as unknown as PrepareInput, e.agentId)) }))
  on('tool.call', { tool: TOOL.create }, async ($, e) => ({ result: await create($, e as unknown as CreateInput, e.agentId) }))
  on('tool.call', { tool: TOOL.merge }, async ($, e) => {
    const { ok, message } = await mergePr($, e as unknown as MergeInput)
    return ok ? { result: message } : { isError: true, result: message }
  })
  on('tool.call', { tool: TOOL.ciWait }, async ($, e) => ({ result: await waitAndDeliver($, await root($), Number(e.pr)) }))
  on('tool.call', { tool: TOOL.ownerNotify }, async ($, e) => {
    const { subject = '', body = '' } = e as { subject?: string; body?: string }
    const failed = await notifyBot($, subject, body)

    return failed === '' ? { result: '持ち主に知らせた。返信せずに止まれ' } : { result: failed, isError: true }
  })
  on('tool.call', { tool: TOOL.commitFixup }, async ($, e) => ({ result: await commitFixup($, await root($), e as unknown as FixupInput, e.agentId) }))
  on('tool.call', { tool: TOOL.baseSync }, async ($, e) => ({ result: (await syncBase($, await root($), (e as { base?: string }).base)).message }))
}
