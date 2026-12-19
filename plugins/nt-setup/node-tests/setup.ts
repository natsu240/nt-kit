// setup.ts が launchd / orca automations を呼ばずに、写し・値の保存・描き直し・解除を正しく行うことを検証する。

import assert from 'node:assert/strict'
import { cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, utimesSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { after, test } from 'node:test'
import { OTEL_ENV_METADATA } from '../skills/setup/templates/otel/job.ts'
import { type Run, SETUP, SETUP_DIR, TestHome } from './lib/home.ts'

// 追加のプラグインのジョブと bot の定義を探さない。登録は launchd・orca に渡さず計算だけにする。
// OS は macOS に固定し、Linux の登録は NT_SETUP_OS を Linux にして確かめる。
const DRY = { NT_SETUP_EXTRA_ROOTS: '', NT_SETUP_DRY_REGISTER: '1', NT_SETUP_OS: 'Darwin' }
const NO_EXTRA = { NT_SETUP_EXTRA_ROOTS: '', NT_SETUP_OS: 'Darwin' }

// 手元の Keychain を読まないよう、setup.ts が PATH の先頭に足す ~/.local/bin に偽の security を置く。
function setupHome(): TestHome {
  const home = new TestHome()
  home.fake('security', 'exit 44')

  return home
}

const setup = (home: TestHome, args: string[], env: Record<string, string> = DRY): Run => home.node(SETUP, args, { env })
const lines = (text: string | undefined) => (text ?? '').split('\n').filter(Boolean)
const count = (text: string | undefined, pattern: RegExp) => lines(text).filter(l => pattern.test(l)).length
const plistValue = (plist: string, key: string) => readFileSync(plist, 'utf8').match(new RegExp(`<key>${key}</key>\\s*<[a-z]+>([^<]*)<`))?.[1] ?? ''
const isExecutable = (path: string) => ((statSync(path, { throwIfNoEntry: false })?.mode ?? 0) & 0o111) !== 0

test('写し・値の保存・描き直し・解除', () => {
  const home = setupHome()
  const run = (...args: string[]) => setup(home, args)
  const autoUpdate = home.at('.claude/scripts/nt-plugin-auto-update.sh')
  const plist = home.at('Library/LaunchAgents/com.claude.nt-plugin-auto-update.plist')

  run('install', 'plugin-auto-update', 'INTERVAL_SECONDS=30')
  assert.ok(isExecutable(autoUpdate), 'スクリプトを写して実行権限を付ける')
  assert.equal(plistValue(plist, 'StartInterval'), '30', 'plist の値を置き換える')
  assert.equal(count(readFileSync(plist, 'utf8'), /__[A-Z_]*__/), 0, 'plist に置き換え残しが無い')
  assert.equal((home.json('.claude/state/nt-setup/plugin-auto-update.json').values as Record<string, string>).INTERVAL_SECONDS, '30', '聞いた値を保存する')

  run('install', 'plugin-auto-update')
  assert.equal(plistValue(plist, 'StartInterval'), '30', '値を渡さなければ保存した値を引き継ぐ')
  assert.equal(run('sync').stdout, '', '変わっていなければ sync は何も書き換えない')

  home.write('.claude/state/owner-notify/failures/1.md', 'x\n')
  assert.equal(count(run('sync').stdout, /^ask: .*うまく動かなかった記録が 1 件/), 1, 'ジョブの失敗の記録があれば sync は直させる')
  assert.equal(count(run('sync').stdout, /うまく動かなかった記録/), 0, '失敗の記録を直させるのはその日1回だけ')
  rmSync(home.at('.claude/state/owner-notify'), { recursive: true })
  rmSync(home.at('.claude/state/nt-setup/.failures-asked'), { force: true })

  writeFileSync(autoUpdate, 'changed\n')
  assert.equal(run('sync').stdout.trim(), `plugin-auto-update: ${autoUpdate}`, '写しが変わっていれば sync が書き戻す')
  assert.notEqual(readFileSync(autoUpdate, 'utf8'), 'changed\n', '書き戻した写しはテンプレートと同じ')

  run('install', 'session-warmup', 'HOUR=8')
  assert.ok(home.json('.claude/state/nt-setup/session-warmup.json').registered, 'orca のジョブは登録内容のハッシュを残す')
  assert.ok(!home.exists('Library/LaunchAgents/com.claude.session-warmup.plist'), 'orca のジョブは plist を作らない')
  assert.equal(run('install', 'orca-release-notify').status, 1, '必須の値が無ければ止まる')
  assert.equal(run('install', 'no-such-job').status, 1, '無いジョブ名は止まる')


  mkdirSync(home.at('.claude/state/nt-setup/.sync.lock'))
  writeFileSync(autoUpdate, 'changed\n')
  assert.equal(run('sync').stdout, '', '別の sync が走っていれば何もしない')
  rmSync(home.at('.claude/state/nt-setup/.sync.lock'), { recursive: true })

  const usage = home.write('usage', 'エディタ\n')
  run('install', 'orca-release-notify', 'BOT=', `USAGE_PROFILE=@${usage}`)
  home.fake('orca', 'exit 1')
  const orn = '.claude/state/nt-setup/orca-release-notify.json'
  home.write(orn, JSON.stringify({ ...home.json(orn), registered: 'old' }))
  assert.equal(setup(home, ['sync'], NO_EXTRA).status, 1, 'orca への登録に失敗したら sync は失敗を返す')
  assert.notEqual(readFileSync(autoUpdate, 'utf8'), 'changed\n', '失敗しても後ろのジョブの写しは書き戻す')
  assert.equal(home.json(orn).registered, 'old', '失敗したジョブは次の sync でやり直す')
})

test('otel の写しと作り直し', () => {
  const home = setupHome()
  const run = (...args: string[]) => setup(home, args).stdout
  run('install', 'otel', 'LEVEL=metadata')
  home.fake('docker', 'echo "$OTEL_EXTRA_CONFIG ${OTEL_EXTRA_KEY:-none} $*"')
  const compose = () => home.exec(['bash', home.at('.claude/otel/compose.sh'), 'up', '-d'], { env: { PATH: `${home.bin}:${process.env.PATH}` } }).stdout.trim()

  assert.equal(compose(), `collector-config.yaml none compose -f ${home.at('.claude/otel/compose.yaml')} up -d`, '追加の設定が無ければ collector に何も重ねない')
  // 写した compose.yaml の解釈は本物の docker compose で確かめる。
  if (home.exec(['docker', 'compose', 'version']).status === 0) {
    const direct = home.exec(['docker', 'compose', '-f', home.at('.claude/otel/compose.yaml'), 'config', '-q'])
    assert.equal(direct.status, 1, 'docker compose を直接打つと止まる')
    assert.equal(count(direct.stdout + direct.stderr, /bash ~\/\.claude\/otel\/compose\.sh から打て/), 1, 'docker compose を直接打つと compose.sh を使えと出す')
    const viaValue = home.exec(['docker', 'compose', '-f', home.at('.claude/otel/compose.yaml'), 'config', '-q'], { env: { OTEL_EXTRA_CONFIG: 'collector-config.yaml' } })
    assert.equal(viaValue.status, 0, 'compose.sh が渡す値があれば compose.yaml を読める')
  }

  home.write('.claude/otel/extra/env.sh', 'OTEL_EXTRA_KEY=k1\nOTEL_EXTRA_CONFIG=extra/c.yaml\n')
  assert.equal(compose().split(' ').slice(0, 2).join(' '), 'extra/c.yaml k1', 'extra/env.sh があれば読み、追加の設定と鍵を重ねる')
  rmSync(home.at('.claude/otel/extra/env.sh'))
  assert.equal(OTEL_ENV_METADATA.OTEL_METRICS_INCLUDE_REPOSITORY, '1', 'settings.json の env にリポジトリ名を載せる設定を足す')

  const changed = (rel: string) => home.write(`.claude/otel/${rel}`, 'changed\n')
  const recreated = (out: string) => out.includes('otel: コンテナの作り直しを始めた')
  const restarted = (out: string) => out.includes('otel: Grafana の再起動を始めた')
  changed('collector-config.yaml')
  let out = run('sync')
  assert.ok(out.includes('otel: Collector の作り直しを始めた'), 'collector の設定の写しが変わったら Collector を作り直す')
  assert.ok(!recreated(out), 'collector の設定の写しが変わってもコンテナ全体は作り直さない')
  assert.ok(!recreated(run('sync')), 'otel の写しが変わらなければ作り直さない')
  changed('collector-config.yaml')
  assert.ok(!recreated(run('sync')), 'collector の設定だけが変わってもコンテナ全体は作り直さない')
  changed('compose.yaml')
  assert.ok(recreated(run('sync')), 'compose.yaml の写しが変わったら作り直す')
  changed('elasticsearch/Dockerfile')
  assert.ok(recreated(run('sync')), 'Dockerfile の写しが変わったら作り直す')
  assert.ok(!restarted(run('sync')), 'Grafana の provisioning の写しが変わらなければ再起動しない')
  changed('grafana/provisioning/dashboards/otel.json')
  out = run('sync')
  assert.ok(restarted(out), 'Grafana の provisioning の写しが変わったら再起動する')
  assert.ok(!recreated(out), 'Grafana の provisioning の写しだけが変わっても作り直さない')
  changed('compose.yaml')
  changed('grafana/provisioning/datasources/elasticsearch.yaml')
  out = run('sync')
  assert.ok(recreated(out) && restarted(out), 'compose.yaml と Grafana の写しが同時に変わったら作り直しと再起動の両方を始める')
})

test('増えたジョブを聞かせる', () => {
  const home = setupHome()
  const run = (...args: string[]) => setup(home, args).stdout
  const known = '.claude/state/nt-setup/.known-jobs'
  const isKnown = (job: string) => lines(home.read(known)).includes(job)
  const forget = (job: string) => home.write(known, `${lines(home.read(known)).filter(l => l !== job).join('\n')}\n`)

  assert.equal(run('sync'), '', '初回の sync は何も登録しない')
  assert.ok(isKnown('cache-cleanup'), '初回の sync は未登録のジョブも既知にする')
  forget('cache-cleanup')
  assert.equal(count(run('sync'), /^ask: nt-setup に新しいジョブ cache-cleanup/), 1, '増えたジョブの値が決まらなければ Claude に聞かせる')
  assert.ok(!isKnown('cache-cleanup'), '値が決まらないジョブは既知にしない')
  run('skip', 'cache-cleanup')
  assert.equal(run('sync'), '', 'skip したジョブは聞かない')

  forget('cache-cleanup')
  const out = run('sync')
  assert.equal(count(out, /^ask: nt-setup に新しいジョブ cache-cleanup/), 1, '増えたジョブは Claude に聞かせる')
  assert.ok(!home.exists('.claude/state/nt-setup/cache-cleanup.json'), '増えたジョブは他のジョブの値があっても自動で登録しない')

  rmSync(home.at('.claude/state/nt-setup'), { recursive: true })
  run('install', 'container-cleanup')
  assert.equal(count(run('sync'), /^ask: nt-setup/), 0, 'sync より先に install しても、ほかのテンプレートを増えたジョブとして扱わない')
})

test('Linux では systemd に登録する', () => {
  const home = setupHome()
  const linux = { ...DRY, NT_SETUP_OS: 'Linux' }
  const run = (...args: string[]) => setup(home, args, linux)
  const unit = (name: string) => `.config/systemd/user/${name}`
  const service = unit('claude-nt-plugin-auto-update.service')
  const timer = unit('claude-nt-plugin-auto-update.timer')

  run('install', 'plugin-auto-update', 'INTERVAL_SECONDS=30')
  assert.ok(!home.exists('Library/LaunchAgents/com.claude.nt-plugin-auto-update.plist'), 'Linux では plist を作らない')
  assert.ok(home.exists(service) && home.exists(timer), 'Linux では service と timer を置く')
  assert.equal(count(home.read(timer), /^OnUnitActiveSec=30s$/), 1, 'timer に値を置き換える')
  assert.equal(run('sync').stdout, '', 'Linux でも変わっていなければ sync は何も書き換えない')
  home.write(timer, 'changed\n')
  assert.equal(run('sync').stdout.trim(), `plugin-auto-update: ${home.at(timer)}`, 'unit が変わっていれば sync が書き戻す')
  run('uninstall', 'plugin-auto-update')
  assert.ok(!home.exists(service) && !home.exists(timer), '解除すると unit を外す')

  run('install', 'otel', 'LEVEL=metadata')
  assert.ok(home.exists(unit('claude-otel-container-start.service')), 'otel は Linux で起動用の service を置く')
  run('install', 'chat-compact', 'BOT=monitor-bot')
  assert.ok(home.exists(unit('claude-chat-compact.service')) && home.exists(unit('claude-chat-compact.timer')), 'chat-compact は Linux で service と timer を置く')
  assert.equal(count(home.read(unit('claude-chat-compact.service')), /^Environment=PATH=%h\/\.orca\/cli\/bin:%h\/\.local\/bin:/), 1, 'chat-compact の service は WSL のランタイムに繋ぐ orca を先に探す')

  const listed = (env: Record<string, string>) => lines(setup(home, ['list'], env).stdout).filter(l => l.startsWith('credential-drift-watch')).length
  assert.deepEqual([listed(linux), listed(DRY)], [0, 1], 'credential-drift-watch は Linux の一覧に出さず、macOS の一覧には出す')
  assert.equal(run('install', 'credential-drift-watch').status, 1, 'credential-drift-watch は Linux では登録できない')
  assert.ok(!lines(home.read('.claude/state/nt-setup/.known-jobs')).includes('credential-drift-watch'), 'Linux の sync は credential-drift-watch を既知にしない')
})

type Panel = { id: number; targets?: { query?: unknown; panelId?: unknown }[]; fieldConfig?: { overrides?: { matcher: { options: string }; properties: { id: string; value: { options: Record<string, unknown> }[] }[] }[] } }
type Dashboard = { uid: string; panels: Panel[] }

const dashboard = (name: string): Dashboard => JSON.parse(readFileSync(`${SETUP_DIR}/templates/otel/grafana/provisioning/dashboards/${name}`, 'utf8'))
const queries = (d: Dashboard): string[] => d.panels.flatMap(p => p.targets ?? []).flatMap(t => (typeof t.query === 'string' ? [t.query] : []))
const missingPanels = (d: Dashboard): number[] => {
  const ids = new Set(d.panels.map(p => p.id))

  return d.panels.flatMap(p => p.targets ?? []).flatMap(t => (typeof t.panelId === 'number' && !ids.has(t.panelId) ? [t.panelId] : []))
}

// パネルの「ラベル」の列の対応表。
function labelMap(d: Dashboard, id: number): Record<string, unknown> {
  const override = d.panels.find(p => p.id === id)?.fieldConfig?.overrides?.find(o => o.matcher.options === 'ラベル')

  return override?.properties.find(p => p.id === 'mappings')?.value[0].options ?? {}
}

// 2026〜2034年の全部の日（UTC）。
function allDays(): Date[] {
  const days: Date[] = []
  for (let t = Date.UTC(2026, 0, 1); t < Date.UTC(2035, 0, 1); t += 86_400_000) days.push(new Date(t))

  return days
}

const md = (d: Date) => (d.getUTCMonth() + 1) * 100 + d.getUTCDate()
const weekKeysMissing = (map: Record<string, unknown>, weekday: number) =>
  allDays()
    .filter(d => d.getUTCDay() === weekday)
    .map(d => String(-(md(d) * 10000 + md(new Date(d.getTime() + 7 * 86_400_000)))))
    .filter(key => map[key] === undefined)
const dayKeysMissing = (map: Record<string, unknown>) =>
  allDays()
    .map(d => String(-((d.getUTCDay() || 7) * 10000 + md(d))))
    .filter(key => map[key] === undefined)

test('Grafana のダッシュボード', () => {
  const otel = dashboard('otel.json')
  const weekPrefix = queries(otel)
    .filter(q => /EVAL usd_per_pct = window_cost \/ used/.test(q))
    .map(q => q.replace(/EVAL usd_per_pct = window_cost \/ used \| .*/, ''))
  assert.equal(weekPrefix.length, 4, '今週の1%あたりを求めるクエリは4本')
  assert.equal(new Set(weekPrefix).size, 1, '今週の1%あたりを求める前置きは4本のクエリで同じ')
  const byWeek = queries(otel)
    .filter(q => /BY week/.test(q))
    .map(q => (q.match(/WHERE event_name IN .*?\| EVAL week/)?.[0] ?? '') + q.replace(/\| EVAL pct = .*/, '').replace(/^.*?\| INLINE STATS high_at/, ''))
  assert.equal(byWeek.length, 3, '週ごとの1%あたりを求めるクエリは3本')
  assert.equal(new Set(byWeek).size, 1, '週ごとの1%あたりを求める前置きは期間の絞り込みを除いて3本のクエリで同じ')
  assert.deepEqual(weekKeysMissing(labelMap(otel, 10), 5), [], '週ごとのラベルの対応表は全部の金曜始まりの週を文字にできる')
  assert.deepEqual(dayKeysMissing(labelMap(otel, 11)), [], '日ごとのラベルの対応表は全部の日を文字にできる')
  assert.deepEqual(missingPanels(otel), [], 'パネルが参照する別のパネルは全部ある')

  const agy = dashboard('antigravity-otel.json')
  assert.equal(agy.uid, 'antigravity-otel', 'Antigravity ダッシュボードの uid は antigravity-otel')
  assert.equal(queries(agy).filter(q => /logs-generic\.otel-default/.test(q)).length, 0, 'Antigravity ダッシュボードのクエリは logs-generic.otel-default を混ぜない')
  assert.deepEqual(missingPanels(agy), [], 'Antigravity ダッシュボードでパネルが参照する別のパネルは全部ある')
  assert.deepEqual(weekKeysMissing(labelMap(agy, 10), 1), [], 'Antigravity ダッシュボードの週ごとのラベル対応表は全部の月曜始まりの週を文字にできる')
  assert.deepEqual(dayKeysMissing(labelMap(agy, 11)), [], 'Antigravity ダッシュボードの日ごとのラベル対応表は全部の日を文字にできる')
})

// 偽の orca は automations create に渡された追加の引数を残し、ORCA_CREATE_FAIL があれば Orca と同じ形のエラーで失敗する。
test('orca automations への登録の失敗と追加の引数', () => {
  const home = setupHome()
  home.write('.claude/state/nt-setup/automations/.git/HEAD', '')
  home.fake(
    'orca',
    `case "$1 $2" in
  "repo list") echo '{"result":{"repos":[{"path":"'"$HOME"'/.claude/state/nt-setup/automations"}]}}' ;;
  "automations list") echo '{"result":{"automations":[]}}' ;;
  "automations create")
    for a in "$@"; do [[ "$a" != --extra-agent-args=* ]] || printf '%s\\n' "\${a#--extra-agent-args=}" >"$HOME/extra"; done
    if [[ -n "\${ORCA_CREATE_FAIL:-}" ]]; then echo '{"ok":false,"error":"not allowed"}'; exit 1; fi
    echo '{"ok":true}' ;;
esac`,
  )
  const usage = home.write('usage', 'エディタ\n')
  const install = ['install', 'orca-release-notify', 'BOT=', `USAGE_PROFILE=@${usage}`]

  const out = setup(home, install, { ...NO_EXTRA, ORCA_CREATE_FAIL: '1' }).stdout
  assert.equal(count(out, /^orca automations に登録できなかった: orca-release-notify/), 1, 'orca automations に登録できなければ失敗を出す')
  assert.equal(count(out, /"error":"not allowed"/), 1, 'orca automations に登録できなければ Orca のエラーを出す')
  rmSync(home.at('extra'), { force: true })
  setup(home, install, NO_EXTRA)
  const extra = home.read('extra')?.trim() ?? ''
  assert.equal(extra, '--model sonnet --effort low', 'orca-release-notify は Orca が受け付ける追加の引数だけを渡す')
  assert.deepEqual(extra.split(' ').filter(a => a.startsWith('--') && !/^--(model|effort|add-dir)$/.test(a)), [], 'orca-release-notify の追加の引数に Orca が拒否するものが無い')
})

// 偽の orca は automations create の引数を1回ごとに1行で残し、BOTS に並べた bot だけがあることにする。
test('bot 宛ての登録', () => {
  const home = setupHome()
  home.fake(
    'orca',
    `case "$1 $2" in
  "bot list") [[ -z "\${BOT_LIST_FAIL:-}" ]] || { echo "Orca is not running"; exit 1; }; jq -n --arg b "\${BOTS:-}" '{result: {bots: [$b | split(" ")[] | select(. != "") | {name: .}]}}' ;;
  "automations list") echo '{"result":{"automations":[]}}' ;;
  "automations create") shift 2; printf '%s\\n' "$*" >>"$HOME/created"; echo '{"ok":true}' ;;
esac`,
  )
  home.fake('launchctl', 'exit 0')
  const usage = home.write('usage', 'エディタ\n')
  const created = () => {
    const text = home.read('created') ?? ''
    rmSync(home.at('created'), { force: true })

    return text
  }
  const install = (args: string[], env: Record<string, string> = { BOTS: 'monitor-bot' }) => setup(home, ['install', ...args], { ...NO_EXTRA, ...env }).stdout
  const orn = ['orca-release-notify', 'BOT=monitor-bot', `USAGE_PROFILE=@${usage}`]

  let out = install(orn, { BOTS: 'other-bot' })
  assert.equal(count(out, /^ask: Orca に bot monitor-bot が無く/), 1, 'bot が無ければ作り方を知らせる')
  assert.equal(created(), '', 'bot が無ければ登録しない')
  out = install(orn, { BOT_LIST_FAIL: '1' })
  assert.equal(count(out, /^ask:/), 0, 'bot の一覧を取れなければ bot を作らせない')
  assert.equal(count(out, /Orca is not running/), 1, 'bot の一覧を取れなければ Orca のエラーを出す')
  created()

  install(orn)
  let line = created()
  assert.ok(line.includes('--bot monitor-bot') && line.includes('--trigger */5 * * * *') && line.includes('--precheck node'), '時刻起動のジョブは bot に時刻と事前チェックを付けて登録する')
  assert.doesNotMatch(line, /--(provider|workspace|repo|extra-agent-args)/, 'bot 宛ての登録には Orca が bot に受け付けない引数を付けない')
  assert.ok(line.includes('--agent claude --model sonnet --effort low'), 'bot 宛ての登録は Claude を指してモデル名を渡す')
  assert.equal(count(line, /--bot /), 1)
  assert.equal(count(line, /--results-to none/), 1, '既定の禁止文で登録する bot は結果をどこにも投稿させない')
  assert.equal(count(line, /orca bot reply.*を使うな/), 1, 'bot 宛てのプロンプトは bot の名前での書き込みを禁じる')


  install(['deps-update', 'REPOS=/r/app-a,/r/app-b'], {})
  line = created()
  assert.equal(count(line, /--model opus --effort medium/), 2, 'deps-update はリポジトリごとに Opus で登録する')
  assert.ok(line.includes('--name deps-update-app-a'), 'deps-update はリポジトリごとに名前を変える')
  assert.ok(line.includes('--repo path:/r/app-b --workspace-mode new-per-run'), 'deps-update は新しいワークツリーで動かす')
  assert.equal(count(line, /--trigger 0 10 \* \* 1-5/), 2, 'deps-update は平日 10時に起きる')
  assert.ok(line.includes(`--precheck node ${home.scripts}/deps-update.ts precheck /r/app-a`), 'deps-update の事前チェックはリポジトリを渡して月1回に絞る')

  install(['reply-length-watch', 'BOT=monitor-bot'])
  line = created()
  assert.ok(line.includes('--name reply-length-watch --bot monitor-bot') && line.includes('--agent claude --model sonnet --effort low'), 'reply-length-watch は bot に Sonnet で1件登録する')
  assert.ok(line.includes('--trigger 0 9 * * 1 --timezone Asia/Tokyo'), 'reply-length-watch は毎週月曜9時に起きる')
  assert.ok(line.includes('reply_length_weekly') && line.includes('--results-to chat'), 'reply-length-watch は集計を呼ばせて結果を bot のチャットに出す')
  assert.equal(count(line, /orca bot reply.*を使うな/), 1, 'reply-length-watch は外への書き込みと bot の名前での投稿を禁じる')

  install(['owner-notify', 'BOT=monitor-bot'])
  line = created()
  assert.ok(line.includes('--name owner-notify --bot monitor-bot') && line.includes('--agent claude --model haiku --effort low'), 'owner-notify は bot に Haiku で1件登録する')
  assert.ok(line.includes('--trigger * 0-1,7-23 * * * --timezone Asia/Tokyo'), 'owner-notify は 2:00〜7:00 を除く1分おきに起きる')
  assert.ok(line.includes(`--precheck node ${home.scripts}/owner-notify.ts precheck`), 'owner-notify は積んだ通知があるときだけ起きる')
  assert.ok(line.includes('owner-notify.ts take') && line.includes('--results-to chat'), 'owner-notify は積んだ通知を bot のチャットに出す')
})

// WSL では ~/.local/bin/orca が Windows 側の Orca に繋がり、WSL の bot が見えない。偽の orca を2つ置き、~/.orca/cli/bin の側にだけ bot があることにする。
test('Linux では ~/.orca/cli/bin の orca で登録する', () => {
  const home = setupHome()
  const orca = (bots: string) => `case "$1 $2" in
  "bot list") echo '{"result":{"bots":[${bots}]}}' ;;
  "automations list") echo '{"result":{"automations":[]}}' ;;
  "automations create") shift 2; printf '%s\\n' "$*" >>"$HOME/created"; echo '{"ok":true}' ;;
esac`
  home.fake('orca', orca(''))
  home.fake('launchctl', 'exit 0')
  mkdirSync(home.at('.orca/cli/bin'), { recursive: true })
  writeFileSync(home.at('.orca/cli/bin/orca'), `#!/bin/bash\n${orca('{"name":"notify"}')}\n`, { mode: 0o755 })
  const install = (os: string) => setup(home, ['install', 'owner-notify', 'BOT=notify'], { NT_SETUP_EXTRA_ROOTS: '', NT_SETUP_OS: os, NT_SETUP_DRY_REGISTER: '' }).stdout

  assert.equal(count(install('Darwin'), /^ask: Orca に bot notify が無く/), 1, 'macOS では ~/.orca/cli/bin を足さない')
  assert.equal(home.read('created') ?? '', '', 'bot が見えなければ登録しない')
  install('Linux')
  assert.ok((home.read('created') ?? '').includes('--name owner-notify --bot notify'), 'Linux では ~/.orca/cli/bin の orca で bot を見つけて登録する')
  assert.match(home.read('.claude/scripts/job-lib.ts') ?? '', /process\.platform === 'linux' \? `\$\{HOME\}\/\.orca\/cli\/bin:`/, 'ジョブの共通スクリプトも Linux では ~/.orca/cli/bin を先に探す')
})

test('値の記録が無くても plist が置いてあるジョブは引き取る', () => {
  const home = setupHome()
  home.write('Library/LaunchAgents/com.claude.cache-cleanup.plist', 'old\n')
  home.write('.claude/scripts/cache-cleanup.sh', 'old\n')
  setup(home, ['sync'])
  assert.equal(home.json('.claude/state/nt-setup/cache-cleanup.json').job, 'cache-cleanup', 'plist が置いてあるジョブは sync が引き取る')
  assert.notEqual(home.read('.claude/scripts/cache-cleanup.sh'), 'old\n', '引き取ったジョブの写しを描き直す')
  assert.ok(!home.exists('.claude/state/nt-setup/plugin-auto-update.json'), 'plist の無いジョブは引き取らない')
})

// プラグインのキャッシュでは版がコミットの SHA なので、版の並びでなく nt-setup と同じ版の setup/ を選ぶ。
test('キャッシュでは nt-setup と同じ版のプラグインを読む', () => {
  const cache = mkdtempSync(join(tmpdir(), 'nt-cache-'))
  after(() => rmSync(cache, { recursive: true, force: true }))
  cpSync(SETUP_DIR, `${cache}/nt-setup/08af7d97ba1b/skills/setup`, { recursive: true })
  const writeJob = (dir: string, description: string) => {
    mkdirSync(dir, { recursive: true })
    writeFileSync(`${dir}/job.ts`, `export default { description: '${description}' }\n`)
  }
  writeJob(`${cache}/nt-extra/05509dba8356/setup/templates/old-job`, '古い版のジョブ')
  writeJob(`${cache}/nt-extra/08af7d97ba1b/setup/templates/new-job`, '今の版のジョブ')
  const listed = () => {
    const home = setupHome()
    const out = home.exec(['node', `${cache}/nt-setup/08af7d97ba1b/skills/setup/scripts/setup.ts`, 'list']).stdout

    return lines(out).map(l => l.split('\t')[0])
  }

  let jobs = listed()
  assert.ok(jobs.includes('new-job'), 'nt-setup と同じ版のプラグインの setup/ を読む')
  assert.ok(!jobs.includes('old-job'), 'SHA の並びで古い版を選ばない')
  rmSync(`${cache}/nt-extra/08af7d97ba1b`, { recursive: true })
  const later = new Date(Date.now() + 60_000)
  utimesSync(`${cache}/nt-extra/05509dba8356/setup`, later, later)
  jobs = listed()
  assert.ok(jobs.includes('old-job'), '同じ版が無ければ、一番新しく置かれた版を読む')
})
