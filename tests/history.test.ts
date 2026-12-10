import { describe, expect, it } from 'vitest'
import { normalizeHistoryTimeRange, queryRoomHistory, querySingleMessage } from '../src/history.js'
import type { MatrixRoomEvent } from '../src/matrix-client.js'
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
})
