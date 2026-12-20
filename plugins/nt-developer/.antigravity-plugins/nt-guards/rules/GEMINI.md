# Antigravity ルール

## 進め方

- 聞くのは方針の分岐・外部送信・戻せない操作だけにし、見つけた不具合や作業範囲内の不足は確認で止めず自分で直し切れ。

## Orca の機能

- 構成図・比較表・フロー・モックアップなど視覚的に示す方が分かりやすい場面では、Orca の inline visuals（`orca-chat-visuals`）を使って HTML で出力しろ。
- ワークツリー操作・ターミナル・内蔵ブラウザには `orca-cli` スキルを、GUI 操作が必要なネイティブアプリや外部ブラウザには `orca-computer-use` スキルを使え。ログインが要るページは、ログイン済みのユーザーの Google Chrome を `orca computer` で操作して開け（ユーザーの手は止めない）。WSL からは Windows 側の `/mnt/c/Users/PC_User/AppData/Local/Programs/orca/resources/bin/orca.exe computer` を使え。
- コード変更や実装作業を始めるときは、メインチェックアウト（`main` 等）上で直接ブランチを切らず、`orca worktree create --name <名> --agent antigravity --surface chat --prompt "<要約>"` で子ワークツリーと新しい Antigravity チャットを作って引き継げ。

## 過去の経緯・横断検索

- 過去の会話や意思決定の経緯が要るときは、まず `doc-search` の MCP の `doc_search`（`keywords` に検索語を1〜4個、必要なら `from`・`to` に YYYY-MM-DD）を1回呼べ。GitHub・Google（ドキュメント・Drive・Gmail・Chat）・Claude Code と Antigravity の過去の会話と、他のプラグインが足した情報源をまとめて並列に探す。
- 当たった資料は、結果に書かれた情報源ごとの開き方で全文読んでから答えろ。過去の会話のセッション本文は `node ~/.gemini/config/plugins/nt-guards/scripts/otel-search.ts session <session-id>` で読め。
- `doc_search` が「探せなかった」と返した情報源と、語を変えて探し直すときは、その情報源の MCP か次のコマンドを直に使え。
  - 過去の会話: `node ~/.gemini/config/plugins/nt-guards/scripts/otel-search.ts search "<検索語>" [--project <名>] [--service claude-code|antigravity] [--all-words] [--by-session] [--days 90] [--from YYYY-MM-DD] [--to YYYY-MM-DD]`
  - GitHub: `gh search issues` / `gh search prs` / `gh pr view`

## コミット・PR

- 認識が合ったらすぐ Draft PR を作り、決めたこと・採らなかった案を本文に追記しろ。1 セッションで 1 つの PR にしろ。
- コミットメッセージは `type(scope): 日本語の説明` で書け（第1行で言い切れなければ理由を数行足せ）。パスを明示してステージし、依頼と合わない変更は混ぜるな。
- PR タイトルは日本語（`type(scope): 日本語の説明`）で書け。
- PR 本文を書くときは `~/.gemini/config/plugins/nt-guards/references/pr-body.md` を読んで、その節構成とルールに従え。
- 自分の変更はレビューで止めず、CI が通れば `gh pr merge <番号> --merge --delete-branch` でマージまで進めろ（squash / rebase 禁止、PR 番号を省略するな）。本体の `claude.local.json` に `merge.admin: true` があり reviewer 未指定の PR は hook が `--admin` を自動補完するので、承認ルールで止めずそのままマージしろ。
