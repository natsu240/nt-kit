/** エンジンの `$.session.redact` が置く伏せた印（`[REDACTED]`・`[REDACTED-PAT]`・`[REDACTED:gh-token]`）。 */
const REDACTED_MARK = /\[REDACTED(?:[-:][\w-]{1,20})?\]/

export function hasRedactedMark(text: string): boolean {
  return REDACTED_MARK.test(text)
}
