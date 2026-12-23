import { describe, expect, it, vi } from 'vitest'
import { normalizeHistoryTimeRange, queryRoomHistory, querySingleMessage } from '../src/history.js'
import { MatrixClient, type MatrixRoomEvent } from '../src/matrix-client.js'
import { ChannelRpcError } from '../src/protocol.js'
import { MockMatrixApi } from './mock-matrix-api.js'

const textProjector = async (_ev: MatrixRoomEvent, cleanText: string) => ({ type: 'text' as const, text: cleanText })

describe('Matrix remote history & message lookup', () => {
  it('normalizes formal start/end and after/before aliases and rejects conflicts', () => {
    const r = normalizeHistoryTimeRange({
      after: '2026-12-01T00:00:00.000Z',
      before: '2026-12-02T00:00:00.000Z',
    })
    expect(r.startMs).toBe(Date.parse('2026-12-01T00:00:00.000Z'))
    expect(r.endMs).toBe(Date.parse('2026-12-02T00:00:00.000Z'))

    expect(() =>
      normalizeHistoryTimeRange({
        start: '2026-12-01T00:00:00.000Z',
        after: '2026-12-01T01:00:00.000Z',
      }),
    ).toThrowError(/冲突/)

    expect(() =>
      normalizeHistoryTimeRange({
        start: '2026-12-03T00:00:00.000Z',
        end: '2026-12-02T00:00:00.000Z',
      }),
    ).toThrowError(/早于/)
  })

  it('paginates Synapse history in ascending chronological order, skips edits, and filters keywords', async () => {
    const api = new MockMatrixApi()
    const roomId = '!group1:im.vongcloud.com'
    const baseTs = Date.parse('2026-12-09T10:00:00.000Z')

    api.getRoomMessages = async (_room, params) => {
      if (!params.from) {
        return {
          start: 's1',
          end: 'p2',
          chunk: [
            {
              event_id: '$e_edit',
              type: 'm.room.message',
              sender: '@alice:im.vongcloud.com',
              origin_server_ts: baseTs + 40_000,
              content: { msgtype: 'm.text', body: 'edited', 'm.relates_to': { rel_type: 'm.replace', event_id: '$e3' } },
            },
            {
              event_id: '$e3',
              type: 'm.room.message',
              sender: '@alice:im.vongcloud.com',
              origin_server_ts: baseTs + 30_000,
              content: { msgtype: 'm.text', body: '第三条部署状态报告' },
            },
            {
              event_id: '$e2',
              type: 'm.room.message',
              sender: '@bob:im.vongcloud.com',
              origin_server_ts: baseTs + 20_000,
              content: { msgtype: 'm.text', body: '第二条普通闲聊' },
            },
          ],
        }
      }
      return {
        start: 'p2',
        chunk: [
          {
            event_id: '$e1',
            type: 'm.room.message',
            sender: '@alice:im.vongcloud.com',
            origin_server_ts: baseTs + 10_000,
            content: { msgtype: 'm.text', body: '第一条架构讨论 部署方案' },
          },
        ],
      }
    }

    const res = await queryRoomHistory(api, roomId, { session_id: 's1', keyword: '部署' }, textProjector)
    expect(res.items.map(i => i.platform_message_id)).toEqual(['$e1', '$e3'])
  })

  it('throws CHANNEL_HISTORY_UNAVAILABLE with earliest_scanned_timestamp when exceeding 10-page scan budget', async () => {
    const api = new MockMatrixApi()
    const roomId = '!group1:im.vongcloud.com'
    const baseTs = Date.parse('2026-12-09T10:00:00.000Z')
    let pageIdx = 0

    api.getRoomMessages = async () => {
      pageIdx++
      const ts = baseTs - pageIdx * 1000
      return {
        start: `s_${pageIdx}`,
        end: `tok_${pageIdx}`,
        chunk: [
          {
            event_id: `$ev_${pageIdx}`,
            type: 'm.room.message',
            sender: '@alice:im.vongcloud.com',
            origin_server_ts: ts,
            content: { msgtype: 'm.text', body: 'unrelated chat' },
          },
        ],
      }
    }

    await expect(
      queryRoomHistory(api, roomId, { session_id: 's1', keyword: 'never-matches' }, textProjector),
    ).rejects.toMatchObject({
      code: 'CHANNEL_HISTORY_UNAVAILABLE',
      details: {
        earliest_scanned_timestamp: new Date(baseTs - 10_000).toISOString(),
      },
    })
  })

  it('queries a single message by event_id', async () => {
    const api = new MockMatrixApi()
    const roomId = '!group1:im.vongcloud.com'
    api.events.set(`${roomId}\0$single`, {
      event_id: '$single',
      type: 'm.room.message',
      sender: '@bob:im.vongcloud.com',
      origin_server_ts: Date.parse('2026-12-09T12:00:00.000Z'),
      content: { msgtype: 'm.text', body: '单条消息详情' },
    })

    const msg = await querySingleMessage(api, roomId, '$single', textProjector)
    expect(msg.platform_message_id).toBe('$single')
    expect(msg.content.text).toBe('单条消息详情')
  })

  it('calls GET /_matrix/client/v1/rooms/.../relations/.../m.thread with dir, limit, and from params', async () => {
    const calls: Array<{ url: string; method?: string }> = []
    const fetchImpl = vi.fn(async (url: string | URL | Request, init?: RequestInit) => {
      calls.push({ url: String(url), method: init?.method })
      return new Response(
        JSON.stringify({
          chunk: [
            {
              event_id: '$r1',
              type: 'm.room.message',
              sender: '@alice:im.vongcloud.com',
              origin_server_ts: 1_700_000_001_000,
              content: { msgtype: 'm.text', body: 'reply' },
            },
          ],
          next_batch: 'nb_2',
          prev_batch: 'pb_1',
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } },
      )
    })
    const client = new MatrixClient({
      homeserverUrl: 'https://im.vongcloud.com',
      asToken: 'as-tok',
      botUserId: '@crabot-dev:im.vongcloud.com',
      fetchImpl: fetchImpl as unknown as typeof globalThis.fetch,
    })

    const res = await client.getEventRelations('!group1:im.vongcloud.com', '$root_1', 'm.thread', {
      dir: 'b',
      limit: 50,
      from: 'tok_1',
    })
    expect(calls).toHaveLength(1)
    expect(calls[0].method).toBe('GET')
    const parsed = new URL(calls[0].url)
    expect(parsed.pathname).toBe('/_matrix/client/v1/rooms/!group1%3Aim.vongcloud.com/relations/%24root_1/m.thread')
    expect(parsed.searchParams.get('dir')).toBe('b')
    expect(parsed.searchParams.get('limit')).toBe('50')
    expect(parsed.searchParams.get('from')).toBe('tok_1')
    expect(parsed.searchParams.get('user_id')).toBe('@crabot-dev:im.vongcloud.com')
    expect(res.chunk).toHaveLength(1)
    expect(res.next_batch).toBe('nb_2')
    expect(res.prev_batch).toBe('pb_1')
  })

  it('queries multi-page thread relations, pins root event in ascending order, respects limit/filters, and handles missing root', async () => {
    const api = new MockMatrixApi()
    const roomId = '!group1:im.vongcloud.com'
    const baseTs = Date.parse('2026-12-09T10:00:00.000Z')
    const relationsSpy = vi.fn(async (_room: string, _ev: string, _rel: string, params?: { from?: string; dir?: 'b' | 'f'; limit?: number }) => {
      if (!params?.from) {
        return {
          chunk: [
            {
              event_id: '$r3',
              type: 'm.room.message',
              sender: '@alice:im.vongcloud.com',
              origin_server_ts: baseTs + 30_000,
              content: {
                msgtype: 'm.text',
                body: '第三条：测试通过 DEPLOY',
                'm.relates_to': { rel_type: 'm.thread', event_id: '$root', is_falling_back: true, 'm.in_reply_to': { event_id: '$root' } },
              },
            },
            {
              event_id: '$r2',
              type: 'm.room.message',
              sender: '@bob:im.vongcloud.com',
              origin_server_ts: baseTs + 20_000,
              content: {
                msgtype: 'm.text',
                body: '第二条：普通讨论',
                'm.relates_to': { rel_type: 'm.thread', event_id: '$root', is_falling_back: true, 'm.in_reply_to': { event_id: '$root' } },
              },
            },
          ],
          next_batch: 'nb_2',
        }
      }
      return {
        chunk: [
          {
            event_id: '$r1',
            type: 'm.room.message',
            sender: '@alice:im.vongcloud.com',
            origin_server_ts: baseTs + 10_000,
            content: {
              msgtype: 'm.text',
              body: '第一条跟帖 DEPLOY',
            },
          },
        ],
      }
    })
    api.getEventRelations = relationsSpy
    api.events.set(`${roomId}\0$root`, {
      event_id: '$root',
      type: 'm.room.message',
      sender: '@alice:im.vongcloud.com',
      origin_server_ts: baseTs,
      content: { msgtype: 'm.text', body: '主楼发起 DEPLOY' },
    })

    // 1. Full thread merges root + all relation pages in chronological ascending order
    const full = await queryRoomHistory(api, roomId, { session_id: 's1', thread_id: '$root' }, textProjector)
    expect(full.items.map(i => i.platform_message_id)).toEqual(['$root', '$r1', '$r2', '$r3'])
    expect(full.items.every(i => i.features.thread_id === '$root')).toBe(true)

    // 2. limit short-circuits on newest replies without calling getEvent(root)
    const getEventSpy = vi.spyOn(api, 'getEvent')
    const capped = await queryRoomHistory(api, roomId, { session_id: 's1', thread_id: '$root', limit: 2 }, textProjector)
    expect(capped.items.map(i => i.platform_message_id)).toEqual(['$r2', '$r3'])
    expect(getEventSpy).not.toHaveBeenCalled()

    // 3. time_range + keyword apply across replies and pinned root
    const filtered = await queryRoomHistory(
      api,
      roomId,
      {
        session_id: 's1',
        thread_id: '$root',
        keyword: 'deploy',
        time_range: { start: new Date(baseTs).toISOString(), end: new Date(baseTs + 25_000).toISOString() },
      },
      textProjector,
    )
    expect(filtered.items.map(i => i.platform_message_id)).toEqual(['$root', '$r1'])

    // 4. Redacted/missing root tolerated when relation events exist; missing root throws NOT_FOUND when empty
    api.events.delete(`${roomId}\0$root`)
    const withoutRoot = await queryRoomHistory(api, roomId, { session_id: 's1', thread_id: '$root' }, textProjector)
    expect(withoutRoot.items.map(i => i.platform_message_id)).toEqual(['$r1', '$r2', '$r3'])

    api.getEventRelations = async () => ({ chunk: [] })
    await expect(
      queryRoomHistory(api, roomId, { session_id: 's1', thread_id: '$missing' }, textProjector),
    ).rejects.toMatchObject({ code: 'NOT_FOUND' })

    // 5. Invalid thread_id rejects with INVALID_ARGUMENT before any API call
    const spyEmpty = vi.fn(async () => ({ chunk: [] }))
    api.getEventRelations = spyEmpty
    for (const bad of ['', '   ', 123 as unknown as string]) {
      await expect(
        queryRoomHistory(api, roomId, { session_id: 's1', thread_id: bad }, textProjector),
      ).rejects.toBeInstanceOf(ChannelRpcError)
      await expect(
        queryRoomHistory(api, roomId, { session_id: 's1', thread_id: bad }, textProjector),
      ).rejects.toMatchObject({ code: 'INVALID_ARGUMENT' })
    }
    expect(spyEmpty).not.toHaveBeenCalled()
  })
})
