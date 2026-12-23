import { createHash } from 'node:crypto'
import fs from 'node:fs'
import fsp from 'node:fs/promises'
import path from 'node:path'
import type { MatrixApi, MatrixMessageContent } from './matrix-client.js'
import {
  ChannelRpcError,
  generateTimestamp,
  type FetchImageParams,
  type FetchImageResult,
  type FetchMediaResult,
  type MediaItem,
  type MessageContent,
} from './protocol.js'

export const MAX_IMAGE_BYTES = 20 * 1024 * 1024
export const MAX_FILE_BYTES = 100 * 1024 * 1024
export const MEDIA_TTL_MS = 7 * 86_400_000

interface MediaHandleRecord {
  handle: string
  sessionId: string
  roomId: string
  platformMessageId: string
  attachmentId?: string
  kind: 'image' | 'file'
  mxcUri: string
  filename: string
  mimeType: string
  size?: number
  localPath?: string
  status: 'not_fetched' | 'ready' | 'failed'
  error?: string
  createdAt: string
}

export interface OutboundFilePayload {
  bytes: Buffer
  filename: string
  mimeType: string
  size: number
  isImage: boolean
}

const MIME_TO_EXT: Record<string, string> = {
  'image/png': '.png',
  'image/jpeg': '.jpg',
  'image/gif': '.gif',
  'image/webp': '.webp',
  'application/pdf': '.pdf',
  'text/plain': '.txt',
  'text/markdown': '.md',
  'application/json': '.json',
  'application/zip': '.zip',
  'audio/mpeg': '.mp3',
  'audio/ogg': '.ogg',
  'video/mp4': '.mp4',
}

const EXT_TO_MIME: Record<string, string> = {
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.gif': 'image/gif',
  '.webp': 'image/webp',
  '.pdf': 'application/pdf',
  '.txt': 'text/plain',
  '.md': 'text/markdown',
  '.json': 'application/json',
  '.zip': 'application/zip',
  '.csv': 'text/csv',
  '.mp3': 'audio/mpeg',
  '.ogg': 'audio/ogg',
  '.wav': 'audio/wav',
  '.mp4': 'video/mp4',
}

export function sniffImageMime(bytes: Buffer): string | undefined {
  if (bytes.length >= 8 && bytes.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))) {
    return 'image/png'
  }
  if (bytes.length >= 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) {
    return 'image/jpeg'
  }
  if (bytes.length >= 6 && /^GIF8[79]a$/.test(bytes.subarray(0, 6).toString('ascii'))) {
    return 'image/gif'
  }
  if (
    bytes.length >= 12 &&
    bytes.subarray(0, 4).toString('ascii') === 'RIFF' &&
    bytes.subarray(8, 12).toString('ascii') === 'WEBP'
  ) {
    return 'image/webp'
  }
  return undefined
}

