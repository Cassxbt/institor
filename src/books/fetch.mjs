import { createPublicClient, http } from 'viem'
import { sepolia } from 'viem/chains'
import { BASE_GENESIS_BLOCK, SEPOLIA_RPC, builderWallets, chains, fleet, fleetEvm, usdc } from '../config.mjs'
import { accounts, mirrorOrNull as get } from '../hedera.mjs'
import { mapLimit } from '../util.mjs'
import { read } from '../ledger.mjs'
import { ownedAccounts } from '../ens/read.mjs'
import { buildBooks, usdPerHbar } from './books.mjs'
import { baseRows, usdcTransfers } from './base.mjs'
import { createLineage } from './lineage.mjs'

const isSystem = id => Number(id.split('.')[2]) <= 1000
const DUST_TINYBARS = 1000
const TRACE_CONCURRENCY = 8

export const pinnedRoots = () => new Set([...Object.values(accounts), ...builderWallets.hedera])
export const pinnedEvm = () => new Set([...Object.values(fleetEvm), ...builderWallets.evm])

// An agent's scope is whatever its ENS name lists under accounts[295] and accounts[8453] with a
// consent proof that verifies. Hedera entries are EVM aliases, resolved to account ids on the mirror.
export async function scopeOf(label) {
  const client = createPublicClient({ chain: sepolia, transport: http(SEPOLIA_RPC) })
  const name = `${label}.${fleet.parent.name}`
  const [hedera, base] = await Promise.all([ownedAccounts(client, name, chains.hedera), ownedAccounts(client, name, chains.base)])
  const ids = []
  for (const { account, verified } of hedera) {
    if (!verified) continue
    const a = await get(`/accounts/${account}?transactions=false`)
    if (a) ids.push(a.account)
  }
  return { hedera: ids, base: base.filter(a => a.verified).map(a => a.account) }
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
  const scope = await scopeOf(label)
  if (!scope.hedera.length) throw new Error(`${label}.${fleet.parent.name} lists no verified Hedera account`)
  const roots = pinnedRoots()
  const evmRoots = pinnedEvm()
  const lineage = createLineage(get)
  const ledger = await read(label)
  const rate = rateLookup()
  const rows = []
  const malformed = []
  const traces = {}

  for (const account of scope.hedera) {
    const txs = await transactionsOf(account)
    const rates = new Map(await Promise.all(txs.map(async t => [t.consensus_timestamp, await rate(t.consensus_timestamp)])))
    // Senders of nothing but dust or unpriced tokens cannot be revenue, so they are not traced: a spam
    // flood or a token airdrop costs nothing.
    const largest = new Map()
    for (const t of txs)
      for (const e of [...(t.transfers ?? []), ...(t.token_transfers ?? [])])
        if (!isSystem(e.account) && !scope.hedera.includes(e.account))
          largest.set(e.account, Math.max(largest.get(e.account) ?? 0, e.token_id ? (e.token_id === usdc.hederaId && Math.abs(e.amount) >= 1000 ? DUST_TINYBARS : 0) : Math.abs(e.amount)))
    const toTrace = [...largest].filter(([, v]) => v >= DUST_TINYBARS).map(([a]) => a)
    await mapLimit(toTrace, TRACE_CONCURRENCY, async a => (traces[a] = await lineage.trace(a, roots)))
    const books = buildBooks({
      agent: account,
      txs,
      ledger,
      isRelated: a => Boolean(traces[a]?.related),
      isUnverified: a => Boolean(traces[a]?.unverifiable),
      rateAt: ts => rates.get(ts),
    })
    rows.push(...books.rows.map(r => ({ ...r, chain: 'hedera:mainnet', account })))
    malformed.push(...books.malformed)
  }
  for (const address of scope.base) {
    const transfers = await usdcTransfers(address, BASE_GENESIS_BLOCK)
    rows.push(...baseRows({ address, transfers, ledger, isRelated: a => evmRoots.has(a.toLowerCase()), malformed }).map(r => ({ ...r, account: address })))
  }
  rows.sort((a, b) => Number(a.time) - Number(b.time))

  const sum = predicate => rows.filter(predicate).reduce((a, r) => a + r.usd, 0)
  const revenueUsd = sum(r => r.kind === 'revenue')
  const costUsd = 0 - sum(r => r.kind === 'cost')
  return {
    label,
    scope,
    rows,
    malformed: [...new Set(malformed)],
    ledger,
    roots: [...roots, ...evmRoots],
    traces,
    totals: {
      revenueUsd,
      costUsd,
      netUsd: revenueUsd - costUsd,
      intercompanyInUsd: sum(r => r.kind === 'intercompany' && r.amount > 0n),
      intercompanyOutUsd: 0 - sum(r => r.kind === 'intercompany' && r.amount < 0n),
      unmatchedUsd: sum(r => r.kind === 'unmatched'),
      unverifiedUsd: sum(r => r.kind === 'unverified'),
    },
  }
}
