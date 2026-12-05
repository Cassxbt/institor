import { existsSync, readFileSync } from 'node:fs'

// Hosted: INSTITOR_KEYS holds only the agents' keys, never the parent's. Local: the git-ignored file.
const FILE = new URL('../.keys/agents.json', import.meta.url)

let cache
export function keys() {
  cache ??= process.env.INSTITOR_KEYS ? JSON.parse(process.env.INSTITOR_KEYS) : existsSync(FILE) ? JSON.parse(readFileSync(FILE)) : {}
  return cache
}

export function keyOf(role) {
  const k = keys()[role]
  if (!k) throw new Error(`no key for ${role} in this environment`)
  return k
}
