import { atCommandHead, GIT_SUB, SP } from '../shell/command'

const HARD_DENIALS: readonly [RegExp, string][] = [
  [/:[ \t]*\(\)[ \t]*\{[^}]*:[ \t]*\|[ \t]*:[^}]*\}[ \t]*;[ \t]*:/, '🚫 [HARD DENY] fork bomb を検出。実行を拒否した。'],
  [atCommandHead(`dd${SP}[^|;&\\n]*of=/dev/(r?disk|sd|nvme|hd|vd)`), '🚫 [HARD DENY] dd で生デバイス(/dev/...)へ書き込もうとしている。ディスク破壊のため拒否。必要なら自分のターミナルで実行しろ。'],
  [atCommandHead(`mkfs(\\.[a-z0-9]+)?(${SP}|$)`), '🚫 [HARD DENY] mkfs によるフォーマットは拒否。'],
  [atCommandHead(`fdisk${SP}+-[a-zA-Z]*[eiuy]`), '🚫 [HARD DENY] fdisk のパーティション編集/初期化は拒否。'],
  [atCommandHead(`diskutil${SP}[^|;&\\n]*(eraseDisk|eraseVolume|reformat|partitionDisk|zeroDisk|randomDisk|secureErase|eraseOptical|destroyDisk|deleteContainer|deleteVolume|resetFusion|enableFusion)`), '🚫 [HARD DENY] diskutil のディスク消去/再パーティションは拒否。必要なら自分のターミナルで実行しろ。'],
  [atCommandHead(`newfs_(apfs|hfs|msdos|exfat|udf)(${SP}|$)`), '🚫 [HARD DENY] newfs_* によるフォーマットは拒否。'],
  [atCommandHead(`asr${SP}[^|;&\\n]*(restore|--erase)`), '🚫 [HARD DENY] asr によるディスク復元/消去は拒否。'],
  [/>[ \t]*\/dev\/(r?disk[0-9]|sd[a-z]|nvme[0-9]|hd[a-z]|vd[a-z])/, '🚫 [HARD DENY] 生デバイス(/dev/...)へのリダイレクトは拒否。'],
]

const HEREDOC_WRITE = /(cat|tee)[ \t]*>>?[ \t]*[^ \t\n]+[ \t]*<</
const CHECKOUT_FILES = atCommandHead(`${GIT_SUB}checkout${SP}[^;&|\\n]*${SP}--(${SP}|$)`)
const RESTORE_SOURCE = atCommandHead(`${GIT_SUB}restore${SP}+.*--source`)
const PR_REF_TO_BRANCH = atCommandHead(`${GIT_SUB}fetch${SP}[^;&|\\n]*${SP}\\+?(refs/)?pull/[0-9]+/(head|merge):[^ \\t\\n;&|]`)
const CLAUDE_PRINT = atCommandHead(`claude${SP}+-p(${SP}|$)`)
const CLAUDE_FLAGS = atCommandHead(`claude(${SP}[^;&|\\n]*)?${SP}(--debug|--dangerously-skip-permissions|--remote-control|remote-control)(${SP}|$)`)

/** ディスク破壊系なら拒否文を返す。 */
export function hardDenial(stripped: string): string | undefined {
  return HARD_DENIALS.find(([re]) => re.test(stripped))?.[1]
}

/** 他 ref からワークツリーへファイルを展開する形なら、その ref を返す。 */
function explodedRef(stripped: string): string | undefined {
  const checkout = stripped.match(CHECKOUT_FILES)?.[0]
  if (checkout !== undefined) {
    for (const token of checkout.slice(checkout.indexOf('checkout') + 'checkout'.length).split(/\s+/).filter(t => t !== '')) {
      if (token === '--') return undefined
      if (!token.startsWith('-')) return token
    }
    return undefined
  }
  if (RESTORE_SOURCE.test(stripped)) return stripped.match(/--source[= ]+(\S+)/)?.[1]
  return undefined
}

