import type { On } from 'claude-code'
import { describe, expect, mock, test } from 'claude-code/testing'
import { ran, stubEngine } from '../testing'
import { skillListingWarning } from './register'

/** コンテキスト長 200,000 のセッションで、skill 一覧の内訳と settings.json に答え、出した toast の文を返す。 */
function usageEngine(on: On, skills: { totalSkills: number; includedSkills: number; tokens: number }, settings: Record<string, unknown> = {}): string[] {
  const toasts = stubEngine(on)
  on('env.get', ($, e) => ({ value: e.name === 'HOME' ? '/home/u' : undefined }))
  on('fs.read', ($, e) => (e.path === '/home/u/.claude/settings.json' ? { value: JSON.stringify(settings) } : { deny: 'ENOENT' }))
  on('fs.exists', () => ({ value: false }))
  on('fs.list', () => ({ value: [] }))
  on('process.run', () => ran())
  on('session.usage', () => ({ value: { startedAt: 0, context: { window: 200_000, breakdown: { skills: { ...skills, skillFrontmatter: [] } } } } }) as never)
  return toasts
}

describe('skill 一覧の予算', () => {
  test('説明文が落ちた skill があれば件数を知らせる', () => {
    expect(skillListingWarning({ totalSkills: 40, includedSkills: 37, tokens: 2_000 }, 2_000)).toContain('3/40 件の skill の説明文が落ちている')
  })

  test('落ちていなくても予算の8割を超えたら知らせ、余裕があれば何も言わない', () => {
    expect(skillListingWarning({ totalSkills: 40, includedSkills: 40, tokens: 1_700 }, 2_000)).toContain('予算の 85% に達した')
    expect(skillListingWarning({ totalSkills: 40, includedSkills: 40, tokens: 1_000 }, 2_000)).toBeUndefined()
  })

  test('セッション開始時に、コンテキスト長と settings.json の skillListingBudgetFraction で測って知らせる', async ($, on) => {
    const clock = mock.clock(on)
    const toasts = usageEngine(on, { totalSkills: 40, includedSkills: 40, tokens: 1_700 })
    await $.session.start({ cwd: '/tmp', surface: 'terminal', isInteractive: true })
    await clock.advance(0)
    expect(toasts.join('\n')).toContain('予算の 85% に達した')
  })

  test('skillListingBudgetFraction で予算を広げていれば知らせない', async ($, on) => {
    const clock = mock.clock(on)
    const toasts = usageEngine(on, { totalSkills: 40, includedSkills: 40, tokens: 1_700 }, { skillListingBudgetFraction: 0.02 })
    await $.session.start({ cwd: '/tmp', surface: 'terminal', isInteractive: true })
    await clock.advance(0)
    expect(toasts.join('\n')).not.toContain('skill 一覧')
  })
})
