import { privateKeyToAccount } from 'viem/accounts'
import { keyOf } from './keys.mjs'
import { canaryDeployment } from './canary-deployment.mjs'

export const SERVICE_URL = process.env.SERVICE_URL ?? 'https://institor-inky.vercel.app'

export const SEPOLIA_RPC = process.env.SEPOLIA_RPC ?? 'https://ethereum-sepolia-rpc.publicnode.com'

export const ens = {
  ethRegistrar: '0xf633e7fc17e2bbe0d0965d18ec1821dcb754a3d3',
  ethRegistry: '0xd4ebcbbdf463c9c45784603db0ddd499bc44a8b4',
  verifiableFactory: '0xda70306c98e97ece36f997a21368e53298572991',
  permissionedResolverImpl: '0x115eb53f0c60696633855f90b138178fb40b2b2c',
  userRegistryImpl: '0x0822d199699f0a9d378617817a1439663234a126',
  mockUsdc: '0x240b0316df57887dbbe58b586508b19e633a14aa',
}

// Wallets the builder used to fund the fleet, pinned rather than derived so no lineage rule can drop them:
// the HashPack account that seeded the parent on Hedera, and the wallet that sent the parent USDC on Base.
export const hederaAccounts = {
  parent: '0.0.10977549',
  'agent-a': '0.0.10977550',
  'agent-b': '0.0.10977857',
  ...(canaryDeployment?.hedera && { canary: canaryDeployment.hedera }),
}

// Public addresses of the fleet, so the verifier runs from a clone without any keys.
export const fleetEvm = {
  parent: '0xba9471bd0ead852afd9c573f656645df24c1f46a',
  'agent-a': '0xb4a6d6d913f7aed77b1810478f860adcdfece3be',
  'agent-b': '0x690932b5ec8c7a6078e3d106a1f90d3742b0b788',
  ...(canaryDeployment?.evm && { canary: canaryDeployment.evm.toLowerCase() }),
}

export const builderWallets = { hedera: ['0.0.10977535'], evm: ['0xaf8d76bc8f7293e579f319e4d4fd751ce324a6a9'] }

// First Base block that can hold fleet activity (the agents were funded at 66402422).
export const BASE_GENESIS_BLOCK = 66_402_000n

export const chains = { sepolia: 11155111, base: 8453, hedera: 295 }

export const usdc = {
  base: '0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913',
  hedera: '0x000000000000000000000000000000000006f89a',
  hederaId: '0.0.456858',
}

export const fleet = {
  parent: { key: 'parent', name: 'institor.eth' },
  agents: [
    { key: 'agent-a', label: 'scout', resolverVersion: 1n },
    { key: 'agent-b', label: 'censor', resolverVersion: 2n },
  ],
  test: [
    { key: 'canary', label: 'canary', resolverVersion: 3n, test: true },
  ],
}

export const allAgents = () => [...fleet.agents, ...fleet.test]
// Only activate canary once all four provisioning stages (key, account, ledger, ens) have recorded their ids.
export const isCanaryReady = (dep = canaryDeployment) => Boolean(dep?.hedera && dep?.evm && dep?.ledger && dep?.resolver)
export const activeTestAgents = (dep = canaryDeployment) => (isCanaryReady(dep) ? fleet.test : [])

export const account = role => privateKeyToAccount(keyOf(role).privateKey)
