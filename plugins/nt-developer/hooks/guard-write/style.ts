const WORKFLOW = /(^|\/)\.github\/workflows\/[^/]+\.ya?ml$/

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
