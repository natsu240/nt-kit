import { execFileSync } from 'node:child_process'
import { existsSync } from 'node:fs'

const CANDIDATES = ['/Applications/Google Chrome.app/Contents/MacOS/Google Chrome', 'google-chrome', 'google-chrome-stable', 'chromium', 'chromium-browser']

/** headless で使う Chrome の実行ファイル。見つからなければ undefined。 */
export function findChrome(): string | undefined {
  for (const candidate of CANDIDATES) {
    if (candidate.startsWith('/')) {
      if (existsSync(candidate)) return candidate
      continue
    }
    try {
      return execFileSync('which', [candidate], { encoding: 'utf8' }).trim()
    } catch {
      // PATH に無ければ次の候補を探す。
    }
  }
  return undefined
}

/** Chrome が無い環境では、Chrome を使うテストを飛ばした扱いにする。 */
export const CHROME = findChrome()
export const SKIP_WITHOUT_CHROME = CHROME ? false : 'Chrome が見つからない'
