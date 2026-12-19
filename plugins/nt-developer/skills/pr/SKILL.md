---
name: pr
description: PRを作成する際に起動しろ。
argument-hint: "[PRタイトル|PR番号] [--draft] [--label <label>]"
---

PR の作成・編集・push はこの skill でやれ。下で聞く場面以外は聞かずに実行し、URL と適用内容を報告しろ。

`mcp__nt-developer__pr_prepare` を呼び、返った `mode` で進めろ。

- `ask_existing`・`merged`: 編集先・新規・中止を選ばせろ
- `push`: push しろ。本文が差分と食い違えば `gh pr edit` で直せ
- `edit`: 他人の PR なら聞いてから、頼まれた変更だけを入れろ
- `create`: `${CLAUDE_SKILL_DIR}/references/body.md` を読んで本文を書き、`mcp__nt-developer__pr_create` で作れ。`merge_count` が2以上の統合 PR なら、本文を `#<番号>` の列挙で足りるか先に聞け。`confirm_body` なら本文の全文で承認を取れ

認識を合わせて着手するときは、本体のチェックアウトにいれば `mcp__nt-developer__worktree_start` に作業内容の名前と要約を渡し、ワークツリーと新しい会話を作れ。ワークツリーにいれば、コミットが無くても `pr_create` を `draft: true` で呼んで Draft の PR を先に作れ。
