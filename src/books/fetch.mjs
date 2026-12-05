import { mirror } from '../hedera.mjs'
import { read } from '../ledger.mjs'
import { buildBooks, usdPerHbar } from './books.mjs'
import { createLineage } from './lineage.mjs'

const get = path => mirror(path).catch(e => (String(e).includes(': 404') ? null : Promise.reject(e)))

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
  return async ts => {
    const hour = Math.floor(Number(ts) / 3600)
    if (!cache.has(hour)) cache.set(hour, get(`/network/exchangerate?timestamp=${ts}`).then(usdPerHbar))
    return cache.get(hour)
  }
}

export async function booksOf({ account, label }, fleetAccounts) {
  const lineage = createLineage(get)
  const [txs, ledger, related] = await Promise.all([transactionsOf(account), read(label), lineage.relatedSet(fleetAccounts)])
  const rate = rateLookup()
  const rates = new Map(await Promise.all(txs.map(async t => [t.consensus_timestamp, await rate(t.consensus_timestamp)])))

  // Inbound payers outside the related set still get a lineage trace before they can count as revenue.
  const traced = new Map()
  for (const t of txs) for (const { account: a } of t.transfers ?? []) if (!related.has(a) && !traced.has(a) && Number(a.split('.')[2]) > 1000) traced.set(a, null)
  for (const a of traced.keys()) traced.set(a, await lineage.trace(a, related))

  const books = buildBooks({
    agent: account,
    txs,
    ledger,
    isRelated: a => related.has(a) || Boolean(traced.get(a)?.related),
    rateAt: ts => rates.get(ts),
  })
  return { ...books, ledger, related: [...related], traces: Object.fromEntries(traced) }
}
