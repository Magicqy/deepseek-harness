import { dirname, join, posix, resolve } from 'node:path'
import { isJsExpr } from '@deepseek-ai/cordis-plugin-loader'
import z from '@deepseek-ai/schemastery'

/** 静态路径和运行时 Loader 表达式使用同一套路径约束。 */
export function validatePaths(paths, field, file) {
  if (isJsExpr(paths)) return
  if (!Array.isArray(paths)) throw new Error(`${field}: expected an array`)
  for (const value of paths) {
    if (isJsExpr(value)) continue
    if (typeof value !== 'string') throw new Error(`${field}: expected a string path`)
    const path = value.replaceAll('\\', '/')
    const normalized = posix.normalize(path)
    if (path.length === 0 || path.startsWith('/') || path.includes(':') || path.includes('\0')
      || normalized === '..' || normalized.startsWith('../')
      || (file && (normalized === '.' || path.endsWith('/')))
      || path.split('/').some(segment => segment !== '.' && segment !== '..' && /[. ]$/u.test(segment))) {
      throw new Error(`${field}: expected a portable project-root-relative ${file ? 'file' : 'directory'} path, got ${JSON.stringify(value)}`)
    }
  }
}

export const name = 'custom-project-sources'
export const inject = ['agents', 'workingDirectory', 'fs']
export const Config = z.object({
  instructions: z.any().required(),
  skills: z.any().required(),
})

const isMissing = error => ['ENOENT', 'ENOTDIR', 'FS_NOT_FOUND'].includes(error?.code)

/** 与两个加载器一致：向上寻找标记，未找到时保留原 cwd。 */
async function projectRoot(cwd, markers, fs, signal) {
  let directory = resolve(cwd)
  while (true) {
    for (const marker of markers) {
      try {
        const target = await fs.resolve(join(directory, marker), { signal })
        if (await fs.stat(target, signal) !== undefined) return directory
      } catch (error) {
        signal.throwIfAborted()
        if (!isMissing(error)) throw error
      }
    }
    const parent = dirname(directory)
    if (parent === directory) return resolve(cwd)
    directory = parent
  }
}

/** 只检查明确配置的项目来源，不探测或回退到其他指令、技能。 */
export async function validateProjectSources(fs, cwd, config, signal) {
  signal.throwIfAborted()
  const files = config.instructions.projectInstructionFiles ?? []
  const directories = config.skills.projectSkillDirs ?? []
  validatePaths(files, 'projectInstructionFiles', true)
  validatePaths(directories, 'projectSkillDirs', false)
  const problems = []
  const check = async (paths, type, markers, field) => {
    if (paths.length === 0) return
    let root
    try {
      root = await projectRoot(cwd, markers, fs, signal)
    } catch (error) {
      signal.throwIfAborted()
      problems.push(`${field}：无法确定项目根目录（${error.message}）`)
      return
    }
    for (const path of paths) {
      signal.throwIfAborted()
      const absolute = resolve(root, path.replaceAll('\\', '/'))
      const label = type === 'file' ? '指令文件' : '技能目录'
      try {
        const target = await fs.resolve(absolute, { signal })
        const info = await fs.stat(target, signal)
        if (info === undefined) problems.push(`缺少${label}：${absolute}`)
        else if (info.type !== type) problems.push(`${label}类型错误：${absolute}（应为${type === 'file' ? '文件' : '目录'}）`)
        // 有元数据不代表可读；读取一个字节/目录条目验证与加载器相同的执行世界。
        else if (type === 'file') await fs.readByteRange(target, { offset: 0, length: 1 }, signal)
        else await fs.listDir(target, signal)
      } catch (error) {
        signal.throwIfAborted()
        problems.push(`${isMissing(error) ? '缺少' : '无法读取'}${label}：${absolute}${isMissing(error) ? '' : `（${error.message}）`}`)
      }
    }
  }
  await check(files, 'file', config.instructions.projectRootMarkers ?? ['.git'], 'projectInstructionFiles')
  await check(directories, 'directory', ['.git'], 'projectSkillDirs')
  signal.throwIfAborted()
  if (problems.length > 0) {
    throw new Error(`个人配置不完整，本次模型请求未执行。当前工作目录：${cwd}；${problems.join('；')}。请补齐上述文件/目录，或在个人配置预设的 pluginOverrides 中修改 agent-instructions.projectInstructionFiles / skill-filesystem.projectSkillDirs，或切换到 Standard 模式。继续前请检查待发送队列，仍在队列中的输入无需重发。不会自动回退到其他项目指令或技能。`)
  }
}

export function apply(ctx, config) {
  // 必须在 next() 之前检查。reject 没有错误说明且在 GUI 中不展示失败行；
  // 抛错由现有 turn/end:error 链路展示，且发生在任何模型请求之前。
  ctx.on('agent/pre-step', async ({ agent, signal }, next) => {
    const cwd = await ctx.workingDirectory.ensure(agent, signal)
    await validateProjectSources(ctx.fs, cwd, config, signal)
    signal.throwIfAborted()
    return next()
  }, { prepend: true })
}
