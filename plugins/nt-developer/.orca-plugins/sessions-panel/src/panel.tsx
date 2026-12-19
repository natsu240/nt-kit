import { atom, Badge, Box, Button, EmptyState, type IconName, type OrcaNode, plugin, Progress, read, Row, set, shell, Stack, Text, type PanelContext } from 'orca'
import { basename, clockTime, dateTime, groupDigits, hitTone, isWebUrl, projectedTone, remaining, roundTo, usageTone, windowLabel } from './band'
import type { ChildState, ChildView, PanelLimit, PanelLinkKind, PanelAnswer, PanelData, PanelLink, SessionView } from './protocol'

const answer = atom<PanelAnswer | null>(null)

/** 開いた子ワークツリーの ID。子のセッションのカードは既定で閉じておく。 */
const openChildren = atom<Record<string, true>>({})

type LimitsId = 'claude' | 'agy'

/** 閉じた利用枠の節。既定で開いておく。 */
const closedLimits = atom<Partial<Record<LimitsId, true>>>({})

/** 中身を読み直し、mod が書き直したときとワークスペースを切り替えたときに受け取る。 */
export function setup(ctx: PanelContext): void {
  ctx.subscriptions.push(plugin.on('panel.changed', payload => set(answer, payload)))
  void plugin.request('panel.get').then(payload => set(answer, payload))
}

const LINKS: Record<PanelLinkKind, { icon: IconName; text: (link: PanelLink) => string }> = {
  app: { icon: 'globe', text: () => 'ローカル' },
  pr: { icon: 'branch', text: link => `PR ${link.label ?? ''}`.trim() },
}

function LinkButton({ link }: { link: PanelLink }) {
  const { icon, text } = LINKS[link.kind]
  const target = link.target

  return (
    <Button size="xs" variant="outline" icon={icon} tooltip={link.title ?? target} disabled={!isWebUrl(target)} onPress={() => isWebUrl(target) && void shell.openExternal(target)}>
      {text(link)}
    </Button>
  )
}

/** 出すボタン。前の版の mod が書いた種類の分からないリンクは落とす。 */
const shownLinks = (panel: PanelData) => panel.links.filter(link => link.kind in LINKS)

/** 項目を薄い面で囲む。 */
function Section({ children }: { children?: OrcaNode }) {
  return (
    <Box radius="md" padding="sm" background="muted" gap="xs">
      {children}
    </Box>
  )
}

/** 項目の見出しと、右に寄せた数字。 */
function Heading({ label, children }: { label: string; children?: OrcaNode }) {
  return (
    <Row justify="between" align="center">
      <Text size="sm" weight="semibold">{label}</Text>
      <Row gap="sm" align="center">
        {children}
      </Row>
    </Row>
  )
}

function LimitView({ label, limit, longReset }: { label: string; limit: PanelLimit; longReset: boolean }) {
  const projected = limit.projected
  const projectedColor = projected === undefined ? undefined : projectedTone(projected)

  return (
    <Section>
      <Heading label={label}>
        <Text size="md" weight="semibold" tone={usageTone(limit.percent)}>{`${Math.round(limit.percent)}%`}</Text>
        {projected !== undefined && <Badge tone={projectedColor ?? 'neutral'}>{`見込み ${projected}%`}</Badge>}
      </Heading>
      <Progress label={`${label}の使用率`} labelHidden value={Math.min(100, Math.max(0, limit.percent))} />
      {limit.resetsAt !== undefined && (
        <Row justify="between" align="center" wrap>
          <Text size="sm" muted>{`リセット ${longReset ? dateTime(limit.resetsAt) : clockTime(limit.resetsAt)}`}</Text>
          <Text size="sm" muted>{`あと ${remaining(limit.resetsAt - Date.now())}`}</Text>
        </Row>
      )}
    </Section>
  )
}

type LimitItem = { label: string; limit: PanelLimit; longReset: boolean }

