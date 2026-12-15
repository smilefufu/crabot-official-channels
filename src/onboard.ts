import { randomBytes, randomUUID, timingSafeEqual } from 'node:crypto'
import http from 'node:http'
import { URL } from 'node:url'
import { extractLocalpart } from './matrix-client.js'

export type OnboarderEvent =
  | { type: 'pending' }
  | { type: 'slow_down' }
  | { type: 'success' }
  | { type: 'error'; code: string; message?: string }

export interface OnboarderBeginResult {
  session_id: string
  ui_mode: 'qrcode' | 'redirect' | 'pending' | 'challenge_code'
  verification_uri?: string
  interval?: number
  expires_at?: number
  display?: { title?: string; description?: string }
}

export interface OnboarderFinishResult {
  env: Record<string, string>
  suggested_name?: string
  authorized_identity?: { platform_user_id: string; platform_display_name?: string }
  scope_grant_url?: string
}

export interface Onboarder {
  begin(params?: Record<string, unknown>): Promise<OnboarderBeginResult>
  poll(sessionId: string): AsyncIterable<OnboarderEvent>
  finish(sessionId: string, params?: Record<string, unknown>): Promise<OnboarderFinishResult>
  cancel(sessionId: string): void
  startGc?(): void
  stopGc?(): void
  dispose?(): Promise<void>
}

interface RemoteCredentials {
  homeserver_url: string
  access_token: string
  bot_user_id: string
  display_name?: string
  kroki_url?: string
}

interface RemoteOwner {
  username?: string
  platform_user_id: string
  platform_display_name?: string
}

interface LocalSession {
  sessionId: string
  displayName: string
  expiresAt: number
  status: 'awaiting_url' | 'polling' | 'approved' | 'denied' | 'expired'
  cancelled: boolean
  nonce: string
  loopbackServer?: http.Server
  wakePoll?: () => void
  homeserverUrl?: string
  remoteSessionId?: string
  pollSecret?: string
  credentials?: RemoteCredentials
  owner?: RemoteOwner
}

export interface MatrixSsoOnboarderOptions {
  fetchImpl?: typeof globalThis.fetch
  pollIntervalMs?: number
  defaultHomeserverUrl?: string
}

const SESSION_TTL_MS = 10 * 60 * 1000
const DEFAULT_POLL_INTERVAL_MS = 2000
const MAX_LOOPBACK_FORM_BYTES = 16 * 1024
const MATRIX_USER_ID_RE = /^@[^:\s]+:[^:\s]+$/

function normalizeHttpUrl(raw: unknown): string | undefined {
  if (typeof raw !== 'string') return undefined
  const trimmed = raw.trim().replace(/\/+$/, '')
  if (!trimmed) return undefined
  try {
    const parsed = new URL(trimmed)
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return undefined
    return parsed.origin
  } catch {
    return undefined
  }
}

function escapeHtml(value: string): string {
  return value
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&#39;')
}

function safeEqual(a: string, b: string): boolean {
  const ab = Buffer.from(a, 'utf8')
  const bb = Buffer.from(b, 'utf8')
  if (ab.length !== bb.length) return false
  return timingSafeEqual(ab, bb)
}

