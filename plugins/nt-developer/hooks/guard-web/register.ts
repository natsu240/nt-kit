import type { Register } from 'claude-code'
import { failedGuard } from '../shell/guard'
import { isSkillNamed } from '../shell/records'
import { currentTurn, startTurn, updateTurn } from '../shell/turn'
import { denied } from '../otel/denials'

const RESEARCH_KEYWORDS = /調査|調べて|徹底|確認して|research|一次ソース|verbatim|公式|本当か|本当[？?]|合ってる|まじ|裏取|裏付|事実確認|真偽/
/** 人の入力から数えて、この回数目の WebFetch/WebSearch からは research を求める。 */
const WEB_CALL_LIMIT = 3
const SNIPPET_RULE =
  'WebSearch の結果スニペットは「URL を見つける索引」であって出典にはできない。事実として書くなら WebFetch で本文を取得しろ。記憶・推測で書くしかない場合は、文中に「記憶ベース」「推測」「未確認」のいずれかを必ず明示しろ。'

/** 人の入力に調査の語があるか、WebFetch/WebSearch が回数に届いたなら拒否文を返す。 */
export function webResearchDenial(prompt: string, webCall: number): string | undefined {
  if (RESEARCH_KEYWORDS.test(prompt)) {
    return `🚫 徹底調査の文脈が検出されたため、WebFetch/WebSearch の直叩きを禁止しました。\n\n外部情報の調査・事実確認・裏取りが必要なら、まず Skill ツールで \`nt-developer:research\`(/research) を起動しろ。公式ドキュメントの本文取得・出典管理・スニペット禁止のフローはその中で実施される。\n\n${SNIPPET_RULE}\n\nもしこれが徹底調査ではない軽量確認（1ファイル Read 相当）であれば、ユーザーに「/research 起動不要か」を明示確認してから再試行しろ。`
  }
  if (webCall < WEB_CALL_LIMIT) return undefined
  return `🚫 直近のユーザー発話以降、WebFetch/WebSearch を ${webCall} 回目呼び出そうとしたため禁止しました（キーワード未検出でも回数閾値 ${WEB_CALL_LIMIT} 回に到達）。\n\n同じ調査を自前 WebFetch/WebSearch の繰り返しで行っている可能性がある。まず Skill ツールで \`nt-developer:research\`(/research) を起動し、公式ドキュメントの本文取得・出典管理をそちらのフローに任せろ。\n\n${SNIPPET_RULE}\n\nもし本当に軽量な個別確認の繰り返しであれば、ユーザーに「/research 起動不要か」を明示確認してから再試行しろ。`
}

// MCP で読める URL の形（ワークスペースの中のチャンネル・ページ・ファイル・チケット）だけを拾う。同じドメインの公開ドキュメントは対象外。
const MCP_SOURCES: readonly [string, RegExp][] = [
  ['Slack（mcp__claude_ai_Slack__*）', /[a-z0-9-]+\.slack\.com\/(archives|files|docs|lists|canvas)\//],
  ['Notion（mcp__claude_ai_Notion__*）', /(www\.)?notion\.so\/|app\.notion\.com\/p\//],
  ['Figma（mcp__claude_ai_Figma__*）', /(www\.)?figma\.com\/(design|file|board|proto|slides|make)\//],
  ['Linear（mcp__claude_ai_Linear__*）', /linear\.app\/[^/\s]+\/(issue|project|document|view)\//],
  ['Google Workspace（mcp__plugin_nt-developer_google-workspace__*）', /docs\.google\.com\/(document|spreadsheets|presentation|forms)\/|drive\.google\.com\/(file|drive|open)|sheets\.google\.com\//],
]

/** research の調査テーマに、専用の MCP で直接読める情報源の URL があれば拒否文を返す。 */
export function mcpSourceDenial(args: string): string | undefined {
  for (const [source, url] of MCP_SOURCES) {
    const matched = args.match(url)?.[0]
    if (matched !== undefined) return `🚫 調査テーマに ${matched} の URL が含まれている。この情報源は ${source} の MCP ツールで直接読める。research へ丸投げせず、MCP ツールで直接取得しろ。`
  }
  return undefined
}

export const register: Register = on => {
  on('prompt.submit', async ($, e, next) => {
    // スラッシュコマンドの起動は人の発言として数えない
    if (e.command === undefined && e.isMeta !== true) await startTurn($, e.text)
    return next(e)
  }).catch(($, e, next) => next(e))

  on('tool.call', { tool: /^(WebFetch|WebSearch)$/ }, async ($, e, next) => {
    if (e.agentId !== undefined) return next(e)
    await updateTurn($, turn => ({ ...turn, webCalls: turn.webCalls + 1 }))
    const turn = await currentTurn($)
    const reason = turn.researched ? undefined : webResearchDenial(turn.prompt, turn.webCalls)
    return reason === undefined ? next(e) : denied($, e, 'guard-web', reason)
  }).catch(($, e, next) => (next.called ? next(e) : { deny: failedGuard('WebFetch/WebSearch', next.error) }))

  on('tool.call', { tool: 'Skill' }, async ($, e, next) => {
    if (!isSkillNamed(e.skill, ['research'])) return next(e)
    const reason = mcpSourceDenial(e.args ?? '')
    if (reason !== undefined) return denied($, e, 'guard-web', reason)
    if (e.agentId === undefined) await updateTurn($, turn => ({ ...turn, researched: true }))
    return next(e)
  }).catch(($, e, next) => (next.called ? next(e) : { deny: failedGuard('research', next.error) }))

  on('command.run', { command: /^(nt-developer:)?research$/ }, async ($, e, next) => {
    await updateTurn($, turn => ({ ...turn, researched: true }))
    return next(e)
  }).catch(($, e, next) => next(e))
}
