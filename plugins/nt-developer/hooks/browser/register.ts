import type { EngineInterface, Register } from 'claude-code'
import type { RecordedStep } from '../../types'
import { isSkillNamed } from '../shell/records'
import { basename, browserRulesText, localConfig, resolvePath } from '../shell/repo'
import { operateChrome, type ChromeAction } from './chrome'
import { login as loginBy, type LoginInput } from './login'
import { addStep, dropRecording, dropRecordingsOf, recordingOf, startRecording, writeRecording } from './recording'
import { replay, type ReplayInput } from './replay'
import { chromesOf, closeTab, openTab, savePathDenial, screenshot, startChrome, stopChrome, tabsOf } from './tabs'
import { startVideo, stopVideo } from './video'

const OPEN_TOOL = 'mcp__nt-developer__browser_open'
const SCREENSHOT_TOOL = 'mcp__nt-developer__browser_screenshot'
const RECORD_TOOL = 'mcp__nt-developer__browser_record'
const CLOSE_TOOL = 'mcp__nt-developer__browser_close'
const REPLAY_TOOL = 'mcp__nt-developer__browser_replay'
const CHROME_START_TOOL = 'mcp__nt-developer__headless_chrome_start'
const CHROME_STOP_TOOL = 'mcp__nt-developer__headless_chrome_stop'
const CHROME_TOOL = 'mcp__nt-developer__headless_chrome'
const LOGIN_TOOL = 'mcp__nt-developer__browser_login'
const shortName = (full: string): string => full.split('__').at(-1) ?? full

const LOGIN_KEYS = ['form', 'command', 'repo', 'service', 'guard', 'user', 'url'] as const

/** record を渡されたら記録を書き出し、その結果の文を返す。保存先が拒まれたら、閉じずに呼び直させるため denied に入れる。 */
async function saveRecording($: EngineInterface, owner: string, record: string | undefined): Promise<{ saved?: string; denied?: string }> {
  if (!record) return {}
  const path = resolvePath(record, await $.session.cwd())
  const denied = await savePathDenial($, path)
  if (denied !== undefined) return { denied: `${denied}\nまだ閉じていない。保存先を直して呼び直せ。` }
  return { saved: await writeRecording($, owner, path) }
}

/**
 * 録画を始めたまま止めていなければ、止めてその結果の文を返す。
 */
async function stopLeftVideo($: EngineInterface, agentId: string | undefined, page: string): Promise<string | undefined> {
  const last = ((await recordingOf($, page))?.recording.steps ?? []).filter(s => 'video' in s).at(-1)
  if (last === undefined || !('video' in last) || last.video !== 'start') return undefined
  return `録画を止めずに閉じようとしたので止めた: ${await recordVideo($, agentId, { page, action: 'stop' })}`
}

async function closeByPage($: EngineInterface, agentId: string | undefined, page: string | undefined, record: string | undefined): Promise<string> {
  const tab = (await tabsOf($)).find(t => t.page === page)
  if (tab === undefined) return `browser_open で開いたタブではない: page=${page ?? ''}`
  const video = await stopLeftVideo($, agentId, tab.page)
  const { saved: savedRecord, denied } = await saveRecording($, tab.page, record)
  if (denied !== undefined) return [video, denied].filter(Boolean).join('\n')
  const saved = [video, savedRecord].filter(Boolean).join('\n')
  if (!(await closeTab($, tab))) return [saved, `閉じられなかった: page=${tab.page}。もう一度呼ぶか、残ったぶんはこのエージェントの終わり（メインならセッションの終わり）に閉じ直す。`].filter(Boolean).join('\n')
  await dropRecording($, tab.page)
  return [saved, `閉じた: page=${tab.page}`].filter(Boolean).join('\n')
}

async function stopByFolder($: EngineInterface, folder: string | undefined, record: string | undefined): Promise<string> {
  const chrome = (await chromesOf($)).find(c => c.folder === folder)
  if (chrome === undefined) return `headless_chrome_start で起動した Chrome ではない: ${folder ?? ''}`
  const { saved, denied } = await saveRecording($, chrome.folder, record)
  if (denied !== undefined) return denied
  const r = await stopChrome($, chrome)
  if (r.ok) await dropRecording($, chrome.folder)
  return [saved, r.ok ? `止めた: ${chrome.folder}` : `止められなかった: ${r.stderr.trim()}`].filter(Boolean).join('\n')
}

