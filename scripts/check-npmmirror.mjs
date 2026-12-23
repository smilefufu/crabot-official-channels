import { execFile } from 'node:child_process'
import path from 'node:path'
import { promisify } from 'node:util'
import { pathToFileURL } from 'node:url'

const run = promisify(execFile)
const NPMJS_REGISTRY = 'https://registry.npmjs.org'
const NPMMIRROR_REGISTRY = 'https://registry.npmmirror.com'
const NPMMIRROR_SYNC = 'https://registry-direct.npmmirror.com'

function hasEnvProxy() {
  return Boolean(
    process.env.HTTPS_PROXY
    || process.env.https_proxy
    || process.env.HTTP_PROXY
    || process.env.http_proxy
    || process.env.ALL_PROXY
    || process.env.all_proxy,
  )
}

async function requestText(url, { method = 'GET' } = {}) {
  if (hasEnvProxy()) {
    const args = ['-sS', '-L', '--max-time', '15', '-X', method]
    if (method === 'HEAD') args.push('-I', '-o', '/dev/null', '-w', '%{http_code}')
    else args.push('-w', '\n%{http_code}')
    args.push(url)
    const { stdout } = await run('curl', args, { maxBuffer: 8 * 1024 * 1024 })
    if (method === 'HEAD') {
      const code = Number(stdout.trim())
      return { ok: code >= 200 && code < 300, status: code, body: '' }
    }
    const idx = stdout.lastIndexOf('\n')
    const code = Number(stdout.slice(idx + 1).trim())
    return { ok: code >= 200 && code < 300, status: code, body: stdout.slice(0, idx) }
  }
  const response = await fetch(url, {
    method,
    headers: { Accept: 'application/json' },
    redirect: 'follow',
    signal: AbortSignal.timeout(15_000),
  })
  const body = method === 'HEAD' ? '' : await response.text()
  return { ok: response.ok, status: response.status, body }
}

export function parsePackageSpec(spec) {
  if (typeof spec !== 'string' || !spec.trim()) {
    throw new Error('Package spec must be <name>@<version>')
  }
  const trimmed = spec.trim()
  const at = trimmed.lastIndexOf('@')
  if (at <= 0 || at === trimmed.length - 1) {
    throw new Error(`Invalid package spec "${spec}", expected <name>@<version>`)
  }
  return { name: trimmed.slice(0, at), version: trimmed.slice(at + 1) }
}

async function fetchVersionDist(registryBase, name, version) {
  const encoded = encodeURIComponent(name)
  const response = await requestText(`${registryBase}/${encoded}`)
  if (!response.ok) return null
  const packument = JSON.parse(response.body)
  const entry = packument?.versions?.[version]
  if (!entry?.dist?.shasum || !entry?.dist?.integrity || !entry?.dist?.tarball) return null
  return {
    name: packument.name,
    version,
    distTags: packument['dist-tags'] ?? {},
    shasum: entry.dist.shasum,
    integrity: entry.dist.integrity,
    tarball: entry.dist.tarball,
  }
}

export async function checkNpmmirrorSync(spec, { sync = false, timeoutSec = 90 } = {}) {
  const { name, version } = parsePackageSpec(spec)
  const upstream = await fetchVersionDist(NPMJS_REGISTRY, name, version)
  if (!upstream) {
    throw new Error(`${name}@${version} is not published on ${NPMJS_REGISTRY}`)
  }

  let syncTriggered = false
  if (sync) {
    const syncRes = await requestText(`${NPMMIRROR_SYNC}/${name}/sync?sync_upstream=true`, { method: 'PUT' })
    if (!syncRes.ok) {
      throw new Error(`npmmirror sync trigger returned HTTP ${syncRes.status}`)
    }
    syncTriggered = true
  }

  const deadline = Date.now() + timeoutSec * 1000
  let mirror
  while (Date.now() <= deadline) {
    const candidate = await fetchVersionDist(NPMMIRROR_REGISTRY, name, version).catch(() => null)
    if (candidate && candidate.shasum === upstream.shasum && candidate.integrity === upstream.integrity) {
      const head = await requestText(candidate.tarball, { method: 'HEAD' }).catch(() => ({ ok: false }))
      if (head.ok) {
        mirror = candidate
        break
      }
    }
    if (Date.now() + 2000 > deadline) break
    await new Promise(resolve => setTimeout(resolve, 2000))
  }

  if (!mirror) {
    throw new Error(
      `${name}@${version} has not synced cleanly to ${NPMMIRROR_REGISTRY} within ${timeoutSec}s (re-run with --sync)`,
    )
  }

  return {
    ok: true,
    package: `${name}@${version}`,
    sync_triggered: syncTriggered,
    shasum: upstream.shasum,
    integrity: upstream.integrity,
    npmjs_tarball: upstream.tarball,
    npmmirror_tarball: mirror.tarball,
  }
}

async function runCli(argv) {
  let spec
  let sync = false
  let timeoutSec = 90
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]
    if (arg === '--') continue
    if (arg === '--sync') sync = true
    else if (arg === '--timeout') {
      const parsed = Number(argv[++i])
      if (!Number.isFinite(parsed) || parsed <= 0) throw new Error('--timeout must be a positive number of seconds')
      timeoutSec = parsed
    } else if (!arg.startsWith('--') && !spec) {
      spec = arg
    } else {
      throw new Error(`Unknown or duplicate argument: ${arg}`)
    }
  }
  if (!spec) throw new Error('Usage: node scripts/check-npmmirror.mjs <pkg>@<version> [--sync] [--timeout <sec>]')
  const result = await checkNpmmirrorSync(spec, { sync, timeoutSec })
  console.log(JSON.stringify(result, null, 2))
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  runCli(process.argv.slice(2)).catch(err => {
    console.error(err instanceof Error ? err.message : String(err))
    process.exitCode = 1
  })
}
