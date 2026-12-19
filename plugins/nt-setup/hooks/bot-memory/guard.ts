import type { EngineInterface, Register } from 'claude-code'

const WRITE_TOOLS = /^(Write|Edit|MultiEdit|NotebookEdit)$/
/** 引数のパスへ書き込むコマンド。cp は最後の引数だけ、ほかは全部の引数を書き込み先とみなす。 */
const WRITE_COMMANDS = new Set(['tee', 'cp', 'mv', 'touch', 'mkdir'])
/** 後ろに本来のコマンドが続く前置き。 */
const PREFIXES = new Set(['sudo', 'command', 'env', 'exec'])
const SEPARATORS = new Set([';', '&', '|', '\n', '(', ')', '`'])

type Command = { words: string[]; redirects: string[] }

function expandHome(path: string, home: string): string {
  if (path === '~') return home
  if (path.startsWith('~/')) return `${home}${path.slice(1)}`

  return path
}

/** `.`・`..` を畳んだ絶対パスにする。 */
function normalize(path: string, cwd: string, home: string): string {
  const expanded = expandHome(path, home)
  const absolute = expanded.startsWith('/') ? expanded : `${cwd}/${expanded}`
  const parts: string[] = []
  for (const part of absolute.split('/')) {
    if (part === '..') parts.pop()
    else if (part !== '' && part !== '.') parts.push(part)
  }

  return `/${parts.join('/')}`
}

/** Orca の bot の MEMORY.md か memory/ の下のパスなら bot のフォルダ名を返す。 */
export function memoryFolder(path: string, cwd: string, home: string): string | undefined {
  if (home === '') return undefined

  const prefix = `${home}/.orca/bots/`
  const absolute = normalize(path, cwd, home)
  if (!absolute.startsWith(prefix)) return undefined

  const [folder = '', entry] = absolute.slice(prefix.length).split('/')
  if (folder === '' || (entry !== 'MEMORY.md' && entry !== 'memory')) return undefined

  return folder
}

/** シェルのコマンド文字列を、クォートを外した語とリダイレクトの先に分けたコマンドの並びにする。 */
export function parseCommands(command: string): Command[] {
  const commands: Command[] = []
  let current: Command = { words: [], redirects: [] }
  let word = ''
  let inWord = false
  let redirect = false

  const endWord = (): void => {
    if (inWord) (redirect ? current.redirects : current.words).push(word)
    if (inWord) redirect = false
    word = ''
    inWord = false
  }
  const endCommand = (): void => {
    endWord()
    if (current.words.length > 0 || current.redirects.length > 0) commands.push(current)
    current = { words: [], redirects: [] }
  }

  for (let i = 0; i < command.length; i++) {
    const c = command[i] ?? ''
    const following = command[i + 1]
    if (c === "'") {
      const end = command.indexOf("'", i + 1)
      word += command.slice(i + 1, end === -1 ? undefined : end)
      inWord = true
      i = end === -1 ? command.length : end
    } else if (c === '"') {
      let j = i + 1
      for (; j < command.length && command[j] !== '"'; j++) {
        if (command[j] === '\\' && j + 1 < command.length) j++
        word += command[j]
      }
      inWord = true
      i = j
    } else if (c === '\\' && following !== undefined) {
      word += following
      inWord = true
      i++
    } else if (c === '>' || (c === '&' && following === '>')) {
      // 2> の数字はリダイレクトの一部なので語にしない。
      if (inWord && /^\d+$/.test(word)) {
        word = ''
        inWord = false
      }
      endWord()
      if (c === '&') i++
      if (command[i + 1] === '>' || command[i + 1] === '|') i++
      // 2>&1・>&2 は向け先の付け替えで、ファイルへは書かない。
      if (command[i + 1] === '&') i++
      else redirect = true
    } else if (SEPARATORS.has(c) || (c === '$' && following === '(')) {
      endCommand()
      if (c === '$') i++
    } else if (c === ' ' || c === '\t') {
      endWord()
    } else {
      word += c
      inWord = true
    }
  }
  endCommand()

  return commands
}

/** コマンドが書き込むパスを返す。 */
function writeTargets({ words, redirects }: Command): string[] {
  const start = words.findIndex(w => !/^[A-Za-z_][A-Za-z0-9_]*=/.test(w) && !PREFIXES.has(w))
  const name = words[start]?.split('/').pop() ?? ''
  const options = words.slice(start + 1)
  const args = options.filter(w => !w.startsWith('-'))
  const sedInPlace = name === 'sed' && options.some(w => /^-[A-Za-z]*i/.test(w) || w.startsWith('--in-place'))
  if (name === 'cp') return [...redirects, ...args.slice(-1)]
  if (WRITE_COMMANDS.has(name) || sedInPlace) return [...redirects, ...args]

  return redirects
}

/** Bash のコマンドが書き込む bot のメモリーのフォルダ名を返す。 */
export function bashMemoryFolders(command: string, cwd: string, home: string): string[] {
  return parseCommands(command)
    .flatMap(writeTargets)
    .map(path => memoryFolder(path, cwd, home))
    .filter((folder): folder is string => folder !== undefined)
}

/** bot の定義（skills/setup/bots/<フォルダ名>/bot.json）が memory: false か。 */
async function memoryOff($: EngineInterface, folder: string): Promise<boolean> {
  const text = await $.fs.read(`${$.plugin.root}/skills/setup/bots/${folder}/bot.json`).catch(() => undefined)
  if (text === undefined) return false

  try {
    return (JSON.parse(text) as { memory?: unknown }).memory === false
  } catch {
    return false
  }
}

async function denial($: EngineInterface, folders: string[]): Promise<string | undefined> {
  for (const folder of new Set(folders)) {
    if (await memoryOff($, folder)) {
      return `🚫 この bot（${folder}）はメモリーを使わない。MEMORY.md・memory/ に書くな。経緯は otel_search・session_read・doc_search で過去のセッションを調べろ。`
    }
  }

  return undefined
}

async function place($: EngineInterface): Promise<{ home: string; cwd: string }> {
  const [home, cwd] = await Promise.all([$.env.get('HOME'), $.session.cwd()])

  return { home: home ?? '', cwd }
}

/** bot の定義で memory: false にした bot の MEMORY.md・memory/ への書き込みを止める。`orca bot memory forget` は消すだけなので止めない。 */
export const register: Register = on => {
  on('tool.call', { tool: WRITE_TOOLS }, async ($, e, next) => {
    const input = e as unknown as { file_path?: unknown; notebook_path?: unknown }
    const path = input.file_path ?? input.notebook_path
    if (typeof path !== 'string') return next(e)

    const { home, cwd } = await place($)
    const folder = memoryFolder(path, cwd, home)
    const reason = folder === undefined ? undefined : await denial($, [folder])

    return reason === undefined ? next(e) : { deny: reason }
  }).catch(($, e, next) => next(e))

  on('tool.call', { tool: 'Bash' }, async ($, e, next) => {
    const command = (e as unknown as { command?: unknown }).command
    if (typeof command !== 'string' || !/MEMORY\.md|memory/.test(command)) return next(e)

    const { home, cwd } = await place($)
    const reason = await denial($, bashMemoryFolders(command, cwd, home))

    return reason === undefined ? next(e) : { deny: reason }
  }).catch(($, e, next) => next(e))
}
