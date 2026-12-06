// Bundles the browser verifier from the same modules the server uses. The key loader is swapped for a
// stub, so no key code can reach the browser, and deployments/canary.json is inlined if present.
import { existsSync, readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { build } from 'esbuild'

const noKeys = {
  name: 'no-keys',
  setup(b) {
    b.onResolve({ filter: /\/keys\.mjs$/ }, () => ({ path: fileURLToPath(new URL('../src/browser/no-keys.mjs', import.meta.url)) }))
  },
}

const optionalCanary = {
  name: 'optional-canary',
  setup(b) {
    const canaryFile = new URL('../deployments/canary.json', import.meta.url)
    b.onResolve({ filter: /\/canary-deployment\.mjs$/ }, () => ({ path: 'canary-deployment', namespace: 'virtual-canary' }))
    b.onLoad({ filter: /.*/, namespace: 'virtual-canary' }, () => {
      const data = existsSync(canaryFile) ? JSON.parse(readFileSync(canaryFile, 'utf8')) : null
      return { contents: `export const canaryDeployment = ${JSON.stringify(data)}\nexport const readCanaryDeployment = () => canaryDeployment\n`, loader: 'js' }
    })
  },
}

await build({
  entryPoints: ['src/browser/verify.mjs'],
  bundle: true,
  format: 'esm',
  platform: 'browser',
  target: 'es2022',
  minify: true,
  outfile: 'public/assets/verify.js',
  define: { 'process.env.BASE_RPC': 'undefined', 'process.env.SEPOLIA_RPC': 'undefined', 'process.env.SERVICE_URL': 'undefined' },
  plugins: [noKeys, optionalCanary],
  logLevel: 'info',
})
