// Bundles the browser verifier from the same modules the server uses. The key loader is swapped for a
// stub, so no key code can reach the browser.
import { build } from 'esbuild'

const noKeys = {
  name: 'no-keys',
  setup(b) {
    b.onResolve({ filter: /\/keys\.mjs$/ }, () => ({ path: new URL('../src/browser/no-keys.mjs', import.meta.url).pathname }))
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
  plugins: [noKeys],
  logLevel: 'info',
})
