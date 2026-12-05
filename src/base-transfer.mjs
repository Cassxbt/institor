// Moves USDC on Base between fleet wallets with no ETH on either side: a one-off local x402 route names
// the recipient as payee, the sender pays it, and PayAI's facilitator submits the EIP-3009 transfer and
// pays the gas. Only ever used inside the fleet; the books classify these as intercompany.
import { serve } from '@hono/node-server'
import { Hono } from 'hono'
import { createPublicClient, http, parseAbi } from 'viem'
import { base } from 'viem/chains'
import { paymentMiddleware, x402ResourceServer } from '@x402/hono'
import { HTTPFacilitatorClient } from '@x402/core/server'
import { ExactEvmScheme as ServerScheme } from '@x402/evm/exact/server'
import { ExactEvmScheme as ClientScheme } from '@x402/evm'
import { wrapFetchWithPaymentFromConfig, decodePaymentResponseHeader } from '@x402/fetch'
import { usdc } from './config.mjs'

const FACILITATOR = 'https://facilitator.payai.network'
const chain = createPublicClient({ chain: base, transport: http('https://mainnet.base.org') })

export const usdcBalance = address =>
  chain.readContract({ address: usdc.base, abi: parseAbi(['function balanceOf(address) view returns (uint256)']), functionName: 'balanceOf', args: [address] })

export async function transferUsdc(signer, to, atomic, { port = 8788, memo = 'fleet transfer' } = {}) {
  if (atomic <= 0n) throw new Error('nothing to transfer')
  if (atomic > (await usdcBalance(signer.address))) throw new Error('balance too low')
  const app = new Hono()
  const server = new x402ResourceServer(new HTTPFacilitatorClient({ url: FACILITATOR })).register('eip155:8453', new ServerScheme())
  const accepts = { scheme: 'exact', network: 'eip155:8453', payTo: to, price: { amount: atomic.toString(), asset: usdc.base, extra: { name: 'USD Coin', version: '2' } } }
  app.use(paymentMiddleware({ 'GET /transfer': { accepts, description: memo } }, server))
  app.get('/transfer', c => c.json({ ok: true }))
  const listener = serve({ fetch: app.fetch, port })
  try {
    const pay = wrapFetchWithPaymentFromConfig(fetch, {
      schemes: [{ network: 'eip155:8453', client: new ClientScheme(signer) }],
      // Pay exactly the transfer we built: same payee, amount and asset, nothing else.
      paymentRequirementsSelector: (_, offers) => {
        const offer = offers.find(o => o.payTo.toLowerCase() === to.toLowerCase() && BigInt(o.amount) === atomic && o.asset.toLowerCase() === usdc.base.toLowerCase())
        if (!offer) throw new Error(`unexpected quote ${JSON.stringify(offers)}`)
        return offer
      },
    })
    const res = await pay(`http://localhost:${port}/transfer`)
    const header = res.headers.get('payment-response')
    const settlement = header ? decodePaymentResponseHeader(header) : null
    if (!settlement?.success) throw new Error(`transfer failed: ${res.status} ${await res.text()}`)
    return settlement.transaction
  } finally {
    listener.close()
  }
}
