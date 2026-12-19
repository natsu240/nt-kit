// Antigravity の会話（user_prompt / assistant_response）・トークン消費（api_request と antigravity-usage）・利用枠（claude-rate-limits と antigravity-rate-limits）をローカルの Elasticsearch へ直接記録する。
// user_prompt / api_request・claude-rate-limits は Claude Code と同じ形で書き、Claude Code 用の集計・検索にそのまま載せる。
// OTel Collector を経由しないため、外部の監査パイプラインには流れない。
import { execFile, execFileSync, spawn } from 'node:child_process'
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs'
import { arch, homedir, platform, release, tmpdir } from 'node:os'
import { basename, dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { redact } from './redact.ts'

export const DEFAULT_ES_URL = 'http://127.0.0.1:9200'
export const LOG_INDEX = 'logs-generic.otel-default'
export const USAGE_INDEX = 'antigravity-usage'
export const RATE_LIMIT_INDEX = 'antigravity-rate-limits'
/** Claude Code の利用率と同じ索引・同じ形で書き、service で見分ける。 */
export const CLAUDE_RATE_LIMIT_INDEX = 'claude-rate-limits'
const CLAUDE_RATE_LIMIT_TEMPLATE_PATH = fileURLToPath(new URL('../../../hooks/statusline/rate-limits-index-template.json', import.meta.url))
export const RATE_LIMIT_THROTTLE_MS = 5 * 60_000
const FETCH_TIMEOUT_MS = 2_000
const AGY_TIMEOUT_MS = 30_000

export const USAGE_INDEX_TEMPLATE = {
  index_patterns: ['antigravity-usage*'],
  priority: 200,
  template: {
    settings: {
      number_of_shards: 1,
      number_of_replicas: 0,
    },
    mappings: {
      properties: {
        '@timestamp': { type: 'date' },
        project: { type: 'keyword' },
        session: {
          properties: {
            id: { type: 'keyword' },
          },
        },
        step_index: { type: 'integer' },
        model: { type: 'keyword' },
        input_tokens: { type: 'long' },
        output_tokens: { type: 'long' },
        cache_read_tokens: { type: 'long' },
      },
    },
  },
}

export const RATE_LIMIT_INDEX_TEMPLATE = {
  index_patterns: ['antigravity-rate-limits*'],
  priority: 200,
  template: {
    settings: {
      number_of_shards: 1,
      number_of_replicas: 0,
    },
    mappings: {
      properties: {
        '@timestamp': { type: 'date' },
        project: { type: 'keyword' },
        session: {
          properties: {
            id: { type: 'keyword' },
          },
        },
        model: { type: 'keyword' },
        five_hour: {
          properties: {
            used_percentage: { type: 'float' },
            resets_at: { type: 'date' },
          },
        },
        seven_day: {
          properties: {
            used_percentage: { type: 'float' },
            resets_at: { type: 'date' },
          },
        },
      },
    },
  },
}

export type OtelHookInput = {
  hookEventName?: string
  conversationId?: string
  workspacePaths?: string[]
  transcriptPath?: string
  artifactDirectoryPath?: string
  modelName?: string
  cwd?: string
}

export type RateLimitWindow = {
  used_percentage: number
  resets_at?: string
}

export type AgyRateLimits = {
  five_hour?: RateLimitWindow
  seven_day?: RateLimitWindow
}

export type RateLimitContext = {
  project: string
  sessionId: string
  model: string
  baseUrl: string
}

type State = {
  lastPromptStepIndex?: number
  lastRequestStepIndex?: number
  lastResponseStepIndex?: number
  lastUsageStepIndex?: number
}

type TranscriptLine = {
  step_index?: number
  type?: string
  source?: string
  created_at?: string
  model?: string
  content?: unknown
  input_tokens?: unknown
  output_tokens?: unknown
  cache_read_tokens?: unknown
}

type AgyBucket = { id?: unknown; name?: unknown; window?: unknown; remaining_fraction?: unknown; reset_time?: unknown }
type AgyGroup = { name?: unknown; buckets?: AgyBucket[] }
type AgyUsage = { command?: { data?: { groups?: AgyGroup[] } } }

function esBaseUrl(): string {
  return (process.env.NT_OTEL_ES_URL ?? DEFAULT_ES_URL).replace(/\/+$/, '')
}

function globalStateDir(): string {
  return process.env.NT_OTEL_STATE_DIR ?? join(homedir(), '.claude', 'state', 'nt-otel')
}

function rateLimitThrottleMs(): number {
  const raw = process.env.NT_OTEL_RATE_LIMIT_INTERVAL_MS
  if (raw !== undefined) {
    const parsed = Number(raw)
    if (Number.isFinite(parsed) && parsed >= 0) return parsed
  }
  return RATE_LIMIT_THROTTLE_MS
}

export function agyBins(): string[] {
  if (process.env.NT_OTEL_AGY) return [process.env.NT_OTEL_AGY]
  return [join(homedir(), '.local', 'share', 'agy', 'agy'), 'agy', join(homedir(), '.local', 'bin', 'agy')]
}

function stateFilePath(input: OtelHookInput): string {
  const safeId = (input.conversationId ?? 'unknown').replace(/[^a-zA-Z0-9_-]/g, '_')
  if (input.artifactDirectoryPath) {
    return join(input.artifactDirectoryPath, 'scratch', '.nt-otel-state.json')
  }
  return join(tmpdir(), `nt-otel-state-${safeId}.json`)
}

function readJsonFile<T>(path: string, fallback: T): T {
  try {
    if (!existsSync(path)) return fallback
    return JSON.parse(readFileSync(path, 'utf8')) as T
  } catch {
    return fallback
  }
}

function writeJsonFile(path: string, data: unknown): void {
  try {
    mkdirSync(dirname(path), { recursive: true })
    writeFileSync(path, JSON.stringify(data), 'utf8')
  } catch {
    // 状態の保存失敗でエージェント実行を止めない
  }
}

function readState(path: string): State {
  return readJsonFile<State>(path, {})
}

function writeState(path: string, state: State): void {
  writeJsonFile(path, state)
}

/** cwd または workspacePaths からプロジェクト名（ワークツリーでも本体 git リポジトリ名、git 外ならフォルダ名）を解決する。 */
export function resolveProject(cwd?: string, workspacePaths?: string[]): string {
  const candidates = [cwd, ...(workspacePaths ?? [])].filter((p): p is string => typeof p === 'string' && p.length > 0)
  const preferred = candidates.find(p => !p.includes('/chat-scratch/')) ?? candidates[0]
  if (!preferred) return 'unknown'
  try {
    const commonDir = execFileSync('git', ['-C', preferred, 'rev-parse', '--path-format=absolute', '--git-common-dir'], {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
      timeout: 1_000,
    }).trim()
    if (commonDir) {
      const repoDir = basename(commonDir) === '.git' ? dirname(commonDir) : commonDir
      const name = basename(repoDir)
      if (name) return name
    }
  } catch {
    // git 外ならそのままフォルダ名を使う
  }
  return basename(preferred) || 'unknown'
}

function osType(): string {
  const p = platform()
  return p === 'win32' ? 'windows' : p
}

export function buildDocument(params: {
  eventName: 'user_prompt' | 'assistant_response'
  timestamp: string
  sessionId: string
  model: string
  project: string
  text: string
  promptId?: string
}): Record<string, unknown> {
  const safeText = redact(params.text)
  const textAttr = params.eventName === 'user_prompt' ? { prompt: safeText, prompt_length: String(safeText.length) } : { response: safeText }
  return {
    '@timestamp': params.timestamp,
    event_name: params.eventName,
    resource: resourceAttributes(params.project),
    attributes: {
      'session.id': params.sessionId,
      model: params.model,
      query_source: 'repl_main_thread',
      ...(params.promptId ? { 'prompt.id': params.promptId } : {}),
      ...textAttr,
    },
  }
}

function resourceAttributes(project: string): Record<string, unknown> {
  return {
    attributes: {
      'service.name': 'antigravity',
      'host.arch': arch(),
      'os.type': osType(),
      'os.version': release(),
      project,
    },
  }
}

/** Claude Code の api_request と同じ属性名でトークン消費を書く。Antigravity から単価が取れないので cost_usd は書かない。 */
export function buildApiRequestDocument(params: {
  timestamp: string
  sessionId: string
  model: string
  project: string
  promptId?: string
  inputTokens: number
  outputTokens: number
  cacheReadTokens: number
}): Record<string, unknown> {
  return {
    '@timestamp': params.timestamp,
    event_name: 'api_request',
    resource: resourceAttributes(params.project),
    attributes: {
      'session.id': params.sessionId,
      model: params.model,
      query_source: 'repl_main_thread',
      ...(params.promptId ? { 'prompt.id': params.promptId } : {}),
      input_tokens: params.inputTokens,
      output_tokens: params.outputTokens,
      cache_read_tokens: params.cacheReadTokens,
    },
  }
}

export function buildUsageDocument(params: {
  timestamp: string
  sessionId: string
  stepIndex: number
  model: string
  project: string
  inputTokens: number
  outputTokens: number
  cacheReadTokens: number
}): Record<string, unknown> {
  return {
    '@timestamp': params.timestamp,
    project: params.project,
    'session.id': params.sessionId,
    step_index: params.stepIndex,
    model: params.model,
    input_tokens: params.inputTokens,
    output_tokens: params.outputTokens,
    cache_read_tokens: params.cacheReadTokens,
  }
}

export function buildRateLimitDocument(params: {
  timestamp: string
  sessionId: string
  model: string
  project: string
  limits: AgyRateLimits
}): Record<string, unknown> {
  return {
    '@timestamp': params.timestamp,
    project: params.project,
    'session.id': params.sessionId,
    model: params.model,
    ...(params.limits.five_hour ? { five_hour: params.limits.five_hour } : {}),
    ...(params.limits.seven_day ? { seven_day: params.limits.seven_day } : {}),
  }
}

const epochSeconds = (iso?: string) => {
  const ms = iso === undefined ? Number.NaN : Date.parse(iso)
  return Number.isFinite(ms) ? Math.floor(ms / 1000) : undefined
}
const claudeWindow = (w: RateLimitWindow) => {
  const resetsAt = epochSeconds(w.resets_at)
  return { used_percentage: w.used_percentage, ...(resetsAt === undefined ? {} : { resets_at: resetsAt }) }
}

/** claude-rate-limits の形（session_id、resets_at は epoch 秒）で書く。service が無い文書は Claude Code のもの。 */
export function buildClaudeRateLimitDocument(params: {
  timestamp: string
  sessionId: string
  model: string
  project: string
  limits: AgyRateLimits
}): Record<string, unknown> {
  return {
    '@timestamp': params.timestamp,
    project: params.project,
    session_id: params.sessionId,
    model: params.model,
    service: 'antigravity',
    ...(params.limits.five_hour ? { five_hour: claudeWindow(params.limits.five_hour) } : {}),
    ...(params.limits.seven_day ? { seven_day: claudeWindow(params.limits.seven_day) } : {}),
  }
}

/** claude-rate-limits のテンプレートを置き、テンプレートより前に作られた索引にも service の型を足す。 */
async function ensureClaudeRateLimitIndex(baseUrl: string): Promise<void> {
  try {
    await ensureIndexTemplate(CLAUDE_RATE_LIMIT_INDEX, JSON.parse(readFileSync(CLAUDE_RATE_LIMIT_TEMPLATE_PATH, 'utf8')) as Record<string, unknown>, baseUrl)
  } catch {
    // テンプレートが読めなくても記録は続ける
  }
  const cachePath = join(globalStateDir(), 'templates.json')
  const key = `${baseUrl}|${CLAUDE_RATE_LIMIT_INDEX}|service`
  const cache = readJsonFile<Record<string, boolean>>(cachePath, {})
  if (cache[key]) return
  try {
    const res = await fetch(`${baseUrl}/${CLAUDE_RATE_LIMIT_INDEX}/_mapping`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ properties: { service: { type: 'keyword' } } }),
      signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
    })
    // 404 は索引がまだ無いとき。作られるときにテンプレートで型が付く
    if (res.ok || res.status === 404) writeJsonFile(cachePath, { ...readJsonFile<Record<string, boolean>>(cachePath, {}), [key]: true })
  } catch {
    // 型を足せなくても記録は続ける
  }
}

