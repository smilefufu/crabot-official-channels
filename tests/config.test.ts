import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { ConfigStore } from '../src/config.js'

const tempDirs: string[] = []
function makeTempDir() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'matrix-cfg-'))
  tempDirs.push(dir)
  return dir
}

afterEach(() => {
  while (tempDirs.length > 0) {
    fs.rmSync(tempDirs.pop()!, { recursive: true, force: true })
  }
})

const BASE_ENV = {
  MATRIX_HOMESERVER_URL: 'https://im.vongcloud.com/',
  MATRIX_AS_TOKEN: 'secret-as-token-123',
  MATRIX_BOT_USER_ID: '@crabot-dev:im.vongcloud.com',
}

describe('ConfigStore', () => {
  it('bootstraps from env, strips trailing slashes, and masks sensitive secrets', () => {
    const dir = makeTempDir()
    const store = new ConfigStore(dir, {
      ...BASE_ENV,
      MATRIX_OUTLINE_URL: 'https://docs.vongcloud.com/',
      MATRIX_OUTLINE_API_KEY: 'ol-secret',
    })

    expect(store.value.credentials.homeserver_url).toBe('https://im.vongcloud.com')
    expect(store.value.credentials.display_name).toBe('Crabot')
    expect(store.value.group.only_respond_to_mentions).toBe(true)
    expect(store.value.group.auto_join_invites).toBe(true)

    const pub = store.public()
    expect(pub.credentials.as_token).toBe('***')
    expect(pub.outline.api_key).toBe('***')
    expect(pub.crab_platform_user_id).toBe('@crabot-dev:im.vongcloud.com')
  })

  it('rejects missing required credentials or invalid formats', () => {
    expect(() => new ConfigStore(makeTempDir(), {})).toThrowError(/必填项/)
    expect(() =>
      new ConfigStore(makeTempDir(), {
        ...BASE_ENV,
        MATRIX_HOMESERVER_URL: 'ftp://im.vongcloud.com',
      }),
    ).toThrowError(/http\/https/)
    expect(() =>
      new ConfigStore(makeTempDir(), {
        ...BASE_ENV,
        MATRIX_BOT_USER_ID: 'not-a-matrix-id',
      }),
    ).toThrowError(/@localpart:server/)
  })

  it('parses string "false" accurately and preserves runtime saves across restart when bootstrap env is unchanged', () => {
    const dir = makeTempDir()
    const s1 = new ConfigStore(dir, BASE_ENV)
    const res = s1.update({ group: { only_respond_to_mentions: 'false' } })
    expect(res.requires_restart).toBe(false)
    expect(res.config.group.only_respond_to_mentions).toBe(false)

    // Restart with identical bootstrap env: saved runtime false must survive.
    const s2 = new ConfigStore(dir, BASE_ENV)
    expect(s2.value.group.only_respond_to_mentions).toBe(false)
  })

  it('keeps stored secrets when receiving "***" and reports requires_restart only on credential changes', () => {
    const dir = makeTempDir()
    const store = new ConfigStore(dir, {
      ...BASE_ENV,
      MATRIX_OUTLINE_API_KEY: 'ol-real',
    })

    const hotRes = store.update({
      credentials: { as_token: '***' },
      rendering: { kroki_url: 'http://127.0.0.1:18007/' },
      outline: { api_key: '***' },
    })
    expect(hotRes.requires_restart).toBe(false)
    expect(store.value.credentials.as_token).toBe('secret-as-token-123')
    expect(store.value.outline.api_key).toBe('ol-real')
    expect(store.value.rendering.kroki_url).toBe('http://127.0.0.1:18007')

    const coldRes = store.update({ credentials: { as_token: 'new-as-token' } })
    expect(coldRes.requires_restart).toBe(true)
    expect(store.value.credentials.as_token).toBe('new-as-token')
  })

  it('supports isolated per-bot MATRIX_ACCESS_TOKEN without as_token and forbids clearing both tokens', () => {
    const dir = makeTempDir()
    const store = new ConfigStore(dir, {
      MATRIX_HOMESERVER_URL: 'https://im.vongcloud.com',
      MATRIX_ACCESS_TOKEN: 'mpt_personal_bot_secret',
      MATRIX_BOT_USER_ID: '@bot-alice-abc123:im.vongcloud.com',
    })

    expect(store.value.credentials.access_token).toBe('mpt_personal_bot_secret')
    expect(store.value.credentials.as_token).toBe('')
    expect(store.public().credentials.access_token).toBe('***')
    expect(store.public().credentials.as_token).toBe('')

    const maskedKeep = store.update({ credentials: { access_token: '***' } })
    expect(maskedKeep.requires_restart).toBe(false)
    expect(store.value.credentials.access_token).toBe('mpt_personal_bot_secret')

    expect(() => store.update({ credentials: { access_token: '' } })).toThrowError(/不能同时为空/)
  })

  it('rejects invalid types without mutating live config', () => {
    const dir = makeTempDir()
    const store = new ConfigStore(dir, BASE_ENV)
    expect(() => store.update({ cache: { max_days: -5 } })).toThrowError(/正整数/)
    expect(() => store.update({ unknown_key: true })).toThrowError(/未知配置字段/)
    expect(store.value.cache.max_days).toBe(30)
  })
})
