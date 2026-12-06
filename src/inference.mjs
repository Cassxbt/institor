// An agent buys its own inference over x402 from its own Base wallet and books the cost on its ledger.
import { wrapFetchWithPaymentFromConfig, decodePaymentResponseHeader } from '@x402/fetch'
import { ExactEvmScheme } from '@x402/evm'
import { account, usdc } from './config.mjs'
import { append } from './ledger.mjs'

const ENDPOINT = 'https://blockrun.ai/api/v1/chat/completions'
const MODEL = 'openai/gpt-4o-mini'
// $0.003: below a third of Scout's cheapest sale, so one note can never cost more than the sale earns.
const MAX_ATOMIC = 3_000n

export async function ask(agent, prompt, { maxTokens = 160 } = {}) {
  let quoted
  const pay = wrapFetchWithPaymentFromConfig(fetch, {
    schemes: [{ network: 'eip155:8453', client: new ExactEvmScheme(account(agent.key)) }],
    paymentRequirementsSelector: (_, accepts) => {
      quoted = accepts.find(a => a.network === 'eip155:8453' && a.asset.toLowerCase() === usdc.base.toLowerCase() && BigInt(a.amount) <= MAX_ATOMIC)
      if (!quoted) throw new Error(`inference quote above ${MAX_ATOMIC} atomic USDC: ${JSON.stringify(accepts)}`)
      return quoted
    },
  })
  const res = await pay(ENDPOINT, {
    method: 'POST',
    signal: AbortSignal.timeout(20_000),
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ model: MODEL, max_tokens: maxTokens, messages: [{ role: 'user', content: prompt }] }),
  })
  const header = res.headers.get('payment-response')
  const settlement = header ? decodePaymentResponseHeader(header) : null
  const body = await res.json()
  if (!res.ok || !settlement?.success) throw new Error(`inference failed: ${res.status} ${JSON.stringify(body).slice(0, 200)}`)
  const cost = { type: 'cost', what: 'inference', chain: 'eip155:8453', tx: settlement.transaction, asset: 'usdc', amount: quoted.amount, vendor: 'blockrun.ai' }
  return { text: body.choices?.[0]?.message?.content ?? '', cost, record: () => append(agent, cost) }
}
