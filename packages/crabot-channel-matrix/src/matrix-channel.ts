import fs from 'node:fs'
import path from 'node:path'
import { activeAuthToken, ConfigStore } from './config.js'
import { buildMessageFeatures, detectMentionBot, extractRelation, stripMatrixReplyFallback } from './event-mapper.js'
import { renderMatrixMessage, splitMarkdownChunks } from './format.js'
import { parseOptionalMatrixThreadId, queryRoomHistory, querySingleMessage, type HistoryContentProjector } from './history.js'
import {
  extractLocalpart,
  MatrixClient,
  type MatrixApi,
  type MatrixMessageContent,
  type MatrixRoomEvent,
  type MatrixSyncResponse,
} from './matrix-client.js'
import { MatrixMedia, MAX_FILE_BYTES } from './media.js'
import { OutlineSaver } from './outline-saver.js'
import {
  ChannelRpcError,
  generateId,
  generateTimestamp,
  paginate,
  type ChannelCapabilities,
  type ChannelMessage,
  type ChannelService,
  type Event,
  type FetchImageParams,
  type GetHistoryParams,
  type HealthResult,
  type HistoryMessage,
  type MessageContent,
  type PaginationParams,
  type SendMessageParams,
  type SendMessageResult,
  type Session,
  type SessionType,
} from './protocol.js'
import { Store } from './store.js'

export interface MatrixChannelInit {
  module_id: string
  port: number
  data_dir: string
  env: Record<string, string | undefined>
}

export interface MatrixChannelDeps {
  api?: MatrixApi
  publishEvent?: (event: Event) => Promise<void> | void
  fetchImpl?: typeof globalThis.fetch
  onWarn?: (message: string) => void
}

/**
 * Attach `as_token` as Bearer auth for Kroki only when Kroki shares the exact same URL origin
 * as the Matrix homeserver (e.g. `https://im.vongcloud.com/_crabot/kroki/mermaid/png`),
 * preventing token leakage to local or third-party Kroki services.
 */
export function resolveKrokiAuthToken(
  krokiUrl: string | undefined,
  homeserverUrl: string,
  asToken: string,
): string | undefined {
  if (!krokiUrl || !asToken) return undefined
  try {
    return new URL(krokiUrl).origin === new URL(homeserverUrl).origin ? asToken : undefined
  } catch {
    return undefined
  }
}

const CAPABILITIES: ChannelCapabilities = {
  supported_message_types: ['text', 'image', 'file'],
  supported_features: ['mention', 'quote', 'reaction', 'thread'],
  supports_history_query: true,
  supports_platform_user_query: true,
  max_message_length: 16_000,
  max_file_size: MAX_FILE_BYTES,
  supports_file_path: true,
  supports_media_fetch: true,
  supports_image_fetch: true,
  supports_list_contacts: true,
  supports_list_groups: true,
  supports_list_group_members: true,
}

const MAX_SEEN_EVENTS = 10_000

const sleep = (ms: number, signal?: AbortSignal) =>
  new Promise<void>(resolve => {
    if (signal?.aborted) {
      resolve()
      return
    }
    const timer = setTimeout(resolve, ms)
    signal?.addEventListener(
      'abort',
      () => {
        clearTimeout(timer)
        resolve()
      },
      { once: true },
    )
  })

export class MatrixChannel {
  private readonly settings: ConfigStore
  private readonly store: Store
  private readonly api: MatrixApi
  private readonly media: MatrixMedia
  private readonly outlineSaver: OutlineSaver
  private readonly publishEventFn: (event: Event) => Promise<void> | void
  private readonly fetchImpl: typeof globalThis.fetch
  private readonly onWarn: (message: string) => void

  private static readonly THREAD_PARTICIPATION_CACHE_MAX = 2000
  private static readonly COLD_THREAD_CHECK_TIMEOUT_MS = 3000
  private static readonly HYDRATE_MEMBERS_TTL_MS = 30_000
  private readonly displayNames = new Map<string, string>()
  private readonly seenEvents = new Set<string>()
  private readonly joiningRooms = new Set<string>()
  private readonly participatedThreads = new Map<string, boolean>()
  private readonly hydratedMembersCheckedAt = new Map<string, number>()
  private pending: Promise<unknown> = Promise.resolve()
  private queued = 0
  private accepting = true
  private connected = false
  private syncAbort?: AbortController
  private syncLoopPromise?: Promise<void>
  private cleanupTimer?: ReturnType<typeof setInterval>

