// agy-release-notify の事前チェック・start・finish が、新着の判定・記録の進め方・持ち主への通知の積み方を正しく行うことを、ネットワークに出ずに検証する。

import test from 'node:test'
import { checkReleaseNotify } from './lib/release-notify.ts'

test('新着の判定・記録の進め方・通知の積み方', () => checkReleaseNotify({ name: 'agy-release-notify', repo: 'google-antigravity/antigravity-cli', title: 'Antigravity CLI', issues: false }))
