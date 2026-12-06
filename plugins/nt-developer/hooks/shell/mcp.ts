import type { EngineInterface, McpToolResult } from 'claude-code'
import { throwIfCancelled } from '../deep-review/agents'
import { pause } from './process'

export type McpRequest = { servers: readonly string[]; tool: string; args: Record<string, unknown> }

/** 候補のサーバーを順に呼ぶ。会話を始めた直後は MCP がまだ接続中のことがあるので、どれもつながっていない間は待って呼び直し、signal が止まったらやめる。 */
export async function callWhenConnected($: EngineInterface, request: McpRequest, signal?: AbortSignal, waitSeconds = 120): Promise<McpToolResult> {
  for (let waited = 0; ; waited += 5) {
    let lastError: unknown
    for (const server of request.servers) {
      try {
        return await $.mcp.call(server, request.tool, request.args)
      } catch (error) {
        if (!/no connected MCP tool/.test(String(error))) throw error
        lastError = error
      }
    }

    throwIfCancelled(signal)
    if (waited >= waitSeconds) throw lastError
    await pause($, 5)
    throwIfCancelled(signal)
  }
}

export function mcpText(result: McpToolResult): string {
  return result.content.map(block => ((block as { type?: string; text?: string }).type === 'text' ? ((block as { text?: string }).text ?? '') : '')).join('\n')
}
