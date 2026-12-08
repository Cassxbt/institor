import { test } from 'node:test'
import assert from 'node:assert/strict'
import { decodeFunctionData, encodeFunctionResult, getAddress, parseAbi, zeroAddress } from 'viem'
import { ens } from '../src/config.mjs'
import { readData } from '../src/ens/read.mjs'
import { withEnsV2 } from '../src/ens/resolve.mjs'

const SUB = '0x00000000000000000000000000000000000000a1'
const RESOLVER = '0x00000000000000000000000000000000000000b2'
const profileAbi = parseAbi([
  'function text(bytes32 node, string key) view returns (string)',
  'function data(bytes32 node, string key) view returns (bytes)',
  'function addr(bytes32 node) view returns (address)',
])
const registries = {
  [ens.ethRegistry]: { institor: { resolver: zeroAddress, sub: SUB } },
  [SUB]: { scout: { resolver: RESOLVER, sub: zeroAddress } },
}
const records = { 'agent-status': 'solvent', 'payment-preference': '0x0001000002012700' }

// Answers only through our own registry tree: any call to the shared Universal Resolver fails the test.
const client = {
  readContract: async ({ address, functionName, args }) => {
    if (functionName === 'getResolver' || functionName === 'getSubregistry') {
      const entry = registries[address]?.[args[0]]
      return entry ? (functionName === 'getResolver' ? entry.resolver : entry.sub) : zeroAddress
    }
    assert.equal(address, RESOLVER, `unexpected call to ${address}`)
    const inner = decodeFunctionData({ abi: profileAbi, data: args[1] })
    const value = inner.functionName === 'addr' ? '0x00000000000000000000000000000000000000c3' : records[inner.args[1]] ?? (inner.functionName === 'data' ? '0x' : '')
    return encodeFunctionResult({ abi: profileAbi, functionName: inner.functionName, result: value })
  },
}

test('ENS records resolve through our own ENSv2 registry, not the shared Universal Resolver', async () => {
  const ensClient = withEnsV2(client)
  assert.equal(await ensClient.getEnsResolver({ name: 'scout.institor.eth' }), RESOLVER)
  assert.equal(await ensClient.getEnsText({ name: 'scout.institor.eth', key: 'agent-status' }), 'solvent')
  assert.equal(await ensClient.getEnsText({ name: 'scout.institor.eth', key: 'missing' }), null)
  assert.equal(await ensClient.getEnsAddress({ name: 'scout.institor.eth' }), getAddress('0x00000000000000000000000000000000000000c3'))
  assert.equal(await readData(client, 'scout.institor.eth', 'payment-preference'), '0x0001000002012700')
})

test('a name with no resolver in our registry reads as empty, not as an error', async () => {
  const ensClient = withEnsV2(client)
  assert.equal(await ensClient.getEnsText({ name: 'nobody.institor.eth', key: 'agent-status' }), null)
  assert.equal(await readData(client, 'nobody.institor.eth', 'payment-preference'), '0x')
})
