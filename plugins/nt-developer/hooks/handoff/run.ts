import type { EngineInterface } from 'claude-code'
import { orcaAgentDenial } from '../guard-bash/git-rules'
import { shellQuote } from '../shell/command'
import { WAITING } from '../shell/goal'
import { notifyBot } from '../shell/notify-bot'
import { agentLaunched, orcaJson } from '../shell/orca'
import { git, pause, run } from '../shell/process'
import { localConfig, mainRoot, worktreeRoot } from '../shell/repo'
import { stripQuoted } from '../shell/strip'
import { parseArgs } from '../shell/worktree-args'

export type HandoffSkill = 'plan' | 'implement'

export type HandoffArgs = {
  skill: HandoffSkill
  /** Issue の URL。Issue がまだ無い plan はユーザーの依頼の要点。 */
  target: string
  cwd: string
  /** 起動先のワークツリー。省くと今のワークツリー。 */
  worktree?: string
  /** 自分のタブを閉じる。 */
  closeSelf?: boolean
  /** 新しいワークツリーを作って起動する（計画用の子カード）。 */
  newWorktree?: { issue?: number; label?: string }
}

const EXTRA: Record<HandoffSkill, string> = {
  plan: '最初に目的と成功条件を確かめてから対象のコードを調べ、ゴールの達成が左右される分岐だけをユーザーに1問ずつ確認しろ。計画の確定にはユーザーの承認を取れ',
  implement: '計画は対象に全部書いてある。実装着手は既に承認されている',
}

const STOPPED =
  '最後の応答で、マージを止める理由を報告して判断を求めた・skill が求めるユーザーの承認を待っている・deep-review の結果を待っている・検査で止まった、のどれかを書いて止まったときは、PR が無く未完の項目が残っていても条件を満たしたとする'

/** 引き継いだ Claude に送る /goal の条件。reviewer を付けないリポジトリはマージ後の deploy-watch まで、それ以外は PR の作成までを書く。どちらも最初の結果待ちか承認待ちで満たされて外れる。 */
async function handoffGoal($: EngineInterface, skill: HandoffSkill, cwd: string): Promise<string | undefined> {
  if (skill !== 'implement') return undefined
  if ((await localConfig($, cwd)).pr?.noReviewer === true) {
    return `PR をマージし、計画の「検証・完了条件」に残っていた未完の項目を deploy-watch で全部消化した（deploy が無いリポジトリでは plan skill の「書き方」節の基準に合わせ直して確かめ、未完が無ければワークツリーを畳んだ）。${STOPPED}。reviewer の Approve を待つと報告して止まったとき、デプロイの失敗や判断が要る点をユーザーに報告したときも満たしたとする。${WAITING}`
  }
  return `PR を作成した。${STOPPED}。${WAITING}`
}

const HEAD = 'まず Skill ツールで `nt-developer:'
/** 引き継ぎ文の1行目に当たる。 */
export const HANDOFF_HEAD = new RegExp(`^${HEAD}`)
const GOAL_LINE = '- 完了条件: '

/** 引き継ぎ文。1行目は書き換えるな（--agent 付きの orca worktree create の確認が、計画用の子カードをこの1行目で見分ける）。goal は受け取った側の mod が /goal に張る（handoffGoalOf）。 */
export function handoffPrompt(skill: HandoffSkill, target: string, goal?: string): string {
  return [
    `${HEAD}${skill}\` を起動しろ。対象は ${target} だ。`,
    '',
    '- **お前は Orca が用意したワークツリー（または本体のチェックアウト）の中で動いている。** 今いるディレクトリでそのまま作業しろ。自分で `orca worktree create` も `git worktree add` も `gh issue develop` も叩くな',
    `- ${EXTRA[skill]}`,
    '- リポジトリ側の検査（テスト・skill の検査・バージョンの上げ忘れ）で止まったら、迂回せずに中身を直せ',
    ...(goal === undefined ? [] : [`${GOAL_LINE}${goal}`]),
  ].join('\n')
}

/** handoffPrompt で作った引き継ぎ文なら、その完了条件。 */
export function handoffGoalOf(text: string): string | undefined {
  if (!HANDOFF_HEAD.test(text)) return undefined
  return text
    .split('\n')
    .find(line => line.startsWith(GOAL_LINE))
    ?.slice(GOAL_LINE.length)
}

/** 工程を同じセッションで続けるリポジトリか（CLAUDE.md に一気通貫と明記、または本体の claude.local.json の skipConfirm.sessionSplit）。 */
export async function isOneSession($: EngineInterface, cwd: string): Promise<boolean> {
  if ((await localConfig($, cwd)).skipConfirm?.sessionSplit === true) return true
  const root = (await worktreeRoot($, cwd)) ?? (await mainRoot($, cwd))
  if (root === undefined) return false
  const claudeMd = await $.fs.read(`${root}/CLAUDE.md`).catch(() => '')
  return /1セッションで通せ|一気通貫で進めろ/.test(claudeMd)
}

function parsed(stdout: string): Record<string, unknown> {
  try {
    return (JSON.parse(stdout) as { result?: Record<string, unknown> }).result ?? {}
  } catch {
    return {}
  }
}

