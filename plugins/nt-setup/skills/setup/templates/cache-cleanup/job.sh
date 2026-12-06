# shellcheck shell=bash
# uv・npm・Homebrew のキャッシュと古い Podman イメージ・アプリ更新ファイル・Claude Code の旧版を毎日3時に消す
FILES=("cache-cleanup.sh|~/.claude/scripts/cache-cleanup.sh|755")
LAUNCHD_PLIST="com.claude.cache-cleanup.plist"
SYSTEMD_UNITS=("claude-cache-cleanup.service" "claude-cache-cleanup.timer")

# mac-cache-cleanup から改名したので、旧名の登録・写し・記録を外す。
job_post_install() {
  unregister_launchd com.claude.mac-cache-cleanup
  rm -f "$HOME/.claude/scripts/mac-cache-cleanup.sh" "$STATE_DIR/mac-cache-cleanup.json"
}
