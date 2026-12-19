#!/usr/bin/env node
// ほかのジョブ・mod が積んだ持ち主宛ての通知を取り出す。precheck は積んだ通知があり、起こした bot がまだ取り出していないときを除いて 0 を返し、take は古い順に本文を区切り線でつないで出す。出した通知は sent/ へ移す。

import { mkdirSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { epochSeconds, HOME, main, OWNER_NOTIFY_QUEUE, readText, removeOlderThan } from './job-lib.ts'

const SENT_DIR = `${HOME}/.claude/state/owner-notify/sent`
const SENT_RETENTION_DAYS = 30
// 起こした bot が take する前に次の回が bot を重ねて起こさないよう、precheck が印を置き take が外す。bot が take せずに終わっても、この秒数で印を無視する。
const WAKING_FILE = `${HOME}/.claude/state/owner-notify/waking`
const WAKING_TTL_SECONDS = 300

function queued(): string[] {
  try {
    return readdirSync(OWNER_NOTIFY_QUEUE, { withFileTypes: true })
      .filter(e => e.isFile() && e.name.endsWith('.md'))
      .map(e => e.name)
      .sort()
  } catch {
    return []
  }
}

function precheck(): number {
  if (queued().length === 0) return 1

  const now = epochSeconds()
  if (now - (Number(readText(WAKING_FILE)) || 0) < WAKING_TTL_SECONDS) return 1

  writeFileSync(WAKING_FILE, String(now))

  return 0
}

/** 通知を sent/ へ移し、移せたものの中身を古い順に返す。重なった取り出しが同じ通知を出さないよう、先に移せたものだけを返す。 */
function takeQueued(): string[] {
  mkdirSync(SENT_DIR, { recursive: true })
  const sent: string[] = []
  for (const name of queued()) {
    try {
      renameSync(join(OWNER_NOTIFY_QUEUE, name), join(SENT_DIR, name))
      sent.push(join(SENT_DIR, name))
    } catch {
      // 別の取り出しが先に移した。
    }
  }

  return sent
}

function finishTaking(): void {
  rmSync(WAKING_FILE, { force: true })
  removeOlderThan(SENT_DIR, SENT_RETENTION_DAYS)
}

function take(): number {
  const bodies = takeQueued().map(file => readFileSync(file, 'utf8'))
  process.stdout.write(bodies.join('\n---\n\n'))
  finishTaking()

  return 0
}

await main('使い方: owner-notify.ts precheck | take', { precheck, take })
