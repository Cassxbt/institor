import { createHash } from 'node:crypto'
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { extractDiscoveryInfo, validateDiscoveryExtension, validateDiscoveryExtensionSpec } from '@x402/extensions/bazaar'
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

async function paidRequest(app, path) {
  const challenge = await app.fetch(new Request(`http://localhost${path}`))
  const reqd = JSON.parse(Buffer.from(challenge.headers.get('payment-required'), 'base64').toString())
  const sig = Buffer.from(JSON.stringify({ x402Version: 2, resource: reqd.resource, accepted: reqd.accepts[0], payload: { transaction: 'dGVzdA==' } })).toString('base64')
  return app.fetch(new Request(`http://localhost${path}`, { headers: { 'payment-signature': sig } }))
}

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

test('sale entry is written and awaited after delivery with the response sha256', async () => {
  const written = []
  let ledgerDone = false
  const app = createApp({
    readStatus: async () => 'solvent',
    facilitator: stubFacilitator(),
    runService: async () => ({ ok: true, verdict: 'agree' }),
    writeLedger: async (agent, entry) => {
      await new Promise(r => setTimeout(r, 25))
      ledgerDone = true
      written.push({ agent: agent.label, entry })
    },
  })
  const res = await paidRequest(app, '/scout/read')
  assert.equal(res.status, 200)
  assert.equal(ledgerDone, true)
  const body = await res.text()
  assert.equal(written.length, 1)
  assert.equal(written[0].agent, 'scout')
  assert.equal(written[0].entry.type, 'sale')
  assert.equal(written[0].entry.tx, '0.0.10571514@1796470000.000000001')
  assert.equal(written[0].entry.payer, '0.0.5555555')
  assert.equal(written[0].entry.result, createHash('sha256').update(body).digest('hex'))
})

test('slow ledger write is bounded so the paid response still goes out', async () => {
  let release
  const app = createApp({
    readStatus: async () => 'solvent',
    facilitator: stubFacilitator(),
    runService: async () => ({ ok: true }),
    ledgerTimeoutMs: 30,
    writeLedger: () => new Promise(r => (release = r)),
  })
  const start = Date.now()
  const res = await paidRequest(app, '/scout/read')
  const elapsed = Date.now() - start
  release()
  assert.equal(res.status, 200)
  assert.ok(elapsed < 500, `response waited ${elapsed} ms`)
})

test('a sale write that outlasts the bound is kept alive past the response, not dropped', async () => {
  let release
  const kept = []
  const app = createApp({
    readStatus: async () => 'solvent',
    facilitator: stubFacilitator(),
    runService: async () => ({ ok: true }),
    ledgerTimeoutMs: 30,
    writeLedger: () => new Promise(r => (release = r)),
    keepAlive: p => kept.push(p),
  })
  const res = await paidRequest(app, '/scout/read')
  assert.equal(res.status, 200)
  assert.equal(kept.length, 1)
  let settled = false
  kept[0].then(() => (settled = true))
  release()
  await kept[0]
  assert.equal(settled, true)
})

test('handler failure after settlement logs a failed entry and returns 502 with the settlement tx', async () => {
  const written = []
  const app = createApp({
    readStatus: async () => 'solvent',
    facilitator: stubFacilitator(),
    runService: async () => { throw new Error('rpc down') },
    writeLedger: async (agent, entry) => written.push({ agent: agent.label, entry }),
  })
  const res = await paidRequest(app, '/scout/read')
  assert.equal(res.status, 502)
  const json = await res.json()
  assert.equal(json.tx, '0.0.10571514@1796470000.000000001')
  assert.equal(written.length, 1)
  assert.equal(written[0].entry.type, 'failed')
  assert.equal(written[0].entry.tx, '0.0.10571514@1796470000.000000001')
  assert.equal(written[0].entry.payer, '0.0.5555555')
  assert.equal(written[0].entry.amount, '20000000')
  assert.equal(written[0].entry.reason, 'rpc down')
})

