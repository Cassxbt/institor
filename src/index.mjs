import { createHash } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { Hono } from 'hono'
import { cors } from 'hono/cors'
import { waitUntil } from '@vercel/functions'
import { createPublicClient, http } from 'viem'
import { sepolia } from 'viem/chains'
import { normalize } from 'viem/ens'
import { paymentMiddleware, x402ResourceServer } from '@x402/hono'
import { HTTPFacilitatorClient } from '@x402/core/server'
import { bazaarResourceServerExtension, declareDiscoveryExtension } from '@x402/extensions/bazaar'
import { ExactHederaScheme } from '@x402/hedera/exact/server'
import { SEPOLIA_RPC, allAgents, fleet, fleetEvm } from './config.mjs'
import { canaryDeployment } from './canary-deployment.mjs'
import { accounts, mirrorOrNull as get } from './hedera.mjs'
import { append, ledgerOf, read as readLedger } from './ledger.mjs'
import { ask } from './inference.mjs'
import { createLineage } from './books/lineage.mjs'
import { check } from './products/censor.mjs'
import { read as scoutRead } from './products/scout.mjs'
import { booksOf } from './books/fetch.mjs'
import { evaluate } from './solvency.mjs'
import { readAgent } from './ens/read.mjs'

const FACILITATOR = 'https://api.blocky402.com'
const NETWORK = 'hedera:mainnet'
const ACCOUNT_ID = /^0\.0\.[1-9]\d{0,9}$/
const MINUTE = 60 * 1000

const lineage = createLineage(get)
const ens = createPublicClient({ chain: sepolia, transport: http(SEPOLIA_RPC, { timeout: 3000, retryCount: 1 }) })
const NOTE_TIMEOUT_MS = 25_000

// Small TTL caches, so repeat or unpaid requests cannot turn into unbounded upstream traffic.
function ttlCache(ms, limit) {
  const map = new Map()
  const getOrLoad = (key, fn) => {
    const hit = map.get(key)
    if (hit && Date.now() - hit.at < ms) return hit.value
    if (map.size >= limit) map.delete(map.keys().next().value)
    const value = fn().catch(e => (map.delete(key), Promise.reject(e)))
    map.set(key, { at: Date.now(), value })
    return value
  }
  getOrLoad.evict = key => map.delete(key)
  return getOrLoad
}
const reports = ttlCache(10 * MINUTE, 500)
const reads = ttlCache(MINUTE / 2, 1)
const exists = ttlCache(10 * MINUTE, 5000)

const agentOf = s => allAgents().find(a => a.key === s.agent)
const ensName = agent => `${agent.label}.${fleet.parent.name}`

function record(agent, entry) {
  return append(agent, entry).catch(e => console.error('ledger append failed', JSON.stringify(entry), e.message))
}

// The agent buys its own inference for the note. If it cannot (no float, vendor down), the product
// still ships without a note and says why: the agent throttles its own spending, it does not stop selling.
async function note(agent, prompt) {
  const ac = new AbortController()
  const timer = setTimeout(() => ac.abort(new Error('inference timed out')), NOTE_TIMEOUT_MS)
  try {
    const r = await ask(agent, prompt, { signal: ac.signal })
    waitUntil(record(agent, r.cost))
    const cost = r.cost.asset === '0.0.0'
      ? { hbar: Number(r.cost.amount) / 1e8, tx: r.cost.tx, chain: r.cost.chain, vendor: r.cost.vendor }
      : { usdc: Number(r.cost.amount) / 1e6, tx: r.cost.tx, chain: r.cost.chain, vendor: r.cost.vendor }
    return { text: r.text, paidBy: ensName(agent), cost }
  } catch (e) {
    if (e?.settled && e?.cost) waitUntil(record(agent, e.cost))
    console.error('inference skipped', e?.message ?? String(e))
    const skipped =
      e?.outcome === 'settled' ? 'inference settled but returned an unusable answer'
      : e?.outcome === 'uncertain' ? 'inference payment outcome uncertain; fallback skipped'
      : 'inference unavailable or out of float'
    return { text: null, skipped }
  } finally {
    clearTimeout(timer)
  }
}

