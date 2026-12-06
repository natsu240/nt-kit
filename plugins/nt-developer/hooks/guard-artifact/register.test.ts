import type { On } from 'claude-code'
import { describe, expect, test, type Engine } from 'claude-code/testing'
import { artifactFiles, stubEngine } from '../testing'
import { missingOfficialIcons } from './register'

const HANDMADE = '<svg viewBox="0 0 200 200"><text>VPC パブリックサブネット</text><rect/><text>EC2 インスタンス</text></svg>'
const OFFICIAL = '<svg><symbol id="icon-ec2"><path d="M0 0"/></symbol></svg><svg><text>VPC</text><use href="#icon-ec2"/><text>EC2</text></svg>'
const SINGLE = '<svg><text>Lambda の実行回数</text></svg>'
const REPORT = '<table><tr><td>EC2</td><td>VPC</td><td>Aurora</td></tr></table><svg><text>月次の推移</text></svg>'

function artifactEngine(on: On, files: Record<string, string> = {}) {
  stubEngine(on)
  on('fs.read', ($, e) => (e.path in files ? { value: files[e.path] } : { deny: 'ENOENT' }) as never)
  on('tool.call', () => ({ result: '' }) as never)
}

const publish = async ($: Engine, input: Record<string, unknown>) => (await $.tool.call({ tool: 'Artifact', ...input } as never)).deny

describe('公式アイコンの無い構成図', () => {
  test('SVG の中に AWS のサービスが2種類以上あり、symbol と use の組が無いものだけ拾う', () => {
    expect(missingOfficialIcons(HANDMADE)).toEqual(['AWS'])
    expect(missingOfficialIcons(OFFICIAL)).toEqual([])
    expect(missingOfficialIcons(SINGLE)).toEqual([])
    expect(missingOfficialIcons(REPORT)).toEqual([])
    expect(missingOfficialIcons('<p>EC2 と VPC</p>')).toEqual([])
  })

  test('AWS 以外の配布元も、名前が出たのにその配布元の symbol が無ければ拾う', () => {
    const sprite = (ids: string[]) => `<svg>${ids.map(id => `<symbol id="${id}"><path d="M0 0"/></symbol>`).join('')}</svg>`
    const figure = (labels: string[]) => `<svg>${labels.map(l => `<text>${l}</text>`).join('')}<use href="#x"/></svg>`
    expect(missingOfficialIcons(sprite(['ic-Amazon-EC2']) + figure(['EC2', 'GitHub Actions']))).toEqual(['GitHub'])
    expect(missingOfficialIcons(sprite(['ic-Amazon-EC2', 'ic-octicons-workflow-24']) + figure(['EC2', 'GitHub Actions']))).toEqual([])
    expect(missingOfficialIcons(sprite(['ic-github-GitHub_Invertocat_Black']) + figure(['EC2', 'VPC', 'GitHub']))).toEqual(['AWS'])
    expect(missingOfficialIcons(figure(['Slack', 'Vercel']))).toEqual(['Slack', 'Vercel'])
    expect(missingOfficialIcons(sprite(['ic-slack-Slack', 'ic-vercel-vercel-symbol-black']) + figure(['Slack', 'Vercel']))).toEqual([])
  })

  test('サービス名が1種類だけの図・SVG の外の名前は拾わない', () => {
    expect(missingOfficialIcons('<svg><text>Slack に通知</text></svg>')).toEqual([])
    expect(missingOfficialIcons('<p>GitHub と Slack</p><svg><text>件数</text></svg>')).toEqual([])
  })

  test('組み立てた構成図でも、AWS のサービス名があって公式アイコンが無ければ止める', async ($, on) => {
    stubEngine(on)
    const files = artifactFiles(on)
    on('tool.call', () => ({ result: '' }) as never)
    await $.tool.call({ tool: 'Skill', skill: 'nt-developer:artifact' })
    const nodes = [
      { id: 'a', x: 0, y: 0, label: 'EC2' },
      { id: 'b', x: 300, y: 0, label: 'VPC' },
    ]
    files.set('/s/aws.json', JSON.stringify({ type: 'diagram', title: 't', figures: [{ title: 'f', width: 500, height: 100, nodes }] }))
    await $.tool.call({ tool: 'mcp__nt-developer__artifact_preview', data: '/s/aws.json' } as never)
    expect(await publish($, { file_path: '/s/aws.html' })).toContain('AWS のサービスを描いた構成図なのに')
  })
})

