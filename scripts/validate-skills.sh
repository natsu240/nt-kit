#!/usr/bin/env bash
# plugins/*/skills/*/SKILL.md と plugins/*/agents/*.md の frontmatter・本文が参照するファイルパスを機械的に検査する構造バリデーター。
#
# 検査項目: SKILL.md の name/description 欠落、description 内のコロン+スペースのクォート漏れ（YAML の plain scalar は ": "（コロン+半角スペース）を含むとネストしたマッピングと誤認されてパースが崩れる）、templates/ references/ 配下の参照切れ（ファイル名変更時の書き忘れ）、hooks.json が直接パス実行している hook の実在と実行権限（権限が無いと実行時に Permission denied で一度も動かない）、gh の --jq に raw 出力フラグを付けた誤用（gh では unknown command になる）、--model への版数付きモデル ID の直書き（新しい版が出ても取り残される）、MCP ツールを持つ agent の tools: に ToolSearch が無いもの。
# AI を使わない純粋なテキスト検査のため、実行コストはゼロ（トークン消費なし）。
#
# 使い方: bash scripts/validate-skills.sh exit 0: 全件合格 / exit 1: 検査エラーあり

set -u

repo_root="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$repo_root" || exit 1

errors=0
checked=0

# 数値順を仮定しない: find の出力順は環境依存だが、全件検査するので順序自体は無関係
skill_files=$(find plugins -type f -path "*/skills/*/SKILL.md" | sort)
agent_files=$(find plugins -type f -path "*/agents/*.md" | sort)

extract_top_level_value() {
  # frontmatter 内でインデント無し（ネストしたリスト項目を除外）の "key: value" を1件抜く
  local frontmatter="$1"
  local key="$2"
  printf '%s\n' "$frontmatter" | grep -E "^${key}:" | head -n1 | sed -E "s/^${key}:[[:space:]]*//"
}

check_description_quoting() {
  local value="$1"
  local file="$2"

  case "$value" in
    \"*\"|\'*\')
      # ダブル/シングルクォートで囲まれている前提で通す（対応するクォートの厳密なバランス検査まではしない。過剰検出よりも既存の正しい記法を壊さない方を優先する）
      return 0
      ;;
  esac

  case "$value" in
    *": "*|*"："*)
      echo "❌ $file: description にクォート無しでコロン+スペースを含む（YAML パース事故のリスク）: ${value}"
      errors=$((errors + 1))
      ;;
  esac
}

check_frontmatter_file() {
  local file="$1"
  local expected_name="$2"
  checked=$((checked + 1))

  local first_line
  first_line=$(awk 'NR==1{print; exit}' "$file")
  if [ "$first_line" != "---" ]; then
    echo "❌ $file: frontmatter が --- で始まっていない"
    errors=$((errors + 1))
    return
  fi

  local frontmatter
  frontmatter=$(awk '/^---$/{c++; next} c==1{print} c==2{exit}' "$file")

  local name_value
  name_value=$(extract_top_level_value "$frontmatter" "name")
  if [ -z "$name_value" ]; then
    echo "❌ $file: name フィールドが無い"
    errors=$((errors + 1))
  elif [ "$name_value" != "$expected_name" ]; then
    echo "❌ $file: name(\"$name_value\") がディレクトリ/ファイル名(\"$expected_name\")と一致しない"
    errors=$((errors + 1))
  fi

  local description_value
  description_value=$(extract_top_level_value "$frontmatter" "description")
  if [ -z "$description_value" ]; then
    echo "❌ $file: description フィールドが無い、または空"
    errors=$((errors + 1))
  else
    check_description_quoting "$description_value" "$file"
  fi
}