async function ensureIndexTemplate(indexName: string, template: Record<string, unknown>, baseUrl: string): Promise<void> {
  const cachePath = join(globalStateDir(), 'templates.json')
  const key = `${baseUrl}|${indexName}`
  const cache = readJsonFile<Record<string, boolean>>(cachePath, {})
  if (cache[key]) return

  const url = `${baseUrl}/_index_template/${encodeURIComponent(indexName)}`
  try {
    const probe = await fetch(url, { method: 'GET', signal: AbortSignal.timeout(FETCH_TIMEOUT_MS) })
    if (probe.status === 200) {
      writeJsonFile(cachePath, { ...cache, [key]: true })
      return
    }
    if (probe.status !== 404) return
    const put = await fetch(url, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(template),
      signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
    })
    if (put.ok) {
      writeJsonFile(cachePath, { ...cache, [key]: true })
    }
  } catch {
    // テンプレート確認失敗でエージェント実行を止めない
  }
}

async function postDocument(doc: Record<string, unknown>, baseUrl: string, indexName = LOG_INDEX): Promise<boolean> {
  try {
    const res = await fetch(`${baseUrl}/${indexName}/_doc`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(doc),
      signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
    })
    return res.ok
  } catch {
    return false
  }
}

async function putDocument(doc: Record<string, unknown>, baseUrl: string, indexName: string, docId: string): Promise<boolean> {
  try {
    const res = await fetch(`${baseUrl}/${indexName}/_doc/${encodeURIComponent(docId)}`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(doc),
      signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
    })
    return res.ok
  } catch {
    return false
  }
}

