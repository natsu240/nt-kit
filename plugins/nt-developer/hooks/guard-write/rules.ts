/** Bash のリダイレクト・tee の書き込み先を返す。 */
export function redirectTargets(command: string): string[] {
  return [...command.matchAll(/(>>?[ \t]*|tee(?:[ \t]+-[a-zA-Z]+)*[ \t]+)([^ |&;<>()\n]+)/g)]
    .filter(m => !(m[1] ?? '').startsWith('>') || !(m[2] ?? '').startsWith('&'))
    .map(m => (m[2] ?? '').replace(/["']/g, ''))
}

/** クォートを落とした Bash の書き込み先（cp・mv の行き先とリダイレクト・tee の宛先）。 */
function commandWriteTargets(stripped: string): string[] {
  const moved = [...stripped.matchAll(/(?:^|[;&|(][ \t]*)(?:cp|mv)[ \t][^;&|\n]*?([^ \t;&|\n]+)[ \t]*(?=$|[;&|\n])/gm)].map(m => m[1] ?? '')
  return [...moved, ...redirectTargets(stripped)]
}

const HARNESS_MARKDOWN = /(^|\/)(\.claude|skills|agents|hooks|output-styles|commands)\/|\/plugins\/[^/]+\/references\/|(^|\/)CLAUDE(\.local)?\.md$/

/** Claude Code のハーネス（skill・agent・hook・出力スタイル・CLAUDE.md 等）の .md か。 */
export function isHarnessMarkdown(filePath: string): boolean {
  return HARNESS_MARKDOWN.test(filePath)
}

/** ~/.claude/projects/ 配下へ書き込むなら拒否文を返す。 */
export function projectsWriteDenial(rawPath: string, home: string): string | undefined {
  const path = rawPath.replace(/^~\//, `${home}/`).replace(/^\$HOME\//, `${home}/`).replace(/^\$\{HOME\}\//, `${home}/`)
  if (!path.startsWith(`${home}/.claude/projects/`)) return undefined
  return `🚫 ~/.claude/projects/ 配下には書き込むな（${rawPath}）。Claude Code の会話ログとメモリの置き場だ。残したい内容はリポジトリの CLAUDE.local.md か、作業中の PR の本文に書け。`
}

/** クォート記号を外した Bash が ~/.claude/projects/ 配下へ書き込むなら拒否文を返す（cp・mv の行き先とリダイレクト・tee の宛先）。 */
export function projectsCommandDenial(unquoted: string, home: string): string | undefined {
  for (const target of commandWriteTargets(unquoted)) {
    const reason = projectsWriteDenial(target, home)
    if (reason !== undefined) return reason
  }
  return undefined
}
