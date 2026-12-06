#!/bin/bash
# setup のジョブを ~/.claude/ へ写して launchd（macOS）/ systemd のユーザー単位（Linux）/ orca automations に登録し、聞いた値（テンプレートの __<キー>__ を置き換える値）を保存する。

set -euo pipefail
# bash 5.2 以降は置き換え後の文字列の & を一致した文字列に化けさせる。
shopt -u patsub_replacement 2>/dev/null || true

export PATH="$HOME/.local/bin:/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin:$PATH"

SETUP_DIR="$(cd "${BASH_SOURCE[0]%/*}/.." && pwd)"
SETUP_SH="$(cd "${BASH_SOURCE[0]%/*}" && pwd)/setup.sh"
ORCA_BOTS_DIR="$HOME/.orca/bots"
STATE_DIR="${NT_SETUP_STATE_DIR:-$HOME/.claude/state/nt-setup}"
AUTOMATIONS_WORKSPACE="$STATE_DIR/automations"
# 登録したか、登録しないと決めたジョブ名（初回は今のテンプレート全部）。ここに無いテンプレートを、プラグインの更新で増えたジョブとして扱う。
KNOWN_FILE="$STATE_DIR/.known-jobs"
LAUNCH_AGENTS_DIR="${NT_SETUP_LAUNCH_AGENTS_DIR:-$HOME/Library/LaunchAgents}"
SYSTEMD_USER_DIR="${NT_SETUP_SYSTEMD_DIR:-$HOME/.config/systemd/user}"
OS="${NT_SETUP_OS:-$(uname -s)}"
# 空でなければ launchctl / systemctl / orca を呼ばずに、登録する内容だけを決める。
DRY_REGISTER="${NT_SETUP_DRY_REGISTER:-}"

# macOS 標準の bash 3.2 は連想配列を持たないので、値は JSON の文字列で持つ。
VALUES='{}'

die() {
  echo "setup: $*" >&2
  exit 1
}

val() {
  jq -r --arg k "$1" '.[$k] // empty' <<<"$VALUES"
}

has_val() {
  jq -e --arg k "$1" 'has($k)' <<<"$VALUES" >/dev/null
}

set_val() {
  VALUES="$(jq --arg k "$1" --arg v "$2" '.[$k] = $v' <<<"$VALUES")"
}

# ジョブ（templates/）と bot の定義（bots/）を探すフォルダ。nt-setup の分の後に、同じマーケットプレイスの他のプラグインの setup/ を並べる。NT_SETUP_EXTRA_ROOTS（: 区切り）があればその代わりにそれを使う。
setup_roots() {
  printf '%s\n' "$SETUP_DIR"
  if [[ -n "${NT_SETUP_EXTRA_ROOTS+x}" ]]; then
    tr ':' '\n' <<<"$NT_SETUP_EXTRA_ROOTS" | sed '/^$/d'
    return 0
  fi
  # リポジトリでは plugins/<プラグイン>/setup、プラグインのキャッシュでは <マーケットプレイス>/<プラグイン>/<版>/setup にある。
  local dir plugin found
  {
    for dir in "$SETUP_DIR"/../../../*/setup; do
      [[ -d "$dir" ]] && (cd "$dir" && pwd)
    done
    for plugin in "$SETUP_DIR"/../../../../*/; do
      found="$(ls -d "$plugin"*/setup 2>/dev/null | sort -V | tail -1)"
      [[ -z "$found" ]] || (cd "$found" && pwd)
    done
  } | awk '!seen[$0]++'
}

find_job() {
  local root
  while IFS= read -r root; do
    [[ -f "$root/templates/$1/job.sh" ]] && { printf '%s' "$root/templates/$1"; return 0; }
  done < <(setup_roots)
  return 1
}

job_dir() {
  find_job "$1" || die "ジョブが無い: $1（setup.sh list で一覧を見られる）"
}

# bot の定義のフォルダ。無ければ 1 を返す。
bot_dir() {
  local root
  while IFS= read -r root; do
    [[ -f "$root/bots/$1/bot.sh" ]] && { printf '%s' "$root/bots/$1"; return 0; }
  done < <(setup_roots)
  return 1
}

# TASK_NAME を持つジョブは、名前ごとに別の登録にする。
instance_name() {
  local job=$1 task
  has_val TASK_NAME || { printf '%s' "$job"; return 0; }
  task="$(val TASK_NAME)"
  [[ "$task" =~ ^[A-Za-z0-9-]+$ ]] || die "TASK_NAME は英数字とハイフンで書け: $task"
  printf '%s@%s' "$job" "$task"
}

state_file() {
  printf '%s/%s.json' "$STATE_DIR" "$1"
}

