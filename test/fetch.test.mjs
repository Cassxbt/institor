import { test } from 'node:test'
import assert from 'node:assert/strict'
import { booksOf } from '../src/books/fetch.mjs'
import { usdc } from '../src/config.mjs'

const AGENT = '0.0.2000'
const BUILDER = '0.0.10977535'
const BUYER = '0.0.5555555'
const VENDOR = '0.0.6666666'

const hbarTx = (i, from, to, amount) => ({
  consensus_timestamp: `${1796470000 + i}.000000001`,
  transaction_id: `${from}-${1796470000 + i}-000000001`,
  name: 'CRYPTOTRANSFER',
  result: 'SUCCESS',
  charged_tx_fee: 0,
  transfers: [{ account: from, amount: -amount }, { account: to, amount }],
  token_transfers: [],
})

test('300 unsolicited senders trigger zero trace calls while sale payers and outbound counterparties are traced', async () => {
  const spam = Array.from({ length: 300 }, (_, i) => hbarTx(i + 1, `0.0.${700000 + i}`, AGENT, 5000))
  const traced = []
  const run = (txs, ledger) => booksOf('scout', {
    scopeOf: async () => ({ hedera: [AGENT], base: [] }),
    transactionsOf: async () => txs,
    readLedger: async () => ledger,
    rateLookup: () => async () => 0.05,
    usdcTransfers: async () => [],
    roots: new Set([BUILDER, AGENT]),
    evmRoots: new Set(),
    lineage: {
      trace: async id => {
        traced.push(id)
        return { related: false, path: [id], hubs: [] }
      },
    },
  })

  await run(spam, [])
  assert.deepEqual(traced, [])

  const saleTx = hbarTx(400, BUYER, AGENT, 20_000_000)
  const outTx = hbarTx(401, AGENT, VENDOR, 10_000_000)
  const ledger = [{ type: 'sale', service: 'scout.read', tx: saleTx.transaction_id, payer: BUYER, asset: '0.0.0', amount: '20000000' }]
  const books = await run([...spam, saleTx, outTx], ledger)
  assert.deepEqual(traced.sort(), [BUYER, VENDOR])
  assert.equal(books.rows.find(r => r.counterparty === BUYER).kind, 'revenue')
  assert.equal(books.rows.find(r => r.counterparty === VENDOR).kind, 'cost')
})

test('pinned roots and own scope accounts remain related even below dust without tracing', async () => {
  const dustUsdcTx = {
    consensus_timestamp: '1796471000.000000001',
    transaction_id: `0.0.10571514-1796471000-000000001`,
    name: 'CRYPTOTRANSFER',
    result: 'SUCCESS',
    charged_tx_fee: 0,
    transfers: [],
    token_transfers: [
      { token_id: usdc.hederaId, account: BUILDER, amount: -999 },
      { token_id: usdc.hederaId, account: AGENT, amount: 999 },
    ],
  }
  const ledger = [{ type: 'sale', service: 'scout.read', tx: dustUsdcTx.transaction_id, payer: BUILDER, asset: usdc.hederaId, amount: '999' }]
  const traced = []
  const books = await booksOf('scout', {
    scopeOf: async () => ({ hedera: [AGENT], base: [] }),
    transactionsOf: async () => [dustUsdcTx],
    readLedger: async () => ledger,
    rateLookup: () => async () => 0.05,
    usdcTransfers: async () => [],
    roots: new Set([BUILDER, AGENT]),
    evmRoots: new Set(),
    lineage: {
      trace: async id => {
        traced.push(id)
        return { related: id === BUILDER, path: [id], hubs: [] }
      },
    },
  })
  assert.deepEqual(traced, [])
  assert.equal(books.rows[0].kind, 'intercompany')
  assert.equal(books.totals.revenueUsd, 0)
})
