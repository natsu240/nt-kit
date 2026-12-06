#!/usr/bin/env bash
# ほかのジョブ・mod が積んだ持ち主宛ての通知を取り出す。precheck は積んだ通知があるときだけ 0 を返し、take は古い順に本文を区切り線でつないで出し、出した通知を sent/ へ移す。

set -euo pipefail

export TZ=Asia/Tokyo
export PATH="$HOME/.local/bin:/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin:$PATH"

# 送る側（nt-setup・nt-developer の mod と各ジョブ）は queue/<エポックミリ秒>-<乱数>.md に1件1ファイルで書く。
QUEUE_DIR="$HOME/.claude/state/owner-notify/queue"
SENT_DIR="$HOME/.claude/state/owner-notify/sent"
SENT_RETENTION_DAYS=30

queued() {
    find "$QUEUE_DIR" -maxdepth 1 -type f -name '*.md' 2>/dev/null | sort
}

cmd_precheck() {
    [[ -n "$(queued)" ]]
}

cmd_take() {
    local file first=1
    mkdir -p "$SENT_DIR"
    while IFS= read -r file; do
        [[ -n "$file" ]] || continue
        [[ "$first" -eq 1 ]] || printf '\n---\n\n'
        first=0
        cat "$file"
        mv "$file" "$SENT_DIR/"
    done < <(queued)

    find "$SENT_DIR" -type f -mtime "+${SENT_RETENTION_DAYS}" -delete 2>/dev/null || true
}

case "${1:-}" in
    precheck) cmd_precheck ;;
    take) cmd_take ;;
    *) echo "使い方: owner-notify.sh precheck | take" >&2; exit 2 ;;
esac
