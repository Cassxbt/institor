import { createPublicClient, http } from 'viem'
import { sepolia } from 'viem/chains'
import { SEPOLIA_RPC, builderWallets, chains, fleet } from '../config.mjs'
import { accounts, mirrorOrNull as get } from '../hedera.mjs'
import { read } from '../ledger.mjs'
import { ownedAccounts } from '../ens/read.mjs'
import { buildBooks, usdPerHbar } from './books.mjs'
import { createLineage } from './lineage.mjs'

const isSystem = id => Number(id.split('.')[2]) <= 1000

export const pinnedRoots = () => new Set([...Object.values(accounts), ...builderWallets])

// An agent's Hedera scope is whatever its ENS name lists under accounts[295] with a verifying consent.
export async function hederaScope(label) {
  const client = createPublicClient({ chain: sepolia, transport: http(SEPOLIA_RPC) })
  const listed = await ownedAccounts(client, `${label}.${fleet.parent.name}`, chains.hedera)
  const ids = []
  for (const { account, verified } of listed) {
    if (!verified) continue
    const a = await get(`/accounts/${account}?transactions=false`)
    if (a) ids.push(a.account)
  }
  return ids
}

export async function transactionsOf(account) {
  const { created_timestamp } = await get(`/accounts/${account}?transactions=false`)
  const txs = []
  let path = `/transactions?account.id=${account}&limit=100&order=asc&timestamp=gte:${created_timestamp}`
  while (path) {
    const page = await get(path)
    txs.push(...page.transactions)
    path = page.links?.next?.replace('/api/v1', '')
  }
  return txs
}

// The network rate changes on the hour; one lookup per hour is enough.
export function rateLookup() {
  const cache = new Map()
  return ts => {
    const hour = Math.floor(Number(ts) / 3600)
    if (!cache.has(hour)) cache.set(hour, get(`/network/exchangerate?timestamp=${ts}`).then(usdPerHbar))
    return cache.get(hour)
  }
}

export async function booksOf(label) {
  const [account] = await hederaScope(label)
  if (!account) throw new Error(`${label}.${fleet.parent.name} lists no verified Hedera account`)
  const roots = pinnedRoots()
  const lineage = createLineage(get)
  const [txs, ledger] = await Promise.all([transactionsOf(account), read(label)])
  const rate = rateLookup()
  const rates = new Map(await Promise.all(txs.map(async t => [t.consensus_timestamp, await rate(t.consensus_timestamp)])))

  const counterparties = new Set()
  for (const t of txs) for (const e of [...(t.transfers ?? []), ...(t.token_transfers ?? [])]) if (!isSystem(e.account) && e.account !== account) counterparties.add(e.account)
  const traces = {}
  for (const a of counterparties) traces[a] = await lineage.trace(a, roots)

  const books = buildBooks({ agent: account, txs, ledger, isRelated: a => Boolean(traces[a]?.related), rateAt: ts => rates.get(ts) })
  return { label, account, ...books, ledger, roots: [...roots], traces }
}
