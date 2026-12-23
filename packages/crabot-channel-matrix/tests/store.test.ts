import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { paginate } from '../src/protocol.js'
import { Store } from '../src/store.js'

const tempDirs: string[] = []
function makeTempDir() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'matrix-store-'))
  tempDirs.push(dir)
  return dir
}

afterEach(() => {
  while (tempDirs.length > 0) {
    fs.rmSync(tempDirs.pop()!, { recursive: true, force: true })
  }
})

describe('Store & paginate', () => {
  it('derives deterministic session IDs across restarts and persists sessions/direct rooms/next_batch', () => {
    const dir = makeTempDir()
    const s1 = new Store(dir, 'channel-matrix')
    const { session, created } = s1.upsertSession('!room1:im.vongcloud.com', 'group', '研发群', '@alice:im.vongcloud.com')
    expect(created).toBe(true)
    expect(session.id).toHaveLength(24)
    expect(session.permissions.tool_access.shell).toBe(false)

    s1.saveNextBatch('s100_200')
    s1.addDirectRoom('@bob:im.vongcloud.com', '!dm1:im.vongcloud.com')

    const s2 = new Store(dir, 'channel-matrix')
    expect(s2.session(session.id).title).toBe('研发群')
    expect(s2.loadNextBatch()).toBe('s100_200')
    expect(s2.isDirectRoom('!dm1:im.vongcloud.com')).toBe(true)
    expect(s2.findDirectRoomForUser('@bob:im.vongcloud.com')).toBe('!dm1:im.vongcloud.com')
  })

  it('prunes cached messages by max_days and max_messages_per_session while deduping platform_message_id', () => {
    const dir = makeTempDir()
    const store = new Store(dir, 'channel-matrix')
    const { session } = store.upsertSession('!r1:im.vongcloud.com', 'group', 'Test')
    const cache = { max_days: 7, max_messages_per_session: 2 }

    const now = Date.now()
    store.appendMessage(
      session.id,
      {
        platform_message_id: '$old',
        sender: { platform_user_id: '@u:x', platform_display_name: 'u' },
        content: { type: 'text', text: 'expired' },
        features: { is_mention_crab: false },
        platform_timestamp: new Date(now - 10 * 86_400_000).toISOString(),
      },
      cache,
    )
    store.appendMessage(
      session.id,
      {
        platform_message_id: '$m1',
        sender: { platform_user_id: '@u:x', platform_display_name: 'u' },
        content: { type: 'text', text: 'one' },
        features: { is_mention_crab: false },
        platform_timestamp: new Date(now - 3000).toISOString(),
      },
      cache,
    )
    store.appendMessage(
      session.id,
      {
        platform_message_id: '$m1',
        sender: { platform_user_id: '@u:x', platform_display_name: 'u' },
        content: { type: 'text', text: 'duplicate ignored' },
        features: { is_mention_crab: false },
        platform_timestamp: new Date(now - 2500).toISOString(),
      },
      cache,
    )
    store.appendMessage(
      session.id,
      {
        platform_message_id: '$m2',
        sender: { platform_user_id: '@u:x', platform_display_name: 'u' },
        content: { type: 'text', text: 'two' },
        features: { is_mention_crab: false },
        platform_timestamp: new Date(now - 2000).toISOString(),
      },
      cache,
    )
    store.appendMessage(
      session.id,
      {
        platform_message_id: '$m3',
        sender: { platform_user_id: '@u:x', platform_display_name: 'u' },
        content: { type: 'text', text: 'three' },
        features: { is_mention_crab: false },
        platform_timestamp: new Date(now - 1000).toISOString(),
      },
      cache,
    )

    const rows = store.messages(session.id, cache)
    expect(rows.map(r => r.platform_message_id)).toEqual(['$m2', '$m3'])
  })

  it('gives limit priority over pagination and rejects invalid limits', () => {
    const items = [1, 2, 3, 4, 5]
    const limited = paginate(items, { page: 2, page_size: 2 }, 3)
    expect(limited).toEqual({
      items: [3, 4, 5],
      pagination: { page: 1, page_size: 3, total_items: 3, total_pages: 1 },
    })
    expect(() => paginate(items, undefined, 0)).toThrowError(/正整数/)
    expect(() => paginate(items, { page: 1, page_size: 101 })).toThrowError(/分页参数无效/)
  })
})
