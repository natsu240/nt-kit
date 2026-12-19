import { SP } from '../shell/command'
import { stripQuoted } from '../shell/strip'

// ブラウザを操作する orca のサブコマンドだけ。terminal / worktree / open / computer は対象外。
export const ORCA_BROWSER = 'goto|back|forward|reload|snapshot|screenshot|full-screenshot|pdf|capture|viewport|cookie|get|is|click|dblclick|hover|focus|check|uncheck|clear|fill|select|type|inserttext|keypress|scroll|scrollintoview|upload|wait|eval|console|network|tab|mouse|find|drag|set|clipboard|dialog|storage|download|highlight|exec'
const COMMAND_START = `(?:^|[;&|(\`])${SP}*(?:[A-Za-z_][A-Za-z0-9_]*=[^ \\t\\n]*${SP}+)*`
const AGENT_BROWSER = new RegExp(`${COMMAND_START}agent-browser(${SP}|$)`, 'm')
const ORCA_BROWSER_COMMAND = new RegExp(`${COMMAND_START}orca${SP}+(${ORCA_BROWSER})(${SP}|$)`, 'm')

export type BrowserCommand = { kind: 'always'; target: string } | { kind: 'orca'; target: string }

/** ブラウザ操作のコマンドを分ける。agent-browser は常に止め、orca のブラウザ操作は自分のタブの外を触るかを見る。 */
export function browserCommand(command: string): BrowserCommand | undefined {
  const stripped = stripQuoted(command)
  if (AGENT_BROWSER.test(stripped)) return { kind: 'always', target: 'agent-browser コマンド' }
  if (ORCA_BROWSER_COMMAND.test(stripped)) return { kind: 'orca', target: 'orca のブラウザ操作コマンド' }
  return undefined
}

export function agentBrowserDenial(target: string): string {
  return `🚫 ${target} は使えません。ブラウザ操作は Orca 内蔵ブラウザで行います。orca のブラウザ操作コマンドで操作しろ。`
}
