# nt-kit

natsu240 が個人開発に使う Claude Code 向けのプラグインマーケットプレイスです。

各 skill の仕様は `SKILL.md`、hook の挙動は `hooks/` 配下の各フォルダの `register.ts` にあります。

---

## プラグイン一覧

| プラグイン | 役割 |
|---|---|
| **nt-developer** | 開発ワークフローの skill・hook・MCP・出力スタイル |
| **nt-setup** | 定期ジョブのセットアップ（`nt-developer` が必要） |


---

## インストール

```bash
claude plugin install <プラグイン名> --marketplace natsu240/nt-kit
```

`nt-setup` を入れて `/setup-and-checkup` を実行すると、必要なプラグインと設定を提案します。プラグインを入れずに試すなら、次の依頼文を Claude Code に貼ってください。

```text
https://github.com/natsu240/nt-kit/blob/main/plugins/nt-setup/skills/setup-and-checkup/SKILL.md をやって。gh api で読む。先に gh が使えて GitHub にログイン済みかを確かめ、使えなければ gh を使うよう勧めて、使うと答えたら導入とログインまで進めてから読んで。
```

## 初期設定

### MCP サーバー (nt-developer)

| MCP サーバー | 役割 | 事前準備 |
|---|---|---|
| google-workspace | Google Workspace の操作 | OAuth の ID とシークレットを、環境変数 `GOOGLE_OAUTH_CLIENT_ID`・`GOOGLE_OAUTH_CLIENT_SECRET`、`~/.claude/secrets/google-workspace-oauth-client-id`・`google-workspace-oauth-client-secret`（権限 600）、macOS の Keychain（同じ名前のサービス）、WSL では Windows の資格情報マネージャー（同じ名前の汎用資格情報）のどれかに置く。そろわなければ起動しない |

### ブラウザ操作 (nt-developer)

Orca と Google Chrome（または Chromium）を入れてください。

### 日本語出力スタイル (nt-developer)

`~/.claude/settings.json` に次を足すと、全プロジェクトで日本語の出力スタイルになります。

```json
{
  "outputStyle": "nt-developer:日本語"
}
```

## プロジェクト側の設定ファイル

対象リポジトリの本体のチェックアウト直下に置きます。コミットしないものは `~/.config/git/ignore` に `**/CLAUDE.local.md`・`**/claude.local.json`・`**/.claude/rules/local-*.md` を足して除外してください。

| 設定ファイル | 役割 |
|---|---|
| `CLAUDE.local.md` | 毎回守る短い個人ルール |
| `claude.local.json` | mod が読む値（下の表） |
| `.claude/rules/local-*.md` | 特定のファイルを触るときだけ守る個人ルール |
| `docs/SPEC_LINKS.md` | 仕様書の URL 一覧 |

`claude.local.json` のキー:

| キー | 役割 |
|---|---|
| `skipConfirm` | 工程ごとのセッション分離を省く |
| `plan` | 計画の置き場（`location`: `issue` か `plans`） |
| `worktree` | ワークツリーとブランチの作り方 |
| `branchCleanup` | マージ後に消すブランチ |
| `merge` | Approve を待たない admin マージ |
| `pr` | レビュワーを付けない運用と、PR 本文の確認 |
| `deploy` | マージ後のデプロイの監視 |
| `aws` | 環境ごとの AWS profile |
| `commentGuard` | コメント出典チェックの除外 |
| `specSources` | コードレビューが読む仕様書 |
| `legacySource` | 移行元コードの場所 |
| `browser` | 画面操作の URL とログイン（`sh -c` の文字列に `{user}` を埋め込むな） |

<details>
<summary>claude.local.json のテンプレート</summary>

```json
{
  "skipConfirm": { "sessionSplit": false },
  "plan": { "location": "issue" },
  "worktree": {
    "enforce": true,
    "baseBranch": "main",
    "name": "issue-<番号>",
    "labelRules": [
      { "prefix": "hotfix-", "name": "hotfix-yourname-<名前>", "baseBranch": "origin/staging" },
      { "name": "<版>-yourname-<名前>", "baseBranch": "origin/<版>" }
    ],
    "versionBranch": { "pattern": "^dev-(\\d+)\\.(\\d+)\\.(\\d+)$", "releaseBranch": "master" }
  },
  "branchCleanup": { "deletePatterns": ["^dev-\\d+\\.\\d+\\.\\d+-[a-z]+-[a-z0-9-]+$", "^hotfix-[a-z]+-[a-z0-9-]+$"] },
  "merge": { "admin": false },
  "pr": { "noReviewer": false, "confirmBody": false },
  "deploy": { "workflow": "deploy.yml", "watch": "gh run watch <run-id> --exit-status", "duration": "20〜30分" },
  "aws": { "profiles": { "prd": "your-profile-prd", "dev": "your-profile-dev" } },
  "commentGuard": { "excludePaths": ["**/validationRules.ts"], "extraPatterns": ["V-[0-9]+"] },
  "specSources": {
    "documents": [{ "name": "仕様書", "url": "https://github.com/<owner>/<repo>/blob/main/docs/spec.md", "role": "ページごとの仕様" }]
  },
  "legacySource": { "path": "/path/to/legacy", "structure": "- `src/` — 画面ごとの処理" },
  "browser": { "url": "html/.env の APP_URL", "login": { "repo": "<リポジトリのルート>", "service": "app", "guard": "web", "user": "<ユーザー>", "url": "<URL>", "form": { "url": "<Laravel 以外のログイン画面の URL>", "fields": { "<入力欄の CSS セレクタ>": "<値>" }, "submit": "<送信ボタンの CSS セレクタ>" }, "command": ["go", "run", "./cmd/batch", "dev-session", "{user}"] } }
}
```

</details>

## 運用・メンテナンス

| コマンド | 役割 |
|---|---|
| `/setup` | 定期ジョブ（自動更新・掃除など）のセットアップ |
| `/reload-plugins` | 更新したプラグインを再起動せずに反映 |

- 同名のスキルが `~/.claude/skills/`・`.claude/skills/` にあれば、そちらが優先されます。
- このリポジトリ自体の開発手順は CLAUDE.md にあります。

注意： 本リポジトリは natsu240 が個人で管理しているものです。
