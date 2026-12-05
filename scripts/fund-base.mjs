// Moves USDC on Base from the parent to an agent with no ETH on either side: a one-off local x402
// route names the agent as payee, the parent pays it, and PayAI's facilitator submits the EIP-3009
// transfer and pays the gas. The agent's books show it as capital from the parent, not revenue.
import { serve } from '@hono/node-server'
import { Hono } from 'hono'
import { createPublicClient, http, parseAbi } from 'viem'
import { base } from 'viem/chains'
import { paymentMiddleware, x402ResourceServer } from '@x402/hono'
import { HTTPFacilitatorClient } from '@x402/core/server'
import { ExactEvmScheme as ServerScheme } from '@x402/evm/exact/server'
import { ExactEvmScheme as ClientScheme } from '@x402/evm'
import { wrapFetchWithPaymentFromConfig, decodePaymentResponseHeader } from '@x402/fetch'
import { account } from '../src/config.mjs'
import { usdc } from '../src/config.mjs'

const [role, amount] = [process.argv[2], process.argv[3]]
const send = process.argv.includes('--send')
if (!['agent-a', 'agent-b'].includes(role) || !/^\d+(\.\d{1,6})?$/.test(amount ?? '')) throw new Error('usage: node scripts/fund-base.mjs <agent-a|agent-b> <usdc> [--send]')

const atomic = BigInt(Math.round(Number(amount) * 1e6))
const parent = account('parent')
const payee = account(role).address
const chain = createPublicClient({ chain: base, transport: http('https://mainnet.base.org') })
const balance = a => chain.readContract({ address: usdc.base, abi: parseAbi(['function balanceOf(address) view returns (uint256)']), functionName: 'balanceOf', args: [a] })

const [before, payeeBefore] = await Promise.all([balance(parent.address), balance(payee)])
console.log(`parent ${parent.address}: ${Number(before) / 1e6} USDC; ${role} ${payee}: ${Number(payeeBefore) / 1e6} USDC; moving ${amount}`)
if (atomic > before) throw new Error('parent balance too low')
if (!send) process.exit(console.log('dry run; pass --send to execute'))

const app = new Hono()
const server = new x402ResourceServer(new HTTPFacilitatorClient({ url: 'https://facilitator.payai.network' })).register('eip155:8453', new ServerScheme())
app.use(paymentMiddleware({ 'GET /capital': { accepts: { scheme: 'exact', network: 'eip155:8453', payTo: payee, price: { amount: atomic.toString(), asset: usdc.base, extra: { name: 'USD Coin', version: '2' } } }, description: `Capital from the parent to ${role}` } }, server))
app.get('/capital', c => c.json({ ok: true }))
const listener = serve({ fetch: app.fetch, port: 8788 })

try {
  const pay = wrapFetchWithPaymentFromConfig(fetch, {
    schemes: [{ network: 'eip155:8453', client: new ClientScheme(parent) }],
    paymentRequirementsSelector: (_, accepts) => {
      const offer = accepts.find(a => a.payTo.toLowerCase() === payee.toLowerCase() && BigInt(a.amount) === atomic && a.asset.toLowerCase() === usdc.base.toLowerCase())
      if (!offer) throw new Error(`unexpected quote ${JSON.stringify(accepts)}`)
      return offer
    },
  })
  const res = await pay('http://localhost:8788/capital')
  const receipt = res.headers.get('payment-response')
  console.log('status', res.status, receipt ? decodePaymentResponseHeader(receipt) : await res.text())
  await new Promise(r => setTimeout(r, 4000))
  console.log(`after: parent ${Number(await balance(parent.address)) / 1e6} USDC, ${role} ${Number(await balance(payee)) / 1e6} USDC`)
} finally {
  listener.close()
}
