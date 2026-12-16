import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, relative, resolve } from 'node:path'
import { describe, expect, it } from 'vitest'
import { discoverBaselineInstructionFiles, loadBaselineInstructions } from '@deepseek-ai/dsh-agent-instructions'
import { resolveConfig, workspaceBaselineIdentity } from '../src/config.ts'
import { candidateScopeKey } from '../src/render.ts'

async function write(path: string, content: string): Promise<void> {
  await mkdir(join(path, '..'), { recursive: true })
  await writeFile(path, content)
}

describe('explicit project instruction files', () => {
  it('normalizes paths and preserves the legacy identity with an empty list', () => {
    const root = resolve('repo')
    const cwd = join(root, 'src')
    const config = resolveConfig({ maxBytes: 65536 })
    expect(workspaceBaselineIdentity(config, cwd, root, cwd)).toBe(JSON.stringify({
      projectRoot: relative(cwd, root),
      projectRootMarkers: ['.git'],
      maxBytes: 65536,
      maxSourceBytes: 1_048_576,
      instructionFileCandidates: ['AGENTS.md', 'CLAUDE.md'],
      localInstructionFileCandidates: ['AGENTS.local.md', 'CLAUDE.local.md'],
    }))
    const explicit = resolveConfig({
      maxBytes: 65536,
      projectInstructionFiles: ['.\\.rules\\policy.md', '.rules//policy.md', 'folder/../RULES.md'],
    })
    expect(explicit.projectInstructionFiles).toEqual(['.rules/policy.md', 'RULES.md'])
    expect(workspaceBaselineIdentity(explicit, cwd, root, cwd))
      .not.toBe(workspaceBaselineIdentity(explicit, join(root, 'other', 'src'), join(root, 'other'), cwd))
  })

  it.each([
    '', '.', '..', '../rules.md', 'folder/../../rules.md', '/rules.md', '\\rules.md',
    'C:\\rules.md', 'C:rules.md', '\\\\server\\share\\rules.md', 'dir/.. /rules.md', 'dir/', 'bad\u0000name',
  ])('rejects a nonportable or escaping path %j', (path) => {
    expect(() => resolveConfig({ maxBytes: 65536, projectInstructionFiles: [path] }))
      .toThrow('projectInstructionFiles requires a project-root-relative file path')
  })

  it('loads explicit files once after root candidates even if their physical directory is in the cwd chain', async () => {
    const root = await mkdtemp(join(tmpdir(), 'dsh-explicit-project-'))
    const home = await mkdtemp(join(tmpdir(), 'dsh-explicit-home-'))
    try {
      await mkdir(join(root, '.git'), { recursive: true })
      await write(join(home, 'AGENTS.md'), 'global rule')
      await write(join(root, 'AGENTS.md'), 'root rule')
      await write(join(root, 'AGENTS.local.md'), 'local rule')
      await write(join(root, 'rules/AGENTS.md'), 'explicit rule')
      await write(join(root, 'rules/COPY.md'), ' explicit rule ')
      await write(join(root, 'rules/CLAUDE.md'), 'nested rule')
      await write(join(root, 'rules/CLAUDE.local.md'), 'nested local rule')
      const options = {
        cwd: join(root, 'rules'),
        dshHome: home,
        agentsHome: join(home, '.agents'),
        maxBytes: 65536,
        projectInstructionFiles: ['rules\\AGENTS.md', 'rules/COPY.md'],
      }
      const discovered = await discoverBaselineInstructionFiles(options)
      expect(discovered.map(file => file.absolutePath)).toEqual([
        join(home, 'AGENTS.md'),
        join(root, 'AGENTS.md'),
        join(root, 'AGENTS.local.md'),
        join(root, 'rules/AGENTS.md'),
        join(root, 'rules/COPY.md'),
        join(root, 'rules/CLAUDE.md'),
        join(root, 'rules/CLAUDE.local.md'),
      ])
      expect(discovered.find(file => file.displayPath === 'rules/AGENTS.md')?.scope)
        .toBe(candidateScopeKey('.', 'rules/AGENTS.md'))
      const rendered = await loadBaselineInstructions(options)
      expect(rendered?.text.match(/explicit rule/g)).toHaveLength(1)
      expect(rendered?.text).not.toContain('COPY.md')
      expect(rendered?.text).toContain('nested rule')
    } finally {
      await rm(root, { recursive: true, force: true })
      await rm(home, { recursive: true, force: true })
    }
  })
})
