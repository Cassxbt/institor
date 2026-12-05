// Pays an x402 endpoint from one of the fleet's Hedera accounts, refusing any quote above a cap.
import { x402Client } from '@x402/core/client'
import { wrapFetchWithPayment, decodePaymentResponseHeader } from '@x402/fetch'
import { createClientHederaSigner, PrivateKey } from '@x402/hedera'
import { ExactHederaScheme } from '@x402/hedera/exact/client'
import { readFileSync } from 'node:fs'
import { accounts } from '../src/hedera.mjs'

const [role, url, capHbar = '1'] = process.argv.slice(2)
if (!role || !url) throw new Error('usage: node scripts/buy.mjs <role> <url> [cap in HBAR]')
const cap = BigInt(Math.round(Number(capHbar) * 1e8))
const { privateKey } = JSON.parse(readFileSync(new URL('../.keys/agents.json', import.meta.url)))[role]

const signer = createClientHederaSigner(accounts[role], PrivateKey.fromStringECDSA(privateKey.slice(2)), { network: 'hedera:mainnet' })
const client = new x402Client().register('hedera:mainnet', new ExactHederaScheme(signer)).setSpendControls({ allowedAssets: [{ network: 'hedera:mainnet', asset: '0.0.0', maxAmountPerPayment: cap.toString() }] })
  .registerPolicy((_, accepts) => accepts.filter(a => a.network === 'hedera:mainnet' && a.asset === '0.0.0' && BigInt(a.amount) <= cap))

const res = await wrapFetchWithPayment(fetch, client)(url)
const settlement = res.headers.get('payment-response')
console.log('status', res.status)
if (settlement) console.log('settlement', decodePaymentResponseHeader(settlement))
console.log((await res.text()).slice(0, 700))
