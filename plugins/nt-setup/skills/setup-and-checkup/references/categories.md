# 提案カテゴリと判定基準

「開発向け」に ✓ の付いた分類は、軽くするとき一覧の後ろに並べる。

| カテゴリ | 開発向け | 提案条件 |
|---|---|---|
| plugin (nt-kit)（作者モードのみ） |  | nt-kit 側 explorer が報告したプラグインのうち、未インストールでシグナルに合うもの |
| nt-kit ノウハウ（利用者モードのみ） |  | nt-kit 側と `claude-config`・`local-repos` の結果を突き合わせ、手元に無く有益な仕組みを mod・workflow・セットアップ手順の単位で挙げる |
| 運用ノウハウ（考え方） |  | nt-kit の考え方のうち `~/.claude/CLAUDE.md` に無いもの。各 repo の `CLAUDE.md`・`.claude/` のルールは対象外 |
| plugin (公式) |  | 公式 marketplace にあり、行動シグナルに合うもの。hook を作る公式 plugin は出すな |
| MCP |  | セッション履歴で関連ツールの利用・言及があるが `claude mcp list` に無い（nt-kit の同梱 MCP を含む） |
| mod | ✓ | nt-kit の mod のうち、提供元が未導入で、行動シグナルか CLAUDE.md のルールに合うもの |
| subagent | ✓ | 重い grep・多ファイル Read が多いのに委譲が無い。nt-kit の agent から合うものを出す |
| workflow | ✓ | 独立した並列タスクが多いのに Workflow tool を使っていない |
| セットアップ |  | 疎通確認で未導入と判定したジョブ。explorer が報告した注意書き（トークン消費等）を添えろ |
| plugin 化候補（作者モードのみ） | ✓ | `~/.claude/skills/` の独自 skill で、汎用性があり nt-kit に同名が無い |
| repo clone | ✓ | `checkup_gaps` の `repoClone` |
| MCP 認証 |  | `checkup_gaps` の `mcpAuth`。`unsetEnv` の環境変数をシェル設定ファイルに設定するよう案内しろ |
| local-skill-collision | ✓ | `checkup_gaps` の `localSkillCollision`。プラグイン版が無効化されていると伝え、ローカル skill の削除を提案しろ |
| mcp-scope-duplicate | ✓ | `checkup_gaps` の `mcpScopeDuplicate`。`claude mcp remove <name> -s user` を提案しろ |
| 未導入のコマンド | ✓ | `checkup_gaps` の `missingCommands`。`usedBy` を添え、`install` のコマンドを提案しろ |

## 用語の説明

一覧の項目名・一言説明に次の用語が出るときは、説明を1行添えろ。

| 用語 | 説明 |
|---|---|
| CLAUDE.md | Claude Code が会話のたびに必ず読み込む、ルールを書いたファイル |
| mod | プラグインに入っていて、特定のタイミングで自動実行される小さなプログラム |
| workflow | 複数のサブエージェントを決まった手順で連携させる仕組み |
| launchd | Mac 自身が決まった時刻やログイン時にプログラムを起動する、OS 標準の仕組み |
| systemd | Linux 自身が決まった時刻やログイン時にプログラムを起動する、OS 標準の仕組み（launchd の Linux 版） |
