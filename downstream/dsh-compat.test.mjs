import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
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

test('the range follows the 0.3 release line, including prereleases', () => {
  for (const version of [...compat.tested, '0.3.0-rc.4', '0.3.0', '0.3.1']) {
    assert.ok(semver.satisfies(version, compat.range, { includePrerelease: true }), `missing DSH ${version}`)
  }
  for (const version of ['0.3.0-rc.1', '0.4.0-rc.1', '0.4.0']) {
    assert.ok(!semver.satisfies(version, compat.range, { includePrerelease: true }), `unexpected DSH ${version}`)
  }
})

function checkManifest(manifest) {
  assert.equal(manifest.engines?.dsh, compat.range, `${manifest.name}: engines.dsh`)
  for (const [name, range] of Object.entries(manifest.peerDependencies ?? {})) {
    if (name.startsWith('@deepseek-ai/dsh-')) assert.equal(range, compat.range, `${manifest.name}: ${name}`)
  }
}

test('downstream manifests use the reviewed DSH range', async () => {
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
    if (!manifest.dsh?.bundle && !manifest.engines?.dsh) continue
    checkManifest(manifest)
    checked++
  }
  assert.ok(checked > 0, 'no downstream package manifest with engines.dsh was found')
})

test('the preset packer distinguishes lockstep DSH peers from independent patch releases', () => {
  const script = [
    'import json, pack, sys',
    'runtime = sys.argv[1]',
    'peers = {"@deepseek-ai/dsh-fs": runtime, "@deepseek-ai/cordis": "4.2.0", "js-yaml": "4.3.2"}',
    'print(json.dumps(pack.package_manifest("0.0.0", runtime, peers)))',
  ].join('\n')
  const manifest = JSON.parse(execFileSync(process.platform === 'win32' ? 'python' : 'python3',
    ['-B', '-c', script, rootManifest.version], {
      cwd: join(root, 'downstream/custom-instructions-skills-preset'), encoding: 'utf8',
    }))
  checkManifest(manifest)
  assert.equal(manifest.peerDependencies['@deepseek-ai/dsh-fs'], compat.range)
  assert.equal(manifest.peerDependencies['@deepseek-ai/cordis'], '~4.2.0')
  assert.equal(manifest.peerDependencies['js-yaml'], '~4.3.2')
})