/** データストリームへ決まった ID で書く。データストリームは _create しか受け付けず、同じ ID が既にあれば 409 を返すので、それも書けた扱いにする。 */
async function createDocument(doc: Record<string, unknown>, baseUrl: string, indexName: string, docId: string): Promise<boolean> {
  try {
    const res = await fetch(`${baseUrl}/${indexName}/_create/${encodeURIComponent(docId)}`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(doc),
      signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
    })
    return res.ok || res.status === 409
  } catch {
    return false
  }
}

const isTokenCount = (v: unknown): v is number => typeof v === 'number' && Number.isFinite(v) && v >= 0

/** transcript.jsonl は長い本文を切り詰めるので、隣に transcript_full.jsonl があればそちらを読む。 */
export function fullTranscriptPath(transcriptPath: string): string {
  if (basename(transcriptPath) !== 'transcript.jsonl') return transcriptPath
  const full = join(dirname(transcriptPath), 'transcript_full.jsonl')
  return existsSync(full) ? full : transcriptPath
}

function readTranscript(transcriptPath: string): TranscriptLine[] {
  if (!transcriptPath) return []
  const path = fullTranscriptPath(transcriptPath)
  if (!existsSync(path)) return []
  const entries: TranscriptLine[] = []
  for (const line of readFileSync(path, 'utf8').split('\n')) {
    if (!line.trim()) continue
    try {
      entries.push(JSON.parse(line) as TranscriptLine)
    } catch {
      // 書きかけの行は次回読む
    }
  }
  return entries
}