function renderLoopbackFormHtml(options: {
  sessionId: string
  nonce: string
  displayName: string
  initialUrl?: string
  error?: string
}): string {
  const errBlock = options.error
    ? `<div class="err">${escapeHtml(options.error)}</div>`
    : ''
  const initialVal = escapeHtml(options.initialUrl ?? '')
  return `<!DOCTYPE html>
<html lang="zh-CN">
<head>
<meta charset="utf-8" />
<meta name="viewport" content="width=device-width, initial-scale=1" />
<title>连接企业 Matrix · Crabot</title>
<style>
  :root { color-scheme: dark; --bg: #0f1115; --card: #171a21; --border: #2a2f3a; --text: #e6ebf2; --muted: #98a2b3; --accent: #f5c27b; }
  * { box-sizing: border-box; }
  body { margin: 0; padding: 2.5rem 1rem; background: var(--bg); color: var(--text); font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", "PingFang SC", sans-serif; }
  .card { max-width: 480px; margin: 0 auto; background: var(--card); border: 1px solid var(--border); border-radius: 12px; padding: 1.5rem 1.75rem; }
  h1 { margin: 0 0 0.45rem; font-size: 1.3rem; }
  p { margin: 0 0 1.2rem; color: var(--muted); font-size: 0.9rem; line-height: 1.55; }
  label { display: block; font-size: 0.86rem; font-weight: 600; margin: 0.85rem 0 0.35rem; }
  input[type="url"], input[type="text"] { width: 100%; padding: 0.65rem 0.8rem; border-radius: 8px; border: 1px solid var(--border); background: #0d1016; color: var(--text); font-size: 0.95rem; }
  button { margin-top: 1.25rem; width: 100%; padding: 0.72rem 1rem; border: 0; border-radius: 8px; background: var(--accent); color: #111317; font-size: 0.95rem; font-weight: 700; cursor: pointer; }
  .err { margin-bottom: 1rem; padding: 0.65rem 0.8rem; border-radius: 8px; background: rgba(239,68,68,0.14); border: 1px solid rgba(239,68,68,0.45); color: #fecaca; font-size: 0.85rem; }
</style>
</head>
<body>
<div class="card">
  <h1>一键连接企业 Matrix</h1>
  <p>填写贵司 Matrix 服务器地址后，将跳转至企业 SSO 登录并自动创建专属 Crabot 机器人，无需手工填写 Token。</p>
  ${errBlock}
  <form id="hsForm" method="POST" action="/start">
    <input type="hidden" name="session" value="${escapeHtml(options.sessionId)}" />
    <input type="hidden" name="nonce" value="${escapeHtml(options.nonce)}" />
    <label for="hsUrl">企业 Matrix 服务器地址 *</label>
    <input id="hsUrl" name="homeserver_url" type="url" required placeholder="https://im.vongcloud.com" value="${initialVal}" />
    <label for="botName">机器人显示昵称</label>
    <input id="botName" name="display_name" type="text" maxlength="48" value="${escapeHtml(options.displayName)}" />
    <button type="submit">下一步：前往企业 SSO 登录 →</button>
  </form>
</div>
<script>
  try {
    const key = 'crabot_matrix_homeserver_url';
    const inp = document.getElementById('hsUrl');
    if (inp && !inp.value) {
      const saved = localStorage.getItem(key);
      if (saved) inp.value = saved;
    }
    document.getElementById('hsForm').addEventListener('submit', function() {
      if (inp && inp.value) localStorage.setItem(key, inp.value.trim());
    });
  } catch (e) {}
</script>
</body>
</html>`
}

export class MatrixSsoOnboarder implements Onboarder {
  private readonly sessions = new Map<string, LocalSession>()
  private readonly fetchImpl: typeof globalThis.fetch
  private readonly pollIntervalMs: number
  private readonly defaultHomeserverUrl?: string
  private gcTimer: ReturnType<typeof setInterval> | null = null

  constructor(options: MatrixSsoOnboarderOptions = {}) {
    this.fetchImpl = options.fetchImpl ?? globalThis.fetch
    this.pollIntervalMs = options.pollIntervalMs ?? DEFAULT_POLL_INTERVAL_MS
    this.defaultHomeserverUrl = normalizeHttpUrl(options.defaultHomeserverUrl ?? process.env.MATRIX_ONBOARD_HOMESERVER_URL)
  }

