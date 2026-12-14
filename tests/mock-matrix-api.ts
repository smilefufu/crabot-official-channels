import type {
  MatrixApi,
  MatrixJoinedMemberInfo,
  MatrixRelationsResponse,
  MatrixRoomEvent,
  MatrixRoomMessagesResponse,
  MatrixSyncResponse,
  MatrixUserDirectoryItem,
  MatrixUserProfile,
} from '../src/matrix-client.js'
import { ChannelRpcError } from '../src/protocol.js'

export class MockMatrixApi implements MatrixApi {
  botUserId = '@crabot-dev:im.vongcloud.com'
  registeredUsers: string[] = []
  joinedRooms: string[] = ['!group1:im.vongcloud.com']
  joinedMembers: Record<string, Record<string, MatrixJoinedMemberInfo>> = {
    '!group1:im.vongcloud.com': {
      '@crabot-dev:im.vongcloud.com': { display_name: 'Crabot Dev' },
      '@alice:im.vongcloud.com': { display_name: 'Alice' },
      '@crabot-pm:im.vongcloud.com': { display_name: 'Crabot PM' },
    },
  }
  stateEvents = new Map<string, Record<string, unknown>>([
    ['!group1:im.vongcloud.com\0m.room.name\0', { name: '研发主群' }],
    ['!group1:im.vongcloud.com\0m.room.power_levels\0', { users: { '@alice:im.vongcloud.com': 100 } }],
  ])
  events = new Map<string, MatrixRoomEvent>()
  roomMessages: Record<string, MatrixRoomMessagesResponse> = {}
  eventRelations: Record<string, MatrixRelationsResponse> = {}
  directData: Record<string, string[]> = {}
  profiles = new Map<string, MatrixUserProfile>([
    ['@alice:im.vongcloud.com', { displayname: 'Alice' }],
    ['@bob:im.vongcloud.com', { displayname: 'Bob' }],
    ['@crabot-pm:im.vongcloud.com', { displayname: 'Crabot PM' }],
  ])
  directory: MatrixUserDirectoryItem[] = [
    { user_id: '@alice:im.vongcloud.com', display_name: 'Alice' },
    { user_id: '@bob:im.vongcloud.com', display_name: 'Bob' },
    { user_id: '@crabot-dev:im.vongcloud.com', display_name: 'Crabot Dev' },
  ]
  mediaBlobs = new Map<string, { bytes: Buffer; contentType: string }>()
  sentEvents: Array<{ roomId: string; eventType: string; content: Record<string, unknown>; eventId: string }> = []
  joinedCalls: string[] = []
  createdDirectRooms: Array<{ targetUserId: string; roomId: string }> = []
  displayNameUpdates: Array<{ userId: string; displayName: string }> = []
  syncQueue: Array<() => Promise<MatrixSyncResponse>> = []
  private seq = 1
  private batchSeq = 1

