import type { Job } from '../../scripts/setup.ts'

export default {
  description: '決まった時刻に claude へ「ok」と1回話しかけ、利用枠の5時間の区切りを朝に寄せる（orca automations）',
  defaults: { HOUR: '7', MINUTE: '0', DAYS: 'weekdays' },
  register: s =>
    s.registerOrca({
      name: 'session-warmup',
      trigger: `${s.val('MINUTE')} ${s.val('HOUR')} * * ${s.val('DAYS') === 'daily' ? '*' : '1-5'}`,
      prompt: 'ok とだけ返して終われ。ツールは使うな。',
      precheck: '',
      extra: '--model haiku --effort low',
      where: 'automations',
    }),
  uninstall: s => s.removeAutomation('session-warmup'),
} satisfies Job
