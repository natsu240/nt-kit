---
name: research
description: 外部の公開情報（公式ドキュメント・Web 記事・OSS のコード）を調べる際に起動しろ。手元の実データ（クラウドの実測値・MCP で読める連携ツール・作業中のリポジトリのコード）の確認には使うな。
argument-hint: "<調査テーマ>"
---

調査テーマ: $ARGUMENTS

`Agent` を `subagent_type: "nt-developer:researcher"` で呼び、`prompt` に調査テーマだけを渡せ。独立したテーマが複数あれば1メッセージに並べろ。