  async registerAppserviceUser(localpart: string): Promise<void> {
    this.registeredUsers.push(localpart)
  }
  async whoami(): Promise<{ user_id: string }> {
    return { user_id: this.botUserId }
  }
  async setDisplayName(userId: string, displayName: string): Promise<void> {
    this.displayNameUpdates.push({ userId, displayName })
  }
  async getProfile(userId: string): Promise<MatrixUserProfile> {
    const p = this.profiles.get(userId)
    if (!p) throw new ChannelRpcError('NOT_FOUND', `User ${userId} not found`)
    return p
  }
  async sync(since?: string, timeoutMs = 30_000, signal?: AbortSignal): Promise<MatrixSyncResponse> {
    const next = this.syncQueue.shift()
    if (next) return next()
    if (!since || timeoutMs === 0) {
      return { next_batch: `batch_${this.batchSeq++}` }
    }
    await new Promise<void>(resolve => {
      if (signal?.aborted) {
        resolve()
        return
      }
      signal?.addEventListener('abort', () => resolve(), { once: true })
    })
    return { next_batch: `batch_${this.batchSeq++}` }
  }
  async joinRoom(roomId: string): Promise<void> {
    this.joinedCalls.push(roomId)
    if (!this.joinedRooms.includes(roomId)) this.joinedRooms.push(roomId)
  }
  async sendEvent(
    roomId: string,
    eventType: string,
    content: Record<string, unknown>,
  ): Promise<{ event_id: string }> {
    const eventId = `$sent_${this.seq++}`
    this.sentEvents.push({ roomId, eventType, content, eventId })
    this.events.set(`${roomId}\0${eventId}`, {
      event_id: eventId,
      type: eventType,
      sender: this.botUserId,
      origin_server_ts: Date.now(),
      content,
    })
    return { event_id: eventId }
  }
  async getJoinedRooms(): Promise<{ joined_rooms: string[] }> {
    return { joined_rooms: [...this.joinedRooms] }
  }
  async getJoinedMembers(roomId: string): Promise<{ joined: Record<string, MatrixJoinedMemberInfo> }> {
    return { joined: this.joinedMembers[roomId] ?? {} }
  }
  async getRoomStateEvent(
    roomId: string,
    eventType: string,
    stateKey = '',
  ): Promise<Record<string, unknown> | undefined> {
    return this.stateEvents.get(`${roomId}\0${eventType}\0${stateKey}`)
  }
  async getRoomMessages(
    roomId: string,
    _params: { from?: string; dir: 'b' | 'f'; limit: number },
  ): Promise<MatrixRoomMessagesResponse> {
    return this.roomMessages[roomId] ?? { start: 't0', chunk: [] }
  }
  async getEvent(roomId: string, eventId: string): Promise<MatrixRoomEvent> {
    const ev = this.events.get(`${roomId}\0${eventId}`)
    if (!ev) throw new ChannelRpcError('NOT_FOUND', `Event ${eventId} not found`)
    return ev
  }
  async getEventRelations(
    roomId: string,
    eventId: string,
    relType: string,
    _params?: { from?: string; dir?: 'b' | 'f'; limit?: number },
    _signal?: AbortSignal,
  ): Promise<MatrixRelationsResponse> {
    return this.eventRelations[`${roomId}\0${eventId}\0${relType}`] ?? { chunk: [] }
  }
  async createDirectRoom(targetUserId: string): Promise<{ room_id: string }> {
    const roomId = `!dm_${this.seq++}:im.vongcloud.com`
    this.createdDirectRooms.push({ targetUserId, roomId })
    this.joinedRooms.push(roomId)
    return { room_id: roomId }
  }
  async getDirectAccountData(): Promise<Record<string, string[]>> {
    return structuredClone(this.directData)
  }
  async setDirectAccountData(data: Record<string, string[]>): Promise<void> {
    this.directData = structuredClone(data)
  }
  async searchUserDirectory(searchTerm: string): Promise<{ results: MatrixUserDirectoryItem[] }> {
    const q = searchTerm.toLowerCase()
    return {
      results: this.directory.filter(
        u => !q || u.user_id.toLowerCase().includes(q) || (u.display_name ?? '').toLowerCase().includes(q),
      ),
    }
  }
  async uploadMedia(bytes: Buffer | Uint8Array, contentType: string): Promise<{ content_uri: string }> {
    const uri = `mxc://im.vongcloud.com/up_${this.seq++}`
    this.mediaBlobs.set(uri, { bytes: Buffer.from(bytes), contentType })
    return { content_uri: uri }
  }
  async downloadMedia(mxcUri: string, maxBytes: number): Promise<{ bytes: Buffer; contentType: string }> {
    const blob = this.mediaBlobs.get(mxcUri)
    if (!blob) throw new ChannelRpcError('NOT_FOUND', `Media ${mxcUri} not found`)
    if (blob.bytes.length > maxBytes) throw new ChannelRpcError('CHANNEL_FILE_TOO_LARGE', 'too large')
    return blob
  }
}