/** USER_INPUT の本文から <USER_REQUEST> の中身（Antigravity が hook に lastUserInput として渡すのと同じ文字列）を取り出す。 */
export function userRequestText(content: string): string {
  const match = /<USER_REQUEST>([\s\S]*?)<\/USER_REQUEST>/.exec(content)
  return (match ? match[1] : content).trim()
}

export const promptIdOf = (sessionId: string, stepIndex: number) => `${sessionId}:${stepIndex}`

export type TranscriptPrompt = { stepIndex: number; promptId: string; text: string; timestamp: string }
export type TranscriptRequest = {
  stepIndex: number
  promptId?: string
  model?: string
  timestamp: string
  inputTokens: number
  outputTokens: number
  cacheReadTokens: number
}

/** transcript から全発言（作業中に届いたものを含む）と全 PLANNER_RESPONSE のトークン消費を取り出し、各消費を直前の発言の prompt.id につなぐ。 */
export function extractTurns(transcriptPath: string, sessionId: string): { prompts: TranscriptPrompt[]; requests: TranscriptRequest[] } {
  const prompts: TranscriptPrompt[] = []
  const requests: TranscriptRequest[] = []
  let promptId: string | undefined
  for (const entry of readTranscript(transcriptPath)) {
    if (typeof entry.step_index !== 'number') continue
    const timestamp = typeof entry.created_at === 'string' && entry.created_at ? entry.created_at : new Date().toISOString()
    if (entry.type === 'USER_INPUT') {
      promptId = promptIdOf(sessionId, entry.step_index)
      const text = typeof entry.content === 'string' ? userRequestText(entry.content) : ''
      if (text) prompts.push({ stepIndex: entry.step_index, promptId, text, timestamp })
      continue
    }
    if (entry.type !== 'PLANNER_RESPONSE') continue
    if (!isTokenCount(entry.input_tokens) && !isTokenCount(entry.output_tokens) && !isTokenCount(entry.cache_read_tokens)) continue
    requests.push({
      stepIndex: entry.step_index,
      promptId,
      model: typeof entry.model === 'string' ? entry.model : undefined,
      timestamp,
      inputTokens: isTokenCount(entry.input_tokens) ? entry.input_tokens : 0,
      outputTokens: isTokenCount(entry.output_tokens) ? entry.output_tokens : 0,
      cacheReadTokens: isTokenCount(entry.cache_read_tokens) ? entry.cache_read_tokens : 0,
    })
  }
  return { prompts, requests }
}

/** 発言と api_request を session:step_index の ID で logs-generic.otel-default へ書く。書けた最後の step_index を返す。 */
export async function sendTurns(
  turns: { prompts: TranscriptPrompt[]; requests: TranscriptRequest[] },
  ctx: { sessionId: string; project: string; model: string; baseUrl: string; afterPromptStep: number; afterRequestStep: number },
): Promise<{ lastPromptStep: number; lastRequestStep: number; written: number }> {
  let lastPromptStep = ctx.afterPromptStep
  let lastRequestStep = ctx.afterRequestStep
  let written = 0
  for (const p of turns.prompts) {
    if (p.stepIndex <= ctx.afterPromptStep) continue
    const doc = buildDocument({ eventName: 'user_prompt', timestamp: p.timestamp, sessionId: ctx.sessionId, model: ctx.model, project: ctx.project, text: p.text, promptId: p.promptId })
    if (!(await createDocument(doc, ctx.baseUrl, LOG_INDEX, promptIdOf(ctx.sessionId, p.stepIndex)))) break
    lastPromptStep = p.stepIndex
    written++
  }
  let model = ctx.model
  for (const r of turns.requests) {
    if (r.model) model = r.model
    if (r.stepIndex <= ctx.afterRequestStep) continue
    const doc = buildApiRequestDocument({
      timestamp: r.timestamp,
      sessionId: ctx.sessionId,
      model,
      project: ctx.project,
      promptId: r.promptId,
      inputTokens: r.inputTokens,
      outputTokens: r.outputTokens,
      cacheReadTokens: r.cacheReadTokens,
    })
    if (!(await createDocument(doc, ctx.baseUrl, LOG_INDEX, promptIdOf(ctx.sessionId, r.stepIndex)))) break
    lastRequestStep = r.stepIndex
    written++
  }
  return { lastPromptStep, lastRequestStep, written }
}