/** そのループ（メインは undefined）が開いたまま残したタブと Chrome を閉じ、記録を捨てる。 */
export async function closeLeftovers($: EngineInterface, agentId: string | undefined): Promise<void> {
  for (const tab of await tabsOf($, { agentId })) {
    await stopLeftVideo($, agentId, tab.page)
    await closeTab($, tab)
  }
  for (const chrome of await chromesOf($, { agentId })) await stopChrome($, chrome)
  await dropRecordingsOf($, agentId)
}

/** 記録中のタブか Chrome なら操作を1つ足す。 */
async function record($: EngineInterface, owner: string | undefined, step: RecordedStep): Promise<void> {
  if (owner !== undefined && (await recordingOf($, owner)) !== undefined) await addStep($, owner, step)
}

/** headless_chrome の手操作を、orca の操作と同じ形で記録する。 */
function chromeStep(input: ChromeAction): RecordedStep {
  const arg = input.arg ?? ''
  switch (input.action) {
    case 'screenshot':
      return { do: 'screenshot', file: basename(input.path ?? ''), ...(input.full === true ? { full: true } : {}) }
    case 'click':
      return { do: 'click', flags: {}, targets: { '--element': { selector: arg } } }
    case 'wait':
      return { do: 'wait', flags: { '--selector': arg } }
    case 'eval':
      return { do: 'eval', flags: { '--expression': arg } }
    default:
      return { do: 'goto', flags: { '--url': arg } }
  }
}

const SIZE = { width: { type: 'integer' }, height: { type: 'integer' } } as const

/** スマホで撮るときの画面サイズ。変更前後は同じ device で撮らせる。 */
export const DEVICE_SIZES = { mobile: { width: 393, height: 852 }, 'mobile-small': { width: 375, height: 667 } } as const

type Device = keyof typeof DEVICE_SIZES
const RECORD = { type: 'string', description: '操作の記録を書き出す JSON の保存先（リポジトリの外）。browser_replay に渡すと同じ操作を流せる' } as const

