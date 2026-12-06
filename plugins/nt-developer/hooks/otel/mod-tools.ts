import type { EngineInterface, ToolCallResult } from 'claude-code'

/** プラグインの mod が登録したツール。Claude Code は成功した呼び出しを tool_result に出さない。 */
const MOD_TOOL = /^mcp__nt-(developer|setup|company)__/

/** OTel に送る記録の名前。ES では event.name が plugin_event、plugin_event_name がこの値になる。 */
export const MOD_TOOL_EVENT = 'mod_tool_result'

/** 時刻を取れなければ undefined。テストの代役の engine には時計が無い。 */
export async function nowOrUndefined($: EngineInterface): Promise<number | undefined> {
  try {
    return await $.clock.now()
  } catch {
    return undefined
  }
}

export function isModTool(tool: string): boolean {
  return MOD_TOOL.test(tool)
}

/** mod が登録したツールの呼び出しを、tool_result の代わりに OTel の collector へ記録する。 */
export async function logModTool($: EngineInterface, tool: string, result: ToolCallResult, durationMs: number): Promise<void> {
  await $.telemetry.log({
    to: 'collector',
    event: MOD_TOOL_EVENT,
    attributes: {
      tool_name: tool,
      success: result.deny === undefined && result.isError !== true,
      denied: result.deny !== undefined,
      duration_ms: durationMs,
    },
  })
}
