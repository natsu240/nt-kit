# cache-cleanup

毎日3時に、uv・npm・Homebrew のキャッシュ、7日以上使っていない Podman イメージ、1日以上触られていない codex の導入途中フォルダとアプリ更新ファイル・zsh の `.zcompdump` の書きかけ、`~/.local/share/claude/versions` の Claude Code の旧版を消す。

## 前提

無い。macOS は launchd、Linux は systemd のユーザー単位で動かす。

## 聞く値

無い。

## 伝えること

- 結果と前後の空き容量は `~/.claude/scripts/cache-cleanup.log` に残る
- Podman が動いていない日はイメージの掃除を、Homebrew が無ければその掃除を飛ばす
- 旧名の mac-cache-cleanup を登録していれば、登録するときに旧名の登録・写し・記録を外す
- Claude Code の旧版は、`stable` に写した版・`~/.local/bin/claude` のリンク先・起動中の版・新しい3版を残す
