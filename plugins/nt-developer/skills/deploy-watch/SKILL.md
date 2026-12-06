---
name: deploy-watch
description: PRマージ後にデプロイ完了を待って後始末する前に起動しろ。
argument-hint: "[Issue番号]"
---

マージ後の確認と後始末だけをやれ。不具合は直さず新しい Issue にしろ。デプロイの無いリポジトリでは起動するな。

- 「検証・完了条件」を `${CLAUDE_SKILL_DIR}/../plan/SKILL.md` の「書き方」節で直せ。外れる項目は消し、残したと報告するな。`- [ ]` はデプロイ待ちと今確かめるものに分けろ。`画面キャプチャ: 撮る` ならデプロイ先の画面確認も待て
- 待つものがあれば、本体の `claude.local.json` の `deploy` を読んで `mcp__nt-developer__deploy_watch` を呼べ。`deploy` に無い経路はコマンドを推測で組まず聞け
- 成功したら `- [ ]` を確かめて `- [x]` にしろ。画面は `nt-developer:browser-operation` で開き、本番なら先に聞け
- 失敗・`NoRun`・`Timeout` はエラーをそのまま報告して止まれ。再実行・ロールバックをするな
- `- [ ]` が残らなければ `mcp__nt-developer__worktree_fold` で畳め
