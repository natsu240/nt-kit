#!/usr/bin/env bash
# claude を起動する orca automations の事前チェックが、平日 2:00〜7:00 は外部コマンドを1つも呼ばずに飛ばし、それ以外の時刻は先へ進むことを検証する。

set -uo pipefail

TEMPLATES_DIR="$(cd "${BASH_SOURCE[0]%/*}/../skills/setup/templates" && pwd)"

failures=0
total=0

check() {
  local label=$1 expected=$2 actual=$3
  total=$((total + 1))
  if [[ "$actual" != "$expected" ]]; then
    failures=$((failures + 1))
    printf 'NG  期待=%-8s 実際=%-8s %s\n' "$expected" "$actual" "$label"
  fi
}

# テンプレートが PATH の先頭に足す $HOME/.local/bin へ、偽の date と、呼ばれたら記録するだけの外部コマンドを置く。
setup_home() {
  local template=$1 home bin cmd
  home="$(mktemp -d)"
  bin="$home/.local/bin"
  mkdir -p "$bin" "$home/.claude/scripts"
  sed -e "s|__HOME__|$home|g" "$TEMPLATES_DIR/$template" >"$home/.claude/scripts/t.sh"
  mkdir -p "$home/target/.git"
  printf '{"watch": {"owner": "o", "repo": "w"}, "target": {"owner": "o", "repo": "t", "path": "%s/target"}, "label": "l"}\n' "$home" >"$home/.claude/plugin-release-watch.json"
  printf 'prompt\n' >"$home/.claude/scripts/t-prompt.md"

  cat >"$bin/date" <<'EOF'
#!/bin/bash
if [[ " $* " == *" -r "* ]]; then
  exec /bin/date "$@"
fi
opts=()
format=()
for arg in "$@"; do
  if [[ "$arg" == +* ]]; then
    format=("$arg")
  else
    opts+=("$arg")
  fi
done
# GNU の date は -d で、BSD の date は -j -f で日時を渡す。
if /bin/date --version >/dev/null 2>&1; then
  exec /bin/date "${opts[@]}" -d "${FAKE_NOW:0:8} ${FAKE_NOW:8:2}:${FAKE_NOW:10:2}" "${format[@]}"
fi
exec /bin/date -j "${opts[@]}" -f '%Y%m%d%H%M' "$FAKE_NOW" "${format[@]}"
EOF
  for cmd in claude gh curl orca git aws osascript; do
    printf '#!/bin/bash\necho %s >>"$HOME/calls"\nexit 1\n' "$cmd" >"$bin/$cmd"
  done
  chmod +x "$bin"/*
  echo "$home"
}

# 指定した時刻で事前チェックを動かし、外部コマンドを呼んだか 0 で終わったら go、どちらでもなければ skip を返す。
run_at() {
  local template=$1 now=$2 home code
  home="$(setup_home "$template")"
  HOME="$home" FAKE_NOW="$now" bash "$home/.claude/scripts/t.sh" precheck >/dev/null 2>&1
  code=$?
  if [[ -s "$home/calls" || "$code" -eq 0 ]]; then
    echo go
  else
    echo skip
  fi
  rm -rf "$home"
}

# テンプレート / 平日の日付 / 土曜の日付。
targets=(
  "version-upgrade-notify/version-upgrade-notify.sh|20261009|20261010"
  "orca-release-notify/orca-release-notify.sh|20261009|20261010"
  "plugin-release-watch/plugin-release-watch.sh|20261009|20261010"
)

for target in "${targets[@]}"; do
  IFS='|' read -r template weekday saturday <<<"$target"
  name="${template##*/}"
  check "$name: 平日 1:59 は先へ進む" go "$(run_at "$template" "${weekday}0159")"
  check "$name: 平日 2:00 は何も呼ばずに飛ばす" skip "$(run_at "$template" "${weekday}0200")"
  check "$name: 平日 6:59 は何も呼ばずに飛ばす" skip "$(run_at "$template" "${weekday}0659")"
  check "$name: 平日 7:00 は先へ進む" go "$(run_at "$template" "${weekday}0700")"
  check "$name: 土曜 3:00 は先へ進む" go "$(run_at "$template" "${saturday}0300")"
done

echo "$((total - failures))/$total passed"
[[ "$failures" -eq 0 ]]