describe('組み立てたままでない HTML', () => {
  test('このセッションで組み立てたままの HTML だけを通し、手書き・手直しを止める', async ($, on) => {
    stubEngine(on)
    const files = artifactFiles(on)
    on('tool.call', () => ({ result: '' }) as never)
    await $.tool.call({ tool: 'Skill', skill: 'nt-developer:artifact' })
    files.set('/s/page.json', JSON.stringify({ type: 'article', title: 't', sections: [{ kind: 'text', title: 'a', items: ['b'] }] }))
    await $.tool.call({ tool: 'mcp__nt-developer__artifact_preview', data: '/s/page.json' } as never)
    expect(await publish($, { file_path: '/s/page.html' })).toBeUndefined()
    expect(await publish($, { action: 'publish', file_path: '/s/page.html' })).toBeUndefined()

    files.set('/s/hand.html', HANDMADE)
    expect(await publish($, { file_path: '/s/hand.html' })).toContain('組み立てたままの HTML ではありません')
    expect(await publish($, { file_path: '/s/hand.html', agentId: 'a1' })).toContain('組み立てたままの HTML ではありません')
    files.set('/s/page.html', `${files.get('/s/page.html') ?? ''}<p>足した</p>`)
    expect(await publish($, { file_path: '/s/page.html' })).toContain('組み立てたままの HTML ではありません')
  })

  test('読めないファイル・素材のアップロードは止めない', async ($, on) => {
    stubEngine(on)
    const files = artifactFiles(on)
    on('tool.call', () => ({ result: '' }) as never)
    await $.tool.call({ tool: 'Skill', skill: 'nt-developer:artifact' })
    files.set('/s/hand.html', HANDMADE)
    expect(await publish($, { file_path: '/s/none.html' })).toBeUndefined()
    expect(await publish($, { action: 'upload_asset', file_path: '/s/hand.html' })).toBeUndefined()
    expect(await publish($, { file_path: '/s/hand.html', asset: true })).toBeUndefined()
  })

  test('型から作った URL への公開と、そこへ公開したフォルダからの公開し直しだけ通し、それ以外の手書き HTML は止め続ける', async ($, on) => {
    stubEngine(on)
    const files = artifactFiles(on)
    const TYPE = 'https://claude.ai/artifact/type1'
    const DECK = 'https://claude.ai/artifact/deck1'
    const OLD = 'https://claude.ai/artifact/old1'
    on('tool.call', ($, e) => {
      const call = e as { type_url?: string; action?: string; url?: string }
      if (call.type_url !== undefined) return { result: `Created ${DECK} from ${TYPE}` } as never
      if (call.action === 'read' && call.url === OLD) return { result: `[Artifact x — owned by you]\n[Created from the Artifact type ${TYPE}, release 1.]` } as never
      return { result: '' } as never
    })
    await $.tool.call({ tool: 'Skill', skill: 'nt-developer:artifact' })
    files.set('/s/deck/project/slides/s1.html', HANDMADE)
    const slide = { root: '/s/deck', file_path: '/s/deck/project/slides/s1.html' }

    expect(await publish($, { ...slide, url: DECK })).toContain('組み立てたままの HTML ではありません')
    expect(await publish($, slide)).toContain('組み立てたままの HTML ではありません')
    expect(await publish($, { type_url: TYPE, title: 'deck' })).toBeUndefined()
    expect(await publish($, { ...slide, url: DECK })).toBeUndefined()
    expect(await publish($, slide)).toBeUndefined()
    expect(await publish($, { ...slide, url: TYPE })).toContain('組み立てたままの HTML ではありません')
    expect(await publish($, { root: '/s/other', file_path: slide.file_path })).toContain('組み立てたままの HTML ではありません')

    expect(await publish($, { ...slide, url: OLD })).toContain('組み立てたままの HTML ではありません')
    await $.tool.call({ tool: 'Artifact', action: 'read', url: 'https://claude.ai/artifact/plain' } as never)
    expect(await publish($, { ...slide, url: 'https://claude.ai/artifact/plain' })).toContain('組み立てたままの HTML ではありません')
    await $.tool.call({ tool: 'Artifact', action: 'read', url: OLD } as never)
    expect(await publish($, { ...slide, url: OLD })).toBeUndefined()
  })
})

