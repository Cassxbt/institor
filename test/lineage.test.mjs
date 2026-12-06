import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createLineage } from '../src/books/lineage.mjs'

// Mirrors real mirror-node behaviour: the creating transaction is only found by timestamp, not in
// the account's own history; history is ascending; `acts` is when the account first pays for a tx.
// world[x] = { creator, inbound: [[sender, tinybars, token?]...], acts, later: [[sender, tinybars]], createsMany, paysMany }
function fakeMirror(world) {
  const num = id => Number(id.split('.')[2])
  return async path => {
    let m = /^\/accounts\/([\d.]+)\?/.exec(path)
    if (m) return world[m[1]] ? { account: m[1], created_timestamp: `${num(m[1])}.000000000` } : null
    m = /^\/transactions\?timestamp=(\d+)\.000000000$/.exec(path)
    if (m) {
      const id = Object.keys(world).find(k => num(k) === Number(m[1]))
      return { transactions: [{ transaction_id: `${world[id].creator}-1-1`, consensus_timestamp: `${m[1]}.000000000` }] }
    }
    m = /^\/transactions\?account\.id=([\d.]+)&order=asc/.exec(path)
    if (m) {
      const id = m[1], w = world[id], txs = []
      const leg = (sender, amount, token) => token
        ? { transfers: [], token_transfers: [{ token_id: '0.0.456858', account: sender, amount: -amount }, { token_id: '0.0.456858', account: id, amount }] }
        : { transfers: [{ account: sender, amount: -amount }, { account: id, amount }], token_transfers: [] }
      let t = 1
      for (const [s, a, tok] of w.inbound ?? []) txs.push({ transaction_id: `${s}-${t}-0`, consensus_timestamp: `${num(id)}.${String(t++).padStart(9, '0')}`, result: 'SUCCESS', charged_tx_fee: 0, ...leg(s, a, tok) })
      if (w.acts) txs.push({ transaction_id: `${id}-${t}-0`, consensus_timestamp: `${num(id)}.${String(t++).padStart(9, '0')}`, result: 'SUCCESS', charged_tx_fee: 5, transfers: [{ account: id, amount: -5 }, { account: '0.0.98', amount: 5 }], token_transfers: [] })
      for (const [s, a] of w.later ?? []) txs.push({ transaction_id: `${s}-${t}-0`, consensus_timestamp: `${num(id)}.${String(t++).padStart(9, '0')}`, result: 'SUCCESS', charged_tx_fee: 0, ...leg(s, a) })
      return { transactions: txs }
    }
    m = /^\/transactions\?account\.id=([\d.]+)&limit=100$/.exec(path)
    if (m) {
      const w = world[m[1]] ?? {}, txs = []
      for (let i = 0; i < (w.createsMany ? 30 : 0); i++) txs.push({ transaction_id: `${m[1]}-9-${i}`, name: 'CRYPTOCREATEACCOUNT', result: 'SUCCESS', transfers: [] })
      for (let i = 0; i < (w.paysMany ? 12 : 0); i++) txs.push({ transaction_id: `${m[1]}-8-${i}`, name: 'CRYPTOTRANSFER', result: 'SUCCESS', transfers: [{ account: `0.0.${900000 + i}`, amount: 1 }] })
      return { transactions: txs }
    }
    throw new Error(`unexpected ${path}`)
  }
}

const HBAR = 100_000_000
const world = {
  '0.0.1319851': { creator: '0.0.2', createsMany: true }, // wallet provider
  '0.0.29000': { creator: '0.0.2', paysMany: true }, // exchange
  '0.0.5000': { creator: '0.0.1319851', inbound: [['0.0.29000', 170 * HBAR]], acts: true }, // builder
  '0.0.6000': { creator: '0.0.1319851', inbound: [['0.0.5000', 5 * HBAR]], acts: true }, // sockpuppet funded by builder
  '0.0.6050': { creator: '0.0.5000', inbound: [['0.0.29000', 5 * HBAR]], acts: true }, // created by builder (zero balance), funded by exchange
  '0.0.6100': { creator: '0.0.6000', inbound: [], acts: true }, // two hops from the builder
  '0.0.6200': { creator: '0.0.1319851', inbound: [['0.0.5000', 5_000_000, true]], acts: true }, // USDC from builder
  '0.0.6300': { creator: '0.0.1319851', inbound: [['0.0.7001', 1], ['0.0.7002', 1], ['0.0.7003', 1], ['0.0.7004', 1], ['0.0.7005', 1], ['0.0.5000', 2 * HBAR]], acts: true }, // dust decoys ahead of the builder
  '0.0.6400': { creator: '0.0.1319851', inbound: [['0.0.6500', 3 * HBAR]], acts: true }, // funded by a fake hub
  '0.0.6500': { creator: '0.0.1319851', inbound: [['0.0.5000', 10 * HBAR]], acts: true, paysMany: true }, // fake hub the builder funded
  '0.0.7000': { creator: '0.0.1319851', inbound: [['0.0.29000', 50 * HBAR]], acts: true }, // stranger, same provider and exchange
  '0.0.8000': { creator: '0.0.5000', inbound: [['0.0.5000', 15 * HBAR]], acts: true, later: [['0.0.8800', HBAR], ['0.0.8801', HBAR]] }, // a young seller: builder-funded, then customers
  '0.0.8800': { creator: '0.0.1319851', inbound: [['0.0.29000', HBAR]], acts: true },
  '0.0.8801': { creator: '0.0.1319851', inbound: [['0.0.29000', HBAR]], acts: true },
  '0.0.7001': { creator: '0.0.2' }, '0.0.7002': { creator: '0.0.2' }, '0.0.7003': { creator: '0.0.2' }, '0.0.7004': { creator: '0.0.2' }, '0.0.7005': { creator: '0.0.2' },
}
const roots = new Set(['0.0.5000'])
const lineage = () => createLineage(fakeMirror(world))

