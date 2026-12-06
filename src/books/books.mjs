// Rebuilds an agent's books from mirror-node transactions. Pure: every input is passed in, so the
// verifier page and the reaper run the same code over the same public data and get the same rows.

const USDC_HEDERA = '0.0.456858'
const TOKEN_USD_PER_UNIT = { [USDC_HEDERA]: 1e-6 }

// Node accounts, the fee collector and the staking reward accounts all sit at 0.0.1000 or below.
const isSystem = id => Number(id.split('.')[2]) <= 1000

export const usdPerHbar = rateResponse => rateResponse.current_rate.cent_equivalent / rateResponse.current_rate.hbar_equivalent / 100

export function normalizeTxId(id) {
  const m = /^(\d+\.\d+\.\d+)[@-](\d+)[.-](\d+)$/.exec(id)
  if (!m) throw new Error(`unrecognised transaction id ${id}`)
  return `${m[1]}-${m[2]}-${m[3].padStart(9, '0')}`
}

const payerOf = tx => tx.transaction_id.split('-')[0]

// A sale entry names its asset as x402 does: '0.0.0' for HBAR, the token id otherwise.
const assetOfSale = sale => (sale.asset === '0.0.0' ? 'HBAR' : sale.asset)

function movements(entries, agent, payer, fee) {
  let mine = 0n
  const others = new Map()
  for (const { account, amount } of entries) {
    const value = BigInt(amount)
    if (account === agent) mine += value
    else if (!isSystem(account)) others.set(account, (others.get(account) ?? 0n) + value)
  }
  if (fee) {
    if (payer === agent) mine += fee
    else if (others.has(payer)) others.set(payer, others.get(payer) + fee)
  }
  const counterparties = [...others].filter(([, v]) => v !== 0n && v < 0n === mine > 0n)
  return { mine, counterparties }
}

// Counterparties whose funding can affect the books: payers named on Hedera sale entries (plus any
// co-sender on those sale transactions) and recipients of outbound value from the agent.
export function traceTargets({ agent, txs, ledger, exclude = new Set() }) {
  const targets = new Set()
  const saleTxIds = new Set()
  for (const e of ledger) {
    if (e.type !== 'sale' || String(e.chain ?? '').startsWith('eip155')) continue
    if (typeof e.payer === 'string' && e.payer && !isSystem(e.payer) && !exclude.has(e.payer)) targets.add(e.payer)
    if (typeof e.tx === 'string') {
      try {
        saleTxIds.add(normalizeTxId(e.tx))
      } catch {}
    }
  }
  for (const tx of txs) {
    if (tx.result !== 'SUCCESS') continue
    const payer = payerOf(tx)
    const fee = BigInt(tx.charged_tx_fee ?? 0)
    const isSaleTx = saleTxIds.has(normalizeTxId(tx.transaction_id))
    const legs = [
      [tx.transfers ?? [], fee],
      ...[...Map.groupBy(tx.token_transfers ?? [], t => t.token_id).values()].map(entries => [entries, 0n]),
    ]
    for (const [entries, legFee] of legs) {
      const { mine, counterparties } = movements(entries, agent, payer, legFee)
      if (mine < 0n || (mine > 0n && isSaleTx)) {
        for (const [id] of counterparties) if (!exclude.has(id)) targets.add(id)
      }
    }
  }
  return [...targets]
}

// Splits the agent's net movement across the counterparties on the other side, in proportion to what
// each moved, so the rows for a transaction always sum to exactly what the agent gained or lost.
// Related counterparties are filled first, so a related payer cannot dilute its share behind an
// unrelated party moving money elsewhere in the same transaction.
function allocate(mine, counterparties, residualParty, isRelated) {
  const abs = x => (x < 0n ? -x : x)
  const sign = mine < 0n ? -1n : 1n
  let left = abs(mine)
  const shares = []
  const related = counterparties.filter(([id]) => isRelated(id))
  const others = counterparties.filter(([id]) => !isRelated(id))
  for (const [id, v] of related) {
    const take = abs(v) < left ? abs(v) : left
    shares.push([id, take])
    left -= take
  }
  const total = others.reduce((a, [, v]) => a + abs(v), 0n)
  const proRata = others.map(([id, v]) => [id, total > left ? (left * abs(v)) / total : abs(v)])
  if (total > left && proRata.length) {
    const largest = proRata.reduce((a, b) => (b[1] > a[1] ? b : a))
    largest[1] += left - proRata.reduce((a, [, v]) => a + v, 0n)
  }
  shares.push(...proRata)
  const out = shares.filter(([, v]) => v !== 0n).map(([id, v]) => [id, sign * v])
  const residual = abs(mine) - shares.reduce((a, [, v]) => a + v, 0n)
  if (residual > 0n) out.push([residualParty, sign * residual])
  return out
}

