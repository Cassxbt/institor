import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { buildBooks, normalizeTxId, usdPerHbar } from '../src/books/books.mjs'

const fixture = name => JSON.parse(readFileSync(new URL(`./fixtures/${name}`, import.meta.url)))
const CENSOR = '0.0.10977857'
const related = new Set(['0.0.10977549', '0.0.10977550', '0.0.10977857', '0.0.10977535'])
const rate = usdPerHbar(fixture('rate.json'))
const base = { agent: CENSOR, txs: fixture('censor-txs.json').transactions, ledger: [], isRelated: a => related.has(a), rateAt: () => rate }

test('exchange rate converts cents per hbar_equivalent to USD per HBAR', () => {
  assert.equal(rate, 135829 / 30000 / 100)
})

test('x402 transaction ids normalise to mirror-node form', () => {
  assert.equal(normalizeTxId('0.0.10571514@1796470000.123456789'), '0.0.10571514-1796470000-123456789')
  assert.equal(normalizeTxId('0.0.10571514-1796470000-123456789'), '0.0.10571514-1796470000-123456789')
})

test('censor genesis: seed is intercompany, spam is unmatched, the ledger fee is the only cost', () => {
  const { rows, totals } = buildBooks(base)
  const byKind = kind => rows.filter(r => r.kind === kind)
  assert.deepEqual(byKind('intercompany').map(r => [r.counterparty, r.amount]), [['0.0.10977549', 1_500_000_000n]])
  assert.deepEqual(byKind('unmatched').map(r => [r.counterparty, r.amount]), [['0.0.10231006', 1n]])
  assert.deepEqual(byKind('cost').map(r => [r.counterparty, r.amount]), [['network fee', -44_173_187n]])
  assert.equal(byKind('revenue').length, 0)
  assert.equal(totals.revenueUsd, 0)
  assert.ok(Math.abs(totals.costUsd - 0.44173187 * rate) < 1e-12)
  assert.equal(totals.netUsd, -totals.costUsd)
})

const sale = (overrides = {}) => ({
  consensus_timestamp: '1796470000.000000001',
  name: 'CRYPTOTRANSFER',
  result: 'SUCCESS',
  transaction_id: '0.0.10571514-1796469990-000000001',
  charged_tx_fee: 100000,
  transfers: [
    { account: '0.0.3', amount: 5000 },
    { account: '0.0.98', amount: 95000 },
    { account: '0.0.10571514', amount: -100000 },
    { account: '0.0.5555555', amount: -50_000_000 },
    { account: CENSOR, amount: 50_000_000 },
  ],
  token_transfers: [],
  ...overrides,
})
const saleEntry = { v: 1, type: 'sale', service: 'censor.check', tx: '0.0.10571514@1796469990.000000001', payer: '0.0.5555555', asset: '0.0.0', amount: '50000000' }

test('a facilitator-settled sale to an outside payer that matches the ledger is revenue', () => {
  const { rows, totals } = buildBooks({ ...base, txs: [sale()], ledger: [saleEntry] })
  assert.deepEqual(rows.map(r => [r.kind, r.counterparty, r.amount]), [['revenue', '0.0.5555555', 50_000_000n]])
  assert.ok(Math.abs(totals.revenueUsd - 0.5 * rate) < 1e-12)
  assert.equal(totals.costUsd, 0)
})

test('the same payment without a ledger entry is unmatched, and from a related payer it is intercompany', () => {
  assert.equal(buildBooks({ ...base, txs: [sale()], ledger: [] }).rows[0].kind, 'unmatched')
  const fromBuilder = sale({ transfers: sale().transfers.map(t => (t.account === '0.0.5555555' ? { ...t, account: '0.0.10977535' } : t)) })
  assert.equal(buildBooks({ ...base, txs: [fromBuilder], ledger: [{ ...saleEntry, payer: '0.0.10977535' }] }).rows[0].kind, 'intercompany')
})

test('failed transactions move nothing but their fee still costs the payer', () => {
  const failed = { ...fixture('censor-txs.json').transactions[3], result: 'INSUFFICIENT_PAYER_BALANCE' }
  const { rows } = buildBooks({ ...base, txs: [failed] })
  assert.deepEqual(rows.map(r => [r.kind, r.amount]), [['cost', -44_173_187n]])
})

