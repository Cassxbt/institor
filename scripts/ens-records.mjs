// Keeps each agent's ENS records in step with the live service: endpoints, context and the payment
// preference (native HBAR on Hedera, ENSIP-31). Writes only what differs. Dry run unless --send.
import { createPublicClient, createWalletClient, encodeFunctionData, http } from 'viem'
import { sepolia } from 'viem/chains'
import { normalize } from 'viem/ens'
import { SEPOLIA_RPC, SERVICE_URL, account, chains, fleet } from '../src/config.mjs'
import { resolverAbi } from '../src/ens/abi.mjs'
import { dnsName, setAddressCall, setDataCall } from '../src/ens/profile.mjs'
import { paymentPreference } from '../src/ens/interop.mjs'
import { readData } from '../src/ens/read.mjs'
import { services } from '../src/index.mjs'
import { withEnsV2 } from '../src/ens/resolve.mjs'

const send = process.argv.includes('--send')
const parent = account(fleet.parent.key)
const client = withEnsV2(createPublicClient({ chain: sepolia, transport: http(SEPOLIA_RPC) }))
const wallet = createWalletClient({ chain: sepolia, transport: http(SEPOLIA_RPC), account: parent })
const hbarOnHedera = paymentPreference([[chains.hedera]])

const routeOf = key => Object.entries(services).find(([, s]) => s.agent === key)
const contextOf = (agent, [path, s]) =>
  [
    `# ${agent.label[0].toUpperCase()}${agent.label.slice(1)}`,
    s.description,
    `Paid over x402: GET ${SERVICE_URL}${path} costs ${Number(s.tinybars) / 1e8} HBAR on Hedera mainnet, settled by Blocky402 before the work is done.`,
    `Its books cover only the accounts listed under accounts[295] and accounts[8453], and are rebuilt from public data at ${SERVICE_URL}.`,
    'If agent-status is not "solvent", the service refuses to sell.',
  ].join('\n')

async function sync(name, texts, data, addresses = {}) {
  const resolver = await client.getEnsResolver({ name: normalize(name) })
  const calls = []
  for (const [key, value] of Object.entries(texts))
    if ((await client.getEnsText({ name: normalize(name), key })) !== value) calls.push(['text', key, encodeFunctionData({ abi: resolverAbi, functionName: 'setText', args: [dnsName(name), key, value] })])
  for (const [key, value] of Object.entries(data))
    if ((await readData(client, name, key)).toLowerCase() !== value.toLowerCase()) calls.push(['data', key, setDataCall(name, key, value)])
  for (const [coin, value] of Object.entries(addresses))
    if ((await client.getEnsAddress({ name: normalize(name), coinType: BigInt(coin) }))?.toLowerCase() !== value.toLowerCase()) calls.push(['addr', coin, setAddressCall(name, BigInt(coin), value)])
  console.log(`${name} (${resolver}): ${calls.length ? calls.map(([k, key]) => `${k}:${key}`).join(', ') : 'up to date'}`)
  if (!send || !calls.length) return
  const hash = await wallet.writeContract({ address: resolver, abi: resolverAbi, functionName: 'multicall', args: [calls.map(c => c[2])] })
  const receipt = await client.waitForTransactionReceipt({ hash })
  console.log(`  ${receipt.status} ${hash}`)
}

for (const agent of fleet.agents) {
  const route = routeOf(agent.key)
  await sync(
    `${agent.label}.${fleet.parent.name}`,
    { 'agent-context': contextOf(agent, route), 'agent-endpoint[x402]': `${SERVICE_URL}${route[0]}`, 'agent-endpoint[web]': SERVICE_URL, description: route[1].description },
    { 'payment-preference': hbarOnHedera },
  )
}
await sync(
  fleet.parent.name,
  { 'agent-endpoint[web]': SERVICE_URL, url: SERVICE_URL },
  {},
  { 60: parent.address },
)
if (!send) console.log('dry run; pass --send to write')
