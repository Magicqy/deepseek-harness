import { readFile, realpath } from 'node:fs/promises'
import { dirname, isAbsolute, join, normalize, relative, resolve } from 'node:path'

// 不继承启动宿主时指定的仓库、索引或临时 Git 配置。
const gitEnv = {
  ...Object.fromEntries(Object.keys(process.env).filter(key => /^GIT_/i.test(key)).map(key => [key, undefined])),
  GIT_TERMINAL_PROMPT: '0', GIT_NO_LAZY_FETCH: '1', GIT_OPTIONAL_LOCKS: '0',
}

async function git(ctx, config, policy, cwd, args, signal) {
  const command = [await ctx.subprocess.resolveExecutable('git', undefined, signal), ...args]
  // 核验不需要宿主为任何检出目录授予写权限。
  const argv = policy.mode === 'danger-full-access' ? command : (await ctx.sandbox.confine(command, {
    ...policy, mode: 'read-only', additionalWritableRoots: [],
  }, signal)).argv
  signal.throwIfAborted()
  const limit = { maxBytes: config.maxOutputBytes }
  const child = ctx.subprocess.spawn({
    argv, cwd, signal, env: gitEnv, graceMs: config.graceMs,
    stdio: { stdin: 'ignore', stdout: limit, stderr: limit },
  })
  try {
    const result = await child.done
    signal.throwIfAborted()
    if (result.exitCode !== 0) {
      throw new Error(`无法核验 Git 工作树 ${JSON.stringify(cwd)}：${child.collected.stderr.readFrom(0).text.trim() || result.signal || result.exitCode}`)
    }
    const output = child.collected.stdout.readFrom(0)
    if (output.lossy || output.text.includes('\uFFFD')) throw new Error('Git 输出不完整或路径编码无效，已停止切换。')
    return output.text
  } finally {
    child.terminate()
    await child.waitForExit()
  }
}

function registeredRoots(list) {
  const roots = []
  for (const [index, record] of list.split('\0\0').entries()) {
    const [first, ...fields] = record.split('\0')
    if (!first.startsWith('worktree ') || fields.some(field => field === 'bare' || /^prunable(?: |$)/.test(field))) continue
    const path = first.slice('worktree '.length)
    if (isAbsolute(path)) roots.push({ path: normalize(path), primary: index === 0 })
  }
  return roots
}

/**
 * 只从起始仓库的登记表选择目标，再核对实际检出根和共享 Git 目录。
 * @param ctx - 本地宿主服务。
 * @param config - Git 命令资源上限。
 * @param request - 当前会话、目标（省略时返回起点）、沙箱策略和取消信号。
 * @returns 经核验的绝对路径，不创建或更新检出。
 */
export async function checkout(ctx, config, { origin, current, path, policy, signal }) {
  const control = AbortSignal.any([signal, AbortSignal.timeout(config.timeoutMs)])
  const run = (cwd, ...args) => git(ctx, config, policy, cwd, args, control)
  const roots = registeredRoots(await run(origin, 'worktree', 'list', '--porcelain', '-z'))
  const target = path === undefined ? origin : roots.find(root => relative(root.path, path) === '')?.path
  if (!target) throw new Error('请提供会话起始仓库已登记的工作树根绝对路径；不接受其他仓库、子目录或未登记目录。')

  async function inspect(cwd, expectedCommon) {
    const output = await run(cwd, 'rev-parse', '--path-format=absolute', '--git-common-dir', '--show-toplevel', '--absolute-git-dir')
    const [common, root, admin, end, ...extra] = output.split(/\r?\n/)
    const invalid = new Error(`Git 检出与工作树登记信息不符：${JSON.stringify(cwd)}`)
    if (end !== '' || extra.length || ![common, root, admin].every(isAbsolute)) throw invalid
    const entry = roots.find(item => item.path === normalize(root))
    if (!entry) throw invalid
    const shared = await realpath(common)
    if (expectedCommon !== undefined && shared !== expectedCommon) throw invalid
    const directory = await realpath(admin)
    if (entry.primary) {
      if (directory !== shared) throw invalid
    } else {
      // 仅核对共享目录无法发现两棵树错用同一索引；Git 的反向指针必须指回此检出。
      if (dirname(directory) !== join(shared, 'worktrees')) throw invalid
      const backlink = await readFile(join(directory, 'gitdir'), { encoding: 'utf8', signal: control })
      if (relative(resolve(directory, backlink.replace(/\r?\n$/, '')), join(entry.path, '.git')) !== '') throw invalid
    }
    return { common: shared, root: entry.path }
  }

  const source = await inspect(origin)
  if (current !== origin) await inspect(current, source.common)
  if (path === undefined) return origin
  const actual = await realpath(target)
  if (relative(actual, target) !== '') throw new Error('工作树登记路径已被重定向，拒绝切换。')
  const destination = await inspect(actual, source.common)
  if (destination.root !== target) throw new Error('目标不是登记的工作树根。')
  return actual
}
