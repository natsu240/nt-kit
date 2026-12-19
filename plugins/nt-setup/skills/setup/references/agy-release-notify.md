# agy-release-notify

Google Antigravity CLI（`agy`）の正式リリース（`google-antigravity/antigravity-cli` の GitHub のリリース）を定期的に見て、記録より新しいものが出たときだけ Sonnet の claude に持ち主に関わる変更へ絞って日本語で要約させ、持ち主への通知として`~/.claude/state/owner-notify/queue/` に積み、owner-notify ジョブが bot のチャットへ届ける。

## 前提

- `jq` / `gh`（`gh auth status` でログイン済み）
- owner-notify を登録してある。無ければ届かずに積まれたままになる

## 聞く値

| キー | 中身 |
|---|---|
| `BOT` | 登録する Orca の bot（既定: 空で、今の orca automations のまま）。SKILL.md の `BOT` の確認が済んでから `monitor-bot` を入れる |
| `USAGE_PROFILE` | 普段の agy の使い方（Orca での動かし方・サインイン・アカウント・利用枠）。複数行なのでファイルに書いて `@<パス>` で渡せ |
| `TRIGGER` | 確かめる間隔の cron（既定: `*/5 * * * *`）。新着が無ければ claude を起動しない |
| `INTERESTS_PROFILE` | 任意。刺さる変更の基準にする好み（反応する機能・運用）。複数行なのでファイルに書いて `@<パス>` で渡せ。空なら普段の使い方だけで選ぶ |

## 伝えること

- 初回は最新の正式リリース1件だけを要約する
- プレリリースと下書きは対象にしない
- タイトルは `**Antigravity CLI X**` の太字の行。本文は `要対応:`（手元を直す必要がある変更）と `便利:`（普段の使い方が目に見えて良くなる新機能・不具合修正）の1行ずつの箇条書き（合わせて最大3件）で、無ければ送らない
- リリースノートは外部の人が書くので、シェルがファイルに置き、claude には決まったファイルの読み書きと finish の実行だけを指示している。Orca が権限を絞る引数を受け付けないので、権限では止めていない
- 通知を積むのは claude ではなく終わりのコマンドが1回だけやる
- 要約に3回続けて失敗したら、そのリリースは諦め、持ち主に届けずに `~/.claude/state/owner-notify/failures/` に記録する
- 平日の 2:00〜7:00 は claude を起動しない
- 記録は `~/.claude/state/agy-release-notify/state.json`、ログは同じフォルダの `logs/`