/** transcript.jsonl から未送信の PLANNER_RESPONSE（テキスト返答）を取り出す。 */
export function extractNewResponses(transcriptPath: string, afterStepIndex: number): Array<{ stepIndex: number; text: string; model?: string; timestamp: string }> {
  const results: Array<{ stepIndex: number; text: string; model?: string; timestamp: string }> = []
  for (const entry of readTranscript(transcriptPath)) {
    if (entry.type !== 'PLANNER_RESPONSE') continue
    if (typeof entry.step_index !== 'number' || entry.step_index <= afterStepIndex) continue
    if (typeof entry.content !== 'string' || entry.content.trim() === '') continue
    results.push({
      stepIndex: entry.step_index,
      text: entry.content,
      model: typeof entry.model === 'string' ? entry.model : undefined,
      timestamp: typeof entry.created_at === 'string' && entry.created_at ? entry.created_at : new Date().toISOString(),
    })
  }
  return results
}

/** transcript.jsonl から未送信の全 PLANNER_RESPONSE（ツール呼び出しターン含む）のトークン消費を取り出す。 */
export function extractNewUsages(
  transcriptPath: string,
  afterStepIndex: number,
): Array<{
  stepIndex: number
  model?: string
  timestamp: string
  inputTokens: number
  outputTokens: number
  cacheReadTokens: number
}> {
  const results: Array<{
    stepIndex: number
    model?: string
    timestamp: string
    inputTokens: number
    outputTokens: number
    cacheReadTokens: number
  }> = []
  for (const entry of readTranscript(transcriptPath)) {
    if (entry.type !== 'PLANNER_RESPONSE') continue
    if (typeof entry.step_index !== 'number' || entry.step_index <= afterStepIndex) continue
    const hasTokens = isTokenCount(entry.input_tokens) || isTokenCount(entry.output_tokens) || isTokenCount(entry.cache_read_tokens)
    if (!hasTokens) continue
    results.push({
      stepIndex: entry.step_index,
      model: typeof entry.model === 'string' ? entry.model : undefined,
      timestamp: typeof entry.created_at === 'string' && entry.created_at ? entry.created_at : new Date().toISOString(),
      inputTokens: isTokenCount(entry.input_tokens) ? entry.input_tokens : 0,
      outputTokens: isTokenCount(entry.output_tokens) ? entry.output_tokens : 0,
      cacheReadTokens: isTokenCount(entry.cache_read_tokens) ? entry.cache_read_tokens : 0,
    })
  }
  return results
}

const isGeminiGroup = (group: AgyGroup) =>
  (typeof group.name === 'string' && group.name.startsWith('Gemini')) ||
  (group.buckets ?? []).some(b => typeof b.id === 'string' && b.id.startsWith('gemini-'))

/** `agy usage --json` の出力から Gemini の 5時間枠・7日枠の使用率 % とリセット時刻を取り出す。 */
export function parseAgyRateLimits(stdout: string): AgyRateLimits | undefined {
  let groups: AgyGroup[] | undefined
  try {
    groups = (JSON.parse(stdout) as AgyUsage).command?.data?.groups
  } catch {
    return undefined
  }
  if (!Array.isArray(groups)) return undefined

  let fiveHour: RateLimitWindow | undefined
  let sevenDay: RateLimitWindow | undefined
  for (const group of groups.filter(isGeminiGroup)) {
    for (const bucket of group.buckets ?? []) {
      if (typeof bucket.remaining_fraction !== 'number' || !Number.isFinite(bucket.remaining_fraction)) continue
      const usedPct = Math.round(Math.min(100, Math.max(0, (1 - bucket.remaining_fraction) * 100)) * 100) / 100
      const parsedReset = typeof bucket.reset_time === 'string' ? Date.parse(bucket.reset_time) : Number.NaN
      const win: RateLimitWindow = {
        used_percentage: usedPct,
        ...(Number.isFinite(parsedReset) ? { resets_at: new Date(parsedReset).toISOString() } : {}),
      }
      if (bucket.window === '5h') fiveHour = win
      else if (bucket.window === 'weekly') sevenDay = win
    }
  }
  if (!fiveHour && !sevenDay) return undefined
  return {
    ...(fiveHour ? { five_hour: fiveHour } : {}),
    ...(sevenDay ? { seven_day: sevenDay } : {}),
  }
}

