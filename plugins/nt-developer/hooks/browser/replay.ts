import type { EngineInterface } from 'claude-code'
import type { BrowserRecording, RecordedStep, RecordedTarget } from '../../types'
import { pause, run } from '../shell/process'
import { resolvePath } from '../shell/repo'
import { cdp, operateChrome } from './chrome'
import { login as loginBy, type LoginInput } from './login'
import { runOrca } from './orca-run'
import { closeTab, openTab, resizeTab, savePathDenial, screenshot, startChrome, stopChrome, tabsOf } from './tabs'
import { startVideo, stopVideo } from './video'

export type ReplayInput = { record?: string; dir?: string; chrome?: boolean; worktree?: string; rename?: { from: string; to: string } }

/**
 * 再生する先。Orca のタブか headless の Chrome。
 */
type Player = { page: string } | { chrome: string }

type Failure = string | undefined

type CommandStep = Extract<RecordedStep, { flags: Record<string, string | null> }>

/**
 * `--名前 値` の並びに戻す。値の無いフラグは名前だけにする。
 */
function flagArgs(flags: Record<string, string | null>): string[] {
  return Object.entries(flags).flatMap(([name, value]) => (value === null ? [name] : [name, value]))
}

async function login($: EngineInterface, player: Player, input: Record<string, string | boolean>): Promise<Failure> {
  const result = await loginBy($, { ...(input as LoginInput), ...player })
  return result.startsWith('ログインした') ? undefined : result
}

/**
 * role と name が一致する要素の今の ref。読み込み中で無いこともあるので、10 秒まで snapshot を撮り直す。
 */
async function findRef($: EngineInterface, page: string, target: { role: string; name: string }): Promise<{ ref: string } | { error: string }> {
  for (let i = 0; i < 20; i++) {
    if (i > 0) await pause($, 0.5)
    const r = await run($, ['orca', 'snapshot', '--page', page, '--json'], { timeoutMs: 60_000 })
    let refs: Record<string, { role: string; name: string }> = {}
    try {
      refs = (JSON.parse(r.stdout) as { result?: { refs?: typeof refs } }).result?.refs ?? {}
    } catch {
      continue
    }
    const found = Object.entries(refs).filter(([, e]) => e.role === target.role && e.name === target.name)
    if (found.length > 1) return { error: `${found.length} 件当たる: ${target.role} "${target.name}"` }
    if (found.length === 1) return { ref: found[0]?.[0] ?? '' }
  }
  return { error: `見つからない: ${target.role} "${target.name}"` }
}

/**
 * CSS セレクタで記録した click を、Orca では要素の click() で流す。
 */
async function clickBySelector($: EngineInterface, agentId: string | undefined, page: string, selector: string): Promise<Failure> {
  const expression = `(() => { const e = document.querySelector(${JSON.stringify(selector)}); if (!e) return false; e.scrollIntoView({ block: 'center' }); e.click(); return true })()`
  const r = await runOrca($, agentId, page, ['eval', '--expression', expression])
  if ('failure' in r) return r.failure
  return /"result"\s*:\s*true/.test(r.stdout) ? undefined : `見つからない: ${selector}`
}

async function playOnOrca($: EngineInterface, agentId: string | undefined, page: string, step: RecordedStep, dir: string, warnings: string[]): Promise<Failure> {
  if ('video' in step) {
    const r = step.video === 'start' ? await startVideo($, agentId, page, `${dir}/${step.file}`) : await stopVideo($, agentId, page)
    if (r.warning !== undefined) warnings.push(r.warning)
    return r.ok ? undefined : r.text
  }
  if ('file' in step) {
    const shot = await screenshot($, { page, path: `${dir}/${step.file}`, ...(step.full === true ? { full: true } : {}) })
    return shot.ok ? undefined : shot.text
  }
  if ('login' in step) return login($, { page }, step.login)
  const targets = Object.entries(step.targets ?? {})
  const selector = targets.find((entry): entry is [string, { selector: string }] => 'selector' in entry[1])
  if (selector !== undefined) {
    if (step.do !== 'click') return `CSS セレクタで記録した ${step.do} は Orca では再生できない`
    return clickBySelector($, agentId, page, selector[1].selector)
  }
  const args = [step.do, ...flagArgs(step.flags)]
  for (const [flag, target] of targets as [string, { role: string; name: string }][]) {
    const found = await findRef($, page, target)
    if ('error' in found) return found.error
    args.push(flag, `@${found.ref}`)
  }
  const r = await runOrca($, agentId, page, args)
  if ('failure' in r) return r.failure
  if (step.do === 'viewport') await resizeTab($, page, { width: Number(step.flags['--width']), height: Number(step.flags['--height']) })
  return undefined
}

