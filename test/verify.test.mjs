import { test } from 'node:test'
import assert from 'node:assert/strict'
import { VERDICTS, compareCached, dishonestClaim, ledgerAsOf, verifyAgent } from '../src/browser/verify.mjs'
import { buildBooks } from '../src/books/books.mjs'
import { booksOf } from '../src/books/fetch.mjs'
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

test('Hedera inference cost row from Rhizo matches identically between server booksOf and browser verifier', async () => {
  const agent = hederaAccounts['agent-a']
  const rhizo = '0.0.10976418'
  const seedTx = {
    consensus_timestamp: '100.000000001',
    transaction_id: `${hederaAccounts.parent}-100-000000001`,
    name: 'CRYPTOTRANSFER',
    result: 'SUCCESS',
    charged_tx_fee: 0,
    transfers: [{ account: hederaAccounts.parent, amount: -1_500_000_000 }, { account: agent, amount: 1_500_000_000 }],
    token_transfers: [],
  }
  const rhizoTx = {
    consensus_timestamp: '200.000000001',
    transaction_id: '0.0.10571514-200-000000001',
    name: 'CRYPTOTRANSFER',
    result: 'SUCCESS',
    charged_tx_fee: 100000,
    transfers: [
      { account: '0.0.98', amount: 100000 },
      { account: '0.0.10571514', amount: -100000 },
      { account: agent, amount: -6_316_833 },
      { account: rhizo, amount: 6_316_833 },
    ],
    token_transfers: [],
  }
  const ledger = [{ type: 'cost', what: 'inference', chain: 'hedera:mainnet', tx: '0.0.10571514@200.000000001', asset: '0.0.0', amount: '6316833', vendor: 'rhizo', sequence: 9 }]
  const txs = [seedTx, rhizoTx]
  const roots = new Set([hederaAccounts.parent, agent])

  const server = await booksOf('scout', {
    scopeOf: async () => ({ hedera: [agent], base: [] }),
    transactionsOf: async () => txs,
    readLedger: async () => ledger,
    rateLookup: () => async () => 0.05,
    usdcTransfers: async () => [],
    roots,
    evmRoots: new Set(),
    lineage: { trace: async id => ({ related: false, path: [id], hubs: [] }) },
  })
  const browserBooks = buildBooks({ agent, txs, ledger, isRelated: a => roots.has(a), rateAt: () => 0.05 })
  const browserRows = browserBooks.rows.map(r => ({ ...r, chain: 'hedera:mainnet' }))
  const serverRow = server.rows.find(r => r.counterparty === rhizo)
  const browserRow = browserRows.find(r => r.counterparty === rhizo)
  assert.equal(serverRow.kind, 'cost')
  assert.equal(serverRow.note, 'inference from rhizo, ledger #9')
  assert.equal(browserRow.note, serverRow.note)
  assert.equal(browserRow.amount, serverRow.amount)
  assert.equal(browserRow.usd, serverRow.usd)

  const seen = new Map()
  const claim = {
    scope: server.scope,
    rows: server.rows.map(r => ({ ...r, amount: r.amount.toString() })),
    totals: server.totals,
    verdict: { status: 'solvent', netUsd: server.totals.netUsd, lossLimitUsd: 0.075, seedUsd: 0.75 },
    at: new Date(300 * 1000).toISOString(),
  }
  await compareCached('scout', claim, { scope: server.scope, rows: browserRows, inScope: browserRows, totals: browserBooks.totals, unverifiable: new Set(), ensStatus: 'solvent' }, (id, s) => seen.set(id, s))
  assert.equal(seen.get('hedera').verdict, VERDICTS.ok)
  assert.equal(seen.get('totals').verdict, VERDICTS.ok)
})

test('ledgerAsOf excludes ledger entries written after claim.at so a mid-refresh sale causes no false mismatch', () => {
  const entries = [
    { type: 'sale', tx: '0.0.10571514@100.000000001', at: '100.500000000', sequence: 1 },
    { type: 'sale', tx: '0.0.10571514@200.000000001', at: '200.000000000', sequence: 2 },
    { type: 'sale', tx: '0.0.10571514@201.000000001', at: '201.000000001', sequence: 3 },
    { type: 'malformed', sequence: 4 },
  ]
  const filtered = ledgerAsOf(entries, 200)
  assert.deepEqual(filtered.map(e => e.sequence), [1, 2, 4])
})

test('verifyAgent handles null mirror account lookup and reports unavailable across dependent checks when ledgerOf fails', async () => {
  const agent = hederaAccounts['agent-a']
  const seen = new Map()
  const claim = {
    scope: { hedera: [agent], base: [fleetEvm['agent-a']] },
    rows: [{ time: '100', tx: 'seed', kind: 'intercompany', counterparty: hederaAccounts.parent, asset: 'HBAR', amount: '1500000000', usd: 0.75, chain: 'hedera:mainnet' }],
    totals: { revenueUsd: 0, costUsd: 0.01, netUsd: -0.01 },
    verdict: { status: 'solvent', netUsd: -0.01, lossLimitUsd: 0.075, seedUsd: 0.75, headroomUsd: 0.065 },
    at: new Date(200 * 1000).toISOString(),
  }
  const snapshot = await verifyAgent(
    'scout',
    claim,
    '0.0.10977861',
    (id, state) => seen.set(id, state),
    {
      ownedAccounts: async (_c, _n, chainId) =>
        Number(chainId) === 295
          ? [{ account: '0x0000000000000000000000000000000000000001', verified: true }, { account: '0x0000000000000000000000000000000000000002', verified: true }]
          : [{ account: fleetEvm['agent-a'], verified: true }],
      get: async path => (path.includes('000001') ? null : { account: agent }),
      ledgerOf: async () => { throw new Error('mirror 503') },
      ens: { getEnsText: async () => 'solvent' },
    },
  )
  assert.equal(snapshot, null)
  assert.equal(seen.get('scope').verdict, VERDICTS.ok)
  assert.equal(seen.get('hedera').verdict, VERDICTS.na)
  assert.match(seen.get('hedera').detail, /mirror 503/)
  assert.equal(seen.get('base').verdict, VERDICTS.na)
  assert.equal(seen.get('totals').verdict, VERDICTS.na)
  assert.equal(seen.get('solvency').verdict, VERDICTS.na)
  assert.equal(seen.get('lineage').verdict, VERDICTS.na)
  assert.doesNotMatch(seen.get('solvency').detail, /NaN/)
})