function runBin(bin: string, args: readonly string[], timeout: number): Promise<string | undefined> {
  return new Promise(resolve => execFile(bin, args, { timeout, encoding: 'utf8' }, (error, stdout) => resolve(error ? undefined : stdout)))
}

async function runFirst(bins: readonly string[], args: readonly string[], timeout: number): Promise<string | undefined> {
  for (const bin of bins) {
    const stdout = await runBin(bin, args, timeout)
    if (stdout !== undefined) return stdout
  }
  return undefined
}

/** 前回取得から throttleMs 以上経っていれば true を返し、タイムスタンプを更新する。 */
export function claimRateLimitSlot(stateDir: string, nowMs = Date.now(), throttleMs = rateLimitThrottleMs()): boolean {
  const path = join(stateDir, 'antigravity-rate-limits-last.json')
  const prev = readJsonFile<{ lastTriggeredAt?: number }>(path, {})
  if (typeof prev.lastTriggeredAt === 'number' && nowMs - prev.lastTriggeredAt < throttleMs) {
    return false
  }
  writeJsonFile(path, { lastTriggeredAt: nowMs })
  return true
}

/** `agy usage --json` を実行し、Gemini の利用枠を `antigravity-rate-limits` へ記録する。 */
export async function collectAndRecordRateLimits(ctx: RateLimitContext): Promise<boolean> {
  const stdout = await runFirst(agyBins(), ['usage', '--json'], AGY_TIMEOUT_MS)
  if (stdout === undefined) return false
  const limits = parseAgyRateLimits(stdout)
  if (!limits) return false

  await ensureIndexTemplate(RATE_LIMIT_INDEX, RATE_LIMIT_INDEX_TEMPLATE, ctx.baseUrl)
  await ensureClaudeRateLimitIndex(ctx.baseUrl)
  const params = { timestamp: new Date().toISOString(), sessionId: ctx.sessionId, model: ctx.model, project: ctx.project, limits }
  const [own, shared] = await Promise.all([
    postDocument(buildRateLimitDocument(params), ctx.baseUrl, RATE_LIMIT_INDEX),
    postDocument(buildClaudeRateLimitDocument(params), ctx.baseUrl, CLAUDE_RATE_LIMIT_INDEX),
  ])
  return own && shared
}

/** エージェントを待たせないよう、利用枠の取得・記録をデタッチされた子プロセスで起動する。 */
function triggerRateLimitsBackground(ctx: RateLimitContext): void {
  if (process.env.NT_OTEL_DISABLE_RATE_LIMITS === '1') return
  if (!claimRateLimitSlot(globalStateDir())) return

  try {
    const hookScript = fileURLToPath(new URL('./otel-hook.ts', import.meta.url))
    const child = spawn(process.execPath, [hookScript, '--rate-limits', JSON.stringify(ctx)], {
      detached: true,
      stdio: 'ignore',
      env: process.env,
    })
    child.unref()
  } catch {
    // 非同期起動失敗でエージェント実行を止めない
  }
}

export async function handleOtelHook(input: OtelHookInput, baseUrl = esBaseUrl()): Promise<void> {
  if (process.env.NT_OTEL_DISABLE === '1') return
  const sessionId = input.conversationId
  if (!sessionId) return

  const statePath = stateFilePath(input)
  let state = readState(statePath)
  const project = resolveProject(input.cwd, input.workspacePaths)

  if (input.hookEventName !== 'PreInvocation' && input.hookEventName !== 'Stop') return

  // 発言（作業中に届いたものを含む）と api_request を transcript から送る。PreInvocation の時点で transcript に無い分は Stop で送る。
  if (input.transcriptPath) {
    const afterPromptStep = state.lastPromptStepIndex ?? -1
    const afterRequestStep = state.lastRequestStepIndex ?? -1
    const sent = await sendTurns(extractTurns(input.transcriptPath, sessionId), {
      sessionId,
      project,
      model: input.modelName ?? 'unknown',
      baseUrl,
      afterPromptStep,
      afterRequestStep,
    })
    if (sent.lastPromptStep > afterPromptStep || sent.lastRequestStep > afterRequestStep) {
      state = { ...state, lastPromptStepIndex: sent.lastPromptStep, lastRequestStepIndex: sent.lastRequestStep }
      writeState(statePath, state)
    }
  }

  if (input.hookEventName === 'Stop') {
    let latestModel = input.modelName ?? 'unknown'

    if (input.transcriptPath) {
      // 1) 会話ログ（assistant_response）を logs-generic.otel-default へ送信
      const afterResponseStep = state.lastResponseStepIndex ?? -1
      const responses = extractNewResponses(input.transcriptPath, afterResponseStep)
      let lastResponseSent = afterResponseStep
      for (const r of responses) {
        if (r.model) latestModel = r.model
        const doc = buildDocument({
          eventName: 'assistant_response',
          timestamp: r.timestamp,
          sessionId,
          model: r.model ?? latestModel,
          project,
          text: r.text,
        })
        if (await postDocument(doc, baseUrl, LOG_INDEX)) {
          lastResponseSent = r.stepIndex
        } else {
          break
        }
      }
      if (lastResponseSent > afterResponseStep) {
        state = { ...state, lastResponseStepIndex: lastResponseSent }
        writeState(statePath, state)
      }

      // 2) 全 PLANNER_RESPONSE（ツール呼び出しターン含む）のトークン消費を antigravity-usage へ重複なく送信
      const afterUsageStep = state.lastUsageStepIndex ?? -1
      const usages = extractNewUsages(input.transcriptPath, afterUsageStep)
      if (usages.length > 0) {
        await ensureIndexTemplate(USAGE_INDEX, USAGE_INDEX_TEMPLATE, baseUrl)
        let lastUsageSent = afterUsageStep
        for (const u of usages) {
          if (u.model) latestModel = u.model
          const doc = buildUsageDocument({
            timestamp: u.timestamp,
            sessionId,
            stepIndex: u.stepIndex,
            model: u.model ?? latestModel,
            project,
            inputTokens: u.inputTokens,
            outputTokens: u.outputTokens,
            cacheReadTokens: u.cacheReadTokens,
          })
          const docId = `${sessionId}:${u.stepIndex}`
          if (await putDocument(doc, baseUrl, USAGE_INDEX, docId)) {
            lastUsageSent = u.stepIndex
          } else {
            break
          }
        }
        if (lastUsageSent > afterUsageStep) {
          state = { ...state, lastUsageStepIndex: lastUsageSent }
          writeState(statePath, state)
        }
      }
    }

    // 3) Gemini の 5時間枠・7日枠の使用率 % を最低5分間隔で非同期記録（エージェントを待たせない）
    triggerRateLimitsBackground({ project, sessionId, model: latestModel, baseUrl })
  }
}

