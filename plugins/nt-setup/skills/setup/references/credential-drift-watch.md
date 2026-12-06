# credential-drift-watch

Keychain の `Claude Code-credentials` 項目の更新時刻・`~/.claude/.credentials.json` の有無と mtime・動いている claude プロセス（pid・実行ファイル名・起動時刻だけ）を5分おきに JSON Lines で記録する。前回から更新時刻が変わっていれば `keychain_mdat_changed: true` を付ける。記録だけで、自動修復はしない。

## 前提

- macOS（Keychain を読むので、Linux では `setup.sh list` に出ず、登録もできない）
- `jq`

## 聞く値

無い。

## 伝えること

- 記録は `~/.claude/state/credential-drift-watch/logs/<日付>.log` に残り、7日を超えたものは消える
- スクリプトを直すときは、`security find-generic-password` に `-g` を付けるな（トークンが平文で出る）。claude プロセスの引数を記録するな