  constructor(private readonly init: MatrixChannelInit, deps: MatrixChannelDeps = {}) {
    this.settings = new ConfigStore(init.data_dir, init.env)
    this.store = new Store(init.data_dir, init.module_id)
    this.fetchImpl = deps.fetchImpl ?? globalThis.fetch
    this.onWarn = deps.onWarn ?? (msg => console.warn(`[channel-matrix] ${msg}`))
    this.publishEventFn = deps.publishEvent ?? (() => {})
    this.api =
      deps.api ??
      new MatrixClient({
        homeserverUrl: this.settings.value.credentials.homeserver_url,
        accessToken: this.settings.value.credentials.access_token,
        asToken: this.settings.value.credentials.as_token,
        botUserId: this.settings.value.credentials.bot_user_id,
        fetchImpl: this.fetchImpl,
      })

    this.media = new MatrixMedia({
      dir: init.data_dir,
      api: this.api,
      sessionExists: id => Boolean(this.store.sessions.get(id)),
    })
    this.outlineSaver = new OutlineSaver({
      api: this.api,
      getConfig: () => this.settings.value.outline,
      fetchImpl: this.fetchImpl,
      onWarn: this.onWarn,
    })
  }

  private serial<T>(work: () => T | Promise<T>): Promise<T> {
    if (!this.accepting) {
      return Promise.reject(new ChannelRpcError('SERVICE_UNAVAILABLE', 'Matrix 模块正在停止'))
    }
    if (this.queued >= 1000) {
      return Promise.reject(new ChannelRpcError('SERVICE_UNAVAILABLE', 'Matrix 本地请求队列已满，请稍后重试'))
    }
    this.queued++
    const run = this.pending.then(work)
    this.pending = run.catch(() => {}).finally(() => {
      this.queued--
    })
    return run
  }

  private async publish(type: string, payload: unknown): Promise<void> {
    const event: Event = {
      id: generateId(),
      type,
      source: this.init.module_id,
      timestamp: generateTimestamp(),
      payload,
    }
    await this.publishEventFn(event)
  }

  private sessionChanged(
    type: 'created' | 'updated' | 'participants_changed' | 'removed',
    session: Session,
  ): Promise<void> {
    return this.publish('channel.session_changed', {
      type,
      channel_id: this.init.module_id,
      session,
    })
  }

  private configResult() {
    return {
      config: this.settings.public(),
      schema: this.settings.schema(),
    }
  }

  private projector(sessionId: string, roomId: string, autoDownloadImages: boolean): HistoryContentProjector {
    return (event, cleanText) =>
      this.media.projectMessageContent(sessionId, roomId, event.event_id, event.content as MatrixMessageContent, {
        autoDownloadImages,
        textOverride: cleanText,
      })
  }

  private async resolveRoomTitle(roomId: string, type: SessionType, fallbackUserId?: string): Promise<string> {
    const nameState = await this.api.getRoomStateEvent(roomId, 'm.room.name').catch(() => undefined)
    if (typeof nameState?.name === 'string' && nameState.name.trim()) {
      return nameState.name.trim()
    }
    if (type === 'private') {
      const targetUser = fallbackUserId ?? this.findOtherDirectUser(roomId)
      if (targetUser) {
        return (await this.resolveDisplayName(targetUser)) || targetUser
      }
    }
    return this.store.findSessionByRoomId(roomId)?.title || roomId
  }

  private findOtherDirectUser(roomId: string): string | undefined {
    for (const [userId, rooms] of Object.entries(this.store.getDirectRooms())) {
      if (rooms.includes(roomId) && userId !== this.api.botUserId) {
        return userId
      }
    }
    return undefined
  }

  private async resolveDisplayName(userId: string): Promise<string> {
    const cached = this.displayNames.get(userId)
    if (cached) return cached
    try {
      const profile = await this.api.getProfile(userId)
      if (profile.displayname) {
        this.displayNames.set(userId, profile.displayname)
        return profile.displayname
      }
    } catch {
      // Fallback to raw Matrix user ID when profile lookup is unavailable.
    }
    return userId
  }

  private recordSeenEvent(roomId: string, eventId: string): boolean {
    const key = `${roomId}\0${eventId}`
    if (this.seenEvents.has(key)) return true
    if (this.seenEvents.size >= MAX_SEEN_EVENTS) {
      const first = this.seenEvents.values().next().value
      if (first !== undefined) this.seenEvents.delete(first)
    }
    this.seenEvents.add(key)
    return false
  }

