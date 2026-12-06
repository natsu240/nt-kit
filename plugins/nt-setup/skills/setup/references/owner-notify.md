# owner-notify

ほかのジョブ・mod が持ち主へ知らせることを `~/.claude/state/owner-notify/queue/` に1件1ファイルで積み、Orca の bot（`BOT` の bot のフォルダ名の bot）が毎日 7:00〜翌1:55 の5分おきに Haiku（effort low）で起きて届ける。事前チェックは積んだ通知があるときだけ bot を起こす。bot は `~/.claude/scripts/owner-notify.sh take` の出力を最後のメッセージに書き、`SLACK_DM` の Slack の DM（空なら bot のチャット）に届く。出した通知は同じフォルダの `sent/` に30日残る。

## 前提

- `orca bot list` に `BOT` の bot（bot 名は `bots/<BOT>/bot.sh` の `NAME`）があり、Slack を繋いである。無ければ `setup.sh install` が出す `ask:` の行に従って作れ

## 聞く値

| キー | 中身 |
|---|---|
| `BOT` | 登録する Orca の bot のフォルダ名。`bots/` に定義があれば、その bot 名で登録する |
| `SLACK_DM` | 届け先の、持ち主と bot の Slack の DM の ID（`D` で始まる）。空なら bot のチャットに届く。tech-news・urgent-notify の保存値があればそれを使え |

## 伝えること

- 2:00〜7:00 は bot を起こさないので、その間に積んだ通知は 7:00 にまとめて届く（利用枠の5時間の区切りが session-warmup の時刻からずれるため）
- 積んだ通知がある回だけ Haiku が起きてトークンを使う
