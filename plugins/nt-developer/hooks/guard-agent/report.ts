import type { AgentReportInput, EngineInterface } from 'claude-code'

/** サブエージェントの種類ごとの、報告が満たすべき条件。 */
const REPORT_CONDITIONS: Record<string, string> = {
  'nt-developer:researcher': '公式ドキュメント・実際の API 応答・実画面・ソースコードに当たって調査し終えた結果であり、各事実に出典（URL か file:line）が付いている。',
  'nt-developer:otel-analyst': '依頼された期間・問いに答える集計結果であり、出した数値がすべて実際のクエリ結果に基づいている。',
  'nt-developer:browser-operator': '依頼された操作手順を最後まで実行し、期待結果を実際の画面で確認した結果が書かれている。',
}

function judgePrompt(condition: string, report: string): string {
  return [
    'サブエージェントの最後の発言（下の「報告」）が次の条件を満たすか判定しろ。',
    `条件: ${condition}`,
    '',
    '判定の規則:',
    '- 報告が JSON の構造化出力そのものなら合格にしろ。',
    '- 確認できなかった点が残っていても、確認を試みた手段と確認できなかった理由が書かれていれば合格にしろ。',
    '- 合格なら {"ok": true}、不合格なら {"ok": false, "reason": "<何が足りないか>"} の JSON だけを返せ。',
    '',
    '報告:',
    report,
  ].join('\n')
}

/**
 * researcher・otel-analyst・browser-operator の報告が条件を満たさなければ、差し戻しを求める文を報告の末尾に足した本文を返す。
 *
 * 前で走った報告も裏で走った報告も親へ届く前にここを通るので、差し戻すのは報告を受け取る親だ。判定に失敗したら報告をそのまま返す。
 */
export async function judgeReport($: EngineInterface, e: AgentReportInput, text: string): Promise<string> {
  const condition = REPORT_CONDITIONS[e.subagentType]
  if (condition === undefined || e.status !== 'completed') return text
  const answer = await $.model.complete({ model: 'haiku', prompt: judgePrompt(condition, text), maxTokens: 300 })
  if (!answer.isAnswered) return text
  const verdict = /\{[\s\S]*\}/.exec(answer.text)?.[0]
  const parsed = verdict === undefined ? undefined : (JSON.parse(verdict) as { ok?: boolean; reason?: string })
  if (parsed?.ok !== false) return text

  return `${text}\n\n⚠️ ${e.subagentType} の報告が条件を満たしていない: ${parsed.reason ?? '理由なし'}。SendMessage で同じエージェント（agentId: ${e.agentId}）に足りない点を伝えて差し戻せ。`
}
