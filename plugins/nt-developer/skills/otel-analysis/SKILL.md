---
name: otel-analysis
description: Claude Code のトークン消費・作業履歴を調べる前に起動しろ。
allowed-tools: Read, Bash, mcp__nt-developer__otel_query, mcp__nt-developer__otel_search, mcp__nt-developer__session_read
---

依頼内容: $ARGUMENTS

OTel ログ（`logs-generic.otel-default`、`http://localhost:9200`）を `mcp__nt-developer__otel_query` で集計しろ。最初に `name: check_env` で接続と件数を確かめ、失敗したら `bash ~/.claude/otel/compose.sh ps` を見ろ。過去の会話を探して読むだけなら `otel_search` で探し `session_read` で読め。

## ルール

- 依頼の期間・突き合わせたい値・出してほしい数字を拾え。期間は `from` / `to` に渡せ（無いと全期間、`panel` は7日）。値が2つなら両方で答え、数字は最初の1行で答えろ。近い集計に丸めるな
- パネル（`http://localhost:3000/d/claude-otel`）で答えられる依頼は `panel` で集計し、数字ごとにパネル名を添えろ。無い名前を渡すと一覧が返る
  - 週間制限側のパネルは金曜 12:00 JST 区切り・週間制限の %
  - 応答の見出しの期間を使え。期間が固定のパネルで依頼の期間と違えば、その期間の値として答えるな
  - Grafana の変換が添えられていれば、書かれた順に当ててから答えろ
- パネルで答えられないときだけ同梱の集計を使い、週は月曜区切り・金額は USD 相当と書け。足りないときだけクエリを組め
- 属性が無いと答える前に `name: fields`（`args` にイベント名）で確かめろ
- 結果を会話の外に出す前に、機密情報が含まれていないか確かめろ

## 前提

- 種類は `event_name`、属性は `attributes.<キー名>` だ。コストとトークンは `api_request` にある
- 利用枠（5時間・7日）の使用率は `claude-rate-limits` にある（`_count` が404なら未導入、導入前の期間は復元できない）。休みの日は `claude-days-off`（`day`・`off`）にある。「レート制限の原因」はまず `rate_limit_timeline` を流せ
- `cost_usd` は請求額でない。「〜ドル相当のトークンを消費した」と書き、従量課金と分かっているときだけ金額削減と言え。定額契約なら目的は利用枠を食っている原因の特定だ。`otel_query` の値は補正済みなので割り直すな。内部単価は公式単価とズレうるので公式単価どおりの金額として読むな。疑ったら `api_request` 1件から逆算し、https://platform.claude.com/docs/en/about-claude/pricing で確かめろ
- 時刻は JST にしろ。組むクエリには `ts_jst` の runtime field（`DateTimeFormatter.ofPattern("yyyy-MM-dd HH:mm").withZone(ZoneId.of("Asia/Tokyo")).format(doc['@timestamp'].value)`）か `date_histogram` の `time_zone: "Asia/Tokyo"` を入れろ
- `fields` の型が text の期間を含む数値の属性は、`Double.parseDouble(doc['attributes.<キー名>.keyword'].value)` で数値化してから集計しろ
- MCP ツールの `tool_result` は `tool_name: mcp_tool` で、名前は `attributes.tool_parameters` の `mcp_server_name`・`mcp_tool_name` にある。mod のツール（`mcp__nt-developer__*` 等）は `plugin_event_name: "mod_tool_result"` の `plugin_attr.tool_name`・`success`・`denied`・`duration_ms` で数えろ（2026-12 以降）
- 止めた呼び出しは、Claude Code の分が `safety_event`（`decision: accept` も含む。属性は `category`・`decision`・`decision_source`・`rule_source`・`reason_code`・`tool_name`）、mod の分が `claude-hook-denials`（`mod`・`tool`・`reason`・`session_id`・`agent_id`・`project`）にある。`reason` が `note: `・`followup: ` で始まる行は拒否に数えるな

## 集計

`name` を省くと `${CLAUDE_SKILL_DIR}/scripts` の同梱の集計の表が返る。期間も問いも無いときだけ表の既定の行を使え。結果に読み方が添えられていれば従え。

## 振り返り・発言の検索

- `work_timeline.json`・`otel_search`・`session_read` は詳細ログが有効なときだけ使える。3つを時系列で突き合わせ、何をきっかけに何をしたかを流れで書け
- ターン中の割り込みの発言は `session_read` で読み、足りなければ `api_request_body` の `The user sent a new message while you were working:` の直後を拾え（初出時刻で1件と数える）
- API の生の本文は `otel_search` の対象外なので、`attributes.body_ref` を Read しろ
- 詳細ログが無い期間でも、`OTEL_LOG_TOOL_DETAILS=1`・`OTEL_LOG_TOOL_CONTENT=1` が有効なら `tool_result`・`tool.output` から再構成できる
