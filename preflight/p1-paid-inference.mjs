import { readFileSync } from 'node:fs'
import { wrapFetchWithPaymentFromConfig, decodePaymentResponseHeader } from '@x402/fetch'
import { ExactEvmScheme } from '@x402/evm'
import { privateKeyToAccount } from 'viem/accounts'

const MAX_ATOMIC_USDC = 10_000n
const role = process.argv[2] ?? 'parent'
const { privateKey } = JSON.parse(readFileSync(new URL('../.keys/agents.json', import.meta.url)))[role]
const account = privateKeyToAccount(privateKey)

const pay = wrapFetchWithPaymentFromConfig(fetch, {
  schemes: [{ network: 'eip155:8453', client: new ExactEvmScheme(account) }],
  paymentRequirementsSelector: (_version, accepts) => {
    const offer = accepts.find(a => a.network === 'eip155:8453' && BigInt(a.amount) <= MAX_ATOMIC_USDC)
    if (!offer) throw new Error(`no Base offer under the ${MAX_ATOMIC_USDC} cap: ${JSON.stringify(accepts)}`)
    return offer
  },
})

const res = await pay('https://blockrun.ai/api/v1/chat/completions', {
  method: 'POST',
  headers: { 'content-type': 'application/json' },
  body: JSON.stringify({
    model: 'openai/gpt-4o-mini',
    max_tokens: 64,
    messages: [{ role: 'user', content: 'In one sentence: why should a pool price be checked against an oracle before trading?' }],
  }),
})
console.log('payer', account.address, 'status', res.status)
const receipt = res.headers.get('payment-response') ?? res.headers.get('x-payment-response')
if (receipt) console.log('settlement', decodePaymentResponseHeader(receipt))
console.log(JSON.stringify(await res.json()).slice(0, 600))
