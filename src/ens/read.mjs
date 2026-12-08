import { createPublicClient, http, namehash, sliceHex, hexToNumber, size } from 'viem'
import { normalize } from 'viem/ens'
import { chains } from '../config.mjs'
import { accountsKey, decodeAccounts, proofKey, verifyConsent } from './ownedAccounts.mjs'
import { resolveRecord } from './resolve.mjs'

// ENSIP-28: an account with code must be verified through ERC-1271, so check code on the account's own chain.
const RPC = { 295: 'https://mainnet.hashio.io/api', 8453: 'https://mainnet.base.org' }
export async function hasCode(chainId, account) {
  if (!RPC[chainId]) throw new Error(`no RPC for chain ${chainId}`)
  const code = await createPublicClient({ transport: http(RPC[chainId]) }).getCode({ address: account })
  return Boolean(code && code !== '0x')
}

export async function readData(client, name, key) {
  return (await resolveRecord(client, name, 'data', [key])) ?? '0x'
}

// ENSIP-31: the whole record is ignored if any entry is malformed. Entries for non-EVM chains
// are valid ERC-7930 and are kept with their raw chain reference.
export function parsePaymentPreference(value) {
  const entries = []
  const n = size(value)
  let i = 0
  try {
    while (i < n) {
      if (i + 6 > n || sliceHex(value, i, i + 2) !== '0x0001') return []
      const chainType = sliceHex(value, i + 2, i + 4)
      const refLen = hexToNumber(sliceHex(value, i + 4, i + 5))
      if (i + 6 + refLen > n) return []
      const ref = refLen ? sliceHex(value, i + 5, i + 5 + refLen) : '0x'
      const addrLen = hexToNumber(sliceHex(value, i + 5 + refLen, i + 6 + refLen))
      if (i + 6 + refLen + addrLen > n) return []
      const token = addrLen ? sliceHex(value, i + 6 + refLen, i + 6 + refLen + addrLen) : null
      if (chainType === '0x0000') {
        if (!refLen || (addrLen !== 0 && addrLen !== 20)) return []
        entries.push({ chainId: hexToNumber(ref), token })
      } else entries.push({ chainType, chainRef: ref, token })
      i += 6 + refLen + addrLen
    }
  } catch {
    return []
  }
  return entries
}

export async function ownedAccounts(client, name, accountChainId) {
  const listed = await readData(client, name, accountsKey(accountChainId))
  if (listed === '0x') return []
  const out = []
  for (const account of decodeAccounts(listed)) {
    const proof = await readData(client, name, proofKey(accountChainId, account))
    // Our agents are EOAs on both chains; an account with code would need ERC-1271, which we do not claim.
    const contract = await hasCode(accountChainId, account)
    const verified = !contract && (await verifyConsent({ recordsChainId: chains.sepolia, node: namehash(normalize(name)), accountChainId, account, proof }))
    out.push({ account, verified, ...(contract && { note: 'account has code; ERC-1271 verification not implemented' }) })
  }
  return out
}

export async function readAgent(client, name) {
  const text = key => client.getEnsText({ name: normalize(name), key }).then(v => v ?? '')
  const [alias, description, context, status, web, x402, address] = await Promise.all([
    text('alias'), text('description'), text('agent-context'), text('agent-status'), text('agent-endpoint[web]'), text('agent-endpoint[x402]'),
    client.getEnsAddress({ name: normalize(name) }),
  ])
  return {
    name, alias, description, context, status, address,
    endpoints: { web, x402 },
    paymentPreference: parsePaymentPreference(await readData(client, name, 'payment-preference')),
    accounts: {
      [chains.hedera]: await ownedAccounts(client, name, chains.hedera),
      [chains.base]: await ownedAccounts(client, name, chains.base),
    },
  }
}
