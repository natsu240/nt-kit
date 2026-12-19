#!/usr/bin/env bash
# Claude Code の起動スクリプトが、起動のたびに claude update を流してから一番新しい版を固定のパスに写して起動し、1分以内の再起動と遅い更新では待たず、起動スクリプトのプロセスグループが止められても更新を続けることを検証する。

set -uo pipefail

LAUNCHER="$(cd "${BASH_SOURCE[0]%/*}/../skills/setup/templates/claude-launcher" && pwd)/claude-launcher.sh"

failures=0
total=0

check() {
  local label=$1 expected=$2 actual=$3
  total=$((total + 1))
  if [[ "$actual" != "$expected" ]]; then
    failures=$((failures + 1))
    printf 'NG  期待=%s 実際=%s %s\n' "$expected" "$actual" "$label"
  fi
}

home="$(mktemp -d)"
trap 'rm -rf "$home"' EXIT
versions="$home/.local/share/claude/versions"
stable="$home/.local/share/claude/stable"
mkdir -p "$versions"

# 版を名乗って引数を出す偽の claude。update では呼ばれたことを記録し、FAKE_NEW があればその版を versions に置く。
make_version() {
  cat >"$versions/$1" <<EOF
#!/bin/bash
if [[ \${1:-} == update ]]; then
  echo update >>"$home/updates"
  sleep "\${FAKE_UPDATE_SLEEP:-0}"
  if [[ -n "\${FAKE_NEW:-}" ]]; then
    sed "s/^v=.*/v=\$FAKE_NEW/" "$versions/$1" >"$versions/\$FAKE_NEW.tmp"
    chmod +x "$versions/\$FAKE_NEW.tmp"
    mv "$versions/\$FAKE_NEW.tmp" "$versions/\$FAKE_NEW"
  fi
  exit 0
fi
v=$1
echo "run \$v" "\$@"
EOF
  chmod +x "$versions/$1"
}

launch() {
  HOME="$home" bash "$LAUNCHER" "$@"
}

updates() {
  wc -l <"$home/updates" 2>/dev/null | tr -d ' ' || echo 0
}

# 前回の確かめから1分より前にしておく。
expire_check() {
  touch -t 202001010000 "$stable/update-checked"
}

make_version 1.0.9
make_version 1.0.10
: >"$versions/1.0.11"

check "版番号の順で一番新しい実行できる版を起動し、引数を渡す" "run 1.0.10 -p hello world" "$(launch -p 'hello world')"
check "起動の前に claude update を流す" 1 "$(updates)"
check "固定のパスに写した版を記録する" 1.0.10 "$(cat "$stable/version")"

check "1分以内に確かめ済みなら update を飛ばす" "run 1.0.10 1" "$(FAKE_NEW=1.0.12 launch) $(updates)"

expire_check
check "update で入った版で起動する" "run 1.0.12 2" "$(FAKE_NEW=1.0.12 launch) $(updates)"
check "新しい版に写し直す" 1.0.12 "$(cat "$stable/version")"

expire_check
start=$SECONDS
out="$(FAKE_UPDATE_SLEEP=5 FAKE_NEW=1.0.13 CLAUDE_LAUNCHER_UPDATE_WAIT=1 launch)"
check "update が待ちの上限を超えたら手元の版ですぐ起動する" "run 1.0.12 yes" "$out $([[ $((SECONDS - start)) -lt 4 ]] && echo yes || echo no)"
sleep 6
check "待ちを超えた update は裏で続け、次の起動で使う" "run 1.0.13" "$(launch)"

expire_check
FAKE_UPDATE_SLEEP=5 FAKE_NEW=1.0.14 CLAUDE_LAUNCHER_UPDATE_WAIT=0 CLAUDE_LAUNCHER_UPDATE_LIMIT=1 launch >/dev/null
sleep 6
check "裏の update は打ち切りの上限で止める" no "$([[ -e "$versions/1.0.14" ]] && echo yes || echo no)"

expire_check
# Orca と同じく起動スクリプトを新しいプロセスグループで起動し、グループごと SIGTERM を送る。
HOME="$home" FAKE_UPDATE_SLEEP=3 FAKE_NEW=1.0.15 perl -MPOSIX -e 'setsid; exec @ARGV' bash "$LAUNCHER" >/dev/null 2>&1 &
group=$!
sleep 1
kill -TERM -- "-$group" 2>/dev/null
wait "$group" 2>/dev/null
sleep 4
check "起動スクリプトのプロセスグループに SIGTERM を送っても裏の update は続き、次の起動で使う" "run 1.0.15" "$(launch)"

expire_check
before="$(updates)"
launch update
check "claude update を打ったときは先に update を流さず、打った update だけを流す" "$((before + 1))" "$(updates)"

rm -rf "${versions:?}"/*
check "版が無ければ 127" 127 "$(launch >/dev/null 2>&1; echo $?)"

echo "$((total - failures))/$total passed"
[[ "$failures" -eq 0 ]]