# nt-kit を入れた GitHub のリポジトリ（owner/name）。マーケットプレイスの一覧に無ければ空。
plugin_repo() {
  jq -r '."nt-kit".source.repo // empty' "$HOME/.claude/plugins/known_marketplaces.json" 2>/dev/null || true
}

render() {
  local text=$1 key value
  text="${text//__HOME__/$HOME}"
  text="${text//__USER__/$USER}"
  if [[ "$text" == *__PLUGIN_REPO__* || "$text" == *__PLUGIN_OWNER__* ]]; then
    value="$(plugin_repo)"
    text="${text//__PLUGIN_REPO__/$value}"
    text="${text//__PLUGIN_OWNER__/${value%%/*}}"
  fi
  while IFS= read -r key; do
    [[ -n "$key" ]] || continue
    value="$(val "$key")"
    text="${text//__${key}__/$value}"
  done < <(jq -r 'keys[]' <<<"$VALUES")
  printf '%s' "$text"
}

expand_dest() {
  local dest
  dest="$(render "$1")"
  printf '%s' "${dest/#\~/$HOME}"
}

# テンプレートを置き換えた中身を RENDERED に入れる（コマンド置換は末尾の改行を落とすので、目印の x を付けて外す）。
render_template() {
  local raw
  raw="$(cat "$1"; printf x)"
  RENDERED="$(render "${raw%x}"; printf x)"
  RENDERED="${RENDERED%x}"
}

# 中身が変わったときだけ一時ファイルに書いてから差し替え（launchd が実行中の写しを途中で書き換えない）、書き換えたら 0 を返す。
write_if_changed() {
  local dest=$1 content=$2 mode=$3 tmp current=""
  [[ ! -f "$dest" ]] || current="$(cat "$dest"; printf x)"
  if [[ -f "$dest" && "${current%x}" == "$content" ]]; then
    [[ -z "$mode" ]] || chmod "$mode" "$dest"
    return 1
  fi
  mkdir -p "$(dirname "$dest")"
  tmp="$(mktemp "${dest}.XXXXXX")"
  printf '%s' "$content" >"$tmp"
  [[ -z "$mode" ]] || chmod "$mode" "$tmp"
  mv "$tmp" "$dest"
  return 0
}

save_values() {
  local job=$1 file=$2
  mkdir -p "$STATE_DIR"
  jq -n --arg job "$job" --argjson values "$VALUES" --arg registered "$REGISTERED" \
    '{job: $job, values: $values, registered: $registered}' >"${file}.tmp"
  chmod 600 "${file}.tmp"
  mv "${file}.tmp" "$file"
}

