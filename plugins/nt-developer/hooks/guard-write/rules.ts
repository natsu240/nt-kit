/** Bash のリダイレクト・tee の書き込み先を返す。 */
export function redirectTargets(command: string): string[] {
  return [...command.matchAll(/(>>?[ \t]*|tee(?:[ \t]+-[a-zA-Z]+)*[ \t]+)([^ |&;<>()\n]+)/g)]
    .filter(m => !(m[1] ?? '').startsWith('>') || !(m[2] ?? '').startsWith('&'))
    .map(m => (m[2] ?? '').replace(/["']/g, ''))
}

const TEMP_NAME = /^(test|tmp|temp|scratch|sandbox|debug|tryout|tmpfile|scratchfile|throwaway|wip|delme|dummy|sample)[-_.]|^_/
// 言語・フレームワークが名前を決めているファイル
const RESERVED_NAME = /^(__init__\.py|__main__\.py|test_.*\.py|_app\..*|_document\..*|_error\..*|_layout\..*|_.*\.scss|_.*\.sass)$/

/** 「一時的」を示唆する名前のファイルを作ろうとしていたら拒否文を返す。 */
export function tempFileDenial(filePath: string): string | undefined {
  if (/\/(tests|test|__tests__|spec|fixtures)\//.test(`/${filePath}`)) return undefined
  const name = filePath.split('/').pop() ?? ''
  if (RESERVED_NAME.test(name) || !TEMP_NAME.test(name)) return undefined
  return [
    `🚫 「一時的」を示唆するファイル名の作成は禁止です: ${name}`,
    '',
    '理由: 「test-...」「tmp-...」「temp-...」「scratch-...」「sandbox-...」「debug-...」、',
    'または先頭アンダースコア（「_...」）のようなファイル名は、ほぼ常に「あとで消すつもりの',
    'ゴミ」を作る兆候。機械的に止める方針。',
    '',
    '代替:',
    '  - そもそも一時スクリプトを作らずに済む方法を検討（jq one-liner、既存ツール利用）',
    '  - 本当に永続化すべきなら、用途を表す正式な名前を付ける',
    '  - どうしても一時的な実験が必要なら、ユーザーに「これ作っていい？」と確認してから命名',
  ].join('\n')
}

const HARNESS_MARKDOWN = /(^|\/)(\.claude|skills|agents|hooks|output-styles|commands)\/|\/plugins\/[^/]+\/references\/|(^|\/)CLAUDE(\.local)?\.md$/

/** Claude Code のハーネス（skill・agent・hook・出力スタイル・CLAUDE.md 等）の .md か。 */
export function isHarnessMarkdown(filePath: string): boolean {
  return HARNESS_MARKDOWN.test(filePath)
}

const BACKUP_NAME = /\.(bak|backup|orig)(\.|$)|.~$/

/** バックアップ用の名前のファイルを作ろうとしていたら拒否文を返す。 */
export function backupFileDenial(filePath: string): string | undefined {
  const name = filePath.split('/').pop() ?? ''
  if (!BACKUP_NAME.test(name)) return undefined
  return `🚫 バックアップファイル（${name}）を作るな。Git 管理下ならコミット履歴で戻せ。管理外のファイルでもユーザーはバックアップを望まない。`
}

/** クォートを落とした Bash の書き込み先（cp・mv の行き先とリダイレクト・tee の宛先）。 */
function commandWriteTargets(stripped: string): string[] {
  const moved = [...stripped.matchAll(/(?:^|[;&|(][ \t]*)(?:cp|mv)[ \t][^;&|\n]*?([^ \t;&|\n]+)[ \t]*(?=$|[;&|\n])/gm)].map(m => m[1] ?? '')
  return [...moved, ...redirectTargets(stripped)]
}

/** クォートを落とした Bash がバックアップ用の名前のファイルを作るなら拒否文を返す（cp・mv の行き先、sed -i の拡張子、リダイレクト先）。 */
export function backupCommandDenial(stripped: string): string | undefined {
  const sedSuffix = /(?:^|[;&|(][ \t]*)sed[ \t][^;&|\n]*-i[ \t]*(\.?(?:bak|backup|orig)\S*)/m.exec(stripped)?.[1]
  if (sedSuffix !== undefined) return backupFileDenial(`x${sedSuffix.startsWith('.') ? '' : '.'}${sedSuffix}`)
  for (const target of commandWriteTargets(stripped)) {
    const reason = backupFileDenial(target)
    if (reason !== undefined) return reason
  }
  return undefined
}

/** ~/.claude/projects/ 配下へ書き込むなら拒否文を返す。 */
export function projectsWriteDenial(rawPath: string, home: string): string | undefined {
  const path = rawPath.replace(/^~\//, `${home}/`).replace(/^\$HOME\//, `${home}/`).replace(/^\$\{HOME\}\//, `${home}/`)
  if (!path.startsWith(`${home}/.claude/projects/`)) return undefined
  return `🚫 ~/.claude/projects/ 配下には書き込むな（${rawPath}）。Claude Code の会話ログとメモリの置き場だ。残したい内容はリポジトリの CLAUDE.local.md か、作業中の計画に書け。`
}

/** クォート記号を外した Bash が ~/.claude/projects/ 配下へ書き込むなら拒否文を返す（cp・mv の行き先とリダイレクト・tee の宛先）。 */
export function projectsCommandDenial(unquoted: string, home: string): string | undefined {
  for (const target of commandWriteTargets(unquoted)) {
    const reason = projectsWriteDenial(target, home)
    if (reason !== undefined) return reason
  }
  return undefined
}
