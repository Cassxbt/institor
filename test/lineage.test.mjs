import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createLineage, HUB_RECIPIENTS } from '../src/books/lineage.mjs'

// world[x] = { creator, from: [accounts that sent x value], createsMany?, paysMany? }
function fakeMirror(world) {
  return async path => {
    let m = /^\/accounts\/([\d.]+)\?/.exec(path)
    if (m) return world[m[1]] ? { created_timestamp: `1.${m[1].split('.')[2]}` } : null
    m = /^\/transactions\?account\.id=([\d.]+)&order=asc/.exec(path)
    if (m) {
      const id = m[1], w = world[id], ts = `1.${id.split('.')[2]}`
      const txs = [{ consensus_timestamp: ts, transaction_id: `${w.creator}-1-1`, name: 'CRYPTOCREATEACCOUNT', result: 'SUCCESS', charged_tx_fee: 0, transfers: [], token_transfers: [] }]
      for (const s of w.from ?? []) txs.push({ consensus_timestamp: '2', transaction_id: `${s}-2-2`, name: 'CRYPTOTRANSFER', result: 'SUCCESS', charged_tx_fee: 10, transfers: [{ account: '0.0.98', amount: 10 }, { account: s, amount: -110 }, { account: id, amount: 100 }], token_transfers: [] })
      for (const s of w.usdcFrom ?? []) txs.push({ consensus_timestamp: '3', transaction_id: `0.0.10571514-3-3`, name: 'CRYPTOTRANSFER', result: 'SUCCESS', charged_tx_fee: 10, transfers: [{ account: '0.0.98', amount: 10 }, { account: '0.0.10571514', amount: -10 }], token_transfers: [{ token_id: '0.0.456858', account: s, amount: -5 }, { token_id: '0.0.456858', account: id, amount: 5 }] })
      return { transactions: txs }
    }
    m = /^\/transactions\?account\.id=([\d.]+)&limit=100$/.exec(path)
    if (m) {
      const w = world[m[1]] ?? {}, txs = []
      for (let i = 0; i < (w.createsMany ? 30 : 0); i++) txs.push({ transaction_id: `${m[1]}-9-${i}`, name: 'CRYPTOCREATEACCOUNT', transfers: [] })
      for (let i = 0; i < (w.paysMany ? HUB_RECIPIENTS : 0); i++) txs.push({ transaction_id: `${m[1]}-8-${i}`, name: 'CRYPTOTRANSFER', transfers: [{ account: `0.0.${900000 + i}`, amount: 1 }] })
      return { transactions: txs }
    }
    throw new Error(`unexpected ${path}`)
  }
}

const world = {
  '0.0.5000': { creator: '0.0.1319851', from: ['0.0.29000'] }, // builder: created by a wallet provider, funded by an exchange
  '0.0.1319851': { creator: '0.0.2', createsMany: true },
  '0.0.29000': { creator: '0.0.2', paysMany: true },
  '0.0.6000': { creator: '0.0.1319851', from: ['0.0.5000'] }, // sockpuppet: hub-created, then funded by the builder
  '0.0.6100': { creator: '0.0.6000', usdcFrom: [] }, // created by the sockpuppet
  '0.0.6200': { creator: '0.0.1319851', usdcFrom: ['0.0.5000'] }, // funded by the builder in USDC only
  '0.0.7000': { creator: '0.0.1319851', from: ['0.0.29000'] }, // a stranger using the same wallet provider and exchange
}
const roots = new Set(['0.0.5000'])
const lineage = () => createLineage(fakeMirror(world))

test('a wallet created by a hub but funded by the builder is related', async () => {
  assert.deepEqual(await lineage().trace('0.0.6000', roots), { related: true, via: '0.0.5000', path: ['0.0.6000', '0.0.5000'], hubs: ['0.0.1319851'] })
})

test('related through an intermediate account, two hops', async () => {
  const t = await lineage().trace('0.0.6100', roots)
  assert.equal(t.related, true)
  assert.deepEqual(t.path, ['0.0.6100', '0.0.6000', '0.0.5000'])
})

test('token-only funding is traced too', async () => {
  assert.equal((await lineage().trace('0.0.6200', roots)).related, true)
})

test('a stranger who shares the wallet provider and the exchange is not related', async () => {
  const t = await lineage().trace('0.0.7000', roots)
  assert.equal(t.related, false)
  assert.deepEqual(t.hubs.sort(), ['0.0.1319851', '0.0.29000'])
})

test('roots for checking another account skip hub funders', async () => {
  assert.deepEqual([...(await lineage().rootsFor('0.0.5000'))], ['0.0.5000'])
  assert.deepEqual([...(await lineage().rootsFor('0.0.6000'))], ['0.0.6000', '0.0.5000'])
})
