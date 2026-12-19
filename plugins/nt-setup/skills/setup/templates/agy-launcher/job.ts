import { existsSync, lstatSync, mkdirSync, readlinkSync, readdirSync, renameSync, rmSync, statSync, symlinkSync } from 'node:fs'
import type { Job, Setup } from '../../scripts/setup.ts'

const paths = (s: Setup) => ({
  link: `${s.home}/.local/bin/agy`,
  real: `${s.home}/.local/share/agy/agy`,
  launcher: `${s.home}/.local/share/agy/agy-launcher.sh`,
})

const readlink = (path: string): string => {
  try {
    return readlinkSync(path)
  } catch {
    return ''
  }
}

const isExecutable = (path: string): boolean => ((statSync(path, { throwIfNoEntry: false })?.mode ?? 0) & 0o111) !== 0

// ~/.local/bin/agy が本物の agy（install スクリプトで入れ直した分も）なら ~/.local/share/agy へ移し、起動スクリプトへのリンクに替える。
function adopt(s: Setup): boolean {
  const { link, real, launcher } = paths(s)
  if (readlink(link) === launcher) return true

  const entry = lstatSync(link, { throwIfNoEntry: false })
  if (entry?.isFile()) renameSync(link, real)
  if (!isExecutable(real)) return false

  rmSync(link, { force: true })
  symlinkSync(launcher, link)
  console.log(`agy を起動スクリプト経由にした: ${link} → ${launcher}`)

  return true
}

export default {
  description: 'Google Antigravity CLI（agy）を起動するたびに最新にしてから起動する',
  files: [['agy-launcher.sh', '~/.local/share/agy/agy-launcher.sh', '755']],
  postInstall: s => {
    const { link, real } = paths(s)
    mkdirSync(`${s.home}/.local/bin`, { recursive: true })
    if (!adopt(s)) s.die(`agy が ${link} にも ${real} にも無い。agy の install スクリプトで入れてから登録し直せ`)
  },
  check: s => {
    adopt(s)
  },
  uninstall: s => {
    const { link, real, launcher } = paths(s)
    if (readlink(link) !== launcher) return

    rmSync(link, { force: true })
    if (isExecutable(real)) {
      renameSync(real, link)
      console.log(`本物の agy を戻した: ${link}`)
    }

    const dir = `${s.home}/.local/share/agy`
    for (const name of existsSync(dir) ? readdirSync(dir) : []) {
      if (/^agy\..*\.old$/.test(name)) rmSync(`${dir}/${name}`, { force: true })
    }
  },
} satisfies Job