test('outbound payments to outsiders are costs; to the fleet they are intercompany', () => {
  const pay = to => ({
    consensus_timestamp: '1796470100.000000001', name: 'CRYPTOTRANSFER', result: 'SUCCESS',
    transaction_id: `${CENSOR}-1796470090-000000001`, charged_tx_fee: 200000,
    transfers: [{ account: '0.0.98', amount: 200000 }, { account: CENSOR, amount: -10_200_000 }, { account: to, amount: 10_000_000 }],
    token_transfers: [],
  })
  assert.deepEqual(buildBooks({ ...base, txs: [pay('0.0.7777777')] }).rows.map(r => [r.kind, r.counterparty, r.amount]),
    [['cost', 'network fee', -200_000n], ['cost', '0.0.7777777', -10_000_000n]])
  assert.deepEqual(buildBooks({ ...base, txs: [pay('0.0.10977549')] }).rows.map(r => [r.kind, r.counterparty, r.amount]),
    [['cost', 'network fee', -200_000n], ['intercompany', '0.0.10977549', -10_000_000n]])
})

test('a payer who splits one payment between the agent and someone else is credited only the agent’s share', () => {
  const split = sale({ transfers: [
    { account: '0.0.98', amount: 100000 }, { account: '0.0.10571514', amount: -100000 },
    { account: '0.0.5555555', amount: -1_005_000_000 }, { account: CENSOR, amount: 50_000_000 }, { account: '0.0.6666666', amount: 955_000_000 },
  ] })
  const { rows } = buildBooks({ ...base, txs: [split], ledger: [saleEntry] })
  assert.deepEqual(rows.map(r => [r.kind, r.counterparty, r.amount]), [['revenue', '0.0.5555555', 50_000_000n]])
})

test('two payers into one transaction are allocated pro rata and sum to what the agent received', () => {
  const two = sale({ transfers: [
    { account: '0.0.98', amount: 100000 }, { account: '0.0.10571514', amount: -100000 },
    { account: '0.0.5555555', amount: -30_000_000 }, { account: '0.0.5555556', amount: -10_000_000 }, { account: CENSOR, amount: 40_000_000 },
  ] })
  const { rows } = buildBooks({ ...base, txs: [two], ledger: [] })
  assert.deepEqual(rows.map(r => [r.counterparty, r.amount]), [['0.0.5555555', 30_000_000n], ['0.0.5555556', 10_000_000n]])
})

test('rows reconcile with the agent’s net movement even when a system account pays it (staking reward)', () => {
  const reward = sale({ transaction_id: `${CENSOR}-1796470200-000000001`, transfers: [
    { account: '0.0.98', amount: 200000 }, { account: '0.0.800', amount: -7_000_000 }, { account: CENSOR, amount: 6_800_000 },
  ] })
  const { rows } = buildBooks({ ...base, txs: [reward] })
  assert.equal(rows.reduce((a, r) => a + r.amount, 0n), 6_800_000n)
  assert.deepEqual(rows.map(r => [r.kind, r.counterparty]), [['cost', 'network fee'], ['unmatched', 'staking reward']])
})

test('a malformed ledger entry is reported, not fatal', () => {
  const { rows, malformed } = buildBooks({ ...base, txs: [sale()], ledger: [{ type: 'sale' }, { type: 'sale', tx: '0xabc' }, saleEntry] })
  assert.equal(rows[0].kind, 'revenue')
  assert.equal(malformed.length, 2)
})

test('one ledger sale entry matches at most one inbound row, even when child records share its transaction id', () => {
  const child = sale({ consensus_timestamp: '1796470000.000000002' })
  const { rows } = buildBooks({ ...base, txs: [sale(), child], ledger: [saleEntry] })
  assert.deepEqual(rows.map(r => r.kind), ['revenue', 'unmatched'])
})

