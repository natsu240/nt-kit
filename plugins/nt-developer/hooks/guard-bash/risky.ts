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

const CLAUDE_PRINT = atCommandHead(`claude${SP}+-p(${SP}|$)`)
const CLAUDE_FLAGS = atCommandHead(`claude(${SP}[^;&|\\n]*)?${SP}(--debug|--dangerously-skip-permissions|--remote-control|remote-control)(${SP}|$)`)

/** ディスク破壊系なら拒否文を返す。 */
export function hardDenial(stripped: string): string | undefined {
  return HARD_DENIALS.find(([re]) => re.test(stripped))?.[1]
}

/** claude の子プロセスなら拒否文を返す。 */
export function blockedPattern(stripped: string): string | undefined {
  if (CLAUDE_FLAGS.test(stripped)) {
    return '🚫 Bash から claude CLI を子プロセスとして起動する行為(--debug / --dangerously-skip-permissions / remote-control)は禁止。claude mcp / claude plugin 等の既存許可コマンドは対象外。'
  }
  if (CLAUDE_PRINT.test(stripped)) {
    return '🚫 この形の claude -p はプロンプトを取り出せないので、使い捨てのワークツリーの Orca のチャットへ移せない。プロンプトを引数で渡す `claude -p "<プロンプト>"` の形で打ち直せ。'
  }
  return undefined
}
