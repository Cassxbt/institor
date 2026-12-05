// The solvency rule from docs/SPEC.md. Seed capital is every HBAR transfer from the parent that arrived
// before the agent first paid for a transaction itself, each valued at the rate in force when it arrived.
// Losing more than LOSS_LIMIT of it is insolvency.

export const LOSS_LIMIT = 0.1
export const SPAWN_THRESHOLD = 0.1

export function seedOf(rows, parentAccount, agentAccount) {
  const firstAct = rows.find(r => r.kind === 'cost' && r.counterparty === 'network fee' && (!agentAccount || r.tx.startsWith(`${agentAccount}-`)))
  const before = r => !firstAct || Number(r.time) < Number(firstAct.time)
  const parts = rows.filter(r => r.chain === 'hedera:mainnet' && r.kind === 'intercompany' && r.counterparty === parentAccount && r.amount > 0n && before(r))
  return parts.length ? { usd: parts.reduce((a, r) => a + r.usd, 0), txs: parts.map(r => r.tx) } : null
}

export function evaluate({ totals, rows }, parentAccount, agentAccount) {
  const seed = seedOf(rows, parentAccount, agentAccount)
  if (!seed) return { status: 'unseeded' }
  const lossLimitUsd = seed.usd * LOSS_LIMIT
  const netUsd = totals.netUsd
  const status = netUsd < -lossLimitUsd ? 'insolvent' : netUsd > seed.usd * SPAWN_THRESHOLD ? 'may-spawn' : 'solvent'
  return { status, netUsd, lossLimitUsd, seedUsd: seed.usd, seedTxs: seed.txs, headroomUsd: netUsd + lossLimitUsd }
}