  private async verifyInstallation(): Promise<void> {
    const { homeserver_url, bot_user_id, display_name, access_token } = this.settings.value.credentials
    const localpart = extractLocalpart(bot_user_id)
    if (!access_token) {
      await this.api.registerAppserviceUser(localpart)
    }
    const me = await this.api.whoami()
    if (me.user_id !== bot_user_id) {
      throw new ChannelRpcError('INVALID_PARAMS', `Matrix whoami 返回 ${me.user_id}，与配置 ${bot_user_id} 不匹配`)
    }
    if (display_name) {
      await this.api.setDisplayName(bot_user_id, display_name).catch(err => {
        this.onWarn(`设置 Bot 显示名失败: ${err instanceof Error ? err.message : String(err)}`)
      })
    }

    const bindFile = path.join(this.init.data_dir, 'installation.json')
    const identity = { homeserver_url, bot_user_id }
    if (fs.existsSync(bindFile)) {
      const saved = JSON.parse(fs.readFileSync(bindFile, 'utf8')) as { homeserver_url?: string; bot_user_id?: string }
      if (saved.homeserver_url !== homeserver_url || saved.bot_user_id !== bot_user_id) {
        throw new ChannelRpcError('INVALID_PARAMS', '此实例已绑定另一 Matrix Homeserver 或 Bot 账号，请新建实例')
      }
    } else {
      fs.writeFileSync(bindFile, JSON.stringify(identity, null, 2), { mode: 0o600, flag: 'wx' })
    }
  }

  async start(): Promise<void> {
    this.accepting = true
    try {
      for (const session of this.store.sessions.values()) {
        this.store.messages(session.id, this.settings.value.cache)
      }
      await this.verifyInstallation()
      await this.media.start()

      const direct = await this.api.getDirectAccountData().catch(() => ({}))
      if (Object.keys(direct).length > 0) {
        this.store.setDirectRooms(direct)
      }

      if (!this.store.loadNextBatch()) {
        const initial = await this.api.sync(undefined, 0)
        await this.processSyncResponse(initial, true)
      }

      this.connected = true
      this.syncAbort = new AbortController()
      this.syncLoopPromise = this.runSyncLoop(this.syncAbort.signal)
      this.cleanupTimer = setInterval(() => {
        void this.serial(() => {
          for (const s of this.store.sessions.values()) {
            this.store.messages(s.id, this.settings.value.cache)
          }
        }).catch(() => {})
      }, 3_600_000)
      this.cleanupTimer.unref()
    } catch (error) {
      this.connected = false
      this.media.stop()
      throw error
    }
  }

  async stop(): Promise<void> {
    this.accepting = false
    this.connected = false
    if (this.cleanupTimer) {
      clearInterval(this.cleanupTimer)
      this.cleanupTimer = undefined
    }
    this.syncAbort?.abort()
    await this.syncLoopPromise?.catch(() => {})
    this.media.stop()
    await this.pending.catch(() => {})
  }

  private async runSyncLoop(signal: AbortSignal): Promise<void> {
    let backoffMs = 1_000
    while (!signal.aborted && this.accepting) {
      try {
        const since = this.store.loadNextBatch()
        const res = await this.api.sync(since, 30_000, signal)
        if (signal.aborted || !this.accepting) break
        this.connected = true
        backoffMs = 1_000
        await this.processSyncResponse(res, !since)
      } catch (error) {
        if (signal.aborted || !this.accepting) break
        this.connected = false
        this.onWarn(`Matrix /sync 断开，${backoffMs}ms 后重连: ${error instanceof Error ? error.message : String(error)}`)
        await sleep(backoffMs, signal)
        backoffMs = Math.min(30_000, backoffMs * 2)
      }
    }
  }

  async processSyncResponse(res: MatrixSyncResponse, isInitialSync: boolean): Promise<void> {
    const directEvent = res.account_data?.events?.find(e => e.type === 'm.direct')
    if (directEvent?.content && typeof directEvent.content === 'object') {
      this.store.setDirectRooms(directEvent.content as Record<string, string[]>)
    }

    if (res.rooms?.invite && this.settings.value.group.auto_join_invites) {
      for (const [roomId, roomInvite] of Object.entries(res.rooms.invite)) {
        if (this.joiningRooms.has(roomId)) continue
        this.joiningRooms.add(roomId)
        try {
          const inviteEvents = roomInvite.invite_state?.events ?? []
          const myInvite = inviteEvents.find(
            ev => ev.type === 'm.room.member' && ev.state_key === this.api.botUserId,
          )
          await this.api.joinRoom(roomId)
          if (myInvite?.content?.is_direct === true && typeof myInvite.sender === 'string' && myInvite.sender.startsWith('@')) {
            const updatedDirect = this.store.addDirectRoom(myInvite.sender, roomId)
            await this.api.setDirectAccountData(updatedDirect).catch(() => {})
          }
        } catch (error) {
          this.onWarn(`自动加入房间 ${roomId} 失败: ${error instanceof Error ? error.message : String(error)}`)
        } finally {
          this.joiningRooms.delete(roomId)
        }
      }
    }

    if (res.rooms?.join) {
      for (const [roomId, roomSync] of Object.entries(res.rooms.join)) {
        const stateAndTimeline = [...(roomSync.state?.events ?? []), ...(roomSync.timeline?.events ?? [])]
        let sawMemberChange = false
        for (const ev of stateAndTimeline) {
          if (ev.type === 'm.room.member') {
            sawMemberChange = true
            if (ev.state_key && typeof ev.content?.displayname === 'string') {
              this.displayNames.set(ev.state_key, ev.content.displayname)
            }
          }
        }

        if (isInitialSync) {
          continue
        }
        if (sawMemberChange) {
          this.hydratedMembersCheckedAt.delete(roomId)
        }

        for (const event of roomSync.timeline?.events ?? []) {
          if (this.recordSeenEvent(roomId, event.event_id)) continue
          if (event.type === 'm.reaction') {
            await this.outlineSaver.handleReactionEvent(roomId, event)
            continue
          }
          if (event.type === 'm.room.message') {
            await this.handleInboundMessage(roomId, event)
          }
        }
      }
    }

    if (res.next_batch) {
      this.store.saveNextBatch(res.next_batch)
    }
  }

