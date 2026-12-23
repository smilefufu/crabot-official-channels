import { randomUUID } from 'node:crypto'
import { Marked, type Tokens } from 'marked'
import type { OutboundMentionInput } from './protocol.js'

const PNG_MAGIC = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])
const MATRIX_USER_ID_RE = /^@[^:\s]+:[^:\s]+$/
const DEFAULT_MAX_CHUNK_CHARS = 16_000

export interface FormatRenderOptions {
  krokiUrl?: string
  krokiAuthToken?: string
  uploadMedia?: (bytes: Buffer, contentType: string, filename: string) => Promise<{ content_uri: string }>
  fetchImpl?: typeof globalThis.fetch
  mentions?: OutboundMentionInput[]
  onWarn?: (message: string) => void
}

export interface RenderedMatrixMessage {
  body: string
  formatted_body: string
  format: 'org.matrix.custom.html'
  mentionedUserIds: string[]
  mermaidRenderedCount: number
}

export function escapeHtml(input: string): string {
  return input
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&#39;')
}

function isAllowedHref(href: string): boolean {
  try {
    const parsed = new URL(href)
    return (
      parsed.protocol === 'https:' ||
      parsed.protocol === 'http:' ||
      parsed.protocol === 'mailto:' ||
      parsed.protocol === 'matrix:'
    )
  } catch {
    return false
  }
}

/**
 * Only permit bare <details>, </details>, <summary>, </summary> tags without attributes;
 * HTML-escape every other raw tag so script/onerror/iframe vectors cannot pass through.
 */
export function sanitizeRawHtmlFragment(raw: string): string {
  const tagRe = /<(\/?)([a-zA-Z0-9-]+)([^>]*)>/g
  let out = ''
  let lastIndex = 0
  let match: RegExpExecArray | null
  while ((match = tagRe.exec(raw)) !== null) {
    if (match.index > lastIndex) {
      out += escapeHtml(raw.slice(lastIndex, match.index))
    }
    const isClosing = match[1] === '/'
    const tag = match[2].toLowerCase()
    const attrs = match[3].trim()
    if ((tag === 'details' || tag === 'summary') && attrs === '') {
      out += `<${isClosing ? '/' : ''}${tag}>`
    } else {
      out += escapeHtml(match[0])
    }
    lastIndex = match.index + match[0].length
  }
  if (lastIndex < raw.length) {
    out += escapeHtml(raw.slice(lastIndex))
  }
  return out
}

function resolveKrokiMermaidEndpoint(baseUrl: string): string {
  const clean = baseUrl.trim().replace(/\/+$/, '')
  return clean.endsWith('/mermaid/png') ? clean : `${clean}/mermaid/png`
}

async function renderMermaidViaKroki(
  source: string,
  krokiUrl: string,
  fetchImpl: typeof globalThis.fetch,
  krokiAuthToken?: string,
): Promise<Buffer> {
  const endpoint = resolveKrokiMermaidEndpoint(krokiUrl)
  const headers: Record<string, string> = { 'Content-Type': 'text/plain; charset=utf-8' }
  if (krokiAuthToken) {
    headers.Authorization = `Bearer ${krokiAuthToken}`
  }
  const response = await fetchImpl(endpoint, {
    method: 'POST',
    headers,
    body: source,
    signal: AbortSignal.timeout(10_000),
  })
  if (!response.ok) {
    throw new Error(`Kroki HTTP ${response.status}`)
  }
  const bytes = Buffer.from(await response.arrayBuffer())
  if (bytes.length < PNG_MAGIC.length || !bytes.subarray(0, PNG_MAGIC.length).equals(PNG_MAGIC)) {
    throw new Error('Kroki did not return a valid PNG image')
  }
  return bytes
}

export function extractMentionTargets(
  mentions?: OutboundMentionInput[],
): Array<{ userId: string; label: string }> {
  if (!mentions?.length) return []
  const seen = new Set<string>()
  const targets: Array<{ userId: string; label: string }> = []
  for (const item of mentions) {
    const userId = typeof item === 'string' ? item.trim() : (item.platform_user_id ?? item.friend_id ?? '').trim()
    if (!MATRIX_USER_ID_RE.test(userId) || seen.has(userId)) continue
    seen.add(userId)
    const label = (typeof item === 'object' && item.at_name?.trim()) || userId
    targets.push({ userId, label })
  }
  return targets
}

