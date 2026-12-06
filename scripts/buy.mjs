// Pays an x402 endpoint from one of the fleet's Hedera accounts, refusing any quote above a cap.
// Accepts an ENS name (e.g. scout.institor.eth) or a raw https:// URL. Dry run unless --send.
import { pathToFileURL } from 'node:url'
import { createPublicClient, http } from 'viem'
import { sepolia } from 'viem/chains'
import { normalize } from 'viem/ens'
import { x402Client } from '@x402/core/client'
import { decodePaymentRequiredHeader } from '@x402/core/http'
import { wrapFetchWithPayment, decodePaymentResponseHeader } from '@x402/fetch'
import { createClientHederaSigner, PrivateKey } from '@x402/hedera'
import { ExactHederaScheme } from '@x402/hedera/exact/client'
import { SEPOLIA_RPC, chains, fleet } from '../src/config.mjs'
import { parsePaymentPreference, readData } from '../src/ens/read.mjs'
import { accounts } from '../src/hedera.mjs'
import { keyOf } from '../src/keys.mjs'

function defaultEnsReader() {
  const client = createPublicClient({ chain: sepolia, transport: http(SEPOLIA_RPC, { timeout: 8000, retryCount: 1 }) })
  return {
    readText: (name, key) => client.getEnsText({ name: normalize(name), key }),
    readRawData: (name, key) => readData(client, name, key),
  }
}

export async function resolveBuyTarget(target, { readText, readRawData, log = console.log } = {}) {
  if (/^https?:\/\//i.test(target)) return { url: target, ens: null }
  const reader = readText && readRawData ? { readText, readRawData } : defaultEnsReader()
  const qi = target.indexOf('?')
  const [rawName, query] = qi === -1 ? [target, ''] : [target.slice(0, qi), target.slice(qi + 1)]
  const name = normalize(rawName)

  const status = await reader.readText(name, 'agent-status')
  log(`ENS ${name} agent-status: ${status ?? '(unset)'}`)
  if (status !== 'solvent') throw new Error(`refusing to pay ${name}: agent-status is "${status ?? 'unset'}", not solvent`)

  const endpoint = await reader.readText(name, 'agent-endpoint[x402]')
  log(`ENS ${name} agent-endpoint[x402]: ${endpoint || '(empty)'}`)
  if (!endpoint || !/^https?:\/\//i.test(endpoint)) throw new Error(`refusing to pay ${name}: missing agent-endpoint[x402]`)

  const rawPref = await reader.readRawData(name, 'payment-preference')
  const prefs = parsePaymentPreference(rawPref)
  const isHbar = prefs.length > 0 && prefs[0].chainId === chains.hedera && prefs[0].token === null
  log(`ENS ${name} payment-preference: ${isHbar ? 'HBAR on Hedera (chain 295)' : prefs.length ? JSON.stringify(prefs) : '(empty or invalid)'}`)
  if (!isHbar) throw new Error(`refusing to pay ${name}: payment-preference is not HBAR on Hedera`)

  const url = query ? `${endpoint}${endpoint.includes('?') ? '&' : '?'}${query}` : endpoint
  return { url, ens: { name, status, endpoint, paymentPreference: prefs } }
}

function resolveRoleKey(arg) {
  const all = [fleet.parent, ...fleet.agents, ...(fleet.test ?? [])]
  const hit = all.find(a => a.key === arg || a.label === arg)
  return hit ? hit.key : arg
}

export function parseBuyArgs(argv, knownAccounts = accounts) {
  let send = false
  const pos = []
  for (const a of argv) {
    if (a === '--send') send = true
    else if (a.startsWith('-')) throw new Error(`unknown flag: ${a}`)
    else pos.push(a)
  }
  const [roleArg, target, capHbar = '1'] = pos
  if (!roleArg || !target) throw new Error('usage: node scripts/buy.mjs <role> <ens-name|https://url> [cap in HBAR] [--send]')
  const role = resolveRoleKey(roleArg)
  if (!knownAccounts[role]) throw new Error(`${roleArg} (${role}) has no Hedera account id configured`)
  const capNum = Number(capHbar)
  if (!(Number.isFinite(capNum) && capNum > 0 && capNum <= 1e9)) throw new Error(`invalid cap: ${capHbar}`)
  const cap = BigInt(Math.round(capNum * 1e8))
  if (cap <= 0n) throw new Error(`invalid cap: ${capHbar}`)
  return { role, target, cap, send }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const { role, target, cap, send } = parseBuyArgs(process.argv.slice(2))

  const { url } = await resolveBuyTarget(target)
  if (!send) {
    const probe = await fetch(url, { signal: AbortSignal.timeout(15_000) })
    const header = probe.headers.get('payment-required')
    if (probe.status === 402 && header) {
      const offer = decodePaymentRequiredHeader(header).accepts?.find(a => a.network === 'hedera:mainnet' && a.asset === '0.0.0')
      if (offer) {
        const status = BigInt(offer.amount) <= cap ? 'within cap' : 'OVER CAP'
        console.log(`quote: ${offer.amount} tinybars (${(Number(offer.amount) / 1e8).toFixed(6)} HBAR) to ${offer.payTo} (cap ${cap}, ${status})`)
      } else {
        console.log('402 challenge has no hedera:mainnet HBAR offer')
      }
    } else {
      const detail = (await probe.text()).slice(0, 200)
      console.log(`probe status: ${probe.status}${detail ? ` ${detail}` : ''}`)
    }
    console.log('dry run; pass --send to pay')
    process.exit(0)
  }

  const { privateKey } = keyOf(role)
  const signer = createClientHederaSigner(accounts[role], PrivateKey.fromStringECDSA(privateKey.slice(2)), { network: 'hedera:mainnet' })
  const client = new x402Client()
    .register('hedera:mainnet', new ExactHederaScheme(signer))
    .setSpendControls({ allowedAssets: [{ network: 'hedera:mainnet', asset: '0.0.0', maxAmountPerPayment: cap.toString() }] })
    .registerPolicy((_, accepts) => accepts.filter(a => a.network === 'hedera:mainnet' && a.asset === '0.0.0' && BigInt(a.amount) <= cap))

  const res = await wrapFetchWithPayment(fetch, client)(url, { signal: AbortSignal.timeout(20_000) })
  const settlement = res.headers.get('payment-response')
  console.log('status', res.status)
  if (settlement) console.log('settlement', decodePaymentResponseHeader(settlement))
  console.log((await res.text()).slice(0, 700))
}
