import type { On } from 'claude-code'
import { describe, expect, mock, test, type Engine } from 'claude-code/testing'
import { ran, stubEngine } from '../testing'

const json = (result: unknown) => ran(JSON.stringify({ result }))

type BrowserOptions = {
  viewportFails?: boolean
  closeFails?: boolean
  /** tab close が JSON で返すエラーコード。 */
  closeError?: string
  /** tab profile delete がエラーを返す。 */
  deleteFails?: boolean
  /** tab profile list に開いたタブのプロファイルが無い。 */
  profileGone?: boolean
  /** orca screenshot が画像を base64 ではなく一時ファイルのパスで返す。 */
  shotPath?: string
  /** 本体の claude.local.json の browser.viewport。 */
  viewport?: { width: number; height: number }
  /** orca eval が返す画面の内側の大きさ。 */
  inner?: string
  /** スクリーンショットの保存先が git の管理するリポジトリの中か。ignored なら無視される場所。 */
  savedIn?: 'repo' | 'ignored'
  /** 本体の claude.local.json の browser.login.form。 */
  form?: Record<string, unknown>
  /** 本体の claude.local.json の browser.login.command。 */
  command?: string[]
  /** browser.login.command を実行したときの stdout と終了コード。 */
  commandOutput?: { stdout: string; exitCode?: number }
  /** browser.login.command を実行したフォルダを入れていく。 */
  commandCwds?: string[]
  /** Laravel 方式の docker compose exec が出す stdout。 */
  laravelSession?: string
  /** ログイン画面への入力の式を評価した結果。 */
  filled?: string
  /** 今のタブの URL を聞かれるたびに先頭から返す。最後の1つは残し続ける。 */
  urls?: string[]
  /** mod が叩く orca snapshot が返す要素。 */
  refs?: Record<string, { role: string; name: string }>
  /** Bash で実行したコマンドの stdout。 */
  bash?: (command: string) => string
  /** 読み書きするファイル。ここに無いパスは従来どおりに答える。 */
  files?: Map<string, string>
  /** headless の Chrome の goto を失敗させる。 */
  chromeGotoFails?: boolean
  /** ffmpeg が入っていない。 */
  noFfmpeg?: boolean
  /** 書き出した動画の大きさ（バイト）。 */
  videoBytes?: number
  /** ffmpeg の書き直しを失敗させる。 */
  ffmpegFails?: boolean
}

/** orca と headless の Chrome の起動・操作に答え、実行したコマンドを返す。 */
function browserEngine(on: On, options: BrowserOptions = {}): string[][] {
  mock.clock(on)
  stubEngine(on)
  const runs: string[][] = []
  const urls = [...(options.urls ?? ['https://x/home'])]
  const nextUrl = () => (urls.length > 1 ? urls.shift() : urls[0]) ?? ''
  on('env.get', () => ({ value: undefined }))
  on('session.cwd', () => ({ value: '/repo' }))
  on('fs.exists', () => ({ value: true }))
  on('fs.stat', () => ({ value: { kind: 'dir', size: options.videoBytes ?? 0, mtimeMs: 0, isLink: false } }))
  let videoPath = ''
  on('fs.write', ($, e) => {
    options.files?.set(e.path, e.text)
    return { value: undefined }
  })
  on('fs.read', ($, e) => {
    const file = options.files?.get(e.path)
    if (file !== undefined) return { value: file }
    if (e.path === '/repo/claude.local.json') {
      if (options.viewport === undefined && options.form === undefined && options.command === undefined) return { deny: 'ENOENT' }
      return { value: JSON.stringify({ browser: { viewport: options.viewport, login: { form: options.form, command: options.command } } }) }
    }
    return { value: '123\n' }
  })
  on('process.run', ($, e) => {
    const argv = [...e.argv]
    runs.push(argv)
    const sub = argv.slice(1, 4).join(' ')
    if (argv[0] === 'git' && argv.includes('--git-common-dir')) return ran('/repo/.git\n')
    if (argv[0] === 'git' && argv.includes('--show-toplevel')) return options.savedIn === undefined ? ran('', 128) : ran('/repo\n')
    if (argv[0] === 'git' && argv.includes('check-ignore')) return ran('', options.savedIn === 'ignored' ? 0 : 1)
    if (options.laravelSession !== undefined && argv[0] === 'docker') return ran(options.laravelSession)
    if (options.command !== undefined && argv[0] === options.command[0]) options.commandCwds?.push(e.init?.cwd ?? '')
    if (options.command !== undefined && argv[0] === options.command[0]) return ran(options.commandOutput?.stdout ?? '', options.commandOutput?.exitCode ?? 0, 'session=leaked')
    if (sub === 'cookie set --name') return json({ set: true })
    if (argv[0] === 'pwd') return ran(`${e.init?.cwd ?? ''}\n`)
    if (argv[1] === 'eval' && argv[3]?.includes('submit')) return json({ result: options.filled ?? 'submitted' })
    if (argv[1] === 'eval') return json({ result: options.inner ?? '[1920,1080]' })
    if (argv[1] === 'snapshot') return json({ refs: options.refs ?? {} })
    if (argv[1] === 'exec' && argv[3]?.startsWith('record start ')) {
      videoPath = argv[3].slice('record start '.length)
      return json({ started: true, path: videoPath })
    }
    if (argv[1] === 'exec' && argv[3] === 'record stop') return json({ path: videoPath })
    if (argv[0] === 'which') return ran('', options.noFfmpeg ? 1 : 0)
    if (argv[0] === 'ffmpeg' && options.ffmpegFails) return ran('', 1, '壊れている')
    if (sub === 'tab show --page') return json({ tab: { url: nextUrl() } })
    if (sub.startsWith('tab profile create')) return json({ profile: { id: 'f1' } })
    if (sub.startsWith('tab create')) return json({ browserPageId: 'p1' })
    if (argv[1] === 'viewport') return options.viewportFails ? ran('', 1, 'だめ') : json({})
    if (argv[1] === 'screenshot' || argv[1] === 'full-screenshot') return json(options.shotPath === undefined ? { data: 'aGk=' } : { format: 'png', path: options.shotPath })
    if (options.closeError !== undefined && sub === 'tab close --page') return ran(JSON.stringify({ ok: false, error: { code: options.closeError } }), 1)
    if (options.deleteFails && sub === 'tab profile delete') return ran(JSON.stringify({ ok: false, error: { code: 'runtime_error' } }), 1)
    if (sub === 'tab profile list') return json({ profiles: options.profileGone ? [{ id: 'default' }] : [{ id: 'default' }, { id: 'f1' }] })
    if (options.closeFails && sub === 'tab close --page') return ran('', 1, 'だめ')
    if (options.closeFails && argv[0] === 'rm') return ran('', 1, 'だめ')
    if (argv[0] === 'mktemp') return ran('/tmp/headless-chrome.x\n')
    if (argv[0] === 'node' && argv[3] === 'eval' && argv[4]?.includes('submit')) return ran(`${JSON.stringify(options.filled ?? 'submitted')}\n`)
    if (argv[0] === 'node' && argv[3] === 'eval' && argv[4] === 'location.href') return ran(`${JSON.stringify(nextUrl())}\n`)
    if (argv[0] === 'node' && argv[3] === 'eval') return ran('[1920,1080]\n')
    if (argv[0] === 'node' && argv[3] === 'goto' && options.chromeGotoFails) return ran('', 1, '開けなかった: net::ERR_CONNECTION_REFUSED')
    if (argv[0] === 'kill' && argv[1] === '-0') return ran('', 1)
    if (['orca', 'node', 'bash', 'sleep', 'kill', 'rm', 'base64', 'mkdir', 'ffmpeg', 'mv'].includes(argv[0] ?? '') === false) return ran('', 1)
    return json({})
  })
  on('tool.call', ($, e) => ({ result: { stdout: options.bash?.(String((e as { command?: unknown }).command ?? '')) ?? '', stderr: '' } }) as never)
  return runs
}

