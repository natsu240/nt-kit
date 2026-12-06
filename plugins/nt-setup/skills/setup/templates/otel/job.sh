# shellcheck shell=bash
# OTel Collector・Elasticsearch・Grafana を立てて Claude Code のテレメトリを記録し、ログイン時に自動で起動する
FILES=(
  "compose.yaml|~/.claude/otel/compose.yaml|644"
  "collector-config.yaml|~/.claude/otel/collector-config.yaml|644"
  "compose.sh|~/.claude/otel/compose.sh|755"
  "elasticsearch/Dockerfile|~/.claude/otel/elasticsearch/Dockerfile|644"
  "elasticsearch/component-template.json|~/.claude/otel/elasticsearch/component-template.json|644"
  "elasticsearch/logs-attributes.json|~/.claude/otel/elasticsearch/logs-attributes.json|644"
  "grafana/provisioning/datasources/elasticsearch.yaml|~/.claude/otel/grafana/provisioning/datasources/elasticsearch.yaml|644"
  "grafana/provisioning/dashboards/otel.yaml|~/.claude/otel/grafana/provisioning/dashboards/otel.yaml|644"
  "grafana/provisioning/dashboards/otel.json|~/.claude/otel/grafana/provisioning/dashboards/otel.json|644"
  "start-compose.sh|~/.claude/otel/start-compose.sh|755"
  "claude-otel-shim.sh|~/.claude/otel/bin/claude|755"
)
REQUIRED=(LEVEL)
DEFAULTS=("SHELL_RC=")
LAUNCHD_PLIST="com.claude.otel-container-start.plist"
SYSTEMD_UNITS=("claude-otel-container-start.service")

OTEL_ENV_METADATA='{
  "CLAUDE_CODE_ENABLE_TELEMETRY": "1",
  "CLAUDE_CODE_ENHANCED_TELEMETRY_BETA": "1",
  "OTEL_METRICS_EXPORTER": "otlp",
  "OTEL_LOGS_EXPORTER": "otlp",
  "OTEL_TRACES_EXPORTER": "otlp",
  "OTEL_EXPORTER_OTLP_ENDPOINT": "http://localhost:4317",
  "OTEL_EXPORTER_OTLP_PROTOCOL": "grpc",
  "OTEL_METRICS_INCLUDE_VERSION": "true",
  "OTEL_METRICS_INCLUDE_ENTRYPOINT": "true",
  "OTEL_METRICS_INCLUDE_REPOSITORY": "1"
}'

# 詳細ログの API の生ボディは Elasticsearch に入れず、切り捨て無しでファイルに置く。
otel_env_detailed() {
  jq -n --arg bodies "file:$HOME/.claude/otel/api-bodies" '{
    OTEL_LOG_USER_PROMPTS: "1",
    OTEL_LOG_ASSISTANT_RESPONSES: "1",
    OTEL_LOG_TOOL_DETAILS: "1",
    OTEL_LOG_TOOL_CONTENT: "1",
    OTEL_LOG_RAW_API_BODIES: $bodies,
    CLAUDE_CODE_OTEL_CONTENT_MAX_LENGTH: "262144"
  }'
}

merge_settings_env() {
  local settings="$HOME/.claude/settings.json" env=$1
  [[ -f "$settings" ]] || printf '{}\n' >"$settings"
  if jq -e --argjson e "$env" '(.env // {}) | contains($e)' "$settings" >/dev/null; then
    return 0
  fi
  jq --argjson e "$env" '.env = (.env // {}) + $e' "$settings" >"$settings.new"
  mv "$settings.new" "$settings"
  echo "settings.json の env に OTel の設定を足した"
}

