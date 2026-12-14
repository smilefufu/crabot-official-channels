import { ChannelRpcError, generateId } from './protocol.js'

export interface MatrixMediaInfo {
  mimetype?: string
  size?: number
  w?: number
  h?: number
}

export interface MatrixRelatesTo {
  rel_type?: string
  event_id?: string
  key?: string
  is_falling_back?: boolean
  'm.in_reply_to'?: { event_id?: string }
}

export interface MatrixMessageContent {
  msgtype?: string
  body?: string
  format?: string
  formatted_body?: string
  url?: string
  filename?: string
  info?: MatrixMediaInfo
  'm.mentions'?: { user_ids?: string[]; room?: boolean }
  'm.relates_to'?: MatrixRelatesTo
  'm.new_content'?: MatrixMessageContent
}

export interface MatrixRoomEvent {
  event_id: string
  type: string
  sender: string
  origin_server_ts: number
  state_key?: string
  content: Record<string, unknown>
  unsigned?: Record<string, unknown>
}

export interface MatrixJoinedRoomSync {
  state?: { events?: MatrixRoomEvent[] }
  timeline?: { events?: MatrixRoomEvent[]; prev_batch?: string; limited?: boolean }
  ephemeral?: { events?: MatrixRoomEvent[] }
  account_data?: { events?: Array<{ type: string; content: Record<string, unknown> }> }
  summary?: {
    'm.heroes'?: string[]
    'm.joined_member_count'?: number
    'm.invited_member_count'?: number
  }
}

export interface MatrixSyncResponse {
  next_batch: string
  account_data?: { events?: Array<{ type: string; content: Record<string, unknown> }> }
  rooms?: {
    join?: Record<string, MatrixJoinedRoomSync>
    invite?: Record<string, { invite_state?: { events?: Array<Partial<MatrixRoomEvent>> } }>
    leave?: Record<string, unknown>
  }
}

export interface MatrixRoomMessagesResponse {
  start: string
  end?: string
  chunk: MatrixRoomEvent[]
  state?: MatrixRoomEvent[]
}

export interface MatrixRelationsResponse {
  chunk: MatrixRoomEvent[]
  next_batch?: string
  prev_batch?: string
}

export interface MatrixUserProfile {
  displayname?: string
  avatar_url?: string
}

export interface MatrixJoinedMemberInfo {
  display_name?: string
  avatar_url?: string
}

export interface MatrixUserDirectoryItem {
  user_id: string
  display_name?: string
  avatar_url?: string
}

export interface MatrixApi {
  readonly botUserId: string
  registerAppserviceUser(localpart: string): Promise<void>
  whoami(): Promise<{ user_id: string }>
  setDisplayName(userId: string, displayName: string): Promise<void>
  getProfile(userId: string): Promise<MatrixUserProfile>
  sync(since?: string, timeoutMs?: number, signal?: AbortSignal): Promise<MatrixSyncResponse>
  joinRoom(roomId: string): Promise<void>
  sendEvent(
    roomId: string,
    eventType: string,
    content: Record<string, unknown>,
    txnId?: string,
  ): Promise<{ event_id: string }>
  getJoinedRooms(): Promise<{ joined_rooms: string[] }>
  getJoinedMembers(roomId: string): Promise<{ joined: Record<string, MatrixJoinedMemberInfo> }>
  getRoomStateEvent(roomId: string, eventType: string, stateKey?: string): Promise<Record<string, unknown> | undefined>
  getRoomMessages(
    roomId: string,
    params: { from?: string; dir: 'b' | 'f'; limit: number },
    signal?: AbortSignal,
  ): Promise<MatrixRoomMessagesResponse>
  getEvent(roomId: string, eventId: string, signal?: AbortSignal): Promise<MatrixRoomEvent>
  getEventRelations(
    roomId: string,
    eventId: string,
    relType: string,
    params?: { from?: string; dir?: 'b' | 'f'; limit?: number },
    signal?: AbortSignal,
  ): Promise<MatrixRelationsResponse>
  createDirectRoom(targetUserId: string): Promise<{ room_id: string }>
  getDirectAccountData(): Promise<Record<string, string[]>>
  setDirectAccountData(data: Record<string, string[]>): Promise<void>
  searchUserDirectory(searchTerm: string, limit?: number): Promise<{ results: MatrixUserDirectoryItem[] }>
  uploadMedia(bytes: Buffer | Uint8Array, contentType: string, filename: string): Promise<{ content_uri: string }>
  downloadMedia(
    mxcUri: string,
    maxBytes: number,
    signal?: AbortSignal,
  ): Promise<{ bytes: Buffer; contentType: string }>
}

