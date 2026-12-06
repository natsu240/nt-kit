---
paths:
  - "plugins/**"
  - ".claude/skills/**"
---

# 参照している側の確認先

変更した skill / hook / agent / 設定を参照している側を確かめるとき、このリポジトリで見る先はこれだ。

- **リポジトリの中**: README の一覧／`.claude-plugin/marketplace.json` と各 `plugin.json` の description／各 skill が参照している skill 名・節名／`hooks.json`／`scripts/` の検査が見ているパス／`.githooks/`
  - skill を消すときは名前で grep しただけで終わるな。README のプラグイン一覧の用途欄・marketplace.json・plugin.json の description は機能の言い換えで書いてあり、名前検索にかからない
- **リポジトリの外**: グローバルの `~/.claude/CLAUDE.md` と、`plugins/nt-setup/` がローカルに置いた写し。見つかったらその場で直し、直したことを報告に書け（このリポジトリの PR には含められない）