function toggleLimits(id: LimitsId): void {
  const { [id]: closed, ...rest } = read(closedLimits)
  set(closedLimits, closed ? rest : { ...rest, [id]: true })
}

/** 利用枠の節。見出しを押すと開け閉めでき、閉じたら見出しの横に使用率だけを出す。 */
function LimitsSection({ id, title, items }: { id: LimitsId; title: string; items: LimitItem[] }) {
  const closed = read(closedLimits)[id] === true

  return (
    <Stack gap="md">
      <Row gap="sm" align="center" wrap>
        <Button size="sm" variant="ghost" icon={closed ? 'expand' : 'collapse'} onPress={() => toggleLimits(id)}>
          {title}
        </Button>
        {closed && <Text size="sm" muted>{items.map(({ label, limit }) => `${label} ${Math.round(limit.percent)}%`).join('・')}</Text>}
      </Row>
      {!closed && items.map(item => <LimitView key={item.label} {...item} />)}
    </Stack>
  )
}

function versionText(panel: PanelData): string | undefined {
  if (!panel.version) return undefined
  if (!panel.latestVersion) return `v${panel.version}`

  return panel.version === panel.latestVersion ? `v${panel.version}（最新）` : `v${panel.version} → ${panel.latestVersion}`
}

/** コンテキストとキャッシュを1つの面にまとめる。 */
function UsageView({ session }: { session: SessionView }) {
  const { context, cache } = session.panel
  const { percent, tokens, window } = context
  const expiresAt = session.cacheExpiresAt
  const hit = cache ? Number(roundTo(cache.hitRatio * 100, 1)) : undefined

  return (
    <Section>
      <Heading label="コンテキスト">
        <Text size="sm" muted>{`${groupDigits(tokens)} / ${windowLabel(window)}`}</Text>
        <Text size="sm" weight="semibold" tone={usageTone(percent)}>{`${roundTo(percent, 1)}%`}</Text>
      </Heading>
      <Progress label="コンテキストの使用率" labelHidden value={Math.min(100, Math.max(0, percent))} />
      {(session.agent === undefined || hit !== undefined) && (
        <Row justify="between" align="center" wrap>
          <Row gap="sm" align="center">
            <Text size="sm" weight="semibold">キャッシュ</Text>
            {hit === undefined ? <Text size="sm" muted>まだ応答なし</Text> : <Badge tone={hitTone(hit)}>{`ヒット ${hit}%`}</Badge>}
            {session.agent === undefined && <Text size="sm" muted>{cache?.misses ? `ミス ${cache.misses} 回` : 'ミス無し'}</Text>}
          </Row>
          {expiresAt !== undefined && <CacheTimer expiresAt={expiresAt} />}
        </Row>
      )}
    </Section>
  )
}

function CacheTimer({ expiresAt }: { expiresAt: number }) {
  if (expiresAt <= Date.now()) return <Text size="sm" weight="semibold" tone="warning">切れた</Text>

  return <Text size="sm" muted>{`切れるまで ${remaining(expiresAt - Date.now())}`}</Text>
}

function SessionCard({ session, index }: { session: SessionView; index: number }) {
  const { panel } = session
  const version = session.agent === 'antigravity' ? undefined : versionText(panel)
  const links = shownLinks(panel)

  return (
    <Box border="accent" radius="lg" padding="sm" background="card" gap="xs">
      <Row gap="sm" align="center">
        <Badge tone="accent">{String(index + 1)}</Badge>
        {session.agent === 'antigravity' && <Badge tone="neutral">Gemini</Badge>}
        <Text size="sm" weight="semibold" truncate>{session.title}</Text>
        {session.stopped && <Badge tone="neutral">停止中</Badge>}
      </Row>
      <Row gap="sm" wrap>
        {version && <Text size="sm" muted>{version}</Text>}
        <Text size="sm" muted>{basename(session.cwd)}</Text>
      </Row>
      <UsageView session={session} />
      {links.length > 0 && (
        <Row gap="xs" wrap>
          {links.map(link => (
            <LinkButton key={`${link.kind}-${link.target ?? link.label ?? ''}`} link={link} />
          ))}
        </Row>
      )}
    </Box>
  )
}

