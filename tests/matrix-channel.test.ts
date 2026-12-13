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
})
