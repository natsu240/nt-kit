# plugin-release-watch

他の人が運用しているプラグインリポジトリのリリースを定期的に見て、新着があれば Sonnet の claude が中身を読み、取り込む価値のあるものが見つかったときだけ自分のリポジトリへ Issue を1件立てる。実装はしない。

## 前提

- `jq` / `gh` / `git`
- `gh api repos/<owner>/<repo> --jq .full_name` で監視元を読める

## 聞く値

| キー | 中身 |
|---|---|
| `BOT` | 登録する Orca の bot（既定: 空で、今の orca automations のまま）。SKILL.md の `BOT` の確認が済んでから `monitor-bot` を入れる |
| `WATCH_OWNER` / `WATCH_REPO` | 監視元のリポジトリ |
| `TARGET_OWNER` / `TARGET_REPO` | 起票先のリポジトリ。今開いているリポジトリを既定の候補にしろ |
| `TARGET_DIR` | 起票先の本体のチェックアウトの絶対パス。claude はここのスキル・hook を読んで突き合わせる。`BOT` が空なら、実行のたびにここから新しいワークツリーを作って動き、終わったら30秒後に畳む |
| `ISSUE_LABEL` | Issue に付けるラベル（既定: `import-candidate`）。ASCII にしろ（Slack の `/github subscribe ... +label:"..."` が日本語のラベルを受け付けない） |
| `TRIGGER` | 確かめる間隔の cron（既定: `*/5 * * * *`） |

## 伝えること

- 新着が無いときは claude を起動しない。初回は過去のリリースを追わず、監視元の今の中身を棚卸しする
- 2回目からは、前回見た最後のタグから最新のタグまでを1本の差分として読む
- 起票の前に起票先の全 Issue を候補の機能名で探して経緯を読み、見送った案を再び挙げない。読めなかった回は起票せず次回に回す
- 平日の 2:00〜7:00 は claude を起動しない
- 同じ新着で3回続けて失敗したら、記録だけ進めて諦める
- 記録は `~/.claude/state/plugin-release-watch/<owner>__<repo>.json`、監視元の複製は同じフォルダの `repos/`（数十MBになることがある）
- 立った Issue を Slack で受け取るなら、ユーザー自身が次の3行を打つ。`subscribe` は既定で5種を有効にし、種別を指定しても既定は消えないので、要らないものを `unsubscribe` で切る。打ち終わったら `/github subscribe list features` で `issues` と `+label:'<ラベル>'` の2つだけになったか見させろ（`pulls` が戻っていたらもう一度切らせろ）

```
/github subscribe <owner/repo>
/github unsubscribe <owner/repo> commits releases deployments pulls
/github subscribe <owner/repo> +label:"<ラベル>"
```
