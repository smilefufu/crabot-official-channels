import fs from 'node:fs'
import path from 'node:path'
import { ChannelRpcError } from './protocol.js'

export interface MatrixCredentialsConfig {
  homeserver_url: string
  access_token: string
  as_token: string
  bot_user_id: string
  display_name: string
}

export function activeAuthToken(creds: Pick<MatrixCredentialsConfig, 'access_token' | 'as_token'>): string {
  return creds.access_token || creds.as_token
}

export function authMode(creds: Pick<MatrixCredentialsConfig, 'access_token'>): 'access_token' | 'as_token' {
  return creds.access_token ? 'access_token' : 'as_token'
}

export interface MatrixGroupConfig {
  only_respond_to_mentions: boolean
  auto_join_invites: boolean
}

export interface MatrixCacheConfig {
  max_days: number
  max_messages_per_session: number
}

export interface MatrixRenderingConfig {
  kroki_url: string
}

export interface MatrixOutlineConfig {
  base_url: string
  api_key: string
  collection_id: string
}

export interface MatrixChannelConfig {
  platform: 'matrix'
  credentials: MatrixCredentialsConfig
  group: MatrixGroupConfig
  cache: MatrixCacheConfig
  rendering: MatrixRenderingConfig
  outline: MatrixOutlineConfig
  crab_platform_user_id: string
}

const ENV_FIELD_MAP: Record<string, readonly [keyof Omit<MatrixChannelConfig, 'platform' | 'crab_platform_user_id'>, string]> = {
  MATRIX_HOMESERVER_URL: ['credentials', 'homeserver_url'],
  MATRIX_ACCESS_TOKEN: ['credentials', 'access_token'],
  MATRIX_AS_TOKEN: ['credentials', 'as_token'],
  MATRIX_BOT_USER_ID: ['credentials', 'bot_user_id'],
  MATRIX_BOT_DISPLAY_NAME: ['credentials', 'display_name'],
  MATRIX_ONLY_RESPOND_TO_MENTIONS: ['group', 'only_respond_to_mentions'],
  MATRIX_AUTO_JOIN_INVITES: ['group', 'auto_join_invites'],
  MATRIX_CACHE_MAX_DAYS: ['cache', 'max_days'],
  MATRIX_CACHE_MAX_MESSAGES: ['cache', 'max_messages_per_session'],
  MATRIX_KROKI_URL: ['rendering', 'kroki_url'],
  MATRIX_OUTLINE_URL: ['outline', 'base_url'],
  MATRIX_OUTLINE_API_KEY: ['outline', 'api_key'],
  MATRIX_OUTLINE_COLLECTION_ID: ['outline', 'collection_id'],
}

const MATRIX_USER_ID_RE = /^@[^:\s]+:[^:\s]+$/

function parseHttpUrl(raw: unknown, label: string, allowEmpty: boolean): string {
  if (typeof raw !== 'string') {
    throw new ChannelRpcError('INVALID_PARAMS', `${label} 必须为字符串`)
  }
  const trimmed = raw.trim().replace(/\/+$/, '')
  if (!trimmed) {
    if (allowEmpty) return ''
    throw new ChannelRpcError('INVALID_PARAMS', `${label} 不能为空`)
  }
  let parsed: URL
  try {
    parsed = new URL(trimmed)
  } catch {
    throw new ChannelRpcError('INVALID_PARAMS', `${label} 必须为有效的 http(s) URL`)
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new ChannelRpcError('INVALID_PARAMS', `${label} 仅支持 http/https 协议`)
  }
  return trimmed
}

function parseBool(raw: unknown, label: string): boolean {
  if (raw === true || raw === 'true') return true
  if (raw === false || raw === 'false') return false
  throw new ChannelRpcError('INVALID_PARAMS', `${label} 必须为布尔值`)
}

function parsePositiveInt(raw: unknown, label: string): number {
  const num = typeof raw === 'string' && /^\d+$/.test(raw.trim()) ? Number(raw.trim()) : raw
  if (typeof num !== 'number' || !Number.isSafeInteger(num) || num <= 0) {
    throw new ChannelRpcError('INVALID_PARAMS', `${label} 必须为正整数`)
  }
  return num
}

