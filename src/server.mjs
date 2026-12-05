import { createHash } from 'node:crypto'
import { Hono } from 'hono'
import { paymentMiddleware, x402ResourceServer } from '@x402/hono'
import { HTTPFacilitatorClient } from '@x402/core/server'
import { ExactHederaScheme } from '@x402/hedera/exact/server'
import { fleet } from './config.mjs'
import { accounts, mirror } from './hedera.mjs'
import { append } from './ledger.mjs'
import { createLineage } from './books/lineage.mjs'
import { check } from './products/censor.mjs'

const FACILITATOR = 'https://api.blocky402.com'
const NETWORK = 'hedera:mainnet'
const ACCOUNT_ID = /^0\.0\.\d{1,10}$/

const agentByAccount = Object.fromEntries(fleet.agents.map(a => [accounts[a.key], a]))
const get = path => mirror(path).catch(e => (String(e).includes(': 404') ? null : Promise.reject(e)))

export const services = {
  'censor.check': { agent: 'agent-b', route: 'GET /censor/check', tinybars: '50000000', description: "Arm's-length revenue check for a Hedera account: which inbound payers are external and which trace back to the account's own funding." },
}

const routes = Object.fromEntries(
  Object.values(services).map(s => [
    s.route,
    {
      accepts: { scheme: 'exact', network: NETWORK, payTo: accounts[s.agent], price: { amount: s.tinybars, asset: '0.0.0' } },
      description: s.description,
      mimeType: 'application/json',
    },
  ]),
)

const resourceServer = new x402ResourceServer(new HTTPFacilitatorClient({ url: FACILITATOR }))
  .register(NETWORK, new ExactHederaScheme())
  .onAfterSettle(async ({ result, requirements, paymentPayload }) => {
    const agent = agentByAccount[requirements.payTo]
    if (!agent || !result.success) return
    const service = Object.keys(services).find(k => accounts[services[k].agent] === requirements.payTo)
    const req = createHash('sha256').update(String(paymentPayload.resource?.url ?? '')).digest('hex').slice(0, 32)
    const entry = { type: 'sale', service, tx: result.transaction, payer: result.payer, asset: '0.0.0', amount: requirements.amount, req }
    try {
      await append(agent, entry)
    } catch (e) {
      console.error('ledger append failed after settlement', entry, e)
    }
  })

export const app = new Hono()

app.get('/', c => c.json({ fleet: 'institor.eth', services: Object.entries(services).map(([id, s]) => ({ id, route: s.route, priceHbar: Number(s.tinybars) / 1e8, payTo: accounts[s.agent], ens: `${fleet.agents.find(a => a.key === s.agent).label}.institor.eth` })) }))

// Validate before the paywall so nobody pays for a request that can only fail.
app.use('/censor/check', async (c, next) => {
  if (!ACCOUNT_ID.test(c.req.query('account') ?? '')) return c.json({ error: 'pass ?account=0.0.<number>' }, 400)
  if (!(await get(`/accounts/${c.req.query('account')}?transactions=false`))) return c.json({ error: 'account not found on Hedera mainnet' }, 404)
  await next()
})

app.use(paymentMiddleware(routes, resourceServer))

app.get('/censor/check', async c => c.json(await check(c.req.query('account'), { get, lineage: createLineage(get) })))
