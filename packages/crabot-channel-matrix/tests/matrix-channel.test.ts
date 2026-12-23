import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { mountMatrixChannel } from '../src/main.js'
import { MatrixChannel, resolveKrokiAuthToken } from '../src/matrix-channel.js'
import type { ChannelPluginContext, ChannelService, Event } from '../src/protocol.js'
import { MockMatrixApi } from './mock-matrix-api.js'

const tempDirs: string[] = []
function makeTempDir() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'matrix-ch-'))
  tempDirs.push(dir)
  return dir
}

afterEach(() => {
  vi.useRealTimers()
  while (tempDirs.length > 0) {
    fs.rmSync(tempDirs.pop()!, { recursive: true, force: true })
  }
})

const BASE_ENV = {
  MATRIX_HOMESERVER_URL: 'https://im.vongcloud.com',
  MATRIX_AS_TOKEN: 'as-secret-token',
  MATRIX_BOT_USER_ID: '@crabot-dev:im.vongcloud.com',
  MATRIX_BOT_DISPLAY_NAME: 'Crabot Dev',
}

describe('MatrixChannel & Cordis host integration', () => {
  it('mounts cleanly into CordisChannelHost context and tears down via ctx.effect', async () => {
    const dir = makeTempDir()
    const api = new MockMatrixApi()
    const emitted: Event[] = []
    const disposers: Array<() => Promise<void>> = []

    const ctx: ChannelPluginContext = {
      crabotChannels: new Map<string, ChannelService>(),
      async effect(cb) {
        disposers.push(await cb())
      },
      emit(_name, event) {
        emitted.push(event as Event)
      },
    }

    await mountMatrixChannel(
      ctx,
      { module_id: 'channel-matrix', port: 18100, data_dir: dir, env: BASE_ENV },
      { api },
    )

    const svc = ctx.crabotChannels.get('channel-matrix')!
    expect(svc).toBeDefined()
    expect(api.registeredUsers).toEqual(['crabot-dev'])
    expect(api.displayNameUpdates).toEqual([{ userId: '@crabot-dev:im.vongcloud.com', displayName: 'Crabot Dev' }])

    const health = await svc.getHealthDetails()
    expect(health.platform).toBe('matrix')
    expect(health.platform_connected).toBe(true)

    const caps = svc.methods.get_capabilities({}) as Record<string, unknown>
    expect(caps.supported_features).toEqual(['mention', 'quote', 'reaction', 'thread'])

    while (disposers.length > 0) {
      await disposers.pop()!()
    }
    expect(ctx.crabotChannels.size).toBe(0)
  })

  it('dispatches channel events via awaited ctx.parallel with structuredClone when available', async () => {
    const dir = makeTempDir()
    const api = new MockMatrixApi()
    const parallelCalls: Array<{ name: string; event: Event }> = []
    const emitCalls: unknown[] = []
    const disposers: Array<() => Promise<void>> = []
    let parallelResolved = false

    const ctx: ChannelPluginContext = {
      crabotChannels: new Map<string, ChannelService>(),
      async effect(cb) {
        disposers.push(await cb())
      },
      async parallel(eventName, event) {
        await new Promise(resolve => setTimeout(resolve, 10))
        parallelResolved = true
        parallelCalls.push({ name: eventName, event: event as Event })
      },
      emit(eventName, event) {
        emitCalls.push({ eventName, event })
      },
    }

    await mountMatrixChannel(
      ctx,
      { module_id: 'channel-matrix', port: 18105, data_dir: dir, env: BASE_ENV },
      { api },
    )

    const svc = ctx.crabotChannels.get('channel-matrix')!
    await svc.methods.sync_sessions({})
    expect(parallelResolved).toBe(true)
    expect(emitCalls).toHaveLength(0)
    expect(parallelCalls.some(c => c.name === 'crabot/channel-event' && c.event.type === 'channel.session_changed')).toBe(true)

    while (disposers.length > 0) {
      await disposers.pop()!()
    }
  })

  it('auto-joins direct invites, allows multi-agent @mentions, respects hot-reloaded only_respond_to_mentions, and drops self-echo', async () => {
    const dir = makeTempDir()
    const api = new MockMatrixApi()
    const events: Event[] = []
    const channel = new MatrixChannel(
      { module_id: 'channel-matrix', port: 18101, data_dir: dir, env: BASE_ENV },
      {
        api,
        publishEvent: ev => {
          events.push(ev)
        },
      },
    )

    await channel.start()

    // 1. Direct invite from Bob -> auto-join & mark DM room as private
    await channel.processSyncResponse(
      {
        next_batch: 'b2',
        rooms: {
          invite: {
            '!dm_bob:im.vongcloud.com': {
              invite_state: {
                events: [
                  {
                    type: 'm.room.member',
                    state_key: '@crabot-dev:im.vongcloud.com',
                    sender: '@bob:im.vongcloud.com',
                    content: { membership: 'invite', is_direct: true },
                  },
                ],
              },
            },
          },
        },
      },
      false,
    )
    expect(api.joinedCalls).toContain('!dm_bob:im.vongcloud.com')

    // 2. Group room: unmentioned message dropped, other-agent @mention passes, self-echo dropped, thread relation preserved
    await channel.processSyncResponse(
      {
        next_batch: 'b3',
        rooms: {
          join: {
            '!group1:im.vongcloud.com': {
              timeline: {
                events: [
                  {
                    event_id: '$noise',
                    type: 'm.room.message',
                    sender: '@alice:im.vongcloud.com',
                    origin_server_ts: 1_700_000_001_000,
                    content: { msgtype: 'm.text', body: '普通群聊不点名' },
                  },
                  {
                    event_id: '$self',
                    type: 'm.room.message',
                    sender: '@crabot-dev:im.vongcloud.com',
                    origin_server_ts: 1_700_000_002_000,
                    content: {
                      msgtype: 'm.text',
                      body: 'self echo',
                      'm.mentions': { user_ids: ['@crabot-dev:im.vongcloud.com'] },
                    },
                  },
                  {
                    event_id: '$agent_ping',
                    type: 'm.room.message',
                    sender: '@crabot-pm:im.vongcloud.com',
                    origin_server_ts: 1_700_000_003_000,
                    content: {
                      msgtype: 'm.text',
                      body: '@crabot-dev 请实现接口',
                      'm.mentions': { user_ids: ['@crabot-dev:im.vongcloud.com'] },
                      'm.relates_to': {
                        rel_type: 'm.thread',
                        event_id: '$thread_root_1',
                        is_falling_back: true,
                        'm.in_reply_to': { event_id: '$prev' },
                      },
                    },
                  },
                ],
              },
            },
            '!dm_bob:im.vongcloud.com': {
              timeline: {
                events: [
                  {
                    event_id: '$dm1',
                    type: 'm.room.message',
                    sender: '@bob:im.vongcloud.com',
                    origin_server_ts: 1_700_000_004_000,
                    content: { msgtype: 'm.text', body: '私聊不需要@' },
                  },
                ],
              },
            },
          },
        },
      },
      false,
    )

    const msgEvents = events.filter(e => e.type === 'channel.message_received')
    expect(msgEvents).toHaveLength(2)
    const firstMsg = (msgEvents[0].payload as { message: { platform_message_id: string; sender: { platform_user_id: string }; features: { is_mention_crab: boolean; thread_id?: string }; session: { type: string } } }).message
    expect(firstMsg.platform_message_id).toBe('$agent_ping')
    expect(firstMsg.sender.platform_user_id).toBe('@crabot-pm:im.vongcloud.com')
    expect(firstMsg.features.is_mention_crab).toBe(true)
    expect(firstMsg.features.thread_id).toBe('$thread_root_1')
    expect(firstMsg.session.type).toBe('group')

    const secondMsg = (msgEvents[1].payload as { message: { platform_message_id: string; session: { type: string } } }).message
    expect(secondMsg.platform_message_id).toBe('$dm1')
    expect(secondMsg.session.type).toBe('private')

    // 3. Hot-reload only_respond_to_mentions -> false
    const svc = channel.channelService()
    const updateRes = await svc.methods.update_config({ config: { group: { only_respond_to_mentions: false } } }) as { requires_restart: boolean }
    expect(updateRes.requires_restart).toBe(false)

    await channel.processSyncResponse(
      {
        next_batch: 'b4',
        rooms: {
          join: {
            '!group1:im.vongcloud.com': {
              timeline: {
                events: [
                  {
                    event_id: '$open_group',
                    type: 'm.room.message',
                    sender: '@alice:im.vongcloud.com',
                    origin_server_ts: 1_700_000_005_000,
                    content: { msgtype: 'm.text', body: '热更新后未点名也能收到' },
                  },
                ],
              },
            },
          },
        },
      },
      false,
    )

    expect(events.filter(e => e.type === 'channel.message_received')).toHaveLength(3)
    await channel.stop()
  })

  it('supports send_message (ignores system delivery metadata), add_reaction 👀, DM convergence, contacts/groups/members, and delete_session', async () => {
    const dir = makeTempDir()
    const api = new MockMatrixApi()
    const emitted: Event[] = []
    const fetchImpl = vi.fn(async () => new Response('not-used', { status: 404 }))
    const channel = new MatrixChannel(
      { module_id: 'channel-matrix', port: 18102, data_dir: dir, env: BASE_ENV },
      {
        api,
        publishEvent: ev => {
          emitted.push(ev)
        },
        fetchImpl: fetchImpl as unknown as typeof globalThis.fetch,
      },
    )
    await channel.start()
    const svc = channel.channelService()

    const syncRes = (await svc.methods.sync_sessions({})) as { added: number; updated: number; removed: number }
    expect(syncRes.added).toBe(1)

    const sessions = (await svc.methods.get_sessions({})) as { items: Array<{ id: string; platform_session_id: string }> }
    const groupSessionId = sessions.items[0].id

    const sendRes = (await svc.methods.send_message({
      session_id: groupSessionId,
      content: { type: 'text', text: '**完成** `req_ok`' },
      features: {
        mentions: [{ platform_user_id: '@alice:im.vongcloud.com', at_name: 'Alice' }],
        quote_message_id: '$q99',
      },
      request_ids: ['req-secret-1'],
      delivery_id: 'deliv-secret-2',
      task_id: 'task-secret-3',
    })) as { platform_message_id: string }

    expect(sendRes.platform_message_id).toBe('$sent_1')
    const sentPayload = api.sentEvents[0].content
    expect(JSON.stringify(sentPayload)).not.toContain('req-secret-1')
    expect(JSON.stringify(sentPayload)).not.toContain('deliv-secret-2')
    expect(JSON.stringify(sentPayload)).not.toContain('task-secret-3')
    expect(sentPayload['m.mentions']).toEqual({ user_ids: ['@alice:im.vongcloud.com'] })
    expect(sentPayload['m.relates_to']).toEqual({ 'm.in_reply_to': { event_id: '$q99' } })

    await svc.methods.add_reaction({ session_id: groupSessionId, platform_message_id: '$q99', kind: 'acknowledged' })
    expect(api.sentEvents[1].eventType).toBe('m.reaction')
    expect((api.sentEvents[1].content['m.relates_to'] as Record<string, unknown>).key).toBe('👀')

    const contacts = (await svc.methods.list_contacts({})) as { items: Array<{ platform_user_id: string }> }
    expect(contacts.items.map(c => c.platform_user_id)).not.toContain('@crabot-dev:im.vongcloud.com')

    const members = (await svc.methods.list_group_members({ session_id: groupSessionId })) as {
      member_count: number
      members_complete: boolean
      items: Array<{ platform_user_id: string; role: string }>
    }
    expect(members.members_complete).toBe(true)
    expect(members.member_count).toBe(3)
    expect(members.items.find(m => m.platform_user_id === '@alice:im.vongcloud.com')?.role).toBe('owner')

    // find_or_create_private_session converges repeat calls to the same DM room
    const dm1 = (await svc.methods.find_or_create_private_session({ platform_user_id: '@bob:im.vongcloud.com' })) as {
      created: boolean
      session: { id: string }
    }
    const dm2 = (await svc.methods.find_or_create_private_session({ platform_user_id: '@bob:im.vongcloud.com' })) as {
      created: boolean
      session: { id: string }
    }
    expect(dm1.created).toBe(true)
    expect(dm2.created).toBe(false)
    expect(dm2.session.id).toBe(dm1.session.id)

    const del = (await svc.methods.delete_session({ session_id: groupSessionId })) as { deleted: boolean }
    expect(del.deleted).toBe(true)
    expect(emitted.some(e => e.type === 'channel.session_changed' && (e.payload as { type: string }).type === 'removed')).toBe(true)

    await channel.stop()
  })

  it('attaches as_token to Kroki requests only when same-origin with homeserver_url', async () => {
    expect(
      resolveKrokiAuthToken(
        'https://im.vongcloud.com/_crabot/kroki/mermaid/png',
        'https://im.vongcloud.com',
        'as-secret-token',
      ),
    ).toBe('as-secret-token')
    expect(resolveKrokiAuthToken('https://kroki.io', 'https://im.vongcloud.com', 'as-secret-token')).toBeUndefined()
    expect(resolveKrokiAuthToken('http://127.0.0.1:18007', 'https://im.vongcloud.com', 'as-secret-token')).toBeUndefined()
    expect(resolveKrokiAuthToken('not-a-url', 'https://im.vongcloud.com', 'as-secret-token')).toBeUndefined()

    const VALID_PNG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x0d])
    const seenKrokiAuth: Array<{ url: string; auth: string | null }> = []
    const runSendWithKroki = async (krokiUrl: string) => {
      const dir = makeTempDir()
      const api = new MockMatrixApi()
      const fetchImpl = vi.fn(async (url: string | URL | Request, init?: RequestInit) => {
        seenKrokiAuth.push({ url: String(url), auth: new Headers(init?.headers).get('Authorization') })
        return new Response(VALID_PNG, { status: 200, headers: { 'Content-Type': 'image/png' } })
      })
      const channel = new MatrixChannel(
        {
          module_id: 'channel-matrix',
          port: 18103,
          data_dir: dir,
          env: { ...BASE_ENV, MATRIX_KROKI_URL: krokiUrl },
        },
        { api, fetchImpl: fetchImpl as unknown as typeof globalThis.fetch },
      )
      await channel.start()
      const svc = channel.channelService()
      await svc.methods.sync_sessions({})
      const sessions = (await svc.methods.get_sessions({})) as { items: Array<{ id: string }> }
      await svc.methods.send_message({
        session_id: sessions.items[0].id,
        content: { type: 'text', text: '```mermaid\ngraph LR; A-->B;\n```' },
      })
      await channel.stop()
    }

    await runSendWithKroki('https://im.vongcloud.com/_crabot/kroki/mermaid/png')
    await runSendWithKroki('https://kroki.io')

    expect(seenKrokiAuth).toEqual([
      { url: 'https://im.vongcloud.com/_crabot/kroki/mermaid/png', auth: 'Bearer as-secret-token' },
      { url: 'https://kroki.io/mermaid/png', auth: null },
    ])
  })

  it('sends MSC3440-compliant m.thread relations across split text and media, caches thread_id locally, and validates thread_id', async () => {
    const dir = makeTempDir()
    const api = new MockMatrixApi()
    const channel = new MatrixChannel(
      { module_id: 'channel-matrix', port: 18104, data_dir: dir, env: BASE_ENV },
      { api },
    )
    await channel.start()
    const svc = channel.channelService()
    await svc.methods.sync_sessions({})
    const sessionId = ((await svc.methods.get_sessions({})) as { items: Array<{ id: string }> }).items[0].id

    const mediaPath = path.join(dir, 'report.txt')
    fs.writeFileSync(mediaPath, 'thread artifact')

    // 1. thread_id without quote across >16k multi-chunk text + attachment
    const longText = `${'a'.repeat(10_000)}\n\n${'b'.repeat(10_000)}`
    const threadRes = (await svc.methods.send_message({
      session_id: sessionId,
      content: { type: 'file', text: longText, file_path: mediaPath },
      features: { thread_id: '$thread_a' },
    })) as { platform_message_id: string; thread_id?: string; sent_platform_message_ids?: string[] }

    expect(threadRes.thread_id).toBe('$thread_a')
    expect(threadRes.sent_platform_message_ids?.length).toBeGreaterThanOrEqual(3)
    expect(api.sentEvents).toHaveLength(threadRes.sent_platform_message_ids!.length)

    for (const ev of api.sentEvents) {
      expect(ev.content['m.relates_to']).toEqual({
        rel_type: 'm.thread',
        event_id: '$thread_a',
        is_falling_back: true,
        'm.in_reply_to': { event_id: '$thread_a' },
      })
    }

    // Both text chunks and media event are stored locally with features.thread_id
    const stored = (channel as any).store.messages(sessionId, { max_days: 30, max_messages_per_session: 1000 })
    for (const sentId of threadRes.sent_platform_message_ids!) {
      expect(stored.find((m: any) => m.platform_message_id === sentId)?.features.thread_id).toBe('$thread_a')
    }

    // 2. thread_id + quote_message_id: chunk 0 sets is_falling_back=false targeting quote, subsequent chunks/media fall back to thread root
    api.sentEvents.length = 0
    const combinedRes = (await svc.methods.send_message({
      session_id: sessionId,
      content: { type: 'file', text: longText, file_path: mediaPath },
      features: { thread_id: '$thread_b', quote_message_id: '$sub_msg' },
    })) as { thread_id?: string }
    expect(combinedRes.thread_id).toBe('$thread_b')
    expect(api.sentEvents[0].content['m.relates_to']).toEqual({
      rel_type: 'm.thread',
      event_id: '$thread_b',
      is_falling_back: false,
      'm.in_reply_to': { event_id: '$sub_msg' },
    })
    for (const ev of api.sentEvents.slice(1)) {
      expect(ev.content['m.relates_to']).toEqual({
        rel_type: 'm.thread',
        event_id: '$thread_b',
        is_falling_back: true,
        'm.in_reply_to': { event_id: '$thread_b' },
      })
    }

    // 3. Invalid thread_id rejects with INVALID_ARGUMENT before any API calls
    api.sentEvents.length = 0
    for (const bad of ['', '   ']) {
      await expect(
        svc.methods.send_message({
          session_id: sessionId,
          content: { type: 'text', text: 'bad' },
          features: { thread_id: bad },
        }),
      ).rejects.toMatchObject({ code: 'INVALID_ARGUMENT' })
    }
    expect(api.sentEvents).toHaveLength(0)

    await channel.stop()
  })

  it('enforces D2 3-tier participation gate across Tier 1 cache, Tier 2 restart store, Tier 3 cold relations/root, negative cache flip, and 3s abort timeout', async () => {
    const dir = makeTempDir()
    const api = new MockMatrixApi()
    const events: Event[] = []
    const warnings: string[] = []
    const now = Date.now() - 60_000
    const createChannel = (customEvents = events) =>
      new MatrixChannel(
        { module_id: 'channel-matrix', port: 18105, data_dir: dir, env: BASE_ENV },
        {
          api,
          publishEvent: ev => {
            customEvents.push(ev)
          },
          onWarn: msg => {
            warnings.push(msg)
          },
        },
      )

    const ch = createChannel()
    await ch.start()
    const svc = ch.channelService()
    await svc.methods.sync_sessions({})
    const sessionId = ((await svc.methods.get_sessions({})) as { items: Array<{ id: string }> }).items[0].id

    const relationsSpy = vi.spyOn(api, 'getEventRelations')
    const getEventSpy = vi.spyOn(api, 'getEvent')

    // 1. Non-thread unmentioned message dropped without cold check
    await ch.processSyncResponse({
      next_batch: 'b_gate_1',
      rooms: {
        join: {
          '!group1:im.vongcloud.com': {
            timeline: {
              events: [
                {
                  event_id: '$noise_main',
                  type: 'm.room.message',
                  sender: '@alice:im.vongcloud.com',
                  origin_server_ts: now + 1000,
                  content: { msgtype: 'm.text', body: 'main chat chatter' },
                },
              ],
            },
          },
        },
      },
    }, false)
    expect(events.filter(e => e.type === 'channel.message_received')).toHaveLength(0)
    expect(relationsSpy).not.toHaveBeenCalled()

    // 2. Inbound @bot in thread $t_tier1 -> follow-up without @bot admitted via Tier 1 memory cache (is_mention_crab=false)
    await ch.processSyncResponse({
      next_batch: 'b_gate_2',
      rooms: {
        join: {
          '!group1:im.vongcloud.com': {
            timeline: {
              events: [
                {
                  event_id: '$t1_ping',
                  type: 'm.room.message',
                  sender: '@alice:im.vongcloud.com',
                  origin_server_ts: now + 2000,
                  content: {
                    msgtype: 'm.text',
                    body: '@crabot-dev please review',
                    'm.mentions': { user_ids: ['@crabot-dev:im.vongcloud.com'] },
                    'm.relates_to': { rel_type: 'm.thread', event_id: '$t_tier1', is_falling_back: true, 'm.in_reply_to': { event_id: '$t_tier1' } },
                  },
                },
                {
                  event_id: '$t1_follow',
                  type: 'm.room.message',
                  sender: '@alice:im.vongcloud.com',
                  origin_server_ts: now + 3000,
                  content: {
                    msgtype: 'm.text',
                    body: 'here are the extra logs',
                    'm.relates_to': { rel_type: 'm.thread', event_id: '$t_tier1', is_falling_back: true, 'm.in_reply_to': { event_id: '$t_tier1' } },
                  },
                },
              ],
            },
          },
        },
      },
    }, false)
    let msgs = events.filter(e => e.type === 'channel.message_received').map(e => (e.payload as any).message)
    expect(msgs).toHaveLength(2)
    expect(msgs[1].features).toMatchObject({ thread_id: '$t_tier1', is_mention_crab: false })
    expect(relationsSpy).not.toHaveBeenCalled()

    // 3. Tier 2 local store across restart:
    //    (a) root event @bot without thread relation ($t_root_sym)
    //    (b) outbound media-only send_message into $t_media_out
    await ch.processSyncResponse({
      next_batch: 'b_gate_3',
      rooms: {
        join: {
          '!group1:im.vongcloud.com': {
            timeline: {
              events: [
                {
                  event_id: '$t_root_sym',
                  type: 'm.room.message',
                  sender: '@alice:im.vongcloud.com',
                  origin_server_ts: now + 4000,
                  content: {
                    msgtype: 'm.text',
                    body: '@crabot-dev track this',
                    'm.mentions': { user_ids: ['@crabot-dev:im.vongcloud.com'] },
                  },
                },
              ],
            },
          },
        },
      },
    }, false)
    const picPath = path.join(dir, 'diag.png')
    fs.writeFileSync(picPath, Buffer.from([0x89, 0x50, 0x4e, 0x47]))
    await svc.methods.send_message({
      session_id: sessionId,
      content: { type: 'image', file_path: picPath },
      features: { thread_id: '$t_media_out' },
    })
    await ch.stop()

    const restartedEvents: Event[] = []
    const restarted = createChannel(restartedEvents)
    await restarted.start()
    relationsSpy.mockClear()
    await restarted.processSyncResponse({
      next_batch: 'b_gate_4',
      rooms: {
        join: {
          '!group1:im.vongcloud.com': {
            timeline: {
              events: [
                {
                  event_id: '$follow_root_sym',
                  type: 'm.room.message',
                  sender: '@alice:im.vongcloud.com',
                  origin_server_ts: now + 5000,
                  content: {
                    msgtype: 'm.text',
                    body: 'follow-up on root ping',
                    'm.relates_to': { rel_type: 'm.thread', event_id: '$t_root_sym', is_falling_back: true, 'm.in_reply_to': { event_id: '$t_root_sym' } },
                  },
                },
                {
                  event_id: '$follow_media_out',
                  type: 'm.room.message',
                  sender: '@alice:im.vongcloud.com',
                  origin_server_ts: now + 6000,
                  content: {
                    msgtype: 'm.text',
                    body: 'follow-up after bot media',
                    'm.relates_to': { rel_type: 'm.thread', event_id: '$t_media_out', is_falling_back: true, 'm.in_reply_to': { event_id: '$t_media_out' } },
                  },
                },
              ],
            },
          },
        },
      },
    }, false)
    expect(restartedEvents.filter(e => e.type === 'channel.message_received')).toHaveLength(2)
    expect(relationsSpy).not.toHaveBeenCalled()

    // 4. Tier 3 cold checks: (a) bot reply in relations, (b) root @bot via getEvent
    api.eventRelations[`!group1:im.vongcloud.com\0$t_cold_reply\0m.thread`] = {
      chunk: [
        {
          event_id: '$bot_prev',
          type: 'm.room.message',
          sender: '@crabot-dev:im.vongcloud.com',
          origin_server_ts: now + 7000,
          content: { msgtype: 'm.text', body: 'bot joined earlier' },
        },
      ],
    }
    api.events.set(`!group1:im.vongcloud.com\0$t_cold_root`, {
      event_id: '$t_cold_root',
      type: 'm.room.message',
      sender: '@alice:im.vongcloud.com',
      origin_server_ts: now + 7500,
      content: {
        msgtype: 'm.text',
        body: '@crabot-dev initial root ping',
        'm.mentions': { user_ids: ['@crabot-dev:im.vongcloud.com'] },
      },
    })
    await restarted.processSyncResponse({
      next_batch: 'b_gate_5',
      rooms: {
        join: {
          '!group1:im.vongcloud.com': {
            timeline: {
              events: [
                {
                  event_id: '$cold_follow_1',
                  type: 'm.room.message',
                  sender: '@alice:im.vongcloud.com',
                  origin_server_ts: now + 8000,
                  content: {
                    msgtype: 'm.text',
                    body: 'cold reply match',
                    'm.relates_to': { rel_type: 'm.thread', event_id: '$t_cold_reply', is_falling_back: true, 'm.in_reply_to': { event_id: '$t_cold_reply' } },
                  },
                },
                {
                  event_id: '$cold_follow_2',
                  type: 'm.room.message',
                  sender: '@alice:im.vongcloud.com',
                  origin_server_ts: now + 9000,
                  content: {
                    msgtype: 'm.text',
                    body: 'cold root mention match',
                    'm.relates_to': { rel_type: 'm.thread', event_id: '$t_cold_root', is_falling_back: true, 'm.in_reply_to': { event_id: '$t_cold_root' } },
                  },
                },
              ],
            },
          },
        },
      },
    }, false)
    expect(restartedEvents.filter(e => e.type === 'channel.message_received')).toHaveLength(4)

    // 5. Negative cache + flip via inbound @bot and outbound send_message
    relationsSpy.mockClear()
    await restarted.processSyncResponse({
      next_batch: 'b_gate_6',
      rooms: {
        join: {
          '!group1:im.vongcloud.com': {
            timeline: {
              events: [
                {
                  event_id: '$neg_1',
                  type: 'm.room.message',
                  sender: '@alice:im.vongcloud.com',
                  origin_server_ts: now + 10_000,
                  content: {
                    msgtype: 'm.text',
                    body: 'stranger 1',
                    'm.relates_to': { rel_type: 'm.thread', event_id: '$t_neg', is_falling_back: true, 'm.in_reply_to': { event_id: '$t_neg' } },
                  },
                },
                {
                  event_id: '$neg_2',
                  type: 'm.room.message',
                  sender: '@alice:im.vongcloud.com',
                  origin_server_ts: now + 11_000,
                  content: {
                    msgtype: 'm.text',
                    body: 'stranger 2',
                    'm.relates_to': { rel_type: 'm.thread', event_id: '$t_neg', is_falling_back: true, 'm.in_reply_to': { event_id: '$t_neg' } },
                  },
                },
              ],
            },
          },
        },
      },
    }, false)
    expect(restartedEvents.filter(e => e.type === 'channel.message_received')).toHaveLength(4)
    expect(relationsSpy.mock.calls.filter(c => c[1] === '$t_neg')).toHaveLength(1)

    const restartedSvc = restarted.channelService()
    await restartedSvc.methods.send_message({
      session_id: sessionId,
      content: { type: 'text', text: 'bot joining $t_neg' },
      features: { thread_id: '$t_neg' },
    })
    await restarted.processSyncResponse({
      next_batch: 'b_gate_7',
      rooms: {
        join: {
          '!group1:im.vongcloud.com': {
            timeline: {
              events: [
                {
                  event_id: '$neg_after_send',
                  type: 'm.room.message',
                  sender: '@alice:im.vongcloud.com',
                  origin_server_ts: now + 12_000,
                  content: {
                    msgtype: 'm.text',
                    body: 'now admitted',
                    'm.relates_to': { rel_type: 'm.thread', event_id: '$t_neg', is_falling_back: true, 'm.in_reply_to': { event_id: '$t_neg' } },
                  },
                },
              ],
            },
          },
        },
      },
    }, false)
    expect(restartedEvents.filter(e => e.type === 'channel.message_received')).toHaveLength(5)

    // 5b. Negative cache flip via @bot inbound mention + RPC get_history(thread_id)
    relationsSpy.mockClear()
    await restarted.processSyncResponse({
      next_batch: 'b_gate_7b',
      rooms: {
        join: {
          '!group1:im.vongcloud.com': {
            timeline: {
              events: [
                {
                  event_id: '$neg_in_1',
                  type: 'm.room.message',
                  sender: '@alice:im.vongcloud.com',
                  origin_server_ts: now + 12_100,
                  content: {
                    msgtype: 'm.text',
                    body: 'stranger before ping',
                    'm.relates_to': { rel_type: 'm.thread', event_id: '$t_neg_in', is_falling_back: true, 'm.in_reply_to': { event_id: '$t_neg_in' } },
                  },
                },
                {
                  event_id: '$neg_in_ping',
                  type: 'm.room.message',
                  sender: '@alice:im.vongcloud.com',
                  origin_server_ts: now + 12_200,
                  content: {
                    msgtype: 'm.text',
                    body: '@crabot-dev chime in',
                    'm.mentions': { user_ids: ['@crabot-dev:im.vongcloud.com'] },
                    'm.relates_to': { rel_type: 'm.thread', event_id: '$t_neg_in', is_falling_back: true, 'm.in_reply_to': { event_id: '$t_neg_in' } },
                  },
                },
                {
                  event_id: '$neg_in_after',
                  type: 'm.room.message',
                  sender: '@alice:im.vongcloud.com',
                  origin_server_ts: now + 12_300,
                  content: {
                    msgtype: 'm.text',
                    body: 'follow-up after inbound ping',
                    'm.relates_to': { rel_type: 'm.thread', event_id: '$t_neg_in', is_falling_back: true, 'm.in_reply_to': { event_id: '$t_neg_in' } },
                  },
                },
              ],
            },
          },
        },
      },
    }, false)
    expect(relationsSpy.mock.calls.filter(c => c[1] === '$t_neg_in')).toHaveLength(1)
    expect(restartedEvents.filter(e => e.type === 'channel.message_received')).toHaveLength(7)

    const rpcHist = (await restartedSvc.methods.get_history({
      session_id: sessionId,
      thread_id: '$t_cold_reply',
    })) as { items: Array<{ platform_message_id: string }> }
    expect(rpcHist.items.map(m => m.platform_message_id)).toContain('$bot_prev')

    // 6. 3s timeout fails closed, aborts AbortSignal, and does not crash
    vi.useFakeTimers()
    let capturedSignal: AbortSignal | undefined
    let markColdStarted!: () => void
    const coldCheckStarted = new Promise<void>(resolve => { markColdStarted = resolve })
    relationsSpy.mockImplementationOnce((_room, _ev, _rel, _params, signal) => {
      capturedSignal = signal
      markColdStarted()
      return new Promise(() => {})
    })
    getEventSpy.mockImplementationOnce((_room, _ev, signal) => new Promise(() => {
      void signal
    }))

    const pending = restarted.processSyncResponse({
      next_batch: 'b_gate_timeout',
      rooms: {
        join: {
          '!group1:im.vongcloud.com': {
            timeline: {
              events: [
                {
                  event_id: '$timeout_follow',
                  type: 'm.room.message',
                  sender: '@alice:im.vongcloud.com',
                  origin_server_ts: now + 13_000,
                  content: {
                    msgtype: 'm.text',
                    body: 'timeout thread follow',
                    'm.relates_to': { rel_type: 'm.thread', event_id: '$t_timeout', is_falling_back: true, 'm.in_reply_to': { event_id: '$t_timeout' } },
                  },
                },
              ],
            },
          },
        },
      },
    }, false)
    await coldCheckStarted
    await vi.advanceTimersByTimeAsync(3100)
    await pending

    expect(capturedSignal?.aborted).toBe(true)
    expect(restartedEvents.filter(e => e.type === 'channel.message_received')).toHaveLength(7)
    expect(warnings.some(w => w.includes('cold thread participation check failed'))).toBe(true)
    vi.useRealTimers()
    await restarted.stop()
  })

  it('skips appservice registration and authenticates Kroki with MATRIX_ACCESS_TOKEN when configured', async () => {
    const dir = makeTempDir()
    const api = new MockMatrixApi()
    api.botUserId = '@bot-alice-999999:im.vongcloud.com'
    const krokiCalls: Array<{ url: string; auth: string | null }> = []
    const VALID_PNG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x0d])

    const channel = new MatrixChannel(
      {
        module_id: 'channel-matrix-personal',
        port: 18112,
        data_dir: dir,
        env: {
          MATRIX_HOMESERVER_URL: 'https://im.vongcloud.com',
          MATRIX_ACCESS_TOKEN: 'mpt_personal_token',
          MATRIX_BOT_USER_ID: '@bot-alice-999999:im.vongcloud.com',
          MATRIX_BOT_DISPLAY_NAME: 'Alice Bot',
          MATRIX_KROKI_URL: 'https://im.vongcloud.com/_crabot/kroki/mermaid/png',
        },
      },
      {
        api,
        fetchImpl: (async (url: string | URL | Request, init?: RequestInit) => {
          krokiCalls.push({ url: String(url), auth: new Headers(init?.headers).get('Authorization') })
          return new Response(VALID_PNG, { status: 200, headers: { 'Content-Type': 'image/png' } })
        }) as typeof globalThis.fetch,
      },
    )

    await channel.start()
    expect(api.registeredUsers).toHaveLength(0)

    const svc = channel.channelService()
    await svc.methods.sync_sessions({})
    const sessions = (await svc.methods.get_sessions({})) as { items: Array<{ id: string }> }
    await svc.methods.send_message({
      session_id: sessions.items[0].id,
      content: { type: 'text', text: '```mermaid\ngraph LR; A-->B;\n```' },
    })

    expect(krokiCalls).toEqual([
      { url: 'https://im.vongcloud.com/_crabot/kroki/mermaid/png', auth: 'Bearer mpt_personal_token' },
    ])
    await channel.stop()
  })

  it('hydrates silent group participants (e.g. auto-claimed Master) via getJoinedMembers with TTL & member invalidation', async () => {
    const dir = makeTempDir()
    const api = new MockMatrixApi()
    api.joinedMembers['!group1:im.vongcloud.com'] = {
      '@crabot-dev:im.vongcloud.com': { display_name: 'Crabot Dev' },
      '@alice:im.vongcloud.com': { display_name: 'Alice' },
      '@master:im.vongcloud.com': { display_name: 'Boss' },
    }
    let joinedMemberQueries = 0
    const origGetJoinedMembers = api.getJoinedMembers.bind(api)
    api.getJoinedMembers = async (roomId: string) => {
      joinedMemberQueries++
      return origGetJoinedMembers(roomId)
    }

    let nowMs = 1_700_000_000_000
    vi.spyOn(Date, 'now').mockImplementation(() => nowMs)

    const channel = new MatrixChannel({ module_id: 'channel-matrix', port: 18113, data_dir: dir, env: BASE_ENV }, { api })
    try {
      await channel.start()

      // Colleague @alice speaks mentioning Bot, while @master is silently in the room
      await channel.processSyncResponse(
        {
          next_batch: 'b10',
          rooms: {
            join: {
              '!group1:im.vongcloud.com': {
                timeline: {
                  events: [
                    {
                      event_id: '$msg_colleague',
                      type: 'm.room.message',
                      sender: '@alice:im.vongcloud.com',
                      origin_server_ts: nowMs,
                      content: {
                        msgtype: 'm.text',
                        body: '@Crabot Dev check status',
                        'm.mentions': { user_ids: ['@crabot-dev:im.vongcloud.com'] },
                      },
                    },
                  ],
                },
              },
            },
          },
        },
        false,
      )

      const svc = channel.channelService()
      const sessionId = ((await svc.methods.get_sessions({})) as { items: Array<{ id: string }> }).items[0].id

      // 1. Hydrates @master on first lookup even though @master never spoke
      const res1 = (await svc.methods.get_session({
        session_id: sessionId,
        hydrate_participant_user_ids: ['@master:im.vongcloud.com', '@stranger:im.vongcloud.com'],
      })) as { session: { participants: Array<{ platform_user_id: string }> } }
      expect(res1.session.participants.map(p => p.platform_user_id)).toEqual([
        '@alice:im.vongcloud.com',
        '@master:im.vongcloud.com',
      ])
      expect(joinedMemberQueries).toBe(1)

      // 2. Subsequent call requesting already-hydrated @master does NOT re-query getJoinedMembers (even past TTL)
      nowMs += 31_000
      await svc.methods.get_session({
        session_id: sessionId,
        hydrate_participant_user_ids: ['@master:im.vongcloud.com'],
      })
      expect(joinedMemberQueries).toBe(1)

      // 3. Negative lookup for @latejoiner queries once after TTL, then suppresses repeat queries within 30s TTL
      const resMissing1 = (await svc.methods.get_session({
        session_id: sessionId,
        hydrate_participant_user_ids: ['@latejoiner:im.vongcloud.com'],
      })) as { session: { participants: Array<{ platform_user_id: string }> } }
      expect(resMissing1.session.participants.map(p => p.platform_user_id)).not.toContain('@latejoiner:im.vongcloud.com')
      expect(joinedMemberQueries).toBe(2)

      await svc.methods.get_session({
        session_id: sessionId,
        hydrate_participant_user_ids: ['@latejoiner:im.vongcloud.com'],
      })
      expect(joinedMemberQueries).toBe(2)

      // Simulate @latejoiner joining via /sync m.room.member -> invalidates TTL immediately
      api.joinedMembers['!group1:im.vongcloud.com']['@latejoiner:im.vongcloud.com'] = { display_name: 'Late Joiner' }
      await channel.processSyncResponse(
        {
          next_batch: 'b11',
          rooms: {
            join: {
              '!group1:im.vongcloud.com': {
                timeline: {
                  events: [
                    {
                      event_id: '$ev_member_join',
                      type: 'm.room.member',
                      state_key: '@latejoiner:im.vongcloud.com',
                      sender: '@latejoiner:im.vongcloud.com',
                      origin_server_ts: nowMs,
                      content: { membership: 'join', displayname: 'Late Joiner' },
                    },
                  ],
                },
              },
            },
          },
        },
        false,
      )

      const resJoined = (await svc.methods.get_session({
        session_id: sessionId,
        hydrate_participant_user_ids: ['@latejoiner:im.vongcloud.com'],
      })) as { session: { participants: Array<{ platform_user_id: string }> } }
      expect(joinedMemberQueries).toBe(3)
      expect(resJoined.session.participants.map(p => p.platform_user_id)).toContain('@latejoiner:im.vongcloud.com')
    } finally {
      vi.restoreAllMocks()
      await channel.stop()
    }
  })
})