function atomicWriteJson(filePath: string, data: unknown): void {
  const temp = `${filePath}.tmp-${process.pid}-${Date.now()}`
  try {
    fs.writeFileSync(temp, JSON.stringify(data, null, 2), { encoding: 'utf8', mode: 0o600 })
    fs.renameSync(temp, filePath)
  } finally {
    fs.rmSync(temp, { force: true })
  }
}

export class ConfigStore {
  value: MatrixChannelConfig
  private bootstrap: Record<string, string>
  private readonly file: string

  constructor(dir: string, env: Record<string, string | undefined>) {
    fs.mkdirSync(dir, { recursive: true })
    this.file = path.join(dir, 'config.json')
    this.bootstrap = Object.fromEntries(Object.keys(ENV_FIELD_MAP).map(key => [key, env[key] ?? '']))

    let initial: MatrixChannelConfig = {
      platform: 'matrix',
      credentials: {
        homeserver_url: '',
        access_token: '',
        as_token: '',
        bot_user_id: '',
        display_name: 'Crabot',
      },
      group: {
        only_respond_to_mentions: true,
        auto_join_invites: true,
      },
      cache: {
        max_days: 30,
        max_messages_per_session: 1000,
      },
      rendering: {
        kroki_url: '',
      },
      outline: {
        base_url: '',
        api_key: '',
        collection_id: '',
      },
      crab_platform_user_id: '',
    }

    const saved = fs.existsSync(this.file)
      ? (JSON.parse(fs.readFileSync(this.file, 'utf8')) as { config?: unknown; bootstrap?: Record<string, string> })
      : undefined
    if (saved?.config) {
      initial = this.validate(initial, saved.config, false)
    }

    // Bootstrap env overrides apply only on initial setup or when the env value changed since last save.
    for (const [envKey, [section, field]] of Object.entries(ENV_FIELD_MAP)) {
      const raw = this.bootstrap[envKey]
      if (raw === '' || (saved?.bootstrap && raw === saved.bootstrap[envKey])) continue
      initial = this.validate(initial, { [section]: { [field]: raw } }, false)
    }

    if (
      !initial.credentials.homeserver_url ||
      !initial.credentials.bot_user_id ||
      (!initial.credentials.access_token && !initial.credentials.as_token)
    ) {
      throw new ChannelRpcError(
        'INVALID_PARAMS',
        'MATRIX_HOMESERVER_URL、MATRIX_BOT_USER_ID 以及 MATRIX_ACCESS_TOKEN（或 MATRIX_AS_TOKEN）为必填项',
      )
    }
    initial.crab_platform_user_id = initial.credentials.bot_user_id
    this.value = initial
    this.save(initial)
  }

