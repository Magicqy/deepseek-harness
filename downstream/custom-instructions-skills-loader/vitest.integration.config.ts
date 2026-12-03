import { fileURLToPath } from 'node:url'
import { defineConfig } from 'vitest/config'
import tsconfigPaths from 'vite-tsconfig-paths'
import { standardDecoratorPlugin, vitestExecArgv } from '../../vitest.shared.ts'

// The packaged guard is JavaScript rather than a workspace TypeScript package.
// Include JS importers in path resolution and transform the guard with the same
// real vendor singletons as the production AgentLoop test dependencies.
export default defineConfig({
  plugins: [
    tsconfigPaths({ projects: ['./tsconfig.base.json'], loose: true }),
    standardDecoratorPlugin(),
  ],
  resolve: {
    alias: {
      '@deepseek-ai/cordis-plugin-loader': fileURLToPath(new URL('../../vendor/loader/src/index.ts', import.meta.url)),
      '@deepseek-ai/schemastery': fileURLToPath(new URL('../../vendor/schemastery/src/index.ts', import.meta.url)),
    },
  },
  test: {
    include: ['downstream/custom-instructions-skills-loader/project-sources.integration.spec.ts'],
    execArgv: vitestExecArgv,
    pool: 'forks',
    maxWorkers: 1,
    server: { deps: { inline: [/custom-instructions-skills-loader/] } },
  },
})