const use = async ($: Engine, tool: string, input: Record<string, unknown> = {}) => $.tool.call({ tool: `mcp__nt-developer__${tool}`, ...input } as never)
const bash = async ($: Engine, command: string) => $.tool.call({ tool: 'Bash', command } as never)

const SEND = { role: 'button', name: '送信' }
const MAIL = { role: 'textbox', name: 'メール' }
const closed = (runs: string[][]) => runs.filter(a => a[1] === 'tab' && (a[2] === 'close' || a[3] === 'delete')).map(a => a.slice(1, 5).join(' '))

describe('ブラウザのツール', () => {
  test('browser-operation か artifact を起動するまでメインのループでは使えない', async ($, on) => {
    browserEngine(on)
    expect((await use($, 'browser_open', { url: 'https://x' })).deny).toContain('browser-operation skill')
    expect((await use($, 'browser_open', { url: 'https://x', agentId: 'a1' })).deny).toBeUndefined()
    await $.tool.call({ tool: 'Skill', skill: 'artifact' })
    expect((await use($, 'browser_open', { url: 'https://x' })).deny).toBeUndefined()
  })

  test('使い捨てのプロファイルでタブを開いて画面サイズを固定し、page だけを返す', async ($, on) => {
    const runs = browserEngine(on)
    await $.tool.call({ tool: 'Skill', skill: 'browser-operation' })
    const result = await use($, 'browser_open', { url: 'https://x', width: 393, height: 852 })
    expect(String(result.result)).toContain('page=p1')
    expect(runs.find(a => a[1] === 'viewport')).toEqual(['orca', 'viewport', '--width', '393', '--height', '852', '--page', 'p1', '--json'])
  })

  test('worktree を渡せばそのワークツリーにタブを付け、省けば付けない', async ($, on) => {
    const runs = browserEngine(on)
    await $.tool.call({ tool: 'Skill', skill: 'browser-operation' })
    await use($, 'browser_open', { url: 'https://x', worktree: '/wt/a' })
    await use($, 'browser_open', { url: 'https://y' })
    const creates = runs.filter(a => a[1] === 'tab' && a[2] === 'create')
    expect(creates[0]).toEqual(['orca', 'tab', 'create', '--url', 'https://x', '--profile', 'f1', '--worktree', 'path:/wt/a', '--json'])
    expect(creates[1]).not.toContain('--worktree')
  })

  test('画面サイズを固定できなければ開いたタブとプロファイルを片付ける', async ($, on) => {
    const runs = browserEngine(on, { viewportFails: true })
    await $.tool.call({ tool: 'Skill', skill: 'browser-operation' })
    expect(String((await use($, 'browser_open', { url: 'https://x' })).result)).toContain('閉じた')
    expect(closed(runs)).toEqual(['tab close --page p1', 'tab profile delete --profile'])
  })

  test('page だけで閉じ、プロファイルも消す', async ($, on) => {
    const runs = browserEngine(on)
    await $.tool.call({ tool: 'Skill', skill: 'browser-operation' })
    await use($, 'browser_open', { url: 'https://x' })
    expect(String((await use($, 'browser_close', { page: 'p1' })).result)).toBe('閉じた: page=p1')
    expect(closed(runs)).toEqual(['tab close --page p1', 'tab profile delete --profile'])
    expect(String((await use($, 'browser_close', { page: 'p1' })).result)).toContain('開いたタブではない')
  })

  test('閉じるのに失敗したタブと Chrome は記録に残し、閉じ直せる', async ($, on) => {
    browserEngine(on, { closeFails: true })
    await $.tool.call({ tool: 'Skill', skill: 'browser-operation' })
    await use($, 'browser_open', { url: 'https://x' })
    await use($, 'headless_chrome_start')
    expect(String((await use($, 'browser_close', { page: 'p1' })).result)).toContain('閉じられなかった')
    expect(String((await use($, 'browser_close', { page: 'p1' })).result)).toContain('閉じられなかった')
    expect(String((await use($, 'headless_chrome_stop', { folder: '/tmp/headless-chrome.x' })).result)).toContain('止められなかった')
    expect(String((await use($, 'headless_chrome_stop', { folder: '/tmp/headless-chrome.x' })).result)).toContain('止められなかった')
  })

  test('headless の Chrome を指定のサイズで起動し、操作は起動したフォルダにだけ送る', async ($, on) => {
    const runs = browserEngine(on)
    await $.tool.call({ tool: 'Skill', skill: 'browser-operation' })
    expect(String((await use($, 'headless_chrome_start')).result)).toContain('chrome=/tmp/headless-chrome.x')
    expect(runs.some(a => a[0] === 'bash' && a.includes('--window-size=1920,1080'))).toBe(true)
    await use($, 'headless_chrome', { folder: '/tmp/headless-chrome.x', action: 'goto', arg: 'https://x' })
    expect(runs.some(a => a[0] === 'node' && a[2] === '/tmp/headless-chrome.x' && a[3] === 'goto' && a[4] === 'https://x')).toBe(true)
    expect(String((await use($, 'headless_chrome', { folder: '/tmp/other', action: 'goto', arg: 'https://x' })).result)).toContain('作ったフォルダではない')
  })

  test('headless の Chrome と一緒に、Claude Code が終わったら Chrome を止める見張りを立てる', async ($, on) => {
    const runs = browserEngine(on)
    await $.tool.call({ tool: 'Skill', skill: 'browser-operation' })
    await use($, 'headless_chrome_start')
    expect(runs.find(a => a[0] === 'bash' && a.includes('--headless'))?.[2]).toContain('nohup bash -c "$NT_WATCH" watch "$PPID" "$!" "$NT_DIR"')
  })

  test('撮った画面を base64 から戻して保存する', async ($, on) => {
    const runs = browserEngine(on)
    await $.tool.call({ tool: 'Skill', skill: 'browser-operation' })
    expect(String((await use($, 'browser_screenshot', { page: 'p1', path: '/s/a.png' })).result)).toBe('保存した: /s/a.png')
    expect(runs.find(a => a[0] === 'base64')).toEqual(['base64', '-d', '-o', '/s/a.png'])
    const hide = runs.findIndex(a => a.some(w => w.includes('.phpdebugbar')))
    expect(hide).toBeGreaterThan(-1)
    expect(hide).toBeLessThan(runs.findIndex(a => a.includes('screenshot')))
  })

  test('一時ファイルのパスで返った画面を保存先へ移す', async ($, on) => {
    const runs = browserEngine(on, { shotPath: '/tmp/orca/x.png' })
    await $.tool.call({ tool: 'Skill', skill: 'browser-operation' })
    expect(String((await use($, 'browser_screenshot', { page: 'p1', path: '/s/a.png', full: true })).result)).toBe('保存した: /s/a.png')
    expect(runs.find(a => a[0] === 'mv')).toEqual(['mv', '/tmp/orca/x.png', '/s/a.png'])
    expect(runs.some(a => a[0] === 'base64')).toBe(false)
  })

  test('閉じるときにエラーが返っても、タブもプロファイルも既に無ければ閉じたとみなす', async ($, on) => {
    browserEngine(on, { closeError: 'browser_tab_not_found', deleteFails: true, profileGone: true })
    await $.tool.call({ tool: 'Skill', skill: 'browser-operation' })
    await use($, 'browser_open', { url: 'https://x' })
    expect(String((await use($, 'browser_close', { page: 'p1' })).result)).toBe('閉じた: page=p1')
  })

  test('プロファイルが一覧に残っていれば閉じられなかったとして記録に残す', async ($, on) => {
    browserEngine(on, { deleteFails: true })
    await $.tool.call({ tool: 'Skill', skill: 'browser-operation' })
    await use($, 'browser_open', { url: 'https://x' })
    expect(String((await use($, 'browser_close', { page: 'p1' })).result)).toContain('閉じられなかった')
    expect(String((await use($, 'browser_close', { page: 'p1' })).result)).toContain('閉じられなかった')
  })

  test('タブが無い以外のエラーで tab close が失敗したら閉じたとみなさない', async ($, on) => {
    browserEngine(on, { closeError: 'runtime_error', profileGone: true })
    await $.tool.call({ tool: 'Skill', skill: 'browser-operation' })
    await use($, 'browser_open', { url: 'https://x' })
    expect(String((await use($, 'browser_close', { page: 'p1' })).result)).toContain('閉じられなかった')
  })

  test('サイズを渡さなければ claude.local.json の browser.viewport で開き、headless の Chrome も同じサイズで起動する', async ($, on) => {
    const runs = browserEngine(on, { viewport: { width: 1440, height: 900 } })
    await $.tool.call({ tool: 'Skill', skill: 'browser-operation' })
    await use($, 'browser_open', { url: 'https://x' })
    expect(runs.find(a => a[1] === 'viewport')).toEqual(['orca', 'viewport', '--width', '1440', '--height', '900', '--page', 'p1', '--json'])
    await use($, 'headless_chrome_start')
    expect(runs.some(a => a[0] === 'bash' && a.includes('--window-size=1440,900'))).toBe(true)
  })

  test('画面の内側が固定したサイズと違えば撮らず、headless の Chrome で撮り直させる', async ($, on) => {
    const runs = browserEngine(on, { inner: '[1920,960]' })
    await $.tool.call({ tool: 'Skill', skill: 'browser-operation' })
    await use($, 'browser_open', { url: 'https://x' })
    expect(String((await use($, 'browser_screenshot', { page: 'p1', path: '/s/a.png' })).result)).toContain('headless_chrome_start')
    expect(runs.some(a => a[1] === 'screenshot')).toBe(false)
  })

  test('画面の内側が固定したサイズと同じなら撮る', async ($, on) => {
    browserEngine(on)
    await $.tool.call({ tool: 'Skill', skill: 'browser-operation' })
    await use($, 'browser_open', { url: 'https://x' })
    expect(String((await use($, 'browser_screenshot', { page: 'p1', path: '/s/a.png' })).result)).toBe('保存した: /s/a.png')
  })

  test('保存先が git の管理するリポジトリの中なら撮らない', async ($, on) => {
    browserEngine(on, { savedIn: 'repo' })
    await $.tool.call({ tool: 'Skill', skill: 'browser-operation' })
    expect(String((await use($, 'browser_screenshot', { page: 'p1', path: 'docs/a.png' })).result)).toContain('リポジトリ（/repo）の中')
  })

  test('保存先が git の無視する場所なら撮る', async ($, on) => {
    browserEngine(on, { savedIn: 'ignored' })
    await $.tool.call({ tool: 'Skill', skill: 'browser-operation' })
    expect(String((await use($, 'browser_screenshot', { page: 'p1', path: '/repo/plans/a/実装前/a.png' })).result)).toBe('保存した: /repo/plans/a/実装前/a.png')
  })

  test('サブエージェントが閉じ忘れたタブと Chrome は、そのエージェントの終わりに閉じる', async ($, on) => {
    const runs = browserEngine(on)
    on('turn.complete', () => ({ text: '' }))
    await use($, 'browser_open', { url: 'https://x', agentId: 'a1' })
    await use($, 'headless_chrome_start', { agentId: 'a1' })
    await $.turn.complete({ answer: '', reason: 'answer', agentId: 'b2' } as never)
    expect(closed(runs)).toEqual([])
    await $.turn.complete({ answer: '', reason: 'answer', agentId: 'a1' } as never)
    expect(closed(runs)).toEqual(['tab close --page p1', 'tab profile delete --profile'])
    expect(runs.some(a => a[0] === 'rm' && a[2] === '/tmp/headless-chrome.x')).toBe(true)
  })

  test('メインが閉じ忘れたタブは、ターンの終わりでは閉じずセッションの終わりに閉じる', async ($, on) => {
    const runs = browserEngine(on)
    on('turn.complete', () => ({ text: '' }))
    on('session.end', () => ({ sessionId: 's1' }) as never)
    await $.tool.call({ tool: 'Skill', skill: 'browser-operation' })
    await use($, 'browser_open', { url: 'https://x' })
    await $.turn.complete({ answer: '', reason: 'answer' } as never)
    expect(closed(runs)).toEqual([])
    await $.session.end({ reason: 'exit' } as never)
    expect(closed(runs)).toEqual(['tab close --page p1', 'tab profile delete --profile'])
  })

  test('form: true なら claude.local.json の browser.login.form のログイン画面に入力・送信してから url を開き、入力した値を返さない', async ($, on) => {
    const form = { url: 'https://x/login', fields: { '#email': 'a@x', '#password': 'secret' }, submit: 'button[type=submit]' }
    const runs = browserEngine(on, { form })
    await $.tool.call({ tool: 'Skill', skill: 'browser-operation' })
    const result = String((await use($, 'browser_login', { form: true, url: 'https://x/home', page: 'p1' })).result)
    expect(result).toBe('ログインした: https://x/home')
    expect(result).not.toContain('secret')
    const gotos = runs.filter(a => a[1] === 'goto').map(a => a[3])
    expect(gotos).toEqual(['https://x/login', 'https://x/home'])
    expect(runs.some(a => a[1] === 'eval' && a[3]?.includes('"#password":"secret"'))).toBe(true)
    expect(runs.some(a => a[0] === 'docker')).toBe(false)
  })

  test('form の設定が無ければログインせず、足すよう案内する', async ($, on) => {
    const runs = browserEngine(on)
    await $.tool.call({ tool: 'Skill', skill: 'browser-operation' })
    expect(String((await use($, 'browser_login', { form: true, url: 'https://x/home', page: 'p1' })).result)).toContain('browser.login.form')
    expect(runs.some(a => a[1] === 'goto')).toBe(false)
  })

  test('ログイン画面に入力欄が無ければ、どのセレクタが無いかだけを返す', async ($, on) => {
    browserEngine(on, { form: { url: 'https://x/login', fields: { '#email': 'a@x' }, submit: 'button' }, filled: 'missing:#email' })
    await $.tool.call({ tool: 'Skill', skill: 'browser-operation' })
    expect(String((await use($, 'browser_login', { form: true, url: 'https://x/home', page: 'p1' })).result)).toBe('ログイン画面に要素が無い: #email')
  })

  test('送信後に URL が変わるまで待ってから url を開き、ログイン画面へ戻されたら失敗を返す', async ($, on) => {
    const form = { url: 'https://x/signin', fields: { '#email': 'a@x' }, submit: 'button' }
    const runs = browserEngine(on, { form, urls: ['https://x/signin/', 'https://x/signin/', 'https://x/signin?next=%2Fhome'] })
    await $.tool.call({ tool: 'Skill', skill: 'browser-operation' })
    expect(String((await use($, 'browser_login', { form: true, url: 'https://x/home', page: 'p1' })).result)).toBe('ログイン画面へ戻された: https://x/signin?next=%2Fhome')
    expect(runs.filter(a => a[0] === 'sleep').length).toBe(1)
  })

  test('command: true なら browser.login.command の {user} を置き換えて実行し、出力の name=value の行を全部 httpOnly を付けずに Cookie として入れ、値を返さない', async ($, on) => {
    const command = ['go', 'run', './cmd/batch', 'dev-session', '{user}']
    const runs = browserEngine(on, { command, commandOutput: { stdout: 'go: downloading x v1.0\nsession=abc123\nXSRF-TOKEN=tok%3D\n' } })
    await $.tool.call({ tool: 'Skill', skill: 'browser-operation' })
    const result = String((await use($, 'browser_login', { command: true, user: 'a@x', url: 'https://x/home', page: 'p1' })).result)
    expect(result).toBe('ログインした: https://x/home')
    expect(result).not.toContain('abc123')
    expect(runs.find(a => a[0] === 'go')).toEqual(['go', 'run', './cmd/batch', 'dev-session', 'a@x'])
    const cookies = runs.filter(a => a[1] === 'cookie')
    expect(cookies.map(a => [a[4], a[6]])).toEqual([['session', 'abc123'], ['XSRF-TOKEN', 'tok%3D']])
    expect(cookies.every(a => !a.includes('--httpOnly') && a.includes('--secure'))).toBe(true)
    expect(runs.filter(a => a[1] === 'goto').map(a => a[3])).toEqual(['https://x/home'])
  })

  test('command は repo を渡されてもワークツリーの根で実行する', async ($, on) => {
    const commandCwds: string[] = []
    browserEngine(on, { command: ['go', '{user}'], commandOutput: { stdout: 'session=abc123\n' }, commandCwds, savedIn: 'repo' })
    await $.tool.call({ tool: 'Skill', skill: 'browser-operation' })
    await use($, 'browser_login', { command: true, user: 'a@x', url: 'https://x/home', page: 'p1', repo: '/tmp/x' })
    expect(commandCwds).toEqual(['/repo'])
  })

  test('Laravel 方式は Orca でも headless の Chrome でも httpOnly を付けて Cookie を入れる', async ($, on) => {
    const runs = browserEngine(on, { laravelSession: 'laravel_session\nabc123\n' })
    await $.tool.call({ tool: 'Skill', skill: 'browser-operation' })
    const input = { repo: '/repo', service: 'app', guard: 'web', user: '1', url: 'https://x/home' }
    expect(String((await use($, 'browser_login', { ...input, page: 'p1' })).result)).toBe('ログインした: https://x/home')
    expect(runs.find(a => a[1] === 'cookie')).toContain('--httpOnly')
    await use($, 'headless_chrome_start')
    expect(String((await use($, 'browser_login', { ...input, chrome: '/tmp/headless-chrome.x' })).result)).toBe('ログインした: https://x/home')
    expect(runs.find(a => a[0] === 'node' && a[3] === 'cookie')?.slice(4)).toEqual(['laravel_session', 'x', 'secure', 'httponly'])
  })

  test('headless の Chrome でも command でログインする', async ($, on) => {
    const runs = browserEngine(on, { command: ['go', '{user}'], commandOutput: { stdout: 'session=abc123\n' } })
    await $.tool.call({ tool: 'Skill', skill: 'browser-operation' })
    await use($, 'headless_chrome_start')
    expect(String((await use($, 'browser_login', { command: true, user: 'a@x', url: 'http://localhost/home', chrome: '/tmp/headless-chrome.x' })).result)).toBe('ログインした: https://x/home')
    expect(runs.find(a => a[0] === 'node' && a[3] === 'cookie')).toEqual(['node', expect.stringContaining('cdp.mjs'), '/tmp/headless-chrome.x', 'cookie', 'session', 'localhost'])
  })

  test('command のコマンドが失敗したら、出力も Cookie の値も返さない', async ($, on) => {
    const runs = browserEngine(on, { command: ['go', '{user}'], commandOutput: { stdout: 'session=abc123\n', exitCode: 1 } })
    await $.tool.call({ tool: 'Skill', skill: 'browser-operation' })
    const result = String((await use($, 'browser_login', { command: true, user: 'a@x', url: 'https://x/home', page: 'p1' })).result)
    expect(result).toBe('ログインのコマンドが失敗した（終了コード 1）。')
    expect(runs.some(a => a[1] === 'cookie')).toBe(false)
  })

  test('command の出力に name=value の行が無ければ失敗を返す', async ($, on) => {
    browserEngine(on, { command: ['go', '{user}'], commandOutput: { stdout: 'ビルド中\n' } })
    await $.tool.call({ tool: 'Skill', skill: 'browser-operation' })
    expect(String((await use($, 'browser_login', { command: true, user: 'a@x', url: 'https://x/home', page: 'p1' })).result)).toContain('name=value')
  })

  test('command の設定が無ければ何も実行せず、足すよう案内する', async ($, on) => {
    const runs = browserEngine(on)
    await $.tool.call({ tool: 'Skill', skill: 'browser-operation' })
    expect(String((await use($, 'browser_login', { command: true, user: 'a@x', url: 'https://x/home', page: 'p1' })).result)).toContain('browser.login.command')
    expect(runs.some(a => a[1] === 'cookie' || a[1] === 'goto')).toBe(false)
  })

  test('headless の Chrome でも form でログインする', async ($, on) => {
    const form = { url: 'https://x/login', fields: { '#email': 'a@x' }, submit: 'button' }
    const runs = browserEngine(on, { form, urls: ['https://x/login', 'https://x/dashboard', 'https://x/home'] })
    await $.tool.call({ tool: 'Skill', skill: 'browser-operation' })
    await use($, 'headless_chrome_start')
    expect(String((await use($, 'browser_login', { form: true, url: 'https://x/home', chrome: '/tmp/headless-chrome.x' })).result)).toBe('ログインした: https://x/home')
    expect(runs.filter(a => a[0] === 'node' && a[3] === 'goto').map(a => a[4])).toEqual(['https://x/login', 'https://x/home'])
    expect(String((await use($, 'browser_login', { form: true, url: 'https://x/home', chrome: '/tmp/other' })).result)).toContain('作ったフォルダではない')
  })
})

