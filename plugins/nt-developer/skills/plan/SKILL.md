---
name: plan
description: 実装・設定変更・調査に着手する前に起動しろ。直すことを頼まれて直し方を示したら、着手してよいかを会話で聞かずに起動し、確定の質問で聞け。
---

単一ファイル・数十行・リポジトリ外なら `references/plan-template.md` の見出しで会話に、他は Issue に書け。

ワークツリーは切るな。Issue なら `references/issue-route.md` を、仕様があれば `references/spec.md` を読め。

## 書く前

- 触るファイルの rules skill を起動しろ。既存の行を変えるなら `git blame` の PR と閉じた Issue を読み、判断を覆す理由を「決めたこと」表に書け
- 最初に目的と成功の形を聞いて「変わること」に書け。決まった分岐は聞き直さず `ユーザー回答` にしろ
- 他はコードを読んでから、ゴールを左右する分岐だけ聞け。残りは `${CLAUDE_SKILL_DIR}/../../references/quality-axes.md` で決めろ
- `browser` があれば、画面の処理を変えるときだけ `画面キャプチャ: 撮る` と書け

## 書き方

- 違反を直すリファクタを先頭のステップにしろ
- 「検証・完了条件」は Claude が確かめる項目だけにしろ。他人の作業と、このマージで動かない環境は書くな。環境は `deploy` とマージ先で決めろ。1時間で確かめられないものは「マージ後に確かめること」へ
- 確認テストで仕様との違いと本番の副作用を判定し、`references/plan-review.md` を当てろ

## 実装に着手する前に承認を取れ

`mcp__nt-developer__plan_confirm` の `checks` に、確認テストの断定文・外から見た結果を変える決めたこと・未確認のことを渡せ。承認後は implement へ進め。ワークツリーで5ステップ以上なら `mcp__nt-developer__handoff` を `skill: implement`・`close_self: true` で呼べ。
