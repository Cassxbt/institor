// An agent buys its own inference over x402: HBAR on Hedera from Rhizo first (closing the loop on
// one chain), falling back to USDC on Base from BlockRun if Rhizo fails or quotes above the cap.
import { x402Client } from '@x402/core/client'
import { wrapFetchWithPayment, decodePaymentResponseHeader } from '@x402/fetch'
import { createClientHederaSigner, PrivateKey } from '@x402/hedera'
import { ExactHederaScheme } from '@x402/hedera/exact/client'
import { ExactEvmScheme } from '@x402/evm'
import { account, usdc } from './config.mjs'
import { accounts } from './hedera.mjs'
import { keyOf } from './keys.mjs'
import { append } from './ledger.mjs'

export const RHIZO_ENDPOINT = 'https://api.rhizo.reza.dev/v1/chat/completions'
export const RHIZO_MODEL = 'nvidia/nemotron-3.5-bolt'
// 0.065 HBAR: below a third of Scout's 0.2 HBAR sale, so one note can never cost more than the sale earns.
export const RHIZO_MAX_TINYBARS = 6_500_000n

export const BLOCKRUN_ENDPOINT = 'https://blockrun.ai/api/v1/chat/completions'
export const BLOCKRUN_MODEL = 'openai/gpt-4o-mini'
// $0.003: same cap on Base USDC when falling back to BlockRun.
export const BLOCKRUN_MAX_ATOMIC = 3_000n

function parseJson(raw) {
  try {
    return JSON.parse(raw)
  } catch {
    return null
  }
}

export async function askRhizo(agent, prompt, { maxTokens = 160, cap = RHIZO_MAX_TINYBARS, fetch: fetchImpl = fetch, hederaScheme, hederaAccount } = {}) {
  const accountId = hederaAccount ?? accounts[agent.key]
  const scheme = hederaScheme
    ? hederaScheme(agent)
    : (() => {
        if (!accountId) throw new Error(`${agent.key} has no Hedera account id`)
        const { privateKey } = keyOf(agent.key)
        const signer = createClientHederaSigner(accountId, PrivateKey.fromStringECDSA(privateKey.slice(2)), { network: 'hedera:mainnet' })
        return new ExactHederaScheme(signer)
      })()

  let quoted
  const client = new x402Client()
    .register('hedera:mainnet', scheme)
    .setSpendControls({ allowedAssets: [{ network: 'hedera:mainnet', asset: '0.0.0', maxAmountPerPayment: cap.toString() }] })
    .registerPolicy((_, accepts) => {
      const ok = accepts.filter(a => a.network === 'hedera:mainnet' && a.asset === '0.0.0' && BigInt(a.amount) <= cap)
      quoted = ok[0]
      return ok
    })

  const res = await wrapFetchWithPayment(fetchImpl, client)(RHIZO_ENDPOINT, {
    method: 'POST',
    signal: AbortSignal.timeout(20_000),
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ model: RHIZO_MODEL, max_tokens: maxTokens, messages: [{ role: 'user', content: prompt }] }),
  })
  const header = res.headers.get('payment-response')
  const settlement = header ? decodePaymentResponseHeader(header) : null
  const raw = await res.text()
  const body = parseJson(raw)
  if (!res.ok || !settlement?.success || !quoted) throw new Error(`rhizo inference failed: ${res.status} ${raw.slice(0, 200)}`)
  const cost = { type: 'cost', what: 'inference', chain: 'hedera:mainnet', tx: settlement.transaction, asset: '0.0.0', amount: quoted.amount, vendor: 'rhizo' }
  return { text: body?.choices?.[0]?.message?.content ?? '', cost, record: () => append(agent, cost) }
}

export async function askBlockRun(agent, prompt, { maxTokens = 160, cap = BLOCKRUN_MAX_ATOMIC, fetch: fetchImpl = fetch, evmScheme } = {}) {
  const scheme = evmScheme ? evmScheme(agent) : new ExactEvmScheme(account(agent.key))
  let quoted
  const client = new x402Client()
    .register('eip155:8453', scheme)
    .setSpendControls({ allowedAssets: [{ network: 'eip155:8453', asset: usdc.base, maxAmountPerPayment: cap.toString() }] })
    .registerPolicy((_, accepts) => {
      const ok = accepts.filter(a => a.network === 'eip155:8453' && a.asset.toLowerCase() === usdc.base.toLowerCase() && BigInt(a.amount) <= cap)
      quoted = ok[0]
      return ok
    })
  const res = await wrapFetchWithPayment(fetchImpl, client)(BLOCKRUN_ENDPOINT, {
    method: 'POST',
    signal: AbortSignal.timeout(20_000),
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ model: BLOCKRUN_MODEL, max_tokens: maxTokens, messages: [{ role: 'user', content: prompt }] }),
  })
  const header = res.headers.get('payment-response')
  const settlement = header ? decodePaymentResponseHeader(header) : null
  const raw = await res.text()
  const body = parseJson(raw)
  if (!res.ok || !settlement?.success || !quoted) throw new Error(`blockrun inference failed: ${res.status} ${raw.slice(0, 200)}`)
  const cost = { type: 'cost', what: 'inference', chain: 'eip155:8453', tx: settlement.transaction, asset: 'usdc', amount: quoted.amount, vendor: 'blockrun.ai' }
  return { text: body?.choices?.[0]?.message?.content ?? '', cost, record: () => append(agent, cost) }
}

export async function ask(agent, prompt, opts = {}) {
  try {
    return await askRhizo(agent, prompt, opts)
  } catch (rhizoErr) {
    try {
      return await askBlockRun(agent, prompt, opts)
    } catch (blockrunErr) {
      throw new Error(`inference failed (rhizo: ${rhizoErr.message}; blockrun: ${blockrunErr.message})`)
    }
  }
}
