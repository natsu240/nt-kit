# urgent-notify

Orca の bot（`BOT` の bot のフォルダ名の bot）が、自分宛ての出来事で起きる。起きるのは、bot がいる Slack のチャンネルでの自分へのメンション（`slack.mentioned`）、GitHub での自分へのメンションとアサイン（`github.mentioned`・`github.assigned`）、To か Cc が自分のメール（`gmail.new_email`）、予定の24時間前（`calendar.starting_soon before=1440`。終日の予定と断った予定は除く）、`DEPENDABOT_REPOS` のセキュリティアラート（`github.security_alert`）だ。Dependabot が開いた PR は app の操作なので `github.pr_opened` が起きず、アラートで起こす。

bot は Haiku で動き、出来事の中身だけで緊急かを判定する。予定は `orca calendar get` で説明文と参加者を読み、説明のリンクや案件名の中身も確かめて判定する。緊急でなければ最後のメッセージを `NO_REPLY` だけにして黙る。緊急なら出来事を `~/.claude/state/urgent-notify/` の、日時と回ごとの乱数を名前にしたファイルに書いて `~/.claude/scripts/urgent-notify.sh` に渡し、スクリプトが Opus の `claude -p`（契約中のプラン）で Slack・GitHub・Gmail・カレンダー・Google Workspace・Notion を読んで、何が緊急でどうすべきかの文面を返す。bot はその文面を最後のメッセージに書き、`SLACK_DM` の Slack の DM（空なら bot のチャット）に届く。Opus は `dontAsk` で動き、使えるのは各サービスの読み取りの道具と `gh` の読み取りのコマンドだけだ。出来事のファイルが無いとき・Opus が失敗したとき・9分で読み終わらず打ち切ったときは、何も知らせず記録だけに残す。記録は `~/.claude/state/urgent-notify/urgent-notify.log` に残る。

## 前提

- `orca bot list` に `BOT` の bot（bot 名は `bots/<BOT>/bot.sh` の `NAME`）があり、`bot.sh` の `LINKED`・`LINKED_UNCHECKED` を繋いである。無ければ `setup.sh install` が出す `ask:` の行に従って作れ
- Orca GitHub アプリを入れた組織のリポジトリでしか GitHub のイベントは起きない
- `claude mcp list` で claude.ai の Slack・Notion と `plugin:nt-developer:google-workspace` が Connected

## 聞く値

| キー | 中身 |
|---|---|
| `BOT` | 登録する Orca の bot のフォルダ名。`bots/` に定義があれば、その bot 名で登録する |
| `GOOGLE_EMAIL` | Gmail・カレンダーを見張り、Opus が読む Google アカウント |
| `SLACK_DM` | 届け先の、持ち主と bot の Slack の DM の ID（`D` で始まる）。空なら bot のチャットに届く。tech-news の保存値があればそれを使え |
| `DEPENDABOT_REPOS` | セキュリティアラートと、アサインもレビュアーも付いていない Dependabot の PR を知らせるリポジトリ（`owner/name` のカンマ区切り。空なら見ない） |

## 伝えること

- 緊急とするのは、自分にメンションか To が付いた依頼・催促、期限が今日〜明後日のもの、今日・明日に迫っているのに準備ができていないもの（準備の提案を付ける）、`DEPENDABOT_REPOS` のセキュリティアラート（code scanning・secret scanning と、深刻度が critical か high の Dependabot。アサインもレビュアーも付いていない Dependabot の PR があれば添える）だ。CI・デプロイの失敗、深刻度が medium 以下の Dependabot のアラート、会議の何分前という通知は知らせない。自分が作った PR のコメント・レビューでのメンションは、リポジトリ・状態・向き先を問わず Opus を起こさずに飛ばす。他人の PR・PR 本文でのメンション・Issue・アサイン・PR の作成者を読めなかった出来事は飛ばさず、Opus を起こして判定する
- bot も Opus も外へ何も書き込まない。返信は自分でしろ
- 出来事ごとに Haiku が起き、緊急のときだけ Opus が起きてトークンを使う
- Gmail・カレンダーは Mac から Google に直接つながる。Slack・GitHub のイベントは Orca Cloud を通る
- Dependabot の PR はセキュリティアラートのときだけ見るので、バージョン更新だけの PR は知らせない。アラートの時点で PR がまだ無ければ、アラートだけを知らせる
