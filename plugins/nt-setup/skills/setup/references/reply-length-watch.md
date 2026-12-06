# reply-length-watch

Orca の bot（`BOT` の bot のフォルダ名の bot）が毎週月曜 9:00 に Sonnet（effort low）で起き、nt-developer の `otel_query` の集計 `reply_length_weekly` を呼んで、直近6週の応答の長さと長さへの不満の数を `SLACK_DM` の Slack の DM に知らせる。直近の週に長さの不満を言ったセッションの日時・プロジェクト・ID を添え、発言の本文は送らない。

## 前提

- `orca bot list` に `BOT` の bot があり、Slack を繋いである。無ければ `setup.sh install` が出す `ask:` の行に従って作れ
- `orca bot tools --bot <bot 名>` に nt-developer が出る（bot から `otel_query` を呼ぶため）
- OTel のログが手元の Elasticsearch に溜まっている（`/setup otel`）

## 聞く値

| キー | 中身 |
|---|---|
| `BOT` | 登録する Orca の bot のフォルダ名 |
| `SLACK_DM` | 届け先の、持ち主と bot の Slack の DM の ID（`D` で始まる）。空なら bot のチャットに届く。tech-news の保存値があればそれを使え |

## 伝えること

- 週1回 Sonnet が起きてトークンを使う
- 無人の実行（`job` 付き・automations・bot のプロジェクト）の発言と応答は数えない
- 自動では何も直さない。直すかは持ち主が表を見て `/gripe` で決める
