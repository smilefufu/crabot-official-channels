import { createHash } from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import type { MatrixCacheConfig } from './config.js'
import { ChannelRpcError, generateTimestamp, type HistoryMessage, type Session, type SessionType } from './protocol.js'

interface SyncState {
  next_batch?: string
  direct_rooms: Record<string, string[]>
}

function atomicWriteText(filePath: string, text: string): void {
  const temp = `${filePath}.tmp-${process.pid}-${Date.now()}`
  try {
    fs.writeFileSync(temp, text, { encoding: 'utf8', mode: 0o600 })
    fs.renameSync(temp, filePath)
  } finally {
    fs.rmSync(temp, { force: true })
  }
}

export class Store {
  sessions: Map<string, Session>
  private readonly sessionsFile: string
  private readonly syncStateFile: string
  private readonly messagesDir: string
  private syncState: SyncState

  constructor(private readonly dir: string, private readonly moduleId: string) {
    this.messagesDir = path.join(dir, 'messages')
    fs.mkdirSync(this.messagesDir, { recursive: true })
    this.sessionsFile = path.join(dir, 'sessions.json')
    this.syncStateFile = path.join(dir, 'sync-state.json')

    const rawSessions = fs.existsSync(this.sessionsFile)
      ? (JSON.parse(fs.readFileSync(this.sessionsFile, 'utf8')) as Session[])
      : []
    this.sessions = new Map(rawSessions.map(s => [s.id, s]))

    const rawSync = fs.existsSync(this.syncStateFile)
      ? (JSON.parse(fs.readFileSync(this.syncStateFile, 'utf8')) as Partial<SyncState>)
      : {}
    this.syncState = {
      ...(typeof rawSync.next_batch === 'string' ? { next_batch: rawSync.next_batch } : {}),
      direct_rooms: rawSync.direct_rooms && typeof rawSync.direct_rooms === 'object' ? rawSync.direct_rooms : {},
    }
  }

  deriveSessionId(roomId: string): string {
    return createHash('sha256').update(`${this.moduleId}\0${roomId}`).digest('hex').slice(0, 24)
  }

  session(id: string): Session {
    const found = this.sessions.get(id)
    if (!found) throw new ChannelRpcError('NOT_FOUND', 'Session 不存在')
    return found
  }

  findSessionByRoomId(roomId: string): Session | undefined {
    return this.sessions.get(this.deriveSessionId(roomId))
  }

  upsertSession(
    roomId: string,
    type: SessionType,
    title: string,
    sender?: string,
  ): { session: Session; created: boolean } {
    if (!roomId || !roomId.startsWith('!')) {
      throw new ChannelRpcError('INVALID_ARGUMENT', `无效的 Matrix Room ID: ${roomId}`)
    }
    const id = this.deriveSessionId(roomId)
    const old = this.sessions.get(id)
    const now = generateTimestamp()
    const participants = [...(old?.participants ?? [])]
    if (sender && !participants.some(p => p.platform_user_id === sender)) {
      participants.push({ friend_id: '', platform_user_id: sender, role: 'member' })
    }
    const nextSession: Session = old
      ? {
          ...old,
          type,
          title: title || old.title,
          participants,
          updated_at: now,
        }
      : {
          id,
          channel_id: this.moduleId,
          platform_session_id: roomId,
          type,
          title: title || roomId,
          participants,
          permissions: {
            tool_access: {
              memory: false,
              messaging: false,
              task: false,
              mcp_skill: false,
              file_io: false,
              browser: false,
              shell: false,
              remote_exec: false,
              desktop: false,
            },
            storage: null,
          },
          memory_scopes: [id],
          workspace_path: '',
          created_at: now,
          updated_at: now,
        }

    const next = new Map(this.sessions).set(id, nextSession)
    atomicWriteText(this.sessionsFile, JSON.stringify([...next.values()], null, 2))
    this.sessions = next
    return { session: nextSession, created: !old }
  }

  addParticipants(sessionId: string, userIds: string[]): Session {
    const current = this.session(sessionId)
    const existing = new Set(current.participants.map(p => p.platform_user_id))
    const additions: Session['participants'] = []
    for (const raw of userIds) {
      const uid = raw.trim()
      if (!uid || existing.has(uid)) continue
      existing.add(uid)
      additions.push({ friend_id: '', platform_user_id: uid, role: 'member' })
    }
    if (additions.length === 0) return current
    const updated: Session = {
      ...current,
      participants: [...current.participants, ...additions],
      updated_at: generateTimestamp(),
    }
    const next = new Map(this.sessions).set(sessionId, updated)
    atomicWriteText(this.sessionsFile, JSON.stringify([...next.values()], null, 2))
    this.sessions = next
    return updated
  }