  private validate(current: MatrixChannelConfig, patch: unknown, requireCreds = true): MatrixChannelConfig {
    if (!patch || typeof patch !== 'object' || Array.isArray(patch)) {
      throw new ChannelRpcError('INVALID_PARAMS', '配置必须为对象')
    }
    const p = patch as Record<string, unknown>
    const allowedTop = ['platform', 'credentials', 'group', 'cache', 'rendering', 'outline', 'crab_platform_user_id']
    for (const key of Object.keys(p)) {
      if (!allowedTop.includes(key)) {
        throw new ChannelRpcError('INVALID_PARAMS', `未知配置字段: ${key}`)
      }
    }
    if (p.platform !== undefined && p.platform !== 'matrix') {
      throw new ChannelRpcError('INVALID_PARAMS', 'platform 不可更改')
    }

    const next = structuredClone(current)

    for (const section of ['credentials', 'group', 'cache', 'rendering', 'outline'] as const) {
      if (p[section] === undefined) continue
      const part = p[section]
      if (!part || typeof part !== 'object' || Array.isArray(part)) {
        throw new ChannelRpcError('INVALID_PARAMS', `配置分组 ${section} 必须为对象`)
      }
      for (const [key, raw] of Object.entries(part)) {
        if (!Object.hasOwn(next[section], key)) {
          throw new ChannelRpcError('INVALID_PARAMS', `未知配置字段: ${section}.${key}`)
        }
        if (section === 'credentials') {
          if (key === 'homeserver_url') {
            next.credentials.homeserver_url = parseHttpUrl(raw, 'homeserver_url', !requireCreds)
          } else if (key === 'access_token' || key === 'as_token') {
            if (raw === '***') continue
            if (typeof raw !== 'string') {
              throw new ChannelRpcError('INVALID_PARAMS', `${key} 必须为字符串`)
            }
            next.credentials[key] = raw.trim()
          } else if (key === 'bot_user_id') {
            if (typeof raw !== 'string' || !MATRIX_USER_ID_RE.test(raw.trim())) {
              throw new ChannelRpcError('INVALID_PARAMS', 'bot_user_id 须符合 @localpart:server 格式')
            }
            next.credentials.bot_user_id = raw.trim()
          } else if (key === 'display_name') {
            if (typeof raw !== 'string') {
              throw new ChannelRpcError('INVALID_PARAMS', 'display_name 必须为字符串')
            }
            next.credentials.display_name = raw.trim() || 'Crabot'
          }
        } else if (section === 'group') {
          next.group[key as keyof MatrixGroupConfig] = parseBool(raw, key)
        } else if (section === 'cache') {
          next.cache[key as keyof MatrixCacheConfig] = parsePositiveInt(raw, key)
        } else if (section === 'rendering') {
          next.rendering.kroki_url = parseHttpUrl(raw, 'kroki_url', true)
        } else if (section === 'outline') {
          if (key === 'base_url') {
            next.outline.base_url = parseHttpUrl(raw, 'outline.base_url', true)
          } else if (key === 'api_key') {
            if (raw === '***') continue
            if (typeof raw !== 'string') {
              throw new ChannelRpcError('INVALID_PARAMS', 'outline.api_key 必须为字符串')
            }
            next.outline.api_key = raw.trim()
          } else if (key === 'collection_id') {
            if (typeof raw !== 'string') {
              throw new ChannelRpcError('INVALID_PARAMS', 'outline.collection_id 必须为字符串')
            }
            next.outline.collection_id = raw.trim()
          }
        }
      }
    }

    if (
      p.crab_platform_user_id !== undefined &&
      p.crab_platform_user_id !== '' &&
      p.crab_platform_user_id !== current.credentials.bot_user_id &&
      p.crab_platform_user_id !== next.credentials.bot_user_id
    ) {
      throw new ChannelRpcError('INVALID_PARAMS', '机器人身份不可与 bot_user_id 不一致')
    }
    if (requireCreds && !next.credentials.access_token && !next.credentials.as_token) {
      throw new ChannelRpcError('INVALID_PARAMS', 'access_token 和 as_token 不能同时为空')
    }
    next.crab_platform_user_id = next.credentials.bot_user_id
    return next
  }

  public(): MatrixChannelConfig {
    const masked = structuredClone(this.value)
    masked.credentials.access_token = masked.credentials.access_token ? '***' : ''
    masked.credentials.as_token = masked.credentials.as_token ? '***' : ''
    masked.outline.api_key = masked.outline.api_key ? '***' : ''
    return masked
  }

  schema(): Record<string, { sensitive?: boolean; hot_reload: boolean; description: string }> {
    return {
      credentials: { sensitive: true, hot_reload: false, description: 'Matrix Appservice 凭据变更后需重启' },
      'group.only_respond_to_mentions': { hot_reload: true, description: '群聊中是否仅响应 @本Bot 或回复本Bot消息' },
      'group.auto_join_invites': { hot_reload: true, description: '收到房间邀请时是否自动加入' },
      'cache.max_days': { hot_reload: true, description: '本地交互缓存保留天数' },
      'cache.max_messages_per_session': { hot_reload: true, description: '单会话本地缓存最大消息条数' },
      'rendering.kroki_url': { hot_reload: true, description: 'Kroki Mermaid 渲染服务地址（留空则发原始代码块）' },
      'outline.base_url': { hot_reload: true, description: 'Outline 知识库地址' },
      'outline.api_key': { sensitive: true, hot_reload: true, description: 'Outline API Token（启用 📝 一键归档）' },
      'outline.collection_id': { hot_reload: true, description: 'Outline 默认目标 Collection ID（可选）' },
    }
  }

  update(patch: unknown): { config: MatrixChannelConfig; requires_restart: boolean } {
    const next = this.validate(this.value, patch, true)
    const requires_restart = JSON.stringify(next.credentials) !== JSON.stringify(this.value.credentials)
    this.save(next)
    this.value = next
    return { config: this.public(), requires_restart }
  }

  private save(config: MatrixChannelConfig): void {
    atomicWriteJson(this.file, { config, bootstrap: this.bootstrap })
  }
}
