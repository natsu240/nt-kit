import type { ApiContentBlock, EngineInterface, Register } from 'claude-code'

const DOORS = ['tool-result', 'tool-message', 'attachment', 'delivery', 'hook-context'] as const

/** `$.session.redact` が1回に受け取れる文字数。 */
const REDACT_LIMIT = 100_000

/** text の from から切る位置。シークレットを割らないよう、上限の手前の最後の改行の後で切り、閉じていない `-----BEGIN` があればその行の前で切る。 */
function cutAt(text: string, from: number): number {
  const end = from + REDACT_LIMIT
  if (end >= text.length) return text.length

  const chunk = text.slice(from, end)
  const lineEnd = chunk.lastIndexOf('\n') + 1
  if (lineEnd === 0) return end

  const begin = chunk.lastIndexOf('-----BEGIN', lineEnd)
  const beginLine = chunk.lastIndexOf('\n', begin) + 1
  const isOpen = begin !== -1 && !chunk.slice(begin, lineEnd).includes('-----END') && beginLine > 0

  return from + (isOpen ? beginLine : lineEnd)
}

async function redactText($: EngineInterface, text: string): Promise<string> {
  let masked = ''
  for (let at = 0; at < text.length; ) {
    const to = cutAt(text, at)
    masked += await $.session.redact(text.slice(at, to))
    at = to
  }

  return masked
}

/** text ブロックと tool_result の content の文字列を伏せる。何も変わらなければ受け取ったブロックを返す。 */
async function redactBlock($: EngineInterface, block: ApiContentBlock): Promise<ApiContentBlock> {
  if (block.type === 'text' && typeof block.text === 'string') {
    const text = await redactText($, block.text)
    return text === block.text ? block : { ...block, text }
  }

  if (block.type !== 'tool_result') return block
  if (typeof block.content === 'string') {
    const content = await redactText($, block.content)
    return content === block.content ? block : { ...block, content }
  }

  if (!Array.isArray(block.content)) return block

  const inner = await redactBlocks($, block.content as ApiContentBlock[])
  return inner === block.content ? block : { ...block, content: inner }
}

/** 伏せたブロックの並び。何も変わらなければ受け取った並びを返す。 */
async function redactBlocks($: EngineInterface, blocks: ApiContentBlock[]): Promise<ApiContentBlock[]> {
  const masked: ApiContentBlock[] = []
  for (const block of blocks) masked.push(await redactBlock($, block))

  return masked.some((b, i) => b !== blocks[i]) ? masked : blocks
}

export const register: Register = on => {
  on('session.append', { door: [...DOORS] }, async ($, e, next) => {
    const content = await redactBlocks($, e.message.content)
    return next(content === e.message.content ? e : { ...e, message: { ...e.message, content } })
  }).catch(($, e, next) => next(e))

  // 画像と一緒に送られたファイルの文は session.append で書き換えられないので、ここで伏せる。
  on('prompt.attachment', async ($, e, next) => {
    const text = await redactText($, e.text)
    return next(text === e.text ? e : { ...e, text })
  }).catch(($, e, next) => next(e))
}