  private async handleInboundMessage(roomId: string, event: MatrixRoomEvent): Promise<void> {
    if (event.sender === this.api.botUserId) return

    const onlyMentions = this.settings.value.group.only_respond_to_mentions
    const raw = (event.content ?? {}) as MatrixMessageContent
    if (!raw.msgtype && !raw.body && !raw.url) return

    const relation = extractRelation(raw)
    if (relation.isEdit) return

    const type: SessionType = this.store.isDirectRoom(roomId) ? 'private' : 'group'
    let replyTargetSender: string | undefined
    const existingSession = this.store.findSessionByRoomId(roomId)
    if (relation.quoteMessageId) {
      if (existingSession) {
        const cached = this.store.findMessage(existingSession.id, relation.quoteMessageId, this.settings.value.cache)
        if (cached) replyTargetSender = cached.sender.platform_user_id
      }
      if (!replyTargetSender) {
        const quoted = await this.api.getEvent(roomId, relation.quoteMessageId).catch(() => undefined)
        replyTargetSender = quoted?.sender
      }
    }

    const features = buildMessageFeatures(raw, relation, this.api.botUserId, replyTargetSender)
    if (type === 'group' && relation.threadId && features.is_mention_crab) {
      this.rememberThreadParticipation(`${roomId}:${relation.threadId}`, true)
    }
    if (type === 'group' && onlyMentions && !features.is_mention_crab) {
      if (!relation.threadId) return
      const participated = await this.hasParticipatedInThread(roomId, relation.threadId, existingSession)
      if (!participated) return
    }

    const title = await this.resolveRoomTitle(roomId, type, type === 'private' ? event.sender : undefined)
    const { session, created } = this.store.upsertSession(roomId, type, title, event.sender)
    if (created) {
      await this.sessionChanged('created', session)
    }

    const rawBody = typeof raw.body === 'string' ? raw.body : ''
    const cleanText = relation.hasReplyFallback ? stripMatrixReplyFallback(rawBody) : rawBody
    const projected = await this.media.projectMessageContent(session.id, roomId, event.event_id, raw, {
      autoDownloadImages: true,
      textOverride: cleanText,
    })

    const senderDisplay = await this.resolveDisplayName(event.sender)
    const timestampIso = new Date(event.origin_server_ts).toISOString()

    const historyEntry: HistoryMessage = {
      platform_message_id: event.event_id,
      sender: {
        platform_user_id: event.sender,
        platform_display_name: senderDisplay,
      },
      content: projected,
      features,
      platform_timestamp: timestampIso,
    }
    this.store.appendMessage(session.id, historyEntry, this.settings.value.cache)

    const channelMessage: ChannelMessage = {
      platform_message_id: event.event_id,
      session: {
        session_id: session.id,
        channel_id: this.init.module_id,
        type: session.type,
      },
      sender: {
        platform_user_id: event.sender,
        platform_display_name: senderDisplay,
      },
      content: projected,
      features,
      platform_timestamp: timestampIso,
    }

    await this.publish('channel.message_received', {
      channel_id: this.init.module_id,
      message: channelMessage,
    })
  }

  private getCachedThreadParticipation(key: string): boolean | undefined {
    if (!this.participatedThreads.has(key)) return undefined
    const value = this.participatedThreads.get(key)!
    this.participatedThreads.delete(key)
    this.participatedThreads.set(key, value)
    return value
  }

  private rememberThreadParticipation(key: string, participated: boolean): void {
    if (this.participatedThreads.has(key)) this.participatedThreads.delete(key)
    else if (this.participatedThreads.size >= MatrixChannel.THREAD_PARTICIPATION_CACHE_MAX) {
      const oldest = this.participatedThreads.keys().next().value
      if (oldest !== undefined) this.participatedThreads.delete(oldest)
    }
    this.participatedThreads.set(key, participated)
  }