describe('公開の競合と投票', () => {
  test('force:true は「破棄して公開」を AskUserQuestion で聞くまで止め、force の無い公開は止めない', async ($, on) => {
    artifactEngine(on)
    const ask = { questions: [{ question: '前の版を破棄して公開してよいか？', header: '破棄', multiSelect: false, options: [{ label: 'はい', description: '' }, { label: 'いいえ', description: '' }] }] }
    on('tool.call', { tool: 'AskUserQuestion' }, () => ({ result: { questions: ask.questions, answers: { '前の版を破棄して公開してよいか？': 'はい' } } }) as never)
    await $.tool.call({ tool: 'Skill', skill: 'nt-developer:artifact' })
    expect(await publish($, { action: 'read', url: 'https://x', force: true })).toBeUndefined()
    expect(await publish($, { url: 'https://claude.ai/artifact/a', file_path: '/r/none.html', force: true })).toContain('force:true で押し切るな')
    expect(await publish($, { url: 'https://claude.ai/artifact/a', file_path: '/r/none.html' })).toBeUndefined()
    await $.tool.call({ tool: 'AskUserQuestion', ...ask } as never)
    expect(await publish($, { url: 'https://claude.ai/artifact/a', file_path: '/r/none.html', force: true })).toBeUndefined()
  })

  test('投票の列を持つ表の公開にだけ capabilities.artifact を足す', async ($, on) => {
    stubEngine(on)
    const files = artifactFiles(on)
    const sent: Record<string, unknown>[] = []
    on('tool.call', ($, e) => {
      if (e.tool === 'Artifact') sent.push(e as never)
      return { result: '' } as never
    })
    await $.tool.call({ tool: 'Skill', skill: 'nt-developer:artifact' })
    const table = (vote: boolean) => JSON.stringify({ type: 'table', title: 't', columns: [{ key: 'a', label: 'a' }], rows: [{ id: 'r1', a: 'x' }], ...(vote ? { vote: { label: '賛否' } } : {}) })
    files.set('/s/vote.json', table(true))
    files.set('/s/plain.json', table(false))
    await $.tool.call({ tool: 'mcp__nt-developer__artifact_preview', data: '/s/vote.json' } as never)
    await $.tool.call({ tool: 'mcp__nt-developer__artifact_preview', data: '/s/plain.json' } as never)
    await publish($, { file_path: '/s/vote.html' })
    await publish($, { file_path: '/s/plain.html' })
    expect(sent.map(c => c.capabilities)).toEqual([{ artifact: {} }, undefined])
  })
})

describe('artifact skill の起動', () => {
  test('未起動の書き込み系は止め、読み取り系とサブエージェントは通す', async ($, on) => {
    artifactEngine(on)
    expect(await publish($, { file_path: '/r/report.html' })).toContain('artifact skill が未起動')
    expect(await publish($, { action: 'upload_asset', file_path: '/r/a.png' })).toBeDefined()
    expect(await publish($, { action: 'read', url: 'https://x' })).toBeUndefined()
    expect(await publish($, { action: 'list' })).toBeUndefined()
    expect(await publish($, { file_path: '/r/report.html', agentId: 'a1' })).toBeUndefined()
  })

  test('artifact-design だけでは通さず、プラグイン名なしの artifact なら通す', async ($, on) => {
    artifactEngine(on)
    await $.tool.call({ tool: 'Skill', skill: 'artifact-design' })
    expect(await publish($, { file_path: '/r/report.html' })).toBeDefined()
    await $.tool.call({ tool: 'Skill', skill: 'artifact' })
    expect(await publish($, { file_path: '/r/report.html' })).toBeUndefined()
  })
})

describe('ScheduleWakeup', () => {
  test('予約は止め、stop: true だけ通す', async ($, on) => {
    artifactEngine(on)
    expect((await $.tool.call({ tool: 'ScheduleWakeup', delaySeconds: 600, prompt: 'x', reason: 'y' } as never)).deny).toContain('予約するな')
    expect((await $.tool.call({ tool: 'ScheduleWakeup', stop: false } as never)).deny).toBeDefined()
    expect((await $.tool.call({ tool: 'ScheduleWakeup', stop: true } as never)).deny).toBeUndefined()
  })
})