function sanitizeFilename(raw: string): string {
  const base = path.basename(raw || 'file').replace(/[\0/\\<>:"|?*]/g, '_')
  return base.slice(0, 120) || 'file'
}

export function inferOutboundMime(filename: string, bytes: Buffer): string {
  const sniffed = sniffImageMime(bytes)
  if (sniffed) return sniffed
  const ext = path.extname(filename).toLowerCase()
  return EXT_TO_MIME[ext] ?? 'application/octet-stream'
}

export class MatrixMedia {
  private readonly handlesFile: string
  private readonly mediaDir: string
  private readonly handles = new Map<string, MediaHandleRecord>()
  private readonly inFlight = new Map<string, Promise<MediaHandleRecord>>()
  private cleanupTimer?: ReturnType<typeof setInterval>
  private writeChain: Promise<unknown> = Promise.resolve()
  private stopped = false

  constructor(
    private readonly options: {
      dir: string
      api: MatrixApi
      sessionExists: (sessionId: string) => boolean
    },
  ) {
    this.mediaDir = path.join(options.dir, 'media')
    this.handlesFile = path.join(options.dir, 'media-handles.json')
  }

  async start(): Promise<void> {
    this.stopped = false
    await fsp.mkdir(this.mediaDir, { recursive: true })
    if (fs.existsSync(this.handlesFile)) {
      try {
        const list = JSON.parse(await fsp.readFile(this.handlesFile, 'utf8')) as MediaHandleRecord[]
        if (Array.isArray(list)) {
          for (const rec of list) {
            if (rec && typeof rec.handle === 'string') {
              this.handles.set(rec.handle, rec)
            }
          }
        }
      } catch (error) {
        throw new ChannelRpcError(
          'SERVICE_UNAVAILABLE',
          `Matrix 媒体索引读取失败: ${error instanceof Error ? error.message : String(error)}`,
        )
      }
    }
    this.cleanupTimer = setInterval(() => {
      void this.cleanupExpired().catch(() => {})
    }, 3_600_000)
    this.cleanupTimer.unref()
  }

  stop(): void {
    this.stopped = true
    if (this.cleanupTimer) {
      clearInterval(this.cleanupTimer)
      this.cleanupTimer = undefined
    }
  }

  private persist(): Promise<void> {
    const work = this.writeChain.then(async () => {
      await fsp.mkdir(this.options.dir, { recursive: true })
      const tmp = `${this.handlesFile}.tmp-${process.pid}-${Date.now()}`
      try {
        await fsp.writeFile(tmp, JSON.stringify([...this.handles.values()], null, 2), { mode: 0o600 })
        await fsp.rename(tmp, this.handlesFile)
      } finally {
        await fsp.rm(tmp, { force: true })
      }
    })
    this.writeChain = work.catch(() => {})
    return work
  }

  private createHandleId(sessionId: string, eventId: string, mxcUri: string): string {
    return `mx-${createHash('sha256').update(`${sessionId}\0${eventId}\0${mxcUri}`).digest('hex').slice(0, 16)}`
  }

  private async upsertHandle(
    sessionId: string,
    roomId: string,
    eventId: string,
    kind: 'image' | 'file',
    mxcUri: string,
    filename: string,
    mimeType: string,
    size?: number,
  ): Promise<MediaHandleRecord> {
    const handle = this.createHandleId(sessionId, eventId, mxcUri)
    const existing = this.handles.get(handle)
    if (existing) return existing
    const rec: MediaHandleRecord = {
      handle,
      sessionId,
      roomId,
      platformMessageId: eventId,
      kind,
      mxcUri,
      filename,
      mimeType,
      ...(typeof size === 'number' ? { size } : {}),
      status: 'not_fetched',
      createdAt: generateTimestamp(),
    }
    this.handles.set(handle, rec)
    await this.persist()
    return rec
  }

  private async ensureDownloaded(rec: MediaHandleRecord, signal?: AbortSignal): Promise<MediaHandleRecord> {
    if (rec.localPath && fs.existsSync(rec.localPath) && rec.status === 'ready') {
      return rec
    }
    const pending = this.inFlight.get(rec.handle)
    if (pending) return pending

    const work = (async (): Promise<MediaHandleRecord> => {
      if (this.stopped) {
        throw new ChannelRpcError('SERVICE_UNAVAILABLE', 'Matrix 模块正在停止')
      }
      const limit = rec.kind === 'image' ? MAX_IMAGE_BYTES : MAX_FILE_BYTES
      const { bytes, contentType } = await this.options.api.downloadMedia(rec.mxcUri, limit, signal)
      if (this.stopped) {
        throw new ChannelRpcError('SERVICE_UNAVAILABLE', 'Matrix 模块正在停止')
      }
      const detectedMime = rec.kind === 'image' ? (sniffImageMime(bytes) ?? contentType) : contentType || rec.mimeType
      if (rec.kind === 'image' && !detectedMime.startsWith('image/')) {
        rec.status = 'failed'
        rec.error = `不支持的图片格式: ${detectedMime}`
        await this.persist()
        return rec
      }

      const safeName = sanitizeFilename(rec.filename)
      const ext = path.extname(safeName) || MIME_TO_EXT[detectedMime] || ''
      const fileNameOnDisk = `${rec.handle}${ext}`
      await fsp.mkdir(this.mediaDir, { recursive: true })
      const destPath = path.join(this.mediaDir, fileNameOnDisk)
      const tmp = `${destPath}.tmp-${process.pid}-${Date.now()}`
      try {
        await fsp.writeFile(tmp, bytes, { mode: 0o600 })
        await fsp.rename(tmp, destPath)
      } finally {
        await fsp.rm(tmp, { force: true })
      }

      rec.localPath = destPath
      rec.mimeType = detectedMime
      rec.size = bytes.length
      rec.status = 'ready'
      rec.error = undefined
      await this.persist()
      return rec
    })()
      .catch(async error => {
        rec.status = 'failed'
        rec.error = error instanceof Error ? error.message : String(error)
        await this.persist().catch(() => {})
        return rec
      })
      .finally(() => {
        this.inFlight.delete(rec.handle)
      })

    this.inFlight.set(rec.handle, work)
    return work
  }

  async projectMessageContent(
    sessionId: string,
    roomId: string,
    eventId: string,
    raw: MatrixMessageContent,
    options: { autoDownloadImages: boolean; textOverride?: string },
  ): Promise<MessageContent> {
    const msgtype = raw.msgtype ?? 'm.text'
    const text = (options.textOverride ?? raw.body ?? '').trim()

    if (msgtype === 'm.image' && typeof raw.url === 'string' && raw.url.startsWith('mxc://')) {
      const filename = raw.filename || raw.body || 'image.png'
      const mimeType = raw.info?.mimetype || 'image/png'
      const rec = await this.upsertHandle(sessionId, roomId, eventId, 'image', raw.url, filename, mimeType, raw.info?.size)
      if (!options.autoDownloadImages) {
        return {
          type: 'image',
          ...(text ? { text } : {}),
          handle: rec.handle,
          filename: rec.filename,
          mime_type: rec.mimeType,
          ...(typeof rec.size === 'number' ? { size: rec.size } : {}),
          status: 'not_fetched',
          image_quality: 'hd',
        }
      }
      const downloaded = await this.ensureDownloaded(rec)
      if (downloaded.status === 'ready' && downloaded.localPath) {
        const media: MediaItem[] = [
          {
            media_url: downloaded.localPath,
            mime_type: downloaded.mimeType,
            filename: downloaded.filename,
            size: downloaded.size,
          },
        ]
        return {
          type: 'image',
          ...(text ? { text } : {}),
          media_url: downloaded.localPath,
          mime_type: downloaded.mimeType,
          filename: downloaded.filename,
          size: downloaded.size,
          media,
          handle: downloaded.handle,
          status: 'ready',
        }
      }
      const note = `[图片下载失败: ${filename}；${downloaded.error ?? '未知错误'}]`
      return {
        type: 'text',
        text: text ? `${text}\n${note}` : note,
        status: 'failed',
      }
    }

    if (
      (msgtype === 'm.file' || msgtype === 'm.audio' || msgtype === 'm.video') &&
      typeof raw.url === 'string' &&
      raw.url.startsWith('mxc://')
    ) {
      const filename = raw.filename || raw.body || 'attachment'
      const mimeType = raw.info?.mimetype || 'application/octet-stream'
      const rec = await this.upsertHandle(sessionId, roomId, eventId, 'file', raw.url, filename, mimeType, raw.info?.size)
      const label = text || `[文件: ${rec.filename} handle=${rec.handle}]`
      return {
        type: 'file',
        text: label,
        handle: rec.handle,
        filename: rec.filename,
        mime_type: rec.mimeType,
        ...(typeof rec.size === 'number' ? { size: rec.size } : {}),
        status: rec.status === 'ready' && rec.localPath && fs.existsSync(rec.localPath) ? 'ready' : 'not_fetched',
      }
    }

    return {
      type: 'text',
      text: options.textOverride ?? raw.body ?? '',
    }
  }

  async fetchImage(params: FetchImageParams): Promise<FetchImageResult> {
    if (!this.options.sessionExists(params.session_id)) {
      throw new ChannelRpcError('NOT_FOUND', 'Session 不存在')
    }
    const candidates = [...this.handles.values()].filter(
      r =>
        r.sessionId === params.session_id &&
        r.platformMessageId === params.platform_message_id &&
        r.kind === 'image' &&
        (!params.attachment_id || r.attachmentId === params.attachment_id || r.handle === params.attachment_id),
    )
    const rec = candidates[0]
    if (!rec) {
      return { status: 'failed', error: '图片引用不存在或不属于指定会话' }
    }
    const done = await this.ensureDownloaded(rec)
    if (done.status === 'ready' && done.localPath && done.size !== undefined) {
      return {
        status: 'ready',
        image_quality: 'hd',
        file_path: done.localPath,
        mime_type: done.mimeType,
        size: done.size,
      }
    }
    return { status: 'failed', error: done.error ?? '图片下载失败' }
  }

  async fetchMedia(handle: string): Promise<FetchMediaResult> {
    const rec = this.handles.get(handle)
    if (!rec) {
      return { status: 'failed', error: '媒体引用不存在或已过期' }
    }
    const done = await this.ensureDownloaded(rec)
    if (done.status === 'ready' && done.localPath && done.size !== undefined) {
      return {
        status: 'ready',
        file_path: done.localPath,
        mime_type: done.mimeType,
        size: done.size,
      }
    }
    return { status: 'failed', error: done.error ?? '媒体下载失败' }
  }

  async prepareOutboundFile(filePath: string): Promise<OutboundFilePayload> {
    let st: fs.Stats
    try {
      st = await fsp.stat(filePath)
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
        throw new ChannelRpcError('CHANNEL_FILE_NOT_FOUND', `文件不存在: ${filePath}`)
      }
      throw new ChannelRpcError('CHANNEL_FILE_READ_FAILED', `无法读取文件信息: ${filePath}`)
    }
    if (!st.isFile()) {
      throw new ChannelRpcError('CHANNEL_FILE_READ_FAILED', `目标不是普通文件: ${filePath}`)
    }
    if (st.size > MAX_FILE_BYTES) {
      throw new ChannelRpcError('CHANNEL_FILE_TOO_LARGE', `文件大小超限 (${st.size} > ${MAX_FILE_BYTES})`)
    }
    let bytes: Buffer
    try {
      bytes = await fsp.readFile(filePath)
    } catch {
      throw new ChannelRpcError('CHANNEL_FILE_READ_FAILED', `文件读取失败: ${filePath}`)
    }
    if (bytes.length > MAX_FILE_BYTES) {
      throw new ChannelRpcError('CHANNEL_FILE_TOO_LARGE', `文件大小超限 (${bytes.length} > ${MAX_FILE_BYTES})`)
    }
    const filename = sanitizeFilename(path.basename(filePath))
    const mimeType = inferOutboundMime(filename, bytes)
    return {
      bytes,
      filename,
      mimeType,
      size: bytes.length,
      isImage: mimeType.startsWith('image/'),
    }
  }

  async cleanupExpired(nowMs = Date.now()): Promise<number> {
    let removed = 0
    for (const [handle, rec] of this.handles.entries()) {
      const createdMs = Date.parse(rec.createdAt)
      if (!Number.isFinite(createdMs) || nowMs - createdMs <= MEDIA_TTL_MS) continue
      if (rec.localPath) {
        await fsp.rm(rec.localPath, { force: true }).catch(() => {})
      }
      this.handles.delete(handle)
      removed++
    }
    if (removed > 0) {
      await this.persist()
    }
    return removed
  }
}
