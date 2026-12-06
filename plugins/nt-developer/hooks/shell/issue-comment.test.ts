import { describe, expect, test } from 'claude-code/testing'
import { appendToDescription, isIssueCloseWithComment, isUnreadableIssueComment, mentionsSomeone, parseIssueComment, parseIssueView } from './issue-comment'
import { stripQuoted } from './strip'

describe('Issue を閉じるときのコメント', () => {
  test('gh issue close の --comment・-c を見分ける', () => {
    for (const command of ['gh issue close 7 --comment x', 'gh issue close 7 -c "完了しました"', 'gh -R o/r issue close 7 --comment=x', 'gh issue close 7 -r completed --comment x', 'git push && gh issue close 7 -c x']) {
      expect([command, isIssueCloseWithComment(stripQuoted(command))]).toEqual([command, true])
    }
  })

  test('コメントの無い close・PR の close・クォートの中は見分けない', () => {
    for (const command of ['gh issue close 7', 'gh issue close 7 -r "not planned"', 'gh pr close 7 --comment x', 'bash -c "gh issue close 7"', 'gh issue view 7 -c', `echo 'gh issue close 7 -c x'`]) {
      expect([command, isIssueCloseWithComment(stripQuoted(command))]).toEqual([command, false])
    }
  })
})

describe('Issue へのコメントを読む', () => {
  test('番号・リポジトリ・本文・本文のファイルを読む', () => {
    expect(parseIssueComment(`gh issue comment 7 --body '調査結果'`)).toEqual({ target: '7', body: '調査結果', attach: [] })
    expect(parseIssueComment('gh -R o/r issue comment 7 -F /t/a.md')).toEqual({ target: '7', repo: 'o/r', bodyFile: '/t/a.md', attach: [] })
    expect(parseIssueComment('gh issue comment 7 --repo=o/r --body-file=/t/a.md')).toEqual({ target: '7', repo: 'o/r', bodyFile: '/t/a.md', attach: [] })
  })

  test('--attach を集める', () => {
    expect(parseIssueComment(`gh issue comment 7 --body x --attach 'a.png#説明' --attach b.mp4`)).toEqual({ target: '7', body: 'x', attach: ['a.png#説明', 'b.mp4'] })
  })

  test('本文を読めない新しいコメントだけを見分ける', () => {
    for (const command of [`gh issue comment 7 --body "$(cat a.md)"`, "gh issue comment 7 --body-file - <<'EOF'\nx\nEOF", 'gh issue comment 7 --body x && gh issue close 7', 'gh issue comment 7']) {
      expect([command, isUnreadableIssueComment(command)]).toEqual([command, true])
    }
    for (const command of ['gh issue comment 7 --body x', 'gh issue comment 7 --edit-last --body "$(cat a.md)"', 'gh issue comment 7 --web', 'gh pr comment 7 --body "$(cat a.md)"', `echo 'gh issue comment 7'`]) {
      expect([command, isUnreadableIssueComment(command)]).toEqual([command, false])
    }
  })

  test('ほかのコマンドとつないだもの・本文の指定以外のフラグ・標準入力の本文・コメント以外は読まない', () => {
    for (const command of [
      'gh issue comment 7 --body x && gh issue close 7',
      'gh issue comment 7 --edit-last --body x',
      'gh issue comment 7 --web',
      'gh issue comment 7 --body-file -',
      'gh issue comment 7',
      'gh pr comment 7 --body x',
      'gh issue edit 7 --body x',
      `gh issue comment 7 --body "$(cat a.md)"`,
    ]) {
      expect([command, parseIssueComment(command)]).toEqual([command, undefined])
    }
  })
})

describe('メンション', () => {
  test('文中の @login はメンションとして数え、メール・コード・パスの @ は数えない', () => {
    expect(mentionsSomeone('@alice 確認お願いします')).toBe(true)
    expect(mentionsSomeone('確認は (@bob) に')).toBe(true)
    for (const body of ['a@example.com に送った', '`@types/node` を足した', '```\n@decorator\n```', 'node_modules/@scope/pkg を見た']) {
      expect([body, mentionsSomeone(body)]).toEqual([body, false])
    }
  })
})

describe('description への追記', () => {
  test('末尾に JST の日時の見出しを付けて足す', () => {
    expect(appendToDescription('# 計画\n\n本文\n\n', '\n調査結果\n', new Date('2026-11-14T17:05:00Z'))).toBe('# 計画\n\n本文\n\n## 追記（2026-11-15 02:05）\n\n調査結果\n')
  })

  test('gh issue view の出力を読み、読めなければ undefined', () => {
    expect(parseIssueView('{"body":"b","url":"https://github.com/o/r/issues/7","author":{"login":"me"}}')).toEqual({ body: 'b', url: 'https://github.com/o/r/issues/7', author: 'me' })
    expect(parseIssueView('not json')).toBeUndefined()
  })
})
