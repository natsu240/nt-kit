import type { EngineInterface, Register } from 'claude-code'
import { git } from '../shell/process'
import { isSkillNamed } from '../shell/records'
import { advanceIssueStatus } from '../shell/issue-status'
import { findPlan, isMainCheckout, localConfig, readPlan } from '../shell/repo'
import { describeStatus, lintPlan, planStatus, touchedPaths } from './body'
import { planConfirm, type ConfirmInput } from './confirm'
import { setupIssue, type IssueSetupInput } from './issue'
import { planLabel, recordNoScreenCapture, resolvePlan, updatePlan, type UpdateInput } from './plan'
import { searchPastPlans, type SearchInput } from './search'

const TOOL = {
  status: 'mcp__nt-developer__plan_status',
  update: 'mcp__nt-developer__plan_update',
  issueSetup: 'mcp__nt-developer__issue_setup',
  lint: 'mcp__nt-developer__plan_lint',
  search: 'mcp__nt-developer__plan_search',
  confirm: 'mcp__nt-developer__plan_confirm',
} as const

const shortName = (full: string) => full.split('__').at(-1) ?? full

/** 状態を差し込む skill。 */
const STATEFUL_SKILLS = ['plan', 'implement', 'review', 'commit', 'pr', 'deploy-watch'] as const

const TARGET = { type: ['string', 'number'], description: 'Issue の番号。省くと今の作業の計画' } as const
const STRINGS = { type: 'array', items: { type: 'string' } } as const

export async function startPlanTools($: EngineInterface): Promise<void> {
  await $.tool.register({
    name: shortName(TOOL.status),
    description: '計画の進み具合（実装ステップ・触るファイル・検証・完了条件の残り）と承認の記録（確認テスト・計画書レビュー・画面テスト）を返す。',
    inputSchema: { type: 'object', properties: { target: TARGET } },
  })
  await $.tool.register({
    name: shortName(TOOL.update),
    description:
      '計画（Issue の description）に変える箇所だけを当てて書き戻す。チェックを付ける・外す、節の本文を差し替える・末尾に足す、見出しの名前を変える。新しく書くときと全面的に書き直すときは body に plan-template の形の全文を渡す（Issue へは Claude の作業記録を HTML コメントにして書く）。',
    inputSchema: {
      type: 'object',
      properties: {
        target: TARGET,
        check: { ...STRINGS, description: 'この文字列を含むチェックボックスの行を - [x] にする' },
        uncheck: { ...STRINGS, description: 'この文字列を含むチェックボックスの行を - [ ] に戻す' },
        sections: { type: 'array', items: { type: 'object', required: ['heading', 'body'], properties: { heading: { type: 'string' }, body: { type: 'string' } } } },
        append: { type: 'array', items: { type: 'object', required: ['heading', 'text'], properties: { heading: { type: 'string' }, text: { type: 'string' } } } },
        rename: { type: 'array', items: { type: 'object', required: ['from', 'to'], properties: { from: { type: 'string' }, to: { type: 'string' } } } },
        body: { type: 'string', description: 'plan-template の形の計画の全文' },
        attach: { ...STRINGS, description: "Issue に添付する画像（'<パス>#<説明>'）。本文の ![説明](<パス>) と同じパスにしろ" },
      },
    },
  })
  await $.tool.register({
    name: shortName(TOOL.issueSetup),
    description: 'Issue の空の assignee・label・Start date を埋め、type と fields（Priority・Effort・Target date 等）と Relates to を設定する。付いている値は変えない。まだ決まっていない Type とフィールドを返す。',
    inputSchema: {
      type: 'object',
      required: ['number'],
      properties: {
        number: { type: 'number' },
        paths: { ...STRINGS, description: '触るファイル。label の推定に使う' },
        type: { type: 'string' },
        fields: { type: 'object', additionalProperties: { type: 'string' }, description: 'フィールド名から値（選択肢の名前か YYYY-MM-DD）' },
        relates_to: { type: 'array', items: { type: 'number' }, description: 'Relates to を張る Issue の番号' },
      },
    },
  })
  await $.tool.register({
    name: shortName(TOOL.lint),
    description: '計画書レビューの観点のうち機械で見られるもの（「変わること」か「ゴール」の節の有無・「Claude が決めたこと」節と決めたこと表の行数の食い違い・取り残された注記・決めたことの未確定・完了条件のコマンドや数字・中身の無い節・触るファイルの実在）を検査する。',
    inputSchema: { type: 'object', properties: { target: TARGET } },
  })
  await $.tool.register({
    name: shortName(TOOL.confirm),
    description:
      '計画の確定を聞く。背景・変わること・確かめてほしいこと・URL を全文で確定のダイアログに出し（Orca の worker ではダイアログの代わりに coordinator へ question で送って返事を待ち）、確定するか直してほしいかをユーザーに聞いて答えを返す。計画の確定はこのツールで聞け。承認の範囲は出した項目と URL の計画全体なので、作業の分け方・スコープを変えるときだけ聞き直せ。',
    inputSchema: {
      type: 'object',
      required: ['background', 'changes', 'url'],
      properties: {
        background: { type: 'string', description: '計画の「背景」節の全文' },
        changes: { type: 'string', description: '計画の「変わること」節の全文' },
        checks: { ...STRINGS, description: '確かめてほしいこと。1項目ずつ一言で書き、理由は判断に要るときだけ1行添えろ。外部へ書く文面・変更後の文面は要約せず全文で入れろ' },
        url: { type: 'string', description: 'Issue の URL' },
      },
    },
  })
  await $.tool.register({
    name: shortName(TOOL.search),
    description: '過去の実装計画を GitHub Issue（閉じたものも）から探す。言葉が違っても意味の近いものを拾う。repos・owners を省くとカレントのリポジトリの Issue を見る。',
    inputSchema: {
      type: 'object',
      required: ['keywords'],
      properties: { keywords: STRINGS, repos: { ...STRINGS, description: 'owner/repo' }, owners: STRINGS },
    },
  })
}