/** ヒアドキュメント書き込み・他 ref の展開・PR の ref からのブランチ作成・claude の子プロセスなら拒否文を返す。 */
export function blockedPattern(command: string, stripped: string): string | undefined {
  if (HEREDOC_WRITE.test(stripped)) return '🚫 ヒアドキュメントによる一時ファイル書き込みは禁止。新規は Write、追記は Edit ツールを使え。'
  const ref = explodedRef(stripped)
  if (ref !== undefined && !/^(HEAD|HEAD~.*|HEAD\^.*|@)$/.test(ref)) {
    return '🚫 他ブランチ/コミットからワークツリーへのファイル展開は禁止。gh pr diff / git show <ref>:<path> / git worktree を使え。'
  }
  if (PR_REF_TO_BRANCH.test(stripped)) {
    return '🚫 PR の ref からローカルブランチを作るな。読むだけのブランチが手元に残る。`git fetch origin pull/<番号>/head` のあと `git show FETCH_HEAD:<パス>` で読め（差分は `gh pr diff <番号>`）。'
  }
  if (CLAUDE_PRINT.test(stripped) && !command.includes('/goal')) {
    return '🚫 Bash から claude CLI を子プロセスとして起動する行為(-p)は禁止。動作確認が必要なら既存のコード・ドキュメント調査で済ませろ。/goal を伴う起動だけ例外で許可される。claude mcp / claude plugin 等の既存許可コマンドは対象外。'
  }
  if (CLAUDE_FLAGS.test(stripped)) {
    return '🚫 Bash から claude CLI を子プロセスとして起動する行為(--debug / --dangerously-skip-permissions / remote-control)は禁止。/goal を伴う -p 起動でもこの3フラグは対象外。claude mcp / claude plugin 等の既存許可コマンドは対象外。'
  }
  return undefined
}

const PARTIAL_READER = /(^|[\s/;&|])(grep|head|tail|sed|awk)(\s|$)/
const LOCATE_ONLY_FLAG = /(^|\s)(--recursive|--files-with-matches|--files-without-match|--count|-[a-zA-Z]*[rRlLc])/
const SMALL_FILE_BYTES = 102_400

export type FileProbe = {
  /** パスが既存のファイルならその大きさ、そうでなければ undefined。 */
  sizeOf: (path: string) => Promise<number | undefined>
  /** このループで範囲指定なしに Read 済みか。 */
  wasRead: (path: string) => Promise<boolean>
  home: string
}

/** 小さいファイルから grep/head/tail/sed/awk で行を取り出す形なら拒否文を返す（どこにあるかだけを返す grep・100KB 以上を含むものは除く）。 */
export async function partialReadDenial(stripped: string, probe: FileProbe): Promise<string | undefined> {
  if (!PARTIAL_READER.test(stripped)) return undefined
  const small: string[] = []
  const alreadyRead: string[] = []
  let foundBig = false
  for (const segment of stripped.split(/&&|\|\||;|\||\n/)) {
    if (!PARTIAL_READER.test(segment)) continue
    if (/(^|[\s/;&|])grep(\s|$)/.test(segment) && LOCATE_ONLY_FLAG.test(segment)) continue
    for (const raw of segment.split(/\s+/).filter(w => w !== '')) {
      let word = raw.replace(/^'|'$/g, '').replace(/^"|"$/g, '')
      if (word.startsWith('~/')) word = `${probe.home}/${word.slice(2)}`
      const size = await probe.sizeOf(word)
      if (size === undefined) continue
      if (size >= SMALL_FILE_BYTES) {
        foundBig = true
        continue
      }
      if (await probe.wasRead(word)) alreadyRead.push(word)
      else small.push(`${word}（約${Math.floor(size / 1024)}KB）`)
    }
  }
  if (foundBig || small.length + alreadyRead.length === 0) return undefined
  if (alreadyRead.length > 0) return `🚫 ${alreadyRead.join(', ')} は既にこのセッションで Read 済みだ。行番号は直前の Read 出力に付いている。読み直すな。`
  return `🚫 ${small.join(', ')} から grep/head/tail/sed/awk で内容の行を取り出すな。Read ツールで全文読め（複数あるなら1つずつ Read しろ）。どこに何件あるかだけを知りたいなら grep の -l / -L / -c / -r / -R は許可される。100KB以上のログ/JSONL への grep も許可される。`
}
