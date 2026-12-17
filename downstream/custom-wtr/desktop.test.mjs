import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { cp, mkdir, mkdtemp, readFile, realpath, rename, rm, writeFile } from 'node:fs/promises'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { test } from 'node:test'
import { pathToFileURL } from 'node:url'
import semver from 'semver'

// 用 Desktop 附带的 Node 运行；测试包复用该进程实际加载的宿主模块。
const host = createRequire(join(process.env.DSH_INSTALL_DIR, 'package.json'))
const { Context } = host('@deepseek-ai/cordis')
const { buildSessionHeader, checkSessionLog } = host('@deepseek-ai/dsh-session')
const { ArraySessionData } = host('@deepseek-ai/dsh-session-data')
const { Session } = host('@deepseek-ai/dsh-session-store')

async function mount(t, mode = 'danger-full-access') {
  const base = await realpath(tmpdir())
  const root = await mkdtemp(join(base, 'custom-wtr-'))
  const ctx = new Context()
  t.after(async () => {
    await ctx.fiber.dispose()
    assert.equal(dirname(await realpath(root)), base)
    await rm(root, { recursive: true, force: true })
  })
  const pkg = join(root, 'package')
  if (process.env.WTR_PACKAGE) {
    execFileSync('tar', ['-xzf', resolve(process.env.WTR_PACKAGE), '-C', root])
  } else {
    for (const file of ['index.js', 'checkout.js', 'package.json', 'cordis.patch.yml']) {
      await cp(new URL(file, import.meta.url), join(pkg, file))
    }
  }
  const manifest = JSON.parse(await readFile(join(pkg, 'package.json'), 'utf8'))
  const runtime = host('@deepseek-ai/dsh/package.json').version
  assert.ok(semver.satisfies(runtime, manifest.engines.dsh, { includePrerelease: true }), `DSH ${runtime} outside ${manifest.engines.dsh}`)
  const patch = host('js-yaml').load(await readFile(join(pkg, manifest.dsh.bundle.patch), 'utf8'))
  assert.equal(patch[0].insert[0].name, manifest.name)
  for (const [name, range] of Object.entries(manifest.peerDependencies)) {
    const version = host(`${name}/package.json`).version
    assert.ok(semver.satisfies(version, range, { includePrerelease: true }), `${name} ${version} outside ${range}`)
    const dir = join(root, 'node_modules', name)
    await mkdir(dir, { recursive: true })
    const url = JSON.stringify(pathToFileURL(host.resolve(name)).href)
    await writeFile(join(dir, 'package.json'), JSON.stringify({ type: 'module', exports: './index.js' }))
    await writeFile(join(dir, 'index.js'), `export * from ${url}; export { default } from ${url};`)
  }
  for (const service of ['session-data-persisted', 'session-projection', 'system-prompt', 'fs-local', 'working-directory', 'sandbox-local', 'subprocess-local', 'sandbox-policy', 'tools']) {
    await ctx.plugin(host(`@deepseek-ai/dsh-${service}`).default, service === 'sandbox-policy' ? { mode } : {})
  }
  await ctx.plugin(host('@deepseek-ai/dsh-user-approval').default)
  await ctx.plugin(host('@deepseek-ai/dsh-tool-registry-native'))
  await ctx.plugin(await import(pathToFileURL(join(pkg, manifest.exports['.'])).href))
  const git = (cwd, ...args) => execFileSync('git', args, { cwd, encoding: 'utf8', windowsHide: true })
  const main = join(root, '主 仓库')
  const origin = join(main, 'src')
  const a = join(root, '工作树 A')
  const b = join(root, '工作树 B')
  await mkdir(origin, { recursive: true })
  git(main, 'init', '-q')
  git(main, '-c', 'user.name=WTR', '-c', 'user.email=wtr@example.invalid', 'commit', '--allow-empty', '-qm', 'init')
  git(main, 'worktree', 'add', '-q', '-b', 'feature-a', a)
  git(main, 'worktree', 'add', '-q', '--detach', b)
  const header = buildSessionHeader('wtr-test', { cwd: origin })
  function open(events) {
    const data = new ArraySessionData(checkSessionLog(header.id, header, events, 0, 'snapshot'))
    const session = Session.fromData(data, { mode: events ? 'restore' : 'create' })
    const notices = []
    const agent = { ctx, session, inject: message => notices.push(message) }
    const call = (name, args, signal = new AbortController().signal) => ctx.tools.get(name).execute(args, { agent, signal })
    return {
      session, notices, cwd: () => ctx.workingDirectory.get(session),
      enter: (path, signal) => call('enter_worktree_by_path', { path }, signal),
      exit: () => call('exit_worktree_by_path', {}),
    }
  }
  return { ctx, origin, root, a, b, main, open, inventory: () => git(main, 'worktree', 'list', '--porcelain') }
}

