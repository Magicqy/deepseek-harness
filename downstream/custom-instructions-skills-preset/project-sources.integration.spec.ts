import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { Context } from '@deepseek-ai/cordis'
import { mountAgentLoopTestDependencies, mountAgentLoopTestHarness } from '@deepseek-ai/dsh-agent-loop-testkit'
import { createUserMessage } from '@deepseek-ai/dsh-llm'
import { SessionId } from '@deepseek-ai/dsh-session'
import { describe, expect, it, onTestFinished } from 'vitest'
import * as ProjectSources from './project-sources.js'
import { MockAdapter, textResponse } from '../../packages/core/agent-loop/tests/mock-adapter.ts'

const instructionPath = '.agents/custom-profile/personal/instructions.txt'
const skillDirectory = '.agents/custom-profile/personal/skills'
const guardConfig = {
  instructions: { projectInstructionFiles: [instructionPath] },
  skills: { projectSkillDirs: [skillDirectory] },
}

async function fixture() {
  const root = await mkdtemp(join(tmpdir(), 'dsh-project-sources-integration-'))
  const cwd = join(root, 'src')
  await mkdir(join(root, '.git'))
  await mkdir(cwd)
  const ctx = new Context()
  onTestFinished(async () => {
    await ctx.fiber.dispose()
    await rm(root, { recursive: true, force: true })
  })
  await mountAgentLoopTestDependencies(ctx, { workingDirectory: true })
  const harness = await mountAgentLoopTestHarness(ctx)
  const adapter = new MockAdapter([textResponse('configured sources accepted')])
  ctx.llm.registerAdapter(['mock'], adapter)
  await ctx.plugin(ProjectSources, guardConfig)
  const agent = await harness.create(SessionId('custom-project-sources'), { provider: 'mock', model: 'mock' }, { cwd })
  return {
    ctx, root, adapter, agent,
    async configure() {
      await mkdir(dirname(join(root, instructionPath)), { recursive: true })
      await writeFile(join(root, instructionPath), 'Project configuration fixture.', 'utf8')
      await mkdir(join(root, skillDirectory), { recursive: true })
    },
    async send(text: string) {
      agent.followup(createUserMessage({ content: [{ type: 'text', text }], source: { kind: 'user' } }))
      await agent.whenIdle()
    },
  }
}

describe('personal preset project-source admission guard', () => {
  it('records an actionable turn error without a model request or step, then admits a fresh prompt after repair', async () => {
    const test = await fixture()
    const errors: unknown[] = []
    test.ctx.on('agent/error', ({ error }) => { errors.push(error) })

    await test.send('must not reach the model')

    expect(test.adapter.requests).toHaveLength(0)
    expect(test.agent.status).toBe('idle')
    const events = test.agent.session.snapshotEvents()
    expect(events.some(event => event.type === 'step/start')).toBe(false)
    expect(events.some(event => event.type === 'user/message')).toBe(false)
    const end = events.findLast(event => event.type === 'turn/end')
    expect(end).toMatchObject({ type: 'turn/end', data: { turn: 1, reason: { kind: 'error', error: { code: 'UNKNOWN' } } } })
    if (end?.type !== 'turn/end' || end.data.reason.kind !== 'error') throw new Error('Expected durable pre-step failure')
    expect(end.data.reason.error.message).toContain('个人配置')
    expect(end.data.reason.error.message).toContain(join(test.root, instructionPath))
    expect(end.data.reason.error.message).toContain(join(test.root, skillDirectory))
    expect(end.data.reason.error.message).toContain('Standard')
    expect(errors).toHaveLength(1)

    // DSH returns the unconsumed prompt on a pre-step error. Simulate removing it
    // from the queue before submitting a replacement, not appending a second turn.
    expect(test.agent.inbox.nextTurn).toMatchObject([{ content: [{ text: 'must not reach the model' }] }])
    test.agent.inbox.splice('next-turn', 0, 1, [])
    await test.configure()
    await test.send('retry after configuring the project')

    expect(test.adapter.requests).toHaveLength(1)
    const prompts = test.adapter.requests[0].messages.filter(message => message.role === 'user' && message.source.kind === 'user')
    expect(prompts).toMatchObject([{ content: [{ text: 'retry after configuring the project' }] }])
    expect(errors).toHaveLength(1)
    expect(test.agent.session.snapshotEvents().findLast(event => event.type === 'turn/end'))
      .toMatchObject({ data: { turn: 2, reason: { kind: 'completed' } } })
  })

  it('lets healthy sources found at the project root enter the real model loop', async () => {
    const test = await fixture()
    await test.configure()

    await test.send('healthy personal project')

    expect(test.adapter.requests).toHaveLength(1)
    const events = test.agent.session.snapshotEvents()
    expect(events.filter(event => event.type === 'step/start')).toHaveLength(1)
    expect(events.findLast(event => event.type === 'turn/end'))
      .toMatchObject({ data: { turn: 1, reason: { kind: 'completed' } } })
  })
})
