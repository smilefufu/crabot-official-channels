import { buildMessageFeatures, extractRelation, stripMatrixReplyFallback } from './event-mapper.js'
import type { MatrixApi, MatrixMessageContent, MatrixRoomEvent } from './matrix-client.js'
import {
  ChannelRpcError,
  paginate,
  type GetHistoryParams,
  type HistoryMessage,
  type MessageContent,
  type PaginatedResult,
  type TimeRange,
} from './protocol.js'

const MAX_HISTORY_PAGES = 10
const PAGE_FETCH_LIMIT = 100
const HISTORY_WALL_BUDGET_MS = 15_000

function parseTimestampField(raw: string | undefined, label: string): number | undefined {
  if (raw === undefined) return undefined
  if (typeof raw !== 'string' || !raw.trim()) {
    throw new ChannelRpcError('INVALID_ARGUMENT', `${label} 日期格式无效`)
  }
  const ms = Date.parse(raw)
  if (!Number.isFinite(ms)) {
    throw new ChannelRpcError('INVALID_ARGUMENT', `${label} 日期格式无效: ${raw}`)
  }
  return ms
}

export function normalizeHistoryTimeRange(range?: TimeRange): { startMs?: number; endMs?: number } {
  if (!range) return {}
  const formalStart = parseTimestampField(range.start, 'time_range.start')
  const aliasAfter = parseTimestampField(range.after, 'time_range.after')
  if (formalStart !== undefined && aliasAfter !== undefined && formalStart !== aliasAfter) {
    throw new ChannelRpcError('INVALID_ARGUMENT', 'time_range.start 与 time_range.after 冲突')
  }
  const formalEnd = parseTimestampField(range.end, 'time_range.end')
  const aliasBefore = parseTimestampField(range.before, 'time_range.before')
  if (formalEnd !== undefined && aliasBefore !== undefined && formalEnd !== aliasBefore) {
    throw new ChannelRpcError('INVALID_ARGUMENT', 'time_range.end 与 time_range.before 冲突')
  }

  const startMs = formalStart ?? aliasAfter
  const endMs = formalEnd ?? aliasBefore
  if (startMs !== undefined && endMs !== undefined && startMs >= endMs) {
    throw new ChannelRpcError('INVALID_ARGUMENT', 'time_range 起始时间必须早于结束时间')
  }
  return { startMs, endMs }
}

export type HistoryContentProjector = (
  event: MatrixRoomEvent,
  cleanText: string,
) => Promise<MessageContent>

export async function mapEventToHistoryMessage(
  event: MatrixRoomEvent,
  botUserId: string,
  projectContent: HistoryContentProjector,
): Promise<HistoryMessage | undefined> {
  if (event.type !== 'm.room.message') return undefined
  const raw = (event.content ?? {}) as MatrixMessageContent
  if (!raw.msgtype && !raw.body && !raw.url) return undefined

  const relation = extractRelation(raw)
  if (relation.isEdit) return undefined

  const rawBody = typeof raw.body === 'string' ? raw.body : ''
  const cleanText = relation.hasReplyFallback ? stripMatrixReplyFallback(rawBody) : rawBody
  const content = await projectContent(event, cleanText)
  const features = buildMessageFeatures(raw, relation, botUserId)

  return {
    platform_message_id: event.event_id,
    sender: {
      platform_user_id: event.sender,
      platform_display_name: event.sender,
    },
    content,
    features,
    platform_timestamp: new Date(event.origin_server_ts).toISOString(),
  }
}

export function parseOptionalMatrixThreadId(raw: unknown): string | undefined {
  if (raw === undefined) return undefined
  if (typeof raw !== 'string' || !raw.trim()) {
    throw new ChannelRpcError('INVALID_ARGUMENT', 'thread_id 必须为非空字符串')
  }
  return raw.trim()
}

function throwHistoryBudgetExceeded(earliestScannedTs?: number): never {
  const earliestIso = earliestScannedTs !== undefined ? new Date(earliestScannedTs).toISOString() : undefined
  const hint = earliestIso
    ? `历史查询超出单次扫描预算（已扫描至 ${earliestIso}），请缩小时间范围或传 before="${earliestIso}" 继续向前分段查询`
    : '历史查询超出单次扫描预算，请缩小时间范围后重试'
  throw new ChannelRpcError('CHANNEL_HISTORY_UNAVAILABLE', hint, {
    ...(earliestIso ? { earliest_scanned_timestamp: earliestIso } : {}),
  })
}

