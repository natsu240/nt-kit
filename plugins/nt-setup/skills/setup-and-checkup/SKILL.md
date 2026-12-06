---
name: setup-and-checkup
description: Claude Code の環境セットアップ・設定チェックをするときに起動しろ。
effort: low
---

最初に `mcp__nt-setup__checkup_gaps` を呼べ。`NT_KIT_REPO` は返った `repo`、空ならこの SKILL.md のリポジトリだ。nt-kit の中身は毎回そこから集めろ。`nt-developer:explorer` が無ければ `subagent_type` を省いて同じテーマ・報告項目で調べさせ、他の無い道具を使う調査は飛ばせ。GitHub のリンクから読んでいるなら、`references/` は `gh api` の contents で読め。

- `authorMode` が false ならプラグインを勧めず、中の仕組みを報告するだけにしろ
- `${CLAUDE_SKILL_DIR}/references/survey.md` の文面で同意を取り、同じファイルの手順で並列に調べろ
- `cloneDirCandidates` があるときだけ clone 先を聞け。`recentCommits.total` が0なら専門用語に1行の説明を付けろ
- 結果を `references/categories.md` の条件と照らし、未導入のものを挙げろ。壊れているものは修復として出せ
- 公式 plugin で済むものを作り直させるな。頼まれていないコストの指摘・組織の repo の設定を変える提案を出すな
- 項目名・何をするか・どの作業が楽になるかの表で一覧にして区切れ。楽になる作業は集計値でなく、集計値を知らない人に通じる言葉で書け。選ばれた項目だけ、入る内容の全文を添えて「入れる / カスタマイズ / スキップ」を聞け
- 書き換えは1つずつ差分を見せて承認を取り、適用後に試して確かめろ。定期ジョブは `nt-setup:setup` に任せろ
- セッション履歴を原文で引用するな
- 「もういい」と言われたら残りを TODO で出して止まれ
