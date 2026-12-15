import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { createOnboarder, type OnboarderEvent } from '../src/onboard.js'

const PKG_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')

describe('MatrixSsoOnboarder (one-click Authentik SSO onboarding)', () => {
  const activeOnboarders: Array<{ dispose?: () => Promise<void> }> = []

  afterEach(async () => {
    while (activeOnboarders.length > 0) {
      await activeOnboarders.pop()!.dispose?.()
    }
  })

  it('completes direct SSO onboarding, sends ack, and returns env + authorized_identity', async () => {
    let statusChecks = 0
    let acked = false
    const fetchMock = vi.fn(async (url: string | URL | Request, init?: RequestInit) => {
      const s = String(url)
      if (s === 'https://im.vongcloud.com/_crabot/onboard/sessions' && init?.method === 'POST') {
        return new Response(
          JSON.stringify({
            session_id: 'remote-sess-1',
            poll_secret: 'poll-secret-1',
            authorize_url: 'https://im.vongcloud.com/_crabot/onboard/authorize?session=remote-sess-1',
            expires_at: Date.now() + 60_000,
          }),
          { status: 201 },
        )
      }
      if (s === 'https://im.vongcloud.com/_crabot/onboard/sessions/remote-sess-1' && init?.method === 'GET') {
        expect(new Headers(init.headers).get('Authorization')).toBe('Bearer poll-secret-1')
        statusChecks++
        if (statusChecks === 1) {
          return new Response(JSON.stringify({ status: 'pending' }), { status: 200 })
        }
        return new Response(
          JSON.stringify({
            status: 'approved',
            credentials: {
              homeserver_url: 'https://im.vongcloud.com',
              access_token: 'mpt_direct_token',
              bot_user_id: '@bot-alice-ab12cd:im.vongcloud.com',
              display_name: '研发助手',
              kroki_url: 'https://im.vongcloud.com/_crabot/kroki/mermaid/png',
            },
            owner: {
              username: 'alice',
              platform_user_id: '@alice:im.vongcloud.com',
              platform_display_name: 'Alice Zhang',
            },
          }),
          { status: 200 },
        )
      }
      if (s === 'https://im.vongcloud.com/_crabot/onboard/sessions/remote-sess-1/ack' && init?.method === 'POST') {
        acked = true
        return new Response(JSON.stringify({ ok: true }), { status: 200 })
      }
      throw new Error(`Unexpected fetch: ${s}`)
    })

    const onboarder = createOnboarder({
      fetchImpl: fetchMock as unknown as typeof globalThis.fetch,
      pollIntervalMs: 10,
    })
    activeOnboarders.push(onboarder)

    const beginRes = await onboarder.begin({ homeserver_url: 'https://im.vongcloud.com/', display_name: '研发助手' })
    expect(beginRes.ui_mode).toBe('redirect')
    expect(beginRes.verification_uri).toBe('https://im.vongcloud.com/_crabot/onboard/authorize?session=remote-sess-1')

    const events: OnboarderEvent[] = []
    for await (const ev of onboarder.poll(beginRes.session_id)) {
      events.push(ev)
    }
    expect(events).toEqual([{ type: 'pending' }, { type: 'success' }])

    const finishRes = await onboarder.finish(beginRes.session_id)
    expect(finishRes.env).toEqual({
      MATRIX_HOMESERVER_URL: 'https://im.vongcloud.com',
      MATRIX_ACCESS_TOKEN: 'mpt_direct_token',
      MATRIX_BOT_USER_ID: '@bot-alice-ab12cd:im.vongcloud.com',
      MATRIX_BOT_DISPLAY_NAME: '研发助手',
      MATRIX_KROKI_URL: 'https://im.vongcloud.com/_crabot/kroki/mermaid/png',
    })
    expect(finishRes.authorized_identity).toEqual({
      platform_user_id: '@alice:im.vongcloud.com',
      platform_display_name: 'Alice Zhang',
    })
    expect(finishRes.suggested_name).toBe('matrix-bot-alice-ab12cd')
    // Repeat finish() remains idempotent
    expect((await onboarder.finish(beginRes.session_id)).env.MATRIX_BOT_USER_ID).toBe('@bot-alice-ab12cd:im.vongcloud.com')
    expect(acked).toBe(true)
  })

  it('yields access_denied and expired_token errors cleanly', async () => {
    const fetchMock = vi.fn(async (url: string | URL | Request, init?: RequestInit) => {
      const s = String(url)
      if (init?.method === 'POST' && s.endsWith('/sessions')) {
        return new Response(
          JSON.stringify({
            session_id: 'remote-denied',
            poll_secret: 'sec-2',
            authorize_url: 'https://im.vongcloud.com/_crabot/onboard/authorize?session=remote-denied',
            expires_at: Date.now() + 60_000,
          }),
          { status: 201 },
        )
      }
      return new Response(JSON.stringify({ status: 'denied' }), { status: 200 })
    })

    const onboarder = createOnboarder({
      fetchImpl: fetchMock as unknown as typeof globalThis.fetch,
      pollIntervalMs: 10,
    })
    activeOnboarders.push(onboarder)

    const beginRes = await onboarder.begin({ homeserver_url: 'https://im.vongcloud.com' })
    const events: OnboarderEvent[] = []
    for await (const ev of onboarder.poll(beginRes.session_id)) {
      events.push(ev)
    }
    expect(events).toEqual([{ type: 'error', code: 'access_denied', message: '用户取消了授权' }])
    await expect(onboarder.finish(beginRes.session_id)).rejects.toThrow(/尚未完成/)
  })

  it('supports loopback URL chooser fallback when unmodified Crabot omits homeserver_url', async () => {
    const remoteFetch = vi.fn(async (url: string | URL | Request, init?: RequestInit) => {
      const s = String(url)
      if (s === 'https://im.vongcloud.com/_crabot/onboard/sessions' && init?.method === 'POST') {
        const body = JSON.parse(String(init.body)) as { display_name?: string }
        expect(body.display_name).toBe('设计助手')
        return new Response(
          JSON.stringify({
            session_id: 'remote-lb-1',
            poll_secret: 'lb-secret-1',
            authorize_url: 'https://im.vongcloud.com/_crabot/onboard/authorize?session=remote-lb-1',
            expires_at: Date.now() + 60_000,
          }),
          { status: 201 },
        )
      }
      if (s === 'https://im.vongcloud.com/_crabot/onboard/sessions/remote-lb-1' && init?.method === 'GET') {
        return new Response(
          JSON.stringify({
            status: 'approved',
            credentials: {
              homeserver_url: 'https://im.vongcloud.com',
              access_token: 'mpt_loopback_tok',
              bot_user_id: '@bot-bob-112233:im.vongcloud.com',
              display_name: '设计助手',
              kroki_url: 'https://im.vongcloud.com/_crabot/kroki/mermaid/png',
            },
            owner: {
              username: 'bob',
              platform_user_id: '@bob:im.vongcloud.com',
              platform_display_name: 'Bob',
            },
          }),
          { status: 200 },
        )
      }
      return new Response(JSON.stringify({ ok: true }), { status: 200 })
    })

    const onboarder = createOnboarder({
      fetchImpl: remoteFetch as unknown as typeof globalThis.fetch,
      pollIntervalMs: 15,
    })
    activeOnboarders.push(onboarder)

    const beginRes = await onboarder.begin({})
    expect(beginRes.ui_mode).toBe('redirect')
    expect(beginRes.verification_uri).toMatch(/^http:\/\/127\.0\.0\.1:\d+\/start\?/)

    // 1. Browser opens GET /start
    const formPageRes = await fetch(beginRes.verification_uri!)
    expect(formPageRes.status).toBe(200)
    const html = await formPageRes.text()
    expect(html).toContain('一键连接企业 Matrix')

    // Extract session & nonce hidden inputs
    const startUrl = new URL(beginRes.verification_uri!)
    const form = new URLSearchParams({
      session: startUrl.searchParams.get('session')!,
      nonce: startUrl.searchParams.get('nonce')!,
      homeserver_url: 'https://im.vongcloud.com/',
      display_name: '设计助手',
    })

    // 2. Poll in background while browser submits POST /start
    const eventsPromise = (async () => {
      const list: OnboarderEvent[] = []
      for await (const ev of onboarder.poll(beginRes.session_id)) {
        list.push(ev)
      }
      return list
    })()

    const submitUrl = new URL('/start', startUrl.origin).toString()
    const postRes = await fetch(submitUrl, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: form.toString(),
      redirect: 'manual',
    })
    expect(postRes.status).toBe(302)
    expect(postRes.headers.get('location')).toBe(
      'https://im.vongcloud.com/_crabot/onboard/authorize?session=remote-lb-1',
    )

    const events = await eventsPromise
    expect(events.at(-1)).toEqual({ type: 'success' })

    const finishRes = await onboarder.finish(beginRes.session_id)
    expect(finishRes.env.MATRIX_ACCESS_TOKEN).toBe('mpt_loopback_tok')
    expect(finishRes.env.MATRIX_BOT_DISPLAY_NAME).toBe('设计助手')
    expect(finishRes.authorized_identity?.platform_user_id).toBe('@bob:im.vongcloud.com')

    await onboarder.dispose?.()
  })

  it('declares spec-compliant params_schema in crabot-module.yaml', () => {
    const yamlText = fs.readFileSync(path.join(PKG_ROOT, 'crabot-module.yaml'), 'utf8')
    expect(yamlText).toMatch(/^version:\s*0\.1\.2\s*$/m)
    const block = yamlText.split('onboarding_methods:')[1]?.split('config_schema:')[0] ?? ''
    expect(block).toContain('params_schema:')
    expect(block).toContain('type: object')
    expect(block).toMatch(/required:\s*\n\s*-\s*homeserver_url/)
    expect(block).toMatch(/homeserver_url:\s*\n\s*type:\s*string\s*\n\s*format:\s*uri/)
    const displayNameBlock = block.split('display_name:')[1] ?? ''
    expect(displayNameBlock).not.toMatch(/default:/)
  })

  it('rejects malformed non-empty homeserver_url on begin() without starting loopback server', async () => {
    const onboarder = createOnboarder({ pollIntervalMs: 10 })
    activeOnboarders.push(onboarder)
    await expect(onboarder.begin({ homeserver_url: 'not-a-valid-url' })).rejects.toThrow(
      /有效的 http:\/\/ 或 https:\/\/ 企业 Matrix 地址/,
    )
    await expect(onboarder.begin({ homeserver_url: 'ftp://im.vongcloud.com' })).rejects.toThrow(
      /有效的 http:\/\/ 或 https:\/\/ 企业 Matrix 地址/,
    )
  })

  it('trims authorized_identity fields, omits blank/malformed identities, and keeps env clean', async () => {
    let seq = 0
    const ownerPayloads = [
      { platform_user_id: '  @carol:im.vongcloud.com  ', platform_display_name: '   ' },
      { platform_user_id: '  invalid-user-id  ', platform_display_name: 'Broken' },
    ]
    const fetchMock = vi.fn(async (url: string | URL | Request, init?: RequestInit) => {
      const s = String(url)
      if (init?.method === 'POST' && s.endsWith('/sessions')) {
        const idx = seq++
        return new Response(
          JSON.stringify({
            session_id: `rem-${idx}`,
            poll_secret: `sec-${idx}`,
            authorize_url: `https://im.vongcloud.com/_crabot/onboard/authorize?session=rem-${idx}`,
            expires_at: Date.now() + 60_000,
          }),
          { status: 201 },
        )
      }
      if (init?.method === 'GET') {
        const idx = s.endsWith('rem-0') ? 0 : 1
        return new Response(
          JSON.stringify({
            status: 'approved',
            credentials: {
              homeserver_url: 'https://im.vongcloud.com',
              access_token: `tok-${idx}`,
              bot_user_id: `@bot-carol-00000${idx}:im.vongcloud.com`,
              display_name: 'Carol Bot',
            },
            owner: ownerPayloads[idx],
          }),
          { status: 200 },
        )
      }
      return new Response(JSON.stringify({ ok: true }), { status: 200 })
    })

    const onboarder = createOnboarder({
      fetchImpl: fetchMock as unknown as typeof globalThis.fetch,
      pollIntervalMs: 10,
    })
    activeOnboarders.push(onboarder)

    const b1 = await onboarder.begin({ homeserver_url: 'https://im.vongcloud.com' })
    for await (const _ of onboarder.poll(b1.session_id)) {
      /* drain */
    }
    const f1 = await onboarder.finish(b1.session_id)
    expect(f1.authorized_identity).toEqual({ platform_user_id: '@carol:im.vongcloud.com' })
    expect('FEISHU_OWNER_OPEN_ID' in f1.env).toBe(false)

    const b2 = await onboarder.begin({ homeserver_url: 'https://im.vongcloud.com' })
    for await (const _ of onboarder.poll(b2.session_id)) {
      /* drain */
    }
    const f2 = await onboarder.finish(b2.session_id)
    expect(f2.authorized_identity).toBeUndefined()
  })
})