export function buildBooks({ agent, txs, ledger, isRelated, isUnverified = () => false, rateAt }) {
  const sales = new Map()
  const costs = new Map()
  const malformed = []
  for (const e of ledger.filter(e => e.type === 'sale' && !String(e.chain ?? '').startsWith('eip155'))) {
    const hasFields = typeof e.payer === 'string' && e.payer && typeof e.asset === 'string' && e.asset && e.amount != null && String(e.amount) !== ''
    if (!hasFields) {
      malformed.push(e)
      continue
    }
    try {
      const key = normalizeTxId(e.tx)
      if (sales.has(key)) malformed.push(e)
      else sales.set(key, e)
    } catch {
      malformed.push(e)
    }
  }
  for (const e of ledger.filter(e => e.type === 'cost' && !String(e.chain ?? '').startsWith('eip155') && typeof e.tx === 'string')) {
    try {
      const key = normalizeTxId(e.tx)
      if (!costs.has(key)) costs.set(key, e)
    } catch {}
  }
  const rows = []

  for (const tx of txs) {
    const payer = payerOf(tx)
    const fee = BigInt(tx.charged_tx_fee ?? 0)
    const rate = rateAt(tx.consensus_timestamp)
    const row = (kind, counterparty, asset, amount, usd, note) =>
      rows.push({ time: tx.consensus_timestamp, tx: tx.transaction_id, type: tx.name, kind, counterparty, asset, amount, usd, note })

    if (payer === agent && fee > 0n) row('cost', 'network fee', 'HBAR', -fee, -Number(fee) / 1e8 * rate)
    if (tx.result !== 'SUCCESS') continue

    const legs = [{ asset: 'HBAR', entries: tx.transfers ?? [], fee, usd: units => Number(units) / 1e8 * rate }]
    const byToken = Map.groupBy(tx.token_transfers ?? [], t => t.token_id)
    for (const [token, entries] of byToken) {
      const price = TOKEN_USD_PER_UNIT[token]
      legs.push({ asset: token, entries, fee: 0n, usd: units => (price ? Number(units) * price : 0), unpriced: !price })
    }

    for (const leg of legs) {
      const { mine, counterparties } = movements(leg.entries, agent, payer, leg.fee)
      if (mine === 0n) continue
      const residualParty = leg.entries.some(t => t.account === '0.0.800' && t.amount < 0) ? 'staking reward' : 'unknown'
      // Related-first only matters for money coming in; outgoing value is split pro rata.
      for (const [counterparty, amount] of allocate(mine, counterparties, residualParty, mine > 0n ? isRelated : () => false)) {
        const note = leg.unpriced ? 'unpriced token' : undefined
        if (amount > 0n) {
          const key = normalizeTxId(tx.transaction_id)
          const sale = sales.get(key)
          // The receipt must name this payer, this asset and exactly this amount (x402 exact scheme).
          const matched = !isRelated(counterparty) && sale?.payer === counterparty && assetOfSale(sale) === leg.asset && String(sale.amount) === String(amount)
          if (matched) sales.delete(key)
          const kind = isRelated(counterparty) ? 'intercompany' : matched ? (isUnverified(counterparty) ? 'unverified' : 'revenue') : 'unmatched'
          row(kind, counterparty, leg.asset, amount, leg.usd(amount), note)
        } else {
          const kind = isRelated(counterparty) ? 'intercompany' : 'cost'
          const cost = kind === 'cost' ? costs.get(normalizeTxId(tx.transaction_id)) : undefined
          const costMatches = cost && (!cost.asset || assetOfSale(cost) === leg.asset)
          const rowNote = note ?? (costMatches && cost.what && cost.vendor ? `${cost.what} from ${cost.vendor}${cost.sequence != null ? `, ledger #${cost.sequence}` : ''}` : undefined)
          row(kind, counterparty, leg.asset, amount, leg.usd(amount), rowNote)
        }
      }
    }
  }

  const sum = predicate => rows.filter(predicate).reduce((a, r) => a + r.usd, 0)
  const revenueUsd = sum(r => r.kind === 'revenue')
  const costUsd = 0 - sum(r => r.kind === 'cost')
  return {
    rows,
    malformed,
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
