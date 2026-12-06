/** 記録を積んだループ。メインのループでは agentId が無い。 */
export type RecordLoop = { agentId?: string }

/** typed は人がスラッシュコマンドで起動したもの。turn は起動したときのメインのループのターンの番号。 */
export type SkillRecord = RecordLoop & { skill: string; typed?: true; turn?: number }

export type ReadRecord = RecordLoop & { filePath: string }

/** Write・Edit・MultiEdit で書いたファイル。 */
export type WriteRecord = RecordLoop & { filePath: string }

/** answers は質問文から回答への対応。複数選択の回答はカンマ区切り。source は askOwn に渡した札で、判定に読むのは plan_confirm の確定の質問に付けた `plan-confirm` だけ。turn は聞いたときのメインのループのターンの番号。 */
export type QuestionRecord = RecordLoop & { questions: string[]; answers: Record<string, string>; source?: string; turn?: number }

/** 資料の横断検索で見つけた資料。open はその資料を開く手段、secret は秘密の値がありそうで開かせない資料。 */
export type FoundDoc = { source: string; title: string; url: string; open: string; snippet?: string; secret?: true }

export type GitOperation = {
  commit?: { sha: string; kind: 'committed' | 'amended' | 'cherry-picked'; branch?: string }
  push?: { branch: string }
  branch?: { ref: string; action: 'merged' | 'rebased' }
  pr?: {
    number: number
    url?: string
    action: 'created' | 'edited' | 'merged' | 'commented' | 'closed' | 'reopened' | 'ready' | 'draft' | 'auto-merge-enabled' | 'auto-merge-disabled'
  }
}

/** turn は実行したときのメインのループのターンの番号（`TurnRecord` の index）。 */
export type BashRecord = RecordLoop & { command: string; failed?: true; turn: number; gitOperation?: GitOperation }

/** メインのループで、人が最後に打った入力からの数え上げ。index は人が入力するたびに1つ進む。 */
export type TurnRecord = { index: number; prompt: string; webCalls: number; researched: boolean; agentCalls: number }

/** mod が開いた Orca 内蔵ブラウザのタブと、使い捨てのプロファイル。width・height は固定した画面サイズ。 */
export type BrowserTab = RecordLoop & { page: string; profile: string; width?: number; height?: number }

/** 続けて失敗した orca のブラウザ操作コマンドと、その回数。turn は数え始めたメインのループのターンの番号。 */
export type OrcaFailure = RecordLoop & { command: string; count: number; turn: number }

/** mod が起動した headless の Chrome のフォルダ。 */
export type HeadlessChrome = RecordLoop & { folder: string }

/** 記録した操作の対象の要素。Orca では role と name、headless の Chrome の手操作では CSS セレクタで持つ。 */
export type RecordedTarget = { role: string; name: string } | { selector: string }

/**
 * 記録したブラウザの操作1つ。do は orca のサブコマンドの名前で、flags はその `--名前` と値（値の無いフラグは null）。
 *
 * 要素を取るフラグ（`--element` 等）は flags に入れず targets に持つ。login は browser_login の引数、screenshot と録画の start は保存先のファイル名だけを持つ。
 */
export type RecordedStep =
  | { do: string; flags: Record<string, string | null>; targets?: Record<string, RecordedTarget> }
  | { do: 'login'; login: Record<string, string | boolean> }
  | { do: 'screenshot'; file: string; full?: boolean }
  | { do: 'video'; video: 'start'; file: string }
  | { do: 'video'; video: 'stop' }

/** browser_open か headless_chrome_start から始めた操作の記録。url は browser_open で開いた URL。 */
export type BrowserRecording = { start: { url?: string; width: number; height: number }; steps: RecordedStep[] }

/** 記録中のタブか Chrome。owner は page か Chrome のフォルダ。refs は直前の snapshot の要素、broken は記録できなかった操作。 */
export type RecordingState = RecordLoop & { owner: string; recording: BrowserRecording; refs?: Record<string, { role: string; name: string }>; broken?: string }

