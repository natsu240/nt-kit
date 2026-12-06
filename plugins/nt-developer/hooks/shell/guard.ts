import type { HookFailure } from 'claude-code'

/** 止める hook が落ちたときに返す拒否文。落ちた hook は飛ばされて止めるはずの操作が通るので、拒否側に倒す。 */
export function failedGuard(label: string, error: HookFailure): string {
  return `🚫 ${label} の検査が失敗したので止めた（${error.kind}: ${error.message ?? '理由なし'}）。同じ操作を繰り返さず、ユーザーに伝えろ。`
}
