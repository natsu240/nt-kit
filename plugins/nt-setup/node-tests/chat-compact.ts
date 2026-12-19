// chat-compact が、1時間以上あいた・実行中でない・長く続くチャットにだけ /compact を送り、送り直しを絞ることを、Orca を呼ばずに検証する。

import assert from 'node:assert/strict'
import test from 'node:test'
import { SATURDAY_NOON, TEMPLATES, TestHome } from './lib/home.ts'

const NOW = Date.parse(SATURDAY_NOON)
const MIN = 60_000
const STATE = '.claude/state/chat-compact/state.json'

const chat = (id: string, title: string, minutesAgo: number, lastAsked: string, closed = false) => ({
  id,
  title: title === '' ? null : title,
  lastActivityAt: NOW - minutesAgo * MIN,
  lastAsked,
  closed,
})
const agent = (id: string, state: string) => ({ kind: 'chat', state, paneKey: `structured-agent-session-${id}:x` })
const compactTo = (id: string) => `orca_session_id:${id} /compact`

test('長く続くチャットにだけ /compact を送る', () => {
  const home = new TestHome()
  home.write('.orca/bots/asst/bot.json', '{"name":"アシスタント"}\n')
  const script = home.install(`${TEMPLATES}/chat-compact/chat-compact.ts`, { BOT: 'asst' })
  // 偽の orca は ~/chats.json・agents.json を返し、send は引数を ~/sent に積む。--bot の名前も記録する。
  home.fake(
    'orca',
    `case "$1 $2" in
  "bot chats") echo "$4" >>"$HOME/bot-arg"; cat "$HOME/chats.json" ;;
  "agent list") cat "$HOME/agents.json" ;;
  "agent send") echo "$3 $4" >>"$HOME/sent"; echo '{"ok":true}' ;;
  *) exit 1 ;;
esac`,
  )
  const writeChats = (chats: object[]) => home.write('chats.json', JSON.stringify({ ok: true, result: { chats } }))
  const sent = () => (home.read('sent') ?? '').split('\n').filter(Boolean)
  const setSentAt = (minutesAgo: number) => home.write(STATE, JSON.stringify({ dm: { sentAt: NOW - minutesAgo * MIN }, home: { sentAt: NOW - minutesAgo * MIN } }))

  writeChats([
    chat('dm', '', 90, 'これやって'),
    chat('home', 'Home', 120, '質問'),
    chat('recent', '', 30, 'さっきの'),
    chat('busy', '', 90, '長い作業'),
    chat('run', 'tech-news run 45', 90, '判定しろ'),
    chat('closed', '', 90, '前の', true),
    chat('old', '', 60 * 48, '先週の'),
    chat('compacted', '', 90, '/compact'),
    chat('noagent', '', 90, '開いていない'),
  ])
  const agents = [['dm', 'done'], ['home', 'waiting'], ['recent', 'done'], ['busy', 'working'], ['run', 'done'], ['closed', 'done'], ['old', 'done'], ['compacted', 'done']]
  home.write('agents.json', JSON.stringify({ ok: true, result: { agents: agents.map(([id, state]) => agent(id, state)) } }))

  const dry = home.node(script, [], { env: { NT_CHAT_COMPACT_DRY_RUN: '1' } }).stdout.split('\n').filter(Boolean)
  assert.deepEqual(dry, ['would-compact dm', 'would-compact home'], 'ドライランは送る先だけを出す')
  assert.ok(!home.exists('sent'), 'ドライランは送らない')
  assert.equal(home.read('bot-arg')?.split('\n')[0], 'アシスタント', 'bot のフォルダ名から bot 名を引く')

  home.node(script)
  assert.deepEqual(sent(), [compactTo('dm'), compactTo('home')], '1時間以上あいた・実行中でない・長く続くチャットにだけ素の /compact を送る')
  assert.deepEqual(Object.keys(home.json(STATE)), ['dm', 'home'], '送ったチャットを記録する')

  // 圧縮でチャットの最終更新が進んだが、lastAsked が /compact でなく見えても、送ってから30分以内の動きなら送り直さない。
  home.write('sent', '')
  writeChats([chat('dm', '', 61, 'これやって'), chat('home', 'Home', 61, '/compact')])
  setSentAt(75)
  home.node(script)
  assert.deepEqual(sent(), [], '圧縮の後に新しいやり取りが無ければ送り直さない')

  // 圧縮の後に持ち主が話しかけ、また1時間あいたら送り直す。
  writeChats([chat('dm', '', 61, '新しい依頼'), chat('home', 'Home', 61, '/compact')])
  setSentAt(200)
  home.node(script)
  assert.deepEqual(sent(), [compactTo('dm')], '圧縮の後に新しいやり取りがあれば送り直す')

  home.fake('orca', 'exit 1')
  home.write('sent', '')
  assert.equal(home.node(script).status, 0, 'Orca に届かない回は正常に終わる')
  assert.deepEqual(sent(), [], 'Orca に届かない回は何も送らない')
})
