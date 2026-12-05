import { build } from 'esbuild'
import { fileURLToPath } from 'url'
import path from 'path'

const here = path.dirname(fileURLToPath(import.meta.url))

// The runner itself. The scene is not bundled here: the runner loads bin/index.js, the bundle
// `sdk-commands build` wrote, exactly as an engine would.
await build({
  entryPoints: [path.join(here, 'run.ts')],
  outfile: path.join(here, 'out.cjs'),
  bundle: true,
  platform: 'node',
  format: 'cjs',
  logLevel: 'warning'
})
