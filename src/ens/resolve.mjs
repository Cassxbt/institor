import { decodeFunctionResult, encodeFunctionData, getAddress, namehash, parseAbi, size, toHex, zeroAddress } from 'viem'
import { normalize, packetToBytes } from 'viem/ens'
import { ens } from '../config.mjs'
import { registryAbi } from './abi.mjs'

// Our names live in the ENSv2 test registry on Sepolia. On Dec 7 2026 the shared Universal Resolver stopped
// reaching that registry, so names are resolved here: walk our registry down from .eth, then ask the name's
// own resolver through its extended resolve().
const profileAbi = parseAbi([
  'function text(bytes32 node, string key) view returns (string)',
  'function data(bytes32 node, string key) view returns (bytes)',
  'function addr(bytes32 node) view returns (address)',
  'function addr(bytes32 node, uint256 coinType) view returns (bytes)',
])
const extendedAbi = parseAbi(['function resolve(bytes name, bytes data) view returns (bytes)'])

const resolvers = new Map()

export function findResolver(client, name) {
  const key = normalize(name)
  if (!resolvers.has(key)) resolvers.set(key, walk(client, key).catch(e => { resolvers.delete(key); throw e }))
  return resolvers.get(key)
}

async function walk(client, name) {
  const labels = name.split('.')
  if (labels.pop() !== 'eth') throw new Error(`not a .eth name: ${name}`)
  let registry = ens.ethRegistry
  let resolver = zeroAddress
  for (const label of labels.reverse()) {
    const read = functionName => client.readContract({ address: registry, abi: registryAbi, functionName, args: [label] })
    const [own, sub] = await Promise.all([read('getResolver'), read('getSubregistry')])
    if (own !== zeroAddress) resolver = own
    if (sub === zeroAddress) break
    registry = sub
  }
  return resolver
}

export async function resolveRecord(client, name, functionName, args = []) {
  const resolver = await findResolver(client, name)
  if (resolver === zeroAddress) return null
  const data = encodeFunctionData({ abi: profileAbi, functionName, args: [namehash(normalize(name)), ...args] })
  const result = await client.readContract({ address: resolver, abi: extendedAbi, functionName: 'resolve', args: [toHex(packetToBytes(normalize(name))), data] })
  return decodeFunctionResult({ abi: profileAbi, functionName, args: [namehash(normalize(name)), ...args], data: result })
}

// Same shapes as viem's ENS actions, so existing call sites keep working unchanged.
export function withEnsV2(client) {
  return {
    ...client,
    getEnsResolver: ({ name }) => findResolver(client, name),
    getEnsText: async ({ name, key }) => (await resolveRecord(client, name, 'text', [key])) || null,
    getEnsAddress: async ({ name, coinType }) => {
      if (coinType === undefined) {
        const address = await resolveRecord(client, name, 'addr')
        return address && address !== zeroAddress ? address : null
      }
      const bytes = await resolveRecord(client, name, 'addr', [coinType])
      if (!bytes || bytes === '0x') return null
      return size(bytes) === 20 ? getAddress(bytes) : bytes
    },
  }
}
