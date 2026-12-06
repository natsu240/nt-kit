import { update, type EngineInterface, type Register, type ToolCallResult } from 'claude-code'
import { isBuilt } from '../artifact-build/build'
import { iconId, VENDORS } from '../artifact-build/icons'
import { failedGuard } from '../shell/guard'
import { askedQuestions, normalizeForMatch } from '../shell/records'
import { skillGateDenial } from '../shell/skill-gate'
import { denied } from '../otel/denials'

type ArtifactCall = { action?: string; file_path?: string; asset?: boolean; url?: string; root?: string; type_url?: string; agentId?: string; force?: boolean; capabilities?: Record<string, unknown> }

const WRITING_ACTIONS = new Set(['publish', 'upload_asset', 'delete_asset'])
const TYPED_URLS = { plugin: 'nt-developer', key: 'artifactTypedUrls' } as const
const TYPED_ROOTS = { plugin: 'nt-developer', key: 'artifactTypedRoots' } as const
const ARTIFACT_URL = /https:\/\/claude\.ai\/(?:code\/)?artifact\/[A-Za-z0-9-]+/g
/** force:true の公開を通す、AskUserQuestion の質問文の目印。 */
export const DISCARD_MARKER = '破棄して公開'
/** 組み立てた HTML に投票の列があるときの目印。 */
const VOTES = 'id="artifact-votes"'
/** 型から作った Artifact を read したときの結果の目印。 */
const CREATED_FROM_TYPE = '[Created from the Artifact type '

/** 構成図の文字に出るサービス名と、そのアイコンを引く VENDORS のキー。キーが空なら AWS。 */
const SERVICE_VENDORS: readonly { label: string; names: RegExp; vendors: readonly string[] }[] = [
  {
    label: 'AWS',
    names: /EC2|VPC|Amazon S3|Aurora|RDS|Lambda|CloudFront|Route 53|Route53|ALB|NLB|ECS|Fargate|EKS|DynamoDB|CloudWatch|API Gateway|Secrets Manager|CodeBuild|CodePipeline|SQS|SNS|ElastiCache|NAT Gateway|Internet Gateway|Availability Zone/g,
    vendors: [],
  },
  { label: 'GitHub', names: /GitHub|Dependabot/g, vendors: ['github', 'octicons'] },
  { label: 'Slack', names: /Slack/g, vendors: ['slack'] },
  { label: 'Discord', names: /Discord/g, vendors: ['discord'] },
  { label: 'Vercel', names: /Vercel/g, vendors: ['vercel'] },
  { label: 'Supabase', names: /Supabase/g, vendors: ['supabase'] },
  { label: 'Cloudflare', names: /Cloudflare/g, vendors: ['cloudflare'] },
  { label: 'Google Cloud', names: /Google Cloud|Cloud Run|Cloud SQL|Cloud Storage|BigQuery|GKE|Compute Engine/g, vendors: ['google-cloud'] },
]
const vendorPrefix = (vendor: string) => iconId(`${vendor}/`)

/** SVG の文字にサービス名が合わせて2種類以上ある構成図で、名前が出たのにその配布元の symbol が無い（`<use href="#">` が1つも無い図は全部）配布元。AWS の symbol は配布元の id の頭を持たないもので数える。 */
export function missingOfficialIcons(html: string): string[] {
  const svgs = html.match(/<svg[\s\S]*?<\/svg>/g)
  if (svgs === null) return []
  const text = [...svgs.join('\n').matchAll(/<text\b[^>]*>([^<]*)<\/text>/g)].map(m => m[1]).join('\n')
  const named = SERVICE_VENDORS.map(v => ({ vendor: v, services: new Set(text.match(v.names) ?? []) })).filter(n => n.services.size > 0)
  if (named.reduce((sum, n) => sum + n.services.size, 0) < 2) return []
  const symbolIds = [...html.matchAll(/<symbol[^>]+id="([^"]+)"/g)].map(m => m[1] ?? '')
  const used = /<use[^>]+(xlink:)?href="#/.test(html)
  const vendorOf = (id: string) => Object.keys(VENDORS).find(v => id.startsWith(vendorPrefix(v)))
  return named
    .filter(({ vendor }) => {
      if (!used) return true
      if (vendor.vendors.length === 0) return !symbolIds.some(id => vendorOf(id) === undefined)
      return !symbolIds.some(id => vendor.vendors.some(v => id.startsWith(vendorPrefix(v))))
    })
    .map(n => n.vendor.label)
}

function officialIconsDenial(path: string, vendors: readonly string[]): string {
  return `🚫 ${path} は ${vendors.join('・')} のサービスを描いた構成図なのに、その公式アイコンが1つも使われていません。自作の箱でサービスを表すのは nt-developer:artifact の禁止事項です。\n\n元の JSON で、サービスの箱に icon を（AWS 以外は <配布元>/<ファイル名>）、AWS のアカウント・VPC・サブネットに AWS のグループの zones を付け、mcp__nt-developer__artifact_preview に data で渡して組み立て直してから公開しろ。キーは nt-developer:artifact の references/types.md の「構成図」節にある。`
}