async function chromeCommand($: EngineInterface, folder: string, args: readonly string[]): Promise<Failure> {
  const r = await cdp($, folder, args)
  return r.ok ? undefined : r.stderr.trim() || '失敗した'
}

/**
 * role と name か CSS セレクタで指す操作を headless の Chrome で流す。
 */
async function chromeTargetCommand($: EngineInterface, folder: string, step: CommandStep, target: RecordedTarget): Promise<Failure> {
  if ('selector' in target) {
    if (step.do !== 'click') return `CSS セレクタで記録した ${step.do} は headless の Chrome では再生できない`
    return chromeCommand($, folder, ['click', target.selector])
  }
  const value = step.flags['--value']
  return chromeCommand($, folder, ['act', step.do, target.role, target.name, ...(value === undefined || value === null ? [] : [value])])
}

async function playOnChrome($: EngineInterface, folder: string, step: RecordedStep, dir: string): Promise<Failure> {
  if ('video' in step) return '録画は headless の Chrome では再生できない'
  if ('file' in step) {
    const shot = await operateChrome($, { action: 'screenshot', folder, path: `${dir}/${step.file}`, ...(step.full === true ? { full: true } : {}) })
    return shot.ok ? undefined : shot.text
  }
  if ('login' in step) return login($, { chrome: folder }, step.login)
  const targets = Object.values(step.targets ?? {})
  if (targets.length > 1) return `${step.do} は headless の Chrome では再生できない`
  if (targets[0] !== undefined) return chromeTargetCommand($, folder, step, targets[0])
  const flags = step.flags
  switch (step.do) {
    case 'goto':
      return chromeCommand($, folder, ['goto', flags['--url'] ?? ''])
    case 'back':
    case 'reload':
      return chromeCommand($, folder, [step.do])
    case 'type':
      return chromeCommand($, folder, ['type', flags['--input'] ?? ''])
    case 'keypress':
      return chromeCommand($, folder, ['key', flags['--key'] ?? ''])
    case 'scroll':
      return chromeCommand($, folder, ['scroll', flags['--direction'] ?? 'down', flags['--amount'] ?? ''])
    case 'wait':
      return chromeCommand($, folder, ['waitfor', JSON.stringify(flags)])
    case 'eval':
      return chromeCommand($, folder, ['eval', flags['--expression'] ?? ''])
    default:
      return `${step.do} は headless の Chrome では再生できない`
  }
}

async function readRecording($: EngineInterface, path: string): Promise<BrowserRecording | undefined> {
  try {
    const recording = JSON.parse(await $.fs.read(path)) as BrowserRecording
    return Array.isArray(recording.steps) ? recording : undefined
  } catch {
    return undefined
  }
}

async function openPlayer($: EngineInterface, agentId: string | undefined, recording: BrowserRecording, input: ReplayInput): Promise<Player | { error: string }> {
  const { url, width, height } = recording.start
  if (input.chrome !== true) {
    const opened = await openTab($, agentId, { width, height, ...(url === undefined ? {} : { url }), ...(input.worktree === undefined ? {} : { worktree: input.worktree }) })
    return 'error' in opened ? opened : { page: opened.page }
  }
  const started = await startChrome($, agentId, { width, height })
  if ('error' in started) return started
  const failure = url === undefined ? undefined : await chromeCommand($, started.folder, ['goto', url])
  if (failure === undefined) return { chrome: started.folder }
  await stopChrome($, { folder: started.folder })
  return { error: `開けなかった: ${failure}` }
}

