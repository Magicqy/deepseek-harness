import assert from 'node:assert/strict'
import { resolve, join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { test } from 'node:test'

const packageDir = resolve(process.env.CUSTOM_PRESET_TEST_PACKAGE ?? '')
const { apply, validateProjectSources } = await import(pathToFileURL(resolve(packageDir, 'lib/project-sources.js')).href)
const { createDefinition, default: Preset } = await import(pathToFileURL(resolve(packageDir, 'lib/preset.js')).href)
const { readFileSync } = await import('node:fs')
const template = readFileSync(join(packageDir, 'preset.template.yml'), 'utf8')
const root = resolve('test-project')
const file = '.agents/custom-profile/yh/INSTRUCTIONS.md'
const directory = '.agents/custom-profile/yh/skills'
const config = { instructions: { projectInstructionFiles: [file] }, skills: { projectSkillDirs: [directory] } }
const signal = () => new AbortController().signal

function fixture() {
  const entries = new Map([[join(root, '.git'), 'directory']])
  const failures = new Map()
  const reads = []
  const fs = {
    async resolve(path) { return { path } },
    async stat({ path }) { return entries.has(path) ? { type: entries.get(path) } : undefined },
    async readByteRange({ path }, range) {
      reads.push(path)
      assert.deepEqual(range, { offset: 0, length: 1 })
      if (failures.has(path)) throw failures.get(path)
      return new Uint8Array()
    },
    async listDir({ path }) {
      reads.push(path)
      if (failures.has(path)) throw failures.get(path)
      return []
    },
  }
  const healthy = () => { entries.set(join(root, file), 'file'); entries.set(join(root, directory), 'directory') }
  return { fs, entries, failures, reads, healthy }
}

function hook(fs) {
  let handler
  let options
  const ctx = { fs, workingDirectory: { async ensure() { return root } }, on(event, callback, opts) {
    assert.equal(event, 'agent/pre-step'); handler = callback; options = opts
  } }
  apply(ctx, config)
  assert.deepEqual(options, { prepend: true })
  return handler
}

test('missing both sources fails visibly before invoking downstream hooks', async () => {
  const f = fixture()
  let called = false
  await assert.rejects(hook(f.fs)({ agent: {}, signal: signal() }, () => { called = true }), error => {
    assert.match(error.message, /个人配置.*不完整/)
    assert.ok(error.message.includes(join(root, file)))
    assert.ok(error.message.includes(join(root, directory)))
    assert.match(error.message, /pluginOverrides/)
    assert.match(error.message, /Standard/)
    assert.match(error.message, /待发送队列.*无需重发/)
    return true
  })
  assert.equal(called, false)
})

for (const missing of [file, directory]) {
  test(`one missing configured source blocks: ${missing}`, async () => {
    const f = fixture(); f.healthy(); f.entries.delete(join(root, missing))
    await assert.rejects(validateProjectSources(f.fs, root, config, signal()), /缺少/)
  })
}

test('healthy sources and empty skill directory preserve next decision unchanged', async () => {
  const f = fixture(); f.healthy()
  const decision = { kind: 'reject' }
  assert.equal(await hook(f.fs)({ agent: {}, signal: signal() }, async () => decision), decision)
  assert.deepEqual(f.reads, [join(root, file), join(root, directory)])
})

test('rechecks on every step, recovers after repair and blocks after removal', async () => {
  const f = fixture(); const guard = hook(f.fs)
  const run = () => guard({ agent: {}, signal: signal() }, async () => 'entered')
  await assert.rejects(run(), /缺少/)
  f.healthy()
  assert.equal(await run(), 'entered')
  f.entries.delete(join(root, directory))
  await assert.rejects(run(), /缺少技能目录/)
})

test('rejects wrong types and reports both problems', async () => {
  const f = fixture()
  f.entries.set(join(root, file), 'directory'); f.entries.set(join(root, directory), 'file')
  await assert.rejects(validateProjectSources(f.fs, root, config, signal()), error => {
    assert.match(error.message, /指令文件类型错误/); assert.match(error.message, /技能目录类型错误/)
    return true
  })
})

test('unreadable existing paths fail instead of silently loading empty context', async () => {
  const f = fixture(); f.healthy()
  for (const path of [file, directory]) f.failures.set(join(root, path), Object.assign(new Error('denied'), { code: 'FS_PERMISSION_DENIED' }))
  await assert.rejects(validateProjectSources(f.fs, root, config, signal()), /无法读取指令文件[\s\S]*无法读取技能目录/)
})

test('provider missing-path exceptions are reported as missing', async () => {
  const f = fixture(); f.healthy()
  f.fs.resolve = async path => {
    if (path === join(root, file)) throw Object.assign(new Error('missing'), { code: 'FS_NOT_FOUND' })
    return { path }
  }
  await assert.rejects(validateProjectSources(f.fs, root, config, signal()), /缺少指令文件/)
})

test('nested cwd resolves configured sources from nearest project marker', async () => {
  const f = fixture(); f.healthy()
  await validateProjectSources(f.fs, join(root, 'src', 'nested'), config, signal())
  assert.deepEqual(f.reads, [join(root, file), join(root, directory)])
})

test('no project marker falls back to cwd, not an unrelated ancestor', async () => {
  const f = fixture(); f.healthy(); f.entries.delete(join(root, '.git'))
  await validateProjectSources(f.fs, root, config, signal())
})

test('instruction root markers can differ from skill git-root rules', async () => {
  const f = fixture(); f.healthy()
  const cwd = join(root, 'nested')
  f.entries.set(join(cwd, '.custom-root'), 'file')
  f.entries.set(join(cwd, file), 'file')
  await validateProjectSources(f.fs, cwd, { instructions: { projectInstructionFiles: [file], projectRootMarkers: ['.custom-root'] }, skills: config.skills }, signal())
  assert.deepEqual(f.reads, [join(cwd, file), join(root, directory)])
})

test('explicitly empty path lists do not discover or require default sources', async () => {
  const f = fixture()
  f.fs.resolve = () => { throw new Error('must not discover') }
  await validateProjectSources(f.fs, root, { instructions: { projectInstructionFiles: [] }, skills: { projectSkillDirs: [] } }, signal())
})

test('root discovery failures block rather than passing through', async () => {
  const f = fixture()
  f.fs.stat = async () => { throw new Error('backend unavailable') }
  await assert.rejects(validateProjectSources(f.fs, root, config, signal()), /无法确定项目根目录.*backend unavailable/)
})

test('cancellation propagates original reason without a configuration error', async () => {
  const f = fixture(); const controller = new AbortController(); const reason = new Error('cancelled')
  controller.abort(reason)
  await assert.rejects(validateProjectSources(f.fs, root, config, controller.signal), error => error === reason)
})

test('runtime expressions are passed through to guard and traversal paths are rejected at runtime', async () => {
  const expression = { __jsExpr: '({ projectInstructionFiles: ["custom/RULES.md"] })' }
  const definition = createDefinition(Preset.Config({ pluginOverrides: { 'agent-instructions': expression } }), template)
  assert.deepEqual(definition.plugins[0].config.instructions, expression)
  const f = fixture()
  await assert.rejects(validateProjectSources(f.fs, root, { instructions: { projectInstructionFiles: ['../outside'] }, skills: {} }, signal()), /projectInstructionFiles/)
})

test('guard uses final overrides rather than default paths', () => {
  const definition = createDefinition(Preset.Config({ pluginOverrides: {
    'agent-instructions': config.instructions,
    'skill-filesystem': config.skills,
  } }), template)
  assert.deepEqual(definition.plugins[0].config.instructions.projectInstructionFiles, [file])
  assert.deepEqual(definition.plugins[0].config.skills.projectSkillDirs, [directory])
})
