import { randomUUID } from 'node:crypto'

/**
 * Crabot Channel Protocol v0.1.12 / CordisChannelHost (host_api: 1) wire contracts.
 *
 * When adopted into the Crabot monorepo, `ChannelRpcError` can be replaced with:
 *   export { RpcError as ChannelRpcError } from 'crabot-shared'
 * because `name === 'RpcError'` matches Crabot's `formatHandlerError` check.
 */
export class ChannelRpcError extends Error {
  public readonly code: string
  public readonly details?: Record<string, unknown>

  constructor(code: string, message: string, details?: Record<string, unknown>) {
    super(message)
    this.name = 'RpcError'
    this.code = code
    this.details = details
  }
}

export type ModuleId = string
export type FriendId = string
export type SessionId = string
export type TaskId = string
export type HealthStatus = 'healthy' | 'degraded' | 'unhealthy'
export type SessionType = 'private' | 'group'
export type MessageType = 'text' | 'image' | 'file' | 'system_event'
export type SystemEventType = 'members_added' | 'scheduled'
export type ImageQuality = 'thumbnail' | 'hd' | 'unknown'
export type ChannelFeature = 'mention' | 'quote' | 'reaction' | 'thread'

export interface HealthResult {
  status: HealthStatus
  details?: Record<string, unknown>
}

export interface Event<P = unknown> {
  id: string
  type: string
  source: ModuleId
  payload: P
  timestamp: string
}

export interface MediaItem {
  media_url: string
  mime_type: string
  filename?: string
  size?: number
}

export interface MessageContent {
  type: MessageType
  text?: string
  media_url?: string
  file_path?: string
  filename?: string
  mime_type?: string
  size?: number
  media?: MediaItem[]
  handle?: string
  status?: 'ready' | 'not_fetched' | 'fetching' | 'failed'
  event_type?: SystemEventType
  affected_users?: Array<{ platform_user_id: string; platform_display_name: string }>
  image_quality?: ImageQuality
}

export interface SessionRef {
  session_id: SessionId
  channel_id: ModuleId
  type: SessionType
}

export interface SenderRef {
  friend_id?: FriendId
  platform_user_id: string
  platform_display_name: string
}

export interface MentionRef {
  friend_id: FriendId
  platform_user_id: string
}

export interface MessageFeatures {
  is_mention_crab: boolean
  mentions?: MentionRef[]
  quote_message_id?: string
  reply_to_message_id?: string
  thread_id?: string
}

export interface ChannelMessage {
  platform_message_id: string
  session: SessionRef
  sender: SenderRef
  content: MessageContent
  features: MessageFeatures
  platform_timestamp: string
  task_id?: TaskId
}

export interface HistoryMessage {
  platform_message_id: string
  sender: SenderRef
  content: MessageContent
  features: MessageFeatures
  platform_timestamp: string
}

export interface SessionParticipant {
  friend_id: FriendId
  platform_user_id: string
  role: 'owner' | 'admin' | 'member'
}

export interface SessionPermissions {
  tool_access: {
    memory: boolean
    messaging: boolean
    task: boolean
    mcp_skill: boolean
    file_io: boolean
    browser: boolean
    shell: boolean
    remote_exec: boolean
    desktop: boolean
  }
  storage: null
}

export interface Session {
  id: SessionId
  channel_id: ModuleId
  platform_session_id: string
  type: SessionType
  title: string
  participants: SessionParticipant[]
  permissions: SessionPermissions
  memory_scopes: string[]
  workspace_path: string
  created_at: string
  updated_at: string
}

export interface ChannelCapabilities {
  supported_message_types: MessageType[]
  supported_features: ChannelFeature[]
  supports_history_query: boolean
  supports_platform_user_query: boolean
  max_message_length: number | null
  max_file_size: number | null
  supports_file_path: boolean
  supports_media_fetch?: boolean
  supports_image_fetch?: boolean
  supports_list_contacts: boolean
  supports_list_groups: boolean
  supports_list_group_members: boolean
}