export const services = {
  '/censor/check': {
    id: 'censor.check',
    agent: 'agent-b',
    tinybars: '50000000',
    description: 'Funding-link check for a Hedera account: which recent payers were funded by the account itself or its funders, which show no funding link, and which could not be traced. It cannot tell a sale from a gift.',
    bazaar: declareDiscoveryExtension({
      method: 'GET',
      input: { account: '0.0.10977550' },
      inputSchema: {
        required: ['account'],
        properties: {
          account: { type: 'string', pattern: '^0\\.0\\.[1-9]\\d{0,9}$', description: 'Hedera mainnet account id (0.0.<number>)' },
        },
        additionalProperties: false,
      },
      output: {
        example: {
          generatedAt: '2026-12-06T00:00:00.000Z',
          account: '0.0.10977550',
          window: { transactions: 25, from: '1796400000.000000000', to: '1796500000.000000000' },
          roots: ['0.0.10977550', '0.0.10977549'],
          inboundUsd: 1.5,
          unlinkedUsd: 0.25,
          relatedUsd: 1.25,
          notTracedUsd: 0,
          unverifiedUsd: 0,
          unlinkedShare: 0.166667,
          payers: [{ payer: '0.0.10977549', verdict: 'related', dust: false, payments: 2, dustPayments: 0, usd: 1.25, assets: ['HBAR'] }],
          method: 'Hedera mirror node only.',
          verdict: { text: 'Most inbound transfers trace to the account funder.', paidBy: 'censor.institor.eth', cost: { hbar: 0.063, tx: '0.0.10571514@1796500000.000000001', chain: 'hedera:mainnet', vendor: 'rhizo' } },
        },
        schema: {
          required: ['generatedAt', 'account', 'window', 'roots', 'inboundUsd', 'unlinkedUsd', 'relatedUsd', 'notTracedUsd', 'unverifiedUsd', 'payers', 'method', 'verdict'],
          properties: {
            generatedAt: { type: 'string' },
            account: { type: 'string' },
            window: { type: 'object' },
            roots: { type: 'array', items: { type: 'string' } },
            inboundUsd: { type: 'number' },
            unlinkedUsd: { type: 'number' },
            relatedUsd: { type: 'number' },
            notTracedUsd: { type: 'number' },
            unverifiedUsd: { type: 'number' },
            unlinkedShare: { type: ['number', 'null'] },
            payers: { type: 'array', items: { type: 'object' } },
            method: { type: 'string' },
            verdict: { type: 'object' },
          },
        },
      },
    }),
    async validate(c, { accountExists } = {}) {
      const account = c.req.query('account') ?? ''
      if (!ACCOUNT_ID.test(account)) return c.json({ error: 'pass ?account=0.0.<number>' }, 400)
      const checkExists = accountExists ?? (id => exists(id, () => get(`/accounts/${id}?transactions=false`).then(Boolean)))
      if (!(await checkExists(account))) return c.json({ error: 'account not found on Hedera mainnet' }, 404)
    },
    run(c, agent) {
      const account = c.req.query('account')
      return reports(account, async () => {
        const report = await check(account, { get, lineage })
        const top = report.payers.slice(0, 8).map(p => `${p.payer} ${p.verdict}${p.dust ? ' (dust)' : ''} $${p.usd}`).join('; ')
        const verdict = await note(agent, `You summarise a funding-link check of Hedera account ${account} over its latest ${report.window.transactions} transactions: inbound $${report.inboundUsd}; from payers with no funding link to the account found $${report.unlinkedUsd}; from the account itself or its funders $${report.relatedUsd}; unverified $${report.unverifiedUsd}. Payers: ${top || 'none'}. In two plain sentences, say what the funding links show and what the check cannot show (it cannot tell a sale from a gift, and no link found is not proof of independence). Do not call any payment earned revenue. Do not invent facts.`)
        return { generatedAt: new Date().toISOString(), ...report, verdict }
      })
    },
  },
  '/scout/read': {
    id: 'scout.read',
    agent: 'agent-a',
    tinybars: '20000000',
    description: "Hedera's main HBAR/USDC pool (SaucerSwap V2) against the Chainlink HBAR/USD feed: agree, diverged or oracle stale, with the block and oracle round to reproduce it.",
    bazaar: declareDiscoveryExtension({
      method: 'GET',
      input: {},
      inputSchema: { properties: {}, additionalProperties: false },
      output: {
        example: {
          at: '2026-12-06T00:00:00.000Z',
          block: '94000000',
          pool: { id: '0.0.3964804', address: '0x00000000000000000000000000000000003c7f84', pair: 'USDC/HBAR', feeBps: 15, decimals0: 6, decimals1: 8, sqrtPriceX96: '185000000000000000000000000000', tick: -275000, hbarUsd: 0.052 },
          oracle: { name: 'Chainlink HBAR / USD', proxy: '0xAF685FB45C12b92b5054ccb9313e135525F9b5d5', heartbeat: 86400, roundId: '18446744073709551616', hbarUsd: 0.052, updatedAt: 1796500000 },
          thresholdBps: 100,
          verdict: 'agree',
          divergenceBps: 4.2,
          ageSeconds: 120,
          note: { text: 'Pool and Chainlink agree within 5 bps.', paidBy: 'scout.institor.eth', cost: { hbar: 0.063, tx: '0.0.10571514@1796500000.000000001', chain: 'hedera:mainnet', vendor: 'rhizo' } },
        },
        schema: {
          required: ['at', 'block', 'pool', 'oracle', 'thresholdBps', 'verdict', 'note'],
          properties: {
            at: { type: 'string' },
            block: { type: 'string' },
            pool: { type: 'object', required: ['id', 'pair', 'hbarUsd'], properties: { id: { type: 'string' }, pair: { type: 'string' }, hbarUsd: { type: ['number', 'null'] } } },
            oracle: { type: 'object', required: ['name', 'hbarUsd', 'updatedAt'], properties: { name: { type: 'string' }, hbarUsd: { type: 'number' }, updatedAt: { type: 'integer' } } },
            thresholdBps: { type: 'number' },
            verdict: { type: 'string', enum: ['agree', 'diverged', 'oracle stale', 'pool invalid', 'oracle invalid'] },
            divergenceBps: { type: 'number' },
            ageSeconds: { type: 'integer' },
            note: { type: 'object' },
          },
        },
      },
    }),
    async validate() {},
    run(_c, agent) {
      return reads('read', async () => {
        const r = await scoutRead()
        const comment = await note(agent, `Hedera's SaucerSwap HBAR/USDC pool prices HBAR at $${r.pool.hbarUsd.toFixed(6)}; Chainlink HBAR/USD says $${r.oracle.hbarUsd} (updated ${r.ageSeconds}s ago). Divergence ${r.divergenceBps?.toFixed(1)} bps, verdict "${r.verdict}". In one sentence, tell an agent about to trade HBAR on Hedera whether to trust the pool price right now.`)
        return { ...r, note: comment }
      })
    },
  },
}