job_post_install() {
  local env="$OTEL_ENV_METADATA" name rc attributes
  mkdir -p "$HOME/.claude/otel/elasticsearch/data" "$HOME/.claude/otel/extra"
  [[ -n "$DRY_REGISTER" ]] && return 0
  bash "$HOME/.claude/otel/compose.sh" up -d
  for _ in $(seq 1 24); do
    curl -s -o /dev/null "http://localhost:9200" && break
    sleep 5
  done
  # data stream が作られる前に、組み込みテンプレートの拡張口（決まった名前の component template）へ日本語の区切りを登録する。
  for name in traces-otel@custom metrics-otel@custom; do
    curl -s -X PUT "http://localhost:9200/_component_template/$name" \
      -H "Content-Type: application/json" -d @"$HOME/.claude/otel/elasticsearch/component-template.json" >/dev/null
  done
  # component template の attributes は組み込みの定義を丸ごと置き換えるので、logs-otel@mappings の定義に Workflow の列を足して登録する。
  attributes="$(curl -s "http://localhost:9200/_component_template/logs-otel@mappings" |
    jq '.component_templates[0].component_template.template.mappings.properties.attributes')"
  jq -s --argjson a "$attributes" '.[0] * {template: {mappings: {properties: {attributes: ($a * .[1])}}}}' \
    "$HOME/.claude/otel/elasticsearch/component-template.json" "$HOME/.claude/otel/elasticsearch/logs-attributes.json" |
    curl -s -X PUT "http://localhost:9200/_component_template/logs-otel@custom" -H "Content-Type: application/json" -d @- >/dev/null
  if [[ "$(val LEVEL)" == detailed ]]; then
    mkdir -p "$HOME/.claude/otel/api-bodies"
    env="$(jq -s '.[0] + .[1]' <<<"$env $(otel_env_detailed)")"
  fi
  merge_settings_env "$env"
  rc="$(val SHELL_RC)"
  rc="${rc/#\~/$HOME}"
  if [[ -n "$rc" ]] && ! grep -qF '.claude/otel/bin' "$rc" 2>/dev/null; then
    printf '\n# OTel の記録に作業中のリポジトリ名（ワークツリーでも本体のフォルダ名）を載せる。\nexport PATH="$HOME/.claude/otel/bin:$PATH"\n' >>"$rc"
    echo "$rc の最後に PATH の行を足した"
  fi
}

# Dockerfile を変えるとビルドに数分かかり、sync を呼ぶ mod の待ち時間を超えるので、切り離して走らせる。
job_post_sync() {
  local path recreate="" restart="" collector="" script=""
  for path in "$@"; do
    case "$path" in
      "$HOME/.claude/otel/compose.yaml" | "$HOME/.claude/otel/compose.sh" | "$HOME/.claude/otel/elasticsearch/Dockerfile") recreate=1 ;;
      "$HOME/.claude/otel/collector-"*.yaml) collector=1 ;;
      "$HOME/.claude/otel/grafana/"*) restart=1 ;;
    esac
  done
  if [[ -n "$recreate" ]]; then
    echo "otel: コンテナの作り直しを始めた（ログは ~/.claude/otel/sync-recreate.log）"
    script='bash "$1" up -d --build --remove-orphans'
  elif [[ -n "$collector" ]]; then
    # 写しは mv で差し替わり、ファイル単位の bind mount は再起動しても前の中身を指したままなので、作り直す。
    echo "otel: Collector の作り直しを始めた（ログは ~/.claude/otel/sync-recreate.log）"
    script='bash "$1" up -d --force-recreate otelcol'
  fi
  # Grafana は data source の provisioning を起動時にしか読まず、ダッシュボードの変更も bind mount ではファイル監視に届かないことがあるので、再起動して読み直させる。
  if [[ -n "$restart" ]]; then
    echo "otel: Grafana の再起動を始めた（ログは ~/.claude/otel/sync-recreate.log）"
    script="${script:+$script && }"'bash "$1" restart grafana'
  fi
  [[ -n "$script" && -z "$DRY_REGISTER" ]] || return 0
  nohup bash -c "$script" _ "$HOME/.claude/otel/compose.sh" >>"$HOME/.claude/otel/sync-recreate.log" 2>&1 </dev/null &
}

job_uninstall() {
  [[ -n "$DRY_REGISTER" ]] && return 0
  bash "$HOME/.claude/otel/compose.sh" down 2>/dev/null || true
}
