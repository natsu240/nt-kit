---
name: otel-analysis
description: Claude Code のトークン消費・作業履歴を調べる前に起動しろ。
allowed-tools: Agent, mcp__nt-developer__otel_search, mcp__nt-developer__session_read
---

依頼内容: $ARGUMENTS

- 過去の会話を探して読むだけなら、自分で `otel_search` で探し `session_read` で読め。期間は `from` / `to` に渡せ
- 集計・分析・振り返りは `Agent` を `subagent_type: "nt-developer:otel-analyst"` で呼び、`prompt` に依頼内容を書いて任せろ