/** 差分とルールを照らす担当が返した違反1件。id は file・rule・text から作る。 */
export type RulesViolation = { id: string; file: string; line: number; rule: string; text: string; fix: string }

/** 反論しても違反とされ、人の判定を待つ違反。verdict は人が違反と判定したときだけ入る。 */
export type PendingViolation = RulesViolation & { rebuttal: string; verdict?: 'violation' }

/** コミットを止めた差分の鍵と、そのとき返した違反。 */
export type RulesDenial = { diffKey: string; violations: RulesViolation[] }

/** 送る前に本文を直した1箇所。 */
export type NkDeveloperFix = { path: string; what: string; before: string; after: string }

/** 資料の横断検索の1つの情報源の結果。open は資料の開き方、private は外に出す文章の根拠に書かせない情報源、local は探せなくても deep-review を止めない情報源。 */
export type NkDeveloperSourceResult = { source: string; label: string; open: string; docs: FoundDoc[]; error?: string; private?: true; local?: true }

/** from・to は YYYY-MM-DD。waitSeconds は MCP がつながるのを待つ秒数。 */
export type NkDeveloperSearch = { keywords: string[]; from?: string; to?: string; waitSeconds?: number }

/** URL だけで取得先が決まる仕様を取ってファイルに置いた結果。skipped はページが無い・権限が無い URL。 */
export type NkDeveloperSpecs = { files: { url: string; path: string }[]; searchOnly: string[]; failures: { url: string; reason: string }[]; skipped: { url: string; reason: string }[] }

/** 別のモデルに頼んだレビューの答え。limited は利用上限で止まったこと。 */
export type NkDeveloperSecondReview = { name: string; ok: boolean; text: string; error: string; ms: number; limited?: true }

/** PR の作成者の扱い。mergeable は自分の PR と同じくマージしてよいか、note は deep-review の「変更の持ち主」に添える注記。 */
export type NkDeveloperAuthor = { mergeable: boolean; note: string }

/** MCP の答え。isError はツールがエラーを返したこと、failure は呼べなかった理由、cancelled は signal で止めたこと。 */
export type NkDeveloperMcpText = { text: string; isError?: true; failure?: string; cancelled?: true }

/** nt-developer が他のプラグインへ出す窓口。search・specs・secondReview・author は汎用の分だけを返し、他のプラグインがイベントに hook して足す。 */
export type NkDeveloper = {
  search: (e: NkDeveloperSearch, options?: { signal?: AbortSignal }) => Promise<NkDeveloperSourceResult[]>
  specs: (e: { text: string; runDir: string }, options?: { signal?: AbortSignal }) => Promise<NkDeveloperSpecs>
  /** 別のモデルに頼むレビュー。categories は指摘の分類として答えに許す値。 */
  secondReview: (e: { projectRoot: string; mainRoot: string; runDir: string; prompt: string; categories: string[] }, options?: { signal?: AbortSignal }) => Promise<NkDeveloperSecondReview | null>
  /** PR の作成者の login ごとの扱い。 */
  author: (e: { login: string }) => Promise<NkDeveloperAuthor>
  /** skill の起動の結果に出す「今の状態」へ足す行。 */
  skillState: (e: { skill: string }) => Promise<string[]>
  /** 検索で当たった資料。秘密の値がありそうなら secret を付ける。 */
  doc: (e: { source: string; title: string; url: string; open: string; snippet?: string }) => Promise<FoundDoc>
  /** 候補のサーバーを順に呼んで本文を返す。つながるまで waitSeconds 待つ。 */
  mcpText: (e: { servers: string[]; tool: string; args: Record<string, unknown>; waitSeconds?: number }, options?: { signal?: AbortSignal }) => Promise<NkDeveloperMcpText>
  /** 人向けの文章で返る検索結果を読めたか確かめる。読めなければ error を返す。 */
  checkParsed: (e: { text: string; docs: FoundDoc[]; limit: number }) => Promise<{ docs: FoundDoc[]; error?: string }>
  /** tool.call で返す拒否を作り、止めたことを記録する。 */
  deny: (e: { tool: string; agentId?: string; mod: string; reason: string }) => Promise<{ deny: string }>
  /** 止める hook が落ちたときに返す拒否文。 */
  guardFailed: (e: { label: string; kind: string; message?: string }) => Promise<string>
  /** 文末に句点を足す。 */
  periods: (e: { path: string; text: string; complete?: boolean }) => Promise<{ text: string; fixes: NkDeveloperFix[] }>
  /** 行ごとの、コードブロックの中か・箇条書きか。 */
  lineKinds: (e: { lines: string[] }) => Promise<{ code: boolean[]; bullet: boolean[] }>
  /** 直した件数を画面に出し、Claude に知らせる文を返す。直していなければ undefined。 */
  announceFixes: (e: { service: string; fixes: NkDeveloperFix[] }) => Promise<string | undefined>
  toast: (e: { text: string }) => Promise<void>
  /** ターミナル画面か Orca の ChatUI で人が見ている起動か。 */
  attended: (e: { isInteractive: boolean }) => Promise<boolean>
  /** 持ち主宛ての通知を Orca の bot から Slack の DM へ届けるよう積む。積めなかった理由か、積めたら空文字を返す。 */
  notifyOwner: (e: { subject: string; body: string }) => Promise<string>
}