/** セッションの開始時にブラウザのツールを登録する。 */
export async function startBrowserTools($: EngineInterface): Promise<void> {
  await $.tool.register({
    name: shortName(OPEN_TOOL),
    description: 'Orca 内蔵ブラウザで、使い捨てのプロファイルのタブを開いて画面サイズを固定する（既定は claude.local.json の browser.viewport、無ければ 1920×1080）。スマホの画面は device で開け。返る page を orca のブラウザ操作コマンドの --page に付けろ。タブへの操作は記録し、browser_close の record で書き出せる。',
    inputSchema: {
      type: 'object',
      required: ['url'],
      properties: {
        url: { type: 'string' },
        ...SIZE,
        device: { type: 'string', enum: Object.keys(DEVICE_SIZES), description: 'スマホの画面サイズ（mobile は 393×852、mobile-small は 375×667）。width・height より後に効く' },
        worktree: { type: 'string', description: 'タブを付けるワークツリーの絶対パス。省くと Orca の今のワークツリー' },
      },
    },
  })
  await $.tool.register({
    name: shortName(SCREENSHOT_TOOL),
    description: 'browser_open で開いたタブの画面を撮ってファイルに保存する（full でページ全体）。画面の内側が固定したサイズと違う・保存先がリポジトリの中なら撮らない。',
    inputSchema: { type: 'object', required: ['page', 'path'], properties: { page: { type: 'string' }, path: { type: 'string' }, full: { type: 'boolean' } } },
  })
  await $.tool.register({
    name: shortName(RECORD_TOOL),
    description:
      'browser_open で開いたタブの画面を録画する。start で path（.mp4、リポジトリの外）へ録り始め、stop で止めて H.264 の .mp4 を書き出す（画面サイズはタブのまま、奇数の幅・高さは1つ増える）。録画の開始・停止も操作の記録に残り、browser_replay で同じ操作を録り直せる。ffmpeg が要る。',
    inputSchema: {
      type: 'object',
      required: ['action', 'page'],
      properties: { action: { type: 'string', enum: ['start', 'stop'] }, page: { type: 'string' }, path: { type: 'string', description: 'start で渡す .mp4 の保存先' } },
    },
  })
  await $.tool.register({
    name: shortName(CLOSE_TOOL),
    description: 'browser_open で開いたタブを閉じ、プロファイルを消す。record を渡すと、閉じる前に操作の記録を書き出す。',
    inputSchema: { type: 'object', required: ['page'], properties: { page: { type: 'string' }, record: RECORD } },
  })
  await $.tool.register({
    name: shortName(REPLAY_TOOL),
    description:
      'browser_close か headless_chrome_stop で書き出した記録を、使い捨てのタブ（chrome: true なら headless の Chrome）でモデルを挟まずに流し、撮る操作と録画は dir に記録と同じファイル名で撮って閉じる。要素は記録した role と name で探し直す。止まったら何番目の操作でなぜ止まったかを返す。',
    inputSchema: {
      type: 'object',
      required: ['record', 'dir'],
      properties: {
        record: { type: 'string', description: '記録の JSON' },
        dir: { type: 'string', description: '画像・動画の保存先のフォルダ（リポジトリの外）' },
        chrome: { type: 'boolean', description: 'true で headless の Chrome で流す' },
        worktree: { type: 'string', description: 'Orca のタブを付けるワークツリーの絶対パス' },
        rename: {
          type: 'object',
          description: '撮るファイル名の from を to に置き換える（記録時の before を after にする等）',
          required: ['from', 'to'],
          properties: { from: { type: 'string' }, to: { type: 'string' } },
        },
      },
    },
  })
  await $.tool.register({
    name: shortName(CHROME_START_TOOL),
    description: 'Orca が指定のサイズで描けないときに、headless の Chrome を使い捨てのプロファイルで起動する（既定は browser_open と同じ）。返る chrome のフォルダを headless_chrome と browser_login に渡せ。操作は記録し、headless_chrome_stop の record で書き出せる。',
    inputSchema: { type: 'object', properties: { ...SIZE } },
  })
  await $.tool.register({
    name: shortName(CHROME_STOP_TOOL),
    description: 'headless_chrome_start で起動した Chrome を止めてフォルダを消す。record を渡すと、止める前に操作の記録を書き出す。',
    inputSchema: { type: 'object', required: ['folder'], properties: { folder: { type: 'string' }, record: RECORD } },
  })
  await $.tool.register({
    name: shortName(CHROME_TOOL),
    description:
      'headless_chrome_start で起動した Chrome を操作する。goto（arg に URL。読み込みが終わるまで待つ）・click（arg に CSS セレクタ。画面内へスクロールして押す）・wait（arg に CSS セレクタ。30秒まで）・eval（arg に式。結果を JSON で返す）・screenshot（path に保存先、full でページ全体）。',
    inputSchema: {
      type: 'object',
      required: ['folder', 'action'],
      properties: { folder: { type: 'string' }, action: { type: 'string', enum: ['goto', 'click', 'wait', 'eval', 'screenshot'] }, arg: { type: 'string' }, path: { type: 'string' }, full: { type: 'boolean' } },
    },
  })
  await $.tool.register({
    name: shortName(LOGIN_TOOL),
    description:
      'Orca のタブ（page）か headless の Chrome（chrome）をログイン済みにして url を開く。Laravel のローカル環境は repo・service・guard・user でコンテナの中にセッションを作って Cookie を入れる。command: true と user なら、本体の claude.local.json の browser.login.command を実行し、出力の name=value の行を Cookie として入れる。form: true なら browser.login.form のログイン画面に入力・送信する。Cookie・入力した値は返さない。',
    inputSchema: {
      type: 'object',
      required: ['url'],
      properties: {
        form: { type: 'boolean', description: 'true で claude.local.json の browser.login.form でログインする' },
        command: { type: 'boolean', description: 'true で claude.local.json の browser.login.command の出力の Cookie でログインする' },
        repo: { type: 'string', description: 'リポジトリのルート' },
        service: { type: 'string', description: 'compose のサービス名' },
        guard: { type: 'string', description: 'ガード名' },
        user: { type: 'string', description: 'ユーザー ID かメールアドレス' },
        url: { type: 'string', description: '開く URL' },
        page: { type: 'string', description: 'browser_open が出した page' },
        chrome: { type: 'string', description: 'headless_chrome_start が出したフォルダ' },
      },
    },
  })
}

type ToolInput = { action?: string; url?: string; width?: number; height?: number; device?: string; worktree?: string; page?: string; path?: string; full?: boolean; folder?: string; record?: string } & Partial<Omit<ChromeAction, 'action'>> & LoginInput

async function open($: EngineInterface, agentId: string | undefined, input: ToolInput): Promise<string> {
  const device = input.device === undefined ? undefined : DEVICE_SIZES[input.device as Device]
  const opened = await openTab($, agentId, device === undefined ? input : { ...input, ...device })
  if ('error' in opened) return opened.error
  await startRecording($, agentId, opened.page, { ...(input.url === undefined ? {} : { url: input.url }), width: opened.width, height: opened.height })
  return `page=${opened.page}\n全ての orca のブラウザ操作コマンドに --page ${opened.page} を付けろ。閉じ忘れても、このエージェントの終わり（メインならセッションの終わり）に閉じる。`
}

