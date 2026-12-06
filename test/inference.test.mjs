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
    err => err.outcome === 'settled' && err.settled === true && err.cost?.tx === '0.0.10571514@1796520000.000000001' && err.cost?.vendor === 'rhizo',
  )
  assert.equal(blockrunCalled, false)
})

test('known settlement plus body stream failure preserves cost and never invokes fallback on Rhizo or BlockRun', async () => {
  const paid = []
  const streamBrokenFetch = async (input, init = {}) => {
    const url = input instanceof Request ? input.url : String(input)
    const headers = new Headers(init.headers ?? (input instanceof Request ? input.headers : undefined))
    const isRhizo = url === RHIZO_ENDPOINT
    if (!headers.has('payment-signature')) {
      const offer = isRhizo
        ? { scheme: 'exact', network: 'hedera:mainnet', amount: '6000000', asset: '0.0.0', payTo: '0.0.10976418', maxTimeoutSeconds: 300, extra: { feePayer: '0.0.10571514' } }
        : { scheme: 'exact', network: 'eip155:8453', amount: '2000', asset: '0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913', payTo: '0xe9030014f5dae217d0a152f02a043567b16c1abf', maxTimeoutSeconds: 300 }
      return new Response('{}', { status: 402, headers: { 'payment-required': b64({ x402Version: 2, resource: { url }, accepts: [offer] }) } })
    }
    paid.push(isRhizo ? 'rhizo' : 'blockrun')
    return new Response(
      new ReadableStream({ start(c) { c.error(new Error('stream dropped after settlement')) } }),
      {
        status: 200,
        headers: {
          'payment-response': b64({ success: true, transaction: isRhizo ? '0.0.10571514@1796520000.000000002' : '0xdef', network: isRhizo ? 'hedera:mainnet' : 'eip155:8453' }),
        },
      },
    )
  }

  await assert.rejects(
    ask(agent, 'test prompt', { fetch: streamBrokenFetch, hederaScheme: fakeScheme, evmScheme: fakeScheme }),
    err => err.outcome === 'settled' && err.settled === true && err.cost?.tx === '0.0.10571514@1796520000.000000002' && err.cost?.amount === '6000000',
  )
  assert.deepEqual(paid, ['rhizo'])

  // Same discipline on BlockRun when Rhizo fails pre-dispatch.
  const paidBlockRun = []
  const brBrokenFetch = async (input, init = {}) => {
    const url = input instanceof Request ? input.url : String(input)
    if (url === RHIZO_ENDPOINT) return new Response('down', { status: 503 })
    return streamBrokenFetch(input, init)
  }
  await assert.rejects(
    ask(agent, 'test prompt', { fetch: brBrokenFetch, hederaScheme: fakeScheme, evmScheme: fakeScheme }),
    err => err.outcome === 'settled' && err.settled === true && err.cost?.vendor === 'blockrun.ai' && err.cost?.tx === '0xdef',
  )
  assert.equal(paidBlockRun.length, 0)
})

