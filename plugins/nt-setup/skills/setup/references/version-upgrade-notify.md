# version-upgrade-notify

Claude Code の CHANGELOG.md の先頭の見出しを定期的に見て、記録と違うバージョンが出ていたときだけ Haiku の claude に日本語で要約させ、持ち主への通知として`~/.claude/state/owner-notify/queue/` に積み、owner-notify ジョブが Slack の DM へ届ける。

## 前提

- `jq` / `curl`
- owner-notify を登録してある。無ければ届かずに積まれたままになる

## 聞く値

| キー | 中身 |
|---|---|
| `BOT` | 登録する Orca の bot（既定: 空で、今の orca automations のまま）。SKILL.md の `BOT` の確認が済んでから `monitor-bot` を入れる |
| `TRIGGER` | 確かめる間隔の cron（既定: `*/5 * * * *`）。新着が無ければ claude を起動しないので、短くしても実害は無い |
| `INTERESTS_PROFILE` | 任意。刺さる変更の基準にする好み（反応する機能・運用）。複数行なのでファイルに書いて `@<パス>` で渡せ。空なら使い方を大きく変える新機能を刺さる変更とみなす |

## 伝えること

- 初回は、その時点の最新バージョン1件だけを要約して送る
- タイトルは `**Claude Code X**` の太字の行。本文は「要対応」「注目」の太字ラベルと1行ずつの箇条書き（各最大3件、好みで絞る）で、残りは件数と一覧を「その他 N件:」の1行にする
- npm のバージョンでなく CHANGELOG.md を見ている（npm の公開のほうが CHANGELOG への追記より早いため）
- 通知を積むのは claude ではなく終わりのコマンドが1回だけやる
- 要約に3回続けて失敗したら、そのバージョンは諦めて「本文を送れなかった」旨だけを claude を起こさずに積む
- 平日の 2:00〜7:00 は claude を起動しない（利用枠の5時間の区切りが session-warmup の時刻からずれるため）
- 記録は `~/.claude/state/version-upgrade-notify/state.json`、ログは同じフォルダの `logs/`