async function closePlayer($: EngineInterface, player: Player): Promise<void> {
  if ('chrome' in player) {
    await stopChrome($, { folder: player.chrome })
    return
  }
  const tab = (await tabsOf($)).find(t => t.page === player.page)
  if (tab !== undefined) await closeTab($, tab)
}

async function play($: EngineInterface, agentId: string | undefined, player: Player, step: RecordedStep, dir: string, warnings: string[]): Promise<Failure> {
  if ('page' in player) return playOnOrca($, agentId, player.page, step, dir, warnings)
  return playOnChrome($, player.chrome, step, dir)
}

/**
 * 撮る操作と録画の start のファイル名を rename で置き換える。dir の外へ出られないよう、フォルダを含む名前は拒む。
 */
function shotStep(step: RecordedStep, rename: ReplayInput['rename']): RecordedStep | { error: string } {
  if (!('file' in step)) return step
  const file = rename ? step.file.replaceAll(rename.from, rename.to) : step.file
  if (file.includes('/') || file === '..' || file === '.' || file === '') return { error: `画像・動画のファイル名にフォルダは含められない: ${file}` }
  return { ...step, file }
}

/**
 * 録画を止めないまま再生を終えたら、閉じる前に止める。止めた動画は最後まで録れていないので、撮ったものに数えない。
 */
async function stopUnfinishedVideo($: EngineInterface, agentId: string | undefined, player: Player, path: string): Promise<string> {
  if (!('page' in player)) return `録画を止められなかった: ${path}`
  const r = await stopVideo($, agentId, player.page)
  return r.stopped === true ? `録画を止めずに終わったので止めた（最後まで録れていない）: ${path}` : r.text
}

/**
 * 記録を使い捨てのタブか headless の Chrome でモデルを挟まずに流し、撮る操作と録画は dir に記録と同じファイル名で撮る。止まったら何番目の操作でなぜ止まったかを返す。
 */
export async function replay($: EngineInterface, agentId: string | undefined, input: ReplayInput): Promise<string> {
  if (!input.record || !input.dir) return 'record（記録ファイル）と dir（画像・動画の保存先）を渡せ'
  const cwd = await $.session.cwd()
  const dir = resolvePath(input.dir, cwd).replace(/\/$/, '')
  const denial = await savePathDenial($, dir)
  if (denial !== undefined) return denial
  const recording = await readRecording($, resolvePath(input.record, cwd))
  if (recording === undefined) return `記録を読めなかった: ${input.record}`
  const player = await openPlayer($, agentId, recording, input)
  if ('error' in player) return player.error
  const shots: string[] = []
  const warnings: string[] = []
  let video: string | undefined
  let stopped: string | undefined
  for (const [i, recorded] of recording.steps.entries()) {
    const step = shotStep(recorded, input.rename)
    const failure = 'error' in step ? step.error : await play($, agentId, player, step, dir, warnings)
    if (failure !== undefined) {
      stopped = `${i + 1} 番目の操作（${recorded.do}）で止まった: ${failure}`
      break
    }
    if ('video' in step && step.video === 'start') video = `${dir}/${step.file}`
    else if ('video' in step) {
      if (video !== undefined) shots.push(video)
      video = undefined
    } else if ('file' in step) shots.push(`${dir}/${step.file}`)
  }
  if (video !== undefined) warnings.push(await stopUnfinishedVideo($, agentId, player, video))
  await closePlayer($, player)
  return [stopped ?? `再生した: ${recording.steps.length} 操作`, ...(shots.length > 0 ? [`撮った: ${shots.join(', ')}`] : []), ...warnings].join('\n')
}
