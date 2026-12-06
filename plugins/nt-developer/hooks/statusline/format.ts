/** 1つの項目の中の、同じ色・同じリンク先が続く部分。 */
export type Segment = { text: string; color?: string; href?: string }

/** 横に並べて、収まらなければ次の行へ送る単位。 */
export type Item = Segment[]

const WEEKDAYS = ['日', '月', '火', '水', '木', '金', '土']
const BAR_CELLS = 20
const BAR_PARTS = ['', '▏', '▎', '▍', '▌', '▋', '▊', '▉']

/** `claude-opus-5-5[1m]` のようなモデルの ID を `Opus 5.5` の形にする。読めない ID はそのまま返す。 */
export function displayModel(id: string): string {
  const m = /^claude-([a-z]+)-(\d+)(?:-(\d+))?/.exec(id)
  if (!m) return id
  const [, name = '', major = '', minor] = m
  return `${name.charAt(0).toUpperCase()}${name.slice(1)} ${major}${minor ? `.${minor}` : ''}`
}

/** 小数点以下を指定の桁で丸めた数を、末尾の0を付けずに文字にする。 */
export function roundTo(value: number, digits: number): string {
  const scale = 10 ** digits
  return String(Math.round(value * scale) / scale)
}

/** 3桁ごとにカンマを入れる。 */
export function groupDigits(value: number): string {
  return String(Math.trunc(value)).replace(/\B(?=(\d{3})+$)/g, ',')
}

/** コンテキストの上限を、1万で割り切れるときは `100万` の形にする。 */
export function windowLabel(size: number): string {
  return size % 10000 === 0 ? `${size / 10000}万` : String(size)
}

/** 使用率に応じた色。高いほど赤に近づく。 */
export function usageColor(percent: number): string {
  if (Math.floor(percent) >= 90) return 'red'
  if (Math.floor(percent) >= 70) return 'yellow'
  return 'green'
}

/** ヒット率に応じた色。低いほど赤に近づく。 */
export function hitColor(percent: number): string {
  if (Math.floor(percent) >= 80) return 'green'
  if (Math.floor(percent) >= 40) return 'yellow'
  return 'red'
}

/** 20セル × 8段階の部分ブロックで使用率を描く。 */
export function contextBar(percent: number): string {
  const steps = Math.min(BAR_CELLS * 8, Math.max(0, Math.round(percent * 1.6)))
  const filled = Math.floor(steps / 8)
  const part = steps % 8
  const empty = Math.max(0, BAR_CELLS - filled - (part > 0 ? 1 : 0))
  return '█'.repeat(filled) + BAR_PARTS[part] + '░'.repeat(empty)
}

/** 秒数を `4日15時間39分03秒` の形にする。 */
export function jpDuration(seconds: number): string {
  const s = Math.max(0, Math.trunc(seconds))
  const d = Math.floor(s / 86400)
  const h = Math.floor((s % 86400) / 3600)
  const m = Math.floor((s % 3600) / 60)
  const sec = s % 60
  const two = (n: number) => String(n).padStart(2, '0')
  if (d > 0) return `${d}日${two(h)}時間${two(m)}分${two(sec)}秒`
  if (h > 0) return `${h}時間${two(m)}分${two(sec)}秒`
  if (m > 0) return `${m}分${two(sec)}秒`
  return `${sec}秒`
}

/** epoch 秒をこの Mac のタイムゾーンで `HH:MM` にする。 */
export function clockTime(epochSeconds: number): string {
  const date = new Date(epochSeconds * 1000)
  return `${String(date.getHours()).padStart(2, '0')}:${String(date.getMinutes()).padStart(2, '0')}`
}

/** epoch 秒をこの Mac のタイムゾーンで `10/23(金) 12:00` にする。 */
export function dateTime(epochSeconds: number): string {
  const date = new Date(epochSeconds * 1000)
  const md = `${String(date.getMonth() + 1).padStart(2, '0')}/${String(date.getDate()).padStart(2, '0')}`
  return `${md}(${WEEKDAYS[date.getDay()]}) ${clockTime(epochSeconds)}`
}