async function startRecordedChrome($: EngineInterface, agentId: string | undefined, input: ToolInput): Promise<string> {
  const started = await startChrome($, agentId, input)
  if ('error' in started) return started.error
  await startRecording($, agentId, started.folder, { width: started.width, height: started.height })
  return `chrome=${started.folder}\n閉じ忘れても、このエージェントの終わり（メインならセッションの終わり）に止める。`
}

async function shoot($: EngineInterface, input: ToolInput): Promise<string> {
  const shot = await screenshot($, input)
  if (shot.ok) await record($, input.page, { do: 'screenshot', file: basename(input.path ?? ''), ...(input.full === true ? { full: true } : {}) })
  return shot.text
}

async function recordVideo($: EngineInterface, agentId: string | undefined, input: ToolInput): Promise<string> {
  if (!input.page) return 'browser_open が出した page を渡せ。headless の Chrome では録画できない'
  if (input.action === 'stop') {
    const stopped = await stopVideo($, agentId, input.page)
    if (stopped.stopped === true) await record($, input.page, { do: 'video', video: 'stop' })
    return stopped.text
  }
  if (input.action !== 'start' || !input.path) return 'action に start（path に .mp4 の保存先）か stop を渡せ'
  const path = resolvePath(input.path, await $.session.cwd())
  const started = await startVideo($, agentId, input.page, path)
  if (started.ok) await record($, input.page, { do: 'video', video: 'start', file: basename(path) })
  return started.text
}

async function operate($: EngineInterface, input: ToolInput): Promise<string> {
  const r = await operateChrome($, input as ChromeAction)
  if (r.ok) await record($, input.folder, chromeStep(input as ChromeAction))
  return r.text
}

async function login($: EngineInterface, input: ToolInput): Promise<string> {
  const result = await loginBy($, input)
  if (!result.startsWith('ログインした')) return result
  const args = Object.fromEntries(LOGIN_KEYS.flatMap(key => (input[key] === undefined ? [] : [[key, input[key]]])))
  await record($, input.page ?? input.chrome, { do: 'login', login: args })
  return result
}

async function handle($: EngineInterface, tool: string, agentId: string | undefined, input: ToolInput): Promise<string> {
  switch (tool) {
    case OPEN_TOOL:
      return open($, agentId, input)
    case SCREENSHOT_TOOL:
      return shoot($, input)
    case RECORD_TOOL:
      return recordVideo($, agentId, input)
    case CLOSE_TOOL:
      return closeByPage($, agentId, input.page, input.record)
    case REPLAY_TOOL:
      return replay($, agentId, input as unknown as ReplayInput)
    case CHROME_START_TOOL:
      return startRecordedChrome($, agentId, input)
    case CHROME_TOOL:
      return operate($, input)
    case LOGIN_TOOL:
      return login($, input)
    default:
      return stopByFolder($, input.folder, input.record)
  }
}

/** 本体の claude.local.json の browser を、Skill の起動結果・browser_open の結果・browser-operator の依頼文に渡す節にする。 */
async function browserRulesSection($: EngineInterface): Promise<string> {
  const rules = browserRulesText((await localConfig($, await $.session.cwd())).browser)
  return `## 画面操作の決まり（mod が claude.local.json から読んだ）\n\n${rules || 'browser の設定なし'}`
}

export const register: Register = on => {
  on('tool.call', { tool: 'Skill' }, async ($, e, next) => {
    const result = await next(e)
    if (result.deny !== undefined || result.isError === true || !isSkillNamed(e.skill, ['browser-operation'])) return result
    return { ...result, context: [...(result.context ?? []), await browserRulesSection($)] }
  }).catch(($, e, next) => next(e))

  on('command.run', { command: /^(nt-developer:)?browser-operation$/ }, async ($, e, next) => {
    const result = await next(e)
    return { ...result, context: [...(result.context ?? []), await browserRulesSection($)] }
  }).catch(($, e, next) => next(e))

  on('agent.spawn', { subagentType:'nt-developer:browser-operator' }, async ($, e, next) => next({ ...e, prompt: `${await browserRulesSection($)}\n\n${e.prompt}` })).catch(($, e, next) => next(e))

  on('tool.call', { tool: /^mcp__nt-developer__(browser_(open|screenshot|record|close|login|replay)|headless_chrome(_start|_stop)?)$/ }, async ($, e) => {
    const result = await handle($, e.tool, e.agentId, e as unknown as ToolInput)
    if (!e.tool.endsWith('browser_open')) return { result }

    return { result, context: [await browserRulesSection($)] }
  })
}