export function extractLocalpart(userId: string): string {
  const colonIdx = userId.indexOf(':')
  if (!userId.startsWith('@') || colonIdx <= 1) {
    throw new ChannelRpcError('INVALID_PARAMS', `无效的 Matrix User ID: ${userId}`)
  }
  return userId.slice(1, colonIdx)
}

export function parseMxcUri(mxcUri: string): { server: string; mediaId: string } {
  if (!mxcUri.startsWith('mxc://')) {
    throw new ChannelRpcError('INVALID_ARGUMENT', `无效的 MXC URI: ${mxcUri}`)
  }
  const rest = mxcUri.slice('mxc://'.length)
  const slashIdx = rest.indexOf('/')
  if (slashIdx <= 0 || slashIdx === rest.length - 1) {
    throw new ChannelRpcError('INVALID_ARGUMENT', `无效的 MXC URI: ${mxcUri}`)
  }
  const server = rest.slice(0, slashIdx)
  const mediaId = rest.slice(slashIdx + 1)
  if (server.includes('..') || mediaId.includes('..') || mediaId.includes('/')) {
    throw new ChannelRpcError('INVALID_ARGUMENT', `不安全的 MXC URI: ${mxcUri}`)
  }
  return { server, mediaId }
}

interface MatrixErrorBody {
  errcode?: string
  error?: string
  retry_after_ms?: number
}

function mapMatrixHttpError(status: number, body: MatrixErrorBody | undefined, fallbackMessage: string): ChannelRpcError {
  const errcode = body?.errcode
  const message = body?.error ? `${fallbackMessage}: ${body.error}` : fallbackMessage
  if (errcode === 'M_UNKNOWN_TOKEN' || status === 401) {
    return new ChannelRpcError('UNAUTHORIZED', message, { errcode })
  }
  if (errcode === 'M_FORBIDDEN' || errcode === 'M_EXCLUSIVE' || status === 403) {
    return new ChannelRpcError('PERMISSION_DENIED', message, { errcode })
  }
  if (errcode === 'M_NOT_FOUND' || status === 404) {
    return new ChannelRpcError('NOT_FOUND', message, { errcode })
  }
  if (errcode === 'M_LIMIT_EXCEEDED' || status === 429) {
    return new ChannelRpcError('RATE_LIMITED', message, {
      errcode,
      ...(typeof body?.retry_after_ms === 'number' ? { retry_after_ms: body.retry_after_ms } : {}),
    })
  }
  return new ChannelRpcError('CHANNEL_SEND_FAILED', message, { status, ...(errcode ? { errcode } : {}) })
}

async function readStreamWithLimit(
  response: globalThis.Response,
  maxBytes: number,
  label: string,
): Promise<Buffer> {
  const lenHeader = response.headers.get('content-length')
  if (lenHeader) {
    const declared = Number(lenHeader)
    if (Number.isFinite(declared) && declared > maxBytes) {
      await response.body?.cancel().catch(() => {})
      throw new ChannelRpcError('CHANNEL_FILE_TOO_LARGE', `${label} 超过最大大小限制 (${declared} > ${maxBytes})`)
    }
  }
  if (!response.body) {
    return Buffer.alloc(0)
  }
  const reader = response.body.getReader()
  const chunks: Buffer[] = []
  let total = 0
  while (true) {
    const { done, value } = await reader.read()
    if (done) break
    if (!value) continue
    total += value.byteLength
    if (total > maxBytes) {
      await reader.cancel().catch(() => {})
      throw new ChannelRpcError('CHANNEL_FILE_TOO_LARGE', `${label} 下载字节数超过最大限制 (${maxBytes})`)
    }
    chunks.push(Buffer.from(value))
  }
  return Buffer.concat(chunks, total)
}

export class MatrixClient implements MatrixApi {
  readonly baseUrl: string
  readonly botUserId: string
  readonly authMode: 'access_token' | 'as_token'
  private readonly authToken: string
  private readonly fetchImpl: typeof globalThis.fetch

  constructor(options: {
    homeserverUrl: string
    asToken?: string
    accessToken?: string
    botUserId: string
    fetchImpl?: typeof globalThis.fetch
  }) {
    const accessToken = options.accessToken?.trim() || ''
    const asToken = options.asToken?.trim() || ''
    if (!accessToken && !asToken) {
      throw new ChannelRpcError('INVALID_PARAMS', 'Matrix accessToken 或 asToken 不能为空')
    }
    this.baseUrl = options.homeserverUrl.replace(/\/+$/, '')
    this.authMode = accessToken ? 'access_token' : 'as_token'
    this.authToken = accessToken || asToken
    this.botUserId = options.botUserId
    this.fetchImpl = options.fetchImpl ?? globalThis.fetch
  }

