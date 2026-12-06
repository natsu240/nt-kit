const WORKFLOW = /(^|\/)\.github\/workflows\/[^/]+\.ya?ml$/
const STYLE_FILE = /\.(vue|css|scss|sass|less|svelte)$/
const HEX = /#[0-9a-fA-F]{3,8}\b/g

const latestRunners = (doc: string) => (doc.match(/runs-on:\s*['"]?ubuntu-latest\b/g) ?? []).length
const unquantifiedExcludes = (doc: string) => /dorny\/paths-filter/.test(doc) && /^\s*-\s*['"]?!/m.test(doc) && !/predicate-quantifier/.test(doc)

/** GitHub Actions の workflow を before から after に書き換えて規約違反が増えるなら拒否文を返す。 */
export function workflowDenial(filePath: string, before: string, after: string): string | undefined {
  if (!WORKFLOW.test(filePath)) return undefined
  if (latestRunners(after) > latestRunners(before)) {
    return `🚫 ${filePath} の runs-on に ubuntu-latest を書くな。移行期間中に版が混ざって結果がぶれる。最新 LTS の版（ubuntu-XX.04 / ubuntu-XX.04-arm）を明示しろ。`
  }

  if (unquantifiedExcludes(after) && !unquantifiedExcludes(before)) {
    return `🚫 ${filePath} の dorny/paths-filter のフィルタに ! の除外があるのに predicate-quantifier が無い。既定の some では除外が効かないので、predicate-quantifier: 'some-with-excludes' を付けろ。`
  }

  return undefined
}

/** スタイルを書くファイルに、今回の書き込みで hex の色を新しく直書きしたら知らせを返す。 */
export function hexNotice(filePath: string, edits: readonly { old_string: string; new_string: string }[]): string | undefined {
  if (!STYLE_FILE.test(filePath)) return undefined
  const added = edits.flatMap(({ old_string, new_string }) => {
    const old = new Set(old_string.match(HEX) ?? [])
    return (new_string.match(HEX) ?? []).filter(hex => !old.has(hex))
  })
  if (added.length === 0) return undefined

  return `${filePath} に hex の色（${[...new Set(added)].join('・')}）を直書きした。プロジェクトの変数・デザイントークンから参照しろ。全体で確立した色・一時的な色ならそのままでよい。`
}