  removeSession(id: string): Session | undefined {
    const old = this.sessions.get(id)
    if (!old) return undefined
    const next = new Map(this.sessions)
    next.delete(id)
    atomicWriteText(this.sessionsFile, JSON.stringify([...next.values()], null, 2))
    this.sessions = next
    fs.rmSync(this.messageFile(id), { force: true })
    fs.rmSync(`${this.messageFile(id)}.boundary`, { force: true })
    return old
  }

  private messageFile(sessionId: string): string {
    return path.join(this.messagesDir, `${createHash('sha256').update(sessionId).digest('hex')}.jsonl`)
  }

  private writeMessages(file: string, rows: HistoryMessage[]): void {
    const lines = rows.map(row => JSON.stringify(row)).join('\n')
    atomicWriteText(file, rows.length ? `${lines}\n` : '')
  }

  messages(sessionId: string, cache: MatrixCacheConfig): HistoryMessage[] {
    const file = this.messageFile(sessionId)
    if (!fs.existsSync(file)) return []
    const all: HistoryMessage[] = fs
      .readFileSync(file, 'utf8')
      .split('\n')
      .filter(Boolean)
      .map(line => JSON.parse(line) as HistoryMessage)
    const cutoff = Date.now() - cache.max_days * 86_400_000
    const kept = all.filter(m => Date.parse(m.platform_timestamp) >= cutoff).slice(-cache.max_messages_per_session)
    if (kept.length !== all.length) {
      const keptSet = new Set(kept)
      const removed = all.filter(m => !keptSet.has(m))
      const boundaryFile = `${file}.boundary`
      const prevBoundary = fs.existsSync(boundaryFile) ? Number(fs.readFileSync(boundaryFile, 'utf8')) : 0
      const maxRemovedTs = Math.max(prevBoundary, ...removed.map(m => Date.parse(m.platform_timestamp) || 0))
      atomicWriteText(boundaryFile, String(maxRemovedTs))
      this.writeMessages(file, kept)
    }
    return kept
  }

  appendMessage(sessionId: string, message: HistoryMessage, cache: MatrixCacheConfig): void {
    const rows = this.messages(sessionId, cache)
    if (rows.some(m => m.platform_message_id === message.platform_message_id)) return
    rows.push(message)
    this.writeMessages(this.messageFile(sessionId), rows)
    this.messages(sessionId, cache)
  }

  findMessage(sessionId: string, platformMessageId: string, cache: MatrixCacheConfig): HistoryMessage | undefined {
    return this.messages(sessionId, cache).find(m => m.platform_message_id === platformMessageId)
  }

  loadNextBatch(): string | undefined {
    return this.syncState.next_batch
  }

  saveNextBatch(nextBatch: string): void {
    this.syncState = { ...this.syncState, next_batch: nextBatch }
    atomicWriteText(this.syncStateFile, JSON.stringify(this.syncState, null, 2))
  }

  setDirectRooms(directMap: Record<string, string[]>): void {
    const sanitized: Record<string, string[]> = {}
    for (const [userId, rooms] of Object.entries(directMap)) {
      if (Array.isArray(rooms)) {
        const valid = rooms.filter((r): r is string => typeof r === 'string' && r.startsWith('!'))
        if (valid.length > 0) sanitized[userId] = valid
      }
    }
    this.syncState = { ...this.syncState, direct_rooms: sanitized }
    atomicWriteText(this.syncStateFile, JSON.stringify(this.syncState, null, 2))
  }

  addDirectRoom(userId: string, roomId: string): Record<string, string[]> {
    const current = this.getDirectRooms()
    const existing = current[userId] ?? []
    if (!existing.includes(roomId)) {
      current[userId] = [...existing, roomId]
      this.setDirectRooms(current)
    }
    return current
  }

  getDirectRooms(): Record<string, string[]> {
    return structuredClone(this.syncState.direct_rooms)
  }

  isDirectRoom(roomId: string): boolean {
    for (const rooms of Object.values(this.syncState.direct_rooms)) {
      if (rooms.includes(roomId)) return true
    }
    return this.findSessionByRoomId(roomId)?.type === 'private'
  }

  findDirectRoomForUser(userId: string): string | undefined {
    return this.syncState.direct_rooms[userId]?.[0]
  }
}