test('creator is found by timestamp even when the creating tx is absent from the account history', async () => {
  assert.deepEqual(await lineage().fundersOf('0.0.6050'), ['0.0.5000', '0.0.29000'])
  assert.equal((await lineage().trace('0.0.6050', roots)).related, true)
})

test('sockpuppets are related directly, two hops away, and through USDC', async () => {
  const l = lineage()
  assert.deepEqual(await l.trace('0.0.6000', roots), { related: true, via: '0.0.5000', path: ['0.0.6000', '0.0.5000'], hubs: [] })
  assert.deepEqual((await l.trace('0.0.6100', roots)).path, ['0.0.6100', '0.0.6000', '0.0.5000'])
  assert.equal((await l.trace('0.0.6200', roots)).related, true)
})

test('dust senders cannot push the builder out of the funders', async () => {
  assert.equal((await lineage().trace('0.0.6300', roots)).related, true)
})

test('a fake hub funded by the builder does not hide the builder', async () => {
  const t = await lineage().trace('0.0.6400', roots)
  assert.equal(t.related, true)
  assert.deepEqual(t.path, ['0.0.6400', '0.0.6500', '0.0.5000'])
})

test('a stranger sharing the wallet provider and exchange is not related', async () => {
  const t = await lineage().trace('0.0.7000', roots)
  assert.equal(t.related, false)
  assert.deepEqual(t.hubs.sort(), ['0.0.1319851', '0.0.29000'])
})

test('a seller’s later customers are not its funders, so checking it does not call them related', async () => {
  const l = lineage()
  assert.deepEqual(await l.fundersOf('0.0.8000'), ['0.0.5000'])
  const r = await l.rootsFor('0.0.8000')
  assert.deepEqual([...r].sort(), ['0.0.5000', '0.0.8000'])
  assert.equal((await l.trace('0.0.8800', r)).related, false)
})

test('a failed lookup is retried on the next call instead of being cached', async () => {
  let fail = true
  const base = fakeMirror(world)
  const l = createLineage(async p => { if (fail && p.startsWith('/accounts/0.0.6000')) throw new Error('mirror 503'); return base(p) })
  await assert.rejects(l.fundersOf('0.0.6000'))
  fail = false
  assert.deepEqual(await l.fundersOf('0.0.6000'), ['0.0.1319851', '0.0.5000'])
})

test('a hub whose own funding window cannot be read leaves the payer unverifiable', async () => {
  const buyer = '0.0.9100'
  const hub = '0.0.9200'
  const get = async path => {
    if (path.startsWith('/accounts/')) return { created_timestamp: '1.000000000' }
    if (path.startsWith('/contracts/')) return null
    if (path.startsWith('/transactions?timestamp=')) return { transactions: [{ transaction_id: '0.0.2-1-0' }] }
    if (path === `/transactions?account.id=${hub}&limit=100`) {
      return { transactions: Array.from({ length: 12 }, (_, i) => ({ transaction_id: `${hub}-8-${i}`, name: 'CRYPTOTRANSFER', result: 'SUCCESS', transfers: [{ account: `0.0.${900000 + i}`, amount: 1000 }] })) }
    }
    if (path.includes('&limit=100') && !path.includes('&order=asc')) return { transactions: [] }
    if (path.includes(`account.id=${buyer}&order=asc`)) {
      return { transactions: [{ transaction_id: `${buyer}-2-0`, consensus_timestamp: '1.000000002', result: 'SUCCESS', charged_tx_fee: 0, transfers: [{ account: hub, amount: -100_000 }, { account: buyer, amount: 100_000 }], token_transfers: [] }], links: { next: null } }
    }
    if (path.includes(`account.id=${hub}&order=asc`)) {
      return { transactions: [{ transaction_id: '0.0.2-2-0', consensus_timestamp: '1.000000002', result: 'SUCCESS', charged_tx_fee: 0, transfers: [], token_transfers: [] }], links: { next: `/api/v1/transactions?account.id=${hub}&order=asc&limit=100&page=next` } }
    }
    throw new Error(`unexpected ${path}`)
  }
  const t = await createLineage(get).trace(buyer, roots)
  assert.equal(t.related, false)
  assert.equal(t.unverifiable, true)
})

test('failed transactions do not count toward hub detection', async () => {
  const fakeHub = '0.0.9300'
  const get = async path => {
    if (path === `/transactions?account.id=${fakeHub}&limit=100`) {
      return { transactions: Array.from({ length: 15 }, (_, i) => ({ transaction_id: `${fakeHub}-8-${i}`, name: 'CRYPTOTRANSFER', result: 'INSUFFICIENT_PAYER_BALANCE', transfers: [{ account: `0.0.${900000 + i}`, amount: 1000 }] })) }
    }
    throw new Error(`unexpected ${path}`)
  }
  assert.equal(await createLineage(get).isHub(fakeHub), false)
})
