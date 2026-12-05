import { buildBooks, usdPerHbar } from '../books/books.mjs'

const DUST_TINYBARS = 1000n
export const MAX_TRACED = 25
const CONCURRENCY = 8
const NOT_PAYERS = new Set(['unknown', 'staking reward'])

async function mapLimit(items, limit, fn) {
  const out = new Array(items.length)
  let next = 0
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (next < items.length) {
      const i = next++
      out[i] = await fn(items[i])
    }
  }))
  return out
}

// Who has been paying this account, and is any of it the account's own money coming back?
export async function check(account, { get, lineage, window = 100 }) {
  const [page, rate, roots] = await Promise.all([
    get(`/transactions?account.id=${account}&limit=${window}&order=desc`),
    get('/network/exchangerate').then(usdPerHbar),
    lineage.rootsFor(account),
  ])
  const transactions = page?.transactions ?? []
  const { rows } = buildBooks({ agent: account, txs: transactions, ledger: [], isRelated: id => roots.has(id), rateAt: () => rate })

  const payers = new Map()
  for (const r of rows.filter(r => r.amount > 0n && !NOT_PAYERS.has(r.counterparty))) {
    const p = payers.get(r.counterparty) ?? { payer: r.counterparty, payments: 0, usd: 0, smallest: r.amount, assets: new Set() }
    p.payments += 1
    p.usd += r.usd
    p.assets.add(r.asset)
    if (r.amount < p.smallest) p.smallest = r.amount
    payers.set(r.counterparty, p)
  }
  const ranked = [...payers.values()].sort((a, b) => b.usd - a.usd)
  const traced = await mapLimit(ranked.slice(0, MAX_TRACED), CONCURRENCY, p => lineage.trace(p.payer, roots))

  const out = ranked.map((p, i) => {
    const t = traced[i]
    const verdict = !t ? 'not traced' : t.related ? (t.via === account ? 'self' : 'related') : 'external'
    const dust = [...p.assets].every(a => a === 'HBAR') && p.smallest < DUST_TINYBARS
    return { payer: p.payer, verdict, dust, payments: p.payments, usd: round(p.usd), assets: [...p.assets], via: t?.via, path: t?.path, hubsSkipped: t?.hubs }
  })

  const usd = pred => round(out.filter(pred).reduce((a, p) => a + p.usd, 0))
  const total = usd(() => true)
  const external = usd(p => p.verdict === 'external' && !p.dust)
  return {
    account,
    window: { transactions: transactions.length, from: transactions.at(-1)?.consensus_timestamp ?? null, to: transactions[0]?.consensus_timestamp ?? null },
    roots: [...roots],
    inboundUsd: total,
    externalUsd: external,
    relatedUsd: usd(p => p.verdict === 'self' || p.verdict === 'related'),
    notTracedUsd: usd(p => p.verdict === 'not traced'),
    externalShare: total ? round(external / total) : null,
    payers: out,
    method: `Hedera mirror node only. Roots are the account and its direct non-hub funders. Each of the top ${MAX_TRACED} payers is traced two hops through every account that funded it; hubs (25+ accounts created or 10+ accounts paid) are not walked through. Dust under 1000 tinybars is flagged and excluded from the external total.`,
  }
}

const round = x => Math.round(x * 1e6) / 1e6
