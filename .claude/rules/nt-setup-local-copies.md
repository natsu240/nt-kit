---
paths:
  - "plugins/nt-setup/**"
---

# ローカルにだけ実体があるもの

nt-setup の `setup` skill は `~/.claude/` 配下にスクリプトを置いて launchd（macOS）か systemd のユーザー単位（Linux）か `orca automations` に登録する。

`plugins/nt-setup/` を直したら、下の写しを自分で同じ内容に直せ。

- **写し**（`~/.claude/scripts/` の `*.sh` と `*-prompt.md`／`~/.claude/otel/` 配下／`~/.claude/settings.json` の `permissions.allow` と `env`）: `setup.sh` で登録した写し・plist・systemd の unit・orca automations は、プラグインの更新後に nt-setup の mod が保存済みの値で描き直す。それ以外（`setup.sh` を通さずに置いたもの・`settings.json`）はテンプレートを直しても古いまま動き続けるので、対応する写しがローカルに存在するか確認し、あればテンプレートと同じ内容に直せ（報告に書くだけで終わらせるな）。
