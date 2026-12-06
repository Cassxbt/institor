import { test } from 'node:test'
import assert from 'node:assert/strict'
import { RHIZO_ENDPOINT, RHIZO_MAX_TINYBARS, RHIZO_MODEL, ask } from '../src/inference.mjs'

const agent = { key: 'agent-a', label: 'scout' }
const b64 = obj => Buffer.from(JSON.stringify(obj)).toString('base64')

const fakeScheme = () => ({
  scheme: 'exact',
  createPaymentPayload: async (version, req) => ({
    x402Version: version,
    accepted: req,
    payload: { transaction: 'dGVzdA==' },
  }),
})

function mockFetch({ rhizoAmount = '6316833', rhizoFail = false, rhizoSettledFail = false, rhizoAccepts = null, blockrunAmount = '2000', blockrunFail = false } = {}) {
  const calls = []
  const fn = async (input, init = {}) => {
    const url = input instanceof Request ? input.url : String(input)
    const headers = new Headers(init.headers ?? (input instanceof Request ? input.headers : undefined))
    const paid = Boolean(headers.get('payment-signature') || headers.get('x-payment'))
    calls.push({ url, paid })
    const isRhizo = url === RHIZO_ENDPOINT
    if (isRhizo && rhizoFail) return new Response('gateway down', { status: 502 })
    if (!isRhizo && blockrunFail) return new Response('gateway down', { status: 502 })

    if (!paid) {
      const accepts = isRhizo
        ? (rhizoAccepts ?? [
            { scheme: 'exact', network: 'hedera:mainnet', amount: '3000', asset: '0.0.456858', payTo: '0.0.10976418', maxTimeoutSeconds: 300, extra: { feePayer: '0.0.10571514' } },
            { scheme: 'exact', network: 'hedera:mainnet', amount: rhizoAmount, asset: '0.0.0', payTo: '0.0.10976418', maxTimeoutSeconds: 300, extra: { feePayer: '0.0.10571514' } },
          ])
        : [
            { scheme: 'exact', network: 'eip155:8453', amount: blockrunAmount, asset: '0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913', payTo: '0xe9030014f5dae217d0a152f02a043567b16c1abf', maxTimeoutSeconds: 300 },
          ]
      return new Response(JSON.stringify({ error: 'Payment required' }), {
        status: 402,
        headers: {
          'content-type': 'application/json',
          'payment-required': b64({ x402Version: 2, resource: { url }, accepts }),
        },
      })
    }

    const tx = isRhizo ? '0.0.10571514@1796520000.000000001' : '0xabc123'
    const network = isRhizo ? 'hedera:mainnet' : 'eip155:8453'
    if (isRhizo && rhizoSettledFail) {
      return new Response('model error', {
        status: 502,
        headers: {
          'payment-response': b64({ success: true, transaction: tx, network, payer: '0.0.10977550' }),
        },
      })
    }
    const text = isRhizo ? 'rhizo answer' : 'blockrun answer'
    return new Response(JSON.stringify({ choices: [{ message: { content: text } }] }), {
      status: 200,
      headers: {
        'content-type': 'application/json',
        'payment-response': b64({ success: true, transaction: tx, network, payer: isRhizo ? '0.0.10977550' : '0xb4a6' }),
      },
    })
  }
  return { fn, calls }
}

test('Rhizo quote at or under the HBAR cap is paid on Hedera without calling BlockRun', async () => {
  const { fn, calls } = mockFetch({ rhizoAmount: '6316833' })
  const r = await ask(agent, 'test prompt', {
    fetch: fn,
    hederaScheme: () => fakeScheme(),
    evmScheme: () => { throw new Error('should not touch BlockRun') },
  })
  assert.equal(RHIZO_MAX_TINYBARS, 6_500_000n)
  assert.ok(RHIZO_MODEL)
  assert.equal(r.text, 'rhizo answer')
  assert.deepEqual(r.cost, {
    type: 'cost',
    what: 'inference',
    chain: 'hedera:mainnet',
    tx: '0.0.10571514@1796520000.000000001',
    asset: '0.0.0',
    amount: '6316833',
    vendor: 'rhizo',
  })
  assert.ok(calls.every(c => c.url === RHIZO_ENDPOINT))
})

test('Rhizo quote above the HBAR cap falls back to BlockRun on Base', async () => {
  const { fn, calls } = mockFetch({ rhizoAmount: '6500001', blockrunAmount: '2000' })
  const r = await ask(agent, 'test prompt', {
    fetch: fn,
    hederaScheme: () => fakeScheme(),
    evmScheme: () => fakeScheme(),
  })
  assert.equal(r.text, 'blockrun answer')
  assert.equal(r.cost.vendor, 'blockrun.ai')
  assert.equal(r.cost.chain, 'eip155:8453')
  assert.equal(r.cost.asset, 'usdc')
  assert.equal(r.cost.amount, '2000')
  assert.equal(calls.filter(c => c.url === RHIZO_ENDPOINT && c.paid).length, 0)
})

test('when both Rhizo and BlockRun fail, ask rejects so callers skip the note', async () => {
  const { fn } = mockFetch({ rhizoFail: true, blockrunFail: true })
  await assert.rejects(
    ask(agent, 'test prompt', {
      fetch: fn,
      hederaScheme: () => fakeScheme(),
      evmScheme: () => fakeScheme(),
    }),
  )
})

test('ask does not forward tinybar cap to BlockRun USDC, records exact selected offer, and avoids double-spend after settled failure', async () => {
  // 1. Passing a Hedera tinybar cap must NOT widen BlockRun's $0.003 USDC cap to $6.50.
  const overUsdc = mockFetch({ rhizoFail: true, blockrunAmount: '5000' })
  await assert.rejects(
    ask(agent, 'test prompt', {
      cap: 6_500_000n,
      fetch: overUsdc.fn,
      hederaScheme: () => fakeScheme(),
      evmScheme: () => fakeScheme(),
    }),
  )

  // 2. When x402Client prefers authorization (6000000) over upfront (5000000), cost records the signed offer (6000000).
  const mixed = mockFetch({
    rhizoAccepts: [
      { scheme: 'exact', network: 'hedera:mainnet', amount: '5000000', asset: '0.0.0', payTo: '0.0.10976418', maxTimeoutSeconds: 300, extra: { feePayer: '0.0.10571514', paymentFlow: 'upfront' } },
      { scheme: 'exact', network: 'hedera:mainnet', amount: '6000000', asset: '0.0.0', payTo: '0.0.10976418', maxTimeoutSeconds: 300, extra: { feePayer: '0.0.10571514' } },
    ],
  })
  const picked = await ask(agent, 'test prompt', {
    fetch: mixed.fn,
    hederaScheme: () => fakeScheme(),
    evmScheme: () => { throw new Error('should not touch BlockRun') },
  })
  assert.equal(picked.cost.amount, '6000000')

  // 3. If Rhizo settles upfront and then returns 502, ask does not double-spend on BlockRun and attaches the settled cost.
  let blockrunCalled = false
  const settledErr = mockFetch({ rhizoSettledFail: true })
  await assert.rejects(
    ask(agent, 'test prompt', {
      fetch: settledErr.fn,
      hederaScheme: () => fakeScheme(),
      evmScheme: () => {
        blockrunCalled = true
        return fakeScheme()
      },
    }),
    err => err.settled === true && err.cost?.tx === '0.0.10571514@1796520000.000000001' && err.cost?.vendor === 'rhizo',
  )
  assert.equal(blockrunCalled, false)
})
