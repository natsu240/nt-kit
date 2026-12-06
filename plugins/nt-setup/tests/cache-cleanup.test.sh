#!/usr/bin/env bash
# キャッシュ掃除のテンプレートが、Claude Code の旧版のうち stable に写した版・リンク先・起動中の版・新しい3版と版番号でない名前を残し、1日以上前の .zcompdump の書きかけだけを消すことを検証する。

set -uo pipefail

TEMPLATE="$(cd "${BASH_SOURCE[0]%/*}/../skills" && pwd)/setup/templates/cache-cleanup/cache-cleanup.sh"

failures=0
total=0

check() {
  local label=$1 expected=$2 actual=$3
  total=$((total + 1))
  if [[ "$actual" != "$expected" ]]; then
    failures=$((failures + 1))
    printf 'NG  %s\n  期待: %s\n  実際: %s\n' "$label" "$expected" "$actual"
  fi
}

home="$(mktemp -d)"
bin="$home/.local/bin"
versions="$home/.local/share/claude/versions"
mkdir -p "$bin" "$versions" "$home/.local/share/claude/stable" "$home/.claude/scripts"

# テンプレートが PATH の先頭に足す $HOME/.local/bin へ偽のコマンドを置き、本物のキャッシュに触らせない。偽の lsof は 2.1.7 を開いているプロセスがあると返す。
for cmd in uv podman npm brew; do
  printf '#!/bin/bash\nexit 0\n' >"$bin/$cmd"
done
cat >"$bin/lsof" <<'EOF'
#!/bin/bash
printf '%s\n' p1 n/usr/lib/dyld "n$HOME/.local/share/claude/versions/2.1.7"
EOF
chmod +x "$bin"/*

for v in 2.0.300 2.1.2 2.1.3 2.1.5 2.1.7 2.1.9 2.1.10 2.1.11 2.1.12 2.1.100; do
  touch "$versions/$v"
done
touch "$versions/.2.1.4.corrupt"
echo 2.1.5 >"$home/.local/share/claude/stable/version"
ln -s "$versions/2.1.2" "$bin/claude"

touch "$home/.zcompdump" "$home/.zcompdump.zwc" "$home/.zcompdump.host.local.789"
touch -t 202601010000 "$home/.zcompdump.host.local.123" "$home/.zcompdump.host.local.456"

HOME="$home" /bin/bash "$TEMPLATE" >/dev/null 2>&1

check "stable の版・リンク先・起動中の版・新しい3版・版番号でない名前だけを残す" \
  ".2.1.4.corrupt 2.1.100 2.1.11 2.1.12 2.1.2 2.1.5 2.1.7" \
  "$(find "$versions" -mindepth 1 -maxdepth 1 -exec basename {} \; | sort | paste -sd' ' -)"

check "1日以上前の .zcompdump.<ホスト名>.<pid> だけを消す" \
  ".zcompdump .zcompdump.host.local.789 .zcompdump.zwc" \
  "$(find "$home" -maxdepth 1 -name '.zcompdump*' -exec basename {} \; | sort | paste -sd' ' -)"

check "消した旧版の件数を記録する" "1" "$(grep -c '旧版 4 件削除' "$home/.claude/scripts/cache-cleanup.log")"

rm -rf "$home"

echo "$((total - failures))/$total passed"
[[ "$failures" -eq 0 ]]
