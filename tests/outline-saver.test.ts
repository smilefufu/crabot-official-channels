import { describe, expect, it, vi } from 'vitest'
import { deriveOutlineTitle, OutlineSaver } from '../src/outline-saver.js'
import { MockMatrixApi } from './mock-matrix-api.js'

describe('OutlineSaver (📝 Reaction -> Outline Docs)', () => {
  it('derives clean titles from Markdown headings or first line', () => {
    expect(deriveOutlineTitle('## **微服务** 网关设计\n\n正文', '$ev1')).toBe('微服务 网关设计')
    expect(deriveOutlineTitle('```mermaid\ngraph TD\n```\n普通第一行', '$ev1')).toBe('普通第一行')
  })

  it('archives raw Markdown (preserving mermaid fence) on 📝 reaction and replies with Outline link + ✅', async () => {
    const api = new MockMatrixApi()
    const roomId = '!group1:im.vongcloud.com'
    const targetMd = '# 部署架构方案\n\n```mermaid\ngraph LR; A-->B;\n```'
    api.events.set(`${roomId}\0$msg_arch`, {
      event_id: '$msg_arch',
      type: 'm.room.message',
      sender: '@crabot-dev:im.vongcloud.com',
      origin_server_ts: Date.now(),
      content: { msgtype: 'm.text', body: targetMd },
    })

    const outlineCalls: Array<{ url: string; body: Record<string, unknown> }> = []
    const fetchImpl = vi.fn(async (url: string | URL | Request, init?: RequestInit) => {
      const urlStr = String(url)
      const payload = JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>
      outlineCalls.push({ url: urlStr, body: payload })
      if (urlStr.endsWith('/api/collections.list')) {
        return new Response(JSON.stringify({ data: [{ id: 'col-1', name: '工程知识库' }] }), { status: 200 })
      }
      if (urlStr.endsWith('/api/documents.create')) {
        return new Response(
          JSON.stringify({ data: { id: 'doc-9', url: '/doc/bu-shu-abc123', title: payload.title } }),
          { status: 200 },
        )
      }
      return new Response('{}', { status: 404 })
    })

    const saver = new OutlineSaver({
      api,
      getConfig: () => ({
        base_url: 'https://docs.vongcloud.com',
        api_key: 'ol_api_123',
        collection_id: '',
      }),
      fetchImpl: fetchImpl as unknown as typeof globalThis.fetch,
    })

    const reactionEvent = {
      event_id: '$react1',
      type: 'm.reaction',
      sender: '@alice:im.vongcloud.com',
      origin_server_ts: Date.now(),
      content: {
        'm.relates_to': { rel_type: 'm.annotation', event_id: '$msg_arch', key: '📝' },
      },
    }

    const okFirst = await saver.handleReactionEvent(roomId, reactionEvent)
    const okDup = await saver.handleReactionEvent(roomId, reactionEvent)

    expect(okFirst).toBe(true)
    expect(okDup).toBe(false)
    expect(outlineCalls).toHaveLength(2)
    expect(outlineCalls[1].body.text).toBe(targetMd)
    expect(outlineCalls[1].body.collectionId).toBe('col-1')

    expect(api.sentEvents).toHaveLength(2)
    expect(api.sentEvents[0].eventType).toBe('m.room.message')
    expect(String(api.sentEvents[0].content.body)).toContain('https://docs.vongcloud.com/doc/bu-shu-abc123')
    expect(api.sentEvents[1].eventType).toBe('m.reaction')
    expect((api.sentEvents[1].content['m.relates_to'] as Record<string, unknown>).key).toBe('✅')
  })

  it('is a no-op when Outline credentials are absent and reports errors cleanly without throwing', async () => {
    const api = new MockMatrixApi()
    const saverDisabled = new OutlineSaver({
      api,
      getConfig: () => ({ base_url: '', api_key: '', collection_id: '' }),
    })
    expect(
      await saverDisabled.handleReactionEvent('!group1:im.vongcloud.com', {
        event_id: '$r',
        type: 'm.reaction',
        sender: '@alice:im.vongcloud.com',
        origin_server_ts: 1000,
        content: { 'm.relates_to': { rel_type: 'm.annotation', event_id: '$m', key: '📝' } },
      }),
    ).toBe(false)
    expect(api.sentEvents).toHaveLength(0)
  })
})
