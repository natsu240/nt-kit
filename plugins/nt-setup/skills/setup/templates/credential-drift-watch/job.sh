# shellcheck shell=bash
# Keychain の認証情報と claude プロセスの状態を5分おきに記録する
FILES=("credential-drift-watch.sh|~/.claude/scripts/credential-drift-watch.sh|755")
LAUNCHD_PLIST="com.claude.credential-drift-watch.plist"
ONLY_OS=Darwin
