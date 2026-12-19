#!/usr/bin/env node
// Keychain の認証情報の更新時刻と claude プロセスの状態を記録する。launchd で5分おきに実行される。

import { appendFileSync, mkdirSync, statSync } from 'node:fs'
import { format, HOME, JsonState, now, output, removeOlderThan } from './job-lib.ts'

const STATE_DIR = `${HOME}/.claude/state/credential-drift-watch`
const LOG_DIR = `${STATE_DIR}/logs`
const LOG_RETENTION_DAYS = 7
const CREDENTIALS_FILE = `${HOME}/.claude/.credentials.json`

const state = new JsonState(`${STATE_DIR}/state.json`)

// Keychain の項目の属性の mdat（"20261218123456Z\000"）を ISO 8601 にする。取れなければ空にする。
function keychainMdat(): string {
  const attributes = output(['security', 'find-generic-password', '-s', 'Claude Code-credentials']) ?? ''
  const m = attributes.match(/"mdat".*"(\d{4})(\d{2})(\d{2})(\d{2})(\d{2})(\d{2})Z\\000"/)

  return m ? `${m[1]}-${m[2]}-${m[3]}T${m[4]}:${m[5]}:${m[6]}Z` : ''
}

// 引数はトークン等の機密が混入しうるため記録しない。pid・comm・起動時刻のみ拾う。
function claudeProcesses(): { pid: number; comm: string; started_at: string }[] {
  const lines = (output(['ps', '-eo', 'pid,comm,lstart']) ?? '').split('\n').slice(1)

  return lines.flatMap(line => {
    const m = line.trim().match(/^(\d+)\s+(\S+)\s+(.*)$/)
    if (!m || !line.includes('claude')) return []

    return [{ pid: Number(m[1]), comm: m[2], started_at: m[3].replace(/\s+/g, ' ') }]
  })
}

function watch(): void {
  mkdirSync(LOG_DIR, { recursive: true })
  const mdat = keychainMdat()
  const credentials = statSync(CREDENTIALS_FILE, { throwIfNoEntry: false })
  const entry = {
    timestamp: format(now(), '%Y-%m-%dT%H:%M:%S%z'),
    keychain_mdat: mdat === '' ? null : mdat,
    keychain_mdat_changed: mdat !== '' && mdat !== state.get('keychain_mdat'),
    credentials_json_exists: credentials !== undefined,
    credentials_json_mtime: credentials === undefined ? null : format(credentials.mtime, '%Y-%m-%dT%H:%M:%S%z'),
    claude_processes: claudeProcesses(),
  }
  appendFileSync(`${LOG_DIR}/${format(now(), '%Y%m%d')}.log`, `${JSON.stringify(entry, null, 2)}\n`)
  if (mdat !== '') state.update({ keychain_mdat: mdat })
  removeOlderThan(LOG_DIR, LOG_RETENTION_DAYS, name => name.endsWith('.log'))
}

watch()
