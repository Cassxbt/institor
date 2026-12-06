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

const errMsg = e => (e instanceof Error ? e.message : String(e))

function extractUsableText(raw) {
  const body = parseJson(raw)
  const content = Array.isArray(body?.choices) ? body.choices[0]?.message?.content : null
  return typeof content === 'string' && content.trim().length > 0 ? content : null
}

const requestSignal = (timeoutMs, signal) => (signal ? AbortSignal.any([signal, AbortSignal.timeout(timeoutMs)]) : AbortSignal.timeout(timeoutMs))

function settledError(agent, message, cost) {
  const err = new Error(message)
  err.outcome = 'settled'
  err.settled = true
  err.cost = cost
  err.record = () => append(agent, cost)
  return err
}

function uncertainError(message, pendingCost) {
  const err = new Error(message)
  err.outcome = 'uncertain'
  err.dispatched = true
  err.pendingCost = pendingCost
  return err
}

function unpaidError(message, cause) {
  const err = new Error(message, cause ? { cause } : undefined)
  err.outcome = 'unpaid'
  err.dispatched = false
  return err
}

async function paidChat({ agent, vendor, chain, asset, endpoint, model, prompt, maxTokens, timeoutMs, signal, fetchImpl, client }) {
  let quoted = null
  let dispatched = false
  const reqSignal = requestSignal(timeoutMs, signal)
  client.onAfterPaymentCreation(({ selectedRequirements, paymentPayload }) => {
    quoted = paymentPayload?.accepted ?? selectedRequirements
  })
  // Track the exact moment a signed payment leaves the process and re-attach reqSignal on every hop
  // (probe and paid retry) because Request.clone() inside @x402/fetch does not reliably forward aborts.
  const trackedFetch = (input, init) => {
    if (reqSignal.aborted) {
      return Promise.reject(reqSignal.reason ?? new DOMException('The operation was aborted.', 'AbortError'))
    }
    const headers = new Headers(init?.headers ?? (input instanceof Request ? input.headers : undefined))
    if (headers.has('payment-signature') || headers.has('x-payment')) dispatched = true
    return fetchImpl(input, { ...init, signal: reqSignal })
  }

  let res
  try {
    res = await wrapFetchWithPayment(trackedFetch, client)(endpoint, {
      method: 'POST',
      signal: reqSignal,
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ model, max_tokens: maxTokens, messages: [{ role: 'user', content: prompt }] }),
    })
  } catch (e) {
    if (dispatched) {
      throw uncertainError(`${vendor} inference failed after payment dispatch: ${errMsg(e)}`, quoted ? { vendor, chain, asset, amount: quoted.amount } : null)
    }
    throw unpaidError(`${vendor} inference failed before payment dispatch: ${errMsg(e)}`, e)
  }

  // Decode settlement evidence before reading the body so a broken stream can never erase a confirmed charge.
  const header = res.headers.get('payment-response') || res.headers.get('x-payment-response')
  let settlement = null
  if (header) {
    try {
      settlement = decodePaymentResponseHeader(header)
    } catch {}
  }
  const tx = typeof settlement?.transaction === 'string' ? settlement.transaction.trim() : ''
  const cost = settlement?.success === true && tx && quoted
    ? { type: 'cost', what: 'inference', chain, tx, asset, amount: quoted.amount, vendor }
    : null

  let raw
  try {
    raw = await res.text()
  } catch (bodyErr) {
    if (cost) throw settledError(agent, `${vendor} inference body failed after settlement: ${errMsg(bodyErr)}`, cost)
    if (dispatched && settlement?.success !== false) {
      throw uncertainError(`${vendor} inference body failed with unknown settlement: ${errMsg(bodyErr)}`, quoted ? { vendor, chain, asset, amount: quoted.amount } : null)
    }
    throw unpaidError(`${vendor} inference body failed: ${errMsg(bodyErr)}`, bodyErr)
  }

  if (!res.ok || !cost) {
    const msg = `${vendor} inference failed: ${res.status} ${raw.slice(0, 200)}`
    if (cost) throw settledError(agent, msg, cost)
    if (dispatched && settlement?.success !== false) {
      throw uncertainError(msg, quoted ? { vendor, chain, asset, amount: quoted.amount } : null)
    }
    throw unpaidError(msg)
  }

  const text = extractUsableText(raw)
  if (!text) throw settledError(agent, `${vendor} inference returned malformed or empty completion`, cost)
  return { text, cost, record: () => append(agent, cost) }
}

