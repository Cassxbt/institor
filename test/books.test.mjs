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
