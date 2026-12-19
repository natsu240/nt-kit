# owner-notify

ほかのジョブ・mod が持ち主へ知らせることを `~/.claude/state/owner-notify/queue/` に1件1ファイルで積み、Orca の bot（`BOT` の bot のフォルダ名の bot）が毎日 7:00〜翌1:59 の1分おきに Haiku（effort low）で起きて届ける。事前チェックは積んだ通知があるときだけ bot を起こし、起こした bot が取り出すまでの5分は次の回で重ねて起こさない。bot は `~/.claude/scripts/owner-notify.ts take` の出力を最後のメッセージに書き、bot のチャットに届く。出した通知は同じフォルダの `sent/` に30日残る。

## 前提

- `orca bot list` に `BOT` の bot（bot 名は `bots/<BOT>/bot.json` の `name`）が無ければ `setup.ts install` が出す `ask:` の行に従って作れ

## 聞く値

| キー | 中身 |
|---|---|
| `BOT` | 登録する Orca の bot のフォルダ名。`bots/` に定義があれば、その bot 名で登録する |

## 伝えること

- 2:00〜7:00 は bot を起こさないので、その間に積んだ通知は 7:00 にまとめて届く（利用枠の5時間の区切りが session-warmup の時刻からずれるため）
- 積んだ通知がある回だけ Haiku が起きてトークンを使う
- プラグイン・ジョブ自身がうまく動かなかった記録は queue に積まず `~/.claude/state/owner-notify/failures/` に置く。持ち主には届けず、nt-setup の sync が人のいるセッションの Claude に1日1回直させる