  private async createRemoteSession(
    homeserverUrl: string,
    displayName: string,
  ): Promise<{ session_id: string; poll_secret: string; authorize_url: string; expires_at: number }> {
    const res = await this.fetchImpl(`${homeserverUrl}/_crabot/onboard/sessions`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
      body: JSON.stringify({ display_name: displayName }),
      signal: AbortSignal.timeout(15_000),
    })
    if (!res.ok) {
      const text = await res.text().catch(() => '')
      throw new Error(`企业授权服务响应 HTTP ${res.status}${text ? `: ${text}` : ''}`)
    }
    const payload = (await res.json()) as {
      session_id?: string
      poll_secret?: string
      authorize_url?: string
      expires_at?: number
    }
    if (!payload.session_id || !payload.poll_secret || !payload.authorize_url) {
      throw new Error('企业授权服务未返回完整会话字段')
    }
    return {
      session_id: payload.session_id,
      poll_secret: payload.poll_secret,
      authorize_url: payload.authorize_url,
      expires_at: typeof payload.expires_at === 'number' ? payload.expires_at : Date.now() + SESSION_TTL_MS,
    }
  }

  private closeLoopback(session: LocalSession): void {
    const server = session.loopbackServer
    if (!server) return
    session.loopbackServer = undefined
    try {
      server.close()
      server.closeIdleConnections?.()
    } catch {
      /* ignore */
    }
  }

  private async startLoopbackChooser(session: LocalSession): Promise<string> {
    const server = http.createServer(async (req, res) => {
      const reqUrl = new URL(req.url ?? '/', 'http://127.0.0.1')
      const respondHtml = (status: number, body: string) => {
        res.writeHead(status, {
          'Content-Type': 'text/html; charset=utf-8',
          'Cache-Control': 'no-store',
        })
        res.end(body)
      }

      if (req.method === 'GET' && reqUrl.pathname === '/start') {
        const sid = reqUrl.searchParams.get('session') ?? ''
        const nonce = reqUrl.searchParams.get('nonce') ?? ''
        if (!safeEqual(sid, session.sessionId) || !safeEqual(nonce, session.nonce) || session.cancelled) {
          respondHtml(403, '<h1>无效或已过期的本地引导链接</h1>')
          return
        }
        respondHtml(
          200,
          renderLoopbackFormHtml({
            sessionId: session.sessionId,
            nonce: session.nonce,
            displayName: session.displayName,
            initialUrl: this.defaultHomeserverUrl,
          }),
        )
        return
      }

      if (req.method === 'POST' && reqUrl.pathname === '/start') {
        const chunks: Buffer[] = []
        let total = 0
        for await (const chunk of req) {
          const buf = Buffer.from(chunk)
          total += buf.length
          if (total > MAX_LOOPBACK_FORM_BYTES) {
            respondHtml(413, '<h1>请求体积过大</h1>')
            return
          }
          chunks.push(buf)
        }
        const form = new URLSearchParams(Buffer.concat(chunks).toString('utf8'))
        const sid = form.get('session') ?? ''
        const nonce = form.get('nonce') ?? ''
        if (!safeEqual(sid, session.sessionId) || !safeEqual(nonce, session.nonce) || session.cancelled) {
          respondHtml(403, '<h1>无效或已过期的表单请求</h1>')
          return
        }
        const rawUrl = form.get('homeserver_url') ?? ''
        const normalizedUrl = normalizeHttpUrl(rawUrl)
        const requestedName = (form.get('display_name') ?? '').trim().slice(0, 48) || session.displayName
        if (!normalizedUrl) {
          respondHtml(
            400,
            renderLoopbackFormHtml({
              sessionId: session.sessionId,
              nonce: session.nonce,
              displayName: requestedName,
              initialUrl: rawUrl,
              error: '请输入有效的 http:// 或 https:// 服务器地址，例如 https://im.vongcloud.com',
            }),
          )
          return
        }

        try {
          const remote = await this.createRemoteSession(normalizedUrl, requestedName)
          session.homeserverUrl = normalizedUrl
          session.displayName = requestedName
          session.remoteSessionId = remote.session_id
          session.pollSecret = remote.poll_secret
          session.expiresAt = remote.expires_at
          session.status = 'polling'
          session.wakePoll?.()
          res.writeHead(302, {
            Location: remote.authorize_url,
            'Cache-Control': 'no-store',
          })
          res.end()
          res.on('finish', () => {
            this.closeLoopback(session)
          })
        } catch (error) {
          respondHtml(
            502,
            renderLoopbackFormHtml({
              sessionId: session.sessionId,
              nonce: session.nonce,
              displayName: requestedName,
              initialUrl: rawUrl,
              error: `无法连接该服务器：${error instanceof Error ? error.message : String(error)}`,
            }),
          )
        }
        return
      }

      res.writeHead(404)
      res.end('Not found')
    })

    await new Promise<void>((resolve, reject) => {
      server.once('error', reject)
      server.listen(0, '127.0.0.1', () => resolve())
    })
    server.unref()
    session.loopbackServer = server
    const addr = server.address() as { port: number }
    return `http://127.0.0.1:${addr.port}/start?session=${encodeURIComponent(session.sessionId)}&nonce=${encodeURIComponent(session.nonce)}`
  }

  async begin(params?: Record<string, unknown>): Promise<OnboarderBeginResult> {
    const displayName =
      typeof params?.display_name === 'string' && params.display_name.trim()
        ? params.display_name.trim().slice(0, 48)
        : 'Crabot'
    const rawHomeserver = params?.homeserver_url
    if (typeof rawHomeserver === 'string' && rawHomeserver.trim().length > 0 && !normalizeHttpUrl(rawHomeserver)) {
      throw new Error('请输入有效的 http:// 或 https:// 企业 Matrix 地址，例如 https://im.vongcloud.com')
    }
    const directUrl = normalizeHttpUrl(rawHomeserver ?? this.defaultHomeserverUrl)
    const sessionId = randomUUID()
    const nonce = randomBytes(16).toString('hex')

    if (directUrl) {
      const remote = await this.createRemoteSession(directUrl, displayName)
      this.sessions.set(sessionId, {
        sessionId,
        displayName,
        expiresAt: remote.expires_at,
        status: 'polling',
        cancelled: false,
        nonce,
        homeserverUrl: directUrl,
        remoteSessionId: remote.session_id,
        pollSecret: remote.poll_secret,
      })
      return {
        session_id: sessionId,
        ui_mode: 'redirect',
        verification_uri: remote.authorize_url,
        interval: Math.max(1, Math.round(this.pollIntervalMs / 1000)),
        expires_at: remote.expires_at,
        display: {
          title: '企业 SSO 授权',
          description: '请在浏览器登录企业账号并确认创建专属 Crabot 机器人，授权后本页面将自动完成接入。',
        },
      }
    }

    const expiresAt = Date.now() + SESSION_TTL_MS
    const session: LocalSession = {
      sessionId,
      displayName,
      expiresAt,
      status: 'awaiting_url',
      cancelled: false,
      nonce,
    }
    this.sessions.set(sessionId, session)
    const startUri = await this.startLoopbackChooser(session)
    return {
      session_id: sessionId,
      ui_mode: 'redirect',
      verification_uri: startUri,
      interval: Math.max(1, Math.round(this.pollIntervalMs / 1000)),
      expires_at: expiresAt,
      display: {
        title: '输入企业 IM 地址并 SSO 授权',
        description: '请在打开的标签页输入企业 Matrix 服务器地址（如 https://im.vongcloud.com），随后跳转企业 SSO 确认即可完成接入。',
      },
    }
  }

  private async waitInterval(session: LocalSession): Promise<void> {
    if (session.cancelled) return
    await new Promise<void>(resolve => {
      const done = () => {
        if (session.wakePoll === done) session.wakePoll = undefined
        clearTimeout(timer)
        resolve()
      }
      const timer = setTimeout(done, this.pollIntervalMs)
      if (typeof timer.unref === 'function') timer.unref()
      session.wakePoll = done
    })
  }

  async *poll(sessionId: string): AsyncIterable<OnboarderEvent> {
    const session = this.sessions.get(sessionId)
    if (!session) {
      yield { type: 'error', code: 'session_not_found', message: '授权会话不存在' }
      return
    }

    while (!session.cancelled) {
      if (Date.now() >= session.expiresAt) {
        session.status = 'expired'
        this.closeLoopback(session)
        yield { type: 'error', code: 'expired_token', message: '授权会话已过期，请重新开始' }
        return
      }

      if (!session.remoteSessionId || !session.homeserverUrl || !session.pollSecret) {
        yield { type: 'pending' }
        await this.waitInterval(session)
        continue
      }

      try {
        const res = await this.fetchImpl(
          `${session.homeserverUrl}/_crabot/onboard/sessions/${encodeURIComponent(session.remoteSessionId)}`,
          {
            method: 'GET',
            headers: {
              Authorization: `Bearer ${session.pollSecret}`,
              Accept: 'application/json',
            },
            signal: AbortSignal.timeout(10_000),
          },
        )
        if (!res.ok) {
          yield { type: 'pending' }
          await this.waitInterval(session)
          continue
        }
        const payload = (await res.json()) as {
          status?: string
          credentials?: RemoteCredentials
          owner?: RemoteOwner
        }
        if (payload.status === 'approved' && payload.credentials && payload.owner) {
          session.credentials = payload.credentials
          session.owner = payload.owner
          session.status = 'approved'
          this.closeLoopback(session)
          void this.fetchImpl(
            `${session.homeserverUrl}/_crabot/onboard/sessions/${encodeURIComponent(session.remoteSessionId)}/ack`,
            {
              method: 'POST',
              headers: { Authorization: `Bearer ${session.pollSecret}` },
              signal: AbortSignal.timeout(5_000),
            },
          ).catch(() => {})
          yield { type: 'success' }
          return
        }
        if (payload.status === 'denied') {
          session.status = 'denied'
          this.closeLoopback(session)
          yield { type: 'error', code: 'access_denied', message: '用户取消了授权' }
          return
        }
        if (payload.status === 'expired') {
          session.status = 'expired'
          this.closeLoopback(session)
          yield { type: 'error', code: 'expired_token', message: '授权会话已过期，请重新开始' }
          return
        }
      } catch {
        // Transient network error while browser switches tabs: keep polling until expiry.
      }

      yield { type: 'pending' }
      await this.waitInterval(session)
    }
  }

  async finish(sessionId: string): Promise<OnboarderFinishResult> {
    const session = this.sessions.get(sessionId)
    if (!session || Date.now() >= session.expiresAt) {
      throw new Error('Matrix 授权会话不存在或已过期')
    }
    if (session.status !== 'approved' || !session.credentials || !session.owner) {
      throw new Error('Matrix 授权尚未完成')
    }
    const creds = session.credentials
    const owner = session.owner
    const localpart = extractLocalpart(creds.bot_user_id)
    const suggested = `matrix-${localpart}`.replace(/[^A-Za-z0-9-]/g, '-').slice(0, 50)
    const rawOwnerId = typeof owner.platform_user_id === 'string' ? owner.platform_user_id.trim() : ''
    const rawOwnerName = typeof owner.platform_display_name === 'string' ? owner.platform_display_name.trim() : ''
    const authorizedIdentity = MATRIX_USER_ID_RE.test(rawOwnerId)
      ? {
          platform_user_id: rawOwnerId,
          ...(rawOwnerName ? { platform_display_name: rawOwnerName } : {}),
        }
      : undefined
    return {
      env: {
        MATRIX_HOMESERVER_URL: creds.homeserver_url,
        MATRIX_ACCESS_TOKEN: creds.access_token,
        MATRIX_BOT_USER_ID: creds.bot_user_id,
        MATRIX_BOT_DISPLAY_NAME: creds.display_name || session.displayName,
        ...(creds.kroki_url ? { MATRIX_KROKI_URL: creds.kroki_url } : {}),
      },
      suggested_name: suggested,
      ...(authorizedIdentity ? { authorized_identity: authorizedIdentity } : {}),
    }
  }

  cancel(sessionId: string): void {
    const session = this.sessions.get(sessionId)
    if (!session) return
    session.cancelled = true
    session.wakePoll?.()
    this.closeLoopback(session)
    this.sessions.delete(sessionId)
  }

  startGc(): void {
    if (this.gcTimer) return
    this.gcTimer = setInterval(() => {
      const now = Date.now()
      for (const [sid, session] of this.sessions.entries()) {
        if (now >= session.expiresAt) {
          this.cancel(sid)
        }
      }
    }, 60_000)
    if (typeof this.gcTimer.unref === 'function') {
      this.gcTimer.unref()
    }
  }

  stopGc(): void {
    if (!this.gcTimer) return
    clearInterval(this.gcTimer)
    this.gcTimer = null
  }

  async dispose(): Promise<void> {
    this.stopGc()
    for (const sid of [...this.sessions.keys()]) {
      this.cancel(sid)
    }
  }
}

export function createOnboarder(options?: MatrixSsoOnboarderOptions): Onboarder {
  return new MatrixSsoOnboarder(options)
}