async function status($: EngineInterface, target: string | number | undefined, fillScreenCapture = false): Promise<string> {
  const plan = await resolvePlan($, target)
  if (plan === undefined) return '計画を特定できなかった（ブランチ名・git 設定 branch.<名前>.issue・ブランチの PR のどれからも Issue を引けない）'
  const body = await readPlan($, plan)
  if (body === undefined) return `${planLabel(plan)} を読めなかった`
  const current = fillScreenCapture ? await recordNoScreenCapture($, plan, body) : body
  return `${planLabel(plan)}\n${describeStatus(planStatus(current))}`
}

async function lint($: EngineInterface, target: string | number | undefined): Promise<string> {
  const plan = await resolvePlan($, target)
  const body = plan === undefined ? undefined : await readPlan($, plan)
  if (plan === undefined || body === undefined) return '計画を特定できなかった'
  const missing: string[] = []
  for (const p of touchedPaths(body)) {
    const path = p.startsWith('/') ? p : `${plan.root}/${p.replace(/\/$/, '')}`
    if (!(await $.fs.exists(path))) missing.push(p)
  }
  const findings = lintPlan(body, missing)
  return findings.length === 0 ? '機械で見られる観点に問題は無かった。残りの観点は references/plan-review.md で見ろ' : findings.map(f => `- ${f}`).join('\n')
}

/** 計画と手元の変更から、今の skill の代わりに進むべき skill。今の skill のままでよければ undefined。 */
export function nextSkill(skill: string, steps: { open: number } | undefined, hasPlan: boolean, dirty: boolean): string | undefined {
  if (!hasPlan) return skill === 'plan' ? undefined : 'plan'
  if (steps !== undefined && steps.open > 0) return skill === 'implement' || (skill === 'review' && dirty) ? undefined : 'implement'
  if (dirty) return skill === 'review' ? undefined : 'review'

  return undefined
}

