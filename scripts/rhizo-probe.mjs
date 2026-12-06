// Probes Rhizo's Hedera mainnet HBAR x402 chat endpoint. Dry run by default (unpaid 402 check);
// pass --send to make one real paid call from the role's Hedera account and print the answer.
import { decodePaymentRequiredHeader } from '@x402/core/http'
import { fleet } from '../src/config.mjs'
import { accounts } from '../src/hedera.mjs'
import { RHIZO_ENDPOINT, RHIZO_MAX_TINYBARS, RHIZO_MODEL, askRhizo } from '../src/inference.mjs'
import { ledgerOf } from '../src/ledger.mjs'

const send = process.argv.includes('--send')
const arg = process.argv.slice(2).find(a => !a.startsWith('--'))
if (!arg) throw new Error('usage: node scripts/rhizo-probe.mjs <role|label> [--send]')

function resolveAgent(name) {
  const all = [fleet.parent, ...fleet.agents, ...(fleet.test ?? [])]
  const hit = all.find(a => a.key === name || a.label === name)
  if (hit) return { key: hit.key, label: hit.label ?? 'parent' }
  if (name === 'parent') return { key: 'parent', label: 'parent' }
  throw new Error(`unknown role: ${name}`)
}

const agent = resolveAgent(arg)
const accountId = accounts[agent.key]
if (!accountId) throw new Error(`${agent.key} has no Hedera account id configured`)

const probe = await fetch(RHIZO_ENDPOINT, {
  method: 'POST',
  signal: AbortSignal.timeout(15_000),
  headers: { 'content-type': 'application/json' },
  body: JSON.stringify({ model: RHIZO_MODEL, max_tokens: 48, messages: [{ role: 'user', content: 'Say ok.' }] }),
})
const reqHeader = probe.headers.get('payment-required')
if (probe.status !== 402 || !reqHeader) throw new Error(`expected 402 challenge from Rhizo, got ${probe.status}`)
const reqd = decodePaymentRequiredHeader(reqHeader)
const offer = reqd.accepts.find(a => a.network === 'hedera:mainnet' && a.asset === '0.0.0')
if (!offer) throw new Error(`no hedera:mainnet HBAR offer in Rhizo challenge: ${JSON.stringify(reqd.accepts)}`)

const quoted = BigInt(offer.amount)
const underCap = quoted <= RHIZO_MAX_TINYBARS
console.log(`role:   ${agent.label} (${agent.key}, ${accountId})`)
console.log(`vendor: ${RHIZO_ENDPOINT} (model ${RHIZO_MODEL}, payTo ${offer.payTo})`)
console.log(`quote:  ${quoted} tinybars (${(Number(quoted) / 1e8).toFixed(6)} HBAR) vs cap ${RHIZO_MAX_TINYBARS} (${underCap ? 'within cap' : 'OVER CAP'})`)

if (!send) {
  console.log('dry run; pass --send to pay and print the answer')
  process.exit(0)
}
if (!underCap) throw new Error(`refusing to pay: quote ${quoted} exceeds cap ${RHIZO_MAX_TINYBARS}`)

const res = await askRhizo(agent, 'In one short sentence, confirm this paid Hedera x402 inference call worked.', { maxTokens: 64 })
console.log('settlement:', res.cost.tx)
console.log('cost:', JSON.stringify(res.cost))
console.log('answer:', res.text)
if (agent.label !== 'parent' && ledgerOf(agent.label)) {
  const receipt = await res.record()
  console.log('ledger:', receipt)
}