test('booksOf with asOf excludes post-snapshot Hedera txs, Base transfers, and HCS ledger entries', async () => {
  const agent = hederaAccounts['agent-a']
  const buyer = '0.0.5555555'
  const txs = [
    {
      consensus_timestamp: '100.000000001',
      transaction_id: `${hederaAccounts.parent}-100-000000001`,
      name: 'CRYPTOTRANSFER',
      result: 'SUCCESS',
      charged_tx_fee: 0,
      transfers: [{ account: hederaAccounts.parent, amount: -1_000_000_000 }, { account: agent, amount: 1_000_000_000 }],
      token_transfers: [],
    },
    {
      consensus_timestamp: '190.000000001',
      transaction_id: '0.0.10571514-190-000000001',
      name: 'CRYPTOTRANSFER',
      result: 'SUCCESS',
      charged_tx_fee: 0,
      transfers: [{ account: buyer, amount: -20_000_000 }, { account: agent, amount: 20_000_000 }],
      token_transfers: [],
    },
    {
      consensus_timestamp: '205.000000001',
      transaction_id: '0.0.10571514-205-000000001',
      name: 'CRYPTOTRANSFER',
      result: 'SUCCESS',
      charged_tx_fee: 0,
      transfers: [{ account: buyer, amount: -20_000_000 }, { account: agent, amount: 20_000_000 }],
      token_transfers: [],
    },
  ]
  const ledger = [
    { type: 'sale', tx: '0.0.10571514@190.000000001', payer: buyer, asset: '0.0.0', amount: '20000000', at: '201.000000000', sequence: 1 },
  ]
  const baseTransfers = [
    { tx: '0xpost', time: 205, from: fleetEvm['agent-a'], to: '0xe9030014f5dae217d0a152f02a043567b16c1abf', amount: 2000n },
  ]
  const out = await booksOf('scout', {
    asOf: 200,
    scopeOf: async () => ({ hedera: [agent], base: [fleetEvm['agent-a']] }),
    transactionsOf: async () => txs,
    readLedger: async () => ledger,
    rateLookup: () => async () => 0.05,
    usdcTransfers: async () => baseTransfers,
    roots: new Set([hederaAccounts.parent, agent]),
    evmRoots: new Set([fleetEvm.parent]),
    lineage: { trace: async id => ({ related: false, path: [id], hubs: [] }) },
  })
  // Post-asOf Hedera tx (205) and Base transfer (205) are excluded; the 190 payment has no ledger entry <= 200 so it stays unmatched, not revenue.
  assert.equal(out.rows.length, 2)
  assert.equal(out.totals.revenueUsd, 0)
  assert.equal(out.rows[1].kind, 'unmatched')
})

test('shut-down insolvent agent reports ens-gate recomputed and unseeded solvency formats without NaN', async () => {
  const seen = new Map()
  const rows = [
    { time: '100', tx: 'seed', kind: 'intercompany', counterparty: hederaAccounts.parent, asset: 'HBAR', amount: 700_000_000n, usd: 0.35, chain: 'hedera:mainnet' },
    { time: '200', tx: 'spend', kind: 'cost', counterparty: '0.0.10976418', asset: 'HBAR', amount: -100_000_000n, usd: -0.05, chain: 'hedera:mainnet' },
  ]
  const totals = { revenueUsd: 0, costUsd: 0.05, netUsd: -0.05 }
  const cached = { scope: { hedera: ['0.0.9990001'], base: [] }, rows, inScope: rows, totals, unverifiable: new Set(), ensStatus: 'insolvent' }
  const claim = {
    scope: cached.scope,
    rows: rows.map(r => ({ ...r, amount: r.amount.toString() })),
    totals,
    verdict: { status: 'insolvent', netUsd: -0.05, lossLimitUsd: 0.035, seedUsd: 0.35, headroomUsd: -0.015 },
    at: new Date(300 * 1000).toISOString(),
  }
  await compareCached('canary', claim, cached, (id, s) => seen.set(id, s))
  assert.equal(seen.get('ens-gate').verdict, VERDICTS.ok)
  assert.match(seen.get('ens-gate').detail, /insolvent/)

  const unseededSeen = new Map()
  const unseededCached = { scope: { hedera: ['0.0.9990001'], base: [] }, rows: [], inScope: [], totals: { revenueUsd: 0, costUsd: 0, netUsd: 0 }, unverifiable: new Set(), ensStatus: 'solvent' }
  const unseededClaim = { scope: unseededCached.scope, rows: [], totals: unseededCached.totals, verdict: { status: 'unseeded', netUsd: 0 }, at: new Date(300 * 1000).toISOString() }
  await compareCached('canary', unseededClaim, unseededCached, (id, s) => unseededSeen.set(id, s))
  assert.equal(unseededSeen.get('solvency').verdict, VERDICTS.ok)
  assert.doesNotMatch(unseededSeen.get('solvency').detail, /NaN/)
})
