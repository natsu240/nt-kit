#!/usr/bin/env bash
# Google Workspace の MCP を、OAuth の ID とシークレットがそろったときだけ起動する。

set -euo pipefail

ID_NAME=google-workspace-oauth-client-id
SECRET_NAME=google-workspace-oauth-client-secret
WIN_CRED="${BASH_SOURCE[0]%/*}/win-cred.ps1"
WIN_POWERSHELL=/mnt/c/Windows/System32/WindowsPowerShell/v1.0/powershell.exe

id="${GOOGLE_OAUTH_CLIENT_ID:-}"
secret="${GOOGLE_OAUTH_CLIENT_SECRET:-}"

read_file() {
  local file="$HOME/.claude/secrets/$1"
  [ -r "$file" ] && tr -d '\r\n' <"$file"
}

powershell_bin() {
  if command -v powershell.exe >/dev/null 2>&1; then
    echo powershell.exe
  elif [ -x "$WIN_POWERSHELL" ]; then
    echo "$WIN_POWERSHELL"
  fi
}

[ -n "$id" ] || id="$(read_file "$ID_NAME" || true)"
[ -n "$secret" ] || secret="$(read_file "$SECRET_NAME" || true)"

if [ "$(uname -s)" = Darwin ]; then
  [ -n "$id" ] || id="$(security find-generic-password -s "$ID_NAME" -w 2>/dev/null || true)"
  [ -n "$secret" ] || secret="$(security find-generic-password -s "$SECRET_NAME" -w 2>/dev/null || true)"
fi

if { [ -z "$id" ] || [ -z "$secret" ]; } && [ -n "${WSL_DISTRO_NAME:-}" ]; then
  ps="$(powershell_bin)"
  if [ -n "$ps" ]; then
    # 資格情報は名前の順に1行ずつ返り、見つからないものは空行になる。標準入力を渡すと PowerShell が MCP への要求を読んでしまう。
    creds="$("$ps" -NoProfile -ExecutionPolicy Bypass -File "$(wslpath -w "$WIN_CRED")" "$ID_NAME" "$SECRET_NAME" </dev/null 2>/dev/null | tr -d '\r' || true)"
    [ -n "$id" ] || id="$(sed -n 1p <<<"$creds")"
    [ -n "$secret" ] || secret="$(sed -n 2p <<<"$creds")"
  fi
fi

if [ -z "$id" ] || [ -z "$secret" ]; then
  echo "google-workspace: OAuth の ID かシークレットが見つからない。環境変数 GOOGLE_OAUTH_CLIENT_ID・GOOGLE_OAUTH_CLIENT_SECRET、~/.claude/secrets/${ID_NAME}・${SECRET_NAME}、macOS の Keychain、WSL では Windows の資格情報マネージャーのどれかに置け。" >&2
  exit 1
fi

export GOOGLE_OAUTH_CLIENT_ID="$id"
export GOOGLE_OAUTH_CLIENT_SECRET="$secret"
exec uvx workspace-mcp==2.7.1 "$@"