async function projectFilteredHistoryEvent(
  event: MatrixRoomEvent,
  botUserId: string,
  projectContent: HistoryContentProjector,
  displayNames?: Map<string, string>,
  keyword?: string,
  threadId?: string,
): Promise<HistoryMessage | undefined> {
  const mapped = await mapEventToHistoryMessage(event, botUserId, projectContent)
  if (!mapped) return undefined

  const cachedName = displayNames?.get(event.sender)
  if (cachedName) {
    mapped.sender.platform_display_name = cachedName
  }
  if (threadId && !mapped.features.thread_id) {
    mapped.features = { ...mapped.features, thread_id: threadId }
  }
  if (keyword) {
    const hayText = (mapped.content.text ?? '').toLowerCase()
    const hayFile = (mapped.content.filename ?? '').toLowerCase()
    if (!hayText.includes(keyword) && !hayFile.includes(keyword)) {
      return undefined
    }
  }
  return mapped
}

async function queryThreadHistory(
  api: MatrixApi,
  roomId: string,
  threadId: string,
  params: GetHistoryParams,
  bounds: { startMs?: number; effectiveEndMs: number },
  projectContent: HistoryContentProjector,
  displayNames?: Map<string, string>,
): Promise<PaginatedResult<HistoryMessage>> {
  const { startMs, effectiveEndMs } = bounds
  const keyword = params.keyword?.trim().toLowerCase() || undefined
  const startedAt = Date.now()
  const collected: Array<{ message: HistoryMessage; ts: number }> = []
  const seenIds = new Set<string>()
  const seenTokens = new Set<string>()
  let pages = 0
  let from: string | undefined
  let earliestScannedTs: number | undefined
  let exhausted = false
  let reachedStart = false
  let satisfiedLimit = false
  let hadAnyRelationEvents = false

  while (pages < MAX_HISTORY_PAGES) {
    const elapsed = Date.now() - startedAt
    if (elapsed >= HISTORY_WALL_BUDGET_MS) break

    const remainingMs = HISTORY_WALL_BUDGET_MS - elapsed
    const res = await api.getEventRelations(
      roomId,
      threadId,
      'm.thread',
      { ...(from ? { from } : {}), dir: 'b', limit: PAGE_FETCH_LIMIT },
      AbortSignal.timeout(Math.min(8_000, remainingMs)),
    )

    pages++
    const chunk = res.chunk ?? []
    if (chunk.length > 0) hadAnyRelationEvents = true
    if (chunk.length === 0) {
      exhausted = true
      break
    }

    const sortedChunk = [...chunk].sort((a, b) => (b.origin_server_ts ?? 0) - (a.origin_server_ts ?? 0))
    for (const event of sortedChunk) {
      if (typeof event.origin_server_ts === 'number') {
        earliestScannedTs =
          earliestScannedTs === undefined
            ? event.origin_server_ts
            : Math.min(earliestScannedTs, event.origin_server_ts)
      }
      if (event.origin_server_ts >= effectiveEndMs) continue
      if (startMs !== undefined && event.origin_server_ts < startMs) {
        reachedStart = true
        break
      }
      if (seenIds.has(event.event_id)) continue
      seenIds.add(event.event_id)

      const mapped = await projectFilteredHistoryEvent(event, api.botUserId, projectContent, displayNames, keyword, threadId)
      if (!mapped) continue

      collected.push({ message: mapped, ts: event.origin_server_ts })
      if (params.limit !== undefined && collected.length >= params.limit) {
        satisfiedLimit = true
        break
      }
    }

    if (reachedStart || satisfiedLimit) break
    const nextBatch = res.next_batch?.trim() || undefined
    if (!nextBatch || nextBatch === from || seenTokens.has(nextBatch)) {
      exhausted = true
      break
    }
    seenTokens.add(nextBatch)
    from = nextBatch
  }

  if (!exhausted && !reachedStart && !satisfiedLimit) {
    throwHistoryBudgetExceeded(earliestScannedTs)
  }

  // Matrix /relations/.../m.thread excludes the root event itself; fetch and pin it within bounds.
  if (!satisfiedLimit && !reachedStart && !seenIds.has(threadId)) {
    const remainingRootMs = Math.max(1, HISTORY_WALL_BUDGET_MS - (Date.now() - startedAt))
    let rootEvent: MatrixRoomEvent | undefined
    try {
      rootEvent = await api.getEvent(roomId, threadId, AbortSignal.timeout(Math.min(8_000, remainingRootMs)))
    } catch (error) {
      if (!(error instanceof ChannelRpcError && error.code === 'NOT_FOUND' && hadAnyRelationEvents)) {
        throw error
      }
    }
    if (rootEvent) {
      const inTimeWindow =
        rootEvent.origin_server_ts < effectiveEndMs &&
        (startMs === undefined || rootEvent.origin_server_ts >= startMs)
      if (inTimeWindow) {
        const mappedRoot = await projectFilteredHistoryEvent(
          rootEvent,
          api.botUserId,
          projectContent,
          displayNames,
          keyword,
          threadId,
        )
        if (mappedRoot) {
          collected.push({ message: mappedRoot, ts: rootEvent.origin_server_ts })
        }
      }
    }
  }

  collected.sort((a, b) => a.ts - b.ts)
  return paginate(collected.map(i => i.message), params.pagination, params.limit)
}

