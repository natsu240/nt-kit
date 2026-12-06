#!/usr/bin/env bash
# コンテナ掃除のテンプレートが、Podman の古い作業用コンテナ・名前の無い使われていないボリューム・古いタグ無しイメージだけを -f 無しで消し、コンテナ環境が止まっていれば何も消さないことを検証する。

set -uo pipefail

TEMPLATE="$(cd "${BASH_SOURCE[0]%/*}/../skills" && pwd)/setup/templates/container-cleanup/nt-container-cleanup.sh"

HEX_A=$(printf 'a%.0s' {1..64})
HEX_B=$(printf 'b%.0s' {1..64})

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

# テンプレートが PATH の先頭に足す $HOME/.local/bin へ、引数を記録して決まった一覧を返す偽の docker と podman を置き、テンプレートを動かす。本物の podman を呼ばないよう、偽の podman は常に置く。
run_cleanup() {
  local info_exit=$1 home bin
  home="$(mktemp -d)"
  bin="$home/.local/bin"
  mkdir -p "$bin" "$home/.claude/scripts"
  cat >"$bin/docker" <<EOF
#!/bin/bash
echo "\$*" >>"\$HOME/calls"
case "\$1 \$2" in
  "info "*) exit $info_exit ;;
  "volume ls")
    [[ "\$*" == *"dangling=true"* ]] || exit 1
    printf '%s\n' $HEX_A sample-db_db_data app-dev-x_dbdata $HEX_B ;;
  "images -q")
    [[ "\$*" == *"dangling=true"* && "\$*" == *"until=24h"* ]] || exit 1
    printf '%s\n' img1 img2 img1 ;;
  "volume rm") [[ "\$3" == $HEX_B ]] && exit 1; exit 0 ;;
esac
exit 0
EOF
  cat >"$bin/podman" <<'EOF'
#!/bin/bash
echo "podman $*" >>"$HOME/calls"
if [[ "$1" == ps ]]; then
  [[ "$*" == *"--external"* && "$*" == *"until=24h"* ]] || exit 1
  printf '%s\n' "storage bc1" "running run1" "exited ex1" "storage bc2"
fi
exit 0
EOF
  chmod +x "$bin/docker" "$bin/podman"
  HOME="$home" /bin/bash "$TEMPLATE" >/dev/null 2>&1
  grep -E ' rm ' "$home/calls" | tr '\n' ';'
  echo "|$(grep -c '残した' "$home/.claude/scripts/nt-container-cleanup.log")"
  rm -rf "$home"
}

check "24時間以上前の storage 状態の作業用コンテナ・64桁16進の dangling ボリューム・タグ無しイメージだけをこの順に -f 無しで1件ずつ消し、使用中で消せないものは残したと記録する" \
  "podman rm bc1;podman rm bc2;volume rm $HEX_A;volume rm $HEX_B;image rm img1;image rm img2;|1" \
  "$(run_cleanup 0)"

check "コンテナ環境が動いていなければ何も消さない" "|0" "$(run_cleanup 1)"

echo "$((total - failures))/$total passed"
[[ "$failures" -eq 0 ]]