async function esJson(baseUrl: string, path: string, body?: unknown, method = 'POST'): Promise<Record<string, unknown> | undefined> {
  try {
    const res = await fetch(`${baseUrl}${path}`, {
      method,
      headers: { 'Content-Type': 'application/json' },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      signal: AbortSignal.timeout(30_000),
    })
    return res.ok ? ((await res.json()) as Record<string, unknown>) : undefined
  } catch {
    return undefined
  }
}

type Hit = { _id: string; _index: string; _source?: Record<string, any> }
const hitsOf = (r: Record<string, unknown> | undefined): Hit[] => ((r?.hits as { hits?: Hit[] } | undefined)?.hits ?? [])

/** 文字列の属性は背後のインデックスにより text（.keyword 付き）と keyword が混ざるので両方で当てる。 */
const keywordOrText = (field: string, value: string) => ({
  bool: { should: [{ term: { [`${field}.keyword`]: value } }, { term: { [field]: value } }], minimum_should_match: 1 },
})
const sessionFilter = (sessionId: string) => keywordOrText('attributes.session.id', sessionId)

export function defaultBackfillRoots(): string[] {
  const roots = [join(homedir(), '.gemini', 'antigravity-cli', 'brain')]
  const orca = join(homedir(), 'Library', 'Application Support', 'orca', 'agy-sessions')
  try {
    for (const d of readdirSync(orca)) roots.push(join(orca, d, 'brain'))
  } catch {
    // Orca が無い環境
  }
  return roots
}

/**
 * 過去の transcript から、抜けた user_prompt と api_request を決まった ID で埋め戻す。
 * 同じ発言を prompt.id 無しで送った古い user_prompt は、埋め戻した文書と本文が一致するものだけ消す。
 * antigravity-rate-limits の記録も claude-rate-limits へ写す。
 */
