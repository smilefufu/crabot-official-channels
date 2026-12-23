import { describe, expect, it, vi } from 'vitest'
import { renderMatrixMessage, sanitizeRawHtmlFragment, splitMarkdownChunks } from '../src/format.js'

const VALID_PNG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x0d])

describe('Matrix Markdown formatter & Kroki Mermaid rendering', () => {
  it('renders GFM tables, lists, code blocks, and bare <details><summary>', async () => {
    const md = [
      '## 进度汇总',
      '',
      '| 模块 | 状态 |',
      '| --- | --- |',
      '| Matrix | Ready |',
      '',
      '<details><summary>展开细节</summary>',
      '',
      '- 项目一',
      '',
      '</details>',
    ].join('\n')

    const res = await renderMatrixMessage(md)
    expect(res.format).toBe('org.matrix.custom.html')
    expect(res.formatted_body).toContain('<h2>进度汇总</h2>')
    expect(res.formatted_body).toContain('<table>')
    expect(res.formatted_body).toContain('<details><summary>展开细节</summary>')
    expect(res.formatted_body).toContain('</details>')
  })

  it('neutralizes XSS scripts, event handlers, and javascript: links while allowing safe links', async () => {
    const md = [
      '<script>alert(1)</script>',
      '<details open onclick="evil()"><summary style="color:red">hi</summary></details>',
      '<img src=x onerror=alert(2)>',
      '[bad](javascript:alert(3)) [good](https://docs.vongcloud.com/doc/1)',
    ].join('\n\n')

    const res = await renderMatrixMessage(md)
    expect(res.formatted_body).not.toContain('<script>')
    expect(res.formatted_body).not.toContain('<img')
    expect(res.formatted_body).not.toMatch(/<[^>]*\sonclick=/i)
    expect(res.formatted_body).not.toContain('javascript:')
    expect(res.formatted_body).toContain('&lt;script&gt;')
    expect(res.formatted_body).toContain('&lt;details open onclick=&quot;evil()&quot;&gt;')
    expect(res.formatted_body).toContain('<a href="https://docs.vongcloud.com/doc/1">good</a>')

    expect(sanitizeRawHtmlFragment('<details><summary>A & B</summary></details>')).toBe(
      '<details><summary>A &amp; B</summary></details>',
    )
  })

  it('renders Mermaid diagrams via Kroki to mxc:// image with collapsible source block', async () => {
    const uploadMedia = vi.fn(async () => ({ content_uri: 'mxc://im.vongcloud.com/png123' }))
    const fetchImpl = vi.fn(async (url: string | URL | Request) => {
      expect(String(url)).toBe('http://127.0.0.1:18007/mermaid/png')
      return new Response(VALID_PNG, { status: 200, headers: { 'Content-Type': 'image/png' } })
    })

    const md = '说明文字\n\n```mermaid\ngraph TD;\nA[Human]-->B[Crabot];\n```'
    const res = await renderMatrixMessage(md, {
      krokiUrl: 'http://127.0.0.1:18007',
      uploadMedia,
      fetchImpl: fetchImpl as unknown as typeof globalThis.fetch,
    })

    expect(res.mermaidRenderedCount).toBe(1)
    expect(uploadMedia).toHaveBeenCalledTimes(1)
    expect(res.formatted_body).toContain('<img src="mxc://im.vongcloud.com/png123" alt="Mermaid diagram" />')
    expect(res.formatted_body).toContain('<details><summary>查看 Mermaid 源码</summary>')
    expect(res.formatted_body).toContain('A[Human]--&gt;B[Crabot];')
    // Raw plain-text body stays intact for notifications / search / 📝 Outline archival.
    expect(res.body).toContain('```mermaid')
  })

  it('sends Bearer Authorization header to Kroki only when krokiAuthToken is provided', async () => {
    const uploadMedia = vi.fn(async () => ({ content_uri: 'mxc://im.vongcloud.com/png-auth' }))
    const seenHeaders: Array<{ url: string; auth: string | null }> = []
    const fetchImpl = vi.fn(async (url: string | URL | Request, init?: RequestInit) => {
      const headers = new Headers(init?.headers)
      seenHeaders.push({ url: String(url), auth: headers.get('Authorization') })
      return new Response(VALID_PNG, { status: 200, headers: { 'Content-Type': 'image/png' } })
    })

    const md = '```mermaid\nsequenceDiagram\nA->>B: ping\n```'
    await renderMatrixMessage(md, {
      krokiUrl: 'https://im.vongcloud.com/_crabot/kroki/mermaid/png',
      krokiAuthToken: 'secret-as-token',
      uploadMedia,
      fetchImpl: fetchImpl as unknown as typeof globalThis.fetch,
    })
    await renderMatrixMessage(md, {
      krokiUrl: 'https://im.vongcloud.com/_crabot/kroki',
      krokiAuthToken: 'secret-as-token',
      uploadMedia,
      fetchImpl: fetchImpl as unknown as typeof globalThis.fetch,
    })
    await renderMatrixMessage(md, {
      krokiUrl: 'http://127.0.0.1:18007',
      uploadMedia,
      fetchImpl: fetchImpl as unknown as typeof globalThis.fetch,
    })

    expect(seenHeaders).toEqual([
      { url: 'https://im.vongcloud.com/_crabot/kroki/mermaid/png', auth: 'Bearer secret-as-token' },
      { url: 'https://im.vongcloud.com/_crabot/kroki/mermaid/png', auth: 'Bearer secret-as-token' },
      { url: 'http://127.0.0.1:18007/mermaid/png', auth: null },
    ])
  })

  it('falls back cleanly to code block when Kroki returns HTTP 500 or invalid PNG', async () => {
    const warn = vi.fn()
    const uploadMedia = vi.fn(async () => ({ content_uri: 'mxc://should/not-happen' }))
    const fetchImpl = vi.fn(async () => new Response('broken', { status: 500 }))

    const res = await renderMatrixMessage('```mermaid\ngraph LR; X-->Y;\n```', {
      krokiUrl: 'http://127.0.0.1:18007',
      uploadMedia,
      fetchImpl: fetchImpl as unknown as typeof globalThis.fetch,
      onWarn: warn,
    })

    expect(res.mermaidRenderedCount).toBe(0)
    expect(uploadMedia).not.toHaveBeenCalled()
    expect(warn).toHaveBeenCalledTimes(1)
    expect(res.formatted_body).toContain('<pre><code class="language-mermaid">')
    expect(res.formatted_body).not.toContain('<img')
  })

  it('populates m.mentions and matrix.to links for mentions', async () => {
    const res = await renderMatrixMessage('请跟进部署进度', {
      mentions: [{ platform_user_id: '@crabot-ops:im.vongcloud.com', at_name: '运维Agent' }],
    })
    expect(res.mentionedUserIds).toEqual(['@crabot-ops:im.vongcloud.com'])
    expect(res.formatted_body).toContain('https://matrix.to/#/%40crabot-ops%3Aim.vongcloud.com')
    expect(res.formatted_body).toContain('运维Agent')
  })

  it('splits oversized messages cleanly while closing and reopening fenced code blocks', () => {
    const text = [
      'intro line',
      '```ts',
      'const a = 1',
      'const b = 2',
      'const c = 3',
      '```',
      'outro line',
    ].join('\n')

    const chunks = splitMarkdownChunks(text, 36)
    expect(chunks.length).toBeGreaterThan(1)
    for (const chunk of chunks) {
      const fences = chunk.match(/```/g) ?? []
      expect(fences.length % 2).toBe(0)
    }
    expect(chunks.at(-1)).toContain('outro line')
  })
})