async function launchAgent($: EngineInterface, worktree: string, prompt: string): Promise<{ ok: true; handle: string } | { ok: false; output: string }> {
  const result = await run($, ['orca', 'agent', 'launch', '--agent', 'claude', '--worktree', `path:${worktree}`, '--prompt', prompt, '--json'])
  const launch = parsed(result.stdout)
  if (!agentLaunched(launch)) return { ok: false, output: `${result.stdout}${result.stderr}` }

  return { ok: true, handle: launch.outcome.handle }
}

const POLL_SEC = 5
/** セットアップのタブで runner が走り出すまで待つ上限。 */
const SETUP_START_SEC = 120
const SETUP_LIMIT_SEC = 60 * 60
const EXIT_READ_SEC = 30
const SETUP_EXIT = '__NK_SETUP_EXIT__:'

/** Orca がワークツリーに書いたセットアップの runner。無ければセットアップは走らない。 */
async function setupRunner($: EngineInterface, path: string): Promise<string | undefined> {
  const r = await git($, path, ['rev-parse', '--path-format=absolute', '--git-path', 'orca/setup-runner.sh'])
  const runner = r.stdout.trim()
  if (!r.ok || runner === '') return undefined

  return (await $.fs.exists(runner).catch(() => false)) ? runner : undefined
}

type TerminalRead = { tail?: unknown; oldestCursor?: unknown }

async function readTerminal($: EngineInterface, handle: string, args: readonly string[] = []): Promise<TerminalRead> {
  const { result } = await orcaJson($, ['terminal', 'read', '--terminal', handle, ...args])

  return (result as { terminal?: TerminalRead } | undefined)?.terminal ?? {}
}

const joined = (read: TerminalRead) => (Array.isArray(read.tail) ? read.tail.join('\n') : '')

async function terminalTail($: EngineInterface, handle: string): Promise<string> {
  return joined(await readTerminal($, handle))
}

/** 残っている出力の先頭から読む。tail は最後の120行だけなので、出力の多いセットアップでは打った行が流れる。 */
async function terminalHead($: EngineInterface, handle: string): Promise<string> {
  const latest = await readTerminal($, handle)
  if (typeof latest.oldestCursor !== 'number') return joined(latest)

  return joined(await readTerminal($, handle, ['--cursor', String(latest.oldestCursor), '--limit', '200']))
}

/** runner を打ったタブ。 */
async function setupTerminal($: EngineInterface, path: string, runner: string): Promise<string | undefined> {
  const { result } = await orcaJson($, ['terminal', 'list', '--worktree', `path:${path}`])
  const terminals = (result as { terminals?: { handle?: string }[] } | undefined)?.terminals ?? []
  for (const { handle } of terminals) {
    if (handle !== undefined && (await terminalHead($, handle)).includes(runner)) return handle
  }

  return undefined
}

/** runner がタブに打たれるまで待ち、そのタブを返す。 */
async function awaitSetupTerminal($: EngineInterface, path: string, runner: string): Promise<string | undefined> {
  for (let waited = 0; waited < SETUP_START_SEC; waited += POLL_SEC) {
    const handle = await setupTerminal($, path, runner)
    if (handle !== undefined) return handle
    await pause($, POLL_SEC)
  }

  return setupTerminal($, path, runner)
}

async function isRunning($: EngineInterface, runner: string): Promise<boolean> {
  return (await run($, ['pgrep', '-f', runner])).ok
}

/**
 * Orca が走らせたセットアップの終わりを待つ。成功したかセットアップが無ければ undefined、それ以外は起動しない理由を返す。
 *
 * --agent 無しの作成では Orca が完了の印を出さないので、runner のプロセスが消えるのを待ち、タブに残る対話シェルに `$?` を出させて終了コードを読む。
 */
async function waitForSetup($: EngineInterface, path: string): Promise<string | undefined> {
  const runner = await setupRunner($, path)
  if (runner === undefined) return undefined

  const handle = await awaitSetupTerminal($, path, runner)
  if (handle === undefined) return 'セットアップのタブを見つけられなかった'

  for (let waited = 0; await isRunning($, runner); waited += POLL_SEC) {
    if (waited >= SETUP_LIMIT_SEC) return `セットアップが ${SETUP_LIMIT_SEC / 60} 分で終わらなかった（タブ: ${handle}）`
    await pause($, POLL_SEC)
  }

  await orcaJson($, ['terminal', 'send', '--terminal', handle, '--text', `printf '\\n${SETUP_EXIT}%s\\n' "$?"`, '--enter'])
  const exit = new RegExp(`${SETUP_EXIT}(\\d+)`)
  for (let waited = 0; waited <= EXIT_READ_SEC; waited += 1) {
    const code = exit.exec(await terminalTail($, handle))?.[1]
    if (code !== undefined) return code === '0' ? undefined : `セットアップが終了コード ${code} で失敗した（タブ: ${handle}）`
    await pause($, 1)
  }

  return `セットアップの終了コードを読めなかった（タブ: ${handle}）`
}

