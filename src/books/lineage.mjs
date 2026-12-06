// Is a payer the same money as the accounts we must exclude?
//
// An account's funding window runs from its creation to its first self-paid transaction, inclusive:
// the money it had before it could act, not its later customers. Every account that sent it real value
// in that window is a funder, and any funder that is a pinned root makes the payer related. The five
// largest funders are walked one more hop. Hubs (wallet providers, exchanges, relays) are not walked
// through, but their own funders are checked once, so an account dressed as a hub cannot hide who
// funded it. If the window cannot be read within the page budget, the payer is unverifiable.

export const DEPTH = 2
export const HUB_CREATIONS = 25
export const HUB_RECIPIENTS = 10
export const DUST_TINYBARS = 1000
const MAX_EXPANDED = 5
const MAX_PAGES = 5
// The mirror steps through history in 60-day windows; 48 covers all of Hedera mainnet since 2019.
const MAX_FETCHES = 48
const TTL_MS = 30 * 60 * 1000
const MEMO_LIMIT = 20_000

// Rough USD per smallest unit, used only to rank funders. Unpriced tokens rank last.
const PRICED_TOKENS = { '0.0.456858': 1e-6 }
const TINYBAR_USD = 5e-10
const DUST_TOKEN_USD = 0.001

const isSystem = id => Number(id.split('.')[2]) <= 1000
const payerOf = tx => tx.transaction_id.split('-')[0]

function inboundValue(tx, to) {
  const out = []
  const legs = [[tx.transfers ?? [], null], ...[...Map.groupBy(tx.token_transfers ?? [], t => t.token_id)].map(([k, v]) => [v, k])]
  for (const [entries, token] of legs) {
    const received = entries.filter(t => t.account === to).reduce((a, t) => a + t.amount, 0)
    if (received <= 0) continue
    const fee = token ? 0 : Number(tx.charged_tx_fee ?? 0)
    for (const t of entries) {
      if (t.account === to || isSystem(t.account)) continue
      const sent = Math.min(-(t.amount + (t.account === payerOf(tx) ? fee : 0)), received)
      if (sent <= 0) continue
      const usd = token ? sent * (PRICED_TOKENS[token] ?? 0) : sent * TINYBAR_USD
      if (!token && sent < DUST_TINYBARS) continue
      if (token && PRICED_TOKENS[token] && usd < DUST_TOKEN_USD) continue
      out.push([t.account, usd])
    }
  }
  return out
}

// The account has acted once it pays for a transaction, or once value leaves it (x402 payments are
// submitted by the facilitator, so an x402-only account may never pay a fee itself).
function acted(tx, id, createdAt) {
  if (tx.consensus_timestamp === createdAt) return false
  if (payerOf(tx) === id) return true
  if (tx.result !== 'SUCCESS') return false
  return [...(tx.transfers ?? []), ...(tx.token_transfers ?? [])].some(t => t.account === id && t.amount < 0)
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

  // { all: every funder in the window, ranked: largest first, initial: creator and first funder, complete }
  const fundingOf = id => once(`funding:${id}`, async () => {
    const empty = { all: [], ranked: [], initial: [], complete: true }
    const account = await get(`/accounts/${id}?transactions=false`)
    if (!account?.created_timestamp) return empty
    const creation = await get(`/transactions?timestamp=${account.created_timestamp}`)
    const creatorTx = creation?.transactions?.[0]
    const creator = creatorTx && payerOf(creatorTx) !== id && !isSystem(payerOf(creatorTx)) ? payerOf(creatorTx) : null

    const value = new Map()
    let firstFunder = null
    let complete = false
    // The mirror pages history in time windows, so pages can be empty; only pages with transactions
    // count toward the budget.
    let path = `/transactions?account.id=${id}&order=asc&limit=100&timestamp=gte:${account.created_timestamp}`
    for (let pages = 0, fetches = 0; pages < MAX_PAGES && fetches < MAX_FETCHES && path && !complete; fetches++) {
      const data = await get(path)
      const txs = data?.transactions ?? []
      if (txs.length) pages++
      for (const tx of txs) {
        if (tx.result === 'SUCCESS')
          for (const [sender, usd] of inboundValue(tx, id)) {
            firstFunder ??= sender
            value.set(sender, (value.get(sender) ?? 0) + usd)
          }
        if (acted(tx, id, account.created_timestamp)) {
          complete = true
          break
        }
      }
      path = data?.links?.next?.replace('/api/v1', '') ?? null
      if (!path) complete = true
    }
    // A contract never pays for a transaction itself; it is judged by its creator and what it received.
    if (!complete && (await get(`/contracts/${id}`))) complete = true

    const ranked = [...value].sort((a, b) => b[1] - a[1]).map(([s]) => s).filter(s => s !== id && s !== creator)
    const all = [...new Set([creator, ...ranked].filter(Boolean))]
    return {
      all,
      ranked: [creator, ...ranked].filter(Boolean).slice(0, MAX_EXPANDED),
      initial: [...new Set([creator, firstFunder].filter(f => f && f !== id))],
      complete,
    }
  })

  const fundersOf = async id => (await fundingOf(id)).ranked

  const isHub = id => once(`hub:${id}`, async () => {
    const page = await get(`/transactions?account.id=${id}&limit=100`)
    let creations = 0
    const recipients = new Set()
    for (const tx of page?.transactions ?? []) {
      if (tx.result !== 'SUCCESS' || payerOf(tx) !== id) continue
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
    let unverifiable = false
    const found = (node, via) => {
      const path = [via]
      for (let n = node; n; n = parent.get(n)) path.unshift(n)
      return { related: true, via, path, hubs }
    }

    let frontier = [id]
    for (let hop = 0; hop < DEPTH && frontier.length; hop++) {
      const fundings = await Promise.all(frontier.map(fundingOf))
      const fresh = []
      for (const [i, node] of frontier.entries()) {
        const f = fundings[i]
        // An unreadable funding window anywhere on the path leaves the answer open, not independent.
        if (!f.complete) unverifiable = true
        const hit = f.all.find(a => roots.has(a))
        if (hit) return found(node, hit)
        for (const funder of f.ranked) if (!parent.has(funder)) parent.set(funder, node), fresh.push(funder)
      }
      const hubFlags = await Promise.all(fresh.map(isHub))
      const hubbed = fresh.filter((_, i) => hubFlags[i])
      hubs.push(...hubbed)
      const behind = await Promise.all(hubbed.map(async h => [h, await fundingOf(h)]))
      for (const [h, hf] of behind) {
        const hit = hf.all.find(a => roots.has(a))
        if (hit) return found(h, hit)
      }
      if (behind.some(([, hf]) => !hf.complete)) unverifiable = true
      frontier = fresh.filter((_, i) => !hubFlags[i])
    }
    return { related: false, path: [id], hubs, ...(unverifiable && { unverifiable: true }) }
  }

  // For checking someone else's account: the account, its creator and its first funder, unless they are
  // hubs. Later senders are customers, even for a seller that never pays a fee itself.
  async function rootsFor(id) {
    const { initial } = await fundingOf(id)
    const hubs = await Promise.all(initial.map(isHub))
    return new Set([id, ...initial.filter((_, i) => !hubs[i])])
  }

  return { fundersOf, fundingOf, isHub, trace, rootsFor }
}
