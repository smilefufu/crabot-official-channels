import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { fileURLToPath, pathToFileURL } from 'node:url'

const run = promisify(execFile)
const repo = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
export const OFFICIAL_PLATFORMS = ['feishu', 'wechat', 'telegram', 'dingtalk', 'slack', 'voice', 'matrix']

async function resolveNpmCli() {
  const candidates = [
    path.join(path.dirname(process.execPath), 'node_modules/npm/bin/npm-cli.js'),
    path.resolve(path.dirname(process.execPath), '../lib/node_modules/npm/bin/npm-cli.js'),
    path.resolve(path.dirname(process.execPath), '../libexec/lib/node_modules/npm/bin/npm-cli.js'),
  ]
  for (const candidate of candidates) {
    try {
      await fs.access(candidate)
      return candidate
    } catch {}
  }
  throw new Error('Current Node runtime is missing npm')
}

function validateDependencies(platform, dependencies) {
  const deps = dependencies && typeof dependencies === 'object' ? dependencies : {}
  if ('crabot-shared' in deps) {
    throw new Error(`${platform}: channel package must not depend on crabot-shared`)
  }
  for (const [name, spec] of Object.entries(deps)) {
    const val = String(spec)
    if (val.startsWith('file:') || val.startsWith('workspace:')) {
      throw new Error(`${platform}: dependency ${name} must not use ${val}`)
    }
  }
  if (platform !== 'matrix') {
    const sdkSpec = deps['@crabot/channel-sdk']
    if (typeof sdkSpec !== 'string' || !sdkSpec.trim()) {
      throw new Error(`${platform}: missing required dependency @crabot/channel-sdk`)
    }
  }
}

/** Pack a single official channel tarball and verify no private or workspace leaks remain. */
export async function pack(platform, destination = path.join(repo, 'artifacts')) {
  if (!OFFICIAL_PLATFORMS.includes(platform)) {
    throw new Error(`Unknown official channel: ${platform}`)
  }
  const source = path.join(repo, 'packages', `crabot-channel-${platform}`)
  const manifest = JSON.parse(await fs.readFile(path.join(source, 'package.json'), 'utf8'))
  validateDependencies(platform, manifest.dependencies)

  if (Array.isArray(manifest.bundleDependencies)) {
    manifest.bundleDependencies = manifest.bundleDependencies.filter(name => name !== 'crabot-shared')
    if (manifest.bundleDependencies.length === 0) delete manifest.bundleDependencies
  }
  manifest.crabot = { ...(manifest.crabot && typeof manifest.crabot === 'object' ? manifest.crabot : {}), host_api: 1 }
  delete manifest.pnpm

  const stage = await fs.mkdtemp(path.join(os.tmpdir(), `crabot-channel-${platform}-pack-`))
  try {
    await fs.mkdir(destination, { recursive: true })
    if (platform === 'slack') {
      const sdkSource = await fs.realpath(path.join(source, 'node_modules/@slack/socket-mode'))
      const slackSdk = JSON.parse(await fs.readFile(path.join(sdkSource, 'package.json'), 'utf8'))
      const code = await fs.readFile(path.join(sdkSource, 'dist/src/SocketModeClient.js'), 'utf8')
      if (!code.includes('cb.apply(this).then(res, rej)') || !code.includes('this.delayReconnectAttempt(this.start).catch(')) {
        throw new Error('Slack SDK patch is missing in node_modules/@slack/socket-mode')
      }
      manifest.dependencies = { ...slackSdk.dependencies, ...manifest.dependencies, undici: '7.30.1' }
      const sdkTarget = path.join(stage, 'node_modules/@slack/socket-mode')
      await fs.mkdir(sdkTarget, { recursive: true })
      for (const file of ['package.json', 'LICENSE', 'dist']) {
        await fs.cp(path.join(sdkSource, file), path.join(sdkTarget, file), { recursive: true })
      }
    }

    await fs.writeFile(path.join(stage, 'package.json'), JSON.stringify(manifest, null, 2) + '\n')
    await fs.cp(path.join(source, 'dist'), path.join(stage, 'dist'), { recursive: true })
    await fs.copyFile(path.join(source, 'crabot-module.yaml'), path.join(stage, 'crabot-module.yaml'))
    try {
      await fs.copyFile(path.join(source, 'README.md'), path.join(stage, 'README.md'))
    } catch { /* README is optional */ }

    const npm = await resolveNpmCli()
    const result = await run(
      process.execPath,
      [npm, 'pack', '--ignore-scripts', '--json', '--pack-destination', path.resolve(destination)],
      { cwd: stage, maxBuffer: 4 * 1024 * 1024 },
    )
    const [{ files, ...summary }] = JSON.parse(result.stdout)
    const leaked = files.filter(file =>
      /(^|\/)src\//.test(file.path.replace('node_modules/@slack/socket-mode/dist/src/', 'sdk/'))
      || file.path.includes('.test.')
      || file.path.includes('.pnpm/')
      || file.path.includes('node_modules/crabot-shared'),
    )
    if (leaked.length > 0) {
      throw new Error(`Development or internal files leaked into ${summary.filename}: ${leaked.map(f => f.path).slice(0, 5).join(', ')}`)
    }
    return { ...summary, path: path.join(path.resolve(destination), summary.filename) }
  } finally {
    await fs.rm(stage, { recursive: true, force: true })
  }
}

async function runCli(argv) {
  const [target, destinationArg] = argv
  const destination = destinationArg ? path.resolve(destinationArg) : path.join(repo, 'artifacts')
  if (!target) {
    throw new Error('Usage: node scripts/pack-channel.mjs <platform|--all> [destination]')
  }
  const platforms = target === '--all' ? OFFICIAL_PLATFORMS : [target]
  const results = []
  for (const platform of platforms) {
    results.push(await pack(platform, destination))
  }
  console.log(JSON.stringify(results.length === 1 ? results[0] : results, null, 2))
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  runCli(process.argv.slice(2)).catch(err => {
    console.error(err instanceof Error ? err.message : String(err))
    process.exitCode = 1
  })
}
