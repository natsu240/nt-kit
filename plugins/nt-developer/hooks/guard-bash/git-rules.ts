import type { EngineInterface } from 'claude-code'
import { atCommandHead, GH_SUB, GIT_SUB, ghPrMergeNumber, GRAPHQL_MERGE, mergeCalls, quotedSimpleCommands, SP, words } from '../shell/command'
import { effectiveCwd } from '../shell/effective-cwd'
import { gitSubcommandWords } from '../shell/git-readonly'
import { GitCategory, gitCommandCategory } from '../shell/git-category'
import { isBranchCreateCommand } from '../shell/patterns'
import { mergeRefusal } from '../shell/pr-author'
import { gh, git } from '../shell/process'
import { bashCommands, calledSkills, isSkillNamed } from '../shell/records'
import { PLAN_SKILLS } from '../plan-gate/rules'
import { currentBranch, enforcedRepoName, isMainCheckout, localConfig, resolvePath } from '../shell/repo'
import { DB_CLIENT, TEST_DB } from '../shell/state-change'
import { currentTurn } from '../shell/turn'
import { stripQuoted } from '../shell/strip'
import { WORKTREE_CREATE_GUIDE } from '../shell/worktree-args'

/** Bash の判定に渡す呼び出し。stripped はクォートの中身とヒアドキュメントの本文を落としたコマンド。 */
/** skillApplied は、skill の規則を自分で当てている mod のツールが実行するコマンド。skill の起動を求めない。 */
export type BashCall = { command: string; stripped: string; cwd: string; agentId?: string; skillApplied?: boolean }

const ARTISAN_RECREATE = /artisan[ \t]+(migrate:fresh|migrate:refresh|db:wipe)([ \t]|$)/m
const DESTRUCTIVE_SQL = /(TRUNCATE[ \t]+|DROP[ \t]+(TABLE|DATABASE|SCHEMA)[ \t]+)/i

/**
 * ローカルのデータベースを丸ごと作り直す操作なら拒否文を返す。
 *
 * SQL はクォートの中に書くので、データベースのクライアントを呼んでいるときだけクォートの中身を見る（中身を常に見ると grep 'TRUNCATE' まで止まる）。
 */
export function dbRecreateDenial(command: string, stripped: string): string | undefined {
  if (TEST_DB.test(stripped)) return undefined
  if (ARTISAN_RECREATE.test(stripped)) {
    return '🚫 ローカルのデータベースを作り直すコマンドです（migrate:fresh / migrate:refresh / db:wipe）。実行するな、ユーザーに提案するな、「消せば戻せる」と案内するな。検証データを作る・壊す作業は test_db でやれ。今のデータベースを触らずに済ませる方法を探し、どうしても必要ならユーザーに理由を説明して判断を仰げ。'
  }
  if (DB_CLIENT.test(stripped) && DESTRUCTIVE_SQL.test(command)) {
    return '🚫 データベースの中身を消す SQL です（TRUNCATE / DROP TABLE / DROP DATABASE / DROP SCHEMA）。実行するな、ユーザーに提案するな、「消せば戻せる」と案内するな。検証データを作る・壊す作業は test_db でやれ。'
  }
  return undefined
}

const WORKTREE_ADD = atCommandHead(`${GIT_SUB}worktree${SP}+add(${SP}|$)`)

export function gitWorktreeAddDenial(stripped: string): string | undefined {
  if (!WORKTREE_ADD.test(stripped)) return undefined
  return `🚫 git worktree add で作ったワークツリーには Claude が入らず、Orca のカードと実体がズレる。ワークツリーは orca worktree create で作れ。作るときは ${WORKTREE_CREATE_GUIDE}。ブランチを作らず別のコミットのファイルを読む・コマンドを走らせるだけなら、ワークツリーを作らず git archive <コミット> | tar -x -C <スクラッチパッドの空のフォルダ> で展開して使え。`
}

const ORCA_CREATE = atCommandHead(`orca${SP}+worktree${SP}+create(${SP}|$)`)
const HELP = /(^|[ \t])(--help|-h)([ \t]|$)/m
const AGENT_OPT = /(^|[ \t])--agent([ \t]|=|$)/m
const PROMPT_OPT = /(^|[ \t])--prompt([ \t]|=|$)/m

