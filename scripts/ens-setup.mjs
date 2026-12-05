import { createPublicClient, createWalletClient, http, keccak256, encodeAbiParameters, stringToHex, encodeFunctionData, namehash, parseEventLogs, zeroAddress, zeroHash, toHex } from 'viem'
import { sepolia } from 'viem/chains'
import { randomBytes } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { SEPOLIA_RPC, ens, fleet, account } from '../src/config.mjs'
import { factoryAbi, resolverAbi, registryAbi, registrarAbi, erc20Abi, RESOLVER_ALL_ROLES, REGISTRY_ALL_ROLES, SUBNAME_TOKEN_ROLES, ROLE_SET_TEXT } from '../src/ens/abi.mjs'
import { agentCalls, textCalls, statusSetter } from '../src/ens/profile.mjs'

const parent = account(fleet.parent.key)
const transport = http(SEPOLIA_RPC)
const client = createPublicClient({ chain: sepolia, transport })
const wallet = createWalletClient({ chain: sepolia, transport, account: parent })
const YEAR = 31_536_000n
const label = fleet.parent.name.replace(/\.eth$/, '')
const STATE = new URL('../deployments/sepolia.json', import.meta.url)
const state = existsSync(STATE) ? JSON.parse(readFileSync(STATE)) : {}
const save = () => { mkdirSync(new URL('../deployments/', import.meta.url), { recursive: true }); writeFileSync(STATE, JSON.stringify(state, null, 2) + '\n') }

async function send(request, what) {
  const hash = await wallet.writeContract(request)
  const receipt = await client.waitForTransactionReceipt({ hash })
  if (receipt.status !== 'success') throw new Error(`${what} reverted: ${hash}`)
  console.log(`${what}: ${hash}`)
  return receipt
}

const salt = (tag, id, version) =>
  BigInt(keccak256(encodeAbiParameters([{ type: 'bytes32' }, { type: id.length === 42 ? 'address' : 'bytes32' }, { type: 'uint256' }], [keccak256(stringToHex(tag)), id, version])))

async function deployProxy(impl, saltValue, data, what) {
  if (state[what] && (await client.getCode({ address: state[what] }))) {
    console.log(`${what}: ${state[what]}`)
    return state[what]
  }
  const { request } = await client.simulateContract({ address: ens.verifiableFactory, abi: factoryAbi, functionName: 'deployProxy', args: [impl, saltValue, data], account: parent })
  const receipt = await send(request, `${what} deployed`)
  const [log] = parseEventLogs({ abi: factoryAbi, eventName: 'ProxyDeployed', logs: receipt.logs })
  state[what] = log.args.proxyAddress
  save()
  return state[what]
}

const resolverInit = calls => encodeFunctionData({ abi: resolverAbi, functionName: 'initialize', args: [[{ account: parent.address, roleBitmap: RESOLVER_ALL_ROLES }], calls] })

const parentTexts = {
  alias: 'Institor',
  description: 'A fleet of AI agents that must earn their keep. Each agent is a subname with its own wallets and books; one that cannot pay its bills is shut down by rule.',
  'agent-context': [
    '# Institor fleet',
    'Agents are subnames of institor.eth. Each publishes its endpoints (ENSIP-26), its payment preferences (ENSIP-31) and the accounts its books cover (ENSIP-28).',
    'An agent whose recomputed books fall below its solvency floor has its endpoints cleared and its record permissions revoked by this name.',
  ].join('\n'),
}

const agentTexts = {
  scout: {
    alias: 'Scout',
    description: 'Sells a live Hedera pool read that flags when the pool price and the oracle price disagree.',
    'agent-context': '# Scout\nPaid over x402. Accepts USDC on Hedera first, then Base (see payment-preference). Its books cover only the accounts listed under accounts[295] and accounts[8453].',
    'agent-status': 'solvent',
  },
  censor: {
    alias: 'Censor',
    description: "Sells an arm's-length check of an agent's revenue: which payers are external and which trace back to the agent's own funding.",
    'agent-context': '# Censor\nPaid over x402. Accepts USDC on Hedera first, then Base (see payment-preference). Its books cover only the accounts listed under accounts[295] and accounts[8453].',
    'agent-status': 'solvent',
  },
}