const STATES: Record<ChildState, { text: string; tone: 'accent' | 'warning' | 'success' }> = {
  working: { text: '作業中', tone: 'accent' },
  permission: { text: '許可待ち', tone: 'warning' },
  done: { text: '完了', tone: 'success' },
}

function toggleChild(workspaceId: string): void {
  const { [workspaceId]: opened, ...rest } = read(openChildren)
  set(openChildren, opened ? rest : { ...rest, [workspaceId]: true })
}

/** 子ワークツリー1つの進捗。名前を押すとそのワークスペースへ切り替え、セッションのカードは開け閉めできる。 */
function ChildCard({ child }: { child: ChildView }) {
  const open = read(openChildren)[child.workspaceId] === true
  const state = child.state ? STATES[child.state] : undefined

  return (
    <Section>
      {/* 名前は1行を占め、状態と使用率は次の行に置く。名前が長くても使用率を狭めて折り返させないため。 */}
      <Row>
        <Button size="xs" variant="ghost" icon="branch" tooltip="このワークツリーへ切り替える" onPress={() => void plugin.request('workspace.open', { workspaceId: child.workspaceId })}>
          {child.name}
        </Button>
      </Row>
      <Row gap="sm" align="center" wrap>
        {state && <Badge tone={state.tone}>{state.text}</Badge>}
        {child.contextPercent !== undefined && <Text size="sm" weight="semibold" tone={usageTone(child.contextPercent)}>{`${roundTo(child.contextPercent, 1)}%`}</Text>}
        {child.pr && <LinkButton link={child.pr} />}
        {child.sessions.length > 0 && (
          <Button size="xs" variant="ghost" icon={open ? 'collapse' : 'expand'} onPress={() => toggleChild(child.workspaceId)}>
            {`セッション ${child.sessions.length}件`}
          </Button>
        )}
      </Row>
      {open && child.sessions.map((session, i) => <SessionCard key={session.sessionId} session={session} index={i} />)}
    </Section>
  )
}

export default function Panel() {
  const value = read(answer)
  if (value === null) return <Text muted>読み込み中</Text>

  const { limits, agy = [], sessions, children = [] } = value
  const claudeLimits: LimitItem[] = [
    ...(limits?.fiveHour ? [{ label: '5時間', limit: limits.fiveHour, longReset: false }] : []),
    ...(limits?.sevenDay ? [{ label: '7日', limit: limits.sevenDay, longReset: true }] : []),
  ]
  const agyLimits: LimitItem[] = agy.map(({ label, limit }) => ({ label, limit, longReset: limit.resetsAt !== undefined && limit.resetsAt - Date.now() >= 86_400_000 }))

  return (
    <Stack gap="lg">
      {limits && <LimitsSection id="claude" title="Claude の利用枠" items={claudeLimits} />}
      {agyLimits.length > 0 && <LimitsSection id="agy" title="Antigravity の利用枠" items={agyLimits} />}
      {sessions.length === 0 ? (
        <EmptyState icon="gauge" title="このワークスペースのセッションが無い" />
      ) : (
        <Stack gap="sm">
          <Text weight="semibold">{`セッション ${sessions.length}件`}</Text>
          {sessions.map((session, i) => (
            <SessionCard key={session.sessionId} session={session} index={i} />
          ))}
        </Stack>
      )}
      {children.length > 0 && (
        <Stack gap="sm">
          <Text weight="semibold">{`子ワークツリー ${children.length}件`}</Text>
          {children.map(child => (
            <ChildCard key={child.workspaceId} child={child} />
          ))}
        </Stack>
      )}
    </Stack>
  )
}
