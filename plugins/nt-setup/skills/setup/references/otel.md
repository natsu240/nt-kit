# otel

OTel Collector・Elasticsearch（日本語の形態素解析 kuromoji 入り）・Grafana の3コンテナを `~/.claude/otel/compose.yaml` で立て、Claude Code のテレメトリを Elasticsearch の `logs-generic.otel-default` に記録する。ログイン時に自動で起動する（macOS は launchd、Linux は systemd user unit）。`otel-analysis` はこの記録を前提に動く。保存期間の上限は無い。

登録すると、コンテナの起動・日本語の区切りの登録（`logs-otel@custom` 等の component template。ログが1件も届く前に済ませる必要がある）・settings.json の `env` への追記・シェルの設定ファイルへの PATH の追記（作業中のリポジトリ名を `project=`、ワークツリー内ならそのフォルダ名を `worktree=` として載せる差し込みスクリプト）までスクリプトがやる。

## 前提

- `docker compose version` が通る（Apple Container CLI は使うな。Elasticsearch のビルドでプラグインの取得がタイムアウトする）
- ディスクの空きが5GB以上
- Linux なら `systemctl --user is-system-running` が `running` か `degraded`（それ以外なら自動起動は登録されず、`bash ~/.claude/otel/compose.sh up -d` を手で打つ運用になる）

## 聞く値

| キー | 中身 |
|---|---|
| `LEVEL` | `metadata`（モデル・トークン数・コスト・実行時間・呼び出し元だけ。推奨）か `detailed`（プロンプト全文・応答全文・ツールの入出力・API の生ボディまで平文で記録し、`otel-analysis` で過去の発言をあいまい検索できる）。違いを伝えて選ばせろ |
| `SHELL_RC` | PATH の行を足すシェルの設定ファイル（`echo $SHELL` で zsh なら `~/.zshrc`）。PATH を書き換える他の行より後に足すことを伝えて承認を取れ。空なら足さない |

## 伝えること

- 記録の `cost_usd` は請求額ではなく、同じトークン量を従量課金で使ったときの換算値。サブスクリプションなら利用枠の目安でしかない
- `user.email` や `session.id` も記録される。ディスクを使い続けるので、ときどき `docker exec claude-elasticsearch du -sh /usr/share/elasticsearch/data` で見るよう勧めろ
- プラグインの更新で `compose.yaml`（Elasticsearch のメモリの上限もここにある）か Elasticsearch の `Dockerfile` が変わると、次の対話セッションの開始時に裏でコンテナを作り直す。ログは `~/.claude/otel/sync-recreate.log` に出る
- 走っているセッションには `project=` / `worktree=` が付かない。閉じて開き直すまで空のまま
- Podman なら、machine の再起動後にコンテナを戻す保険として `podman machine ssh 'sudo systemctl enable --now podman-restart.service'` をユーザー自身に打たせてよい。`sudo` を勝手に打つな
- Linux でログインしていない間も動かすなら `sudo loginctl enable-linger "$USER"` をユーザー自身に打たせろ
- 解除しても settings.json の OTel の `env` は消えないので、手で消すよう案内しろ

## Grafana での見方

`http://localhost:3000/d/claude-otel` を渡せ。ログインは要らない。

自分で集計を書くなら、`.keyword` は `resource.attributes.project` / `attributes.model` / `attributes.query_source` / `attributes.agent_type` / `attributes.workflow.name` に付け、`event_name` には付けるな。
