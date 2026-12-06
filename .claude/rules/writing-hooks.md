---
paths:
  - "plugins/*/hooks/**"
  - ".claude/skills/*/hooks/**"
---

# hook を書くときの注意

- hook は mod（`hooks.json` の `modules` から読む `register.ts`）で書け。bash の hook を足すな
- 拒否は `tool.call` で `{ deny: <理由> }` を返せ。テストは `*.test.ts` に書き、`claude plugin test` で回せ
- 拒否する hook のテストには「止めてはいけない例」も入れろ。誤検知はそのまま日常の作業が止まる
- 判定の部品を各フォルダの `register.ts` に書き写すな。`hooks/shell/` に置いて呼べ（片方だけ直すと、一方は止めるのに一方は素通しする）。クォートの中身を落とすのは `hooks/shell/strip.ts` を使え
- mod の中の `$.process.run` には Bash の hook が効かない。`gh`・`orca`・`aws` を実行するツールは、Bash と同じ判定の関数を通してから実行しろ
- トースト・ステータス表示は `$.ui.toast`・`$.ui.status` を直接呼ばず、`hooks/shell/chat-ui.ts` の `toast`・`status` を通せ。Orca の ChatUI は生の JSON のままチャットに出す
- 人が見ている起動でだけ動かす処理は `isInteractive` でなく `hooks/shell/chat-ui.ts` の `isAttended` で判定しろ。Orca の ChatUI では `isInteractive` が偽になる
- `$` は関数宣言にだけ渡せ。アロー関数・関数の配列に渡すとエンジンが読み込みを拒む
- コンストラクタの引数でプロパティを宣言するな。エンジンは型を落とすだけで動かすので構文エラーになる
- `userConfig` の `multiple` の値は、配列でもカンマ区切りの文字列でも受け取れ。`claude plugin configure` は1つの文字列で保存する