export async function renderMatrixMessage(
  markdown: string,
  options: FormatRenderOptions = {},
): Promise<RenderedMatrixMessage> {
  const nonce = randomUUID().replaceAll('-', '')
  const mermaidBlocks: Array<{ sentinel: string; source: string }> = []

  const marked = new Marked({ gfm: true, breaks: true })
  marked.use({
    renderer: {
      html({ text }: Tokens.HTML | Tokens.Tag) {
        return sanitizeRawHtmlFragment(text)
      },
      link(token: Tokens.Link) {
        const inner = this.parser.parseInline(token.tokens)
        if (!token.href || !isAllowedHref(token.href)) {
          return escapeHtml(token.text || token.raw)
        }
        const titleAttr = token.title ? ` title="${escapeHtml(token.title)}"` : ''
        return `<a href="${escapeHtml(token.href)}"${titleAttr}>${inner}</a>`
      },
      image(token: Tokens.Image) {
        const alt = escapeHtml(token.text || 'image')
        if (token.href.startsWith('mxc://')) {
          const titleAttr = token.title ? ` title="${escapeHtml(token.title)}"` : ''
          return `<img src="${escapeHtml(token.href)}" alt="${alt}"${titleAttr} />`
        }
        if (isAllowedHref(token.href)) {
          return `<a href="${escapeHtml(token.href)}">[${alt}]</a>`
        }
        return escapeHtml(token.raw)
      },
      code(token: Tokens.Code) {
        const lang = (token.lang ?? '').trim().toLowerCase()
        if (lang === 'mermaid') {
          const sentinel = `<!--CRABOT_MERMAID_${nonce}_${mermaidBlocks.length}-->`
          mermaidBlocks.push({ sentinel, source: token.text })
          return `${sentinel}\n`
        }
        const cls = lang ? ` class="language-${escapeHtml(lang.split(/\s+/)[0])}"` : ''
        return `<pre><code${cls}>${escapeHtml(token.text)}\n</code></pre>\n`
      },
    },
  })

  let html = (marked.parse(markdown) as string).trim()
  let mermaidRenderedCount = 0

  if (mermaidBlocks.length > 0) {
    const fetchImpl = options.fetchImpl ?? globalThis.fetch
    const canRender = Boolean(options.krokiUrl && options.uploadMedia)

    for (const block of mermaidBlocks) {
      let replacement = `<pre><code class="language-mermaid">${escapeHtml(block.source)}\n</code></pre>`
      if (canRender) {
        try {
          const png = await renderMermaidViaKroki(block.source, options.krokiUrl!, fetchImpl, options.krokiAuthToken)
          const { content_uri } = await options.uploadMedia!(png, 'image/png', `mermaid-${mermaidRenderedCount + 1}.png`)
          replacement =
            `<p><img src="${escapeHtml(content_uri)}" alt="Mermaid diagram" /></p>` +
            `<details><summary>查看 Mermaid 源码</summary><pre><code class="language-mermaid">${escapeHtml(block.source)}\n</code></pre></details>`
          mermaidRenderedCount++
        } catch (error) {
          options.onWarn?.(
            `Kroki Mermaid 渲染或上传失败，已降级为源码块: ${error instanceof Error ? error.message : String(error)}`,
          )
        }
      }
      html = html.replace(block.sentinel, () => replacement)
    }
  }

  const mentionTargets = extractMentionTargets(options.mentions)
  const mentionedUserIds = mentionTargets.map(t => t.userId)
  let body = markdown
  if (mentionTargets.length > 0) {
    const missingLinks: string[] = []
    for (const target of mentionTargets) {
      const pillUrl = `https://matrix.to/#/${encodeURIComponent(target.userId)}`
      const rawUrl = `https://matrix.to/#/${target.userId}`
      if (!html.includes(pillUrl) && !html.includes(rawUrl)) {
        missingLinks.push(`<a href="${escapeHtml(pillUrl)}">${escapeHtml(target.label)}</a>`)
      }
    }
    if (missingLinks.length > 0) {
      html = `<p>${missingLinks.join(' ')}</p>\n${html}`
    }
    const missingPlain = mentionTargets
      .filter(t => !body.includes(t.userId) && !body.includes(t.label))
      .map(t => t.userId)
    if (missingPlain.length > 0) {
      body = `${missingPlain.join(' ')} ${body}`.trim()
    }
  }

  return {
    body,
    formatted_body: html,
    format: 'org.matrix.custom.html',
    mentionedUserIds,
    mermaidRenderedCount,
  }
}

/**
 * Splits oversized Markdown into multiple messages without tearing fenced code blocks apart.
 */
export function splitMarkdownChunks(text: string, maxChars = DEFAULT_MAX_CHUNK_CHARS): string[] {
  if (!text) return ['']
  if (Array.from(text).length <= maxChars) return [text]

  const lines = text.split('\n')
  const chunks: string[] = []
  let buffer: string[] = []
  let bufferLen = 0
  let openFence: { char: string; count: number; openingLine: string } | null = null

  const nextFenceState = (
    current: { char: string; count: number; openingLine: string } | null,
    line: string,
  ): { char: string; count: number; openingLine: string } | null => {
    const match = /^ {0,3}(`{3,}|~{3,})(.*)$/.exec(line)
    if (!match) return current
    const char = match[1][0]
    const count = match[1].length
    const info = match[2].trim()
    if (!current) {
      return { char, count, openingLine: line }
    }
    if (current.char === char && count >= current.count && info === '') {
      return null
    }
    return current
  }

  const flush = () => {
    if (buffer.length === 0) return
    let chunk = buffer.join('\n')
    if (openFence) {
      chunk += `\n${openFence.char.repeat(openFence.count)}`
    }
    chunks.push(chunk)
    buffer = openFence ? [openFence.openingLine] : []
    bufferLen = openFence ? Array.from(openFence.openingLine).length : 0
  }

  for (const line of lines) {
    const lineChars = Array.from(line)
    const closingLen = openFence ? openFence.count + 1 : 0
    if (buffer.length > 0 && bufferLen + 1 + lineChars.length + closingLen > maxChars) {
      flush()
    }
    if (lineChars.length + closingLen > maxChars) {
      // Single ultra-long line: hard-split by Unicode code points inside current fence budget.
      const budget = Math.max(1, maxChars - bufferLen - closingLen - 1)
      let idx = 0
      while (idx < lineChars.length) {
        const piece = lineChars.slice(idx, idx + (idx === 0 ? budget : maxChars - closingLen - 1)).join('')
        buffer.push(piece)
        bufferLen += Array.from(piece).length + 1
        idx += Array.from(piece).length
        if (idx < lineChars.length) flush()
      }
    } else {
      buffer.push(line)
      bufferLen += (buffer.length > 1 ? 1 : 0) + lineChars.length
    }
    openFence = nextFenceState(openFence, line)
  }

  if (buffer.length > 0) {
    chunks.push(buffer.join('\n'))
  }
  return chunks.length > 0 ? chunks : ['']
}
