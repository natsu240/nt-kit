/** 値だけを伏せる秘密の形。名前や前置きは残し、何が伏せられたかを読めるようにする。 */
const SECRET_PATTERNS: readonly [RegExp, string][] = [
  [/-----BEGIN ([A-Z0-9 ]*)PRIVATE KEY-----[\s\S]*?(-----END \1PRIVATE KEY-----|$)/g, '[REDACTED:private-key]'],
  [/\b(AKIA|ASIA)[0-9A-Z]{16}\b/g, '[REDACTED:aws-key]'],
  [/\b(gh[pousr])_[A-Za-z0-9]{36,}\b/g, '[REDACTED:gh-token]'],
  [/\bgithub_pat_[A-Za-z0-9_]{20,}/g, '[REDACTED:gh-token]'],
  [/\bxox[abposr]-[A-Za-z0-9-]{10,}/g, '[REDACTED:slack-token]'],
  [/\bxapp-[0-9]-[A-Za-z0-9-]{10,}/g, '[REDACTED:slack-token]'],
  [/\bsk-ant-[A-Za-z0-9_-]{20,}/g, '[REDACTED:anthropic-key]'],
  [/\bsk-(proj-)?[A-Za-z0-9_-]{32,}/g, '[REDACTED:openai-key]'],
  [/\b(sk|rk)_live_[A-Za-z0-9]{20,}/g, '[REDACTED:stripe-key]'],
  [/\bAIza[0-9A-Za-z_-]{35}/g, '[REDACTED:google-key]'],
  [/\bya29\.[0-9A-Za-z_-]{20,}/g, '[REDACTED:google-token]'],
  [/\bGOCSPX-[0-9A-Za-z_-]{20,}/g, '[REDACTED:google-secret]'],
  [/\beyJ[A-Za-z0-9_-]{10,}\.eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}/g, '[REDACTED:jwt]'],
]

/** `NAME=値`・`name: 値` の形で、名前が秘密を指す行の値。 */
const NAMED_SECRET = /\b([A-Za-z0-9_]*(?:TOKEN|SECRET|PASSWORD|PASSWD|API_KEY|APIKEY|ACCESS_KEY|PRIVATE_KEY|CLIENT_SECRET)[A-Za-z0-9_]*)(["']?[ \t]*[=:][ \t]*)(["']?)([^\s"']{8,})\3/gi

/** URL に埋め込んだ認証情報のパスワード。 */
const URL_PASSWORD = /\b([a-z][a-z0-9+.-]*:\/\/[^\s/:@]+:)([^\s/@]+)@/gi

/** 文の中の秘密を伏せた文。 */
export function redact(text: string): string {
  let masked = text
  for (const [pattern, mark] of SECRET_PATTERNS) masked = masked.replace(pattern, mark)
  masked = masked.replace(NAMED_SECRET, (all, name: string, sep: string, quote: string, value: string) => (value.startsWith('[REDACTED') ? all : `${name}${sep}${quote}[REDACTED]${quote}`))

  return masked.replace(URL_PASSWORD, '$1[REDACTED]@')
}
