export {}

/** パネルのボタンの種類。`plan`・`planCandidate` の行き先は絶対パス、ほかは URL。 */
export type PanelLinkKind = 'app' | 'plan' | 'planCandidate' | 'notion' | 'linear' | 'issue' | 'pr'

export type PanelLink = { kind: PanelLinkKind; target?: string; label?: string; title?: string }

/** 利用枠1つぶん。時刻は epoch ミリ秒。 */
export type PanelLimit = { percent: number; projected?: number; resetsAt?: number }

export type PanelData = {
  version?: string
  latestVersion?: string
  context: { percent: number; tokens: number; window: number }
  cache?: { hitRatio: number; misses: number }
  fiveHour?: PanelLimit
  sevenDay?: PanelLimit
  links: PanelLink[]
}

/** nt-developer の mod がセッションごとに書く中身。時刻は epoch ミリ秒。 */
export type SessionFile = {
  sessionId: string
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

/** パネルに渡す答え。利用枠はアカウント全体で共通なので、5時間・7日ごとに一番新しい値を1つだけ持つ。 */
export type PanelAnswer = {
  limits?: { fiveHour?: PanelLimit; sevenDay?: PanelLimit }
  sessions: SessionView[]
}

declare module 'orca' {
  interface PluginRequests {
    /** フォーカス中のワークスペースのセッションと利用枠。 */
    'panel.get': { output: PanelAnswer }
    /** 計画書を Orca のエディタで開く。開けなければ Mac の既定のアプリで開く。 */
    'plan.open': { input: { path: string }; output: { opened: boolean } }
  }
  interface PluginPanelEvents {
    /** mod が書き直したときか、フォーカス中のワークスペースが変わったとき。 */
    'panel.changed': PanelAnswer
  }
}