  private async hasParticipatedInThread(
    roomId: string,
    threadId: string,
    existingSession?: Session,
  ): Promise<boolean> {
    const cacheKey = `${roomId}:${threadId}`
    const cached = this.getCachedThreadParticipation(cacheKey)
    if (cached !== undefined) return cached

    if (existingSession) {
      const local = this.store.messages(existingSession.id, this.settings.value.cache)
      const hit = local.some(m => {
        const sameThread = String(m.features?.thread_id ?? '') === threadId || m.platform_message_id === threadId
        if (!sameThread) return false
        return m.sender.platform_user_id === this.api.botUserId || m.features?.is_mention_crab === true
      })
      if (hit) {
        this.rememberThreadParticipation(cacheKey, true)
        return true
      }
    }

    const controller = new AbortController()
    let timer: ReturnType<typeof setTimeout> | undefined
    try {
      const timeoutPromise = new Promise<never>((_, reject) => {
        timer = setTimeout(() => {
          controller.abort()
          reject(new Error('cold thread participation check timed out'))
        }, MatrixChannel.COLD_THREAD_CHECK_TIMEOUT_MS)
      })
      const fetchPromise = Promise.all([
        this.api.getEventRelations(roomId, threadId, 'm.thread', { dir: 'b', limit: 50 }, controller.signal),
        this.api.getEvent(roomId, threadId, controller.signal).catch(() => undefined),
      ])
      fetchPromise.catch(() => {})
      const [relations, rootEvent] = await Promise.race([fetchPromise, timeoutPromise])
      const candidates = [...(relations.chunk ?? []), ...(rootEvent ? [rootEvent] : [])]
      const participated = candidates.some(ev => {
        if (ev.sender === this.api.botUserId) return true
        if (ev.type !== 'm.room.message') return false
        return detectMentionBot((ev.content ?? {}) as MatrixMessageContent, this.api.botUserId)
      })
      this.rememberThreadParticipation(cacheKey, participated)
      return participated
    } catch (error) {
      this.onWarn(
        `cold thread participation check failed for ${cacheKey}: ${error instanceof Error ? error.message : String(error)}`,
      )
      return false
    } finally {
      if (timer) clearTimeout(timer)
    }
  }

  private buildRelatesTo(
    features: SendMessageParams['features'],
    isFirstChunk: boolean,
    threadId?: string,
  ): Record<string, unknown> | undefined {
    const replyId = features?.quote_message_id ?? features?.reply_to_message_id
    if (threadId) {
      if (isFirstChunk && replyId) {
        return {
          rel_type: 'm.thread',
          event_id: threadId,
          is_falling_back: false,
          'm.in_reply_to': { event_id: replyId },
        }
      }
      return {
        rel_type: 'm.thread',
        event_id: threadId,
        is_falling_back: true,
        'm.in_reply_to': { event_id: threadId },
      }
    }
    if (isFirstChunk && replyId) {
      return {
        'm.in_reply_to': { event_id: replyId },
      }
    }
    return undefined
  }