check_referenced_paths() {
  local file="$1"
  local skill_dir
  skill_dir="$(dirname "$file")"

  # 本文中での概念的なパスの言及まで拾うと過剰検出になる。実行時に Claude Code が実際に解決する${CLAUDE_SKILL_DIR}/ 起点の参照だけに絞る（それ以外は壊れてもスキルが機能不全にならないため対象外）`../` の直後にプラグイン名が入る形（他プラグイン同梱スクリプトの参照）も拾う。
  # 拾えないと、参照先をリネーム・移動したときに参照側だけ無言で腐る。
  local matches
  matches=$(grep -oE '\$\{CLAUDE_SKILL_DIR\}/(\.\./){0,3}([A-Za-z0-9_-]+/)?(references|templates|prompts|scripts|workflows)/[A-Za-z0-9_.-]+\.[A-Za-z0-9]+' "$file" | sed -E 's/^\$\{CLAUDE_SKILL_DIR\}\///' | sort -u)

  [ -z "$matches" ] && return

  local rel
  while IFS= read -r rel; do
    [ -z "$rel" ] && continue
    local resolved
    resolved="$(cd "$skill_dir" 2>/dev/null && cd "$(dirname "$rel")" 2>/dev/null && pwd)"
    if [ -z "$resolved" ] || [ ! -f "$resolved/$(basename "$rel")" ]; then
      echo "❌ $file: 本文が参照するファイルが存在しない: $rel"
      errors=$((errors + 1))
    fi
  done <<< "$matches"
}

check_agent_toolsearch() {
  # MCP ツールが遅延ロードの環境では、ToolSearch を持たない agent に MCP ツールが1つも渡らない。
  local file="$1"
  local tools
  tools=$(extract_top_level_value "$(awk '/^---$/{c++; next} c==1{print} c==2{exit}' "$file")" "tools")
  case "$tools" in
    *mcp__*)
      case "$tools" in
        *ToolSearch*) ;;
        *)
          echo "❌ $file: tools: に MCP ツールがあるのに ToolSearch が無い（MCP ツールが遅延ロードの環境では1つも渡らない）"
          errors=$((errors + 1))
          ;;
      esac
      ;;
  esac
}

check_mcp_tool_namespace() {
  # プラグイン同梱の .mcp.json で定義した MCP サーバーは実行時にplugin:<プラグイン名>:<サーバー名> という名前空間に変換され、ツール名もmcp__plugin_<プラグイン名>_<サーバー名>__<ツール名> になる。
  # agent の tools: や hook の matcher がプラグイン名を省いた生のサーバー名（mcp__<サーバー名>__*）のまま残っていると、実際の接続名と一致せず該当ツールが一切バインドされない。
  local plugin_dir="$1"
  local plugin_name
  plugin_name="$(basename "$plugin_dir")"
  local mcp_json="$plugin_dir/.mcp.json"
  [ -f "$mcp_json" ] || return
  command -v jq >/dev/null 2>&1 || return

  local server_names
  server_names=$(jq -r '.mcpServers // {} | keys[]' "$mcp_json" 2>/dev/null)
  [ -z "$server_names" ] && return

  local server
  while IFS= read -r server; do
    [ -z "$server" ] && continue
    local hit
    hit=$(grep -rEn "mcp__${server}(__|,|\"| )" "$plugin_dir" --include="*.md" --include="*.json" --include="*.sh" --exclude-dir=tests 2>/dev/null | grep -v "mcp__plugin_${plugin_name}_${server}__")
    if [ -n "$hit" ]; then
      echo "❌ ${plugin_dir}: MCP サーバー '${server}' がプラグイン名前空間プレフィックス無し（mcp__${server}__* 等）で参照されている。実際の接続名は mcp__plugin_${plugin_name}_${server}__* のはず:"
      echo "$hit" | sed 's/^/    /'
      errors=$((errors + 1))
    fi
  done <<< "$server_names"
}

