import type { EngineInterface } from 'claude-code'

/** google-workspace の MCP に保存した資格情報のうち、最後に更新したアカウント。無ければ空文字。 */
export async function googleAccount($: EngineInterface): Promise<string> {
  const dir = `${(await $.env.get('HOME')) ?? ''}/.google_workspace_mcp/credentials`
  const entries = (await $.fs.list(dir).catch(() => [])).filter(e => e.name.endsWith('.json') && e.name !== 'oauth_states.json')
  const stats = await Promise.all(entries.map(async e => ({ name: e.name.replace(/\.json$/, ''), mtime: (await $.fs.stat(`${dir}/${e.name}`).catch(() => undefined))?.mtimeMs ?? 0 })))

  return stats.sort((a, b) => b.mtime - a.mtime)[0]?.name ?? ''
}
