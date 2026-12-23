import type { MatrixOutlineConfig } from './config.js'
import { extractReactionAnnotation, stripMatrixReplyFallback } from './event-mapper.js'
import { renderMatrixMessage } from './format.js'
import type { MatrixApi, MatrixMessageContent, MatrixRoomEvent } from './matrix-client.js'

const ARCHIVE_EMOJIS = new Set(['📝', '📝\uFE0F'])

export function isArchiveReactionKey(key: string): boolean {
  return ARCHIVE_EMOJIS.has(key)
}

export function deriveOutlineTitle(markdown: string, fallbackEventId: string): string {
  const withoutFences = markdown.replace(/```[\s\S]*?```/g, '')
  const headingMatch = /^\s{0,3}#{1,6}\s+(.+)$/m.exec(withoutFences)
  if (headingMatch?.[1]) {
    const cleaned = headingMatch[1].replace(/[*_`~[\]]/g, '').trim()
    if (cleaned) return cleaned.slice(0, 80)
  }
  const firstLine = withoutFences
    .split('\n')
    .map(l => l.trim())
    .find(l => l.length > 0)
  if (firstLine) {
    return firstLine.slice(0, 60)
  }
  return `Matrix 消息归档 (${fallbackEventId.slice(0, 10)})`
}

export class OutlineSaver {
  private readonly processed = new Set<string>()
  private defaultCollectionId?: string

  constructor(
    private readonly options: {
      api: MatrixApi
      getConfig: () => MatrixOutlineConfig
      fetchImpl?: typeof globalThis.fetch
      onWarn?: (message: string) => void
    },
  ) {}

  private async outlinePost<T>(
    cfg: MatrixOutlineConfig,
    endpointPath: string,
    payload: Record<string, unknown>,
  ): Promise<T> {
    const fetchImpl = this.options.fetchImpl ?? globalThis.fetch
    const res = await fetchImpl(`${cfg.base_url.replace(/\/+$/, '')}${endpointPath}`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${cfg.api_key}`,
        'Content-Type': 'application/json',
        Accept: 'application/json',
      },
      body: JSON.stringify(payload),
      signal: AbortSignal.timeout(15_000),
    })
    const text = await res.text()
    let parsed: { data?: T; message?: string; error?: string } = {}
    if (text) {
      try {
        parsed = JSON.parse(text) as { data?: T; message?: string; error?: string }
      } catch {
        parsed = {}
      }
    }
    if (!res.ok) {
      const reason = parsed.message || parsed.error || `HTTP ${res.status}`
      throw new Error(`Outline ${endpointPath} 失败: ${reason}`)
    }
    if (!parsed.data) {
      throw new Error(`Outline ${endpointPath} 未返回 data`)
    }
    return parsed.data
  }

  private async resolveCollectionId(cfg: MatrixOutlineConfig): Promise<string> {
    if (cfg.collection_id) return cfg.collection_id
    if (this.defaultCollectionId) return this.defaultCollectionId
    const collections = await this.outlinePost<Array<{ id: string; name?: string }>>(cfg, '/api/collections.list', {
      limit: 10,
      offset: 0,
    })
    const first = collections[0]?.id
    if (!first) {
      throw new Error('Outline 中尚未创建任何 Collection，无法归档文档')
    }
    this.defaultCollectionId = first
    return first
  }

  async handleReactionEvent(roomId: string, event: MatrixRoomEvent): Promise<boolean> {
    const annotation = extractReactionAnnotation(event)
    if (!annotation || !isArchiveReactionKey(annotation.key)) return false
    if (event.sender === this.options.api.botUserId) return false

    const cfg = this.options.getConfig()
    if (!cfg.base_url || !cfg.api_key) return false

    const dedupKey = `${roomId}\0${annotation.targetEventId}`
    if (this.processed.has(dedupKey)) return false
    this.processed.add(dedupKey)

    try {
      const targetEvent = await this.options.api.getEvent(roomId, annotation.targetEventId)
      const content = (targetEvent.content ?? {}) as MatrixMessageContent
      const rawMarkdown = stripMatrixReplyFallback(typeof content.body === 'string' ? content.body : '').trim()
      if (!rawMarkdown) {
        throw new Error('目标消息为空，无法生成 Outline 文档')
      }

      const collectionId = await this.resolveCollectionId(cfg)
      const title = deriveOutlineTitle(rawMarkdown, annotation.targetEventId)
      const created = await this.outlinePost<{ id: string; url: string; title: string }>(
        cfg,
        '/api/documents.create',
        {
          title,
          text: rawMarkdown,
          collectionId,
          publish: true,
        },
      )

      const docUrl = created.url.startsWith('http')
        ? created.url
        : `${cfg.base_url.replace(/\/+$/, '')}${created.url.startsWith('/') ? '' : '/'}${created.url}`

      const rendered = await renderMatrixMessage(`已归档至 Outline：[${created.title}](${docUrl})`)
      await this.options.api.sendEvent(roomId, 'm.room.message', {
        msgtype: 'm.notice',
        body: rendered.body,
        format: rendered.format,
        formatted_body: rendered.formatted_body,
        'm.relates_to': {
          'm.in_reply_to': { event_id: annotation.targetEventId },
        },
      })
      await this.options.api
        .sendEvent(roomId, 'm.reaction', {
          'm.relates_to': {
            rel_type: 'm.annotation',
            event_id: annotation.targetEventId,
            key: '✅',
          },
        })
        .catch(() => {})
      return true
    } catch (error) {
      this.processed.delete(dedupKey)
      const message = error instanceof Error ? error.message : String(error)
      this.options.onWarn?.(`Outline 归档失败: ${message}`)
      await this.options.api
        .sendEvent(roomId, 'm.room.message', {
          msgtype: 'm.notice',
          body: `归档到 Outline 失败：${message}`,
          'm.relates_to': {
            'm.in_reply_to': { event_id: annotation.targetEventId },
          },
        })
        .catch(() => {})
      return false
    }
  }
}
