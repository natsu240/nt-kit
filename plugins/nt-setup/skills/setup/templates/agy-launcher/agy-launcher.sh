#!/bin/bash
# Google Antigravity CLI（agy）を起動するたびに agy update で新しい版を取ってから、本物の agy を起動する。nt-setup の agy-launcher が置いた写し。
set -euo pipefail

dir="$HOME/.local/share/agy"
real="$dir/agy"
checked="$dir/update-checked"
# 起動を待たせる上限。過ぎたら手元の版で起動し、更新は裏で続けて次の起動で使う。
wait_seconds=${AGY_LAUNCHER_UPDATE_WAIT:-10}
# 裏で続ける更新を打ち切る上限。ネットにつながらないときに更新のプロセスを残さない。
limit_seconds=${AGY_LAUNCHER_UPDATE_LIMIT:-600}

# agy acp（Orca のチャット）は自分では更新しないが、agy update は実行した本物の場所を新しい版に置き換える。
update() {
  local pid i

  # 続けて起動するときに毎回待たないよう、1分以内に確かめていれば飛ばす。
  [[ -z "$(find "$checked" -mmin -1 2>/dev/null)" ]] || return 0
  touch "$checked"

  # agy acp は stdout で JSON-RPC を話すので、更新の出力はファイルへ回す。
  # agy update は古い版を agy.<数字>.old として残すので、更新の後に消す。perl の alarm は exec の後も残り、上限で更新を止める。
  # Orca はチャットを閉じるときプロセスグループごと SIGTERM を送るので、setsid で別のセッションにして更新を止めさせない。
  # shellcheck disable=SC2016
  nohup perl -MPOSIX -e 'setsid; exec @ARGV' bash -c 'perl -e "alarm shift; exec @ARGV" "$1" "$2" update; rm -f "$3"/agy.*.old' _ \
    "$limit_seconds" "$real" "$dir" >"$dir/update.log" 2>&1 </dev/null &
  pid=$!

  for ((i = 0; i < wait_seconds * 10; i++)); do
    kill -0 "$pid" 2>/dev/null || return 0
    sleep 0.1
  done
}

if [[ ! -f $real || ! -x $real ]]; then
  echo "agy が $real に無い" >&2
  exit 127
fi

[[ ${1:-} == update ]] || update

exec "$real" "$@"
