import http from 'node:http'
import fs from 'node:fs'
import path from 'node:path'
import { pathToFileURL } from 'node:url'
import { apply, createConfig } from './main.js'
import { ChannelRpcError, generateId, generateTimestamp, type ChannelPluginContext, type ChannelService } from './protocol.js'

function loadDotEnvIfPresent(filePath: string): void {
  if (!fs.existsSync(filePath)) return
  const lines = fs.readFileSync(filePath, 'utf8').split('\n')
  for (const raw of lines) {
    const line = raw.trim()
    if (!line || line.startsWith('#') || !line.includes('=')) continue
    const idx = line.indexOf('=')
    const key = line.slice(0, idx).trim()
    let val = line.slice(idx + 1).trim()
    if ((val.startsWith('"') && val.endsWith('"')) || (val.startsWith("'") && val.endsWith("'"))) {
      val = val.slice(1, -1)
    }
    if (process.env[key] === undefined) {
      process.env[key] = val
    }
  }
}

export async function startStandalone(): Promise<{ stop: () => Promise<void>; port: number }> {
  const envFile = process.env.ENV_FILE || path.join(process.cwd(), '.env')
  loadDotEnvIfPresent(envFile)

  process.env.CRABOT_MODULE_ID = process.env.CRABOT_MODULE_ID ?? 'channel-matrix'
  process.env.CRABOT_PORT = process.env.CRABOT_PORT ?? process.env.STANDALONE_RPC_PORT ?? '18100'
  process.env.DATA_DIR = process.env.DATA_DIR ?? path.join(process.cwd(), 'data')

  const config = createConfig(process.env)
  const cleanups: Array<() => Promise<void>> = []
  const ctx: ChannelPluginContext = {
    crabotChannels: new Map<string, ChannelService>(),
    async effect(cb) {
      cleanups.push(await cb())
    },
    emit(eventName, payload) {
      if (eventName === 'crabot/channel-event') {
        console.log(JSON.stringify(payload))
      }
    },
  }

  await apply(ctx, config)
  const service = ctx.crabotChannels.get(config.module_id)
  if (!service) throw new Error('Matrix channel failed to register')

  const server = http.createServer(async (req, res) => {
    const reqUrl = new URL(req.url ?? '/', 'http://127.0.0.1')
    if (req.method === 'GET' && reqUrl.pathname === '/health') {
      const details = await service.getHealthDetails()
      const status = (await service.getHealthStatus?.(details)) ?? 'healthy'
      res.writeHead(status === 'healthy' ? 200 : 503, { 'Content-Type': 'application/json' })
      res.end(JSON.stringify({ status, details }))
      return
    }
    if (req.method === 'POST' && reqUrl.pathname.startsWith('/rpc/')) {
      const method = reqUrl.pathname.slice('/rpc/'.length)
      const handler = service.methods[method]
      if (!handler) {
        res.writeHead(404, { 'Content-Type': 'application/json' })
        res.end(
          JSON.stringify({
            id: generateId(),
            success: false,
            error: { code: 'METHOD_NOT_FOUND', message: `Unknown method: ${method}` },
            timestamp: generateTimestamp(),
          }),
        )
        return
      }
      const chunks: Buffer[] = []
      for await (const c of req) chunks.push(Buffer.from(c))
      let params: unknown = {}
      if (chunks.length > 0) {
        const body = JSON.parse(Buffer.concat(chunks).toString('utf8')) as { params?: unknown }
        params = body && typeof body === 'object' && 'params' in body ? body.params : body
      }
      try {
        const data = await handler(params)
        res.writeHead(200, { 'Content-Type': 'application/json' })
        res.end(JSON.stringify({ id: generateId(), success: true, data, timestamp: generateTimestamp() }))
      } catch (error) {
        const err = error as ChannelRpcError
        res.writeHead(500, { 'Content-Type': 'application/json' })
        res.end(
          JSON.stringify({
            id: generateId(),
            success: false,
            error: {
              code: err?.code ?? 'INTERNAL_ERROR',
              message: err?.message ?? String(error),
              ...(err?.details ? { details: err.details } : {}),
            },
            timestamp: generateTimestamp(),
          }),
        )
      }
      return
    }
    res.writeHead(404)
    res.end('Not found')
  })

  await new Promise<void>(resolve => server.listen(config.port, '127.0.0.1', resolve))
  const boundPort = (server.address() as { port: number }).port
  console.error(`[standalone] crabot-channel-matrix listening on http://127.0.0.1:${boundPort}`)

  const stop = async () => {
    await new Promise<void>(resolve => server.close(() => resolve()))
    while (cleanups.length > 0) {
      const fn = cleanups.pop()!
      await fn()
    }
  }
  return { stop, port: boundPort }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  startStandalone()
    .then(({ stop }) => {
      const handleSignal = () => {
        stop()
          .then(() => process.exit(0))
          .catch(err => {
            console.error(err)
            process.exit(1)
          })
      }
      process.on('SIGINT', handleSignal)
      process.on('SIGTERM', handleSignal)
    })
    .catch(err => {
      console.error('Failed to start standalone matrix channel:', err)
      process.exit(1)
    })
}
