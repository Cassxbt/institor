// Is a payer the same money as the accounts we must exclude? An account's funders are its creator
// plus every account that sent it value (HBAR or tokens) in its first 100 transactions. A payer is
// related if a breadth-first walk over funders, two hops deep, reaches a pinned root. Hubs (wallet
// providers, exchanges, relays) are recorded but not walked through: sharing one proves nothing.

export const DEPTH = 2
export const HUB_CREATIONS = 25
export const HUB_RECIPIENTS = 10
const MAX_FUNDERS = 3

const isSystem = id => Number(id.split('.')[2]) <= 1000
const payerOf = tx => tx.transaction_id.split('-')[0]

function senders(tx, to) {
  const out = []
  for (const leg of [tx.transfers ?? [], tx.token_transfers ?? []]) {
    if (!leg.some(t => t.account === to && t.amount > 0)) continue
    const fee = leg === tx.transfers ? Number(tx.charged_tx_fee ?? 0) : 0
    for (const t of leg) {
      const net = t.amount + (t.account === payerOf(tx) ? fee : 0)
      if (t.account !== to && !isSystem(t.account) && net < 0) out.push(t.account)
    }
  }
  return out
}

export function createLineage(get) {
  const memo = new Map()
  const once = (key, fn) => {
    if (!memo.has(key)) memo.set(key, fn())
    return memo.get(key)
  }

  const fundersOf = id => once(`funders:${id}`, async () => {
    const account = await get(`/accounts/${id}?transactions=false`)
    if (!account?.created_timestamp) return []
    const page = await get(`/transactions?account.id=${id}&order=asc&limit=100&timestamp=gte:${account.created_timestamp}`)
    const found = new Set()
    for (const tx of page?.transactions ?? []) {
      if (tx.consensus_timestamp === account.created_timestamp && payerOf(tx) !== id) found.add(payerOf(tx))
      if (tx.result === 'SUCCESS') for (const s of senders(tx, id)) found.add(s)
    }
    found.delete(id)
    return [...found].filter(a => !isSystem(a))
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
    let frontier = [id]
    for (let hop = 0; hop < DEPTH && frontier.length; hop++) {
      const next = []
      for (const node of frontier) {
        for (const funder of (await fundersOf(node)).slice(0, MAX_FUNDERS)) {
          if (parent.has(funder)) continue
          parent.set(funder, node)
          if (roots.has(funder)) {
            const path = [funder]
            for (let n = node; n; n = parent.get(n)) path.unshift(n)
            return { related: true, via: funder, path, hubs }
          }
          if (await isHub(funder)) hubs.push(funder)
          else next.push(funder)
        }
      }
      frontier = next
    }
    return { related: false, path: [id], hubs }
  }

  // For checking someone else's account: the account plus its direct, non-hub funders.
  async function rootsFor(id) {
    const roots = new Set([id])
    for (const f of await fundersOf(id)) if (!(await isHub(f))) roots.add(f)
    return roots
  }

  return { fundersOf, isHub, trace, rootsFor }
}
