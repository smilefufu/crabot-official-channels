import type { MatrixMessageContent, MatrixRoomEvent } from './matrix-client.js'
import type { MentionRef, MessageFeatures } from './protocol.js'

export interface ExtractedRelation {
  isEdit: boolean
  threadId?: string
  quoteMessageId?: string
  hasReplyFallback: boolean
}

export function stripMatrixReplyFallback(body: string): string {
  if (!body) return ''
  const normalized = body.replaceAll('\r\n', '\n')
  const lines = normalized.split('\n')
  if (lines.length === 0 || (!lines[0].startsWith('> ') && lines[0] !== '>')) {
    return body
  }
  let idx = 0
  while (idx < lines.length && (lines[idx].startsWith('> ') || lines[idx] === '>')) {
    idx++
  }
  if (idx < lines.length && lines[idx] === '') {
    const rest = lines.slice(idx + 1).join('\n')
    return rest || body
  }
  return body
}

export function extractRelation(content: MatrixMessageContent): ExtractedRelation {
  const rel = content['m.relates_to']
  if (!rel) {
    return { isEdit: false, hasReplyFallback: false }
  }
  if (rel.rel_type === 'm.replace') {
    return { isEdit: true, hasReplyFallback: false }
  }
  const replyEventId = rel['m.in_reply_to']?.event_id
  if (rel.rel_type === 'm.thread' && rel.event_id) {
    return {
      isEdit: false,
      threadId: rel.event_id,
      ...(replyEventId && !rel.is_falling_back ? { quoteMessageId: replyEventId } : {}),
      hasReplyFallback: Boolean(replyEventId),
    }
  }
  if (replyEventId) {
    return {
      isEdit: false,
      quoteMessageId: replyEventId,
      hasReplyFallback: true,
    }
  }
  return { isEdit: false, hasReplyFallback: false }
}

export function detectMentionBot(
  content: MatrixMessageContent,
  botUserId: string,
  replyTargetSender?: string,
): boolean {
  if (content['m.mentions']?.user_ids?.includes(botUserId)) {
    return true
  }
  if (replyTargetSender && replyTargetSender === botUserId) {
    return true
  }
  const formatted = content.formatted_body
  if (typeof formatted === 'string' && formatted.length > 0) {
    const rawUrl = `https://matrix.to/#/${botUserId}`
    const encodedUrl = `https://matrix.to/#/${encodeURIComponent(botUserId)}`
    if (formatted.includes(rawUrl) || formatted.includes(encodedUrl)) {
      return true
    }
  }
  return false
}

export function extractMentionRefs(content: MatrixMessageContent, excludeUserId?: string): MentionRef[] {
  const ids = content['m.mentions']?.user_ids
  if (!Array.isArray(ids) || ids.length === 0) return []
  const seen = new Set<string>()
  const refs: MentionRef[] = []
  for (const id of ids) {
    if (typeof id !== 'string' || !id.startsWith('@') || id === excludeUserId || seen.has(id)) continue
    seen.add(id)
    refs.push({ friend_id: '', platform_user_id: id })
  }
  return refs
}

export function buildMessageFeatures(
  content: MatrixMessageContent,
  relation: ExtractedRelation,
  botUserId: string,
  replyTargetSender?: string,
): MessageFeatures {
  const mentions = extractMentionRefs(content, botUserId)
  return {
    is_mention_crab: detectMentionBot(content, botUserId, replyTargetSender),
    ...(mentions.length > 0 ? { mentions } : {}),
    ...(relation.quoteMessageId ? { quote_message_id: relation.quoteMessageId } : {}),
    ...(relation.threadId ? { thread_id: relation.threadId } : {}),
  }
}

export function extractReactionAnnotation(
  event: MatrixRoomEvent,
): { targetEventId: string; key: string } | undefined {
  if (event.type !== 'm.reaction') return undefined
  const rel = event.content?.['m.relates_to'] as
    | { rel_type?: unknown; event_id?: unknown; key?: unknown }
    | undefined
  if (
    !rel ||
    rel.rel_type !== 'm.annotation' ||
    typeof rel.event_id !== 'string' ||
    !rel.event_id ||
    typeof rel.key !== 'string' ||
    !rel.key
  ) {
    return undefined
  }
  return { targetEventId: rel.event_id, key: rel.key }
}
