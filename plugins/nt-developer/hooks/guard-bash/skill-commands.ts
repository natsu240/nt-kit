import { atCommandHead, SP } from '../shell/command'
import { stripQuoted } from '../shell/strip'

// ブラウザを操作する orca のサブコマンドだけ。terminal / worktree / open / computer は対象外。
export const ORCA_BROWSER = 'goto|back|forward|reload|snapshot|screenshot|full-screenshot|pdf|capture|viewport|cookie|get|is|click|dblclick|hover|focus|check|uncheck|clear|fill|select|type|inserttext|keypress|scroll|scrollintoview|upload|wait|eval|console|network|tab|mouse|find|drag|set|clipboard|dialog|storage|download|highlight|exec'
const COMMAND_START = `(?:^|[;&|(\`])${SP}*(?:[A-Za-z_][A-Za-z0-9_]*=[^ \\t\\n]*${SP}+)*`
const AGENT_BROWSER = new RegExp(`${COMMAND_START}agent-browser(${SP}|$)`, 'm')
const ORCA_BROWSER_COMMAND = new RegExp(`${COMMAND_START}orca${SP}+(${ORCA_BROWSER})(${SP}|$)`, 'm')

export type BrowserCommand = { kind: 'always'; target: string } | { kind: 'gated'; target: string }

/** ブラウザ操作のコマンドを分ける。agent-browser は常に止め、orca のブラウザ操作は skill の起動を求める。 */
export function browserCommand(command: string): BrowserCommand | undefined {
  const stripped = stripQuoted(command)
  if (AGENT_BROWSER.test(stripped)) return { kind: 'always', target: 'agent-browser コマンド' }
  if (ORCA_BROWSER_COMMAND.test(stripped)) return { kind: 'gated', target: 'orca のブラウザ操作コマンド' }
  return undefined
}

export function agentBrowserDenial(target: string): string {
  return `🚫 ${target} は使えません。ブラウザ操作は Orca 内蔵ブラウザで行います。Skill ツールで nt-developer:browser-operation を起動し、orca のブラウザ操作コマンドで操作しろ。`
}

const OTEL_ES = /(localhost|127\.0\.0\.1):9200\/([^\s"']*(otel|claude-)|_)/
const HTTP_CLIENT = atCommandHead(`(curl|wget|http|https|xh)(${SP}|$)`)

/** OTel の記録が入るインデックスか全インデックスを HTTP クライアントで叩くか（他の個別インデックス・設定ファイルの grep は除く）。 */
export function isOtelElasticsearchRequest(command: string): boolean {
  return OTEL_ES.test(command) && HTTP_CLIENT.test(stripQuoted(command))
}
