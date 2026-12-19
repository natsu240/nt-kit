#!/bin/bash
# Claude Code を起動するたびに claude update で新しい版を取ってから、versions の実行できる一番新しい版を固定のパスに写して起動する。nt-setup の claude-launcher が置いた写し。
set -euo pipefail

versions_dir="$HOME/.local/share/claude/versions"
stable_dir="$HOME/.local/share/claude/stable"
stable="$stable_dir/claude-code"
checked="$stable_dir/update-checked"
# 起動を待たせる上限。過ぎたら手元の版で起動し、更新は裏で続けて次の起動で使う。
wait_seconds=${CLAUDE_LAUNCHER_UPDATE_WAIT:-10}
# 裏で続ける更新を打ち切る上限。ネットにつながらないときに更新のプロセスを残さない。
limit_seconds=${CLAUDE_LAUNCHER_UPDATE_LIMIT:-600}

# 自動更新はダウンロード完了まで実行権限の無い空ファイルを置くため、実行可能なものだけを候補にする。
latest_version() {
  local path name
  for path in "$versions_dir"/*; do
    name=${path##*/}
    if [[ $name =~ ^[0-9]+\.[0-9]+\.[0-9]+$ && -x $path && -s $path ]]; then
      echo "$name"
    fi
  done | sort -t. -k1,1n -k2,2n -k3,3n | tail -n 1
}

# Orca は自分が起動する Claude に DISABLE_AUTOUPDATER=1 を付けて自動更新を止めるが、claude update はそれでも動く。
update() {
  local bin pid i

  mkdir -p "$stable_dir"
  # subagent などが続けて起動するときに毎回待たないよう、1分以内に確かめていれば飛ばす。
  [[ -z "$(find "$checked" -mmin -1 2>/dev/null)" ]] || return 0
  touch "$checked"

  bin=$stable
  [[ -f $bin && -x $bin && -s $bin ]] || bin="$versions_dir/$(latest_version)"
  [[ -f $bin && -x $bin && -s $bin ]] || return 0

  # perl の alarm は exec の後も残り、上限で更新を止める。
  # Orca はチャットを閉じるときプロセスグループごと SIGTERM を送るので、setsid で別のセッションにして更新を止めさせない。
  nohup perl -MPOSIX -e 'setsid; alarm shift; exec @ARGV' "$limit_seconds" "$bin" update >"$stable_dir/update.log" 2>&1 </dev/null &
  pid=$!

  for ((i = 0; i < wait_seconds * 10; i++)); do
    kill -0 "$pid" 2>/dev/null || return 0
    sleep 0.1
  done
}

[[ ${1:-} == update ]] || update

latest=$(latest_version)
if [[ -z $latest ]]; then
  echo "Claude Code の版が $versions_dir に無い" >&2
  exit 127
fi

# macOS はバンドル外の実行ファイルへの許可をパスで記録するため、実行ファイルのパスを固定する。
if [[ "$(cat "$stable_dir/version" 2>/dev/null)" != "$latest" || ! -x $stable || ! -s $stable ]]; then
  mkdir -p "$stable_dir"
  # 起動中のプロセスを壊さないよう、上書きではなく rename で差し替える。
  cp -p "$versions_dir/$latest" "$stable.tmp.$$"
  mv -f "$stable.tmp.$$" "$stable"
  echo "$latest" >"$stable_dir/version"
fi

exec "$stable" "$@"