export async function backfill(roots: string[], baseUrl = esBaseUrl()): Promise<{ sessions: number; written: number; replaced: number; rateLimits: number }> {
  let rateLimits = 0
  let sessions = 0
  let written = 0
  let replaced = 0
  for (const root of roots) {
    let dirs: string[] = []
    try {
      dirs = readdirSync(root)
    } catch {
      continue
    }
    for (const sessionId of dirs) {
      const logs = join(root, sessionId, '.system_generated', 'logs')
      const transcript = join(logs, 'transcript.jsonl')
      if (!existsSync(transcript) && !existsSync(join(logs, 'transcript_full.jsonl'))) continue
      const turns = extractTurns(existsSync(transcript) ? transcript : join(logs, 'transcript_full.jsonl'), sessionId)
      if (turns.prompts.length === 0 && turns.requests.length === 0) continue
      sessions++

      const known = await esJson(baseUrl, `/${LOG_INDEX}/_search`, {
        size: 1,
        _source: ['resource.attributes.project', 'attributes.model'],
        query: { bool: { filter: [sessionFilter(sessionId), { exists: { field: 'resource.attributes.project' } }] } },
      })
      const usage = hitsOf(known).length === 0 ? await esJson(baseUrl, `/${USAGE_INDEX}/_search`, { size: 1, query: { term: { 'session.id': sessionId } } }) : undefined
      const project = String(hitsOf(known)[0]?._source?.resource?.attributes?.project ?? hitsOf(usage)[0]?._source?.project ?? 'unknown')

      const ids = [...turns.prompts, ...turns.requests].map(t => promptIdOf(sessionId, t.stepIndex))
      const existing = new Set(hitsOf(await esJson(baseUrl, `/${LOG_INDEX}/_search`, { size: ids.length, _source: false, query: { ids: { values: ids } } })).map(h => h._id))
      const missing = {
        prompts: turns.prompts.filter(p => !existing.has(promptIdOf(sessionId, p.stepIndex))),
        requests: turns.requests.filter(r => !existing.has(promptIdOf(sessionId, r.stepIndex))),
      }
      const model = turns.requests.find(r => r.model)?.model ?? 'unknown'
      written += (await sendTurns(missing, { sessionId, project, model, baseUrl, afterPromptStep: -1, afterRequestStep: -1 })).written

      // hook が受け取る本文は transcript と違い、ゼロ幅スペースが挟まることがあるので除いて比べる
      const sameText = (text: string) => text.replace(/\u200b/g, '')
      const texts = new Set(turns.prompts.map(p => sameText(redact(p.text))))
      const old = await esJson(baseUrl, `/${LOG_INDEX}/_search`, {
        size: 1000,
        _source: ['attributes.prompt'],
        query: {
          bool: {
            filter: [sessionFilter(sessionId), { term: { event_name: 'user_prompt' } }, keywordOrText('resource.attributes.service.name', 'antigravity')],
            must_not: [{ exists: { field: 'attributes.prompt.id' } }],
          },
        },
      })
      for (const hit of hitsOf(old)) {
        if (!texts.has(sameText(String(hit._source?.attributes?.prompt ?? '')))) continue
        if (await esJson(baseUrl, `/${hit._index}/_doc/${encodeURIComponent(hit._id)}`, undefined, 'DELETE')) replaced++
      }
    }
  }
  rateLimits += await backfillRateLimits(baseUrl)
  return { sessions, written, replaced, rateLimits }
}

/** antigravity-rate-limits の記録を claude-rate-limits へ、元の文書 ID で写す。既にあれば飛ばす。 */
async function backfillRateLimits(baseUrl: string): Promise<number> {
  await ensureClaudeRateLimitIndex(baseUrl)
  let copied = 0
  let after: unknown[] | undefined
  for (;;) {
    const page = hitsOf(
      await esJson(baseUrl, `/${RATE_LIMIT_INDEX}/_search`, { size: 1000, sort: [{ '@timestamp': 'asc' }, { _doc: 'asc' }], ...(after ? { search_after: after } : {}) }),
    ) as Array<Hit & { sort?: unknown[] }>
    if (page.length === 0) break
    for (const hit of page) {
      const src = hit._source ?? {}
      const doc = buildClaudeRateLimitDocument({
        timestamp: String(src['@timestamp']),
        sessionId: String(src['session.id'] ?? src.session?.id ?? ''),
        model: String(src.model ?? 'unknown'),
        project: String(src.project ?? 'unknown'),
        limits: { ...(src.five_hour ? { five_hour: src.five_hour } : {}), ...(src.seven_day ? { seven_day: src.seven_day } : {}) },
      })
      if (await createDocument(doc, baseUrl, CLAUDE_RATE_LIMIT_INDEX, `antigravity:${hit._id}`)) copied++
    }
    after = page[page.length - 1].sort
  }
  return copied
}

export async function mainRateLimits(rawContext?: string): Promise<void> {
  try {
    if (!rawContext) return
    const ctx = JSON.parse(rawContext) as RateLimitContext
    if (!ctx.baseUrl || !ctx.sessionId) return
    await collectAndRecordRateLimits(ctx)
  } catch {
    // バックグラウンド記録の失敗は無視
  }
}

export async function main(): Promise<void> {
  if (process.argv[2] === '--rate-limits') {
    await mainRateLimits(process.argv[3])
    return
  }
  if (process.argv[2] === '--backfill') {
    const roots = process.argv.slice(3)
    process.stdout.write(`${JSON.stringify(await backfill(roots.length > 0 ? roots : defaultBackfillRoots()))}\n`)
    return
  }
  try {
    const chunks: Buffer[] = []
    for await (const chunk of process.stdin) chunks.push(chunk as Buffer)
    const raw = Buffer.concat(chunks).toString('utf8').trim()
    if (raw) {
      const input = JSON.parse(raw) as OtelHookInput
      await handleOtelHook(input)
    }
  } catch {
    // ログ送信の失敗でエージェントの動作を止めない
  }
  process.stdout.write('{}')
}
