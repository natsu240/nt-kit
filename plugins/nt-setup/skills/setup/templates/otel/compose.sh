#!/bin/bash
# ~/.claude/otel/extra/env.sh があれば読み、collector に追加の設定（OTEL_EXTRA_CONFIG）と鍵（OTEL_EXTRA_KEY）を重ねて、引数をそのまま docker compose に渡す。

set -euo pipefail

export OTEL_EXTRA_KEY="" OTEL_EXTRA_CONFIG=collector-config.yaml
if [[ -f "$HOME/.claude/otel/extra/env.sh" ]]; then
  # shellcheck source=/dev/null
  source "$HOME/.claude/otel/extra/env.sh"
fi

exec docker compose -f "$HOME/.claude/otel/compose.yaml" "$@"
