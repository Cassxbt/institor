import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createLineage } from '../src/books/lineage.mjs'

// created[x] = who created x; creations[x] = how many accounts x has created.
function fakeMirror(created, creations) {
  return async path => {
    let m = /^\/accounts\/([\d.]+)\?/.exec(path)
    if (m) return created[m[1]] === undefined ? null : { created_timestamp: `ts-${m[1]}` }
    m = /^\/transactions\?timestamp=ts-([\d.]+)$/.exec(path)
    if (m) return { transactions: [{ transaction_id: `${created[m[1]]}-1-1` }] }
    m = /^\/transactions\?account\.id=([\d.]+)&transactiontype=CRYPTOCREATEACCOUNT/.exec(path)
    if (m) return { transactions: Array.from({ length: creations[m[1]] ?? 0 }, () => ({ transaction_id: `${m[1]}-1-1` })) }
    throw new Error(`unexpected ${path}`)
  }
}

const created = {
  '0.0.100': '0.0.900', // parent, funded by the builder's wallet
  '0.0.900': '0.0.50', // builder wallet, created by a wallet-provider hub
  '0.0.101': '0.0.100', // agent
  '0.0.200': '0.0.900', // a sockpuppet the builder created
  '0.0.300': '0.0.50', // an unrelated user of the same wallet provider
  '0.0.400': '0.0.401', // a payer two hops from the builder
  '0.0.401': '0.0.900',
}
const lineage = () => createLineage(fakeMirror(created, { '0.0.50': 100, '0.0.900': 2, '0.0.100': 1 }))

test('the related set adds non-hub ancestors and stops at hubs', async () => {
  assert.deepEqual([...(await lineage().relatedSet(['0.0.100', '0.0.101']))].sort(), ['0.0.100', '0.0.101', '0.0.900'])
})

test('builder sockpuppets are related, directly or through an intermediate account', async () => {
  const l = lineage()
  const related = await l.relatedSet(['0.0.100', '0.0.101'])
  assert.deepEqual(await l.trace('0.0.200', related), { related: true, via: '0.0.900', path: ['0.0.200', '0.0.900'] })
  assert.equal((await l.trace('0.0.400', related)).related, true)
})

test('another customer of the same wallet provider is not related', async () => {
  const l = lineage()
  const related = await l.relatedSet(['0.0.100', '0.0.101'])
  assert.deepEqual(await l.trace('0.0.300', related), { related: false, stop: 'hub 0.0.50', path: ['0.0.300', '0.0.50'] })
})
