// Antigravity の hook の入口。nt-developer の hooks の TypeScript を、拡張子を省いた import と 'claude-code' の実行時の import を解いて読み込む。
import { existsSync } from 'node:fs'
import { registerHooks } from 'node:module'
import { fileURLToPath, pathToFileURL } from 'node:url'

registerHooks({
  resolve(specifier, context, next) {
    if (specifier === 'claude-code') return { url: new URL('./claude-code-stub.ts', import.meta.url).href, shortCircuit: true }
    if (/^\.\.?\//.test(specifier) && !/\.[cm]?[jt]s$/.test(specifier) && context.parentURL?.startsWith('file:')) {
      const base = fileURLToPath(new URL(specifier, context.parentURL))
      const found = [`${base}.ts`, `${base}/index.ts`].find(p => existsSync(p))
      if (found !== undefined) return { url: pathToFileURL(found).href, shortCircuit: true }
    }
    return next(specifier, context)
  },
})

const { main } = await import('./main.ts')
await main()
