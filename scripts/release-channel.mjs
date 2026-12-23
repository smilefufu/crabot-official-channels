import { execFile } from 'node:child_process'
import fs from 'node:fs/promises'
import path from 'node:path'
import { promisify } from 'node:util'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { OFFICIAL_PLATFORMS, pack } from './pack-channel.mjs'
import { checkNpmmirrorSync } from './check-npmmirror.mjs'

const run = promisify(execFile)
const repo = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')

async function pnpmExec(args, cwd = repo) {
  await run('pnpm', args, { cwd, maxBuffer: 8 * 1024 * 1024 })
}

async function runCli(argv) {
  let platform
  let outDir = path.join(repo, 'artifacts')
  let skipTests = false
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]
    if (arg === '--') continue
    if (arg === '--skip-tests') skipTests = true
    else if (arg === '--out') outDir = path.resolve(argv[++i] ?? '')
    else if (!arg.startsWith('--') && !platform) platform = arg
    else throw new Error(`Unknown argument: ${arg}`)
  }
  if (!platform || !OFFICIAL_PLATFORMS.includes(platform)) {
    throw new Error(`Usage: node scripts/release-channel.mjs <${OFFICIAL_PLATFORMS.join('|')}> [--out artifacts] [--skip-tests]`)
  }

  const pkgDir = path.join(repo, 'packages', `crabot-channel-${platform}`)
  const manifest = JSON.parse(await fs.readFile(path.join(pkgDir, 'package.json'), 'utf8'))
  const filterPkg = manifest.name

  console.log(`[1/4] Building ${filterPkg}...`)
  await pnpmExec(['--filter', filterPkg, 'run', 'build'])
  if (!skipTests) {
    console.log(`[2/4] Running unit tests for ${filterPkg}...`)
    await pnpmExec(['--filter', filterPkg, 'run', 'test'])
  } else {
    console.log('[2/4] Skipping tests (--skip-tests)')
  }

  if (platform !== 'matrix') {
    const sdkRange = String(manifest.dependencies?.['@crabot/channel-sdk'] ?? '')
    const pinnedMatch = sdkRange.match(/\d+\.\d+\.\d+/)
    const baselineSdk = pinnedMatch ? `${pinnedMatch[0]}` : '0.1.0'
    console.log(`[3/4] Checking @crabot/channel-sdk@${baselineSdk} dual-registry availability...`)
    await checkNpmmirrorSync(`@crabot/channel-sdk@${baselineSdk}`, { timeoutSec: 20 })
  } else {
    console.log('[3/4] Standalone channel (no @crabot/channel-sdk dependency)')
  }

  console.log(`[4/4] Packing ${filterPkg}@${manifest.version}...`)
  const summary = await pack(platform, outDir)
  console.log(JSON.stringify(summary, null, 2))
  console.log('\nNext interactive maintainer commands (2FA):')
  console.log(`  npm publish ${JSON.stringify(summary.path)} --registry=https://registry.npmjs.org --access=public`)
  console.log(`  node scripts/check-npmmirror.mjs ${manifest.name}@${manifest.version} --sync`)
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  runCli(process.argv.slice(2)).catch(err => {
    console.error(err instanceof Error ? err.message : String(err))
    process.exitCode = 1
  })
}