check_hook_exec_permission() {
  # hooks.json は hook を "${CLAUDE_PLUGIN_ROOT}/hooks/<file>" の形で直接パス実行する。
  # 実行権限の無いファイルがコミットされていると実行時に /bin/sh: Permission denied になり、その hook はインストール以来一度も動かない。しかも記録だけを行う PostToolUse のhook は失敗しても作業が止まらないため、気付く機会が無い。
  # source されるだけのライブラリは hooks.json から参照されないため自然に対象外になる。
  local plugin_dir="$1"
  local hooks_json="$plugin_dir/hooks/hooks.json"
  [ -f "$hooks_json" ] || return

  local refs
  refs=$(grep -oE '\$\{CLAUDE_PLUGIN_ROOT\}/hooks/[A-Za-z0-9_.-]+' "$hooks_json" | sed -E 's|^\$\{CLAUDE_PLUGIN_ROOT\}/hooks/||' | sort -u)
  [ -z "$refs" ] && return

  local name
  while IFS= read -r name; do
    [ -z "$name" ] && continue
    local path="$plugin_dir/hooks/$name"
    if [ ! -f "$path" ]; then
      echo "❌ $hooks_json: 参照している hook が存在しない: hooks/$name"
      errors=$((errors + 1))
      continue
    fi
    if [ ! -x "$path" ]; then
      echo "❌ $path: hooks.json が直接パス実行しているのに実行権限が無い（実行時に Permission denied になり hook が一度も動かない）。git update-index --chmod=+x で 100755 にしろ"
      errors=$((errors + 1))
    fi
  done <<< "$refs"
}

check_gh_jq_flag() {
  # gh の --jq は既定で jq -r 相当の raw 出力（文字列をクォート無しで出す）になるため、jq と同じつもりで raw 出力フラグを付けた形で書くと`unknown command ".[].name" for "gh label list"` で必ず失敗する。スキル本文のコマンド例に混ざっていると、その手順を実行した瞬間にコケる。
  # 検索パターンは変数で組む（このファイル自身も検索対象に入るため、検査コードが自分をヒットさせないようにする）。
  local bad_flag="-r"
  local hits
  hits=$(grep -rn -- "--jq ${bad_flag}" plugins scripts 2>/dev/null)
  [ -z "$hits" ] && return

  echo "❌ gh の --jq に ${bad_flag} を付けている箇所がある（gh では unknown command で失敗する。${bad_flag} 無しで書け）:"
  echo "$hits" | sed 's/^/    /'
  errors=$((errors + 1))
}

check_versioned_model_id() {
  # 検索パターンは変数で組む（このファイル自身も検索対象に入るため）。
  local flag="--mod""el"
  local hits
  hits=$(grep -rnE -- "${flag}[\"', =]+claude-(opus|sonnet|haiku|fable)-[0-9]" plugins scripts 2>/dev/null)
  [ -z "$hits" ] && return

  echo "❌ ${flag} に版数付きのモデル ID を渡している箇所がある（新しい版が出ても取り残される。opus / sonnet / haiku の別名で書け）:"
  echo "$hits" | sed 's/^/    /'
  errors=$((errors + 1))
}

while IFS= read -r file; do
  [ -z "$file" ] && continue
  expected_name="$(basename "$(dirname "$file")")"
  check_frontmatter_file "$file" "$expected_name"
  check_referenced_paths "$file"
done <<< "$skill_files"

while IFS= read -r file; do
  [ -z "$file" ] && continue
  expected_name="$(basename "$file" .md)"
  check_frontmatter_file "$file" "$expected_name"
  check_agent_toolsearch "$file"
done <<< "$agent_files"

plugin_dirs=$(find plugins -mindepth 1 -maxdepth 1 -type d | sort)
while IFS= read -r pdir; do
  [ -z "$pdir" ] && continue
  check_mcp_tool_namespace "$pdir"
  check_hook_exec_permission "$pdir"
done <<< "$plugin_dirs"

check_gh_jq_flag
check_versioned_model_id

echo "---"
echo "検査対象: ${checked} ファイル / エラー: ${errors} 件"

if [ "$errors" -gt 0 ]; then
  exit 1
fi
exit 0
