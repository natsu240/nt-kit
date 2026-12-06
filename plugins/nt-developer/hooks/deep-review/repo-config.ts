import type { EngineInterface } from 'claude-code'
import { browserRulesText, type LocalConfig } from '../shell/repo'

export type RepoConfig = {
  /** 仕様の置き場所の一覧。無ければ空文字 */
  specSources: string
  /** 移行元リポジトリの場所と構造の説明。無ければ空文字 */
  legacySource: string
  /** 画面操作の URL の決め方とログインの手順。無ければ空文字 */
  browserRules: string
  /** リポジトリ固有のレビュールールのファイル（絶対パス） */
  reviewRuleFiles: string[]
}

async function readIfExists($: EngineInterface, path: string): Promise<string | undefined> {
  return (await $.fs.exists(path)) ? $.fs.read(path) : undefined
}

async function listMarkdown($: EngineInterface, dir: string, pattern: RegExp): Promise<string[]> {
  if (!(await $.fs.exists(dir))) return []
  const entries = await $.fs.list(dir)
  return entries
    .filter(e => pattern.test(e.name))
    .map(e => `${dir}/${e.name}`)
    .sort()
}

function asText(value: unknown): string {
  if (value === undefined || value === null) return ''
  return typeof value === 'string' ? value : JSON.stringify(value, null, 2)
}

type SpecSourcesValue = {
  documents?: { name?: string; url?: string; role?: string }[]
  ticket?: { idPattern?: string; location?: string }
}

/** claude.local.json の specSources を、「仕様書」「チケット」の見出しつきの文章にする。 */
export function specSourcesText(value: unknown): string {
  if (typeof value === 'string' || typeof value !== 'object' || value === null) return asText(value)
  const v = value as SpecSourcesValue
  const parts: string[] = []
  if (v.documents?.length) {
    parts.push(['## 仕様書', ...v.documents.map(d => `- ${d.name ?? ''}\n  - URL: ${d.url ?? ''}\n  - 位置づけ: ${d.role ?? ''}`)].join('\n'))
  }
  if (v.ticket?.idPattern || v.ticket?.location) {
    parts.push(['## チケット', `- ID の形: \`${v.ticket.idPattern ?? ''}\``, `- 置き場所: ${v.ticket.location ?? ''}`].join('\n'))
  }
  return parts.join('\n\n')
}

/** claude.local.json の legacySource を、移行元の説明の文章にする。 */
export function legacySourceText(value: unknown): string {
  if (typeof value === 'string' || typeof value !== 'object' || value === null) return asText(value)
  const v = value as { path?: string; structure?: string }
  return `移行元は \`${v.path ?? ''}\` にある。参照専用なので書き込むな。\n\n${v.structure ?? ''}`.trim()
}

async function readLocalJson($: EngineInterface, mainRoot: string): Promise<Record<string, unknown>> {
  const text = await readIfExists($, `${mainRoot}/claude.local.json`)
  if (text === undefined) return {}
  try {
    const parsed: unknown = JSON.parse(text)
    return typeof parsed === 'object' && parsed !== null ? (parsed as Record<string, unknown>) : {}
  } catch {
    return {}
  }
}

/**
 * リポジトリ固有の設定を読む。置き場所を知っているのはこの関数だけにする。
 * @param projectRoot レビュー対象のフォルダ（ワークツリーでもよい）
 * @param mainRoot 本体のフォルダ（`git rev-parse --git-common-dir` の親）
 */
export async function loadRepoConfig($: EngineInterface, projectRoot: string, mainRoot: string): Promise<RepoConfig> {
  const local = await readLocalJson($, mainRoot)

  const specParts: string[] = []
  const specLinks = await readIfExists($, `${projectRoot}/docs/SPEC_LINKS.md`)
  if (specLinks !== undefined) specParts.push(`### docs/SPEC_LINKS.md\n${specLinks}`)
  const localSpecs = specSourcesText(local.specSources)
  if (localSpecs) specParts.push(`### claude.local.json の specSources\n${localSpecs}`)

  return {
    specSources: specParts.join('\n\n'),
    legacySource: legacySourceText(local.legacySource),
    browserRules: browserRulesText((local as LocalConfig).browser),
    reviewRuleFiles: [
      ...new Set([
        ...(await listMarkdown($, `${projectRoot}/.claude/rules`, /^local-.*\.md$/)),
        ...(await listMarkdown($, `${mainRoot}/.claude/rules`, /^local-.*\.md$/)),
      ]),
    ],
  }
}
