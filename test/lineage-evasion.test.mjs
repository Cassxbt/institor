// Evasions found by the third stress test (A-E) and the never-self-paying seller, against a fake
// mirror that pages like the real one (100 per page, links.next).
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createLineage } from '../src/books/lineage.mjs'

const num = id => Number(id.split('.')[2])
const H = 100_000_000

function fakeMirror(world) {
  return async path => {
    let m = /^\/accounts\/([\d.]+)\?/.exec(path)
    if (m) return world[m[1]] ? { account: m[1], created_timestamp: `${num(m[1])}.000000000` } : null
    m = /^\/transactions\?timestamp=(\d+)\.000000000$/.exec(path)
    if (m) {
      const id = Object.keys(world).find(k => num(k) === Number(m[1]))
      return { transactions: [{ transaction_id: `${world[id].creator}-1-1`, consensus_timestamp: `${m[1]}.000000000` }] }
    }
    m = /^\/contracts\/([\d.]+)$/.exec(path)
    if (m) return world[m[1]]?.contract ? { contract_id: m[1] } : null
    m = /^\/transactions\?account\.id=([\d.]+)&order=asc.*?(?:&page=(\d+))?$/.exec(path)
    if (m) {
      const id = m[1], w = world[id], txs = []
      let page = Number(m[2] ?? 1)
      const empties = w.emptyPages ?? 0
      if (page <= empties) return { transactions: [], links: { next: `/api/v1/transactions?account.id=${id}&order=asc&limit=100&page=${page + 1}` } }
      page -= empties
      const leg = (sender, amount, token) => token
        ? { transfers: [], token_transfers: [{ token_id: token, account: sender, amount: -amount }, { token_id: token, account: id, amount }] }
        : { transfers: [{ account: sender, amount: -amount }, { account: id, amount }], token_transfers: [] }
      let t = 1
      const add = (payer, extra) => txs.push({ transaction_id: `${payer}-${t}-0`, consensus_timestamp: `${num(id)}.${String(t++).padStart(9, '0')}`, result: 'SUCCESS', charged_tx_fee: 0, ...extra })
      for (const [s, a, tok] of w.inbound ?? []) add(s, leg(s, a, tok))
      if (w.coSigned) add(id, { charged_tx_fee: 5, transfers: [{ account: id, amount: -5 + w.coSigned[1] }, { account: w.coSigned[0], amount: -w.coSigned[1] }, { account: '0.0.98', amount: 5 }], token_transfers: [] })
      if (w.acts) add(id, { charged_tx_fee: 5, transfers: [{ account: id, amount: -5 }, { account: '0.0.98', amount: 5 }], token_transfers: [] })
      if (w.paysViaFacilitator) add('0.0.10571514', { charged_tx_fee: 5, transfers: [{ account: '0.0.10571514', amount: -5 }, { account: '0.0.98', amount: 5 }, { account: id, amount: -H }, { account: '0.0.8888', amount: H }], token_transfers: [] })
      for (const [s, a] of w.later ?? []) add(s, leg(s, a))
      const slice = txs.slice((page - 1) * 100, page * 100)
      const next = txs.length > page * 100 ? `/api/v1/transactions?account.id=${id}&order=asc&limit=100&page=${page + 1 + empties}` : null
      return { transactions: slice, links: { next } }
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

const BUILDER = '0.0.5000'
const w = {
  [BUILDER]: { creator: '0.0.1319851', inbound: [['0.0.29000', 170 * H]], acts: true },
  '0.0.1319851': { creator: '0.0.2', createsMany: true },
  '0.0.29000': { creator: '0.0.2', paysMany: true },
}
for (let i = 0; i < 4; i++) w[`0.0.8${i}00`] = { creator: '0.0.2' }
for (let i = 0; i < 600; i++) w[`0.0.7${String(i).padStart(4, '0')}`] = { creator: '0.0.2' }
w['0.0.9200'] = { creator: '0.0.29000', inbound: [...[0, 1, 2, 3].map(i => [`0.0.8${i}00`, 1e12, '0.0.999']), [BUILDER, 100 * H]], acts: true } // B
w['0.0.9300'] = { creator: '0.0.29000', inbound: [...[0, 1, 2, 3].map(i => [`0.0.8${i}00`, 2 * H]), [BUILDER, 1 * H]], acts: true } // C
w['0.0.9400'] = { creator: '0.0.29000', inbound: [...Array.from({ length: 100 }, (_, i) => [`0.0.7${String(i).padStart(4, '0')}`, 1]), [BUILDER, 100 * H]], acts: true } // D
w['0.0.9450'] = { creator: '0.0.29000', inbound: [...Array.from({ length: 600 }, (_, i) => [`0.0.7${String(i).padStart(4, '0')}`, 1]), [BUILDER, 100 * H]], acts: true } // D beyond the page budget
w['0.0.9500'] = { creator: '0.0.29000', inbound: [['0.0.29000', 5 * H]], coSigned: [BUILDER, 100 * H] } // E
w['0.0.9600'] = { creator: '0.0.29000', inbound: [[BUILDER, 100 * H]], acts: true } // control
w['0.0.9700'] = { creator: BUILDER, inbound: [[BUILDER, 15 * H]], later: [['0.0.9710', H], ['0.0.9711', H]] } // seller that never pays a fee itself
w['0.0.9710'] = { creator: '0.0.29000', inbound: [['0.0.29000', H]], acts: true }
w['0.0.9711'] = { creator: '0.0.29000', inbound: [['0.0.29000', H]], acts: true }

w['0.0.9800'] = { creator: '0.0.29000', emptyPages: 8, inbound: [[BUILDER, 10 * H]], acts: true } // dormant for a long time, then funded
w['0.0.9810'] = { creator: '0.0.29000', inbound: [['0.0.29000', 10 * H]], paysViaFacilitator: true, later: [[BUILDER, 50 * H]] } // x402-only payer
w['0.0.9820'] = { creator: '0.0.9821', contract: true, inbound: Array.from({ length: 600 }, (_, i) => [`0.0.7${String(i).padStart(4, '0')}`, 2000]) } // a busy contract
w['0.0.9821'] = { creator: '0.0.2', paysMany: true }

const roots = new Set([BUILDER])
const lineage = () => createLineage(fakeMirror(w))

for (const [name, id] of [['B: worthless-token decoys', '0.0.9200'], ['C: larger HBAR decoys', '0.0.9300'], ['D: 100 dust transfers ahead of the builder', '0.0.9400'], ['E: funded inside its own first transaction', '0.0.9500'], ['control', '0.0.9600']]) {
  test(`${name} still traces to the builder`, async () => {
    const t = await lineage().trace(id, roots)
    assert.equal(t.related, true, JSON.stringify(t))
  })
}

test('when the funding window cannot be read within the page budget the payer is unverified, not external', async () => {
  const t = await lineage().trace('0.0.9450', roots)
  assert.equal(t.related, false)
  assert.equal(t.unverifiable, true)
})

test('a seller that never pays a fee itself does not make its customers roots', async () => {
  const l = lineage()
  const r = await l.rootsFor('0.0.9700')
  assert.deepEqual([...r].sort(), [BUILDER, '0.0.9700'])
  assert.equal((await l.trace('0.0.9710', r)).related, false)
})

test('empty history pages do not use up the page budget', async () => {
  assert.equal((await lineage().trace('0.0.9800', roots)).related, true)
})

test('an x402-only payer’s window ends at its first outgoing payment, so later builder money is not funding', async () => {
  const f = await lineage().fundingOf('0.0.9810')
  assert.equal(f.complete, true)
  assert.deepEqual(f.all, ['0.0.29000'])
})

test('a contract is judged by its creator, not left unverified', async () => {
  const t = await lineage().trace('0.0.9820', roots)
  assert.equal(t.related, false)
  assert.equal(t.unverifiable, undefined)
})