test('public API JSON responses send CDN s-maxage and stale-while-revalidate headers', async () => {
  const app = createApp({ readStatus: async () => 'solvent', facilitator: stubFacilitator() })
  const res = await app.fetch(new Request('http://localhost/api'))
  assert.equal(res.status, 200)
  assert.equal(res.headers.get('cache-control'), 'public, s-maxage=60, stale-while-revalidate=300')
})

test('free market preview returns only raw prices, block and timestamp without verdict or divergence', async () => {
  const app = createApp({
    readStatus: async () => 'solvent',
    facilitator: stubFacilitator(),
    readMarket: async () => ({
      at: '2026-12-06T00:00:00.000Z',
      block: '123456',
      pool: { id: '0.0.3964804', sqrtPriceX96: '1', tick: 0, hbarUsd: 0.05 },
      oracle: { name: 'Chainlink', roundId: '9', hbarUsd: 0.0499, updatedAt: 1796515000 },
      verdict: 'agree',
      divergenceBps: 20,
      ageSeconds: 100,
      note: { text: 'paid note' },
    }),
  })
  const res = await app.fetch(new Request('http://localhost/api/market'))
  assert.equal(res.status, 200)
  const body = await res.json()
  assert.deepEqual(body, {
    pool: { hbarUsd: 0.05 },
    oracle: { hbarUsd: 0.0499, updatedAt: 1796515000 },
    block: '123456',
    at: '2026-12-06T00:00:00.000Z',
    preview: 'raw prices only; Scout sells the verdict, the note and the pinned context',
  })
  assert.equal('verdict' in body, false)
  assert.equal('divergenceBps' in body, false)
  assert.equal('note' in body, false)
})

test('censor service description describes funding links without claiming earned revenue', async () => {
  const app = createApp({ readStatus: async () => 'solvent', facilitator: stubFacilitator() })
  const res = await app.fetch(new Request('http://localhost/api'))
  const { services } = await res.json()
  const censor = services.find(s => s.id === 'censor.check')
  assert.equal(censor.description, 'Funding-link check for a Hedera account: which recent payers were funded by the account itself or its funders, which show no funding link, and which could not be traced. It cannot tell a sale from a gift.')
})

test('paid request carrying payment-signature skips the ENS status cache and returns 410 after shutdown', async () => {
  let liveStatus = 'solvent'
  let settled = false
  const fac = stubFacilitator()
  const origSettle = fac.settle
  fac.settle = async (...args) => {
    settled = true
    return origSettle(...args)
  }
  const app = createApp({
    readStatus: async () => liveStatus,
    facilitator: fac,
    runService: async () => ({ ok: true }),
    writeLedger: async () => {},
  })

  // Unpaid challenge populates the 60s cache with 'solvent'.
  const challenge = await app.fetch(new Request('http://localhost/scout/read'))
  assert.equal(challenge.status, 402)
  const reqd = JSON.parse(Buffer.from(challenge.headers.get('payment-required'), 'base64').toString())
  const sig = Buffer.from(JSON.stringify({ x402Version: 2, resource: reqd.resource, accepted: reqd.accepts[0], payload: { transaction: 'dGVzdA==' } })).toString('base64')

  // ENS flips to insolvent while the cache is still warm.
  liveStatus = 'insolvent'
  const paid = await app.fetch(new Request('http://localhost/scout/read', { headers: { 'payment-signature': sig } }))
  assert.equal(paid.status, 410)
  assert.equal(settled, false)

  // The live insolvent read also evicts the warm cache so immediate unpaid probes return 410 too.
  const followUp = await app.fetch(new Request('http://localhost/scout/read'))
  assert.equal(followUp.status, 410)
})

