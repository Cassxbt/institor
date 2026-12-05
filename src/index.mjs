import { createHash } from 'node:crypto'
import { Hono } from 'hono'
import { cors } from 'hono/cors'
import { waitUntil } from '@vercel/functions'
import { createPublicClient, http } from 'viem'
import { sepolia } from 'viem/chains'
import { normalize } from 'viem/ens'
import { paymentMiddleware, x402ResourceServer } from '@x402/hono'
import { HTTPFacilitatorClient } from '@x402/core/server'
import { ExactHederaScheme } from '@x402/hedera/exact/server'
import { SEPOLIA_RPC, fleet } from './config.mjs'
import { accounts, mirrorOrNull as get } from './hedera.mjs'
import { append } from './ledger.mjs'
import { ask } from './inference.mjs'
import { createLineage } from './books/lineage.mjs'
import { check } from './products/censor.mjs'
import { read as scoutRead } from './products/scout.mjs'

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
  return (key, fn) => {
    const hit = map.get(key)
    if (hit && Date.now() - hit.at < ms) return hit.value
    if (map.size >= limit) map.delete(map.keys().next().value)
    const value = fn().catch(e => (map.delete(key), Promise.reject(e)))
    map.set(key, { at: Date.now(), value })
    return value
  }
}
const reports = ttlCache(10 * MINUTE, 500)
const reads = ttlCache(MINUTE / 2, 1)
const exists = ttlCache(10 * MINUTE, 5000)
const statuses = ttlCache(MINUTE, 10)

const agentOf = s => fleet.agents.find(a => a.key === s.agent)
const ensName = agent => `${agent.label}.${fleet.parent.name}`

async function appendWithRetry(agent, entry, attempts = 3) {
  for (let i = 1; i <= attempts; i++) {
    try {
      return await append(agent, entry)
    } catch (e) {
      if (i === attempts) console.error('ledger append failed', JSON.stringify(entry), e)
      else await new Promise(r => setTimeout(r, 1000 * i))
    }
  }
}

// The agent buys its own inference for the note. If it cannot (no float, vendor down), the product
// still ships without a note and says why: the agent throttles its own spending, it does not stop selling.
async function note(agent, prompt) {
  try {
    const r = await Promise.race([ask(agent, prompt), new Promise((_, reject) => setTimeout(() => reject(new Error('inference timed out')), NOTE_TIMEOUT_MS))])
    waitUntil(appendWithRetry(agent, r.cost))
    return { text: r.text, paidBy: ensName(agent), cost: { usdc: Number(r.cost.amount) / 1e6, tx: r.cost.tx, chain: r.cost.chain } }
  } catch (e) {
    console.error('inference skipped', e.message)
    return { text: null, skipped: 'inference unavailable or out of float' }
  }
}

export const services = {
  '/censor/check': {
    id: 'censor.check',
    agent: 'agent-b',
    tinybars: '50000000',
    description: "Arm's-length revenue check for a Hedera account: which inbound payers are external and which trace back to the account's own funding.",
    async validate(c) {
      const account = c.req.query('account') ?? ''
      if (!ACCOUNT_ID.test(account)) return c.json({ error: 'pass ?account=0.0.<number>' }, 400)
      if (!(await exists(account, () => get(`/accounts/${account}?transactions=false`).then(Boolean)))) return c.json({ error: 'account not found on Hedera mainnet' }, 404)
    },
    run(c, agent) {
      const account = c.req.query('account')
      return reports(account, async () => {
        const report = await check(account, { get, lineage })
        const top = report.payers.slice(0, 8).map(p => `${p.payer} ${p.verdict}${p.dust ? ' (dust)' : ''} $${p.usd}`).join('; ')
        const verdict = await note(agent, `You audit an AI agent's revenue. Hedera account ${account}: inbound $${report.inboundUsd}, external $${report.externalUsd}, related or self $${report.relatedUsd}, unverified $${report.unverifiedUsd}. Payers: ${top || 'none'}. In two plain sentences, say how much of this income is arm's-length and what a judge should conclude. Do not invent facts.`)
        return { generatedAt: new Date().toISOString(), ...report, verdict }
      })
    },
  },
  '/scout/read': {
    id: 'scout.read',
    agent: 'agent-a',
    tinybars: '20000000',
    description: "Hedera's main HBAR/USDC pool (SaucerSwap V2) against the Chainlink HBAR/USD feed: agree, diverged or oracle stale, with the block and oracle round to reproduce it.",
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

const resourceServer = new x402ResourceServer(new HTTPFacilitatorClient({ url: FACILITATOR }))
  .register(NETWORK, new ExactHederaScheme())
  .onAfterSettle(async ({ result, requirements, transportContext }) => {
    if (!result.success) return
    // The path comes from the server's own request context, never from the client-echoed resource URL.
    const request = transportContext?.request
    const service = services[request?.path]
    if (!service || requirements.payTo !== accounts[service.agent]) {
      console.error('settled payment with no matching service', request?.path, result.transaction)
      return
    }
    const query = new URL(request.adapter.getUrl()).search
    const entry = {
      type: 'sale',
      service: service.id,
      tx: result.transaction,
      payer: result.payer,
      asset: requirements.asset,
      amount: requirements.amount,
      req: createHash('sha256').update(request.path + query).digest('hex'),
    }
    // After the response: a slow ledger write must never hold up a buyer who has already paid.
    waitUntil(appendWithRetry(agentOf(service), entry))
  })

const routes = Object.fromEntries(
  Object.entries(services).map(([path, s]) => [
    `GET ${path}`,
    {
      // Upfront: the payment settles before the handler runs, so no work or inference is bought for a
      // payment that never settles (a replayed or drained payload).
      accepts: { scheme: 'exact', network: NETWORK, payTo: accounts[s.agent], price: { amount: s.tinybars, asset: '0.0.0' }, extra: { paymentFlow: 'upfront' } },
      description: s.description,
      mimeType: 'application/json',
    },
  ]),
)

const app = new Hono()
app.use('*', cors({ origin: '*', exposeHeaders: ['payment-required', 'payment-response'] }))

app.get('/', c =>
  c.json({
    fleet: fleet.parent.name,
    services: Object.entries(services).map(([path, s]) => ({
      id: s.id,
      route: `GET ${path}`,
      priceHbar: Number(s.tinybars) / 1e8,
      payTo: accounts[s.agent],
      ens: ensName(agentOf(s)),
      description: s.description,
    })),
  }),
)

// Before the paywall, so nobody pays for a request that can only fail. ENS is the switch: an agent the
// parent has marked insolvent does not sell, and if ENS cannot be read the service fails closed.
for (const [path, s] of Object.entries(services))
  app.use(path, async (c, next) => {
    const name = ensName(agentOf(s))
    let status
    try {
      status = await statuses(name, () => ens.getEnsText({ name: normalize(name), key: 'agent-status' }))
    } catch {
      return c.json({ error: `could not read ${name} on ENS; not selling until it can` }, 503)
    }
    if (status !== 'solvent') return c.json({ error: `${name} is ${status ?? 'not active'} on ENS and is not selling` }, 410)
    return (await s.validate(c)) ?? next()
  })

app.use(paymentMiddleware(routes, resourceServer))

for (const [path, s] of Object.entries(services)) app.get(path, async c => c.json(await s.run(c, agentOf(s))))

export { app }
export default app
