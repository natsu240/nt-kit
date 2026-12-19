#!/usr/bin/env node
// bot の長く続くチャット（「<ジョブ> run <番号>」の自動化の回を除く）のうち、最後のやり取りから IDLE_MIN 分以上あき、
// MAX_IDLE_HOURS 時間以内に動きがあり、実行中でなく、前回の圧縮の後に新しいやり取りがあるものへ /compact を送る。
// NT_CHAT_COMPACT_DRY_RUN が空でなければ送らずに、送る先を標準出力へ出すだけにする。

import { HOME, JsonState, commandExists, format, now, output, readText, run } from './job-lib.ts'

const BOT = '__BOT__'
const IDLE_MIN = 60
const MAX_IDLE_HOURS = 24
// /compact は終わるまで10〜15分かかり、その間の動きでも最終更新時刻が進む。送ってからこの分数までの動きは圧縮のものとみなす。
const SETTLE_MIN = 30
const DRY_RUN = process.env.NT_CHAT_COMPACT_DRY_RUN ?? ''

const state = new JsonState(`${HOME}/.claude/state/chat-compact/state.json`)
const log = (message: string): void => console.log(`${format(now(), '%Y-%m-%dT%H:%M:%S')} ${message}`)

function botName(): string {
  try {
    return (JSON.parse(readText(`${HOME}/.orca/bots/${BOT}/bot.json`) ?? '{}') as { name?: string }).name || BOT
  } catch {
    return BOT
  }
}

type Chat = { id: string; title?: string; closed?: boolean; lastActivityAt?: number | null; lastAsked?: string }
type Agent = { kind?: string; paneKey?: string; state?: string }

// チャット一覧・エージェント一覧・記録から、送る先のチャット ID を返す。
export function pickTargets(nowMs: number, chats: Chat[], agents: Agent[], sent: Record<string, { sentAt: number } | undefined>): string[] {
  return chats
    .filter(chat => {
      if (chat.closed === true || / run [0-9]+$/.test(chat.title ?? '') || chat.lastActivityAt == null) return false

      const quiet = nowMs - chat.lastActivityAt
      if (quiet < IDLE_MIN * 60_000 || quiet > MAX_IDLE_HOURS * 3_600_000) return false
      if (/^\s*\/compact\b/.test(chat.lastAsked ?? '')) return false

      const agent = agents.find(a => a.kind === 'chat' && (a.paneKey ?? '').includes(chat.id))
      if (agent === undefined || agent.state === 'working') return false

      const record = sent[chat.id]

      return record == null || chat.lastActivityAt > record.sentAt + SETTLE_MIN * 60_000
    })
    .map(chat => chat.id)
}

function compact(): void {
  if (!commandExists('orca')) {
    log('orca が無い')

    return
  }

  const name = botName()
  // Orca が起動していない回は何もしない。
  const chats = output(['orca', 'bot', 'chats', '--bot', name, '--json'])
  if (chats === undefined) {
    log(`チャット一覧を取れなかった: ${name}`)

    return
  }

  const agents = output(['orca', 'agent', 'list', '--json'])
  if (agents === undefined) {
    log('エージェント一覧を取れなかった')

    return
  }

  const nowMs = Math.floor(now().getTime() / 1000) * 1000
  const sent = state.read() as Record<string, { sentAt: number } | undefined>
  const targets = pickTargets(
    nowMs,
    (JSON.parse(chats) as { result?: { chats?: Chat[] } }).result?.chats ?? [],
    (JSON.parse(agents) as { result?: { agents?: Agent[] } }).result?.agents ?? [],
    sent,
  )
  for (const id of targets) {
    if (DRY_RUN !== '') {
      console.log(`would-compact ${id}`)
      continue
    }

    const r = run(['orca', 'agent', 'send', `orca_session_id:${id}`, '/compact', '--json'])
    if (r.status !== 0) {
      log(`送れなかった: ${id} ${(r.stdout + r.stderr).replace(/\n+$/, '')}`)
      continue
    }

    state.update({ [id]: { sentAt: nowMs } })
    log(`/compact を送った: ${id}`)
  }
}

if (import.meta.main) compact()
