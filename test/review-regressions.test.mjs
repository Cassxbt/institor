// Regressions for receipts, seed capital, lineage, scout and censor: each test reproduces a defect
// that was found, with the behaviour corrected.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { buildBooks } from '../src/books/books.mjs'
import { baseRows } from '../src/books/base.mjs'
import { seedOf, evaluate } from '../src/solvency.mjs'
import { check } from '../src/products/censor.mjs'
import { read as scoutRead } from '../src/products/scout.mjs'
import { createLineage } from '../src/books/lineage.mjs'

const agent = '0.0.2000', buyer = '0.0.3000', parent = '0.0.4000'
const tx = (extra = {}) => ({ transaction_id: '0.0.9000-100-000000001', consensus_timestamp: '101.000000001', result: 'SUCCESS', charged_tx_fee: 0, name: 'CRYPTOTRANSFER', transfers: [{ account: buyer, amount: -100_000_000 }, { account: agent, amount: 100_000_000 }], token_transfers: [], ...extra })
const sale = { type: 'sale', tx: '0.0.9000-100-000000001', payer: buyer, asset: '0.0.0', amount: '100000000', service: 'censor.check' }
const books = (txs, ledger = [sale]) => buildBooks({ agent, txs, ledger, isRelated: id => id === parent, rateAt: () => 1 })


test('a sale entry for the wrong asset or amount is not revenue', () => {
  const result = books([tx()], [{ ...sale, amount: '1', asset: '0.0.9999' }])
  assert.equal(result.totals.revenueUsd, 0)
  assert.equal(result.rows[0].kind, 'unmatched')
})

test('a dust leg in another asset cannot consume a USDC sale', () => {
  const result = books([tx({ transfers: [{ account: buyer, amount: -1 }, { account: agent, amount: 1 }], token_transfers: [{ token_id: '0.0.456858', account: buyer, amount: -1_000_000 }, { token_id: '0.0.456858', account: agent, amount: 1_000_000 }] })], [{ ...sale, asset: '0.0.456858', amount: '1000000' }])
  assert.equal(result.rows.find(r => r.asset === 'HBAR').kind, 'unmatched')
  assert.equal(result.rows.find(r => r.asset === '0.0.456858').kind, 'revenue')
  assert.equal(result.totals.revenueUsd, 1)
})

test('a matching sale of the right asset and amount is revenue', () => {
  assert.equal(books([tx()]).totals.revenueUsd, 1)
})

test('seed capital ends at the first outbound value, even when someone else paid the fee', () => {
  const seed = { chain: 'hedera:mainnet', kind: 'intercompany', counterparty: parent, amount: 100n, usd: 1, tx: 'seed', time: '1' }
  const spend = { chain: 'hedera:mainnet', kind: 'cost', counterparty: buyer, amount: -20n, usd: -0.2, tx: '0.0.9000-2-0', time: '2' }
  const topup = { ...seed, usd: 9, tx: 'topup', time: '3' }
  assert.equal(seedOf([seed, spend, topup], parent).usd, 1)
  assert.equal(evaluate({ rows: [seed, spend, topup], totals: { netUsd: -0.2 } }, parent).status, 'insolvent')
})

test('a Base transfer that differs from the declared sale amount is not revenue', () => {
  const address = '0x1111111111111111111111111111111111111111'
  const from = '0x2222222222222222222222222222222222222222'
  const rows = baseRows({ address, transfers: [{ tx: '0xaa', time: '1', from, to: address, value: 100_000_000n }], ledger: [{ type: 'sale', chain: 'eip155:8453', tx: '0xaa', payer: from, amount: '1', asset: 'usdc' }], isRelated: () => false })
  assert.equal(rows[0].kind, 'unmatched')
})

test('censor reports an unlinked payer as having no funding link found, not as earned revenue', async () => {
  const report = await check(agent, {
    get: async path => path.startsWith('/network/') ? { current_rate: { cent_equivalent: 100, hbar_equivalent: 1 } } : { transactions: [tx()] },
    lineage: { rootsFor: async () => new Set([agent]), trace: async () => ({ related: false, path: [buyer], hubs: [] }) },
  })
  assert.equal(report.payers[0].verdict, 'no funding link found')
  assert.equal(report.unlinkedUsd, 1)
  assert.equal(report.externalUsd, undefined)
  assert.match(report.method, /cannot tell a sale from a gift/)
})

test('scout pins every contract read to the block it records', async () => {
  const calls = []
  const r = await scoutRead({
    getBlockNumber: async () => 123n,
    readContract: async args => {
      calls.push(args)
      if (args.functionName === 'slot0') return [2n ** 96n, 0]
      if (args.functionName === 'decimals') return 8
      return [1n, 100_000_000n, 0n, BigInt(Math.floor(Date.now() / 1000)), 1n]
    },
  })
  assert.equal(r.block, '123')
  assert.ok(calls.length > 0 && calls.every(c => c.blockNumber === 123n))
})

test('a payer whose second-hop funding cannot be read is unverifiable, not independent', async () => {
  const intermediary = '0.0.5000'
  const get = async path => {
    if (path.startsWith('/accounts/')) return { created_timestamp: '1.000000000' }
    if (path.startsWith('/contracts/')) return null
    if (path.startsWith('/transactions?timestamp=')) return { transactions: [{ transaction_id: '0.0.2-1-0' }] }
    if (path.includes('&limit=100') && !path.includes('&order=asc')) return { transactions: [] }
    if (path.includes(`account.id=${buyer}&order=asc`)) return { transactions: [{ ...tx(), transfers: [{ account: intermediary, amount: -100000 }, { account: buyer, amount: 100000 }], transaction_id: `${buyer}-2-0` }], links: { next: null } }
    if (path.includes(`account.id=${intermediary}&order=asc`)) return { transactions: [{ ...tx(), transfers: [], transaction_id: '0.0.2-2-0' }], links: { next: `/api/v1/transactions?account.id=${intermediary}&order=asc&limit=100&page=next` } }
    throw new Error(path)
  }
  const lineage = createLineage(get)
  assert.equal((await lineage.fundingOf(intermediary)).complete, false)
  const verdict = await lineage.trace(buyer, new Set([parent]))
  assert.equal(verdict.related, false)
  assert.equal(verdict.unverifiable, true)
})
