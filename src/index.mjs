import { createHash } from 'node:crypto'
import { Hono } from 'hono'
import { cors } from 'hono/cors'
import { waitUntil } from '@vercel/functions'
import { paymentMiddleware, x402ResourceServer } from '@x402/hono'
import { HTTPFacilitatorClient } from '@x402/core/server'
import { ExactHederaScheme } from '@x402/hedera/exact/server'
import { fleet } from './config.mjs'
import { accounts, mirrorOrNull as get } from './hedera.mjs'
import { append } from './ledger.mjs'
import { createLineage } from './books/lineage.mjs'
import { check } from './products/censor.mjs'

const FACILITATOR = 'https://api.blocky402.com'
const NETWORK = 'hedera:mainnet'
const ACCOUNT_ID = /^0\.0\.\d{1,10}$/
const CACHE_MS = 10 * 60 * 1000

const lineage = createLineage(get)
const reports = new Map()
const cached = (key, fn) => {
  const hit = reports.get(key)
  if (hit && Date.now() - hit.at < CACHE_MS) return hit.value
  const value = fn().catch(e => (reports.delete(key), Promise.reject(e)))
  reports.set(key, { at: Date.now(), value })
  return value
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
      if (!(await get(`/accounts/${account}?transactions=false`))) return c.json({ error: 'account not found on Hedera mainnet' }, 404)
    },
    run: c => cached(c.req.query('account'), () => check(c.req.query('account'), { get, lineage })),
  },
}

const agentOf = s => fleet.agents.find(a => a.key === s.agent)

const resourceServer = new x402ResourceServer(new HTTPFacilitatorClient({ url: FACILITATOR }))
  .register(NETWORK, new ExactHederaScheme())
  .onAfterSettle(async ({ result, requirements, paymentPayload }) => {
    if (!result.success) return
    const url = new URL(String(paymentPayload.resource?.url ?? 'http://x/'))
    const service = services[url.pathname]
    if (!service || requirements.payTo !== accounts[service.agent]) return
    const entry = {
      type: 'sale',
      service: service.id,
      tx: result.transaction,
      payer: result.payer,
      asset: requirements.asset,
      amount: requirements.amount,
      req: createHash('sha256').update(url.pathname + url.search).digest('hex'),
    }
    // After the response: a slow ledger write must never hold up a buyer who has already paid.
    waitUntil(appendWithRetry(agentOf(service), entry))
  })

async function appendWithRetry(agent, entry, attempts = 3) {
  for (let i = 1; i <= attempts; i++) {
    try {
      return await append(agent, entry)
    } catch (e) {
      if (i === attempts) console.error('ledger append failed after settlement', JSON.stringify(entry), e)
      else await new Promise(r => setTimeout(r, 1000 * i))
    }
  }
}

const routes = Object.fromEntries(
  Object.entries(services).map(([path, s]) => [
    `GET ${path}`,
    {
      accepts: { scheme: 'exact', network: NETWORK, payTo: accounts[s.agent], price: { amount: s.tinybars, asset: '0.0.0' } },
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
      ens: `${agentOf(s).label}.${fleet.parent.name}`,
    })),
  }),
)

// Validate before the paywall so nobody pays for a request that can only fail.
for (const [path, s] of Object.entries(services)) app.use(path, async (c, next) => (await s.validate(c)) ?? next())

app.use(paymentMiddleware(routes, resourceServer))

for (const [path, s] of Object.entries(services)) app.get(path, async c => c.json(await s.run(c)))

export { app }
export default app
