// Who funded an account, and whether a payer's funding lineage reaches a related set.
// "Funder" is the payer of the transaction that created the account. Ancestors that have
// created many accounts (wallet providers, exchanges) are hubs: sharing one proves nothing.

export const HUB_THRESHOLD = 25
export const DEPTH = 2

export function createLineage(get) {
  const funders = new Map()
  const hubs = new Map()

  async function funderOf(id) {
    if (!funders.has(id)) {
      funders.set(id, (async () => {
        const account = await get(`/accounts/${id}?transactions=false`)
        if (!account?.created_timestamp) return null
        const { transactions } = await get(`/transactions?timestamp=${account.created_timestamp}`)
        const payer = transactions?.[0]?.transaction_id.split('-')[0]
        return payer && payer !== id ? payer : null
      })())
    }
    return funders.get(id)
  }

  async function isHub(id) {
    if (!hubs.has(id)) {
      hubs.set(id, (async () => {
        const { transactions } = await get(`/transactions?account.id=${id}&transactiontype=CRYPTOCREATEACCOUNT&limit=100`)
        return transactions.filter(t => t.transaction_id.startsWith(`${id}-`)).length >= HUB_THRESHOLD
      })())
    }
    return hubs.get(id)
  }

  // Returns the path walked, ending where it matched, hit a hub, or ran out of depth.
  async function trace(id, related) {
    const path = [id]
    if (related.has(id)) return { related: true, via: id, path }
    let current = id
    for (let hop = 0; hop < DEPTH; hop++) {
      const funder = await funderOf(current)
      if (!funder) return { related: false, stop: 'no funder', path }
      path.push(funder)
      if (related.has(funder)) return { related: true, via: funder, path }
      if (await isHub(funder)) return { related: false, stop: `hub ${funder}`, path }
      current = funder
    }
    return { related: false, stop: 'depth', path }
  }

  // The accounts themselves plus their non-hub ancestors.
  async function relatedSet(roots) {
    const set = new Set(roots)
    for (const root of roots) {
      let current = root
      for (let hop = 0; hop < DEPTH; hop++) {
        const funder = await funderOf(current)
        if (!funder || (await isHub(funder))) break
        set.add(funder)
        current = funder
      }
    }
    return set
  }

  return { funderOf, isHub, trace, relatedSet }
}
