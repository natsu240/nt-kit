import type { EngineInterface } from 'claude-code'
import { hasCalledSkill } from './records'

/** メインのループで、先に起動しておくべき skill。 */
export const SkillGate = {
  browserOperation: {
    skill: 'browser-operation',
    message: (target: string) =>
      `🚫 browser-operation skill が未起動のまま ${target} を実行しようとしています。先に Skill ツールで nt-developer:browser-operation を起動し、メイン直叩き / サブエージェントのどちらで進めるかを skill の手順で決めてから再試行しろ。`,
  },
  otelAnalysis: {
    skill: 'otel-analysis',
    message: (target: string) => `🚫 otel-analysis skill が未起動のまま ${target} を実行しようとしています。先に Skill ツールで nt-developer:otel-analysis を起動してから再試行しろ。`,
  },
  research: {
    skill: 'research',
    message: (target: string) => `🚫 research skill が未起動のまま ${target} を起動しようとしています。先に Skill ツールで nt-developer:research を起動してから再試行しろ。`,
  },
  artifact: {
    skill: 'artifact',
    message: (target: string) =>
      `🚫 artifact skill が未起動のまま ${target} を実行しようとしています。先に Skill ツールで nt-developer:artifact を起動しろ。\n\nページは HTML を書かず、型（表・読み物・構成図）を選んで JSON を書き、mod に組み立てさせろ。どの型に当たるか迷うページも、判定するために一度起動しろ。\n\nartifact-design だけでは代わりにならない。design が起動済みでもこの hook は止める。`,
  },
} as const

export type SkillGateName = keyof typeof SkillGate

/**
 * メインのループ（agentId 無し）で、gate の skill も alsoAllowed の skill も起動していなければ拒否文を返す。
 *
 * @param alsoAllowed 代わりに起動していれば通す skill
 */
export async function skillGateDenial(
  $: EngineInterface,
  agentId: string | undefined,
  gate: SkillGateName,
  target: string,
  alsoAllowed: readonly string[] = [],
): Promise<string | undefined> {
  if (agentId !== undefined) return undefined
  const { skill, message } = SkillGate[gate]
  if (await hasCalledSkill($, undefined, [skill, ...alsoAllowed])) return undefined
  return message(target)
}
