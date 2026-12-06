/** orca computer の操作コマンド。 */
export const COMPUTER_ACTIONS = ['click', 'scroll', 'drag', 'type-text', 'paste-text', 'press-key', 'hotkey', 'set-value', 'perform-secondary-action'] as const
export type ComputerAction = (typeof COMPUTER_ACTIONS)[number]

/** `orca computer get-app-state` の要素をどこまで返すか。text は文字を含む行、all は全要素、どちらも無ければ操作できる要素だけ。 */
export type AppStateFilter = { text?: string; all?: boolean }

// 役割名は OS の言語に訳されて出る。
const OPERABLE_ROLES = [
  'ボタン',
  'ポップアップボタン',
  'メニューボタン',
  'テキストフィールド',
  'テキスト領域',
  '検索フィールド',
  'リンク',
  'タブ',
  'チェックボックス',
  'ラジオボタン',
  'スライダ',
  'アウトライン行',
  'メニュー項目',
  'コンボボックス',
  'スイッチ',
  '開閉用三角ボタン',
  'button',
  'pop up button',
  'menu button',
  'text field',
  'text area',
  'search field',
  'link',
  'tab',
  'checkbox',
  'check box',
  'radio button',
  'slider',
  'outline row',
  'menu item',
  'combo box',
  'switch',
  'disclosure triangle',
]
const OPERABLE_ROLE = new RegExp(`(^|\\s)(${OPERABLE_ROLES.join('|')})(?=\\s|$)`, 'i')
const OPERABLE_MARK = /\(settable\)|Secondary Actions:/
const EMPTY_CONTAINER = /^(container|グループ|group)$/i
const TREE_LINE = /^(\t*)(\d+) (.*)$/
const TEXT_VALUE = /^(テキスト|text), Value: (.+)$/i

type Element = { depth: number; line: string; body: string }

/** 役割と名前の部分（最初の `,` より前）に操作できる役割名があるか、値を変えられる・別の操作を持つ要素か。 */
function isOperable(body: string): boolean {
  return OPERABLE_ROLE.test(body.split(',')[0] ?? '') || OPERABLE_MARK.test(body)
}

/** 親の行の名前（役割の後ろ、最初の `,` まで）か `Text:` の値が value と同じか。 */
function repeatsParent(parent: string | undefined, value: string): boolean {
  if (parent === undefined) return false
  const [head = '', ...rest] = parent.split(', ')
  return head.endsWith(` ${value}`) || rest.includes(`Text: ${value}`)
}

/** 中身の無い container と、親の行に同じ文字が出ているテキストの行を落とした要素。 */
function meaningfulElements(treeText: string): Element[] {
  const ancestors: string[] = []
  const elements: Element[] = []
  for (const line of treeText.split('\n')) {
    const m = TREE_LINE.exec(line)
    if (m === null) continue
    const depth = (m[1] ?? '').length
    const body = m[3] ?? ''
    ancestors.length = depth
    ancestors[depth] = body
    if (EMPTY_CONTAINER.test(body)) continue
    const value = TEXT_VALUE.exec(body)?.[2]
    if (value !== undefined && repeatsParent(ancestors[depth - 1], value)) continue
    elements.push({ depth, line: `${m[2]} ${body}`, body })
  }
  return elements
}

/** 要素の行を絞る。all のときだけ入れ子の深さを空白1つずつで残す。 */
export function filterTree(treeText: string, filter: AppStateFilter = {}): { lines: string[]; total: number } {
  const elements = meaningfulElements(treeText)
  const total = elements.length
  if (filter.all === true) return { lines: elements.map(e => `${' '.repeat(e.depth)}${e.line}`), total }
  const text = filter.text?.toLowerCase()
  const picked = text === undefined ? elements.filter(e => isOperable(e.body)) : elements.filter(e => e.body.toLowerCase().includes(text))
  return { lines: picked.map(e => e.line), total }
}

function shownLabel(filter: AppStateFilter, shown: number, total: number): string {
  if (filter.all === true) return `全要素（${total} 件）`
  if (filter.text !== undefined) return `「${filter.text}」を含む要素（${shown}/${total} 件）`
  return `操作できる要素だけ（${shown}/${total} 件）`
}

/** get-app-state のテキストの出力を、頭の要約と絞った要素の行にする。頭の要約の後に繰り返すアプリとウィンドウの行は落とす。 */
export function trimAppStateText(stdout: string, filter: AppStateFilter = {}): string {
  const lines = stdout.split('\n')
  const blank = lines.findIndex(l => l.trim() === '')
  const header = (blank === -1 ? lines : lines.slice(0, blank)).filter(l => !TREE_LINE.test(l))
  const { lines: picked, total } = filterTree(stdout, filter)
  return [...header, `  表示: ${shownLabel(filter, picked.length, total)}`, '', ...picked].join('\n')
}

type AppStateJson = { result?: { snapshot?: { treeText?: unknown } } }

/** get-app-state の `--json` の出力の treeText を絞った要素の行に差し替え、note を表示の行に添える。形が違えば undefined。 */
export function trimAppStateJson(stdout: string, filter: AppStateFilter = {}, note = ''): string | undefined {
  try {
    const parsed = JSON.parse(stdout) as AppStateJson
    const snapshot = parsed.result?.snapshot
    if (snapshot === undefined || typeof snapshot.treeText !== 'string') return undefined
    const { lines, total } = filterTree(snapshot.treeText, filter)
    snapshot.treeText = [`表示: ${shownLabel(filter, lines.length, total)}${note}`, ...lines].join('\n')
    return JSON.stringify(parsed, null, 2)
  } catch {
    return undefined
  }
}

/** `--json` の出力から、要素の一覧の文字列と撮った画面の画像のパスを取り出す。形が違えば undefined。 */
export function parseScreenshotJson(stdout: string): { treeText?: string; path: string } | undefined {
  try {
    const parsed = JSON.parse(stdout) as { result?: { snapshot?: { treeText?: unknown }; screenshot?: { path?: unknown } } }
    const path = parsed.result?.screenshot?.path
    if (typeof path !== 'string') return undefined
    const treeText = parsed.result?.snapshot?.treeText
    return typeof treeText === 'string' ? { treeText, path } : { path }
  } catch {
    return undefined
  }
}

/** 操作コマンドの `--json` の出力から、付いてくる画面の情報を落とす。形が違えば undefined。 */
export function dropActionSnapshot(stdout: string): string | undefined {
  try {
    const parsed = JSON.parse(stdout) as { result?: Record<string, unknown> }
    if (parsed.result === undefined || !('snapshot' in parsed.result)) return undefined
    delete parsed.result['snapshot']
    return JSON.stringify(parsed, null, 2)
  } catch {
    return undefined
  }
}