describe('操作の記録と再生', () => {
  const recordingOf = (steps: unknown[]) => JSON.stringify({ start: { url: 'https://x', width: 1920, height: 1080 }, steps })

  test('browser_open のタブへの orca の操作を、要素は直前の snapshot の role と name にして record に書き出す', async ($, on) => {
    const files = new Map<string, string>()
    browserEngine(on, { files, bash: c => (c.includes('snapshot') ? JSON.stringify({ ok: true, result: { refs: { e1: MAIL, e2: SEND } } }) : '{"ok":true}') })
    await $.tool.call({ tool: 'Skill', skill: 'browser-operation' })
    await use($, 'browser_open', { url: 'https://x' })
    await bash($, 'orca snapshot --page p1')
    await bash($, 'orca fill --element @e1 --value "a b" --page p1')
    await bash($, 'orca click --element e2 --page p1 && orca wait --text 完了 --page p1')
    await use($, 'browser_screenshot', { page: 'p1', path: '/s/after/a.png', full: true })
    const closedText = String((await use($, 'browser_close', { page: 'p1', record: '/s/r.json' })).result)
    expect(JSON.parse(files.get('/s/r.json') ?? '{}')).toEqual({
      start: { url: 'https://x', width: 1920, height: 1080 },
      steps: [
        { do: 'fill', flags: { '--value': 'a b' }, targets: { '--element': MAIL } },
        { do: 'click', flags: {}, targets: { '--element': SEND } },
        { do: 'wait', flags: { '--text': '完了' } },
        { do: 'screenshot', file: 'a.png', full: true },
      ],
    })
    expect(closedText).toBe('記録を書き出した: /s/r.json（4 操作）\n閉じた: page=p1')
  })

  test('直前の snapshot に無い要素を操作したら、記録を書き出さない', async ($, on) => {
    const files = new Map<string, string>()
    browserEngine(on, { files })
    await $.tool.call({ tool: 'Skill', skill: 'browser-operation' })
    await use($, 'browser_open', { url: 'https://x' })
    await bash($, 'orca click --element @e9 --page p1')
    expect(String((await use($, 'browser_close', { page: 'p1', record: '/s/r.json' })).result)).toContain('@e9 が直前の snapshot に無い')
    expect(files.has('/s/r.json')).toBe(false)
  })

  test('記録の保存先がリポジトリの中なら書き出さず、閉じずに呼び直させる', async ($, on) => {
    const files = new Map<string, string>()
    const runs = browserEngine(on, { files, savedIn: 'repo' })
    await $.tool.call({ tool: 'Skill', skill: 'browser-operation' })
    await use($, 'browser_open', { url: 'https://x' })
    expect(String((await use($, 'browser_close', { page: 'p1', record: 'docs/r.json' })).result)).toContain('まだ閉じていない')
    expect(files.size).toBe(0)
    expect(closed(runs)).toEqual([])
  })

  test('snapshot をほかの orca のコマンドとつなぐと要素を引けないので、後の要素の操作で記録を書き出せなくする', async ($, on) => {
    const files = new Map<string, string>()
    browserEngine(on, { files, bash: () => JSON.stringify({ ok: true, result: { refs: { e1: SEND } } }) })
    await $.tool.call({ tool: 'Skill', skill: 'browser-operation' })
    await use($, 'browser_open', { url: 'https://x' })
    await bash($, 'orca snapshot --page p1')
    await bash($, 'orca goto --url https://x/b --page p1 && orca snapshot --page p1')
    await bash($, 'orca click --element @e1 --page p1')
    expect(String((await use($, 'browser_close', { page: 'p1', record: '/s/r.json' })).result)).toContain('@e1 が直前の snapshot に無い')
    expect(files.has('/s/r.json')).toBe(false)
  })

  test('つないだ orca のコマンドの途中で失敗したら、記録を書き出せなくする', async ($, on) => {
    const files = new Map<string, string>()
    browserEngine(on, { files, bash: c => (c.includes('snapshot') ? JSON.stringify({ ok: true, result: { refs: { e1: MAIL, e2: SEND } } }) : '{"ok":true}\n{"ok":false}') })
    await $.tool.call({ tool: 'Skill', skill: 'browser-operation' })
    await use($, 'browser_open', { url: 'https://x' })
    await bash($, 'orca snapshot --page p1')
    await bash($, 'orca fill --element @e1 --value a --page p1 && orca click --element @e2 --page p1')
    expect(String((await use($, 'browser_close', { page: 'p1', record: '/s/r.json' })).result)).toContain('途中で失敗した')
  })

  test('空の値の --value と値の無いフラグを分けて記録し、再生で空の値を渡す', async ($, on) => {
    const files = new Map<string, string>()
    browserEngine(on, { files, refs: { e4: MAIL }, bash: c => (c.includes('snapshot') ? JSON.stringify({ ok: true, result: { refs: { e1: MAIL } } }) : '{"ok":true}') })
    await $.tool.call({ tool: 'Skill', skill: 'browser-operation' })
    await use($, 'browser_open', { url: 'https://x' })
    await bash($, 'orca snapshot --page p1')
    await bash($, 'orca fill --element @e1 --value "" --page p1')
    await use($, 'browser_close', { page: 'p1', record: '/s/r.json' })
    expect(JSON.parse(files.get('/s/r.json') ?? '{}').steps).toEqual([{ do: 'fill', flags: { '--value': '' }, targets: { '--element': MAIL } }])
  })

  test('browser_replay は要素を role と name で探し直した ref で流し、記録と同じファイル名で撮って閉じる', async ($, on) => {
    const files = new Map([['/s/r.json', recordingOf([{ do: 'click', flags: {}, targets: { '--element': SEND } }, { do: 'screenshot', file: 't-before-01.png' }])]])
    const runs = browserEngine(on, { files, refs: { e3: MAIL, e7: SEND } })
    await $.tool.call({ tool: 'Skill', skill: 'browser-operation' })
    const result = await use($, 'browser_replay', { record: '/s/r.json', dir: '/out', rename: { from: 'before', to: 'after' } })
    expect(String(result.result)).toBe('再生した: 2 操作\n撮った: /out/t-after-01.png')
    expect(runs.find(a => a[1] === 'tab' && a[2] === 'create')).toContain('https://x')
    expect(runs.find(a => a[1] === 'click')).toEqual(['orca', 'click', '--element', '@e7', '--page', 'p1', '--json'])
    expect(runs.find(a => a[0] === 'base64')).toEqual(['base64', '-d', '-o', '/out/t-after-01.png'])
    expect(closed(runs)).toEqual(['tab close --page p1', 'tab profile delete --profile'])
  })

  test('browser_replay は command で記録したログインを再生する', async ($, on) => {
    const files = new Map([['/s/r.json', recordingOf([{ do: 'login', login: { command: true, user: 'a@x', url: 'https://x/home' } }])]])
    const runs = browserEngine(on, { files, command: ['go', '{user}'], commandOutput: { stdout: 'session=abc123\n' } })
    await $.tool.call({ tool: 'Skill', skill: 'browser-operation' })
    expect(String((await use($, 'browser_replay', { record: '/s/r.json', dir: '/out' })).result)).toBe('再生した: 1 操作')
    expect(runs.find(a => a[0] === 'go')).toEqual(['go', 'a@x'])
    expect(runs.some(a => a[1] === 'cookie' && a.includes('session'))).toBe(true)
  })

  test('browser_replay は要素が複数当たる・見つからないならそこで止め、何番目かを返して閉じる', async ($, on) => {
    const files = new Map([['/s/r.json', recordingOf([{ do: 'goto', flags: { '--url': 'https://x/a' } }, { do: 'click', flags: {}, targets: { '--element': SEND } }])]])
    const runs = browserEngine(on, { files, refs: { e1: SEND, e2: SEND } })
    await $.tool.call({ tool: 'Skill', skill: 'browser-operation' })
    expect(String((await use($, 'browser_replay', { record: '/s/r.json', dir: '/out' })).result)).toBe('2 番目の操作（click）で止まった: 2 件当たる: button "送信"')
    expect(runs.some(a => a[1] === 'click')).toBe(false)
    expect(closed(runs)).toEqual(['tab close --page p1', 'tab profile delete --profile'])
  })

  test('browser_replay は要素が出てこなければ snapshot を撮り直してから止める', async ($, on) => {
    const files = new Map([['/s/r.json', recordingOf([{ do: 'click', flags: {}, targets: { '--element': SEND } }])]])
    const runs = browserEngine(on, { files })
    await $.tool.call({ tool: 'Skill', skill: 'browser-operation' })
    expect(String((await use($, 'browser_replay', { record: '/s/r.json', dir: '/out' })).result)).toBe('1 番目の操作（click）で止まった: 見つからない: button "送信"')
    expect(runs.filter(a => a[1] === 'snapshot').length).toBe(20)
  })

  test('browser_replay は空の値の --value をそのまま渡し、viewport で変えたサイズで撮る', async ($, on) => {
    const steps = [
      { do: 'fill', flags: { '--value': '' }, targets: { '--element': MAIL } },
      { do: 'viewport', flags: { '--width': '393', '--height': '852' } },
      { do: 'screenshot', file: 'sp.png' },
    ]
    const runs = browserEngine(on, { files: new Map([['/s/r.json', recordingOf(steps)]]), refs: { e4: MAIL }, inner: '[393,852]' })
    await $.tool.call({ tool: 'Skill', skill: 'browser-operation' })
    expect(String((await use($, 'browser_replay', { record: '/s/r.json', dir: '/out' })).result)).toBe('再生した: 3 操作\n撮った: /out/sp.png')
    expect(runs.find(a => a[1] === 'fill')).toEqual(['orca', 'fill', '--value', '', '--element', '@e4', '--page', 'p1', '--json'])
  })

  test('browser_replay は画像のファイル名にフォルダが入っていたら、保存先の外へ撮らずに止める', async ($, on) => {
    const runs = browserEngine(on, { files: new Map([['/s/r.json', recordingOf([{ do: 'screenshot', file: 'a.png' }])]]) })
    await $.tool.call({ tool: 'Skill', skill: 'browser-operation' })
    const result = await use($, 'browser_replay', { record: '/s/r.json', dir: '/out', chrome: true, rename: { from: 'a.png', to: '../repo/a.png' } })
    expect(String(result.result)).toBe('1 番目の操作（screenshot）で止まった: 画像・動画のファイル名にフォルダは含められない: ../repo/a.png')
    expect(runs.some(a => a[0] === 'node' && a[3] === 'screenshot')).toBe(false)
  })

  test('chrome: true で最初の URL を開けなければ、起動した Chrome を止める', async ($, on) => {
    const runs = browserEngine(on, { files: new Map([['/s/r.json', recordingOf([])]]), chromeGotoFails: true })
    await $.tool.call({ tool: 'Skill', skill: 'browser-operation' })
    expect(String((await use($, 'browser_replay', { record: '/s/r.json', dir: '/out', chrome: true })).result)).toContain('開けなかった')
    expect(runs.some(a => a[0] === 'rm' && a[2] === '/tmp/headless-chrome.x')).toBe(true)
  })

  test('browser_replay は画像の保存先がリポジトリの中なら流さない', async ($, on) => {
    const files = new Map([['/s/r.json', recordingOf([])]])
    const runs = browserEngine(on, { files, savedIn: 'repo' })
    await $.tool.call({ tool: 'Skill', skill: 'browser-operation' })
    expect(String((await use($, 'browser_replay', { record: '/s/r.json', dir: 'docs' })).result)).toContain('リポジトリ（/repo）の中')
    expect(runs.some(a => a[1] === 'tab' && a[2] === 'create')).toBe(false)
  })

  test('chrome: true なら headless の Chrome で、role と name の操作を cdp.mjs の act で流して止める', async ($, on) => {
    const files = new Map([
      ['/s/r.json', recordingOf([{ do: 'fill', flags: { '--value': 'a@x' }, targets: { '--element': MAIL } }, { do: 'keypress', flags: { '--key': 'Enter' } }, { do: 'screenshot', file: 'a.png' }])],
    ])
    const runs = browserEngine(on, { files })
    await $.tool.call({ tool: 'Skill', skill: 'browser-operation' })
    expect(String((await use($, 'browser_replay', { record: '/s/r.json', dir: '/out', chrome: true })).result)).toBe('再生した: 3 操作\n撮った: /out/a.png')
    const node = runs.filter(a => a[0] === 'node').map(a => a.slice(3))
    expect(node).toContainEqual(['goto', 'https://x'])
    expect(node).toContainEqual(['act', 'fill', 'textbox', 'メール', 'a@x'])
    expect(node).toContainEqual(['key', 'Enter'])
    expect(node).toContainEqual(['screenshot', '/out/a.png'])
    expect(runs.some(a => a[0] === 'rm' && a[2] === '/tmp/headless-chrome.x')).toBe(true)
  })

  test('headless の Chrome の手操作も記録し、headless_chrome_stop の record で書き出す', async ($, on) => {
    const files = new Map<string, string>()
    browserEngine(on, { files })
    await $.tool.call({ tool: 'Skill', skill: 'browser-operation' })
    await use($, 'headless_chrome_start')
    const folder = '/tmp/headless-chrome.x'
    await use($, 'headless_chrome', { folder, action: 'goto', arg: 'https://x' })
    await use($, 'headless_chrome', { folder, action: 'click', arg: '#a' })
    await use($, 'headless_chrome', { folder, action: 'screenshot', path: '/s/b.png' })
    expect(String((await use($, 'headless_chrome_stop', { folder, record: '/s/c.json' })).result)).toBe(`記録を書き出した: /s/c.json（3 操作）\n止めた: ${folder}`)
    expect(JSON.parse(files.get('/s/c.json') ?? '{}')).toEqual({
      start: { width: 1920, height: 1080 },
      steps: [
        { do: 'goto', flags: { '--url': 'https://x' } },
        { do: 'click', flags: {}, targets: { '--element': { selector: '#a' } } },
        { do: 'screenshot', file: 'b.png' },
      ],
    })
  })

  test('browser_record は Orca で .mp4 に録り、止めたら目次を先頭へ移し、開始と停止を記録に残す', async ($, on) => {
    const files = new Map<string, string>()
    const runs = browserEngine(on, { files })
    await $.tool.call({ tool: 'Skill', skill: 'browser-operation' })
    await use($, 'browser_open', { url: 'https://x' })
    expect(String((await use($, 'browser_record', { action: 'start', page: 'p1', path: '/s/t-before-01.mp4' })).result)).toContain('録画を始めた: /s/t-before-01.mp4')
    expect(String((await use($, 'browser_record', { action: 'stop', page: 'p1' })).result)).toBe('止めた: /s/t-before-01.mp4')
    expect(runs.find(a => a[1] === 'exec')).toEqual(['orca', 'exec', '--command', 'record start /s/t-before-01.mp4', '--page', 'p1', '--json'])
    expect(runs.find(a => a[0] === 'ffmpeg')).toEqual(['ffmpeg', '-y', '-v', 'error', '-i', '/s/t-before-01.mp4', '-c', 'copy', '-movflags', '+faststart', '/s/t-before-01.mp4.faststart.mp4'])
    await use($, 'browser_close', { page: 'p1', record: '/s/r.json' })
    expect(JSON.parse(files.get('/s/r.json') ?? '{}').steps).toEqual([
      { do: 'video', video: 'start', file: 't-before-01.mp4' },
      { do: 'video', video: 'stop' },
    ])
  })

  test('browser_record は ffmpeg が無い・.mp4 でない・空白を含むなら録らない', async ($, on) => {
    const runs = browserEngine(on, { noFfmpeg: true })
    await $.tool.call({ tool: 'Skill', skill: 'browser-operation' })
    await use($, 'browser_open', { url: 'https://x' })
    expect(String((await use($, 'browser_record', { action: 'start', page: 'p1', path: '/s/a.mp4' })).result)).toContain('brew install ffmpeg')
    expect(String((await use($, 'browser_record', { action: 'start', page: 'p1', path: '/s/a.webm' })).result)).toContain('.mp4 にしろ')
    expect(String((await use($, 'browser_record', { action: 'start', page: 'p1', path: '/s/a b.mp4' })).result)).toContain('空白を含めるな')
    expect(runs.some(a => a[1] === 'exec')).toBe(false)
  })

  test('browser_record は保存先がリポジトリの中なら録らない', async ($, on) => {
    const runs = browserEngine(on, { savedIn: 'repo' })
    await $.tool.call({ tool: 'Skill', skill: 'browser-operation' })
    await use($, 'browser_open', { url: 'https://x' })
    expect(String((await use($, 'browser_record', { action: 'start', page: 'p1', path: 'docs/a.mp4' })).result)).toContain('リポジトリ（/repo）の中')
    expect(runs.some(a => a[1] === 'exec')).toBe(false)
  })

  test('browser_record は 100MB を超えた動画を止めたら、録り直せと返す', async ($, on) => {
    browserEngine(on, { videoBytes: 101 * 1024 * 1024 })
    await $.tool.call({ tool: 'Skill', skill: 'browser-operation' })
    await use($, 'browser_open', { url: 'https://x' })
    await use($, 'browser_record', { action: 'start', page: 'p1', path: '/s/a.mp4' })
    expect(String((await use($, 'browser_record', { action: 'stop', page: 'p1' })).result)).toContain('101MB あり、GitHub に載せられる 100MB を超えた')
  })

  test('browser_replay は録画を rename したファイル名で録り直し、headless の Chrome では止める', async ($, on) => {
    const steps = [{ do: 'video', video: 'start', file: 't-before-01.mp4' }, { do: 'scroll', flags: { '--direction': 'down' } }, { do: 'video', video: 'stop' }]
    const runs = browserEngine(on, { files: new Map([['/s/r.json', recordingOf(steps)]]) })
    await $.tool.call({ tool: 'Skill', skill: 'browser-operation' })
    expect(String((await use($, 'browser_replay', { record: '/s/r.json', dir: '/out', rename: { from: 'before', to: 'after' } })).result)).toBe('再生した: 3 操作\n撮った: /out/t-after-01.mp4')
    expect(runs.filter(a => a[1] === 'exec').map(a => a[3])).toEqual(['record start /out/t-after-01.mp4', 'record stop'])
    expect(String((await use($, 'browser_replay', { record: '/s/r.json', dir: '/out', chrome: true })).result)).toBe('1 番目の操作（video）で止まった: 録画は headless の Chrome では再生できない')
  })

  test('browser_record は書き直しに失敗しても、Orca の録画が止まっていれば停止を記録する', async ($, on) => {
    const files = new Map<string, string>()
    browserEngine(on, { files, ffmpegFails: true })
    await $.tool.call({ tool: 'Skill', skill: 'browser-operation' })
    await use($, 'browser_open', { url: 'https://x' })
    await use($, 'browser_record', { action: 'start', page: 'p1', path: '/s/a.mp4' })
    expect(String((await use($, 'browser_record', { action: 'stop', page: 'p1' })).result)).toBe('録画は止めたが書き直せなかった: /s/a.mp4: 壊れている')
    await use($, 'browser_close', { page: 'p1', record: '/s/r.json' })
    expect(JSON.parse(files.get('/s/r.json') ?? '{}').steps).toEqual([
      { do: 'video', video: 'start', file: 'a.mp4' },
      { do: 'video', video: 'stop' },
    ])
  })

  test('browser_close は録画を止めずに閉じようとしたら、止めてから記録を書き出して閉じる', async ($, on) => {
    const files = new Map<string, string>()
    const runs = browserEngine(on, { files })
    await $.tool.call({ tool: 'Skill', skill: 'browser-operation' })
    await use($, 'browser_open', { url: 'https://x' })
    await use($, 'browser_record', { action: 'start', page: 'p1', path: '/s/a.mp4' })
    expect(String((await use($, 'browser_close', { page: 'p1', record: '/s/r.json' })).result)).toContain('録画を止めずに閉じようとしたので止めた: 止めた: /s/a.mp4')
    expect(runs.filter(a => a[1] === 'exec').map(a => a[3])).toEqual(['record start /s/a.mp4', 'record stop'])
    expect(JSON.parse(files.get('/s/r.json') ?? '{}').steps.at(-1)).toEqual({ do: 'video', video: 'stop' })
  })

  test('browser_replay は録画中に止まったら、録画を止めてから閉じ、その動画を撮ったものに数えない', async ($, on) => {
    const steps = [{ do: 'video', video: 'start', file: 'a.mp4' }, { do: 'click', flags: {}, targets: { '--element': SEND } }, { do: 'video', video: 'stop' }]
    const runs = browserEngine(on, { files: new Map([['/s/r.json', recordingOf(steps)]]) })
    await $.tool.call({ tool: 'Skill', skill: 'browser-operation' })
    const result = String((await use($, 'browser_replay', { record: '/s/r.json', dir: '/out' })).result)
    expect(result).toBe('2 番目の操作（click）で止まった: 見つからない: button "送信"\n録画を止めずに終わったので止めた（最後まで録れていない）: /out/a.mp4')
    expect(runs.filter(a => a[1] === 'exec').map(a => a[3])).toEqual(['record start /out/a.mp4', 'record stop'])
  })

  test('browser_replay は 100MB を超えた動画を録り直したら、そう返す', async ($, on) => {
    const steps = [{ do: 'video', video: 'start', file: 'a.mp4' }, { do: 'video', video: 'stop' }]
    browserEngine(on, { files: new Map([['/s/r.json', recordingOf(steps)]]), videoBytes: 101 * 1024 * 1024 })
    await $.tool.call({ tool: 'Skill', skill: 'browser-operation' })
    expect(String((await use($, 'browser_replay', { record: '/s/r.json', dir: '/out' })).result)).toContain('撮った: /out/a.mp4\n🚫 /out/a.mp4 は 101MB あり')
  })
})

