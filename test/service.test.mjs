import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createApp } from '../src/index.mjs'

const stubFacilitator = () => ({
  getSupported: async () => ({
    kinds: [{ x402Version: 2, scheme: 'exact', network: 'hedera:mainnet', extra: { feePayer: '0.0.10571514' } }],
    extensions: [],
    signers: {},
  }),
  verify: async () => ({ isValid: true, payer: '0.0.5555555' }),
  settle: async () => ({ success: true, payer: '0.0.5555555', transaction: '0.0.10571514@1796470000.000000001', network: 'hedera:mainnet' }),
})

test('non-canonical service paths return 404 without a payment challenge', async () => {
  const app = createApp({ readStatus: async () => 'insolvent', facilitator: stubFacilitator() })
  for (const path of ['/scout/read/', '//scout/read', '/SCOUT/read', '/scout//read', '/%73cout/read', '/censor/check/', '/CENSOR/check', '//censor/check']) {
    const res = await app.fetch(new Request(`http://localhost${path}`))
    assert.equal(res.status, 404, `${path} returned ${res.status}`)
    assert.equal(res.headers.get('payment-required'), null, `${path} sent payment-required`)
  }
})

test('canonical service path obeys the ENS gate and challenges when solvent', async () => {
  const solvent = createApp({ readStatus: async () => 'solvent', facilitator: stubFacilitator() })
  const challenge = await solvent.fetch(new Request('http://localhost/scout/read'))
  assert.equal(challenge.status, 402)
  assert.ok(challenge.headers.get('payment-required'))

  const insolvent = createApp({ readStatus: async () => 'insolvent', facilitator: stubFacilitator() })
  const closed = await insolvent.fetch(new Request('http://localhost/scout/read'))
  assert.equal(closed.status, 410)
  assert.equal(closed.headers.get('payment-required'), null)
})
