/** code-style-frontend の規約を当てるファイルか。 */
export function isFrontendFile(path: string): boolean {
  return /\.(vue|tsx|jsx|css|scss)$/.test(path)
}