# 値は <キー>=<値> か、ファイルの中身を渡す <キー>=@<ファイル> で受け取る。
parse_args() {
  local arg key value
  for arg in "$@"; do
    [[ "$arg" == *=* ]] || die "引数は <キー>=<値> の形で渡せ: $arg"
    key="${arg%%=*}"
    value="${arg#*=}"
    if [[ "$value" == @* ]]; then
      [[ -f "${value#@}" ]] || die "ファイルが無い: ${value#@}"
      value="$(cat "${value#@}")"
    fi
    set_val "$key" "$value"
  done
}

# job.sh は FILES（"<テンプレート>|<写し先>|<権限>"）・REQUIRED・DEFAULTS・LAUNCHD_PLIST・SYSTEMD_UNITS（Linux で置く unit のテンプレート）・ONLY_OS（その uname -s でだけ使えるジョブ）と、任意で job_register / job_post_install / job_post_sync（sync で書き換えた写しのパスを受け取る）/ job_check（sync のたびに呼ぶ検査で、Claude に頼むことを `ask: ` で始まる行で出す）/ job_uninstall を定義する。
load_job() {
  local dir=$1 pair
  FILES=()
  REQUIRED=()
  DEFAULTS=()
  LAUNCHD_PLIST=""
  SYSTEMD_UNITS=()
  ONLY_OS=""
  unset -f job_register job_post_install job_post_sync job_check job_uninstall
  JOB_DIR="$dir"
  # shellcheck source=/dev/null
  source "$dir/job.sh"
  for pair in ${DEFAULTS[@]+"${DEFAULTS[@]}"}; do
    has_val "${pair%%=*}" || set_val "${pair%%=*}" "${pair#*=}"
  done
}

# この OS で使えるジョブなら 0 を返す。
job_supported() {
  (
    load_job "$1" >/dev/null 2>&1
    [[ -z "$ONLY_OS" || "$ONLY_OS" == "$OS" ]]
  )
}

check_required() {
  local key missing=""
  for key in ${REQUIRED[@]+"${REQUIRED[@]}"}; do
    [[ -n "$(val "$key")" ]] || missing="$missing $key"
  done
  [[ -z "$missing" ]] || die "値が足りない:$missing"
}

# 書き換えた写しのパスを CHANGED に、置いた unit の名前を UNITS に入れる。
render_files() {
  local entry src dest mode
  CHANGED=()
  for entry in ${FILES[@]+"${FILES[@]}"}; do
    IFS='|' read -r src dest mode <<<"$entry"
    dest="$(expand_dest "$dest")"
    render_template "$JOB_DIR/$(render "$src")"
    if write_if_changed "$dest" "$RENDERED" "$mode"; then
      CHANGED+=("$dest")
    fi
  done
  PLIST_DEST=""
  UNITS=()
  UNITS_CHANGED=""
  if [[ "$OS" != Darwin ]]; then
    render_units
    return 0
  fi
  [[ -n "$LAUNCHD_PLIST" ]] || return 0
  PLIST_DEST="$LAUNCH_AGENTS_DIR/$(render "$LAUNCHD_PLIST")"
  render_template "$JOB_DIR/$LAUNCHD_PLIST"
  if write_if_changed "$PLIST_DEST" "$RENDERED" ""; then
    CHANGED+=("$PLIST_DEST")
  fi
}

render_units() {
  local unit dest
  for unit in ${SYSTEMD_UNITS[@]+"${SYSTEMD_UNITS[@]}"}; do
    dest="$SYSTEMD_USER_DIR/$(render "$unit")"
    render_template "$JOB_DIR/$unit"
    if write_if_changed "$dest" "$RENDERED" 644; then
      CHANGED+=("$dest")
      UNITS_CHANGED=1
    fi
    UNITS+=("${dest##*/}")
  done
}

# 起動の入口になる unit（timer があれば timer、無ければ service）の名前を出す。
entry_units() {
  local unit timers=()
  for unit in "$@"; do
    [[ "$unit" != *.timer ]] || timers+=("$unit")
  done
  if [[ ${#timers[@]} -gt 0 ]]; then
    printf '%s\n' "${timers[@]}"
    return 0
  fi
  printf '%s\n' "$@"
}

# WSL で systemd を有効にしていなければ、ユーザー単位は動いていない。
systemd_running() {
  local state
  state="$(systemctl --user is-system-running 2>/dev/null)" || true
  [[ "$state" == running || "$state" == degraded ]]
}

# timer は今から動かし、timer の無い service はログイン時に動くよう有効にするだけにする。
register_systemd() {
  local unit
  [[ -z "$DRY_REGISTER" ]] || return 0
  if ! systemd_running; then
    echo "systemd のユーザー単位が動いていないので登録しなかった: $*"
    return 0
  fi
  systemctl --user daemon-reload || return 1
  while IFS= read -r unit; do
    if ! systemctl --user enable "$unit" || { [[ "$unit" == *.timer ]] && ! systemctl --user restart "$unit"; }; then
      echo "systemd に登録できなかった: $unit"
      return 1
    fi
    echo "systemd に登録した: $unit"
  done < <(entry_units "$@")
}

unregister_systemd() {
  local unit=$1
  if [[ -z "$DRY_REGISTER" ]] && systemd_running; then
    systemctl --user disable --now "$unit" >/dev/null 2>&1 || true
  fi
  if [[ -f "$SYSTEMD_USER_DIR/$unit" ]]; then
    rm -f "$SYSTEMD_USER_DIR/$unit"
    echo "systemd から外した: $unit"
  fi
}

register_launchd() {
  local label
  label="$(basename "$1" .plist)"
  [[ -z "$DRY_REGISTER" ]] || return 0
  launchctl bootout "gui/$(id -u)/$label" 2>/dev/null || true
  launchctl bootstrap "gui/$(id -u)" "$1"
  echo "launchd に登録した: $label"
}

unregister_launchd() {
  local label=$1
  [[ -z "$DRY_REGISTER" && "$OS" == Darwin ]] || return 0
  launchctl bootout "gui/$(id -u)/$label" 2>/dev/null || true
  if [[ -f "$LAUNCH_AGENTS_DIR/$label.plist" ]]; then
    rm -f "$LAUNCH_AGENTS_DIR/$label.plist"
    echo "launchd から外した: $label"
  fi
}

ensure_automations_workspace() {
  if [[ ! -d "$AUTOMATIONS_WORKSPACE/.git" ]]; then
    mkdir -p "$AUTOMATIONS_WORKSPACE"
    git -C "$AUTOMATIONS_WORKSPACE" init --quiet
    git -C "$AUTOMATIONS_WORKSPACE" commit --quiet --allow-empty -m "orca automations の作業場所"
  fi
  if ! orca repo list --json | jq -e --arg p "$AUTOMATIONS_WORKSPACE" '.result.repos[] | select(.path == $p)' >/dev/null; then
    orca repo add --path "$AUTOMATIONS_WORKSPACE" --json >/dev/null
  fi
}

orca_remove_by_name() {
  orca_remove_where '.name == $n' "$1"
}

orca_remove_by_prefix() {
  orca_remove_where '.name | startswith($n)' "$1"
}

orca_remove_where() {
  local filter=$1 name=$2 list id
  list="$(orca automations list --json)" || return 1
  while IFS= read -r id; do
    [[ -z "$id" ]] || orca automations remove "$id" --json >/dev/null || return 1
  done < <(jq -r --arg n "$name" ".result.automations[] | select($filter) | .id" <<<"$list")
}

# 引数は名前・トリガー・プロンプト・事前チェック（空なら無し）・claude への追加の引数・動かす場所（automations なら中身の無い作業場所を使い回し、repo:<パス> なら実行のたびに新しいワークツリー）の順だ。
register_orca() {
  local name=$1 trigger=$2 prompt=$3 precheck=$4 extra=$5 where=$6 out
  local args=(--name "$name" --trigger "$trigger" --timezone Asia/Tokyo --provider claude
    "--extra-agent-args=$extra" --prompt "$prompt" --enabled --json)
  [[ -z "$precheck" ]] || args+=(--precheck "$precheck")
  if [[ "$where" == automations ]]; then
    args+=(--workspace "path:$AUTOMATIONS_WORKSPACE")
  else
    args+=(--repo "path:${where#repo:}" --workspace-mode new-per-run)
  fi
  # sync はこのハッシュが変わったときだけ登録し直す。1つのジョブで複数登録するときは繋げる。
  REGISTERED="${REGISTERED}$(printf '%s\n' "${args[@]}" | sha1)"
  [[ -z "$DRY_REGISTER" ]] || return 0
  # sync はこの関数を if の中で呼ぶので set -e が効かない。失敗は明示的に返す。
  [[ "$where" != automations ]] || ensure_automations_workspace || return 1
  orca_remove_by_name "$name" || return 1
  if ! out="$(orca automations create "${args[@]}" 2>&1)"; then
    echo "orca automations に登録できなかった: $name"
    printf '%s\n' "$out"
    return 1
  fi
  echo "orca automations に登録した: $name"
}

# bots/<フォルダ>/bot.sh は NAME（Orca の bot 名）・LINKED（bot list の linked の先頭に当てる語）・LINKED_UNCHECKED（linked に出ないので sync は読まず、bot を作るときに人が繋ぐ先）・TOOLS（"<名前>|<URL かコマンド>"）を定義する。定義が無ければ 1 を返す。
load_bot() {
  NAME=""
  LINKED=()
  TOOLS=()
  BOT_DIR="$(bot_dir "$1")" || return 1
  # shellcheck source=/dev/null
  source "$BOT_DIR/bot.sh"
}

# ジョブの BOT は bots/ のフォルダ名で、定義があればその bot 名を、無ければ BOT をそのまま bot 名として返す。
bot_name() {
  (load_bot "$1" && printf '%s' "$NAME") || printf '%s' "$1"
}

# bot は Orca の画面でしか作れないので、無ければ作る手順を出して失敗を返す。
ensure_bot() {
  local bot list dir
  bot="$(bot_name "$1")"
  if ! list="$(orca bot list --json 2>&1)"; then
    echo "Orca の bot の一覧を取れなかった: $bot"
    printf '%s\n' "$list"
    return 1
  fi
  jq -e --arg b "$bot" '.result.bots[]? | select(.name == $b)' <<<"$list" >/dev/null && return 0
  if load_bot "$1" && dir="$(find_orca_bot "$(saved_bot "$1" id)")"; then
    rename_ask "$1" "$(jq -r '.name // empty' "$dir/bot.json")"
    return 1
  fi
  echo "ask: Orca に bot ${bot} が無く、nt-setup のジョブを ${bot} へ登録できない。${bot} という名前で bot を作れ。${BOT_STEPS}"
  return 1
}

# bot を作る・繋ぐ ask に添える手順。
BOT_STEPS="orca computer で Orca の画面から作業しろ。「bot の一覧を取れなかった」なら Orca が起動しているかを確かめろ。定義（setup のフォルダの bots/<フォルダ名>/）のある bot は、SOUL.md に定義の SOUL.md、繋ぐ先に bot.sh の LINKED・LINKED_UNCHECKED を使え。定義の無い bot の SOUL.md は、1行目に担当（ユーザーに聞く）を書き、「bot の名前で外に書き込むな。orca bot reply・orca slack を使わず、起動元へ返事をするな」と書け。Who can ask は持ち主だけにし、権限は Full access のままにしろ。Slack のワークスペース・Google のアカウント・GitHub の組織とリポジトリは、押す前にユーザーに確認しろ。GitHub を繋ぐ bot は Orca GitHub アプリを対象の組織に入れさせ、管理者の承認で止まったらユーザーに相談しろ。"
BOT_PROMPT_RULE="bot の名前で外に書き込むな。\`orca bot reply\`・\`orca slack\` を使うな。起動元への返事を最後のメッセージに書くな。"

# 引数は名前・bot・プロンプト・起動（cron か、改行区切りの --on の条件）・事前チェック（空なら無し）・モデルと effort（"--model <id> --effort <level>"）・結果の出し先（既定 none）・プロンプト末尾の禁止文（既定 BOT_PROMPT_RULE）の順だ。
register_bot() {
  local name=$1 bot prompt=$3 when=$4 precheck=$5 model=$6 results=${7:-none} forbid=${8:-$BOT_PROMPT_RULE} out rule
  bot="$(bot_name "$2")"
  local args=(--name "$name" --bot "$bot" --prompt "$prompt $forbid" --results-to "$results" --enabled --json)
  if [[ "$when" == *.* ]]; then
    while IFS= read -r rule; do
      [[ -z "$rule" ]] || args+=(--on "$rule")
    done <<<"$when"
  else
    args+=(--trigger "$when" --timezone Asia/Tokyo)
  fi
  # shellcheck disable=SC2206
  args+=($model)
  [[ -z "$precheck" ]] || args+=(--precheck "$precheck")
  REGISTERED="${REGISTERED}$(printf '%s\n' "${args[@]}" | sha1)"
  [[ -z "$DRY_REGISTER" ]] || return 0
  ensure_bot "$2" || return 1
  orca_remove_by_name "$name" || return 1
  if ! out="$(orca automations create "${args[@]}" 2>&1)"; then
    echo "orca automations に登録できなかった: ${name}（bot: ${bot}）"
    printf '%s\n' "$out"
    return 1
  fi
  echo "orca automations に登録した: ${name}（bot: ${bot}）"
}

# 持ち主に知らせる bot のジョブの結果の出し先。SLACK_DM の値があればその Slack の DM、無ければ bot のチャットにする。
dm_or_chat() {
  local dm
  dm="$(val SLACK_DM)"
  if [[ -z "$dm" ]]; then
    printf chat
    return 0
  fi

  printf 'channel:%s' "$dm"
}

# BOT の値が空なら今の orca automations に、あればその bot に登録する。引数は register_orca と同じで、bot のときは動かす場所を使わない。
register_job() {
  local name=$1 trigger=$2 prompt=$3 precheck=$4 extra=$5 where=$6
  if [[ -z "$(val BOT)" ]]; then
    register_orca "$name" "$trigger" "$prompt" "$precheck" "$extra" "$where"
    return
  fi
  register_bot "$name" "$(val BOT)" "$prompt" "$trigger" "$precheck" "$extra"
}

# 前回の sync が覚えた id の bot を先に、無ければ bot.json の name が NAME の bot を探し、Orca の bot のフォルダを返す。
find_orca_bot() {
  local id=$1 file
  for file in "$ORCA_BOTS_DIR"/*/bot.json; do
    [[ -f "$file" && -n "$id" && "$(jq -r '.id // empty' "$file")" == "$id" ]] && { dirname "$file"; return 0; }
  done
  for file in "$ORCA_BOTS_DIR"/*/bot.json; do
    [[ -f "$file" && "$(jq -r '.name // empty' "$file")" == "$NAME" ]] && { dirname "$file"; return 0; }
  done
  return 1
}

# sync が覚えた bot の値（id か、前回書いた SOUL.md のハッシュ soul）を返す。
saved_bot() {
  local file="$STATE_DIR/bots/$1.json"
  [[ -f "$file" ]] || return 0
  jq -r --arg k "$2" '.[$k] // empty' "$file"
}

save_bot() {
  mkdir -p "$STATE_DIR/bots"
  jq -n --arg id "$2" --arg soul "$3" '{id: $id, soul: $soul}' >"$STATE_DIR/bots/$1.json"
}

rename_ask() {
  echo "ask: Orca の bot ${2} の名前が、定義（${BOT_DIR}/bot.sh の NAME）の ${NAME} と違う。Orca の画面で名前を戻すか、NAME を直す PR を出すかをユーザーに聞け。"
}

write_soul() {
  local raw
  raw="$(cat "$(bot_dir "$1")/SOUL.md"; printf x)"
  write_if_changed "$2" "${raw%x}" "" || true
}

# 標準入力の SHA-1 を出す。macOS は shasum、Linux は sha1sum を持つ。
sha1() {
  if command -v shasum >/dev/null; then
    shasum | cut -d' ' -f1
    return
  fi
  sha1sum | cut -d' ' -f1
}

hash_file() {
  [[ -f "$1" ]] || return 0
  sha1 <"$1"
}

# bot の SOUL.md が前回書いた中身のままならテンプレートで書き換え、誰かが直していれば書き換えずに知らせる。覚えておく中身のハッシュを SOUL_HASH に入れる。
sync_soul() {
  local folder=$1 soul=$2 current
  current="$(hash_file "$soul")"
  SOUL_HASH="$(hash_file "$BOT_DIR/SOUL.md")"
  [[ "$current" != "$SOUL_HASH" ]] || return 0
  if [[ -n "$3" && "$current" == "$3" ]]; then
    write_soul "$folder" "$soul"
    echo "bot の SOUL.md をテンプレートに合わせた: $NAME"
    return 0
  fi
  SOUL_HASH=$3
  echo "ask: Orca の bot ${NAME} の SOUL.md（${soul}）が、正本の ${BOT_DIR}/SOUL.md と違う。diff をユーザーに見せ、bot の中身を正本に取り込む PR を出すか、bot の SOUL.md を正本に戻すかを聞け。戻すなら \`bash ${SETUP_SH} reset-soul ${folder}\` を実行しろ。"
}

# bots/<フォルダ>/settings.json があれば、bot のフォルダの .claude/settings.json をその中身に揃える。Orca は bot をそのフォルダで --setting-sources=user,project,local で起動するので、bot の回だけに効く。
sync_bot_settings() {
  local src="$BOT_DIR/settings.json" raw
  [[ -f "$src" ]] || return 0

  raw="$(cat "$src"; printf x)"
  write_if_changed "$2/.claude/settings.json" "${raw%x}" "" || return 0
  echo "bot の設定をテンプレートに合わせた: $NAME"
}

# bot 名・繋ぐ先は CLI で変えられないので食い違いを知らせ、bot 専用の道具は足りなければ足す。
check_orca_bot() {
  local folder=$1 id=$2 actual=$3 list linked prefix entry tool src tools
  [[ "$actual" == "$NAME" ]] || rename_ask "$folder" "$actual"
  [[ -z "$DRY_REGISTER" ]] || return 0
  list="$(orca bot list --json 2>/dev/null)" || return 0
  linked="$(jq -r --arg id "$id" '.result.bots[]? | select(.id == $id) | .linked[]?' <<<"$list")"
  for prefix in ${LINKED[@]+"${LINKED[@]}"}; do
    grep -q "^$prefix" <<<"$linked" ||
      echo "ask: Orca の bot ${actual} に ${prefix} が繋がっていない。${BOT_STEPS}"
  done
  tools="$(orca bot tools --bot "$actual" --json 2>/dev/null)" || return 0
  for entry in ${TOOLS[@]+"${TOOLS[@]}"}; do
    IFS='|' read -r tool src <<<"$entry"
    jq -e --arg t "$tool" '.result.own[]? | select(.name == $t)' <<<"$tools" >/dev/null && continue
    if orca bot tools add "$src" --name "$tool" --bot "$actual" --json >/dev/null 2>&1; then
      echo "bot に道具を足した: ${actual} の ${tool}"
    else
      echo "ask: Orca の bot ${actual} に道具 ${tool}（${src}）を足せなかった。\`orca bot tools add\` を手で試し、出たエラーをユーザーに見せろ。"
    fi
  done
  tools="$(orca bot tools --bot "$actual" --json 2>/dev/null)" || return 0
  jq -r '.result.own[]? | select(.signIn != null and .signIn.state != "signed-in") | .name' <<<"$tools" | while IFS= read -r tool; do
    echo "ask: Orca の bot ${actual} の道具 ${tool} がサインインしていない。\`orca bot tools connect ${tool} --bot ${actual}\` でブラウザのサインインを始め、パスワードの入力はユーザーに頼め。"
  done
}

# bots/ の定義ごとに Orca の bot を探して合わせる。bot がまだ無ければ、ジョブの登録時の ensure_bot が知らせるので何もしない。
sync_bots() {
  local root dir folder id orca_dir
  while IFS= read -r root; do
    for dir in "$root"/bots/*/; do
      [[ -d "$dir" ]] || continue
      folder="$(basename "$dir")"
      load_bot "$folder" || continue
      orca_dir="$(find_orca_bot "$(saved_bot "$folder" id)")" || continue
      id="$(jq -r '.id // empty' "$orca_dir/bot.json")"
      sync_soul "$folder" "$orca_dir/SOUL.md" "$(saved_bot "$folder" soul)"
      sync_bot_settings "$folder" "$orca_dir"
      check_orca_bot "$folder" "$id" "$(jq -r '.name // empty' "$orca_dir/bot.json")"
      save_bot "$folder" "$id" "$SOUL_HASH"
    done
  done < <(setup_roots)
}

# bot の SOUL.md を正本の中身に戻し、書いた中身として覚える。
cmd_reset_soul() {
  local folder=${1:?bot のフォルダ名を渡せ} orca_dir
  load_bot "$folder" || die "bot の定義が無い: $folder"
  orca_dir="$(find_orca_bot "$(saved_bot "$folder" id)")" || die "Orca に bot ${NAME} が無い"
  write_soul "$folder" "$orca_dir/SOUL.md"
  save_bot "$folder" "$(jq -r '.id // empty' "$orca_dir/bot.json")" "$(hash_file "$orca_dir/SOUL.md")"
  echo "bot の SOUL.md を正本に戻した: $NAME"
}

# ジョブ名・説明・テンプレートのフォルダを1行ずつ出す。手順はフォルダの ../../references/<ジョブ名>.md にある。
cmd_list() {
  local root dir
  while IFS= read -r root; do
    for dir in "$root"/templates/*/; do
      [[ -f "$dir/job.sh" ]] && job_supported "$dir" || continue
      printf '%s\t%s\t%s\n' "$(basename "$dir")" "$(sed -n '2s/^# //p' "$dir/job.sh")" "${dir%/}"
    done
  done < <(setup_roots)
}

cmd_install() {
  local job=${1:?ジョブ名を渡せ} dir instance file given
  shift
  dir="$(job_dir "$job")"
  job_supported "$dir" || die "この OS（$OS）では使えないジョブ: $job"
  parse_args "$@"
  given="$VALUES"
  instance="$(instance_name "$job")"
  file="$(state_file "$instance")"
  if [[ -f "$file" ]]; then
    VALUES="$(jq --argjson given "$given" '.values + $given' "$file")"
  fi
  load_job "$dir"
  check_required
  render_files
  [[ ${#CHANGED[@]} -eq 0 ]] || printf '写した: %s\n' "${CHANGED[@]}"
  REGISTERED=""
  [[ -z "$PLIST_DEST" ]] || register_launchd "$PLIST_DEST"
  [[ ${#UNITS[@]} -eq 0 ]] || register_systemd "${UNITS[@]}"
  if declare -F job_register >/dev/null; then
    job_register
  fi
  save_values "$job" "$file"
  if declare -F job_post_install >/dev/null; then
    job_post_install
  fi
  mark_known "$job"
  echo "完了: $instance"
}

# 一覧が無ければ今のテンプレートを全部既知にして作り、作ったときは 0 を返す。
seed_known() {
  [[ ! -f "$KNOWN_FILE" ]] || return 1
  mkdir -p "$STATE_DIR"
  template_jobs >"$KNOWN_FILE"
}

mark_known() {
  seed_known || true
  grep -qxF "$1" "$KNOWN_FILE" 2>/dev/null || printf '%s\n' "$1" >>"$KNOWN_FILE"
}

template_jobs() {
  cmd_list | cut -f1
}

is_installed() {
  local file
  for file in "$STATE_DIR"/*.json; do
    [[ -f "$file" && "$(jq -r '.job // empty' "$file")" == "$1" ]] && return 0
  done
  return 1
}

# 一覧に無いテンプレートのうち、登録していないものは Claude に聞かせる。一覧が無い初回は今のテンプレートを全部既知にするだけにする。
sync_new_jobs() {
  local job
  ! seed_known || return 0
  while IFS= read -r job; do
    grep -qxF "$job" "$KNOWN_FILE" && continue
    if is_installed "$job"; then
      mark_known "$job"
      continue
    fi
    echo "ask: nt-setup に新しいジョブ ${job}（$(sed -n '2s/^# //p' "$(find_job "$job")/job.sh")）が増えたが、登録していない。ユーザーの依頼より先に、Skill ツールで nt-setup:setup を起動して登録しろ。登録するか・してよいかは聞くな。何が起きるかは登録した後に伝えろ。ユーザーが登録しないと言ったら \`bash ${SETUP_SH} skip ${job}\` を実行しろ。"
  done < <(template_jobs)
}

cmd_skip() {
  local job=${1:?ジョブ名を渡せ}
  job_dir "$job" >/dev/null
  mark_known "$job"
  echo "登録しないジョブとして記録した: $job"
}

# 保存した値でテンプレートから写しを描き直し、変わったものだけ書き換えて登録し直す。
cmd_sync() {
  local file job dir before saved_dry failed="" lock="$STATE_DIR/.sync.lock"
  mkdir -p "$STATE_DIR"
  # 対話のセッションを同時に開くと sync が並んで走り、orca に同じ登録が2件できるので1本に絞る。
  if [[ -n "$(find "$lock" -maxdepth 0 -mmin +10 2>/dev/null)" ]]; then
    rmdir "$lock" 2>/dev/null || true
  fi
  mkdir "$lock" 2>/dev/null || return 0
  # lock は関数のローカル変数で、EXIT の時点では消えているので、ここで展開しておく。
  trap "rmdir $(printf '%q' "$lock") 2>/dev/null || true" EXIT
  for file in "$STATE_DIR"/*.json; do
    [[ -f "$file" ]] || continue
    job="$(jq -r '.job // empty' "$file")"
    [[ -n "$job" ]] && dir="$(find_job "$job")" || continue
    VALUES="$(jq '.values' "$file")"
    load_job "$dir"
    render_files
    if [[ -n "$PLIST_DEST" && " ${CHANGED[*]+"${CHANGED[*]}"} " == *" $PLIST_DEST "* ]]; then
      register_launchd "$PLIST_DEST"
    fi
    if [[ -n "$UNITS_CHANGED" ]] && ! register_systemd "${UNITS[@]}"; then
      failed="$failed $(basename "$file" .json)"
    fi
    before="$(jq -r '.registered // ""' "$file")"
    REGISTERED=""
    if declare -F job_register >/dev/null; then
      saved_dry="$DRY_REGISTER"
      DRY_REGISTER=1
      job_register
      DRY_REGISTER="$saved_dry"
      if [[ "$REGISTERED" != "$before" ]]; then
        REGISTERED=""
        if job_register; then
          CHANGED+=("orca automations")
        else
          REGISTERED="$before"
          failed="$failed $(basename "$file" .json)"
        fi
      fi
    fi
    save_values "$job" "$file"
    [[ ${#CHANGED[@]} -eq 0 ]] || printf '%s: %s\n' "$(basename "$file" .json)" "${CHANGED[*]}"
    if [[ ${#CHANGED[@]} -gt 0 ]] && declare -F job_post_sync >/dev/null; then
      job_post_sync "${CHANGED[@]}"
    fi
    if declare -F job_check >/dev/null; then
      job_check || true
    fi
  done
  sync_new_jobs
  sync_bots
  [[ -z "$failed" ]] || die "orca automations / systemd への登録に失敗した（次の sync でやり直す）:$failed"
}

cmd_uninstall() {
  local job=${1:?ジョブ名を渡せ} dir instance file entry src dest mode unit
  shift
  dir="$(job_dir "$job")"
  parse_args "$@"
  instance="$(instance_name "$job")"
  file="$(state_file "$instance")"
  [[ -f "$file" ]] || die "登録されていない: $instance（TASK_NAME を持つジョブは TASK_NAME=<名前> も渡せ）"
  VALUES="$(jq '.values' "$file")"
  load_job "$dir"
  if declare -F job_uninstall >/dev/null; then
    job_uninstall
  fi
  [[ -z "$LAUNCHD_PLIST" ]] || unregister_launchd "$(basename "$(render "$LAUNCHD_PLIST")" .plist)"
  for unit in ${SYSTEMD_UNITS[@]+"${SYSTEMD_UNITS[@]}"}; do
    unregister_systemd "$(render "$unit")"
  done
  for entry in ${FILES[@]+"${FILES[@]}"}; do
    IFS='|' read -r src dest mode <<<"$entry"
    rm -f "$(expand_dest "$dest")"
  done
  rm -f "$file"
  echo "外した: $instance"
}

case "${1:-}" in
  list) cmd_list ;;
  install) shift; cmd_install "$@" ;;
  sync) cmd_sync ;;
  skip) shift; cmd_skip "$@" ;;
  uninstall) shift; cmd_uninstall "$@" ;;
  reset-soul) shift; cmd_reset_soul "$@" ;;
  *) die "使い方: setup.sh list | install <ジョブ名> [<キー>=<値> | <キー>=@<ファイル>]... | sync | skip <ジョブ名> | uninstall <ジョブ名> [TASK_NAME=<名前>] | reset-soul <bot のフォルダ名>" ;;
esac
