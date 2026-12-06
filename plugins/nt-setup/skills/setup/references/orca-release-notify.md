# orca-release-notify

Orca（`stablyai/orca`）の正式リリースを定期的に見て、記録より新しいものが出たときだけ Sonnet の claude に普段の使い方と好みに刺さる変更へ絞って日本語で要約させ、自分が起票した Issue の前回からの動きを添えて、持ち主への通知として`~/.claude/state/owner-notify/queue/` に積み、owner-notify ジョブが Slack の DM へ届ける。

## 前提

- `jq` / `curl` / `gh`（`gh auth status` でログイン済み）
- owner-notify を登録してある。無ければ届かずに積まれたままになる

## 聞く値

| キー | 中身 |
|---|---|
| `BOT` | 登録する Orca の bot（既定: 空で、今の orca automations のまま）。SKILL.md の `BOT` の確認が済んでから `monitor-bot` を入れる |
| `USAGE_PROFILE` | 普段の Orca の使い方（使う画面・操作・連携）。複数行なのでファイルに書いて `@<パス>` で渡せ |
| `ISSUE_REPOS` | 自分の Issue を探すリポジトリ（空白区切り。既定: `stablyai/orca anthropics/claude-code`） |
| `TRIGGER` | 確かめる間隔の cron（既定: `*/5 * * * *`）。新着が無ければ claude を起動しない |
| `INTERESTS_PROFILE` | 任意。刺さる変更の基準にする好み（反応する機能・運用）。複数行なのでファイルに書いて `@<パス>` で渡せ。空なら普段の使い方だけで選ぶ |

## 伝えること

- 初回は最新の正式リリース1件だけを要約し、Issue は Open のものの今の状態を載せる
- プレリリースと下書きは対象にしない
- Issue の動きだけでは送らない。リリースの通知に載せる
- タイトルは `**Orca X**` の太字の行。本文は「要対応」「注目」の太字ラベルと1行ずつの箇条書き（各最大3件、使い方と好みで絞る）で、残りは件数と一覧を「その他 N件:」の1行にする
- リリースノートと Issue のコメントは外部の人が書くので、シェルが取ってファイルに置き、claude はそれを読むだけにしている。claude にはこのジョブの start・finish の実行と決まったファイルの読み書きだけを指示している。Orca が権限を絞る引数を受け付けないので、権限では止めていない
- 通知を積むのは claude ではなく終わりのコマンドが1回だけやる
- 要約に3回続けて失敗したら、そのリリースは諦めて「本文を送れなかった」旨だけを claude を起こさずに積む
- 平日の 2:00〜7:00 は claude を起動しない（利用枠の5時間の区切りが session-warmup の時刻からずれるため）
- 記録は `~/.claude/state/orca-release-notify/state.json`、ログは同じフォルダの `logs/`
