import type { Register } from 'claude-code'

const WRITE_TOOLS = /^(Write|Edit|MultiEdit)$/

/** Orca の bot の SOUL.md のパスなら bot のフォルダ名を返す。 */
export function soulFolder(path: string, home: string): string | undefined {
  const absolute = path.startsWith('~/') ? `${home}${path.slice(1)}` : path
  const prefix = `${home}/.orca/bots/`
  if (home === '' || !absolute.startsWith(prefix)) return undefined

  const rest = absolute.slice(prefix.length).split('/')
  if (rest.length !== 2 || rest[1] !== 'SOUL.md' || rest[0] === '' || rest[0] === '..') return undefined

  return rest[0]
}

function denial(folder: string, pluginRoot: string): string {
  return [
    `🚫 Orca の bot の SOUL.md を直接書き換えるな。正本は nt-kit の bot の定義（plugins/ の下の bots/${folder}/SOUL.md）で、マージ後の次のセッションの開始時に nt-setup の sync が bot へ書き戻す。`,
    '   bot のチャットで動いているなら、nt-kit で worker を起こし、正本の SOUL.md を直す PR を作らせろ。それ以外なら nt-kit のワークツリーで正本を直して PR にしろ。',
    `   bot の SOUL.md を正本の中身に戻したいだけなら、\`node ${pluginRoot}/skills/setup/scripts/setup.ts reset-soul ${folder}\` を実行しろ。`,
    '   MEMORY.md・memory/ はこの hook では止めていない。書いてよいかは bot の SOUL.md に従え。',
  ].join('\n')
}

export const register: Register = on => {
  on('tool.call', { tool: WRITE_TOOLS }, async ($, e, next) => {
    const path = (e as unknown as { file_path?: unknown }).file_path
    const folder = typeof path === 'string' ? soulFolder(path, (await $.env.get('HOME')) ?? '') : undefined

    return folder === undefined ? next(e) : { deny: denial(folder, $.plugin.root) }
  })
}