export async function askRhizo(agent, prompt, { maxTokens = 160, cap = RHIZO_MAX_TINYBARS, timeoutMs = 12_000, signal, fetch: fetchImpl = fetch, hederaScheme, hederaAccount } = {}) {
  let client
  try {
    const accountId = hederaAccount ?? accounts[agent.key]
    const scheme = hederaScheme
      ? hederaScheme(agent)
      : (() => {
          if (!accountId) throw unpaidError(`${agent.key} has no Hedera account id`)
          const { privateKey } = keyOf(agent.key)
          const signer = createClientHederaSigner(accountId, PrivateKey.fromStringECDSA(privateKey.slice(2)), { network: 'hedera:mainnet' })
          return new ExactHederaScheme(signer)
        })()

    client = new x402Client()
      .register('hedera:mainnet', scheme)
      .setSpendControls({ allowedAssets: [{ network: 'hedera:mainnet', asset: '0.0.0', maxAmountPerPayment: cap.toString() }] })
      .registerPolicy((_, accepts) => accepts.filter(a => a.network === 'hedera:mainnet' && a.asset === '0.0.0' && BigInt(a.amount) <= cap))
  } catch (e) {
    if (e?.outcome === 'unpaid') throw e
    throw unpaidError(`rhizo inference setup failed: ${errMsg(e)}`, e)
  }

  return paidChat({
    agent,
    vendor: 'rhizo',
    chain: 'hedera:mainnet',
    asset: '0.0.0',
    endpoint: RHIZO_ENDPOINT,
    model: RHIZO_MODEL,
    prompt,
    maxTokens,
    timeoutMs,
    signal,
    fetchImpl,
    client,
  })
}

export async function askBlockRun(agent, prompt, { maxTokens = 160, cap = BLOCKRUN_MAX_ATOMIC, timeoutMs = 12_000, signal, fetch: fetchImpl = fetch, evmScheme } = {}) {
  let client
  try {
    const scheme = evmScheme ? evmScheme(agent) : new ExactEvmScheme(account(agent.key))
    client = new x402Client()
      .register('eip155:8453', scheme)
      .setSpendControls({ allowedAssets: [{ network: 'eip155:8453', asset: usdc.base, maxAmountPerPayment: cap.toString() }] })
      .registerPolicy((_, accepts) => accepts.filter(a => a.network === 'eip155:8453' && a.asset.toLowerCase() === usdc.base.toLowerCase() && BigInt(a.amount) <= cap))
  } catch (e) {
    if (e?.outcome === 'unpaid') throw e
    throw unpaidError(`blockrun.ai inference setup failed: ${errMsg(e)}`, e)
  }

  return paidChat({
    agent,
    vendor: 'blockrun.ai',
    chain: 'eip155:8453',
    asset: 'usdc',
    endpoint: BLOCKRUN_ENDPOINT,
    model: BLOCKRUN_MODEL,
    prompt,
    maxTokens,
    timeoutMs,
    signal,
    fetchImpl,
    client,
  })
}

// Keep Rhizo tinybar caps and BlockRun USDC caps separate so a tinybar cap can never widen a USDC cap.
export async function ask(agent, prompt, { rhizoCap = RHIZO_MAX_TINYBARS, blockrunCap = BLOCKRUN_MAX_ATOMIC, cap: _ignoredCap, ...rest } = {}) {
  try {
    return await askRhizo(agent, prompt, { ...rest, cap: rhizoCap })
  } catch (rhizoErr) {
    // Only fall back when Rhizo is established as unpaid and the caller has not cancelled.
    if (rhizoErr?.outcome !== 'unpaid' || rest.signal?.aborted) throw rhizoErr
    try {
      return await askBlockRun(agent, prompt, { ...rest, cap: blockrunCap })
    } catch (blockrunErr) {
      if (blockrunErr?.outcome === 'settled' || blockrunErr?.outcome === 'uncertain') throw blockrunErr
      throw unpaidError(`inference failed (rhizo: ${errMsg(rhizoErr)}; blockrun: ${errMsg(blockrunErr)})`)
    }
  }
}
