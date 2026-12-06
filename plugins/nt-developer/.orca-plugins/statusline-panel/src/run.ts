import { execFile } from 'node:child_process'

/** コマンドを動かして標準出力を返す。失敗したら undefined。`.mjs` は Node で動かす（テストの差し替え用。Windows は sh のスクリプトを起動できない）。 */
export function runTool(bin: string, args: readonly string[], timeoutMs = 10_000): Promise<Buffer | undefined> {
  const [file, argv] = bin.endsWith('.mjs') ? [process.execPath, [bin, ...args]] : [bin, [...args]]

  return new Promise(resolve => execFile(file, argv, { timeout: timeoutMs, encoding: 'buffer', windowsHide: true }, (error, stdout) => resolve(error ? undefined : stdout)))
}
