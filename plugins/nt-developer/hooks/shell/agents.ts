/** mod の処理の中止。ユーザーが止めたときに投げる。 */
export class AgentCancelled extends Error {}

export function throwIfCancelled(signal: AbortSignal | undefined): void {
  if (signal?.aborted) throw new AgentCancelled(String(signal.reason))
}
