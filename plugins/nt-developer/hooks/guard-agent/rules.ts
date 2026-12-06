const GENERIC_AGENTS = new Set(['', 'claude', 'general-purpose', 'explore'])

/** 汎用・未指定の subagent_type なら拒否文を返す。 */
export function genericAgentDenial(subagentType: string): string | undefined {
  if (!GENERIC_AGENTS.has(subagentType.toLowerCase())) return undefined
  return `🚫 subagent_type="${subagentType}" での Agent 起動は禁止。広範なコードベース調査は nt-developer:explorer、その他のタスクも専用エージェント一覧から選び直せ。claude / general-purpose / Explore / 未指定は、メインループでもサブエージェント配下でも例外なく使用不可。`
}

export function forkDenial(subagentType: string): string | undefined {
  if (subagentType !== 'fork') return undefined
  return '🚫 Agent(subagent_type: "fork") の直接起動は禁止。\n   fork が必要なら SKILL.md に context: fork を指定したスキル経由で使え。'
}

export function teamDenial(teamName: string): string | undefined {
  if (teamName === '') return undefined
  return '🚫 Agent(team_name: "...") による Agent Teams の起動は禁止。\n   team_name を指定せず通常の Agent 呼び出しにしろ。複数の独立調査を並列に投げたいだけなら、1メッセージに複数の Agent 呼び出しを並べれば足りる。'
}

const INVESTIGATE = /調査|確認して|真偽|裏取|裏付|事実確認|本当か|実在するか|実在するのか|徹底/
// 「一次ソース」はソースコードも指す語なので入れない
const EXTERNAL_WEB = /公式ドキュメント|公式サイト|公式ブログ|WebFetch|WebSearch|ウェブ検索|Web検索|ウェブで|GitHubリポジトリ|ブログ記事/
const INTERNAL = /Notion|notion-|Slack|slack_|Linear|Confluence|Google Drive|スプレッドシート|Sheets|ローカルファイル|ローカルのファイル|リポジトリ内|リポジトリ配下|コードベース/
const OWN_REPO_READ = /\bgh[ \t]+(issue|pr)\b|\bgit[ \t]+(log|blame|show)\b/
const OTHER_REPO = /(^|[ \t])(--repo|-R)([ \t=]|$)/
const EXTERNAL_TOOL = /WebFetch|WebSearch|外部URL|外部ウェブ|外部サイト|ウェブ検索|Web検索/
// 「WebFetch / WebSearch の合計」のように、ツール名を集計の対象として書いた箇所
const TOOL_METRIC = /(?:WebFetch|WebSearch)(?:[\s/・、と]*(?:WebFetch|WebSearch))*\s*の?\s*(?:回数|合計|件数|呼び出し回数|呼び出し数|割合|内訳)/g
const PROHIBITION = /使うな|使用するな|使用禁止|使わない|使わず|禁止|行うな|するな|しないで|アクセスするな|なしで|不要/

/** 外部ウェブの語も別リポジトリの指定も無い行で、gh・git で手元のリポジトリの Issue・PR・履歴を読む依頼か。 */
function readsOwnRepo(text: string): boolean {
  return text.split('\n').some(line => OWN_REPO_READ.test(line) && !OTHER_REPO.test(line) && !EXTERNAL_WEB.test(line.replace(TOOL_METRIC, '')))
}

/** 外部ウェブでの事実確認をサブエージェントへ丸投げする依頼文か（連携ツール・ローカルの調査と、ツール名を集計の対象として書いた箇所と、外部アクセスを禁じた依頼は除く）。 */
export function delegatesWebResearch(text: string): boolean {
  if (!INVESTIGATE.test(text) || !EXTERNAL_WEB.test(text.replace(TOOL_METRIC, '')) || INTERNAL.test(text) || readsOwnRepo(text)) return false
  return !text.split('\n').some(line => EXTERNAL_TOOL.test(line) && PROHIBITION.test(line))
}

export const WEB_RESEARCH_DELEGATION = `🚫 外部ウェブでの事実確認をサブエージェントに丸投げしようとしているため禁止しました。

WebFetch/WebSearch のメインループ直叩きを塞ぐ規制があるが、Agent 経由でサブエージェントに投げると同じ規制を迂回できてしまう。外部情報の調査・真偽確認・公式ドキュメントの取得が目的なら、まず Skill ツールで \`nt-developer:research\`(/research) を起動しろ。

もしこれが外部ウェブ調査ではない（コード調査・ドキュメント調査等）のに誤検知したのであれば、委譲プロンプトに次のどれかを明記して再試行しろ。どれかが入っていればこの hook は素通しする。自己判断で「誤検知だから」と別の手段へ迂回するな。

- ドキュメントを読むなら、実際に触る連携ツール名（Notion / Slack / Linear 等）
- ローカルのコードを読むだけなら、「ローカルファイルのみ」「リポジトリ内」「リポジトリ配下」のいずれか
- 手元のリポジトリの Issue・PR・履歴を読むだけなら、使うコマンド（gh issue / gh pr / git log / git blame / git show）を、外部ウェブの語と別の行に --repo / -R を付けずに書く`

/** 本文へ Agent の呼び出しを印字した行があるか。説明として引用した囲みコードブロック・インラインコードは除く。 */
export function printsAgentCall(text: string): boolean {
  let fenced = false
  const bare: string[] = []
  for (const line of text.split('\n')) {
    if (/^\s*(```|~~~)/.test(line)) {
      fenced = !fenced
      continue
    }
    if (!fenced) bare.push(line.replace(/`[^`]*`/g, ''))
  }
  return bare.some(line => /^Agent\((\{|\s*$)/.test(line))
}

export const PHANTOM_AGENT_CALL = [
  '🚫 Agent の呼び出しを応答本文へ印字しただけで、ツールとしては実行していません。',
  '   サブエージェントは起動しておらず結果も存在しません。起動したかのように書いたなら訂正しろ。',
  '   本当に必要なら Agent ツールを実際に呼べ。ファイルを読むだけの用途なら委譲せず自分で読め。',
  '   Agent(subagent_type: "fork") の直接起動は禁止だ。fork が必要なら SKILL.md に context: fork を指定したスキル経由で使え。',
].join('\n')