  private async sendMessage(params: SendMessageParams): Promise<SendMessageResult> {
    // System-only Admin Chat delivery metadata (`request_ids`, `delivery_id`, `task_id`) is explicitly ignored by regular channels.
    const session = this.store.session(params.session_id)
    const targetRoomId = params.features?.native_channel_id || session.platform_session_id
    const { content, features } = params
    const threadId = parseOptionalMatrixThreadId(features?.thread_id)
    const replyId = features?.quote_message_id ?? features?.reply_to_message_id
    const sentIds: string[] = []
    let lastEventId = ''

    const recordOutbound = (eventId: string, storedContent: MessageContent, isFirst: boolean) => {
      this.store.appendMessage(
        session.id,
        {
          platform_message_id: eventId,
          sender: {
            platform_user_id: this.api.botUserId,
            platform_display_name: this.settings.value.credentials.display_name,
          },
          content: storedContent,
          features: {
            is_mention_crab: false,
            ...(isFirst && replyId ? { quote_message_id: replyId } : {}),
            ...(threadId ? { thread_id: threadId } : {}),
          },
          platform_timestamp: generateTimestamp(),
        },
        this.settings.value.cache,
      )
      if (threadId && !this.store.isDirectRoom(targetRoomId)) {
        this.rememberThreadParticipation(`${targetRoomId}:${threadId}`, true)
      }
    }

    const text = typeof content.text === 'string' ? content.text : ''
    if (text.trim().length > 0 || (!content.file_path && (!content.media || content.media.length === 0))) {
      const chunks = splitMarkdownChunks(text, CAPABILITIES.max_message_length ?? 16_000)
      for (let i = 0; i < chunks.length; i++) {
        try {
          const rendered = await renderMatrixMessage(chunks[i], {
            krokiUrl: this.settings.value.rendering.kroki_url,
            krokiAuthToken: resolveKrokiAuthToken(
              this.settings.value.rendering.kroki_url,
              this.settings.value.credentials.homeserver_url,
              activeAuthToken(this.settings.value.credentials),
            ),
            uploadMedia: (bytes, mime, filename) => this.api.uploadMedia(bytes, mime, filename),
            fetchImpl: this.fetchImpl,
            mentions: i === 0 ? features?.mentions : undefined,
            onWarn: this.onWarn,
          })
          const isFirst = sentIds.length === 0
          const relatesTo = this.buildRelatesTo(features, isFirst, threadId)
          const eventContent: Record<string, unknown> = {
            msgtype: 'm.text',
            body: rendered.body,
            format: rendered.format,
            formatted_body: rendered.formatted_body,
            ...(rendered.mentionedUserIds.length > 0
              ? { 'm.mentions': { user_ids: rendered.mentionedUserIds } }
              : {}),
            ...(relatesTo ? { 'm.relates_to': relatesTo } : {}),
          }
          const { event_id } = await this.api.sendEvent(targetRoomId, 'm.room.message', eventContent)
          lastEventId = event_id
          sentIds.push(event_id)
          recordOutbound(event_id, { type: 'text', text: rendered.body }, isFirst)
        } catch (error) {
          if (sentIds.length > 0) {
            const msg = error instanceof Error ? error.message : String(error)
            throw new ChannelRpcError('CHANNEL_SEND_FAILED', `部分分片发送失败: ${msg}`, {
              partial_success: true,
              sent_platform_message_ids: sentIds,
            })
          }
          throw error
        }
      }
    }

    const fileSources: string[] = []
    if (content.file_path) fileSources.push(content.file_path)
    if (Array.isArray(content.media)) {
      for (const item of content.media) {
        if (item.media_url && item.media_url !== content.file_path) {
          fileSources.push(item.media_url)
        }
      }
    }

    for (const src of fileSources) {
      let mxcUri: string
      let filename = content.filename || 'attachment'
      let mimeType = content.mime_type || 'application/octet-stream'
      let size = content.size
      let isImage = mimeType.startsWith('image/') || content.type === 'image'

      if (src.startsWith('mxc://')) {
        mxcUri = src
      } else {
        const prepared = await this.media.prepareOutboundFile(src)
        const uploaded = await this.api.uploadMedia(prepared.bytes, prepared.mimeType, prepared.filename)
        mxcUri = uploaded.content_uri
        filename = prepared.filename
        mimeType = prepared.mimeType
        size = prepared.size
        isImage = prepared.isImage
      }

      const isFirst = sentIds.length === 0
      const relatesTo = this.buildRelatesTo(features, isFirst, threadId)
      const mediaEvent: Record<string, unknown> = {
        msgtype: isImage ? 'm.image' : 'm.file',
        body: filename,
        filename,
        url: mxcUri,
        info: {
          mimetype: mimeType,
          ...(typeof size === 'number' ? { size } : {}),
        },
        ...(relatesTo ? { 'm.relates_to': relatesTo } : {}),
      }

      try {
        const { event_id } = await this.api.sendEvent(targetRoomId, 'm.room.message', mediaEvent)
        lastEventId = event_id
        sentIds.push(event_id)
        recordOutbound(
          event_id,
          {
            type: isImage ? 'image' : 'file',
            filename,
            mime_type: mimeType,
            ...(typeof size === 'number' ? { size } : {}),
          },
          isFirst,
        )
      } catch (error) {
        if (sentIds.length > 0) {
          const msg = error instanceof Error ? error.message : String(error)
          throw new ChannelRpcError('CHANNEL_SEND_FAILED', `媒体附件发送失败: ${msg}`, {
            partial_success: true,
            sent_platform_message_ids: sentIds,
          })
        }
        throw error
      }
    }

    return {
      platform_message_id: lastEventId,
      ...(threadId ? { thread_id: threadId } : {}),
      sent_at: generateTimestamp(),
      ...(sentIds.length > 1 ? { sent_platform_message_ids: sentIds } : {}),
    }
  }

  private async getSession(params: {
    session_id: string
    hydrate_participant_user_ids?: string[]
  }): Promise<{ session: Session }> {
    let session = this.store.session(params.session_id)
    if (
      session.type === 'group' &&
      Array.isArray(params.hydrate_participant_user_ids) &&
      params.hydrate_participant_user_ids.length > 0
    ) {
      const existing = new Set(session.participants.map(p => p.platform_user_id))
      const missing: string[] = []
      const seenReq = new Set<string>()
      for (const raw of params.hydrate_participant_user_ids) {
        if (typeof raw !== 'string') continue
        const uid = raw.trim()
        if (!uid || seenReq.has(uid)) continue
        seenReq.add(uid)
        if (!existing.has(uid)) missing.push(uid)
      }
      const lastChecked = this.hydratedMembersCheckedAt.get(session.platform_session_id)
      if (
        missing.length > 0 &&
        (lastChecked === undefined || Date.now() - lastChecked >= MatrixChannel.HYDRATE_MEMBERS_TTL_MS)
      ) {
        this.hydratedMembersCheckedAt.set(session.platform_session_id, Date.now())
        const res = await this.api.getJoinedMembers(session.platform_session_id).catch(() => undefined)
        if (res?.joined) {
          for (const [userId, info] of Object.entries(res.joined)) {
            if (info?.display_name) this.displayNames.set(userId, info.display_name)
          }
          const present = missing.filter(uid => Object.prototype.hasOwnProperty.call(res.joined, uid))
          if (present.length > 0) {
            session = this.store.addParticipants(session.id, present)
          }
        }
      }
    }
    return { session }
  }

