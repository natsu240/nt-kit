import { appendFileSync, existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import type { Job, Setup } from '../../scripts/setup.ts'

export const OTEL_ENV_METADATA: Record<string, string> = {
  CLAUDE_CODE_ENABLE_TELEMETRY: '1',
  CLAUDE_CODE_ENHANCED_TELEMETRY_BETA: '1',
  OTEL_METRICS_EXPORTER: 'otlp',
  OTEL_LOGS_EXPORTER: 'otlp',
  OTEL_TRACES_EXPORTER: 'otlp',
  OTEL_EXPORTER_OTLP_ENDPOINT: 'http://localhost:4317',
  OTEL_EXPORTER_OTLP_PROTOCOL: 'grpc',
  OTEL_METRICS_INCLUDE_VERSION: 'true',
  OTEL_METRICS_INCLUDE_ENTRYPOINT: 'true',
  OTEL_METRICS_INCLUDE_REPOSITORY: '1',
}

// 詳細ログの API の生ボディは Elasticsearch に入れず、切り捨て無しでファイルに置く。
const otelEnvDetailed = (home: string): Record<string, string> => ({
  OTEL_LOG_USER_PROMPTS: '1',
  OTEL_LOG_ASSISTANT_RESPONSES: '1',
  OTEL_LOG_TOOL_DETAILS: '1',
  OTEL_LOG_TOOL_CONTENT: '1',
  OTEL_LOG_RAW_API_BODIES: `file:${home}/.claude/otel/api-bodies`,
  CLAUDE_CODE_OTEL_CONTENT_MAX_LENGTH: '262144',
})

function mergeSettingsEnv(s: Setup, env: Record<string, string>): void {
  const settings = `${s.home}/.claude/settings.json`
  if (!existsSync(settings)) writeFileSync(settings, '{}\n')
  const current = JSON.parse(readFileSync(settings, 'utf8')) as { env?: Record<string, string> }
  if (Object.entries(env).every(([key, value]) => current.env?.[key] === value)) return

  current.env = { ...current.env, ...env }
  writeFileSync(`${settings}.new`, `${JSON.stringify(current, null, 2)}\n`)
  renameSync(`${settings}.new`, settings)
  console.log('settings.json の env に OTel の設定を足した')
}

const ES = 'http://localhost:9200'

function curl(s: Setup, args: string[], input?: string): string {
  return s.run(['curl', '-s', ...args], { capture: true, check: false, input }).stdout
}

/** Elasticsearch が応答するまで、2分を上限に待つ。 */
function waitForElasticsearch(s: Setup): void {
  for (let i = 0; i < 24; i++) {
    if (s.run(['curl', '-s', '-o', '/dev/null', ES], { capture: true, check: false }).status === 0) return

    s.run(['sleep', '5'])
  }
}

function registerTemplates(s: Setup): void {
  const dir = `${s.home}/.claude/otel/elasticsearch`
  // data stream が作られる前に、組み込みテンプレートの拡張口（決まった名前の component template）へ日本語の区切りを登録する。
  for (const name of ['traces-otel@custom', 'metrics-otel@custom']) {
    curl(s, ['-X', 'PUT', `${ES}/_component_template/${name}`, '-H', 'Content-Type: application/json', '-d', `@${dir}/component-template.json`])
  }

  // component template の attributes は組み込みの定義を丸ごと置き換えるので、logs-otel@mappings の定義に Workflow の列を足して登録する。
  type Mapping = { component_templates: { component_template: { template: { mappings: { properties: { attributes: Record<string, unknown> } } } } }[] }
  const builtin = (JSON.parse(curl(s, [`${ES}/_component_template/logs-otel@mappings`])) as Mapping).component_templates[0].component_template.template.mappings.properties.attributes
  const base = JSON.parse(readFileSync(`${dir}/component-template.json`, 'utf8')) as Record<string, unknown>
  const extra = JSON.parse(readFileSync(`${dir}/logs-attributes.json`, 'utf8')) as Record<string, unknown>
  const merged = deepMerge(base, { template: { mappings: { properties: { attributes: deepMerge(builtin, extra) } } } })
  curl(s, ['-X', 'PUT', `${ES}/_component_template/logs-otel@custom`, '-H', 'Content-Type: application/json', '-d', '@-'], JSON.stringify(merged))
}

/** jq の * と同じく、object 同士は中まで重ね、それ以外は右を取る。 */
function deepMerge(left: unknown, right: unknown): unknown {
  const isObject = (v: unknown): v is Record<string, unknown> => v !== null && typeof v === 'object' && !Array.isArray(v)
  if (!isObject(left) || !isObject(right)) return right

  const out: Record<string, unknown> = { ...left }
  for (const [key, value] of Object.entries(right)) out[key] = key in out ? deepMerge(out[key], value) : value

  return out
}

function addShellPath(s: Setup): void {
  const rc = s.val('SHELL_RC').replace(/^~/, s.home)
  if (rc === '' || (existsSync(rc) && readFileSync(rc, 'utf8').includes('.claude/otel/bin'))) return

  appendFileSync(rc, '\n# OTel の記録に作業中のリポジトリ名（ワークツリーでも本体のフォルダ名）を載せる。\nexport PATH="$HOME/.claude/otel/bin:$PATH"\n')
  console.log(`${rc} の最後に PATH の行を足した`)
}

export default {
  description: 'OTel Collector・Elasticsearch・Grafana を立てて Claude Code のテレメトリを記録し、ログイン時に自動で起動する',
  files: [
    ['compose.yaml', '~/.claude/otel/compose.yaml', '644'],
    ['collector-config.yaml', '~/.claude/otel/collector-config.yaml', '644'],
    ['compose.sh', '~/.claude/otel/compose.sh', '755'],
    ['elasticsearch/Dockerfile', '~/.claude/otel/elasticsearch/Dockerfile', '644'],
    ['elasticsearch/component-template.json', '~/.claude/otel/elasticsearch/component-template.json', '644'],
    ['elasticsearch/logs-attributes.json', '~/.claude/otel/elasticsearch/logs-attributes.json', '644'],
    ['grafana/provisioning/datasources/elasticsearch.yaml', '~/.claude/otel/grafana/provisioning/datasources/elasticsearch.yaml', '644'],
    ['grafana/provisioning/dashboards/otel.yaml', '~/.claude/otel/grafana/provisioning/dashboards/otel.yaml', '644'],
    ['grafana/provisioning/dashboards/otel.json', '~/.claude/otel/grafana/provisioning/dashboards/otel.json', '644'],
    ['grafana/provisioning/dashboards/antigravity-otel.json', '~/.claude/otel/grafana/provisioning/dashboards/antigravity-otel.json', '644'],
    ['start-compose.sh', '~/.claude/otel/start-compose.sh', '755'],
    ['claude-otel-shim.sh', '~/.claude/otel/bin/claude', '755'],
  ],
  required: ['LEVEL'],
  defaults: { SHELL_RC: '' },
  launchdPlist: 'com.claude.otel-container-start.plist',
  systemdUnits: ['claude-otel-container-start.service'],
  postInstall: s => {
    mkdirSync(`${s.home}/.claude/otel/elasticsearch/data`, { recursive: true })
    mkdirSync(`${s.home}/.claude/otel/extra`, { recursive: true })
    if (s.dry) return

    s.run(['bash', `${s.home}/.claude/otel/compose.sh`, 'up', '-d'])
    waitForElasticsearch(s)
    registerTemplates(s)
    let env = OTEL_ENV_METADATA
    if (s.val('LEVEL') === 'detailed') {
      mkdirSync(`${s.home}/.claude/otel/api-bodies`, { recursive: true })
      env = { ...env, ...otelEnvDetailed(s.home) }
    }

    mergeSettingsEnv(s, env)
    addShellPath(s)
  },
  // Dockerfile を変えるとビルドに数分かかり、sync を呼ぶ mod の待ち時間を超えるので、切り離して走らせる。
  postSync: (s, changed) => {
    const otel = `${s.home}/.claude/otel`
    const recreate = changed.some(p => [`${otel}/compose.yaml`, `${otel}/compose.sh`, `${otel}/elasticsearch/Dockerfile`].includes(p))
    const collector = changed.some(p => p.startsWith(`${otel}/collector-`) && p.endsWith('.yaml'))
    const restart = changed.some(p => p.startsWith(`${otel}/grafana/`))
    const steps: string[] = []
    if (recreate) {
      console.log('otel: コンテナの作り直しを始めた（ログは ~/.claude/otel/sync-recreate.log）')
      steps.push('bash "$1" up -d --build --remove-orphans')
    } else if (collector) {
      // 写しは rename で差し替わり、ファイル単位の bind mount は再起動しても前の中身を指したままなので、作り直す。
      console.log('otel: Collector の作り直しを始めた（ログは ~/.claude/otel/sync-recreate.log）')
      steps.push('bash "$1" up -d --force-recreate otelcol')
    }

    // Grafana は data source の provisioning を起動時にしか読まず、ダッシュボードの変更も bind mount ではファイル監視に届かないことがあるので、再起動して読み直させる。
    if (restart) {
      console.log('otel: Grafana の再起動を始めた（ログは ~/.claude/otel/sync-recreate.log）')
      steps.push('bash "$1" restart grafana')
    }

    if (steps.length === 0 || s.dry) return

    s.detach(['bash', '-c', steps.join(' && '), '_', `${otel}/compose.sh`], `${otel}/sync-recreate.log`)
  },
  uninstall: s => {
    if (s.dry) return
    s.run(['bash', `${s.home}/.claude/otel/compose.sh`, 'down'], { capture: true, check: false, merge: true })
  },
} satisfies Job
