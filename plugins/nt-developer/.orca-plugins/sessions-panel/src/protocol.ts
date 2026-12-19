export {}

/** パネルのボタンの種類。行き先は URL。 */
export type PanelLinkKind = 'app' | 'pr'

export type PanelLink = { kind: PanelLinkKind; target?: string; label?: string; title?: string }

/** 利用枠1つぶん。時刻は epoch ミリ秒。 */
export type PanelLimit = { percent: number; projected?: number; resetsAt?: number }

export type PanelData = {
  version?: string
  latestVersion?: string
  context: { percent: number; tokens: number; window: number }
  /** `misses` は Claude のセッションだけが持つ。 */
  cache?: { hitRatio: number; misses?: number }
  fiveHour?: PanelLimit
  sevenDay?: PanelLimit
  links: PanelLink[]
}

/** セッション1つの中身。Claude Code のものは nt-developer の mod が書き、Antigravity チャットのものは worker が Orca の DB から作る。時刻は epoch ミリ秒。 */
export type SessionFile = {
  sessionId: string
  /** 無ければ Claude Code。 */
  agent?: 'antigravity'
  cwd: string
  branch?: string
  workspaceId?: string
  terminalId?: string
  /** Orca の Chat の ID。 */
  orcaSessionId?: string
  /** Orca の Chat のタブ名。 */
  title?: string
  startedAt: number
  updatedAt: number
  /** claude が終わった時刻。 */
  endedAt?: number
  cacheExpiresAt?: number
  /** `panel` の利用枠を Claude Code が受け取った時刻。 */
  limitsMeasuredAt?: number
  panel: PanelData
}

/** パネルに出すセッション1つ。`title` はカードの見出し、`stopped` は Chat が開いたまま claude が動いていないもの。 */
export type SessionView = SessionFile & { title: string; stopped?: boolean }

/** 子ワークツリーのエージェントの状態。Orca の `workspace.list` の `status.state` のうち、進捗として出すもの。 */
export type ChildState = 'working' | 'permission' | 'done'

/** フォーカス中のワークスペースから worktree_start で作った子ワークツリー1つ。`contextPercent` は動いているセッションのうち更新が一番新しいもののコンテキストの使用率。 */
export type ChildView = {
  workspaceId: string
  name: string
  state?: ChildState
  pr?: PanelLink
  contextPercent?: number
  sessions: SessionView[]
}

/** Antigravity CLI（agy）の利用枠1つ。`label` は窓の名前か、窓が分からなければ agy の付けた名前。 */
export type AgyLimit = { label: string; limit: PanelLimit }

/** パネルに渡す答え。利用枠はアカウント全体で共通なので、5時間・7日ごとに一番新しい値を1つだけ持つ。`agy` は `agy usage --json` の利用枠。 */
export type PanelAnswer = {
  limits?: { fiveHour?: PanelLimit; sevenDay?: PanelLimit }
  agy?: AgyLimit[]
  sessions: SessionView[]
  children?: ChildView[]
}

declare module 'orca' {
  interface PluginRequests {
    /** フォーカス中のワークスペースのセッションと利用枠。 */
    'panel.get': { output: PanelAnswer }
    /** 子ワークツリーのワークスペースへ切り替える。今出している子だけを開く。 */
    'workspace.open': { input: { workspaceId: string }; output: { opened: boolean } }
  }
  interface PluginPanelEvents {
    /** mod が書き直したときか、フォーカス中のワークスペースが変わったとき。 */
    'panel.changed': PanelAnswer
  }
}