  private buildUrl(endpointPath: string, query?: Record<string, string | number | undefined>, includeUserId = true): string {
    const url = new URL(`${this.baseUrl}${endpointPath}`)
    if (includeUserId && this.authMode === 'as_token') {
      url.searchParams.set('user_id', this.botUserId)
    }
    if (query) {
      for (const [k, v] of Object.entries(query)) {
        if (v !== undefined) url.searchParams.set(k, String(v))
      }
    }
    return url.toString()
  }

  private async requestJson<T>(
    method: string,
    endpointPath: string,
    options: {
      query?: Record<string, string | number | undefined>
      body?: unknown
      includeUserId?: boolean
      signal?: AbortSignal
      timeoutMs?: number
      allowNotFound?: boolean
    } = {},
  ): Promise<T | undefined> {
    const signal = options.signal ?? AbortSignal.timeout(options.timeoutMs ?? 15_000)
    const headers: Record<string, string> = {
      Authorization: `Bearer ${this.authToken}`,
      Accept: 'application/json',
    }
    let bodyText: string | undefined
    if (options.body !== undefined) {
      headers['Content-Type'] = 'application/json'
      bodyText = JSON.stringify(options.body)
    }
    const url = this.buildUrl(endpointPath, options.query, options.includeUserId ?? true)
    let res: globalThis.Response
    try {
      res = await this.fetchImpl(url, { method, headers, body: bodyText, signal })
    } catch (error) {
      if ((error as Error)?.name === 'AbortError' || signal.aborted) {
        throw new ChannelRpcError('TIMEOUT', `Matrix ${method} ${endpointPath} 请求超时`)
      }
      const code = (error as { cause?: { code?: string }; code?: string })?.cause?.code ?? (error as { code?: string })?.code
      throw new ChannelRpcError('CHANNEL_SEND_FAILED', `Matrix 请求失败${code ? ` (${code})` : ''}`)
    }

    const raw = await res.text()
    let parsed: unknown
    if (raw) {
      try {
        parsed = JSON.parse(raw)
      } catch {
        parsed = undefined
      }
    }

    if (res.status === 404 && options.allowNotFound) {
      return undefined
    }
    if (!res.ok) {
      throw mapMatrixHttpError(res.status, parsed as MatrixErrorBody | undefined, `Matrix ${method} ${endpointPath} HTTP ${res.status}`)
    }
    return (parsed ?? {}) as T
  }

  async registerAppserviceUser(localpart: string): Promise<void> {
    if (this.authMode === 'access_token') {
      return
    }
    try {
      await this.requestJson('POST', '/_matrix/client/v3/register', {
        includeUserId: false,
        body: {
          type: 'm.login.application_service',
          username: localpart,
          inhibit_login: true,
        },
      })
    } catch (error) {
      if (error instanceof ChannelRpcError && error.details?.errcode === 'M_USER_IN_USE') {
        return
      }
      throw error
    }
  }

  async whoami(): Promise<{ user_id: string }> {
    const res = await this.requestJson<{ user_id?: string }>('GET', '/_matrix/client/v3/account/whoami')
    if (!res?.user_id) {
      throw new ChannelRpcError('UNAUTHORIZED', 'Matrix whoami 未返回有效 user_id')
    }
    return { user_id: res.user_id }
  }

  async setDisplayName(userId: string, displayName: string): Promise<void> {
    await this.requestJson('PUT', `/_matrix/client/v3/profile/${encodeURIComponent(userId)}/displayname`, {
      body: { displayname: displayName },
    })
  }

  async getProfile(userId: string): Promise<MatrixUserProfile> {
    const res = await this.requestJson<MatrixUserProfile>(
      'GET',
      `/_matrix/client/v3/profile/${encodeURIComponent(userId)}`,
    )
    return res ?? {}
  }

  async sync(since?: string, timeoutMs = 30_000, signal?: AbortSignal): Promise<MatrixSyncResponse> {
    const combinedSignal = signal
      ? AbortSignal.any([signal, AbortSignal.timeout(timeoutMs + 20_000)])
      : AbortSignal.timeout(timeoutMs + 20_000)
    const res = await this.requestJson<MatrixSyncResponse>('GET', '/_matrix/client/v3/sync', {
      query: {
        timeout: timeoutMs,
        ...(since ? { since } : {}),
      },
      signal: combinedSignal,
    })
    return res!
  }

  async joinRoom(roomId: string): Promise<void> {
    await this.requestJson('POST', `/_matrix/client/v3/join/${encodeURIComponent(roomId)}`, {
      body: {},
    })
  }