const parentResolver = await deployProxy(ens.permissionedResolverImpl, salt('OwnedResolver', parent.address, 0n), resolverInit(textCalls(fleet.parent.name, parentTexts)), 'parent resolver')
const subRegistry = await deployProxy(
  ens.userRegistryImpl,
  salt('UserRegistry', namehash(fleet.parent.name), 0n),
  encodeFunctionData({ abi: registryAbi, functionName: 'initialize', args: [[{ account: parent.address, roleBitmap: REGISTRY_ALL_ROLES }]] }),
  'subname registry',
)

if (await client.readContract({ address: ens.ethRegistrar, abi: registrarAbi, functionName: 'isAvailable', args: [label] })) {
  const [base, premium] = await client.readContract({ address: ens.ethRegistrar, abi: registrarAbi, functionName: 'getRegisterPrice', args: [label, YEAR, ens.mockUsdc] })
  const cost = base + premium
  if ((await client.readContract({ address: ens.mockUsdc, abi: erc20Abi, functionName: 'balanceOf', args: [parent.address] })) < cost)
    await send({ address: ens.mockUsdc, abi: erc20Abi, functionName: 'mint', args: [parent.address, cost] }, 'mint test USDC')
  await send({ address: ens.mockUsdc, abi: erc20Abi, functionName: 'approve', args: [ens.ethRegistrar, cost] }, 'approve registrar')
  const secret = toHex(randomBytes(32))
  const args = [label, parent.address, secret, subRegistry, parentResolver, YEAR, zeroHash]
  const commitment = await client.readContract({ address: ens.ethRegistrar, abi: registrarAbi, functionName: 'makeCommitment', args })
  await send({ address: ens.ethRegistrar, abi: registrarAbi, functionName: 'commit', args: [commitment] }, 'commit')
  console.log('waiting 70 s for the commitment to mature')
  await new Promise(r => setTimeout(r, 70_000))
  await send({ address: ens.ethRegistrar, abi: registrarAbi, functionName: 'register', args: [label, parent.address, secret, subRegistry, parentResolver, YEAR, ens.mockUsdc, zeroHash] }, `register ${fleet.parent.name}`)
} else {
  const owner = await client.readContract({ address: ens.ethRegistry, abi: registryAbi, functionName: 'findOwner', args: [label] })
  if (owner.toLowerCase() !== parent.address.toLowerCase()) throw new Error(`${fleet.parent.name} is owned by ${owner}`)
  console.log(`${fleet.parent.name}: already ours`)
}

const expiry = BigInt(Math.floor(Date.now() / 1000)) + YEAR
for (const agent of fleet.agents) {
  const name = `${agent.label}.${fleet.parent.name}`
  const signer = account(agent.key)
  const resolver = await deployProxy(
    ens.permissionedResolverImpl,
    salt('OwnedResolver', parent.address, agent.resolverVersion),
    resolverInit(await agentCalls({ name, signer, texts: agentTexts[agent.label] })),
    `${name} resolver`,
  )
  const statusResource = BigInt(keccak256(stringToHex('agent-status')))
  if (!((await client.readContract({ address: resolver, abi: resolverAbi, functionName: 'roles', args: [statusResource, signer.address] })) & ROLE_SET_TEXT))
    await send({ address: resolver, abi: resolverAbi, functionName: 'grantSetterRoles', args: [statusSetter, signer.address] }, `${name}: agent may write agent-status only`)
  const current = await client.readContract({ address: subRegistry, abi: registryAbi, functionName: 'getResolver', args: [agent.label] })
  if (current === zeroAddress)
    await send({ address: subRegistry, abi: registryAbi, functionName: 'register', args: [agent.label, parent.address, zeroAddress, resolver, SUBNAME_TOKEN_ROLES, expiry] }, `register ${name}`)
  else console.log(`${name}: registered, resolver ${current}`)
}
