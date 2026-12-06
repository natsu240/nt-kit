# shellcheck shell=bash
# nt-kit のプラグインを Claude Code を起動していない間も最新にする
FILES=("nt-plugin-auto-update.sh|~/.claude/scripts/nt-plugin-auto-update.sh|755")
DEFAULTS=("INTERVAL_SECONDS=10")
LAUNCHD_PLIST="com.claude.nt-plugin-auto-update.plist"
SYSTEMD_UNITS=("claude-nt-plugin-auto-update.service" "claude-nt-plugin-auto-update.timer")
