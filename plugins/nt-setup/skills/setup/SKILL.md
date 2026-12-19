---
name: setup
description: launchd / systemd / orca automations の定期ジョブ（自動更新・掃除・監視・通知・OTel 等）をセットアップ・解除するときに起動しろ。
argument-hint: "[ジョブ名]"
effort: low
---

対象: $ARGUMENTS

写し・置き換え・登録は `node ${CLAUDE_SKILL_DIR}/scripts/setup.ts` に任せ、テンプレートを手でいじるな。

- 対象が無ければ `setup.ts list` から選ばせろ
- 3列目のフォルダから見た `../../references/<ジョブ名>.md` を読め。値は既定値・設定・会話から埋め、決まらない値だけ聞け
- `~/.claude/state/nt-setup/<ジョブ名>.json` があれば上書きしてよいか聞け
- 登録した瞬間に動くか・トークンを使うか・外へ送るかを伝えて承認を取り、`setup.ts install <ジョブ名> <キー>=<値>...` を実行しろ。エラーは原因を調べて直し、実行し直せ。setup.ts・テンプレートの不具合なら nt-kit で直す PR を作れ
- 解除は `setup.ts uninstall <ジョブ名>`。記録・ログ・Keychain を消すかを聞け
- シークレットはユーザー自身に置かせ、値を出すな。macOS は `security add-generic-password` で Keychain に、Linux は `~/.claude/secrets/<サービス名>` に値だけの1行で置かせ、権限を 600（フォルダは 700）にさせろ
- orca automations のジョブは、Orca が起動している間だけ動くと伝えろ。手動実行は本番の送信先に届くと伝えてからにしろ
- `BOT` に入れる前に、bot でジョブが使う MCP・skill が動くか確かめろ
- `ask:` の行が出たら従え
