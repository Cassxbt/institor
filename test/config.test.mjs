import { test } from 'node:test'
import assert from 'node:assert/strict'
import { existsSync } from 'node:fs'
import { fleetEvm } from '../src/config.mjs'

// The verifier uses the public addresses in config; locally, prove they are the keys' addresses.
test('pinned fleet addresses match the fleet keys', { skip: !existsSync(new URL('../.keys/agents.json', import.meta.url)) && 'no local keys' }, async () => {
  const { account } = await import('../src/config.mjs')
  for (const [role, address] of Object.entries(fleetEvm)) assert.equal(account(role).address.toLowerCase(), address)
})
