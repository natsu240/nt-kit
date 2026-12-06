#!/usr/bin/env bash
# Google Workspace の MCP の起動用スクリプトが、OAuth の ID とシークレットを置き場所の順に探し、そろわなければ起動しないことを検証する。

set -uo pipefail

SCRIPT="$(cd "${BASH_SOURCE[0]%/*}/../scripts" && pwd)/google-workspace-mcp.sh"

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

# 偽の uvx・uname・security・powershell.exe・wslpath を置いたホームを作る。uvx は受けた値・引数・標準入力の1行目を書き出し、powershell.exe は標準入力を読む。
setup_home() {
  local os=$1 home bin
  home="$(mktemp -d)"
  bin="$home/bin"
  mkdir -p "$bin"
  printf '#!/bin/bash\nread -r input\necho "$GOOGLE_OAUTH_CLIENT_ID $GOOGLE_OAUTH_CLIENT_SECRET $* $input" >"$HOME/uvx"\n' >"$bin/uvx"
  printf '#!/bin/bash\necho %s\n' "$os" >"$bin/uname"
  printf '#!/bin/bash\ncase "$*" in *client-id*) echo keychain-id ;; *client-secret*) echo keychain-secret ;; esac\n' >"$bin/security"
  printf '#!/bin/bash\ncat >/dev/null\nprintf "win-id\\r\\nwin-secret\\r\\n"\n' >"$bin/powershell.exe"
  printf '#!/bin/bash\necho "C:\\\\x"\n' >"$bin/wslpath"
  chmod +x "$bin"/*
  echo "$home"
}

# 起動用スクリプトに MCP への要求を標準入力で渡して動かし、uvx が受けたものか、起動しなかったら終了コードと標準エラーの有無を返す。
launch() {
  local home=$1 code
  shift
  env -i HOME="$home" PATH="$home/bin:/usr/bin:/bin" "$@" bash "$SCRIPT" --tools gmail <<<request >/dev/null 2>"$home/stderr"
  code=$?
  if [[ -f "$home/uvx" ]]; then
    cat "$home/uvx"
  else
    echo "exit=$code stderr=$([[ -s "$home/stderr" ]] && echo yes || echo no)"
  fi
}

home="$(setup_home Linux)"
check "環境変数の値で起動し、引数を渡す" "env-id env-secret workspace-mcp==2.7.1 --tools gmail request" "$(launch "$home" GOOGLE_OAUTH_CLIENT_ID=env-id GOOGLE_OAUTH_CLIENT_SECRET=env-secret)"
rm -rf "$home"

home="$(setup_home Linux)"
mkdir -p "$home/.claude/secrets"
printf 'file-id\n' >"$home/.claude/secrets/google-workspace-oauth-client-id"
printf 'file-secret\n' >"$home/.claude/secrets/google-workspace-oauth-client-secret"
check "環境変数が空なら ~/.claude/secrets から読む" "file-id file-secret workspace-mcp==2.7.1 --tools gmail request" "$(launch "$home" GOOGLE_OAUTH_CLIENT_ID=)"
rm -rf "$home"

home="$(setup_home Darwin)"
check "macOS では Keychain から読む" "keychain-id keychain-secret workspace-mcp==2.7.1 --tools gmail request" "$(launch "$home")"
rm -rf "$home"

home="$(setup_home Linux)"
check "WSL では Windows の資格情報マネージャーから読み、MCP への要求を PowerShell に読ませない" "win-id win-secret workspace-mcp==2.7.1 --tools gmail request" "$(launch "$home" WSL_DISTRO_NAME=Ubuntu)"
rm -rf "$home"

home="$(setup_home Linux)"
printf '#!/bin/bash\ncat >/dev/null\nprintf "\\r\\n\\r\\n"\n' >"$home/bin/powershell.exe"
check "WSL で資格情報マネージャーにも無ければ起動しない" "exit=1 stderr=yes" "$(launch "$home" WSL_DISTRO_NAME=Ubuntu)"
rm -rf "$home"

home="$(setup_home Linux)"
check "WSL でない Linux では Keychain も資格情報マネージャーも読まず、どこにも無ければ理由を出して起動しない" "exit=1 stderr=yes" "$(launch "$home")"
rm -rf "$home"

home="$(setup_home Linux)"
check "シークレットだけでは起動しない" "exit=1 stderr=yes" "$(launch "$home" GOOGLE_OAUTH_CLIENT_SECRET=env-secret)"
rm -rf "$home"

echo "google-workspace-mcp: ${total} 件中 $((total - failures)) 件通過"
[[ "$failures" -eq 0 ]]
