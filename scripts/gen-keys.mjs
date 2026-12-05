import { generatePrivateKey, privateKeyToAccount } from 'viem/accounts'
import { writeFileSync, existsSync } from 'node:fs'
const out = process.argv[2]
if (existsSync(out)) { console.error('refusing to overwrite', out); process.exit(1) }
const roles = ['parent', 'agent-a', 'agent-b']
const keys = {}
for (const r of roles) {
  const pk = generatePrivateKey()
  keys[r] = { privateKey: pk, evmAddress: privateKeyToAccount(pk).address }
}
writeFileSync(out, JSON.stringify(keys, null, 2), { mode: 0o600 })
for (const r of roles) console.log(r.padEnd(8), keys[r].evmAddress)
