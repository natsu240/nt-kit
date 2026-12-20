import { runTool } from './run'

/** `wsl.exe`。Windows 以外には無い。テストは `NT_SESSIONS_WSL` で差し替える。 */
const wslBin = () => process.env.NT_SESSIONS_WSL ?? (process.platform === 'win32' ? 'wsl.exe' : undefined)

const homes = new Map<string, string>()

/** `wsl.exe` の出力を文字にする。UTF-16LE で返す版もあるので、NUL を含めば UTF-16LE として読む。 */
export function decodeWslOutput(stdout: Buffer): string {
  const text = stdout.includes(0) ? stdout.toString('utf16le') : stdout.toString('utf8')

  return text.replace(/^\uFEFF/, '')
}

/** `wsl.exe -l --running -q` の出力から、動いている distro の名前を小文字で取る。 */
export function parseDistroList(stdout: Buffer): Set<string> {
  return new Set(
    decodeWslOutput(stdout)
      .split(/\r?\n/)
      .map(line => line.trim().toLowerCase())
      .filter(line => line !== ''),
  )
}

async function distroHome(bin: string, distro: string): Promise<string | undefined> {
  const cached = homes.get(distro)
  if (cached) return cached

  const stdout = await runTool(bin, ['-d', distro, '-e', 'sh', '-c', 'wslpath -w "$HOME"'])
  const home = stdout && decodeWslOutput(stdout).trim()
  if (!home) return undefined

  homes.set(distro, home)

  return home
}

export type RunningWsl = { distro: string; home: string }

/** 動いている WSL の distro の名前（小文字）。止まっている WSL は起こさない。 */
async function runningDistros(bin: string): Promise<Set<string>> {
  const stdout = await runTool(bin, ['-l', '--running', '-q'])

  return stdout ? parseDistroList(stdout) : new Set()
}

/** 動いている WSL の distro の名前（小文字）と、ホームの Windows から読めるパス（UNC）を返す。止まっている WSL は起こさない。 */
export async function runningWsl(): Promise<RunningWsl[]> {
  const bin = wslBin()
  if (!bin) return []

  const found = await Promise.all([...(await runningDistros(bin))].map(async distro => ({ distro, home: await distroHome(bin, distro) })))

  return found.filter((wsl): wsl is RunningWsl => wsl.home !== undefined)
}

/** 動いている WSL の distro で `script` を sh に渡して動かし、最初に成功した distro の標準出力を返す。Windows 以外やどの distro でも失敗したときは undefined。止まっている WSL は起こさない。 */
export async function runInRunningWsl(script: string, timeoutMs: number): Promise<string | undefined> {
  const bin = wslBin()
  if (!bin) return undefined

  for (const distro of await runningDistros(bin)) {
    const stdout = await runTool(bin, ['-d', distro, '-e', 'sh', '-c', script], timeoutMs)
    if (stdout) return decodeWslOutput(stdout)
  }

  return undefined
}

export function forgetWslHomes(): void {
  homes.clear()
}