export type OutboundMentionInput =
  | string
  | {
      friend_id?: string
      platform_user_id?: string
      at_name?: string
    }

export interface SendMessageFeatures {
  mentions?: OutboundMentionInput[]
  quote_message_id?: string
  thread_id?: string | number
  reply_to_message_id?: string
  native_channel_id?: string
}

export interface SendMessageParams {
  session_id: SessionId
  content: MessageContent
  features?: SendMessageFeatures
  request_ids?: string[]
  delivery_id?: string
  task_id?: TaskId
}

export interface SendMessageResult {
  platform_message_id: string
  thread_id?: string
  sent_at: string
  partial_success?: boolean
  sent_platform_message_ids?: string[]
}

export interface FetchImageParams {
  session_id: SessionId
  platform_message_id: string
  quality: 'hd' | 'thumbnail'
  attachment_id?: string
}

export type FetchImageResult =
  | { status: 'ready'; image_quality: ImageQuality; file_path: string; mime_type: string; size: number }
  | { status: 'not_ready'; image_quality: ImageQuality }
  | { status: 'failed'; error: string }

export type FetchMediaResult =
  | { status: 'ready'; file_path: string; mime_type: string; size: number }
  | { status: 'fetching'; progress?: number }
  | { status: 'failed'; error: string }

export interface TimeRange {
  start?: string
  end?: string
  after?: string
  before?: string
}

export interface PaginationParams {
  page?: number
  page_size?: number
}

export interface PaginatedResult<T> {
  items: T[]
  pagination: {
    page: number
    page_size: number
    total_items: number
    total_pages: number
  }
}

export interface GetHistoryParams {
  session_id: SessionId
  thread_id?: string
  time_range?: TimeRange
  keyword?: string
  limit?: number
  pagination?: PaginationParams
}

export interface RpcHandlerContext {
  authorizationBearer?: string
}

export interface ChannelService {
  methods: Record<string, (params: any, context?: RpcHandlerContext) => unknown>
  start(): Promise<void>
  stop(): Promise<void>
  getHealthDetails(): Promise<Record<string, unknown>>
  getHealthStatus?(details: Record<string, unknown>): Promise<HealthResult['status']>
}

export interface ChannelPluginContext {
  crabotChannels: Map<string, ChannelService>
  effect(callback: () => Promise<() => Promise<void>>): unknown
  parallel?(event: string, ...args: unknown[]): Promise<void> | void
  emit?(event: string, ...args: unknown[]): unknown
}

export function generateId(): string {
  return randomUUID()
}

export function generateTimestamp(): string {
  return new Date().toISOString()
}

export function paginate<T>(
  items: T[],
  pagination?: Partial<PaginationParams>,
  limit?: number,
): PaginatedResult<T> {
  if (limit !== undefined) {
    if (!Number.isSafeInteger(limit) || limit <= 0) {
      throw new ChannelRpcError('INVALID_ARGUMENT', 'limit 必须为正整数')
    }
    const selected = items.slice(-limit)
    return {
      items: selected,
      pagination: {
        page: 1,
        page_size: limit,
        total_items: selected.length,
        total_pages: 1,
      },
    }
  }
  const page = pagination?.page ?? 1
  const pageSize = pagination?.page_size ?? 20
  if (!Number.isSafeInteger(page) || page <= 0 || !Number.isSafeInteger(pageSize) || pageSize <= 0 || pageSize > 100) {
    throw new ChannelRpcError('INVALID_ARGUMENT', '分页参数无效')
  }
  const start = (page - 1) * pageSize
  return {
    items: items.slice(start, start + pageSize),
    pagination: {
      page,
      page_size: pageSize,
      total_items: items.length,
      total_pages: Math.ceil(items.length / pageSize),
    },
  }
}
