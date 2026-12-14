import path from 'node:path'
import { MatrixChannel, type MatrixChannelDeps, type MatrixChannelInit } from './matrix-channel.js'
import type { ChannelPluginContext } from './protocol.js'

export const name = 'crabot-channel-matrix'
export const inject = ['crabotChannels']

export function createConfig(env: NodeJS.ProcessEnv = process.env): MatrixChannelInit & {
  module_type: 'channel'
  version: string
  protocol_version: string
  runtime_bearer?: string
} {
  const id = env.CRABOT_MODULE_ID ?? env.Crabot_MODULE_ID
  const port = Number(env.CRABOT_PORT ?? env.Crabot_PORT)
  if (!id || !Number.isInteger(port) || port < 1) {
    throw new Error('Managed channel identity is required (CRABOT_MODULE_ID & CRABOT_PORT)')
  }
  const bearer = env.CRABOT_RUNTIME_BEARER ?? env.Crabot_RUNTIME_BEARER
  return {
    module_id: id,
    module_type: 'channel' as const,
    version: '0.1.1',
    protocol_version: '0.2.0',
    port,
    data_dir: env.DATA_DIR ?? path.join(process.cwd(), 'data'),
    env: { ...env },
    ...(bearer ? { runtime_bearer: bearer } : {}),
  }
}

export async function mountMatrixChannel(
  ctx: ChannelPluginContext,
  config: MatrixChannelInit,
  deps?: MatrixChannelDeps,
): Promise<void> {
  const id = config.module_id
  if (ctx.crabotChannels.has(id)) {
    throw new Error(`Duplicate channel: ${id}`)
  }
  const channel = new MatrixChannel(config, {
    ...deps,
    publishEvent:
      deps?.publishEvent ??
      (event => {
        const cloned = structuredClone(event)
        if (typeof ctx.parallel === 'function') {
          return ctx.parallel('crabot/channel-event', cloned)
        }
        return ctx.emit?.('crabot/channel-event', cloned) as Promise<void> | void
      }),
  })
  const service = channel.channelService()
  await ctx.effect(async () => {
    try {
      await service.start()
      if (ctx.crabotChannels.has(id)) {
        throw new Error(`Duplicate channel: ${id}`)
      }
      ctx.crabotChannels.set(id, service)
    } catch (error) {
      await service.stop()
      throw error
    }
    return async () => {
      if (ctx.crabotChannels.get(id) === service) {
        ctx.crabotChannels.delete(id)
      }
      await service.stop()
    }
  })
}

export async function apply(ctx: ChannelPluginContext, config: ReturnType<typeof createConfig>): Promise<void> {
  return mountMatrixChannel(ctx, config)
}