  async sendEvent(
    roomId: string,
    eventType: string,
    content: Record<string, unknown>,
    txnId = generateId(),
  ): Promise<{ event_id: string }> {
    const res = await this.requestJson<{ event_id?: string }>(
      'PUT',
      `/_matrix/client/v3/rooms/${encodeURIComponent(roomId)}/send/${encodeURIComponent(eventType)}/${encodeURIComponent(txnId)}`,
      { body: content },
    )
    if (!res?.event_id) {
      throw new ChannelRpcError('CHANNEL_SEND_FAILED', 'Matrix sendEvent 未返回 event_id')
    }
    return { event_id: res.event_id }
  }

  async getJoinedRooms(): Promise<{ joined_rooms: string[] }> {
    const res = await this.requestJson<{ joined_rooms?: string[] }>('GET', '/_matrix/client/v3/joined_rooms')
    return { joined_rooms: res?.joined_rooms ?? [] }
  }

  async getJoinedMembers(roomId: string): Promise<{ joined: Record<string, MatrixJoinedMemberInfo> }> {
    const res = await this.requestJson<{ joined?: Record<string, MatrixJoinedMemberInfo> }>(
      'GET',
      `/_matrix/client/v3/rooms/${encodeURIComponent(roomId)}/joined_members`,
    )
    return { joined: res?.joined ?? {} }
  }

  async getRoomStateEvent(
    roomId: string,
    eventType: string,
    stateKey = '',
  ): Promise<Record<string, unknown> | undefined> {
    const pathSuffix = stateKey ? `/${encodeURIComponent(stateKey)}` : ''
    return this.requestJson<Record<string, unknown>>(
      'GET',
      `/_matrix/client/v3/rooms/${encodeURIComponent(roomId)}/state/${encodeURIComponent(eventType)}${pathSuffix}`,
      { allowNotFound: true },
    )
  }

  async getRoomMessages(
    roomId: string,
    params: { from?: string; dir: 'b' | 'f'; limit: number },
    signal?: AbortSignal,
  ): Promise<MatrixRoomMessagesResponse> {
    const res = await this.requestJson<MatrixRoomMessagesResponse>(
      'GET',
      `/_matrix/client/v3/rooms/${encodeURIComponent(roomId)}/messages`,
      {
        query: {
          dir: params.dir,
          limit: params.limit,
          ...(params.from ? { from: params.from } : {}),
        },
        signal,
        timeoutMs: 8_000,
      },
    )
    return {
      start: res?.start ?? '',
      ...(res?.end ? { end: res.end } : {}),
      chunk: res?.chunk ?? [],
      ...(res?.state ? { state: res.state } : {}),
    }
  }

  async getEvent(roomId: string, eventId: string, signal?: AbortSignal): Promise<MatrixRoomEvent> {
    const res = await this.requestJson<MatrixRoomEvent>(
      'GET',
      `/_matrix/client/v3/rooms/${encodeURIComponent(roomId)}/event/${encodeURIComponent(eventId)}`,
      { signal },
    )
    return res!
  }

  async getEventRelations(
    roomId: string,
    eventId: string,
    relType: string,
    params?: { from?: string; dir?: 'b' | 'f'; limit?: number },
    signal?: AbortSignal,
  ): Promise<MatrixRelationsResponse> {
    const res = await this.requestJson<MatrixRelationsResponse>(
      'GET',
      `/_matrix/client/v1/rooms/${encodeURIComponent(roomId)}/relations/${encodeURIComponent(eventId)}/${encodeURIComponent(relType)}`,
      {
        query: {
          dir: params?.dir,
          limit: params?.limit,
          from: params?.from,
        },
        signal,
        timeoutMs: 8_000,
      },
    )
    return {
      chunk: res?.chunk ?? [],
      ...(res?.next_batch ? { next_batch: res.next_batch } : {}),
      ...(res?.prev_batch ? { prev_batch: res.prev_batch } : {}),
    }
  }

  async createDirectRoom(targetUserId: string): Promise<{ room_id: string }> {
    const res = await this.requestJson<{ room_id?: string }>('POST', '/_matrix/client/v3/createRoom', {
      body: {
        is_direct: true,
        preset: 'trusted_private_chat',
        invite: [targetUserId],
      },
    })
    if (!res?.room_id) {
      throw new ChannelRpcError('CHANNEL_PRIVATE_SESSION_UNAVAILABLE', 'Matrix createRoom 未返回 room_id')
    }
    return { room_id: res.room_id }
  }