declare module 'claude-code' {
  interface EngineInterface {
    nkDeveloper: NkDeveloper
  }

  interface PluginState {
    'nt-developer': {
      skills: SkillRecord[]
      reads: ReadRecord[]
      writes: WriteRecord[]
      questions: QuestionRecord[]
      bashCommands: BashRecord[]
      /** このセッションでコメントか差分を読んだ PR（`<番号>:comments`・`<番号>:diff`。番号の無い呼び出しは current）。 */
      prReads: string[]
      turn: TurnRecord
      browserTabs: BrowserTab[]
      headlessChromes: HeadlessChrome[]
      browserRecordings: RecordingState[]
      orcaFailures: OrcaFailure[]
      /** 裏で `aws login` / `aws sso login` を起動した profile・その `sso_session`・起動した時刻（ミリ秒）。SSO セッションで起動したものは profile を持たない。 */
      awsLogins: { profile?: string; session?: string; startedAt: number }[]
      /** 一度止めて、2回目は通すコメント（ファイルパスとコメントの本文を改行でつないだもの）。 */
      commentApprovals: string[]
      /** 伏せた印を含むため一度止めて、2回目は通す書き込み（ファイルパスと書く本文を改行でつないだもの）。 */
      redactedWrites: string[]
      /** 前のターンのモデル。切り替えを見比べる。 */
      lastModel: string
      /** artifact_preview が組み立てた HTML の SHA-256。公開してよい HTML の照合に使う。 */
      artifactBuilds: string[]
      /** 型から作った Artifact の URL。 */
      artifactTypedUrls: string[]
      /** 型から作った Artifact へ公開したフォルダ。 */
      artifactTypedRoots: string[]
      /** 人が見ている起動か。session.start で書く。 */
      attended: boolean
      /** handoff の引き継ぎ文から取った、まだ /goal で張っていない完了条件。張ったら null にする。 */
      handoffGoal: string | null
      /** ワークツリーとブランチごとの、コミットを止めた差分と違反。 */
      rulesCheckDenied: Record<string, RulesDenial>
      /** ワークツリーとブランチごとの、人の判定を待つ違反。 */
      rulesCheckPending: Record<string, PendingViolation[]>
      /** ワークツリーとブランチごとの、deep-review でルールと照らした行の鍵。 */
      rulesChecked: Record<string, string[]>
    }
  }
}
