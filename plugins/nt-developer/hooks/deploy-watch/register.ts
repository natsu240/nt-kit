import type { EngineInterface, Register } from 'claude-code'
import { isAwsSessionExpired, startAwsLogin } from '../shell/aws-login'
import { submitOrHold } from '../shell/deliver'
import { gh, pause, run } from '../shell/process'
import { worktreeRoot } from '../shell/repo'

const TOOL = 'mcp__nt-developer__deploy_watch'
const shortName = (full: string) => full.split('__').at(-1) ?? full

type WatchInput =
  | { pr?: number; kind?: 'actions'; workflow?: string; limit_sec?: number }
  | { pr?: number; kind?: 'codepipeline'; profile?: string; pipeline?: string; max_tries?: number }

/** 実行が現れるまで探す回数と間隔。 */
const FIND_TRIES = 20
const INTERVAL_SEC = 30

export async function startDeployWatch($: EngineInterface): Promise<void> {
  await $.tool.register({
    name: shortName(TOOL),
    description:
      'マージした PR のマージコミットのデプロイ（GitHub Actions の run か CodePipeline の実行）を待つ。すぐ返り、result（Succeeded・Failed・Stopped・Superseded・Timeout・NoRun）は次の入力で届く。aws は読み取り系だけを、profile を明示して呼ぶ。',
    inputSchema: {
      type: 'object',
      required: ['pr', 'kind'],
      properties: {
        pr: { type: 'number' },
        kind: { type: 'string', enum: ['actions', 'codepipeline'] },
        workflow: { type: 'string', description: 'actions: ワークフローのファイル名' },
        limit_sec: { type: 'number', description: 'actions: 待つ上限の秒数' },
        profile: { type: 'string', description: 'codepipeline: AWS の profile' },
        pipeline: { type: 'string', description: 'codepipeline: パイプライン名' },
        max_tries: { type: 'number', description: 'codepipeline: 状態を見る回数の上限（30秒間隔）' },
      },
    },
  })
}

async function mergeCommit($: EngineInterface, root: string, pr: number): Promise<string | undefined> {
  const sha = (await gh($, root, ['pr', 'view', String(pr), '--json', 'mergeCommit', '--jq', '.mergeCommit.oid // empty'], 30_000)).stdout.trim()
  return sha === '' ? undefined : sha
}

async function watchActions($: EngineInterface, root: string, pr: number, workflow: string, limitSec: number): Promise<string> {
  const sha = await mergeCommit($, root, pr)
  if (sha === undefined) return `PR #${pr} のマージコミットを取れなかった（未マージか gh の失敗）`
  let runId = ''
  for (let i = 0; i < FIND_TRIES && runId === ''; i++) {
    runId = (await gh($, root, ['run', 'list', '--workflow', workflow, '-c', sha, '--limit', '1', '--json', 'databaseId', '--jq', '.[0].databaseId // empty'], 30_000)).stdout.trim()
    if (runId === '') await pause($, INTERVAL_SEC)
  }
  if (runId === '') return 'result=NoRun'
  // `$.process.run` は10分で打ち切るので、gh run watch で待たずに状態を見に行く。
  const deadline = (await $.clock.now()) + limitSec * 1000
  while ((await $.clock.now()) < deadline) {
    const state = (await gh($, root, ['run', 'view', runId, '--json', 'status,conclusion', '--jq', '.status + " " + .conclusion'], 30_000)).stdout.trim()
    const [status, conclusion] = state.split(' ')
    if (status === 'completed') return conclusion === 'success' ? 'result=Succeeded' : `result=Failed conclusion=${conclusion ?? ''} run=${runId}`
    await pause($, INTERVAL_SEC)
  }
  return `result=Timeout run=${runId}`
}

async function watchPipeline($: EngineInterface, root: string, pr: number, profile: string, pipeline: string, maxTries: number): Promise<string> {
  if (profile === '' || profile === 'default') return 'profile を明示しろ（default には認証情報が無い）'
  const sha = await mergeCommit($, root, pr)
  if (sha === undefined) return `PR #${pr} のマージコミットを取れなかった（未マージか gh の失敗）`
  const aws = (args: readonly string[]) => run($, ['aws', '--profile', profile, 'codepipeline', ...args], { timeoutMs: 60_000 })
  let execId = ''
  for (let i = 0; i < FIND_TRIES && execId === ''; i++) {
    // --max-items は --output text の末尾に NextToken 行を足すので --no-paginate を使う。
    const r = await aws(['list-pipeline-executions', '--pipeline-name', pipeline, '--no-paginate', '--query', `pipelineExecutionSummaries[?sourceRevisions[?revisionId=='${sha}']].pipelineExecutionId | [0]`, '--output', 'text'])
    if (isAwsSessionExpired(r.stderr)) return startAwsLogin($, profile)
    execId = r.stdout.trim() === 'None' ? '' : r.stdout.trim()
    if (execId === '') await pause($, INTERVAL_SEC)
  }
  if (execId === '') return 'result=NoRun'
  for (let i = 0; i < maxTries; i++) {
    const status = (await aws(['get-pipeline-execution', '--pipeline-name', pipeline, '--pipeline-execution-id', execId, '--query', 'pipelineExecution.status', '--output', 'text'])).stdout.trim()
    if (/^(Succeeded|Failed|Stopped|Superseded)$/.test(status)) return `result=${status} exec=${execId}`
    await pause($, INTERVAL_SEC)
  }
  return `result=Timeout exec=${execId}`
}

async function watch($: EngineInterface, input: WatchInput): Promise<string> {
  const cwd = await $.session.cwd()
  const root = (await worktreeRoot($, cwd)) ?? cwd
  if (input.pr === undefined) return 'pr を渡せ'
  if (input.kind === 'actions') {
    if (!input.workflow || !input.limit_sec) return 'actions には workflow と limit_sec を渡せ'
    return watchActions($, root, input.pr, input.workflow, input.limit_sec)
  }
  if (input.kind === 'codepipeline') {
    if (!input.profile || !input.pipeline || !input.max_tries) return 'codepipeline には profile・pipeline・max_tries を渡せ'
    return watchPipeline($, root, input.pr, input.profile, input.pipeline, input.max_tries)
  }
  return 'kind に actions か codepipeline を渡せ'
}

const AFTER = 'Succeeded なら PR の本文の「マージ後にやること」の残りを確かめ、`gh pr edit` で結果を書き戻せ。NoRun はデプロイが始まらなかったので報告して止まれ。Failed・Stopped は失敗したジョブ・ステージのエラー出力を読み、マージした変更が原因なら、直す内容を mcp__nt-developer__worktree_start に渡し、新しいワークツリーの会話で直す PR を作って CI が通ったらマージさせろ。原因がマージした変更の外なら、失敗したジョブ・ステージ名とエラー出力をそのまま載せて報告して止まれ。Timeout は失敗と分けて報告しろ。失敗・NoRun・Timeout のときに再実行・ロールバックをするな。'

export const register: Register = on => {
  on('tool.call', { tool: TOOL }, async ($, e) => {
    const input = e as unknown as WatchInput
    if (await $.env.get('NT_UNATTENDED')) return { result: `${await watch($, input)}\n${AFTER}` }
    $.clock.after(1, async () => {
      const result = await watch($, input)
      await submitOrHold($, `デプロイ監視の結果: ${result}\n${AFTER}`)
    })

    return { result: 'デプロイの監視を裏で始めた。結果は次の入力で届く。この監視の結果を待て。' }
  })
}
