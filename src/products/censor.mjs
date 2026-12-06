import { buildBooks, usdPerHbar } from '../books/books.mjs'
import { mapLimit } from '../util.mjs'

const DUST_TINYBARS = 1000n
export const MAX_TRACED = 25
const CONCURRENCY = 8
const NOT_PAYERS = new Set(['unknown', 'staking reward'])

// Who has been paying this account, and is any of it the account's own money coming back?
export async function check(account, { get, lineage, window = 100 }) {
  const [page, rate, roots] = await Promise.all([
    get(`/transactions?account.id=${account}&limit=${window}&order=desc`),
    get('/network/exchangerate').then(usdPerHbar),
    lineage.rootsFor(account),
  ])
  const transactions = page?.transactions ?? []
  const { rows } = buildBooks({ agent: account, txs: transactions, ledger: [], isRelated: id => roots.has(id), rateAt: () => rate })

  // Dust is judged per payment: a payer's dust is set aside, its real payments still count.
  const payers = new Map()
  for (const r of rows.filter(r => r.amount > 0n && !NOT_PAYERS.has(r.counterparty))) {
    const p = payers.get(r.counterparty) ?? { payer: r.counterparty, payments: 0, dustPayments: 0, usd: 0, assets: new Set() }
    if (r.asset === 'HBAR' && r.amount < DUST_TINYBARS) p.dustPayments += 1
    else {
      p.payments += 1
      p.usd += r.usd
      p.assets.add(r.asset)
    }
    payers.set(r.counterparty, p)
  }
  const ranked = [...payers.values()].sort((a, b) => b.usd - a.usd)
  const traced = await mapLimit(ranked.slice(0, MAX_TRACED), CONCURRENCY, p => lineage.trace(p.payer, roots))

  const out = ranked.map((p, i) => {
    const t = traced[i]
    const verdict = !t ? 'not traced' : t.related ? (t.via === account ? 'self' : 'related') : t.unverifiable ? 'unverified' : 'no funding link found'
    const dust = p.payments === 0
    return { payer: p.payer, verdict, dust, payments: p.payments, dustPayments: p.dustPayments, usd: round(p.usd), assets: [...p.assets], via: t?.via, path: t?.path, hubsSkipped: t?.hubs }
  })

  const usd = pred => round(out.filter(pred).reduce((a, p) => a + p.usd, 0))
  const total = usd(() => true)
  const unlinked = usd(p => p.verdict === 'no funding link found' && !p.dust)
  return {
    account,
    window: { transactions: transactions.length, from: transactions.at(-1)?.consensus_timestamp ?? null, to: transactions[0]?.consensus_timestamp ?? null },
    roots: [...roots],
    inboundUsd: total,
    unlinkedUsd: unlinked,
    relatedUsd: usd(p => p.verdict === 'self' || p.verdict === 'related'),
    notTracedUsd: usd(p => p.verdict === 'not traced'),
    unverifiedUsd: usd(p => p.verdict === 'unverified'),
    unlinkedShare: total ? round(unlinked / total) : null,
    payers: out,
    method: `Hedera mirror node only. Roots are the account, its creator and its first funder, unless they are hubs. Each of the top ${MAX_TRACED} payers is traced through the accounts that funded it before it first acted, two hops deep; hubs (25+ accounts created or 10+ accounts paid) are not walked through, and a payer whose funding cannot be read is unverified. Dust under 1000 tinybars is flagged and excluded from the unlinked total. It reads only the latest ${window} transactions, values them at today's exchange rate, and shows who funded each payer: it cannot tell a sale from a gift, a refund or a loan, and no funding link found is not proof of independence.`,
  }
}

const round = x => Math.round(x * 1e6) / 1e6