test('canary test route enforces the ENS gate (402 while solvent, 410 after shutdown) and stays out of production fleet lists', async () => {
  let status = 'solvent'
  const app = createApp({
    readStatus: async () => status,
    facilitator: stubFacilitator(),
    canaryAccount: '0.0.9990001',
    canaryEvm: '0x1111111111111111111111111111111111111111',
    canaryLedger: '0.0.9990002',
    canaryResolver: '0x2222222222222222222222222222222222222222',
    readAgentEns: async (_c, name) => ({ name, status, endpoints: { x402: '', web: '' }, paymentPreference: [], accounts: {} }),
  })

  const challenge = await app.fetch(new Request('http://localhost/canary/ping'))
  assert.equal(challenge.status, 402)
  const reqd = JSON.parse(Buffer.from(challenge.headers.get('payment-required'), 'base64').toString())
  assert.equal(reqd.accepts[0].amount, '1000000')
  assert.equal(reqd.accepts[0].payTo, '0.0.9990001')

  const variant = await app.fetch(new Request('http://localhost/CANARY/ping/'))
  assert.equal(variant.status, 404)
  assert.equal(variant.headers.get('payment-required'), null)

  status = 'insolvent'
  // Same-instance unpaid probe on the test route reads ENS fresh and returns 410 immediately.
  const closedUnpaid = await app.fetch(new Request('http://localhost/canary/ping'))
  assert.equal(closedUnpaid.status, 410)
  const closed = await app.fetch(new Request('http://localhost/canary/ping', { headers: { 'payment-signature': 'e30=' } }))
  assert.equal(closed.status, 410)

  const fleetRes = await app.fetch(new Request('http://localhost/api/fleet'))
  const fleetBody = await fleetRes.json()
  assert.deepEqual(fleetBody.agents.map(a => a.label), ['scout', 'censor'])
  assert.deepEqual(fleetBody.testAgents.map(a => a.label), ['canary'])
  assert.equal(fleetBody.testAgents[0].test, true)

  const apiRes = await app.fetch(new Request('http://localhost/api'))
  const apiBody = await apiRes.json()
  assert.deepEqual(apiBody.services.map(s => s.id).sort(), ['censor.check', 'scout.read'])
  assert.equal(apiBody.testServices[0].id, 'canary.ping')
})

test('production routes advertise valid x402 Bazaar discovery metadata while canary does not', async () => {
  const app = createApp({
    readStatus: async () => 'solvent',
    facilitator: stubFacilitator(),
    accountExists: async () => true,
    canaryAccount: '0.0.9990001',
    canaryEvm: '0x1111111111111111111111111111111111111111',
    canaryLedger: '0.0.9990002',
    canaryResolver: '0x2222222222222222222222222222222222222222',
  })

  const scoutRes = await app.fetch(new Request('https://institor-inky.vercel.app/scout/read'))
  assert.equal(scoutRes.status, 402)
  const scoutReqd = JSON.parse(Buffer.from(scoutRes.headers.get('payment-required'), 'base64').toString())
  assert.ok(scoutReqd.extensions?.bazaar, 'scout missing bazaar extension')
  assert.deepEqual(validateDiscoveryExtension(scoutReqd.extensions.bazaar), { valid: true })
  assert.deepEqual(validateDiscoveryExtensionSpec(scoutReqd.extensions.bazaar), { valid: true })
  assert.equal(scoutReqd.extensions.bazaar.info.input.method, 'GET')
  assert.equal(scoutReqd.extensions.bazaar.info.output.example.verdict, 'agree')
  const scoutExtracted = extractDiscoveryInfo({ x402Version: 2, resource: scoutReqd.resource, extensions: scoutReqd.extensions }, scoutReqd.accepts[0], true)
  assert.equal(scoutExtracted?.resourceUrl, 'https://institor-inky.vercel.app/scout/read')
  assert.deepEqual(scoutReqd.extensions.bazaar.schema.properties.output.properties.example.properties.pool.properties.hbarUsd.type, ['number', 'null'])

  const censorRes = await app.fetch(new Request('https://institor-inky.vercel.app/censor/check?account=0.0.10977550'))
  assert.equal(censorRes.status, 402)
  const censorReqd = JSON.parse(Buffer.from(censorRes.headers.get('payment-required'), 'base64').toString())
  assert.ok(censorReqd.extensions?.bazaar, 'censor missing bazaar extension')
  assert.deepEqual(validateDiscoveryExtension(censorReqd.extensions.bazaar), { valid: true })
  assert.deepEqual(validateDiscoveryExtensionSpec(censorReqd.extensions.bazaar), { valid: true })
  assert.equal(censorReqd.extensions.bazaar.info.input.queryParams.account, '0.0.10977550')
  assert.deepEqual(censorReqd.extensions.bazaar.schema.properties.input.properties.queryParams.required, ['account'])
  const censorExtracted = extractDiscoveryInfo({ x402Version: 2, resource: censorReqd.resource, extensions: censorReqd.extensions }, censorReqd.accepts[0], true)
  assert.equal(censorExtracted?.resourceUrl, 'https://institor-inky.vercel.app/censor/check')

  const canaryRes = await app.fetch(new Request('https://institor-inky.vercel.app/canary/ping'))
  assert.equal(canaryRes.status, 402)
  const canaryReqd = JSON.parse(Buffer.from(canaryRes.headers.get('payment-required'), 'base64').toString())
  assert.equal(canaryReqd.extensions?.bazaar, undefined)
})

