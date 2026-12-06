import { test } from 'node:test'
import assert from 'node:assert/strict'
import { VERDICTS, compareCached, dishonestClaim } from '../src/browser/verify.mjs'
import { fleetEvm, hederaAccounts } from '../src/config.mjs'

test('dishonestClaim inflates totals and flips solvency verdict, and compareCached catches both without network calls', async () => {
  const seedRow = {
    time: '100',
    tx: '0.0.10977549-100-000000001',
    kind: 'intercompany',
    counterparty: hederaAccounts.parent,
    asset: 'HBAR',
    amount: 1_500_000_000n,
    usd: 1.5,
    chain: 'hedera:mainnet',
  }
  const costRow = {
    time: '200',
    tx: '0xabc',
    kind: 'cost',
    counterparty: '0xe9030014f5dae217d0a152f02a043567b16c1abf',
    asset: 'USDC (Base)',
    amount: -2000n,
    usd: -0.002,
    chain: 'eip155:8453',
  }
  const rows = [seedRow, costRow]
  const totals = { revenueUsd: 0, costUsd: 0.002, netUsd: -0.002 }
  const cached = {
    scope: { hedera: [hederaAccounts['agent-b']], base: [fleetEvm['agent-b']] },
    rows,
    inScope: rows,
    totals,
    unverifiable: new Set(),
    ensStatus: 'solvent',
  }
  const claim = {
    scope: cached.scope,
    rows: rows.map(r => ({ ...r, amount: r.amount.toString() })),
    totals,
    verdict: { status: 'solvent', netUsd: -0.002, lossLimitUsd: 0.15, seedUsd: 1.5, headroomUsd: 0.148 },
    at: new Date(300 * 1000).toISOString(),
  }

  const lie = dishonestClaim(claim, cached)
  assert.equal(lie.totals.revenueUsd, 1)
  assert.equal(lie.verdict.status, 'may-spawn')

  const seen = new Map()
  await compareCached('censor', lie, cached, (id, state) => seen.set(id, state))
  assert.equal(seen.get('scope').verdict, VERDICTS.ok)
  assert.equal(seen.get('hedera').verdict, VERDICTS.ok)
  assert.equal(seen.get('base').verdict, VERDICTS.ok)
  assert.equal(seen.get('totals').verdict, VERDICTS.bad)
  assert.equal(seen.get('solvency').verdict, VERDICTS.bad)
  assert.match(seen.get('solvency').detail, /may-spawn/)
})
