import { describe, expect, test } from 'claude-code/testing'
import { unreferencedAttachments } from './attach'
import { atCommandHead, GIT_SUB } from './command'
import { gitSubcommandWords, isReadonlyGit } from './git-readonly'
import { outsideSubshells, stripQuoted } from './strip'

describe('クォートの中身を落とす', () => {
  test('シングル・ダブルクォートの中身を落とし、記号は残す', () => {
    expect(stripQuoted(`git commit -m 'rm -rf /' && echo "a b"`)).toBe(`git commit -m '' && echo ""`)
  })

  test('ダブルクォートの中のコマンド置換は残す', () => {
    expect(stripQuoted(`echo "x $(git push) y"`)).toBe(`echo "$(git push)"`)
  })

  test('入れ子のクォートで境界がずれない', () => {
    const stripped = stripQuoted(`echo "1) 結果: $(req "git add x && git commit -m 'msg'")"`)
    expect(stripped).toBe(`echo "$(req "")"`)
  })

  test('ヒアドキュメントの本文を落とし、区切り語は残す', () => {
    expect(stripQuoted("cat <<'EOF'\ngit push\nEOF\nls")).toBe('cat <<EOF\nls')
  })

  test('keep ではクォートの中身を残してヒアドキュメントだけ落とす', () => {
    expect(stripQuoted(`bash "a/b.sh" <<EOF\nx\nEOF\n`, true)).toBe(`bash "a/b.sh" <<EOF\n`)
  })

  test('エスケープした区切り記号は `_` にする', () => {
    expect(stripQuoted('find . -exec rm {} \\;')).toBe('find . -exec rm {} _')
  })

  test('サブシェルの中を落とす', () => {
    expect(outsideSubshells('(cd /tmp && ls); pwd')).toBe('; pwd')
  })
})

describe('コマンドとして実行される位置', () => {
  test('行頭・区切りの後・環境変数の後に当たり、引数の中には当たらない', () => {
    const push = atCommandHead(`${GIT_SUB}push`)
    expect(push.test('git push')).toBe(true)
    expect(push.test('ls && FOO=1 git -C /r push')).toBe(true)
    expect(push.test('x\n/usr/bin/git push')).toBe(true)
    expect(push.test('echo git push')).toBe(false)
  })
})

describe('git の読み取り専用判定', () => {
  test('大域オプションを飛ばす', () => {
    expect(gitSubcommandWords(['-C', '/r', '--no-pager', 'log', '-1'])).toEqual(['log', '-1'])
  })

  test('読み取りと書き込みを分ける', () => {
    expect(isReadonlyGit('log', ['-1'])).toBe(true)
    expect(isReadonlyGit('diff', ['--output=x'])).toBe(false)
    expect(isReadonlyGit('branch', [])).toBe(true)
    expect(isReadonlyGit('branch', ['new'])).toBe(false)
    expect(isReadonlyGit('branch', ['-D', 'x'])).toBe(false)
    expect(isReadonlyGit('config', ['user.name'])).toBe(true)
    expect(isReadonlyGit('config', ['user.name', 'x'])).toBe(false)
    expect(isReadonlyGit('stash', ['list'])).toBe(true)
    expect(isReadonlyGit('push', [])).toBe(false)
  })
})

describe('本文と attach のパスの突き合わせ', () => {
  const body = '| a | ![前](/s/before-01.png) |\n\n![動画](/s/after-01.mp4)\n'

  test('本文の ![説明](<パス>) と同じパスなら止めない', () => {
    expect(unreferencedAttachments(body, ['/s/before-01.png#前', '/s/after-01.mp4'])).toEqual([])
  })

  test('本文とパスが食い違う attach を返す', () => {
    expect(unreferencedAttachments('![前](before-01.png)', ['/s/before-01.png#前'])).toEqual(['/s/before-01.png#前'])
  })

  test('attach が無ければ何も返さない', () => {
    expect(unreferencedAttachments(body, [])).toEqual([])
  })
})
