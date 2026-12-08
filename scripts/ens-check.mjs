import { createPublicClient, http, keccak256, stringToHex } from 'viem'
import { sepolia } from 'viem/chains'
import { SEPOLIA_RPC, fleet, account } from '../src/config.mjs'
import { resolverAbi } from '../src/ens/abi.mjs'
import { dnsName } from '../src/ens/profile.mjs'
import { readAgent } from '../src/ens/read.mjs'
import { withEnsV2 } from '../src/ens/resolve.mjs'

const client = withEnsV2(createPublicClient({ chain: sepolia, transport: http(SEPOLIA_RPC) }))
console.log('institor.eth ->', await client.getEnsAddress({ name: 'institor.eth' }), '|', await client.getEnsText({ name: 'institor.eth', key: 'alias' }))

for (const agent of fleet.agents) {
  const name = `${agent.label}.${fleet.parent.name}`
  const a = await readAgent(client, name)
  console.log(JSON.stringify({ ...a, context: a.context.slice(0, 40) + '...' }, (_, v) => (typeof v === 'bigint' ? v.toString() : v)))
  const resolver = await client.getEnsResolver({ name })
  const signer = account(agent.key)
  const attempt = (key, as) => client.simulateContract({ address: resolver, abi: resolverAbi, functionName: 'setText', args: [dnsName(name), key, 'x'], account: as }).then(() => 'allowed', e => 'refused')
  const other = fleet.agents.find(x => x !== agent)
  const otherResolver = await client.getEnsResolver({ name: `${other.label}.${fleet.parent.name}` })
  const cross = await client.simulateContract({ address: otherResolver, abi: resolverAbi, functionName: 'setText', args: [dnsName(`${other.label}.${fleet.parent.name}`), 'agent-status', 'x'], account: signer }).then(() => 'allowed', () => 'refused')
  console.log(`  ${agent.label} writes own agent-status: ${await attempt('agent-status', signer)} | own description: ${await attempt('description', signer)} | ${other.label}'s agent-status: ${cross} | resolver ${resolver}`)
}
