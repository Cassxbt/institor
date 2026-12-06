// Loads deployments/canary.json when present; returns null before the test agent is provisioned.
// Bundled into the browser verifier by scripts/build-web.mjs without pulling node:fs into the bundle.
import { existsSync, readFileSync } from 'node:fs'

const FILE = new URL('../deployments/canary.json', import.meta.url)

export function readCanaryDeployment() {
  if (!existsSync(FILE)) return null
  return JSON.parse(readFileSync(FILE, 'utf8'))
}

export const canaryDeployment = readCanaryDeployment()