/** Orca のリポジトリの設定か orca.yaml が、セットアップを待ってから起動する決まりか。 */
async function waitsForSetup($: EngineInterface, path: string, repoId: string | undefined): Promise<boolean> {
  const yaml = await $.fs.read(`${path}/orca.yaml`).catch(() => '')
  if (/^setupAgentStartupPolicy:\s*['"]?wait-for-setup/m.test(yaml)) return true
  if (repoId === undefined) return false

  const { result } = await orcaJson($, ['repo', 'show', '--repo', `id:${repoId}`])
  const policy = (result as { repo?: { hookSettings?: { setupAgentStartupPolicy?: string } } } | undefined)?.repo?.hookSettings?.setupAgentStartupPolicy

  return policy === 'wait-for-setup'
}

/** セットアップを待って Claude を起動する。呼び出し元を待たせないよう後ろで走らせ、起動できなければ持ち主に知らせる。 */
async function launchAfterSetup($: EngineInterface, path: string, prompt: string): Promise<void> {
  const setup = await waitForSetup($, path)
  const launch = setup === undefined ? await launchAgent($, path, prompt) : undefined
  if (launch?.ok === true) return

  const reason = setup ?? `Claude を起動できなかった。出力:\n${launch?.ok === false ? launch.output : ''}`
  await notifyBot($, 'handoff の Claude を起動しなかった', `場所: ${path}\n理由: ${reason}`).catch(() => undefined)
}

/**
 * 次の工程の Claude を Orca の Chat/CLI の設定どおりに新しいタブ（newWorktree なら新しいワークツリー）で起動する。closeSelf なら自分のタブを結果を返した後に閉じる。
 *
 * 一気通貫のリポジトリでは起動せず、同じセッションで進めるよう返す。
 */
export async function startHandoff($: EngineInterface, args: HandoffArgs): Promise<{ ok: boolean; message: string }> {
  if (args.newWorktree === undefined && (await isOneSession($, args.cwd))) {
    return { ok: false, message: 'このリポジトリは工程を同じセッションで進める運用だ。引き継がず、このセッションで次の工程へ進め' }
  }
  const prompt = handoffPrompt(args.skill, args.target, await handoffGoal($, args.skill, args.cwd))

  if (args.newWorktree !== undefined) {
    // プロジェクトの mod が worktree_args の入力を書き換えられるよう、関数を直接呼ばずツールとして呼ぶ。
    const wt = await $.tool.call({ tool: 'mcp__nt-developer__worktree_args', ...args.newWorktree } as never)
    if (wt.deny !== undefined) return { ok: false, message: wt.deny }
    const create = ['orca', 'worktree', 'create', ...parseArgs(String(wt.result))]
    // 確認は、作って Claude を起動するまでを1回の操作として当てる。
    const command = [...create, '--agent', 'claude', '--prompt', prompt].map(a => (/^[A-Za-z0-9_./:=@#-]+$/.test(a) ? a : shellQuote(a))).join(' ')
    const refused = await orcaAgentDenial($, { command, stripped: stripQuoted(command), cwd: args.cwd })
    if (refused !== undefined) return { ok: false, message: refused }

    // --agent を付けると、Orca はチャットの起動でセットアップを60秒しか待たないので、作ってから自分で待つ。
    const created = await run($, [...create, '--json'])
    const worktree = parsed(created.stdout).worktree as { path?: string; repoId?: string } | undefined
    const path = worktree?.path
    if (path === undefined) return { ok: false, message: `ワークツリーを作れなかった。出力:\n${created.stdout}${created.stderr}` }

    if (await waitsForSetup($, path, worktree?.repoId)) {
      void launchAfterSetup($, path, prompt)

      return { ok: true, message: `ワークツリーを作った: ${path}\nセットアップが終わってから ${args.skill} の Claude を起動する。起動できなければ持ち主に知らせる` }
    }

    const launch = await launchAgent($, path, prompt)
    if (!launch.ok) return { ok: false, message: `ワークツリーは作ったが、Claude を起動できなかった: ${path}\n出力:\n${launch.output}` }

    return { ok: true, message: `ワークツリーを作って ${args.skill} を起動させた: ${path}` }
  }

  const worktree = args.worktree ?? (await worktreeRoot($, args.cwd))
  if (worktree === undefined) return { ok: false, message: '起動先のワークツリーを決められない。worktree で渡せ' }
  const launch = await launchAgent($, worktree, prompt)
  if (!launch.ok) return { ok: false, message: `Claude を起動できなかった。自分のタブは閉じない。出力:\n${launch.output}` }
  const notes = [`引き継いだ: ${launch.handle}（${worktree}）`]
  const self = await $.env.get('ORCA_TERMINAL_HANDLE')
  if (args.closeSelf === true && self) {
    $.clock.after(1, () => void run($, ['orca', 'terminal', 'close', '--terminal', self, '--tab', '--json']))
    notes.push('このタブは閉じる。これ以上の操作はするな')
  } else {
    notes.push(`${args.skill} の作業はこのタブで続けるな`)
  }
  return { ok: true, message: notes.join('\n') }
}
