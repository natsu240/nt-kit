// 改行区切りの JSON-RPC で話す MCP の stdio サーバーと、子プロセスの stdio サーバーを呼ぶクライアント。依存を入れずに動かすため、検索に要る口だけを持つ。
import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process'
import { createInterface } from 'node:readline'

type Json = Record<string, unknown>

export type Tool = { name: string; description: string; inputSchema: Json; call: (args: Json) => Promise<string> }

const PROTOCOLS = ['2025-06-18', '2025-03-26', '2024-11-05']

/** 1件の要求への答え。通知（id が無い）なら undefined。 */
export async function handle(message: Json, info: { name: string; version: string }, tools: readonly Tool[]): Promise<Json | undefined> {
  const { id, method } = message
  if (id === undefined || id === null) return undefined

  const params = (message.params ?? {}) as Json
  const ok = (result: Json): Json => ({ jsonrpc: '2.0', id, result })
  if (method === 'initialize') {
    const asked = String(params.protocolVersion ?? '')

    return ok({ protocolVersion: PROTOCOLS.includes(asked) ? asked : PROTOCOLS[0], capabilities: { tools: {} }, serverInfo: info })
  }
  if (method === 'ping') return ok({})
  if (method === 'tools/list') return ok({ tools: tools.map(t => ({ name: t.name, description: t.description, inputSchema: t.inputSchema })) })
  if (method !== 'tools/call') return { jsonrpc: '2.0', id, error: { code: -32601, message: `${String(method)} は扱わない` } }

  const tool = tools.find(t => t.name === params.name)
  if (tool === undefined) return { jsonrpc: '2.0', id, error: { code: -32602, message: `ツール ${String(params.name)} は無い` } }

  try {
    return ok({ content: [{ type: 'text', text: await tool.call((params.arguments ?? {}) as Json) }] })
  } catch (error) {
    return ok({ content: [{ type: 'text', text: String(error instanceof Error ? error.message : error) }], isError: true })
  }
}

/** 標準入出力で MCP サーバーとして動く。 */
export function serve(info: { name: string; version: string }, tools: readonly Tool[]): void {
  const lines = createInterface({ input: process.stdin })
  const inFlight = new Set<Promise<void>>()
  lines.on('line', line => {
    if (line.trim() === '') return

    let message: Json
    try {
      message = JSON.parse(line) as Json
    } catch {
      process.stdout.write(`${JSON.stringify({ jsonrpc: '2.0', id: null, error: { code: -32700, message: 'JSON として読めない' } })}\n`)

      return
    }
    const done = handle(message, info, tools).then(reply => {
      if (reply !== undefined) process.stdout.write(`${JSON.stringify(reply)}\n`)
    })
    inFlight.add(done)
    void done.finally(() => inFlight.delete(done))
  })
  lines.on('close', () => void Promise.allSettled([...inFlight]).then(() => process.exit(0)))
}

type Waiter = { resolve: (v: Json) => void; reject: (e: Error) => void }

/** 子プロセスの MCP サーバー。最初に呼んだときに起こし、以後は同じプロセスを使い回す。 */
export class StdioClient {
  private child: ChildProcessWithoutNullStreams | undefined
  private ready: Promise<void> | undefined
  private nextId = 1
  private readonly pending = new Map<number, Waiter>()
  private stderr = ''
  private readonly argv: readonly string[]
  private readonly startTimeoutMs: number

  constructor(argv: readonly string[], startTimeoutMs = 90_000) {
    this.argv = argv
    this.startTimeoutMs = startTimeoutMs
  }

  private send(message: Json): void {
    this.child?.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', ...message })}\n`)
  }

  private request(method: string, params: Json, timeoutMs: number): Promise<Json> {
    if (this.child === undefined) return Promise.reject(new Error('子プロセスが無い'))

    const id = this.nextId++

    return new Promise<Json>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id)
        reject(new Error(`${method} が ${timeoutMs / 1000} 秒で返らない`))
      }, timeoutMs)
      const settle = (): void => clearTimeout(timer)
      this.pending.set(id, { resolve: v => (settle(), resolve(v)), reject: e => (settle(), reject(e)) })
      this.send({ id, method, params })
    })
  }

  private receive(line: string): void {
    let message: Json
    try {
      message = JSON.parse(line) as Json
    } catch {
      return
    }
    const waiter = typeof message.id === 'number' ? this.pending.get(message.id) : undefined
    if (waiter === undefined) return

    this.pending.delete(message.id as number)
    const error = message.error as { message?: string } | undefined
    if (error !== undefined) waiter.reject(new Error(error.message ?? 'MCP のエラー'))
    else waiter.resolve((message.result ?? {}) as Json)
  }

  private fail(reason: string): void {
    this.child = undefined
    this.ready = undefined
    const last = this.stderr.trim().split('\n').at(-1) ?? ''
    for (const waiter of this.pending.values()) waiter.reject(new Error(`${reason}: ${last}`))
    this.pending.clear()
  }

  private async start(): Promise<void> {
    const [cmd = '', ...args] = this.argv
    const child = spawn(cmd, args, { stdio: ['pipe', 'pipe', 'pipe'], env: process.env })
    this.child = child
    child.stderr.on('data', d => (this.stderr = `${this.stderr}${String(d)}`.slice(-2000)))
    createInterface({ input: child.stdout }).on('line', line => this.receive(line))
    child.on('error', e => this.fail(`${cmd} を起こせない（${e.message}）`))
    child.on('exit', code => this.fail(`${cmd} が終わった（終了コード ${String(code)}）`))
    await this.request('initialize', { protocolVersion: PROTOCOLS[0], capabilities: {}, clientInfo: { name: 'nt-doc-search', version: '1' } }, this.startTimeoutMs)
    this.send({ method: 'notifications/initialized' })
  }

  /** ツールを呼んで本文を返す。isError ならその本文で例外にする。 */
  async callText(tool: string, args: Json, timeoutMs = 60_000): Promise<string> {
    this.ready ??= this.start().catch((error: unknown) => {
      this.close()
      this.ready = undefined
      throw error
    })
    await this.ready
    const result = await this.request('tools/call', { name: tool, arguments: args }, timeoutMs)
    const text = ((result.content ?? []) as { type?: string; text?: string }[])
      .filter(c => c.type === 'text')
      .map(c => c.text ?? '')
      .join('\n')
    if (result.isError === true) throw new Error(text.slice(0, 300) || `${tool} がエラーを返した`)

    return text
  }

  close(): void {
    this.child?.kill()
  }
}
