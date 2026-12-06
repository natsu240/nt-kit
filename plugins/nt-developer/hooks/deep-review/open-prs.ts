import type { EngineInterface } from 'claude-code'
import { gh } from '../shell/process'
import { trimBulkDataDiffs } from './inputs'

export type OpenPr = {
  number: number
  title: string
  body: string
  url: string
  headRefName: string
  baseRefName: string
  files: { path: string }[]
  closingIssuesReferences: { number: number }[]
}

export type OpenPrFiles = { listPath: string; prPaths: string[]; error: string }

const OPEN_PR_LIMIT = 10

/** 対象の PR と今のブランチの PR を除き、変更ファイルが重なるオープン PR を重なりの多い順に上限の件数まで選ぶ。 */
export function overlappingPrs(prs: readonly OpenPr[], changedFiles: readonly string[], currentPr: string, branch: string, limit: number): { pr: OpenPr; overlap: string[] }[] {
  return prs
    .filter(pr => String(pr.number) !== currentPr && pr.headRefName !== branch)
    .map(pr => ({ pr, overlap: pr.files.map(f => f.path).filter(f => changedFiles.includes(f)) }))
    .filter(x => x.overlap.length > 0)
    .sort((a, b) => b.overlap.length - a.overlap.length)
    .slice(0, limit)
}

async function issueText($: EngineInterface, root: string, number: number): Promise<string> {
  const view = await gh($, root, ['issue', 'view', String(number), '--json', 'title,body'])
  if (!view.ok) return ''
  try {
    const issue = JSON.parse(view.stdout) as { title: string; body: string }
    return `### #${number} ${issue.title}\n\n${issue.body}`
  } catch {
    return ''
  }
}

/** 変更ファイルが重なるオープン PR を探し、PR ごとに本文・紐づく Issue・差分を1ファイルに書く。重なる PR が無ければ listPath は空。 */
export async function collectOpenPrs($: EngineInterface, root: string, runDir: string, changedFiles: readonly string[], currentPr: string, branch: string): Promise<OpenPrFiles> {
  const list = await gh($, root, ['pr', 'list', '--state', 'open', '--limit', '200', '--json', 'number,title,body,url,headRefName,baseRefName,files,closingIssuesReferences'])
  let prs: OpenPr[]
  try {
    prs = JSON.parse(list.stdout) as OpenPr[]
  } catch {
    return { listPath: '', prPaths: [], error: `オープン PR の一覧を取れなかった: ${(list.stderr || list.stdout).trim().slice(0, 300)}` }
  }
  const prPaths: string[] = []
  const lines: string[] = []
  for (const { pr, overlap } of overlappingPrs(prs, changedFiles, currentPr, branch, OPEN_PR_LIMIT)) {
    const diff = await gh($, root, ['pr', 'diff', String(pr.number)], 300_000)
    if (!diff.ok) continue
    const issues = (await Promise.all(pr.closingIssuesReferences.map(i => issueText($, root, i.number)))).filter(Boolean)
    const path = `${runDir}/open-prs/pr-${pr.number}.md`
    await $.fs.write(
      path,
      [
        `# #${pr.number} ${pr.title}`,
        `${pr.url}\n\nhead: ${pr.headRefName} / base: ${pr.baseRefName}`,
        `## 重なるファイル\n\n${overlap.map(f => `- ${f}`).join('\n')}`,
        `## PR 本文\n\n${pr.body || '(なし)'}`,
        `## 紐づく Issue\n\n${issues.join('\n\n') || '(なし)'}`,
        `## 差分\n\n${trimBulkDataDiffs(diff.stdout)}`,
      ].join('\n\n'),
    )
    prPaths.push(path)
    lines.push(`- #${pr.number} ${pr.title}（${pr.url}）: 重なる ${overlap.length} ファイル: ${path}`)
  }
  if (prPaths.length === 0) return { listPath: '', prPaths: [], error: '' }
  const listPath = `${runDir}/open-prs/open-prs.md`
  await $.fs.write(listPath, `# 変更ファイルが重なるオープン PR（重なるファイルの多い順に ${OPEN_PR_LIMIT} 件まで）\n\n${lines.join('\n')}`)
  return { listPath, prPaths, error: '' }
}
