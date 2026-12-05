import { readFileSync } from 'node:fs'
import { privateKeyToAccount } from 'viem/accounts'

export const SEPOLIA_RPC = process.env.SEPOLIA_RPC ?? 'https://ethereum-sepolia-rpc.publicnode.com'

export const ens = {
  ethRegistrar: '0xf633e7fc17e2bbe0d0965d18ec1821dcb754a3d3',
  ethRegistry: '0xd4ebcbbdf463c9c45784603db0ddd499bc44a8b4',
  verifiableFactory: '0xda70306c98e97ece36f997a21368e53298572991',
  permissionedResolverImpl: '0x115eb53f0c60696633855f90b138178fb40b2b2c',
  userRegistryImpl: '0x0822d199699f0a9d378617817a1439663234a126',
  mockUsdc: '0x240b0316df57887dbbe58b586508b19e633a14aa',
}

// Wallets the builder used to fund the fleet. Pinned rather than derived, so no lineage rule can drop them.
export const builderWallets = ['0.0.10977535']

export const chains = { sepolia: 11155111, base: 8453, hedera: 295 }

export const usdc = {
  base: '0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913',
  hedera: '0x000000000000000000000000000000000006f89a',
}

export const fleet = {
  parent: { key: 'parent', name: 'institor.eth' },
  agents: [
    { key: 'agent-a', label: 'scout', resolverVersion: 1n },
    { key: 'agent-b', label: 'censor', resolverVersion: 2n },
  ],
}

export function account(role) {
  const keys = JSON.parse(readFileSync(new URL('../.keys/agents.json', import.meta.url)))
  if (!keys[role]) throw new Error(`no key for role ${role}`)
  return privateKeyToAccount(keys[role].privateKey)
}
