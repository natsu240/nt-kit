// Antigravity の MCP サーバー doc_search の入口。nt-developer の hooks の TypeScript を、拡張子を省いた import を解いて読み込む。
import { existsSync } from 'node:fs'
import { registerHooks } from 'node:module'
import { homedir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

registerHooks({
  resolve(specifier, context, next) {
    if (/^\.\.?\//.test(specifier) && !/\.[cm]?[jt]s$/.test(specifier) && context.parentURL?.startsWith('file:')) {
      const base = fileURLToPath(new URL(specifier, context.parentURL))
      const found = [`${base}.ts`, `${base}/index.ts`].find(p => existsSync(p))
      if (found !== undefined) return { url: pathToFileURL(found).href, shortCircuit: true }
    }
    return next(specifier, context)
  },
})

const { googleAccount, githubOwner, docSearchTool } = await import('./doc-search.ts')
const { serve, StdioClient } = await import('./mcp-stdio.ts')

const here = dirname(fileURLToPath(import.meta.url))
const pluginsDir = process.env.NT_ANTIGRAVITY_PLUGINS_DIR || join(homedir(), '.gemini/config/plugins')
const googleCommand = process.env.NT_INTERNAL_SEARCH_GOOGLE_COMMAND?.split(' ') ?? ['uvx', 'workspace-mcp==2.7.1', '--tools', 'gmail', 'drive', 'chat']
const google = new StdioClient(googleCommand)
const context = { google, account: await googleAccount(), owner: await githubOwner([process.cwd(), here]) }

for (const signal of ['SIGINT', 'SIGTERM']) process.on(signal, () => (google.close(), process.exit(0)))
process.on('exit', () => google.close())

serve({ name: 'nt-doc-search', version: '1' }, [docSearchTool(context, pluginsDir)])
