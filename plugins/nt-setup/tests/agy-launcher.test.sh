#!/usr/bin/env bash
# agy の起動スクリプトが、起動のたびに agy update を流してから本物を起動し、更新の出力で stdout を汚さず、旧版を消し、1分以内の再起動と遅い更新では待たず、起動スクリプトのプロセスグループが止められても更新を続けることを検証する。setup.ts で登録・解除すると本物を移し・戻すことも検証する。

set -uo pipefail

LAUNCHER="$(cd "${BASH_SOURCE[0]%/*}/../skills/setup/templates/agy-launcher" && pwd)/agy-launcher.sh"
SETUP="$(cd "${BASH_SOURCE[0]%/*}/../skills/setup/scripts" && pwd)/setup.ts"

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

work="$(mktemp -d)"
trap 'rm -rf "$work"' EXIT
home="$work/launch"
dir="$home/.local/share/agy"
mkdir -p "$dir"

# 版を名乗って引数を出す偽の agy。update では stdout に出し、呼ばれたことを記録し、FAKE_NEW があれば自分を新しい版に置き換えて旧版を .old で残す。
make_agy() {
  cat >"$1" <<EOF
#!/bin/bash
if [[ \${1:-} == update ]]; then
  echo "Updating agy..."
  echo update >>"$work/updates"
  sleep "\${FAKE_UPDATE_SLEEP:-0}"
  if [[ -n "\${FAKE_NEW:-}" ]]; then
    cp -p "\$0" "\$0.\$\$.old"
    sed "s/^v=.*/v=\$FAKE_NEW/" "\$0.\$\$.old" >"\$0.tmp"
    chmod +x "\$0.tmp"
    mv "\$0.tmp" "\$0"
  fi
  exit 0
fi
v=$2
echo "run \$v" "\$@"
EOF
  chmod +x "$1"
}

launch() {
  HOME="$home" bash "$LAUNCHER" "$@"
}

updates() {
  wc -l <"$work/updates" 2>/dev/null | tr -d ' ' || echo 0
}

olds() {
  find "$dir" -name 'agy.*.old' | wc -l | tr -d ' '
}

expire_check() {
  touch -t 202001010000 "$dir/update-checked"
}

check "本物が無ければ 127" 127 "$(launch >/dev/null 2>&1; echo $?)"

make_agy "$dir/agy" 1.0.0
check "本物を起動して引数を渡し、更新の出力は stdout に出さない" "run 1.0.0 acp --add-dir /a b" "$(launch acp --add-dir '/a b')"
check "起動の前に agy update を流す" 1 "$(updates)"
check "更新の出力はログに残す" "Updating agy..." "$(cat "$dir/update.log")"

check "1分以内に確かめ済みなら update を飛ばす" "run 1.0.0 1" "$(FAKE_NEW=1.0.1 launch) $(updates)"

expire_check
check "update で入った版で起動する" "run 1.0.1 2" "$(FAKE_NEW=1.0.1 launch) $(updates)"
check "update が残した旧版を消す" 0 "$(olds)"

expire_check
start=$SECONDS
out="$(FAKE_UPDATE_SLEEP=5 FAKE_NEW=1.0.2 AGY_LAUNCHER_UPDATE_WAIT=1 launch)"
check "update が待ちの上限を超えたら手元の版ですぐ起動する" "run 1.0.1 yes" "$out $([[ $((SECONDS - start)) -lt 4 ]] && echo yes || echo no)"
sleep 6
check "待ちを超えた update は裏で続け、次の起動で使う" "run 1.0.2" "$(launch)"
check "裏で続けた update の旧版も消す" 0 "$(olds)"

expire_check
FAKE_UPDATE_SLEEP=5 FAKE_NEW=1.0.3 AGY_LAUNCHER_UPDATE_WAIT=0 AGY_LAUNCHER_UPDATE_LIMIT=1 launch >/dev/null
sleep 6
check "裏の update は打ち切りの上限で止める" "run 1.0.2" "$(launch)"

expire_check
# Orca と同じく起動スクリプトを新しいプロセスグループで起動し、グループごと SIGTERM を送る。
HOME="$home" FAKE_UPDATE_SLEEP=3 FAKE_NEW=1.0.3 perl -MPOSIX -e 'setsid; exec @ARGV' bash "$LAUNCHER" >/dev/null 2>&1 &
group=$!
sleep 1
kill -TERM -- "-$group" 2>/dev/null
wait "$group" 2>/dev/null
sleep 4
check "起動スクリプトのプロセスグループに SIGTERM を送っても裏の update は続き、次の起動で使う" "run 1.0.3 0" "$(launch) $(olds)"

expire_check
before="$(updates)"
launch update >/dev/null
check "agy update を打ったときは先に update を流さず、打った update だけを流す" "$((before + 1))" "$(updates)"

# setup.ts での登録と解除は別の HOME で確かめる。
home="$work/setup"
dir="$home/.local/share/agy"
mkdir -p "$home/.local/bin"
make_agy "$home/.local/bin/agy" 2.0.0

setup() {
  HOME="$home" NT_SETUP_DRY_REGISTER=1 NT_SETUP_EXTRA_ROOTS='' node "$SETUP" "$@" >/dev/null
}

setup install agy-launcher
check "登録すると ~/.local/bin/agy を起動スクリプトへのリンクにする" "$dir/agy-launcher.sh" "$(readlink "$home/.local/bin/agy")"
check "登録すると本物を ~/.local/share/agy/agy へ移す" "run 2.0.0" "$("$dir/agy")"

make_agy "$home/.local/bin/agy.new" 2.1.0
mv -f "$home/.local/bin/agy.new" "$home/.local/bin/agy"
setup sync
check "入れ直して本物に戻っても sync で移し直す" "$dir/agy-launcher.sh run 2.1.0" "$(readlink "$home/.local/bin/agy") $("$dir/agy")"

setup uninstall agy-launcher
check "解除すると本物を ~/.local/bin/agy に戻す" "no run 2.1.0" "$([[ -L "$home/.local/bin/agy" ]] && echo yes || echo no) $("$home/.local/bin/agy")"
check "解除すると起動スクリプトを消す" no "$([[ -e "$dir/agy-launcher.sh" ]] && echo yes || echo no)"

echo "$((total - failures))/$total passed"
[[ "$failures" -eq 0 ]]
