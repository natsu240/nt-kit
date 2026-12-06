import type { EngineInterface } from 'claude-code'
import { codeStyleDenial } from './code-style'
import { commentDenial } from './comment'
import {
  editTarget,
  hiddenDumpDenial,
  laravelMigrationDenial,
  otherProjectFileDenial,
  planDecisionDenial,
  worktreeForEditDenial,
} from './rules'

/** Write・Edit・MultiEdit の入力のうち、検査に使うもの。 */
export type FileEdit = {
  tool: 'Write' | 'Edit' | 'MultiEdit'
  file_path: string
  content?: string
  old_string?: string
  new_string?: string
  edits?: readonly { old_string: string; new_string: string }[]
  agentId?: string
}

/** 書き込む本文と、書き換える前からある本文。Write の前の本文は今のファイル、Edit は old_string。 */
async function editTexts($: EngineInterface, e: FileEdit): Promise<{ written: string; baseline: string | undefined }> {
  if (e.tool === 'Write') return { written: e.content ?? '', baseline: await $.fs.read(e.file_path).catch(() => '') }
  const pairs = e.tool === 'Edit' ? [{ old_string: e.old_string ?? '', new_string: e.new_string ?? '' }] : (e.edits ?? [])
  return { written: pairs.map(p => p.new_string).join('\n'), baseline: pairs.map(p => p.old_string).join('\n') }
}

/** Write・Edit・MultiEdit に当てる計画・規約・書き込み先の検査。 */
export async function fileEditDenial($: EngineInterface, e: FileEdit): Promise<string | undefined> {
  const path = e.file_path
  if (e.tool === 'Write') {
    const migration = laravelMigrationDenial(path)
    if (migration !== undefined) return migration
  }
  const style = await codeStyleDenial($, path, e.agentId)
  if (style !== undefined) return style
  const { written, baseline } = await editTexts($, e)
  const comment = await commentDenial($, { filePath: path, newText: written, baseline })
  if (comment !== undefined) return comment
  if (e.tool === 'Write') {
    const dump = await hiddenDumpDenial($, path, 'Write tool による作成')
    if (dump !== undefined) return dump
  }
  const worktree = await worktreeForEditDenial($, { filePath: path })
  if (worktree !== undefined) return worktree
  const otherProject = await otherProjectFileDenial($, path)
  if (otherProject !== undefined) return otherProject
  const dir = await editTarget($, { filePath: path })
  if (dir === undefined) return undefined
  return planDecisionDenial($, dir)
}
