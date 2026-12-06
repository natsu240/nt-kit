import type { EngineInterface } from 'claude-code'
import { gh } from './process'

/** パスから推定する変更の種類。リポジトリの label の名前と小文字で突き合わせる。 */
function typesFor(path: string): string[] {
  const base = path.slice(path.lastIndexOf('/') + 1)
  const types: string[] = []
  if (/\.(vue|ts|tsx|js|jsx|scss|css|html)$/.test(path) || /^(resources\/assets|frontend|sass|assets)\//.test(path)) types.push('web', 'frontend')
  if (/\.(php|py|rb|go)$/.test(path) || /^(app|src|database\/migrations|api)\//.test(path)) types.push('backend')
  if (/^\.github\/(workflows|actions)\//.test(path)) types.push('ci/cd', 'github_actions')
  if (/^(infra|terraform|kubernetes|k8s)\//.test(path)) types.push('infra')
  if (/^(Dockerfile|docker-compose.*\.yml|\.dockerignore|Makefile)$/.test(base)) types.push('infra')
  if (/^(composer\.lock|package-lock\.json|yarn\.lock|pnpm-lock\.yaml|Gemfile\.lock|Pipfile\.lock|poetry\.lock|go\.sum)$/.test(base)) types.push('dependencies')
  if (/\.php$/.test(base) || /^composer\.(json|lock)$/.test(base)) types.push('php')
  if (/\.(js|ts|tsx|jsx)$/.test(base) || /^(package\.json|package-lock\.json|yarn\.lock|pnpm-lock\.yaml)$/.test(base)) types.push('javascript')
  return types
}

/** 変えたファイルから推定した、リポジトリに実在して current に無い label。 */
export async function estimateLabels($: EngineInterface, root: string, paths: readonly string[], current: readonly string[] = []): Promise<string[]> {
  const files = paths.filter(p => p !== '')
  const types = new Set(files.flatMap(typesFor))
  if (files.length > 0 && files.every(p => p.startsWith('docs/') || p.endsWith('.md'))) types.add('docs')
  const r = await gh($, root, ['label', 'list', '--limit', '500', '--json', 'name', '--jq', '.[].name'], 30_000)
  const repoLabels = r.ok ? r.stdout.split('\n').filter(l => l !== '') : []
  return [...new Set(repoLabels.filter(l => types.has(l.toLowerCase()) && !current.includes(l)))].sort()
}