test('从子目录进入外部工作树，恢复会话后直接横跳并返回；保留检出和未提交文件', async t => {
  const { ctx, a, b, main, origin, open, inventory } = await mount(t)
  const before = inventory()
  const pending = join(a, '保留.txt')
  await writeFile(pending, '未提交')
  const first = open()
  assert.deepEqual(await first.enter(a), { path: a, origin })
  assert.equal(first.cwd(), a)
  assert.equal(ctx.sandboxPolicy.resolve({ session: first.session }).workspaceRoot, a)
  assert.equal(ctx.fs.processPath(await ctx.fs.resolve('保留.txt', { cwd: first.cwd() })), pending)
  assert.equal(first.notices.length, 1)
  const resumed = open(first.session.snapshotEvents())
  assert.equal(resumed.cwd(), a)
  assert.equal((await resumed.enter(b)).path, b)
  assert.equal((await resumed.enter(main)).path, main)
  assert.equal((await resumed.exit()).path, origin)
  assert.equal(resumed.cwd(), origin)
  assert.equal(first.cwd(), a)
  assert.equal(inventory(), before)
  assert.equal(await readFile(pending, 'utf8'), '未提交')
  assert.ok(!resumed.session.snapshotEvents().some(e => e.type === 'plugin:worktree/created'))
})

test('拒绝其他仓库、子目录、相对路径、已替换或失效的登记及取消请求', async t => {
  const { root, a, b, origin, open } = await mount(t)
  const session = open()
  const foreign = join(root, 'foreign')
  execFileSync('git', ['init', '-q', foreign])
  await assert.rejects(session.enter(foreign), /登记/)
  await assert.rejects(session.enter(origin), /登记/)
  await assert.rejects(session.enter('../external'), /绝对路径/)
  await assert.rejects(session.enter(a, AbortSignal.abort()))
  // 目录仍在登记表中，但检出元数据被替换为同仓库另一棵树的索引。
  await cp(join(b, '.git'), join(a, '.git'))
  await assert.rejects(session.enter(a), /登记/)
  await rename(a, join(root, 'moved'))
  await assert.rejects(session.enter(a))
  await rename(b, join(root, 'original'))
  await rename(foreign, b)
  await assert.rejects(session.enter(b))
  assert.equal(session.cwd(), origin)
  assert.deepEqual(session.notices, [])
})

test('工作区写入模式下每次切换必须有单次授权，审批期间目标失效则不切换', async t => {
  const { ctx, origin, a, b, root, open } = await mount(t, 'workspace-write')
  const current = open()
  current.session.append('turn/start', { turn: 1 })
  const decisions = ['rejected', 'allowed-once', 'allowed-once']
  ctx.on('approval/request', async () => {
    const decision = decisions.shift()
    if (!decisions.length) await rename(b, join(root, 'moved'))
    return decision
  })
  await assert.rejects(current.enter(a), /未获准/)
  assert.equal(current.cwd(), origin)
  await current.enter(a)
  assert.equal(current.cwd(), a)
  await assert.rejects(current.enter(b), /登记/)
  assert.equal(current.cwd(), a)
  assert.equal(decisions.length, 0)
})