export async function queryRoomHistory(
  api: MatrixApi,
  roomId: string,
  params: GetHistoryParams,
  projectContent: HistoryContentProjector,
  displayNames?: Map<string, string>,
): Promise<PaginatedResult<HistoryMessage>> {
  // Validate before platform access.
  paginate([], params.pagination, params.limit)
  const threadId = parseOptionalMatrixThreadId(params.thread_id)
  if (params.keyword !== undefined && typeof params.keyword !== 'string') {
    throw new ChannelRpcError('INVALID_ARGUMENT', 'keyword 必须为字符串')
  }
  if (params.limit !== undefined && (!Number.isSafeInteger(params.limit) || params.limit <= 0)) {
    throw new ChannelRpcError('INVALID_ARGUMENT', 'limit 必须为正整数')
  }
  const { startMs, endMs } = normalizeHistoryTimeRange(params.time_range)
  const nowMs = Date.now()
  const effectiveEndMs = Math.min(endMs ?? nowMs, nowMs)
  if (startMs !== undefined && startMs >= effectiveEndMs) {
    return paginate([], params.pagination, params.limit)
  }
  if (threadId !== undefined) {
    return queryThreadHistory(api, roomId, threadId, params, { startMs, effectiveEndMs }, projectContent, displayNames)
  }

  const keyword = params.keyword?.trim().toLowerCase() || undefined
  const startedAt = Date.now()
  const collected: HistoryMessage[] = []
  let pages = 0
  let from: string | undefined
  let earliestScannedTs: number | undefined
  let exhausted = false
  let reachedStart = false
  let satisfiedLimit = false

  while (pages < MAX_HISTORY_PAGES) {
    const elapsed = Date.now() - startedAt
    if (elapsed >= HISTORY_WALL_BUDGET_MS) {
      break
    }

    const remainingMs = HISTORY_WALL_BUDGET_MS - elapsed
    const res = await api.getRoomMessages(
      roomId,
      { from, dir: 'b', limit: PAGE_FETCH_LIMIT },
      AbortSignal.timeout(Math.min(8_000, remainingMs)),
    )

    pages++
    const chunk = res.chunk ?? []
    if (chunk.length === 0) {
      exhausted = true
      break
    }

    for (const event of chunk) {
      if (typeof event.origin_server_ts === 'number') {
        earliestScannedTs =
          earliestScannedTs === undefined
            ? event.origin_server_ts
            : Math.min(earliestScannedTs, event.origin_server_ts)
      }

      if (event.origin_server_ts >= effectiveEndMs) {
        continue
      }
      if (startMs !== undefined && event.origin_server_ts < startMs) {
        reachedStart = true
        break
      }

      const mapped = await projectFilteredHistoryEvent(event, api.botUserId, projectContent, displayNames, keyword)
      if (!mapped) continue

      collected.push(mapped)
      if (params.limit !== undefined && collected.length >= params.limit) {
        satisfiedLimit = true
        break
      }
    }

    if (reachedStart || satisfiedLimit) {
      break
    }
    if (!res.end || res.end === from) {
      exhausted = true
      break
    }
    from = res.end
  }

  if (!exhausted && !reachedStart && !satisfiedLimit) {
    throwHistoryBudgetExceeded(earliestScannedTs)
  }

  collected.reverse()
  return paginate(collected, params.pagination, params.limit)
}

export async function querySingleMessage(
  api: MatrixApi,
  roomId: string,
  eventId: string,
  projectContent: HistoryContentProjector,
  displayNames?: Map<string, string>,
): Promise<HistoryMessage> {
  const event = await api.getEvent(roomId, eventId)
  const mapped = await mapEventToHistoryMessage(event, api.botUserId, projectContent)
  if (!mapped) {
    throw new ChannelRpcError('NOT_FOUND', `目标事件 ${eventId} 不是可读消息`)
  }
  const cachedName = displayNames?.get(event.sender)
  if (cachedName) {
    mapped.sender.platform_display_name = cachedName
  }
  return mapped
}
