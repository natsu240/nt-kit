// Antigravity のマージ後自動ワークツリー畳み込み hook の入口。
import { fileURLToPath } from 'node:url'
import { main } from './after-merge.ts'

await main(fileURLToPath(import.meta.url))