test('a related payer cannot launder its payment through a decoy in the same transaction', () => {
  const decoy = sale({ transfers: [
    { account: '0.0.98', amount: 100000 }, { account: '0.0.10571514', amount: -100000 },
    { account: '0.0.10977535', amount: -50_000_000 }, // the builder pays the agent
    { account: '0.0.5555555', amount: -950_000_000 }, // an outsider pays a third party
    { account: CENSOR, amount: 50_000_000 }, { account: '0.0.6666666', amount: 950_000_000 },
  ] })
  const { rows } = buildBooks({ ...base, txs: [decoy], ledger: [{ ...saleEntry, payer: '0.0.5555555' }] })
  assert.deepEqual(rows.map(r => [r.kind, r.counterparty, r.amount]), [['intercompany', '0.0.10977535', 50_000_000n]])
})

test('a matching sale from a payer whose funding cannot be verified is not revenue', () => {
  const { rows, totals } = buildBooks({ ...base, txs: [sale()], ledger: [saleEntry], isUnverified: a => a === '0.0.5555555' })
  assert.deepEqual(rows.map(r => r.kind), ['unverified'])
  assert.equal(totals.revenueUsd, 0)
  assert.ok(totals.unverifiedUsd > 0)
})

test('outbound payments split pro rata even when a related account also receives', () => {
  const pay = {
    consensus_timestamp: '1796470100.000000001', name: 'CRYPTOTRANSFER', result: 'SUCCESS',
    transaction_id: `${CENSOR}-1796470090-000000001`, charged_tx_fee: 0,
    transfers: [{ account: CENSOR, amount: -10_000_000 }, { account: '0.0.10977549', amount: 5_000_000 }, { account: '0.0.7777777', amount: 5_000_000 }],
    token_transfers: [],
  }
  assert.deepEqual(buildBooks({ ...base, txs: [pay] }).rows.map(r => [r.kind, r.counterparty, r.amount]), [['intercompany', '0.0.10977549', -5_000_000n], ['cost', '0.0.7777777', -5_000_000n]])
})

test('duplicate sale entries for the same tx keep the first and flag the duplicate as malformed', () => {
  const dup = { ...saleEntry, amount: '1' }
  const { rows, malformed, totals } = buildBooks({ ...base, txs: [sale()], ledger: [saleEntry, dup] })
  assert.equal(rows[0].kind, 'revenue')
  assert.ok(totals.revenueUsd > 0)
  assert.deepEqual(malformed, [dup])
})

test('sale entries missing payer, asset or amount are flagged as malformed', () => {
  const missing = [
    { type: 'sale', tx: saleEntry.tx, asset: '0.0.0', amount: '50000000' },
    { type: 'sale', tx: saleEntry.tx, payer: '0.0.5555555', amount: '50000000' },
    { type: 'sale', tx: saleEntry.tx, payer: '0.0.5555555', asset: '0.0.0' },
  ]
  const { rows, malformed, totals } = buildBooks({ ...base, txs: [sale()], ledger: missing })
  assert.equal(rows[0].kind, 'unmatched')
  assert.equal(totals.revenueUsd, 0)
  assert.equal(malformed.length, 3)
})

test('outbound Hedera payment matching a ledger cost entry is labelled with its vendor and sequence', () => {
  const rhizoPay = {
    consensus_timestamp: '1796520001.000000001',
    name: 'CRYPTOTRANSFER',
    result: 'SUCCESS',
    transaction_id: '0.0.10571514-1796520000-000000001',
    charged_tx_fee: 100000,
    transfers: [
      { account: '0.0.98', amount: 100000 },
      { account: '0.0.10571514', amount: -100000 },
      { account: CENSOR, amount: -6_316_833 },
      { account: '0.0.10976418', amount: 6_316_833 },
    ],
    token_transfers: [],
  }
  const costEntry = {
    type: 'cost',
    what: 'inference',
    chain: 'hedera:mainnet',
    tx: '0.0.10571514@1796520000.000000001',
    asset: '0.0.0',
    amount: '6316833',
    vendor: 'rhizo',
    sequence: 8,
  }
  const { rows } = buildBooks({ ...base, txs: [rhizoPay], ledger: [costEntry] })
  assert.deepEqual(rows.map(r => [r.kind, r.counterparty, r.asset, r.amount, r.note]), [
    ['cost', '0.0.10976418', 'HBAR', -6_316_833n, 'inference from rhizo, ledger #8'],
  ])
})
