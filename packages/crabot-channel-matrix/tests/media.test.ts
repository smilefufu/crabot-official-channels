import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { MatrixClient } from '../src/matrix-client.js'
import { MatrixMedia, MAX_FILE_BYTES } from '../src/media.js'
import { MockMatrixApi } from './mock-matrix-api.js'

const VALID_PNG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x01, 0x02, 0x03])
const tempDirs: string[] = []
function makeTempDir() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'matrix-media-'))
  tempDirs.push(dir)
  return dir
}

afterEach(() => {
  while (tempDirs.length > 0) {
    fs.rmSync(tempDirs.pop()!, { recursive: true, force: true })
  }
})

describe('MatrixMedia & MatrixClient media endpoints', () => {
  it('downloads inbound m.image automatically, validates PNG magic bytes, and supports lazy fetch_image/fetch_media', async () => {
    const dir = makeTempDir()
    const api = new MockMatrixApi()
    api.mediaBlobs.set('mxc://im.vongcloud.com/img1', { bytes: VALID_PNG, contentType: 'image/png' })
    api.mediaBlobs.set('mxc://im.vongcloud.com/doc1', {
      bytes: Buffer.from('# Spec\nhello'),
      contentType: 'text/markdown',
    })

    const media = new MatrixMedia({
      dir,
      api,
      sessionExists: id => id === 'sess-1',
    })
    await media.start()

    const imgContent = await media.projectMessageContent(
      'sess-1',
      '!room:im.vongcloud.com',
      '$ev_img',
      { msgtype: 'm.image', body: 'arch.png', url: 'mxc://im.vongcloud.com/img1' },
      { autoDownloadImages: true },
    )
    expect(imgContent.type).toBe('image')
    expect(imgContent.status).toBe('ready')
    expect(imgContent.media?.[0]?.mime_type).toBe('image/png')
    expect(fs.existsSync(imgContent.media_url!)).toBe(true)

    const fetchedImg = await media.fetchImage({
      session_id: 'sess-1',
      platform_message_id: '$ev_img',
      quality: 'hd',
    })
    expect(fetchedImg.status).toBe('ready')

    const fileContent = await media.projectMessageContent(
      'sess-1',
      '!room:im.vongcloud.com',
      '$ev_file',
      { msgtype: 'm.file', body: 'design.md', url: 'mxc://im.vongcloud.com/doc1' },
      { autoDownloadImages: true },
    )
    expect(fileContent.type).toBe('file')
    expect(fileContent.status).toBe('not_fetched')

    const fetchedDoc = await media.fetchMedia(fileContent.handle!)
    expect(fetchedDoc.status).toBe('ready')
    if (fetchedDoc.status === 'ready') {
      expect(fs.readFileSync(fetchedDoc.file_path, 'utf8')).toContain('# Spec')
    }
    media.stop()
  })

  it('rejects non-existent or oversized outbound files per protocol', async () => {
    const dir = makeTempDir()
    const api = new MockMatrixApi()
    const media = new MatrixMedia({ dir, api, sessionExists: () => true })
    await media.start()

    await expect(media.prepareOutboundFile(path.join(dir, 'missing.txt'))).rejects.toMatchObject({
      code: 'CHANNEL_FILE_NOT_FOUND',
    })

    const bigFile = path.join(dir, 'huge.bin')
    const fd = fs.openSync(bigFile, 'w')
    fs.ftruncateSync(fd, MAX_FILE_BYTES + 10)
    fs.closeSync(fd)

    await expect(media.prepareOutboundFile(bigFile)).rejects.toMatchObject({
      code: 'CHANNEL_FILE_TOO_LARGE',
    })
    media.stop()
  })

  it('falls back from Matrix v1 authenticated media to legacy v3 endpoint on HTTP 404', async () => {
    const requestedUrls: string[] = []
    const client = new MatrixClient({
      homeserverUrl: 'https://im.vongcloud.com',
      asToken: 'tok',
      botUserId: '@crabot-dev:im.vongcloud.com',
      fetchImpl: (async (url: string | URL | Request) => {
        const s = String(url)
        requestedUrls.push(s)
        if (s.includes('/_matrix/client/v1/media/download/')) {
          return new Response(JSON.stringify({ errcode: 'M_UNRECOGNIZED', error: 'not found' }), { status: 404 })
        }
        return new Response(VALID_PNG, { status: 200, headers: { 'Content-Type': 'image/png' } })
      }) as typeof globalThis.fetch,
    })

    const res = await client.downloadMedia('mxc://im.vongcloud.com/abc', 1024 * 1024)
    expect(res.bytes.equals(VALID_PNG)).toBe(true)
    expect(requestedUrls[0]).toContain('/_matrix/client/v1/media/download/im.vongcloud.com/abc')
    expect(requestedUrls[1]).toContain('/_matrix/media/v3/download/im.vongcloud.com/abc')
  })

  it('sends inhibit_login: true on MAS-enabled appservice registration and ignores M_USER_IN_USE', async () => {
    let sentBody: Record<string, unknown> | undefined
    const client = new MatrixClient({
      homeserverUrl: 'https://im.vongcloud.com',
      asToken: 'tok',
      botUserId: '@crabot-dev:im.vongcloud.com',
      fetchImpl: (async (_url: string | URL | Request, init?: RequestInit) => {
        sentBody = JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>
        return new Response(JSON.stringify({ errcode: 'M_USER_IN_USE', error: 'User ID already taken.' }), {
          status: 400,
        })
      }) as typeof globalThis.fetch,
    })

    await expect(client.registerAppserviceUser('crabot-dev')).resolves.toBeUndefined()
    expect(sentBody).toEqual({
      type: 'm.login.application_service',
      username: 'crabot-dev',
      inhibit_login: true,
    })
  })

  it('uses Bearer auth without ?user_id= and skips appservice register in per-bot accessToken mode', async () => {
    const requests: Array<{ url: string; auth: string | null }> = []
    const client = new MatrixClient({
      homeserverUrl: 'https://im.vongcloud.com',
      accessToken: 'mpt_bot_only_token',
      botUserId: '@bot-alice-123456:im.vongcloud.com',
      fetchImpl: (async (url: string | URL | Request, init?: RequestInit) => {
        const s = String(url)
        requests.push({ url: s, auth: new Headers(init?.headers).get('Authorization') })
        if (s.includes('/account/whoami')) {
          return new Response(JSON.stringify({ user_id: '@bot-alice-123456:im.vongcloud.com' }), { status: 200 })
        }
        if (s.includes('/sync')) {
          return new Response(JSON.stringify({ next_batch: 'b1' }), { status: 200 })
        }
        if (s.includes('/_matrix/media/v3/upload')) {
          return new Response(JSON.stringify({ content_uri: 'mxc://im.vongcloud.com/up1' }), { status: 200 })
        }
        return new Response(VALID_PNG, { status: 200, headers: { 'Content-Type': 'image/png' } })
      }) as typeof globalThis.fetch,
    })

    await client.registerAppserviceUser('bot-alice-123456')
    expect(requests).toHaveLength(0)

    expect((await client.whoami()).user_id).toBe('@bot-alice-123456:im.vongcloud.com')
    expect((await client.sync(undefined, 0)).next_batch).toBe('b1')
    expect((await client.uploadMedia(VALID_PNG, 'image/png', 'a.png')).content_uri).toBe('mxc://im.vongcloud.com/up1')
    expect((await client.downloadMedia('mxc://im.vongcloud.com/up1', 1024 * 1024)).bytes.equals(VALID_PNG)).toBe(true)

    for (const req of requests) {
      expect(req.auth).toBe('Bearer mpt_bot_only_token')
      expect(req.url).not.toContain('user_id=')
    }
  })
})
