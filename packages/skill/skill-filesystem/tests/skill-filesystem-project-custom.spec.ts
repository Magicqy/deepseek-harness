import { afterEach, describe, expect, it, onTestFinished } from 'vitest'
import { mkdir, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { Context } from '@deepseek-ai/cordis'
import SkillRegistry from '@deepseek-ai/dsh-skill'
import * as SkillFileSystem from '../src/index.ts'

const tempDirs: string[] = []
afterEach(async () => {
  for (const dir of tempDirs.splice(0)) await rm(dir, { recursive: true, force: true })
})

async function tempDir(name: string): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), `dsh-${name}-`))
  tempDirs.push(dir)
  return await realpath(dir)
}

async function writeSkill(root: string, name: string, description: string): Promise<void> {
  await mkdir(join(root, name), { recursive: true })
  await writeFile(join(root, name, 'SKILL.md'), `---\nname: ${name}\ndescription: ${description}\n---\n\nUse the skill.\n`)
}

async function setupLocal(home: string, config: Partial<SkillFileSystem.Config> = {}): Promise<Context> {
  const ctx = new Context()
  await ctx.plugin(SkillRegistry)
  await ctx.plugin(SkillFileSystem, {
    dshHome: join(home, '.dsh'),
    agentsHome: join(home, '.agents'),
    watch: false,
    ...config,
  })
  onTestFinished(() => ctx.fiber.dispose())
  return ctx
}

describe('explicit project skill roots', () => {
  it.each([
    { config: {}, project: true, user: true },
    { config: { includeDefaultRoots: false }, project: false, user: false },
    { config: { includeProjectDefaults: false }, project: false, user: true },
    { config: { includeUserDefaults: false }, project: true, user: false },
    { config: { includeDefaultRoots: false, includeProjectDefaults: true }, project: true, user: false },
    { config: { includeDefaultRoots: false, includeUserDefaults: true }, project: false, user: true },
  ])('resolves project and user default switches: $config', async ({ config, project: includeProject, user: includeUser }) => {
    const home = await tempDir('skill-custom-switches')
    const project = join(home, 'project')
    await mkdir(join(project, '.git'), { recursive: true })
    await writeSkill(join(project, '.dsh/skills'), 'project-dsh', 'Project DSH')
    await writeSkill(join(project, '.agents/skills'), 'project-agents', 'Project agents')
    await writeSkill(join(project, 'skills'), 'project-custom', 'Project custom')
    await writeSkill(join(home, '.dsh/skills'), 'user-dsh', 'User DSH')
    await writeSkill(join(home, '.agents/skills'), 'user-agents', 'User agents')
    const ctx = await setupLocal(home, { ...config, projectSkillDirs: ['skills'] })

    const names = new Set((await ctx.skills.list({ cwd: project })).map(skill => skill.name))
    expect(names.has('project-custom')).toBe(true)
    expect(names.has('project-agents')).toBe(includeProject)
    expect(names.has('project-dsh')).toBe(includeProject)
    expect(names.has('user-agents')).toBe(includeUser)
    expect(names.has('user-dsh')).toBe(includeUser)
  })

  it('ranks project custom roots below project defaults and above host custom roots', async () => {
    const home = await tempDir('skill-custom-rank')
    const project = join(home, 'repo')
    const custom = join(home, 'custom')
    await mkdir(join(project, '.git'), { recursive: true })
    await writeSkill(join(project, '.agents/skills'), 'default-wins', 'Project default')
    await writeSkill(join(project, 'one'), 'default-wins', 'Project custom loses')
    await writeSkill(join(project, 'one'), 'custom-wins', 'First configured project custom')
    await writeSkill(join(project, 'two'), 'custom-wins', 'Second configured project custom')
    await writeSkill(custom, 'custom-wins', 'Host custom loses')
    const ctx = await setupLocal(home, {
      projectSkillDirs: ['one', 'two', 'one'],
      customSkillDirs: [custom],
    })

    const skills = await ctx.skills.list({ cwd: project })
    expect(skills.find(skill => skill.name === 'default-wins')?.source).toBe('project-agents')
    expect(skills.find(skill => skill.name === 'custom-wins')).toMatchObject({
      description: 'First configured project custom',
      source: 'project-custom',
    })
  })

  it('rejects invalid project root paths during plugin load', async () => {
    for (const path of ['', '..', '../outside', '/absolute', 'C:\\absolute', 'C:relative', 'nested/skills.']) {
      const ctx = new Context()
      onTestFinished(() => ctx.fiber.dispose())
      await ctx.plugin(SkillRegistry)
      await expect(ctx.plugin(SkillFileSystem, { includeDefaultRoots: false, projectSkillDirs: [path] }))
        .rejects.toThrow('projectSkillDirs')
    }
  })
})