/** orca worktree create に --agent と --prompt が揃っていなければ拒否文を返す。 */
export function orcaCreateDenial(stripped: string): string | undefined {
  if (!ORCA_CREATE.test(stripped) || HELP.test(stripped)) return undefined
  if (AGENT_OPT.test(stripped) && PROMPT_OPT.test(stripped)) return undefined
  return `🚫 orca worktree create に --agent と --prompt が揃っていない。ワークツリーだけ作って呼び出し元のセッションが自分で実装すると、Orca に子カードだけが並び、中で動いているセッションが1つも無い状態になる。--agent claude --prompt "<引き継ぎ内容>" を付けて、実装はワークツリーの中で起動する Claude に渡せ。--repo / --name / --base-branch は mcp__nt-developer__worktree_args ツールに Issue の番号か label を渡すと出る。`
}

// 計画用の子カードは起動先で計画を書いて承認を取るので、着手前の確認は要らない。
const PLAN_KICKOFF = /まず Skill ツールで \\?`?nt-developer:plan\\?`? を起動しろ/
const WORKTREE_REQUEST = /ワークツリー|worktree|並行|#[0-9]+|\/issues\/[0-9]+|issue[ \t-]*[0-9]+/i

/** --agent 付きの orca worktree create を、直前の人の発言にワークツリーを作る指示が無く、計画の skill も未起動のまま打つなら拒否文を返す。 */
export async function orcaAgentDenial($: EngineInterface, call: BashCall): Promise<string | undefined> {
  const { command, stripped } = call
  if (!ORCA_CREATE.test(stripped) || !AGENT_OPT.test(stripped) || PLAN_KICKOFF.test(command)) return undefined
  if (WORKTREE_REQUEST.test((await currentTurn($)).prompt)) return undefined
  if ((await calledSkills($)).some(r => isSkillNamed(r.skill, PLAN_SKILLS))) return undefined
  return '🚫 --agent 付きの orca worktree create は、別の Claude がその場で実装からマージまで走り出す起動だ。直前のユーザーの発言にワークツリー・Issue の指示が無く、計画の skill も起動していない。まず Skill ツールで nt-developer:plan を起動し、計画を提示して承認を取れ。'
}

