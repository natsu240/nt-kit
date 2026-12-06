---
name: review
description: 実装が終わった差分のレビュー・コミット・PR に進む前に起動しろ。
---

- マージ済みで「検証・完了条件」に `- [ ]` が残るとき、`claude.local.json` に `deploy` があれば `/nt-developer:deploy-watch` を案内して止まれ。無ければ plan の「書き方」節に合わせ、外れる項目は消して報告に載せず、残りを確かめて `- [x]` にしろ
- `implement` の「review へ進む前にやること」を経ていなければ戻れ

## 入口

計画と `git diff` を全文読め。名指しされた対象の外に広げた変更・仕様と違う挙動に承認記録が無ければ、`${CLAUDE_SKILL_DIR}/../plan/references/spec.md` に従え。

## 画面テストの確認

記載が無ければ plan の「書く前」節で決めて書き込め。「撮る」で全行の変更前後と `画面テスト: ユーザー承認済み` が揃っていなければ、`/nt-developer:implement` を案内して止まれ。撮り直すな。

## レビュー

他の何より先に `mcp__nt-developer__deep_review` を `target` に Issue 番号で呼べ。ここで正誤を調べるな。結果が届いたら添えられた指示どおりに採否を決めろ。

使わない運用のリポジトリでは、差分を `${CLAUDE_SKILL_DIR}/../../references/quality-axes.md` の軸で読め。編集した既存ファイルは全文読み、差分の外の違反も直せ。参照している側は名前と言い換えた語の両方で検索しろ。

## 反映とコミット

指摘を `mcp__nt-developer__plan_update` で計画に反映し、確認せず `/commit` を起動しろ。

## マージ後

- description を差分に合わせろ
- Issue を自分で閉じるな。親のサブ Issue が全部閉じ、親に作業が残らなければ `gh issue close <親>` しろ
- マージは `mcp__nt-developer__pr_merge` でやれ。次の指示が届くまで別の作業に入るな