test('/api/books/:label stamps claim.at before booksOf runs and passes matching asOf', async () => {
  let finishedAt = 0
  let receivedAsOf = null
  const app = createApp({
    readStatus: async () => 'solvent',
    facilitator: stubFacilitator(),
    readBooks: async (_label, opts) => {
      receivedAsOf = opts?.asOf
      await new Promise(r => setTimeout(r, 30))
      finishedAt = Date.now()
      return { scope: { hedera: [], base: [] }, rows: [], totals: { revenueUsd: 0, costUsd: 0, netUsd: 0 }, malformed: [] }
    },
  })
  const res = await app.fetch(new Request('http://localhost/api/books/scout'))
  assert.equal(res.status, 200)
  const body = await res.json()
  assert.ok(Date.parse(body.at) < finishedAt, `claim.at (${body.at}) should precede booksOf completion (${new Date(finishedAt).toISOString()})`)
  assert.equal(receivedAsOf, Date.parse(body.at) / 1000)
})

test('ENS gate fails closed with 503 on RPC errors, caches production unpaid probes, and bypasses cache on canary', async () => {
  const counts = { 'scout.institor.eth': 0, 'canary.institor.eth': 0 }
  let mode = 'solvent'
  const app = createApp({
    readStatus: async name => {
      counts[name] = (counts[name] ?? 0) + 1
      if (mode === 'error') throw new Error('sepolia rpc down')
      return mode
    },
    facilitator: stubFacilitator(),
    canaryAccount: '0.0.9990001',
    canaryEvm: '0x1111111111111111111111111111111111111111',
    canaryLedger: '0.0.9990002',
    canaryResolver: '0x2222222222222222222222222222222222222222',
  })

  // Unpaid production probes reuse the 60s cache; unpaid canary probes always read ENS fresh.
  assert.equal((await app.fetch(new Request('http://localhost/scout/read'))).status, 402)
  assert.equal((await app.fetch(new Request('http://localhost/scout/read'))).status, 402)
  assert.equal(counts['scout.institor.eth'], 1)

  assert.equal((await app.fetch(new Request('http://localhost/canary/ping'))).status, 402)
  assert.equal((await app.fetch(new Request('http://localhost/canary/ping'))).status, 402)
  assert.equal(counts['canary.institor.eth'], 2)

  // Empty status string formats cleanly as "not active" rather than double spaces.
  mode = ''
  const emptyRes = await app.fetch(new Request('http://localhost/canary/ping'))
  assert.equal(emptyRes.status, 410)
  assert.match((await emptyRes.json()).error, /is not active on ENS/)

  // ENS RPC outage fails closed with 503 on both paid production calls and test routes.
  mode = 'error'
  const errCanary = await app.fetch(new Request('http://localhost/canary/ping'))
  assert.equal(errCanary.status, 503)
  assert.equal(errCanary.headers.get('payment-required'), null)
  const errScoutPaid = await app.fetch(new Request('http://localhost/scout/read', { headers: { 'payment-signature': 'e30=' } }))
  assert.equal(errScoutPaid.status, 503)
  assert.equal(errScoutPaid.headers.get('payment-required'), null)
})