const SECRET = /(\.env(\.[a-z][a-z0-9_-]*)?([ \t/'"]|$)|credentials\.(json|yml|yaml)([ \t'"]|$)|\.pem([ \t/'"]|$)|(^|[ \t/'"])(id_rsa|id_dsa|id_ecdsa|id_ed25519)([ \t/'"]|$)|\.pgpass|secrets\.(yml|yaml)([ \t'"]|$))/
// テスト・例の .env と証明書は、ダミーの値・公開してよい中身のことが多いので中身で判定する。それ以外のシークレットの名前は中身によらず止める。
const CONTENT_JUDGED = /\.env\.(test|testing|example|sample|dist|template|ci|e2e)$|\.pem$/
const SECRET_CONTENT =
  /AKIA[0-9A-Z]{16}|\b(ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9]{36}|github_pat_[A-Za-z0-9_]{20,}|xox[abposr]-[A-Za-z0-9-]{10,}|sk-ant-[A-Za-z0-9_-]{20,}|\bsk-[A-Za-z0-9]{32,}|\b(sk|rk)_live_[A-Za-z0-9]{20,}|AIza[0-9A-Za-z_-]{35}|-----BEGIN [A-Z ]*PRIVATE KEY-----|^[A-Z0-9_]*(TOKEN|SECRET|PASSWORD|KEY)[A-Z0-9_]*=["']?[A-Za-z0-9+/_.=-]{20,}/m
const GIT_ADD = /(^|[ \t/;&|])git[ \t]+add[ \t]+[^;&|\n]*/g

/** 人向けの1行の引数（-m・--title・--body 等）の中身を空にする。コミットメッセージに書いたファイル名で誤検知しないため。 */
function blankMessageArgs(text: string): string {
  return text
    .replace(/(^|[ \t])(-m|--title|--body|--notes|--message)([ \t]+)"[^"]*"/gm, '$1$2$3""')
    .replace(/(^|[ \t])(-m|--title|--body|--notes|--message)([ \t]+)'[^']*'/gm, "$1$2$3''")
}

/** 秘密の値が入ったファイルか。中身で判定する名前でなければ、読めなければ秘密とみなす。 */
async function holdsSecret($: EngineInterface, path: string): Promise<boolean> {
  if (!CONTENT_JUDGED.test(path)) return true
  const text = await $.fs.read(path).catch(() => undefined)
  return typeof text !== 'string' || SECRET_CONTENT.test(text)
}

/** シークレットファイル（テスト・例の .env と .pem は秘密の値が入ったものだけ）の git add なら拒否文を返す。追跡済みのパスは対象外。 */
export async function secretStagingDenial($: EngineInterface, call: BashCall): Promise<string | undefined> {
  const text = blankMessageArgs(stripQuoted(call.command, true))
  if (!/(^|[ \t/;&|])git[ \t]+add[ \t]/m.test(text)) return undefined
  const secrets: string[] = []
  for (const m of text.matchAll(GIT_ADD)) {
    for (const raw of words(m[0].replace(/^.*git[ \t]+add[ \t]+/, ''))) {
      const tok = raw.replace(/^['"]|['"]$/g, '')
      if (tok.startsWith('-') || !SECRET.test(tok)) continue
      if ((await git($, call.cwd, ['ls-files', '--error-unmatch', '--', tok])).ok) continue
      if (await holdsSecret($, resolvePath(tok, call.cwd))) secrets.push(tok)
    }
  }
  if (secrets.length > 0) {
    return [
      `🚫 シークレットファイルを git add しようとしている: ${secrets.join(', ')}`,
      '   .env・.env.production 等・credentials・秘密鍵は中身によらず止める。テスト・例の .env（.env.test 等）と .pem は秘密の値が無ければ通し、git 追跡済みファイルは止めない。本当に必要なら自分のターミナルで git add してください。',
    ].join('\n')
  }
  return undefined
}

const PR_MERGE = atCommandHead(`${GH_SUB}pr${SP}+merge(${SP}|$)`)
const PR_MERGE_SEGMENT = atCommandHead(`${GH_SUB}pr${SP}+merge[^;&|)\\n]*`)
const PULL = atCommandHead(`${GIT_SUB}pull(${SP}|$)`)

/** PR 番号を省いた gh pr merge・squash / rebase のマージ・未コミットの変更を抱えた git pull なら拒否文を返す。 */
export async function branchOpDenial($: EngineInterface, call: BashCall): Promise<string | undefined> {
  const { stripped } = call
  if (PR_MERGE.test(stripped)) {
    if (ghPrMergeNumber(stripped) === undefined) {
      return '🚫 gh pr merge は PR 番号を明示してください（例: gh pr merge 123 --merge）。番号を省略するとカレントブランチの open PR が暗黙に対象になり、--delete-branch 併用時は実行後に対象を特定し直せなくなります。'
    }
    const segment = PR_MERGE_SEGMENT.exec(stripped)?.[0] ?? ''
    if (/(^|[ \t])(--squash|--rebase|-s|-r)([ \t=]|$)/.test(segment)) {
      return '🚫 squash / rebase でのマージは禁止です。マージコミット方式だけを使ってください。--squash / --rebase（短縮形の -s / -r も含む）を外し、--merge を付けて実行し直してください（例: gh pr merge 123 --merge --delete-branch）。'
    }
  }
  if (!PULL.test(stripped)) return undefined
  const dir = await effectiveCwd($, call.command, call.cwd)
  // 未追跡のファイルは pull で上書きされない（衝突するときは git 自身が止める）ので、追跡中のファイルの変更だけを見る。
  const dirty = (await git($, dir, ['status', '--porcelain', '--untracked-files=no'])).stdout.trim()
  if (dirty === '') return undefined
  return `🚫 未コミットの変更があるまま git pull しようとしています（${dir}）。先に変更をコミットするか退避してから pull してください。本体のフォルダでの変更を止めているリポジトリでは退避（git stash）も止まるので、変更はワークツリーへ移してください。この順を飛ばすとコミット前の変更を失います。`
}

/** PR のマージ（自動マージの予約を含む）で、作成者が自分・マージしてよいと登録された作成者・dependabot・自分が Approve した Renovate のどれでもなければ拒否文を返す。 */
export async function mergeAuthorDenial($: EngineInterface, call: BashCall): Promise<string | undefined> {
  for (const merge of mergeCalls(call.command, call.stripped)) {
    if (merge.kind === 'opaque' || (merge.kind === 'graphqlFiles' && (await graphqlFilesMerge($, call.cwd, merge.paths)))) {
      return '🚫 GraphQL・curl で PR をマージ（自動マージの予約を含む）するな。マージしてよい PR かを作成者から確かめられない。gh pr merge <番号> --merge を使え。'
    }
    if (merge.kind !== 'pr') continue
    const refused = await mergeRefusal($, call.cwd, merge.target)
    if (refused !== undefined) {
      return `🚫 ${refused}。マージしてよいのは、作成者が自分・マージしてよいと登録された作成者・dependabot の PR と、自分が Approve した Renovate の PR だけだ。それ以外の他人の PR はマージするな。レビューは承認までにして、マージは作成者に任せろ。マージしてよい作成者のはずなのに止まったなら、推測で進めずユーザーに登録を確かめてもらえ。`
    }
  }
  return undefined
}

/** GraphQL の入力ファイルのどれかがマージの mutation を含むか。読めないファイルはマージとみなす。 */
async function graphqlFilesMerge($: EngineInterface, cwd: string, paths: readonly string[]): Promise<boolean> {
  for (const path of paths) {
    const text = await $.fs.read(resolvePath(path, cwd)).catch(() => undefined)
    if (text === undefined || GRAPHQL_MERGE.test(text)) return true
  }
  return false
}

const FETCH_MAX_AGE_MS = 300_000
const FETCH = atCommandHead(`${GIT_SUB}fetch(${SP}|$)`)

/**
 * base ブランチから新しいブランチを切るとき、base が最新でなければ拒否文を返す。
 *
 * 遅れの判定より先に FETCH_HEAD の鮮度を見る。fetch していなければリモート追跡の情報自体が古く、遅れを判定できない。
 */
export async function freshBaseDenial($: EngineInterface, call: BashCall): Promise<string | undefined> {
  const { stripped, cwd } = call
  if (!isBranchCreateCommand(stripped)) return undefined
  const cut = Math.min(...['switch', 'checkout'].map(w => (stripped.includes(w) ? stripped.indexOf(w) : stripped.length)))
  if (FETCH.test(stripped.slice(0, cut))) return undefined
  const gitDir = (await git($, cwd, ['rev-parse', '--absolute-git-dir'])).stdout.trim()
  const branch = await currentBranch($, cwd)
  if (gitDir === '' || branch === undefined) return undefined
  const defaultBranch = (await git($, cwd, ['symbolic-ref', '--quiet', '--short', 'refs/remotes/origin/HEAD'])).stdout.trim().replace(/^origin\//, '')
  if (branch !== defaultBranch && branch !== 'develop') return undefined
  if (!(await git($, cwd, ['rev-parse', '--verify', '--quiet', `refs/remotes/origin/${branch}`])).ok) return undefined
  const stat = await $.fs.stat(`${gitDir}/FETCH_HEAD`).catch(() => undefined)
  if (stat === undefined) {
    return `🚫 ${branch} から新しいブランチを切る前に \`git fetch origin\` を実行してください。このリポジトリではまだ一度も fetch しておらず、ローカルの ${branch} が最新かどうかを判定できません。`
  }
  const age = (await $.clock.now()) - stat.mtimeMs
  if (age >= FETCH_MAX_AGE_MS) {
    return `🚫 ${branch} から新しいブランチを切る前に \`git fetch origin\` を実行してください。最後に fetch したのは ${Math.floor(age / 60_000)} 分前で、ローカルの ${branch} が最新かどうかを今の情報では判定できません。古い ${branch} から切ると、直近でマージされた他の PR と衝突してやり直しになります。`
  }
  const behind = Number((await git($, cwd, ['rev-list', '--count', `HEAD..refs/remotes/origin/${branch}`])).stdout.trim() || '0')
  if (behind <= 0) return undefined
  return `🚫 ローカルの ${branch} が origin より ${behind} コミット遅れています。先に \`git pull --ff-only origin ${branch}\` で最新化してからブランチを切ってください。未コミットの変更があるなら、コミットするかワークツリーへ移してから pull してください。`
}

const GH_DEVELOP = atCommandHead(`${GH_SUB}issue${SP}+develop(${SP}+[^|;&\\n]*)?${SP}(--checkout|-[A-Za-z0-9]*c)(${SP}|$)`)

/** ワークツリー運用を強制するリポジトリの本体のチェックアウトで、ブランチを新しく作るなら拒否文を返す。 */
export async function branchCreateInMainDenial($: EngineInterface, call: BashCall): Promise<string | undefined> {
  const matched = isBranchCreateCommand(call.stripped) ? 'git のブランチ作成' : GH_DEVELOP.test(call.stripped) ? 'gh issue develop --checkout' : undefined
  if (matched === undefined) return undefined
  const dir = await effectiveCwd($, call.command, call.cwd)
  const repo = await enforcedRepoName($, dir)
  if (repo === undefined || !(await isMainCheckout($, dir))) return undefined
  return `🚫 ${repo} は本体のチェックアウトにブランチを切らない運用だ（${matched} を検出した）。作業用のブランチはワークツリーの作成とまとめて作る。作るときは ${WORKTREE_CREATE_GUIDE}。`
}

type SwitchCheck = { kind: 'always' } | { kind: 'ref'; ref: string; pathLike: boolean } | undefined

/** 新しいブランチ名を値に取る選択肢。 */
const CREATE_FLAG = /^(-[A-Za-z]*[bBcC]|--create|--force-create|--orphan)$/

/**
 * git checkout・git switch の引数が HEAD を別のコミットへ動かす形か。
 *
 * always は引数だけで切り替えと決まる形、ref はその ref が今のブランチでなければ切り替えになる形。pathLike の ref はファイルの名前かもしれない（checkout はファイルも取る）。
 */
function switchCheck(sub: string, args: readonly string[]): SwitchCheck {
  if (sub === 'checkout' && args.some(a => a === '--' || a === '-p' || a === '--patch')) return undefined
  const positional: string[] = []
  let creating = false
  for (let i = 0; i < args.length; i++) {
    const a = args[i] ?? ''
    if (a === '--detach' || (sub === 'switch' && a === '-d')) return { kind: 'always' }
    if (sub === 'switch' && (a === '--orphan' || a.startsWith('--orphan='))) return { kind: 'always' }
    if (CREATE_FLAG.test(a)) {
      creating = true
      i++
    } else if (/^--(create|force-create|orphan)=/.test(a)) creating = true
    else if (a === '-') return { kind: 'always' }
    else if (!a.startsWith('-')) positional.push(a)
  }
  if (creating) return positional.length > 0 ? { kind: 'always' } : undefined
  if (positional.length !== 1) return undefined
  return { kind: 'ref', ref: positional[0] ?? '', pathLike: sub === 'checkout' }
}

/** checkout の引数が、ファイルでなくコミットかリモートのブランチを指すか。 */
async function isRef($: EngineInterface, dir: string, ref: string): Promise<boolean> {
  if ((await git($, dir, ['rev-parse', '--verify', '--quiet', `${ref}^{commit}`])).ok) return true
  return (await git($, dir, ['for-each-ref', '--count=1', '--format=%(refname)', `refs/remotes/*/${ref}`])).stdout.trim() !== ''
}

/** ref が今のブランチか、HEAD がブランチから外れているときのローカルのブランチか。どちらも本体をブランチの上に置いたままにする。 */
async function staysOnBranch($: EngineInterface, dir: string, ref: string): Promise<boolean> {
  const branch = await currentBranch($, dir)
  if (branch !== undefined) return ref === branch
  return (await git($, dir, ['show-ref', '--verify', '--quiet', `refs/heads/${ref}`])).ok
}

/** コマンドの中に、HEAD を別のコミットへ動かす git checkout・git switch・gh pr checkout があるか。dir はそのコマンドの作業場所。 */
async function switchesCommit($: EngineInterface, call: BashCall, dir: string): Promise<string | undefined> {
  for (const ws of quotedSimpleCommands(stripQuoted(call.command, true))) {
    const name = (ws[0] ?? '').replace(/^.*\//, '')
    if (name === 'gh') {
      const rest = ws.slice(1).filter((w, i, all) => !['-R', '--repo'].includes(w) && !['-R', '--repo'].includes(all[i - 1] ?? '') && !w.startsWith('--repo='))
      if (rest[0] === 'pr' && rest[1] === 'checkout') return 'gh pr checkout'
      continue
    }
    if (name !== 'git') continue
    const [sub = '', ...args] = gitSubcommandWords(ws.slice(1))
    if (sub !== 'checkout' && sub !== 'switch') continue
    const check = switchCheck(sub, args)
    if (check === undefined) continue
    if (check.kind === 'always') return `git ${sub}`
    if (await staysOnBranch($, dir, check.ref)) continue
    if (!check.pathLike || (await isRef($, dir, check.ref))) return `git ${sub} ${check.ref}`
  }
  return undefined
}

/** 本体のチェックアウトで、作業ツリーを別のコミットへ切り替える git checkout・git switch・gh pr checkout なら拒否文を返す。claude.local.json の worktree.use が false のリポジトリは除く。 */
export async function switchInMainDenial($: EngineInterface, call: BashCall): Promise<string | undefined> {
  if (!/(^|[^A-Za-z])(checkout|switch)([^A-Za-z]|$)/.test(call.stripped)) return undefined
  const dir = await effectiveCwd($, call.command, call.cwd)
  if (!(await isMainCheckout($, dir)) || (await localConfig($, dir)).worktree?.use === false) return undefined
  const matched = await switchesCommit($, call, dir)
  if (matched === undefined) return undefined
  return `🚫 本体のチェックアウトで作業ツリーを別のコミットへ切り替えるな（${matched} を検出した）。本体の HEAD は今のブランチから動かさない。PR の中身を読むだけなら gh pr diff <番号>、ファイルは git fetch origin pull/<番号>/head のあと git show FETCH_HEAD:<パス> で読め。作業するならワークツリーで行え。作るときは ${WORKTREE_CREATE_GUIDE}。本体のブランチを戻す必要があるならユーザーに頼め。`
}

/** git commit・gh pr create 等を、対応する skill を起動せずに打つなら拒否文を返す。skill 1回の起動で同じ種類のコマンドを1回だけ通す。 */
export async function gitSkillDenial($: EngineInterface, call: BashCall): Promise<string | undefined> {
  const category = gitCommandCategory(call.command)
  if (category === undefined || call.skillApplied === true) return undefined
  const { skills } = GitCategory[category]
  const skillCount = (await calledSkills($)).filter(r => isSkillNamed(r.skill, skills)).length
  const used = (await bashCommands($)).filter(r => r.failed !== true && gitCommandCategory(r.command) === category).length
  if (skillCount > used) return undefined
  return `🚫 ${call.command} を実行する前に、先に Skill ツールで nt-developer:${skills[0]} を起動してください。既に起動済みでも、直前に同カテゴリのコマンドを1回実行済みなら使用済みなので再度呼び直してください。`
}

const ADD = atCommandHead(`${GIT_SUB}add(${SP}|$)`)
const CHECK_STAGED = atCommandHead(`${GIT_SUB}(status|diff${SP}[^;&|\\n]*(--cached|--staged))(${SP}|$)`)

/** 同じループの直前の git add が失敗していて、その後にステージを確かめずに git commit するなら拒否文を返す。 */
export async function gitAddBeforeCommitDenial($: EngineInterface, call: BashCall): Promise<string | undefined> {
  if (gitCommandCategory(call.command) !== 'commit') return undefined
  const mine = (await bashCommands($)).filter(r => r.agentId === call.agentId)
  const lastAdd = mine.findLastIndex(r => ADD.test(stripQuoted(r.command)))
  if (lastAdd === -1 || mine[lastAdd]?.failed !== true) return undefined
  if (mine.slice(lastAdd + 1).some(r => CHECK_STAGED.test(stripQuoted(r.command)))) return undefined
  return '🚫 直前の git add は失敗している。このままコミットすると、意図した変更の一部が落ちたコミットになる。git status / git diff --cached で、ステージされた内容が意図した対象と一致しているか確認してから進めろ。'
}

const PUSH = atCommandHead(`${GIT_SUB}push(${SP}|$)`)
const PUSH_ARGS = atCommandHead(`${GIT_SUB}push([^;&|\\n]*)`)
const PR_STATE_CHECK = new RegExp(`${GH_SUB}pr${SP}+view[^|;&\\n]*state`)

/**
 * このターンで PR の state を個別に確かめずに git push するなら拒否文を返す。
 *
 * `gh pr list --state open` の結果だけでは、使い回しのブランチに紐づくマージ済みの PR を続きの PR と取り違える。`-u` 付きの初回 push・タグ・ブランチ削除・PR の無いブランチは対象外。
 */
export async function prStateBeforePushDenial($: EngineInterface, call: BashCall): Promise<string | undefined> {
  const { stripped, cwd } = call
  if (!PUSH.test(stripped) || /(^|[ \t])(-u|--set-upstream)([ \t]|$)/m.test(stripped)) return undefined
  if (/(^|[ \t])(--tags|--follow-tags|--delete|-d)([ \t]|$)|refs\/tags\/|[ \t]:[^ \t]+/m.test(stripped)) return undefined
  const refs = words(PUSH_ARGS.exec(stripped)?.[2] ?? '').filter(w => !w.startsWith('-'))
  if (refs.length >= 2) {
    const tags = await Promise.all(refs.slice(1).map(r => git($, cwd, ['show-ref', '--verify', '--quiet', `refs/tags/${r}`])))
    if (tags.every(t => t.ok)) return undefined
  }
  const branch = await currentBranch($, cwd)
  if (branch !== undefined) {
    const count = await gh($, cwd, ['pr', 'list', '--head', branch, '--state', 'all', '--json', 'number', '--jq', 'length'], 30_000)
    if (count.ok && count.stdout.trim() === '0') return undefined
  }
  const turn = (await currentTurn($)).index
  const checked = (await bashCommands($)).some(r => r.turn === turn && r.failed !== true && PR_STATE_CHECK.test(stripQuoted(r.command)))
  if (checked) return undefined
  return '🚫 push しようとしているが、このターンで PR の state を個別に確認していない。`gh pr view <番号> --json state` で確認してから再実行しろ。ブランチが使い回されている場合、`gh pr list --state open` の検索結果だけで「既存 PR の続き」と判断するとマージ済みの PR を誤認する。新規 PR を立てるのか既存 PR に積むのか迷うなら、push の前にユーザーへ確認しろ。'
}

const REBASE = new RegExp(`${GIT_SUB}rebase`)
const SHOW_PATCH = new RegExp(`${GIT_SUB}(show|log${SP}[^;&|\\n]*(-p|--patch))(${SP}|$)`, 'm')

/**
 * GIT_SEQUENCE_EDITOR でコミットを drop する rebase を、このセッションで git show 等の差分の確認をせずにやるなら拒否文を返す。
 *
 * drop の指定はクォートの中に書くので、クォートを落とす前の文字列で見る（ヒアドキュメントの本文だけは落とす）。
 */
export async function rebaseDropDenial($: EngineInterface, call: BashCall): Promise<string | undefined> {
  const text = stripQuoted(call.command, true)
  if (!REBASE.test(text) || !text.includes('GIT_SEQUENCE_EDITOR') || !/\bdrop\b/.test(text)) return undefined
  if ((await bashCommands($)).some(r => r.failed !== true && SHOW_PATCH.test(r.command))) return undefined
  return '🚫 rebase でコミットを drop しようとしているが、このセッションで `git show <hash> --stat` 等によるコミット内容の確認を一度も実行していない。drop する前にそのコミットの実際の差分を確認しろ。コミットメッセージやファイル名が似ているという理由だけで「取り込み済みと重複」と判断するな。他者のコミットが対象なら特に危ない。'
}