describe('画面操作の決まりの受け渡し', () => {
  test('browser-operation の起動結果に、fields を除いた browser の設定を渡す', async ($, on) => {
    browserEngine(on, { viewport: { width: 1280, height: 800 }, form: { url: 'https://x/login', fields: { '#password': 'secret' }, submit: 'button' } })
    const context = (await $.tool.call({ tool: 'Skill', skill: 'nt-developer:browser-operation' } as never)).context?.join('\n') ?? ''
    expect(context).toContain('## 画面操作の決まり')
    expect(context).toContain('https://x/login')
    expect(context).toContain('1280')
    expect(context).not.toContain('secret')
    expect(context).not.toContain('fields')
  })

  test('スラッシュコマンドで起動しても、fields を除いた browser の設定を渡す', async ($, on) => {
    browserEngine(on, { viewport: { width: 1280, height: 800 }, form: { url: 'https://x/login', fields: { '#password': 'secret' }, submit: 'button' } })
    on('command.list', () => ({ value: [{ name: 'nt-developer:browser-operation', description: '', source: 'plugin', plugin: 'nt-developer' }] }))
    on('command.run', () => ({ text: '' }))
    const run = await $.command.run({ command: 'nt-developer:browser-operation', args: '', origin: { kind: 'composer' }, presentation: { isFullscreen: false, columns: 120 } } as never)
    const context = run.context?.join('\n') ?? ''
    expect(context).toContain('## 画面操作の決まり')
    expect(context).toContain('https://x/login')
    expect(context).not.toContain('secret')
  })

  test('browser の設定が無ければ、無いことを渡す', async ($, on) => {
    browserEngine(on)
    const context = (await $.tool.call({ tool: 'Skill', skill: 'browser-operation' } as never)).context?.join('\n') ?? ''
    expect(context).toContain('browser の設定なし')
  })

  test('ほかの skill の起動結果には足さない', async ($, on) => {
    browserEngine(on, { viewport: { width: 1280, height: 800 } })
    const context = (await $.tool.call({ tool: 'Skill', skill: 'artifact' } as never)).context?.join('\n') ?? ''
    expect(context).not.toContain('画面操作の決まり')
  })

  test('browser-operator の依頼文の先頭に設定の節を足し、ほかの agent には足さない', async ($, on) => {
    browserEngine(on, { form: { url: 'https://x/login', fields: { '#password': 'secret' }, submit: 'button' } })
    const prompts: string[] = []
    on('agent.spawn', ($, e) => {
      prompts.push(e.prompt)
      return { model: 'haiku', agentId: 'a1' }
    })
    await $.agent.spawn({ prompt: '撮って', subagentType: 'nt-developer:browser-operator' } as never)
    await $.agent.spawn({ prompt: '調べて', subagentType: 'nt-developer:explorer' } as never)
    expect(prompts[0]).toMatch(/^## 画面操作の決まり[\s\S]*https:\/\/x\/login[\s\S]*\n\n撮って$/)
    expect(prompts[0]).not.toContain('secret')
    expect(prompts[1]).toBe('調べて')
  })
})
