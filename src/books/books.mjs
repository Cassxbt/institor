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

export function buildBooks({ agent, txs, ledger, isRelated, rateAt }) {
  const sales = new Map(
    ledger.filter(e => e.type === 'sale' && !String(e.chain ?? 'hedera').startsWith('eip155')).map(e => [normalizeTxId(e.tx), e]),
  )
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
      const parties = counterparties.length ? counterparties : [['unknown', -mine]]
      for (const [counterparty, theirs] of parties) {
        const amount = -theirs
        const note = leg.unpriced ? 'unpriced token' : undefined
        if (amount > 0n) {
          const sale = sales.get(normalizeTxId(tx.transaction_id))
          const kind = isRelated(counterparty) ? 'intercompany' : sale && sale.payer === counterparty ? 'revenue' : 'unmatched'
          row(kind, counterparty, leg.asset, amount, leg.usd(amount), note)
        } else {
          row(isRelated(counterparty) ? 'intercompany' : 'cost', counterparty, leg.asset, amount, leg.usd(amount), note)
        }
      }
    }
  }

  const sum = predicate => rows.filter(predicate).reduce((a, r) => a + r.usd, 0)
  const revenueUsd = sum(r => r.kind === 'revenue')
  const costUsd = 0 - sum(r => r.kind === 'cost')
  return {
    rows,
    totals: {
      revenueUsd,
      costUsd,
      netUsd: revenueUsd - costUsd,
      intercompanyInUsd: sum(r => r.kind === 'intercompany' && r.amount > 0n),
      intercompanyOutUsd: 0 - sum(r => r.kind === 'intercompany' && r.amount < 0n),
      unmatchedUsd: sum(r => r.kind === 'unmatched'),
    },
  }
}
