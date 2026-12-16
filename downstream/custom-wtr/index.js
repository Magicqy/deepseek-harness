import { isAbsolute } from 'node:path'
import { ToolArgsError, ToolContextUnavailableError, defineTool } from '@deepseek-ai/dsh-tools'
import z from '@deepseek-ai/schemastery'
import { checkout } from './checkout.js'

/** 独立于 Forge 和项目工作树管理脚本的本地会话工具。 */
export const name = 'custom-wtr'
export const inject = ['tools', 'workingDirectory', 'sandboxPolicy', 'sandbox', 'subprocess']
export const Config = z.object({
  timeoutMs: z.number().min(1).step(1).default(30000),
  graceMs: z.number().min(1).step(1).default(3000),
  maxOutputBytes: z.number().min(1).step(1).default(1048576),
})

/**
 * 注册切换和返回工具；会话位置及其恢复只由宿主管理。
 * @param ctx - 当前 Profile 的 Cordis 上下文。
 * @param config - Git 查询的超时、终止宽限时间和输出上限。
 */
export function apply(ctx, config) {
  const directory = ctx.workingDirectory
  const pending = new WeakSet()

  async function move(toolName, { agent, signal, callId }, path) {
    if (!agent) throw new ToolContextUnavailableError('WTR 切换需要当前会话。')
    const { session } = agent
    if (pending.has(session)) throw new Error('当前会话正在切换工作树，请等待完成。')
    if (directory.host(session)) throw new Error('WTR 切换仅支持本地会话。')
    const origin = session.header.cwd ?? directory.defaultDirectory
    const current = directory.get(session)
    const policy = ctx.sandboxPolicy.resolve({ session })
    pending.add(session)
    try {
      const verify = () => checkout(ctx, config, { current, origin, path, policy, signal })
      const target = await verify()
      if (current !== target && policy.mode !== 'danger-full-access') {
        const result = await ctx.get('approval')?.request({
          agent, signal, callId, toolName,
          reason: `将本会话工作区从 ${JSON.stringify(current)} 切换到 ${JSON.stringify(target)}，沙箱工作区根目录将随之改变。`,
        })
        if (result !== 'allowed-once') throw new Error('未获准更改会话工作区，已停止切换。')
        if (await verify() !== target) throw new Error('审批期间工作树路径已改变，请重新确认。')
      }
      signal.throwIfAborted()
      if (directory.get(session) !== current || directory.host(session) || ctx.sandboxPolicy.resolve({ session }).mode !== policy.mode) {
        throw new Error('核验期间工作区或权限已改变，请重新检查。')
      }
      return { path: await directory.set(agent, target, signal), origin }
    } finally {
      pending.delete(session)
    }
  }

  function register(name, description, parameters) {
    ctx.tools.register(defineTool({
      name, description, parameters,
      isConcurrencySafe: () => false,
      presentCall: args => ({ card: 'generic', title: name, rawInput: args }),
      output: {
        schema: {
          type: 'object', additionalProperties: false,
          properties: { path: { type: 'string', required: true }, origin: { type: 'string', required: true } },
        },
        render: (_args, result) => [{ type: 'text', text: JSON.stringify(result) }],
      },
      execute(args, exec) {
        if (args.path !== undefined && (!isAbsolute(args.path) || args.path.includes('\0'))) {
          throw new ToolArgsError(['path 必须是已登记的 Git 工作树根绝对路径。'])
        }
        return move(name, exec, args.path)
      },
    }))
  }

  register('enter_worktree_by_path',
    '将当前会话工作区切换到同一 Git 仓库已登记的 WTR（工作树），可在同级工作树间直接切换。使用项目脚本 inspect/create 返回的 path；不创建、修改或接管工作树。先单独调用并确认结果，再操作文件。用 exit_worktree_by_path 返回会话起始目录。',
    { path: { type: 'string', required: true, description: '已有 Git 工作树根的绝对路径，可位于主仓库之外。' } })
  register('exit_worktree_by_path',
    '退出按路径进入的 WTR，返回本会话启动时的目录（不是上一个工作树）。保留工作树和分支。删除工作树前单独调用并确认返回路径。', {})
}
