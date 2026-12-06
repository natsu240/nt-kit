import type { EngineInterface } from 'claude-code'
import { searchPastPlans } from '../plan-tools/search'
import { gh, git } from '../shell/process'

export type HistoryFiles = { listPath: string; prBodyPaths: string[] }

const TICKET_ID = /\b[A-Z][A-Z0-9]*(?:-[A-Z][A-Z0-9]*)*-\d+\b/g
const PRS_PER_FILE = 3
const RELATED_PR_LIMIT = 20

/**
 * 過去の計画を探す検索語。文章に出てくるチケット ID と、変更ファイルのファイル名を重複なく並べる。
 */
export function historyKeywords(text: string, changedFiles: readonly string[]): string[] {
  const ids = [...text.matchAll(TICKET_ID)].map(m => m[0])
  const names = changedFiles.map(f => f.split('/').pop() ?? '').filter(Boolean)
  return [...new Set([...ids, ...names])]
}

/**
 * `git log` の件名から、マージした PR の番号を新しい順に重複なく拾う。対象の PR 自身は除く。
 */
export function relatedPrNumbers(subjects: string, currentPr: string, limit: number): string[] {
  const numbers: string[] = []
  for (const line of subjects.split('\n')) {
    const n = /^Merge pull request #(\d+)\b/.exec(line)?.[1] ?? /\(#(\d+)\)\s*$/.exec(line)?.[1]
    if (n && n !== currentPr && !numbers.includes(n)) numbers.push(n)
  }
  return numbers.slice(0, limit)
}

function parsePr(text: string): { title: string; body: string; url: string } | undefined {
  try {
    return JSON.parse(text) as { title: string; body: string; url: string }
  } catch {
    return undefined
  }
}

/**
 * 検索語で過去の計画を、変更ファイルごとの直近のマージで関連 PR を探し、一覧と PR の本文をファイルに書く。
 */
export async function collectHistory(
  $: EngineInterface,
  root: string,
  repo: string,
  compareRef: string,
  runDir: string,
  text: string,
  changedFiles: readonly string[],
  currentPr: string,
): Promise<HistoryFiles> {
  const keywords = historyKeywords(text, changedFiles)
  const plans = keywords.length > 0 ? await searchPastPlans($, { keywords, repos: [repo] }) : '検索語が無い'
  const numbers = new Set<string>()
  for (const file of changedFiles) {
    const log = await git($, root, ['log', '--first-parent', '--format=%s', '-n', '50', compareRef, '--', file])
    for (const n of relatedPrNumbers(log.stdout, currentPr, PRS_PER_FILE)) numbers.add(n)
  }
  const prBodyPaths: string[] = []
  const prLines: string[] = []
  for (const n of [...numbers].slice(0, RELATED_PR_LIMIT)) {
    const view = await gh($, root, ['pr', 'view', n, '--json', 'title,body,url'])
    const pr = view.ok ? parsePr(view.stdout) : undefined
    if (!pr) continue
    const path = `${runDir}/history/pr-${n}.md`
    await $.fs.write(path, `# #${n} ${pr.title}\n\n${pr.url}\n\n${pr.body}`)
    prBodyPaths.push(path)
    prLines.push(`- #${n} ${pr.title}（${pr.url}）: ${path}`)
  }
  const listPath = `${runDir}/history/history.md`
  const prHeading = `# 変更ファイルごとに直近でマージした PR（1ファイル ${PRS_PER_FILE} 件、合わせて ${RELATED_PR_LIMIT} 件まで）`
  await $.fs.write(listPath, [`# 過去の計画\n\n${plans}`, `${prHeading}\n\n${prLines.join('\n') || '(なし)'}`].join('\n\n'))
  return { listPath, prBodyPaths }
}
