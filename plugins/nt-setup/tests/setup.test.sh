#!/usr/bin/env bash
# setup.sh が launchd / systemd / orca automations を呼ばずに、写し・値の保存・描き直し・解除を正しく行うことを検証する。

set -uo pipefail

SETUP="$(cd "${BASH_SOURCE[0]%/*}/../skills/setup/scripts" && pwd)/setup.sh"
# 追加のプラグインのジョブと bot の定義を探さない。
export NT_SETUP_EXTRA_ROOTS=""

failures=0
total=0

check() {
  local label=$1 expected=$2 actual=$3
  total=$((total + 1))
  if [[ "$actual" != "$expected" ]]; then
    failures=$((failures + 1))
    printf 'NG  期待=%-10s 実際=%-10s %s\n' "$expected" "$actual" "$label"
  fi
}

# os に Linux を入れると systemd の登録、空なら launchd の登録を組む。
run_setup() {
  HOME="$home" NT_SETUP_OS="${os:-Darwin}" NT_SETUP_DRY_REGISTER=1 bash "$SETUP" "$@"
}

plist_interval() {
  grep -A1 '<key>StartInterval</key>' "$1" | grep -oE '[0-9]+'
}

exists() {
  [[ -e "$1" ]] && echo yes || echo no
}

# 手元の Keychain を読まないよう、setup.sh が PATH の先頭に足す ~/.local/bin に偽の security を置く。
fake_security() {
  mkdir -p "$home/.local/bin"
  printf '#!/bin/bash\n%s\n' "$1" >"$home/.local/bin/security"
  chmod +x "$home/.local/bin/security"
}

home="$(mktemp -d)"
fake_security 'exit 44'

run_setup install plugin-auto-update INTERVAL_SECONDS=30 >/dev/null
plist="$home/Library/LaunchAgents/com.claude.nt-plugin-auto-update.plist"
check "スクリプトを写して実行権限を付ける" yes "$([[ -x "$home/.claude/scripts/nt-plugin-auto-update.sh" ]] && echo yes || echo no)"
check "plist の値を置き換える" 30 "$(plist_interval "$plist")"
check "plist に置き換え残しが無い" 0 "$(grep -c '__[A-Z_]*__' "$plist")"
check "聞いた値を保存する" 30 "$(jq -r '.values.INTERVAL_SECONDS' "$home/.claude/state/nt-setup/plugin-auto-update.json")"

run_setup install plugin-auto-update >/dev/null
check "値を渡さなければ保存した値を引き継ぐ" 30 "$(plist_interval "$plist")"

check "変わっていなければ sync は何も書き換えない" "" "$(run_setup sync)"
printf 'changed\n' >"$home/.claude/scripts/nt-plugin-auto-update.sh"
check "写しが変わっていれば sync が書き戻す" "plugin-auto-update: $home/.claude/scripts/nt-plugin-auto-update.sh" "$(run_setup sync)"
check "書き戻した写しはテンプレートと同じ" no "$(grep -qx changed "$home/.claude/scripts/nt-plugin-auto-update.sh" && echo yes || echo no)"

run_setup install session-warmup HOUR=8 >/dev/null
check "orca のジョブは登録内容のハッシュを残す" yes "$([[ -n "$(jq -r '.registered' "$home/.claude/state/nt-setup/session-warmup.json")" ]] && echo yes || echo no)"
check "orca のジョブは plist を作らない" no "$(exists "$home/Library/LaunchAgents/com.claude.session-warmup.plist")"

check "必須の値が無ければ止まる" 1 "$(run_setup install orca-release-notify >/dev/null 2>&1; echo $?)"
check "無いジョブ名は止まる" 1 "$(run_setup install no-such-job >/dev/null 2>&1; echo $?)"

run_setup install container-cleanup >/dev/null
run_setup uninstall container-cleanup >/dev/null
check "解除で写しを消す" no "$(exists "$home/.claude/scripts/nt-container-cleanup.sh")"
check "解除で保存した値を消す" no "$(exists "$home/.claude/state/nt-setup/container-cleanup.json")"
check "登録していないものの解除は止まる" 1 "$(run_setup uninstall container-cleanup >/dev/null 2>&1; echo $?)"
check "TASK_NAME に英数字とハイフン以外があれば止まる" 1 "$(run_setup install container-cleanup TASK_NAME=.. >/dev/null 2>&1; echo $?)"
check "空の TASK_NAME は止まる" 1 "$(run_setup install container-cleanup TASK_NAME= >/dev/null 2>&1; echo $?)"

mkdir "$home/.claude/state/nt-setup/.sync.lock"
printf 'changed\n' >"$home/.claude/scripts/nt-plugin-auto-update.sh"
check "別の sync が走っていれば何もしない" "" "$(run_setup sync)"
rmdir "$home/.claude/state/nt-setup/.sync.lock"

mkdir -p "$home/.local/bin"
printf '#!/bin/bash\nexit 1\n' >"$home/.local/bin/orca"
chmod +x "$home/.local/bin/orca"
warmup="$home/.claude/state/nt-setup/session-warmup.json"
jq '.registered = "old"' "$warmup" >"$warmup.tmp" && mv "$warmup.tmp" "$warmup"
check "orca への登録に失敗したら sync は失敗を返す" 1 "$(HOME="$home" bash "$SETUP" sync >/dev/null 2>&1; echo $?)"
check "失敗しても他のジョブの写しは書き戻す" no "$(grep -qx changed "$home/.claude/scripts/nt-plugin-auto-update.sh" && echo yes || echo no)"
check "失敗したジョブは次の sync でやり直す" old "$(jq -r '.registered' "$warmup")"

rm -rf "$home"

home="$(mktemp -d)"
fake_security 'exit 44'
run_setup install otel LEVEL=metadata >/dev/null
printf '#!/bin/bash\necho "$OTEL_EXTRA_CONFIG ${OTEL_EXTRA_KEY:-none} $*"\n' >"$home/.local/bin/docker"
chmod +x "$home/.local/bin/docker"
compose() {
  HOME="$home" PATH="$home/.local/bin:$PATH" bash "$home/.claude/otel/compose.sh" up -d
}

check "追加の設定が無ければ collector に何も重ねない" "collector-config.yaml none compose -f $home/.claude/otel/compose.yaml up -d" "$(compose)"
# 写した compose.yaml の解釈は本物の docker compose で確かめる。
if docker compose version >/dev/null 2>&1; then
  direct="$(env -u OTEL_EXTRA_CONFIG docker compose -f "$home/.claude/otel/compose.yaml" config -q 2>&1)"
  direct_status=$?
  check "docker compose を直接打つと compose.sh を使えと出して止まる" "1 1" \
    "$direct_status $(grep -c 'bash ~/.claude/otel/compose.sh から打て' <<<"$direct")"
  check "compose.sh が渡す値があれば compose.yaml を読める" 0 \
    "$(OTEL_EXTRA_CONFIG=collector-config.yaml docker compose -f "$home/.claude/otel/compose.yaml" config -q >/dev/null 2>&1; echo $?)"
fi

printf 'OTEL_EXTRA_KEY=k1\nOTEL_EXTRA_CONFIG=extra/c.yaml\n' >"$home/.claude/otel/extra/env.sh"
check "extra/env.sh があれば読み、追加の設定と鍵を重ねる" "extra/c.yaml k1" "$(compose | cut -d' ' -f1-2)"
rm "$home/.claude/otel/extra/env.sh"
check "settings.json の env にリポジトリ名を載せる設定を足す" 1 "$(bash -c 'source "$1"; jq -r .OTEL_METRICS_INCLUDE_REPOSITORY <<<"$OTEL_ENV_METADATA"' _ "${SETUP%/scripts/setup.sh}/templates/otel/job.sh")"
printf 'changed\n' >"$home/.claude/otel/collector-config.yaml"
out="$(run_setup sync)"
check "collector の設定の写しが変わったら Collector だけ作り直す" "yes no" \
  "$(grep -qF "otel: Collector の作り直しを始めた" <<<"$out" && echo yes || echo no) $(grep -qF "otel: コンテナの作り直しを始めた" <<<"$out" && echo yes || echo no)"
recreated() {
  local out
  out="$(run_setup sync)"
  grep -qF "otel: コンテナの作り直しを始めた" <<<"$out" && echo yes || echo no
}

check "otel の写しが変わらなければ作り直さない" no "$(recreated)"
printf 'changed\n' >"$home/.claude/otel/collector-config.yaml"
check "collector の設定だけが変わってもコンテナ全体は作り直さない" no "$(recreated)"
printf 'changed\n' >"$home/.claude/otel/compose.yaml"
check "compose.yaml の写しが変わったら作り直す" yes "$(recreated)"
printf 'changed\n' >"$home/.claude/otel/elasticsearch/Dockerfile"
check "Dockerfile の写しが変わったら作り直す" yes "$(recreated)"
grafana_restarted() {
  local out
  out="$(run_setup sync)"
  grep -qF "otel: Grafana の再起動を始めた" <<<"$out" && echo yes || echo no
}

check "Grafana の provisioning の写しが変わらなければ再起動しない" no "$(grafana_restarted)"
printf 'changed\n' >"$home/.claude/otel/grafana/provisioning/dashboards/otel.json"
out="$(run_setup sync)"
check "Grafana の provisioning の写しが変わったら再起動する" yes "$(grep -qF "otel: Grafana の再起動を始めた" <<<"$out" && echo yes || echo no)"
check "Grafana の provisioning の写しだけが変わっても作り直さない" no "$(grep -qF "otel: コンテナの作り直しを始めた" <<<"$out" && echo yes || echo no)"
printf 'changed\n' >"$home/.claude/otel/compose.yaml"
printf 'changed\n' >"$home/.claude/otel/grafana/provisioning/datasources/elasticsearch.yaml"
out="$(run_setup sync)"
check "compose.yaml と Grafana の写しが同時に変わったら作り直しと再起動の両方を始める" "yes yes" \
  "$(grep -qF "otel: コンテナの作り直しを始めた" <<<"$out" && echo yes || echo no) $(grep -qF "otel: Grafana の再起動を始めた" <<<"$out" && echo yes || echo no)"
rm -rf "$home"

home="$(mktemp -d)"
known="$home/.claude/state/nt-setup/.known-jobs"
check "初回の sync は何も登録せず、今のテンプレートを全部既知にする" "" "$(run_setup sync)"
check "初回の sync は未登録のジョブも既知にする" yes "$(grep -qx cache-cleanup "$known" && echo yes || echo no)"

grep -vx cache-cleanup "$known" >"$known.tmp" && mv "$known.tmp" "$known"
check "増えたジョブの値が決まらなければ Claude に聞かせる" 1 "$(run_setup sync | grep -c '^ask: nt-setup に新しいジョブ cache-cleanup')"
check "値が決まらないジョブは既知にしない" no "$(grep -qx cache-cleanup "$known" && echo yes || echo no)"

run_setup skip cache-cleanup >/dev/null
check "skip したジョブは聞かない" "" "$(run_setup sync)"

grep -vx cache-cleanup "$known" >"$known.tmp" && mv "$known.tmp" "$known"
run_setup install container-cleanup >/dev/null
out="$(run_setup sync)"
check "増えたジョブは他のジョブの値があっても自動で登録せず Claude に聞かせる" "1 no" \
  "$(grep -c '^ask: nt-setup に新しいジョブ cache-cleanup' <<<"$out") $(exists "$home/.claude/state/nt-setup/cache-cleanup.json")"

rm -rf "$home/.claude/state/nt-setup"
fake_security 'exit 44'
run_setup install container-cleanup >/dev/null
check "sync より先に install しても、ほかのテンプレートを増えたジョブとして扱わない" 0 "$(run_setup sync | grep -c '^ask: nt-setup')"

home="$(mktemp -d)"
units="$home/.config/systemd/user"
os=Linux run_setup install plugin-auto-update INTERVAL_SECONDS=30 >/dev/null
check "Linux では plist を作らず、service と timer を置く" "no yes yes" \
  "$(exists "$home/Library/LaunchAgents/com.claude.nt-plugin-auto-update.plist") $(exists "$units/claude-nt-plugin-auto-update.service") $(exists "$units/claude-nt-plugin-auto-update.timer")"
check "timer に値を置き換える" 1 "$(grep -cx 'OnUnitActiveSec=30s' "$units/claude-nt-plugin-auto-update.timer")"
check "Linux でも変わっていなければ sync は何も書き換えない" "" "$(os=Linux run_setup sync)"
printf 'changed\n' >"$units/claude-nt-plugin-auto-update.timer"
check "unit が変わっていれば sync が書き戻す" "plugin-auto-update: $units/claude-nt-plugin-auto-update.timer" "$(os=Linux run_setup sync)"
os=Linux run_setup uninstall plugin-auto-update >/dev/null
check "解除すると unit を外す" "no no" "$(exists "$units/claude-nt-plugin-auto-update.service") $(exists "$units/claude-nt-plugin-auto-update.timer")"
os=Linux run_setup install otel LEVEL=metadata >/dev/null
check "otel は Linux で起動用の service を置く" yes "$(exists "$units/claude-otel-container-start.service")"
check "credential-drift-watch は Linux の一覧に出さず、macOS の一覧には出す" "0 1" \
  "$(os=Linux run_setup list | grep -c '^credential-drift-watch') $(run_setup list | grep -c '^credential-drift-watch')"
check "credential-drift-watch は Linux では登録できない" 1 "$(os=Linux run_setup install credential-drift-watch >/dev/null 2>&1; echo $?)"
check "Linux の初回の sync は credential-drift-watch を既知にしない" no "$(grep -qx credential-drift-watch "$home/.claude/state/nt-setup/.known-jobs" && echo yes || echo no)"
rm -rf "$home"

dashboard="${BASH_SOURCE[0]%/*}/../skills/setup/templates/otel/grafana/provisioning/dashboards/otel.json"
check "今週の1%あたりを求める前置きは4本のクエリで同じ" "4 1" \
  "$(jq -r '[.panels[].targets[]?.query | strings | select(test("EVAL usd_per_pct = window_cost / used")) | sub("EVAL usd_per_pct = window_cost / used \\| .*"; "")] | "\(length) \(unique | length)"' "$dashboard")"
check "週ごとの1%あたりを求める前置きは右上の期間で読む2本のクエリで同じ" "2 1" \
  "$(jq -r '[.panels[].targets[]?.query | strings | select(test("BY week") and test("__from")) | sub("\\| EVAL pct = .*"; "")] | "\(length) \(unique | length)"' "$dashboard")"
check "週ごとの1%あたりを求める前置きは期間の絞り込みを除いて4本のクエリで同じ" "4 1" \
  "$(jq -r '[.panels[].targets[]?.query | strings | select(test("BY week")) | capture("(?<narrow>WHERE event_name IN .*?\\| EVAL week)").narrow + (sub("\\| EVAL pct = .*"; "") | sub("^.*?\\| INLINE STATS high_at"; ""))] | "\(length) \(unique | length)"' "$dashboard")"
label_mappings='[.fieldConfig.overrides[] | select(.matcher.options == "ラベル") | .properties[] | select(.id == "mappings") | .value[0].options]'
check "日ごとと deep-review のラベルは同じ式と同じ対応表" "true true" \
  "$(jq -r '[.panels[] | select(.id == 11 or .id == 12)] | "\(map(.targets[0].query | capture("(?<e>`ラベル` = [^|]*)").e) | unique | length == 1) \(map('"$label_mappings"') | unique | length == 1)"' "$dashboard")"
# 2026〜2034年の全部の日。gmtime は [年, 月(0始まり), 日, 時, 分, 秒, 曜日(0=日)] を返す。
days='[range(1767225600; 2051222400; 86400) | gmtime | {m: (.[1] + 1), d: .[2], w: .[6], end: (mktime + 604800 | gmtime)}]'
check "週ごとのラベルの対応表は全部の金曜始まりの週を文字にできる" "" \
  "$(jq -r "(.panels[] | select(.id == 10) | ${label_mappings}[0]) as \$map | $days | map(select(.w == 5) | -((.m * 100 + .d) * 10000 + (.end[1] + 1) * 100 + .end[2]) | tostring | select(\$map[.] == null)) | join(\",\")" "$dashboard")"
check "日ごとのラベルの対応表は全部の日を文字にできる" "" \
  "$(jq -r "(.panels[] | select(.id == 11) | ${label_mappings}[0]) as \$map | $days | map(-((if .w == 0 then 7 else .w end) * 10000 + .m * 100 + .d) | tostring | select(\$map[.] == null)) | join(\",\")" "$dashboard")"
check "パネルが参照する別のパネルは全部ある" "" \
  "$(jq -r '[.panels[].id] as $ids | [.panels[].targets[]?.panelId | numbers | select(. as $p | $ids | index($p) | not)] | join(",")' "$dashboard")"

# 偽の orca は automations create に渡された追加の引数を残し、ORCA_CREATE_FAIL があれば Orca と同じ形のエラーで失敗する。
home="$(mktemp -d)"
fake_security 'exit 44'
mkdir -p "$home/.claude/state/nt-setup/automations/.git"
cat >"$home/.local/bin/orca" <<'EOF'
#!/bin/bash
case "$1 $2" in
  "repo list") echo '{"result":{"repos":[{"path":"'"$HOME"'/.claude/state/nt-setup/automations"}]}}' ;;
  "automations list") echo '{"result":{"automations":[]}}' ;;
  "automations create")
    for a in "$@"; do [[ "$a" != --extra-agent-args=* ]] || printf '%s\n' "${a#--extra-agent-args=}" >"$HOME/extra"; done
    if [[ -n "${ORCA_CREATE_FAIL:-}" ]]; then echo '{"ok":false,"error":"not allowed"}'; exit 1; fi
    echo '{"ok":true}' ;;
esac
EOF
chmod +x "$home/.local/bin/orca"
printf 'エディタ\n' >"$home/usage"
out="$(HOME="$home" ORCA_CREATE_FAIL=1 bash "$SETUP" install orca-release-notify BOT= USAGE_PROFILE=@"$home/usage")"
check "orca automations に登録できなければ Orca のエラーを出して失敗する" "1 1" \
  "$(grep -c '^orca automations に登録できなかった: orca-release-notify' <<<"$out") $(grep -c '"error":"not allowed"' <<<"$out")"
rm -f "$home/extra"
HOME="$home" bash "$SETUP" install orca-release-notify BOT= USAGE_PROFILE=@"$home/usage" >/dev/null
check "orca-release-notify は Orca が受け付ける追加の引数だけを渡す" "--model sonnet --effort low" "$(cat "$home/extra")"
check "orca-release-notify の追加の引数に Orca が拒否するものが無い" "" \
  "$(tr ' ' '\n' <"$home/extra" | grep '^--' | grep -vxE -- '--(model|effort|add-dir)')"
rm -rf "$home"

# 偽の orca は automations create の引数を1回ごとに1行で残し、BOTS に並べた bot だけがあることにする。
home="$(mktemp -d)"
fake_security 'exit 44'
cat >"$home/.local/bin/orca" <<'EOF'
#!/bin/bash
case "$1 $2" in
  "bot list") [[ -z "${BOT_LIST_FAIL:-}" ]] || { echo "Orca is not running"; exit 1; }; jq -n --arg b "${BOTS:-}" '{result: {bots: [$b | split(" ")[] | select(. != "") | {name: .}]}}' ;;
  "automations list") echo '{"result":{"automations":[]}}' ;;
  "automations create") shift 2; printf '%s\n' "$*" >>"$HOME/created"; echo '{"ok":true}' ;;
esac
EOF
chmod +x "$home/.local/bin/orca"
printf '#!/bin/bash\nexit 0\n' >"$home/.local/bin/launchctl"
chmod +x "$home/.local/bin/launchctl"
printf 'エディタ\n' >"$home/usage"
created() {
  cat "$home/created" 2>/dev/null
  rm -f "$home/created"
}

out="$(HOME="$home" BOTS=other-bot bash "$SETUP" install orca-release-notify BOT=monitor-bot USAGE_PROFILE=@"$home/usage")"
check "bot が無ければ作り方を知らせて登録しない" "1 no" \
  "$(grep -c '^ask: Orca に bot monitor-bot が無く' <<<"$out") $([[ -n "$(created)" ]] && echo yes || echo no)"
out="$(HOME="$home" BOT_LIST_FAIL=1 bash "$SETUP" install orca-release-notify BOT=monitor-bot USAGE_PROFILE=@"$home/usage")"
check "bot の一覧を取れなければ bot を作らせず Orca のエラーを出す" "0 1" \
  "$(grep -c '^ask:' <<<"$out") $(grep -c 'Orca is not running' <<<"$out")"
rm -f "$home/created"
HOME="$home" BOTS=monitor-bot bash "$SETUP" install orca-release-notify BOT=monitor-bot USAGE_PROFILE=@"$home/usage" >/dev/null
line="$(created)"
check "時刻起動のジョブは bot に時刻と事前チェックを付けて登録する" "yes yes yes" \
  "$(grep -qF -- '--bot monitor-bot' <<<"$line" && echo yes || echo no) $(grep -qF -- '--trigger */5 * * * *' <<<"$line" && echo yes || echo no) $(grep -qF -- '--precheck bash' <<<"$line" && echo yes || echo no)"
check "bot 宛ての登録には Orca が bot に受け付けない引数を付けない" "" \
  "$(grep -oE -- '--(provider|workspace|repo|extra-agent-args)' <<<"$line")"
check "既定の禁止文で登録する bot は結果をどこにも投稿させない" "1 1" \
  "$(grep -c -- '--bot ' <<<"$line") $(grep -c -- '--results-to none' <<<"$line")"
check "bot 宛てのプロンプトは bot の名前での書き込みを禁じる" 1 "$(grep -c 'orca bot reply.*を使うな' <<<"$line")"

HOME="$home" BOTS=monitor-bot bash "$SETUP" install urgent-notify BOT=monitor-bot GOOGLE_EMAIL=me@example.com >/dev/null
line="$(created)"
check "urgent-notify は bot に Haiku で1件登録する" "1 1" \
  "$(grep -cF -- '--name urgent-notify --bot monitor-bot' <<<"$line") $(grep -cF -- '--model haiku --effort low' <<<"$line")"
check "urgent-notify は SLACK_DM が空なら結果を bot のチャットに出す" 1 "$(grep -cF -- '--results-to chat' <<<"$line")"
check "urgent-notify のプロンプトは外への書き込みと bot の名前での投稿を禁じる" 1 \
  "$(grep -F 'ドキュメントに書き込むな' <<<"$line" | grep -c 'orca bot reply.*を使うな')"
check "urgent-notify の出来事のファイル名に回ごとの乱数を付け、Dependabot は critical か high だけを緊急にする" "1 1" \
  "$(grep -cF "$home/.claude/state/urgent-notify/event-<今の日時を数字だけで>-<8桁の乱数>.txt" <<<"$line") $(grep -cF 'Dependabot のアラートは深刻度が critical か high のものだけ' <<<"$line")"
check "urgent-notify は Slack・GitHub・Gmail・カレンダーで起きる" \
  "--on calendar.starting_soon before=1440 account=me@example.com|--on github.assigned|--on github.mentioned|--on gmail.new_email to=me@example.com account=me@example.com|--on slack.mentioned" \
  "$(grep -oE -- '--on [a-z_.]+( [a-z]+=[^ ]+)*' <<<"$line" | sort | paste -sd '|' -)"
HOME="$home" BOTS=monitor-bot bash "$SETUP" install urgent-notify DEPENDABOT_REPOS=o/a,o/b >/dev/null
check "DEPENDABOT_REPOS を渡すとそのリポジトリのアラートで起きる" 1 "$(created | grep -c -- '--on github.security_alert in=o/a,o/b')"
HOME="$home" BOTS=monitor-bot bash "$SETUP" install urgent-notify SLACK_DM=D123 >/dev/null
check "urgent-notify は SLACK_DM があればその DM に結果を出す" 1 "$(created | grep -cF -- '--results-to channel:D123')"

HOME="$home" BOTS=monitor-bot bash "$SETUP" install tech-news BOT=monitor-bot SLACK_USER=U1 SLACK_DM=D123 ZENN_USER=me >/dev/null
line="$(created)"
check "tech-news は bot に Opus で 9・13・18時の時刻起動で1件登録する" "1 1 1" \
  "$(grep -cF -- '--name tech-news --bot monitor-bot' <<<"$line") $(grep -cF -- '--model opus --effort medium' <<<"$line") $(grep -cF -- '--trigger 0 9,13,18 * * * --timezone Asia/Tokyo' <<<"$line")"
check "tech-news は結果を DM に出し、外への書き込みと bot の名前での投稿を禁じる" "1 1" \
  "$(grep -cF -- '--results-to channel:D123' <<<"$line") $(grep -F 'Notion に書き込むな' <<<"$line" | grep -c 'orca bot reply.*を使うな')"
check "tech-news の指示文の写しに置き換え残しが無く、値を埋める" "0 1 1" \
  "$(grep -c '__[A-Z_]*__' "$home/.claude/scripts/tech-news-prompt.md") $(grep -c 'Slack の ID `U1`' "$home/.claude/scripts/tech-news-prompt.md") $(grep -c 'zenn.dev/me' "$home/.claude/scripts/tech-news-prompt.md")"
check "tech-news は持ち主の Slack の ID が無ければ止まる" 1 \
  "$(HOME="$home" NT_SETUP_STATE_DIR="$home/other-state" BOTS=monitor-bot bash "$SETUP" install tech-news BOT=monitor-bot >/dev/null 2>&1; echo $?)"

HOME="$home" BOTS=monitor-bot bash "$SETUP" install reply-length-watch BOT=monitor-bot SLACK_DM=D123 >/dev/null
line="$(created)"
check "reply-length-watch は bot に Sonnet で毎週月曜9時の時刻起動で1件登録する" "1 1 1" \
  "$(grep -cF -- '--name reply-length-watch --bot monitor-bot' <<<"$line") $(grep -cF -- '--model sonnet --effort low' <<<"$line") $(grep -cF -- '--trigger 0 9 * * 1 --timezone Asia/Tokyo' <<<"$line")"
check "reply-length-watch は集計を呼ばせて結果を DM に出し、外への書き込みと bot の名前での投稿を禁じる" "1 1 1" \
  "$(grep -cF -- 'reply_length_weekly' <<<"$line") $(grep -cF -- '--results-to channel:D123' <<<"$line") $(grep -F 'Notion に書き込むな' <<<"$line" | grep -c 'orca bot reply.*を使うな')"

HOME="$home" BOTS=monitor-bot bash "$SETUP" install owner-notify BOT=monitor-bot SLACK_DM=D123 >/dev/null
line="$(created)"
check "owner-notify は bot に Haiku で 2:00〜7:00 を除く5分おきに1件登録する" "1 1 1" \
  "$(grep -cF -- '--name owner-notify --bot monitor-bot' <<<"$line") $(grep -cF -- '--model haiku --effort low' <<<"$line") $(grep -cF -- '--trigger */5 0-1,7-23 * * * --timezone Asia/Tokyo' <<<"$line")"
check "owner-notify は積んだ通知があるときだけ起き、結果を DM に出す" "1 1" \
  "$(grep -cF -- "--precheck bash $home/.claude/scripts/owner-notify.sh precheck" <<<"$line") $(grep -cF -- '--results-to channel:D123' <<<"$line")"
rm -rf "$home"

echo "$((total - failures))/$total passed"
[[ "$failures" -eq 0 ]]
