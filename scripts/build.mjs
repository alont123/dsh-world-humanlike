import { copyFileSync, mkdirSync } from 'node:fs'
import { resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { build } from 'esbuild'

const root = resolve(fileURLToPath(new URL('..', import.meta.url)))
const shimPath = resolve(root, 'src/cortico-shim.ts')

mkdirSync(resolve(root, 'dist'), { recursive: true })

await build({
  entryPoints: [resolve(root, 'src/index.ts')],
  outfile: resolve(root, 'dist/index.js'),
  bundle: true,
  platform: 'node',
  format: 'esm',
  target: 'node22',
  external: ['@deepseek-ai/*'],
  alias: {
    'cortico/core/util.ts': shimPath,
  },
  banner: {
    js: '// dsh-world-humanlike — bundled with esbuild for DeepSeek Harness (DSH)',
  },
})

copyFileSync(resolve(root, 'vendor/humanlike-core/ENV_PROMPT.md'), resolve(root, 'dist/ENV_PROMPT.md'))
console.log('Built dist/index.js + dist/ENV_PROMPT.md')
