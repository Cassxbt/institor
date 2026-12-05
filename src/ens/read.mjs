import { decodeAbiParameters, decodeFunctionResult, encodeFunctionData, namehash, parseAbi, sliceHex, hexToNumber, size } from 'viem'
import { normalize, packetToBytes } from 'viem/ens'
import { toHex } from 'viem'
import { chains } from '../config.mjs'
import { accountsKey, decodeAccounts, proofKey, verifyConsent } from './ownedAccounts.mjs'

const UNIVERSAL_RESOLVER = '0xeEeEEEeE14D718C2B47D9923Deab1335E144EeEe'
const urAbi = parseAbi(['function resolve(bytes name, bytes data) view returns (bytes, address)'])
const profileAbi = parseAbi(['function data(bytes32 node, string key) view returns (bytes)'])

export async function readData(client, name, key) {
  const node = namehash(normalize(name))
  const call = encodeFunctionData({ abi: profileAbi, functionName: 'data', args: [node, key] })
  const [result] = await client.readContract({ address: UNIVERSAL_RESOLVER, abi: urAbi, functionName: 'resolve', args: [toHex(packetToBytes(normalize(name))), call] })
  return decodeFunctionResult({ abi: profileAbi, functionName: 'data', data: result })
}

// ENSIP-31: the whole record is ignored if any entry fails to parse.
export function parsePaymentPreference(value) {
  const entries = []
  let i = 0
  const n = size(value)
  try {
    while (i < n) {
      if (sliceHex(value, i, i + 2) !== '0x0001' || sliceHex(value, i + 2, i + 4) !== '0x0000') return []
      const refLen = hexToNumber(sliceHex(value, i + 4, i + 5))
      const chainId = hexToNumber(sliceHex(value, i + 5, i + 5 + refLen))
      const addrLen = hexToNumber(sliceHex(value, i + 5 + refLen, i + 6 + refLen))
      if (i + 6 + refLen + addrLen > n || (addrLen !== 0 && addrLen !== 20)) return []
      entries.push({ chainId, token: addrLen ? sliceHex(value, i + 6 + refLen, i + 6 + refLen + addrLen) : null })
      i += 6 + refLen + addrLen
    }
  } catch {
    return []
  }
  return entries
}

export async function ownedAccounts(client, name, accountChainId, { hasCode = async () => false } = {}) {
  const listed = await readData(client, name, accountsKey(accountChainId))
  if (listed === '0x') return []
  const out = []
  for (const account of decodeAccounts(listed)) {
    const proof = await readData(client, name, proofKey(accountChainId, account))
    const verified = !(await hasCode(accountChainId, account)) &&
      (await verifyConsent({ recordsChainId: chains.sepolia, node: namehash(normalize(name)), accountChainId, account, proof }))
    out.push({ account, verified })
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
