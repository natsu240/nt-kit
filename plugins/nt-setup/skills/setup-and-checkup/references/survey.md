# 調査

## 同意を取る文面

> これからあなたの Claude Code の使い方を見て、入れると便利そうなものを1つずつ提案します。見るもの:
> - Claude の設定と、Claude に守らせているルール
> - このパソコンにある作業用のフォルダと、その中の Claude 向けの設定
> - 直近30日の Claude の使い方の傾向（どの機能をよく使っているか）
> - GitHub であなたが関わっているプロジェクト
> - Anthropic が公式に配っている追加機能の一覧（同じものを作り直さないため）
> - nt-kit に入っている仕組みと使い方のコツ
>
> 調べるだけで、設定やファイルは何も書き換えません。書き換えるときは1つずつ中身を見せて、OK をもらってからにします。調べるのに数分かかり、Claude の利用枠を少し使います。続けていい？

## explorer

`nt-developer:explorer` を1メッセージで並列に起動しろ。`recentCommits.total` が0なら local-repos を外せ。

| explorer | テーマ | 報告させるもの |
|---|---|---|
| claude-config | `~/.claude/` の CLAUDE.md・settings.json・hooks・agents・skills・workflows | ルールの構成、独自の hook・agent・skill・workflow の名前、settings.json のトップレベルキー |
| session-history | `find ~/.claude/projects -name '*.jsonl' -mtime -30 \| head -200` を集計（利用者モードでは本文を引用させない） | よく呼ばれた skill・tool・MCP のトップ10。作者モードだけ、確かめずに断定して後で訂正した実例の要約を最大2件 |
| local-repos | `CLONE_DIR` 配下の repo と各 `.claude/` | clone 済み repo、プロジェクトごとの設定、owner が組織か個人か |
| nt-kit | `gh api "repos/<NT_KIT_REPO>/contents/plugins/<プラグイン名>/<パス>"` で全プラグイン（clone させるな） | 仕組みごとの一覧と有益さの要約、ジョブごとの「導入済みかの確認方法」と注意書き、README から拾った考え方 |

## メインで並行して調べるもの

- `gh api` で `<NT_KIT_REPO>` の README.md と `plugins` の一覧を読め
- `claude mcp list` と `~/.claude/plugins/installed_plugins.json`
- `https://raw.githubusercontent.com/anthropics/claude-plugins-official/main/.claude-plugin/marketplace.json`
- `curl -fsS --max-time 2 http://localhost:9200` が通れば、`nt-developer:otel-analysis` に直近30日の使い方とコストの傾向を頼め
- explorer が報告した確認方法をジョブごとに実行しろ。launchd のジョブは `launchctl list`、systemd のジョブは `systemctl --user list-timers --all` と `systemctl --user list-unit-files 'claude-*'`、orca automations のジョブは `orca automations list` で見ろ

## 過去に外したもの（作者モード）

候補ごとに名前と仕組みの分類の語で探して本文を読め。分類全体を採らないと決めた記録か、同じ仕組みを消した記録があるときだけ外せ。1つの仕組みを個別に消しただけの記録で、同じ分類の別の候補を外すな。

```bash
gh search issues --repo <NT_KIT_REPO> --state closed "<語>" --json number,title
gh search commits --repo <NT_KIT_REPO> "<語>" --json commit --jq '.[].commit.message|split("\n")[0]'
```
