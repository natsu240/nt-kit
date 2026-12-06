#!/bin/bash
# uv・npm・Homebrew のキャッシュ、7日以上使っていない Podman イメージ、古い codex 導入途中フォルダとアプリ更新ファイル、zsh の .zcompdump の書きかけ、Claude Code の旧版を消す。launchd / systemd で毎日3時に実行される。
set -uo pipefail

# launchd / systemd は最小限の PATH で起動するので、各ツールのインストール先を自分で並べる。
export PATH="$HOME/.local/bin:/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin:$PATH"

LOG_FILE="$HOME/.claude/scripts/cache-cleanup.log"

log() {
    echo "[$(date '+%Y-%m-%d %H:%M:%S')] $1" >> "$LOG_FILE"
}

run() {
    local label=$1
    shift
    if "$@" >/dev/null 2>&1; then
        log "完了: $label"
    else
        log "失敗: $label"
    fi
}

CLAUDE_DIR="$HOME/.local/share/claude"
CLAUDE_VERSIONS="$CLAUDE_DIR/versions"
CLAUDE_KEEP_LATEST=3

# 版番号の名前のものを古い順に並べる。
claude_versions() {
    local path name
    for path in "$CLAUDE_VERSIONS"/*; do
        name=${path##*/}
        [[ $name =~ ^[0-9]+\.[0-9]+\.[0-9]+$ ]] && echo "$name"
    done | sort -t. -k1,1n -k2,2n -k3,3n
}

# 起動中のプロセスが実行している版を出す。lsof が無い Linux では /proc から読む。
running_versions() {
    local exe
    if command -v lsof >/dev/null; then
        lsof -a -d txt -Fn -u "$(id -u)" 2>/dev/null | grep -oE "^n$CLAUDE_VERSIONS/[0-9.]+$" | sed "s|.*/||"
        return 0
    fi
    for exe in /proc/[0-9]*/exe; do
        readlink "$exe" 2>/dev/null
    done | grep -oE "^$CLAUDE_VERSIONS/[0-9.]+$" | sed "s|.*/||"
}

# zsh の compinit は .zcompdump.<ホスト名>.<pid> に書いてから差し替えるため、書き込み中に zsh が終わると残る。
clean_zcompdump() {
    local path
    while IFS= read -r path; do
        [[ ${path##*/} =~ ^\.zcompdump\..+\.[0-9]+$ ]] && rm -f "$path"
    done < <(find "$HOME" -maxdepth 1 -type f -name '.zcompdump.*' -mtime +1)
    return 0
}

# stable に写した版・~/.local/bin/claude のリンク先・起動中のプロセスの版・新しい版を残し、残りを消す。
clean_claude_versions() {
    [[ -d $CLAUDE_VERSIONS ]] || return 0
    local keep link v removed=0
    keep=$(cat "$CLAUDE_DIR/stable/version" 2>/dev/null)
    link=$(readlink "$HOME/.local/bin/claude" 2>/dev/null)
    [[ $link == "$CLAUDE_VERSIONS"/* ]] && keep+=$'\n'"${link#"$CLAUDE_VERSIONS"/}"
    keep+=$'\n'$(running_versions)
    keep+=$'\n'$(claude_versions | tail -n "$CLAUDE_KEEP_LATEST")
    for v in $(claude_versions); do
        grep -qxF "$v" <<< "$keep" && continue
        rm -rf "${CLAUDE_VERSIONS:?}/$v" && removed=$((removed + 1))
    done
    log "完了: Claude Code の旧版 ${removed} 件削除"
}

free_space() {
    df -h "$HOME" | awk 'NR==2 {print $4}'
}

log "開始 空き容量 $(free_space)"

# uvx で常駐している MCP サーバーがキャッシュのロックを握り続けるので、待たずに諦めて次回に回す。
UV_LOCK_TIMEOUT=10 run "uv cache prune" uv cache prune

if podman info >/dev/null 2>&1; then
    run "podman image prune" podman image prune -a -f --filter until=168h
else
    log "スキップ: Podman が動いていない"
fi

run "npm cache clean" npm cache clean --force
if command -v brew >/dev/null; then
    run "brew cleanup" brew cleanup --prune=all
else
    log "スキップ: Homebrew が無い"
fi

# 導入中・更新中のファイルを消さないよう、1日以上触られていないものに絞る。
[[ ! -d "$HOME/.cache/codex-runtimes" ]] || run "codex-runtime-install" find "$HOME/.cache/codex-runtimes" -maxdepth 1 -name 'codex-runtime-install-*' -mtime +1 -exec rm -rf {} +
[[ ! -d "$HOME/Library/Caches" ]] || run "アプリ更新ファイル" find "$HOME/Library/Caches" -maxdepth 1 \( -name '*-updater' -o -name '*.ShipIt' -o -name 'us.zoom.updater' \) -mtime +1 -exec rm -rf {} +
run "zcompdump の書きかけ" clean_zcompdump

clean_claude_versions

log "終了 空き容量 $(free_space)"