async function nextSkillLine($: EngineInterface, skill: string, cwd: string): Promise<string> {
  if (!['plan', 'implement', 'review'].includes(skill)) return ''
  const plan = await resolvePlan($, undefined)
  const body = plan === undefined ? undefined : await readPlan($, plan)
  const dirty = (await git($, cwd, ['status', '--porcelain'])).stdout.trim() !== ''
  const next = nextSkill(skill, body === undefined ? undefined : planStatus(body).steps, body !== undefined, dirty)
  if (next === undefined) return ''
  const how = next === 'review' && skill === 'implement' ? 'このセッションのまま Skill ツールで nt-developer:review を起動しろ' : `/nt-developer:${next} を案内して止まれ`

  return `- 次の skill: ${next}（${how}）\n`
}

function deployLine(deploy: unknown): string {
  return deploy === undefined ? '無い。推測でコマンドを組まず、ユーザーに聞いて deploy へ書き足すことを提案しろ' : JSON.stringify(deploy)
}

/** skill の起動の結果に足す、今の状態。他のプラグインが窓口に足した行も入れる。 */
async function skillState($: EngineInterface, skill: string): Promise<string> {
  const cwd = await $.session.cwd()
  const place = (await isMainCheckout($, cwd)) ? '本体のチェックアウト' : 'ワークツリーか git 管理外'
  const planLines = (await $.nkDeveloper.skillState({ skill })).map(l => `${l}\n`).join('')
  const deploy = skill === 'deploy-watch' ? `- デプロイの設定（本体の claude.local.json の deploy）: ${deployLine((await localConfig($, cwd)).deploy)}\n` : ''

  const next = await nextSkillLine($, skill, cwd).catch(() => '')

  return `今の状態（mod が調べた）:\n- 場所: ${place}（${cwd}）\n${next}${deploy}${planLines}${await status($, undefined, true)}`
}

/** ワークツリーの中で Issue の計画の実装を始めたら、Issue の状態を実装中へ進める。 */
async function markStarted($: EngineInterface): Promise<void> {
  const cwd = await $.session.cwd()
  if (await isMainCheckout($, cwd)) return
  const plan = await findPlan($, cwd)
  if (plan?.kind === 'issue') await advanceIssueStatus($, plan.root, plan.number, 'started')
}

export const register: Register = on => {
  on('tool.call', { tool: TOOL.status }, async ($, e) => ({ result: await status($, (e as { target?: string }).target) }))
  on('tool.call', { tool: TOOL.update }, async ($, e) => ({ result: await updatePlan($, e as unknown as UpdateInput, e.agentId) }))
  on('tool.call', { tool: TOOL.issueSetup }, async ($, e) => ({ result: await setupIssue($, await $.session.cwd(), e as unknown as IssueSetupInput) }))
  on('tool.call', { tool: TOOL.lint }, async ($, e) => ({ result: await lint($, (e as { target?: string }).target) }))
  on('tool.call', { tool: TOOL.search }, async ($, e) => ({ result: await searchPastPlans($, e as unknown as SearchInput) }))
  on('tool.call', { tool: TOOL.confirm }, async ($, e) => ({ result: await planConfirm($, e as unknown as ConfirmInput) }))

  on('tool.call', { tool: 'Skill' }, async ($, e, next) => {
    const result = await next(e)
    if (result.deny !== undefined || result.isError === true || !isSkillNamed(e.skill, STATEFUL_SKILLS)) return result
    if (isSkillNamed(e.skill, ['implement'])) await markStarted($)
    return { ...result, context: [...(result.context ?? []), await skillState($, String(e.skill).split(':').at(-1) ?? '')] }
  }).catch(($, e, next) => next(e))
}
