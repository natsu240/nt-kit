import { atom, Badge, Box, Button, EmptyState, type IconName, type OrcaNode, plugin, Progress, read, Row, set, shell, Stack, Text, type PanelContext } from 'orca'
import { basename, clockTime, dateTime, groupDigits, hitTone, isPlan, isWebUrl, projectedTone, remaining, roundTo, usageTone, windowLabel } from './band'
import type { PanelLimit, PanelLinkKind, PanelAnswer, PanelData, PanelLink, SessionView } from './protocol'

const answer = atom<PanelAnswer | null>(null)

/** 中身を読み直し、mod が書き直したときとワークスペースを切り替えたときに受け取る。 */
export function setup(ctx: PanelContext): void {
  ctx.subscriptions.push(plugin.on('panel.changed', payload => set(answer, payload)))
  void plugin.request('panel.get').then(payload => set(answer, payload))
}

const LINKS: Record<PanelLinkKind, { icon: IconName; text: (link: PanelLink) => string }> = {
  app: { icon: 'globe', text: () => 'ローカル' },
  plan: { icon: 'file-text', text: () => '計画書' },
  planCandidate: { icon: 'file', text: () => '計画書の候補' },
  notion: { icon: 'book', text: () => 'Notion' },
  linear: { icon: 'flag', text: link => link.label ?? 'Linear' },
  issue: { icon: 'info', text: link => `Issue ${link.label ?? ''}`.trim() },
  pr: { icon: 'branch', text: link => `PR ${link.label ?? ''}`.trim() },
}

function openLink(link: PanelLink): void {
  if (isPlan(link)) {
    if (link.target) void plugin.request('plan.open', { path: link.target })
    return
  }

  if (isWebUrl(link.target)) void shell.openExternal(link.target)
}

function LinkButton({ link }: { link: PanelLink }) {
  const { icon, text } = LINKS[link.kind]
  const canOpen = isPlan(link) ? link.target !== undefined : isWebUrl(link.target)

  return (
    <Button size="xs" variant="outline" icon={icon} tooltip={link.title ?? link.target} disabled={!canOpen} onPress={() => openLink(link)}>
      {text(link)}
    </Button>
  )
}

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
      <Row justify="between" align="center" wrap>
        <Row gap="sm" align="center">
          <Text size="sm" weight="semibold">キャッシュ</Text>
          {hit === undefined ? <Text size="sm" muted>まだ応答なし</Text> : <Badge tone={hitTone(hit)}>{`ヒット ${hit}%`}</Badge>}
          <Text size="sm" muted>{cache && cache.misses > 0 ? `ミス ${cache.misses} 回` : 'ミス無し'}</Text>
        </Row>
        {expiresAt !== undefined && <CacheTimer expiresAt={expiresAt} />}
      </Row>
    </Section>
  )
}

function CacheTimer({ expiresAt }: { expiresAt: number }) {
  if (expiresAt <= Date.now()) return <Text size="sm" weight="semibold" tone="warning">切れた</Text>

  return <Text size="sm" muted>{`切れるまで ${remaining(expiresAt - Date.now())}`}</Text>
}

function SessionCard({ session, index }: { session: SessionView; index: number }) {
  const { panel } = session
  const version = versionText(panel)

  return (
    <Box border="accent" radius="lg" padding="sm" background="card" gap="xs">
      <Row gap="sm" align="center">
        <Badge tone="accent">{String(index + 1)}</Badge>
        <Text size="sm" weight="semibold" truncate>{session.title}</Text>
        {session.stopped && <Badge tone="neutral">停止中</Badge>}
      </Row>
      <Row gap="sm" wrap>
        {version && <Text size="sm" muted>{version}</Text>}
        <Text size="sm" muted>{basename(session.cwd)}</Text>
      </Row>
      <UsageView session={session} />
      {panel.links.length > 0 && (
        <Row gap="xs" wrap>
          {panel.links.map(link => (
            <LinkButton key={`${link.kind}-${link.target ?? link.label ?? ''}`} link={link} />
          ))}
        </Row>
      )}
    </Box>
  )
}

export default function Panel() {
  const value = read(answer)
  if (value === null) return <Text muted>読み込み中</Text>

  const { limits, sessions } = value

  return (
    <Stack gap="lg">
      {limits && (
        <Stack gap="md">
          <Text weight="semibold">利用枠</Text>
          {limits.fiveHour && <LimitView label="5時間" limit={limits.fiveHour} longReset={false} />}
          {limits.sevenDay && <LimitView label="7日" limit={limits.sevenDay} longReset />}
        </Stack>
      )}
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
    </Stack>
  )
}
