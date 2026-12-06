import type { EngineInterface, Register } from 'claude-code'
import { bashDenial } from '../guard-bash/register'
import { COMPUTER_ACTIONS, parseScreenshotJson, trimAppStateText, type AppStateFilter, type ComputerAction } from '../shell/app-state'
import { shellQuote } from '../shell/command'
import { run } from '../shell/process'

const STATE_TOOL = 'mcp__nt-developer__computer_state'
const ACTION_TOOL = 'mcp__nt-developer__computer_action'
const shortName = (full: string): string => full.split('__').at(-1) ?? full

/** 入力の名前から orca computer のフラグへの表。 */
const FLAGS = {
  window_id: '--window-id',
  element_index: '--element-index',
  x: '--x',
  y: '--y',
  click_count: '--click-count',
  mouse_button: '--mouse-button',
  modifiers: '--modifiers',
  direction: '--direction',
  pages: '--pages',
  from_element_index: '--from-element-index',
  to_element_index: '--to-element-index',
  from_x: '--from-x',
  from_y: '--from-y',
  to_x: '--to-x',
  to_y: '--to-y',
  key: '--key',
  name: '--action',
} as const

/** 入力した文字はプロセスの引数に残さないよう、標準入力で渡す。 */
const STDIN_FLAGS = { text: '--text-stdin', value: '--value-stdin' } as const

type ActionInput = { app: string; action: ComputerAction; text?: string; value?: string; screenshot?: boolean } & Partial<Record<keyof typeof FLAGS, string | number>>
type Command = { args: string[]; stdin?: string; screenshot?: boolean }
type StateInput = { app: string; window_id?: string | number; screenshot?: boolean } & AppStateFilter

const INT = { type: 'integer' } as const
const STR = { type: 'string' } as const
const SCREENSHOT = { type: 'boolean', description: 'true で画面の画像も撮り、そのパスを返す。canvas 等で要素に文字が出ない画面を見るときに使い、返ったパスを Read で開け' } as const

/** セッションの開始時に Mac アプリの画面操作のツールを登録する。 */
export async function startComputerTools($: EngineInterface): Promise<void> {
  await $.tool.register({
    name: shortName(STATE_TOOL),
    description:
      'Mac アプリの画面の要素を orca computer get-app-state で読む。既定は操作できる要素（ボタン・入力欄・リンク等）だけを返す。本文の文字を探すなら text、全要素が要るなら all: true。要素に文字が出ない画面（canvas 等）は screenshot: true で画像を撮れ。行頭の番号を computer_action の element_index に渡せ。アプリ名は orca computer list-apps で調べろ。',
    inputSchema: {
      type: 'object',
      required: ['app'],
      properties: {
        app: { type: 'string', description: 'アプリ名・bundle ID・pid:N' },
        window_id: INT,
        text: { type: 'string', description: 'この文字を含む要素だけ返す（役割を問わない）' },
        all: { type: 'boolean', description: 'true で全要素を入れ子の深さ付きで返す' },
        screenshot: SCREENSHOT,
      },
    },
  })
  await $.tool.register({
    name: shortName(ACTION_TOOL),
    description:
      'Mac アプリを orca computer で操作し、成否だけを返す（screenshot: true なら操作後の画面の画像のパスも返す）。送信・購入・削除・設定の変更は、ユーザーに頼まれていなければ実行前に確かめろ。要素は computer_state の番号を element_index に、座標はウィンドウ内の x・y で指せ。type-text・paste-text は text、press-key・hotkey は key（hotkey は Command+Shift+T の形）、set-value は value、perform-secondary-action は name、scroll は direction、drag は from_*・to_* を渡せ。',
    inputSchema: {
      type: 'object',
      required: ['app', 'action'],
      properties: {
        app: { type: 'string', description: 'アプリ名・bundle ID・pid:N' },
        action: { type: 'string', enum: [...COMPUTER_ACTIONS] },
        window_id: INT,
        element_index: INT,
        x: INT,
        y: INT,
        click_count: INT,
        mouse_button: { type: 'string', enum: ['left', 'right', 'middle'] },
        modifiers: STR,
        direction: { type: 'string', enum: ['up', 'down', 'left', 'right'] },
        pages: INT,
        from_element_index: INT,
        to_element_index: INT,
        from_x: INT,
        from_y: INT,
        to_x: INT,
        to_y: INT,
        text: STR,
        key: STR,
        value: STR,
        name: STR,
        screenshot: SCREENSHOT,
      },
    },
  })
}

