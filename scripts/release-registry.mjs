import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import crypto from 'node:crypto'
import fs from 'node:fs/promises'
import path from 'node:path'
import { promisify } from 'node:util'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { packRegistry, validateRegistryPayload, verifySignedRegistryEnvelope } from './pack-channel-registry.mjs'

const run = promisify(execFile)
const repo = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')

async function runCli(argv) {
  let version
  let privateKeyPath
  let keyId = 'key-2026-primary'
  let outDir = path.join(repo, 'artifacts')
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]
    if (arg === '--') continue
    if (arg === '--version') version = argv[++i]
    else if (arg === '--private-key') privateKeyPath = argv[++i]
    else if (arg === '--key-id') keyId = argv[++i]
    else if (arg === '--out') outDir = path.resolve(argv[++i] ?? '')
    else throw new Error(`Unknown argument: ${arg}`)
  }
  if (!version || !privateKeyPath) {
    throw new Error('Usage: node scripts/release-registry.mjs --version <semver> --private-key <pemPath> [--key-id key-2026-primary] [--out artifacts]')
  }

  const inputPath = path.join(repo, 'registry/channel-registry.json')
  const payload = validateRegistryPayload(JSON.parse(await fs.readFile(inputPath, 'utf8')))
  const summary = await packRegistry({ inputPath, keyId, privateKeyPath, version, outDir })

  const privatePem = await fs.readFile(path.resolve(privateKeyPath), 'utf8')
  const derivedPublicPem = crypto.createPublicKey(privatePem).export({ type: 'spki', format: 'pem' })
  const { stdout } = await run('tar', ['-xOf', summary.path, 'package/manifest.signed.json'], {
    maxBuffer: 2 * 1024 * 1024,
  })
  const envelope = JSON.parse(stdout)
  const verified = verifySignedRegistryEnvelope({ envelope, publicKeys: { [keyId]: derivedPublicPem } })
  assert.equal(verified.payload.serial, payload.serial)

  console.log(JSON.stringify(summary, null, 2))
  console.log('\nNext interactive maintainer commands (2FA):')
  console.log(`  npm publish ${JSON.stringify(summary.path)} --registry=https://registry.npmjs.org --access=public`)
  console.log(`  node scripts/check-npmmirror.mjs @crabot/channel-registry@${version} --sync`)
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  runCli(process.argv.slice(2)).catch(err => {
    console.error(err instanceof Error ? err.message : String(err))
    process.exitCode = 1
  })
}
