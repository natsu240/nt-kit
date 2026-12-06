# tech-news

Orca の bot（`BOT` の bot のフォルダ名の bot）が毎日 9:00・13:00・18:00 に Opus（effort medium）で起き、`~/.claude/scripts/tech-news-prompt.md` の指示で技術ニュースを Web で調べる。知らせるものがあれば bot の最後のメッセージが `SLACK_DM` の Slack の DM に届き、無ければ最後のメッセージを `NO_REPLY` だけにして黙る。送ったものは nt-setup の mod の道具 `tech_news_sent` で mod の記録に残し、180日以内に送ったものは知らせない。

## 前提

- `orca bot list` に `BOT` の bot があり、Slack を繋いである。無ければ `setup.sh install` が出す `ask:` の行に従って作れ
- `orca bot tools --bot <bot 名>` に nt-setup が出る（bot から `tech_news_sent` を呼ぶため）

## 聞く値

| キー | 中身 |
|---|---|
| `BOT` | 登録する Orca の bot のフォルダ名 |
| `SLACK_USER` | 持ち主の Slack のユーザー ID（`U` で始まる）。既に話題にしたものを外すために発言を検索する。claude.ai の Slack の MCP の `slack_search_users` で調べろ |
| `SLACK_DM` | 届け先の、持ち主と bot の Slack の DM の ID（`D` で始まる）。空なら bot のチャットに届く。urgent-notify の保存値があればそれを使え |
| `ZENN_USER` | 持ち主の Zenn のユーザー名。空なら Zenn は見ない |

## 伝えること

- 知らせる対象は、便利な新しいツール、Orca・Claude Code の新機能のうち nt-kit に未導入のもの、持ち主が使っている技術とその周り（クラウド・コンテナ・CI・IaC）の深刻な脆弱性のうち持ち主のリポジトリか AWS で使っていると確かめたもの（CVE 番号と CVSS、使っている場所を添える）と進化、新しい AI モデル、面白い技術ニュースだ
- 勉強会・イベント、一度送ったもの、持ち主が Slack・Notion・Zenn で既に話題にしたもの、Orca・Claude Code のバージョンが出たことだけの話は知らせない
- 1日3回 Opus が起きてトークンを使う
- bot は外へ書き込まない。指示文を直すときは `templates/tech-news/tech-news-prompt.md` を直せば、sync が写しを描き直し、登録し直しは起きない
