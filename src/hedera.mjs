import { readFileSync } from 'node:fs'
import { AccountId, Client, PrivateKey } from '@hashgraph/sdk'

export const MIRROR = 'https://mainnet-public.mirrornode.hedera.com/api/v1'

export const accounts = {
  parent: '0.0.10977549',
  'agent-a': '0.0.10977550',
  'agent-b': '0.0.10977857',
}

const keys = () => JSON.parse(readFileSync(new URL('../.keys/agents.json', import.meta.url)))

export const evmAddress = role => keys()[role].evmAddress
export const privateKey = role => PrivateKey.fromStringECDSA(keys()[role].privateKey.slice(2))

export function client(role) {
  if (!accounts[role]) throw new Error(`${role} has no Hedera account id yet`)
  return Client.forMainnet().setOperator(AccountId.fromString(accounts[role]), privateKey(role))
}

export async function mirror(path, attempt = 0) {
  const res = await fetch(`${MIRROR}${path}`)
  if ((res.status === 429 || res.status >= 500) && attempt < 3) {
    await new Promise(r => setTimeout(r, 500 * 2 ** attempt))
    return mirror(path, attempt + 1)
  }
  if (!res.ok) throw new Error(`mirror ${path}: ${res.status}`)
  return res.json()
}

export const mirrorOrNull = path => mirror(path).catch(e => (String(e).endsWith(': 404') ? null : Promise.reject(e)))

export async function balanceOf(idOrEvm) {
  const d = await mirror(`/accounts/${idOrEvm}`).catch(() => null)
  return d ? { account: d.account, hbar: d.balance.balance / 1e8 } : null
}
