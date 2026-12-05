import { buildBooks, usdPerHbar } from '../books/books.mjs'

const DUST_TINYBARS = 1000n

// Who has been paying this account, and is any of it the account paying itself?
export async function check(account, { get, lineage, window = 100 }) {
  const [{ transactions }, rate] = await Promise.all([
    get(`/transactions?account.id=${account}&limit=${window}&order=desc`),
    get('/network/exchangerate').then(usdPerHbar),
  ])
  const related = await lineage.relatedSet([account])
  const { rows } = buildBooks({ agent: account, txs: transactions, ledger: [], isRelated: id => related.has(id), rateAt: () => rate })

  const payers = new Map()
  for (const r of rows.filter(r => r.amount > 0n && r.counterparty !== 'unknown')) {
    const p = payers.get(r.counterparty) ?? { payer: r.counterparty, payments: 0, usd: 0, smallest: r.amount, assets: new Set() }
    p.payments += 1
    p.usd += r.usd
    p.assets.add(r.asset)
    if (r.amount < p.smallest) p.smallest = r.amount
    payers.set(r.counterparty, p)
  }

  const out = []
  for (const p of payers.values()) {
    const t = await lineage.trace(p.payer, related)
    const verdict = t.related ? (t.via === account ? 'self' : 'related') : 'external'
    const dust = [...p.assets].every(a => a === 'HBAR') && p.smallest < DUST_TINYBARS
    out.push({ payer: p.payer, verdict, dust, payments: p.payments, usd: round(p.usd), assets: [...p.assets], via: t.via, path: t.path, stop: t.stop })
  }
  out.sort((a, b) => b.usd - a.usd)

  const usd = pred => round(out.filter(pred).reduce((a, p) => a + p.usd, 0))
  const totalUsd = usd(() => true)
  return {
    account,
    window: { transactions: transactions.length, from: transactions.at(-1)?.consensus_timestamp ?? null, to: transactions[0]?.consensus_timestamp ?? null },
    relatedSet: [...related],
    inboundUsd: totalUsd,
    externalUsd: usd(p => p.verdict === 'external' && !p.dust),
    relatedUsd: usd(p => p.verdict !== 'external'),
    externalShare: totalUsd ? round(usd(p => p.verdict === 'external' && !p.dust) / totalUsd) : null,
    payers: out,
    method: 'Funding lineage from the Hedera mirror node: each payer is traced two hops through account creators, stopping at hubs that created 25+ accounts. Rule text: https://github.com/Cassxbt/institor/blob/main/docs/SPEC.md',
  }
}

const round = x => Math.round(x * 1e6) / 1e6
