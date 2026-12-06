#!/bin/bash
# Podman のビルドが残した古い作業用コンテナ、どのコンテナにも付いていない名前の無いボリューム、タグが無く24時間以上たったイメージを消す。launchd で1日ごとに実行される。
set -uo pipefail

# launchd は最小限の PATH で起動するので、docker のインストール先を自分で並べる。
export PATH="$HOME/.local/bin:/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin:$PATH"

LOG_FILE="$HOME/.claude/scripts/nt-container-cleanup.log"

log() {
    echo "[$(date '+%Y-%m-%d %H:%M:%S')] $1" >> "$LOG_FILE"
}

# 使われているものは -f を付けない rm が拒否するので、消せなかったものはそのまま残す。
remove_each() {
    local label=$1 rm_cmd=$2 id
    shift 2
    for id in "$@"; do
        if $rm_cmd "$id" >/dev/null 2>&1; then
            log "削除: $label $id"
        else
            log "残した（使用中または削除失敗）: $label $id"
        fi
    done
}

if ! command -v docker >/dev/null 2>&1; then
    log "docker コマンドが無い、スキップ"
    exit 0
fi

if ! docker info >/dev/null 2>&1; then
    log "コンテナ環境が動いていない、スキップ"
    exit 0
fi

# Podman のビルドが残した作業用コンテナ（docker ps に出ない storage 状態のもの）がタグ無しイメージを使い続けるので、イメージより先に消す。
build_containers=()
if command -v podman >/dev/null 2>&1; then
    while read -r state id; do
        [[ "$state" == storage ]] && build_containers+=("$id")
    done < <(podman ps -a --external --filter until=24h --format '{{.State}} {{.ID}}')
fi

# Podman の dangling=true は使われていない名前付きボリュームも返すので、名前が64桁の16進のものだけに絞る。
volumes=()
while IFS= read -r name; do
    [[ "$name" =~ ^[0-9a-f]{64}$ ]] && volumes+=("$name")
done < <(docker volume ls -q -f dangling=true)

remove_each build-container "podman rm" ${build_containers[@]+"${build_containers[@]}"}
remove_each volume "docker volume rm" ${volumes[@]+"${volumes[@]}"}

# 別のワークツリーで進行中のビルドの途中層を消さないよう、24時間以上前のものに絞る。作業用コンテナを消した後に一覧を取る。
images=()
while IFS= read -r id; do
    [[ -n "$id" ]] && images+=("$id")
done < <(docker images -q -f dangling=true -f until=24h | sort -u)
remove_each image "docker image rm" ${images[@]+"${images[@]}"}

if [[ ${#build_containers[@]} -eq 0 && ${#volumes[@]} -eq 0 && ${#images[@]} -eq 0 ]]; then
    log "削除対象なし"
fi
