// The solvency rule from docs/SPEC.md. Seed capital is, on each chain, every transfer from the parent
// that arrived before the agent first spent anything on that chain, valued when it arrived. Losing
// more than LOSS_LIMIT of it is insolvency; earning more than SPAWN_THRESHOLD of it allows a spawn.

export const LOSS_LIMIT = 0.1
export const SPAWN_THRESHOLD = 0.1

export function seedOf(rows, parentAccount, agentAccount, parentEvm) {
  const parts = []
  for (const [chain, parent] of [['hedera:mainnet', parentAccount], ['eip155:8453', parentEvm]]) {
    if (!parent) continue
    const onChain = rows.filter(r => r.chain === chain)
    const firstSpend = onChain.find(r =>
      chain === 'hedera:mainnet' ? r.kind === 'cost' && r.counterparty === 'network fee' && (!agentAccount || r.tx.startsWith(`${agentAccount}-`)) : r.amount < 0n,
    )
    const before = r => !firstSpend || Number(r.time) < Number(firstSpend.time)
    parts.push(...onChain.filter(r => r.kind === 'intercompany' && r.counterparty.toLowerCase() === parent.toLowerCase() && r.amount > 0n && before(r)))
  }
  return parts.length ? { usd: parts.reduce((a, r) => a + r.usd, 0), txs: parts.map(r => r.tx) } : null
}

export function evaluate({ totals, rows }, parentAccount, agentAccount, parentEvm) {
  const seed = seedOf(rows, parentAccount, agentAccount, parentEvm)
  if (!seed) return { status: 'unseeded', netUsd: totals.netUsd }
  const lossLimitUsd = seed.usd * LOSS_LIMIT
  const netUsd = totals.netUsd
  const status = netUsd < -lossLimitUsd ? 'insolvent' : netUsd > seed.usd * SPAWN_THRESHOLD ? 'may-spawn' : 'solvent'
  return { status, netUsd, lossLimitUsd, seedUsd: seed.usd, seedTxs: seed.txs, headroomUsd: netUsd + lossLimitUsd }
}
