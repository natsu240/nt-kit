#!/usr/bin/env bash
# 作業中のリポジトリ名を OTEL_RESOURCE_ATTRIBUTES の project に、ワークツリー内ならそのフォルダ名を worktree に足し（呼び出し元が渡していれば足さない）、PATH 上で次にある claude を起動する。

set -euo pipefail

self_dir=$(cd "${BASH_SOURCE[0]%/*}" && pwd -P)

real=""
IFS=: read -r -a path_dirs <<<"${PATH:-}"
for dir in "${path_dirs[@]}"; do
  [[ -n "$dir" && -d "$dir" ]] || continue
  [[ "$(cd "$dir" && pwd -P)" != "$self_dir" ]] || continue
  if [[ -x "$dir/claude" && ! -d "$dir/claude" ]]; then
    real="$dir/claude"
    break
  fi
done

if [[ -z "$real" ]]; then
  echo "claude の実行ファイルが PATH に見つからない（${self_dir} 以外）" >&2
  exit 127
fi

case ",${OTEL_RESOURCE_ATTRIBUTES:-}," in
  *,project=*) ;;
  *)
    # --show-toplevel はワークツリーのフォルダを返すため、共通の .git の親を使う。
    common=$(git rev-parse --path-format=absolute --git-common-dir 2>/dev/null || true)
    root=${common:+$(dirname "$common")}
    project=$(basename "${root:-$PWD}")
    export OTEL_RESOURCE_ATTRIBUTES="${OTEL_RESOURCE_ATTRIBUTES:+${OTEL_RESOURCE_ATTRIBUTES},}project=${project// /_}"
    ;;
esac

case ",${OTEL_RESOURCE_ATTRIBUTES:-}," in
  *,worktree=*) ;;
  *)
    git_dir=$(git rev-parse --path-format=absolute --git-dir 2>/dev/null || true)
    common=$(git rev-parse --path-format=absolute --git-common-dir 2>/dev/null || true)
    top=""
    [[ -z "$git_dir" || "$git_dir" == "$common" ]] || top=$(git rev-parse --show-toplevel 2>/dev/null || true)
    if [[ -n "$top" ]]; then
      worktree=$(basename "$top")
      export OTEL_RESOURCE_ATTRIBUTES="${OTEL_RESOURCE_ATTRIBUTES:+${OTEL_RESOURCE_ATTRIBUTES},}worktree=${worktree// /_}"
    fi
    ;;
esac

exec "$real" "$@"