/** Bash と同じ検査を通してから orca computer を実行し、止められた・失敗したら理由をそのまま返す。 */
async function computer($: EngineInterface, agentId: string | undefined, { args, stdin, screenshot }: Command): Promise<{ ok: boolean; text: string }> {
  const argv = ['orca', 'computer', ...args, screenshot === true ? '--json' : '--no-screenshot']
  const command = argv.map(a => (/^[A-Za-z0-9@:/._=+-]+$/.test(a) ? a : shellQuote(a))).join(' ')
  const denied = await bashDenial($, { command, ...(agentId === undefined ? {} : { agentId }) })
  if (denied !== undefined) return { ok: false, text: denied }
  const r = await run($, argv, { timeoutMs: 60_000, ...(stdin === undefined ? {} : { stdin }) })
  if (r.ok) return { ok: true, text: r.stdout }
  return { ok: false, text: [r.stdout, r.stderr].map(s => s.trim()).filter(Boolean).join('\n') || `orca computer ${args[0] ?? ''} が失敗した（終了コード ${r.exitCode}）` }
}

const imageLine = (path: string): string => `画面の画像: ${path}（Read で開け）`

async function readState($: EngineInterface, agentId: string | undefined, input: StateInput): Promise<string> {
  const window = input.window_id === undefined ? [] : ['--window-id', String(input.window_id)]
  const r = await computer($, agentId, { args: ['get-app-state', '--app', input.app, ...window], ...(input.screenshot === true ? { screenshot: true } : {}) })
  if (!r.ok) return r.text
  const filter = { ...(input.text === undefined ? {} : { text: input.text }), ...(input.all === undefined ? {} : { all: input.all }) }
  if (input.screenshot !== true) return trimAppStateText(r.text, filter)
  const shot = parseScreenshotJson(r.text)
  if (shot === undefined) return r.text
  return [trimAppStateText(shot.treeText ?? '', filter), imageLine(shot.path)].join('\n')
}

/** 操作の引数を orca computer のコマンドと標準入力にする。 */
function actionCommand(input: ActionInput): Command {
  const flags = Object.entries(FLAGS).flatMap(([key, flag]) => {
    const value = input[key as keyof typeof FLAGS]
    return value === undefined ? [] : [flag, String(value)]
  })
  const piped = (['text', 'value'] as const).find(key => input[key] !== undefined)
  const args = [input.action, '--app', input.app, ...flags]
  const screenshot = input.screenshot === true ? { screenshot: true } : {}
  if (piped === undefined) return { args, ...screenshot }
  return { args: [...args, STDIN_FLAGS[piped]], stdin: input[piped] ?? '', ...screenshot }
}

async function act($: EngineInterface, agentId: string | undefined, input: ActionInput): Promise<string> {
  if (!COMPUTER_ACTIONS.includes(input.action)) return `action は ${COMPUTER_ACTIONS.join(' / ')} のどれかにしろ: ${String(input.action)}`
  const r = await computer($, agentId, actionCommand(input))
  if (!r.ok) return r.text
  if (input.screenshot !== true) return r.text.trim()
  const shot = parseScreenshotJson(r.text)
  return shot === undefined ? r.text : `操作した\n${imageLine(shot.path)}`
}

export const register: Register = on => {
  on('tool.call', { tool: STATE_TOOL }, async ($, e) => ({ result: await readState($, e.agentId, e as unknown as StateInput) }))
  on('tool.call', { tool: ACTION_TOOL }, async ($, e) => ({ result: await act($, e.agentId, e as unknown as ActionInput) }))
}
