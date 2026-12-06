import { test } from 'node:test'
import assert from 'node:assert/strict'
import { baseRows, usdcTransfers } from '../src/books/base.mjs'
import { usdc } from '../src/config.mjs'

const CENSOR = '0x690932b5EC8c7A6078e3d106a1F90D3742B0B788'
const PARENT = '0xba9471bd0ead852afd9c573f656645df24c1f46a'
const BLOCKRUN = '0xe9030014f5dae217d0a152f02a043567b16c1abf'
const related = new Set([PARENT, CENSOR.toLowerCase(), '0xaf8d76bc8f7293e579f319e4d4fd751ce324a6a9'])
const isRelated = a => related.has(a)

// The two real transfers on censor's Base wallet so far.
const real = [
  { tx: '0xd9d141a40e8249e10949fa6ff4a4f04072a7331d0819257e69af58869fbb0a9f', time: '1', from: PARENT, to: CENSOR.toLowerCase(), value: 900000n },
  { tx: '0x5f60e2aef614db3316c4eb0cf207ae0f283d8a27aea146a1e5c3bc7458d238fe', time: '2', from: CENSOR.toLowerCase(), to: BLOCKRUN, value: 2000n },
]

test('censor on Base: capital from the parent is intercompany, the BlockRun payment is a cost', () => {
  const rows = baseRows({ address: CENSOR, transfers: real, ledger: [], isRelated })
  assert.deepEqual(rows.map(r => [r.kind, r.counterparty, r.amount]), [['intercompany', PARENT, 900000n], ['cost', BLOCKRUN, -2000n]])
})

test('a Base sale counts as revenue only with a matching ledger entry from an unrelated payer, once', () => {
  const buyer = '0x1111111111111111111111111111111111111111'
  const sale = { tx: '0xaa', time: '3', from: buyer, to: CENSOR, value: 20000n }
  const entry = { type: 'sale', chain: 'eip155:8453', tx: '0xAA', payer: buyer, asset: 'usdc', amount: '20000' }
  assert.equal(baseRows({ address: CENSOR, transfers: [sale], ledger: [entry], isRelated })[0].kind, 'revenue')
  assert.equal(baseRows({ address: CENSOR, transfers: [sale], ledger: [], isRelated })[0].kind, 'unmatched')
  const fromBuilder = { ...sale, from: '0xaf8d76bc8f7293e579f319e4d4fd751ce324a6a9' }
  assert.equal(baseRows({ address: CENSOR, transfers: [fromBuilder], ledger: [{ ...entry, payer: fromBuilder.from }], isRelated })[0].kind, 'intercompany')
})

test('usdcTransfers fetches many windows concurrently (up to 4) and preserves block/log order', async () => {
  const fromBlock = 1_000_000n
  const head = fromBlock + 500_000n
  let active = 0
  let maxActive = 0
  const client = {
    getBlockNumber: async () => head,
    getLogs: async ({ args, fromBlock: start }) => {
      // Only incoming queries sleep so window concurrency is measured cleanly across windows.
      if (args.to) {
        active++
        maxActive = Math.max(maxActive, active)
        // Reverse delay order so later windows finish earlier and sorting is exercised.
        const idx = Number((start - fromBlock) / 50_000n)
        await new Promise(r => setTimeout(r, (12 - idx) * 4))
        active--
        return [
          { blockNumber: start + 10n, logIndex: 2, transactionHash: `0x${idx.toString(16).padStart(2, '0')}b`, args: { from: PARENT, to: CENSOR, value: BigInt(idx + 1) } },
          { blockNumber: start + 10n, logIndex: 1, transactionHash: `0x${idx.toString(16).padStart(2, '0')}a`, args: { from: PARENT, to: CENSOR, value: BigInt(idx + 100) } },
        ]
      }
      return []
    },
    getBlock: async ({ blockNumber }) => ({ timestamp: blockNumber + 1000n }),
  }
  const rows = await usdcTransfers(CENSOR, fromBlock, client)
  assert.ok(maxActive > 1 && maxActive <= 4, `expected concurrency in 2..4, got ${maxActive}`)
  assert.equal(rows.length, 22)
  for (let i = 1; i < rows.length; i++) {
    const prev = rows[i - 1], cur = rows[i]
    assert.ok(prev.block < cur.block || (prev.block === cur.block && prev.logIndex < cur.logIndex))
  }
})

test('Base sale receipts require Base USDC asset and flag entries missing fields as malformed', () => {
  const buyer = '0x1111111111111111111111111111111111111111'
  const transfer = { tx: '0xbb', time: '4', from: buyer, to: CENSOR, value: 50000n }

  const wrongAsset = baseRows({ address: CENSOR, transfers: [transfer], ledger: [{ type: 'sale', chain: 'eip155:8453', tx: '0xbb', payer: buyer, asset: 'not-usdc', amount: '50000' }], isRelated })
  assert.equal(wrongAsset[0].kind, 'unmatched')

  const byAddress = baseRows({ address: CENSOR, transfers: [transfer], ledger: [{ type: 'sale', chain: 'eip155:8453', tx: '0xbb', payer: buyer, asset: usdc.base.toLowerCase(), amount: '50000' }], isRelated })
  assert.equal(byAddress[0].kind, 'revenue')

  const malformed = []
  const missing = [
    { type: 'sale', chain: 'eip155:8453', tx: '0xbb', asset: 'usdc', amount: '50000' },
    { type: 'sale', chain: 'eip155:8453', tx: '0xbb', payer: buyer, amount: '50000' },
    { type: 'sale', chain: 'eip155:8453', tx: '0xbb', payer: buyer, asset: 'usdc' },
  ]
  const rows = baseRows({ address: CENSOR, transfers: [transfer], ledger: missing, isRelated, malformed })
  assert.equal(rows[0].kind, 'unmatched')
  assert.equal(malformed.length, 3)
  assert.equal(rows.malformed.length, 3)
})
