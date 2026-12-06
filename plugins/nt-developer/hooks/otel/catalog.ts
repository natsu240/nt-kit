/** 同梱の集計を、依頼の種類ごとに引ける表にする。 */
export const CATALOG = [
  '| 依頼 | name |',
  '|---|---|',
  '| 呼び出し元ごとのコスト（期間も問いも無いときの既定） | cost_by_query_source.json |',
  '| モデルごと | cost_by_model.json |',
  '| 日付ごと | cost_by_day.json |',
  '| プロジェクトごと | cost_by_project |',
  '| 無人実行のジョブごと | cost_by_job.json |',
  '| 対話起動 / claude -p ごと | cost_by_entrypoint.json |',
  '| Claude Code のバージョンごと（1回あたり平均で比べる） | cost_by_version.json |',
  '| サブエージェントの中身・effort／モデル別 | cost_by_agent_type |',
  '| 属性の有無・型・値の例 | fields（args にイベント名） |',
  '| ワークフロー単体 | cost_by_workflow.json |',
  '| 出力小・キャッシュ読込大の無駄 | waste_cache_heavy.json → 多ければ waste_cache_heavy_ratio.json |',
  '| メイン会話が重い原因（ツールの結果サイズ） | tool_result_size_by_tool.json |',
  '| メイン会話が重い原因（長時間セッション） | session_cache_read_ranking.json |',
  '| 作業内容の時系列 | work_timeline.json |',
  '| 起動した skill | skill_activation_count.json |',
  '| ツールの内訳・所要時間・失敗率 | tool_usage_pattern.json |',
  '| 何がツールの呼び出しを止めているか | blocked_calls |',
  '| 利用枠がいつ増えたか・その時間帯の消費 | rate_limit_timeline（args に遡る日数） |',
  '| 7日枠1本の消費と100%相当の総コスト | rate_limit_window_cost（args に枠の本数） |',
  '| 返信の長さの週ごとの推移 | reply_length_weekly |',
  '| 接続と件数の確認 | check_env |',
].join('\n')

/** 集計の結果の後に添える読み方。 */
export const NOTES: Record<string, string> = {
  'cost_by_query_source.json': [
    'query_source の意味: repl_main_thread は対話起動のメイン会話、sdk は SDK 経由のメイン会話（app.entrypoint が claude-desktop か sdk-cli）、agent:builtin:<種類> は組み込みのサブエージェント、prompt_suggestion・generate_session_title・compact・web_fetch_apply・web_search_tool は Claude Code が裏で投げる小さな処理。',
    'agent:custom はサブエージェントとメイン会話の一部が混ざるので、サブエージェントの消費は cost_by_agent_type で数えろ。',
  ].join('\n'),
  'cost_by_entrypoint.json': 'cli は対話起動、sdk-cli は claude -p の無人実行。無人実行が疑われるときは sdk-cli の合計を出し、cost_by_job.json でどのジョブかを名指ししろ。',
  cost_by_agent_type: [
    '「(サブエージェントではない: …)」の行はメイン会話の混入なので、サブエージェントの消費から引け。束ねる単位は span_id で、prompt.id で束ねるな。',
    'workflow.name も agent.name も無い古い期間のサブエージェントは「サブエージェントではない」側に入り、span_id の無い古い期間は内訳から外れる（{"exists": {"field": "span_id"}} で境界を確かめろ）。金額が問題になる場面では会話ログで裏を取れ。',
    '合計が突出している行を先頭に置き、名指しで「これが原因」と言い切れ。画面で見たいと言われたら、Grafana の「サブエージェント別・台本別の消費量ランキング」を案内しろ。',
  ].join('\n'),
  rate_limit_timeline: '利用枠は1ポイント動いたときだけ記録され、間の増加は次の記録にまとめて載る。どのセッションが枠を食ったかは切り分けられない。記録が無ければ「枠がいつ減ったかの記録は無い」と書き、消費内訳だけで説明しろ。',
  fields: [
    '設定で有無が変わる属性: attributes.app.entrypoint は OTEL_METRICS_INCLUDE_ENTRYPOINT が無効の期間には無く、跨ぐと件数が合わない。resource.attributes.project は /setup otel の OTEL_RESOURCE_ATTRIBUTES が無い期間には無く、cost_by_project が会話ログの置き場所から逆算する。resource.attributes.worktree はワークツリー内で起動したセッションだけに付き、足す前の記録には無い。',
    'API の本文は env.OTEL_LOG_RAW_API_BODIES が file:<dir> なら attributes.body_ref（Read で開け）、inline なら attributes.body にある。',
  ].join('\n'),
  rate_limit_window_cost: '「使用率100%相当の総コスト」は線形推定で、同じ週の中でしか成り立たない。実測値と書くな。先週の値を今週に使うな。',
}

/** 結果に読み方を添える。 */
export function withNote(name: string, output: string): string {
  const note = NOTES[name]

  return note === undefined ? output : `${output}\n\n${note}`
}