  async getDirectAccountData(): Promise<Record<string, string[]>> {
    const res = await this.requestJson<Record<string, string[]>>(
      'GET',
      `/_matrix/client/v3/user/${encodeURIComponent(this.botUserId)}/account_data/m.direct`,
      { allowNotFound: true },
    )
    return res ?? {}
  }

  async setDirectAccountData(data: Record<string, string[]>): Promise<void> {
    await this.requestJson(
      'PUT',
      `/_matrix/client/v3/user/${encodeURIComponent(this.botUserId)}/account_data/m.direct`,
      { body: data },
    )
  }

  async searchUserDirectory(searchTerm: string, limit = 50): Promise<{ results: MatrixUserDirectoryItem[] }> {
    const res = await this.requestJson<{ results?: MatrixUserDirectoryItem[] }>(
      'POST',
      '/_matrix/client/v3/user_directory/search',
      { body: { search_term: searchTerm, limit } },
    )
    return { results: res?.results ?? [] }
  }

  async uploadMedia(
    bytes: Buffer | Uint8Array,
    contentType: string,
    filename: string,
  ): Promise<{ content_uri: string }> {
    const url = this.buildUrl('/_matrix/media/v3/upload', { filename })
    let res: globalThis.Response
    try {
      res = await this.fetchImpl(url, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${this.authToken}`,
          'Content-Type': contentType,
        },
        body: new Uint8Array(bytes),
        signal: AbortSignal.timeout(120_000),
      })
    } catch (error) {
      if ((error as Error)?.name === 'AbortError') {
        throw new ChannelRpcError('TIMEOUT', 'Matrix 媒体上传超时')
      }
      throw new ChannelRpcError('CHANNEL_SEND_FAILED', 'Matrix 媒体上传网络失败')
    }

    const raw = await res.text()
    let parsed: { content_uri?: string } & MatrixErrorBody = {}
    if (raw) {
      try {
        parsed = JSON.parse(raw) as { content_uri?: string } & MatrixErrorBody
      } catch {
        parsed = {}
      }
    }
    if (!res.ok) {
      throw mapMatrixHttpError(res.status, parsed, `Matrix media upload HTTP ${res.status}`)
    }
    if (!parsed.content_uri) {
      throw new ChannelRpcError('CHANNEL_SEND_FAILED', 'Matrix media upload 未返回 content_uri')
    }
    return { content_uri: parsed.content_uri }
  }

  async downloadMedia(
    mxcUri: string,
    maxBytes: number,
    signal?: AbortSignal,
  ): Promise<{ bytes: Buffer; contentType: string }> {
    const { server, mediaId } = parseMxcUri(mxcUri)
    const timeoutSignal = signal
      ? AbortSignal.any([signal, AbortSignal.timeout(120_000)])
      : AbortSignal.timeout(120_000)

    const endpoints = [
      `/_matrix/client/v1/media/download/${encodeURIComponent(server)}/${encodeURIComponent(mediaId)}`,
      `/_matrix/media/v3/download/${encodeURIComponent(server)}/${encodeURIComponent(mediaId)}`,
    ]

    for (let i = 0; i < endpoints.length; i++) {
      const url = this.buildUrl(endpoints[i])
      let res: globalThis.Response
      try {
        res = await this.fetchImpl(url, {
          method: 'GET',
          headers: { Authorization: `Bearer ${this.authToken}` },
          signal: timeoutSignal,
        })
      } catch (error) {
        if ((error as Error)?.name === 'AbortError' || timeoutSignal.aborted) {
          throw new ChannelRpcError('TIMEOUT', 'Matrix 媒体下载超时')
        }
        throw new ChannelRpcError('CHANNEL_SEND_FAILED', 'Matrix 媒体下载网络失败')
      }

      if (res.status === 404 && i === 0) {
        // Fallback from Matrix v1 authenticated media to legacy v3 endpoint on older homeservers.
        await res.body?.cancel().catch(() => {})
        continue
      }
      if (!res.ok) {
        const raw = await res.text().catch(() => '')
        let parsed: MatrixErrorBody | undefined
        try {
          parsed = raw ? (JSON.parse(raw) as MatrixErrorBody) : undefined
        } catch {
          parsed = undefined
        }
        throw mapMatrixHttpError(res.status, parsed, `Matrix media download HTTP ${res.status}`)
      }

      const bytes = await readStreamWithLimit(res, maxBytes, 'Matrix 媒体文件')
      const contentType = (res.headers.get('content-type') || 'application/octet-stream').split(';')[0].trim()
      return { bytes, contentType }
    }

    throw new ChannelRpcError('NOT_FOUND', `Matrix 媒体不存在: ${mxcUri}`)
  }
}
