# GitHub Issue の description に書く場合

- Issue はブランチ名・`gh issue list` から探せ。この会話で作った Issue には続く依頼も入れろ。実装後なら聞け
- 実装ステップが5つを超えるならサブ Issue を考えろ

## Issue の設定

- `mcp__nt-developer__issue_setup` を `number` と `paths`（触るファイル）で呼べ。空の assignee・label・Start date はツールが埋める
- Type と、まだ決まっていないフィールドを、返った基準で決めろ
- 決めた値を `issue_setup` の `type` と `fields` で設定しろ

## Issue と PR は1対1

- 1つの Issue に PR は1本だ。PR を分けたくなったら、気付いた時点でサブ Issue に切る候補として出せ。複数の Issue を1本の PR にまとめるな（ユーザーが明示したときを除く）
- 前提のブロッカーだけを先にマージしたいときもサブ Issue に切れ。ブランチの Issue（ブランチ名 `issue-<番号>` か、`worktree_args` に issue を渡して記録した Issue）は、そのブランチの PR をマージすると紐付けの有無に関係なく閉じる

## Relationships / Sub-issues

Sub-issues と blocked by / blocking は自動で張るな。計画を書き終えてから候補を出し、承認を取れ。

- Sub-issues: 実装ステップが独立した PR に分かれる見込みのときだけ候補にしろ。承認されたら子を `gh issue create` で作り、`gh issue edit <親> --add-sub-issue <子>,<子>` で紐付けろ。親候補が既に別の Issue の子なら祖父を親にしろ
- 1つのサブ Issue は1セッションで扱え。`CLAUDE.md` が一気通貫の運用でも、次のサブ Issue へ進むときはセッションを分け、次の番号を引き継ぎとして出して終われ
- Relationships: 「今回やらないこと」に他の Issue への依存が書かれているときだけ候補にし、`--add-blocked-by` / `--add-blocking` で張れ
- Relates to: 「今回やらないこと」で別 Issue を作った・既存の Issue を指したら、承認を取らずに `issue_setup` の `relates_to` にその番号を渡して張れ

## 書き方

- 既存の description を全文読み、再現手順・要望・判断材料を「背景」「変わること」に取り込め
- `${CLAUDE_SKILL_DIR}/references/plan-template.md` の並びで書いた全文を `mcp__nt-developer__plan_update` の `body` に渡せ（Claude の作業記録の HTML コメント化・チケット行の除去は `plan_update` がやる）。以降の書き換えは変える箇所だけを `check`・`sections`・`append`・`rename` で渡せ。ローカル専用のパス・作業メモ・ツール名を書くな
- 書いたら URL を示し、確定を聞くときは判断に要る中身を会話に出せ。出す中身は `SKILL.md` の「実装に着手する前に承認を取れ」に従え。既存の記述で計画のどの節にも収まらず残すか決められないものだけ聞け
