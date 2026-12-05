// Is a payer the same money as the accounts we must exclude?
//
// An account's funders are its creator plus every account that sent it real value before it first
// paid for a transaction of its own: money that was there before it could act, not its later
// customers. A payer is related if a walk over funders, two hops deep, reaches a pinned root. Hubs
// (wallet providers, exchanges, relays) are not walked through, but their own funders are checked
// once, so an account dressed up as a hub cannot hide who funded it.

export const DEPTH = 2
export const HUB_CREATIONS = 25
export const HUB_RECIPIENTS = 10
export const DUST_TINYBARS = 1000
const MAX_FUNDERS = 5
const TTL_MS = 30 * 60 * 1000
const MEMO_LIMIT = 20_000

const isSystem = id => Number(id.split('.')[2]) <= 1000
const payerOf = tx => tx.transaction_id.split('-')[0]

// Rough USD weight, used only to rank funders: an HBAR tinybar and a 6-decimal stablecoin unit.
const weight = (amount, isToken) => (isToken ? amount * 1e-6 : amount * 5e-10)

function inboundValue(tx, to) {
  const out = []
  for (const [entries, isToken] of [[tx.transfers ?? [], false], [tx.token_transfers ?? [], true]]) {
    const received = entries.filter(t => t.account === to).reduce((a, t) => a + t.amount, 0)
    if (received <= 0) continue
    const fee = isToken ? 0 : Number(tx.charged_tx_fee ?? 0)
    for (const t of entries) {
      if (t.account === to || isSystem(t.account)) continue
      const sent = -(t.amount + (t.account === payerOf(tx) ? fee : 0))
      if (sent <= 0) continue
      if (!isToken && Math.min(sent, received) < DUST_TINYBARS) continue
      out.push([t.account, weight(Math.min(sent, received), isToken)])
    }
  }
  return out
}

export function createLineage(get) {
  const memo = new Map()
  const once = (key, fn) => {
    const hit = memo.get(key)
    if (hit && Date.now() - hit.at < TTL_MS) return hit.value
    if (memo.size > MEMO_LIMIT) memo.clear()
    const value = fn().catch(e => {
      memo.delete(key)
      throw e
    })
    memo.set(key, { at: Date.now(), value })
    return value
  }

  const fundersOf = id => once(`funders:${id}`, async () => {
    const account = await get(`/accounts/${id}?transactions=false`)
    if (!account?.created_timestamp) return []
    const [creation, history] = await Promise.all([
      get(`/transactions?timestamp=${account.created_timestamp}`),
      get(`/transactions?account.id=${id}&order=asc&limit=100&timestamp=gte:${account.created_timestamp}`),
    ])
    const creator = creation?.transactions?.[0] && payerOf(creation.transactions[0])
    const value = new Map()
    for (const tx of history?.transactions ?? []) {
      if (payerOf(tx) === id && tx.consensus_timestamp !== account.created_timestamp) break
      if (tx.result !== 'SUCCESS') continue
      for (const [sender, w] of inboundValue(tx, id)) value.set(sender, (value.get(sender) ?? 0) + w)
    }
    const ranked = [...value].sort((a, b) => b[1] - a[1]).map(([s]) => s)
    const funders = creator && creator !== id && !isSystem(creator) ? [creator, ...ranked.filter(s => s !== creator)] : ranked
    return funders.filter(f => f !== id).slice(0, MAX_FUNDERS)
  })

  const isHub = id => once(`hub:${id}`, async () => {
    const page = await get(`/transactions?account.id=${id}&limit=100`)
    let creations = 0
    const recipients = new Set()
    for (const tx of page?.transactions ?? []) {
      if (payerOf(tx) !== id) continue
      if (tx.name === 'CRYPTOCREATEACCOUNT') creations++
      for (const t of [...(tx.transfers ?? []), ...(tx.token_transfers ?? [])])
        if (t.amount > 0 && t.account !== id && !isSystem(t.account)) recipients.add(t.account)
    }
    return creations >= HUB_CREATIONS || recipients.size >= HUB_RECIPIENTS
  })

  async function trace(id, roots) {
    if (roots.has(id)) return { related: true, via: id, path: [id], hubs: [] }
    const parent = new Map([[id, null]])
    const hubs = []
    const found = (node, via) => {
      const path = [via]
      for (let n = node; n; n = parent.get(n)) path.unshift(n)
      return { related: true, via, path, hubs }
    }
    let frontier = [id]
    for (let hop = 0; hop < DEPTH && frontier.length; hop++) {
      const lists = await Promise.all(frontier.map(fundersOf))
      const fresh = []
      frontier.forEach((node, i) => {
        for (const funder of lists[i]) if (!parent.has(funder)) parent.set(funder, node), fresh.push(funder)
      })
      const direct = fresh.find(f => roots.has(f))
      if (direct) return found(parent.get(direct), direct)
      const hubFlags = await Promise.all(fresh.map(isHub))
      const hubbed = fresh.filter((_, i) => hubFlags[i])
      hubs.push(...hubbed)
      const behind = await Promise.all(hubbed.map(async h => [h, (await fundersOf(h)).find(f => roots.has(f))]))
      const hit = behind.find(([, f]) => f)
      if (hit) return found(hit[0], hit[1])
      frontier = fresh.filter((_, i) => !hubFlags[i])
    }
    return { related: false, path: [id], hubs }
  }

  // For checking someone else's account: the account plus its non-hub funders.
  async function rootsFor(id) {
    const funders = await fundersOf(id)
    const hubs = await Promise.all(funders.map(isHub))
    return new Set([id, ...funders.filter((_, i) => !hubs[i])])
  }

  return { fundersOf, isHub, trace, rootsFor }
}