test('post-dispatch transport failure or timeout returns uncertain outcome without calling BlockRun, while explicit unpaid rejection can fall back', async () => {
  const paid = []
  const resetAfterDispatch = async (input, init = {}) => {
    const url = input instanceof Request ? input.url : String(input)
    const headers = new Headers(init.headers ?? (input instanceof Request ? input.headers : undefined))
    const isRhizo = url === RHIZO_ENDPOINT
    if (!headers.has('payment-signature')) {
      const offer = isRhizo
        ? { scheme: 'exact', network: 'hedera:mainnet', amount: '6000000', asset: '0.0.0', payTo: '0.0.10976418', maxTimeoutSeconds: 300, extra: { feePayer: '0.0.10571514' } }
        : { scheme: 'exact', network: 'eip155:8453', amount: '2000', asset: '0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913', payTo: '0xe9030014f5dae217d0a152f02a043567b16c1abf', maxTimeoutSeconds: 300 }
      return new Response('{}', { status: 402, headers: { 'payment-required': b64({ x402Version: 2, resource: { url }, accepts: [offer] }) } })
    }
    paid.push(isRhizo ? 'rhizo' : 'blockrun')
    throw new TypeError('connection reset after payment dispatch')
  }

  await assert.rejects(
    ask(agent, 'test prompt', { fetch: resetAfterDispatch, hederaScheme: fakeScheme, evmScheme: fakeScheme }),
    err => err.outcome === 'uncertain' && err.dispatched === true && err.pendingCost?.vendor === 'rhizo' && err.pendingCost?.amount === '6000000',
  )
  assert.deepEqual(paid, ['rhizo'])

  // Per-vendor timeout AFTER dispatch must also stay uncertain without falling back.
  const paidTimeout = []
  const slowAfterDispatch = async (input, init = {}) => {
    const url = input instanceof Request ? input.url : String(input)
    const headers = new Headers(init.headers ?? (input instanceof Request ? input.headers : undefined))
    if (!headers.has('payment-signature')) {
      return new Response('{}', { status: 402, headers: { 'payment-required': b64({ x402Version: 2, resource: { url }, accepts: [{ scheme: 'exact', network: 'hedera:mainnet', amount: '6000000', asset: '0.0.0', payTo: '0.0.10976418', maxTimeoutSeconds: 300, extra: { feePayer: '0.0.10571514' } }] }) } })
    }
    paidTimeout.push('rhizo')
    const sig = init.signal ?? (input instanceof Request ? input.signal : undefined)
    return new Promise((_, reject) => {
      if (sig?.aborted) return reject(sig.reason ?? new Error('aborted'))
      // AbortSignal.timeout uses an unref'd timer in Node; hold a ref like a real socket until abort fires.
      const socket = setTimeout(() => {}, 1000)
      sig?.addEventListener('abort', () => { clearTimeout(socket); reject(sig.reason ?? new Error('aborted')) }, { once: true })
    })
  }
  await assert.rejects(
    ask(agent, 'test prompt', { timeoutMs: 25, fetch: slowAfterDispatch, hederaScheme: fakeScheme, evmScheme: () => { throw new Error('must not call BlockRun') } }),
    err => err.outcome === 'uncertain' && err.dispatched === true,
  )
  assert.deepEqual(paidTimeout, ['rhizo'])

  // Pre-dispatch caller abort must not fall back either.
  const ac = new AbortController()
  ac.abort(new Error('caller cancelled'))
  await assert.rejects(
    ask(agent, 'test prompt', { signal: ac.signal, fetch: async () => { throw ac.signal.reason }, hederaScheme: fakeScheme, evmScheme: () => { throw new Error('must not call BlockRun') } }),
  )

  // Explicit settlement.success === false proves Rhizo did NOT settle -> safe fallback to BlockRun.
  const rejectedFetch = async (input, init = {}) => {
    const url = input instanceof Request ? input.url : String(input)
    const headers = new Headers(init.headers ?? (input instanceof Request ? input.headers : undefined))
    const isRhizo = url === RHIZO_ENDPOINT
    if (!headers.has('payment-signature')) {
      const offer = isRhizo
        ? { scheme: 'exact', network: 'hedera:mainnet', amount: '6000000', asset: '0.0.0', payTo: '0.0.10976418', maxTimeoutSeconds: 300, extra: { feePayer: '0.0.10571514' } }
        : { scheme: 'exact', network: 'eip155:8453', amount: '2000', asset: '0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913', payTo: '0xe9030014f5dae217d0a152f02a043567b16c1abf', maxTimeoutSeconds: 300 }
      return new Response('{}', { status: 402, headers: { 'payment-required': b64({ x402Version: 2, resource: { url }, accepts: [offer] }) } })
    }
    if (isRhizo) {
      return new Response('settlement rejected', { status: 402, headers: { 'payment-response': b64({ success: false, transaction: '', network: 'hedera:mainnet' }) } })
    }
    return new Response(JSON.stringify({ choices: [{ message: { content: 'fallback ok' } }] }), {
      status: 200,
      headers: { 'payment-response': b64({ success: true, transaction: '0xfallback', network: 'eip155:8453' }) },
    })
  }
  const fb = await ask(agent, 'test prompt', { fetch: rejectedFetch, hederaScheme: fakeScheme, evmScheme: fakeScheme })
  assert.equal(fb.text, 'fallback ok')
  assert.equal(fb.cost.vendor, 'blockrun.ai')
})

test('paid HTTP 200 with invalid JSON, missing choices, empty text, or non-string content fails as settled without fallback', async () => {
  const badBodies = [
    'not json at all',
    JSON.stringify({}),
    JSON.stringify({ choices: [] }),
    JSON.stringify({ choices: [{ message: { content: '   ' } }] }),
    JSON.stringify({ choices: [{ message: { content: 42 } }] }),
  ]
  for (const bodyText of badBodies) {
    let blockrunCalled = false
    const fn = async (input, init = {}) => {
      const url = input instanceof Request ? input.url : String(input)
      const headers = new Headers(init.headers ?? (input instanceof Request ? input.headers : undefined))
      if (!headers.has('payment-signature')) {
        return new Response('{}', { status: 402, headers: { 'payment-required': b64({ x402Version: 2, resource: { url }, accepts: [{ scheme: 'exact', network: 'hedera:mainnet', amount: '6000000', asset: '0.0.0', payTo: '0.0.10976418', maxTimeoutSeconds: 300, extra: { feePayer: '0.0.10571514' } }] }) } })
      }
      return new Response(bodyText, {
        status: 200,
        headers: { 'payment-response': b64({ success: true, transaction: '0.0.10571514@1796520000.000000009', network: 'hedera:mainnet' }) },
      })
    }
    await assert.rejects(
      ask(agent, 'test prompt', { fetch: fn, hederaScheme: fakeScheme, evmScheme: () => { blockrunCalled = true; return fakeScheme() } }),
      err => err.outcome === 'settled' && err.settled === true && err.cost?.tx === '0.0.10571514@1796520000.000000009',
    )
    assert.equal(blockrunCalled, false)
  }
})
