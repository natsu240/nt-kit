import type { EngineInterface } from 'claude-code'
import { quotedCommandWords } from '../shell/command'
import { composeConfig, worktreeProject } from '../shell/compose'
import { detach, run } from '../shell/process'
import { isMainCheckout, worktreeRoot } from '../shell/repo'

/** Claude Code のプロセスごとの記録。ファイル名がプロセスの pid で、中身はそのプロセスの会話が up した compose のプロジェクト名。/clear しても同じプロセスの記録を引き継ぐ。 */
type UpRecord = { projects: string[] }

/** compose の大域オプションのうち、値を次の語に取るもの。 */
const VALUE_OPTIONS = new Set(['-f', '--file', '-p', '--project-name', '--project-directory', '--env-file', '--profile', '--ansi', '--progress', '--parallel'])

/** プロセスごとの記録を置くフォルダ。 */
export function upRecordDir(home: string): string {
  return `${home}/.claude/nt-developer/compose-up`
}

/** compose の大域オプションが始まる位置。compose のコマンドでなければ 0。 */
function composeArgsAt(words: string[]): number {
  const head = (words[0] ?? '').split('/').pop()
  if (head === 'docker-compose') return 1
  if (head === 'docker') return words.indexOf('compose') + 1

  return 0
}

/** コマンドの中の compose up ごとに、`up` より前の大域オプションの語を返す。 */
export function composeUps(command: string): string[][] {
  const ups: string[][] = []
  for (const words of quotedCommandWords(command)) {
    const at = composeArgsAt(words)
    if (at === 0) continue

    const rest = words.slice(at)
    let i = 0
    while (i < rest.length && (rest[i] ?? '').startsWith('-')) i += VALUE_OPTIONS.has(rest[i] ?? '') ? 2 : 1
    if (rest[i] === 'up') ups.push(rest.slice(0, i))
  }

  return ups
}

/** 大域オプションと実行場所から compose のプロジェクト名を解決する。解決できなければ空文字。 */
export async function upProject($: EngineInterface, options: readonly string[], cwd: string): Promise<string> {
  const r = await run($, ['docker', 'compose', ...options, 'config', '--no-interpolate', '--format', 'json'], { cwd })
  if (!r.ok) return ''
  try {
    return (JSON.parse(r.stdout) as { name?: string }).name ?? ''
  } catch {
    return ''
  }
}

/** Claude Code のプロセスの pid。mod が起動したコマンドの親は Claude Code 本体なので、$PPID がそれを指す。 */
async function claudePid($: EngineInterface): Promise<string> {
  return (await run($, ['sh', '-c', 'echo $PPID'])).stdout.trim()
}

async function readRecord($: EngineInterface, path: string): Promise<UpRecord | undefined> {
  try {
    const record = JSON.parse(await $.fs.read(path)) as Partial<UpRecord>
    return Array.isArray(record.projects) ? { projects: record.projects } : undefined
  } catch {
    return undefined
  }
}

/** この会話が up したプロジェクトを記録に足す。 */
export async function recordUp($: EngineInterface, names: readonly string[]): Promise<void> {
  const home = await $.env.get('HOME')
  if (!home || names.length === 0) return

  const dir = upRecordDir(home)
  const path = `${dir}/${await claudePid($)}.json`
  const projects = (await readRecord($, path))?.projects ?? []
  if (!(await $.fs.exists(dir))) await run($, ['mkdir', '-p', dir])
  await $.fs.write(path, JSON.stringify({ projects: [...new Set([...projects, ...names])] }) + '\n')
}

/** 自分以外の記録を、プロセスが生きているものと死んだものに分ける。 */
async function othersRecords($: EngineInterface, dir: string, own: string): Promise<{ used: Set<string>; dead: { path: string; projects: string[] }[] }> {
  const used = new Set<string>()
  const dead: { path: string; projects: string[] }[] = []
  for (const entry of await $.fs.list(dir).catch(() => [])) {
    const path = `${dir}/${entry.name}`
    if (entry.kind !== 'file' || path === own) continue

    const pid = /^([0-9]+)\.json$/.exec(entry.name)?.[1]
    const record = await readRecord($, path)
    if (pid !== undefined && record !== undefined && (await run($, ['kill', '-0', pid])).ok) for (const name of record.projects) used.add(name)
    else dead.push({ path, projects: record?.projects ?? [] })
  }

  return { used, dead }
}

/**
 * 会話の終わりに、この会話と、片付けの前に終わった会話が up したプロジェクトをボリュームを残して down する。生きている別の会話が up したもの・otel は止めない。
 *
 * 終わりかけの会話を待たせないよう、down は切り離して走らせる。記録は down を走らせてから消すので、途中で終わっても次の会話の終わりに拾われる。
 */
export async function downOnEnd($: EngineInterface): Promise<void> {
  const home = await $.env.get('HOME')
  if (!home) return

  const dir = upRecordDir(home)
  const own = `${dir}/${await claudePid($)}.json`
  const { used, dead } = await othersRecords($, dir, own)
  const ownProjects = (await readRecord($, own))?.projects
  const records = [...(ownProjects === undefined ? [] : [{ path: own, projects: ownProjects }]), ...dead]
  if (records.length === 0) return

  const otel = (await composeConfig($, `${home}/.claude/otel`))?.name
  const names = [...new Set(records.flatMap(r => r.projects))].filter(name => name !== '' && name !== otel && !used.has(name))
  if (names.length > 0) await detach($, 'for p; do docker compose -p "$p" down; done', names)
  for (const { path } of records) await run($, ['rm', '-f', path])
}

/** 動いている（止まったコンテナを含む）compose のプロジェクト名。 */
async function existingProjects($: EngineInterface): Promise<Set<string>> {
  try {
    return new Set((JSON.parse((await run($, ['docker', 'compose', 'ls', '--all', '--format', 'json'])).stdout) as { Name: string }[]).map(p => p.Name))
  } catch {
    return new Set()
  }
}

/** 会話のフォルダの compose を立てるときのプロジェクト名。本体と同じ名前のワークツリー・otel・既にあるものは空文字。 */
async function startProject($: EngineInterface, root: string, home: string): Promise<string> {
  const name = (await isMainCheckout($, root)) ? ((await composeConfig($, root))?.name ?? '') : await worktreeProject($, root)
  if (name === '' || name === (await composeConfig($, `${home}/.claude/otel`))?.name) return ''

  return (await existingProjects($)).has(name) ? '' : name
}

/**
 * 会話を始めたら、会話のリポジトリ（ワークツリーを含む）の compose を裏で up し、この会話が up したものとして記録する。
 *
 * 既にあるプロジェクトは、別の会話か人が立てたものなので触らない。
 */
export async function upOnStart($: EngineInterface, cwd: string): Promise<void> {
  const home = await $.env.get('HOME')
  const root = await worktreeRoot($, cwd)
  if (!home || root === undefined) return

  const name = await startProject($, root, home)
  if (name === '') return

  await recordUp($, [name])
  await detach($, 'docker compose --project-directory "$ROOT" up -d', [], { ROOT: root })
}
