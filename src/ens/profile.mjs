import { encodeAbiParameters, encodeFunctionData, namehash, toHex } from 'viem'
import { packetToBytes } from 'viem/ens'
import { resolverAbi } from './abi.mjs'
import { paymentPreference } from './interop.mjs'
import { accountsKey, encodeAccounts, proofKey, signConsent } from './ownedAccounts.mjs'
import { chains } from '../config.mjs'

export const dnsName = name => toHex(packetToBytes(name))
export const evmCoinType = chainId => 0x80000000n | BigInt(chainId)

const setText = (name, key, value) => encodeFunctionData({ abi: resolverAbi, functionName: 'setText', args: [dnsName(name), key, value] })
const setAddress = (name, coinType, addr) => encodeFunctionData({ abi: resolverAbi, functionName: 'setAddress', args: [dnsName(name), coinType, addr] })
const setData = (name, key, value) => encodeFunctionData({ abi: resolverAbi, functionName: 'setData', args: [dnsName(name), key, value] })

export const setDataCall = setData
export const setAddressCall = setAddress
export const textCalls = (name, texts) => Object.entries(texts).map(([k, v]) => setText(name, k, v))

// Payment addresses on Ethereum, Base and Hedera share one key; ENSIP-28 lists the same key as an
// owned account on Base and Hedera with its own signed consent, so the books have a provable scope.
export async function agentCalls({ name, signer, texts, consentDays = 60 }) {
  const node = namehash(name)
  const expiresAt = BigInt(Math.floor(Date.now() / 1000) + consentDays * 86400)
  const owned = [chains.hedera, chains.base]
  const calls = [
    ...textCalls(name, texts),
    setAddress(name, 60n, signer.address),
    setAddress(name, evmCoinType(chains.base), signer.address),
    setAddress(name, evmCoinType(chains.hedera), signer.address),
    setData(name, 'payment-preference', paymentPreference([[chains.hedera]])),
    setData(name, 'accounts-chains', encodeAbiParameters(owned.map(() => ({ type: 'uint256' })), owned.map(BigInt))),
  ]
  for (const chainId of owned) {
    const proof = await signConsent(signer, { recordsChainId: chains.sepolia, node, accountChainId: chainId, expiresAt })
    calls.push(setData(name, accountsKey(chainId), encodeAccounts([signer.address])), setData(name, proofKey(chainId, signer.address), proof))
  }
  return calls
}

export const statusSetter = encodeFunctionData({ abi: resolverAbi, functionName: 'setText', args: ['0x', 'agent-status', ''] })
