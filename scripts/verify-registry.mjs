import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { promisify } from 'node:util'
import { fileURLToPath, pathToFileURL } from 'node:url'
import {
  generateRegistryKeys,
  packRegistry,
  validateRegistryPayload,
  verifySignedRegistryEnvelope,
} from './pack-channel-registry.mjs'

const run = promisify(execFile)
const repo = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')

/** Validate registry schema, package alignment under packages/, and ephemeral Ed25519 sign/pack/verify round-trip. */
export async function verifyRegistryCatalog(registryPath = path.join(repo, 'registry/channel-registry.json')) {
  const payload = validateRegistryPayload(JSON.parse(await fs.readFile(registryPath, 'utf8')))
  for (const ch of payload.channels) {
    const pkgDir = path.join(repo, 'packages', ch.package_name)
    const pkgJson = JSON.parse(await fs.readFile(path.join(pkgDir, 'package.json'), 'utf8'))
    assert.equal(pkgJson.name, ch.package_name, `package.json name mismatch in ${pkgDir}`)
    const yamlText = await fs.readFile(path.join(pkgDir, 'crabot-module.yaml'), 'utf8')
    const match = yamlText.match(/^module_id:\s*["']?([a-z0-9-]+)["']?\s*(?:#.*)?$/m)
    assert.equal(match?.[1], ch.implementation_id, `crabot-module.yaml module_id mismatch for ${ch.package_name}`)
  }

  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'crabot-registry-verify-'))
  try {
    const keysDir = path.join(tmpDir, 'keys')
    const packDir = path.join(tmpDir, 'out')
    const { keys } = await generateRegistryKeys({ outDir: keysDir, force: true })
    const summary = await packRegistry({
      inputPath: registryPath,
      keyId: 'key-2026-primary',
      privateKeyPath: keys['key-2026-primary'].privateKeyPath,
      version: '0.0.0-verify',
      outDir: packDir,
    })
    const { stdout } = await run('tar', ['-xOf', summary.path, 'package/manifest.signed.json'], {
      maxBuffer: 2 * 1024 * 1024,
    })
    const envelope = JSON.parse(stdout)
    const publicKeys = Object.fromEntries(Object.entries(keys).map(([id, k]) => [id, k.publicKeyPem]))
    const verified = verifySignedRegistryEnvelope({ envelope, publicKeys })
    assert.equal(verified.payload.serial, payload.serial)
    assert.equal(verified.payload.channels.length, payload.channels.length)
    return {
      ok: true,
      serial: payload.serial,
      channels: payload.channels.length,
      verified_tarball: summary.filename,
    }
  } finally {
    await fs.rm(tmpDir, { recursive: true, force: true })
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  verifyRegistryCatalog()
    .then(res => console.log(JSON.stringify(res, null, 2)))
    .catch(err => {
      console.error(err instanceof Error ? err.message : String(err))
      process.exitCode = 1
    })
}
