import type { Register } from 'claude-code'
import { failedGuard } from '../shell/guard'
import { denied } from '../otel/denials'

const NO_WAKEUP = [
  '🚫 ScheduleWakeup で次のターンを予約するな。',
  '   バックグラウンドのサブエージェント・Bash は終わると自動で通知が来て次のターンが始まる。待つための操作は要らない。',
  '   今できることが無いなら通知が来るまで待って応答を終えろ。進められる作業があるならそれをやれ。',
  '   決まった間隔で繰り返したいなら、間隔を指定した /loop をユーザーに実行してもらえ（ScheduleWakeup を使わない方式で動く）。',
].join('\n')

export const register: Register = on => {
  // stop: true は走っている /loop を終わらせる操作なので通す
  on('tool.call', { tool: 'ScheduleWakeup' }, async ($, e, next) => ((e as { stop?: boolean }).stop === true ? next(e) : denied($, e, 'guard-schedule-wakeup', NO_WAKEUP))).catch(
    ($, e, next) => (next.called ? next(e) : { deny: failedGuard('ScheduleWakeup', next.error) }),
  )
}
