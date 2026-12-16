import assert from 'node:assert/strict'
import { readFile, readdir } from 'node:fs/promises'
import { join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import test from 'node:test'
import { createRequire } from 'node:module'

const root = resolve(fileURLToPath(new URL('..', import.meta.url)))
const semverRoot = process.env.DSH_COMPAT_SEMVER_ROOT
const require = createRequire(join(semverRoot ?? root, 'package.json'))
const semver = require('semver')

const rootManifest = JSON.parse(await readFile(join(root, 'package.json'), 'utf8'))
const compat = JSON.parse(await readFile(new URL('./dsh-compat.json', import.meta.url), 'utf8'))

test('the fork DSH version is listed as tested', () => {
  assert.ok(Array.isArray(compat.tested) && compat.tested.length > 0, 'downstream/dsh-compat.json tested must be a non-empty array')
  for (const version of compat.tested) {
    assert.equal(semver.valid(version), version, `invalid tested DSH version: ${version}`)
  }
  assert.ok(
    compat.tested.includes(rootManifest.version),
    `root DSH ${rootManifest.version} must be added to downstream/dsh-compat.json after its tests pass`,
  )
})

test('downstream package manifests accept the fork DSH version', async () => {
  const entries = await readdir(new URL('./', import.meta.url), { withFileTypes: true })
  let checked = 0
  for (const entry of entries) {
    if (!entry.isDirectory()) continue
    let manifest
    try {
      manifest = JSON.parse(await readFile(join(root, 'downstream', entry.name, 'package.json'), 'utf8'))
    } catch (error) {
      if (error?.code === 'ENOENT') continue
      throw error
    }
    const range = manifest.engines?.dsh
    if (range === undefined) continue
    assert.equal(typeof range, 'string', `${manifest.name}: engines.dsh must be a string`)
    assert.ok(
      semver.satisfies(rootManifest.version, range, { includePrerelease: true }),
      `${manifest.name}: engines.dsh ${range} does not include DSH ${rootManifest.version}`,
    )
    checked++
  }
  assert.ok(checked > 0, 'no downstream package manifest with engines.dsh was found')
})