export const testServices = {
  '/canary/ping': {
    id: 'canary.ping',
    agent: 'canary',
    test: true,
    tinybars: '1000000',
    description: 'Test agent for live solvency shutdown verification: returns a timestamped ping while solvent, and 410 once shut down.',
    async validate() {},
    async run() {
      return { ok: true, agent: `canary.${fleet.parent.name}`, test: true, at: new Date().toISOString() }
    },
  },
}

const SPEC = readFileSync(new URL('../docs/SPEC.md', import.meta.url))
// The function owns every route on Vercel, including the root, so it serves the home page itself.
const HOME = readFileSync(new URL('../public/index.html', import.meta.url))

function normalizeServicePath(raw) {
  let decoded = raw
  try {
    decoded = decodeURIComponent(raw)
  } catch {}
  return decoded.replace(/\/+/g, '/').replace(/\/$/, '').toLowerCase() || '/'
}

const LEDGER_TIMEOUT_MS = 8_000

export function createApp({
  readStatus = name => ens.getEnsText({ name: normalize(name), key: 'agent-status' }),
  readAgentEns = readAgent,
  facilitator = new HTTPFacilitatorClient({ url: FACILITATOR }),
  writeLedger = append,
  ledgerTimeoutMs = LEDGER_TIMEOUT_MS,
  runService = (s, c, agent) => s.run(c, agent),
  readMarket = () => scoutRead(),
  readBooks = booksOf,
  keepAlive = waitUntil,
  canaryAccount = accounts.canary,
  canaryEvm = fleetEvm.canary,
  canaryLedger = ledgerOf('canary'),
  canaryResolver = canaryDeployment?.resolver,
  accountExists = id => exists(id, () => get(`/accounts/${id}?transactions=false`).then(Boolean)),
} = {}) {
  const canaryReady = Boolean(canaryAccount && canaryEvm && canaryLedger && canaryResolver)
  const activeServices = { ...services, ...(canaryReady ? testServices : {}) }
  const activeTests = canaryReady ? fleet.test : []
  const payToOf = s => (s.agent === 'canary' ? canaryAccount : accounts[s.agent])
  const canonicalServices = new Map(Object.keys(activeServices).map(p => [p.toLowerCase(), p]))
  const routes = Object.fromEntries(
    Object.entries(activeServices).map(([path, s]) => [
      `GET ${path}`,
      {
        // Upfront: the payment settles before the handler runs, so no work or inference is bought for a
        // payment that never settles (a replayed or drained payload).
        accepts: { scheme: 'exact', network: NETWORK, payTo: payToOf(s), price: { amount: s.tinybars, asset: '0.0.0' }, extra: { paymentFlow: 'upfront' } },
        description: s.description,
        mimeType: 'application/json',
        ...(s.bazaar && { extensions: s.bazaar }),
      },
    ]),
  )

  const statusCache = ttlCache(MINUTE, 10)
  // Wait up to ledgerTimeoutMs for the receipt, so the buyer is not held open by slow consensus, and keep
  // the function alive until the write finishes: a write still queued behind another one when the
  // response goes out would otherwise be frozen with the function and lost.
  async function recordBounded(agent, entry) {
    let timer
    const write = writeLedger(agent, entry).catch(e => console.error('ledger append failed', JSON.stringify(entry), e.message))
    keepAlive(write)
    await Promise.race([
      write,
      new Promise(resolve => {
        timer = setTimeout(() => {
          console.error('ledger append timed out', JSON.stringify(entry))
          resolve()
        }, ledgerTimeoutMs)
      }),
    ])
    clearTimeout(timer)
  }

  const resourceServer = new x402ResourceServer(facilitator)
    .register(NETWORK, new ExactHederaScheme())
    .registerExtension(bazaarResourceServerExtension)
    .onAfterSettle(async ({ result, requirements, transportContext }) => {
      if (!result.success) return
      // The path comes from the server's own request context, never from the client-echoed resource URL.
      const request = transportContext?.request
      const service = activeServices[request?.path]
      if (!service || requirements.payTo !== payToOf(service)) {
        console.error('settled payment with no matching service', request?.path, result.transaction)
        return
      }
      const query = new URL(request.adapter.getUrl()).search
      const c = request.adapter?.c
      if (!c) return
      c.set('settlement', {
        service,
        tx: result.transaction,
        payer: result.payer,
        asset: requirements.asset,
        amount: requirements.amount,
        req: createHash('sha256').update(request.path + query).digest('hex'),
      })
    })

  const app = new Hono()
  app.use('*', cors({ origin: '*', exposeHeaders: ['payment-required', 'payment-response'] }))

  // Public, read-only data for the site. Nothing here is paid for or signed; everything is cached.
  const json = (c, body) => c.body(JSON.stringify(body, (_, v) => (typeof v === 'bigint' ? v.toString() : v)), 200, { 'content-type': 'application/json', 'cache-control': 'public, s-maxage=60, stale-while-revalidate=300' })
  const publicCache = ttlCache(5 * MINUTE, 20)
  const labels = new Set([...fleet.agents, ...activeTests].map(a => a.label))
  const testLabels = new Set(activeTests.map(a => a.label))

  const describeAgent = async a => {
    const [path, s] = Object.entries(activeServices).find(([, svc]) => svc.agent === a.key)
    const hedera = a.key === 'canary' ? canaryAccount : accounts[a.key]
    const base = a.key === 'canary' ? canaryEvm : fleetEvm[a.key]
    const ledger = a.key === 'canary' ? canaryLedger : ledgerOf(a.label)
    return {
      label: a.label,
      ...(a.test && { test: true }),
      hedera,
      ledger,
      base,
      service: { id: s.id, route: `GET ${path}`, priceHbar: Number(s.tinybars) / 1e8, description: s.description },
      ens: await readAgentEns(ens, ensName(a)),
    }
  }

  app.get('/api/fleet', async c =>
    json(c, await publicCache('fleet', async () => ({
      parent: { name: fleet.parent.name, hedera: accounts[fleet.parent.key], ledger: ledgerOf('parent'), base: fleetEvm.parent },
      agents: await Promise.all(fleet.agents.map(describeAgent)),
      testAgents: await Promise.all(activeTests.map(describeAgent)),
      at: new Date().toISOString(),
    }))),
  )

  app.get('/api/books/:label', async c => {
    const label = c.req.param('label')
    if (!labels.has(label)) return c.json({ error: 'unknown agent' }, 404)
    return json(c, await publicCache(`books:${label}`, async () => {
      // Stamp and enforce asOf on both server and browser so mid-refresh writes never cause a snapshot mismatch.
      const at = new Date().toISOString()
      const books = await readBooks(label, { asOf: Date.parse(at) / 1000 })
      return { ...books, ...(testLabels.has(label) && { test: true }), verdict: evaluate(books, accounts[fleet.parent.key], fleetEvm.parent), at }
    }))
  })

  app.get('/api/parent', async c => json(c, await publicCache('parent', async () => ({ ledger: ledgerOf('parent'), entries: await readLedger('parent'), at: new Date().toISOString() }))))

  // Free preview exposes raw prices only; Scout sells the verdict, divergence, note and pinned context.
  const preview = ttlCache(15 * MINUTE, 1)
  app.get('/api/market', async c => {
    const m = await preview('market', () => readMarket())
    return json(c, {
      pool: { hbarUsd: m.pool?.hbarUsd },
      oracle: { hbarUsd: m.oracle?.hbarUsd, updatedAt: m.oracle?.updatedAt },
      block: m.block,
      at: m.at,
      preview: 'raw prices only; Scout sells the verdict, the note and the pinned context',
    })
  })

  app.get('/', c => c.body(HOME, 200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'public, max-age=60' }))
  app.get('/api/spec', c => c.body(SPEC, 200, { 'content-type': 'text/markdown; charset=utf-8' }))

  app.get('/api', c => {
    const formatService = ([path, s]) => ({ id: s.id, route: `GET ${path}`, priceHbar: Number(s.tinybars) / 1e8, payTo: payToOf(s), ens: ensName(agentOf(s)), description: s.description })
    const testList = canaryReady ? Object.entries(testServices).map(formatService) : []
    return json(c, {
      fleet: fleet.parent.name,
      services: Object.entries(services).map(formatService),
      ...(testList.length && { testServices: testList }),
    })
  })

  // Reject path variants that @x402/core normalises (trailing slash, doubled slash, different case)
  // before the ENS gate or paywall can ever run, so no buyer is challenged for a route that 404s.
  app.use('*', async (c, next) => {
    const raw = new URL(c.req.url).pathname
    const canon = canonicalServices.get(normalizeServicePath(raw))
    if (canon && raw !== canon) return c.json({ error: 'not found' }, 404)
    return next()
  })

  // Before the paywall, so nobody pays for a request that can only fail. ENS is the switch: an agent the
  // parent has marked insolvent does not sell, and if ENS cannot be read the service fails closed.
  for (const [path, s] of Object.entries(activeServices)) {
    app.use(path, async (c, next) => {
      const name = ensName(agentOf(s))
      const paying = Boolean(c.req.header('payment-signature') || c.req.header('x-payment'))
      let status
      try {
        // Production discovery probes use the 60s cache; paid requests and test routes always read ENS live.
        status = await (paying || s.test ? readStatus(name) : statusCache(name, () => readStatus(name)))
      } catch {
        return c.json({ error: `could not read ${name} on ENS; not selling until it can` }, 503)
      }
      if (status !== 'solvent') {
        if (paying || s.test) statusCache.evict(name)
        return c.json({ error: `${name} is ${status || 'not active'} on ENS and is not selling` }, 410)
      }
      return (await s.validate(c, { accountExists })) ?? next()
    })
    app.use(path, paymentMiddleware({ [`GET ${path}`]: routes[`GET ${path}`] }, resourceServer))
  }

  for (const [path, s] of Object.entries(activeServices))
    app.get(path, async c => {
      const settled = c.get('settlement')
      const agent = agentOf(settled?.service ?? s)
      let body
      try {
        body = JSON.stringify(await runService(s, c, agent))
      } catch (e) {
        if (settled) {
          await recordBounded(agent, {
            type: 'failed',
            service: settled.service.id,
            tx: settled.tx,
            payer: settled.payer,
            asset: settled.asset,
            amount: settled.amount,
            req: settled.req,
            reason: e?.message ?? String(e),
          })
          return c.json({ error: 'service failed after settlement', tx: settled.tx }, 502)
        }
        return c.json({ error: 'service failed' }, 502)
      }
      if (settled) {
        await recordBounded(agent, {
          type: 'sale',
          service: settled.service.id,
          tx: settled.tx,
          payer: settled.payer,
          asset: settled.asset,
          amount: settled.amount,
          req: settled.req,
          result: createHash('sha256').update(body).digest('hex'),
        })
      }
      return c.body(body, 200, { 'content-type': 'application/json' })
    })

  return app
}

const app = createApp()

export { app }
export default app
