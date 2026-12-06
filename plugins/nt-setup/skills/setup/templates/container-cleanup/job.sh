# shellcheck shell=bash
# Docker / Podman の名前の無いボリューム・タグの無いイメージ・ビルドの作業用コンテナを1日ごとに消す
FILES=("nt-container-cleanup.sh|~/.claude/scripts/nt-container-cleanup.sh|755")
LAUNCHD_PLIST="com.claude.nt-container-cleanup.plist"
SYSTEMD_UNITS=("claude-nt-container-cleanup.service" "claude-nt-container-cleanup.timer")
