#!/usr/bin/env bash
# plugins/<name>/ が変わったのに plugin.json の version が base_ref 先端と同じか、部品の増減に対して上げた桁が足りなければ失敗する（`claude plugin update` は version が変わらないと更新しない）。

set -euo pipefail

BASE_REF="$1"
HEAD_REF="$2"

MERGE_BASE="$(git merge-base "$BASE_REF" "$HEAD_REF")"

version_at() {
  local ref="$1" plugin="$2"
  git show "${ref}:plugins/${plugin}/.claude-plugin/plugin.json" 2>/dev/null \
    | node -e 'let s="";process.stdin.on("data",d=>s+=d).on("end",()=>{try{process.stdout.write(String(JSON.parse(s).version??""))}catch{}})'
}

# skill はフォルダ、hook は register.ts を持つフォルダ（判定の部品だけのフォルダは除く）、agent・output style はファイルを1つの部品として数える。
components_at() {
  local ref="$1" plugin="$2" kind
  git ls-tree -d --name-only "${ref}:plugins/${plugin}/skills/" 2>/dev/null | sed "s|^|skills/|" || true
  git ls-tree -r --name-only "${ref}:plugins/${plugin}/hooks/" 2>/dev/null | grep -E '^[^/]+/register\.ts$' | sed "s|/register\.ts$||; s|^|hooks/|" || true
  for kind in agents output-styles; do
    git ls-tree --name-only "${ref}:plugins/${plugin}/${kind}/" 2>/dev/null | grep '\.md$' | sed "s|^|${kind}/|" || true
  done
}

# 2つの version の間で動いた桁（major・minor・patch）。下げた version は振り直しとみなして major と数える。
bump_level() {
  local b1 b2 h1 h2
  IFS=. read -r b1 b2 _ <<<"$1"
  IFS=. read -r h1 h2 _ <<<"$2"
  if [ "$(printf '%s\n%s\n' "$1" "$2" | sort -t. -k1,1n -k2,2n -k3,3n | head -n1)" = "$2" ]; then echo major
  elif [ "$b1" != "$h1" ]; then echo major
  elif [ "$b2" != "$h2" ]; then echo minor
  else echo patch
  fi
}

rank() {
  case "$1" in major) echo 3 ;; minor) echo 2 ;; *) echo 1 ;; esac
}

# 部品の増減から、上げるべき桁の下限と理由を出す。
required_level() {
  local plugin="$1" before after removed added
  before="$(components_at "$MERGE_BASE" "$plugin" | sort)"
  after="$(components_at "$HEAD_REF" "$plugin" | sort)"
  removed="$(comm -23 <(echo "$before") <(echo "$after") | paste -sd ' ' -)"
  added="$(comm -13 <(echo "$before") <(echo "$after") | paste -sd ' ' -)"
  if [ -n "$removed" ]; then echo "major 消した・改名した部品: ${removed}"
  elif [ -n "$added" ]; then echo "minor 足した部品: ${added}"
  else echo "patch"
  fi
}

failed=0
while IFS= read -r plugin; do
  [ -n "$plugin" ] || continue
  base_version="$(version_at "$BASE_REF" "$plugin" || true)"
  [ -n "$base_version" ] || continue
  head_version="$(version_at "$HEAD_REF" "$plugin" || true)"
  [ -n "$head_version" ] || continue
  if [ "$base_version" = "$head_version" ]; then
    echo "ERROR: plugins/${plugin}/ を変更したのに plugin.json の version が ${BASE_REF} と同じ ${base_version} のままです。上げてください。" >&2
    failed=1
    continue
  fi
  read -r required reason <<<"$(required_level "$plugin")"
  bumped="$(bump_level "$base_version" "$head_version")"
  if [ "$(rank "$bumped")" -lt "$(rank "$required")" ]; then
    echo "ERROR: plugins/${plugin}/ の version を ${bumped}（${base_version} → ${head_version}）で上げていますが、${required} 以上が必要です（${reason}）。" >&2
    failed=1
  fi
done < <(git diff --name-only "$MERGE_BASE" "$HEAD_REF" -- plugins/ | cut -d/ -f2 | sort -u)

exit "$failed"
