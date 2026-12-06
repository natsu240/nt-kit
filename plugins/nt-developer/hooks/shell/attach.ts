/** `--attach '<パス>#<説明>'` のパス。gh は最後の `#` より後を説明として扱う。 */
const attachPath = (attach: string) => {
  const hash = attach.lastIndexOf('#')
  return hash === -1 ? attach : attach.slice(0, hash)
}

/** 本文の `](<パス>)` に現れない attach。gh はこれらの本文の行を書き換えず、画像を本文の末尾に付け足す。 */
export function unreferencedAttachments(body: string, attach: readonly string[]): string[] {
  return attach.filter(a => !body.includes(`](${attachPath(a)})`))
}

/** 食い違った attach を知らせる文。何も書いていないことを伝える。 */
export function unreferencedMessage(target: string, unreferenced: readonly string[]): string {
  const lines = unreferenced.map(a => `- ${a}（本文に ![説明](${attachPath(a)}) が無い）`)
  return `${target} の本文に無いパスの attach があるので、何も書いていない。本文の ![説明](<パス>) と attach のパスを同じ文字列にして送り直せ:\n${lines.join('\n')}`
}