function handmadeDenial(path: string): string {
  return `🚫 ${path} は artifact_preview が組み立てたままの HTML ではありません（このセッションで組み立てていない・組み立てた後に手を加えた）。HTML を手で書く・直すのは nt-developer:artifact の禁止事項です。\n\n直すなら元の JSON を直し、mcp__nt-developer__artifact_preview に data で渡して組み立て直してから、その HTML を公開しろ。3つの型に当たらないページ（スライド等）は、Artifact の quickstart で標準の型を選んで type_url で作り、その型の指示に沿ってデータファイルを公開しろ。前のセッションで型から作ったものは、先に action: read で読め。`
}

async function typedUrls($: EngineInterface): Promise<readonly string[]> {
  return (await $.state.get(TYPED_URLS)).value ?? []
}

async function typedRoots($: EngineInterface): Promise<readonly string[]> {
  return (await $.state.get(TYPED_ROOTS)).value ?? []
}

const merged = (values: readonly string[]) => (list: string[] = []) => [...new Set([...list, ...values])]

/** 型から作った Artifact のデータファイルの公開か。型から作った URL への公開か、そこへ公開したフォルダから `url` を省いて公開し直すものだけ。 */
async function isTypeDataPublish($: EngineInterface, e: ArtifactCall): Promise<boolean> {
  if (e.url !== undefined) return (await typedUrls($)).includes(e.url)
  return e.root !== undefined && (await typedRoots($)).includes(e.root)
}

/** 書き込み系の action を、skill 未起動（メインのループだけ）・組み立てたままでない HTML・公式アイコン無しの構成図なら止める（読み取り系は既存を読んでから直す流れを止めないため通す）。型から作った Artifact のデータファイルの公開は照合しない。 */
async function artifactDenial($: EngineInterface, e: ArtifactCall): Promise<string | undefined> {
  const action = e.action ?? 'publish'
  if (!WRITING_ACTIONS.has(action)) return undefined
  const gate = await skillGateDenial($, e.agentId, 'artifact', `Artifact(${action})`)
  if (gate === undefined && e.force === true && !(await askedDiscard($))) return forceDenial()
  if (gate !== undefined || action !== 'publish' || e.asset === true || e.file_path === undefined) return gate
  if (await isTypeDataPublish($, e)) return undefined
  const html = await $.fs.read(e.file_path).catch(() => undefined)
  if (typeof html !== 'string') return undefined
  if (!(await isBuilt($, html))) return handmadeDenial(e.file_path)
  const missing = missingOfficialIcons(html)
  return missing.length > 0 ? officialIconsDenial(e.file_path, missing) : undefined
}

async function askedDiscard($: EngineInterface): Promise<boolean> {
  const marker = normalizeForMatch(DISCARD_MARKER)
  return (await askedQuestions($)).some(r => r.questions.some(q => normalizeForMatch(q).includes(marker)))
}

function forceDenial(): string {
  return `🚫 force:true で押し切るな。最新版から JSON を取り出して自分の変更をマージし、組み立て直してから公開しろ。ユーザーがその版を破棄してよいと言ったときだけ、AskUserQuestion の質問文に「${DISCARD_MARKER}」を含めて確かめてから force:true で公開し直せ。`
}

/** 投票の列を持つ HTML の公開に、投票を保存する capabilities を足す。 */
async function withVotes($: EngineInterface, e: ArtifactCall): Promise<ArtifactCall> {
  if ((e.action ?? 'publish') !== 'publish' || e.file_path === undefined || e.capabilities?.artifact !== undefined) return e
  const html = await $.fs.read(e.file_path).catch(() => undefined)
  if (typeof html !== 'string' || !html.includes(VOTES)) return e

  return { ...e, capabilities: { ...e.capabilities, artifact: {} } }
}

const resultText = (result: ToolCallResult) => (typeof result.result === 'string' ? result.result : JSON.stringify(result.result ?? ''))

/** 型から作った Artifact の URL（`type_url` で作った結果に出る URL・read で型から作ったと分かった URL）と、そこへ公開したフォルダを記録する。 */
async function recordTyped($: EngineInterface, e: ArtifactCall, result: ToolCallResult): Promise<void> {
  if (result.deny !== undefined || result.isError === true) return
  const action = e.action ?? 'publish'
  if (action === 'publish' && e.type_url !== undefined && e.url === undefined) {
    const created = (resultText(result).match(ARTIFACT_URL) ?? []).filter(u => u !== e.type_url)
    if (created.length > 0) await update($, TYPED_URLS, merged(created))
  } else if (action === 'read' && e.url !== undefined && resultText(result).includes(CREATED_FROM_TYPE)) {
    await update($, TYPED_URLS, merged([e.url]))
  } else if (action === 'publish' && e.url !== undefined && e.root !== undefined && (await typedUrls($)).includes(e.url)) {
    await update($, TYPED_ROOTS, merged([e.root]))
  }
}

export const register: Register = on => {
  on('tool.call', { tool: 'Artifact' }, async ($, e, next) => {
    const call = e as ArtifactCall
    const reason = await artifactDenial($, call)
    if (reason !== undefined) return denied($, e, 'guard-artifact', reason)
    const result = await next((await withVotes($, call)) as typeof e)
    await recordTyped($, call, result).catch(() => undefined)
    return result
  }).catch(($, e, next) => (next.called ? next(e) : { deny: failedGuard('Artifact', next.error) }))
}