  private async syncSessions() {
    const direct = await this.api.getDirectAccountData().catch(() => ({}))
    this.store.setDirectRooms(direct)
    const { joined_rooms } = await this.api.getJoinedRooms()
    let added = 0
    let updated = 0

    for (const roomId of joined_rooms) {
      const type: SessionType = this.store.isDirectRoom(roomId) ? 'private' : 'group'
      const title = await this.resolveRoomTitle(roomId, type)
      const result = this.store.upsertSession(roomId, type, title)
      if (result.created) added++
      else updated++
      await this.sessionChanged(result.created ? 'created' : 'updated', result.session)
    }

    return { added, updated, removed: 0 }
  }

  async getHealthDetails(): Promise<Record<string, unknown>> {
    let cachedMessages = 0
    for (const session of this.store.sessions.values()) {
      cachedMessages += this.store.messages(session.id, this.settings.value.cache).length
    }
    return {
      platform: 'matrix',
      platform_connected: this.connected,
      active_sessions: this.store.sessions.size,
      cached_messages: cachedMessages,
    }
  }

  async getHealthStatus(): Promise<HealthResult['status']> {
    return this.accepting && this.connected ? 'healthy' : 'degraded'
  }

  channelService(): ChannelService {
    return {
      start: () => this.start(),
      stop: () => this.stop(),
      getHealthDetails: () => this.getHealthDetails(),
      getHealthStatus: () => this.getHealthStatus(),
      methods: {
        get_capabilities: () => structuredClone(CAPABILITIES),

        add_reaction: (p: { session_id: string; platform_message_id: string; kind: 'acknowledged' }) =>
          this.serial(async () => {
            const session = this.store.session(p.session_id)
            if (p.kind !== 'acknowledged' || typeof p.platform_message_id !== 'string' || !p.platform_message_id.trim()) {
              throw new ChannelRpcError('INVALID_ARGUMENT', 'Matrix reaction kind 或 event_id 无效')
            }
            await this.api.sendEvent(session.platform_session_id, 'm.reaction', {
              'm.relates_to': {
                rel_type: 'm.annotation',
                event_id: p.platform_message_id,
                key: '👀',
              },
            })
            return { added: true }
          }),

        fetch_image: (p: FetchImageParams) => this.media.fetchImage(p),

        fetch_media: (p: { handle: string }) => this.media.fetchMedia(p.handle),

        get_config: () => this.configResult(),

        update_config: ({ config }: { config: unknown }) =>
          this.serial(() => {
            const result = this.settings.update(config)
            return { ...result, config: this.configResult().config }
          }),

        get_sessions: (p: { type?: SessionType; pagination?: PaginationParams }) =>
          paginate(
            [...this.store.sessions.values()].filter(s => !p?.type || s.type === p.type),
            p?.pagination,
          ),

        get_session: (p: { session_id: string; hydrate_participant_user_ids?: string[] }) => this.getSession(p),

        delete_session: (p: { session_id: string }) =>
          this.serial(async () => {
            const old = this.store.sessions.get(p.session_id)
            if (!old) return { deleted: false }
            await this.sessionChanged('removed', old)
            this.store.removeSession(p.session_id)
            return { deleted: true }
          }),

        get_history: (p: GetHistoryParams) => {
          const session = this.store.session(p.session_id)
          return queryRoomHistory(
            this.api,
            session.platform_session_id,
            p,
            this.projector(session.id, session.platform_session_id, false),
            this.displayNames,
          )
        },

        get_message: (p: { session_id: string; platform_message_id: string }) => {
          const session = this.store.session(p.session_id)
          return querySingleMessage(
            this.api,
            session.platform_session_id,
            p.platform_message_id,
            this.projector(session.id, session.platform_session_id, false),
            this.displayNames,
          )
        },

        get_platform_user_info: async (p: { platform_user_id: string }) => {
          const profile = await this.api.getProfile(p.platform_user_id)
          if (profile.displayname) {
            this.displayNames.set(p.platform_user_id, profile.displayname)
          }
          return {
            platform_user_id: p.platform_user_id,
            display_name: profile.displayname || p.platform_user_id,
            ...(profile.avatar_url ? { avatar_url: profile.avatar_url } : {}),
          }
        },

        find_or_create_private_session: (p: { platform_user_id: string; account_id?: string }) =>
          this.serial(async () => {
            if (p.account_id && p.account_id !== 'default') {
              throw new ChannelRpcError('INVALID_ARGUMENT', '一个 Matrix Channel 实例仅支持单个 Bot 账号')
            }
            if (!p.platform_user_id || !p.platform_user_id.startsWith('@')) {
              throw new ChannelRpcError('INVALID_ARGUMENT', `无效的 Matrix User ID: ${p.platform_user_id}`)
            }

            const direct = await this.api.getDirectAccountData().catch(() => this.store.getDirectRooms())
            this.store.setDirectRooms(direct)

            let roomId = this.store.findDirectRoomForUser(p.platform_user_id)
            if (roomId) {
              const joined = await this.api.getJoinedRooms().catch(() => ({ joined_rooms: [] as string[] }))
              if (!joined.joined_rooms.includes(roomId)) {
                roomId = undefined
              }
            }

            if (!roomId) {
              const createdRoom = await this.api.createDirectRoom(p.platform_user_id)
              roomId = createdRoom.room_id
              const updatedDirect = {
                ...direct,
                [p.platform_user_id]: [...new Set([...(direct[p.platform_user_id] ?? []), roomId])],
              }
              await this.api.setDirectAccountData(updatedDirect)
              this.store.setDirectRooms(updatedDirect)
            }

            const title = (await this.resolveDisplayName(p.platform_user_id)) || p.platform_user_id
            const value = this.store.upsertSession(roomId, 'private', title, p.platform_user_id)
            await this.sessionChanged(value.created ? 'created' : 'updated', value.session)
            return value
          }),

        sync_sessions: () => this.serial(() => this.syncSessions()),

        list_contacts: async (p: { search?: string; pagination?: PaginationParams }) => {
          const searchTerm = p?.search?.trim() ?? ''
          const { results } = await this.api.searchUserDirectory(searchTerm, 100)
          const needle = searchTerm.toLowerCase()
          const filtered = results
            .filter(u => u.user_id && u.user_id !== this.api.botUserId)
            .filter(u => !needle || u.user_id.toLowerCase().includes(needle) || (u.display_name ?? '').toLowerCase().includes(needle))
            .map(u => ({
              platform_user_id: u.user_id,
              display_name: u.display_name || u.user_id,
              ...(u.avatar_url ? { avatar_url: u.avatar_url } : {}),
            }))
          return paginate(filtered, p?.pagination)
        },

        list_groups: async (p: { search?: string; pagination?: PaginationParams }) => {
          const direct = await this.api.getDirectAccountData().catch(() => ({}))
          if (Object.keys(direct).length > 0) this.store.setDirectRooms(direct)
          const { joined_rooms } = await this.api.getJoinedRooms()
          const needle = p?.search?.trim().toLowerCase() ?? ''
          const groups: Array<{ platform_session_id: string; group_name: string; member_count?: number }> = []

          for (const roomId of joined_rooms) {
            if (this.store.isDirectRoom(roomId)) continue
            const groupName = await this.resolveRoomTitle(roomId, 'group')
            if (needle && !groupName.toLowerCase().includes(needle) && !roomId.toLowerCase().includes(needle)) {
              continue
            }
            const membersRes = await this.api.getJoinedMembers(roomId).catch(() => undefined)
            const memberCount = membersRes ? Object.keys(membersRes.joined).length : undefined
            groups.push({
              platform_session_id: roomId,
              group_name: groupName,
              ...(memberCount !== undefined ? { member_count: memberCount } : {}),
            })
          }
          return paginate(groups, p?.pagination)
        },

        list_group_members: async (p: { session_id: string; pagination?: PaginationParams }) => {
          const session = this.store.session(p.session_id)
          if (session.type !== 'group') {
            throw new ChannelRpcError('INVALID_ARGUMENT', '指定 Session 不是群聊')
          }
          const { joined } = await this.api.getJoinedMembers(session.platform_session_id)
          const powerState = await this.api
            .getRoomStateEvent(session.platform_session_id, 'm.room.power_levels')
            .catch(() => undefined)
          const userLevels = (powerState?.users as Record<string, unknown> | undefined) ?? {}

          const members = Object.entries(joined).map(([userId, info]) => {
            const level = typeof userLevels[userId] === 'number' ? userLevels[userId] : 0
            const role: 'owner' | 'admin' | 'member' = level >= 100 ? 'owner' : level >= 50 ? 'admin' : 'member'
            if (info.display_name) this.displayNames.set(userId, info.display_name)
            return {
              platform_user_id: userId,
              ...(info.display_name ? { display_name: info.display_name } : {}),
              role,
            }
          })
          return {
            ...paginate(members, p?.pagination),
            member_count: members.length,
            members_complete: true,
          }
        },

        send_message: (p: SendMessageParams) => this.serial(() => this.sendMessage(p)),
      },
    }
  }
}
